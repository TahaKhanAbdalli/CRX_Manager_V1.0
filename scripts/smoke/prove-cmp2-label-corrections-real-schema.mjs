#!/usr/bin/env node
/**
 * Real-schema proof for 20270423120000_cmp2_label_corrections.sql (CMP2-10 "correct from label").
 *
 * Builds the production baseline plus every post-baseline migration before the candidate in a network-disabled
 * PostgreSQL container (scripts/smoke/undo-paths/harness.mjs), seeds Halex GT- and Roundup 5.4#-shaped products
 * (EPA-gated, rows as the EPA import stored them), keeps a copy of the old EPA sorter, applies the candidate, then
 * proves the contract's cases (docs/plans/2026-12-10-product-CMP2-10-LABEL-CORRECTIONS-CONTRACT.md, P1-P14).
 *
 * Run: node scripts/smoke/prove-cmp2-label-corrections-real-schema.mjs   (needs Docker; never touches live)
 * Prints CMP2_LABEL_CORRECTIONS_PROOF_PASS on success.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildContainer, removeContainer, seedUsers, attempt, asUser, refuse, id, psql, scalar, USERS, ROOT, NAME, docker } from './undo-paths/harness.mjs';

const CANDIDATE = '20270423120000_cmp2_label_corrections.sql';
const candidate = readFileSync(path.join(ROOT, 'supabase', 'migrations', CANDIDATE), 'utf8').replaceAll('\r\n', '\n');
const oldSorterFile = readFileSync(path.join(ROOT, 'supabase', 'migrations', '20270107100000_epa_long_name_keeps_cas_match.sql'), 'utf8').replaceAll('\r\n', '\n');
const PSQL = ['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1'];
const apply = (flags = []) => docker([...PSQL, ...flags], { input: candidate, allowFailure: true });
const ADMIN = USERS.admin;
const REP = USERS.rep;
const q = (s) => (s === null || s === undefined ? 'NULL' : `'${String(s).replaceAll("'", "''")}'`);
const J = (o) => `${q(JSON.stringify(o))}::jsonb`;
const LABEL = 'https://www3.epa.gov/pesticides/chem_search/ppls/000100-01282-20250101.pdf';
const RU_LABEL = 'https://www3.epa.gov/pesticides/chem_search/ppls/055467-00015-20240101.pdf';

// Products
const HALEX = id('d1'); const ROUNDUP = id('d2'); const DRY = id('d3'); const UNGATED = id('d4'); const INACTIVE = id('d5');
const PREMIX = id('d6'); // gated, uncorrected: a linked salt on it; EPA also lists the acid (a genuine second entry)
// Ingredients, by CAS (the replayed baseline may already hold some of them)
const CAS = { gly: '1071-83-6', ipa: '38641-94-0', k: '70901-12-1', smoc: '87392-12-9', meso: '104206-82-8', dicamba: '1918-00-9', dga: '104040-79-1' };
const ing = (k) => scalar(`SELECT id FROM public.active_ingredients WHERE cas = '${CAS[k]}';`);
const rowOf = (parent, k) => scalar(`SELECT id FROM public.product_parent_ingredients WHERE parent_id = '${parent}' AND ingredient_id = '${ing(k)}' AND status = 'active';`);
const version = (parent) => scalar(`SELECT chemistry_version FROM public.product_parent_chemistry_state WHERE parent_id = '${parent}';`);
const rowText = (parent, k) => scalar(`SELECT strength_value::numeric || '|' || strength_unit || '|' || strength_basis || '|' || source || '|' || coalesce(source_note, '')
  FROM public.product_parent_ingredients WHERE parent_id = '${parent}' AND ingredient_id = '${ing(k)}' AND status = 'active';`);
const fix = (row, k, value, unit, basis) => ({ row_id: row, ingredient_id: ing(k), strength_value: value, strength_unit: unit, strength_basis: basis });

let keyN = 0;
/** Preview then save as `uid`; returns `ok|<json>` or the refusal. */
const labelSave = (parent, corrections, { uid = ADMIN, commit = false, reg = '100-1282', url = LABEL, reason = 'Label states it', key } = {}) =>
  attempt(uid, `${asUser(`r := public.preview_parent_label_correction('${parent}', ${J(corrections)}, ${q(reg)}, ${q(url)});`)}
    IF r->>'refusal' IS NOT NULL THEN RAISE EXCEPTION 'PREVIEW_REFUSED %', r->>'refusal'; END IF;
    ${asUser(`r2 := public.correct_parent_chemistry_from_label('${parent}', (r->>'chemistry_version')::bigint, r->>'preview_fingerprint', ${J(corrections)}, ${q(reg)}, ${q(url)}, ${q(reason)}, ${q(key ?? `label-${++keyN}-${Date.now()}`)});`)}
    v := r2::text;`, { commit });

