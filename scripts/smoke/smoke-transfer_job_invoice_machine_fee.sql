-- ============================================================================
-- SMOKE TEST (rolled back by design): transfer_job_to_invoice machine fee (G1)
-- + strict actor (G3) — migration 20260619140000.
-- ----------------------------------------------------------------------------
-- Run AFTER applying 20260619140000. Pre-apply it FAILS (live body has no fee).
-- Pre-apply validation (2026-06-19, incl. Codex P1/P2 fixes): the new body was
-- stacked in a single rolled-back transaction with this DO block -> SMOKE_PASS_ROLLBACK.
--
-- Proves:
--   G3   forged p_performed_by -> ACTOR_MISMATCH, writes nothing (Scenario A).
--   G1   a job with application_service_id gets ONE is_application_fee line
--        (price_source 'tier') + the service FK on the invoice (Scenario A).
--   Flat/unrated chemical line still bills (Scenario A).
--   Invoice costs use governed catalog costs (Scenario A).
--   Per-customer fee rate in a split job (grower override honored — Codex P1):
--        Scenario C — grower B @ a 2000 customer override, A @ 1300 default.
--   Multi-owner jobs now create one invoice per owner; each member has one 100%
--        invoice_share and the group remains penny-exact (Scenarios B/C).
--   Multi-owner billing rejects a below-cost job line without persisting invoices (D).
--   A multi-owner field cannot store a per-acre price override (D).
--   Reconciliation invoice.total_amount = SUM(items) = SUM(shares) in single,
--        same-rate-split and different-rate-split cases.
--
-- Ends in RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK'.
-- ============================================================================
DO $smoke$
DECLARE
  v_admin uuid; v_sfx text := substr(gen_random_uuid()::text,1,8);
  v_cust uuid; v_cust2 uuid; v_cust3 uuid; v_prodA uuid; v_prodB uuid;
  v_field uuid; v_field2 uuid; v_field3 uuid; v_field4 uuid; v_svc uuid;
  v_job uuid; v_job2 uuid; v_job3 uuid; v_job4 uuid;
  v_res jsonb; v_inv uuid; v_invR RECORD; v_n int; v_fee RECORD; v_share_sum bigint; v_items_sum bigint; v_a bigint; v_b bigint; v_status text; v_forged uuid := gen_random_uuid();
  v_constraint text;
  -- 20270224110000 forbids per-acre overrides; older replays (historical provers) still test the split-override refusal.
  v_no_per_acre boolean := EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'field_billing_defaults_no_per_acre_price' AND conrelid = 'public.field_billing_defaults'::regclass);
