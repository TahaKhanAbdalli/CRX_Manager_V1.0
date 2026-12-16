-- Written 2026-12-16. Apply status is tracked in docs/reference/migrations.d/.
-- Release v0.5.0 combined live-apply review, round 5 (rls-security-reviewer, two HIGH findings over all 20 migrations):
--   H1: a batch job could reach in progress without field work. Start refuses batch jobs (20270429110000), but save_job
--       inserted a new job with the status the caller sent, and the stock-path trigger let a batch job be born
--       'in_progress'. One guard, the stock-path trigger every jobs writer reaches, now (a) refuses a new batch job
--       whose status is not 'scheduled' (BATCH_JOB_MUST_BE_BORN_OPEN, the existing code, shown through the screen's general
--       error path; the screen never sends a status and save_job defaults to 'scheduled') and (b) refuses moving a batch job into
--       'in_progress' (BATCH_JOB_IN_PROGRESS_FROM_FIELD_WORK) unless the same statement is one of the three field-work
--       transitions (20270417120000 / 20270418020000): Job done (set_field_job_done sets field_work_done_at in that
--       update), a saved work pass (save_field_work_pass marks crx.field_work_entry for the job and has written its
--       work record before the update) or the first confirmed load (the field_load_jobs AFTER INSERT trigger now marks
--       crx.field_load_start for the job around its own update, and the link exists). The trigger now also fires on
--       status updates.
--       At-completion jobs are unchanged. save_job's update path never writes status; no API role may UPDATE jobs.
--   H2: the Record Anyway activity entry ('duplicate_check_recorded_anyway'), which sales reps can read, named the
--       earlier receipt's kind and date when an admin or Office user confirmed, and the check or reference number and
--       amount (the earlier receipt's too, as they matched). A BEFORE trigger on activity_feed now gives every such
--       entry one generic description, whoever writes it (allocate_payment, the prepay check split writer, or any
--       later writer). The match detail stays only in financial_audit_log (admin-only read), where both writers
--       already record matched_receipts. Existing entries are rewritten to the same text (staging test rows; none
--       live, as the event ships in this release).
-- Also pinned (no change): the only non-superuser roles that can insert prepay_credits, directly or through membership,
-- are the owner and the server-key chain (service_role, kept as 20261022040000 keeps it for allocation_sets, and the
-- platform roles that can become it) plus pg_write_all_data; see the migrations.d record.
-- Apply after 20270429110000 in one transaction.
-- Rollback: scripts/smoke/release-apply-review-fixes-5-reverse.sql.
SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE release_apply_review_fixes_5_tx ON COMMIT DROP AS SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
DECLARE
  v_bad text;
BEGIN
  -- Two steps: in autocommit the temp table is already gone, and a query naming it would fail before the clear refusal.
  IF to_regclass('pg_temp.release_apply_review_fixes_5_tx') IS NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_5_PREFLIGHT: run as one transaction';
  END IF;
  IF (SELECT transaction_id FROM pg_temp.release_apply_review_fixes_5_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_5_PREFLIGHT: run as one transaction';
  END IF;
  IF to_regprocedure('public._activity_duplicate_override_generic_text()') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure('public._assign_and_lock_job_stock_path()')
                   AND md5(replace(p.prosrc, chr(13), '')) = '2404002cb0baeb20bee0e054f487a584')
     OR EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure('public._field_work_advance_on_load_link()')
                   AND md5(replace(p.prosrc, chr(13), '')) = 'e7a6d8bd30bcf5ed52d439efcc5e2afd') THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_5_PREFLIGHT: already applied';
  END IF;
  -- The two bodies replaced (stock-path guard, load-link trigger), plus the other field-work transitions and the receipt
  -- writers left as they are (pinned so the guard's three allowed paths and the override event are the ones reviewed).
  SELECT string_agg(e.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public._assign_and_lock_job_stock_path()', 'b683f6324edb48c0d4403c8dea2926a0', true, '{postgres=X/postgres}'),
      ('public._field_work_advance_on_load_link()', '331dc2f57782c06db6590ffab3a4a69a', true, '{postgres=X/postgres}'),
      ('public.save_field_work_pass(uuid,jsonb,uuid,integer,jsonb,text)', '8721d2b794c12fd3174d35eebf2678ad', true, '{postgres=X/postgres,authenticated=X/postgres}'),
      ('public.set_field_job_done(uuid,boolean,text)', 'e41cfc90ac6b138b70d3edfe7b97b771', true, '{postgres=X/postgres,authenticated=X/postgres}'),
      ('public.allocate_payment(uuid,bigint,text,text,text,date,text,jsonb,uuid,text,jsonb,text)', 'c79038b8f8193fa302e2743aa2bf894e', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public._create_prepay_check_splits_replay_impl_20261015(uuid,text,jsonb,uuid,text,bigint,text)', '8f3e31bbe2473c030fd778511ee153a4', true, '{postgres=X/postgres}'),
      ('public._check_duplicate_receipt_20261213(uuid,text[],bigint,text,uuid,text,text,jsonb)', '8b8bdbb533516a29701f842f92737a4e', false, '{postgres=X/postgres}')
    ) AS e(sig, body_md5, secdef, acl)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
   WHERE p.oid IS NULL
      OR md5(replace(p.prosrc, chr(13), '')) <> e.body_md5
      OR pg_get_userbyid(p.proowner) <> 'postgres' OR p.prosecdef IS DISTINCT FROM e.secdef
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
      OR p.proacl::text IS DISTINCT FROM e.acl;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_5_PREFLIGHT: body, owner, search_path or grants wrong for: %', v_bad;
  END IF;
  -- H1: the stock-path trigger as created in 20270413210000 (BEFORE INSERT OR UPDATE OF stock_path, row; tgtype 23),
  -- the only trigger calling it; the load-link trigger (AFTER INSERT, row; tgtype 5) the only one calling its function.
  IF (SELECT count(*) FROM pg_trigger t
       WHERE t.tgfoid = 'public._assign_and_lock_job_stock_path()'::regprocedure) <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_trigger t
       WHERE t.tgrelid = 'public.jobs'::regclass AND t.tgname = 'a0_assign_and_lock_job_stock_path'
         AND t.tgfoid = 'public._assign_and_lock_job_stock_path()'::regprocedure AND t.tgtype = 23 AND t.tgenabled = 'O'
         AND t.tgqual IS NULL AND NOT t.tgisinternal
         AND (SELECT array_agg(a.attname::text) FROM pg_attribute a
               WHERE a.attrelid = t.tgrelid AND a.attnum = ANY (t.tgattr::int2[])) = ARRAY['stock_path'])
     OR (SELECT count(*) FROM pg_trigger t
       WHERE t.tgfoid = 'public._field_work_advance_on_load_link()'::regprocedure) <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_trigger t
       WHERE t.tgrelid = 'public.field_load_jobs'::regclass AND t.tgname = 'field_work_advance_on_first_load'
         AND t.tgfoid = 'public._field_work_advance_on_load_link()'::regprocedure AND t.tgtype = 5 AND t.tgenabled = 'O'
         AND t.tgqual IS NULL AND NOT t.tgisinternal) THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_5_PREFLIGHT: unexpected stock-path or load-link trigger';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.jobs'::regclass AND conname = 'jobs_stock_path_check'
                  AND pg_get_constraintdef(oid) = 'CHECK ((stock_path = ANY (ARRAY[''at_completion''::text, ''batch''::text])))') THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_5_PREFLIGHT: jobs.stock_path values changed';
  END IF;
  -- H1: no API role writes jobs directly, so every status change goes through a definer function and this trigger.
  IF has_any_column_privilege('anon', 'public.jobs', 'INSERT') OR has_any_column_privilege('anon', 'public.jobs', 'UPDATE')
     OR has_any_column_privilege('authenticated', 'public.jobs', 'INSERT') OR has_any_column_privilege('authenticated', 'public.jobs', 'UPDATE') THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_5_PREFLIGHT: an API role can write jobs directly; re-review before applying';
  END IF;
  -- H2: the feed has no trigger yet, so the new one is the only text writer after the inserting function.
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.activity_feed'::regclass AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_5_PREFLIGHT: activity_feed has triggers this review did not see';
  END IF;
  -- Verify item (c): every non-superuser role that can insert prepay credits, by its own grants (table or column, PUBLIC
  -- included), inherited ones, or by being able to become such a role (any membership, SET included), must be the owner,
  -- the server key service_role, authenticator (which switches to it), the predefined pg_write_all_data, or a Supabase
  -- platform role (supabase_*; the set differs per project: staging also has supabase_realtime_admin). Anything else,
  -- anon, authenticated and PUBLIC included, refuses the apply.
  SELECT string_agg(r.rolname, ',' ORDER BY r.rolname) INTO v_bad
    FROM pg_roles r
   WHERE NOT r.rolsuper
     AND r.rolname NOT IN ('authenticator', 'pg_write_all_data', 'postgres', 'service_role')
     AND r.rolname NOT LIKE 'supabase\_%'
     AND EXISTS (SELECT 1 FROM pg_roles i
                  WHERE has_any_column_privilege(i.oid, 'public.prepay_credits', 'INSERT') AND pg_has_role(r.oid, i.oid, 'MEMBER'));
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_5_PREFLIGHT: roles outside the reviewed set can insert prepay credits: %', v_bad;
  END IF;
