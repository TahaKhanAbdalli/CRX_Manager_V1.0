-- idempotency-body-check: exempt
-- (correct_parent_chemistry_from_label requires p_idempotency_key and checks it before any write with PAR-1's
--  _product_parent_replay(key, scope, fingerprint), then saves its receipt with save_idempotency, the same steps
--  correct_parent_chemistry uses. The hook only recognises check_idempotency.)
-- ============================================================================
-- 20270423120000_cmp2_label_corrections
-- CMP2-10 "correct from label" (Mason, 2026-12-09). Contract: docs/plans/2026-12-10-product-CMP2-10-LABEL-CORRECTIONS-CONTRACT.md
--
-- WHY: every product with chemistry has an EPA number, so D-Z sends all its chemistry through EPA proposals, and the
--   EPA import stores label percentages against the plain acid record (Roundup 5.4# stores its 53.8 % isopropylamine
--   SALT as "Glyphosate" acid; Halex GT's 20.5 % acid is tagged active_ingredient). Nothing can fix those rows today.
-- WHAT:
--   - _apply_label_correction (private, no grants): on an EPA-gated, active product, corrects existing ingredient rows
--     from the product's own label: the form (only to another active form of the SAME chemical, by its stored acid
--     link), the strength basis and the strength (lb/gal for liquids). Source becomes 'label', the note is the label
--     link. Nothing is added or retired as a chemical. One 'corrected' chemistry event (source_path 'label').
--   - preview_parent_label_correction / correct_parent_chemistry_from_label: admin only, granted to authenticated; the
--     same preview -> fingerprint -> save pattern as preview_parent_chemistry_correction / correct_parent_chemistry.
--   - product_parent_ingredients.replaced_by_row_id (new, nullable): set only by a label form move, on the retired row,
--     pointing at the row that replaced it. It is the record of which EPA identity the admin replaced.
--   - _epa_proposal_items re-issued (same signature, owner, SECURITY DEFINER, search_path, no grants). One added step,
--     only when an EPA entry matches no active row: if the parent has a retired row of that entry's chemical (CAS, or
--     name when EPA gives no CAS) that a label move replaced, the entry is matched to the row now standing in for it
--     (following repeat moves) and shown as differs_identity: never ticked, never written. Products with no label
--     form move keep exactly today's matching.
-- NOT CHANGED: _apply_parent_chemistry and the D-Z gate; every existing row (the new column starts NULL) and grant.
-- PREFLIGHT: refuses autocommit, a second run, missing helpers, or a sorter body other than 20270107100000's (md5).
-- ROLLBACK: a NEW forward migration that REVOKEs EXECUTE on the two RPCs (stops new corrections). It keeps the column
--   and this sorter: re-issuing the old sorter would offer a moved product's EPA form again as an "add" (counted twice).
-- Proof: node scripts/smoke/prove-cmp2-label-corrections-real-schema.mjs (CMP2_LABEL_CORRECTIONS_PROOF_PASS).
-- ============================================================================

SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE cmp2_label_corrections_tx ON COMMIT DROP AS SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
DECLARE
  v_tx text;
BEGIN
  IF to_regclass('pg_temp.cmp2_label_corrections_tx') IS NOT NULL THEN
    SELECT transaction_id INTO v_tx FROM pg_temp.cmp2_label_corrections_tx;
  END IF;
  IF v_tx IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'PREFLIGHT_FAIL: run this file as one transaction (psql -1 or the apply script)';
  END IF;
  IF to_regprocedure('public._apply_label_correction(uuid,jsonb,text,text,text)') IS NOT NULL
     OR to_regprocedure('public._label_correction_fingerprint(uuid,jsonb,text,text)') IS NOT NULL
     OR to_regprocedure('public.preview_parent_label_correction(uuid,jsonb,text,text)') IS NOT NULL
     OR to_regprocedure('public.correct_parent_chemistry_from_label(uuid,bigint,text,jsonb,text,text,text,text)') IS NOT NULL THEN
    RAISE EXCEPTION 'PREFLIGHT_FAIL: this file was already applied';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
              AND table_name = 'product_parent_ingredients' AND column_name = 'replaced_by_row_id') THEN
    RAISE EXCEPTION 'PREFLIGHT_FAIL: replaced_by_row_id already exists';
  END IF;
  IF to_regprocedure('public._parent_chemistry_epa_refusal(uuid)') IS NULL
     OR to_regprocedure('public._lock_parent_chemistry(uuid,bigint)') IS NULL
     OR to_regprocedure('public._parent_chemistry_values(uuid)') IS NULL
     OR to_regprocedure('public._check_parent_chemistry(uuid)') IS NULL
     OR to_regprocedure('public._chemistry_strength(jsonb,text)') IS NULL
     OR to_regprocedure('public._chemistry_uuid(jsonb,text)') IS NULL
     OR to_regprocedure('public._chemistry_preview_fingerprint(uuid,jsonb)') IS NULL
     OR to_regprocedure('public._product_parent_require_admin()') IS NULL
     OR to_regprocedure('public._product_parent_reason(text,text,boolean)') IS NULL
     OR to_regprocedure('public._product_parent_replay(text,text,text)') IS NULL
     OR to_regprocedure('public.save_idempotency(text,text,jsonb)') IS NULL
     OR to_regprocedure('public._epa_find_link(uuid,text)') IS NULL
     OR to_regprocedure('public._normalize_epa_registration(text)') IS NULL THEN
    RAISE EXCEPTION 'PREFLIGHT_FAIL: DM-1 or PAR-1 helpers missing';
  END IF;
  IF (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc
       WHERE oid = to_regprocedure('public._epa_proposal_items(uuid,text,jsonb)')) IS DISTINCT FROM '1fbfd52c43c1b734dd322eb7d4883151' THEN
    RAISE EXCEPTION 'PREFLIGHT_FAIL: _epa_proposal_items is not the 20270107100000 body';
  END IF;
