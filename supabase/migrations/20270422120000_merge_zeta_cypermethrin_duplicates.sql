-- idempotency-body-check: exempt
-- (data-only: no function, policy or schema change; each call it makes passes its own fixed idempotency key)
-- ============================================================================================================
-- #2515: merge the three duplicate Zeta-Cypermethrin ingredient records into one (contract:
-- docs/plans/2026-12-09-zeta-cypermethrin-merge-CONTRACT.md). Mason approves this merge (D-AA: merges are queued for
-- him, never automatic); the live apply waits for his explicit yes.
--
-- The EPA batch fill (2026-11-24) created one record per product, none with a CAS, so the MOA-1 group loads, which match
-- by name only when exactly one active record has that name, skipped Zeta-Cypermethrin. Live, read-only 2026-12-09:
--   kept   adbebef3-03f3-487d-b69e-e1754c903a8f  Mustang Maxx      affadb16-5b89-4f14-b691-5d43dc39f635  row 5116346f-d3ff-4331-9c57-025f3cbfca4d  9.15 % w/w
--   merged 44eeb632-988b-4cac-beb2-0ad9f3505209  Hero              35431542-4886-445c-ac75-17ed4459d895  row cf843e34-7821-44bd-a8db-4880f50e55a8  3.75 % w/w
--   merged 8f53f9ff-7675-4b36-895e-5ba30deed017  Gen Mustang Maxx  8e5bc16d-dccb-4ccb-b038-21a2b2b6d322  row 6e64d860-af78-4246-b8fd-cdb46aee5a26  9.15 % w/w
-- All: no CAS, no acid-form link either way, no group, record row_version 1, chemistry_version 1, active basis,
-- source epa_lookup; each product carries an EPA number (so the swap copies everything unchanged); Hero also has
-- Bifenthrin. Chemical identity: each record came from the EPA lookup of that product's own registration
-- (279-3426, 279-3315, 91234-259), all declaring zeta-cypermethrin.
--
-- It writes nothing itself: as Mason (signed in for this transaction only) it calls the reviewed functions the admin
-- screens use, with all their checks: preview_parent_chemistry_correction + correct_parent_chemistry (the same-name
-- swap of 20270306130000: the old product row is retired, a new one on the kept record carries the same strength,
-- unit, basis, source, note and groups; one 'corrected' chemistry event), then retire_active_ingredient (refuses while
-- anything still uses the record; one 'retired' ingredient event). Nothing is deleted. One DO block: all or nothing.
-- Staging and fresh databases (none of the three records present) skip with a NOTICE; a partial set refuses.
-- Re-run: once merged it reports ZETA_MERGE: already merged and writes nothing. Any other state refuses whole.
-- Rollback: a new reviewed migration that reactivates the two records (reactivate_active_ingredient) and swaps each
-- product back, while all three records still have no CAS and the same groups (so before the CAS or IRAC 3A fill).
-- The reverse swap adds new product rows; these stay as history.
-- Not here: the kept record's CAS and its IRAC 3A group (follow-ups on #2515), and the D747 pair.
-- ============================================================================================================

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $merge$
DECLARE
  -- Mason's admin profile: records who approved the merge; the called functions still run their own admin check.
  c_mason constant uuid := '22c1fc50-4d2a-4baa-8ff8-341c0c7edd4f';
  c_keep constant uuid := 'adbebef3-03f3-487d-b69e-e1754c903a8f';
  c_dups constant uuid[] := ARRAY['44eeb632-988b-4cac-beb2-0ad9f3505209', '8f53f9ff-7675-4b36-895e-5ba30deed017']::uuid[];
  c_parents constant uuid[] := ARRAY['affadb16-5b89-4f14-b691-5d43dc39f635', '35431542-4886-445c-ac75-17ed4459d895',
                                     '8e5bc16d-dccb-4ccb-b038-21a2b2b6d322']::uuid[];
  c_reason constant text := 'Duplicate Zeta-Cypermethrin record merged into adbebef3 (#2515, approved by Mason)';
  c_evidence constant text := 'Same chemical, same name, no CAS on any record; the EPA lookup of each product''s own registration created one record per product';
  v_dup record;
  v_r jsonb;
  v_changes jsonb;
