-- Disposable migrated database only (scripts/smoke/prove-product-stock-split-real-schema.mjs).
-- Proves 20270416060000_product_stock_split.sql against the contract's proof cases; the final sentinel rolls back
-- every fixture row.
DO $smoke$
DECLARE
  v_admin uuid;
  v_rep uuid;
  v_driver uuid;
  v_office uuid;
  v_who uuid;
  v_tag text := substring(replace(gen_random_uuid()::text, '-', '') FROM 1 FOR 8);
  v_p jsonb;
  v_a uuid; v_a_parent uuid;   -- shared Gen Blazer, brands Player + Derecho, 2.5 Gal jug
  v_b uuid; v_b_parent uuid;   -- Player only, 2.5 Gal jug
  v_c uuid;                    -- Roundup only, 2.5 Gal jug (unrelated)
  v_d uuid;                    -- Player only, 1 Gal jug (other container size)
  v_e uuid;                    -- Player only, dry
  v_f uuid;                    -- Player only, 2.5 Gal jug, made inactive
  v_g uuid;                    -- Player only, 2.5 Gal drum (other container type)
  v_h uuid;                    -- "Player" under another EPA number, 2.5 Gal jug (a different product)
  v_i uuid;                    -- Player 100-1 plus a Derecho with no EPA number (not the same brands as A)
  v_j uuid;                    -- the same as I under another parent (blank EPA numbers never match each other)
  v_k uuid;                    -- whole-item (Ea) stock in a 2.5 Ea container, twice: a split would leave a fraction
  v_l uuid;
  v_po uuid;
  v_line uuid;
  v_customer uuid;
  v_count jsonb;
  v_pre jsonb;
  v_pre2 jsonb;
  v_office_targets jsonb;
  v_cost_a numeric;
  v_cost_b numeric;
  v_detail text;
  v_done jsonb;
  v_again jsonb;
  v_n bigint;
  v_msg text;
  v_spec record;
