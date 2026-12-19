-- CMP-2 package A. The deployed client still uses ingredient_map.
-- Private choices, no price writes. Definer entry points must read protected catalog fields.
-- Recovery: hide the page, then revoke entry points. Preserve decisions, receipts and history.
SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  -- Refuse collisions on first install. Only the completed comparison schema may be replayed.
  IF ((EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'public' AND (p.proname LIKE '\_cmp\_%'
               OR p.proname IN ('set_cmp_copy', 'set_cmp_reference_generic', 'set_cmp_generic_parent',
                                'list_cmp_reference_generics', 'list_cmp_options', 'get_brand_vs_generic')))
      OR to_regclass('public.cmp_choice_history') IS NOT NULL
      OR to_regclass('public.cmp_generic_parents') IS NOT NULL
      OR to_regclass('public.cmp_reference_generics') IS NOT NULL
      OR to_regclass('public.cmp_copy_overrides') IS NOT NULL)
     AND obj_description(to_regclass('public.cmp_choice_history'), 'pg_class')
         IS DISTINCT FROM 'CMP-2 package A. Private, append-only comparison choices.')
     OR to_regprocedure('public._chemistry_convert(numeric,numeric,text,uuid,text)') IS NULL
     OR to_regprocedure('public._approved_parent_lb_per_gal(uuid)') IS NULL THEN
    RAISE EXCEPTION 'CMP_SCHEMA_DRIFT';
  END IF;
END;
$preflight$;

CREATE TABLE IF NOT EXISTS public.cmp_generic_parents (
  parent_id uuid PRIMARY KEY REFERENCES public.product_parents(id) ON DELETE RESTRICT,
  enabled boolean NOT NULL DEFAULT false,
  row_version integer NOT NULL DEFAULT 1 CHECK (row_version > 0),
  set_by uuid REFERENCES public.profiles(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.cmp_generic_parents ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cmp_generic_parents_private ON public.cmp_generic_parents;
CREATE POLICY cmp_generic_parents_private ON public.cmp_generic_parents
  FOR ALL TO authenticated USING (false) WITH CHECK (false);
REVOKE ALL ON TABLE public.cmp_generic_parents FROM PUBLIC, anon, authenticated, service_role, metabase_ro;
CREATE OR REPLACE TRIGGER set_updated_at BEFORE UPDATE ON public.cmp_generic_parents
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

CREATE TABLE IF NOT EXISTS public.cmp_reference_generics (
  acid_ingredient_id uuid PRIMARY KEY REFERENCES public.active_ingredients(id) ON DELETE RESTRICT,
  product_id uuid REFERENCES public.products(id) ON DELETE RESTRICT,
  picked_parent_id uuid REFERENCES public.product_parents(id) ON DELETE RESTRICT,
  CHECK ((product_id IS NULL) = (picked_parent_id IS NULL)),
  row_version integer NOT NULL DEFAULT 1 CHECK (row_version > 0),
  set_by uuid REFERENCES public.profiles(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.cmp_reference_generics ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cmp_reference_generics_private ON public.cmp_reference_generics;
CREATE POLICY cmp_reference_generics_private ON public.cmp_reference_generics
  FOR ALL TO authenticated USING (false) WITH CHECK (false);
REVOKE ALL ON TABLE public.cmp_reference_generics FROM PUBLIC, anon, authenticated, service_role, metabase_ro;
CREATE OR REPLACE TRIGGER set_updated_at BEFORE UPDATE ON public.cmp_reference_generics
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

CREATE TABLE IF NOT EXISTS public.cmp_copy_overrides (
  brand_parent_id uuid PRIMARY KEY REFERENCES public.product_parents(id) ON DELETE RESTRICT,
  mode text NOT NULL DEFAULT 'automatic' CHECK (mode IN ('automatic','selected','suppressed')),
  product_id uuid REFERENCES public.products(id) ON DELETE RESTRICT,
  picked_parent_id uuid REFERENCES public.product_parents(id) ON DELETE RESTRICT,
  CHECK ((product_id IS NULL) = (picked_parent_id IS NULL)),
  CHECK ((mode = 'selected') = (product_id IS NOT NULL)),
  CHECK (picked_parent_id <> brand_parent_id),
  row_version integer NOT NULL DEFAULT 1 CHECK (row_version > 0),
  set_by uuid REFERENCES public.profiles(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.cmp_copy_overrides ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cmp_copy_overrides_private ON public.cmp_copy_overrides;
CREATE POLICY cmp_copy_overrides_private ON public.cmp_copy_overrides
  FOR ALL TO authenticated USING (false) WITH CHECK (false);
REVOKE ALL ON TABLE public.cmp_copy_overrides FROM PUBLIC, anon, authenticated, service_role, metabase_ro;
CREATE OR REPLACE TRIGGER set_updated_at BEFORE UPDATE ON public.cmp_copy_overrides
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

-- A shared activity entry would expose management history outside this page's roles.
CREATE TABLE IF NOT EXISTS public.cmp_choice_history (
  event_type text NOT NULL CHECK (event_type IN ('cmp_generic_parent','cmp_reference_generic','cmp_copy')),
  related_entity_id uuid NOT NULL,
  row_version integer NOT NULL CHECK (row_version > 1),
  performed_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  before_values jsonb NOT NULL,
  after_values jsonb NOT NULL CHECK (before_values <> after_values),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (event_type, related_entity_id, row_version)
);
ALTER TABLE public.cmp_choice_history ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cmp_choice_history_private ON public.cmp_choice_history;
CREATE POLICY cmp_choice_history_private ON public.cmp_choice_history
  FOR ALL TO authenticated USING (false) WITH CHECK (false);
REVOKE ALL ON TABLE public.cmp_choice_history FROM PUBLIC, anon, authenticated, service_role, metabase_ro;

CREATE OR REPLACE FUNCTION public._cmp_history_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $function$
BEGIN
  RAISE EXCEPTION 'CMP_HISTORY_APPEND_ONLY';
END;
$function$;
REVOKE ALL ON FUNCTION public._cmp_history_append_only() FROM PUBLIC, anon, authenticated, service_role, metabase_ro;
CREATE OR REPLACE TRIGGER cmp_history_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON public.cmp_choice_history
  FOR EACH STATEMENT EXECUTE FUNCTION public._cmp_history_append_only();

INSERT INTO public.cmp_reference_generics (acid_ingredient_id)
SELECT id FROM public.active_ingredients WHERE status = 'active' AND canonical_ingredient_id IS NULL
  AND obj_description('public.cmp_choice_history'::regclass, 'pg_class') IS NULL
ON CONFLICT (acid_ingredient_id) DO NOTHING;

CREATE OR REPLACE FUNCTION public._cmp_authorize(p_admin_only boolean) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $function$
BEGIN
  IF EXISTS (
    SELECT FROM public.profiles p WHERE p.id = auth.uid() AND p.is_active
      AND NOT ('brand-vs-generic' = ANY(coalesce(p.denied_pages, '{}'::text[])))
  ) THEN
    IF public.is_admin() IS TRUE THEN RETURN true; END IF;
    IF p_admin_only IS FALSE AND public.is_sales_rep() IS TRUE THEN RETURN false; END IF;
  END IF;
  RAISE EXCEPTION 'CMP_ACCESS_DENIED' USING ERRCODE = '42501';
END;
$function$;
REVOKE ALL ON FUNCTION public._cmp_authorize(boolean) FROM PUBLIC, anon, authenticated, service_role, metabase_ro;

-- CMP-2 label precision section
-- CMP2-11. Historical strengths have no reliable printed scale, including existing label rows.
ALTER TABLE public.product_parent_ingredients
  ADD COLUMN IF NOT EXISTS label_precision_registration text,
  ADD COLUMN IF NOT EXISTS label_precision_registration_version bigint,
  ADD COLUMN IF NOT EXISTS label_precision_date date,
  ADD COLUMN IF NOT EXISTS label_precision_url text,
  ADD COLUMN IF NOT EXISTS label_decimal_places smallint
    CONSTRAINT product_parent_ingredients_label_precision CHECK (
      label_decimal_places IS NULL OR (
        source = 'label' AND label_decimal_places BETWEEN 0 AND 10
        -- A printed precision requires a matching strength. CHECK alone accepts unknown.
        AND (strength_value = round(strength_value, label_decimal_places)) IS TRUE
      )
    );
COMMENT ON COLUMN public.product_parent_ingredients.label_decimal_places IS
  'Decimal places printed on the verified label. NULL until an admin checks the printed strength.';

-- Manual edits and EPA updates share this table. Never carry a previous label check to another statement.
CREATE OR REPLACE FUNCTION public._invalidate_label_precision() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $function$
BEGIN
  NEW.label_decimal_places := NULL;
  NEW.label_precision_registration := NULL;
  NEW.label_precision_registration_version := NULL;
  NEW.label_precision_date := NULL;
  NEW.label_precision_url := NULL;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public._invalidate_label_precision() FROM PUBLIC, anon, authenticated, service_role, metabase_ro;

CREATE OR REPLACE TRIGGER invalidate_label_precision
  BEFORE UPDATE OF parent_id, ingredient_id, status, strength_value, strength_unknown, strength_unit, strength_basis, source, source_note
  ON public.product_parent_ingredients FOR EACH ROW
  WHEN (OLD.label_decimal_places IS NOT NULL AND
    (OLD.parent_id, OLD.ingredient_id, OLD.status, OLD.strength_value, OLD.strength_unknown,
     OLD.strength_unit, OLD.strength_basis, OLD.source, OLD.source_note) IS DISTINCT FROM
    (NEW.parent_id, NEW.ingredient_id, NEW.status, NEW.strength_value, NEW.strength_unknown,
     NEW.strength_unit, NEW.strength_basis, NEW.source, NEW.source_note))
  EXECUTE FUNCTION public._invalidate_label_precision();

-- Only label changes expire a check. The registry also logs unrelated edits and unchanged lookups.
CREATE OR REPLACE FUNCTION public._cmp_registration_label_version(p_registration text) RETURNS bigint
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $function$
  SELECT COALESCE(max((e.after_values->>'registration_version')::bigint), 0)
    FROM public.epa_registration_events e
   WHERE e.epa_registration = p_registration
     AND (e.before_values->>'label_url', e.before_values->>'label_accepted_on') IS DISTINCT FROM
         (e.after_values->>'label_url', e.after_values->>'label_accepted_on');
$function$;
REVOKE ALL ON FUNCTION public._cmp_registration_label_version(text)
  FROM PUBLIC, anon, authenticated, service_role, metabase_ro;

-- Keep the editor and the comparison on the same evidence. A package-specific registration
-- can attest to a parent-wide strength only if every active package carries that registration.
CREATE OR REPLACE FUNCTION public._cmp_precision_current(r public.product_parent_ingredients) RETURNS boolean
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $function$
  SELECT r.label_decimal_places IS NOT NULL AND EXISTS (
    SELECT FROM public.product_parents pp JOIN public.epa_registrations reg
      ON reg.epa_registration = r.label_precision_registration
    WHERE pp.id = r.parent_id AND reg.label_accepted_on IS NOT DISTINCT FROM r.label_precision_date
      AND reg.label_url IS NOT DISTINCT FROM r.label_precision_url
      AND r.label_precision_registration_version BETWEEN
          public._cmp_registration_label_version(reg.epa_registration) AND reg.registration_version
      AND (r.label_precision_registration = public._normalize_epa_registration(pp.generic_epa_registration)
        OR (public._normalize_epa_registration(pp.generic_epa_registration) IS NULL AND NOT EXISTS (
          SELECT FROM public.product_parent_members m JOIN public.products p ON p.id = m.product_id
           WHERE m.parent_id = pp.id AND p.is_active
             AND public._normalize_epa_registration(p.epa_registration) IS DISTINCT FROM r.label_precision_registration
        )))
  );
$function$;
REVOKE ALL ON FUNCTION public._cmp_precision_current(public.product_parent_ingredients)
  FROM PUBLIC, anon, authenticated, service_role, metabase_ro;

-- Include precision in the same preview, receipt and before/after chemistry history as the strength.
CREATE OR REPLACE FUNCTION public._parent_chemistry_values(p_parent_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $function$
  SELECT jsonb_build_object(
    'ingredients', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('row_id', r.id, 'ingredient_id', r.ingredient_id, 'name', a.name, 'cas', a.cas,
          'provisional', a.cas IS NULL, 'is_parent_form', a.is_parent_form,
          'canonical_ingredient_id', a.canonical_ingredient_id,
          'canonical_name', (SELECT c.name FROM public.active_ingredients c WHERE c.id = a.canonical_ingredient_id),
          'canonical_fraction', a.canonical_fraction,
          'strength_value', r.strength_value, 'strength_unknown', r.strength_unknown, 'strength_unit', r.strength_unit,
          'strength_basis', r.strength_basis, 'label_decimal_places', r.label_decimal_places,
          'label_precision_registration', r.label_precision_registration, 'label_precision_date', r.label_precision_date,
          'label_precision_registration_version', r.label_precision_registration_version,
          'label_precision_url', r.label_precision_url, 'label_precision_current', public._cmp_precision_current(r),
          'source', r.source, 'source_note', r.source_note, 'row_version', r.row_version)
        ORDER BY a.name, r.id)
        FROM public.product_parent_ingredients r JOIN public.active_ingredients a ON a.id = r.ingredient_id
       WHERE r.parent_id = p_parent_id AND r.status = 'active'), '[]'::jsonb),
    'modes_of_action', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('row_id', m.id, 'ingredient_id', m.ingredient_id, 'name', a.name,
          'scheme', m.scheme, 'group_code', m.group_code, 'source', m.source, 'row_version', m.row_version)
        ORDER BY a.name, m.scheme, m.group_code, m.id)
        FROM public.product_parent_modes_of_action m JOIN public.active_ingredients a ON a.id = m.ingredient_id
       WHERE m.parent_id = p_parent_id AND m.status = 'active'), '[]'::jsonb),
    'fertilizer', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('row_id', f.id, 'nutrient', f.nutrient, 'basis', f.basis, 'percent', f.percent,
          'percent_unknown', f.percent_unknown, 'source', f.source, 'source_note', f.source_note, 'row_version', f.row_version)
        ORDER BY f.nutrient, f.id)
        FROM public.product_parent_fertilizer_analysis f
       WHERE f.parent_id = p_parent_id AND f.status = 'active'), '[]'::jsonb));