BEGIN
  -- Staging and fresh databases do not have these production records.
  IF NOT EXISTS (SELECT 1 FROM public.active_ingredients WHERE id = c_keep OR id = ANY (c_dups)) THEN
    RAISE NOTICE 'ZETA_MERGE: the Zeta-Cypermethrin records are not in this database; skipping';
    RETURN;
  END IF;

  -- Locks in the chemistry editor's order (_lock_parent_chemistry): the products, their chemistry state, then the
  -- shared ingredient lock. The products' sizes are locked by the called functions while the products are held.
  PERFORM 1 FROM public.product_parents WHERE id = ANY (c_parents) ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.product_parent_chemistry_state WHERE parent_id = ANY (c_parents) ORDER BY parent_id FOR UPDATE;
  PERFORM pg_advisory_xact_lock(hashtext('crx.active_ingredients'));

  -- Already merged: exactly the reviewed end state (the kept record may since have gained its CAS or groups).
  IF (SELECT count(*) FROM public.active_ingredients WHERE id = ANY (c_dups) AND status = 'retired') = 2
     AND (SELECT array_agg(id) FROM public.active_ingredients WHERE name_key = 'zeta-cypermethrin' AND status = 'active') = ARRAY[c_keep]
     AND (SELECT count(DISTINCT parent_id) FROM public.product_parent_ingredients
           WHERE ingredient_id = c_keep AND status = 'active' AND parent_id = ANY (c_parents)) = 3
     AND NOT EXISTS (SELECT 1 FROM public.product_parent_ingredients WHERE ingredient_id = ANY (c_dups) AND status = 'active')
     AND (SELECT count(DISTINCT parent_id) FROM public.product_chemistry_events
           WHERE reason = c_reason AND event_type = 'corrected' AND changed_by = c_mason
             AND parent_id IN ('35431542-4886-445c-ac75-17ed4459d895', '8e5bc16d-dccb-4ccb-b038-21a2b2b6d322')) = 2 THEN
    RAISE NOTICE 'ZETA_MERGE: already merged; nothing written';
    RETURN;
  END IF;

  -- Preflight: live must still be exactly what was reviewed.
  IF (SELECT count(*) FROM public.active_ingredients
       WHERE id IN (c_keep, c_dups[1], c_dups[2]) AND name_key = 'zeta-cypermethrin' AND status = 'active' AND cas IS NULL
         AND canonical_ingredient_id IS NULL AND canonical_fraction IS NULL AND fraction_basis IS NULL AND NOT is_parent_form
         AND row_version = 1) <> 3
     OR (SELECT count(*) FROM public.active_ingredients WHERE name_key = 'zeta-cypermethrin') <> 3
     OR EXISTS (SELECT 1 FROM public.active_ingredient_modes_of_action WHERE ingredient_id IN (c_keep, c_dups[1], c_dups[2]))
     OR EXISTS (SELECT 1 FROM public.active_ingredients WHERE canonical_ingredient_id IN (c_keep, c_dups[1], c_dups[2]))
     OR EXISTS (SELECT 1 FROM public.product_parent_modes_of_action WHERE ingredient_id IN (c_keep, c_dups[1], c_dups[2]))
     OR (SELECT count(*) FROM public.product_parent_ingredients WHERE ingredient_id IN (c_keep, c_dups[1], c_dups[2])) <> 3
     OR (SELECT count(*) FROM public.product_parent_ingredients p
          JOIN (VALUES ('5116346f-d3ff-4331-9c57-025f3cbfca4d'::uuid, 'affadb16-5b89-4f14-b691-5d43dc39f635'::uuid, c_keep, 9.15, 'EPA lookup of 279-3426'),
                       ('cf843e34-7821-44bd-a8db-4880f50e55a8', '35431542-4886-445c-ac75-17ed4459d895', c_dups[1], 3.75, 'EPA lookup of 279-3315'),
                       ('6e64d860-af78-4246-b8fd-cdb46aee5a26', '8e5bc16d-dccb-4ccb-b038-21a2b2b6d322', c_dups[2], 9.15, 'EPA lookup of 91234-259'))
               AS e(row_id, parent_id, ingredient_id, strength, note) ON e.row_id = p.id
          WHERE p.parent_id = e.parent_id AND p.ingredient_id = e.ingredient_id AND p.status = 'active'
            AND p.strength_value = e.strength AND NOT p.strength_unknown AND p.strength_unit = 'pct_ww'
            AND p.strength_basis = 'active_ingredient' AND p.source = 'epa_lookup' AND p.source_note = e.note
            AND p.row_version = 1) <> 3
     OR (SELECT count(*) FROM public.product_parent_chemistry_state
          WHERE parent_id = ANY (c_parents) AND chemistry_version = 1) <> 3
     OR (SELECT count(*) FROM public.product_parent_ingredients
          WHERE parent_id = '35431542-4886-445c-ac75-17ed4459d895' AND status = 'active') <> 2
     OR (SELECT count(*) FROM public.product_parent_ingredients
          WHERE parent_id = '8e5bc16d-dccb-4ccb-b038-21a2b2b6d322' AND status = 'active') <> 1 THEN
    RAISE EXCEPTION 'ZETA_MERGE_PREFLIGHT: the Zeta-Cypermethrin records or their product rows changed since review; nothing written';
  END IF;
  -- Both products must carry an EPA number: only then does the swap copy strength, unit, basis, source and note
  -- unchanged (on an un-numbered product it would take them from the request and re-type the source).
  -- _parent_chemistry_epa_refusal returns its CHEMISTRY_FROM_EPA_ONLY text exactly when the product HAS an EPA
  -- number, and NULL when it has none, so NULL here is the refusal case.
  IF public._parent_chemistry_epa_refusal('35431542-4886-445c-ac75-17ed4459d895') IS NULL
     OR public._parent_chemistry_epa_refusal('8e5bc16d-dccb-4ccb-b038-21a2b2b6d322') IS NULL THEN
    RAISE EXCEPTION 'ZETA_MERGE_PREFLIGHT: Hero and Gen Mustang Maxx must both carry an EPA number; nothing written';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = c_mason AND role = 'admin' AND is_active) THEN
    RAISE EXCEPTION 'ZETA_MERGE_PREFLIGHT: the approver profile is not an active admin here';
  END IF;

  -- Signed in as Mason for this transaction only; cleared below. Both settings: the scalar one wins when present.
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', c_mason, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', c_mason::text, true);
  IF auth.uid() IS DISTINCT FROM c_mason OR NOT public.is_admin() THEN
    RAISE EXCEPTION 'ZETA_MERGE_PREFLIGHT: could not act as the approver';
  END IF;

  FOR v_dup IN SELECT * FROM (VALUES
      (c_dups[1], '35431542-4886-445c-ac75-17ed4459d895'::uuid, 'cf843e34-7821-44bd-a8db-4880f50e55a8'::uuid),
      (c_dups[2], '8e5bc16d-dccb-4ccb-b038-21a2b2b6d322', '6e64d860-af78-4246-b8fd-cdb46aee5a26'))
      AS d(ingredient_id, parent_id, row_id) LOOP
    v_changes := jsonb_build_array(jsonb_build_object('kind', 'ingredient', 'action', 'swap', 'row_id', v_dup.row_id, 'ingredient_id', c_keep));
    v_r := public.preview_parent_chemistry_correction(v_dup.parent_id, v_changes);
    IF v_r->>'refusal' IS NOT NULL OR v_r->>'preview_fingerprint' IS NULL OR (v_r->>'changed')::boolean IS NOT TRUE
       OR (v_r->>'chemistry_version')::bigint <> 1 OR COALESCE(jsonb_array_length(v_r->'created_ingredients'), 0) <> 0 THEN
      RAISE EXCEPTION 'ZETA_MERGE_REFUSED: product %: %', v_dup.parent_id, COALESCE(v_r->>'refusal', 'preview did not match the reviewed swap');
    END IF;
    v_r := public.correct_parent_chemistry(v_dup.parent_id, 1, v_r->>'preview_fingerprint', v_changes, c_reason, c_evidence,
      'zeta-merge-2515:correct:' || v_dup.parent_id);
    IF (v_r->>'changed')::boolean IS NOT TRUE OR (v_r->>'chemistry_version')::bigint <> 2 THEN
      RAISE EXCEPTION 'ZETA_MERGE_POSTCONDITION: product % did not save the swap', v_dup.parent_id;
    END IF;
    PERFORM public.retire_active_ingredient(v_dup.ingredient_id, 1, c_reason, 'zeta-merge-2515:retire:' || v_dup.ingredient_id);
  END LOOP;

  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);

  -- Postcondition: one active record; each product has exactly its rows, the Zeta one on the kept record, unchanged.
  IF (SELECT count(*) FROM public.active_ingredients WHERE name_key = 'zeta-cypermethrin' AND status = 'active') <> 1
     OR (SELECT count(*) FROM public.active_ingredients WHERE id = ANY (c_dups) AND status = 'retired') <> 2
     OR (SELECT count(*) FROM public.product_parent_ingredients p
          JOIN (VALUES ('affadb16-5b89-4f14-b691-5d43dc39f635'::uuid, 9.15, 'EPA lookup of 279-3426'),
                       ('35431542-4886-445c-ac75-17ed4459d895', 3.75, 'EPA lookup of 279-3315'),
                       ('8e5bc16d-dccb-4ccb-b038-21a2b2b6d322', 9.15, 'EPA lookup of 91234-259')) AS e(parent_id, strength, note)
            ON e.parent_id = p.parent_id
          WHERE p.ingredient_id = c_keep AND p.status = 'active' AND p.strength_value = e.strength AND NOT p.strength_unknown
            AND p.strength_unit = 'pct_ww' AND p.strength_basis = 'active_ingredient' AND p.source = 'epa_lookup'
            AND p.source_note = e.note) <> 3
     OR NOT EXISTS (SELECT 1 FROM public.product_parent_ingredients
                     WHERE id = '5116346f-d3ff-4331-9c57-025f3cbfca4d' AND status = 'active' AND row_version = 1)
     OR EXISTS (SELECT 1 FROM public.product_parent_ingredients WHERE ingredient_id = ANY (c_dups) AND status = 'active')
     OR (SELECT count(*) FROM public.product_parent_ingredients
          WHERE id IN ('cf843e34-7821-44bd-a8db-4880f50e55a8', '6e64d860-af78-4246-b8fd-cdb46aee5a26') AND status = 'retired') <> 2
     OR (SELECT count(*) FROM public.product_parent_ingredients
          WHERE parent_id = '35431542-4886-445c-ac75-17ed4459d895' AND status = 'active') <> 2
     OR (SELECT count(*) FROM public.product_parent_ingredients
          WHERE parent_id = '8e5bc16d-dccb-4ccb-b038-21a2b2b6d322' AND status = 'active') <> 1
     OR (SELECT string_agg(parent_id || ':' || chemistry_version, ',' ORDER BY parent_id) FROM public.product_parent_chemistry_state
          WHERE parent_id = ANY (c_parents))
        IS DISTINCT FROM '35431542-4886-445c-ac75-17ed4459d895:2,8e5bc16d-dccb-4ccb-b038-21a2b2b6d322:2,affadb16-5b89-4f14-b691-5d43dc39f635:1' THEN
    RAISE EXCEPTION 'ZETA_MERGE_POSTCONDITION: the merge did not land as reviewed';
  END IF;

  RAISE NOTICE 'ZETA_MERGE: Hero and Gen Mustang Maxx now use Zeta-Cypermethrin record adbebef3; 44eeb632 and 8f53f9ff retired';
END
$merge$;
