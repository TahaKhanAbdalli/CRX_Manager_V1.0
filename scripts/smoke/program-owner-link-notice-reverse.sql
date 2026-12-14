-- ROLLBACK for 20270423234000_program_owner_link_notice.sql: puts set_job_payer_program_link back to its 20270410160000 body
-- (no owner notice is sent again; notices already sent stay in the owners' bells). Not a migration (it is not in
-- supabase/migrations/); apply it only to undo that file. Same shape as the forward file: one `DO` statement, all or nothing in
-- any apply mode; it locks, then refuses unless the function is exactly the forward file's definition (preflight pin = the
-- forward POSTFLIGHT pin), replaces it, and refuses unless it is exactly the 20270410160000 definition again. It also drops
-- the forward file's notifications_payer_program_link_workflow_only policy (refuses if it is missing), so a rep may again
-- insert that notice type, as before the forward file.
--
-- Proof: node scripts/smoke/prove-program-owner-link-notice-real-schema.mjs (applies this file after the forward one).

DO $apply$
DECLARE
  v_lock_timeout text := current_setting('lock_timeout');
  v_quote_all text := current_setting('quote_all_identifiers');
  v_search_path text := current_setting('search_path');
  -- One md5 over the body (CRLF read as LF) and every catalog property the forward file lists. It lives inside this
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
    RAISE EXCEPTION 'PROGRAM_OWNER_NOTICE_REVERSE_PREFLIGHT: run at READ COMMITTED (the checks must see every committed definition)';
  END IF;

  IF pg_catalog.to_regprocedure('public.set_job_payer_program_link(uuid,uuid,uuid,uuid,uuid,text)') IS NULL THEN
    RAISE EXCEPTION 'PROGRAM_OWNER_NOTICE_REVERSE_PREFLIGHT: set_job_payer_program_link(uuid,uuid,uuid,uuid,uuid,text) is missing';
  END IF;
  -- Lock the definition (a no-op: see PINS in the forward file).
  REVOKE GRANT OPTION FOR EXECUTE ON FUNCTION public.set_job_payer_program_link(uuid,uuid,uuid,uuid,uuid,text) FROM postgres;

  EXECUTE v_fp_sql INTO v_fp USING 'public.set_job_payer_program_link(uuid,uuid,uuid,uuid,uuid,text)';
  IF v_fp IS DISTINCT FROM '8a440f38a6709f9d2acfcb480712c878' THEN
    RAISE EXCEPTION 'PROGRAM_OWNER_NOTICE_REVERSE_PREFLIGHT: set_job_payer_program_link is not the 20270423234000 definition (missing, drifted or already rolled back)';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_proc WHERE pronamespace = 'public'::pg_catalog.regnamespace AND proname = 'set_job_payer_program_link') <> 1 THEN
    RAISE EXCEPTION 'PROGRAM_OWNER_NOTICE_REVERSE_PREFLIGHT: an extra overload of set_job_payer_program_link exists in public';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'public.notifications'::pg_catalog.regclass
                   AND polname = 'notifications_payer_program_link_workflow_only') THEN
    RAISE EXCEPTION 'PROGRAM_OWNER_NOTICE_REVERSE_PREFLIGHT: notifications_payer_program_link_workflow_only is missing';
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

  DROP POLICY notifications_payer_program_link_workflow_only ON public.notifications;

  EXECUTE v_fp_sql INTO v_fp USING 'public.set_job_payer_program_link(uuid,uuid,uuid,uuid,uuid,text)';
  IF v_fp IS DISTINCT FROM '584ca56e5a5cd4f35775ca560470e44b' THEN
    RAISE EXCEPTION 'PROGRAM_OWNER_NOTICE_REVERSE_POSTFLIGHT: set_job_payer_program_link is not exactly the 20270410160000 definition (body, owner, grants or settings differ)';
  END IF;
  -- Count the overloads again after the replacement, so an extra one created meanwhile and already committed is seen.
  IF (SELECT count(*) FROM pg_catalog.pg_proc WHERE pronamespace = 'public'::pg_catalog.regnamespace AND proname = 'set_job_payer_program_link') <> 1 THEN
    RAISE EXCEPTION 'PROGRAM_OWNER_NOTICE_REVERSE_POSTFLIGHT: an extra overload of set_job_payer_program_link exists in public';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'public.notifications'::pg_catalog.regclass
               AND polname = 'notifications_payer_program_link_workflow_only') THEN
    RAISE EXCEPTION 'PROGRAM_OWNER_NOTICE_REVERSE_POSTFLIGHT: notifications_payer_program_link_workflow_only still exists';
  END IF;
  -- Leave the caller's lock_timeout as found (it is transaction-wide inside an explicit transaction).
  PERFORM pg_catalog.set_config('lock_timeout', v_lock_timeout, true);
  PERFORM pg_catalog.set_config('quote_all_identifiers', v_quote_all, true);
  PERFORM pg_catalog.set_config('search_path', v_search_path, true);
END $apply$;
