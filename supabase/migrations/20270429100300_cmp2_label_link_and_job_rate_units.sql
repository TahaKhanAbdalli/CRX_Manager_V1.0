-- Written 2026-12-15. Apply status is tracked in docs/reference/migrations.d/.
-- Release v0.5.0 live-apply review, round 3 (rls-security-reviewer), two HIGH findings:
--   CMP-2 H1 (20270429040000): a label correction checked only the format of the label link, then recorded the
--       registry's current label edition as the source of the printed precision. Precision read from an older or
--       different label was therefore recorded as checked against the current edition. A correction that records a
--       printed number (printed_strength) now needs the registration's own label link (exact match after trimming);
--       otherwise CHEMISTRY_LABEL_NOT_REGISTRY_LABEL. A registration with no label on file accepts the admin's own
--       link: the precision is recorded against that link (trimmed) with no registry edition or label date, so it never
--       counts as checked against the registry. Corrections without a printed number are unchanged.
--   Quote job H1 (20270429070000): the job chemical unit guard read 'gal/ac' as 'gal' (normalize_rate_unit strips
--       '/ac'), so a zero-priced line on a booking-linked job could store a per-acre rate as its stock unit and count it
--       against the booking. The guard now refuses such a unit with save_job's CHEM_STOCK_UNIT_IS_A_RATE, only when the
--       unit is new or changed: updates that keep the unit still go through, and so does a line save_job deletes and puts
--       back with the same product and unit in one transaction (a new AFTER DELETE trigger notes the deleted line's unit
--       for that transaction). The unit is read as the stock converter reads it (invisible characters folded first).
-- No backfill: existing rows are not rewritten.
-- Apply after 20270429090000 in one transaction.
-- Rollback: scripts/smoke/cmp2-label-link-and-job-rate-units-reverse.sql.
SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE cmp2_label_link_and_job_rate_units_tx ON COMMIT DROP AS SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
DECLARE
  v_bad text;
BEGIN
  -- Two steps: in autocommit the temp table is already gone, and a query naming it would fail before the clear refusal.
  IF to_regclass('pg_temp.cmp2_label_link_and_job_rate_units_tx') IS NULL THEN
    RAISE EXCEPTION 'LABEL_LINK_RATE_UNITS_PREFLIGHT: run as one transaction';
  END IF;
  IF (SELECT transaction_id FROM pg_temp.cmp2_label_link_and_job_rate_units_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'LABEL_LINK_RATE_UNITS_PREFLIGHT: run as one transaction';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p
              WHERE (p.oid = to_regprocedure('public._apply_label_correction(uuid,jsonb,text,text,text)')
                     AND md5(replace(p.prosrc, chr(13), '')) = '96e65035c3cff8bf0327686b69d8c8f6')
                 OR (p.oid = to_regprocedure('public._job_chemical_unit_convertible()')
                     AND md5(replace(p.prosrc, chr(13), '')) = '03bc7e8d81db29da252f3c450ebbb7d3')) THEN
    RAISE EXCEPTION 'LABEL_LINK_RATE_UNITS_PREFLIGHT: already applied';
  END IF;
  SELECT string_agg(e.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public._apply_label_correction(uuid,jsonb,text,text,text)', '206d3079554b14b8432ed4ff9243f51f', true, '{postgres=X/postgres}'),
      ('public._job_chemical_unit_convertible()', 'ce57d3f7314b42320293520576dd5fd1', true, '{postgres=X/postgres}')
    ) AS e(sig, body_md5, secdef, acl)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
   WHERE p.oid IS NULL
      OR md5(replace(p.prosrc, chr(13), '')) <> e.body_md5
      OR pg_get_userbyid(p.proowner) <> 'postgres' OR p.prosecdef IS DISTINCT FROM e.secdef
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
      OR p.proacl::text IS DISTINCT FROM e.acl;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'LABEL_LINK_RATE_UNITS_PREFLIGHT: body, owner, search_path or grants wrong for: %', v_bad;
  END IF;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
        AND proname IN ('_apply_label_correction', '_job_chemical_unit_convertible')) <> 2 THEN
    RAISE EXCEPTION 'LABEL_LINK_RATE_UNITS_PREFLIGHT: wrong overload set';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger
                  WHERE tgrelid = 'public.job_chemicals'::regclass AND tgname = 'job_chemicals_unit_convertible'
                    AND tgfoid = 'public._job_chemical_unit_convertible()'::regprocedure
                    AND tgenabled = 'O' AND tgqual IS NULL) THEN
    RAISE EXCEPTION 'LABEL_LINK_RATE_UNITS_PREFLIGHT: unexpected job chemical unit trigger';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.job_chemicals'::regclass AND tgname = 'job_chemicals_unit_convertible_kept') THEN
    RAISE EXCEPTION 'LABEL_LINK_RATE_UNITS_PREFLIGHT: unexpected job chemical unit trigger';
  END IF;
