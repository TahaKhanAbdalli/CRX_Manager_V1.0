-- Normal PO receiving records only usable stock. Keep historical exceptions readable and reversible.
-- idempotency-body-check: exempt. This wrapper reads idempotency_keys through
-- check_idempotency_intent with the receive_po_items operation literal.
-- The delegated _section9_receive_po_items_serialized saves the key via
-- save_idempotency. This wrapper binds the request below, after the batch check.
SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF current_setting('lock_timeout') <> '5s' THEN
    RAISE EXCEPTION 'USABLE_PO_RECEIPT_TRANSACTION_REQUIRED';
  END IF;
  -- The serialized receiver inserts the receipt before increasing the PO line total.
  IF (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc
      WHERE oid = to_regprocedure('public._section9_receive_po_items_serialized(jsonb,uuid,text,boolean)'))
      IS DISTINCT FROM 'b9ac64cb9facffd8e3661e51081b9a18'
     OR (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc
      WHERE oid = to_regprocedure('public.receive_po_items(jsonb,uuid,text,boolean)'))
      IS DISTINCT FROM 'c2870442e8477ddfd41b2a0cef51752e'
     OR (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc
      WHERE oid = to_regprocedure('public._section9_receive_po_items_intent_impl_20260831(jsonb,uuid,text,boolean)'))
      IS DISTINCT FROM 'c7a4305c894d68733dd3a97fb5eb3688'
     OR (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc
      WHERE oid = to_regprocedure('public._section9_receive_po_items_intent_impl_20260826(jsonb,uuid,text,boolean)'))
      IS DISTINCT FROM '08cde85f8b2ead2395b21971c2efbc87'
  THEN RAISE EXCEPTION 'USABLE_PO_RECEIPT_SOURCE_DRIFT'; END IF;
  IF NOT EXISTS (
    SELECT FROM pg_proc p
    WHERE p.oid = to_regprocedure('public.receive_po_items(jsonb,uuid,text,boolean)')
      AND p.proowner = 'postgres'::regrole AND p.prosecdef
      AND p.proconfig = ARRAY['search_path=public, pg_temp']
      AND cardinality(p.proacl) = 3
      AND p.proacl @> ARRAY['postgres=X/postgres','authenticated=X/postgres','service_role=X/postgres']::aclitem[]
  ) OR has_function_privilege('anon', 'public.receive_po_items(jsonb,uuid,text,boolean)', 'EXECUTE') THEN
    RAISE EXCEPTION 'USABLE_PO_RECEIPT_GRANT_OR_SECURITY_DRIFT';
  END IF;
END
$preflight$;

CREATE FUNCTION public._require_usable_po_receipt()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $function$
DECLARE
  remaining numeric;
BEGIN
  -- Historical rows keep their condition. A saved Short is rechecked when its line or quantity changes.
  IF TG_OP = 'UPDATE' AND NEW.condition IS NOT DISTINCT FROM OLD.condition
     AND (NEW.condition IS DISTINCT FROM 'short'
       OR (NEW.po_item_id, NEW.purchase_order_id, NEW.quantity_received)
          IS NOT DISTINCT FROM (OLD.po_item_id, OLD.purchase_order_id, OLD.quantity_received)) THEN
    RETURN NEW;
  END IF;

  IF NEW.condition IS NULL OR NEW.condition NOT IN ('good', 'short') THEN
    RAISE EXCEPTION 'RECEIVING_CONDITION_NOT_USABLE: Only enter usable goods as Good or Short. Set damaged, wrong or mixed goods aside and report separately.';
  END IF;

  IF NEW.condition = 'short' THEN
    SELECT quantity_ordered - COALESCE(quantity_received, 0) INTO remaining
    FROM public.purchase_order_items
    WHERE id = NEW.po_item_id AND purchase_order_id = NEW.purchase_order_id
    FOR UPDATE;
    -- A saved row on the same line is already in the line total, so only its increase counts;
    -- a new or re-pointed row counts in full.
    IF remaining IS NULL OR remaining <= (CASE
        WHEN TG_OP = 'INSERT' OR NEW.po_item_id IS DISTINCT FROM OLD.po_item_id THEN NEW.quantity_received
        ELSE GREATEST(NEW.quantity_received - OLD.quantity_received, 0) END) THEN
      RAISE EXCEPTION 'RECEIVING_SHORT_FILLS_LINE: Short requires an existing PO line with a positive remaining balance after this receipt. Check the PO and choose Good if the line is filled.';
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

ALTER FUNCTION public._require_usable_po_receipt() OWNER TO postgres;
REVOKE ALL ON FUNCTION public._require_usable_po_receipt() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER a2_require_usable_po_receipt
  BEFORE INSERT OR UPDATE OF condition, po_item_id, purchase_order_id, quantity_received
  ON public.receiving_records
  FOR EACH ROW EXECUTE FUNCTION public._require_usable_po_receipt();

