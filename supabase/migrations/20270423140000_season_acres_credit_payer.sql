-- Season acres report credits whoever pays for each field (#3150 audit, Taha 2026-12-09; Mason 2026-12-10).
-- Record: docs/reference/migrations.d/20270423140000_season_acres_credit_payer.md
-- WHAT: re-creates get_field_season_acres_report from 20270419180000 with one change: a row's grower is the payer of
-- that field on that job (the job's saved split, else the field's Field Setup split, via _job_transfer_shares_20270207,
-- the same rows Create Invoice bills), not the job's customer. A field split between payers gives one row per payer
-- with that payer's share of the acres, so totals_by_grower matches the invoices; the field and service totals are
-- unchanged. A pass with no field, or a field with no split on the job, stays on the job's customer as before.
-- Same signature, owner, grants, office-only check; read only; no rows written.
-- ROLLBACK (its own reviewed forward migration): CREATE OR REPLACE with the 20270419180000 body.
SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF (SELECT md5(replace(p.prosrc, chr(13), '')) FROM pg_catalog.pg_proc p
       WHERE p.oid = pg_catalog.to_regprocedure('public.get_field_season_acres_report(integer, uuid)'))
     IS DISTINCT FROM '95b6fa3823a2b59637ebcce75b39c953' THEN
    RAISE EXCEPTION 'SEASON_ACRES_PAYER_PREFLIGHT: get_field_season_acres_report is not the 20270419180000 body';
  END IF;
  IF pg_catalog.to_regprocedure('public._job_transfer_shares_20270207(uuid)') IS NULL THEN
    RAISE EXCEPTION 'SEASON_ACRES_PAYER_PREFLIGHT: _job_transfer_shares_20270207 is missing';
  END IF;
END $preflight$;

-- Season acres (S34): one row per work-entry field and payer with sprayed acres (plus 2.2 note-only passes, no field
-- and no acres), on the season's jobs that are neither deleted nor cancelled, optionally one service. Passes the
-- office removed in review are left out. The date is the pass's spray day when set. products lists what was in
-- the tank for that pass, from its load segments (2.2); a pass with no segments lists none. billed_by_crx is the
-- job's copied flag. No price or cost column.
CREATE OR REPLACE FUNCTION public.get_field_season_acres_report(
  p_season integer,
  p_application_service_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF NOT public._field_report_office_caller() THEN RAISE EXCEPTION 'INSUFFICIENT_ROLE'; END IF;
  IF p_season IS NULL THEN RAISE EXCEPTION 'SEASON_REQUIRED'; END IF;

  WITH entry AS (
    -- An older entry with acres only on the record (no per-field rows) is one row with no field (Sol gate r2).
    SELECT jar.id AS record_id, jarf.id AS record_field_id, COALESCE(jar.spray_date, jar.application_date) AS application_date,
           j.id AS job_id, j.job_number, c.id AS grower_id, c.farm_name AS grower_name,
           jarf.field_id, f.field_name, jarf.extra_field_note AS note,
           -- #3150 audit: each payer is credited their share of the field, as the invoice bills it (exact; a sole
           -- payer's row keeps the acres as stored)
           -- a split may total 99.99-100.01%; each share is its part of that total, as Create Invoice splits it
           CASE WHEN pay.split_pct IS NULL OR pay.split_pct = pay.pct_total
                THEN CASE WHEN jarf.id IS NULL THEN jar.applied_acres ELSE COALESCE(jarf.applied_acres, 0) END
                ELSE trim_scale(round(COALESCE(jarf.applied_acres, 0) * pay.split_pct / pay.pct_total, 6)) END AS acres,
           public._field_work_pass_products(jar.id) AS products,
           j.application_service_id, s.name AS application_service_name,
           j.application_service_vendor_id AS outside_vendor_id, vn.name AS outside_vendor_name,
           COALESCE(j.application_service_bills_customer, false) AS billed_by_crx  -- no service: no application fee
      FROM public.job_applied_records jar
      LEFT JOIN public.job_applied_record_fields jarf ON jarf.application_record_id = jar.id
      JOIN public.jobs j ON j.id = jar.job_id
      -- The grower is whoever pays for the field on this job (Mason, 2026-12-10: matches the invoice): the job's saved
      -- split, else the field's Field Setup split (_job_transfer_shares_20270207, what Create Invoice bills). A pass
      -- with no field, or a field with no split on this job, stays on the job's customer.
      LEFT JOIN LATERAL (SELECT s.customer_id, s.split_pct, sum(s.split_pct) OVER () AS pct_total
                           FROM public._job_transfer_shares_20270207(j.id) s
                          WHERE s.field_id = jarf.field_id) pay ON jarf.field_id IS NOT NULL
      JOIN public.customers c ON c.id = COALESCE(pay.customer_id, j.customer_id)
      LEFT JOIN public.fields f ON f.id = jarf.field_id
      LEFT JOIN public.application_services s ON s.id = j.application_service_id
      LEFT JOIN public.vendors vn ON vn.id = j.application_service_vendor_id
     -- a legacy job with no stored season counts in the season of its date (the season calendar's rule)
     WHERE COALESCE(j.season, public.compute_season(COALESCE(j.job_date, j.created_at::date))) = p_season AND j.deleted_at IS NULL AND j.status <> 'cancelled'
       AND (p_application_service_id IS NULL OR j.application_service_id = p_application_service_id)
       AND jar.review_decision IS DISTINCT FROM 'removed'
       AND (jarf.applied_acres > 0 OR (jarf.id IS NOT NULL AND jarf.field_id IS NULL)
            OR (jarf.id IS NULL AND jar.applied_acres > 0))
  )
  SELECT jsonb_build_object(
    'season', p_season,
    'application_service_id', p_application_service_id,
    'rows', COALESCE((SELECT jsonb_agg(to_jsonb(e) ORDER BY e.application_date, e.grower_name, e.field_name, e.record_field_id, e.grower_id)
                        FROM entry e), '[]'::jsonb),
    'totals_by_service', COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'application_service_id', t.application_service_id, 'application_service_name', t.application_service_name,
          'acres', t.acres) ORDER BY t.application_service_name NULLS LAST)
        FROM (SELECT application_service_id, application_service_name, sum(acres) AS acres
                FROM entry GROUP BY application_service_id, application_service_name) t), '[]'::jsonb),
    'totals_by_grower', COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'grower_id', t.grower_id, 'grower_name', t.grower_name, 'acres', t.acres) ORDER BY t.grower_name)
        FROM (SELECT grower_id, grower_name, sum(acres) AS acres FROM entry GROUP BY grower_id, grower_name) t), '[]'::jsonb)
  ) INTO v_result;
  RETURN v_result;
END;
$function$;
ALTER FUNCTION public.get_field_season_acres_report(integer, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_field_season_acres_report(integer, uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_field_season_acres_report(integer, uuid) TO authenticated;

DO $postflight$
BEGIN
  IF (SELECT count(*) FROM pg_catalog.pg_proc WHERE proname = 'get_field_season_acres_report'
        AND pronamespace = 'public'::regnamespace) <> 1
     OR NOT (SELECT prosecdef FROM pg_catalog.pg_proc
              WHERE oid = 'public.get_field_season_acres_report(integer, uuid)'::regprocedure)
     OR has_function_privilege('anon', 'public.get_field_season_acres_report(integer, uuid)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.get_field_season_acres_report(integer, uuid)', 'EXECUTE')
     OR position('_job_transfer_shares_20270207' IN (SELECT prosrc FROM pg_catalog.pg_proc
              WHERE oid = 'public.get_field_season_acres_report(integer, uuid)'::regprocedure)) = 0 THEN
    RAISE EXCEPTION 'SEASON_ACRES_PAYER_POSTFLIGHT: report function shape or grants are wrong';
  END IF;
END $postflight$;