$function$;

REVOKE ALL ON FUNCTION public._parent_chemistry_values(uuid) FROM PUBLIC, anon, authenticated, service_role, metabase_ro;

-- Keep the label edition checked at preview through the save. The first preview fingerprint
-- precedes the parent lock, so do not queue behind another editor of the registration.
CREATE OR REPLACE FUNCTION public._label_correction_fingerprint(p_parent_id uuid, p_corrections jsonb,
  p_epa_registration text, p_label_url text)
RETURNS text LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $function$
  SELECT md5(jsonb_build_array(public._chemistry_preview_fingerprint(p_parent_id, p_corrections),
    public._normalize_epa_registration(p_epa_registration), btrim(p_label_url),
    (SELECT jsonb_build_array(r.label_accepted_on, r.label_url, public._cmp_registration_label_version(r.epa_registration))
       FROM public.epa_registrations r
      WHERE r.epa_registration = public._normalize_epa_registration(p_epa_registration) FOR SHARE NOWAIT),
    COALESCE((SELECT jsonb_agg(jsonb_build_array(p.id, p.product_name, m.size_role, p.is_active, p.epa_registration)
                ORDER BY p.id)
               FROM public.product_parent_members m JOIN public.products p ON p.id = m.product_id
              WHERE m.parent_id = p_parent_id), '[]'::jsonb))::text);
$function$;
REVOKE ALL ON FUNCTION public._label_correction_fingerprint(uuid, jsonb, text, text)
  FROM PUBLIC, anon, authenticated, service_role, metabase_ro;

-- Both the preview fingerprint and idempotency receipt bind the entire corrections JSON.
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
          label_precision_registration = v_number, label_precision_date = v_label_date,
          label_precision_url = v_registration_url, label_precision_registration_version = v_registration_version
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
              CASE WHEN v_places IS NOT NULL THEN v_number END, CASE WHEN v_places IS NOT NULL THEN v_label_date END,
              CASE WHEN v_places IS NOT NULL THEN v_registration_url END,
              CASE WHEN v_places IS NOT NULL THEN v_registration_version END, v_actor, v_actor)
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

-- Comparison reads. Only the three authenticated entry points below may call these helpers.

CREATE OR REPLACE FUNCTION public._cmp_strengths(p_parent uuid)
RETURNS TABLE (acid_id uuid, acid_name text, strength numeric, precision_step numeric,
  forms text[], problem text, calculated boolean, strength_basis text, exceeds_density boolean, form_ids uuid[])
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  WITH source AS (
    SELECT COALESCE(i.canonical_ingredient_id, i.id) AS acid_id, COALESCE(a.name, i.name) AS acid_name,
           i.id AS form_id, i.name || CASE WHEN EXISTS (
             SELECT FROM public.active_ingredients other
              WHERE other.status = 'active' AND other.name_key = i.name_key AND other.id <> i.id
           ) THEN COALESCE(' (CAS ' || i.cas || ')', ' (CAS unavailable)') ELSE '' END AS form_name,
           r.strength_value, r.source,
           CASE WHEN public._cmp_precision_current(r) THEN r.label_decimal_places END AS label_decimal_places,
           r.strength_unit = 'pct_ww' AND pp.product_form = 'liquid' AS calculated,
           pp.product_form = 'liquid' AND sum(
             public._chemistry_form_mass(r.strength_value, r.strength_basis, r.ingredient_id)
             * CASE WHEN r.strength_unit = 'lb_per_gal' THEN 1 ELSE d.lb_per_gal * 0.01 END
           ) OVER () > d.lb_per_gal AS exceeds_density,
           CASE
             WHEN r.strength_unknown THEN 'Strength missing'
             WHEN i.canonical_ingredient_id IS NOT NULL AND
               (a.id IS NULL OR a.status <> 'active' OR a.canonical_ingredient_id IS NOT NULL) THEN 'Acid link missing'
             WHEN i.canonical_ingredient_id IS NOT NULL AND
               (i.canonical_fraction IS NULL OR i.fraction_basis IS DISTINCT FROM 'acid_equivalent') THEN 'Acid share unknown'
             WHEN r.strength_unit = 'pct_ww' AND pp.product_form = 'liquid' AND d.lb_per_gal IS NULL THEN 'Approved density missing'
             WHEN pp.product_form NOT IN ('liquid', 'dry') OR
               (pp.product_form = 'dry' AND r.strength_unit <> 'pct_ww') THEN 'Strength unit unavailable'
           END AS problem,
           CASE WHEN r.strength_unit = 'lb_per_gal' THEN 1
                WHEN pp.product_form = 'liquid' THEN d.lb_per_gal * 0.01
                ELSE 0.01 END *
           CASE WHEN r.strength_basis = 'active_ingredient' AND i.canonical_ingredient_id IS NOT NULL
                THEN i.canonical_fraction ELSE 1 END AS multiplier,
           CASE WHEN i.canonical_ingredient_id IS NOT NULL OR i.is_parent_form
                     OR r.strength_basis = 'acid_equivalent' THEN 'acid_equivalent'
                ELSE 'active_ingredient' END AS strength_basis
      FROM public.product_parent_ingredients r
      JOIN public.product_parents pp ON pp.id = r.parent_id
      JOIN public.active_ingredients i ON i.id = r.ingredient_id AND i.status = 'active'
      LEFT JOIN public.active_ingredients a ON a.id = i.canonical_ingredient_id
      CROSS JOIN LATERAL public._approved_parent_lb_per_gal(p_parent) d
     WHERE r.parent_id = p_parent AND r.status = 'active'
  )
  SELECT s.acid_id, min(s.acid_name),
         CASE WHEN bool_or(s.exceeds_density) THEN NULL WHEN count(s.problem) = 0 AND count(DISTINCT s.strength_basis) = 1
              THEN sum(s.strength_value * s.multiplier) END,
         CASE WHEN bool_or(s.exceeds_density) THEN NULL WHEN count(*) = 1 AND count(s.problem) = 0 AND bool_and(s.label_decimal_places IS NOT NULL AND s.source = 'label')
              THEN sum(s.multiplier * (('0.' || repeat('0', greatest(s.label_decimal_places - 1, 0)) || '1')::numeric)
                * CASE WHEN s.label_decimal_places = 0 THEN 10 ELSE 1 END) END,
         array_agg(s.form_name ORDER BY s.form_name),
         CASE WHEN bool_or(s.exceeds_density) THEN 'Ingredient weight exceeds approved density'
              WHEN count(DISTINCT s.strength_basis) > 1 THEN 'Incompatible strength bases'
              ELSE string_agg(DISTINCT s.problem, ', ' ORDER BY s.problem) END, bool_or(s.calculated),
         CASE WHEN bool_or(s.strength_basis = 'acid_equivalent') THEN 'acid_equivalent' ELSE 'active_ingredient' END,
         bool_or(s.exceeds_density), array_agg(s.form_id ORDER BY s.form_id)
    FROM source s GROUP BY s.acid_id;
$$;

CREATE OR REPLACE FUNCTION public._cmp_epa_identity_check(p_parent uuid, p_ingredients jsonb,
  OUT problem text, OUT manual_conflicts text[])
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  WITH RECURSIVE entries AS (
    SELECT e, ordinal
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_ingredients) = 'array'
                                    THEN p_ingredients ELSE '[]'::jsonb END)
           WITH ORDINALITY t(e, ordinal)
  ), identities AS (
    SELECT r.id, r.status, r.replaced_by_row_id, i.status AS ingredient_status,
           i.cas, i.name_key, COALESCE(i.canonical_ingredient_id, i.id) AS acid_id
      FROM public.product_parent_ingredients r
      JOIN public.active_ingredients i ON i.id = r.ingredient_id
     WHERE r.parent_id = p_parent
  ), matches AS (
    SELECT e.ordinal, i.id, i.status, i.ingredient_status, i.replaced_by_row_id, i.acid_id, ARRAY[i.id] AS path
      FROM entries e JOIN identities i ON CASE WHEN NULLIF(e.e->>'cas', '') IS NOT NULL
           THEN i.cas = e.e->>'cas' ELSE i.name_key = lower(regexp_replace(btrim(e.e->>'name'), '\s+', ' ', 'g')) END
     WHERE (NULLIF(e.e->>'cas', '') IS NOT NULL OR
       (SELECT count(*) FROM public.active_ingredients ai
         WHERE ai.status = 'active' AND ai.name_key = i.name_key) <= 1)
       AND (i.status = 'active' OR NOT EXISTS (
       SELECT 1 FROM identities a
        WHERE a.status = 'active' AND CASE WHEN NULLIF(e.e->>'cas', '') IS NOT NULL
            THEN a.cas = e.e->>'cas' ELSE a.name_key = lower(regexp_replace(btrim(e.e->>'name'), '\s+', ' ', 'g')) END
     ))
    UNION ALL
    SELECT m.ordinal, i.id, i.status, i.ingredient_status, i.replaced_by_row_id, i.acid_id, m.path || i.id
      FROM matches m JOIN identities i ON i.id = m.replaced_by_row_id AND i.acid_id = m.acid_id
     WHERE NOT i.id = ANY(m.path)
  ), checked AS (
    SELECT e.ordinal, e.e->>'name' AS name, count(DISTINCT m.id) AS match_count, min(m.id::text) AS matched_id
      FROM entries e LEFT JOIN matches m ON m.ordinal = e.ordinal AND m.status = 'active'
                   AND m.ingredient_status = 'active'
     GROUP BY e.ordinal, e.e
  ), verdict AS (
    SELECT count(*) AS count, count(DISTINCT matched_id) AS matched,
           string_agg(COALESCE(name, 'unknown identity'), ', ' ORDER BY name, ordinal)
             FILTER (WHERE match_count <> 1) AS problem
      FROM checked
  )
  SELECT CASE
    WHEN v.problem IS NOT NULL THEN 'Ingredient list not confirmed: missing or ambiguous ' || v.problem
    WHEN v.count = 0 OR v.count <> v.matched OR v.count <>
         (SELECT count(*) FROM identities WHERE status = 'active' AND ingredient_status = 'active')
      OR EXISTS (SELECT 1 FROM entries WHERE (NULLIF(e->>'conflict', '') NOT IN ('false', 'null') OR e->>'ambiguous' = 'true'))
      THEN 'Ingredient list not confirmed: inconsistent identities'
    -- The EPA writer reports changed percentages without replacing a populated value.
    WHEN EXISTS (
      SELECT FROM checked c JOIN entries e USING (ordinal)
      JOIN public.product_parent_ingredients r ON r.id = c.matched_id::uuid
      WHERE r.source = 'epa_lookup' AND jsonb_typeof(e.e->'strength') = 'number'
        AND (r.strength_unit IS DISTINCT FROM 'pct_ww' OR r.strength_basis IS DISTINCT FROM 'active_ingredient'
             OR to_jsonb(r.strength_value) IS DISTINCT FROM e.e->'strength')
    ) THEN 'EPA strength differs: check the printed label'
  END,
  -- Normalize the original EPA form and the saved form independently. A change
  -- from salt to acid can replace the ingredient row without changing the dose.
  ARRAY(
    SELECT DISTINCT format('%s (%s) · comparable amounts are %s manual vs %s EPA, both in %s %s',
      original.name, COALESCE('CAS ' || original.cas, 'ID ' || original.id),
      trim_scale(amount.entered), trim_scale(amount.epa),
      CASE WHEN r.strength_unit = 'pct_ww' THEN '% by weight' ELSE 'lb/gal' END,
      CASE WHEN original.canonical_ingredient_id IS NOT NULL OR i.canonical_ingredient_id IS NOT NULL
             OR r.strength_basis = 'acid_equivalent' THEN 'acid equivalent' ELSE 'active ingredient' END)
    FROM checked c JOIN entries e USING (ordinal)
    JOIN matches m ON m.ordinal = c.ordinal AND m.id = c.matched_id::uuid
    JOIN public.product_parent_ingredients initial ON initial.id = m.path[1]
    JOIN public.active_ingredients original ON original.id = initial.ingredient_id
    JOIN public.product_parent_ingredients r ON r.id = m.id
    JOIN public.active_ingredients i ON i.id = r.ingredient_id
    CROSS JOIN LATERAL public._approved_parent_lb_per_gal(p_parent) d
    CROSS JOIN LATERAL (
      SELECT r.strength_value * CASE
               WHEN r.strength_basis = 'acid_equivalent' OR i.canonical_ingredient_id IS NULL THEN 1
               WHEN i.fraction_basis = 'acid_equivalent' THEN i.canonical_fraction END AS entered,
             CASE WHEN jsonb_typeof(e.e->'strength') = 'number' THEN (e.e->>'strength')::numeric END
             * CASE WHEN r.strength_unit = 'pct_ww' THEN 1 WHEN r.strength_unit = 'lb_per_gal' THEN d.lb_per_gal * 0.01 END
             * CASE WHEN original.canonical_ingredient_id IS NULL THEN 1
                    WHEN original.fraction_basis = 'acid_equivalent' THEN original.canonical_fraction END AS epa
    ) amount
    WHERE r.source <> 'epa_lookup' AND public._cmp_precision_current(r) IS NOT TRUE
      AND NOT r.strength_unknown AND amount.entered <> amount.epa
    ORDER BY 1
  )
  FROM verdict v;
$$;

CREATE OR REPLACE FUNCTION public._cmp_epa_identity_problem(p_parent uuid, p_ingredients jsonb)
RETURNS text LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT problem FROM public._cmp_epa_identity_check(p_parent, p_ingredients);
$$;

-- A move can start before an EPA check but attach the size afterwards. The original
-- added_at and event dates use transaction time. Stamp the actual attachment under the parent lock.
ALTER TABLE public.product_parent_members ADD COLUMN IF NOT EXISTS cmp_verify_after timestamptz;