END;
$preflight$;

-- H1. Body from 20270417120000; only the marker around its update is new (it names this update as the first-load move).
-- idempotency-body-check: exempt -- trigger function, not a callable RPC; no API role may execute it.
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
    -- v0.5.0 apply review 5 (H1): the stock-path guard lets this update start the job only while this marker names it.
    PERFORM set_config('crx.field_load_start', NEW.job_id::text, true);
    UPDATE public.jobs SET status = 'in_progress'
     WHERE id = NEW.job_id AND stock_path = 'batch' AND status = 'scheduled';
    PERFORM set_config('crx.field_load_start', '', true);
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public._field_work_advance_on_load_link() FROM PUBLIC, anon, authenticated, service_role;

-- H1. Body from 20270413210000; the batch insert must be 'scheduled', and an update into in progress needs field work.
-- idempotency-body-check: exempt -- trigger function, not a callable RPC; no API role may execute it.
CREATE OR REPLACE FUNCTION public._assign_and_lock_job_stock_path()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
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
$function$;
REVOKE ALL ON FUNCTION public._assign_and_lock_job_stock_path() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER a0_assign_and_lock_job_stock_path ON public.jobs;
CREATE TRIGGER a0_assign_and_lock_job_stock_path
  BEFORE INSERT OR UPDATE OF stock_path, status ON public.jobs
  FOR EACH ROW EXECUTE FUNCTION public._assign_and_lock_job_stock_path();

