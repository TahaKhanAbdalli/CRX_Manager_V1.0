-- ============================================================================
-- 20270427160300_quoting_release
-- The quoting work of release v0.5.0 on its own, live ahead of it (Mason 2026-12-16: quoting first, as its own small
-- release with just those database changes).
-- ============================================================================
-- Each function below is the FINAL text already merged on staging, copied unchanged; the md5 pins are the same ones.
--   quote expiry       _create_quote_version_owner_impl (#3850, 20270428100000): a sent quote expires at the end of its
--                      own season (a rollover's later season), never before the end of today's.
--   Schedule job       _create_job_from_quote_section_replay_impl_20261015 (#3866 + #3751; 20270428130000, 20270429070000):
--                      only the booking's saved rep or an admin (Mason 2026-12-14). The rule is WHO may schedule, not which
--                      pass: a Just quoting pass can be scheduled, as on live today.
--                      The job takes the saved quantity even when it was typed by hand and differs from rate x acres; the
--                      screen asks first (Mason 2026-12-16, decision-log.d/2026-12-16-pr4123-typed-quantity-job-confirm.md).
--   job units          _job_chemical_unit_convertible and its two triggers (20270429070000, 20270429100300, 20270429110000):
--                      a job line scheduled from a booking must use a unit the stock converter can read.
--   $/acre             _quote_item_per_acre_from_rate_20270428 and its trigger (#3943/#3972; 20270428170000,
--                      20270428230900, 20270429090000): $/acre comes from the rate, never from quantity / acres.
--   finite numbers     CHECKs on quote_items per-acre columns (20270429100200) and on unit_conversions.factor_oz
--                      (20270429090000).
--   Just quoting       get_purchasing_plan (20270429050000) leaves Just quoting lines out of holds and Purchasing;
--                      _booking_line_remaining (20270429060000) takes shared draws from Firm before Maybe.
-- DATA: one pass over hand-typed quote lines (calc_mode units_direct) refigures their two per-acre columns only, as
--   20270428170000 does. Quantity, unit price, line and quote totals do not change; sent PDFs keep their own figures.
--   Those quotes move their row version, so a page opened before this reloads instead of sending its old figures.
--   It refuses if a quote already sent has any line with acres or a rate: the section's $/acre is now the sum of
--   price x rate, so a new download of that quote could print another $/acre under the same number (Sol HIGH).
--   One quote is let through as it stood, Mason's own Q-2026-0007 (see the check).
-- NOT HERE: receipts, field jobs, brand, prepay. Those stay in v0.5.0.
-- v0.5.0 AFTER THIS: its original files pin the old bodies and refuse. Its batch needs a handover step first (see the
--   migration record).
-- APPLY: as ONE transaction, on live as of 20270427160100.  ROLLBACK: scripts/smoke/quoting-release-reverse.sql.

SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE quoting_release_tx ON COMMIT DROP AS SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
DECLARE
  v_bad text;
BEGIN
  IF to_regclass('pg_temp.quoting_release_tx') IS NULL THEN
    RAISE EXCEPTION 'QUOTING_RELEASE_PREFLIGHT: run as one transaction';
  END IF;
  IF (SELECT transaction_id FROM pg_temp.quoting_release_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'QUOTING_RELEASE_PREFLIGHT: run as one transaction';
  END IF;
  SELECT string_agg(e.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public._create_quote_version_owner_impl(uuid,uuid,text,text)', '595999efb59402a23a4273beb30b42be', true, 'v', '{postgres=X/postgres,service_role=X/postgres}'),
      ('public._create_job_from_quote_section_replay_impl_20261015(uuid,uuid,uuid,text)', 'b567ac08aef7db8c747af5424439d7de', true, 'v', '{postgres=X/postgres}'),
      ('public.get_purchasing_plan(integer)', 'f4312298f4ee1f052317036c63be9629', true, 's', '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public._booking_line_remaining(uuid)', 'ca21a846e2d802d78b69251b700ddc61', false, 's', '{postgres=X/postgres,service_role=X/postgres}')
    ) AS e(sig, body_md5, secdef, vol, acl)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
   WHERE p.oid IS NULL
      OR md5(replace(p.prosrc, chr(13), '')) <> e.body_md5
      OR pg_get_userbyid(p.proowner) <> 'postgres' OR p.prosecdef IS DISTINCT FROM e.secdef OR p.provolatile::text <> e.vol
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
      OR ARRAY(SELECT unnest(p.proacl)::text ORDER BY 1) IS DISTINCT FROM ARRAY(SELECT unnest(e.acl::aclitem[])::text ORDER BY 1)
      OR (SELECT count(*) FROM pg_proc o WHERE o.pronamespace = p.pronamespace AND o.proname = p.proname) <> 1;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'QUOTING_RELEASE_PREFLIGHT: body, owner, mode, search_path, grants or overloads wrong for: %', v_bad;
  END IF;
  IF to_regprocedure('public._quote_item_per_acre_from_rate_20270428()') IS NOT NULL OR to_regprocedure('public._job_chemical_unit_convertible()') IS NOT NULL THEN
    RAISE EXCEPTION 'QUOTING_RELEASE_PREFLIGHT: already applied';
  END IF;
  IF EXISTS (SELECT 1 FROM public.unit_conversions
              WHERE factor_oz < 0 OR factor_oz IN ('NaN'::numeric, 'Infinity'::numeric)) THEN
    RAISE EXCEPTION 'QUOTING_RELEASE_PREFLIGHT: a unit conversion has a negative or non-finite factor';
  END IF;
  IF EXISTS (SELECT 1 FROM public.quote_items q
              WHERE q.oz_per_acre IN ('NaN'::numeric, 'Infinity'::numeric, '-Infinity'::numeric)
                 OR q.price_per_acre IN ('NaN'::numeric, 'Infinity'::numeric, '-Infinity'::numeric)) THEN
    RAISE EXCEPTION 'QUOTING_RELEASE_PREFLIGHT: a quote line has a non-finite per-acre value; blank it first';
  END IF;
END;
$preflight$;

-- A quote expires at the end of its own season.
CREATE OR REPLACE FUNCTION public._create_quote_version_owner_impl(p_quote_id uuid, p_performed_by uuid, p_method text DEFAULT 'presented'::text, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid;
  v_quote quotes%ROWTYPE;
  v_version_number integer;
  v_snapshot jsonb;
  v_version_id uuid;
  v_today date;
BEGIN
  v_actor := auth.uid();
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN RAISE EXCEPTION 'ACTOR_MISMATCH'; END IF;
  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = v_actor AND is_active = true AND role IN ('admin', 'sales_rep')) THEN RAISE EXCEPTION 'INSUFFICIENT_ROLE'; END IF;

  IF p_idempotency_key IS NOT NULL THEN
    PERFORM 1 FROM idempotency_keys WHERE idempotency_key = p_idempotency_key AND operation = 'create_quote_version';
    IF FOUND THEN
      RETURN jsonb_build_object('status', 'duplicate', 'message', 'Already processed');
    END IF;
  END IF;

  SELECT * INTO v_quote FROM quotes WHERE id = p_quote_id AND deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quote not found: %', p_quote_id;
  END IF;

  SELECT COALESCE(MAX(version_number), 0) + 1 INTO v_version_number
  FROM quote_versions WHERE quote_id = p_quote_id;

  -- PRICE LOCK (20261027040000): only a send sets the expiry; editing a sent quote keeps it.
  -- SEASON END (20261029100000, Mason 2026-10-26/27): the date the rep picked, else the end of
  -- the season (Oct 1 - Sept 30) the send falls in (Chicago business day). valid_days no
  -- longer sets it.
  v_today := (now() AT TIME ZONE 'America/Chicago')::date;
  IF v_quote.chosen_expiry_date < v_today THEN
    RAISE EXCEPTION 'QUOTE_EXPIRY_IN_PAST: quote % expires on %, which has passed; pick a later date or season end',
      v_quote.quote_number, v_quote.chosen_expiry_date USING ERRCODE = 'P0001';
  END IF;
  -- OWN SEASON (20270428100000, Mason 2026-12-10): a quote with a later season (a rollover) runs to
  -- the end of that season; no season, or an earlier one, keeps the send's season.
  v_quote.expires_at := COALESCE(v_quote.chosen_expiry_date,
    season_end_date(GREATEST(v_quote.season, compute_season(v_today))));

  SELECT jsonb_build_object(
    'quote', jsonb_build_object(
      'quote_number', v_quote.quote_number,
      'customer_id', v_quote.customer_id,
      'tier', v_quote.tier,
      'status', v_quote.status,
      'total_price', v_quote.total_price,
      'total_cost', v_quote.total_cost,
      'total_profit', v_quote.total_profit,
      'total_margin_pct', v_quote.total_margin_pct,
      'valid_days', v_quote.valid_days,
      'expires_at', v_quote.expires_at,
      'header_notes', v_quote.header_notes,
      'footer_notes', v_quote.footer_notes,
      'is_planned', v_quote.is_planned,
      'commission_split', v_quote.commission_split
    ),
    'sections', (
      SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
          'section_name', qs.section_name,
          'sort_order', qs.sort_order,
          'section_notes', qs.section_notes,
          'section_header_notes', qs.section_header_notes,
          'needed_by_date', qs.needed_by_date,
          'field_id', qs.field_id,
          'items', (
            SELECT COALESCE(jsonb_agg(
              jsonb_build_object(
                -- PRICE LOCK: the sent version is the price authority, matched line by line.
                'quote_item_id', qi.id,
                'price_override', qi.price_override,
                'product_id', qi.product_id,
                'product_name', p.product_name,
                'sku', p.sku,
                'sort_order', qi.sort_order,
                'notes', qi.notes,
                'price_per_unit', qi.price_per_unit,
                'current_cost', qi.current_cost,
                'suggested_rate', qi.suggested_rate,
                'actual_rate', qi.actual_rate,
                'rate_unit', qi.rate_unit,
                'oz_per_acre', qi.oz_per_acre,
                'price_per_acre', qi.price_per_acre,
                'acres', qi.acres,
                'total_units_needed', qi.total_units_needed,
                'unit_size', qi.unit_size,
                'profit', qi.profit,
                'total_price', qi.total_price,
                'net_margin', qi.net_margin,
                'calc_mode', qi.calc_mode,
                'price_unit', qi.price_unit
              ) ORDER BY qi.sort_order
            ), '[]'::jsonb)
            FROM quote_items qi
            JOIN products p ON p.id = qi.product_id
            WHERE qi.section_id = qs.id
          )
        ) ORDER BY qs.sort_order
      ), '[]'::jsonb)
      FROM quote_sections qs
      WHERE qs.quote_id = p_quote_id
    )
  ) INTO v_snapshot;

  INSERT INTO quote_versions (quote_id, version_number, sent_by, sent_at, sent_method, snapshot_data)
  VALUES (p_quote_id, v_version_number, v_actor, now(), p_method, v_snapshot)
  RETURNING id INTO v_version_id;

  UPDATE quotes SET status = 'sent', sent_at = now(), expires_at = v_quote.expires_at, updated_at = now()
  WHERE id = p_quote_id;

  IF p_idempotency_key IS NOT NULL THEN
    INSERT INTO idempotency_keys (idempotency_key, operation, result)
    VALUES (p_idempotency_key, 'create_quote_version', to_jsonb(v_version_id))
    ON CONFLICT (idempotency_key) DO NOTHING;
  END IF;

  RETURN jsonb_build_object(
    'status', 'created',
    'version_id', v_version_id,
    'version_number', v_version_number
  );
END;
$function$;

-- Schedule job: the booking's rep or an admin.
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

-- A job line from a booking carries a unit the stock converter can read.
-- idempotency-body-check: exempt -- trigger function, not a callable RPC; no API role may execute it.
CREATE OR REPLACE FUNCTION public._job_chemical_unit_convertible()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_name text;
  v_unit text;
  v_key text;
  v_kept jsonb := COALESCE(NULLIF(current_setting('crx.job_rate_units_kept', true), '')::jsonb, '{}'::jsonb);
BEGIN
  -- The unit as the stock converter reads it (normalize_rate_unit: invisible characters folded, case ignored), then every
  -- other non-letter, non-digit, non-slash run as one space, so 'p<zero-width space>er' reads as 'per'.
  v_unit := btrim(regexp_replace(lower(public.unit_fold_invisible(COALESCE(CASE TG_OP WHEN 'DELETE' THEN OLD.unit ELSE NEW.unit END, ''))),
                                 '[^a-z0-9/]+', ' ', 'g'));
  IF TG_OP = 'DELETE' THEN
    -- save_job deletes a job's lines and inserts them again. Note a deleted line's rate unit for this transaction, so
    -- the same line put back (same job, product and unit) is not refused as new below; each deletion covers one line.
    -- Only a line that counted stock (a positive quantity) is noted: a zero-quantity line put back with a quantity is new
    -- stock and is checked as new (v0.5.0 apply review 4, H4).
    IF OLD.customer_supplied IS NOT TRUE AND OLD.product_id IS NOT NULL AND COALESCE(OLD.quantity, 0) > 0 AND v_unit ~ '/|(^| )per( |$)' THEN
      v_key := OLD.job_id::text || '|' || OLD.product_id::text || '|' || v_unit;
      PERFORM set_config('crx.job_rate_units_kept',
        jsonb_set(v_kept, ARRAY[v_key], to_jsonb(COALESCE((v_kept ->> v_key)::integer, 0) + 1))::text, true);
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.customer_supplied IS TRUE OR NEW.product_id IS NULL OR COALESCE(NEW.quantity, 0) <= 0 THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.job_id IS NOT DISTINCT FROM OLD.job_id AND NEW.product_id IS NOT DISTINCT FROM OLD.product_id
     AND NEW.quantity IS NOT DISTINCT FROM OLD.quantity AND NEW.unit IS NOT DISTINCT FROM OLD.unit
     AND NEW.customer_supplied IS NOT DISTINCT FROM OLD.customer_supplied THEN
    RETURN NEW;
  END IF;
  -- A unit measured per something ('gal/ac', 'oz per acre') is a rate, not a quantity: normalize_rate_unit below would strip
  -- the '/ac' and count it as stock. Same canon and wording as save_job's CHEM_STOCK_UNIT_IS_A_RATE, which covers priced
  -- lines only (v0.5.0 apply review 3). Refused only when the line newly counts stock with that unit (inserted, unit,
  -- job or product changed, or it was zero-quantity, customer-supplied or productless before), so a counting row still
  -- updates and a counting line save_job deleted earlier in this transaction comes back with its unit (apply review 4, H4).
  v_key := NEW.job_id::text || '|' || NEW.product_id::text || '|' || v_unit;
  IF TG_OP = 'INSERT' AND COALESCE((v_kept ->> v_key)::integer, 0) > 0 THEN
    PERFORM set_config('crx.job_rate_units_kept', jsonb_set(v_kept, ARRAY[v_key], to_jsonb((v_kept ->> v_key)::integer - 1))::text, true);
  ELSIF (TG_OP = 'INSERT' OR NEW.unit IS DISTINCT FROM OLD.unit OR NEW.job_id IS DISTINCT FROM OLD.job_id
         OR NEW.product_id IS DISTINCT FROM OLD.product_id OR OLD.customer_supplied IS TRUE OR OLD.product_id IS NULL
         OR COALESCE(OLD.quantity, 0) <= 0) AND v_unit ~ '/|(^| )per( |$)' THEN
    SELECT p.product_name INTO v_name
      FROM jobs j JOIN products p ON p.id = NEW.product_id
     WHERE j.id = NEW.job_id AND j.quote_id IS NOT NULL;
    IF FOUND THEN
      RAISE EXCEPTION
        'CHEM_STOCK_UNIT_IS_A_RATE: % carries a stock Unit of "%", which is measured per something. The Unit says what the quantity counts and what the price is quoted per, so it has to name a plain unit -- put the per-acre part in the rate unit instead.',
        COALESCE(v_name, 'This product'), NEW.unit;
    END IF;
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
CREATE TRIGGER job_chemicals_unit_convertible_kept AFTER DELETE ON public.job_chemicals
  FOR EACH ROW EXECUTE FUNCTION public._job_chemical_unit_convertible();

-- Just quoting stays out of stock holds and Purchasing.
CREATE OR REPLACE FUNCTION public.get_purchasing_plan(p_months_ahead integer DEFAULT 6)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path = public, pg_temp
AS $function$
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM profiles
     WHERE id = auth.uid() AND is_active = true AND role IN ('admin', 'sales_rep')
  ) THEN
    RAISE EXCEPTION 'Access denied: admin or sales_rep role required' USING ERRCODE = '42501';
  END IF;
  -- #2388 Sol HIGH 2: Settings > Page Access is enforced here too; a rep with the Inventory page turned off is refused.
  PERFORM public._require_page_access('inventory');

  RETURN (
  WITH
  prm AS (
    SELECT t.today, t.months,
           -- Impossible stored values are skipped and flagged (Mason, 2026-11-22): a date outside 2000-2099, or a
           -- quantity that is not a finite number. The row (or only its date) leaves the math and is listed in check_data.
           '2000-01-01'::date AS d_lo, '2099-12-31'::date AS d_hi,
           (date_trunc('month', t.today) + make_interval(months => t.months) - interval '1 day')::date AS horizon_end,
           COALESCE((SELECT CASE WHEN btrim(a.setting_value) ~ '^[0-9]{1,3}$' AND btrim(a.setting_value)::int <= 120
                                 THEN btrim(a.setting_value)::int END
                       FROM app_settings a WHERE a.setting_key = 'purchasing_lead_days'
                      ORDER BY a.updated_at DESC NULLS LAST LIMIT 1), 14) AS lead_days
      FROM (SELECT (now() AT TIME ZONE 'America/Chicago')::date AS today,
                   LEAST(GREATEST(COALESCE(p_months_ahead, 6), 1), 12) AS months) t
  ),
  -- Timing windows: a missing, invalid or impossible month-day falls back to that timing's default.
  win_json AS (
    SELECT CASE WHEN pg_input_is_valid(a.setting_value, 'jsonb') THEN a.setting_value::jsonb END AS j
      FROM app_settings a WHERE a.setting_key = 'booking_timing_windows'
     ORDER BY a.updated_at DESC NULLS LAST LIMIT 1
  ),
  -- A window is taken from settings only when both its start and end are valid (as the Quote Builder's
  -- parseTimingWindows does); otherwise both fall back to that timing's default.
  win AS (
    SELECT d.timing, d.dflt_start, d.dflt_end,
           bool_and(CASE WHEN x.v ~ '^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
                         THEN substr(x.v, 4, 2)::int
                              <= extract(day from make_date(2001, substr(x.v, 1, 2)::int, 1) + interval '1 month - 1 day')::int
                         ELSE false END) AS ok,
           max(x.v) FILTER (WHERE x.k = 'start') AS start_md,
           max(x.v) FILTER (WHERE x.k = 'end') AS end_md
      FROM (VALUES ('pre_plant', '03-01', '05-15'), ('in_season', '05-16', '07-15'), ('late_summer', '07-16', '09-15'))
             d(timing, dflt_start, dflt_end)
      CROSS JOIN (VALUES ('start'), ('end')) k(k)
      LEFT JOIN win_json w ON true
      CROSS JOIN LATERAL (
        SELECT k.k, CASE WHEN jsonb_typeof(w.j) = 'object' AND jsonb_typeof(w.j -> d.timing) = 'object'
                              AND jsonb_typeof(w.j -> d.timing -> k.k) = 'string'
                         THEN w.j -> d.timing ->> k.k END AS v
      ) x
     GROUP BY d.timing, d.dflt_start, d.dflt_end
  ),
  win_end AS (
    SELECT timing,
           CASE WHEN COALESCE(ok, false) THEN start_md ELSE dflt_start END AS start_md,
           CASE WHEN COALESCE(ok, false) THEN end_md ELSE dflt_end END AS end_md
      FROM win
  ),
  -- Bookings that still promise product: their lines are the reservation.
  eq AS (
    SELECT q.id, q.quote_number, q.customer_id
      FROM quotes q
     WHERE q.deleted_at IS NULL
       AND (q.status IN ('sent', 'revised')
            -- A draft Planned booking counts exactly like a sent one (Mason, 2026-11-21, decision 2).
            OR (q.status = 'draft' AND q.is_planned IS TRUE)
            -- #1990 Sol: a soft-deleted order no longer stands for the booking (as 20270128140000 counts it), unless
            -- product was drawn from the booking (a voided whole conversion keeps its draw: the booking stays converted).
            OR (q.status = 'accepted' AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.quote_id = q.id
                  AND (o.deleted_at IS NULL OR EXISTS (SELECT 1 FROM quote_product_draws d WHERE d.quote_id = q.id AND d.quantity_drawn > 0
                                     AND d.quantity_drawn < 'Infinity'::numeric)))))
  ),
  bla AS (
    SELECT qi.id AS item_id, eq.id AS quote_id, qi.product_id, s.id AS section_id,
           -- An impossible date ('infinity', or outside 2000-2099) counts as no date (listed in check_data).
           CASE WHEN s.needed_by_date BETWEEN (SELECT d_lo FROM prm) AND (SELECT d_hi FROM prm) THEN s.needed_by_date END AS needed_by_date,
           s.timing, s.confidence, COALESCE(s.sort_order, 0) AS s_sort, COALESCE(qi.sort_order, 0) AS i_sort,
           GREATEST(COALESCE(qi.total_units_needed, 0), 0) AS qty,
           -- A line saved in a unit that no longer matches the stock unit is set aside (Mason, 2026-11-18):
           -- listed under Check units only; it absorbs no draw and covers no hold.
           NOT _unit_matches_stock_unit(qi.unit_size, COALESCE(NULLIF(btrim(p.inventory_unit), ''), p.unit_size)) AS unit_problem
      FROM eq
      JOIN quote_items qi ON qi.quote_id = eq.id
      JOIN products p ON p.id = qi.product_id
      LEFT JOIN quote_sections s ON s.id = qi.section_id
     WHERE qi.product_id IS NOT NULL AND abs(COALESCE(qi.total_units_needed, 0)) < 'Infinity'::numeric
  ),
  bl AS (
    SELECT * FROM bla WHERE NOT bla.unit_problem
  ),
  -- Active job lines, with the reservation engine's own quantity (20261107070000).
  jcl AS (
    SELECT jc.id AS line_id, jc.job_id, jc.product_id,
           -- An impossible job date counts as today, so the line is never bought late (listed in check_data).
           CASE WHEN j.job_date BETWEEN (SELECT d_lo FROM prm) AND (SELECT d_hi FROM prm) THEN j.job_date ELSE (SELECT today FROM prm) END AS job_date,
           j.quote_id, j.quote_section_id, j.customer_id,
           COALESCE(field_app_priced_quantity(jc.quantity, normalize_rate_unit(jc.unit), p.inventory_unit, p.product_form), jc.quantity) AS qty,
           (field_app_priced_quantity(jc.quantity, normalize_rate_unit(jc.unit), p.inventory_unit, p.product_form) IS NULL
            AND NOT _unit_matches_stock_unit(jc.unit, COALESCE(NULLIF(btrim(p.inventory_unit), ''), p.unit_size))) AS unit_problem
      FROM jobs j
      JOIN job_chemicals jc ON jc.job_id = j.id
      JOIN products p ON p.id = jc.product_id
     WHERE j.deleted_at IS NULL AND j.status IN ('scheduled', 'in_progress')
       AND jc.customer_supplied IS NOT TRUE AND COALESCE(jc.quantity, 0) > 0 AND abs(jc.quantity) < 'Infinity'::numeric
  ),
  -- The shed holds max(actual, rounded draw) once per job/product. Attribute
  -- only a rounding difference to the first line. Never inflate demand to a stale draw.
  job_need AS (
    SELECT x.*, x.qty + CASE WHEN x.line_no = 1 AND NOT x.has_problem AND d.quantity_drawn > x.total_qty
                                  AND d.quantity_drawn <= ceil(x.total_qty * 100) / 100
                             THEN d.quantity_drawn - x.total_qty ELSE 0 END AS need
      FROM (SELECT jcl.*, SUM(qty) OVER w AS total_qty, bool_or(unit_problem) OVER w AS has_problem,
                   ROW_NUMBER() OVER (w ORDER BY line_id) AS line_no
              FROM jcl
              WINDOW w AS (PARTITION BY job_id, product_id)) x
      LEFT JOIN job_product_draws d ON d.job_id = x.job_id AND d.product_id = x.product_id AND d.quote_id = x.quote_id
  ),
  -- Draws. A job draw belongs to the job's section when that section is on the same booking;
  -- an order draw (quote_product_draws) never records a section. An active job whose line for
  -- the product cannot be converted (Check units, not counted) draws nothing here, so the
  -- booking's demand stays counted instead of vanishing into an uncounted job.
  -- An active job with a line of the product holding an impossible quantity (skipped, flagged): its draw counts
  -- only up to its valid lines of the product, so the booking never loses demand the job no longer carries.
  jd AS (
    SELECT x.quote_id, x.product_id, x.section_id,
           CASE WHEN x.cap IS NULL THEN x.q
                ELSE LEAST(x.q, GREATEST(0, x.cap - (SUM(x.q) OVER (PARTITION BY x.job_id, x.product_id
                                                                   ORDER BY x.id ROWS UNBOUNDED PRECEDING) - x.q))) END AS qty
      FROM (SELECT jpd.id, jpd.job_id, jpd.quote_id, jpd.product_id, s.id AS section_id,
                   COALESCE(jpd.quantity_drawn, 0) AS q,
                   CASE WHEN j.deleted_at IS NULL AND j.status IN ('scheduled', 'in_progress')
                         AND EXISTS (SELECT 1 FROM job_chemicals jc WHERE jc.job_id = jpd.job_id AND jc.product_id = jpd.product_id
                                        AND jc.customer_supplied IS NOT TRUE
                                        AND NOT abs(COALESCE(jc.quantity, 0)) < 'Infinity'::numeric)
                        THEN COALESCE((SELECT SUM(jcl.qty) FROM jcl
                                        WHERE jcl.job_id = jpd.job_id AND jcl.product_id = jpd.product_id), 0) END AS cap
              FROM job_product_draws jpd
              JOIN eq ON eq.id = jpd.quote_id
              JOIN jobs j ON j.id = jpd.job_id
              LEFT JOIN quote_sections s ON s.id = j.quote_section_id AND s.quote_id = jpd.quote_id AND s.confidence IN ('firm', 'maybe')
             WHERE NOT EXISTS (SELECT 1 FROM jcl WHERE jcl.job_id = jpd.job_id AND jcl.product_id = jpd.product_id AND jcl.unit_problem)
               AND abs(COALESCE(jpd.quantity_drawn, 0)) < 'Infinity'::numeric) x
  ),
  alld AS (
    SELECT qpd.quote_id, qpd.product_id, NULL::uuid AS section_id, COALESCE(qpd.quantity_drawn, 0) AS qty
      FROM quote_product_draws qpd JOIN eq ON eq.id = qpd.quote_id
     WHERE abs(COALESCE(qpd.quantity_drawn, 0)) < 'Infinity'::numeric
    UNION ALL
    SELECT quote_id, product_id, section_id, qty FROM jd
  ),
  dt AS (
    SELECT quote_id, product_id, SUM(qty) AS total,
           COALESCE(SUM(qty) FILTER (WHERE section_id IS NULL), 0) AS unknown
      FROM alld GROUP BY quote_id, product_id
  ),
  kd AS (
    SELECT quote_id, product_id, section_id, SUM(qty) AS drawn
      FROM jd WHERE section_id IS NOT NULL GROUP BY quote_id, product_id, section_id
  ),
  -- Step 1: a job draw comes off its own Firm or Maybe section first.
  s1 AS (
    SELECT bl.*,
           bl.qty - LEAST(bl.qty, GREATEST(0, COALESCE(kd.drawn, 0)
             - (SUM(bl.qty) OVER (PARTITION BY bl.quote_id, bl.product_id, bl.section_id
                                  ORDER BY bl.i_sort, bl.item_id ROWS UNBOUNDED PRECEDING) - bl.qty))) AS rem1
      FROM bl
      LEFT JOIN kd ON kd.quote_id = bl.quote_id AND kd.product_id = bl.product_id AND kd.section_id = bl.section_id
  ),
  ap1 AS (
    SELECT quote_id, product_id, SUM(qty - rem1) AS applied, SUM(qty) AS booked FROM s1 GROUP BY quote_id, product_id
  ),
  -- Step 2: every other draw (order draws, and job draws beyond their section) comes off the
  -- LATEST-needed lines first. Totals stay exact and needs can only move earlier, so the plan
  -- never buys short or late while the real section of an order draw is unknown (Phase B records it).
  -- Undated lines come off last, so a Firm line with no date stays on the needs-a-date list.
  -- A price-only section cannot absorb a draw against another pass.
  -- Shared draws still come off Maybe before Firm in this conservative buying estimate.
  s2a AS (
    SELECT s1.*, GREATEST(COALESCE(dt.total, 0) - COALESCE(ap1.applied, 0), 0) AS pool
      FROM s1
      LEFT JOIN dt ON dt.quote_id = s1.quote_id AND dt.product_id = s1.product_id
      LEFT JOIN ap1 ON ap1.quote_id = s1.quote_id AND ap1.product_id = s1.product_id
     WHERE s1.confidence IN ('firm', 'maybe')
  ),
  s2 AS (
    SELECT s2a.*,
           s2a.rem1 - LEAST(s2a.rem1, GREATEST(0, s2a.pool
             - (SUM(s2a.rem1) OVER (PARTITION BY s2a.quote_id, s2a.product_id
                                    ORDER BY CASE s2a.confidence WHEN 'maybe' THEN 0 ELSE 1 END,
                                             s2a.needed_by_date DESC NULLS LAST, s2a.s_sort DESC, s2a.i_sort DESC, s2a.item_id DESC
                                    ROWS UNBOUNDED PRECEDING) - s2a.rem1))) AS rem
      FROM s2a
  ),
  -- Over-drawn: drawn beyond every line of the product, set-aside lines included (a draw against a line
  -- set aside for its unit is not over-drawn: that line is listed under Check units until it is fixed).
  bkall AS (SELECT quote_id, product_id, SUM(qty) AS booked FROM bla GROUP BY quote_id, product_id),
  overdrawn AS (
    SELECT dt.quote_id, dt.product_id, dt.total - COALESCE(bk.booked, 0) AS qty
      FROM dt LEFT JOIN bkall bk ON bk.quote_id = dt.quote_id AND bk.product_id = dt.product_id
     WHERE dt.total > COALESCE(bk.booked, 0)
  ),
  onhand AS (
    SELECT i.product_id, SUM(COALESCE(i.quantity_available, 0)) AS qty
      FROM inventory i WHERE i.location = 'Main Warehouse'
       AND abs(COALESCE(i.quantity_available, 0)) < 'Infinity'::numeric  -- not real stock: NaN or +/- infinity
     GROUP BY i.product_id
  ),
  -- Live holds. An expired hold reserves nothing (as in the inventory position, 20261204100000).
  -- 'manual': committed, today. 'ignored': a crop-program hold whose booking is counted and has a line of the
  -- product (any line: zero, set aside or drawn), or a job hold whose active job has a line of the product;
  -- the booking or job line is the reservation, so its hold rows are never read. 'shelf': every other hold
  -- (booking or job gone, closed, converted, or without a line of the product): shelf stock only.
  hraw AS (
    SELECT ih.id AS hold_id, ih.product_id, ih.quantity, ih.customer_id, ih.hold_type,
           CASE WHEN ih.hold_type = 'manual' THEN 'manual'
                WHEN ih.hold_type = 'crop_program'
                 AND EXISTS (SELECT 1 FROM eq WHERE eq.id = ih.source_id)
                  THEN 'ignored'  -- a counted booking's own holds, with no exception: its lines are the reservation
                WHEN ih.hold_type = 'job'
                 AND EXISTS (SELECT 1 FROM jobs j
                              WHERE j.id = ih.source_id AND j.deleted_at IS NULL AND j.status IN ('scheduled', 'in_progress'))
                  THEN 'ignored'  -- an active job's own holds: its lines are the reservation
                ELSE 'shelf'
           END AS hold_use
      FROM inventory_holds ih
     WHERE ih.is_active = true AND ih.quantity > 0 AND ih.quantity < 'Infinity'::numeric  -- (also excludes NaN)
       -- An impossible expiry (outside 2000-2099) counts as no expiry, so the hold is never dropped (flagged).
       AND (ih.expires_at IS NULL OR ih.expires_at >= (SELECT today FROM prm)
            OR NOT ih.expires_at BETWEEN (SELECT d_lo FROM prm) AND (SELECT d_hi FROM prm))
       AND ih.hold_type IN ('manual', 'crop_program', 'job')
  ),
  po AS (
    SELECT poi.product_id, poi.id AS line_id, p.id AS po_id, p.po_number, p.status, p.expected_delivery_date AS raw_date,
           poi.quantity_ordered - COALESCE(poi.quantity_received, 0) AS qty,
           CASE WHEN p.status = 'draft' THEN 'draft'
                WHEN p.expected_delivery_date IS NULL THEN 'undated'
                WHEN p.expected_delivery_date < prm.today THEN 'late'
                ELSE 'counted' END AS flag,
           GREATEST(p.expected_delivery_date, prm.today) AS eff_date
      FROM purchase_order_items poi
      JOIN purchase_orders p ON p.id = poi.purchase_order_id
      CROSS JOIN prm
     WHERE p.status IN ('draft', 'submitted', 'partially_received') AND poi.product_id IS NOT NULL
       AND poi.quantity_ordered - COALESCE(poi.quantity_received, 0) > 0
       AND poi.quantity_ordered - COALESCE(poi.quantity_received, 0) < 'Infinity'::numeric  -- (also excludes NaN)
       -- An impossible date (+/- infinity, or outside 2000-2099): the PO is not counted (listed in check_data).
       AND (p.expected_delivery_date IS NULL OR p.expected_delivery_date BETWEEN prm.d_lo AND prm.d_hi)
  ),
  -- Records holding an impossible value (see prm), skipped above and listed in check_data.
  bad AS (
    SELECT qi.product_id, 'booking_line'::text AS kind, qi.id
      FROM eq JOIN quote_items qi ON qi.quote_id = eq.id LEFT JOIN quote_sections s ON s.id = qi.section_id CROSS JOIN prm
     WHERE qi.product_id IS NOT NULL AND s.confidence IN ('firm', 'maybe')
       AND (NOT abs(COALESCE(qi.total_units_needed, 0)) < 'Infinity'::numeric OR NOT s.needed_by_date BETWEEN prm.d_lo AND prm.d_hi)
    UNION ALL
    SELECT jc.product_id, 'job_line', jc.id
      FROM jobs j JOIN job_chemicals jc ON jc.job_id = j.id CROSS JOIN prm
     WHERE j.deleted_at IS NULL AND j.status IN ('scheduled', 'in_progress') AND jc.customer_supplied IS NOT TRUE
       AND jc.product_id IS NOT NULL
       AND (NOT abs(COALESCE(jc.quantity, 0)) < 'Infinity'::numeric OR NOT j.job_date BETWEEN prm.d_lo AND prm.d_hi)
    UNION ALL
    SELECT qpd.product_id, 'draw', qpd.id FROM quote_product_draws qpd JOIN eq ON eq.id = qpd.quote_id
     WHERE NOT abs(COALESCE(qpd.quantity_drawn, 0)) < 'Infinity'::numeric
    UNION ALL
    SELECT jpd.product_id, 'draw', jpd.id FROM job_product_draws jpd JOIN eq ON eq.id = jpd.quote_id
     WHERE NOT abs(COALESCE(jpd.quantity_drawn, 0)) < 'Infinity'::numeric
    UNION ALL
    SELECT i.product_id, 'stock', i.id FROM inventory i
     WHERE i.location = 'Main Warehouse' AND NOT abs(COALESCE(i.quantity_available, 0)) < 'Infinity'::numeric
    UNION ALL
    SELECT ih.product_id, 'hold', ih.id FROM inventory_holds ih
     WHERE ih.is_active = true AND ih.hold_type IN ('manual', 'crop_program', 'job')
       AND (NOT ih.expires_at BETWEEN (SELECT d_lo FROM prm) AND (SELECT d_hi FROM prm)
            OR NOT abs(COALESCE(ih.quantity, 0)) < 'Infinity'::numeric)
    UNION ALL
    SELECT poi.product_id, 'po_line', poi.id
      FROM purchase_order_items poi JOIN purchase_orders p ON p.id = poi.purchase_order_id CROSS JOIN prm
     WHERE p.status IN ('draft', 'submitted', 'partially_received') AND poi.product_id IS NOT NULL
       AND (NOT abs(poi.quantity_ordered - COALESCE(poi.quantity_received, 0)) < 'Infinity'::numeric
            OR NOT p.expected_delivery_date BETWEEN prm.d_lo AND prm.d_hi)
    UNION ALL
    SELECT oi.product_id, 'order_line', oi.id FROM order_items oi JOIN orders o ON o.id = oi.order_id
     WHERE o.deleted_at IS NULL AND o.status IN ('confirmed', 'partially_fulfilled') AND oi.product_id IS NOT NULL
       AND NOT abs(COALESCE(oi.quantity_remaining, 0)) < 'Infinity'::numeric
    UNION ALL
    SELECT oi.product_id, 'delivery', d.id
      FROM delivery_items di JOIN deliveries d ON d.id = di.delivery_id
      JOIN order_items oi ON oi.id = di.order_item_id JOIN orders o ON o.id = oi.order_id CROSS JOIN prm
     WHERE o.deleted_at IS NULL AND o.status IN ('confirmed', 'partially_fulfilled') AND oi.product_id IS NOT NULL
       AND d.deleted_at IS NULL AND d.status IN ('scheduled', 'in_progress')
       AND (NOT d.scheduled_date BETWEEN prm.d_lo AND prm.d_hi OR NOT abs(COALESCE(di.quantity, 0)) < 'Infinity'::numeric)
  ),
  -- Every demand row, in stock units. A counted booking line (after draws) is its own reservation.
  dem AS (
    SELECT s2.product_id, 'booking'::text AS kind,
           CASE s2.confidence WHEN 'firm' THEN 'committed' ELSE 'shown' END AS cls,
           s2.needed_by_date AS raw_date, s2.rem AS qty, s2.quote_id, NULL::uuid AS order_id, NULL::uuid AS job_id,
           s2.section_id, s2.confidence, (s2.rem < s2.rem1) AS estimated, false AS unit_problem,
           (SELECT eq.customer_id FROM eq WHERE eq.id = s2.quote_id) AS customer_id,
           (s2.needed_by_date IS NOT NULL AND (SELECT today FROM prm) - 14 >= s2.needed_by_date) AS followup,
           s2.item_id AS src_id  -- the source row's id: the last tie-breaker wherever rows are listed
      FROM s2 WHERE s2.rem > 0
    UNION ALL
    -- Set-aside lines (unit does not match stock): Check units, in full; they reserve nothing.
    SELECT bla.product_id, 'booking',
           CASE bla.confidence WHEN 'firm' THEN 'committed' ELSE 'shown' END,
           bla.needed_by_date, bla.qty, bla.quote_id, NULL::uuid, NULL::uuid,
           bla.section_id, bla.confidence, false, true,
           (SELECT eq.customer_id FROM eq WHERE eq.id = bla.quote_id),
           (bla.needed_by_date IS NOT NULL AND (SELECT today FROM prm) - 14 >= bla.needed_by_date), bla.item_id
      FROM bla WHERE bla.confidence IN ('firm', 'maybe') AND bla.unit_problem AND bla.qty > 0
    UNION ALL
    -- Open orders: dated by the earliest scheduled, undelivered delivery of the line only when the
    -- scheduled deliveries cover all of what remains; otherwise today, so the plan never buys late.
    SELECT oi.product_id, 'order', 'committed',
           COALESCE((SELECT MIN(d.scheduled_date)
                       FROM delivery_items di JOIN deliveries d ON d.id = di.delivery_id
                      WHERE di.order_item_id = oi.id AND d.deleted_at IS NULL
                        AND d.status IN ('scheduled', 'in_progress')
                        -- a delivery with an impossible date or quantity is left out (flagged); the rest still date the order
                        AND d.scheduled_date BETWEEN (SELECT d_lo FROM prm) AND (SELECT d_hi FROM prm)
                        AND abs(COALESCE(di.quantity, 0)) < 'Infinity'::numeric
                     HAVING SUM(COALESCE(di.quantity, 0)) >= oi.quantity_remaining),
                    (SELECT today FROM prm)),
           oi.quantity_remaining, o.quote_id, o.id, NULL::uuid, NULL::uuid, NULL::text, false, false, o.customer_id, false, oi.id
      FROM order_items oi JOIN orders o ON o.id = oi.order_id
     WHERE o.deleted_at IS NULL AND o.status IN ('confirmed', 'partially_fulfilled')
       AND oi.product_id IS NOT NULL AND oi.quantity_remaining > 0 AND oi.quantity_remaining < 'Infinity'::numeric
    UNION ALL
    -- Active jobs (a line that cannot be converted goes to Check units and reserves nothing).
    SELECT x.product_id, 'job', 'committed', x.job_date, x.need, x.quote_id, NULL::uuid, x.job_id,
           x.quote_section_id, NULL::text, false, x.unit_problem, x.customer_id, false, x.line_id
      FROM job_need x WHERE x.need > 0 AND x.need < 'Infinity'::numeric
    UNION ALL
    -- Manual holds: committed today. Shelf-only holds: shelf stock only (class shelf_hold), never bought for.
    SELECT h.product_id, 'hold', CASE h.hold_use WHEN 'manual' THEN 'committed' ELSE 'shelf_hold' END,
           (SELECT today FROM prm), h.quantity, NULL::uuid, NULL::uuid, NULL::uuid,
           NULL::uuid, NULL::text, false, false, h.customer_id, false, h.hold_id
      FROM hraw h WHERE h.hold_use IN ('manual', 'shelf')
    UNION ALL
    -- Negative on hand: a committed stock deficit today (the shelf counts as 0).
    SELECT oh.product_id, 'deficit', 'committed', (SELECT today FROM prm), -oh.qty, NULL::uuid, NULL::uuid, NULL::uuid,
           NULL::uuid, NULL::text, false, false, NULL::uuid, false, NULL::uuid
      FROM onhand oh WHERE oh.qty < 0
  ),
  demb AS (
    SELECT dem.*,
           CASE WHEN dem.unit_problem THEN 'check_units'
                WHEN dem.raw_date IS NULL THEN 'needs_date'
                WHEN dem.raw_date > prm.horizon_end THEN 'later'
                ELSE 'dated' END AS bucket,
           GREATEST(dem.raw_date, prm.today) AS need_date,
           (dem.raw_date < prm.today) AS overdue,
           CASE WHEN dem.cls = 'shelf_hold' THEN 1 WHEN dem.kind = 'deficit' THEN 2 WHEN dem.cls = 'committed' THEN 3
                ELSE 5 END AS rnk
      FROM dem CROSS JOIN prm
  ),
  prod AS (
    SELECT p.id AS product_id, p.product_name, p.sku, p.container_size, p.unit_size,
           COALESCE(NULLIF(btrim(p.inventory_unit), ''), p.unit_size) AS stock_unit,
           COALESCE(oh.qty, 0) AS on_hand
      FROM products p LEFT JOIN onhand oh ON oh.product_id = p.id
     WHERE EXISTS (SELECT 1 FROM demb WHERE demb.product_id = p.id)
        OR EXISTS (SELECT 1 FROM po WHERE po.product_id = p.id)
        OR EXISTS (SELECT 1 FROM overdrawn WHERE overdrawn.product_id = p.id)
        OR EXISTS (SELECT 1 FROM bad WHERE bad.product_id = p.id)
        OR COALESCE(oh.qty, 0) < 0
  ),
  -- Supply in order: shelf (today), then PO lines by date, PO number, line; undated POs last.
  sup AS (
    SELECT x.product_id,
           jsonb_agg(jsonb_build_object('d', x.d, 'q', x.qty, 'shelf', x.shelf, 'po_id', x.po_id, 'po_number', x.po_number,
                                        'expected_date', x.raw_date, 'po_overdue', x.po_overdue, 'po_undated', x.po_undated)
                     ORDER BY x.d NULLS LAST, x.shelf DESC, x.po_number, x.po_id, x.line_id) AS s
      FROM (
        SELECT oh.product_id, (SELECT today FROM prm) AS d, oh.qty, true AS shelf, NULL::uuid AS po_id, NULL::text AS po_number,
               NULL::uuid AS line_id, NULL::date AS raw_date, false AS po_overdue, false AS po_undated
          FROM onhand oh WHERE oh.qty > 0
        UNION ALL
        SELECT po.product_id, CASE WHEN po.raw_date IS NOT NULL THEN po.eff_date END, po.qty, false, po.po_id, po.po_number,
               po.line_id, po.raw_date, po.flag = 'late', po.flag = 'undated'
          FROM po WHERE po.flag <> 'draft'
      ) x
     GROUP BY x.product_id
  ),
  -- Demand in rank order, then need date (one entry per rank and date). Undated and Check-units rows reserve
  -- nothing. Rows past the horizon still take their supply: the horizon only filters what is shown.
  dbk AS (
    SELECT g.product_id, jsonb_agg(jsonb_build_object('r', g.rnk, 'd', g.need_date, 'q', g.qty) ORDER BY g.rnk, g.need_date) AS b
      FROM (SELECT product_id, rnk, need_date, SUM(qty) AS qty FROM demb
             WHERE bucket IN ('dated', 'later') AND qty > 0 GROUP BY product_id, rnk, need_date) g
     GROUP BY g.product_id
  ),
  alloc AS (
    SELECT prod.product_id, COALESCE(sup.s, '[]'::jsonb) AS s,
           _purchasing_allocate(COALESCE(sup.s, '[]'::jsonb), COALESCE(dbk.b, '[]'::jsonb)) AS a
      FROM prod LEFT JOIN sup ON sup.product_id = prod.product_id LEFT JOIN dbk ON dbk.product_id = prod.product_id
  ),
  -- Allocation results inside the horizon.
  ab AS (
    SELECT al.product_id, (e->>'r')::int AS rnk, (e->>'d')::date AS d, (e->>'q')::numeric AS q,
           (e->>'on_time')::numeric AS on_time, (e->>'late')::numeric AS late, (e->>'nc')::numeric AS nc, e->'aw' AS aw, al.s
      FROM alloc al CROSS JOIN LATERAL jsonb_array_elements(al.a) e CROSS JOIN prm
     WHERE (e->>'d')::date <= prm.horizon_end
  ),
  awd AS (
    SELECT ab.product_id, ab.rnk, (w->>'q')::numeric AS q, (w->>'late')::boolean AS late, ab.s->((w->>'k')::int - 1) AS src
      FROM ab CROSS JOIN LATERAL jsonb_array_elements(ab.aw) w
  ),
  grp AS (
    SELECT ab.product_id, ab.rnk,
           (ARRAY['shelf_hold', 'deficit', 'committed', 'could_add', 'shown'])[ab.rnk] AS name,
           SUM(ab.q) AS booked, SUM(ab.on_time) AS on_time, SUM(ab.late) AS late, SUM(ab.nc) AS not_covered
      FROM ab GROUP BY ab.product_id, ab.rnk
  ),
  -- Buying: the deficit's and committed group's not-covered parts, at their need dates (late cover never buys).
  sugg AS (
    SELECT product_id, d, SUM(nc) AS qty FROM ab WHERE rnk IN (2, 3) AND nc > 0 GROUP BY product_id, d
  ),
  totals AS (
    SELECT product_id,
           COALESCE(SUM(nc) FILTER (WHERE rnk IN (2, 3)), 0) AS suggested,
           COALESCE(SUM(nc) FILTER (WHERE rnk = 1), 0) AS hold_unbacked,
           COALESCE(bool_or(late > 0) FILTER (WHERE rnk > 1), false) AS has_late_cover
      FROM ab GROUP BY product_id
  ),
  reasons AS (
    SELECT prod.product_id, array_remove(ARRAY[
             -- A Firm line with no date (as the Firm-needs-a-date list).
             CASE WHEN EXISTS (SELECT 1 FROM s2 WHERE s2.product_id = prod.product_id AND s2.rem > 0 AND s2.confidence = 'firm' AND s2.needed_by_date IS NULL) THEN 'needs_date' END,
             CASE WHEN EXISTS (SELECT 1 FROM demb WHERE demb.product_id = prod.product_id AND demb.cls = 'committed' AND demb.bucket = 'check_units') THEN 'check_units' END,
             CASE WHEN EXISTS (SELECT 1 FROM demb WHERE demb.product_id = prod.product_id AND demb.cls = 'committed' AND demb.bucket = 'later') THEN 'later' END,
             CASE WHEN EXISTS (SELECT 1 FROM overdrawn WHERE overdrawn.product_id = prod.product_id) THEN 'over_drawn' END,
             CASE WHEN EXISTS (SELECT 1 FROM po WHERE po.product_id = prod.product_id AND po.flag = 'late') THEN 'late_po' END,
             CASE WHEN EXISTS (SELECT 1 FROM po WHERE po.product_id = prod.product_id AND po.flag = 'undated') THEN 'undated_po' END,
             CASE WHEN EXISTS (SELECT 1 FROM bad WHERE bad.product_id = prod.product_id) THEN 'check_data' END
           ], NULL) AS list
      FROM prod
  ),
  months AS (
    SELECT prod.product_id, gs.m::date AS m FROM prod
     CROSS JOIN prm
     CROSS JOIN LATERAL generate_series(date_trunc('month', prm.today), date_trunc('month', prm.horizon_end), interval '1 month') gs(m)
  ),
  -- Review list: a section with a needed-by date (A-R2) and something still to deliver, from 14 days
  -- before the end of its timing window (in the needed-by date's year; the next year when the window crosses
  -- New Year and the date is on or after its start), or of its needed-by date when untimed.
  rev AS (
    SELECT s2.quote_id, s2.section_id, s2.timing, s2.confidence, s2.needed_by_date,
           CASE WHEN we.end_md IS NOT NULL
                THEN make_date(extract(year FROM s2.needed_by_date)::int
                                 -- (date parts, not to_char, so any finite date works; no year 0 or past the date range)
                                 + CASE WHEN we.end_md COLLATE "C" < we.start_md COLLATE "C"
                                         AND extract(month FROM s2.needed_by_date) * 100 + extract(day FROM s2.needed_by_date)
                                             >= substr(we.start_md, 1, 2)::int * 100 + substr(we.start_md, 4, 2)::int
                                         AND extract(year FROM s2.needed_by_date) BETWEEN 1 AND 5874896
                                        THEN 1 ELSE 0 END,
                               substr(we.end_md, 1, 2)::int, substr(we.end_md, 4, 2)::int)
                ELSE s2.needed_by_date END AS window_end,
           jsonb_agg(jsonb_build_object('product_id', s2.product_id, 'product_name', p.product_name, 'quantity', s2.rem)
                     ORDER BY p.product_name, s2.product_id, s2.item_id) AS products
      FROM s2
      JOIN products p ON p.id = s2.product_id
      LEFT JOIN win_end we ON we.timing = s2.timing
     WHERE s2.rem > 0 AND s2.needed_by_date IS NOT NULL AND s2.section_id IS NOT NULL
     GROUP BY s2.quote_id, s2.section_id, s2.timing, s2.confidence, s2.needed_by_date, we.end_md, we.start_md
  )
  SELECT jsonb_build_object(
    'today', prm.today,
    'horizon_end', prm.horizon_end,
    'months_ahead', prm.months,
    'lead_days', prm.lead_days,
    -- Every undated Firm booking line, a set-aside (Check units) one included.
    'firm_needs_date', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'quote_id', demb.quote_id, 'quote_number', eq.quote_number, 'customer_name', c.farm_name,
               'section_name', qs.section_name, 'product_id', demb.product_id, 'product_name', p.product_name,
               'quantity', demb.qty) ORDER BY c.farm_name, eq.quote_number, qs.section_name, p.product_name, demb.qty, demb.src_id)
        FROM demb
        JOIN eq ON eq.id = demb.quote_id
        LEFT JOIN customers c ON c.id = eq.customer_id
        LEFT JOIN quote_sections qs ON qs.id = demb.section_id
        JOIN products p ON p.id = demb.product_id
       WHERE demb.kind = 'booking' AND demb.confidence = 'firm' AND demb.raw_date IS NULL AND demb.qty > 0), '[]'::jsonb),
    -- Records holding an impossible value, left out of the math until someone fixes them.
    'check_data', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('kind', b.kind, 'id', b.id, 'product_id', b.product_id, 'product_name', p.product_name)
                       ORDER BY p.product_name, b.product_id, b.kind, b.id)
        FROM (SELECT DISTINCT product_id, kind, id FROM bad) b LEFT JOIN products p ON p.id = b.product_id), '[]'::jsonb),
    'drawn_section_unknown', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'quote_id', dt.quote_id, 'quote_number', eq.quote_number, 'customer_name', c.farm_name,
               'product_id', dt.product_id, 'product_name', p.product_name, 'quantity', dt.total - COALESCE(ap1.applied, 0))
               ORDER BY eq.quote_number, p.product_name, dt.quote_id, dt.product_id)
        FROM dt JOIN eq ON eq.id = dt.quote_id
        -- Every draw not taken off its own job's section: an order's, and a job's beyond its section (Sol on #1989).
        LEFT JOIN ap1 ON ap1.quote_id = dt.quote_id AND ap1.product_id = dt.product_id
        LEFT JOIN customers c ON c.id = eq.customer_id
        JOIN products p ON p.id = dt.product_id
       WHERE dt.total - COALESCE(ap1.applied, 0) > 0), '[]'::jsonb),
    'review', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'quote_id', rev.quote_id, 'quote_number', eq.quote_number, 'customer_name', c.farm_name,
               'section_id', rev.section_id, 'section_name', qs.section_name, 'timing', rev.timing,
               'confidence', rev.confidence, 'needed_by_date', rev.needed_by_date, 'window_end', rev.window_end,
               'products', rev.products) ORDER BY rev.window_end, eq.quote_number, qs.section_name, rev.quote_id, rev.section_id)
        FROM rev JOIN eq ON eq.id = rev.quote_id
        LEFT JOIN customers c ON c.id = eq.customer_id
        LEFT JOIN quote_sections qs ON qs.id = rev.section_id
       WHERE prm.today >= rev.window_end - 14), '[]'::jsonb),
    'products', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'product_id', prod.product_id, 'product_name', prod.product_name, 'sku', prod.sku,
               'stock_unit', prod.stock_unit, 'container_size', prod.container_size, 'unit_size', prod.unit_size,
               'on_hand', prod.on_hand,
               'incoming', COALESCE((SELECT SUM(po.qty) FROM po WHERE po.product_id = prod.product_id AND po.flag <> 'draft'), 0),
               'drafted', COALESCE((SELECT SUM(po.qty) FROM po WHERE po.product_id = prod.product_id AND po.flag = 'draft'), 0),
               'committed', COALESCE((SELECT SUM(demb.qty) FROM demb WHERE demb.product_id = prod.product_id AND demb.cls = 'committed' AND demb.bucket = 'dated'), 0),
               'suggested', COALESCE(t.suggested, 0),
               'could_add', 0,  -- retained for older clients
               'hold_unbacked', COALESCE(t.hold_unbacked, 0),
               'over_drawn', COALESCE((SELECT SUM(od.qty) FROM overdrawn od WHERE od.product_id = prod.product_id), 0),
               'not_complete', cardinality(r.list) > 0,
               'reasons', to_jsonb(r.list),
               'has_late_cover', COALESCE(t.has_late_cover, false),
               'has_followup', EXISTS (SELECT 1 FROM demb WHERE demb.product_id = prod.product_id AND demb.followup),
               'estimated', EXISTS (SELECT 1 FROM s2 WHERE s2.product_id = prod.product_id AND s2.rem < s2.rem1),  -- from s2: a line the guess used up has no row left
               -- Coverage per demand group (horizon only): on time + late + not covered = booked.
               'coverage', COALESCE((
                 SELECT jsonb_agg(jsonb_build_object(
                          'group', g.name, 'booked', g.booked, 'on_time', g.on_time, 'late', g.late, 'not_covered', g.not_covered,
                          'from_shelf', COALESCE((SELECT SUM(w.q) FROM awd w WHERE w.product_id = g.product_id AND w.rnk = g.rnk
                                                     AND (w.src->>'shelf')::boolean), 0),
                          'pos', COALESCE((
                            SELECT jsonb_agg(jsonb_build_object(
                                     'po_id', x.po_id, 'po_number', x.po_number, 'qty', x.q, 'expected_date', x.expected_date,
                                     'late', x.late, 'po_overdue', x.po_overdue, 'po_undated', x.po_undated)
                                     ORDER BY x.expected_date NULLS LAST, x.po_number, x.po_id, x.late)
                              FROM (SELECT (w.src->>'po_id')::uuid AS po_id, w.src->>'po_number' AS po_number,
                                           (w.src->>'expected_date')::date AS expected_date, w.late,
                                           (w.src->>'po_overdue')::boolean AS po_overdue, (w.src->>'po_undated')::boolean AS po_undated,
                                           SUM(w.q) AS q
                                      FROM awd w
                                     WHERE w.product_id = g.product_id AND w.rnk = g.rnk AND NOT (w.src->>'shelf')::boolean
                                     GROUP BY 1, 2, 3, 4, 5, 6) x), '[]'::jsonb))
                          ORDER BY g.rnk)
                   FROM grp g WHERE g.product_id = prod.product_id), '[]'::jsonb),
               'suggestions', COALESCE((
                 SELECT jsonb_agg(jsonb_build_object(
                          'need_date', sg.d,
                          'order_by', GREATEST(sg.d - prm.lead_days, prm.today),
                          'order_now', sg.d - prm.lead_days <= prm.today,
                          'quantity', sg.qty)
                          ORDER BY sg.d)
                   FROM sugg sg WHERE sg.product_id = prod.product_id), '[]'::jsonb),
               'months', (
                 SELECT jsonb_agg(jsonb_build_object(
                          'month', mo.m,
                          'committed', COALESCE((SELECT SUM(qty) FROM demb WHERE demb.product_id = mo.product_id AND demb.bucket = 'dated' AND demb.cls = 'committed' AND date_trunc('month', demb.need_date) = mo.m), 0),
                          'could_add', 0,
                          'maybe', COALESCE((SELECT SUM(qty) FROM demb WHERE demb.product_id = mo.product_id AND demb.bucket = 'dated' AND demb.cls = 'shown' AND date_trunc('month', demb.need_date) = mo.m), 0),
                          'incoming', COALESCE((SELECT SUM(qty) FROM po WHERE po.product_id = mo.product_id AND po.flag IN ('counted', 'late')
                                             AND po.eff_date >= mo.m AND po.eff_date < (mo.m + interval '1 month')::date), 0))  -- date-only: a year-300000 PO is valid but past the timestamp range
                          ORDER BY mo.m)
                   FROM months mo WHERE mo.product_id = prod.product_id),
               'rows', COALESCE((
                 SELECT jsonb_agg(jsonb_build_object(
                          'kind', demb.kind, 'class', demb.cls, 'bucket', demb.bucket,
                          'need_date', CASE WHEN demb.bucket = 'needs_date' OR (demb.kind = 'booking' AND demb.raw_date IS NULL)
                                            THEN NULL ELSE demb.need_date END,
                          'raw_date', demb.raw_date, 'overdue', COALESCE(demb.overdue, false),
                          'overdue_followup', demb.followup,
                          'quantity', demb.qty, 'confidence', demb.confidence, 'estimated', demb.estimated,
                          'quote_id', demb.quote_id, 'quote_number', q.quote_number,
                          'order_id', demb.order_id, 'order_number', o.order_number,
                          'job_id', demb.job_id, 'job_number', j.job_number,
                          'customer_name', c.farm_name, 'section_name', qs.section_name)
                          ORDER BY demb.raw_date NULLS FIRST, demb.kind, c.farm_name, demb.qty, demb.quote_id, demb.order_id, demb.job_id, demb.section_id, demb.src_id)
                   FROM demb
                   LEFT JOIN quotes q ON q.id = demb.quote_id
                   LEFT JOIN orders o ON o.id = demb.order_id
                   LEFT JOIN jobs j ON j.id = demb.job_id
                   LEFT JOIN customers c ON c.id = demb.customer_id
                   LEFT JOIN quote_sections qs ON qs.id = demb.section_id
                  WHERE demb.product_id = prod.product_id), '[]'::jsonb),
               'purchase_orders', COALESCE((
                 SELECT jsonb_agg(jsonb_build_object(
                          'po_id', po.po_id, 'po_number', po.po_number, 'status', po.status,
                          'expected_date', po.raw_date, 'flag', po.flag, 'quantity', po.qty)
                          ORDER BY po.raw_date NULLS LAST, po.po_number, po.po_id, po.line_id)
                   FROM po WHERE po.product_id = prod.product_id), '[]'::jsonb))
             ORDER BY (cardinality(r.list) > 0 OR COALESCE(t.suggested, 0) > 0) DESC, prod.product_name, prod.product_id)
        FROM prod
        LEFT JOIN totals t ON t.product_id = prod.product_id
        LEFT JOIN reasons r ON r.product_id = prod.product_id), '[]'::jsonb)
  )
  FROM prm
  );
