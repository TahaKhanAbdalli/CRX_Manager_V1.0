-- ============================================================================
-- ROLLED-BACK smoke: rollover close prompt (v0.4.0; 20270420170000_rollover_close_prompt, B7)
-- ----------------------------------------------------------------------------
-- REQUIRES 20270420170000. Covers get_rollover_close_state, close_rolled_over_source and the private open-work helper
-- _rollover_open_work_20270417. Bookings are [SMOKE] fixtures of a real active sales rep (A); a second real rep (B), a
-- real admin and a real driver play the other callers. Booking pairs (source S, successor N, N linked in
-- quote_rollover_sources with the server's first-Send mark):
--   1  S1 sent, Firm line of a borrowed real product (100 booked, 30 drawn), N1 sent
--   2  S2 sent, N2 sent                                (the admin's close)
--   3  S3 sent, N3 still a draft, link not yet marked   (not sent yet)
--   4  S4 still a draft, N4 sent                        (nothing open to close)
-- get_rollover_close_state
--   S1  no sign-in AUTH_REQUIRED; a driver INSUFFICIENT_ROLE; an id with no link role none
--   S2  rep A on N1: successor / ready, source named, line booked 100 drawn 30 held = the live Firm hold, no blockers
--   S3  rep A on S1: source / replaced by N1; rep B on N1 and on S1: none (not theirs); admin on N1: ready
--   S4  a scheduled job on S1 turns N1's state to blocked and names the job (also read through the helper)
-- close_rolled_over_source
--   C1  no key / blank key IDEMPOTENCY_KEY_REQUIRED; no sign-in AUTH_REQUIRED; a forged p_performed_by ACTOR_MISMATCH;
--       a driver INSUFFICIENT_ROLE; S1 itself (not rolled over) ROLLOVER_CLOSE_NOT_ROLLED; rep B BOOKING_NOT_YOURS;
--       N3 ROLLOVER_CLOSE_NOT_SENT; N4 ROLLOVER_SOURCE_NOT_OPEN; S1 with its scheduled job ROLLOVER_SOURCE_HAS_OPEN_WORK
--       naming the job. Every refusal leaves S1 sent with its hold active.
--   C2  job cancelled: rep A closes S1: success, closed_short, new_quote_id = N1, released_units = the hold, S1
--       closed_short, its crop_program hold inactive, one quote_closed_short activity row, N1 untouched
--   C3  the same key again replays (same answer, still one activity row, no second close); a new key on the closed
--       booking answers already_closed with no new activity row; afterwards both states read none
--   C4  an admin closes rep A's S2 (no hold: released 0)
--   G   EXECUTE: authenticated yes; anon no; the helper: neither authenticated nor anon
-- Not exercisable synthetically: the open-work kind "order" (a confirmed / partially fulfilled order; orders need the
-- order-number sequence and many order triggers, so only the job kind is built); the real first-Send check and a real
-- season rollover (container-only, they draw quote numbers from a sequence that a rollback does not return); the
-- state of a successor that was later drawn on in full (accepted). The link rows are written directly.
--
-- HOW TO RUN: execute this whole file as ONE statement. It ALWAYS ends with RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK',
-- so nothing persists. Any other error is a failure.
-- ============================================================================

DO $smoke$
DECLARE
  v_sfx text := substr(md5(random()::text), 1, 8);
  v_today date := (now() AT TIME ZONE 'America/Chicago')::date;
  v_admin uuid;
  v_rep_a uuid;
  v_rep_b uuid;
  v_driver uuid;
  v_product uuid;
  v_cost numeric;
  v_customer uuid;
  v_s uuid[] := ARRAY[]::uuid[];
  v_n uuid[] := ARRAY[]::uuid[];
  v_qid uuid;
  v_sec uuid;
  v_sec1 uuid;
  v_job uuid;
  v_i int;
  v_held numeric;
  v_res jsonb;
  v_res2 jsonb;
  v_err text;
  v_cnt int;
  v_job_no text := 'SMK-RC1-' || substr(md5(random()::text), 1, 8);
BEGIN
  IF to_regprocedure('public.get_rollover_close_state(uuid)') IS NULL
     OR to_regprocedure('public.close_rolled_over_source(uuid,uuid,text)') IS NULL THEN
    RAISE EXCEPTION 'SMOKE_SETUP: 20270420170000 is not applied (no get_rollover_close_state / close_rolled_over_source)';
  END IF;
  SELECT id INTO v_admin FROM public.profiles WHERE role = 'admin' AND is_active ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_rep_a FROM public.profiles WHERE role = 'sales_rep' AND is_active ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_rep_b FROM public.profiles WHERE role = 'sales_rep' AND is_active AND id <> v_rep_a ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_driver FROM public.profiles WHERE role = 'driver' AND is_active ORDER BY created_at, id LIMIT 1;
  -- a product with a whole-cents cost, priced $10 above it below, so the below-cost guard never fires
  SELECT id, current_cost INTO v_product, v_cost FROM public.products
   WHERE current_cost > 0 AND current_cost = round(current_cost, 2) ORDER BY created_at, id LIMIT 1;
  IF v_admin IS NULL OR v_rep_a IS NULL OR v_rep_b IS NULL OR v_driver IS NULL OR v_product IS NULL THEN
    RAISE EXCEPTION 'SMOKE_SETUP: needs an active admin, two active sales reps, an active driver and one product with a cost';
  END IF;

  -- Fixtures are written with no sign-in (as the owner), like the booking-close-guard chain.
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  INSERT INTO public.customers (farm_name) VALUES ('[SMOKE] RC Farm ' || v_sfx) RETURNING id INTO v_customer;

  FOR v_i IN 1..4 LOOP
    -- the old booking S
    INSERT INTO public.quotes (quote_number, customer_id, status, tier, created_by, is_planned)
    VALUES ('[SMOKE] RC-S' || v_i || '-' || v_sfx, v_customer, 'draft', 1, v_rep_a, true) RETURNING id INTO v_qid;
    INSERT INTO public.quote_sections (quote_id, section_name, sort_order, confidence, needed_by_date)
    VALUES (v_qid, 'North', 0, 'firm', v_today + 30) RETURNING id INTO v_sec;
    IF v_i = 1 THEN
      v_sec1 := v_sec;
      INSERT INTO public.quote_items (quote_id, section_id, product_id, sort_order, price_per_unit, current_cost, acres, total_units_needed)
      VALUES (v_qid, v_sec, v_product, 1, v_cost + 10, v_cost, 10, 100);
    END IF;
    IF v_i < 4 THEN
      INSERT INTO public.quote_versions (quote_id, sent_by, snapshot_data) VALUES (v_qid, v_admin, '{}'::jsonb);
      UPDATE public.quotes SET status = 'sent' WHERE id = v_qid;
    END IF;
    v_s := v_s || v_qid;
    -- the new booking N
    INSERT INTO public.quotes (quote_number, customer_id, status, tier, created_by, is_planned)
    VALUES ('[SMOKE] RC-N' || v_i || '-' || v_sfx, v_customer, 'draft', 1, v_rep_a, true) RETURNING id INTO v_qid;
    IF v_i <> 3 THEN
      INSERT INTO public.quote_versions (quote_id, sent_by, snapshot_data) VALUES (v_qid, v_admin, '{}'::jsonb);
      UPDATE public.quotes SET status = 'sent' WHERE id = v_qid;
      INSERT INTO public.quote_rollover_sources (quote_id, source_quote_id, send_checked_at) VALUES (v_qid, v_s[v_i], now());
    ELSE
      INSERT INTO public.quote_rollover_sources (quote_id, source_quote_id, send_checked_at) VALUES (v_qid, v_s[v_i], NULL);
    END IF;
    v_n := v_n || v_qid;
  END LOOP;
  -- 30 of S1's 100 drawn against the booking.
  INSERT INTO public.quote_product_draws (quote_id, product_id, quantity_drawn) VALUES (v_s[1], v_product, 30);

  IF (SELECT count(*) FROM public.quotes WHERE id = ANY (v_s) AND status = 'sent') <> 3
     OR (SELECT count(*) FROM public.quotes WHERE id = ANY (v_n) AND status = 'sent') <> 3
     OR (SELECT count(*) FROM public.quote_rollover_sources WHERE quote_id = ANY (v_n)) <> 4 THEN
    RAISE EXCEPTION 'SMOKE_SETUP: the booking pairs are not in the expected states';
  END IF;
  SELECT COALESCE(SUM(quantity), 0) INTO v_held FROM public.inventory_holds
   WHERE source_id = v_s[1] AND is_active AND hold_type = 'crop_program';
  IF v_held <= 0 THEN
    RAISE EXCEPTION 'SMOKE_SETUP: sending the Firm booking created no crop_program hold';
  END IF;

  -- ---- get_rollover_close_state ----
  -- S1: no sign-in, then a driver.
  v_err := NULL;
  BEGIN
    v_res := public.get_rollover_close_state(v_n[1]);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'AUTH_REQUIRED%' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (S1) no sign-in was not refused AUTH_REQUIRED: % %', v_err, v_res;
  END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_driver, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_driver::text, true);
  v_err := NULL;
  BEGIN
    v_res := public.get_rollover_close_state(v_n[1]);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'INSUFFICIENT_ROLE%' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (S1) a driver was not refused INSUFFICIENT_ROLE: % %', v_err, v_res;
  END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep_a, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep_a::text, true);
  v_res := public.get_rollover_close_state(gen_random_uuid());
  IF v_res ->> 'role' IS DISTINCT FROM 'none' OR v_res ->> 'state' IS DISTINCT FROM 'none' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (S1) an unknown booking should read none: %', v_res;
  END IF;

  -- S2: rep A on N1.
  v_res := public.get_rollover_close_state(v_n[1]);
  IF v_res ->> 'role' IS DISTINCT FROM 'successor' OR v_res ->> 'state' IS DISTINCT FROM 'ready'
     OR (v_res -> 'source' ->> 'id')::uuid IS DISTINCT FROM v_s[1]
     OR v_res -> 'source' ->> 'status' IS DISTINCT FROM 'sent'
     OR v_res -> 'source' ->> 'farm_name' IS DISTINCT FROM '[SMOKE] RC Farm ' || v_sfx
     OR jsonb_typeof(v_res -> 'open_since') IS DISTINCT FROM 'string'
     OR jsonb_array_length(v_res -> 'blockers') <> 0
     OR jsonb_typeof(v_res -> 'replaced_by') IS DISTINCT FROM 'null' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (S2) rep A on N1 expected successor / ready: %', v_res;
  END IF;
  IF jsonb_array_length(v_res -> 'lines') <> 1
     OR (v_res -> 'lines' -> 0 ->> 'product_id')::uuid IS DISTINCT FROM v_product
     OR (v_res -> 'lines' -> 0 ->> 'booked')::numeric IS DISTINCT FROM 100
     OR (v_res -> 'lines' -> 0 ->> 'drawn')::numeric IS DISTINCT FROM 30
     OR (v_res -> 'lines' -> 0 ->> 'held')::numeric IS DISTINCT FROM v_held THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (S2) line expected booked 100 / drawn 30 / held % : %', v_held, v_res -> 'lines';
  END IF;

  -- S3: rep A on S1, rep B on both, the admin on N1.
  v_res := public.get_rollover_close_state(v_s[1]);
  IF v_res ->> 'role' IS DISTINCT FROM 'source' OR v_res ->> 'state' IS DISTINCT FROM 'replaced'
     OR (v_res -> 'successor' ->> 'id')::uuid IS DISTINCT FROM v_n[1] THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (S3) rep A on S1 expected source / replaced by N1: %', v_res;
  END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep_b, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep_b::text, true);
  v_res := public.get_rollover_close_state(v_n[1]);
  v_res2 := public.get_rollover_close_state(v_s[1]);
  IF v_res ->> 'role' IS DISTINCT FROM 'none' OR v_res2 ->> 'role' IS DISTINCT FROM 'none' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (S3) rep B should read none on another rep''s pair: % / %', v_res, v_res2;
  END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  v_res := public.get_rollover_close_state(v_n[1]);
  IF v_res ->> 'role' IS DISTINCT FROM 'successor' OR v_res ->> 'state' IS DISTINCT FROM 'ready' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (S3) the admin on N1 expected successor / ready: %', v_res;
  END IF;
  -- Pair 3 (N3 never sent) and pair 4 (S4 still a draft) offer nothing to close.
  v_res := public.get_rollover_close_state(v_n[3]);
  v_res2 := public.get_rollover_close_state(v_n[4]);
  IF v_res ->> 'role' IS DISTINCT FROM 'none' OR v_res2 ->> 'role' IS DISTINCT FROM 'none' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (S3) an unsent successor or a draft source should read none: % / %', v_res, v_res2;
  END IF;

  -- S4: a scheduled job on S1 blocks.
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  IF jsonb_array_length(public._rollover_open_work_20270417(v_s[1])) <> 0 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (S4) the open-work helper found work on a booking with none';
  END IF;
  INSERT INTO public.jobs (job_number, customer_id, job_date, quote_id, quote_section_id)
  VALUES (v_job_no, v_customer, v_today + 7, v_s[1], v_sec1) RETURNING id INTO v_job;
  v_res := public._rollover_open_work_20270417(v_s[1]);
  IF jsonb_array_length(v_res) <> 1 OR v_res -> 0 ->> 'kind' IS DISTINCT FROM 'job' OR v_res -> 0 ->> 'number' IS DISTINCT FROM v_job_no
     OR v_res -> 0 ->> 'status' IS DISTINCT FROM 'scheduled' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (S4) the open-work helper expected one scheduled job %: %', v_job_no, v_res;
  END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep_a, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep_a::text, true);
  v_res := public.get_rollover_close_state(v_n[1]);
  IF v_res ->> 'role' IS DISTINCT FROM 'successor' OR v_res ->> 'state' IS DISTINCT FROM 'blocked'
     OR jsonb_array_length(v_res -> 'blockers') <> 1 OR v_res -> 'blockers' -> 0 ->> 'number' IS DISTINCT FROM v_job_no THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (S4) a scheduled job should block and be named: %', v_res;
  END IF;

  -- ---- close_rolled_over_source refusals (rep A unless stated) ----
  v_err := NULL;
  BEGIN
    v_res := public.close_rolled_over_source(v_n[1], v_rep_a, NULL);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'IDEMPOTENCY_KEY_REQUIRED%' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (C1) no key was not refused IDEMPOTENCY_KEY_REQUIRED: % %', v_err, v_res;
  END IF;
  v_err := NULL;
  BEGIN
    v_res := public.close_rolled_over_source(v_n[1], v_rep_a, '   ');
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'IDEMPOTENCY_KEY_REQUIRED%' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (C1) a blank key was not refused IDEMPOTENCY_KEY_REQUIRED: % %', v_err, v_res;
  END IF;
  v_err := NULL;
  BEGIN
    v_res := public.close_rolled_over_source(v_n[1], v_rep_b, 'rc-forged-' || v_sfx);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'ACTOR_MISMATCH%' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (C1) a forged p_performed_by was not refused ACTOR_MISMATCH: % %', v_err, v_res;
  END IF;
  v_err := NULL;
  BEGIN
    v_res := public.close_rolled_over_source(v_s[1], v_rep_a, 'rc-notrolled-' || v_sfx);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'ROLLOVER_CLOSE_NOT_ROLLED%' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (C1) closing a booking that was not rolled over was not refused ROLLOVER_CLOSE_NOT_ROLLED: % %', v_err, v_res;
  END IF;
  v_err := NULL;
  BEGIN
    v_res := public.close_rolled_over_source(v_n[3], v_rep_a, 'rc-notsent-' || v_sfx);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'ROLLOVER_CLOSE_NOT_SENT%' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (C1) an unsent successor was not refused ROLLOVER_CLOSE_NOT_SENT: % %', v_err, v_res;
  END IF;
  v_err := NULL;
  BEGIN
    v_res := public.close_rolled_over_source(v_n[4], v_rep_a, 'rc-notopen-' || v_sfx);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'ROLLOVER_SOURCE_NOT_OPEN%' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (C1) a draft source was not refused ROLLOVER_SOURCE_NOT_OPEN: % %', v_err, v_res;
  END IF;
  v_err := NULL;
  BEGIN
    v_res := public.close_rolled_over_source(v_n[1], v_rep_a, 'rc-open-work-' || v_sfx);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'ROLLOVER_SOURCE_HAS_OPEN_WORK%' OR position(v_job_no IN v_err) = 0 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (C1) open work was not refused ROLLOVER_SOURCE_HAS_OPEN_WORK naming job %: % %', v_job_no, v_err, v_res;
  END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep_b, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep_b::text, true);
  v_err := NULL;
  BEGIN
    v_res := public.close_rolled_over_source(v_n[1], v_rep_b, 'rc-notyours-' || v_sfx);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'BOOKING_NOT_YOURS%' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (C1) rep B was not refused BOOKING_NOT_YOURS: % %', v_err, v_res;
  END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_driver, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_driver::text, true);
  v_err := NULL;
  BEGIN
    v_res := public.close_rolled_over_source(v_n[1], v_driver, 'rc-driver-' || v_sfx);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'INSUFFICIENT_ROLE%' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (C1) a driver was not refused INSUFFICIENT_ROLE: % %', v_err, v_res;
  END IF;
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  v_err := NULL;
  BEGIN
    v_res := public.close_rolled_over_source(v_n[1], NULL, 'rc-nosignin-' || v_sfx);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'AUTH_REQUIRED%' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (C1) no sign-in was not refused AUTH_REQUIRED: % %', v_err, v_res;
  END IF;
  IF (SELECT status FROM public.quotes WHERE id = v_s[1]) IS DISTINCT FROM 'sent'
     OR (SELECT COALESCE(SUM(quantity), 0) FROM public.inventory_holds WHERE source_id = v_s[1] AND is_active AND hold_type = 'crop_program') IS DISTINCT FROM v_held THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (C1) a refused close changed S1 or released its hold';
  END IF;

  -- ---- C2: the job is cancelled; rep A closes S1 ----
  UPDATE public.jobs SET status = 'cancelled' WHERE id = v_job;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep_a, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_rep_a::text, true);
  v_res := public.get_rollover_close_state(v_n[1]);
  IF v_res ->> 'state' IS DISTINCT FROM 'ready' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (C2) with the job cancelled the state should be ready: %', v_res;
  END IF;
  v_res := public.close_rolled_over_source(v_n[1], v_rep_a, 'rc-close-' || v_sfx);
  IF v_res ->> 'success' IS DISTINCT FROM 'true' OR v_res ->> 'status' IS DISTINCT FROM 'closed_short'
     OR (v_res ->> 'quote_id')::uuid IS DISTINCT FROM v_s[1] OR (v_res ->> 'new_quote_id')::uuid IS DISTINCT FROM v_n[1]
     OR (v_res ->> 'released_units')::numeric IS DISTINCT FROM v_held THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (C2) close answer expected closed_short, S1, new N1, released %: %', v_held, v_res;
  END IF;
  IF (SELECT status FROM public.quotes WHERE id = v_s[1]) IS DISTINCT FROM 'closed_short'
     OR (SELECT status FROM public.quotes WHERE id = v_n[1]) IS DISTINCT FROM 'sent'
     OR EXISTS (SELECT 1 FROM public.inventory_holds WHERE source_id = v_s[1] AND is_active AND hold_type = 'crop_program') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (C2) S1 should be closed_short with its hold released and N1 still sent';
  END IF;
  SELECT count(*) INTO v_cnt FROM public.activity_feed WHERE event_type = 'quote_closed_short' AND related_entity_id = v_s[1];
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (C2) expected one quote_closed_short activity row for S1, got %', v_cnt;
  END IF;

  -- ---- C3: replay and already closed ----
  v_res2 := public.close_rolled_over_source(v_n[1], v_rep_a, 'rc-close-' || v_sfx);
  IF v_res2 ->> 'success' IS DISTINCT FROM 'true' OR v_res2 ->> 'status' IS DISTINCT FROM 'closed_short'
     OR (v_res2 ->> 'released_units')::numeric IS DISTINCT FROM v_held
     OR (v_res2 ->> 'new_quote_id')::uuid IS DISTINCT FROM v_n[1] THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (C3) the same key did not replay the first answer: % vs %', v_res2, v_res;
  END IF;
  SELECT count(*) INTO v_cnt FROM public.activity_feed WHERE event_type = 'quote_closed_short' AND related_entity_id = v_s[1];
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (C3) the replay wrote another activity row (%)', v_cnt;
  END IF;
  v_res2 := public.close_rolled_over_source(v_n[1], v_rep_a, 'rc-close-again-' || v_sfx);
  IF v_res2 ->> 'already_closed' IS DISTINCT FROM 'true' OR (v_res2 ->> 'new_quote_id')::uuid IS DISTINCT FROM v_n[1] THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (C3) a new key on a closed booking should answer already_closed: %', v_res2;
  END IF;
  SELECT count(*) INTO v_cnt FROM public.activity_feed WHERE event_type = 'quote_closed_short' AND related_entity_id = v_s[1];
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (C3) already_closed wrote another activity row (%)', v_cnt;
  END IF;
  v_res := public.get_rollover_close_state(v_n[1]);
  v_res2 := public.get_rollover_close_state(v_s[1]);
  IF v_res ->> 'role' IS DISTINCT FROM 'none' OR v_res2 ->> 'role' IS DISTINCT FROM 'none' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (C3) after the close both states should read none: % / %', v_res, v_res2;
  END IF;

  -- ---- C4: an admin closes rep A's pair 2 (no Firm lines: nothing to release) ----
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  v_res := public.close_rolled_over_source(v_n[2], v_admin, 'rc-admin-' || v_sfx);
  IF v_res ->> 'success' IS DISTINCT FROM 'true' OR v_res ->> 'status' IS DISTINCT FROM 'closed_short'
     OR (v_res ->> 'quote_id')::uuid IS DISTINCT FROM v_s[2] OR (v_res ->> 'released_units')::numeric IS DISTINCT FROM 0
     OR (SELECT status FROM public.quotes WHERE id = v_s[2]) IS DISTINCT FROM 'closed_short' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (C4) the admin close of pair 2 failed: %', v_res;
  END IF;

  -- ---- G: grants ----
  IF NOT has_function_privilege('authenticated', 'public.get_rollover_close_state(uuid)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.close_rolled_over_source(uuid,uuid,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (G) authenticated cannot execute the rollover close functions';
  END IF;
  IF has_function_privilege('anon', 'public.get_rollover_close_state(uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.close_rolled_over_source(uuid,uuid,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (G) anon can execute a rollover close function';
  END IF;
  IF has_function_privilege('authenticated', 'public._rollover_open_work_20270417(uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public._rollover_open_work_20270417(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (G) the private open-work helper is executable by authenticated or anon';
  END IF;

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK';
END;
$smoke$;
