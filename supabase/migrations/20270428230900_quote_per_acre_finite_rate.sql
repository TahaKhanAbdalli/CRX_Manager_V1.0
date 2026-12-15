-- 20270428230900_quote_per_acre_finite_rate
-- Apply after 20270428170000 in one transaction. Only the units_direct rate guard changes.
-- Non-finite rates leave both per-acre fields blank. Existing rows and totals are untouched.
-- Reverse only while the postflight matches by restoring the function definition from 20270428170000.
SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE quote_per_acre_finite_rate_tx ON COMMIT DROP AS
SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
BEGIN
  IF to_regclass('pg_temp.quote_per_acre_finite_rate_tx') IS NULL THEN
    RAISE EXCEPTION 'QUOTE_PER_ACRE_FINITE_RATE: apply as one transaction';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
          WHERE p.oid = to_regprocedure('public._quote_item_per_acre_from_rate_20270428()')
            AND md5(replace(p.prosrc, chr(13), '')) = '9832f81fef5521705ed638bca73d8939'
            AND p.proowner = 'postgres'::regrole AND NOT p.prosecdef AND p.prorettype = 'trigger'::regtype
            AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
            AND ARRAY(SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                        FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE' ORDER BY 1)
                IS NOT DISTINCT FROM ARRAY['postgres']::text[]) THEN
    RAISE EXCEPTION 'QUOTE_PER_ACRE_FINITE_RATE_PREFLIGHT: unexpected function body, owner, mode, search_path or grants';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger
                  WHERE tgrelid = 'public.quote_items'::regclass
                    AND tgname = 'trigger_d_quote_item_per_acre_from_rate'
                    AND tgfoid = 'public._quote_item_per_acre_from_rate_20270428()'::regprocedure
                    AND tgtype = 23 AND tgenabled = 'O' AND tgattr::text = '' AND tgqual IS NULL) THEN
    RAISE EXCEPTION 'QUOTE_PER_ACRE_FINITE_RATE_PREFLIGHT: unexpected quote item trigger';
  END IF;
END
$preflight$;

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
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public._quote_item_per_acre_from_rate_20270428() FROM PUBLIC, anon, authenticated, service_role;

DO $postflight$
BEGIN
  IF to_regclass('pg_temp.quote_per_acre_finite_rate_tx') IS NULL THEN
    RAISE EXCEPTION 'QUOTE_PER_ACRE_FINITE_RATE: apply as one transaction';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
          WHERE p.oid = to_regprocedure('public._quote_item_per_acre_from_rate_20270428()')
            AND md5(replace(p.prosrc, chr(13), '')) = '1072b87218ab92473d040cbd864551c9'
            AND p.proowner = 'postgres'::regrole AND NOT p.prosecdef AND p.prorettype = 'trigger'::regtype
            AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
            AND ARRAY(SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                        FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE' ORDER BY 1)
                IS NOT DISTINCT FROM ARRAY['postgres']::text[]) THEN
    RAISE EXCEPTION 'QUOTE_PER_ACRE_FINITE_RATE_POSTFLIGHT: unexpected function body, owner, mode, search_path or grants';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger
                  WHERE tgrelid = 'public.quote_items'::regclass
                    AND tgname = 'trigger_d_quote_item_per_acre_from_rate'
                    AND tgfoid = 'public._quote_item_per_acre_from_rate_20270428()'::regprocedure
                    AND tgtype = 23 AND tgenabled = 'O' AND tgattr::text = '' AND tgqual IS NULL) THEN
    RAISE EXCEPTION 'QUOTE_PER_ACRE_FINITE_RATE_POSTFLIGHT: unexpected quote item trigger';
  END IF;
END
$postflight$;
