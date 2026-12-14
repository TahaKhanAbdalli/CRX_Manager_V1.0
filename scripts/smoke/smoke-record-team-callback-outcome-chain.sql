-- ============================================================================
-- SMOKE CHAIN: record_team_callback_outcome + guard_callback_note_link
-- (migrations 20270418150000_record_team_callback_outcome, 20270420150000_callback_outcome_office)
-- ----------------------------------------------------------------------------
-- Proves the Team Board callback loop end to end, rolled back by design:
--   auth probes (no-auth, anon) -> field role and unrelated rep refused ->
--   assigned rep denied Customers refused -> past date refused -> stale snapshot
--   (task text, customer) refused
--   -> assigned rep saves a customer callback with a next date (call in history
--   linked to the task, task completed, ONE new task carrying the rep) -> exact
--   replay returns the same receipt and writes nothing -> edited replay refused
--   -> reopened task cannot log a second outcome -> admin saves with no date
--   (default summary, no new task) -> browser role cannot attach or move the
--   link -> a quote-linked task is refused with nothing written -> Office: unrelated
--   and denied-Customers refused, an Office assignee keeps the follow-up on an admin
--   save and saves their own task -> grants.
-- P4 (forged actor) is dropped: the function has no actor parameter.
-- Synthetic auth users are rollback-only; no real teammate is changed.
-- ============================================================================

DO $smoke$
DECLARE
  v_admin    uuid;
  v_rep      uuid := gen_random_uuid();
  v_other    uuid := gen_random_uuid();
  v_denied   uuid := gen_random_uuid();
  v_driver   uuid := gen_random_uuid();
  v_office   uuid := gen_random_uuid();
  v_customer uuid;
  v_suffix   text := substr(md5(random()::text), 1, 8);
  v_note     uuid;
  v_note2    uuid;
  v_note_d   uuid;
  v_quote    uuid;
  v_snap     jsonb;
  v_snap2    jsonb;
  v_res      jsonb;
  v_res2     jsonb;
  v_n        int;
  v_row      record;
  v_today    date := (now() AT TIME ZONE 'America/Chicago')::date;
  v_key      text;
