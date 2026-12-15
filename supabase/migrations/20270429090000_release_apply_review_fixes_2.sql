-- Written 2026-12-15. Apply status is tracked in docs/reference/migrations.d/.
-- Release v0.5.0 combined live-apply review, round 2 (rls-security-reviewer), three HIGH findings:
--   H1: the Record Anyway token was an unkeyed SHA-256 a caller could compute without seeing the warning. It is now an
--       HMAC keyed by a server-only secret (new private one-row table, RLS on, no API access), so only a warning from
--       this database carries a valid token. Same inputs, same flow: the screens pass the token back unchanged.
--   H2: edits, voids and returns that change what a duplicate lookup matches did not take the per-customer receipt lock
--       both receipt writers take. A trigger now takes that same lock on any such change to allocation_sets,
--       prepay_credits and money_reversals, so they serialize with receipt creation.
--   H3: a NaN or Infinity conversion factor (or price) could still reach a stored per-acre figure. unit_conversions
--       now refuses a non-finite or negative factor_oz, and the per-acre trigger blanks any non-finite result.
-- Live on 2026-12-15: 14 conversion rows (0 non-finite, 0 non-positive), 0 allocation sets, 0 prepay credits, 0 reversals.
-- Apply after 20270429020000 in one transaction.
-- Rollback: scripts/smoke/release-apply-review-fixes-2-reverse.sql.
SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE release_apply_review_fixes_2_tx ON COMMIT DROP AS SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
DECLARE
  v_bad text;
BEGIN
  IF to_regclass('pg_temp.release_apply_review_fixes_2_tx') IS NULL
     OR (SELECT transaction_id FROM pg_temp.release_apply_review_fixes_2_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_2_PREFLIGHT: run as one transaction';
  END IF;
  SELECT string_agg(e.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public._check_duplicate_receipt_20261213(uuid,text[],bigint,text,uuid,text,text,jsonb)', 'db7df652e17868d70eb636dd971c63fe', false, '{postgres=X/postgres}'),
      ('public._quote_item_per_acre_from_rate_20270428()', '1072b87218ab92473d040cbd864551c9', false, '{postgres=X/postgres}')
    ) AS e(sig, body_md5, secdef, acl)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
   WHERE p.oid IS NULL
      OR md5(replace(p.prosrc, chr(13), '')) <> e.body_md5
      OR pg_get_userbyid(p.proowner) <> 'postgres' OR p.prosecdef IS DISTINCT FROM e.secdef
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
      OR p.proacl::text IS DISTINCT FROM e.acl;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_2_PREFLIGHT: body, owner, search_path or grants wrong for: %', v_bad;
  END IF;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = '_check_duplicate_receipt_20261213') <> 1 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_2_PREFLIGHT: wrong overload set';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger
                  WHERE tgrelid = 'public.quote_items'::regclass
                    AND tgname = 'trigger_d_quote_item_per_acre_from_rate'
                    AND tgfoid = 'public._quote_item_per_acre_from_rate_20270428()'::regprocedure
                    AND tgtype = 23 AND tgenabled = 'O' AND tgattr::text = '' AND tgqual IS NULL) THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_2_PREFLIGHT: unexpected quote item per-acre trigger';
  END IF;
  IF to_regnamespace('crx_private') IS NOT NULL
     OR to_regprocedure('public._lock_receipt_customer_20261215()') IS NOT NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_2_PREFLIGHT: already applied';
  END IF;
  IF EXISTS (SELECT 1 FROM public.unit_conversions
              WHERE factor_oz < 0 OR factor_oz IN ('NaN'::numeric, 'Infinity'::numeric)) THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_2_PREFLIGHT: a unit conversion has a negative or non-finite factor';
  END IF;
END;
$preflight$;

