-- Written 2026-12-15. Apply status is tracked in docs/reference/migrations.d/.
-- Release v0.5.0 combined live-apply review, round 4 (rls-security-reviewer, four HIGH findings):
--   H1: a payment with a valid non-check method and a check number skipped check matching (other methods match on the
--       reference alone) while allocate_payment stored the check number on the receipt, so a second receipt could carry
--       an active receipt's check number with no Record Anyway and no override audit. The duplicate lookup, which
--       allocate_payment calls before it writes anything, now refuses a check number sent with any method but check
--       (PAYMENT_CHECK_NUMBER_NOT_CHECK). The other callers (Prepayment Manager check create and edit) are always checks.
--   H2: the Record Anyway token signed one matching number and one display number per earlier receipt, not the full set
--       of numbers each receipt matched nor the warning's "entered" list, so a warning that changed could still be
--       confirmed with an old token. The token now also binds each receipt's full sorted set of matching numbers, the
--       "entered" list and whether the warning was redacted. The token is still a hex string; screens are unchanged.
--   H3 (Taha's decision a): Start refused a batch job only for Billing Office. Start now refuses every caller (admin,
--       Office, rep, applicator) on a job whose stock_path is not 'at_completion' (BATCH_JOB_START_FORBIDDEN): a batch job
--       moves to in progress from field work: its first confirmed load, a saved work pass or Job done (set_field_job_done),
--       which update jobs directly and never call Start (20270417120000). At-completion jobs are unchanged. This
--       supersedes 20270429100100's "admins, the job's own rep and applicators keep exactly what they had".
--   H4: the job chemical unit guard let a zero-quantity line's deletion credit a reinserted line, so save_job's delete
--       and reinsert could bring a zero-quantity line back with a positive quantity and a rate unit ('gal/ac') that the
--       stock check then counted against the booking. Only a deleted line that counted stock (positive quantity, product,
--       not customer-supplied) now earns the credit, and an update is checked again when the line newly counts stock
--       (it was zero-quantity, customer-supplied or productless, or its job or product changed).
-- No backfill: existing rows are not rewritten.
-- Apply after 20270429100300 in one transaction.
-- Rollback: scripts/smoke/release-apply-review-fixes-4-reverse.sql.
SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE release_apply_review_fixes_4_tx ON COMMIT DROP AS SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
DECLARE
  v_bad text;
  v_src text;
