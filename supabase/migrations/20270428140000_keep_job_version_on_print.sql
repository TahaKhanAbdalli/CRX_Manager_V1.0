-- #3545. The phone and its offline queue use jobs.updated_at as the version of the work.
-- Keep auditing prints without invalidating an open form. No new RPC or table privileges.
SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc
       WHERE oid = 'public._advance_job_updated_at()'::regprocedure)
       IS DISTINCT FROM 'e2d497abf7dd48efdd4b6232ea7356b8'
     OR NOT EXISTS (
       SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.jobs'::regclass
         AND tgname = 'set_jobs_updated_at' AND tgfoid = 'public._advance_job_updated_at()'::regprocedure
         AND tgtype = 19 AND tgenabled = 'O' AND tgattr::text = '' AND tgqual IS NULL
     ) THEN
    RAISE EXCEPTION 'Job version trigger changed. Reconcile before applying #3545.';
  END IF;
END;
$preflight$;

CREATE OR REPLACE FUNCTION public._advance_job_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $function$
DECLARE
  -- The generated balance is computed after BEFORE triggers. Both source acre values are compared.
  ignored constant text[] := ARRAY['printed_at', 'last_printed_by', 'remaining_acres'];
BEGIN
  -- A save that only changes child rows can write an identical job. It must still advance.
  IF (NEW.printed_at IS DISTINCT FROM OLD.printed_at OR NEW.last_printed_by IS DISTINCT FROM OLD.last_printed_by)
     AND to_jsonb(NEW) - ignored = to_jsonb(OLD) - ignored THEN
    RETURN NEW;
  END IF;

  NEW.updated_at := greatest(now(), OLD.updated_at + interval '1 microsecond');
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public._advance_job_updated_at() FROM PUBLIC, anon, authenticated, service_role;
