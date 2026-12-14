-- SMOKE (rolled back by design): delete_rebate_program deletes a program and its claims together; a retry with the same
-- key replays; a non-admin and an unknown program are refused with nothing deleted.
DO $smoke$
DECLARE
  v_admin uuid; v_other uuid; v_prog uuid; v_prog2 uuid; v_r jsonb; v_n int; v_key text := 'smoke-del-rebate-' || gen_random_uuid()::text;
BEGIN
  SELECT id INTO v_admin FROM public.profiles WHERE role = 'admin' AND is_active = true LIMIT 1;
  SELECT id INTO v_other FROM public.profiles WHERE role <> 'admin' AND is_active = true LIMIT 1;
  IF v_admin IS NULL OR v_other IS NULL THEN RAISE EXCEPTION 'SMOKE_SETUP: need an active admin and an active non-admin'; END IF;
  INSERT INTO public.rebate_programs (program_name, manufacturer, season, start_date, end_date)
    VALUES ('[SMOKE] prog', '[SMOKE] maker', 2026, DATE '2026-01-01', DATE '2026-12-31') RETURNING id INTO v_prog;
  INSERT INTO public.rebate_programs (program_name, manufacturer, season, start_date, end_date)
    VALUES ('[SMOKE] prog2', '[SMOKE] maker', 2026, DATE '2026-01-01', DATE '2026-12-31') RETURNING id INTO v_prog2;
  INSERT INTO public.rebate_claims (program_id, claim_number, quantity, claim_amount_cents, status)
    VALUES (v_prog, 'SMOKE-DEL-1', 1, 100, 'pending'), (v_prog, 'SMOKE-DEL-2', 1, 200, 'paid'), (v_prog2, 'SMOKE-DEL-3', 1, 300, 'pending');

  -- no sign-in, then a non-admin: refused, nothing deleted
  PERFORM set_config('request.jwt.claims', '', true);
  BEGIN PERFORM public.delete_rebate_program(v_prog, v_key); RAISE EXCEPTION 'SMOKE_FAIL: no-auth call ran';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM NOT LIKE 'AUTH_REQUIRED%' THEN RAISE; END IF; END;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_other, 'role', 'authenticated')::text, true);
  BEGIN PERFORM public.delete_rebate_program(v_prog, v_key); RAISE EXCEPTION 'SMOKE_FAIL: non-admin call ran';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM NOT LIKE 'INSUFFICIENT_ROLE%' THEN RAISE; END IF; END;
  IF (SELECT count(*) FROM public.rebate_claims WHERE program_id = v_prog) <> 2 THEN RAISE EXCEPTION 'SMOKE_FAIL: refused call deleted claims'; END IF;

  -- admin: no key refused; unknown program refused
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  BEGIN PERFORM public.delete_rebate_program(v_prog, NULL); RAISE EXCEPTION 'SMOKE_FAIL: keyless call ran';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM NOT LIKE 'IDEMPOTENCY_KEY_REQUIRED%' THEN RAISE; END IF; END;
  BEGIN PERFORM public.delete_rebate_program(gen_random_uuid(), 'smoke-del-unknown-' || gen_random_uuid()::text); RAISE EXCEPTION 'SMOKE_FAIL: unknown program deleted';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM NOT LIKE 'REBATE_PROGRAM_NOT_FOUND%' THEN RAISE; END IF; END;

  -- admin deletes: the program and both of its claims go, the other program's claim stays
  v_r := public.delete_rebate_program(v_prog, v_key);
  IF (v_r ->> 'claims_deleted')::int <> 2 THEN RAISE EXCEPTION 'SMOKE_FAIL: expected 2 claims deleted, got %', v_r; END IF;
  SELECT count(*) INTO v_n FROM public.rebate_programs WHERE id = v_prog;
  IF v_n <> 0 THEN RAISE EXCEPTION 'SMOKE_FAIL: program still there'; END IF;
  IF EXISTS (SELECT 1 FROM public.rebate_claims WHERE program_id = v_prog) THEN RAISE EXCEPTION 'SMOKE_FAIL: claims still there'; END IF;
  IF (SELECT count(*) FROM public.rebate_claims WHERE program_id = v_prog2) <> 1 THEN RAISE EXCEPTION 'SMOKE_FAIL: other program lost a claim'; END IF;

  -- a retry (lost reply) with the same key replays the saved result; the same key for another program is refused
  IF public.delete_rebate_program(v_prog, v_key) IS DISTINCT FROM v_r THEN RAISE EXCEPTION 'SMOKE_FAIL: replay differs'; END IF;
  BEGIN PERFORM public.delete_rebate_program(v_prog2, v_key); RAISE EXCEPTION 'SMOKE_FAIL: key reused for another program';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM LIKE 'SMOKE_FAIL%' THEN RAISE; END IF; END;
  IF NOT EXISTS (SELECT 1 FROM public.rebate_programs WHERE id = v_prog2) THEN RAISE EXCEPTION 'SMOKE_FAIL: other program deleted'; END IF;

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK';
END
$smoke$;
