-- Tell a program's owner when another rep's job counts acres toward it (#2819 follow-up).
-- Mason, 2026-12-03: "no approval from the program's owner; notify them when another rep's job adds acres".
-- Taha, 2026-12-09 ("A A"): the owner is the program quote's creator (quotes.created_by); notify only the owner.
-- Taha, 2026-12-09 ("2819 A"): an owner whose Jobs page is off gets a short notice with no job details.
--
-- WHAT THIS DOES
-- Re-creates set_job_payer_program_link from 20270410160000 (no later migration redefines it), byte-identical except one
-- added block: after a link is set to a plan that differs from the previous one, if that plan's quote has a creator who is
-- not the person saving, insert one row into notifications for that creator:
--   title 'Acres added to your program', message '<who> linked <field> on job <job number> to <quote number> · <plan>
--   (section <n>) for <paying farm>.' (the plan label the Job Detail picker shows), notification_type 'payer_program_link',
--   related to the job (related_entity_type 'job', the job id), created_by the person saving (the bell shows "From <name>").
--   The full notice goes only to an owner who could read this link in the app (Taha, 2026-12-10, refining 2026-12-09
--   "2819 A"; the rule of _can_read_job_payer_programs(ARRAY['jobs', 'program-tracker'])): an active admin, or an active
--   sales rep with neither 'jobs' nor 'program-tracker' in denied_pages. Anyone else (Jobs or Program Tracker off, a role
--   with no Jobs page such as office or driver, an applicator, or a deactivated owner) gets a short notice instead:
--   'Acres were added to your program <quote number> ·
--   <plan> (section <n>).', related to the quote (related_entity_type 'quote', the quote id), so no job id, job number,
--   field, farm or sender name reaches them; created_by is NULL (a system notice), so the bell shows no "From <name>".
-- No notice when: the owner links it themselves, the link is cleared, the same plan is saved again, the quote has no creator,
-- or the call is an exact replay (a replay returns the saved receipt before any write). No admin notice. If the notice
-- cannot be written, the link still saves and the failure goes to failed_notifications (the delivery assignment notice's
-- rule), so a notice can never block or undo a link. No approval step,
-- no UI change, no change to who may link, to the link, its history row, the program totals, money or stock.
-- Only this function writes the notice type (Sol MED, Taha 2026-12-10): a RESTRICTIVE insert policy on notifications,
-- notifications_payer_program_link_workflow_only, refuses a 'payer_program_link' row from the browser's role (a rep could
-- otherwise write one that looks like a real link), the same way notifications_damage_workflow_only reserves
-- 'po_damaged_received'. Every other notice a rep may send is unchanged; the SECURITY DEFINER function is not subject to it.
-- Owner, SECURITY DEFINER, volatility, search_path and the EXECUTE grants are kept (CREATE OR REPLACE keeps the ACL; the
-- postflight pins it).
--
-- HOW IT APPLIES: the whole file (lock, checks, replacement, final checks) is ONE `DO` statement, so it is all or nothing
-- in any apply mode: the Supabase migration runner, `psql -1`, or plain `psql -f` without ON_ERROR_STOP. The fingerprint
-- query lives inside it (no session helper). A refused apply raises and changes nothing, but plain `psql -f` still exits 0:
-- apply with the migration runner or `psql -v ON_ERROR_STOP=1`.
--
-- PINS: one md5 over the function's body (CRLF read as LF, as applied files may carry CRLF), kind, language, return type,
-- planner support, security mode, strict, volatility, leakproof, cost, parallel, owner, settings, argument list and sorted
-- EXECUTE grants. It first locks the function with a no-op `REVOKE GRANT OPTION FOR EXECUTE ... FROM postgres` (rewrites
-- the catalog row, changes no value), so a change committed earlier is seen and a later one waits, then fails. It turns
-- quote_all_identifiers off for itself (the fingerprint renders names) and restores it and lock_timeout at the end. Refuses
-- unless the function exists and is 20270410160000's, it is the only set_job_payer_program_link in public, notifications has
-- the seven columns the insert writes, notifications has no CHECK constraint (none today; one could refuse the notice), row
-- security is on for notifications and the reserving policy does not exist yet. The postflight refuses unless the function
-- is exactly this file's and the policy is exactly the one above. The pins come from a replay of every migration on
-- staging 7f95192a0; read the live md5 (read-only) before applying, and restamp if staging's
-- newest stamp passes this file's.
--
-- ROLLBACK: scripts/smoke/program-owner-link-notice-reverse.sql (preflight expects THIS file's definition, postflight the
-- 20270410160000 one; it also drops the reserving policy). Notices already sent stay in the owners' bells (they are ordinary notifications rows).
--
-- Proof: node scripts/smoke/prove-program-owner-link-notice-real-schema.mjs; smoke: scripts/smoke/smoke-program-owner-link-notice.sql
-- ORDERING: above staging's newest 20270423110000.