END;
$preflight$;

-- CMP-2 H1. Body from 20270429040000; only the printed-precision label check is new.
CREATE OR REPLACE FUNCTION public._apply_label_correction(p_parent_id uuid, p_corrections jsonb, p_epa_registration text,
  p_label_url text, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_parent record;
  v_version bigint;
  v_number text := public._normalize_epa_registration(p_epa_registration);
  v_link record;
  v_before jsonb;
  v_after jsonb;
  v_entry jsonb;
  v_row public.product_parent_ingredients;
  v_old public.active_ingredients;
  v_new public.active_ingredients;
  v_new_id uuid;
  v_new_row uuid;
  v_s jsonb;
  v_printed text;
  v_places smallint;
  v_label_date date;
  v_registration_url text;
  v_registration_version bigint;
  v_precision_url text;
  v_precision_version bigint;
  v_precision_date date;
  v_start uuid[];
  v_rows uuid[] := '{}';
  v_targets uuid[] := '{}';
  v_moves jsonb := '[]'::jsonb;
  v_event bigint;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_corrections IS NULL OR jsonb_typeof(p_corrections) IS DISTINCT FROM 'array' OR jsonb_array_length(p_corrections) = 0 THEN
    RAISE EXCEPTION 'CHEMISTRY_EMPTY: nothing to save';
  END IF;
  IF jsonb_array_length(p_corrections) > 50 THEN
    RAISE EXCEPTION 'CHEMISTRY_CHANGE_INVALID: at most 50 corrections in one save';
  END IF;
  IF p_label_url IS NULL OR p_label_url !~ '^https?://[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+(:[0-9]+)?([/?#][^[:space:]]*)?$' OR length(p_label_url) > 1000 THEN
    RAISE EXCEPTION 'LABEL_LINK_REQUIRED: give the link to this product''s label (http or https, up to 1000 characters)';
  END IF;
  SELECT id, name, is_active INTO v_parent FROM public.product_parents WHERE id = p_parent_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'PRODUCT_PARENT_NOT_FOUND'; END IF;
  SELECT chemistry_version INTO v_version FROM public.product_parent_chemistry_state WHERE parent_id = p_parent_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'CHEMISTRY_NOT_LOCKED: lock the parent''s chemistry first'; END IF;
  IF NOT v_parent.is_active THEN
    RAISE EXCEPTION 'PRODUCT_PARENT_INACTIVE: "%" is inactive', v_parent.name;
  END IF;
  -- Only products whose chemistry comes from EPA (D-Z); every other product keeps the normal correction.
  IF public._parent_chemistry_epa_refusal(p_parent_id) IS NULL THEN
    RAISE EXCEPTION 'LABEL_CORRECTION_NOT_EPA: "%" has no EPA number; use the normal chemistry correction', v_parent.name;
  END IF;
  -- The label must be one of this product's own registrations (generic, size, brand or legacy brand).
  SELECT * INTO v_link FROM public._epa_find_link(p_parent_id, v_number);
  SELECT label_accepted_on, label_url, registration_version INTO v_label_date, v_registration_url, v_registration_version
    FROM public.epa_registrations WHERE epa_registration = v_number;
  IF v_number IS NULL OR v_link.link_id IS NULL THEN
    RAISE EXCEPTION 'LABEL_REGISTRATION_NOT_ON_PRODUCT: pick which of "%"''s EPA numbers this label is for', v_parent.name;
  END IF;
  -- Where the printed precision is recorded as read: the registration's label, or with none on file the admin's own
  -- link, with no registry edition or label date (it was never checked against a registry label).
  v_precision_url := COALESCE(v_registration_url, btrim(p_label_url));
  v_precision_version := CASE WHEN v_registration_url IS NOT NULL THEN v_registration_version END;
  v_precision_date := CASE WHEN v_registration_url IS NOT NULL THEN v_label_date END;
  v_before := public._parent_chemistry_values(p_parent_id);
  v_start := ARRAY(SELECT ingredient_id FROM public.product_parent_ingredients WHERE parent_id = p_parent_id AND status = 'active');

  FOR v_entry IN SELECT e FROM jsonb_array_elements(p_corrections) e LOOP
    IF jsonb_typeof(v_entry) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'CHEMISTRY_CHANGE_INVALID: each correction is an object'; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_object_keys(v_entry) k
                WHERE k NOT IN ('row_id', 'ingredient_id', 'strength_value', 'strength_unit', 'strength_basis', 'printed_strength'))
       OR NOT (v_entry ?& ARRAY['row_id', 'ingredient_id', 'strength_value', 'strength_unit', 'strength_basis']) THEN
      RAISE EXCEPTION 'CHEMISTRY_CHANGE_INVALID: a label correction gives row_id, ingredient_id, strength_value, strength_unit and strength_basis';
    END IF;
    -- The label states the figure: no "unknown" here.
    IF jsonb_typeof(v_entry->'strength_value') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'LABEL_STRENGTH_REQUIRED: enter the strength the label states';
    END IF;
    v_s := public._chemistry_strength(v_entry - 'row_id' - 'ingredient_id' - 'printed_strength'
             || jsonb_build_object('source', 'label', 'source_note', p_label_url), 'correct');
    IF scale((v_s->>'value')::numeric) > 10 THEN
      RAISE EXCEPTION 'CHEMISTRY_STRENGTH_INVALID: at most 10 decimal places';
    END IF;

    -- The old app sends only a number. It cannot attest to trailing zeros.
    v_places := NULL;
    IF v_entry ? 'printed_strength' THEN
      v_printed := v_entry->>'printed_strength';
      IF jsonb_typeof(v_entry->'printed_strength') <> 'string' OR length(v_printed) > 20
         OR v_printed !~ '^([0-9]+|[0-9]*[.][0-9]{1,10})$' THEN
        RAISE EXCEPTION 'CHEMISTRY_STRENGTH_INVALID: enter the printed number with up to 10 decimal places';
      END IF;
      IF v_printed::numeric <> (v_s->>'value')::numeric THEN
        RAISE EXCEPTION 'CHEMISTRY_STRENGTH_INVALID: the printed number must match the strength';
      END IF;
      v_places := scale(v_printed::numeric);
      -- With a label on file, the printed precision is recorded against the registry's label, so it must be read from
      -- that same label (v0.5.0 apply review 3, CMP-2 H1): an older or different label cannot attest to the current edition.
      IF v_registration_url IS NOT NULL AND btrim(p_label_url) IS DISTINCT FROM v_registration_url THEN
        RAISE EXCEPTION 'CHEMISTRY_LABEL_NOT_REGISTRY_LABEL: the printed number can only be checked against the label on file for EPA %. Use the label link from the registration (%), or leave the printed number blank.',
          v_number, v_registration_url;
      END IF;
    END IF;

    SELECT * INTO v_row FROM public.product_parent_ingredients
     WHERE id = public._chemistry_uuid(v_entry->'row_id', 'row_id') AND parent_id = p_parent_id AND status = 'active' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'CHEMISTRY_ROW_NOT_FOUND: that ingredient row is not active on this product; reload'; END IF;
    IF v_row.id = ANY (v_rows) THEN RAISE EXCEPTION 'CHEMISTRY_DUPLICATE_CHANGE: one ingredient row is corrected twice in this save'; END IF;
    v_rows := v_rows || v_row.id;
    v_new_id := public._chemistry_uuid(v_entry->'ingredient_id', 'ingredient_id');
    -- The preview fingerprint compares IDs as text, so only the canonical spelling is accepted.
    IF v_new_id::text <> (v_entry->>'ingredient_id') OR v_row.id::text <> (v_entry->>'row_id') THEN
      RAISE EXCEPTION 'CHEMISTRY_CHANGE_INVALID: IDs must be lowercase';
    END IF;

    IF v_new_id = v_row.ingredient_id THEN
      IF v_row.strength_value IS NOT DISTINCT FROM (v_s->>'value')::numeric AND v_row.strength_unit = v_s->>'unit'
         AND v_row.strength_basis = v_s->>'basis' AND v_row.source = 'label' AND v_row.source_note IS NOT DISTINCT FROM p_label_url
         AND (v_places IS NULL OR (v_row.label_decimal_places IS NOT DISTINCT FROM v_places
              AND v_row.label_precision_registration IS NOT DISTINCT FROM v_number
              AND public._cmp_precision_current(v_row))) THEN
        RAISE EXCEPTION 'CHEMISTRY_NO_CHANGE: nothing differs on that ingredient row';
      END IF;
      UPDATE public.product_parent_ingredients
         SET strength_value = (v_s->>'value')::numeric, strength_unknown = false, strength_unit = v_s->>'unit',
             strength_basis = v_s->>'basis', source = 'label', source_note = p_label_url,
             row_version = row_version + 1, updated_by = v_actor, updated_at = now()
       WHERE id = v_row.id;
      -- A changed label clears the prior verification before this explicit recheck.
      IF v_places IS NOT NULL THEN
        UPDATE public.product_parent_ingredients SET label_decimal_places = v_places,
          label_precision_registration = v_number, label_precision_date = v_precision_date,
          label_precision_url = v_precision_url, label_precision_registration_version = v_precision_version
        WHERE id = v_row.id;
      END IF;
    ELSE
      -- Another form of the same chemical. Both records are held still until commit, so no acid-link edit lands
      -- between this check and the save (_lock_parent_chemistry already holds the ingredient-list lock).
      PERFORM 1 FROM public.active_ingredients WHERE id IN (v_new_id, v_row.ingredient_id) ORDER BY id FOR SHARE;
      SELECT * INTO v_old FROM public.active_ingredients WHERE id = v_row.ingredient_id;
      SELECT * INTO v_new FROM public.active_ingredients WHERE id = v_new_id;
      IF NOT FOUND OR v_new.status <> 'active' THEN
        RAISE EXCEPTION 'INGREDIENT_NOT_FOUND: pick an active ingredient record';
      END IF;
      -- Same chemical = the same acid by the stored one-step link (a form names its acid; an acid is its own).
      IF COALESCE(v_old.canonical_ingredient_id, v_old.id) IS DISTINCT FROM COALESCE(v_new.canonical_ingredient_id, v_new.id) THEN
        RAISE EXCEPTION 'LABEL_FORM_NOT_SAME_CHEMICAL: % is not a form of the same chemical as %; only the EPA lookup changes which chemicals a product has',
          v_new.name, v_old.name;
      END IF;
      -- Checked against the product before this save, so the order of the corrections never matters.
      IF v_new_id = ANY (v_start) OR v_new_id = ANY (v_targets) THEN
        RAISE EXCEPTION 'INGREDIENT_ALREADY_ON_PARENT: % is already on this product or chosen twice', v_new.name;
      END IF;
      v_targets := v_targets || v_new_id;
      INSERT INTO public.product_parent_ingredients (parent_id, ingredient_id, strength_value, strength_unknown, strength_unit,
        strength_basis, source, source_note, label_decimal_places, label_precision_registration, label_precision_date,
        label_precision_url, label_precision_registration_version, created_by, updated_by)
      VALUES (p_parent_id, v_new_id, (v_s->>'value')::numeric, false, v_s->>'unit', v_s->>'basis', 'label', p_label_url, v_places,
              CASE WHEN v_places IS NOT NULL THEN v_number END, CASE WHEN v_places IS NOT NULL THEN v_precision_date END,
              CASE WHEN v_places IS NOT NULL THEN v_precision_url END,
              CASE WHEN v_places IS NOT NULL THEN v_precision_version END, v_actor, v_actor)
      RETURNING id INTO v_new_row;
      UPDATE public.product_parent_ingredients
         SET status = 'retired', replaced_by_row_id = v_new_row, row_version = row_version + 1, updated_by = v_actor, updated_at = now()
       WHERE id = v_row.id;
      -- Modes of action move to the new form as typed: the EPA lookup confirmed them for the old form, not this one.
      INSERT INTO public.product_parent_modes_of_action (parent_id, ingredient_id, scheme, group_code, source, created_by, updated_by)
      SELECT p_parent_id, v_new_id, m.scheme, m.group_code, 'typed', v_actor, v_actor
        FROM public.product_parent_modes_of_action m
       WHERE m.parent_id = p_parent_id AND m.ingredient_id = v_row.ingredient_id AND m.status = 'active'
      ON CONFLICT (parent_id, ingredient_id, scheme, group_code) WHERE status = 'active' DO NOTHING;
      UPDATE public.product_parent_modes_of_action SET status = 'retired', row_version = row_version + 1, updated_by = v_actor, updated_at = now()
       WHERE parent_id = p_parent_id AND ingredient_id = v_row.ingredient_id AND status = 'active';
      v_moves := v_moves || jsonb_build_array(jsonb_build_object('from_row_id', v_row.id, 'from_ingredient_id', v_old.id,
        'from_name', v_old.name, 'from_cas', v_old.cas, 'to_row_id', v_new_row, 'to_ingredient_id', v_new.id,
        'to_name', v_new.name, 'to_cas', v_new.cas));
    END IF;
  END LOOP;

  PERFORM public._check_parent_chemistry(p_parent_id);
  v_after := public._parent_chemistry_values(p_parent_id);
  UPDATE public.product_parent_chemistry_state
     SET chemistry_version = v_version + 1, updated_by = v_actor, updated_at = now()
   WHERE parent_id = p_parent_id;
  -- after_values.source_path = 'label'; after_values.label_correction holds the registration, link, label date and moves.
  INSERT INTO public.product_chemistry_events (parent_id, event_type, chemistry_version, reason, evidence, before_values,
    after_values, changed_by)
  VALUES (p_parent_id, 'corrected', v_version + 1, p_reason, p_label_url, v_before,
    v_after || jsonb_build_object('source_path', 'label', 'label_correction', jsonb_build_object(
      'epa_registration', v_number, 'label_url', p_label_url,
      'label_accepted_on', v_label_date, 'registration_version', v_registration_version,
      'row_ids', to_jsonb(v_rows), 'moves', v_moves)), v_actor)
  RETURNING id INTO v_event;
  RETURN jsonb_build_object('parent_id', p_parent_id, 'changed', true, 'chemistry_version', v_version + 1,
    'event_id', v_event, 'chemistry', v_after);
