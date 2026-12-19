-- ============================================================================
-- ROLLED-BACK smoke: get_field_season_acres_report credits the payer, shows no price or cost, and answers admins and sales reps only (Office, driver and applicator refused)
-- (20270419180000 field application services, re-created by 20270423140000_season_acres_credit_payer)
-- ----------------------------------------------------------------------------
-- Read-only report. Builds one job with two sprayed fields on a [SMOKE] grower A: a field A pays alone (10 acres) and a
-- field split 60/40 between A and a [SMOKE] grower B (40 acres, split saved on the job). Then:
--   A  an active admin and an active sales rep (Jobs shown) each get, for this job, exactly three rows: the shared
--      field credited 24 acres to A and 16 to B (each payer's share of the sprayed acres), the solo field 10 to A;
--      the three add up to the 50 sprayed acres. Neither response (top level or any row) has a key naming a cost,
--      price, margin or profit;
--   B  refused with INSUFFICIENT_ROLE: a driver/applicator/office profile, a sales rep with Jobs hidden (only if one
--      exists) and an id with no active profile; no signed-in user: AUTH_REQUIRED; a missing season: SEASON_REQUIRED;
--      signed out (anon): no EXECUTE;
--   C  the function is SECURITY DEFINER with search_path public, pg_temp and calls _job_transfer_shares_20270207.
-- This report has no cost or margin column at all; the chain proves that stays true for every caller. Not provable
-- here (needs the disposable replay, prove-season-acres-credit-payer-real-schema.mjs): a split totalling 99.99%, a
-- split taken from Field Setup instead of the job, the 260.50-acre service total and the removed-in-review pass.
-- Fixtures: [SMOKE] customers, fields and one job in the current season; every row is picked out by this job's id,
-- so real jobs in the season do not matter. Applied records are written one per field (as smoke-confirmed-program-
-- acres.sql does). Everything rolls back.
-- HOW TO RUN: npm run smoke:live -- --spec get_field_season_acres_report  (ends in SMOKE_PASS_ROLLBACK).
-- ============================================================================

DO $smoke$
DECLARE
  v_suffix text := substr(md5(random()::text), 1, 8);
  v_season integer := public.current_season();
  v_admin uuid;
  v_rep uuid;
  v_rep_hidden uuid;
  v_other uuid;
  v_uid uuid;
  v_a uuid;
  v_b uuid;
  v_f_shared uuid;
  v_f_solo uuid;
  v_job uuid;
  v_rec uuid;
  v_r jsonb;
  v_rows int;
  v_shared_a numeric;
  v_shared_b numeric;
  v_solo_a numeric;
  v_sum numeric;
  v_money_keys int;
  v_label text;
  v_fails text := '';
BEGIN
  -- v0.5.0 apply review 5: this smoke moves its jobs to in_progress with a plain write, which only an at-completion job
  -- may take (a batch job starts from field work), so this rolled-back run pins the batch switch off.
  UPDATE public.app_settings SET setting_value = 'false' WHERE setting_key = 'field_batch_stock_enabled';
  SELECT id INTO v_admin FROM public.profiles WHERE role = 'admin' AND is_active = true ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_rep FROM public.profiles
   WHERE role = 'sales_rep' AND is_active = true AND NOT ('jobs' = ANY (COALESCE(denied_pages, ARRAY[]::text[])))
   ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_rep_hidden FROM public.profiles
   WHERE role = 'sales_rep' AND is_active = true AND 'jobs' = ANY (COALESCE(denied_pages, ARRAY[]::text[]))
   ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_other FROM public.profiles
   WHERE role IN ('driver', 'applicator', 'office') AND is_active = true ORDER BY role, created_at, id LIMIT 1;
  IF v_admin IS NULL OR v_rep IS NULL OR v_other IS NULL THEN
    RAISE EXCEPTION 'SMOKE_SETUP: needs an active admin, a sales rep with Jobs shown and a driver/applicator/office profile';
  END IF;

  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  INSERT INTO public.customers (farm_name, account_number)
    VALUES ('[SMOKE] SAP grower A ' || v_suffix, '[SMOKE]-SAP-' || v_suffix || '-A') RETURNING id INTO v_a;
  INSERT INTO public.customers (farm_name, account_number)
    VALUES ('[SMOKE] SAP grower B ' || v_suffix, '[SMOKE]-SAP-' || v_suffix || '-B') RETURNING id INTO v_b;
  INSERT INTO public.fields (customer_id, field_name, total_acres)
    VALUES (v_a, '[SMOKE] SAP shared ' || v_suffix, 40) RETURNING id INTO v_f_shared;
  INSERT INTO public.fields (customer_id, field_name, total_acres)
    VALUES (v_a, '[SMOKE] SAP solo ' || v_suffix, 10) RETURNING id INTO v_f_solo;
  INSERT INTO public.jobs (job_number, customer_id, job_date, status, season)
    VALUES ('[SMOKE] SAP-' || v_suffix, v_a, (now() AT TIME ZONE 'America/Chicago')::date, 'scheduled', v_season) RETURNING id INTO v_job;
  -- Jobs start scheduled (20270429130000); the fixture moves it on through the allowed transitions.
  UPDATE public.jobs SET status = 'in_progress' WHERE id = v_job;
  INSERT INTO public.job_fields (job_id, field_id, acres_to_treat) VALUES (v_job, v_f_shared, 40), (v_job, v_f_solo, 10);
  -- The split saved on the job: A pays 60% of the shared field, B 40%. The solo field has no split, so A (the job's customer) pays.
  INSERT INTO public.job_field_shares (job_id, field_id, customer_id, split_pct, is_primary)
    VALUES (v_job, v_f_shared, v_a, 60, true), (v_job, v_f_shared, v_b, 40, false);
  INSERT INTO public.job_applied_records (job_id, application_date, created_by)
    VALUES (v_job, (now() AT TIME ZONE 'America/Chicago')::date, v_admin) RETURNING id INTO v_rec;
  INSERT INTO public.job_applied_record_fields (application_record_id, field_id, applied_acres) VALUES (v_rec, v_f_shared, 40);
  INSERT INTO public.job_applied_records (job_id, application_date, created_by)
    VALUES (v_job, (now() AT TIME ZONE 'America/Chicago')::date, v_admin) RETURNING id INTO v_rec;
  INSERT INTO public.job_applied_record_fields (application_record_id, field_id, applied_acres) VALUES (v_rec, v_f_solo, 10);

  -- A: an admin, then a sales rep with Jobs shown.
  FOREACH v_uid IN ARRAY ARRAY[v_admin, v_rep] LOOP
    v_label := (SELECT role FROM public.profiles WHERE id = v_uid);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_uid::text, true);
    SET LOCAL ROLE authenticated;
    v_r := public.get_field_season_acres_report(v_season);
    RESET ROLE;
    SELECT count(*), COALESCE(sum((e ->> 'acres')::numeric), 0) INTO v_rows, v_sum
      FROM jsonb_array_elements(v_r -> 'rows') e WHERE e ->> 'job_id' = v_job::text;
    SELECT sum((e ->> 'acres')::numeric) INTO v_shared_a FROM jsonb_array_elements(v_r -> 'rows') e
     WHERE e ->> 'job_id' = v_job::text AND e ->> 'field_id' = v_f_shared::text AND e ->> 'grower_id' = v_a::text;
    SELECT sum((e ->> 'acres')::numeric) INTO v_shared_b FROM jsonb_array_elements(v_r -> 'rows') e
     WHERE e ->> 'job_id' = v_job::text AND e ->> 'field_id' = v_f_shared::text AND e ->> 'grower_id' = v_b::text;
    SELECT sum((e ->> 'acres')::numeric) INTO v_solo_a FROM jsonb_array_elements(v_r -> 'rows') e
     WHERE e ->> 'job_id' = v_job::text AND e ->> 'field_id' = v_f_solo::text AND e ->> 'grower_id' = v_a::text;
    IF v_rows IS DISTINCT FROM 3 OR v_sum IS DISTINCT FROM 50 THEN
      v_fails := v_fails || format(' (A) %s got %s rows totalling %s acres for the job; want 3 rows, 50 acres;', v_label, v_rows, v_sum);
    END IF;
    IF v_shared_a IS DISTINCT FROM 24 OR v_shared_b IS DISTINCT FROM 16 OR v_solo_a IS DISTINCT FROM 10 THEN
      v_fails := v_fails || format(' (A) %s: shared field A %s B %s, solo field A %s; want 24, 16 and 10;', v_label, v_shared_a, v_shared_b, v_solo_a);
    END IF;
    -- No cost, price, margin or profit anywhere in what comes back (top level keys and every row's keys).
    SELECT count(*) INTO v_money_keys FROM (
      SELECT k FROM jsonb_object_keys(v_r) k
      UNION ALL
      SELECT k FROM jsonb_array_elements(v_r -> 'rows') e, LATERAL jsonb_object_keys(e) k
    ) q WHERE q.k ~* '(cost|price|margin|profit|commission)';
    IF v_money_keys <> 0 THEN
      v_fails := v_fails || format(' (A) %s: %s response keys name a cost, price, margin or profit;', v_label, v_money_keys);
    END IF;
  END LOOP;

  -- B: refused callers.
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', gen_random_uuid(), 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.get_field_season_acres_report(v_season);
    v_fails := v_fails || ' (B) an id with no active profile read the report;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'INSUFFICIENT_ROLE' THEN v_fails := v_fails || ' (B) unknown id got the wrong refusal: ' || SQLERRM || ';'; END IF;
  END;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_other, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_other::text, true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.get_field_season_acres_report(v_season);
    v_fails := v_fails || ' (B) a driver/applicator/office profile read the report;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'INSUFFICIENT_ROLE' THEN v_fails := v_fails || ' (B) non-sales staff got the wrong refusal: ' || SQLERRM || ';'; END IF;
  END;
  RESET ROLE;
  IF v_rep_hidden IS NOT NULL THEN
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_rep_hidden, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_rep_hidden::text, true);
    SET LOCAL ROLE authenticated;
    BEGIN
      PERFORM public.get_field_season_acres_report(v_season);
      v_fails := v_fails || ' (B) a sales rep with Jobs hidden read the report;';
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM <> 'INSUFFICIENT_ROLE' THEN v_fails := v_fails || ' (B) a rep with Jobs hidden got the wrong refusal: ' || SQLERRM || ';'; END IF;
    END;
    RESET ROLE;
  END IF;
  -- Signed in with no user at all (auth.uid() is NULL), then signed out.
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.get_field_season_acres_report(v_season);
    v_fails := v_fails || ' (B) a call with no user read the report;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'AUTH_REQUIRED' THEN v_fails := v_fails || ' (B) no user got the wrong refusal: ' || SQLERRM || ';'; END IF;
  END;
  RESET ROLE;
  SET LOCAL ROLE anon;
  BEGIN
    PERFORM public.get_field_season_acres_report(v_season);
    v_fails := v_fails || ' (B) a signed-out visitor read the report;';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.get_field_season_acres_report(NULL);
    v_fails := v_fails || ' (B) a missing season was accepted;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'SEASON_REQUIRED' THEN v_fails := v_fails || ' (B) a missing season got the wrong refusal: ' || SQLERRM || ';'; END IF;
  END;
  RESET ROLE;

  -- C: shape and grants (the payer credit comes from _job_transfer_shares_20270207, the same rows Create Invoice bills).
  IF NOT (SELECT p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp'] AND position('_job_transfer_shares_20270207' IN p.prosrc) > 0
            FROM pg_proc p WHERE p.oid = to_regprocedure('public.get_field_season_acres_report(integer,uuid)'))
     OR has_function_privilege('anon', to_regprocedure('public.get_field_season_acres_report(integer,uuid)'), 'EXECUTE')
     OR NOT has_function_privilege('authenticated', to_regprocedure('public.get_field_season_acres_report(integer,uuid)'), 'EXECUTE') THEN
    v_fails := v_fails || ' (C) the report is not SECURITY DEFINER with the pinned search_path and the payer rule, or its EXECUTE grants are wrong;';
  END IF;

  IF v_fails <> '' THEN
    RAISE EXCEPTION 'SMOKE_FAIL season acres report office only:%', v_fails;
  END IF;
  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK season acres report: payer credit 24/16/10 for admin and rep, no cost or price keys, non-office callers refused';
END
$smoke$;
