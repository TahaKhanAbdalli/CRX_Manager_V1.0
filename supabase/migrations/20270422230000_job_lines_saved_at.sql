-- Field lane A (Mason, 2026-12-10, option A): when the office has saved a job's products since the last tank, the
-- mixer's next tank starts fresh from the office's current plan; otherwise it repeats the last tank exactly. The tablet
-- needs to know when the job's planned lines were last saved, so each line records it:
--   * job_chemicals.saved_at, set on insert (save_job deletes and re-inserts a job's lines on every save) and bumped by a
--     trigger when a planned field changes in place;
--   * get_mixable_job_recipe returns it with each line (same callers, same rows, one more column).
-- No price, cost or stock change. job_chemicals grants reads column by column (20261022101000), so saved_at gets the
-- same read grants as the table's other plain columns; it is a time, not a price.

SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF to_regprocedure('public.get_mixable_job_recipe(uuid)') IS NULL THEN
    RAISE EXCEPTION 'PREFLIGHT: get_mixable_job_recipe(uuid) (20270417200000) must be applied first';
  END IF;
  -- Replace only the body 20270417200000 installed, so a later change to it is never silently undone.
  IF (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc
       WHERE oid = 'public.get_mixable_job_recipe(uuid)'::regprocedure) IS DISTINCT FROM 'd281c242ae5eecc7c319bc481a47ce3e' THEN
    RAISE EXCEPTION 'PREFLIGHT: get_mixable_job_recipe(uuid) is not the 20270417200000 body; rebase and review';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = 'public.job_chemicals'::regclass
              AND a.attname = 'saved_at' AND NOT a.attisdropped) THEN
    RAISE EXCEPTION 'PREFLIGHT: job_chemicals.saved_at already exists';
  END IF;
END;
$preflight$;

-- Existing rows take the migration's time (now() is stable, so no table rewrite); every job therefore starts its next
-- tank from the plan once after this applies. New rows and edits then take clock_timestamp(), the moment the row is
-- written, not the start of a long save, so a tank confirmed during an office save is not ordered after it (Luna MED).
ALTER TABLE public.job_chemicals ADD COLUMN saved_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE public.job_chemicals ALTER COLUMN saved_at SET DEFAULT clock_timestamp();
COMMENT ON COLUMN public.job_chemicals.saved_at IS
  'When this planned line was last saved: insert time (save_job re-inserts a job''s lines) or the last in-place change to a planned field. The mixer starts a fresh tank from the plan when it is later than the last tank (20270422200000).';
GRANT SELECT (saved_at) ON public.job_chemicals TO authenticated;
GRANT REFERENCES (saved_at) ON public.job_chemicals TO authenticated;

CREATE FUNCTION public._job_chemicals_touch_saved_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  NEW.saved_at := clock_timestamp();
  RETURN NEW;
END;
$function$;
ALTER FUNCTION public._job_chemicals_touch_saved_at() OWNER TO postgres;
REVOKE ALL ON FUNCTION public._job_chemicals_touch_saved_at() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER job_chemicals_touch_saved_at
  BEFORE UPDATE OF product_id, rate_per_acre, rate_unit, unit, warehouse, source_vendor_id, customer_supplied, sort_order, diluent_rate
  ON public.job_chemicals
  FOR EACH ROW
  WHEN ((OLD.product_id, OLD.rate_per_acre, OLD.rate_unit, OLD.unit, OLD.warehouse, OLD.source_vendor_id, OLD.customer_supplied, OLD.sort_order, OLD.diluent_rate)
        IS DISTINCT FROM (NEW.product_id, NEW.rate_per_acre, NEW.rate_unit, NEW.unit, NEW.warehouse, NEW.source_vendor_id, NEW.customer_supplied, NEW.sort_order, NEW.diluent_rate))
  EXECUTE FUNCTION public._job_chemicals_touch_saved_at();

-- The return shape gains a column, so the function is dropped and created again in this transaction with the same
-- body, checks, owner, grants and comment as 20270417200000.
DROP FUNCTION public.get_mixable_job_recipe(uuid);
CREATE FUNCTION public.get_mixable_job_recipe(p_job_id uuid)
RETURNS TABLE(job_chemical_id uuid, job_id uuid, product_id uuid, product_name text, rate_per_acre numeric,
  rate_unit text, unit text, diluent_rate numeric, sort_order integer, warehouse text,
  source_vendor_id uuid, source_label text, customer_supplied boolean, saved_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $function$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  -- Same callers as get_mixable_jobs and confirm_field_load.
  IF NOT EXISTS(SELECT 1 FROM public.profiles p WHERE p.id=auth.uid() AND p.is_active
      AND (p.role='admin' OR (p.role='sales_rep' AND NOT coalesce('jobs'=ANY(p.denied_pages),false)) OR p.role='applicator')) THEN
    RAISE EXCEPTION 'INSUFFICIENT_ROLE';
  END IF;
  -- Same jobs as get_mixable_jobs lists; a missing job gets the same answer as a closed one.
  IF NOT EXISTS(SELECT 1 FROM public.jobs j WHERE j.id=p_job_id AND j.stock_path='batch'
      AND j.status IN ('scheduled','in_progress') AND j.deleted_at IS NULL AND j.invoice_id IS NULL) THEN
    RAISE EXCEPTION 'JOB_NOT_MIXABLE: This job is not an open batch job.';
  END IF;
  RETURN QUERY
  SELECT jc.id, jc.job_id, jc.product_id, pr.product_name::text, jc.rate_per_acre::numeric, jc.rate_unit::text,
    jc.unit::text, jc.diluent_rate::numeric, jc.sort_order::integer,
    -- The stock location confirm_field_load draws from for this line.
    COALESCE(NULLIF(btrim(jc.warehouse),''),'Main Warehouse')::text,
    jc.source_vendor_id,
    (CASE WHEN sv.is_customer_source THEN '(customer)' ELSE sv.name END)::text,
    COALESCE(sv.is_customer_source,false),
    jc.saved_at
  FROM public.job_chemicals jc
  LEFT JOIN public.products pr ON pr.id=jc.product_id
  LEFT JOIN public.vendors sv ON sv.id=jc.source_vendor_id
  WHERE jc.job_id=p_job_id
  ORDER BY jc.sort_order,jc.id;
END;
$function$;
ALTER FUNCTION public.get_mixable_job_recipe(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_mixable_job_recipe(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_mixable_job_recipe(uuid) TO authenticated;
COMMENT ON FUNCTION public.get_mixable_job_recipe(uuid) IS
  'Mixer tank recipe for one open batch job get_mixable_jobs lists: planned lines with product, rate, unit, diluent, stock location, source (customer_supplied from vendors.is_customer_source, as confirm_field_load) and when each line was last saved. Active admin, jobs-page sales rep or applicator; no prices or costs (20270417200000, saved_at 20270422200000).';