const epaInput = (entries) => ({ ingredients: entries.map((e, i) => ({ key: `k${i}`, name: e.name, cas: e.cas ?? null, strength: e.strength, conflict: false, ambiguous: false, cas_note: null })), label: {} });
const items = (fn, parent, number, input) => JSON.parse(scalar(`SELECT public.${fn}('${parent}', '${number}', ${J(input)})::text;`));
const ingItems = (list) => list.filter((i) => i.kind === 'ingredient').map((i) => `${i.epa?.name ?? i.current?.name}:${i.class}:${i.accept_default}`).sort().join(', ');

/** A recorded proposal for `parent`, sorted now (by the live sorter), for commit tests. */
const makeProposal = (parent, number, input, linkKind = 'parent') => {
  const lookup = scalar(`SET session_replication_role = replica;
    INSERT INTO public.epa_lookups (parent_id, epa_registration, link_kind, link_id, registration_version, chemistry_version, status, requested_by, recorded_at)
    SELECT '${parent}', '${number}', '${linkKind}', '${parent}', r.registration_version, s.chemistry_version, 'recorded', '${ADMIN}', now()
      FROM public.epa_registrations r, public.product_parent_chemistry_state s WHERE r.epa_registration = '${number}' AND s.parent_id = '${parent}'
    RETURNING id;`);
  return scalar(`SET session_replication_role = replica;
    INSERT INTO public.epa_chemistry_proposals (lookup_id, parent_id, epa_registration, link_kind, link_id, registration_version, chemistry_version,
      epa_input, items, epa_summary, created_by)
    SELECT '${lookup}', '${parent}', '${number}', '${linkKind}', '${parent}', r.registration_version, s.chemistry_version,
      ${J(input)}, public._epa_proposal_items('${parent}', '${number}', ${J(input)}), '{}'::jsonb, '${ADMIN}'
      FROM public.epa_registrations r, public.product_parent_chemistry_state s WHERE r.epa_registration = '${number}' AND s.parent_id = '${parent}'
    RETURNING id;`);
};
const commitProposal = (proposal, decisions, uid = ADMIN) =>
  attempt(uid, `${asUser(`r := public.commit_epa_proposal('${proposal}', 1, ${J(decisions)}, 'commit-${++keyN}-${Date.now()}');`)} v := r::text;`, { commit: true });

