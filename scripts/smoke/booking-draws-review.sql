-- Read-only, before #3503. Private output only. Review each changed quantity/expiry
-- and active jobs using a product on a price-only pass with Mason before rollout.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
WITH bookings AS (
  SELECT id FROM public.quotes WHERE deleted_at IS NULL AND status IN ('sent','revised')
), proposed AS (
  SELECT b.id, r.product_id, (r.needed_by_date + 14) AS expiry, sum(r.remaining) AS qty
  FROM bookings b CROSS JOIN LATERAL (WITH li AS (
    SELECT qi.id AS item_id, qi.section_id, qi.product_id, qs.needed_by_date,
           COALESCE(qs.sort_order, 0) AS s_sort, COALESCE(qi.sort_order, 0) AS i_sort,
           qi.total_units_needed AS booked_qty,
           CASE WHEN _unit_matches_stock_unit(qi.unit_size, COALESCE(NULLIF(btrim(p.inventory_unit), ''), p.unit_size))
                THEN qi.total_units_needed ELSE 0 END AS qty,
           CASE qs.confidence WHEN 'firm' THEN 0 WHEN 'maybe' THEN 1 ELSE 2 END AS draw_order
      FROM quote_items qi
      JOIN products p ON p.id = qi.product_id
      JOIN quote_sections qs ON qs.id = qi.section_id
     WHERE qi.quote_id = b.id AND qi.product_id IS NOT NULL AND qi.total_units_needed > 0
  ),
  -- A price draw may contain a raw fallback from a job edit. Match Purchasing: an
  -- active job with an unconvertible line never releases a booking's stock. A blank
  -- unit is the stock unit; a completed job's draw counts, since its stock left the shed.
  stock_draws AS (
    SELECT d.* FROM job_product_draws d
     WHERE d.quote_id = b.id AND NOT EXISTS (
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
     WHERE d.quote_id = b.id
     GROUP BY 1, 2
  ),
  dt AS (
    SELECT x.product_id, SUM(x.q) AS total
      FROM (SELECT d.product_id, COALESCE(d.quantity_drawn, 0) AS q FROM quote_product_draws d WHERE d.quote_id = b.id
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
    FROM s2
  ) r(item_id, section_id, product_id, needed_by_date, booked, remaining)
  JOIN public.quote_sections qs ON qs.id=r.section_id
  WHERE qs.confidence='firm' AND r.remaining>0
  GROUP BY 1,2,3
), actual AS (
  SELECT h.source_id AS id, h.product_id, h.expires_at::date AS expiry, sum(h.quantity) AS qty
  FROM public.inventory_holds h JOIN bookings b ON b.id=h.source_id
  WHERE h.hold_type='crop_program' AND h.is_active GROUP BY 1,2,3
), amounts AS (
  SELECT id, product_id, expiry, qty AS old_qty, 0 AS new_qty FROM actual
  UNION ALL
  SELECT id, product_id, expiry, 0, qty FROM proposed
)
SELECT id AS booking_id, product_id, expiry, sum(old_qty) AS held, sum(new_qty) AS proposed
FROM amounts GROUP BY 1,2,3 HAVING sum(old_qty) IS DISTINCT FROM sum(new_qty) ORDER BY 1,2,3;

-- Include jobs with no draw and old draws with no current chemical line.
-- Review IDs and quantities privately. Do not treat an excess as approval to release it.
WITH job_products AS (
  SELECT j.quote_id, j.id AS job_id, c.product_id
  FROM public.jobs j JOIN public.job_chemicals c ON c.job_id=j.id
  WHERE j.deleted_at IS NULL AND j.status IN ('scheduled','in_progress')
    AND NOT c.customer_supplied AND c.quantity>0
  UNION
  SELECT d.quote_id, d.job_id, d.product_id
  FROM public.job_product_draws d JOIN public.jobs j ON j.id=d.job_id AND j.quote_id=d.quote_id
  WHERE j.deleted_at IS NULL AND j.status IN ('scheduled','in_progress') AND d.quantity_drawn>0
)
SELECT q.quote_number, j.job_number, pr.product_name, p.quote_id, p.job_id, p.product_id,
       b.eligible, b.price_only, coalesce(o.quantity_drawn,0) AS ordered,
       coalesce(d.quantity_drawn,0) AS current_job_draw, coalesce(h.quantity,0) AS job_hold
FROM job_products p
JOIN public.quotes q ON q.id=p.quote_id
JOIN public.jobs j ON j.id=p.job_id
JOIN public.products pr ON pr.id=p.product_id
CROSS JOIN LATERAL (
  SELECT coalesce(sum(i.total_units_needed) FILTER (WHERE s.confidence IN ('firm','maybe')),0) AS eligible,
         sum(i.total_units_needed) FILTER (WHERE s.confidence IS NULL) AS price_only
  FROM public.quote_items i
  JOIN public.quote_sections s ON s.id=i.section_id AND s.quote_id=i.quote_id
  WHERE i.quote_id=p.quote_id AND i.product_id=p.product_id
) b
LEFT JOIN public.quote_product_draws o ON o.quote_id=p.quote_id AND o.product_id=p.product_id
LEFT JOIN public.job_product_draws d ON d.job_id=p.job_id AND d.product_id=p.product_id AND d.quote_id=p.quote_id
LEFT JOIN LATERAL (
  SELECT sum(ih.quantity) AS quantity FROM public.inventory_holds ih
  WHERE ih.hold_type='job' AND ih.is_active AND ih.source_id=p.job_id AND ih.product_id=p.product_id
) h ON true
WHERE b.price_only IS NOT NULL
ORDER BY q.quote_number, pr.product_name, j.job_number;
-- Include legacy mismatches independently of draws and confidence. No automatic repairs.
SELECT q.quote_number, q.id AS booking_id, i.section_id, i.product_id, i.unit_size, i.price_unit,
       u.stock_unit, j.id AS active_job
FROM public.quotes q
JOIN public.quote_items i ON i.quote_id = q.id
JOIN public.products p ON p.id = i.product_id
CROSS JOIN LATERAL (SELECT coalesce(nullif(btrim(p.inventory_unit), ''), nullif(btrim(p.unit_size), '')) AS stock_unit) u
LEFT JOIN public.jobs j ON j.quote_id = q.id AND j.quote_section_id = i.section_id
  AND j.deleted_at IS NULL AND j.status IN ('scheduled','in_progress')
WHERE (j.id IS NOT NULL OR (q.deleted_at IS NULL AND q.status IN ('draft','sent','revised','accepted')))
  AND (u.stock_unit IS NULL OR NOT public._unit_matches_stock_unit(i.unit_size, u.stock_unit)
       OR (NOT public._unit_matches_stock_unit(i.price_unit, u.stock_unit)
           AND public.field_app_priced_quantity(1, i.price_unit, u.stock_unit, p.product_form) IS DISTINCT FROM 1
           AND NOT (btrim(i.price_unit) ~ '^[a-zA-Z]+$' AND u.stock_unit ~ '^[a-zA-Z]+$'
                    AND public.normalize_rate_unit(u.stock_unit) IN ('gal','qt','pt','lb','ton','g','kg','l','ml')
                    AND public.normalize_rate_unit(i.price_unit) = public.normalize_rate_unit(u.stock_unit))))
ORDER BY q.id, i.section_id, i.product_id;
-- Job units may legitimately convert. Review even when today's quote differs
-- or no longer has the product, since the job still reserves real inventory.
SELECT j.quote_id, j.job_number, j.id AS job_id, c.product_id, c.quantity, c.unit, u.stock_unit
FROM public.jobs j
JOIN public.job_chemicals c ON c.job_id = j.id
JOIN public.products p ON p.id = c.product_id
CROSS JOIN LATERAL (SELECT coalesce(nullif(btrim(p.inventory_unit), ''), nullif(btrim(p.unit_size), '')) AS stock_unit) u
WHERE j.deleted_at IS NULL AND j.status IN ('scheduled','in_progress')
  AND c.customer_supplied IS NOT TRUE
  AND (u.stock_unit IS NULL OR nullif(btrim(c.unit), '') IS NULL
       OR NOT public._unit_matches_stock_unit(c.unit, u.stock_unit))
ORDER BY j.quote_id, j.id, c.product_id;
ROLLBACK;