BEGIN
  -- v0.5.0 apply review 5: this smoke moves its jobs to in_progress with a plain write, which only an at-completion job
  -- may take (a batch job starts from field work), so this rolled-back run pins the batch switch off.
  UPDATE public.app_settings SET setting_value = 'false' WHERE setting_key = 'field_batch_stock_enabled';
  SELECT id INTO v_admin FROM profiles WHERE role='admin' AND is_active=true ORDER BY created_at LIMIT 1;
  IF v_admin IS NULL THEN RAISE EXCEPTION 'SMOKE_SETUP: no admin'; END IF;
  INSERT INTO customers (farm_name) VALUES ('[SMOKE] A '||v_sfx) RETURNING id INTO v_cust;
  INSERT INTO customers (farm_name) VALUES ('[SMOKE] B '||v_sfx) RETURNING id INTO v_cust2;
  INSERT INTO customers (farm_name) VALUES ('[SMOKE] C '||v_sfx) RETURNING id INTO v_cust3;
  -- Seed governed catalog costs to keep invoice cost assertions deterministic.
  INSERT INTO products (product_name, unit_size, product_form, inventory_unit)
    VALUES ('[SMOKE] MF Prod A '||v_sfx, 'GL', 'liquid', 'Gal') RETURNING id INTO v_prodA;
  INSERT INTO products (product_name, unit_size, product_form, inventory_unit)
    VALUES ('[SMOKE] MF Prod B '||v_sfx, 'GL', 'liquid', 'Gal') RETURNING id INTO v_prodB;
  -- Governed cost (a bare products insert has none, so billing refuses with COST_BASIS_REQUIRED).
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role','authenticated')::text, true);
  DECLARE v_pricing jsonb;
  BEGIN
    v_pricing := preview_product_cost_basis_changes('product_page', NULL,
      jsonb_build_array(jsonb_build_object(
        'product_id', v_prodB, 'row_version', (SELECT pricing_version FROM products WHERE id = v_prodB),
        'pricing_mode', 'price_driven', 'new_cost', '4.44',
        'tier1_price', '9.99', 'tier2_price', '9.99', 'tier3_price', '9.99',
        'change_reason', '[SMOKE] cost fixture', 'price_source', '[SMOKE]',
        'basis_type', 'manual_override', 'basis_source', 'product_page',
        'basis_reason', '[SMOKE] cost fixture', 'basis_selection', false)),
      v_admin, '[SMOKE] mfb-price-preview-'||v_sfx);
    PERFORM approve_pricing_change_set((v_pricing->>'change_set_id')::uuid, v_pricing->>'request_fingerprint',
      COALESCE((SELECT jsonb_agg(jsonb_build_object('product_id', w->>'product_id', 'warning_codes', w->'warning_codes',
                                                    'reason', '[SMOKE] acknowledged'))
                  FROM jsonb_array_elements(v_pricing->'warnings') AS w), '[]'::jsonb),
      NULL, v_admin, '[SMOKE] mfb-price-approve-'||v_sfx);
    PERFORM apply_product_cost_basis_change_set((v_pricing->>'change_set_id')::uuid,
      v_pricing->>'request_fingerprint', v_admin, '[SMOKE] mfb-price-apply-'||v_sfx);
  END;
  -- Governed cost (a bare products insert has none, so billing refuses with COST_BASIS_REQUIRED).
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role','authenticated')::text, true);
  DECLARE v_pricing jsonb;
  BEGIN
    v_pricing := preview_product_cost_basis_changes('product_page', NULL,
      jsonb_build_array(jsonb_build_object(
        'product_id', v_prodA, 'row_version', (SELECT pricing_version FROM products WHERE id = v_prodA),
        'pricing_mode', 'price_driven', 'new_cost', '10.00',
        'tier1_price', '25.00', 'tier2_price', '25.00', 'tier3_price', '25.00',
        'change_reason', '[SMOKE] cost fixture', 'price_source', '[SMOKE]',
        'basis_type', 'manual_override', 'basis_source', 'product_page',
        'basis_reason', '[SMOKE] cost fixture', 'basis_selection', false)),
      v_admin, '[SMOKE] mfa-price-preview-'||v_sfx);
    PERFORM approve_pricing_change_set((v_pricing->>'change_set_id')::uuid, v_pricing->>'request_fingerprint',
      COALESCE((SELECT jsonb_agg(jsonb_build_object('product_id', w->>'product_id', 'warning_codes', w->'warning_codes',
                                                    'reason', '[SMOKE] acknowledged'))
                  FROM jsonb_array_elements(v_pricing->'warnings') AS w), '[]'::jsonb),
      NULL, v_admin, '[SMOKE] mfa-price-approve-'||v_sfx);
    PERFORM apply_product_cost_basis_change_set((v_pricing->>'change_set_id')::uuid,
      v_pricing->>'request_fingerprint', v_admin, '[SMOKE] mfa-price-apply-'||v_sfx);
  END;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role','authenticated')::text, true);
  v_field := public.save_field(
    NULL,
    jsonb_build_object('customer_id', v_cust, 'field_name', '[SMOKE] F1 ' || v_sfx,
                       'crop_type', 'corn'),
    jsonb_build_array(
      jsonb_build_object('customer_id', v_cust, 'split_pct', 100, 'is_primary', true)
    ),
    v_admin, '[SMOKE] fee-field-a-' || v_sfx
  );
  v_field2 := public.save_field(
    NULL,
    jsonb_build_object('customer_id', v_cust, 'field_name', '[SMOKE] F2 ' || v_sfx,
                       'crop_type', 'corn'),
    jsonb_build_array(
      jsonb_build_object('customer_id', v_cust, 'split_pct', 60, 'is_primary', true),
      jsonb_build_object('customer_id', v_cust2, 'split_pct', 40, 'is_primary', false)
    ),
    v_admin, '[SMOKE] fee-field-b-' || v_sfx
  );
  v_field3 := public.save_field(
    NULL,
    jsonb_build_object('customer_id', v_cust, 'field_name', '[SMOKE] F3 ' || v_sfx,
                       'crop_type', 'corn'),
    jsonb_build_array(
      jsonb_build_object('customer_id', v_cust, 'split_pct', 60, 'is_primary', true),
      jsonb_build_object('customer_id', v_cust2, 'split_pct', 40, 'is_primary', false)
    ),
    v_admin, '[SMOKE] fee-field-c-' || v_sfx
  );
  v_field4 := public.save_field(
    NULL,
    jsonb_build_object('customer_id', v_cust, 'field_name', '[SMOKE] F4 ' || v_sfx,
                       'crop_type', 'corn'),
    jsonb_build_array(
      jsonb_build_object('customer_id', v_cust, 'split_pct', 60, 'is_primary', true),
      jsonb_build_object('customer_id', v_cust3, 'split_pct', 40, 'is_primary', false)
    ),
    v_admin, '[SMOKE] fee-field-d-' || v_sfx
  );
  INSERT INTO application_services (name, default_rate_per_acre_cents, cost_per_acre_cents, is_active, created_by) VALUES ('[SMOKE] Hagie '||v_sfx, 1300, 500, true, v_admin) RETURNING id INTO v_svc;

  -- A: single customer + flat line + fee + service FK + forged-actor reject
  -- With the 20270207 transfer helper, 1c job line costs prove the invoice uses catalog costs;
  -- older schemas (historical provers) copy the job-line cost, so there the lines carry the catalog cost.
  INSERT INTO jobs (job_number, customer_id, status, job_date, season, application_service_id, total_price_cents, total_cost_cents, created_by) VALUES ('[SMOKE] JOBA-'||v_sfx, v_cust, 'scheduled', CURRENT_DATE-3, 2026, v_svc, 26998, 12, v_admin) RETURNING id INTO v_job;
  INSERT INTO job_fields (job_id, field_id, acres_to_treat, sort_order) VALUES (v_job, v_field, 100, 1);
  INSERT INTO job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit, cost_per_unit_cents, price_per_unit_cents, sort_order) VALUES (v_job, v_prodA, 10, 'GL', 0.5, 'PT', CASE WHEN to_regprocedure('public._job_transfer_line_price_20270207(uuid,text,numeric,text,bigint)') IS NOT NULL THEN 1 ELSE 1000 END, 2500, 1);
  INSERT INTO job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit, cost_per_unit_cents, price_per_unit_cents, sort_order) VALUES (v_job, v_prodB, 2, 'GL', NULL, NULL, CASE WHEN to_regprocedure('public._job_transfer_line_price_20270207(uuid,text,numeric,text,bigint)') IS NOT NULL THEN 1 ELSE 444 END, 999, 2);
  UPDATE jobs SET status='in_progress' WHERE id=v_job; UPDATE jobs SET status='completed' WHERE id=v_job;
  BEGIN PERFORM transfer_job_to_invoice(v_job, v_forged, NULL); RAISE EXCEPTION 'SMOKE_FAIL: forged actor allowed';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF; IF SQLERRM NOT LIKE 'ACTOR_MISMATCH%' THEN RAISE EXCEPTION 'SMOKE_FAIL: expected ACTOR_MISMATCH got %', SQLERRM; END IF; END;
  v_res := transfer_job_to_invoice(v_job, v_admin, 'SMOKE-feeA-'||v_sfx); v_inv := (v_res->>'invoice_id')::uuid; SELECT * INTO v_invR FROM invoices WHERE id=v_inv;
  IF v_invR.application_service_id IS DISTINCT FROM v_svc THEN RAISE EXCEPTION 'SMOKE_FAIL: A service FK not set'; END IF;
  SELECT count(*) INTO v_n FROM invoice_items WHERE invoice_id=v_inv; IF v_n<>3 THEN RAISE EXCEPTION 'SMOKE_FAIL: A items % (exp 3)', v_n; END IF;
  PERFORM 1 FROM invoice_items WHERE invoice_id=v_inv AND product_id=v_prodB AND extended_cents=1998 AND is_application_fee=false; IF NOT FOUND THEN RAISE EXCEPTION 'SMOKE_FAIL: A flat line missing'; END IF;
  SELECT * INTO v_fee FROM invoice_items WHERE invoice_id=v_inv AND is_application_fee=true; IF v_fee.extended_cents<>130000 OR v_fee.price_source NOT IN ('quoted','tier','manual') THEN RAISE EXCEPTION 'SMOKE_FAIL: A fee %/%', v_fee.extended_cents, v_fee.price_source; END IF;
  IF v_invR.total_amount_cents IS DISTINCT FROM 156998 OR v_invR.total_cost_cents IS DISTINCT FROM 60888 THEN RAISE EXCEPTION 'SMOKE_FAIL: A totals %/%', v_invR.total_amount_cents, v_invR.total_cost_cents; END IF;
  SELECT COALESCE(SUM(amount_cents),0) INTO v_share_sum FROM invoice_shares WHERE invoice_id=v_inv; IF v_share_sum<>v_invR.total_amount_cents THEN RAISE EXCEPTION 'SMOKE_FAIL: A shares!=header'; END IF;
  SELECT COALESCE(SUM(extended_cents),0) INTO v_items_sum FROM invoice_items WHERE invoice_id=v_inv; IF v_items_sum<>v_invR.total_amount_cents THEN RAISE EXCEPTION 'SMOKE_FAIL: A items!=header'; END IF;

  -- B: split, same default rate (penny-exact)
  INSERT INTO jobs (job_number, customer_id, status, job_date, season, application_service_id, total_price_cents, total_cost_cents, created_by) VALUES ('[SMOKE] JOBB-'||v_sfx, v_cust, 'scheduled', CURRENT_DATE-3, 2026, v_svc, 10001, 0, v_admin) RETURNING id INTO v_job2;
  INSERT INTO job_fields (job_id, field_id, acres_to_treat, sort_order) VALUES (v_job2, v_field2, 33, 1);
  INSERT INTO job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit, cost_per_unit_cents, price_per_unit_cents, sort_order) VALUES (v_job2, v_prodA, 1, 'GL', NULL, NULL, 0, 10001, 1);
  UPDATE jobs SET status='in_progress' WHERE id=v_job2; UPDATE jobs SET status='completed' WHERE id=v_job2;
  v_res := transfer_job_to_invoice(v_job2, v_admin, 'SMOKE-feeB-'||v_sfx);
  IF COALESCE((v_res->>'split')::boolean, false) IS NOT TRUE OR (v_res->>'invoice_count')::int IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: B split result %', v_res;
  END IF;
  SELECT count(*) INTO v_n FROM invoices WHERE job_id=v_job2; IF v_n<>2 THEN RAISE EXCEPTION 'SMOKE_FAIL: B invoices %', v_n; END IF;
  SELECT count(*) INTO v_n FROM invoices WHERE job_id=v_job2 AND customer_id=v_cust; IF v_n<>1 THEN RAISE EXCEPTION 'SMOKE_FAIL: B customer A invoices %', v_n; END IF;
  SELECT count(*) INTO v_n FROM invoices WHERE job_id=v_job2 AND customer_id=v_cust2; IF v_n<>1 THEN RAISE EXCEPTION 'SMOKE_FAIL: B customer B invoices %', v_n; END IF;
  SELECT count(*) INTO v_n FROM invoice_shares s JOIN invoices i ON i.id=s.invoice_id WHERE i.job_id=v_job2; IF v_n<>2 THEN RAISE EXCEPTION 'SMOKE_FAIL: B shares %', v_n; END IF;
  IF EXISTS (
    SELECT 1
    FROM invoices i
    LEFT JOIN invoice_shares s ON s.invoice_id=i.id
    WHERE i.job_id=v_job2
    GROUP BY i.id, i.customer_id
    HAVING count(s.id)<>1
       OR bool_or(s.customer_id IS DISTINCT FROM i.customer_id OR s.split_percentage IS DISTINCT FROM 100)
  ) THEN RAISE EXCEPTION 'SMOKE_FAIL: B invoice/share owner mismatch'; END IF;
  SELECT COALESCE(SUM(total_amount_cents),0) INTO v_a FROM invoices WHERE job_id=v_job2;
  SELECT COALESCE(SUM(amount_cents),0) INTO v_share_sum FROM invoice_shares s JOIN invoices i ON i.id=s.invoice_id WHERE i.job_id=v_job2;
  SELECT COALESCE(SUM(extended_cents),0) INTO v_items_sum FROM invoice_items ii JOIN invoices i ON i.id=ii.invoice_id WHERE i.job_id=v_job2;
  IF v_a<>52901 OR v_share_sum<>v_a OR v_items_sum<>v_a THEN RAISE EXCEPTION 'SMOKE_FAIL: B headers % shares % items %', v_a, v_share_sum, v_items_sum; END IF;
  -- Per owner at the same 1300 rate: fee 19.8ac=25740 / 13.2ac=17160; the 10001 chemical splits
  -- 6000.6/4000.4, and the largest remainder takes the penny -> A=6001+25740, B=4000+17160.
  SELECT s.amount_cents INTO v_a FROM invoice_shares s JOIN invoices i ON i.id=s.invoice_id WHERE i.job_id=v_job2 AND s.customer_id=v_cust;
  SELECT s.amount_cents INTO v_b FROM invoice_shares s JOIN invoices i ON i.id=s.invoice_id WHERE i.job_id=v_job2 AND s.customer_id=v_cust2;
  IF v_a IS DISTINCT FROM 31741 OR v_b IS DISTINCT FROM 21160 THEN RAISE EXCEPTION 'SMOKE_FAIL: B shares A=% B=%', v_a, v_b; END IF;

  -- C: split, grower B on a customer override rate 2000 (per-customer rate)
  INSERT INTO customer_application_rates (customer_id, application_service_id, rate_per_acre_cents, season, created_by) VALUES (v_cust2, v_svc, 2000, 2026, v_admin);
  INSERT INTO jobs (job_number, customer_id, status, job_date, season, application_service_id, total_price_cents, total_cost_cents, created_by) VALUES ('[SMOKE] JOBC-'||v_sfx, v_cust, 'scheduled', CURRENT_DATE-3, 2026, v_svc, 0, 0, v_admin) RETURNING id INTO v_job3;
  INSERT INTO job_fields (job_id, field_id, acres_to_treat, sort_order) VALUES (v_job3, v_field3, 50, 1);
  INSERT INTO job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit, cost_per_unit_cents, price_per_unit_cents, sort_order) VALUES (v_job3, v_prodA, 1, 'GL', NULL, NULL, 1000, 2500, 1);
  UPDATE jobs SET status='in_progress' WHERE id=v_job3; UPDATE jobs SET status='completed' WHERE id=v_job3;
  v_res := transfer_job_to_invoice(v_job3, v_admin, 'SMOKE-feeC-'||v_sfx);
  IF COALESCE((v_res->>'split')::boolean, false) IS NOT TRUE OR (v_res->>'invoice_count')::int IS DISTINCT FROM 2 THEN RAISE EXCEPTION 'SMOKE_FAIL: C split result %', v_res; END IF;
  SELECT count(*) INTO v_n FROM invoices WHERE job_id=v_job3; IF v_n<>2 THEN RAISE EXCEPTION 'SMOKE_FAIL: C invoices %', v_n; END IF;
  SELECT count(*) INTO v_n FROM invoices WHERE job_id=v_job3 AND customer_id=v_cust; IF v_n<>1 THEN RAISE EXCEPTION 'SMOKE_FAIL: C customer A invoices %', v_n; END IF;
  SELECT count(*) INTO v_n FROM invoices WHERE job_id=v_job3 AND customer_id=v_cust2; IF v_n<>1 THEN RAISE EXCEPTION 'SMOKE_FAIL: C customer B invoices %', v_n; END IF;
  IF EXISTS (
    SELECT 1
    FROM invoices i
    LEFT JOIN invoice_shares s ON s.invoice_id=i.id
    WHERE i.job_id=v_job3
    GROUP BY i.id, i.customer_id
    HAVING count(s.id)<>1
       OR bool_or(s.customer_id IS DISTINCT FROM i.customer_id OR s.split_percentage IS DISTINCT FROM 100)
  ) THEN RAISE EXCEPTION 'SMOKE_FAIL: C invoice/share owner mismatch'; END IF;
  SELECT COALESCE(SUM(ii.extended_cents),0) INTO v_n FROM invoice_items ii JOIN invoices i ON i.id=ii.invoice_id WHERE i.job_id=v_job3 AND ii.is_application_fee=true; IF v_n<>79000 THEN RAISE EXCEPTION 'SMOKE_FAIL: C fee % (exp 79000)', v_n; END IF;
  SELECT s.amount_cents INTO v_a FROM invoice_shares s JOIN invoices i ON i.id=s.invoice_id WHERE i.job_id=v_job3 AND s.customer_id=v_cust;
  SELECT s.amount_cents INTO v_b FROM invoice_shares s JOIN invoices i ON i.id=s.invoice_id WHERE i.job_id=v_job3 AND s.customer_id=v_cust2;
  IF v_a IS DISTINCT FROM 40500 OR v_b IS DISTINCT FROM 41000 THEN RAISE EXCEPTION 'SMOKE_FAIL: C shares A=% B=%', v_a, v_b; END IF;
  SELECT COALESCE(SUM(total_amount_cents),0) INTO v_a FROM invoices WHERE job_id=v_job3;
  SELECT COALESCE(SUM(amount_cents),0) INTO v_share_sum FROM invoice_shares s JOIN invoices i ON i.id=s.invoice_id WHERE i.job_id=v_job3;
  SELECT COALESCE(SUM(extended_cents),0) INTO v_items_sum FROM invoice_items ii JOIN invoices i ON i.id=ii.invoice_id WHERE i.job_id=v_job3;
  IF v_a<>81500 OR v_share_sum<>v_a OR v_items_sum<>v_a THEN RAISE EXCEPTION 'SMOKE_FAIL: C headers % shares % items %', v_a, v_share_sum, v_items_sum; END IF;

  -- D: a per-acre override is rejected on an existing multi-owner split.
  IF v_no_per_acre THEN
  BEGIN
    UPDATE public.field_billing_defaults
       SET price_override_cents = 5000
     WHERE field_id = v_field4 AND customer_id = v_cust;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'SMOKE_FAIL: D payer row missing for per-acre override check';
    END IF;
    RAISE EXCEPTION 'SMOKE_FAIL: D accepted a per-acre price override';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint IS DISTINCT FROM 'field_billing_defaults_no_per_acre_price' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: D override rejected by unexpected constraint %', v_constraint;
    END IF;
  END;

  -- A multi-owner job priced below the governed cost must leave no persisted invoice.
  INSERT INTO jobs (job_number, customer_id, status, job_date, season, application_service_id, total_price_cents, total_cost_cents, created_by) VALUES ('[SMOKE] JOBD-'||v_sfx, v_cust, 'scheduled', CURRENT_DATE-3, 2026, v_svc, 1, 1000, v_admin) RETURNING id INTO v_job4;
  INSERT INTO job_fields (job_id, field_id, acres_to_treat, sort_order) VALUES (v_job4, v_field4, 50, 1);
  INSERT INTO job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit, cost_per_unit_cents, price_per_unit_cents, sort_order) VALUES (v_job4, v_prodA, 1, 'GL', NULL, NULL, 1000, 1, 1);
  ELSE
  -- Older schema: a multi-owner price override is unsupported and must leave no persisted invoice.
  UPDATE public.field_billing_defaults SET price_override_cents = 5000 WHERE field_id = v_field4 AND customer_id = v_cust;
  IF NOT FOUND THEN RAISE EXCEPTION 'SMOKE_FAIL: D payer row missing for split override check'; END IF;
  INSERT INTO jobs (job_number, customer_id, status, job_date, season, application_service_id, total_price_cents, total_cost_cents, created_by) VALUES ('[SMOKE] JOBD-'||v_sfx, v_cust, 'scheduled', CURRENT_DATE-3, 2026, v_svc, 0, 0, v_admin) RETURNING id INTO v_job4;
  INSERT INTO job_fields (job_id, field_id, acres_to_treat, sort_order) VALUES (v_job4, v_field4, 50, 1);
  INSERT INTO job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit, cost_per_unit_cents, price_per_unit_cents, sort_order) VALUES (v_job4, v_prodA, 1, 'GL', NULL, NULL, 0, 0, 1);
  END IF;
  UPDATE jobs SET status='in_progress' WHERE id=v_job4; UPDATE jobs SET status='completed' WHERE id=v_job4;
  BEGIN
    PERFORM transfer_job_to_invoice(v_job4, v_admin, 'SMOKE-feeD-'||v_sfx);
    RAISE EXCEPTION 'SMOKE_FAIL: D accepted a refused job';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF v_no_per_acre AND SQLERRM NOT LIKE 'JOB_LINE_BELOW_COST:%' THEN RAISE EXCEPTION 'SMOKE_FAIL: D expected JOB_LINE_BELOW_COST got %', SQLERRM; END IF;
    IF NOT v_no_per_acre AND SQLERRM NOT LIKE 'SPLIT_OVERRIDE_UNSUPPORTED:%' THEN RAISE EXCEPTION 'SMOKE_FAIL: D expected SPLIT_OVERRIDE_UNSUPPORTED got %', SQLERRM; END IF;
  END;
  SELECT count(*) INTO v_n FROM invoices WHERE job_id=v_job4; IF v_n<>0 THEN RAISE EXCEPTION 'SMOKE_FAIL: D wrote % invoices', v_n; END IF;
  SELECT status INTO v_status FROM jobs WHERE id=v_job4; IF v_status IS DISTINCT FROM 'completed' THEN RAISE EXCEPTION 'SMOKE_FAIL: D job status %', v_status; END IF;

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK';
END $smoke$;
