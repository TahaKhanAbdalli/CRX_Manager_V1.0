-- ============================================================================
-- ROLLED-BACK smoke: M14 opening balances - record_opening_balance + get_customer_opening_balances
-- ----------------------------------------------------------------------------
-- Migrations 20270420180000_m14_opening_balances [writer and reader] and 20270424020000_m14_rep_scope_followup
-- (the writer's final body: an owed opening balance carries the customer's rep on record, only while that rep is
-- named in the customer's commission split]. Run it right after BOTH are applied live; before that the functions
-- do not exist and this raises 42883 (a failure, as it should].
--
-- Money is exact whole cents: $800.00 = 80000, $150.00 = 15000, $35.00 = 3500, $500.00 = 50000.
--
--   P1  no auth [claims '']              writer and reader -> AUTH_REQUIRED
--   P2  anon claims, no sub              both -> AUTH_REQUIRED, nothing written; role anon cannot execute either [42501]
--   P3  wrong role                       an active driver/applicator: writer and reader -> INSUFFICIENT_ROLE; an active
--                                        sales rep [and Office when one exists] -> writer INSUFFICIENT_ROLE
--   P4  forged actor                     N/A: neither function takes an actor argument [auth.uid [] only]
--   A   owed $800.00 (admin]             posted opening_balance invoice, one "other" charge line at cost 0, total and
--                                        balance 80000, due date as typed, customer's rep on the invoice, label with the
--                                        trimmed note, one audit row [+80000]; the customer's prepay is untouched
--   B   reader                           one row for it: kind owed, 80000, as-of, invoice id, active, admin sees the name
--   C   replay                           same key + same values: the identical answer, still ONE invoice; same key with
--                                        another amount -> IDEMPOTENCY_INTENT_MISMATCH
--   D   duplicate guard                  same kind/amount/as-of under a new key -> OPENING_BALANCE_DUPLICATE; confirmed
--                                        (p_allow_duplicate] -> a second invoice
--   E   money leg and reversal           a $500.00 payment on the first: $300.00 left; void_payment: $800.00 again; void
--                                        the second invoice: reader shows it not active; its old key now ->
--                                        OPENING_BALANCE_REPLAY_VOIDED [never reported as recorded]
--   F   credit $150.00                   one prepay credit [source/method 'opening_balance', label, 15000/15000], the
--                                        customer's prepay_balance_cents 15000, no invoice, audit row -15000; replay does
--                                        NOT add the credit twice; reader row kind credit
--   G   rep scope [Taha 10 Dec option A] a rep on record who is NOT on the split gets no rep on the invoice; the split
--                                        rep sees their own customer's invoice and does not see the other's [invoices_select]
--   H   reader scope                     the split rep reads an own customer's list without names; another customer's,
--                                        and one where they are rep on record but off the split -> CUSTOMER_SCOPE_DENIED
--   I   refusals [nothing written]       zero/negative/huge amount, unknown kind, future or pre-2000 as-of, a credit not in
--                                        the current month, a credit with a due date, unknown or missing customer, missing
--                                        or blank key; a closed month when one exists
--   J   guards                           a direct insert of the type, a line edit, a total change, a type change, a credit
--                                        edit and a credit delete are all refused
--
-- NOT POSSIBLE SYNTHETICALLY [honest gaps]: PAGE_ACCESS_DENIED [needs a profile with Customers hidden; this smoke does not
-- edit real profiles]; the closed-month refusal runs only when production already has a closed accounting period; Office
-- probes run only when an active Office profile exists [none did when this was written]; Month-End / P&L / aging
-- exclusion of the type [other functions, covered by prove-opening-balances-real-schema.mjs].
--
-- HOW TO RUN: execute this whole file as ONE statement [Supabase MCP execute_sql], as the table owner.
-- Only [SMOKE] synthetic customers are touched. It ALWAYS ends with RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK ...', so every
-- customer, invoice, payment, credit and audit row is rolled back. Any other error text is a failure.
-- Residue after rollback: none, except that a sequence-backed invoice number may skip a value [sequences never roll back].
-- ============================================================================

DO $smoke$
DECLARE
  v_admin uuid;
  v_admin_name text;
  v_rep uuid;
  v_wrong uuid;
  v_office uuid;
  v_suffix text := substr(md5(random()::text), 1, 8);
  v_today date := (now() AT TIME ZONE 'America/Chicago')::date;
  v_c_own uuid;
  v_c_credit uuid;
  v_c_off uuid;
  v_r jsonb;
  v_r2 jsonb;
  v_inv uuid;
  v_inv2 uuid;
  v_inv_off uuid;
  v_cred uuid;
  v_set uuid;
  v_n int;
  v_s text;
  v_bal bigint;
  v_closed_end date;
  v_found boolean;
  v_skipped text := '';
  v_fails text := '';
  rec record;
BEGIN
  -- --------------------------------------------------------------------
  -- 0. Real actors: profiles.id FKs auth.users, so none can be invented
  -- --------------------------------------------------------------------
  SELECT id, full_name INTO v_admin, v_admin_name FROM profiles WHERE role = 'admin' AND is_active = true ORDER BY created_at LIMIT 1;
  SELECT id INTO v_rep FROM profiles
   WHERE role = 'sales_rep' AND is_active = true AND NOT ('customers' = ANY (denied_pages)) ORDER BY created_at LIMIT 1;
  SELECT id INTO v_wrong FROM profiles WHERE is_active = true AND role IN ('driver', 'applicator')
   ORDER BY (role <> 'driver'), created_at LIMIT 1;
  SELECT id INTO v_office FROM profiles WHERE role = 'office' AND is_active = true AND NOT ('customers' = ANY (denied_pages)) ORDER BY created_at LIMIT 1;
  IF v_admin IS NULL OR v_rep IS NULL OR v_wrong IS NULL THEN
    RAISE EXCEPTION 'SMOKE_SETUP: needs an active admin, an active sales rep (Customers page allowed) and an active driver or applicator (admin %, rep %, wrong-role %)', v_admin, v_rep, v_wrong;
  END IF;
  IF EXISTS (SELECT 1 FROM accounting_periods WHERE status = 'closed' AND v_today BETWEEN period_start AND period_end) THEN
    RAISE EXCEPTION 'SMOKE_SETUP: today (%) falls in a closed accounting period; opening balances dated today cannot be recorded', v_today;
  END IF;

  -- --------------------------------------------------------------------
  -- 1. Fixtures [as owner, claims = admin so the customer guards see an admin]
  -- --------------------------------------------------------------------
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);

  -- Own customer: the rep is rep on record AND named in the commission split.
  INSERT INTO customers (farm_name, assigned_sales_rep, default_commission_split)
  VALUES ('[SMOKE] OB Own Farm ' || v_suffix, v_rep,
          jsonb_build_object('splits', jsonb_build_array(jsonb_build_object('recipient_user_id', v_rep, 'percentage', 100))))
  RETURNING id INTO v_c_own;
  -- Credit customer: nobody's.
  INSERT INTO customers (farm_name) VALUES ('[SMOKE] OB Credit Farm ' || v_suffix) RETURNING id INTO v_c_credit;
  -- Off-split customer: the rep is rep on record but is NOT on the split [no split at all].
  INSERT INTO customers (farm_name, assigned_sales_rep) VALUES ('[SMOKE] OB Off-split Farm ' || v_suffix, v_rep) RETURNING id INTO v_c_off;

  -- --------------------------------------------------------------------
  -- P1 no auth
  -- --------------------------------------------------------------------
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  BEGIN
    PERFORM public.record_opening_balance(v_c_own, 'owed', 100, v_today, NULL, NULL, 'smoke-ob-p1w-' || v_suffix);
    v_fails := v_fails || ' P1: writer ran with no auth;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'AUTH_REQUIRED%' THEN v_fails := v_fails || ' P1 writer: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    PERFORM 1 FROM public.get_customer_opening_balances(v_c_own);
    v_fails := v_fails || ' P1: reader ran with no auth;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'AUTH_REQUIRED%' THEN v_fails := v_fails || ' P1 reader: ' || SQLERRM || ';'; END IF;
  END;

  -- P2 anon key [role claim only, no sub]
  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  BEGIN
    PERFORM public.record_opening_balance(v_c_own, 'owed', 100, v_today, NULL, NULL, 'smoke-ob-p2w-' || v_suffix);
    v_fails := v_fails || ' P2: writer ran for anon claims;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'AUTH_REQUIRED%' THEN v_fails := v_fails || ' P2 writer: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    PERFORM 1 FROM public.get_customer_opening_balances(v_c_own);
    v_fails := v_fails || ' P2: reader ran for anon claims;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'AUTH_REQUIRED%' THEN v_fails := v_fails || ' P2 reader: ' || SQLERRM || ';'; END IF;
  END;
  -- The anon database role has no EXECUTE on either [REVOKE ... FROM PUBLIC, anon].
  BEGIN
    SET LOCAL ROLE anon;
    PERFORM public.record_opening_balance(v_c_own, 'owed', 100, v_today, NULL, NULL, 'smoke-ob-p2g-' || v_suffix);
    RESET ROLE;
    v_fails := v_fails || ' P2: role anon executed the writer;';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
            WHEN OTHERS THEN v_fails := v_fails || ' P2 anon writer grant: ' || SQLERRM || ';';
  END;
  BEGIN
    SET LOCAL ROLE anon;
    PERFORM 1 FROM public.get_customer_opening_balances(v_c_own);
    RESET ROLE;
    v_fails := v_fails || ' P2: role anon executed the reader;';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
            WHEN OTHERS THEN v_fails := v_fails || ' P2 anon reader grant: ' || SQLERRM || ';';
  END;
  SELECT count(*) INTO v_n FROM financial_audit_log
   WHERE operation_type = 'opening_balance_recorded' AND entity_id IN (v_c_own, v_c_credit, v_c_off);
  IF v_n <> 0 THEN v_fails := v_fails || format(' P1/P2: %s audit rows written by refused calls;', v_n); END IF;

  -- P3 wrong role: driver/applicator, sales rep, Office [when present]
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_wrong, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_wrong::text, true);
  BEGIN
    PERFORM public.record_opening_balance(v_c_own, 'owed', 100, v_today, NULL, NULL, 'smoke-ob-p3w-' || v_suffix);
    v_fails := v_fails || ' P3: driver/applicator recorded an opening balance;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'INSUFFICIENT_ROLE%' THEN v_fails := v_fails || ' P3 writer: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    PERFORM 1 FROM public.get_customer_opening_balances(v_c_own);
    v_fails := v_fails || ' P3: driver/applicator read the list;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'INSUFFICIENT_ROLE%' THEN v_fails := v_fails || ' P3 reader: ' || SQLERRM || ';'; END IF;
  END;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  BEGIN
    PERFORM public.record_opening_balance(v_c_own, 'owed', 100, v_today, NULL, NULL, 'smoke-ob-p3r-' || v_suffix);
    v_fails := v_fails || ' P3: a sales rep recorded an opening balance;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'INSUFFICIENT_ROLE%' THEN v_fails := v_fails || ' P3 rep writer: ' || SQLERRM || ';'; END IF;
  END;
  IF v_office IS NOT NULL THEN
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_office, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_office::text, true);
    BEGIN
      PERFORM public.record_opening_balance(v_c_own, 'owed', 100, v_today, NULL, NULL, 'smoke-ob-p3o-' || v_suffix);
      v_fails := v_fails || ' P3: Office recorded an opening balance;';
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM NOT LIKE 'INSUFFICIENT_ROLE%' THEN v_fails := v_fails || ' P3 office writer: ' || SQLERRM || ';'; END IF;
    END;
  ELSE
    v_skipped := v_skipped || ' office-probes(no active Office profile);';
  END IF;

  -- --------------------------------------------------------------------
  -- A  owed $800.00 as the admin [positive control for the probes]
  -- --------------------------------------------------------------------
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  SET LOCAL ROLE authenticated;
  v_r := public.record_opening_balance(v_c_own, 'owed', 80000, v_today, v_today + 30, '  smoke note  ', 'smoke-ob-a-' || v_suffix);
  RESET ROLE;
  v_inv := (v_r ->> 'invoice_id')::uuid;
  IF v_inv IS NULL OR v_r ->> 'kind' IS DISTINCT FROM 'owed' OR (v_r ->> 'amount_cents')::bigint IS DISTINCT FROM 80000
     OR v_r ->> 'prepay_credit_id' IS NOT NULL OR (v_r ->> 'prepay_balance_cents')::bigint IS DISTINCT FROM 0 THEN
    v_fails := v_fails || format(' A: answer %s;', v_r);
  END IF;
  SELECT concat_ws('|', invoice_type, status, total_amount_cents, balance_cents, invoice_date, due_date,
                   COALESCE(salesman_id::text, 'none'), header_notes, (invoice_number IS NOT NULL AND invoice_number = v_r ->> 'invoice_number')::text)
    INTO v_s FROM invoices WHERE id = v_inv;
  IF v_s IS DISTINCT FROM format('opening_balance|posted|80000|80000|%s|%s|%s|Opening balance from Chem Man (as of %s) %s smoke note|true',
                                 v_today, v_today + 30, v_rep, to_char(v_today, 'MM/DD/YYYY'), chr(183)) THEN
    v_fails := v_fails || format(' A: invoice row %s;', v_s);
  END IF;
  SELECT concat_ws('|', count(*), COALESCE(sum(extended_cents), 0), COALESCE(sum(cost_cents), 0), min(charge_type), min(description))
    INTO v_s FROM invoice_items WHERE invoice_id = v_inv;
  IF v_s IS DISTINCT FROM '1|80000|0|other|Opening balance' THEN v_fails := v_fails || format(' A: lines %s (want 1|80000|0|other|Opening balance);', v_s); END IF;
  SELECT count(*) || '|' || COALESCE(max(total_impact_cents), 0) INTO v_s FROM financial_audit_log
   WHERE operation_type = 'opening_balance_recorded' AND entity_type = 'customer' AND entity_id = v_c_own
     AND new_values ->> 'kind' = 'owed' AND (new_values ->> 'amount_cents')::bigint = 80000 AND new_values ->> 'invoice_id' = v_inv::text;
  IF v_s IS DISTINCT FROM '1|80000' THEN v_fails := v_fails || format(' A: audit rows %s (want 1|80000);', v_s); END IF;
  SELECT prepay_balance_cents INTO v_bal FROM customers WHERE id = v_c_own;
  IF v_bal <> 0 THEN v_fails := v_fails || format(' A: an owed balance moved prepay to %s;', v_bal); END IF;

  -- B  reader as the admin: the row, with the entering admin's name
  SET LOCAL ROLE authenticated;
  SELECT * INTO rec FROM public.get_customer_opening_balances(v_c_own) g WHERE g.invoice_id = v_inv;
  v_found := FOUND;
  RESET ROLE;
  IF NOT v_found OR rec.kind IS DISTINCT FROM 'owed' OR rec.amount_cents IS DISTINCT FROM 80000 OR rec.as_of IS DISTINCT FROM v_today
     OR rec.active IS NOT TRUE OR rec.prepay_credit_id IS NOT NULL OR rec.entered_by_name IS DISTINCT FROM v_admin_name
     OR rec.invoice_number IS DISTINCT FROM (v_r ->> 'invoice_number') THEN
    v_fails := v_fails || format(' B: reader row %s;', to_jsonb(rec));
  END IF;

  -- C  replay: identical answer, still one invoice; same key with another amount is refused
  SET LOCAL ROLE authenticated;
  v_r2 := public.record_opening_balance(v_c_own, 'owed', 80000, v_today, v_today + 30, '  smoke note  ', 'smoke-ob-a-' || v_suffix);
  RESET ROLE;
  SELECT count(*) INTO v_n FROM invoices WHERE customer_id = v_c_own AND invoice_type = 'opening_balance';
  IF v_r2 IS DISTINCT FROM v_r OR v_n <> 1 THEN v_fails := v_fails || format(' C: replay answered %s with %s invoices (want the first answer, 1);', v_r2, v_n); END IF;
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM public.record_opening_balance(v_c_own, 'owed', 80001, v_today, v_today + 30, '  smoke note  ', 'smoke-ob-a-' || v_suffix);
    RESET ROLE;
    v_fails := v_fails || ' C: the same key with another amount was accepted;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'IDEMPOTENCY_INTENT_MISMATCH%' THEN v_fails := v_fails || ' C mismatch: ' || SQLERRM || ';'; END IF;
  END;

  -- D  duplicate guard, then the confirmed second entry
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM public.record_opening_balance(v_c_own, 'owed', 80000, v_today, NULL, NULL, 'smoke-ob-d1-' || v_suffix);
    RESET ROLE;
    v_fails := v_fails || ' D: the same balance was recorded again without confirming;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'OPENING_BALANCE_DUPLICATE%' THEN v_fails := v_fails || ' D duplicate: ' || SQLERRM || ';'; END IF;
  END;
  SET LOCAL ROLE authenticated;
  v_r2 := public.record_opening_balance(v_c_own, 'owed', 80000, v_today, NULL, NULL, 'smoke-ob-d2-' || v_suffix, true);
  RESET ROLE;
  v_inv2 := (v_r2 ->> 'invoice_id')::uuid;
  SELECT count(*) INTO v_n FROM invoices WHERE customer_id = v_c_own AND invoice_type = 'opening_balance' AND status = 'posted';
  IF v_inv2 IS NULL OR v_inv2 = v_inv OR v_n <> 2 THEN v_fails := v_fails || format(' D: confirmed second entry gave %s posted invoices (want 2);', v_n); END IF;

  -- E  a $500.00 payment on the first, taken back; then the second one voided
  SET LOCAL ROLE authenticated;
  v_set := (public.allocate_payment(v_c_own, 50000, 'check', 'SOB-' || v_suffix, 'SOB-' || v_suffix, v_today, 'smoke',
              jsonb_build_array(jsonb_build_object('invoice_id', v_inv, 'amount_cents', 50000)), v_admin,
              'smoke-ob-pay-' || v_suffix) ->> 'allocation_set_id')::uuid;
  RESET ROLE;
  SELECT balance_cents INTO v_bal FROM invoices WHERE id = v_inv;
  IF v_bal IS DISTINCT FROM 30000 THEN v_fails := v_fails || format(' E: after a $500.00 payment the balance is %s (want 30000);', v_bal); END IF;
  SET LOCAL ROLE authenticated;
  PERFORM public.void_payment(v_set, 'smoke', v_admin, 'smoke-ob-voidpay-' || v_suffix);
  RESET ROLE;
  SELECT balance_cents INTO v_bal FROM invoices WHERE id = v_inv;
  IF v_bal IS DISTINCT FROM 80000 THEN v_fails := v_fails || format(' E: after voiding the payment the balance is %s (want 80000);', v_bal); END IF;
  SET LOCAL ROLE authenticated;
  PERFORM public.void_invoice(v_inv2, 'smoke entered twice', 'smoke-ob-voidinv-' || v_suffix);
  SELECT * INTO rec FROM public.get_customer_opening_balances(v_c_own) g WHERE g.invoice_id = v_inv2;
  v_found := FOUND;
  RESET ROLE;
  SELECT status INTO v_s FROM invoices WHERE id = v_inv2;
  IF v_s IS DISTINCT FROM 'voided' OR NOT v_found OR rec.active IS NOT FALSE THEN
    v_fails := v_fails || format(' E: voided second entry has status %s, reader active=%s (want voided, false);', v_s, rec.active);
  END IF;
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM public.record_opening_balance(v_c_own, 'owed', 80000, v_today, NULL, NULL, 'smoke-ob-d2-' || v_suffix, true);
    RESET ROLE;
    v_fails := v_fails || ' E: a voided entry''s key replayed as recorded;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'OPENING_BALANCE_REPLAY_VOIDED%' THEN v_fails := v_fails || ' E replay-voided: ' || SQLERRM || ';'; END IF;
  END;
  SELECT status INTO v_s FROM invoices WHERE id = v_inv;
  IF v_s IS DISTINCT FROM 'posted' THEN v_fails := v_fails || format(' E: the first invoice is %s after the second was voided;', v_s); END IF;

  -- F  credit $150.00
  SET LOCAL ROLE authenticated;
  v_r := public.record_opening_balance(v_c_credit, 'credit', 15000, v_today, NULL, NULL, 'smoke-ob-f-' || v_suffix);
  RESET ROLE;
  v_cred := (v_r ->> 'prepay_credit_id')::uuid;
  IF v_cred IS NULL OR v_r ->> 'invoice_id' IS NOT NULL OR v_r ->> 'kind' IS DISTINCT FROM 'credit'
     OR (v_r ->> 'prepay_balance_cents')::bigint IS DISTINCT FROM 15000 THEN
    v_fails := v_fails || format(' F: answer %s;', v_r);
  END IF;
  SELECT concat_ws('|', source_type, payment_method, bucket_label, original_amount_cents, balance_cents, (created_at AT TIME ZONE 'America/Chicago')::date)
    INTO v_s FROM prepay_credits WHERE id = v_cred;
  IF v_s IS DISTINCT FROM format('opening_balance|opening_balance|Opening balance|15000|15000|%s', v_today) THEN
    v_fails := v_fails || format(' F: credit row %s;', v_s);
  END IF;
  SELECT prepay_balance_cents INTO v_bal FROM customers WHERE id = v_c_credit;
  IF v_bal <> 15000 THEN v_fails := v_fails || format(' F: prepay balance %s (want 15000);', v_bal); END IF;
  SELECT count(*) || '|' || COALESCE(max(total_impact_cents), 0) INTO v_s FROM financial_audit_log
   WHERE operation_type = 'opening_balance_recorded' AND entity_id = v_c_credit AND new_values ->> 'kind' = 'credit'
     AND new_values -> 'credit_ids' ->> 0 = v_cred::text;
  IF v_s IS DISTINCT FROM '1|-15000' THEN v_fails := v_fails || format(' F: audit rows %s (want 1|-15000);', v_s); END IF;
  -- replay must not add the credit a second time
  SET LOCAL ROLE authenticated;
  v_r2 := public.record_opening_balance(v_c_credit, 'credit', 15000, v_today, NULL, NULL, 'smoke-ob-f-' || v_suffix);
  RESET ROLE;
  SELECT prepay_balance_cents INTO v_bal FROM customers WHERE id = v_c_credit;
  SELECT count(*) INTO v_n FROM prepay_credits WHERE customer_id = v_c_credit AND source_type = 'opening_balance';
  IF v_r2 IS DISTINCT FROM v_r OR v_bal <> 15000 OR v_n <> 1 THEN
    v_fails := v_fails || format(' F: replay gave %s, prepay %s, %s credits (want the first answer, 15000, 1);', v_r2, v_bal, v_n);
  END IF;
  SET LOCAL ROLE authenticated;
  SELECT * INTO rec FROM public.get_customer_opening_balances(v_c_credit) g WHERE g.prepay_credit_id = v_cred;
  v_found := FOUND;
  RESET ROLE;
  IF NOT v_found OR rec.kind IS DISTINCT FROM 'credit' OR rec.amount_cents IS DISTINCT FROM 15000 OR rec.invoice_id IS NOT NULL OR rec.active IS NOT TRUE THEN
    v_fails := v_fails || format(' F: reader row %s;', to_jsonb(rec));
  END IF;

  -- G  an owed balance for a customer whose rep on record is off the split carries NO rep [$35.00]
  SET LOCAL ROLE authenticated;
  v_r := public.record_opening_balance(v_c_off, 'owed', 3500, v_today, NULL, NULL, 'smoke-ob-g-' || v_suffix);
  RESET ROLE;
  v_inv_off := (v_r ->> 'invoice_id')::uuid;
  SELECT COALESCE(salesman_id::text, 'none') || '|' || balance_cents || '|' || due_date INTO v_s FROM invoices WHERE id = v_inv_off;
  IF v_s IS DISTINCT FROM format('none|3500|%s', v_today) THEN v_fails := v_fails || format(' G: off-split invoice %s (want none|3500|%s);', v_s, v_today); END IF;

  -- H  the split rep: reads own customer, sees own invoice, not the others'
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  SET LOCAL ROLE authenticated;
  SELECT count(*)::text || '|' || count(entered_by_name)::text INTO v_s FROM public.get_customer_opening_balances(v_c_own);
  RESET ROLE;
  IF v_s IS DISTINCT FROM '2|0' THEN v_fails := v_fails || format(' H: rep read %s (want 2 rows, 0 names);', v_s); END IF;
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM 1 FROM public.get_customer_opening_balances(v_c_credit);
    RESET ROLE;
    v_fails := v_fails || ' H: rep read another customer''s list;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'CUSTOMER_SCOPE_DENIED%' THEN v_fails := v_fails || ' H other: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM 1 FROM public.get_customer_opening_balances(v_c_off);
    RESET ROLE;
    v_fails := v_fails || ' H: rep on record but off the split read the list;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'CUSTOMER_SCOPE_DENIED%' THEN v_fails := v_fails || ' H off-split: ' || SQLERRM || ';'; END IF;
  END;
  SET LOCAL ROLE authenticated;
  SELECT count(*) FILTER (WHERE id = v_inv) || '|' || count(*) FILTER (WHERE id = v_inv_off) INTO v_s FROM public.invoices WHERE id IN (v_inv, v_inv_off);
  RESET ROLE;
  IF v_s IS DISTINCT FROM '1|0' THEN v_fails := v_fails || format(' H: rep sees own|off-split invoices %s (want 1|0);', v_s); END IF;
  IF v_office IS NOT NULL THEN
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_office, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_office::text, true);
    SET LOCAL ROLE authenticated;
    SELECT count(*)::text || '|' || count(entered_by_name)::text INTO v_s FROM public.get_customer_opening_balances(v_c_credit);
    RESET ROLE;
    IF v_s IS DISTINCT FROM '1|0' THEN v_fails := v_fails || format(' H: Office read %s of the credit customer (want 1 row, 0 names);', v_s); END IF;
  END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);

  -- I  refusals write nothing
  SELECT count(*) INTO v_n FROM financial_audit_log WHERE operation_type = 'opening_balance_recorded' AND entity_id IN (v_c_own, v_c_credit, v_c_off);
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM public.record_opening_balance(v_c_own, 'owed', 0, v_today, NULL::date, NULL, 'smoke-ob-i01-' || v_suffix);
    RESET ROLE;
    v_fails := v_fails || ' I: zero amount was not refused;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'INVALID_AMOUNT%' THEN v_fails := v_fails || ' I zero amount: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM public.record_opening_balance(v_c_own, 'owed', -5, v_today, NULL::date, NULL, 'smoke-ob-i02-' || v_suffix);
    RESET ROLE;
    v_fails := v_fails || ' I: negative amount was not refused;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'INVALID_AMOUNT%' THEN v_fails := v_fails || ' I negative amount: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM public.record_opening_balance(v_c_own, 'owed', 100000000001, v_today, NULL::date, NULL, 'smoke-ob-i03-' || v_suffix);
    RESET ROLE;
    v_fails := v_fails || ' I: huge amount was not refused;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'INVALID_AMOUNT%' THEN v_fails := v_fails || ' I huge amount: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM public.record_opening_balance(v_c_own, 'gift', 100, v_today, NULL::date, NULL, 'smoke-ob-i04-' || v_suffix);
    RESET ROLE;
    v_fails := v_fails || ' I: unknown kind was not refused;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'BAD_VALUE%' THEN v_fails := v_fails || ' I unknown kind: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM public.record_opening_balance(v_c_own, 'owed', 100, v_today + 1, NULL::date, NULL, 'smoke-ob-i05-' || v_suffix);
    RESET ROLE;
    v_fails := v_fails || ' I: future as-of was not refused;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'AS_OF_IN_FUTURE%' THEN v_fails := v_fails || ' I future as-of: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM public.record_opening_balance(v_c_own, 'owed', 100, DATE '1999-12-31', NULL::date, NULL, 'smoke-ob-i06-' || v_suffix);
    RESET ROLE;
    v_fails := v_fails || ' I: pre-2000 as-of was not refused;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'BAD_VALUE%' THEN v_fails := v_fails || ' I pre-2000 as-of: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM public.record_opening_balance(v_c_credit, 'credit', 100, date_trunc('month', v_today::timestamp)::date - 1, NULL::date, NULL, 'smoke-ob-i07-' || v_suffix);
    RESET ROLE;
    v_fails := v_fails || ' I: credit last month was not refused;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'BAD_VALUE%' THEN v_fails := v_fails || ' I credit last month: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM public.record_opening_balance(v_c_credit, 'credit', 100, v_today, v_today, NULL, 'smoke-ob-i08-' || v_suffix);
    RESET ROLE;
    v_fails := v_fails || ' I: credit due date was not refused;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'BAD_VALUE%' THEN v_fails := v_fails || ' I credit due date: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM public.record_opening_balance(gen_random_uuid(), 'owed', 100, v_today, NULL::date, NULL, 'smoke-ob-i09-' || v_suffix);
    RESET ROLE;
    v_fails := v_fails || ' I: unknown customer was not refused;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'CUSTOMER_NOT_FOUND%' THEN v_fails := v_fails || ' I unknown customer: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM public.record_opening_balance(NULL::uuid, 'owed', 100, v_today, NULL::date, NULL, 'smoke-ob-i10-' || v_suffix);
    RESET ROLE;
    v_fails := v_fails || ' I: no customer was not refused;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'CUSTOMER_REQUIRED%' THEN v_fails := v_fails || ' I no customer: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM public.record_opening_balance(v_c_own, 'owed', 100, v_today, NULL::date, NULL, NULL::text);
    RESET ROLE;
    v_fails := v_fails || ' I: no key was not refused;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'IDEMPOTENCY_KEY_REQUIRED%' THEN v_fails := v_fails || ' I no key: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM public.record_opening_balance(v_c_own, 'owed', 100, v_today, NULL::date, NULL, '   ');
    RESET ROLE;
    v_fails := v_fails || ' I: blank key was not refused;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'IDEMPOTENCY_KEY_REQUIRED%' THEN v_fails := v_fails || ' I blank key: ' || SQLERRM || ';'; END IF;
  END;
  -- a closed month, only when production already has one
  SELECT period_end INTO v_closed_end FROM accounting_periods WHERE status = 'closed' AND period_end <= v_today AND period_end >= DATE '2000-01-01'
   ORDER BY period_end DESC LIMIT 1;
  IF v_closed_end IS NOT NULL THEN
    BEGIN
      SET LOCAL ROLE authenticated;
      PERFORM public.record_opening_balance(v_c_own, 'owed', 100, v_closed_end, NULL, NULL, 'smoke-ob-i-closed-' || v_suffix);
      RESET ROLE;
      v_fails := v_fails || ' I: an opening balance was recorded in a closed month;';
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM NOT ILIKE '%closed accounting period%' THEN v_fails := v_fails || ' I closed month: ' || SQLERRM || ';'; END IF;
    END;
  ELSE
    v_skipped := v_skipped || ' closed-month-refusal(no closed accounting period exists);';
  END IF;
  SELECT count(*) - v_n INTO v_n FROM financial_audit_log WHERE operation_type = 'opening_balance_recorded' AND entity_id IN (v_c_own, v_c_credit, v_c_off);
  IF v_n <> 0 THEN v_fails := v_fails || format(' I: refused calls left %s audit rows;', v_n); END IF;

  -- J  guards [as the table owner: the guard triggers run for every writer]
  BEGIN
    INSERT INTO invoices (customer_id, invoice_type, status, invoice_date, created_by) VALUES (v_c_credit, 'opening_balance', 'draft', v_today, v_admin);
    v_fails := v_fails || ' J: a direct insert of an opening-balance invoice was accepted;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'OPENING_BALANCE_RECORD_ONLY%' THEN v_fails := v_fails || ' J insert: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    UPDATE invoice_items SET extended_cents = 1 WHERE invoice_id = v_inv;
    v_fails := v_fails || ' J: an opening-balance line was edited;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'OPENING_BALANCE_LOCKED%' THEN v_fails := v_fails || ' J line: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    UPDATE invoices SET total_amount_cents = 1 WHERE id = v_inv;
    v_fails := v_fails || ' J: an opening-balance total was edited;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'OPENING_BALANCE_LOCKED%' THEN v_fails := v_fails || ' J total: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    UPDATE invoices SET invoice_type = 'misc_charge' WHERE id = v_inv;
    v_fails := v_fails || ' J: an opening balance changed type;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'OPENING_BALANCE_TYPE_LOCKED%' THEN v_fails := v_fails || ' J type: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    UPDATE prepay_credits SET original_amount_cents = 900000 WHERE id = v_cred;
    v_fails := v_fails || ' J: an opening credit amount was edited;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'OPENING_BALANCE_LOCKED%' THEN v_fails := v_fails || ' J credit edit: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    DELETE FROM prepay_credits WHERE id = v_cred;
    v_fails := v_fails || ' J: an opening credit row was deleted;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'OPENING_BALANCE_LOCKED%' THEN v_fails := v_fails || ' J credit delete: ' || SQLERRM || ';'; END IF;
  END;
  SELECT prepay_balance_cents INTO v_bal FROM customers WHERE id = v_c_credit;
  SELECT balance_cents INTO v_n FROM invoices WHERE id = v_inv;
  IF v_bal <> 15000 OR v_n <> 80000 THEN v_fails := v_fails || format(' J: refused edits still moved money (prepay %s, invoice %s);', v_bal, v_n); END IF;

  IF v_fails <> '' THEN
    RAISE EXCEPTION 'SMOKE_FAIL:%', v_fails;
  END IF;
  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK M14 opening balances: P1-P3 auth probes refused, A owed $800.00 posted with one line and rep scope, B reader row, C replay identical, D duplicate refused then confirmed, E payment taken and given back and a void marked inactive with its key refused, F credit $150.00 once, G off-split rep gets none, H rep scope on the list, I refusals wrote nothing, J guards held. Skipped:%', COALESCE(NULLIF(v_skipped, ''), ' none');
END;
$smoke$;
