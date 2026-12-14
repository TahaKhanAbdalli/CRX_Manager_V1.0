-- Supplier evidence returns the approved package quantity and unit (#2561).
-- Record: docs/reference/migrations.d/20270422130000_supplier_evidence_package_quantity.md
-- WHAT: re-creates get_supplier_market_evidence from 20260720230000 with two added keys per supplier,
-- quoted_package_quantity (the same current observation's package_quantity as exact text) and quoted_price_unit (its
-- price_unit). When the pending row's unit matches, Supplier Pricing's 40% jump warning compares cost_cents x approved
-- quantity with approved cost x row quantity exactly, instead of inferring the approved package size from the rounded
-- cost per unit. Same signature, owner, grants; read only; no rows written.
-- ROLLBACK (its own reviewed forward migration): CREATE OR REPLACE with the 20260720230000 body.
SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF (SELECT md5(replace(p.prosrc, chr(13), '')) FROM pg_catalog.pg_proc p
       WHERE p.oid = pg_catalog.to_regprocedure('public.get_supplier_market_evidence(uuid[])'))
     IS DISTINCT FROM '8006a0cd5955c1e88c5a046d24e01c81' THEN
    RAISE EXCEPTION 'SUPPLIER_EVIDENCE_QTY_PREFLIGHT: get_supplier_market_evidence is not the 20260720230000 body';
  END IF;
END $preflight$;

CREATE OR REPLACE FUNCTION public.get_supplier_market_evidence(p_product_ids uuid[] DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_business_date date := (now() AT TIME ZONE 'America/Chicago')::date;
  v_result jsonb;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'ADMIN_REQUIRED';
  END IF;

  WITH latest AS (
    SELECT DISTINCT ON (o.product_supplier_link_id)
      o.product_id,
      o.vendor_id,
      o.product_supplier_link_id,
      o.cost_cents,
      o.package_quantity,
      o.price_unit,
      o.effective_from,
      o.observed_at,
      l.inventory_units_per_supplier_unit,
      l.comparison_status,
      v.name AS vendor_name,
      CASE
        WHEN l.comparison_status = 'comparable'
         AND l.inventory_units_per_supplier_unit > 0
        THEN round(o.cost_cents::numeric / o.package_quantity / l.inventory_units_per_supplier_unit)::bigint
        ELSE NULL
      END AS normalized_cost_cents
    FROM public.supplier_price_observations o
    JOIN public.product_supplier_links l ON l.id = o.product_supplier_link_id AND l.is_active
    JOIN public.vendors v ON v.id = o.vendor_id AND v.deleted_at IS NULL
    WHERE (p_product_ids IS NULL OR o.product_id = ANY(p_product_ids))
      AND o.effective_from <= v_business_date
      AND (o.effective_to IS NULL OR o.effective_to >= v_business_date)
      AND NOT EXISTS (
        SELECT 1
        FROM public.supplier_price_observations correction
        WHERE correction.supersedes_observation_id = o.id
      )
    ORDER BY o.product_supplier_link_id, o.effective_from DESC, o.observed_at DESC, o.id DESC
  ), ranked AS (
    SELECT latest.*,
      dense_rank() OVER (
        PARTITION BY product_id
        ORDER BY normalized_cost_cents ASC NULLS LAST, effective_from DESC
      ) AS price_rank
    FROM latest
  ), product_summary AS (
    SELECT
      product_id,
      count(*)::integer AS supplier_quote_count,
      count(*) FILTER (WHERE normalized_cost_cents IS NOT NULL)::integer AS comparable_quote_count,
      min(normalized_cost_cents) AS replacement_cost_cents,
      max(effective_from) FILTER (WHERE normalized_cost_cents IS NOT NULL AND price_rank = 1) AS replacement_cost_as_of,
      min(vendor_name) FILTER (WHERE normalized_cost_cents IS NOT NULL AND price_rank = 1) AS best_supplier,
      jsonb_agg(jsonb_build_object(
        'vendor_id', vendor_id,
        'vendor_name', vendor_name,
        'product_supplier_link_id', product_supplier_link_id,
        'quoted_package_cost_cents', cost_cents,
        'quoted_package_quantity', package_quantity::text,
        'quoted_price_unit', price_unit,
        'normalized_cost_cents', normalized_cost_cents,
        'effective_from', effective_from,
        'comparison_status', CASE WHEN normalized_cost_cents IS NULL THEN 'cannot_compare' ELSE 'comparable' END,
        'is_best_comparable', normalized_cost_cents IS NOT NULL AND price_rank = 1
      ) ORDER BY normalized_cost_cents ASC NULLS LAST, vendor_name) AS suppliers
    FROM ranked
    GROUP BY product_id
  ), purchase_lines AS (
    SELECT
      poi.id,
      poi.product_id,
      poi.unit_cost_cents,
      poi.quantity_received,
      COALESCE(po.submitted_date, po.created_at::date) AS purchase_date
    FROM public.purchase_order_items poi
    JOIN public.purchase_orders po ON po.id = poi.purchase_order_id
    WHERE poi.quantity_received > 0
      AND poi.unit_cost_cents IS NOT NULL
      AND po.status <> 'cancelled'
      AND (p_product_ids IS NULL OR poi.product_id = ANY(p_product_ids))
  ), purchase_summary AS (
    SELECT
      product_id,
      (array_agg(unit_cost_cents ORDER BY purchase_date DESC, id DESC))[1] AS last_paid_cents,
      (array_agg(purchase_date ORDER BY purchase_date DESC, id DESC))[1] AS last_paid_as_of,
      round(
        sum(unit_cost_cents::numeric * quantity_received)
          FILTER (WHERE purchase_date >= v_business_date - 365)
        / NULLIF(
          sum(quantity_received) FILTER (WHERE purchase_date >= v_business_date - 365),
          0
        )
      )::bigint AS recent_po_weighted_average_cents
    FROM purchase_lines
    GROUP BY product_id
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'product_id', p.id,
    'supplier_quote_count', COALESCE(s.supplier_quote_count, 0),
    'comparable_quote_count', COALESCE(s.comparable_quote_count, 0),
    'replacement_cost_cents', s.replacement_cost_cents,
    'replacement_cost_as_of', s.replacement_cost_as_of,
    'best_supplier', s.best_supplier,
    'last_paid_cents', purchase.last_paid_cents,
    'last_paid_as_of', purchase.last_paid_as_of,
    'recent_po_weighted_average_cents', purchase.recent_po_weighted_average_cents,
    'recent_po_window', 'trailing_12_months',
    'comparison_status', CASE
      WHEN COALESCE(s.supplier_quote_count, 0) = 0 THEN 'no_evidence'
      WHEN COALESCE(s.comparable_quote_count, 0) = 0 THEN 'cannot_compare'
      ELSE 'comparable'
    END,
    'suppliers', COALESCE(s.suppliers, '[]'::jsonb)
  ) ORDER BY p.product_name, p.id), '[]'::jsonb)
  INTO v_result
  FROM public.products p
  LEFT JOIN product_summary s ON s.product_id = p.id
  LEFT JOIN purchase_summary purchase ON purchase.product_id = p.id
  WHERE p.is_active
    AND (p_product_ids IS NULL OR p.id = ANY(p_product_ids));

  RETURN v_result;
