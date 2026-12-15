-- Written 2026-12-15. Apply status is tracked in docs/reference/migrations.d/.
-- Release v0.5.0 combined live-apply review (rls-security-reviewer), H1: Billing Office could start a batch job
-- outside the batch workflow. 20270428150000 let Office start any live job, so Start moved a batch job to in progress
-- and stamped job_applied_info.actual_start_time before any confirmed load or saved work pass, the two events the
-- batch workflow uses for that step (20270417120000). The private Start body now refuses Office on any job whose
-- stock_path is not 'at_completion' (BATCH_JOB_START_FORBIDDEN), before it reads or writes anything else. Office still
-- starts at-completion jobs. Admins, the job's own rep and applicators keep exactly what they had. The public
-- start_job wrapper (20270429011900) is unchanged; it calls this body.
-- Apply after 20270429090000 in one transaction.
-- Rollback: scripts/smoke/office-start-job-batch-path-reverse.sql.
SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE office_start_job_batch_path_tx ON COMMIT DROP AS SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
DECLARE
  v_md5 text;
BEGIN
  -- Two checks: PL/pgSQL plans the whole OR, so a missing temp table would fail on the subquery instead.
  IF to_regclass('pg_temp.office_start_job_batch_path_tx') IS NULL THEN
    RAISE EXCEPTION 'OFFICE_START_BATCH_PREFLIGHT: run as one transaction';
  END IF;
  IF (SELECT transaction_id FROM pg_temp.office_start_job_batch_path_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'OFFICE_START_BATCH_PREFLIGHT: run as one transaction';
  END IF;
  SELECT md5(replace(p.prosrc, chr(13), '')) INTO v_md5
    FROM pg_proc p WHERE p.oid = to_regprocedure('public._start_job_replay_impl_20261015(uuid,uuid,text)');
  IF v_md5 = 'c6c8f8bdfa6df84d2b37d1c660e382e8' THEN
    RAISE EXCEPTION 'OFFICE_START_BATCH_PREFLIGHT: already applied';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM (VALUES
      ('public._start_job_replay_impl_20261015(uuid,uuid,text)', '65d420b776fd6d34a18d25c27e8ee553', true, '{postgres=X/postgres}'),
      ('public.start_job(uuid,uuid,text)', '4200e7e704d3adcedb556802c436ffe0', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}')
    ) AS e(sig, body_md5, secdef, acl)
    JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
   WHERE md5(replace(p.prosrc, chr(13), '')) = e.body_md5
     AND pg_get_userbyid(p.proowner) = 'postgres' AND p.prosecdef = e.secdef
     AND p.proconfig = ARRAY['search_path=public, pg_temp']
     AND p.proacl::text = e.acl
   HAVING count(*) = 2
  ) THEN
    RAISE EXCEPTION 'OFFICE_START_BATCH_PREFLIGHT: Start body or wrapper drifted (body, owner, security, search_path or grants)';
  END IF;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = '_start_job_replay_impl_20261015') <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.jobs'::regclass AND conname = 'jobs_stock_path_check'
                     AND pg_get_constraintdef(oid) = 'CHECK ((stock_path = ANY (ARRAY[''at_completion''::text, ''batch''::text])))') THEN
    RAISE EXCEPTION 'OFFICE_START_BATCH_PREFLIGHT: wrong overload set or jobs.stock_path values changed';
  END IF;
END;
$preflight$;

