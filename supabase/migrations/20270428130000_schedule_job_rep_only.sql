-- ============================================================================
-- 20270428130000_schedule_job_rep_only
-- Schedule job only by the booking's rep or an admin (#3866; Mason 2026-12-14).
-- STATUS: NOT APPLIED. Main restamps at merge time.
-- ============================================================================
-- WHY: create_job_from_quote_section let any active sales rep make a spray job from any rep's planned booking.
--   Mason's rule (2026-12-14; contract docs/plans/2026-12-14-schedule-job-rep-only-CONTRACT.md): only an active
--   admin, or the active sales rep saved as the booking's rep (quotes.salesman_id), may schedule from it. No creator
--   fallback; order credit (_quote_rep_20270125) is unchanged. A rep without the Job Schedule page may still schedule
--   from their own booking (Mason 2026-12-14), so no page-access check is added.
--
-- WHAT: re-emits _create_job_from_quote_section_replay_impl_20261015 (body from 20261204100000, md5 b567ac08...,
--   matched on production read-only 2026-12-14) with ONE added check, right after its existing quote row lock and
--   before the status checks: refuse QUOTE_NOT_YOUR_BOOKING (42501) unless the caller is an active admin, or an active
--   sales rep equal to the locked row's salesman_id. Every other line is byte for byte the same (md5 pinned).
--   A replay of an already-made job returns its stored result before the check (unchanged order), so a retry after
--   success never fails. A refusal raises, so it writes nothing.
--
-- NOT CHANGED: the public wrapper create_job_from_quote_section (md5 e48e5ae6..., pinned), its grants and replay
--   binding; every other guard in the body; existing jobs and quotes (production has 0 quotes, 2026-12-14).
--
-- ROLLOUT: the deployed screen still shows Schedule job to other reps; their click is refused with the raw error
--   until the screen PR (#3866 part 2) hides it and words the message.
--
-- ROLLBACK: scripts/smoke/schedule-job-rep-only-reverse.sql (one transaction) restores the previous body, and only
--   when the installed body is still this file's (md5 265decfe838f71b3d72d536aa13b1c9b). Jobs made meanwhile stay.
-- ============================================================================
SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE schedule_job_rep_only_tx ON COMMIT DROP AS
SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
BEGIN
  IF to_regclass('pg_temp.schedule_job_rep_only_tx') IS NULL THEN
    RAISE EXCEPTION 'SCHEDULE_JOB_REP_ONLY_PREFLIGHT: apply this file as one transaction';
  END IF;
  IF (SELECT transaction_id FROM pg_temp.schedule_job_rep_only_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'SCHEDULE_JOB_REP_ONLY_PREFLIGHT: apply this file as one transaction';
  END IF;
  -- The installed body must be exactly the one this file replaces (never overwrite a later fix).
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
          WHERE p.oid = to_regprocedure('public._create_job_from_quote_section_replay_impl_20261015(uuid,uuid,uuid,text)')
            AND md5(replace(p.prosrc, chr(13), '')) = 'b567ac08aef7db8c747af5424439d7de'
            AND p.proowner = 'postgres'::regrole AND p.prosecdef AND p.prorettype = 'jsonb'::regtype
            AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
            AND ARRAY(SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                        FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE' ORDER BY 1)
                IS NOT DISTINCT FROM ARRAY['postgres']::text[]) THEN
    RAISE EXCEPTION 'SCHEDULE_JOB_REP_ONLY_PREFLIGHT: the scheduling body is not the expected one (already applied, or changed since)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
          WHERE p.oid = to_regprocedure('public.create_job_from_quote_section(uuid,uuid,uuid,text)')
            AND md5(replace(p.prosrc, chr(13), '')) = 'e48e5ae69a9600a661000e368343ff09') THEN
    RAISE EXCEPTION 'SCHEDULE_JOB_REP_ONLY_PREFLIGHT: the public create_job_from_quote_section wrapper is not the expected one';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                  AND table_name = 'quotes' AND column_name = 'salesman_id' AND data_type = 'uuid') THEN
    RAISE EXCEPTION 'SCHEDULE_JOB_REP_ONLY_PREFLIGHT: quotes.salesman_id is missing';
  END IF;
END
$preflight$;