-- H2. One generic text for every Record Anyway entry; the matching receipt stays in the admin-only financial audit log.
-- idempotency-body-check: exempt -- trigger function, not a callable RPC; no API role may execute it.
CREATE FUNCTION public._activity_duplicate_override_generic_text()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  NEW.description := 'A receipt was recorded again on purpose after a duplicate warning (Record Anyway). Admins can see the matching receipt in the financial audit log.';
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public._activity_duplicate_override_generic_text() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER a0_duplicate_override_generic_text
  BEFORE INSERT OR UPDATE OF event_type, description ON public.activity_feed
  FOR EACH ROW WHEN (NEW.event_type = 'duplicate_check_recorded_anyway')
  EXECUTE FUNCTION public._activity_duplicate_override_generic_text();
-- Existing entries (staging test rows; the event is new in this release) get the same text through the trigger.
UPDATE public.activity_feed SET description = description WHERE event_type = 'duplicate_check_recorded_anyway';

DO $postflight$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(e.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public._assign_and_lock_job_stock_path()', '2404002cb0baeb20bee0e054f487a584', true, '{postgres=X/postgres}'),
      ('public._field_work_advance_on_load_link()', 'e7a6d8bd30bcf5ed52d439efcc5e2afd', true, '{postgres=X/postgres}'),
      ('public._activity_duplicate_override_generic_text()', '3f0b4878062d77746f55ebb098e66789', false, '{postgres=X/postgres}')
    ) AS e(sig, body_md5, secdef, acl)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
   WHERE p.oid IS NULL
      OR md5(replace(p.prosrc, chr(13), '')) <> e.body_md5
      OR pg_get_userbyid(p.proowner) <> 'postgres' OR p.prosecdef IS DISTINCT FROM e.secdef
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
      OR p.proacl::text IS DISTINCT FROM e.acl;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_5_POSTFLIGHT: body, owner, search_path or grants wrong for: %', v_bad;
  END IF;
  -- tgtype 23 = row, before, insert, update; columns exactly stock_path and status.
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t
       WHERE t.tgrelid = 'public.jobs'::regclass AND t.tgname = 'a0_assign_and_lock_job_stock_path'
         AND t.tgfoid = 'public._assign_and_lock_job_stock_path()'::regprocedure AND t.tgtype = 23 AND t.tgenabled = 'O'
         AND t.tgqual IS NULL AND NOT t.tgisinternal
         AND (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM pg_attribute a
               WHERE a.attrelid = t.tgrelid AND a.attnum = ANY (t.tgattr::int2[])) = ARRAY['status', 'stock_path'])
     OR (SELECT count(*) FROM pg_trigger WHERE tgfoid = 'public._assign_and_lock_job_stock_path()'::regprocedure) <> 1 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_5_POSTFLIGHT: stock-path trigger is not the one reviewed';
  END IF;
  IF (SELECT count(*) FROM pg_trigger t
       WHERE t.tgrelid = 'public.activity_feed'::regclass AND NOT t.tgisinternal) <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_trigger t
       WHERE t.tgrelid = 'public.activity_feed'::regclass AND t.tgname = 'a0_duplicate_override_generic_text'
         AND t.tgfoid = 'public._activity_duplicate_override_generic_text()'::regprocedure AND t.tgtype = 23
         AND t.tgenabled = 'O' AND NOT t.tgisinternal
         AND pg_get_triggerdef(t.oid) LIKE '%WHEN ((new.event_type = ''duplicate_check_recorded_anyway''::text))%'
         AND (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM pg_attribute a
               WHERE a.attrelid = t.tgrelid AND a.attnum = ANY (t.tgattr::int2[])) = ARRAY['description', 'event_type']) THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_5_POSTFLIGHT: activity_feed override trigger is not the one reviewed';
  END IF;
  IF EXISTS (SELECT 1 FROM public.activity_feed WHERE event_type = 'duplicate_check_recorded_anyway'
               AND description IS DISTINCT FROM 'A receipt was recorded again on purpose after a duplicate warning (Record Anyway). Admins can see the matching receipt in the financial audit log.') THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_5_POSTFLIGHT: an override entry still carries receipt detail';
  END IF;
END;
$postflight$;
