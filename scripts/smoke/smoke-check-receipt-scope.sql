-- #3559. Both writers reach _check_duplicate_receipt_20261213 under the same customer lock.
DO $smoke$
DECLARE
  v_actor uuid;
  v_second_key text := gen_random_uuid()::text;
  v_bound_day date;
  v_ach_key text := gen_random_uuid()::text;
  v_customer uuid := gen_random_uuid();
  v_key text := gen_random_uuid()::text;
  v_split_key text := gen_random_uuid()::text;
  v_detail text;
  v_token text;
  v_split_token text;
  v_result jsonb;
  v_replay jsonb;
  v_today date := (now() AT TIME ZONE 'America/Chicago')::date;
BEGIN
  -- Under SET LOCAL ROLE postgres the signup trigger ignores role metadata.
  SELECT id INTO v_actor FROM public.profiles WHERE role = 'admin' AND is_active ORDER BY created_at, id LIMIT 1;
  IF v_actor IS NULL THEN RAISE EXCEPTION 'SMOKE_FAIL: active admin required'; END IF;
  INSERT INTO public.customers (id, farm_name, is_active)
  VALUES (v_customer, 'Invented Receipt Farm ' || v_customer, true);
  PERFORM set_config('request.jwt.claim.sub', v_actor::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_actor, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;

  v_result := public.allocate_payment(v_customer, 10001, 'ach', '78251', p_idempotency_key => v_ach_key);
  v_replay := public.allocate_payment(v_customer, 10001, 'ach', '78251', p_idempotency_key => v_ach_key);
  IF v_result->>'success' IS DISTINCT FROM 'true' OR v_result->>'allocation_set_id' IS NULL
     OR v_replay IS DISTINCT FROM v_result
     OR (SELECT count(*) FROM public.allocation_sets WHERE customer_id = v_customer) <> 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: ACH retry must return the original receipt with one allocation set';
  END IF;
  -- A lost reply followed by a new key must warn before creating another receipt or credit.
  BEGIN
    PERFORM public.allocate_payment(v_customer, 10001, 'ach', '78251', p_idempotency_key => v_second_key);
    RAISE EXCEPTION 'SMOKE_FAIL: duplicate ACH saved';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%payment%reference number%' THEN RAISE; END IF;
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    v_token := v_detail::jsonb->>'match_token';
    v_bound_day := (v_detail::jsonb->>'effective_payment_date')::date;
    IF nullif(v_token, '') IS NULL OR v_detail::jsonb->>'match_count' IS DISTINCT FROM '1'
       OR v_bound_day IS DISTINCT FROM v_today THEN
      RAISE EXCEPTION 'SMOKE_FAIL: expected one matching payment, token and Chicago day';
    END IF;
  END;
  RESET ROLE;
  IF (SELECT count(*) FROM public.allocation_sets WHERE customer_id = v_customer) <> 1
     OR (SELECT prepay_balance_cents FROM public.customers WHERE id = v_customer) IS DISTINCT FROM 10001
     OR EXISTS (SELECT FROM public.idempotency_keys WHERE idempotency_key = v_second_key) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: ACH refusal wrote a receipt, credit or retry key';
  END IF;
  SET LOCAL ROLE authenticated;
  v_result := public.allocate_payment(v_customer, 10001, 'ach', '78251', p_payment_date => v_bound_day,
    p_idempotency_key => v_second_key, p_confirm_duplicate_token => v_token);
  v_replay := public.allocate_payment(v_customer, 10001, 'ach', '78251', p_payment_date => v_bound_day,
    p_idempotency_key => v_second_key, p_confirm_duplicate_token => v_token);
  IF v_result->>'success' IS DISTINCT FROM 'true' OR v_replay IS DISTINCT FROM v_result
     OR (SELECT count(*) FROM public.allocation_sets WHERE customer_id = v_customer) <> 2 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: ACH confirmation and replay must leave exactly two receipts';
  END IF;

  -- Earlier ACH rows must not block a check or inflate its match count.
  PERFORM public.allocate_payment(v_customer, 10001, 'check', '78251', p_idempotency_key => gen_random_uuid()::text);
  BEGIN
    PERFORM public.allocate_payment(v_customer, 10001, 'check', '#78251', p_idempotency_key => v_key);
    RAISE EXCEPTION 'SMOKE_FAIL: duplicate payment saved';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    v_token := v_detail::jsonb->>'match_token';
    IF nullif(v_token, '') IS NULL OR v_detail::jsonb->>'match_count' IS DISTINCT FROM '1' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: expected one matching check and a token';
    END IF;
  END;
  BEGIN
    PERFORM public.allocate_payment(v_customer, 10001, 'check', '#78251',
      p_idempotency_key => gen_random_uuid()::text, p_confirm_duplicate_token => v_token);
    RAISE EXCEPTION 'SMOKE_FAIL: confirmation transferred to another key';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    IF coalesce(v_detail::jsonb->>'match_token', '') IN ('', v_token) THEN
      RAISE EXCEPTION 'SMOKE_FAIL: key change needs a fresh token';
    END IF;
  END;

  BEGIN
    PERFORM public.create_prepay_check_splits(v_customer, '78251', '[{"amount_cents":10001}]', v_actor, v_split_key, 10001);
    RAISE EXCEPTION 'SMOKE_FAIL: duplicate prepay saved';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    v_split_token := v_detail::jsonb->>'match_token';
    IF nullif(v_split_token, '') IS NULL THEN RAISE EXCEPTION 'SMOKE_FAIL: missing prepay token'; END IF;
  END;
  BEGIN
    PERFORM public.create_prepay_check_splits(v_customer, '78251', '[{"amount_cents":6000},{"amount_cents":4001}]',
      v_actor, v_split_key, 10001, v_split_token);
    RAISE EXCEPTION 'SMOKE_FAIL: confirmation transferred to edited splits';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    IF coalesce(v_detail::jsonb->>'match_token', '') IN ('', v_split_token) THEN
      RAISE EXCEPTION 'SMOKE_FAIL: changed splits need a fresh token';
    END IF;
  END;

  -- The payment screens make the first attempt day explicit on confirmation.
  v_result := public.allocate_payment(v_customer, 10001, 'check', '#78251',
    p_payment_date => v_today, p_idempotency_key => v_key, p_confirm_duplicate_token => v_token);
  v_replay := public.allocate_payment(v_customer, 10001, 'check', '#78251',
    p_payment_date => v_today, p_idempotency_key => v_key, p_confirm_duplicate_token => v_token);
  RESET ROLE;
  IF v_result->>'success' IS DISTINCT FROM 'true' OR v_replay IS DISTINCT FROM v_result
     OR (SELECT count(*) FROM public.allocation_sets WHERE customer_id = v_customer AND payment_method = 'ach') <> 2
     OR (SELECT count(*) FROM public.allocation_sets WHERE customer_id = v_customer AND payment_method = 'check') <> 2
     OR EXISTS (SELECT FROM public.prepay_credits WHERE customer_id = v_customer AND source_type = 'check') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: receipt or replay count';
  END IF;
  IF (SELECT count(*) FROM public.activity_feed WHERE customer_id = v_customer
        AND event_type = 'duplicate_check_recorded_anyway' AND performed_by = v_actor) <> 2
     OR (SELECT count(*) FROM public.financial_audit_log WHERE entity_id IN
           (SELECT id FROM public.allocation_sets WHERE customer_id = v_customer AND payment_method = 'ach')
        AND operation_type = 'payment_allocated' AND new_values->>'duplicate_check_override' = 'true') <> 1
     OR (SELECT count(*) FROM public.financial_audit_log WHERE entity_id = (v_result->>'allocation_set_id')::uuid
        AND operation_type = 'payment_allocated' AND new_values->>'duplicate_check_override' = 'true') <> 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: expected one override per confirmed payment';
  END IF;

  SET LOCAL ROLE authenticated;
  PERFORM public.allocate_payment(v_customer, 10002, 'ach', '78251', p_idempotency_key => gen_random_uuid()::text);
  PERFORM public.allocate_payment(v_customer, 10001, 'ach', '  ', p_idempotency_key => gen_random_uuid()::text);
  PERFORM public.allocate_payment(v_customer, 10001, 'ach', '  ', p_idempotency_key => gen_random_uuid()::text);
  PERFORM public.allocate_payment(v_customer, 10001, 'ach', NULL, p_idempotency_key => gen_random_uuid()::text);
  PERFORM public.allocate_payment(v_customer, 10001, 'ach', NULL, p_idempotency_key => gen_random_uuid()::text);
  -- Check first, then ACH. Punctuation matters for non-checks, surrounding whitespace and case do not.
  PERFORM public.allocate_payment(v_customer, 10001, 'check', 'Bank-42', p_idempotency_key => gen_random_uuid()::text);
  PERFORM public.allocate_payment(v_customer, 10001, 'ach', 'Bank-42', p_idempotency_key => gen_random_uuid()::text);
  PERFORM public.allocate_payment(v_customer, 10001, 'ach', 'Bank42', p_idempotency_key => gen_random_uuid()::text);
  BEGIN
    PERFORM public.allocate_payment(v_customer, 10001, 'wire', E'  BANK-42\t', p_idempotency_key => gen_random_uuid()::text);
    RAISE EXCEPTION 'SMOKE_FAIL: wire over matching ACH saved';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    IF v_detail::jsonb->>'match_count' IS DISTINCT FROM '1' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: wire must match only the hyphenated ACH';
    END IF;
  END;
  RESET ROLE;
  IF (SELECT count(*) FROM public.allocation_sets WHERE customer_id = v_customer) <> 12 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: expected all distinct and blank payments';
  END IF;
  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK';
END;
$smoke$;
