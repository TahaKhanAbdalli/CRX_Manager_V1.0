-- Only synthetic parents and ingredients. The full package and pricing fixtures
-- and simultaneous admin sessions run in the companion disposable Docker proof.
DO $smoke$
DECLARE
  v_admin uuid;
  v_rep uuid;
  v_parent uuid := gen_random_uuid();
  v_acid uuid := gen_random_uuid();
  v_key text := 'cmp-smoke-' || gen_random_uuid();
  v_impact jsonb;
  v_result jsonb;
  v_repeat jsonb;
BEGIN
  SELECT id INTO v_admin FROM public.profiles WHERE role = 'admin' AND is_active
    AND NOT ('brand-vs-generic' = ANY(coalesce(denied_pages, '{}'::text[]))) LIMIT 1;
  SELECT id INTO v_rep FROM public.profiles WHERE role = 'sales_rep' AND is_active
    AND NOT ('brand-vs-generic' = ANY(coalesce(denied_pages, '{}'::text[]))) LIMIT 1;
  IF v_admin IS NULL OR v_rep IS NULL THEN RAISE EXCEPTION 'SMOKE_SETUP: admin and allowed rep required'; END IF;

  INSERT INTO public.product_parents (id, name, product_form, formulation_type, is_active, created_by, updated_by)
  VALUES (v_parent, '[SMOKE] ' || v_key, 'liquid', 'SL', true, v_admin, v_admin);
  INSERT INTO public.active_ingredients (id, name, is_parent_form, created_by, updated_by)
  VALUES (v_acid, '[SMOKE] ' || v_key, true, v_admin, v_admin);
  v_impact := public._cmp_impact(v_parent);

  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role','authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  v_result := public.set_cmp_generic_parent(v_parent, true, v_impact, 1, v_key);
  v_repeat := public.set_cmp_generic_parent(v_parent, true, v_impact, 1, v_key);
  IF v_result IS DISTINCT FROM v_repeat OR v_result->>'row_version' IS DISTINCT FROM '2' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: first confirmation or replay failed';
  END IF;
  IF NOT EXISTS (SELECT FROM jsonb_array_elements(public.list_cmp_reference_generics()->'generic_parents') p
                  WHERE p->>'parent_id' = v_parent::text AND p->>'enabled' = 'true') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: management read missed the approved parent';
  END IF;
  PERFORM public.set_cmp_generic_parent(v_parent, false, v_impact, 2, v_key || '-undo');
  v_result := public.set_cmp_reference_generic(v_acid, NULL, NULL, 1, v_key || '-clear');
  IF v_result->>'changed' IS DISTINCT FROM 'false' THEN RAISE EXCEPTION 'SMOKE_FAIL: empty reference changed'; END IF;
  PERFORM public.set_cmp_copy(v_parent, 'suppressed', NULL, NULL, 1, v_key || '-suppress');
  PERFORM public.set_cmp_copy(v_parent, 'automatic', NULL, NULL, 2, v_key || '-auto');

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role','authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  IF jsonb_typeof(public.list_cmp_options()->'brands') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: picker unavailable';
  END IF;
  v_result := public.get_brand_vs_generic(ARRAY[v_parent], NULL, 1);
  IF v_result->>'is_admin' IS DISTINCT FROM 'false' OR v_result->'rows' IS DISTINCT FROM '[]'::jsonb THEN
    RAISE EXCEPTION 'SMOKE_FAIL: no sellable size should produce a comparison';
  END IF;
  BEGIN
    PERFORM public.set_cmp_generic_parent(v_parent, true, v_impact, 1, v_key);
    RAISE EXCEPTION 'SMOKE_FAIL: rep replay accepted';
  EXCEPTION WHEN insufficient_privilege THEN
    IF SQLERRM <> 'CMP_ACCESS_DENIED' THEN RAISE; END IF;
  END;
  RESET ROLE;
  IF EXISTS (SELECT FROM public.activity_feed WHERE related_entity_id = v_parent AND event_type LIKE 'cmp_%') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: choice history in shared activity';
  END IF;
  IF (SELECT count(*) FROM public.cmp_choice_history WHERE related_entity_id = v_parent
       AND performed_by = v_admin AND event_type IN ('cmp_generic_parent','cmp_copy')) <> 4 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: expected four logged changes';
  END IF;
  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK';
END;
$smoke$;
