-- ============================================================================
-- 20270428170000_quote_per_acre_from_rate
-- A quote line's $/acre always comes from its rate, never from quantity ÷ acres (Mason 2026-12-14).
-- STATUS: NOT APPLIED. Main restamps at merge time.
-- ============================================================================
-- WHY: on a line whose quantity was typed by hand (calc_mode 'units_direct'), save_quote and the
--   rollover totals stored price_per_acre = price × quantity ÷ acres and oz_per_acre = quantity ÷ acres.
--   A grower who needs 47.9 gal but buys 50 gal (2.5 gal jugs) saw a higher $/acre on the quote and
--   PDF, and a 1-acre line with 2.5 gal showed 2.5 gal/acre of cost. Mason's rule: $/acre is price per
--   unit × rate, whatever quantity is bought; with no rate it is blank.
--
-- WHAT: one BEFORE INSERT OR UPDATE trigger on quote_items. For a 'units_direct' line only:
--     rate > 0: oz_per_acre    = ROUND(rate × rate-unit oz, 2)
--               price_per_acre = ROUND(price_per_unit × rate × rate-unit oz ÷ stock-unit oz, 2)
--               (the same formula save_quote already uses for 'rate_acres' lines)
--     no rate:  both NULL (blank)
--   Units are read as the screen reads them (quoteCalc stockUnitOf / rateUnitOf); a blank or unknown
--   rate or stock unit stores blank, never factor 1 (Luna 2026-12-14). One trigger covers every
--   writer: save_quote's line UPDATE, _rollover_store_totals_20270417, duplicate and template copies.
--
-- NOT CHANGED: quantity, price_per_unit, total_price, profit, margin, quote totals, 'rate_acres' lines,
--   save_quote and rollover bodies, grants. Hand-typed lines already saved get their two per-acre
--   columns refigured once below (nothing else on them changes); the PDF and email a quote was already
--   sent with keep the figure its version froze.
--
-- APPLY: as ONE transaction (the migration runner, or psql -1 with ON_ERROR_STOP).
-- ROLLBACK: scripts/smoke/quote-per-acre-from-rate-reverse.sql drops the trigger and function.
-- ============================================================================

SET LOCAL lock_timeout = '5s';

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
  IF COALESCE(NEW.actual_rate, 0) <= 0 THEN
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

DROP TRIGGER IF EXISTS trigger_d_quote_item_per_acre_from_rate ON public.quote_items;
CREATE TRIGGER trigger_d_quote_item_per_acre_from_rate
  BEFORE INSERT OR UPDATE ON public.quote_items
  FOR EACH ROW EXECUTE FUNCTION public._quote_item_per_acre_from_rate_20270428();

-- One pass over the hand-typed lines saved before this, so no open quote shows (or emails) the old
-- quantity ÷ acres figure next to the rate (Sol). Only the two per-acre columns change: the trigger
-- refigures them; quantity, price and totals are untouched. Live on 2026-12-14: 20 lines, one draft.
UPDATE public.quote_items
   SET price_per_acre = price_per_acre
 WHERE calc_mode = 'units_direct';

DO $postflight$
DECLARE
  v_fn regprocedure := to_regprocedure('public._quote_item_per_acre_from_rate_20270428()');
BEGIN
  IF v_fn IS NULL
     OR (SELECT prosecdef FROM pg_proc WHERE oid = v_fn)
     OR NOT COALESCE((SELECT proconfig FROM pg_proc WHERE oid = v_fn) @> ARRAY['search_path=public, pg_temp'], false)
     OR has_function_privilege('anon', v_fn, 'EXECUTE')
     OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
     OR has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'QUOTE_PER_ACRE_FROM_RATE_POSTFLIGHT: function mode, search_path or grants';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger
                  WHERE tgrelid = 'public.quote_items'::regclass
                    AND tgname = 'trigger_d_quote_item_per_acre_from_rate'
                    AND tgfoid = v_fn AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'QUOTE_PER_ACRE_FROM_RATE_POSTFLIGHT: trigger missing or disabled';
  END IF;
END
$postflight$;
