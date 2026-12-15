-- Written 2026-12-15. Apply status is tracked in docs/reference/migrations.d/.
-- Release v0.5.0 combined live-apply review, round 3 (rls-security-reviewer on 20270427170000 H2, H3, M1 and on
-- 20270429090000 M1):
--   H2: edit_prepay_credit could change a Prepayment Manager check's reference so it matched another active receipt
--       (same customer, number and check total) with no Record Anyway and no override audit. The edit now takes the
--       customer's receipt lock first and asks the duplicate lookup how many receipts match the new number before and
--       after the change; if another receipt already matched and the change adds this check, it refuses
--       PREPAY_EDIT_DUPLICATE_RECEIPT ("Another receipt already has this check number and amount"). Edits have no
--       Record Anyway. Any other edit (label, notes, an unchanged or unmatched reference, other credit types) is unchanged.
--   H3: the duplicate warning listed the matching receipts' dates, numbers and count to every caller, which can show a
--       sales rep which receipt a returned check excluded (returns are admin and Office only). Prevention is unchanged
--       for everyone; only admin and Office callers get the receipt-level details. Others get the same refusal and the
--       same Record Anyway token, marked "redacted", with no receipt and no count (round 2: a made-up single match could
--       name the wrong field and miscount); every caller is told which of their OWN entries matched ("entered": check
--       number or reference, as typed), which the screens read (src/lib/paymentDuplicate.ts). Their Record Anyway
--       activity entry (which reps can read) names no earlier receipt, while the admin-only audit entry lists every match.
--   M1: record_returned_check and void_payment locked invoices, the customer or the payment before the receipt-lock
--       trigger asked for the customer's receipt lock; payment saves take that lock first, so the two could deadlock.
--       Both now take the receipt lock before any row lock (as does edit_prepay_credit above), and so do the other two
--       writers the trigger covers that locked rows first: delete_prepay_credit and record_outside_refund. Round 2: a
--       payment save takes the month lock (check_period_open) before the receipt lock, so each of the five now takes
--       every month lock it needs first too; otherwise a writer holding the receipt lock queued behind a Month-End Close
--       that waits for the payment, which waits for the writer: a cycle only PostgreSQL's deadlock check breaks, after
--       a deadlock_timeout stall, by moving the writer ahead of the close.
-- Apply after 20270429090000 in one transaction.
-- Rollback: scripts/smoke/release-apply-review-fixes-3-reverse.sql.
SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE release_apply_review_fixes_3_tx ON COMMIT DROP AS SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
DECLARE
  v_bad text;
BEGIN
  IF to_regclass('pg_temp.release_apply_review_fixes_3_tx') IS NULL
     OR (SELECT transaction_id FROM pg_temp.release_apply_review_fixes_3_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_3_PREFLIGHT: run as one transaction';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE oid = to_regprocedure('public._check_duplicate_receipt_20261213(uuid,text[],bigint,text,uuid,text,text,jsonb)')
                AND md5(replace(prosrc, chr(13), '')) = '760de195ab69790ae515e4e090065dc8') THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_3_PREFLIGHT: already applied';
  END IF;
  SELECT string_agg(e.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public._check_duplicate_receipt_20261213(uuid,text[],bigint,text,uuid,text,text,jsonb)', '1815453a4633b2065cdf13e42f936004', false, '{postgres=X/postgres}'),
      ('public._edit_prepay_credit_replay_impl_20261015(uuid,bigint,text,text,text,uuid,text)', 'e44af7b9970c50dc985cf6ca4b706c71', true, '{postgres=X/postgres}'),
      ('public._void_payment_replay_impl_20261015(uuid,text,uuid,text)', 'd96f51f4ee6cd6f0136220a3e4a58a9d', true, '{postgres=X/postgres}'),
      ('public.record_returned_check(uuid,date,text,uuid,text,uuid)', '98937a2f94c0794c764d5b9ff2f1ce2b', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public._delete_prepay_credit_replay_impl_20261015(uuid,text,uuid,text)', '72bd71a562639b6f014c1d1c10d7d1c5', true, '{postgres=X/postgres}'),
      ('public.record_outside_refund(uuid,bigint,date,text,text,uuid,uuid,text,boolean)', '4960f337c4a30bfd3a66aea6e5e0d126', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}')
    ) AS e(sig, body_md5, secdef, acl)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
   WHERE p.oid IS NULL
      OR md5(replace(p.prosrc, chr(13), '')) <> e.body_md5
      OR pg_get_userbyid(p.proowner) <> 'postgres' OR p.prosecdef IS DISTINCT FROM e.secdef
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
      OR p.proacl::text IS DISTINCT FROM e.acl;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_3_PREFLIGHT: body, owner, search_path or grants wrong for: %', v_bad;
  END IF;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
       AND proname IN ('_check_duplicate_receipt_20261213', '_edit_prepay_credit_replay_impl_20261015',
                       '_void_payment_replay_impl_20261015', 'record_returned_check',
                       '_delete_prepay_credit_replay_impl_20261015', 'record_outside_refund')) <> 6 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_3_PREFLIGHT: wrong overload set';
  END IF;
  IF to_regprocedure('public._lock_receipt_customer_20261215()') IS NULL
     OR (SELECT count(*) FROM pg_trigger WHERE tgname = 'a_lock_receipt_customer' AND tgenabled = 'O'
          AND tgfoid = 'public._lock_receipt_customer_20261215()'::regprocedure) <> 3 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_3_PREFLIGHT: 20270429090000 receipt lock triggers missing';
  END IF;
END;
$preflight$;

-- H3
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
  v_billing boolean;
  v_hit_nums text[];
  v_entered jsonb;
BEGIN
  -- Every receipt names a known method, so the duplicate test below always has a match group (release v0.5.0 apply review H2).
  IF (p_request->>'payment_method') IS NULL
     OR (p_request->>'payment_method') NOT IN ('check', 'ach', 'cash', 'credit_card', 'wire', 'other') THEN
    RAISE EXCEPTION 'PAYMENT_METHOD_REQUIRED: choose how the payment was made (check, ACH, cash, credit card, wire or other).'
      USING ERRCODE = '22023';
  END IF;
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
                   ORDER BY h.pdate DESC NULLS LAST, h.ord, h.rid),
         (SELECT array_agg(DISTINCT x) FROM hit h2 CROSS JOIN LATERAL unnest(h2.nums) AS x WHERE x = ANY (v_nums))
    INTO v_count, v_all, v_hit_nums
    FROM hit h;

  IF v_count = 0 THEN
    RETURN NULL;
  END IF;

  -- SHA-256 over canonical JSONB preserves array order and covers even matches beyond the five shown.
  -- A caller without a retry key can still record an ordinary payment, but cannot confirm a duplicate.
  -- Keyed by a server-only secret, so only a warning from this database can carry a valid token (v0.5.0 apply review 2, H1).
  v_token := encode(extensions.hmac(convert_to(jsonb_build_array(
    p_actor, p_kind, p_idempotency_key, p_customer_id, p_total_cents, p_refs, p_request, v_all)::text, 'UTF8'),
    (SELECT k.key FROM crx_private.receipt_confirmation_key_20261215 k WHERE k.id), 'sha256'), 'hex');
  -- Which receipts matched (their dates, numbers and how many) can show which one a returned check excluded, and only
  -- admin and Office may read returns. Everyone else gets the same refusal and the same Record Anyway token with one
  -- generic match, and their override's activity entry names no earlier receipt; the admin-only audit entry still lists
  -- every match (v0.5.0 apply review 3, H3).
  v_billing := EXISTS (SELECT 1 FROM public.profiles pr WHERE pr.id = p_actor AND pr.is_active AND pr.role IN ('admin', 'office'));
  -- Which of the caller's OWN entries matched, as typed (the second ref is the reference, the first the check number),
  -- so the warning names the right field; it says nothing about another receipt (v0.5.0 apply review 3 r2).
  SELECT jsonb_agg(jsonb_build_object('field', CASE WHEN r.i = 2 THEN 'reference' ELSE 'check_number' END, 'number', r.v) ORDER BY r.i)
    INTO v_entered
    FROM unnest(p_refs) WITH ORDINALITY AS r(v, i)
   WHERE CASE WHEN v_is_check THEN public._normalize_check_ref_20261213(r.v) = ANY (v_hit_nums) ELSE r.i = 2 END;
  IF NULLIF(btrim(p_idempotency_key), '') IS NOT NULL AND p_token IS NOT NULL AND p_token = v_token THEN
    RETURN jsonb_build_object(
      'matched_receipts', (SELECT jsonb_agg(jsonb_build_object('kind', e->'kind', 'id', e->'id', 'payment_date', e->'payment_date', 'total_cents', e->'total_cents'))
                             FROM jsonb_array_elements(v_all) AS e),
      'earlier_kind', CASE WHEN v_billing THEN v_all->0->>'kind' ELSE 'receipt' END,
      -- the number as typed in THIS request that matched (check number or reference, whichever it was)
      'request_number', CASE WHEN v_is_check THEN
        (SELECT r FROM unnest(p_refs) AS r WHERE public._normalize_check_ref_20261213(r) = v_all->0->>'matched_number' LIMIT 1)
        ELSE p_refs[2] END,
      'earlier_date', CASE WHEN v_billing THEN v_all->0->>'payment_date' END);
  END IF;

  IF v_billing THEN
    v_detail := jsonb_build_object(
      'kind', v_all->0->>'kind',
      'payment_date', v_all->0->>'payment_date',
      'effective_payment_date', p_request->'payment_date',
      'match_count', v_count,
      'matches', (SELECT jsonb_agg(t.e - 'id' ORDER BY t.i) FROM (SELECT e, i FROM jsonb_array_elements(v_all) WITH ORDINALITY AS q(e, i) ORDER BY i LIMIT 5) t),
      'entered', v_entered,
      'match_token', v_token);
  ELSE
    -- Redacted: no receipt and no count (either can show which receipt a return excluded), only what the screen can
    -- say truthfully: which of the caller's own entries matched, and the Record Anyway token (apply review 3 r2).
    v_detail := jsonb_build_object(
      'kind', 'receipt',
      'payment_date', NULL,
      'effective_payment_date', p_request->'payment_date',
      'redacted', true,
      'match_count', NULL,
      'matches', '[]'::jsonb,
      'entered', v_entered,
      'match_token', v_token);
  END IF;
  IF NOT v_is_check THEN
    RAISE EXCEPTION 'DUPLICATE_CHECK_RECEIPT: this customer already has a payment with the same reference number and amount. If this really is a second payment, reload the page and use Record Anyway.'
      USING ERRCODE = 'P0001', DETAIL = v_detail::text;
  END IF;
  RAISE EXCEPTION 'DUPLICATE_CHECK_RECEIPT: this customer already has a receipt with the same check number and amount. If this really is a second check, reload the page and use Record Anyway.'
    USING ERRCODE = 'P0001', DETAIL = v_detail::text;