-- H1: the server-only secret. One row, no API role can read it; the receipt writers run as postgres. It lives in its own
-- schema, not public, so routines that copy every public table (run_weekly_db_backup into the admin-readable
-- backup_snapshots) never copy it, and PostgREST never exposes it (Codex review, PR #4004).
CREATE SCHEMA crx_private AUTHORIZATION postgres;
REVOKE ALL ON SCHEMA crx_private FROM PUBLIC, anon, authenticated, service_role;
CREATE TABLE crx_private.receipt_confirmation_key_20261215 (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  key bytea NOT NULL CHECK (octet_length(key) = 32)
);
ALTER TABLE crx_private.receipt_confirmation_key_20261215 OWNER TO postgres;
ALTER TABLE crx_private.receipt_confirmation_key_20261215 ENABLE ROW LEVEL SECURITY;
CREATE POLICY receipt_confirmation_key_no_api_access ON crx_private.receipt_confirmation_key_20261215
  AS RESTRICTIVE FOR ALL TO PUBLIC USING (false) WITH CHECK (false);
REVOKE ALL ON TABLE crx_private.receipt_confirmation_key_20261215 FROM PUBLIC, anon, authenticated, service_role;
INSERT INTO crx_private.receipt_confirmation_key_20261215 (key) VALUES (extensions.gen_random_bytes(32));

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
  -- Keyed by a server-only secret, so only a warning from this database can carry a valid token (v0.5.0 apply review 2, H1).
  v_token := encode(extensions.hmac(convert_to(jsonb_build_array(
    p_actor, p_kind, p_idempotency_key, p_customer_id, p_total_cents, p_refs, p_request, v_all)::text, 'UTF8'),
    (SELECT k.key FROM crx_private.receipt_confirmation_key_20261215 k WHERE k.id), 'sha256'), 'hex');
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

-- H2: the same per-customer lock allocate_payment and create_prepay_check_splits take before their lookup.
CREATE FUNCTION public._lock_receipt_customer_20261215()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_old uuid;
  v_new uuid;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN v_old := OLD.customer_id; END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN v_new := NEW.customer_id; END IF;
  -- Lowest id first, so two customers' locks are always taken in the same order.
  IF v_old IS NOT NULL AND (v_new IS NULL OR v_old::text <= v_new::text) THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('crx.receipt_customer:' || v_old::text, 0));
  END IF;
  IF v_new IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('crx.receipt_customer:' || v_new::text, 0));
  END IF;
  IF v_old IS NOT NULL AND v_new IS NOT NULL AND v_old::text > v_new::text THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('crx.receipt_customer:' || v_old::text, 0));
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$function$;
ALTER FUNCTION public._lock_receipt_customer_20261215() OWNER TO postgres;
REVOKE ALL ON FUNCTION public._lock_receipt_customer_20261215() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER a_lock_receipt_customer
  BEFORE UPDATE OF customer_id, entity_type, is_active, total_payment_cents, total_allocated_cents, payment_method,
                   reference_number, check_number, payment_date OR DELETE ON public.allocation_sets
  FOR EACH ROW EXECUTE FUNCTION public._lock_receipt_customer_20261215();
CREATE TRIGGER a_lock_receipt_customer
  BEFORE UPDATE OF customer_id, original_amount_cents, reference_number, source_reference, source_type, allocation_set_id
                OR DELETE ON public.prepay_credits
  FOR EACH ROW EXECUTE FUNCTION public._lock_receipt_customer_20261215();
CREATE TRIGGER a_lock_receipt_customer
  BEFORE INSERT ON public.money_reversals
  FOR EACH ROW EXECUTE FUNCTION public._lock_receipt_customer_20261215();

