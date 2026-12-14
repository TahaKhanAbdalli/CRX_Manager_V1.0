-- ============================================================================
-- 20270428100000_quote_expiry_own_season
-- A quote expires at the end of its own season (Mason 2026-12-10 on #3409).
-- STATUS: NOT APPLIED. Main restamps at merge time.
-- ============================================================================
-- WHY: a quote rolled over to a later season (season 2028 in December 2026) was sent with
--   expires_at = 9/30/2027, the end of the season the send falls in. expires_at is the booked-price
--   hold date: a blend-ticket or field-application invoice dated in the target season billed list
--   price, and the booking-expiry job could release the booking's holds before its need dates.
--   docs/manual/known-issues.d/2026-12-10-rollover-expiry-season.md;
--   contract docs/plans/2026-12-14-quote-expiry-own-season-CONTRACT.md.
--
-- WHAT: re-emits _create_quote_version_owner_impl (newest body 20261029100000, identical to
--   production 2026-12-13). One line changes: with no picked date, expires_at is the end of
--   GREATEST(quotes.season, today's season) (GREATEST skips a NULL season). A picked date still wins, and
--   a past picked date is still refused (QUOTE_EXPIRY_IN_PAST). Every other line is byte for byte
--   the current body (md5 pinned below).
--
-- NOT CHANGED: owner, SECURITY DEFINER, search_path, grants (EXECUTE postgres + service_role), the
--   public create_quote_version wrapper, save_quote, rollover, auto_expire_quotes. No rows change:
--   production has 0 quotes with a season (2026-12-13), and a sent quote keeps its expires_at until
--   its next send (20261027040000).
--
-- APPLY: as ONE transaction (the migration runner, or psql -1 with ON_ERROR_STOP).
-- ROLLBACK: scripts/smoke/quote-expiry-own-season-reverse.sql (one transaction) restores the
--   20261029100000 body. Dates already stored stay (valid values).
-- ============================================================================

SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE quote_expiry_own_season_tx ON COMMIT DROP AS
SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
BEGIN
  -- Under autocommit the ON COMMIT DROP marker is already gone here: refuse before any change.
  IF to_regclass('pg_temp.quote_expiry_own_season_tx') IS NULL
     OR (SELECT transaction_id FROM pg_temp.quote_expiry_own_season_tx)
          IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'QUOTE_EXPIRY_OWN_SEASON_NOT_IN_TRANSACTION: apply this file as one transaction';
  END IF;

  IF to_regprocedure('public.compute_season(date)') IS NULL
     OR to_regprocedure('public.season_end_date(integer)') IS NULL THEN
    RAISE EXCEPTION 'PREFLIGHT: season helpers compute_season(date) / season_end_date(integer) missing';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.quotes'::regclass
                  AND attname = 'season' AND atttypid = 'integer'::regtype AND NOT attisdropped) THEN
    RAISE EXCEPTION 'PREFLIGHT: quotes.season (integer) missing';
  END IF;

  -- The re-emitted function, pinned to its current body, owner, mode, search_path and EXECUTE grants.
  IF EXISTS (
    SELECT 1
      FROM (VALUES
        ('_create_quote_version_owner_impl', 'public._create_quote_version_owner_impl(uuid,uuid,text,text)',
          '595999efb59402a23a4273beb30b42be', ARRAY['postgres', 'service_role'])
      ) AS pin(fn, sig, body_md5, execs)
      LEFT JOIN pg_proc p ON p.oid = to_regprocedure(pin.sig)
     WHERE p.oid IS NULL
        OR (SELECT count(*) FROM pg_proc o
             WHERE o.pronamespace = 'public'::regnamespace AND o.proname = pin.fn) <> 1
        OR md5(replace(p.prosrc, chr(13), '')) IS DISTINCT FROM pin.body_md5
        OR p.proowner <> 'postgres'::regrole
        OR NOT p.prosecdef
        OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
        OR ARRAY(SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                   FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE' ORDER BY 1)
           IS DISTINCT FROM pin.execs
  ) THEN
    RAISE EXCEPTION 'PREFLIGHT_QUOTE_FUNCTION_DRIFT: _create_quote_version_owner_impl differs from its pinned body, owner, mode, search_path or grants';
  END IF;
END
$preflight$;

CREATE OR REPLACE FUNCTION public._create_quote_version_owner_impl(p_quote_id uuid, p_performed_by uuid, p_method text DEFAULT 'presented'::text, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid;
  v_quote quotes%ROWTYPE;
  v_version_number integer;
  v_snapshot jsonb;
  v_version_id uuid;
  v_today date;
BEGIN
  v_actor := auth.uid();
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN RAISE EXCEPTION 'ACTOR_MISMATCH'; END IF;
  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = v_actor AND is_active = true AND role IN ('admin', 'sales_rep')) THEN RAISE EXCEPTION 'INSUFFICIENT_ROLE'; END IF;

  IF p_idempotency_key IS NOT NULL THEN
    PERFORM 1 FROM idempotency_keys WHERE idempotency_key = p_idempotency_key AND operation = 'create_quote_version';
    IF FOUND THEN
      RETURN jsonb_build_object('status', 'duplicate', 'message', 'Already processed');
    END IF;
  END IF;

  SELECT * INTO v_quote FROM quotes WHERE id = p_quote_id AND deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quote not found: %', p_quote_id;
  END IF;

  SELECT COALESCE(MAX(version_number), 0) + 1 INTO v_version_number
  FROM quote_versions WHERE quote_id = p_quote_id;

  -- PRICE LOCK (20261027040000): only a send sets the expiry; editing a sent quote keeps it.
  -- SEASON END (20261029100000, Mason 2026-10-26/27): the date the rep picked, else the end of
  -- the season (Oct 1 - Sept 30) the send falls in (Chicago business day). valid_days no
  -- longer sets it.
  v_today := (now() AT TIME ZONE 'America/Chicago')::date;
  IF v_quote.chosen_expiry_date < v_today THEN
    RAISE EXCEPTION 'QUOTE_EXPIRY_IN_PAST: quote % expires on %, which has passed; pick a later date or season end',
      v_quote.quote_number, v_quote.chosen_expiry_date USING ERRCODE = 'P0001';
  END IF;
  -- OWN SEASON (20270428100000, Mason 2026-12-10): a quote with a later season (a rollover) runs to
  -- the end of that season; no season, or an earlier one, keeps the send's season.
  v_quote.expires_at := COALESCE(v_quote.chosen_expiry_date,
    season_end_date(GREATEST(v_quote.season, compute_season(v_today))));

  SELECT jsonb_build_object(
    'quote', jsonb_build_object(
      'quote_number', v_quote.quote_number,
      'customer_id', v_quote.customer_id,
      'tier', v_quote.tier,
      'status', v_quote.status,
      'total_price', v_quote.total_price,
      'total_cost', v_quote.total_cost,
      'total_profit', v_quote.total_profit,
      'total_margin_pct', v_quote.total_margin_pct,
      'valid_days', v_quote.valid_days,
      'expires_at', v_quote.expires_at,
      'header_notes', v_quote.header_notes,
      'footer_notes', v_quote.footer_notes,
      'is_planned', v_quote.is_planned,
      'commission_split', v_quote.commission_split
    ),
    'sections', (
      SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
          'section_name', qs.section_name,
          'sort_order', qs.sort_order,
          'section_notes', qs.section_notes,
          'section_header_notes', qs.section_header_notes,
          'needed_by_date', qs.needed_by_date,
          'field_id', qs.field_id,
          'items', (
            SELECT COALESCE(jsonb_agg(
              jsonb_build_object(
                -- PRICE LOCK: the sent version is the price authority, matched line by line.
                'quote_item_id', qi.id,
                'price_override', qi.price_override,
                'product_id', qi.product_id,
                'product_name', p.product_name,
                'sku', p.sku,
                'sort_order', qi.sort_order,
                'notes', qi.notes,
                'price_per_unit', qi.price_per_unit,
                'current_cost', qi.current_cost,
                'suggested_rate', qi.suggested_rate,
                'actual_rate', qi.actual_rate,
                'rate_unit', qi.rate_unit,
                'oz_per_acre', qi.oz_per_acre,
                'price_per_acre', qi.price_per_acre,
                'acres', qi.acres,
                'total_units_needed', qi.total_units_needed,
                'unit_size', qi.unit_size,
                'profit', qi.profit,
                'total_price', qi.total_price,
                'net_margin', qi.net_margin,
                'calc_mode', qi.calc_mode,
                'price_unit', qi.price_unit
              ) ORDER BY qi.sort_order
            ), '[]'::jsonb)
            FROM quote_items qi
            JOIN products p ON p.id = qi.product_id
            WHERE qi.section_id = qs.id
          )
        ) ORDER BY qs.sort_order
      ), '[]'::jsonb)
      FROM quote_sections qs
      WHERE qs.quote_id = p_quote_id
    )
  ) INTO v_snapshot;

  INSERT INTO quote_versions (quote_id, version_number, sent_by, sent_at, sent_method, snapshot_data)
  VALUES (p_quote_id, v_version_number, v_actor, now(), p_method, v_snapshot)
  RETURNING id INTO v_version_id;

  UPDATE quotes SET status = 'sent', sent_at = now(), expires_at = v_quote.expires_at, updated_at = now()
  WHERE id = p_quote_id;

  IF p_idempotency_key IS NOT NULL THEN
    INSERT INTO idempotency_keys (idempotency_key, operation, result)
    VALUES (p_idempotency_key, 'create_quote_version', to_jsonb(v_version_id))
    ON CONFLICT (idempotency_key) DO NOTHING;
  END IF;

  RETURN jsonb_build_object(
    'status', 'created',
    'version_id', v_version_id,
    'version_number', v_version_number
  );
END;
$function$;

-- Unchanged grants, restated so the file shows them.
REVOKE ALL ON FUNCTION public._create_quote_version_owner_impl(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._create_quote_version_owner_impl(uuid, uuid, text, text) TO service_role;

DO $postflight$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_proc p
     WHERE p.oid = to_regprocedure('public._create_quote_version_owner_impl(uuid,uuid,text,text)')
       AND (p.proowner <> 'postgres'::regrole OR NOT p.prosecdef
            OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
            OR ARRAY(SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                       FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE' ORDER BY 1)
               IS DISTINCT FROM ARRAY['postgres', 'service_role']
            OR md5(replace(p.prosrc, chr(13), '')) <> '2bdc517b52fcc63ac6c626449aafd43f')
  ) OR to_regprocedure('public._create_quote_version_owner_impl(uuid,uuid,text,text)') IS NULL THEN
    RAISE EXCEPTION 'QUOTE_EXPIRY_OWN_SEASON_POSTFLIGHT: the send step is not the new body with unchanged owner, mode, search_path and grants';
  END IF;
END
$postflight$;
