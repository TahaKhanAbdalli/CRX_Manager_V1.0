-- Reverse of 20270429090000_release_apply_review_fixes_2: restores the receipt lookup from 20270429020000 (unkeyed
-- Record Anyway token) and the per-acre trigger from 20270428230900, removes the receipt lock triggers, the conversion
-- factor CHECK and the private confirmation key table. Removing the key table loses only the random key, which nothing
-- else uses; Record Anyway tokens issued before the reverse stop matching and the screen simply asks again.
-- Run in one transaction (psql -1) as postgres or a role allowed to give the functions to postgres, only while the preflight matches.
SET LOCAL lock_timeout = '5s';
DO $preflight$
BEGIN
  IF (SELECT count(*) FROM pg_proc p
       WHERE (p.oid = to_regprocedure('public._check_duplicate_receipt_20261213(uuid,text[],bigint,text,uuid,text,text,jsonb)')
              AND md5(replace(p.prosrc, chr(13), '')) = '1815453a4633b2065cdf13e42f936004')
          OR (p.oid = to_regprocedure('public._quote_item_per_acre_from_rate_20270428()')
              AND md5(replace(p.prosrc, chr(13), '')) = 'e8a6feb40569ce6dbdbf008a61277086')
          OR (p.oid = to_regprocedure('public._lock_receipt_customer_20261215()')
              AND md5(replace(p.prosrc, chr(13), '')) = '989174b64a761fcd7fa3794aceabef25')) <> 3
     OR to_regclass('crx_private.receipt_confirmation_key_20261215') IS NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_2_REVERSE_PREFLIGHT: 20270429090000 is not in place as applied';
  END IF;
END;
$preflight$;

DROP TRIGGER a_lock_receipt_customer ON public.allocation_sets;
DROP TRIGGER a_lock_receipt_customer ON public.prepay_credits;
DROP TRIGGER a_lock_receipt_customer ON public.money_reversals;
DROP FUNCTION public._lock_receipt_customer_20261215();
ALTER TABLE public.unit_conversions DROP CONSTRAINT unit_conversions_factor_oz_finite;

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
ALTER FUNCTION public._check_duplicate_receipt_20261213(uuid, text[], bigint, text, uuid, text, text, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public._check_duplicate_receipt_20261213(uuid, text[], bigint, text, uuid, text, text, jsonb) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public._quote_item_per_acre_from_rate_20270428()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_stock text;
  v_rate text;
  v_rate_oz numeric;
  v_inv_oz numeric;
  v_rate_type text;
  v_inv_type text;
  v_counts boolean;
BEGIN
  IF COALESCE(NEW.calc_mode, 'rate_acres') <> 'units_direct' THEN
    RETURN NEW;
  END IF;

  NEW.oz_per_acre := NULL;
  NEW.price_per_acre := NULL;
  IF COALESCE(NEW.actual_rate, 0) <= 0 OR NEW.actual_rate IN ('NaN'::numeric, 'Infinity'::numeric) THEN
    RETURN NEW;
  END IF;

  -- Stock and rate unit as the screen reads them (quoteCalc stockUnitOf / rateUnitOf): seed and each
  -- count in their own inventory unit, and a blank seed/each rate unit is that unit.
  -- Surrounding whitespace of any kind is dropped, as JavaScript's trim() does (BTRIM drops spaces only).
  SELECT LOWER(regexp_replace(CASE WHEN p.product_form IN ('seed', 'each') THEN p.inventory_unit
                                   ELSE COALESCE(NULLIF(p.inventory_unit, ''), p.unit_size) END, '^\s+|\s+$', '', 'g')),
         LOWER(regexp_replace(CASE WHEN p.product_form IN ('seed', 'each')
                                        AND NULLIF(regexp_replace(NEW.rate_unit, '^\s+|\s+$', '', 'g'), '') IS NULL
                                   THEN p.inventory_unit ELSE NEW.rate_unit END, '^\s+|\s+$', '', 'g')),
         p.product_form IN ('seed', 'each')
    INTO v_stock, v_rate, v_counts
    FROM public.products p
   WHERE p.id = NEW.product_id;

  IF NULLIF(v_stock, '') IS NULL OR NULLIF(v_rate, '') IS NULL THEN
    RETURN NEW;
  END IF;

  -- Never the fallback factor 1 for an unknown unit: blank instead (Luna, 2026-12-14). The same unit on
  -- both sides needs no conversion, but an unknown unit gets the stand-in factor 1 only on seed and each
  -- lines, which count in their own unit (Sol).
  -- A liquid rate never converts to a dry stock unit or back (Luna round 2).
  SELECT factor_oz, unit_type INTO v_inv_oz, v_inv_type FROM public.unit_conversions
   WHERE LOWER(unit) = v_stock AND factor_oz > 0 ORDER BY unit LIMIT 1;
  IF v_rate = v_stock THEN
    v_inv_oz := COALESCE(v_inv_oz, CASE WHEN v_counts THEN 1 END);
    IF v_inv_oz IS NULL THEN
      RETURN NEW;
    END IF;
    v_rate_oz := v_inv_oz;
  ELSE
    SELECT factor_oz, unit_type INTO v_rate_oz, v_rate_type FROM public.unit_conversions
     WHERE LOWER(unit) = v_rate AND factor_oz > 0 ORDER BY unit LIMIT 1;
    -- Except a plain "oz" rate on dry stock, which means weight ounces (KI-114; rate x acres lines use it).
    IF v_rate_oz IS NULL OR v_inv_oz IS NULL
       OR (v_rate_type IS DISTINCT FROM v_inv_type AND NOT (v_rate = 'oz' AND v_inv_type = 'dry')) THEN
      RETURN NEW;
    END IF;
  END IF;

  NEW.oz_per_acre := ROUND(NEW.actual_rate * v_rate_oz, 2);
  NEW.price_per_acre := ROUND(COALESCE(NEW.price_per_unit, 0) * (NEW.actual_rate * v_rate_oz / v_inv_oz), 2);
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public._quote_item_per_acre_from_rate_20270428() FROM PUBLIC, anon, authenticated, service_role;

DROP TABLE crx_private.receipt_confirmation_key_20261215;
DROP SCHEMA crx_private;

DO $postflight$
BEGIN
  IF (SELECT count(*) FROM pg_proc p
       WHERE (p.oid = to_regprocedure('public._check_duplicate_receipt_20261213(uuid,text[],bigint,text,uuid,text,text,jsonb)')
              AND md5(replace(p.prosrc, chr(13), '')) = 'db7df652e17868d70eb636dd971c63fe')
          OR (p.oid = to_regprocedure('public._quote_item_per_acre_from_rate_20270428()')
              AND md5(replace(p.prosrc, chr(13), '')) = '1072b87218ab92473d040cbd864551c9')) <> 2
     OR to_regprocedure('public._lock_receipt_customer_20261215()') IS NOT NULL
     OR to_regnamespace('crx_private') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'a_lock_receipt_customer')
     OR EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'unit_conversions_factor_oz_finite') THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_2_REVERSE_POSTFLIGHT: earlier definitions not restored';
  END IF;
END;
$postflight$;
