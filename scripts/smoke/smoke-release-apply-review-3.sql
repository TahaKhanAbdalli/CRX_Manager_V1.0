-- 20270429100000 (release v0.5.0 apply review 3). Invented customers, a real active admin and sales rep (and an Office
-- user when there is one). Terminal rollback.
-- H2: a Prepayment Manager check's reference cannot be edited to match another active receipt with the same total
--     (another Prepayment Manager check or a check payment); a new, unmatched reference and a different total still save.
-- H3: a sales rep's duplicate warning names no other receipt (no date, number or count; marked redacted) but keeps the
--     Record Anyway token, which still saves, and names which of the rep's own entries matched (the reference, not the
--     check number, when only the reference matched); an admin (and Office) still sees the earlier receipt's date.
-- M1: in edit_prepay_credit, delete_prepay_credit, void_payment, record_returned_check and record_outside_refund the
--     month lock comes first (a payment save's order), then the receipt lock, then the first row lock
--     (the deadlocks are proved by scripts/smoke/prove-release-apply-review-fixes-3-real-schema.mjs).
DO $smoke$
DECLARE
  v_admin uuid;
  v_rep uuid;
  v_office uuid;
  v_c uuid := gen_random_uuid();
  v_c2 uuid := gen_random_uuid();
  v_key text;
  v_text text;
  v_detail jsonb;
  v_credit uuid;
  v_result jsonb;
BEGIN
  SELECT id INTO v_admin FROM public.profiles WHERE role = 'admin' AND is_active ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_rep FROM public.profiles WHERE role = 'sales_rep' AND is_active ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_office FROM public.profiles WHERE role = 'office' AND is_active ORDER BY created_at, id LIMIT 1;
  IF v_admin IS NULL OR v_rep IS NULL THEN RAISE EXCEPTION 'SMOKE_FAIL: an active admin and sales rep are required'; END IF;

  -- M1: the month lock, then the receipt lock, are each admin writer's first locks.
  IF EXISTS (SELECT 1 FROM pg_proc p
              WHERE p.oid IN ('public._edit_prepay_credit_replay_impl_20261015(uuid,bigint,text,text,text,uuid,text)'::regprocedure,
                              'public._void_payment_replay_impl_20261015(uuid,text,uuid,text)'::regprocedure,
                              'public.record_returned_check(uuid,date,text,uuid,text,uuid)'::regprocedure,
                              'public._delete_prepay_credit_replay_impl_20261015(uuid,text,uuid,text)'::regprocedure,
                              'public.record_outside_refund(uuid,bigint,date,text,text,uuid,uuid,text,boolean)'::regprocedure)
                AND NOT (position('pg_advisory_xact_lock' IN p.prosrc) BETWEEN 1 AND position('FOR UPDATE' IN p.prosrc))) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a returned check, void, refund or prepay edit or delete takes a row lock before the receipt lock';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p
              WHERE p.oid IN ('public._edit_prepay_credit_replay_impl_20261015(uuid,bigint,text,text,text,uuid,text)'::regprocedure,
                              'public._void_payment_replay_impl_20261015(uuid,text,uuid,text)'::regprocedure,
                              'public.record_returned_check(uuid,date,text,uuid,text,uuid)'::regprocedure,
                              'public._delete_prepay_credit_replay_impl_20261015(uuid,text,uuid,text)'::regprocedure,
                              'public.record_outside_refund(uuid,bigint,date,text,text,uuid,uuid,text,boolean)'::regprocedure)
                AND NOT (position('_lock_accounting_months' IN p.prosrc) BETWEEN 1 AND position('pg_advisory_xact_lock' IN p.prosrc))) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a returned check, void, refund or prepay edit or delete takes the receipt lock before the month lock';
  END IF;

  INSERT INTO public.customers (id, farm_name, is_active) VALUES
    (v_c, 'Invented Warning Farm ' || v_c, true), (v_c2, 'Invented Reference Farm ' || v_c2, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;

  -- H2: two $500 Prepayment Manager checks, H2-1 and H2-2, then a $400 check H2-3 and a $500 check payment H2-5.
  PERFORM public.create_prepay_check_splits(v_c2, 'H2-1', '[{"label":"A","amount_cents":50000}]'::jsonb, v_admin, gen_random_uuid()::text);
  PERFORM public.create_prepay_check_splits(v_c2, 'H2-2', '[{"label":"A","amount_cents":50000}]'::jsonb, v_admin, gen_random_uuid()::text);
  PERFORM public.create_prepay_check_splits(v_c2, 'H2-3', '[{"label":"A","amount_cents":40000}]'::jsonb, v_admin, gen_random_uuid()::text);
  PERFORM public.allocate_payment(v_c2, 50000, 'check', NULL, 'H2-5', NULL, 'smoke', '[]'::jsonb, v_admin, gen_random_uuid()::text);
  SELECT id INTO v_credit FROM public.prepay_credits WHERE customer_id = v_c2 AND source_reference = 'H2-2';
  FOREACH v_text IN ARRAY ARRAY['H2-1', ' h2 1 ', 'H2-5'] LOOP
    BEGIN
      PERFORM public.edit_prepay_credit(v_credit, NULL, v_text, NULL, NULL, v_admin, gen_random_uuid()::text);
      RAISE EXCEPTION 'SMOKE_FAIL: a prepay check was edited to match another receipt (%)', v_text;
    EXCEPTION WHEN SQLSTATE 'P0001' THEN
      IF SQLERRM NOT LIKE 'PREPAY_EDIT_DUPLICATE_RECEIPT: Another receipt already has this check number and amount.%' THEN RAISE; END IF;
    END;
  END LOOP;
  IF (SELECT reference_number FROM public.prepay_credits WHERE id = v_credit) IS DISTINCT FROM 'H2-2' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a refused edit changed the reference';
  END IF;
  -- An unmatched number, the label alone and a different total still save.
  PERFORM public.edit_prepay_credit(v_credit, NULL, 'H2-7', 'B', NULL, v_admin, gen_random_uuid()::text);
  PERFORM public.edit_prepay_credit(v_credit, NULL, NULL, 'C', NULL, v_admin, gen_random_uuid()::text);
  PERFORM public.edit_prepay_credit((SELECT id FROM public.prepay_credits WHERE customer_id = v_c2 AND source_reference = 'H2-3'),
                                    NULL, 'H2-1', NULL, NULL, v_admin, gen_random_uuid()::text);
  IF (SELECT string_agg(reference_number || ':' || bucket_label, ',' ORDER BY source_reference) FROM public.prepay_credits
       WHERE customer_id = v_c2 AND source_reference IN ('H2-2', 'H2-3')) IS DISTINCT FROM 'H2-7:C,H2-1:A' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: an allowed edit did not save';
  END IF;

  -- H3: an admin's $250 check H3-1, then the same check from a sales rep.
  PERFORM public.allocate_payment(v_c, 25000, 'check', NULL, 'H3-1', NULL, 'smoke', '[]'::jsonb, v_admin, gen_random_uuid()::text);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  v_key := gen_random_uuid()::text;
  BEGIN
    PERFORM public.allocate_payment(v_c, 25000, 'check', NULL, 'H3-1', NULL, 'smoke', '[]'::jsonb, v_rep, v_key);
    RAISE EXCEPTION 'SMOKE_FAIL: a duplicate check saved for a sales rep without a warning';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT: this customer already has a receipt with the same check number and amount.%' THEN RAISE; END IF;
    GET STACKED DIAGNOSTICS v_text = PG_EXCEPTION_DETAIL;
    v_detail := v_text::jsonb;
  END;
  IF v_detail->>'payment_date' IS NOT NULL OR v_detail->>'kind' IS DISTINCT FROM 'receipt'
     OR v_detail->'redacted' IS DISTINCT FROM 'true'::jsonb OR v_detail->'match_count' IS DISTINCT FROM 'null'::jsonb
     OR v_detail->'matches' IS DISTINCT FROM '[]'::jsonb
     OR v_detail->'entered' IS DISTINCT FROM '[{"field": "check_number", "number": "H3-1"}]'::jsonb THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a sales rep''s warning names another receipt: %', v_detail;
  END IF;
  -- 20270429140000 (v0.5.0 apply review 8, H2) prefixes a 32-hex random nonce to the 64-hex HMAC.
  IF v_detail->>'match_token' !~ '^([0-9a-f]{32})?[0-9a-f]{64}$' THEN RAISE EXCEPTION 'SMOKE_FAIL: no Record Anyway token for a sales rep'; END IF;
  -- Record Anyway still works for the rep.
  v_result := public.allocate_payment(v_c, 25000, 'check', NULL, 'H3-1', NULL, 'smoke', '[]'::jsonb, v_rep, v_key,
                                      p_confirm_duplicate_token => v_detail->>'match_token');
  IF (v_result->>'success')::boolean IS NOT TRUE THEN RAISE EXCEPTION 'SMOKE_FAIL: Record Anyway did not save for a sales rep'; END IF;
  -- Sales reps read the activity feed: the override entry names no earlier receipt (the admin-only audit entry does).
  RESET ROLE;
  IF (SELECT string_agg(description, ' | ') FROM public.activity_feed
       WHERE event_type = 'duplicate_check_recorded_anyway' AND customer_id = v_c)
     IS DISTINCT FROM (CASE WHEN to_regprocedure('public._activity_duplicate_override_generic_text()') IS NULL
       THEN 'Check H3-1 for $250.00 recorded again on purpose; an earlier receipt dated an unknown date has the same check number and amount'
       -- 20270429120000 (v0.5.0 apply review 5, H2): one generic text for every override entry.
       ELSE 'A receipt was recorded again on purpose after a duplicate warning (Record Anyway). Admins can see the matching receipt in the financial audit log.' END) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a sales rep''s override entry names the earlier receipt';
  END IF;
  IF (SELECT count(*) FROM public.financial_audit_log WHERE operation_type = 'payment_allocated'
       AND new_values->>'customer_id' = v_c::text AND jsonb_array_length(new_values->'matched_receipts') = 1
       AND new_values->'matched_receipts'->0->>'payment_date' IS NOT NULL) <> 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the audit entry lost the matched receipt';
  END IF;
  SET LOCAL ROLE authenticated;

  -- Sol r2: a rep's check 7222 with reference 7111, where only 7111 matches an earlier check, names the reference.
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  PERFORM public.allocate_payment(v_c, 26000, 'check', NULL, '7111', NULL, 'smoke', '[]'::jsonb, v_admin, gen_random_uuid()::text);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM public.allocate_payment(v_c, 26000, 'check', '7111', '7222', NULL, 'smoke', '[]'::jsonb, v_rep, gen_random_uuid()::text);
    RAISE EXCEPTION 'SMOKE_FAIL: a duplicate reference saved for a sales rep without a warning';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
    GET STACKED DIAGNOSTICS v_text = PG_EXCEPTION_DETAIL;
    v_detail := v_text::jsonb;
  END;
  IF v_detail->'entered' IS DISTINCT FROM '[{"field": "reference", "number": "7111"}]'::jsonb
     OR v_detail->'matches' IS DISTINCT FROM '[]'::jsonb OR v_detail->>'match_token' !~ '^([0-9a-f]{32})?[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a sales rep''s warning names the wrong entry: %', v_detail;
  END IF;

  -- Admin and Office still see which receipts matched.
  FOREACH v_credit IN ARRAY array_remove(ARRAY[v_admin, v_office], NULL) LOOP
    PERFORM set_config('request.jwt.claim.sub', v_credit::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_credit, 'role', 'authenticated')::text, true);
    BEGIN
      PERFORM public.allocate_payment(v_c, 25000, 'check', NULL, 'H3-1', NULL, 'smoke', '[]'::jsonb, v_credit, gen_random_uuid()::text);
      RAISE EXCEPTION 'SMOKE_FAIL: a duplicate check saved without a warning';
    EXCEPTION WHEN SQLSTATE 'P0001' THEN
      IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
      GET STACKED DIAGNOSTICS v_text = PG_EXCEPTION_DETAIL;
      v_detail := v_text::jsonb;
    END;
    IF v_detail->'matches'->0->>'payment_date' IS NULL OR (v_detail->>'match_count')::int <> 2
       OR v_detail->'matches'->0->>'kind' <> 'payment'
       OR v_detail->'entered' IS DISTINCT FROM '[{"field": "check_number", "number": "H3-1"}]'::jsonb THEN
      RAISE EXCEPTION 'SMOKE_FAIL: billing staff lost the receipt details: %', v_detail;
    END IF;
  END LOOP;

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK: release apply review 3 (prepay edit duplicate refused, rep warning redacted, month then receipt lock first)';
END;
$smoke$;
