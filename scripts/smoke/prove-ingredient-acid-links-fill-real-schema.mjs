#!/usr/bin/env node
/**
 * Real-schema proof for 20270422190000_ingredient_acid_links_fill.sql (CMP-2 data job, Mason 2026-12-09).
 *
 * Builds the production baseline plus every migration before the candidate in a network-disabled PostgreSQL
 * container (scripts/smoke/undo-paths/harness.mjs). Fixture mirrors live 2026-12-09: the 31 salt / ester forms with
 * their live names and CAS (one without a CAS), the five acid records that already exist unflagged, the "Glufosinate"
 * record carrying the ammonium-salt CAS, and two EPA-numbered products. Then:
 *   1. a conflicting pre-existing link makes the whole file refuse and change nothing;
 *   2. applied (one transaction): every form points at its acid with the listed share, 16 acids are created, 5 flagged,
 *      Glufosinate renamed; one ingredient event per change; one 'corrected' chemistry event and a version bump per
 *      product using a linked form; product ingredient rows untouched; _chemistry_convert now yields acid equivalents;
 *   3. a second run writes nothing.
 *
 * Run: node scripts/smoke/prove-ingredient-acid-links-fill-real-schema.mjs   (needs Docker; never touches live)
 * Prints INGREDIENT_ACID_LINKS_FILL_PROOF_PASS on success.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildContainer, removeContainer, seedUsers, psql, scalar, USERS, ROOT, NAME, docker } from './undo-paths/harness.mjs';

const CANDIDATE = '20270422190000_ingredient_acid_links_fill.sql';
const candidate = readFileSync(path.join(ROOT, 'supabase', 'migrations', CANDIDATE), 'utf8').replaceAll('\r\n', '\n');
const PSQL = ['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1'];
const apply = () => docker([...PSQL, '-1'], { input: candidate, allowFailure: true });
const ADMIN = USERS.admin;
const P1 = '00000000-0000-4000-8000-0000000000a1';
const P2 = '00000000-0000-4000-8000-0000000000a2';

// live names and CAS, 2026-12-09
const FORMS = [
  ['2,4-D, 2-ethylhexyl ester', '1928-43-4'], ['2,4-D, butoxyethyl ester', '1929-73-3'], ['2,4-D, choline salt', '1048373-72-3'],
  ['2,4-D, dimethylamine salt', '2008-39-1'], ['2,4-D, triisopropanolamine salt', '32341-80-3'],
  ['Aminopyralid, potassium salt', '566191-87-5'], ['Aminopyralid, triisopropanolamine salt', '566191-89-7'],
  ['Clopyralid, dimethylamine salt', '1096483-37-2'], ['Clopyralid, monoethanolamine salt', '57754-85-5'],
  ['Dicamba, diglycolamine salt', '104040-79-1'], ['Dicamba, dimethylamine salt', '2300-66-5'], ['Dicamba, sodium salt', '1982-69-0'],
  ['Diflufenzopyr-sodium', '109293-98-3'], ['Diquat dibromide', '85-00-7'], ['Fluroxypyr 1-methylheptyl ester', '81406-37-3'],
  ['glufosinate-P-ammonium', '73777-50-1'], ['Glyphosate, dimethylammonium salt', '34494-04-7'],
  ['Glyphosate, isopropylamine salt', '38641-94-0'], ['Glyphosate, potassium salt', '70901-12-1'], ['Imazamox, sodium salt', null],
  ['Imazethapyr, ammonium salt', '101917-66-2'], ['Iodosulfuron-methyl-sodium', '144550-36-7'], ['MCPP-P, DMA salt', '66423-09-4'],
  ['Paraquat dichloride', '1910-42-5'], ['Picloram, potassium salt', '2545-60-0'], ['Picloram, triisopropanolamine salt', '6753-47-5'],
  ['Sodium acifluorfen', '62476-59-9'], ['Sodium bentazon', '50723-80-3'], ['Sodium salt of fomesafen', '108731-70-0'],
  ['Triclopyr, butoxyethyl ester', '64700-56-7'], ['Glufosinate', '77182-82-2'],
];
const ACIDS = [['Glyphosate', '1071-83-6'], ['Clopyralid', '1702-17-6'], ['Imazamox', '114311-32-9'], ['Imazethapyr', '81335-77-5'],
  ['Indole-3-butyric acid', '133-32-4']];
const q = (s) => (s == null ? 'NULL' : `'${s.replaceAll("'", "''")}'`);
const ingInserts = [...FORMS, ...ACIDS].map(([n, c]) => `(${q(n)}, ${q(c)}, '${ADMIN}', '${ADMIN}')`).join(',\n');
const ingId = (name) => `(SELECT id FROM public.active_ingredients WHERE name = ${q(name)})`;
const counts = () => scalar(`SELECT (SELECT count(*) FROM public.active_ingredient_events) || ':' ||
  (SELECT count(*) FROM public.product_chemistry_events) || ':' || (SELECT count(*) FROM public.active_ingredients);`);

try {
  buildContainer({ stopBefore: CANDIDATE });
  seedUsers();
  // 0. An empty rebuild (every migration replayed, no chemistry data) skips and writes nothing.
  const empty = apply();
  assert.equal(empty.status, 0, `empty apply failed: ${empty.stderr}`);
  assert.match(empty.stderr, /ACID_FILL_SKIPPED/);
  assert.equal(scalar(`SELECT count(*) FROM public.active_ingredients;`), '0', 'empty rebuild wrote nothing');
  console.log('[empty] no listed forms -> skipped, nothing written');
  psql(`SET session_replication_role = replica;
    UPDATE public.profiles SET role = 'admin', is_active = true WHERE id = '${ADMIN}';
    INSERT INTO public.product_parents (id, name, product_form, formulation_type, category, generic_epa_registration, is_active, created_by, updated_by) VALUES
      ('${P1}', '[PROVER] Halex-like', 'liquid', 'SC', 'Herbicide', '100-1282', true, '${ADMIN}', '${ADMIN}'),
      ('${P2}', '[PROVER] Roundup-like', 'liquid', 'SL', 'Herbicide', '55467-15', true, '${ADMIN}', '${ADMIN}');
    INSERT INTO public.active_ingredients (name, cas, created_by, updated_by) VALUES ${ingInserts};
    INSERT INTO public.product_parent_ingredients (parent_id, ingredient_id, strength_value, strength_unit, strength_basis, source, source_note, created_by, updated_by) VALUES
      ('${P1}', ${ingId('Glyphosate')}, 20.5, 'pct_ww', 'active_ingredient', 'epa_lookup', 'EPA', '${ADMIN}', '${ADMIN}'),
      ('${P1}', ${ingId('2,4-D, choline salt')}, 5, 'pct_ww', 'active_ingredient', 'epa_lookup', 'EPA', '${ADMIN}', '${ADMIN}'),
      ('${P2}', ${ingId('Glyphosate, isopropylamine salt')}, 53.8, 'pct_ww', 'active_ingredient', 'epa_lookup', 'EPA', '${ADMIN}', '${ADMIN}');
    INSERT INTO public.product_parent_chemistry_state (parent_id, chemistry_version, updated_by) VALUES ('${P1}', 1, '${ADMIN}'), ('${P2}', 1, '${ADMIN}');`);
  const rowsBefore = scalar(`SELECT string_agg(row_version || ':' || strength_value || ':' || ingredient_id, ',' ORDER BY id) FROM public.product_parent_ingredients;`);

  // 1. A conflicting link refuses the whole file and changes nothing.
  psql(`UPDATE public.active_ingredients SET canonical_ingredient_id = ${ingId('Glyphosate')}, canonical_fraction = 0.5, fraction_basis = 'acid_equivalent' WHERE name = 'Dicamba, sodium salt';`);
  const c0 = counts();
  const bad = apply();
  assert.notEqual(bad.status, 0, 'conflict must refuse');
  assert.match(`${bad.stdout}${bad.stderr}`, /ACID_FILL_CONFLICT: Dicamba, sodium salt/);
  assert.equal(counts(), c0, 'refused run wrote nothing');
  assert.equal(scalar(`SELECT name FROM public.active_ingredients WHERE cas = '77182-82-2';`), 'Glufosinate', 'rename rolled back');
  psql(`UPDATE public.active_ingredients SET canonical_ingredient_id = NULL, canonical_fraction = NULL, fraction_basis = NULL WHERE name = 'Dicamba, sodium salt';`);
  console.log('[refuse] a form already linked differently -> ACID_FILL_CONFLICT, nothing written');

  // 2. Apply.
  const ok = apply();
  assert.equal(ok.status, 0, `apply failed: ${ok.stderr}`);
  assert.match(ok.stderr, /ACID_FILL_DONE ingredients_changed=53 products_corrected=2/, ok.stderr);
  assert.equal(scalar(`SELECT count(*) FROM public.active_ingredients WHERE canonical_ingredient_id IS NOT NULL AND fraction_basis = 'acid_equivalent';`), '31', '31 forms linked');
  assert.equal(scalar(`SELECT count(*) FROM public.active_ingredients WHERE is_parent_form;`), '21', '21 acids flagged');
  assert.equal(scalar(`SELECT count(*) FROM public.active_ingredient_events WHERE event_type = 'created';`), '16', '16 acids created');
  assert.equal(scalar(`SELECT f.canonical_fraction || ':' || a.name || ':' || a.cas FROM public.active_ingredients f JOIN public.active_ingredients a ON a.id = f.canonical_ingredient_id WHERE f.name = 'Glyphosate, isopropylamine salt';`),
    '0.7410:Glyphosate:1071-83-6');
  assert.equal(scalar(`SELECT a.name FROM public.active_ingredients f JOIN public.active_ingredients a ON a.id = f.canonical_ingredient_id WHERE f.name = 'Imazamox, sodium salt';`), 'Imazamox', 'matched by name');
  assert.equal(scalar(`SELECT f.canonical_fraction || ':' || a.cas FROM public.active_ingredients f JOIN public.active_ingredients a ON a.id = f.canonical_ingredient_id WHERE f.name = 'Iodosulfuron-methyl-sodium';`), '0.9585:144550-06-1', 'iodosulfuron-methyl, not the free acid');
  assert.equal(scalar(`SELECT f.name || ':' || a.name || ':' || a.cas FROM public.active_ingredients f JOIN public.active_ingredients a ON a.id = f.canonical_ingredient_id WHERE f.cas = '77182-82-2';`),
    'Glufosinate-ammonium:Glufosinate:51276-47-2', 'glufosinate renamed and linked');
  assert.equal(scalar(`SELECT count(*) FROM public.active_ingredient_events WHERE changed_by = '22c1fc50-4d2a-4baa-8ff8-341c0c7edd4f';`), '53', 'one event per change, approver recorded');
  assert.equal(scalar(`SELECT string_agg(chemistry_version::text, ',' ORDER BY parent_id) FROM public.product_parent_chemistry_state WHERE parent_id IN ('${P1}', '${P2}');`), '2,2', 'versions bumped');
  assert.equal(scalar(`SELECT count(*) FROM public.product_chemistry_events WHERE event_type = 'corrected' AND after_values->>'source_path' = 'ingredient_acid_links_fill';`), '2');
  assert.equal(scalar(`SELECT string_agg(row_version || ':' || strength_value || ':' || ingredient_id, ',' ORDER BY id) FROM public.product_parent_ingredients;`), rowsBefore, 'product rows untouched');
  assert.equal(scalar(`SELECT (public._chemistry_convert(53.8, 1, 'active_ingredient', ${ingId('Glyphosate, isopropylamine salt')}, NULL)->>'num')::numeric;`), '39.86580', 'IPA salt -> acid equivalent');
  assert.equal(scalar(`SELECT public._chemistry_convert(20.5, 1, 'active_ingredient', ${ingId('Glyphosate')}, NULL)->>'num';`), '20.5', 'the acid is its own ae');
  // Every form -> acid CAS : share, typed from the approved worksheet (PubChem molecular weights), not from the migration.
  const EXPECTED_LINKS = [
    "2,4-D, 2-ethylhexyl ester|94-75-7|0.6634",
    "2,4-D, butoxyethyl ester|94-75-7|0.6881",
    "2,4-D, choline salt|94-75-7|0.6818",
    "2,4-D, dimethylamine salt|94-75-7|0.8306",
    "2,4-D, triisopropanolamine salt|94-75-7|0.5361",
    "Aminopyralid, potassium salt|150114-71-9|0.8446",
    "Aminopyralid, triisopropanolamine salt|150114-71-9|0.5197",
    "Clopyralid, dimethylamine salt|1702-17-6|0.8099",
    "Clopyralid, monoethanolamine salt|1702-17-6|0.7587",
    "Dicamba, diglycolamine salt|1918-00-9|0.6777",
    "Dicamba, dimethylamine salt|1918-00-9|0.8306",
    "Dicamba, sodium salt|1918-00-9|0.9095",
    "Diflufenzopyr-sodium|109293-97-2|0.9383",
    "Diquat dibromide|2764-72-9|0.5355",
    "Fluroxypyr 1-methylheptyl ester|69377-81-7|0.6945",
    "Glufosinate-ammonium|51276-47-2|0.9141",
    "Glyphosate, dimethylammonium salt|1071-83-6|0.7895",
    "Glyphosate, isopropylamine salt|1071-83-6|0.7410",
    "Glyphosate, potassium salt|1071-83-6|0.8161",
    "Imazamox, sodium salt|114311-32-9|0.9328",
    "Imazethapyr, ammonium salt|81335-77-5|0.9444",
    "Iodosulfuron-methyl-sodium|144550-06-1|0.9585",
    "MCPP-P, DMA salt|16484-77-8|0.8264",
    "Paraquat dichloride|4685-14-7|0.7243",
    "Picloram, potassium salt|1918-02-1|0.8640",
    "Picloram, triisopropanolamine salt|1918-02-1|0.5581",
    "Sodium acifluorfen|50594-66-6|0.9427",
    "Sodium bentazon|25057-89-0|0.9162",
    "Sodium salt of fomesafen|72178-02-0|0.9525",
    "Triclopyr, butoxyethyl ester|55335-06-3|0.7193",
    "glufosinate-P-ammonium|35597-44-5|0.9141",
  ];
  const links = scalar(`SELECT string_agg(f.name || '|' || a.cas || '|' || f.canonical_fraction, ';;') FROM public.active_ingredients f JOIN public.active_ingredients a ON a.id = f.canonical_ingredient_id;`).split(';;').sort();
  assert.deepEqual(links, [...EXPECTED_LINKS].sort(), 'every form links to the approved acid with the approved share');
  console.log('[apply] 31 forms linked, 16 acids created, 5 flagged, Glufosinate renamed; events + versions written; product rows untouched');

  // 3. Second run writes nothing.
  const c1 = counts();
  const again = apply();
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stderr, /ingredients_changed=0 products_corrected=0/);
  assert.equal(counts(), c1, 'second run wrote nothing');
  console.log('[rerun] second run changed nothing');

  console.log('\nINGREDIENT_ACID_LINKS_FILL_PROOF_PASS');
} finally {
  if (process.env.KEEP_CONTAINER !== '1') removeContainer();
}