CREATE OR REPLACE FUNCTION public._start_job_replay_impl_20261015(p_job_id uuid, p_performed_by uuid, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = public, pg_temp
AS $function$
DECLARE
  v_actor     uuid := auth.uid();
  v_existing  jsonb;
  v_job       record;
  v_now       timestamptz := now();
  v_result    jsonb;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  IF p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'p_performed_by does not match authenticated user';
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    SELECT result INTO v_existing
      FROM idempotency_keys
     WHERE idempotency_key = p_idempotency_key AND operation = 'start_job';
    IF v_existing IS NOT NULL THEN RETURN v_existing; END IF;
  END IF;

  SELECT * INTO v_job FROM jobs WHERE id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Job not found: %', p_job_id;
  END IF;

  IF NOT (
    public._job_staff_can_start_or_complete(p_job_id, v_job.status = 'scheduled')
    OR public._is_job_applicator(p_job_id)  -- KI-73 part C: access ends when the job ends
    OR (is_applicator() AND public._is_dispatched_to_me(p_job_id))
  ) THEN
    RAISE EXCEPTION 'Not authorized to start this job';
  END IF;
  -- Release v0.5.0 apply review: Billing Office starts only at-completion jobs. A batch job moves to in progress
  -- with its first confirmed load or saved work pass (20270417120000), never from Start.
  IF public.is_office() AND v_job.stock_path IS DISTINCT FROM 'at_completion' THEN
    RAISE EXCEPTION 'BATCH_JOB_START_FORBIDDEN: Office can start only jobs that take stock at completion. A batch job starts with its first confirmed load or saved work pass.';
  END IF;

  IF v_job.status = 'in_progress' THEN
    v_result := jsonb_build_object(
      'job_id', p_job_id,
      'status', 'in_progress',
      'started_at', (SELECT actual_start_time FROM job_applied_info WHERE job_id = p_job_id),
      'already_started', true
    );
    IF p_idempotency_key IS NOT NULL THEN
      INSERT INTO idempotency_keys (idempotency_key, operation, result)
      VALUES (p_idempotency_key, 'start_job', v_result)
      ON CONFLICT (idempotency_key) DO NOTHING;
    END IF;
    RETURN v_result;
  END IF;

  IF v_job.status != 'scheduled' THEN
    IF public.is_office() THEN RAISE EXCEPTION 'Not authorized to start this job'; END IF;
    RAISE EXCEPTION 'Cannot start job — current status is %, expected scheduled', v_job.status;
  END IF;

  UPDATE jobs SET status = 'in_progress' WHERE id = p_job_id;

  INSERT INTO job_applied_info (job_id, actual_start_time)
  VALUES (p_job_id, v_now)
  ON CONFLICT (job_id) DO UPDATE SET
    actual_start_time = COALESCE(job_applied_info.actual_start_time, EXCLUDED.actual_start_time);

  INSERT INTO activity_feed (
    event_type, description, performed_by,
    related_entity_type, related_entity_id, customer_id
  ) VALUES (
    'job_started',
    'Job ' || v_job.job_number || ' started',
    p_performed_by, 'job', p_job_id, v_job.customer_id
  );

  v_result := jsonb_build_object(
    'job_id', p_job_id,
    'status', 'in_progress',
    'started_at', v_now,
    'already_started', false
  );

  IF p_idempotency_key IS NOT NULL THEN
    INSERT INTO idempotency_keys (idempotency_key, operation, result)
    VALUES (p_idempotency_key, 'start_job', v_result);
  END IF;

  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public._start_job_replay_impl_20261015(uuid, uuid, text) FROM PUBLIC, anon, authenticated, service_role;

DO $postflight$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM (VALUES
      ('public._start_job_replay_impl_20261015(uuid,uuid,text)', 'c6c8f8bdfa6df84d2b37d1c660e382e8', true, '{postgres=X/postgres}'),
      ('public.start_job(uuid,uuid,text)', '4200e7e704d3adcedb556802c436ffe0', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}')
    ) AS e(sig, body_md5, secdef, acl)
    JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
   WHERE md5(replace(p.prosrc, chr(13), '')) = e.body_md5
     AND pg_get_userbyid(p.proowner) = 'postgres' AND p.prosecdef = e.secdef
     AND p.proconfig = ARRAY['search_path=public, pg_temp']
     AND p.proacl::text = e.acl
   HAVING count(*) = 2
  ) THEN
    RAISE EXCEPTION 'OFFICE_START_BATCH_POSTFLIGHT: Start body or wrapper wrong (body, owner, security, search_path or grants)';
  END IF;
END;
$postflight$;
