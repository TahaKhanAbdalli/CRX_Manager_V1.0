-- #3577. Same product on a partially drawn Firm pass, a possible pass and a
-- price-only pass. Every write rolls back with this block.
DO $smoke$
DECLARE
  actor uuid;
  farm uuid;
  product uuid;
  booking uuid;
  pass uuid;
  extra uuid;
  job uuid;
  suffix text := left(gen_random_uuid()::text, 8);
  today date := (now() AT TIME ZONE 'America/Chicago')::date;
  before_plan jsonb;
  after_plan jsonb;
  pricing jsonb;
  step text;
BEGIN
  SELECT id INTO STRICT actor FROM public.profiles WHERE is_active AND role = 'admin' ORDER BY created_at LIMIT 1;
  PERFORM set_config('request.jwt.claim.sub', actor::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', actor, 'role', 'authenticated')::text, true);
  INSERT INTO public.customers (farm_name) VALUES ('[SMOKE] Farm ' || suffix) RETURNING id INTO farm;
  INSERT INTO public.products (product_name, unit_size, inventory_unit, product_form)
    VALUES ('[SMOKE] Herbicide ' || suffix, 'Gal', 'Gal', 'liquid') RETURNING id INTO product;
  pricing := public.preview_product_pricing_changes('product_page', NULL,
    jsonb_build_array(jsonb_build_object('product_id', product,
      'row_version', (SELECT pricing_version FROM public.products WHERE id = product),
      'pricing_mode', 'margin_driven', 'new_cost', '6.00', 'tier1_margin_percent', '20',
      'tier2_margin_percent', '25', 'tier3_margin_percent', '30', 'change_reason', 'Rollback smoke fixture')),
    actor, 'jq-preview-' || suffix);
  PERFORM public.apply_product_pricing_change_set((pricing->>'change_set_id')::uuid,
    pricing->>'request_fingerprint', actor, 'jq-apply-' || suffix);
  INSERT INTO public.quotes (quote_number, customer_id, created_by, status)
    VALUES ('Q-JQ-' || suffix, farm, actor, 'draft') RETURNING id INTO booking;
  INSERT INTO public.quote_sections (quote_id, section_name, confidence, needed_by_date, sort_order)
    VALUES (booking, 'Firm', 'firm', today + 10, 1) RETURNING id INTO pass;
  INSERT INTO public.quote_items (quote_id, section_id, product_id, total_units_needed, unit_size, calc_mode, price_per_unit, price_override)
    VALUES (booking, pass, product, 10, 'Gal', 'units_direct', 20, 20);
  PERFORM public.create_quote_version(booking, actor, 'presented', 'jq-' || suffix,
    (SELECT row_version FROM public.quotes WHERE id = booking));
  UPDATE public.quotes SET status = 'sent' WHERE id = booking;
  -- A sent price-only pass has no reservation, timing review or check-units demand.
  UPDATE public.quote_sections SET confidence = NULL WHERE id = pass;
  after_plan := public.get_purchasing_plan(6);
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(after_plan->'products') p
                CROSS JOIN LATERAL jsonb_array_elements(p->'rows') r WHERE r->>'quote_id' = booking::text)
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(after_plan->'review') r WHERE r->>'section_id' = pass::text) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: price-only pass in plan before any draws';
  END IF;
  UPDATE public.quote_sections SET confidence = 'firm' WHERE id = pass;
  INSERT INTO public.quote_product_draws (quote_id, product_id, quantity_drawn) VALUES (booking, product, 4);

  -- The browser proof creates the actual order. This isolated ledger fixture
  -- checks the booking remainder separately from the order's own demand.
  FOREACH step IN ARRAY ARRAY['order','maybe','job'] LOOP
    IF step = 'maybe' THEN
      INSERT INTO public.quote_sections (quote_id, section_name, confidence, needed_by_date, sort_order)
        VALUES (booking, 'Maybe', 'maybe', today + 12, 2) RETURNING id INTO extra;
      INSERT INTO public.quote_items (quote_id, section_id, product_id, total_units_needed, unit_size, calc_mode, price_per_unit)
        VALUES (booking, extra, product, 7, 'Gal', 'units_direct', 20);
    ELSIF step = 'job' THEN
      -- Keep the Maybe pass. This job uses its own Firm section first.
      INSERT INTO public.jobs (job_number, customer_id, status, job_date, quote_id, quote_section_id, created_by)
        VALUES ('JOB-JQ-' || suffix, farm, 'scheduled', today + 2, booking, pass, actor) RETURNING id INTO job;
      INSERT INTO public.job_chemicals (job_id, product_id, quantity, unit, sort_order) VALUES (job, product, 3, 'Gal', 1);
      INSERT INTO public.job_product_draws (quote_id, job_id, product_id, quantity_drawn) VALUES (booking, job, product, 3);
    END IF;

    SELECT p INTO STRICT before_plan FROM jsonb_array_elements(public.get_purchasing_plan(6)->'products') p
      WHERE p->>'product_id' = product::text;
    IF (before_plan->>'committed')::numeric IS DISTINCT FROM (CASE WHEN step = 'order' THEN 6 ELSE 10 END)
       OR (before_plan->>'suggested')::numeric IS DISTINCT FROM (CASE WHEN step = 'order' THEN 6 ELSE 10 END)
       OR (before_plan->>'could_add')::numeric IS DISTINCT FROM 0
       OR (SELECT sum((m->>'maybe')::numeric) FROM jsonb_array_elements(before_plan->'months') m)
          IS DISTINCT FROM (CASE WHEN step = 'order' THEN 0 ELSE 3 END) THEN
      RAISE EXCEPTION 'SMOKE_FAIL: % unexpected plan %', step, before_plan;
    END IF;

    INSERT INTO public.quote_sections (quote_id, section_name, needed_by_date, sort_order)
      VALUES (booking, 'Price only', CASE WHEN step <> 'maybe' THEN today + 13 END, 0) RETURNING id INTO extra;
    INSERT INTO public.quote_items (quote_id, section_id, product_id, total_units_needed, unit_size, calc_mode, price_per_unit)
      VALUES (booking, extra, product, 10, CASE WHEN step = 'job' THEN 'Bag' ELSE 'Gal' END, 'units_direct', 20);
    after_plan := public.get_purchasing_plan(6);
    IF before_plan IS DISTINCT FROM (SELECT p FROM jsonb_array_elements(after_plan->'products') p WHERE p->>'product_id' = product::text)
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(after_plan->'review') r WHERE r->>'section_id' = extra::text) THEN
      RAISE EXCEPTION 'SMOKE_FAIL: Just quoting affected % purchasing', step;
    END IF;
    DELETE FROM public.quote_items WHERE section_id = extra;
    DELETE FROM public.quote_sections WHERE id = extra;
  END LOOP;

  -- A job already assigned to a price-only pass still has its own demand.
  -- Its 3 use the same booking as the order. All 7 Maybe gallons have now been accounted for.
  UPDATE public.quote_sections SET confidence = NULL WHERE id = pass;
  INSERT INTO public.quote_sections (quote_id, section_name, confidence, needed_by_date, sort_order)
    VALUES (booking, 'Other Firm', 'firm', today + 11, 3) RETURNING id INTO extra;
  INSERT INTO public.quote_items (quote_id, section_id, product_id, total_units_needed, unit_size, calc_mode, price_per_unit)
    VALUES (booking, extra, product, 10, 'Gal', 'units_direct', 20);
  SELECT p INTO STRICT after_plan FROM jsonb_array_elements(public.get_purchasing_plan(6)->'products') p
    WHERE p->>'product_id' = product::text;
  IF (after_plan->>'committed')::numeric IS DISTINCT FROM 13
     OR (SELECT sum((m->>'maybe')::numeric) FROM jsonb_array_elements(after_plan->'months') m) IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: price-only pass shielded the shared job draw %', after_plan;
  END IF;
  -- All 27 quoted units still explain billed draws. The 3 job units plus
  -- 25 from orders exceed that total by one, without creating any new buy.
  UPDATE public.quote_product_draws SET quantity_drawn = 25 WHERE quote_id = booking AND product_id = product;
  SELECT p INTO STRICT after_plan FROM jsonb_array_elements(public.get_purchasing_plan(6)->'products') p
    WHERE p->>'product_id' = product::text;
  IF (after_plan->>'over_drawn')::numeric IS DISTINCT FROM 1 OR (after_plan->>'suggested')::numeric IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: overdraw or job demand incorrect %', after_plan;
  END IF;
  -- The seven order gallons use Maybe. One fl oz reserves one hundredth
  -- of a gallon at the shed. It must replace that full hundredth in Purchasing.
  UPDATE public.quote_product_draws SET quantity_drawn = 7 WHERE quote_id = booking AND product_id = product;
  UPDATE public.job_chemicals SET quantity = 1, unit = 'fl oz' WHERE job_id = job;
  -- This synthetic booking is not Planned, so the job edit clears its manual draw.
  INSERT INTO public.job_product_draws (quote_id, job_id, product_id, quantity_drawn) VALUES (booking, job, product, 0.01);
  SELECT p INTO STRICT after_plan FROM jsonb_array_elements(public.get_purchasing_plan(6)->'products') p
    WHERE p->>'product_id' = product::text;
  IF (after_plan->>'committed')::numeric IS DISTINCT FROM 10 THEN
    RAISE EXCEPTION 'SMOKE_FAIL: rounded job draw left a shortage %', after_plan;
  END IF;
  -- No job, partial hold or receipt survives a refusal. A corrected draft
  -- schedules once with the same retry key.
  INSERT INTO public.quotes (quote_number, customer_id, created_by, status, is_planned)
    VALUES ('Q-JS-' || suffix, farm, actor, 'draft', true) RETURNING id INTO booking;
  INSERT INTO public.quote_sections (quote_id, section_name, sort_order)
    VALUES (booking, 'Schedule', 1) RETURNING id INTO pass;
  INSERT INTO public.quote_items (quote_id, section_id, product_id, total_units_needed, unit_size, price_unit, calc_mode, price_per_unit)
    VALUES (booking, pass, product, 12, 'Gal', 'qt', 'units_direct', 20);
  BEGIN
    PERFORM public.create_job_from_quote_section(booking, pass, actor, 'jq-schedule-' || suffix);
    RAISE EXCEPTION 'SMOKE_FAIL: mixed units scheduled';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'JOB_QUOTE_UNIT_MISMATCH' THEN RAISE; END IF;
  END;
  IF EXISTS (SELECT 1 FROM public.jobs WHERE quote_id = booking)
     OR EXISTS (SELECT 1 FROM public.idempotency_keys WHERE idempotency_key = 'jq-schedule-' || suffix) THEN
    RAISE EXCEPTION 'SMOKE_FAIL: refused pass left a job or receipt';
  END IF;
  UPDATE public.quote_items SET price_unit = 'Gallon' WHERE section_id = pass;
  job := (public.create_job_from_quote_section(booking, pass, actor, 'jq-schedule-' || suffix)->>'job_id')::uuid;
  IF NOT EXISTS (SELECT 1 FROM public.job_chemicals WHERE job_id = job AND quantity = 12 AND unit = 'Gal')
     OR (public.create_job_from_quote_section(booking, pass, actor, 'jq-schedule-' || suffix)->>'job_id')::uuid IS DISTINCT FROM job THEN
    RAISE EXCEPTION 'SMOKE_FAIL: corrected pass did not schedule once in gallons';
  END IF;
  RAISE EXCEPTION 'SMOKE_PASS_ROLLBACK: price-only passes excluded from purchasing demand';
END;
$smoke$;
