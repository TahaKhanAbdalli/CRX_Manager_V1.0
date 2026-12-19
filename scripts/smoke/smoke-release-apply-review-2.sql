-- 20270429090000 (release v0.5.0 apply review 2). Invented customer and unit names, a real active admin. Terminal rollback.
-- H1: the Record Anyway token is keyed by the server-only secret: no API role can read the key, a missing method is
--     refused, a changed save or a changed match set needs a fresh confirmation, a valid override writes both audit
--     entries (financial_audit_log and activity_feed), and a token issued under
--     one key is refused once the key changes (the warning is raised again with a new token), and the new token saves.
-- H2: the receipt lock triggers are on allocation_sets, prepay_credits and money_reversals (the two-session wait is
--     proved by scripts/smoke/prove-receipt-lock-serializes-local.sh).
-- H3: a negative, NaN or Infinity conversion factor is refused.
DO $smoke$
DECLARE
  v_actor uuid;
  v_customer uuid := gen_random_uuid();
  v_key text := gen_random_uuid()::text;
  v_detail text;
  v_token text;
  v_token2 text;
  v_token3 text;
  v_key_c text := gen_random_uuid()::text;
  v_date date;
  v_result jsonb;
  v_factor numeric;
  v_role text;
BEGIN
  SELECT id INTO v_actor FROM public.profiles WHERE role = 'admin' AND is_active ORDER BY created_at, id LIMIT 1;
  IF v_actor IS NULL THEN RAISE EXCEPTION 'SMOKE_FAIL: active admin required'; END IF;

  -- H1: no API role can read the key.
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF has_table_privilege(v_role, 'crx_private.receipt_confirmation_key_20261215', 'SELECT')
       OR has_schema_privilege(v_role, 'crx_private', 'USAGE') THEN
      RAISE EXCEPTION 'SMOKE_FAIL: % can reach the confirmation key', v_role;
    END IF;
  END LOOP;
  -- The weekly backup copies every public table into the admin-readable backup_snapshots: the key must not be one.
  IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'receipt_confirmation_key%') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the confirmation key is in public, so the weekly backup would copy it';
  END IF;

  INSERT INTO public.customers (id, farm_name, is_active)
  VALUES (v_customer, 'Invented Keyed Token Farm ' || v_customer, true);
  PERFORM set_config('request.jwt.claim.sub', v_actor::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_actor, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM count(*) FROM crx_private.receipt_confirmation_key_20261215;
    RAISE EXCEPTION 'SMOKE_FAIL: a signed-in user read the confirmation key';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  v_result := public.allocate_payment(v_customer, 10007, 'ach', 'KEY-1', p_idempotency_key => gen_random_uuid()::text);
  BEGIN
    PERFORM public.allocate_payment(v_customer, 10007, 'ach', 'KEY-1', p_idempotency_key => v_key);
    RAISE EXCEPTION 'SMOKE_FAIL: duplicate ACH saved without a warning';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    v_token := v_detail::jsonb->>'match_token';
  END;
  -- 20270429140000 (v0.5.0 apply review 8, H2) prefixes a 32-hex random nonce to the 64-hex HMAC.
  IF v_token !~ '^([0-9a-f]{32})?[0-9a-f]{64}$' THEN RAISE EXCEPTION 'SMOKE_FAIL: no keyed token returned'; END IF;

  -- Rotate the key: the earlier token no longer confirms anything.
  RESET ROLE;
  UPDATE crx_private.receipt_confirmation_key_20261215 SET key = extensions.gen_random_bytes(32) WHERE id;
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.allocate_payment(v_customer, 10007, 'ach', 'KEY-1',
      p_payment_date => (v_detail::jsonb->>'effective_payment_date')::date,
      p_idempotency_key => v_key, p_confirm_duplicate_token => v_token);
    RAISE EXCEPTION 'SMOKE_FAIL: a token from another key confirmed the duplicate';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    v_token2 := v_detail::jsonb->>'match_token';
  END;
  IF v_token2 IS NULL OR v_token2 = v_token THEN RAISE EXCEPTION 'SMOKE_FAIL: the new key gave no new token'; END IF;
  v_date := (v_detail::jsonb->>'effective_payment_date')::date;

  -- A missing method is refused before any confirmation is weighed.
  BEGIN
    PERFORM public.allocate_payment(v_customer, 10007, NULL, 'KEY-1', p_payment_date => v_date,
      p_idempotency_key => v_key, p_confirm_duplicate_token => v_token2);
    RAISE EXCEPTION 'SMOKE_FAIL: a payment with no method saved';
  EXCEPTION WHEN SQLSTATE '22023' THEN
    IF SQLERRM NOT LIKE 'PAYMENT_METHOD_REQUIRED:%' THEN RAISE; END IF;
  END;

  -- A changed save (different notes) needs a fresh confirmation.
  BEGIN
    PERFORM public.allocate_payment(v_customer, 10007, 'ach', 'KEY-1', p_payment_date => v_date,
      p_notes => 'changed after the warning', p_idempotency_key => v_key, p_confirm_duplicate_token => v_token2);
    RAISE EXCEPTION 'SMOKE_FAIL: a token confirmed a changed save';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
  END;

  -- A changed match set needs a fresh confirmation: another matching payment is confirmed and saved first.
  BEGIN
    PERFORM public.allocate_payment(v_customer, 10007, 'ach', 'KEY-1', p_idempotency_key => v_key_c);
    RAISE EXCEPTION 'SMOKE_FAIL: third matching payment saved without a warning';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
  END;
  PERFORM public.allocate_payment(v_customer, 10007, 'ach', 'KEY-1',
    p_payment_date => (v_detail::jsonb->>'effective_payment_date')::date,
    p_idempotency_key => v_key_c, p_confirm_duplicate_token => v_detail::jsonb->>'match_token');
  BEGIN
    PERFORM public.allocate_payment(v_customer, 10007, 'ach', 'KEY-1', p_payment_date => v_date,
      p_idempotency_key => v_key, p_confirm_duplicate_token => v_token2);
    RAISE EXCEPTION 'SMOKE_FAIL: a token confirmed a match set that has since changed';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    v_token3 := v_detail::jsonb->>'match_token';
  END;
  IF v_token3 IS NULL OR v_token3 = v_token2 THEN RAISE EXCEPTION 'SMOKE_FAIL: the new match set gave no new token'; END IF;

  -- The fresh token saves, and both audit entries are written.
  v_result := public.allocate_payment(v_customer, 10007, 'ach', 'KEY-1', p_payment_date => v_date,
    p_idempotency_key => v_key, p_confirm_duplicate_token => v_token3);
  RESET ROLE;
  IF v_result->>'success' IS DISTINCT FROM 'true'
     OR (SELECT count(*) FROM public.allocation_sets WHERE customer_id = v_customer) <> 3 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the current token did not record the confirmed duplicate';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.financial_audit_log
                  WHERE entity_type = 'allocation_set' AND entity_id = (v_result->>'allocation_set_id')::uuid
                    AND new_values->>'duplicate_check_override' = 'true'
                    AND jsonb_array_length(new_values->'matched_receipts') = 2)
     OR NOT EXISTS (SELECT 1 FROM public.activity_feed
                     WHERE event_type = 'duplicate_check_recorded_anyway'
                       AND related_entity_id = (v_result->>'allocation_set_id')::uuid) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the confirmed duplicate is missing an audit entry';
  END IF;

  -- H2: the lock triggers are in place.
  IF (SELECT count(*) FROM pg_trigger WHERE tgname = 'a_lock_receipt_customer' AND tgenabled = 'O'
        AND tgrelid IN ('public.allocation_sets'::regclass, 'public.prepay_credits'::regclass, 'public.money_reversals'::regclass)) <> 3 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: receipt lock triggers missing';
  END IF;

  -- H3: non-finite or negative factors are refused.
  FOREACH v_factor IN ARRAY ARRAY['NaN'::numeric, 'Infinity'::numeric, -1::numeric] LOOP
    BEGIN
      INSERT INTO public.unit_conversions (unit, factor_oz, unit_type)
      VALUES ('smoke-unit-' || gen_random_uuid(), v_factor, 'liquid');
      RAISE EXCEPTION 'SMOKE_FAIL: conversion factor % saved', v_factor;
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END LOOP;

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK: keyed Record Anyway token, receipt lock triggers, finite conversion factors';
END;
$smoke$;
