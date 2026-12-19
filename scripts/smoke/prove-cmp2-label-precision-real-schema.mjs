#!/usr/bin/env node
/** CMP2-11 / P22. Run with Node and Docker, on an isolated full post-baseline replay. */
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  ROOT, USERS, applyAsOneMessage, asUser, attempt, buildContainer, id, psql, refuse, removeContainer, seedUsers,
} from './undo-paths/harness.mjs';

const candidate = '20270429040000_cmp2_brand_vs_generic.sql';
const parent = id('bc01');
const row = id('bc02');
const acid = id('bc03');
const salt = id('bc04');
const url = 'https://example.invalid/test-label.pdf';
const reg = '99999-42';
const correction = (printed, value = 2.1, ingredient = acid) => `'${JSON.stringify([{
  row_id: row, ingredient_id: ingredient, strength_value: value, strength_unit: 'lb_per_gal',
  strength_basis: 'active_ingredient', printed_strength: printed,
}])}'::jsonb`;
const preview = (entries) => `r := public.preview_parent_label_correction('${parent}', ${entries}, '${reg}', '${url}');`;
const save = (entries, key = 'verified') => `r2 := public.correct_parent_chemistry_from_label('${parent}',
  (r->>'chemistry_version')::bigint, r->>'preview_fingerprint', ${entries}, '${reg}', '${url}', 'Checked label', '${key}');`;
const verified = correction('2.10');
const editRegistration = (changes, key) => asUser(`PERFORM public.set_epa_registration('${reg}',
  (SELECT registration_version FROM public.epa_registrations WHERE epa_registration = '${reg}'),
  '${JSON.stringify(changes)}'::jsonb, 'Registry edit proof', NULL, '${key}');`);
const recheck = attemptAs => attempt(attemptAs, `${asUser(preview(verified))} v := coalesce(r->>'refusal',r#>>'{after,ingredients,0,label_decimal_places}');`);

