-- #2969: get_sales_report_with_total (migration 20270423150000_sales_report_distinct_total).
-- READ-ONLY. As real active profiles signed in under RLS (role authenticated):
--   A. by product, an admin's groups equal get_sales_summary_report row for row (no row added, lost or
--      changed), and for every grouping the headline order_total equals the existing monthly summary's
--      summed order counts (order_date is NOT NULL, so each order sits in exactly one month group). The
--      existing summary is slow, so it runs twice here; the prover compares all five groupings;
--   B. a sales rep with Sales Reports visible gets the admin's groups (keys, quantities, revenue and
--      counts) and total with cost, profit and margin empty;
--   C. a driver is refused; D. signed-out callers (anon), PUBLIC and service_role cannot execute it.
-- The container prover (prove-sales-distinct-total-real-schema.mjs) covers hidden-page and inactive users,
-- split payers, standing discounts and scale. Each step reads at its own statement snapshot, so a sale saved
-- while the chain runs can fail it; rerun on a quiet moment before treating a mismatch as a defect.
-- Fails before the migration. Terminal rollback.
DO $smoke$
DECLARE
  v_sig constant text := 'public.get_sales_report_with_total(text,date,date,uuid,uuid[],uuid,text,integer)';
  v_admin uuid;
  v_rep uuid;
  v_driver uuid;
  v_by text;
  v_admin_json jsonb;
  v_rep_json jsonb;
  v_total bigint;
  v_month_total bigint;
  v_n bigint;
  v_err text;
