-- 20270423230000 delete_rebate_program_atomic
-- WHAT: delete_rebate_program(program, key): an active admin deletes a rebate program and all its claims in ONE
--   transaction. Before, the Rebates page deleted the claims first and the program second, as two calls: if the
--   second failed (or the browser dropped), the claims were already gone and the program stayed (KI 2026-12-03).
-- SAME RULES AS BEFORE: admin only (the rebate_programs_delete policy), every claim of the program goes with it,
--   whatever its status. Nothing else is changed.
-- RETRY: a required key; the same key and program replays the saved result, so a lost reply is safe to retry.
-- ROLLBACK: DROP FUNCTION public.delete_rebate_program(uuid, text); the page then needs the previous code.

CREATE FUNCTION public.delete_rebate_program(
  p_program_id uuid,
  p_idempotency_key text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_actor       uuid := auth.uid();
  v_fingerprint text;
  v_replay      jsonb;
  v_claims      integer;
  v_result      jsonb;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  -- FOR SHARE holds off a deactivation or demotion until this call commits.
  PERFORM 1 FROM public.profiles WHERE id = v_actor AND is_active = true AND role = 'admin' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'INSUFFICIENT_ROLE: only an active admin can delete a rebate program'; END IF;
  IF p_idempotency_key IS NULL OR p_idempotency_key !~ '\S' THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED: delete_rebate_program requires p_idempotency_key';
  END IF;
  IF p_program_id IS NULL THEN RAISE EXCEPTION 'PROGRAM_REQUIRED'; END IF;

  v_fingerprint := public._replay_fingerprint_20261015(jsonb_build_object(
    'actor_id', v_actor, 'program_id', p_program_id));
  v_replay := public.check_idempotency_intent(p_idempotency_key, 'delete_rebate_program', v_actor, v_fingerprint);
  IF v_replay IS NOT NULL THEN
    IF jsonb_typeof(v_replay -> 'result') IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'IDEMPOTENCY_RESULT_INVALID'; END IF;
    RETURN v_replay -> 'result';
  END IF;

  -- Lock the program first: a claim being created for it waits, then fails its program reference.
  PERFORM 1 FROM public.rebate_programs WHERE id = p_program_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'REBATE_PROGRAM_NOT_FOUND: this rebate program no longer exists'; END IF;

  DELETE FROM public.rebate_claims WHERE program_id = p_program_id;
  GET DIAGNOSTICS v_claims = ROW_COUNT;
  DELETE FROM public.rebate_programs WHERE id = p_program_id;

  v_result := jsonb_build_object('program_id', p_program_id, 'claims_deleted', v_claims);
  PERFORM public.save_idempotency(p_idempotency_key, 'delete_rebate_program', v_result);
  PERFORM public._bind_replay_receipt_20261015(p_idempotency_key, 'delete_rebate_program', v_fingerprint);
  RETURN v_result;
END;
$function$;
ALTER FUNCTION public.delete_rebate_program(uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.delete_rebate_program(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_rebate_program(uuid, text) TO authenticated, service_role;
