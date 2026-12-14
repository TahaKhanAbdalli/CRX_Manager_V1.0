-- Disposable migrated database only (scripts/smoke/prove-product-stock-split-followups-real-schema.mjs).
-- Proves 20270422210000_product_stock_split_followups.sql (#2998); the final sentinel rolls back every fixture row.
DO $smoke$
DECLARE
  v_admin uuid;
  v_rep uuid;
  v_office uuid;
  v_tag text := substring(replace(gen_random_uuid()::text, '-', '') FROM 1 FOR 8);
  v_p jsonb;
  v_a uuid; v_a_parent uuid;   -- Player + Derecho, 2.5 Gal jug, 100 Gal received
  v_b uuid;                    -- Player only, 2.5 Gal jug, -10 Gal (below zero, history matches)
  v_c uuid;                    -- Player only, 2.5 Gal jug, no stock row
  v_po uuid;
  v_line uuid;
  v_pre jsonb;
  v_k text;
BEGIN
  SELECT id INTO STRICT v_admin FROM public.profiles WHERE role = 'admin' AND is_active LIMIT 1;
  SELECT id INTO STRICT v_rep FROM public.profiles WHERE role = 'sales_rep' AND is_active LIMIT 1;
  SELECT id INTO STRICT v_office FROM public.profiles WHERE role = 'applicator' AND is_active LIMIT 1;

  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM public.admin_update_profile(v_office, 'office', NULL, NULL, NULL, NULL, v_tag || '-office');

  FOREACH v_k IN ARRAY ARRAY['A', 'B', 'C'] LOOP
    v_p := public.create_product_with_parent(
      jsonb_build_object('name', 'Split Followup ' || v_k || ' ' || v_tag, 'product_form', 'liquid', 'category', 'Herbicide'),
      jsonb_build_object('product_name', 'Split Followup ' || v_k || ' ' || v_tag || ' 2.5 gal', 'sku', 'SPLITF-' || v_k || '-' || v_tag,
        'inventory_unit', 'Gal', 'container_size', 2.5, 'container_unit', 'Gal', 'container_type', 'Jug'),
      v_tag || '-product-' || v_k);
    PERFORM public.upsert_parent_brand((v_p->>'parent_id')::uuid, (v_p->>'product_id')::uuid, 'Player', '100-1',
      'Invented Manufacturer', true, NULL, NULL, p_idempotency_key => v_tag || '-brand-' || v_k);
    CASE v_k
      WHEN 'A' THEN v_a := (v_p->>'product_id')::uuid; v_a_parent := (v_p->>'parent_id')::uuid;
      WHEN 'B' THEN v_b := (v_p->>'product_id')::uuid;
      ELSE v_c := (v_p->>'product_id')::uuid;
    END CASE;
  END LOOP;
  PERFORM public.upsert_parent_brand(v_a_parent, v_a, 'Derecho', '200-2', 'Invented Manufacturer', true, NULL, NULL,
    p_idempotency_key => v_tag || '-brand-A-Derecho');
  v_po := (public.save_purchase_order(NULL, jsonb_build_object('vendor', 'Invented Followup Vendor ' || v_tag, 'status', 'draft'),
    jsonb_build_array(jsonb_build_object('product_id', v_a, 'product_name', 'Split Followup A ' || v_tag || ' 2.5 gal',
      'quantity_ordered', 100, 'unit_cost_cents', 1000, 'unit_size', 'Gal')), v_admin, v_tag || '-po')->>'po_id')::uuid;
  PERFORM public.submit_purchase_order(v_po, v_admin, v_tag || '-submit');
  SELECT id INTO STRICT v_line FROM public.purchase_order_items WHERE purchase_order_id = v_po;
  PERFORM public.receive_po_items_with_excess_notice(jsonb_build_array(jsonb_build_object('po_item_id', v_line, 'quantity', 100,
    'storage_location', 'Main Warehouse', 'condition', 'good')), v_admin, v_tag || '-receive', false);
  RESET ROLE;
  -- Fixture only: B below zero (KI-29) with matching history, so the history check still passes; both costs $10.00.
  INSERT INTO public.inventory (product_id, location, quantity_available) VALUES (v_b, 'Main Warehouse', -10);
  INSERT INTO public.inventory_transactions (product_id, transaction_type, quantity, from_location, performed_by, notes)
    VALUES (v_b, 'adjusted', -10, 'Main Warehouse', v_admin, 'smoke fixture: below zero');
  -- Fixture only: costs are set with triggers off (the governed pricing path needs a whole change set); rolled back.
  ALTER TABLE public.products DISABLE TRIGGER USER;
  UPDATE public.products SET current_cost = 10.00 WHERE id IN (v_a, v_b, v_c);
  ALTER TABLE public.products ENABLE TRIGGER USER;
  SET LOCAL ROLE authenticated;

  -- Case 1: 40 Gal from A (100 -> 60) to B (-10 -> 30) at $10.00 each. Inventory Value: A loses $400, B gains $300
  -- (only the 30 above zero is valued): -$100.00. The old estimate, 40 x (10 - 10), said $0.00.
  v_pre := public.preview_product_stock_split(v_a, v_b, 16);
  IF v_pre->'value_change_cents' IS DISTINCT FROM '"-10000"'::jsonb
     OR v_pre->'source_cost_cents' IS DISTINCT FROM '"1000"'::jsonb OR v_pre->'target_cost_cents' IS DISTINCT FROM '"1000"'::jsonb
     OR (v_pre->>'target_before')::numeric <> -10 OR (v_pre->>'target_after')::numeric <> 30 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: below-zero estimate %', v_pre;
  END IF;
  -- Case 1b: to C (no stock row): -$400 + $400 = $0.00.
  v_pre := public.preview_product_stock_split(v_a, v_c, 16);
  IF v_pre->'value_change_cents' IS DISTINCT FROM '"0"'::jsonb THEN RAISE EXCEPTION 'SMOKE_FAIL: zero-target estimate %', v_pre; END IF;

  -- Case 2: a product with no cost counts 0, as Inventory Value leaves it out: A 100 -> 60 at $10.00 is -$400.00;
  -- the cost field is "0" for a zero cost and JSON null for none.
  RESET ROLE;
  ALTER TABLE public.products DISABLE TRIGGER USER;
  UPDATE public.products SET current_cost = 10.00 WHERE id = v_a;
  ALTER TABLE public.products ENABLE TRIGGER USER;
  ALTER TABLE public.products DISABLE TRIGGER USER;
  UPDATE public.products SET current_cost = 0 WHERE id = v_c;
  ALTER TABLE public.products ENABLE TRIGGER USER;
  SET LOCAL ROLE authenticated;
  v_pre := public.preview_product_stock_split(v_a, v_c, 16);
  IF v_pre->'value_change_cents' IS DISTINCT FROM '"-40000"'::jsonb OR v_pre->'target_cost_cents' IS DISTINCT FROM '"0"'::jsonb THEN
    RAISE EXCEPTION 'SMOKE_FAIL: zero-cost estimate %', v_pre;
  END IF;
  RESET ROLE;
  ALTER TABLE public.products DISABLE TRIGGER USER;
  UPDATE public.products SET current_cost = NULL WHERE id = v_c;
  ALTER TABLE public.products ENABLE TRIGGER USER;
  SET LOCAL ROLE authenticated;
  v_pre := public.preview_product_stock_split(v_a, v_c, 16);
  IF v_pre->'value_change_cents' IS DISTINCT FROM '"-40000"'::jsonb OR v_pre->'target_cost_cents' IS DISTINCT FROM 'null'::jsonb THEN
    RAISE EXCEPTION 'SMOKE_FAIL: no-cost estimate %', v_pre;
  END IF;

  -- Case 2b: B stays below zero (-10 -> -7.5): only A's loss counts, -$25.00. B lands on zero (-10 -> 0): -$100.00.
  v_pre := public.preview_product_stock_split(v_a, v_b, 1);
  IF v_pre->'value_change_cents' IS DISTINCT FROM '"-2500"'::jsonb THEN RAISE EXCEPTION 'SMOKE_FAIL: stays-below estimate %', v_pre; END IF;
  v_pre := public.preview_product_stock_split(v_a, v_b, 4);
  IF v_pre->'value_change_cents' IS DISTINCT FROM '"-10000"'::jsonb THEN RAISE EXCEPTION 'SMOKE_FAIL: lands-on-zero estimate %', v_pre; END IF;

  -- Case 2c: half cents round per row, away from zero, as Inventory Value does. Both at $0.01, 2.5 Gal moves to C:
  -- A 100 -> 97.5 is 100c -> 98c (-2); C 0 -> 2.5 is 0c -> 3c (+3): +1 cent, where one rounding of the sum gives 0.
  RESET ROLE;
  ALTER TABLE public.products DISABLE TRIGGER USER;
  UPDATE public.products SET current_cost = 0.01 WHERE id IN (v_a, v_c);
  ALTER TABLE public.products ENABLE TRIGGER USER;
  SET LOCAL ROLE authenticated;
  v_pre := public.preview_product_stock_split(v_a, v_c, 1);
  IF v_pre->'value_change_cents' IS DISTINCT FROM '"1"'::jsonb THEN RAISE EXCEPTION 'SMOKE_FAIL: half-cent estimate %', v_pre; END IF;
  RESET ROLE;
  ALTER TABLE public.products DISABLE TRIGGER USER;
  UPDATE public.products SET current_cost = 10.00 WHERE id IN (v_a, v_c);
  ALTER TABLE public.products ENABLE TRIGGER USER;
  SET LOCAL ROLE authenticated;

  -- Case 3: Office sees the move without any cost field.
  PERFORM set_config('request.jwt.claim.sub', v_office::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_office, 'role', 'authenticated')::text, true);
  v_pre := public.preview_product_stock_split(v_a, v_b, 16);
  IF v_pre ? 'source_cost_cents' OR v_pre ? 'target_cost_cents' OR v_pre ? 'value_change_cents' OR (v_pre->>'quantity')::numeric <> 40 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: office preview %', v_pre;
  END IF;

  -- One real split (Office, Products on), then the read policy.
  PERFORM public.split_product_stock(v_a, v_b, 16, NULL, 'followup smoke', jsonb_build_object('preview_hash', v_pre->>'preview_hash'),
    v_tag || '-split');
  IF (SELECT count(*) FROM public.product_stock_splits WHERE idempotency_key = v_tag || '-split') <> 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: office with Products on cannot read the split';
  END IF;
  IF NOT public.caller_page_allowed('products') OR NOT public.caller_page_allowed('inventory') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: caller_page_allowed with nothing denied';
  END IF;

  -- Case 4: Products turned off for Office: no split rows; other page keys unchanged; unknown key still fails closed.
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM public.admin_update_profile(v_office, NULL, NULL, NULL, NULL, ARRAY['products'], v_tag || '-office-no-products');
  IF (SELECT count(*) FROM public.product_stock_splits WHERE idempotency_key = v_tag || '-split') <> 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: admin cannot read the split';
  END IF;
  PERFORM set_config('request.jwt.claim.sub', v_office::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_office, 'role', 'authenticated')::text, true);
  IF (SELECT count(*) FROM public.product_stock_splits) <> 0 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: office with Products off reads splits';
  END IF;
  IF public.caller_page_allowed('products') OR NOT public.caller_page_allowed('inventory')
     OR NOT public.caller_page_allowed('customers') OR public.caller_page_allowed('no-such-page') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: caller_page_allowed with Products off';
  END IF;
  -- Turned back on: readable again.
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM public.admin_update_profile(v_office, NULL, NULL, NULL, NULL, ARRAY[]::text[], v_tag || '-office-products-on');
  PERFORM set_config('request.jwt.claim.sub', v_office::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_office, 'role', 'authenticated')::text, true);
  IF (SELECT count(*) FROM public.product_stock_splits WHERE idempotency_key = v_tag || '-split') <> 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: office with Products back on cannot read the split';
  END IF;
  -- A rep never reads splits.
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  IF (SELECT count(*) FROM public.product_stock_splits) <> 0 THEN RAISE EXCEPTION 'SMOKE_FAIL: rep reads splits'; END IF;

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK';
END;
$smoke$;