BEGIN
  SELECT id INTO v_admin FROM profiles WHERE role = 'admin' AND is_active ORDER BY created_at LIMIT 1;
  IF v_admin IS NULL THEN RAISE EXCEPTION 'SMOKE_SETUP: no active admin profile found'; END IF;
  SELECT id INTO v_customer FROM customers ORDER BY created_at LIMIT 1;
  IF v_customer IS NULL THEN RAISE EXCEPTION 'SMOKE_SETUP: no customer found'; END IF;
  v_key := 'smk-cbo-' || v_suffix;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  INSERT INTO auth.users (id, email, raw_user_meta_data, created_at, updated_at) VALUES
    (v_rep,    'smoke-cbo-rep-'    || v_suffix || '@example.invalid', jsonb_build_object('full_name', '[SMOKE] Rep '    || v_suffix), now(), now()),
    (v_other,  'smoke-cbo-other-'  || v_suffix || '@example.invalid', jsonb_build_object('full_name', '[SMOKE] Other '  || v_suffix), now(), now()),
    (v_denied, 'smoke-cbo-denied-' || v_suffix || '@example.invalid', jsonb_build_object('full_name', '[SMOKE] Denied ' || v_suffix), now(), now()),
    (v_driver, 'smoke-cbo-driver-' || v_suffix || '@example.invalid', jsonb_build_object('full_name', '[SMOKE] Driver ' || v_suffix), now(), now());
  UPDATE profiles SET role = 'sales_rep', is_active = true, denied_pages = '{}' WHERE id IN (v_rep, v_other);
  UPDATE profiles SET role = 'sales_rep', is_active = true, denied_pages = ARRAY['customers'] WHERE id = v_denied;
  UPDATE profiles SET role = 'driver', is_active = true WHERE id = v_driver;
  INSERT INTO auth.users (id, email, raw_user_meta_data, created_at, updated_at) VALUES
    (v_office, 'smoke-cbo-office-' || v_suffix || '@example.invalid', jsonb_build_object('full_name', '[SMOKE] Office ' || v_suffix), now(), now());
  UPDATE profiles SET role = 'office', is_active = true, denied_pages = '{}' WHERE id = v_office;

  INSERT INTO team_notes (title, note_type, priority, created_by, assigned_to, due_date, linked_entity_type, linked_entity_id)
  VALUES ('[SMOKE] callback ' || v_suffix, 'todo', 'high', v_admin, v_rep, v_today, 'customer', v_customer)
  RETURNING id INTO v_note;
  v_snap := jsonb_build_object('title', '[SMOKE] callback ' || v_suffix, 'content', NULL::text, 'priority', 'high',
    'due_date', to_char(v_today, 'YYYY-MM-DD'), 'assigned_to', v_rep,
    'linked_entity_type', 'customer', 'linked_entity_id', v_customer, 'customer_id', v_customer);
  -- The same task assigned to the rep denied Customers, so only the page check can refuse it.
  INSERT INTO team_notes (title, note_type, priority, created_by, assigned_to, due_date, linked_entity_type, linked_entity_id)
  VALUES ('[SMOKE] callback ' || v_suffix, 'todo', 'high', v_admin, v_denied, v_today, 'customer', v_customer)
  RETURNING id INTO v_note_d;

  -- P1/P2: no auth, anon
  FOREACH v_res IN ARRAY ARRAY['""'::jsonb, '{"role":"anon"}'::jsonb] LOOP
    PERFORM set_config('request.jwt.claims', CASE WHEN v_res = '""' THEN '' ELSE v_res::text END, true);
    BEGIN
      PERFORM record_team_callback_outcome(v_note, v_snap, 'connected', NULL, NULL, NULL);
      RAISE EXCEPTION 'SMOKE_FAIL: unauthenticated call was ALLOWED';
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
      IF SQLERRM NOT LIKE 'CALLBACK_ACCESS_DENIED%' THEN RAISE EXCEPTION 'SMOKE_FAIL: no-auth expected CALLBACK_ACCESS_DENIED, got: %', SQLERRM; END IF;
    END;
  END LOOP;

  -- P3: driver, unrelated rep
  FOREACH v_rep IN ARRAY ARRAY[v_driver, v_other] LOOP
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
    BEGIN
      PERFORM record_team_callback_outcome(v_note, v_snap, 'connected', NULL, NULL, NULL);
      RAISE EXCEPTION 'SMOKE_FAIL: % was ALLOWED', v_rep;
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
      IF SQLERRM NOT LIKE 'CALLBACK_ACCESS_DENIED%' THEN RAISE EXCEPTION 'SMOKE_FAIL: % expected CALLBACK_ACCESS_DENIED, got: %', v_rep, SQLERRM; END IF;
    END;
  END LOOP;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_denied, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM record_team_callback_outcome(v_note_d, v_snap || jsonb_build_object('assigned_to', v_denied), 'connected', NULL, NULL, NULL);
    RAISE EXCEPTION 'SMOKE_FAIL: assigned rep denied Customers was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'CALLBACK_ACCESS_DENIED%' THEN RAISE EXCEPTION 'SMOKE_FAIL: denied rep expected CALLBACK_ACCESS_DENIED, got: %', SQLERRM; END IF;
  END;
  v_rep := (v_snap->>'assigned_to')::uuid;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);

  -- Past date and stale snapshot refused, nothing written
  BEGIN
    PERFORM record_team_callback_outcome(v_note, v_snap, 'connected', NULL, v_today - 1, NULL);
    RAISE EXCEPTION 'SMOKE_FAIL: past date was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'CALLBACK_DATE_IN_PAST%' THEN RAISE EXCEPTION 'SMOKE_FAIL: expected CALLBACK_DATE_IN_PAST, got: %', SQLERRM; END IF;
  END;
  FOREACH v_snap2 IN ARRAY ARRAY[v_snap || '{"priority":"low"}', v_snap || '{"content":"edited"}',
                                 v_snap || jsonb_build_object('customer_id', gen_random_uuid())] LOOP
    BEGIN
      PERFORM record_team_callback_outcome(v_note, v_snap2, 'connected', NULL, NULL, NULL);
      RAISE EXCEPTION 'SMOKE_FAIL: stale snapshot % was ALLOWED', v_snap2;
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
      IF SQLERRM NOT LIKE 'CALLBACK_TASK_CHANGED%' THEN RAISE EXCEPTION 'SMOKE_FAIL: expected CALLBACK_TASK_CHANGED, got: %', SQLERRM; END IF;
    END;
  END LOOP;
  SELECT count(*) INTO v_n FROM customer_interactions WHERE callback_note_id = v_note;
  IF v_n <> 0 THEN RAISE EXCEPTION 'SMOKE_FAIL: refused calls wrote % interactions', v_n; END IF;

  -- Positive: assigned rep logs the call with a next date
  v_res := record_team_callback_outcome(v_note, v_snap, 'left_voicemail', '  Left a message  ', v_today + 2, v_key);
  IF (v_res->>'success')::boolean IS DISTINCT FROM true OR (v_res->>'customer_id')::uuid IS DISTINCT FROM v_customer
     OR (v_res->>'follow_up_assigned_to')::uuid IS DISTINCT FROM v_rep THEN
    RAISE EXCEPTION 'SMOKE_FAIL: save returned %', v_res;
  END IF;
  SELECT * INTO v_row FROM customer_interactions WHERE id = (v_res->>'interaction_id')::uuid;
  IF v_row.callback_note_id IS DISTINCT FROM v_note OR v_row.outcome IS DISTINCT FROM 'left_voicemail' OR v_row.interaction_type IS DISTINCT FROM 'call'
     OR v_row.direction IS DISTINCT FROM 'outbound' OR v_row.created_by IS DISTINCT FROM v_rep
     OR v_row.summary IS DISTINCT FROM 'Left a message' || E'\n' || 'Next follow-up scheduled for ' || to_char(v_today + 2, 'YYYY-MM-DD') || '.' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: interaction row wrong: %', to_jsonb(v_row);
  END IF;
  IF NOT (SELECT is_completed FROM team_notes WHERE id = v_note) THEN RAISE EXCEPTION 'SMOKE_FAIL: source task not completed'; END IF;
  SELECT * INTO v_row FROM team_notes WHERE id = (v_res->>'follow_up_note_id')::uuid;
  IF v_row.id IS NULL OR v_row.is_completed IS DISTINCT FROM false OR v_row.due_date IS DISTINCT FROM v_today + 2 OR v_row.assigned_to IS DISTINCT FROM v_rep
     OR v_row.created_by IS DISTINCT FROM v_rep OR v_row.priority IS DISTINCT FROM 'high' OR v_row.linked_entity_id IS DISTINCT FROM v_customer
     OR v_row.title IS DISTINCT FROM '[SMOKE] callback ' || v_suffix THEN
    RAISE EXCEPTION 'SMOKE_FAIL: follow-up task wrong: %', to_jsonb(v_row);
  END IF;
  v_note2 := v_row.id;

  -- Exact replay returns the receipt and writes nothing; edited replay refused
  v_res2 := record_team_callback_outcome(v_note, v_snap, 'left_voicemail', 'Left a message', v_today + 2, v_key);
  IF v_res2->>'interaction_id' IS DISTINCT FROM v_res->>'interaction_id' THEN RAISE EXCEPTION 'SMOKE_FAIL: replay returned %', v_res2; END IF;
  SELECT count(*) INTO v_n FROM team_notes WHERE linked_entity_id = v_customer AND title = '[SMOKE] callback ' || v_suffix AND id <> v_note_d;
  IF v_n <> 2 THEN RAISE EXCEPTION 'SMOKE_FAIL: replay wrote tasks (% total)', v_n; END IF;
  BEGIN
    PERFORM record_team_callback_outcome(v_note, v_snap, 'connected', 'Left a message', v_today + 2, v_key);
    RAISE EXCEPTION 'SMOKE_FAIL: edited replay was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'CALLBACK_REPLAY_PAYLOAD_MISMATCH%' THEN RAISE EXCEPTION 'SMOKE_FAIL: expected CALLBACK_REPLAY_PAYLOAD_MISMATCH, got: %', SQLERRM; END IF;
  END;

  -- Reopened source task cannot log a second outcome
  PERFORM complete_team_note(v_note, false, NULL);
  BEGIN
    PERFORM record_team_callback_outcome(v_note, v_snap, 'connected', NULL, NULL, NULL);
    RAISE EXCEPTION 'SMOKE_FAIL: second outcome on reopened task was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'CALLBACK_ALREADY_RECORDED%' THEN RAISE EXCEPTION 'SMOKE_FAIL: expected CALLBACK_ALREADY_RECORDED, got: %', SQLERRM; END IF;
  END;

  -- The source task keeps its customer once a call is filed against it (other edits still save)
  BEGIN
    UPDATE team_notes SET linked_entity_id = gen_random_uuid() WHERE id = v_note;
    RAISE EXCEPTION 'SMOKE_FAIL: relinking a task with a recorded outcome was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'CALLBACK_SOURCE_TASK_LOCKED%' THEN RAISE EXCEPTION 'SMOKE_FAIL: expected CALLBACK_SOURCE_TASK_LOCKED, got: %', SQLERRM; END IF;
  END;
  UPDATE team_notes SET priority = priority, linked_entity_id = linked_entity_id WHERE id = v_note;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 1 THEN RAISE EXCEPTION 'SMOKE_FAIL: an unchanged-link edit was refused'; END IF;

  -- Admin logs the follow-up task with no date and no note
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  v_snap2 := v_snap || jsonb_build_object('due_date', to_char(v_today + 2, 'YYYY-MM-DD'));
  v_res := record_team_callback_outcome(v_note2, v_snap2, 'connected', NULL, NULL, NULL);
  IF v_res->>'follow_up_note_id' IS NOT NULL
     OR (SELECT summary FROM customer_interactions WHERE id = (v_res->>'interaction_id')::uuid) IS DISTINCT FROM 'Callback recorded.' THEN
    RAISE EXCEPTION 'SMOKE_FAIL: no-date admin save returned %', v_res;
  END IF;

  -- Browser role cannot attach or move the link. An admin passes the insert and update RLS, so only the
  -- guard trigger can refuse a forged link on a new row.
  SET LOCAL ROLE authenticated;
  BEGIN
    INSERT INTO customer_interactions (customer_id, interaction_type, direction, occurred_at, summary, source, created_by, callback_note_id)
    VALUES (v_customer, 'call', 'outbound', now(), '[SMOKE] forged link', 'rep', v_admin, v_note_d);
    RESET ROLE;
    RAISE EXCEPTION 'SMOKE_FAIL: browser role inserted a forged callback_note_id';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RESET ROLE; RAISE; END IF;
    IF SQLERRM NOT LIKE 'CALLBACK_LINK_MANAGED_BY_TEAM_BOARD%' THEN
      RESET ROLE;
      RAISE EXCEPTION 'SMOKE_FAIL: forged link insert expected CALLBACK_LINK_MANAGED_BY_TEAM_BOARD, got %: %', SQLSTATE, SQLERRM;
    END IF;
  END;
  RESET ROLE;
  SET LOCAL ROLE authenticated;
  BEGIN
    UPDATE customer_interactions SET callback_note_id = NULL WHERE id = (v_res->>'interaction_id')::uuid;
    RESET ROLE;
    RAISE EXCEPTION 'SMOKE_FAIL: browser role moved callback_note_id';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RESET ROLE; RAISE; END IF;
    -- Admin claims pass customer_interactions_admin_update RLS, so only the guard trigger can refuse this.
    IF SQLERRM NOT LIKE 'CALLBACK_LINK_MANAGED_BY_TEAM_BOARD%' THEN
      RESET ROLE;
      RAISE EXCEPTION 'SMOKE_FAIL: browser link change expected CALLBACK_LINK_MANAGED_BY_TEAM_BOARD, got %: %', SQLSTATE, SQLERRM;
    END IF;
  END;
  RESET ROLE;

  -- Quote-linked tasks are refused (customer tasks only, Mason 2026-12-06) and nothing is written
  INSERT INTO quotes (quote_number, customer_id, created_by, status, commission_split)
  VALUES ('[SMOKE] CBO-' || v_suffix, v_customer, v_admin, 'draft', '{"splits": []}'::jsonb)
  RETURNING id INTO v_quote;
  INSERT INTO team_notes (title, note_type, priority, created_by, assigned_to, due_date, linked_entity_type, linked_entity_id)
  VALUES ('[SMOKE] quote callback ' || v_suffix, 'todo', 'high', v_admin, v_admin, v_today, 'quote', v_quote)
  RETURNING id INTO v_note_d;
  v_snap2 := jsonb_build_object('title', '[SMOKE] quote callback ' || v_suffix, 'content', NULL::text, 'priority', 'high',
    'due_date', to_char(v_today, 'YYYY-MM-DD'), 'assigned_to', v_admin,
    'linked_entity_type', 'quote', 'linked_entity_id', v_quote, 'customer_id', v_customer);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM record_team_callback_outcome(v_note_d, v_snap2, 'connected', NULL, v_today + 1, NULL);
    RAISE EXCEPTION 'SMOKE_FAIL: quote-linked task was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'CALLBACK_TASK_UNAVAILABLE%' THEN RAISE EXCEPTION 'SMOKE_FAIL: quote task expected CALLBACK_TASK_UNAVAILABLE, got: %', SQLERRM; END IF;
  END;
  SELECT count(*) INTO v_n FROM customer_interactions WHERE callback_note_id = v_note_d;
  IF v_n <> 0 THEN RAISE EXCEPTION 'SMOKE_FAIL: refused quote call wrote % interactions', v_n; END IF;
  IF (SELECT is_completed FROM team_notes WHERE id = v_note_d) THEN RAISE EXCEPTION 'SMOKE_FAIL: refused quote task was completed'; END IF;

  -- Office (Mason, 2026-12-08): the rep's rule. Unrelated task and denied Customers are refused.
  INSERT INTO team_notes (title, note_type, priority, created_by, assigned_to, due_date, linked_entity_type, linked_entity_id)
  VALUES ('[SMOKE] office callback ' || v_suffix, 'todo', 'high', v_admin, v_office, v_today, 'customer', v_customer)
  RETURNING id INTO v_note;
  v_snap2 := jsonb_build_object('title', '[SMOKE] office callback ' || v_suffix, 'content', NULL::text, 'priority', 'high',
    'due_date', to_char(v_today, 'YYYY-MM-DD'), 'assigned_to', v_office,
    'linked_entity_type', 'customer', 'linked_entity_id', v_customer, 'customer_id', v_customer);
  -- A valid open customer task Office neither created nor holds.
  INSERT INTO team_notes (title, note_type, priority, created_by, assigned_to, due_date, linked_entity_type, linked_entity_id)
  VALUES ('[SMOKE] office callback ' || v_suffix, 'todo', 'high', v_admin, v_rep, v_today, 'customer', v_customer)
  RETURNING id INTO v_note_d;
  -- Office on an unrelated task
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_office, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM record_team_callback_outcome(v_note_d, v_snap2 || jsonb_build_object('assigned_to', v_rep), 'connected', NULL, NULL, NULL);
    RAISE EXCEPTION 'SMOKE_FAIL: Office on an unrelated task was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'CALLBACK_ACCESS_DENIED%' THEN RAISE EXCEPTION 'SMOKE_FAIL: Office on an unrelated task got: %', SQLERRM; END IF;
  END;
  -- Office denied Customers
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  UPDATE profiles SET denied_pages = ARRAY['customers'] WHERE id = v_office;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_office, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM record_team_callback_outcome(v_note, v_snap2, 'connected', NULL, NULL, NULL);
    RAISE EXCEPTION 'SMOKE_FAIL: Office denied Customers was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'CALLBACK_ACCESS_DENIED%' THEN RAISE EXCEPTION 'SMOKE_FAIL: Office denied Customers got: %', SQLERRM; END IF;
  END;
  -- inactive Office
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  UPDATE profiles SET denied_pages = '{}', is_active = false WHERE id = v_office;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_office, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM record_team_callback_outcome(v_note, v_snap2, 'connected', NULL, NULL, NULL);
    RAISE EXCEPTION 'SMOKE_FAIL: inactive Office was ALLOWED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE 'CALLBACK_ACCESS_DENIED%' THEN RAISE EXCEPTION 'SMOKE_FAIL: inactive Office got: %', SQLERRM; END IF;
  END;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  UPDATE profiles SET denied_pages = '{}', is_active = true WHERE id = v_office;
  IF EXISTS (SELECT 1 FROM customer_interactions WHERE callback_note_id IN (v_note, v_note_d))
     OR EXISTS (SELECT 1 FROM team_notes WHERE id IN (v_note, v_note_d) AND is_completed) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: a refused Office call wrote something';
  END IF;
  -- Admin records on the Office task: the follow-up stays with Office.
  v_res := record_team_callback_outcome(v_note, v_snap2, 'no_answer', NULL, v_today + 1, NULL);
  v_note2 := (v_res->>'follow_up_note_id')::uuid;
  IF (v_res->>'follow_up_assigned_to')::uuid IS DISTINCT FROM v_office
     OR (SELECT assigned_to FROM team_notes WHERE id = v_note2) IS DISTINCT FROM v_office THEN
    RAISE EXCEPTION 'SMOKE_FAIL: follow-up lost the Office assignee: %', v_res;
  END IF;
  -- Office records on their own follow-up: call logged as them, task done, next task still theirs.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_office, 'role', 'authenticated')::text, true);
  v_res := record_team_callback_outcome(v_note2, v_snap2 || jsonb_build_object('due_date', to_char(v_today + 1, 'YYYY-MM-DD')),
    'connected', NULL, v_today + 2, NULL);
  IF (SELECT created_by FROM customer_interactions WHERE id = (v_res->>'interaction_id')::uuid) IS DISTINCT FROM v_office
     OR NOT (SELECT is_completed FROM team_notes WHERE id = v_note2)
     OR (v_res->>'follow_up_assigned_to')::uuid IS DISTINCT FROM v_office THEN
    RAISE EXCEPTION 'SMOKE_FAIL: Office save returned %', v_res;
  END IF;
  -- Creator only: Office made the task for the rep; the rep keeps the follow-up.
  INSERT INTO team_notes (title, note_type, priority, created_by, assigned_to, due_date, linked_entity_type, linked_entity_id)
  VALUES ('[SMOKE] office callback ' || v_suffix, 'todo', 'high', v_office, v_rep, v_today, 'customer', v_customer)
  RETURNING id INTO v_note_d;
  v_res := record_team_callback_outcome(v_note_d, v_snap2 || jsonb_build_object('assigned_to', v_rep), 'connected', NULL, v_today + 1, NULL);
  IF (v_res->>'follow_up_assigned_to')::uuid IS DISTINCT FROM v_rep THEN
    RAISE EXCEPTION 'SMOKE_FAIL: Office creator-only save returned %', v_res;
  END IF;
  -- An Office assignee who lost Customers access does not keep the follow-up.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  INSERT INTO team_notes (title, note_type, priority, created_by, assigned_to, due_date, linked_entity_type, linked_entity_id)
  VALUES ('[SMOKE] office callback ' || v_suffix, 'todo', 'high', v_admin, v_office, v_today, 'customer', v_customer)
  RETURNING id INTO v_note_d;
  UPDATE profiles SET denied_pages = ARRAY['customers'] WHERE id = v_office;
  v_res := record_team_callback_outcome(v_note_d, v_snap2, 'no_answer', NULL, v_today + 1, NULL);
  IF v_res->>'follow_up_note_id' IS NULL OR v_res->>'follow_up_assigned_to' IS NOT NULL THEN
    RAISE EXCEPTION 'SMOKE_FAIL: denied Office assignee kept the follow-up: %', v_res;
  END IF;
  -- The same for an inactive Office assignee.
  UPDATE profiles SET denied_pages = '{}' WHERE id = v_office;
  INSERT INTO team_notes (title, note_type, priority, created_by, assigned_to, due_date, linked_entity_type, linked_entity_id)
  VALUES ('[SMOKE] office callback ' || v_suffix, 'todo', 'high', v_admin, v_office, v_today, 'customer', v_customer)
  RETURNING id INTO v_note_d;
  UPDATE profiles SET is_active = false WHERE id = v_office;
  v_res := record_team_callback_outcome(v_note_d, v_snap2, 'no_answer', NULL, v_today + 1, NULL);
  IF v_res->>'follow_up_note_id' IS NULL OR v_res->>'follow_up_assigned_to' IS NOT NULL THEN
    RAISE EXCEPTION 'SMOKE_FAIL: inactive Office assignee kept the follow-up: %', v_res;
  END IF;

  -- Grants
  IF has_function_privilege('anon', 'public.record_team_callback_outcome(uuid,jsonb,text,text,date,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: anon holds EXECUTE on record_team_callback_outcome';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.record_team_callback_outcome(uuid,jsonb,text,text,date,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: authenticated lost EXECUTE on record_team_callback_outcome';
  END IF;
  IF has_function_privilege('anon', 'public.guard_callback_note_link()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.guard_callback_note_link()', 'EXECUTE') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: client role holds EXECUTE on guard_callback_note_link';
  END IF;
  IF has_function_privilege('anon', 'public.guard_callback_source_task_link()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.guard_callback_source_task_link()', 'EXECUTE') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: client role holds EXECUTE on guard_callback_source_task_link';
  END IF;

  -- Shape: one overload, SECURITY DEFINER, pinned search_path
  SELECT count(*) INTO v_n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'record_team_callback_outcome';
  IF v_n <> 1 THEN RAISE EXCEPTION 'SMOKE_FAIL: % overloads of record_team_callback_outcome', v_n; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = 'record_team_callback_outcome'
       AND p.prosecdef AND 'search_path=public, pg_temp' = ANY(p.proconfig)
  ) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: record_team_callback_outcome lost SECURITY DEFINER or its search_path';
  END IF;

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK';
END
$smoke$;
