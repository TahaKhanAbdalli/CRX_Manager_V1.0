-- ============================================================================
-- ROLLED-BACK smoke: get_chemical_sale_history gives cost and margin to admins only (M15, 20270422180000)
-- ----------------------------------------------------------------------------
-- REQUIRES 20270422180000_m15_chemical_sale_history (and 20270201100000 _require_page_access). Read-only report.
-- Builds one two-payer (50/50 Bill Split) chemical sale the way the app does (order -> delivery -> complete_delivery ->
-- post_invoice_group), then reads the report as each kind of caller:
--   A  admin: one row per payer (two rows, one split group, 50% each); unit cost, total cost and margin are filled and
--      equal the invoice lines' own cost (cost_cents, ROUND(cost_cents x quantity)) and the one-decimal margin;
--   B  sales rep who owns the main customer (named in its commission split): only that payer's row, the same
--      quantity and price as the admin's, but unit cost, total cost and margin are all NULL;
--   C  an inactive-or-unknown id, a driver/applicator/office profile: PAGE_ACCESS_DENIED; a sales rep with Reports
--      hidden (only if one exists): PAGE_ACCESS_DENIED; signed-out (anon): no EXECUTE;
--   D  missing or reversed dates: CHEMICAL_SALE_HISTORY_DATES_INVALID; the function is SECURITY DEFINER, search_path
--      public, pg_temp, EXECUTE for authenticated and not anon.
-- Not provable here (needs the disposable replay, prove-chemical-sale-history-real-schema.mjs): the RUP, vendor and
-- manufacturer filters, the excluded draft/voided/deleted/credit-memo invoices and the field-and-acre split (they need
-- invoice rows written with triggers off).
-- Fixtures: [SMOKE] customers; the sale uses the first real active product with a whole-cent cost (a real FK target,
-- as smoke-bill-split-payers-read.sql). Report rows are narrowed to this chain's two invoices, so real sales in the date
-- window do not matter. Everything rolls back; sequence numbers used stay used.
-- HOW TO RUN: npm run smoke:live -- --spec get_chemical_sale_history  (one statement; ends in SMOKE_PASS_ROLLBACK).
-- ============================================================================

DO $smoke$
DECLARE
  v_suffix text := substr(md5(random()::text), 1, 8);
  v_today date := (now() AT TIME ZONE 'America/Chicago')::date;
  v_admin uuid;
  v_rep uuid;
  v_rep_hidden uuid;
  v_other uuid;
  v_main uuid;
  v_payer2 uuid;
  v_product public.products%ROWTYPE;
  v_order uuid;
  v_line uuid;
  v_delivery uuid;
  v_group uuid;
  v_inv_main uuid;
  v_inv_p2 uuid;
  v_versions jsonb;
  v_expect jsonb;
  v_n int;
  v_c1 int;
  v_c2 int;
  v_c3 int;
  v_own int;
  v_groups int;
  v_pct_lo numeric;
  v_pct_hi numeric;
  v_bad int;
  v_fails text := '';
