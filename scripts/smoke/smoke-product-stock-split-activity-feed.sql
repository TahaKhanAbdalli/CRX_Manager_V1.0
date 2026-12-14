-- Disposable migrated database only (scripts/smoke/prove-product-stock-split-activity-feed-real-schema.mjs).
-- Proves 20270423200000_split_stock_activity_feed.sql; the final sentinel rolls back every fixture row.
DO $smoke$
DECLARE
  v_admin uuid;
  v_a uuid; v_b uuid;
  v_out uuid; v_in uuid; v_split uuid;
  v_n bigint;
  v_row record;
BEGIN
  SELECT id INTO STRICT v_admin FROM public.profiles WHERE role = 'admin' AND is_active LIMIT 1;
  INSERT INTO public.products (product_name, sku, product_form, inventory_unit) VALUES ('Feed Source ' || gen_random_uuid(), 'FS-' || gen_random_uuid(), 'liquid', 'Gal') RETURNING id INTO v_a;
  INSERT INTO public.products (product_name, sku, product_form, inventory_unit) VALUES ('Feed Target ' || gen_random_uuid(), 'FT-' || gen_random_uuid(), 'liquid', 'Gal') RETURNING id INTO v_b;
  INSERT INTO public.inventory_transactions (product_id, transaction_type, quantity, from_location, performed_by, notes)
  VALUES (v_a, 'transferred', -2.5, 'Main Warehouse', v_admin, 'smoke') RETURNING id INTO v_out;
  INSERT INTO public.inventory_transactions (product_id, transaction_type, quantity, to_location, performed_by, notes)
  VALUES (v_b, 'transferred', 2.5, 'Main Warehouse', v_admin, 'smoke') RETURNING id INTO v_in;
  -- A small split (one 2.5 Gal jug): the old large-change rule would have written nothing.
  INSERT INTO public.product_stock_splits (source_product_id, target_product_id, containers, quantity, stock_unit,
    lot_number, reason, source_before, source_after, target_before, target_after, out_transaction_id,
    in_transaction_id, idempotency_key, request_fingerprint, performed_by)
  VALUES (v_a, v_b, 1, 2.5, 'Gal', 'LOT-9', 'Smoke reason', 100, 97.5, 0, 2.5, v_out, v_in,
    'smoke-' || gen_random_uuid(), 'x', v_admin) RETURNING id INTO v_split;
  SELECT * INTO v_row FROM public.activity_feed WHERE related_entity_type = 'product_stock_split' AND related_entity_id = v_split;
  IF NOT FOUND OR v_row.event_type <> 'stock_split' OR v_row.performed_by <> v_admin
     OR v_row.description NOT LIKE 'Split stock: 2.5 Gal moved from Feed Source %' || ' to Feed Target % (1 containers)' OR v_row.description LIKE '%LOT-9%' OR v_row.description LIKE '%Smoke reason%' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: feed row %', v_row;
  END IF;
  SELECT count(*) INTO v_n FROM public.activity_feed WHERE related_entity_id = v_split;
  IF v_n <> 1 THEN RAISE EXCEPTION 'SMOKE_FAIL: % feed rows', v_n; END IF;
  -- A failed insert (same transaction ids reused) leaves no extra line.
  BEGIN
    INSERT INTO public.product_stock_splits (source_product_id, target_product_id, containers, quantity, stock_unit,
      reason, source_before, source_after, target_before, target_after, out_transaction_id, in_transaction_id,
      idempotency_key, request_fingerprint, performed_by)
    VALUES (v_a, v_b, 1, 2.5, 'Gal', 'dup', 100, 97.5, 0, 2.5, v_out, v_in, 'smoke-' || gen_random_uuid(), 'x', v_admin);
    RAISE EXCEPTION 'SMOKE_FAIL: duplicate transaction ids accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  SELECT count(*) INTO v_n FROM public.activity_feed WHERE event_type = 'stock_split' AND related_entity_type = 'product_stock_split';
  IF v_n <> 1 THEN RAISE EXCEPTION 'SMOKE_FAIL: % stock_split rows after refused insert', v_n; END IF;
  -- Nobody can call the trigger function directly.
  IF has_function_privilege('authenticated', 'public.trg_product_stock_split_activity_feed()', 'EXECUTE')
     OR has_function_privilege('anon', 'public.trg_product_stock_split_activity_feed()', 'EXECUTE') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: trigger function executable';
  END IF;
  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK';
END;
$smoke$;
