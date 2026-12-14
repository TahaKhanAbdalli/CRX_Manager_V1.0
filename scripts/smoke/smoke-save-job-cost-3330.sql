-- Local Docker smoke for job-cost calculation. All fixture changes roll back.
BEGIN;

DO $smoke$
DECLARE
  v_actor uuid;
  v_customer uuid;
  v_field uuid;
  v_product uuid;
  v_other_product uuid;
  v_liquid_product uuid;
  v_job uuid;
  v_subcent_job uuid;
  v_replace_job uuid;
  v_line uuid;
  v_original_line uuid;
  v_replaced_line uuid;
  v_result jsonb;
  v_job_payload jsonb;
  v_edit_payload jsonb;
  v_create_lines jsonb;
  v_old_cost_lines jsonb;
  v_fields jsonb;
  v_lines jsonb;
  v_key text;
  v_tag text := gen_random_uuid()::text;
  v_mode text;
  v_errors text[] := '{}';
BEGIN
  IF NOT public._job_cost_units_match(NULL, '', 'dry') THEN
    RAISE EXCEPTION 'An unchanged blank unit must match the saved legacy unit';
  END IF;
  SELECT id INTO STRICT v_actor FROM public.profiles
    WHERE is_active AND role = 'admin' ORDER BY created_at LIMIT 1;
  INSERT INTO public.customers (farm_name, assigned_tier)
    VALUES ('Invented job cost farm ' || v_tag, 1) RETURNING id INTO v_customer;
  INSERT INTO public.fields (customer_id, field_name, total_acres)
    VALUES (v_customer, 'Invented job cost field', 10) RETURNING id INTO v_field;
  INSERT INTO public.products (product_name, product_form, inventory_unit)
    VALUES ('Invented job cost product ' || v_tag, 'dry', 'LB') RETURNING id INTO v_product;
  INSERT INTO public.products (product_name, product_form, inventory_unit)
    VALUES ('Invented replacement product ' || v_tag, 'dry', 'LB') RETURNING id INTO v_other_product;
  INSERT INTO public.products (product_name, product_form, inventory_unit)
    VALUES ('Invented liquid cost product ' || v_tag, 'liquid', 'Gal') RETURNING id INTO v_liquid_product;
  SET LOCAL session_replication_role = replica;
  UPDATE public.products SET current_cost = 10 WHERE id = v_product;
  UPDATE public.products SET current_cost = 2 WHERE id = v_other_product;
  UPDATE public.products SET current_cost = 80 WHERE id = v_liquid_product;
  UPDATE public.profiles SET role = 'sales_rep' WHERE id = v_actor;
  SET LOCAL session_replication_role = origin;
  PERFORM set_config('request.jwt.claim.sub', v_actor::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_actor, 'role', 'authenticated')::text, true);

  v_fields := jsonb_build_array(jsonb_build_object('field_id', v_field, 'acres_to_treat', 10, 'sort_order', 0));
  FOREACH v_mode IN ARRAY ARRAY['at_completion','batch'] LOOP
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET current_cost = 10 WHERE id = v_product;
    SET LOCAL session_replication_role = origin;
    UPDATE public.app_settings SET setting_value = (v_mode = 'batch')::text
      WHERE setting_key = 'field_batch_stock_enabled';
    v_job_payload := jsonb_build_object(
      'customer_id', v_customer, 'job_date', current_date::text, 'chemicals_source_aware', true);
    v_lines := jsonb_build_array(jsonb_build_object('product_id', v_product, 'quantity', 1600, 'unit', 'ounce',
      'rate_per_acre', 160, 'rate_unit', 'ounce/ac', 'price_per_unit_cents', 100, 'cost_per_unit_cents', 0,
      'sort_order', 0, 'source_vendor_id', null, 'customer_supplied', false));
    v_create_lines := v_lines;
    v_key := 'job-cost-3330:' || v_tag || ':' || v_mode;
    SET LOCAL ROLE authenticated;
    v_result := public.save_job(NULL, v_job_payload, v_fields, v_lines, v_actor, v_key);
    RESET ROLE;
    v_job := (v_result->>'job_id')::uuid;
    IF (SELECT total_cost_cents FROM public.jobs WHERE id = v_job) IS DISTINCT FROM 100000::bigint THEN
      v_errors := v_errors || format('%s: 1,600 oz cost %s cents, expected 100000', v_mode,
        (SELECT total_cost_cents FROM public.jobs WHERE id = v_job));
    END IF;
    IF (SELECT total_price_cents FROM public.jobs WHERE id = v_job) IS DISTINCT FROM 160000::bigint THEN
      RAISE EXCEPTION '%: the customer price changed', v_mode;
    END IF;
    v_lines := jsonb_set(jsonb_set(v_lines, '{0,unit}', '"mg"'), '{0,rate_unit}', '"mg/ac"');
    BEGIN
      SET LOCAL ROLE authenticated;
      PERFORM public.save_job(NULL, v_job_payload, v_fields, v_lines, v_actor, v_key || ':unsupported');
      RESET ROLE;
      v_errors := v_errors || format('%s: unsupported mg to lb cost was accepted', v_mode);
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM NOT LIKE 'CHEM_COST_UNIT_UNCONVERTIBLE:%' THEN RAISE; END IF;
    END;
    IF EXISTS (SELECT 1 FROM public.idempotency_keys WHERE idempotency_key = v_key || ':unsupported') THEN
      v_errors := v_errors || format('%s: unsupported save wrote a receipt', v_mode);
    END IF;

    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET current_cost = 0.01, tier1_price = 0 WHERE id = v_product;
    SET LOCAL session_replication_role = origin;
    v_lines := jsonb_build_array(v_create_lines->0 || '{"price_per_unit_cents":0}');
    SET LOCAL ROLE authenticated;
    v_subcent_job := (public.save_job(NULL, v_job_payload, v_fields, v_lines, v_actor, v_key || ':subcent')->>'job_id')::uuid;
    BEGIN
      PERFORM public.save_job(NULL, v_job_payload, v_fields,
        jsonb_set(v_lines, '{0,rate_unit}', '""'), v_actor, v_key || ':subcent-no-rate-unit');
      RAISE EXCEPTION 'A positive sub-cent rate with a blank rate unit was accepted';
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM NOT LIKE 'CHEM_UNIT_UNSPECIFIED:%' THEN RAISE; END IF;
    END;
    RESET ROLE;
    IF (SELECT total_cost_cents FROM public.jobs WHERE id = v_subcent_job) IS DISTINCT FROM 100::bigint THEN
      RAISE EXCEPTION '%: a positive basis lost its cost because the displayed rate rounds to zero', v_mode;
    END IF;
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET current_cost = 10 WHERE id = v_product;
    SET LOCAL session_replication_role = origin;

    -- The old receipt hashed supplier-normalized line JSON with a whole-cent rate baked in.
    -- One field and one line make the order canonical without sorting the arrays.
    v_old_cost_lines := public._cost_step2_job_chemicals(NULL, v_create_lines, v_mode);
    INSERT INTO public.idempotency_keys
      (idempotency_key, operation, result, expires_at, request_actor_id, request_fingerprint)
    SELECT v_key || ':legacy-rep', operation, result, expires_at, request_actor_id,
      encode(extensions.digest(convert_to(jsonb_build_object(
        'actor_id', v_actor, 'performed_by', v_actor, 'job_id', NULL::uuid,
        'job_payload', v_job_payload, 'fields', v_fields, 'chemicals', v_old_cost_lines
      )::text, 'UTF8'), 'sha256'), 'hex')
    FROM public.idempotency_keys WHERE idempotency_key = v_key;
    SET LOCAL ROLE authenticated;
    IF public.save_job(NULL, v_job_payload, v_fields, v_create_lines, v_actor, v_key || ':legacy-rep')
       IS DISTINCT FROM (v_result || '{"replayed":true}'::jsonb) THEN
      RAISE EXCEPTION '%: pre-migration rep receipt did not replay', v_mode;
    END IF;
    BEGIN
      PERFORM catalog_cost_stock_cents FROM public.job_chemicals WHERE job_id = v_job;
      RAISE EXCEPTION 'The job cost basis was readable through the ordinary authenticated role';
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;
    RESET ROLE;

    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET current_cost = 20 WHERE id = v_product;
    SET LOCAL session_replication_role = origin;
    SET LOCAL ROLE authenticated;
    IF public.save_job(NULL, v_job_payload, v_fields, v_create_lines, v_actor, v_key)
       IS DISTINCT FROM (v_result || '{"replayed":true}'::jsonb) THEN
      RAISE EXCEPTION '%: retry did not return the original receipt', v_mode;
    END IF;
    BEGIN
      PERFORM public.save_job(NULL, v_job_payload || '{"notes":"different request"}', v_fields, v_create_lines, v_actor, v_key);
      RAISE EXCEPTION '%: changed intent was accepted', v_mode;
    EXCEPTION WHEN invalid_parameter_value THEN
      IF SQLERRM NOT LIKE 'IDEMPOTENCY_INTENT_MISMATCH%' THEN RAISE; END IF;
    END;
    RESET ROLE;

    SELECT id INTO STRICT v_line FROM public.job_chemicals WHERE job_id = v_job;
    v_lines := jsonb_build_array(v_create_lines->0 || jsonb_build_object('id', v_line, 'quantity', 3200, 'rate_per_acre', 320));
    v_edit_payload := v_job_payload || jsonb_build_object('expected_version', public._job_edit_version(v_job));
    SET LOCAL ROLE authenticated;
    PERFORM public.save_job(v_job, v_edit_payload, v_fields, v_lines, v_actor, v_key || ':edit');
    RESET ROLE;
    IF (SELECT total_cost_cents FROM public.jobs WHERE id = v_job) IS DISTINCT FROM 200000::bigint THEN
      RAISE EXCEPTION '%: quantity edit lost the original stock cost basis', v_mode;
    END IF;
    SELECT id INTO STRICT v_line FROM public.job_chemicals WHERE job_id = v_job;
    v_edit_payload := v_job_payload || jsonb_build_object('expected_version', public._job_edit_version(v_job));
    v_lines := jsonb_build_array(
      v_create_lines->0 || jsonb_build_object('id', v_line),
      v_create_lines->0 || jsonb_build_object('id', v_line, 'sort_order', 1));
    IF v_mode = 'batch' THEN
      SET LOCAL ROLE authenticated;
      PERFORM public.save_job(v_job, v_edit_payload, v_fields, v_lines, v_actor, v_key || ':duplicate-id');
      BEGIN
        PERFORM public.save_job(v_job, v_edit_payload, v_fields, jsonb_build_array(v_lines->1, v_lines->0),
          v_actor, v_key || ':duplicate-id');
        RAISE EXCEPTION 'Reordering repeated batch IDs replayed the earlier save';
      EXCEPTION WHEN invalid_parameter_value THEN
        IF SQLERRM NOT LIKE 'IDEMPOTENCY_INTENT_MISMATCH%' THEN RAISE; END IF;
      END;
      RESET ROLE;
      IF (SELECT count(*) FROM public.job_chemicals WHERE job_id = v_job) <> 2
         OR NOT EXISTS (SELECT 1 FROM public.job_chemicals WHERE id = v_line AND sort_order = 0) THEN
        RAISE EXCEPTION 'Batch save did not keep the first eligible line ID and assign a new one';
      END IF;
    ELSE
      BEGIN
        SET LOCAL ROLE authenticated;
        PERFORM public.save_job(v_job, v_edit_payload, v_fields, v_lines, v_actor, v_key || ':duplicate-id');
        RAISE EXCEPTION 'An ordinary request accepted a repeated line ID';
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM NOT LIKE 'CHEM_COST_DUPLICATE_LINE_ID:%' THEN RAISE; END IF;
      END;
      RESET ROLE;
      IF EXISTS (SELECT 1 FROM public.idempotency_keys WHERE idempotency_key = v_key || ':duplicate-id') THEN
        RAISE EXCEPTION 'An ordinary request with a repeated line ID wrote a receipt';
      END IF;
    END IF;
    UPDATE public.job_chemicals SET cost_per_unit_cents = 64 WHERE job_id = v_job;
    IF EXISTS (SELECT 1 FROM public.job_chemicals WHERE job_id = v_job
      AND (catalog_cost_stock_cents IS NOT NULL OR catalog_cost_factor IS NOT NULL)) THEN
      RAISE EXCEPTION '%: an in-place cost override left the old basis', v_mode;
    END IF;

    IF v_mode = 'at_completion' THEN
      SET LOCAL session_replication_role = replica;
      UPDATE public.products SET current_cost = 10 WHERE id = v_product;
      SET LOCAL session_replication_role = origin;
      v_lines := jsonb_build_array(
        v_create_lines->0 || '{"unit":"dry oz","rate_unit":"dry oz/ac"}',
        v_create_lines->0 || jsonb_build_object('product_id', v_other_product, 'sort_order', 1));
      SET LOCAL ROLE authenticated;
      v_replace_job := (public.save_job(NULL, v_job_payload, v_fields, v_lines, v_actor, v_key || ':before-replace')->>'job_id')::uuid;
      RESET ROLE;
      SELECT id INTO STRICT v_original_line FROM public.job_chemicals WHERE job_id = v_replace_job AND sort_order = 0;
      SELECT id INTO STRICT v_replaced_line FROM public.job_chemicals WHERE job_id = v_replace_job AND sort_order = 1;
      SET LOCAL session_replication_role = replica;
      UPDATE public.products SET current_cost = 20 WHERE id = v_product;
      SET LOCAL session_replication_role = origin;
      v_lines := jsonb_build_array(
        (v_lines->0) || jsonb_build_object('id', v_original_line),
        v_create_lines->0 || jsonb_build_object('id', v_replaced_line, 'unit', 'oz', 'rate_unit', 'oz/ac', 'sort_order', 1),
        (v_lines->0) || jsonb_build_object('id', NULL, 'sort_order', 2));
      v_edit_payload := v_job_payload || jsonb_build_object('expected_version', public._job_edit_version(v_replace_job));
      SET LOCAL ROLE authenticated;
      PERFORM public.save_job(v_replace_job, v_edit_payload, v_fields, v_lines, v_actor, v_key || ':replace');
      RESET ROLE;
      IF (SELECT array_agg(catalog_cost_stock_cents ORDER BY sort_order) FROM public.job_chemicals WHERE job_id = v_replace_job)
         IS DISTINCT FROM ARRAY[1000,2000,2000]::bigint[] THEN
        RAISE EXCEPTION 'A replacement or new line borrowed the neighboring line''s historical cost';
      END IF;
    END IF;

    SET LOCAL session_replication_role = replica;
    UPDATE public.profiles SET role = 'admin' WHERE id = v_actor;
    UPDATE public.products SET current_cost = 10 WHERE id = v_product;
    SET LOCAL session_replication_role = origin;
    v_lines := jsonb_build_array(v_create_lines->0 ||
      '{"cost_per_unit_cents":500,"cost_from_catalog":true,"unit":"lb","rate_unit":"lb/ac"}');
    SET LOCAL ROLE authenticated;
    v_result := public.save_job(NULL, v_job_payload, v_fields, v_lines, v_actor, v_key || ':admin-same-unit');
    RESET ROLE;
    IF (SELECT total_cost_cents FROM public.jobs WHERE id = (v_result->>'job_id')::uuid) IS DISTINCT FROM 1600000::bigint THEN
      RAISE EXCEPTION '%: matching-unit auto-fill kept a stale cost', v_mode;
    END IF;
    v_lines := jsonb_build_array(v_create_lines->0 ||
      '{"cost_per_unit_cents":63,"cost_from_catalog":true,"unit":"dry oz","rate_unit":"dry oz/ac"}');
    SET LOCAL ROLE authenticated;
    v_result := public.save_job(NULL, v_job_payload, v_fields, v_lines, v_actor, v_key || ':admin-auto');
    RESET ROLE;
    v_job := (v_result->>'job_id')::uuid;
    IF (SELECT total_cost_cents FROM public.jobs WHERE id = v_job) IS DISTINCT FROM 100000::bigint THEN
      RAISE EXCEPTION '%: admin auto-fill rounded too early', v_mode;
    END IF;

    SELECT id INTO STRICT v_line FROM public.job_chemicals WHERE job_id = v_job;
    INSERT INTO public.idempotency_keys
      (idempotency_key, operation, result, expires_at, request_actor_id, request_fingerprint)
    SELECT v_key || ':legacy-admin', operation, result, expires_at, request_actor_id,
      substr(request_fingerprint, length('job-cost-v2:') + 1)
    FROM public.idempotency_keys WHERE idempotency_key = v_key || ':admin-auto';
    SET LOCAL ROLE authenticated;
    IF public.save_job(NULL, v_job_payload, v_fields, v_lines, v_actor, v_key || ':legacy-admin')
       IS DISTINCT FROM (v_result || '{"replayed":true}'::jsonb) THEN
      RAISE EXCEPTION '%: pre-migration admin receipt did not replay', v_mode;
    END IF;
    IF (public.get_admin_cost_fields('job_chemicals', ARRAY[v_line])->v_line::text
        ->>'catalog_cost_per_line_unit_dollars')::numeric IS DISTINCT FROM 0.625::numeric THEN
      RAISE EXCEPTION '%: admin lookup lost the exact decimal rate', v_mode;
    END IF;
    RESET ROLE;
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET current_cost = 20 WHERE id = v_product;
    SET LOCAL session_replication_role = origin;
    v_lines := jsonb_build_array(v_create_lines->0 || jsonb_build_object(
      'id', v_line, 'cost_per_unit_cents', 63, 'cost_from_catalog', true, 'unit', 'oz', 'rate_unit', 'oz/ac'));
    v_edit_payload := v_job_payload || jsonb_build_object('expected_version', public._job_edit_version(v_job));
    SET LOCAL ROLE authenticated;
    PERFORM public.save_job(v_job, v_edit_payload, v_fields, v_lines, v_actor, v_key || ':unit-alias');
    RESET ROLE;
    IF (SELECT total_cost_cents FROM public.jobs WHERE id = v_job) IS DISTINCT FROM 100000::bigint
       OR (SELECT catalog_cost_stock_cents FROM public.job_chemicals WHERE job_id = v_job) IS DISTINCT FROM 1000::bigint THEN
      RAISE EXCEPTION '%: automatic recosting of the same line discarded the exact basis', v_mode;
    END IF;
    UPDATE public.job_chemicals SET unit = 'dry oz' WHERE job_id = v_job;
    IF (SELECT catalog_cost_stock_cents FROM public.job_chemicals WHERE job_id = v_job) IS DISTINCT FROM 1000::bigint THEN
      RAISE EXCEPTION '%: an in-place dry ounce alias edit discarded the saved basis', v_mode;
    END IF;
    IF v_mode = 'at_completion' THEN
      UPDATE public.job_chemicals SET customer_supplied = true WHERE job_id = v_job;
      UPDATE public.job_chemicals SET customer_supplied = false WHERE job_id = v_job;
      IF (SELECT catalog_cost_stock_cents FROM public.job_chemicals WHERE job_id = v_job) IS DISTINCT FROM 1000::bigint THEN
        RAISE EXCEPTION 'An ordinary in-place customer toggle discarded the saved basis';
      END IF;
    END IF;
    SELECT id INTO STRICT v_line FROM public.job_chemicals WHERE job_id = v_job;
    v_lines := jsonb_build_array(v_create_lines->0 || jsonb_build_object(
      'id', v_line, 'cost_per_unit_cents', 63, 'cost_manually_entered', true));
    v_edit_payload := v_job_payload || jsonb_build_object('expected_version', public._job_edit_version(v_job));
    SET LOCAL ROLE authenticated;
    PERFORM public.save_job(v_job, v_edit_payload, v_fields, v_lines, v_actor, v_key || ':admin-override');
    RESET ROLE;
    IF (SELECT total_cost_cents FROM public.jobs WHERE id = v_job) IS DISTINCT FROM 100800::bigint THEN
      RAISE EXCEPTION '%: explicit admin override equal to the displayed rate was ignored', v_mode;
    END IF;
    IF v_mode = 'at_completion' THEN
      SET LOCAL session_replication_role = replica;
      UPDATE public.products SET current_cost = 10 WHERE id = v_product;
      SET LOCAL session_replication_role = origin;
      v_lines := jsonb_build_array(
        v_create_lines->0 || '{"cost_per_unit_cents":63,"cost_from_catalog":true}',
        v_create_lines->0 || '{"cost_per_unit_cents":63,"cost_from_catalog":true,"sort_order":1}');
      SET LOCAL ROLE authenticated;
      v_result := public.save_job(NULL, v_job_payload, v_fields, v_lines, v_actor, v_key || ':matching-duplicates');
      RESET ROLE;
      v_job := (v_result->>'job_id')::uuid;
      v_lines := jsonb_build_array((v_lines->0) - 'cost_from_catalog', (v_lines->1) - 'cost_from_catalog');
      v_edit_payload := v_job_payload || jsonb_build_object('expected_version', public._job_edit_version(v_job));
      SET LOCAL ROLE authenticated;
      PERFORM public.save_job(v_job, v_edit_payload, v_fields, v_lines, v_actor, v_key || ':legacy-matching-duplicates');
      RESET ROLE;
      IF (SELECT total_cost_cents FROM public.jobs WHERE id = v_job) IS DISTINCT FROM 200000::bigint THEN
        RAISE EXCEPTION 'An older editor discarded the agreed exact rate on duplicate lines';
      END IF;

      v_lines := jsonb_build_array(
        v_create_lines->0 || '{"cost_per_unit_cents":63,"cost_from_catalog":true}',
        v_create_lines->0 || '{"cost_per_unit_cents":63,"cost_manually_entered":true,"sort_order":1}');
      SET LOCAL ROLE authenticated;
      v_result := public.save_job(NULL, v_job_payload, v_fields, v_lines, v_actor, v_key || ':duplicate-lines');
      RESET ROLE;
      v_job := (v_result->>'job_id')::uuid;
      SELECT id INTO STRICT v_line FROM public.job_chemicals WHERE job_id = v_job AND sort_order = 1;
      v_lines := jsonb_build_array(v_create_lines->0 || jsonb_build_object('id', v_line, 'cost_per_unit_cents', 63));
      v_edit_payload := v_job_payload || jsonb_build_object('expected_version', public._job_edit_version(v_job));
      SET LOCAL ROLE authenticated;
      PERFORM public.save_job(v_job, v_edit_payload, v_fields, v_lines, v_actor, v_key || ':delete-catalog-line');
      RESET ROLE;
      IF (SELECT total_cost_cents FROM public.jobs WHERE id = v_job) IS DISTINCT FROM 100800::bigint THEN
        RAISE EXCEPTION 'Deleting the catalog line changed the surviving manual line cost';
      END IF;
      SELECT id INTO STRICT v_line FROM public.job_chemicals WHERE job_id = v_job;
      v_lines := jsonb_build_array(v_lines->0 || jsonb_build_object('id', v_line, 'customer_supplied', true));
      v_edit_payload := v_job_payload || jsonb_build_object('expected_version', public._job_edit_version(v_job));
      SET LOCAL ROLE authenticated;
      PERFORM public.save_job(v_job, v_edit_payload, v_fields, v_lines, v_actor, v_key || ':ordinary-customer');
      RESET ROLE;
      IF (SELECT total_cost_cents FROM public.jobs WHERE id = v_job) IS DISTINCT FROM 0::bigint
         OR (SELECT cost_per_unit_cents FROM public.job_chemicals WHERE job_id = v_job) IS DISTINCT FROM 63::bigint THEN
        RAISE EXCEPTION 'An ordinary Customer-supplied line should contribute zero and retain its entered rate';
      END IF;
    END IF;
    SET LOCAL session_replication_role = replica;
    UPDATE public.profiles SET role = 'sales_rep' WHERE id = v_actor;
    UPDATE public.products SET current_cost = 10, inventory_unit = 'grams' WHERE id = v_product;
    SET LOCAL session_replication_role = origin;
    v_lines := jsonb_build_array(v_create_lines->0 || '{"unit":"g","rate_unit":"g/ac"}');
    SET LOCAL ROLE authenticated;
    v_result := public.save_job(NULL, v_job_payload, v_fields, v_lines, v_actor, v_key || ':metric-alias');
    RESET ROLE;
    IF (SELECT total_cost_cents FROM public.jobs WHERE id = (v_result->>'job_id')::uuid) IS DISTINCT FROM 1600000::bigint THEN
      RAISE EXCEPTION '%: equivalent metric units failed to use the catalog rate', v_mode;
    END IF;
    v_lines := jsonb_build_array(v_create_lines->0 ||
      jsonb_build_object('product_id', v_liquid_product, 'unit', 'fl. oz', 'rate_unit', 'fl. oz/ac'));
    SET LOCAL ROLE authenticated;
    v_result := public.save_job(NULL, v_job_payload, v_fields, v_lines, v_actor, v_key || ':dotted-ounce');
    RESET ROLE;
    IF (SELECT total_cost_cents FROM public.jobs WHERE id = (v_result->>'job_id')::uuid) IS DISTINCT FROM 100000::bigint THEN
      RAISE EXCEPTION '%: dotted fluid ounces failed to use the catalog rate', v_mode;
    END IF;
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET inventory_unit = 'LB' WHERE id = v_product;
    SET LOCAL session_replication_role = origin;
  END LOOP;

  IF cardinality(v_errors) > 0 THEN RAISE EXCEPTION 'JOB_COST_REGRESSION: %', array_to_string(v_errors, ' / '); END IF;
  SET LOCAL session_replication_role = replica;
  UPDATE public.profiles SET role = 'admin' WHERE id = v_actor;
  SET LOCAL session_replication_role = origin;