DO $apply$
DECLARE
  v_lock_timeout text := current_setting('lock_timeout');
  v_quote_all text := current_setting('quote_all_identifiers');
  v_search_path text := current_setting('search_path');
  -- One md5 over the body (CRLF read as LF) and every catalog property listed above. It lives inside this
  -- statement, so no helper already in the session can stand in for it.
  v_fp_sql CONSTANT text := $fp$
  SELECT md5(replace(p.prosrc, chr(13) || chr(10), chr(10)) || '|' || p.prokind::text
    || '|' || (SELECT l.lanname::text FROM pg_catalog.pg_language l WHERE l.oid = p.prolang)
    || '|' || p.prorettype::regtype::text || '|' || p.proretset::text || '|' || p.prosupport::text
    || '|' || p.prosecdef::text || '|' || p.proisstrict::text || '|' || p.provolatile::text
    || '|' || p.proleakproof::text || '|' || p.procost::text || '|' || p.proparallel::text || '|' || p.proowner::regrole::text
    || '|' || COALESCE((SELECT string_agg(c, chr(31) ORDER BY c) FROM pg_catalog.unnest(p.proconfig) AS u(c)), '<none>')
    || '|' || pg_catalog.pg_get_function_arguments(p.oid)
    || '|' || CASE WHEN p.proacl IS NULL THEN '<default>' ELSE COALESCE((SELECT string_agg(g, chr(31) ORDER BY g) FROM (
         SELECT CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END || ':' || a.privilege_type || ':'
           || a.is_grantable::text || ':' || a.grantor::regrole::text AS g FROM pg_catalog.aclexplode(p.proacl) a) x), '<empty>') END)
    FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure($1)
  $fp$;
  v_fp text;
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
  -- The fingerprint renders names; quoting every identifier would change it.
  PERFORM pg_catalog.set_config('quote_all_identifiers', 'off', true);
  -- ...and resolves its built-ins from pg_catalog first, whatever the session's search_path.
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, public, pg_temp', true);
  -- Each check below reads the catalog afresh, after the lock: only READ COMMITTED does that.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'PROGRAM_OWNER_NOTICE_PREFLIGHT: run at READ COMMITTED (the checks must see every committed definition)';
  END IF;

  IF pg_catalog.to_regprocedure('public.set_job_payer_program_link(uuid,uuid,uuid,uuid,uuid,text)') IS NULL THEN
    RAISE EXCEPTION 'PROGRAM_OWNER_NOTICE_PREFLIGHT: set_job_payer_program_link(uuid,uuid,uuid,uuid,uuid,text) is missing';
  END IF;
  -- Lock the definition (a no-op: see PINS above).
  REVOKE GRANT OPTION FOR EXECUTE ON FUNCTION public.set_job_payer_program_link(uuid,uuid,uuid,uuid,uuid,text) FROM postgres;

  EXECUTE v_fp_sql INTO v_fp USING 'public.set_job_payer_program_link(uuid,uuid,uuid,uuid,uuid,text)';
  IF v_fp IS DISTINCT FROM '584ca56e5a5cd4f35775ca560470e44b' THEN
    RAISE EXCEPTION 'PROGRAM_OWNER_NOTICE_PREFLIGHT: set_job_payer_program_link is not the reviewed 20270410160000 definition (missing, drifted or already replaced)';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_proc WHERE pronamespace = 'public'::pg_catalog.regnamespace AND proname = 'set_job_payer_program_link') <> 1 THEN
    RAISE EXCEPTION 'PROGRAM_OWNER_NOTICE_PREFLIGHT: an extra overload of set_job_payer_program_link exists in public';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_attribute WHERE attrelid = 'public.notifications'::pg_catalog.regclass AND NOT attisdropped
        AND (attname, pg_catalog.format_type(atttypid, atttypmod)) IN (('user_id', 'uuid'), ('title', 'text'), ('message', 'text'),
          ('notification_type', 'text'), ('related_entity_type', 'text'), ('related_entity_id', 'uuid'), ('created_by', 'uuid'))) <> 7 THEN
    RAISE EXCEPTION 'PROGRAM_OWNER_NOTICE_PREFLIGHT: notifications does not have the columns the notice writes';
  END IF;
  -- A CHECK (say, a list of notification types) could refuse the notice and so the link save; there is none today.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'public.notifications'::pg_catalog.regclass AND contype = 'c') THEN
    RAISE EXCEPTION 'PROGRAM_OWNER_NOTICE_PREFLIGHT: notifications has a CHECK constraint the notice was not reviewed against';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_catalog.pg_class WHERE oid = 'public.notifications'::pg_catalog.regclass) THEN
    RAISE EXCEPTION 'PROGRAM_OWNER_NOTICE_PREFLIGHT: row security is off on notifications (the reserving policy would do nothing)';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'public.notifications'::pg_catalog.regclass
               AND polname = 'notifications_payer_program_link_workflow_only') THEN
    RAISE EXCEPTION 'PROGRAM_OWNER_NOTICE_PREFLIGHT: notifications_payer_program_link_workflow_only already exists';
  END IF;

  EXECUTE $create_link$
