-- ============================================================================
-- ROLLED-BACK smoke: get_admin_cost_fields hands cost and margin to admins only
-- (final body from 20270424050000_job_catalog_cost_basis, which adds the job_chemicals cost basis)
-- ----------------------------------------------------------------------------
-- REQUIRES 20270424050000 (job_chemicals.catalog_cost_*). Read-only function; the fixture writes are rolled back.
-- Builds one [SMOKE] job with a planned line that has a real cost (2500 cents a gallon, saved from a 1000-cent stock
-- cost x 2.5), then:
--   A  an active admin gets, for that line, cost_per_unit_cents 2500 and catalog_cost_per_line_unit_dollars 25;
--      for the job a total_cost_cents key; for a real product (its id is read, nothing is changed) the eight cost
--      and margin keys current_cost, cost_updated_date, tier1-3_margin and tier1-3_gross_margin; for a quote and an
--      order id that do not exist, an empty object; empty or NULL ids give {} for every table;
--   B  refused with 'Permission denied: requires admin role': an active sales rep, a driver/applicator/office profile
--      and an id with no active profile, for job_chemicals and for products; anon has no EXECUTE;
--   C  an admin asking for an unknown table gets COST_FIELDS_UNKNOWN_TABLE, and for 5001 ids
--      COST_FIELDS_TOO_MANY_IDS;
--   D  the cost basis columns themselves (catalog_cost_stock_cents, catalog_cost_factor) are not readable by the
--      authenticated or anon roles, and the function is SECURITY DEFINER with search_path public, pg_temp.
-- Not provable here: the other tables (quotes, orders, invoices, purchase orders, blend tickets, commissions) with real
-- cost values: building them needs the whole quote, order and invoice pipelines, which their own chains cover.
-- Fixtures: a [SMOKE] customer and job; the planned line uses the first real active liquid product (an FK target).
-- HOW TO RUN: npm run smoke:live -- --spec get_admin_cost_fields  (ends in SMOKE_PASS_ROLLBACK).
-- ============================================================================

DO $smoke$
DECLARE
  v_suffix text := substr(md5(random()::text), 1, 8);
  v_admin uuid;
  v_rep uuid;
  v_other uuid;
  v_uid uuid;
  v_product public.products%ROWTYPE;
  v_customer uuid;
  v_job uuid;
  v_line uuid;
  v_r jsonb;
  v_n int;
  v_fails text := '';
