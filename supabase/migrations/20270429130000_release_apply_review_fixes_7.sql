-- Written 2026-12-16. Apply status is tracked in docs/reference/migrations.d/.
-- Release v0.5.0 combined live-apply review, round 7. The review found new HIGHs three rounds running in the same two
-- areas; Mason approved one broad rule per area (16 Dec) instead of more per-case patches.
--   Rule A (receipt and payment activity is admin and Office only): record_returned_check (20270429100000) writes the
--       returned check's reference, amount and reversal id to activity_feed, and activity_select (20270416010000) let
--       active sales reps read it. Every feed reader already goes through one helper,
--       _activity_row_hidden_from_caller(event_type, related_entity_type): the activity_select policy and the three
--       definer readers that return feed rows (operational_dashboard_summary, _dashboard_summary_cost_impl_20261019,
--       get_field_dashboard; get_customer_summary reads only the latest time). The helper now also hides every billing
--       entry from any caller who is not an admin or Office user (sales reps, field roles, a caller with no profile).
--       Billing = the event type or related entity type names a payment, prepay, receipt, refund, write-off,
--       allocation, duplicate check, returned check, money reversal or credit memo, plus invoice_voided (its text gives
--       the allocations reversed and prepay restored) and return_credited (a return's credit). The rebate rule is kept.
--   Rule B (a job starts Scheduled; only the owner writes jobs):
--       (1) save_job could create a job already 'completed' (20270424050000:2563; the status trigger of 20260228300000
--           covers updates only), skipping complete_job's application record and audit. The stock-path trigger every
--           jobs insert reaches now refuses any new job whose status is not 'scheduled' (JOB_MUST_START_SCHEDULED; a
--           batch job keeps its BATCH_JOB_MUST_BE_BORN_OPEN). The three insert paths (quote section, save_job's two
--           cost-step bodies) insert 'scheduled' or the caller's status defaulting to 'scheduled'; the job screen sends
--           no status.
--       (2) service_role (the server key) held every table privilege on jobs, so it could set field_work_done_at and
--           start a batch job by a plain update (round 5's guard reads that as Job done). No Edge Function, script or
--           src/ path writes jobs directly, and no invoker function writes jobs, so INSERT, UPDATE, DELETE, TRUNCATE and
--           TRIGGER on jobs are revoked from service_role (and restated for PUBLIC, anon, authenticated). Only the owner
--           (the definer functions) writes jobs; pre- and postflight refuse if any other non-superuser role can,
--           directly, through PUBLIC, inheritance or any membership, except a role that can become the owner.
-- Apply after 20270429120000 in one transaction.
-- Rollback: scripts/smoke/release-apply-review-fixes-7-reverse.sql.
SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE release_apply_review_fixes_7_tx ON COMMIT DROP AS SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
DECLARE
  v_bad text;
BEGIN
  -- Two steps: in autocommit the temp table is already gone, and a query naming it would fail before the clear refusal.
  IF to_regclass('pg_temp.release_apply_review_fixes_7_tx') IS NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_7_PREFLIGHT: run as one transaction';
  END IF;
  IF (SELECT transaction_id FROM pg_temp.release_apply_review_fixes_7_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_7_PREFLIGHT: run as one transaction';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure('public._activity_row_hidden_from_caller(text,text)')
                AND md5(replace(p.prosrc, chr(13), '')) = '819dbf02732897fc8799a023b254c8fe')
     OR EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure('public._assign_and_lock_job_stock_path()')
                AND md5(replace(p.prosrc, chr(13), '')) = '47a216283ed49a6bbb6da3504d572586') THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_7_PREFLIGHT: already applied';
  END IF;
  -- The two bodies replaced: the feed helper (20270416010000) and the stock-path guard (20270429120000).
  SELECT string_agg(e.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public._activity_row_hidden_from_caller(text,text)', 'd7927b65c75fbb88f68a643e86ec57cb', false, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public._assign_and_lock_job_stock_path()', '2404002cb0baeb20bee0e054f487a584', true, '{postgres=X/postgres}')
    ) AS e(sig, body_md5, secdef, acl)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
   WHERE p.oid IS NULL
      OR md5(replace(p.prosrc, chr(13), '')) <> e.body_md5
      OR pg_get_userbyid(p.proowner) <> 'postgres' OR p.prosecdef IS DISTINCT FROM e.secdef
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
      OR p.proacl::text IS DISTINCT FROM e.acl;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_7_PREFLIGHT: body, owner, search_path or grants wrong for: %', v_bad;
  END IF;
  -- Rule A: the feed's only read policy is activity_select and it calls the helper; no view reads the feed; every
  -- function that reads activity_feed calls the helper, except reverse_application_record (an EXISTS test, no rows out).
  IF (SELECT count(*) FROM pg_policy WHERE polrelid = 'public.activity_feed'::regclass AND polcmd IN ('r', '*')) <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.activity_feed'::regclass AND polname = 'activity_select'
                     AND polcmd = 'r' AND polpermissive
                     AND pg_get_expr(polqual, polrelid) LIKE '%NOT _activity_row_hidden_from_caller(event_type, related_entity_type)%')
     OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_depend d ON d.objid = c.oid OR d.objid IN (SELECT r.oid FROM pg_rewrite r WHERE r.ev_class = c.oid)
                 WHERE c.relkind IN ('v', 'm') AND d.refobjid = 'public.activity_feed'::regclass) THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_7_PREFLIGHT: activity_feed read policy or views are not the ones reviewed';
  END IF;
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO v_bad
    FROM pg_proc p
   WHERE p.prosrc ~* '(from|join)\s+(public\.)?activity_feed\M'
     AND p.prosrc !~ '_activity_row_hidden_from_caller'
     AND p.proname <> 'reverse_application_record';
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_7_PREFLIGHT: functions read activity_feed without the feed rule: %', v_bad;
  END IF;
  -- Rule B: the stock-path trigger as 20270429120000 left it (BEFORE INSERT OR UPDATE OF stock_path, status; row).
  IF (SELECT count(*) FROM pg_trigger t WHERE t.tgfoid = 'public._assign_and_lock_job_stock_path()'::regprocedure) <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_trigger t
       WHERE t.tgrelid = 'public.jobs'::regclass AND t.tgname = 'a0_assign_and_lock_job_stock_path'
         AND t.tgfoid = 'public._assign_and_lock_job_stock_path()'::regprocedure AND t.tgtype = 23 AND t.tgenabled = 'O'
         AND t.tgqual IS NULL AND NOT t.tgisinternal
         AND (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM pg_attribute a
               WHERE a.attrelid = t.tgrelid AND a.attnum = ANY (t.tgattr::int2[])) = ARRAY['status', 'stock_path']) THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_7_PREFLIGHT: unexpected stock-path trigger';
  END IF;
  -- Rule B: the revoke breaks no function: every function that writes jobs is a definer function owned by the owner,
  -- and the only inserts are the three reviewed paths.
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO v_bad
    FROM pg_proc p
   WHERE p.prosrc ~* '(update|delete\s+from|insert\s+into|truncate)\s+(table\s+)?(only\s+)?(public\.)?jobs\M'
     AND (NOT p.prosecdef OR pg_get_userbyid(p.proowner) <> 'postgres');
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_7_PREFLIGHT: functions write jobs without running as the owner: %', v_bad;
  END IF;
  SELECT string_agg(p.proname, ',' ORDER BY p.proname) INTO v_bad
    FROM pg_proc p WHERE p.prosrc ~* 'insert\s+into\s+(public\.)?jobs\M';
  IF v_bad IS DISTINCT FROM '_create_job_from_quote_section_replay_impl_20261015,_save_job_cost_step2_batch_impl,_save_job_cost_step2_impl' THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_7_PREFLIGHT: jobs insert paths are not the three reviewed: %', v_bad;
  END IF;
  IF pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = 'public.jobs'::regclass)) <> 'postgres'
     OR has_any_column_privilege('anon', 'public.jobs', 'INSERT') OR has_any_column_privilege('anon', 'public.jobs', 'UPDATE')
     OR has_any_column_privilege('authenticated', 'public.jobs', 'INSERT') OR has_any_column_privilege('authenticated', 'public.jobs', 'UPDATE') THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_7_PREFLIGHT: jobs owner changed or an API role can write jobs directly; re-review before applying';
  END IF;
