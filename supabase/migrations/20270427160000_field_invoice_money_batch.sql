-- Field-application invoice Save: money batch (#2776, #2906, #2907, #3247, #3249, #3252, #3253).
-- Contract: docs/plans/2026-12-13-field-invoice-money-batch-CONTRACT.md (Mason's answers 2026-12-13).
--
-- WHAT (all inside the existing Save; no table, column, grant or signature changes):
--   #2776 a product line is costed at the product's current cost per its sold unit at each Save, never from the request.
--   #2906 a Save sending p_invoice.expected_location_ids (the field rows the screen loaded) is refused with
--         FIELD_APP_DRAFT_CHANGED when the draft was rebuilt since; the receipt carries saved_location_ids, and a
--         retry of a finished Save whose draft was rebuilt since is marked draft_superseded. A request without the
--         field (an app tab from before this change) saves as before.
--   #2907 a chemical line with a missing, zero or negative rate refuses the whole Save, naming it.
--   #3247 a positive applied amount that rounds to 0 in the rate unit is refused.
--   #3249 a dry line with a gram or milligram rate stores its pound equivalent.
--   #3252 a typed price per a sold unit the product no longer uses is converted to the current sold unit.
--   #3253 a split's payer quantities add up to the field total rounded once (largest remainders, as split acres);
--         the on-page split preview allocates them the same way.
-- CREATE OR REPLACE keeps each function's owner, SECURITY DEFINER, search_path and grants; postflight checks them.
-- Recovery: a reviewed migration re-emitting the three pinned prior bodies (20270419190000 writer, 20270228200000
--   wrapper, 20270129171000 split preview) and dropping _field_app_invoice_gl_lb; scripts/smoke/field-invoice-money-batch-reverse.sql.

SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF COALESCE((SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc
      WHERE oid = to_regprocedure('public._save_field_app_invoice_impl_20260714(uuid,jsonb,jsonb,jsonb,uuid,uuid,text)')), '')
      <> '282f308e1ca1b7e7391ae9f7cd7416c9' THEN
    RAISE EXCEPTION 'FIELD_INVOICE_MONEY_BATCH_PREFLIGHT: the field application invoice writer has drifted';
  END IF;
  IF COALESCE((SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc
      WHERE oid = to_regprocedure('public.save_field_app_invoice(uuid,jsonb,jsonb,jsonb,uuid,uuid,text)')), '')
      <> '397f1c5c70f4a7e73566263f2cc18f06' THEN
    RAISE EXCEPTION 'FIELD_INVOICE_MONEY_BATCH_PREFLIGHT: save_field_app_invoice has drifted';
  END IF;
  IF COALESCE((SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc
      WHERE oid = to_regprocedure('public._preview_field_app_invoice_split_impl_20260908(jsonb,jsonb,uuid,uuid,date)')), '')
      <> '2dfe6ce5b2c81bf1dcba73cc156addfe' THEN
    RAISE EXCEPTION 'FIELD_INVOICE_MONEY_BATCH_PREFLIGHT: the field application split preview has drifted';
  END IF;
  IF to_regprocedure('public._field_app_invoice_gl_lb(numeric,text,text)') IS NOT NULL THEN
    RAISE EXCEPTION 'FIELD_INVOICE_MONEY_BATCH_PREFLIGHT: already applied';
  END IF;
  IF public._field_app_invoice_priced_quantity(1, 'lb', 'oz', 'dry') IS DISTINCT FROM 16 THEN
    RAISE EXCEPTION 'FIELD_INVOICE_MONEY_BATCH_PREFLIGHT: the private converter does not read 1 lb as 16 dry oz';
  END IF;
END;
$preflight$;

-- #3249: convert_to_gl_lb has no gram or milligram case; a dry line in those units takes its pound equivalent from the
-- writer's own converter, so the statement's GL/LB column is filled. Every other unit reads convert_to_gl_lb unchanged.
CREATE FUNCTION public._field_app_invoice_gl_lb(p_total_applied numeric, p_rate_unit text, p_product_form text)
RETURNS TABLE(converted_value numeric, converted_unit text)
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER
SET search_path TO 'public', 'pg_temp' AS $glb$
BEGIN
  SELECT c.converted_value, c.converted_unit INTO converted_value, converted_unit
    FROM public.convert_to_gl_lb(p_total_applied, p_rate_unit, p_product_form) c;
  IF converted_value IS NULL AND p_total_applied IS NOT NULL AND lower(p_product_form) = 'dry'
     AND lower(btrim(p_rate_unit)) IN ('g', 'gram', 'grams', 'mg', 'milligram', 'milligrams') THEN
    converted_value := ROUND(public._field_app_invoice_priced_quantity(p_total_applied, p_rate_unit, 'lb', 'dry'), 4);
    converted_unit := 'LB';
  END IF;
  RETURN NEXT;
END;
$glb$;
ALTER FUNCTION public._field_app_invoice_gl_lb(numeric,text,text) OWNER TO postgres;
REVOKE EXECUTE ON FUNCTION public._field_app_invoice_gl_lb(numeric,text,text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public._save_field_app_invoice_impl_20260714(p_invoice_id uuid, p_invoice jsonb, p_locations jsonb, p_chemicals jsonb, p_performed_by uuid, p_application_service_id uuid DEFAULT NULL::uuid, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor               uuid := auth.uid();
  v_existing            jsonb;
  v_existing_group_id   uuid;
  v_existing_status     text;
  v_existing_customer_id uuid;
  v_locked_count        int;
  v_field_ids           uuid[];
  v_applied_acres_map   jsonb := '{}'::jsonb;
  v_total_applied_acres numeric := 0;
  v_this_applied        numeric;
  v_loc                 jsonb;
  v_chem                jsonb;
  v_shares              jsonb;
  v_customers           jsonb;
  v_customer            jsonb;
  v_customer_id         uuid;
  v_customer_name       text;
  v_customer_tier       int;
  v_is_primary          boolean;
  v_has_override        boolean;
  v_invoice_id          uuid;
  v_invoice_number      text;
  v_invoice_group_id    uuid;
  v_invoice_ids         uuid[] := '{}';
  v_app_service         record;
  v_fee_rate            bigint;
  v_loc_id              uuid;
  v_share_row           jsonb;
  v_share_pct           numeric;
  v_share_acres         numeric;
  v_field_id            uuid;
  v_field_applied_acres numeric;
  v_field_override      bigint;
  v_field_pricing_note  text;
  v_unit_price          bigint;
  v_unit_cost           bigint;
  v_qi_price            numeric;
  v_quote_price_date    date;
  v_quoted_price        bigint;
  v_price_source        text;
  v_extended            bigint;
  v_invoice_total       bigint;
  v_invoice_cost        bigint;
  v_total_share_acres   numeric;
  v_grower_share_amount bigint;
  v_fee_acres           numeric;
  v_fee_extended        bigint;
  v_fee_cost            bigint;
  v_result              jsonb;
  v_customer_count      int;
  v_orphan              record;
  v_req_salesman        uuid;
  v_salesman_id         uuid;
  v_skipped_customer_ids uuid[] := '{}';
  v_is_new_invoice      boolean;
  v_surcharge_acres     numeric;
  v_surcharge_cents     bigint;
  v_season              integer;
  v_invoice_season      integer;
  v_rate_check          numeric;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  IF p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ACTOR_MISMATCH';
  END IF;
  IF NOT (is_admin() OR is_sales_rep()) THEN
    RAISE EXCEPTION 'Not authorized: admin or sales role required to save field application invoices';
  END IF;

  v_req_salesman := (p_invoice->>'salesman_id')::uuid;
  IF is_admin() THEN
    v_salesman_id := v_req_salesman;
  ELSE
    IF v_req_salesman IS NOT NULL AND v_req_salesman IS DISTINCT FROM v_actor THEN
      RAISE EXCEPTION 'Not authorized: cannot attribute this invoice to another user (salesman_id)';
    END IF;
    v_salesman_id := v_actor;
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    SELECT result INTO v_existing FROM idempotency_keys WHERE idempotency_key = p_idempotency_key AND operation = 'save_field_app_invoice';
    IF v_existing IS NOT NULL THEN RETURN v_existing; END IF;
  END IF;

  IF p_invoice_id IS NOT NULL THEN
    SELECT status, invoice_group_id, customer_id INTO v_existing_status, v_existing_group_id, v_existing_customer_id
      FROM invoices WHERE id = p_invoice_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Invoice not found: %', p_invoice_id; END IF;
    -- KI-156 follow-up: only field-application invoices are rebuilt here (the invoice and every live member of its
    -- group, whose lines are deleted below); any other draft keeps its own lines.
    IF EXISTS (SELECT 1 FROM invoices
                WHERE (id = p_invoice_id
                       OR (v_existing_group_id IS NOT NULL AND invoice_group_id = v_existing_group_id AND deleted_at IS NULL))
                  AND invoice_type IS DISTINCT FROM 'field_application') THEN
      RAISE EXCEPTION 'FIELD_APP_INVOICE_REQUIRED: invoice % is not a field application invoice', p_invoice_id;
    END IF;
    SELECT COUNT(*) INTO v_locked_count
      FROM invoices
     WHERE (id = p_invoice_id OR invoice_group_id = v_existing_group_id)
       AND v_existing_group_id IS NOT NULL
       AND deleted_at IS NULL
       AND status NOT IN ('draft', 'unposted');
    IF v_locked_count > 0 OR v_existing_status NOT IN ('draft', 'unposted') THEN
      RAISE EXCEPTION 'Cannot edit field app invoice — % invoice(s) in this group are posted/voided. Use void/reissue.', GREATEST(v_locked_count, 1);
    END IF;

    IF v_existing_group_id IS NOT NULL THEN
      DELETE FROM field_app_location_shares WHERE location_id IN (
        SELECT id FROM field_app_locations WHERE invoice_group_id = v_existing_group_id
      );
      DELETE FROM field_app_locations WHERE invoice_group_id = v_existing_group_id;
      DELETE FROM invoice_items   WHERE invoice_id IN (SELECT id FROM invoices WHERE invoice_group_id = v_existing_group_id AND deleted_at IS NULL);
      DELETE FROM invoice_shares  WHERE invoice_id IN (SELECT id FROM invoices WHERE invoice_group_id = v_existing_group_id AND deleted_at IS NULL);
    ELSE
      DELETE FROM field_app_location_shares WHERE location_id IN (
        SELECT id FROM field_app_locations WHERE invoice_id = p_invoice_id
      );
      DELETE FROM field_app_locations WHERE invoice_id = p_invoice_id;
      DELETE FROM invoice_items  WHERE invoice_id = p_invoice_id;
      DELETE FROM invoice_shares WHERE invoice_id = p_invoice_id;
    END IF;
  END IF;

  FOR v_loc IN SELECT * FROM jsonb_array_elements(p_locations)
  LOOP
    v_this_applied := (v_loc->>'applied_acres')::numeric;
    IF v_this_applied IS NULL OR v_this_applied <= 0 THEN
      RAISE EXCEPTION 'ZERO_APPLIED_ACRES: applied acres must be greater than 0 for field % (enter applied acres, or remove the field)', v_loc->>'field_id';
    END IF;
    v_field_ids := array_append(v_field_ids, (v_loc->>'field_id')::uuid);
    v_total_applied_acres := v_total_applied_acres + v_this_applied;
    v_applied_acres_map := v_applied_acres_map || jsonb_build_object(v_loc->>'field_id', v_this_applied);
  END LOOP;

  IF v_field_ids IS NULL OR array_length(v_field_ids, 1) IS NULL THEN
    RAISE EXCEPTION 'At least one field is required';
  END IF;

  -- #2907: every chemical line needs a rate above 0; a blank or zero one was silently left off the invoice.
  FOR v_chem IN SELECT value FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_chemicals) = 'array' THEN p_chemicals ELSE '[]'::jsonb END)
  LOOP
    BEGIN
      v_rate_check := NULLIF(btrim(v_chem ->> 'rate_per_acre', E' \t\r\n\f'), '')::numeric;
    EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
      v_rate_check := NULL;
    END;
    IF v_rate_check IS NULL OR v_rate_check IN ('NaN'::numeric, 'Infinity'::numeric) OR v_rate_check <= 0 THEN
      RAISE EXCEPTION 'FIELD_APP_CHEMICAL_RATE_REQUIRED: Enter a rate greater than 0 for "%", or remove it.',
        COALESCE(NULLIF(btrim(v_chem ->> 'description'), ''), 'the unnamed chemical');
    END IF;
  END LOOP;

  v_shares    := derive_customer_shares_from_fields(v_field_ids, v_applied_acres_map);
  v_customers := v_shares -> 'customers';
  v_customer_count := jsonb_array_length(v_customers);

  IF v_customer_count = 0 THEN
    RAISE EXCEPTION 'No billing customers derived from selected fields';
  END IF;

  IF v_existing_group_id IS NOT NULL THEN
    FOR v_orphan IN
      SELECT id, invoice_number, customer_id
        FROM invoices
       WHERE invoice_group_id = v_existing_group_id
         AND deleted_at IS NULL
         AND customer_id NOT IN (
           SELECT (c->>'customer_id')::uuid FROM jsonb_array_elements(v_customers) c
         )
    LOOP
      UPDATE invoices SET
        status              = 'cancelled',
        invoice_group_id    = NULL,
        total_amount_cents  = 0,
        total_cost_cents    = 0,
        updated_at          = now()
      WHERE id = v_orphan.id;

      INSERT INTO activity_feed (
        event_type, description, performed_by,
        related_entity_type, related_entity_id, customer_id
      ) VALUES (
        'invoice_orphan_cancelled',
        'Field app invoice ' || v_orphan.invoice_number ||
          ' cancelled — customer removed from group during edit',
        p_performed_by, 'invoice', v_orphan.id, v_orphan.customer_id
      );
    END LOOP;
  END IF;

  -- #2058/#2070: a standalone invoice bills one farm for good. When its fields now bill another farm, or several,
  -- refuse with a sentence the office can act on (Mason, 2026-11-21) rather than move or orphan the invoice.
  IF p_invoice_id IS NOT NULL AND v_existing_group_id IS NULL AND (v_customer_count > 1 OR NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(v_customers) c WHERE (c->>'customer_id')::uuid = v_existing_customer_id)) THEN
    -- Names only the farm(s) of the fields the caller sent, never this invoice's own number or farm (Sol r3), and
    -- puts the admin step first so a rep never leaves two live drafts; a job-made invoice is re-billed from its job.
    RAISE EXCEPTION 'FIELD_APP_PAYER_CHANGED: Nothing was saved. These fields bill %, which does not match the one farm this invoice bills, and an invoice cannot change which farm it bills. %',
      (SELECT string_agg(COALESCE(NULLIF(btrim(c->>'customer_name'), ''), 'another farm'), ' and ' ORDER BY c->>'customer_name')
         FROM jsonb_array_elements(v_customers) c),
      CASE WHEN (SELECT job_id FROM invoices WHERE id = p_invoice_id) IS NOT NULL
        THEN 'Put back the original fields, or, if the job itself is wrong, have an admin delete this invoice (void it if it was posted), correct the job, and invoice it again from Scheduling.'
        ELSE 'Put back the original fields, or have an admin delete this invoice (void it if it was posted) first, then make a new field application invoice for these fields.' END;
  END IF;

  IF p_application_service_id IS NOT NULL THEN
    SELECT * INTO v_app_service FROM application_services WHERE id = p_application_service_id;
    IF NOT FOUND OR NOT v_app_service.is_active THEN
      RAISE EXCEPTION 'Application service not found or inactive: %', p_application_service_id;
    END IF;
  END IF;

  IF v_customer_count > 1 THEN
    v_invoice_group_id := COALESCE(v_existing_group_id, gen_random_uuid());
  ELSE
    v_invoice_group_id := NULL;
  END IF;

  -- Season stamped on a NEW invoice, derived from the same date that invoice is stamped with
  -- (2026-09-04). This previously read the current-season helper, which is compute_season of
  -- the UTC current-date built-in -- an INDEPENDENT clock read of the UTC calendar day. From
  -- 7 pm America/Chicago on 2026-09-30 that helper returns 2027 while invoice_date is stamped
  -- 2026-09-30 (season 2026), and season drives customer_application_rates lookups and
  -- year-end statements. Deriving it from the invoice date also files a backdated invoice under
  -- THAT season, which is the rule _save_field_app_split_invoice_impl already follows
  -- (Codex round-3 P1). p_invoice is loop-invariant, so this is computed once.
  v_season := compute_season(COALESCE((p_invoice->>'invoice_date')::date, (now() AT TIME ZONE 'America/Chicago')::date));

  FOR v_customer IN SELECT * FROM jsonb_array_elements(v_customers)
  LOOP
    v_customer_id   := (v_customer->>'customer_id')::uuid;
    v_customer_name := v_customer->>'customer_name';
    v_customer_tier := COALESCE((v_customer->>'tier')::int, 1);
    v_is_primary    := COALESCE((v_customer->>'is_primary')::boolean, false);
    v_has_override  := COALESCE((v_customer->>'has_override')::boolean, false);

    v_invoice_total := 0;
    v_invoice_cost  := 0;

    v_invoice_id := NULL;
    IF v_existing_group_id IS NOT NULL THEN
      SELECT id INTO v_invoice_id FROM invoices
       WHERE invoice_group_id = v_existing_group_id AND customer_id = v_customer_id AND deleted_at IS NULL LIMIT 1;
    ELSIF p_invoice_id IS NOT NULL AND v_customer_count = 1 THEN
      v_invoice_id := p_invoice_id;
    END IF;

    IF v_invoice_id IS NULL AND v_existing_group_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM invoices
       WHERE invoice_group_id = v_existing_group_id
         AND customer_id = v_customer_id
         AND deleted_at IS NOT NULL
    ) THEN
      v_skipped_customer_ids := array_append(v_skipped_customer_ids, v_customer_id);
      CONTINUE;
    END IF;

    v_is_new_invoice := (v_invoice_id IS NULL);

    IF v_invoice_id IS NULL THEN
      v_invoice_number := next_invoice_number();
      INSERT INTO invoices (
        invoice_number, customer_id, invoice_type, status,
        invoice_date, salesman_id, header_notes, created_by,
        total_amount_cents, total_cost_cents,
        invoice_group_id, application_service_id,
        season
      ) VALUES (
        v_invoice_number, v_customer_id, 'field_application', 'draft',
        COALESCE((p_invoice->>'invoice_date')::date, (now() AT TIME ZONE 'America/Chicago')::date),  -- fallback is the America/Chicago business date, never UTC (2026-09-03)
        v_salesman_id,
        p_invoice->>'header_notes',
        p_performed_by,
        0, 0,
        v_invoice_group_id,
        p_application_service_id,
        v_season
      ) RETURNING id, season INTO v_invoice_id, v_invoice_season;
    ELSE
      UPDATE invoices SET
        invoice_date            = COALESCE((p_invoice->>'invoice_date')::date, invoice_date),
        salesman_id             = CASE WHEN is_admin() THEN COALESCE(v_salesman_id, salesman_id) ELSE salesman_id END,
        header_notes            = COALESCE(p_invoice->>'header_notes', header_notes),
        application_service_id  = p_application_service_id,
        invoice_group_id        = v_invoice_group_id,
        total_amount_cents      = 0,
        total_cost_cents        = 0,
        updated_at              = now()
      WHERE id = v_invoice_id
      -- Season is deliberately NOT rewritten on an edit: that would move an existing invoice to
      -- a different year-end statement, and the split-provenance triggers refuse it outright.
      -- Read back what the row carries so the rate lookup below prices at THAT season.
      RETURNING season INTO v_invoice_season;
    END IF;

    v_invoice_ids := array_append(v_invoice_ids, v_invoice_id);
    -- KI-81: quotes must be valid on the date this invoice carries (an edit keeps its stored date).
    SELECT invoice_date INTO v_quote_price_date FROM invoices WHERE id = v_invoice_id;

    FOR v_share_row IN
      SELECT * FROM jsonb_array_elements(v_shares -> 'rows') AS value
      WHERE (value ->> 'customer_id')::uuid = v_customer_id
        AND (value ->> 'price_override_cents') IS NOT NULL
    LOOP
      v_field_id            := (v_share_row->>'field_id')::uuid;
      v_field_applied_acres := (v_share_row->>'field_applied_acres')::numeric;
      v_share_pct           := (v_share_row->>'split_pct')::numeric;
      v_share_acres         := (v_share_row->>'share_acres')::numeric;
      v_field_override      := (v_share_row->>'price_override_cents')::bigint;
      v_field_pricing_note  := v_share_row->>'pricing_note';

      v_grower_share_amount := safe_cents_qty(v_field_override, v_share_acres);

      INSERT INTO invoice_items (
        invoice_id, description, quantity, unit_size,
        unit_price_cents, extended_cents, cost_cents,
        sort_order, acres, rate_per_acre, rate_unit,
        is_application_fee, price_source
      ) VALUES (
        v_invoice_id,
        (v_share_row->>'field_name') || ' — grower share @ $' ||
          (v_field_override / 100.0)::numeric(12,2) || '/ac' ||
          CASE WHEN v_field_pricing_note IS NOT NULL AND v_field_pricing_note <> ''
               THEN ' (' || v_field_pricing_note || ')' ELSE '' END,
        v_share_acres, 'acre',
        v_field_override, v_grower_share_amount, 0,
        0, v_share_acres, v_field_override, 'acre',
        false, 'manual'
      );

      v_invoice_total := v_invoice_total + v_grower_share_amount;
    END LOOP;

    FOR v_chem IN SELECT * FROM jsonb_array_elements(p_chemicals)
    LOOP
      DECLARE
        v_chem_qty_a   numeric := 0;
        v_chem_qty_b   numeric := 0;
        v_rate         numeric;
        v_qa_unit_cost bigint;
        v_wh           text := NULLIF(v_chem->>'warehouse', '');
        v_vendor       text := NULLIF(v_chem->>'vendor', '');
        v_form         text;
        v_epa          text := NULLIF(v_chem->>'epa_registration', '');
        v_ta_unit      text := COALESCE(NULLIF(v_chem->>'rate_unit',''), NULLIF(v_chem->>'unit_size',''));
        v_conv         record;
        v_inv_unit     text;       -- PARKED-010: product's sold/pricing unit (inventory_unit)
        v_priced_qty   numeric;    -- PARKED-010: applied qty converted into the pricing unit
        v_qa_unit      text;       -- KI-156: unit the grower-share line's cost is per
        v_qa_qty       numeric;    -- KI-156: grower-share applied qty converted into v_qa_unit
        v_prev_op      text;       -- KI-156: below-cost context to restore after the grower-share line
        v_catalog_cost numeric;    -- KI-156: exact product current cost in dollars, read with its sold unit
        v_tier_price   numeric;    -- Exact dollar price from the selected tier
        v_metric_unit  boolean;    -- Whether the price and cost are per gram or milligram
        v_entered_cost bigint;
        v_exact_cents  numeric;
        v_line_name    text := COALESCE(NULLIF(v_chem->>'description', ''), 'chemical line');
        v_exact_qty    numeric;    -- #3253: this payer's exact sold-unit quantity before its share of the rounding
        v_sent_unit    text;       -- #3252: the unit a typed price was entered per
        v_unit_factor  numeric;    -- #3252: units the price was typed per, in one current sold unit
      BEGIN
        v_rate := COALESCE((v_chem->>'rate_per_acre')::numeric, 0);

        IF (v_chem->>'product_id') IS NOT NULL THEN
          -- KI-156: read the sold unit and the current cost together, locked, so a grower-share line never pairs a
          -- quantity in one unit with a cost per another (the below-cost wall locks the same row at the insert).
          SELECT p.product_form::text, COALESCE(v_epa, p.epa_registration), COALESCE(v_vendor, p.vendor), p.inventory_unit,
                 p.current_cost
            INTO v_form, v_epa, v_vendor, v_inv_unit, v_catalog_cost
            FROM products p WHERE p.id = (v_chem->>'product_id')::uuid
           FOR SHARE;
        END IF;
        -- Every line bills from the rate exactly as stored (four places), so reopening and saving the draft cannot change
        -- its charge. Mason, 2026-12-06 (Sol round 3): a rate the line cannot store exactly is refused, never rounded or
        -- dropped; that held for gram and milligram lines and now holds for every line (#3247 review).
        IF v_rate <> ROUND(v_rate, 4) THEN
          RAISE EXCEPTION 'FIELD_APP_RATE_PRECISION: The rate for "%" has more than 4 decimal places. Enter it with at most 4 decimal places, or in a smaller unit.', v_line_name;
        END IF;

        FOR v_share_row IN
          SELECT * FROM jsonb_array_elements(v_shares -> 'rows') AS value
          WHERE (value ->> 'customer_id')::uuid = v_customer_id
        LOOP
          v_share_acres := (v_share_row->>'share_acres')::numeric;
          IF (v_share_row->>'price_override_cents') IS NOT NULL THEN
            v_chem_qty_a := v_chem_qty_a + (v_rate * v_share_acres);
          ELSE
            v_chem_qty_b := v_chem_qty_b + (v_rate * v_share_acres);
          END IF;
        END LOOP;

        IF COALESCE(v_chem_qty_a, 0) <= 0 AND COALESCE(v_chem_qty_b, 0) <= 0 THEN
          CONTINUE;
        END IF;
        -- The applied amount is stored in the rate unit at four places; refuse in plain words before it overflows.
        IF GREATEST(ROUND(COALESCE(v_chem_qty_a, 0), 4), ROUND(COALESCE(v_chem_qty_b, 0), 4)) >= 100000000 THEN
          RAISE EXCEPTION 'FIELD_APP_QUANTITY_TOO_LARGE: The applied amount for "%" is too large to record in %. Check the applied rate and acres.', v_line_name, COALESCE(NULLIF(btrim(v_ta_unit), ''), 'the rate unit');
        END IF;
        -- #3247: Total Applied is stored in the rate unit at four places; a positive amount that rounds to 0 is refused.
        IF (v_chem_qty_a > 0 AND ROUND(v_chem_qty_a, 4) = 0) OR (v_chem_qty_b > 0 AND ROUND(v_chem_qty_b, 4) = 0) THEN
          RAISE EXCEPTION 'FIELD_APP_UNIT_AMOUNT_TOO_SMALL: The applied amount for "%" is too small to record in %. Enter the rate in a smaller unit.', v_line_name, COALESCE(NULLIF(btrim(v_ta_unit), ''), 'the rate unit');
        END IF;

        v_metric_unit := lower(btrim(COALESCE(v_inv_unit, v_ta_unit)))
          IN ('g', 'gram', 'grams', 'mg', 'milligram', 'milligrams');

        -- #2776 (Mason, 2026-12-13: catalog cost at each Save): a product line is costed at the product's current cost
        -- per its sold unit, never from the request. Only an admin's typed cost on a line with no product is used.
        IF (v_chem->>'product_id') IS NULL AND is_admin() THEN
          IF v_metric_unit THEN
            v_exact_cents := (v_chem->>'cost_cents')::numeric;
            IF v_exact_cents > 0 AND v_exact_cents < 0.5 THEN
              RAISE EXCEPTION 'FIELD_APP_UNIT_AMOUNT_TOO_SMALL: The cost per unit for "%" rounds to zero cents. Use a sold unit with a cost that can be recorded in whole cents.', v_line_name;
            END IF;
          END IF;
          v_entered_cost := COALESCE((v_chem->>'cost_cents')::bigint, 0);
        END IF;

        -- A costed manual line needs a stated unit. The positive-quantity check above precedes the cast.
        IF (v_chem->>'product_id') IS NULL
           AND COALESCE(btrim(public.unit_fold_invisible(v_chem->>'rate_unit')), '') = ''
           AND COALESCE(btrim(public.unit_fold_invisible(v_chem->>'unit_size')), '') = '' THEN
          IF COALESCE((v_chem->>'cost_cents')::bigint, 0) <> 0 THEN
            RAISE EXCEPTION 'FIELD_APP_UNIT_UNCONVERTIBLE: Set the unit for "%" before saving its cost.', v_line_name;
          END IF;
        END IF;

        -- Defensive check because catalog costs are constrained to whole cents.
        IF v_metric_unit AND v_catalog_cost > 0 AND v_catalog_cost < 0.005 THEN
          RAISE EXCEPTION 'FIELD_APP_UNIT_AMOUNT_TOO_SMALL: The cost per unit for "%" rounds to zero cents. Use a sold unit with a cost that can be recorded in whole cents.', v_line_name;
        END IF;

        IF v_chem_qty_a > 0 THEN
          -- KI-156 (Mason, 2026-11-16): a grower-share chemical with a product is ALWAYS costed at the server cost,
          -- even for an admin: the product's current cost per its sold unit; a typed cost_cents is ignored. A
          -- hand-typed line with no product has no server cost: an admin's typed cost stands ("Yes, allow it"),
          -- anyone else's books 0.
          v_qa_unit_cost := CASE WHEN (v_chem->>'product_id') IS NOT NULL THEN COALESCE(ROUND(v_catalog_cost * 100)::bigint, 0)
                                 WHEN is_admin() THEN COALESCE(v_entered_cost, 0)
                                 ELSE 0 END;
          -- KI-156: cost_cents is per the product's SOLD unit (inventory_unit); on a line with no
          -- product it is per the unit the line is entered in (unit_size, which the screen keeps
          -- equal to the rate unit). Convert the applied amount (rate unit) into that unit before
          -- costing, as the billed branch below does, so 16 oz/ac x 100 ac of a $30/gal product
          -- costs 12.5 gal x $30 = $375, not 1,600 x $30. Round once to the stored precision and
          -- cost THAT quantity, so quantity x cost_cents on the saved line equals what is booked.
          -- A product line takes its unit from the server exactly as the billed branch does, never
          -- from the request.
          -- Its cost is per the sold unit, so a product with no sold unit cannot be costed: refuse rather than
          -- cost a rate-unit quantity at a sold-unit price (live 2026-11-16: 0 such products).
          IF (v_chem->>'product_id') IS NOT NULL AND COALESCE(v_inv_unit, '') !~ '[[:alnum:]]' THEN
            RAISE EXCEPTION 'FIELD_APP_UNIT_UNCONVERTIBLE: cannot cost "%" in the grower share — the product has no sold unit. Fix this product''s units before invoicing this field application.',
              COALESCE(NULLIF(v_chem->>'description', ''), (v_chem->>'product_id'));
          END IF;
          v_qa_unit := CASE WHEN (v_chem->>'product_id') IS NOT NULL
                            THEN v_inv_unit
                            ELSE COALESCE(NULLIF(v_chem->>'unit_size', ''), v_ta_unit) END;
          v_qa_qty  := public._field_app_invoice_priced_quantity(v_chem_qty_a, v_ta_unit, v_qa_unit, v_form);
          IF v_qa_qty IS NULL THEN
            RAISE EXCEPTION 'FIELD_APP_UNIT_UNCONVERTIBLE: cannot price "%" — rate unit "%" does not convert to the product''s sold unit "%". Fix this product''s units before invoicing this field application.',
              COALESCE(NULLIF(v_chem->>'description', ''), (v_chem->>'product_id')), v_ta_unit, v_qa_unit;
          END IF;
          IF ROUND(v_qa_qty, 4) >= 100000000 THEN
            RAISE EXCEPTION 'FIELD_APP_QUANTITY_TOO_LARGE: The quantity for "%" is too large to fit on an invoice line in %. Check the applied rate, acres and sold unit.', v_line_name, v_qa_unit;
          END IF;
          -- The line stores 4 decimals (invoice_items.quantity numeric(12,4)). Mason, 2026-11-17 ("Refuse if off
          -- >$0.50"): refuse a grower-share line whose booked cost would differ from the exact cost by more than
          -- 50 cents (a tiny amount of a costly product rounding to 0, #1926); smaller differences save as before.
          IF abs(safe_cents_qty(v_qa_unit_cost, ROUND(v_qa_qty, 4)) - v_qa_qty * v_qa_unit_cost) > 50 THEN
            RAISE EXCEPTION 'FIELD_APP_GROWER_SHARE_ROUNDING: cannot cost "%" in the grower share — % % is too small to record to 4 decimals without its cost changing by more than $0.50. Record this product in a smaller sold unit before invoicing this field application.',
              COALESCE(NULLIF(v_chem->>'description', ''), (v_chem->>'product_id')), trim_scale(v_qa_qty), v_qa_unit;
          END IF;
          v_qa_qty := ROUND(v_qa_qty, 4);
          SELECT * INTO v_conv FROM public._field_app_invoice_gl_lb(ROUND(v_chem_qty_a, 4), v_ta_unit, v_form);
          -- KI-156 (Mason, 2026-11-15: "Admins and reps"): this $0 line is the chemical the grower's per-acre
          -- price already covers, not a sale below cost. Declare that to the below-cost wall for THIS insert
          -- only; the wall lets an active admin or sales rep save it and judges every other line as before.
          v_prev_op := current_setting('app.crx_below_cost_operation', true);
          PERFORM set_config('app.crx_below_cost_operation', 'field_app_grower_share', true);
          INSERT INTO invoice_items (
            invoice_id, product_id, description, quantity, unit_size,
            unit_price_cents, extended_cents, cost_cents,
            sort_order, rate_per_acre, rate_unit,
            is_application_fee, price_source,
            warehouse, vendor, total_applied, total_applied_unit,
            total_applied_gl_lb, gl_lb_unit, epa_registration, product_form
          ) VALUES (
            v_invoice_id,
            (v_chem->>'product_id')::uuid,
            (v_chem->>'description') || ' — included in grower share',
            v_qa_qty,
            v_qa_unit,
            0, 0, v_qa_unit_cost,
            COALESCE((v_chem->>'sort_order')::int, 0),
            v_rate,
            v_chem->>'rate_unit',
            false,
            'manual',
            v_wh, v_vendor, ROUND(v_chem_qty_a, 4), v_ta_unit,
            v_conv.converted_value, v_conv.converted_unit, v_epa, v_form
          );
          PERFORM set_config('app.crx_below_cost_operation', COALESCE(v_prev_op, ''), true);
          v_invoice_cost := v_invoice_cost + safe_cents_qty(v_qa_unit_cost, v_qa_qty);
        END IF;

        IF v_chem_qty_b > 0 THEN
          v_unit_price   := NULL;
          v_quoted_price := NULL;
          v_price_source := NULL;

          IF v_chem ? 'manual_override' AND (v_chem->>'manual_override')::boolean = true
             AND (v_chem->>'unit_price_cents') IS NOT NULL THEN
            IF v_metric_unit THEN
              v_exact_cents := (v_chem->>'unit_price_cents')::numeric;
              IF v_exact_cents > 0 AND v_exact_cents < 0.5 THEN
                RAISE EXCEPTION 'FIELD_APP_UNIT_AMOUNT_TOO_SMALL: The price per unit for "%" rounds to zero cents. Use a sold unit with a price that can be recorded in whole cents.', v_line_name;
              END IF;
            END IF;
            v_unit_price   := (v_chem->>'unit_price_cents')::bigint;
            v_price_source := 'manual';
            -- #3252 (Mason, 2026-12-13: convert): a price typed per a sold unit the product no longer uses is converted to
            -- a price per the current sold unit, to the nearest cent ($1.00/oz becomes $128.00/gal). A blank sent unit
            -- keeps today's reading (per the current sold unit).
            v_sent_unit := NULLIF(btrim(public.unit_fold_invisible(v_chem->>'unit_size')), '');
            IF (v_chem->>'product_id') IS NOT NULL AND v_sent_unit IS NOT NULL
               AND lower(v_sent_unit) IS DISTINCT FROM lower(btrim(COALESCE(v_inv_unit, ''))) THEN
              v_unit_factor := public._field_app_invoice_priced_quantity(1, v_inv_unit, v_sent_unit, v_form);
              IF v_unit_factor IS NULL OR v_unit_factor <= 0 THEN
                RAISE EXCEPTION 'FIELD_APP_PRICE_UNIT_CHANGED: The price for "%" was entered per %, but the product is now sold per %, and those units do not convert. Enter the price per %.', v_line_name, v_sent_unit, COALESCE(v_inv_unit, 'its sold unit'), COALESCE(v_inv_unit, 'its sold unit');
              END IF;
              v_unit_price := ROUND((v_chem->>'unit_price_cents')::numeric * v_unit_factor)::bigint;
              IF (v_chem->>'unit_price_cents')::numeric > 0 AND v_unit_price = 0 THEN
                RAISE EXCEPTION 'FIELD_APP_PRICE_UNIT_CHANGED: The price for "%" was entered per % and is less than a cent per %, the unit the product is now sold in. Enter the price per %.', v_line_name, v_sent_unit, v_inv_unit, v_inv_unit;
              END IF;
            END IF;
          END IF;

          IF v_unit_price IS NULL AND (v_chem->>'product_id') IS NOT NULL THEN
            -- KI-81 (Mason, 2026-11-17): only the price this customer was sent, on a field they have a share of.
            -- #1990 Sol: and that is billed per unit here, on some acres; a per-acre field's quote, or one on a field
            -- whose share rounds to no acres, never prices another field's units.
            v_qi_price := public._field_app_sent_quote_price_cents(
                            (v_chem->>'product_id')::uuid,
                            ARRAY(SELECT DISTINCT (r->>'field_id')::uuid FROM jsonb_array_elements(v_shares -> 'rows') r
                                     WHERE (r->>'customer_id')::uuid = v_customer_id AND COALESCE((r->>'split_pct')::numeric, 0) > 0 AND COALESCE((r->>'share_acres')::numeric, 0) > 0 AND (r->>'price_override_cents') IS NULL),
                            ARRAY[v_customer_id], v_quote_price_date);
            IF v_qi_price IS NOT NULL THEN
              v_unit_price   := v_qi_price::bigint;
              v_quoted_price := v_unit_price;
              v_price_source := 'quoted';
            END IF;
          END IF;

          IF v_unit_price IS NULL AND (v_chem->>'product_id') IS NOT NULL THEN
            SELECT CASE v_customer_tier
              WHEN 2 THEN COALESCE(p.tier2_price, p.tier1_price)
              WHEN 3 THEN COALESCE(p.tier3_price, p.tier1_price)
              ELSE p.tier1_price
            END INTO v_tier_price
            FROM products p WHERE p.id = (v_chem->>'product_id')::uuid;
            -- Defensive check because catalog tier prices are constrained to whole cents.
            IF v_metric_unit AND v_tier_price > 0 AND v_tier_price < 0.005 THEN
              RAISE EXCEPTION 'FIELD_APP_UNIT_AMOUNT_TOO_SMALL: The price per unit for "%" rounds to zero cents. Use a sold unit with a price that can be recorded in whole cents.', v_line_name;
            END IF;
            v_unit_price   := ROUND(v_tier_price * 100)::bigint;
            v_price_source := 'tier';
          END IF;

          v_unit_price := COALESCE(v_unit_price, 0);
          v_unit_cost  := CASE WHEN (v_chem->>'product_id') IS NOT NULL THEN COALESCE(ROUND(v_catalog_cost * 100)::bigint, 0)
                               ELSE COALESCE(v_entered_cost, 0) END;

          -- PARKED-010 (field-app billing unit fix): the applied amount (v_chem_qty_b) is in the
          -- RATE unit (e.g. oz), but v_unit_price is per the product's SOLD unit (inventory_unit,
          -- e.g. $/gal). Convert the applied amount into the pricing unit BEFORE multiplying, so a
          -- 16 oz/ac product at $32.10/gal bills $/gal x gallons (not $/gal x ounces = ~128x high).
          -- Manual line (no product_id): no inventory_unit, so price in the rate unit as entered
          -- (identity). If the units genuinely do not convert (e.g. an oz rate on a product sold
          -- "per unit"), refuse rather than silently mis-bill.
          -- #1990 Sol: a product with no sold unit has no unit its price is per (the sent-quote check reads unit_size,
          -- this would price the rate unit), so refuse it here as the grower share already does.
          IF (v_chem->>'product_id') IS NOT NULL AND COALESCE(v_inv_unit, '') !~ '[[:alnum:]]' THEN
            RAISE EXCEPTION 'FIELD_APP_UNIT_UNCONVERTIBLE: cannot price "%" — the product has no sold unit. Fix this product''s units before invoicing this field application.',
              COALESCE(NULLIF(v_chem->>'description', ''), (v_chem->>'product_id'));
          END IF;
          v_priced_qty := public._field_app_invoice_priced_quantity(v_chem_qty_b, v_ta_unit, COALESCE(v_inv_unit, v_ta_unit), v_form);
          IF v_priced_qty IS NULL THEN
            RAISE EXCEPTION 'FIELD_APP_UNIT_UNCONVERTIBLE: cannot price "%" — rate unit "%" does not convert to the product''s sold unit "%". Fix this product''s units before invoicing this field application.',
              COALESCE(NULLIF(v_chem->>'description', ''), (v_chem->>'product_id')), v_ta_unit, COALESCE(v_inv_unit, v_ta_unit);
          END IF;
          -- Round once to the stored precision so quantity x unit_price == extended_cents
          -- (the invoice line stays internally consistent on any later re-compute).
          -- Sol round 2: a positive applied amount that rounds to zero in the sold unit is refused, not billed at $0.
          -- #3253: the payers' quantities add up to the field total rounded once. Each payer's exact quantity is floored
          -- to four places and the leftover ten-thousandths go to the largest remainders (primary payer first, then
          -- customer id), the rule split acres follow (20270419190200). A single payer bills ROUND(quantity, 4) as before.
          v_exact_qty := v_priced_qty;
          WITH per AS (
            SELECT (c->>'customer_id')::uuid AS customer_id,
                   COALESCE((c->>'is_primary')::boolean, false) AS is_primary,
                   public._field_app_invoice_priced_quantity(
                     v_rate * (SELECT COALESCE(SUM((r->>'share_acres')::numeric), 0)
                                 FROM jsonb_array_elements(v_shares -> 'rows') r
                                WHERE (r->>'customer_id')::uuid = (c->>'customer_id')::uuid
                                  AND (r->>'price_override_cents') IS NULL),
                     v_ta_unit, COALESCE(v_inv_unit, v_ta_unit), v_form) AS exact
              FROM jsonb_array_elements(v_customers) c
          ), floored AS (
            SELECT customer_id, is_primary, exact,
                   floor(exact * 10000) / 10000 AS floor_qty,
                   exact * 10000 - floor(exact * 10000) AS remainder
              FROM per WHERE exact > 0
          ), ranked AS (
            SELECT f.*, row_number() OVER (ORDER BY f.remainder DESC, f.is_primary DESC, f.customer_id) AS remainder_rank,
                   ((ROUND(SUM(f.exact) OVER (), 4) - SUM(f.floor_qty) OVER ()) * 10000)::bigint AS units_left
              FROM floored f
          )
          SELECT floor_qty + CASE WHEN remainder > 0 AND remainder_rank <= units_left THEN 0.0001 ELSE 0 END
            INTO v_priced_qty
            FROM ranked WHERE customer_id = v_customer_id;
          -- Sol round 2: a positive applied amount that rounds to zero in the sold unit is refused, not billed at $0.
          IF v_exact_qty > 0 AND COALESCE(v_priced_qty, 0) = 0 THEN
            RAISE EXCEPTION 'FIELD_APP_UNIT_AMOUNT_TOO_SMALL: The quantity for "%" is too small to record in %. Use a smaller sold unit for this product.', v_line_name, COALESCE(v_inv_unit, v_ta_unit, 'the selected unit');
          END IF;
          v_priced_qty := ROUND(v_priced_qty, 4);
          IF v_priced_qty >= 100000000 THEN
            RAISE EXCEPTION 'FIELD_APP_QUANTITY_TOO_LARGE: The quantity for "%" is too large to fit on an invoice line in %. Check the applied rate, acres and sold unit.', v_line_name, COALESCE(v_inv_unit, v_ta_unit, 'the selected unit');
          END IF;
          v_extended   := safe_cents_qty(v_unit_price, v_priced_qty);

          SELECT * INTO v_conv FROM public._field_app_invoice_gl_lb(ROUND(v_chem_qty_b, 4), v_ta_unit, v_form);

          INSERT INTO invoice_items (
            invoice_id, product_id, description, quantity, unit_size,
            unit_price_cents, extended_cents, cost_cents,
            sort_order, rate_per_acre, rate_unit,
            quoted_price_cents, is_application_fee, price_source,
            warehouse, vendor, total_applied, total_applied_unit,
            total_applied_gl_lb, gl_lb_unit, epa_registration, product_form
          ) VALUES (
            v_invoice_id,
            (v_chem->>'product_id')::uuid,
            v_chem->>'description',
            ROUND(v_priced_qty, 4),
            COALESCE(v_inv_unit, v_chem->>'unit_size'),
            v_unit_price, v_extended, v_unit_cost,
            COALESCE((v_chem->>'sort_order')::int, 0),
            v_rate,
            v_chem->>'rate_unit',
            v_quoted_price, false, v_price_source,
            v_wh, v_vendor, ROUND(v_chem_qty_b, 4), v_ta_unit,
            v_conv.converted_value, v_conv.converted_unit, v_epa, v_form
          );

          v_invoice_total := v_invoice_total + v_extended;
          -- PARKED-010: cost (v_unit_cost is also per the SOLD unit) must use the converted
          -- quantity too, otherwise margin = revenue(gallons) - cost(ounces) is wildly wrong.
          v_invoice_cost  := v_invoice_cost + safe_cents_qty(v_unit_cost, v_priced_qty);
        END IF;
      END;
    END LOOP;

    IF p_application_service_id IS NOT NULL THEN
      SELECT car.rate_per_acre_cents INTO v_fee_rate
        FROM customer_application_rates car
       WHERE car.customer_id            = v_customer_id
         AND car.application_service_id = p_application_service_id
         -- Price the application fee at the season THIS INVOICE IS FILED UNDER, whether it was
         -- just inserted (v_season, from the invoice date) or already existed (its stored
         -- season). Reading the clock here instead let a row be filed in one season and priced
         -- in another (rls-security-reviewer M3 / migration-drift-reviewer H1, 2026-09-04).
         AND car.season                 = v_invoice_season
       LIMIT 1;
      IF v_fee_rate IS NULL THEN v_fee_rate := v_app_service.default_rate_per_acre_cents; END IF;

      SELECT COALESCE(SUM((value->>'share_acres')::numeric), 0)
        INTO v_fee_acres
        FROM jsonb_array_elements(v_shares -> 'rows') AS value
       WHERE (value->>'customer_id')::uuid = v_customer_id
         AND (value->>'price_override_cents') IS NULL;

      IF v_fee_rate > 0 AND v_fee_acres > 0 THEN
        v_fee_extended := safe_cents_qty(v_fee_rate, v_fee_acres);
        v_fee_cost     := safe_cents_qty(v_app_service.cost_per_acre_cents, v_fee_acres);
        INSERT INTO invoice_items (
          invoice_id, description, quantity, unit_price_cents, extended_cents,
          cost_cents, sort_order, acres, rate_per_acre, rate_unit,
          is_application_fee, price_source
        ) VALUES (
          v_invoice_id, v_app_service.name, v_fee_acres,
          v_fee_rate, v_fee_extended, v_fee_cost,
          9999, v_fee_acres, v_fee_rate, 'acre',
          true, 'tier'
        );
        v_invoice_total := v_invoice_total + v_fee_extended;
        v_invoice_cost  := v_invoice_cost + v_fee_cost;
      END IF;
    END IF;

    -- #32: FUEL SURCHARGE LINE (owner-configured; OFF + blank by default = NOTHING here).
    SELECT COALESCE(SUM((value->>'share_acres')::numeric), 0)
      INTO v_surcharge_acres
      FROM jsonb_array_elements(v_shares -> 'rows') AS value
     WHERE (value->>'customer_id')::uuid = v_customer_id
       AND (value->>'price_override_cents') IS NULL;

    v_surcharge_cents := compute_fuel_surcharge_cents(v_surcharge_acres, v_invoice_total);

    IF v_surcharge_cents > 0 THEN
      INSERT INTO invoice_items (
        invoice_id, description, quantity, unit_price_cents, extended_cents,
        cost_cents, sort_order, acres, rate_per_acre, rate_unit,
        is_application_fee, price_source
      ) VALUES (
        v_invoice_id, 'Fuel Surcharge', 1,
        v_surcharge_cents, v_surcharge_cents, 0,
        9998, NULL, NULL, NULL,
        true, 'manual'
      );
      v_invoice_total := v_invoice_total + v_surcharge_cents;
    END IF;
    -- #32 END

    UPDATE invoices SET
      total_amount_cents = v_invoice_total,
      total_cost_cents   = v_invoice_cost,
      updated_at         = now()
    WHERE id = v_invoice_id;

    IF v_is_new_invoice THEN
      INSERT INTO financial_audit_log (
        operation_type, entity_type, entity_id, actor_role,
        new_values, total_impact_cents, description
      ) VALUES (
        'invoice_created', 'invoice', v_invoice_id,
        (SELECT role FROM profiles WHERE id = v_actor),
        jsonb_build_object(
          'invoice_number', (SELECT invoice_number FROM invoices WHERE id = v_invoice_id),
          'customer_id', v_customer_id,
          'total_cents', v_invoice_total
        ),
        v_invoice_total,
        'Field application invoice created'
      );
    END IF;

    SELECT COALESCE(SUM((value->>'share_acres')::numeric), 0)
      INTO v_total_share_acres
      FROM jsonb_array_elements(v_shares -> 'rows') AS value
     WHERE (value->>'customer_id')::uuid = v_customer_id;

    INSERT INTO invoice_shares (
      invoice_id, customer_id, customer_name,
      split_percentage, acres, amount_cents,
      is_primary, sort_order,
      price_per_acre_cents, pricing_note
    ) VALUES (
      v_invoice_id, v_customer_id, v_customer_name,
      100.0, v_total_share_acres, v_invoice_total,
      v_is_primary, 0,
      CASE WHEN v_has_override
        THEN (SELECT (value->>'price_override_cents')::bigint
              FROM jsonb_array_elements(v_shares -> 'rows') AS value
              WHERE (value->>'customer_id')::uuid = v_customer_id
                AND (value->>'price_override_cents') IS NOT NULL LIMIT 1)
        ELSE NULL
      END,
      CASE WHEN v_has_override
        THEN (SELECT (value->>'pricing_note')
              FROM jsonb_array_elements(v_shares -> 'rows') AS value
              WHERE (value->>'customer_id')::uuid = v_customer_id
                AND (value->>'price_override_cents') IS NOT NULL LIMIT 1)
        ELSE NULL
      END
    );
  END LOOP;

  FOR v_loc IN SELECT * FROM jsonb_array_elements(p_locations)
  LOOP
    INSERT INTO field_app_locations (
      invoice_id, invoice_group_id,
      field_id, map_number, total_acres, planted_acres,
      applied_acres, crop_type, wind_direction, sort_order
    ) VALUES (
      CASE WHEN v_invoice_group_id IS NULL THEN v_invoice_ids[1] ELSE NULL END,
      v_invoice_group_id,
      (v_loc->>'field_id')::uuid,
      (v_loc->>'map_number')::int,
      (v_loc->>'total_acres')::numeric,
      (v_loc->>'planted_acres')::numeric,
      (v_loc->>'applied_acres')::numeric,
      v_loc->>'crop_type',
      v_loc->>'wind_direction',
      COALESCE((v_loc->>'sort_order')::int, 0)
    ) RETURNING id INTO v_loc_id;

    FOR v_share_row IN
      SELECT * FROM jsonb_array_elements(v_shares -> 'rows') AS value
      WHERE (value->>'field_id')::uuid = (v_loc->>'field_id')::uuid
        AND NOT ((value->>'customer_id')::uuid = ANY(v_skipped_customer_ids))
    LOOP
      INSERT INTO field_app_location_shares (
        location_id, customer_id, split_pct, acres, amount_cents
      ) VALUES (
        v_loc_id,
        (v_share_row->>'customer_id')::uuid,
        (v_share_row->>'split_pct')::numeric,
        (v_share_row->>'share_acres')::numeric,
        0
      );
    END LOOP;
  END LOOP;

  INSERT INTO activity_feed (
    event_type, description, performed_by, related_entity_type, related_entity_id
  ) VALUES (
    CASE WHEN p_invoice_id IS NULL THEN 'field_app_invoice_created' ELSE 'field_app_invoice_updated' END,
    'Field app invoice ' ||
      CASE WHEN v_invoice_group_id IS NOT NULL
           THEN '(group of ' || v_customer_count || ') '
           ELSE '' END ||
      'saved with ' || array_length(v_invoice_ids, 1) || ' invoice(s)',
    p_performed_by, 'invoice', v_invoice_ids[1]
  );

  v_result := jsonb_build_object(
    'invoice_ids',      to_jsonb(v_invoice_ids),
    'invoice_group_id', v_invoice_group_id
  );

  IF p_idempotency_key IS NOT NULL THEN
    INSERT INTO idempotency_keys (idempotency_key, operation, result)
    VALUES (p_idempotency_key, 'save_field_app_invoice', v_result);
  END IF;

  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.save_field_app_invoice(
  p_invoice_id uuid,
  p_invoice jsonb,
  p_locations jsonb,
  p_chemicals jsonb,
  p_performed_by uuid,
  p_application_service_id uuid DEFAULT NULL::uuid,
  p_idempotency_key text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_fingerprint text;
  v_replay jsonb;
  v_result jsonb;
  v_group uuid;
  v_location_ids jsonb;
BEGIN
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED: save_field_app_invoice requires p_idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF v_actor IS NULL OR p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ACTOR_MISMATCH: p_performed_by must match auth.uid()' USING ERRCODE = 'P0001';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = v_actor AND is_active = true AND role IN ('admin', 'sales_rep')) THEN
    RAISE EXCEPTION 'Not authorized: active admin or sales role required to save field application invoices';
  END IF;
  v_fingerprint := public._replay_fingerprint_20261015(jsonb_build_object(
    'actor_id', v_actor, 'invoice_id', p_invoice_id, 'invoice', p_invoice,
    'locations', p_locations, 'chemicals', p_chemicals,
    'application_service_id', p_application_service_id));
  v_replay := public.check_idempotency_intent(p_idempotency_key, 'save_field_app_invoice', v_actor, v_fingerprint);
  IF v_replay IS NOT NULL AND jsonb_typeof(v_replay -> 'result') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'IDEMPOTENCY_RESULT_INVALID';
  END IF;
  -- Release #2388 Sol HIGH 3: a new save rebuilds only invoices this editor built (they carry its field rows); a job's,
  -- blend ticket's or Split Billing set's would have its payers cancelled and re-billed from Field Setup. Locks as the
  -- save's lock layer does (same order), so the group checked is the group rebuilt.
  IF v_replay IS NULL AND p_invoice_id IS NOT NULL THEN
    SELECT invoice_group_id INTO v_group FROM public.invoices WHERE id = p_invoice_id AND deleted_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Invoice not found: %', p_invoice_id;
    END IF;
    IF v_group IS NOT NULL THEN
      PERFORM pg_advisory_xact_lock(hashtextextended(v_group::text, 0));
      PERFORM 1 FROM public.invoices WHERE invoice_group_id = v_group AND deleted_at IS NULL ORDER BY id LIMIT 1 FOR UPDATE;
      PERFORM 1 FROM public.invoices WHERE invoice_group_id = v_group AND deleted_at IS NULL ORDER BY id FOR UPDATE;
    ELSE
      PERFORM 1 FROM public.invoices WHERE id = p_invoice_id AND deleted_at IS NULL FOR UPDATE;
    END IF;
    -- Re-read under the locks, as the lock layer does: the target still exists and is still in the group checked.
    IF NOT EXISTS (SELECT 1 FROM public.invoices WHERE id = p_invoice_id AND deleted_at IS NULL) THEN
      RAISE EXCEPTION 'Invoice not found: %', p_invoice_id;
    END IF;
    IF (SELECT invoice_group_id FROM public.invoices WHERE id = p_invoice_id) IS DISTINCT FROM v_group THEN
      RAISE EXCEPTION 'Invoice group changed while saving; reload and try again';
    END IF;
    IF EXISTS (SELECT 1 FROM public.invoices
                WHERE (id = p_invoice_id OR (v_group IS NOT NULL AND invoice_group_id = v_group AND deleted_at IS NULL))
                  AND field_app_billing_set_id IS NOT NULL) THEN
      RAISE EXCEPTION 'FIELD_APP_WRONG_EDITOR: Nothing was saved. This invoice was made by Split Billing, so it cannot be changed on the field application invoice screen.'
        USING ERRCODE = 'P0001';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.field_app_locations l
                    WHERE (v_group IS NULL AND l.invoice_id = p_invoice_id)
                       OR (v_group IS NOT NULL AND l.invoice_group_id = v_group)) THEN
      RAISE EXCEPTION 'FIELD_APP_WRONG_EDITOR: Nothing was saved. This invoice has no fields from the field application invoice screen (it was made another way, such as from a job or a blend ticket), so its farms and lines cannot be rebuilt here.'
        USING ERRCODE = 'P0001';
    END IF;
    -- #2906: every Save replaces the field rows of the invoice or its whole group with new ids, so the ids the screen
    -- loaded are its version. Compared under the rebuild locks, before anything is removed.
    IF p_invoice ? 'expected_location_ids' THEN
      SELECT COALESCE(jsonb_agg(l.id ORDER BY l.id), '[]'::jsonb) INTO v_location_ids
        FROM public.field_app_locations l
       WHERE (v_group IS NULL AND l.invoice_id = p_invoice_id)
          OR (v_group IS NOT NULL AND l.invoice_group_id = v_group);
      IF (SELECT COALESCE(jsonb_agg(e ORDER BY e), '[]'::jsonb)
            FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(p_invoice -> 'expected_location_ids') = 'array'
                                                THEN p_invoice -> 'expected_location_ids' ELSE '[null]'::jsonb END) e)
         IS DISTINCT FROM (SELECT COALESCE(jsonb_agg(e ORDER BY e), '[]'::jsonb) FROM jsonb_array_elements_text(v_location_ids) e) THEN
        RAISE EXCEPTION 'FIELD_APP_DRAFT_CHANGED: Nothing was saved. This invoice was changed since you opened it. Reload it and make your changes again.'
          USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END IF;

  v_result := public._save_field_app_invoice_replay_impl_20261015(
    p_invoice_id, p_invoice, p_locations, p_chemicals, p_performed_by,
    p_application_service_id, p_idempotency_key);

  -- The field rows the result's invoice (or group) carries now.
  v_group := (v_result ->> 'invoice_group_id')::uuid;
  SELECT COALESCE(jsonb_agg(l.id ORDER BY l.id), '[]'::jsonb) INTO v_location_ids
    FROM public.field_app_locations l
   WHERE (v_group IS NULL AND l.invoice_id = (v_result -> 'invoice_ids' ->> 0)::uuid)
      OR (v_group IS NOT NULL AND l.invoice_group_id = v_group);

  IF v_replay IS NOT NULL THEN
    -- A retry of a finished Save returns its receipt unchanged, marked when the draft was rebuilt after it, so the
    -- screen stops instead of writing its Applied Info and billing over the newer Save.
    IF v_result ? 'saved_location_ids' AND (v_result -> 'saved_location_ids') IS DISTINCT FROM v_location_ids THEN
      RETURN v_result || jsonb_build_object('draft_superseded', true);
    END IF;
    RETURN v_result;
  END IF;

  v_result := v_result || jsonb_build_object('saved_location_ids', v_location_ids);
  PERFORM public._bind_replay_receipt_20261015(p_idempotency_key, 'save_field_app_invoice', v_fingerprint);
  UPDATE public.idempotency_keys SET result = v_result
   WHERE idempotency_key = p_idempotency_key AND operation = 'save_field_app_invoice';
  RETURN v_result;
