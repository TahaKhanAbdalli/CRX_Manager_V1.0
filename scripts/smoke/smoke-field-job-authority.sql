-- #3711 / #3712 / #3867. Each case uses a new job. Only the local prover draws an invoice number.
DO $smoke$
DECLARE
  seller uuid := gen_random_uuid();
  scheduler uuid := gen_random_uuid();
  admin_id uuid := gen_random_uuid();
  office_id uuid := gen_random_uuid();
  denied_rep uuid := gen_random_uuid();
  crew uuid := gen_random_uuid();
  customer uuid := gen_random_uuid();
  field uuid := gen_random_uuid();
  field_two uuid := gen_random_uuid();
  product uuid := gen_random_uuid();
  booking uuid := gen_random_uuid();
  no_seller uuid := gen_random_uuid();
  section uuid := gen_random_uuid();
  other_section uuid := gen_random_uuid();
  job uuid;
  wrong_actor uuid;
  local_draft boolean := current_setting('crx.smoke_seller_draft', true) IS NOT DISTINCT FROM 'on';
  -- 20270429110000 (v0.5.0 apply review 4, H3): Start refuses every caller on a batch job. Read from the body so the
  -- smoke also runs on a database before that change.
  batch_start_closed boolean := position('IF v_job.stock_path IS DISTINCT FROM ''at_completion'' THEN' IN
    (SELECT prosrc FROM pg_proc WHERE oid = 'public._start_job_replay_impl_20261015(uuid,uuid,text)'::regprocedure)) > 0;
  k text;
  action uuid;
  response jsonb;
  payload jsonb;
  stamp timestamptz;
  example record;
  bad record;
  sprayed numeric;
  remaining numeric := 1000;
