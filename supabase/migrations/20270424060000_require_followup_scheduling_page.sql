-- #3557: an active sales rep may schedule a follow-up only when at least one
-- of the two customer-facing staff pages that expose this action is allowed.
-- Admin access and all other roles keep their existing behavior.
-- The page rule matches public.caller_page_allowed and _require_page_access (admin passes; a rep passes unless the
-- page is denied); keep this inline copy in step with them if page keys are ever renamed or aliased.
-- ROLLBACK: a reviewed forward migration restoring the 20261110160000 wrapper body.
SET LOCAL lock_timeout = '5s';

DO $preflight$
DECLARE
  v_fn record;
BEGIN
  -- Replace only the reviewed wrapper (20261110160000) calling the reviewed impl (20270419200200); refuse on drift.
  FOR v_fn IN
    SELECT e.signature, e.body_md5, e.authenticated_exec, p.*
    FROM (VALUES
        ('public.create_followup_delivery(uuid,date,uuid,text)', 'bf02d979a206b76a48f71007fa9e2d29', true),
        ('public._create_followup_delivery_replay_impl_20261015(uuid,date,uuid,text)', 'f855d0af02d8e32438d28f100b565837', false)
    ) AS e(signature, body_md5, authenticated_exec)
    LEFT JOIN pg_catalog.pg_proc p ON p.oid = to_regprocedure(e.signature)
  LOOP
    IF md5(replace(v_fn.prosrc, chr(13), '')) IS DISTINCT FROM v_fn.body_md5
       OR v_fn.proowner IS DISTINCT FROM 'postgres'::regrole
       OR v_fn.prosecdef IS DISTINCT FROM true
       OR v_fn.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
       OR has_function_privilege('anon', v_fn.oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_fn.oid, 'EXECUTE') IS DISTINCT FROM v_fn.authenticated_exec THEN
      RAISE EXCEPTION 'FOLLOWUP_PAGE_ACCESS_PREFLIGHT: % differs from its reviewed body or security contract', v_fn.signature;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_catalog.pg_proc WHERE proname = 'create_followup_delivery'
        AND pronamespace = 'public'::regnamespace) <> 1 THEN
    RAISE EXCEPTION 'FOLLOWUP_PAGE_ACCESS_PREFLIGHT: unexpected create_followup_delivery overload';
  END IF;
END;
$preflight$;

CREATE OR REPLACE FUNCTION public.create_followup_delivery(
  p_original_delivery_id uuid,
  p_scheduled_date date DEFAULT NULL::date,
  p_performed_by uuid DEFAULT NULL::uuid,
  p_idempotency_key text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_fingerprint text;
  v_replay jsonb;
  v_result jsonb;
  v_role text;
  v_denied text[];
BEGIN
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED: create_followup_delivery requires p_idempotency_key' USING ERRCODE = '22023';
  END IF;
  -- Preserve the existing actor binding and refuse a rep whose scheduling pages are both denied.
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ACTOR_MISMATCH';
  END IF;
  SELECT role, COALESCE(denied_pages, '{}') INTO v_role, v_denied
    FROM public.profiles
   WHERE id = v_actor AND is_active = true;
  IF v_role IS NULL OR v_role NOT IN ('admin', 'sales_rep') THEN
    RAISE EXCEPTION 'INSUFFICIENT_ROLE';
  END IF;
  -- The app shows its "ask an administrator" message for this error (src/lib/errorSanitizer.ts).
  IF v_role = 'sales_rep' AND 'deliveries' = ANY(v_denied) AND 'delivery-remainders' = ANY(v_denied) THEN
    RAISE EXCEPTION 'PAGE_ACCESS_DENIED: deliveries, delivery-remainders' USING ERRCODE = '42501';
  END IF;
  v_fingerprint := public._replay_fingerprint_20261015(jsonb_build_object(
    'actor_id', v_actor, 'original_delivery_id', p_original_delivery_id,
    'scheduled_date', p_scheduled_date));
  v_replay := public.check_idempotency_intent(p_idempotency_key, 'create_followup_delivery', v_actor, v_fingerprint);
  IF v_replay IS NOT NULL AND jsonb_typeof(v_replay -> 'result') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'IDEMPOTENCY_RESULT_INVALID';
  END IF;
  v_result := public._create_followup_delivery_replay_impl_20261015(p_original_delivery_id, p_scheduled_date, p_performed_by, p_idempotency_key);
  IF v_replay IS NULL THEN
    PERFORM public._bind_replay_receipt_20261015(p_idempotency_key, 'create_followup_delivery', v_fingerprint);
  END IF;
  RETURN v_result;
END;
$function$;

-- Preserve the existing execute surface; this migration changes only the role gate.
REVOKE ALL ON FUNCTION public.create_followup_delivery(uuid, date, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_followup_delivery(uuid, date, uuid, text) TO authenticated, service_role;

DO $postflight$
DECLARE
  v_wrapper oid := to_regprocedure('public.create_followup_delivery(uuid,date,uuid,text)');
  v_impl oid := to_regprocedure('public._create_followup_delivery_replay_impl_20261015(uuid,date,uuid,text)');
BEGIN
  IF v_wrapper IS NULL OR v_impl IS NULL
     OR (SELECT proowner FROM pg_catalog.pg_proc WHERE oid = v_wrapper) IS DISTINCT FROM 'postgres'::regrole
     OR (SELECT prosecdef FROM pg_catalog.pg_proc WHERE oid = v_wrapper) IS DISTINCT FROM true
     OR (SELECT proconfig FROM pg_catalog.pg_proc WHERE oid = v_wrapper) IS DISTINCT FROM ARRAY['search_path=public, pg_temp'] THEN
    RAISE EXCEPTION 'POSTFLIGHT_FOLLOWUP_SECURITY_METADATA_CHANGED';
  END IF;
  IF NOT has_function_privilege('authenticated', v_wrapper, 'EXECUTE')
     OR NOT has_function_privilege('service_role', v_wrapper, 'EXECUTE')
     OR has_function_privilege('anon', v_wrapper, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc p, aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                 WHERE p.oid = v_wrapper AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')
     OR has_function_privilege('anon', v_impl, 'EXECUTE')
     OR has_function_privilege('authenticated', v_impl, 'EXECUTE')
     OR has_function_privilege('service_role', v_impl, 'EXECUTE') THEN
    RAISE EXCEPTION 'POSTFLIGHT_FOLLOWUP_GRANTS_CHANGED';
  END IF;
END;
$postflight$;
