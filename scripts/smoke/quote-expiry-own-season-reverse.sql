-- Rollback for 20270428100000_quote_expiry_own_season. Run as ONE transaction (psql -1).
-- Restores the 20261029100000 body of _create_quote_version_owner_impl byte for byte (md5 checked
-- at the end): with no picked date, a send expires at the end of the season the send falls in.
-- Expiry dates stored meanwhile stay (valid values). Deletes nothing.
SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE quote_expiry_own_season_reverse_tx ON COMMIT DROP AS
SELECT pg_current_xact_id()::text AS transaction_id;

DO $pre$
BEGIN
  IF to_regclass('pg_temp.quote_expiry_own_season_reverse_tx') IS NULL
     OR (SELECT transaction_id FROM pg_temp.quote_expiry_own_season_reverse_tx)
          IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'QUOTE_EXPIRY_OWN_SEASON_REVERSE: run this file as one transaction (psql -1)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
                  WHERE p.oid = to_regprocedure('public._create_quote_version_owner_impl(uuid,uuid,text,text)')
                    AND md5(replace(p.prosrc, chr(13), '')) = '2bdc517b52fcc63ac6c626449aafd43f')
     OR (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = '_create_quote_version_owner_impl') <> 1 THEN
    RAISE EXCEPTION 'QUOTE_EXPIRY_OWN_SEASON_REVERSE: the migration''s body is not in place (not applied, or already rolled back)';
  END IF;
END
$pre$;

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
  v_quote.expires_at := COALESCE(v_quote.chosen_expiry_date, season_end_date(compute_season(v_today)));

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
            OR md5(replace(p.prosrc, chr(13), '')) <> '595999efb59402a23a4273beb30b42be')
  ) OR to_regprocedure('public._create_quote_version_owner_impl(uuid,uuid,text,text)') IS NULL THEN
    RAISE EXCEPTION 'QUOTE_EXPIRY_OWN_SEASON_REVERSE: the send step is not the 20261029100000 body with unchanged owner, mode, search_path and grants';
  END IF;
END
$postflight$;
