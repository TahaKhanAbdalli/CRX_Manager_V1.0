-- idempotency-body-check: exempt
-- (data-only: no function, policy or schema change, so there is no RPC to carry an idempotency key)
-- ============================================================================================================
-- CMP-2 data job, part A + C: link each salt / ester form to its acid (Mason, 2026-12-09, CMP2-9 "one time update";
-- worksheet approved "worksheet yes", 2026-12-09). Contract: docs/plans/2026-12-09-product-CMP2A-CONTRACT.md.
--
-- WHY: no active ingredient carries an acid link (live, 2026-12-09: 0 of 145), so a salt and its acid look like two
--   unrelated chemicals and acid-equivalent amounts cannot be computed. The admin ingredient screen cannot fill the
--   links: _edit_active_ingredient refuses acid-field edits on any ingredient an EPA-numbered product uses (D-Z), and
--   every ingredient in use is on an EPA-numbered product (live: 280 of 280 parents with chemistry).
-- WHAT (ingredient rows only; no product_parent_ingredients row changes):
--   1. Acid records: an existing ACTIVE ingredient with the acid's CAS is used and flagged is_parent_form; otherwise
--      one is created (name + CAS). Indole-3-butyric acid is flagged only (no form links to it).
--   2. Glufosinate: the record named "Glufosinate" carries CAS 77182-82-2, which is glufosinate-AMMONIUM. It is renamed
--      "Glufosinate-ammonium" and linked to a new "Glufosinate" acid record (CAS 51276-47-2).
--   3. Each form below gets canonical_ingredient_id = its acid, canonical_fraction = acid MW / form MW (PubChem;
--      spot-checked against labels: glyphosate IPA 4/5.4, K 4.8/5.88, clopyralid MEA 31/40.9, all within 0.002),
--      fraction_basis = 'acid_equivalent'. Diquat dibromide and paraquat dichloride link to the cation (labels state
--      the cation); the same column holds that share.
--   4. Events: one 'updated' or 'created' active_ingredient_events row per changed ingredient, and for every product
--      using a linked form a chemistry_version bump plus one 'corrected' product_chemistry_events row
--      (source_path 'ingredient_acid_links_fill'), the same event kinds the screen path writes (one per product, not per ingredient). _check_parent_chemistry
--      runs for each affected product.
--   Match: forms by CAS; the one form without a CAS ("Imazamox, sodium salt") by its unique name_key.
--   Refused, never guessed: a form or acid missing, matched twice, retired, or already linked to a different acid or
--   share; an acid CAS held by a retired record; a duplicate active name. A second run finds everything in place and writes nothing.
-- Locks: affected products, their sizes and chemistry state, then the ingredient-list advisory lock (writers' order).
-- Rollback: one reviewed migration that sets the linked forms back to NULL links, un-flags the acids this flagged,
--   renames "Glufosinate-ammonium" back and retires the acid records this created (none is used by a product row);
--   events stay. Nothing else is written.
-- ORDERING: after 20261209100000_product_chemistry and every older migration.
-- ============================================================================================================

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $fill$
DECLARE
  -- Mason, the approver (same ID as 20270304130000_ingredient_modes_of_action_load_topup).
  v_actor constant uuid := '22c1fc50-4d2a-4baa-8ff8-341c0c7edd4f';
  v_reason constant text := 'CMP-2 acid links, approved by Mason 2026-12-09 (worksheet yes)';
  v_evidence constant text := 'acid MW / form MW from PubChem; label acid-equivalent statements spot-checked';
  r record;
  v_id uuid;
  v_acid uuid;
  v_n int;
  v_old public.active_ingredients;
  v_new public.active_ingredients;
  v_parent uuid;
  v_version bigint;
  v_before jsonb := '{}'::jsonb;
  v_parents uuid[] := '{}';
  v_changed int := 0;
BEGIN
  -- Records who approved it, not a permission check. The actor columns carry no foreign key, so a database without
  -- this profile (staging, a rebuild) still records the ID; where it exists it must be an admin.
  IF EXISTS (SELECT 1 FROM public.profiles WHERE id = v_actor AND (role IS DISTINCT FROM 'admin' OR is_active IS NOT TRUE)) THEN
    RAISE EXCEPTION 'ACID_FILL_ACTOR: profile % is not an admin here; this list was approved by Mason', v_actor;
  END IF;

  -- Locks are taken after the lists below, in the chemistry writers' order (_lock_parent_chemistry): products first.

  CREATE TEMP TABLE acidfill_acids (name text PRIMARY KEY, cas text NOT NULL, id uuid) ON COMMIT DROP;
  INSERT INTO acidfill_acids (name, cas) VALUES
    ('2,4-D', '94-75-7'), ('Aminopyralid', '150114-71-9'), ('Clopyralid', '1702-17-6'), ('Dicamba', '1918-00-9'),
    ('Diflufenzopyr', '109293-97-2'), ('Diquat', '2764-72-9'), ('Fluroxypyr', '69377-81-7'),
    ('Glufosinate', '51276-47-2'), ('Glufosinate-P', '35597-44-5'), ('Glyphosate', '1071-83-6'),
    ('Imazamox', '114311-32-9'), ('Imazethapyr', '81335-77-5'), ('Iodosulfuron-methyl', '144550-06-1'),
    ('Mecoprop-P', '16484-77-8'), ('Paraquat', '4685-14-7'), ('Picloram', '1918-02-1'), ('Acifluorfen', '50594-66-6'),
    ('Bentazon', '25057-89-0'), ('Fomesafen', '72178-02-0'), ('Triclopyr', '55335-06-3'),
    ('Indole-3-butyric acid', '133-32-4');

  -- form CAS (NULL = match by name), form name, acid name, acid share
  CREATE TEMP TABLE acidfill_forms (cas text, name text NOT NULL, acid text NOT NULL, fraction numeric NOT NULL, id uuid)
    ON COMMIT DROP;
  INSERT INTO acidfill_forms (cas, name, acid, fraction) VALUES
    ('1928-43-4', '2,4-D, 2-ethylhexyl ester', '2,4-D', 0.6634),
    ('1929-73-3', '2,4-D, butoxyethyl ester', '2,4-D', 0.6881),
    ('1048373-72-3', '2,4-D, choline salt', '2,4-D', 0.6818),
    ('2008-39-1', '2,4-D, dimethylamine salt', '2,4-D', 0.8306),
    ('32341-80-3', '2,4-D, triisopropanolamine salt', '2,4-D', 0.5361),
    ('566191-87-5', 'Aminopyralid, potassium salt', 'Aminopyralid', 0.8446),
    ('566191-89-7', 'Aminopyralid, triisopropanolamine salt', 'Aminopyralid', 0.5197),
    ('1096483-37-2', 'Clopyralid, dimethylamine salt', 'Clopyralid', 0.8099),
    ('57754-85-5', 'Clopyralid, monoethanolamine salt', 'Clopyralid', 0.7587),
    ('104040-79-1', 'Dicamba, diglycolamine salt', 'Dicamba', 0.6777),
    ('2300-66-5', 'Dicamba, dimethylamine salt', 'Dicamba', 0.8306),
    ('1982-69-0', 'Dicamba, sodium salt', 'Dicamba', 0.9095),
    ('109293-98-3', 'Diflufenzopyr-sodium', 'Diflufenzopyr', 0.9383),
    ('85-00-7', 'Diquat dibromide', 'Diquat', 0.5355),
    ('81406-37-3', 'Fluroxypyr 1-methylheptyl ester', 'Fluroxypyr', 0.6945),
    ('73777-50-1', 'glufosinate-P-ammonium', 'Glufosinate-P', 0.9141),
    ('77182-82-2', 'Glufosinate-ammonium', 'Glufosinate', 0.9141),
    ('34494-04-7', 'Glyphosate, dimethylammonium salt', 'Glyphosate', 0.7895),
    ('38641-94-0', 'Glyphosate, isopropylamine salt', 'Glyphosate', 0.7410),
    ('70901-12-1', 'Glyphosate, potassium salt', 'Glyphosate', 0.8161),
    (NULL, 'Imazamox, sodium salt', 'Imazamox', 0.9328),
    ('101917-66-2', 'Imazethapyr, ammonium salt', 'Imazethapyr', 0.9444),
    ('144550-36-7', 'Iodosulfuron-methyl-sodium', 'Iodosulfuron-methyl', 0.9585),
    ('66423-09-4', 'MCPP-P, DMA salt', 'Mecoprop-P', 0.8264),
    ('1910-42-5', 'Paraquat dichloride', 'Paraquat', 0.7243),
    ('2545-60-0', 'Picloram, potassium salt', 'Picloram', 0.8640),
    ('6753-47-5', 'Picloram, triisopropanolamine salt', 'Picloram', 0.5581),
    ('62476-59-9', 'Sodium acifluorfen', 'Acifluorfen', 0.9427),
    ('50723-80-3', 'Sodium bentazon', 'Bentazon', 0.9162),
    ('108731-70-0', 'Sodium salt of fomesafen', 'Fomesafen', 0.9525),
    ('64700-56-7', 'Triclopyr, butoxyethyl ester', 'Triclopyr', 0.7193);

  -- An empty rebuild (proof databases replaying every migration) has none of these records: nothing to fix.
  -- Any database holding even one of them gets every strict check below.
  IF NOT EXISTS (SELECT 1 FROM public.active_ingredients i
                  WHERE i.cas IN (SELECT cas FROM acidfill_forms WHERE cas IS NOT NULL)
                     OR i.name_key IN (SELECT lower(regexp_replace(name, '\s+', ' ', 'g')) FROM acidfill_forms)) THEN
    RAISE NOTICE 'ACID_FILL_SKIPPED: no listed ingredient forms in this database';
    RETURN;
  END IF;

  -- Lock order matches _lock_parent_chemistry (20261209100000): every product using a listed form or acid, its
  -- sizes (share) and its chemistry state, in id order, then the ingredient-list advisory lock. A concurrent admin
  -- chemistry save then waits instead of deadlocking with this file.
  CREATE TEMP TABLE acidfill_parents ON COMMIT DROP AS
    SELECT DISTINCT ppi.parent_id FROM public.product_parent_ingredients ppi
      JOIN public.active_ingredients i ON i.id = ppi.ingredient_id
     WHERE ppi.status = 'active'
       AND (i.cas IN (SELECT cas FROM acidfill_forms WHERE cas IS NOT NULL UNION SELECT cas FROM acidfill_acids)
            OR i.name_key IN (SELECT lower(regexp_replace(name, '\s+', ' ', 'g')) FROM acidfill_forms WHERE cas IS NULL));
  PERFORM 1 FROM public.product_parents WHERE id IN (SELECT parent_id FROM acidfill_parents) ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.products p
   WHERE p.id IN (SELECT m.product_id FROM public.product_parent_members m WHERE m.parent_id IN (SELECT parent_id FROM acidfill_parents))
   ORDER BY p.id FOR SHARE;
  INSERT INTO public.product_parent_chemistry_state (parent_id, chemistry_version, updated_by)
    SELECT parent_id, 0, v_actor FROM acidfill_parents ORDER BY parent_id ON CONFLICT (parent_id) DO NOTHING;
  PERFORM 1 FROM public.product_parent_chemistry_state WHERE parent_id IN (SELECT parent_id FROM acidfill_parents)
   ORDER BY parent_id FOR UPDATE;
  PERFORM pg_advisory_xact_lock(hashtext('crx.active_ingredients'));
  -- A product that started using a listed ingredient between the list above and this lock would be missed.
  IF EXISTS (SELECT 1 FROM public.product_parent_ingredients ppi
               JOIN public.active_ingredients i ON i.id = ppi.ingredient_id
              WHERE ppi.status = 'active' AND ppi.parent_id NOT IN (SELECT parent_id FROM acidfill_parents)
                AND (i.cas IN (SELECT cas FROM acidfill_forms WHERE cas IS NOT NULL UNION SELECT cas FROM acidfill_acids)
                     OR i.name_key IN (SELECT lower(regexp_replace(name, '\s+', ' ', 'g')) FROM acidfill_forms WHERE cas IS NULL))) THEN
    RAISE EXCEPTION 'ACID_FILL_RACE: a product changed its ingredients while this ran; run it again';
  END IF;

  -- Step 2 first: free the name "Glufosinate" for the acid. Matched by the salt's CAS.
  SELECT count(*) INTO v_n FROM public.active_ingredients WHERE cas = '77182-82-2' AND status = 'active';
  IF v_n <> 1 THEN RAISE EXCEPTION 'ACID_FILL_MATCH: expected one active record with CAS 77182-82-2, found %', v_n; END IF;
  SELECT * INTO v_old FROM public.active_ingredients WHERE cas = '77182-82-2' AND status = 'active' FOR UPDATE;
  IF v_old.name = 'Glufosinate' THEN
    IF EXISTS (SELECT 1 FROM public.active_ingredients
                WHERE status = 'active' AND name_key = 'glufosinate-ammonium' AND id <> v_old.id) THEN
      RAISE EXCEPTION 'ACID_FILL_CONFLICT: an active record is already named Glufosinate-ammonium';
    END IF;
    -- Products' before-state is taken before the rename, so their events show the name they really had.
    FOR v_parent IN SELECT DISTINCT parent_id FROM public.product_parent_ingredients
                     WHERE ingredient_id = v_old.id AND status = 'active' LOOP
      IF NOT v_before ? v_parent::text THEN
        v_before := v_before || jsonb_build_object(v_parent::text, public._parent_chemistry_values(v_parent));
        v_parents := v_parents || v_parent;
      END IF;
    END LOOP;
    UPDATE public.active_ingredients SET name = 'Glufosinate-ammonium', row_version = row_version + 1,
           updated_by = v_actor, updated_at = now()
     WHERE id = v_old.id RETURNING * INTO v_new;
    INSERT INTO public.active_ingredient_events (ingredient_id, event_type, reason, evidence, before_values, after_values, changed_by)
    VALUES (v_old.id, 'updated', v_reason, 'CAS 77182-82-2 is glufosinate-ammonium',
            public._active_ingredient_values(v_old), public._active_ingredient_values(v_new), v_actor);
    v_changed := v_changed + 1;
  ELSIF v_old.name <> 'Glufosinate-ammonium' THEN
    RAISE EXCEPTION 'ACID_FILL_MATCH: CAS 77182-82-2 is named "%", expected Glufosinate or Glufosinate-ammonium', v_old.name;
  END IF;

  -- Step 1: acid records.
  FOR r IN SELECT * FROM acidfill_acids ORDER BY name LOOP
    IF EXISTS (SELECT 1 FROM public.active_ingredients WHERE cas = r.cas AND status <> 'active') THEN
      RAISE EXCEPTION 'ACID_FILL_MATCH: a retired record holds CAS % (%)', r.cas, r.name;
    END IF;
    SELECT count(*) INTO v_n FROM public.active_ingredients WHERE cas = r.cas AND status = 'active';
    IF v_n > 1 THEN RAISE EXCEPTION 'ACID_FILL_MATCH: % active records carry CAS % (%)', v_n, r.cas, r.name; END IF;
    IF v_n = 1 THEN
      SELECT * INTO v_old FROM public.active_ingredients WHERE cas = r.cas AND status = 'active' FOR UPDATE;
      IF v_old.canonical_ingredient_id IS NOT NULL THEN
        RAISE EXCEPTION 'ACID_FILL_CONFLICT: % (CAS %) is itself linked to another acid', v_old.name, r.cas;
      END IF;
      IF NOT v_old.is_parent_form THEN
        -- Flagging the acid changes what its products' rows mean (their % is now acid equivalent): record them too.
        FOR v_parent IN SELECT DISTINCT parent_id FROM public.product_parent_ingredients
                         WHERE ingredient_id = v_old.id AND status = 'active' LOOP
          IF NOT v_before ? v_parent::text THEN
            v_before := v_before || jsonb_build_object(v_parent::text, public._parent_chemistry_values(v_parent));
            v_parents := v_parents || v_parent;
          END IF;
        END LOOP;
        UPDATE public.active_ingredients SET is_parent_form = true, row_version = row_version + 1,
               updated_by = v_actor, updated_at = now()
         WHERE id = v_old.id RETURNING * INTO v_new;
        INSERT INTO public.active_ingredient_events (ingredient_id, event_type, reason, evidence, before_values, after_values, changed_by)
        VALUES (v_old.id, 'updated', v_reason, v_evidence, public._active_ingredient_values(v_old),
                public._active_ingredient_values(v_new), v_actor);
        v_changed := v_changed + 1;
      END IF;
      v_id := v_old.id;
    ELSE
      IF EXISTS (SELECT 1 FROM public.active_ingredients
                  WHERE status = 'active' AND name_key = lower(regexp_replace(r.name, '\s+', ' ', 'g'))) THEN
        RAISE EXCEPTION 'ACID_FILL_CONFLICT: an active record is already named % with another CAS', r.name;
      END IF;
      INSERT INTO public.active_ingredients (name, cas, is_parent_form, created_by, updated_by)
      VALUES (r.name, r.cas, true, v_actor, v_actor) RETURNING * INTO v_new;
      INSERT INTO public.active_ingredient_events (ingredient_id, event_type, reason, evidence, before_values, after_values, changed_by)
      VALUES (v_new.id, 'created', v_reason, v_evidence, NULL, public._active_ingredient_values(v_new), v_actor);
      v_changed := v_changed + 1;
      v_id := v_new.id;
    END IF;
    UPDATE acidfill_acids SET id = v_id WHERE name = r.name;
  END LOOP;

  -- Step 3: forms.
  FOR r IN SELECT * FROM acidfill_forms ORDER BY name LOOP
    IF r.cas IS NOT NULL THEN
      SELECT count(*) INTO v_n FROM public.active_ingredients WHERE cas = r.cas AND status = 'active';
      IF v_n <> 1 THEN RAISE EXCEPTION 'ACID_FILL_MATCH: expected one active % (CAS %), found %', r.name, r.cas, v_n; END IF;
      SELECT * INTO v_old FROM public.active_ingredients WHERE cas = r.cas AND status = 'active' FOR UPDATE;
    ELSE
      SELECT count(*) INTO v_n FROM public.active_ingredients
       WHERE status = 'active' AND name_key = lower(regexp_replace(r.name, '\s+', ' ', 'g'));
      IF v_n <> 1 THEN RAISE EXCEPTION 'ACID_FILL_MATCH: expected one active % by name, found %', r.name, v_n; END IF;
      SELECT * INTO v_old FROM public.active_ingredients
       WHERE status = 'active' AND name_key = lower(regexp_replace(r.name, '\s+', ' ', 'g')) FOR UPDATE;
    END IF;
    SELECT id INTO v_acid FROM acidfill_acids WHERE name = r.acid;
    -- Same rule as the admin edit (D-AA-3): no other active record of this name may name a different acid.
    IF EXISTS (SELECT 1 FROM public.active_ingredients
                WHERE status = 'active' AND name_key = v_old.name_key AND id <> v_old.id
                  AND canonical_ingredient_id IS DISTINCT FROM v_acid) THEN
      RAISE EXCEPTION 'ACID_FILL_CONFLICT: another active record is named %', v_old.name;
    END IF;
    IF v_old.canonical_ingredient_id = v_acid AND v_old.canonical_fraction = r.fraction THEN
      CONTINUE;  -- already in place (second run)
    END IF;
    IF v_old.canonical_ingredient_id IS NOT NULL OR v_old.is_parent_form THEN
      RAISE EXCEPTION 'ACID_FILL_CONFLICT: % already has acid settings that differ from this list', v_old.name;
    END IF;
    -- Product state before, for the chemistry events.
    FOR v_parent IN SELECT DISTINCT parent_id FROM public.product_parent_ingredients
                     WHERE ingredient_id = v_old.id AND status = 'active' LOOP
      IF NOT v_before ? v_parent::text THEN
        v_before := v_before || jsonb_build_object(v_parent::text, public._parent_chemistry_values(v_parent));
        v_parents := v_parents || v_parent;
      END IF;
    END LOOP;
    UPDATE public.active_ingredients
       SET canonical_ingredient_id = v_acid, canonical_fraction = r.fraction, fraction_basis = 'acid_equivalent',
           row_version = row_version + 1, updated_by = v_actor, updated_at = now()
     WHERE id = v_old.id RETURNING * INTO v_new;
    INSERT INTO public.active_ingredient_events (ingredient_id, event_type, reason, evidence, before_values, after_values, changed_by)
    VALUES (v_old.id, 'updated', v_reason, v_evidence, public._active_ingredient_values(v_old),
            public._active_ingredient_values(v_new), v_actor);
    v_changed := v_changed + 1;
  END LOOP;

  -- Step 4: one chemistry event per affected product.
  FOREACH v_parent IN ARRAY v_parents LOOP
    PERFORM public._check_parent_chemistry(v_parent);
    INSERT INTO public.product_parent_chemistry_state (parent_id, chemistry_version, updated_by)
    VALUES (v_parent, 0, v_actor) ON CONFLICT (parent_id) DO NOTHING;
    UPDATE public.product_parent_chemistry_state
       SET chemistry_version = chemistry_version + 1, updated_by = v_actor, updated_at = now()
     WHERE parent_id = v_parent
    RETURNING chemistry_version INTO v_version;
    INSERT INTO public.product_chemistry_events (parent_id, event_type, chemistry_version, reason, evidence,
      before_values, after_values, changed_by)
    VALUES (v_parent, 'corrected', v_version, v_reason, v_evidence, v_before->v_parent::text,
      public._parent_chemistry_values(v_parent) || jsonb_build_object('source_path', 'ingredient_acid_links_fill'),
      v_actor);
  END LOOP;

  -- Postcondition: every listed form points at its acid with its share; every listed acid is a flagged acid.
  IF EXISTS (SELECT 1 FROM acidfill_forms f JOIN acidfill_acids a ON a.name = f.acid
              WHERE NOT EXISTS (SELECT 1 FROM public.active_ingredients i
                                 WHERE i.status = 'active' AND i.canonical_ingredient_id = a.id
                                   AND i.canonical_fraction = f.fraction
                                   AND (i.cas = f.cas OR (f.cas IS NULL
                                        AND i.name_key = lower(regexp_replace(f.name, '\s+', ' ', 'g'))))))
     OR EXISTS (SELECT 1 FROM acidfill_acids a JOIN public.active_ingredients i ON i.id = a.id WHERE NOT i.is_parent_form) THEN
    RAISE EXCEPTION 'ACID_FILL_POSTCONDITION: a listed form or acid is not in its expected state';
  END IF;

  RAISE NOTICE 'ACID_FILL_DONE ingredients_changed=% products_corrected=%', v_changed, cardinality(v_parents);
END;
$fill$;