-- Legacy addition, move and correction dates cannot order an overlapping lookup. Unchanged sizes
-- retain their evidence. A recorded change with ambiguous timing requires a fresh check.
UPDATE public.product_parent_members m SET cmp_verify_after = clock_timestamp()
 WHERE m.cmp_verify_after IS NULL AND (
   EXISTS (
     SELECT FROM public.product_parent_events e WHERE e.parent_id = m.parent_id AND (
       (e.event_type IN ('size_added', 'size_moved') AND e.affected @> jsonb_build_array(jsonb_build_object('product_id', m.product_id)))
       OR (e.event_type = 'identity_corrected'
           AND public._normalize_epa_registration(e.before_values->>'generic_epa_registration') IS DISTINCT FROM
               public._normalize_epa_registration(e.after_values->>'generic_epa_registration'))
     )
   ) OR EXISTS (
     SELECT FROM public.product_change_history h WHERE h.product_id = m.product_id AND h.field_name = 'epa_registration'
       AND public._normalize_epa_registration(h.old_value) IS DISTINCT FROM public._normalize_epa_registration(h.new_value)
       -- An ungrouped edit before this family was created cannot invalidate that family's evidence.
       AND (h.parent_event_id IS NOT NULL OR h.changed_at >= m.added_at OR NOT EXISTS (
         SELECT FROM public.product_parent_events e WHERE e.parent_id = m.parent_id AND e.event_type = 'created'
           AND e.affected @> jsonb_build_array(jsonb_build_object('product_id', m.product_id))
       ))
   )
 );

CREATE OR REPLACE FUNCTION public._cmp_stamp_membership() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $function$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.parent_id IS DISTINCT FROM OLD.parent_id
     OR NEW.cmp_verify_after IS DISTINCT FROM OLD.cmp_verify_after THEN
    NEW.cmp_verify_after := clock_timestamp();
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public._cmp_stamp_membership() FROM PUBLIC, anon, authenticated, service_role, metabase_ro;
CREATE OR REPLACE TRIGGER cmp_stamp_membership
  BEFORE INSERT OR UPDATE OF parent_id, cmp_verify_after ON public.product_parent_members
  FOR EACH ROW EXECUTE FUNCTION public._cmp_stamp_membership();

-- Stamp the change under its writer's lock. An unchanged registration on a sibling
-- must not hide the family correction, and a reversal still needs new evidence.
CREATE OR REPLACE FUNCTION public._cmp_registration_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $function$
BEGIN
  IF TG_RELID = 'public.product_parents'::regclass THEN
    IF public._normalize_epa_registration(OLD.generic_epa_registration) IS DISTINCT FROM
       public._normalize_epa_registration(NEW.generic_epa_registration) THEN
      UPDATE public.product_parent_members SET cmp_verify_after = clock_timestamp() WHERE parent_id = NEW.id;
    END IF;
  ELSIF TG_RELID = 'public.products'::regclass THEN
    IF public._normalize_epa_registration(OLD.epa_registration) IS DISTINCT FROM
       public._normalize_epa_registration(NEW.epa_registration) THEN
      UPDATE public.product_parent_members SET cmp_verify_after = clock_timestamp() WHERE product_id = NEW.id;
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;
ALTER FUNCTION public._cmp_registration_changed() OWNER TO postgres;
REVOKE ALL ON FUNCTION public._cmp_registration_changed() FROM PUBLIC, anon, authenticated, service_role, metabase_ro;
CREATE OR REPLACE TRIGGER cmp_family_registration_changed
  AFTER UPDATE OF generic_epa_registration ON public.product_parents
  FOR EACH ROW WHEN (OLD.generic_epa_registration IS DISTINCT FROM NEW.generic_epa_registration)
  EXECUTE FUNCTION public._cmp_registration_changed();
CREATE OR REPLACE TRIGGER cmp_size_registration_changed
  AFTER UPDATE OF epa_registration ON public.products
  FOR EACH ROW WHEN (OLD.epa_registration IS DISTINCT FROM NEW.epa_registration)
  EXECUTE FUNCTION public._cmp_registration_changed();

CREATE OR REPLACE FUNCTION public._cmp_epa_check(p_parent uuid, p_product uuid,
  OUT problem text, OUT manual_warning text)
LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE
  v_size text;
  v_parent text;
  v_number text;
  v_added timestamptz;
  v_proposal public.epa_chemistry_proposals%ROWTYPE;
  v_verified boolean := false;
  v_problem text;
  v_requested timestamptz;
  v_conflicts text[] := '{}';
  v_current text[];
BEGIN
  SELECT public._normalize_epa_registration(p.epa_registration),
         public._normalize_epa_registration(pp.generic_epa_registration),
         -- Existing memberships retain their original boundary. New checks must start strictly after attachment.
         COALESCE(m.cmp_verify_after + interval '1 microsecond', m.added_at)
    INTO v_size, v_parent, v_added
    FROM public.product_parent_members m JOIN public.products p ON p.id = m.product_id
    JOIN public.product_parents pp ON pp.id = m.parent_id
   WHERE m.parent_id = p_parent AND m.product_id = p_product;
  v_number := COALESCE(v_size, v_parent);
  IF v_number IS NULL OR (v_parent IS NOT NULL AND v_size IS NOT NULL AND v_parent <> v_size) THEN
    problem := 'Ingredient list not confirmed: current package registration unavailable or conflicts with parent'; RETURN;
  END IF;

  FOR v_proposal IN
  SELECT DISTINCT ON (c.link_kind) c.*
    FROM public.epa_chemistry_proposals c JOIN public.epa_lookups l ON l.id = c.lookup_id
   WHERE c.parent_id = p_parent AND c.epa_registration = v_number AND c.status = 'committed'
     AND l.status = 'recorded'
     AND ((c.link_kind = 'parent' AND c.link_id = p_parent AND v_parent = v_number)
       OR (c.link_kind = 'size' AND c.link_id = p_product AND v_size = v_number AND l.requested_at >= v_added))
     AND public._epa_link_carries(p_parent, v_number, c.link_kind, c.link_id)
   ORDER BY c.link_kind, l.requested_at DESC, l.id DESC
  LOOP
    SELECT requested_at INTO v_requested FROM public.epa_lookups WHERE id = v_proposal.lookup_id;
    -- Check parent conflicts even when the size joined after that lookup. Only evidence
    -- for the current membership can qualify the package.
    v_verified := v_verified OR v_requested >= v_added;

    IF EXISTS (
      SELECT 1 FROM public.epa_lookup_failures f JOIN public.epa_lookups l ON l.id = f.lookup_id
       WHERE f.epa_registration = v_number AND f.reason = 'transferred' AND l.requested_at > v_requested
    ) THEN
      problem := 'Ingredient list not confirmed: registration transferred after verification'; RETURN;
    END IF;

    SELECT check_result.problem, check_result.manual_conflicts INTO problem, v_current
      FROM public._cmp_epa_identity_check(p_parent, v_proposal.epa_input->'ingredients') check_result;
    IF problem IS NOT NULL THEN RETURN; END IF;
    v_conflicts := v_conflicts || v_current;
  END LOOP;

  -- Rejecting or superseding a proposal does not confirm the older ingredient list.
  SELECT public._cmp_epa_identity_problem(p_parent, c.epa_input->'ingredients') INTO v_problem
    FROM public.epa_chemistry_proposals c JOIN public.epa_lookups l ON l.id = c.lookup_id
     WHERE c.parent_id = p_parent AND c.epa_registration = v_number
       AND (c.link_kind = 'parent' OR l.requested_at >= v_added)
       AND c.status IN ('proposed','held','rejected','superseded')
       AND ((c.link_kind = 'parent' AND c.link_id = p_parent AND v_parent = v_number)
         OR (c.link_kind = 'size' AND c.link_id = p_product AND v_size = v_number))
       AND ((c.status = 'held' AND c.hold_reason IS DISTINCT FROM 'chemistry_changed')
         OR public._cmp_epa_identity_problem(p_parent, c.epa_input->'ingredients') IS NOT NULL)
       AND NOT EXISTS (
         SELECT FROM public.epa_chemistry_proposals resolved JOIN public.epa_lookups lr ON lr.id = resolved.lookup_id
         WHERE resolved.parent_id = p_parent AND resolved.epa_registration = v_number
           AND resolved.link_kind = c.link_kind AND resolved.link_id = c.link_id
           AND resolved.status = 'committed' AND lr.status = 'recorded' AND lr.requested_at > l.requested_at
       )
   ORDER BY l.requested_at DESC, l.id DESC LIMIT 1;
  IF FOUND THEN
    problem := concat_ws(' — ', 'Ingredient list not confirmed: newer EPA evidence unresolved', v_problem); RETURN;
  END IF;
  IF NOT v_verified THEN
    problem := 'Ingredient list not confirmed: verification required for this registration and package'; RETURN;
  END IF;
  SELECT string_agg(DISTINCT detail, ', ' ORDER BY detail) INTO manual_warning FROM unnest(v_conflicts) detail;
END;
$$;

CREATE OR REPLACE FUNCTION public._cmp_epa_problem(p_parent uuid, p_product uuid)
RETURNS text LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT problem FROM public._cmp_epa_check(p_parent, p_product);
$$;

CREATE OR REPLACE FUNCTION public._cmp_manual_warning(p_option text, p_size jsonb, p_warning text)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path = public, pg_temp AS $$
  SELECT format('Manual strength differs from EPA for %s %s · %s. Any figures shown use the manual strength and are provisional. Ask an admin to check the label.',
    p_option, p_size->>'product_name', p_warning);
$$;

CREATE OR REPLACE FUNCTION public._cmp_size(p_product uuid, p_saved_parent uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT jsonb_build_object('parent_id', COALESCE(p_saved_parent, pp.id), 'parent_name', pp.name,
    'product_id', p.id, 'product_name', p.product_name, 'unit', COALESCE(NULLIF(btrim(p.inventory_unit), ''), p.unit_size),
    'container_size', p.container_size, 'container_unit', p.container_unit)
  FROM public.products p
  LEFT JOIN public.product_parent_members m ON m.product_id = p.id
  LEFT JOIN public.product_parents pp ON pp.id = COALESCE(p_saved_parent, m.parent_id)
  WHERE p.id = p_product;
$$;

CREATE OR REPLACE FUNCTION public._cmp_generic_problem(p_product uuid, p_ignore_withdrawal boolean DEFAULT false)
RETURNS text LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT CASE WHEN p.id IS NULL OR p.is_active IS NOT TRUE THEN 'Product is inactive or missing'
    WHEN pp.id IS NULL OR pp.is_active IS NOT TRUE THEN 'Product has no active parent'
    WHEN p_ignore_withdrawal IS NOT TRUE AND g.enabled IS NOT TRUE THEN 'Parent is not a reviewed generic'
    ELSE public._cmp_epa_problem(pp.id, p.id) END
  FROM (SELECT 1) one LEFT JOIN public.products p ON p.id = p_product
  LEFT JOIN public.product_parent_members m ON m.product_id = p.id
  LEFT JOIN public.product_parents pp ON pp.id = m.parent_id
  LEFT JOIN public.cmp_generic_parents g ON g.parent_id = pp.id;
$$;

CREATE OR REPLACE FUNCTION public._cmp_sold_factor(p_product uuid, p_form text, p_unit text)
RETURNS numeric LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT CASE WHEN p_form = 'liquid' THEN
           CASE WHEN lower(btrim(p_unit)) IN ('gal', 'gallon', 'gallons', 'qt', 'quart', 'quarts',
                    'pt', 'pint', 'pints', 'oz', 'fl oz', 'floz', 'fl_oz')
                THEN public._unit_factor_oz(p_unit, 'liquid') * 0.0078125 END
         WHEN p_form = 'dry' THEN
           CASE WHEN lower(btrim(p_unit)) IN ('lb', 'lbs', 'pound', 'pounds', 'oz', 'dry oz', 'dry_oz', 'ton', 'cwt')
                  THEN public._unit_factor_oz(p_unit, 'dry') * 0.0625
                WHEN public._weight_unit_factors()->'factors'->lower(btrim(p_unit))->>'kind' = 'count' THEN
                  (SELECT net_lb FROM public.product_size_net_weight_values
                   WHERE product_id = p_product AND review_state = 'approved')
           END
         END;
$$;

CREATE OR REPLACE FUNCTION public._cmp_reference_unit_problem(p_product uuid)
RETURNS text LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT CASE WHEN public._cmp_sold_factor(p.id, pp.product_form,
    COALESCE(NULLIF(btrim(p.inventory_unit), ''), p.unit_size)) > 0 THEN NULL ELSE 'Unsupported inventory unit' END
    FROM public.products p JOIN public.product_parent_members m ON m.product_id = p.id
    JOIN public.product_parents pp ON pp.id = m.parent_id
   WHERE p.id = p_product;
$$;

CREATE OR REPLACE FUNCTION public._cmp_reference_problem_with_status(p_acid uuid, p_product uuid, p_ignore_withdrawal boolean)
RETURNS text LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE
  v_parent uuid;
  v_count integer;
  v_strength record;
  v_problem text;
BEGIN
  v_problem := public._cmp_generic_problem(p_product, p_ignore_withdrawal);
  IF v_problem IS NOT NULL THEN RETURN v_problem; END IF;
  SELECT parent_id INTO v_parent FROM public.product_parent_members WHERE product_id = p_product;
  SELECT count(*) INTO v_count
    FROM public.product_parent_ingredients r JOIN public.active_ingredients i ON i.id = r.ingredient_id
   WHERE r.parent_id = v_parent AND r.status = 'active' AND i.status = 'active';
  IF v_count <> 1 THEN RETURN 'Reference must have exactly one active ingredient'; END IF;
  SELECT * INTO v_strength FROM public._cmp_strengths(v_parent) WHERE acid_id = p_acid;
  IF NOT FOUND THEN RETURN 'Reference is for a different chemical'; END IF;
  RETURN COALESCE(v_strength.problem, public._cmp_reference_unit_problem(p_product));
END;
$$;

CREATE OR REPLACE FUNCTION public._cmp_reference_problem(p_acid uuid, p_product uuid)
RETURNS text LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT public._cmp_reference_problem_with_status(p_acid, p_product, false);
$$;

CREATE OR REPLACE FUNCTION public._cmp_same_strength(p_a numeric, p_a_step numeric, p_b numeric, p_b_step numeric)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
  -- Compare on the coarsest verified normalized scale. A positive tie rounds up.
  SELECT COALESCE(p_a = p_b OR (
      p_a_step IS NOT NULL AND p_b_step IS NOT NULL AND
      CASE WHEN p_a_step = p_b_step THEN abs(p_b - p_a) * 2 < p_a_step
           WHEN p_a_step > p_b_step
           THEN (p_b - p_a) * 2 >= -p_a_step AND (p_b - p_a) * 2 < p_a_step
           ELSE (p_a - p_b) * 2 >= -p_b_step AND (p_a - p_b) * 2 < p_b_step END
    ), false);
$$;

CREATE OR REPLACE FUNCTION public._cmp_chemistry(p_parent uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s.acid_id), '[]'::jsonb) FROM public._cmp_strengths(p_parent) s;
$$;

