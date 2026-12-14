-- ============================================================================
-- 20270424000000_offseason_quote_lines
-- Off-season products leave their quote line out of a template or rollover (Mason 2026-12-08).
-- STATUS: NOT APPLIED. Main restamps at merge time.
-- ============================================================================
-- WHY: guard_inactive_product_line (trigger trigger_a_guard_inactive_quote_item, 20261103100000) refuses any new
--   quote line for a turned-off product. Creating a quote from a template, or rolling a booking over to the next
--   season, that still lists one was therefore refused as a whole; seasonal products are turned off every
--   off-season. Mason's decision (DM 2026-12-08): "skip the turned-off product's line and show a note naming what
--   was left out (e.g. "2 off-season products were left out") instead of refusing the whole template or rollover.
--   The warning you get when turning off a product that's in a template stays."
--   docs/manual/known-issues.d/2026-12-07-seasonal-turned-off-product-in-template.md.
--
-- WHAT: re-emits two private bodies the KI-10 batch 4e wrappers call (20261123110000), with one change each:
--   1. _create_quote_from_template_replay_impl_20261015 (create_quote_from_template): a line whose product is
--      turned off is left out; every other line is copied as before.
--   2. _rollover_quote_to_season_replay_impl_20261015 (rollover_quote_to_season; staging body from
--      20270420170000, B7): the same on a finished booking (renewed in full, no levels) or for a fully drawn
--      line; its left_out_products entry gives what was left, e.g. 'Seasonal B (5 Gal left)'. On an open booking a
--      turned-off product with anything left (as stock holds count it, or a line with no quantity yet) refuses the
--      rollover instead, before anything is copied, naming quantity and level
--      (ROLLOVER_PRODUCT_TURNED_OFF: 'turn Seasonal B back on first: 20 Gal Maybe left'; Taha 2026-12-11), so
--      nothing is added back by hand past the first-Send check (B7) or into the wrong level. copied_firm is as before.
--   Both: kept sections and lines are numbered 0, 1, 2... in their saved order, so a left-out one leaves no gap.
--   Both answers gain left_out_products: the turned-off products' names, once per product, in document order ([] when
--   none). The screen shows them as a note. The wrapper stores the first answer in the replay receipt, so a
--   retry shows the same note.
--   A rollover names only lines with something left to roll over (a fully drawn turned-off line is not named). A
--   section left with no line because its products are turned off is not kept (Save refuses an empty section);
--   on a rollover its level log row goes with it. A section emptied by draws alone stays, as before.
--   If every line that would have been copied is a turned-off product, the call is still refused, now naming them
--   (QUOTE_ALL_PRODUCTS_TURNED_OFF): an empty rollover would still use up the booking's one rollover (B7).
--   Every other line is the staging body, byte for byte (template pre md5 b2265a519558bcff8e5d276999b3c31e, post
--   88e0e35ccc4e072f22b0bb8fb93d49a7; rollover pre 211e0475c5d11cad15596f8b4cc2ee90, post 574248557abac82cdb88594f7030b21f).
--
-- NOT CHANGED: the guard trigger (a direct line insert, save, duplicate, version restore and draw-down still refuse
--   a turned-off product), the turn-off warning, prices, draws, holds, the public wrappers and their grants.
--
-- ROLLBACK: scripts/smoke/offseason-quote-lines-reverse.sql (one transaction) restores both staging bodies.
-- ============================================================================

SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE offseason_quote_lines_tx ON COMMIT DROP AS
SELECT pg_current_xact_id()::text AS transaction_id,
       to_regprocedure('public._create_quote_from_template_replay_impl_20261015(uuid,uuid,uuid,text)')::oid AS tmpl_oid,
       to_regprocedure('public._rollover_quote_to_season_replay_impl_20261015(uuid,integer,uuid,text)')::oid AS roll_oid;

