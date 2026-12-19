#!/usr/bin/env node
/**
 * Full-chain local SQL proof for CMP-2 package A. Uses only an isolated, network-disabled PostgreSQL
 * container and invented rows from scripts/smoke/fixtures/cmp2-brand-vs-generic.sql.
 *
 * Run from this checkout after the migration is present:
 *   node scripts/smoke/prove-cmp2-brand-vs-generic-real-schema.mjs
 * The script always chooses its own fresh container name; it cannot attach to a caller-named container.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';


const ROOT = process.cwd();
const CANDIDATE = '20270429040000_cmp2_brand_vs_generic.sql';
const MIGRATION = path.join(ROOT, 'supabase', 'migrations', CANDIDATE);
const FIXTURE = path.join(ROOT, 'scripts', 'smoke', 'fixtures', 'cmp2-brand-vs-generic.sql');
const NAME = `crx-cmp2-proof-${process.pid}-${Date.now().toString(36)}`;
// Don't allow the harness override to target a pre-existing operator container.
process.env.UNDO_PATHS_CONTAINER = NAME;
const { applyAsOneMessage, asUser, attempt, buildContainer, claims, docker, id, psql, refuse, removeContainer, scalar, seedUsers, USERS } =
  await import('./undo-paths/harness.mjs');

const ADMIN = USERS.admin;
const REP = USERS.rep;
const DRIVER = USERS.driver;
const UUID = (n) => id(String(n));
const P = {
  brand: UUID('101'), copy1: UUID('102'), copy2: UUID('103'), glyRef: UUID('104'), smetRef: UUID('105'),
  mesoRef: UUID('106'), altGly: UUID('107'), wrong: UUID('108'), premix: UUID('109'), singleBrand: UUID('110'),
  singleGeneric: UUID('111'), dryBrand: UUID('112'), dryGeneric: UUID('113'), saltBrand: UUID('114'),
  incomplete: UUID('115'), empty: UUID('116'), truncated: UUID('117'),
};
const S = {
  brand1: UUID('301'), brand2: UUID('302'), brandUnpriced: UUID('303'), brandBulk: UUID('304'),
  copy1: UUID('311'), copy1Inactive: UUID('312'), copy2: UUID('321'), glyRef: UUID('331'), smetRef: UUID('341'),
  mesoRef: UUID('351'), altGly: UUID('361'), wrong: UUID('371'), premix: UUID('381'), singleBrand: UUID('391'),
  singleBrandZero: UUID('392'), singleGeneric: UUID('401'), dryBrand: UUID('411'), dryGeneric: UUID('421'),
  saltBrand: UUID('431'), incomplete: UUID('441'), empty: UUID('451'), truncated: UUID('461'),
};
const A = { gly: UUID('1'), smet: UUID('2'), meso: UUID('3'), dry: UUID('4'), single: UUID('5'), salt: UUID('6'), other: UUID('7') };

const q = (s) => `'${String(s).replaceAll("'", "''")}'`;
const j = (v) => `${q(JSON.stringify(v))}::jsonb`;
function good(result, label) {
  assert.ok(result.startsWith('ok|'), `${label} failed: ${result}`);
  return result.slice(3);
}
function runAs(uid, statement, { commit = false } = {}) {
  return attempt(uid, `${asUser(`r := ${statement};`)} v := r::text;`, { commit });
}
function rpc(uid, statement) {
  return JSON.parse(good(runAs(uid, statement), statement));
}
function ratioIs(r, n, d = 1n) {
  assert.ok(r, `expected ratio ${n}/${d}, got ${JSON.stringify(r)}`);
  assert.ok(BigInt(r.denominator) > 0n);
  assert.equal(BigInt(r.numerator) * d, BigInt(n) * BigInt(r.denominator), JSON.stringify(r));
}
function rowOf(result, parent, product) {
  return result.rows.find((r) => r.parent_id === parent && (!product || r.product_id === product));
}
function componentOf(row, acid) { return row.components.find((c) => c.acid_ingredient_id === acid); }
function setParent(parent, enabled, version, key, impact = null) {
  const state = impact ? null : rpc(ADMIN, 'public.list_cmp_reference_generics()');
  const currentImpact = impact || state.generic_parents.find((g) => g.parent_id === parent)?.impact;
  assert.ok(currentImpact, `no management impact found for ${parent}`);
  return runAs(ADMIN, `public.set_cmp_generic_parent(${q(parent)}, ${enabled}, ${j(currentImpact)}, ${version}, ${q(key)})`, { commit: true });
}
function setReference(acid, product, parent, version, key, uid = ADMIN, commit = true) {
  return runAs(uid, `public.set_cmp_reference_generic(${q(acid)}, ${product ? q(product) : 'NULL'}, ${parent ? q(parent) : 'NULL'}, ${version}, ${q(key)})`, { commit });
}
function setCopy(brand, mode, product, parent, version, key, uid = ADMIN, commit = true) {
  return runAs(uid, `public.set_cmp_copy(${q(brand)}, ${q(mode)}, ${product ? q(product) : 'NULL'}, ${parent ? q(parent) : 'NULL'}, ${version}, ${q(key)})`, { commit });
}
function comparisonCall(parents, tier = 1, swaps = [], rates = [], category = null) {
  const parentSql = parents === null ? 'NULL::uuid[]' : `ARRAY[${parents.map(q).join(',')}]::uuid[]`;
  return `public.get_brand_vs_generic(${parentSql}, ${category === null ? 'NULL' : q(category)}, ${tier}, ${j(swaps)}, ${j(rates)})`;
}
function compare(uid, parents, tier = 1, swaps = [], rates = [], category = null) {
  return rpc(uid, comparisonCall(parents, tier, swaps, rates, category));
}
function compareSize(parent, size, target = 'r', tier = 1, swaps = []) {
  return asUser(`SELECT value INTO ${target} FROM jsonb_array_elements(
      public.get_brand_vs_generic(ARRAY[${q(parent)}]::uuid[], NULL, ${tier}, ${j(swaps)})->'rows')
    WHERE value->>'product_id' = ${q(size)};`);
}
function correctStrength(parent, ingredient, registration, printed, basis, key, unit = 'lb_per_gal') {
  const url = 'https://example.invalid/cmp2-proof-label.pdf';
  return `
    r3 := (SELECT jsonb_build_array(jsonb_build_object('row_id', id, 'ingredient_id', ingredient_id,
      'strength_value', ${Number(printed)}, 'strength_unit', ${q(unit)}, 'strength_basis', ${q(basis)}, 'printed_strength', ${q(printed)}))
      FROM public.product_parent_ingredients WHERE parent_id = ${q(parent)} AND ingredient_id = ${q(ingredient)} AND status = 'active');
    ${asUser(`r2 := public.preview_parent_label_correction(${q(parent)}, r3, ${q(registration)}, ${q(url)});`)}
    ASSERT r2->>'refusal' IS NULL, r2::text;
    ${asUser(`r2 := public.correct_parent_chemistry_from_label(${q(parent)}, (r2->>'chemistry_version')::bigint,
      r2->>'preview_fingerprint', r3, ${q(registration)}, ${q(url)}, 'Invented label checked', ${q(key)});`)}
  `;
}
function management() { return rpc(ADMIN, 'public.list_cmp_reference_generics()'); }
function editCopyRegistration(changes, key) {
  return `public.set_epa_registration('90000-1002',
    (SELECT registration_version FROM public.epa_registrations WHERE epa_registration = '90000-1002'),
    ${j(changes)}, 'CMP2 registration proof', NULL, ${q(key)})`;
}
function copyRecord(brand) { return management().copies.find((c) => c.brand_parent_id === brand); }
function versionOfRef(acid) { return management().references.find((r) => r.acid_ingredient_id === acid).row_version; }

function dockerAsync(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { cwd: ROOT, windowsHide: true });
    let stdout = ''; let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}
async function concurrent(sql1, sql2) {
  const args = ['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1'];
  return Promise.all([dockerAsync(args, sql1), dockerAsync(args, sql2)]);
}
function session(uid, sql) {
  return `BEGIN;\n${claims(uid)}\nSELECT pg_sleep(0.25);\nSET LOCAL ROLE authenticated;\n${sql}\nRESET ROLE;\nCOMMIT;\n`;
}
function expectConcurrentWinnerAndStale(results, label) {
  const winners = results.filter((r) => r.code === 0 && r.stdout.includes('"row_version"'));
  const stale = results.filter((r) => r.code !== 0 && /CMP_STALE/.test(r.stderr));
  assert.equal(winners.length, 1, `${label}: expected one committed write: ${JSON.stringify(results)}`);
  assert.equal(stale.length, 1, `${label}: expected one stale refusal: ${JSON.stringify(results)}`);
}
function expectSameReceipt(results, label) {
  const receipts = results.map((result) => {
    assert.equal(result.code, 0, `${label}: ${result.stderr}`);
    return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
  });
  assert.deepEqual(receipts[0], receipts[1], label);
  assert.equal(receipts[0].row_version, 2, label);
}
function epaResult(registration, names, extra = {}) {
  return {
    found: true, regType: 'section3', eparegno: registration, productname: 'Invented CMP2 label', manufacturer: null,
    productStatus: null, latestLabelPdfUrl: null, signalWordCanonical: null, needsManual: false, isCancelled: false,
    rupYn: null, labelPdfs: [], activeIngredients: names.map(name => ({ name, percent: 10, pcCode: null, casNumber: null })), ...extra,
  };
}
function recordEpa(parent, registration, result, key) {
  return `${asUser(`r2 := public.start_epa_lookup(${q(parent)}, ${q(registration)}, ${q(`${key}-start`)});`)}
    SET LOCAL ROLE service_role;
    r2 := public.record_epa_lookup((r2->>'lookup_id')::uuid, ${j(result)}, ${q(`${key}-record`)});
    RESET ROLE;`;
}
function allKeys(obj, out = []) {
  if (obj && typeof obj === 'object') for (const [k, v] of Object.entries(obj)) { out.push(k); allKeys(v, out); }
  return out;
}

try {
  const oldContainer = docker(['container', 'inspect', NAME], { allowFailure: true });
  assert.notEqual(oldContainer.status, 0, `refusing to use an existing container named ${NAME}`);
  assert.ok(readFileSync(MIGRATION, 'utf8').includes('CMP-2 package A'), `missing candidate migration: ${MIGRATION}`);
  buildContainer({ stopBefore: CANDIDATE });
  seedUsers();

  // Exercise representative inputs for every case against the prior schema. These prove that the
  // capability is absent, including for invalid inputs, before any candidate validation can run.
  const priorEntries = [
    'public.get_brand_vs_generic(uuid[],text,integer,jsonb,jsonb)', 'public.list_cmp_options()',
    'public.list_cmp_reference_generics()', 'public.set_cmp_generic_parent(uuid,boolean,jsonb,integer,text)',
    'public.set_cmp_reference_generic(uuid,uuid,uuid,integer,text)', 'public.set_cmp_copy(uuid,text,uuid,uuid,integer,text)',
  ];
  assert.equal(scalar(`SELECT count(*) FROM unnest(ARRAY[${priorEntries.map(q).join(',')}]) f WHERE to_regprocedure(f) IS NOT NULL;`), '0');
  const beforePick = (acid, size, parent, version, key) =>
    `public.set_cmp_reference_generic(${q(acid)}::uuid, ${q(size)}::uuid, ${q(parent)}::uuid, ${version}, ${q(key)})`;
  const beforeCopy = `public.set_cmp_copy('${P.brand}'::uuid, 'selected'::text, '${S.copy1}'::uuid, '${P.copy1}'::uuid, 1, 'before-copy')`;
  const beforeGeneric = `public.set_cmp_generic_parent('${P.glyRef}'::uuid, false, ${j({ references: [], copies: [] })}, 2, 'before-withdraw')`;
  const priorCalls = [
    ['P1', ADMIN, comparisonCall([P.brand])],
    ['P2 / P2b / P4', ADMIN, comparisonCall([P.singleBrand, P.dryBrand])],
    ['P3 / P11', ADMIN, comparisonCall([P.singleBrand], 3)],
    ['P5 / P15', ADMIN, comparisonCall([P.incomplete, P.truncated, P.empty])],
    ['P6', ADMIN, comparisonCall([P.brand], 1, [], [{ parent_id: P.brand, unit: 'fl_oz', rate: '0' }])],
    ['P7 / P20', REP, comparisonCall([P.brand, P.singleBrand])],
    ['P8 read', DRIVER, comparisonCall([P.brand])],
    ['P8 write', REP, beforePick(A.gly, S.glyRef, P.glyRef, 1, 'before-denied')],
    ['P9', ADMIN, beforePick(A.gly, S.premix, P.premix, 1, 'before-wrong-reference')],
    ['P10 first save', ADMIN, beforePick(A.gly, S.glyRef, P.glyRef, 1, 'before-first')],
    ['P10 retry', ADMIN, beforePick(A.gly, S.glyRef, P.glyRef, 1, 'before-first')],
    ['P12', ADMIN, comparisonCall([P.saltBrand])],
    ['P13 / P19 / P24', ADMIN, comparisonCall(null, 1, [], [], 'Herbicide')],
    ['P14 / P16', ADMIN, beforeGeneric],
    ['P16 management', ADMIN, 'public.list_cmp_reference_generics()'],
    ['P17 picker', REP, 'public.list_cmp_options()'],
    ['P18', ADMIN, comparisonCall([P.brand], 1, [], [{ parent_id: P.brand, unit: 'qt', rate: '2' }])],
    ['P21', REP, comparisonCall([P.brand], 1, [{ brand_product_id: S.brand1, acid_ingredient_id: A.gly, product_id: S.wrong }])],
    ['P22', ADMIN, beforeCopy], ['P23', ADMIN, beforeCopy],
  ];
  for (const [cases, uid, statement] of priorCalls) {
    assert.match(runAs(uid, statement), /^42883\|/, `before migration ${cases}: ${statement}`);
  }
  console.log(`[before] P1–P24: ${priorCalls.length} representative authenticated calls across all six entry points fail with undefined-function`);

  // Old additions and moves can have a transaction timestamp before a lookup but attach later.
  const fixtureActives = ['CMP2 Proof Glyphosate', 'CMP2 Proof S-Metolachlor', 'CMP2 Proof Mesotrione'];
  const fixture = readFileSync(FIXTURE, 'utf8');
  psql(fixture.replace(/COMMIT;\s*$/, '') + `
    INSERT INTO public.product_parent_events(parent_id,event_type,affected,changed_by)
      VALUES ('${P.brand}','size_moved','[{"product_id":"${S.brand2}"}]','${ADMIN}'),
             ('${P.brand}','size_added','[{"product_id":"${S.brandBulk}"}]','${ADMIN}'),
             ('${P.brand}','created','[{"product_id":"${S.brand1}"}]','${ADMIN}');
    INSERT INTO public.product_change_history(product_id, change_type, field_name, old_value, new_value, changed_by, changed_at)
      VALUES ('${S.brand1}', 'updated', 'epa_registration', '90000-1002', '90000-1001', '${ADMIN}', now() - interval '1 day');
    -- The parent adopted a number already on its size, so there is no individual number change to find.
    INSERT INTO public.product_parent_events(parent_id, event_type, before_values, after_values, affected, changed_by)
      VALUES ('${P.copy1}', 'identity_corrected', '{"generic_epa_registration":null}',
        '{"generic_epa_registration":"90000-1002"}',
        '[{"product_id":"${S.copy1}"},{"product_id":"${S.copy1Inactive}"}]', '${ADMIN}');
    SET LOCAL session_replication_role = origin;
    ${readFileSync(MIGRATION, 'utf8')}
    ${claims(ADMIN)}
    DO $legacy$ DECLARE r2 jsonb; BEGIN
      ASSERT public._cmp_epa_problem('${P.brand}','${S.brand2}') LIKE '%verification required%';
      ASSERT public._cmp_epa_problem('${P.brand}','${S.brandBulk}') LIKE '%verification required%',
        'a historical addition needs a fresh check';
      ASSERT public._cmp_epa_problem('${P.brand}','${S.brand1}') IS NULL,
        'a registration edit before initial grouping must not invalidate later family evidence';
      ASSERT public._cmp_epa_problem('${P.copy1}','${S.copy1}') LIKE '%verification required%',
        'a historical family registration correction needs fresh evidence even if the size number stayed the same';
      ${recordEpa(P.brand, '90000-1001', epaResult('90000-1001', fixtureActives), 'historical')}
      ASSERT r2->>'outcome' = 'proposal', r2::text;
      ${asUser(`r2 := public.commit_epa_proposal((r2->>'proposal_id')::uuid, 1, '[]', 'cmp2-historical-commit');`)}
      ASSERT r2->>'status' = 'committed', r2::text;
      ASSERT public._cmp_epa_problem('${P.brand}','${S.brand2}') IS NULL;
      ASSERT public._cmp_epa_problem('${P.brand}','${S.brandBulk}') IS NULL;
      ASSERT public._cmp_epa_problem('${P.copy1}','${S.copy1}') LIKE '%verification required%';
      ${recordEpa(P.copy1, '90000-1002', epaResult('90000-1002', fixtureActives), 'historical-adoption')}
      ASSERT r2->>'outcome' = 'proposal', r2::text;
      ${asUser(`r2 := public.commit_epa_proposal((r2->>'proposal_id')::uuid, 1, '[]', 'cmp2-historical-adoption');`)}
      ASSERT r2->>'status' = 'committed', r2::text;
      ASSERT public._cmp_epa_problem('${P.copy1}','${S.copy1}') IS NULL;
    END $legacy$;
    ROLLBACK;`);
  console.log('[P15] Historical additions, moves and registration corrections need fresh checks. Unaffected sizes stay available.');
  const applied = applyAsOneMessage(MIGRATION, { allowFailure: true });
  assert.equal(applied.status, 0, `candidate migration failed:\n${applied.stdout}\n${applied.stderr}`);
  assert.equal(scalar(`SELECT count(*) FROM unnest(ARRAY[${priorEntries.map(q).join(',')}]) f WHERE to_regprocedure(f) IS NOT NULL;`), String(priorEntries.length));
  psql(fixture);
  console.log('[fixture] synthetic chemistry, prices, sizes, rates and current EPA evidence installed');

  const privateTables = ['cmp_generic_parents', 'cmp_reference_generics', 'cmp_copy_overrides', 'cmp_choice_history'];
  const privateTableOids = `ARRAY[${privateTables.map(table => `'public.${table}'::regclass`).join(', ')}]`;
  assert.equal(scalar(`SELECT count(*) FROM pg_class WHERE oid = ANY(${privateTableOids}) AND relrowsecurity;`), String(privateTables.length));
  assert.equal(scalar(`SELECT count(*) FROM pg_class c
    CROSS JOIN unnest(ARRAY['anon', 'authenticated', 'service_role', 'metabase_ro']) AS api(role_name)
    WHERE c.oid = ANY(${privateTableOids})
      AND has_table_privilege(api.role_name, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN');`), '0');
  assert.equal(scalar(`SELECT count(*) FROM pg_class c
    CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) acl
    WHERE c.oid = ANY(${privateTableOids}) AND acl.grantee = 0;`), '0');
  for (const actor of [ADMIN, REP]) {
    assert.match(attempt(actor, asUser('PERFORM 1 FROM public.cmp_choice_history;')), /^42501\|/);
    assert.match(attempt(actor, asUser('DELETE FROM public.cmp_choice_history WHERE false;')), /^42501\|/);
  }
  assert.equal(scalar(`SELECT count(*) FROM pg_proc WHERE oid = ANY(ARRAY[
    'public.get_brand_vs_generic(uuid[],text,integer,jsonb,jsonb)'::regprocedure,
    'public.list_cmp_options()'::regprocedure, 'public.list_cmp_reference_generics()'::regprocedure,
    'public.set_cmp_generic_parent(uuid,boolean,jsonb,integer,text)'::regprocedure,
    'public.set_cmp_reference_generic(uuid,uuid,uuid,integer,text)'::regprocedure,
    'public.set_cmp_copy(uuid,text,uuid,uuid,integer,text)'::regprocedure])
    AND prosecdef AND coalesce(array_to_string(proconfig, ','), '') LIKE '%search_path=public, pg_temp%';`), '6');
  assert.equal(scalar(`SELECT count(*) FROM unnest(ARRAY[
    'public.get_brand_vs_generic(uuid[],text,integer,jsonb,jsonb)', 'public.list_cmp_options()',
    'public.list_cmp_reference_generics()', 'public.set_cmp_generic_parent(uuid,boolean,jsonb,integer,text)',
    'public.set_cmp_reference_generic(uuid,uuid,uuid,integer,text)', 'public.set_cmp_copy(uuid,text,uuid,uuid,integer,text)']) f
    WHERE NOT has_function_privilege('authenticated', f, 'EXECUTE') OR has_function_privilege('anon', f, 'EXECUTE')
      OR has_function_privilege('service_role', f, 'EXECUTE') OR has_function_privilege('metabase_ro', f, 'EXECUTE');`), '0');
  assert.equal(scalar(`SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND (p.proname LIKE '\\_cmp\\_%' OR p.proname = '_apply_label_correction') AND
      (has_function_privilege('authenticated', p.oid, 'EXECUTE') OR has_function_privilege('anon', p.oid, 'EXECUTE')
        OR has_function_privilege('service_role', p.oid, 'EXECUTE') OR has_function_privilege('metabase_ro', p.oid, 'EXECUTE'));`), '0');
  assert.equal(scalar(`SELECT count(*) FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'metabase_ro']) AS api(role_name)
    CROSS JOIN unnest(ARRAY['label_decimal_places','label_precision_registration','label_precision_registration_version',
      'label_precision_url','label_precision_date']) AS evidence(field)
    WHERE has_column_privilege(api.role_name, 'public.product_parent_ingredients', evidence.field, 'INSERT, UPDATE');`), '0');
  assert.equal(scalar(`SELECT count(*) FROM unnest(ARRAY['anon','authenticated','service_role','metabase_ro']) api(role_name)
    WHERE has_column_privilege(api.role_name, 'public.product_parent_members', 'cmp_verify_after', 'INSERT, UPDATE');`), '0');
  console.log('[P7/P8/P20] private tables have RLS and no API reads; entry points are definer functions with the pinned path and authenticated-only grants');

  // Read authorization and management projections.
  const options = rpc(ADMIN, 'public.list_cmp_options()');
  assert.equal(options.brands.find((b) => b.parent_id === P.brand)?.can_build, true);
  assert.equal(options.brands.find((b) => b.parent_id === P.truncated)?.can_build, false);
  assert.equal(options.generics.length, 0);
  assert.match(runAs(REP, 'public.list_cmp_reference_generics()'), /CMP_ACCESS_DENIED/);
  assert.match(runAs(ADMIN, 'public.list_cmp_options()'), /^ok\|/);
  assert.match(runAs(REP, `public.get_brand_vs_generic(ARRAY[${q(P.brand)}]::uuid[], NULL, 1, '[]'::jsonb, '[]'::jsonb)`), /^ok\|/);
  assert.match(runAs(DRIVER, `public.get_brand_vs_generic(ARRAY[${q(P.brand)}]::uuid[], NULL, 1, '[]'::jsonb, '[]'::jsonb)`), /CMP_ACCESS_DENIED/);
  assert.match(attempt(ADMIN, `SET LOCAL ROLE anon; PERFORM public.list_cmp_options(); v := 'unexpected';`), /permission denied/);
  assert.match(attempt(ADMIN, `SET LOCAL ROLE authenticated; PERFORM public._cmp_impact('${P.brand}'); v := 'unexpected';`), /permission denied/);
  for (const actor of [DRIVER, USERS.applicator]) {
    assert.match(runAs(actor, 'public.list_cmp_options()'), /CMP_ACCESS_DENIED/);
    assert.match(runAs(actor, `public.get_brand_vs_generic(ARRAY['${P.brand}']::uuid[], NULL, 1)`), /CMP_ACCESS_DENIED/);
  }
  for (const setup of ["denied_pages = ARRAY['brand-vs-generic']", 'is_active = false', "role = 'office'"]) {
    for (const read of ['public.list_cmp_options()', `public.get_brand_vs_generic(ARRAY['${P.brand}']::uuid[],NULL,1)`]) {
      assert.match(attempt(ADMIN, `UPDATE public.profiles SET ${setup} WHERE id = '${REP}';
        ${claims(REP).replaceAll('SELECT set_config', 'PERFORM set_config')}
        ${asUser(`r := ${read};`)} v := r::text;`), /CMP_ACCESS_DENIED/, `${setup}: ${read}`);
    }
    assert.match(attempt(ADMIN, `UPDATE public.profiles SET ${setup} WHERE id = '${REP}';
      ${claims(REP).replaceAll('SELECT set_config', 'PERFORM set_config')}
      ${asUser('PERFORM 1 FROM public.cmp_choice_history;')}`), /^42501\|/, `${setup}: private history`);
  }
  console.log('[P7/P8] admin and rep reads pass, management is admin-only, other/denied/inactive users and anon/private-helper calls are refused');

  // Explicitly review synthetic generics, then bind one saved size per acid. These are the only committed
  // catalog-like writes in the proof, all inside this disposable database and all through app RPCs.
  for (const parent of [P.copy1, P.glyRef, P.smetRef, P.mesoRef, P.altGly, P.premix, P.singleGeneric, P.dryGeneric]) {
    const record = management().generic_parents.find((g) => g.parent_id === parent);
    assert.ok(record, `generic parent missing from management list: ${parent}`);
    assert.match(good(setParent(parent, true, record.row_version, `enable-${parent}`), `enable ${parent}`), /"row_version"\s*:\s*2/);
  }
  assert.match(good(setReference(A.gly, S.glyRef, P.glyRef, 1, 'pick-gly'), 'pick glyphosate'), /"row_version"\s*:\s*2/);
  assert.match(good(setReference(A.smet, S.smetRef, P.smetRef, 1, 'pick-smet'), 'pick S-metolachlor'), /"row_version"\s*:\s*2/);
  assert.match(good(setReference(A.meso, S.mesoRef, P.mesoRef, 1, 'pick-meso'), 'pick mesotrione'), /"row_version"\s*:\s*2/);
  assert.match(good(setReference(A.dry, S.dryGeneric, P.dryGeneric, 1, 'pick-dry'), 'pick dry reference'), /"row_version"\s*:\s*2/);
  console.log('[P1/P2b] saved references are real, reviewed generic sizes with version 2');

  // P1 exact local output uses the invented label figures and named components.
  const p1 = compare(ADMIN, [P.brand]);
  assert.equal(p1.rows.filter((r) => r.parent_id === P.brand).length, 4, 'one result per active package/bulk size');
  const p1Row = rowOf(p1, P.brand, S.brand1);
  assert.ok(p1Row, 'brand package row');
  ratioIs(p1Row.brand.price_per_acre, 1000n);
  ratioIs(p1Row.brand.price_per_equivalent_unit, 2000n);
  ratioIs(p1Row.copy.price_per_acre, 900n);
  ratioIs(p1Row.copy.savings, 100n);
  ratioIs(p1Row.copy.price_per_equivalent_unit, 1800n);
  ratioIs(p1Row.build.price_per_acre, 328757n, 764n);
  ratioIs(p1Row.build.profit_per_acre, -418n);
  ratioIs(p1Row.build.savings_percent, 435243n, 7640n);
  assert.deepEqual(p1Row.profit_winners, ['brand']);
  const gly = componentOf(p1Row, A.gly);
  const smet = componentOf(p1Row, A.smet);
  const meso = componentOf(p1Row, A.meso);
  assert.equal(gly.acid_name, 'CMP2 Proof Glyphosate'); assert.equal(gly.quantity_unit, 'fl_oz'); ratioIs(gly.quantity, 836n, 25n);
  assert.equal(smet.acid_name, 'CMP2 Proof S-Metolachlor'); assert.equal(smet.quantity_unit, 'pt'); ratioIs(smet.quantity, 209n, 191n);
  assert.equal(meso.acid_name, 'CMP2 Proof Mesotrione'); assert.equal(meso.quantity_unit, 'fl_oz'); ratioIs(meso.quantity, 418n, 125n);
  assert.equal(gly.product.product_id, S.glyRef); assert.equal(smet.product.product_id, S.smetRef); assert.equal(meso.product.product_id, S.mesoRef);
  assert.deepEqual(rowOf(p1, P.brand, S.brand2).components.map(c => c.product.product_id).sort(), [S.glyRef, S.smetRef, S.mesoRef]);
  assert.equal(rowOf(p1, P.brand, S.brandUnpriced).brand.price_reason, 'Missing');
  assert.ok(rowOf(p1, P.brand, S.brandUnpriced), 'unpriced package remains visible');
  console.log('[P1/P24] 4 brand size rows; 33.44 fl oz Glyphosate, 209/191 pt S-Metolachlor, and 3.344 fl oz Mesotrione, same saved sizes across packages');

  // Seller verdicts, reverse/equal comparisons, the zero denominator, and admin profit.
  const single = compare(ADMIN, [P.singleBrand]);
  const p2 = rowOf(single, P.singleBrand, S.singleBrand);
  assert.equal(p2.build, null); assert.ok(p2.copy); ratioIs(p2.brand.price_per_acre, 1000n); ratioIs(p2.copy.price_per_acre, 800n); ratioIs(p2.copy.savings, 200n);
  ratioIs(p2.brand.profit_per_acre, 600n); ratioIs(p2.copy.profit_per_acre, -100n);
  assert.ok(p2.profit_winners.includes('brand')); assert.ok(!p2.profit_winners.includes('build'));
  const equal = rowOf(compare(ADMIN, [P.singleBrand], 2), P.singleBrand, S.singleBrand);
  ratioIs(equal.copy.savings, 0n);
  const reverse = rowOf(compare(ADMIN, [P.singleBrand], 3), P.singleBrand, S.singleBrand);
  ratioIs(reverse.copy.savings, -100n);
  const zero = rowOf(compare(ADMIN, [P.singleBrand]), P.singleBrand, S.singleBrandZero);
  ratioIs(zero.brand.price_per_acre, 0n); assert.equal(zero.copy.savings_percent, null);
  const dry = rowOf(compare(ADMIN, [P.dryBrand]), P.dryBrand, S.dryBrand);
  ratioIs(dry.brand.price_per_acre, 1000n); ratioIs(dry.copy.price_per_acre, 800n); ratioIs(dry.copy.savings, 200n);
  ratioIs(dry.brand.price_per_equivalent_unit, 1000n); ratioIs(dry.copy.price_per_equivalent_unit, 800n);
  ratioIs(p2.brand.cost_per_acre, 400n);
  assert.ok(p2.brand.cost_per_acre && p2.copy.cost_per_acre, 'costs are returned for admin');
  console.log('[P2/P2b/P3/P4/P20] exact $2 seller saving, reverse/equal verdicts, genuine zero denominator and admin profit winner/loss, dry pound math');

  // P5/P15: the known incomplete and truncated EPA lists stay visible but cannot rank or silently copy.
  const incompleteResult = compare(ADMIN, [P.incomplete, P.truncated, P.empty]);
  for (const parent of [P.incomplete, P.truncated]) {
    const row = incompleteResult.rows.find((r) => r.parent_id === parent);
    assert.ok(row && row.problems.length > 0, `incomplete evidence must name a gap for ${parent}`);
    assert.equal(row.copy_status, 'none');
    assert.deepEqual(row.profit_winners, []);
    if (parent === P.truncated) assert.equal(row.build, null);
  }
  const empty = incompleteResult.rows.find((r) => r.parent_id === P.empty);
  assert.ok(empty?.problems.some((x) => /No chemistry/i.test(x)));
  console.log('[P5/P15] incomplete, truncated and zero-chemistry category rows remain visible without ranking or auto-copy');

  // P7: recursively inspect the full rep projection. Its bytes cannot carry admin economics or hidden history.
  const repBefore = compare(REP, [P.brand, P.singleBrand]);
  assert.equal(repBefore.is_admin, false);
  const forbidden = allKeys(repBefore).filter((k) => /(^|_)(cost|profit|margin|date)(_|$)|rank|internal|difference/i.test(k));
  assert.deepEqual(forbidden, [], `restricted key leaked to rep: ${forbidden.join(', ')}`);
  assert.equal(JSON.stringify(repBefore).includes('"cost'), false);
  // Capture the private and shared state before either kind of temporary scenario.
  const historyCountBefore = scalar('SELECT count(*) FROM public.cmp_choice_history;');
  const activityCountBefore = scalar('SELECT count(*) FROM public.activity_feed;');
  const choiceState = `SELECT md5((SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY acid_ingredient_id)::text,'') FROM public.cmp_reference_generics t)
    || (SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY brand_parent_id)::text,'') FROM public.cmp_copy_overrides t)
    || (SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY parent_id)::text,'') FROM public.cmp_generic_parents t));`;
  const choiceStateBefore = scalar(choiceState);
  // Price what-ifs are a read input only and are bound to the selected parent and rate unit.
  assert.match(compare(ADMIN, [P.brand], 1, [], [{ parent_id: P.brand, unit: 'fl_oz', rate: '32' }]).rows[0].rate.value, /^32$/);
  for (const rate of ['0', '-1', '', '1000000000', '0.1234567']) {
    assert.match(runAs(ADMIN, `public.get_brand_vs_generic(ARRAY[${q(P.brand)}]::uuid[], NULL, 1,
      '[]'::jsonb, ${j([{ parent_id: P.brand, unit: 'fl_oz', rate }])})`), /CMP_INVALID_RATE/, `invalid rate: ${rate}`);
  }
  const swap = [{ brand_product_id: S.brand1, acid_ingredient_id: A.gly, product_id: S.altGly }];
  const swapOk = compare(REP, [P.brand], 1, swap);
  assert.deepEqual(allKeys(swapOk).filter(k => /(^|_)(cost|profit|margin|date)(_|$)|rank|internal|difference/i.test(k)), []);
  const swappedComponent = componentOf(rowOf(swapOk, P.brand, S.brand1), A.gly);
  assert.equal(swappedComponent.swapped, true); assert.equal(swappedComponent.product.product_id, S.altGly);
  assert.equal(componentOf(rowOf(swapOk, P.brand, S.brand2), A.gly).product.product_id, S.glyRef);
  assert.equal(componentOf(rowOf(compare(ADMIN, [P.brand], 1, swap), P.brand, S.brand1), A.gly).product.product_id, S.altGly);
  assert.equal(componentOf(rowOf(compare(REP, [P.brand]), P.brand, S.brand1), A.gly).product.product_id, S.glyRef);
  assert.ok(componentOf(rowOf(compare(REP, [P.brand], 1, [{ brand_product_id: S.brand1, acid_ingredient_id: A.gly, product_id: S.wrong }]), P.brand, S.brand1), A.gly).problem);
  assert.ok(componentOf(rowOf(compare(REP, [P.brand], 1, [{ brand_product_id: S.brand1, acid_ingredient_id: A.gly, product_id: S.premix }]), P.brand, S.brand1), A.gly).problem);
  assert.equal(scalar('SELECT count(*) FROM public.cmp_choice_history;'), historyCountBefore);
  assert.equal(scalar('SELECT count(*) FROM public.activity_feed;'), activityCountBefore);
  assert.equal(scalar(choiceState), choiceStateBefore);
  console.log('[P6/P20/P21] malformed rates refuse, valid per-size swaps return no cost keys to reps and write no choice/history rows');

  // P22: single match, multiple matches, logged selection/suppression/automatic restoration, and distinct sizes.
  let copy = rowOf(compare(ADMIN, [P.brand]), P.brand, S.brand1);
  assert.equal(copy.copy_status, 'automatic'); assert.equal(copy.copy.product.product_id, S.copy1);
  let parent2 = management().generic_parents.find((g) => g.parent_id === P.copy2);
  assert.match(good(setParent(P.copy2, true, parent2.row_version, 'enable-copy2'), 'enable second copy'), /"row_version"\s*:\s*2/);
  copy = rowOf(compare(ADMIN, [P.brand]), P.brand, S.brand1);
  assert.equal(copy.copy_status, 'ambiguous'); assert.equal(copy.copy_candidates.length, 2);
  assert.ok(copy.profit_missing.includes('copy'));
  const concurrentCopy = await concurrent(
    session(ADMIN, `SELECT public.set_cmp_copy('${P.brand}', 'selected', '${S.copy1}', '${P.copy1}', 1, 'copy-race-a');`),
    session(ADMIN, `SELECT public.set_cmp_copy('${P.brand}', 'selected', '${S.copy1}', '${P.copy1}', 1, 'copy-race-b');`));
  expectConcurrentWinnerAndStale(concurrentCopy, 'copy first-save race');
  const copyKey = concurrentCopy[0].code === 0 ? 'copy-race-a' : 'copy-race-b';
  assert.match(setCopy(P.brand, 'selected', S.copy1, P.copy1, 1, copyKey), /"row_version"/);
  assert.match(setCopy(P.brand, 'selected', S.copy2, P.copy2, 1, copyKey), /IDEMPOTENCY_PAYLOAD_MISMATCH/);
  assert.match(runAs(ADMIN, `public.set_cmp_copy('${P.brand}', 'selected', '${S.copy2}', '${P.copy2}', 1, 'select-copy-stale')`), /CMP_STALE/);
  assert.equal(rowOf(compare(ADMIN, [P.brand]), P.brand, S.brand1).copy.product.product_id, S.copy1);
  const copyV = copyRecord(P.brand).row_version;
  assert.match(good(setCopy(P.brand, 'suppressed', null, null, copyV, 'suppress-copy'), 'suppress copy'), /"row_version"/);
  assert.equal(rowOf(compare(ADMIN, [P.brand]), P.brand, S.brand1).copy_status, 'suppressed');
  assert.match(good(setCopy(P.brand, 'automatic', null, null, copyV + 1, 'restore-auto'), 'restore auto'), /"row_version"/);
  assert.equal(rowOf(compare(ADMIN, [P.brand]), P.brand, S.brand1).copy_status, 'ambiguous');
  const clearedCopyHistory = scalar('SELECT count(*) FROM public.cmp_choice_history;');
  assert.match(setCopy(P.brand, 'selected', S.copy2, P.copy2, copyV + 1, 'stale-after-auto'), /CMP_STALE/);
  assert.equal(copyRecord(P.brand).row_version, copyV + 2);
  assert.equal(rowOf(compare(ADMIN, [P.brand]), P.brand, S.brand1).copy_status, 'ambiguous');
  assert.equal(scalar('SELECT count(*) FROM public.cmp_choice_history;'), clearedCopyHistory);
  console.log('[P22] exact copy auto-match, ambiguity list, admin override, suppression, restoration and stale copy revision checked');

  // P10/P23: idempotent retries, cross-control intent binding, stale versions and real concurrent first saves.
  const refRace = await concurrent(
    session(ADMIN, `SELECT public.set_cmp_reference_generic('${A.single}', '${S.singleGeneric}', '${P.singleGeneric}', 1, 'ref-race-a');`),
    session(ADMIN, `SELECT public.set_cmp_reference_generic('${A.single}', '${S.singleGeneric}', '${P.singleGeneric}', 1, 'ref-race-b');`));
  expectConcurrentWinnerAndStale(refRace, 'reference first-save race');
  const successfulRefKey = refRace[0].code === 0 ? 'ref-race-a' : 'ref-race-b';
  const refReplayResult = good(setReference(A.single, S.singleGeneric, P.singleGeneric, 1, successfulRefKey), 'reference lost-reply retry');
  assert.ok(refReplayResult.includes('"row_version": 2'));
  assert.match(setReference(A.single, S.altGly, P.altGly, 1, successfulRefKey), /IDEMPOTENCY_PAYLOAD_MISMATCH/);
  assert.match(setReference(A.single, S.singleGeneric, P.singleGeneric, 1, 'ref-stale'), /CMP_STALE/);
  const genericRace = await concurrent(
    session(ADMIN, `SELECT public.set_cmp_generic_parent('${P.wrong}', true, '{"references": [], "copies": []}'::jsonb, 1, 'generic-race-a');`),
    session(ADMIN, `SELECT public.set_cmp_generic_parent('${P.wrong}', true, '{"references": [], "copies": []}'::jsonb, 1, 'generic-race-b');`));
  expectConcurrentWinnerAndStale(genericRace, 'generic allow-list first-save race');
  const successfulGenericKey = genericRace[0].code === 0 ? 'generic-race-a' : 'generic-race-b';
  const genericAfter = management().generic_parents.find((g) => g.parent_id === P.wrong);
  assert.match(good(setParent(P.wrong, true, 1, successfulGenericKey, genericAfter.impact), 'generic lost-reply retry'), /"row_version": 2/);
  assert.match(setParent(P.wrong, false, 1, 'generic-stale'), /CMP_STALE/);
  assert.match(setCopy(P.brand, 'selected', S.copy1, P.copy1, 1, successfulRefKey), /IDEMPOTENCY_PAYLOAD_MISMATCH/);
  assert.match(setReference(A.single, S.singleGeneric, P.singleGeneric, 1, 'rep-write-denied', REP), /CMP_ACCESS_DENIED/);
  assert.match(setCopy(P.brand, 'selected', S.copy1, P.copy1, 1, 'rep-copy-denied', REP), /CMP_ACCESS_DENIED/);
  assert.match(runAs(REP, `public.set_cmp_generic_parent('${P.wrong}', false, ${j(genericAfter.impact)}, 2, 'rep-parent-denied')`), /CMP_ACCESS_DENIED/);
  assert.equal(scalar(`SELECT count(*) FROM public.cmp_choice_history WHERE event_type = 'cmp_reference_generic'
    AND related_entity_id = '${A.single}';`), '1', 'accepted reference is logged once despite replay');
  console.log('[P10/P23] reference and allow-list first-save races serialize to one success/one stale; retry replays; changed/cross-action keys, stale versions and reps refuse');

  const noCmdActivity = `SELECT count(*) FROM public.activity_feed
    WHERE event_type IN ('cmp_reference_generic','cmp_copy','cmp_generic_parent');`;
  for (const [entity, event, command, before, after] of [
    [A.other, 'cmp_reference_generic', `public.set_cmp_reference_generic('${A.other}', '${S.wrong}', '${P.wrong}', 1, 'same-ref-key')`,
      { product_id: null, parent_id: null }, { product_id: S.wrong, parent_id: P.wrong }],
    [P.singleBrand, 'cmp_copy', `public.set_cmp_copy('${P.singleBrand}', 'selected', '${S.singleGeneric}', '${P.singleGeneric}', 1, 'same-copy-key')`,
      { mode: 'automatic', product_id: null, parent_id: null }, { mode: 'selected', product_id: S.singleGeneric, parent_id: P.singleGeneric }],
    [P.truncated, 'cmp_generic_parent', `public.set_cmp_generic_parent('${P.truncated}', true, '{"references":[],"copies":[]}'::jsonb, 1, 'same-parent-key')`,
      { enabled: false }, { enabled: true }],
  ]) {
    const sql = session(ADMIN, `SELECT ${command};`);
    const sharedActivityBefore = scalar('SELECT count(*) FROM public.activity_feed;');
    expectSameReceipt(await concurrent(sql, sql), event);
    assert.match(attempt(ADMIN, `UPDATE public.profiles SET denied_pages = ARRAY['brand-vs-generic'] WHERE id = '${ADMIN}';
      ${asUser(`r := ${command};`)} v := 'unexpected';`), /CMP_ACCESS_DENIED/, `${event}: revoke before replay`);
    const unchanged = command.replace(/, 1, 'same-([a-z]+)-key'\)$/, ", 2, 'unchanged-$1-key')");
    assert.notEqual(unchanged, command);
    const noOp = JSON.parse(good(runAs(ADMIN, unchanged, { commit: true }), `${event}: unchanged decision`));
    assert.equal(noOp.row_version, 2);
    assert.equal(noOp.no_op, true);
    const events = JSON.parse(scalar(`SELECT coalesce(jsonb_agg(jsonb_build_object(
      'row_version', row_version, 'performed_by', performed_by, 'before', before_values, 'after', after_values,
      'has_timestamp', created_at IS NOT NULL)), '[]')
      FROM public.cmp_choice_history WHERE event_type = '${event}' AND related_entity_id = '${entity}';`));
    assert.deepEqual(events, [{ row_version: 2, performed_by: ADMIN, before, after, has_timestamp: true }], event);
    assert.equal(scalar('SELECT count(*) FROM public.activity_feed;'), sharedActivityBefore, `${event}: shared activity`);
    console.log(`[after] P23 ${event} logs the authorized change once with actor, revision and before/after values; retries, revocation and unchanged saves add no history`);
  }
  assert.equal(scalar(noCmdActivity), '0', 'CMP choices never enter shared activity');

  // P9 invalid saved references and P16 withdrawal preserve identity while invalidating use.
  assert.match(setReference(A.gly, S.wrong, P.wrong, versionOfRef(A.gly), 'wrong-chemical'), /CMP_INVALID/);
  assert.match(setReference(A.gly, S.premix, P.premix, versionOfRef(A.gly), 'premix-reference'), /CMP_INVALID/);
  assert.match(setReference(A.gly, S.copy1Inactive, P.copy1, versionOfRef(A.gly), 'inactive-reference'), /CMP_INVALID/);
  const liveRef = management().references.find((r) => r.acid_ingredient_id === A.gly);
  const impactBeforeWithdraw = management().generic_parents.find((g) => g.parent_id === P.glyRef).impact;
  assert.ok(impactBeforeWithdraw.references.some((r) => r.acid_ingredient_id === A.gly));
  const withdrawal = setParent(P.glyRef, false, 2, 'withdraw-glyphosate-ref', impactBeforeWithdraw);
  assert.match(good(withdrawal, 'withdraw generic parent'), /"row_version":\s*3/);
  const withdrawnHistory = scalar('SELECT count(*) FROM public.cmp_choice_history;');
  assert.match(setParent(P.glyRef, true, 2, 'stale-after-withdrawal', impactBeforeWithdraw), /CMP_STALE/);
  assert.equal(scalar('SELECT count(*) FROM public.cmp_choice_history;'), withdrawnHistory);
  const withdrawn = rowOf(compare(ADMIN, [P.brand]), P.brand, S.brand1);
  assert.equal(withdrawn.components.find((c) => c.acid_ingredient_id === A.gly).product.product_id, liveRef.product.product_id);
  assert.ok(withdrawn.components.find((c) => c.acid_ingredient_id === A.gly).problem);
  assert.match(good(setParent(P.glyRef, true, 3, 'restore-glyphosate-ref', management().generic_parents.find((g) => g.parent_id === P.glyRef).impact), 'restore generic'), /"row_version":\s*4/);
  console.log('[P9/P14/P16] invalid references refuse; withdrawal preserves selected identity and reports its invalid status without substitution');

  // P11/P18: tier changes affect selling prices only; the latest approved default is server-derived.
  const tier1 = rowOf(compare(ADMIN, [P.singleBrand], 1), P.singleBrand, S.singleBrand);
  const tier2 = rowOf(compare(ADMIN, [P.singleBrand], 2), P.singleBrand, S.singleBrand);
  ratioIs(tier1.brand.cost_per_acre, 400n); ratioIs(tier2.brand.cost_per_acre, 400n);
  const changedRate = attempt(ADMIN, `UPDATE public.product_rates SET status='draft', approved_by=NULL,
      approved_at=NULL, row_version=row_version+1 WHERE parent_id='${P.brand}' AND is_quoting_default;
    UPDATE public.product_rates SET low=32, recommended=32, status='approved', approved_by='${ADMIN}', approved_at=now(),
      row_version=row_version+1 WHERE parent_id='${P.brand}' AND is_quoting_default;
    ${asUser(`r := public.get_brand_vs_generic(ARRAY['${P.brand}']::uuid[], NULL, 1, '[]'::jsonb, '[]'::jsonb);`)} v := r::text;`);
  const rateRow = rowOf(JSON.parse(good(changedRate, 'approved rate reread')), P.brand, S.brand1);
  assert.equal(rateRow.approved_rate.value, '32');
  const rateWhatIf = rowOf(compare(ADMIN, [P.brand], 1, [], [{ parent_id: P.brand, unit: 'fl_oz', rate: '48' }]), P.brand, S.brand1);
  assert.equal(rateWhatIf.approved_rate.value, '64'); assert.equal(rateWhatIf.rate.value, '48'); assert.equal(rateWhatIf.rate.what_if, true);
  console.log('[P11/P18] tier price changes leave cost fixed; server uses the current approved rate and keeps rate what-if distinct');

  // Scope/selection response checks that have an SQL contract rather than a rendering contract.
  const category = compare(ADMIN, null, 1, [], [], 'Herbicide');
  assert.equal(category.unknown_category, null);
  assert.ok(category.rows.some((r) => r.parent_id === P.empty && r.problems.some((x) => /No chemistry/i.test(x))));
  assert.ok(category.rows.filter((r) => r.parent_id === P.brand).length >= 4);
  const unknown = compare(ADMIN, [UUID('999')]); assert.deepEqual(unknown.unknown_parent_ids, [UUID('999')]);
  const duplicate = compare(ADMIN, [P.brand, P.brand]); assert.deepEqual(duplicate.duplicate_parent_ids, [P.brand]);
  const unknownCategory = compare(ADMIN, null, 1, [], [], 'CMP2 no such category'); assert.equal(unknownCategory.unknown_category, 'CMP2 no such category');
  assert.match(runAs(ADMIN, `public.get_brand_vs_generic(ARRAY[${q(P.brand)}]::uuid[], 'Herbicide', 1, '[]'::jsonb, '[]'::jsonb)`), /CMP_CHOOSE_PARENTS_OR_CATEGORY/);
  console.log('[P13] category returns the whole set (including empty-chemistry row); unknown IDs/category and duplicate IDs are reported, never defaulted');

  // Repeatable micro-cases in transactions that roll back all invented changes.
  const salt = rowOf(compare(ADMIN, [P.saltBrand]), P.saltBrand, S.saltBrand);
  assert.ok(salt.warnings.some(w => w.includes('Form differs') && w.includes('Glyphosate Salt')));
  ratioIs(componentOf(salt, A.gly).quantity, 836n, 25n);
  const failedChecks = [];
  const checks = (name, sql) => {
    const result = attempt(ADMIN, `BEGIN ${sql} EXCEPTION WHEN assert_failure THEN
      RAISE EXCEPTION '%', SQLERRM;
    END; v := 'pass';`);
    if (result === 'ok|pass') console.log(`[after] ${name}`);
    else {
      failedChecks.push(name);
      console.error(`[failed] ${name} | ${result}`);
    }
  };
  checks('P5 a cleared reference names the chemical and leaves the independent copy available', `
    ${asUser(`r := public.set_cmp_reference_generic('${A.meso}', NULL, NULL, 2, 'missing-meso');`)}
    SELECT row_version INTO n FROM public.cmp_copy_overrides WHERE brand_parent_id = '${P.brand}';
    ${asUser(`PERFORM public.set_cmp_copy('${P.brand}', 'selected', '${S.copy1}', '${P.copy1}', n::int, 'keep-copy-with-missing-ref');`)}
    ${compareSize(P.brand, S.brand1)}
    SELECT value INTO r2 FROM jsonb_array_elements(r->'components') WHERE value->>'acid_ingredient_id' = '${A.meso}';
    ASSERT r2->>'acid_name' = 'CMP2 Proof Mesotrione' AND r2->>'problem' IS NOT NULL, r2::text;
    ASSERT r#>'{build,price_per_acre}' = 'null' AND r#>>'{build,price_reason}' LIKE '%CMP2 Proof Mesotrione%', r::text;
    ASSERT r#>>'{copy,product,product_id}' = '${S.copy1}' AND r#>'{copy,price_per_acre}' <> 'null', r::text;
  `);
  checks('P16 withdrawing the only automatic copy hides a one-active brand until reinstated', `
    ${asUser(`PERFORM public.set_cmp_copy('${P.singleBrand}', 'automatic', NULL, NULL, 2, 'reset-single-auto');`)}
    ${compareSize(P.singleBrand, S.singleBrand)}
    ASSERT r->>'copy_status' = 'automatic' AND r#>>'{copy,product,product_id}' = '${S.singleGeneric}' AND r->'build' = 'null', r::text;
    ${asUser(`r3 := public.list_cmp_reference_generics();
      SELECT value INTO r2 FROM jsonb_array_elements(r3->'generic_parents') WHERE value->>'parent_id' = '${P.singleGeneric}';
      PERFORM public.set_cmp_generic_parent('${P.singleGeneric}', false, r2->'impact', (r2->>'row_version')::int, 'withdraw-only-copy');`)}
    ${compareSize(P.singleBrand, S.singleBrand)}
    ASSERT r IS NULL, r::text;
    ${asUser(`r3 := public.list_cmp_options();`)}
    ASSERT NOT EXISTS (SELECT FROM jsonb_array_elements(r3->'brands') WHERE value->>'parent_id' = '${P.singleBrand}');
    ${asUser(`r3 := public.list_cmp_reference_generics();
      SELECT value INTO r2 FROM jsonb_array_elements(r3->'generic_parents') WHERE value->>'parent_id' = '${P.singleGeneric}';
      PERFORM public.set_cmp_generic_parent('${P.singleGeneric}', true, r2->'impact', (r2->>'row_version')::int, 'reinstate-only-copy');`)}
    ${compareSize(P.singleBrand, S.singleBrand)}
    ASSERT r->>'copy_status' = 'automatic' AND r#>>'{copy,product,product_id}' = '${S.singleGeneric}' AND r->'build' = 'null', r::text;
  `);
  checks('P16 inactive generic families remain identifiable for withdrawal but cannot be confirmed', `
    SET LOCAL session_replication_role = replica;
    UPDATE public.product_parents SET is_active = false WHERE id = '${P.singleGeneric}';
    SET LOCAL session_replication_role = origin;
    ${asUser(`r3 := public.list_cmp_reference_generics();
      SELECT value INTO STRICT r2 FROM jsonb_array_elements(r3->'generic_parents') WHERE value->>'parent_id' = '${P.singleGeneric}';
      ASSERT r2->'is_active' = 'false' AND r2->'enabled' = 'true';
      PERFORM public.set_cmp_generic_parent('${P.singleGeneric}', false, r2->'impact', (r2->>'row_version')::int, 'withdraw-inactive');
      r3 := public.list_cmp_reference_generics();
      SELECT value INTO STRICT r2 FROM jsonb_array_elements(r3->'generic_parents') WHERE value->>'parent_id' = '${P.singleGeneric}';
      ASSERT r2->'is_active' = 'false' AND r2->'enabled' = 'false';`)}
    ${refuse(`PERFORM public.set_cmp_generic_parent('${P.singleGeneric}', true, r2->'impact', (r2->>'row_version')::int, 'restore-inactive');`)}
    ASSERT t LIKE 'CMP_INVALID: Choose an active parent%', t;
  `);
  const restoredImpact = management().generic_parents.find(g => g.parent_id === P.glyRef).impact;
  checks('P23 changed pick invalidates a withdrawal preview, and a clear preserves its new revision', `
    ${asUser(`r := public.set_cmp_reference_generic('${A.gly}', NULL, NULL, 2, 'cmp2-clear-ref');`)}
    ASSERT r->>'row_version' = '3';
    ${refuse(`PERFORM public.set_cmp_reference_generic('${A.gly}', '${S.glyRef}', '${P.glyRef}', 2, 'cmp2-stale-after-clear');`)}
    ASSERT t LIKE 'CMP_STALE%', t;
    ${refuse(`PERFORM public.set_cmp_generic_parent('${P.glyRef}', false, ${j(restoredImpact)}, 4, 'cmp2-stale-impact');`)}
    ASSERT t LIKE 'CMP_%' AND t ILIKE '%impact%', t;
    ASSERT (SELECT enabled AND row_version = 4 FROM public.cmp_generic_parents WHERE parent_id = '${P.glyRef}');
    ASSERT (SELECT product_id IS NULL AND row_version = 3 FROM public.cmp_reference_generics WHERE acid_ingredient_id = '${A.gly}');
  `);
  checks('P12 same-name forms with distinct CAS numbers warn for the build and direct copy', `
    SET LOCAL session_replication_role = replica;
    INSERT INTO public.active_ingredients
      (id, name, cas, canonical_ingredient_id, canonical_fraction, fraction_basis, is_parent_form, created_by, updated_by)
    VALUES ('${UUID('81')}', 'CMP2 Invented form', '9999999-01-9', '${A.gly}', 0.8, 'acid_equivalent', false, '${ADMIN}', '${ADMIN}'),
           ('${UUID('82')}', 'CMP2 Invented form', '9999999-02-0', '${A.gly}', 0.8, 'acid_equivalent', false, '${ADMIN}', '${ADMIN}'),
           ('${UUID('83')}', 'CMP2 Invented form', '9999999-03-1', '${A.gly}', 0.8, 'acid_equivalent', false, '${ADMIN}', '${ADMIN}');
    UPDATE public.product_parent_ingredients SET ingredient_id =
      CASE WHEN parent_id = '${P.brand}' THEN '${UUID('81')}'::uuid
           WHEN parent_id = '${P.copy1}' THEN '${UUID('82')}'::uuid ELSE '${UUID('83')}'::uuid END
      WHERE parent_id IN ('${P.brand}', '${P.copy1}', '${P.glyRef}') AND ingredient_id = '${A.gly}';
    UPDATE public.epa_chemistry_proposals SET epa_input = jsonb_set(epa_input, '{ingredients,0}',
      epa_input#>'{ingredients,0}' || jsonb_build_object('name', 'CMP2 Invented form', 'cas',
        CASE WHEN parent_id = '${P.brand}' THEN '9999999-01-9' WHEN parent_id = '${P.copy1}' THEN '9999999-02-0' ELSE '9999999-03-1' END))
      WHERE parent_id IN ('${P.brand}', '${P.copy1}', '${P.glyRef}');
    SET LOCAL session_replication_role = origin;
    SELECT row_version INTO STRICT n FROM public.cmp_copy_overrides WHERE brand_parent_id = '${P.brand}';
    ${asUser(`PERFORM public.set_cmp_copy('${P.brand}', 'selected', '${S.copy1}', '${P.copy1}', n::int, 'cmp2-same-name-copy');`)}
    ${compareSize(P.brand, S.brand1)}
    ASSERT r#>>'{build,price_per_acre,numerator}' IS NOT NULL AND r#>>'{copy,price_per_acre,numerator}' IS NOT NULL, r::text;
    ASSERT r#>>'{copy,product,product_id}' = '${S.copy1}', r::text;
    ASSERT EXISTS (SELECT FROM jsonb_array_elements_text(r->'warnings') w
      WHERE w LIKE 'Form differs:%CAS 9999999-01-9%CAS 9999999-03-1%'), r->>'warnings';
    ASSERT EXISTS (SELECT FROM jsonb_array_elements_text(r->'warnings') w
      WHERE w LIKE 'Ingredient form differs in copy:%CAS 9999999-01-9%CAS 9999999-02-0%'), r->>'warnings';
  `);
  checks('P12/P17 acid and form groups, P19 package normalization, P22 precision', `
    ASSERT NOT public._cmp_match('[{"acid_id":"${A.single}","strength":4,"strength_basis":"active_ingredient"}]',
                                 '[{"acid_id":"${A.single}","strength":4,"strength_basis":"acid_equivalent"}]');
    ASSERT public._cmp_same_strength(2.1,0.1,2.14,0.01);
    ASSERT public._cmp_same_strength(2.14,0.01,2.1,0.1);
    ASSERT NOT public._cmp_same_strength(2.10,0.01,2.14,0.01);
    ASSERT NOT public._cmp_same_strength(2.1,0.1,2.15,0.01);
    ASSERT public._cmp_same_strength(2.1,0.1,2.05,0.01);
    ASSERT NOT public._cmp_same_strength(2.1,NULL,2.14,0.01);
    ASSERT public._cmp_same_strength(2.1,NULL,2.10,NULL);
    ASSERT public._cmp_sum(public._cmp_sum(ARRAY[1,3],ARRAY[1,3]),ARRAY[1,3])=ARRAY[1,1]::numeric[];
    ASSERT public._cmp_sum(ARRAY[1,2],ARRAY[1,1],-1)=ARRAY[-1,2]::numeric[];
    ASSERT public._cmp_sold_factor('${S.brandBulk}', 'liquid', 'Gal')=1;
    ASSERT public._cmp_sold_factor('${S.brandBulk}', 'liquid', 'lb') IS NULL;
    ASSERT public._cmp_sold_factor('${S.dryBrand}', 'dry', 'ea') IS NULL;
    INSERT INTO public.product_size_net_weight_values(product_id,net_lb,entered_value,source,basis,review_state,reviewed_by,reviewed_at)
      VALUES ('${S.dryBrand}',25,25,'label','{}','approved','${ADMIN}',now());
    ASSERT public._cmp_sold_factor('${S.dryBrand}', 'dry', 'ea')=25;
    INSERT INTO public.active_ingredient_modes_of_action(ingredient_id,scheme,group_code,source_note,created_by,updated_by)
      VALUES ('${A.gly}','HRAC','09','Invented local test','${ADMIN}','${ADMIN}'),
             ('${A.gly}','HRAC','02','Invented local test','${ADMIN}','${ADMIN}');
    ASSERT public._cmp_groups('${P.saltBrand}') = ARRAY['HRAC:2','HRAC:9'];
  `);
  checks('P12/P17 real comparison returns acid and form groups with the safener difference', `
    UPDATE public.product_parents SET safener = 'Invented safener' WHERE id = '${P.saltBrand}';
    UPDATE public.product_parents SET safener = 'None' WHERE id = '${P.glyRef}';
    INSERT INTO public.active_ingredient_modes_of_action(ingredient_id,scheme,group_code,source_note,created_by,updated_by)
      VALUES ('${A.gly}','HRAC','9','Invented local test','${ADMIN}','${ADMIN}');
    ${compareSize(P.saltBrand, S.saltBrand)}
    ASSERT r->'groups' @> '["HRAC:2","HRAC:9"]', r->>'groups';
    ASSERT r->>'warnings' LIKE '%Safener differs%Invented safener%None%', r->>'warnings';
  `);
  checks('P18 comparison uses the approved default after rate cutover and discards a stale what-if unit', `
    ${compareSize(P.brand, S.brand1)}
    ASSERT r#>>'{approved_rate,unit}' = 'fl_oz' AND r#>>'{approved_rate,value}' = '64';
    SET LOCAL session_replication_role = replica;
    INSERT INTO public.product_parent_events (parent_id, event_type, changed_by, reason)
      VALUES ('${P.brand}', 'rates_promoted', '${ADMIN}', 'Invented cutover fixture') RETURNING id INTO n;
    UPDATE public.product_parents SET rate_source = 'approved', rate_source_event_id = n WHERE id = '${P.brand}';
    SET LOCAL session_replication_role = origin;
    ${compareSize(P.brand, S.brand1, 'r2')}
    ASSERT r2 = r;
    SET LOCAL session_replication_role = replica;
    UPDATE public.product_rates SET low = 2, recommended = 2, high = 2, unit = 'qt'
      WHERE parent_id = '${P.brand}' AND is_quoting_default AND status = 'approved';
    SET LOCAL session_replication_role = origin;
    ${compareSize(P.brand, S.brand1, 'r2')}
    ASSERT r2#>>'{approved_rate,unit}' = 'qt' AND r2#>>'{approved_rate,value}' = '2';
    ${asUser(`SELECT value INTO r3 FROM jsonb_array_elements(public.get_brand_vs_generic(ARRAY['${P.brand}']::uuid[], NULL, 1, '[]',
      ${j([{ parent_id: P.brand, unit: 'fl_oz', rate: '99' }])})->'rows') WHERE value->>'product_id' = '${S.brand1}';`)}
    ASSERT r3 = r2 AND r3#>'{rate,what_if}' = 'false', r3->>'rate';
  `);
  checks('P14 deactivated reference retains its identity without substitution', `
    ${asUser(`r := public.preview_product_active_change(ARRAY['${S.glyRef}']::uuid[], false);
      PERFORM public.set_product_active(ARRAY['${S.glyRef}']::uuid[],false,r->>'review_token','cmp2-deactivate');`)}
    ${asUser(`r := public.get_brand_vs_generic(ARRAY['${P.brand}']::uuid[],NULL,1);`)}
    ASSERT r#>>'{rows,0,components,0,product,product_id}'='${S.glyRef}';
    ASSERT r#>>'{rows,0,components,0,problem}' IS NOT NULL;
    ASSERT r#>>'{rows,0,build,price_per_acre}' IS NULL;
  `);
  checks('P22 two qualified sizes on the same copy parent include the unpriced size and keep it selected', `
    ${asUser(`r := public.preview_product_active_change(ARRAY['${S.copy1Inactive}']::uuid[], true);
      PERFORM public.set_product_active(ARRAY['${S.copy1Inactive}']::uuid[], true, r->>'review_token', 'cmp2-activate-copy');`)}
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'ambiguous' AND r->'copy' = 'null';
    ASSERT (SELECT array_agg(value->>'product_id' ORDER BY value->>'product_id')
      FROM jsonb_array_elements(r->'copy_candidates') WHERE value->>'parent_id' = '${P.copy1}') = ARRAY['${S.copy1}','${S.copy1Inactive}'];
    SELECT row_version INTO n FROM public.cmp_copy_overrides WHERE brand_parent_id = '${P.brand}';
    ${asUser(`PERFORM public.set_cmp_copy('${P.brand}', 'selected', '${S.copy1Inactive}', '${P.copy1}', n::int, 'cmp2-select-unpriced');`)}
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'selected';
    ASSERT r#>>'{copy,product,product_id}' = '${S.copy1Inactive}' AND r#>>'{copy,price_reason}' = 'Missing';
    ASSERT r#>'{copy,price_per_acre}' = 'null' AND r#>'{copy,cost_per_acre}' <> 'null';
    FOR n IN 1..2 LOOP
      ASSERT (SELECT enabled = (n = 1) AND row_version = n + 1 FROM public.cmp_generic_parents WHERE parent_id = '${P.copy1}');
      ${compareSize(P.brand, S.brand1)}
      ASSERT r->>'copy_status' = CASE WHEN n = 1 THEN 'selected' ELSE 'invalid' END
        AND r#>>'{copy,product,product_id}' = '${S.copy1Inactive}', r::text;
      ${asUser(`r := public.get_brand_vs_generic(ARRAY['${P.copy1}']::uuid[], NULL, 1);`)}
      ASSERT (SELECT array_agg(b->>'product_id' ORDER BY b->>'product_id') FROM jsonb_array_elements(r->'rows') b)
        = ARRAY['${S.copy1}', '${S.copy1Inactive}'], r::text;
      ASSERT NOT EXISTS (SELECT FROM jsonb_array_elements(r->'rows') b
        WHERE b->>'copy_status' IS DISTINCT FROM 'automatic'
          OR b#>>'{copy,product,product_id}' IS DISTINCT FROM '${S.copy2}'
          OR jsonb_array_length(b->'copy_candidates') IS DISTINCT FROM 1
          OR b#>>'{copy_candidates,0,product_id}' IS DISTINCT FROM '${S.copy2}'), r::text;
      FOREACH u IN ARRAY ARRAY['${S.copy1}','${S.copy1Inactive}']::uuid[] LOOP
        ${refuse(`PERFORM public.set_cmp_copy('${P.copy1}', 'selected', u, '${P.copy1}', 1, 'cmp2-self-' || n || u);`)}
        ASSERT t LIKE 'CMP_INVALID: Same parent cannot be its own copy%', t;
      END LOOP;
      IF n = 1 THEN
        ${asUser(`r3 := public.list_cmp_reference_generics();
          SELECT value INTO STRICT r2 FROM jsonb_array_elements(r3->'generic_parents') WHERE value->>'parent_id' = '${P.copy1}';
          PERFORM public.set_cmp_generic_parent('${P.copy1}', false, r2->'impact', (r2->>'row_version')::int, 'cmp2-withdraw-two-sizes');`)}
      END IF;
    END LOOP;
  `);
  checks('P15 a newer EPA percentage cannot silently leave an older EPA strength in use', `
    SET LOCAL session_replication_role = replica;
    UPDATE public.product_parent_ingredients SET source = 'epa_lookup', strength_unit = 'pct_ww',
      strength_basis = 'active_ingredient' WHERE parent_id = '${P.brand}' AND ingredient_id = '${A.gly}';
    SET LOCAL session_replication_role = origin;
    ASSERT public._cmp_epa_problem('${P.brand}', '${S.brand1}') IS NULL;
    SET LOCAL session_replication_role = replica;
    UPDATE public.epa_chemistry_proposals SET epa_input = jsonb_set(epa_input, '{ingredients,0,strength}', '4.1')
      WHERE parent_id = '${P.brand}';
    SET LOCAL session_replication_role = origin;
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'problems' LIKE '%EPA strength differs%' AND r->>'copy_status' = 'none'
      AND r#>'{build,price_per_acre}' = 'null', r::text;
  `);
  checks('P15 a pending list held only for a label edit does not invalidate the verified ingredients', `
    INSERT INTO public.epa_registration_seed_run (seeded_by, rup_default, fingerprint)
      VALUES ('${ADMIN}', 'unknown', 'invented-cmp2-proof') ON CONFLICT (id) DO NOTHING;
    ${recordEpa(P.brand, '90000-1001', epaResult('90000-1001', fixtureActives), 'list-before-correction')}
    u := (r2->>'proposal_id')::uuid;
    ${correctStrength(P.brand, A.gly, '90000-1001', '2.090', 'acid_equivalent', 'cmp2-correct-while-pending')}
    ${asUser(`r2 := public.commit_epa_proposal(u, 1, '[]', 'cmp2-check-hold');`)}
    ASSERT r2->>'status' = 'held' AND r2->>'hold_reason' = 'chemistry_changed', r2::text;
    ${compareSize(P.brand, S.brand1)}
    ASSERT r#>'{build,price_per_acre}' <> 'null', r::text;
  `);
  checks('P15 app EPA lookup, record and commit reverify the full current list; conflict and transfer block later economics', `
    INSERT INTO public.epa_registration_seed_run (seeded_by, rup_default, fingerprint)
      VALUES ('${ADMIN}', 'unknown', 'invented-cmp2-proof') ON CONFLICT (id) DO NOTHING;
    SET LOCAL session_replication_role = replica;
    DELETE FROM public.epa_chemistry_proposals WHERE parent_id = '${P.brand}';
    SET LOCAL session_replication_role = origin;
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'none' AND r#>'{build,price_per_acre}' = 'null';
    ${recordEpa(P.brand, '90000-1001', epaResult('90000-1001', fixtureActives), 'verify-list')}
    ASSERT r2->>'outcome' = 'proposal', (SELECT detail FROM public.epa_lookup_failures WHERE id = (r2->>'failure_id')::uuid);
    ${asUser(`r2 := public.commit_epa_proposal((r2->>'proposal_id')::uuid, 1, '[]', 'cmp2-verify-list');`)}
    ASSERT r2->>'status' = 'committed', r2::text;
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'ambiguous' AND r#>'{build,price_per_acre}' <> 'null', r::text;
    ${recordEpa(P.brand, '90000-1001', { error: 'Invented upstream failure' }, 'failed-list')}
    ASSERT r2->>'reason' = 'upstream_error', r2::text;
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'ambiguous' AND r#>'{build,price_per_acre}' <> 'null';
    ${recordEpa(P.brand, '90000-1001', epaResult('90000-1001', fixtureActives.slice(0, 2)), 'conflicting-list')}
    ASSERT r2->>'outcome' = 'proposal', r2::text;
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'none' AND r#>'{build,price_per_acre}' = 'null'
      AND r->>'problems' LIKE '%newer EPA evidence unresolved%', r::text;
    ${asUser(`r2 := public.reject_epa_proposal((r2->>'proposal_id')::uuid, 1, 'Investigating mismatch', 'cmp2-reject-conflict');`)}
    ASSERT r2->>'status' = 'rejected', r2::text;
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'none' AND r#>'{build,price_per_acre}' = 'null'
      AND r->>'problems' LIKE '%newer EPA evidence unresolved%', 'rejected conflict restored comparison';
    ${recordEpa(P.brand, '90000-1001', epaResult('90000-1001', fixtureActives), 'recheck-conflict')}
    ${asUser(`r2 := public.commit_epa_proposal((r2->>'proposal_id')::uuid, 1, '[]', 'cmp2-resolve-conflict');`)}
    ASSERT r2->>'status' = 'committed', r2::text;
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'ambiguous' AND r#>'{build,price_per_acre}' <> 'null', r::text;
    ${recordEpa(P.brand, '90000-1001', epaResult('90000-1001', fixtureActives.slice(0, 2)), 'second-conflict')}
    u := (r2->>'proposal_id')::uuid;
    ${recordEpa(P.brand, '90000-1001', epaResult('90000-1001', fixtureActives), 'replace-conflict')}
    ASSERT (SELECT status = 'superseded' FROM public.epa_chemistry_proposals WHERE id = u);
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'none' AND r#>'{build,price_per_acre}' = 'null', 'supersession restored comparison';
    ${asUser(`r2 := public.commit_epa_proposal((r2->>'proposal_id')::uuid, 1, '[]', 'cmp2-confirm-replacement');`)}
    ASSERT r2->>'status' = 'committed', r2::text;
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'ambiguous' AND r#>'{build,price_per_acre}' <> 'null', r::text;
    ${recordEpa(P.brand, '90000-1001', epaResult('90000-1001', [], { found: false, transferredTo: '90000-1002' }), 'transfer')}
    ASSERT r2->>'reason' = 'transferred', r2::text;
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'problems' LIKE '%registration transferred after verification%' AND r#>'{build,price_per_acre}' = 'null', r::text;
  `);
  checks('P15 an admin changes and clears an ungrouped EPA number without altering a sibling check', `
    SET LOCAL session_replication_role = replica;
    DELETE FROM public.product_parent_members WHERE product_id = '${S.brand1}';
    SET LOCAL session_replication_role = origin;
    ${asUser(`UPDATE public.products SET epa_registration = '90000-1002' WHERE id = '${S.brand1}';
      ASSERT FOUND AND (SELECT epa_registration = '90000-1002' FROM public.products WHERE id = '${S.brand1}');
      UPDATE public.products SET epa_registration = NULL WHERE id = '${S.brand1}';
      ASSERT FOUND AND (SELECT epa_registration IS NULL FROM public.products WHERE id = '${S.brand1}');`)}
    ASSERT public._cmp_epa_problem('${P.brand}', '${S.brand2}') IS NULL;
  `);
  checks('P15 a size conflicting with its parent registration cannot borrow evidence from its sibling', `
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET epa_registration = '90000-1002' WHERE id = '${S.brand2}';
    SET LOCAL session_replication_role = origin;
    ${compareSize(P.brand, S.brand1)}
    ${compareSize(P.brand, S.brand2, 'r2')}
    ASSERT r#>'{build,price_per_acre}' <> 'null';
    ASSERT r2#>'{build,price_per_acre}' = 'null' AND r2->>'problems' LIKE '%conflicts with parent%', r2::text;
  `);
  checks('P15 newer package verification does not clear an older open parent conflict or hide the missing identity', `
    WITH links AS (
      INSERT INTO public.epa_lookups (parent_id, epa_registration, link_kind, link_id, registration_version, chemistry_version,
        status, requested_by, requested_at, recorded_at)
      SELECT '${P.brand}', '90000-1001', kind, link_id, 1, 1, 'recorded', '${ADMIN}',
        clock_timestamp() + lag_time, clock_timestamp() + lag_time
      FROM (VALUES ('parent', '${P.brand}'::uuid, interval '1 second'), ('size', '${S.brand1}'::uuid, interval '2 seconds')) v(kind, link_id, lag_time)
      RETURNING *
    )
    INSERT INTO public.epa_chemistry_proposals (lookup_id, parent_id, epa_registration, link_kind, link_id, registration_version,
      chemistry_version, status, epa_input, items, epa_summary, decided_by, decided_at, created_by)
    SELECT l.id, l.parent_id, l.epa_registration, l.link_kind, l.link_id, 1, 1,
      CASE l.link_kind WHEN 'parent' THEN 'proposed' ELSE 'committed' END,
      CASE l.link_kind WHEN 'parent' THEN jsonb_set(seed.epa_input, '{ingredients}', seed.epa_input->'ingredients'
        || jsonb_build_object('name', 'Invented missing ingredient', 'key', 'name:Invented missing ingredient')) ELSE seed.epa_input END,
      '[]', '{}', CASE WHEN l.link_kind = 'size' THEN l.requested_by END,
      CASE WHEN l.link_kind = 'size' THEN l.recorded_at END, l.requested_by
    FROM links l CROSS JOIN public.epa_chemistry_proposals seed
    WHERE seed.parent_id = '${P.brand}' AND seed.status = 'committed';
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'none' AND r#>'{build,price_per_acre}' = 'null', r::text;
    ASSERT r->>'problems' LIKE '%EPA evidence unresolved%Invented missing ingredient%', r->>'problems';
    SET LOCAL session_replication_role = replica;
    DELETE FROM public.epa_chemistry_proposals WHERE parent_id = '${P.brand}' AND status = 'committed';
    SET LOCAL session_replication_role = origin;
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'problems' LIKE '%EPA evidence unresolved%Invented missing ingredient%', r->>'problems';
  `);
  checks('P15 an ambiguous EPA name cannot qualify the size', `
    SET LOCAL session_replication_role = replica;
    INSERT INTO public.active_ingredients (id, name, cas, created_by, updated_by)
      VALUES ('${UUID('8')}', 'CMP2 Proof Glyphosate', '50-00-0', '${ADMIN}', '${ADMIN}');
    SET LOCAL session_replication_role = origin;
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'none' AND r->>'problems' LIKE '%ambiguous CMP2 Proof Glyphosate%', r::text;
  `);
  checks('P15 two EPA entries resolving to one active row cannot qualify the size', `
    SET LOCAL session_replication_role = replica;
    UPDATE public.epa_chemistry_proposals
       SET epa_input = jsonb_set(epa_input, '{ingredients,1}', epa_input#>'{ingredients,0}')
     WHERE parent_id = '${P.brand}' AND status = 'committed';
    SET LOCAL session_replication_role = origin;
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'none' AND r->>'problems' LIKE '%inconsistent identities%', r::text;
  `);
  checks('P22/P23 a moved copy retains both families and an inactive brand can return to automatic', `
    SET LOCAL session_replication_role = replica;
    UPDATE public.product_parent_members SET parent_id = '${P.copy2}' WHERE product_id = '${S.singleGeneric}';
    UPDATE public.product_parents SET is_active = false WHERE id = '${P.singleBrand}';
    SET LOCAL session_replication_role = origin;
    ${asUser(`r := public.list_cmp_reference_generics();`)}
    SELECT value INTO STRICT r2 FROM jsonb_array_elements(r->'copies') WHERE value->>'brand_parent_id' = '${P.singleBrand}';
    ASSERT r2->'is_active' = 'false' AND r2->>'problem' IS NOT NULL AND r2->>'picked_parent_id' = '${P.singleGeneric}'
      AND r2->>'current_parent_id' = '${P.copy2}', r2::text;
    SELECT dep INTO STRICT r3 FROM jsonb_array_elements(r->'generic_parents') g
      CROSS JOIN LATERAL jsonb_array_elements(g#>'{impact,copies}') dep
      WHERE g->>'parent_id' = '${P.singleGeneric}' AND dep->>'product_id' = '${S.singleGeneric}';
    ASSERT r3->>'picked_parent_id' = '${P.singleGeneric}' AND r3->>'current_parent_id' = '${P.copy2}', r3::text;
    ${asUser(`PERFORM public.set_cmp_copy('${P.singleBrand}', 'automatic', NULL, NULL, (r2->>'row_version')::int, 'inactive-auto');`)}
    ASSERT (SELECT mode = 'automatic' AND product_id IS NULL FROM public.cmp_copy_overrides WHERE brand_parent_id = '${P.singleBrand}');
  `);
  checks('P15/P23 moving a reference preserves its original parent and requires new evidence after reattachment', `
    SET LOCAL session_replication_role = replica;
    UPDATE public.product_parents SET generic_epa_registration = '90000-1004' WHERE id = '${P.altGly}';
    INSERT INTO public.products (id, product_name, sku, category, container_size, unit_size, current_cost, tier1_price,
      is_active, epa_registration, product_form, inventory_unit, container_unit, container_type)
      VALUES ('${UUID('332')}', 'CMP2 proof stay-behind size', 'CMP2-G-GLY-STAY', 'Herbicide', 1, 'Gal', 9, 10,
        true, '90000-1004', 'liquid', 'Gal', 'Gal', 'Jug');
    INSERT INTO public.product_parent_members (product_id, parent_id, size_role, added_by)
      VALUES ('${UUID('332')}', '${P.glyRef}', 'package', '${ADMIN}');
    SET LOCAL session_replication_role = origin;
    ${asUser(`r := public.preview_move_product_size('${S.glyRef}', '${P.altGly}');`)}
    ASSERT r->>'refusal' IS NULL, r::text;
    ${asUser(`r2 := public.move_product_size('${S.glyRef}', '${P.altGly}', (r->>'from_parent_version')::bigint,
      (r->>'to_parent_version')::bigint, r->>'size_fingerprint', 'Invented move', 'Invented label', r->'prices', 'cmp2-move-ref');`)}
    ${refuse(`PERFORM public.set_cmp_reference_generic('${A.gly}', '${S.glyRef}', '${P.glyRef}', 2, 'cmp2-pick-moved');`)}
    ASSERT t LIKE 'CMP_INVALID: Size moved%', t;
    ${compareSize(P.brand, S.brand1)}
    SELECT value INTO r3 FROM jsonb_array_elements(r->'components') WHERE value->>'acid_ingredient_id' = '${A.gly}';
    ASSERT r3#>>'{product,parent_id}' = '${P.glyRef}' AND r3#>>'{product,product_id}' = '${S.glyRef}'
      AND r3->>'problem' = 'Saved size moved to another parent', r3::text;
    ${asUser(`r := public.list_cmp_reference_generics();`)}
    SELECT value INTO STRICT r3 FROM jsonb_array_elements(r->'references') WHERE value->>'acid_ingredient_id' = '${A.gly}';
    ASSERT r3#>>'{product,parent_id}' = '${P.glyRef}'
      AND r3->>'current_parent_id' = '${P.altGly}' AND r3->>'problem' IS NOT NULL, r3::text;
    SELECT dep INTO STRICT r3 FROM jsonb_array_elements(r->'generic_parents') g
      CROSS JOIN LATERAL jsonb_array_elements(g#>'{impact,references}') dep
      WHERE g->>'parent_id' = '${P.glyRef}' AND dep->>'product_id' = '${S.glyRef}';
    ASSERT r3->>'picked_parent_id' = '${P.glyRef}' AND r3->>'current_parent_id' = '${P.altGly}', r3::text;
    ${asUser(`r := public.preview_move_product_size('${S.glyRef}', '${P.glyRef}');`)}
    ASSERT r->>'refusal' IS NULL, r::text;
    ${asUser(`r2 := public.move_product_size('${S.glyRef}', '${P.glyRef}', (r->>'from_parent_version')::bigint,
      (r->>'to_parent_version')::bigint, r->>'size_fingerprint', 'Invented return', 'Invented label', r->'prices', 'cmp2-return-ref');`)}
    ${compareSize(P.brand, S.brand1)}
    SELECT value INTO r3 FROM jsonb_array_elements(r->'components') WHERE value->>'acid_ingredient_id' = '${A.gly}';
    ASSERT r3#>>'{product,parent_id}' = '${P.glyRef}' AND r3->>'problem' LIKE '%verification%', r3::text;
  `);
  checks('P22 verified unequal strength matches on both sides after density normalization; boundary and stale or absent precision refuse', `
    INSERT INTO public.product_parent_density_values
      (parent_id, lb_per_gal, entered_value, entered_unit, source, basis, review_state, reviewed_by, reviewed_at)
    VALUES ('${P.copy1}', 10, 10, 'lb_per_gal', 'label', '{}', 'approved', '${ADMIN}', now());
    ${correctStrength(P.brand, A.gly, '90000-1001', '2.1', 'acid_equivalent', 'coarse-brand')}
    ${correctStrength(P.copy1, A.gly, '90000-1002', '21.49', 'acid_equivalent', 'inside-copy', 'pct_ww')}
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'automatic' AND r#>>'{copy,product,product_id}' = '${S.copy1}', r::text;
    ${correctStrength(P.copy1, A.gly, '90000-1002', '21.50', 'acid_equivalent', 'outside-copy', 'pct_ww')}
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'none', r::text;
    ${correctStrength(P.copy1, A.gly, '90000-1002', '20.50', 'acid_equivalent', 'edge-copy', 'pct_ww')}
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'automatic', r::text;
    ${correctStrength(P.copy1, A.gly, '90000-1002', '20.49', 'acid_equivalent', 'outside-low-copy', 'pct_ww')}
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'none', r::text;
    ${correctStrength(P.copy1, A.gly, '90000-1002', '21.40', 'acid_equivalent', 'inside-again', 'pct_ww')}
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'automatic' AND (SELECT (c->>'target_calculated')::boolean FROM jsonb_array_elements(r->'components') c
      WHERE c->>'acid_ingredient_id' = '${A.gly}') IS FALSE;
    ${correctStrength(P.brand, A.gly, '90000-1001', '2.14', 'acid_equivalent', 'fine-brand')}
    ${correctStrength(P.copy1, A.gly, '90000-1002', '21', 'acid_equivalent', 'coarse-copy', 'pct_ww')}
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'automatic' AND r#>>'{copy,product,product_id}' = '${S.copy1}', r::text;
    ${asUser(`PERFORM ${editCopyRegistration({ rei_hours: 24, rup_status: 'no' }, 'cmp-unrelated')};`)}
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'automatic', r::text;
    SET LOCAL session_replication_role = replica;
    UPDATE public.product_parents SET generic_epa_registration = '90000-1002' WHERE id = '${P.empty}';
    SET LOCAL session_replication_role = origin;
    SELECT registration_version INTO n FROM public.epa_registrations WHERE epa_registration = '90000-1002';
    ${recordEpa(P.empty, '90000-1002', epaResult('90000-1002', fixtureActives, { rupYn: 'No' }), 'other-lookup')}
    ASSERT r2->>'outcome' = 'proposal', r2::text;
    ${asUser(`r2 := public.commit_epa_proposal((r2->>'proposal_id')::uuid, 1, '[]', 'cmp2-other-confirm');`)}
    ASSERT r2->>'status' = 'committed' AND (r2->>'registration_version')::bigint = n + 1, r2::text;
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'automatic', r::text;
    ${Object.entries({ label_url: 'https://example.invalid/revised.pdf', label_accepted_on: '2026-12-14' }).map(([field, value]) => `
      ${asUser(`PERFORM ${editCopyRegistration({ [field]: value }, 'cmp-add-' + field)};`)}
      ${compareSize(P.brand, S.brand1)}
      ASSERT r->>'copy_status' = 'none', r::text;
      ${asUser(`PERFORM ${editCopyRegistration({ [field]: null }, 'cmp-revert-' + field)};`)}
      ${compareSize(P.brand, S.brand1)}
      ASSERT r->>'copy_status' = 'none', 'Reverted ${field} restored automatic copy';
      ${correctStrength(P.copy1, A.gly, '90000-1002', '21', 'acid_equivalent', 'recheck-' + field, 'pct_ww')}
      ${compareSize(P.brand, S.brand1)}
      ASSERT r->>'copy_status' = 'automatic', r::text;
    `).join('\n')}
    UPDATE public.product_parent_ingredients SET label_decimal_places = NULL, label_precision_registration = NULL, label_precision_date = NULL
      WHERE parent_id = '${P.copy1}' AND ingredient_id = '${A.gly}';
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'none', r::text;
  `);
  const repRequest = `public.get_brand_vs_generic(ARRAY['${P.brand}','${P.singleBrand}']::uuid[],NULL,1,
    '${JSON.stringify([{ brand_product_id: S.brand1, acid_ingredient_id: A.gly, product_id: S.altGly }])}'::jsonb)`;
  const asRep = claims(REP).replaceAll('SELECT set_config', 'PERFORM set_config');
  const asAdmin = claims(ADMIN).replaceAll('SELECT set_config', 'PERFORM set_config');
  checks('P15 disputed manual percentages warn both roles without changing the price or saved value', `
    SET LOCAL session_replication_role = replica;
    UPDATE public.product_parent_ingredients SET source = 'supplier'
      WHERE parent_id IN ('${P.dryBrand}', '${P.dryGeneric}');
    SET LOCAL session_replication_role = origin;
    ${compareSize(P.dryBrand, S.dryBrand, 'r2')}
    ASSERT r2->>'warnings' NOT LIKE '%Manual strength differs from EPA%';
    SET LOCAL session_replication_role = replica;
    UPDATE public.epa_chemistry_proposals SET epa_input = jsonb_set(epa_input, '{ingredients,0,strength}', '25')
      WHERE parent_id IN ('${P.dryBrand}', '${P.dryGeneric}');
    SET LOCAL session_replication_role = origin;
    ${compareSize(P.dryBrand, S.dryBrand)}
    ASSERT EXISTS (SELECT FROM jsonb_array_elements_text(r->'warnings') w
      WHERE w LIKE 'Manual strength differs from EPA for brand %Dry brand%50 manual vs 25 EPA%provisional%check the label%')
      AND EXISTS (SELECT FROM jsonb_array_elements_text(r->'warnings') w
      WHERE w LIKE 'Manual strength differs from EPA for generic copy %Dry generic%50 manual vs 25 EPA%provisional%check the label%'),
      'missing manual conflict warning';
    ASSERT r->'copy' = r2->'copy' AND r->'brand' = r2->'brand'
      AND r#>'{copy,price_per_acre}' <> 'null', r::text;
    ASSERT (SELECT bool_and(strength_value = 50) FROM public.product_parent_ingredients
      WHERE parent_id IN ('${P.dryBrand}', '${P.dryGeneric}'));
    ${compareSize(P.brand, S.brand1, 'r3')}
    ASSERT r3->>'warnings' NOT LIKE '%Manual strength differs from EPA%';
    ${asRep}
    ${compareSize(P.dryBrand, S.dryBrand, 'r3')}
    ASSERT r3->'warnings' = r->'warnings' AND r3#>'{copy,price_per_acre}' = r#>'{copy,price_per_acre}'
      AND NOT (r3->'copy' ?| ARRAY['cost_per_acre','profit_per_acre','margin','price_date']);
  `);
  checks('P15 a replacement compares the EPA salt with the current acid, including expired evidence', `
    SET LOCAL session_replication_role = replica;
    UPDATE public.product_parent_ingredients SET source = 'label', strength_value = 29.64, strength_unit = 'pct_ww'
      WHERE parent_id = '${P.glyRef}' AND ingredient_id = '${A.gly}' RETURNING id INTO u;
    INSERT INTO public.product_parent_ingredients(parent_id, ingredient_id, strength_value, strength_unit, strength_basis,
      source, status, replaced_by_row_id, created_by, updated_by)
    VALUES ('${P.glyRef}', '${A.salt}', 40, 'pct_ww', 'active_ingredient', 'epa_lookup', 'retired', u, '${ADMIN}', '${ADMIN}');
    SET LOCAL session_replication_role = origin;
    r := '[{"name":"CMP2 Proof Glyphosate Salt","strength":40}]';
    ASSERT (SELECT problem IS NULL AND cardinality(manual_conflicts) = 0
      FROM public._cmp_epa_identity_check('${P.glyRef}', r)), 'the recorded salt share yields 29.64 percent acid';
    ${correctStrength(P.glyRef, A.gly, '90000-1004', '40', 'acid_equivalent', 'manual-salt-label', 'pct_ww')}
    ASSERT (SELECT public._cmp_precision_current(i) FROM public.product_parent_ingredients i WHERE i.id = u);
    ASSERT (SELECT cardinality(manual_conflicts) = 0 FROM public._cmp_epa_identity_check('${P.glyRef}', r));
    SET LOCAL session_replication_role = replica;
    UPDATE public.product_parent_ingredients SET label_precision_registration_version = NULL WHERE id = u;
    SET LOCAL session_replication_role = origin;
    ASSERT (SELECT problem IS NULL AND manual_conflicts[1] LIKE '%Glyphosate Salt%40 manual vs 29.64 EPA%acid equivalent%'
      FROM public._cmp_epa_identity_check('${P.glyRef}', r)), 'disputed acid equivalent after verification expired';
  `);
  checks('P15 the manual salt amount is reported in the same basis as the EPA amount', `
    SET LOCAL session_replication_role = replica;
    UPDATE public.product_parent_ingredients SET source = 'supplier', strength_unit = 'pct_ww',
      strength_basis = 'active_ingredient', strength_value = 40
      WHERE parent_id = '${P.saltBrand}' AND ingredient_id = '${A.salt}';
    SET LOCAL session_replication_role = origin;
    SELECT jsonb_set(epa_input->'ingredients', '{0,strength}', '25') INTO r
      FROM public.epa_chemistry_proposals WHERE parent_id = '${P.saltBrand}';
    ASSERT r#>>'{0,name}' = 'CMP2 Proof Glyphosate Salt';
    ASSERT (SELECT problem IS NULL AND manual_conflicts[1] LIKE '%29.64 manual vs 18.525 EPA%acid equivalent%'
      FROM public._cmp_epa_identity_check('${P.saltBrand}', r)), 'converted values must share one basis';
  `);
  checks('P15 the swap warning follows only the chosen size, using approved density', `
    INSERT INTO public.product_parent_density_values
      (parent_id, lb_per_gal, entered_value, entered_unit, source, basis, review_state, reviewed_by, reviewed_at)
    VALUES ('${P.altGly}', 10, 10, 'lb_per_gal', 'label', '{}', 'approved', '${ADMIN}', now());
    SET LOCAL session_replication_role = replica;
    UPDATE public.product_parent_ingredients SET source = 'sds' WHERE parent_id = '${P.altGly}';
    UPDATE public.epa_chemistry_proposals SET epa_input = jsonb_set(epa_input, '{ingredients,0,strength}', '40')
      WHERE parent_id = '${P.altGly}';
    SET LOCAL session_replication_role = origin;
    ${compareSize(P.brand, S.brand1, 'r2', 1, swap)}
    ASSERT r2->>'warnings' NOT LIKE '%Manual strength differs from EPA%', 'equivalent units';
    SET LOCAL session_replication_role = replica;
    UPDATE public.epa_chemistry_proposals SET epa_input = jsonb_set(epa_input, '{ingredients,0,strength}', '25')
      WHERE parent_id = '${P.altGly}';
    SET LOCAL session_replication_role = origin;
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'warnings' NOT LIKE '%Manual strength differs from EPA%', 'unselected swap';
    UPDATE public.product_rates SET status = 'draft', approved_by = NULL, approved_at = NULL, row_version = row_version + 1
      WHERE parent_id = '${P.brand}' AND is_quoting_default;
    ${compareSize(P.brand, S.brand1, 'r3', 1, swap)}
    ASSERT r3->>'warnings' LIKE '%Manual strength differs from EPA%build ingredient%Alternate glyphosate%'
      AND r3#>'{build,price_per_acre}' = 'null'
      AND EXISTS (SELECT FROM jsonb_array_elements(r3->'components') c
        WHERE c->>'acid_ingredient_id' = '${A.gly}' AND c->'quantity' = 'null'), 'valid swap without rate';
    UPDATE public.product_rates SET status = 'approved', approved_by = '${ADMIN}', approved_at = now(), row_version = row_version + 1
      WHERE parent_id = '${P.brand}' AND is_quoting_default;
    ${asRep}
    ${compareSize(P.brand, S.brand1, 'r3', 1, swap)}
    ASSERT r3->>'warnings' LIKE '%Manual strength differs from EPA%build ingredient%Alternate glyphosate%'
      AND r3#>'{build,price_per_acre}' = r2#>'{build,price_per_acre}'
      AND r3#>'{build,price_per_acre}' <> 'null'
      AND NOT (r3->'build' ?| ARRAY['cost_per_acre','profit_per_acre','margin','price_date']), 'swapped manual strength';
  `);
  checks('P7/P19 the verified tier date on a swapped component is admin-only', `
    INSERT INTO public.cost_history (product_id, changed_by, old_cost, new_cost, old_tier1_price, new_tier1_price,
      change_source, old_pricing_version, new_pricing_version, changed_at)
    SELECT id, '${ADMIN}', current_cost, current_cost, tier1_price + 1, tier1_price,
      'products_inline', 1, 2, '2026-12-14 01:00+00' FROM public.products WHERE id = '${S.altGly}';
    ${compareSize(P.brand, S.brand1, 'r', 1, swap)}
    SELECT c INTO STRICT r2 FROM jsonb_array_elements(r->'components') c WHERE c#>>'{product,product_id}' = '${S.altGly}';
    ASSERT r2->>'price_date' = '2026-12-13', r2::text;
    ${asRep}
    ${asUser('r := ' + repRequest + ';')}
    ASSERT r::text NOT LIKE '%"price_date"%';
  `);
  checks('P20 cost-only change cannot affect the rep projection, even in a swapped comparison', `
    ${asRep}
    ${asUser('r := ' + repRequest + ';')}
    ${asAdmin}
    r3 := public.preview_product_pricing_changes('product_page', NULL,
      jsonb_build_array(jsonb_build_object('product_id', '${S.brand1}', 'row_version', 1, 'pricing_mode', 'price_driven',
        'new_cost','9.00','tier1_price','20.00','tier2_price','22.00','tier3_price','7.00')), '${ADMIN}', 'cmp-cost-preview');
    PERFORM public.apply_product_pricing_change_set((r3->>'change_set_id')::uuid, r3->>'request_fingerprint', '${ADMIN}', 'cmp-cost-apply');
    ASSERT (SELECT current_cost = 9 FROM public.products WHERE id = '${S.brand1}');
    ${asRep}
    ${asUser('r2 := ' + repRequest + ';')}
    ASSERT r = r2 AND r::text !~* '"[^"]*(profit|cost|margin)[^"]*"\\s*:';
  `);
  checks('P20 profit ties and aggregate margins use exact cents; missing or unverified costs preserve seller savings', `
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET current_cost = 2 WHERE id = '${S.singleGeneric}';
    SET LOCAL session_replication_role = origin;
    ${compareSize(P.singleBrand, S.singleBrand)}
    ASSERT r->'profit_winners' = '["brand","copy"]';
    ASSERT (r#>>'{copy,margin,numerator}')::numeric * (r#>>'{brand,margin,denominator}')::numeric
      - (r#>>'{brand,margin,numerator}')::numeric * (r#>>'{copy,margin,denominator}')::numeric
      = 15 * (r#>>'{copy,margin,denominator}')::numeric * (r#>>'{brand,margin,denominator}')::numeric;
    ${compareSize(P.brand, S.brand1)}
    ASSERT (r#>>'{build,margin,numerator}')::numeric * 328757 = -31935200 * (r#>>'{build,margin,denominator}')::numeric;
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET current_cost = NULL WHERE id = '${S.singleGeneric}';
    SET LOCAL session_replication_role = origin;
    ${compareSize(P.singleBrand, S.singleBrand)}
    ASSERT r#>'{copy,cost_per_acre}' = 'null' AND r#>>'{copy,cost_reason}' = 'Missing';
    ASSERT r#>'{copy,profit_per_acre}' = 'null' AND r->'profit_missing' = '["copy"]';
    ASSERT (r#>>'{copy,savings,numerator}')::numeric = 200 * (r#>>'{copy,savings,denominator}')::numeric;
    BEGIN
      SET LOCAL session_replication_role = replica;
      UPDATE public.products SET current_cost = -1 WHERE id = '${S.singleGeneric}';
      RAISE EXCEPTION 'negative catalog cost unexpectedly stored';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET current_cost = 0, pricing_version = 2 WHERE id = '${S.singleGeneric}';
    SET LOCAL session_replication_role = origin;
    ${compareSize(P.singleBrand, S.singleBrand)}
    ASSERT r#>'{copy,cost_per_acre}' = 'null' AND r#>>'{copy,cost_reason}' = 'Zero has no current verified pricing change';
    INSERT INTO public.cost_history (product_id, changed_by, old_cost, new_cost, change_note, change_source,
      change_reason, old_pricing_version, new_pricing_version, price_source, changed_at)
    VALUES ('${S.singleGeneric}', '${ADMIN}', 9, 0, 'Invented verified zero', 'products_inline',
      'Invented audited zero', 1, 2, 'Invented test', now());
    ${compareSize(P.singleBrand, S.singleBrand)}
    ASSERT r#>>'{copy,cost_per_acre,numerator}' = '0' AND r#>'{copy,cost_reason}' = 'null';
    ASSERT r->'profit_winners' = '["copy"]';
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET pricing_version = 3 WHERE id = '${S.singleGeneric}';
    SET LOCAL session_replication_role = origin;
    ${compareSize(P.singleBrand, S.singleBrand)}
    ASSERT r#>'{copy,cost_per_acre}' = 'null' AND r#>>'{copy,cost_reason}' = 'Zero has no current verified pricing change';
  `);
  for (const [old, source, from, to] of [[1.001, 'products_inline', 1, 2], [9, 'legacy_frontend', null, null],
    [9, 'products_inline', null, null]]) {
    checks(`P19 rejects unsupported cost zero from ${old} / ${source}`, `
      SET LOCAL session_replication_role = replica;
      UPDATE public.products SET current_cost = 0, pricing_version = 2 WHERE id = '${S.singleGeneric}';
      SET LOCAL session_replication_role = origin;
      INSERT INTO public.cost_history (product_id, changed_by, old_cost, new_cost, change_source, old_pricing_version, new_pricing_version)
      VALUES ('${S.singleGeneric}', '${ADMIN}', ${old}, 0, '${source}', ${from}, ${to});
      ${compareSize(P.singleBrand, S.singleBrand)}
      ASSERT r#>'{copy,cost_per_acre}' = 'null' AND r#>>'{copy,cost_reason}' = 'Zero has no current verified pricing change', r::text;
      ASSERT r#>'{copy,profit_per_acre}' = 'null' AND r#>>'{copy,price_per_acre,numerator}' IS NOT NULL;
    `);
  }
  checks('P19 governed revisions determine the latest zero even when timestamps tie and IDs sort backwards', `
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET current_cost = 0, tier1_price = 0, pricing_version = 4 WHERE id = '${S.singleGeneric}';
    SET LOCAL session_replication_role = origin;
    INSERT INTO public.cost_history (id, product_id, changed_by, old_cost, new_cost, old_tier1_price, new_tier1_price,
      change_source, old_pricing_version, new_pricing_version, changed_at)
    VALUES ('${UUID('902')}', '${S.singleGeneric}', '${ADMIN}', 9, 7, 8, 6, 'products_inline', 1, 2, '2026-12-14 01:00+00'),
           ('${UUID('901')}', '${S.singleGeneric}', '${ADMIN}', 7, 0, 6, 0, 'products_inline', 2, 3, '2026-12-14 01:00+00'),
           ('${UUID('903')}', '${S.singleGeneric}', '${ADMIN}', 0, 0, 0, 0, 'product_page', 3, 4, '2026-12-15 01:00+00');
    ${compareSize(P.singleBrand, S.singleBrand)}
    ASSERT r#>>'{copy,cost_per_acre,numerator}' = '0' AND r#>>'{copy,price_per_acre,numerator}' = '0', r::text;
    ASSERT r#>>'{copy,price_date}' = '2026-12-13';
    INSERT INTO public.cost_history (product_id, changed_by, old_cost, new_cost, change_source, changed_at)
    VALUES ('${S.singleGeneric}', '${ADMIN}', 1, 0, 'legacy_frontend', '2026-12-16 01:00+00');
    ${compareSize(P.singleBrand, S.singleBrand)}
    ASSERT r#>'{copy,cost_per_acre}' = 'null' AND r#>>'{copy,price_per_acre,numerator}' = '0', r::text;
  `);
  for (const revision of [2, 3]) {
    checks(`P19 conflicting cost history at revision ${revision} withholds profit but preserves selling price`, `
      SET LOCAL session_replication_role = replica;
      UPDATE public.products SET current_cost = 0, pricing_version = 3 WHERE id = '${S.singleGeneric}';
      SET LOCAL session_replication_role = origin;
      INSERT INTO public.cost_history (product_id, changed_by, old_cost, new_cost, change_source,
        old_pricing_version, new_pricing_version, changed_at)
      VALUES ('${S.singleGeneric}', '${ADMIN}', 9, 0, 'products_inline', 1, 2, '2026-12-14 02:00+00'),
             ('${S.singleGeneric}', '${ADMIN}', 0, 0, 'products_inline', 2, 3, '2026-12-14 03:00+00'),
             ('${S.singleGeneric}', '${ADMIN}', ${revision === 2 ? 9 : 5}, 5, 'products_inline',
              ${revision - 1}, ${revision}, '2026-12-14 01:00+00');
      ${compareSize(P.singleBrand, S.singleBrand)}
      ASSERT r#>>'{copy,cost_reason}' = 'Zero has no current verified pricing change', 'conflicting revision ${revision}';
      ASSERT r#>'{copy,cost_per_acre}' = 'null' AND r#>'{copy,profit_per_acre}' = 'null';
      ASSERT r#>>'{copy,price_per_acre,numerator}' IS NOT NULL;
    `);
  }
  checks('P15 corrected density below the label ingredient total prevents a comparison', `
    INSERT INTO public.product_parent_density_values
      (parent_id, lb_per_gal, entered_value, entered_unit, source, basis, review_state, reviewed_by, reviewed_at)
    VALUES ('${P.brand}', 10, 10, 'lb_per_gal', 'label', '{}', 'approved', '${ADMIN}', now());
    ${correctStrength(P.brand, A.gly, '90000-1001', '6', 'acid_equivalent', 'density-active')}
    ${correctStrength(P.brand, A.smet, '90000-1001', '30', 'active_ingredient', 'density-percent', 'pct_ww')}
    ${compareSize(P.brand, S.brand1)}
    ASSERT r#>>'{build,price_per_acre,numerator}' IS NOT NULL, r::text;
    SET LOCAL session_replication_role = replica;
    UPDATE public.product_parent_density_values SET lb_per_gal = 8, entered_value = 8 WHERE parent_id = '${P.brand}';
    SET LOCAL session_replication_role = origin;
    ${compareSize(P.brand, S.brand1)}
    ASSERT r#>'{build,price_per_acre}' = 'null' AND r->>'copy_status' = 'none'
      AND r->>'problems' LIKE '%Ingredient weight exceeds approved density%', r::text;
    ASSERT r->'profit_winners' = '[]'::jsonb, r::text;
    ASSERT NOT EXISTS (SELECT FROM public._cmp_strengths('${P.brand}') WHERE strength IS NOT NULL);
  `);
  checks('P20 Stage 5 seller saves $2 while the brand costs $0.20 less and earns $2.20 more at a 20 point margin advantage', `
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET current_cost = 7 WHERE id = '${S.singleBrand}';
    UPDATE public.products SET current_cost = 7.20 WHERE id = '${S.singleGeneric}';
    SET LOCAL session_replication_role = origin;
    ${compareSize(P.singleBrand, S.singleBrand)}
    ASSERT (r#>>'{copy,savings,numerator}')::numeric = 200 * (r#>>'{copy,savings,denominator}')::numeric;
    ASSERT (r#>>'{copy,cost_savings,numerator}')::numeric = -20 * (r#>>'{copy,cost_savings,denominator}')::numeric;
    ASSERT (r#>>'{copy,profit_difference,numerator}')::numeric = -220 * (r#>>'{copy,profit_difference,denominator}')::numeric;
    ASSERT (r#>>'{copy,margin_gap,numerator}')::numeric = -20 * (r#>>'{copy,margin_gap,denominator}')::numeric;
  `);
  const halfCent = rowOf(compare(ADMIN, [P.singleBrand], 3, [], [{ parent_id: P.singleBrand, unit: 'gal', rate: '0.005' }]), P.singleBrand, S.singleBrand);
  ratioIs(halfCent.copy.savings, -1n, 2n);
  checks('P20 comparison preserves three one-third-cent components and aggregates to exactly one cent', `
    SET LOCAL session_replication_role = replica;
    UPDATE public.product_parent_ingredients SET strength_value = CASE WHEN parent_id = '${P.mesoRef}' THEN 0.3135 ELSE 3.135 END,
      label_decimal_places = NULL
      WHERE parent_id IN ('${P.glyRef}', '${P.smetRef}', '${P.mesoRef}');
    UPDATE public.products SET tier1_price = 0.01 WHERE id IN ('${S.glyRef}', '${S.smetRef}', '${S.mesoRef}');
    SET LOCAL session_replication_role = origin;
    ${compareSize(P.brand, S.brand1)}
    ASSERT jsonb_array_length(r->'components') = 3;
    ASSERT (SELECT bool_and((c#>>'{price_per_acre,numerator}')::numeric * 3 = (c#>>'{price_per_acre,denominator}')::numeric)
      FROM jsonb_array_elements(r->'components') c);
    ASSERT (r#>>'{build,price_per_acre,numerator}')::numeric = (r#>>'{build,price_per_acre,denominator}')::numeric;
  `);
  checks('P21 using a calculated strength requires approved density; an unusable swap has no silent replacement', `
    ${correctStrength(P.altGly, A.gly, '90000-1007', '40', 'acid_equivalent', 'cmp2-calculated-swap', 'pct_ww')}
    ${compareSize(P.brand, S.brand1, 'r', 1, swap)}
    SELECT value INTO r3 FROM jsonb_array_elements(r->'components') WHERE value->>'acid_ingredient_id' = '${A.gly}';
    ASSERT r3#>>'{product,product_id}' = '${S.altGly}' AND r3->>'problem' = 'Approved density missing', r3::text;
    ASSERT r#>'{build,price_per_acre}' = 'null';
    INSERT INTO public.product_parent_density_values
      (parent_id, lb_per_gal, entered_value, entered_unit, source, basis, review_state, reviewed_by, reviewed_at)
    VALUES ('${P.altGly}', 10, 10, 'lb_per_gal', 'label', '{}', 'approved', '${ADMIN}', now());
    ${compareSize(P.brand, S.brand1, 'r', 1, swap)}
    SELECT value INTO r3 FROM jsonb_array_elements(r->'components') WHERE value->>'acid_ingredient_id' = '${A.gly}';
    ASSERT r3->'strength_calculated' = 'true' AND r3->'problem' = 'null', r3::text;
    ASSERT (r3#>>'{quantity,numerator}')::numeric * 25 = (r3#>>'{quantity,denominator}')::numeric * 836;
  `);
  checks('P21 a brand strength issue does not hide an invalid swapped product', `
    SET LOCAL session_replication_role = replica;
    UPDATE public.product_parent_ingredients SET strength_unit = 'pct_ww' WHERE parent_id = '${P.brand}' AND ingredient_id = '${A.gly}';
    UPDATE public.products SET is_active = false WHERE id = '${S.altGly}';
    SET LOCAL session_replication_role = origin;
    ${compareSize(P.brand, S.brand1, 'r', 1, swap)}
    SELECT value INTO STRICT r3 FROM jsonb_array_elements(r->'components') WHERE value->>'acid_ingredient_id' = '${A.gly}';
    ASSERT r3->>'problem' LIKE '%Approved density missing%' AND r3->>'problem' LIKE '%inactive%', r3::text;
    ASSERT r#>'{build,price_per_acre}' = 'null';
  `);
  checks('P19/P21 an unconvertible size cannot replace a saved reference or take effect in a rep swap', `
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET inventory_unit = 'ea' WHERE id = '${S.dryGeneric}';
    UPDATE public.products SET inventory_unit = 'liter' WHERE id = '${S.altGly}';
    SET LOCAL session_replication_role = origin;
    ${asUser('r := public.list_cmp_options(); r2 := public.list_cmp_reference_generics();')}
    ASSERT NOT EXISTS (SELECT FROM jsonb_array_elements(r->'generics') g
      WHERE g#>>'{product,product_id}' IN ('${S.dryGeneric}', '${S.altGly}'));
    ASSERT EXISTS (SELECT FROM jsonb_array_elements(r2->'references') g WHERE g#>>'{product,product_id}' = '${S.dryGeneric}'
      AND g->>'problem' = 'Unsupported inventory unit' AND g->'candidates' = '[]');
    ${refuse(`PERFORM public.set_cmp_reference_generic('${A.dry}', '${S.dryGeneric}', '${P.dryGeneric}', 2, 'bad-weight');`)}
    ASSERT t LIKE 'CMP_INVALID:%Unsupported inventory unit%', t;
    ${refuse(`PERFORM public.set_cmp_reference_generic('${A.gly}', '${S.altGly}', '${P.altGly}', 2, 'bad-volume');`)}
    ASSERT t LIKE 'CMP_INVALID:%Unsupported inventory unit%', t;
    ASSERT EXISTS (SELECT FROM public.cmp_reference_generics WHERE acid_ingredient_id = '${A.gly}'
      AND product_id = '${S.glyRef}' AND row_version = 2);
    ASSERT NOT EXISTS (SELECT FROM public.cmp_choice_history WHERE event_type = 'cmp_reference_generic'
      AND related_entity_id = '${A.gly}' AND row_version > 2);
    ${asRep}
    ${compareSize(P.brand, S.brand1, 'r', 1, swap)}
    SELECT value INTO r3 FROM jsonb_array_elements(r->'components') WHERE value->>'acid_ingredient_id' = '${A.gly}';
    ASSERT r3#>>'{product,product_id}' = '${S.altGly}' AND r3->>'problem' = 'Unsupported inventory unit', r3::text;
    ASSERT r#>'{build,price_per_acre}' = 'null' AND r::text !~* '"[^"]*(profit|cost|margin)[^"]*"\\s*:';
    INSERT INTO public.product_size_net_weight_values(product_id,net_lb,entered_value,source,basis,review_state,reviewed_by,reviewed_at)
      VALUES ('${S.dryGeneric}',25,25,'label','{}','approved','${ADMIN}',now());
    ${asAdmin}
    ${asUser('r := public.list_cmp_options(); r2 := public.list_cmp_reference_generics();')}
    ASSERT EXISTS (SELECT FROM jsonb_array_elements(r->'generics') g WHERE g#>>'{product,product_id}' = '${S.dryGeneric}');
    ASSERT EXISTS (SELECT FROM jsonb_array_elements(r2->'references') g WHERE g#>>'{product,product_id}' = '${S.dryGeneric}'
      AND g->'problem' = 'null' AND jsonb_array_length(g->'candidates') > 0);
  `);
  checks('P19 bulk, unequal packages, common liquid units, unsupported units and approved dry count weights through comparison', `
    ${compareSize(P.brand, S.brandBulk)}
    ASSERT (r#>>'{brand,price_per_acre,numerator}')::numeric = 900 * (r#>>'{brand,price_per_acre,denominator}')::numeric;
    ${compareSize(P.brand, S.brand2)}
    ASSERT (r#>>'{brand,price_per_acre,numerator}')::numeric = 1200 * (r#>>'{brand,price_per_acre,denominator}')::numeric;
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET inventory_unit = 'qt', tier1_price = 5 WHERE id = '${S.brand2}';
    SET LOCAL session_replication_role = origin;
    ${compareSize(P.brand, S.brand2)}
    ASSERT (r#>>'{brand,price_per_acre,numerator}')::numeric = 1000 * (r#>>'{brand,price_per_acre,denominator}')::numeric;
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET inventory_unit = 'liter' WHERE id = '${S.brand2}';
    UPDATE public.products SET inventory_unit = 'ea' WHERE id = '${S.dryBrand}';
    SET LOCAL session_replication_role = origin;
    ${compareSize(P.brand, S.brand2)}
    ASSERT r#>'{brand,price_per_acre}' = 'null' AND r#>>'{brand,price_reason}' = 'Unsupported inventory unit';
    ASSERT r#>'{build,price_per_acre}' <> 'null';
    ${compareSize(P.dryBrand, S.dryBrand)}
    ASSERT r#>'{brand,price_per_acre}' = 'null' AND r#>>'{brand,price_reason}' = 'Unsupported inventory unit';
    INSERT INTO public.product_size_net_weight_values(product_id,net_lb,entered_value,source,basis,review_state,reviewed_by,reviewed_at)
      VALUES ('${S.dryBrand}',25,25,'label','{}','approved','${ADMIN}',now());
    ${compareSize(P.dryBrand, S.dryBrand)}
    ASSERT (r#>>'{brand,price_per_acre,numerator}')::numeric = 40 * (r#>>'{brand,price_per_acre,denominator}')::numeric;
    ASSERT (r#>>'{brand,cost_per_acre,numerator}')::numeric = 16 * (r#>>'{brand,cost_per_acre,denominator}')::numeric;
  `);
  console.log('[P12/P17/P19/P20/P22] exact rounding boundaries, normalized units and unchanged rep output');

  // P19: zero and missing remain distinct, and price dates come only from the matching audited tier history.
  const zeroAgain = rowOf(compare(ADMIN, [P.singleBrand]), P.singleBrand, S.singleBrandZero);
  ratioIs(zeroAgain.brand.price_per_acre, 0n);
  assert.equal(zeroAgain.brand.price_date, '2026-12-13');
  const unpriced = rowOf(compare(ADMIN, [P.brand]), P.brand, S.brandUnpriced);
  assert.equal(unpriced.brand.price_per_acre, null); assert.equal(unpriced.brand.price_reason, 'Missing');
  console.log('[P19] supported zero, missing price and matching governed tier date are reported separately');

  // A retry must not overwrite existing selections, revisions, cleared choices or events.
  const liveChoices = scalar(choiceState);
  const historyState = 'SELECT md5(jsonb_agg(to_jsonb(h) ORDER BY event_type, related_entity_id, row_version)::text) FROM public.cmp_choice_history h;';
  const liveHistory = scalar(historyState);
  psql(`BEGIN;\n${readFileSync(MIGRATION, 'utf8')}\nCOMMIT;`);
  assert.equal(scalar(choiceState), liveChoices);
  assert.equal(scalar(historyState), liveHistory);
  for (const operation of ['UPDATE public.cmp_choice_history SET performed_by = performed_by',
    'DELETE FROM public.cmp_choice_history', 'TRUNCATE public.cmp_choice_history']) {
    const result = psql(`BEGIN; ${operation}; ROLLBACK;`, { allowFailure: true });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /CMP_HISTORY_APPEND_ONLY/);
  }
  assert.equal(scalar(historyState), liveHistory);
  console.log('[after] migration retry preserved every choice and history row, history rejects mutations');

  // Every synthetic parent has three confirmed actives, two sellable sizes, and an approved rate.
  // The concurrent full-category reads exercise the same entry point as the screen refresh.
  const scaleParents = 120;
  psql(`BEGIN;
    SET LOCAL session_replication_role = replica;
    CREATE TEMP TABLE scale_ids ON COMMIT DROP AS
      SELECT n, md5('cmp2-scale-parent-' || n)::uuid AS parent_id FROM generate_series(1, ${scaleParents}) n;
    CREATE TEMP TABLE scale_sizes ON COMMIT DROP AS
      SELECT n, parent_id, size_no, md5('cmp2-scale-size-' || n || '-' || size_no)::uuid AS product_id
      FROM scale_ids CROSS JOIN generate_series(1, 2) size_no;
    INSERT INTO public.product_parents
      (id, name, product_form, formulation_type, generic_epa_registration, category, is_active, created_by, updated_by)
    SELECT parent_id, 'CMP2 scale parent ' || n, 'liquid', 'SC', '90000-1001', 'Herbicide', true, '${ADMIN}', '${ADMIN}' FROM scale_ids;
    INSERT INTO public.products (id, product_name, sku, category, container_size, unit_size, current_cost, tier1_price,
      tier2_price, tier3_price, is_active, epa_registration, product_form, inventory_unit, container_unit, container_type)
    SELECT product_id, 'CMP2 scale size ' || n || '-' || size_no, 'CMP2-SCALE-' || n || '-' || size_no, 'Herbicide', size_no,
      'Gal', 5, 10, 11, 12, true, '90000-1001', 'liquid', 'Gal', 'Gal', 'Jug' FROM scale_sizes;
    INSERT INTO public.product_parent_members (product_id, parent_id, size_role, added_by)
    SELECT product_id, parent_id, 'package', '${ADMIN}' FROM scale_sizes;
    INSERT INTO public.product_parent_ingredients
      (parent_id, ingredient_id, strength_value, strength_unit, strength_basis, source, source_note, created_by, updated_by)
    SELECT ids.parent_id, ingredient_id, strength_value, strength_unit, strength_basis, source, source_note, '${ADMIN}', '${ADMIN}'
      FROM scale_ids ids CROSS JOIN public.product_parent_ingredients WHERE product_parent_ingredients.parent_id = '${P.brand}';
    INSERT INTO public.product_rates
      (parent_id, basis, source, low, recommended, high, unit, is_quoting_default, status, approved_by,
       approved_at, origin, basis_confirmed, created_by, updated_by)
    SELECT parent_id,'per_acre','house_standard',64,64,64,'fl_oz',true,'approved','${ADMIN}',now(),'manual',true,'${ADMIN}','${ADMIN}'
      FROM scale_ids;
    INSERT INTO public.epa_lookups
      (parent_id, epa_registration, link_kind, link_id, registration_version, chemistry_version, status, requested_by, recorded_at)
    SELECT parent_id, '90000-1001', 'parent', parent_id, 1, 1, 'recorded', '${ADMIN}', clock_timestamp() FROM scale_ids;
    INSERT INTO public.epa_chemistry_proposals
      (lookup_id, parent_id, epa_registration, link_kind, link_id, registration_version, chemistry_version,
       status, epa_input, items, epa_summary, decided_by, decided_at, created_by)
    SELECT lookup.id, ids.parent_id, '90000-1001', 'parent', ids.parent_id, 1, 1, 'committed', seed.epa_input,
      '[]', '{}', '${ADMIN}', clock_timestamp(), '${ADMIN}' FROM scale_ids ids
      JOIN public.epa_lookups lookup ON lookup.parent_id = ids.parent_id
      CROSS JOIN public.epa_chemistry_proposals seed WHERE seed.parent_id = '${P.brand}' AND seed.status = 'committed';
    COMMIT;`);
  for (const uid of [ADMIN, REP]) {
    const query = session(uid, `SET LOCAL statement_timeout = '60s';
      WITH timing AS MATERIALIZED (SELECT clock_timestamp() AS started),
           response AS MATERIALIZED (SELECT public.get_brand_vs_generic(NULL, 'Herbicide', 1) AS data, started FROM timing),
           rows AS MATERIALIZED (SELECT value AS row FROM response, jsonb_array_elements(data->'rows'))
      SELECT jsonb_build_object('row_count', count(*),
        'complete_count', count(*) FILTER (WHERE row#>'{build,price_per_acre}' <> 'null' AND jsonb_array_length(row->'components') = 3),
        'payload_bytes', (SELECT octet_length(data::text) FROM response),
        'elapsed_ms', round(extract(epoch FROM clock_timestamp() - (SELECT started FROM response)) * 1000))
      FROM rows WHERE row->>'parent_name' LIKE 'CMP2 scale parent %';`);
    const results = await concurrent(query, query);
    for (const result of results) assert.equal(result.code, 0, result.stderr);
    const stats = results.map(result => JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)));
    for (const proof of stats) {
      assert.equal(proof.row_count, scaleParents * 2);
      assert.equal(proof.complete_count, scaleParents * 2);
      assert.ok(proof.payload_bytes > 0);
    }
    assert.equal(stats[0].payload_bytes, stats[1].payload_bytes);
    console.log(`[after] P13/P24 ${uid === ADMIN ? 'admin' : 'rep'} concurrent whole-category reads: ${JSON.stringify(stats)}`);
  }

  assert.deepEqual(failedChecks, [], 'isolated SQL cases failed');
  for (const smokeFile of ['smoke-cmp2-comparison.sql', 'smoke-parent-label-correction.sql']) {
    const result = psql(readFileSync(path.join(ROOT, 'scripts', 'smoke', smokeFile), 'utf8'), { allowFailure: true });
    assert.notEqual(result.status, 0, `${smokeFile}: expected rollback exception`);
    assert.match(result.stderr, /ERROR:\s+SMOKE_PASS_ROLLBACK\b/, smokeFile);
    console.log(`[after] ${smokeFile} passed and rolled back`);
  }

  good(attempt(ADMIN, `
    ${correctStrength(P.brand, A.gly, '90000-1001', '2.1', 'acid_equivalent', 'race-brand')}
    ${correctStrength(P.copy1, A.gly, '90000-1002', '2.14', 'acid_equivalent', 'race-copy')}
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'automatic' AND r#>>'{copy,product,product_id}' = '${S.copy1}', r::text;
  `, { commit: true }), 'close copy before concurrent edit');
  const raceVersion = copyRecord(P.brand).row_version;
  // The writer holds its uncommitted registry event until the other session has saved the copy.
  const race = await concurrent(
    session(ADMIN, `SET LOCAL statement_timeout = '15s';
      SELECT ${editCopyRegistration({ label_url: 'https://example.invalid/in-flight.pdf' }, 'in-flight')};
      RESET ROLE;
      DO $$ BEGIN
        WHILE NOT EXISTS (SELECT FROM public.cmp_copy_overrides WHERE brand_parent_id = '${P.brand}'
          AND mode = 'selected' AND product_id = '${S.copy1}' AND row_version = ${raceVersion + 1})
        LOOP PERFORM pg_sleep(0.02); END LOOP;
      END $$;`),
    session(ADMIN, `SET LOCAL statement_timeout = '15s';
      DO $$ BEGIN
        WHILE NOT EXISTS (SELECT FROM pg_locks WHERE relation = 'public.epa_registration_events'::regclass
          AND mode = 'RowExclusiveLock' AND granted AND pid <> pg_backend_pid())
        LOOP PERFORM pg_sleep(0.02); END LOOP;
      END $$;
      SELECT public.set_cmp_copy('${P.brand}', 'selected', '${S.copy1}', '${P.copy1}', ${raceVersion}, 'save-in-flight');`));
  for (const result of race) assert.equal(result.code, 0, JSON.stringify(race));
  for (const uid of [ADMIN, REP]) {
    const stale = rowOf(compare(uid, [P.brand]), P.brand, S.brand1);
    assert.equal(stale.copy_status, 'invalid');
    assert.equal(stale.copy.product.product_id, S.copy1);
    assert.equal(stale.copy.price_per_acre, null);
    assert.match(stale.copy_problem, /strengths differ/);
  }
  good(attempt(ADMIN, `
    ${asUser(`PERFORM ${editCopyRegistration({ label_url: null }, 'restore-in-flight')};`)}
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'invalid', r::text;
    ${correctStrength(P.copy1, A.gly, '90000-1002', '2.14', 'acid_equivalent', 'race-recheck')}
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'selected', r::text;
    ${correctStrength(P.copy1, A.gly, '90000-1002', '2.10', 'acid_equivalent', 'race-exact')}
    ${asUser(`PERFORM ${editCopyRegistration({ label_accepted_on: '2026-12-14' }, 'exact-date')};`)}
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'selected', r::text;
    ${asUser(`PERFORM ${editCopyRegistration({ label_accepted_on: null }, 'exact-revert')};`)}
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'copy_status' = 'selected', r::text;
  `), 'recheck selected copy and preserve exact match');
  console.log('[P22] Saved during registration edit. Both roles saw an invalid copy until rechecked. Exact match survived reversal.');
  // The incoming size shares the registration but is attached after the check starts.
  good(attempt(ADMIN, `
    INSERT INTO public.epa_registration_seed_run (seeded_by, rup_default, fingerprint)
      VALUES ('${ADMIN}', 'unknown', 'invented-cmp2-proof') ON CONFLICT (id) DO NOTHING;
    SET LOCAL session_replication_role = replica;
    UPDATE public.product_parents SET generic_epa_registration = '90000-1001' WHERE id = '${P.empty}';
    UPDATE public.products SET epa_registration = '90000-1001', current_cost = 8, tier1_price = 20 WHERE id = '${S.empty}';
    SET LOCAL session_replication_role = origin;
  `, { commit: true }), 'same-registration package fixture');
  async function overlapLookup(kind, change) {
    const overlap = await concurrent(
      session(ADMIN, `SET LOCAL statement_timeout = '15s'; RESET ROLE;
        SELECT pg_advisory_xact_lock(74282, 2);
        DO $move$ DECLARE r jsonb; BEGIN
          WHILE NOT EXISTS (SELECT FROM public.epa_lookups WHERE parent_id = '${P.brand}'
            AND status = 'pending' AND link_kind = '${kind}' AND requested_at > transaction_timestamp())
          LOOP PERFORM pg_sleep(0.02); END LOOP;
          ${change}
        END $move$;`),
      session(ADMIN, `SET LOCAL statement_timeout = '15s';
        DO $check$ BEGIN
          WHILE NOT EXISTS (SELECT FROM pg_locks WHERE locktype = 'advisory' AND classid = 74282 AND objid = 2 AND granted)
          LOOP PERFORM pg_sleep(0.02); END LOOP;
        END $check$;
        SELECT public.start_epa_lookup('${P.brand}', '90000-1001', 'cmp2-overlap-${kind}-start');`));
    for (const result of overlap) assert.equal(result.code, 0, JSON.stringify(overlap));
  }
  await overlapLookup('parent', `
    ${asUser(`r := public.preview_move_product_size('${S.empty}', '${P.brand}');`)}
    ASSERT r->>'refusal' IS NULL AND r->>'from_parent_id' = '${P.empty}', r::text;
    ${asUser(`PERFORM public.move_product_size('${S.empty}', '${P.brand}', (r->>'from_parent_version')::bigint,
      (r->>'to_parent_version')::bigint, r->>'size_fingerprint', 'Invented move', 'Invented label', r->'prices', 'cmp2-overlap-move');`)}
  `);
  const commitList = key => `
    ASSERT r2->>'outcome' = 'proposal', r2::text;
    ${asUser(`r2 := public.commit_epa_proposal((r2->>'proposal_id')::uuid, 1, '[]', ${q(key)});`)}
    ASSERT r2->>'status' = 'committed', r2::text;`;
  const answer = epaResult('90000-1001', fixtureActives);
  good(attempt(ADMIN, `
    ASSERT (SELECT m.cmp_verify_after > l.requested_at FROM public.product_parent_members m
      JOIN public.epa_lookups l ON l.parent_id = m.parent_id WHERE m.product_id = '${S.empty}' AND l.status = 'pending');
    SELECT id INTO STRICT u FROM public.epa_lookups WHERE parent_id = '${P.brand}' AND status = 'pending';
    SET LOCAL ROLE service_role;
    r2 := public.record_epa_lookup(u, ${j(answer)}, 'cmp2-overlap-record');
    RESET ROLE;
    ${commitList('cmp2-overlap-commit')}
  `, { commit: true }), 'commit lookup begun before move');
  for (const uid of [ADMIN, REP]) {
    const rows = compare(uid, [P.brand]);
    const moved = rowOf(rows, P.brand, S.empty);
    assert.match(JSON.stringify(moved.problems), /Ingredient list not confirmed/);
    assert.equal(moved.build.price_per_acre, null);
    assert.ok(rowOf(rows, P.brand, S.brand1).build.price_per_acre);
  }
  good(attempt(ADMIN, `
    ${recordEpa(P.brand, '90000-1001', answer, 'cmp2-fresh')}
    ${commitList('cmp2-fresh-commit')}
  `, { commit: true }), 'fresh family check after move');
  for (const uid of [ADMIN, REP]) {
    const rows = compare(uid, [P.brand]);
    for (const size of [S.empty, S.brand1]) assert.ok(rowOf(rows, P.brand, size).build.price_per_acre);
  }
  console.log('[P15] Pre-move lookup committed after move blocked only the incoming package until fresh verification.');

  // A correction can start first but take its lock after the lookup, just like a size move.
  good(attempt(ADMIN, `
    SET LOCAL session_replication_role = replica;
    UPDATE public.product_parents SET generic_epa_registration = NULL WHERE id = '${P.brand}';
    UPDATE public.products SET epa_registration = NULL WHERE id IN ('${S.brand2}', '${S.brandBulk}', '${S.brandUnpriced}', '${S.empty}');
    SET LOCAL session_replication_role = origin;
  `, { commit: true }), 'size-only registration');
  await overlapLookup('size', `
    ${asUser(`PERFORM public.correct_product_parent_identity('${P.brand}',
      (SELECT parent_version FROM public.product_parents WHERE id = '${P.brand}'),
      '{"generic_epa_registration":"90000-1001"}', 'Invented correction', 'Invented label', 'cmp2-family-adopts');`)}
  `);
  good(attempt(ADMIN, `
    SELECT id INTO STRICT u FROM public.epa_lookups WHERE parent_id = '${P.brand}'
      AND link_kind = 'size' AND link_id = '${S.brand1}' AND status = 'pending';
    SET LOCAL ROLE service_role;
    r2 := public.record_epa_lookup(u, ${j(answer)}, 'cmp2-adopt-record');
    RESET ROLE;
    ${commitList('cmp2-adopt-commit')}
    ${compareSize(P.brand, S.brand1)}
    ASSERT r->>'problems' LIKE '%verification required%' AND r#>'{build,price_per_acre}' = 'null', r::text;
    ${recordEpa(P.brand, '90000-1001', answer, 'cmp2-adopt-fresh')}
    ${commitList('cmp2-adopt-fresh-commit')}
    ${compareSize(P.brand, S.brand1)}
    ASSERT r#>>'{build,price_per_acre,numerator}' IS NOT NULL, r::text;
  `), 'fresh check after registration correction');
  console.log('[P15] Registration adoption refused a size lookup begun before the correction. A fresh family check restored comparison.');
  console.log('\nCMP2_BRAND_VS_GENERIC_PROOF_PASS');
} finally {
  removeContainer();
}
