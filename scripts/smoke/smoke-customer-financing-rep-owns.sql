-- ============================================================================
-- ROLLED-BACK smoke: customer_financing_rep_owns + the customer_financing_accounts rules that depend on it
-- ----------------------------------------------------------------------------
-- Migration 20270424070000_customer_financing_accounts (lender account numbers; Admin and Office see every customer, a
-- sales rep only a customer whose commission split names them - Mason, 13 Dec). Run it right after that migration is
-- applied live; before that the function and table do not exist (42883 / 42P01, a failure, as it should).
-- customer_financing_rep_owns(customer) is a SECURITY INVOKER read: true only when the SIGNED-IN user is named
-- (recipient_user_id, case and edge spaces ignored) in that customer's default commission split. It is not a role check:
-- an admin who is not on the split gets false (Admin/Office reach the table through is_billing_staff() instead).
--
--   F1  rep named on the split           -> true; the same rep on a customer with no split, on another rep's customer,
--                                           on NULL and on an unknown id -> false
--   F2  the other rep                    -> true only on their own customer
--   F3  admin / driver                   -> false (split only; a driver is not even a customer reader)
--   F4  no sub (claims '' as role authenticated) -> false, not an error
--   F5  role anon and role service_role  -> 42501 (EXECUTE revoked from both)
--   T1  rep saves an account number on the own customer: allowed; the other rep cannot save for it (42501) or read it;
--       the rep cannot save for a customer who is not theirs (42501)
--   T2  admin saves for the other rep's customer; each rep reads exactly their own row; admin reads both
--   T3  rep edits the own row (row_version 1 -> 2); the other rep's update touches 0 rows; the rep cannot write row_version (42501)
--   T4  a pasted line break is refused with the fixed text FINANCING_ACCOUNT_NUMBER_INVALID (sqlstate 23514), the number never in the message
--   T5  each real change left one 'Financing account details updated' entry for the right user; role anon cannot read the table
--
-- NOT POSSIBLE SYNTHETICALLY (honest gaps): a rep with the Customers page hidden (needs a real profile with denied_pages; this
-- smoke does not edit real profiles); Office (none active when written; run it as Office to see Office reach every row);
-- recipient ids written with capitals or edge spaces and malformed splits (the customers trigger re-writes every stored split to
-- canonical ids, so they cannot be inserted); the weekly in-app backup leaving the table out (prove-customer-financing-accounts.mjs).
--
-- HOW TO RUN: execute this whole file as ONE statement (Supabase MCP execute_sql), as the table owner.
-- Only [SMOKE] synthetic customers are touched. It ALWAYS ends with RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK ...', so every customer,
-- financing row and activity entry is rolled back. Any other error text is a failure.
-- ============================================================================

DO $smoke$
DECLARE
  v_admin uuid;
  v_rep uuid;
  v_rep2 uuid;
  v_wrong uuid;
  v_c_own uuid;     -- named: v_rep
  v_c_nosplit uuid; -- v_rep is rep on record but no split
  v_c_other uuid;   -- named: v_rep2
  v_suffix text := substr(md5(random()::text), 1, 8);
  v_n int;
  v_s text;
  v_b boolean;
  v_fails text := '';
  v_state text;
  v_msg text;
