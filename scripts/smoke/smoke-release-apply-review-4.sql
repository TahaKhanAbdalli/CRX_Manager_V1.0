-- 20270429110000 (release v0.5.0 apply review 4). Invented customers, jobs and users plus a real active admin and sales
-- rep. Terminal rollback.
-- H1: a payment by ACH (any method but check) carrying a check number is refused PAYMENT_CHECK_NUMBER_NOT_CHECK and
--     saves nothing, even when an active check receipt has that number and amount; ACH with a reference only still saves.
-- H2: a Record Anyway token is refused when one input of its warning changes, one at a time: (a) an earlier receipt's set
--     of matching numbers (same matched and shown number, same entries); (b) only the redaction (an Office user becomes
--     a sales rep). "entered" follows from the request's own numbers (already bound) and those sets, so it cannot change
--     alone. Each fresh warning's token saves, and a signed-in admin or rep can neither insert nor change nor
--     delete the resulting override activity entry.
-- H3: Start refuses a batch job for admin, Office, the booking's rep and the assigned applicator (BATCH_JOB_START_FORBIDDEN,
--     nothing written); an admin and the assigned applicator still start at-completion jobs.
DO $smoke$
DECLARE
  v_admin uuid;
  v_rep uuid;
  v_c uuid := gen_random_uuid();
  v_c2 uuid := gen_random_uuid();
  v_c3 uuid := gen_random_uuid();
  v_billing_user uuid := gen_random_uuid();
  v_set uuid;
  v_key text;
  v_text text;
  v_detail jsonb;
  v_detail2 jsonb;
  v_result jsonb;
  v_n integer;
  -- H3 fixtures
  office_id uuid := gen_random_uuid();
  admin_id uuid := gen_random_uuid();
  seller uuid := gen_random_uuid();
  appl uuid := gen_random_uuid();
  customer uuid := gen_random_uuid();
  booking uuid := gen_random_uuid();
  section uuid := gen_random_uuid();
  j_batch uuid := gen_random_uuid();
  j_ok_admin uuid := gen_random_uuid();
  j_ok_appl uuid := gen_random_uuid();
  c record;
