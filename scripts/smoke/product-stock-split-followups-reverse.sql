-- Reverse of 20270422210000_product_stock_split_followups.sql. Run as one transaction.
-- Restores the 20270416060000 preview body, the 20270417091500 caller_page_allowed body and the 20270416060000 read
-- policy (which again lets Office with Products turned off read split history). Refuses unless both functions are
-- still the 20270422210000 bodies, so it never undoes a later change.
-- To remove Split stock entirely (only while no split is recorded), run this first, then product-stock-split-products-page-reverse.sql, then
-- product-stock-split-reverse.sql, all in the same transaction.
DO $precheck$
BEGIN
  IF (SELECT md5(replace(p.prosrc, chr(13), '')) FROM pg_proc p
      WHERE p.oid = to_regprocedure('public._product_stock_split_preview(uuid, uuid, integer)'))
     IS DISTINCT FROM '62e030d6d2a3be0bd636697d85fa8d29'
     OR (SELECT md5(replace(p.prosrc, chr(13), '')) FROM pg_proc p
      WHERE p.oid = to_regprocedure('public.caller_page_allowed(text)'))
     IS DISTINCT FROM 'd89f6163ca80f9c4cbee9fecbd181adb' THEN
    RAISE EXCEPTION 'REVERSE_SPLIT_FOLLOWUPS_DRIFT: a function is not the 20270422210000 body';
  END IF;
END;
$precheck$;
ALTER POLICY product_stock_splits_select ON public.product_stock_splits
  USING ((SELECT public.is_admin()) OR (SELECT public.is_office()));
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
      AND p_page IN ('reports', 'sales-reports', 'inventory', 'customers')
  ), false);
$function$;
REVOKE ALL ON FUNCTION public.caller_page_allowed(text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.caller_page_allowed(text) TO authenticated;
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
  IF public.is_admin() THEN
    v_result := v_result || jsonb_build_object(
      'source_cost_cents', round(s.current_cost * 100)::bigint,
      'target_cost_cents', round(t.current_cost * 100)::bigint,
      'value_change_cents', CASE WHEN s.current_cost IS NULL OR t.current_cost IS NULL THEN NULL
                                 ELSE round(v_qty * (t.current_cost - s.current_cost) * 100)::bigint END);
  END IF;
  -- The writer compares this hash, not the numbers, so a browser that rounds a long decimal still matches.
  RETURN v_result || jsonb_build_object('preview_hash', encode(sha256(convert_to(v_result::text, 'UTF8')), 'hex'));
END;
$function$;
ALTER FUNCTION public._product_stock_split_preview(uuid, uuid, integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public._product_stock_split_preview(uuid, uuid, integer) FROM PUBLIC, anon, authenticated, service_role, metabase_ro;
DO $check$
BEGIN
  IF (SELECT md5(replace(p.prosrc, chr(13), '')) FROM pg_proc p
      WHERE p.oid = to_regprocedure('public._product_stock_split_preview(uuid, uuid, integer)'))
     IS DISTINCT FROM '73b2eb58a38143f3bd0c45434bbc9eff'
     OR (SELECT md5(replace(p.prosrc, chr(13), '')) FROM pg_proc p
      WHERE p.oid = to_regprocedure('public.caller_page_allowed(text)'))
     IS DISTINCT FROM '3fd9431dda048f550b9f15a6ff18e151' THEN
    RAISE EXCEPTION 'REVERSE_SPLIT_FOLLOWUPS_MISMATCH: a restored body is not the earlier body';
  END IF;
END;
$check$;
NOTIFY pgrst, 'reload schema';