END;
$function$;
REVOKE ALL ON FUNCTION public._check_duplicate_receipt_20261213(uuid, text[], bigint, text, uuid, text, text, jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- H2 and M1
CREATE OR REPLACE FUNCTION public._edit_prepay_credit_replay_impl_20261015(p_credit_id uuid, p_new_balance_cents bigint DEFAULT NULL::bigint, p_reference_number text DEFAULT NULL::text, p_bucket_label text DEFAULT NULL::text, p_notes text DEFAULT NULL::text, p_performed_by uuid DEFAULT NULL::uuid, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_credit      record;
  v_old_balance bigint;
  v_delta       bigint;
  v_actor       uuid;
  v_actor_role  text;
  v_existing    jsonb;
  v_sum_applied bigint;
  v_check_cents bigint;
  v_matches_before integer;
  v_matches_after integer;
  v_dup_detail  text;
BEGIN
  IF p_idempotency_key IS NOT NULL THEN
    SELECT result INTO v_existing
      FROM idempotency_keys
      WHERE idempotency_key = p_idempotency_key AND operation = 'edit_prepay_credit';
    IF v_existing IS NOT NULL THEN
      RETURN jsonb_build_object('success', true, 'credit_id', p_credit_id, 'idempotent', true);
    END IF;
  END IF;

  v_actor := auth.uid();
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ACTOR_MISMATCH';
  END IF;

  -- Codex P1 fix (2026-05-16): IS DISTINCT FROM treats NULL (deactivated user
  -- or missing profile row) as "not admin" and raises. Prior `!= 'admin'`
  -- evaluated to NULL when subquery was empty and silently allowed mutation.
  SELECT role INTO v_actor_role
  FROM profiles
  WHERE id = v_actor AND is_active = true;

  IF v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Admin access required to edit prepay credits';
  END IF;

  -- The month lock(s) this writer will need, then the customer's receipt lock, before any row lock: a payment save's
  -- order (check_period_open, then the receipt lock), so a queued Month-End Close cannot deadlock them (apply review 3 r2).
  -- An edit rewrites the credit (its month, by the closed-month trigger).
  PERFORM _lock_accounting_months(ARRAY(SELECT (c.created_at AT TIME ZONE 'America/Chicago')::date FROM prepay_credits c WHERE c.id = p_credit_id), false);
  PERFORM pg_advisory_xact_lock(hashtextextended('crx.receipt_customer:' || c.customer_id::text, 0))
     FROM prepay_credits c WHERE c.id = p_credit_id;
  SELECT * INTO v_credit FROM prepay_credits WHERE id = p_credit_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Prepay credit not found: %', p_credit_id; END IF;

  -- M9: a credit with a refund or a returned check recorded on it keeps its amounts (the edit would rewrite its
  -- original amount and erase them). Reference, label and notes can still change; the screen always sends the
  -- balance, so an unchanged balance is treated as no balance change.
  -- A Prepayment Manager check's amounts are locked too (its creation entry records them; a mistyped check is deleted
  -- whole and entered again). So is an overpayment's: its payment records it (an edit would break the payment's totals
  -- and stop the customer's refunds and returns); the payment is voided instead.
  IF public._prepay_credit_reversed_20270225(p_credit_id)
     OR (v_credit.source_type = 'check' AND v_credit.allocation_set_id IS NULL)
     OR v_credit.source_type = 'overpayment' THEN
    IF p_new_balance_cents IS NOT NULL AND p_new_balance_cents IS DISTINCT FROM v_credit.balance_cents THEN
      IF public._prepay_credit_reversed_20270225(p_credit_id) THEN
        RAISE EXCEPTION 'PREPAY_CREDIT_HAS_REVERSALS: this credit has a refund or returned check recorded; its balance cannot be edited';
      END IF;
      IF v_credit.source_type = 'overpayment' THEN
        RAISE EXCEPTION 'PREPAY_OVERPAYMENT_LOCKED: an overpayment''s amount comes from its payment and cannot be edited; void the payment to undo it';
      END IF;
      RAISE EXCEPTION 'PREPAY_CHECK_AMOUNT_LOCKED: a prepayment check''s amount cannot be edited; delete the whole check and enter it again';
    END IF;
    p_new_balance_cents := NULL;
  END IF;

  v_old_balance := v_credit.balance_cents;

  SELECT COALESCE(SUM(applied_amount_cents), 0) INTO v_sum_applied
  FROM prepay_applications WHERE prepay_credit_id = p_credit_id;

  -- A new reference on a Prepayment Manager check must not make it match another active receipt (same customer, number
  -- and check total): an edit has no Record Anyway. The duplicate lookup counts the matches for the new number before
  -- and after the change, under the receipt lock taken above (v0.5.0 apply review 3, H2).
  IF p_reference_number IS NOT NULL AND v_credit.source_type = 'check' AND v_credit.allocation_set_id IS NULL
     AND v_credit.original_amount_cents > 0 THEN
    -- The check's total as the lookup sums it: every bucket of the same entry.
    SELECT COALESCE(sum(p.original_amount_cents), 0)::bigint INTO v_check_cents
      FROM prepay_credits p
     WHERE p.customer_id = v_credit.customer_id AND p.source_type = 'check' AND p.allocation_set_id IS NULL
       AND p.original_amount_cents > 0 AND p.created_at = v_credit.created_at
       AND p.source_reference IS NOT DISTINCT FROM v_credit.source_reference
       AND (SELECT a.id FROM financial_audit_log a
             WHERE a.operation_type = 'prepay_credit_created' AND a.entity_type = 'prepay_credit'
               AND a.entity_id = v_credit.customer_id AND a.new_values -> 'credit_ids' ? p.id::text ORDER BY a.id LIMIT 1)
           IS NOT DISTINCT FROM
           (SELECT a.id FROM financial_audit_log a
             WHERE a.operation_type = 'prepay_credit_created' AND a.entity_type = 'prepay_credit'
               AND a.entity_id = v_credit.customer_id AND a.new_values -> 'credit_ids' ? p_credit_id::text ORDER BY a.id LIMIT 1);
    BEGIN
      PERFORM public._check_duplicate_receipt_20261213(v_credit.customer_id, ARRAY[p_reference_number], v_check_cents,
        NULL, v_actor, 'edit_prepay_credit', NULL, '{"payment_method": "check"}'::jsonb);
      v_matches_before := 0;
    EXCEPTION WHEN SQLSTATE 'P0001' THEN
      IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
      GET STACKED DIAGNOSTICS v_dup_detail = PG_EXCEPTION_DETAIL;
      v_matches_before := (v_dup_detail::jsonb ->> 'match_count')::integer;
    END;
  END IF;

  UPDATE prepay_credits SET
    balance_cents    = COALESCE(p_new_balance_cents, balance_cents),
    original_amount_cents = CASE
      WHEN p_new_balance_cents IS NOT NULL THEN p_new_balance_cents + v_sum_applied
      ELSE original_amount_cents
    END,
    reference_number = COALESCE(p_reference_number, reference_number),
    bucket_label     = COALESCE(p_bucket_label, bucket_label),
    notes            = COALESCE(p_notes, notes),
    updated_at       = now()
  WHERE id = p_credit_id;

  -- Another receipt already matched the new number; the change added this check to them.
  IF v_matches_before > 0 THEN
    BEGIN
      PERFORM public._check_duplicate_receipt_20261213(v_credit.customer_id, ARRAY[p_reference_number], v_check_cents,
        NULL, v_actor, 'edit_prepay_credit', NULL, '{"payment_method": "check"}'::jsonb);
      v_matches_after := 0;
    EXCEPTION WHEN SQLSTATE 'P0001' THEN
      IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
      GET STACKED DIAGNOSTICS v_dup_detail = PG_EXCEPTION_DETAIL;
      v_matches_after := (v_dup_detail::jsonb ->> 'match_count')::integer;
    END;
    IF v_matches_after > v_matches_before THEN
      RAISE EXCEPTION 'PREPAY_EDIT_DUPLICATE_RECEIPT: Another receipt already has this check number and amount. Nothing was saved.';
    END IF;
  END IF;

  IF p_new_balance_cents IS NOT NULL AND p_new_balance_cents != v_old_balance THEN
    v_delta := p_new_balance_cents - v_old_balance;
    UPDATE customers
    SET prepay_balance_cents = GREATEST(prepay_balance_cents + v_delta, 0), updated_at = now() /* M9: the cached balance changed */
    WHERE id = v_credit.customer_id;
  END IF;

  INSERT INTO financial_audit_log (
    operation_type, entity_type, entity_id,
    actor_user_id, old_values, new_values,
    total_impact_cents, description
  ) VALUES (
    'prepay_edited', 'prepay', p_credit_id, v_actor,
    jsonb_build_object(
      'balance_cents', v_old_balance,
      'original_amount_cents', v_credit.original_amount_cents,
      'sum_applied_cents', v_sum_applied,
      'reference_number', v_credit.reference_number,
      'bucket_label', v_credit.bucket_label
    ),
    jsonb_build_object(
      'balance_cents', COALESCE(p_new_balance_cents, v_old_balance),
      'original_amount_cents', CASE
        WHEN p_new_balance_cents IS NOT NULL THEN p_new_balance_cents + v_sum_applied
        ELSE v_credit.original_amount_cents
      END,
      'reference_number', COALESCE(p_reference_number, v_credit.reference_number),
      'bucket_label', COALESCE(p_bucket_label, v_credit.bucket_label)
    ),
    COALESCE(p_new_balance_cents - v_old_balance, 0),
    'Edited prepay credit ' || COALESCE(v_credit.reference_number, v_credit.id::text)
  );

  IF p_idempotency_key IS NOT NULL THEN
    INSERT INTO idempotency_keys (idempotency_key, operation, result)
    VALUES (p_idempotency_key, 'edit_prepay_credit', jsonb_build_object('credit_id', p_credit_id));
  END IF;

  RETURN jsonb_build_object(
    'success', true, 'credit_id', p_credit_id,
    'old_balance_cents', v_old_balance,
    'new_balance_cents', COALESCE(p_new_balance_cents, v_old_balance)
  );
END;
$function$;
REVOKE ALL ON FUNCTION public._edit_prepay_credit_replay_impl_20261015(uuid, bigint, text, text, text, uuid, text) FROM PUBLIC, anon, authenticated, service_role;

-- M1
CREATE OR REPLACE FUNCTION public._void_payment_replay_impl_20261015(p_allocation_set_id uuid, p_reason text, p_performed_by uuid DEFAULT NULL::uuid, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_set              record;
  v_alloc            record;
  v_actor            uuid;
  v_reversed_cents   bigint := 0;
  v_invoice_count    int    := 0;
  v_prepay_reversed  bigint := 0;
  v_old_balance      bigint;
  v_credit           record;
  v_app              record;
  v_apps_reversed_cents bigint := 0;
  v_existing         jsonb;
BEGIN
  v_actor := auth.uid();
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ACTOR_MISMATCH';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = v_actor AND is_active = true AND role = 'admin') THEN
    RAISE EXCEPTION 'INSUFFICIENT_ROLE';
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    SELECT result INTO v_existing
      FROM idempotency_keys
      WHERE idempotency_key = p_idempotency_key AND operation = 'void_payment';
    IF v_existing IS NOT NULL THEN
      RETURN jsonb_build_object('success', true, 'allocation_set_id', p_allocation_set_id, 'idempotent', true);
    END IF;
  END IF;

  -- The month lock(s) this writer will need, then the customer's receipt lock, before any row lock: a payment save's
  -- order (check_period_open, then the receipt lock), so a queued Month-End Close cannot deadlock them (apply review 3 r2).
  -- A void checks the payment's month and zeroes its overpayment credits (each credit's month, by the closed-month trigger).
  PERFORM _lock_accounting_months(ARRAY(
    SELECT COALESCE(a.payment_date, (now() AT TIME ZONE 'America/Chicago')::date) FROM allocation_sets a WHERE a.id = p_allocation_set_id
    UNION ALL
    SELECT (pc.created_at AT TIME ZONE 'America/Chicago')::date FROM prepay_credits pc
     WHERE pc.allocation_set_id = p_allocation_set_id AND pc.source_type = 'overpayment'), false);
  PERFORM pg_advisory_xact_lock(hashtextextended('crx.receipt_customer:' || a.customer_id::text, 0))
     FROM allocation_sets a WHERE a.id = p_allocation_set_id;
  SELECT * INTO v_set FROM allocation_sets WHERE id = p_allocation_set_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Allocation set not found: %', p_allocation_set_id; END IF;
  IF NOT v_set.is_active THEN RAISE EXCEPTION 'Payment already voided'; END IF;

  -- M9: a check recorded as returned (bounced) is not voided as well, and a payment whose prepay was partly refunded
  -- cannot be voided (its credit would go below $0). The credits are locked first, as a refund locks them.
  -- Only a payment is voided here (an order or invoice allocation set is not money received).
  IF v_set.entity_type IS DISTINCT FROM 'payment' THEN
    RAISE EXCEPTION 'NOT_A_PAYMENT: this allocation set is not a payment; only a payment can be voided';
  END IF;
  PERFORM 1 FROM prepay_credits
   WHERE allocation_set_id = p_allocation_set_id AND source_type = 'overpayment' ORDER BY id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM money_reversals WHERE kind = 'returned_check' AND allocation_set_id = p_allocation_set_id) THEN
    RAISE EXCEPTION 'PAYMENT_RETURNED: this check is recorded as returned (bounced); it cannot also be voided';
  END IF;
  IF EXISTS (SELECT 1 FROM money_reversal_lines l JOIN prepay_credits pc ON pc.id = l.prepay_credit_id
              WHERE pc.allocation_set_id = p_allocation_set_id AND pc.source_type = 'overpayment') THEN
    RAISE EXCEPTION 'PAYMENT_PREPAY_REFUNDED: part of this payment''s prepay was refunded to the customer; it cannot be voided';
  END IF;

  PERFORM check_period_open(COALESCE(v_set.payment_date, (now() AT TIME ZONE 'America/Chicago')::date));

  -- M9: every invoice this void touches (its payment lines and its prepay's applications), locked in one id-ordered
  -- pass, the order record_returned_check takes them in.
  PERFORM 1 FROM invoices
   WHERE id IN (SELECT ila.invoice_id FROM invoice_line_allocations ila
                 WHERE ila.allocation_set_id = p_allocation_set_id AND ila.invoice_id IS NOT NULL
                UNION
                SELECT pa.invoice_id FROM prepay_applications pa JOIN prepay_credits pc ON pc.id = pa.prepay_credit_id
                 WHERE pc.allocation_set_id = p_allocation_set_id AND pc.source_type = 'overpayment')
   ORDER BY id FOR UPDATE;

  FOR v_alloc IN
    SELECT ila.invoice_id, SUM(ila.amount_cents) AS total_amount
    FROM invoice_line_allocations ila
    WHERE ila.allocation_set_id = p_allocation_set_id AND ila.invoice_id IS NOT NULL
    GROUP BY ila.invoice_id
  LOOP
    UPDATE invoices
    SET paid_amount_cents = GREATEST(paid_amount_cents - v_alloc.total_amount, 0),
        status = CASE
          WHEN status IN ('paid', 'posted') THEN
            -- CREDIT-APPLY: include credit_applied_cents in the settled recompute
            CASE WHEN (total_amount_cents - (GREATEST(paid_amount_cents - v_alloc.total_amount, 0) + prepay_applied_cents + write_off_cents + credit_applied_cents)) <= 0
                 THEN 'paid' ELSE 'posted' END
          ELSE status
        END,
        updated_at = now()
    WHERE id = v_alloc.invoice_id;
    v_reversed_cents := v_reversed_cents + v_alloc.total_amount;
    v_invoice_count  := v_invoice_count + 1;
  END LOOP;

  FOR v_credit IN
    SELECT id, balance_cents
    FROM prepay_credits
    WHERE source_type = 'overpayment'
      AND customer_id = v_set.customer_id
      AND allocation_set_id = p_allocation_set_id
    FOR UPDATE
  LOOP
    FOR v_app IN
      SELECT pa.invoice_id, pa.applied_amount_cents
      FROM prepay_applications pa
      WHERE pa.prepay_credit_id = v_credit.id
    LOOP
      PERFORM 1 FROM invoices WHERE id = v_app.invoice_id FOR UPDATE;
      UPDATE invoices
      SET prepay_applied_cents = GREATEST(prepay_applied_cents - v_app.applied_amount_cents, 0),
          status = CASE
            WHEN status IN ('paid', 'posted') THEN
              CASE WHEN (total_amount_cents - (paid_amount_cents + GREATEST(prepay_applied_cents - v_app.applied_amount_cents, 0) + write_off_cents + credit_applied_cents)) <= 0
                   THEN 'paid' ELSE 'posted' END
            ELSE status
          END,
          updated_at = now()
      WHERE id = v_app.invoice_id;
      v_apps_reversed_cents := v_apps_reversed_cents + v_app.applied_amount_cents;
    END LOOP;

    DELETE FROM prepay_applications WHERE prepay_credit_id = v_credit.id;

    UPDATE prepay_credits
    SET balance_cents = 0, original_amount_cents = 0, notes = COALESCE(notes, '') || ' [VOIDED: ' || p_reason || ']', updated_at = now()
    WHERE id = v_credit.id;
    v_prepay_reversed := v_prepay_reversed + v_credit.balance_cents;
  END LOOP;

  IF v_prepay_reversed > 0 THEN
    UPDATE customers SET prepay_balance_cents = GREATEST(prepay_balance_cents - v_prepay_reversed, 0), updated_at = now() /* M9: the cached balance changed */ WHERE id = v_set.customer_id;
  END IF;

  UPDATE allocation_sets SET is_active = false, notes = COALESCE(notes, '') || ' [VOIDED: ' || p_reason || ']', updated_at = now() WHERE id = p_allocation_set_id;

  INSERT INTO financial_audit_log (
    operation_type, entity_type, entity_id, actor_user_id, old_values, new_values, total_impact_cents, description
  ) VALUES (
    'payment_voided', 'allocation_set', p_allocation_set_id, v_actor,
    jsonb_build_object('total_payment_cents', v_set.total_payment_cents, 'total_allocated_cents', v_set.total_allocated_cents, 'payment_method', v_set.payment_method, 'check_number', v_set.check_number, 'customer_id', v_set.customer_id),
    jsonb_build_object('reason', p_reason, 'invoices_reversed', v_invoice_count, 'prepay_reversed_cents', v_prepay_reversed, 'prepay_applications_reversed_cents', v_apps_reversed_cents),
    -1 * v_reversed_cents,
    'Voided payment ' || COALESCE(v_set.check_number, v_set.reference_number, v_set.id::text) || ' — ' || p_reason
  );

  IF p_idempotency_key IS NOT NULL THEN
    INSERT INTO idempotency_keys (idempotency_key, operation, result)
    VALUES (p_idempotency_key, 'void_payment', to_jsonb(p_allocation_set_id));
  END IF;

  RETURN jsonb_build_object('success', true, 'allocation_set_id', p_allocation_set_id, 'reversed_cents', v_reversed_cents, 'invoices_affected', v_invoice_count, 'prepay_reversed_cents', v_prepay_reversed, 'prepay_applications_reversed_cents', v_apps_reversed_cents);
END;
$function$;
REVOKE ALL ON FUNCTION public._void_payment_replay_impl_20261015(uuid, text, uuid, text) FROM PUBLIC, anon, authenticated, service_role;

-- M1
CREATE OR REPLACE FUNCTION public.record_returned_check(p_allocation_set_id uuid, p_returned_date date, p_reason text, p_performed_by uuid DEFAULT NULL::uuid, p_idempotency_key text DEFAULT NULL::text, p_credit_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor        uuid := auth.uid();
  v_today        date := (now() AT TIME ZONE 'America/Chicago')::date;
  v_reason       text := NULLIF(regexp_replace(p_reason, '^\s+|\s+$', '', 'g'), '');
  v_fingerprint  text;
  v_replay       jsonb;
  v_set          record;
  v_customer     uuid;
  v_amount       bigint;
  v_reference    text;
  v_credit_ids   uuid[];
  v_bucket_ids   uuid[];
  v_refunded     bigint;
  v_before       bigint;
  v_reversal_id  uuid;
  v_invoice_ids  uuid[];
  v_inv          record;
  v_balance      bigint;
  v_left         bigint;
  v_invoice_cents bigint := 0;
  v_app_cents    bigint := 0;
  v_removed      bigint := 0;
  v_reopened     integer := 0;
  v_credit_id    uuid;
  v_result       jsonb;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ACTOR_MISMATCH';
  END IF;
  PERFORM 1 FROM public.profiles WHERE id = v_actor AND is_active = true AND role = 'admin' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'INSUFFICIENT_ROLE: only an active admin can record a returned check'; END IF;
  IF p_idempotency_key IS NULL OR p_idempotency_key !~ '\S' THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED: record_returned_check requires p_idempotency_key';
  END IF;

  v_fingerprint := encode(extensions.digest(convert_to(jsonb_build_object(
    'actor_id', v_actor, 'allocation_set_id', p_allocation_set_id, 'credit_id', p_credit_id,
    'returned_date', p_returned_date, 'reason', v_reason)::text, 'UTF8'), 'sha256'), 'hex');
  v_replay := public.check_idempotency_intent(p_idempotency_key, 'record_returned_check', v_actor, v_fingerprint);
  IF v_replay IS NOT NULL THEN
    IF jsonb_typeof(v_replay -> 'result') IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'IDEMPOTENCY_RESULT_INVALID'; END IF;
    RETURN v_replay -> 'result';
  END IF;

  IF num_nonnulls(p_allocation_set_id, p_credit_id) <> 1 THEN
    RAISE EXCEPTION 'RETURNED_CHECK_SOURCE: give the payment or the prepayment check, exactly one';
  END IF;
  -- p_returned_date is the day the bank returned the check (it may fall in a closed month); the entry itself is dated
  -- today, which is always in an open month (decision 18).
  IF p_returned_date IS NULL THEN RAISE EXCEPTION 'RETURNED_DATE_REQUIRED: enter the date the bank returned the check'; END IF;
  IF NOT isfinite(p_returned_date) THEN RAISE EXCEPTION 'BAD_VALUE: the returned date must be a real date'; END IF;
  IF p_returned_date > v_today THEN
    RAISE EXCEPTION 'RETURNED_DATE_IN_FUTURE: returned date % is after today (%) in Central time', p_returned_date, v_today;
  END IF;
  IF v_reason IS NULL THEN RAISE EXCEPTION 'REASON_REQUIRED: enter why the check came back'; END IF;
  IF length(v_reason) > 2000 THEN RAISE EXCEPTION 'BAD_VALUE: reason at most 2000 characters'; END IF;

  -- 0. The month lock(s) this writer will need, then the customer's receipt lock, before any row lock: a payment save's
  -- order (check_period_open, then the receipt lock), so a queued Month-End Close cannot deadlock them (apply review 3 r2).
  --    The entry is dated today.
  PERFORM public._lock_accounting_months(ARRAY[v_today], false);
  PERFORM pg_advisory_xact_lock(hashtextextended('crx.receipt_customer:' || c.customer_id::text, 0))
     FROM (SELECT a.customer_id FROM public.allocation_sets a WHERE a.id = p_allocation_set_id
           UNION
           SELECT p.customer_id FROM public.prepay_credits p WHERE p.id = p_credit_id) c;
  -- 1. Lock order (void_payment's): the payment, its credits, the month, the invoices (one sorted pass), the customer.
  --    The payment and the credits are locked but never written.
  IF p_allocation_set_id IS NOT NULL THEN
    SELECT * INTO v_set FROM public.allocation_sets WHERE id = p_allocation_set_id FOR UPDATE;
    IF NOT FOUND OR v_set.entity_type IS DISTINCT FROM 'payment' THEN
      RAISE EXCEPTION 'PAYMENT_NOT_FOUND: %', p_allocation_set_id;
    END IF;
    IF NOT v_set.is_active THEN RAISE EXCEPTION 'PAYMENT_VOIDED: this payment was voided; nothing to return'; END IF;
    IF v_set.payment_method IS DISTINCT FROM 'check' THEN
      RAISE EXCEPTION 'NOT_A_CHECK_PAYMENT: only a payment made by check can be returned (this one is %)',
        COALESCE(v_set.payment_method, 'not recorded');
    END IF;
    -- An undated payment was never counted as a receipt by Month-End, so it cannot be netted out of one.
    IF v_set.payment_date IS NULL OR NOT isfinite(v_set.payment_date) THEN
      RAISE EXCEPTION 'PAYMENT_UNDATED: this payment has no payment date; record this bounce by hand';
    END IF;
    IF p_returned_date < v_set.payment_date THEN
      RAISE EXCEPTION 'RETURNED_BEFORE_RECEIVED: the check was received on %; the bank cannot have returned it before that', v_set.payment_date;
    END IF;
    v_customer := v_set.customer_id;
    v_amount := COALESCE(v_set.total_payment_cents, 0);
    v_reference := COALESCE(NULLIF(v_set.check_number, ''), NULLIF(v_set.reference_number, ''));
    SELECT COALESCE(array_agg(id ORDER BY id), ARRAY[]::uuid[]) INTO v_credit_ids FROM public.prepay_credits
     WHERE allocation_set_id = p_allocation_set_id AND source_type = 'overpayment';
  ELSE
    -- A Prepayment Manager check is every bucket its one entry wrote: the entry's audit row lists them (a check
    -- number or entry time alone can repeat). The gate refuses a missing, foreign or changed bucket.
    IF (SELECT count(*) FROM public.financial_audit_log fal
         WHERE fal.operation_type = 'prepay_credit_created' AND jsonb_typeof(fal.new_values -> 'credit_ids') = 'array' AND fal.new_values -> 'credit_ids' @> jsonb_build_array(p_credit_id::text)) <> 1 THEN
      RAISE EXCEPTION 'RECORD_NEEDS_HAND_CHECK: CHECK_BUCKETS (this prepayment check''s entry cannot be identified; record it by hand)';
    END IF;
    SELECT array_agg(b.id::uuid ORDER BY b.id::uuid) INTO v_bucket_ids
      FROM public.financial_audit_log fal
      CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(fal.new_values -> 'credit_ids') = 'array' THEN fal.new_values -> 'credit_ids' END) AS b(id)
     WHERE fal.operation_type = 'prepay_credit_created' AND jsonb_typeof(fal.new_values -> 'credit_ids') = 'array' AND fal.new_values -> 'credit_ids' @> jsonb_build_array(p_credit_id::text);
    v_credit_ids := v_bucket_ids;
    SELECT customer_id, COALESCE(NULLIF(source_reference, ''), NULLIF(reference_number, ''))
      INTO v_customer, v_reference FROM public.prepay_credits WHERE id = p_credit_id;
  END IF;
  PERFORM 1 FROM public.prepay_credits WHERE id = ANY (v_credit_ids) ORDER BY id FOR UPDATE;
  IF p_credit_id IS NOT NULL THEN
    -- The check's face value: what Month-End counted for it (its buckets' amounts; never edited, see the gate).
    SELECT COALESCE(sum(original_amount_cents), 0) INTO v_amount FROM public.prepay_credits WHERE id = ANY (v_credit_ids);
  END IF;
  IF EXISTS (SELECT 1 FROM public.money_reversals r
              WHERE r.kind = 'returned_check'
                AND (r.allocation_set_id = p_allocation_set_id OR r.prepay_credit_id = ANY (v_credit_ids)))
     OR EXISTS (SELECT 1 FROM public.money_reversal_lines l JOIN public.money_reversals r ON r.id = l.reversal_id
                 WHERE r.kind = 'returned_check' AND l.prepay_credit_id = ANY (v_credit_ids)) THEN
    RAISE EXCEPTION 'CHECK_ALREADY_RETURNED: this check is already recorded as returned';
  END IF;
  SELECT COALESCE(sum(l.amount_cents), 0) INTO v_refunded
    FROM public.money_reversal_lines l JOIN public.money_reversals r ON r.id = l.reversal_id
   WHERE l.prepay_credit_id = ANY (v_credit_ids) AND l.line_kind = 'prepay_credit' AND r.kind = 'outside_refund';
  IF v_refunded > 0 THEN
    RAISE EXCEPTION 'CHECK_PREPAY_REFUNDED: $% of this check''s prepay was already refunded to the customer; record this bounce by hand',
      round(v_refunded / 100.0, 2);
  END IF;
  SELECT COALESCE(sum(balance_cents), 0) INTO v_before FROM public.prepay_credits WHERE id = ANY (v_credit_ids);

  -- 2. The month check: the entry is dated today (open); its lock is already held (step 0).
  PERFORM public.check_period_open(v_today);

  -- 3. Every invoice the check paid, directly or through its prepay, locked once in id order; then the customer.
  SELECT COALESCE(array_agg(x ORDER BY x), ARRAY[]::uuid[]) INTO v_invoice_ids FROM (
    SELECT ila.invoice_id AS x FROM public.invoice_line_allocations ila
     WHERE p_allocation_set_id IS NOT NULL AND ila.allocation_set_id = p_allocation_set_id AND ila.invoice_id IS NOT NULL
    UNION
    SELECT pa.invoice_id FROM public.prepay_applications pa WHERE pa.prepay_credit_id = ANY (v_credit_ids)) s;
  PERFORM 1 FROM public.invoices WHERE id = ANY (v_invoice_ids) ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.customers WHERE id = v_customer FOR UPDATE;
  -- A return changes only invoices that are posted, paid or overdue and not deleted.
  SELECT i.invoice_number, i.status, i.deleted_at IS NOT NULL AS deleted INTO v_inv FROM public.invoices i
   WHERE i.id = ANY (v_invoice_ids) AND (i.status NOT IN ('posted', 'paid', 'overdue') OR i.deleted_at IS NOT NULL)
   ORDER BY i.id LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'RETURN_INVOICE_NOT_OPEN: invoice % is % (a returned check cannot change a draft, void, cancelled or deleted invoice); record this bounce by hand',
      v_inv.invoice_number, CASE WHEN v_inv.deleted THEN 'deleted' ELSE v_inv.status END;
  END IF;

  -- The integrity gate, on exactly the payment, credits, buckets, invoices and stored balance this return touches.
  PERFORM public._m9_check_records_20270225(v_customer, p_allocation_set_id, v_credit_ids, v_bucket_ids, v_invoice_ids, v_before);
  IF COALESCE(v_amount, 0) <= 0 THEN RAISE EXCEPTION 'NOTHING_TO_RETURN: this check has no amount'; END IF;

  INSERT INTO public.money_reversals (kind, customer_id, entry_date, occurred_on, amount_cents, reference, reason,
                                     allocation_set_id, prepay_credit_id, performed_by)
  VALUES ('returned_check', v_customer, v_today, p_returned_date, v_amount, v_reference, v_reason,
          p_allocation_set_id, p_credit_id, v_actor)
  RETURNING id INTO v_reversal_id;

  -- Each invoice gives back what the check paid on it, directly and through its prepay (the application rows stay;
  -- a reversal line counts each one back on its credit). A paid invoice that now owes money reopens as overdue when
  -- its due date has passed, else posted (reverse_write_off's rule).
  FOR v_inv IN
    WITH cash AS (
      SELECT invoice_id, sum(amount_cents)::bigint AS cents FROM public.invoice_line_allocations
       WHERE p_allocation_set_id IS NOT NULL AND allocation_set_id = p_allocation_set_id AND invoice_id IS NOT NULL
       GROUP BY invoice_id
    ), prepay AS (
      SELECT invoice_id, sum(applied_amount_cents)::bigint AS cents FROM public.prepay_applications
       WHERE prepay_credit_id = ANY (v_credit_ids) GROUP BY invoice_id
    )
    SELECT i.id, i.status, i.due_date, COALESCE(c.cents, 0) AS cash, COALESCE(p.cents, 0) AS prepay
      FROM public.invoices i LEFT JOIN cash c ON c.invoice_id = i.id LEFT JOIN prepay p ON p.invoice_id = i.id
     WHERE i.id = ANY (v_invoice_ids) ORDER BY i.id
  LOOP
    UPDATE public.invoices
       SET paid_amount_cents = paid_amount_cents - v_inv.cash,
           prepay_applied_cents = prepay_applied_cents - v_inv.prepay,
           updated_at = now()
     WHERE id = v_inv.id
    RETURNING balance_cents INTO v_balance;
    IF v_inv.status = 'paid' AND v_balance > 0 THEN
      UPDATE public.invoices
         SET status = CASE WHEN v_inv.due_date IS NOT NULL AND v_inv.due_date < v_today THEN 'overdue' ELSE 'posted' END,
             updated_at = now()
       WHERE id = v_inv.id;
      v_reopened := v_reopened + 1;
    END IF;
    IF v_inv.cash > 0 THEN
      INSERT INTO public.money_reversal_lines (reversal_id, line_kind, invoice_id, amount_cents)
      VALUES (v_reversal_id, 'invoice_payment', v_inv.id, v_inv.cash);
      v_invoice_cents := v_invoice_cents + v_inv.cash;
    END IF;
    v_app_cents := v_app_cents + v_inv.prepay;
  END LOOP;
  -- Every application of the check's prepay, in one statement (the line trigger recomputes each credit once).
  INSERT INTO public.money_reversal_lines (reversal_id, line_kind, prepay_credit_id, invoice_id, prepay_application_id, amount_cents)
  SELECT v_reversal_id, 'prepay_application', pa.prepay_credit_id, pa.invoice_id, pa.id, pa.applied_amount_cents
    FROM public.prepay_applications pa WHERE pa.prepay_credit_id = ANY (v_credit_ids) ORDER BY pa.invoice_id, pa.id;

  -- 4. Whatever is left on the credits comes off (each ends at $0).
  FOREACH v_credit_id IN ARRAY v_credit_ids LOOP
    SELECT balance_cents INTO v_left FROM public.prepay_credits WHERE id = v_credit_id;
    IF v_left > 0 THEN
      INSERT INTO public.money_reversal_lines (reversal_id, line_kind, prepay_credit_id, amount_cents)
      VALUES (v_reversal_id, 'prepay_credit', v_credit_id, v_left);
      v_removed := v_removed + v_left;
    END IF;
  END LOOP;

  -- 5. The customer's stored prepay drops by what was unapplied before (the applied part came off when applied).
  IF v_before > 0 THEN
    UPDATE public.customers SET prepay_balance_cents = prepay_balance_cents - v_before, updated_at = now() WHERE id = v_customer;
  END IF;

  INSERT INTO public.financial_audit_log (
    operation_type, entity_type, entity_id, actor_user_id, actor_role, new_values, total_impact_cents, description)
  VALUES (
    'payment_returned', CASE WHEN p_allocation_set_id IS NOT NULL THEN 'allocation_set' ELSE 'prepay_credit' END,
    COALESCE(p_allocation_set_id, p_credit_id), v_actor, 'admin',
    jsonb_build_object('reversal_id', v_reversal_id, 'bank_returned_date', p_returned_date, 'entry_date', v_today,
                       'reason', v_reason, 'credit_ids', to_jsonb(v_credit_ids), 'invoice_ids', to_jsonb(v_invoice_ids),
                       'invoices_reopened', v_reopened, 'invoice_payment_cents', v_invoice_cents,
                       'prepay_applications_reversed_cents', v_app_cents, 'prepay_removed_cents', v_removed,
                       'prepay_balance_debited_cents', v_before),
    -v_amount,
    'Returned check ' || COALESCE(v_reference, '') || ' $' || round(v_amount / 100.0, 2) || ' - ' || v_reason);
  INSERT INTO public.activity_feed (event_type, description, performed_by, related_entity_type, related_entity_id, customer_id)
  VALUES ('payment_returned', 'Returned check ' || COALESCE(v_reference, '') || ' $' || round(v_amount / 100.0, 2),
          v_actor, 'money_reversal', v_reversal_id, v_customer);

  v_result := jsonb_build_object(
    'reversal_id', v_reversal_id, 'kind', 'returned_check', 'customer_id', v_customer,
    'allocation_set_id', p_allocation_set_id, 'prepay_credit_id', p_credit_id, 'credit_ids', to_jsonb(v_credit_ids),
    'bank_returned_date', p_returned_date, 'entry_date', v_today,
    'amount_cents', v_amount, 'invoices_reopened', v_reopened, 'invoice_payment_cents', v_invoice_cents,
    'prepay_applications_reversed_cents', v_app_cents, 'prepay_removed_cents', v_removed,
    'prepay_balance_debited_cents', v_before,
    'prepay_balance_cents', (SELECT prepay_balance_cents FROM public.customers WHERE id = v_customer));
  PERFORM public.save_idempotency(p_idempotency_key, 'record_returned_check', v_result);
  PERFORM public._bind_replay_receipt_20261015(p_idempotency_key, 'record_returned_check', v_fingerprint);
  RETURN v_result;
END;
$function$;
REVOKE ALL ON FUNCTION public.record_returned_check(uuid, date, text, uuid, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_returned_check(uuid, date, text, uuid, text, uuid) TO authenticated, service_role;

-- M1
CREATE OR REPLACE FUNCTION public._delete_prepay_credit_replay_impl_20261015(p_credit_id uuid, p_reason text, p_performed_by uuid DEFAULT NULL::uuid, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_credit      record;
  v_old_balance bigint;
  v_actor       uuid;
  v_actor_role  text;
  v_existing    jsonb;
  v_sum_applied bigint;
BEGIN
  IF p_idempotency_key IS NOT NULL THEN
    SELECT result INTO v_existing
      FROM idempotency_keys
      WHERE idempotency_key = p_idempotency_key AND operation = 'delete_prepay_credit';
    IF v_existing IS NOT NULL THEN
      -- M9: a whole-check delete saved its full receipt; a retry answers with it.
      IF v_existing ? 'credit_ids' THEN RETURN v_existing || jsonb_build_object('idempotent', true); END IF;
      RETURN jsonb_build_object('success', true, 'credit_id', p_credit_id, 'idempotent', true);
    END IF;
  END IF;

  v_actor := auth.uid();
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ACTOR_MISMATCH';
  END IF;

  -- Codex P1 fix (2026-05-16): null-safe admin check via IS DISTINCT FROM.
  SELECT role INTO v_actor_role
  FROM profiles
  WHERE id = v_actor AND is_active = true;

  IF v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Admin access required to delete prepay credits';
  END IF;

  -- The month lock(s) this writer will need, then the customer's receipt lock, before any row lock: a payment save's
  -- order (check_period_open, then the receipt lock), so a queued Month-End Close cannot deadlock them (apply review 3 r2).
  -- A delete checks and rewrites the credit (its month); a whole check's buckets share its entry time.
  PERFORM _lock_accounting_months(ARRAY(SELECT (c.created_at AT TIME ZONE 'America/Chicago')::date FROM prepay_credits c WHERE c.id = p_credit_id), false);
  PERFORM pg_advisory_xact_lock(hashtextextended('crx.receipt_customer:' || c.customer_id::text, 0))
     FROM prepay_credits c WHERE c.id = p_credit_id;
  -- M9: the customer's credits first, in id order (a refund's order), so a whole-check delete cannot deadlock with it.
  PERFORM 1 FROM prepay_credits
   WHERE customer_id = (SELECT pc.customer_id FROM prepay_credits pc WHERE pc.id = p_credit_id) ORDER BY id FOR UPDATE;
  SELECT * INTO v_credit FROM prepay_credits WHERE id = p_credit_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Prepay credit not found: %', p_credit_id; END IF;

  -- M9: a credit with a refund or a returned check recorded on it cannot be deleted (the delete would rewrite its
  -- original amount and erase them).
  IF public._prepay_credit_reversed_20270225(p_credit_id) THEN
    RAISE EXCEPTION 'PREPAY_CREDIT_HAS_REVERSALS: this credit has a refund or returned check recorded; it cannot be deleted';
  END IF;
  -- M9: an overpayment comes from its payment (a delete would break the payment's totals and stop the customer's
  -- refunds and returns); the payment is voided instead, which removes its credit.
  IF v_credit.source_type = 'overpayment' THEN
    RAISE EXCEPTION 'PREPAY_OVERPAYMENT_LOCKED: an overpayment comes from its payment and cannot be deleted; void the payment to undo it';
  END IF;
  -- M9: a Prepayment Manager check is deleted whole: every bucket its creation entry lists, together, in one audit
  -- row, refused when any bucket was applied or has a refund / returned-check line. Its amounts go to $0 (the entry
  -- stays; the gate skips an entry deleted whole).
  IF v_credit.source_type = 'check' AND v_credit.allocation_set_id IS NULL THEN
    DECLARE
      v_ids    uuid[];
      v_total  bigint;
      v_before jsonb;
      v_result jsonb;
    BEGIN
      IF (SELECT count(*) FROM financial_audit_log fal
           WHERE fal.operation_type = 'prepay_credit_created' AND jsonb_typeof(fal.new_values -> 'credit_ids') = 'array'
             AND fal.new_values -> 'credit_ids' @> jsonb_build_array(p_credit_id::text)) <> 1 THEN
        RAISE EXCEPTION 'RECORD_NEEDS_HAND_CHECK: CHECK_BUCKETS (this prepayment check''s entry cannot be identified; delete it by hand)';
      END IF;
      SELECT array_agg(DISTINCT b.id::uuid) INTO v_ids
        FROM financial_audit_log fal
        CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(fal.new_values -> 'credit_ids') = 'array'
                                                          THEN fal.new_values -> 'credit_ids' END) AS b(id)
       WHERE fal.operation_type = 'prepay_credit_created' AND jsonb_typeof(fal.new_values -> 'credit_ids') = 'array'
         AND fal.new_values -> 'credit_ids' @> jsonb_build_array(p_credit_id::text);
      PERFORM 1 FROM prepay_credits WHERE id = ANY (v_ids) ORDER BY id FOR UPDATE;
      IF (SELECT count(*) FROM prepay_credits WHERE id = ANY (v_ids) AND customer_id = v_credit.customer_id
             AND source_type = 'check' AND allocation_set_id IS NULL) <> cardinality(v_ids) THEN
        RAISE EXCEPTION 'RECORD_NEEDS_HAND_CHECK: CHECK_BUCKETS (this prepayment check''s buckets do not agree; delete it by hand)';
      END IF;
      IF EXISTS (SELECT 1 FROM prepay_applications WHERE prepay_credit_id = ANY (v_ids)) THEN
        RAISE EXCEPTION 'PREPAY_CHECK_APPLIED: part of this check was applied to an invoice; it cannot be deleted';
      END IF;
      IF EXISTS (SELECT 1 FROM unnest(v_ids) c(id) WHERE public._prepay_credit_reversed_20270225(c.id)) THEN
        RAISE EXCEPTION 'PREPAY_CREDIT_HAS_REVERSALS: this check has a refund or returned check recorded; it cannot be deleted';
      END IF;
      IF EXISTS (SELECT 1 FROM prepay_credits WHERE id = ANY (v_ids) AND balance_cents IS DISTINCT FROM original_amount_cents) THEN
        RAISE EXCEPTION 'RECORD_NEEDS_HAND_CHECK: CREDIT_DRIFT (a bucket of this check does not match its amount; delete it by hand)';
      END IF;
      SELECT COALESCE(sum(balance_cents), 0) INTO v_total FROM prepay_credits WHERE id = ANY (v_ids);
      IF v_total = 0 THEN RAISE EXCEPTION 'Prepay credit already has zero balance'; END IF;
      -- The month the check was received in must be open (its Month-End receipt would move), under the month lock
      -- taken first; then the customer.
      PERFORM check_period_open((v_credit.created_at AT TIME ZONE 'America/Chicago')::date);
      PERFORM 1 FROM customers WHERE id = v_credit.customer_id FOR UPDATE;
      -- The entry must be one whole receipt of this customer, by the refund / return gate's own rules.
      PERFORM public._m9_check_records_20270225(v_credit.customer_id, NULL, v_ids, v_ids, ARRAY[]::uuid[], 0);
      -- The before-image, read before anything is zeroed.
      SELECT jsonb_agg(jsonb_build_object('id', id, 'original_amount_cents', original_amount_cents,
                                          'balance_cents', balance_cents, 'bucket_label', bucket_label) ORDER BY id)
        INTO v_before FROM prepay_credits WHERE id = ANY (v_ids);
      IF (SELECT COALESCE(prepay_balance_cents, 0) FROM customers WHERE id = v_credit.customer_id) < v_total THEN
        RAISE EXCEPTION 'RECORD_NEEDS_HAND_CHECK: STORED_BALANCE_LOW (the customer''s stored prepay is below this check; delete it by hand)';
      END IF;
      UPDATE prepay_credits
         SET balance_cents = 0, original_amount_cents = 0,
             notes = COALESCE(notes, '') || ' [DELETED: ' || p_reason || ']', updated_at = now()
       WHERE id = ANY (v_ids);
      UPDATE customers SET prepay_balance_cents = prepay_balance_cents - v_total, updated_at = now()
       WHERE id = v_credit.customer_id;
      INSERT INTO financial_audit_log (
        operation_type, entity_type, entity_id, actor_user_id, old_values, new_values, total_impact_cents, description
      ) VALUES (
        'prepay_deleted', 'prepay', p_credit_id, v_actor,
        jsonb_build_object('total_cents', v_total, 'reference_number', v_credit.source_reference, 'buckets', v_before),
        jsonb_build_object('whole_check', true, 'credit_ids', to_jsonb(v_ids), 'balance_cents', 0, 'original_amount_cents', 0,
                           'reason', p_reason),
        -1 * v_total,
        'Deleted prepayment check ' || COALESCE(v_credit.source_reference, v_credit.id::text) || ' (' || cardinality(v_ids)
          || ' bucket(s)) — ' || p_reason
      );
      v_result := jsonb_build_object('success', true, 'credit_id', p_credit_id, 'credit_ids', to_jsonb(v_ids),
                                     'deleted_balance_cents', v_total);
      IF p_idempotency_key IS NOT NULL THEN
        -- The whole receipt is kept, so a retry with the same key answers exactly as this call did.
        INSERT INTO idempotency_keys (idempotency_key, operation, result)
        VALUES (p_idempotency_key, 'delete_prepay_credit', v_result);
      END IF;
      RETURN v_result;
    END;
  END IF;

  v_old_balance := v_credit.balance_cents;
  IF v_old_balance = 0 THEN RAISE EXCEPTION 'Prepay credit already has zero balance'; END IF;

  SELECT COALESCE(SUM(applied_amount_cents), 0) INTO v_sum_applied
  FROM prepay_applications WHERE prepay_credit_id = p_credit_id;

  UPDATE prepay_credits
  SET balance_cents         = 0,
      original_amount_cents = v_sum_applied,
      notes                 = COALESCE(notes, '') || ' [DELETED: ' || p_reason || ']',
      updated_at            = now()
  WHERE id = p_credit_id;

  UPDATE customers
  SET prepay_balance_cents = GREATEST(prepay_balance_cents - v_old_balance, 0), updated_at = now() /* M9: the cached balance changed */
  WHERE id = v_credit.customer_id;

  INSERT INTO financial_audit_log (
    operation_type, entity_type, entity_id,
    actor_user_id, old_values, new_values,
    total_impact_cents, description
  ) VALUES (
    'prepay_deleted', 'prepay', p_credit_id, v_actor,
    jsonb_build_object(
      'balance_cents', v_old_balance,
      'original_amount_cents', v_credit.original_amount_cents,
      'sum_applied_cents', v_sum_applied,
      'reference_number', v_credit.reference_number,
      'bucket_label', v_credit.bucket_label
    ),
    jsonb_build_object('balance_cents', 0, 'original_amount_cents', v_sum_applied, 'reason', p_reason),
    -1 * v_old_balance,
    'Deleted prepay credit ' || COALESCE(v_credit.reference_number, v_credit.id::text) || ' — ' || p_reason
  );

  IF p_idempotency_key IS NOT NULL THEN
    INSERT INTO idempotency_keys (idempotency_key, operation, result)
    VALUES (p_idempotency_key, 'delete_prepay_credit', jsonb_build_object('credit_id', p_credit_id));
  END IF;

  RETURN jsonb_build_object(
    'success', true, 'credit_id', p_credit_id, 'deleted_balance_cents', v_old_balance
  );
END;
$function$;
REVOKE ALL ON FUNCTION public._delete_prepay_credit_replay_impl_20261015(uuid, text, uuid, text) FROM PUBLIC, anon, authenticated, service_role;

-- M1
CREATE OR REPLACE FUNCTION public.record_outside_refund(p_customer_id uuid, p_amount_cents bigint, p_paid_on date, p_reference text, p_reason text, p_credit_id uuid DEFAULT NULL::uuid, p_performed_by uuid DEFAULT NULL::uuid, p_idempotency_key text DEFAULT NULL::text, p_allow_duplicate_reference boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor       uuid := auth.uid();
  v_today       date := (now() AT TIME ZONE 'America/Chicago')::date;
  v_reference   text := NULLIF(regexp_replace(p_reference, '^\s+|\s+$', '', 'g'), '');
  v_reason      text := NULLIF(regexp_replace(p_reason, '^\s+|\s+$', '', 'g'), '');
  v_fingerprint text;
  v_replay      jsonb;
  v_ids         uuid[] := ARRAY[]::uuid[];
  v_draw_ids    uuid[] := ARRAY[]::uuid[];
  v_draw_cents  bigint[] := ARRAY[]::bigint[];
  v_available   bigint := 0;
  v_farm        text;
  v_left        bigint;
  v_take        bigint;
  v_credit      record;
  v_i           integer;
  v_reversal_id uuid;
  v_lines       jsonb := '[]'::jsonb;
  v_result      jsonb;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ACTOR_MISMATCH';
  END IF;
  -- FOR SHARE holds off a deactivation or demotion until this call commits.
  PERFORM 1 FROM public.profiles WHERE id = v_actor AND is_active = true AND role = 'admin' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'INSUFFICIENT_ROLE: only an active admin can record a refund'; END IF;
  IF p_idempotency_key IS NULL OR p_idempotency_key !~ '\S' THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED: record_outside_refund requires p_idempotency_key';
  END IF;

  v_fingerprint := encode(extensions.digest(convert_to(jsonb_build_object(
    'actor_id', v_actor, 'customer_id', p_customer_id, 'amount_cents', p_amount_cents, 'paid_on', p_paid_on,
    'reference', v_reference, 'reason', v_reason, 'credit_id', p_credit_id,
    'allow_duplicate_reference', COALESCE(p_allow_duplicate_reference, false))::text, 'UTF8'), 'sha256'), 'hex');
  v_replay := public.check_idempotency_intent(p_idempotency_key, 'record_outside_refund', v_actor, v_fingerprint);
  IF v_replay IS NOT NULL THEN
    IF jsonb_typeof(v_replay -> 'result') IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'IDEMPOTENCY_RESULT_INVALID'; END IF;
    RETURN v_replay -> 'result';
  END IF;

  IF p_customer_id IS NULL THEN RAISE EXCEPTION 'CUSTOMER_REQUIRED: choose the customer'; END IF;
  IF p_amount_cents IS NULL OR p_amount_cents <= 0 THEN RAISE EXCEPTION 'INVALID_AMOUNT: the refund must be more than $0.00'; END IF;
  -- The entry is dated today (an open month), like a returned check; p_paid_on is the day the check was written
  -- outside CRX, kept for the record.
  IF NOT isfinite(p_paid_on) THEN RAISE EXCEPTION 'BAD_VALUE: the paid-on date must be a real date'; END IF;
  IF p_paid_on > v_today THEN
    RAISE EXCEPTION 'PAID_ON_IN_FUTURE: paid-on date % is after today (%) in Central time', p_paid_on, v_today;
  END IF;
  IF v_reference IS NULL THEN RAISE EXCEPTION 'REFERENCE_REQUIRED: enter how it was paid (for example "QuickBooks check 1042")'; END IF;
  IF v_reason IS NULL THEN RAISE EXCEPTION 'REASON_REQUIRED: enter why the refund was paid'; END IF;
  IF length(v_reference) > 200 OR length(v_reason) > 2000 THEN
    RAISE EXCEPTION 'BAD_VALUE: reference at most 200 characters, reason at most 2000';
  END IF;
  IF p_credit_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.prepay_credits WHERE id = p_credit_id AND customer_id = p_customer_id) THEN
    RAISE EXCEPTION 'CREDIT_NOT_FOUND: that prepay credit is not this customer''s';
  END IF;

  -- The month lock(s) this writer will need, then the customer's receipt lock, before any row lock: a payment save's
  -- order (check_period_open, then the receipt lock), so a queued Month-End Close cannot deadlock them (apply review 3 r2).
  -- The entry is dated today.
  PERFORM public._lock_accounting_months(ARRAY[v_today], false);
  PERFORM pg_advisory_xact_lock(hashtextextended('crx.receipt_customer:' || p_customer_id::text, 0));
  -- Then the credits, the month check, the customer. EVERY credit of the customer is locked,
  -- in id order, in one statement (Sol r8): an edit or delete of a sibling bucket of the drawn one locks its credit
  -- before its guard, so it waits here and then sees this refund; an apply or void that would restore an older credit
  -- waits too, so the set drawn below is the set counted.
  FOR v_credit IN
    SELECT id, balance_cents FROM public.prepay_credits
     WHERE customer_id = p_customer_id
     ORDER BY id FOR UPDATE
  LOOP
    IF v_credit.balance_cents > 0 AND (p_credit_id IS NULL OR v_credit.id = p_credit_id) THEN
      v_ids := v_ids || v_credit.id;
      v_available := v_available + v_credit.balance_cents;
    END IF;
  END LOOP;
  PERFORM public.check_period_open(v_today);
  SELECT farm_name INTO v_farm FROM public.customers WHERE id = p_customer_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'CUSTOMER_NOT_FOUND: %', p_customer_id; END IF;
  IF p_amount_cents > v_available THEN
    RAISE EXCEPTION 'PREPAY_REFUND_EXCEEDS_AVAILABLE: refund $% is more than the $% prepay %',
      round(p_amount_cents / 100.0, 2), round(v_available / 100.0, 2),
      CASE WHEN p_credit_id IS NOT NULL THEN 'on that credit' ELSE 'available' END;
  END IF;
  -- One outside check is one refund: the same reference again (any amount) is refused unless the admin confirms.
  IF NOT COALESCE(p_allow_duplicate_reference, false) AND EXISTS (
       SELECT 1 FROM public.money_reversals
        WHERE kind = 'outside_refund' AND customer_id = p_customer_id AND lower(reference) = lower(v_reference)) THEN
    RAISE EXCEPTION 'REFUND_DUPLICATE_REFERENCE: a refund with reference "%" is already recorded for this customer; confirm it is a second payment to record it',
      v_reference;
  END IF;
  -- The draw: oldest credit first (or only the one picked).
  v_left := p_amount_cents;
  FOR v_credit IN
    SELECT id, balance_cents FROM public.prepay_credits WHERE id = ANY (v_ids) ORDER BY created_at, id
  LOOP
    EXIT WHEN v_left = 0;
    v_take := LEAST(v_credit.balance_cents, v_left);
    v_draw_ids := v_draw_ids || v_credit.id;
    v_draw_cents := v_draw_cents || v_take;
    v_left := v_left - v_take;
  END LOOP;
  IF v_left <> 0 THEN
    RAISE EXCEPTION 'REFUND_DRAW_INCOMPLETE: $% of the refund could not be drawn from the credits; nothing was saved',
      round(v_left / 100.0, 2);
  END IF;
  -- The integrity gate, on exactly the credits drawn and the customer's stored balance.
  PERFORM public._m9_check_records_20270225(p_customer_id, NULL, v_draw_ids, NULL, ARRAY[]::uuid[], p_amount_cents);

  INSERT INTO public.money_reversals (kind, customer_id, entry_date, occurred_on, amount_cents, reference, reason, performed_by)
  VALUES ('outside_refund', p_customer_id, v_today, p_paid_on, p_amount_cents, v_reference, v_reason, v_actor)
  RETURNING id INTO v_reversal_id;
  -- One line per credit drawn; the line trigger lowers each credit.
  INSERT INTO public.money_reversal_lines (reversal_id, line_kind, prepay_credit_id, amount_cents)
  SELECT v_reversal_id, 'prepay_credit', d.id, d.cents FROM unnest(v_draw_ids, v_draw_cents) AS d(id, cents);
  FOR v_i IN 1 .. cardinality(v_draw_ids) LOOP
    v_lines := v_lines || jsonb_build_object('prepay_credit_id', v_draw_ids[v_i], 'amount_cents', v_draw_cents[v_i]);
  END LOOP;

  UPDATE public.customers
     SET prepay_balance_cents = prepay_balance_cents - p_amount_cents, updated_at = now()
   WHERE id = p_customer_id;

  INSERT INTO public.financial_audit_log (
    operation_type, entity_type, entity_id, actor_user_id, actor_role, new_values, total_impact_cents, description)
  VALUES (
    'prepay_refunded_outside', 'customer', p_customer_id, v_actor, 'admin',
    jsonb_build_object('reversal_id', v_reversal_id, 'entry_date', v_today, 'paid_on', p_paid_on, 'reference', v_reference,
                       'reason', v_reason, 'credits', v_lines),
    -p_amount_cents,
    'Refund paid outside CRX $' || round(p_amount_cents / 100.0, 2) || ' to ' || COALESCE(v_farm, 'customer') || ' (' || v_reference || ')');
  INSERT INTO public.activity_feed (event_type, description, performed_by, related_entity_type, related_entity_id, customer_id)
  VALUES ('prepay_refunded_outside', 'Refund paid (outside CRX) $' || round(p_amount_cents / 100.0, 2) || ' - ' || v_reference,
          v_actor, 'money_reversal', v_reversal_id, p_customer_id);

  v_result := jsonb_build_object(
    'reversal_id', v_reversal_id, 'kind', 'outside_refund', 'customer_id', p_customer_id, 'entry_date', v_today,
    'paid_on', p_paid_on, 'amount_cents', p_amount_cents, 'credits', v_lines,
    'prepay_balance_debited_cents', p_amount_cents,
    'prepay_balance_cents', (SELECT prepay_balance_cents FROM public.customers WHERE id = p_customer_id));
  PERFORM public.save_idempotency(p_idempotency_key, 'record_outside_refund', v_result);
  PERFORM public._bind_replay_receipt_20261015(p_idempotency_key, 'record_outside_refund', v_fingerprint);
  RETURN v_result;
END;
$function$;
REVOKE ALL ON FUNCTION public.record_outside_refund(uuid, bigint, date, text, text, uuid, uuid, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_outside_refund(uuid, bigint, date, text, text, uuid, uuid, text, boolean) TO authenticated, service_role;

DO $postflight$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(e.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public._check_duplicate_receipt_20261213(uuid,text[],bigint,text,uuid,text,text,jsonb)', '760de195ab69790ae515e4e090065dc8', false, '{postgres=X/postgres}'),
      ('public._edit_prepay_credit_replay_impl_20261015(uuid,bigint,text,text,text,uuid,text)', '4d78fc3bcad1046cfe2bb26610f24270', true, '{postgres=X/postgres}'),
      ('public._void_payment_replay_impl_20261015(uuid,text,uuid,text)', '9b95839c63cb1d26f3c6d876a7ce7dfc', true, '{postgres=X/postgres}'),
      ('public.record_returned_check(uuid,date,text,uuid,text,uuid)', 'ac7d1eabc8722f4ad1cd2f5c2afa9fea', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public._delete_prepay_credit_replay_impl_20261015(uuid,text,uuid,text)', '9fb6f352ef7d5d41e21656092198e98b', true, '{postgres=X/postgres}'),
      ('public.record_outside_refund(uuid,bigint,date,text,text,uuid,uuid,text,boolean)', 'b6e9054035576edcab4e2109016c96b8', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}')
    ) AS e(sig, body_md5, secdef, acl)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
   WHERE p.oid IS NULL
      OR md5(replace(p.prosrc, chr(13), '')) <> e.body_md5
      OR pg_get_userbyid(p.proowner) <> 'postgres' OR p.prosecdef IS DISTINCT FROM e.secdef
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
      OR p.proacl::text IS DISTINCT FROM e.acl;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_3_POSTFLIGHT: body, owner, search_path or grants wrong for: %', v_bad;
  END IF;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
       AND proname IN ('_check_duplicate_receipt_20261213', '_edit_prepay_credit_replay_impl_20261015',
                       '_void_payment_replay_impl_20261015', 'record_returned_check',
                       '_delete_prepay_credit_replay_impl_20261015', 'record_outside_refund')) <> 6 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_3_POSTFLIGHT: wrong overload set';
  END IF;
  -- M1: in each admin writer the month lock comes first, then the receipt lock, then its first row lock (r2).
  IF EXISTS (SELECT 1 FROM pg_proc p
              WHERE p.oid IN (to_regprocedure('public._edit_prepay_credit_replay_impl_20261015(uuid,bigint,text,text,text,uuid,text)'), to_regprocedure('public._void_payment_replay_impl_20261015(uuid,text,uuid,text)'), to_regprocedure('public.record_returned_check(uuid,date,text,uuid,text,uuid)'),
                              to_regprocedure('public._delete_prepay_credit_replay_impl_20261015(uuid,text,uuid,text)'), to_regprocedure('public.record_outside_refund(uuid,bigint,date,text,text,uuid,uuid,text,boolean)'))
                AND NOT (position('_lock_accounting_months' IN p.prosrc) BETWEEN 1 AND position('pg_advisory_xact_lock' IN p.prosrc)
                         AND position('pg_advisory_xact_lock' IN p.prosrc) < position('FOR UPDATE' IN p.prosrc))) THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_3_POSTFLIGHT: the month lock, then the receipt lock, is not each writer''s first lock';
  END IF;
END;
$postflight$;