BEGIN
  SET LOCAL session_replication_role = replica;
  INSERT INTO auth.users (id, email)
    SELECT id, id::text || '@fixture.example.test' FROM unnest(ARRAY[seller, scheduler, admin_id, office_id, denied_rep, crew]) id;
  INSERT INTO public.profiles (id, email, full_name, role, is_active, denied_pages)
    SELECT id, id::text || '@fixture.example.test', '[SMOKE] ' || id::text, role, true,
           CASE WHEN id = denied_rep THEN ARRAY['jobs'] ELSE '{}'::text[] END
    FROM (VALUES (seller, 'sales_rep'), (scheduler, 'sales_rep'), (admin_id, 'admin'),
                 (office_id, 'office'), (denied_rep, 'sales_rep'), (crew, 'applicator')) p(id, role);
  INSERT INTO public.customers (id, farm_name, account_number) VALUES (customer, '[SMOKE] Invented job farm', customer::text);
  INSERT INTO public.fields (id, customer_id, field_name, total_acres) VALUES (field, customer, '[SMOKE] Field', 10);
  INSERT INTO public.fields (id, customer_id, field_name, total_acres) VALUES (field_two, customer, '[SMOKE] Second', 10);
  INSERT INTO public.field_billing_defaults (field_id, customer_id, split_pct, is_primary)
    VALUES (field, customer, 100, true), (field_two, customer, 100, true);
  INSERT INTO public.products (id, product_name, sku, product_form, inventory_unit, unit_size, rate_unit, container_unit,
    rate_per_acre, is_active) VALUES (product, '[SMOKE] Product', product::text, 'liquid', 'Gal', 'Gal', 'Gal', 'Gal', 1, true);
  UPDATE public.products SET current_cost = 5, tier1_price = 15, tier2_price = 15, tier3_price = 15, pricing_version = 1
    WHERE id = product;
  INSERT INTO public.inventory (product_id, location, unit_size, quantity_available, quantity_prebooked, quantity_on_order)
    VALUES (product, 'Main Warehouse', 'Gal', remaining, 0, 0);
  INSERT INTO public.quotes (id, quote_number, customer_id, created_by, salesman_id, status)
    SELECT id, id::text, customer, scheduler, CASE WHEN id = booking THEN seller END, 'sent'
    FROM unnest(ARRAY[booking, no_seller]) id;
  INSERT INTO public.quote_sections (id, quote_id) VALUES (section, booking), (other_section, no_seller);
  SET LOCAL session_replication_role = origin;

  FOR example IN SELECT * FROM (VALUES
    ('other rep', seller, scheduler, NULL::uuid, false, NULL::text, NULL::text, NULL::text),
    ('creatorless', seller, NULL, NULL, false, NULL, NULL, NULL),
    ('Jobs denied', denied_rep, denied_rep, NULL, false, NULL, NULL, NULL),
    ('denied seller', denied_rep, scheduler, booking, false, NULL, NULL, NULL),
    ('scheduler', scheduler, scheduler, booking, false, NULL, NULL, NULL),
    ('no seller', scheduler, scheduler, no_seller, false, NULL, NULL, NULL),
    ('mismatched section', seller, seller, booking, false, NULL, NULL, NULL),
    ('unassigned', crew, crew, NULL, false, NULL, NULL, NULL),
    ('partial', crew, scheduler, NULL, false, NULL, NULL, NULL),
    ('deleted booking', seller, seller, booking, false, NULL, NULL, NULL),
    ('different customer', seller, seller, booking, false, NULL, NULL, NULL),
    ('batch scheduler', scheduler, scheduler, booking, false, NULL, NULL, NULL),
    ('batch seller', seller, scheduler, booking, true, NULL, NULL, NULL),
    ('trim', scheduler, scheduler, NULL, true, E'\u00a0\u2003Same\n', 'Same', 'Same'),
    ('zero plan', seller, admin_id, booking, true, NULL, NULL, NULL),
    ('prior seller', scheduler, scheduler, booking, true, NULL, 'All sprayed', 'All sprayed'),
    ('owner', scheduler, scheduler, NULL, true, 'Planned pass', 'Skipped ditch', E'Planned: Planned pass\nCompletion: Skipped ditch'),
    ('admin', admin_id, NULL, NULL, true, 'Plan', E' \t\n', 'Plan'),
    ('office', office_id, scheduler, booking, true, NULL, 'Late finish', 'Late finish'),
    ('seller', seller, admin_id, booking, true, 'Same', 'Same', 'Same'),
    ('queued office', office_id, scheduler, booking, true, 'Plan', 'Change', E'Planned: Plan\nCompletion: Change'),
    ('both blank', seller, seller, NULL, true, ' ', NULL, NULL),
    ('reassigned', seller, scheduler, booking, true, NULL, NULL, NULL)
  ) t(label, actor, creator, linked, allowed, plan, actual, filed) LOOP
    job := gen_random_uuid();
    k := gen_random_uuid()::text;
    action := gen_random_uuid();
    payload := jsonb_build_object('notes', example.actual);
    sprayed := CASE WHEN example.label = 'seller' THEN 5 WHEN example.actor = office_id THEN 8 ELSE 10 END;
    INSERT INTO public.app_settings (setting_key, setting_value)
      VALUES ('auto_draft_invoice_on_job_completion', (example.actor = office_id OR (local_draft AND example.label = 'seller'))::text)
      ON CONFLICT (setting_key) DO UPDATE SET setting_value = excluded.setting_value;
    SET LOCAL session_replication_role = replica;
    INSERT INTO public.jobs (id, job_number, customer_id, job_date, status, created_by, total_acres, stock_path,
                             quote_id, quote_section_id, season, notes)
      VALUES (job, job::text, customer, current_date, 'scheduled', example.creator, 10,
              CASE WHEN example.label LIKE 'batch %' THEN 'batch' ELSE 'at_completion' END,
              example.linked, CASE WHEN example.label = 'mismatched section' THEN other_section WHEN example.linked = booking THEN section END, 2026, example.plan);
    INSERT INTO public.job_fields (job_id, field_id, acres_to_treat, sort_order) VALUES (job, field, 10, 0);
    IF example.label = 'zero plan' THEN
      UPDATE public.job_fields SET acres_to_treat = 0 WHERE job_id = job;
      UPDATE public.jobs SET total_acres = 0 WHERE id = job;
    ELSIF example.label = 'seller' THEN
      UPDATE public.job_fields SET acres_to_treat = 5 WHERE job_id = job;
      INSERT INTO public.job_fields (job_id, field_id, acres_to_treat, sort_order) VALUES (job, field_two, 5, 1);
    ELSIF example.label = 'partial' THEN
      INSERT INTO public.job_location_dispatches (job_id, job_field_id, applicator_id, dispatch_status)
        SELECT job, id, crew, 'dispatched' FROM public.job_fields WHERE job_id = job;
      INSERT INTO public.job_fields (job_id, field_id, acres_to_treat, sort_order) VALUES (job, field_two, 10, 1);
      UPDATE public.jobs SET total_acres = 20 WHERE id = job;
    END IF;
    UPDATE public.quotes SET deleted_at = CASE WHEN example.label = 'deleted booking' THEN now() END,
      salesman_id = CASE example.label WHEN 'denied seller' THEN denied_rep WHEN 'prior seller' THEN scheduler ELSE seller END,
      customer_id = CASE WHEN example.label = 'different customer' THEN gen_random_uuid() ELSE customer END
      WHERE id = booking;
    INSERT INTO public.job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit,
      price_per_unit_cents, cost_per_unit_cents, sort_order, customer_supplied, warehouse)
      VALUES (job, product, 10, 'Gal', 1, 'Gal', 1500, 500, 0, false, 'Main Warehouse');
    SET LOCAL session_replication_role = origin;
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', example.actor, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', example.actor::text, true);
    SET LOCAL ROLE authenticated;
    IF example.actor = office_id AND (EXISTS (SELECT 1 FROM public.jobs WHERE id = job)
       OR has_function_privilege('authenticated', 'public.next_application_record_number()', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public._job_staff_can_start_or_complete(uuid, boolean)', 'EXECUTE')) THEN
      RAISE EXCEPTION 'SMOKE_FAIL: unexpected Office read or helper grant';
    END IF;
    -- The phone queues completions only. Even an authorized starter must be online.
    BEGIN
      PERFORM public.stage_offline_action(action, 'start_job', job, 1, now(), '{}', k, now());
      RAISE EXCEPTION 'SMOKE_FAIL: % queued Start', example.label;
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM <> 'UNSUPPORTED_OPERATION' THEN RAISE; END IF;
    END;
    IF example.label = 'owner' THEN
      FOREACH wrong_actor IN ARRAY ARRAY[admin_id, NULL::uuid] LOOP
        BEGIN
          PERFORM public.start_job(job, wrong_actor, k);
          RAISE EXCEPTION 'SMOKE_FAIL: Start accepted actor %', wrong_actor;
        EXCEPTION WHEN raise_exception THEN
          IF SQLERRM <> 'ACTOR_MISMATCH: p_performed_by does not match authenticated user' THEN RAISE; END IF;
        END;
      END LOOP;
    END IF;
    RESET ROLE;
    IF NOT EXISTS (SELECT 1 FROM public.jobs WHERE id = job AND status = 'scheduled')
       OR EXISTS (SELECT 1 FROM public.offline_action_receipts WHERE client_action_id = action)
       OR EXISTS (SELECT 1 FROM public.activity_feed WHERE related_entity_id = job)
       OR EXISTS (SELECT 1 FROM public.idempotency_keys WHERE idempotency_key = k)
       OR EXISTS (SELECT 1 FROM public.job_applied_info WHERE job_id = job) THEN
      RAISE EXCEPTION 'SMOKE_FAIL: rejected Start changed %', example.label;
    END IF;
    SET LOCAL ROLE authenticated;
    IF NOT example.allowed AND example.label <> 'partial' THEN
      BEGIN
        PERFORM public.start_job(job, example.actor, k);
        RAISE EXCEPTION 'SMOKE_FAIL: % started', example.label;
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'Not authorized to start this job' THEN RAISE; END IF;
      END;
      RESET ROLE;
      IF EXISTS (SELECT 1 FROM public.activity_feed WHERE related_entity_id = job)
         OR EXISTS (SELECT 1 FROM public.idempotency_keys WHERE idempotency_key = k)
         OR EXISTS (SELECT 1 FROM public.job_applied_info WHERE job_id = job) THEN
        RAISE EXCEPTION 'SMOKE_FAIL: refused start left effects';
      END IF;
      IF example.label = 'batch scheduler' THEN CONTINUE; END IF;
      SET LOCAL session_replication_role = replica;
      UPDATE public.jobs SET status = 'in_progress' WHERE id = job;
      SET LOCAL session_replication_role = origin;
    ELSE
      IF example.label = 'batch seller' AND batch_start_closed THEN
        BEGIN
          PERFORM public.start_job(job, example.actor, k);
          RAISE EXCEPTION 'SMOKE_FAIL: batch seller started a batch job';
        EXCEPTION WHEN raise_exception THEN
          IF SQLERRM NOT LIKE 'BATCH_JOB_START_FORBIDDEN:%' THEN RAISE; END IF;
        END;
        RESET ROLE;
        -- Its first confirmed load or saved work pass moves a batch job to in progress.
        SET LOCAL session_replication_role = replica;
        UPDATE public.jobs SET status = 'in_progress' WHERE id = job;
        SET LOCAL session_replication_role = origin;
      ELSE
        response := public.start_job(job, example.actor, k);
        IF response->>'status' IS DISTINCT FROM 'in_progress' OR public.start_job(job, example.actor, k) IS DISTINCT FROM response THEN
          RAISE EXCEPTION 'SMOKE_FAIL: % start or retry', example.label;
        END IF;
        RESET ROLE;
        IF (SELECT count(*) FROM public.activity_feed WHERE related_entity_id = job AND event_type = 'job_started'
            AND performed_by = example.actor) <> 1 THEN
          RAISE EXCEPTION 'SMOKE_FAIL: % start actor', example.label;
        END IF;
      END IF;
      IF example.label = 'batch seller' THEN
        PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', office_id, 'role', 'authenticated')::text, true);
        PERFORM set_config('request.jwt.claim.sub', office_id::text, true);
        SET LOCAL ROLE authenticated;
        BEGIN
          PERFORM public.complete_job(job, payload, office_id, gen_random_uuid()::text);
          RAISE EXCEPTION 'SMOKE_FAIL: Office closed a batch job';
        EXCEPTION WHEN raise_exception THEN
          IF SQLERRM <> 'Not authorized to complete this job' THEN RAISE; END IF;
        END;
        response := public.stage_offline_action(action, 'complete_job', job, 1, now(), payload, gen_random_uuid()::text, now());
        IF response->>'failure_code' IS DISTINCT FROM 'NOT_AUTHORIZED' THEN
          RAISE EXCEPTION 'SMOKE_FAIL: Office staged batch job %', response;
        END IF;
        RESET ROLE;
        IF EXISTS (SELECT 1 FROM public.application_records WHERE source_id = job)
           OR EXISTS (SELECT 1 FROM public.activity_feed WHERE related_entity_id = job AND event_type = 'job_completed') THEN
          RAISE EXCEPTION 'SMOKE_FAIL: refused batch completion left effects';
        END IF;
        CONTINUE;
      END IF;
    END IF;
    SELECT updated_at INTO STRICT stamp FROM public.jobs WHERE id = job;
    k := gen_random_uuid()::text;
    IF example.actor = office_id AND NOT EXISTS (
      SELECT 1 FROM public.inventory_holds WHERE source_id = job AND hold_type = 'job'
    ) THEN RAISE EXCEPTION 'SMOKE_FAIL: missing Office job hold'; END IF;
    SET LOCAL ROLE authenticated;
    IF example.label = 'owner' THEN
      FOREACH wrong_actor IN ARRAY ARRAY[admin_id, NULL::uuid] LOOP
        BEGIN
          PERFORM public.complete_job(job, payload, wrong_actor, k);
          RAISE EXCEPTION 'SMOKE_FAIL: Complete accepted actor %', wrong_actor;
        EXCEPTION WHEN raise_exception THEN
          IF SQLERRM <> 'ACTOR_MISMATCH: p_performed_by does not match authenticated user' THEN RAISE; END IF;
        END;
      END LOOP;
      RESET ROLE;
      IF NOT EXISTS (SELECT 1 FROM public.jobs WHERE id = job AND status = 'in_progress' AND updated_at = stamp)
         OR EXISTS (SELECT 1 FROM public.idempotency_keys WHERE idempotency_key = k)
         OR EXISTS (SELECT 1 FROM public.application_records WHERE source_id = job)
         OR EXISTS (SELECT 1 FROM public.activity_feed WHERE related_entity_id = job AND event_type = 'job_completed')
         OR EXISTS (SELECT 1 FROM public.job_applied_info WHERE job_id = job AND notes IS NOT NULL)
         OR EXISTS (SELECT 1 FROM public.inventory_transactions WHERE job_id = job)
         OR EXISTS (SELECT 1 FROM public.invoices WHERE job_id = job) THEN
        RAISE EXCEPTION 'SMOKE_FAIL: rejected actor left completion effects';
      END IF;
      SET LOCAL ROLE authenticated;
    END IF;
    IF example.label = 'zero plan' THEN
      BEGIN
        PERFORM public.complete_job(job, jsonb_build_object('acres_confirmed', true, 'expected_job_updated_at', stamp,
          'field_acres', jsonb_build_array(jsonb_build_object('field_id', field, 'acres_applied', 0))), seller, k);
        RAISE EXCEPTION 'SMOKE_FAIL: zero acres filed';
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM NOT LIKE 'NOTHING_SPRAYED%' THEN RAISE; END IF;
      END;
      RESET ROLE;
      CONTINUE;
    END IF;
    IF example.label IN ('seller', 'office', 'queued office', 'reassigned') THEN
      payload := payload || jsonb_build_object('acres_confirmed', true, 'field_acres', jsonb_build_array(
        jsonb_build_object('field_id', field, 'acres_applied', sprayed)));
      IF example.label = 'seller' THEN
        payload := jsonb_set(payload, '{field_acres}', (payload->'field_acres') ||
          jsonb_build_array(jsonb_build_object('field_id', field_two, 'acres_applied', 0)));
      END IF;
      IF example.label IN ('seller', 'office') THEN
        payload := payload || jsonb_build_object('expected_job_updated_at', stamp);
        FOR bad IN SELECT * FROM (VALUES
          (jsonb_build_object('notes', '40 acres sprayed'), 'Review the started job%'),
          (payload - 'expected_job_updated_at', 'Review the started job%'),
          (payload - 'acres_confirmed', 'Confirm acres sprayed%'),
          (payload || '{"acres_confirmed":false}'::jsonb, 'Confirm acres sprayed%'),
          (payload || '{"acres_confirmed":"true"}'::jsonb, 'Confirm acres sprayed%'),
          (payload - 'field_acres', 'Confirm acres sprayed%'),
          (jsonb_set(payload, '{field_acres}', '[]'), 'Confirm acres sprayed%'),
          (payload #- '{field_acres,0}', 'Confirm acres sprayed%'),
          (jsonb_set(payload, '{field_acres,0,acres_applied}', '0'), 'NOTHING_SPRAYED%'),
          (payload || jsonb_build_object('expected_job_updated_at', stamp - interval '1 second'), 'JOB_CHANGED_SINCE_LOADED%')
        ) t(input, reason) LOOP
          BEGIN
            PERFORM public.complete_job(job, bad.input, example.actor, k);
            RAISE EXCEPTION 'SMOKE_FAIL: % accepted %', example.label, bad.input;
          EXCEPTION WHEN raise_exception OR invalid_parameter_value THEN
            IF SQLERRM NOT LIKE bad.reason THEN RAISE; END IF;
          END;
        END LOOP;
        RESET ROLE;
        IF NOT EXISTS (SELECT 1 FROM public.jobs WHERE id = job AND status = 'in_progress' AND updated_at = stamp)
           OR EXISTS (SELECT 1 FROM public.idempotency_keys WHERE idempotency_key = k)
           OR EXISTS (SELECT 1 FROM public.application_records WHERE source_id = job)
           OR EXISTS (SELECT 1 FROM public.activity_feed WHERE related_entity_id = job AND event_type = 'job_completed')
           OR EXISTS (SELECT 1 FROM public.inventory_transactions WHERE job_id = job)
           OR EXISTS (SELECT 1 FROM public.invoices WHERE job_id = job) THEN
          RAISE EXCEPTION 'SMOKE_FAIL: % invalid acres changed job', example.label;
        END IF;
        SET LOCAL ROLE authenticated;
      END IF;
    END IF;
    IF NOT example.allowed THEN
      BEGIN
        PERFORM public.complete_job(job, payload, example.actor, k);
        RAISE EXCEPTION 'SMOKE_FAIL: % completed', example.label;
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> (CASE WHEN example.actor = crew THEN 'Not authorized to complete this job'
          ELSE 'This job needs its selling rep or job creator with Jobs access. Ask an admin for help.' END) THEN RAISE; END IF;
      END;
      response := public.stage_offline_action(action, 'complete_job', job, 1, now(), payload, k, stamp);
    ELSIF example.label = 'reassigned' THEN
      response := public.stage_offline_action(action, 'complete_job', job, 1, now(), payload, k, stamp);
      IF response->>'status' IS DISTINCT FROM 'received' THEN RAISE EXCEPTION 'SMOKE_FAIL: seller staging %', response; END IF;
      RESET ROLE;
      SET LOCAL session_replication_role = replica;
      UPDATE public.quotes SET salesman_id = scheduler WHERE id = booking;
      SET LOCAL session_replication_role = origin;
      SET LOCAL ROLE authenticated;
      response := public.process_offline_action(action, k);
    ELSE
      IF example.label = 'queued office' THEN
        response := public.stage_offline_action(action, 'complete_job', job, 1, now(), payload - 'field_acres', k, stamp);
        IF response->>'status' IS DISTINCT FROM 'received' THEN RAISE EXCEPTION 'SMOKE_FAIL: Office staging %', response; END IF;
        response := public.process_offline_action(action, k);
        IF response->>'status' IS DISTINCT FROM 'needs_review' OR response->>'failure_code' IS DISTINCT FROM 'PAYLOAD_INVALID' THEN
          RAISE EXCEPTION 'SMOKE_FAIL: offline acres refusal %', response;
        END IF;
        action := gen_random_uuid();
        k := gen_random_uuid()::text;
        response := public.stage_offline_action(action, 'complete_job', job, 1, now(), payload, k, stamp);
        IF response->>'status' IS DISTINCT FROM 'received' THEN RAISE EXCEPTION 'SMOKE_FAIL: Office staging %', response; END IF;
        response := public.process_offline_action(action, k)->'result';
      ELSE
        response := public.complete_job(job, payload, example.actor, k);
      END IF;
      IF example.label = 'seller' THEN
        RESET ROLE;
        SET LOCAL session_replication_role = replica;
        UPDATE public.quotes SET salesman_id = scheduler WHERE id = booking;
        SET LOCAL session_replication_role = origin;
        SET LOCAL ROLE authenticated;
      END IF;
      IF response->>'success' IS DISTINCT FROM 'true' OR public.complete_job(job, payload, example.actor, k) IS DISTINCT FROM response THEN
        RAISE EXCEPTION 'SMOKE_FAIL: % completion or retry', example.label;
      END IF;
      RESET ROLE;
      IF example.label = 'seller' THEN
        IF EXISTS (SELECT 1 FROM public.activity_feed WHERE related_entity_id = job AND event_type = 'auto_draft_skipped')
           OR EXISTS (SELECT 1 FROM public.invoices WHERE job_id = job) IS DISTINCT FROM local_draft THEN
          RAISE EXCEPTION 'SMOKE_FAIL: unexpected seller draft result';
        END IF;
        SET LOCAL session_replication_role = replica;
        UPDATE public.quotes SET salesman_id = seller WHERE id = booking;
        SET LOCAL session_replication_role = origin;
      END IF;
      IF example.actor = office_id AND (
         EXISTS (SELECT 1 FROM public.inventory_holds WHERE source_id = job AND hold_type = 'job')
         OR EXISTS (SELECT 1 FROM public.invoices WHERE job_id = job)
         OR NOT EXISTS (SELECT 1 FROM public.activity_feed WHERE related_entity_id = job
           AND event_type = 'auto_draft_skipped' AND performed_by = office_id)
      ) THEN RAISE EXCEPTION 'SMOKE_FAIL: Office hold or draft'; END IF;
      remaining := remaining - sprayed;
      IF (SELECT count(*) FROM public.activity_feed WHERE related_entity_id = job AND event_type = 'job_completed') <> 1
         OR NOT EXISTS (SELECT 1 FROM public.activity_feed WHERE related_entity_id = job
                        AND event_type = 'job_completed' AND performed_by = example.actor) THEN
        RAISE EXCEPTION 'SMOKE_FAIL: % completion audit actor or retry', example.label;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM public.application_records WHERE source_id = job AND source_type = 'job'
                     AND total_acres = sprayed AND notes IS NOT DISTINCT FROM example.filed AND created_by = example.actor)
         OR NOT EXISTS (SELECT 1 FROM public.job_applied_info WHERE job_id = job AND notes IS NOT DISTINCT FROM example.actual)
         OR (SELECT count(*) FROM public.inventory_transactions WHERE job_id = job) <> 1 THEN
        RAISE EXCEPTION 'SMOKE_FAIL: % filing, snapshot or stock', example.label;
      END IF;
      PERFORM set_config('request.jwt.claim.sub', admin_id::text, true);
      PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', admin_id, 'role', 'authenticated')::text, true);
      SET LOCAL ROLE authenticated;
      IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(public.get_field_dashboard(field, 2026)->'application_records') r
                     WHERE r->>'source_id' = job::text AND r->>'notes' IS NOT DISTINCT FROM example.filed) THEN
        RAISE EXCEPTION 'SMOKE_FAIL: % in field history', example.label;
      END IF;
    END IF;
    RESET ROLE;
    IF NOT example.allowed OR example.label = 'reassigned' THEN
      IF response->>'failure_code' IS DISTINCT FROM 'NOT_AUTHORIZED'
         OR NOT EXISTS (SELECT 1 FROM public.jobs WHERE id = job AND status = 'in_progress' AND updated_at = stamp)
         OR EXISTS (SELECT 1 FROM public.idempotency_keys WHERE idempotency_key = k)
         OR EXISTS (SELECT 1 FROM public.application_records WHERE source_id = job)
         OR EXISTS (SELECT 1 FROM public.activity_feed WHERE related_entity_id = job AND event_type = 'job_completed')
         OR EXISTS (SELECT 1 FROM public.inventory_transactions WHERE job_id = job)
         OR EXISTS (SELECT 1 FROM public.invoices WHERE job_id = job) THEN
        RAISE EXCEPTION 'SMOKE_FAIL: % refusal %', example.label, response;
      END IF;
    END IF;
    IF (SELECT quantity_available FROM public.inventory WHERE product_id = product) IS DISTINCT FROM remaining THEN
      RAISE EXCEPTION 'SMOKE_FAIL: % inventory', example.label;
    END IF;
  END LOOP;
  -- A new action cannot use the billing role after the profile is deactivated.
  SET LOCAL session_replication_role = replica;
  UPDATE public.profiles SET is_active = false WHERE id = office_id;
  SET LOCAL session_replication_role = origin;
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', office_id, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', office_id::text, true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.start_job(job, office_id, gen_random_uuid()::text);
    RAISE EXCEPTION 'SMOKE_FAIL: inactive Office start';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Not authorized to start this job' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM public.complete_job(job, payload, office_id, gen_random_uuid()::text);
    RAISE EXCEPTION 'SMOKE_FAIL: inactive Office completion';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Not authorized to complete this job' THEN RAISE; END IF;
  END;
  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK';
END;
$smoke$;