BEGIN
  -- Two steps: in autocommit the temp table is already gone, and a query naming it would fail before the clear refusal.
  IF to_regclass('pg_temp.release_apply_review_fixes_4_tx') IS NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_4_PREFLIGHT: run as one transaction';
  END IF;
  IF (SELECT transaction_id FROM pg_temp.release_apply_review_fixes_4_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_4_PREFLIGHT: run as one transaction';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p
              WHERE (p.oid = to_regprocedure('public._check_duplicate_receipt_20261213(uuid,text[],bigint,text,uuid,text,text,jsonb)')
                     AND md5(replace(p.prosrc, chr(13), '')) = '8b8bdbb533516a29701f842f92737a4e')
                 OR (p.oid = to_regprocedure('public._start_job_replay_impl_20261015(uuid,uuid,text)')
                     AND md5(replace(p.prosrc, chr(13), '')) = 'ed05015351598b428fc58cea215c53c1')
                 OR (p.oid = to_regprocedure('public._job_chemical_unit_convertible()')
                     AND md5(replace(p.prosrc, chr(13), '')) = 'f72fb15c8e5e5274f6e5ea9a659d2ca1')) THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_4_PREFLIGHT: already applied';
  END IF;
  -- The three bodies replaced, plus the two callers left as they are (pinned so the fixes reach every path).
  SELECT string_agg(e.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public._check_duplicate_receipt_20261213(uuid,text[],bigint,text,uuid,text,text,jsonb)', '760de195ab69790ae515e4e090065dc8', false, '{postgres=X/postgres}'),
      ('public._start_job_replay_impl_20261015(uuid,uuid,text)', 'c6c8f8bdfa6df84d2b37d1c660e382e8', true, '{postgres=X/postgres}'),
      ('public._job_chemical_unit_convertible()', '03bc7e8d81db29da252f3c450ebbb7d3', true, '{postgres=X/postgres}'),
      ('public.allocate_payment(uuid,bigint,text,text,text,date,text,jsonb,uuid,text,jsonb,text)', 'c79038b8f8193fa302e2743aa2bf894e', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public.start_job(uuid,uuid,text)', '4200e7e704d3adcedb556802c436ffe0', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}')
    ) AS e(sig, body_md5, secdef, acl)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
   WHERE p.oid IS NULL
      OR md5(replace(p.prosrc, chr(13), '')) <> e.body_md5
      OR pg_get_userbyid(p.proowner) <> 'postgres' OR p.prosecdef IS DISTINCT FROM e.secdef
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
      OR p.proacl::text IS DISTINCT FROM e.acl;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_4_PREFLIGHT: body, owner, search_path or grants wrong for: %', v_bad;
  END IF;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
        AND proname IN ('_check_duplicate_receipt_20261213', '_start_job_replay_impl_20261015', '_job_chemical_unit_convertible',
                        'allocate_payment', 'start_job')) <> 5 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_4_PREFLIGHT: wrong overload set';
  END IF;
  -- H1: allocate_payment asks the lookup before it inserts the receipt, so the lookup's refusal stops the write.
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = 'public.allocate_payment(uuid,bigint,text,text,text,date,text,jsonb,uuid,text,jsonb,text)'::regprocedure;
  IF NOT (position('_check_duplicate_receipt_20261213(' IN v_src) BETWEEN 1 AND position('INSERT INTO allocation_sets' IN v_src)) THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_4_PREFLIGHT: allocate_payment no longer asks the lookup before it writes';
  END IF;
  -- H1: the only functions that write a check number on a receipt (allocation_sets or the old payments table).
  SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.oid::regprocedure::text) INTO v_bad
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
     AND p.prosrc ~* '(insert\s+into|update)\s+("?public"?\.)?"?(allocation_sets|payments)\M[^;]*check_number';
  IF v_bad IS DISTINCT FROM 'allocate_payment(uuid,bigint,text,text,text,date,text,jsonb,uuid,text,jsonb,text)' THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_4_PREFLIGHT: receipt check-number writers are not the one reviewed: %', v_bad;
  END IF;
  -- H3: nothing else calls the private Start body.
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO v_bad
    FROM pg_proc p
   WHERE p.prosrc ~ '_start_job_replay_impl_20261015\(' AND p.oid <> 'public.start_job(uuid,uuid,text)'::regprocedure;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_4_PREFLIGHT: unexpected callers of the private Start body: %', v_bad;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.jobs'::regclass AND conname = 'jobs_stock_path_check'
                  AND pg_get_constraintdef(oid) = 'CHECK ((stock_path = ANY (ARRAY[''at_completion''::text, ''batch''::text])))') THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_4_PREFLIGHT: jobs.stock_path values changed';
  END IF;
  -- H4: the two job chemical triggers, exactly as reviewed and enabled: the guard BEFORE INSERT OR UPDATE OF job_id,
  -- product_id, quantity, unit, customer_supplied FOR EACH ROW (20270429070000; tgtype 23 = row, before, insert, update)
  -- and the note AFTER DELETE FOR EACH ROW (20270429100300; tgtype 9), with no WHEN clause and no other column list.
  IF (SELECT count(*) FROM pg_trigger
       WHERE tgrelid = 'public.job_chemicals'::regclass AND tgfoid = 'public._job_chemical_unit_convertible()'::regprocedure
         AND tgenabled = 'O' AND tgqual IS NULL
         AND NOT tgisinternal AND NOT tgdeferrable
         AND ((tgname = 'job_chemicals_unit_convertible' AND tgtype = 23
               AND (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM pg_attribute a
                     WHERE a.attrelid = tgrelid AND a.attnum = ANY (tgattr::int2[]))
                   = ARRAY['customer_supplied', 'job_id', 'product_id', 'quantity', 'unit'])
              OR (tgname = 'job_chemicals_unit_convertible_kept' AND tgtype = 9 AND cardinality(tgattr::int2[]) = 0))) <> 2
     OR (SELECT count(*) FROM pg_trigger WHERE tgrelid = 'public.job_chemicals'::regclass
           AND tgfoid = 'public._job_chemical_unit_convertible()'::regprocedure) <> 2 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_4_PREFLIGHT: unexpected job chemical unit triggers';
  END IF;
