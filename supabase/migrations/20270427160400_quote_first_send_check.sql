-- ============================================================================
-- 20270427160400_quote_first_send_check
-- KI-193 (#2182): a never-sent draft is checked before its first version is frozen (Taha 2026-12-11).
-- STATUS: NOT APPLIED. Hotfix ahead of v0.5.0, so it is stamped below the migrations waiting on staging.
-- ============================================================================
-- WHY: create_quote_version freezes whatever the quote rows hold. A duplicated quote (duplicate_quote) keeps the
--   old quote's prices; a template draft (create_quote_from_template) has rates but no acres. Emailed without the
--   save that reprices a never-sent draft (save_quote: a draft with no version follows today's tier price, Mason
--   2026-10-14) and without the screen's line checks, it went out at the old price or at $0.00, and conversion then
--   treated that as the sent price. docs/manual/KNOWN_ISSUES.md KI-193.
--
-- WHAT: trigger a_quote_first_send_ready_20270427160400, BEFORE INSERT on quote_versions, first version of a quote
--   only (no earlier version: the moment save_quote's price lock starts). It reads the version's own snapshot (the
--   exact lines being frozen) and refuses with QUOTE_FIRST_SEND_NOT_READY, naming the first line in document order:
--     - a units line with no quantity;
--     - a rate line with neither rate nor acres, a rate but no unit, a rate but no acres, or acres but no rate
--       (the screen's Save checks, now also for any other client);
--     - a line with no manual price whose price is not today's tier price for the quote's tier (save_quote's
--       expression): the draft was never saved at today's prices, so it must be saved first.
--   A manual price (price_override) is the rep's own and is kept. The app saves a never-sent draft before its
--   first send, so this only refuses what skipped that save.
--   create_quote_version is the only writer of quote_versions (20260813080000); the preflight pins its body, which
--   builds the snapshot read here.
--   B7's Send check (_rollover_send_guard_20270417, trigger a1_rollover_send_guard_20270417 on quotes; staging body
--   from 20270420170000, pre md5 bab68894c218d0b1548d65ab024b8022, post af8d268d74628e9232585fbb92bf5195) is
--   re-emitted with one change (Sol HIGH, KI-193): ROLLOVER_SOURCE_CHANGED now refuses, for every product the rollover
--   copied as Firm, any Firm quantity above what the old booking has left, whether or not the old booking changed since
--   the rollover. Any save of a rolled-over draft (the one this check's stale-price refusal asks for, or adding a need
--   date) works its lines out again from rounded acres (588.77 -> 588.80 gal), which used to clear or skip the check.
--   Lowering the Firm quantity to what is left, or moving the section off Firm, still sends; a rep who wants more books
--   it by revising after the first Send (Taha 2026-12-15).
--   The rollover copy (_rollover_quote_to_season_replay_impl_20261015 from 20270424000000, pre md5
--   574248557abac82cdb88594f7030b21f, post c9307649ef39e20f49964ecf1b86e43b) is re-emitted with one change, so
--   that save no longer moves the quantity at all: a partly drawn rate line's acres are the quantity that is left
--   divided by the rate, to six decimals (58.877 ac, not 58.88), and that quantity is copied to 0.01, rounded down, as
--   save_quote keeps it. The line keeps its rate and its mode.
--
-- NOT CHANGED: create_quote_version, save_quote, duplicate_quote, create_quote_from_template, prices, a re-send of a
--   quote that already has a version (its prices are locked), the rest of B7's Send check and its trigger.
--
-- ROLLBACK: scripts/smoke/quote-first-send-check-reverse.sql (one transaction) drops the trigger, its function and
--   quote_is_rollover_draft, and restores B7's staging Send check body and the rollover copy.
-- ============================================================================

SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE quote_first_send_check_20270427160400_tx ON COMMIT DROP AS
SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
BEGIN
  IF to_regclass('pg_temp.quote_first_send_check_20270427160400_tx') IS NULL THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_PREFLIGHT: apply this file as one transaction';
  END IF;
  IF (SELECT transaction_id FROM pg_temp.quote_first_send_check_20270427160400_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_PREFLIGHT: apply this file as one transaction';
  END IF;
  IF to_regprocedure('public._quote_first_send_ready_20270427160400()') IS NOT NULL
     OR to_regprocedure('public.quote_is_rollover_draft(uuid)') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'a_quote_first_send_ready_20270427160400') THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_PREFLIGHT: already applied';
  END IF;
  -- The snapshot this trigger reads is built by the one function that inserts versions: pin it.
  IF (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
        AND p.prosrc ~* 'insert\s+into\s+(public\.)?quote_versions') <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_proc p
        WHERE p.oid = to_regprocedure('public._create_quote_version_owner_impl(uuid,uuid,text,text)')
          -- live's body (20261029100000), or staging's (20270428100000): they differ only in how expires_at is worked out.
          AND md5(replace(p.prosrc, chr(13), '')) IN ('595999efb59402a23a4273beb30b42be', '2bdc517b52fcc63ac6c626449aafd43f')) THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_PREFLIGHT: create_quote_version''s body is neither live''s nor staging''s';
  END IF;
  -- B7's Send check, re-emitted below with one change: the staging body, owner only.
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
                  WHERE p.oid = to_regprocedure('public._rollover_send_guard_20270417()')
                    AND md5(replace(p.prosrc, chr(13), '')) = 'bab68894c218d0b1548d65ab024b8022'
                    AND p.proowner = 'postgres'::regrole AND p.prosecdef
                    AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
                    AND ARRAY(SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                                FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE' ORDER BY 1)
                        IS NOT DISTINCT FROM ARRAY['postgres']::text[])
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.quotes'::regclass
                     AND tgname = 'a1_rollover_send_guard_20270417' AND tgenabled = 'O'
                     AND tgfoid = to_regprocedure('public._rollover_send_guard_20270417()')) THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_PREFLIGHT: B7''s Send check is not the one staging has';
  END IF;
  -- The rollover copy, re-emitted below with one change: the body from 20270424000000, owner only.
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
                  WHERE p.oid = to_regprocedure('public._rollover_quote_to_season_replay_impl_20261015(uuid,integer,uuid,text)')
                    AND md5(replace(p.prosrc, chr(13), '')) = '574248557abac82cdb88594f7030b21f'
                    AND p.proowner = 'postgres'::regrole AND p.prosecdef
                    AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
                    AND ARRAY(SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                                FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE' ORDER BY 1)
                        IS NOT DISTINCT FROM ARRAY['postgres']::text[]) THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_PREFLIGHT: the rollover copy is not the one 20270424000000 installed';
  END IF;
  IF (SELECT format_type(atttypid, atttypmod) FROM pg_attribute
       WHERE attrelid = 'public.quote_versions'::regclass AND attname = 'snapshot_data' AND NOT attisdropped) IS DISTINCT FROM 'jsonb' THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_PREFLIGHT: quote_versions.snapshot_data is not jsonb';
  END IF;