BEGIN
  IF to_regprocedure(v_sig) IS NULL THEN
    RAISE EXCEPTION 'SMOKE_PREREQ: migration 20270423150000 is not live yet, get_sales_report_with_total is missing';
  END IF;
  SELECT id INTO v_admin FROM public.profiles WHERE role = 'admin' AND is_active ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_rep FROM public.profiles
   WHERE role = 'sales_rep' AND is_active AND NOT ('sales-reports' = ANY (COALESCE(denied_pages, '{}')))
   ORDER BY created_at, id LIMIT 1;
  SELECT id INTO v_driver FROM public.profiles WHERE role = 'driver' AND is_active ORDER BY created_at, id LIMIT 1;
  IF v_admin IS NULL OR v_rep IS NULL OR v_driver IS NULL THEN
    RAISE EXCEPTION 'SMOKE_SETUP: needs an active admin, a sales rep with Sales Reports visible, and a driver';
  END IF;

  FOREACH v_by IN ARRAY ARRAY['product', 'customer', 'sales_rep', 'month', 'category'] LOOP
    -- A: admin.
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
    EXECUTE 'SET LOCAL ROLE authenticated';
    v_admin_json := public.get_sales_report_with_total(p_group_by => v_by);
    v_n := 0;
    IF v_by = 'product' THEN
    SELECT count(*) INTO v_n FROM (
      (SELECT * FROM public.get_sales_summary_report(p_group_by => v_by)
       EXCEPT ALL
       SELECT * FROM jsonb_to_recordset(v_admin_json -> 'groups') AS r(group_key text, group_id uuid,
         total_quantity numeric, total_revenue numeric, total_cost numeric, total_profit numeric, margin_pct numeric,
         order_count bigint, line_count bigint))
      UNION ALL
      (SELECT * FROM jsonb_to_recordset(v_admin_json -> 'groups') AS r(group_key text, group_id uuid,
         total_quantity numeric, total_revenue numeric, total_cost numeric, total_profit numeric, margin_pct numeric,
         order_count bigint, line_count bigint)
       EXCEPT ALL
       SELECT * FROM public.get_sales_summary_report(p_group_by => v_by))
    ) d;
    END IF;
    EXECUTE 'RESET ROLE';
    IF v_n <> 0 THEN
      RAISE EXCEPTION 'SMOKE_FAIL: (A) % groups differ from get_sales_summary_report in % rows', v_by, v_n;
    END IF;
    v_total := (v_admin_json ->> 'order_total')::bigint;
    IF v_month_total IS NULL THEN
      EXECUTE 'SET LOCAL ROLE authenticated';
      SELECT COALESCE(sum(order_count), 0) INTO v_month_total FROM public.get_sales_summary_report(p_group_by => 'month');
      EXECUTE 'RESET ROLE';
    END IF;
    IF v_total IS DISTINCT FROM v_month_total THEN
      RAISE EXCEPTION 'SMOKE_FAIL: (A) % order_total % differs from the monthly summary''s %', v_by, v_total, v_month_total;
    END IF;

    -- B: rep.
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_rep, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_rep::text, true);
    EXECUTE 'SET LOCAL ROLE authenticated';
    v_rep_json := public.get_sales_report_with_total(p_group_by => v_by);
    EXECUTE 'RESET ROLE';
    IF (v_rep_json ->> 'order_total')::bigint IS DISTINCT FROM v_total THEN
      RAISE EXCEPTION 'SMOKE_FAIL: (B) % rep total % differs from admin %', v_by, v_rep_json ->> 'order_total', v_total;
    END IF;
    SELECT count(*) INTO v_n FROM jsonb_array_elements(v_rep_json -> 'groups') g
     WHERE g ->> 'total_cost' IS NOT NULL OR g ->> 'total_profit' IS NOT NULL OR g ->> 'margin_pct' IS NOT NULL;
    IF v_n <> 0 THEN
      RAISE EXCEPTION 'SMOKE_FAIL: (B) % rep sees cost, profit or margin on % groups', v_by, v_n;
    END IF;
    SELECT count(*) INTO v_n FROM (
      (SELECT g ->> 'group_key', g ->> 'group_id', g ->> 'total_quantity', g ->> 'total_revenue', g ->> 'order_count', g ->> 'line_count'
         FROM jsonb_array_elements(v_admin_json -> 'groups') g
       EXCEPT ALL
       SELECT g ->> 'group_key', g ->> 'group_id', g ->> 'total_quantity', g ->> 'total_revenue', g ->> 'order_count', g ->> 'line_count'
         FROM jsonb_array_elements(v_rep_json -> 'groups') g)
      UNION ALL
      (SELECT g ->> 'group_key', g ->> 'group_id', g ->> 'total_quantity', g ->> 'total_revenue', g ->> 'order_count', g ->> 'line_count'
         FROM jsonb_array_elements(v_rep_json -> 'groups') g
       EXCEPT ALL
       SELECT g ->> 'group_key', g ->> 'group_id', g ->> 'total_quantity', g ->> 'total_revenue', g ->> 'order_count', g ->> 'line_count'
         FROM jsonb_array_elements(v_admin_json -> 'groups') g)
    ) d;
    IF v_n <> 0 THEN
      RAISE EXCEPTION 'SMOKE_FAIL: (B) % rep groups differ from the admin''s in % rows', v_by, v_n;
    END IF;
  END LOOP;

  -- C: driver refused.
  v_err := NULL;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_driver, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_driver::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  BEGIN
    PERFORM public.get_sales_report_with_total();
  EXCEPTION WHEN OTHERS THEN
    v_err := SQLERRM;
  END;
  EXECUTE 'RESET ROLE';
  IF v_err IS NULL OR v_err NOT IN ('Access denied: admin or sales_rep role required', 'PAGE_ACCESS_DENIED: sales-reports') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (C) a driver read the sales report or failed another way: %', coalesce(v_err, 'not refused');
  END IF;

  -- D: grants.
  IF has_function_privilege('anon', v_sig, 'execute') OR has_function_privilege('service_role', v_sig, 'execute')
     OR has_function_privilege('public', v_sig, 'execute') OR NOT has_function_privilege('authenticated', v_sig, 'execute') THEN
    RAISE EXCEPTION 'SMOKE_FAIL: (D) unexpected EXECUTE grants on get_sales_report_with_total';
  END IF;

  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK';
END
$smoke$;