END;
$preflight$;

-- H1 and H2. Body from 20270429100000; only the check-number refusal and the token's added inputs are new.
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
  v_sets jsonb;
BEGIN
  -- Every receipt names a known method, so the duplicate test below always has a match group (release v0.5.0 apply review H2).
  IF (p_request->>'payment_method') IS NULL
     OR (p_request->>'payment_method') NOT IN ('check', 'ach', 'cash', 'credit_card', 'wire', 'other') THEN
    RAISE EXCEPTION 'PAYMENT_METHOD_REQUIRED: choose how the payment was made (check, ACH, cash, credit card, wire or other).'
      USING ERRCODE = '22023';
  END IF;
  -- A check number goes only with a check (v0.5.0 apply review 4, H1): any other method matches on its reference alone,
  -- so a check number sent with it would be stored on the receipt without ever being matched. allocate_payment, the one
  -- caller with another method, passes [check number, reference] and calls this before it writes anything.
  IF NOT v_is_check AND NULLIF(btrim(p_refs[1], v_whitespace), '') IS NOT NULL THEN
    RAISE EXCEPTION 'PAYMENT_CHECK_NUMBER_NOT_CHECK: a check number can be entered only for a check payment. Choose Check as the method, or clear the check number.'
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
    SELECT c.*, (SELECT x FROM unnest(c.nums) AS x WHERE x = ANY (v_nums) ORDER BY x LIMIT 1) AS matched,
           -- every entered number this receipt matches, sorted (v0.5.0 apply review 4, H2)
           (SELECT array_agg(DISTINCT x ORDER BY x) FROM unnest(c.nums) AS x WHERE x = ANY (v_nums)) AS matched_all
      FROM cand c WHERE c.nums && v_nums
  )
  SELECT count(*),
         jsonb_agg(jsonb_build_object('kind', h.kind, 'id', h.rid, 'payment_date', h.pdate, 'total_cents', h.total,
                                      'matched_number', h.matched, 'shown_number', h.shown,
                                      'shown_differs', v_is_check AND public._normalize_check_ref_20261213(h.shown) IS DISTINCT FROM h.matched)
                   ORDER BY h.pdate DESC NULLS LAST, h.ord, h.rid),
         (SELECT array_agg(DISTINCT x) FROM hit h2 CROSS JOIN LATERAL unnest(h2.nums) AS x WHERE x = ANY (v_nums)),
         jsonb_agg(to_jsonb(h.matched_all) ORDER BY h.pdate DESC NULLS LAST, h.ord, h.rid)
    INTO v_count, v_all, v_hit_nums, v_sets
    FROM hit h;

  IF v_count = 0 THEN
    RETURN NULL;
  END IF;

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

  -- SHA-256 over canonical JSONB preserves array order and covers even matches beyond the five shown.
  -- A caller without a retry key can still record an ordinary payment, but cannot confirm a duplicate.
  -- Keyed by a server-only secret, so only a warning from this database can carry a valid token (v0.5.0 apply review 2, H1).
  -- It also binds every receipt's full set of matching numbers, the warning's matched entries and whether it was
  -- redacted, so any change to the warning shown makes an earlier token stale (v0.5.0 apply review 4, H2).
  v_token := encode(extensions.hmac(convert_to(jsonb_build_array(
    p_actor, p_kind, p_idempotency_key, p_customer_id, p_total_cents, p_refs, p_request, v_all, v_sets, v_entered, v_billing)::text, 'UTF8'),
    (SELECT k.key FROM crx_private.receipt_confirmation_key_20261215 k WHERE k.id), 'sha256'), 'hex');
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