CREATE OR REPLACE FUNCTION public._create_job_from_quote_section_replay_impl_20261015(p_quote_id uuid, p_section_id uuid, p_performed_by uuid, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid;
  v_existing jsonb; v_quote RECORD; v_section RECORD; v_item RECORD;
  v_job_id uuid; v_job_number text; v_job_date date; v_season integer;
  v_total_acres numeric := 0; v_total_cost_cents bigint := 0;
  v_total_price_cents bigint := 0; v_sort integer := 0;
BEGIN
  v_actor := auth.uid();
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN RAISE EXCEPTION 'ACTOR_MISMATCH'; END IF;
  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = v_actor AND is_active = true AND role IN ('admin', 'sales_rep')) THEN RAISE EXCEPTION 'INSUFFICIENT_ROLE'; END IF;

  IF p_idempotency_key IS NOT NULL THEN
    SELECT result INTO v_existing FROM idempotency_keys WHERE idempotency_key = p_idempotency_key AND operation = 'create_job_from_quote_section';
    IF v_existing IS NOT NULL THEN RETURN v_existing; END IF;
  END IF;

  -- U5 (Codex P2): lock the quote BEFORE the status checks so a concurrent
  -- convert/close (each takes this same row lock first) serializes with job
  -- scheduling — a plain read could pass the guards on a booking another
  -- transaction is mid-way through accepting or closing.
  SELECT q.* INTO v_quote FROM quotes q WHERE q.id = p_quote_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Quote not found: %', p_quote_id; END IF;
  -- #3866 (Mason 2026-12-14): only an active admin, or the active sales rep saved as the booking's rep, may
  -- schedule from it. Read under the row lock above, so an admin changing the rep serializes with this call.
  IF NOT EXISTS (SELECT 1 FROM profiles pr WHERE pr.id = v_actor AND pr.is_active = true
                   AND (pr.role = 'admin' OR (pr.role = 'sales_rep' AND pr.id = v_quote.salesman_id))) THEN
    RAISE EXCEPTION 'QUOTE_NOT_YOUR_BOOKING: only this booking''s rep or an admin can schedule a job from it' USING ERRCODE = '42501';
  END IF;
  IF NOT v_quote.is_planned THEN RAISE EXCEPTION 'Quote must be marked as planned to schedule a job'; END IF;

  -- U5<<< #103: an 'accepted' booking was converted to a chemical SALE (order +
  -- delivery). Scheduling a job from it would re-reserve/double-count the same
  -- product. Block with a distinct token so the UI can point the user to a
  -- standalone job instead. (finding #103, CONFIRMED 2026-07-05)
  IF v_quote.status = 'accepted' THEN
    RAISE EXCEPTION 'QUOTE_ALREADY_CONVERTED: quote % was accepted and converted to a chemical sale (order) — create a standalone job instead of scheduling from this booking', v_quote.quote_number;
  END IF;
  -- >>>U5

  IF v_quote.status IN ('declined', 'expired', 'cancelled', 'closed_by_application', 'closed_short') THEN
    RAISE EXCEPTION 'Cannot schedule job from quote with status: %', v_quote.status;
  END IF;

  -- PRICE LOCK (20261027040000): a job copies the section's prices into job_chemicals, so a
  -- sent booking schedules only at the prices, lines and customer it was last sent with. A
  -- planned draft that was never sent may still be scheduled at its own prices (Mason, 2026-10-14).
  PERFORM public._assert_quote_prices_as_sent(p_quote_id);

  SELECT qs.* INTO v_section FROM quote_sections qs WHERE qs.id = p_section_id AND qs.quote_id = p_quote_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Section not found or does not belong to quote'; END IF;

  IF EXISTS (SELECT 1 FROM jobs WHERE quote_section_id = p_section_id AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'A job already exists for this quote section. Delete or cancel the existing job first.';
  END IF;

  v_job_date := COALESCE(v_section.needed_by_date, (now() AT TIME ZONE 'America/Chicago')::date);
  v_season := CASE WHEN EXTRACT(MONTH FROM v_job_date) >= 10
    THEN EXTRACT(YEAR FROM v_job_date)::integer + 1 ELSE EXTRACT(YEAR FROM v_job_date)::integer END;
  v_job_number := next_job_number();

  INSERT INTO jobs (
    job_number, customer_id, status, job_date, notes, season, quote_id, quote_section_id,
    total_acres, total_cost_cents, total_price_cents, created_by,
    -- U8 (#99): snapshot the booking's commission split onto the job so pay attribution
    -- is locked at scheduling time (the same snapshot rule orders follow — a later quote
    -- or customer split edit must not re-attribute an already-scheduled job).
    commission_split
  ) VALUES (
    v_job_number, v_quote.customer_id, 'scheduled', v_job_date,
    COALESCE(v_section.section_name, 'Untitled') || COALESCE(': ' || v_section.section_header_notes, ''),
    v_season, p_quote_id, p_section_id, 0, 0, 0, v_actor,
    -- Codex R4 P1: a quote with no split locks the empty sentinel (no commission,
    -- order-channel parity) — NULL is reserved for pre-U8 jobs.
    COALESCE(v_quote.commission_split, '{"splits":[]}'::jsonb)
  ) RETURNING id INTO v_job_id;

  IF v_section.field_id IS NOT NULL THEN
    SELECT COALESCE(MAX(qi.acres), 0) INTO v_total_acres FROM quote_items qi WHERE qi.section_id = p_section_id;
    INSERT INTO job_fields (job_id, field_id, acres_to_treat, sort_order) VALUES (v_job_id, v_section.field_id, v_total_acres, 1);
  END IF;

  FOR v_item IN
    SELECT qi.product_id, qi.total_units_needed, qi.price_unit, qi.actual_rate, qi.rate_unit,
           qi.price_per_unit, qi.current_cost, qi.acres, qi.sort_order, p.unit_size
    FROM quote_items qi JOIN products p ON p.id = qi.product_id
    WHERE qi.section_id = p_section_id ORDER BY qi.sort_order
  LOOP
    v_sort := v_sort + 1;
    INSERT INTO job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit,
      cost_per_unit_cents, price_per_unit_cents, sort_order
    ) VALUES (v_job_id, v_item.product_id, COALESCE(v_item.total_units_needed, 0),
      COALESCE(v_item.price_unit, v_item.unit_size), v_item.actual_rate, v_item.rate_unit,
      ROUND(COALESCE(v_item.current_cost, 0) * 100)::bigint,
      ROUND(COALESCE(v_item.price_per_unit, 0) * 100)::bigint, v_sort);
    v_total_cost_cents := v_total_cost_cents + ROUND(COALESCE(v_item.current_cost, 0) * COALESCE(v_item.total_units_needed, 0) * 100)::bigint;
    v_total_price_cents := v_total_price_cents + ROUND(COALESCE(v_item.price_per_unit, 0) * COALESCE(v_item.total_units_needed, 0) * 100)::bigint;
  END LOOP;

  IF v_total_acres = 0 THEN
    SELECT COALESCE(MAX(qi.acres), 0) INTO v_total_acres FROM quote_items qi WHERE qi.section_id = p_section_id;
  END IF;
  UPDATE jobs SET total_acres = v_total_acres, total_cost_cents = v_total_cost_cents, total_price_cents = v_total_price_cents WHERE id = v_job_id;

  -- F1<<< 42P01 fix (plpgsql_check, 2026-06-10): the logging INSERT targeted
  -- the old log relation (named in the migration header; deliberately NOT
  -- spelled here — this comment lands in prosrc, and the self-verification
  -- block asserts the old relation name appears NOWHERE in the deployed
  -- body), which does not exist — every call aborted here at runtime.
  -- Re-pointed to activity_feed using its live column shape, the exact
  -- pattern draw_down_quote logs with; the old jsonb details payload
  -- (job_number / quote_id / quote_number / section_name) is folded into the
  -- description text. Event token 'job_created_from_quote' kept.
  INSERT INTO activity_feed (event_type, description, performed_by,
    related_entity_type, related_entity_id, customer_id)
  VALUES ('job_created_from_quote',
    'Job ' || v_job_number || ' scheduled from quote ' || v_quote.quote_number ||
    COALESCE(' — section ' || v_section.section_name, ''),
    v_actor, 'job', v_job_id, v_quote.customer_id);
  -- >>>F1

  IF p_idempotency_key IS NOT NULL THEN
    INSERT INTO idempotency_keys (idempotency_key, operation, result)
    VALUES (p_idempotency_key, 'create_job_from_quote_section', jsonb_build_object('job_id', v_job_id));
  END IF;

  RETURN jsonb_build_object('job_id', v_job_id);
END;
$function$;

REVOKE ALL ON FUNCTION public._create_job_from_quote_section_replay_impl_20261015(uuid, uuid, uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;

DO $postflight$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
          WHERE p.oid = to_regprocedure('public._create_job_from_quote_section_replay_impl_20261015(uuid,uuid,uuid,text)')
            AND md5(replace(p.prosrc, chr(13), '')) = '265decfe838f71b3d72d536aa13b1c9b'
            AND p.proowner = 'postgres'::regrole AND p.prosecdef AND p.prorettype = 'jsonb'::regtype
            AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
            AND ARRAY(SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                        FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE' ORDER BY 1)
                IS NOT DISTINCT FROM ARRAY['postgres']::text[]) OR NOT EXISTS (SELECT 1 FROM pg_proc p
          WHERE p.oid = to_regprocedure('public.create_job_from_quote_section(uuid,uuid,uuid,text)')
            AND md5(replace(p.prosrc, chr(13), '')) = 'e48e5ae69a9600a661000e368343ff09') THEN
    RAISE EXCEPTION 'SCHEDULE_JOB_REP_ONLY_POSTFLIGHT: the scheduling body, its settings or its grants are not as expected';
  END IF;
END
$postflight$;