END;
$function$;

-- #3253: the on-page split preview allocates payer quantities the way Save does (20270129171000 body + the allocation).
CREATE OR REPLACE FUNCTION public._preview_field_app_invoice_split_impl_20260908(p_locations jsonb, p_chemicals jsonb, p_application_service_id uuid DEFAULT NULL::uuid, p_invoice_id uuid DEFAULT NULL::uuid, p_invoice_date date DEFAULT NULL::date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_field_ids         uuid[];
  v_applied_acres_map jsonb := '{}'::jsonb;
  v_loc               jsonb;
  v_shares            jsonb;
  v_customers         jsonb;
  v_customer          jsonb;
  v_customer_id       uuid;
  v_customer_tier     int;
  v_app_service       record;
  v_per_customer      jsonb := '[]'::jsonb;
  v_customer_lines    jsonb;
  v_grand_total       bigint := 0;
  v_chem              jsonb;
  v_share_row         jsonb;
  v_chem_qty_a        numeric;
  v_chem_qty_b        numeric;
  v_share_acres       numeric;
  v_field_override    bigint;
  v_unit_price        bigint;
  v_extended          bigint;
  v_fee_rate          bigint;
  v_fee_acres         numeric;
  v_fee_extended      bigint;
  v_customer_total    bigint;
  v_rate              numeric;
  v_ta_unit           text;       -- PARKED-010: rate unit of the applied amount
  v_inv_unit          text;       -- PARKED-010: product's sold/pricing unit
  v_form              text;       -- PARKED-010: product_form (liquid/dry)
  v_priced_qty        numeric;    -- PARKED-010: applied qty converted into the pricing unit
  v_group_id          uuid;
  v_skipped_customer_ids uuid[] := '{}';
  v_qi_prices         bigint[];
  v_quote_price_date  date;
  v_surcharge_acres   numeric;
  v_surcharge_cents   bigint;
  v_customer_count    int;        -- CRX-SEC-001: mirrors save's single-customer test
  v_new_season        integer;    -- CRX-SEC-001: season a NOT-YET-SAVED invoice would be filed under
  v_row_season        integer;    -- CRX-SEC-001: season an ALREADY-SAVED member carries
  v_price_season      integer;    -- CRX-SEC-001: the season the fee is actually priced at
  v_sent_unit         text;       -- #3252: the unit a typed price was entered per
  v_unit_factor       numeric;    -- #3252: units the price was typed per, in one current sold unit
BEGIN
  -- PARKED-007 (codex-driven cycle 5 #1 HIGH): in-body role gate — without it
  -- ANY authenticated role (applicator, driver, etc.) can call this SECDEF
  -- function with arbitrary field_ids and receive private customer pricing
  -- and split detail. RLS doesn't apply (we're SECDEF), the EXECUTE grant to
  -- `authenticated` widens beyond billing roles. Mirrors the save side's gate.
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'AUTH_REQUIRED' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT (is_admin() OR is_sales_rep()) THEN
    RAISE EXCEPTION 'INSUFFICIENT_ROLE: only admins or sales reps can preview field-app invoice splits'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  FOR v_loc IN SELECT * FROM jsonb_array_elements(p_locations)
  LOOP
    v_field_ids := array_append(v_field_ids, (v_loc->>'field_id')::uuid);
    v_applied_acres_map := v_applied_acres_map || jsonb_build_object(
      v_loc->>'field_id',
      GREATEST(COALESCE((v_loc->>'applied_acres')::numeric, 0), 0)
    );
  END LOOP;

  IF v_field_ids IS NULL THEN
    RETURN jsonb_build_object('per_customer', '[]'::jsonb, 'grand_total_cents', 0, 'customer_count', 0);
  END IF;

  v_shares    := derive_customer_shares_from_fields(v_field_ids, v_applied_acres_map);
  v_customers := v_shares -> 'customers';
  -- CRX-SEC-001 (2026-09-06): counted BEFORE the deleted-member skip, exactly like save's
  -- v_customer_count, because save's single-customer branch tests the DERIVED list.
  v_customer_count := jsonb_array_length(v_customers);
  -- The season a customer WITHOUT an existing invoice would be filed under. Same expression
  -- and same America/Chicago fallback as _save_field_app_invoice_impl_20260714's v_season, so
  -- a preview and the save it precedes cannot land on different sides of October 1.
  v_new_season := compute_season(COALESCE(p_invoice_date, (now() AT TIME ZONE 'America/Chicago')::date));

  IF p_invoice_id IS NOT NULL THEN
    SELECT invoice_group_id INTO v_group_id FROM invoices WHERE id = p_invoice_id;
    IF v_group_id IS NOT NULL THEN
      SELECT COALESCE(array_agg(DISTINCT d.customer_id), '{}') INTO v_skipped_customer_ids
        FROM invoices d
       WHERE d.invoice_group_id = v_group_id
         AND d.deleted_at IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM invoices l
            WHERE l.invoice_group_id = v_group_id
              AND l.customer_id = d.customer_id
              AND l.deleted_at IS NULL
         );
    END IF;
  END IF;

  IF p_application_service_id IS NOT NULL THEN
    SELECT * INTO v_app_service FROM application_services WHERE id = p_application_service_id;
    IF NOT FOUND OR NOT v_app_service.is_active THEN
      RAISE EXCEPTION 'Application service not found or inactive: %', p_application_service_id;
    END IF;
  END IF;

  FOR v_customer IN SELECT * FROM jsonb_array_elements(v_customers)
  LOOP
    v_customer_id    := (v_customer->>'customer_id')::uuid;
    IF v_customer_id = ANY(v_skipped_customer_ids) THEN CONTINUE; END IF;
    v_customer_tier  := COALESCE((v_customer->>'tier')::int, 1);
    -- KI-81 (Luna round 7): the date the save checks THIS customer's quotes on, the date their invoice will carry.
    v_quote_price_date := COALESCE(p_invoice_date,
                                   (SELECT i.invoice_date FROM invoices i
                                     WHERE v_group_id IS NOT NULL AND i.invoice_group_id = v_group_id
                                       AND i.customer_id = v_customer_id AND i.deleted_at IS NULL
                                       AND i.status IN ('draft', 'unposted')  -- as the save: a voided child is replaced, dated today
                                     ORDER BY i.invoice_date DESC LIMIT 1),
                                   -- CodeRabbit: the edited invoice's date only for its own grower; a new member's invoice is dated today
                                   (SELECT invoice_date FROM invoices WHERE id = p_invoice_id AND customer_id = v_customer_id
                                                                         AND status IN ('draft', 'unposted')),
                                   (now() AT TIME ZONE 'America/Chicago')::date);
    v_customer_total := 0;
    v_customer_lines := '[]'::jsonb;

    FOR v_share_row IN
      SELECT * FROM jsonb_array_elements(v_shares -> 'rows') AS value
      WHERE (value->>'customer_id')::uuid = v_customer_id
        AND (value->>'price_override_cents') IS NOT NULL
    LOOP
      v_share_acres    := (v_share_row->>'share_acres')::numeric;
      v_field_override := (v_share_row->>'price_override_cents')::bigint;
      v_extended := ROUND(v_field_override * v_share_acres)::bigint;
      v_customer_lines := v_customer_lines || jsonb_build_object(
        'kind', 'grower_share',
        'description', (v_share_row->>'field_name') || ' grower share @ $' ||
                       (v_field_override / 100.0)::numeric(12,2) || '/ac',
        'quantity', v_share_acres,
        'unit_price_cents', v_field_override,
        'extended_cents', v_extended
      );
      v_customer_total := v_customer_total + v_extended;
    END LOOP;

    FOR v_chem IN SELECT * FROM jsonb_array_elements(p_chemicals)
    LOOP
      v_chem_qty_a := 0;
      v_chem_qty_b := 0;
      v_rate := COALESCE((v_chem->>'rate_per_acre')::numeric, 0);
      FOR v_share_row IN
        SELECT * FROM jsonb_array_elements(v_shares -> 'rows') AS value
        WHERE (value->>'customer_id')::uuid = v_customer_id
      LOOP
        v_share_acres := (v_share_row->>'share_acres')::numeric;
        IF (v_share_row->>'price_override_cents') IS NOT NULL THEN
          v_chem_qty_a := v_chem_qty_a + (v_rate * v_share_acres);
        ELSE
          v_chem_qty_b := v_chem_qty_b + (v_rate * v_share_acres);
        END IF;
      END LOOP;

      IF v_chem_qty_b > 0 THEN
        v_unit_price := NULL;
        IF v_chem ? 'manual_override' AND (v_chem->>'manual_override')::boolean = true
           AND (v_chem->>'unit_price_cents') IS NOT NULL THEN
          v_unit_price := (v_chem->>'unit_price_cents')::bigint;
          -- #3252 (Codex App on #3726): a price typed per a sold unit the product no longer uses previews converted to the
          -- current sold unit, as Save bills it. Where Save refuses (units do not convert, or under a cent) it previews $0.
          v_sent_unit := NULLIF(btrim(public.unit_fold_invisible(v_chem->>'unit_size')), '');
          IF (v_chem->>'product_id') IS NOT NULL AND v_sent_unit IS NOT NULL THEN
            SELECT p.inventory_unit, p.product_form::text INTO v_inv_unit, v_form
              FROM products p WHERE p.id = (v_chem->>'product_id')::uuid;
            IF lower(v_sent_unit) IS DISTINCT FROM lower(btrim(COALESCE(v_inv_unit, ''))) THEN
              v_unit_factor := public._field_app_invoice_priced_quantity(1, v_inv_unit, v_sent_unit, v_form);
              v_unit_price := CASE WHEN v_unit_factor IS NULL OR v_unit_factor <= 0 THEN 0
                                   ELSE ROUND((v_chem->>'unit_price_cents')::numeric * v_unit_factor)::bigint END;
            END IF;
          END IF;
        END IF;
        IF v_unit_price IS NULL AND (v_chem->>'product_id') IS NOT NULL THEN
          -- KI-81 (Mason, 2026-11-17): only THIS customer's own sent, unexpired quote prices the chemical,
          -- the same quotes the save uses (no locks here; the save also runs the sent-price lock).
          SELECT array_agg(DISTINCT ROUND(qi.price_per_unit * 100)::bigint) INTO v_qi_prices
            FROM quotes q
            JOIN quote_sections qs ON qs.quote_id = q.id
                                  AND qs.field_id = ANY(ARRAY(SELECT DISTINCT (r->>'field_id')::uuid FROM jsonb_array_elements(v_shares -> 'rows') r
                                     WHERE (r->>'customer_id')::uuid = v_customer_id AND COALESCE((r->>'split_pct')::numeric, 0) > 0 AND COALESCE((r->>'share_acres')::numeric, 0) > 0 AND (r->>'price_override_cents') IS NULL))
            JOIN quote_items qi ON qi.section_id = qs.id AND qi.quote_id = qs.quote_id
           WHERE q.customer_id = v_customer_id
             AND public._field_app_quote_eligible(q, (v_chem->>'product_id')::uuid,
                   ARRAY(SELECT DISTINCT (r->>'field_id')::uuid FROM jsonb_array_elements(v_shares -> 'rows') r
                                     WHERE (r->>'customer_id')::uuid = v_customer_id AND COALESCE((r->>'split_pct')::numeric, 0) > 0 AND COALESCE((r->>'share_acres')::numeric, 0) > 0 AND (r->>'price_override_cents') IS NULL), v_quote_price_date)
             AND qi.product_id = (v_chem->>'product_id')::uuid
             AND qi.price_per_unit >= 0;
          IF cardinality(v_qi_prices) > 1 THEN
            RAISE EXCEPTION 'FIELD_APP_QUOTE_PRICE_CONFLICT: % is quoted at more than one price for these fields. Type the agreed price on that line, then save again.',
              COALESCE((SELECT product_name FROM products WHERE id = (v_chem->>'product_id')::uuid), 'A product')
              USING ERRCODE = 'P0001';
          END IF;
          v_unit_price := v_qi_prices[1];
        END IF;
        IF v_unit_price IS NULL AND (v_chem->>'product_id') IS NOT NULL THEN
          SELECT CASE v_customer_tier
            WHEN 1 THEN COALESCE(ROUND(p.tier1_price * 100), 0)
            WHEN 2 THEN COALESCE(ROUND(p.tier2_price * 100), ROUND(p.tier1_price * 100), 0)
            WHEN 3 THEN COALESCE(ROUND(p.tier3_price * 100), ROUND(p.tier1_price * 100), 0)
            ELSE COALESCE(ROUND(p.tier1_price * 100), 0)
          END INTO v_unit_price FROM products p WHERE p.id = (v_chem->>'product_id')::uuid;
        END IF;
        v_unit_price := COALESCE(v_unit_price, 0);

        -- PARKED-010 (preview parity with save_field_app_invoice): the applied amount is in the
        -- RATE unit but v_unit_price is per the product's SOLD unit; convert before pricing so this
        -- on-page customer-split preview shows the same dollars the saved invoice will (not ~128x).
        v_ta_unit  := COALESCE(NULLIF(v_chem->>'rate_unit', ''), NULLIF(v_chem->>'unit_size', ''));
        v_inv_unit := NULL;
        v_form     := NULL;
        IF (v_chem->>'product_id') IS NOT NULL THEN
          SELECT p.inventory_unit, p.product_form::text INTO v_inv_unit, v_form
            FROM products p WHERE p.id = (v_chem->>'product_id')::uuid;
        END IF;
        -- #1990 Sol: a product with no sold unit is refused by the save; preview it at $0 like any unconvertible line.
        v_priced_qty := CASE WHEN (v_chem->>'product_id') IS NOT NULL AND COALESCE(v_inv_unit, '') !~ '[[:alnum:]]' THEN NULL
                             ELSE field_app_priced_quantity(v_chem_qty_b, v_ta_unit, COALESCE(v_inv_unit, v_ta_unit), v_form) END;
        -- Unconvertible units (save blocks with FIELD_APP_UNIT_UNCONVERTIBLE): preview the line at
        -- $0 rather than the old ~128x figure or crashing the preview.
        IF v_priced_qty IS NULL THEN
          v_priced_qty := 0;
        ELSE
          -- #3253 (Codex App on #3726): split payers preview the quantities Save allocates, so the amounts checked before
          -- saving match the invoices. Same rule as the writer: floor each payer's exact quantity to four places and give
          -- the leftover ten-thousandths to the largest remainders (primary payer first, then customer id).
          WITH per AS (
            SELECT (c->>'customer_id')::uuid AS customer_id,
                   COALESCE((c->>'is_primary')::boolean, false) AS is_primary,
                   public._field_app_invoice_priced_quantity(
                     v_rate * (SELECT COALESCE(SUM((r->>'share_acres')::numeric), 0)
                                 FROM jsonb_array_elements(v_shares -> 'rows') r
                                WHERE (r->>'customer_id')::uuid = (c->>'customer_id')::uuid
                                  AND (r->>'price_override_cents') IS NULL),
                     v_ta_unit, COALESCE(v_inv_unit, v_ta_unit), v_form) AS exact
              FROM jsonb_array_elements(v_customers) c
          ), floored AS (
            SELECT customer_id, is_primary, exact,
                   floor(exact * 10000) / 10000 AS floor_qty,
                   exact * 10000 - floor(exact * 10000) AS remainder
              FROM per WHERE exact > 0
          ), ranked AS (
            SELECT f.*, row_number() OVER (ORDER BY f.remainder DESC, f.is_primary DESC, f.customer_id) AS remainder_rank,
                   ((ROUND(SUM(f.exact) OVER (), 4) - SUM(f.floor_qty) OVER ()) * 10000)::bigint AS units_left
              FROM floored f
          )
          SELECT floor_qty + CASE WHEN remainder > 0 AND remainder_rank <= units_left THEN 0.0001 ELSE 0 END
            INTO v_priced_qty
            FROM ranked WHERE customer_id = v_customer_id;
          v_priced_qty := ROUND(COALESCE(v_priced_qty, 0), 4);
        END IF;
        v_extended := ROUND(v_unit_price * v_priced_qty)::bigint;
        v_customer_lines := v_customer_lines || jsonb_build_object(
          'kind', 'chemical', 'description', v_chem->>'description',
          'quantity', v_priced_qty,
          'unit_price_cents', v_unit_price, 'extended_cents', v_extended
        );
        v_customer_total := v_customer_total + v_extended;
      END IF;
    END LOOP;

    IF p_application_service_id IS NOT NULL THEN
      -- CRX-SEC-001: resolve the season THIS customer's invoice is (or would be) filed under,
      -- reproducing _save_field_app_invoice_impl_20260714's branch order exactly:
      --   1. an existing live member of the group  -> that row's stored season
      --   2. a single-customer edit of p_invoice_id -> that row's stored season
      --   3. otherwise (a new invoice)              -> compute_season(invoice date)
      -- Save never re-seasons an existing invoice (DECISION_LOG 2026-09-04), so branches 1
      -- and 2 must read the STORED season rather than recompute one.
      --
      -- v_row_season is reset at the top of every iteration. The hazard is not the SELECT INTO
      -- itself -- PL/pgSQL assigns NULL to the target when the query returns no row -- it is the
      -- IF/ELSIF below, which can take NEITHER branch (no group, and either no p_invoice_id or a
      -- multi-customer split). In that case nothing assigns v_row_season at all and, without this
      -- reset, it would still hold the PREVIOUS customer's season and price this customer's fee
      -- against the wrong year. The reset makes branch 3 reachable rather than inherited.
      --
      -- COALESCE treats "no row found" and "row found with a NULL season" the same way, falling
      -- through to the computed season where save would instead match no rate row and use the
      -- service default. That divergence cannot occur today because invoices.season is NOT NULL
      -- with a default; if that constraint is ever relaxed, this line must be revisited.
      v_row_season := NULL;
      IF v_group_id IS NOT NULL THEN
        SELECT i.season INTO v_row_season
          FROM invoices i
         WHERE i.invoice_group_id = v_group_id
           AND i.customer_id      = v_customer_id
           AND i.deleted_at IS NULL
         LIMIT 1;
      ELSIF p_invoice_id IS NOT NULL AND v_customer_count = 1 THEN
        SELECT i.season INTO v_row_season FROM invoices i WHERE i.id = p_invoice_id;
      END IF;
      v_price_season := COALESCE(v_row_season, v_new_season);

      SELECT car.rate_per_acre_cents INTO v_fee_rate
        FROM customer_application_rates car
       WHERE car.customer_id = v_customer_id
         AND car.application_service_id = p_application_service_id
         AND car.season = v_price_season LIMIT 1;
      IF v_fee_rate IS NULL THEN v_fee_rate := v_app_service.default_rate_per_acre_cents; END IF;
      SELECT COALESCE(SUM((value->>'share_acres')::numeric), 0) INTO v_fee_acres
        FROM jsonb_array_elements(v_shares -> 'rows') AS value
       WHERE (value->>'customer_id')::uuid = v_customer_id
         AND (value->>'price_override_cents') IS NULL;
      IF v_fee_rate > 0 AND v_fee_acres > 0 THEN
        v_fee_extended := ROUND(v_fee_rate * v_fee_acres)::bigint;
        v_customer_lines := v_customer_lines || jsonb_build_object(
          'kind', 'service_fee', 'description', v_app_service.name,
          'quantity', v_fee_acres, 'unit_price_cents', v_fee_rate,
          'extended_cents', v_fee_extended
        );
        v_customer_total := v_customer_total + v_fee_extended;
      END IF;
    END IF;

    SELECT COALESCE(SUM((value->>'share_acres')::numeric), 0) INTO v_surcharge_acres
      FROM jsonb_array_elements(v_shares -> 'rows') AS value
     WHERE (value->>'customer_id')::uuid = v_customer_id
       AND (value->>'price_override_cents') IS NULL;

    v_surcharge_cents := compute_fuel_surcharge_cents(v_surcharge_acres, v_customer_total);

    IF v_surcharge_cents > 0 THEN
      v_customer_lines := v_customer_lines || jsonb_build_object(
        'kind', 'fuel_surcharge', 'description', 'Fuel Surcharge',
        'quantity', 1, 'unit_price_cents', v_surcharge_cents,
        'extended_cents', v_surcharge_cents
      );
      v_customer_total := v_customer_total + v_surcharge_cents;
    END IF;

    v_per_customer := v_per_customer || jsonb_build_object(
      'customer_id',   v_customer_id,
      'customer_name', v_customer->>'customer_name',
      'is_primary',    COALESCE((v_customer->>'is_primary')::boolean, false),
      'tier',          v_customer_tier,
      'total_cents',   v_customer_total,
      'lines',         v_customer_lines
    );
    v_grand_total := v_grand_total + v_customer_total;
  END LOOP;

  RETURN jsonb_build_object(
    'per_customer',      v_per_customer,
    'grand_total_cents', v_grand_total,
    'customer_count',    jsonb_array_length(v_per_customer),
    'shares_detail',     v_shares
  );