END;
$function$;

-- CREATE OR REPLACE keeps the existing grants; re-asserted as in 20260720230000.
REVOKE ALL ON FUNCTION public.get_supplier_market_evidence(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_supplier_market_evidence(uuid[]) TO authenticated;

DO $postflight$
DECLARE
  v_fn regprocedure := pg_catalog.to_regprocedure('public.get_supplier_market_evidence(uuid[])');
BEGIN
  IF (SELECT count(*) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'get_supplier_market_evidence') <> 1 THEN
    RAISE EXCEPTION 'SUPPLIER_EVIDENCE_QTY_POSTFLIGHT: expected exactly one get_supplier_market_evidence';
  END IF;
  IF NOT (SELECT p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp']
            AND position('quoted_package_quantity' IN p.prosrc) > 0
            AND position('quoted_price_unit' IN p.prosrc) > 0
          FROM pg_catalog.pg_proc p WHERE p.oid = v_fn) THEN
    RAISE EXCEPTION 'SUPPLIER_EVIDENCE_QTY_POSTFLIGHT: security definer, search_path or new key missing';
  END IF;
  IF has_function_privilege('anon', v_fn, 'EXECUTE')
     OR NOT has_function_privilege('authenticated', v_fn, 'EXECUTE')
     OR NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'SUPPLIER_EVIDENCE_QTY_POSTFLIGHT: grants changed';
  END IF;
END $postflight$;
