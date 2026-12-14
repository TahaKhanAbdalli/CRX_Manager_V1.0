-- Rollback for 20270420170000_rollover_close_prompt. Run as ONE transaction:
--   psql -X -v ON_ERROR_STOP=1 -1 -f scripts/smoke/rollover-close-prompt-reverse.sql
-- Drops close_rolled_over_source and get_rollover_close_state (and its open-work helper) and restores the rollover
-- body 20270420160000 installed. It refuses unless the body is the one 20270420170000 installed. It KEEPS the Send
-- check (trigger a1_rollover_send_guard_20270417, its helpers), the restore guard (a1_rollover_restore_guard_20270417)
-- and quote_rollover_sources.copied_firm, so a booking
-- rolled over before the rollback is still checked when it is sent (Sol round 4 HIGH 2). New rollovers then record
-- no copied_firm, so only the need-date part of the check applies to them.

SET LOCAL lock_timeout = '5s';
CREATE TEMP TABLE rollover_close_prompt_reverse_tx ON COMMIT DROP AS
SELECT pg_current_xact_id()::text AS transaction_id;

DO $pre$
BEGIN
  IF to_regclass('pg_temp.rollover_close_prompt_reverse_tx') IS NULL THEN
    RAISE EXCEPTION 'ROLLOVER_CLOSE_PROMPT_REVERSE: run this file as one transaction';
  END IF;
  IF (SELECT transaction_id FROM pg_temp.rollover_close_prompt_reverse_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'ROLLOVER_CLOSE_PROMPT_REVERSE: run this file as one transaction';
  END IF;
  IF md5(replace((SELECT prosrc FROM pg_proc
                   WHERE oid = to_regprocedure('public._rollover_quote_to_season_replay_impl_20261015(uuid,integer,uuid,text)')), chr(13), ''))
       IS DISTINCT FROM '211e0475c5d11cad15596f8b4cc2ee90'
     OR to_regprocedure('public.close_rolled_over_source(uuid,uuid,text)') IS NULL THEN
    RAISE EXCEPTION 'ROLLOVER_CLOSE_PROMPT_REVERSE: the rollover body is not the one 20270420170000 installed, or it is already rolled back';
  END IF;
END
$pre$;

DROP FUNCTION public.close_rolled_over_source(uuid, uuid, text);
DROP FUNCTION public.get_rollover_close_state(uuid);
DROP FUNCTION public._rollover_open_work_20270417(uuid);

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
  v_successor text;
BEGIN
  v_actor := auth.uid();
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN RAISE EXCEPTION 'ACTOR_MISMATCH'; END IF;
  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = v_actor AND is_active = true AND role IN ('admin', 'sales_rep')) THEN RAISE EXCEPTION 'INSUFFICIENT_ROLE'; END IF;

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

  -- ONE SUCCESSOR (Sol rounds 5 and 6 HIGH; Taha 2026-12-04): a booking that was already rolled over is not
  -- rolled over again while that successor exists (not deleted), whatever either booking's status, so one
  -- remainder is never copied, and held, twice. The source row lock above serializes two rollovers.
  SELECT q.quote_number INTO v_successor
    FROM quote_rollover_sources r
    JOIN quotes q ON q.id = r.quote_id
   WHERE r.source_quote_id = p_quote_id AND q.deleted_at IS NULL
   ORDER BY r.created_at, q.quote_number
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'ROLLOVER_ALREADY_ROLLED: This booking was already rolled over to %. Open that booking, or delete it before rolling over again.', v_successor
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

  FOR v_section IN
    SELECT * FROM quote_sections WHERE quote_id = p_quote_id ORDER BY sort_order
  LOOP
    INSERT INTO quote_sections (quote_id, section_name, sort_order, section_notes, section_header_notes,
      needed_by_date, confidence, confidence_set_at_switch_on)
    VALUES (v_new_quote_id, v_section.section_name, v_section.sort_order,
      v_section.section_notes, v_section.section_header_notes,
      CASE WHEN v_carry THEN (v_section.needed_by_date + make_interval(years => v_year_shift))::date END,
      CASE WHEN v_carry THEN v_section.confidence END,
      v_carry AND v_section.confidence_set_at_switch_on)
    RETURNING id INTO v_new_section_id;
    IF v_carry AND v_section.confidence IS NOT NULL THEN
      INSERT INTO quote_section_confidence_changes (quote_id, section_id, section_name, from_level, to_level, changed_by, source)
      VALUES (v_new_quote_id, v_new_section_id, COALESCE(v_section.section_name, 'Section'), NULL, v_section.confidence, v_actor, 'rollover');
    END IF;

    FOR v_item IN
      SELECT * FROM quote_items WHERE section_id = v_section.id ORDER BY sort_order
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
            AND (qs2.sort_order, qs2.id, qi2.sort_order, qi2.id)
              < (v_section.sort_order, v_section.id, v_item.sort_order, v_item.id);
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
          v_new_quote_id, v_new_section_id, v_item.product_id, v_item.sort_order,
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
          v_new_quote_id, v_new_section_id, v_item.product_id, v_item.sort_order,
          v_item.notes, v_tier_price, v_current_cost, v_item.suggested_rate,
          v_item.actual_rate, v_item.rate_unit, v_item.acres,
          -- ROLLOVER KEEPS LEVELS: an undrawn line keeps its quantity too (B7: "plus quantities"); without it a
          -- units_direct line (quantity typed, no rate) came over empty and a Firm section held nothing.
          v_item.calc_mode, v_item.price_unit, v_item.total_units_needed
        );
      END IF;
    END LOOP;
  END LOOP;

  RETURN jsonb_build_object(
    'status', 'created',
    'quote_id', v_new_quote_id,
    'quote_number', v_new_quote_number,
    'season', p_new_season,
    'remainder_rollover', v_has_draws
  );
END;
$function$;

REVOKE ALL ON FUNCTION public._rollover_quote_to_season_replay_impl_20261015(uuid, integer, uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;

DO $post$
BEGIN
  IF md5(replace((SELECT prosrc FROM pg_proc
                   WHERE oid = to_regprocedure('public._rollover_quote_to_season_replay_impl_20261015(uuid,integer,uuid,text)')), chr(13), ''))
       IS DISTINCT FROM '4c5a52c759756d300b4f1ee3fdfcea90'
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.quotes'::regclass
                     AND tgname = 'a1_rollover_send_guard_20270417' AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'ROLLOVER_CLOSE_PROMPT_REVERSE: the body did not come back, or the Send check is gone';
  END IF;
END
$post$;
