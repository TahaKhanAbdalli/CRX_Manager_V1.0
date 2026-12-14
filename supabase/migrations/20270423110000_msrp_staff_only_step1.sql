-- MSRP is staff-only (Mason, 2026-12-10): drivers and applicators must not read it.
-- Contract: docs/plans/2026-12-10-msrp-staff-only-CONTRACT.md. Step 1 of 3, compatible with the deployed app:
--   * get_product_msrp: staff (active admin, sales rep or office) read MSRP by product id.
--   * an MSRP change moves products.pricing_version, so Product Detail's save guard covers MSRP without reading it.
--   * product_change_history: MSRP rows are visible to staff only; every other row is unchanged.
-- Step 2 moves the screens onto these functions; step 3 (a later release) revokes products.msrp_cents
-- from the API roles. Until step 3 is live, the column itself is still readable.
-- Rollback: scripts/smoke/msrp-staff-only-step1-reverse.sql (drops the function and trigger, restores the old policy).

SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF to_regprocedure('public.get_product_msrp(uuid[])') IS NOT NULL
     OR to_regprocedure('public.version_product_msrp()') IS NOT NULL THEN
    RAISE EXCEPTION 'MSRP_STAFF_ONLY_PREFLIGHT: an MSRP function already exists';
  END IF;
  IF to_regprocedure('public.require_admin_sales_rep_or_office()') IS NULL
     OR to_regprocedure('public.is_sales_rep()') IS NULL OR to_regprocedure('public.is_office()') IS NULL THEN
    RAISE EXCEPTION 'MSRP_STAFF_ONLY_PREFLIGHT: a staff role helper is missing';
  END IF;
  -- The MSRP version trigger relies on this guard leaving pricing_version unchanged when no field it watches moved
  -- (body from 20260722091359); trigger_z_version_product_msrp is named to fire straight after it.
  IF (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc
       WHERE oid = to_regprocedure('public.guard_and_version_product_pricing()')) IS DISTINCT FROM '80233910cc87c7cd73a4b5f685b01e79'
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.products'::regclass
                     AND tgname = 'trigger_z_guard_version_product_pricing'
                     AND tgfoid = 'public.guard_and_version_product_pricing()'::regprocedure AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'MSRP_STAFF_ONLY_PREFLIGHT: the product pricing version guard changed since this file was written';
  END IF;
  -- The policy this file replaces must still be the one 20261102100000 created.
  IF (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'product_change_history') <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'product_change_history'
                     AND policyname = 'product_change_history_select' AND cmd = 'SELECT'
                     AND roles = '{authenticated}' AND permissive = 'PERMISSIVE'
                     AND regexp_replace(qual, '\s', '', 'g') = '(SELECTis_active_profile()ASis_active_profile)') THEN
    RAISE EXCEPTION 'MSRP_STAFF_ONLY_PREFLIGHT: product_change_history policies changed since this file was written';
  END IF;
END;
$preflight$;

CREATE FUNCTION public.get_product_msrp(p_product_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  PERFORM public.require_admin_sales_rep_or_office();
  IF p_product_ids IS NULL OR cardinality(p_product_ids) NOT BETWEEN 1 AND 5000 THEN
    RAISE EXCEPTION 'PRODUCT_IDS_REQUIRED: send 1 to 5000 product ids';
  END IF;
  -- Product id -> its MSRP (whole cents, null when blank), the inventory unit that MSRP is per, and the
  -- pricing_version of that same read, so a screen never pairs a price with another unit and Product Detail
  -- can check the MSRP it shows belongs to the version it will save over. Unknown ids are left out.
  RETURN COALESCE((SELECT jsonb_object_agg(p.id, jsonb_build_object('msrp_cents', p.msrp_cents,
                     'inventory_unit', p.inventory_unit, 'pricing_version', p.pricing_version))
                     FROM public.products p WHERE p.id = ANY(p_product_ids)), '{}'::jsonb);
END;
$function$;
ALTER FUNCTION public.get_product_msrp(uuid[]) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_product_msrp(uuid[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_product_msrp(uuid[]) TO authenticated;

-- An MSRP change moves pricing_version, like the notes and use timing already do, so Product Detail's single
-- save keeps its stale-page guard (it already matches the loaded pricing_version) without reading MSRP back.
-- Named to run straight after trigger_z_guard_version_product_pricing, which sets pricing_version for every
-- other field and refuses a client-set version; this only adds the one step that trigger left out.
-- UPDATE OF fires only when the statement names msrp_cents: anything that changes MSRP must name it in its UPDATE.
CREATE FUNCTION public.version_product_msrp()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF OLD.msrp_cents IS DISTINCT FROM NEW.msrp_cents AND NEW.pricing_version = OLD.pricing_version THEN
    NEW.pricing_version := OLD.pricing_version + 1;
  END IF;
  RETURN NEW;
END;
$function$;
ALTER FUNCTION public.version_product_msrp() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.version_product_msrp() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trigger_z_version_product_msrp
  BEFORE UPDATE OF msrp_cents ON public.products
  FOR EACH ROW EXECUTE FUNCTION public.version_product_msrp();

-- MSRP history rows (before and after values) follow MSRP itself: staff only.
DROP POLICY product_change_history_select ON public.product_change_history;
CREATE POLICY product_change_history_select ON public.product_change_history
  FOR SELECT TO authenticated
  USING ((SELECT public.is_active_profile())
         AND (field_name IS DISTINCT FROM 'msrp_cents'
              OR (SELECT public.is_admin()) OR (SELECT public.is_sales_rep()) OR (SELECT public.is_office())));

-- Postflight: only authenticated may call the getter, the trigger fires straight after the version guard, and the
-- history rule is the staff-only one.
DO $postflight$
BEGIN
  IF has_function_privilege('anon', 'public.get_product_msrp(uuid[])', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.get_product_msrp(uuid[])', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.version_product_msrp()', 'EXECUTE') THEN
    RAISE EXCEPTION 'MSRP_STAFF_ONLY_POSTFLIGHT: function grants are wrong';
  END IF;
  IF (SELECT array_agg(tgname::text ORDER BY tgname::text COLLATE "C") FROM pg_trigger
       WHERE tgrelid = 'public.products'::regclass AND NOT tgisinternal AND tgname::text LIKE 'trigger\_z\_%')
     IS DISTINCT FROM ARRAY['trigger_z_guard_version_product_pricing', 'trigger_z_version_product_msrp'] THEN
    RAISE EXCEPTION 'MSRP_STAFF_ONLY_POSTFLIGHT: another trigger sorts between the version guard and the MSRP trigger';
  END IF;
  IF (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'product_change_history') <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'product_change_history'
                     AND policyname = 'product_change_history_select' AND qual LIKE '%msrp_cents%') THEN
    RAISE EXCEPTION 'MSRP_STAFF_ONLY_POSTFLIGHT: product_change_history rule is not the staff-only one';
  END IF;
END;
$postflight$;