CREATE OR REPLACE FUNCTION public._cmp_match(p_brand jsonb, p_copy jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
  SELECT jsonb_array_length(p_brand) > 0 AND NOT EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(p_brand) b(acid_id uuid, strength numeric, precision_step numeric, strength_basis text)
    FULL JOIN jsonb_to_recordset(p_copy) c(acid_id uuid, strength numeric, precision_step numeric, strength_basis text) USING (acid_id)
    WHERE b.strength_basis IS DISTINCT FROM c.strength_basis
       OR NOT public._cmp_same_strength(b.strength, b.precision_step, c.strength, c.precision_step)
  );
$$;

CREATE OR REPLACE FUNCTION public._cmp_copy_problem_with_status(p_brand uuid, p_product uuid, p_ignore_withdrawal boolean)
RETURNS text LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE
  v_parent uuid;
  v_problem text;
  v_brand_chemistry jsonb;
BEGIN
  SELECT parent_id INTO v_parent FROM public.product_parent_members WHERE product_id = p_product;
  IF v_parent = p_brand THEN RETURN 'Same parent cannot be its own copy'; END IF;
  v_problem := public._cmp_generic_problem(p_product, p_ignore_withdrawal);
  IF v_problem IS NOT NULL THEN RETURN v_problem; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.product_parents b JOIN public.product_parents c ON c.id = v_parent
    WHERE b.id = p_brand AND b.is_active AND b.product_form = c.product_form AND b.product_form IN ('liquid', 'dry')
  ) THEN RETURN 'Copy physical basis differs or brand parent is unavailable'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.product_parent_members m JOIN public.products s ON s.id = m.product_id
    WHERE m.parent_id = p_brand AND s.is_active AND public._cmp_epa_problem(p_brand, s.id) IS NULL
  ) THEN RETURN 'Brand ingredient list not confirmed'; END IF;
  v_brand_chemistry := public._cmp_chemistry(p_brand);
  IF NOT public._cmp_match(v_brand_chemistry, public._cmp_chemistry(v_parent)) THEN
    RETURN 'Copy chemicals or strengths differ';
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public._cmp_copy_problem(p_brand uuid, p_product uuid)
RETURNS text LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT public._cmp_copy_problem_with_status(p_brand, p_product, false);
$$;

CREATE OR REPLACE FUNCTION public._cmp_impact(p_parent uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT jsonb_build_object(
    'references', COALESCE((SELECT jsonb_agg(jsonb_build_object('acid_ingredient_id', r.acid_ingredient_id,
      'picked_parent_id', r.picked_parent_id, 'current_parent_id', m.parent_id,
      'product_id', r.product_id, 'row_version', r.row_version, 'eligible', v.problem IS NULL,
      'problem', v.problem) ORDER BY r.acid_ingredient_id)
      FROM public.cmp_reference_generics r
      LEFT JOIN public.product_parent_members m ON m.product_id = r.product_id
      CROSS JOIN LATERAL (SELECT CASE WHEN m.parent_id IS DISTINCT FROM r.picked_parent_id
        THEN 'Saved size moved to another parent' ELSE public._cmp_reference_problem_with_status(r.acid_ingredient_id, r.product_id, true) END AS problem) v
      WHERE r.product_id IS NOT NULL AND (r.picked_parent_id = p_parent OR m.parent_id = p_parent)), '[]'::jsonb),
    'copies', COALESCE((SELECT jsonb_agg(jsonb_build_object('brand_parent_id', c.brand_parent_id,
      'picked_parent_id', c.picked_parent_id, 'current_parent_id', m.parent_id,
      'product_id', c.product_id, 'row_version', c.row_version, 'eligible', v.problem IS NULL,
      'problem', v.problem) ORDER BY c.brand_parent_id)
      FROM public.cmp_copy_overrides c
      LEFT JOIN public.product_parent_members m ON m.product_id = c.product_id
      CROSS JOIN LATERAL (SELECT CASE WHEN m.parent_id IS DISTINCT FROM c.picked_parent_id
        THEN 'Saved size moved to another parent' ELSE public._cmp_copy_problem_with_status(c.brand_parent_id, c.product_id, true) END AS problem) v
      WHERE c.mode = 'selected' AND c.product_id IS NOT NULL
        AND (c.picked_parent_id = p_parent OR m.parent_id = p_parent)), '[]'::jsonb));
$$;

-- Keep rational cents and quantities exact even when the quotient never terminates.
CREATE OR REPLACE FUNCTION public._cmp_fraction(p_num numeric, p_den numeric)
RETURNS numeric[] LANGUAGE sql IMMUTABLE STRICT SET search_path = public, pg_temp AS $$
  WITH whole AS (
    SELECT p_num * power(10::numeric, greatest(scale(p_num), scale(p_den))) AS n,
           p_den * power(10::numeric, greatest(scale(p_num), scale(p_den))) AS d
    WHERE p_den > 0
  )
  SELECT ARRAY[div(n, gcd(n,d)), div(d, gcd(n,d))] FROM whole;
$$;

CREATE OR REPLACE FUNCTION public._cmp_ratio(p_fraction numeric[])
RETURNS jsonb LANGUAGE sql IMMUTABLE STRICT SET search_path = public, pg_temp AS $$
  SELECT jsonb_build_object('numerator', p_fraction[1]::text, 'denominator', p_fraction[2]::text);
$$;

CREATE OR REPLACE FUNCTION public._cmp_sum(p_left numeric[], p_right numeric[], p_sign numeric DEFAULT 1)
RETURNS numeric[] LANGUAGE sql IMMUTABLE STRICT SET search_path = public, pg_temp AS $$
  SELECT public._cmp_fraction(p_left[1] * p_right[2] + p_sign * p_right[1] * p_left[2], p_left[2] * p_right[2]);
$$;

CREATE OR REPLACE FUNCTION public._cmp_percent(p_num numeric[], p_den numeric[])
RETURNS jsonb LANGUAGE sql IMMUTABLE STRICT SET search_path = public, pg_temp AS $$
  SELECT public._cmp_ratio(public._cmp_fraction(100 * p_num[1] * p_den[2], p_num[2] * p_den[1]));
$$;

CREATE OR REPLACE FUNCTION public._cmp_catalog_money(p_product uuid, p_field int)
RETURNS TABLE (cents numeric, reason text, price_date date)
LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE
  v_value numeric;
  v_current bigint;
  v_history record;
  v_date date;
BEGIN
  SELECT CASE p_field WHEN 0 THEN current_cost WHEN 1 THEN tier1_price WHEN 2 THEN tier2_price WHEN 3 THEN tier3_price END,
         pricing_version
    INTO v_value, v_current FROM public.products WHERE id = p_product;
  IF v_value IS NULL THEN RETURN QUERY SELECT NULL::numeric, 'Missing'::text, NULL::date; RETURN; END IF;
  IF NOT (v_value > '-Infinity'::numeric AND v_value < 'Infinity'::numeric)
     OR abs(v_value) >= 1e10 OR v_value <> round(v_value, 2) THEN
    RETURN QUERY SELECT NULL::numeric, 'Invalid money'::text, NULL::date; RETURN;
  END IF;
  IF v_value < 0 THEN RETURN QUERY SELECT NULL::numeric, 'Negative value'::text, NULL::date; RETURN; END IF;

  SELECT facts.before_value, facts.after_value, h.changed_at, h.new_pricing_version, h.old_pricing_version, h.change_source,
         max(h.changed_at) FILTER (WHERE h.change_source = 'legacy_frontend'
            OR h.new_pricing_version IS NULL OR h.old_pricing_version IS NULL) OVER () AS legacy_at
    INTO v_history
    FROM public.cost_history h
    CROSS JOIN LATERAL (SELECT
      CASE p_field WHEN 0 THEN h.old_cost WHEN 1 THEN h.old_tier1_price WHEN 2 THEN h.old_tier2_price WHEN 3 THEN h.old_tier3_price END AS before_value,
      CASE p_field WHEN 0 THEN h.new_cost WHEN 1 THEN h.new_tier1_price WHEN 2 THEN h.new_tier2_price WHEN 3 THEN h.new_tier3_price END AS after_value) facts
    WHERE h.product_id = p_product AND h.change_source IS DISTINCT FROM 'starting_snapshot'
      AND facts.before_value IS DISTINCT FROM facts.after_value
    -- Governed revisions establish order even when a batch shares a timestamp.
    ORDER BY h.new_pricing_version DESC NULLS LAST, h.changed_at DESC, h.id DESC LIMIT 1;

  IF p_field <> 0 AND v_history.after_value = v_value
     AND (v_history.legacy_at IS NULL OR v_history.legacy_at <= v_history.changed_at) THEN
    v_date := (v_history.changed_at AT TIME ZONE 'America/Chicago')::date;
  END IF;
  IF v_value = 0 THEN
    IF v_history.after_value IS DISTINCT FROM 0 OR v_history.change_source IS NULL
       OR v_history.change_source = 'legacy_frontend' OR v_history.new_pricing_version IS NULL
       OR v_history.old_pricing_version IS DISTINCT FROM v_history.new_pricing_version - 1
       OR v_history.new_pricing_version < 2 OR v_history.new_pricing_version > v_current
       OR v_history.legacy_at >= v_history.changed_at
       -- Historical costs can predate the catalog cents constraint. Reject the row, never round it.
       OR (v_history.before_value IS NOT NULL AND (v_history.before_value < 0 OR v_history.before_value >= 1e10
            OR v_history.before_value <> round(v_history.before_value, 2))) THEN
      RETURN QUERY SELECT NULL::numeric, 'Zero has no current verified pricing change'::text, NULL::date; RETURN;
    END IF;
    -- Count the entire revision before checking its values, including the change that established zero.
    IF (SELECT count(*) FROM (
      SELECT h.new_pricing_version FROM public.cost_history h
       WHERE h.product_id = p_product AND h.new_pricing_version BETWEEN v_history.new_pricing_version AND v_current
         AND h.change_source IS DISTINCT FROM 'starting_snapshot'
       GROUP BY h.new_pricing_version
       HAVING count(*) = 1 AND bool_and(
         h.old_pricing_version = h.new_pricing_version - 1 AND h.change_source <> 'legacy_frontend'
         AND (h.new_pricing_version = v_history.new_pricing_version OR CASE p_field
           WHEN 0 THEN h.old_cost = 0 AND h.new_cost = 0
           WHEN 1 THEN h.old_tier1_price = 0 AND h.new_tier1_price = 0
           WHEN 2 THEN h.old_tier2_price = 0 AND h.new_tier2_price = 0
           WHEN 3 THEN h.old_tier3_price = 0 AND h.new_tier3_price = 0 END))
    ) verified) <> v_current - v_history.new_pricing_version + 1 THEN
      RETURN QUERY SELECT NULL::numeric, 'Zero has no current verified pricing change'::text, NULL::date; RETURN;
    END IF;
  END IF;
  RETURN QUERY SELECT trim_scale(v_value * 100), NULL::text, v_date;
END;
$$;

CREATE OR REPLACE FUNCTION public._cmp_program(
  p_product jsonb, p_revenue numeric[], p_cost numeric[], p_rate numeric[],
  p_baseline_revenue numeric[], p_baseline_cost numeric[],
  p_price_reason text, p_cost_reason text, p_date date, p_admin boolean
) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SET search_path = public, pg_temp AS $$
DECLARE
  v_savings numeric[] := public._cmp_sum(p_baseline_revenue, p_revenue, -1);
  v_profit numeric[];
  v_base_profit numeric[];
  v_margin jsonb;
  v_base_margin jsonb;
  v_result jsonb;
BEGIN
  v_result := jsonb_build_object(
    'product', p_product,
    'price_per_acre', public._cmp_ratio(p_revenue),
    'price_per_equivalent_unit', public._cmp_ratio(public._cmp_fraction(p_revenue[1] * p_rate[2], p_revenue[2] * p_rate[1])),
    'price_reason', p_price_reason,
    'savings', public._cmp_ratio(v_savings), 'savings_percent', public._cmp_percent(v_savings, p_baseline_revenue)
  );
  IF NOT p_admin THEN RETURN v_result; END IF;
  v_profit := public._cmp_sum(p_revenue, p_cost, -1);
  v_base_profit := public._cmp_sum(p_baseline_revenue, p_baseline_cost, -1);
  v_margin := public._cmp_percent(v_profit, p_revenue);
  v_base_margin := public._cmp_percent(v_base_profit, p_baseline_revenue);
  RETURN v_result || jsonb_build_object(
    'price_date', p_date,
    'cost_per_acre', public._cmp_ratio(p_cost),
    'cost_per_equivalent_unit', public._cmp_ratio(public._cmp_fraction(p_cost[1] * p_rate[2], p_cost[2] * p_rate[1])),
    'cost_reason', p_cost_reason, 'cost_savings', public._cmp_ratio(public._cmp_sum(p_baseline_cost, p_cost, -1)),
    'cost_savings_percent', public._cmp_percent(public._cmp_sum(p_baseline_cost, p_cost, -1), p_baseline_cost),
    'profit_per_acre', public._cmp_ratio(v_profit), 'profit_difference', public._cmp_ratio(public._cmp_sum(v_profit, v_base_profit, -1)),
    'margin', v_margin, 'margin_gap', public._cmp_ratio(public._cmp_sum(
      ARRAY[(v_margin->>'numerator')::numeric, (v_margin->>'denominator')::numeric],
      ARRAY[(v_base_margin->>'numerator')::numeric, (v_base_margin->>'denominator')::numeric], -1))
  );
END;
$$;

CREATE OR REPLACE FUNCTION public._cmp_price_for_size(p_size jsonb, p_form text, p_quantity numeric[], p_field int)
RETURNS TABLE (amount numeric[], reason text, price_date date)
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT public._cmp_fraction(money.cents * p_quantity[1], unit.factor * p_quantity[2]),
         COALESCE(money.reason, CASE WHEN unit.factor IS NULL THEN 'Unsupported inventory unit'
           WHEN p_quantity IS NULL THEN 'Comparison rate or eligible chemistry missing' END), money.price_date
  FROM public._cmp_catalog_money((p_size->>'product_id')::uuid, p_field) money
  CROSS JOIN LATERAL (SELECT public._cmp_sold_factor((p_size->>'product_id')::uuid, p_form, p_size->>'unit') AS factor) unit;
$$;

CREATE OR REPLACE FUNCTION public._cmp_groups(p_parent uuid)
RETURNS text[] LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  WITH forms AS (
    SELECT i.id, COALESCE(i.canonical_ingredient_id, i.id) AS acid
    FROM public.product_parent_ingredients r JOIN public.active_ingredients i ON i.id = r.ingredient_id
    WHERE r.parent_id = p_parent AND r.status = 'active' AND i.status = 'active'
  ), groups AS (
    SELECT m.scheme, public._moa_group_code_key(m.group_code) AS group_code FROM public.active_ingredient_modes_of_action m
    WHERE m.status = 'active' AND EXISTS (SELECT 1 FROM forms f WHERE m.ingredient_id IN (f.id, f.acid))
    UNION
    SELECT m.scheme, public._moa_group_code_key(m.group_code) AS group_code FROM public.product_parent_modes_of_action m
    WHERE m.parent_id = p_parent AND m.status = 'active'
      AND EXISTS (SELECT 1 FROM forms f WHERE m.ingredient_id IN (f.id, f.acid))
  )
  SELECT ARRAY(SELECT scheme || ':' || group_code FROM groups ORDER BY scheme, group_code);
$$;

CREATE OR REPLACE FUNCTION public._cmp_catalog(p_ids uuid[], p_category text)
RETURNS TABLE (parent_id uuid, parent_name text, category text, form text, formulation text, safener text,
  active_count bigint, evidence_count integer, chemistry jsonb, chemicals jsonb, groups text[],
  sizes jsonb, parent_is_generic boolean, component_unit text)
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT pp.id, pp.name, pp.category, pp.product_form, pp.formulation_type, pp.safener,
         active.n, evidence.n, chemistry.data,
         COALESCE((SELECT jsonb_agg(jsonb_build_object('id', c->'acid_id', 'name', c->'acid_name')
                  ORDER BY c->>'acid_name', c->>'acid_id') FROM jsonb_array_elements(chemistry.data) c), '[]'::jsonb),
         public._cmp_groups(pp.id), size_options.data, COALESCE(g.enabled, false),
         CASE WHEN pp.product_form = 'dry' THEN 'lb' ELSE
           COALESCE((SELECT r.unit FROM public.product_rates r WHERE r.parent_id = pp.id
                      AND r.status = 'approved' AND r.is_quoting_default AND r.basis_confirmed
                      AND r.basis = 'per_acre' AND r.unit IN ('gal', 'qt', 'pt', 'fl_oz')),
                   'fl_oz') END
    FROM public.product_parents pp
    LEFT JOIN public.cmp_generic_parents g ON g.parent_id = pp.id
    CROSS JOIN LATERAL (SELECT public._cmp_chemistry(pp.id) AS data OFFSET 0) chemistry
    CROSS JOIN LATERAL (
      SELECT count(*) AS n FROM public.product_parent_ingredients r JOIN public.active_ingredients i ON i.id = r.ingredient_id
      WHERE r.parent_id = pp.id AND r.status = 'active' AND i.status = 'active'
    ) active
    CROSS JOIN LATERAL (
      SELECT COALESCE(max(jsonb_array_length(c.epa_input->'ingredients')), 0) AS n
      FROM public.epa_chemistry_proposals c
      WHERE c.parent_id = pp.id AND jsonb_typeof(c.epa_input->'ingredients') = 'array'
        AND c.link_kind IN ('parent', 'size')
        -- Historical counts establish visibility only. Never use them to qualify a route.
    ) evidence
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(public._cmp_size(p.id) ||
        jsonb_build_object('epa_problem', evidence.problem, 'manual_warning', evidence.manual_warning)
        ORDER BY p.id) AS data
      FROM public.product_parent_members m JOIN public.products p ON p.id = m.product_id
      CROSS JOIN LATERAL public._cmp_epa_check(pp.id, p.id) evidence
      WHERE m.parent_id = pp.id AND p.is_active
    ) size_options
    WHERE pp.is_active AND size_options.data IS NOT NULL
      AND ((p_ids IS NULL AND p_category IS NULL) OR pp.id = ANY(p_ids) OR pp.category = p_category OR g.enabled);
