-- Smoke chain: MSRP is staff-only, step 1 (REQUIRES 20270423110000_msrp_staff_only_step1; contract
-- docs/plans/2026-12-10-msrp-staff-only-CONTRACT.md). One DO block; always ends in SMOKE_PASS_ROLLBACK, so the
-- three invented products, their change-history rows and every MSRP edit below are rolled back.
-- Proves, as signed-in sessions (role authenticated with each live profile's claims) and as signed-out / anon:
--   * catalog: anon cannot execute get_product_msrp; authenticated can; nobody but the owner can execute the trigger
--     function version_product_msrp; the trigger is attached and enabled; the history rule is the staff-only one;
--   * get_product_msrp: no claims and anon claims are refused AUTH_REQUIRED; an active driver / applicator is refused
--     (Permission denied: requires admin, sales_rep or office role); NULL, empty and 5001 ids are refused
--     PRODUCT_IDS_REQUIRED; an admin and an active sales rep each read every MSRP (1500, blank as null, 0), its
--     inventory unit and pricing_version, and an unknown id is left out;
--   * version_product_msrp (the trigger): an MSRP change moves pricing_version exactly once; the same value, an
--     unwatched field alone and a client-set version do not / are refused; MSRP + a watched field moves it once;
--     clearing MSRP moves it; a stale-version save matches 0 rows; a sales rep and a driver update 0 rows;
--   * product_change_history: an admin and a sales rep read the MSRP history rows; a driver / applicator reads other
--     rows but none for msrp_cents.
-- Not provable synthetically: the office role (no active office profile exists live, so only admin and sales rep are
-- exercised; office shares the same function check) and the setup-workbook writer (_apply_product_setup_update, proven
-- in scripts/smoke/prove-msrp-staff-only-step1-real-schema.mjs). get_product_msrp is a read-only function with no
-- actor parameter and no idempotency key, so there is no forged-actor probe or replay leg.
DO $smoke$
DECLARE
  v_admin uuid;
  v_rep uuid;
  v_wrong uuid;
  v_wrong_role text;
  v_tag text := substr(md5(clock_timestamp()::text || random()::text), 1, 10);
  v_p1 uuid;
  v_p2 uuid;
  v_p3 uuid;
  v_ghost uuid := gen_random_uuid();
  v_res jsonb;
  v_ver bigint;
  v_ver0 bigint;
  v_msrp bigint;
  v_rows int;
  v_n bigint;
  v_n2 bigint;
BEGIN
  -- Catalog: who may call what, the trigger and the history rule.
  IF has_function_privilege('anon', 'public.get_product_msrp(uuid[])', 'EXECUTE') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: anon can execute get_product_msrp';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.get_product_msrp(uuid[])', 'EXECUTE') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: authenticated cannot execute get_product_msrp';
  END IF;
  IF has_function_privilege('authenticated', 'public.version_product_msrp()', 'EXECUTE')
     OR has_function_privilege('anon', 'public.version_product_msrp()', 'EXECUTE') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a client role can execute the trigger function version_product_msrp';
  END IF;
  SELECT count(*) INTO v_n FROM pg_trigger
   WHERE tgrelid = 'public.products'::regclass AND tgname = 'trigger_z_version_product_msrp' AND tgenabled = 'O'
     AND tgfoid = 'public.version_product_msrp()'::regprocedure;
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: trigger_z_version_product_msrp is not one enabled trigger on products (found %)', v_n;
  END IF;
  SELECT count(*) INTO v_n FROM pg_policies
   WHERE schemaname = 'public' AND tablename = 'product_change_history' AND policyname = 'product_change_history_select'
     AND qual LIKE '%msrp_cents%';
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: product_change_history_select is not the staff-only MSRP rule (found % matching)', v_n;
  END IF;

  -- Real actors (profiles.id FKs auth.users, so none are invented).
  SELECT id INTO v_admin FROM public.profiles WHERE role = 'admin' AND is_active = true ORDER BY created_at LIMIT 1;
  SELECT id INTO v_rep FROM public.profiles WHERE role = 'sales_rep' AND is_active = true ORDER BY created_at LIMIT 1;
  SELECT id, role INTO v_wrong, v_wrong_role FROM public.profiles
   WHERE is_active = true AND role IN ('driver', 'applicator')
   ORDER BY CASE role WHEN 'driver' THEN 0 ELSE 1 END, created_at LIMIT 1;
  IF v_admin IS NULL OR v_rep IS NULL OR v_wrong IS NULL THEN
    RAISE EXCEPTION 'SMOKE_SETUP: need an active admin, an active sales rep and an active driver or applicator (admin %, rep %, driver/applicator %)',
      v_admin, v_rep, v_wrong;
  END IF;

  -- Fixtures first, as owner, before any claims exist. MSRP 1500, blank, 0.
  INSERT INTO public.products (product_name, sku, product_form, inventory_unit, msrp_cents)
    VALUES ('[SMOKE] MSRP One ' || v_tag, 'SMOKE-MSRP1-' || v_tag, 'liquid', 'Gal', 1500) RETURNING id INTO v_p1;
  INSERT INTO public.products (product_name, sku, product_form, inventory_unit, msrp_cents)
    VALUES ('[SMOKE] MSRP Two ' || v_tag, 'SMOKE-MSRP2-' || v_tag, 'liquid', 'Gal', NULL) RETURNING id INTO v_p2;
  INSERT INTO public.products (product_name, sku, product_form, inventory_unit, msrp_cents)
    VALUES ('[SMOKE] MSRP Three ' || v_tag, 'SMOKE-MSRP3-' || v_tag, 'dry', 'Lb', 0) RETURNING id INTO v_p3;

  -- From here on every probe runs as role authenticated; only the claims change (set at the top level so the
  -- probes' sub-blocks cannot roll them back).
  EXECUTE 'SET LOCAL ROLE authenticated';

  -- P1: no claims at all -> AUTH_REQUIRED.
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  BEGIN
    PERFORM public.get_product_msrp(ARRAY[v_p1]);
    RAISE EXCEPTION 'SMOKE_FAIL: P1 no-claims read was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'AUTH_REQUIRED%' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: P1 expected AUTH_REQUIRED, got: %', SQLERRM;
    END IF;
  END;

  -- P2: anon-key claims (role, no sub) -> AUTH_REQUIRED.
  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  BEGIN
    PERFORM public.get_product_msrp(ARRAY[v_p1]);
    RAISE EXCEPTION 'SMOKE_FAIL: P2 anon-claims read was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'AUTH_REQUIRED%' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: P2 expected AUTH_REQUIRED, got: %', SQLERRM;
    END IF;
  END;

  -- P3: an active driver / applicator is refused.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_wrong, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_wrong::text, true);
  BEGIN
    PERFORM public.get_product_msrp(ARRAY[v_p1]);
    RAISE EXCEPTION 'SMOKE_FAIL: P3 % read was ALLOWED', v_wrong_role;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'Permission denied: requires admin, sales_rep or office role%' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: P3 expected the staff-role refusal, got: %', SQLERRM;
    END IF;
  END;

  -- Admin: id-list limits, then the full read.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  BEGIN
    PERFORM public.get_product_msrp(NULL::uuid[]);
    RAISE EXCEPTION 'SMOKE_FAIL: a NULL id list was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'PRODUCT_IDS_REQUIRED%' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: NULL ids expected PRODUCT_IDS_REQUIRED, got: %', SQLERRM;
    END IF;
  END;
  BEGIN
    PERFORM public.get_product_msrp(ARRAY[]::uuid[]);
    RAISE EXCEPTION 'SMOKE_FAIL: an empty id list was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'PRODUCT_IDS_REQUIRED%' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: empty ids expected PRODUCT_IDS_REQUIRED, got: %', SQLERRM;
    END IF;
  END;
  BEGIN
    PERFORM public.get_product_msrp(array_fill(v_ghost, ARRAY[5001]));
    RAISE EXCEPTION 'SMOKE_FAIL: 5001 ids were ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'PRODUCT_IDS_REQUIRED%' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: 5001 ids expected PRODUCT_IDS_REQUIRED, got: %', SQLERRM;
    END IF;
  END;

  v_res := public.get_product_msrp(ARRAY[v_p1, v_p2, v_p3, v_ghost]);
  SELECT count(*) INTO v_n FROM jsonb_object_keys(v_res);
  IF v_n <> 3 OR v_res ? v_ghost::text THEN
    RAISE EXCEPTION 'SMOKE_FAIL: admin read should return the 3 real products and leave the unknown id out: %', v_res;
  END IF;
  IF (v_res -> v_p1::text ->> 'msrp_cents')::bigint IS DISTINCT FROM 1500
     OR v_res -> v_p1::text ->> 'inventory_unit' IS DISTINCT FROM 'Gal'
     OR (v_res -> v_p1::text ->> 'pricing_version')::bigint IS DISTINCT FROM 1
     OR jsonb_typeof(v_res -> v_p2::text -> 'msrp_cents') IS DISTINCT FROM 'null'
     OR (v_res -> v_p3::text ->> 'msrp_cents')::bigint IS DISTINCT FROM 0
     OR v_res -> v_p3::text ->> 'inventory_unit' IS DISTINCT FROM 'Lb' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: admin MSRP read returned the wrong values: %', v_res;
  END IF;

  -- An active sales rep reads the same thing.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  IF public.get_product_msrp(ARRAY[v_p1, v_p2, v_p3, v_ghost]) IS DISTINCT FROM v_res THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the sales rep read differs from the admin read';
  END IF;

  -- Versioning trigger, as admin. Start: version 1, MSRP 1500.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  SELECT pricing_version INTO v_ver0 FROM public.products WHERE id = v_p1;
  IF v_ver0 IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a new product should start at pricing_version 1, got %', v_ver0;
  END IF;

  UPDATE public.products SET msrp_cents = 2500 WHERE id = v_p1;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  SELECT pricing_version, msrp_cents INTO v_ver, v_msrp FROM public.products WHERE id = v_p1;
  IF v_rows <> 1 OR v_ver <> v_ver0 + 1 OR v_msrp <> 2500 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: an MSRP change should move pricing_version once (rows %, version % -> %, msrp %)', v_rows, v_ver0, v_ver, v_msrp;
  END IF;
  v_res := public.get_product_msrp(ARRAY[v_p1]);
  IF (v_res -> v_p1::text ->> 'msrp_cents')::bigint <> 2500 OR (v_res -> v_p1::text ->> 'pricing_version')::bigint <> v_ver THEN
    RAISE EXCEPTION 'SMOKE_FAIL: get_product_msrp does not show the new MSRP and its version: %', v_res;
  END IF;

  UPDATE public.products SET msrp_cents = 2500 WHERE id = v_p1;
  SELECT pricing_version INTO v_ver FROM public.products WHERE id = v_p1;
  IF v_ver <> v_ver0 + 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the same MSRP again must not move pricing_version (now %, expected %)', v_ver, v_ver0 + 1;
  END IF;

  UPDATE public.products SET msrp_cents = 2600, internal_notes = 'smoke msrp ' || v_tag WHERE id = v_p1;
  SELECT pricing_version INTO v_ver FROM public.products WHERE id = v_p1;
  IF v_ver <> v_ver0 + 2 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: MSRP plus a watched field must move pricing_version once, not twice (now %, expected %)', v_ver, v_ver0 + 2;
  END IF;

  UPDATE public.products SET sku = 'SMOKE-MSRP1B-' || v_tag WHERE id = v_p1;
  SELECT pricing_version INTO v_ver FROM public.products WHERE id = v_p1;
  IF v_ver <> v_ver0 + 2 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: an unwatched field alone must not move pricing_version (now %, expected %)', v_ver, v_ver0 + 2;
  END IF;

  UPDATE public.products SET msrp_cents = NULL WHERE id = v_p1;
  SELECT pricing_version, msrp_cents INTO v_ver, v_msrp FROM public.products WHERE id = v_p1;
  IF v_ver <> v_ver0 + 3 OR v_msrp IS NOT NULL THEN
    RAISE EXCEPTION 'SMOKE_FAIL: clearing MSRP should move pricing_version once (version %, msrp %)', v_ver, v_msrp;
  END IF;

  -- A stale page (loaded at an older version) saves nothing.
  UPDATE public.products SET msrp_cents = 999 WHERE id = v_p1 AND pricing_version = v_ver0 + 2;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  SELECT pricing_version, msrp_cents INTO v_ver, v_msrp FROM public.products WHERE id = v_p1;
  IF v_rows <> 0 OR v_ver <> v_ver0 + 3 OR v_msrp IS NOT NULL THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a stale-version save should match 0 rows and change nothing (rows %, version %, msrp %)', v_rows, v_ver, v_msrp;
  END IF;
  UPDATE public.products SET msrp_cents = 999 WHERE id = v_p1 AND pricing_version = v_ver0 + 3;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  SELECT pricing_version, msrp_cents INTO v_ver, v_msrp FROM public.products WHERE id = v_p1;
  IF v_rows <> 1 OR v_ver <> v_ver0 + 4 OR v_msrp <> 999 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the current-version save should land once (rows %, version %, msrp %)', v_rows, v_ver, v_msrp;
  END IF;

  -- A client still cannot set the version itself.
  BEGIN
    UPDATE public.products SET pricing_version = v_ver0 + 9 WHERE id = v_p1;
    RAISE EXCEPTION 'SMOKE_FAIL: a client-set pricing_version was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'PRODUCT_PRICING_VERSION_MANAGED_BY_DATABASE%' AND SQLERRM NOT LIKE 'permission denied%' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: a client-set version expected a managed-by-database refusal, got: %', SQLERRM;
    END IF;
  END;

  -- A sales rep and a driver / applicator update nothing (admin-only row rule, unchanged).
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  UPDATE public.products SET msrp_cents = 1 WHERE id = v_p1;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 0 THEN RAISE EXCEPTION 'SMOKE_FAIL: a sales rep updated % product row(s)', v_rows; END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_wrong, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_wrong::text, true);
  UPDATE public.products SET msrp_cents = 1 WHERE id = v_p1;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 0 THEN RAISE EXCEPTION 'SMOKE_FAIL: a % updated % product row(s)', v_wrong_role, v_rows; END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  SELECT msrp_cents INTO v_msrp FROM public.products WHERE id = v_p1;
  IF v_msrp IS DISTINCT FROM 999 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the refused updates still changed MSRP (now %)', v_msrp;
  END IF;

  -- History: staff read the MSRP rows; a driver / applicator reads other rows but none for msrp_cents.
  SELECT count(*) INTO v_n FROM public.product_change_history WHERE product_id = v_p1 AND field_name = 'msrp_cents';
  IF v_n < 4 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: admin should read the MSRP history rows written above (found %)', v_n;
  END IF;
  SELECT count(*) INTO v_n2 FROM public.product_change_history WHERE product_id = v_p1 AND field_name IS DISTINCT FROM 'msrp_cents';
  IF v_n2 < 1 THEN RAISE EXCEPTION 'SMOKE_FAIL: admin should read the non-MSRP history rows too'; END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  SELECT count(*) INTO v_rows FROM public.product_change_history WHERE product_id = v_p1 AND field_name = 'msrp_cents';
  IF v_rows <> v_n THEN RAISE EXCEPTION 'SMOKE_FAIL: the sales rep reads % MSRP history rows, the admin %', v_rows, v_n; END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_wrong, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_wrong::text, true);
  SELECT count(*) INTO v_rows FROM public.product_change_history WHERE product_id = v_p1 AND field_name = 'msrp_cents';
  IF v_rows <> 0 THEN RAISE EXCEPTION 'SMOKE_FAIL: a % reads % MSRP history row(s)', v_wrong_role, v_rows; END IF;
  SELECT count(*) INTO v_rows FROM public.product_change_history WHERE product_id = v_p1 AND field_name IS DISTINCT FROM 'msrp_cents';
  IF v_rows <> v_n2 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a % should still read all % non-MSRP history rows, read %', v_wrong_role, v_n2, v_rows;
  END IF;

  EXECUTE 'RESET ROLE';
  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK';
END
$smoke$;
