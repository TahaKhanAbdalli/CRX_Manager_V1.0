-- Written 2026-12-14. Apply status is tracked in docs/reference/migrations.d/.
-- #3559 item 1: match checks separately from other referenced payments. Bind Record Anyway to the exact save and every current match.
-- Reuse the existing request fingerprint helper. No public signature, replay, lock or audit changes.
-- Rollback: scripts/smoke/20270429001200_check_receipt_scope_and_binding-reverse.sql. No stored receipts or logs change.
-- caller-analysis: allocate_payment :: authenticated and service_role keep EXECUTE for the existing payment screens.
SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE check_receipt_scope_tx ON COMMIT DROP AS SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
DECLARE
  v_bad text;
BEGIN
  IF to_regclass('pg_temp.check_receipt_scope_tx') IS NULL THEN
    RAISE EXCEPTION 'CHECK_RECEIPT_PREFLIGHT: run as one transaction';
  END IF;
  IF (SELECT transaction_id FROM pg_temp.check_receipt_scope_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'CHECK_RECEIPT_PREFLIGHT: run as one transaction';
  END IF;
  SELECT string_agg(e.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public.allocate_payment(uuid,bigint,text,text,text,date,text,jsonb,uuid,text,jsonb,text)', '39d85df1c03237c34a37d913bb77ccfe', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public.create_prepay_check_splits(uuid,text,jsonb,uuid,text,bigint,text)', '23867467579ea2f3eda73c4e0ba1adda', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public._create_prepay_check_splits_replay_impl_20261015(uuid,text,jsonb,uuid,text,bigint,text)', '8cb58a59b53626eae87667147bef01db', true, '{postgres=X/postgres}'),
      ('public._normalize_check_ref_20261213(text)', 'cff81288ff23d158b29319054c43fe55', false, '{postgres=X/postgres}'),
      ('public._check_duplicate_receipt_20261213(uuid,text[],bigint,text,uuid,text)', 'df27308a1494423ce9bd13cb492e83f1', false, '{postgres=X/postgres}')
    ) AS e(sig, body_md5, secdef, acl)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
   WHERE p.oid IS NULL
      OR md5(replace(p.prosrc, chr(13), '')) <> e.body_md5
      OR pg_get_userbyid(p.proowner) <> 'postgres' OR p.prosecdef IS DISTINCT FROM e.secdef
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
      OR p.proacl::text IS DISTINCT FROM e.acl;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'CHECK_RECEIPT_PREFLIGHT: body, owner, search_path or grants wrong for: %', v_bad;
  END IF;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
        AND proname IN ('allocate_payment', 'create_prepay_check_splits', '_create_prepay_check_splits_replay_impl_20261015',
                        '_normalize_check_ref_20261213', '_check_duplicate_receipt_20261213')) <> 5 THEN
    RAISE EXCEPTION 'CHECK_RECEIPT_PREFLIGHT: wrong overload set';
  END IF;
END;
$preflight$;

-- Only the internal lookup changes signature. Keep one overload and no API grants.
DROP FUNCTION public._check_duplicate_receipt_20261213(uuid, text[], bigint, text, uuid, text);