END
$preflight$;

CREATE FUNCTION public._quote_first_send_ready_20270427160400()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_tier text;
  v_bad record;
BEGIN
  -- First send only: once a quote has a version its prices are locked (save_quote) and it is not checked again.
  IF EXISTS (SELECT 1 FROM quote_versions WHERE quote_id = NEW.quote_id) THEN
    RETURN NEW;
  END IF;
  -- save_quote prices at the quote's tier, tier 1 when none is given.
  v_tier := COALESCE(NEW.snapshot_data->'quote'->>'tier', '1');

  -- The lines being frozen, as the version records them, in document order.
  SELECT q.product_name, q.section_name, COALESCE(q.line_problem, CASE
         WHEN q.typed_price IS DISTINCT FROM q.price AND q.typed_price IS NOT NULL THEN
           format('is at $%s, not the $%s typed on the line. Save the quote, check it, then send it',
             to_char(q.price, 'FM999999990.00'), to_char(q.typed_price, 'FM999999990.00'))
         WHEN q.stale AND q.tier_price IS NULL THEN
           'has no price for this quote''s tier. Type a price on the line, or set the product''s prices first (give it a $0 price if you give it away)'
         WHEN q.stale THEN
           format('is at $%s, not today''s tier %s price of $%s. Save the quote to take today''s prices, check them, then send it',
             to_char(q.price, 'FM999999990.00'), v_tier, to_char(q.tier_price, 'FM999999990.00')) END) AS problem
    INTO v_bad
    FROM (
      SELECT COALESCE(NULLIF(btrim(i->>'product_name'), ''), 'A product') AS product_name,
             COALESCE(NULLIF(btrim(s->>'section_name'), ''), 'a section') AS section_name,
             CASE
               WHEN COALESCE(i->>'calc_mode', 'rate_acres') = 'units_direct' THEN
                 CASE WHEN COALESCE((i->>'total_units_needed')::numeric, 0) <= 0 THEN 'has no units needed set' END
               WHEN COALESCE((i->>'actual_rate')::numeric, 0) <= 0 AND COALESCE((i->>'acres')::numeric, 0) <= 0
                 THEN 'has no rate or acres set'
               WHEN COALESCE((i->>'actual_rate')::numeric, 0) > 0 AND NULLIF(btrim(i->>'rate_unit'), '') IS NULL
                 THEN 'has a rate but no rate unit'
               WHEN COALESCE((i->>'actual_rate')::numeric, 0) > 0 AND NOT EXISTS
                 (SELECT 1 FROM unit_conversions u WHERE lower(u.unit) = lower(i->>'rate_unit'))
                 THEN 'has an unknown rate unit; pick a unit from the list'
               WHEN COALESCE((i->>'actual_rate')::numeric, 0) > 0 AND COALESCE((i->>'acres')::numeric, 0) <= 0
                 THEN 'has a rate but no acres'
               WHEN COALESCE((i->>'acres')::numeric, 0) > 0 AND COALESCE((i->>'actual_rate')::numeric, 0) <= 0
                 THEN 'has acres but no rate'
               WHEN COALESCE((i->>'total_units_needed')::numeric, 0) <= 0
                 THEN 'has no quantity. Save the quote, check its rate, acres and unit, then send it'
             END AS line_problem,
             -- A missing catalog price is not a $0 one (20261105190000, QUOTE_PRICE_MISSING, refuses it at save too).
             (i->>'price_override') IS NULL AND (t.price IS NULL OR (i->>'price_per_unit')::numeric IS DISTINCT FROM t.price)
               -- save_quote keeps the stored price of a line whose section has a live job, on a draft too (Mason,
               -- 2026-11-18); the same live job (not deleted, not cancelled) exempts it here.
               AND NOT EXISTS (SELECT 1 FROM quote_items qi JOIN jobs j ON j.quote_section_id = qi.section_id
                                WHERE qi.id = (i->>'quote_item_id')::uuid
                                  AND j.deleted_at IS NULL AND j.status <> 'cancelled') AS stale,
             (i->>'price_per_unit')::numeric AS price, (i->>'price_override')::numeric AS typed_price, t.price AS tier_price,
             (s->>'sort_order')::integer AS s_order, s_n, (i->>'sort_order')::integer AS i_order, i_n
        FROM jsonb_array_elements(COALESCE(NEW.snapshot_data->'sections', '[]'::jsonb)) WITH ORDINALITY AS sec(s, s_n)
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(s->'items', '[]'::jsonb)) WITH ORDINALITY AS it(i, i_n)
        LEFT JOIN products p ON p.id = (i->>'product_id')::uuid
        -- save_quote's price for a line with no manual price on a draft that was never sent.
        CROSS JOIN LATERAL (SELECT CASE v_tier
            WHEN '1' THEN p.tier1_price
            WHEN '2' THEN COALESCE(p.tier2_price, p.tier1_price)
            ELSE COALESCE(p.tier3_price, p.tier1_price) END AS price) t
    ) q
   WHERE q.line_problem IS NOT NULL OR q.stale OR (q.typed_price IS NOT NULL AND q.typed_price IS DISTINCT FROM q.price)
   ORDER BY q.s_order, q.s_n, q.i_order, q.i_n
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_NOT_READY: "%" in "%" %. Nothing was sent.', v_bad.product_name, v_bad.section_name, v_bad.problem
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public._quote_first_send_ready_20270427160400() FROM PUBLIC, anon, authenticated, service_role;

