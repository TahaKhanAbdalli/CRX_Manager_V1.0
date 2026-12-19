-- 20270429100100 (release v0.5.0 apply review H1). Invented users, customer, booking and jobs. Terminal rollback.
-- Billing Office starts an at-completion job; Office is refused on a batch job (scheduled or already in progress)
-- with no job, start time, feed or receipt change; admin and the job's own rep still start batch jobs until
-- 20270429110000, after which they are refused too.
DO $smoke$
DECLARE
  office_id uuid := gen_random_uuid();
  admin_id uuid := gen_random_uuid();
  seller uuid := gen_random_uuid();
  customer uuid := gen_random_uuid();
  booking uuid := gen_random_uuid();
  section uuid := gen_random_uuid();
  j_office_ok uuid := gen_random_uuid();
  j_office_batch uuid := gen_random_uuid();
  j_office_batch_running uuid := gen_random_uuid();
  j_admin_batch uuid := gen_random_uuid();
  j_seller_batch uuid := gen_random_uuid();
  k text;
  r jsonb;
  c record;
  -- 20270429110000 (v0.5.0 apply review 4, H3) refuses Start on a batch job for every caller; read from the body so the
  -- smoke also runs on a database before that change.
  batch_start_closed boolean := position('IF v_job.stock_path IS DISTINCT FROM ''at_completion'' THEN' IN
    (SELECT prosrc FROM pg_proc WHERE oid = 'public._start_job_replay_impl_20261015(uuid,uuid,text)'::regprocedure)) > 0;
BEGIN
  SET LOCAL session_replication_role = replica;
  INSERT INTO auth.users (id, email)
    SELECT id, id::text || '@fixture.example.test' FROM unnest(ARRAY[office_id, admin_id, seller]) id;
  INSERT INTO public.profiles (id, email, full_name, role, is_active, denied_pages)
    SELECT id, id::text || '@fixture.example.test', '[SMOKE] ' || id::text, role, true, '{}'::text[]
    FROM (VALUES (office_id, 'office'), (admin_id, 'admin'), (seller, 'sales_rep')) p(id, role);
  INSERT INTO public.customers (id, farm_name, account_number) VALUES (customer, '[SMOKE] Invented batch start farm', customer::text);
  INSERT INTO public.quotes (id, quote_number, customer_id, created_by, salesman_id, status)
    VALUES (booking, booking::text, customer, admin_id, seller, 'sent');
  INSERT INTO public.quote_sections (id, quote_id) VALUES (section, booking);
  INSERT INTO public.jobs (id, job_number, customer_id, job_date, status, created_by, total_acres, stock_path,
                           quote_id, quote_section_id, season)
    SELECT j.id, j.id::text, customer, current_date, j.status, admin_id, 10, j.path, booking, section, 2026
    FROM (VALUES (j_office_ok, 'at_completion', 'scheduled'), (j_office_batch, 'batch', 'scheduled'),
                 (j_office_batch_running, 'batch', 'in_progress'), (j_admin_batch, 'batch', 'scheduled'),
                 (j_seller_batch, 'batch', 'scheduled')) j(id, path, status);
  SET LOCAL session_replication_role = origin;

  FOR c IN SELECT * FROM (VALUES
    ('office at_completion', office_id, j_office_ok, true),
    ('office batch', office_id, j_office_batch, false),
    ('office batch in progress', office_id, j_office_batch_running, false),
    ('admin batch', admin_id, j_admin_batch, true),
    ('seller batch', seller, j_seller_batch, true)
  ) t(label, actor, job, allowed) LOOP
    k := gen_random_uuid()::text;
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', c.actor, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', c.actor::text, true);
    SET LOCAL ROLE authenticated;
    IF c.allowed AND NOT (batch_start_closed AND c.label IN ('admin batch', 'seller batch')) THEN
      r := public.start_job(c.job, c.actor, k);
      RESET ROLE;
      IF r->>'status' IS DISTINCT FROM 'in_progress' OR (r->>'already_started')::boolean
         OR NOT EXISTS (SELECT 1 FROM public.jobs WHERE id = c.job AND status = 'in_progress')
         OR NOT EXISTS (SELECT 1 FROM public.job_applied_info WHERE job_id = c.job AND actual_start_time IS NOT NULL)
         OR (SELECT count(*) FROM public.activity_feed WHERE related_entity_id = c.job AND event_type = 'job_started'
              AND performed_by = c.actor) <> 1 THEN
        RAISE EXCEPTION 'SMOKE_FAIL: % did not start: %', c.label, r;
      END IF;
    ELSE
      BEGIN
        r := public.start_job(c.job, c.actor, k);
        RAISE EXCEPTION 'SMOKE_FAIL: % started: %', c.label, r;
      EXCEPTION WHEN raise_exception THEN
        -- 20270429140000 (v0.5.0 apply review 8 H4, 11 H2): Office and applicators, who cannot read jobs, get the common refusal.
        IF SQLERRM NOT LIKE 'BATCH_JOB_START_FORBIDDEN:%'
           AND NOT ((c.label LIKE 'office%' OR c.label LIKE 'appl%') AND SQLERRM = 'Not authorized to start this job') THEN RAISE; END IF;
      END;
      RESET ROLE;
      IF NOT EXISTS (SELECT 1 FROM public.jobs j WHERE j.id = c.job
                      AND j.status = CASE WHEN c.job = j_office_batch_running THEN 'in_progress' ELSE 'scheduled' END)
         OR EXISTS (SELECT 1 FROM public.job_applied_info WHERE job_id = c.job)
         OR EXISTS (SELECT 1 FROM public.activity_feed WHERE related_entity_id = c.job)
         OR EXISTS (SELECT 1 FROM public.idempotency_keys WHERE idempotency_key = k) THEN
        RAISE EXCEPTION 'SMOKE_FAIL: refused % left effects', c.label;
      END IF;
    END IF;
  END LOOP;

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK';
END;
$smoke$;
