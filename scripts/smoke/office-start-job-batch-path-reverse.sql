-- Reverse of 20270429100100_office_start_job_batch_path: restores the Start body from 20270428150000, so Billing
-- Office can again start a batch job from Start. Nothing else changes; no rows are touched.
-- Run in one transaction (psql -1) as postgres, only while the preflight matches.
SET LOCAL lock_timeout = '5s';
DO $preflight$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
                  WHERE p.oid = to_regprocedure('public._start_job_replay_impl_20261015(uuid,uuid,text)')
                    AND md5(replace(p.prosrc, chr(13), '')) = 'c6c8f8bdfa6df84d2b37d1c660e382e8') THEN
    RAISE EXCEPTION 'OFFICE_START_BATCH_REVERSE_PREFLIGHT: 20270429100100 is not in place as applied';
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
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
                  WHERE p.oid = to_regprocedure('public._start_job_replay_impl_20261015(uuid,uuid,text)')
                    AND md5(replace(p.prosrc, chr(13), '')) = '65d420b776fd6d34a18d25c27e8ee553'
                    AND p.prosecdef AND pg_get_userbyid(p.proowner) = 'postgres'
                    AND p.proacl::text = '{postgres=X/postgres}') THEN
    RAISE EXCEPTION 'OFFICE_START_BATCH_REVERSE_POSTFLIGHT: Start body not restored';
  END IF;
END;
$postflight$;
