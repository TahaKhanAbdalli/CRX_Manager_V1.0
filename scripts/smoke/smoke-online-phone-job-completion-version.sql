-- #3271. Run only against the disposable local database. This chain consumes sequences even on rollback.
DO $smoke$
DECLARE
  v_crew uuid := gen_random_uuid();
  v_dispatcher uuid := gen_random_uuid();
  v_other_crew uuid := gen_random_uuid();
  v_customer uuid := gen_random_uuid();
  v_field uuid := gen_random_uuid();
  v_second_field uuid := gen_random_uuid();
  v_second_location uuid := gen_random_uuid();
  v_dispatch_job uuid := gen_random_uuid();
  v_product uuid := gen_random_uuid();
  v_stale uuid := gen_random_uuid();
  v_online uuid := gen_random_uuid();
  v_offline uuid := gen_random_uuid();
  v_initial timestamptz := now() - interval '2 minutes' + interval '123 microseconds';
  v_stale_version text;
  v_current_version text;
  v_offline_version timestamptz;
  v_stale_payload jsonb;
  v_current_payload jsonb;
  v_key text := gen_random_uuid()::text;
  v_action uuid := gen_random_uuid();
  v_result jsonb;
  v_receipt jsonb;
  v_dispatch_payload jsonb;
  v_swap uuid := gen_random_uuid();
  v_swap_field uuid;
  v_swap_header jsonb;
  v_touch_stamp timestamptz;
  v_initial_dispatch_stamp timestamptz;
  v_reassign_stamp timestamptz;
  v_remove_stamp timestamptz;
  v_remove_key text := gen_random_uuid()::text;
