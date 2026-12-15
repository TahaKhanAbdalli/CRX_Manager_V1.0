-- #3546. Keep the private scheduler behind the existing actor-bound receipt wrapper.
-- Built on #3886's body (20270428130000, md5 265decfe...), keeping its booking-rep check. No backfill.
-- Reverse restores the 20270428130000 implementation.
SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure('public._create_job_from_quote_section_replay_impl_20261015(uuid,uuid,uuid,text)')
      AND md5(replace(p.prosrc, chr(13), '')) = '265decfe838f71b3d72d536aa13b1c9b'
      AND p.proowner = 'postgres'::regrole AND p.prosecdef
      AND p.proconfig = ARRAY['search_path=public, pg_temp']::text[]
      AND p.proacl IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee <> p.proowner)
  ) THEN
    RAISE EXCEPTION 'SCHEDULE_PREFLIGHT: unexpected scheduling body, owner, mode, search path or grants';
  END IF;
END;
$preflight$;

CREATE OR REPLACE FUNCTION public._create_job_from_quote_section_replay_impl_20261015(p_quote_id uuid, p_section_id uuid, p_performed_by uuid, p_idempotency_key text DEFAULT NULL::text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_actor uuid;
  v_existing jsonb; v_quote RECORD; v_section RECORD; v_item RECORD;
  v_job_id uuid; v_job_number text; v_job_date date; v_season integer;
  v_total_acres numeric := 0; v_total_cost_cents bigint := 0;
  v_total_price_cents bigint := 0; v_sort integer := 0;
BEGIN
  v_actor := auth.uid();
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN RAISE EXCEPTION 'ACTOR_MISMATCH'; END IF;
  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = v_actor AND is_active = true AND role IN ('admin', 'sales_rep')) THEN RAISE EXCEPTION 'INSUFFICIENT_ROLE'; END IF;

  IF p_idempotency_key IS NOT NULL THEN
    SELECT result INTO v_existing FROM idempotency_keys WHERE idempotency_key = p_idempotency_key AND operation = 'create_job_from_quote_section';
    IF v_existing IS NOT NULL THEN RETURN v_existing; END IF;
  END IF;

  -- U5 (Codex P2): lock the quote BEFORE the status checks so a concurrent
  -- convert/close (each takes this same row lock first) serializes with job
  -- scheduling — a plain read could pass the guards on a booking another
  -- transaction is mid-way through accepting or closing.
  SELECT q.* INTO v_quote FROM quotes q WHERE q.id = p_quote_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Quote not found: %', p_quote_id; END IF;
  -- #3866 (Mason 2026-12-14): only an active admin, or the active sales rep saved as the booking's rep, may
  -- schedule from it. Read under the row lock above, so an admin changing the rep serializes with this call.
  IF NOT EXISTS (SELECT 1 FROM profiles pr WHERE pr.id = v_actor AND pr.is_active = true
                   AND (pr.role = 'admin' OR (pr.role = 'sales_rep' AND pr.id = v_quote.salesman_id))) THEN
    RAISE EXCEPTION 'QUOTE_NOT_YOUR_BOOKING: only this booking''s rep or an admin can schedule a job from it' USING ERRCODE = '42501';
  END IF;
  IF NOT v_quote.is_planned THEN RAISE EXCEPTION 'Quote must be marked as planned to schedule a job'; END IF;

  -- U5<<< #103: an 'accepted' booking was converted to a chemical SALE (order +
  -- delivery). Scheduling a job from it would re-reserve/double-count the same
  -- product. Block with a distinct token so the UI can point the user to a
  -- standalone job instead. (finding #103, CONFIRMED 2026-07-05)
  IF v_quote.status = 'accepted' THEN
    RAISE EXCEPTION 'QUOTE_ALREADY_CONVERTED: quote % was accepted and converted to a chemical sale (order) — create a standalone job instead of scheduling from this booking', v_quote.quote_number;
  END IF;
  -- >>>U5

  IF v_quote.status IN ('declined', 'expired', 'cancelled', 'closed_by_application', 'closed_short') THEN
    RAISE EXCEPTION 'Cannot schedule job from quote with status: %', v_quote.status;
  END IF;

  -- PRICE LOCK (20261027040000): a job copies the section's prices into job_chemicals, so a
  -- sent booking schedules only at the prices, lines and customer it was last sent with. A
  -- planned draft that was never sent may still be scheduled at its own prices (Mason, 2026-10-14).
  PERFORM public._assert_quote_prices_as_sent(p_quote_id);

  SELECT qs.* INTO v_section FROM quote_sections qs WHERE qs.id = p_section_id AND qs.quote_id = p_quote_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Section not found or does not belong to quote'; END IF;

  IF EXISTS (SELECT 1 FROM jobs WHERE quote_section_id = p_section_id AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'A job already exists for this quote section. Delete or cancel the existing job first.';
  END IF;

  v_job_date := COALESCE(v_section.needed_by_date, (now() AT TIME ZONE 'America/Chicago')::date);
  v_season := CASE WHEN EXTRACT(MONTH FROM v_job_date) >= 10
    THEN EXTRACT(YEAR FROM v_job_date)::integer + 1 ELSE EXTRACT(YEAR FROM v_job_date)::integer END;
  v_job_number := next_job_number();

  INSERT INTO jobs (
    job_number, customer_id, status, job_date, notes, season, quote_id, quote_section_id,
    total_acres, total_cost_cents, total_price_cents, created_by,
    -- U8 (#99): snapshot the booking's commission split onto the job so pay attribution
    -- is locked at scheduling time (the same snapshot rule orders follow — a later quote
    -- or customer split edit must not re-attribute an already-scheduled job).
    commission_split
  ) VALUES (
    v_job_number, v_quote.customer_id, 'scheduled', v_job_date,
    COALESCE(v_section.section_name, 'Untitled') || COALESCE(': ' || v_section.section_header_notes, ''),
    v_season, p_quote_id, p_section_id, 0, 0, 0, v_actor,
    -- Codex R4 P1: a quote with no split locks the empty sentinel (no commission,
    -- order-channel parity) — NULL is reserved for pre-U8 jobs.
    COALESCE(v_quote.commission_split, '{"splits":[]}'::jsonb)
  ) RETURNING id INTO v_job_id;

  IF v_section.field_id IS NOT NULL THEN
    SELECT COALESCE(MAX(qi.acres), 0) INTO v_total_acres FROM quote_items qi WHERE qi.section_id = p_section_id;
    INSERT INTO job_fields (job_id, field_id, acres_to_treat, sort_order) VALUES (v_job_id, v_section.field_id, v_total_acres, 1);
  END IF;

  FOR v_item IN
    SELECT qi.product_id, qi.total_units_needed, qi.price_unit, qi.actual_rate, qi.rate_unit,
           qi.price_per_unit, qi.current_cost, qi.acres, qi.sort_order, qi.unit_size AS quantity_unit, p.product_form,
           COALESCE(NULLIF(btrim(p.inventory_unit), ''), NULLIF(btrim(p.unit_size), '')) AS stock_unit
    FROM quote_items qi JOIN products p ON p.id = qi.product_id
    WHERE qi.section_id = p_section_id ORDER BY qi.sort_order
  LOOP
    -- The quantity is already in stock units. Never relabel it as a different price unit.
    IF v_item.stock_unit IS NULL
       OR NOT public._unit_matches_stock_unit(v_item.quantity_unit, v_item.stock_unit)
       -- Also accept a spelling the job converter maps one-to-one (fluid ounce to fl oz).
       OR (NOT public._unit_matches_stock_unit(v_item.price_unit, v_item.stock_unit)
           AND public.field_app_priced_quantity(1, v_item.price_unit, v_item.stock_unit, v_item.product_form) IS DISTINCT FROM 1
           AND NOT (btrim(v_item.price_unit) ~ '^[a-zA-Z]+$' AND v_item.stock_unit ~ '^[a-zA-Z]+$'
                    AND public.normalize_rate_unit(v_item.stock_unit) IN ('gal','qt','pt','lb','ton','g','kg','l','ml')
                    AND public.normalize_rate_unit(v_item.price_unit) = public.normalize_rate_unit(v_item.stock_unit))) THEN
      RAISE EXCEPTION 'JOB_QUOTE_UNIT_MISMATCH';
    END IF;
    v_sort := v_sort + 1;
    INSERT INTO job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit,
      cost_per_unit_cents, price_per_unit_cents, sort_order
    ) VALUES (v_job_id, v_item.product_id, COALESCE(v_item.total_units_needed, 0),
      v_item.stock_unit, v_item.actual_rate, v_item.rate_unit,
      ROUND(COALESCE(v_item.current_cost, 0) * 100)::bigint,
      ROUND(COALESCE(v_item.price_per_unit, 0) * 100)::bigint, v_sort);
    v_total_cost_cents := v_total_cost_cents + ROUND(COALESCE(v_item.current_cost, 0) * COALESCE(v_item.total_units_needed, 0) * 100)::bigint;
    v_total_price_cents := v_total_price_cents + ROUND(COALESCE(v_item.price_per_unit, 0) * COALESCE(v_item.total_units_needed, 0) * 100)::bigint;
  END LOOP;

  IF v_total_acres = 0 THEN
    SELECT COALESCE(MAX(qi.acres), 0) INTO v_total_acres FROM quote_items qi WHERE qi.section_id = p_section_id;
  END IF;
  UPDATE jobs SET total_acres = v_total_acres, total_cost_cents = v_total_cost_cents, total_price_cents = v_total_price_cents WHERE id = v_job_id;

  -- F1<<< 42P01 fix (plpgsql_check, 2026-06-10): the logging INSERT targeted
  -- the old log relation (named in the migration header; deliberately NOT
  -- spelled here — this comment lands in prosrc, and the self-verification
  -- block asserts the old relation name appears NOWHERE in the deployed
  -- body), which does not exist — every call aborted here at runtime.
  -- Re-pointed to activity_feed using its live column shape, the exact
  -- pattern draw_down_quote logs with; the old jsonb details payload
  -- (job_number / quote_id / quote_number / section_name) is folded into the
  -- description text. Event token 'job_created_from_quote' kept.
  INSERT INTO activity_feed (event_type, description, performed_by,
    related_entity_type, related_entity_id, customer_id)
  VALUES ('job_created_from_quote',
    'Job ' || v_job_number || ' scheduled from quote ' || v_quote.quote_number ||
    COALESCE(' — section ' || v_section.section_name, ''),
    v_actor, 'job', v_job_id, v_quote.customer_id);
  -- >>>F1

  IF p_idempotency_key IS NOT NULL THEN
    INSERT INTO idempotency_keys (idempotency_key, operation, result)
    VALUES (p_idempotency_key, 'create_job_from_quote_section', jsonb_build_object('job_id', v_job_id));
  END IF;

  RETURN jsonb_build_object('job_id', v_job_id);
END;
$function$;
REVOKE ALL ON FUNCTION public._create_job_from_quote_section_replay_impl_20261015(uuid,uuid,uuid,text) FROM PUBLIC, anon, authenticated, service_role;

DO $postflight$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure('public._create_job_from_quote_section_replay_impl_20261015(uuid,uuid,uuid,text)')
      AND md5(replace(p.prosrc, chr(13), '')) = '64a8dd0ca3457e3408a8e3a5dd3f43b4'
      AND p.proowner = 'postgres'::regrole AND p.prosecdef
      AND p.proconfig = ARRAY['search_path=public, pg_temp']::text[]
      AND p.proacl IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee <> p.proowner)
  ) THEN
    RAISE EXCEPTION 'SCHEDULE_POSTFLIGHT: unexpected scheduling body, owner, mode, search path or grants';
  END IF;
