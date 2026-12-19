-- 20270429020000 (release v0.5.0 apply review H2, Mason 2026-12-14): every receipt names a known payment method.
-- Invented customer, a real active admin. A payment with no method, a blank method or an unknown method is refused
-- PAYMENT_METHOD_REQUIRED (22023) with no receipt, credit or retry key written, even when its reference and amount
-- match an earlier payment; each listed method still saves; a prepay check split still saves. Terminal rollback.
DO $smoke$
DECLARE
  v_actor uuid;
  v_customer uuid := gen_random_uuid();
  v_key text;
  v_method text;
  v_result jsonb;
BEGIN
  SELECT id INTO v_actor FROM public.profiles WHERE role = 'admin' AND is_active ORDER BY created_at, id LIMIT 1;
  IF v_actor IS NULL THEN RAISE EXCEPTION 'SMOKE_FAIL: active admin required'; END IF;
  INSERT INTO public.customers (id, farm_name, is_active)
  VALUES (v_customer, 'Invented Method Farm ' || v_customer, true);
  PERFORM set_config('request.jwt.claim.sub', v_actor::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_actor, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;

  -- An earlier ACH with the same reference and amount, so a method-less save would otherwise have hidden a duplicate.
  v_result := public.allocate_payment(v_customer, 10003, 'ach', 'M-77', p_idempotency_key => gen_random_uuid()::text);
  IF v_result->>'success' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'SMOKE_FAIL: ACH did not save'; END IF;

  FOREACH v_method IN ARRAY ARRAY[NULL, '', 'bitcoin', 'ACH']::text[] LOOP
    v_key := gen_random_uuid()::text;
    BEGIN
      PERFORM public.allocate_payment(v_customer, 10003, v_method, 'M-77', p_idempotency_key => v_key);
      RAISE EXCEPTION 'SMOKE_FAIL: payment with method % saved', COALESCE(v_method, 'NULL');
    EXCEPTION WHEN SQLSTATE '22023' THEN
      IF SQLERRM NOT LIKE 'PAYMENT_METHOD_REQUIRED:%' THEN RAISE; END IF;
    END;
    RESET ROLE;
    IF EXISTS (SELECT FROM public.idempotency_keys WHERE idempotency_key = v_key) THEN
      RAISE EXCEPTION 'SMOKE_FAIL: refused method % left a retry key', COALESCE(v_method, 'NULL');
    END IF;
    SET LOCAL ROLE authenticated;
  END LOOP;

  -- Without a retry key too.
  BEGIN
    PERFORM public.allocate_payment(v_customer, 10003, NULL, 'M-78');
    RAISE EXCEPTION 'SMOKE_FAIL: keyless payment with no method saved';
  EXCEPTION WHEN SQLSTATE '22023' THEN
    IF SQLERRM NOT LIKE 'PAYMENT_METHOD_REQUIRED:%' THEN RAISE; END IF;
  END;

  FOREACH v_method IN ARRAY ARRAY['check', 'cash', 'credit_card', 'wire', 'other']::text[] LOOP
    v_result := public.allocate_payment(v_customer, 101, v_method, 'OK-' || v_method,
      CASE WHEN v_method = 'check' THEN 'OK-' || v_method END,  -- a check number only on a check (20270429110000)
      p_idempotency_key => gen_random_uuid()::text);
    IF v_result->>'success' IS DISTINCT FROM 'true' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: method % did not save', v_method;
    END IF;
  END LOOP;

  v_result := public.create_prepay_check_splits(v_customer, 'SPLIT-9', '[{"amount_cents":2500}]', v_actor,
    gen_random_uuid()::text, 2500);
  RESET ROLE;

  IF (SELECT count(*) FROM public.allocation_sets WHERE customer_id = v_customer) <> 6
     OR EXISTS (SELECT FROM public.allocation_sets WHERE customer_id = v_customer AND payment_method IS NULL)
     OR NOT EXISTS (SELECT FROM public.prepay_credits WHERE customer_id = v_customer AND source_type = 'check' AND reference_number = 'SPLIT-9') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: expected the 6 valid payments and the prepay check split, and no method-less receipt';
  END IF;

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK: payments need a known method; every listed method and a prepay split still save';
END;
$smoke$;