-- Read-only, for the quote screen: is this a never-sent draft made by a rollover? (Taha 2026-12-11, D1: a rolled-over
-- draft skips the screen's pre-send save, which would re-derive its copied quantities from rounded acres and slip
-- past B7's Send check; duplicates and template drafts keep the save.) Sales roles only; a boolean, no other data.
CREATE FUNCTION public.quote_is_rollover_draft(p_quote_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $rollover_draft$
DECLARE
  v_actor uuid := auth.uid();
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = v_actor AND is_active = true AND role IN ('admin', 'sales_rep')) THEN
    RAISE EXCEPTION 'INSUFFICIENT_ROLE';
  END IF;
  -- A draft made by rollover_quote_to_season (its link row), never sent: the screen sends it as rolled over,
  -- without the pre-send save that would work its quantities out again (Taha 2026-12-11, D1).
  RETURN EXISTS (SELECT 1 FROM quote_rollover_sources r JOIN quotes q ON q.id = r.quote_id
                  WHERE r.quote_id = p_quote_id AND q.deleted_at IS NULL
                    AND NOT EXISTS (SELECT 1 FROM quote_versions v WHERE v.quote_id = p_quote_id));
END;
$rollover_draft$;

REVOKE ALL ON FUNCTION public.quote_is_rollover_draft(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.quote_is_rollover_draft(uuid) TO authenticated, service_role;

-- B7's Send check: one change, marked KI-193 (Sol HIGH). Everything else is the staging body, byte for byte.
CREATE OR REPLACE FUNCTION public._rollover_send_guard_20270417()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $guard$
DECLARE
  v_src quote_rollover_sources%ROWTYPE;
  v_section text;
  v_bad record;
  v_parent record;
BEGIN
  SELECT * INTO v_src FROM quote_rollover_sources WHERE quote_id = NEW.id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  -- First Send only: a booking that already passed this check and goes back to sent later (an order cancelled, a
  -- status reverted) is not checked again (attack HIGH 1; Taha 2026-12-08).
  IF v_src.send_checked_at IS NOT NULL THEN
    RETURN NEW;
  END IF;

  -- The booking this came from was itself rolled over and never sent (Sol B7 HIGH 1): sending this one first would
  -- let three bookings hold one remainder, with no close offered for the unsent middle one. Only while that booking is
  -- still a draft (it could still be sent and hold) or was deleted: one cancelled, expired or otherwise finished
  -- unsent holds nothing and can't be sent, and this booking was copied from it blank (Mason's review MED 2).
  SELECT q.quote_number, q.deleted_at IS NOT NULL AS gone INTO v_parent
    FROM quote_rollover_sources r
    JOIN quotes q ON q.id = r.quote_id
   WHERE r.quote_id = v_src.source_quote_id AND r.send_checked_at IS NULL
     AND (q.deleted_at IS NOT NULL OR q.status = 'draft');
  IF FOUND THEN
    IF v_parent.gone THEN
      RAISE EXCEPTION 'ROLLOVER_SOURCE_NOT_SENT: % (the booking this was rolled over from) was deleted before it was sent, so this booking can''t be sent (a booking rolls over only once). Delete this one.', v_parent.quote_number
        USING ERRCODE = 'P0001';
    END IF;
    RAISE EXCEPTION 'ROLLOVER_SOURCE_NOT_SENT: % (the booking this was rolled over from) hasn''t been sent yet. Send it first, then send this one.', v_parent.quote_number
      USING ERRCODE = 'P0001';
  END IF;

  -- a. A Firm section needs a need date before a rolled-over booking is sent (its hold expires from it).
  SELECT COALESCE(NULLIF(btrim(section_name), ''), 'A Firm section') INTO v_section
    FROM quote_sections
   WHERE quote_id = NEW.id AND confidence = 'firm' AND needed_by_date IS NULL
   ORDER BY sort_order, id
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'ROLLOVER_FIRM_NEEDS_DATE: % has no need date. Give each Firm section a need date before sending.', v_section
      USING ERRCODE = 'P0001';
  END IF;

  -- One successor per old booking (attack MED; Sol B7 r2 HIGH 1 and 4): another booking rolled over from the same one
  -- stops this Send while it is live, or if it was ever sent, checked or drawn on, even after a delete. Such siblings
  -- come only from before B7 or from a rollback window (B7 rolls a booking over once); a deleted, never-sent,
  -- undrawn draft is ignored.
  SELECT q.quote_number, q.deleted_at IS NOT NULL AS gone INTO v_parent
    FROM quote_rollover_sources r
    JOIN quotes q ON q.id = r.quote_id
   WHERE r.source_quote_id = v_src.source_quote_id AND r.quote_id <> NEW.id
     AND (q.deleted_at IS NULL
          OR r.send_checked_at IS NOT NULL
          OR q.status NOT IN ('draft', 'cancelled')
          OR EXISTS (SELECT 1 FROM quote_versions v WHERE v.quote_id = q.id)
          OR EXISTS (SELECT 1 FROM quote_product_draws d WHERE d.quote_id = q.id)
          OR EXISTS (SELECT 1 FROM job_product_draws d WHERE d.quote_id = q.id))
   ORDER BY q.deleted_at IS NOT NULL, q.quote_number
   LIMIT 1;
  IF FOUND THEN
    IF v_parent.gone THEN
      RAISE EXCEPTION 'ROLLOVER_ALREADY_ROLLED: last season''s booking was already rolled over to %, which was sent or drawn on before it was deleted. This booking can''t be sent; delete it.', v_parent.quote_number
        USING ERRCODE = 'P0001';
    END IF;
    RAISE EXCEPTION 'ROLLOVER_ALREADY_ROLLED: last season''s booking was also rolled over to %. Delete one of the two, then send.', v_parent.quote_number
      USING ERRCODE = 'P0001';
  END IF;

  -- Mark the first Send now: if a check below refuses, the whole update rolls back with the mark.
  UPDATE quote_rollover_sources SET send_checked_at = now() WHERE quote_id = NEW.id;

  -- b. Nothing was carried (a finished source): nothing to compare.
  IF v_src.copied_firm IS NULL THEN
    RETURN NEW;
  END IF;
  -- Draw writers lock the old booking's row: wait for one in flight before reading its draws.
  PERFORM 1 FROM quotes WHERE id = v_src.source_quote_id FOR SHARE;
  SELECT p.product_name, COALESCE(p.inventory_unit, '') AS unit, c.value::numeric AS copied, COALESCE(r.value::numeric, 0) AS left_now,
         COALESCE((public._rollover_firm_qty_20270417(NEW.id)->>c.key)::numeric, 0) AS holds_now
    INTO v_bad
    FROM jsonb_each_text(v_src.copied_firm) c
    -- LEFT JOIN: a product no longer Firm on the old booking (section removed or moved to Maybe) has 0 Firm left.
    LEFT JOIN jsonb_each_text(public._rollover_firm_remainder_20270417(v_src.source_quote_id)) r ON r.key = c.key
    JOIN products p ON p.id::text = c.key
   -- KI-193 (Sol HIGH; Taha 2026-12-15): any Firm quantity above what is left, whether or not the old booking changed
   -- since. A save works a rolled-over line out again from its rounded acres (588.77 -> 588.80 gal), so even an
   -- untouched old booking could be over-held. More than is left goes on after the first Send, by revising.
   WHERE COALESCE((public._rollover_firm_qty_20270417(NEW.id)->>c.key)::numeric, 0) > COALESCE(r.value::numeric, 0)
   ORDER BY p.product_name
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'ROLLOVER_SOURCE_CHANGED: Check %: last season''s booking now has % % Firm left, but this booking holds % (it copied %). Lower its Firm quantity to % or less (on a rate line, lower the acres), then send. To book more, revise it after it is sent.',
      v_bad.product_name, trim_scale(v_bad.left_now), v_bad.unit, trim_scale(v_bad.holds_now), trim_scale(v_bad.copied), trim_scale(v_bad.left_now)
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$guard$;

REVOKE ALL ON FUNCTION public._rollover_send_guard_20270417() FROM PUBLIC, anon, authenticated, service_role;

-- The rollover copy (20270424000000) with one change, marked KI-193: a partly drawn rate line's acres are worked out
-- from the quantity that is left (to 0.01, rounded down), so a save gives that quantity back. It keeps its rate and its mode.
CREATE OR REPLACE FUNCTION public._rollover_quote_to_season_replay_impl_20261015(p_quote_id uuid, p_new_season integer, p_performed_by uuid, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $rollover$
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
  v_per_acre numeric;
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
      SELECT COALESCE(SUM(GREATEST(TRUNC(b.booked - COALESCE(d.quantity_drawn, 0) - COALESCE(jd.qty, 0), 2), 0)), 0)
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
          -- KI-193: save_quote keeps quantities to 0.01, so a part of a line is copied to 0.01, rounded down: after a
          -- pint pickup 588.875 gal left copies 588.87, and no save can make it 588.88, more than is left.
          IF v_new_tun < v_item_tun THEN
            v_new_tun := TRUNC(v_new_tun, 2);
          END IF;
          IF v_new_tun <= 0 THEN
            CONTINUE;
          END IF;
          IF v_new_tun = v_item_tun THEN
            v_new_acres := v_item.acres;
          ELSIF v_item.acres IS NOT NULL AND v_item_tun > 0 THEN
            -- KI-193 (Sol HIGH): the acres that give back exactly the quantity that is left at this rate, by save_quote's
            -- own sum, to six decimals (588.77 gal at 10 gal/ac is 58.877 ac; 58.88 made the next save 588.80), or twelve
            -- at more units an acre than six can hold to 0.01. Scaling
            -- the old acres is not enough: the old quantity was rounded, and the next save could lose 0.01. The line
            -- stays a rate line. A line with a typed quantity keeps it on a save, so its acres are only scaled.
            SELECT CASE WHEN COALESCE(v_item.calc_mode, 'rate_acres') = 'rate_acres' AND v_item.acres > 0 THEN
                     v_item.actual_rate * COALESCE((SELECT max(u.factor_oz) FROM unit_conversions u WHERE lower(u.unit) = lower(v_item.rate_unit)), 1)
                     / NULLIF(COALESCE((SELECT max(u.factor_oz) FROM unit_conversions u
                                         WHERE lower(u.unit) = lower(COALESCE(p.inventory_unit, p.unit_size, 'Ea'))), 1), 0) END
              INTO v_per_acre FROM products p WHERE p.id = v_item.product_id;
            v_new_acres := ROUND(CASE WHEN v_per_acre > 0 THEN v_new_tun / v_per_acre
                                      ELSE v_item.acres * v_new_tun / v_item_tun END,
                                 CASE WHEN v_per_acre > 5000 THEN 12 ELSE 6 END);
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
$rollover$;

REVOKE ALL ON FUNCTION public._rollover_quote_to_season_replay_impl_20261015(uuid, integer, uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER a_quote_first_send_ready_20270427160400
  BEFORE INSERT ON public.quote_versions
  FOR EACH ROW
  EXECUTE FUNCTION public._quote_first_send_ready_20270427160400();

DO $postflight$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.quote_versions'::regclass
                  AND tgname = 'a_quote_first_send_ready_20270427160400' AND tgenabled = 'O'
                  AND tgfoid = to_regprocedure('public._quote_first_send_ready_20270427160400()')
                  AND (tgtype & 2) <> 0 AND (tgtype & 4) <> 0 AND (tgtype & 1) <> 0)  -- BEFORE, INSERT, ROW
     OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure('public._quote_first_send_ready_20270427160400()')
                  AND md5(replace(p.prosrc, chr(13), '')) = 'b2843558cb670a973ec54f3cebd4bf58'
                  AND p.proowner = 'postgres'::regrole AND p.prosecdef
                  AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
                  AND ARRAY(SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                              FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE' ORDER BY 1)
                      IS NOT DISTINCT FROM ARRAY['postgres']::text[]) THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_POSTFLIGHT: the trigger, body, owner, search_path or grant drifted';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure('public.quote_is_rollover_draft(uuid)')
                  AND md5(replace(p.prosrc, chr(13), '')) = 'eaeb2a66e7ebd36a483d0756f2ee26f1'
                  AND p.proowner = 'postgres'::regrole AND p.prosecdef AND p.provolatile = 's'
                  AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
                  AND ARRAY(SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                              FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE' ORDER BY 1)
                      IS NOT DISTINCT FROM ARRAY['authenticated', 'postgres', 'service_role']::text[]) THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_POSTFLIGHT: quote_is_rollover_draft body, owner, search_path or grant drifted';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure('public._rollover_send_guard_20270417()')
                  AND md5(replace(p.prosrc, chr(13), '')) = 'af8d268d74628e9232585fbb92bf5195'
                  AND p.proowner = 'postgres'::regrole AND p.prosecdef
                  AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
                  AND ARRAY(SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                              FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE' ORDER BY 1)
                      IS NOT DISTINCT FROM ARRAY['postgres']::text[])
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.quotes'::regclass
                     AND tgname = 'a1_rollover_send_guard_20270417' AND tgenabled = 'O'
                     AND tgfoid = to_regprocedure('public._rollover_send_guard_20270417()')) THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_POSTFLIGHT: B7''s Send check body, owner, search_path, grant or trigger drifted';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
                  WHERE p.oid = to_regprocedure('public._rollover_quote_to_season_replay_impl_20261015(uuid,integer,uuid,text)')
                    AND md5(replace(p.prosrc, chr(13), '')) = 'c9307649ef39e20f49964ecf1b86e43b'
                    AND p.proowner = 'postgres'::regrole AND p.prosecdef
                    AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
                    AND ARRAY(SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                                FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE' ORDER BY 1)
                        IS NOT DISTINCT FROM ARRAY['postgres']::text[]) THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_POSTFLIGHT: the rollover copy''s body, owner, search_path or grant drifted';
  END IF;
END
$postflight$;