END;
$function$;

DO $postflight$
DECLARE
  v_writer oid := to_regprocedure('public._save_field_app_invoice_impl_20260714(uuid,jsonb,jsonb,jsonb,uuid,uuid,text)');
  v_wrapper oid := to_regprocedure('public.save_field_app_invoice(uuid,jsonb,jsonb,jsonb,uuid,uuid,text)');
  v_helper oid := to_regprocedure('public._field_app_invoice_gl_lb(numeric,text,text)');
  v_preview oid := to_regprocedure('public._preview_field_app_invoice_split_impl_20260908(jsonb,jsonb,uuid,uuid,date)');
  r record;
BEGIN
  IF (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = v_writer) IS DISTINCT FROM '85731f4357a9be02aebc0dfb65f9d595' THEN
    RAISE EXCEPTION 'FIELD_INVOICE_MONEY_BATCH_POSTFLIGHT: the installed writer does not match the reviewed body';
  END IF;
  IF (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = v_wrapper) IS DISTINCT FROM '3f4570c8b6fc630d8d389c8c79262c52' THEN
    RAISE EXCEPTION 'FIELD_INVOICE_MONEY_BATCH_POSTFLIGHT: the installed save_field_app_invoice does not match the reviewed body';
  END IF;
  IF (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = v_helper) IS DISTINCT FROM 'cb61ace31751cea44aef4e0b4f169206' THEN
    RAISE EXCEPTION 'FIELD_INVOICE_MONEY_BATCH_POSTFLIGHT: the installed GL/LB helper does not match the reviewed body';
  END IF;
  IF (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = v_preview) IS DISTINCT FROM 'e9a1a768f239f7dc0ef56f8688ae3705' THEN
    RAISE EXCEPTION 'FIELD_INVOICE_MONEY_BATCH_POSTFLIGHT: the installed split preview does not match the reviewed body';
  END IF;
  IF has_function_privilege('anon', v_preview, 'EXECUTE') OR has_function_privilege('authenticated', v_preview, 'EXECUTE') THEN
    RAISE EXCEPTION 'FIELD_INVOICE_MONEY_BATCH_POSTFLIGHT: unexpected EXECUTE grants on the split preview';
  END IF;
  FOR r IN SELECT p.oid, p.proowner, p.prosecdef, p.proconfig FROM pg_proc p WHERE p.oid IN (v_writer, v_wrapper, v_preview) LOOP
    IF r.proowner IS DISTINCT FROM 'postgres'::regrole OR NOT r.prosecdef
       OR NOT (r.proconfig @> ARRAY['search_path=public, pg_temp'] OR r.proconfig @> ARRAY['search_path="public", "pg_temp"']) THEN
      RAISE EXCEPTION 'FIELD_INVOICE_MONEY_BATCH_POSTFLIGHT: % lost its owner, SECURITY DEFINER or search_path', r.oid::regprocedure;
    END IF;
  END LOOP;
  IF has_function_privilege('anon', v_wrapper, 'EXECUTE') OR NOT has_function_privilege('authenticated', v_wrapper, 'EXECUTE')
     OR has_function_privilege('anon', v_writer, 'EXECUTE') OR has_function_privilege('authenticated', v_writer, 'EXECUTE') THEN
    RAISE EXCEPTION 'FIELD_INVOICE_MONEY_BATCH_POSTFLIGHT: unexpected EXECUTE grants on the Save functions';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
              WHERE p.oid = v_helper AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')
     OR has_function_privilege('anon', v_helper, 'EXECUTE') OR has_function_privilege('authenticated', v_helper, 'EXECUTE')
     OR has_function_privilege('service_role', v_helper, 'EXECUTE') THEN
    RAISE EXCEPTION 'FIELD_INVOICE_MONEY_BATCH_POSTFLIGHT: the GL/LB helper has an unexpected EXECUTE grant';
  END IF;
  IF NOT has_function_privilege('postgres', v_helper, 'EXECUTE') THEN
    RAISE EXCEPTION 'FIELD_INVOICE_MONEY_BATCH_POSTFLIGHT: the writer owner cannot execute the GL/LB helper';
  END IF;
  SELECT * INTO r FROM public._field_app_invoice_gl_lb(400, 'g', 'dry');
  IF r.converted_value IS DISTINCT FROM 0.8818 OR r.converted_unit IS DISTINCT FROM 'LB' THEN
    RAISE EXCEPTION 'FIELD_INVOICE_MONEY_BATCH_POSTFLIGHT: 400 g is not 0.8818 LB (got % %)', r.converted_value, r.converted_unit;
  END IF;
  SELECT * INTO r FROM public._field_app_invoice_gl_lb(128, 'oz', 'liquid');
  IF r.converted_value IS DISTINCT FROM 1 OR r.converted_unit IS DISTINCT FROM 'GL' THEN
    RAISE EXCEPTION 'FIELD_INVOICE_MONEY_BATCH_POSTFLIGHT: 128 oz liquid is no longer 1 GL';
  END IF;
END;
$postflight$;
