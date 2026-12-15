-- Reverse of 20270429120000_release_apply_review_fixes_5: restores the stock-path guard body from 20270413210000 and its
-- trigger as created there (BEFORE INSERT OR UPDATE OF stock_path), the load-link trigger body from 20270417120000, and drops the activity_feed override-text trigger and
-- its function. Override entries already rewritten to the generic text keep it (the old text named the earlier receipt).
-- It also removes the migration's ledger row, so the next deploy applies 20270429120000 again instead of skipping it.
-- Run in one transaction (psql -1) as postgres, only while the preflight matches; it refuses to run in autocommit.
SET LOCAL lock_timeout = '5s';
CREATE TEMP TABLE release_apply_review_fixes_5_reverse_tx ON COMMIT DROP AS SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
BEGIN
  -- Two steps: in autocommit the temp table is already gone, and a query naming it would fail before the clear refusal.
  IF to_regclass('pg_temp.release_apply_review_fixes_5_reverse_tx') IS NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_5_REVERSE_PREFLIGHT: run as one transaction';
  END IF;
  IF (SELECT transaction_id FROM pg_temp.release_apply_review_fixes_5_reverse_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_5_REVERSE_PREFLIGHT: run as one transaction';
  END IF;
  IF (SELECT count(*) FROM (VALUES
        ('public._assign_and_lock_job_stock_path()', '2404002cb0baeb20bee0e054f487a584'),
        ('public._field_work_advance_on_load_link()', 'e7a6d8bd30bcf5ed52d439efcc5e2afd'),
        ('public._activity_duplicate_override_generic_text()', '3f0b4878062d77746f55ebb098e66789')) AS e(sig, body_md5)
        JOIN pg_proc p ON p.oid = to_regprocedure(e.sig) AND md5(replace(p.prosrc, chr(13), '')) = e.body_md5) <> 3 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_5_REVERSE_PREFLIGHT: 20270429120000 is not in place as applied';
  END IF;
  -- The two triggers this reverse drops or recreates are exactly what 20270429120000 installed (function, events,
  -- columns, WHEN clause, enabled), and each is the only trigger on its function.
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t
       WHERE t.tgrelid = 'public.jobs'::regclass AND t.tgname = 'a0_assign_and_lock_job_stock_path'
         AND t.tgfoid = 'public._assign_and_lock_job_stock_path()'::regprocedure AND t.tgtype = 23 AND t.tgenabled = 'O'
         AND t.tgqual IS NULL AND NOT t.tgisinternal
         AND (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM pg_attribute a
               WHERE a.attrelid = t.tgrelid AND a.attnum = ANY (t.tgattr::int2[])) = ARRAY['status', 'stock_path'])
     OR (SELECT count(*) FROM pg_trigger WHERE tgfoid = 'public._assign_and_lock_job_stock_path()'::regprocedure) <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_trigger t
       WHERE t.tgrelid = 'public.activity_feed'::regclass AND t.tgname = 'a0_duplicate_override_generic_text'
         AND t.tgfoid = 'public._activity_duplicate_override_generic_text()'::regprocedure AND t.tgtype = 23
         AND t.tgenabled = 'O' AND NOT t.tgisinternal
         AND pg_get_triggerdef(t.oid) LIKE '%WHEN ((new.event_type = ''duplicate_check_recorded_anyway''::text))%'
         AND (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM pg_attribute a
               WHERE a.attrelid = t.tgrelid AND a.attnum = ANY (t.tgattr::int2[])) = ARRAY['description', 'event_type'])
     OR (SELECT count(*) FROM pg_trigger WHERE tgfoid = 'public._activity_duplicate_override_generic_text()'::regprocedure) <> 1
     OR (SELECT count(*) FROM pg_trigger WHERE tgrelid = 'public.activity_feed'::regclass AND NOT tgisinternal) <> 1
     -- The load-link trigger whose function this restores is the one reviewed, enabled.
     OR NOT EXISTS (SELECT 1 FROM pg_trigger t
       WHERE t.tgrelid = 'public.field_load_jobs'::regclass AND t.tgname = 'field_work_advance_on_first_load'
         AND t.tgfoid = 'public._field_work_advance_on_load_link()'::regprocedure AND t.tgtype = 5 AND t.tgenabled = 'O'
         AND t.tgqual IS NULL AND NOT t.tgisinternal)
     OR (SELECT count(*) FROM pg_trigger WHERE tgfoid = 'public._field_work_advance_on_load_link()'::regprocedure) <> 1 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_5_REVERSE_PREFLIGHT: the stock-path, load-link or feed trigger is not as 20270429120000 left it';
  END IF;
END;
$preflight$;

CREATE OR REPLACE FUNCTION public._assign_and_lock_job_stock_path()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.stock_path := public._field_batch_stock_path();
    IF NEW.stock_path = 'batch' AND NEW.status NOT IN ('scheduled', 'in_progress') THEN
      RAISE EXCEPTION 'BATCH_JOB_MUST_BE_BORN_OPEN: a batch-path job must start scheduled or in progress';
    END IF;
  ELSIF NEW.stock_path IS DISTINCT FROM OLD.stock_path THEN
    RAISE EXCEPTION 'JOB_STOCK_PATH_IMMUTABLE: a job stock path cannot be changed';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public._assign_and_lock_job_stock_path() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER a0_assign_and_lock_job_stock_path ON public.jobs;
CREATE TRIGGER a0_assign_and_lock_job_stock_path
  BEFORE INSERT OR UPDATE OF stock_path ON public.jobs
  FOR EACH ROW EXECUTE FUNCTION public._assign_and_lock_job_stock_path();

CREATE OR REPLACE FUNCTION public._field_work_advance_on_load_link()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF EXISTS (SELECT 1 FROM public.jobs WHERE id = NEW.job_id AND stock_path = 'batch' AND status = 'scheduled') THEN
    -- Taha review MED 3: the PO/stock lock before the hold-sync trigger locks stock rows, as complete_job does.
    PERFORM pg_advisory_xact_lock(73492009);
    UPDATE public.jobs SET status = 'in_progress'
     WHERE id = NEW.job_id AND stock_path = 'batch' AND status = 'scheduled';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public._field_work_advance_on_load_link() FROM PUBLIC, anon, authenticated, service_role;

-- jobs before activity_feed, the order Start takes them (Sol r2: no lock-order inversion with a running Start).
DROP TRIGGER a0_duplicate_override_generic_text ON public.activity_feed;
DROP FUNCTION public._activity_duplicate_override_generic_text();

DELETE FROM supabase_migrations.schema_migrations WHERE version = '20270429120000';

DO $postflight$
BEGIN
  IF (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = 'public._assign_and_lock_job_stock_path()'::regprocedure)
       IS DISTINCT FROM 'b683f6324edb48c0d4403c8dea2926a0'
     OR (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = 'public._field_work_advance_on_load_link()'::regprocedure)
       IS DISTINCT FROM '331dc2f57782c06db6590ffab3a4a69a'
     OR to_regprocedure('public._activity_duplicate_override_generic_text()') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.activity_feed'::regclass AND NOT tgisinternal)
     OR NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.jobs'::regclass AND t.tgname = 'a0_assign_and_lock_job_stock_path'
                      AND t.tgtype = 23 AND (SELECT array_agg(a.attname::text) FROM pg_attribute a
                        WHERE a.attrelid = t.tgrelid AND a.attnum = ANY (t.tgattr::int2[])) = ARRAY['stock_path']) THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_5_REVERSE_POSTFLIGHT: the earlier state was not restored';
  END IF;
END;
$postflight$;