CREATE OR REPLACE FUNCTION public.set_job_payer_program_link(
  p_job_id uuid, p_field_id uuid, p_payer_id uuid, p_section_id uuid,
  p_expected_section_id uuid, p_idempotency_key text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_operation text := 'set_job_payer_program_link';
  v_existing uuid;
  v_existing_quote_id uuid;
  v_quote_id uuid;
  v_booking_id uuid;
  v_booking_section_id uuid;
  v_job_creator uuid;
  v_section_booking_id uuid;
  v_locked_section_booking_id uuid;
  v_fingerprint text;
  v_replay jsonb;
  v_result jsonb;
BEGIN
  IF NOT (public.is_admin() OR public.is_sales_rep()) THEN
    RAISE EXCEPTION 'PAYER_PROGRAM_ACCESS_DENIED' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM public._require_job_payer_program_access();
  IF p_field_id IS NULL OR p_payer_id IS NULL THEN
    RAISE EXCEPTION 'PAYER_PROGRAM_PLAN_UNAVAILABLE';
  END IF;
  IF p_idempotency_key IS NULL
     OR p_idempotency_key !~ '[^[:space:]]'
     OR p_idempotency_key COLLATE "C" ~ '[^!-~]' THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED';
  END IF;

  v_fingerprint := encode(extensions.digest(convert_to(jsonb_build_array(
    p_job_id, p_field_id, p_payer_id, p_section_id, p_expected_section_id
  )::text, 'UTF8'), 'sha256'), 'hex');
  -- Claim the replay key before taking the job lock, matching the save wrappers.
  v_replay := public.check_idempotency_intent(p_idempotency_key, v_operation, v_actor, v_fingerprint);
  IF v_replay IS NOT NULL THEN
    IF jsonb_typeof(v_replay->'result') IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'IDEMPOTENCY_RESULT_INVALID';
    END IF;
    RETURN v_replay->'result';
  END IF;

  SELECT j.quote_id, j.quote_section_id, j.created_by INTO v_booking_id, v_booking_section_id, v_job_creator FROM public.jobs j
    WHERE j.id = p_job_id AND j.deleted_at IS NULL AND j.status <> 'cancelled'
    FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PAYER_PROGRAM_JOB_UNAVAILABLE';
  END IF;
  PERFORM 1 FROM public.profiles WHERE id = v_actor FOR SHARE;
  PERFORM public._require_job_payer_program_access();
  SELECT l.section_id, l.quote_id INTO v_existing, v_existing_quote_id FROM public.job_payer_program_links l
    WHERE l.job_id = p_job_id AND l.field_id = p_field_id AND l.payer_id = p_payer_id;
  IF v_existing IS DISTINCT FROM p_expected_section_id THEN
    RAISE EXCEPTION 'PAYER_PROGRAM_LINK_CHANGED';
  END IF;

  IF p_section_id IS NOT NULL THEN
    SELECT o.quote_id INTO v_quote_id
    FROM public._job_payer_program_options(p_job_id) o
    WHERE o.field_id = p_field_id AND o.payer_id = p_payer_id AND o.section_id = p_section_id;
    IF NOT FOUND OR (p_section_id = v_existing AND v_quote_id IS DISTINCT FROM v_existing_quote_id) THEN
      RAISE EXCEPTION 'PAYER_PROGRAM_PLAN_UNAVAILABLE';
    END IF;
  END IF;

  SELECT qs.quote_id INTO v_section_booking_id FROM public.quote_sections qs WHERE qs.id = v_booking_section_id;
  -- Invoicing takes the quote before the job. Retry instead of waiting here with the job locked.
  PERFORM 1 FROM public.quotes q WHERE q.id IN (v_booking_id, v_section_booking_id, v_quote_id)
    ORDER BY q.id FOR SHARE NOWAIT;
  SELECT qs.quote_id INTO v_locked_section_booking_id FROM public.quote_sections qs
    WHERE qs.id = v_booking_section_id FOR SHARE NOWAIT;
  IF v_locked_section_booking_id IS DISTINCT FROM v_section_booking_id THEN
    RAISE EXCEPTION 'PAYER_PROGRAM_JOB_UNAVAILABLE';
  END IF;
  IF NOT public._can_edit_job_payer_program_links(v_booking_id, v_booking_section_id, v_job_creator) THEN
    RAISE EXCEPTION 'PAYER_PROGRAM_NOT_OWNER';
  END IF;
  IF p_section_id IS NOT NULL THEN
    PERFORM 1 FROM public.quote_sections qs WHERE qs.id = p_section_id AND qs.quote_id = v_quote_id FOR SHARE NOWAIT;
    IF NOT FOUND OR NOT EXISTS (
      SELECT 1 FROM public._job_payer_program_options(p_job_id) o
      WHERE o.field_id = p_field_id AND o.payer_id = p_payer_id AND o.section_id = p_section_id AND o.quote_id = v_quote_id
    ) THEN
      RAISE EXCEPTION 'PAYER_PROGRAM_PLAN_UNAVAILABLE';
    END IF;
  END IF;

  IF v_existing IS DISTINCT FROM p_section_id THEN
    IF p_section_id IS NULL THEN
      DELETE FROM public.job_payer_program_links l
      WHERE l.job_id = p_job_id AND l.field_id = p_field_id AND l.payer_id = p_payer_id;
    ELSE
      INSERT INTO public.job_payer_program_links (job_id, field_id, payer_id, quote_id, section_id)
      VALUES (p_job_id, p_field_id, p_payer_id, v_quote_id, p_section_id)
      ON CONFLICT (job_id, field_id, payer_id) DO UPDATE
        SET quote_id = EXCLUDED.quote_id, section_id = EXCLUDED.section_id;
    END IF;

    INSERT INTO public.job_payer_program_link_events
      (job_id, field_id, payer_id, previous_section_id, section_id, description, performed_by)
    SELECT p_job_id, p_field_id, p_payer_id, v_existing, p_section_id,
      format('Paying farm program for %s changed from %s to %s', f.field_name,
      CASE WHEN v_existing IS NULL THEN 'no plan' ELSE concat_ws(' · ', old_quote.quote_number,
        CASE WHEN old_plan.id IS NULL THEN format('section %s', v_existing)
          ELSE format('%s (section %s)', COALESCE(NULLIF(btrim(old_plan.section_name), ''), 'Unnamed plan'),
            (SELECT count(*) FROM public.quote_sections prior WHERE prior.quote_id = old_plan.quote_id
              AND (prior.sort_order, prior.id) <= (old_plan.sort_order, old_plan.id))) END) END,
      CASE WHEN p_section_id IS NULL THEN 'no plan' ELSE concat_ws(' · ', new_quote.quote_number,
        format('%s (section %s)', COALESCE(NULLIF(btrim(new_plan.section_name), ''), 'Unnamed plan'),
          (SELECT count(*) FROM public.quote_sections prior WHERE prior.quote_id = new_plan.quote_id
            AND (prior.sort_order, prior.id) <= (new_plan.sort_order, new_plan.id)))) END),
      v_actor
    FROM public.fields f
    LEFT JOIN public.quotes old_quote ON old_quote.id = v_existing_quote_id
    LEFT JOIN public.quote_sections old_plan ON old_plan.quote_id = old_quote.id AND old_plan.id = v_existing
    LEFT JOIN public.quotes new_quote ON new_quote.id = v_quote_id
    LEFT JOIN public.quote_sections new_plan ON new_plan.quote_id = new_quote.id AND new_plan.id = p_section_id
    WHERE f.id = p_field_id;

    -- Tell the program's owner (its quote's creator) when someone else counts this field's acres toward it
    -- (Mason, 2026-12-03: no approval, notify the owner). Not when the owner links it, the link is cleared,
    -- the same plan is saved again (this IF), or the quote has no creator.
    IF p_section_id IS NOT NULL THEN
      BEGIN
        INSERT INTO public.notifications
          (user_id, title, message, notification_type, related_entity_type, related_entity_id, created_by)
        -- Only an owner who could read this link in the app (an active admin, or an active sales rep with Jobs and Program
        -- Tracker on, as in _can_read_job_payer_programs) gets the full notice; anyone else gets a short notice about the
        -- quote, with no job, field, farm or sender, and no sender recorded (Taha, 2026-12-09 "2819 A", 2026-12-10).
        SELECT q.created_by, 'Acres added to your program',
          CASE WHEN owner_short THEN format('Acres were added to your program %s · %s (section %s).', q.quote_number, plan_label, plan_no)
          ELSE format('%s linked %s on job %s to %s · %s (section %s) for %s.',
            COALESCE(NULLIF(btrim(actor.full_name), ''), 'Someone'), f.field_name, j.job_number, q.quote_number,
            plan_label, plan_no, c.farm_name) END,
          'payer_program_link', CASE WHEN owner_short THEN 'quote' ELSE 'job' END,
          CASE WHEN owner_short THEN q.id ELSE p_job_id END, CASE WHEN owner_short THEN NULL ELSE v_actor END
        FROM public.quotes q
        JOIN public.quote_sections prog ON prog.id = p_section_id AND prog.quote_id = q.id
        JOIN public.jobs j ON j.id = p_job_id
        JOIN public.fields f ON f.id = p_field_id
        JOIN public.customers c ON c.id = p_payer_id
        LEFT JOIN public.profiles actor ON actor.id = v_actor
        LEFT JOIN public.profiles prog_owner ON prog_owner.id = q.created_by
        CROSS JOIN LATERAL (SELECT
          NOT COALESCE(prog_owner.is_active AND (prog_owner.role = 'admin' OR (prog_owner.role = 'sales_rep'
            AND NOT (COALESCE(prog_owner.denied_pages, ARRAY[]::text[]) && ARRAY['jobs', 'program-tracker']))), false) AS owner_short,
          COALESCE(NULLIF(btrim(prog.section_name), ''), 'Unnamed plan') AS plan_label,
          (SELECT count(*) FROM public.quote_sections prior WHERE prior.quote_id = prog.quote_id
            AND (prior.sort_order, prior.id) <= (prog.sort_order, prog.id)) AS plan_no) AS lbl
        WHERE q.id = v_quote_id AND q.created_by IS NOT NULL AND q.created_by IS DISTINCT FROM v_actor;
      EXCEPTION WHEN OTHERS THEN
        -- A notice failure must not undo the saved link (the delivery assignment notice's rule): log it instead.
        BEGIN
          INSERT INTO public.failed_notifications (notification_type, entity_type, entity_id, error_message, payload)
          VALUES ('payer_program_link', 'job', p_job_id,
            'Database could not send the program owner notice (SQLSTATE ' || SQLSTATE || ')',
            jsonb_build_object('quoteId', v_quote_id, 'sectionId', p_section_id, 'fieldId', p_field_id, 'payerId', p_payer_id));
        EXCEPTION WHEN OTHERS THEN
          RAISE WARNING 'Failed to record program owner notice failure (SQLSTATE %)', SQLSTATE;
        END;
      END;
    END IF;
  END IF;

  v_result := jsonb_build_object('success', true, 'section_id', p_section_id);
  PERFORM public.save_idempotency(p_idempotency_key, v_operation, v_result);
  UPDATE public.idempotency_keys
    SET request_actor_id = v_actor, request_fingerprint = v_fingerprint
    WHERE idempotency_key = p_idempotency_key AND operation = v_operation;
  IF NOT FOUND THEN RAISE EXCEPTION 'IDEMPOTENCY_RECEIPT_MISSING'; END IF;
  RETURN v_result;
EXCEPTION WHEN lock_not_available THEN
  RAISE EXCEPTION 'PAYER_PROGRAM_BUSY' USING ERRCODE = '55P03';
END;
$function$;
$create_link$;

  -- Only the function above writes this notice type; the browser's role cannot insert one itself.
  CREATE POLICY notifications_payer_program_link_workflow_only ON public.notifications AS RESTRICTIVE
    FOR INSERT TO authenticated WITH CHECK (notification_type IS DISTINCT FROM 'payer_program_link');

  EXECUTE v_fp_sql INTO v_fp USING 'public.set_job_payer_program_link(uuid,uuid,uuid,uuid,uuid,text)';
  IF v_fp IS DISTINCT FROM '8a440f38a6709f9d2acfcb480712c878' THEN
    RAISE EXCEPTION 'PROGRAM_OWNER_NOTICE_POSTFLIGHT: set_job_payer_program_link is not exactly this file''s definition (body, owner, grants or settings differ)';
  END IF;
  -- Count the overloads again after the replacement, so an extra one created meanwhile and already committed is seen.
  IF (SELECT count(*) FROM pg_catalog.pg_proc WHERE pronamespace = 'public'::pg_catalog.regnamespace AND proname = 'set_job_payer_program_link') <> 1 THEN
    RAISE EXCEPTION 'PROGRAM_OWNER_NOTICE_POSTFLIGHT: an extra overload of set_job_payer_program_link exists in public';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy pol WHERE pol.polrelid = 'public.notifications'::pg_catalog.regclass
       AND pol.polname = 'notifications_payer_program_link_workflow_only' AND NOT pol.polpermissive AND pol.polcmd = 'a'
       AND pol.polroles = ARRAY['authenticated'::pg_catalog.regrole::pg_catalog.oid]
       AND pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid) = '(notification_type IS DISTINCT FROM ''payer_program_link''::text)') THEN
    RAISE EXCEPTION 'PROGRAM_OWNER_NOTICE_POSTFLIGHT: the reserving policy on notifications is not as this file creates it';
  END IF;
  -- Leave the caller's lock_timeout as found (it is transaction-wide inside an explicit transaction).
  PERFORM pg_catalog.set_config('lock_timeout', v_lock_timeout, true);
  PERFORM pg_catalog.set_config('quote_all_identifiers', v_quote_all, true);
  PERFORM pg_catalog.set_config('search_path', v_search_path, true);
END $apply$;