DO $preflight$
BEGIN
  IF to_regclass('pg_temp.offseason_quote_lines_tx') IS NULL THEN
    RAISE EXCEPTION 'OFFSEASON_QUOTE_LINES_PREFLIGHT: apply this file as one transaction';
  END IF;
  IF (SELECT transaction_id FROM pg_temp.offseason_quote_lines_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'OFFSEASON_QUOTE_LINES_PREFLIGHT: apply this file as one transaction';
  END IF;
  -- Pinned bodies: the template body batch 4e renamed and B7's rollover body. One function by each name.
  IF (SELECT count(*) FROM pg_proc o WHERE o.pronamespace = 'public'::regnamespace
          AND o.proname IN ('_create_quote_from_template_replay_impl_20261015', '_rollover_quote_to_season_replay_impl_20261015')) <> 2
     OR (SELECT count(*) FROM pg_proc p
          WHERE p.oid IN (to_regprocedure('public._create_quote_from_template_replay_impl_20261015(uuid,uuid,uuid,text)'),
                          to_regprocedure('public._rollover_quote_to_season_replay_impl_20261015(uuid,integer,uuid,text)'))
            AND md5(replace(p.prosrc, chr(13), '')) = CASE p.proname
                  WHEN '_create_quote_from_template_replay_impl_20261015' THEN 'b2265a519558bcff8e5d276999b3c31e'
                  ELSE '211e0475c5d11cad15596f8b4cc2ee90' END
            AND p.proowner = 'postgres'::regrole AND p.prosecdef AND p.provolatile = 'v'
            AND p.prorettype = 'jsonb'::regtype
            AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
            AND ARRAY(SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                        FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE' ORDER BY 1)
                IS NOT DISTINCT FROM ARRAY['postgres']::text[]) <> 2 THEN
    RAISE EXCEPTION 'OFFSEASON_QUOTE_LINES_PREFLIGHT: the template or rollover body is not the one staging has (or already applied)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.quote_items'::regclass
                  AND tgname = 'trigger_a_guard_inactive_quote_item' AND tgenabled = 'O'
                  AND tgfoid = to_regprocedure('public.guard_inactive_product_line()')
                  AND (tgtype & 2) <> 0 AND (tgtype & 4) <> 0) THEN  -- BEFORE, and fires on INSERT
    RAISE EXCEPTION 'OFFSEASON_QUOTE_LINES_PREFLIGHT: the turned-off product guard on quote_items is missing';
  END IF;
END
$preflight$;

CREATE OR REPLACE FUNCTION public._create_quote_from_template_replay_impl_20261015(p_template_id uuid, p_customer_id uuid, p_performed_by uuid, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid;
  v_template quote_templates%ROWTYPE;
  v_customer customers%ROWTYPE;
  v_quote_id uuid;
  v_quote_number text;
  v_section jsonb;
  v_item jsonb;
  v_section_id uuid;
  v_tier_price numeric;
  v_active boolean;
  v_name text;
  v_left_out text[] := '{}';
  v_left_ids uuid[] := '{}';
  v_kept integer := 0;
  v_sec_kept integer;
  v_sec_off integer;
  v_sec_pos integer := 0;
  v_line_pos integer;
BEGIN
  v_actor := auth.uid();
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN RAISE EXCEPTION 'ACTOR_MISMATCH'; END IF;
  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = v_actor AND is_active = true AND role IN ('admin', 'sales_rep')) THEN RAISE EXCEPTION 'INSUFFICIENT_ROLE'; END IF;

  IF p_idempotency_key IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM idempotency_keys
      WHERE idempotency_key = p_idempotency_key AND operation = 'create_quote_from_template' AND created_at > now() - interval '24 hours'
    ) THEN
      RETURN jsonb_build_object('status', 'duplicate', 'message', 'Already processed');
    END IF;
    INSERT INTO idempotency_keys (idempotency_key, operation, result)
    VALUES (p_idempotency_key, 'create_quote_from_template', to_jsonb(p_template_id));
  END IF;

  SELECT * INTO v_template FROM quote_templates WHERE id = p_template_id AND is_active = true;
  IF NOT FOUND THEN RAISE EXCEPTION 'Template not found: %', p_template_id; END IF;

  SELECT * INTO v_customer FROM customers WHERE id = p_customer_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Customer not found: %', p_customer_id; END IF;

  SELECT generate_quote_number() INTO v_quote_number;

  INSERT INTO quotes (quote_number, customer_id, created_by, tier, status, valid_days,
    commission_split)
  VALUES (v_quote_number, p_customer_id, v_actor, v_customer.assigned_tier, 'draft', 15,
    v_customer.default_commission_split)
  RETURNING id INTO v_quote_id;

  -- OFF-SEASON: sections and lines are numbered 0, 1, 2... in their saved order, so a left-out one leaves no gap and
  -- a line added later never ties with a kept one (a tie can change which line a partial draw takes first; Sol on
  -- cd8bf22cf, HIGH 1).
  FOR v_section IN SELECT e.value FROM jsonb_array_elements(v_template.sections) WITH ORDINALITY e(value, n)
    ORDER BY (e.value->>'sort_order')::integer, e.n
  LOOP
    INSERT INTO quote_sections (quote_id, section_name, sort_order, section_notes, section_header_notes)
    VALUES (v_quote_id, v_section->>'section_name', v_sec_pos,
      v_section->>'section_notes', v_section->>'section_header_notes')
    RETURNING id INTO v_section_id;
    v_sec_kept := v_kept;
    v_sec_off := 0;

    v_line_pos := 0;
    FOR v_item IN SELECT e.value FROM jsonb_array_elements(v_section->'items') WITH ORDINALITY e(value, n)
      ORDER BY (e.value->>'sort_order')::integer, e.n
    LOOP
      -- OFF-SEASON (Mason 2026-12-08): a turned-off product's line is left out and named in the answer, instead of
      -- guard_inactive_product_line refusing the whole template. FOR SHARE: the product can't be turned off between
      -- this check and the insert.
      SELECT p.is_active, p.product_name INTO v_active, v_name FROM products p
        WHERE p.id = (v_item->>'product_id')::uuid FOR SHARE;
      IF FOUND AND NOT v_active THEN
        v_sec_off := v_sec_off + 1;
        -- Once per product, not per name: turned-off products may share a name.
        IF NOT (v_item->>'product_id')::uuid = ANY(v_left_ids) THEN
          v_left_ids := array_append(v_left_ids, (v_item->>'product_id')::uuid);
          v_left_out := array_append(v_left_out, v_name);
        END IF;
        CONTINUE;
      END IF;
      v_kept := v_kept + 1;
      SELECT CASE v_customer.assigned_tier
        WHEN 1 THEN COALESCE(tier1_price, 0)
        WHEN 2 THEN COALESCE(tier2_price, tier1_price, 0)
        WHEN 3 THEN COALESCE(tier3_price, tier1_price, 0)
        ELSE COALESCE(tier1_price, 0)
      END INTO v_tier_price
      FROM products WHERE id = (v_item->>'product_id')::uuid;

      INSERT INTO quote_items (quote_id, section_id, product_id, sort_order, notes,
        price_per_unit, current_cost, suggested_rate, actual_rate, rate_unit, calc_mode)
      VALUES (v_quote_id, v_section_id, (v_item->>'product_id')::uuid,
        v_line_pos, v_item->>'notes',
        v_tier_price,
        (SELECT current_cost FROM products WHERE id = (v_item->>'product_id')::uuid),
        v_item->>'suggested_rate', (v_item->>'actual_rate')::numeric,
        v_item->>'rate_unit', v_item->>'calc_mode');
      v_line_pos := v_line_pos + 1;
    END LOOP;
    -- OFF-SEASON: a section left with no line because every product in it is turned off is not kept (Save refuses a
    -- section with no products).
    IF v_kept = v_sec_kept AND v_sec_off > 0 THEN
      DELETE FROM quote_sections WHERE id = v_section_id;
    ELSE
      v_sec_pos := v_sec_pos + 1;
    END IF;
  END LOOP;

  -- OFF-SEASON: a template with nothing but turned-off products is refused as before, now naming them.
  IF v_kept = 0 AND cardinality(v_left_out) > 0 THEN
    RAISE EXCEPTION 'QUOTE_ALL_PRODUCTS_TURNED_OFF: every product in template % is turned off (%). Turn one back on first.',
      v_template.template_name, array_to_string(v_left_out, ', ') USING ERRCODE = 'P0001';
  END IF;

  RETURN jsonb_build_object('status', 'created', 'quote_id', v_quote_id, 'quote_number', v_quote_number,
    'left_out_products', to_jsonb(v_left_out));
