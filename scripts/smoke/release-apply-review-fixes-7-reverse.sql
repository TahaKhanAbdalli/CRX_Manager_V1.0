-- Reverse of 20270429130000_release_apply_review_fixes_7: restores the activity-feed helper body from 20270416010000
-- (rebate rule only; sales reps read billing entries again), the stock-path guard body from 20270429120000 (a new
-- at-completion job may again be inserted in any status), and service_role's INSERT, UPDATE, DELETE, TRUNCATE and
-- TRIGGER on jobs as the baseline had them (PUBLIC, anon and authenticated had none and get none).
-- It also removes the migration's ledger row, so the next deploy applies 20270429130000 again instead of skipping it.
-- Run in one transaction (psql -1) as postgres, only while the preflight matches; it refuses to run in autocommit.
SET LOCAL lock_timeout = '5s';
CREATE TEMP TABLE release_apply_review_fixes_7_reverse_tx ON COMMIT DROP AS SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
BEGIN
  -- Two steps: in autocommit the temp table is already gone, and a query naming it would fail before the clear refusal.
  IF to_regclass('pg_temp.release_apply_review_fixes_7_reverse_tx') IS NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_7_REVERSE_PREFLIGHT: run as one transaction';
  END IF;
  IF (SELECT transaction_id FROM pg_temp.release_apply_review_fixes_7_reverse_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_7_REVERSE_PREFLIGHT: run as one transaction';
  END IF;
  IF (SELECT count(*) FROM (VALUES
        ('public._activity_row_hidden_from_caller(text,text)', '819dbf02732897fc8799a023b254c8fe'),
        ('public._assign_and_lock_job_stock_path()', '47a216283ed49a6bbb6da3504d572586')) AS e(sig, body_md5)
        JOIN pg_proc p ON p.oid = to_regprocedure(e.sig) AND md5(replace(p.prosrc, chr(13), '')) = e.body_md5) <> 2 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_7_REVERSE_PREFLIGHT: 20270429130000 is not in place as applied';
  END IF;
  IF has_any_column_privilege('service_role', 'public.jobs', 'INSERT') OR has_any_column_privilege('service_role', 'public.jobs', 'UPDATE')
     OR has_table_privilege('service_role', 'public.jobs', 'DELETE') OR has_table_privilege('service_role', 'public.jobs', 'TRUNCATE')
     OR has_table_privilege('service_role', 'public.jobs', 'TRIGGER') THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_7_REVERSE_PREFLIGHT: service_role jobs grants are not as 20270429130000 left them';
  END IF;
END;
$preflight$;

CREATE OR REPLACE FUNCTION public._activity_row_hidden_from_caller(p_event_type text, p_related_entity_type text)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT (COALESCE(p_event_type, '') LIKE 'rebate\_%' OR COALESCE(p_related_entity_type, '') LIKE 'rebate\_%')
    AND EXISTS (
      SELECT 1 FROM public.profiles p
       WHERE p.id = (SELECT auth.uid()) AND p.role <> 'admin'
         AND (p.role <> 'sales_rep' OR 'rebates' = ANY(p.denied_pages)));
$function$

;
REVOKE ALL ON FUNCTION public._activity_row_hidden_from_caller(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public._activity_row_hidden_from_caller(text, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public._assign_and_lock_job_stock_path()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.stock_path := public._field_batch_stock_path();
    -- v0.5.0 apply review 5 (H1): a new batch job starts scheduled; field work moves it to in progress.
    IF NEW.stock_path = 'batch' AND NEW.status IS DISTINCT FROM 'scheduled' THEN
      RAISE EXCEPTION 'BATCH_JOB_MUST_BE_BORN_OPEN: a new batch-path job must start scheduled. It moves to in progress from field work: its first confirmed load, a saved work pass or Job done.';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.stock_path IS DISTINCT FROM OLD.stock_path THEN
    RAISE EXCEPTION 'JOB_STOCK_PATH_IMMUTABLE: a job stock path cannot be changed';
  END IF;
  -- v0.5.0 apply review 5 (H1): only the three field-work transitions move a batch job into in progress, each in the
  -- statement that does it: Job done sets field_work_done_at in this update; a saved work pass has marked the job and
  -- written its work record; the first confirmed load's link trigger (field_load_jobs AFTER INSERT) has marked the job
  -- for its own update only.
  -- ponytail: the markers are transaction-local settings (the trust crx.field_work_entry already has); a future definer
  -- function that sets one would pass, so any new jobs.status writer still needs review (the preflight pins the paths).
  IF NEW.stock_path IS DISTINCT FROM 'at_completion' AND NEW.status = 'in_progress' AND OLD.status IS DISTINCT FROM 'in_progress'
     -- Null-safe (Sol r2): a marker never set in this session reads NULL, so each test is IS NOT DISTINCT FROM and the
     -- whole permit is COALESCEd to false; an unset or empty marker never permits.
     AND NOT COALESCE((OLD.field_work_done_at IS NULL AND NEW.field_work_done_at IS NOT NULL)
              OR (NULLIF(current_setting('crx.field_work_entry', true), '') IS NOT DISTINCT FROM NEW.id::text
                  AND EXISTS (SELECT 1 FROM public.job_applied_records r WHERE r.job_id = NEW.id))
              OR (NULLIF(current_setting('crx.field_load_start', true), '') IS NOT DISTINCT FROM NEW.id::text
                  AND EXISTS (SELECT 1 FROM public.field_load_jobs lj WHERE lj.job_id = NEW.id)), false) THEN
    RAISE EXCEPTION 'BATCH_JOB_IN_PROGRESS_FROM_FIELD_WORK: a batch job moves to in progress only from field work: its first confirmed load, a saved work pass or Job done.';
  END IF;
  RETURN NEW;
END;
$function$

;
REVOKE ALL ON FUNCTION public._assign_and_lock_job_stock_path() FROM PUBLIC, anon, authenticated, service_role;

GRANT INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER ON public.jobs TO service_role;

DELETE FROM supabase_migrations.schema_migrations WHERE version = '20270429130000';

DO $postflight$
BEGIN
  IF (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = 'public._activity_row_hidden_from_caller(text,text)'::regprocedure)
       IS DISTINCT FROM 'd7927b65c75fbb88f68a643e86ec57cb'
     OR (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = 'public._assign_and_lock_job_stock_path()'::regprocedure)
       IS DISTINCT FROM '2404002cb0baeb20bee0e054f487a584'
     OR NOT (has_table_privilege('service_role', 'public.jobs', 'INSERT') AND has_table_privilege('service_role', 'public.jobs', 'UPDATE')
             AND has_table_privilege('service_role', 'public.jobs', 'DELETE') AND has_table_privilege('service_role', 'public.jobs', 'TRUNCATE')
             AND has_table_privilege('service_role', 'public.jobs', 'TRIGGER')) THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_7_REVERSE_POSTFLIGHT: the earlier state was not restored';
  END IF;
END;
$postflight$;
