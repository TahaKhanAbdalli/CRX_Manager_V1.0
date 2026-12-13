-- LOCAL ONLY: run through prove-usable-po-receipts-local.mjs, which calls
-- assertLocalState before connecting. Never run with a hosted CLI or generic
-- database connection; this file inserts fixture users before rolling back.
-- Disposable staging schema before the usable-receipt migration.
\set ON_ERROR_STOP on
BEGIN;
DO $local_target_guard$
BEGIN
  IF current_setting('crx.local_receipts_proof', true) IS DISTINCT FROM 'local-docker-verified' THEN
    RAISE EXCEPTION 'LOCAL_RECEIPTS_PROOF_REFUSED: run through prove-usable-po-receipts-local.mjs after its local target checks';
  END IF;
END
$local_target_guard$;
CREATE TEMP TABLE receipt_actors AS
SELECT gen_random_uuid() AS id, fixture_role, is_active
FROM (VALUES ('admin', true), ('sales_rep', true), ('sales_rep', false),
  ('driver', true), ('applicator', true), ('office', true)) AS fixtures(fixture_role, is_active);

CREATE TEMP TABLE receipt_fixture (
  prefix text, product uuid, each_product uuid, legacy_po uuid, open_po uuid, each_po uuid,
  legacy_line uuid, open_line uuid, each_line uuid, legacy_items jsonb, legacy_reply jsonb, counts_before jsonb
);

DO $before_guard$
DECLARE
  f receipt_fixture%ROWTYPE;
  admin uuid := (SELECT id FROM receipt_actors WHERE fixture_role = 'admin');
  rep uuid := (SELECT id FROM receipt_actors WHERE fixture_role = 'sales_rep' AND is_active);
BEGIN
  INSERT INTO auth.users (id, email, raw_user_meta_data)
  SELECT id, id || '@example.invalid',
    jsonb_build_object('full_name', '[SMOKE] Receiving ' || id, 'role', fixture_role)
  FROM receipt_actors;
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', admin::text, true);
  UPDATE public.profiles SET is_active = false WHERE id IN (SELECT id FROM receipt_actors WHERE NOT is_active);
  IF EXISTS (SELECT FROM receipt_actors a LEFT JOIN public.profiles p ON p.id = a.id
    WHERE p.role IS DISTINCT FROM a.fixture_role OR p.is_active IS DISTINCT FROM a.is_active)
  THEN RAISE EXCEPTION 'SMOKE_SETUP: receiving role fixtures were not created correctly'; END IF;

  f.prefix := 'SMK-USABLE-' || substr(gen_random_uuid()::text, 1, 8);
  INSERT INTO public.products (product_name, product_form, inventory_unit, unit_size)
    VALUES (f.prefix || ' Liquid', 'liquid', 'Gal', 'gal') RETURNING id INTO f.product;
  INSERT INTO public.products (product_name, product_form, inventory_unit, unit_size)
    VALUES (f.prefix || ' Each', 'each', 'Ea', 'ea') RETURNING id INTO f.each_product;
  INSERT INTO public.purchase_orders (po_number, vendor, status, created_by)
    VALUES (f.prefix || '-LEGACY', f.prefix, 'submitted', admin) RETURNING id INTO f.legacy_po;
  INSERT INTO public.purchase_orders (po_number, vendor, status, created_by)
    VALUES (f.prefix || '-OPEN', f.prefix, 'submitted', admin) RETURNING id INTO f.open_po;
  INSERT INTO public.purchase_orders (po_number, vendor, status, created_by)
    VALUES (f.prefix || '-EACH', f.prefix, 'submitted', admin) RETURNING id INTO f.each_po;
  INSERT INTO public.purchase_order_items (purchase_order_id, product_id, quantity_ordered, quantity_received, unit_cost, unit_size)
    VALUES (f.legacy_po, f.product, 20, 0, 1.00, 'gal') RETURNING id INTO f.legacy_line;
  INSERT INTO public.purchase_order_items (purchase_order_id, product_id, quantity_ordered, quantity_received, unit_cost, unit_size)
    VALUES (f.open_po, f.product, 10, 0, 1.00, 'gal') RETURNING id INTO f.open_line;
  INSERT INTO public.purchase_order_items (purchase_order_id, product_id, quantity_ordered, quantity_received, unit_cost, unit_size)
    VALUES (f.each_po, f.each_product, 10, 0, 1.00, 'ea') RETURNING id INTO f.each_line;

  f.legacy_items := jsonb_build_array(
    jsonb_build_object('po_item_id', f.legacy_line, 'quantity', 1, 'condition', 'damaged'),
    jsonb_build_object('po_item_id', f.legacy_line, 'quantity', 1, 'condition', 'wrong_product'),
    jsonb_build_object('po_item_id', f.legacy_line, 'quantity', 1, 'condition', 'mixed'),
    jsonb_build_object('po_item_id', f.legacy_line, 'quantity', 1, 'condition', 'short')
  );
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', rep::text, true);
  SET LOCAL ROLE authenticated;
  f.legacy_reply := public.receive_po_items(f.legacy_items, rep, f.prefix || '-legacy', false);
  RESET ROLE;
  SELECT jsonb_object_agg(condition, qty) INTO f.counts_before
  FROM (SELECT condition, count(*) AS qty FROM public.receiving_records GROUP BY condition) counts;
  INSERT INTO receipt_fixture SELECT f.*;