END;
$function$
;

CREATE OR REPLACE FUNCTION public._rollover_quote_to_season_replay_impl_20261015(p_quote_id uuid, p_new_season integer, p_performed_by uuid, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid;
  v_old_quote quotes%ROWTYPE;
  v_new_quote_id uuid;
  v_new_quote_number text;
  v_section RECORD;
  v_new_section_id uuid;
  v_item RECORD;
  v_tier_price numeric;
  v_current_cost numeric;
  v_has_draws boolean := false;
  v_total_remainder numeric;
  v_drawn numeric;
  v_cum_before numeric;
  v_item_tun numeric;
  v_new_tun numeric;
  v_new_acres numeric;
  v_year_shift integer;
  v_carry boolean;
  v_turned_off text;
  v_left_qty jsonb := '{}';
  v_qty numeric;
  v_successor text;
  v_active boolean;
  v_name text;
  v_left_out text[] := '{}';
  v_left_ids uuid[] := '{}';
  v_kept integer := 0;
  v_sec_kept integer;
  v_sec_off integer;
  v_sec_pos integer := 0;
  v_line_pos integer;
BEGIN
  v_actor := auth.uid();
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN RAISE EXCEPTION 'ACTOR_MISMATCH'; END IF;
  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = v_actor AND is_active = true AND role IN ('admin', 'sales_rep')) THEN RAISE EXCEPTION 'INSUFFICIENT_ROLE'; END IF;
  IF p_new_season IS NULL THEN
    RAISE EXCEPTION 'ROLLOVER_SEASON_REQUIRED: choose the season to roll this booking over to' USING ERRCODE = '22023';
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM idempotency_keys
      WHERE idempotency_key = p_idempotency_key AND operation = 'rollover_quote_to_season' AND created_at > now() - interval '24 hours'
    ) THEN
      RETURN jsonb_build_object('status', 'duplicate', 'message', 'Already processed');
    END IF;
    INSERT INTO idempotency_keys (idempotency_key, operation, result)
    VALUES (p_idempotency_key, 'rollover_quote_to_season', to_jsonb(p_quote_id));
  END IF;

  SELECT * INTO v_old_quote FROM quotes WHERE id = p_quote_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Quote not found: %', p_quote_id; END IF;

  -- ONCE, EVER (Taha 2026-12-08, after Sol B7 r2): a booking is rolled over once. Any booking ever rolled over
  -- from it, deleted or not, sent or not, stops a new rollover; a mistaken draft is edited, not deleted and redone.
  -- The source row lock above serializes two rollovers of one booking.
  SELECT COALESCE(q.quote_number, 'a booking that was removed')
         || CASE WHEN q.id IS NULL OR q.deleted_at IS NOT NULL THEN ' (since deleted)' ELSE '' END
    INTO v_successor
    FROM quote_rollover_sources r
    LEFT JOIN quotes q ON q.id = r.quote_id
   WHERE r.source_quote_id = p_quote_id
   ORDER BY q.deleted_at IS NOT NULL, q.quote_number NULLS FIRST
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'ROLLOVER_ALREADY_ROLLED: This booking was already rolled over to %. A booking can be rolled over only once; change the new booking instead.', v_successor
      USING ERRCODE = 'P0001';
  END IF;

  -- A5 draw-awareness, GATED to OPEN bookings. LAYER2: "draws" now means BOTH order
  -- draws (quote_product_draws) AND job draws (job_product_draws) — a booking consumed
  -- by a job rolls over only its truly-undrawn remainder (§6.5). The gate includes
  -- 'draft' because a job can be scheduled from a DRAFT planned quote (A4 gates the
  -- reserve on is_planned + non-terminal, which includes draft), so a draft with a live
  -- job draw must NOT clone the job-consumed units into the next season (Codex round-3
  -- P2). Order draws only ever exist on sent/revised, so adding 'draft' only affects
  -- job-draw detection.
  IF v_old_quote.status IN ('draft', 'sent', 'revised') THEN
    SELECT
      EXISTS (SELECT 1 FROM quote_product_draws WHERE quote_id = p_quote_id AND quantity_drawn > 0)
      -- LAYER2<<< job draws also count as "drawn"
      OR EXISTS (SELECT 1 FROM job_product_draws WHERE quote_id = p_quote_id AND quantity_drawn > 0)
      -- >>>LAYER2
    INTO v_has_draws;
    IF v_has_draws THEN
      -- LAYER2<<< remainder subtracts order + job draws per product
      SELECT COALESCE(SUM(GREATEST(b.booked - COALESCE(d.quantity_drawn, 0) - COALESCE(jd.qty, 0), 0)), 0)
      INTO v_total_remainder
      FROM (
        SELECT product_id, SUM(COALESCE(total_units_needed, 0)) AS booked
        FROM quote_items WHERE quote_id = p_quote_id
        GROUP BY product_id
      ) b
      LEFT JOIN quote_product_draws d
        ON d.quote_id = p_quote_id AND d.product_id = b.product_id
      LEFT JOIN (
        SELECT product_id, SUM(quantity_drawn) AS qty
        FROM job_product_draws WHERE quote_id = p_quote_id
        GROUP BY product_id
      ) jd ON jd.product_id = b.product_id;
      -- >>>LAYER2
      IF v_total_remainder <= 0 THEN
        RAISE EXCEPTION 'BOOKING_FULLY_DRAWN: quote % has no undrawn balance to roll over — every booked quantity is already on orders or jobs', v_old_quote.quote_number;
      END IF;
    END IF;
  END IF;

  -- OFF-SEASON (Taha 2026-12-11, option 2): on an open booking a turned-off product with anything left refuses the
  -- whole rollover, naming what is left per level, so nothing is added back by hand past the first-Send check (B7)
  -- or into the wrong level (Sol on 5dff4260d and 25a01fc9d). The booking's one rollover is not used up. Before any
  -- insert, so another line's insert error can't hide it (Sol on 59297d23f, MED 8). What is left per line is what
  -- stock holds count (_booking_line_remaining: a job's draw off its own section first, then Maybe and Just quoting
  -- before Firm; MED 2); a line with no quantity yet counts too (MED 5). The quote's products are locked first, in id
  -- order, so none is turned off before the copy. A finished booking (renewed in full, no levels) still leaves the
  -- product out with the note below.
  IF v_old_quote.status IN ('draft', 'sent', 'revised') THEN
    PERFORM 1 FROM products WHERE id IN (SELECT product_id FROM quote_items WHERE quote_id = p_quote_id) ORDER BY id FOR SHARE;
    SELECT string_agg('turn ' || p.product_name || ' back on first: ' || concat_ws(' and ',
             NULLIF(concat_ws(' and ',
               CASE WHEN r.firm > 0 THEN trim_scale(r.firm) || COALESCE(' ' || NULLIF(p.inventory_unit, ''), '') || ' Firm' END,
               CASE WHEN r.maybe > 0 THEN trim_scale(r.maybe) || COALESCE(' ' || NULLIF(p.inventory_unit, ''), '') || ' Maybe' END,
               CASE WHEN r.jq > 0 THEN trim_scale(r.jq) || COALESCE(' ' || NULLIF(p.inventory_unit, ''), '') || ' Just quoting' END), '')
               || ' left',
             CASE WHEN l.unset THEN 'a line with no quantity yet' END), '; ' ORDER BY l.first_pos)
      INTO v_turned_off
      FROM (SELECT qi.product_id, MIN(ARRAY[COALESCE(qs.sort_order, 0), COALESCE(qi.sort_order, 0)]) AS first_pos,
                   bool_or(qi.total_units_needed IS NULL) AS unset
              FROM quote_items qi JOIN quote_sections qs ON qs.id = qi.section_id
             WHERE qi.quote_id = p_quote_id
             GROUP BY qi.product_id) l
      JOIN products p ON p.id = l.product_id AND NOT p.is_active
      LEFT JOIN (SELECT b.product_id,
                        SUM(b.remaining) FILTER (WHERE qs.confidence = 'firm') AS firm,
                        SUM(b.remaining) FILTER (WHERE qs.confidence = 'maybe') AS maybe,
                        SUM(b.remaining) FILTER (WHERE qs.confidence IS DISTINCT FROM 'firm' AND qs.confidence IS DISTINCT FROM 'maybe') AS jq
                   FROM _booking_line_remaining(p_quote_id) b JOIN quote_sections qs ON qs.id = b.section_id
                  GROUP BY b.product_id) r ON r.product_id = l.product_id
     WHERE l.unset OR COALESCE(r.firm, 0) + COALESCE(r.maybe, 0) + COALESCE(r.jq, 0) > 0;
    IF v_turned_off IS NOT NULL THEN
      RAISE EXCEPTION 'ROLLOVER_PRODUCT_TURNED_OFF: %', v_turned_off USING ERRCODE = 'P0001';
    END IF;
  END IF;

  SELECT generate_quote_number() INTO v_new_quote_number;

  -- Own name (Mason, 2026-10-15): the new season's quote keeps the original rep. The quote
  -- salesperson guard accepts another rep's name only while this transaction-local marker names
  -- the source quote, and only that quote's salesperson; it is cleared right after the insert.
  PERFORM set_config('crx.quote_rollover_source', p_quote_id::text, true);
  INSERT INTO quotes (
    quote_number, customer_id, created_by, tier, status, is_planned,
    commission_split, valid_days, header_notes, footer_notes, season, salesman_id
  ) VALUES (
    v_new_quote_number, v_old_quote.customer_id, v_actor, v_old_quote.tier,
    'draft', v_old_quote.is_planned, v_old_quote.commission_split,
    v_old_quote.valid_days, v_old_quote.header_notes, v_old_quote.footer_notes,
    p_new_season, v_old_quote.salesman_id
  ) RETURNING id INTO v_new_quote_id;
  PERFORM set_config('crx.quote_rollover_source', '', true);

  -- ROLLOVER KEEPS LEVELS (Mason's booking rules 2026-11-20, rule 9: "Roll over keeps the level"; Phase B
  -- B7: need dates move to the target season, Feb 29 becomes Feb 28). Each section keeps its level and
  -- its "set at switch-on" tag, and its need date moves by whole years: from the booking's season, or,
  -- when it has none (the screen sets none), from the season of its earliest need date. The new booking
  -- is a draft, so it holds nothing until it is sent (C2). Each kept level is logged (rule 6).
  -- Only an OPEN source (draft, sent, revised: rule 9's "the old booking stays open and counted until the new
  -- one is sent") carries levels and need dates. A finished booking is renewed in full (the 2026-06-10
  -- open-only draw rule) and starts blank, like Duplicate, so nothing it already delivered is held twice
  -- (Taha, 2026-12-04).
  v_carry := v_old_quote.status IN ('draft', 'sent', 'revised');
  v_year_shift := p_new_season - COALESCE(v_old_quote.season,
    (SELECT compute_season(MIN(qs.needed_by_date)) FROM quote_sections qs WHERE qs.quote_id = p_quote_id));

  -- OFF-SEASON: sections and lines are numbered 0, 1, 2... in their saved order (see the template body above).
  FOR v_section IN
    SELECT * FROM quote_sections WHERE quote_id = p_quote_id ORDER BY sort_order, id
  LOOP
    INSERT INTO quote_sections (quote_id, section_name, sort_order, section_notes, section_header_notes,
      needed_by_date, confidence, confidence_set_at_switch_on)
    VALUES (v_new_quote_id, v_section.section_name, v_sec_pos,
      v_section.section_notes, v_section.section_header_notes,
      CASE WHEN v_carry THEN (v_section.needed_by_date + make_interval(years => v_year_shift))::date END,
      CASE WHEN v_carry THEN v_section.confidence END,
      v_carry AND v_section.confidence_set_at_switch_on)
    RETURNING id INTO v_new_section_id;
    v_sec_kept := v_kept;
    v_sec_off := 0;
    IF v_carry AND v_section.confidence IS NOT NULL THEN
      INSERT INTO quote_section_confidence_changes (quote_id, section_id, section_name, from_level, to_level, changed_by, source)
      VALUES (v_new_quote_id, v_new_section_id, COALESCE(v_section.section_name, 'Section'), NULL, v_section.confidence, v_actor, 'rollover');
    END IF;

    v_line_pos := 0;
    FOR v_item IN
      SELECT * FROM quote_items WHERE section_id = v_section.id ORDER BY sort_order, id
    LOOP
      v_drawn := 0;
      v_new_tun := NULL;
      v_new_acres := NULL;
      IF v_has_draws THEN
        -- LAYER2<<< consumed quantity = order draws + job draws for this product
        SELECT
          COALESCE((SELECT quantity_drawn FROM quote_product_draws
                    WHERE quote_id = p_quote_id AND product_id = v_item.product_id), 0)
          + COALESCE((SELECT SUM(quantity_drawn) FROM job_product_draws
                      WHERE quote_id = p_quote_id AND product_id = v_item.product_id), 0)
        INTO v_drawn;
        v_drawn := COALESCE(v_drawn, 0);
        -- >>>LAYER2
        IF v_drawn > 0 THEN
          v_item_tun := COALESCE(v_item.total_units_needed, 0);
          SELECT COALESCE(SUM(COALESCE(qi2.total_units_needed, 0)), 0) INTO v_cum_before
          FROM quote_items qi2
          JOIN quote_sections qs2 ON qs2.id = qi2.section_id
          WHERE qi2.quote_id = p_quote_id
            AND qi2.product_id = v_item.product_id
            -- B7: draws come off Firm lines first, then document order, so a Firm remainder is never larger
            -- than what is left (draws are recorded per product, not per line).
            AND (CASE WHEN qs2.confidence = 'firm' THEN 0 ELSE 1 END, qs2.sort_order, qs2.id, qi2.sort_order, qi2.id)
              < (CASE WHEN v_section.confidence = 'firm' THEN 0 ELSE 1 END, v_section.sort_order, v_section.id, v_item.sort_order, v_item.id);
          v_new_tun := LEAST(v_item_tun, GREATEST(v_cum_before + v_item_tun - v_drawn, 0));
          IF v_new_tun <= 0 THEN
            CONTINUE;
          END IF;
          IF v_new_tun = v_item_tun THEN
            v_new_acres := v_item.acres;
          ELSIF v_item.acres IS NOT NULL AND v_item_tun > 0 THEN
            v_new_acres := ROUND(v_item.acres * v_new_tun / v_item_tun, 2);
          ELSE
            v_new_acres := v_item.acres;
          END IF;
        END IF;
      END IF;

      -- OFF-SEASON (Mason 2026-12-08): a turned-off product's line is left out and named in the answer, instead of
      -- guard_inactive_product_line refusing the whole rollover. After the draws, so a line with nothing left to roll
      -- over is never named. FOR SHARE: the product can't be turned off between this check and the insert.
      SELECT p.is_active, p.product_name INTO v_active, v_name FROM products p WHERE p.id = v_item.product_id FOR SHARE;
      IF FOUND AND NOT v_active THEN
        v_sec_off := v_sec_off + 1;
        -- What this line would have copied; the note gives it per product.
        v_qty := CASE WHEN v_has_draws AND v_drawn > 0 THEN v_new_tun ELSE v_item.total_units_needed END;
        IF v_qty IS NOT NULL THEN
          v_left_qty := jsonb_set(v_left_qty, ARRAY[v_item.product_id::text],
            to_jsonb(COALESCE((v_left_qty->>v_item.product_id::text)::numeric, 0) + v_qty));
        END IF;
        -- Once per product, not per name: turned-off products may share a name.
        IF NOT v_item.product_id = ANY(v_left_ids) THEN
          v_left_ids := array_append(v_left_ids, v_item.product_id);
          v_left_out := array_append(v_left_out, v_name);
        END IF;
        CONTINUE;
      END IF;
      v_kept := v_kept + 1;

      SELECT CASE v_old_quote.tier
        WHEN 1 THEN COALESCE(p.tier1_price, 0)
        WHEN 2 THEN COALESCE(p.tier2_price, p.tier1_price, 0)
        WHEN 3 THEN COALESCE(p.tier3_price, p.tier1_price, 0)
        ELSE COALESCE(p.tier1_price, 0)
      END, p.current_cost
      INTO v_tier_price, v_current_cost
      FROM products p WHERE p.id = v_item.product_id;

      IF v_has_draws AND v_drawn > 0 THEN
        INSERT INTO quote_items (
          quote_id, section_id, product_id, sort_order, notes,
          price_per_unit, current_cost, suggested_rate, actual_rate, rate_unit,
          acres, calc_mode, price_unit, total_units_needed
        ) VALUES (
          v_new_quote_id, v_new_section_id, v_item.product_id, v_line_pos,
          v_item.notes, v_tier_price, v_current_cost, v_item.suggested_rate,
          v_item.actual_rate, v_item.rate_unit, v_new_acres,
          v_item.calc_mode, v_item.price_unit, v_new_tun
        );
      ELSE
        INSERT INTO quote_items (
          quote_id, section_id, product_id, sort_order, notes,
          price_per_unit, current_cost, suggested_rate, actual_rate, rate_unit,
          acres, calc_mode, price_unit, total_units_needed
        ) VALUES (
          v_new_quote_id, v_new_section_id, v_item.product_id, v_line_pos,
          v_item.notes, v_tier_price, v_current_cost, v_item.suggested_rate,
          v_item.actual_rate, v_item.rate_unit, v_item.acres,
          -- ROLLOVER KEEPS LEVELS: an undrawn line keeps its quantity too (B7: "plus quantities"); without it a
          -- units_direct line (quantity typed, no rate) came over empty and a Firm section held nothing.
          v_item.calc_mode, v_item.price_unit, v_item.total_units_needed
        );
      END IF;
      v_line_pos := v_line_pos + 1;
    END LOOP;
    -- OFF-SEASON: a section left with no line because its products are turned off is not kept, with its level log
    -- (Save refuses a section with no products). A section emptied by draws alone stays, as before.
    IF v_kept = v_sec_kept AND v_sec_off > 0 THEN
      DELETE FROM quote_section_confidence_changes WHERE section_id = v_new_section_id;
      DELETE FROM quote_sections WHERE id = v_new_section_id;
    ELSE
      v_sec_pos := v_sec_pos + 1;
    END IF;
  END LOOP;

  -- OFF-SEASON: each left-out product with what was left to roll over, e.g. 'Seasonal B (5 Gal left)'; the name
  -- alone when no quantity was recorded.
  v_left_out := ARRAY(
    SELECT p.product_name || COALESCE(' (' || trim_scale((v_left_qty->>u.id::text)::numeric)
             || COALESCE(' ' || NULLIF(p.inventory_unit, ''), '') || ' left)', '')
      FROM unnest(v_left_ids) WITH ORDINALITY u(id, n)
      JOIN products p ON p.id = u.id
     ORDER BY u.n);

  -- OFF-SEASON: nothing left but turned-off products is refused as before, now naming them (an empty booking would
  -- still use up the booking's one rollover).
  IF v_kept = 0 AND cardinality(v_left_out) > 0 THEN
    RAISE EXCEPTION 'QUOTE_ALL_PRODUCTS_TURNED_OFF: every product left on % is turned off (%). Turn one back on first.',
      v_old_quote.quote_number, array_to_string(v_left_out, ', ') USING ERRCODE = 'P0001';
  END IF;

  -- B7 (Taha 2026-12-08): store each copied line's money and the booking's totals (2d).
  PERFORM public._rollover_store_totals_20270417(v_new_quote_id);

  -- B7 Send check: record what this copy put in Firm, per product, for an open source.
  IF v_carry THEN
    UPDATE quote_rollover_sources
       SET copied_firm = public._rollover_firm_qty_20270417(v_new_quote_id)
     WHERE quote_id = v_new_quote_id AND source_quote_id = p_quote_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'ROLLOVER_SOURCE_LINK_MISSING: the new booking was not linked to %', v_old_quote.quote_number;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'status', 'created',
    'quote_id', v_new_quote_id,
    'quote_number', v_new_quote_number,
    'season', p_new_season,
    'remainder_rollover', v_has_draws,
    'left_out_products', to_jsonb(v_left_out)
  );
