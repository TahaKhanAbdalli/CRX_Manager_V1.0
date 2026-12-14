-- Split stock follow-ups (#2998; contract docs/plans/2026-12-09-split-stock-followups-2998-CONTRACT.md).
--
-- WHY: the Split stock preview's admin value estimate counted stock below zero, which Inventory Value leaves out, and
-- sent cents as JSON numbers (a browser loses precision past 2^53). The split history table could still be read by an
-- Office user whose Products page is off, while the split functions refuse that user (20270416120000).
-- WHAT:
--   1. _product_stock_split_preview (newest body 20270416060000): the three admin cost fields are whole cents as text, and
--      value_change_cents is the exact change in the Inventory Value total (rows below zero or with no cost count 0).
--      Everything else is unchanged: quantities, refusals, locks and the preview_hash rule (it hashes the whole result).
--   2. caller_page_allowed (20270417091500) also knows the 'products' page key. Existing keys answer as before.
--   3. product_stock_splits_select: admins, or Office whose Products page is on.
-- No stock, ledger, split record, cost or receipt is written. Same owners, settings and grants.
-- ROLLBACK: scripts/smoke/product-stock-split-followups-reverse.sql (restores the earlier read policy too). To remove
-- Split stock entirely, and only while no split is recorded, follow it with product-stock-split-products-page-reverse.sql
-- and product-stock-split-reverse.sql, all three in one transaction, in that order.

DO $preflight$
BEGIN
  IF (SELECT md5(replace(p.prosrc, chr(13), '')) FROM pg_proc p
      WHERE p.oid = to_regprocedure('public._product_stock_split_preview(uuid, uuid, integer)'))
     IS DISTINCT FROM '73b2eb58a38143f3bd0c45434bbc9eff' THEN
    RAISE EXCEPTION 'PREFLIGHT_SPLIT_PREVIEW_DRIFT: _product_stock_split_preview is not the 20270416060000 body';
  END IF;
  IF (SELECT md5(replace(p.prosrc, chr(13), '')) FROM pg_proc p
      WHERE p.oid = to_regprocedure('public.caller_page_allowed(text)'))
     IS DISTINCT FROM '3fd9431dda048f550b9f15a6ff18e151' THEN
    RAISE EXCEPTION 'PREFLIGHT_CALLER_PAGE_ALLOWED_DRIFT: caller_page_allowed is not the 20270417091500 body';
  END IF;
END;
$preflight$;

CREATE OR REPLACE FUNCTION public._product_stock_split_preview(p_source uuid, p_target uuid, p_containers integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $function$
DECLARE
  v_refusal text;
  s public.products%ROWTYPE;
  t public.products%ROWTYPE;
  v_qty numeric;
  v_src public.inventory%ROWTYPE;
  v_tgt_before numeric;
  v_holds numeric;
  v_free numeric;
  v_hist record;
  v_tgt_hist record;
  v_stock numeric;
  v_result jsonb;
BEGIN
  v_refusal := public._product_stock_split_pair_refusal(p_source, p_target);
  IF v_refusal IS NOT NULL THEN RAISE EXCEPTION '%', v_refusal; END IF;
  IF p_containers IS NULL OR p_containers < 1 THEN
    RAISE EXCEPTION 'STOCK_SPLIT_CONTAINERS_INVALID: move one or more whole containers';
  END IF;
  SELECT * INTO s FROM public.products WHERE id = p_source;
  SELECT * INTO t FROM public.products WHERE id = p_target;
  v_qty := trim_scale(p_containers * s.container_size);

  SELECT * INTO v_src FROM public.inventory WHERE product_id = p_source AND location = 'Main Warehouse';
  IF NOT FOUND OR v_src.quantity_available IS NULL THEN
    RAISE EXCEPTION 'STOCK_SPLIT_NO_STOCK: "%" has no stock at Main Warehouse', s.product_name;
  END IF;
  v_tgt_before := COALESCE((SELECT quantity_available FROM public.inventory
                             WHERE product_id = p_target AND location = 'Main Warehouse'), 0);
  -- Today's free stock, the hold writer's formula (_create_inventory_hold_intent_impl_20260905).
  SELECT COALESCE(SUM(quantity), 0) INTO v_holds FROM public.inventory_holds
   WHERE product_id = p_source AND is_active = true
     AND (expires_at IS NULL OR expires_at >= (now() AT TIME ZONE 'America/Chicago')::date);
  v_free := v_src.quantity_available - COALESCE(v_src.quantity_prebooked, 0) - v_holds;
  IF v_qty > v_free THEN
    RAISE EXCEPTION 'STOCK_SPLIT_NOT_FREE: only % % of "%" is free (on hand % less % booked and % held)',
      trim_scale(GREATEST(v_free, 0)), s.inventory_unit, s.product_name, trim_scale(v_src.quantity_available),
      trim_scale(COALESCE(v_src.quantity_prebooked, 0)), trim_scale(v_holds);
  END IF;
  -- A count in progress adds its saved variance to on-hand when completed, so it would undo or double the move.
  -- A count opened while a split is running is safe: saving a counted line re-reads on-hand FOR SHARE (20270203120000),
  -- so it waits for the split and compares with the new balance.
  IF EXISTS (SELECT 1 FROM public.cycle_count_items i JOIN public.cycle_counts c ON c.id = i.cycle_count_id
              WHERE c.status = 'in_progress' AND i.product_id IN (p_source, p_target)) THEN
    RAISE EXCEPTION 'STOCK_SPLIT_COUNT_OPEN: finish or cancel the stock count that includes these products first';
  END IF;
  -- Each product's stock must already equal its history, so the move keeps the stock-matches-history sweep clean.
  SELECT * INTO v_hist FROM public._product_stock_split_history(p_source);
  SELECT * INTO v_tgt_hist FROM public._product_stock_split_history(p_target);
  v_stock := (SELECT COALESCE(SUM(quantity_available), 0) FROM public.inventory WHERE product_id = p_source);
  IF abs(v_stock - v_hist.total) > 0.01 THEN
    RAISE EXCEPTION 'STOCK_SPLIT_HISTORY_MISMATCH: "%"''s stock (%) does not match its history (%); a stock count cannot fix this, so ask an admin to correct its stock history first',
      s.product_name, trim_scale(v_stock), trim_scale(v_hist.total);
  END IF;
  v_stock := (SELECT COALESCE(SUM(quantity_available), 0) FROM public.inventory WHERE product_id = p_target);
  IF abs(v_stock - v_tgt_hist.total) > 0.01 THEN
    RAISE EXCEPTION 'STOCK_SPLIT_HISTORY_MISMATCH: "%"''s stock (%) does not match its history (%); a stock count cannot fix this, so ask an admin to correct its stock history first',
      t.product_name, trim_scale(v_stock), trim_scale(v_tgt_hist.total);
  END IF;

  v_result := jsonb_build_object(
    'source_product_id', s.id, 'source_name', s.product_name,
    'target_product_id', t.id, 'target_name', t.product_name,
    'source_parent_id', (SELECT parent_id FROM public.product_parent_members WHERE product_id = s.id),
    'target_parent_id', (SELECT parent_id FROM public.product_parent_members WHERE product_id = t.id),
    'source_brands', to_jsonb(public._product_stock_split_brands(s.id)),
    'target_brands', to_jsonb(public._product_stock_split_brands(t.id)),
    'stock_unit', s.inventory_unit, 'container_size', trim_scale(s.container_size),
    'container_unit', s.container_unit, 'container_type', s.container_type,
    'containers', p_containers, 'quantity', v_qty,
    'source_before', trim_scale(v_src.quantity_available), 'source_after', trim_scale(v_src.quantity_available - v_qty),
    'source_prebooked', trim_scale(COALESCE(v_src.quantity_prebooked, 0)), 'source_held', trim_scale(v_holds),
    'source_free_before', trim_scale(v_free),
    'target_before', trim_scale(v_tgt_before), 'target_after', trim_scale(v_tgt_before + v_qty),
    'source_history_rows', v_hist.row_count, 'target_history_rows', v_tgt_hist.row_count);
  -- Catalog cost is admin-only (get_admin_cost_fields); Office sees the move without it.
  -- Whole cents as text, so a browser never rounds a value past 2^53 (a cost is JSON null when the product has none).
  -- value_change_cents is the exact change in the Inventory Value total (KI-135, src/lib/inventoryValue.ts): each stock
  -- row counts round(quantity x cost x 100) only when both are above zero; a row below zero or with no cost counts 0.
  IF public.is_admin() THEN
    v_result := v_result || jsonb_build_object(
      'source_cost_cents', (round(s.current_cost * 100)::bigint)::text,
      'target_cost_cents', (round(t.current_cost * 100)::bigint)::text,
      'value_change_cents', ((CASE WHEN v_src.quantity_available - v_qty > 0 AND s.current_cost > 0 THEN round((v_src.quantity_available - v_qty) * s.current_cost * 100) ELSE 0 END)
          - (CASE WHEN v_src.quantity_available > 0 AND s.current_cost > 0 THEN round(v_src.quantity_available * s.current_cost * 100) ELSE 0 END)
          + (CASE WHEN v_tgt_before + v_qty > 0 AND t.current_cost > 0 THEN round((v_tgt_before + v_qty) * t.current_cost * 100) ELSE 0 END)
          - (CASE WHEN v_tgt_before > 0 AND t.current_cost > 0 THEN round(v_tgt_before * t.current_cost * 100) ELSE 0 END))::bigint::text);
  END IF;
  -- The writer compares this hash, not the numbers, so a browser that rounds a long decimal still matches.
  RETURN v_result || jsonb_build_object('preview_hash', encode(sha256(convert_to(v_result::text, 'UTF8')), 'hex'));
END;
$function$;
ALTER FUNCTION public._product_stock_split_preview(uuid, uuid, integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public._product_stock_split_preview(uuid, uuid, integer) FROM PUBLIC, anon, authenticated, service_role, metabase_ro;

CREATE OR REPLACE FUNCTION public.caller_page_allowed(p_page text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
  SELECT COALESCE((
    SELECT p.role = 'admin' OR NOT COALESCE(p_page = ANY(p.denied_pages), false)
    FROM public.profiles p
    WHERE p.id = (SELECT auth.uid()) AND p.is_active = true
      -- Known page keys only: a misspelled key fails closed.
      AND p_page IN ('reports', 'sales-reports', 'inventory', 'customers', 'products')
  ), false);
$function$;
REVOKE ALL ON FUNCTION public.caller_page_allowed(text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.caller_page_allowed(text) TO authenticated;

ALTER POLICY product_stock_splits_select ON public.product_stock_splits
  USING ((SELECT public.is_admin()) OR ((SELECT public.is_office()) AND (SELECT public.caller_page_allowed('products'))));

DO $postflight$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
     WHERE p.oid = to_regprocedure('public._product_stock_split_preview(uuid, uuid, integer)')
       AND p.prosecdef AND p.provolatile = 's' AND p.proconfig @> ARRAY['search_path=public, pg_temp']
       AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
       AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_proc p
     WHERE p.oid = to_regprocedure('public.caller_page_allowed(text)')
       AND p.prosecdef AND p.proconfig @> ARRAY['search_path=public, pg_temp']
       AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
       AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'product_stock_splits' AND policyname = 'product_stock_splits_select'
       AND qual LIKE '%caller_page_allowed%products%'
  ) THEN
    RAISE EXCEPTION 'POSTFLIGHT_SPLIT_FOLLOWUPS: a function body, setting, grant or the read policy did not install';
  END IF;
END;
$postflight$;

NOTIFY pgrst, 'reload schema';
