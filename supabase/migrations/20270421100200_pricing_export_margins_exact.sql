-- Pricing workbook export says when its margin text is exact (#2599, Sol MED on #2540).
-- Record: docs/reference/migrations.d/20270421100200_pricing_export_margins_exact.md
-- WHAT: re-creates create_pricing_workbook_export from 20260722091359 with one added output field per row,
-- current_margins_exact: true when each non-null tier margin, as a percent, has at most 8 decimals, so the sheet's
-- margin text (_format_pricing_margin_percent rounds to 8) re-uploads as exactly the stored margin. The screen pre-fills
-- pricing_mode = margin_driven only when this is true. Strict on purpose: even a float leftover such as
-- 0.35000000000000003 can move a re-derived price by a cent at a half-cent tie (live 2026-12-09: 266 of 784 active
-- products carry such digits and keep a blank mode). Same signature, owner, grants; no rows written; every other output
-- byte unchanged.
-- ROLLBACK (its own reviewed forward migration): CREATE OR REPLACE with the 20260722091359 body.
SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF (SELECT md5(replace(p.prosrc, chr(13), '')) FROM pg_catalog.pg_proc p
       WHERE p.oid = pg_catalog.to_regprocedure('public.create_pricing_workbook_export(uuid[], uuid, text)'))
     IS DISTINCT FROM '27de84e2d5dff347156bbb797329a5e8' THEN
    RAISE EXCEPTION 'PRICING_EXPORT_EXACT_PREFLIGHT: create_pricing_workbook_export is not the 20260722091359 body';
  END IF;
END $preflight$;

CREATE OR REPLACE FUNCTION public.create_pricing_workbook_export(
  p_product_ids uuid[] DEFAULT NULL,
  p_performed_by uuid DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_existing jsonb;
  v_request_fp text;
  v_export public.pricing_workbook_exports%ROWTYPE;
  v_export_id uuid;
  v_manifest_fp text;
  v_row_count integer;
  v_result jsonb;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS DISTINCT FROM v_actor THEN RAISE EXCEPTION 'ACTOR_MISMATCH'; END IF;
  IF NOT public.is_admin() THEN RAISE EXCEPTION 'ADMIN_REQUIRED'; END IF;
  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = '' THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED';
  END IF;

  v_request_fp := md5(jsonb_build_object(
    'actor_id', v_actor,
    'format_version', 'crx-product-pricing-phase2-v2',
    'product_ids', COALESCE(to_jsonb(p_product_ids), 'null'::jsonb)
  )::text);
  v_existing := public.check_idempotency(
    p_idempotency_key, 'create_pricing_workbook_export'
  );
  IF v_existing IS NOT NULL THEN
    IF v_existing->>'actor_id' IS DISTINCT FROM v_actor::text
       OR v_existing->>'request_fingerprint' IS DISTINCT FROM v_request_fp THEN
      RAISE EXCEPTION 'IDEMPOTENCY_PAYLOAD_MISMATCH';
    END IF;
    RETURN v_existing->'response';
  END IF;

  SELECT * INTO v_export
  FROM public.pricing_workbook_exports e
  WHERE e.idempotency_key = p_idempotency_key
  FOR UPDATE;
  IF FOUND THEN
    IF v_export.created_by IS DISTINCT FROM v_actor
       OR v_export.request_fingerprint IS DISTINCT FROM v_request_fp
       OR v_export.format_version IS DISTINCT FROM
          'crx-product-pricing-phase2-v2' THEN
      RAISE EXCEPTION 'IDEMPOTENCY_PAYLOAD_MISMATCH';
    END IF;

    SELECT jsonb_build_object(
      'export_id', e.id,
      'format_version', e.format_version,
      'manifest_fingerprint', e.manifest_fingerprint,
      'expires_at', e.expires_at,
      'rows', (
        SELECT jsonb_agg(jsonb_build_object(
          'product_id', r.product_id,
          'sku', COALESCE(r.sku_snapshot, ''),
          'product_name', r.product_name_snapshot,
          'category', COALESCE(r.category_snapshot, ''),
          'container_size', COALESCE(r.container_size_snapshot, ''),
          'unit_size', COALESCE(r.unit_size_snapshot, ''),
          'inventory_unit', COALESCE(r.inventory_unit_snapshot, ''),
          'identity_fingerprint', r.identity_fingerprint,
          'row_token', r.row_token,
          'row_version', r.row_version,
          'current_cost', COALESCE(public._format_pricing_dollars(r.current_cost_cents), ''),
          'current_tier1_margin_percent', COALESCE(public._format_pricing_margin_percent(r.current_tier1_margin), ''),
          'current_tier1_price', COALESCE(public._format_pricing_dollars(r.current_tier1_price_cents), ''),
          'current_tier2_margin_percent', COALESCE(public._format_pricing_margin_percent(r.current_tier2_margin), ''),
          'current_tier2_price', COALESCE(public._format_pricing_dollars(r.current_tier2_price_cents), ''),
          'current_tier3_margin_percent', COALESCE(public._format_pricing_margin_percent(r.current_tier3_margin), ''),
          'current_tier3_price', COALESCE(public._format_pricing_dollars(r.current_tier3_price_cents), ''),
          'current_margins_exact', (
            (r.current_tier1_margin IS NULL OR round(r.current_tier1_margin * 100, 8) = r.current_tier1_margin * 100)
            AND (r.current_tier2_margin IS NULL OR round(r.current_tier2_margin * 100, 8) = r.current_tier2_margin * 100)
            AND (r.current_tier3_margin IS NULL OR round(r.current_tier3_margin * 100, 8) = r.current_tier3_margin * 100)),
          'suggested_rate', COALESCE(r.suggested_rate_snapshot, ''),
          'rate_per_acre', COALESCE(r.rate_per_acre_snapshot::text, ''),
          'rate_unit', COALESCE(r.rate_unit_snapshot, ''),
          'use_timing', COALESCE(r.use_timing_snapshot, ''),
          'internal_notes', COALESCE(r.internal_notes_snapshot, ''),
          'quoting_notes', COALESCE(r.quoting_notes_snapshot, '')
        ) ORDER BY r.product_id)
        FROM public.pricing_workbook_export_rows r
        WHERE r.export_id = e.id
      )
    ) INTO v_result
    FROM public.pricing_workbook_exports e
    WHERE e.id = v_export.id;
    RETURN v_result;
  END IF;

  IF p_product_ids IS NOT NULL AND (
    cardinality(p_product_ids) = 0
    OR cardinality(p_product_ids) <>
       (SELECT count(DISTINCT x) FROM unnest(p_product_ids) x)
  ) THEN
    RAISE EXCEPTION 'EXPORT_PRODUCT_IDS_INVALID';
  END IF;

  INSERT INTO public.pricing_workbook_exports(
    created_by, request_fingerprint, manifest_fingerprint,
    idempotency_key, row_count, format_version
  ) VALUES (
    v_actor, v_request_fp, 'pending', p_idempotency_key, 1,
    'crx-product-pricing-phase2-v2'
  ) RETURNING id INTO v_export_id;

  INSERT INTO public.pricing_workbook_export_rows(
    export_id, product_id, sku_snapshot, product_name_snapshot,
    category_snapshot, container_size_snapshot, unit_size_snapshot,
    inventory_unit_snapshot, identity_fingerprint, row_token, row_version,
    current_cost_cents,
    current_tier1_margin, current_tier1_price_cents,
    current_tier2_margin, current_tier2_price_cents,
    current_tier3_margin, current_tier3_price_cents,
    suggested_rate_snapshot, rate_per_acre_snapshot, rate_unit_snapshot,
    use_timing_snapshot, internal_notes_snapshot, quoting_notes_snapshot
  )
  WITH export_products AS (
    SELECT
      p.id, p.sku, p.product_name, p.category,
      p.container_size::text AS container_size_text,
      p.unit_size, p.inventory_unit, p.pricing_version,
      p.suggested_rate, p.rate_per_acre, p.rate_unit,
      p.use_timing, p.internal_notes, p.quoting_notes,
      md5(jsonb_build_object(
        'product_id', p.id,
        'sku', COALESCE(p.sku, ''),
        'product_name', p.product_name,
        'category', COALESCE(p.category, ''),
        'container_size', COALESCE(p.container_size::text, ''),
        'unit_size', COALESCE(p.unit_size, ''),
        'inventory_unit', COALESCE(p.inventory_unit, '')
      )::text) AS identity_fp,
      CASE WHEN p.current_cost IS NULL THEN NULL
        ELSE round(p.current_cost * 100)::bigint END AS cost_cents,
      p.tier1_margin,
      CASE WHEN p.tier1_price IS NULL THEN NULL
        ELSE round(p.tier1_price * 100)::bigint END AS tier1_price_cents,
      p.tier2_margin,
      CASE WHEN p.tier2_price IS NULL THEN NULL
        ELSE round(p.tier2_price * 100)::bigint END AS tier2_price_cents,
      p.tier3_margin,
      CASE WHEN p.tier3_price IS NULL THEN NULL
        ELSE round(p.tier3_price * 100)::bigint END AS tier3_price_cents
    FROM public.products p
    WHERE p.is_active = true
      AND (p_product_ids IS NULL OR p.id = ANY(p_product_ids))
  ), tokenized AS (
    SELECT ep.*,
      md5(jsonb_build_object(
        'export_id', v_export_id,
        'format_version', 'crx-product-pricing-phase2-v2',
        'product_id', ep.id,
        'identity_fingerprint', ep.identity_fp,
        'row_version', ep.pricing_version,
        'current_cost_cents', ep.cost_cents,
        'current_tier1_margin', ep.tier1_margin,
        'current_tier1_price_cents', ep.tier1_price_cents,
        'current_tier2_margin', ep.tier2_margin,
        'current_tier2_price_cents', ep.tier2_price_cents,
        'current_tier3_margin', ep.tier3_margin,
        'current_tier3_price_cents', ep.tier3_price_cents,
        'suggested_rate', ep.suggested_rate,
        'rate_per_acre', ep.rate_per_acre,
        'rate_unit', ep.rate_unit,
        'use_timing', ep.use_timing,
        'internal_notes', ep.internal_notes,
        'quoting_notes', ep.quoting_notes
      )::text) AS token
    FROM export_products ep
  )
  SELECT
    v_export_id, ep.id, ep.sku, ep.product_name,
    ep.category, ep.container_size_text, ep.unit_size, ep.inventory_unit,
    ep.identity_fp, ep.token, ep.pricing_version, ep.cost_cents,
    ep.tier1_margin, ep.tier1_price_cents,
    ep.tier2_margin, ep.tier2_price_cents,
    ep.tier3_margin, ep.tier3_price_cents,
    ep.suggested_rate, ep.rate_per_acre, ep.rate_unit,
    ep.use_timing, ep.internal_notes, ep.quoting_notes
  FROM tokenized ep
  ORDER BY ep.id;

  GET DIAGNOSTICS v_row_count = ROW_COUNT;
  IF v_row_count = 0 THEN RAISE EXCEPTION 'EXPORT_HAS_NO_PRODUCTS'; END IF;
  IF p_product_ids IS NOT NULL
     AND v_row_count <> cardinality(p_product_ids) THEN
    RAISE EXCEPTION 'EXPORT_PRODUCT_NOT_FOUND_OR_INACTIVE';
  END IF;

  SELECT md5(string_agg(
    product_id::text || ':' || identity_fingerprint || ':' ||
      row_version::text || ':' || row_token,
    '|' ORDER BY product_id
  )) INTO v_manifest_fp
  FROM public.pricing_workbook_export_rows
  WHERE export_id = v_export_id;

  UPDATE public.pricing_workbook_exports
  SET row_count = v_row_count, manifest_fingerprint = v_manifest_fp
  WHERE id = v_export_id;

  SELECT jsonb_build_object(
    'export_id', e.id,
    'format_version', e.format_version,
    'manifest_fingerprint', e.manifest_fingerprint,
    'expires_at', e.expires_at,
    'rows', (
      SELECT jsonb_agg(jsonb_build_object(
        'product_id', r.product_id,
        'sku', COALESCE(r.sku_snapshot, ''),
        'product_name', r.product_name_snapshot,
        'category', COALESCE(r.category_snapshot, ''),
        'container_size', COALESCE(r.container_size_snapshot, ''),
        'unit_size', COALESCE(r.unit_size_snapshot, ''),
        'inventory_unit', COALESCE(r.inventory_unit_snapshot, ''),
        'identity_fingerprint', r.identity_fingerprint,
        'row_token', r.row_token,
        'row_version', r.row_version,
        'current_cost', COALESCE(public._format_pricing_dollars(r.current_cost_cents), ''),
        'current_tier1_margin_percent', COALESCE(public._format_pricing_margin_percent(r.current_tier1_margin), ''),
        'current_tier1_price', COALESCE(public._format_pricing_dollars(r.current_tier1_price_cents), ''),
        'current_tier2_margin_percent', COALESCE(public._format_pricing_margin_percent(r.current_tier2_margin), ''),
        'current_tier2_price', COALESCE(public._format_pricing_dollars(r.current_tier2_price_cents), ''),
        'current_tier3_margin_percent', COALESCE(public._format_pricing_margin_percent(r.current_tier3_margin), ''),
        'current_tier3_price', COALESCE(public._format_pricing_dollars(r.current_tier3_price_cents), ''),
        'current_margins_exact', (
            (r.current_tier1_margin IS NULL OR round(r.current_tier1_margin * 100, 8) = r.current_tier1_margin * 100)
            AND (r.current_tier2_margin IS NULL OR round(r.current_tier2_margin * 100, 8) = r.current_tier2_margin * 100)
            AND (r.current_tier3_margin IS NULL OR round(r.current_tier3_margin * 100, 8) = r.current_tier3_margin * 100)),
        'suggested_rate', COALESCE(r.suggested_rate_snapshot, ''),
        'rate_per_acre', COALESCE(r.rate_per_acre_snapshot::text, ''),
        'rate_unit', COALESCE(r.rate_unit_snapshot, ''),
        'use_timing', COALESCE(r.use_timing_snapshot, ''),
        'internal_notes', COALESCE(r.internal_notes_snapshot, ''),
        'quoting_notes', COALESCE(r.quoting_notes_snapshot, '')
      ) ORDER BY r.product_id)
      FROM public.pricing_workbook_export_rows r
      WHERE r.export_id = e.id
    )
  ) INTO v_result
  FROM public.pricing_workbook_exports e
  WHERE e.id = v_export_id;

  PERFORM public.save_idempotency(
    p_idempotency_key,
    'create_pricing_workbook_export',
    jsonb_build_object(
      'actor_id', v_actor,
      'request_fingerprint', v_request_fp,
      'response', v_result
    )
  );
  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.create_pricing_workbook_export(
  uuid[], uuid, text
) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.create_pricing_workbook_export(
  uuid[], uuid, text
) TO authenticated;

DO $postflight$
DECLARE
  v_fn regprocedure := pg_catalog.to_regprocedure('public.create_pricing_workbook_export(uuid[], uuid, text)');
BEGIN
  IF (SELECT count(*) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'create_pricing_workbook_export') <> 1 THEN
    RAISE EXCEPTION 'PRICING_EXPORT_EXACT_POSTFLIGHT: expected exactly one create_pricing_workbook_export';
  END IF;
  IF NOT (SELECT p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp']
            AND position('current_margins_exact' IN p.prosrc) > 0
          FROM pg_catalog.pg_proc p WHERE p.oid = v_fn) THEN
    RAISE EXCEPTION 'PRICING_EXPORT_EXACT_POSTFLIGHT: security definer, search_path or new field missing';
  END IF;
  IF has_function_privilege('anon', v_fn, 'EXECUTE')
     OR has_function_privilege('service_role', v_fn, 'EXECUTE')
     OR NOT has_function_privilege('authenticated', v_fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'PRICING_EXPORT_EXACT_POSTFLIGHT: grants changed';
  END IF;
END $postflight$;