END;
$function$;

-- Unchanged grants (batch 4e left EXECUTE to the owner only), restated so the file shows them.
REVOKE ALL ON FUNCTION public._create_quote_from_template_replay_impl_20261015(uuid, uuid, uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._rollover_quote_to_season_replay_impl_20261015(uuid, integer, uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;

DO $postflight$
BEGIN
  IF to_regprocedure('public._create_quote_from_template_replay_impl_20261015(uuid,uuid,uuid,text)')::oid
       IS DISTINCT FROM (SELECT tmpl_oid FROM pg_temp.offseason_quote_lines_tx)
     OR to_regprocedure('public._rollover_quote_to_season_replay_impl_20261015(uuid,integer,uuid,text)')::oid
       IS DISTINCT FROM (SELECT roll_oid FROM pg_temp.offseason_quote_lines_tx) THEN
    RAISE EXCEPTION 'OFFSEASON_QUOTE_LINES_POSTFLIGHT: the replace must keep each function OID';
  END IF;
  IF (SELECT count(*) FROM pg_proc p
       WHERE p.oid IN (to_regprocedure('public._create_quote_from_template_replay_impl_20261015(uuid,uuid,uuid,text)'),
                       to_regprocedure('public._rollover_quote_to_season_replay_impl_20261015(uuid,integer,uuid,text)'))
         AND md5(replace(p.prosrc, chr(13), '')) = CASE p.proname
               WHEN '_create_quote_from_template_replay_impl_20261015' THEN '88e0e35ccc4e072f22b0bb8fb93d49a7'
               ELSE '574248557abac82cdb88594f7030b21f' END
         AND p.proowner = 'postgres'::regrole AND p.prosecdef
         AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
         AND ARRAY(SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                     FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE' ORDER BY 1)
             IS NOT DISTINCT FROM ARRAY['postgres']::text[]) <> 2
     OR NOT has_function_privilege('authenticated', 'public.create_quote_from_template(uuid,uuid,uuid,text)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.rollover_quote_to_season(uuid,integer,uuid,text)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.create_quote_from_template(uuid,uuid,uuid,text)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.rollover_quote_to_season(uuid,integer,uuid,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'OFFSEASON_QUOTE_LINES_POSTFLIGHT: a body, owner, search_path or grant drifted';
  END IF;
END
$postflight$;