$$;

CREATE OR REPLACE FUNCTION public._cmp_copy_candidates(p_parent uuid, p_form text, p_chem jsonb, p_candidates jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
  SELECT COALESCE(jsonb_agg(c->'size' ORDER BY c->'size'->>'product_id'), '[]'::jsonb)
  FROM jsonb_array_elements(p_candidates) c
  WHERE c->'size'->>'parent_id' <> p_parent::text AND c->>'form' = p_form
    AND p_form IN ('liquid', 'dry') AND public._cmp_match(p_chem, c->'chemistry');
$$;

CREATE OR REPLACE FUNCTION public._cmp_snapshot(p_ids uuid[] DEFAULT NULL, p_category text DEFAULT NULL)
RETURNS TABLE (catalog jsonb, generics jsonb)
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  WITH parents AS MATERIALIZED (SELECT * FROM public._cmp_catalog(p_ids,p_category))
  SELECT COALESCE((SELECT jsonb_agg(to_jsonb(p) ORDER BY p.parent_id) FROM parents p), '[]'::jsonb),
         COALESCE((SELECT jsonb_agg(jsonb_build_object('size', s - 'epa_problem' - 'manual_warning',
                  'manual_warning', s->>'manual_warning',
                  'form', p.form, 'formulation', p.formulation, 'safener', p.safener, 'component_unit', p.component_unit,
                  'active_count', p.active_count, 'chemistry', p.chemistry,
                  'reference_problem', CASE WHEN p.active_count = 1 THEN public._cmp_reference_unit_problem((s->>'product_id')::uuid) END)
                  ORDER BY s->>'product_id')
         FROM parents p CROSS JOIN LATERAL jsonb_array_elements(p.sizes) s
         WHERE p.parent_is_generic AND s->>'epa_problem' IS NULL AND p.active_count > 0
           AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p.chemistry) c WHERE c->>'problem' IS NOT NULL)), '[]'::jsonb);
$$;

CREATE OR REPLACE FUNCTION public._cmp_brand_options(p_catalog jsonb, p_generics jsonb)
RETURNS TABLE (brand jsonb, candidates jsonb) LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT p, c.inspected
    FROM jsonb_array_elements(p_catalog) p
    CROSS JOIN LATERAL (
      SELECT CASE WHEN (p->>'active_count')::int > 0
            AND EXISTS (SELECT 1 FROM jsonb_array_elements(p->'sizes') s WHERE s->>'epa_problem' IS NULL)
        THEN public._cmp_copy_candidates((p->>'parent_id')::uuid, p->>'form', p->'chemistry', p_generics)
        ELSE '[]'::jsonb END AS inspected OFFSET 0
    ) c
    WHERE (p->>'active_count')::int <> 1 OR jsonb_array_length(c.inspected) > 0
      OR ((p->>'evidence_count')::int > 1 AND EXISTS (
        SELECT FROM jsonb_array_elements(p->'sizes') s WHERE s->>'epa_problem' IS NOT NULL))
      OR EXISTS (SELECT 1 FROM public.cmp_copy_overrides o WHERE o.brand_parent_id::text = p->>'parent_id' AND o.mode <> 'automatic');
$$;

CREATE OR REPLACE FUNCTION public.list_cmp_options()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_catalog jsonb;
  v_generics jsonb;
  v_result jsonb;
BEGIN
  PERFORM public._cmp_authorize(false);
  SELECT catalog, generics INTO v_catalog, v_generics FROM public._cmp_snapshot();
  WITH brands AS MATERIALIZED (SELECT brand FROM public._cmp_brand_options(v_catalog, v_generics)),
  chemicals AS (
    SELECT DISTINCT c FROM brands CROSS JOIN LATERAL jsonb_array_elements(brand->'chemicals') c
  ), groups AS (
    SELECT DISTINCT g FROM brands CROSS JOIN LATERAL jsonb_array_elements_text(brand->'groups') g
  )
  SELECT jsonb_build_object(
    'brands', COALESCE((SELECT jsonb_agg(jsonb_build_object('parent_id', brand->'parent_id',
      'parent_name', brand->'parent_name', 'category', brand->'category',
      'can_build', (brand->>'active_count')::int >= 2,
      'chemicals', brand->'chemicals', 'groups', brand->'groups',
      'sizes', (SELECT jsonb_agg(s - 'epa_problem' - 'manual_warning' ORDER BY s->>'product_id') FROM jsonb_array_elements(brand->'sizes') s))
      ORDER BY brand->>'parent_name', brand->>'parent_id') FROM brands), '[]'::jsonb),
    'categories', ARRAY(SELECT name FROM public.product_categories ORDER BY name),
    'chemicals', COALESCE((SELECT jsonb_agg(c ORDER BY c->>'name', c->>'id') FROM chemicals), '[]'::jsonb),
    'groups', ARRAY(SELECT g FROM groups ORDER BY g),
    'generics', COALESCE((SELECT jsonb_agg(jsonb_build_object('acid_ingredient_id', g->'chemistry'->0->'acid_id',
      'product', g->'size') ORDER BY g->'size'->>'product_id')
      FROM jsonb_array_elements(v_generics) g WHERE (g->>'active_count')::int = 1 AND g->>'reference_problem' IS NULL), '[]'::jsonb)
  ) INTO v_result;
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.list_cmp_reference_generics()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_catalog jsonb;
  v_generics jsonb;
  v_result jsonb;
BEGIN
  PERFORM public._cmp_authorize(true);
  SELECT catalog, generics INTO v_catalog, v_generics FROM public._cmp_snapshot();
  WITH brands AS MATERIALIZED (
    SELECT brand, candidates FROM public._cmp_brand_options(v_catalog, v_generics)
  ), saved_copies AS (
    SELECT pp.id AS brand_id, pp.name, pp.is_active, b.candidates, c.mode, c.product_id, c.picked_parent_id, c.row_version, m.parent_id
    FROM public.product_parents pp
    LEFT JOIN brands b ON b.brand->>'parent_id' = pp.id::text
    LEFT JOIN public.cmp_copy_overrides c ON c.brand_parent_id = pp.id
    LEFT JOIN public.product_parent_members m ON m.product_id = c.product_id
    WHERE c.brand_parent_id IS NOT NULL OR jsonb_array_length(b.candidates) > 0
  )
  SELECT jsonb_build_object(
    'references', COALESCE((SELECT jsonb_agg(jsonb_build_object('acid_ingredient_id', i.id,
      'acid_name', i.name, 'product', public._cmp_size(r.product_id, r.picked_parent_id),
      'picked_parent_id', r.picked_parent_id, 'current_parent_id', m.parent_id, 'row_version', COALESCE(r.row_version, 1),
      'problem', CASE WHEN r.product_id IS NOT NULL THEN CASE WHEN m.parent_id IS DISTINCT FROM r.picked_parent_id
          THEN 'Saved size moved to another parent' ELSE public._cmp_reference_problem(i.id, r.product_id) END END,
      'candidates', COALESCE((SELECT jsonb_agg(g->'size' ORDER BY g->'size'->>'product_id') FROM jsonb_array_elements(v_generics) g
        WHERE (g->>'active_count')::int = 1 AND g->>'reference_problem' IS NULL AND g->'chemistry'->0->>'acid_id' = i.id::text), '[]'::jsonb))
      ORDER BY i.name, i.id)
      FROM public.active_ingredients i LEFT JOIN public.cmp_reference_generics r ON r.acid_ingredient_id = i.id
      LEFT JOIN public.product_parent_members m ON m.product_id = r.product_id
      WHERE (i.status = 'active' AND i.canonical_ingredient_id IS NULL) OR r.acid_ingredient_id IS NOT NULL), '[]'::jsonb),
    'generic_parents', COALESCE((SELECT jsonb_agg(jsonb_build_object('parent_id', pp.id, 'parent_name', pp.name,
      'is_active', pp.is_active, 'enabled', COALESCE(g.enabled, false), 'row_version', COALESCE(g.row_version, 1),
      'impact', public._cmp_impact(pp.id)) ORDER BY pp.name, pp.id)
      FROM public.product_parents pp LEFT JOIN public.cmp_generic_parents g ON g.parent_id = pp.id
      WHERE pp.is_active OR g.parent_id IS NOT NULL), '[]'::jsonb),
    'copies', COALESCE((SELECT jsonb_agg(jsonb_build_object('brand_parent_id', c.brand_id, 'parent_name', c.name,
      'mode', COALESCE(c.mode, 'automatic'), 'product', public._cmp_size(c.product_id, c.picked_parent_id),
      'is_active', c.is_active, 'picked_parent_id', c.picked_parent_id, 'current_parent_id', c.parent_id,
      'row_version', COALESCE(c.row_version, 1),
      'problem', CASE WHEN c.product_id IS NOT NULL THEN CASE WHEN c.parent_id IS DISTINCT FROM c.picked_parent_id
          THEN 'Saved size moved to another parent' ELSE public._cmp_copy_problem(c.brand_id, c.product_id) END END,
      'candidates', COALESCE(c.candidates, '[]'::jsonb)) ORDER BY c.name, c.brand_id) FROM saved_copies c), '[]'::jsonb)
  ) INTO v_result;
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public._cmp_row(
  p_brand jsonb, p_size jsonb, p_candidates jsonb, p_generics jsonb, p_rate_edit jsonb, p_swaps jsonb,
  p_tier int, p_admin boolean
) RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE
  v_parent uuid := (p_brand->>'parent_id')::uuid;
  v_product uuid := (p_size->>'product_id')::uuid;
  v_form text := p_brand->>'form';
  v_base_unit text := CASE v_form WHEN 'liquid' THEN 'gal' WHEN 'dry' THEN 'lb' END;
  v_count int := (p_brand->>'active_count')::int;
  v_base_problem text;
  v_approved record;
  v_approved_json jsonb;
  v_rate_value numeric;
  v_rate_info jsonb;
  v_rate numeric[];
  v_basis numeric[];
  v_may_edit boolean;
  v_brand_price record;
  v_brand_cost record;
  v_brand jsonb;
  v_build jsonb;
  v_copy jsonb;
  v_copy_status text := 'none';
  v_copy_problem text;
  v_copy_size jsonb;
  v_copy_selected public.cmp_copy_overrides%ROWTYPE;
  v_copy_price record;
  v_copy_cost record;
  v_warnings text[] := ARRAY[
    'Adjuvants excluded. This can disadvantage premium options whose package includes adjuvants.',
    'Built-in surfactant and premium quality are unverified unless stated in the catalog.',
    'Ingredient benchmarks do not verify label use or restricted-use status.'
  ];
  v_problems text[] := '{}';
  v_components jsonb := '[]';
  v_component jsonb;
  v_chemical jsonb;
  v_swap jsonb;
  v_reference public.cmp_reference_generics%ROWTYPE;
  v_candidate jsonb;
  v_reference_parent uuid;
  v_reference_size jsonb;
  v_reference_product uuid;
  v_reference_form text;
  v_reference_basis text;
  v_reference_strength numeric;
  v_reference_problem text;
  v_target numeric[];
  v_qty numeric[];
  v_unit text;
  v_display_qty numeric[];
  v_price record;
  v_cost record;
  v_build_price numeric[] := ARRAY[0,1];
  v_build_cost numeric[] := ARRAY[0,1];
  v_build_price_reasons text[] := '{}';
  v_build_cost_reasons text[] := '{}';
  v_result jsonb;
  v_profit_winners text[];
  v_profit_missing text[];