END;
$smoke$;

DO $supplier$
DECLARE
  v_actor uuid;
  v_customer uuid;
  v_field uuid;
  v_product uuid;
  v_vendor uuid := 'c0ca1000-0000-4000-8000-000000000001';
  v_job uuid;
  v_id uuid;
  v_job_payload jsonb;
  v_edit jsonb;
  v_fields jsonb;
  v_line jsonb;
  v_lines jsonb;
  v_move jsonb;
  v_result jsonb;
  v_test text;
  v_key text;
  v_tag text := gen_random_uuid()::text;
  v_before bigint;
  v_expected bigint;
BEGIN
  SELECT id INTO STRICT v_actor FROM public.profiles WHERE is_active AND role = 'admin' ORDER BY created_at LIMIT 1;
  INSERT INTO public.customers (farm_name, assigned_tier)
    VALUES ('Invented supplier proof ' || v_tag, 1) RETURNING id INTO v_customer;
  INSERT INTO public.fields (customer_id, field_name, total_acres)
    VALUES (v_customer, 'Invented supplier proof field', 10) RETURNING id INTO v_field;
  INSERT INTO public.products (product_name, product_form, inventory_unit, unit_size)
    VALUES ('Invented supplier proof product ' || v_tag, 'liquid', 'Gal', 'gal') RETURNING id INTO v_product;
  UPDATE public.app_settings SET setting_value = 'true' WHERE setting_key = 'field_batch_stock_enabled';
  PERFORM set_config('request.jwt.claim.sub', v_actor::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_actor, 'role', 'authenticated')::text, true);
  v_job_payload := jsonb_build_object('customer_id', v_customer, 'job_date', current_date::text, 'chemicals_source_aware', true);
  v_fields := jsonb_build_array(jsonb_build_object('field_id', v_field, 'acres_to_treat', 10, 'sort_order', 0));
  v_line := jsonb_build_object('product_id', v_product, 'quantity', 1600, 'unit', 'fl oz', 'rate_unit', 'fl oz/ac',
    'rate_per_acre', 160, 'price_per_unit_cents', 400, 'cost_per_unit_cents', 63, 'customer_supplied', false);
  FOREACH v_test IN ARRAY ARRAY['agree','conflict','absent','whole-cent'] LOOP
    v_key := '3330-supplier:' || v_tag || ':' || v_test;
    SET LOCAL session_replication_role = replica;
    UPDATE public.profiles SET role = 'admin' WHERE id = v_actor;
    UPDATE public.products SET current_cost = 80 WHERE id = v_product;
    SET LOCAL session_replication_role = origin;
    v_lines := jsonb_build_array(v_line || '{"source_vendor_id":null,"sort_order":0,"cost_manually_entered":true}');
    IF v_test <> 'absent' THEN
      v_lines := v_lines || jsonb_build_array(
        v_line || jsonb_build_object('source_vendor_id', v_vendor, 'sort_order', 1, 'cost_from_catalog', v_test <> 'whole-cent'),
        v_line || jsonb_build_object('source_vendor_id', v_vendor, 'sort_order', 2, 'cost_from_catalog', v_test = 'agree'));
    END IF;
    SET LOCAL ROLE authenticated;
    v_job := (public.save_job(NULL, v_job_payload, v_fields, v_lines, v_actor, v_key || ':create')->>'job_id')::uuid;
    RESET ROLE;
    SELECT total_cost_cents INTO v_before FROM public.jobs WHERE id = v_job;
    SELECT id INTO STRICT v_id FROM public.job_chemicals WHERE job_id = v_job AND sort_order = 0;
    SELECT jsonb_agg(v_line || jsonb_build_object('id', jc.id, 'source_vendor_id', v_vendor, 'sort_order', jc.sort_order)
      ORDER BY jc.sort_order) INTO v_move FROM public.job_chemicals jc WHERE jc.job_id = v_job;
    v_edit := v_job_payload || jsonb_build_object('expected_version', public._job_edit_version(v_job));
    SET LOCAL session_replication_role = replica;
    UPDATE public.profiles SET role = 'sales_rep' WHERE id = v_actor;
    UPDATE public.products SET current_cost = 160 WHERE id = v_product;
    SET LOCAL session_replication_role = origin;
    IF v_test = 'conflict' THEN
      BEGIN
        SET LOCAL ROLE authenticated;
        PERFORM public.save_job(v_job, v_edit, v_fields, jsonb_set(v_move, '{0,cost_manually_entered}', 'true'), v_actor, v_key);
        RAISE EXCEPTION 'Rep could override conflicting 62.5 and 63 cent rates';
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM NOT LIKE 'CHEM_COST_SUPPLIER_CONFLICT:%' THEN RAISE; END IF;
      END;
      RESET ROLE;
      IF (SELECT total_cost_cents FROM public.jobs WHERE id = v_job) IS DISTINCT FROM v_before
         OR (SELECT source_vendor_id FROM public.job_chemicals WHERE id = v_id) IS NOT NULL
         OR EXISTS (SELECT 1 FROM public.idempotency_keys WHERE idempotency_key = v_key) THEN
        RAISE EXCEPTION 'A refused supplier change wrote a job or receipt';
      END IF;
      SET LOCAL session_replication_role = replica;
      UPDATE public.profiles SET role = 'admin' WHERE id = v_actor;
      SET LOCAL session_replication_role = origin;
      BEGIN
        SET LOCAL ROLE authenticated;
        PERFORM public.save_job(v_job, v_edit, v_fields, jsonb_set(v_move, '{0,cost_from_catalog}', 'true'), v_actor, v_key);
        RAISE EXCEPTION 'Admin auto-fill silently chose between conflicting saved rates';
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM NOT LIKE 'CHEM_COST_SUPPLIER_CONFLICT:%' THEN RAISE; END IF;
      END;
      RESET ROLE;
      BEGIN
        SET LOCAL ROLE authenticated;
        PERFORM public.save_job(v_job, v_edit, v_fields, v_move || jsonb_build_array(
          v_line || jsonb_build_object('id', NULL, 'source_vendor_id', v_vendor, 'sort_order', 3)),
          v_actor, v_key || ':import');
        RAISE EXCEPTION 'An admin import silently chose between conflicting saved rates';
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM NOT LIKE 'CHEM_COST_SUPPLIER_CONFLICT:%' THEN RAISE; END IF;
      END;
      RESET ROLE;
      v_move := jsonb_set(jsonb_set(v_move, '{0,cost_per_unit_cents}', '75'), '{0,cost_manually_entered}', 'true');
    END IF;
    SET LOCAL ROLE authenticated;
    v_result := public.save_job(v_job, v_edit, v_fields, v_move, v_actor, v_key);
    RESET ROLE;
    v_expected := CASE v_test WHEN 'agree' THEN 300000 WHEN 'absent' THEN 200000
      WHEN 'whole-cent' THEN 302400 ELSE 320800 END;
    IF (SELECT total_cost_cents FROM public.jobs WHERE id = v_job) IS DISTINCT FROM v_expected THEN
      RAISE EXCEPTION 'Supplier case % expected % cents, saved %', v_test, v_expected,
        (SELECT total_cost_cents FROM public.jobs WHERE id = v_job);
    END IF;
    IF v_test = 'agree' THEN
      UPDATE public.job_chemicals SET cost_per_unit_cents = 65 WHERE job_id = v_job AND sort_order = 2;
      SET LOCAL ROLE authenticated;
      IF public.save_job(v_job, v_edit, v_fields, v_move, v_actor, v_key)
        IS DISTINCT FROM (v_result || '{"replayed":true}'::jsonb) THEN
        RAISE EXCEPTION 'The committed supplier change did not replay after saved rates disagreed';
      END IF;
      RESET ROLE;
    ELSIF v_test = 'absent' THEN
      SET LOCAL session_replication_role = replica;
      UPDATE public.jobs SET status = 'completed' WHERE id = v_job;
      UPDATE public.products SET current_cost = 200 WHERE id = v_product;
      SET LOCAL session_replication_role = origin;
      SELECT id INTO STRICT v_id FROM public.job_chemicals WHERE job_id = v_job;
      v_move := jsonb_set(v_move, '{0,id}', to_jsonb(v_id));
      v_edit := v_job_payload || jsonb_build_object('expected_version', public._job_edit_version(v_job),
        'status', 'completed', 'notes', 'Invented completed note');
      SET LOCAL ROLE authenticated;
      PERFORM public.save_job(v_job, v_edit, v_fields, v_move, v_actor, v_key || ':completed-note');
      RESET ROLE;
      IF (SELECT total_cost_cents FROM public.jobs WHERE id = v_job) IS DISTINCT FROM v_expected THEN
        RAISE EXCEPTION 'A completed notes edit changed the booked cost';
      END IF;
    END IF;
  END LOOP;
END;
$supplier$;

ROLLBACK;
SELECT 'SMOKE_PASS_ROLLBACK';
