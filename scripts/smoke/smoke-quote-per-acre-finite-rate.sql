-- Save each case as a new draft. All products, customers and quotes roll back.
DO $smoke$
DECLARE
  v_admin uuid;
  v_customer uuid;
  v_product uuid;
  v_tag text := substr(gen_random_uuid()::text, 1, 8);
  v_preview jsonb;
  v_result jsonb;
  v_case record;
  v_line record;
BEGIN
  SELECT id INTO STRICT v_admin FROM public.profiles
   WHERE role = 'admin' AND is_active ORDER BY id LIMIT 1;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);

  INSERT INTO public.customers (farm_name)
  VALUES ('[SMOKE] Finite Farm ' || v_tag) RETURNING id INTO v_customer;
  INSERT INTO public.products (product_name, unit_size, product_form, inventory_unit)
  VALUES ('[SMOKE] Finite Liquid ' || v_tag, 'gal', 'liquid', 'Gal') RETURNING id INTO v_product;

  -- $12.80 cost at 20 percent margin gives $16 per gallon at tier 1.
  v_preview := public.preview_product_pricing_changes('product_page', NULL,
    jsonb_build_array(jsonb_build_object(
      'product_id', v_product, 'row_version', (SELECT pricing_version FROM public.products WHERE id = v_product),
      'pricing_mode', 'margin_driven', 'new_cost', '12.80',
      'tier1_margin_percent', '20', 'tier2_margin_percent', '25', 'tier3_margin_percent', '30',
      'change_reason', 'Rollback smoke finite rate fixture')),
    v_admin, 'smk-finite-preview-' || v_tag);
  PERFORM public.apply_product_pricing_change_set((v_preview->>'change_set_id')::uuid,
    v_preview->>'request_fingerprint', v_admin, 'smk-finite-apply-' || v_tag);

  FOR v_case IN
    SELECT * FROM (VALUES
      ('nan',      'NaN'::numeric,       1, NULL, NULL),
      ('inf',      'Infinity'::numeric,  1, NULL, NULL),
      ('neginf',   '-Infinity'::numeric, 1, NULL, NULL),
      ('blank',    NULL,                 1, NULL, NULL),
      ('zero',     0,                    1, NULL, NULL),
      ('negative', -1,                   1, NULL, NULL),
      ('typed',    8,                    1, 8.00, 1.00),
      -- 766.4 acres at 8 fl oz needs 47.9 gal, rounded up to 50 gal for purchase.
      ('rounded',  8,                766.4, 8.00, 1.00)
    ) AS cases(label, rate, acres, expected_oz, expected_price)
  LOOP
    v_result := public.save_quote(NULL, jsonb_build_object(
        'quote_number', '[SMOKE] FR-' || v_case.label || '-' || v_tag, 'customer_id', v_customer,
        'status', 'draft', 'tier', 1, 'commission_split', '{"splits": []}'::jsonb),
      jsonb_build_array(jsonb_build_object('section_name', 'Products', 'sort_order', 0,
        'items', jsonb_build_array(jsonb_build_object(
          'client_key', 'line', 'product_id', v_product, 'sort_order', 0,
          'calc_mode', 'units_direct', 'total_units_needed', 50, 'unit_size', 'gal',
          'price_per_unit', 16, 'current_cost', 12.80, 'acres', v_case.acres,
          'actual_rate', v_case.rate, 'rate_unit', 'fl oz')))),
      v_admin, 'smk-finite-save-' || v_case.label || '-' || v_tag);

    SELECT actual_rate, oz_per_acre, price_per_acre, total_units_needed, price_per_unit, total_price
      INTO STRICT v_line FROM public.quote_items
     WHERE quote_id = (v_result->>'quote_id')::uuid AND product_id = v_product;
    IF v_line.actual_rate IS DISTINCT FROM v_case.rate
       OR v_line.oz_per_acre IS DISTINCT FROM v_case.expected_oz
       OR v_line.price_per_acre IS DISTINCT FROM v_case.expected_price
       OR v_line.total_units_needed IS DISTINCT FROM 50
       OR v_line.price_per_unit IS DISTINCT FROM 16
       OR v_line.total_price IS DISTINCT FROM 800 THEN
      RAISE EXCEPTION 'Unexpected saved quote line for %: %', v_case.label, v_line;
    END IF;
  END LOOP;

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK';
END
$smoke$;