BEGIN
  v_base_problem := CASE WHEN v_count = 0 THEN concat_ws(' · ', 'No chemistry entered', p_size->>'epa_problem') ELSE p_size->>'epa_problem' END;
  IF EXISTS (SELECT FROM jsonb_array_elements(p_brand->'chemistry') c
             WHERE (c->>'exceeds_density')::boolean) THEN
    v_base_problem := concat_ws(' · ', v_base_problem, 'Ingredient weight exceeds approved density');
  END IF;
  IF v_base_problem IS NOT NULL THEN v_problems := array_append(v_problems, v_base_problem); END IF;
  IF p_size->>'manual_warning' IS NOT NULL THEN
    v_warnings := array_append(v_warnings, public._cmp_manual_warning('brand', p_size, p_size->>'manual_warning'));
  END IF;
  v_warnings := v_warnings || ARRAY[
    'Brand formulation: ' || COALESCE(p_brand->>'formulation', 'unknown'),
    'Brand safener: ' || COALESCE(p_brand->>'safener', 'unknown')
  ];

  SELECT r.recommended, r.unit, r.basis, u.kind, u.factor INTO v_approved
    FROM public.product_rates r JOIN public.product_rate_units u ON u.code = r.unit
   WHERE r.parent_id = v_parent AND r.status = 'approved' AND r.is_quoting_default
     AND r.basis_confirmed AND r.basis = 'per_acre';
  IF v_approved.unit IS NULL THEN
    v_problems := array_append(v_problems, 'No approved comparison default');
  ELSE
    v_approved_json := jsonb_build_object('value', trim_scale(v_approved.recommended)::text,
      'unit', v_approved.unit, 'basis', v_approved.basis);
    v_may_edit := p_rate_edit IS NOT NULL AND p_rate_edit->>'unit' = v_approved.unit;
    v_rate_value := CASE WHEN v_may_edit THEN (p_rate_edit->>'rate')::numeric ELSE v_approved.recommended END;
    v_rate_info := jsonb_build_object('value', trim_scale(v_rate_value)::text, 'unit', v_approved.unit, 'what_if', v_may_edit);
    v_rate := CASE WHEN v_rate_value > 0 AND v_form = 'liquid' AND v_approved.kind = 'volume'
             AND v_approved.unit IN ('gal','qt','pt','fl_oz') AND v_approved.factor > 0
          THEN public._cmp_fraction(v_rate_value * v_approved.factor, 128)
        WHEN v_rate_value > 0 AND v_form = 'dry' AND v_approved.kind = 'weight'
             AND v_approved.unit IN ('lb','dry_oz','oz','g','mg') AND v_approved.factor > 0
          THEN public._cmp_fraction(v_rate_value * v_approved.factor, 453592.37) END;
    IF v_rate IS NULL THEN v_problems := array_append(v_problems, 'Comparison rate required or unit unsupported'); END IF;
  END IF;

  IF v_base_problem IS NULL THEN v_basis := v_rate; END IF;
  SELECT * INTO v_brand_price FROM public._cmp_price_for_size(p_size, v_form, v_rate, p_tier);
  IF p_admin THEN
    SELECT * INTO v_brand_cost FROM public._cmp_price_for_size(p_size, v_form, v_rate, 0);
  ELSE
    SELECT NULL::numeric[] AS amount, NULL::text AS reason INTO v_brand_cost;
  END IF;
  v_brand := public._cmp_program(p_size - 'epa_problem' - 'manual_warning', v_brand_price.amount, v_brand_cost.amount, v_rate, NULL, NULL,
    v_brand_price.reason, v_brand_cost.reason, v_brand_price.price_date, p_admin);

  -- Older lists can keep an incomplete row visible, never turn a single active into a build.
  IF v_count >= 2 THEN
    FOR v_chemical IN SELECT c FROM jsonb_array_elements(p_brand->'chemistry') c ORDER BY c->>'acid_name', c->>'acid_id' LOOP
      SELECT s INTO v_swap FROM jsonb_array_elements(p_swaps) s
      WHERE s->>'brand_product_id' = v_product::text AND s->>'acid_ingredient_id' = v_chemical->>'acid_id';
      SELECT * INTO v_reference FROM public.cmp_reference_generics WHERE acid_ingredient_id = (v_chemical->>'acid_id')::uuid;
      v_reference_product := COALESCE((v_swap->>'product_id')::uuid, v_reference.product_id);
      SELECT parent_id INTO v_reference_parent FROM public.product_parent_members WHERE product_id = v_reference_product;
      SELECT g INTO v_candidate FROM jsonb_array_elements(p_generics) g WHERE g->'size'->>'product_id' = v_reference_product::text;
      v_reference_size := public._cmp_size(v_reference_product, CASE WHEN v_swap IS NULL THEN v_reference.picked_parent_id END);
      v_reference_problem := CASE
        WHEN v_reference_product IS NULL THEN 'No reference generic chosen'
        WHEN v_swap IS NULL AND v_reference_parent IS DISTINCT FROM v_reference.picked_parent_id THEN 'Saved size moved to another parent'
        WHEN v_candidate IS NULL THEN public._cmp_reference_problem((v_chemical->>'acid_id')::uuid, v_reference_product)
        WHEN (v_candidate->>'active_count')::int <> 1 THEN 'Reference must have exactly one active ingredient'
        WHEN v_candidate->'chemistry'->0->>'acid_id' <> v_chemical->>'acid_id' THEN 'Reference is for a different chemical'
        ELSE v_candidate->>'reference_problem'
      END;
      v_reference_form := v_candidate->'chemistry'->0->'forms'->>0;
      v_reference_basis := v_candidate->'chemistry'->0->>'strength_basis';
      v_reference_strength := (v_candidate->'chemistry'->0->>'strength')::numeric;
      IF v_reference_problem IS NULL AND v_chemical->>'strength_basis' IS DISTINCT FROM v_reference_basis THEN
        v_reference_problem := 'Reference and brand use incompatible strength bases';
      END IF;
      v_reference_problem := NULLIF(concat_ws(' · ', v_chemical->>'problem', v_reference_problem), '');
      IF v_reference_problem IS NOT NULL THEN
        v_problems := array_append(v_problems, (v_chemical->>'acid_name') || ': ' || v_reference_problem);
      END IF;
      IF v_reference_problem IS NOT NULL THEN
        v_reference_form := NULL;
        v_reference_basis := NULL;
        v_reference_strength := NULL;
      ELSIF v_chemical->'form_ids' IS DISTINCT FROM v_candidate#>'{chemistry,0,form_ids}' THEN
        v_warnings := array_append(v_warnings, 'Form differs: premix uses ' ||
          (SELECT string_agg(f, ', ' ORDER BY f) FROM jsonb_array_elements_text(v_chemical->'forms') f) ||
          ', build uses ' || v_reference_form || '. Equal active amounts do not establish the same label use.');
      END IF;

      IF v_reference_problem IS NULL AND p_brand->>'safener' <> v_candidate->>'safener' THEN
        v_warnings := array_append(v_warnings, format('Safener differs for %s. Brand %s, reference %s.',
          v_chemical->>'acid_name', p_brand->>'safener', v_candidate->>'safener'));
      END IF;
      v_target := public._cmp_fraction(v_basis[1] * (v_chemical->>'strength')::numeric, v_basis[2]);
      v_qty := CASE WHEN v_reference_problem IS NULL
        THEN public._cmp_fraction(v_target[1], v_target[2] * v_reference_strength) END;
      IF v_reference_strength IS NOT NULL AND v_candidate->>'manual_warning' IS NOT NULL THEN
        v_warnings := array_append(v_warnings, public._cmp_manual_warning('build ingredient', v_reference_size, v_candidate->>'manual_warning'));
      END IF;
      v_unit := CASE WHEN v_candidate->>'component_unit' IN ('gal', 'qt', 'pt', 'fl_oz', 'lb')
                     THEN v_candidate->>'component_unit' WHEN v_candidate->>'form' = 'dry' THEN 'lb' ELSE 'fl_oz' END;
      v_display_qty := public._cmp_fraction(v_qty[1] * CASE v_unit WHEN 'fl_oz' THEN 128 WHEN 'pt' THEN 8 WHEN 'qt' THEN 4 ELSE 1 END, v_qty[2]);
      SELECT * INTO v_price FROM public._cmp_price_for_size(v_reference_size, v_candidate->>'form', v_qty, p_tier);
      v_build_price := public._cmp_sum(v_build_price, v_price.amount);
      IF v_price.reason IS NOT NULL THEN
        v_build_price_reasons := array_append(v_build_price_reasons,
          (v_chemical->>'acid_name') || ': ' || COALESCE(v_reference_problem, v_price.reason));
      END IF;
      v_component := jsonb_build_object(
        'acid_ingredient_id', v_chemical->'acid_id', 'acid_name', v_chemical->'acid_name',
        'product', v_reference_size, 'target', public._cmp_ratio(v_target),
        'strength', public._cmp_ratio(public._cmp_fraction(v_reference_strength, 1)),
        'strength_unit', CASE v_candidate->>'form' WHEN 'liquid' THEN 'lb_per_gal' WHEN 'dry' THEN 'lb_per_lb' END,
        'strength_basis', v_reference_basis, 'strength_calculated', v_candidate->'chemistry'->0->'calculated',
        'target_basis', v_chemical->'strength_basis', 'target_calculated', v_chemical->'calculated',
        'quantity', public._cmp_ratio(v_display_qty), 'quantity_unit', CASE WHEN v_qty IS NOT NULL THEN v_unit END,
        'swapped', v_swap IS NOT NULL, 'problem', v_reference_problem,
        'forms', v_chemical->'forms', 'reference_form', v_reference_form,
        'reference_formulation', v_candidate->>'formulation', 'reference_safener', v_candidate->>'safener',
        'price_per_acre', public._cmp_ratio(v_price.amount),
        'price_reason', COALESCE(v_reference_problem, v_price.reason));
      IF p_admin THEN
        SELECT * INTO v_cost FROM public._cmp_price_for_size(v_reference_size, v_candidate->>'form', v_qty, 0);
        v_build_cost := public._cmp_sum(v_build_cost, v_cost.amount);
        IF v_cost.reason IS NOT NULL THEN
          v_build_cost_reasons := array_append(v_build_cost_reasons,
            (v_chemical->>'acid_name') || ': ' || COALESCE(v_reference_problem, v_cost.reason));
        END IF;
        v_component := v_component || jsonb_build_object(
          'price_date', v_price.price_date,
          'cost_per_acre', public._cmp_ratio(v_cost.amount),
          'cost_reason', COALESCE(v_reference_problem, v_cost.reason));
      END IF;
      v_components := v_components || jsonb_build_array(v_component);
    END LOOP;
    v_build := public._cmp_program(NULL,
      CASE WHEN v_basis IS NOT NULL THEN v_build_price END,
      CASE WHEN p_admin AND v_basis IS NOT NULL THEN v_build_cost END,
      v_rate, v_brand_price.amount, v_brand_cost.amount,
      COALESCE(v_base_problem, NULLIF(array_to_string(v_build_price_reasons, '; '), '')),
      COALESCE(v_base_problem, NULLIF(array_to_string(v_build_cost_reasons, '; '), '')),
      NULL, p_admin);
  END IF;

  SELECT * INTO v_copy_selected FROM public.cmp_copy_overrides WHERE brand_parent_id = v_parent;
  IF v_copy_selected.mode = 'suppressed' THEN
    v_copy_status := 'suppressed';
  ELSIF v_copy_selected.mode = 'selected' THEN
    v_copy_size := public._cmp_size(v_copy_selected.product_id, v_copy_selected.picked_parent_id);
    SELECT parent_id INTO v_reference_parent FROM public.product_parent_members WHERE product_id = v_copy_selected.product_id;
    IF v_reference_parent IS DISTINCT FROM v_copy_selected.picked_parent_id THEN
      v_copy_problem := 'Saved size moved to another parent';
    ELSIF v_base_problem IS NOT NULL THEN
      v_copy_problem := v_base_problem;
    ELSIF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_candidates) c
                      WHERE c->>'product_id' = v_copy_selected.product_id::text) THEN
      v_copy_problem := COALESCE(public._cmp_copy_problem(v_parent, v_copy_selected.product_id), 'Saved copy unavailable');
    END IF;
    v_copy_status := CASE WHEN v_copy_problem IS NOT NULL THEN 'invalid' ELSE 'selected' END;
  ELSIF v_base_problem IS NULL AND jsonb_array_length(p_candidates) = 1 THEN
    v_copy_size := p_candidates->0;
    v_copy_status := 'automatic';
  ELSIF v_base_problem IS NULL AND jsonb_array_length(p_candidates) > 1 THEN
    v_copy_status := 'ambiguous';
  END IF;
  IF v_copy_size IS NOT NULL THEN
    SELECT g INTO v_candidate FROM jsonb_array_elements(p_generics) g
      WHERE g->'size'->>'product_id' = v_copy_size->>'product_id';
    IF v_copy_problem IS NULL THEN
      IF v_candidate->>'manual_warning' IS NOT NULL THEN
        v_warnings := array_append(v_warnings, public._cmp_manual_warning('generic copy', v_copy_size, v_candidate->>'manual_warning'));
      END IF;
      v_warnings := v_warnings || ARRAY[
        'Copy formulation: ' || COALESCE(v_candidate->>'formulation', 'unknown'),
        'Copy safener: ' || COALESCE(v_candidate->>'safener', 'unknown')
      ];
      IF p_brand->>'safener' <> v_candidate->>'safener' THEN
        v_warnings := array_append(v_warnings, 'The generic copy and brand have different safeners.');
      END IF;
      IF v_count = 1 THEN
        v_warnings := array_append(v_warnings, format('Brand form %s. Copy form %s.',
          p_brand#>>'{chemistry,0,forms,0}', v_candidate#>>'{chemistry,0,forms,0}'));
      END IF;
      IF EXISTS (SELECT FROM jsonb_array_elements(v_candidate->'chemistry') c WHERE c->>'calculated' = 'true') THEN
        v_warnings := array_append(v_warnings, 'Copy strength calculated from weight percentage and approved density.');
      END IF;
      IF v_count = 1 AND p_brand#>>'{chemistry,0,calculated}' = 'true' THEN
        v_warnings := array_append(v_warnings, 'Brand strength calculated from weight percentage and approved density.');
      END IF;
      FOR v_chemical IN SELECT b || jsonb_build_object('copy_forms', c->'forms') FROM jsonb_array_elements(p_brand->'chemistry') b
        JOIN jsonb_array_elements(v_candidate->'chemistry') c ON c->>'acid_id' = b->>'acid_id'
        WHERE c->'form_ids' IS DISTINCT FROM b->'form_ids'
        ORDER BY b->>'acid_name', b->>'acid_id' LOOP
        v_warnings := array_append(v_warnings, format('Ingredient form differs in copy: %s (%s). Brand %s, copy %s',
          v_chemical->>'acid_name', v_chemical->>'strength_basis',
          (SELECT string_agg(f, ', ') FROM jsonb_array_elements_text(v_chemical->'forms') f),
          (SELECT string_agg(f, ', ') FROM jsonb_array_elements_text(v_chemical->'copy_forms') f)));
      END LOOP;
    END IF;
    SELECT * INTO v_copy_price FROM public._cmp_price_for_size(v_copy_size, v_form,
      CASE WHEN v_copy_problem IS NULL THEN v_rate END, p_tier);
    IF p_admin THEN
      SELECT * INTO v_copy_cost FROM public._cmp_price_for_size(v_copy_size, v_form,
        CASE WHEN v_copy_problem IS NULL THEN v_rate END, 0);
    ELSE
      SELECT NULL::numeric[] AS amount, NULL::text AS reason INTO v_copy_cost;
    END IF;
    v_copy := public._cmp_program(v_copy_size, v_copy_price.amount, v_copy_cost.amount, v_rate,
      v_brand_price.amount, v_brand_cost.amount, COALESCE(v_copy_problem, v_copy_price.reason),
      COALESCE(v_copy_problem, v_copy_cost.reason), v_copy_price.price_date, p_admin);
  END IF;

  v_result := jsonb_build_object('parent_id', p_brand->'parent_id', 'parent_name', p_brand->'parent_name',
    'product_id', p_size->'product_id', 'product_name', p_size->'product_name', 'category', p_brand->'category',
    'chemicals', p_brand->'chemicals', 'groups', p_brand->'groups', 'warnings', to_jsonb(v_warnings), 'problems', to_jsonb(v_problems),
    'base_unit', v_base_unit, 'approved_rate', v_approved_json, 'rate', v_rate_info,
    'brand', v_brand, 'build', v_build, 'copy', v_copy, 'copy_status', v_copy_status,
    'copy_candidates', CASE WHEN v_base_problem IS NULL THEN p_candidates ELSE '[]'::jsonb END,
    'components', v_components, 'copy_problem', v_copy_problem);
  IF p_admin THEN
    IF v_base_problem IS NOT NULL OR (v_build IS NULL AND v_copy IS NULL AND v_copy_status <> 'ambiguous') THEN
      RETURN v_result || jsonb_build_object('profit_winners', '[]'::jsonb, 'profit_missing', '[]'::jsonb);
    END IF;
    WITH options AS (
      SELECT n, (program->'profit_per_acre'->>'numerator')::numeric AS profit_n,
        (program->'profit_per_acre'->>'denominator')::numeric AS profit_d
      FROM (VALUES ('brand', v_brand), ('build', v_build), ('copy', v_copy)) p(n, program)
      WHERE program IS NOT NULL OR (n = 'copy' AND v_copy_status IN ('ambiguous', 'invalid'))
    )
    SELECT ARRAY(SELECT o.n FROM options o WHERE o.profit_n IS NOT NULL AND NOT EXISTS
           (SELECT 1 FROM options b WHERE b.profit_n * o.profit_d > o.profit_n * b.profit_d) ORDER BY o.n),
           ARRAY(SELECT o.n FROM options o WHERE o.profit_n IS NULL ORDER BY o.n)
      INTO v_profit_winners, v_profit_missing;
    RETURN v_result || jsonb_build_object('profit_winners', v_profit_winners, 'profit_missing', v_profit_missing);
  END IF;
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_brand_vs_generic(
  p_parent_ids uuid[], p_category text, p_tier int, p_swaps jsonb DEFAULT '[]', p_rates jsonb DEFAULT '[]'
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_admin boolean := public._cmp_authorize(false);
  v_catalog jsonb;
  v_generics jsonb;
  v_selected jsonb;
  v_rows jsonb;
  v_unknown_category text;
  v_unknown uuid[];
  v_duplicate uuid[];
  v_dropped uuid[];
  v_edit jsonb;
  v_uuid_pattern constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
BEGIN
  IF p_tier IS NULL OR p_tier NOT BETWEEN 1 AND 3 THEN RAISE EXCEPTION 'CMP_INVALID_TIER'; END IF;
  IF p_category IS NOT NULL AND COALESCE(cardinality(p_parent_ids), 0) > 0 THEN
    RAISE EXCEPTION 'CMP_CHOOSE_PARENTS_OR_CATEGORY';
  END IF;
  IF COALESCE(array_ndims(p_parent_ids), 1) > 1 OR array_position(p_parent_ids, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'CMP_INVALID_PARENT_IDS';
  END IF;
  IF jsonb_typeof(p_swaps) IS DISTINCT FROM 'array' OR jsonb_typeof(p_rates) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'CMP_INVALID_SCENARIO';
  END IF;
  IF p_category IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.product_categories WHERE name = p_category) THEN
    v_unknown_category := p_category;
  END IF;

  SELECT catalog, generics INTO v_catalog, v_generics
    FROM public._cmp_snapshot(COALESCE(p_parent_ids, '{}'::uuid[]), p_category);
  SELECT COALESCE(jsonb_agg(brand || jsonb_build_object('candidates', candidates) ORDER BY brand->>'parent_id'), '[]'::jsonb)
    INTO v_selected
    FROM public._cmp_brand_options(v_catalog, v_generics)
   WHERE (brand->>'category' = p_category AND v_unknown_category IS NULL)
      OR (p_category IS NULL AND (brand->>'parent_id')::uuid = ANY(p_parent_ids));
  SELECT ARRAY(SELECT DISTINCT requested.id FROM unnest(p_parent_ids) requested(id)
      WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_selected) s WHERE s->>'parent_id' = requested.id::text)
      ORDER BY requested.id),
    ARRAY(SELECT requested.id FROM unnest(p_parent_ids) requested(id)
      GROUP BY requested.id HAVING count(*) > 1 ORDER BY requested.id)
    INTO v_unknown, v_duplicate;

  IF jsonb_array_length(p_rates) > jsonb_array_length(v_selected)
     OR jsonb_array_length(p_swaps) > (
       SELECT COALESCE(sum(jsonb_array_length(s->'sizes') * jsonb_array_length(s->'chemistry')), 0)
       FROM jsonb_array_elements(v_selected) s
     ) THEN RAISE EXCEPTION 'CMP_SCENARIO_OUTSIDE_SELECTION'; END IF;
  FOR v_edit IN SELECT e FROM jsonb_array_elements(p_rates) e LOOP
    IF jsonb_typeof(v_edit) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'CMP_INVALID_RATE'; END IF;
    IF (SELECT count(*) FROM jsonb_object_keys(v_edit)) <> 3
       OR jsonb_typeof(v_edit->'parent_id') IS DISTINCT FROM 'string'
       OR jsonb_typeof(v_edit->'rate') IS DISTINCT FROM 'string'
       OR jsonb_typeof(v_edit->'unit') IS DISTINCT FROM 'string'
       OR (v_edit->>'parent_id') !~ v_uuid_pattern
       OR (v_edit->>'rate') !~ '^[0-9]{1,9}(\.[0-9]{1,6})?$'
       OR NOT EXISTS (SELECT 1 FROM public.product_rate_units WHERE code = v_edit->>'unit') THEN
      RAISE EXCEPTION 'CMP_INVALID_RATE';
    END IF;
    IF (v_edit->>'rate')::numeric <= 0 THEN RAISE EXCEPTION 'CMP_INVALID_RATE'; END IF;
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_selected) s WHERE s->>'parent_id' = v_edit->>'parent_id') THEN
      RAISE EXCEPTION 'CMP_RATE_OUTSIDE_SELECTION';
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_rates) e GROUP BY e->>'parent_id' HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'CMP_DUPLICATE_RATE';
  END IF;

  FOR v_edit IN SELECT e FROM jsonb_array_elements(p_swaps) e LOOP
    IF jsonb_typeof(v_edit) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'CMP_INVALID_SWAP'; END IF;
    IF (SELECT count(*) FROM jsonb_object_keys(v_edit)) <> 3
       OR jsonb_typeof(v_edit->'brand_product_id') IS DISTINCT FROM 'string'
       OR jsonb_typeof(v_edit->'acid_ingredient_id') IS DISTINCT FROM 'string'
       OR jsonb_typeof(v_edit->'product_id') IS DISTINCT FROM 'string'
       OR (v_edit->>'brand_product_id') !~ v_uuid_pattern OR (v_edit->>'acid_ingredient_id') !~ v_uuid_pattern
       OR (v_edit->>'product_id') !~ v_uuid_pattern THEN
      RAISE EXCEPTION 'CMP_INVALID_SWAP';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_selected) s
       WHERE (s->>'active_count')::int >= 2
         AND EXISTS (SELECT 1 FROM jsonb_array_elements(s->'sizes') b WHERE b->>'product_id' = v_edit->>'brand_product_id')
         AND EXISTS (SELECT 1 FROM jsonb_array_elements(s->'chemistry') c WHERE c->>'acid_id' = v_edit->>'acid_ingredient_id')
    ) THEN RAISE EXCEPTION 'CMP_SWAP_OUTSIDE_SELECTION'; END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_swaps) e GROUP BY e->>'brand_product_id', e->>'acid_ingredient_id' HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'CMP_DUPLICATE_SWAP';
  END IF;

  SELECT ARRAY(
    SELECT (e->>'parent_id')::uuid FROM jsonb_array_elements(p_rates) e
    WHERE NOT EXISTS (SELECT 1 FROM public.product_rates r WHERE r.parent_id = (e->>'parent_id')::uuid
      AND r.status = 'approved' AND r.is_quoting_default AND r.basis_confirmed AND r.basis = 'per_acre' AND r.unit = e->>'unit')
    ORDER BY e->>'parent_id'
  ) INTO v_dropped;
  SELECT COALESCE(jsonb_agg(public._cmp_row(s, b, s->'candidates', v_generics,
    (SELECT r FROM jsonb_array_elements(p_rates) r WHERE r->>'parent_id' = s->>'parent_id'),
    p_swaps, p_tier, v_admin) ORDER BY s->>'parent_id', b->>'product_id'), '[]'::jsonb)
    INTO v_rows
    FROM jsonb_array_elements(v_selected) s CROSS JOIN LATERAL jsonb_array_elements(s->'sizes') b;

  RETURN jsonb_build_object('is_admin', v_admin, 'rows', v_rows,
    'unknown_parent_ids', v_unknown, 'duplicate_parent_ids', v_duplicate,
    'unknown_category', v_unknown_category, 'dropped_rate_parent_ids', v_dropped);