END;
$preflight$;

-- Rule A. Body from 20270416010000; the billing branch is new, the rebate branch unchanged.
-- idempotency-body-check: exempt -- read filter, not a callable RPC.
-- ponytail: billing is a name pattern plus two named events. It covers every billing event any function or src/ screen
-- writes today (list in the migrations.d record); a future billing event named outside the pattern would be visible to
-- reps, so smoke-release-apply-review-7.sql scans every function's feed inserts for billing-looking event types and fails
-- on one this rule does not hide. Upgrade path: a billing flag column on activity_feed set by the writers.
CREATE OR REPLACE FUNCTION public._activity_row_hidden_from_caller(p_event_type text, p_related_entity_type text)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  -- v0.5.0 apply review 7, Rule A (Mason, 16 Dec): receipt and payment activity is for admins and Office only.
  SELECT ((COALESCE(p_event_type, '') || ' ' || COALESCE(p_related_entity_type, ''))
            ~* '(payment|prepay|receipt|refund|write_?off|allocat|duplicate_check|returned_check|money_reversal|credit_memo)'
          OR COALESCE(p_event_type, '') IN ('invoice_voided', 'return_credited'))
     AND NOT EXISTS (
       SELECT 1 FROM public.profiles p
        WHERE p.id = (SELECT auth.uid()) AND p.role IN ('admin', 'office'))
  OR (COALESCE(p_event_type, '') LIKE 'rebate\_%' OR COALESCE(p_related_entity_type, '') LIKE 'rebate\_%')
    AND EXISTS (
      SELECT 1 FROM public.profiles p
       WHERE p.id = (SELECT auth.uid()) AND p.role <> 'admin'
         AND (p.role <> 'sales_rep' OR 'rebates' = ANY(p.denied_pages)));
