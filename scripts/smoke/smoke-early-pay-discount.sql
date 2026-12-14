-- ============================================================================
-- ROLLED-BACK smoke: the early-pay discount comes off when paid in full by the date (M5)
-- ----------------------------------------------------------------------------
-- Migration 20270420190000_early_pay_discount_at_payment (billing plan M5; Mason 2026-11-04 and the 4 Nov plan:
-- "taken only when the invoice is paid in full by the discount date"; Taha 2026-12-01: the payment date counts).
-- Two posted $1,237.00 chemical-sale invoices; an admin offers 2% ($24.74) on each, payable by today + 5.
--   A  B23: a $1,212.26 check dated today pays the first in full with the discount: paid, $0.00 owed, one
--      early-pay write-off row of $24.74
--   B  a $500.00 part payment on the second: $737.00 owed, no discount
--   C  the first check is voided: the discount is given back, $1,237.00 owed, the row reversed
--   D  a sales rep cannot set an offer (EARLY_PAY_ADMIN_ONLY)
--
-- HOW TO RUN: execute this whole file as ONE statement (Supabase MCP execute_sql).
-- It ALWAYS ends with RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK ...', so every fixture, payment and ledger row is rolled
-- back. Any other error text is a failure.
-- ============================================================================

DO $smoke$
DECLARE
  v_admin uuid;
  v_rep uuid;
  v_cust uuid;
  v_inv1 uuid;
  v_inv2 uuid;
  v_suffix text := substr(md5(random()::text), 1, 8);
  v_today date := (now() AT TIME ZONE 'America/Chicago')::date;
  v_set uuid;
  v_state text;
  v_fails text := '';
BEGIN
  SELECT id INTO v_admin FROM profiles WHERE role = 'admin' AND is_active = true ORDER BY created_at LIMIT 1;
  SELECT id INTO v_rep FROM profiles WHERE role = 'sales_rep' AND is_active = true ORDER BY created_at LIMIT 1;
  IF v_admin IS NULL OR v_rep IS NULL THEN
    RAISE EXCEPTION 'SMOKE_SETUP: needs an active admin and an active sales rep';
  END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);

  INSERT INTO customers (farm_name) VALUES ('[SMOKE] M5 Early Pay Farm ' || v_suffix) RETURNING id INTO v_cust;
  -- Fixture shortcut: posted invoices with no sale behind them (the rule reads only the invoice and its payments).
  INSERT INTO invoices (customer_id, invoice_number, invoice_type, status, total_amount_cents, created_by, invoice_date, due_date)
    VALUES (v_cust, '[SMOKE] M5-1 ' || v_suffix, 'chemical_sale', 'draft', 123700, v_admin, v_today - 5, v_today + 25) RETURNING id INTO v_inv1;
  INSERT INTO invoices (customer_id, invoice_number, invoice_type, status, total_amount_cents, created_by, invoice_date, due_date)
    VALUES (v_cust, '[SMOKE] M5-2 ' || v_suffix, 'chemical_sale', 'draft', 123700, v_admin, v_today - 5, v_today + 25) RETURNING id INTO v_inv2;
  UPDATE invoices SET status = 'posted', posted_by = v_admin, posted_at = now() WHERE id IN (v_inv1, v_inv2);

  SET LOCAL ROLE authenticated;
  PERFORM set_invoice_early_pay_discount(v_inv1, 2, v_today + 5, 'smoke-m5-set1-' || v_suffix);
  PERFORM set_invoice_early_pay_discount(v_inv2, 2, v_today + 5, 'smoke-m5-set2-' || v_suffix);
  v_set := (allocate_payment(v_cust, 121226, 'check', 'SM5-1', 'SM5-1', v_today, 'smoke',
    jsonb_build_array(jsonb_build_object('invoice_id', v_inv1, 'amount_cents', 121226)), v_admin, 'smoke-m5-pay1-' || v_suffix)
    ->> 'allocation_set_id')::uuid;
  PERFORM allocate_payment(v_cust, 50000, 'check', 'SM5-2', 'SM5-2', v_today, 'smoke',
    jsonb_build_array(jsonb_build_object('invoice_id', v_inv2, 'amount_cents', 50000)), v_admin, 'smoke-m5-pay2-' || v_suffix);
  RESET ROLE;
  -- The discount trigger runs at commit; this rolled-back smoke fires it here, as each RPC's commit would.
  SET CONSTRAINTS ALL IMMEDIATE;
  SET CONSTRAINTS ALL DEFERRED;

  -- A
  SELECT status || '|' || balance_cents || '|' || write_off_cents INTO v_state FROM invoices WHERE id = v_inv1;
  IF v_state IS DISTINCT FROM 'paid|0|2474'
     OR (SELECT count(*) FROM write_offs WHERE invoice_id = v_inv1 AND kind = 'early_pay_discount' AND reversed_at IS NULL) <> 1 THEN
    v_fails := v_fails || format(' A: %s (want paid|0|2474 and one early-pay row);', v_state);
  END IF;
  -- B
  SELECT status || '|' || balance_cents || '|' || write_off_cents INTO v_state FROM invoices WHERE id = v_inv2;
  IF v_state IS DISTINCT FROM 'posted|73700|0' THEN
    v_fails := v_fails || format(' B: %s (want posted|73700|0);', v_state);
  END IF;
  -- C
  SET LOCAL ROLE authenticated;
  PERFORM void_payment(v_set, 'smoke', v_admin, 'smoke-m5-void-' || v_suffix);
  RESET ROLE;
  SET CONSTRAINTS ALL IMMEDIATE;
  SET CONSTRAINTS ALL DEFERRED;
  SELECT status || '|' || balance_cents || '|' || write_off_cents INTO v_state FROM invoices WHERE id = v_inv1;
  IF v_state IS DISTINCT FROM 'posted|123700|0'
     OR (SELECT count(*) FROM write_offs WHERE invoice_id = v_inv1 AND kind = 'early_pay_discount' AND reversed_at IS NOT NULL) <> 1 THEN
    v_fails := v_fails || format(' C: %s (want posted|123700|0, the row reversed);', v_state);
  END IF;
  -- D
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM set_invoice_early_pay_discount(v_inv2, 3, v_today + 5, 'smoke-m5-rep-' || v_suffix);
    RESET ROLE;
    v_fails := v_fails || ' D: a rep set an offer;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'EARLY_PAY_ADMIN_ONLY%' THEN
      v_fails := v_fails || ' D: ' || SQLERRM || ';';
    END IF;
  END;

  IF v_fails <> '' THEN
    RAISE EXCEPTION 'SMOKE_FAIL:%', v_fails;
  END IF;
  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK M5 early-pay discount: A taken at $1,212.26 by the date, B none on a part payment, C given back on a void, D rep refused';
END;
$smoke$;
