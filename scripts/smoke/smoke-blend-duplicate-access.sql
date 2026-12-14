-- #3420: exercise the existing duplicate lookup under real database roles.
DO $smoke$
DECLARE
  v_ticket uuid := gen_random_uuid();
  v_number text := 'Fixture duplicate lookup ' || v_ticket;
  v_actor record;
  v_admin uuid;
  v_matches uuid[];
  v_wrong_date_count bigint;
  v_deleted_count bigint;
  v_expected uuid[];
  v_lookup regprocedure := 'public.check_duplicate_blend_ticket(text,date)'::regprocedure;
  v_roles text[] := ARRAY['admin', 'sales_rep', 'sales_rep', 'sales_rep', 'office', 'driver', 'applicator'];
  v_users uuid[] := ARRAY[gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
                          gen_random_uuid(), gen_random_uuid(), gen_random_uuid()];
BEGIN
  v_admin := v_users[1];
  INSERT INTO auth.users (id, email, raw_user_meta_data)
  SELECT u.id, u.id || '@fixture.example.test', jsonb_build_object('role', u.role)
  FROM unnest(v_users, v_roles) AS u(id, role);

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  UPDATE public.profiles SET denied_pages = ARRAY['blend-tickets'] WHERE id IN (v_admin, v_users[3]);
  UPDATE public.profiles SET is_active = false WHERE id = v_users[4];
  INSERT INTO public.blend_tickets (id, ticket_number, ticket_date, uploaded_by, status, review_status, source, deleted_at)
  VALUES (v_ticket, v_number, current_date, v_admin, 'completed', 'unreviewed', 'manual', NULL),
         (gen_random_uuid(), v_number || ' unrelated', current_date, v_admin, 'completed', 'unreviewed', 'manual', NULL),
         (gen_random_uuid(), v_number || ' deleted', current_date, v_admin, 'completed', 'unreviewed', 'manual', now());

  FOR v_actor IN
    SELECT id, position, v_roles[position] AS role
    FROM unnest(v_users || ARRAY[gen_random_uuid()]) WITH ORDINALITY AS u(id, position)
  LOOP
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_actor.id, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_actor.id::text, true);
    EXECUTE 'SET LOCAL ROLE authenticated';
    SELECT array_agg(id) INTO v_matches FROM public.check_duplicate_blend_ticket(v_number, current_date);
    SELECT count(*) INTO v_wrong_date_count FROM public.check_duplicate_blend_ticket(v_number, current_date - 1);
    SELECT count(*) INTO v_deleted_count FROM public.check_duplicate_blend_ticket(v_number || ' deleted', current_date);
    EXECUTE 'RESET ROLE';
    v_expected := CASE WHEN v_actor.position IN (1, 2) THEN ARRAY[v_ticket] ELSE NULL END;
    IF v_matches IS DISTINCT FROM v_expected OR v_wrong_date_count <> 0 OR v_deleted_count <> 0 THEN
      RAISE EXCEPTION 'SMOKE_FAIL: duplicate visibility differed for fixture role % case %', v_actor.role, v_actor.position;
    END IF;
  END LOOP;

  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  EXECUTE 'SET LOCAL ROLE service_role';
  SELECT array_agg(id) INTO v_matches FROM public.check_duplicate_blend_ticket(v_number, current_date);
  EXECUTE 'RESET ROLE';
  IF v_matches IS NOT NULL
     OR has_function_privilege('anon', v_lookup, 'EXECUTE')
     OR NOT has_function_privilege('authenticated', v_lookup, 'EXECUTE')
     OR NOT has_function_privilege('service_role', v_lookup, 'EXECUTE')
     OR NOT EXISTS (SELECT FROM pg_proc WHERE oid = v_lookup AND NOT prosecdef AND provolatile = 's'
                    AND proconfig @> ARRAY['search_path=public, pg_temp']) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: duplicate lookup security or service-role access differed';
  END IF;

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK';
END;
$smoke$;