try {
  buildContainer({ stopBefore: candidate });
  seedUsers();
  psql(`BEGIN;
    SET LOCAL session_replication_role = replica;
    INSERT INTO public.active_ingredients (id, name, is_parent_form, created_by, updated_by)
      VALUES ('${acid}', '[CMP2] Label acid', true, '${USERS.admin}', '${USERS.admin}');
    INSERT INTO public.active_ingredients (id, name, canonical_ingredient_id, canonical_fraction, fraction_basis, created_by, updated_by)
      VALUES ('${salt}', '[CMP2] Label salt', '${acid}', 0.8, 'acid_equivalent', '${USERS.admin}', '${USERS.admin}');
    INSERT INTO public.epa_registrations (epa_registration, created_by, updated_by)
      VALUES ('${reg}', '${USERS.admin}', '${USERS.admin}');
    INSERT INTO public.product_parents (id, name, product_form, formulation_type, category, generic_epa_registration, created_by, updated_by)
      VALUES ('${parent}', '[CMP2] Label check', 'liquid', 'SL', 'Herbicide', '${reg}', '${USERS.admin}', '${USERS.admin}');
    INSERT INTO public.product_parent_ingredients (id, parent_id, ingredient_id, strength_value, strength_unit, strength_basis, source, source_note, created_by, updated_by)
      VALUES ('${row}', '${parent}', '${acid}', 2.1, 'lb_per_gal', 'active_ingredient', 'label', '${url}', '${USERS.admin}', '${USERS.admin}');
    INSERT INTO public.product_parent_chemistry_state (parent_id, chemistry_version, updated_by)
      VALUES ('${parent}', 1, '${USERS.admin}');
    COMMIT;`);

  assert.match(recheck(USERS.admin), /^ok\|CHEMISTRY_CHANGE_INVALID/);
  console.log('Before migration, unchanged 2.1 cannot be verified as 2.10.');
  applyAsOneMessage(path.join(ROOT, 'supabase', 'migrations', candidate));

  assert.equal(recheck(USERS.admin), 'ok|2');
  for (const actor of [USERS.rep, USERS.driver]) {
    assert.match(recheck(actor), /ADMIN_REQUIRED/);
    assert.match(attempt(actor, asUser(save(verified))), /ADMIN_REQUIRED/);
  }
  for (const invalid of [null, 2.10, '2.11', '2.10000000000', '21e-1', ' 2.1', '2.']) {
    assert.equal(attempt(USERS.admin, `${asUser(preview(correction(invalid)))}
      ASSERT r->>'refusal' LIKE 'CHEMISTRY_STRENGTH_INVALID:%' AND r->>'preview_fingerprint' IS NULL;
      v := 'refused';`), 'ok|refused', String(invalid));
  }
  assert.equal(attempt(USERS.admin, `
    ${asUser(preview(verified))}
    ASSERT r#>'{before,ingredients,0,label_decimal_places}' = 'null'::jsonb;
    ASSERT (SELECT label_decimal_places IS NULL FROM public.product_parent_ingredients WHERE id = '${row}');
    ASSERT NOT EXISTS (SELECT FROM public.product_chemistry_events WHERE parent_id = '${parent}');
    ${refuse(save(correction('2.1')))}
    ASSERT t LIKE 'CHEMISTRY_PREVIEW_CHANGED%';
    ${asUser(save(verified))}
    r3 := r2;
    ${asUser(save(verified))}
    ASSERT r2 = r3 AND r2#>>'{chemistry,ingredients,0,label_decimal_places}' = '2';
    ASSERT (SELECT precision_step = 0.01 FROM public._cmp_strengths('${parent}'));
    r3 := r;
    BEGIN
      ${asUser(preview(correction('2.1')))}
      ${editRegistration({ label_accepted_on: '2026-12-14' }, 'new-date')}
      ASSERT (SELECT precision_step IS NULL FROM public._cmp_strengths('${parent}'));
      ${asUser("r2 := public.get_parent_chemistry('" + parent + "');")}
      ASSERT r2#>>'{chemistry,ingredients,0,label_precision_current}' = 'false';
      ${refuse(save(correction('2.1'), 'changed-label'))}
      ASSERT t LIKE 'CHEMISTRY_PREVIEW_CHANGED%';
      ${asUser(preview(verified) + save(verified, 'recheck-date'))}
      ASSERT r2#>>'{chemistry,ingredients,0,label_precision_current}' = 'true';
      ASSERT (SELECT precision_step = 0.01 FROM public._cmp_strengths('${parent}'));
      ASSERT (SELECT before_values#>>'{ingredients,0,label_precision_registration}' = '${reg}'
          AND before_values#>'{ingredients,0,label_precision_date}' = 'null'::jsonb
          AND after_values#>>'{ingredients,0,label_precision_registration}' = '${reg}'
          AND after_values#>>'{ingredients,0,label_precision_date}' = '2026-12-14'
        FROM public.product_chemistry_events WHERE parent_id = '${parent}' AND chemistry_version = 3);
      RAISE EXCEPTION 'undo date' USING ERRCODE='P2001';
    EXCEPTION WHEN SQLSTATE 'P2001' THEN NULL;
    END;
    BEGIN
      ${editRegistration({ label_url: 'https://example.invalid/revised.pdf' }, 'new-url')}
      ASSERT (SELECT precision_step IS NULL FROM public._cmp_strengths('${parent}')), 'Changed PDF still qualifies';
      ${asUser(preview(verified) + save(verified, 'recheck-url'))}
      ASSERT r2#>>'{chemistry,ingredients,0,label_precision_current}' = 'true';
      ASSERT (SELECT precision_step = 0.01 FROM public._cmp_strengths('${parent}'));
      RAISE EXCEPTION 'undo url' USING ERRCODE='P2001';
    EXCEPTION WHEN SQLSTATE 'P2001' THEN NULL;
    END;
    BEGIN
      ${editRegistration({ rei_hours: 24 }, 'unrelated-rei')}
      ${editRegistration({ rei_hours: 24 }, 'same-facts')}
      ASSERT (SELECT precision_step = 0.01 FROM public._cmp_strengths('${parent}'));
      ${asUser(preview(verified))}
      ASSERT r->>'refusal' LIKE 'CHEMISTRY_NO_CHANGE%';
      ${['label_url', 'label_accepted_on'].map((field, index) => `
      ${asUser(preview(correction('2.1')))}
      ${editRegistration({ [field]: index ? '2026-12-14' : url }, 'add-' + field)}
      ASSERT (SELECT precision_step IS NULL FROM public._cmp_strengths('${parent}'));
      ${editRegistration({ [field]: null }, 'undo-' + field)}
      ASSERT (SELECT precision_step IS NULL FROM public._cmp_strengths('${parent}')), 'Reverted ${field} restored verification';
      ${asUser("r2 := public.get_parent_chemistry('" + parent + "');")}
      ASSERT r2#>>'{chemistry,ingredients,0,label_precision_current}' = 'false';
      ${refuse(save(correction('2.1'), 'stale-' + field))}
      ASSERT t LIKE 'CHEMISTRY_PREVIEW_CHANGED%', t;
      ${asUser(preview(verified))}
      ASSERT r#>>'{before,ingredients,0,label_precision_current}' = 'false'
        AND r#>>'{after,ingredients,0,label_precision_current}' = 'true', r::text;
      ${editRegistration({ phi_days: 3 }, 'unrelated-' + field)}
      ${asUser(save(verified, 'recheck-' + field))}
      SELECT registration_version INTO n FROM public.epa_registrations WHERE epa_registration = '${reg}';
      ASSERT (r2#>>'{chemistry,ingredients,0,label_precision_registration_version}')::bigint = n;
      ASSERT (SELECT (before_values#>>'{ingredients,0,label_precision_registration_version}')::bigint < n
                 AND (after_values#>>'{ingredients,0,label_precision_registration_version}')::bigint = n
              FROM public.product_chemistry_events WHERE parent_id = '${parent}' AND chemistry_version = ${index + 3});
      ASSERT (SELECT precision_step = 0.01 FROM public._cmp_strengths('${parent}'));
      `).join('\n')}
      RAISE EXCEPTION 'undo reversal proofs' USING ERRCODE='P2001';
    EXCEPTION WHEN SQLSTATE 'P2001' THEN NULL;
    END;
    r := r3;
    ${refuse(save(correction('2.1')))}
    ASSERT t LIKE 'IDEMPOTENCY_PAYLOAD_MISMATCH%';
    ${refuse(save(correction('2.1'), 'new-key'))}
    ASSERT t LIKE 'CHEMISTRY_STALE%';
    ASSERT (SELECT count(*) = 1 FROM public.product_chemistry_events WHERE parent_id = '${parent}');
    ASSERT (SELECT changed_by = '${USERS.admin}' AND chemistry_version = 2
      AND before_values#>'{ingredients,0,label_decimal_places}' = 'null'::jsonb
      AND after_values#>>'{ingredients,0,label_decimal_places}' = '2'
      FROM public.product_chemistry_events WHERE parent_id = '${parent}');
    ${asUser(preview(verified))}
    ASSERT r->>'refusal' LIKE 'CHEMISTRY_NO_CHANGE%';
    ${asUser(preview(correction(undefined)))}
    ASSERT r->>'refusal' LIKE 'CHEMISTRY_NO_CHANGE%';
    ${asUser(preview(correction('2.1')) + save(correction('2.1'), 'one-place'))}
    ASSERT (SELECT label_decimal_places = 1 FROM public.product_parent_ingredients WHERE id = '${row}');
    ${asUser(preview(correction('2.2', 2.2)) + save(correction('2.2', 2.2), 'new-strength'))}
    ASSERT (SELECT label_decimal_places = 1 AND strength_value = 2.2 FROM public.product_parent_ingredients WHERE id = '${row}');
    ${asUser(preview(correction(undefined, 3)) + save(correction(undefined, 3), 'old-app'))}
    ASSERT (SELECT label_decimal_places IS NULL AND strength_value = 3 FROM public.product_parent_ingredients WHERE id = '${row}');
    ${asUser(preview(correction('3', 3)) + save(correction('3', 3), 'whole'))}
    ASSERT (SELECT label_decimal_places = 0 FROM public.product_parent_ingredients WHERE id = '${row}');
    UPDATE public.product_parent_ingredients SET strength_value = strength_value WHERE id = '${row}';
    ASSERT (SELECT label_decimal_places = 0 FROM public.product_parent_ingredients WHERE id = '${row}');
    UPDATE public.product_parent_ingredients SET strength_basis = 'acid_equivalent' WHERE id = '${row}';
    ASSERT (SELECT label_decimal_places IS NULL AND label_precision_registration_version IS NULL
            FROM public.product_parent_ingredients WHERE id = '${row}');
    ${asUser(preview(correction('3.0000000000', 3, salt)) + save(correction('3.0000000000', 3, salt), 'form'))}
    ASSERT (SELECT label_decimal_places = 10 AND label_precision_registration_version = 1 FROM public.product_parent_ingredients
      WHERE parent_id = '${parent}' AND ingredient_id = '${salt}' AND status = 'active');
    ${[acid, salt].map((ingredient, index) => {
      const entries = `jsonb_set(${correction('3', 3, ingredient)}, '{0,row_id}', (SELECT to_jsonb(id)
        FROM public.product_parent_ingredients WHERE parent_id = '${parent}' AND status = 'active'))`;
      return asUser(preview(entries) + save(entries, 'repeat-' + index));
    }).join('\n')}
    ASSERT public._cmp_epa_identity_problem('${parent}', '[{"name":"[CMP2] Label acid"}]') IS NULL, 'One active endpoint after repeated corrections';
    v := 'verified';`), 'ok|verified');
  console.log('Undone PDF and acceptance dates stay expired through reload until rechecked. Unrelated edits preserve precision and previews.');
  console.log('CMP2_LABEL_PRECISION_PROOF_PASS');
} finally {
  removeContainer();
}