BEGIN
  -- v0.5.0 apply review 5: this smoke moves its jobs to in_progress with a plain write, which only an at-completion job
  -- may take (a batch job starts from field work), so this rolled-back run pins the batch switch off.
  UPDATE public.app_settings SET setting_value = 'false' WHERE setting_key = 'field_batch_stock_enabled';
  SET LOCAL session_replication_role = replica;
  INSERT INTO auth.users (id, email) VALUES (v_crew, v_crew::text || '@fixture.example.test');
  INSERT INTO public.profiles (id, email, full_name, role, is_active)
    VALUES (v_crew, v_crew::text || '@fixture.example.test', 'Invented smoke applicator', 'applicator', true);
  INSERT INTO auth.users (id, email)
    SELECT id, id::text || '@fixture.example.test' FROM unnest(ARRAY[v_dispatcher, v_other_crew]) AS id;
  INSERT INTO public.profiles (id, email, full_name, role, is_active)
    VALUES (v_dispatcher, v_dispatcher::text || '@fixture.example.test', 'Invented smoke dispatcher', 'admin', true),
           (v_other_crew, v_other_crew::text || '@fixture.example.test', 'Invented second applicator', 'applicator', true);
  INSERT INTO public.customers (id, farm_name, assigned_tier) VALUES (v_customer, 'Invented phone completion farm', 1);
  INSERT INTO public.fields (id, customer_id, field_name, total_acres)
    VALUES (v_field, v_customer, 'Invented phone completion field', 100);
  INSERT INTO public.products (id, product_name, sku, product_form, inventory_unit, unit_size, rate_unit, container_unit,
    rate_per_acre, is_active)
  VALUES (v_product, 'Invented phone completion chemical', v_product::text, 'liquid', 'Gal', 'Gal', 'Gal', 'Gal',
    1, true);
  UPDATE public.products SET current_cost = 5, tier1_price = 15, tier2_price = 15, tier3_price = 15, pricing_version = 1
    WHERE id = v_product;
  INSERT INTO public.inventory (product_id, location, unit_size, quantity_available, quantity_prebooked, quantity_on_order)
    VALUES (v_product, 'Main Warehouse', 'Gal', 1000, 0, 0);
  INSERT INTO public.jobs (id, job_number, customer_id, job_date, status, applicator_id, total_acres, stock_path, updated_at)
    SELECT target, 'PHONE-PROOF-' || target::text, v_customer, current_date, 'in_progress', v_crew, 80, 'at_completion', v_initial
    FROM unnest(ARRAY[v_stale, v_online, v_offline, v_swap]) AS target;
  INSERT INTO public.job_fields (job_id, field_id, acres_to_treat, sort_order)
    SELECT target, v_field, 80, 0 FROM unnest(ARRAY[v_stale, v_online, v_offline, v_swap]) AS target;
  INSERT INTO public.job_location_dispatches (job_id, job_field_id, applicator_id, dispatch_status)
    SELECT job_id, id, v_crew, 'dispatched' FROM public.job_fields WHERE job_id IN (v_stale, v_online);
  INSERT INTO public.job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit,
    price_per_unit_cents, cost_per_unit_cents, sort_order, customer_supplied, warehouse)
    SELECT target, v_product, 80, 'Gal', 1, 'Gal', 1500, 500, 0, false, 'Main Warehouse'
    FROM unnest(ARRAY[v_stale, v_online, v_offline, v_swap]) AS target;
  INSERT INTO public.fields (id, customer_id, field_name, total_acres)
    VALUES (v_second_field, v_customer, 'Invented second completion field', 40);
  INSERT INTO public.jobs (id, job_number, customer_id, job_date, status, applicator_id, total_acres, stock_path, updated_at)
    VALUES (v_dispatch_job, 'PHONE-PROOF-' || v_dispatch_job::text, v_customer, current_date, 'in_progress', v_crew,
            80, 'at_completion', now() + interval '1 microsecond');
  INSERT INTO public.job_fields (job_id, field_id, acres_to_treat, sort_order)
    VALUES (v_dispatch_job, v_field, 40, 0);
  INSERT INTO public.job_fields (id, job_id, field_id, acres_to_treat, sort_order)
    VALUES (v_second_location, v_dispatch_job, v_second_field, 40, 1);
  INSERT INTO public.job_location_dispatches (job_id, job_field_id, applicator_id, dispatch_status)
    SELECT job_id, id, v_crew, 'dispatched' FROM public.job_fields WHERE job_id = v_dispatch_job;
  INSERT INTO public.job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit,
    price_per_unit_cents, cost_per_unit_cents, sort_order, customer_supplied, warehouse)
    VALUES (v_dispatch_job, v_product, 80, 'Gal', 1, 'Gal', 1500, 500, 0, false, 'Main Warehouse');
  SET LOCAL session_replication_role = origin;

  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_crew, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_crew::text, true);
  SET LOCAL ROLE authenticated;
  SELECT row->>'job_updated_at' INTO STRICT v_stale_version
    FROM public.get_dispatched_list(v_crew, NULL) AS row
   WHERE row->>'job_id' = v_stale::text AND (row->>'location_acres')::numeric = 80;
  IF v_stale_version::timestamptz IS DISTINCT FROM v_initial THEN
    RAISE EXCEPTION 'Phone stamp did not match the job version shown with the acres';
  END IF;
  SELECT row->>'job_updated_at' INTO STRICT v_current_version
    FROM public.get_dispatched_list(v_crew, NULL) AS row WHERE row->>'job_id' = v_online::text;
  SELECT updated_at INTO STRICT v_offline_version FROM public.jobs_crew WHERE id = v_offline;
  RESET ROLE;

  -- #3545. Both open and queued forms still refer to the same work after the office prints.
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_dispatcher, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_dispatcher::text, true);
  SET LOCAL ROLE authenticated;
  PERFORM public.stamp_job_printed(v_online);
  PERFORM public.stamp_job_printed(v_offline);
  RESET ROLE;
  IF (SELECT count(*) FROM public.jobs WHERE id IN (v_online, v_offline)
        AND printed_at IS NOT NULL AND last_printed_by = v_dispatcher
        AND updated_at = v_initial AND completed_at IS NULL) <> 2 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: printing must record the printer and preserve the job version';
  END IF;
  -- A child-only save can touch an otherwise identical parent. A mixed edit is also substantive.
  UPDATE public.jobs SET notes = notes WHERE id = v_swap;
  SELECT updated_at INTO STRICT v_touch_stamp FROM public.jobs WHERE id = v_swap;
  UPDATE public.jobs SET printed_at = now(), notes = 'New instructions' WHERE id = v_swap;
  IF v_touch_stamp <= v_initial OR (SELECT updated_at FROM public.jobs WHERE id = v_swap) <= v_touch_stamp THEN
    RAISE EXCEPTION 'SMOKE_FAIL: identical parent touches and edits with print metadata must advance the job version';
  END IF;
  -- A field swap can leave the job header identical. Use the office save path twice.
  FOREACH v_swap_field IN ARRAY ARRAY[v_field, v_second_field] LOOP
    SET LOCAL ROLE authenticated;
    PERFORM public.save_job(v_swap, jsonb_build_object('customer_id', v_customer, 'status', 'in_progress',
      'applicator_id', v_crew, 'job_date', current_date, 'total_acres', 40,
      'field_shares', '[]'::jsonb, 'expected_version', public.job_edit_version(v_swap)),
      jsonb_build_array(jsonb_build_object('field_id', v_swap_field, 'acres_to_treat', 40, 'sort_order', 0)),
      jsonb_build_array(jsonb_build_object('product_id', v_product, 'quantity', 40, 'unit', 'Gal',
        'rate_per_acre', 1, 'rate_unit', 'Gal', 'price_per_unit_cents', 1500, 'cost_per_unit_cents', 500,
        'sort_order', 0, 'customer_supplied', false)), v_dispatcher, gen_random_uuid()::text);
    RESET ROLE;
    IF v_swap_field = v_field THEN
      SELECT updated_at, to_jsonb(j) - 'updated_at' INTO STRICT v_touch_stamp, v_swap_header FROM public.jobs j WHERE id = v_swap;
    ELSIF NOT EXISTS (SELECT 1 FROM public.jobs j WHERE id = v_swap AND updated_at > v_touch_stamp
                      AND to_jsonb(j) - 'updated_at' = v_swap_header)
       OR NOT EXISTS (SELECT 1 FROM public.job_fields WHERE job_id = v_swap AND field_id = v_second_field AND acres_to_treat = 40) THEN
      RAISE EXCEPTION 'SMOKE_FAIL: equal-acre field swap must advance the job version';
    END IF;
  END LOOP;
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_crew, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_crew::text, true);

  -- An office edit, on the same isolated rows the office screen updates.
  UPDATE public.jobs SET total_acres = 40 WHERE id = v_stale;
  UPDATE public.job_fields SET acres_to_treat = 40 WHERE job_id = v_stale;
  UPDATE public.job_chemicals SET quantity = 40 WHERE job_id = v_stale;

  v_stale_payload := jsonb_build_object('field_acres', jsonb_build_array(jsonb_build_object('field_id', v_field, 'acres_applied', 80)));
  v_current_payload := jsonb_build_object('field_acres', jsonb_build_array(jsonb_build_object('field_id', v_field, 'acres_applied', 40)));
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.complete_job(v_swap, jsonb_build_object('expected_job_updated_at', v_touch_stamp, 'field_acres', '[]'::jsonb),
      v_crew, gen_random_uuid()::text);
    RAISE EXCEPTION 'SMOKE_FAIL: stale whole-job completion survived a field swap';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'JOB_CHANGED_SINCE_LOADED:%' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM public.complete_job(v_stale, v_stale_payload || jsonb_build_object('expected_job_updated_at', v_stale_version), v_crew, gen_random_uuid()::text);
    RAISE EXCEPTION 'Stale online completion was accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'JOB_CHANGED_SINCE_LOADED:%' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM public.complete_job(v_stale, v_stale_payload || '{"expected_job_updated_at":"not-a-timestamp"}'::jsonb, v_crew, gen_random_uuid()::text);
    RAISE EXCEPTION 'Malformed online completion version was accepted';
  EXCEPTION WHEN invalid_datetime_format THEN
    NULL;
  END;
  BEGIN
    PERFORM public.complete_job(v_stale, v_stale_payload || jsonb_build_object('expected_job_updated_at', v_stale_version), v_product, gen_random_uuid()::text);
    RAISE EXCEPTION 'Actor mismatch was accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'ACTOR_MISMATCH: p_performed_by does not match authenticated user' THEN RAISE; END IF;
  END;
  v_receipt := public.stage_offline_action(gen_random_uuid(), 'complete_job', v_stale, 1, now(),
    v_stale_payload, gen_random_uuid()::text, v_stale_version::timestamptz);
  IF v_receipt->>'failure_code' IS DISTINCT FROM 'TARGET_STATE_CONFLICT' THEN
    RAISE EXCEPTION 'A stale offline action did not go to office review: %', v_receipt;
  END IF;
  RESET ROLE;

  IF NOT EXISTS (SELECT 1 FROM public.jobs WHERE id = v_stale AND status = 'in_progress' AND total_acres = 40)
     OR EXISTS (SELECT 1 FROM public.application_records WHERE source_id IN (v_stale, v_swap) AND source_type = 'job')
     OR EXISTS (SELECT 1 FROM public.inventory_transactions WHERE job_id IN (v_stale, v_swap))
     OR EXISTS (SELECT 1 FROM public.invoices WHERE job_id IN (v_stale, v_swap))
     OR (SELECT quantity_available FROM public.inventory WHERE product_id = v_product) IS DISTINCT FROM 1000 THEN
    RAISE EXCEPTION 'Refusal changed the office edit, application record, stock or billing';
  END IF;

  SET LOCAL ROLE authenticated;
  v_result := public.complete_job(v_online, v_current_payload || jsonb_build_object('expected_job_updated_at', v_current_version), v_crew, v_key);
  IF v_result->'success' IS DISTINCT FROM 'true'::jsonb THEN
    RAISE EXCEPTION 'A current online version failed: %', v_result;
  END IF;
  IF (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(v_result) AS result(key))
     IS DISTINCT FROM ARRAY['application_record_id','field_count','job_id','record_number','short_stock_count','success'] THEN
    RAISE EXCEPTION 'Completion reply exposed fields outside its receipt contract';
  END IF;
  IF public.complete_job(v_online, v_current_payload || jsonb_build_object('expected_job_updated_at', v_current_version), v_crew, v_key)
     IS DISTINCT FROM v_result THEN
    RAISE EXCEPTION 'An exact online retry did not return the original result';
  END IF;
  v_receipt := public.stage_offline_action(v_action, 'complete_job', v_online, 1, now(), v_current_payload, v_key, v_current_version::timestamptz);
  IF v_receipt->>'status' IS DISTINCT FROM 'succeeded' OR v_receipt->'result' IS DISTINCT FROM v_result THEN
    RAISE EXCEPTION 'Offline retry of a committed online completion did not find its original result: %', v_receipt;
  END IF;

  v_action := gen_random_uuid();
  v_key := gen_random_uuid()::text;
  PERFORM public.stage_offline_action(v_action, 'complete_job', v_offline, 1, now(), v_current_payload, v_key, v_offline_version);
  v_receipt := public.process_offline_action(v_action, v_key);
  IF v_receipt->>'status' IS DISTINCT FROM 'succeeded' THEN
    RAISE EXCEPTION 'A current offline completion failed: %', v_receipt;
  END IF;
  PERFORM public.complete_job(v_stale, v_current_payload, v_crew, gen_random_uuid()::text);
  RESET ROLE;

  IF (SELECT count(*) FROM public.application_records
       WHERE source_type = 'job' AND source_id IN (v_stale, v_online, v_offline) AND total_acres = 40) <> 3
     OR (SELECT quantity_available FROM public.inventory WHERE product_id = v_product) IS DISTINCT FROM 880 THEN
    RAISE EXCEPTION 'Online, offline and unversioned completion must each record and deduct the applied amount once';
  END IF;
  -- Model a dispatch which started before the previous job edit. The first dispatch stamp
  -- must exceed the newer job stamp even though the transaction's now() is earlier.
  SET LOCAL ROLE authenticated;
  SELECT (row->>'job_updated_at')::timestamptz INTO STRICT v_initial_dispatch_stamp
    FROM public.get_dispatched_list(v_crew, NULL) AS row WHERE row->>'job_field_id' = v_second_location::text;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_dispatcher, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_dispatcher::text, true);
  v_dispatch_payload := jsonb_build_array(jsonb_build_object('job_field_id', v_second_location, 'applicator_id', v_other_crew));
  SET LOCAL ROLE authenticated;
  v_result := public.dispatch_location_with_notices('reassign', v_dispatch_payload, NULL, false, gen_random_uuid()::text);
  RESET ROLE;
  SELECT updated_at INTO STRICT v_reassign_stamp FROM public.jobs WHERE id = v_dispatch_job;
  IF v_result->>'dispatched' IS DISTINCT FROM '1' OR v_reassign_stamp <= v_initial_dispatch_stamp THEN
    RAISE EXCEPTION 'A real reassignment must advance the phone version in write order';
  END IF;

  SET LOCAL ROLE authenticated;
  PERFORM public.dispatch_location_with_notices('reassign', v_dispatch_payload, NULL, false, gen_random_uuid()::text);
  RESET ROLE;
  IF (SELECT updated_at FROM public.jobs WHERE id = v_dispatch_job) IS DISTINCT FROM v_reassign_stamp THEN
    RAISE EXCEPTION 'Re-sending the assignment to its current recipient invalidated the phone version';
  END IF;

  SET LOCAL ROLE authenticated;
  v_result := public.dispatch_location_with_notices('remove', NULL, ARRAY[v_second_location], false, v_remove_key);
  RESET ROLE;
  SELECT updated_at INTO STRICT v_remove_stamp FROM public.jobs WHERE id = v_dispatch_job;
  IF v_result->>'undispatched' IS DISTINCT FROM '1' OR v_remove_stamp <= v_reassign_stamp THEN
    RAISE EXCEPTION 'Removing a dispatch must advance the phone version';
  END IF;

  SET LOCAL ROLE authenticated;
  IF public.dispatch_location_with_notices('remove', NULL, ARRAY[v_second_location], false, v_remove_key)
     IS DISTINCT FROM v_result THEN
    RAISE EXCEPTION 'An exact removal retry did not return its original result';
  END IF;
  v_result := public.dispatch_location_with_notices('remove', NULL, ARRAY[v_second_location], false, gen_random_uuid()::text);
  RESET ROLE;
  IF v_result->>'undispatched' IS DISTINCT FROM '0'
     OR (SELECT updated_at FROM public.jobs WHERE id = v_dispatch_job) IS DISTINCT FROM v_remove_stamp THEN
    RAISE EXCEPTION 'A removal retry or no-op invalidated the phone version';
  END IF;

  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_crew, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_crew::text, true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.complete_job(v_dispatch_job,
      jsonb_build_object('expected_job_updated_at', v_initial_dispatch_stamp, 'field_acres', jsonb_build_array(
        jsonb_build_object('field_id', v_field, 'acres_applied', 40),
        jsonb_build_object('field_id', v_second_field, 'acres_applied', 40))), v_crew, gen_random_uuid()::text);
    RAISE EXCEPTION 'Completion with the dispatch before reassignment and removal was accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'JOB_CHANGED_SINCE_LOADED:%' THEN RAISE; END IF;
  END;
  RESET ROLE;
  IF NOT EXISTS (SELECT 1 FROM public.jobs WHERE id = v_dispatch_job AND status = 'in_progress')
     OR EXISTS (SELECT 1 FROM public.application_records WHERE source_id = v_dispatch_job AND source_type = 'job')
     OR EXISTS (SELECT 1 FROM public.inventory_transactions WHERE job_id = v_dispatch_job)
     OR EXISTS (SELECT 1 FROM public.invoices WHERE job_id = v_dispatch_job)
     OR (SELECT quantity_available FROM public.inventory WHERE product_id = v_product) IS DISTINCT FROM 880 THEN
    RAISE EXCEPTION 'Refusal after a dispatch change wrote stock, application or billing data';
  END IF;

  SET LOCAL ROLE authenticated;
  SELECT row->>'job_updated_at' INTO STRICT v_current_version FROM public.get_dispatched_list(v_crew, NULL) AS row
    WHERE row->>'job_id' = v_dispatch_job::text;
  v_result := public.complete_job(v_dispatch_job,
    jsonb_build_object('expected_job_updated_at', v_current_version, 'field_acres', jsonb_build_array(
      jsonb_build_object('field_id', v_field, 'acres_applied', 40),
      jsonb_build_object('field_id', v_second_field, 'acres_applied', 0))), v_crew, gen_random_uuid()::text);
  RESET ROLE;
  IF v_result->'success' IS DISTINCT FROM 'true'::jsonb
     OR (SELECT total_acres FROM public.application_records WHERE source_type = 'job' AND source_id = v_dispatch_job) IS DISTINCT FROM 40
     OR (SELECT quantity_available FROM public.inventory WHERE product_id = v_product) IS DISTINCT FROM 840 THEN
    RAISE EXCEPTION 'A fresh completion with 40 and zero acres must record and deduct only 40';
  END IF;
  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK';
END;
$smoke$;
