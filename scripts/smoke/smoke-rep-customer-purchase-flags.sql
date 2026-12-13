-- ============================================================================
-- ROLLED-BACK smoke: get_rep_customer_purchase_flags (v0.4.0, M14 opening balances re-emit)
-- ----------------------------------------------------------------------------
-- REQUIRES 20270420180000_m14_opening_balances (the last definition: invoices of type credit_memo AND opening_balance
-- are left out of the season sums). Read-only RPC; the fixtures are [SMOKE] customers and invoices, all rolled back.
-- Customers: C1, C2, C3 belong to a real active sales rep; C4 has no rep; C5 belongs to the admin. S = current season.
--   C1  S: posted 10000 + paid 2500 (12500 counted); S-1: overdue 7000; NOT counted: a posted credit memo (-3000), an
--       opening balance (50000), a draft (99900), a posted invoice since soft-deleted (88800)
--   C2  S-1: posted 4000; S: only an opening balance (30000)  -> this 0, last 4000, lapsed true (the opening balance
--       must not make it look active)
--   C3  S-1: only an opening balance (20000)                   -> this 0, last 0, lapsed false (it must not look lapsed)
--   C4  S: posted 6000;  C5 S: posted 100
--   1  admin: C1..C5 present with the exact cents above (this, last, lapsed)
--   2  the rep: exactly C1, C2, C3 (not C4 or C5), same figures
--   3  p_season = S-1 and S+1 move the windows (the text argument is cast to a season); lapsed follows
--   4  refused PURCHASE_INTELLIGENCE_ACCESS_DENIED: a driver, an inactive rep (deactivated in an undone sub-block),
--      an id with no profile, a caller with no sign-in
--   5  grants: authenticated yes; anon no
-- Not applicable: idempotency (read-only). Not run here: invoice types other than the four used.
-- Opening-balance invoices are written the way record_opening_balance writes them (draft insert under the
-- crx.m14_opening_balance_insert marker, as the owner) but with an explicit invoice number, because the RPC would
-- draw a real invoice number from a sequence that a rollback does not return. The post is a direct status update.
--
-- HOW TO RUN: execute this whole file as ONE statement. It ALWAYS ends with RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK',
-- so nothing persists. Any other error is a failure.
-- ============================================================================

DO $smoke$
DECLARE
  v_sfx text := substr(md5(random()::text), 1, 8);
  v_today date := (now() AT TIME ZONE 'America/Chicago')::date;
  v_season integer := public.current_season();
  v_admin uuid;
  v_rep uuid;
  v_driver uuid;
  v_ghost uuid := gen_random_uuid();
  v_c1 uuid;
  v_c2 uuid;
  v_c3 uuid;
  v_c4 uuid;
  v_c5 uuid;
  v_inv uuid;
  v_err text;
  v_row record;
  v_n int;
