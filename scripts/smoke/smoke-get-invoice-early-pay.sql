-- ============================================================================
-- ROLLED-BACK smoke: get_invoice_early_pay - the read behind the invoice screens and PDFs (M5 early-pay discount)
-- ----------------------------------------------------------------------------
-- Migration 20270420190000_early_pay_discount_at_payment. Run it right after that migration is applied live; before
-- that get_invoice_early_pay / set_invoice_early_pay_discount do not exist (42883, a failure, as it should).
-- smoke-early-pay-discount.sql proves the RULE (taken on a full on-time payment, given back on a void); this chain
-- proves what the READ tells every screen about it, and who may read.
--
-- Money is exact whole cents: three chemical-sale invoices of $1,237.00 (123700) with a 2% offer ($24.74 = 2474) payable
-- by today + 5; one $500.00 misc charge; the full on-time payment is $1,212.26 (121226).
--
--   P1  no auth (claims '')            -> AUTH_REQUIRED          P2  anon claims, no sub -> AUTH_REQUIRED; role anon -> 42501
--   P3  no actor argument (a read)     -> forged-actor probe N/A; instead the read scope is probed below
--   A   offer shown      admin reads the offered invoice: offer 2474, date, base 123700, rate 2, nothing taken, not paid, not blocked
--   B   no offer         an invoice with no offer: offer 0, no date, no rate, base 123700, not blocked
--   C   filters          a misc charge and an unknown id are not returned; rows come back in invoice-id order;
--                        NULL ids -> [] ; 501 ids -> EARLY_PAY_READ_TOO_MANY, 500 ids fine
--   D   part payment     $500.00 on an offered invoice: taken 0, paid_on today, not blocked (still earnable)
--   E   taken            full $1,212.26 check dated today: taken 2474, taken_on today, paid_on today, not blocked
--   F   given back       the check voided: taken 0, no taken_on, no paid_on (reversal leg)
--   G   blocked words    a $10.00 write-off on the part-paid invoice -> 'write_off'; a payment dated after the
--                        discount date -> 'late' (when the date range is open)
--   H   scope            the sales rep named on ONE invoice sees only that one; a driver/applicator sees none; service
--                        role (the emailed PDF) sees every chemical sale asked for; Office sees every one when present
--
-- NOT POSSIBLE SYNTHETICALLY (honest gaps): blocked = 'month_closed' (needs a closed accounting period containing today; this
-- smoke refuses to run in one), 'offer_unapproved' (needs an offer typed behind the setter's back), 'unmatched_money',
-- 'prepay', 'late_credit' (covered by prove-early-pay-discount-real-schema.mjs); Office probes only if an active Office
-- profile exists (none did when this was written).
--
-- HOW TO RUN: execute this whole file as ONE statement (Supabase MCP execute_sql), as the table owner.
-- Only a [SMOKE] synthetic customer is touched. It ALWAYS ends with RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK ...', so every
-- customer, invoice, payment, write-off and audit row is rolled back. Any other error text is a failure.
-- ============================================================================

DO $smoke$
DECLARE
  v_admin uuid;
  v_rep uuid;
  v_wrong uuid;
  v_office uuid;
  v_cust uuid;
  v_inv1 uuid;  -- offered, paid in full on time, then given back
  v_inv2 uuid;  -- offered, the rep's, part-paid, then written off
  v_inv3 uuid;  -- no offer
  v_inv4 uuid;  -- misc charge (never returned)
  v_inv5 uuid;  -- offered with a date already passed, paid after it
  v_suffix text := substr(md5(random()::text), 1, 8);
  v_today date := (now() AT TIME ZONE 'America/Chicago')::date;
  v_res jsonb;
  v_ids uuid[];
  v_set uuid;
  v_s text;
  v_n int;
  v_late_ok boolean;
  v_skipped text := '';
  v_fails text := '';
BEGIN
  SELECT id INTO v_admin FROM profiles WHERE role = 'admin' AND is_active = true ORDER BY created_at LIMIT 1;
  SELECT id INTO v_rep FROM profiles WHERE role = 'sales_rep' AND is_active = true ORDER BY created_at LIMIT 1;
  SELECT id INTO v_wrong FROM profiles WHERE is_active = true AND role IN ('driver', 'applicator')
   ORDER BY CASE role WHEN 'driver' THEN 0 ELSE 1 END, created_at LIMIT 1;
  SELECT id INTO v_office FROM profiles WHERE role = 'office' AND is_active = true ORDER BY created_at LIMIT 1;
  IF v_admin IS NULL OR v_rep IS NULL OR v_wrong IS NULL THEN
    RAISE EXCEPTION 'SMOKE_SETUP: needs an active admin, an active sales rep and an active driver or applicator (admin %, rep %, wrong-role %)', v_admin, v_rep, v_wrong;
  END IF;
  IF EXISTS (SELECT 1 FROM accounting_periods WHERE status = 'closed' AND v_today BETWEEN period_start AND period_end) THEN
    RAISE EXCEPTION 'SMOKE_SETUP: today (%) falls in a closed accounting period', v_today;
  END IF;
  -- the "late" case dates an invoice two days back: only when that stretch is open
  v_late_ok := NOT EXISTS (SELECT 1 FROM accounting_periods WHERE status = 'closed' AND period_end >= v_today - 2 AND period_start <= v_today);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);

  -- Fixtures as owner (same shape smoke-early-pay-discount.sql uses: drafts, then posted).
  INSERT INTO customers (farm_name) VALUES ('[SMOKE] Early Pay Read Farm ' || v_suffix) RETURNING id INTO v_cust;
  INSERT INTO invoices (customer_id, invoice_number, invoice_type, status, total_amount_cents, created_by, invoice_date, due_date)
    VALUES (v_cust, '[SMOKE] EPR-1 ' || v_suffix, 'chemical_sale', 'draft', 123700, v_admin, v_today, v_today + 30) RETURNING id INTO v_inv1;
  INSERT INTO invoices (customer_id, invoice_number, invoice_type, status, total_amount_cents, created_by, invoice_date, due_date, salesman_id)
    VALUES (v_cust, '[SMOKE] EPR-2 ' || v_suffix, 'chemical_sale', 'draft', 123700, v_admin, v_today, v_today + 30, v_rep) RETURNING id INTO v_inv2;
  INSERT INTO invoices (customer_id, invoice_number, invoice_type, status, total_amount_cents, created_by, invoice_date, due_date)
    VALUES (v_cust, '[SMOKE] EPR-3 ' || v_suffix, 'chemical_sale', 'draft', 123700, v_admin, v_today, v_today + 30) RETURNING id INTO v_inv3;
  INSERT INTO invoices (customer_id, invoice_number, invoice_type, status, total_amount_cents, created_by, invoice_date, due_date)
    VALUES (v_cust, '[SMOKE] EPR-4 ' || v_suffix, 'misc_charge', 'draft', 50000, v_admin, v_today, v_today + 30) RETURNING id INTO v_inv4;
  UPDATE invoices SET status = 'posted', posted_by = v_admin, posted_at = now() WHERE id IN (v_inv1, v_inv2, v_inv3, v_inv4);
  IF v_late_ok THEN
    INSERT INTO invoices (customer_id, invoice_number, invoice_type, status, total_amount_cents, created_by, invoice_date, due_date)
      VALUES (v_cust, '[SMOKE] EPR-5 ' || v_suffix, 'chemical_sale', 'draft', 123700, v_admin, v_today - 2, v_today + 28) RETURNING id INTO v_inv5;
    UPDATE invoices SET status = 'posted', posted_by = v_admin, posted_at = now() WHERE id = v_inv5;
  ELSE
    v_skipped := v_skipped || ' late(a closed month sits in the last two days);';
  END IF;

  -- P1 no auth / P2 anon
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  BEGIN
    PERFORM public.get_invoice_early_pay(ARRAY[v_inv1]);
    v_fails := v_fails || ' P1: read ran with no auth;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'AUTH_REQUIRED%' THEN v_fails := v_fails || ' P1: ' || SQLERRM || ';'; END IF;
  END;
  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  BEGIN
    PERFORM public.get_invoice_early_pay(ARRAY[v_inv1]);
    v_fails := v_fails || ' P2: read ran for anon claims;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'AUTH_REQUIRED%' THEN v_fails := v_fails || ' P2: ' || SQLERRM || ';'; END IF;
  END;
  BEGIN
    SET LOCAL ROLE anon;
    PERFORM public.get_invoice_early_pay(ARRAY[v_inv1]);
    RESET ROLE;
    v_fails := v_fails || ' P2: role anon executed the read;';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
            WHEN OTHERS THEN v_fails := v_fails || ' P2 anon grant: ' || SQLERRM || ';';
  END;

  -- The admin sets the offers (2% of $1,237.00 = $24.74), as the app does.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  SET LOCAL ROLE authenticated;
  PERFORM set_invoice_early_pay_discount(v_inv1, 2, v_today + 5, 'smoke-epr-set1-' || v_suffix);
  PERFORM set_invoice_early_pay_discount(v_inv2, 2, v_today + 5, 'smoke-epr-set2-' || v_suffix);
  IF v_late_ok THEN
    PERFORM set_invoice_early_pay_discount(v_inv5, 2, v_today - 1, 'smoke-epr-set5-' || v_suffix);
  END IF;
  v_ids := ARRAY[v_inv1, v_inv2, v_inv3, v_inv4, gen_random_uuid()] || CASE WHEN v_late_ok THEN ARRAY[v_inv5] ELSE ARRAY[]::uuid[] END;
  v_res := public.get_invoice_early_pay(v_ids);
  RESET ROLE;

  -- C  filters and order: misc charge and unknown id are not returned
  SELECT count(*) INTO v_n FROM jsonb_array_elements(v_res);
  IF v_n <> (CASE WHEN v_late_ok THEN 4 ELSE 3 END) THEN v_fails := v_fails || format(' C: %s rows (want %s: the chemical sales only);', v_n, CASE WHEN v_late_ok THEN 4 ELSE 3 END); END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_res) e WHERE (e ->> 'invoice_id')::uuid IN (v_inv4)) THEN
    v_fails := v_fails || ' C: a misc charge was returned;';
  END IF;
  IF (SELECT array_agg((e ->> 'invoice_id')::uuid ORDER BY ord) IS DISTINCT FROM array_agg((e ->> 'invoice_id')::uuid ORDER BY (e ->> 'invoice_id')::uuid)
        FROM jsonb_array_elements(v_res) WITH ORDINALITY AS t(e, ord)) THEN
    v_fails := v_fails || ' C: rows are not in invoice-id order;';
  END IF;

  -- A  the offered invoice, as the screens print it
  SELECT concat_ws('|', e ->> 'offer_cents', e ->> 'discount_date', e ->> 'base_cents', e ->> 'rate_pct', e ->> 'taken_cents',
                   COALESCE(e ->> 'taken_on', '-'), COALESCE(e ->> 'paid_on', '-'), COALESCE(e ->> 'blocked', '-'))
    INTO v_s FROM jsonb_array_elements(v_res) e WHERE (e ->> 'invoice_id')::uuid = v_inv1;
  IF v_s IS DISTINCT FROM format('2474|%s|123700|2|0|-|-|-', v_today + 5) THEN
    v_fails := v_fails || format(' A: offered invoice reads %s (want 2474|%s|123700|2|0|-|-|-);', v_s, v_today + 5);
  END IF;
  -- B  no offer
  SELECT concat_ws('|', e ->> 'offer_cents', COALESCE(e ->> 'discount_date', '-'), COALESCE(e ->> 'rate_pct', '-'), e ->> 'base_cents',
                   e ->> 'taken_cents', COALESCE(e ->> 'blocked', '-'))
    INTO v_s FROM jsonb_array_elements(v_res) e WHERE (e ->> 'invoice_id')::uuid = v_inv3;
  IF v_s IS DISTINCT FROM '0|-|-|123700|0|-' THEN v_fails := v_fails || format(' B: invoice with no offer reads %s (want 0|-|-|123700|0|-);', v_s); END IF;

  -- C (limits): NULL ids, exactly 500 ids, 501 ids
  SET LOCAL ROLE authenticated;
  IF public.get_invoice_early_pay(NULL) IS DISTINCT FROM '[]'::jsonb THEN v_fails := v_fails || ' C: NULL ids did not give [];'; END IF;
  IF public.get_invoice_early_pay(ARRAY(SELECT gen_random_uuid() FROM generate_series(1, 500))) IS DISTINCT FROM '[]'::jsonb THEN
    v_fails := v_fails || ' C: 500 unknown ids did not give [];';
  END IF;
  RESET ROLE;
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM public.get_invoice_early_pay(ARRAY(SELECT gen_random_uuid() FROM generate_series(1, 501)));
    RESET ROLE;
    v_fails := v_fails || ' C: 501 ids were accepted;';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'EARLY_PAY_READ_TOO_MANY%' THEN v_fails := v_fails || ' C 501: ' || SQLERRM || ';'; END IF;
  END;

  -- D  a $500.00 part payment on the rep's invoice: nothing taken, still earnable
  SET LOCAL ROLE authenticated;
  PERFORM allocate_payment(v_cust, 50000, 'check', 'SEPR-2', 'SEPR-2', v_today, 'smoke',
    jsonb_build_array(jsonb_build_object('invoice_id', v_inv2, 'amount_cents', 50000)), v_admin, 'smoke-epr-pay2-' || v_suffix);
  RESET ROLE;
  SET CONSTRAINTS ALL IMMEDIATE;
  SET CONSTRAINTS ALL DEFERRED;
  SET LOCAL ROLE authenticated;
  v_res := public.get_invoice_early_pay(ARRAY[v_inv2]);
  RESET ROLE;
  v_s := concat_ws('|', v_res -> 0 ->> 'offer_cents', v_res -> 0 ->> 'taken_cents', COALESCE(v_res -> 0 ->> 'taken_on', '-'),
                   COALESCE(v_res -> 0 ->> 'paid_on', '-'), COALESCE(v_res -> 0 ->> 'blocked', '-'));
  IF v_s IS DISTINCT FROM format('2474|0|-|%s|-', v_today) THEN v_fails := v_fails || format(' D: part-paid invoice reads %s (want 2474|0|-|%s|-);', v_s, v_today); END IF;

  -- E  the full on-time payment takes the discount: $1,212.26 + $24.74 = $1,237.00
  SET LOCAL ROLE authenticated;
  v_set := (allocate_payment(v_cust, 121226, 'check', 'SEPR-1', 'SEPR-1', v_today, 'smoke',
    jsonb_build_array(jsonb_build_object('invoice_id', v_inv1, 'amount_cents', 121226)), v_admin, 'smoke-epr-pay1-' || v_suffix)
    ->> 'allocation_set_id')::uuid;
  RESET ROLE;
  SET CONSTRAINTS ALL IMMEDIATE;
  SET CONSTRAINTS ALL DEFERRED;
  SET LOCAL ROLE authenticated;
  v_res := public.get_invoice_early_pay(ARRAY[v_inv1]);
  RESET ROLE;
  v_s := concat_ws('|', v_res -> 0 ->> 'taken_cents', COALESCE(v_res -> 0 ->> 'taken_on', '-'), COALESCE(v_res -> 0 ->> 'paid_on', '-'),
                   COALESCE(v_res -> 0 ->> 'blocked', '-'));
  IF v_s IS DISTINCT FROM format('2474|%s|%s|-', v_today, v_today) THEN v_fails := v_fails || format(' E: paid invoice reads %s (want 2474|%s|%s|-);', v_s, v_today, v_today); END IF;
  SELECT status || '|' || balance_cents INTO v_s FROM invoices WHERE id = v_inv1;
  IF v_s IS DISTINCT FROM 'paid|0' THEN v_fails := v_fails || format(' E: invoice is %s (want paid|0);', v_s); END IF;

  -- F  the check is voided: the discount is given back and the read says so
  SET LOCAL ROLE authenticated;
  PERFORM void_payment(v_set, 'smoke', v_admin, 'smoke-epr-void1-' || v_suffix);
  RESET ROLE;
  SET CONSTRAINTS ALL IMMEDIATE;
  SET CONSTRAINTS ALL DEFERRED;
  SET LOCAL ROLE authenticated;
  v_res := public.get_invoice_early_pay(ARRAY[v_inv1]);
  RESET ROLE;
  v_s := concat_ws('|', v_res -> 0 ->> 'taken_cents', COALESCE(v_res -> 0 ->> 'taken_on', '-'), COALESCE(v_res -> 0 ->> 'paid_on', '-'),
                   COALESCE(v_res -> 0 ->> 'blocked', '-'));
  IF v_s IS DISTINCT FROM '0|-|-|-' THEN v_fails := v_fails || format(' F: after the void the read says %s (want 0|-|-|-);', v_s); END IF;
  SELECT status || '|' || balance_cents INTO v_s FROM invoices WHERE id = v_inv1;
  IF v_s IS DISTINCT FROM 'posted|123700' THEN v_fails := v_fails || format(' F: invoice is %s after the void (want posted|123700);', v_s); END IF;

  -- G  blocked words: a $10.00 write-off on the part-paid invoice; a payment after the discount date
  SET LOCAL ROLE authenticated;
  PERFORM apply_write_off(v_inv2, 1000, 'smoke write-off', v_admin, 'smoke-epr-wo2-' || v_suffix);
  v_res := public.get_invoice_early_pay(ARRAY[v_inv2]);
  RESET ROLE;
  IF v_res -> 0 ->> 'blocked' IS DISTINCT FROM 'write_off' OR (v_res -> 0 ->> 'taken_cents')::bigint <> 0 THEN
    v_fails := v_fails || format(' G: written-off invoice reads blocked=%s taken=%s (want write_off, 0);', v_res -> 0 ->> 'blocked', v_res -> 0 ->> 'taken_cents');
  END IF;
  IF v_late_ok THEN
    SET LOCAL ROLE authenticated;
    PERFORM allocate_payment(v_cust, 50000, 'check', 'SEPR-5', 'SEPR-5', v_today, 'smoke',
      jsonb_build_array(jsonb_build_object('invoice_id', v_inv5, 'amount_cents', 50000)), v_admin, 'smoke-epr-pay5-' || v_suffix);
    RESET ROLE;
    SET CONSTRAINTS ALL IMMEDIATE;
    SET CONSTRAINTS ALL DEFERRED;
    SET LOCAL ROLE authenticated;
    v_res := public.get_invoice_early_pay(ARRAY[v_inv5]);
    RESET ROLE;
    IF v_res -> 0 ->> 'blocked' IS DISTINCT FROM 'late' OR (v_res -> 0 ->> 'taken_cents')::bigint <> 0 THEN
      v_fails := v_fails || format(' G: late-paid invoice reads blocked=%s taken=%s (want late, 0);', v_res -> 0 ->> 'blocked', v_res -> 0 ->> 'taken_cents');
    END IF;
  END IF;

  -- H  scope: the rep named on one invoice sees only it; a driver/applicator none; service role all; Office all
  v_ids := ARRAY[v_inv1, v_inv2, v_inv3, v_inv4];
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  SET LOCAL ROLE authenticated;
  v_res := public.get_invoice_early_pay(v_ids);
  RESET ROLE;
  IF jsonb_array_length(v_res) <> 1 OR (v_res -> 0 ->> 'invoice_id')::uuid IS DISTINCT FROM v_inv2 THEN
    v_fails := v_fails || format(' H: the rep read %s (want only their own invoice);', v_res);
  END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_wrong, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_wrong::text, true);
  SET LOCAL ROLE authenticated;
  v_res := public.get_invoice_early_pay(v_ids);
  RESET ROLE;
  IF v_res IS DISTINCT FROM '[]'::jsonb THEN v_fails := v_fails || format(' H: a driver/applicator read %s (want []);', v_res); END IF;
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', 'service_role', true); -- auth.role() reads this setting on some builds, the claims JSON on others
  SET LOCAL ROLE service_role;
  v_res := public.get_invoice_early_pay(v_ids);
  RESET ROLE;
  IF jsonb_array_length(v_res) <> 3 THEN v_fails := v_fails || format(' H: service role read %s rows (want the 3 chemical sales);', jsonb_array_length(v_res)); END IF;
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  IF v_office IS NOT NULL THEN
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_office, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_office::text, true);
    SET LOCAL ROLE authenticated;
    v_res := public.get_invoice_early_pay(v_ids);
    RESET ROLE;
    IF jsonb_array_length(v_res) <> 3 THEN v_fails := v_fails || format(' H: Office read %s rows (want 3);', jsonb_array_length(v_res)); END IF;
  ELSE
    v_skipped := v_skipped || ' office-read(no active Office profile);';
  END IF;

  IF v_fails <> '' THEN
    RAISE EXCEPTION 'SMOKE_FAIL:%', v_fails;
  END IF;
  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK get_invoice_early_pay: auth refused, A offer 2474 on 123700 at 2%%, B none, C filtered and bounded, D part payment not taken, E taken 2474 on a full on-time check, F given back on the void, G write_off and late blocked, H rep/driver/service scope. Skipped:%', COALESCE(NULLIF(v_skipped, ''), ' none');
END;
$smoke$;