BEGIN
  SELECT id INTO STRICT v_admin FROM public.profiles WHERE role = 'admin' AND is_active LIMIT 1;
  SELECT id INTO STRICT v_rep FROM public.profiles WHERE role = 'sales_rep' AND is_active LIMIT 1;
  SELECT id INTO STRICT v_driver FROM public.profiles WHERE role = 'driver' AND is_active LIMIT 1;
  SELECT id INTO STRICT v_office FROM public.profiles WHERE role = 'applicator' AND is_active LIMIT 1;

  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);

  -- Applicator is refused before becoming Office.
  PERFORM set_config('request.jwt.claim.sub', v_office::text, true);
  BEGIN
    PERFORM public.preview_product_stock_split(gen_random_uuid());
    RAISE EXCEPTION 'SMOKE_FAIL: applicator reached preview';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'STOCK_SPLIT_ROLE_REQUIRED%' THEN RAISE; END IF;
  END;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM public.admin_update_profile(v_office, 'office', NULL, NULL, NULL, NULL, v_tag || '-office');

  -- Fixtures through the app's own writers.
  FOR v_spec IN SELECT * FROM (VALUES
      ('A', 'liquid', 2.5, 'Jug'), ('B', 'liquid', 2.5, 'Jug'), ('C', 'liquid', 2.5, 'Jug'), ('D', 'liquid', 1, 'Jug'),
      ('E', 'dry', 2.5, 'Jug'), ('F', 'liquid', 2.5, 'Jug'), ('G', 'liquid', 2.5, 'Drum'), ('H', 'liquid', 2.5, 'Jug'),
      ('I', 'liquid', 2.5, 'Jug'), ('J', 'liquid', 2.5, 'Jug')) AS s(k, form, size, ctype) LOOP
    v_p := public.create_product_with_parent(
      jsonb_build_object('name', 'Split Smoke ' || v_spec.k || ' ' || v_tag, 'product_form', v_spec.form, 'category', 'Herbicide'),
      jsonb_build_object('product_name', 'Split Smoke ' || v_spec.k || ' ' || v_tag || ' ' || v_spec.size || ' gal',
        'sku', 'SPLIT-' || v_spec.k || '-' || v_tag,
        'inventory_unit', CASE WHEN v_spec.form = 'dry' THEN 'Lb' ELSE 'Gal' END,
        'container_size', v_spec.size,
        'container_unit', CASE WHEN v_spec.form = 'dry' THEN 'Lb' ELSE 'Gal' END,
        'container_type', v_spec.ctype),
      v_tag || '-product-' || v_spec.k);
    PERFORM public.upsert_parent_brand((v_p->>'parent_id')::uuid, (v_p->>'product_id')::uuid,
      CASE v_spec.k WHEN 'C' THEN 'Roundup' ELSE 'Player' END,
      CASE v_spec.k WHEN 'C' THEN '300-3' WHEN 'H' THEN '999-9' ELSE '100-1' END, 'Invented Manufacturer', true, NULL, NULL,
      p_idempotency_key => v_tag || '-brand-' || v_spec.k);
    CASE v_spec.k
      WHEN 'A' THEN v_a := (v_p->>'product_id')::uuid; v_a_parent := (v_p->>'parent_id')::uuid;
      WHEN 'B' THEN v_b := (v_p->>'product_id')::uuid; v_b_parent := (v_p->>'parent_id')::uuid;
      WHEN 'C' THEN v_c := (v_p->>'product_id')::uuid;
      WHEN 'D' THEN v_d := (v_p->>'product_id')::uuid;
      WHEN 'E' THEN v_e := (v_p->>'product_id')::uuid;
      WHEN 'F' THEN v_f := (v_p->>'product_id')::uuid;
      WHEN 'G' THEN v_g := (v_p->>'product_id')::uuid;
      WHEN 'H' THEN v_h := (v_p->>'product_id')::uuid;
      WHEN 'I', 'J' THEN
        IF v_spec.k = 'I' THEN v_i := (v_p->>'product_id')::uuid; ELSE v_j := (v_p->>'product_id')::uuid; END IF;
        PERFORM public.upsert_parent_brand((v_p->>'parent_id')::uuid, (v_p->>'product_id')::uuid, 'Derecho', NULL,
          'Invented Manufacturer', true, NULL, NULL, p_idempotency_key => v_tag || '-brand-' || v_spec.k || '-Derecho');
    END CASE;
  END LOOP;
  FOR v_spec IN SELECT * FROM (VALUES ('K'), ('L')) AS s(k) LOOP
    v_p := public.create_product_with_parent(
      jsonb_build_object('name', 'Split Smoke ' || v_spec.k || ' ' || v_tag, 'product_form', 'dry', 'category', 'Herbicide'),
      jsonb_build_object('product_name', 'Split Smoke ' || v_spec.k || ' ' || v_tag || ' 2.5 ea', 'sku', 'SPLIT-' || v_spec.k || '-' || v_tag,
        'inventory_unit', 'Ea', 'container_size', 2.5, 'container_unit', 'Ea', 'container_type', 'Jug'),
      v_tag || '-product-' || v_spec.k);
    PERFORM public.upsert_parent_brand((v_p->>'parent_id')::uuid, (v_p->>'product_id')::uuid, 'Player', '100-1',
      'Invented Manufacturer', true, NULL, NULL, p_idempotency_key => v_tag || '-brand-' || v_spec.k);
    IF v_spec.k = 'K' THEN v_k := (v_p->>'product_id')::uuid; ELSE v_l := (v_p->>'product_id')::uuid; END IF;
  END LOOP;
  PERFORM public.upsert_parent_brand(v_a_parent, v_a, 'Derecho', '200-2', 'Invented Manufacturer', true, NULL, NULL,
    p_idempotency_key => v_tag || '-brand-A-Derecho');

  -- 100 Gal of A received the normal way (PO, submit, receive), so stock equals history.
  v_po := (public.save_purchase_order(NULL,
    jsonb_build_object('vendor', 'Invented Split Vendor ' || v_tag, 'status', 'draft'),
    jsonb_build_array(jsonb_build_object('product_id', v_a, 'product_name', 'Split Smoke A ' || v_tag || ' 2.5 gal',
      'quantity_ordered', 100, 'unit_cost_cents', 1000, 'unit_size', 'Gal')),
    v_admin, v_tag || '-po')->>'po_id')::uuid;
  PERFORM public.submit_purchase_order(v_po, v_admin, v_tag || '-submit');
  SELECT id INTO STRICT v_line FROM public.purchase_order_items WHERE purchase_order_id = v_po;
  PERFORM public.receive_po_items_with_excess_notice(jsonb_build_array(jsonb_build_object(
    'po_item_id', v_line, 'quantity', 100, 'storage_location', 'Main Warehouse', 'condition', 'good',
    'lot_number', 'LOT-' || v_tag)), v_admin, v_tag || '-receive', false);
  IF (SELECT quantity_available FROM public.inventory WHERE product_id = v_a AND location = 'Main Warehouse') <> 100 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: fixture A did not land at 100';
  END IF;
  RESET ROLE;
  -- Fixture only: set_product_active's own switch, so the deactivation guard's review still runs.
  PERFORM set_config('app.product_active_rpc', 'on', true);
  UPDATE public.products SET is_active = false WHERE id = v_f;
  PERFORM set_config('app.product_active_rpc', '', true);
  INSERT INTO public.customers (farm_name) VALUES ('Invented Split Farm ' || v_tag) RETURNING id INTO v_customer;
  SET LOCAL ROLE authenticated;

  -- Target list: only B (Player-only, same packaging). C, D, E, F, G, H are not offered.
  v_pre := public.preview_product_stock_split(v_a);
  IF (SELECT array_agg(x->>'product_id' ORDER BY x->>'product_id') FROM jsonb_array_elements(v_pre->'targets') x)
       IS DISTINCT FROM ARRAY[v_b::text] THEN
    RAISE EXCEPTION 'SMOKE_FAIL: target list %', v_pre;
  END IF;

  -- Rep and driver refused before anything is read; anon has no EXECUTE.
  FOREACH v_who IN ARRAY ARRAY[v_rep, v_driver] LOOP
    PERFORM set_config('request.jwt.claim.sub', v_who::text, true);
    BEGIN
      PERFORM public.preview_product_stock_split(v_a, v_b, 16);
      RAISE EXCEPTION 'SMOKE_FAIL: % reached preview', v_who;
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM NOT LIKE 'STOCK_SPLIT_ROLE_REQUIRED%' THEN RAISE; END IF;
    END;
    BEGIN
      PERFORM public.split_product_stock(v_a, v_b, 16, NULL, 'x', '{}'::jsonb, v_tag || '-nope');
      RAISE EXCEPTION 'SMOKE_FAIL: % reached split', v_who;
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM NOT LIKE 'STOCK_SPLIT_ROLE_REQUIRED%' THEN RAISE; END IF;
    END;
  END LOOP;
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '', true);
  BEGIN
    PERFORM public.preview_product_stock_split(v_a, v_b, 16);
    RAISE EXCEPTION 'SMOKE_FAIL: signed-out caller reached preview';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'AUTH_REQUIRED' THEN RAISE; END IF;
  END;
  RESET ROLE;
  IF has_function_privilege('anon', 'public.split_product_stock(uuid,uuid,integer,text,text,jsonb,text)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.preview_product_stock_split(uuid,uuid,integer)', 'EXECUTE')
     OR has_table_privilege('authenticated', 'public.product_stock_splits', 'INSERT')
     OR has_table_privilege('authenticated', 'public.product_stock_splits', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.product_stock_splits', 'DELETE')
     OR has_function_privilege('authenticated', 'public._product_stock_split_preview(uuid,uuid,integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: grants too wide';
  END IF;
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);

  -- Each ineligible pair or amount is refused by name.
  FOR v_spec IN SELECT * FROM (VALUES
      (v_c, 16, 'STOCK_SPLIT_BRANDS_DIFFER'), (v_h, 16, 'STOCK_SPLIT_BRANDS_DIFFER'),
      (v_i, 16, 'STOCK_SPLIT_BRANDS_DIFFER'), (v_d, 16, 'STOCK_SPLIT_PACKAGING'), (v_g, 16, 'STOCK_SPLIT_PACKAGING'),
      (v_e, 16, 'STOCK_SPLIT_FORM'), (v_f, 16, 'STOCK_SPLIT_INACTIVE'), (v_a, 16, 'STOCK_SPLIT_SAME_PRODUCT'),
      (v_b, 0, 'STOCK_SPLIT_CONTAINERS_INVALID'), (v_b, -1, 'STOCK_SPLIT_CONTAINERS_INVALID'),
      (v_b, 41, 'STOCK_SPLIT_NOT_FREE')) AS s(target, n, code) LOOP
    BEGIN
      PERFORM public.preview_product_stock_split(v_a, v_spec.target, v_spec.n);
      RAISE EXCEPTION 'SMOKE_FAIL: % x % not refused', v_spec.target, v_spec.n;
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM NOT LIKE v_spec.code || '%' THEN RAISE EXCEPTION 'SMOKE_FAIL: expected %, got %', v_spec.code, SQLERRM; END IF;
    END;
    BEGIN
      PERFORM public.split_product_stock(v_a, v_spec.target, v_spec.n, NULL, 'refusal', '{"preview_hash":"x"}'::jsonb,
        v_tag || '-refuse-' || v_spec.code || v_spec.n || v_spec.target);
      RAISE EXCEPTION 'SMOKE_FAIL: split % x % not refused', v_spec.target, v_spec.n;
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM NOT LIKE v_spec.code || '%' THEN RAISE EXCEPTION 'SMOKE_FAIL: split expected %, got %', v_spec.code, SQLERRM; END IF;
    END;
  END LOOP;
  -- Two blank EPA numbers under different parents never match; whole-item stock in a 2.5 Ea container is refused.
  FOR v_spec IN SELECT * FROM (VALUES (v_i, v_j, 'STOCK_SPLIT_BRANDS_DIFFER'), (v_k, v_l, 'STOCK_SPLIT_PACKAGING')) AS s(src, target, code) LOOP
    BEGIN
      PERFORM public.preview_product_stock_split(v_spec.src, v_spec.target, 2);
      RAISE EXCEPTION 'SMOKE_FAIL: % -> % not refused', v_spec.src, v_spec.target;
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM NOT LIKE v_spec.code || '%' THEN RAISE EXCEPTION 'SMOKE_FAIL: expected %, got %', v_spec.code, SQLERRM; END IF;
    END;
  END LOOP;
  -- Fractional containers never reach the server as a number of containers: integer only.
  BEGIN
    PERFORM public.preview_product_stock_split(v_a, v_b, '1.5'::text::integer);
    RAISE EXCEPTION 'SMOKE_FAIL: 1.5 containers accepted';
  EXCEPTION WHEN invalid_text_representation THEN NULL;
  END;
  BEGIN
    PERFORM public.split_product_stock(v_a, v_b, 16, NULL, '   ', '{"x":1}'::jsonb, v_tag || '-blank-reason');
    RAISE EXCEPTION 'SMOKE_FAIL: blank reason accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'REASON_REQUIRED%' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM public.split_product_stock(v_a, v_b, 16, NULL, 'no key', '{"x":1}'::jsonb, NULL);
    RAISE EXCEPTION 'SMOKE_FAIL: missing key accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'IDEMPOTENCY_KEY_REQUIRED%' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM public.split_product_stock(v_a, v_b, 16, NULL, 'no preview', NULL, v_tag || '-no-preview');
    RAISE EXCEPTION 'SMOKE_FAIL: missing preview accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'STOCK_SPLIT_PREVIEW_REQUIRED%' THEN RAISE; END IF;
  END;
  RESET ROLE;
  IF EXISTS (SELECT 1 FROM public.product_stock_splits)
     OR EXISTS (SELECT 1 FROM public.inventory_transactions WHERE transaction_type = 'transferred')
     OR (SELECT quantity_available FROM public.inventory WHERE product_id = v_a AND location = 'Main Warehouse') <> 100
     OR EXISTS (SELECT 1 FROM public.inventory WHERE product_id = v_b) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a refusal wrote something';
  END IF;
  SET LOCAL ROLE authenticated;

  -- Open stock count on A: refused; cancelled: allowed again.
  v_count := public.create_cycle_count('Main Warehouse', 'split smoke', v_admin, v_tag || '-count');
  BEGIN
    PERFORM public.preview_product_stock_split(v_a, v_b, 16);
    RAISE EXCEPTION 'SMOKE_FAIL: open count not refused';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'STOCK_SPLIT_COUNT_OPEN%' THEN RAISE; END IF;
  END;
  PERFORM public.cancel_cycle_count((v_count->>'cycle_count_id')::uuid, v_admin, v_tag || '-count-cancel');

  -- Admin preview shows costs; Office preview of the same move does not.
  v_pre := public.preview_product_stock_split(v_a, v_b, 16);
  IF (v_pre->>'quantity')::numeric IS DISTINCT FROM 40 OR (v_pre->>'source_after')::numeric IS DISTINCT FROM 60
     OR (v_pre->>'target_before')::numeric IS DISTINCT FROM 0 OR (v_pre->>'target_after')::numeric IS DISTINCT FROM 40
     OR NOT v_pre ? 'source_cost_cents' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: admin preview %', v_pre;
  END IF;
  PERFORM set_config('request.jwt.claim.sub', v_office::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_office, 'role', 'authenticated')::text, true);
  v_pre2 := public.preview_product_stock_split(v_a, v_b, 16);
  IF v_pre2 ? 'source_cost_cents' OR v_pre2 ? 'target_cost_cents' OR v_pre2 ? 'value_change_cents'
     OR (v_pre2->>'quantity')::numeric IS DISTINCT FROM 40 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: office preview %', v_pre2;
  END IF;

  -- Cost-only changes must not alter anything Office sees, including the hash and stale-preview detail.
  v_office_targets := public.preview_product_stock_split(v_a);
  RESET ROLE;
  SELECT current_cost INTO v_cost_a FROM public.products WHERE id = v_a;
  SELECT current_cost INTO v_cost_b FROM public.products WHERE id = v_b;
  ALTER TABLE public.products DISABLE TRIGGER USER;
  UPDATE public.products SET current_cost = 1.23 WHERE id = v_a;
  UPDATE public.products SET current_cost = 4.56 WHERE id = v_b;
  ALTER TABLE public.products ENABLE TRIGGER USER;
  SET LOCAL ROLE authenticated;
  IF public.preview_product_stock_split(v_a) IS DISTINCT FROM v_office_targets
     OR public.preview_product_stock_split(v_a, v_b, 16) IS DISTINCT FROM v_pre2 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: office preview changed with cost';
  END IF;
  BEGIN
    PERFORM public.split_product_stock(v_a, v_b, 16, NULL, 'stale preview test',
      jsonb_build_object('preview_hash', 'wrong'), v_tag || '-stale-cost');
    RAISE EXCEPTION 'SMOKE_FAIL: stale preview not refused';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'STOCK_SPLIT_PREVIEW_CHANGED%' THEN RAISE; END IF;
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    IF v_detail::jsonb IS DISTINCT FROM v_pre2 THEN
      RAISE EXCEPTION 'SMOKE_FAIL: stale preview detail differs from office preview';
    END IF;
  END;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  IF (public.preview_product_stock_split(v_a, v_b, 16)->>'source_cost_cents')::numeric IS DISTINCT FROM 123
     OR (public.preview_product_stock_split(v_a, v_b, 16)->>'target_cost_cents')::numeric IS DISTINCT FROM 456 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: admin preview did not reflect changed cost';
  END IF;
  RESET ROLE;
  ALTER TABLE public.products DISABLE TRIGGER USER;
  UPDATE public.products SET current_cost = v_cost_a WHERE id = v_a;
  UPDATE public.products SET current_cost = v_cost_b WHERE id = v_b;
  ALTER TABLE public.products ENABLE TRIGGER USER;
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub', v_office::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_office, 'role', 'authenticated')::text, true);

  -- 20270416120000: Products turned off for Office in Page Access refuses preview and split; turned back on, allowed.
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM public.admin_update_profile(v_office, NULL, NULL, NULL, NULL, ARRAY['products'], v_tag || '-office-no-products');
  PERFORM set_config('request.jwt.claim.sub', v_office::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_office, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM public.preview_product_stock_split(v_a, v_b, 16);
    RAISE EXCEPTION 'SMOKE_FAIL: office without Products previewed';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'STOCK_SPLIT_PRODUCTS_PAGE_OFF%' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM public.split_product_stock(v_a, v_b, 16, NULL, 'Gen Blazer jugs are Player', v_pre2, v_tag || '-office-no-products');
    RAISE EXCEPTION 'SMOKE_FAIL: office without Products split';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'STOCK_SPLIT_PRODUCTS_PAGE_OFF%' THEN RAISE; END IF;
  END;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM public.admin_update_profile(v_office, NULL, NULL, NULL, NULL, ARRAY[]::text[], v_tag || '-office-products');
  PERFORM set_config('request.jwt.claim.sub', v_office::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_office, 'role', 'authenticated')::text, true);
  IF public.preview_product_stock_split(v_a, v_b, 16) IS DISTINCT FROM v_pre2 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: office preview after Products turned back on';
  END IF;

  -- Admin's preview sent by Office: the writer recomputes Office's own view, so it differs (no costs) and is refused.
  BEGIN
    PERFORM public.split_product_stock(v_a, v_b, 16, 'LOT-' || v_tag, 'Gen Blazer jugs are Player', v_pre, v_tag || '-office-wrong');
    RAISE EXCEPTION 'SMOKE_FAIL: office sent admin preview';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'STOCK_SPLIT_PREVIEW_CHANGED%' THEN RAISE; END IF;
  END;

  -- Office does the split: 16 x 2.5 Gal = 40 from A (100) to B (no stock row).
  v_done := public.split_product_stock(v_a, v_b, 16, '  LOT-' || v_tag || ' ', ' Gen Blazer jugs are Player ', v_pre2, v_tag || '-split-1');
  IF (v_done->>'replayed')::boolean IS DISTINCT FROM false OR (v_done->>'quantity')::numeric IS DISTINCT FROM 40
     OR (v_done->>'source_after')::numeric IS DISTINCT FROM 60 OR (v_done->>'target_after')::numeric IS DISTINCT FROM 40
     OR v_done->>'lot_number' IS DISTINCT FROM 'LOT-' || v_tag THEN
    RAISE EXCEPTION 'SMOKE_FAIL: split receipt %', v_done;
  END IF;
  RESET ROLE;
  IF (SELECT quantity_available FROM public.inventory WHERE product_id = v_a AND location = 'Main Warehouse') <> 60
     OR (SELECT quantity_available FROM public.inventory WHERE product_id = v_b AND location = 'Main Warehouse') <> 40 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: balances after split';
  END IF;
  SELECT count(*) INTO v_n FROM public.inventory_transactions
   WHERE transaction_type = 'transferred'
     AND ((product_id = v_a AND quantity = -40 AND from_location = 'Main Warehouse' AND id = (v_done->>'out_transaction_id')::uuid)
       OR (product_id = v_b AND quantity = 40 AND to_location = 'Main Warehouse' AND id = (v_done->>'in_transaction_id')::uuid))
     AND performed_by = v_office AND notes LIKE 'Split stock: 16 x 2.5 Gal Jug (40 Gal) from %, lot LOT-' || v_tag || ': Gen Blazer jugs are Player';
  IF v_n <> 2 OR (SELECT count(*) FROM public.inventory_transactions WHERE transaction_type = 'transferred') <> 2 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: ledger rows (% matched)', v_n;
  END IF;
  IF (SELECT count(*) FROM public.product_stock_splits WHERE performed_by = v_office AND reason = 'Gen Blazer jugs are Player'
        AND source_before = 100 AND source_after = 60 AND target_before = 0 AND target_after = 40) <> 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: record row';
  END IF;
  -- The stock-matches-history rule holds for both products.
  IF (SELECT total FROM public._product_stock_split_history(v_a)) <> 60
     OR (SELECT total FROM public._product_stock_split_history(v_b)) <> 40 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: history no longer matches stock';
  END IF;
  -- Append-only record.
  BEGIN
    UPDATE public.product_stock_splits SET reason = 'edited';
    RAISE EXCEPTION 'SMOKE_FAIL: record updated';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'PRODUCT_STOCK_SPLITS_ARE_APPEND_ONLY' THEN RAISE; END IF;
  END;
  SET LOCAL ROLE authenticated;

  -- Replay: same key, same user, same inputs -> the saved receipt, nothing new.
  v_again := public.split_product_stock(v_a, v_b, 16, '  LOT-' || v_tag || ' ', ' Gen Blazer jugs are Player ', v_pre2, v_tag || '-split-1');
  IF (v_again->>'replayed')::boolean IS DISTINCT FROM true OR v_again->>'split_id' IS DISTINCT FROM v_done->>'split_id' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: replay %', v_again;
  END IF;
  BEGIN
    PERFORM public.split_product_stock(v_a, v_b, 17, 'LOT-' || v_tag, 'Gen Blazer jugs are Player', v_pre2, v_tag || '-split-1');
    RAISE EXCEPTION 'SMOKE_FAIL: changed replay accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'IDEMPOTENCY_PAYLOAD_MISMATCH' THEN RAISE; END IF;
  END;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM public.split_product_stock(v_a, v_b, 16, '  LOT-' || v_tag || ' ', ' Gen Blazer jugs are Player ', v_pre2, v_tag || '-split-1');
    RAISE EXCEPTION 'SMOKE_FAIL: other user replay accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'IDEMPOTENCY_PAYLOAD_MISMATCH' THEN RAISE; END IF;
  END;
  RESET ROLE;
  IF (SELECT count(*) FROM public.product_stock_splits) <> 1
     OR (SELECT quantity_available FROM public.inventory WHERE product_id = v_a AND location = 'Main Warehouse') <> 60 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: replay moved stock';
  END IF;
  SET LOCAL ROLE authenticated;

  -- Stale preview: a hold placed after the preview is caught.
  v_pre := public.preview_product_stock_split(v_a, v_b, 4);
  PERFORM public.create_inventory_hold(v_a, v_customer, 10, 'manual', (now() AT TIME ZONE 'America/Chicago')::date + 30,
    'split smoke hold', v_admin, false, NULL, v_tag || '-hold');
  BEGIN
    PERFORM public.split_product_stock(v_a, v_b, 4, NULL, 'stale', v_pre, v_tag || '-stale');
    RAISE EXCEPTION 'SMOKE_FAIL: stale preview accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'STOCK_SPLIT_PREVIEW_CHANGED%' THEN RAISE; END IF;
  END;

  -- Free stock: 60 on hand, 30 booked, 10 held -> 20 free. 9 containers (22.5) refused, 8 (20) allowed.
  RESET ROLE;
  UPDATE public.inventory SET quantity_prebooked = 30 WHERE product_id = v_a AND location = 'Main Warehouse';
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.preview_product_stock_split(v_a, v_b, 9);
    RAISE EXCEPTION 'SMOKE_FAIL: 22.5 over free stock accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'STOCK_SPLIT_NOT_FREE%' THEN RAISE; END IF;
  END;
  v_pre := public.preview_product_stock_split(v_a, v_b, 8);
  IF (v_pre->>'source_free_before')::numeric IS DISTINCT FROM 20 OR (v_pre->>'source_held')::numeric IS DISTINCT FROM 10
     OR (v_pre->>'source_prebooked')::numeric IS DISTINCT FROM 30 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: free stock preview %', v_pre;
  END IF;
  v_done := public.split_product_stock(v_a, v_b, 8, NULL, 'free stock edge', v_pre, v_tag || '-split-free');
  IF (v_done->>'source_after')::numeric IS DISTINCT FROM 40 OR (v_done->>'target_after')::numeric IS DISTINCT FROM 60 OR v_done->>'lot_number' IS NOT NULL THEN
    RAISE EXCEPTION 'SMOKE_FAIL: free-stock split %', v_done;
  END IF;
  RESET ROLE;
  UPDATE public.inventory SET quantity_prebooked = 0 WHERE product_id = v_a AND location = 'Main Warehouse';
  UPDATE public.inventory_holds SET is_active = false WHERE product_id = v_a;
  SET LOCAL ROLE authenticated;

  -- Split back: B (Player only) into A (Player + Derecho) is allowed; B 60 -> 0, A 40 -> 100. I (Player + a Derecho
  -- with no EPA number) and J (the same under another parent) also contain B's brands, so they are offered too.
  v_pre := public.preview_product_stock_split(v_b, NULL, NULL);
  IF (SELECT array_agg(x->>'product_id' ORDER BY x->>'product_id') FROM jsonb_array_elements(v_pre->'targets') x)
       IS DISTINCT FROM (SELECT array_agg(t ORDER BY t) FROM unnest(ARRAY[v_a::text, v_i::text, v_j::text]) t) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: split-back target list %', v_pre;
  END IF;
  v_pre := public.preview_product_stock_split(v_b, v_a, 24);
  v_done := public.split_product_stock(v_b, v_a, 24, NULL, 'split back', v_pre, v_tag || '-split-back');
  IF (v_done->>'source_after')::numeric IS DISTINCT FROM 0 OR (v_done->>'target_after')::numeric IS DISTINCT FROM 100 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: split back %', v_done;
  END IF;

  -- History mismatch: stock edited outside the ledger is refused until counted.
  RESET ROLE;
  UPDATE public.inventory SET quantity_available = 101 WHERE product_id = v_a AND location = 'Main Warehouse';
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.preview_product_stock_split(v_a, v_b, 1);
    RAISE EXCEPTION 'SMOKE_FAIL: history mismatch accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'STOCK_SPLIT_HISTORY_MISMATCH%' THEN RAISE; END IF;
  END;
  RESET ROLE;
  UPDATE public.inventory SET quantity_available = 100 WHERE product_id = v_a AND location = 'Main Warehouse';

  -- Field loads count in the history like the stock-matches-history sweep: a 10 draw (from_location) leaves
  -- stock and history at 90 and the split is still offered; a 10 credit (to_location) puts both back at 100.
  -- shortcut: bare field_load rows without a real field load; the whole smoke rolls back, so the check returns.
  ALTER TABLE public.inventory_transactions DROP CONSTRAINT inventory_transactions_field_load_link_check;
  UPDATE public.inventory SET quantity_available = 90 WHERE product_id = v_a AND location = 'Main Warehouse';
  INSERT INTO public.inventory_transactions (product_id, transaction_type, quantity, from_location, performed_by, notes)
  VALUES (v_a, 'field_load', 10, 'Main Warehouse', v_admin, 'smoke field load draw');
  SET LOCAL ROLE authenticated;
  PERFORM public.preview_product_stock_split(v_a, v_b, 1);
  RESET ROLE;
  UPDATE public.inventory SET quantity_available = 100 WHERE product_id = v_a AND location = 'Main Warehouse';
  INSERT INTO public.inventory_transactions (product_id, transaction_type, quantity, to_location, performed_by, notes)
  VALUES (v_a, 'field_load', 10, 'Main Warehouse', v_admin, 'smoke field load credit');
  SET LOCAL ROLE authenticated;
  PERFORM public.preview_product_stock_split(v_a, v_b, 1);

  -- A brand edit after the preview is caught.
  v_pre := public.preview_product_stock_split(v_a, v_b, 1);
  PERFORM public.upsert_parent_brand(v_b_parent, v_b, 'Derecho', '200-2', 'Invented Manufacturer', true, NULL, NULL,
    p_idempotency_key => v_tag || '-brand-B-Derecho');
  BEGIN
    PERFORM public.split_product_stock(v_a, v_b, 1, NULL, 'brand changed', v_pre, v_tag || '-brand-changed');
    RAISE EXCEPTION 'SMOKE_FAIL: brand edit not caught';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'STOCK_SPLIT_PREVIEW_CHANGED%' THEN RAISE; END IF;
  END;

  -- Office reads the record table; a rep reads nothing.
  PERFORM set_config('request.jwt.claim.sub', v_office::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_office, 'role', 'authenticated')::text, true);
  IF (SELECT count(*) FROM public.product_stock_splits) <> 3 THEN RAISE EXCEPTION 'SMOKE_FAIL: office cannot read splits'; END IF;
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  IF (SELECT count(*) FROM public.product_stock_splits) <> 0 THEN RAISE EXCEPTION 'SMOKE_FAIL: rep reads splits'; END IF;
  RESET ROLE;

  -- Every touched product still passes the stock-matches-history sweep rule.
  IF EXISTS (SELECT 1 FROM unnest(ARRAY[v_a, v_b]) p(id)
              WHERE abs((SELECT COALESCE(SUM(quantity_available), 0) FROM public.inventory i WHERE i.product_id = p.id)
                        - (SELECT total FROM public._product_stock_split_history(p.id))) > 0.01) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: sweep rule broken';
  END IF;

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK';
END;
$smoke$;