END;
$function$;
ALTER FUNCTION public._apply_label_correction(uuid, jsonb, text, text, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public._apply_label_correction(uuid, jsonb, text, text, text) FROM PUBLIC, anon, authenticated, service_role, metabase_ro;

-- Quote job H1. Body from 20270429070000; only the rate-unit refusal (and the DELETE branch that feeds it) is new.
-- idempotency-body-check: exempt -- trigger function, not a callable RPC; no API role may execute it.
CREATE OR REPLACE FUNCTION public._job_chemical_unit_convertible()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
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
    IF OLD.customer_supplied IS NOT TRUE AND OLD.product_id IS NOT NULL AND v_unit ~ '/|(^| )per( |$)' THEN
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
  -- lines only (v0.5.0 apply review 3). Refused only when the unit is new or changed, so existing rows still update and a
  -- line save_job deleted earlier in this transaction comes back with its unit.
  v_key := NEW.job_id::text || '|' || NEW.product_id::text || '|' || v_unit;
  IF TG_OP = 'INSERT' AND COALESCE((v_kept ->> v_key)::integer, 0) > 0 THEN
    PERFORM set_config('crx.job_rate_units_kept', jsonb_set(v_kept, ARRAY[v_key], to_jsonb((v_kept ->> v_key)::integer - 1))::text, true);
  ELSIF (TG_OP = 'INSERT' OR NEW.unit IS DISTINCT FROM OLD.unit) AND v_unit ~ '/|(^| )per( |$)' THEN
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
ALTER FUNCTION public._job_chemical_unit_convertible() OWNER TO postgres;
REVOKE ALL ON FUNCTION public._job_chemical_unit_convertible() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER job_chemicals_unit_convertible_kept AFTER DELETE ON public.job_chemicals
  FOR EACH ROW EXECUTE FUNCTION public._job_chemical_unit_convertible();

DO $postflight$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(e.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public._apply_label_correction(uuid,jsonb,text,text,text)', '96e65035c3cff8bf0327686b69d8c8f6', true, '{postgres=X/postgres}'),
      ('public._job_chemical_unit_convertible()', '03bc7e8d81db29da252f3c450ebbb7d3', true, '{postgres=X/postgres}')
    ) AS e(sig, body_md5, secdef, acl)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
   WHERE p.oid IS NULL
      OR md5(replace(p.prosrc, chr(13), '')) <> e.body_md5
      OR pg_get_userbyid(p.proowner) <> 'postgres' OR p.prosecdef IS DISTINCT FROM e.secdef
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
      OR p.proacl::text IS DISTINCT FROM e.acl;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'LABEL_LINK_RATE_UNITS_POSTFLIGHT: body, owner, search_path or grants wrong for: %', v_bad;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger
                  WHERE tgrelid = 'public.job_chemicals'::regclass AND tgname = 'job_chemicals_unit_convertible'
                    AND tgfoid = 'public._job_chemical_unit_convertible()'::regprocedure
                    AND tgenabled = 'O' AND tgqual IS NULL) THEN
    RAISE EXCEPTION 'LABEL_LINK_RATE_UNITS_POSTFLIGHT: job chemical unit trigger missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger
                  WHERE tgrelid = 'public.job_chemicals'::regclass AND tgname = 'job_chemicals_unit_convertible_kept'
                    AND tgfoid = 'public._job_chemical_unit_convertible()'::regprocedure
                    AND tgtype = 9 AND tgenabled = 'O' AND tgqual IS NULL) THEN
    RAISE EXCEPTION 'LABEL_LINK_RATE_UNITS_POSTFLIGHT: job chemical delete trigger missing';
  END IF;
END;
$postflight$;