END;
$$;

REVOKE ALL ON FUNCTION
  public._cmp_strengths(uuid),
  public._cmp_epa_identity_check(uuid,jsonb),
  public._cmp_epa_check(uuid,uuid),
  public._cmp_manual_warning(text,jsonb,text),
  public._cmp_epa_identity_problem(uuid,jsonb),
  public._cmp_epa_problem(uuid,uuid),
  public._cmp_size(uuid,uuid),
  public._cmp_generic_problem(uuid,boolean),
  public._cmp_reference_problem_with_status(uuid,uuid,boolean),
  public._cmp_reference_problem(uuid,uuid),
  public._cmp_same_strength(numeric,numeric,numeric,numeric),
  public._cmp_chemistry(uuid),
  public._cmp_match(jsonb,jsonb),
  public._cmp_copy_problem_with_status(uuid,uuid,boolean),
  public._cmp_copy_problem(uuid,uuid),
  public._cmp_impact(uuid),
  public._cmp_fraction(numeric,numeric),
  public._cmp_ratio(numeric[]),
  public._cmp_sum(numeric[],numeric[],numeric),
  public._cmp_percent(numeric[],numeric[]),
  public._cmp_sold_factor(uuid,text,text),
  public._cmp_reference_unit_problem(uuid),
  public._cmp_catalog_money(uuid,int),
  public._cmp_program(jsonb,numeric[],numeric[],numeric[],numeric[],numeric[],text,text,date,boolean),
  public._cmp_price_for_size(jsonb,text,numeric[],int),
  public._cmp_groups(uuid),
  public._cmp_catalog(uuid[],text),
  public._cmp_copy_candidates(uuid,text,jsonb,jsonb),
  public._cmp_snapshot(uuid[],text),
  public._cmp_brand_options(jsonb,jsonb),
  public._cmp_row(jsonb,jsonb,jsonb,jsonb,jsonb,jsonb,int,boolean),
  public.get_brand_vs_generic(uuid[],text,int,jsonb,jsonb),
  public.list_cmp_options(),
  public.list_cmp_reference_generics()
