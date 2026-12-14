-- #3420: use the caller's Blend Ticket visibility for duplicate warnings.
SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_proc
    WHERE oid = to_regprocedure('public.check_duplicate_blend_ticket(text,date)')
      AND prosecdef AND md5(prosrc) = 'e16eade32585710f6fe59ccf54316230'
  ) THEN
    RAISE EXCEPTION 'BLEND_DUPLICATE_LOOKUP_BASELINE_DRIFT';
  END IF;
END;
$preflight$;

CREATE OR REPLACE FUNCTION public.check_duplicate_blend_ticket(p_ticket_number text, p_ticket_date date)
RETURNS TABLE(id uuid, ticket_number text, ticket_date date, status text, review_status text)
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, pg_temp
AS $function$
  SELECT bt.id, bt.ticket_number, bt.ticket_date, bt.status, bt.review_status
  FROM public.blend_tickets bt
  WHERE bt.ticket_number = p_ticket_number
    AND bt.ticket_date = p_ticket_date
    AND bt.deleted_at IS NULL
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = (SELECT auth.uid()) AND p.is_active
        AND (p.role = 'admin' OR (p.role = 'sales_rep' AND NOT COALESCE('blend-tickets' = ANY(p.denied_pages), false)))
    );
$function$;

REVOKE EXECUTE ON FUNCTION public.check_duplicate_blend_ticket(text, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.check_duplicate_blend_ticket(text, date) TO authenticated, service_role;

DO $postflight$
DECLARE
  v_lookup regprocedure := 'public.check_duplicate_blend_ticket(text,date)'::regprocedure;
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_proc
    WHERE oid = v_lookup AND NOT prosecdef AND provolatile = 's'
      AND proconfig @> ARRAY['search_path=public, pg_temp']
  ) OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.blend_tickets'::regclass)
    OR has_function_privilege('anon', v_lookup, 'EXECUTE')
    OR NOT has_function_privilege('authenticated', v_lookup, 'EXECUTE')
    OR NOT has_function_privilege('service_role', v_lookup, 'EXECUTE') THEN
    RAISE EXCEPTION 'BLEND_DUPLICATE_LOOKUP_SECURITY_DRIFT';
  END IF;
END;
$postflight$;
