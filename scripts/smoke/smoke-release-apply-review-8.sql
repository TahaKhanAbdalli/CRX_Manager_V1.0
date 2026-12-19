-- 20270429140000 (release v0.5.0 apply review 8). Invented customers, users, booking and jobs plus the real active admin
-- and sales rep. Every block rolls back.
-- H1: a REPEATABLE READ or SERIALIZABLE transaction cannot save a payment (allocate_payment) or a Prepay Credits check
--     (create_prepay_check_splits): RECEIPT_NEEDS_READ_COMMITTED, nothing saved.
-- H2: two identical duplicate warnings (admin, and a redacted one for a sales rep) carry different Record Anyway tokens;
--     a token from before a change to the matched receipts is refused; the fresh warning's token saves.
-- H3: a signed-in user cannot insert a billing activity entry a definer writer owns (payment_returned,
--     prepay_refunded_outside, payment_allocated), nor (unless admin or Office) one of the ten billing events the screens
--     log; admin and Office still log those ten, a rep still logs an ordinary entry.
-- H4: Start gives Billing Office and an applicator the same refusal for a missing job, and Office the same refusal for a
--     batch job; an admin still gets BATCH_JOB_START_FORBIDDEN.
-- G (regression, passes before and after): READ COMMITTED payment and Prepay Credits check save and log their entries;
--     Record Anyway with a fresh token saves; admin and Office start at-completion jobs.

  -- [H1]
BEGIN ISOLATION LEVEL REPEATABLE READ;
DO $h1$
DECLARE
  v_admin uuid;
  v_c uuid := gen_random_uuid();
