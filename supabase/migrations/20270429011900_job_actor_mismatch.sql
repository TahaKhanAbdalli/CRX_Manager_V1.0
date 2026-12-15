-- #3867 follow-up. Prefix only the public actor errors. Keep the wording used by offline clients.
-- Both definers still call owner-only job routines and bind the same replay receipts.
-- caller-analysis: start_job :: JobDetail and FieldView. Same arguments and result.
-- caller-analysis: complete_job :: JobDetail, FieldView and process_offline_action. Same arguments and result.
SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF EXISTS (
    SELECT 1 FROM (VALUES
      ('public.start_job(uuid,uuid,text)', 'd8b6d7d6877b5f1874606ecc2ef30d70'),
      ('public.complete_job(uuid,jsonb,uuid,text)', '811e507d800b545fd886846741bff370')
    ) expected(signature, body_hash)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(expected.signature)
    WHERE md5(replace(p.prosrc, chr(13), '')) IS DISTINCT FROM expected.body_hash
       OR p.proowner <> 'postgres'::regrole OR NOT p.prosecdef OR p.prorettype <> 'jsonb'::regtype
       OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
       OR ARRAY(SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                  FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE' ORDER BY 1)
          IS DISTINCT FROM ARRAY['authenticated', 'postgres', 'service_role']::text[]
  ) THEN
    RAISE EXCEPTION 'JOB_ACTOR_MISMATCH_PREFLIGHT: unexpected job wrapper body, settings or grants';
  END IF;
END;
$preflight$;

CREATE OR REPLACE FUNCTION public.start_job(p_job_id uuid, p_performed_by uuid, p_idempotency_key text DEFAULT NULL::text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_fingerprint text;
  v_replay jsonb;
  v_result jsonb;
BEGIN
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED: start_job requires p_idempotency_key' USING ERRCODE = '22023';
  END IF;
  -- The pinned body runs these statements before its own receipt lookup.
  DECLARE
    v_actor     uuid := auth.uid();
    v_existing  jsonb;
    v_job       record;
    v_now       timestamptz := now();
    v_result    jsonb;
  BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  IF p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ACTOR_MISMATCH: p_performed_by does not match authenticated user';
  END IF;
  END;
  v_fingerprint := public._replay_fingerprint_20261015(jsonb_build_object('actor_id', v_actor, 'p_job_id', p_job_id));
  v_replay := public.check_idempotency_intent(p_idempotency_key, 'start_job', v_actor, v_fingerprint);
  v_result := public._start_job_replay_impl_20261015(p_job_id, p_performed_by, p_idempotency_key);
  IF v_replay IS NULL AND EXISTS (
    SELECT 1 FROM public.idempotency_keys k
    WHERE k.idempotency_key=p_idempotency_key AND k.operation='start_job'
      AND k.request_actor_id IS NULL AND k.request_fingerprint IS NULL
  ) THEN
    PERFORM public._bind_replay_receipt_20261015(p_idempotency_key, 'start_job', v_fingerprint);
  END IF;
  RETURN v_result;
END;
$function$;
REVOKE ALL ON FUNCTION public.start_job(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.start_job(uuid, uuid, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.complete_job(
  p_job_id uuid, p_applied_info jsonb, p_performed_by uuid,
  p_idempotency_key text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_fingerprint text;
  v_replay jsonb;
  v_result jsonb;
BEGIN
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED: complete_job requires p_idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF v_actor IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  IF p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ACTOR_MISMATCH: p_performed_by does not match authenticated user';
  END IF;
  v_fingerprint := public._replay_fingerprint_20261015(jsonb_build_object(
    'actor_id', v_actor, 'job_id', p_job_id, 'applied_info',
    -- The precondition is not part of the filed work. The offline copy retains its original fingerprint.
    CASE WHEN jsonb_typeof(p_applied_info) = 'object' THEN p_applied_info - 'expected_job_updated_at'
         ELSE p_applied_info END));
  v_replay := public.check_idempotency_intent(p_idempotency_key, 'complete_job', v_actor, v_fingerprint);
  IF v_replay IS NOT NULL AND jsonb_typeof(v_replay -> 'result') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'IDEMPOTENCY_RESULT_INVALID';
  END IF;
  IF v_replay IS NULL THEN
    IF NOT (public.is_admin() OR public.is_office() OR public.is_sales_rep() OR public.is_applicator()) THEN
      RAISE EXCEPTION 'Not authorized to complete this job';
    END IF;
    PERFORM 1 FROM public.jobs j WHERE j.id = p_job_id FOR NO KEY UPDATE;
    -- Billing Office has no general read grant. Don't distinguish missing,
    -- hidden and batch jobs in the refusal on this new path.
    IF public.is_office() AND NOT EXISTS (
      SELECT 1 FROM public.jobs j WHERE j.id = p_job_id AND j.deleted_at IS NULL AND j.stock_path = 'at_completion'
    ) THEN
      RAISE EXCEPTION 'Not authorized to complete this job';
    END IF;
    IF EXISTS (SELECT 1 FROM public.jobs j WHERE j.id = p_job_id AND j.stock_path = 'batch') THEN
      RAISE EXCEPTION 'BATCH_JOB_COMPLETION_FORBIDDEN: batch jobs close through field review';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtext('next_application_record_number'));
    -- Taha review (a46ae0e) MED: take the PO/stock lock before the hold-sync trigger locks any stock
    -- row, so receiving (73492009, then rows) and loads cannot invert against this completion.
    PERFORM pg_advisory_xact_lock(73492009);
  END IF;
  PERFORM set_config('crx.complete_job_rpc', p_job_id::text, true);
  v_result := public._complete_job_replay_impl_20261015(p_job_id, p_applied_info, p_performed_by, p_idempotency_key);
  PERFORM set_config('crx.complete_job_rpc', '', true);
  IF v_replay IS NULL THEN
    PERFORM public._bind_replay_receipt_20261015(p_idempotency_key, 'complete_job', v_fingerprint);
  END IF;
  RETURN v_result;
END;
$function$;
REVOKE ALL ON FUNCTION public.complete_job(uuid, jsonb, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.complete_job(uuid, jsonb, uuid, text) TO authenticated, service_role;

DO $postflight$
BEGIN
  IF EXISTS (
    SELECT 1 FROM (VALUES
      ('public.start_job(uuid,uuid,text)', '4200e7e704d3adcedb556802c436ffe0'),
      ('public.complete_job(uuid,jsonb,uuid,text)', '841a0b5fc92f5c9245fd3d16fcbca7a8')
    ) expected(signature, body_hash)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(expected.signature)
    WHERE md5(replace(p.prosrc, chr(13), '')) IS DISTINCT FROM expected.body_hash
       OR p.proowner <> 'postgres'::regrole OR NOT p.prosecdef OR p.prorettype <> 'jsonb'::regtype
       OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
       OR ARRAY(SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                  FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE' ORDER BY 1)
          IS DISTINCT FROM ARRAY['authenticated', 'postgres', 'service_role']::text[]
  ) THEN
    RAISE EXCEPTION 'JOB_ACTOR_MISMATCH_POSTFLIGHT: unexpected job wrapper body, settings or grants';
  END IF;
END;
$postflight$;
