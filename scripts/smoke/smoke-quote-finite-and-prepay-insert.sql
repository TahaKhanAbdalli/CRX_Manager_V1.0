-- 20270429100200 (release v0.5.0 apply review fix-forward). Invented customer, product and unit; a real active admin.
-- Quote: a rate x acres line whose stock unit has factor 0 and whose rate is NaN or Infinity is refused (before the
--   fix it saved oz/acre as NaN or Infinity); a finite rate on the same line still saves; a direct write of a
--   non-finite $/acre is refused.
-- Prepay: no INSERT policy is left on prepay_credits, a signed-in admin cannot insert a credit directly, and the
--   prepay check split writer still creates one. Terminal rollback.
DO $smoke$
DECLARE
  v_admin uuid;
  v_customer uuid;
  v_product uuid;
  v_tag text := substr(gen_random_uuid()::text, 1, 8);
  v_preview jsonb;
  v_result jsonb;
  v_line record;
BEGIN
  SELECT id INTO v_admin FROM public.profiles WHERE role = 'admin' AND is_active ORDER BY created_at, id LIMIT 1;
  IF v_admin IS NULL THEN RAISE EXCEPTION 'SMOKE_FAIL: active admin required'; END IF;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);

  INSERT INTO public.unit_conversions (unit, factor_oz, unit_type) VALUES ('SmkZero' || v_tag, 0, 'dry');
  INSERT INTO public.customers (farm_name) VALUES ('[SMOKE] Finite Acre Farm ' || v_tag) RETURNING id INTO v_customer;
  INSERT INTO public.products (product_name, unit_size, product_form, inventory_unit)
  VALUES ('[SMOKE] Zero Factor Dry ' || v_tag, 'SmkZero' || v_tag, 'dry', 'SmkZero' || v_tag) RETURNING id INTO v_product;
  v_preview := public.preview_product_pricing_changes('product_page', NULL,
    jsonb_build_array(jsonb_build_object(
      'product_id', v_product, 'row_version', (SELECT pricing_version FROM public.products WHERE id = v_product),
      'pricing_mode', 'margin_driven', 'new_cost', '12.80',
      'tier1_margin_percent', '20', 'tier2_margin_percent', '25', 'tier3_margin_percent', '30',
      'change_reason', 'Rollback smoke finite per-acre fixture')),
    v_admin, 'smk-fa-preview-' || v_tag);
  PERFORM public.apply_product_pricing_change_set((v_preview->>'change_set_id')::uuid,
    v_preview->>'request_fingerprint', v_admin, 'smk-fa-apply-' || v_tag);

  -- NaN rate.
  BEGIN
    v_result := public.save_quote(NULL, jsonb_build_object('quote_number', '[SMOKE] FA-nan-' || v_tag,
        'customer_id', v_customer, 'status', 'draft', 'tier', 1, 'commission_split', '{"splits": []}'::jsonb),
      jsonb_build_array(jsonb_build_object('section_name', 'Products', 'sort_order', 0, 'items', jsonb_build_array(
        jsonb_build_object('client_key', 'line', 'product_id', v_product, 'sort_order', 0, 'calc_mode', 'rate_acres',
          'acres', 10, 'actual_rate', 'NaN'::numeric, 'rate_unit', 'Lb', 'price_per_unit', 16, 'current_cost', 12.80)))),
      v_admin, 'smk-fa-nan-' || v_tag);
    SELECT oz_per_acre, price_per_acre INTO v_line FROM public.quote_items WHERE quote_id = (v_result->>'quote_id')::uuid;
    RAISE EXCEPTION 'SMOKE_FAIL: a NaN rate x acres line saved oz/acre % and $/acre %', v_line.oz_per_acre, v_line.price_per_acre;
  EXCEPTION WHEN check_violation THEN
    IF SQLERRM NOT LIKE '%quote_items_oz_per_acre_finite_chk%' THEN RAISE; END IF;
  END;

  -- Infinity rate.
  BEGIN
    v_result := public.save_quote(NULL, jsonb_build_object('quote_number', '[SMOKE] FA-inf-' || v_tag,
        'customer_id', v_customer, 'status', 'draft', 'tier', 1, 'commission_split', '{"splits": []}'::jsonb),
      jsonb_build_array(jsonb_build_object('section_name', 'Products', 'sort_order', 0, 'items', jsonb_build_array(
        jsonb_build_object('client_key', 'line', 'product_id', v_product, 'sort_order', 0, 'calc_mode', 'rate_acres',
          'acres', 10, 'actual_rate', 'Infinity'::numeric, 'rate_unit', 'Lb', 'price_per_unit', 16, 'current_cost', 12.80)))),
      v_admin, 'smk-fa-inf-' || v_tag);
    SELECT oz_per_acre, price_per_acre INTO v_line FROM public.quote_items WHERE quote_id = (v_result->>'quote_id')::uuid;
    RAISE EXCEPTION 'SMOKE_FAIL: an Infinity rate x acres line saved oz/acre % and $/acre %', v_line.oz_per_acre, v_line.price_per_acre;
  EXCEPTION WHEN check_violation THEN
    IF SQLERRM NOT LIKE '%quote_items_oz_per_acre_finite_chk%' THEN RAISE; END IF;
  END;

  -- A finite rate on the same line still saves (8 Lb = 128 oz per acre).
  v_result := public.save_quote(NULL, jsonb_build_object('quote_number', '[SMOKE] FA-ok-' || v_tag,
      'customer_id', v_customer, 'status', 'draft', 'tier', 1, 'commission_split', '{"splits": []}'::jsonb),
    jsonb_build_array(jsonb_build_object('section_name', 'Products', 'sort_order', 0, 'items', jsonb_build_array(
      jsonb_build_object('client_key', 'line', 'product_id', v_product, 'sort_order', 0, 'calc_mode', 'rate_acres',
        'acres', 10, 'actual_rate', 8, 'rate_unit', 'Lb', 'price_per_unit', 16, 'current_cost', 12.80)))),
    v_admin, 'smk-fa-ok-' || v_tag);
  SELECT id, oz_per_acre INTO v_line FROM public.quote_items WHERE quote_id = (v_result->>'quote_id')::uuid;
  IF v_line.oz_per_acre IS DISTINCT FROM 128.00 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the finite line saved oz/acre %', v_line.oz_per_acre;
  END IF;

  -- A non-finite $/acre written any other way is refused too.
  BEGIN
    UPDATE public.quote_items SET price_per_acre = 'NaN'::numeric WHERE id = v_line.id;
    RAISE EXCEPTION 'SMOKE_FAIL: a NaN $/acre was stored';
  EXCEPTION WHEN check_violation THEN
    IF SQLERRM NOT LIKE '%quote_items_price_per_acre_finite_chk%' THEN RAISE; END IF;
  END;

  -- Prepay: no insert policy is left for any role.
  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.prepay_credits'::regclass AND polcmd IN ('a', '*')) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: prepay_credits still has a direct INSERT policy';
  END IF;
  SET LOCAL ROLE authenticated;
  BEGIN
    INSERT INTO public.prepay_credits (customer_id, original_amount_cents, balance_cents, reference_number, source_type)
    VALUES (v_customer, 5000, 5000, 'DIRECT-' || v_tag, 'check');
    RAISE EXCEPTION 'SMOKE_FAIL: a signed-in admin inserted a prepay credit directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- The audited writer still creates the credit.
  v_result := public.create_prepay_check_splits(v_customer, 'SPLIT-' || v_tag, '[{"amount_cents":2500}]', v_admin,
    gen_random_uuid()::text, 2500);
  RESET ROLE;
  IF NOT EXISTS (SELECT FROM public.prepay_credits WHERE customer_id = v_customer AND source_type = 'check'
                    AND reference_number = 'SPLIT-' || v_tag AND original_amount_cents = 2500) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the prepay check split writer did not create the credit';
  END IF;

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK';
END
$smoke$;
