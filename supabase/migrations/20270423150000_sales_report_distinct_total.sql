-- #2969: one payer-aware dataset supplies both the grouped report and its distinct order total.
-- Backward compatible: the existing report operations and all writers stay unchanged.
-- Rollback: a reviewed migration may DROP this new function after its callers are removed.
SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'public' AND p.proname = 'get_sales_report_with_total') THEN
    RAISE EXCEPTION 'SALES_REPORT_TOTAL_NAME_IN_USE';
  END IF;
  IF EXISTS (
    SELECT 1 FROM unnest(ARRAY[
      'public._sales_line_payers(uuid)', 'public._order_has_bill_split(uuid)',
      'public._bill_split_line_shares(uuid,bigint,bigint)', 'public._order_item_standing_discount_20270109(uuid,uuid)',
      'public._invoice_line_tax_shares_20270109(uuid)'
    ]) AS dep(signature) LEFT JOIN pg_proc p ON p.oid = to_regprocedure(dep.signature)
    WHERE p.oid IS NULL OR p.provolatile <> 's'
  ) THEN
    RAISE EXCEPTION 'SALES_REPORT_TOTAL_DEPENDENCY_NOT_STABLE';
  END IF;
END
$preflight$;

CREATE FUNCTION public.get_sales_report_with_total(
  p_group_by text DEFAULT 'product', p_start_date date DEFAULT NULL, p_end_date date DEFAULT NULL,
  p_product_id uuid DEFAULT NULL, p_customer_ids uuid[] DEFAULT NULL, p_sales_rep_id uuid DEFAULT NULL,
  p_category text DEFAULT NULL, p_season integer DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_admin boolean := public.is_admin();
  v_result jsonb;
BEGIN
  PERFORM public._require_page_access('sales-reports');
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND is_active = true AND role IN ('admin', 'sales_rep')) THEN
    RAISE EXCEPTION 'Access denied: admin or sales_rep role required';
  END IF;

  WITH report_orders AS MATERIALIZED (
    SELECT o.*, public._order_has_bill_split(o.id) AS report_split
    FROM public.orders o
    WHERE o.deleted_at IS NULL AND o.status NOT IN ('cancelled', 'voided')
      AND (p_start_date IS NULL OR o.order_date >= p_start_date)
      AND (p_end_date IS NULL OR o.order_date <= p_end_date)
      AND (p_sales_rep_id IS NULL OR o.salesman_id = p_sales_rep_id)
      AND (p_season IS NULL OR o.season = p_season)
  ), filtered AS MATERIALIZED (
    SELECT oi.id AS order_item_id, oi.product_id, oi.product_name, lp.customer_id, c.farm_name,
           o.salesman_id, COALESCE(rep.full_name, 'Unassigned') AS rep_name, p.category, o.order_date,
           o.id AS order_id, lp.quantity, lp.revenue, lp.cost, lp.revenue - lp.cost AS profit
    FROM public.order_items oi
    JOIN report_orders o ON o.id = oi.order_id
    CROSS JOIN LATERAL (
      SELECT o.customer_id, ROUND(oi.total_price, 2) AS revenue, oi.total_units_needed AS quantity,
             ROUND(COALESCE(oi.cost_at_time_cents / 100.0, oi.cost_per_unit, 0) * oi.total_units_needed, 2) AS cost
      WHERE NOT o.report_split
        AND NOT EXISTS (SELECT 1 FROM public.invoice_items ii WHERE ii.order_item_id = oi.id)
      UNION ALL
      SELECT payer.customer_id, payer.revenue, payer.quantity, payer.cost
      FROM public._sales_line_payers(oi.id) payer
      WHERE o.report_split
         OR EXISTS (SELECT 1 FROM public.invoice_items ii WHERE ii.order_item_id = oi.id)
    ) lp
    JOIN public.customers c ON c.id = lp.customer_id
    JOIN public.products p ON p.id = oi.product_id
    LEFT JOIN public.profiles rep ON rep.id = o.salesman_id
    WHERE o.deleted_at IS NULL AND o.status NOT IN ('cancelled', 'voided')
      AND COALESCE(oi.pricing_pending, false) = false
      AND (p_start_date IS NULL OR o.order_date >= p_start_date)
      AND (p_end_date IS NULL OR o.order_date <= p_end_date)
      AND (p_product_id IS NULL OR oi.product_id = p_product_id)
      AND (p_customer_ids IS NULL OR lp.customer_id = ANY(p_customer_ids))
      AND (p_sales_rep_id IS NULL OR o.salesman_id = p_sales_rep_id)
      AND (p_category IS NULL OR p.category = p_category)
      AND (p_season IS NULL OR o.season = p_season)
  ), keyed AS (
    SELECT f.*,
      CASE p_group_by WHEN 'customer' THEN f.farm_name WHEN 'sales_rep' THEN f.rep_name
        WHEN 'month' THEN to_char(f.order_date, 'YYYY-MM') WHEN 'category' THEN COALESCE(f.category, 'Uncategorized')
        ELSE f.product_name END AS group_key,
      CASE p_group_by WHEN 'product' THEN f.product_id WHEN 'customer' THEN f.customer_id
        WHEN 'sales_rep' THEN f.salesman_id ELSE NULL END AS group_id
    FROM filtered f
  ), grouped AS (
    SELECT group_key, group_id, sum(quantity) AS total_quantity, sum(revenue) AS total_revenue,
      CASE WHEN v_admin THEN sum(cost) END AS total_cost,
      CASE WHEN v_admin THEN sum(profit) END AS total_profit,
      CASE WHEN v_admin THEN CASE WHEN sum(revenue) > 0 THEN round(sum(profit) / sum(revenue) * 100, 1) ELSE 0::numeric END END AS margin_pct,
      count(DISTINCT order_id) AS order_count, count(DISTINCT order_item_id) AS line_count
    FROM keyed GROUP BY group_key, group_id
  )
  SELECT jsonb_build_object(
    'order_total', (SELECT count(DISTINCT order_id) FROM filtered),
    'groups', COALESCE((SELECT jsonb_agg(to_jsonb(g) ORDER BY g.total_revenue DESC, g.group_key, g.group_id NULLS LAST) FROM grouped g), '[]'::jsonb)
  ) INTO v_result;
  RETURN v_result;
END
$function$;

ALTER FUNCTION public.get_sales_report_with_total(text, date, date, uuid, uuid[], uuid, text, integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_sales_report_with_total(text, date, date, uuid, uuid[], uuid, text, integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_sales_report_with_total(text, date, date, uuid, uuid[], uuid, text, integer) TO authenticated;

DO $postflight$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.get_sales_report_with_total(text,date,date,uuid,uuid[],uuid,text,integer)'::regprocedure AND provolatile = 's')
     OR has_function_privilege('anon', 'public.get_sales_report_with_total(text,date,date,uuid,uuid[],uuid,text,integer)', 'execute')
     OR has_function_privilege('service_role', 'public.get_sales_report_with_total(text,date,date,uuid,uuid[],uuid,text,integer)', 'execute')
     OR NOT has_function_privilege('authenticated', 'public.get_sales_report_with_total(text,date,date,uuid,uuid[],uuid,text,integer)', 'execute') THEN
    RAISE EXCEPTION 'SALES_REPORT_TOTAL_POSTFLIGHT_FAILED';
  END IF;
END
$postflight$;