END;
$function$;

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

-- $/acre from the rate. The constraints come before the one-time pass: quote_items has a check that runs at commit, and
-- a table with pending checks cannot be altered. Saving and sending lock the quote first, then its lines, so take the
-- quotes here in the same order: no quote is sent or saved between the check below and the commit. Reads go on.
LOCK TABLE public.quotes IN EXCLUSIVE MODE;
ALTER TABLE public.unit_conversions
  ADD CONSTRAINT unit_conversions_factor_oz_finite
  CHECK (factor_oz >= 0 AND factor_oz NOT IN ('NaN'::numeric, 'Infinity'::numeric));
ALTER TABLE public.quote_items
  ADD CONSTRAINT quote_items_oz_per_acre_finite_chk
  CHECK (oz_per_acre IS NULL OR (oz_per_acre > '-Infinity'::numeric AND oz_per_acre < 'Infinity'::numeric)),
  ADD CONSTRAINT quote_items_price_per_acre_finite_chk
  CHECK (price_per_acre IS NULL OR (price_per_acre > '-Infinity'::numeric AND price_per_acre < 'Infinity'::numeric));

CREATE OR REPLACE FUNCTION public._quote_item_per_acre_from_rate_20270428()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_stock text;
  v_rate text;
  v_rate_oz numeric;
  v_inv_oz numeric;
  v_rate_type text;
  v_inv_type text;
  v_counts boolean;
