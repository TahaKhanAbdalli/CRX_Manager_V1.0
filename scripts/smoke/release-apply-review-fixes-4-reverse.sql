-- Reverse of 20270429110000_release_apply_review_fixes_4: restores the duplicate lookup from 20270429100000, the Start
-- body from 20270429100100 and the job chemical unit guard from 20270429100300. No rows are touched; the triggers stay.
-- It also removes the migration's ledger row, so the next deploy applies 20270429110000 again instead of skipping it.
-- Run in one transaction (psql -1) as postgres, only while the preflight matches; it refuses to run in autocommit.
SET LOCAL lock_timeout = '5s';
CREATE TEMP TABLE release_apply_review_fixes_4_reverse_tx ON COMMIT DROP AS SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
BEGIN
  -- Two steps: in autocommit the temp table is already gone, and a query naming it would fail before the clear refusal.
  IF to_regclass('pg_temp.release_apply_review_fixes_4_reverse_tx') IS NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_4_REVERSE_PREFLIGHT: run as one transaction';
  END IF;
  IF (SELECT transaction_id FROM pg_temp.release_apply_review_fixes_4_reverse_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_4_REVERSE_PREFLIGHT: run as one transaction';
  END IF;
  IF (SELECT count(*) FROM (VALUES
        ('public._check_duplicate_receipt_20261213(uuid,text[],bigint,text,uuid,text,text,jsonb)', '8b8bdbb533516a29701f842f92737a4e'),
        ('public._start_job_replay_impl_20261015(uuid,uuid,text)', 'ed05015351598b428fc58cea215c53c1'),
        ('public._job_chemical_unit_convertible()', 'f72fb15c8e5e5274f6e5ea9a659d2ca1')) AS e(sig, body_md5)
        JOIN pg_proc p ON p.oid = to_regprocedure(e.sig) AND md5(replace(p.prosrc, chr(13), '')) = e.body_md5) <> 3 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_4_REVERSE_PREFLIGHT: 20270429110000 is not in place as applied';
  END IF;
END;
$preflight$;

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
  -- Release v0.5.0 apply review: Billing Office starts only at-completion jobs. A batch job moves to in progress
  -- with its first confirmed load or saved work pass (20270417120000), never from Start.
  IF public.is_office() AND v_job.stock_path IS DISTINCT FROM 'at_completion' THEN
    RAISE EXCEPTION 'BATCH_JOB_START_FORBIDDEN: Office can start only jobs that take stock at completion. A batch job starts with its first confirmed load or saved work pass.';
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
    IF OLD.customer_supplied IS NOT TRUE AND OLD.product_id IS NOT NULL AND v_unit ~ '/|(^| )per( |$)' THEN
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
  -- lines only (v0.5.0 apply review 3). Refused only when the unit is new or changed, so existing rows still update and a
  -- line save_job deleted earlier in this transaction comes back with its unit.
  v_key := NEW.job_id::text || '|' || NEW.product_id::text || '|' || v_unit;
  IF TG_OP = 'INSERT' AND COALESCE((v_kept ->> v_key)::integer, 0) > 0 THEN
    PERFORM set_config('crx.job_rate_units_kept', jsonb_set(v_kept, ARRAY[v_key], to_jsonb((v_kept ->> v_key)::integer - 1))::text, true);
  ELSIF (TG_OP = 'INSERT' OR NEW.unit IS DISTINCT FROM OLD.unit) AND v_unit ~ '/|(^| )per( |$)' THEN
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
BEGIN
  IF (SELECT count(*) FROM (VALUES
        ('public._check_duplicate_receipt_20261213(uuid,text[],bigint,text,uuid,text,text,jsonb)', '760de195ab69790ae515e4e090065dc8', false),
        ('public._start_job_replay_impl_20261015(uuid,uuid,text)', 'c6c8f8bdfa6df84d2b37d1c660e382e8', true),
        ('public._job_chemical_unit_convertible()', '03bc7e8d81db29da252f3c450ebbb7d3', true)) AS e(sig, body_md5, secdef)
        JOIN pg_proc p ON p.oid = to_regprocedure(e.sig) AND md5(replace(p.prosrc, chr(13), '')) = e.body_md5
         AND p.prosecdef = e.secdef AND pg_get_userbyid(p.proowner) = 'postgres' AND p.proacl::text = '{postgres=X/postgres}') <> 3 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_4_REVERSE_POSTFLIGHT: earlier bodies not restored';
  END IF;
END;
$postflight$;

DELETE FROM supabase_migrations.schema_migrations WHERE version = '20270429110000';