END
$preflight$;

-- ---------------------------------------------------------------------------------------------
-- 1. Which row replaced which (label form moves only)
-- ---------------------------------------------------------------------------------------------

ALTER TABLE public.product_parent_ingredients
  ADD COLUMN replaced_by_row_id uuid REFERENCES public.product_parent_ingredients(id) ON DELETE RESTRICT,
  ADD CONSTRAINT product_parent_ingredients_replaced_only_retired
    CHECK (replaced_by_row_id IS NULL OR (status = 'retired' AND replaced_by_row_id <> id));
CREATE INDEX product_parent_ingredients_replaced_idx ON public.product_parent_ingredients (parent_id)
  WHERE replaced_by_row_id IS NOT NULL;
COMMENT ON COLUMN public.product_parent_ingredients.replaced_by_row_id IS
  'CMP2-10: on a row retired by a label form move, the row that replaced it. EPA refreshes match the replaced form to it.';

-- ---------------------------------------------------------------------------------------------
-- 2. The writer
-- ---------------------------------------------------------------------------------------------

-- Each correction states the row's whole resulting statement: {row_id, ingredient_id, strength_value, strength_unit,
-- strength_basis}; ingredient_id equal to the row's own keeps its form. The caller holds _lock_parent_chemistry.
-- All-or-nothing; every check is made against the product as it stood before this save; one version, one event.
CREATE FUNCTION public._apply_label_correction(p_parent_id uuid, p_corrections jsonb, p_epa_registration text,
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
  IF v_number IS NULL OR v_link.link_id IS NULL THEN
    RAISE EXCEPTION 'LABEL_REGISTRATION_NOT_ON_PRODUCT: pick which of "%"''s EPA numbers this label is for', v_parent.name;
  END IF;
  v_before := public._parent_chemistry_values(p_parent_id);
  v_start := ARRAY(SELECT ingredient_id FROM public.product_parent_ingredients WHERE parent_id = p_parent_id AND status = 'active');

  FOR v_entry IN SELECT e FROM jsonb_array_elements(p_corrections) e LOOP
    IF jsonb_typeof(v_entry) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'CHEMISTRY_CHANGE_INVALID: each correction is an object'; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_object_keys(v_entry) k
                WHERE k NOT IN ('row_id', 'ingredient_id', 'strength_value', 'strength_unit', 'strength_basis'))
       OR NOT (v_entry ?& ARRAY['row_id', 'ingredient_id', 'strength_value', 'strength_unit', 'strength_basis']) THEN
      RAISE EXCEPTION 'CHEMISTRY_CHANGE_INVALID: a label correction gives row_id, ingredient_id, strength_value, strength_unit and strength_basis';
    END IF;
    -- The label states the figure: no "unknown" here.
    IF jsonb_typeof(v_entry->'strength_value') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'LABEL_STRENGTH_REQUIRED: enter the strength the label states';
    END IF;
    v_s := public._chemistry_strength(v_entry - 'row_id' - 'ingredient_id'
             || jsonb_build_object('source', 'label', 'source_note', p_label_url), 'correct');
    IF scale((v_s->>'value')::numeric) > 10 THEN
      RAISE EXCEPTION 'CHEMISTRY_STRENGTH_INVALID: at most 10 decimal places';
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
         AND v_row.strength_basis = v_s->>'basis' AND v_row.source = 'label' AND v_row.source_note IS NOT DISTINCT FROM p_label_url THEN
        RAISE EXCEPTION 'CHEMISTRY_NO_CHANGE: nothing differs on that ingredient row';
      END IF;
      UPDATE public.product_parent_ingredients
         SET strength_value = (v_s->>'value')::numeric, strength_unknown = false, strength_unit = v_s->>'unit',
             strength_basis = v_s->>'basis', source = 'label', source_note = p_label_url,
             row_version = row_version + 1, updated_by = v_actor, updated_at = now()
       WHERE id = v_row.id;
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
        strength_basis, source, source_note, created_by, updated_by)
      VALUES (p_parent_id, v_new_id, (v_s->>'value')::numeric, false, v_s->>'unit', v_s->>'basis', 'label', p_label_url, v_actor, v_actor)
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
      'label_accepted_on', (SELECT r.label_accepted_on FROM public.epa_registrations r WHERE r.epa_registration = v_number),
      'row_ids', to_jsonb(v_rows), 'moves', v_moves)), v_actor)
  RETURNING id INTO v_event;
  RETURN jsonb_build_object('parent_id', p_parent_id, 'changed', true, 'chemistry_version', v_version + 1,
    'event_id', v_event, 'chemistry', v_after);