-- H3: finite, non-negative conversion factors (0 stays the column default and is already skipped as no factor).
ALTER TABLE public.unit_conversions
  ADD CONSTRAINT unit_conversions_factor_oz_finite
  CHECK (factor_oz >= 0 AND factor_oz NOT IN ('NaN'::numeric, 'Infinity'::numeric));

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
  -- A non-finite factor or price never reaches a stored figure (v0.5.0 apply review 2, H3).
  IF NEW.oz_per_acre IN ('NaN'::numeric, 'Infinity'::numeric, '-Infinity'::numeric)
     OR NEW.price_per_acre IN ('NaN'::numeric, 'Infinity'::numeric, '-Infinity'::numeric) THEN
    NEW.oz_per_acre := NULL;
    NEW.price_per_acre := NULL;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public._quote_item_per_acre_from_rate_20270428() FROM PUBLIC, anon, authenticated, service_role;

DO $postflight$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(e.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public._check_duplicate_receipt_20261213(uuid,text[],bigint,text,uuid,text,text,jsonb)', '1815453a4633b2065cdf13e42f936004', false, '{postgres=X/postgres}'),
      ('public._quote_item_per_acre_from_rate_20270428()', 'e8a6feb40569ce6dbdbf008a61277086', false, '{postgres=X/postgres}'),
      ('public._lock_receipt_customer_20261215()', '989174b64a761fcd7fa3794aceabef25', false, '{postgres=X/postgres}')
    ) AS e(sig, body_md5, secdef, acl)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
   WHERE p.oid IS NULL
      OR md5(replace(p.prosrc, chr(13), '')) <> e.body_md5
      OR pg_get_userbyid(p.proowner) <> 'postgres' OR p.prosecdef IS DISTINCT FROM e.secdef
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
      OR p.proacl::text IS DISTINCT FROM e.acl;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_2_POSTFLIGHT: body, owner, search_path or grants wrong for: %', v_bad;
  END IF;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = '_check_duplicate_receipt_20261213') <> 1 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_2_POSTFLIGHT: wrong overload set';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger
                  WHERE tgrelid = 'public.quote_items'::regclass
                    AND tgname = 'trigger_d_quote_item_per_acre_from_rate'
                    AND tgfoid = 'public._quote_item_per_acre_from_rate_20270428()'::regprocedure
                    AND tgtype = 23 AND tgenabled = 'O' AND tgattr::text = '' AND tgqual IS NULL) THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_2_POSTFLIGHT: unexpected quote item per-acre trigger';
  END IF;
  IF (SELECT count(*) FROM crx_private.receipt_confirmation_key_20261215 WHERE id AND octet_length(key) = 32) <> 1
     OR NOT (SELECT relrowsecurity AND pg_get_userbyid(relowner) = 'postgres' FROM pg_class WHERE oid = 'crx_private.receipt_confirmation_key_20261215'::regclass)
     OR has_table_privilege('anon', 'crx_private.receipt_confirmation_key_20261215', 'SELECT')
     OR has_table_privilege('authenticated', 'crx_private.receipt_confirmation_key_20261215', 'SELECT')
     OR has_table_privilege('service_role', 'crx_private.receipt_confirmation_key_20261215', 'SELECT')
     OR (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'crx_private') IS DISTINCT FROM 'postgres'
     OR has_schema_privilege('anon', 'crx_private', 'USAGE')
     OR has_schema_privilege('authenticated', 'crx_private', 'USAGE')
     OR has_schema_privilege('service_role', 'crx_private', 'USAGE')
     OR EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'receipt_confirmation_key%') THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_2_POSTFLIGHT: confirmation key table missing, exposed or without RLS';
  END IF;
  IF (SELECT count(*) FROM pg_trigger
       WHERE tgname = 'a_lock_receipt_customer' AND tgenabled = 'O'
         AND tgfoid = 'public._lock_receipt_customer_20261215()'::regprocedure
         AND tgrelid IN ('public.allocation_sets'::regclass, 'public.prepay_credits'::regclass, 'public.money_reversals'::regclass)) <> 3 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_2_POSTFLIGHT: receipt lock triggers missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.unit_conversions'::regclass
                    AND conname = 'unit_conversions_factor_oz_finite' AND convalidated) THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_2_POSTFLIGHT: conversion factor constraint missing';
  END IF;
END;
$postflight$;