BEGIN
  SELECT id INTO v_admin FROM public.profiles WHERE role = 'admin' AND is_active = true ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_rep FROM public.profiles
   WHERE role = 'sales_rep' AND is_active = true AND NOT ('reports' = ANY (COALESCE(denied_pages, ARRAY[]::text[])))
   ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_rep_hidden FROM public.profiles
   WHERE role = 'sales_rep' AND is_active = true AND 'reports' = ANY (COALESCE(denied_pages, ARRAY[]::text[]))
   ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_other FROM public.profiles
   WHERE role IN ('driver', 'applicator', 'office') AND is_active = true ORDER BY role, created_at, id LIMIT 1;
  SELECT * INTO v_product FROM public.products
   WHERE is_active = true AND current_cost > 0 AND current_cost = round(current_cost, 2) ORDER BY created_at, id LIMIT 1;
  IF v_admin IS NULL OR v_rep IS NULL OR v_other IS NULL OR v_product.id IS NULL THEN
    RAISE EXCEPTION 'SMOKE_SETUP: needs an active admin, a sales rep with Reports shown, a driver/applicator/office profile and a product with a whole-cent cost';
  END IF;

  -- Fixture, as the admin. The main customer lists the rep in its commission split (the rep's "own customer").
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  INSERT INTO public.customers (farm_name, account_number, default_commission_split)
    VALUES ('[SMOKE] CSH main ' || v_suffix, '[SMOKE]-CSH-' || v_suffix || '-1',
            jsonb_build_object('splits', jsonb_build_array(jsonb_build_object('recipient_user_id', v_rep, 'percentage', 100))))
    RETURNING id INTO v_main;
  INSERT INTO public.customers (farm_name, account_number)
    VALUES ('[SMOKE] CSH payer 2 ' || v_suffix, '[SMOKE]-CSH-' || v_suffix || '-2') RETURNING id INTO v_payer2;
  INSERT INTO public.orders (order_number, customer_id, order_date, status, salesman_id)
    VALUES ('SMK-CSH-' || v_suffix, v_main, CURRENT_DATE, 'confirmed', v_admin) RETURNING id INTO v_order;
  PERFORM set_config('app.crx_below_cost_operation', 'create_direct_order', true);
  INSERT INTO public.order_items (order_id, product_id, product_name, unit_size, price_per_unit, cost_per_unit,
    total_units_needed, total_price, quantity_delivered, quantity_remaining)
    VALUES (v_order, v_product.id, '[SMOKE] Chemical history', 'gal', v_product.current_cost + 7.33, v_product.current_cost,
      10, (v_product.current_cost + 7.33) * 10, 0, 10) RETURNING id INTO v_line;
  PERFORM set_config('app.crx_below_cost_operation', '', true);
  INSERT INTO public.order_shares (order_id, customer_id, customer_name, split_percentage, amount_cents, is_primary, sort_order)
    VALUES (v_order, v_main, '[SMOKE] CSH main', 50, 0, true, 1), (v_order, v_payer2, '[SMOKE] CSH payer 2', 50, 0, false, 2);
  INSERT INTO public.deliveries (delivery_number, order_id, customer_id, status, scheduled_date, created_by)
    VALUES ('SMK-CSH-' || v_suffix, v_order, v_main, 'scheduled', CURRENT_DATE, v_admin) RETURNING id INTO v_delivery;
  INSERT INTO public.delivery_items (delivery_id, order_item_id, product_id, quantity, unit_size)
    VALUES (v_delivery, v_line, v_product.id, 10, 'gal');
  PERFORM public.confirm_delivery(v_delivery, v_admin, 'smk-csh-confirm-' || v_suffix);
  PERFORM public.complete_delivery(v_delivery, 'No proof — recorded by office', v_admin, NULL, NULL, NULL,
    'smk-csh-complete-' || v_suffix, NULL, 'no_proof', 'Rolled-back smoke; chemical sale history');
  SELECT id INTO v_inv_main FROM public.invoices WHERE delivery_id = v_delivery AND customer_id = v_main AND status = 'draft';
  SELECT id INTO v_inv_p2 FROM public.invoices WHERE delivery_id = v_delivery AND customer_id = v_payer2 AND status = 'draft';
  SELECT min(invoice_group_id::text)::uuid INTO v_group FROM public.invoices WHERE delivery_id = v_delivery AND status = 'draft';
  IF v_inv_main IS NULL OR v_inv_p2 IS NULL OR v_group IS NULL THEN
    RAISE EXCEPTION 'SMOKE_SETUP: the delivery did not draft one invoice per payer in one split group';
  END IF;
  SELECT jsonb_object_agg(id, public._invoice_post_version(id)) INTO v_versions FROM public.invoices WHERE invoice_group_id = v_group;
  PERFORM public.post_invoice_group(v_group, v_admin, v_versions, 'smk-csh-post-' || v_suffix);
  IF (SELECT count(*) FROM public.invoices WHERE invoice_group_id = v_group AND status = 'posted') <> 2 THEN
    RAISE EXCEPTION 'SMOKE_SETUP: the two payer invoices did not post';
  END IF;
  -- What each product line says, read as the owner: the report must repeat it exactly for an admin.
  SELECT jsonb_object_agg(ii.id::text, jsonb_build_object(
           'unit', ii.cost_cents, 'total', ROUND(ii.cost_cents * ii.quantity)::bigint, 'ext', ii.extended_cents, 'qty', ii.quantity,
           'margin', ROUND((ii.extended_cents - ROUND(ii.cost_cents * ii.quantity)::bigint) * 100.0 / NULLIF(ii.extended_cents, 0), 1)))
    INTO v_expect
    FROM public.invoice_items ii
   WHERE ii.invoice_id IN (v_inv_main, v_inv_p2) AND ii.product_id = v_product.id AND ii.charge_type IS NULL;
  IF (SELECT count(*) FROM jsonb_object_keys(v_expect)) <> 2
     OR EXISTS (SELECT 1 FROM jsonb_each(v_expect) e WHERE COALESCE((e.value ->> 'unit')::bigint, 0) <= 0 OR COALESCE((e.value ->> 'ext')::bigint, 0) = 0) THEN
    RAISE EXCEPTION 'SMOKE_SETUP: want two product lines with a cost and a price, got %', v_expect;
  END IF;

  -- A: the admin sees both payers with cost, total cost and margin.
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  SET LOCAL ROLE authenticated;
  SELECT count(*), count(r.unit_cost_cents), count(r.total_cost_cents), count(r.margin_pct), count(DISTINCT r.split_group_id),
         min(r.split_pct), max(r.split_pct)
    INTO v_n, v_c1, v_c2, v_c3, v_groups, v_pct_lo, v_pct_hi
    FROM public.get_chemical_sale_history(v_today - 3, v_today + 3, v_product.id) r
   WHERE r.invoice_id IN (v_inv_main, v_inv_p2);
  SELECT count(*) INTO v_bad
    FROM public.get_chemical_sale_history(v_today - 3, v_today + 3, v_product.id) r
   WHERE r.invoice_id IN (v_inv_main, v_inv_p2)
     AND (r.unit_cost_cents IS DISTINCT FROM (v_expect -> r.invoice_item_id::text ->> 'unit')::bigint
          OR r.total_cost_cents IS DISTINCT FROM (v_expect -> r.invoice_item_id::text ->> 'total')::bigint
          OR r.total_cents IS DISTINCT FROM (v_expect -> r.invoice_item_id::text ->> 'ext')::bigint
          OR r.quantity IS DISTINCT FROM (v_expect -> r.invoice_item_id::text ->> 'qty')::numeric
          OR r.margin_pct IS DISTINCT FROM (v_expect -> r.invoice_item_id::text ->> 'margin')::numeric);
  RESET ROLE;
  IF v_n IS DISTINCT FROM 2 OR v_c1 IS DISTINCT FROM 2 OR v_c2 IS DISTINCT FROM 2 OR v_c3 IS DISTINCT FROM 2 THEN
    v_fails := v_fails || format(' (A) admin got %s rows with %s unit costs, %s total costs, %s margins; want 2 of each;', v_n, v_c1, v_c2, v_c3);
  END IF;
  IF v_bad IS DISTINCT FROM 0 THEN
    v_fails := v_fails || format(' (A) %s admin rows differ from their invoice lines (cost, total, quantity or margin);', v_bad);
  END IF;
  IF v_groups IS DISTINCT FROM 1 OR v_pct_lo IS DISTINCT FROM 50 OR v_pct_hi IS DISTINCT FROM 50 THEN
    v_fails := v_fails || format(' (A) split groups %s, split percent %s..%s; want one group, 50 and 50;', v_groups, v_pct_lo, v_pct_hi);
  END IF;

  -- B: the rep who owns the main customer sees that payer only, with every cost value blank.
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  SET LOCAL ROLE authenticated;
  SELECT count(*), count(r.unit_cost_cents), count(r.total_cost_cents), count(r.margin_pct), count(*) FILTER (WHERE r.customer_id = v_main)
    INTO v_n, v_c1, v_c2, v_c3, v_own
    FROM public.get_chemical_sale_history(v_today - 3, v_today + 3, v_product.id) r
   WHERE r.invoice_id IN (v_inv_main, v_inv_p2);
  SELECT count(*) INTO v_bad
    FROM public.get_chemical_sale_history(v_today - 3, v_today + 3, v_product.id) r
   WHERE r.invoice_id IN (v_inv_main, v_inv_p2)
     AND (r.total_cents IS DISTINCT FROM (v_expect -> r.invoice_item_id::text ->> 'ext')::bigint
          OR r.quantity IS DISTINCT FROM (v_expect -> r.invoice_item_id::text ->> 'qty')::numeric
          OR r.unit_price_cents IS NULL);
  RESET ROLE;
  IF v_n IS DISTINCT FROM 1 OR v_own IS DISTINCT FROM 1 THEN
    v_fails := v_fails || format(' (B) rep got %s rows (%s of their own customer); want 1 and 1;', v_n, v_own);
  END IF;
  IF v_c1 IS DISTINCT FROM 0 OR v_c2 IS DISTINCT FROM 0 OR v_c3 IS DISTINCT FROM 0 THEN
    v_fails := v_fails || format(' (B) rep saw cost values: %s unit costs, %s total costs, %s margins; want none;', v_c1, v_c2, v_c3);
  END IF;
  IF v_bad IS DISTINCT FROM 0 THEN
    v_fails := v_fails || format(' (B) %s rep rows differ from the invoice in quantity or price;', v_bad);
  END IF;

  -- C: refused callers. An id with no active profile (how a deactivated account looks) and a non-sales staff profile.
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', gen_random_uuid(), 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM count(*) FROM public.get_chemical_sale_history(v_today - 3, v_today + 3);
    v_fails := v_fails || ' (C) an id with no active profile read the report;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'PAGE_ACCESS_DENIED%' THEN v_fails := v_fails || ' (C) unknown id got the wrong refusal: ' || SQLERRM || ';'; END IF;
  END;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_other, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_other::text, true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM count(*) FROM public.get_chemical_sale_history(v_today - 3, v_today + 3);
    v_fails := v_fails || ' (C) a driver/applicator/office profile read the report;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'PAGE_ACCESS_DENIED%' THEN v_fails := v_fails || ' (C) non-sales staff got the wrong refusal: ' || SQLERRM || ';'; END IF;
  END;
  RESET ROLE;
  IF v_rep_hidden IS NOT NULL THEN
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_rep_hidden, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_rep_hidden::text, true);
    SET LOCAL ROLE authenticated;
    BEGIN
      PERFORM count(*) FROM public.get_chemical_sale_history(v_today - 3, v_today + 3);
      v_fails := v_fails || ' (C) a sales rep with Reports hidden read the report;';
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM NOT LIKE 'PAGE_ACCESS_DENIED%' THEN v_fails := v_fails || ' (C) a rep with Reports hidden got the wrong refusal: ' || SQLERRM || ';'; END IF;
    END;
    RESET ROLE;
  END IF;
  -- Signed out: the anon role has no EXECUTE.
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  SET LOCAL ROLE anon;
  BEGIN
    PERFORM count(*) FROM public.get_chemical_sale_history(v_today - 3, v_today + 3);
    v_fails := v_fails || ' (C) a signed-out visitor read the report;';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  RESET ROLE;

  -- D: dates, and the function's shape and grants.
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM count(*) FROM public.get_chemical_sale_history(v_today, v_today - 1);
    v_fails := v_fails || ' (D) a start date after the end date was accepted;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'CHEMICAL_SALE_HISTORY_DATES_INVALID%' THEN v_fails := v_fails || ' (D) reversed dates got the wrong refusal: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    PERFORM count(*) FROM public.get_chemical_sale_history(NULL, v_today);
    v_fails := v_fails || ' (D) a missing start date was accepted;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'CHEMICAL_SALE_HISTORY_DATES_INVALID%' THEN v_fails := v_fails || ' (D) a missing date got the wrong refusal: ' || SQLERRM || ';'; END IF;
  END;
  RESET ROLE;
  IF NOT (SELECT p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp']
            FROM pg_proc p WHERE p.oid = to_regprocedure('public.get_chemical_sale_history(date,date,uuid,uuid,text,text,text)'))
     OR has_function_privilege('anon', to_regprocedure('public.get_chemical_sale_history(date,date,uuid,uuid,text,text,text)'), 'EXECUTE')
     OR NOT has_function_privilege('authenticated', to_regprocedure('public.get_chemical_sale_history(date,date,uuid,uuid,text,text,text)'), 'EXECUTE') THEN
    v_fails := v_fails || ' (D) the report is not SECURITY DEFINER with the pinned search_path, or its EXECUTE grants are wrong;';
  END IF;

  IF v_fails <> '' THEN
    RAISE EXCEPTION 'SMOKE_FAIL chemical sale history cost admin-only:%', v_fails;
  END IF;
  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK chemical sale history: admin sees cost and margin for both payers; the owning rep sees their payer only with every cost value blank; non-sales staff, hidden-Reports reps and anon are refused';
END
$smoke$;
