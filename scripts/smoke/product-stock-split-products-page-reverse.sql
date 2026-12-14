-- Reverse of 20270416120000_product_stock_split_products_page.sql: restores the 20270416060000 helper body
-- (role check only). Run as one transaction, after product-stock-split-followups-reverse.sql and before
-- product-stock-split-reverse.sql (20270416060000), all three in the same transaction.
-- Refuses unless the helper is still the 20270416120000 body, so it never undoes a later change.
DO $precheck$
BEGIN
  IF (SELECT md5(replace(p.prosrc, chr(13), '')) FROM pg_proc p
      WHERE p.oid = to_regprocedure('public._product_stock_split_actor()'))
     IS DISTINCT FROM 'f05088dd42f5ab73737ef3955d90828b' THEN
    RAISE EXCEPTION 'REVERSE_SPLIT_ACTOR_DRIFT: _product_stock_split_actor is not the 20270416120000 body';
  END IF;
END;
$precheck$;
CREATE OR REPLACE FUNCTION public._product_stock_split_actor() RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $function$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF NOT (public.is_admin() OR public.is_office()) THEN
    RAISE EXCEPTION 'STOCK_SPLIT_ROLE_REQUIRED: only admins and Office may split stock';
  END IF;
  RETURN auth.uid();
END;
$function$;
ALTER FUNCTION public._product_stock_split_actor() OWNER TO postgres;
REVOKE ALL ON FUNCTION public._product_stock_split_actor() FROM PUBLIC, anon, authenticated, service_role, metabase_ro;
DO $check$
BEGIN
  IF (SELECT md5(replace(p.prosrc, chr(13), '')) FROM pg_proc p
      WHERE p.oid = to_regprocedure('public._product_stock_split_actor()'))
     IS DISTINCT FROM 'c068acb6e5d7234094eaebc976e5b9e4' THEN
    RAISE EXCEPTION 'REVERSE_SPLIT_ACTOR_MISMATCH: restored body is not the 20270416060000 body';
  END IF;
END;
$check$;
NOTIFY pgrst, 'reload schema';