END
$before_guard$;

\ir ../../supabase/migrations/20270424080000_require_usable_po_receipts.sql
\ir ../../supabase/migrations/20270424090000_label_short_receiving_notice.sql

DO $after_guard$
DECLARE
  f receipt_fixture%ROWTYPE;
  admin uuid := (SELECT id FROM receipt_actors WHERE fixture_role = 'admin');
  rep uuid := (SELECT id FROM receipt_actors WHERE fixture_role = 'sales_rep' AND is_active);
  refuse constant text := 'RECEIVING_CONDITION_NOT_USABLE: Only enter usable goods as Good or Short. Set damaged, wrong or mixed goods aside and report separately.';
  counts_after jsonb;
  rpc text;
  denied record;
  condition_name text;
  items jsonb;
  good_items jsonb;
  short_items jsonb;
  received_good jsonb;
  received_short jsonb;
  legacy_id uuid;
  damage_notice_key text;
  actor_spoof_key text;
  short_id uuid;
  allow_excess boolean;
BEGIN
  SELECT * INTO STRICT f FROM receipt_fixture;
  SELECT jsonb_object_agg(condition, qty) INTO counts_after
  FROM (SELECT condition, count(*) AS qty FROM public.receiving_records GROUP BY condition) counts;
  IF counts_after IS DISTINCT FROM f.counts_before
     OR has_function_privilege('authenticated', 'public._require_usable_po_receipt()', 'EXECUTE')
     OR has_function_privilege('anon', 'public._require_usable_po_receipt()', 'EXECUTE')
     OR has_function_privilege('service_role', 'public._require_usable_po_receipt()', 'EXECUTE')
  THEN RAISE EXCEPTION 'SMOKE_FAIL: guard changed historical counts or exposed its helper'; END IF;
  legacy_id := (f.legacy_reply -> 'receiving_record_ids' ->> 0)::uuid;
  BEGIN
    INSERT INTO public.receiving_records (purchase_order_id, po_item_id, product_id, quantity_received, received_by, condition)
    SELECT purchase_order_id, id, product_id, 1, admin, 'damaged'
    FROM public.purchase_order_items WHERE id = f.open_line;
    RAISE EXCEPTION 'SMOKE_FAIL: direct unusable receipt was accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'RECEIVING_CONDITION_NOT_USABLE:%' THEN RAISE; END IF;
  END;
  damage_notice_key := 'damaged-receiving:' || f.legacy_po || ':' || encode(extensions.digest(
    convert_to(array_to_json(ARRAY[f.prefix || '-legacy'])::text, 'UTF8'), 'sha256'), 'hex');
  good_items := jsonb_build_array(jsonb_build_object(
    'po_item_id', f.open_line, 'quantity', 2.5, 'condition', 'good', 'lot_number', 'GOOD-LOT', 'notes', 'Good proof'));
  short_items := jsonb_build_array(jsonb_build_object(
    'po_item_id', f.open_line, 'quantity', 3, 'condition', 'short', 'lot_number', 'SHORT-LOT', 'notes', 'Short proof'));
  UPDATE public.receiving_records SET condition = condition, notes = 'Historical note'
    WHERE id = legacy_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'SMOKE_FAIL: historical row missing'; END IF;
  BEGIN
    UPDATE public.receiving_records SET condition = 'mixed' WHERE id = legacy_id;
    RAISE EXCEPTION 'SMOKE_FAIL: changed condition accepted unusable goods';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> refuse THEN RAISE; END IF;
  END;

  SET LOCAL ROLE authenticated;
  IF public.receive_po_items(f.legacy_items, rep, f.prefix || '-legacy', false) IS DISTINCT FROM f.legacy_reply
     OR public.receive_po_items_with_excess_notice(f.legacy_items, rep, f.prefix || '-legacy', false) IS DISTINCT FROM f.legacy_reply
  THEN RAISE EXCEPTION 'SMOKE_FAIL: committed pre-migration request did not replay unchanged'; END IF;
  FOREACH condition_name IN ARRAY ARRAY['damaged', 'wrong_product', 'mixed', 'short'] LOOP
    IF jsonb_array_length(public.get_receiving_log(p_condition => condition_name, p_received_by => rep)) <> 1
    THEN RAISE EXCEPTION 'SMOKE_FAIL: historical condition % missing from filtered log', condition_name; END IF;
  END LOOP;
  PERFORM public.notify_damaged_receiving('Old label', 'Old summary', f.legacy_po, damage_notice_key);
  BEGIN
    PERFORM public.reverse_receiving_record(legacy_id, 'Should be refused', rep, f.prefix || '-rep-reverse');
    RAISE EXCEPTION 'SMOKE_FAIL: sales rep reversed an earlier receipt';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'INSUFFICIENT_ROLE' THEN RAISE; END IF;
  END;
  RESET ROLE;
  IF NOT EXISTS (SELECT FROM public.notifications WHERE related_entity_id = f.legacy_po
    AND notification_type = 'po_damaged_received' AND title = 'Damaged Items Received on ' || f.prefix || '-LEGACY'
    AND message LIKE '%damaged%wrong_product%mixed%short%')
  THEN RAISE EXCEPTION 'SMOKE_FAIL: existing historical exception notice no longer builds from the receipt'; END IF;

  -- Both entry points refuse each condition and a batch that starts with a usable allocation.
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', admin::text, true);
  FOREACH rpc IN ARRAY ARRAY['receive_po_items', 'receive_po_items_with_excess_notice'] LOOP
    allow_excess := rpc = 'receive_po_items_with_excess_notice';
    SET LOCAL ROLE authenticated;
    -- Ten remain open. A Good row followed by a stale Short must roll back together.
    FOREACH condition_name IN ARRAY ARRAY['filled', 'stale', 'short-first', 'two-shorts', 'excess'] LOOP
      IF condition_name = 'excess' AND NOT allow_excess THEN CONTINUE; END IF;
      items := jsonb_build_array(jsonb_build_object('po_item_id', f.open_line,
        'quantity', CASE condition_name WHEN 'excess' THEN 11 WHEN 'stale' THEN 4 WHEN 'short-first' THEN 4
          WHEN 'two-shorts' THEN 4 ELSE 10 END,
        'condition', 'short', 'over_receive_reason', 'Proof of rollback'));
      IF condition_name = 'two-shorts' THEN
        -- Two Short lots that together fill the line: the second lot's row check refuses the batch.
        items := jsonb_build_array(jsonb_build_object('po_item_id', f.open_line,
          'quantity', 6, 'condition', 'short', 'lot_number', 'SHORT-LOT-A')) || items;
      ELSIF condition_name = 'stale' THEN
        items := jsonb_build_array(jsonb_build_object('po_item_id', f.open_line,
          'quantity', 6, 'condition', 'good')) || items;
      ELSIF condition_name = 'short-first' THEN
        items := items || jsonb_build_array(jsonb_build_object('po_item_id', f.open_line,
          'quantity', 6, 'condition', 'good'));
      END IF;
      BEGIN
        EXECUTE format('SELECT public.%I($1,$2,$3,$4)', rpc)
          USING items, admin, f.prefix || '-refused-' || rpc || '-' || condition_name, allow_excess;
        RAISE EXCEPTION 'SMOKE_FAIL: % accepted a % Short', rpc, condition_name;
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM NOT LIKE 'RECEIVING_SHORT_FILLS_LINE:%' THEN RAISE; END IF;
      END;
    END LOOP;
    FOREACH condition_name IN ARRAY ARRAY['damaged', 'wrong_product', 'mixed', 'batch', 'fractional-damaged'] LOOP
      items := CASE condition_name
        WHEN 'batch' THEN jsonb_build_array(
          jsonb_build_object('po_item_id', f.open_line, 'quantity', CASE WHEN allow_excess THEN 11 ELSE 2 END,
            'condition', 'good', 'over_receive_reason', 'Proof of rollback'),
          jsonb_build_object('po_item_id', f.legacy_line, 'quantity', 1, 'condition', 'damaged'))
        WHEN 'fractional-damaged' THEN jsonb_build_array(
          jsonb_build_object('po_item_id', f.each_line, 'quantity', 1.5, 'condition', 'damaged'))
        ELSE jsonb_build_array(jsonb_build_object('po_item_id', f.open_line, 'quantity', 1, 'condition', condition_name))
      END;
      BEGIN
        EXECUTE format('SELECT public.%I($1,$2,$3,$4)', rpc)
          USING items, admin, f.prefix || '-refused-' || rpc || '-' || condition_name, allow_excess;
        RAISE EXCEPTION 'SMOKE_FAIL: % accepted %', rpc, condition_name;
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> refuse THEN RAISE; END IF;
      END;
    END LOOP;
    RESET ROLE;
  END LOOP;

  -- Other app roles and forged actors still fail before they can record a valid batch.
  FOR denied IN SELECT id, fixture_role FROM receipt_actors WHERE id NOT IN (admin, rep) LOOP
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', denied.id, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', denied.id::text, true);
    SET LOCAL ROLE authenticated;
    FOREACH rpc IN ARRAY ARRAY['receive_po_items', 'receive_po_items_with_excess_notice'] LOOP
      BEGIN
        EXECUTE format('SELECT public.%I($1,$2,$3,$4)', rpc)
          USING good_items, denied.id, f.prefix || '-refused-role-' || denied.id::text, false;
        RAISE EXCEPTION 'SMOKE_FAIL: % allowed % to receive', rpc, denied.fixture_role;
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'Only admin or sales_rep can receive PO items' THEN RAISE; END IF;
      END;
    END LOOP;
    RESET ROLE;
  END LOOP;
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', admin::text, true);
  SET LOCAL ROLE authenticated;
  FOREACH rpc IN ARRAY ARRAY['receive_po_items', 'receive_po_items_with_excess_notice'] LOOP
    actor_spoof_key := f.prefix || '-refused-actor-' || rpc;
    BEGIN
      EXECUTE format('SELECT public.%I($1,$2,$3,$4)', rpc) USING good_items, rep, actor_spoof_key, false;
      RAISE EXCEPTION 'SMOKE_FAIL: % accepted another actor', rpc;
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM NOT LIKE 'ACTOR_MISMATCH%' THEN RAISE; END IF;
    END;
  END LOOP;
  RESET ROLE;

  IF EXISTS (SELECT FROM public.receiving_records WHERE purchase_order_id IN (f.open_po, f.each_po))
     OR (SELECT count(*) FROM public.receiving_records WHERE purchase_order_id = f.legacy_po) <> 4
     OR (SELECT quantity_available FROM public.inventory WHERE product_id = f.product AND location = 'Main Warehouse') IS DISTINCT FROM 4
     OR (SELECT quantity_on_order FROM public.inventory WHERE product_id = f.product AND location = 'Main Warehouse') IS DISTINCT FROM 26
     OR (SELECT quantity_available FROM public.inventory WHERE product_id = f.each_product AND location = 'Main Warehouse') IS DISTINCT FROM 0
     OR (SELECT count(*) FROM public.inventory_transactions WHERE purchase_order_id IN (f.legacy_po, f.open_po, f.each_po)) <> 4
     OR EXISTS (SELECT FROM public.purchase_orders WHERE id IN (f.open_po, f.each_po) AND status <> 'submitted')
     OR (SELECT status FROM public.purchase_orders WHERE id = f.legacy_po) IS DISTINCT FROM 'partially_received'
     OR EXISTS (SELECT FROM public.purchase_order_items WHERE id IN (f.open_line, f.each_line) AND quantity_received <> 0)
     OR (SELECT quantity_received FROM public.purchase_order_items WHERE id = f.legacy_line) IS DISTINCT FROM 4
     OR EXISTS (SELECT FROM public.notifications WHERE related_entity_id IN (f.legacy_po, f.open_po, f.each_po) AND notification_type = 'over_receive')
     OR EXISTS (SELECT FROM public.failed_notifications WHERE entity_id IN (f.legacy_po, f.open_po, f.each_po))
     OR EXISTS (SELECT FROM public.idempotency_keys WHERE idempotency_key LIKE f.prefix || '-refused-%')
  THEN RAISE EXCEPTION 'SMOKE_FAIL: a refused batch changed receiving, stock, PO, notice or retry state'; END IF;

  SET LOCAL ROLE authenticated;
  received_good := public.receive_po_items(good_items, admin, f.prefix || '-good', false);
  IF public.receive_po_items(good_items, admin, f.prefix || '-good', false) IS DISTINCT FROM received_good
  THEN RAISE EXCEPTION 'SMOKE_FAIL: Good reply changed on retry'; END IF;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', rep::text, true);
  SET LOCAL ROLE authenticated;
  received_short := public.receive_po_items_with_excess_notice(short_items, rep, f.prefix || '-short', false);
  IF public.receive_po_items_with_excess_notice(short_items, rep, f.prefix || '-short', false) IS DISTINCT FROM received_short
  THEN RAISE EXCEPTION 'SMOKE_FAIL: Short reply changed on retry'; END IF;
  PERFORM public.close_purchase_order_short(f.open_po, 'Supplier will not send the balance', f.prefix || '-close');
  RESET ROLE;
  IF (SELECT quantity_available FROM public.inventory WHERE product_id = f.product AND location = 'Main Warehouse') IS DISTINCT FROM 9.5
     OR (SELECT quantity_on_order FROM public.inventory WHERE product_id = f.product AND location = 'Main Warehouse') IS DISTINCT FROM 16
     OR (SELECT count(*) FROM public.inventory_transactions WHERE purchase_order_id = f.open_po) <> 2
     OR (SELECT quantity_received FROM public.purchase_order_items WHERE id = f.open_line) IS DISTINCT FROM 5.5
     OR (SELECT jsonb_object_agg(condition, jsonb_build_array(quantity_received, lot_number, notes))
       FROM public.receiving_records WHERE purchase_order_id = f.open_po)
       IS DISTINCT FROM '{"good":[2.5,"GOOD-LOT","Good proof"],"short":[3,"SHORT-LOT","Short proof"]}'::jsonb
  THEN RAISE EXCEPTION 'SMOKE_FAIL: Good or Short changed saved details, stock or retry totals'; END IF;

  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', admin::text, true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.receive_po_items(good_items, admin, f.prefix || '-refused-closed', false);
    RAISE EXCEPTION 'SMOKE_FAIL: received usable goods into a closed short PO';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'PO_CLOSED:%' THEN RAISE; END IF;
  END;
  short_id := (received_short -> 'receiving_record_ids' ->> 0)::uuid;
  PERFORM public.reverse_receiving_record(legacy_id, 'Historical receipt correction', admin, f.prefix || '-legacy-reverse');
  PERFORM public.reverse_receiving_record(short_id, 'Usable receipt correction', admin, f.prefix || '-short-reverse');
  RESET ROLE;
  IF EXISTS (SELECT FROM public.receiving_records WHERE id IN (legacy_id, short_id))
     OR NOT EXISTS (SELECT FROM public.financial_audit_log WHERE entity_id = legacy_id
       AND operation_type = 'receiving_reversed' AND old_values -> 'receiving_record' ->> 'condition' = 'damaged')
     OR (SELECT status FROM public.purchase_orders WHERE id = f.open_po) IS DISTINCT FROM 'closed'
     OR (SELECT quantity_received FROM public.purchase_order_items WHERE id = f.open_line) IS DISTINCT FROM 2.5
     OR (SELECT quantity_available FROM public.inventory WHERE product_id = f.product AND location = 'Main Warehouse') IS DISTINCT FROM 5.5
     OR (SELECT quantity_on_order FROM public.inventory WHERE product_id = f.product AND location = 'Main Warehouse') IS DISTINCT FROM 17
  THEN RAISE EXCEPTION 'SMOKE_FAIL: historical or closed-short reversal changed stock, evidence or PO state'; END IF;
