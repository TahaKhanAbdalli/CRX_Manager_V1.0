-- ============================================================================
-- ROLLED-BACK smoke: caller_page_allowed (v0.4.0 release; Page Access helper used by RLS policies)
-- ----------------------------------------------------------------------------
-- REQUIRES 20270422210000_product_stock_split_followups (the last definition: it adds the 'products' page key to the
-- 20270417091500_page_access_customers helper). Real active profiles, signed in through request.jwt.claims; every
-- profile edit is rolled back with the transaction.
--   A  a sales rep with nothing hidden is allowed all five known page keys
--      (reports, sales-reports, inventory, customers, products)
--   B  hiding one key refuses only that key; hiding two refuses those two; an unknown hidden entry changes nothing
--   C  an admin with a stale hidden list (all five keys) is still allowed every key
--   D  an unknown, misspelled, wrong-case, padded, empty or NULL key fails closed, for the rep AND the admin
--   E  an inactive profile (here the rep, deactivated inside a sub-block that is undone) is refused every key
--   F  a signed-in id with no profile row, and a caller with no sign-in at all, are refused
--   G  under the real database roles: authenticated gets the answer (true and false); anon is refused (42501)
--   H  EXECUTE grants: authenticated yes; anon, service_role and PUBLIC no
-- Not covered here: the policies that call the helper (customer financing, product stock splits). Their own
-- chains and provers cover the row access; this chain proves the helper's answer.
-- Not executable synthetically: nothing; the helper reads only profiles.
--
-- HOW TO RUN: execute this whole file as ONE statement. It ALWAYS ends with RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK',
-- so nothing persists. Any other error is a failure.
-- ============================================================================

DO $smoke$
DECLARE
  v_admin uuid;
  v_rep uuid;
  v_ghost uuid := gen_random_uuid();
  v_keys text[] := ARRAY['reports', 'sales-reports', 'inventory', 'customers', 'products'];
  v_bad text[] := ARRAY['settings', 'Customers', ' customers', 'customers ', '', 'sales_reports', 'orders'];
  v_key text;
  v_ok boolean;
  v_want boolean;
  v_denied boolean;
  v_n int := 0;