END;
$function$;
ALTER FUNCTION public._apply_label_correction(uuid, jsonb, text, text, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public._apply_label_correction(uuid, jsonb, text, text, text) FROM PUBLIC, anon, authenticated, service_role, metabase_ro;

-- ---------------------------------------------------------------------------------------------
-- 3. Preview and save (admin)
-- ---------------------------------------------------------------------------------------------

-- The chemistry fingerprint plus what the admin confirmed in the preview: the EPA number, the label link and each
-- size's name, role, active flag and EPA number. A save citing anything else is refused CHEMISTRY_PREVIEW_CHANGED.
CREATE FUNCTION public._label_correction_fingerprint(p_parent_id uuid, p_corrections jsonb, p_epa_registration text,
  p_label_url text)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $function$
  SELECT md5(jsonb_build_array(public._chemistry_preview_fingerprint(p_parent_id, p_corrections),
    public._normalize_epa_registration(p_epa_registration), btrim(p_label_url),
    COALESCE((SELECT jsonb_agg(jsonb_build_array(p.id, p.product_name, m.size_role, p.is_active, p.epa_registration)
                ORDER BY p.id)
               FROM public.product_parent_members m JOIN public.products p ON p.id = m.product_id
              WHERE m.parent_id = p_parent_id), '[]'::jsonb))::text);
$function$;
ALTER FUNCTION public._label_correction_fingerprint(uuid, jsonb, text, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public._label_correction_fingerprint(uuid, jsonb, text, text) FROM PUBLIC, anon, authenticated, service_role, metabase_ro;

CREATE FUNCTION public.preview_parent_label_correction(p_parent_id uuid, p_corrections jsonb, p_epa_registration text,
  p_label_url text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $function$
DECLARE
  v_actor uuid := public._product_parent_require_admin();
  v_parent record;
  v_version bigint;
  v_fingerprint text;
  v_before jsonb;
  v_sizes jsonb;
  v_result jsonb;
  v_refusal text;
BEGIN
  SELECT id, name, is_active INTO v_parent FROM public.product_parents WHERE id = p_parent_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'PRODUCT_PARENT_NOT_FOUND'; END IF;
  v_version := COALESCE((SELECT chemistry_version FROM public.product_parent_chemistry_state WHERE parent_id = p_parent_id), 0);
  v_fingerprint := public._label_correction_fingerprint(p_parent_id, p_corrections, p_epa_registration, p_label_url);
  v_before := public._parent_chemistry_values(p_parent_id);
  BEGIN
    PERFORM public._lock_parent_chemistry(p_parent_id, v_version);
    -- Everything shown is read under the lock, so it matches what the save will see.
    SELECT id, name, is_active INTO v_parent FROM public.product_parents WHERE id = p_parent_id;
    v_fingerprint := public._label_correction_fingerprint(p_parent_id, p_corrections, p_epa_registration, p_label_url);
    v_before := public._parent_chemistry_values(p_parent_id);
    v_sizes := COALESCE((SELECT jsonb_agg(jsonb_build_object('product_id', p.id, 'product_name', p.product_name,
                 'size_role', m.size_role, 'is_active', p.is_active, 'epa_registration', p.epa_registration)
                 ORDER BY p.product_name, p.id)
                FROM public.product_parent_members m JOIN public.products p ON p.id = m.product_id
               WHERE m.parent_id = p_parent_id), '[]'::jsonb);
    v_result := public._apply_label_correction(p_parent_id, p_corrections, p_epa_registration, btrim(p_label_url), NULL);
    RAISE EXCEPTION 'CRX_PREVIEW_ROLLBACK' USING ERRCODE = 'P0099';
  EXCEPTION
    WHEN SQLSTATE 'P0099' THEN NULL;
    WHEN raise_exception OR check_violation OR unique_violation OR foreign_key_violation OR not_null_violation
         OR invalid_text_representation OR numeric_value_out_of_range OR data_exception THEN
      v_result := NULL;
      v_refusal := SQLERRM;
  END;
  RETURN jsonb_build_object('parent_id', p_parent_id, 'parent_name', v_parent.name, 'is_active', v_parent.is_active,
    -- A refused preview hands back no fingerprint, so it can never authorize a save.
    'chemistry_version', v_version, 'preview_fingerprint', CASE WHEN v_refusal IS NULL THEN v_fingerprint END,
    'before', v_before, 'after', v_result->'chemistry', 'refusal', v_refusal, 'sizes', COALESCE(v_sizes, '[]'::jsonb));
END;
$function$;
ALTER FUNCTION public.preview_parent_label_correction(uuid, jsonb, text, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.preview_parent_label_correction(uuid, jsonb, text, text) FROM PUBLIC, anon, authenticated, service_role, metabase_ro;
GRANT EXECUTE ON FUNCTION public.preview_parent_label_correction(uuid, jsonb, text, text) TO authenticated;

-- p_idempotency_key is required (DEFAULT NULL only for the signature convention): a lost response is retried with
-- the same key and returns the saved result instead of CHEMISTRY_STALE.
CREATE FUNCTION public.correct_parent_chemistry_from_label(p_parent_id uuid, p_expected_chemistry_version bigint,
  p_expected_preview_fingerprint text, p_corrections jsonb, p_epa_registration text, p_label_url text, p_reason text,
  p_idempotency_key text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $function$
DECLARE
  v_actor uuid := public._product_parent_require_admin();
  v_fp text := md5(jsonb_build_object('actor_id', auth.uid(), 'parent_id', p_parent_id,
    'expected_chemistry_version', p_expected_chemistry_version, 'expected_preview_fingerprint', p_expected_preview_fingerprint,
    'corrections', p_corrections, 'epa_registration', p_epa_registration, 'label_url', p_label_url, 'reason', p_reason)::text);
  v_existing jsonb;
  v_reason text;
  v_result jsonb;
BEGIN
  -- Refuses a missing key, waits for an identical retry still running, refuses a reused key with other content.
  v_existing := public._product_parent_replay(p_idempotency_key, 'correct_parent_chemistry_from_label', v_fp);
  IF v_existing IS NOT NULL THEN RETURN v_existing; END IF;
  v_reason := public._product_parent_reason(p_reason, 'reason', true);
  PERFORM public._lock_parent_chemistry(p_parent_id, p_expected_chemistry_version);
  IF p_expected_preview_fingerprint IS DISTINCT FROM
     public._label_correction_fingerprint(p_parent_id, p_corrections, p_epa_registration, p_label_url) THEN
    RAISE EXCEPTION 'CHEMISTRY_PREVIEW_CHANGED: a size, ingredient, EPA number or link changed since the preview; preview again';
  END IF;
  v_result := public._apply_label_correction(p_parent_id, p_corrections, p_epa_registration, btrim(p_label_url), v_reason);
  PERFORM public.save_idempotency(p_idempotency_key, 'correct_parent_chemistry_from_label',
    jsonb_build_object('actor_id', auth.uid(), 'request_fingerprint', v_fp, 'response', v_result));
  RETURN v_result;
END;
$function$;
ALTER FUNCTION public.correct_parent_chemistry_from_label(uuid, bigint, text, jsonb, text, text, text, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.correct_parent_chemistry_from_label(uuid, bigint, text, jsonb, text, text, text, text) FROM PUBLIC, anon, authenticated, service_role, metabase_ro;
GRANT EXECUTE ON FUNCTION public.correct_parent_chemistry_from_label(uuid, bigint, text, jsonb, text, text, text, text) TO authenticated;

-- ---------------------------------------------------------------------------------------------
-- 4. EPA proposals: a replaced form is a difference, not a missing chemical
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public._epa_proposal_items(p_parent_id uuid, p_number text, p_input jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $function$
DECLARE
  v_items jsonb := '[]'::jsonb;
  v_reg public.epa_registrations;
  v_ing jsonb;
  v_row record;
  v_matched uuid[] := '{}';
  v_ids uuid[];
  v_class text;
  v_s numeric;
  v_note text := 'EPA lookup of ' || p_number;
  v_label jsonb := p_input->'label';
  v_date date;
  v_url text;
  v_dclass text;
  v_change jsonb;
BEGIN
  -- Ingredients. CAS matches first, then names (lower case, spaces collapsed) against the parent's own rows only.
  FOR v_ing IN SELECT e FROM jsonb_array_elements(p_input->'ingredients') e ORDER BY (e->>'cas') IS NULL, e->>'key' LOOP
    v_s := (v_ing->>'strength')::numeric;
    IF char_length(v_ing->>'name') > 200 THEN
      -- Longer than an ingredient name can be stored (Sol, 2026-11-11): shown, never written. Its CAS still finds the
      -- parent's row, so that row is shown beside it and not reported missing from EPA (Taha, #1810, 2026-11-12).
      -- With no CAS the lookup finds nothing (cas = NULL), which also clears the previous entry's row.
      SELECT ppi.id, ppi.ingredient_id, ppi.strength_value, ppi.strength_unit, ppi.strength_basis, ppi.source, a.name, a.cas
        INTO v_row
        FROM public.product_parent_ingredients ppi JOIN public.active_ingredients a ON a.id = ppi.ingredient_id
       WHERE ppi.parent_id = p_parent_id AND ppi.status = 'active' AND a.cas = v_ing->>'cas';
      IF v_row.id IS NOT NULL THEN v_matched := v_matched || v_row.id; END IF;
      v_items := v_items || jsonb_build_array(jsonb_build_object('item_id', 'ing:' || (v_ing->>'key'), 'kind', 'ingredient',
        'class', 'epa_conflict', 'epa', v_ing, 'current', CASE WHEN v_row.id IS NOT NULL THEN to_jsonb(v_row) END,
        'accept_default', false, 'note', 'EPA''s ingredient name is longer than 200 characters.'));
      CONTINUE;
    END IF;
    IF (v_ing->>'ambiguous')::boolean THEN
      -- EPA gives this name with several CAS numbers and once with none: that entry names no one chemical.
      v_items := v_items || jsonb_build_array(jsonb_build_object('item_id', 'ing:' || (v_ing->>'key'), 'kind', 'ingredient',
        'class', 'epa_conflict', 'epa', v_ing, 'current', NULL, 'accept_default', false,
        'note', 'EPA lists ' || (v_ing->>'name') || ' under more than one CAS number and once with none.'));
      CONTINUE;
    END IF;
    IF v_ing->>'cas' IS NOT NULL THEN
      SELECT ppi.id, ppi.ingredient_id, ppi.strength_value, ppi.strength_unit, ppi.strength_basis, ppi.source, a.name, a.cas
        INTO v_row
        FROM public.product_parent_ingredients ppi JOIN public.active_ingredients a ON a.id = ppi.ingredient_id
       WHERE ppi.parent_id = p_parent_id AND ppi.status = 'active' AND a.cas = v_ing->>'cas';
      IF v_row.id IS NULL THEN
        -- A same-name row with no CAS would become a second row for one chemical: shown, not written.
        SELECT ppi.id, ppi.ingredient_id, ppi.strength_value, ppi.strength_unit, ppi.strength_basis, ppi.source, a.name, a.cas
          INTO v_row
          FROM public.product_parent_ingredients ppi JOIN public.active_ingredients a ON a.id = ppi.ingredient_id
         WHERE ppi.parent_id = p_parent_id AND ppi.status = 'active' AND a.cas IS NULL
           AND lower(regexp_replace(btrim(a.name), '\s+', ' ', 'g')) = lower(v_ing->>'name')
           AND ppi.id <> ALL (v_matched)
         ORDER BY ppi.id LIMIT 1;
        IF v_row.id IS NOT NULL THEN
          v_matched := v_matched || v_row.id;
          v_items := v_items || jsonb_build_array(jsonb_build_object('item_id', 'ing:' || (v_ing->>'key'), 'kind', 'ingredient',
            'class', 'differs_identity', 'epa', v_ing, 'current', to_jsonb(v_row), 'accept_default', false,
            'note', 'Your ingredient has no CAS number; EPA gives ' || (v_ing->>'cas') || '. Correct the ingredient to link them.'));
          CONTINUE;
        END IF;
      END IF;
    ELSE
      v_ids := ARRAY(SELECT ppi.id
        FROM public.product_parent_ingredients ppi JOIN public.active_ingredients a ON a.id = ppi.ingredient_id
       WHERE ppi.parent_id = p_parent_id AND ppi.status = 'active'
         AND lower(regexp_replace(btrim(a.name), '\s+', ' ', 'g')) = lower(v_ing->>'name'));
      IF cardinality(v_ids) > 1 THEN
        -- Several of the parent's rows share this name and EPA gives no CAS: no row can be chosen, so none is written
        -- and none is reported missing (Codex App, 2026-11-11).
        v_matched := v_matched || v_ids;
        v_items := v_items || jsonb_build_array(jsonb_build_object('item_id', 'ing:' || (v_ing->>'key'), 'kind', 'ingredient',
          'class', 'epa_conflict', 'epa', v_ing, 'current', NULL, 'accept_default', false,
          'note', 'More than one of your ingredients is named ' || (v_ing->>'name') || ' and EPA gives no CAS number.'));
        CONTINUE;
      END IF;
      SELECT ppi.id, ppi.ingredient_id, ppi.strength_value, ppi.strength_unit, ppi.strength_basis, ppi.source, a.name, a.cas
        INTO v_row
        FROM public.product_parent_ingredients ppi JOIN public.active_ingredients a ON a.id = ppi.ingredient_id
       WHERE ppi.id = v_ids[1];
    END IF;

    -- CMP2-10: an entry that matches no active row, for a chemical a label form move replaced on this product, is
    -- matched to the row now standing in for it (following repeat moves): shown, never written, never "missing".
    IF v_row.id IS NULL AND NOT COALESCE((v_ing->>'conflict')::boolean, false) THEN
      v_ids := ARRAY(
        WITH RECURSIVE chain(row_id, depth) AS (
          SELECT r.replaced_by_row_id, 1
            FROM public.product_parent_ingredients r JOIN public.active_ingredients a ON a.id = r.ingredient_id
           WHERE r.parent_id = p_parent_id AND r.status = 'retired' AND r.replaced_by_row_id IS NOT NULL
             AND CASE WHEN v_ing->>'cas' IS NOT NULL THEN a.cas = v_ing->>'cas'
                      ELSE lower(regexp_replace(btrim(a.name), '\s+', ' ', 'g')) = lower(v_ing->>'name') END
          UNION
          SELECT n.replaced_by_row_id, c.depth + 1
            FROM chain c JOIN public.product_parent_ingredients n ON n.id = c.row_id
           WHERE n.parent_id = p_parent_id AND n.replaced_by_row_id IS NOT NULL AND c.depth < 1000)
        SELECT DISTINCT ppi.id FROM chain c JOIN public.product_parent_ingredients ppi ON ppi.id = c.row_id
         WHERE ppi.parent_id = p_parent_id AND ppi.status = 'active' ORDER BY ppi.id);
      -- History that never ends (a cycle or over 1000 moves) is a conflict for review. A chain whose last row was
      -- retired on purpose (the normal correction) counts as no history, so EPA offers the chemical as an add.
      IF cardinality(v_ids) = 0 AND EXISTS (
           WITH RECURSIVE walk(row_id, depth) AS (
             SELECT r.replaced_by_row_id, 1
               FROM public.product_parent_ingredients r JOIN public.active_ingredients a ON a.id = r.ingredient_id
              WHERE r.parent_id = p_parent_id AND r.status = 'retired' AND r.replaced_by_row_id IS NOT NULL
                AND CASE WHEN v_ing->>'cas' IS NOT NULL THEN a.cas = v_ing->>'cas'
                         ELSE lower(regexp_replace(btrim(a.name), '\s+', ' ', 'g')) = lower(v_ing->>'name') END
             UNION
             SELECT n.replaced_by_row_id, w.depth + 1
               FROM walk w JOIN public.product_parent_ingredients n ON n.id = w.row_id
              WHERE n.parent_id = p_parent_id AND n.replaced_by_row_id IS NOT NULL AND w.depth < 1000)
           SELECT 1 WHERE EXISTS (SELECT 1 FROM walk) AND NOT EXISTS (
             SELECT 1 FROM walk w JOIN public.product_parent_ingredients e ON e.id = w.row_id
              WHERE e.parent_id = p_parent_id AND e.replaced_by_row_id IS NULL)) THEN
        v_items := v_items || jsonb_build_array(jsonb_build_object('item_id', 'ing:' || (v_ing->>'key'), 'kind', 'ingredient',
          'class', 'epa_conflict', 'epa', v_ing, 'current', NULL, 'accept_default', false,
          'note', 'The label-correction history of ' || (v_ing->>'name') || ' on this product cannot be followed; review by hand.'));
        CONTINUE;
      ELSIF cardinality(v_ids) > 1 THEN
        v_matched := v_matched || v_ids;
        v_items := v_items || jsonb_build_array(jsonb_build_object('item_id', 'ing:' || (v_ing->>'key'), 'kind', 'ingredient',
          'class', 'epa_conflict', 'epa', v_ing, 'current', NULL, 'accept_default', false,
          'note', 'Label corrections replaced ' || (v_ing->>'name') || ' with more than one of your ingredients.'));
        CONTINUE;
      ELSIF cardinality(v_ids) = 1 THEN
        SELECT ppi.id, ppi.ingredient_id, ppi.strength_value, ppi.strength_unit, ppi.strength_basis, ppi.source, a.name, a.cas
          INTO v_row
          FROM public.product_parent_ingredients ppi JOIN public.active_ingredients a ON a.id = ppi.ingredient_id
         WHERE ppi.id = v_ids[1];
        v_items := v_items || jsonb_build_array(jsonb_build_object('item_id', 'ing:' || (v_ing->>'key'), 'kind', 'ingredient',
          'class', 'differs_identity', 'epa', v_ing, 'current', to_jsonb(v_row), 'accept_default', false,
          'note', 'A label correction replaced ' || (v_ing->>'name') || ' with ' || v_row.name || ' on this product; kept.'));
        v_matched := v_matched || v_row.id;
        CONTINUE;
      END IF;
    END IF;

    v_change := NULL;
    IF v_row.id IS NOT NULL AND v_row.id = ANY (v_matched) THEN
      v_class := 'epa_conflict';  -- two EPA entries land on one row
    ELSIF (v_ing->>'conflict')::boolean THEN
      v_class := 'epa_conflict';
    ELSIF v_row.id IS NULL THEN
      IF v_ing->>'cas' IS NOT NULL AND EXISTS (SELECT 1 FROM public.active_ingredients WHERE cas = v_ing->>'cas' AND status <> 'active') THEN
        v_class := 'ingredient_retired';
      ELSE
        v_class := CASE WHEN v_ing->>'cas' IS NOT NULL THEN 'add' ELSE 'add_name_only' END;
        v_change := jsonb_build_object('kind', 'ingredient', 'name', v_ing->>'name')
                 || CASE WHEN v_ing->>'cas' IS NOT NULL THEN jsonb_build_object('cas', v_ing->'cas') ELSE '{}'::jsonb END;
      END IF;
    ELSIF v_row.strength_value IS NOT DISTINCT FROM v_s AND v_row.strength_unit = 'pct_ww' AND v_row.strength_basis = 'active_ingredient' THEN
      v_class := 'confirm';
      v_change := jsonb_build_object('kind', 'ingredient', 'ingredient_id', v_row.ingredient_id);
    ELSIF v_row.source <> 'epa_lookup' THEN
      v_class := 'differs_typed';
    ELSIF v_row.strength_value IS NULL AND v_s IS NOT NULL THEN
      v_class := 'fill';
      v_change := jsonb_build_object('kind', 'ingredient', 'ingredient_id', v_row.ingredient_id);
    ELSE
      v_class := 'differs_epa';
    END IF;
    IF v_row.id IS NOT NULL THEN v_matched := v_matched || v_row.id; END IF;
    IF v_change IS NOT NULL THEN
      v_change := v_change || jsonb_build_object('strength_value', v_s, 'strength_unit', 'pct_ww',
        'strength_basis', 'active_ingredient', 'source', 'epa_lookup', 'source_note', v_note);
    END IF;
    v_items := v_items || jsonb_build_array(jsonb_build_object('item_id', 'ing:' || (v_ing->>'key'), 'kind', 'ingredient',
      'class', v_class, 'epa', v_ing, 'current', CASE WHEN v_row.id IS NOT NULL THEN to_jsonb(v_row) END,
      'accept_default', v_class IN ('add', 'fill', 'confirm'), 'note', v_ing->>'cas_note', 'change', v_change));
  END LOOP;

  -- Every entry that lands on a row another entry also landed on is a conflict, the first one too (Codex App,
  -- 2026-11-11): nothing is written for that row.
  SELECT COALESCE(jsonb_agg(CASE WHEN e->'current'->>'id' IN (
             SELECT e2->'current'->>'id' FROM jsonb_array_elements(v_items) e2
              WHERE e2->'current'->>'id' IS NOT NULL GROUP BY 1 HAVING count(*) > 1)
           THEN e || jsonb_build_object('class', 'epa_conflict', 'accept_default', false, 'change', NULL)
           ELSE e END ORDER BY o), '[]'::jsonb)
    INTO v_items FROM jsonb_array_elements(v_items) WITH ORDINALITY AS t(e, o);

  -- Parent rows EPA does not list: shown only.
  FOR v_row IN
    SELECT ppi.id, ppi.ingredient_id, ppi.strength_value, ppi.strength_unit, ppi.strength_basis, ppi.source, a.name, a.cas
      FROM public.product_parent_ingredients ppi JOIN public.active_ingredients a ON a.id = ppi.ingredient_id
     WHERE ppi.parent_id = p_parent_id AND ppi.status = 'active' AND ppi.id <> ALL (v_matched)
     ORDER BY ppi.ingredient_id
  LOOP
    v_items := v_items || jsonb_build_array(jsonb_build_object('item_id', 'missing:' || v_row.ingredient_id, 'kind', 'ingredient',
      'class', 'missing_from_epa', 'epa', NULL, 'current', to_jsonb(v_row), 'accept_default', false));
  END LOOP;

  -- Label facts, against the registration.
  SELECT * INTO v_reg FROM public.epa_registrations WHERE epa_registration = p_number;
  IF NOT FOUND THEN RAISE EXCEPTION 'EPA_REGISTRATION_MISSING: EPA registration % does not exist', p_number; END IF;

  IF jsonb_typeof(v_label->'signal_word') = 'string' THEN
    v_class := CASE WHEN v_reg.signal_word IS NULL THEN 'fill' WHEN v_reg.signal_word = v_label->>'signal_word' THEN 'confirm' ELSE 'differs' END;
    v_items := v_items || jsonb_build_array(jsonb_build_object('item_id', 'label:signal_word', 'kind', 'label', 'class', v_class,
      'epa', v_label->'signal_word', 'current', to_jsonb(v_reg.signal_word), 'accept_default', v_class <> 'differs',
      'change', CASE WHEN v_class = 'fill' THEN jsonb_build_object('signal_word', v_label->'signal_word')
                     WHEN v_class = 'confirm' THEN '{}'::jsonb END));
  END IF;
  IF v_label->>'rup_status' IS NOT NULL THEN
    -- Mason 2026-11-11: EPA "yes" over our "no" may be ticked (unticked by default); "no" over "yes" is never written.
    v_class := CASE WHEN v_reg.rup_status = 'unknown' THEN 'fill' WHEN v_reg.rup_status = v_label->>'rup_status' THEN 'confirm'
                    WHEN v_reg.rup_status = 'no' AND v_label->>'rup_status' = 'yes' THEN 'rup_upgrade' ELSE 'differs' END;
    v_items := v_items || jsonb_build_array(jsonb_build_object('item_id', 'label:rup_status', 'kind', 'label', 'class', v_class,
      'epa', v_label->'rup_status', 'current', to_jsonb(v_reg.rup_status), 'accept_default', v_class IN ('fill', 'confirm'),
      'note', CASE WHEN v_class = 'rup_upgrade' THEN 'EPA lists this product as restricted use; ticking records yes and lists past sales that need records.' END,
      'change', CASE WHEN v_class IN ('fill', 'rup_upgrade') THEN jsonb_build_object('rup_status', v_label->'rup_status')
                     WHEN v_class = 'confirm' THEN '{}'::jsonb END));
  END IF;
  -- Status is never written: the lookup has no cancellation date (D-T); shown as matches or differs.
  -- An unknown status never "matches" (Luna, 2026-11-11): EPA's answer is shown beside it as a difference.
  v_class := CASE WHEN v_reg.registration_status = 'unknown' THEN 'differs'
                  WHEN (v_label->>'is_cancelled')::boolean = (v_reg.registration_status = 'cancelled') THEN 'matches' ELSE 'differs' END;
  v_items := v_items || jsonb_build_array(jsonb_build_object('item_id', 'label:registration_status', 'kind', 'label', 'class', v_class,
    'epa', v_label->'is_cancelled', 'current', to_jsonb(v_reg.registration_status), 'accept_default', false,
    'note', CASE WHEN v_class = 'matches' THEN NULL
                 WHEN (v_label->>'is_cancelled')::boolean
                 THEN 'EPA lists this registration as cancelled; record the date on the registration. Selling is not blocked.'
                 ELSE 'EPA lists this registration as active.' END));
  -- One tick box for the label date and its link (sheet 3.4).
  v_date := (v_label->>'label_accepted_on')::date;
  v_url := v_label->>'label_url';
  v_dclass := CASE WHEN v_date IS NULL THEN NULL
                   WHEN v_reg.label_accepted_on IS NULL OR v_date > v_reg.label_accepted_on THEN 'fill'
                   WHEN v_date = v_reg.label_accepted_on THEN 'confirm' ELSE 'differs' END;
  v_change := NULL;
  IF v_dclass = 'fill' THEN
    v_class := 'fill';
    v_change := jsonb_build_object('label_accepted_on', v_date::text)
             || CASE WHEN v_url IS NOT NULL THEN jsonb_build_object('label_url', v_url) ELSE '{}'::jsonb END;
  ELSIF v_dclass = 'differs' THEN
    v_class := 'differs';
  ELSIF v_url IS NULL THEN
    v_class := v_dclass;  -- confirm, or no item when EPA gave neither
  ELSIF v_reg.label_url IS NULL AND v_dclass IS NULL AND v_reg.label_accepted_on IS NULL THEN
    -- An undated link is filled only onto a registration with no date either (Luna, 2026-11-11).
    v_class := 'fill';
    v_change := jsonb_build_object('label_url', v_url);
  ELSIF v_reg.label_url = v_url THEN
    v_class := 'confirm';
  ELSE
    v_class := 'differs';
  END IF;
  IF v_class IS NOT NULL THEN
    IF v_class = 'confirm' THEN v_change := '{}'::jsonb; END IF;
    v_items := v_items || jsonb_build_array(jsonb_build_object('item_id', 'label:label_document', 'kind', 'label', 'class', v_class,
      'epa', jsonb_build_object('label_accepted_on', v_date, 'label_url', v_url),
      'current', jsonb_build_object('label_accepted_on', v_reg.label_accepted_on, 'label_url', v_reg.label_url),
      'accept_default', v_class <> 'differs', 'note', v_label->>'date_note', 'change', v_change));
  ELSIF v_label->>'date_note' IS NOT NULL THEN
    v_items := v_items || jsonb_build_array(jsonb_build_object('item_id', 'label:label_document', 'kind', 'label', 'class', 'differs',
      'epa', NULL, 'current', jsonb_build_object('label_accepted_on', v_reg.label_accepted_on, 'label_url', v_reg.label_url),
      'accept_default', false, 'note', v_label->>'date_note'));
  END IF;
  RETURN v_items;
END;
$function$;

ALTER FUNCTION public._epa_proposal_items(uuid, text, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public._epa_proposal_items(uuid, text, jsonb) FROM PUBLIC, anon, authenticated, service_role, metabase_ro;

-- ---------------------------------------------------------------------------------------------
-- 5. Postflight
-- ---------------------------------------------------------------------------------------------

DO $postflight$
DECLARE
  f regprocedure;
BEGIN
  FOREACH f IN ARRAY ARRAY['public._apply_label_correction(uuid,jsonb,text,text,text)'::regprocedure,
    'public._label_correction_fingerprint(uuid,jsonb,text,text)'::regprocedure,
    'public.preview_parent_label_correction(uuid,jsonb,text,text)'::regprocedure,
    'public.correct_parent_chemistry_from_label(uuid,bigint,text,jsonb,text,text,text,text)'::regprocedure,
    'public._epa_proposal_items(uuid,text,jsonb)'::regprocedure]
  LOOP
    IF (SELECT proowner FROM pg_proc WHERE oid = f) <> 'postgres'::regrole
       OR NOT (SELECT prosecdef FROM pg_proc WHERE oid = f)
       OR (SELECT proconfig FROM pg_proc WHERE oid = f) IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
       OR has_function_privilege('anon', f, 'EXECUTE')
       OR has_function_privilege('service_role', f, 'EXECUTE')
       OR has_function_privilege('metabase_ro', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'POSTFLIGHT_FAIL: % owner, SECURITY DEFINER, search_path or grants wrong', f;
    END IF;
    -- Only the two admin RPCs are callable by signed-in users; the writer and the sorter by no app role.
    IF has_function_privilege('authenticated', f, 'EXECUTE')
       IS DISTINCT FROM (f::text LIKE '%preview_parent_label_correction(%' OR f::text LIKE '%correct_parent_chemistry_from_label(%') THEN
      RAISE EXCEPTION 'POSTFLIGHT_FAIL: % authenticated EXECUTE is wrong', f;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
       AND proname IN ('_apply_label_correction', '_label_correction_fingerprint', 'preview_parent_label_correction',
                       'correct_parent_chemistry_from_label', '_epa_proposal_items')) <> 5 THEN
    RAISE EXCEPTION 'POSTFLIGHT_FAIL: an extra overload exists';
  END IF;
  IF position('CMP2-10' IN (SELECT prosrc FROM pg_proc WHERE oid = 'public._epa_proposal_items(uuid,text,jsonb)'::regprocedure)) = 0
     OR position('Taha, #1810' IN (SELECT prosrc FROM pg_proc WHERE oid = 'public._epa_proposal_items(uuid,text,jsonb)'::regprocedure)) = 0 THEN
    RAISE EXCEPTION 'POSTFLIGHT_FAIL: the sorter body is wrong';
  END IF;
  IF EXISTS (SELECT 1 FROM public.product_parent_ingredients WHERE replaced_by_row_id IS NOT NULL) THEN
    RAISE EXCEPTION 'POSTFLIGHT_FAIL: replaced_by_row_id must start empty';
  END IF;
  RAISE NOTICE 'POSTFLIGHT_OK';
END
$postflight$;