BEGIN
  SELECT id INTO v_admin FROM public.profiles WHERE role = 'admin' AND is_active ORDER BY created_at, id LIMIT 1;
  INSERT INTO public.customers (id, farm_name, is_active) VALUES (v_c, '[R8] Invented isolation farm ' || v_c, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.allocate_payment(v_c, 40000, 'check', NULL, 'R8-101', NULL, 'smoke', '[]'::jsonb, v_admin, gen_random_uuid()::text);
    RAISE EXCEPTION 'SMOKE_FAIL: a REPEATABLE READ transaction saved a payment (H1)';
  EXCEPTION WHEN feature_not_supported THEN
    IF SQLERRM NOT LIKE 'RECEIPT_NEEDS_READ_COMMITTED:%' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM public.create_prepay_check_splits(v_c, 'R8-102', '[{"label":"A","amount_cents":40000}]'::jsonb, v_admin,
                                              gen_random_uuid()::text, 40000);
    RAISE EXCEPTION 'SMOKE_FAIL: a REPEATABLE READ transaction saved a Prepay Credits check (H1)';
  EXCEPTION WHEN feature_not_supported THEN
    IF SQLERRM NOT LIKE 'RECEIPT_NEEDS_READ_COMMITTED:%' THEN RAISE; END IF;
  END;
  RESET ROLE;
  IF EXISTS (SELECT 1 FROM public.allocation_sets WHERE customer_id = v_c)
     OR EXISTS (SELECT 1 FROM public.prepay_credits WHERE customer_id = v_c) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a refused REPEATABLE READ save left a receipt (H1)';
  END IF;
END;
$h1$;
ROLLBACK;
BEGIN ISOLATION LEVEL SERIALIZABLE;
DO $h1s$
DECLARE
  v_admin uuid;
  v_c uuid := gen_random_uuid();
BEGIN
  SELECT id INTO v_admin FROM public.profiles WHERE role = 'admin' AND is_active ORDER BY created_at, id LIMIT 1;
  INSERT INTO public.customers (id, farm_name, is_active) VALUES (v_c, '[R8] Invented isolation farm ' || v_c, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.allocate_payment(v_c, 40000, 'check', NULL, 'R8-103', NULL, 'smoke', '[]'::jsonb, v_admin, gen_random_uuid()::text);
    RAISE EXCEPTION 'SMOKE_FAIL: a SERIALIZABLE transaction saved a payment (H1)';
  EXCEPTION WHEN feature_not_supported THEN
    IF SQLERRM NOT LIKE 'RECEIPT_NEEDS_READ_COMMITTED:%' THEN RAISE; END IF;
  END;
  RESET ROLE;
END;
$h1s$;
ROLLBACK;
  -- [/H1]

DO $smoke$
DECLARE
  v_admin uuid;
  v_rep uuid;
  v_c uuid := gen_random_uuid();
  v_c2 uuid := gen_random_uuid();
  v_set uuid;
  v_key text;
  v_text text;
  v_detail jsonb;
  v_detail2 jsonb;
  v_result jsonb;
  v_ev text;
  office_id uuid := gen_random_uuid();
  appl uuid := gen_random_uuid();
  customer uuid := gen_random_uuid();
  booking uuid := gen_random_uuid();
  section uuid := gen_random_uuid();
  j_batch uuid := gen_random_uuid();
  j_ok_admin uuid := gen_random_uuid();
  j_ok_office uuid := gen_random_uuid();
  v_c3 uuid := gen_random_uuid();
  v_c4 uuid := gen_random_uuid();
  appl2 uuid := gen_random_uuid();
  inv uuid := gen_random_uuid();
  ret uuid := gen_random_uuid();
  ret0 uuid := gen_random_uuid();
  rep2 uuid := gen_random_uuid();
  v_c5 uuid := gen_random_uuid();
  j_done uuid := gen_random_uuid();
  j_lost uuid := gen_random_uuid();
  j_live uuid := gen_random_uuid();
  f1 uuid := gen_random_uuid();
  f2 uuid := gen_random_uuid();
  f3 uuid := gen_random_uuid();
  f4 uuid := gen_random_uuid();
  f5 uuid := gen_random_uuid();
  j_n1 uuid := gen_random_uuid();
  j_n2 uuid := gen_random_uuid();
  j_n3 uuid := gen_random_uuid();
  j_r1 uuid := gen_random_uuid();
  j_r2 uuid := gen_random_uuid();
  j_r3 uuid := gen_random_uuid();
  j_r4 uuid := gen_random_uuid();
  j_r5 uuid := gen_random_uuid();
  j_t1 uuid := gen_random_uuid();
  j_t2 uuid := gen_random_uuid();
  j_p1 uuid := gen_random_uuid();
  j_p2 uuid := gen_random_uuid();
  j_l1 uuid := gen_random_uuid();
  j_c1 uuid := gen_random_uuid();
  v_saved_chk text;
  j_z1 uuid := gen_random_uuid();
  j_z2 uuid := gen_random_uuid();
  j_z3 uuid := gen_random_uuid();
  j_z4 uuid := gen_random_uuid();
  f13 uuid := gen_random_uuid();
  f14 uuid := gen_random_uuid();
  f15 uuid := gen_random_uuid();
  f16 uuid := gen_random_uuid();
  p22 uuid;
  j_s1 uuid := gen_random_uuid();
  j_s2 uuid := gen_random_uuid();
  f12 uuid := gen_random_uuid();
  j_u1 uuid := gen_random_uuid();
  j_u2 uuid := gen_random_uuid();
  j_u3 uuid := gen_random_uuid();
  f9 uuid := gen_random_uuid();
  f10 uuid := gen_random_uuid();
  f11 uuid := gen_random_uuid();
  f7 uuid := gen_random_uuid();
  f8 uuid := gen_random_uuid();
  v_bad jsonb;
  f6 uuid := gen_random_uuid();
  drv1 uuid := gen_random_uuid();
  drv2 uuid := gen_random_uuid();
  d_ok uuid := gen_random_uuid();
  d_live uuid := gen_random_uuid();
  c record;
BEGIN
  SELECT id INTO v_admin FROM public.profiles WHERE role = 'admin' AND is_active ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_rep FROM public.profiles WHERE role = 'sales_rep' AND is_active ORDER BY created_at, id LIMIT 1;
  IF v_admin IS NULL OR v_rep IS NULL THEN RAISE EXCEPTION 'SMOKE_FAIL: an active admin and sales rep are required'; END IF;
  SET LOCAL session_replication_role = replica;
  INSERT INTO auth.users (id, email)
    SELECT id, id::text || '@fixture.example.test' FROM unnest(ARRAY[office_id, appl, appl2, rep2, drv1, drv2]) id;
  INSERT INTO public.profiles (id, email, full_name, role, is_active, denied_pages)
    SELECT id, id::text || '@fixture.example.test', '[SMOKE] ' || id::text, role, true, '{}'::text[]
    FROM (VALUES (office_id, 'office'), (appl, 'applicator'), (appl2, 'applicator'), (rep2, 'sales_rep'), (drv1, 'driver'), (drv2, 'driver')) p(id, role);
  INSERT INTO public.customers (id, farm_name, is_active) VALUES
    (v_c, '[R8] Invented token farm ' || v_c, true), (v_c2, '[R8] Invented prepay farm ' || v_c2, true),
    (v_c3, '[R9] Invented returned-check farm ' || v_c3, true), (v_c4, '[R9] Invented re-deposit farm ' || v_c4, true),
    (v_c5, '[R12] Invented blank-check farm ' || v_c5, true);
  INSERT INTO public.customers (id, farm_name, account_number) VALUES (customer, '[R8] Invented start farm', customer::text);
  INSERT INTO public.quotes (id, quote_number, customer_id, created_by, salesman_id, status)
    VALUES (booking, booking::text, customer, v_admin, v_rep, 'sent');
  INSERT INTO public.quote_sections (id, quote_id) VALUES (section, booking);
  INSERT INTO public.jobs (id, job_number, customer_id, job_date, status, created_by, total_acres, stock_path,
                           quote_id, quote_section_id, season, applicator_id)
    SELECT j.id, j.id::text, customer, (now() AT TIME ZONE 'America/Chicago')::date, 'scheduled', v_admin, 10, j.path, booking, section, 2026, appl
    FROM (VALUES (j_batch, 'batch'), (j_ok_admin, 'at_completion'), (j_ok_office, 'at_completion'), (j_done, 'at_completion'),
                 (j_lost, 'at_completion'), (j_live, 'at_completion'), (j_n1, 'at_completion'), (j_n2, 'at_completion'), (j_n3, 'at_completion'),
                 (j_r1, 'at_completion'), (j_r2, 'at_completion'), (j_r3, 'at_completion'), (j_r4, 'at_completion'), (j_r5, 'at_completion'),
                 (j_t1, 'at_completion'), (j_t2, 'at_completion'),
                 (j_p1, 'at_completion'), (j_p2, 'at_completion'), (j_l1, 'at_completion'), (j_c1, 'at_completion'), (j_z1, 'at_completion'), (j_z2, 'at_completion'), (j_z3, 'at_completion'), (j_z4, 'at_completion'), (j_s1, 'at_completion'), (j_s2, 'at_completion'), (j_u1, 'at_completion'), (j_u2, 'at_completion'), (j_u3, 'at_completion')) j(id, path);
  UPDATE public.jobs SET status = 'completed' WHERE id = j_done;
  INSERT INTO public.orders (id, order_number, customer_id, status) VALUES (d_ok, '[R13b]-' || d_ok, customer, 'confirmed');
  INSERT INTO public.deliveries (id, delivery_number, order_id, customer_id, assigned_driver, scheduled_date, status, created_by)
    SELECT d.id, '[R13b]-' || d.id, d_ok, customer, drv1, (now() AT TIME ZONE 'America/Chicago')::date, 'in_progress', v_admin FROM unnest(ARRAY[d_ok, d_live]) d(id);
  INSERT INTO public.fields (id, customer_id, field_name, crop_type, total_acres)
    SELECT f.id, customer, '[R13] field ' || f.id, 'soybeans', 20 FROM unnest(ARRAY[f1, f2, f3, f4, f5, f6, f7, f8, f9, f10, f11, f12, f13, f14, f15, f16]) f(id);
  INSERT INTO public.job_fields (job_id, field_id, acres_to_treat, sort_order)
    VALUES (j_lost, f1, 5, 1), (j_lost, f2, 5, 2), (j_live, f3, 5, 1), (j_n1, f4, 5, 1), (j_n2, f5, 5, 1), (j_n3, f6, 5, 1), (j_r1, f7, 5, 1), (j_r1, f8, 5, 2),
      (j_u1, f9, 5, 1), (j_u2, f10, 5, 1), (j_u3, f11, 5, 1), (j_l1, f12, 5, 1),
      (j_z1, f13, 0, 1), (j_z2, f14, 0, 1), (j_z3, f15, 0, 1), (j_z4, f16, 0, 1);
  SET LOCAL session_replication_role = origin;

  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;

  -- [G1] READ COMMITTED: a payment and a Prepay Credits check save, and their definer writers still log.
  v_result := public.allocate_payment(v_c, 41000, 'check', NULL, 'R8-201', NULL, 'smoke', '[]'::jsonb, v_admin, gen_random_uuid()::text);
  v_set := (v_result->>'allocation_set_id')::uuid;
  v_result := public.create_prepay_check_splits(v_c2, 'R8-301', '[{"label":"A","amount_cents":42000}]'::jsonb, v_admin,
                                                gen_random_uuid()::text, 42000);
  RESET ROLE;
  IF v_set IS NULL OR NOT EXISTS (SELECT 1 FROM public.prepay_credits WHERE customer_id = v_c2 AND original_amount_cents = 42000)
     OR NOT EXISTS (SELECT 1 FROM public.activity_feed WHERE customer_id = v_c AND event_type = 'payment_allocated') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a READ COMMITTED payment or Prepay Credits check did not save or log (G1)';
  END IF;
  SET LOCAL ROLE authenticated;
  -- [/G1]

  -- [H2] Two identical duplicate warnings: different tokens (admin, then a redacted sales rep).
  v_key := gen_random_uuid()::text;
  FOR c IN SELECT * FROM (VALUES (v_admin, false), (v_rep, true)) u(uid, redacted) LOOP
    PERFORM set_config('request.jwt.claim.sub', c.uid::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', c.uid, 'role', 'authenticated')::text, true);
    v_key := gen_random_uuid()::text;
    v_detail := NULL;
    FOR i IN 1..2 LOOP
      BEGIN
        PERFORM public.allocate_payment(v_c, 41000, 'check', NULL, 'R8-201', NULL, 'smoke', '[]'::jsonb, c.uid, v_key);
        RAISE EXCEPTION 'SMOKE_FAIL: a duplicate check saved without a warning (H2)';
      EXCEPTION WHEN SQLSTATE 'P0001' THEN
        IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
        GET STACKED DIAGNOSTICS v_text = PG_EXCEPTION_DETAIL;
        v_detail2 := v_detail;
        v_detail := v_text::jsonb;
      END;
    END LOOP;
    IF COALESCE(v_detail->'redacted' = 'true'::jsonb, false) IS DISTINCT FROM c.redacted OR (v_detail - 'match_token') IS DISTINCT FROM (v_detail2 - 'match_token') THEN
      RAISE EXCEPTION 'SMOKE_FAIL: (H2) the two warnings differ beyond the token: % / %', v_detail2, v_detail;
    END IF;
    IF v_detail->>'match_token' = v_detail2->>'match_token' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: two identical warnings carry the same Record Anyway token (H2): %', CASE WHEN c.redacted THEN 'redacted' ELSE 'admin' END;
    END IF;
  END LOOP;
  -- A token from before the matched receipts changed is refused: the receipt gains reference R8-202, which this
  -- request also enters, so its matching set grows.
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  v_key := gen_random_uuid()::text;
  BEGIN
    PERFORM public.allocate_payment(v_c, 41000, 'check', 'R8-202', 'R8-201', NULL, 'smoke', '[]'::jsonb, v_admin, v_key);
    RAISE EXCEPTION 'SMOKE_FAIL: a duplicate check saved without a warning (H2 stale)';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
    GET STACKED DIAGNOSTICS v_text = PG_EXCEPTION_DETAIL;
    v_detail := v_text::jsonb;
  END;
  RESET ROLE;
  SET LOCAL session_replication_role = replica;
  UPDATE public.allocation_sets SET reference_number = 'R8-202' WHERE id = v_set;
  SET LOCAL session_replication_role = origin;
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.allocate_payment(v_c, 41000, 'check', 'R8-202', 'R8-201', NULL, 'smoke', '[]'::jsonb, v_admin, v_key,
                                    p_confirm_duplicate_token => v_detail->>'match_token');
    RAISE EXCEPTION 'SMOKE_FAIL: Record Anyway accepted a stale token (H2)';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
    GET STACKED DIAGNOSTICS v_text = PG_EXCEPTION_DETAIL;
    v_detail2 := v_text::jsonb;
  END;
  -- [/H2]

  -- [G2] Record Anyway with the fresh warning's token saves and logs the override.
  IF v_detail2 IS NULL THEN
    v_key := gen_random_uuid()::text;
    BEGIN
      PERFORM public.allocate_payment(v_c, 41000, 'check', NULL, 'R8-201', NULL, 'smoke', '[]'::jsonb, v_admin, v_key);
      RAISE EXCEPTION 'SMOKE_FAIL: a duplicate check saved without a warning (G2)';
    EXCEPTION WHEN SQLSTATE 'P0001' THEN
      IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
      GET STACKED DIAGNOSTICS v_text = PG_EXCEPTION_DETAIL;
      v_detail2 := v_text::jsonb;
    END;
    v_result := public.allocate_payment(v_c, 41000, 'check', NULL, 'R8-201', NULL, 'smoke', '[]'::jsonb, v_admin, v_key,
                                        p_confirm_duplicate_token => v_detail2->>'match_token');
  ELSE
    v_result := public.allocate_payment(v_c, 41000, 'check', 'R8-202', 'R8-201', NULL, 'smoke', '[]'::jsonb, v_admin, v_key,
                                        p_confirm_duplicate_token => v_detail2->>'match_token');
  END IF;
  RESET ROLE;
  IF (v_result->>'success')::boolean IS NOT TRUE
     OR NOT EXISTS (SELECT 1 FROM public.activity_feed WHERE customer_id = v_c AND event_type = 'duplicate_check_recorded_anyway') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: Record Anyway with a fresh token did not save or log (G2): %', v_result;
  END IF;
  -- [/G2]

  -- [H2r] A returned check still makes a sales rep's warning appear (they cannot read returns); admin and Office
  -- still skip it.
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  v_result := public.allocate_payment(v_c3, 43000, 'check', NULL, 'R9-401', (now() AT TIME ZONE 'America/Chicago')::date, 'smoke', '[]'::jsonb, v_admin, gen_random_uuid()::text);
  PERFORM public.record_returned_check((v_result->>'allocation_set_id')::uuid, (now() AT TIME ZONE 'America/Chicago')::date, 'NSF (smoke)', v_admin, gen_random_uuid()::text);
  PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM public.allocate_payment(v_c3, 43000, 'check', NULL, 'R9-401', (now() AT TIME ZONE 'America/Chicago')::date, 'smoke', '[]'::jsonb, v_rep, gen_random_uuid()::text);
    RAISE EXCEPTION 'SMOKE_FAIL: a returned check gave a sales rep no warning (H2r)';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
    GET STACKED DIAGNOSTICS v_text = PG_EXCEPTION_DETAIL;
    IF v_text::jsonb->'redacted' IS DISTINCT FROM 'true'::jsonb THEN RAISE EXCEPTION 'SMOKE_FAIL: (H2r) rep warning not redacted: %', v_text; END IF;
  END;
  RESET ROLE;
  -- [/H2r]

  -- [G4] Admin re-records a returned check without a warning (returns are readable to admin).
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  v_result := public.allocate_payment(v_c4, 44000, 'check', NULL, 'R9-501', (now() AT TIME ZONE 'America/Chicago')::date, 'smoke', '[]'::jsonb, v_admin, gen_random_uuid()::text);
  PERFORM public.record_returned_check((v_result->>'allocation_set_id')::uuid, (now() AT TIME ZONE 'America/Chicago')::date, 'NSF (smoke)', v_admin, gen_random_uuid()::text);
  v_result := public.allocate_payment(v_c4, 44000, 'check', NULL, 'R9-501', (now() AT TIME ZONE 'America/Chicago')::date, 'smoke', '[]'::jsonb, v_admin, gen_random_uuid()::text);
  RESET ROLE;
  IF (v_result->>'success')::boolean IS NOT TRUE THEN RAISE EXCEPTION 'SMOKE_FAIL: admin could not re-record a returned check (G4)'; END IF;
  -- [/G4]

  -- [H3] Billing activity: no signed-in user (rep, Office or admin) can insert any billing entry, the four the screens
  -- used to write included; an ordinary entry still saves.
  FOR c IN SELECT * FROM (VALUES
      (v_rep, 'payment_returned', 'money_reversal', false), (v_rep, 'prepay_refunded_outside', 'prepay_credit', false),
      (v_admin, 'payment_allocated', 'allocation_set', false), (office_id, 'prepay_refunded_outside', NULL, false),
      (v_admin, 'apply_write_off', 'invoice', false), (office_id, 'apply_write_off', 'invoice', false),
      (v_admin, 'return_credited', 'return', false), (office_id, 'prepay_check_created', 'customer', false),
      (v_admin, 'prepay_check_created', 'customer', false), (office_id, 'prepay_applied', 'customer', false),
      (v_rep, 'prepay_applied', 'customer', false), (v_admin, 'write_off_reversed', 'invoice', false),
      (v_admin, 'commission_payment_voided', 'commission_payment', false), (v_admin, 'prepay_batch_applied', NULL, false),
      (v_rep, 'job_started', 'job', true)
    ) t(uid, ev, ent, allowed) LOOP
    PERFORM set_config('request.jwt.claim.sub', c.uid::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', c.uid, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    BEGIN
      INSERT INTO public.activity_feed (event_type, description, performed_by, related_entity_type, related_entity_id, customer_id)
      VALUES (c.ev, '[R8] client entry', c.uid, c.ent, v_c, v_c);
      v_ev := 'inserted';
    EXCEPTION WHEN insufficient_privilege THEN
      v_ev := 'refused';
    END;
    RESET ROLE;
    IF c.allowed AND v_ev <> 'inserted' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: % (%) can no longer log % (H3)', c.uid, (SELECT role FROM public.profiles WHERE id = c.uid), c.ev;
    END IF;
    IF NOT c.allowed AND v_ev <> 'refused' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: a % inserted a billing % activity entry (H3)', (SELECT role FROM public.profiles WHERE id = c.uid), c.ev;
    END IF;
  END LOOP;
  -- [/H3]

  -- [H3s] The database writes exactly one entry for each operation, from its committed record, as its actor: a manual
  -- write-off, a single-invoice prepay apply by an admin and by Office, a Prepay Credits check (G1's) and a return
  -- credit; an early-pay discount writes none. A signed-in user cannot insert write-offs directly.
  -- Round 15 (18 Dec) H4: a return closed at $0 (issue_return_credit's nothing-to-credit path: credited, total 0, no credit
  -- memo) says so; a return credited with a credit memo says "Credit issued".
  RESET ROLE;
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.invoices (id, invoice_number, customer_id, invoice_type, status, invoice_date, due_date, total_amount_cents, created_by, posted_at)
    VALUES (inv, '[R10]-' || inv, v_c2, 'chemical_sale', 'posted', (now() AT TIME ZONE 'America/Chicago')::date, (now() AT TIME ZONE 'America/Chicago')::date + 30, 10000, v_admin, now());
  INSERT INTO public.orders (id, order_number, customer_id) VALUES (ret, '[R10]-' || ret, v_c2), (ret0, '[R10]-' || ret0, v_c2);
  INSERT INTO public.returns (id, return_number, customer_id, order_id, reason, requested_by, status)
    VALUES (ret, '[R10]-' || ret, v_c2, ret, 'overstock', v_admin, 'received'),
           (ret0, '[R10]-' || ret0, v_c2, ret0, 'overstock', v_admin, 'received');
  SET LOCAL session_replication_role = origin;
  FOR c IN SELECT * FROM (VALUES ('write_off', v_admin), ('apply', v_admin), ('apply', office_id)) t(op, uid) LOOP
    PERFORM set_config('request.jwt.claim.sub', c.uid::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', c.uid, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    IF c.op = 'write_off' THEN
      PERFORM public.apply_write_off(inv, 100, '[R10] smoke reason', c.uid, gen_random_uuid()::text);
    ELSE
      PERFORM public.apply_prepay_to_invoice((SELECT id FROM public.prepay_credits WHERE customer_id = v_c2 LIMIT 1), inv, 100,
                                             c.uid, gen_random_uuid()::text);
    END IF;
    RESET ROLE;
  END LOOP;
  INSERT INTO public.write_offs (invoice_id, customer_id, amount_cents, reason, approved_by, created_by, kind)
    VALUES (inv, v_c2, 50, '[R10] early pay', v_admin, v_admin, 'early_pay_discount');
  PERFORM set_config('app.return_rpc', 'true', true);
  -- The two writes issue_return_credit makes (20261103120000 credit memo; 20270409110000 nothing to credit).
  UPDATE public.returns SET status = 'credited', total_credit_cents = 1250, credit_invoice_id = inv, credited_by = v_admin,
         credited_at = now() WHERE id = ret;
  UPDATE public.returns SET status = 'credited', total_credit_cents = 0, credited_by = v_admin, credited_at = now(),
         notes = 'Nothing to credit: none of these units was billed.' WHERE id = ret0;
  PERFORM set_config('app.return_rpc', '', true);
  FOR c IN SELECT * FROM (VALUES
      ('apply_write_off', 'invoice', inv, v_admin, 1, 'Write-off of $1.00 applied to invoice [R10]-' || inv || '. Reason: [R10] smoke reason'),
      ('prepay_applied', 'customer', v_c2, v_admin, 1, 'Applied $1.00 prepay to 1 invoice(s) for [R8] Invented prepay farm ' || v_c2),
      ('prepay_applied', 'customer', v_c2, office_id, 1, 'Applied $1.00 prepay to 1 invoice(s) for [R8] Invented prepay farm ' || v_c2),
      ('prepay_check_created', 'customer', v_c2, v_admin, 1, 'Prepay check #R8-301 ($420.00) split into 1 bucket(s)'),
      ('return_credited', 'return', ret, v_admin, 1, 'Credit issued for return [R10]-' || ret),
      ('return_credited', 'return', ret0, v_admin, 1, 'Return [R10]-' || ret0 || ' closed at $0: no credit issued')
    ) t(ev, ent, ent_id, uid, n, descr) LOOP
    IF (SELECT count(*) FROM public.activity_feed f WHERE f.event_type = c.ev AND f.related_entity_type = c.ent
          AND f.related_entity_id = c.ent_id AND f.performed_by = c.uid AND f.description = c.descr) <> c.n
       OR (SELECT count(*) FROM public.activity_feed f WHERE f.event_type = c.ev AND f.related_entity_id = c.ent_id) <>
          (CASE c.ev WHEN 'prepay_applied' THEN 2 ELSE 1 END) THEN
      RAISE EXCEPTION 'SMOKE_FAIL: the database did not write exactly one % entry by % (H3s): %', c.ev,
        (SELECT role FROM public.profiles WHERE id = c.uid),
        (SELECT string_agg(f.performed_by || ' ' || f.description, '; ') FROM public.activity_feed f WHERE f.event_type = c.ev AND f.related_entity_id = c.ent_id);
    END IF;
  END LOOP;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  BEGIN
    INSERT INTO public.write_offs (invoice_id, customer_id, amount_cents, reason, approved_by, created_by)
      VALUES (inv, v_c2, 100, '[R10] direct', v_admin, v_admin);
    RAISE EXCEPTION 'SMOKE_FAIL: an admin inserted a write-off directly (H3s)';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RESET ROLE;
  -- [/H3s]

  -- [H1n] Round 12 H1: the feed entry never makes a receipt fail. A Prepay Credits check with no number saves with
  -- exactly one entry; a check record without number, total or split count, a write-off with no author and a return
  -- credited by nobody all commit.
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  PERFORM public.create_prepay_check_splits(v_c5, NULL, '[{"label":"A","amount_cents":44000}]'::jsonb, v_admin,
                                            gen_random_uuid()::text, 44000);
  RESET ROLE;
  IF (SELECT count(*) FROM public.activity_feed f WHERE f.event_type = 'prepay_check_created' AND f.related_entity_id = v_c5) <> 1
     OR NOT EXISTS (SELECT 1 FROM public.activity_feed f WHERE f.event_type = 'prepay_check_created' AND f.related_entity_id = v_c5
                      AND f.performed_by = v_admin AND f.description = 'Prepay check (no number) ($440.00) split into 1 bucket(s)') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a check with no number did not write exactly one entry (H1n): %',
      (SELECT string_agg(f.description, '; ') FROM public.activity_feed f WHERE f.related_entity_id = v_c5);
  END IF;
  INSERT INTO public.financial_audit_log (operation_type, entity_type, entity_id, actor_user_id, new_values)
    VALUES ('prepay_credit_created', 'prepay_credit', v_c5, v_admin, '{"split_count": null}'::jsonb);
  IF NOT EXISTS (SELECT 1 FROM public.activity_feed f WHERE f.related_entity_id = v_c5
                    AND f.description = 'Prepay check (no number) ($?) split into ? bucket(s)') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a check record with no number, total or split count wrote no entry (H1n)';
  END IF;
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '', true);
  INSERT INTO public.write_offs (invoice_id, customer_id, amount_cents, reason, approved_by, created_by, kind)
    VALUES (inv, v_c2, 10, '[R12] no author', v_admin, NULL, 'write_off');
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.returns (id, return_number, customer_id, order_id, reason, requested_by, status)
    VALUES (v_c5, '[R12]-' || v_c5, v_c2, ret, 'overstock', v_admin, 'received');
  SET LOCAL session_replication_role = origin;
  PERFORM set_config('app.return_rpc', 'true', true);
  UPDATE public.returns SET status = 'credited', credited_by = NULL, credited_at = now() WHERE id = v_c5;
  PERFORM set_config('app.return_rpc', '', true);
  IF EXISTS (SELECT 1 FROM public.activity_feed f WHERE f.description LIKE '%[R12]%') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a record with no actor wrote an entry (H1n)';
  END IF;
  -- [/H1n]

  -- [H2p] Round 12 H2: every receipt writer's role is read again after its locks (in the duplicate lookup they all call
  -- there), so a role lost while waiting refuses the save: a deactivated Office user, and each kind's roles exactly.
  RESET ROLE;
  FOR c IN SELECT * FROM (VALUES
      ('allocate_payment', v_admin, true), ('allocate_payment', v_rep, true), ('allocate_payment', office_id, true),
      ('allocate_payment', appl, false), ('create_prepay_check_splits', office_id, true),
      ('create_prepay_check_splits', v_rep, false), ('edit_prepay_credit', office_id, false),
      ('edit_prepay_credit', gen_random_uuid(), false), ('some_other_writer', v_admin, false)
    ) t(kind, uid, ok) LOOP
    BEGIN
      PERFORM public._check_duplicate_receipt_20261213(v_c5, ARRAY['R12-NONE'], 1, NULL, c.uid, c.kind, NULL,
                                                       '{"payment_method": "check"}'::jsonb);
      IF NOT c.ok THEN
        RAISE EXCEPTION 'SMOKE_FAIL: the post-lock role read let % save a % receipt (H2p)',
          COALESCE((SELECT role FROM public.profiles WHERE id = c.uid), 'no profile'), c.kind;
      END IF;
    EXCEPTION WHEN insufficient_privilege THEN
      IF c.ok OR SQLERRM NOT LIKE 'RECEIPT_NOT_AUTHORIZED:%' THEN RAISE; END IF;
    END;
  END LOOP;
  SET LOCAL session_replication_role = replica;
  UPDATE public.profiles SET is_active = false WHERE id = office_id;
  SET LOCAL session_replication_role = origin;
  BEGIN
    PERFORM public._check_duplicate_receipt_20261213(v_c5, ARRAY['R12-NONE'], 1, NULL, office_id, 'allocate_payment', NULL,
                                                     '{"payment_method": "check"}'::jsonb);
    RAISE EXCEPTION 'SMOKE_FAIL: an Office user deactivated during the wait still saved a payment (H2p)';
  EXCEPTION WHEN insufficient_privilege THEN
    IF SQLERRM NOT LIKE 'RECEIPT_NOT_AUTHORIZED:%' THEN RAISE; END IF;
  END;
  SET LOCAL session_replication_role = replica;
  UPDATE public.profiles SET is_active = true WHERE id = office_id;
  SET LOCAL session_replication_role = origin;
  -- [/H2p]

  -- [H1e] The Prepay Credits edit's duplicate guard: the lookup's internal count for the edit is never redacted; a
  -- caller who is not an active admin is refused by its post-lock role read (round 12 H2) instead of getting a count; an
  -- admin cannot edit a check's number into another check's, and can edit it to a fresh number.
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  PERFORM public.create_prepay_check_splits(v_c4, 'R11-401', '[{"label":"A","amount_cents":43000}]'::jsonb, v_admin, gen_random_uuid()::text, 43000);
  PERFORM public.create_prepay_check_splits(v_c4, 'R11-402', '[{"label":"A","amount_cents":43000}]'::jsonb, v_admin, gen_random_uuid()::text, 43000);
  RESET ROLE;
  FOR c IN SELECT * FROM (VALUES (v_admin), (v_rep), (gen_random_uuid())) t(uid) LOOP
    BEGIN
      PERFORM public._check_duplicate_receipt_20261213(v_c4, ARRAY['R11-401'], 43000, NULL, c.uid, 'edit_prepay_credit', NULL,
                                                       '{"payment_method": "check"}'::jsonb);
      RAISE EXCEPTION 'SMOKE_FAIL: the edit lookup found no match (H1e)';
    EXCEPTION WHEN insufficient_privilege THEN
      IF c.uid = v_admin OR SQLERRM NOT LIKE 'RECEIPT_NOT_AUTHORIZED:%' THEN RAISE; END IF;
    WHEN SQLSTATE 'P0001' THEN
      IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
      IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
      IF c.uid IS DISTINCT FROM v_admin THEN
        RAISE EXCEPTION 'SMOKE_FAIL: the edit lookup answered a caller who is not an admin (H1e): %',
          COALESCE((SELECT role FROM public.profiles WHERE id = c.uid), 'no profile');
      END IF;
      GET STACKED DIAGNOSTICS v_text = PG_EXCEPTION_DETAIL;
      IF (v_text::jsonb ->> 'match_count') IS DISTINCT FROM '1' THEN
        RAISE EXCEPTION 'SMOKE_FAIL: the edit lookup''s count depends on the caller''s role (H1e): % for %', v_text::jsonb -> 'match_count',
          COALESCE((SELECT role FROM public.profiles WHERE id = c.uid), 'no profile');
      END IF;
    END;
  END LOOP;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.edit_prepay_credit((SELECT id FROM public.prepay_credits WHERE customer_id = v_c4 AND reference_number = 'R11-402'),
                                      NULL, 'R11-401', NULL, NULL, v_admin, gen_random_uuid()::text);
    RAISE EXCEPTION 'SMOKE_FAIL: an edit gave a check another check''s number (H1e)';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE 'PREPAY_EDIT_DUPLICATE_RECEIPT:%' THEN RAISE; END IF;
  END;
  PERFORM public.edit_prepay_credit((SELECT id FROM public.prepay_credits WHERE customer_id = v_c4 AND reference_number = 'R11-402'),
                                    NULL, 'R11-403', NULL, NULL, v_admin, gen_random_uuid()::text);
  RESET ROLE;
  IF NOT EXISTS (SELECT 1 FROM public.prepay_credits WHERE customer_id = v_c4 AND reference_number = 'R11-403') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: an admin could not edit a check to a fresh number (H1e)';
  END IF;
  -- [/H1e]

  -- [H3p] Offline processing: a job receipt staged while the applicator had the job says nothing about the job once
  -- they lose it (NOT_AUTHORIZED, not TARGET_STATE_CONFLICT).
  RESET ROLE;
  v_text := (SELECT updated_at::text FROM public.jobs WHERE id = j_ok_office);
  PERFORM set_config('request.jwt.claim.sub', appl::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', appl, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  v_key := gen_random_uuid()::text;
  v_result := public.stage_offline_action(inv, 'complete_job', j_ok_office, 1, now(), '{}'::jsonb, v_key, v_text::timestamptz);
  RESET ROLE;
  IF v_result->>'status' IS DISTINCT FROM 'received' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the assigned applicator could not stage Complete (H3p): %', v_result;
  END IF;
  SET LOCAL session_replication_role = replica;
  UPDATE public.jobs SET applicator_id = appl2, updated_at = updated_at + interval '1 second' WHERE id = j_ok_office;
  SET LOCAL session_replication_role = origin;
  SET LOCAL ROLE authenticated;
  v_result := public.process_offline_action(inv, v_key);
  RESET ROLE;
  IF v_result->>'failure_code' IS DISTINCT FROM 'NOT_AUTHORIZED' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: offline processing told an applicator who lost the job something else (H3p): %', v_result->>'failure_code';
  END IF;
  -- Round 12 H3: a receipt staged on a job that has since turned batch, or is gone, is NOT_AUTHORIZED at processing too,
  -- for the assigned applicator and for Office.
  FOR c IN SELECT * FROM (VALUES (appl, 'batch'), (appl, 'missing'), (office_id, 'batch'), (office_id, 'missing')) t(uid, what) LOOP
    v_text := (SELECT updated_at::text FROM public.jobs WHERE id = j_ok_admin);
    PERFORM set_config('request.jwt.claim.sub', c.uid::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', c.uid, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    v_key := gen_random_uuid()::text;
    v_set := gen_random_uuid();
    v_result := public.stage_offline_action(v_set, 'complete_job', j_ok_admin, 1, now(), '{}'::jsonb, v_key, v_text::timestamptz);
    RESET ROLE;
    IF v_result->>'status' IS DISTINCT FROM 'received' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: % could not stage Complete (H3p): %', c.uid, v_result;
    END IF;
    SET LOCAL session_replication_role = replica;
    IF c.what = 'batch' THEN
      UPDATE public.jobs SET stock_path = 'batch', updated_at = updated_at + interval '1 second' WHERE id = j_ok_admin;
    ELSE
      UPDATE public.offline_action_receipts SET entity_id = gen_random_uuid() WHERE client_action_id = v_set;
    END IF;
    SET LOCAL session_replication_role = origin;
    SET LOCAL ROLE authenticated;
    v_result := public.process_offline_action(v_set, v_key);
    RESET ROLE;
    SET LOCAL session_replication_role = replica;
    UPDATE public.jobs SET stock_path = 'at_completion' WHERE id = j_ok_admin;
    SET LOCAL session_replication_role = origin;
    IF v_result->>'failure_code' IS DISTINCT FROM 'NOT_AUTHORIZED' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: offline processing told % something else for a % job (H3p): %',
        (SELECT role FROM public.profiles WHERE id = c.uid), c.what, v_result->>'failure_code';
    END IF;
  END LOOP;
  -- [/H3p]

  -- [H4r] Round 12 H4: a job receipt whose completion is already saved (exact key, actor, job and payload, unexpired)
  -- returns that result before any access or version check, and processing it again returns the same; a completion
  -- under the same key with other work, or an expired one, is not taken as this receipt's result.
  FOR c IN SELECT * FROM (VALUES ('exact', '{}'::jsonb, interval '1 hour'), ('other work', '{"notes": "x"}'::jsonb, interval '1 hour'),
                                  ('expired', '{}'::jsonb, interval '-1 hour')) t(label, work, ttl) LOOP
    RESET ROLE;
    v_text := (SELECT updated_at::text FROM public.jobs WHERE id = j_ok_admin);
    PERFORM set_config('request.jwt.claim.sub', appl::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', appl, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    v_key := gen_random_uuid()::text;
    v_set := gen_random_uuid();
    v_result := public.stage_offline_action(v_set, 'complete_job', j_ok_admin, 1, now(), '{}'::jsonb, v_key, v_text::timestamptz);
    RESET ROLE;
    IF v_result->>'status' IS DISTINCT FROM 'received' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: the applicator could not stage Complete (H4r): %', v_result;
    END IF;
    -- The completion saved under this key while the reply was lost (complete_job's receipt; the job moved on).
    SET LOCAL session_replication_role = replica;
    INSERT INTO public.idempotency_keys (idempotency_key, operation, result, expires_at, request_fingerprint, request_actor_id)
      VALUES (v_key, 'complete_job',
              jsonb_build_object('success', true, 'job_id', j_ok_admin, 'record_number', 'AR-R12-' || c.label),
              now() + c.ttl,
              public._replay_fingerprint_20261015(jsonb_build_object('actor_id', appl, 'job_id', j_ok_admin, 'applied_info', c.work)),
              appl);
    UPDATE public.jobs SET updated_at = updated_at + interval '1 second' WHERE id = j_ok_admin;
    SET LOCAL session_replication_role = origin;
    SET LOCAL ROLE authenticated;
    v_result := public.process_offline_action(v_set, v_key);
    IF c.label = 'exact' AND v_result->>'status' = 'succeeded' THEN v_detail := public.process_offline_action(v_set, v_key); END IF;
    RESET ROLE;
    IF c.label = 'exact' AND (v_result->>'status' IS DISTINCT FROM 'succeeded'
         OR v_result->'result'->>'record_number' IS DISTINCT FROM 'AR-R12-exact'
         OR v_detail->>'status' IS DISTINCT FROM 'succeeded' OR v_detail->'result' IS DISTINCT FROM v_result->'result'
         OR (SELECT status FROM public.offline_action_receipts WHERE client_action_id = v_set) IS DISTINCT FROM 'succeeded') THEN
      RAISE EXCEPTION 'SMOKE_FAIL: a receipt whose completion is saved did not return it (H4r): % then %', v_result, v_detail;
    END IF;
    IF c.label <> 'exact' AND v_result->>'status' = 'succeeded' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: a receipt took a completion that is not its own (H4r, %): %', c.label, v_result;
    END IF;
  END LOOP;
  -- [/H4r]

  -- [H4c] Round 13 H2: the lost-reply path with the work as the phone sends it (fields out of order, decimal strings):
  -- staged, then completed online under the same key, then processed: the stored completion, not Office review.
  -- Round 13 H1: Office still completes a live at-completion job in progress.
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  PERFORM public.start_job(j_lost, v_admin, gen_random_uuid()::text);
  RESET ROLE;
  v_text := (SELECT updated_at::text FROM public.jobs WHERE id = j_lost);
  v_detail := jsonb_build_object('wind_speed', '5.0', 'acres_confirmed', true, 'notes', '[R13] lost reply', 'humidity', null,
    'field_acres', jsonb_build_array(
      jsonb_build_object('field_id', upper(greatest(f1, f2)::text), 'acres_applied', '2.50'),
      jsonb_build_object('field_id', least(f1, f2), 'acres_applied', '1')));
  SET LOCAL ROLE authenticated;
  v_key := gen_random_uuid()::text;
  v_set := gen_random_uuid();
  v_result := public.stage_offline_action(v_set, 'complete_job', j_lost, 1, now(), v_detail, v_key, v_text::timestamptz);
  IF v_result->>'status' IS DISTINCT FROM 'received' THEN
    RESET ROLE;
    RAISE EXCEPTION 'SMOKE_FAIL: the admin could not stage Complete (H4c): %', v_result;
  END IF;
  v_detail2 := public.complete_job(j_lost, v_detail || jsonb_build_object('expected_job_updated_at', v_text), v_admin, v_key);
  v_result := public.process_offline_action(v_set, v_key);
  RESET ROLE;
  IF v_detail2->'success' IS DISTINCT FROM 'true'::jsonb OR v_result->>'status' IS DISTINCT FROM 'succeeded'
     OR v_result->'result'->>'record_number' IS DISTINCT FROM v_detail2->>'record_number' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a completion saved online under the staged key was not this receipt''s result (H4c): %', v_result;
  END IF;
  PERFORM set_config('request.jwt.claim.sub', office_id::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', office_id, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  PERFORM public.start_job(j_live, office_id, gen_random_uuid()::text);
  RESET ROLE;
  v_text := (SELECT updated_at::text FROM public.jobs WHERE id = j_live);
  SET LOCAL ROLE authenticated;
  v_result := public.complete_job(j_live, jsonb_build_object('expected_job_updated_at', v_text, 'acres_confirmed', true,
    'field_acres', jsonb_build_array(jsonb_build_object('field_id', f3, 'acres_applied', 5))), office_id, gen_random_uuid()::text);
  RESET ROLE;
  IF v_result->'success' IS DISTINCT FROM 'true'::jsonb
     OR (SELECT status FROM public.jobs WHERE id = j_live) IS DISTINCT FROM 'completed' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: Office could not complete a live at-completion job in progress (H4c): %', v_result;
  END IF;
  -- Compatibility: a completion receipt saved before the canonical form (the work as sent) still replays online and at
  -- staging.
  v_key := gen_random_uuid()::text;
  v_detail := jsonb_build_object('wind_speed', '5.0', 'field_acres', '[]'::jsonb);
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.idempotency_keys (idempotency_key, operation, result, expires_at, request_fingerprint, request_actor_id)
    VALUES (v_key, 'complete_job', jsonb_build_object('success', true, 'job_id', j_ok_admin, 'record_number', 'AR-R13-old'),
            now() + interval '1 hour',
            public._replay_fingerprint_20261015(jsonb_build_object('actor_id', v_admin, 'job_id', j_ok_admin, 'applied_info', v_detail)),
            v_admin);
  SET LOCAL session_replication_role = origin;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  v_result := public.complete_job(j_ok_admin, v_detail || jsonb_build_object('expected_job_updated_at', now()), v_admin, v_key);
  v_detail2 := public.stage_offline_action(gen_random_uuid(), 'complete_job', j_ok_admin, 1, now(), v_detail, v_key, now());
  RESET ROLE;
  IF v_result->>'record_number' IS DISTINCT FROM 'AR-R13-old' OR v_detail2->>'status' IS DISTINCT FROM 'succeeded' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a completion receipt in the earlier form did not replay (H4c): % / %', v_result, v_detail2;
  END IF;
  -- [/H4c]

  -- [H5d] Round 13b: deliveries get the job rule. Offline staging tells only an admin that a delivery is missing (an
  -- applicator and an unassigned driver get NOT_AUTHORIZED for a missing delivery and for one that is not theirs);
  -- offline processing tells a driver who lost the delivery NOT_AUTHORIZED whether or not it changed; the assigned
  -- driver still reaches complete_delivery (and Office review: offline deliveries carry no proof).
  FOR c IN SELECT * FROM (VALUES ('applicator missing', appl, gen_random_uuid(), 'NOT_AUTHORIZED'),
                                 ('applicator not theirs', appl, d_ok, 'NOT_AUTHORIZED'),
                                 ('unassigned driver missing', drv2, gen_random_uuid(), 'NOT_AUTHORIZED'),
                                 ('unassigned driver not theirs', drv2, d_ok, 'NOT_AUTHORIZED'),
                                 ('admin missing', v_admin, gen_random_uuid(), 'TARGET_NOT_FOUND')) t(label, uid, d, want) LOOP
    RESET ROLE;
    PERFORM set_config('request.jwt.claim.sub', c.uid::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', c.uid, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    v_result := public.stage_offline_action(gen_random_uuid(), 'complete_delivery', c.d, 1, now(),
                                            '{"signed_by": "R13b"}'::jsonb, gen_random_uuid()::text, now());
    RESET ROLE;
    IF v_result->>'failure_code' IS DISTINCT FROM c.want THEN
      RAISE EXCEPTION 'SMOKE_FAIL: offline staging told the % delivery case something else (H5d): %', c.label, v_result->>'failure_code';
    END IF;
  END LOOP;
  FOR c IN SELECT * FROM (VALUES ('unchanged', false), ('changed', true)) t(label, bump) LOOP
    RESET ROLE;
    SET LOCAL session_replication_role = replica;
    UPDATE public.deliveries SET assigned_driver = drv1 WHERE id = d_ok;
    SET LOCAL session_replication_role = origin;
    v_text := (SELECT updated_at::text FROM public.deliveries WHERE id = d_ok);
    PERFORM set_config('request.jwt.claim.sub', drv1::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', drv1, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    v_key := gen_random_uuid()::text;
    v_set := gen_random_uuid();
    v_result := public.stage_offline_action(v_set, 'complete_delivery', d_ok, 1, now(), '{"signed_by": "R13b"}'::jsonb,
                                            v_key, v_text::timestamptz);
    RESET ROLE;
    IF v_result->>'status' IS DISTINCT FROM 'received' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: the assigned driver could not stage a delivery (H5d): %', v_result;
    END IF;
    SET LOCAL session_replication_role = replica;
    UPDATE public.deliveries SET assigned_driver = drv2,
           updated_at = CASE WHEN c.bump THEN updated_at + interval '1 second' ELSE updated_at END WHERE id = d_ok;
    SET LOCAL session_replication_role = origin;
    SET LOCAL ROLE authenticated;
    v_result := public.process_offline_action(v_set, v_key);
    RESET ROLE;
    IF v_result->>'failure_code' IS DISTINCT FROM 'NOT_AUTHORIZED' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: offline processing told a driver who lost the % delivery something else (H5d): %',
        c.label, v_result->>'failure_code';
    END IF;
  END LOOP;
  v_text := (SELECT updated_at::text FROM public.deliveries WHERE id = d_live);
  PERFORM set_config('request.jwt.claim.sub', drv1::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', drv1, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  v_key := gen_random_uuid()::text;
  v_set := gen_random_uuid();
  v_result := public.stage_offline_action(v_set, 'complete_delivery', d_live, 1, now(), '{"signed_by": "R13b"}'::jsonb,
                                          v_key, v_text::timestamptz);
  v_result := public.process_offline_action(v_set, v_key);
  RESET ROLE;
  -- End to end as the assigned driver: staged, then processed past the access and version checks into
  -- complete_delivery, which (since 20261022075000, Goal 5) completes nothing without saved proof and an offline payload
  -- carries none, so the receipt goes to Office review (PAYLOAD_INVALID) with the delivery untouched; the office
  -- finishes it from the delivery page.
  IF v_result->>'status' IS DISTINCT FROM 'needs_review' OR v_result->>'failure_code' IS DISTINCT FROM 'PAYLOAD_INVALID'
     OR (v_result->>'attempt_count')::int IS DISTINCT FROM 1
     OR (SELECT status FROM public.deliveries WHERE id = d_live) IS DISTINCT FROM 'in_progress' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the assigned driver''s offline delivery did not reach complete_delivery and Office review (H5d): %', v_result;
  END IF;
  -- [/H5d]

  -- [H4] Job ids: a caller who cannot read jobs gets one refusal for a missing job and for a job hidden from them, on
  -- Start, Complete and offline staging; an admin still gets the batch messages.
  FOR c IN SELECT * FROM (VALUES
      ('start office missing', 'start', office_id, gen_random_uuid(), 'Not authorized to start this job'),
      ('start applicator missing', 'start', appl, gen_random_uuid(), 'Not authorized to start this job'),
      ('start office batch', 'start', office_id, j_batch, 'Not authorized to start this job'),
      ('start other applicator batch', 'start', appl2, j_batch, 'Not authorized to start this job'),
      ('start assigned applicator batch', 'start', appl, j_batch, 'Not authorized to start this job'),
      ('start admin batch', 'start', v_admin, j_batch, 'BATCH_JOB_START_FORBIDDEN:%'),
      ('complete office missing', 'complete', office_id, gen_random_uuid(), 'Not authorized to complete this job'),
      ('complete applicator missing', 'complete', appl, gen_random_uuid(), 'Not authorized to complete this job'),
      ('complete office batch', 'complete', office_id, j_batch, 'Not authorized to complete this job'),
      ('complete other applicator batch', 'complete', appl2, j_batch, 'Not authorized to complete this job'),
      ('complete assigned applicator batch', 'complete', appl, j_batch, 'Not authorized to complete this job'),
      ('complete other applicator at_completion', 'complete', appl2, j_ok_admin, 'Not authorized to complete this job'),
      ('complete admin batch', 'complete', v_admin, j_batch, 'BATCH_JOB_COMPLETION_FORBIDDEN:%'),
      ('complete office scheduled', 'complete', office_id, j_ok_admin, 'Not authorized to complete this job'),
      ('complete office completed', 'complete', office_id, j_done, 'Not authorized to complete this job'),
      ('complete assigned applicator scheduled', 'complete', appl, j_ok_admin, 'Not authorized to complete this job'),
      ('complete assigned applicator completed', 'complete', appl, j_done, 'Not authorized to complete this job'),
      ('complete admin scheduled', 'complete', v_admin, j_ok_admin, 'Job must be in_progress before completion.%'),
      ('stage office missing', 'stage', office_id, gen_random_uuid(), 'NOT_AUTHORIZED'),
      ('stage applicator missing', 'stage', appl2, gen_random_uuid(), 'NOT_AUTHORIZED'),
      ('stage office batch', 'stage', office_id, j_batch, 'NOT_AUTHORIZED'),
      ('stage other applicator job', 'stage', appl2, j_ok_admin, 'NOT_AUTHORIZED'),
      ('stage assigned applicator batch', 'stage', appl, j_batch, 'NOT_AUTHORIZED'),
      ('stage rep not owner missing', 'stage', rep2, gen_random_uuid(), 'NOT_AUTHORIZED'),
      ('stage rep not owner batch', 'stage', rep2, j_batch, 'NOT_AUTHORIZED'),
      ('stage rep not owner job', 'stage', rep2, j_ok_admin, 'NOT_AUTHORIZED'),
      ('stage admin missing', 'stage', v_admin, gen_random_uuid(), 'TARGET_NOT_FOUND')
    ) t(label, fn, uid, job, want) LOOP
    PERFORM set_config('request.jwt.claim.sub', c.uid::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', c.uid, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    IF c.fn = 'stage' THEN
      v_result := public.stage_offline_action(gen_random_uuid(), 'complete_job', c.job, 1, now(), '{}'::jsonb,
                                              gen_random_uuid()::text, now());
      RESET ROLE;
      IF v_result->>'failure_code' IS DISTINCT FROM c.want THEN
        RAISE EXCEPTION 'SMOKE_FAIL: offline staging told % something else (H4): %', c.label, v_result->>'failure_code';
      END IF;
    ELSE
      BEGIN
        IF c.fn = 'start' THEN
          v_result := public.start_job(c.job, c.uid, gen_random_uuid()::text);
        ELSE
          v_result := public.complete_job(c.job, '{}'::jsonb, c.uid, gen_random_uuid()::text);
        END IF;
        RAISE EXCEPTION 'SMOKE_FAIL: % went through (H4): %', c.label, v_result;
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
        IF SQLERRM NOT LIKE c.want THEN
          RAISE EXCEPTION 'SMOKE_FAIL: % told something else (H4): %', c.label, SQLERRM;
        END IF;
      END;
      RESET ROLE;
    END IF;
  END LOOP;
  -- [/H4]

  -- [H1c] Round 15 H1: an admin whose access went while a choice save waited is refused at the save and at a replay.
  RESET ROLE;
  FOR c IN SELECT * FROM (VALUES ('demoted'), ('deactivated'), ('denied the page'), ('still admin')) t(label) LOOP
    PERFORM set_config('request.jwt.claim.sub', office_id::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', office_id, 'role', 'authenticated')::text, true);
    SET LOCAL session_replication_role = replica;
    UPDATE public.profiles SET role = CASE c.label WHEN 'demoted' THEN 'office' ELSE 'admin' END,
      is_active = c.label <> 'deactivated',
      denied_pages = CASE c.label WHEN 'denied the page' THEN ARRAY['brand-vs-generic'] ELSE '{}'::text[] END
     WHERE id = office_id;
    SET LOCAL session_replication_role = origin;
    FOREACH v_text IN ARRAY ARRAY['save', 'replay'] LOOP
      BEGIN
        PERFORM public._cmp_choice('r15', CASE v_text WHEN 'save' THEN '{"success": true}'::jsonb END, 'r15-' || c.label);
        IF c.label <> 'still admin' THEN
          RAISE EXCEPTION 'SMOKE_FAIL: a % admin got through a comparison choice % (H1c)', c.label, v_text;
        END IF;
      EXCEPTION WHEN insufficient_privilege THEN
        IF c.label = 'still admin' OR SQLERRM <> 'CMP_ACCESS_DENIED' THEN RAISE; END IF;
      END;
    END LOOP;
  END LOOP;
  SET LOCAL session_replication_role = replica;
  UPDATE public.profiles SET role = 'office', is_active = true, denied_pages = '{}'::text[] WHERE id = office_id;
  SET LOCAL session_replication_role = origin;
  -- [/H1c]

  -- [H1l] Round 15 H1, class: the label correction writer reads the admin role again, after its caller's locks.
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', office_id::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', office_id, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM public._apply_label_correction(gen_random_uuid(), '[]'::jsonb, NULL, NULL, NULL);
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'ADMIN_REQUIRED' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: the label correction writer did not read the admin role again (H1l): %', SQLERRM;
    END IF;
  END;
  -- [/H1l]

  -- [H2t] Round 15 H2: different times never share a fingerprint; one moment written two ways still does.
  IF (SELECT count(DISTINCT public._complete_job_work_canonical(jsonb_build_object('actual_end_time', t)))
        FROM unnest(ARRAY['2026-06-01 10:00:00+00', '2026-06-01 10:00:00+00 BC', '2026-06-01 10:00:00.000001+00',
                          'infinity', '-infinity']) t) <> 5
     OR public._complete_job_work_canonical('{"actual_end_time": "2026-06-01T10:00:00Z"}')
        IS DISTINCT FROM public._complete_job_work_canonical('{"actual_end_time": "2026-06-01 05:00:00.000-05"}') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the completion fingerprint confuses times (H2t)';
  END IF;
  -- [/H2t]

  -- [H3b] Round 15 H3: only a caller who reads jobs learns that a job is missing.
  FOR c IN SELECT * FROM (VALUES
      ('office missing', office_id, gen_random_uuid(), '42501'), ('office existing', office_id, j_done, '42501'),
      ('applicator missing', appl2, gen_random_uuid(), '42501'), ('applicator existing', appl2, j_done, '42501'),
      ('admin missing', v_admin, gen_random_uuid(), 'P0002'), ('rep missing', v_rep, gen_random_uuid(), 'P0002'),
      ('admin existing', v_admin, j_done, 'none')) t(label, uid, job, want) LOOP
    PERFORM set_config('request.jwt.claim.sub', c.uid::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', c.uid, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    v_text := 'none';
    BEGIN
      PERFORM * FROM public.get_job_billed_customers(c.job);
    EXCEPTION WHEN insufficient_privilege OR no_data_found THEN v_text := SQLSTATE;
    END;
    RESET ROLE;
    IF v_text <> c.want THEN
      RAISE EXCEPTION 'SMOKE_FAIL: billed customers told % something else (H3b): %', c.label, v_text;
    END IF;
  END LOOP;
  -- [/H3b]

  -- [R16H3] Round 16 H3: an explicit null field_acres (refused by complete_job) never inherits the success of the same
  -- work completed with acres omitted (planned acres) under the same key: not on an online retry, not at offline staging
  -- or processing.
  -- The assigned applicator may omit acres (planned acres); Admin starts the jobs.
  FOR c IN SELECT * FROM (VALUES ('online retry', j_n1), ('offline staging', j_n2), ('offline processing', j_n3)) t(label, job) LOOP
    PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    PERFORM public.start_job(c.job, v_admin, gen_random_uuid()::text);
    RESET ROLE;
    v_text := (SELECT updated_at::text FROM public.jobs WHERE id = c.job);
    v_key := gen_random_uuid()::text;
    PERFORM set_config('request.jwt.claim.sub', appl::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', appl, 'role', 'authenticated')::text, true);
    v_detail := jsonb_build_object('notes', '[R16] omitted acres', 'field_acres', NULL::jsonb);
    SET LOCAL ROLE authenticated;
    IF c.label = 'offline processing' THEN
      -- Staged first (the phone), then the same key completed online with acres omitted, then processed. Staging stores
      -- omitted acres and now refuses an explicit null, so the null is put in the stored work directly: processing must
      -- not match it to the saved completion either.
      v_set := gen_random_uuid();
      v_detail2 := public.stage_offline_action(v_set, 'complete_job', c.job, 1, now(), v_detail - 'field_acres', v_key, v_text::timestamptz);
      RESET ROLE;
      IF v_detail2->>'status' IS DISTINCT FROM 'received' THEN
        RAISE EXCEPTION 'SMOKE_FAIL: the applicator could not stage Complete (R16H3): %', v_detail2;
      END IF;
      UPDATE public.offline_action_receipts SET request_payload = request_payload || jsonb_build_object('field_acres', NULL::jsonb)
       WHERE client_action_id = v_set;
      SET LOCAL ROLE authenticated;
    END IF;
    v_result := public.complete_job(c.job, jsonb_build_object('notes', '[R16] omitted acres'), appl, v_key);
    IF v_result->'success' IS DISTINCT FROM 'true'::jsonb THEN
      RESET ROLE;
      RAISE EXCEPTION 'SMOKE_FAIL: the applicator could not complete with planned acres (R16H3): %', v_result;
    END IF;
    v_ev := 'no refusal';
    v_detail2 := NULL;
    BEGIN
      IF c.label = 'online retry' THEN
        v_detail2 := public.complete_job(c.job, v_detail, appl, v_key);
      ELSIF c.label = 'offline processing' THEN
        v_detail2 := public.process_offline_action(v_set, v_key);
      ELSE
        v_set := gen_random_uuid();
        v_detail2 := public.stage_offline_action(v_set, 'complete_job', c.job, 1, now(), v_detail, v_key, v_text::timestamptz);
        IF v_detail2->>'status' = 'received' THEN
          v_detail2 := public.process_offline_action(v_set, v_key);
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN v_ev := SQLERRM;
    END;
    RESET ROLE;
    IF v_detail2->'success' = 'true'::jsonb OR v_detail2->>'status' = 'succeeded'
       OR (c.label = 'online retry' AND v_ev NOT LIKE 'FIELD_ACRES_INVALID: the acres sprayed must be sent as a list of fields.%')
       OR (c.label = 'offline staging' AND v_ev NOT LIKE 'FIELD_ACRES_INVALID: the acres sprayed must be sent as a list of fields.%') THEN
      RAISE EXCEPTION 'SMOKE_FAIL: an explicit null field_acres inherited the saved completion on % (R16H3): % / %', c.label, v_ev, v_detail2;
    END IF;
  END LOOP;
  -- [/R16H3]
  -- [R17] Round 17 H1: signed zero acres ("-0"), which the writer refuses, never replays a completion saved with 0 acres,
  -- online or at offline staging, while equivalent valid formats ("0.00", ".0", the number 0) still replay it.
  -- Round 17 H2: an invalid applied volume (negative, NaN, Infinity) is refused online and at staging; omitted, 0 and a
  -- positive volume complete, online and offline.
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  PERFORM public.start_job(x, v_admin, gen_random_uuid()::text) FROM unnest(ARRAY[j_r1, j_r2, j_r3, j_r4, j_r5]) x;
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', appl::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', appl, 'role', 'authenticated')::text, true);
  v_key := gen_random_uuid()::text;
  SET LOCAL ROLE authenticated;
  v_result := public.complete_job(j_r1, jsonb_build_object('field_acres', jsonb_build_array(
    jsonb_build_object('field_id', f7, 'acres_applied', '2'), jsonb_build_object('field_id', f8, 'acres_applied', '0'))), appl, v_key);
  RESET ROLE;
  IF v_result->'success' IS DISTINCT FROM 'true'::jsonb THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the applicator could not complete with 0 acres on one field (R17): %', v_result;
  END IF;
  FOR c IN SELECT * FROM (VALUES ('"0.00"'::jsonb, true), ('".0"', true), ('0', true), ('"-0"', false), ('"-0.0"', false)) t(acres, ok) LOOP
    v_ev := 'none';
    v_detail2 := NULL;
    SET LOCAL ROLE authenticated;
    BEGIN
      v_detail2 := public.complete_job(j_r1, jsonb_build_object('field_acres', jsonb_build_array(
        jsonb_build_object('field_id', f7, 'acres_applied', '2'), jsonb_build_object('field_id', f8, 'acres_applied', c.acres))), appl, v_key);
    EXCEPTION WHEN OTHERS THEN v_ev := SQLERRM;
    END;
    RESET ROLE;
    IF (c.ok AND v_detail2->>'record_number' IS DISTINCT FROM v_result->>'record_number')
       OR (NOT c.ok AND (v_detail2 IS NOT NULL OR v_ev NOT LIKE 'FIELD_ACRES_INVALID: acres sprayed must be a number of 0 or more%')) THEN
      RAISE EXCEPTION 'SMOKE_FAIL: acres % on a retry of a saved completion gave the wrong answer (R17): % / %', c.acres, v_ev, v_detail2;
    END IF;
  END LOOP;
  v_text := (SELECT updated_at::text FROM public.jobs WHERE id = j_r5);
  FOR c IN SELECT * FROM (VALUES ('staging -0 acres', j_r1,
        jsonb_build_object('field_acres', jsonb_build_array(jsonb_build_object('field_id', f7, 'acres_applied', '2'),
                                                             jsonb_build_object('field_id', f8, 'acres_applied', '-0'))),
        'FIELD_ACRES_INVALID: acres sprayed must be a number of 0 or more%'),
      ('staging negative volume', j_r5, jsonb_build_object('actual_gallons_applied', '-5'), 'APPLIED_VOLUME_INVALID:%')) t(label, job, work, want) LOOP
    v_ev := 'none';
    v_detail2 := NULL;
    SET LOCAL ROLE authenticated;
    BEGIN
      v_detail2 := public.stage_offline_action(gen_random_uuid(), 'complete_job', c.job, 1, now(), c.work,
        CASE WHEN c.job = j_r1 THEN v_key ELSE gen_random_uuid()::text END, v_text::timestamptz);
    EXCEPTION WHEN OTHERS THEN v_ev := SQLERRM;
    END;
    RESET ROLE;
    IF v_detail2 IS NOT NULL OR v_ev NOT LIKE c.want THEN
      RAISE EXCEPTION 'SMOKE_FAIL: % was not refused (R17): % / %', c.label, v_ev, v_detail2;
    END IF;
  END LOOP;
  FOR v_bad IN SELECT * FROM unnest(ARRAY['"-5"'::jsonb, '-1', '"NaN"', '"Infinity"', '"-Infinity"', '"abc"']) LOOP
    v_ev := 'none';
    v_detail2 := NULL;
    SET LOCAL ROLE authenticated;
    BEGIN
      v_detail2 := public.complete_job(j_r2, jsonb_build_object('actual_gallons_applied', v_bad), appl, gen_random_uuid()::text);
    EXCEPTION WHEN OTHERS THEN v_ev := SQLERRM;
    END;
    RESET ROLE;
    IF v_detail2 IS NOT NULL OR v_ev NOT LIKE 'APPLIED_VOLUME_INVALID:%' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: volume % was not refused online (R17): % / %', v_bad, v_ev, v_detail2;
    END IF;
  END LOOP;
  SET LOCAL ROLE authenticated;
  PERFORM public.complete_job(j_r2, '{"notes": "[R17] no volume"}'::jsonb, appl, gen_random_uuid()::text);
  PERFORM public.complete_job(j_r3, '{"actual_gallons_applied": "0"}'::jsonb, appl, gen_random_uuid()::text);
  PERFORM public.complete_job(j_r4, '{"actual_gallons_applied": "12.5"}'::jsonb, appl, gen_random_uuid()::text);
  v_key := gen_random_uuid()::text;
  v_set := gen_random_uuid();
  v_detail2 := public.stage_offline_action(v_set, 'complete_job', j_r5, 1, now(), '{"actual_gallons_applied": 0}'::jsonb, v_key, v_text::timestamptz);
  v_detail2 := public.process_offline_action(v_set, v_key);
  RESET ROLE;
  IF v_detail2->>'status' IS DISTINCT FROM 'succeeded'
     OR (SELECT count(*) FROM public.job_applied_info i JOIN public.jobs j ON j.id = i.job_id AND j.status = 'completed'
          WHERE (i.job_id, i.actual_gallons_applied) IN ((j_r3, 0), (j_r4, 12.5), (j_r5, 0))
             OR (i.job_id = j_r2 AND i.actual_gallons_applied IS NULL)) <> 4
     OR (SELECT count(*) FROM public.application_records r WHERE r.source_type = 'job' AND r.source_id IN (j_r2, j_r3, j_r4, j_r5)
          AND r.total_volume IS NOT DISTINCT FROM CASE r.source_id WHEN j_r4 THEN 12.5 WHEN j_r2 THEN NULL ELSE 0 END) <> 4 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: omitted, 0 and positive volume did not complete online and offline (R17): %', v_detail2;
  END IF;
  -- [/R17]
  -- [R18T] Round 18 H3: a start or end time that is not a finite date and time is refused online and at staging
  -- (APPLIED_TIME_INVALID); a real start time completes and dates the legal record.
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  PERFORM public.start_job(x, v_admin, gen_random_uuid()::text) FROM unnest(ARRAY[j_t1, j_t2]) x;
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', appl::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', appl, 'role', 'authenticated')::text, true);
  FOR v_bad IN SELECT * FROM unnest(ARRAY['{"actual_start_time": "infinity"}'::jsonb, '{"actual_end_time": "-infinity"}',
                                          '{"actual_start_time": "not a time"}']) LOOP
    v_ev := 'none';
    v_detail2 := NULL;
    SET LOCAL ROLE authenticated;
    BEGIN
      v_detail2 := public.complete_job(j_t1, v_bad, appl, gen_random_uuid()::text);
    EXCEPTION WHEN OTHERS THEN v_ev := SQLERRM;
    END;
    RESET ROLE;
    IF v_detail2 IS NOT NULL OR v_ev NOT LIKE 'APPLIED_TIME_INVALID:%' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: completion times % were not refused online (R18T): % / %', v_bad, v_ev, v_detail2;
    END IF;
  END LOOP;
  v_ev := 'none';
  v_detail2 := NULL;
  SET LOCAL ROLE authenticated;
  BEGIN
    v_detail2 := public.stage_offline_action(gen_random_uuid(), 'complete_job', j_t2, 1, now(),
      '{"actual_start_time": "infinity"}'::jsonb, gen_random_uuid()::text, (SELECT updated_at FROM public.jobs WHERE id = j_t2));
  EXCEPTION WHEN OTHERS THEN v_ev := SQLERRM;
  END;
  RESET ROLE;
  IF v_detail2 IS NOT NULL OR v_ev NOT LIKE 'APPLIED_TIME_INVALID:%' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: an infinite start time was not refused at staging (R18T): % / %', v_ev, v_detail2;
  END IF;
  SET LOCAL ROLE authenticated;
  v_result := public.complete_job(j_t1, '{"actual_start_time": "2026-06-01T15:00:00Z", "actual_end_time": "2026-06-01T17:00:00Z"}'::jsonb,
    appl, gen_random_uuid()::text);
  RESET ROLE;
  IF v_result->'success' IS DISTINCT FROM 'true'::jsonb
     OR (SELECT application_date FROM public.application_records WHERE source_type = 'job' AND source_id = j_t1) IS DISTINCT FROM DATE '2026-06-01' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a real start time did not complete and date the record (R18T): %', v_result;
  END IF;
  -- [/R18T]
  -- [R18A] Round 18 H5: planned acreage on quote lines, job fields and jobs is blank or a finite number of 0 or more,
  -- whoever writes it (checked with triggers off: the constraints alone).
  RESET ROLE;
  SET LOCAL session_replication_role = replica;
  FOR c IN SELECT * FROM (VALUES (-1::numeric, false), ('NaN', false), ('Infinity', false), (NULL, true), (0, true), (13.33, true)) t(acres, ok) LOOP
    FOR v_text IN SELECT * FROM unnest(ARRAY['quote_items', 'job_fields', 'jobs']) LOOP
      v_ev := 'saved';
      BEGIN
        IF v_text = 'quote_items' THEN
          INSERT INTO public.quote_items (quote_id, section_id, product_id, acres) VALUES (booking, section, gen_random_uuid(), c.acres);
        ELSIF v_text = 'job_fields' THEN
          UPDATE public.job_fields SET acres_to_treat = c.acres WHERE job_id = j_n1;
        ELSE
          UPDATE public.jobs SET total_acres = c.acres WHERE id = j_n1;
        END IF;
      EXCEPTION WHEN check_violation OR numeric_value_out_of_range THEN v_ev := SQLSTATE;
      END;
      IF (v_ev = 'saved') IS DISTINCT FROM c.ok THEN
        RAISE EXCEPTION 'SMOKE_FAIL: % acres % gave % (R18A)', v_text, c.acres, v_ev;
      END IF;
    END LOOP;
  END LOOP;
  SET LOCAL session_replication_role = origin;
  -- [/R18A]
  -- [R19P] Round 19 H2: a pending receipt whose stored work the writer refuses (here a negative volume) never takes a
  -- saved result for that work; processing sends it to Office review (PAYLOAD_INVALID).
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  PERFORM public.start_job(j_p1, v_admin, gen_random_uuid()::text);
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', appl::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', appl, 'role', 'authenticated')::text, true);
  v_key := gen_random_uuid()::text;
  v_set := gen_random_uuid();
  v_text := (SELECT updated_at::text FROM public.jobs WHERE id = j_p1);
  SET LOCAL ROLE authenticated;
  v_detail2 := public.stage_offline_action(v_set, 'complete_job', j_p1, 1, now(), '{"notes": "[R19] cached"}'::jsonb, v_key,
    v_text::timestamptz);
  RESET ROLE;
  IF v_detail2->>'status' IS DISTINCT FROM 'received' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the applicator could not stage Complete (R19P): %', v_detail2;
  END IF;
  v_detail := '{"actual_gallons_applied": -5}'::jsonb;
  UPDATE public.offline_action_receipts SET request_payload = v_detail WHERE client_action_id = v_set;
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.idempotency_keys (idempotency_key, operation, result, expires_at, request_fingerprint, request_actor_id)
    VALUES (v_key, 'complete_job', jsonb_build_object('success', true, 'job_id', j_p1, 'record_number', 'AR-R19-cached'),
            now() + interval '1 hour',
            public._replay_fingerprint_20261015(jsonb_build_object('actor_id', appl, 'job_id', j_p1,
              'applied_info', public._complete_job_work_canonical(v_detail))),
            appl);
  SET LOCAL session_replication_role = origin;
  SET LOCAL ROLE authenticated;
  v_result := public.process_offline_action(v_set, v_key);
  RESET ROLE;
  IF v_result->>'status' IS DISTINCT FROM 'needs_review' OR v_result->>'failure_code' IS DISTINCT FROM 'PAYLOAD_INVALID' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: stored work the writer refuses took a saved result (R19P): %', v_result;
  END IF;
  -- [/R19P]
  -- [R19A] Round 19 H3: master field and legal record acres are blank or finite and 0 or more; Complete refuses a job whose
  -- planned acres (job field, else master field) are not, even on rows saved before the checks.
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  PERFORM public.start_job(x, v_admin, gen_random_uuid()::text) FROM unnest(ARRAY[j_u1, j_u2, j_u3, j_p2]) x;
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', appl::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', appl, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  v_result := public.complete_job(j_u3, '{"notes": "[R19] planned acres"}'::jsonb, appl, gen_random_uuid()::text);
  RESET ROLE;
  IF v_result->'success' IS DISTINCT FROM 'true'::jsonb THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a job planned at 5 acres did not complete (R19A): %', v_result;
  END IF;
  SET LOCAL session_replication_role = replica;
  FOR c IN SELECT * FROM (VALUES (-1::numeric, false), ('NaN', false), ('Infinity', false), (0, true), (7.5, true)) t(acres, ok) LOOP
    FOR v_text IN SELECT * FROM unnest(ARRAY['fields', 'application_record_fields', 'application_records.total_acres',
                                             'application_records.planned_acres']) LOOP
      v_ev := 'saved';
      BEGIN
        IF v_text = 'fields' THEN
          UPDATE public.fields SET total_acres = c.acres WHERE id = f11;
        ELSIF v_text = 'application_record_fields' THEN
          UPDATE public.application_record_fields SET acres = c.acres
           WHERE application_record_id = (v_result->>'application_record_id')::uuid;
        ELSIF v_text = 'application_records.total_acres' THEN
          UPDATE public.application_records SET total_acres = c.acres WHERE id = (v_result->>'application_record_id')::uuid;
        ELSE
          UPDATE public.application_records SET planned_acres = c.acres WHERE id = (v_result->>'application_record_id')::uuid;
        END IF;
      EXCEPTION WHEN check_violation OR numeric_value_out_of_range THEN v_ev := SQLSTATE;
      END;
      IF (v_ev = 'saved') IS DISTINCT FROM c.ok THEN
        RAISE EXCEPTION 'SMOKE_FAIL: % acres % gave % (R19A)', v_text, c.acres, v_ev;
      END IF;
    END LOOP;
  END LOOP;
  SET LOCAL session_replication_role = origin;
  -- Rows saved before the checks: a job field at NaN, a blank job field whose master field is at NaN (its column is
  -- numeric(10,2), so it cannot hold Infinity), and a job total of -3.
  SET CONSTRAINTS ALL IMMEDIATE;  -- fires pending deferred checks, so the tables can be altered
  ALTER TABLE public.job_fields DROP CONSTRAINT IF EXISTS job_fields_acres_to_treat_finite_nonneg_chk;
  ALTER TABLE public.fields DROP CONSTRAINT IF EXISTS fields_total_acres_finite_nonneg_chk;
  UPDATE public.job_fields SET acres_to_treat = 'NaN' WHERE job_id = j_u1;
  UPDATE public.job_fields SET acres_to_treat = NULL WHERE job_id = j_u2;
  UPDATE public.fields SET total_acres = 'NaN' WHERE id = f10;
  ALTER TABLE public.jobs DROP CONSTRAINT IF EXISTS jobs_total_acres_finite_nonneg_chk;
  UPDATE public.jobs SET total_acres = -3 WHERE id = j_p2;
  SET CONSTRAINTS ALL DEFERRED;  -- back to commit-time checks (the only immediate deferrable one is a return_items key)
  FOR c IN SELECT * FROM (VALUES ('job field NaN', j_u1), ('master field NaN', j_u2), ('job total -3', j_p2)) t(label, job) LOOP
    v_ev := 'none';
    v_detail2 := NULL;
    SET LOCAL ROLE authenticated;
    BEGIN
      v_detail2 := public.complete_job(c.job, '{"notes": "[R19] planned acres"}'::jsonb, appl, gen_random_uuid()::text);
    EXCEPTION WHEN OTHERS THEN v_ev := SQLERRM;
    END;
    RESET ROLE;
    IF v_detail2 IS NOT NULL OR v_ev NOT LIKE 'FIELD_ACRES_INVALID: this job''s planned acres%' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: % was filed (R19A): % / %', c.label, v_ev, v_detail2;
    END IF;
  END LOOP;
  -- [/R19A]
  -- [R20L] Round 20 H1: a completion receipt stored by the earlier stager after this release committed (an invocation
  -- already running; no staged_version, field_acres dropped, the snapshot still matching) goes to Office review at
  -- processing (PAYLOAD_INVALID) and the job is not completed with planned acres.
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  PERFORM public.start_job(j_l1, v_admin, gen_random_uuid()::text);
  RESET ROLE;
  v_key := gen_random_uuid()::text;
  v_set := gen_random_uuid();
  -- The earlier stager's insert: it names no staged_version.
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.offline_action_receipts (client_action_id, actor_id, operation, entity_id, schema_version,
      client_created_at, entity_snapshot_at, request_payload, idempotency_key)
    VALUES (v_set, appl, 'complete_job', j_l1, 1, now(), (SELECT updated_at FROM public.jobs WHERE id = j_l1),
            '{"notes": "[R20] legacy in flight"}'::jsonb, v_key);
  SET LOCAL session_replication_role = origin;
  PERFORM set_config('request.jwt.claim.sub', appl::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', appl, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  v_result := public.process_offline_action(v_set, v_key);
  RESET ROLE;
  IF v_result->>'status' IS DISTINCT FROM 'needs_review' OR v_result->>'failure_code' IS DISTINCT FROM 'PAYLOAD_INVALID'
     OR (SELECT status FROM public.jobs WHERE id = j_l1) IS DISTINCT FROM 'in_progress'
     OR EXISTS (SELECT 1 FROM public.application_records WHERE source_type = 'job' AND source_id = j_l1) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a receipt from the earlier stager was processed (R20L): % / job %', v_result,
      (SELECT status FROM public.jobs WHERE id = j_l1);
  END IF;
  -- The new stager marks what it stores.
  IF EXISTS (SELECT 1 FROM public.offline_action_receipts r
              WHERE r.operation = 'complete_job' AND r.client_action_id <> v_set AND r.staged_version IS DISTINCT FROM 1
                AND r.idempotency_key NOT LIKE 'r18-%') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: the new stager stored a completion receipt without staged_version (R20L)';
  END IF;
  -- [/R20L]
  -- [R20S] Round 20 (round 7 check): a completion with no start time is dated by the stored start; a stored start that
  -- is not a real time is refused (APPLIED_TIME_INVALID) and nothing is completed.
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  PERFORM public.start_job(x, v_admin, gen_random_uuid()::text) FROM unnest(ARRAY[j_s1, j_s2]) x;
  RESET ROLE;
  -- Round 21 checks job_applied_info times itself; without that check (as before this release) Complete still refuses.
  v_saved_chk := (SELECT pg_get_constraintdef(oid) FROM pg_constraint
                   WHERE conrelid = 'public.job_applied_info'::regclass AND conname = 'job_applied_info_times_finite_chk');
  SET CONSTRAINTS ALL IMMEDIATE;
  ALTER TABLE public.job_applied_info DROP CONSTRAINT IF EXISTS job_applied_info_times_finite_chk;
  SET CONSTRAINTS ALL DEFERRED;
  SET LOCAL session_replication_role = replica;
  UPDATE public.job_applied_info SET actual_start_time = '2026-05-02T15:00:00Z' WHERE job_id = j_s1;
  UPDATE public.job_applied_info SET actual_start_time = 'infinity' WHERE job_id = j_s2;
  SET LOCAL session_replication_role = origin;
  IF (SELECT count(*) FROM public.job_applied_info WHERE job_id IN (j_s1, j_s2)) <> 2 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: Start did not store a start time (R20S)';
  END IF;
  PERFORM set_config('request.jwt.claim.sub', appl::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', appl, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  v_result := public.complete_job(j_s1, '{"notes": "[R20] no start"}'::jsonb, appl, gen_random_uuid()::text);
  RESET ROLE;
  IF v_result->'success' IS DISTINCT FROM 'true'::jsonb
     OR (SELECT application_date FROM public.application_records WHERE source_type = 'job' AND source_id = j_s1) IS DISTINCT FROM DATE '2026-05-02' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a completion with no start time was not dated by the stored start (R20S): %', v_result;
  END IF;
  v_ev := 'none';
  v_detail2 := NULL;
  SET LOCAL ROLE authenticated;
  BEGIN
    v_detail2 := public.complete_job(j_s2, '{"notes": "[R20] no start"}'::jsonb, appl, gen_random_uuid()::text);
  EXCEPTION WHEN OTHERS THEN v_ev := SQLERRM;
  END;
  RESET ROLE;
  IF v_detail2 IS NOT NULL OR v_ev NOT LIKE 'APPLIED_TIME_INVALID:%' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a stored infinite start dated the record (R20S): % / %', v_ev, v_detail2;
  END IF;
  -- Put the round 21 check back for the parts after this one.
  SET LOCAL session_replication_role = replica;
  UPDATE public.job_applied_info SET actual_start_time = now() WHERE job_id = j_s2;
  SET LOCAL session_replication_role = origin;
  IF v_saved_chk IS NOT NULL THEN
    SET CONSTRAINTS ALL IMMEDIATE;
    EXECUTE 'ALTER TABLE public.job_applied_info ADD CONSTRAINT job_applied_info_times_finite_chk ' || v_saved_chk;
    SET CONSTRAINTS ALL DEFERRED;
  END IF;
  -- [/R20S]
  -- [R21P] Round 21 (privileges): the job's applicator may write job_applied_info directly (RLS), and the table refuses
  -- negative, NaN or infinite gallons and infinite times whoever writes them; the legal record's volume and date too.
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  PERFORM public.start_job(j_c1, v_admin, gen_random_uuid()::text);
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', appl::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', appl, 'role', 'authenticated')::text, true);
  FOR c IN SELECT * FROM (VALUES
      ('gallons -5', 'actual_gallons_applied = -5', false), ('gallons NaN', 'actual_gallons_applied = ''NaN''', false),
      ('gallons Infinity', 'actual_gallons_applied = ''Infinity''', false), ('start infinity', 'actual_start_time = ''infinity''', false),
      ('end -infinity', 'actual_end_time = ''-infinity''', false), ('gallons 12.5', 'actual_gallons_applied = 12.5', true),
      ('gallons blank', 'actual_gallons_applied = NULL', true),
      ('real times', 'actual_start_time = ''2026-06-02T15:00:00Z'', actual_end_time = ''2026-06-02T16:00:00Z''', true)) t(label, sets, ok) LOOP
    v_ev := 'saved';
    SET LOCAL ROLE authenticated;
    BEGIN
      EXECUTE 'UPDATE public.job_applied_info SET ' || c.sets || ' WHERE job_id = $1' USING j_c1;
      GET DIAGNOSTICS v_text = ROW_COUNT;
      IF v_text <> '1' THEN v_ev := 'no row (RLS)'; END IF;
    EXCEPTION WHEN check_violation THEN v_ev := SQLSTATE;
    END;
    RESET ROLE;
    IF (v_ev = 'saved') IS DISTINCT FROM c.ok OR v_ev = 'no row (RLS)' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: the applicator''s direct % gave % (R21P)', c.label, v_ev;
    END IF;
  END LOOP;
  SET LOCAL ROLE authenticated;
  v_result := public.complete_job(j_c1, '{"notes": "[R21] figures"}'::jsonb, appl, gen_random_uuid()::text);
  RESET ROLE;
  IF v_result->'success' IS DISTINCT FROM 'true'::jsonb THEN
    RAISE EXCEPTION 'SMOKE_FAIL: valid figures did not complete (R21P): %', v_result;
  END IF;
  SET LOCAL session_replication_role = replica;
  FOR c IN SELECT * FROM (VALUES ('volume -1', 'total_volume = -1', false), ('volume NaN', 'total_volume = ''NaN''', false),
      ('volume Infinity', 'total_volume = ''Infinity''', false), ('date infinity', 'application_date = ''infinity''', false),
      ('volume 0', 'total_volume = 0', true), ('volume 12.5', 'total_volume = 12.5', true),
      ('date real', 'application_date = DATE ''2026-06-02''', true)) t(label, sets, ok) LOOP
    v_ev := 'saved';
    BEGIN
      EXECUTE 'UPDATE public.application_records SET ' || c.sets || ' WHERE id = $1' USING (v_result->>'application_record_id')::uuid;
    EXCEPTION WHEN check_violation THEN v_ev := SQLSTATE;
    END;
    IF (v_ev = 'saved') IS DISTINCT FROM c.ok THEN
      RAISE EXCEPTION 'SMOKE_FAIL: the legal record''s % gave % (R21P)', c.label, v_ev;
    END IF;
  END LOOP;
  SET LOCAL session_replication_role = origin;
  -- [/R21P]
  -- [R22] Round 22 (round 8 H1, Taha option 1b): on a booking-backed job planned at 0 acres with a product line, 0 acres
  -- sprayed (typed on every field, or not sent) is refused online and goes to Office review offline, with nothing
  -- written; 5 acres completes, draws and bills the booked quantity; a 0-acre plan with no product completes as before.
  RESET ROLE;
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.products (product_name, unit_size, epa_registration, product_form, inventory_unit)
    VALUES ('[R22] product ' || j_z1, 'Gal', '999999-99922', 'liquid', 'Gal') RETURNING id INTO p22;
  INSERT INTO public.inventory (product_id, location, quantity_available, quantity_prebooked, manufactured_at_delivery)
    VALUES (p22, 'Main Warehouse', 100, 0, false);
  INSERT INTO public.job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit, cost_per_unit_cents, price_per_unit_cents, sort_order)
    SELECT j, p22, 8, 'Gal', NULL, NULL, 2000, 5000, 1 FROM unnest(ARRAY[j_z1, j_z2, j_z4]) j;
  SET LOCAL session_replication_role = origin;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  PERFORM public.start_job(x, v_admin, gen_random_uuid()::text) FROM unnest(ARRAY[j_z1, j_z2, j_z3, j_z4]) x;
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', appl::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', appl, 'role', 'authenticated')::text, true);
  -- Refused online: 0 typed on the field (what Field View sends untouched for a 0-acre plan), and acres not sent.
  FOR c IN SELECT * FROM (VALUES
      ('typed 0', j_z1, jsonb_build_object('field_acres', jsonb_build_array(jsonb_build_object('field_id', f13, 'acres_applied', 0)))),
      ('not sent', j_z4, '{"notes": "[R22] no acres"}'::jsonb)) t(label, job, work) LOOP
    v_ev := 'none';
    v_detail2 := NULL;
    SET LOCAL ROLE authenticated;
    BEGIN
      v_detail2 := public.complete_job(c.job, c.work, appl, gen_random_uuid()::text);
    EXCEPTION WHEN raise_exception THEN v_ev := SQLERRM;
    END;
    RESET ROLE;
    IF v_detail2 IS NOT NULL
       OR v_ev IS DISTINCT FROM 'NOTHING_SPRAYED: Every field on this job has 0 acres sprayed. Enter the acres actually sprayed, or cancel the job. Nothing was completed.'
       OR (SELECT status FROM public.jobs WHERE id = c.job) IS DISTINCT FROM 'in_progress'
       OR EXISTS (SELECT 1 FROM public.application_records WHERE source_type = 'job' AND source_id = c.job)
       OR EXISTS (SELECT 1 FROM public.inventory_transactions WHERE job_id = c.job)
       OR (SELECT quantity_available FROM public.inventory WHERE product_id = p22 AND location = 'Main Warehouse') <> 100 THEN
      RAISE EXCEPTION 'SMOKE_FAIL: 0 acres sprayed (%) on a 0-acre plan with product was filed (R22): % / %', c.label, v_ev, v_detail2;
    END IF;
  END LOOP;
  -- Offline: the same work staged and processed goes to Office review, never succeeded.
  v_key := gen_random_uuid()::text;
  v_set := gen_random_uuid();
  v_text := (SELECT updated_at::text FROM public.jobs WHERE id = j_z1);
  SET LOCAL ROLE authenticated;
  v_detail2 := public.stage_offline_action(v_set, 'complete_job', j_z1, 1, now(),
    jsonb_build_object('field_acres', jsonb_build_array(jsonb_build_object('field_id', f13, 'acres_applied', 0))), v_key, v_text::timestamptz);
  v_result := public.process_offline_action(v_set, v_key);
  RESET ROLE;
  IF v_detail2->>'status' IS DISTINCT FROM 'received' OR v_result->>'status' IS DISTINCT FROM 'needs_review'
     OR v_result->>'failure_code' IS DISTINCT FROM 'PAYLOAD_INVALID'
     OR (SELECT status FROM public.jobs WHERE id = j_z1) IS DISTINCT FROM 'in_progress'
     OR EXISTS (SELECT 1 FROM public.application_records WHERE source_type = 'job' AND source_id = j_z1)
     OR EXISTS (SELECT 1 FROM public.inventory_transactions WHERE job_id = j_z1) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: offline 0 acres on a 0-acre plan with product was not sent to review (R22): % / %', v_detail2, v_result;
  END IF;
  -- 5 acres sprayed on the 0-acre plan: completes, stock and the record take the booked 8 Gal, the record bills 5 acres.
  SET LOCAL ROLE authenticated;
  v_result := public.complete_job(j_z2, jsonb_build_object('field_acres', jsonb_build_array(jsonb_build_object('field_id', f14, 'acres_applied', 5))),
    appl, gen_random_uuid()::text);
  RESET ROLE;
  IF v_result->'success' IS DISTINCT FROM 'true'::jsonb
     OR (SELECT status FROM public.jobs WHERE id = j_z2) IS DISTINCT FROM 'completed'
     OR (SELECT sprayed_revision FROM public.application_records WHERE id = (v_result->>'application_record_id')::uuid) IS DISTINCT FROM 1
     OR (SELECT total_acres FROM public.application_records WHERE id = (v_result->>'application_record_id')::uuid) IS DISTINCT FROM 5
     OR (SELECT (product_data->0->>'quantity')::numeric FROM public.application_records WHERE id = (v_result->>'application_record_id')::uuid) IS DISTINCT FROM 8
     OR (SELECT sum(quantity) FROM public.inventory_transactions WHERE job_id = j_z2 AND transaction_type = 'job_applied') IS DISTINCT FROM 8
     OR (SELECT quantity_available FROM public.inventory WHERE product_id = p22 AND location = 'Main Warehouse') <> 92 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: 5 acres on a 0-acre plan did not complete, draw and record the booked quantity (R22): % / record % / stock %',
      v_result, (SELECT row_to_json(ar)::text FROM public.application_records ar WHERE id = (v_result->>'application_record_id')::uuid),
      (SELECT quantity_available FROM public.inventory WHERE product_id = p22 AND location = 'Main Warehouse');
  END IF;
  -- No product: 0 typed on a 0-acre plan completes as before (nothing to draw or bill per product).
  SET LOCAL ROLE authenticated;
  v_result := public.complete_job(j_z3, jsonb_build_object('field_acres', jsonb_build_array(jsonb_build_object('field_id', f15, 'acres_applied', 0))),
    appl, gen_random_uuid()::text);
  RESET ROLE;
  IF v_result->'success' IS DISTINCT FROM 'true'::jsonb
     OR (SELECT status FROM public.jobs WHERE id = j_z3) IS DISTINCT FROM 'completed'
     OR (SELECT sprayed_revision FROM public.application_records WHERE id = (v_result->>'application_record_id')::uuid) IS NOT NULL
     OR EXISTS (SELECT 1 FROM public.inventory_transactions WHERE job_id = j_z3) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a 0-acre plan with no product did not complete as before (R22): %', v_result;
  END IF;
  -- [/R22]
  -- [R23] Round 23 (release review round 10). H1: a sales rep writes job_applied_info only on a job they may Start and
  -- Complete; the selling rep's saved start still dates the legal record, and the crew applicator and admin still write.
  -- H2: only the definer stager and processor write offline receipts (stage then process still succeeds).
  -- H3: a product rate is blank or finite on the booking line and the job's line; the scheduler and Complete refuse
  -- older non-finite rows, and a direct-quantity booking still schedules and completes with its quantity.
  DECLARE
    j23a uuid := gen_random_uuid(); j23b uuid := gen_random_uuid(); j23c uuid := gen_random_uuid(); j23d uuid := gen_random_uuid();
    f23a uuid := gen_random_uuid(); f23c uuid := gen_random_uuid(); f23d uuid := gen_random_uuid();
    q23 uuid := gen_random_uuid(); s23 uuid := gen_random_uuid(); s23b uuid := gen_random_uuid();
    p23 uuid; v23 jsonb; v23e text; v23n integer; v23chk text; v23rec uuid;
  BEGIN
    RESET ROLE;
    SET LOCAL session_replication_role = replica;
    INSERT INTO public.products (product_name, unit_size, epa_registration, product_form, inventory_unit)
      VALUES ('[R23] product ' || j23a, 'Gal', '999999-99923', 'liquid', 'Gal') RETURNING id INTO p23;
    INSERT INTO public.inventory (product_id, location, quantity_available, quantity_prebooked, manufactured_at_delivery)
      VALUES (p23, 'Main Warehouse', 100, 0, false);
    INSERT INTO public.jobs (id, job_number, customer_id, job_date, status, created_by, total_acres, stock_path,
                             quote_id, quote_section_id, season, applicator_id)
      SELECT j, j::text, customer, (now() AT TIME ZONE 'America/Chicago')::date, 'scheduled', v_admin, 5, 'at_completion', booking, section, 2026, appl
      FROM unnest(ARRAY[j23a, j23b, j23c, j23d]) j;
    INSERT INTO public.fields (id, customer_id, field_name, crop_type, total_acres)
      SELECT f, customer, '[R23] field ' || f, 'soybeans', 20 FROM unnest(ARRAY[f23a, f23c, f23d]) f;
    INSERT INTO public.job_fields (job_id, field_id, acres_to_treat, sort_order)
      VALUES (j23a, f23a, 5, 1), (j23c, f23c, 5, 1), (j23d, f23d, 5, 1);
    INSERT INTO public.job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit, cost_per_unit_cents, price_per_unit_cents, sort_order)
      VALUES (j23c, p23, 8, 'Gal', 1.6, 'Gal', 2000, 5000, 1);
    SET LOCAL session_replication_role = origin;

    -- H1: an unrelated active rep (Jobs access, not this booking's rep) can neither add nor change the start time.
    PERFORM set_config('request.jwt.claim.sub', rep2::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', rep2, 'role', 'authenticated')::text, true);
    v23e := 'none';
    SET LOCAL ROLE authenticated;
    BEGIN
      INSERT INTO public.job_applied_info (job_id, actual_start_time) VALUES (j23b, '2026-11-02 15:00+00');
    EXCEPTION WHEN insufficient_privilege THEN v23e := SQLSTATE;
    END;
    RESET ROLE;
    IF v23e IS DISTINCT FROM '42501' OR EXISTS (SELECT 1 FROM public.job_applied_info WHERE job_id = j23b) THEN
      RAISE EXCEPTION 'SMOKE_FAIL: an unrelated sales rep added a start time to a job (R23 H1): %', v23e;
    END IF;
    -- The selling rep saves the start time.
    PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    INSERT INTO public.job_applied_info (job_id, actual_start_time) VALUES (j23a, '2026-12-01 15:00+00');
    RESET ROLE;
    PERFORM set_config('request.jwt.claim.sub', rep2::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', rep2, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    UPDATE public.job_applied_info SET actual_start_time = '2026-11-02 15:00+00' WHERE job_id = j23a;
    GET DIAGNOSTICS v23n = ROW_COUNT;
    RESET ROLE;
    IF v23n <> 0 OR (SELECT actual_start_time FROM public.job_applied_info WHERE job_id = j23a) IS DISTINCT FROM '2026-12-01 15:00+00'::timestamptz THEN
      RAISE EXCEPTION 'SMOKE_FAIL: an unrelated sales rep changed a job''s start time (R23 H1): % rows', v23n;
    END IF;
    -- The crew applicator and an admin still write it.
    FOR c IN SELECT * FROM (VALUES (appl, 5), (v_admin, 6)) t(uid, wind) LOOP
      PERFORM set_config('request.jwt.claim.sub', c.uid::text, true);
      PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', c.uid, 'role', 'authenticated')::text, true);
      SET LOCAL ROLE authenticated;
      UPDATE public.job_applied_info SET wind_speed = c.wind WHERE job_id = j23a;
      GET DIAGNOSTICS v23n = ROW_COUNT;
      RESET ROLE;
      IF v23n <> 1 THEN
        RAISE EXCEPTION 'SMOKE_FAIL: % could no longer write job_applied_info on its job (R23 H1)', c.uid;
      END IF;
    END LOOP;
    -- Start keeps the saved time and Complete dates the legal record by it (Central date of 09:00 CST, 1 Dec 2026).
    PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    PERFORM public.start_job(x, v_admin, gen_random_uuid()::text) FROM unnest(ARRAY[j23a, j23c, j23d]) x;
    RESET ROLE;
    PERFORM set_config('request.jwt.claim.sub', appl::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', appl, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    v23 := public.complete_job(j23a, jsonb_build_object('field_acres', jsonb_build_array(jsonb_build_object('field_id', f23a, 'acres_applied', 5))),
      appl, gen_random_uuid()::text);
    RESET ROLE;
    IF v23->'success' IS DISTINCT FROM 'true'::jsonb
       OR (SELECT application_date FROM public.application_records WHERE id = (v23->>'application_record_id')::uuid) IS DISTINCT FROM '2026-12-01'::date THEN
      RAISE EXCEPTION 'SMOKE_FAIL: the selling rep''s saved start did not date the record (R23 H1): % / %', v23,
        (SELECT application_date FROM public.application_records WHERE id = (v23->>'application_record_id')::uuid);
    END IF;

    -- H2: no role but the owner writes offline receipts; service_role still reads them.
    IF NOT has_table_privilege('service_role', 'public.offline_action_receipts', 'SELECT')
       OR has_table_privilege('service_role', 'public.offline_action_receipts', 'INSERT')
       OR has_table_privilege('service_role', 'public.offline_action_receipts', 'UPDATE')
       OR has_table_privilege('service_role', 'public.offline_action_receipts', 'DELETE')
       OR has_table_privilege('service_role', 'public.offline_action_receipts', 'TRUNCATE')
       OR has_any_column_privilege('service_role', 'public.offline_action_receipts', 'INSERT')
       OR has_any_column_privilege('service_role', 'public.offline_action_receipts', 'UPDATE')
       OR has_any_column_privilege('authenticated', 'public.offline_action_receipts', 'INSERT, UPDATE')
       OR has_any_column_privilege('anon', 'public.offline_action_receipts', 'INSERT, UPDATE') THEN
      RAISE EXCEPTION 'SMOKE_FAIL: a role other than the owner can still write offline receipts (R23 H2)';
    END IF;
    v23e := 'none';
    SET LOCAL ROLE service_role;
    BEGIN
      UPDATE public.offline_action_receipts SET status = 'succeeded', staged_version = 1 WHERE false;
    EXCEPTION WHEN insufficient_privilege THEN v23e := SQLSTATE;
    END;
    RESET ROLE;
    IF v23e IS DISTINCT FROM '42501' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: service_role could still update offline receipts (R23 H2): %', v23e;
    END IF;
    -- The stager and processor still write: an offline completion with acres stages and succeeds.
    v_key := gen_random_uuid()::text;
    v_set := gen_random_uuid();
    v_text := (SELECT updated_at::text FROM public.jobs WHERE id = j23c);
    SET LOCAL ROLE authenticated;
    v_detail2 := public.stage_offline_action(v_set, 'complete_job', j23c, 1, now(),
      jsonb_build_object('field_acres', jsonb_build_array(jsonb_build_object('field_id', f23c, 'acres_applied', 5))), v_key, v_text::timestamptz);
    v_result := public.process_offline_action(v_set, v_key);
    RESET ROLE;
    IF v_detail2->>'status' IS DISTINCT FROM 'received' OR v_result->>'status' IS DISTINCT FROM 'succeeded'
       OR (SELECT staged_version FROM public.offline_action_receipts WHERE idempotency_key = v_key) IS DISTINCT FROM 1
       OR (SELECT status FROM public.jobs WHERE id = j23c) IS DISTINCT FROM 'completed'
       OR (SELECT (product_data->0->>'rate_per_acre')::numeric FROM public.application_records
            WHERE source_type = 'job' AND source_id = j23c) IS DISTINCT FROM 1.6 THEN
      RAISE EXCEPTION 'SMOKE_FAIL: stage then process no longer completes an offline job (R23 H2): % / %', v_detail2, v_result;
    END IF;

    -- H3: new non-finite rates are refused on the booking line and the job's line.
    FOR c IN SELECT * FROM (VALUES ('quote NaN'), ('quote Infinity'), ('job NaN'), ('job -Infinity')) t(label) LOOP
      v23e := 'none';
      BEGIN
        SET LOCAL session_replication_role = replica;
        IF c.label LIKE 'quote%' THEN
          INSERT INTO public.quote_items (quote_id, section_id, product_id, sort_order, price_per_unit, current_cost, total_units_needed, acres, actual_rate, rate_unit)
            VALUES (booking, section, p23, 9, 10, 1, 8, 5, split_part(c.label, ' ', 2)::numeric, 'Gal');
        ELSE
          INSERT INTO public.job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit, cost_per_unit_cents, price_per_unit_cents, sort_order)
            VALUES (j23b, p23, 8, 'Gal', split_part(c.label, ' ', 2)::numeric, 'Gal', 2000, 5000, 9);
        END IF;
      EXCEPTION WHEN check_violation THEN v23e := SQLERRM;
      END;
      SET LOCAL session_replication_role = origin;
      IF v23e NOT LIKE (CASE c.label LIKE 'quote%' WHEN true THEN '%quote_items_actual_rate_finite_chk%' ELSE '%job_chemicals_rate_per_acre_finite_chk%' END) THEN
        RAISE EXCEPTION 'SMOKE_FAIL: a non-finite rate was saved (% , R23 H3): %', c.label, v23e;
      END IF;
    END LOOP;
    -- A direct-quantity booking line (8 Gal, no rate) schedules and completes with its quantity.
    SET LOCAL session_replication_role = replica;
    INSERT INTO public.quotes (id, quote_number, customer_id, created_by, salesman_id, status, is_planned)
      VALUES (q23, q23::text, customer, v_admin, v_admin, 'draft', true);
    INSERT INTO public.quote_sections (id, quote_id, section_name, sort_order) VALUES (s23, q23, 'A', 0), (s23b, q23, 'B', 1);
    INSERT INTO public.quote_items (quote_id, section_id, product_id, sort_order, price_per_unit, current_cost, total_units_needed, acres, actual_rate, rate_unit, unit_size, price_unit)
      VALUES (q23, s23, p23, 0, 10, 1, 8, 0, NULL, 'Gal', 'Gal', 'Gal');
    SET LOCAL session_replication_role = origin;
    PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    v23 := public.create_job_from_quote_section(q23, s23, v_admin, gen_random_uuid()::text);
    PERFORM public.start_job((v23->>'job_id')::uuid, v_admin, gen_random_uuid()::text);
    v_result := public.complete_job((v23->>'job_id')::uuid, '{}'::jsonb, v_admin, gen_random_uuid()::text);
    RESET ROLE;
    v23rec := (v_result->>'application_record_id')::uuid;
    IF v_result->'success' IS DISTINCT FROM 'true'::jsonb
       OR (SELECT (product_data->0->>'quantity')::numeric FROM public.application_records WHERE id = v23rec) IS DISTINCT FROM 8
       OR (SELECT product_data->0->'rate_per_acre' FROM public.application_records WHERE id = v23rec) IS DISTINCT FROM 'null'::jsonb THEN
      RAISE EXCEPTION 'SMOKE_FAIL: a direct-quantity booking did not schedule and complete with its quantity (R23 H3): % / %', v23, v_result;
    END IF;
    -- An older non-finite booking rate (saved before the check) is refused by the scheduler, with no job made.
    v23chk := (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'quote_items_actual_rate_finite_chk');
    SET CONSTRAINTS ALL IMMEDIATE;
    ALTER TABLE public.quote_items DROP CONSTRAINT IF EXISTS quote_items_actual_rate_finite_chk;
    SET LOCAL session_replication_role = replica;
    INSERT INTO public.quote_items (quote_id, section_id, product_id, sort_order, price_per_unit, current_cost, total_units_needed, acres, actual_rate, rate_unit, unit_size, price_unit)
      VALUES (q23, s23b, p23, 0, 10, 1, 8, 5, 'NaN', 'Gal', 'Gal', 'Gal');
    SET LOCAL session_replication_role = origin;
    IF v23chk IS NOT NULL THEN
      EXECUTE 'ALTER TABLE public.quote_items ADD CONSTRAINT quote_items_actual_rate_finite_chk ' || v23chk;
    END IF;
    SET CONSTRAINTS ALL DEFERRED;
    v23e := 'none';
    SET LOCAL ROLE authenticated;
    BEGIN
      v23 := public.create_job_from_quote_section(q23, s23b, v_admin, gen_random_uuid()::text);
    EXCEPTION WHEN check_violation THEN v23e := SQLERRM;
    END;
    RESET ROLE;
    IF v23e NOT LIKE '%job_chemicals_rate_per_acre_finite_chk%'
       OR EXISTS (SELECT 1 FROM public.jobs WHERE quote_section_id = s23b) THEN
      RAISE EXCEPTION 'SMOKE_FAIL: the scheduler copied a non-finite booking rate to a job (R23 H3): %', v23e;
    END IF;
    -- An older non-finite job rate is refused by Complete online and sent to Office review offline, nothing written.
    v23chk := (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'job_chemicals_rate_per_acre_finite_chk');
    SET CONSTRAINTS ALL IMMEDIATE;
    ALTER TABLE public.job_chemicals DROP CONSTRAINT IF EXISTS job_chemicals_rate_per_acre_finite_chk;
    SET LOCAL session_replication_role = replica;
    INSERT INTO public.job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit, cost_per_unit_cents, price_per_unit_cents, sort_order)
      VALUES (j23d, p23, 8, 'Gal', 'NaN', 'Gal', 2000, 5000, 1);
    SET LOCAL session_replication_role = origin;
    IF v23chk IS NOT NULL THEN
      EXECUTE 'ALTER TABLE public.job_chemicals ADD CONSTRAINT job_chemicals_rate_per_acre_finite_chk ' || v23chk;
    END IF;
    SET CONSTRAINTS ALL DEFERRED;
    PERFORM set_config('request.jwt.claim.sub', appl::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', appl, 'role', 'authenticated')::text, true);
    v23e := 'none';
    v23 := NULL;
    SET LOCAL ROLE authenticated;
    BEGIN
      v23 := public.complete_job(j23d, jsonb_build_object('field_acres', jsonb_build_array(jsonb_build_object('field_id', f23d, 'acres_applied', 5))),
        appl, gen_random_uuid()::text);
    EXCEPTION WHEN invalid_parameter_value THEN v23e := SQLERRM;
    END;
    RESET ROLE;
    IF v23 IS NOT NULL
       OR v23e IS DISTINCT FROM 'JOB_RATE_INVALID: a product on this job has a rate that is not a real number. Correct the product''s rate on the job, then complete it. Nothing was completed.'
       OR (SELECT status FROM public.jobs WHERE id = j23d) IS DISTINCT FROM 'in_progress'
       OR EXISTS (SELECT 1 FROM public.application_records WHERE source_type = 'job' AND source_id = j23d)
       OR EXISTS (SELECT 1 FROM public.inventory_transactions WHERE job_id = j23d) THEN
      RAISE EXCEPTION 'SMOKE_FAIL: Complete filed a non-finite product rate (R23 H3): % / %', v23e, v23;
    END IF;
    v_key := gen_random_uuid()::text;
    v_set := gen_random_uuid();
    v_text := (SELECT updated_at::text FROM public.jobs WHERE id = j23d);
    SET LOCAL ROLE authenticated;
    v_detail2 := public.stage_offline_action(v_set, 'complete_job', j23d, 1, now(),
      jsonb_build_object('field_acres', jsonb_build_array(jsonb_build_object('field_id', f23d, 'acres_applied', 5))), v_key, v_text::timestamptz);
    v_result := public.process_offline_action(v_set, v_key);
    RESET ROLE;
    IF v_result->>'status' IS DISTINCT FROM 'needs_review' OR v_result->>'failure_code' IS DISTINCT FROM 'PAYLOAD_INVALID'
       OR (SELECT status FROM public.jobs WHERE id = j23d) IS DISTINCT FROM 'in_progress'
       OR EXISTS (SELECT 1 FROM public.application_records WHERE source_type = 'job' AND source_id = j23d) THEN
      RAISE EXCEPTION 'SMOKE_FAIL: an offline completion filed a non-finite product rate (R23 H3): % / %', v_detail2, v_result;
    END IF;
  END;
  -- [/R23]
  -- [R24] Round 24 (release review round 11). H1: a rep may not write job_applied_info on their own batch job.
  -- H2: a direct start-time correction after staging sends the offline completion to review; a print does not.
  -- H3: staging answers another actor's receipt key or id with one generic conflict; an own retry returns the receipt.
  DECLARE
    ja uuid := gen_random_uuid(); jb uuid := gen_random_uuid(); jc uuid := gen_random_uuid(); jd uuid := gen_random_uuid();
    fc uuid := gen_random_uuid(); fd uuid := gen_random_uuid();
    w24 jsonb; e24 text; e24b text; s24 text; k24 text; a24 uuid; t24 text; v_n integer;
  BEGIN
    RESET ROLE;
    SET LOCAL session_replication_role = replica;
    INSERT INTO public.jobs (id, job_number, customer_id, job_date, status, created_by, total_acres, stock_path,
                             quote_id, quote_section_id, season, applicator_id)
      SELECT j.id, j.id::text, customer, (now() AT TIME ZONE 'America/Chicago')::date, 'scheduled', v_admin, 5, j.path, booking, section, 2026, appl
      FROM (VALUES (ja, 'at_completion'), (jb, 'batch'), (jc, 'at_completion'), (jd, 'at_completion')) j(id, path);
    INSERT INTO public.fields (id, customer_id, field_name, crop_type, total_acres)
      SELECT f, customer, '[R24] field ' || f, 'soybeans', 20 FROM unnest(ARRAY[fc, fd]) f;
    INSERT INTO public.job_fields (job_id, field_id, acres_to_treat, sort_order) VALUES (jc, fc, 5, 1), (jd, fd, 5, 1);
    SET LOCAL session_replication_role = origin;
    -- H1: the selling rep is refused on their batch job and still writes their at-completion job.
    PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
    e24 := 'none';
    SET LOCAL ROLE authenticated;
    BEGIN
      INSERT INTO public.job_applied_info (job_id, actual_start_time) VALUES (jb, '2026-12-01 15:00+00');
    EXCEPTION WHEN insufficient_privilege THEN e24 := SQLSTATE;
    END;
    INSERT INTO public.job_applied_info (job_id, actual_start_time) VALUES (ja, '2026-12-01 15:00+00');
    RESET ROLE;
    IF e24 IS DISTINCT FROM '42501' OR EXISTS (SELECT 1 FROM public.job_applied_info WHERE job_id = jb)
       OR NOT EXISTS (SELECT 1 FROM public.job_applied_info WHERE job_id = ja) THEN
      RAISE EXCEPTION 'SMOKE_FAIL: a rep wrote completion data on their own batch job, or not on their at-completion job (R24 H1): %', e24;
    END IF;
    -- Every column: gallons too, on a new row and on a row the batch job already has.
    e24 := 'none';
    SET LOCAL ROLE authenticated;
    BEGIN
      INSERT INTO public.job_applied_info (job_id, actual_gallons_applied) VALUES (jb, 40);
    EXCEPTION WHEN insufficient_privilege THEN e24 := SQLSTATE;
    END;
    RESET ROLE;
    INSERT INTO public.job_applied_info (job_id, actual_gallons_applied) VALUES (jb, 10);
    SET LOCAL ROLE authenticated;
    UPDATE public.job_applied_info SET actual_gallons_applied = 40, actual_start_time = '2026-12-01 15:00+00' WHERE job_id = jb;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RESET ROLE;
    IF e24 IS DISTINCT FROM '42501' OR v_n <> 0
       OR (SELECT actual_gallons_applied FROM public.job_applied_info WHERE job_id = jb) IS DISTINCT FROM 10
       OR (SELECT actual_start_time FROM public.job_applied_info WHERE job_id = jb) IS NOT NULL THEN
      RAISE EXCEPTION 'SMOKE_FAIL: a rep wrote gallons or a start time on their own batch job (R24 H1): % / % rows', e24, v_n;
    END IF;
    -- H2: both jobs start, the applicator stages each completion (no start time in the work) with the job's version.
    PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    PERFORM public.start_job(x, v_admin, gen_random_uuid()::text) FROM unnest(ARRAY[jc, jd]) x;
    RESET ROLE;
    PERFORM set_config('request.jwt.claim.sub', appl::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', appl, 'role', 'authenticated')::text, true);
    s24 := (SELECT updated_at::text FROM public.jobs WHERE id = jc);
    t24 := (SELECT updated_at::text FROM public.jobs WHERE id = jd);
    a24 := gen_random_uuid();
    k24 := gen_random_uuid()::text;
    v_set := gen_random_uuid();
    v_key := gen_random_uuid()::text;
    SET LOCAL ROLE authenticated;
    w24 := public.stage_offline_action(a24, 'complete_job', jc, 1, now(),
      jsonb_build_object('field_acres', jsonb_build_array(jsonb_build_object('field_id', fc, 'acres_applied', 5))), k24, s24::timestamptz);
    v_detail2 := public.stage_offline_action(v_set, 'complete_job', jd, 1, now(),
      jsonb_build_object('field_acres', jsonb_build_array(jsonb_build_object('field_id', fd, 'acres_applied', 5))), v_key, t24::timestamptz);
    RESET ROLE;
    -- An admin corrects jc's start time directly; jd is only printed.
    PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    UPDATE public.job_applied_info SET actual_start_time = '2026-11-20 15:00+00' WHERE job_id = jc;
    RESET ROLE;
    UPDATE public.jobs SET printed_at = now(), last_printed_by = v_admin WHERE id = jd;  -- as the print audit writes it
    IF (SELECT updated_at::text FROM public.jobs WHERE id = jd) IS DISTINCT FROM t24 THEN
      RAISE EXCEPTION 'SMOKE_FAIL: a print-only update advanced the job version (R24 H2)';
    END IF;
    PERFORM set_config('request.jwt.claim.sub', appl::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', appl, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    v_result := public.process_offline_action(a24, k24);
    v_detail := public.process_offline_action(v_set, v_key);
    RESET ROLE;
    IF w24->>'status' IS DISTINCT FROM 'received' OR v_result->>'status' IS DISTINCT FROM 'needs_review'
       OR (SELECT status FROM public.jobs WHERE id = jc) IS DISTINCT FROM 'in_progress'
       OR EXISTS (SELECT 1 FROM public.application_records WHERE source_type = 'job' AND source_id = jc) THEN
      RAISE EXCEPTION 'SMOKE_FAIL: a start-time correction after staging was filed by the offline completion (R24 H2): % / % / %', w24, v_result,
        (SELECT application_date FROM public.application_records WHERE source_type = 'job' AND source_id = jc);
    END IF;
    IF v_detail->>'status' IS DISTINCT FROM 'succeeded' OR (SELECT status FROM public.jobs WHERE id = jd) IS DISTINCT FROM 'completed' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: a print-only update sent the offline completion to review (R24 H2): % / %', v_detail2, v_detail;
    END IF;
    -- H3: another actor using the applicator's receipt key, or its id, gets the same generic conflict.
    PERFORM set_config('request.jwt.claim.sub', rep2::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', rep2, 'role', 'authenticated')::text, true);
    e24 := 'none'; e24b := 'none';
    SET LOCAL ROLE authenticated;
    BEGIN
      PERFORM public.stage_offline_action(gen_random_uuid(), 'complete_job', jc, 1, now(),
        jsonb_build_object('field_acres', jsonb_build_array(jsonb_build_object('field_id', fc, 'acres_applied', 5))), k24, s24::timestamptz);
    EXCEPTION WHEN OTHERS THEN e24 := SQLSTATE || ' ' || SQLERRM;
    END;
    BEGIN
      PERFORM public.stage_offline_action(a24, 'complete_job', jc, 1, now(),
        jsonb_build_object('field_acres', jsonb_build_array(jsonb_build_object('field_id', fc, 'acres_applied', 5))), gen_random_uuid()::text, s24::timestamptz);
    EXCEPTION WHEN OTHERS THEN e24b := SQLSTATE || ' ' || SQLERRM;
    END;
    RESET ROLE;
    IF e24 IS DISTINCT FROM 'P0001 OFFLINE_STAGE_CONFLICT' OR e24b IS DISTINCT FROM e24 THEN
      RAISE EXCEPTION 'SMOKE_FAIL: staging told another actor whose receipt key or id it hit (R24 H3): key % / id %', e24, e24b;
    END IF;
    -- The applicator's own retry returns their receipt.
    PERFORM set_config('request.jwt.claim.sub', appl::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', appl, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    w24 := public.stage_offline_action(a24, 'complete_job', jc, 1, (w24->>'client_created_at')::timestamptz,
      jsonb_build_object('field_acres', jsonb_build_array(jsonb_build_object('field_id', fc, 'acres_applied', 5))), k24, s24::timestamptz);
    RESET ROLE;
    IF (w24->>'client_action_id')::uuid IS DISTINCT FROM a24 OR w24->>'status' IS DISTINCT FROM 'needs_review' THEN
      RAISE EXCEPTION 'SMOKE_FAIL: the applicator''s own staging retry did not return their receipt (R24 H3): %', w24;
    END IF;
  END;
  -- [/R24]
  -- [R25] Round 25 (release review round 12, H2): job_applied_info is written directly only while the job is
  -- scheduled or in progress. On a completed, invoiced or cancelled job the selling rep, the crew applicator and an
  -- admin change nothing and cannot add a row; earlier parts show pre-completion writes and Complete still work.
  DECLARE
    jx uuid := gen_random_uuid(); jy uuid := gen_random_uuid(); jz uuid := gen_random_uuid(); jw uuid := gen_random_uuid();
    n25 integer; e25 text;
  BEGIN
    RESET ROLE;
    SET LOCAL session_replication_role = replica;
    INSERT INTO public.jobs (id, job_number, customer_id, job_date, status, created_by, total_acres, stock_path,
                             quote_id, quote_section_id, season, applicator_id)
      SELECT j.id, j.id::text, customer, (now() AT TIME ZONE 'America/Chicago')::date, j.st, v_admin, 5, 'at_completion', booking, section, 2026, appl
      FROM (VALUES (jx, 'completed'), (jy, 'invoiced'), (jz, 'cancelled'), (jw, 'completed')) j(id, st);
    INSERT INTO public.job_applied_info (job_id, actual_start_time, actual_gallons_applied, wind_speed)
      SELECT j, '2026-12-01 15:00+00', 10, 5 FROM unnest(ARRAY[jx, jy, jz]) j;
    SET LOCAL session_replication_role = origin;
    FOR c IN SELECT * FROM (VALUES (v_rep), (appl), (v_admin)) t(uid) LOOP
      PERFORM set_config('request.jwt.claim.sub', c.uid::text, true);
      PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', c.uid, 'role', 'authenticated')::text, true);
      e25 := 'none';
      SET LOCAL ROLE authenticated;
      UPDATE public.job_applied_info SET actual_start_time = '2026-11-02 15:00+00', actual_gallons_applied = 99, wind_speed = 30
       WHERE job_id IN (jx, jy, jz);
      GET DIAGNOSTICS n25 = ROW_COUNT;
      BEGIN
        INSERT INTO public.job_applied_info (job_id, actual_start_time, actual_gallons_applied) VALUES (jw, '2026-11-02 15:00+00', 99);
      EXCEPTION WHEN insufficient_privilege THEN e25 := SQLSTATE;
      END;
      RESET ROLE;
      IF n25 <> 0 OR e25 IS DISTINCT FROM '42501'
         OR (SELECT count(*) FROM public.job_applied_info WHERE job_id IN (jx, jy, jz)
               AND actual_start_time = '2026-12-01 15:00+00' AND actual_gallons_applied = 10 AND wind_speed = 5) <> 3
         OR EXISTS (SELECT 1 FROM public.job_applied_info WHERE job_id = jw) THEN
        RAISE EXCEPTION 'SMOKE_FAIL: % changed or added completion data on a closed job (R25 H2): % rows, insert %', c.uid, n25, e25;
      END IF;
    END LOOP;
  END;
  -- [/R25]
  -- [G3] Admin and Office still start at-completion jobs.
  FOR c IN SELECT * FROM (VALUES (v_admin, j_ok_admin), (office_id, j_ok_office)) t(uid, job) LOOP
    PERFORM set_config('request.jwt.claim.sub', c.uid::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', c.uid, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    v_result := public.start_job(c.job, c.uid, gen_random_uuid()::text);
    RESET ROLE;
    IF v_result->>'status' IS DISTINCT FROM 'in_progress'
       OR NOT EXISTS (SELECT 1 FROM public.jobs WHERE id = c.job AND status = 'in_progress') THEN
      RAISE EXCEPTION 'SMOKE_FAIL: % did not start an at-completion job (G3): %', c.uid, v_result;
    END IF;
  END LOOP;
  -- [/G3]

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK: release apply review 8 (read committed receipts, random Record Anyway token, no forged billing activity, one Start refusal)';
END;
$smoke$;
