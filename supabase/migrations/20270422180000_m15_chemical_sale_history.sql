-- 20270422180000_m15_chemical_sale_history.sql
-- Written 2026-12-08. STATUS: NOT APPLIED (local candidate). Working stamp; restamped at merge.
-- Record: docs/reference/migrations.d/20270422180000_m15_chemical_sale_history.md
--
-- WHAT (billing plan M15, 4 Nov: "Chemical history report: ... vendor filters, manufacturer and crop columns, one row
--   per payer on split sales"; plan Plans/2026-12-03 M15 chemical history report plan.md, OK'd by Taha 3 Dec):
--   new read-only report public.get_chemical_sale_history: what was BILLED, from posted chemical-sale invoice lines,
--   by invoice date (Chem Man's chemical history). One row per product line of a chemical-sale invoice that is
--   posted, overdue or paid and not deleted. Since M2 a Bill Split sale is one invoice per payer, so one row per
--   invoice line IS one row per payer, the quantity already apportioned by the invoices' own rule.
--   - Lines left out: charge lines (freight, service, other, standing discount), application-fee lines and any line
--     with no product. Sales tax is not an invoice line. Returns are not subtracted (as Sales Detail).
--   - Filters: dates (required, inclusive), product, customer (the payer), vendor (case-insensitive, equal),
--     manufacturer (contains, case-insensitive, literal text), category. Everything else optional.
--   - Vendor: the line's own vendor (M3) when set, else the product's.
--   - RUP: the product is RUP, or the line has a sale-time RUP sales record (not voided), or the EPA reg the row
--     shows is RUP in the registry (epa_registrations.rup_status 'yes', keyed by _normalize_epa_registration). The
--     EPA reg column shows the line's own, else the product's; the registry check uses that same number.
--     Unit is the line's own (NULL when the line has none, never today's product unit). Manufacturer and category
--     are the product's current values (lines keep no copy).
--   - Cost: unit cost is the line's cost_cents; total cost ROUND(cost_cents x quantity), the P&L rule; margin % to
--     one decimal of the line total, NULL on a $0.00 line.
--   - Split: split_group_id (invoices.invoice_group_id) and split_pct, the payer's share of that line on the sale's
--     shares (the line's own shares, else the card; the main customer the rest), as _bill_split_line_shares uses.
--   - Access: _require_page_access('reports') first (KI-119): an active admin, or an active sales rep without
--     Reports hidden; anyone else PAGE_ACCESS_DENIED. Admin: every row and column. Sales rep: only rows whose payer
--     is their own customer (a recipient in the customer's commission split, the X8 rule of 20270320110000;
--     Taha 3 Dec, M15 Q3) and unit cost, total cost and margin NULL (Mason, 2026-10-15).
--   - Missing dates or start after end: CHEMICAL_SALE_HISTORY_DATES_INVALID.
--   Read only. STABLE, SECURITY DEFINER, owner postgres, search_path public, pg_temp. EXECUTE: authenticated,
--   service_role; not PUBLIC or anon.
-- NOT CHANGED: get_chemical_history and its impl (the screen's Purchases view keeps calling it); every table,
--   policy, trigger and other function.
-- caller-analysis: get_chemical_sale_history :: new; Reports.tsx Chemical History tab, Sales view (admin, sales rep)
-- ROLLBACK (its own reviewed migration): DROP FUNCTION public.get_chemical_sale_history(date, date, uuid, uuid, text,
--   text, text); the Sales view then shows its load error until the app change is reverted. Text:
--   scripts/smoke/chemical-sale-history-reverse.sql.
-- ORDERING: independent; after 20270201100000 (_require_page_access) and 20261215110000 (order_item_shares).
SET LOCAL lock_timeout = '5s';

DO $preflight$
DECLARE
  v_missing text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'get_chemical_sale_history') THEN
    RAISE EXCEPTION 'M15_PREFLIGHT: already applied (get_chemical_sale_history exists)';
  END IF;
  IF to_regprocedure('public._require_page_access(text)') IS NULL THEN
    RAISE EXCEPTION 'M15_PREFLIGHT: _require_page_access(text) missing (20270201100000)';
  END IF;
  IF to_regclass('public.rup_sales_records') IS NULL OR to_regclass('public.epa_registrations') IS NULL
     OR to_regprocedure('public._normalize_epa_registration(text)') IS NULL THEN
    RAISE EXCEPTION 'M15_PREFLIGHT: RUP record, EPA registry or _normalize_epa_registration missing';
  END IF;
  IF to_regclass('public.order_item_shares') IS NULL OR to_regclass('public.order_shares') IS NULL THEN
    RAISE EXCEPTION 'M15_PREFLIGHT: Bill Split share tables missing (20261215110000)';
  END IF;
  -- Every column the report reads: a missing one would otherwise fail only at the first report call.
  SELECT string_agg(need.t || '.' || need.c, ', ') INTO v_missing
    FROM (VALUES
              ('invoice_items', 'id'), ('invoice_items', 'invoice_id'), ('invoice_items', 'product_id'), ('invoice_items', 'sort_order'), ('invoice_items', 'quantity'), ('invoice_items', 'unit_price_cents'), ('invoice_items', 'extended_cents'), ('invoice_items', 'cost_cents'), ('invoice_items', 'vendor'), ('invoice_items', 'acres'), ('invoice_items', 'epa_registration'), ('invoice_items', 'unit_size'), ('invoice_items', 'charge_type'), ('invoice_items', 'is_application_fee'), ('invoice_items', 'order_item_id'),
              ('invoices', 'id'), ('invoices', 'invoice_date'), ('invoices', 'invoice_number'), ('invoices', 'customer_id'), ('invoices', 'crop_type'), ('invoices', 'invoice_group_id'), ('invoices', 'order_id'), ('invoices', 'invoice_type'), ('invoices', 'status'), ('invoices', 'deleted_at'),
              ('customers', 'id'), ('customers', 'farm_name'), ('customers', 'account_number'), ('customers', 'default_commission_split'),
              ('products', 'id'), ('products', 'product_name'), ('products', 'epa_registration'), ('products', 'manufacturer'), ('products', 'vendor'), ('products', 'category'), ('products', 'is_rup'),
              ('orders', 'id'), ('orders', 'customer_id'),
              ('order_items', 'id'), ('order_items', 'order_id'), ('order_item_field_allocations', 'order_item_id'),
              ('order_item_shares', 'order_item_id'), ('order_item_shares', 'customer_id'), ('order_item_shares', 'split_percentage'),
              ('order_shares', 'order_id'), ('order_shares', 'customer_id'), ('order_shares', 'split_percentage'),
              ('rup_sales_records', 'invoice_id'), ('rup_sales_records', 'invoice_item_id'), ('rup_sales_records', 'voided_at'),
              ('epa_registrations', 'epa_registration'), ('epa_registrations', 'rup_status'),
              ('profiles', 'id'), ('profiles', 'is_active'), ('profiles', 'role')
         ) AS need(t, c)
   WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns ic
                      WHERE ic.table_schema = 'public' AND ic.table_name = need.t AND ic.column_name = need.c);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'M15_PREFLIGHT: a column the report reads is missing: %', v_missing;
  END IF;
END
$preflight$;

CREATE FUNCTION public.get_chemical_sale_history(
  p_start_date date,
  p_end_date date,
  p_product_id uuid DEFAULT NULL,
  p_customer_id uuid DEFAULT NULL,
  p_vendor text DEFAULT NULL,
  p_manufacturer text DEFAULT NULL,
  p_category text DEFAULT NULL
)
RETURNS TABLE(invoice_date date, invoice_id uuid, invoice_number text, invoice_item_id uuid, line_order integer,
              customer_id uuid, customer_name text, account_number text,
              product_id uuid, product_name text, epa_registration text, manufacturer text, vendor text,
              category text, is_rup boolean, crop text, acres numeric, quantity numeric, unit text,
              unit_price_cents bigint, total_cents bigint, unit_cost_cents bigint, total_cost_cents bigint,
              margin_pct numeric, split_group_id uuid, split_pct numeric)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_admin boolean;
  v_vendor text := NULLIF(lower(btrim(p_vendor)), '');
  v_mfg text := NULLIF(lower(btrim(p_manufacturer)), '');
  v_category text := NULLIF(btrim(p_category), '');
BEGIN
  -- KI-119: Settings > Page Access first. Passes only an active admin or an active sales rep with Reports shown.
  PERFORM public._require_page_access('reports');
  v_admin := EXISTS (SELECT 1 FROM public.profiles pr WHERE pr.id = v_actor AND pr.is_active AND pr.role = 'admin');
  IF p_start_date IS NULL OR p_end_date IS NULL OR p_start_date > p_end_date THEN
    RAISE EXCEPTION 'CHEMICAL_SALE_HISTORY_DATES_INVALID: a start and end date are required, start on or before end'
      USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT i.invoice_date, i.id, i.invoice_number, ii.id, ii.sort_order,
         i.customer_id, c.farm_name, c.account_number,
         p.id, p.product_name, l.epa, p.manufacturer, l.vendor,
         p.category,
         COALESCE(p.is_rup, false)
           OR EXISTS (SELECT 1 FROM public.rup_sales_records rs
                       WHERE rs.invoice_id = i.id AND rs.invoice_item_id = ii.id AND rs.voided_at IS NULL)
           -- The registry is keyed by the normalized number (as the RUP sales check joins it); the number checked is
           -- the one the row shows. A product flagged RUP is RUP whatever number the line kept.
           OR EXISTS (SELECT 1 FROM public.epa_registrations er
                       WHERE er.epa_registration = public._normalize_epa_registration(l.epa)
                         AND er.rup_status = 'yes'),
         i.crop_type, ii.acres, ii.quantity, NULLIF(btrim(ii.unit_size), ''),
         ii.unit_price_cents, ii.extended_cents,
         -- Cost, total cost and margin are admin-only (Mason, 2026-10-15).
         CASE WHEN v_admin THEN ii.cost_cents END,
         CASE WHEN v_admin THEN l.cost END,
         CASE WHEN v_admin AND ii.extended_cents <> 0
              THEN ROUND((ii.extended_cents - l.cost) * 100.0 / ii.extended_cents, 1) END,
         i.invoice_group_id, sp.pct
    FROM public.invoice_items ii
    JOIN public.invoices i ON i.id = ii.invoice_id
    JOIN public.customers c ON c.id = i.customer_id
    JOIN public.products p ON p.id = ii.product_id
   CROSS JOIN LATERAL (SELECT COALESCE(NULLIF(btrim(ii.vendor), ''), NULLIF(btrim(p.vendor), '')) AS vendor,
                              COALESCE(NULLIF(btrim(ii.epa_registration), ''), NULLIF(btrim(p.epa_registration), '')) AS epa,
                              ROUND(ii.cost_cents * ii.quantity)::bigint AS cost) l
    -- The payer's share of this line on a Bill Split sale: the line's own shares, else the card; the main customer
    -- has the rest (the same shares _bill_split_line_shares bills by). An order split by field and acre
    -- (order_item_field_allocations, create_split_invoices_from_order) bills by acres and each field's owners, not by
    -- these shares, so its rows show a plain "Split" with no percent rather than a wrong one.
    LEFT JOIN LATERAL (
      SELECT NULLIF(COALESCE(sum(n.pct) FILTER (WHERE n.customer_id = i.customer_id), 0)
                    + CASE WHEN i.customer_id = o.customer_id THEN 100 - COALESCE(sum(n.pct), 0) ELSE 0 END, 0) AS pct
        FROM public.orders o
        LEFT JOIN LATERAL (
          SELECT x.customer_id, x.split_percentage AS pct
            FROM public.order_item_shares x WHERE x.order_item_id = ii.order_item_id
          UNION ALL
          SELECT s.customer_id, s.split_percentage
            FROM public.order_shares s
           WHERE s.order_id = o.id
             AND NOT EXISTS (SELECT 1 FROM public.order_item_shares x WHERE x.order_item_id = ii.order_item_id)
        ) n ON true
       WHERE o.id = i.order_id
       GROUP BY o.customer_id
    ) sp ON i.invoice_group_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM public.order_item_field_allocations fa
                         JOIN public.order_items foi ON foi.id = fa.order_item_id
                        WHERE foi.order_id = i.order_id)
   WHERE i.invoice_type = 'chemical_sale'
     AND i.status IN ('posted', 'overdue', 'paid')
     AND i.deleted_at IS NULL
     AND i.invoice_date BETWEEN p_start_date AND p_end_date
     AND ii.charge_type IS NULL
     AND ii.is_application_fee IS NOT TRUE
     AND (p_product_id IS NULL OR ii.product_id = p_product_id)
     AND (p_customer_id IS NULL OR i.customer_id = p_customer_id)
     AND (v_vendor IS NULL OR lower(l.vendor) = v_vendor)
     AND (v_mfg IS NULL OR strpos(lower(COALESCE(p.manufacturer, '')), v_mfg) > 0)
     AND (v_category IS NULL OR btrim(p.category) = v_category)
     -- A sales rep: only their own customers (a recipient in the payer's commission split; X8, 20270320110000).
     AND (v_admin OR EXISTS (
           SELECT 1
             FROM jsonb_array_elements(
                    CASE WHEN jsonb_typeof(c.default_commission_split -> 'splits') = 'array'
                         THEN c.default_commission_split -> 'splits' ELSE '[]'::jsonb END) AS s(elem)
            WHERE jsonb_typeof(s.elem) = 'object'
              AND lower(btrim(s.elem ->> 'recipient_user_id')) = v_actor::text))
   ORDER BY i.invoice_date, i.invoice_number, ii.sort_order, ii.id;
END;
$function$;

COMMENT ON FUNCTION public.get_chemical_sale_history(date, date, uuid, uuid, text, text, text) IS
  'M15 (2026-12-08): billed chemical-sale product lines (posted, overdue, paid), one row per payer invoice line, by invoice date. Reports page access first; admins all rows with cost and margin; sales reps own customers only, no cost or margin.';

ALTER FUNCTION public.get_chemical_sale_history(date, date, uuid, uuid, text, text, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_chemical_sale_history(date, date, uuid, uuid, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_chemical_sale_history(date, date, uuid, uuid, text, text, text) TO authenticated, service_role;

DO $postflight$
DECLARE
  v_fn pg_proc;
BEGIN
  SELECT * INTO v_fn FROM pg_proc WHERE oid = 'public.get_chemical_sale_history(date, date, uuid, uuid, text, text, text)'::regprocedure;
  IF NOT v_fn.prosecdef OR v_fn.provolatile <> 's'
     OR pg_get_userbyid(v_fn.proowner) <> 'postgres'
     OR v_fn.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp'] THEN
    RAISE EXCEPTION 'M15_POSTFLIGHT: owner, volatility, SECURITY DEFINER or search_path';
  END IF;
  IF has_function_privilege('anon', v_fn.oid, 'EXECUTE')
     OR NOT has_function_privilege('authenticated', v_fn.oid, 'EXECUTE')
     OR NOT has_function_privilege('service_role', v_fn.oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'M15_POSTFLIGHT: grants';
  END IF;
  -- Exactly these grantees: a default privilege for another role would survive the REVOKE above.
  IF EXISTS (SELECT 1 FROM aclexplode(v_fn.proacl) a
              WHERE a.grantee = 0 OR pg_get_userbyid(a.grantee) NOT IN ('postgres', 'authenticated', 'service_role')) THEN
    RAISE EXCEPTION 'M15_POSTFLIGHT: an unexpected role can run the report';
  END IF;
END
$postflight$;