BEGIN
  SELECT id INTO v_admin FROM public.profiles WHERE role = 'admin' AND is_active = true ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_rep FROM public.profiles WHERE role = 'sales_rep' AND is_active = true ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_other FROM public.profiles
   WHERE role IN ('driver', 'applicator', 'office') AND is_active = true ORDER BY role, created_at, id LIMIT 1;
  SELECT * INTO v_product FROM public.products
   WHERE is_active = true AND product_form = 'liquid' AND lower(inventory_unit) = 'gal' ORDER BY created_at, id LIMIT 1;
  IF v_admin IS NULL OR v_rep IS NULL OR v_other IS NULL OR v_product.id IS NULL THEN
    RAISE EXCEPTION 'SMOKE_SETUP: needs an active admin, a sales rep, a driver/applicator/office profile and an active liquid product in gallons';
  END IF;

  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  INSERT INTO public.customers (farm_name, account_number)
    VALUES ('[SMOKE] ACF farm ' || v_suffix, '[SMOKE]-ACF-' || v_suffix) RETURNING id INTO v_customer;
  UPDATE public.app_settings SET setting_value = 'true' WHERE setting_key = 'field_batch_stock_enabled';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SMOKE_SETUP: app_settings has no field_batch_stock_enabled row';
  END IF;
  INSERT INTO public.jobs (job_number, customer_id, job_date, status, total_acres, created_by)
    VALUES ('[SMOKE] ACF-' || v_suffix, v_customer, CURRENT_DATE, 'scheduled', 10, v_admin) RETURNING id INTO v_job;
  INSERT INTO public.job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit, diluent_rate,
      customer_supplied, source_vendor_id, cost_per_unit_cents, price_per_unit_cents, sort_order, warehouse,
      catalog_cost_stock_cents, catalog_cost_factor)
    VALUES (v_job, v_product.id, 10, v_product.inventory_unit, 1, v_product.inventory_unit, 15, false, NULL, 2500, 5000, 0, '',
      1000, 2.5)
    RETURNING id INTO v_line;

  -- A: an admin.
  SET LOCAL ROLE authenticated;
  v_r := public.get_admin_cost_fields('job_chemicals', ARRAY[v_line]);
  IF (v_r -> v_line::text ->> 'cost_per_unit_cents')::numeric IS DISTINCT FROM 2500
     OR (v_r -> v_line::text ->> 'catalog_cost_per_line_unit_dollars')::numeric IS DISTINCT FROM 25 THEN
    v_fails := v_fails || format(' (A) admin job_chemicals fields were %s; want cost_per_unit_cents 2500 and catalog dollars 25;', v_r);
  END IF;
  v_r := public.get_admin_cost_fields('jobs', ARRAY[v_job]);
  IF NOT ((v_r -> v_job::text) ? 'total_cost_cents') THEN
    v_fails := v_fails || format(' (A) admin jobs fields were %s; want a total_cost_cents key;', v_r);
  END IF;
  v_r := public.get_admin_cost_fields('products', ARRAY[v_product.id]);
  SELECT count(*) INTO v_n FROM jsonb_object_keys(v_r -> v_product.id::text) k
   WHERE k IN ('current_cost', 'cost_updated_date', 'tier1_margin', 'tier2_margin', 'tier3_margin',
               'tier1_gross_margin', 'tier2_gross_margin', 'tier3_gross_margin');
  IF v_n <> 8 THEN
    v_fails := v_fails || format(' (A) admin products fields had %s of the 8 cost and margin keys;', v_n);
  END IF;
  IF public.get_admin_cost_fields('quotes', ARRAY[gen_random_uuid()]) <> '{}'::jsonb
     OR public.get_admin_cost_fields('orders', ARRAY[gen_random_uuid()]) <> '{}'::jsonb
     OR public.get_admin_cost_fields('job_chemicals', ARRAY[]::uuid[]) <> '{}'::jsonb
     OR public.get_admin_cost_fields('products', NULL) <> '{}'::jsonb THEN
    v_fails := v_fails || ' (A) unknown ids or empty ids did not give {};';
  END IF;
  RESET ROLE;

  -- B: everyone who is not an admin.
  FOREACH v_uid IN ARRAY ARRAY[v_rep, v_other, gen_random_uuid()] LOOP
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_uid::text, true);
    SET LOCAL ROLE authenticated;
    BEGIN
      PERFORM public.get_admin_cost_fields('job_chemicals', ARRAY[v_line]);
      v_fails := v_fails || format(' (B) a non-admin (%s) read job line costs;', v_uid);
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM <> 'Permission denied: requires admin role' THEN v_fails := v_fails || ' (B) job_chemicals got the wrong refusal: ' || SQLERRM || ';'; END IF;
    END;
    BEGIN
      PERFORM public.get_admin_cost_fields('products', ARRAY[v_product.id]);
      v_fails := v_fails || format(' (B) a non-admin (%s) read product costs;', v_uid);
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM <> 'Permission denied: requires admin role' THEN v_fails := v_fails || ' (B) products got the wrong refusal: ' || SQLERRM || ';'; END IF;
    END;
    RESET ROLE;
  END LOOP;
  SET LOCAL ROLE anon;
  BEGIN
    PERFORM public.get_admin_cost_fields('products', ARRAY[v_product.id]);
    v_fails := v_fails || ' (B) a signed-out visitor read product costs;';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  RESET ROLE;

  -- C: bad input as an admin.
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.get_admin_cost_fields('profiles', ARRAY[v_admin]);
    v_fails := v_fails || ' (C) an unknown table was accepted;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'COST_FIELDS_UNKNOWN_TABLE%' THEN v_fails := v_fails || ' (C) unknown table got the wrong refusal: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    PERFORM public.get_admin_cost_fields('products', ARRAY(SELECT gen_random_uuid() FROM generate_series(1, 5001)));
    v_fails := v_fails || ' (C) 5001 ids were accepted;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'COST_FIELDS_TOO_MANY_IDS%' THEN v_fails := v_fails || ' (C) 5001 ids got the wrong refusal: ' || SQLERRM || ';'; END IF;
  END;
  RESET ROLE;

  -- D: the saved cost basis is not readable by browser roles; shape and grants.
  IF has_column_privilege('authenticated', 'public.job_chemicals', 'catalog_cost_stock_cents', 'SELECT')
     OR has_column_privilege('authenticated', 'public.job_chemicals', 'catalog_cost_factor', 'SELECT')
     OR has_column_privilege('anon', 'public.job_chemicals', 'catalog_cost_stock_cents', 'SELECT')
     OR has_column_privilege('anon', 'public.job_chemicals', 'catalog_cost_factor', 'SELECT') THEN
    v_fails := v_fails || ' (D) a browser role can read the job cost basis columns;';
  END IF;
  IF NOT (SELECT p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp']
            FROM pg_proc p WHERE p.oid = to_regprocedure('public.get_admin_cost_fields(text,uuid[])'))
     OR has_function_privilege('anon', to_regprocedure('public.get_admin_cost_fields(text,uuid[])'), 'EXECUTE')
     OR NOT has_function_privilege('authenticated', to_regprocedure('public.get_admin_cost_fields(text,uuid[])'), 'EXECUTE') THEN
    v_fails := v_fails || ' (D) the function is not SECURITY DEFINER with the pinned search_path, or its EXECUTE grants are wrong;';
  END IF;

  IF v_fails <> '' THEN
    RAISE EXCEPTION 'SMOKE_FAIL admin cost fields admin only:%', v_fails;
  END IF;
  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK admin cost fields: admin sees job line, job and product costs; sales rep, staff, unknown id and anon refused; bad table and 5001 ids refused';
END
$smoke$;