-- Preserve the 20261102220000 wrapper and its grants. Only fresh saves reach the batch check.
CREATE OR REPLACE FUNCTION public.receive_po_items(
  p_items jsonb,
  p_performed_by uuid,
  p_idempotency_key text DEFAULT NULL,
  p_allow_over_receive boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_actor_role text;
  v_fingerprint text;
  v_replay jsonb;
  v_result jsonb;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ACTOR_MISMATCH: p_performed_by does not match authenticated user';
  END IF;
  SELECT role INTO v_actor_role FROM public.profiles WHERE id = v_actor AND is_active = true;
  IF v_actor_role IS NULL OR v_actor_role NOT IN ('admin', 'sales_rep') THEN
    RAISE EXCEPTION 'Only admin or sales_rep can receive PO items';
  END IF;
  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = '' THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED: receive_po_items requires p_idempotency_key';
  END IF;

  v_fingerprint := encode(extensions.digest(convert_to(jsonb_build_object(
    'actor_id', v_actor,
    'items', p_items,
    'allow_over_receive', COALESCE(p_allow_over_receive, false)
  )::text, 'UTF8'), 'sha256'), 'hex');
  v_replay := public.check_idempotency_intent(p_idempotency_key, 'receive_po_items', v_actor, v_fingerprint);
  IF v_replay IS NOT NULL THEN
    IF v_replay -> 'result' IS NULL OR jsonb_typeof(v_replay -> 'result') = 'null' THEN
      RAISE EXCEPTION 'IDEMPOTENCY_RESULT_INVALID';
    END IF;
    RETURN v_replay -> 'result';
  END IF;

  -- KI-85: refuse, never normalize, any location but Main Warehouse until transfers exist.
  -- The check share-locks the Main Warehouse row, so it is not deactivated or renamed before the receipt commits.
  IF jsonb_typeof(p_items) = 'array' AND EXISTS (
    SELECT 1
      FROM jsonb_array_elements(p_items) AS i(item)
     WHERE jsonb_typeof(i.item) = 'object'
       AND NOT EXISTS (
         SELECT 1 FROM public.warehouses w
          WHERE w.is_active
            AND w.name = 'Main Warehouse'
            AND COALESCE(i.item->>'storage_location', 'Main Warehouse') = 'Main Warehouse'
          FOR SHARE
       )
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'UNKNOWN_STORAGE_LOCATION: stock can be received only into Main Warehouse until stock transfers between warehouses exist';
  END IF;

  v_result := public._section9_receive_po_items_intent_impl_20260831(
    p_items, p_performed_by, p_idempotency_key, p_allow_over_receive
  );
  -- A single delivery can contain several lots on one line. Judge only this save,
  -- after every lot has posted and while the serialized receiver holds the PO locks.
  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(v_result -> 'receiving_record_ids') AS saved(id)
    JOIN public.receiving_records r ON r.id = saved.id::uuid
    JOIN public.purchase_order_items p ON p.id = r.po_item_id
    WHERE r.condition = 'short' AND p.quantity_received >= p.quantity_ordered
  ) THEN
    RAISE EXCEPTION 'RECEIVING_SHORT_FILLS_LINE: Nothing was received. Check the current PO balance. Choose Good if the delivery fills the line.';
  END IF;
  UPDATE public.idempotency_keys SET request_fingerprint = v_fingerprint, request_actor_id = v_actor
   WHERE idempotency_key = p_idempotency_key AND operation = 'receive_po_items';
  IF NOT FOUND THEN RAISE EXCEPTION 'IDEMPOTENCY_RECEIPT_MISSING'; END IF;
  RETURN v_result;
END;
$function$;

DO $postflight$
DECLARE
  receiver regprocedure := 'public.receive_po_items(jsonb,uuid,text,boolean)'::regprocedure;
  guard regprocedure := 'public._require_usable_po_receipt()'::regprocedure;
BEGIN
  IF (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = receiver)
       IS DISTINCT FROM 'c923dd95230d23e3f3957bf57a023b1f'
     OR has_function_privilege('anon', receiver, 'EXECUTE')
     OR NOT has_function_privilege('authenticated', receiver, 'EXECUTE')
     OR NOT has_function_privilege('service_role', receiver, 'EXECUTE')
  THEN RAISE EXCEPTION 'USABLE_PO_RECEIPT_POSTCONDITION_FAILED'; END IF;
  -- The guard: pinned body, postgres owner, invoker rights, fixed search_path, no API execute.
  IF NOT EXISTS (
    SELECT FROM pg_proc p
    WHERE p.oid = guard AND p.proowner = 'postgres'::regrole AND NOT p.prosecdef
      AND p.proconfig = ARRAY['search_path=public, pg_temp']
      AND md5(replace(p.prosrc, chr(13), '')) = 'b35fe243439b1a42a9b9ba257bdebac5'
  ) OR has_function_privilege('anon', guard, 'EXECUTE')
     OR has_function_privilege('authenticated', guard, 'EXECUTE')
     OR has_function_privilege('service_role', guard, 'EXECUTE')
  THEN RAISE EXCEPTION 'USABLE_PO_RECEIPT_GUARD_POSTCONDITION_FAILED'; END IF;
  -- The trigger: enabled, BEFORE ROW INSERT OR UPDATE (tgtype 1+2+4+16) of exactly these columns.
  IF NOT EXISTS (
    SELECT FROM pg_trigger t
    WHERE t.tgrelid = 'public.receiving_records'::regclass
      AND t.tgname = 'a2_require_usable_po_receipt' AND NOT t.tgisinternal
      AND t.tgfoid = guard AND t.tgenabled = 'O' AND t.tgtype = 23
      AND (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM pg_attribute a
           WHERE a.attrelid = t.tgrelid AND a.attnum = ANY (t.tgattr::int2[]))
        = ARRAY['condition', 'po_item_id', 'purchase_order_id', 'quantity_received']
  ) THEN RAISE EXCEPTION 'USABLE_PO_RECEIPT_TRIGGER_POSTCONDITION_FAILED'; END IF;
END
$postflight$;
