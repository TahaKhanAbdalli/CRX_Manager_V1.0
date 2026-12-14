-- Rollback-only proof for financial customer scope and aggregate delivery stock warnings.
DO $smoke$
DECLARE
  v_ticket_photo uuid;
  v_admin uuid;
  v_sales uuid;
  v_suffix text := substr(md5(random()::text), 1, 8);
  v_owned_customer uuid;
  v_other_customer uuid;
  v_owned_invoice uuid;
  v_other_invoice uuid;
  v_product uuid;
  v_order uuid;
  v_order_item_a uuid;
  v_order_item_b uuid;
  v_delivery uuid;
  v_delivery_item_a uuid;
  v_delivery_item_b uuid;
  v_open_date date;
  v_completed_at timestamptz;
  v_result jsonb;
  v_replay jsonb;
  v_cached jsonb;
  v_available numeric;
  v_count bigint;
  v_notification_count bigint;
  v_customer_after uuid;
  v_err text;
  v_other_key text := 'smk-fin-scope-other-' || v_suffix;
  v_owned_key text := 'smk-fin-scope-owned-' || v_suffix;
  v_delivery_key text := 'smk-delivery-aggregate-' || v_suffix;
BEGIN
  SELECT id
    INTO v_admin
    FROM public.profiles
   WHERE role = 'admin'
     AND is_active = true
   ORDER BY created_at
   LIMIT 1;

  SELECT id
    INTO v_sales
    FROM public.profiles
   WHERE role = 'sales_rep'
     AND is_active = true
   ORDER BY created_at
   LIMIT 1;

  IF v_admin IS NULL OR v_sales IS NULL THEN
    RAISE EXCEPTION 'SMOKE_SETUP: active admin and sales_rep required';
  END IF;

  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('sub', v_admin, 'role', 'authenticated')::text,
    true
  );

  -- Own customer: the rep on record and named in its commission split (statement scope, M14 follow-up).
  INSERT INTO public.customers (farm_name, assigned_sales_rep, default_commission_split)
  VALUES ('[SMOKE] Owned Financial Customer ' || v_suffix, v_sales,
          jsonb_build_object('splits', jsonb_build_array(jsonb_build_object('recipient_user_id', v_sales, 'percentage', 100))))
  RETURNING id INTO v_owned_customer;

  INSERT INTO public.customers (farm_name, assigned_sales_rep)
  VALUES ('[SMOKE] Other Financial Customer ' || v_suffix, NULL)
  RETURNING id INTO v_other_customer;

  -- Admin establishes an unassigned-customer invoice and cached response.
  v_other_invoice := public.save_invoice(
    jsonb_build_object(
      'customer_id', v_other_customer,
      'invoice_type', 'misc_charge',
      'status', 'draft',
      'invoice_date', CURRENT_DATE,
      'header_notes', '[SMOKE] other customer'
    ),
    '[]'::jsonb,
    v_other_key
  );

  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('sub', v_sales, 'role', 'authenticated')::text,
    true
  );

  -- Assigned-customer create and replay remain available to sales reps.
  v_owned_invoice := public.save_invoice(
    jsonb_build_object(
      'customer_id', v_owned_customer,
      'invoice_type', 'misc_charge',
      'status', 'draft',
      'salesman_id', v_sales,
      'invoice_date', CURRENT_DATE,
      'header_notes', '[SMOKE] assigned customer'
    ),
    '[]'::jsonb,
    v_owned_key
  );

  IF public.save_invoice(
       jsonb_build_object(
         'customer_id', v_owned_customer,
         'invoice_type', 'misc_charge',
         'status', 'draft',
         'salesman_id', v_sales,
         'invoice_date', CURRENT_DATE,
         'header_notes', '[SMOKE] assigned customer'
       ),
       '[]'::jsonb,
       v_owned_key
     ) IS DISTINCT FROM v_owned_invoice THEN
    RAISE EXCEPTION 'SMOKE_FAIL: assigned-customer invoice replay changed identity';
  END IF;

  PERFORM *
    FROM public.get_customer_statement(
      v_owned_customer,
      CURRENT_DATE - 1,
      CURRENT_DATE + 1
    );

  -- Since the M14 follow-up (Mason, #3146, 8 Dec 2026) a sales rep reads only an own customer's statement
  -- (commission split); a rep still invoices ANY customer under the rep's own name (20261013220000).
  BEGIN
    PERFORM *
      FROM public.get_customer_statement(
        v_other_customer,
        CURRENT_DATE - 1,
        CURRENT_DATE + 1
      );
    RAISE EXCEPTION 'SMOKE_FAIL: sales_rep read another customer''s statement';
  EXCEPTION WHEN OTHERS THEN
    v_err := SQLERRM;
    IF v_err LIKE 'SMOKE_FAIL:%' THEN RAISE; END IF;
    IF v_err <> 'CUSTOMER_SCOPE_DENIED' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: wrong off-split statement error: %', v_err;
    END IF;
  END;
  v_result := to_jsonb(public.save_invoice(
    jsonb_build_object(
      'customer_id', v_other_customer,
      'invoice_type', 'misc_charge',
      'status', 'draft',
      'salesman_id', NULL,
      'invoice_date', CURRENT_DATE,
      'header_notes', '[SMOKE] rep invoices an unassigned customer'
    ),
    '[]'::jsonb,
    'smk-fin-scope-rep-any-' || v_suffix
  ));
  IF NOT EXISTS (
    SELECT 1 FROM public.invoices
     WHERE id = (v_result #>> '{}')::uuid
       AND customer_id = v_other_customer
       AND salesman_id = v_sales
  ) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: sales_rep could not invoice an unassigned customer under their own name';
  END IF;

  -- This call reuses the admin's committed key. The rep must be refused without the
  -- admin's cached invoice ID being returned (an actor-bound receipt, or since
  -- 20261013220000 the own-name check, refuses it).
  BEGIN
    PERFORM public.save_invoice(
      jsonb_build_object(
        'customer_id', v_other_customer,
        'invoice_type', 'misc_charge',
        'status', 'draft',
        'invoice_date', CURRENT_DATE,
        'header_notes', '[SMOKE] other customer'
      ),
      '[]'::jsonb,
      v_other_key
    );
    RAISE EXCEPTION 'SMOKE_FAIL: sales_rep replayed the admin''s invoice result';
  EXCEPTION WHEN OTHERS THEN
    v_err := SQLERRM;
    IF v_err LIKE 'SMOKE_FAIL:%' THEN RAISE; END IF;
    IF v_err NOT IN ('IDEMPOTENCY_ACTOR_MISMATCH', 'INVOICE_SCOPE_DENIED') THEN
      RAISE EXCEPTION 'SMOKE_FAIL: wrong invoice replay refusal: %', v_err;
    END IF;
  END;

  BEGIN
    PERFORM public.save_invoice(
      jsonb_build_object(
        'id', v_other_invoice,
        'customer_id', v_other_customer,
        'invoice_type', 'misc_charge',
        'status', 'draft',
        'invoice_date', CURRENT_DATE,
        'header_notes', '[SMOKE] forbidden edit'
      ),
      '[]'::jsonb,
      'smk-fin-scope-edit-' || v_suffix
    );
    RAISE EXCEPTION 'SMOKE_FAIL: sales_rep edited an admin''s invoice that is not under the rep''s name';
  EXCEPTION WHEN OTHERS THEN
    v_err := SQLERRM;
    IF v_err LIKE 'SMOKE_FAIL:%' THEN RAISE; END IF;
    IF v_err <> 'INVOICE_SCOPE_DENIED' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: wrong invoice edit refusal: %', v_err;
    END IF;
  END;

  -- A sales rep must not take over someone else's invoice by moving it onto a
  -- customer the rep owns.
  BEGIN
    PERFORM public.save_invoice(
      jsonb_build_object(
        'id', v_other_invoice,
        'customer_id', v_owned_customer,
        'invoice_type', 'misc_charge',
        'status', 'draft',
        'salesman_id', v_sales,
        'invoice_date', CURRENT_DATE,
        'header_notes', '[SMOKE] forbidden customer reassignment'
      ),
      '[]'::jsonb,
      'smk-fin-scope-reassign-' || v_suffix
    );
    RAISE EXCEPTION 'SMOKE_FAIL: sales_rep moved an admin''s invoice onto their customer';
  EXCEPTION WHEN OTHERS THEN
    v_err := SQLERRM;
    IF v_err LIKE 'SMOKE_FAIL:%' THEN RAISE; END IF;
    IF v_err <> 'INVOICE_SCOPE_DENIED' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: wrong invoice move refusal: %', v_err;
    END IF;
  END;

  SELECT customer_id
    INTO v_customer_after
    FROM public.invoices
   WHERE id = v_other_invoice;
  IF v_customer_after IS DISTINCT FROM v_other_customer THEN
    RAISE EXCEPTION 'SMOKE_FAIL: forbidden invoice reassignment changed customer';
  END IF;

  -- Inactive sales profiles must lose both scoped endpoints immediately.
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('sub', v_admin, 'role', 'authenticated')::text,
    true
  );
  UPDATE public.profiles SET is_active = false WHERE id = v_sales;
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('sub', v_sales, 'role', 'authenticated')::text,
    true
  );
  BEGIN
    PERFORM *
      FROM public.get_customer_statement(
        v_owned_customer,
        CURRENT_DATE - 1,
        CURRENT_DATE + 1
      );
    RAISE EXCEPTION 'SMOKE_FAIL: inactive sales_rep read a statement';
  EXCEPTION WHEN OTHERS THEN
    v_err := SQLERRM;
    IF v_err LIKE 'SMOKE_FAIL:%' THEN RAISE; END IF;
    IF v_err <> 'INSUFFICIENT_ROLE' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: wrong inactive statement error: %', v_err;
    END IF;
  END;

  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('sub', v_admin, 'role', 'authenticated')::text,
    true
  );
  UPDATE public.profiles SET is_active = true WHERE id = v_sales;

  -- Build two delivery lines for the same product. Each line (6) is below
  -- on-hand (10), but their aggregate (12) is short by 2.
  SELECT gs::date
    INTO v_open_date
    FROM generate_series(CURRENT_DATE, CURRENT_DATE - 365, interval '-1 day') AS gs
   WHERE NOT EXISTS (
     SELECT 1
       FROM public.accounting_periods ap
      WHERE gs::date BETWEEN ap.period_start AND ap.period_end
   )
   ORDER BY gs DESC
   LIMIT 1;

  IF v_open_date IS NULL THEN
    RAISE EXCEPTION 'SMOKE_SETUP: no open accounting date available';
  END IF;

  v_completed_at := CASE
    WHEN v_open_date = CURRENT_DATE THEN clock_timestamp() - interval '1 minute'
    ELSE (v_open_date::timestamp + time '12:00') AT TIME ZONE 'America/Chicago'
  END;

  -- A product is born pricing-free (require_governed_product_pricing refuses
  -- current_cost on INSERT), and order lines need a positive cost basis, so
  -- price the shell through the governed preview/apply path the app uses
  -- (the smoke-order-invoice-type-gate.sql pattern).
  INSERT INTO public.products (
    product_name, unit_size, epa_registration, product_form, inventory_unit
  ) VALUES (
    '[SMOKE] Aggregate Stock Product ' || v_suffix,
    'Gal', '999999-99999', 'liquid', 'Gal'
  ) RETURNING id INTO v_product;
  v_result := public.preview_product_pricing_changes(
    'product_page',
    NULL,
    jsonb_build_array(jsonb_build_object(
      'product_id', v_product, 'row_version', 1, 'pricing_mode', 'price_driven',
      'new_cost', '6.00', 'tier1_price', '10.00', 'tier2_price', '10.00', 'tier3_price', '10.00'
    )),
    v_admin,
    'smk-agg-pricing-preview-' || v_suffix
  );
  IF v_result->>'status' IS DISTINCT FROM 'previewed'
     OR (v_result->>'apply_allowed')::boolean IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'SMOKE_SETUP: governed product pricing preview failed: %', v_result;
  END IF;
  PERFORM public.apply_product_pricing_change_set(
    (v_result->>'change_set_id')::uuid,
    v_result->>'request_fingerprint',
    v_admin,
    'smk-agg-pricing-apply-' || v_suffix
  );
  IF (SELECT current_cost FROM public.products WHERE id = v_product) IS DISTINCT FROM 6.00::numeric THEN
    RAISE EXCEPTION 'SMOKE_SETUP: governed product pricing apply did not price the product';
  END IF;
  v_result := NULL;

  INSERT INTO public.inventory (
    product_id, location, quantity_available, quantity_prebooked, unit_size
  ) VALUES (v_product, 'Main Warehouse', 10, 12, 'Gal');

  INSERT INTO public.orders (
    order_number, customer_id, salesman_id, order_date, status, booking_draw
  ) VALUES (
    '[SMOKE] AGG-' || v_suffix,
    v_owned_customer,
    v_sales,
    v_open_date,
    'confirmed',
    false
  ) RETURNING id INTO v_order;

  INSERT INTO public.order_items (
    order_id, product_id, product_name, price_per_unit, cost_per_unit,
    total_units_needed, total_price, profit, net_margin,
    quantity_delivered, quantity_remaining
  ) VALUES (
    v_order, v_product, '[SMOKE] aggregate line A', 10, 6,
    6, 60, 24, 40, 0, 6
  ) RETURNING id INTO v_order_item_a;

  INSERT INTO public.order_items (
    order_id, product_id, product_name, price_per_unit, cost_per_unit,
    total_units_needed, total_price, profit, net_margin,
    quantity_delivered, quantity_remaining
  ) VALUES (
    v_order, v_product, '[SMOKE] aggregate line B', 10, 6,
    6, 60, 24, 40, 0, 6
  ) RETURNING id INTO v_order_item_b;

  INSERT INTO public.deliveries (
    delivery_number, order_id, customer_id, assigned_driver,
    scheduled_date, status, created_by
  ) VALUES (
    '[SMOKE] AGG-' || v_suffix,
    v_order,
    v_owned_customer,
    NULL,
    v_open_date,
    'scheduled',
    v_admin
  ) RETURNING id INTO v_delivery;

  INSERT INTO public.delivery_items (
    delivery_id, order_item_id, product_id, quantity,
    quantity_delivered, unit_size
  ) VALUES (
    v_delivery, v_order_item_a, v_product, 6, 0, 'Gal'
  ) RETURNING id INTO v_delivery_item_a;

  INSERT INTO public.delivery_items (
    delivery_id, order_item_id, product_id, quantity,
    quantity_delivered, unit_size
  ) VALUES (
    v_delivery, v_order_item_b, v_product, 6, 0, 'Gal'
  ) RETURNING id INTO v_delivery_item_b;

  UPDATE public.deliveries SET status = 'in_progress' WHERE id = v_delivery;

  -- 20261022075000 (Goal 5): a completion names its saved proof; this chain uses a ticket photo.
  INSERT INTO storage.objects (bucket_id, name, owner_id, metadata)
  VALUES ('delivery-photos', 'delivery-photos/' || v_delivery || '/smoke-ticket.jpg', v_admin::text, '{"size": 1024, "mimetype": "image/jpeg"}'::jsonb);
  INSERT INTO public.delivery_photos (delivery_id, storage_path, image_url, uploaded_by, caption, sort_order)
  VALUES (v_delivery, 'delivery-photos/' || v_delivery || '/smoke-ticket.jpg', 'x', v_admin, 'Signed paper delivery ticket', 0)
  RETURNING id INTO v_ticket_photo;

  v_result := public.complete_delivery(
    v_delivery,
    'Aggregate Smoke Receiver',
    v_admin,
    jsonb_build_object(
      v_delivery_item_a::text, 6,
      v_delivery_item_b::text, 6
    ),
    NULL,
    NULL,
    v_delivery_key,
    v_completed_at,
    'paper_ticket',
    v_ticket_photo::text
  );

  IF COALESCE((v_result->>'stock_warning')::boolean, false) IS DISTINCT FROM true
     OR COALESCE((v_result->>'short_stock_count')::integer, 0) <> 1
     OR jsonb_array_length(COALESCE(v_result->'warnings', '[]'::jsonb)) <> 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: aggregate warning result was incomplete: %', v_result;
  END IF;

  SELECT quantity_available
    INTO v_available
    FROM public.inventory
   WHERE product_id = v_product
     AND location = 'Main Warehouse';

  IF v_available <> -2 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: WARN-NOT-BLOCK inventory result expected -2, got %', v_available;
  END IF;

  SELECT count(*)
    INTO v_count
    FROM public.inventory_transactions
   WHERE delivery_id = v_delivery
     AND product_id = v_product
     AND transaction_type = 'delivered'
     AND requires_review = true
     AND notes LIKE '%[SHORT STOCK — review required]%';

  IF v_count <> 2 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: expected both repeated-product ledger rows flagged, got %', v_count;
  END IF;

  SELECT count(*)
    INTO v_count
    FROM public.activity_feed
   WHERE related_entity_id = v_delivery
     AND event_type = 'delivery_short_stock';

  IF v_count <> 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: expected one aggregate stock activity, got %', v_count;
  END IF;

  SELECT result
    INTO v_cached
    FROM public.idempotency_keys
   WHERE idempotency_key = v_delivery_key
     AND operation = 'complete_delivery';

  IF v_cached IS DISTINCT FROM v_result THEN
    RAISE EXCEPTION 'SMOKE_FAIL: cached aggregate result differs: cached=% returned=%',
      v_cached, v_result;
  END IF;

  SELECT count(*)
    INTO v_notification_count
    FROM public.notifications
   WHERE related_entity_id = v_delivery
     AND notification_type = 'stock_warning';

  v_replay := public.complete_delivery(
    v_delivery,
    'Aggregate Smoke Receiver',
    v_admin,
    jsonb_build_object(
      v_delivery_item_a::text, 6,
      v_delivery_item_b::text, 6
    ),
    NULL,
    NULL,
    v_delivery_key,
    v_completed_at,
    'paper_ticket',
    v_ticket_photo::text
  );

  IF v_replay IS DISTINCT FROM v_result THEN
    RAISE EXCEPTION 'SMOKE_FAIL: aggregate replay changed result: first=% replay=%',
      v_result, v_replay;
  END IF;

  SELECT count(*)
    INTO v_count
    FROM public.notifications
   WHERE related_entity_id = v_delivery
     AND notification_type = 'stock_warning';

  IF v_count <> v_notification_count THEN
    RAISE EXCEPTION 'SMOKE_FAIL: replay duplicated stock notifications: before=% after=%',
      v_notification_count, v_count;
  END IF;

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK';
END
$smoke$;
