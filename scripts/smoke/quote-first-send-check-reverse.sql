-- Rollback for 20270427160200_quote_first_send_check. Run as ONE transaction:
--   psql -X -v ON_ERROR_STOP=1 -1 -f scripts/smoke/quote-first-send-check-reverse.sql
-- Drops the first-send check (trigger a_quote_first_send_ready_20270427160200, its function, and quote_is_rollover_draft): a never-sent draft
-- is again frozen as stored (KI-193 reopens; without quote_is_rollover_draft, Email no longer saves it first either). Restores B7's staging Send check body
-- (20270420170000): a saved rolled-over draft whose Firm quantity moved off the copy again skips ROLLOVER_SOURCE_CHANGED.
-- Versions already made are untouched.
-- It refuses unless the trigger and function are the ones 20270427160200 installed (a later fix is never dropped).

SET LOCAL lock_timeout = '5s';
CREATE TEMP TABLE quote_first_send_check_reverse_20270427160200_tx ON COMMIT DROP AS
SELECT pg_current_xact_id()::text AS transaction_id;

DO $pre$
BEGIN
  IF to_regclass('pg_temp.quote_first_send_check_reverse_20270427160200_tx') IS NULL THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_REVERSE: run this file as one transaction';
  END IF;
  IF (SELECT transaction_id FROM pg_temp.quote_first_send_check_reverse_20270427160200_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_REVERSE: run this file as one transaction';
  END IF;
  -- tgtype 7 = ROW, BEFORE, INSERT only; enabled as applied.
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.quote_versions'::regclass
                  AND tgname = 'a_quote_first_send_ready_20270427160200' AND tgenabled = 'O' AND tgtype = 7
                  AND tgfoid = to_regprocedure('public._quote_first_send_ready_20270427160200()'))
     OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure('public._quote_first_send_ready_20270427160200()')
                  AND md5(replace(p.prosrc, chr(13), '')) = '4ae5f1dae2c9702c58937cd408c9fea9')
     OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure('public.quote_is_rollover_draft(uuid)')
                  AND md5(replace(p.prosrc, chr(13), '')) = 'eaeb2a66e7ebd36a483d0756f2ee26f1')
     OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure('public._rollover_send_guard_20270417()')
                  AND md5(replace(p.prosrc, chr(13), '')) = 'af8d268d74628e9232585fbb92bf5195') THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_REVERSE: the check is not the one 20270427160200 installed; write a reviewed rollback for the current one instead';
  END IF;
END
$pre$;

DROP TRIGGER a_quote_first_send_ready_20270427160200 ON public.quote_versions;
DROP FUNCTION public._quote_first_send_ready_20270427160200();
DROP FUNCTION public.quote_is_rollover_draft(uuid);

-- B7's Send check as staging has it (20270420170000), byte for byte.
CREATE OR REPLACE FUNCTION public._rollover_send_guard_20270417()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $b7_guard$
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
  SELECT p.product_name, COALESCE(p.inventory_unit, '') AS unit, c.value::numeric AS copied, COALESCE(r.value::numeric, 0) AS left_now
    INTO v_bad
    FROM jsonb_each_text(v_src.copied_firm) c
    -- LEFT JOIN: a product no longer Firm on the old booking (section removed or moved to Maybe) has 0 Firm left.
    LEFT JOIN jsonb_each_text(public._rollover_firm_remainder_20270417(v_src.source_quote_id)) r ON r.key = c.key
    JOIN products p ON p.id::text = c.key
   WHERE c.value::numeric > COALESCE(r.value::numeric, 0)
     AND (public._rollover_firm_qty_20270417(NEW.id)->>c.key)::numeric IS NOT DISTINCT FROM c.value::numeric
   ORDER BY p.product_name
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'ROLLOVER_SOURCE_CHANGED: Check %: last season''s booking now has % % Firm left (drawn on or changed since you rolled it over), but this booking still holds the % it copied. Change the Firm quantity, then send.',
      v_bad.product_name, trim_scale(v_bad.left_now), v_bad.unit, trim_scale(v_bad.copied)
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$b7_guard$;

REVOKE ALL ON FUNCTION public._rollover_send_guard_20270417() FROM PUBLIC, anon, authenticated, service_role;

DO $post$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure('public._rollover_send_guard_20270417()')
                  AND md5(replace(p.prosrc, chr(13), '')) = 'bab68894c218d0b1548d65ab024b8022') THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_REVERSE: B7''s Send check body did not come back';
  END IF;
END
$post$;
