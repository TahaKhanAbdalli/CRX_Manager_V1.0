-- #3503 | An order's billed tier does not specify which stock was picked up.
-- Mason, 2026-12-13. Keep Firm and Maybe job attribution. Apply shared draws to Firm, Maybe,
-- then Just quoting. Keep latest-needed first and all existing tie-breakers.
-- No changes to billing, job allocation, timestamps or stored holds at install.
-- Compare old and proposed holds before rollout. Hold any reductions for review.
-- Reverse before new activity with scripts/smoke/booking-draws-firm-first-reverse.sql.
-- After activity, review intervening changes and reconcile holds before reversal.

SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE booking_draws_firm_first_tx ON COMMIT DROP AS SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
BEGIN
  IF to_regclass('pg_temp.booking_draws_firm_first_tx') IS NULL THEN
    RAISE EXCEPTION 'BOOKING_DRAWS_FIRM_FIRST_PREFLIGHT: apply this file as one transaction';
  END IF;
  IF (SELECT transaction_id FROM pg_temp.booking_draws_firm_first_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'BOOKING_DRAWS_FIRM_FIRST_PREFLIGHT: apply this file as one transaction';
  END IF;
  IF EXISTS (
    SELECT 1 FROM (VALUES ('public._booking_line_remaining(uuid)', 'ca21a846e2d802d78b69251b700ddc61')) AS pin(sig, body_md5)
      LEFT JOIN pg_proc p ON p.oid = to_regprocedure(pin.sig)
     WHERE p.oid IS NULL
        OR (SELECT count(*) FROM pg_proc o WHERE o.pronamespace = 'public'::regnamespace AND o.proname = '_booking_line_remaining') <> 1
        OR md5(replace(p.prosrc, chr(13), '')) IS DISTINCT FROM pin.body_md5
        OR p.proowner <> 'postgres'::regrole OR p.prosecdef OR p.provolatile <> 's'
        OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
        OR ARRAY(SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                   FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE' ORDER BY 1)
           IS DISTINCT FROM ARRAY['postgres', 'service_role']
        -- No grant option for anyone but the owner: service_role must not pass EXECUTE on.
        OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.is_grantable AND a.grantee <> p.proowner)
  ) THEN
    RAISE EXCEPTION 'BOOKING_DRAWS_FIRM_FIRST_PREFLIGHT: _booking_line_remaining is not the 20270407100000 body, owner, mode, search_path or grants (already applied, or changed since)';
  END IF;
END;
$preflight$;

CREATE OR REPLACE FUNCTION public._booking_line_remaining(p_quote_id uuid)
RETURNS TABLE (item_id uuid, section_id uuid, product_id uuid, needed_by_date date, booked numeric, remaining numeric)
LANGUAGE sql STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH li AS (
    SELECT qi.id AS item_id, qi.section_id, qi.product_id, qs.needed_by_date,
           COALESCE(qs.sort_order, 0) AS s_sort, COALESCE(qi.sort_order, 0) AS i_sort,
           qi.total_units_needed AS booked_qty,
           CASE WHEN _unit_matches_stock_unit(qi.unit_size, COALESCE(NULLIF(btrim(p.inventory_unit), ''), p.unit_size))
                THEN qi.total_units_needed ELSE 0 END AS qty,
           CASE qs.confidence WHEN 'firm' THEN 0 WHEN 'maybe' THEN 1 ELSE 2 END AS draw_order
      FROM quote_items qi
      JOIN products p ON p.id = qi.product_id
      JOIN quote_sections qs ON qs.id = qi.section_id
     WHERE qi.quote_id = p_quote_id AND qi.product_id IS NOT NULL AND qi.total_units_needed > 0
  ),
  -- A price draw may contain a raw fallback from a job edit. Match Purchasing: an
  -- active job with an unconvertible line never releases a booking's stock. A blank
  -- unit is the stock unit; a completed job's draw counts, since its stock left the shed.
  stock_draws AS (
    SELECT d.* FROM job_product_draws d
     WHERE d.quote_id = p_quote_id AND NOT EXISTS (
       SELECT 1 FROM jobs j JOIN job_chemicals c ON c.job_id = j.id JOIN products p ON p.id = c.product_id
        WHERE j.id = d.job_id AND j.deleted_at IS NULL AND j.status IN ('scheduled', 'in_progress')
          AND c.product_id = d.product_id AND c.customer_supplied IS NOT TRUE
          AND c.quantity > 0
          AND (NOT abs(c.quantity) < 'Infinity'::numeric
               OR (field_app_priced_quantity(c.quantity, normalize_rate_unit(c.unit), p.inventory_unit, p.product_form) IS NULL
                   AND NOT _unit_matches_stock_unit(c.unit, coalesce(nullif(btrim(p.inventory_unit), ''), p.unit_size)))))
  ),
  jd AS (
    SELECT j.quote_section_id AS section_id, d.product_id, SUM(d.quantity_drawn) AS drawn
      FROM stock_draws d
      JOIN jobs j ON j.id = d.job_id
      JOIN quote_sections s ON s.id = j.quote_section_id AND s.quote_id = d.quote_id AND s.confidence IN ('firm', 'maybe')
     WHERE d.quote_id = p_quote_id
     GROUP BY 1, 2
  ),
  dt AS (
    SELECT x.product_id, SUM(x.q) AS total
      FROM (SELECT d.product_id, COALESCE(d.quantity_drawn, 0) AS q FROM quote_product_draws d WHERE d.quote_id = p_quote_id
            UNION ALL
            SELECT d.product_id, COALESCE(d.quantity_drawn, 0) FROM stock_draws d) x
     GROUP BY 1
  ),
  s1 AS (
    SELECT li.*,
           li.qty - LEAST(li.qty, GREATEST(0, COALESCE(jd.drawn, 0)
             - (SUM(li.qty) OVER (PARTITION BY li.section_id, li.product_id ORDER BY li.i_sort, li.item_id
                                  ROWS UNBOUNDED PRECEDING) - li.qty))) AS rem1
      FROM li LEFT JOIN jd ON jd.section_id = li.section_id AND jd.product_id = li.product_id
  ),
  s2 AS (
    SELECT s1.*, GREATEST(COALESCE(dt.total, 0) - SUM(s1.qty - s1.rem1) OVER (PARTITION BY s1.product_id), 0) AS pool
      FROM s1 LEFT JOIN dt ON dt.product_id = s1.product_id
  )
  SELECT s2.item_id, s2.section_id, s2.product_id, s2.needed_by_date, s2.booked_qty,
         s2.booked_qty - s2.qty + s2.rem1 - LEAST(s2.rem1, GREATEST(0, s2.pool
           - (SUM(s2.rem1) OVER (PARTITION BY s2.product_id
                                 ORDER BY s2.draw_order, s2.needed_by_date DESC NULLS LAST, s2.s_sort DESC, s2.i_sort DESC, s2.item_id DESC
                                 ROWS UNBOUNDED PRECEDING) - s2.rem1)))
    FROM s2;
$function$;
REVOKE ALL ON FUNCTION public._booking_line_remaining(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._booking_line_remaining(uuid) TO service_role;

DO $postflight$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_proc p
     WHERE p.oid = to_regprocedure('public._booking_line_remaining(uuid)')
       AND (md5(replace(p.prosrc, chr(13), '')) IS DISTINCT FROM '1e79a6f8ca90199ca4b675fc98636c71'
            OR p.proowner <> 'postgres'::regrole OR p.prosecdef OR p.provolatile <> 's'
            OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
            OR ARRAY(SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                       FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE' ORDER BY 1)
               IS DISTINCT FROM ARRAY['postgres', 'service_role']
            OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.is_grantable AND a.grantee <> p.proowner))
  ) OR to_regprocedure('public._booking_line_remaining(uuid)') IS NULL
    OR (SELECT count(*) FROM pg_proc o WHERE o.pronamespace = 'public'::regnamespace AND o.proname = '_booking_line_remaining') <> 1
    OR has_function_privilege('authenticated', 'public._booking_line_remaining(uuid)', 'EXECUTE')
    OR has_function_privilege('anon', 'public._booking_line_remaining(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'POSTFLIGHT: _booking_line_remaining is not the new body, owner, mode, search_path or grants';
  END IF;
END;
$postflight$;