CREATE OR REPLACE FUNCTION public._check_duplicate_receipt_20261213(p_customer_id uuid, p_refs text[], p_total_cents bigint, p_token text, p_actor uuid, p_kind text, p_idempotency_key text, p_request jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_is_check boolean := (p_request->>'payment_method') = 'check';
  v_whitespace constant text := E' \t\n\r\f\013';
  v_nums text[];
  v_count integer;
  v_all jsonb;
  v_token text;
  v_detail jsonb;
BEGIN
  IF v_is_check THEN
    SELECT COALESCE(array_agg(DISTINCT x.n), '{}'::text[]) INTO v_nums
      FROM (SELECT public._normalize_check_ref_20261213(r) AS n FROM unnest(p_refs) AS r) x
     WHERE x.n <> '';
  ELSE
    -- allocate_payment passes [check number, reference]. Only the reference counts here, punctuation included.
    v_nums := ARRAY[lower(btrim(p_refs[2], v_whitespace))];
    IF NULLIF(v_nums[1], '') IS NULL THEN RETURN NULL; END IF;
  END IF;
  IF cardinality(v_nums) = 0 OR p_customer_id IS NULL OR p_total_cents IS NULL THEN
    RETURN NULL;
  END IF;

  -- Match within the same method group at the whole receipt total. Unknown methods match neither group.
  WITH aud AS (
    -- this customer's prepay check creation audit rows only (the writer stores entity_type 'prepay_credit' and the customer id),
    -- read once and through the (entity_type, entity_id) index
    SELECT fal.id, fal.new_values -> 'credit_ids' AS ids
      FROM public.financial_audit_log fal
     WHERE fal.operation_type = 'prepay_credit_created' AND fal.entity_type = 'prepay_credit' AND fal.entity_id = p_customer_id
  ), cand AS (
    -- (a) an active payment, including any part kept as prepay
    SELECT 1 AS ord, 'payment'::text AS kind, a.id AS rid, a.payment_date AS pdate,
           COALESCE(a.total_payment_cents, a.total_allocated_cents)::bigint AS total,
           CASE WHEN v_is_check THEN ARRAY[public._normalize_check_ref_20261213(a.check_number), public._normalize_check_ref_20261213(a.reference_number)]
                ELSE ARRAY[lower(btrim(a.reference_number, v_whitespace))] END AS nums,
           CASE WHEN v_is_check THEN COALESCE(NULLIF(a.check_number, ''), NULLIF(a.reference_number, ''))
                ELSE a.reference_number END AS shown
      FROM public.allocation_sets a
     WHERE a.customer_id = p_customer_id AND a.entity_type = 'payment' AND (a.payment_method = 'check') = v_is_check AND a.is_active AND a.payment_date IS NOT NULL
       AND COALESCE(a.total_payment_cents, a.total_allocated_cents) = p_total_cents
       AND NOT EXISTS (SELECT 1 FROM public.money_reversals mr WHERE mr.kind = 'returned_check' AND mr.allocation_set_id = a.id)
    UNION ALL
    -- (b) a standalone prepay check batch: the whole batch is summed BEFORE any number filtering, and it counts as
    -- returned when any bucket was (the return covers the whole batch)
    SELECT 2, 'prepay_check', COALESCE(b.audit_id, b.first_credit), (b.created_at AT TIME ZONE 'America/Chicago')::date, b.total, b.nums, b.shown
      FROM (SELECT pc.created_at, pc.source_reference, pc.audit_id,
                   (array_agg(pc.id ORDER BY pc.id))[1] AS first_credit,
                   sum(pc.original_amount_cents)::bigint AS total,
                   bool_or(EXISTS (SELECT 1 FROM public.money_reversals mr WHERE mr.kind = 'returned_check' AND mr.prepay_credit_id = pc.id)) AS returned,
                   array_remove(array_agg(DISTINCT public._normalize_check_ref_20261213(pc.reference_number))
                                || array_agg(DISTINCT public._normalize_check_ref_20261213(pc.source_reference)), '') AS nums,
                   string_agg(DISTINCT COALESCE(NULLIF(pc.reference_number, ''), pc.source_reference), ', ') AS shown
              FROM (SELECT p.*, (SELECT a.id FROM aud a WHERE a.ids ? p.id::text ORDER BY a.id LIMIT 1) AS audit_id
                      FROM public.prepay_credits p
                     WHERE v_is_check AND p.customer_id = p_customer_id AND p.source_type = 'check' AND p.allocation_set_id IS NULL AND p.original_amount_cents > 0) pc
             GROUP BY pc.created_at, pc.source_reference, pc.audit_id) b
     WHERE b.total = p_total_cents AND NOT b.returned
    UNION ALL
    -- (c) a live row of the old payments table (none live; Payment History still lists it)
    SELECT 3, 'legacy', p.id, p.payment_date, CASE WHEN p.amount BETWEEN -10000000000000 AND 10000000000000 THEN (p.amount * 100)::bigint END,
           CASE WHEN v_is_check THEN ARRAY[public._normalize_check_ref_20261213(p.reference_number)]
                ELSE ARRAY[lower(btrim(p.reference_number, v_whitespace))] END, NULLIF(p.reference_number, '')
      FROM public.payments p
     WHERE p.customer_id = p_customer_id AND (p.payment_method = 'check') = v_is_check AND p.deleted_at IS NULL AND p.payment_date IS NOT NULL
       AND CASE WHEN p.amount BETWEEN -10000000000000 AND 10000000000000 THEN (p.amount * 100)::bigint END = p_total_cents
  ), hit AS (
    SELECT c.*, (SELECT x FROM unnest(c.nums) AS x WHERE x = ANY (v_nums) ORDER BY x LIMIT 1) AS matched
      FROM cand c WHERE c.nums && v_nums
  )
  SELECT count(*),
         jsonb_agg(jsonb_build_object('kind', h.kind, 'id', h.rid, 'payment_date', h.pdate, 'total_cents', h.total,
                                      'matched_number', h.matched, 'shown_number', h.shown,
                                      'shown_differs', v_is_check AND public._normalize_check_ref_20261213(h.shown) IS DISTINCT FROM h.matched)
                   ORDER BY h.pdate DESC NULLS LAST, h.ord, h.rid)
    INTO v_count, v_all
    FROM hit h;

  IF v_count = 0 THEN
    RETURN NULL;
  END IF;

  -- SHA-256 over canonical JSONB preserves array order and covers even matches beyond the five shown.
  -- A caller without a retry key can still record an ordinary payment, but cannot confirm a duplicate.
  v_token := public._replay_fingerprint_20261015(jsonb_build_array(
    p_actor, p_kind, p_idempotency_key, p_customer_id, p_total_cents, p_refs, p_request, v_all));
  IF NULLIF(btrim(p_idempotency_key), '') IS NOT NULL AND p_token IS NOT NULL AND p_token = v_token THEN
    RETURN jsonb_build_object(
      'matched_receipts', (SELECT jsonb_agg(jsonb_build_object('kind', e->'kind', 'id', e->'id', 'payment_date', e->'payment_date', 'total_cents', e->'total_cents'))
                             FROM jsonb_array_elements(v_all) AS e),
      'earlier_kind', v_all->0->>'kind',
      -- the number as typed in THIS request that matched (check number or reference, whichever it was)
      'request_number', CASE WHEN v_is_check THEN
        (SELECT r FROM unnest(p_refs) AS r WHERE public._normalize_check_ref_20261213(r) = v_all->0->>'matched_number' LIMIT 1)
        ELSE p_refs[2] END,
      'earlier_date', v_all->0->>'payment_date');
  END IF;

  v_detail := jsonb_build_object(
    'kind', v_all->0->>'kind',
    'payment_date', v_all->0->>'payment_date',
    'effective_payment_date', p_request->'payment_date',
    'match_count', v_count,
    'matches', (SELECT jsonb_agg(t.e - 'id' ORDER BY t.i) FROM (SELECT e, i FROM jsonb_array_elements(v_all) WITH ORDINALITY AS q(e, i) ORDER BY i LIMIT 5) t),
    'match_token', v_token);
  IF NOT v_is_check THEN
    RAISE EXCEPTION 'DUPLICATE_CHECK_RECEIPT: this customer already has a payment with the same reference number and amount. If this really is a second payment, reload the page and use Record Anyway.'
      USING ERRCODE = 'P0001', DETAIL = v_detail::text;
  END IF;
  RAISE EXCEPTION 'DUPLICATE_CHECK_RECEIPT: this customer already has a receipt with the same check number and amount. If this really is a second check, reload the page and use Record Anyway.'
    USING ERRCODE = 'P0001', DETAIL = v_detail::text;
END;
$function$;
-- Recreated after the DROP, so set the owner explicitly: an apply run as another admin role must still leave it postgres-owned.
ALTER FUNCTION public._check_duplicate_receipt_20261213(uuid, text[], bigint, text, uuid, text, text, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public._check_duplicate_receipt_20261213(uuid, text[], bigint, text, uuid, text, text, jsonb) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.allocate_payment(p_customer_id uuid, p_total_cents bigint, p_payment_method text, p_reference_number text DEFAULT NULL::text, p_check_number text DEFAULT NULL::text, p_payment_date date DEFAULT NULL::date, p_notes text DEFAULT NULL::text, p_allocations jsonb DEFAULT '[]'::jsonb, p_performed_by uuid DEFAULT NULL::uuid, p_idempotency_key text DEFAULT NULL::text, p_expected_open_invoices jsonb DEFAULT NULL::jsonb, p_confirm_duplicate_token text DEFAULT NULL::text)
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
  v_dup jsonb;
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

  -- One check, one receipt (#3559 item 1). One lock per customer, shared with Prepay Credits, so two saves of the same
  -- customer's payment cannot both pass the test below. The lookup is its own statement AFTER the lock, so it sees the
  -- first save's commit. A refusal rolls everything back, including the retry-key claim, so Record Anyway reuses the key.
  PERFORM pg_advisory_xact_lock(hashtextextended('crx.receipt_customer:' || p_customer_id::text, 0));
  -- Record Anyway sends the resolved date explicitly even when the first save omitted it.
  v_dup := public._check_duplicate_receipt_20261213(
    p_customer_id, ARRAY[p_check_number, p_reference_number], p_total_cents,
    p_confirm_duplicate_token, v_actor, 'allocate_payment', p_idempotency_key,
    jsonb_build_object('payment_method', p_payment_method, 'payment_date', p_payment_date,
                       'allocations', p_allocations, 'expected_open_invoices', p_expected_open_invoices,
                       'notes', p_notes, 'performed_by', p_performed_by));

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
    ) || CASE WHEN v_dup IS NULL THEN '{}'::jsonb
              ELSE jsonb_build_object('duplicate_check_override', true, 'matched_receipts', v_dup->'matched_receipts') END,
    p_total_cents,
    'Payment $' || (p_total_cents / 100.0)::numeric(12,2) || ' from ' ||
    COALESCE(v_customer_name, 'customer') || ' via ' || p_payment_method ||
    CASE WHEN v_prepay_cents > 0 THEN ' ($' || (v_prepay_cents / 100.0)::numeric(12,2) || ' to prepay)' ELSE '' END
  );

  -- Record Anyway (D2): logged in this same transaction, so a failed log rolls the save back and a replay never repeats it.
  IF v_dup IS NOT NULL THEN
    INSERT INTO activity_feed (
      event_type, description, performed_by,
      related_entity_type, related_entity_id, customer_id
    ) VALUES (
      'duplicate_check_recorded_anyway',
      CASE WHEN p_payment_method = 'check' THEN 'Check ' ELSE 'Payment ' END || (v_dup->>'request_number') || ' for $'
        || (p_total_cents / 100.0)::numeric(12,2) || ' recorded again on purpose; an earlier ' || (v_dup->>'earlier_kind')
        || ' dated ' || COALESCE(v_dup->>'earlier_date', 'an unknown date') || CASE WHEN p_payment_method = 'check'
          THEN ' has the same check number and amount' ELSE ' has the same reference number and amount' END,
      v_actor, 'allocation_set', v_set_id, p_customer_id
    );
  END IF;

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
REVOKE ALL ON FUNCTION public.allocate_payment(uuid, bigint, text, text, text, date, text, jsonb, uuid, text, jsonb, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.allocate_payment(uuid, bigint, text, text, text, date, text, jsonb, uuid, text, jsonb, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public._create_prepay_check_splits_replay_impl_20261015(p_customer_id uuid, p_reference_number text, p_splits jsonb, p_performed_by uuid, p_idempotency_key text DEFAULT NULL::text, p_expected_total_cents bigint DEFAULT NULL::bigint, p_confirm_duplicate_token text DEFAULT NULL::text)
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
  v_dup jsonb;
  v_first_credit uuid;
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

  -- The month-end guard first (the credits' own closed-month trigger would refuse it later): a closed month never offers Record Anyway.
  PERFORM check_period_open((now() AT TIME ZONE 'America/Chicago')::date);
  -- One check, one receipt (#3559 item 1): same per-customer lock as Record Payment, then the shared lookup as its own
  -- statement. The check number is the reference; the check total is the split total just validated.
  PERFORM pg_advisory_xact_lock(hashtextextended('crx.receipt_customer:' || p_customer_id::text, 0));
  v_dup := public._check_duplicate_receipt_20261213(
    p_customer_id, ARRAY[p_reference_number], v_expected_total_cents,
    p_confirm_duplicate_token, v_actor, 'create_prepay_check_splits', p_idempotency_key,
    jsonb_build_object('payment_method', 'check', 'payment_date', (now() AT TIME ZONE 'America/Chicago')::date,
                       'splits', p_splits, 'expected_total_cents', p_expected_total_cents, 'performed_by', p_performed_by));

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
    ) || CASE WHEN v_dup IS NULL THEN '{}'::jsonb
              ELSE jsonb_build_object('duplicate_check_override', true, 'matched_receipts', v_dup->'matched_receipts') END,
    v_total_cents,
    'Check #' || p_reference_number || ' split into ' ||
      jsonb_array_length(p_splits) || ' bucket(s) — $' ||
      (v_total_cents / 100.0)::numeric(12,2)
  );

  -- Record Anyway (D2): same transaction as the save. Related id = the smallest new credit id; the text names the bucket count.
  IF v_dup IS NOT NULL THEN
    SELECT c INTO v_first_credit FROM unnest(v_credit_ids) c ORDER BY c LIMIT 1;
    INSERT INTO activity_feed (
      event_type, description, performed_by,
      related_entity_type, related_entity_id, customer_id
    ) VALUES (
      'duplicate_check_recorded_anyway',
      'Check ' || COALESCE(v_dup->>'request_number', p_reference_number) || ' for $' || (v_total_cents / 100.0)::numeric(12,2) || ' in ' || jsonb_array_length(p_splits)
        || ' bucket(s) recorded again on purpose; an earlier ' || (v_dup->>'earlier_kind')
        || ' dated ' || COALESCE(v_dup->>'earlier_date', 'an unknown date') || ' has the same check number and amount',
      v_actor, 'prepay_credit', v_first_credit, p_customer_id
    );
  END IF;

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
REVOKE ALL ON FUNCTION public._create_prepay_check_splits_replay_impl_20261015(uuid, text, jsonb, uuid, text, bigint, text) FROM PUBLIC, anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';

DO $postflight$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(e.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public.allocate_payment(uuid,bigint,text,text,text,date,text,jsonb,uuid,text,jsonb,text)', 'c79038b8f8193fa302e2743aa2bf894e', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public.create_prepay_check_splits(uuid,text,jsonb,uuid,text,bigint,text)', '23867467579ea2f3eda73c4e0ba1adda', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public._create_prepay_check_splits_replay_impl_20261015(uuid,text,jsonb,uuid,text,bigint,text)', '8f3e31bbe2473c030fd778511ee153a4', true, '{postgres=X/postgres}'),
      ('public._normalize_check_ref_20261213(text)', 'cff81288ff23d158b29319054c43fe55', false, '{postgres=X/postgres}'),
      ('public._check_duplicate_receipt_20261213(uuid,text[],bigint,text,uuid,text,text,jsonb)', '39c081df29aa3eea03c93163a823e316', false, '{postgres=X/postgres}')
    ) AS e(sig, body_md5, secdef, acl)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
   WHERE p.oid IS NULL
      OR md5(replace(p.prosrc, chr(13), '')) <> e.body_md5
      OR pg_get_userbyid(p.proowner) <> 'postgres' OR p.prosecdef IS DISTINCT FROM e.secdef
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
      OR p.proacl::text IS DISTINCT FROM e.acl;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'CHECK_RECEIPT_POSTFLIGHT: body, owner, search_path or grants wrong for: %', v_bad;
  END IF;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
        AND proname IN ('allocate_payment', 'create_prepay_check_splits', '_create_prepay_check_splits_replay_impl_20261015',
                        '_normalize_check_ref_20261213', '_check_duplicate_receipt_20261213')) <> 5 THEN
    RAISE EXCEPTION 'CHECK_RECEIPT_POSTFLIGHT: wrong overload set';
  END IF;
END;
$postflight$;