-- H3. Body from 20270429100100; only the batch refusal now applies to every caller.
CREATE OR REPLACE FUNCTION public._start_job_replay_impl_20261015(p_job_id uuid, p_performed_by uuid, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor     uuid := auth.uid();
  v_existing  jsonb;
  v_job       record;
  v_now       timestamptz := now();
  v_result    jsonb;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  IF p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'p_performed_by does not match authenticated user';
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    SELECT result INTO v_existing
      FROM idempotency_keys
     WHERE idempotency_key = p_idempotency_key AND operation = 'start_job';
    IF v_existing IS NOT NULL THEN RETURN v_existing; END IF;
  END IF;

  SELECT * INTO v_job FROM jobs WHERE id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Job not found: %', p_job_id;
  END IF;

  IF NOT (
    public._job_staff_can_start_or_complete(p_job_id, v_job.status = 'scheduled')
    OR public._is_job_applicator(p_job_id)  -- KI-73 part C: access ends when the job ends
    OR (is_applicator() AND public._is_dispatched_to_me(p_job_id))
  ) THEN
    RAISE EXCEPTION 'Not authorized to start this job';
  END IF;
  -- Release v0.5.0 apply review 4 (H3, Taha's decision): Start moves only at-completion jobs, for every caller. A batch
  -- job moves to in progress from field work (20270417120000): its first confirmed load, a saved work pass or Job done.
  IF v_job.stock_path IS DISTINCT FROM 'at_completion' THEN
    RAISE EXCEPTION 'BATCH_JOB_START_FORBIDDEN: only jobs that take stock at completion use Start. A batch job starts from field work: its first confirmed load, a saved work pass or Job done.';
  END IF;

  IF v_job.status = 'in_progress' THEN
    v_result := jsonb_build_object(
      'job_id', p_job_id,
      'status', 'in_progress',
      'started_at', (SELECT actual_start_time FROM job_applied_info WHERE job_id = p_job_id),
      'already_started', true
    );
    IF p_idempotency_key IS NOT NULL THEN
      INSERT INTO idempotency_keys (idempotency_key, operation, result)
      VALUES (p_idempotency_key, 'start_job', v_result)
      ON CONFLICT (idempotency_key) DO NOTHING;
    END IF;
    RETURN v_result;
  END IF;

  IF v_job.status != 'scheduled' THEN
    IF public.is_office() THEN RAISE EXCEPTION 'Not authorized to start this job'; END IF;
    RAISE EXCEPTION 'Cannot start job — current status is %, expected scheduled', v_job.status;
  END IF;

  UPDATE jobs SET status = 'in_progress' WHERE id = p_job_id;

  INSERT INTO job_applied_info (job_id, actual_start_time)
  VALUES (p_job_id, v_now)
  ON CONFLICT (job_id) DO UPDATE SET
    actual_start_time = COALESCE(job_applied_info.actual_start_time, EXCLUDED.actual_start_time);

  INSERT INTO activity_feed (
    event_type, description, performed_by,
    related_entity_type, related_entity_id, customer_id
  ) VALUES (
    'job_started',
    'Job ' || v_job.job_number || ' started',
    p_performed_by, 'job', p_job_id, v_job.customer_id
  );

  v_result := jsonb_build_object(
    'job_id', p_job_id,
    'status', 'in_progress',
    'started_at', v_now,
    'already_started', false
  );

  IF p_idempotency_key IS NOT NULL THEN
    INSERT INTO idempotency_keys (idempotency_key, operation, result)
    VALUES (p_idempotency_key, 'start_job', v_result);
  END IF;

  RETURN v_result;
END;
$function$;
REVOKE ALL ON FUNCTION public._start_job_replay_impl_20261015(uuid, uuid, text) FROM PUBLIC, anon, authenticated, service_role;

-- H4. Body from 20270429100300; only the stock-counting conditions are new. Its two triggers are unchanged.
-- idempotency-body-check: exempt -- trigger function, not a callable RPC; no API role may execute it.
CREATE OR REPLACE FUNCTION public._job_chemical_unit_convertible()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_name text;
  v_unit text;
  v_key text;
  v_kept jsonb := COALESCE(NULLIF(current_setting('crx.job_rate_units_kept', true), '')::jsonb, '{}'::jsonb);
BEGIN
  -- The unit as the stock converter reads it (normalize_rate_unit: invisible characters folded, case ignored), then every
  -- other non-letter, non-digit, non-slash run as one space, so 'p<zero-width space>er' reads as 'per'.
  v_unit := btrim(regexp_replace(lower(public.unit_fold_invisible(COALESCE(CASE TG_OP WHEN 'DELETE' THEN OLD.unit ELSE NEW.unit END, ''))),
                                 '[^a-z0-9/]+', ' ', 'g'));
  IF TG_OP = 'DELETE' THEN
    -- save_job deletes a job's lines and inserts them again. Note a deleted line's rate unit for this transaction, so
    -- the same line put back (same job, product and unit) is not refused as new below; each deletion covers one line.
    -- Only a line that counted stock (a positive quantity) is noted: a zero-quantity line put back with a quantity is new
    -- stock and is checked as new (v0.5.0 apply review 4, H4).
    IF OLD.customer_supplied IS NOT TRUE AND OLD.product_id IS NOT NULL AND COALESCE(OLD.quantity, 0) > 0 AND v_unit ~ '/|(^| )per( |$)' THEN
      v_key := OLD.job_id::text || '|' || OLD.product_id::text || '|' || v_unit;
      PERFORM set_config('crx.job_rate_units_kept',
        jsonb_set(v_kept, ARRAY[v_key], to_jsonb(COALESCE((v_kept ->> v_key)::integer, 0) + 1))::text, true);
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.customer_supplied IS TRUE OR NEW.product_id IS NULL OR COALESCE(NEW.quantity, 0) <= 0 THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.job_id IS NOT DISTINCT FROM OLD.job_id AND NEW.product_id IS NOT DISTINCT FROM OLD.product_id
     AND NEW.quantity IS NOT DISTINCT FROM OLD.quantity AND NEW.unit IS NOT DISTINCT FROM OLD.unit
     AND NEW.customer_supplied IS NOT DISTINCT FROM OLD.customer_supplied THEN
    RETURN NEW;
  END IF;
  -- A unit measured per something ('gal/ac', 'oz per acre') is a rate, not a quantity: normalize_rate_unit below would strip
  -- the '/ac' and count it as stock. Same canon and wording as save_job's CHEM_STOCK_UNIT_IS_A_RATE, which covers priced
  -- lines only (v0.5.0 apply review 3). Refused only when the line newly counts stock with that unit (inserted, unit,
  -- job or product changed, or it was zero-quantity, customer-supplied or productless before), so a counting row still
  -- updates and a counting line save_job deleted earlier in this transaction comes back with its unit (apply review 4, H4).
  v_key := NEW.job_id::text || '|' || NEW.product_id::text || '|' || v_unit;
  IF TG_OP = 'INSERT' AND COALESCE((v_kept ->> v_key)::integer, 0) > 0 THEN
    PERFORM set_config('crx.job_rate_units_kept', jsonb_set(v_kept, ARRAY[v_key], to_jsonb((v_kept ->> v_key)::integer - 1))::text, true);
  ELSIF (TG_OP = 'INSERT' OR NEW.unit IS DISTINCT FROM OLD.unit OR NEW.job_id IS DISTINCT FROM OLD.job_id
         OR NEW.product_id IS DISTINCT FROM OLD.product_id OR OLD.customer_supplied IS TRUE OR OLD.product_id IS NULL
         OR COALESCE(OLD.quantity, 0) <= 0) AND v_unit ~ '/|(^| )per( |$)' THEN
    SELECT p.product_name INTO v_name
      FROM jobs j JOIN products p ON p.id = NEW.product_id
     WHERE j.id = NEW.job_id AND j.quote_id IS NOT NULL;
    IF FOUND THEN
      RAISE EXCEPTION
        'CHEM_STOCK_UNIT_IS_A_RATE: % carries a stock Unit of "%", which is measured per something. The Unit says what the quantity counts and what the price is quoted per, so it has to name a plain unit -- put the per-acre part in the rate unit instead.',
        COALESCE(v_name, 'This product'), NEW.unit;
    END IF;
  END IF;
  -- A blank unit is the stock unit (save_job refuses it separately as CHEM_UNIT_UNSPECIFIED).
  SELECT p.product_name INTO v_name
    FROM jobs j JOIN products p ON p.id = NEW.product_id
   WHERE j.id = NEW.job_id AND j.quote_id IS NOT NULL
     AND public.field_app_priced_quantity(NEW.quantity, public.normalize_rate_unit(NEW.unit), p.inventory_unit, p.product_form) IS NULL
     AND NOT public._unit_matches_stock_unit(NEW.unit, COALESCE(NULLIF(btrim(p.inventory_unit), ''), p.unit_size));
  IF FOUND THEN
    RAISE EXCEPTION 'JOB_UNIT_UNCONVERTIBLE' USING DETAIL = v_name;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public._job_chemical_unit_convertible() FROM PUBLIC, anon, authenticated, service_role;

DO $postflight$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(e.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public._check_duplicate_receipt_20261213(uuid,text[],bigint,text,uuid,text,text,jsonb)', '8b8bdbb533516a29701f842f92737a4e', false, '{postgres=X/postgres}'),
      ('public._start_job_replay_impl_20261015(uuid,uuid,text)', 'ed05015351598b428fc58cea215c53c1', true, '{postgres=X/postgres}'),
      ('public._job_chemical_unit_convertible()', 'f72fb15c8e5e5274f6e5ea9a659d2ca1', true, '{postgres=X/postgres}'),
      ('public.allocate_payment(uuid,bigint,text,text,text,date,text,jsonb,uuid,text,jsonb,text)', 'c79038b8f8193fa302e2743aa2bf894e', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public.start_job(uuid,uuid,text)', '4200e7e704d3adcedb556802c436ffe0', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}')
    ) AS e(sig, body_md5, secdef, acl)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
   WHERE p.oid IS NULL
      OR md5(replace(p.prosrc, chr(13), '')) <> e.body_md5
      OR pg_get_userbyid(p.proowner) <> 'postgres' OR p.prosecdef IS DISTINCT FROM e.secdef
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
      OR p.proacl::text IS DISTINCT FROM e.acl;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_4_POSTFLIGHT: body, owner, search_path or grants wrong for: %', v_bad;
  END IF;
  IF (SELECT count(*) FROM pg_trigger
       WHERE tgrelid = 'public.job_chemicals'::regclass AND tgfoid = 'public._job_chemical_unit_convertible()'::regprocedure
         AND tgenabled = 'O' AND tgqual IS NULL
         AND NOT tgisinternal AND NOT tgdeferrable
         AND ((tgname = 'job_chemicals_unit_convertible' AND tgtype = 23
               AND (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM pg_attribute a
                     WHERE a.attrelid = tgrelid AND a.attnum = ANY (tgattr::int2[]))
                   = ARRAY['customer_supplied', 'job_id', 'product_id', 'quantity', 'unit'])
              OR (tgname = 'job_chemicals_unit_convertible_kept' AND tgtype = 9 AND cardinality(tgattr::int2[]) = 0))) <> 2
     OR (SELECT count(*) FROM pg_trigger WHERE tgrelid = 'public.job_chemicals'::regclass
           AND tgfoid = 'public._job_chemical_unit_convertible()'::regprocedure) <> 2 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_4_POSTFLIGHT: job chemical unit triggers changed';
  END IF;
END;
$postflight$;
