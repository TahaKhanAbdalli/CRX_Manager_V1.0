-- Rollback for 20270429060000_booking_draws_firm_first. Run as ONE transaction:
--   psql -X -v ON_ERROR_STOP=1 -1 -f scripts/smoke/booking-draws-firm-first-reverse.sql
-- It refuses unless _booking_line_remaining is still the body 20270429060000 installed (md5 1e79a6f8...; a later
-- fix is never overwritten). Restores the 20270407100000 body (md5 ca21a846..., rule 9's old order: Maybe and
-- blank lines before Firm, no Partial Order line attribution) and re-asserts service_role-only EXECUTE. It
-- touches no hold or draw: like the forward migration, each booking's holds follow the restored order on its
-- next save, draw or status change.

SET LOCAL lock_timeout = '5s';
CREATE TEMP TABLE booking_draws_firm_first_reverse_tx ON COMMIT DROP AS SELECT pg_current_xact_id()::text AS transaction_id;
DO $pre$
BEGIN
  IF to_regclass('pg_temp.booking_draws_firm_first_reverse_tx') IS NULL THEN
    RAISE EXCEPTION 'BOOKING_DRAWS_FIRM_FIRST_REVERSE: run this file as one transaction';
  END IF;
  IF (SELECT transaction_id FROM pg_temp.booking_draws_firm_first_reverse_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'BOOKING_DRAWS_FIRM_FIRST_REVERSE: run this file as one transaction';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure('public._booking_line_remaining(uuid)')
                    AND md5(replace(p.prosrc, chr(13), '')) = '1e79a6f8ca90199ca4b675fc98636c71') THEN
    RAISE EXCEPTION 'BOOKING_DRAWS_FIRM_FIRST_REVERSE: _booking_line_remaining is not the 20270429060000 body; write a reviewed rollback for the current body instead';
  END IF;
END;
$pre$;

CREATE OR REPLACE FUNCTION public._booking_line_remaining(p_quote_id uuid)
RETURNS TABLE (item_id uuid, section_id uuid, product_id uuid, needed_by_date date, booked numeric, remaining numeric)
LANGUAGE sql STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH li AS (
    SELECT qi.id AS item_id, qi.section_id, qi.product_id, qs.needed_by_date,
           COALESCE(qs.sort_order, 0) AS s_sort, COALESCE(qi.sort_order, 0) AS i_sort,
           qi.total_units_needed AS qty, (qs.confidence IS NOT DISTINCT FROM 'firm') AS firm
      FROM quote_items qi
      JOIN quote_sections qs ON qs.id = qi.section_id
     WHERE qi.quote_id = p_quote_id AND qi.product_id IS NOT NULL AND qi.total_units_needed > 0
  ),
  jd AS (
    SELECT j.quote_section_id AS section_id, d.product_id, SUM(d.quantity_drawn) AS drawn
      FROM job_product_draws d
      JOIN jobs j ON j.id = d.job_id
      JOIN quote_sections s ON s.id = j.quote_section_id AND s.quote_id = d.quote_id
     WHERE d.quote_id = p_quote_id
     GROUP BY 1, 2
  ),
  dt AS (
    SELECT x.product_id, SUM(x.q) AS total
      FROM (SELECT d.product_id, COALESCE(d.quantity_drawn, 0) AS q FROM quote_product_draws d WHERE d.quote_id = p_quote_id
            UNION ALL
            SELECT d.product_id, COALESCE(d.quantity_drawn, 0) FROM job_product_draws d WHERE d.quote_id = p_quote_id) x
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
  SELECT s2.item_id, s2.section_id, s2.product_id, s2.needed_by_date, s2.qty,
         s2.rem1 - LEAST(s2.rem1, GREATEST(0, s2.pool
           - (SUM(s2.rem1) OVER (PARTITION BY s2.product_id
                                 ORDER BY s2.firm, s2.needed_by_date DESC NULLS LAST, s2.s_sort DESC, s2.i_sort DESC, s2.item_id DESC
                                 ROWS UNBOUNDED PRECEDING) - s2.rem1)))
    FROM s2;
$function$;
REVOKE ALL ON FUNCTION public._booking_line_remaining(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._booking_line_remaining(uuid) TO service_role;

DO $post$
BEGIN
  IF (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = 'public._booking_line_remaining(uuid)'::regprocedure)
     IS DISTINCT FROM 'ca21a846e2d802d78b69251b700ddc61' THEN
    RAISE EXCEPTION 'BOOKING_DRAWS_FIRM_FIRST_REVERSE: the restored body is not the 20270407100000 body';
  END IF;
END;
$post$;