BEGIN
  IF COALESCE(NEW.calc_mode, 'rate_acres') <> 'units_direct' THEN
    RETURN NEW;
  END IF;

  NEW.oz_per_acre := NULL;
  NEW.price_per_acre := NULL;
  IF COALESCE(NEW.actual_rate, 0) <= 0 OR NEW.actual_rate IN ('NaN'::numeric, 'Infinity'::numeric) THEN
    RETURN NEW;
  END IF;

  -- Stock and rate unit as the screen reads them (quoteCalc stockUnitOf / rateUnitOf): seed and each
  -- count in their own inventory unit, and a blank seed/each rate unit is that unit.
  -- Surrounding whitespace of any kind is dropped, as JavaScript's trim() does (BTRIM drops spaces only).
  SELECT LOWER(regexp_replace(CASE WHEN p.product_form IN ('seed', 'each') THEN p.inventory_unit
                                   ELSE COALESCE(NULLIF(p.inventory_unit, ''), p.unit_size) END, '^\s+|\s+$', '', 'g')),
         LOWER(regexp_replace(CASE WHEN p.product_form IN ('seed', 'each')
                                        AND NULLIF(regexp_replace(NEW.rate_unit, '^\s+|\s+$', '', 'g'), '') IS NULL
                                   THEN p.inventory_unit ELSE NEW.rate_unit END, '^\s+|\s+$', '', 'g')),
         p.product_form IN ('seed', 'each')
    INTO v_stock, v_rate, v_counts
    FROM public.products p
   WHERE p.id = NEW.product_id;

  IF NULLIF(v_stock, '') IS NULL OR NULLIF(v_rate, '') IS NULL THEN
    RETURN NEW;
  END IF;

  -- Never the fallback factor 1 for an unknown unit: blank instead (Luna, 2026-12-14). The same unit on
  -- both sides needs no conversion, but an unknown unit gets the stand-in factor 1 only on seed and each
  -- lines, which count in their own unit (Sol).
  -- A liquid rate never converts to a dry stock unit or back (Luna round 2).
  SELECT factor_oz, unit_type INTO v_inv_oz, v_inv_type FROM public.unit_conversions
   WHERE LOWER(unit) = v_stock AND factor_oz > 0 ORDER BY unit LIMIT 1;
  IF v_rate = v_stock THEN
    v_inv_oz := COALESCE(v_inv_oz, CASE WHEN v_counts THEN 1 END);
    IF v_inv_oz IS NULL THEN
      RETURN NEW;
    END IF;
    v_rate_oz := v_inv_oz;
  ELSE
    SELECT factor_oz, unit_type INTO v_rate_oz, v_rate_type FROM public.unit_conversions
     WHERE LOWER(unit) = v_rate AND factor_oz > 0 ORDER BY unit LIMIT 1;
    -- Except a plain "oz" rate on dry stock, which means weight ounces (KI-114; rate x acres lines use it).
    IF v_rate_oz IS NULL OR v_inv_oz IS NULL
       OR (v_rate_type IS DISTINCT FROM v_inv_type AND NOT (v_rate = 'oz' AND v_inv_type = 'dry')) THEN
      RETURN NEW;
    END IF;
  END IF;

  NEW.oz_per_acre := ROUND(NEW.actual_rate * v_rate_oz, 2);
  NEW.price_per_acre := ROUND(COALESCE(NEW.price_per_unit, 0) * (NEW.actual_rate * v_rate_oz / v_inv_oz), 2);
  -- A non-finite factor or price never reaches a stored figure (v0.5.0 apply review 2, H3).
  IF NEW.oz_per_acre IN ('NaN'::numeric, 'Infinity'::numeric, '-Infinity'::numeric)
     OR NEW.price_per_acre IN ('NaN'::numeric, 'Infinity'::numeric, '-Infinity'::numeric) THEN
    NEW.oz_per_acre := NULL;
    NEW.price_per_acre := NULL;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public._quote_item_per_acre_from_rate_20270428() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trigger_d_quote_item_per_acre_from_rate
  BEFORE INSERT OR UPDATE ON public.quote_items
  FOR EACH ROW EXECUTE FUNCTION public._quote_item_per_acre_from_rate_20270428();