try {
  buildContainer({ stopBefore: CANDIDATE });
  seedUsers();

  // Fixture (as postgres, triggers off): ingredients upserted by CAS, products shaped like the live rows of 2026-12-10.
  psql(`SET session_replication_role = replica;
    UPDATE public.profiles SET role = 'admin', is_active = true WHERE id = '${ADMIN}';
    INSERT INTO public.active_ingredients (name, cas, created_by, updated_by) VALUES
      ('Glyphosate', '${CAS.gly}', '${ADMIN}', '${ADMIN}'), ('Glyphosate, isopropylamine salt', '${CAS.ipa}', '${ADMIN}', '${ADMIN}'),
      ('Glyphosate, potassium salt', '${CAS.k}', '${ADMIN}', '${ADMIN}'), ('S-Metolachlor', '${CAS.smoc}', '${ADMIN}', '${ADMIN}'),
      ('Mesotrione', '${CAS.meso}', '${ADMIN}', '${ADMIN}'), ('Dicamba', '${CAS.dicamba}', '${ADMIN}', '${ADMIN}'),
      ('Dicamba, diglycolamine salt', '${CAS.dga}', '${ADMIN}', '${ADMIN}')
    ON CONFLICT (cas) DO NOTHING;
    UPDATE public.active_ingredients SET status = 'active', retire_reason = NULL, canonical_ingredient_id = NULL, canonical_fraction = NULL,
      fraction_basis = NULL, is_parent_form = true WHERE cas IN ('${CAS.gly}', '${CAS.dicamba}');
    UPDATE public.active_ingredients SET status = 'active', retire_reason = NULL, is_parent_form = false, canonical_ingredient_id = NULL,
      canonical_fraction = NULL, fraction_basis = NULL WHERE cas IN ('${CAS.smoc}', '${CAS.meso}');
    UPDATE public.active_ingredients a SET status = 'active', retire_reason = NULL, is_parent_form = false,
      canonical_ingredient_id = (SELECT id FROM public.active_ingredients WHERE cas = '${CAS.gly}'), fraction_basis = 'acid_equivalent',
      canonical_fraction = CASE a.cas WHEN '${CAS.ipa}' THEN 0.741 ELSE 0.8161 END WHERE a.cas IN ('${CAS.ipa}', '${CAS.k}');
    UPDATE public.active_ingredients SET status = 'active', retire_reason = NULL, is_parent_form = false, fraction_basis = 'acid_equivalent', canonical_fraction = 0.6777,
      canonical_ingredient_id = (SELECT id FROM public.active_ingredients WHERE cas = '${CAS.dicamba}') WHERE cas = '${CAS.dga}';
    INSERT INTO public.epa_registrations (epa_registration, label_accepted_on, created_by, updated_by) VALUES
      ('100-1282', '2025-01-01', '${ADMIN}', '${ADMIN}'), ('55467-15', NULL, '${ADMIN}', '${ADMIN}'), ('100-9999', NULL, '${ADMIN}', '${ADMIN}'),
      ('100-9998', NULL, '${ADMIN}', '${ADMIN}'), ('100-9997', NULL, '${ADMIN}', '${ADMIN}')
    ON CONFLICT (epa_registration) DO NOTHING;
    INSERT INTO public.product_parents (id, name, product_form, formulation_type, category, generic_epa_registration, is_active, created_by, updated_by) VALUES
      ('${HALEX}', '[PROVER] Halex GT', 'liquid', 'SC', 'Herbicide', '100-1282', true, '${ADMIN}', '${ADMIN}'),
      ('${ROUNDUP}', '[PROVER] Roundup 5.4#', 'liquid', 'SL', 'Herbicide', '55467-15', true, '${ADMIN}', '${ADMIN}'),
      ('${DRY}', '[PROVER] Dry', 'dry', 'WDG', 'Herbicide', '100-9999', true, '${ADMIN}', '${ADMIN}'),
      ('${UNGATED}', '[PROVER] Ungated', 'liquid', 'SL', 'Herbicide', NULL, true, '${ADMIN}', '${ADMIN}'),
      ('${INACTIVE}', '[PROVER] Inactive', 'liquid', 'SL', 'Herbicide', '100-9998', false, '${ADMIN}', '${ADMIN}'),
      ('${PREMIX}', '[PROVER] Premix', 'liquid', 'SL', 'Herbicide', '100-9997', true, '${ADMIN}', '${ADMIN}');
    INSERT INTO public.product_parent_ingredients (parent_id, ingredient_id, strength_value, strength_unit, strength_basis, source, source_note, created_by, updated_by)
    SELECT p, (SELECT id FROM public.active_ingredients WHERE cas = c), v, 'pct_ww', 'active_ingredient', 'epa_lookup', 'EPA lookup of ' || n, '${ADMIN}', '${ADMIN}'
      FROM (VALUES ('${HALEX}'::uuid, '${CAS.gly}', 20.5, '100-1282'), ('${HALEX}', '${CAS.smoc}', 20.5, '100-1282'), ('${HALEX}', '${CAS.meso}', 2.05, '100-1282'),
                   ('${ROUNDUP}', '${CAS.gly}', 53.8, '55467-15'), ('${DRY}', '${CAS.meso}', 40, '100-9999'), ('${UNGATED}', '${CAS.gly}', 41, 'x'),
                   ('${INACTIVE}', '${CAS.gly}', 41, '100-9998'), ('${PREMIX}', '${CAS.k}', 30, '100-9997')) t(p, c, v, n);
    INSERT INTO public.product_parent_modes_of_action (parent_id, ingredient_id, scheme, group_code, source, created_by, updated_by)
    VALUES ('${ROUNDUP}', (SELECT id FROM public.active_ingredients WHERE cas = '${CAS.gly}'), 'HRAC', '9', 'epa_lookup', '${ADMIN}', '${ADMIN}');
    INSERT INTO public.product_parent_chemistry_state (parent_id, chemistry_version, updated_by)
    SELECT p, 1, '${ADMIN}' FROM unnest(ARRAY['${HALEX}', '${ROUNDUP}', '${DRY}', '${UNGATED}', '${INACTIVE}', '${PREMIX}']::uuid[]) p;`);
  for (const p of [HALEX, ROUNDUP, DRY, INACTIVE, PREMIX]) assert.match(scalar(`SELECT public._parent_chemistry_epa_refusal('${p}');`), /CHEMISTRY_FROM_EPA_ONLY/, 'fixture gated');
  assert.equal(scalar(`SELECT coalesce(public._parent_chemistry_epa_refusal('${UNGATED}'), 'none');`), 'none');

  // Keep the old sorter (20270107100000 body) under another name, to compare outputs after the candidate.
  const a = oldSorterFile.indexOf('CREATE OR REPLACE FUNCTION public._epa_proposal_items');
  const b = oldSorterFile.indexOf('$function$;', a) + '$function$;'.length;
  psql(oldSorterFile.slice(a, b).replace('public._epa_proposal_items(', 'public._epa_proposal_items_old('));

  // EPA's answers (what the import stored): Halex three actives as % ai; Roundup "Glyphosate" acid CAS; premix lists the acid too.
  const HALEX_EPA = epaInput([{ name: 'Glyphosate', cas: CAS.gly, strength: 20.5 }, { name: 'S-Metolachlor', cas: CAS.smoc, strength: 20.5 }, { name: 'Mesotrione', cas: CAS.meso, strength: 2.05 }]);
  const RU_EPA = epaInput([{ name: 'Glyphosate', cas: CAS.gly, strength: 53.8 }]);
  const RU_EPA_NOCAS = epaInput([{ name: 'Glyphosate', strength: 53.8 }]);
  const PREMIX_EPA = epaInput([{ name: 'Glyphosate, potassium salt', cas: CAS.k, strength: 30 }, { name: 'Glyphosate', cas: CAS.gly, strength: 5 }]);
  const HELD = makeProposal(HALEX, '100-1282', HALEX_EPA); // sorted before the correction: P10

  // Before: no path exists.
  assert.match(attempt(ADMIN, `PERFORM 1 FROM pg_proc WHERE proname = 'correct_parent_chemistry_from_label'; IF FOUND THEN v := 'exists'; END IF;`), /ok\|<null>/);

  const auto = apply();
  assert.match(`${auto.stdout}${auto.stderr}`, /PREFLIGHT_FAIL: run this file as one transaction/, 'autocommit apply must refuse');
  const once = apply(['-1']);
  assert.equal(once.status, 0, `apply failed: ${once.stderr}`);
  assert.match(once.stderr, /POSTFLIGHT_OK/);
  const again = apply(['-1']);
  assert.match(`${again.stdout}${again.stderr}`, /PREFLIGHT_FAIL: this file was already applied/, 're-apply must refuse');
  console.log('[apply] autocommit refused, applied once with POSTFLIGHT_OK, re-apply refused');

  // P13: with no label move recorded, the new sorter equals the old one on every fixture (incl. a genuine second form).
  for (const [p, n, input] of [[HALEX, '100-1282', HALEX_EPA], [ROUNDUP, '55467-15', RU_EPA], [ROUNDUP, '55467-15', RU_EPA_NOCAS], [PREMIX, '100-9997', PREMIX_EPA]]) {
    assert.deepEqual(items('_epa_proposal_items', p, n, input), items('_epa_proposal_items_old', p, n, input), `sorter changed for ${p}`);
  }
  assert.match(ingItems(items('_epa_proposal_items', PREMIX, '100-9997', PREMIX_EPA)), /Glyphosate:add:true/, 'genuine second form still offered as an add');
  console.log('[P13] no recorded move: new sorter output identical to the old on all fixtures; a genuine second form is still an add');

  // P3: sales rep and anon refused; nothing written.
  const halexRows = [fix(rowOf(HALEX, 'gly'), 'gly', 2.09, 'lb_per_gal', 'acid_equivalent'), fix(rowOf(HALEX, 'smoc'), 'smoc', 2.09, 'lb_per_gal', 'active_ingredient'), fix(rowOf(HALEX, 'meso'), 'meso', 0.209, 'lb_per_gal', 'active_ingredient')];
  assert.match(labelSave(HALEX, halexRows, { uid: REP }), /ADMIN_REQUIRED/, 'rep preview');
  assert.match(attempt(REP, `${refuse(`r := public.correct_parent_chemistry_from_label('${HALEX}', 1, 'x', ${J(halexRows)}, '100-1282', ${q(LABEL)}, 'r', 'k');`)} v := t;`), /ADMIN_REQUIRED/, 'rep save');
  assert.match(attempt(ADMIN, `SET LOCAL ROLE anon; BEGIN r := public.preview_parent_label_correction('${HALEX}', '[]', '100-1282', 'x'); t := 'NOT REFUSED'; EXCEPTION WHEN OTHERS THEN t := SQLERRM; END; RESET ROLE; v := t;`), /permission denied/, 'anon');
  assert.match(attempt(ADMIN, `SET LOCAL ROLE authenticated; BEGIN r := public._apply_label_correction('${HALEX}', '[]', '100-1282', 'x', 'r'); t := 'NOT REFUSED'; EXCEPTION WHEN OTHERS THEN t := SQLERRM; END; RESET ROLE; v := t;`), /permission denied/, 'writer is private');
  assert.equal(version(HALEX), '1');
  console.log('[P3] sales rep (preview and save), anon, and a direct writer call are refused; nothing written');

  // P1: Halex GT's three label lb/gal figures.
  const p1 = labelSave(HALEX, halexRows, { commit: true, reason: 'Label: 2.09 lb glyphosate acid/gal, 2.09 S-meto, 0.209 meso' });
  assert.match(p1, /^ok\|/, `P1 must save: ${p1}`);
  assert.equal(rowText(HALEX, 'gly'), `2.09|lb_per_gal|acid_equivalent|label|${LABEL}`);
  assert.equal(rowText(HALEX, 'smoc'), `2.09|lb_per_gal|active_ingredient|label|${LABEL}`);
  assert.equal(rowText(HALEX, 'meso'), `0.209|lb_per_gal|active_ingredient|label|${LABEL}`);
  assert.equal(version(HALEX), '2');
  assert.equal(scalar(`SELECT count(*) || '|' || max(evidence) || '|' || max(after_values->>'source_path') || '|' || max(after_values->'label_correction'->>'epa_registration')
    || '|' || max(after_values->'label_correction'->>'label_accepted_on') || '|' || max(jsonb_array_length(after_values->'label_correction'->'row_ids'))
    FROM public.product_chemistry_events WHERE parent_id = '${HALEX}' AND event_type = 'corrected';`), `1|${LABEL}|label|100-1282|2025-01-01|3`, 'one logged event');
  console.log('[P1] Halex GT: glyphosate 2.09 lb acid/gal, S-metolachlor 2.09, mesotrione 0.209 saved from the label; version 2; one corrected event with link, registration and label date');

  // P11: the cost reader still works on the corrected rows (lb/gal acid basis, no density).
  const costs = scalar(`SELECT public._parent_active_cost_rows('${HALEX}')::text;`);
  assert.ok(costs.length > 2, 'cost reader returns');
  console.log('[P11] active-cost reader runs on the corrected Halex GT rows:', costs.slice(0, 160), '...');

  // P4: a fresh EPA lookup of 100-1282 shows each correction as a difference; committing writes nothing to them.
  assert.equal(ingItems(items('_epa_proposal_items', HALEX, '100-1282', HALEX_EPA)), 'Glyphosate:differs_typed:false, Mesotrione:differs_typed:false, S-Metolachlor:differs_typed:false');
  // P10 first: the proposal sorted before the correction is held, not committed; then it is rejected to free the slot.
  const held = commitProposal(HELD, []);
  assert.match(held, /"status": ?"held".*chemistry_changed|chemistry_changed.*"status": ?"held"/, `pre-correction proposal must be held: ${held}`);
  assert.match(attempt(ADMIN, `${asUser(`r := public.reject_epa_proposal('${HELD}', (SELECT proposal_version FROM public.epa_chemistry_proposals WHERE id = '${HELD}'), 'superseded by a fresh lookup', 'reject-held');`)} v := r::text;`, { commit: true }), /^ok\|/);
  const fresh = makeProposal(HALEX, '100-1282', HALEX_EPA);
  assert.match(commitProposal(fresh, [{ item_id: 'ing:k0', accept: true }]), /EPA_DECISION_NOT_WRITABLE/, 'a difference cannot be accepted');
  assert.match(commitProposal(fresh, []), /^ok\|/, 'commit with defaults');
  assert.equal(rowText(HALEX, 'gly'), `2.09|lb_per_gal|acid_equivalent|label|${LABEL}`, 'correction survives the EPA commit');
  console.log('[P4/P10] EPA refresh of 100-1282: three differs_typed items, none ticked; accepting one is refused; commit keeps the label values; the older proposal is held (chemistry_changed)');

  // P2: Roundup 5.4# moves to the isopropylamine salt record.
  const ruRow = rowOf(ROUNDUP, 'gly');
  const p2 = labelSave(ROUNDUP, [fix(ruRow, 'ipa', 53.8, 'pct_ww', 'active_ingredient')], { commit: true, reg: '55467-15', url: RU_LABEL, reason: 'Label: isopropylamine salt 53.8 %' });
  assert.match(p2, /^ok\|/, `P2 must save: ${p2}`);
  assert.equal(scalar(`SELECT status || '|' || (replaced_by_row_id = (SELECT id FROM public.product_parent_ingredients WHERE parent_id = '${ROUNDUP}' AND status = 'active'))::text FROM public.product_parent_ingredients WHERE id = '${ruRow}';`), 'retired|true');
  assert.equal(rowText(ROUNDUP, 'ipa'), `53.8|pct_ww|active_ingredient|label|${RU_LABEL}`);
  assert.equal(scalar(`SELECT string_agg(a.name || ' ' || m.group_code || ' ' || m.source, ', ') FROM public.product_parent_modes_of_action m JOIN public.active_ingredients a ON a.id = m.ingredient_id WHERE m.parent_id = '${ROUNDUP}' AND m.status = 'active';`),
    'Glyphosate, isopropylamine salt 9 typed', 'mode of action moved, re-typed');
  assert.equal(scalar(`SELECT after_values->'label_correction'->'moves'->0->>'to_name' FROM public.product_chemistry_events WHERE parent_id = '${ROUNDUP}' AND event_type = 'corrected';`), 'Glyphosate, isopropylamine salt');
  console.log('[P2] Roundup 5.4#: Glyphosate row retired (replaced_by recorded), isopropylamine salt 53.8 % active; HRAC 9 moved as typed; move logged');

  // P5: a fresh EPA lookup of 55467-15 (acid CAS, or no CAS) shows a difference against the salt, never an add.
  assert.equal(ingItems(items('_epa_proposal_items', ROUNDUP, '55467-15', RU_EPA)), 'Glyphosate:differs_identity:false');
  assert.equal(ingItems(items('_epa_proposal_items', ROUNDUP, '55467-15', RU_EPA_NOCAS)), 'Glyphosate:differs_identity:false');
  const ruProposal = makeProposal(ROUNDUP, '55467-15', RU_EPA);
  assert.match(commitProposal(ruProposal, [{ item_id: 'ing:k0', accept: true }]), /EPA_DECISION_NOT_WRITABLE/);
  assert.match(commitProposal(ruProposal, []), /^ok\|/);
  assert.equal(scalar(`SELECT count(*) FROM public.product_parent_ingredients WHERE parent_id = '${ROUNDUP}' AND status = 'active';`), '1', 'glyphosate is never on twice');
  console.log('[P5] EPA refresh of 55467-15 (with and without CAS): differs_identity against the salt, not an add; commit leaves one row');

  // P12: a repeat move (salt -> potassium salt) is followed: EPA's acid still lands on the current row.
  const p12 = labelSave(ROUNDUP, [fix(rowOf(ROUNDUP, 'ipa'), 'k', 51.2, 'pct_ww', 'active_ingredient')], { commit: true, reg: '55467-15', url: RU_LABEL });
  assert.match(p12, /^ok\|/, p12);
  const repeat = items('_epa_proposal_items', ROUNDUP, '55467-15', RU_EPA).filter((i) => i.kind === 'ingredient');
  assert.equal(repeat.length, 1); assert.equal(repeat[0].class, 'differs_identity'); assert.equal(repeat[0].current.name, 'Glyphosate, potassium salt');
  console.log('[P12] after a second move (IPA -> potassium salt) EPA\'s acid entry follows the chain to the current row');
  // History whose replacement is no longer active is a conflict for review, never a fresh "add" (checked, then undone).
  // The current row retired on purpose (normal correction): EPA offers the chemical again as an ordinary add.
  const retired = JSON.parse(scalar(`BEGIN; SET session_replication_role = replica;
    UPDATE public.product_parent_ingredients SET status = 'retired' WHERE id = '${rowOf(ROUNDUP, 'k')}';
    SELECT public._epa_proposal_items('${ROUNDUP}', '55467-15', ${J(RU_EPA)})::text; ROLLBACK;`)).filter((i) => i.kind === 'ingredient');
  assert.equal(retired.length, 1); assert.equal(retired[0].class, 'add', JSON.stringify(retired));
  // History that loops back on itself (damaged) is an unticked conflict, never an add.
  const looped = JSON.parse(scalar(`BEGIN; SET session_replication_role = replica;
    UPDATE public.product_parent_ingredients SET status = 'retired',
      replaced_by_row_id = (SELECT id FROM public.product_parent_ingredients WHERE parent_id = '${ROUNDUP}' AND replaced_by_row_id IS NOT NULL
                             AND ingredient_id = (SELECT id FROM public.active_ingredients WHERE cas = '${CAS.gly}'))
     WHERE id = '${rowOf(ROUNDUP, 'k')}';
    SELECT public._epa_proposal_items('${ROUNDUP}', '55467-15', ${J(RU_EPA)})::text; ROLLBACK;`)).filter((i) => i.kind === 'ingredient');
  assert.equal(looped.length, 1); assert.equal(looped[0].class, 'epa_conflict', JSON.stringify(looped)); assert.equal(looped[0].accept_default, false);
  console.log('[P12] current row retired on purpose -> EPA offers an add again; looping history -> unticked conflict');

  // P6/P7/P8: refusals, nothing written.
  const v0 = version(HALEX);
  const g = rowOf(HALEX, 'gly');
  const refusals = [
    [HALEX, [fix(g, 'dicamba', 1, 'pct_ww', 'active_ingredient')], {}, /LABEL_FORM_NOT_SAME_CHEMICAL/, 'other chemical'],
    [HALEX, [fix(g, 'dga', 1, 'pct_ww', 'active_ingredient')], {}, /LABEL_FORM_NOT_SAME_CHEMICAL/, 'other chemical salt'],
    [HALEX, [fix(rowOf(HALEX, 'smoc'), 'meso', 1, 'pct_ww', 'active_ingredient')], {}, /LABEL_FORM_NOT_SAME_CHEMICAL|INGREDIENT_ALREADY_ON_PARENT/, 'onto another row'],
    [DRY, [fix(rowOf(DRY, 'meso'), 'meso', 4, 'lb_per_gal', 'active_ingredient')], { reg: '100-9999' }, /CHEMISTRY_UNIT_NOT_FOR_FORM/, 'lb/gal on a dry product'],
    [HALEX, [fix(rowOf(HALEX, 'smoc'), 'smoc', 2, 'lb_per_gal', 'acid_equivalent')], {}, /CHEMISTRY_AE_NEEDS_CANONICAL/, 'acid basis on an unlinked form'],
    [HALEX, [fix(g, 'gly', 0, 'lb_per_gal', 'acid_equivalent')], {}, /CHEMISTRY_STRENGTH_INVALID/, 'zero'],
    [HALEX, [fix(g, 'gly', 21, 'lb_per_gal', 'acid_equivalent')], {}, /CHEMISTRY_STRENGTH_INVALID/, 'over 20 lb/gal'],
    [HALEX, [fix(g, 'gly', 1.00000000001, 'lb_per_gal', 'acid_equivalent')], {}, /CHEMISTRY_STRENGTH_INVALID: at most 10 decimal/, 'scale'],
    [HALEX, [{ ...fix(g, 'gly', 2, 'lb_per_gal', 'acid_equivalent'), strength_value: null }], {}, /LABEL_STRENGTH_REQUIRED/, 'unknown'],
    [HALEX, [{ ...fix(g, 'gly', 2, 'lb_per_gal', 'acid_equivalent'), strength_value: '2' }], {}, /LABEL_STRENGTH_REQUIRED/, 'numeric string'],
    [HALEX, [{ ...fix(g, 'gly', 2, 'lb_per_gal', 'acid_equivalent'), source: 'epa_lookup' }], {}, /CHEMISTRY_CHANGE_INVALID/, 'extra field'],
    [HALEX, [fix(g, 'gly', 2, 'lb_per_gal', 'acid_equivalent')], { url: null }, /LABEL_LINK_REQUIRED/, 'no link'],
    [HALEX, [fix(g, 'gly', 2, 'lb_per_gal', 'acid_equivalent')], { url: 'ftp://x/y' }, /LABEL_LINK_REQUIRED/, 'non-http link'],
    [HALEX, [fix(g, 'gly', 2, 'lb_per_gal', 'acid_equivalent')], { url: 'https:///label.pdf' }, /LABEL_LINK_REQUIRED/, 'link without a host'],
    [HALEX, [fix(g, 'gly', 2.09, 'lb_per_gal', 'acid_equivalent')], { url: 'https://www.cdms.net?doc=100-1282' }, /CHEMISTRY_NO_CHANGE|^ok/, 'root query link passes the link check'],
    [HALEX, [{ ...fix(g, 'gly', 2, 'lb_per_gal', 'acid_equivalent'), ingredient_id: fix(g, 'gly', 2, 'lb_per_gal', 'acid_equivalent').ingredient_id.toUpperCase() }], {}, /CHEMISTRY_CHANGE_INVALID: IDs must be lowercase/, 'uppercase ID'],
    [HALEX, [fix(g, 'gly', 2, 'lb_per_gal', 'acid_equivalent')], { reason: '  ' }, /REASON_REQUIRED/, 'blank reason'],
    [HALEX, [fix(g, 'gly', 2, 'lb_per_gal', 'acid_equivalent')], { reg: '55467-15' }, /LABEL_REGISTRATION_NOT_ON_PRODUCT/, 'another product\'s registration'],
    [HALEX, [fix(rowOf(ROUNDUP, 'k'), 'k', 2, 'pct_ww', 'active_ingredient')], {}, /CHEMISTRY_ROW_NOT_FOUND/, 'row of another product'],
    [HALEX, [fix(g, 'gly', 2, 'lb_per_gal', 'acid_equivalent'), fix(g, 'gly', 2.1, 'lb_per_gal', 'acid_equivalent')], {}, /CHEMISTRY_DUPLICATE_CHANGE/, 'same row twice'],
    [HALEX, [fix(g, 'gly', 2.09, 'lb_per_gal', 'acid_equivalent')], {}, /CHEMISTRY_NO_CHANGE/, 'no change'],
    [HALEX, [], {}, /CHEMISTRY_EMPTY/, 'empty'],
    [UNGATED, [fix(rowOf(UNGATED, 'gly'), 'gly', 4, 'lb_per_gal', 'acid_equivalent')], { reg: null }, /LABEL_CORRECTION_NOT_EPA/, 'ungated'],
    [INACTIVE, [fix(rowOf(INACTIVE, 'gly'), 'gly', 4, 'lb_per_gal', 'acid_equivalent')], { reg: '100-9998' }, /PRODUCT_PARENT_INACTIVE/, 'inactive'],
  ];
  for (const [p, c, opts, re, label] of refusals) assert.match(labelSave(p, c, opts), re, label);
  assert.equal(version(HALEX), v0, 'nothing written by any refusal');
  console.log(`[P6-P8] ${refusals.length} refusals (other chemical, already-on-product, lb/gal on dry, acid basis unlinked, 0/over-limit/scale/unknown/string strength, extra field, link, reason, registration, foreign row, duplicate row, no change, empty, ungated, inactive)`);

  // P14: all-or-nothing, and order-independent destination checks (A->B with B->C in one save).
  psql(`SET session_replication_role = replica;
    INSERT INTO public.product_parent_ingredients (parent_id, ingredient_id, strength_value, strength_unit, strength_basis, source, source_note, created_by, updated_by)
    VALUES ('${PREMIX}', (SELECT id FROM public.active_ingredients WHERE cas = '${CAS.gly}'), 5, 'pct_ww', 'active_ingredient', 'epa_lookup', 'EPA lookup of 100-9997', '${ADMIN}', '${ADMIN}');`);
  const pv = version(PREMIX);
  assert.match(labelSave(PREMIX, [fix(rowOf(PREMIX, 'k'), 'ipa', 30, 'pct_ww', 'active_ingredient'), fix(rowOf(PREMIX, 'gly'), 'k', 5, 'pct_ww', 'active_ingredient')], { reg: '100-9997' }),
    /INGREDIENT_ALREADY_ON_PARENT/, 'B->C then A->B');
  assert.match(labelSave(PREMIX, [fix(rowOf(PREMIX, 'gly'), 'k', 5, 'pct_ww', 'active_ingredient'), fix(rowOf(PREMIX, 'k'), 'ipa', 30, 'pct_ww', 'active_ingredient')], { reg: '100-9997' }),
    /INGREDIENT_ALREADY_ON_PARENT/, 'A->B then B->C');
  assert.match(labelSave(PREMIX, [fix(rowOf(PREMIX, 'k'), 'k', 3, 'lb_per_gal', 'active_ingredient'), fix(rowOf(PREMIX, 'gly'), 'dicamba', 5, 'pct_ww', 'active_ingredient')], { reg: '100-9997' }),
    /LABEL_FORM_NOT_SAME_CHEMICAL/, 'second row bad');
  // The save itself (fingerprint computed directly, no preview) also refuses and keeps the first row.
  const bad = [fix(rowOf(PREMIX, 'k'), 'k', 3, 'lb_per_gal', 'active_ingredient'), fix(rowOf(PREMIX, 'gly'), 'dicamba', 5, 'pct_ww', 'active_ingredient')];
  assert.match(attempt(ADMIN, `t := public._label_correction_fingerprint('${PREMIX}', ${J(bad)}, '100-9997', ${q(LABEL)});
    ${asUser(`r := public.correct_parent_chemistry_from_label('${PREMIX}', ${pv}, t, ${J(bad)}, '100-9997', ${q(LABEL)}, 'r', 'p14-direct');`)} v := r::text;`, { commit: true }),
    /LABEL_FORM_NOT_SAME_CHEMICAL/, 'direct save, second row bad');
  assert.match(rowText(PREMIX, 'k'), /^30\|pct_ww\|active_ingredient\|epa_lookup\|/, 'first row untouched after the second failed');
  assert.equal(version(PREMIX), pv);
  console.log('[P14] a save whose second row fails changes nothing; A->B with B->C is refused in either order');

  // P9: same key twice -> one change; same key, other content -> refused; stale version / changed preview -> refused.
  const key = 'same-key-p9';
  const c9 = [fix(rowOf(HALEX, 'meso'), 'meso', 0.21, 'lb_per_gal', 'active_ingredient')];
  const pre = JSON.parse(attempt(ADMIN, `${asUser(`r := public.preview_parent_label_correction('${HALEX}', ${J(c9)}, '100-1282', ${q(LABEL)});`)} v := r::text;`).slice(3));
  const save9 = (k, reason = 'Label states it') => attempt(ADMIN, `${asUser(`r := public.correct_parent_chemistry_from_label('${HALEX}', ${pre.chemistry_version}, ${q(pre.preview_fingerprint)}, ${J(c9)}, '100-1282', ${q(LABEL)}, ${q(reason)}, ${q(k)});`)} v := r::text;`, { commit: true });
  const first = save9(key);
  assert.match(first, /^ok\|/, first);
  const v9 = version(HALEX);
  assert.equal(save9(key), first, 'same key, same request: the saved result, no second change');
  assert.match(save9(key, 'other reason'), /IDEMPOTENCY_PAYLOAD_MISMATCH/, 'same key, other content');
  assert.equal(version(HALEX), v9, 'no second change');
  assert.match(attempt(ADMIN, `${asUser(`r := public.correct_parent_chemistry_from_label('${HALEX}', 1, 'stale', ${J(c9)}, '100-1282', ${q(LABEL)}, 'r', 'stale-key');`)} v := r::text;`), /CHEMISTRY_STALE/);
  assert.match(attempt(ADMIN, `${asUser(`r := public.correct_parent_chemistry_from_label('${HALEX}', ${v9}, 'not-the-preview', ${J(c9)}, '100-1282', ${q(LABEL)}, 'r', 'fp-key');`)} v := r::text;`), /CHEMISTRY_PREVIEW_CHANGED/);
  assert.match(attempt(ADMIN, `${asUser(`r := public.correct_parent_chemistry_from_label('${HALEX}', ${v9}, 'x', ${J(c9)}, '100-1282', ${q(LABEL)}, 'r', NULL);`)} v := r::text;`), /IDEMPOTENCY_KEY_REQUIRED/);
  // The previewed link is bound: saving the same correction with another link is refused.
  const c9b = [fix(rowOf(HALEX, 'meso'), 'meso', 0.209, 'lb_per_gal', 'active_ingredient')];
  const pre9b = JSON.parse(attempt(ADMIN, `${asUser(`r := public.preview_parent_label_correction('${HALEX}', ${J(c9b)}, '100-1282', ${q(LABEL)});`)} v := r::text;`).slice(3));
  assert.ok(pre9b.preview_fingerprint, JSON.stringify(pre9b));
  assert.match(attempt(ADMIN, `${asUser(`r := public.correct_parent_chemistry_from_label('${HALEX}', ${v9}, ${q(pre9b.preview_fingerprint)}, ${J(c9b)}, '100-1282', 'https://example.org/other-label.pdf', 'r', 'swap-link');`)} v := r::text;`), /CHEMISTRY_PREVIEW_CHANGED/);
  assert.equal(version(HALEX), v9);
  console.log('[P9] replayed key gives no second change; a stale version, a changed preview, a missing key and a swapped label link are refused');

  console.log('\nCMP2_LABEL_CORRECTIONS_PROOF_PASS');
} finally {
  if (process.env.KEEP_CONTAINER !== '1') removeContainer();
}
