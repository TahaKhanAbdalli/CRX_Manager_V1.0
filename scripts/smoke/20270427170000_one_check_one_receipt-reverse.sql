-- If 20270429001200_check_receipt_scope_and_binding is installed, run its pinned reverse first.
-- Reverse of 20270427170000_one_check_one_receipt.sql. Run as a reviewed migration, in one transaction, ONLY after the
-- screens that send p_confirm_duplicate_token are reverted AND every open tab has refreshed (a tab loaded before the
-- revert still sends the token and would fail against the old signatures); otherwise run it outside working hours.
-- Re-creates the previous allocate_payment (20270408100000), create_prepay_check_splits (20261016060000) and its inner
-- function (20270405130000) byte-identical (md5 pinned), drops the two helpers. No receipt or log row is touched: override
-- rows already written stay readable. Round-trip proof: scripts/smoke/prove-one-check-one-receipt-local.mjs (P16, P30).
SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE one_check_one_receipt_reverse_tx ON COMMIT DROP AS SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
DECLARE
  v_bad text;
BEGIN
  IF to_regclass('pg_temp.one_check_one_receipt_reverse_tx') IS NULL
     OR (SELECT transaction_id FROM pg_temp.one_check_one_receipt_reverse_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'ONE_CHECK_REVERSE: run this file as one transaction (psql -1 or the apply script)';
  END IF;
  SELECT string_agg(e.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public.allocate_payment(uuid,bigint,text,text,text,date,text,jsonb,uuid,text,jsonb,text)', '39d85df1c03237c34a37d913bb77ccfe'),
      ('public.create_prepay_check_splits(uuid,text,jsonb,uuid,text,bigint,text)', '23867467579ea2f3eda73c4e0ba1adda'),
      ('public._create_prepay_check_splits_replay_impl_20261015(uuid,text,jsonb,uuid,text,bigint,text)', '8cb58a59b53626eae87667147bef01db'),
      ('public._normalize_check_ref_20261213(text)', 'cff81288ff23d158b29319054c43fe55'),
      ('public._check_duplicate_receipt_20261213(uuid,text[],bigint,text,uuid,text)', 'df27308a1494423ce9bd13cb492e83f1')
    ) AS e(sig, body_md5)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
   WHERE p.oid IS NULL OR md5(replace(p.prosrc, chr(13), '')) <> e.body_md5;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'ONE_CHECK_REVERSE: these are not the functions the migration created: %', v_bad;
  END IF;
END;
$preflight$;

DROP FUNCTION public.create_prepay_check_splits(uuid, text, jsonb, uuid, text, bigint, text);
DROP FUNCTION public._create_prepay_check_splits_replay_impl_20261015(uuid, text, jsonb, uuid, text, bigint, text);
DROP FUNCTION public.allocate_payment(uuid, bigint, text, text, text, date, text, jsonb, uuid, text, jsonb, text);
DROP FUNCTION public._check_duplicate_receipt_20261213(uuid, text[], bigint, text, uuid, text);
DROP FUNCTION public._normalize_check_ref_20261213(text);

CREATE FUNCTION public.allocate_payment(p_customer_id uuid, p_total_cents bigint, p_payment_method text, p_reference_number text DEFAULT NULL::text, p_check_number text DEFAULT NULL::text, p_payment_date date DEFAULT NULL::date, p_notes text DEFAULT NULL::text, p_allocations jsonb DEFAULT '[]'::jsonb, p_performed_by uuid DEFAULT NULL::uuid, p_idempotency_key text DEFAULT NULL::text, p_expected_open_invoices jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid;
  v_cached_result jsonb;
  v_alloc jsonb;
  v_inv record;
  v_alloc_cents bigint;
  v_sum_allocated bigint := 0;
  v_set_id uuid;
  v_current_season integer;
  v_business_date date;
  v_prepay_cents bigint;
  v_result jsonb;
  v_allocation_count integer := 0;
  v_next_version integer;
  v_customer_name text;
  v_idem_request jsonb;
  v_idem_row record;
  v_idem_claim_count integer := 0;
BEGIN
  v_actor := auth.uid();
  IF v_actor IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ACTOR_MISMATCH: p_performed_by does not match authenticated user';
  END IF;

  -- Who may call, before any saved receipt is read or a key is claimed (Sol, M8 round 2).
  IF NOT EXISTS (
    SELECT 1 FROM profiles WHERE id = v_actor AND is_active = true AND role IN ('admin', 'sales_rep', 'office')
  ) THEN
    RAISE EXCEPTION 'Not authorized to allocate payments';
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    v_idem_request := jsonb_build_object(
      'customer_id', p_customer_id,
      'total_cents', p_total_cents,
      'payment_method', p_payment_method,
      'reference_number', p_reference_number,
      'check_number', p_check_number,
      'payment_date', p_payment_date,
      'notes', p_notes,
      'allocations', p_allocations,
      'performed_by', p_performed_by,
      'authenticated_actor', v_actor
    );

    -- Preserve check_idempotency()'s expiry behavior before claiming the key.
    DELETE FROM idempotency_keys WHERE expires_at < now();

    -- Atomic claim. A concurrent INSERT for this key blocks on the UNIQUE
    -- constraint. If its transaction commits, this INSERT takes the conflict
    -- path; if it rolls back, this INSERT succeeds and owns the claim.
    INSERT INTO idempotency_keys (idempotency_key, operation, result)
    VALUES (
      p_idempotency_key,
      'allocate_payment',
      jsonb_build_object(
        '_contract', 'allocate_payment_v1',
        '_date_intent_version', 1,
        'request', v_idem_request,
        'response', NULL
      )
    )
    ON CONFLICT (idempotency_key) DO NOTHING;

    GET DIAGNOSTICS v_idem_claim_count = ROW_COUNT;

    IF v_idem_claim_count = 0 THEN
      SELECT operation, result INTO v_idem_row
      FROM idempotency_keys
      WHERE idempotency_key = p_idempotency_key
        AND operation = 'allocate_payment';

      IF NOT FOUND THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CLAIM_LOST: key % disappeared after conflict', p_idempotency_key;
      END IF;

      IF v_idem_row.operation IS DISTINCT FROM 'allocate_payment' THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CROSS_OP_KEY_REUSE: idempotency_key % is already in use for operation %; cannot reuse it for operation %',
          p_idempotency_key, v_idem_row.operation, 'allocate_payment';
      END IF;

      -- Only a receipt that recorded its request (and so its caller) is replayed.
      IF v_idem_row.result->>'_contract' = 'allocate_payment_v1' AND v_idem_row.result ? 'request' THEN
        -- Old v1 entries eagerly evaluated the date default and cannot tell
        -- omission from an explicit date. Normalize only those older entries.
        -- New entries mark raw date intent, so explicit-to-omitted changes
        -- reject while unchanged omitted-date retries work across midnight.
        IF p_payment_date IS NULL
           AND NOT (v_idem_row.result ? '_date_intent_version') THEN
          v_idem_request := jsonb_set(v_idem_request, '{payment_date}',
            v_idem_row.result->'request'->'payment_date');
        END IF;
        IF v_idem_row.result->'request' IS DISTINCT FROM v_idem_request THEN
          RAISE EXCEPTION 'IDEMPOTENCY_ARGUMENT_MISMATCH: key % was already used for different allocate_payment arguments',
            p_idempotency_key;
        END IF;

        v_cached_result := v_idem_row.result->'response';
        IF v_cached_result IS NULL OR v_cached_result = 'null'::jsonb THEN
          RAISE EXCEPTION 'IDEMPOTENCY_RESULT_NOT_READY: key % has no committed allocate_payment result',
            p_idempotency_key;
        END IF;

        RETURN v_cached_result;
      END IF;

      -- A legacy receipt (bare response, no request or actor) or a v1 one without its request cannot be checked
      -- against this call, so it is never returned for it: nothing is saved, and the caller checks Payment History.
      RAISE EXCEPTION 'IDEMPOTENCY_ARGUMENT_MISMATCH: key % holds an allocate_payment receipt that cannot be matched to this request',
        p_idempotency_key;
    END IF;
  END IF;

  IF p_total_cents <= 0 THEN RAISE EXCEPTION 'Payment amount must be positive'; END IF;

  -- Keep an omitted date as NULL in the request fingerprint. Resolve it only
  -- after replay so retries retain the original result across Chicago midnight.
  v_business_date := (now() AT TIME ZONE 'America/Chicago')::date;
  p_payment_date := COALESCE(p_payment_date, v_business_date);
  -- KI-95: a future-dated payment makes past-date AR aging unrebuildable; compare in Central business days.
  IF p_payment_date > v_business_date THEN
    RAISE EXCEPTION 'PAYMENT_DATE_IN_FUTURE: payment date % is after today (%) in Central time',
      p_payment_date, v_business_date USING ERRCODE = '22023';
  END IF;
  PERFORM check_period_open(p_payment_date);

  -- Stale invoice list (Mason, 2026-11-29): when the screen sends the open invoices it allocated against, they
  -- must still be exactly this customer's open invoices the caller may read, at those balances, or nothing is saved.
  IF p_expected_open_invoices IS NOT NULL THEN
  DECLARE
    v_stale_locked uuid[];
  BEGIN
    IF jsonb_typeof(p_expected_open_invoices) <> 'array' THEN
      RAISE EXCEPTION 'STALE_INVOICE_LIST_INVALID: the invoice list sent is not a list' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_expected_open_invoices) e
      WHERE jsonb_typeof(e) <> 'object'
         OR jsonb_typeof(e->'invoice_id') IS DISTINCT FROM 'string'
         OR jsonb_typeof(e->'balance_cents') IS DISTINCT FROM 'number'
    ) THEN
      RAISE EXCEPTION 'STALE_INVOICE_LIST_INVALID: each invoice sent needs an invoice_id and a balance_cents' USING ERRCODE = '22023';
    END IF;
    -- A separate statement, so no cast below meets a value that is not an id or a whole number of cents.
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_expected_open_invoices) e
      WHERE (e->>'invoice_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         OR (e->>'balance_cents') !~ '^[0-9]{1,18}$'
    ) THEN
      RAISE EXCEPTION 'STALE_INVOICE_LIST_INVALID: an invoice sent has an invalid id or balance' USING ERRCODE = '22023';
    END IF;
    IF (SELECT count(*) <> count(DISTINCT (e->>'invoice_id')::uuid) FROM jsonb_array_elements(p_expected_open_invoices) e) THEN
      RAISE EXCEPTION 'STALE_INVOICE_LIST_INVALID: an invoice is listed twice' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_allocations) a
       WHERE (a->>'amount_cents')::bigint > 0
         AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_expected_open_invoices) e
                          WHERE (e->>'invoice_id')::uuid = (a->>'invoice_id')::uuid)
    ) THEN
      RAISE EXCEPTION 'STALE_INVOICE_LIST_INVALID: an allocated invoice is not in the invoice list sent' USING ERRCODE = '22023';
    END IF;

    -- Lock the customer's open invoices, then compare in a later statement: in READ COMMITTED that statement reads
    -- everything committed before it, and a change to a locked invoice waits until this payment ends. An open invoice
    -- the lock did not take (it opened in between) counts as a change. One that becomes open after the comparison is
    -- ordered after this payment, which leaves it untouched. NO KEY UPDATE: balances and status wait, child rows do not.
    SELECT coalesce(array_agg(l.id), '{}') INTO v_stale_locked
      FROM (SELECT id FROM invoices
             WHERE customer_id = p_customer_id AND status IN ('posted', 'overdue') AND balance_cents > 0
               AND deleted_at IS NULL
             ORDER BY id
               FOR NO KEY UPDATE) l;

    -- The screen lists only what invoices_select lets the caller read (an admin all; a sales rep the invoices they
    -- created or sell), so the comparison mirrors that rule; the preflight pins it.
    IF EXISTS (
      SELECT 1
        FROM (SELECT id, balance_cents FROM invoices
               WHERE customer_id = p_customer_id AND status IN ('posted', 'overdue') AND balance_cents > 0
                 AND deleted_at IS NULL
                 AND (is_admin() OR public.is_office() OR created_by = v_actor OR salesman_id = v_actor)) cur
        FULL JOIN (SELECT (e->>'invoice_id')::uuid AS id, (e->>'balance_cents')::bigint AS balance_cents
                     FROM jsonb_array_elements(p_expected_open_invoices) e) sent
          ON sent.id = cur.id
       WHERE cur.id IS NULL OR sent.id IS NULL OR sent.balance_cents IS DISTINCT FROM cur.balance_cents
          OR cur.id <> ALL (v_stale_locked)
    ) THEN
      RAISE EXCEPTION 'STALE_INVOICE_LIST: this customer''s open invoices changed after the payment was allocated; nothing was saved';
    END IF;
  END;
  END IF;

  SELECT farm_name INTO v_customer_name FROM customers WHERE id = p_customer_id;

  -- Prepay still belongs to the current season, even for an explicit backdate.
  -- Advance that season at Chicago midnight on October 1, never at UTC midnight.
  v_current_season := CASE WHEN extract(month FROM v_business_date) >= 10
    THEN extract(year FROM v_business_date)::integer + 1
    ELSE extract(year FROM v_business_date)::integer END;

  SELECT COALESCE(MAX(version), 0) + 1 INTO v_next_version
  FROM allocation_sets WHERE entity_type = 'payment' AND entity_id = p_customer_id;

  INSERT INTO allocation_sets (
    entity_type, entity_id, version,
    customer_id, total_payment_cents, payment_method,
    reference_number, check_number, payment_date,
    notes, season, created_by
  ) VALUES (
    'payment', p_customer_id, v_next_version,
    p_customer_id, p_total_cents, p_payment_method,
    p_reference_number, p_check_number, p_payment_date,
    p_notes, v_current_season, v_actor
  ) RETURNING id INTO v_set_id;

  FOR v_alloc IN SELECT * FROM jsonb_array_elements(p_allocations)
  LOOP
    v_alloc_cents := (v_alloc->>'amount_cents')::bigint;
    IF v_alloc_cents <= 0 THEN CONTINUE; END IF;

    SELECT * INTO v_inv FROM invoices
    WHERE id = (v_alloc->>'invoice_id')::uuid
      AND customer_id = p_customer_id
      AND status IN ('posted', 'overdue')
      AND deleted_at IS NULL
      -- Only an invoice the caller may read (invoices_select, pinned by the preflight): an admin or office any, a
      -- sales rep the ones they created or sell (Sol, round 1 on this PR).
      AND (is_admin() OR public.is_office() OR created_by = v_actor OR salesman_id = v_actor)
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Invoice % not found or not eligible for payment', (v_alloc->>'invoice_id');
    END IF;

    IF v_alloc_cents > v_inv.balance_cents THEN
      -- round(), not numeric(12,2): an absurd amount must reach this message, not a numeric overflow.
      RAISE EXCEPTION 'Allocation ($%) exceeds balance ($%) on invoice %',
        round(v_alloc_cents / 100.0, 2), round(v_inv.balance_cents / 100.0, 2), v_inv.invoice_number;
    END IF;

    INSERT INTO invoice_line_allocations (
      allocation_set_id, invoice_id, amount_cents,
      bill_to_customer_id, split_percentage
    ) VALUES (
      v_set_id, v_inv.id, v_alloc_cents, p_customer_id, 100
    );

    UPDATE invoices SET
      paid_amount_cents = paid_amount_cents + v_alloc_cents,
      status = CASE
        -- CREDIT-APPLY: include credit_applied_cents in the →paid recompute
        WHEN (total_amount_cents - (paid_amount_cents + v_alloc_cents) - prepay_applied_cents - write_off_cents - credit_applied_cents) <= 0
        THEN 'paid'
        ELSE status
      END,
      updated_at = now()
    WHERE id = v_inv.id;

    v_sum_allocated := v_sum_allocated + v_alloc_cents;
    v_allocation_count := v_allocation_count + 1;
  END LOOP;

  IF v_sum_allocated > p_total_cents THEN
    RAISE EXCEPTION 'OVER_ALLOCATED: allocations total $% but payment is only $%',
      (v_sum_allocated / 100.0)::numeric(12,2), (p_total_cents / 100.0)::numeric(12,2);
  END IF;

  UPDATE allocation_sets SET
    total_allocated_cents = v_sum_allocated,
    updated_at = now()
  WHERE id = v_set_id;

  v_prepay_cents := p_total_cents - v_sum_allocated;
  IF v_prepay_cents > 0 THEN
    INSERT INTO prepay_credits (
      customer_id, season, original_amount_cents, balance_cents,
      source_type, source_reference, allocation_set_id, created_by
    ) VALUES (
      p_customer_id, v_current_season, v_prepay_cents, v_prepay_cents,
      'overpayment', 'From payment ' || COALESCE(p_reference_number, p_check_number, v_set_id::text),
      v_set_id,
      v_actor
    );
    UPDATE customers SET
      prepay_balance_cents = COALESCE(prepay_balance_cents, 0) + v_prepay_cents,
      updated_at = now()
    WHERE id = p_customer_id;
  END IF;

  INSERT INTO activity_feed (
    event_type, description, performed_by,
    related_entity_type, related_entity_id, customer_id
  ) VALUES (
    'payment_allocated',
    'Payment of $' || (p_total_cents / 100.0)::text || ' allocated (' || v_allocation_count || ' invoices)',
    v_actor, 'allocation_set', v_set_id, p_customer_id
  );

  INSERT INTO financial_audit_log (
    operation_type, entity_type, entity_id, actor_role,
    new_values, total_impact_cents, description
  ) VALUES (
    'payment_allocated', 'allocation_set', v_set_id,
    (SELECT role FROM profiles WHERE id = v_actor),
    jsonb_build_object(
      'customer_id', p_customer_id,
      'customer_name', v_customer_name,
      'payment_method', p_payment_method,
      'reference_number', p_reference_number,
      'total_cents', p_total_cents,
      'allocated_cents', v_sum_allocated,
      'prepay_cents', v_prepay_cents,
      'invoices_paid', v_allocation_count
    ),
    p_total_cents,
    'Payment $' || (p_total_cents / 100.0)::numeric(12,2) || ' from ' ||
    COALESCE(v_customer_name, 'customer') || ' via ' || p_payment_method ||
    CASE WHEN v_prepay_cents > 0 THEN ' ($' || (v_prepay_cents / 100.0)::numeric(12,2) || ' to prepay)' ELSE '' END
  );

  v_result := jsonb_build_object(
    'success', true,
    'allocation_set_id', v_set_id,
    'total_allocated_cents', v_sum_allocated,
    'prepay_created_cents', v_prepay_cents,
    'invoices_paid', v_allocation_count
  );

  IF p_idempotency_key IS NOT NULL THEN
    UPDATE idempotency_keys
    SET result = jsonb_build_object(
      '_contract', 'allocate_payment_v1',
      '_date_intent_version', 1,
      'request', v_idem_request,
      'response', v_result
    )
    WHERE idempotency_key = p_idempotency_key
      AND operation = 'allocate_payment';
  END IF;

  RETURN v_result;
