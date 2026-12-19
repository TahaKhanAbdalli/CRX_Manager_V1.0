-- 20270429120000 (release v0.5.0 apply review 5). Invented customers, fields, products, rig and jobs plus a real active
-- admin, sales rep and applicator. Terminal rollback.
-- H1a: save_job refuses a new batch job sent as 'in_progress' (BATCH_JOB_MUST_BE_BORN_OPEN, no job saved); one sent with
--      no status is saved 'scheduled'.
-- H1b: a scheduled batch job cannot be moved into 'in_progress' by an update that is not field work (here a plain
--      update as the table owner, standing for any writer; also with the work-pass marker but no work record, and
--      with the load marker but no load link)
--      (BATCH_JOB_IN_PROGRESS_FROM_FIELD_WORK); an at-completion job still moves.
-- H1c (regression, passes before and after): the three field-work transitions still move a scheduled batch job to in
--      progress: the first confirmed load (confirm_field_load), a saved work pass (save_field_work_pass) and Job done
--      (set_field_job_done).
-- H1d: a batch job linked to a load earlier (an old link, not this statement's load confirmation) still cannot be
--      moved into 'in_progress' by a plain update.
-- H1e: the same in a session that never set either field-work marker (run first, in a fresh connection: an unset
--      marker reads NULL and must refuse, not let the update through).
-- H2: an admin's Record Anyway on a check payment and on a Prepayment Manager check leaves an activity entry that a
--     signed-in sales rep reads with no earlier-receipt kind, date, number or amount; that rep reads none of the
--     admin-only audit entries, which still list the matched receipt with its date.
DO $smoke$
DECLARE
  v_admin uuid;
  v_rep uuid;
  v_app uuid;
  v_generic constant text := 'A receipt was recorded again on purpose after a duplicate warning (Record Anyway). Admins can see the matching receipt in the financial audit log.';
  cust uuid := gen_random_uuid();
  fld uuid := gen_random_uuid();
  prod uuid := gen_random_uuid();
  veh uuid := gen_random_uuid();
  j_plain uuid := gen_random_uuid();
  j_marker uuid := gen_random_uuid();
  j_done uuid := gen_random_uuid();
  j_pass uuid := gen_random_uuid();
  j_load uuid := gen_random_uuid();
  j_at uuid := gen_random_uuid();
  j_old uuid := gen_random_uuid();
  j_fresh uuid := gen_random_uuid();
  v_old_load uuid := gen_random_uuid();
  v_load uuid := gen_random_uuid();
  v_c uuid := gen_random_uuid();
  v_key text;
  v_text text;
  v_detail jsonb;
  v_hidden boolean;
  r jsonb;
BEGIN
  SELECT id INTO v_admin FROM public.profiles WHERE role = 'admin' AND is_active ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_rep FROM public.profiles WHERE role = 'sales_rep' AND is_active ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_app FROM public.profiles WHERE role = 'applicator' AND is_active AND full_name IS NOT NULL ORDER BY created_at, id LIMIT 1;
  IF v_admin IS NULL OR v_rep IS NULL OR v_app IS NULL THEN
    RAISE EXCEPTION 'SMOKE_FAIL: an active admin, sales rep and applicator are required';
  END IF;
  UPDATE public.app_settings SET setting_value = 'true' WHERE setting_key = 'field_batch_stock_enabled';
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.customers (id, farm_name, is_active) VALUES (cust, '[R5] Invented batch farm ' || cust, true),
    (v_c, '[R5] Invented receipt farm ' || v_c, true);
  INSERT INTO public.fields (id, customer_id, field_name, total_acres, is_active, state) VALUES (fld, cust, '[R5] Field', 10, true, 'IA');
  INSERT INTO public.products (id, product_name, product_form, unit_size, inventory_unit, rate_unit, is_active, is_rup)
    VALUES (prod, '[R5] Product ' || prod, 'liquid', 'Gal', 'Gal', 'gal', true, false);
  INSERT INTO public.vehicles (id, vehicle_name, vehicle_type, status) VALUES (veh, '[R5] Rig ' || veh, 'ground', 'active');
  SET LOCAL session_replication_role = origin;
  INSERT INTO public.inventory (product_id, location, quantity_available, quantity_prebooked, quantity_on_order)
    VALUES (prod, 'Main Warehouse', 1000, 0, 0);
  INSERT INTO public.jobs (id, job_number, customer_id, job_date, status, applicator_id, vehicle_id, total_acres, carrier_rate_gpa, created_by, season)
    SELECT j, 'R5-' || left(j::text, 8), cust, current_date, 'scheduled', v_app, veh, 10, 1, v_admin, 2026
      FROM unnest(ARRAY[j_plain, j_marker, j_done, j_pass, j_load, j_old, j_fresh]) j;
  INSERT INTO public.job_fields (job_id, field_id, acres_to_treat, sort_order)
    SELECT j, fld, 10, 0 FROM unnest(ARRAY[j_plain, j_marker, j_done, j_pass, j_load, j_old, j_fresh]) j;
  INSERT INTO public.job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit, customer_supplied,
                                    cost_per_unit_cents, price_per_unit_cents, sort_order, warehouse)
    SELECT j, prod, 1, 'gal', 0.1, 'gal', false, 500, 1200, 0, 'Main Warehouse' FROM unnest(ARRAY[j_done, j_pass, j_load]) j;
  UPDATE public.app_settings SET setting_value = 'false' WHERE setting_key = 'field_batch_stock_enabled';
  INSERT INTO public.jobs (id, job_number, customer_id, job_date, status, total_acres, created_by, season)
    VALUES (j_at, 'R5-' || left(j_at::text, 8), cust, current_date, 'scheduled', 10, v_admin, 2026);
  UPDATE public.app_settings SET setting_value = 'true' WHERE setting_key = 'field_batch_stock_enabled';
  IF (SELECT string_agg(DISTINCT stock_path, ',') FROM public.jobs WHERE id IN (j_plain, j_marker, j_done, j_pass, j_load)) <> 'batch'
     OR (SELECT stock_path FROM public.jobs WHERE id = j_at) <> 'at_completion' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: fixture stock paths are wrong';
  END IF;

  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);

  -- [H1e] First, before anything in this session sets crx.field_load_start or crx.field_work_entry: a job with an old
  -- load link (written without its trigger, as one from an earlier transaction would be) under an unset marker.
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.field_loads (id, vehicle_id, mixed_by_name, confirmed_by, finished_gallons, confirmation_fingerprint)
    VALUES (v_old_load, veh, '[R5] Old mixer', v_app, 10, 'r5-old-' || v_old_load);
  INSERT INTO public.field_load_jobs (load_id, job_id) VALUES (v_old_load, j_fresh);
  SET LOCAL session_replication_role = origin;
  BEGIN
    UPDATE public.jobs SET status = 'in_progress' WHERE id = j_fresh;
    RAISE EXCEPTION 'SMOKE_FAIL: with no field-work marker ever set, a batch job with an old load link moved to in progress (H1e; markers %/%)',
      coalesce(current_setting('crx.field_load_start', true), 'unset'), coalesce(current_setting('crx.field_work_entry', true), 'unset');
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'BATCH_JOB_IN_PROGRESS_FROM_FIELD_WORK:%' THEN RAISE; END IF;
  END;
  -- [/H1e]

  -- [H1a]
  BEGIN
    SET LOCAL ROLE authenticated;
    r := public.save_job(NULL, jsonb_build_object('customer_id', cust, 'status', 'in_progress', 'job_date', current_date,
           'chemicals_source_aware', true, 'field_shares', '[]'::jsonb),
         jsonb_build_array(jsonb_build_object('field_id', fld, 'acres_to_treat', 10)), '[]'::jsonb, v_admin, 'r5-born-' || cust);
    RESET ROLE;
    RAISE EXCEPTION 'SMOKE_FAIL: save_job created a batch job already in progress (H1a): %', r;
  EXCEPTION WHEN raise_exception THEN
    RESET ROLE;
    IF SQLERRM NOT LIKE 'BATCH_JOB_MUST_BE_BORN_OPEN:%' THEN RAISE; END IF;
  END;
  SET LOCAL ROLE authenticated;
  r := public.save_job(NULL, jsonb_build_object('customer_id', cust, 'job_date', current_date,
         'chemicals_source_aware', true, 'field_shares', '[]'::jsonb),
       jsonb_build_array(jsonb_build_object('field_id', fld, 'acres_to_treat', 10)), '[]'::jsonb, v_admin, 'r5-born-ok-' || cust);
  RESET ROLE;
  IF (SELECT stock_path || ':' || status FROM public.jobs WHERE id = (r->>'job_id')::uuid) IS DISTINCT FROM 'batch:scheduled' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: save_job did not save a new batch job as scheduled';
  END IF;
  -- [/H1a]

  -- [H1b]
  BEGIN
    UPDATE public.jobs SET status = 'in_progress' WHERE id = j_plain;
    RAISE EXCEPTION 'SMOKE_FAIL: a batch job moved to in progress without field work (H1b)';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'BATCH_JOB_IN_PROGRESS_FROM_FIELD_WORK:%' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM set_config('crx.field_work_entry', j_marker::text, true);
    UPDATE public.jobs SET status = 'in_progress' WHERE id = j_marker;
    RAISE EXCEPTION 'SMOKE_FAIL: a batch job moved to in progress on the work-pass marker alone (H1b)';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'BATCH_JOB_IN_PROGRESS_FROM_FIELD_WORK:%' THEN RAISE; END IF;
  END;
  PERFORM set_config('crx.field_work_entry', '', true);
  BEGIN
    PERFORM set_config('crx.field_load_start', j_plain::text, true);
    UPDATE public.jobs SET status = 'in_progress' WHERE id = j_plain;
    RAISE EXCEPTION 'SMOKE_FAIL: a batch job moved to in progress on the load marker alone (H1b)';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'BATCH_JOB_IN_PROGRESS_FROM_FIELD_WORK:%' THEN RAISE; END IF;
  END;
  PERFORM set_config('crx.field_load_start', '', true);
  IF (SELECT string_agg(status, ',') FROM public.jobs WHERE id IN (j_plain, j_marker)) <> 'scheduled,scheduled' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a refused move changed a job';
  END IF;
  UPDATE public.jobs SET status = 'in_progress' WHERE id = j_at;
  IF (SELECT status FROM public.jobs WHERE id = j_at) <> 'in_progress' THEN RAISE EXCEPTION 'SMOKE_FAIL: an at-completion job did not move'; END IF;
  -- [/H1b]

  -- [H1c] The three field-work transitions.
  SET LOCAL ROLE authenticated;
  r := public.confirm_field_load(v_load, veh, (SELECT full_name FROM public.profiles WHERE id = v_app), 10, 0, 0, 'ran_dry', ARRAY[j_load],
         jsonb_build_array(jsonb_build_object('product_id', prod, 'amount', 1, 'unit', 'gal', 'job_id', j_load)), 'r5-load-' || v_load);
  r := public.save_field_work_pass(j_pass, jsonb_build_object('applicator_id', v_app, 'vehicle_id', veh,
         'start_at', '2026-11-20T09:00:00-06:00', 'end_at', '2026-11-20T09:00:00-06:00', 'field_id', NULL,
         'extra_field_note', '[R5] note-only pass', 'applied_acres', 0, 'notes', NULL, 'crew_member_ids', '[]'::jsonb,
         'segments', '[]'::jsonb, 'rup_values', '[]'::jsonb), NULL, NULL, NULL, 'r5-pass-' || j_pass);
  r := public.set_field_job_done(j_done, true, 'r5-done-' || j_done);
  RESET ROLE;
  IF (SELECT string_agg(status, ',') FROM public.jobs WHERE id IN (j_load, j_pass, j_done)) <> 'in_progress,in_progress,in_progress' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a field-work transition no longer starts the batch job: %',
      (SELECT string_agg(job_number || '=' || status, ',') FROM public.jobs WHERE id IN (j_load, j_pass, j_done));
  END IF;
  -- [/H1c]

  -- [H1d] An old load link (written without its trigger, as a link from an earlier transaction would be) is not enough.
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.field_load_jobs (load_id, job_id) VALUES (v_load, j_old);
  SET LOCAL session_replication_role = origin;
  BEGIN
    UPDATE public.jobs SET status = 'in_progress' WHERE id = j_old;
    RAISE EXCEPTION 'SMOKE_FAIL: a batch job with an old load link moved to in progress without field work (H1d)';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'BATCH_JOB_IN_PROGRESS_FROM_FIELD_WORK:%' THEN RAISE; END IF;
  END;
  -- [/H1d]

  -- [H2]
  SET LOCAL ROLE authenticated;
  PERFORM public.allocate_payment(v_c, 25000, 'check', NULL, 'R5-1', NULL, 'smoke', '[]'::jsonb, v_admin, gen_random_uuid()::text);
  PERFORM public.create_prepay_check_splits(v_c, 'R5-2', '[{"label":"A","amount_cents":40000}]'::jsonb, v_admin, gen_random_uuid()::text);
  -- Record Anyway on a check payment.
  v_key := gen_random_uuid()::text;
  BEGIN
    PERFORM public.allocate_payment(v_c, 25000, 'check', NULL, 'R5-1', NULL, 'smoke', '[]'::jsonb, v_admin, v_key);
    RAISE EXCEPTION 'SMOKE_FAIL: a duplicate check saved without a warning';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
    GET STACKED DIAGNOSTICS v_text = PG_EXCEPTION_DETAIL;
    v_detail := v_text::jsonb;
  END;
  r := public.allocate_payment(v_c, 25000, 'check', NULL, 'R5-1', NULL, 'smoke', '[]'::jsonb, v_admin, v_key,
                               p_confirm_duplicate_token => v_detail->>'match_token');
  IF (r->>'success')::boolean IS NOT TRUE THEN RAISE EXCEPTION 'SMOKE_FAIL: Record Anyway did not save a payment'; END IF;
  -- Record Anyway on a Prepayment Manager check.
  v_key := gen_random_uuid()::text;
  BEGIN
    PERFORM public.create_prepay_check_splits(v_c, 'R5-2', '[{"label":"A","amount_cents":40000}]'::jsonb, v_admin, v_key);
    RAISE EXCEPTION 'SMOKE_FAIL: a duplicate prepay check saved without a warning';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
    GET STACKED DIAGNOSTICS v_text = PG_EXCEPTION_DETAIL;
    v_detail := v_text::jsonb;
  END;
  PERFORM public.create_prepay_check_splits(v_c, 'R5-2', '[{"label":"A","amount_cents":40000}]'::jsonb, v_admin, v_key,
                                            p_confirm_duplicate_token => v_detail->>'match_token');
  RESET ROLE;
  -- What a signed-in sales rep reads.
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  SELECT string_agg(description, ' | ' ORDER BY related_entity_type) INTO v_text FROM public.activity_feed
   WHERE event_type = 'duplicate_check_recorded_anyway' AND customer_id = v_c;
  -- The same rep cannot read the admin-only audit entries that keep the match.
  IF (SELECT count(*) FROM public.financial_audit_log WHERE new_values->>'duplicate_check_override' = 'true') <> 0 THEN
    RESET ROLE;
    RAISE EXCEPTION 'SMOKE_FAIL: a sales rep reads the admin-only audit entry of a Record Anyway';
  END IF;
  -- From 20270429130000 (apply review 7, Rule A) receipt and payment entries are admin and Office only: the rep reads
  -- none, and the admin's view must carry the generic text instead.
  v_hidden := public._activity_row_hidden_from_caller('duplicate_check_recorded_anyway', 'allocation_set');
  RESET ROLE;
  IF v_hidden THEN
    IF v_text IS NOT NULL THEN RAISE EXCEPTION 'SMOKE_FAIL: the feed rule hides override entries but the rep read: %', v_text; END IF;
    PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    SELECT string_agg(description, ' | ' ORDER BY related_entity_type) INTO v_text FROM public.activity_feed
     WHERE event_type = 'duplicate_check_recorded_anyway' AND customer_id = v_c;
    RESET ROLE;
  END IF;
  IF v_text IS NULL THEN RAISE EXCEPTION 'SMOKE_FAIL: the sales rep cannot read the override entries'; END IF;
  IF v_text IS DISTINCT FROM v_generic || ' | ' || v_generic THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a sales rep reads the earlier receipt in the override entry (H2): %', v_text;
  END IF;
  IF (SELECT count(*) FROM public.financial_audit_log WHERE new_values->>'duplicate_check_override' = 'true'
        AND ((operation_type = 'payment_allocated' AND new_values->>'customer_id' = v_c::text)
             OR (operation_type = 'prepay_credit_created' AND entity_id = v_c))
        AND new_values->'matched_receipts'->0->>'payment_date' IS NOT NULL) <> 2 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the admin-only audit entries lost the matched receipt';
  END IF;
  -- [/H2]

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK: release apply review 5 (batch jobs born scheduled and started only by field work, generic override feed text)';
END;
$smoke$;
