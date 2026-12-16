-- 20270429130000 (release v0.5.0 apply review 7). Invented customer, field, rig, jobs and activity entries plus the real
-- active admin and sales rep (and an Office user, created in this run if none exists). Terminal rollback.
-- A1: a signed-in sales rep reads no returned-check entry (payment_returned, money_reversal: reference, amount,
--     reversal id), no payment_allocated entry and no other billing entry, through the read policy or the dashboard
--     (operational_dashboard_summary); the rep still reads an ordinary entry; admin and Office read every entry.
-- A2: every billing-looking event type that a database function writes to the feed, and every billing event the screens
--     write, is hidden from the rep, except the reviewed non-billing ones listed below.
-- B1: service_role (the server key) cannot start a batch job by setting field_work_done_at in a direct update, nor
--     insert, delete or truncate jobs; it still reads them.
-- B2: save_job cannot create a job already 'completed' (at-completion; JOB_MUST_START_SCHEDULED) and no writer, the
--     table owner included, inserts a job in any status but 'scheduled'.
-- B3 (regression, passes before and after): save_job with no status saves 'scheduled'; Start moves an at-completion job
--     to in progress; Cancel (edit_jobs) cancels a scheduled job.
DO $smoke$
DECLARE
  v_admin uuid;
  v_rep uuid;
  v_office uuid;
  cust uuid := gen_random_uuid();
  fld uuid := gen_random_uuid();
  veh uuid := gen_random_uuid();
  j_batch uuid := gen_random_uuid();
  v_tag constant text := '[R7] ' || gen_random_uuid()::text;
  v_n int;
  v_bad text;
  v_dash text;
  r jsonb;