FROM PUBLIC, anon, authenticated, service_role, metabase_ro;

GRANT EXECUTE ON FUNCTION public.get_brand_vs_generic(uuid[],text,int,jsonb,jsonb),
  public.list_cmp_options(), public.list_cmp_reference_generics() TO authenticated;

-- Rare, global admin changes. A pick and a withdrawal must see one another's
-- revisions. Match the catalog's parent, size, ingredient lock order.
CREATE OR REPLACE FUNCTION public._cmp_lock_choices(p_target uuid, p_product uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $function$
DECLARE
  v_parent uuid;
  v_parents uuid[];
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('crx.cmp_choices', 0));
  SELECT parent_id INTO v_parent FROM public.product_parent_members WHERE product_id = p_product;
  v_parents := ARRAY[p_target, v_parent] || ARRAY(
    SELECT brand_parent_id FROM public.cmp_copy_overrides WHERE picked_parent_id = p_target
  );
  PERFORM 1 FROM public.product_parents WHERE id = ANY(v_parents) ORDER BY id FOR SHARE;
  PERFORM 1 FROM public.products p JOIN public.product_parent_members m ON m.product_id = p.id
    WHERE m.parent_id = ANY(v_parents) ORDER BY p.id FOR SHARE OF p, m;
  PERFORM pg_advisory_xact_lock(hashtext('crx.active_ingredients'));
  IF p_product IS NOT NULL AND (v_parent IS NULL OR NOT EXISTS (
    SELECT FROM public.product_parent_members WHERE product_id = p_product AND parent_id = v_parent
  )) THEN
    RAISE EXCEPTION 'CMP_INVALID: Size unavailable or moved. Reload the comparison.';
  END IF;
  RETURN v_parent;
END;
$function$;
REVOKE ALL ON FUNCTION public._cmp_lock_choices(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, metabase_ro;

-- All three editors share one operation. Each caller includes its action and
-- complete expected state in the fingerprint, so cross-editor key reuse fails.
CREATE OR REPLACE FUNCTION public._cmp_choice(p_fingerprint text, p_response jsonb, p_idempotency_key text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_receipt jsonb;
BEGIN
  IF nullif(btrim(p_idempotency_key), '') IS NULL THEN RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED'; END IF;
  IF p_response IS NULL THEN
    v_receipt := public.check_idempotency(p_idempotency_key, '_cmp_choice');
    IF v_receipt IS NOT NULL AND (v_receipt->>'actor_id' IS DISTINCT FROM v_actor::text
       OR v_receipt->>'request_fingerprint' IS DISTINCT FROM p_fingerprint) THEN
      RAISE EXCEPTION 'IDEMPOTENCY_PAYLOAD_MISMATCH';
    END IF;
    RETURN v_receipt->'response';
  END IF;
  PERFORM public.save_idempotency(p_idempotency_key, '_cmp_choice',
    jsonb_build_object('actor_id', v_actor, 'request_fingerprint', p_fingerprint, 'response', p_response));
  RETURN p_response;
END;
$function$;
REVOKE ALL ON FUNCTION public._cmp_choice(text, jsonb, text) FROM PUBLIC, anon, authenticated, service_role, metabase_ro;

CREATE OR REPLACE FUNCTION public.set_cmp_generic_parent(p_parent_id uuid, p_enabled boolean, p_expected_impact jsonb,
  p_expected_row_version integer, p_idempotency_key text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_row public.cmp_generic_parents;
  v_version integer;
  v_fp text;
  v_result jsonb;
  v_old jsonb;
  v_new jsonb;
BEGIN
  PERFORM public._cmp_authorize(true);
  v_fp := encode(sha256(convert_to(jsonb_build_array('cmp_generic_parent', p_parent_id,
    p_enabled, p_expected_impact, p_expected_row_version)::text, 'UTF8')), 'hex');
  v_result := public._cmp_choice(v_fp, NULL, p_idempotency_key);
  IF v_result IS NOT NULL THEN RETURN v_result; END IF;

  PERFORM public._cmp_lock_choices(p_parent_id, NULL);
  SELECT * INTO v_row FROM public.cmp_generic_parents WHERE parent_id = p_parent_id FOR UPDATE;
  v_version := coalesce(v_row.row_version, 1);
  IF p_expected_row_version IS DISTINCT FROM v_version THEN
    RAISE EXCEPTION 'CMP_STALE: Another admin changed this choice. Reload and try again.';
  END IF;
  IF p_enabled IS NULL OR NOT EXISTS (
    SELECT FROM public.product_parents WHERE id = p_parent_id AND (is_active OR NOT p_enabled)
  ) THEN RAISE EXCEPTION 'CMP_INVALID: Choose an active parent to confirm as generic.'; END IF;
  IF public._cmp_impact(p_parent_id) IS DISTINCT FROM p_expected_impact OR p_expected_impact IS NULL THEN
    RAISE EXCEPTION 'CMP_IMPACT_CHANGED: Affected choices changed. Reload and review them again.';
  END IF;

  v_old := jsonb_build_object('enabled', coalesce(v_row.enabled, false));
  v_new := jsonb_build_object('enabled', p_enabled);
  IF v_old IS DISTINCT FROM v_new THEN
    v_version := v_version + 1;
    INSERT INTO public.cmp_generic_parents (parent_id, enabled, row_version, set_by)
    VALUES (p_parent_id, p_enabled, v_version, v_actor)
    ON CONFLICT (parent_id) DO UPDATE SET enabled = excluded.enabled,
      row_version = excluded.row_version, set_by = excluded.set_by;
    INSERT INTO public.cmp_choice_history(event_type, related_entity_id, row_version, performed_by, before_values, after_values)
    VALUES ('cmp_generic_parent', p_parent_id, v_version, v_actor, v_old, v_new);
  END IF;
  v_result := jsonb_build_object('success', true, 'changed', v_old IS DISTINCT FROM v_new,
    'no_op', v_old IS NOT DISTINCT FROM v_new, 'row_version', v_version);
  RETURN public._cmp_choice(v_fp, v_result, p_idempotency_key);
END;
$function$;
REVOKE ALL ON FUNCTION public.set_cmp_generic_parent(uuid, boolean, jsonb, integer, text) FROM PUBLIC, anon, authenticated, service_role, metabase_ro;
GRANT EXECUTE ON FUNCTION public.set_cmp_generic_parent(uuid, boolean, jsonb, integer, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.set_cmp_reference_generic(p_acid_ingredient_id uuid, p_product_id uuid, p_expected_parent_id uuid,
  p_expected_row_version integer, p_idempotency_key text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_row public.cmp_reference_generics;
  v_version integer;
  v_fp text;
  v_result jsonb;
  v_old jsonb;
  v_new jsonb;
  v_parent uuid;
  v_problem text;
BEGIN
  PERFORM public._cmp_authorize(true);
  v_fp := encode(sha256(convert_to(jsonb_build_array('cmp_reference_generic', p_acid_ingredient_id,
    p_product_id, p_expected_parent_id, p_expected_row_version)::text, 'UTF8')), 'hex');
  v_result := public._cmp_choice(v_fp, NULL, p_idempotency_key);
  IF v_result IS NOT NULL THEN RETURN v_result; END IF;

  v_parent := public._cmp_lock_choices(NULL, p_product_id);
  IF p_expected_parent_id IS DISTINCT FROM v_parent THEN
    RAISE EXCEPTION 'CMP_INVALID: Size moved. Reload the comparison.';
  END IF;
  SELECT * INTO v_row FROM public.cmp_reference_generics WHERE acid_ingredient_id = p_acid_ingredient_id FOR UPDATE;
  v_version := coalesce(v_row.row_version, 1);
  IF p_expected_row_version IS DISTINCT FROM v_version THEN
    RAISE EXCEPTION 'CMP_STALE: Another admin changed this choice. Reload and try again.';
  END IF;
  IF p_product_id IS NOT NULL THEN
    v_problem := public._cmp_reference_problem(p_acid_ingredient_id, p_product_id);
    IF v_problem IS NOT NULL THEN RAISE EXCEPTION 'CMP_INVALID: %', v_problem; END IF;
  ELSIF v_row.acid_ingredient_id IS NULL AND NOT EXISTS (
    SELECT FROM public.active_ingredients WHERE id = p_acid_ingredient_id
      AND canonical_ingredient_id IS NULL AND status = 'active'
  ) THEN RAISE EXCEPTION 'CMP_INVALID: Unknown chemical.'; END IF;

  v_old := jsonb_build_object('product_id', v_row.product_id, 'parent_id', v_row.picked_parent_id);
  v_new := jsonb_build_object('product_id', p_product_id, 'parent_id', v_parent);
  IF v_old IS DISTINCT FROM v_new THEN
    v_version := v_version + 1;
    INSERT INTO public.cmp_reference_generics (acid_ingredient_id, product_id, picked_parent_id, row_version, set_by)
    VALUES (p_acid_ingredient_id, p_product_id, v_parent, v_version, v_actor)
    ON CONFLICT (acid_ingredient_id) DO UPDATE SET product_id = excluded.product_id, picked_parent_id = excluded.picked_parent_id,
      row_version = excluded.row_version, set_by = excluded.set_by;
    INSERT INTO public.cmp_choice_history(event_type, related_entity_id, row_version, performed_by, before_values, after_values)
    VALUES ('cmp_reference_generic', p_acid_ingredient_id, v_version, v_actor, v_old, v_new);
  END IF;
  v_result := jsonb_build_object('success', true, 'changed', v_old IS DISTINCT FROM v_new,
    'no_op', v_old IS NOT DISTINCT FROM v_new, 'row_version', v_version);
  RETURN public._cmp_choice(v_fp, v_result, p_idempotency_key);
END;
$function$;
REVOKE ALL ON FUNCTION public.set_cmp_reference_generic(uuid, uuid, uuid, integer, text) FROM PUBLIC, anon, authenticated, service_role, metabase_ro;
GRANT EXECUTE ON FUNCTION public.set_cmp_reference_generic(uuid, uuid, uuid, integer, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.set_cmp_copy(p_brand_parent_id uuid, p_mode text, p_product_id uuid, p_expected_parent_id uuid,
  p_expected_row_version integer, p_idempotency_key text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_row public.cmp_copy_overrides;
  v_version integer;
  v_fp text;
  v_result jsonb;
  v_old jsonb;
  v_new jsonb;
  v_parent uuid;
  v_problem text;
BEGIN
  PERFORM public._cmp_authorize(true);
  v_fp := encode(sha256(convert_to(jsonb_build_array('cmp_copy', p_brand_parent_id,
    p_mode, p_product_id, p_expected_parent_id, p_expected_row_version)::text, 'UTF8')), 'hex');
  v_result := public._cmp_choice(v_fp, NULL, p_idempotency_key);
  IF v_result IS NOT NULL THEN RETURN v_result; END IF;

  v_parent := public._cmp_lock_choices(p_brand_parent_id, p_product_id);
  IF p_expected_parent_id IS DISTINCT FROM v_parent THEN
    RAISE EXCEPTION 'CMP_INVALID: Size moved. Reload the comparison.';
  END IF;
  SELECT * INTO v_row FROM public.cmp_copy_overrides WHERE brand_parent_id = p_brand_parent_id FOR UPDATE;
  v_version := coalesce(v_row.row_version, 1);
  IF p_expected_row_version IS DISTINCT FROM v_version THEN
    RAISE EXCEPTION 'CMP_STALE: Another admin changed this choice. Reload and try again.';
  END IF;
  IF p_mode IS NULL OR p_mode NOT IN ('automatic','selected','suppressed')
     OR (p_mode = 'selected') <> (p_product_id IS NOT NULL) THEN
    RAISE EXCEPTION 'CMP_INVALID: Choose one copy, suppress matching or restore automatic matching.';
  END IF;
  IF p_mode = 'selected' THEN
    v_problem := public._cmp_copy_problem(p_brand_parent_id, p_product_id);
    IF v_problem IS NOT NULL THEN RAISE EXCEPTION 'CMP_INVALID: %', v_problem; END IF;
  ELSIF NOT EXISTS (SELECT FROM public.product_parents WHERE id = p_brand_parent_id
                     AND (is_active OR p_mode = 'automatic')) THEN
    RAISE EXCEPTION 'CMP_INVALID: Brand unavailable.';
  END IF;

  v_old := jsonb_build_object('mode', coalesce(v_row.mode, 'automatic'), 'product_id', v_row.product_id,
    'parent_id', v_row.picked_parent_id);
  v_new := jsonb_build_object('mode', p_mode, 'product_id', p_product_id, 'parent_id', v_parent);
  IF v_old IS DISTINCT FROM v_new THEN
    v_version := v_version + 1;
    INSERT INTO public.cmp_copy_overrides (brand_parent_id, mode, product_id, picked_parent_id, row_version, set_by)
    VALUES (p_brand_parent_id, p_mode, p_product_id, v_parent, v_version, v_actor)
    ON CONFLICT (brand_parent_id) DO UPDATE SET mode = excluded.mode, product_id = excluded.product_id, picked_parent_id = excluded.picked_parent_id,
      row_version = excluded.row_version, set_by = excluded.set_by;
    INSERT INTO public.cmp_choice_history(event_type, related_entity_id, row_version, performed_by, before_values, after_values)
    VALUES ('cmp_copy', p_brand_parent_id, v_version, v_actor, v_old, v_new);
  END IF;
  v_result := jsonb_build_object('success', true, 'changed', v_old IS DISTINCT FROM v_new,
    'no_op', v_old IS NOT DISTINCT FROM v_new, 'row_version', v_version);
  RETURN public._cmp_choice(v_fp, v_result, p_idempotency_key);
END;
$function$;
REVOKE ALL ON FUNCTION public.set_cmp_copy(uuid, text, uuid, uuid, integer, text) FROM PUBLIC, anon, authenticated, service_role, metabase_ro;
GRANT EXECUTE ON FUNCTION public.set_cmp_copy(uuid, text, uuid, uuid, integer, text) TO authenticated;

COMMENT ON TABLE public.cmp_choice_history IS 'CMP-2 package A. Private, append-only comparison choices.';