BEGIN
  SELECT id INTO v_admin FROM profiles WHERE role = 'admin' AND is_active = true ORDER BY created_at LIMIT 1;
  SELECT id INTO v_rep FROM profiles WHERE role = 'sales_rep' AND is_active = true AND NOT ('customers' = ANY (denied_pages)) ORDER BY created_at LIMIT 1;
  SELECT id INTO v_rep2 FROM profiles WHERE role = 'sales_rep' AND is_active = true AND NOT ('customers' = ANY (denied_pages)) AND id <> v_rep ORDER BY created_at LIMIT 1;
  SELECT id INTO v_wrong FROM profiles WHERE is_active = true AND role IN ('driver', 'applicator')
   ORDER BY CASE role WHEN 'driver' THEN 0 ELSE 1 END, created_at LIMIT 1;
  IF v_admin IS NULL OR v_rep IS NULL OR v_rep2 IS NULL OR v_wrong IS NULL THEN
    RAISE EXCEPTION 'SMOKE_SETUP: needs an active admin, two active sales reps (Customers page allowed) and an active driver or applicator (admin %, rep %, rep2 %, wrong-role %)', v_admin, v_rep, v_rep2, v_wrong;
  END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);

  INSERT INTO customers (farm_name, assigned_sales_rep, default_commission_split)
  VALUES ('[SMOKE] Financing Own Farm ' || v_suffix, v_rep,
          jsonb_build_object('splits', jsonb_build_array(jsonb_build_object('recipient_user_id', v_rep, 'percentage', 100))))
  RETURNING id INTO v_c_own;
  INSERT INTO customers (farm_name, assigned_sales_rep) VALUES ('[SMOKE] Financing No-split Farm ' || v_suffix, v_rep) RETURNING id INTO v_c_nosplit;
  INSERT INTO customers (farm_name, assigned_sales_rep, default_commission_split)
  VALUES ('[SMOKE] Financing Other Farm ' || v_suffix, v_rep2,
          jsonb_build_object('splits', jsonb_build_array(jsonb_build_object('recipient_user_id', v_rep2, 'percentage', 100))))
  RETURNING id INTO v_c_other;

  -- F1 the rep named on the split
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  SET LOCAL ROLE authenticated;
  SELECT concat_ws('|', public.customer_financing_rep_owns(v_c_own)::text, public.customer_financing_rep_owns(v_c_nosplit)::text,
                   public.customer_financing_rep_owns(v_c_other)::text, public.customer_financing_rep_owns(NULL)::text,
                   public.customer_financing_rep_owns(gen_random_uuid())::text)
    INTO v_s;
  RESET ROLE;
  IF v_s IS DISTINCT FROM 'true|false|false|false|false' THEN
    v_fails := v_fails || format(' F1: rep reads own|no-split|other|NULL|unknown = %s (want true|false|false|false|false);', v_s);
  END IF;

  -- F2 the other rep
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep2, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep2::text, true);
  SET LOCAL ROLE authenticated;
  SELECT concat_ws('|', public.customer_financing_rep_owns(v_c_own)::text, public.customer_financing_rep_owns(v_c_other)::text) INTO v_s;
  RESET ROLE;
  IF v_s IS DISTINCT FROM 'false|true' THEN v_fails := v_fails || format(' F2: other rep reads own|theirs = %s (want false|true);', v_s); END IF;

  -- F3 admin (not on the split) and a driver/applicator
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  SET LOCAL ROLE authenticated;
  SELECT concat_ws('|', public.customer_financing_rep_owns(v_c_own)::text, public.customer_financing_rep_owns(v_c_other)::text) INTO v_s;
  RESET ROLE;
  IF v_s IS DISTINCT FROM 'false|false' THEN v_fails := v_fails || format(' F3: admin reads %s (want false|false: the function is split-only);', v_s); END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_wrong, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_wrong::text, true);
  SET LOCAL ROLE authenticated;
  SELECT concat_ws('|', public.customer_financing_rep_owns(v_c_own)::text, public.customer_financing_rep_owns(v_c_other)::text) INTO v_s;
  RESET ROLE;
  IF v_s IS DISTINCT FROM 'false|false' THEN v_fails := v_fails || format(' F3: driver/applicator reads %s (want false|false);', v_s); END IF;

  -- F4 no sub, role authenticated: false, no error
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  SET LOCAL ROLE authenticated;
  v_b := public.customer_financing_rep_owns(v_c_own);
  RESET ROLE;
  IF v_b IS DISTINCT FROM false THEN v_fails := v_fails || format(' F4: no sub reads %s (want false);', v_b); END IF;

  -- F5 anon and service_role cannot execute it
  BEGIN
    SET LOCAL ROLE anon;
    PERFORM public.customer_financing_rep_owns(v_c_own);
    RESET ROLE;
    v_fails := v_fails || ' F5: role anon executed it;';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
            WHEN OTHERS THEN v_fails := v_fails || ' F5 anon: ' || SQLERRM || ';';
  END;
  BEGIN
    SET LOCAL ROLE service_role;
    PERFORM public.customer_financing_rep_owns(v_c_own);
    RESET ROLE;
    v_fails := v_fails || ' F5: role service_role executed it;';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
            WHEN OTHERS THEN v_fails := v_fails || ' F5 service_role: ' || SQLERRM || ';';
  END;

  -- T1 the rep saves on the own customer; the other rep and a stranger's customer are refused
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  SET LOCAL ROLE authenticated;
  INSERT INTO customer_financing_accounts (customer_id, cfa_account_number, john_deere_financial_account_number)
  VALUES (v_c_own, 'SMOKE-CFA-' || v_suffix, 'SMOKE-JD-' || v_suffix);
  RESET ROLE;
  BEGIN
    SET LOCAL ROLE authenticated;
    INSERT INTO customer_financing_accounts (customer_id, cfa_account_number) VALUES (v_c_other, 'SMOKE-NOT-OWN-' || v_suffix);
    RESET ROLE;
    v_fails := v_fails || ' T1: a rep saved numbers for a customer who is not theirs;';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
            WHEN OTHERS THEN v_fails := v_fails || ' T1 not-own insert: ' || SQLERRM || ';';
  END;
  BEGIN
    SET LOCAL ROLE authenticated;
    INSERT INTO customer_financing_accounts (customer_id, cfa_account_number) VALUES (v_c_nosplit, 'SMOKE-NOSPLIT-' || v_suffix);
    RESET ROLE;
    v_fails := v_fails || ' T1: a rep saved numbers for a customer they are only rep on record of (not on the split);';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
            WHEN OTHERS THEN v_fails := v_fails || ' T1 no-split insert: ' || SQLERRM || ';';
  END;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep2, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep2::text, true);
  BEGIN
    SET LOCAL ROLE authenticated;
    INSERT INTO customer_financing_accounts (customer_id, cfa_account_number) VALUES (v_c_own, 'SMOKE-OTHER-REP-' || v_suffix);
    RESET ROLE;
    v_fails := v_fails || ' T1: the other rep saved numbers for the first rep''s customer;';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
            WHEN unique_violation THEN v_fails := v_fails || ' T1: the other rep could see the first rep''s row (unique violation instead of a refusal);';
            WHEN OTHERS THEN v_fails := v_fails || ' T1 other-rep insert: ' || SQLERRM || ';';
  END;
  SET LOCAL ROLE authenticated;
  SELECT count(*) INTO v_n FROM customer_financing_accounts WHERE customer_id IN (v_c_own, v_c_other, v_c_nosplit);
  RESET ROLE;
  IF v_n <> 0 THEN v_fails := v_fails || format(' T1: the other rep reads %s rows before having any (want 0);', v_n); END IF;

  -- T2 admin saves for the other rep's customer; each rep reads exactly their own row; admin reads both
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  SET LOCAL ROLE authenticated;
  INSERT INTO customer_financing_accounts (customer_id, dll_account_number) VALUES (v_c_other, 'SMOKE-DLL-' || v_suffix);
  SELECT count(*) INTO v_n FROM customer_financing_accounts WHERE customer_id IN (v_c_own, v_c_other, v_c_nosplit);
  RESET ROLE;
  IF v_n <> 2 THEN v_fails := v_fails || format(' T2: admin reads %s rows (want 2);', v_n); END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  SET LOCAL ROLE authenticated;
  SELECT string_agg(customer_id::text, ',') INTO v_s FROM customer_financing_accounts WHERE customer_id IN (v_c_own, v_c_other, v_c_nosplit);
  RESET ROLE;
  IF v_s IS DISTINCT FROM v_c_own::text THEN v_fails := v_fails || format(' T2: rep reads %s (want only the own customer);', v_s); END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep2, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep2::text, true);
  SET LOCAL ROLE authenticated;
  SELECT string_agg(customer_id::text, ',') INTO v_s FROM customer_financing_accounts WHERE customer_id IN (v_c_own, v_c_other, v_c_nosplit);
  RESET ROLE;
  IF v_s IS DISTINCT FROM v_c_other::text THEN v_fails := v_fails || format(' T2: the other rep reads %s (want only their own customer);', v_s); END IF;

  -- T3 the rep edits the own row; the other rep's update touches nothing; row_version is not writable
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  SET LOCAL ROLE authenticated;
  UPDATE customer_financing_accounts SET dll_account_number = 'SMOKE-DLL-' || v_suffix WHERE customer_id = v_c_own;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  SELECT row_version::text INTO v_s FROM customer_financing_accounts WHERE customer_id = v_c_own;
  RESET ROLE;
  IF v_n <> 1 OR v_s IS DISTINCT FROM '2' THEN v_fails := v_fails || format(' T3: rep edit touched %s rows, row_version %s (want 1 row, 2);', v_n, v_s); END IF;
  BEGIN
    SET LOCAL ROLE authenticated;
    UPDATE customer_financing_accounts SET row_version = 99 WHERE customer_id = v_c_own;
    RESET ROLE;
    v_fails := v_fails || ' T3: a rep wrote row_version;';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
            WHEN OTHERS THEN v_fails := v_fails || ' T3 row_version: ' || SQLERRM || ';';
  END;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep2, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep2::text, true);
  SET LOCAL ROLE authenticated;
  UPDATE customer_financing_accounts SET dll_account_number = 'SMOKE-HIJACK' WHERE customer_id = v_c_own;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RESET ROLE;
  IF v_n <> 0 THEN v_fails := v_fails || format(' T3: the other rep''s update touched %s rows (want 0);', v_n); END IF;

  -- T4 a pasted line break: fixed text, number not in the message
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  BEGIN
    SET LOCAL ROLE authenticated;
    UPDATE customer_financing_accounts SET cfa_account_number = 'SMOKE-LINE' || chr(10) || 'BREAK' WHERE customer_id = v_c_own;
    RESET ROLE;
    v_fails := v_fails || ' T4: a value with a line break was saved;';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    IF v_state IS DISTINCT FROM '23514' OR v_msg IS DISTINCT FROM 'FINANCING_ACCOUNT_NUMBER_INVALID' THEN
      v_fails := v_fails || format(' T4: refused with %s / %s (want 23514 / FINANCING_ACCOUNT_NUMBER_INVALID);', v_state, v_msg);
    END IF;
  END;

  -- T5 activity entries: the rep's insert and edit, the admin's insert; role anon cannot read the table
  SELECT count(*) FILTER (WHERE performed_by = v_rep) || '|' || count(*) FILTER (WHERE performed_by = v_admin)
    INTO v_s FROM activity_feed WHERE description = 'Financing account details updated' AND customer_id IN (v_c_own, v_c_other);
  IF v_s IS DISTINCT FROM '2|1' THEN v_fails := v_fails || format(' T5: activity entries rep|admin = %s (want 2|1);', v_s); END IF;
  BEGIN
    SET LOCAL ROLE anon;
    PERFORM 1 FROM customer_financing_accounts LIMIT 1;
    RESET ROLE;
    v_fails := v_fails || ' T5: role anon read the table;';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
            WHEN OTHERS THEN v_fails := v_fails || ' T5 anon read: ' || SQLERRM || ';';
  END;

  IF v_fails <> '' THEN
    RAISE EXCEPTION 'SMOKE_FAIL:%', v_fails;
  END IF;
  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK customer_financing_rep_owns: F1-F4 true only for the named rep, F5 anon/service_role refused, T1-T3 rows reachable only by the named rep and billing staff, T4 bad value refused with fixed text, T5 activity entries and anon refused';
END;
$smoke$;