BEGIN
  SELECT id INTO v_admin FROM public.profiles WHERE role = 'admin' AND is_active ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_rep FROM public.profiles WHERE role = 'sales_rep' AND is_active ORDER BY created_at, id LIMIT 1;
  IF v_admin IS NULL OR v_rep IS NULL THEN RAISE EXCEPTION 'SMOKE_FAIL: an active admin and sales rep are required'; END IF;
  INSERT INTO public.customers (id, farm_name, is_active) VALUES
    (v_c, 'Invented Method Farm ' || v_c, true), (v_c2, 'Invented Token Farm ' || v_c2, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;

  -- [H1]
  PERFORM public.allocate_payment(v_c, 30000, 'check', NULL, 'R4-111', NULL, 'smoke', '[]'::jsonb, v_admin, gen_random_uuid()::text);
  BEGIN
    PERFORM public.allocate_payment(v_c, 30000, 'ach', 'ACH-9', 'R4-111', NULL, 'smoke', '[]'::jsonb, v_admin, gen_random_uuid()::text);
    RAISE EXCEPTION 'SMOKE_FAIL: an ACH payment saved with a check number (H1)';
  EXCEPTION WHEN SQLSTATE '22023' THEN
    IF SQLERRM NOT LIKE 'PAYMENT_CHECK_NUMBER_NOT_CHECK:%' THEN RAISE; END IF;
  END;
  IF (SELECT count(*) FROM public.allocation_sets WHERE customer_id = v_c AND entity_type = 'payment') <> 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a refused ACH payment left a receipt';
  END IF;
  PERFORM public.allocate_payment(v_c, 30000, 'ach', 'ACH-9', NULL, NULL, 'smoke', '[]'::jsonb, v_admin, gen_random_uuid()::text);
  -- [/H1]

  -- [H2a]
  -- One token input changes at a time. (a) Only a receipt's set of matching numbers: an admin's $310 checks R4-211 and
  -- R4-222, then check R4-211 with reference R4-222 warns on both. R4-211's receipt then gains reference R4-222: its
  -- matched and shown number stay R4-211, the warning's entries and redaction stay the same, only its set grows.
  v_result := public.allocate_payment(v_c2, 31000, 'check', NULL, 'R4-211', NULL, 'smoke', '[]'::jsonb, v_admin, gen_random_uuid()::text);
  v_set := (v_result->>'allocation_set_id')::uuid;
  PERFORM public.allocate_payment(v_c2, 31000, 'check', NULL, 'R4-222', NULL, 'smoke', '[]'::jsonb, v_admin, gen_random_uuid()::text);
  v_key := gen_random_uuid()::text;
  BEGIN
    PERFORM public.allocate_payment(v_c2, 31000, 'check', 'R4-222', 'R4-211', NULL, 'smoke', '[]'::jsonb, v_admin, v_key);
    RAISE EXCEPTION 'SMOKE_FAIL: a duplicate check saved without a warning (H2a)';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
    GET STACKED DIAGNOSTICS v_text = PG_EXCEPTION_DETAIL;
    v_detail := v_text::jsonb;
  END;
  RESET ROLE;
  SET LOCAL session_replication_role = replica;
  UPDATE public.allocation_sets SET reference_number = 'R4-222' WHERE id = v_set;
  SET LOCAL session_replication_role = origin;
  SET LOCAL ROLE authenticated;
  BEGIN
    v_result := public.allocate_payment(v_c2, 31000, 'check', 'R4-222', 'R4-211', NULL, 'smoke', '[]'::jsonb, v_admin, v_key,
                                        p_confirm_duplicate_token => v_detail->>'match_token');
    RAISE EXCEPTION 'SMOKE_FAIL: Record Anyway accepted a token after a receipt''s matching numbers changed (H2a)';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
    GET STACKED DIAGNOSTICS v_text = PG_EXCEPTION_DETAIL;
    v_detail2 := v_text::jsonb;
  END;
  IF (v_detail2 - 'match_token') IS DISTINCT FROM (v_detail - 'match_token') OR v_detail2->>'match_token' = v_detail->>'match_token' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (H2a) more than the matching sets changed: % / %', v_detail, v_detail2;
  END IF;
  -- The fresh warning's token saves.
  v_result := public.allocate_payment(v_c2, 31000, 'check', 'R4-222', 'R4-211', NULL, 'smoke', '[]'::jsonb, v_admin, v_key,
                                      p_confirm_duplicate_token => v_detail2->>'match_token');
  IF (v_result->>'success')::boolean IS NOT TRUE THEN RAISE EXCEPTION 'SMOKE_FAIL: Record Anyway with a fresh token did not save'; END IF;
  -- The override entry cannot be written, changed or removed by a signed-in user (admin or rep).
  RESET ROLE;
  IF (SELECT count(*) FROM public.activity_feed WHERE event_type = 'duplicate_check_recorded_anyway' AND customer_id = v_c2) <> 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: no override activity entry';
  END IF;
  FOR c IN SELECT * FROM (VALUES (v_admin), (v_rep)) u(uid) LOOP
    PERFORM set_config('request.jwt.claim.sub', c.uid::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', c.uid, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    BEGIN
      INSERT INTO public.activity_feed (event_type, description, performed_by, related_entity_type, related_entity_id, customer_id)
      VALUES ('duplicate_check_recorded_anyway', 'forged', c.uid, 'allocation_set', v_set, v_c2);
      RAISE EXCEPTION 'SMOKE_FAIL: a signed-in user inserted an override activity entry';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    UPDATE public.activity_feed SET description = 'changed' WHERE event_type = 'duplicate_check_recorded_anyway' AND customer_id = v_c2;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    IF v_n <> 0 THEN RAISE EXCEPTION 'SMOKE_FAIL: a signed-in user changed an override activity entry'; END IF;
    UPDATE public.activity_feed SET event_type = 'duplicate_check_recorded_anyway' WHERE customer_id = v_c2;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    IF v_n <> 0 THEN RAISE EXCEPTION 'SMOKE_FAIL: a signed-in user turned an activity entry into an override entry'; END IF;
    DELETE FROM public.activity_feed WHERE customer_id = v_c2;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    IF v_n <> 0 THEN RAISE EXCEPTION 'SMOKE_FAIL: a signed-in user deleted an activity entry'; END IF;
    RESET ROLE;
  END LOOP;
  IF (SELECT count(*) FROM public.activity_feed WHERE event_type = 'duplicate_check_recorded_anyway' AND customer_id = v_c2
         AND description <> 'changed') <> 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the override activity entry changed';
  END IF;
  -- [/H2a]

  -- [H2b]
  -- (b) Only whether the warning is redacted: an invented Office user is warned with the receipt details, then becomes a
  -- sales rep (whose warning is redacted) before Record Anyway; the receipts and entries do not change.
  RESET ROLE;
  SET LOCAL session_replication_role = replica;
  INSERT INTO auth.users (id, email) VALUES (v_billing_user, v_billing_user::text || '@fixture.example.test');
  INSERT INTO public.profiles (id, email, full_name, role, is_active, denied_pages)
    VALUES (v_billing_user, v_billing_user::text || '@fixture.example.test', '[SMOKE] ' || v_billing_user::text, 'office', true, '{}'::text[]);
  INSERT INTO public.customers (id, farm_name, is_active) VALUES (v_c3, 'Invented Redaction Farm ' || v_c3, true);
  SET LOCAL session_replication_role = origin;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  PERFORM public.allocate_payment(v_c3, 32000, 'check', NULL, 'R4-311', NULL, 'smoke', '[]'::jsonb, v_admin, gen_random_uuid()::text);
  PERFORM set_config('request.jwt.claim.sub', v_billing_user::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_billing_user, 'role', 'authenticated')::text, true);
  v_key := gen_random_uuid()::text;
  BEGIN
    PERFORM public.allocate_payment(v_c3, 32000, 'check', NULL, 'R4-311', NULL, 'smoke', '[]'::jsonb, v_billing_user, v_key);
    RAISE EXCEPTION 'SMOKE_FAIL: a duplicate check saved without a warning (H2b)';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
    GET STACKED DIAGNOSTICS v_text = PG_EXCEPTION_DETAIL;
    v_detail := v_text::jsonb;
  END;
  RESET ROLE;
  SET LOCAL session_replication_role = replica;
  UPDATE public.profiles SET role = 'sales_rep' WHERE id = v_billing_user;
  SET LOCAL session_replication_role = origin;
  SET LOCAL ROLE authenticated;
  BEGIN
    v_result := public.allocate_payment(v_c3, 32000, 'check', NULL, 'R4-311', NULL, 'smoke', '[]'::jsonb, v_billing_user, v_key,
                                        p_confirm_duplicate_token => v_detail->>'match_token');
    RAISE EXCEPTION 'SMOKE_FAIL: Record Anyway accepted a token after the warning became redacted (H2b)';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
    GET STACKED DIAGNOSTICS v_text = PG_EXCEPTION_DETAIL;
    v_detail2 := v_text::jsonb;
  END;
  IF v_detail->'redacted' IS NOT NULL OR v_detail2->'redacted' IS DISTINCT FROM 'true'::jsonb
     OR v_detail2->'entered' IS DISTINCT FROM v_detail->'entered' OR v_detail2->>'match_token' = v_detail->>'match_token' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (H2b) more than the redaction changed: % / %', v_detail, v_detail2;
  END IF;
  v_result := public.allocate_payment(v_c3, 32000, 'check', NULL, 'R4-311', NULL, 'smoke', '[]'::jsonb, v_billing_user, v_key,
                                      p_confirm_duplicate_token => v_detail2->>'match_token');
  IF (v_result->>'success')::boolean IS NOT TRUE THEN RAISE EXCEPTION 'SMOKE_FAIL: Record Anyway with a fresh redacted token did not save'; END IF;
  RESET ROLE;
  -- [/H2b]

  -- [H3]
  RESET ROLE;
  SET LOCAL session_replication_role = replica;
  INSERT INTO auth.users (id, email)
    SELECT id, id::text || '@fixture.example.test' FROM unnest(ARRAY[office_id, admin_id, seller, appl]) id;
  INSERT INTO public.profiles (id, email, full_name, role, is_active, denied_pages)
    SELECT id, id::text || '@fixture.example.test', '[SMOKE] ' || id::text, role, true, '{}'::text[]
    FROM (VALUES (office_id, 'office'), (admin_id, 'admin'), (seller, 'sales_rep'), (appl, 'applicator')) p(id, role);
  INSERT INTO public.customers (id, farm_name, account_number) VALUES (customer, '[SMOKE] Invented batch start farm', customer::text);
  INSERT INTO public.quotes (id, quote_number, customer_id, created_by, salesman_id, status)
    VALUES (booking, booking::text, customer, admin_id, seller, 'sent');
  INSERT INTO public.quote_sections (id, quote_id) VALUES (section, booking);
  INSERT INTO public.jobs (id, job_number, customer_id, job_date, status, created_by, total_acres, stock_path,
                           quote_id, quote_section_id, season, applicator_id)
    SELECT j.id, j.id::text, customer, current_date, 'scheduled', admin_id, 10, j.path, booking, section, 2026, appl
    FROM (VALUES (j_batch, 'batch'), (j_ok_admin, 'at_completion'), (j_ok_appl, 'at_completion')) j(id, path);
  SET LOCAL session_replication_role = origin;

  FOR c IN SELECT * FROM (VALUES
    ('admin batch', admin_id, j_batch, false),
    ('office batch', office_id, j_batch, false),
    ('rep batch', seller, j_batch, false),
    ('applicator batch', appl, j_batch, false),
    ('admin at_completion', admin_id, j_ok_admin, true),
    ('applicator at_completion', appl, j_ok_appl, true)
  ) t(label, actor, job, allowed) LOOP
    v_key := gen_random_uuid()::text;
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', c.actor, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', c.actor::text, true);
    SET LOCAL ROLE authenticated;
    IF c.allowed THEN
      v_result := public.start_job(c.job, c.actor, v_key);
      RESET ROLE;
      IF v_result->>'status' IS DISTINCT FROM 'in_progress'
         OR NOT EXISTS (SELECT 1 FROM public.jobs WHERE id = c.job AND status = 'in_progress') THEN
        RAISE EXCEPTION 'SMOKE_FAIL: % did not start: %', c.label, v_result;
      END IF;
    ELSE
      BEGIN
        v_result := public.start_job(c.job, c.actor, v_key);
        RAISE EXCEPTION 'SMOKE_FAIL: % started (H3): %', c.label, v_result;
      EXCEPTION WHEN raise_exception THEN
        -- 20270429140000 (v0.5.0 apply review 8 H4, 11 H2): Office and applicators, who cannot read jobs, get the common refusal.
        IF SQLERRM NOT LIKE 'BATCH_JOB_START_FORBIDDEN:%'
           AND NOT ((c.label LIKE 'office%' OR c.label LIKE 'appl%') AND SQLERRM = 'Not authorized to start this job') THEN RAISE; END IF;
      END;
      RESET ROLE;
      IF NOT EXISTS (SELECT 1 FROM public.jobs WHERE id = c.job AND status = 'scheduled')
         OR EXISTS (SELECT 1 FROM public.job_applied_info WHERE job_id = c.job)
         OR EXISTS (SELECT 1 FROM public.activity_feed WHERE related_entity_id = c.job)
         OR EXISTS (SELECT 1 FROM public.idempotency_keys WHERE idempotency_key = v_key) THEN
        RAISE EXCEPTION 'SMOKE_FAIL: refused % left effects', c.label;
      END IF;
    END IF;
  END LOOP;
  -- [/H3]

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK: release apply review 4 (check number only on checks, token bound to the warning, Start refuses every batch job)';
END;
$smoke$;