BEGIN
  SELECT id INTO v_admin FROM public.profiles WHERE role = 'admin' AND is_active ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_rep FROM public.profiles WHERE role = 'sales_rep' AND is_active ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_office FROM public.profiles WHERE role = 'office' AND is_active ORDER BY created_at, id LIMIT 1;
  IF v_admin IS NULL OR v_rep IS NULL THEN
    RAISE EXCEPTION 'SMOKE_FAIL: an active admin and sales rep are required';
  END IF;
  IF v_office IS NULL THEN
    v_office := gen_random_uuid();
    INSERT INTO auth.users (id, email, raw_user_meta_data)
      VALUES (v_office, 'r7-office-' || v_office || '@example.invalid', '{"full_name":"[R7] Office","role":"office"}'::jsonb);
    UPDATE public.profiles SET role = 'office', is_active = true WHERE id = v_office;
  END IF;

  SET LOCAL session_replication_role = replica;
  INSERT INTO public.customers (id, farm_name, is_active) VALUES (cust, '[R7] Invented farm ' || cust, true);
  INSERT INTO public.fields (id, customer_id, field_name, total_acres, is_active, state) VALUES (fld, cust, '[R7] Field', 10, true, 'IA');
  INSERT INTO public.vehicles (id, vehicle_name, vehicle_type, status) VALUES (veh, '[R7] Rig ' || veh, 'ground', 'active');
  SET LOCAL session_replication_role = origin;

  -- Feed entries shaped as their writers write them (record_returned_check, allocate_payment, start_job).
  INSERT INTO public.activity_feed (event_type, description, performed_by, related_entity_type, related_entity_id, customer_id, created_at) VALUES
    ('payment_returned', v_tag || ' Returned check R7-1001 $250.00', v_admin, 'money_reversal', gen_random_uuid(), cust, now() + interval '1 day'),
    ('payment_allocated', v_tag || ' Payment of $250.00 allocated (1 invoices)', v_admin, 'allocation_set', gen_random_uuid(), cust, now() + interval '1 day'),
    ('job_started', v_tag || ' Job R7 started', v_admin, 'job', gen_random_uuid(), cust, now() + interval '1 day');

  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  -- [A1]
  SET LOCAL ROLE authenticated;
  SELECT count(*) INTO v_n FROM public.activity_feed WHERE description LIKE v_tag || '%' AND event_type = 'payment_returned';
  RESET ROLE;
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a sales rep reads the returned-check entry (A1)';
  END IF;
  -- [/A1]
  -- [A1b]
  SET LOCAL ROLE authenticated;
  SELECT count(*) INTO v_n FROM public.activity_feed WHERE description LIKE v_tag || '%' AND event_type = 'payment_allocated';
  RESET ROLE;
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a sales rep reads the payment_allocated entry (A1b)';
  END IF;
  -- [/A1b]
  -- [A1c]
  SET LOCAL ROLE authenticated;
  SELECT count(*) INTO v_n FROM public.activity_feed WHERE description LIKE v_tag || '%' AND event_type = 'job_started';
  v_dash := public.operational_dashboard_summary()::text;
  RESET ROLE;
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a sales rep no longer reads an ordinary entry (A1)';
  END IF;
  IF v_dash LIKE '%' || v_tag || ' Returned check%' OR v_dash LIKE '%' || v_tag || ' Payment of%' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the dashboard shows a sales rep a billing entry (A1)';
  END IF;
  IF v_dash NOT LIKE '%' || v_tag || ' Job R7 started%' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the dashboard no longer shows a sales rep the latest ordinary entry (A1)';
  END IF;
  FOREACH v_office IN ARRAY ARRAY[v_admin, v_office] LOOP
    PERFORM set_config('request.jwt.claim.sub', v_office::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_office, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    SELECT count(*) INTO v_n FROM public.activity_feed WHERE description LIKE v_tag || '%';
    RESET ROLE;
    IF v_n <> 3 THEN
      RAISE EXCEPTION 'SMOKE_FAIL: % (%) reads % of the 3 entries (A1)', v_office,
        (SELECT role FROM public.profiles WHERE id = v_office), v_n;
    END IF;
  END LOOP;
  -- [/A1c]

  -- [A2] Signed in as the rep: every billing-looking event type written by a database function (the first value of
  -- each feed insert) or by a screen must be hidden, unless reviewed as not billing.
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  SELECT string_agg(DISTINCT t.ev, ', ' ORDER BY t.ev) INTO v_bad
    FROM (
      SELECT m[1] AS ev FROM pg_proc p,
             regexp_matches(p.prosrc, 'insert\s+into\s+(?:public\.)?activity_feed\s*\(\s*event_type\M[^;]*?values\s*\(\s*''([a-z0-9_]+)''', 'gi') m
      UNION ALL
      -- Billing events the screens write (src/, logActivity and direct inserts; 16 Dec).
      SELECT unnest(ARRAY['apply_write_off', 'write_off_reversed', 'prepay_check_created', 'prepay_applied',
                          'prepay_batch_applied', 'return_credited', 'commission_payment_created', 'commission_payment_posted',
                          'commission_payment_voided', 'commission_payment_batch_created'])
    ) t
   WHERE t.ev ~ '(pay|receipt|check|void|write|refund|alloc|credit|revers|deposit|cash|returned|bounce)'
     -- Reviewed, not receipt or payment activity: stock and order voids, record reversals, a credit-limit warning.
     AND t.ev NOT IN ('delivery_voided', 'order_voided', 'blend_ticket_approval_reversed', 'application_record_reversed',
                      'credit_limit_warning')
     AND NOT public._activity_row_hidden_from_caller(t.ev, NULL);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'SMOKE_FAIL: billing event types a sales rep can read (A2): %', v_bad;
  END IF;
  -- [/A2]

  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  UPDATE public.app_settings SET setting_value = 'true' WHERE setting_key = 'field_batch_stock_enabled';
  INSERT INTO public.jobs (id, job_number, customer_id, job_date, status, total_acres, created_by, season)
    VALUES (j_batch, 'R7-' || left(j_batch::text, 8), cust, current_date, 'scheduled', 10, v_admin, 2026);
  INSERT INTO public.job_fields (job_id, field_id, acres_to_treat, sort_order) VALUES (j_batch, fld, 10, 0);
  IF (SELECT stock_path FROM public.jobs WHERE id = j_batch) <> 'batch' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: fixture job is not batch-path';
  END IF;

  -- [B1]
  BEGIN
    SET LOCAL ROLE service_role;
    UPDATE public.jobs SET field_work_done_at = now(), status = 'in_progress' WHERE id = j_batch;
    RESET ROLE;
    RAISE EXCEPTION 'SMOKE_FAIL: service_role started a batch job by a direct update (B1): %',
      (SELECT status FROM public.jobs WHERE id = j_batch);
  EXCEPTION WHEN insufficient_privilege THEN
    RESET ROLE;
  END;
  BEGIN
    SET LOCAL ROLE service_role;
    INSERT INTO public.jobs (job_number, customer_id, job_date, status, total_acres, season)
      VALUES ('R7-SR-' || left(cust::text, 8), cust, current_date, 'scheduled', 10, 2026);
    RESET ROLE;
    RAISE EXCEPTION 'SMOKE_FAIL: service_role inserted a job directly (B1)';
  EXCEPTION WHEN insufficient_privilege THEN
    RESET ROLE;
  END;
  BEGIN
    SET LOCAL ROLE service_role;
    DELETE FROM public.jobs WHERE id = j_batch;
    RESET ROLE;
    RAISE EXCEPTION 'SMOKE_FAIL: service_role deleted a job directly (B1)';
  EXCEPTION WHEN insufficient_privilege THEN
    RESET ROLE;
  END;
  SET LOCAL ROLE service_role;
  SELECT count(*) INTO v_n FROM public.jobs WHERE id = j_batch;
  RESET ROLE;
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: service_role can no longer read jobs (B1)';
  END IF;
  -- [/B1]

  UPDATE public.app_settings SET setting_value = 'false' WHERE setting_key = 'field_batch_stock_enabled';

  -- [B2]
  BEGIN
    SET LOCAL ROLE authenticated;
    r := public.save_job(NULL, jsonb_build_object('customer_id', cust, 'status', 'completed', 'job_date', current_date,
           'chemicals_source_aware', true, 'field_shares', '[]'::jsonb),
         jsonb_build_array(jsonb_build_object('field_id', fld, 'acres_to_treat', 10)), '[]'::jsonb, v_admin, 'r7-born-done-' || cust);
    RESET ROLE;
    RAISE EXCEPTION 'SMOKE_FAIL: save_job created an at-completion job already completed (B2): %',
      (SELECT stock_path || ':' || status FROM public.jobs WHERE id = (r->>'job_id')::uuid);
  EXCEPTION WHEN raise_exception THEN
    RESET ROLE;
    IF SQLERRM NOT LIKE 'JOB_MUST_START_SCHEDULED:%' THEN RAISE; END IF;
  END;
  BEGIN
    INSERT INTO public.jobs (job_number, customer_id, job_date, status, total_acres, created_by, season)
      VALUES ('R7-OWN-' || left(cust::text, 8), cust, current_date, 'in_progress', 10, v_admin, 2026);
    RAISE EXCEPTION 'SMOKE_FAIL: the table owner inserted a job already in progress (B2)';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'JOB_MUST_START_SCHEDULED:%' THEN RAISE; END IF;
  END;
  -- [/B2]

  -- [B3]
  SET LOCAL ROLE authenticated;
  r := public.save_job(NULL, jsonb_build_object('customer_id', cust, 'job_date', current_date, 'applicator_id', v_admin,
         'vehicle_id', veh, 'chemicals_source_aware', true, 'field_shares', '[]'::jsonb),
       jsonb_build_array(jsonb_build_object('field_id', fld, 'acres_to_treat', 10)), '[]'::jsonb, v_admin, 'r7-born-ok-' || cust);
  RESET ROLE;
  IF (SELECT stock_path || ':' || status FROM public.jobs WHERE id = (r->>'job_id')::uuid) IS DISTINCT FROM 'at_completion:scheduled' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: save_job did not save a new job as scheduled (B3)';
  END IF;
  SET LOCAL ROLE authenticated;
  PERFORM public.start_job((r->>'job_id')::uuid, v_admin, 'r7-start-' || cust);
  RESET ROLE;
  IF (SELECT status FROM public.jobs WHERE id = (r->>'job_id')::uuid) <> 'in_progress' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: Start did not move the at-completion job to in progress (B3)';
  END IF;
  SET LOCAL ROLE authenticated;
  PERFORM public.edit_jobs(ARRAY[j_batch], NULL, 'cancel', v_admin, 'r7-cancel-' || cust);
  RESET ROLE;
  IF (SELECT status FROM public.jobs WHERE id = j_batch) <> 'cancelled' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: Cancel did not cancel a scheduled job (B3)';
  END IF;
  -- [/B3]

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK: release apply review 7';
END;
$smoke$;
