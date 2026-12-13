-- Smoke chain: CMP2-10 "correct a product's chemistry from its label" (REQUIRES 20270423120000_cmp2_label_corrections;
-- contract docs/plans/2026-12-10-product-CMP2-10-LABEL-CORRECTIONS-CONTRACT.md). One DO block; always ends in
-- SMOKE_PASS_ROLLBACK, so the invented EPA registration, parents, ingredients, chemistry rows, events and idempotency
-- receipts below are rolled back. The writers are only ever called with the ids of the two "[SMOKE] ..." parents this
-- block creates, never with a real catalog row.
-- Proves, as signed-in sessions (role authenticated, live profile claims) and signed-out / anon:
--   * catalog: anon cannot execute either RPC; authenticated can; the private writer and fingerprint helper are
--     callable by no app role; product_parent_ingredients.replaced_by_row_id and its retired-only check exist;
--   * auth: no claims and anon claims are refused AUTH_REQUIRED, an active sales rep and an active driver / applicator
--     are refused ADMIN_REQUIRED (preview and save), a NULL key is refused IDEMPOTENCY_KEY_REQUIRED, nothing is written;
--   * preview (no writes): a good correction returns the before / after chemistry, the chemistry version and a
--     fingerprint; refusals come back as `refusal` with no fingerprint: bad link, registration not on the product, a
--     form of a different chemical, a missing strength, nothing to save, a product with no EPA number
--     (LABEL_CORRECTION_NOT_EPA); an unknown parent raises PRODUCT_PARENT_NOT_FOUND;
--   * save refusals (nothing written): a stale version CHEMISTRY_STALE, a wrong or other-link fingerprint
--     CHEMISTRY_PREVIEW_CHANGED, a blank reason REASON_REQUIRED;
--   * save: one correction moves a salt-vs-acid row to the salt form (old row retired and pointing at the new one,
--     new row source 'label' with the link as note, mode of action carried over as 'typed') and one fixes a strength
--     in place (row_version 2); the chemistry version moves once and exactly one 'corrected' chemistry event with
--     source_path 'label', the moves and the reason is recorded;
--   * idempotency: the same key and content returns the same result and writes nothing more; the same key with other
--     content is refused IDEMPOTENCY_PAYLOAD_MISMATCH;
--   * after the save: repeating a correction is CHEMISTRY_NO_CHANGE, reusing the retired row is
--     CHEMISTRY_ROW_NOT_FOUND, and the reissued EPA sorter (_epa_proposal_items) shows EPA's plain-acid entry as
--     differs_identity matched to the replacing salt row (never ticked) instead of a missing chemical.
-- Not provable synthetically: nothing in the contract is blocked, but real label PDFs are not fetched (the link is
-- only stored); the size / brand EPA-number links (_epa_find_link's size, brand and legacy-brand legs) and a
-- two-session lock race are proven only in scripts/smoke/prove-cmp2-label-corrections-real-schema.mjs. The functions
-- take no actor parameter, so there is no forged-actor probe.
DO $smoke$
DECLARE
  v_admin uuid;
  v_rep uuid;
  v_wrong uuid;
  v_wrong_role text;
  v_tag text := substr(md5(clock_timestamp()::text || random()::text), 1, 10);
  v_num text;
  v_url text;
  v_parent uuid := gen_random_uuid();
  v_parent2 uuid := gen_random_uuid();
  v_acid uuid;
  v_salt uuid;
  v_beta uuid;
  v_other uuid;
  v_row_acid uuid;
  v_row_beta uuid;
  v_row_salt uuid;
  v_acid_name text;
  v_corr jsonb;
  v_pv jsonb;
  v_save jsonb;
  v_again jsonb;
  v_items jsonb;
  v_item jsonb;
  v_key text;
  v_reason text;
  v_ver bigint;
  v_n bigint;
  v_txt text;
  v_rec record;
BEGIN
  -- Real actors.
  SELECT id INTO v_admin FROM public.profiles WHERE role = 'admin' AND is_active = true ORDER BY created_at LIMIT 1;
  SELECT id INTO v_rep FROM public.profiles WHERE role = 'sales_rep' AND is_active = true ORDER BY created_at LIMIT 1;
  SELECT id, role INTO v_wrong, v_wrong_role FROM public.profiles
   WHERE is_active = true AND role IN ('driver', 'applicator')
   ORDER BY CASE role WHEN 'driver' THEN 0 ELSE 1 END, created_at LIMIT 1;
  IF v_admin IS NULL OR v_rep IS NULL OR v_wrong IS NULL THEN
    RAISE EXCEPTION 'SMOKE_SETUP: need an active admin, an active sales rep and an active driver or applicator (admin %, rep %, driver/applicator %)',
      v_admin, v_rep, v_wrong;
  END IF;

  -- Catalog: grants, the new column and its check.
  IF has_function_privilege('anon', 'public.preview_parent_label_correction(uuid,jsonb,text,text)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.correct_parent_chemistry_from_label(uuid,bigint,text,jsonb,text,text,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: anon can execute a label-correction RPC';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.preview_parent_label_correction(uuid,jsonb,text,text)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.correct_parent_chemistry_from_label(uuid,bigint,text,jsonb,text,text,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: authenticated cannot execute a label-correction RPC';
  END IF;
  IF has_function_privilege('authenticated', 'public._apply_label_correction(uuid,jsonb,text,text,text)', 'EXECUTE')
     OR has_function_privilege('anon', 'public._apply_label_correction(uuid,jsonb,text,text,text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public._label_correction_fingerprint(uuid,jsonb,text,text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public._epa_proposal_items(uuid,text,jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a private label-correction helper is callable by an app role';
  END IF;
  SELECT count(*) INTO v_n FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'product_parent_ingredients' AND column_name = 'replaced_by_row_id';
  IF v_n <> 1 OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.product_parent_ingredients'::regclass
                              AND conname = 'product_parent_ingredients_replaced_only_retired') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: replaced_by_row_id or its retired-only check is missing';
  END IF;

  -- Fixtures, as owner, before any claims exist. An EPA number no live registration uses.
  LOOP
    v_num := (900000 + floor(random() * 99999))::int::text || '-' || (1 + floor(random() * 9998))::int::text;
    EXIT WHEN NOT EXISTS (SELECT 1 FROM public.epa_registrations WHERE epa_registration = v_num);
  END LOOP;
  v_url := 'https://www3.epa.gov/pesticides/chem_search/ppls/smoke-' || v_tag || '.pdf';
  v_acid_name := '[SMOKE] Acid ' || v_tag;
  INSERT INTO public.epa_registrations (epa_registration, registration_status, rup_status, created_by, updated_by)
    VALUES (v_num, 'unknown', 'no', v_admin, v_admin);
  INSERT INTO public.product_parents (id, name, product_form, formulation_type, generic_epa_registration, is_active, created_by, updated_by)
    VALUES (v_parent, '[SMOKE] Label parent ' || v_tag, 'liquid', 'SL', v_num, true, v_admin, v_admin),
           (v_parent2, '[SMOKE] Label parent no EPA ' || v_tag, 'liquid', 'SL', NULL, true, v_admin, v_admin);
  INSERT INTO public.product_parent_chemistry_state (parent_id, chemistry_version, updated_by)
    VALUES (v_parent, 1, v_admin), (v_parent2, 1, v_admin);
  -- The acid, a salt of it (0.741 acid equivalent), an unrelated chemical on the product, and one off the product.
  INSERT INTO public.active_ingredients (name, cas, is_parent_form, created_by, updated_by)
    VALUES (v_acid_name, NULL, true, v_admin, v_admin) RETURNING id INTO v_acid;
  INSERT INTO public.active_ingredients (name, cas, canonical_ingredient_id, canonical_fraction, fraction_basis, is_parent_form, created_by, updated_by)
    VALUES ('[SMOKE] Acid salt ' || v_tag, NULL, v_acid, 0.741, 'acid_equivalent', false, v_admin, v_admin) RETURNING id INTO v_salt;
  INSERT INTO public.active_ingredients (name, cas, is_parent_form, created_by, updated_by)
    VALUES ('[SMOKE] Beta ' || v_tag, NULL, false, v_admin, v_admin) RETURNING id INTO v_beta;
  INSERT INTO public.active_ingredients (name, cas, is_parent_form, created_by, updated_by)
    VALUES ('[SMOKE] Other ' || v_tag, NULL, false, v_admin, v_admin) RETURNING id INTO v_other;
  -- Rows as the EPA import stored them: label percentages against the plain records.
  INSERT INTO public.product_parent_ingredients (parent_id, ingredient_id, strength_value, strength_unit, strength_basis, source, source_note, created_by, updated_by)
    VALUES (v_parent, v_acid, 53.8, 'pct_ww', 'active_ingredient', 'epa_lookup', 'EPA lookup of ' || v_num, v_admin, v_admin) RETURNING id INTO v_row_acid;
  INSERT INTO public.product_parent_ingredients (parent_id, ingredient_id, strength_value, strength_unit, strength_basis, source, source_note, created_by, updated_by)
    VALUES (v_parent, v_beta, 2.05, 'pct_ww', 'active_ingredient', 'epa_lookup', 'EPA lookup of ' || v_num, v_admin, v_admin) RETURNING id INTO v_row_beta;
  INSERT INTO public.product_parent_modes_of_action (parent_id, ingredient_id, scheme, group_code, source, created_by, updated_by)
    VALUES (v_parent, v_acid, 'HRAC', '9', 'epa_lookup', v_admin, v_admin);
  -- Hard stop: the writers below may only ever see these two invented parents.
  IF (SELECT count(*) FROM public.product_parents WHERE id IN (v_parent, v_parent2) AND name LIKE '[SMOKE]%') <> 2 THEN
    RAISE EXCEPTION 'SMOKE_SETUP: the label-correction fixtures are not the invented [SMOKE] parents';
  END IF;

  v_corr := jsonb_build_array(
    jsonb_build_object('row_id', v_row_acid, 'ingredient_id', v_salt, 'strength_value', 5.4, 'strength_unit', 'lb_per_gal', 'strength_basis', 'acid_equivalent'),
    jsonb_build_object('row_id', v_row_beta, 'ingredient_id', v_beta, 'strength_value', 0.209, 'strength_unit', 'lb_per_gal', 'strength_basis', 'active_ingredient'));
  v_key := 'smoke-label-save-' || v_tag;
  v_reason := 'Label states it ' || v_tag;

  EXECUTE 'SET LOCAL ROLE authenticated';

  -- A1/A2: no claims, then anon-key claims -> AUTH_REQUIRED on both RPCs.
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  BEGIN
    PERFORM public.preview_parent_label_correction(v_parent, v_corr, v_num, v_url);
    RAISE EXCEPTION 'SMOKE_FAIL: A1 no-claims preview was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'AUTH_REQUIRED%' THEN RAISE EXCEPTION 'SMOKE_FAIL: A1 expected AUTH_REQUIRED, got: %', SQLERRM; END IF;
  END;
  BEGIN
    PERFORM public.correct_parent_chemistry_from_label(v_parent, 1, 'x', v_corr, v_num, v_url, v_reason, 'smoke-label-noauth-' || v_tag);
    RAISE EXCEPTION 'SMOKE_FAIL: A1 no-claims save was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'AUTH_REQUIRED%' THEN RAISE EXCEPTION 'SMOKE_FAIL: A1 expected AUTH_REQUIRED, got: %', SQLERRM; END IF;
  END;
  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  BEGIN
    PERFORM public.preview_parent_label_correction(v_parent, v_corr, v_num, v_url);
    RAISE EXCEPTION 'SMOKE_FAIL: A2 anon-claims preview was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'AUTH_REQUIRED%' THEN RAISE EXCEPTION 'SMOKE_FAIL: A2 expected AUTH_REQUIRED, got: %', SQLERRM; END IF;
  END;
  BEGIN
    PERFORM public.correct_parent_chemistry_from_label(v_parent, 1, 'x', v_corr, v_num, v_url, v_reason, 'smoke-label-anon-' || v_tag);
    RAISE EXCEPTION 'SMOKE_FAIL: A2 anon-claims save was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'AUTH_REQUIRED%' THEN RAISE EXCEPTION 'SMOKE_FAIL: A2 expected AUTH_REQUIRED, got: %', SQLERRM; END IF;
  END;

  -- A3: an active sales rep -> ADMIN_REQUIRED.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  BEGIN
    PERFORM public.preview_parent_label_correction(v_parent, v_corr, v_num, v_url);
    RAISE EXCEPTION 'SMOKE_FAIL: A3 sales-rep preview was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'ADMIN_REQUIRED%' THEN RAISE EXCEPTION 'SMOKE_FAIL: A3 expected ADMIN_REQUIRED, got: %', SQLERRM; END IF;
  END;
  BEGIN
    PERFORM public.correct_parent_chemistry_from_label(v_parent, 1, 'x', v_corr, v_num, v_url, v_reason, 'smoke-label-rep-' || v_tag);
    RAISE EXCEPTION 'SMOKE_FAIL: A3 sales-rep save was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'ADMIN_REQUIRED%' THEN RAISE EXCEPTION 'SMOKE_FAIL: A3 expected ADMIN_REQUIRED, got: %', SQLERRM; END IF;
  END;

  -- A4: an active driver / applicator -> ADMIN_REQUIRED.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_wrong, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_wrong::text, true);
  BEGIN
    PERFORM public.preview_parent_label_correction(v_parent, v_corr, v_num, v_url);
    RAISE EXCEPTION 'SMOKE_FAIL: A4 % preview was ALLOWED', v_wrong_role;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'ADMIN_REQUIRED%' THEN RAISE EXCEPTION 'SMOKE_FAIL: A4 expected ADMIN_REQUIRED, got: %', SQLERRM; END IF;
  END;
  BEGIN
    PERFORM public.correct_parent_chemistry_from_label(v_parent, 1, 'x', v_corr, v_num, v_url, v_reason, 'smoke-label-drv-' || v_tag);
    RAISE EXCEPTION 'SMOKE_FAIL: A4 % save was ALLOWED', v_wrong_role;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'ADMIN_REQUIRED%' THEN RAISE EXCEPTION 'SMOKE_FAIL: A4 expected ADMIN_REQUIRED, got: %', SQLERRM; END IF;
  END;

  -- Admin from here. A5: a save with no key is refused before any write.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  BEGIN
    PERFORM public.correct_parent_chemistry_from_label(v_parent, 1, 'x', v_corr, v_num, v_url, v_reason, NULL);
    RAISE EXCEPTION 'SMOKE_FAIL: A5 a save with no idempotency key was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'IDEMPOTENCY_KEY_REQUIRED%' THEN RAISE EXCEPTION 'SMOKE_FAIL: A5 expected IDEMPOTENCY_KEY_REQUIRED, got: %', SQLERRM; END IF;
  END;
  BEGIN
    PERFORM public.preview_parent_label_correction(gen_random_uuid(), v_corr, v_num, v_url);
    RAISE EXCEPTION 'SMOKE_FAIL: a preview of an unknown parent was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'PRODUCT_PARENT_NOT_FOUND%' THEN RAISE EXCEPTION 'SMOKE_FAIL: unknown parent expected PRODUCT_PARENT_NOT_FOUND, got: %', SQLERRM; END IF;
  END;

  -- The probes so far wrote nothing.
  EXECUTE 'RESET ROLE';
  SELECT chemistry_version INTO v_ver FROM public.product_parent_chemistry_state WHERE parent_id = v_parent;
  SELECT count(*) INTO v_n FROM public.product_chemistry_events WHERE parent_id = v_parent;
  IF v_ver <> 1 OR v_n <> 0 OR EXISTS (SELECT 1 FROM public.idempotency_keys WHERE idempotency_key LIKE 'smoke-label-%' || v_tag) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the rejected probes wrote something (version %, events %)', v_ver, v_n;
  END IF;
  EXECUTE 'SET LOCAL ROLE authenticated';

  -- B1: a good preview. No writes; before / after; a fingerprint.
  v_pv := public.preview_parent_label_correction(v_parent, v_corr, v_num, v_url);
  IF v_pv ->> 'refusal' IS NOT NULL OR v_pv ->> 'preview_fingerprint' IS NULL OR v_pv -> 'after' IS NULL OR v_pv -> 'before' IS NULL OR (v_pv ->> 'chemistry_version')::bigint <> 1
     OR jsonb_array_length(v_pv -> 'before' -> 'ingredients') <> 2 OR jsonb_array_length(v_pv -> 'after' -> 'ingredients') <> 2
     OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_pv -> 'after' -> 'ingredients') e WHERE e ->> 'ingredient_id' = v_salt::text)
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(v_pv -> 'after' -> 'ingredients') e WHERE e ->> 'ingredient_id' = v_acid::text) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the preview of a good correction is wrong: %', v_pv;
  END IF;
  EXECUTE 'RESET ROLE';
  SELECT chemistry_version INTO v_ver FROM public.product_parent_chemistry_state WHERE parent_id = v_parent;
  SELECT count(*) INTO v_n FROM public.product_parent_ingredients WHERE parent_id = v_parent;
  IF v_ver <> 1 OR v_n <> 2 OR (SELECT status FROM public.product_parent_ingredients WHERE id = v_row_acid) <> 'active' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the preview changed the product (version %, ingredient rows %)', v_ver, v_n;
  END IF;
  EXECUTE 'SET LOCAL ROLE authenticated';

  -- B2: preview refusals come back as `refusal`, with no fingerprint.
  v_item := public.preview_parent_label_correction(v_parent, v_corr, v_num, 'ftp://not-a-label');
  IF COALESCE(v_item ->> 'refusal', '') NOT LIKE 'LABEL_LINK_REQUIRED%' OR v_item ->> 'preview_fingerprint' IS NOT NULL THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a bad label link should be refused LABEL_LINK_REQUIRED with no fingerprint: %', v_item;
  END IF;
  v_item := public.preview_parent_label_correction(v_parent, v_corr, '999999-9998', v_url);
  IF COALESCE(v_item ->> 'refusal', '') NOT LIKE 'LABEL_REGISTRATION_NOT_ON_PRODUCT%' OR v_item ->> 'preview_fingerprint' IS NOT NULL THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a registration not on the product should be refused: %', v_item;
  END IF;
  v_item := public.preview_parent_label_correction(v_parent, jsonb_build_array(
    jsonb_build_object('row_id', v_row_acid, 'ingredient_id', v_other, 'strength_value', 5.4, 'strength_unit', 'lb_per_gal', 'strength_basis', 'active_ingredient')),
    v_num, v_url);
  IF COALESCE(v_item ->> 'refusal', '') NOT LIKE 'LABEL_FORM_NOT_SAME_CHEMICAL%' OR v_item ->> 'preview_fingerprint' IS NOT NULL THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a form of a different chemical should be refused: %', v_item;
  END IF;
  v_item := public.preview_parent_label_correction(v_parent, jsonb_build_array(
    jsonb_build_object('row_id', v_row_acid, 'ingredient_id', v_acid, 'strength_value', NULL::numeric, 'strength_unit', 'lb_per_gal', 'strength_basis', 'active_ingredient')),
    v_num, v_url);
  IF COALESCE(v_item ->> 'refusal', '') NOT LIKE 'LABEL_STRENGTH_REQUIRED%' OR v_item ->> 'preview_fingerprint' IS NOT NULL THEN
    RAISE EXCEPTION 'SMOKE_FAIL: an unknown strength should be refused LABEL_STRENGTH_REQUIRED: %', v_item;
  END IF;
  v_item := public.preview_parent_label_correction(v_parent, '[]'::jsonb, v_num, v_url);
  IF COALESCE(v_item ->> 'refusal', '') NOT LIKE 'CHEMISTRY_EMPTY%' OR v_item ->> 'preview_fingerprint' IS NOT NULL THEN
    RAISE EXCEPTION 'SMOKE_FAIL: an empty correction list should be refused CHEMISTRY_EMPTY: %', v_item;
  END IF;
  v_item := public.preview_parent_label_correction(v_parent2, jsonb_build_array(
    jsonb_build_object('row_id', gen_random_uuid(), 'ingredient_id', v_acid, 'strength_value', 5.4, 'strength_unit', 'lb_per_gal', 'strength_basis', 'active_ingredient')),
    v_num, v_url);
  IF COALESCE(v_item ->> 'refusal', '') NOT LIKE 'LABEL_CORRECTION_NOT_EPA%' OR v_item ->> 'preview_fingerprint' IS NOT NULL THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a product with no EPA number should be refused LABEL_CORRECTION_NOT_EPA: %', v_item;
  END IF;

  -- C: save refusals, each writing nothing.
  BEGIN
    PERFORM public.correct_parent_chemistry_from_label(v_parent, 0, v_pv ->> 'preview_fingerprint', v_corr, v_num, v_url, v_reason, 'smoke-label-stale-' || v_tag);
    RAISE EXCEPTION 'SMOKE_FAIL: C1 a stale chemistry version was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'CHEMISTRY_STALE%' THEN RAISE EXCEPTION 'SMOKE_FAIL: C1 expected CHEMISTRY_STALE, got: %', SQLERRM; END IF;
  END;
  BEGIN
    PERFORM public.correct_parent_chemistry_from_label(v_parent, 1, 'not-the-fingerprint', v_corr, v_num, v_url, v_reason, 'smoke-label-fp-' || v_tag);
    RAISE EXCEPTION 'SMOKE_FAIL: C2 a wrong fingerprint was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'CHEMISTRY_PREVIEW_CHANGED%' THEN RAISE EXCEPTION 'SMOKE_FAIL: C2 expected CHEMISTRY_PREVIEW_CHANGED, got: %', SQLERRM; END IF;
  END;
  BEGIN
    -- The link is part of what the admin confirmed in the preview.
    PERFORM public.correct_parent_chemistry_from_label(v_parent, 1, v_pv ->> 'preview_fingerprint', v_corr, v_num, v_url || '?other', v_reason, 'smoke-label-url-' || v_tag);
    RAISE EXCEPTION 'SMOKE_FAIL: C3 a link other than the previewed one was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'CHEMISTRY_PREVIEW_CHANGED%' THEN RAISE EXCEPTION 'SMOKE_FAIL: C3 expected CHEMISTRY_PREVIEW_CHANGED, got: %', SQLERRM; END IF;
  END;
  BEGIN
    PERFORM public.correct_parent_chemistry_from_label(v_parent, 1, v_pv ->> 'preview_fingerprint', v_corr, v_num, v_url, '   ', 'smoke-label-reason-' || v_tag);
    RAISE EXCEPTION 'SMOKE_FAIL: C4 a blank reason was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'REASON_REQUIRED%' THEN RAISE EXCEPTION 'SMOKE_FAIL: C4 expected REASON_REQUIRED, got: %', SQLERRM; END IF;
  END;
  EXECUTE 'RESET ROLE';
  SELECT chemistry_version INTO v_ver FROM public.product_parent_chemistry_state WHERE parent_id = v_parent;
  SELECT count(*) INTO v_n FROM public.product_chemistry_events WHERE parent_id = v_parent;
  IF v_ver <> 1 OR v_n <> 0 OR EXISTS (SELECT 1 FROM public.idempotency_keys WHERE idempotency_key LIKE 'smoke-label-%' || v_tag) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a refused save wrote something (version %, events %)', v_ver, v_n;
  END IF;
  EXECUTE 'SET LOCAL ROLE authenticated';

  -- D: the save, then the same key again.
  v_save := public.correct_parent_chemistry_from_label(v_parent, 1, v_pv ->> 'preview_fingerprint', v_corr, v_num, v_url, v_reason, v_key);
  IF (v_save ->> 'changed')::boolean IS NOT TRUE OR (v_save ->> 'chemistry_version')::bigint <> 2 OR v_save ->> 'event_id' IS NULL
     OR (v_save ->> 'parent_id')::uuid <> v_parent THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the save result is wrong: %', v_save;
  END IF;
  v_again := public.correct_parent_chemistry_from_label(v_parent, 1, v_pv ->> 'preview_fingerprint', v_corr, v_num, v_url, v_reason, v_key);
  IF v_again IS DISTINCT FROM v_save THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a same-key retry did not return the same result: % / %', v_save, v_again;
  END IF;
  BEGIN
    PERFORM public.correct_parent_chemistry_from_label(v_parent, 1, v_pv ->> 'preview_fingerprint', v_corr, v_num, v_url, v_reason || ' changed', v_key);
    RAISE EXCEPTION 'SMOKE_FAIL: D1 the same key with another reason was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'IDEMPOTENCY_PAYLOAD_MISMATCH%' THEN RAISE EXCEPTION 'SMOKE_FAIL: D1 expected IDEMPOTENCY_PAYLOAD_MISMATCH, got: %', SQLERRM; END IF;
  END;

  -- E: what the save wrote, read as owner.
  EXECUTE 'RESET ROLE';
  SELECT chemistry_version INTO v_ver FROM public.product_parent_chemistry_state WHERE parent_id = v_parent;
  IF v_ver <> 2 THEN RAISE EXCEPTION 'SMOKE_FAIL: the chemistry version should be 2 after one save and one replay, got %', v_ver; END IF;
  SELECT * INTO v_rec FROM public.product_parent_ingredients WHERE id = v_row_acid;
  SELECT id INTO v_row_salt FROM public.product_parent_ingredients
   WHERE parent_id = v_parent AND ingredient_id = v_salt AND status = 'active';
  IF v_rec.status <> 'retired' OR v_row_salt IS NULL OR v_rec.replaced_by_row_id IS DISTINCT FROM v_row_salt THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the acid row should be retired and point at the new salt row (status %, replaced_by %, salt row %)',
      v_rec.status, v_rec.replaced_by_row_id, v_row_salt;
  END IF;
  SELECT * INTO v_rec FROM public.product_parent_ingredients WHERE id = v_row_salt;
  IF v_rec.strength_value <> 5.4 OR v_rec.strength_unit <> 'lb_per_gal' OR v_rec.strength_basis <> 'acid_equivalent'
     OR v_rec.source <> 'label' OR v_rec.source_note IS DISTINCT FROM v_url THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the new salt row is wrong: %', to_jsonb(v_rec);
  END IF;
  SELECT * INTO v_rec FROM public.product_parent_ingredients WHERE id = v_row_beta;
  IF v_rec.status <> 'active' OR v_rec.strength_value <> 0.209 OR v_rec.strength_unit <> 'lb_per_gal'
     OR v_rec.strength_basis <> 'active_ingredient' OR v_rec.source <> 'label' OR v_rec.source_note IS DISTINCT FROM v_url
     OR v_rec.row_version <> 2 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the in-place strength fix is wrong: %', to_jsonb(v_rec);
  END IF;
  SELECT count(*) INTO v_n FROM public.product_parent_modes_of_action
   WHERE parent_id = v_parent AND ingredient_id = v_acid AND status = 'active';
  IF v_n <> 0 THEN RAISE EXCEPTION 'SMOKE_FAIL: the acid kept % active mode(s) of action after the move', v_n; END IF;
  SELECT count(*) INTO v_n FROM public.product_parent_modes_of_action
   WHERE parent_id = v_parent AND ingredient_id = v_salt AND status = 'active' AND scheme = 'HRAC' AND group_code = '9' AND source = 'typed';
  IF v_n <> 1 THEN RAISE EXCEPTION 'SMOKE_FAIL: the salt should carry the mode of action as typed (found %)', v_n; END IF;
  SELECT count(*) INTO v_n FROM public.product_chemistry_events WHERE parent_id = v_parent;
  SELECT * INTO v_rec FROM public.product_chemistry_events WHERE parent_id = v_parent ORDER BY id DESC LIMIT 1;
  IF v_n <> 1 OR v_rec.event_type <> 'corrected' OR v_rec.chemistry_version <> 2 OR v_rec.evidence IS DISTINCT FROM v_url
     OR v_rec.reason IS DISTINCT FROM v_reason OR v_rec.changed_by <> v_admin
     OR v_rec.after_values ->> 'source_path' IS DISTINCT FROM 'label'
     OR v_rec.after_values -> 'label_correction' ->> 'epa_registration' IS DISTINCT FROM v_num
     OR jsonb_array_length(v_rec.after_values -> 'label_correction' -> 'moves') <> 1
     OR (v_rec.after_values -> 'label_correction' -> 'moves' -> 0 ->> 'from_row_id')::uuid IS DISTINCT FROM v_row_acid
     OR (v_rec.after_values -> 'label_correction' -> 'moves' -> 0 ->> 'to_row_id')::uuid IS DISTINCT FROM v_row_salt THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the chemistry event is wrong (% events): %', v_n, to_jsonb(v_rec);
  END IF;
  SELECT count(*) INTO v_n FROM public.idempotency_keys WHERE idempotency_key = v_key AND operation = 'correct_parent_chemistry_from_label';
  IF v_n <> 1 THEN RAISE EXCEPTION 'SMOKE_FAIL: expected one idempotency receipt for the save, found %', v_n; END IF;

  -- F: after the move, repeats and the EPA sorter.
  EXECUTE 'SET LOCAL ROLE authenticated';
  v_item := public.preview_parent_label_correction(v_parent, jsonb_build_array(
    jsonb_build_object('row_id', v_row_beta, 'ingredient_id', v_beta, 'strength_value', 0.209, 'strength_unit', 'lb_per_gal', 'strength_basis', 'active_ingredient')),
    v_num, v_url);
  IF COALESCE(v_item ->> 'refusal', '') NOT LIKE 'CHEMISTRY_NO_CHANGE%' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: repeating a saved correction should be refused CHEMISTRY_NO_CHANGE: %', v_item;
  END IF;
  v_item := public.preview_parent_label_correction(v_parent, jsonb_build_array(
    jsonb_build_object('row_id', v_row_acid, 'ingredient_id', v_acid, 'strength_value', 5.4, 'strength_unit', 'lb_per_gal', 'strength_basis', 'active_ingredient')),
    v_num, v_url);
  IF COALESCE(v_item ->> 'refusal', '') NOT LIKE 'CHEMISTRY_ROW_NOT_FOUND%' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the retired acid row should be refused CHEMISTRY_ROW_NOT_FOUND: %', v_item;
  END IF;
  EXECUTE 'RESET ROLE';
  -- EPA still lists the plain acid by name (this fixture has no CAS): the sorter matches it to the replacing salt row.
  v_items := public._epa_proposal_items(v_parent, v_num, jsonb_build_object('label', '{}'::jsonb, 'ingredients', jsonb_build_array(
    jsonb_build_object('key', 'k0', 'name', v_acid_name, 'cas', NULL, 'strength', 53.8, 'conflict', false, 'ambiguous', false, 'cas_note', NULL))));
  SELECT e INTO v_item FROM jsonb_array_elements(v_items) e WHERE e ->> 'item_id' = 'ing:k0';
  IF v_item IS NULL OR v_item ->> 'class' IS DISTINCT FROM 'differs_identity' OR (v_item ->> 'accept_default')::boolean IS NOT FALSE
     OR (v_item -> 'current' ->> 'id')::uuid IS DISTINCT FROM v_row_salt THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the sorter should show the plain-acid entry as differs_identity on the salt row: %', v_item;
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_items) e WHERE e ->> 'class' = 'add' OR e ->> 'class' = 'add_name_only') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the sorter offered the replaced chemical as an add: %', v_items;
  END IF;

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK';
END
$smoke$;
