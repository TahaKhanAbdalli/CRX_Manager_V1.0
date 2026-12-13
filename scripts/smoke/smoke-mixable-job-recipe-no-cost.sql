-- ============================================================================
-- ROLLED-BACK smoke: get_mixable_job_recipe shows the tank recipe to mixers and never a cost or price
-- (20270417200000_mixable_job_recipe, re-created with saved_at by 20270422230000_job_lines_saved_at)
-- ----------------------------------------------------------------------------
-- REQUIRES 20270422230000 (the saved_at column). Read-only function; the fixture writes are rolled back.
-- Builds one open batch job (scheduled, no invoice) on a [SMOKE] customer with a planned line that carries a real
-- cost and price, a blank warehouse and a saved_at stamp, then:
--   A  an active admin, an active sales rep with Jobs shown and (if one exists) an active applicator who is NOT on
--      the job each read the recipe: one row, the product, its rate, the warehouse shown as 'Main Warehouse' when the
--      line's is blank, no source label (CRX stock), customer_supplied false and a non-NULL saved_at equal to the
--      line's own;
--   B  the returned columns are exactly the 14 safe ones: none names a cost, price, margin, note, memo, commission,
--      credit, cents or share, so the line's stored cost and price never leave the database through this reader;
--   C  refused with INSUFFICIENT_ROLE: a driver or office profile and a sales rep with Jobs hidden (only if they
--      exist) and an id with no active profile; AUTH_REQUIRED with no user; anon has no EXECUTE;
--   D  JOB_NOT_MIXABLE, even for an admin: a cancelled batch job, a deleted batch job, an unknown job id;
--   E  SECURITY DEFINER, search_path public, pg_temp, EXECUTE for authenticated and not anon.
-- Not provable here (needs the disposable replay, prove-mixable-job-recipe-real-schema.mjs): a Customer-supplied or
-- supplier-sourced line (needs a vendor the live data may not have), an at-completion (non-batch) job and an invoiced
-- job, and confirm_field_load drawing from the recipe. The batch path is switched on only inside this rolled-back
-- transaction (app_settings.field_batch_stock_enabled), so no live job changes.
-- Fixtures: [SMOKE] customer and job; the planned line uses the first real active liquid product (an FK target).
-- HOW TO RUN: npm run smoke:live -- --spec get_mixable_job_recipe  (ends in SMOKE_PASS_ROLLBACK).
-- ============================================================================

DO $smoke$
DECLARE
  v_suffix text := substr(md5(random()::text), 1, 8);
  v_admin uuid;
  v_rep uuid;
  v_rep_hidden uuid;
  v_applicator uuid;
  v_other uuid;
  v_uid uuid;
  v_label text;
  v_product public.products%ROWTYPE;
  v_customer uuid;
  v_job uuid;
  v_dead_job uuid;
  v_gone_job uuid;
  v_line uuid;
  v_saved timestamptz;
  v_rows int;
  v_name text;
  v_warehouse text;
  v_source text;
  v_supplied boolean;
  v_stamp timestamptz;
  v_keys text;
  v_bad_keys int;
  v_fails text := '';