-- A sent quote keeps the $/acre the grower was given, on hand-typed and rate lines alike: the screen figures both kinds'
-- section $/acre the new way. quotes and quote_items are locked above, so this holds to commit.
DO $sent_quotes$
DECLARE
  v_sent text;
BEGIN
  SELECT string_agg(DISTINCT q.quote_number, ', ') INTO v_sent
    FROM public.quote_items qi
    JOIN public.quotes q ON q.id = qi.quote_id
   WHERE (qi.acres > 0 OR qi.actual_rate > 0)
     AND (q.status <> 'draft' OR EXISTS (SELECT 1 FROM public.quote_versions v WHERE v.quote_id = q.id))
     -- Mason's own quote, as he left it: he keeps the copy he downloaded (2026-12-16,
     -- decision-log.d/2026-12-16-pr4123-per-acre-from-rate-sent-quote.md). Sent again, it is refused too.
     AND (q.quote_number = 'Q-2026-0007' AND q.status = 'revised' AND q.sent_at = '2026-12-16 20:33:42.100102+00'
          AND (SELECT count(*) FROM public.quote_versions v WHERE v.quote_id = q.id) = 1) IS NOT TRUE;
  IF v_sent IS NOT NULL THEN
    RAISE EXCEPTION 'QUOTING_RELEASE_SENT_QUOTE: a new download could print another price per acre on: %', v_sent;
  END IF;