$function$;
REVOKE ALL ON FUNCTION public._activity_row_hidden_from_caller(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public._activity_row_hidden_from_caller(text, text) TO authenticated, service_role;

-- Rule B (1). Body from 20270429120000; the insert branch now refuses any status but 'scheduled' for every job.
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
    -- v0.5.0 apply review 7, Rule B (Mason, 16 Dec): every new job starts scheduled; Start, field work, Complete,
    -- invoicing and Cancel move it on, each with its own record.
    IF NEW.status IS DISTINCT FROM 'scheduled' THEN
      RAISE EXCEPTION 'JOB_MUST_START_SCHEDULED: a new job must start scheduled. Start, field work, Complete, invoicing or Cancel move it on.';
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

-- Rule B (2). Only the owner writes jobs: field_work_done_at (round 5's Job done proof) and every status move go through
-- the definer functions. service_role keeps SELECT and REFERENCES.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER ON public.jobs FROM PUBLIC, anon, authenticated, service_role;

DO $postflight$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(e.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public._activity_row_hidden_from_caller(text,text)', '819dbf02732897fc8799a023b254c8fe', false, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public._assign_and_lock_job_stock_path()', '47a216283ed49a6bbb6da3504d572586', true, '{postgres=X/postgres}')
    ) AS e(sig, body_md5, secdef, acl)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
   WHERE p.oid IS NULL
      OR md5(replace(p.prosrc, chr(13), '')) <> e.body_md5
      OR pg_get_userbyid(p.proowner) <> 'postgres' OR p.prosecdef IS DISTINCT FROM e.secdef
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
      OR p.proacl::text IS DISTINCT FROM e.acl;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_7_POSTFLIGHT: body, owner, search_path or grants wrong for: %', v_bad;
  END IF;
  -- Owner only: no non-superuser role can write jobs (any column; directly, through PUBLIC, an inherited grant or any
  -- membership, SET included) unless it can become the owner. Same reviewed role set as 20270429120000's prepay check:
  -- authenticator, pg_write_all_data, postgres and Supabase's own platform roles (supabase_*), which differ between
  -- staging and live, are not listed.
  SELECT string_agg(r.rolname, ',' ORDER BY r.rolname) INTO v_bad
    FROM pg_roles r
   WHERE NOT r.rolsuper
     AND r.rolname NOT IN ('authenticator', 'pg_write_all_data', 'postgres')
     AND r.rolname NOT LIKE 'supabase\_%'
     AND NOT pg_has_role(r.oid, (SELECT relowner FROM pg_class WHERE oid = 'public.jobs'::regclass), 'MEMBER')
     AND EXISTS (SELECT 1 FROM pg_roles i
                  WHERE pg_has_role(r.oid, i.oid, 'MEMBER')
                    AND (has_any_column_privilege(i.oid, 'public.jobs', 'INSERT') OR has_any_column_privilege(i.oid, 'public.jobs', 'UPDATE')
                         OR has_table_privilege(i.oid, 'public.jobs', 'DELETE') OR has_table_privilege(i.oid, 'public.jobs', 'TRUNCATE')
                         OR has_table_privilege(i.oid, 'public.jobs', 'TRIGGER')));
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_7_POSTFLIGHT: roles other than the owner can write jobs: %', v_bad;
  END IF;
  IF NOT has_table_privilege('service_role', 'public.jobs', 'SELECT') THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_7_POSTFLIGHT: service_role lost SELECT on jobs';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t
       WHERE t.tgrelid = 'public.jobs'::regclass AND t.tgname = 'a0_assign_and_lock_job_stock_path'
         AND t.tgfoid = 'public._assign_and_lock_job_stock_path()'::regprocedure AND t.tgtype = 23 AND t.tgenabled = 'O') THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_7_POSTFLIGHT: stock-path trigger is not the one reviewed';
  END IF;
END;
$postflight$;