END
$after_guard$;

DO $short_boundary$
DECLARE
  f receipt_fixture%ROWTYPE;
  actor uuid;
  items jsonb;
  saved jsonb;
  first_id uuid;
  second_actor uuid := (SELECT id FROM receipt_actors WHERE fixture_role = 'sales_rep' AND is_active);
BEGIN
  SELECT * INTO STRICT f FROM receipt_fixture;
  SELECT id INTO STRICT actor FROM receipt_actors WHERE fixture_role = 'admin';
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', actor, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', actor::text, true);
  items := jsonb_build_array(jsonb_build_object('po_item_id', f.each_line, 'quantity', 3, 'condition', 'short'));
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.receive_po_items(jsonb_set(items, '{0,quantity}', '1.5'), actor, f.prefix || '-half', false);
    RAISE EXCEPTION 'SMOKE_FAIL: fractional whole item posted as Short';
  EXCEPTION WHEN check_violation THEN
    IF SQLERRM NOT LIKE 'WHOLE_ITEMS_ONLY:%' THEN RAISE; END IF;
  END;
  first_id := (public.receive_po_items(jsonb_build_array(jsonb_build_object(
    'po_item_id', f.each_line, 'quantity', 4, 'condition', 'good')), actor, f.prefix || '-first', false)
    -> 'receiving_record_ids' ->> 0)::uuid;
  saved := public.receive_po_items(items, actor, f.prefix || '-three-of-six', false);
  RESET ROLE;
  -- A different receiver reviewed three when six were open. The first receipt left only three.
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', second_actor, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', second_actor::text, true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.receive_po_items_with_excess_notice(items, auth.uid(), f.prefix || '-stale-review', false);
    RAISE EXCEPTION 'SMOKE_FAIL: another receiver filled a stale Short';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'RECEIVING_SHORT_FILLS_LINE:%' THEN RAISE; END IF;
  END;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', actor, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', actor::text, true);
  -- Existing quantities already count toward the line total. A condition-only update must not add four again.
  UPDATE public.receiving_records SET condition = 'short' WHERE id = first_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'SMOKE_FAIL: missing Good receipt'; END IF;
  UPDATE public.receiving_records SET condition = 'good' WHERE id = first_id;
  SET LOCAL ROLE authenticated;
  PERFORM public.receive_po_items(jsonb_set(items, '{0,condition}', '"good"'), actor, f.prefix || '-finish', false);
  IF public.receive_po_items(items, actor, f.prefix || '-three-of-six', false) IS DISTINCT FROM saved
  THEN RAISE EXCEPTION 'SMOKE_FAIL: Short retry failed after a later Good completion'; END IF;
  RESET ROLE;
  BEGIN
    UPDATE public.receiving_records SET condition = 'short' WHERE id = first_id;
    RAISE EXCEPTION 'SMOKE_FAIL: filled line allowed a change to Short';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'RECEIVING_SHORT_FILLS_LINE:%' THEN RAISE; END IF;
  END;
  IF (SELECT status FROM public.purchase_orders WHERE id = f.each_po) IS DISTINCT FROM 'fully_received'
     OR (SELECT count(*) FROM public.receiving_records WHERE po_item_id = f.each_line AND condition = 'short') <> 1
  THEN RAISE EXCEPTION 'SMOKE_FAIL: later completion changed the original Short'; END IF;

  -- A saved Short is rechecked when its quantity or line changes. Historical rows stay editable.
  first_id := (saved -> 'receiving_record_ids' ->> 0)::uuid;
  UPDATE public.receiving_records SET notes = 'Short note' WHERE id = first_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'SMOKE_FAIL: missing saved Short'; END IF;
  BEGIN
    UPDATE public.receiving_records SET quantity_received = 2 WHERE id = first_id;
    RAISE EXCEPTION 'SMOKE_FAIL: a Short on a filled line accepted a quantity change';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'RECEIVING_SHORT_FILLS_LINE:%' THEN RAISE; END IF;
  END;
  -- The legacy line has 17 open, so moving the three-unit Short there leaves a balance.
  UPDATE public.receiving_records SET po_item_id = f.legacy_line, purchase_order_id = f.legacy_po WHERE id = first_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'SMOKE_FAIL: Short could not move to an open line'; END IF;
  -- On the same line only the increase counts: 17 open, so growing three to ten adds 7 and is fine; ten to 27 adds 17 and fills it.
  UPDATE public.receiving_records SET quantity_received = 10 WHERE id = first_id;
  BEGIN
    UPDATE public.receiving_records SET quantity_received = 27 WHERE id = first_id;
    RAISE EXCEPTION 'SMOKE_FAIL: a Short quantity increase filled its line';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'RECEIVING_SHORT_FILLS_LINE:%' THEN RAISE; END IF;
  END;
  BEGIN
    UPDATE public.receiving_records SET po_item_id = f.each_line, purchase_order_id = f.each_po WHERE id = first_id;
    RAISE EXCEPTION 'SMOKE_FAIL: a Short moved onto a filled line';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'RECEIVING_SHORT_FILLS_LINE:%' THEN RAISE; END IF;
  END;
  UPDATE public.receiving_records SET quantity_received = 2
    WHERE purchase_order_id = f.legacy_po AND condition = 'mixed';
  IF NOT FOUND THEN RAISE EXCEPTION 'SMOKE_FAIL: historical Mixed row could not be edited'; END IF;
END
$short_boundary$;

ROLLBACK;
SELECT 'USABLE_PO_RECEIPTS_PROOF_PASS';