BEGIN
  IF to_regprocedure('public.get_rep_customer_purchase_flags(text)') IS NULL THEN
    RAISE EXCEPTION 'SMOKE_SETUP: get_rep_customer_purchase_flags does not exist';
  END IF;
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'SMOKE_SETUP: must run as postgres (the opening-balance guard accepts only the owner); running as %', current_user;
  END IF;
  SELECT id INTO v_admin FROM public.profiles WHERE role = 'admin' AND is_active ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_rep FROM public.profiles WHERE role = 'sales_rep' AND is_active ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_driver FROM public.profiles WHERE role = 'driver' AND is_active ORDER BY created_at, id LIMIT 1;
  IF v_admin IS NULL OR v_rep IS NULL OR v_driver IS NULL THEN
    RAISE EXCEPTION 'SMOKE_SETUP: needs an active admin, sales rep and driver';
  END IF;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  -- M7: the invoices below are dated today. If that month is closed, open it inside this rolled-back transaction.
  UPDATE public.accounting_periods SET status = 'open'
   WHERE status = 'closed' AND period_end >= v_today AND period_start <= v_today;

  INSERT INTO public.customers (farm_name, assigned_sales_rep, is_active) VALUES ('[SMOKE] PF C1 ' || v_sfx, v_rep, true) RETURNING id INTO v_c1;
  INSERT INTO public.customers (farm_name, assigned_sales_rep, is_active) VALUES ('[SMOKE] PF C2 ' || v_sfx, v_rep, true) RETURNING id INTO v_c2;
  INSERT INTO public.customers (farm_name, assigned_sales_rep, is_active) VALUES ('[SMOKE] PF C3 ' || v_sfx, v_rep, true) RETURNING id INTO v_c3;
  INSERT INTO public.customers (farm_name, assigned_sales_rep, is_active) VALUES ('[SMOKE] PF C4 ' || v_sfx, NULL, true) RETURNING id INTO v_c4;
  INSERT INTO public.customers (farm_name, assigned_sales_rep, is_active) VALUES ('[SMOKE] PF C5 ' || v_sfx, v_admin, true) RETURNING id INTO v_c5;

  -- ---- C1 ----
  INSERT INTO public.invoices (invoice_number, customer_id, invoice_type, status, season, invoice_date, total_amount_cents, created_by, salesman_id)
  VALUES ('[SMOKE]-PF-C1A-' || v_sfx, v_c1, 'chemical_sale', 'draft', v_season, v_today, 10000, v_admin, v_admin) RETURNING id INTO v_inv;
  UPDATE public.invoices SET status = 'posted', posted_at = now() WHERE id = v_inv;

  INSERT INTO public.invoices (invoice_number, customer_id, invoice_type, status, season, invoice_date, total_amount_cents, paid_amount_cents, created_by, salesman_id)
  VALUES ('[SMOKE]-PF-C1B-' || v_sfx, v_c1, 'chemical_sale', 'draft', v_season, v_today, 2500, 2500, v_admin, v_admin) RETURNING id INTO v_inv;
  UPDATE public.invoices SET status = 'posted', posted_at = now() WHERE id = v_inv;
  UPDATE public.invoices SET status = 'paid' WHERE id = v_inv;

  INSERT INTO public.invoices (invoice_number, customer_id, invoice_type, status, season, invoice_date, due_date, total_amount_cents, created_by, salesman_id)
  VALUES ('[SMOKE]-PF-C1C-' || v_sfx, v_c1, 'chemical_sale', 'draft', v_season - 1, v_today, v_today - 45, 7000, v_admin, v_admin) RETURNING id INTO v_inv;
  UPDATE public.invoices SET status = 'posted', posted_at = now() WHERE id = v_inv;
  UPDATE public.invoices SET status = 'overdue' WHERE id = v_inv;

  INSERT INTO public.invoices (invoice_number, customer_id, invoice_type, status, season, invoice_date, total_amount_cents, created_by, salesman_id)
  VALUES ('[SMOKE]-PF-C1D-' || v_sfx, v_c1, 'credit_memo', 'draft', v_season, v_today, -3000, v_admin, v_admin) RETURNING id INTO v_inv;
  UPDATE public.invoices SET status = 'posted', posted_at = now() WHERE id = v_inv;

  PERFORM set_config('crx.m14_opening_balance_insert', v_c1::text, true);
  INSERT INTO public.invoices (invoice_number, customer_id, invoice_type, status, season, invoice_date, due_date, due_date_is_custom, total_amount_cents, created_by, salesman_id)
  VALUES ('[SMOKE]-PF-C1E-' || v_sfx, v_c1, 'opening_balance', 'draft', v_season, v_today, v_today, true, 50000, v_admin, NULL) RETURNING id INTO v_inv;
  PERFORM set_config('crx.m14_opening_balance_insert', '', true);
  UPDATE public.invoices SET status = 'posted', posted_at = now() WHERE id = v_inv;

  INSERT INTO public.invoices (invoice_number, customer_id, invoice_type, status, season, invoice_date, total_amount_cents, created_by, salesman_id)
  VALUES ('[SMOKE]-PF-C1F-' || v_sfx, v_c1, 'chemical_sale', 'draft', v_season, v_today, 99900, v_admin, v_admin);

  INSERT INTO public.invoices (invoice_number, customer_id, invoice_type, status, season, invoice_date, total_amount_cents, created_by, salesman_id)
  VALUES ('[SMOKE]-PF-C1G-' || v_sfx, v_c1, 'chemical_sale', 'draft', v_season, v_today, 88800, v_admin, v_admin) RETURNING id INTO v_inv;
  UPDATE public.invoices SET status = 'posted', posted_at = now() WHERE id = v_inv;
  UPDATE public.invoices SET deleted_at = now() WHERE id = v_inv;

  -- ---- C2 ----
  INSERT INTO public.invoices (invoice_number, customer_id, invoice_type, status, season, invoice_date, total_amount_cents, created_by, salesman_id)
  VALUES ('[SMOKE]-PF-C2A-' || v_sfx, v_c2, 'chemical_sale', 'draft', v_season - 1, v_today, 4000, v_admin, v_admin) RETURNING id INTO v_inv;
  UPDATE public.invoices SET status = 'posted', posted_at = now() WHERE id = v_inv;

  PERFORM set_config('crx.m14_opening_balance_insert', v_c2::text, true);
  INSERT INTO public.invoices (invoice_number, customer_id, invoice_type, status, season, invoice_date, due_date, due_date_is_custom, total_amount_cents, created_by, salesman_id)
  VALUES ('[SMOKE]-PF-C2B-' || v_sfx, v_c2, 'opening_balance', 'draft', v_season, v_today, v_today, true, 30000, v_admin, NULL) RETURNING id INTO v_inv;
  PERFORM set_config('crx.m14_opening_balance_insert', '', true);
  UPDATE public.invoices SET status = 'posted', posted_at = now() WHERE id = v_inv;

  -- ---- C3 ----
  PERFORM set_config('crx.m14_opening_balance_insert', v_c3::text, true);
  INSERT INTO public.invoices (invoice_number, customer_id, invoice_type, status, season, invoice_date, due_date, due_date_is_custom, total_amount_cents, created_by, salesman_id)
  VALUES ('[SMOKE]-PF-C3A-' || v_sfx, v_c3, 'opening_balance', 'draft', v_season - 1, v_today, v_today, true, 20000, v_admin, NULL) RETURNING id INTO v_inv;
  PERFORM set_config('crx.m14_opening_balance_insert', '', true);
  UPDATE public.invoices SET status = 'posted', posted_at = now() WHERE id = v_inv;

  -- ---- C4, C5 ----
  INSERT INTO public.invoices (invoice_number, customer_id, invoice_type, status, season, invoice_date, total_amount_cents, created_by, salesman_id)
  VALUES ('[SMOKE]-PF-C4A-' || v_sfx, v_c4, 'chemical_sale', 'draft', v_season, v_today, 6000, v_admin, v_admin) RETURNING id INTO v_inv;
  UPDATE public.invoices SET status = 'posted', posted_at = now() WHERE id = v_inv;
  INSERT INTO public.invoices (invoice_number, customer_id, invoice_type, status, season, invoice_date, total_amount_cents, created_by, salesman_id)
  VALUES ('[SMOKE]-PF-C5A-' || v_sfx, v_c5, 'chemical_sale', 'draft', v_season, v_today, 100, v_admin, v_admin) RETURNING id INTO v_inv;
  UPDATE public.invoices SET status = 'posted', posted_at = now() WHERE id = v_inv;

  IF (SELECT count(*) FROM public.invoices WHERE customer_id IN (v_c1, v_c2, v_c3, v_c4, v_c5) AND invoice_type = 'opening_balance' AND status = 'posted') <> 3
     OR (SELECT count(*) FROM public.invoices WHERE customer_id IN (v_c1, v_c2, v_c3, v_c4, v_c5) AND status IN ('posted', 'paid', 'overdue') AND deleted_at IS NULL) <> 10 THEN
    RAISE EXCEPTION 'SMOKE_SETUP: the fixture invoices are not in the expected states';
  END IF;

  -- 1. Admin: all five customers, exact cents.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  SELECT count(*) INTO v_n FROM public.get_rep_customer_purchase_flags(NULL) f WHERE f.customer_id IN (v_c1, v_c2, v_c3, v_c4, v_c5);
  IF v_n <> 5 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (1) admin sees % of the 5 fixture customers', v_n;
  END IF;
  SELECT * INTO v_row FROM public.get_rep_customer_purchase_flags(NULL) f WHERE f.customer_id = v_c1;
  IF v_row.this_season_cents IS DISTINCT FROM 12500 OR v_row.last_season_cents IS DISTINCT FROM 7000 OR v_row.lapsed IS DISTINCT FROM false
     OR v_row.farm_name IS DISTINCT FROM '[SMOKE] PF C1 ' || v_sfx THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (1) C1 expected 12500 / 7000 / not lapsed (a credit memo, an opening balance, a draft and a deleted invoice must not count), got % / % / % / %',
      v_row.this_season_cents, v_row.last_season_cents, v_row.lapsed, v_row.farm_name;
  END IF;
  SELECT * INTO v_row FROM public.get_rep_customer_purchase_flags(NULL) f WHERE f.customer_id = v_c2;
  IF v_row.this_season_cents IS DISTINCT FROM 0 OR v_row.last_season_cents IS DISTINCT FROM 4000 OR v_row.lapsed IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (1) C2 expected 0 / 4000 / lapsed (an opening balance this season must not count as buying), got % / % / %',
      v_row.this_season_cents, v_row.last_season_cents, v_row.lapsed;
  END IF;
  SELECT * INTO v_row FROM public.get_rep_customer_purchase_flags(NULL) f WHERE f.customer_id = v_c3;
  IF v_row.this_season_cents IS DISTINCT FROM 0 OR v_row.last_season_cents IS DISTINCT FROM 0 OR v_row.lapsed IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (1) C3 expected 0 / 0 / not lapsed (an opening balance last season must not count), got % / % / %',
      v_row.this_season_cents, v_row.last_season_cents, v_row.lapsed;
  END IF;
  SELECT * INTO v_row FROM public.get_rep_customer_purchase_flags(NULL) f WHERE f.customer_id = v_c4;
  IF v_row.this_season_cents IS DISTINCT FROM 6000 OR v_row.last_season_cents IS DISTINCT FROM 0 OR v_row.lapsed IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (1) C4 expected 6000 / 0 / not lapsed, got % / % / %', v_row.this_season_cents, v_row.last_season_cents, v_row.lapsed;
  END IF;
  SELECT * INTO v_row FROM public.get_rep_customer_purchase_flags(NULL) f WHERE f.customer_id = v_c5;
  IF v_row.this_season_cents IS DISTINCT FROM 100 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (1) C5 expected 100, got %', v_row.this_season_cents;
  END IF;

  -- 2. The rep: own customers only, same figures.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  SELECT count(*) INTO v_n FROM public.get_rep_customer_purchase_flags(NULL) f WHERE f.customer_id IN (v_c1, v_c2, v_c3, v_c4, v_c5);
  IF v_n <> 3 OR EXISTS (SELECT 1 FROM public.get_rep_customer_purchase_flags(NULL) f WHERE f.customer_id IN (v_c4, v_c5)) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (2) the rep sees % of the 5 fixture customers (expected only C1, C2, C3)', v_n;
  END IF;
  SELECT * INTO v_row FROM public.get_rep_customer_purchase_flags(NULL) f WHERE f.customer_id = v_c1;
  IF v_row.this_season_cents IS DISTINCT FROM 12500 OR v_row.last_season_cents IS DISTINCT FROM 7000 OR v_row.lapsed IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (2) rep C1 got % / % / %', v_row.this_season_cents, v_row.last_season_cents, v_row.lapsed;
  END IF;
  SELECT * INTO v_row FROM public.get_rep_customer_purchase_flags(NULL) f WHERE f.customer_id = v_c2;
  IF v_row.lapsed IS DISTINCT FROM true OR v_row.last_season_cents IS DISTINCT FROM 4000 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (2) rep C2 got % / %', v_row.last_season_cents, v_row.lapsed;
  END IF;

  -- 3. An explicit season (text) moves both windows. Admin, S-1: C1 this 7000 / last 0; C2 this 4000 / last 0 / not lapsed;
  --    C3 this 0 (opening balance left out). S+1: C1 this 0 / last 12500 -> lapsed; C2 last 0 (opening balance left out) -> not lapsed.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  SELECT * INTO v_row FROM public.get_rep_customer_purchase_flags((v_season - 1)::text) f WHERE f.customer_id = v_c1;
  IF v_row.this_season_cents IS DISTINCT FROM 7000 OR v_row.last_season_cents IS DISTINCT FROM 0 OR v_row.lapsed IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (3) season S-1, C1 expected 7000 / 0 / not lapsed, got % / % / %', v_row.this_season_cents, v_row.last_season_cents, v_row.lapsed;
  END IF;
  SELECT * INTO v_row FROM public.get_rep_customer_purchase_flags((v_season - 1)::text) f WHERE f.customer_id = v_c2;
  IF v_row.this_season_cents IS DISTINCT FROM 4000 OR v_row.last_season_cents IS DISTINCT FROM 0 OR v_row.lapsed IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (3) season S-1, C2 expected 4000 / 0 / not lapsed, got % / % / %', v_row.this_season_cents, v_row.last_season_cents, v_row.lapsed;
  END IF;
  SELECT * INTO v_row FROM public.get_rep_customer_purchase_flags((v_season - 1)::text) f WHERE f.customer_id = v_c3;
  IF v_row.this_season_cents IS DISTINCT FROM 0 OR v_row.lapsed IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (3) season S-1, C3 expected 0 / not lapsed, got % / %', v_row.this_season_cents, v_row.lapsed;
  END IF;
  SELECT * INTO v_row FROM public.get_rep_customer_purchase_flags((v_season + 1)::text) f WHERE f.customer_id = v_c1;
  IF v_row.this_season_cents IS DISTINCT FROM 0 OR v_row.last_season_cents IS DISTINCT FROM 12500 OR v_row.lapsed IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (3) season S+1, C1 expected 0 / 12500 / lapsed, got % / % / %', v_row.this_season_cents, v_row.last_season_cents, v_row.lapsed;
  END IF;
  SELECT * INTO v_row FROM public.get_rep_customer_purchase_flags((v_season + 1)::text) f WHERE f.customer_id = v_c2;
  IF v_row.last_season_cents IS DISTINCT FROM 0 OR v_row.lapsed IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (3) season S+1, C2 expected last 0 / not lapsed (opening balance left out), got % / %', v_row.last_season_cents, v_row.lapsed;
  END IF;

  -- 4a. A driver is refused.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_driver, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_driver::text, true);
  v_err := NULL;
  BEGIN
    PERFORM count(*) FROM public.get_rep_customer_purchase_flags(NULL);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'PURCHASE_INTELLIGENCE_ACCESS_DENIED%' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (4) a driver was not refused PURCHASE_INTELLIGENCE_ACCESS_DENIED: %', v_err;
  END IF;
  -- 4b. An id with no profile.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_ghost, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_ghost::text, true);
  v_err := NULL;
  BEGIN
    PERFORM count(*) FROM public.get_rep_customer_purchase_flags(NULL);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'PURCHASE_INTELLIGENCE_ACCESS_DENIED%' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (4) an id with no profile was not refused PURCHASE_INTELLIGENCE_ACCESS_DENIED: %', v_err;
  END IF;
  -- 4c. No sign-in.
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  v_err := NULL;
  BEGIN
    PERFORM count(*) FROM public.get_rep_customer_purchase_flags(NULL);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'PURCHASE_INTELLIGENCE_ACCESS_DENIED%' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (4) a caller with no sign-in was not refused PURCHASE_INTELLIGENCE_ACCESS_DENIED: %', v_err;
  END IF;
  -- 4d. An inactive rep (deactivated here, then undone).
  BEGIN
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
    UPDATE public.profiles SET is_active = false WHERE id = v_rep;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
    v_err := NULL;
    BEGIN
      PERFORM count(*) FROM public.get_rep_customer_purchase_flags(NULL);
    EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
    END;
    IF v_err IS NULL OR v_err NOT LIKE 'PURCHASE_INTELLIGENCE_ACCESS_DENIED%' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: (4) an inactive rep was not refused PURCHASE_INTELLIGENCE_ACCESS_DENIED: %', v_err;
    END IF;
    RAISE EXCEPTION 'PF_UNDO';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'PF_UNDO' THEN RAISE; END IF;
  END;

  -- 5. Grants.
  IF NOT has_function_privilege('authenticated', 'public.get_rep_customer_purchase_flags(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (5) authenticated cannot execute get_rep_customer_purchase_flags';
  END IF;
  IF has_function_privilege('anon', 'public.get_rep_customer_purchase_flags(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (5) anon can execute get_rep_customer_purchase_flags';
  END IF;

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK';
END;
$smoke$;