BEGIN
  SELECT id INTO v_admin FROM public.profiles WHERE role = 'admin' AND is_active = true ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_rep FROM public.profiles
   WHERE role = 'sales_rep' AND is_active = true AND NOT ('jobs' = ANY (COALESCE(denied_pages, ARRAY[]::text[])))
   ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_rep_hidden FROM public.profiles
   WHERE role = 'sales_rep' AND is_active = true AND 'jobs' = ANY (COALESCE(denied_pages, ARRAY[]::text[]))
   ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_applicator FROM public.profiles WHERE role = 'applicator' AND is_active = true ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_other FROM public.profiles WHERE role IN ('driver', 'office') AND is_active = true ORDER BY role, created_at, id LIMIT 1;
  SELECT * INTO v_product FROM public.products
   WHERE is_active = true AND product_form = 'liquid' AND lower(inventory_unit) = 'gal' ORDER BY created_at, id LIMIT 1;
  IF v_admin IS NULL OR v_rep IS NULL OR v_other IS NULL OR v_product.id IS NULL THEN
    RAISE EXCEPTION 'SMOKE_SETUP: needs an active admin, a sales rep with Jobs shown, a driver or office profile and an active liquid product in gallons';
  END IF;

  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  INSERT INTO public.customers (farm_name, account_number)
    VALUES ('[SMOKE] MJR farm ' || v_suffix, '[SMOKE]-MJR-' || v_suffix) RETURNING id INTO v_customer;
  -- Batch path on for this transaction only (a new job takes its stock path from this setting when it is inserted).
  UPDATE public.app_settings SET setting_value = 'true' WHERE setting_key = 'field_batch_stock_enabled';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SMOKE_SETUP: app_settings has no field_batch_stock_enabled row';
  END IF;
  INSERT INTO public.jobs (job_number, customer_id, job_date, status, total_acres, created_by)
    VALUES ('[SMOKE] MJR-' || v_suffix, v_customer, CURRENT_DATE, 'scheduled', 10, v_admin) RETURNING id INTO v_job;
  INSERT INTO public.jobs (job_number, customer_id, job_date, status, total_acres, created_by)
    VALUES ('[SMOKE] MJR-X-' || v_suffix, v_customer, CURRENT_DATE, 'scheduled', 10, v_admin) RETURNING id INTO v_dead_job;
  INSERT INTO public.jobs (job_number, customer_id, job_date, status, total_acres, created_by)
    VALUES ('[SMOKE] MJR-D-' || v_suffix, v_customer, CURRENT_DATE, 'scheduled', 10, v_admin) RETURNING id INTO v_gone_job;
  IF (SELECT count(*) FROM public.jobs WHERE id IN (v_job, v_dead_job, v_gone_job) AND stock_path = 'batch') <> 3 THEN
    RAISE EXCEPTION 'SMOKE_SETUP: the fixture jobs did not take the batch stock path';
  END IF;
  -- A planned line with a real cost and price; blank warehouse (shown as Main Warehouse).
  INSERT INTO public.job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit, diluent_rate,
      customer_supplied, source_vendor_id, cost_per_unit_cents, price_per_unit_cents, sort_order, warehouse)
    VALUES (v_job, v_product.id, 10, v_product.inventory_unit, 1, v_product.inventory_unit, 15, false, NULL, 2500, 5000, 0, '')
    RETURNING id, saved_at INTO v_line, v_saved;
  INSERT INTO public.job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit, diluent_rate,
      customer_supplied, source_vendor_id, cost_per_unit_cents, price_per_unit_cents, sort_order, warehouse)
    VALUES (v_dead_job, v_product.id, 10, v_product.inventory_unit, 1, v_product.inventory_unit, 15, false, NULL, 2500, 5000, 0, ''),
           (v_gone_job, v_product.id, 10, v_product.inventory_unit, 1, v_product.inventory_unit, 15, false, NULL, 2500, 5000, 0, '');
  UPDATE public.jobs SET status = 'cancelled' WHERE id = v_dead_job;
  UPDATE public.jobs SET deleted_at = now() WHERE id = v_gone_job;
  IF v_saved IS NULL THEN
    RAISE EXCEPTION 'SMOKE_SETUP: the planned line has no saved_at (20270422230000 not applied?)';
  END IF;

  -- A + B: an admin, a sales rep with Jobs shown and an unassigned applicator each read the recipe.
  FOREACH v_uid IN ARRAY ARRAY[v_admin, v_rep, COALESCE(v_applicator, v_admin)] LOOP
    v_label := (SELECT role FROM public.profiles WHERE id = v_uid);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_uid::text, true);
    SET LOCAL ROLE authenticated;
    SELECT count(*), min(r.product_name), min(r.warehouse), min(r.source_label), bool_or(r.customer_supplied), min(r.saved_at),
           string_agg(DISTINCT k, ',' ORDER BY k)
      INTO v_rows, v_name, v_warehouse, v_source, v_supplied, v_stamp, v_keys
      FROM public.get_mixable_job_recipe(v_job) r, LATERAL jsonb_object_keys(to_jsonb(r)) k;
    RESET ROLE;
    IF v_rows IS DISTINCT FROM 1 * 14 THEN
      -- one row, seen once per returned column by the key join above
      v_fails := v_fails || format(' (A) %s got %s row-columns for the recipe; want 14 (one row, 14 columns);', v_label, v_rows);
    END IF;
    IF v_name IS DISTINCT FROM v_product.product_name OR v_warehouse IS DISTINCT FROM 'Main Warehouse'
       OR v_source IS NOT NULL OR v_supplied IS DISTINCT FROM false OR v_stamp IS DISTINCT FROM v_saved THEN
      v_fails := v_fails || format(' (A) %s read product %s, warehouse %s, source %s, supplied %s, saved_at %s; want the planned CRX line;',
        v_label, v_name, v_warehouse, v_source, v_supplied, v_stamp);
    END IF;
    SELECT count(*) INTO v_bad_keys FROM unnest(string_to_array(v_keys, ',')) c
     WHERE c ~* '(price|cost|margin|note|memo|commission|credit|cents|split|share)';
    IF v_bad_keys <> 0 OR v_keys IS DISTINCT FROM
       'customer_supplied,diluent_rate,job_chemical_id,job_id,product_id,product_name,rate_per_acre,rate_unit,saved_at,sort_order,source_label,source_vendor_id,unit,warehouse' THEN
      v_fails := v_fails || format(' (B) %s saw columns [%s]; want exactly the 14 safe ones, none naming a cost or price;', v_label, v_keys);
    END IF;
  END LOOP;

  -- C: refused callers.
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', gen_random_uuid(), 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM count(*) FROM public.get_mixable_job_recipe(v_job);
    v_fails := v_fails || ' (C) an id with no active profile read the recipe;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'INSUFFICIENT_ROLE' THEN v_fails := v_fails || ' (C) unknown id got the wrong refusal: ' || SQLERRM || ';'; END IF;
  END;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_other, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_other::text, true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM count(*) FROM public.get_mixable_job_recipe(v_job);
    v_fails := v_fails || ' (C) a driver/office profile read the recipe;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'INSUFFICIENT_ROLE' THEN v_fails := v_fails || ' (C) a driver/office profile got the wrong refusal: ' || SQLERRM || ';'; END IF;
  END;
  RESET ROLE;
  IF v_rep_hidden IS NOT NULL THEN
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_rep_hidden, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_rep_hidden::text, true);
    SET LOCAL ROLE authenticated;
    BEGIN
      PERFORM count(*) FROM public.get_mixable_job_recipe(v_job);
      v_fails := v_fails || ' (C) a sales rep with Jobs hidden read the recipe;';
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM <> 'INSUFFICIENT_ROLE' THEN v_fails := v_fails || ' (C) a rep with Jobs hidden got the wrong refusal: ' || SQLERRM || ';'; END IF;
    END;
    RESET ROLE;
  END IF;
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM count(*) FROM public.get_mixable_job_recipe(v_job);
    v_fails := v_fails || ' (C) a call with no user read the recipe;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'AUTH_REQUIRED' THEN v_fails := v_fails || ' (C) no user got the wrong refusal: ' || SQLERRM || ';'; END IF;
  END;
  RESET ROLE;
  SET LOCAL ROLE anon;
  BEGIN
    PERFORM count(*) FROM public.get_mixable_job_recipe(v_job);
    v_fails := v_fails || ' (C) a signed-out visitor read the recipe;';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  RESET ROLE;

  -- D: jobs that are not open batch jobs, even for an admin.
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM count(*) FROM public.get_mixable_job_recipe(v_dead_job);
    v_fails := v_fails || ' (D) a cancelled job gave its recipe;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'JOB_NOT_MIXABLE%' THEN v_fails := v_fails || ' (D) a cancelled job got the wrong refusal: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    PERFORM count(*) FROM public.get_mixable_job_recipe(v_gone_job);
    v_fails := v_fails || ' (D) a deleted job gave its recipe;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'JOB_NOT_MIXABLE%' THEN v_fails := v_fails || ' (D) a deleted job got the wrong refusal: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    PERFORM count(*) FROM public.get_mixable_job_recipe(gen_random_uuid());
    v_fails := v_fails || ' (D) an unknown job gave a recipe;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'JOB_NOT_MIXABLE%' THEN v_fails := v_fails || ' (D) an unknown job got the wrong refusal: ' || SQLERRM || ';'; END IF;
  END;
  RESET ROLE;

  -- E: shape and grants.
  IF NOT (SELECT p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp']
            FROM pg_proc p WHERE p.oid = to_regprocedure('public.get_mixable_job_recipe(uuid)'))
     OR has_function_privilege('anon', to_regprocedure('public.get_mixable_job_recipe(uuid)'), 'EXECUTE')
     OR NOT has_function_privilege('authenticated', to_regprocedure('public.get_mixable_job_recipe(uuid)'), 'EXECUTE') THEN
    v_fails := v_fails || ' (E) the reader is not SECURITY DEFINER with the pinned search_path, or its EXECUTE grants are wrong;';
  END IF;

  IF v_fails <> '' THEN
    RAISE EXCEPTION 'SMOKE_FAIL mixable job recipe no cost:%', v_fails;
  END IF;
  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK mixable job recipe: admin, rep and mixer read the planned line with saved_at and no cost or price column; non-mixers and closed jobs refused';
END
$smoke$;