BEGIN
  IF to_regprocedure('public.caller_page_allowed(text)') IS NULL THEN
    RAISE EXCEPTION 'SMOKE_SETUP: 20270417091500 is not applied (no caller_page_allowed)';
  END IF;
  SELECT id INTO v_admin FROM public.profiles WHERE role = 'admin' AND is_active ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_rep FROM public.profiles WHERE role = 'sales_rep' AND is_active ORDER BY created_at, id LIMIT 1;
  IF v_admin IS NULL OR v_rep IS NULL THEN
    RAISE EXCEPTION 'SMOKE_SETUP: needs an active admin and an active sales rep';
  END IF;

  -- Profile edits run as the owner with the admin's claims (the role-lock trigger allows admins).
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  UPDATE public.profiles SET denied_pages = ARRAY['reports', 'sales-reports', 'inventory', 'customers', 'products'] WHERE id = v_admin;  -- C: stale list
  UPDATE public.profiles SET denied_pages = '{}' WHERE id = v_rep;

  -- A. The rep with nothing hidden: every known key is allowed.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  FOREACH v_key IN ARRAY v_keys LOOP
    v_ok := public.caller_page_allowed(v_key);
    IF v_ok IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'SMOKE_FAIL: (A) rep with nothing hidden, key %: expected true, got %', v_key, v_ok;
    END IF;
    v_n := v_n + 1;
  END LOOP;

  -- B1. Only customers hidden.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  UPDATE public.profiles SET denied_pages = ARRAY['customers'] WHERE id = v_rep;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  FOREACH v_key IN ARRAY v_keys LOOP
    v_ok := public.caller_page_allowed(v_key);
    v_want := v_key <> 'customers';
    IF v_ok IS DISTINCT FROM v_want THEN
      RAISE EXCEPTION 'SMOKE_FAIL: (B1) customers hidden, key %: expected %, got %', v_key, v_want, v_ok;
    END IF;
    v_n := v_n + 1;
  END LOOP;

  -- B2. Products and inventory hidden (the 'products' key is the one 20270422210000 added).
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  UPDATE public.profiles SET denied_pages = ARRAY['products', 'inventory'] WHERE id = v_rep;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  FOREACH v_key IN ARRAY v_keys LOOP
    v_ok := public.caller_page_allowed(v_key);
    v_want := v_key NOT IN ('products', 'inventory');
    IF v_ok IS DISTINCT FROM v_want THEN
      RAISE EXCEPTION 'SMOKE_FAIL: (B2) products and inventory hidden, key %: expected %, got %', v_key, v_want, v_ok;
    END IF;
    v_n := v_n + 1;
  END LOOP;

  -- B3. An unknown entry in the hidden list changes nothing for the known keys.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  UPDATE public.profiles SET denied_pages = ARRAY['not-a-page'] WHERE id = v_rep;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  FOREACH v_key IN ARRAY v_keys LOOP
    v_ok := public.caller_page_allowed(v_key);
    IF v_ok IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'SMOKE_FAIL: (B3) an unknown hidden entry refused key %: %', v_key, v_ok;
    END IF;
    v_n := v_n + 1;
  END LOOP;

  -- C. The admin with every key in a stale hidden list: still allowed (admin passes).
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  FOREACH v_key IN ARRAY v_keys LOOP
    v_ok := public.caller_page_allowed(v_key);
    IF v_ok IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'SMOKE_FAIL: (C) admin with a stale hidden list, key %: expected true, got %', v_key, v_ok;
    END IF;
    v_n := v_n + 1;
  END LOOP;

  -- D. Keys outside the known five fail closed, for the admin (just above) and for the rep with nothing hidden.
  FOREACH v_key IN ARRAY v_bad LOOP
    v_ok := public.caller_page_allowed(v_key);
    IF v_ok IS DISTINCT FROM false THEN
      RAISE EXCEPTION 'SMOKE_FAIL: (D) admin, unknown key [%]: expected false, got %', v_key, v_ok;
    END IF;
    v_n := v_n + 1;
  END LOOP;
  v_ok := public.caller_page_allowed(NULL::text);
  IF v_ok IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (D) admin, NULL key: expected false, got %', v_ok;
  END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  UPDATE public.profiles SET denied_pages = '{}' WHERE id = v_rep;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  FOREACH v_key IN ARRAY v_bad LOOP
    v_ok := public.caller_page_allowed(v_key);
    IF v_ok IS DISTINCT FROM false THEN
      RAISE EXCEPTION 'SMOKE_FAIL: (D) rep, unknown key [%]: expected false, got %', v_key, v_ok;
    END IF;
    v_n := v_n + 1;
  END LOOP;
  v_ok := public.caller_page_allowed(NULL::text);
  IF v_ok IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (D) rep, NULL key: expected false, got %', v_ok;
  END IF;

  -- E. An inactive profile is refused every known key (the rep is deactivated here, then the edit is undone).
  BEGIN
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
    UPDATE public.profiles SET is_active = false WHERE id = v_rep;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
    FOREACH v_key IN ARRAY v_keys LOOP
      v_ok := public.caller_page_allowed(v_key);
      IF v_ok IS DISTINCT FROM false THEN
        RAISE EXCEPTION 'SMOKE_FAIL: (E) inactive rep, key %: expected false, got %', v_key, v_ok;
      END IF;
    END LOOP;
    RAISE EXCEPTION 'PA_UNDO';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'PA_UNDO' THEN RAISE; END IF;
  END;
  v_n := v_n + 5;

  -- F. A signed-in id with no profile, and no sign-in at all.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_ghost, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_ghost::text, true);
  FOREACH v_key IN ARRAY v_keys LOOP
    v_ok := public.caller_page_allowed(v_key);
    IF v_ok IS DISTINCT FROM false THEN
      RAISE EXCEPTION 'SMOKE_FAIL: (F) id with no profile, key %: expected false, got %', v_key, v_ok;
    END IF;
  END LOOP;
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  FOREACH v_key IN ARRAY v_keys LOOP
    v_ok := public.caller_page_allowed(v_key);
    IF v_ok IS DISTINCT FROM false THEN
      RAISE EXCEPTION 'SMOKE_FAIL: (F) no sign-in, key %: expected false, got %', v_key, v_ok;
    END IF;
  END LOOP;
  v_n := v_n + 10;

  -- G. Under the real roles. The rep has customers hidden; authenticated gets false for it and true for reports.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  UPDATE public.profiles SET denied_pages = ARRAY['customers'] WHERE id = v_rep;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  v_ok := public.caller_page_allowed('customers');
  IF v_ok IS DISTINCT FROM false THEN
    EXECUTE 'RESET ROLE';
    RAISE EXCEPTION 'SMOKE_FAIL: (G) as the authenticated role, customers hidden: expected false, got %', v_ok;
  END IF;
  v_ok := public.caller_page_allowed('reports');
  IF v_ok IS DISTINCT FROM true THEN
    EXECUTE 'RESET ROLE';
    RAISE EXCEPTION 'SMOKE_FAIL: (G) as the authenticated role, reports shown: expected true, got %', v_ok;
  END IF;
  EXECUTE 'RESET ROLE';
  v_denied := false;
  EXECUTE 'SET LOCAL ROLE anon';
  BEGIN
    PERFORM public.caller_page_allowed('reports');
  EXCEPTION WHEN insufficient_privilege THEN
    v_denied := true;
  END;
  EXECUTE 'RESET ROLE';
  IF NOT v_denied THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (G) anon was not refused (42501) calling caller_page_allowed';
  END IF;
  v_n := v_n + 3;

  -- H. Grants.
  IF NOT has_function_privilege('authenticated', 'public.caller_page_allowed(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (H) authenticated cannot execute caller_page_allowed';
  END IF;
  IF has_function_privilege('anon', 'public.caller_page_allowed(text)', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.caller_page_allowed(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (H) anon or service_role can execute caller_page_allowed';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
              WHERE p.oid = 'public.caller_page_allowed(text)'::regprocedure AND a.grantee = 0) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (H) PUBLIC can execute caller_page_allowed';
  END IF;

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK';
END;
$smoke$;
