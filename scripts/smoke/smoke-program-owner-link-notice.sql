-- Run only on a disposable migrated database. The sentinel rolls back every fixture.
-- Program owner notice (20270423234000): when someone other than the program quote's creator links a job field to that
-- program, the creator gets exactly one bell notice (a short one about the quote if their Jobs page is off). Nobody else
-- does: not the person linking, not an admin.
DO $smoke$
DECLARE
  v_admin uuid;
  v_rep_a uuid := gen_random_uuid();   -- owns the paying farm's program
  v_rep_b uuid := gen_random_uuid();   -- booked the job
  v_owner uuid;
  v_payer uuid;
  v_field uuid;
  v_booking uuid;
  v_booking_section uuid;
  v_program uuid;
  v_plan_one uuid;
  v_plan_two uuid;
  v_job uuid;
  v_own_job uuid;
  v_notice record;
  v_seen integer;
  v_tag text := substr(gen_random_uuid()::text, 1, 8);
  v_season integer := public.current_season();
  v_today date := (now() AT TIME ZONE 'America/Chicago')::date;
  v_all_before integer;
BEGIN
  SELECT id INTO STRICT v_admin FROM public.profiles WHERE is_active AND role = 'admin' ORDER BY id LIMIT 1;
  -- The fixtures are set up as the admin (the profile guard lets only an admin set a role).
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  INSERT INTO auth.users (id, email) VALUES
    (v_rep_a, 'owner-notice-a-' || v_tag || '@example.invalid'),
    (v_rep_b, 'owner-notice-b-' || v_tag || '@example.invalid');
  INSERT INTO public.profiles (id, email, full_name, role, is_active, denied_pages) VALUES
    (v_rep_a, 'owner-notice-a-' || v_tag || '@example.invalid', 'Rep Ada', 'sales_rep', true, '{}'),
    (v_rep_b, 'owner-notice-b-' || v_tag || '@example.invalid', 'Rep Bo', 'sales_rep', true, '{}')
    ON CONFLICT (id) DO UPDATE SET full_name = EXCLUDED.full_name, role = EXCLUDED.role, is_active = true, denied_pages = '{}';

  INSERT INTO public.customers (farm_name) VALUES ('QA notice owner farm ' || v_tag) RETURNING id INTO v_owner;
  INSERT INTO public.customers (farm_name) VALUES ('QA notice paying farm ' || v_tag) RETURNING id INTO v_payer;
  INSERT INTO public.fields (customer_id, field_name, total_acres)
    VALUES (v_owner, 'North 40 ' || v_tag, 40) RETURNING id INTO v_field;
  -- Rep B's booking for the owner farm; rep A's program for the paying farm. (quotes.created_by is NOT NULL, so a
  -- program with no creator cannot exist today; the function still skips one.)
  INSERT INTO public.quotes (quote_number, customer_id, created_by, is_planned, season)
    VALUES ('NOTICE-BOOK-' || v_tag, v_owner, v_rep_b, true, v_season) RETURNING id INTO v_booking;
  INSERT INTO public.quote_sections (quote_id, section_name, field_id)
    VALUES (v_booking, 'Booked plan', v_field) RETURNING id INTO v_booking_section;
  INSERT INTO public.quotes (quote_number, customer_id, created_by, is_planned, season)
    VALUES ('NOTICE-PROG-' || v_tag, v_payer, v_rep_a, true, v_season) RETURNING id INTO v_program;
  INSERT INTO public.quote_sections (quote_id, section_name, sort_order)
    VALUES (v_program, 'Corn program', 0) RETURNING id INTO v_plan_one;
  INSERT INTO public.quote_sections (quote_id, section_name, sort_order)
    VALUES (v_program, '  ', 1) RETURNING id INTO v_plan_two;

  -- Job 1: booked from rep B's quote, so rep B (and admin) may link it. Job 2: rep A's own standalone job.
  INSERT INTO public.jobs (job_number, customer_id, status, job_date, season, total_acres, quote_id, quote_section_id, created_by)
    VALUES ('J-NOTICE-' || v_tag, v_owner, 'scheduled', v_today, v_season, 40, v_booking, v_booking_section, v_rep_b)
    RETURNING id INTO v_job;
  INSERT INTO public.jobs (job_number, customer_id, status, job_date, season, total_acres, created_by)
    VALUES ('J-OWN-' || v_tag, v_owner, 'scheduled', v_today, v_season, 40, v_rep_a) RETURNING id INTO v_own_job;
  INSERT INTO public.job_fields (job_id, field_id, acres_to_treat) VALUES (v_job, v_field, 40), (v_own_job, v_field, 40);
  INSERT INTO public.job_field_shares (job_id, field_id, customer_id, split_pct, is_primary) VALUES
    (v_job, v_field, v_owner, 50, true), (v_job, v_field, v_payer, 50, false),
    (v_own_job, v_field, v_owner, 50, true), (v_own_job, v_field, v_payer, 50, false);

  -- Every notice the steps below send, to anyone, is counted from here.
  SELECT count(*) INTO v_all_before FROM public.notifications;
  -- Every call below runs as the browser's role, signed in as the person named.
  SET LOCAL ROLE authenticated;

  -- 1. Rep B links job 1's field to rep A's program: rep A gets one notice.
  PERFORM set_config('request.jwt.claim.sub', v_rep_b::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_rep_b, 'role', 'authenticated')::text, true);
  PERFORM public.set_job_payer_program_link(v_job, v_field, v_payer, v_plan_one, NULL, 'notice-b-link-' || v_tag);
  RESET ROLE;
  SELECT count(*) - v_all_before INTO v_seen FROM public.notifications;
  IF v_seen <> 1 THEN
    -- The link itself must have saved either way; a notice that could not be written is logged, not lost.
    RAISE EXCEPTION 'SMOKE_FAIL step 1: expected exactly 1 notice in total, found %, link saved %, failed notices logged %', v_seen,
      (SELECT count(*) FROM public.job_payer_program_links WHERE job_id = v_job AND section_id = v_plan_one),
      (SELECT count(*) FROM public.failed_notifications WHERE notification_type = 'payer_program_link' AND entity_id = v_job);
  END IF;
  -- An exact retry of the same request replays the receipt and sends nothing more.
  SET LOCAL ROLE authenticated;
  PERFORM public.set_job_payer_program_link(v_job, v_field, v_payer, v_plan_one, NULL, 'notice-b-link-' || v_tag);
  RESET ROLE;
  SELECT count(*) - v_all_before INTO v_seen FROM public.notifications;
  IF v_seen <> 1 THEN RAISE EXCEPTION 'SMOKE_FAIL step 1: an exact retry sent another notice (total %)', v_seen; END IF;
  SELECT * INTO STRICT v_notice FROM public.notifications WHERE user_id = v_rep_a;
  IF v_notice.title IS DISTINCT FROM 'Acres added to your program'
     OR v_notice.message IS DISTINCT FROM format('Rep Bo linked North 40 %s on job J-NOTICE-%s to NOTICE-PROG-%s · Corn program (section 1) for QA notice paying farm %s.', v_tag, v_tag, v_tag, v_tag)
     OR v_notice.notification_type IS DISTINCT FROM 'payer_program_link'
     OR v_notice.related_entity_type IS DISTINCT FROM 'job' OR v_notice.related_entity_id IS DISTINCT FROM v_job
     OR v_notice.created_by IS DISTINCT FROM v_rep_b OR v_notice.is_read IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'SMOKE_FAIL step 1: notice is not as specified: %', to_jsonb(v_notice);
  END IF;
  -- Rep A reads it through the browser's row security; rep B does not see it.
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub', v_rep_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_rep_a, 'role', 'authenticated')::text, true);
  IF (SELECT count(*) FROM public.notifications WHERE id = v_notice.id) <> 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL step 1: rep A cannot read the notice';
  END IF;
  PERFORM set_config('request.jwt.claim.sub', v_rep_b::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_rep_b, 'role', 'authenticated')::text, true);
  IF (SELECT count(*) FROM public.notifications WHERE id = v_notice.id) <> 0 THEN
    RAISE EXCEPTION 'SMOKE_FAIL step 1: rep B can read rep A''s notice';
  END IF;

  -- 2. Rep B saves the same plan again (a new request, same selection): nothing.
  PERFORM public.set_job_payer_program_link(v_job, v_field, v_payer, v_plan_one, v_plan_one, 'notice-b-resave-' || v_tag);
  RESET ROLE;
  SELECT count(*) - v_all_before INTO v_seen FROM public.notifications;
  IF v_seen <> 1 THEN RAISE EXCEPTION 'SMOKE_FAIL step 2: re-saving the same plan sent a notice (total %)', v_seen; END IF;

  -- 3. Rep B switches straight from one of rep A's plans to the other (unnamed, second): rep A gets one more.
  SET LOCAL ROLE authenticated;
  PERFORM public.set_job_payer_program_link(v_job, v_field, v_payer, v_plan_two, v_plan_one, 'notice-b-switch-' || v_tag);
  RESET ROLE;
  SELECT count(*) - v_all_before INTO v_seen FROM public.notifications;
  IF v_seen <> 2 OR NOT EXISTS (SELECT 1 FROM public.notifications WHERE user_id = v_rep_a AND created_by = v_rep_b
       AND message = format('Rep Bo linked North 40 %s on job J-NOTICE-%s to NOTICE-PROG-%s · Unnamed plan (section 2) for QA notice paying farm %s.', v_tag, v_tag, v_tag, v_tag)) THEN
    RAISE EXCEPTION 'SMOKE_FAIL step 3: a direct switch to another plan must notify rep A once (total %)', v_seen;
  END IF;

  -- 4. Rep B clears the link: nothing.
  SET LOCAL ROLE authenticated;
  PERFORM public.set_job_payer_program_link(v_job, v_field, v_payer, NULL, v_plan_two, 'notice-b-clear-' || v_tag);
  RESET ROLE;
  SELECT count(*) - v_all_before INTO v_seen FROM public.notifications;
  IF v_seen <> 2 THEN RAISE EXCEPTION 'SMOKE_FAIL step 4: clearing the link sent a notice (total %)', v_seen; END IF;
  IF (SELECT count(*) FROM public.job_payer_program_link_events WHERE job_id = v_job) <> 3 THEN
    RAISE EXCEPTION 'SMOKE_FAIL steps 1-4: link history changed shape (expected 3 rows: link, switch, clear)';
  END IF;

  -- 5. Rep A links their own job's field to their own program: nothing.
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub', v_rep_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_rep_a, 'role', 'authenticated')::text, true);
  PERFORM public.set_job_payer_program_link(v_own_job, v_field, v_payer, v_plan_one, NULL, 'notice-a-own-' || v_tag);
  RESET ROLE;
  SELECT count(*) - v_all_before INTO v_seen FROM public.notifications;
  IF v_seen <> 2 THEN RAISE EXCEPTION 'SMOKE_FAIL step 5: the owner linking their own program sent a notice (total %)', v_seen; END IF;

  -- 6. An admin links job 1's field (now unlinked) to rep A's first plan: rep A gets one more, nobody else anything.
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM public.set_job_payer_program_link(v_job, v_field, v_payer, v_plan_one, NULL, 'notice-admin-' || v_tag);
  RESET ROLE;
  SELECT count(*) - v_all_before INTO v_seen FROM public.notifications;
  IF v_seen <> 3 THEN RAISE EXCEPTION 'SMOKE_FAIL step 6: an admin link must send exactly one notice (total %)', v_seen; END IF;
  SELECT * INTO STRICT v_notice FROM public.notifications WHERE user_id = v_rep_a AND created_by = v_admin;
  IF v_notice.message NOT LIKE format('%% linked North 40 %s on job J-NOTICE-%s to NOTICE-PROG-%s · Corn program (section 1) for QA notice paying farm %s.', v_tag, v_tag, v_tag, v_tag)
     OR v_notice.related_entity_id IS DISTINCT FROM v_job THEN
    RAISE EXCEPTION 'SMOKE_FAIL step 6: admin notice is not as specified: %', v_notice.message;
  END IF;

  -- 7. Rep A's Jobs page is turned off (the admin does it, as in Settings); rep B moves job 1 to rep A's other plan:
  --    rep A gets the short notice about the quote, with no job number, field, farm, sender or job link (Taha, "2819 A").
  UPDATE public.profiles SET denied_pages = ARRAY['jobs'] WHERE id = v_rep_a;
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub', v_rep_b::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_rep_b, 'role', 'authenticated')::text, true);
  PERFORM public.set_job_payer_program_link(v_job, v_field, v_payer, v_plan_two, v_plan_one, 'notice-b-jobs-off-' || v_tag);
  RESET ROLE;
  SELECT count(*) - v_all_before INTO v_seen FROM public.notifications;
  IF v_seen <> 4 THEN RAISE EXCEPTION 'SMOKE_FAIL step 7: expected one short notice (total %)', v_seen; END IF;
  SELECT * INTO STRICT v_notice FROM public.notifications WHERE user_id = v_rep_a AND related_entity_type = 'quote';
  IF v_notice.title IS DISTINCT FROM 'Acres added to your program'
     OR v_notice.message IS DISTINCT FROM format('Acres were added to your program NOTICE-PROG-%s · Unnamed plan (section 2).', v_tag)
     OR v_notice.related_entity_id IS DISTINCT FROM v_program OR v_notice.created_by IS NOT NULL
     OR v_notice.notification_type IS DISTINCT FROM 'payer_program_link'
     OR concat(v_notice.title, ' ', v_notice.message) ~ ('J-NOTICE|North 40|paying farm|Rep Bo|' || v_job::text) THEN
    RAISE EXCEPTION 'SMOKE_FAIL step 7: short notice is not as specified: %', to_jsonb(v_notice);
  END IF;

  -- 8. Every notice sent went to rep A: three about job 1, one about the quote. Rep B, admins and everyone else got none.
  IF (SELECT count(*) FROM public.notifications WHERE user_id = v_rep_a AND related_entity_type = 'job' AND related_entity_id = v_job) <> 3
     OR (SELECT count(*) FROM public.notifications WHERE user_id = v_rep_a AND related_entity_type = 'quote' AND related_entity_id = v_program) <> 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL step 8: the four notices are not all rep A''s (3 about job 1, 1 about the quote)';
  END IF;

  -- 9. Only set_job_payer_program_link writes this notice type (Sol MED, Taha 2026-12-10): rep B writing one straight into
  --    notifications is refused, while the notice types a rep could already send still go through.
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub', v_rep_b::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_rep_b, 'role', 'authenticated')::text, true);
  BEGIN
    INSERT INTO public.notifications (user_id, title, message, notification_type, related_entity_type, related_entity_id)
      VALUES (v_rep_a, 'Acres added to your program', 'forged', 'payer_program_link', 'job', v_job);
    RAISE EXCEPTION 'SMOKE_FAIL step 9: a rep wrote a payer_program_link notice straight into notifications';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  INSERT INTO public.notifications (user_id, title, message, notification_type)
    VALUES (v_rep_a, 'QA note ' || v_tag, 'still allowed', 'team_note');
  RESET ROLE;
  IF (SELECT count(*) FROM public.notifications WHERE user_id = v_rep_a AND notification_type = 'payer_program_link') <> 4 THEN
    RAISE EXCEPTION 'SMOKE_FAIL step 9: the refused insert left a payer_program_link row';
  END IF;

  -- 10. The full notice goes only to an owner who could read this link in the app (the rule of
  --     _can_read_job_payer_programs: an active admin, or an active sales rep with Jobs and Program Tracker on; Sol final
  --     HIGH). Rep A with Jobs on but Program Tracker off gets the short notice.
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  UPDATE public.profiles SET denied_pages = ARRAY['program-tracker'] WHERE id = v_rep_a;
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub', v_rep_b::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_rep_b, 'role', 'authenticated')::text, true);
  PERFORM public.set_job_payer_program_link(v_job, v_field, v_payer, v_plan_one, v_plan_two, 'notice-b-tracker-off-' || v_tag);
  RESET ROLE;
  IF (SELECT count(*) FROM public.notifications WHERE user_id = v_rep_a AND notification_type = 'payer_program_link' AND related_entity_type = 'job') <> 3
     OR (SELECT count(*) FROM public.notifications WHERE user_id = v_rep_a AND notification_type = 'payer_program_link' AND related_entity_type = 'quote'
           AND created_by IS NULL AND message = format('Acres were added to your program NOTICE-PROG-%s · Corn program (section 1).', v_tag)) <> 1 THEN
    RAISE EXCEPTION 'SMOKE_FAIL step 10: an owner with Program Tracker off must get the short notice only';
  END IF;

  -- 11. Rep A is moved to the office role (Settings drops page keys the new role does not have, so denied_pages is empty):
  --     still the short notice, never the job details.
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  UPDATE public.profiles SET role = 'office', denied_pages = '{}' WHERE id = v_rep_a;
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub', v_rep_b::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_rep_b, 'role', 'authenticated')::text, true);
  PERFORM public.set_job_payer_program_link(v_job, v_field, v_payer, v_plan_two, v_plan_one, 'notice-b-office-' || v_tag);
  RESET ROLE;
  IF (SELECT count(*) FROM public.notifications WHERE user_id = v_rep_a AND notification_type = 'payer_program_link' AND related_entity_type = 'job') <> 3
     OR (SELECT count(*) FROM public.notifications WHERE user_id = v_rep_a AND notification_type = 'payer_program_link' AND related_entity_type = 'quote'
           AND created_by IS NULL AND message = format('Acres were added to your program NOTICE-PROG-%s · Unnamed plan (section 2).', v_tag)) <> 2 THEN
    RAISE EXCEPTION 'SMOKE_FAIL step 11: an owner whose role has no Jobs page must get the short notice only';
  END IF;

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK';
END;
$smoke$;