END;
$sent_quotes$;

UPDATE public.quote_items
   SET price_per_acre = price_per_acre
 WHERE calc_mode = 'units_direct';
-- A tab that still shows the old figures must reload before it saves or sends (quotes_bump_row_version).
UPDATE public.quotes SET updated_at = now()
 WHERE id IN (SELECT quote_id FROM public.quote_items WHERE calc_mode = 'units_direct');

DO $postflight$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(e.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public._create_quote_version_owner_impl(uuid,uuid,text,text)', '2bdc517b52fcc63ac6c626449aafd43f', true, 'v', '{postgres=X/postgres,service_role=X/postgres}'),
      ('public._create_job_from_quote_section_replay_impl_20261015(uuid,uuid,uuid,text)', '64a8dd0ca3457e3408a8e3a5dd3f43b4', true, 'v', '{postgres=X/postgres}'),
      ('public.get_purchasing_plan(integer)', '10bc300591ca2252c0114ab147d20fa5', true, 's', '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public._booking_line_remaining(uuid)', '1e79a6f8ca90199ca4b675fc98636c71', false, 's', '{postgres=X/postgres,service_role=X/postgres}'),
      ('public._quote_item_per_acre_from_rate_20270428()', 'e8a6feb40569ce6dbdbf008a61277086', false, 'v', '{postgres=X/postgres}'),
      ('public._job_chemical_unit_convertible()', 'f72fb15c8e5e5274f6e5ea9a659d2ca1', true, 'v', '{postgres=X/postgres}')
    ) AS e(sig, body_md5, secdef, vol, acl)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
   WHERE p.oid IS NULL
      OR md5(replace(p.prosrc, chr(13), '')) <> e.body_md5
      OR pg_get_userbyid(p.proowner) <> 'postgres' OR p.prosecdef IS DISTINCT FROM e.secdef OR p.provolatile::text <> e.vol
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
      OR ARRAY(SELECT unnest(p.proacl)::text ORDER BY 1) IS DISTINCT FROM ARRAY(SELECT unnest(e.acl::aclitem[])::text ORDER BY 1)
      OR (SELECT count(*) FROM pg_proc o WHERE o.pronamespace = p.pronamespace AND o.proname = p.proname) <> 1;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'QUOTING_RELEASE_POSTFLIGHT: body, owner, mode, search_path, grants or overloads wrong for: %', v_bad;
  END IF;
  IF (SELECT count(*) FROM pg_trigger t
       WHERE NOT t.tgisinternal AND t.tgenabled = 'O' AND t.tgqual IS NULL
         AND ((t.tgrelid = 'public.quote_items'::regclass AND t.tgname = 'trigger_d_quote_item_per_acre_from_rate'
               AND t.tgfoid = 'public._quote_item_per_acre_from_rate_20270428()'::regprocedure AND t.tgtype = 23 AND cardinality(t.tgattr::int2[]) = 0)
           OR (t.tgrelid = 'public.job_chemicals'::regclass AND t.tgname = 'job_chemicals_unit_convertible'
               AND t.tgfoid = 'public._job_chemical_unit_convertible()'::regprocedure AND t.tgtype = 23 AND cardinality(t.tgattr::int2[]) = 5)
           OR (t.tgrelid = 'public.job_chemicals'::regclass AND t.tgname = 'job_chemicals_unit_convertible_kept'
               AND t.tgfoid = 'public._job_chemical_unit_convertible()'::regprocedure AND t.tgtype = 9 AND cardinality(t.tgattr::int2[]) = 0))) <> 3 THEN
    RAISE EXCEPTION 'QUOTING_RELEASE_POSTFLIGHT: a trigger is missing, disabled or not the reviewed one';
  END IF;
  IF (SELECT count(*) FROM pg_constraint WHERE contype = 'c' AND convalidated
         AND ((conrelid = 'public.quote_items'::regclass
               AND conname IN ('quote_items_oz_per_acre_finite_chk', 'quote_items_price_per_acre_finite_chk'))
           OR (conrelid = 'public.unit_conversions'::regclass AND conname = 'unit_conversions_factor_oz_finite'))) <> 3 THEN
    RAISE EXCEPTION 'QUOTING_RELEASE_POSTFLIGHT: a finite-number constraint is missing or not validated';
  END IF;
END;
$postflight$;