END;
$function$;
REVOKE ALL ON FUNCTION public.allocate_payment(uuid, bigint, text, text, text, date, text, jsonb, uuid, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.allocate_payment(uuid, bigint, text, text, text, date, text, jsonb, uuid, text, jsonb) TO authenticated, service_role;

CREATE FUNCTION public._create_prepay_check_splits_replay_impl_20261015(p_customer_id uuid, p_reference_number text, p_splits jsonb, p_performed_by uuid, p_idempotency_key text DEFAULT NULL::text, p_expected_total_cents bigint DEFAULT NULL::bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor         uuid;
  v_actor_role    text;
  v_split         jsonb;
  v_total_cents   bigint := 0;
  v_credit_id     uuid;
  v_credit_ids    uuid[] := '{}';
  v_label         text;
  v_amount_cents  bigint;
  v_season        integer;
  v_result        jsonb;
  v_existing      jsonb;
  v_declared_split_total bigint;
  v_expected_total_cents bigint;
BEGIN
  v_actor := auth.uid();
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ACTOR_MISMATCH';
  END IF;

  -- Codex P1 fix (2026-05-16): include is_active = true so deactivated admins
  -- with still-valid JWTs cannot create prepay credits.
  SELECT role INTO v_actor_role FROM profiles WHERE id = v_actor AND is_active = true;
  IF v_actor_role IS NULL OR v_actor_role NOT IN ('admin', 'office') THEN
    RAISE EXCEPTION 'NOT_AUTHORIZED: only active admins can create prepay credits';
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    v_existing := check_idempotency(p_idempotency_key, 'create_prepay_check_splits');
    IF v_existing IS NOT NULL THEN RETURN v_existing; END IF;
  END IF;

  IF p_splits IS NULL OR jsonb_typeof(p_splits) <> 'array' OR jsonb_array_length(p_splits) = 0 THEN
    RAISE EXCEPTION 'INVALID_SPLITS: at least one split is required';
  END IF;
  SELECT COALESCE(SUM(NULLIF(split->>'amount_cents', '')::bigint), 0)
    INTO v_declared_split_total
    FROM jsonb_array_elements(p_splits) split;

  -- A missing value identifies a pre-deploy/stale client. Its historical contract
  -- declared the check total only through the splits themselves, so preserve that
  -- behavior during rollout. New clients send the independent expected total.
  v_expected_total_cents := COALESCE(p_expected_total_cents, v_declared_split_total);
  IF v_expected_total_cents <= 0 THEN
    RAISE EXCEPTION 'INVALID_CHECK_TOTAL: expected check total must be positive';
  END IF;

  IF v_declared_split_total IS DISTINCT FROM v_expected_total_cents THEN
    RAISE EXCEPTION 'PREPAY_SPLIT_TOTAL_MISMATCH: split total % must equal check total %',
      v_declared_split_total, v_expected_total_cents
      USING ERRCODE = 'P0001';
  END IF;

  v_season := current_season();

  FOR v_split IN SELECT * FROM jsonb_array_elements(p_splits)
  LOOP
    v_label        := NULLIF(v_split->>'label', '');
    v_amount_cents := (v_split->>'amount_cents')::bigint;

    IF v_amount_cents IS NULL OR v_amount_cents <= 0 THEN
      RAISE EXCEPTION 'INVALID_AMOUNT: each split amount must be positive (got %)', v_amount_cents;
    END IF;

    INSERT INTO prepay_credits (
      customer_id, season, original_amount_cents, balance_cents,
      payment_method, reference_number, notes, created_by,
      source_type, source_reference, bucket_label
    ) VALUES (
      p_customer_id, v_season, v_amount_cents, v_amount_cents,
      'check', p_reference_number,
      'Check #' || p_reference_number || COALESCE(' — ' || v_label, ''),
      v_actor, 'check', p_reference_number, v_label
    )
    RETURNING id INTO v_credit_id;

    v_credit_ids  := v_credit_ids || v_credit_id;
    v_total_cents := v_total_cents + v_amount_cents;
  END LOOP;

  UPDATE customers
     SET prepay_balance_cents = COALESCE(prepay_balance_cents, 0) + v_total_cents,
         updated_at = now()
   WHERE id = p_customer_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'CUSTOMER_NOT_FOUND: %', p_customer_id;
  END IF;

  INSERT INTO financial_audit_log (
    operation_type, entity_type, entity_id, actor_role,
    new_values, total_impact_cents, description
  ) VALUES (
    'prepay_credit_created', 'prepay_credit', p_customer_id,
    v_actor_role,
    jsonb_build_object(
      'reference_number', p_reference_number,
      'split_count', jsonb_array_length(p_splits),
      'credit_ids', to_jsonb(v_credit_ids),
      'total_cents', v_total_cents
    ),
    v_total_cents,
    'Check #' || p_reference_number || ' split into ' ||
      jsonb_array_length(p_splits) || ' bucket(s) — $' ||
      (v_total_cents / 100.0)::numeric(12,2)
  );

  v_result := jsonb_build_object(
    'success', true,
    'credit_ids', to_jsonb(v_credit_ids),
    'total_cents', v_total_cents,
    'split_count', jsonb_array_length(p_splits)
  );

  IF p_idempotency_key IS NOT NULL THEN
    PERFORM save_idempotency(p_idempotency_key, 'create_prepay_check_splits', v_result);
  END IF;

  RETURN v_result;
END;
$function$;
REVOKE ALL ON FUNCTION public._create_prepay_check_splits_replay_impl_20261015(uuid, text, jsonb, uuid, text, bigint) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.create_prepay_check_splits(
  p_customer_id uuid,
  p_reference_number text,
  p_splits jsonb,
  p_performed_by uuid,
  p_idempotency_key text DEFAULT NULL::text,
  p_expected_total_cents bigint DEFAULT NULL::bigint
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
BEGIN
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED: create_prepay_check_splits requires p_idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ACTOR_MISMATCH';
  END IF;
  -- p_splits is fingerprinted as sent: a reordered split list is a different request.
  v_fingerprint := public._replay_fingerprint_20261015(jsonb_build_object(
    'actor_id', v_actor,
    'customer_id', p_customer_id,
    'reference_number', p_reference_number,
    'splits', p_splits,
    'expected_total_cents', p_expected_total_cents
  ));
  v_replay := public.check_idempotency_intent(p_idempotency_key, 'create_prepay_check_splits', v_actor, v_fingerprint);
  IF v_replay IS NOT NULL AND jsonb_typeof(v_replay -> 'result') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'IDEMPOTENCY_RESULT_INVALID';
  END IF;
  v_result := public._create_prepay_check_splits_replay_impl_20261015(p_customer_id, p_reference_number, p_splits, p_performed_by, p_idempotency_key, p_expected_total_cents);
  IF v_replay IS NULL THEN
    PERFORM public._bind_replay_receipt_20261015(p_idempotency_key, 'create_prepay_check_splits', v_fingerprint);
  END IF;
  RETURN v_result;
END;
$function$;
REVOKE ALL ON FUNCTION public.create_prepay_check_splits(uuid, text, jsonb, uuid, text, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_prepay_check_splits(uuid, text, jsonb, uuid, text, bigint) TO authenticated, service_role;

-- the feed insert rule goes back to what 20270127130000 left
ALTER POLICY activity_insert ON public.activity_feed
  WITH CHECK (performed_by = (SELECT auth.uid()) AND event_type NOT LIKE 'auth\_password\_reset%');

NOTIFY pgrst, 'reload schema';

DO $postflight$
DECLARE
  v_bad text;
  v_path text;
BEGIN
  SELECT string_agg(e.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public.allocate_payment(uuid,bigint,text,text,text,date,text,jsonb,uuid,text,jsonb)', '513e870729f9f36eddae375fa16ec1a5', '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public.create_prepay_check_splits(uuid,text,jsonb,uuid,text,bigint)', 'fb86c8ed833c3d234ec7eeb6b4364dbe', '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public._create_prepay_check_splits_replay_impl_20261015(uuid,text,jsonb,uuid,text,bigint)', '4a14ab319bab5752f2a86046b5db72aa', '{postgres=X/postgres}')
    ) AS e(sig, body_md5, acl)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
   WHERE p.oid IS NULL
      OR md5(replace(p.prosrc, chr(13), '')) <> e.body_md5
      OR pg_get_userbyid(p.proowner) <> 'postgres' OR NOT p.prosecdef
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
      OR p.proacl::text IS DISTINCT FROM e.acl;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'ONE_CHECK_REVERSE: previous functions not restored exactly: %', v_bad;
  END IF;
  -- search_path pinned to pg_catalog so pg_get_expr prints auth.uid() schema-qualified whatever the session's path.
  v_path := current_setting('search_path');
  PERFORM set_config('search_path', 'pg_catalog', true);
  IF NOT EXISTS (
       SELECT 1 FROM pg_policy
        WHERE polrelid = 'public.activity_feed'::regclass AND polname = 'activity_insert' AND polcmd = 'a'
          AND polroles = ARRAY['authenticated'::regrole]::oid[] AND polqual IS NULL
          AND pg_get_expr(polwithcheck, polrelid) =
              '((performed_by = ( SELECT auth.uid() AS uid)) AND (event_type !~~ ''auth\_password\_reset%''::text))') THEN
    RAISE EXCEPTION 'ONE_CHECK_REVERSE: activity_insert not restored';
  END IF;
  PERFORM set_config('search_path', v_path, true);
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
        AND proname IN ('allocate_payment', 'create_prepay_check_splits', '_create_prepay_check_splits_replay_impl_20261015')) <> 3
     OR EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('_normalize_check_ref_20261213', '_check_duplicate_receipt_20261213')) THEN
    RAISE EXCEPTION 'ONE_CHECK_REVERSE: wrong overload set after the reverse';
  END IF;
END;
$postflight$;