END;
$postflight$;

-- #3546, Mason 2026-12-13 (option A): a job scheduled from a booking may not carry a line whose
-- unit cannot be converted to the product's stock unit (grams on a pound product). No count of
-- such a line against the booking is right, so the save is refused, as scheduling refuses mixed
-- units. Fires on every writer (save_job deletes and re-inserts lines). Existing rows are not
-- touched; an UPDATE that leaves job, product, quantity, unit and supply unchanged does not fire.
-- idempotency-body-check: exempt -- trigger function, not a callable RPC; no API role may execute it.
CREATE FUNCTION public._job_chemical_unit_convertible()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_name text;
BEGIN
  IF NEW.customer_supplied IS TRUE OR NEW.product_id IS NULL OR COALESCE(NEW.quantity, 0) <= 0 THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.job_id IS NOT DISTINCT FROM OLD.job_id AND NEW.product_id IS NOT DISTINCT FROM OLD.product_id
     AND NEW.quantity IS NOT DISTINCT FROM OLD.quantity AND NEW.unit IS NOT DISTINCT FROM OLD.unit
     AND NEW.customer_supplied IS NOT DISTINCT FROM OLD.customer_supplied THEN
    RETURN NEW;
  END IF;
  -- A blank unit is the stock unit (save_job refuses it separately as CHEM_UNIT_UNSPECIFIED).
  SELECT p.product_name INTO v_name
    FROM jobs j JOIN products p ON p.id = NEW.product_id
   WHERE j.id = NEW.job_id AND j.quote_id IS NOT NULL
     AND public.field_app_priced_quantity(NEW.quantity, public.normalize_rate_unit(NEW.unit), p.inventory_unit, p.product_form) IS NULL
     AND NOT public._unit_matches_stock_unit(NEW.unit, COALESCE(NULLIF(btrim(p.inventory_unit), ''), p.unit_size));
  IF FOUND THEN
    RAISE EXCEPTION 'JOB_UNIT_UNCONVERTIBLE' USING DETAIL = v_name;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public._job_chemical_unit_convertible() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER job_chemicals_unit_convertible
  BEFORE INSERT OR UPDATE OF job_id, product_id, quantity, unit, customer_supplied ON public.job_chemicals
  FOR EACH ROW EXECUTE FUNCTION public._job_chemical_unit_convertible();
