#!/usr/bin/env node
/**
 * Real-schema proof for 20270423110000_msrp_staff_only_step1.sql (contract: docs/plans/2026-12-10-msrp-staff-only-CONTRACT.md §4).
 * Builds a network-disabled Postgres from the migrations up to (not including) the candidate, seeds admin, rep, office,
 * driver, applicator and an inactive rep, three products (MSRP 1999 cents, blank, 0) and MSRP + SKU history rows, then
 * checks, as each signed-in user (role authenticated, JWT claims, row security on):
 *   1. drivers, applicators, the inactive rep and anon are refused by get_product_msrp;
 *   2. admin, rep and office get exactly each product's MSRP (blank as null) and 0 or 5001 ids are refused;
 *   3. drivers and applicators read every history row except MSRP rows; staff read all of them (before: everyone read all);
 *   4. an MSRP change (Product Detail's direct update or the Setup workbook) moves pricing_version exactly once, so the
 *      page's existing version guard refuses a stale save; non-admins still update nothing; the client still cannot set it;
 * then that a re-apply is refused and the reverse restores the old rule and drops the function and trigger.
 *
 * Run: node scripts/smoke/prove-msrp-staff-only-step1-real-schema.mjs   (needs Docker; never touches live)
 * UNDO_PATHS_REUSE=1 with UNDO_PATHS_CONTAINER=<name> reuses a built database whose ledger stops before the candidate.
 * Prints MSRP_STAFF_ONLY_STEP1_PROOF_PASS on success.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { attempt, buildContainer, docker, id, NAME, psql, removeContainer, ROOT, scalar, seedUsers, USERS } from './undo-paths/harness.mjs';

const CANDIDATE = '20270423110000_msrp_staff_only_step1.sql';
const read = (file) => readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
const candidate = read(path.join(ROOT, 'supabase', 'migrations', CANDIDATE));
const reverseSql = read(path.join(ROOT, 'scripts', 'smoke', 'msrp-staff-only-step1-reverse.sql'));
const run = (sql, flags) => docker(['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', ...flags],
  { input: sql, allowFailure: true });
const reuse = process.env.UNDO_PATHS_REUSE === '1';

const OFFICE = id('0f1');
const INACTIVE_REP = id('0f2');
const ACTORS = { admin: USERS.admin, rep: USERS.rep, office: OFFICE, driver: USERS.driver, applicator: USERS.applicator, inactive_rep: INACTIVE_REP };
const STAFF = ['admin', 'rep', 'office'];
const NON_STAFF = ['driver', 'applicator', 'inactive_rep'];
const P1 = id('5e1'); const P2 = id('5e2'); const P3 = id('5e3');
const PRODUCTS = `ARRAY['${P1}','${P2}','${P3}']::uuid[]`;

const history = (uid) => {
  const out = attempt(uid, `SET LOCAL ROLE authenticated;
    SELECT coalesce(string_agg(field_name || ':' || coalesce(old_value, '-') || '>' || coalesce(new_value, '-'), ',' ORDER BY field_name, new_value), '')
      INTO v FROM public.product_change_history WHERE product_id = ANY(${PRODUCTS}) AND change_type = 'updated'; RESET ROLE;`);
  assert.ok(out.startsWith('ok|'), `history read failed: ${out}`);
  return out.slice(3);
};
const getMsrp = (uid, idsSql = PRODUCTS) => attempt(uid, `SET LOCAL ROLE authenticated; v := public.get_product_msrp(${idsSql})::text; RESET ROLE;`);
const createdRows = (uid) => attempt(uid, `SET LOCAL ROLE authenticated; SELECT count(*)::text INTO v FROM public.product_change_history
  WHERE product_id = ANY(${PRODUCTS}) AND field_name IS NULL; RESET ROLE;`);
const policyHash = () => scalar(`SELECT md5(string_agg(policyname||'|'||permissive||'|'||cmd||'|'||roles::text||'|'||coalesce(qual,''), E'\\n'
  ORDER BY policyname)) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'product_change_history';`);

try {
  if (!reuse) { buildContainer({ stopBefore: CANDIDATE }); seedUsers(); }
  assert.equal(scalar(`SELECT count(*) FROM supabase_migrations.schema_migrations WHERE version >= '${CANDIDATE.slice(0, 14)}';`), '0',
    'the database must stop before the candidate');
  if (reuse && scalar(`SELECT count(*) FROM public.profiles WHERE id = '${USERS.admin}';`) === '0') seedUsers();
  psql(`BEGIN; INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
      ('${OFFICE}', 'msrp-office@example.invalid', '{"full_name":"[MSRP] Office","role":"office"}'::jsonb),
      ('${INACTIVE_REP}', 'msrp-old-rep@example.invalid', '{"full_name":"[MSRP] Old Rep","role":"sales_rep"}'::jsonb) ON CONFLICT DO NOTHING;
    SET LOCAL session_replication_role = replica;
    INSERT INTO public.profiles (id, email, full_name, role, is_active) VALUES
      ('${OFFICE}', 'msrp-office@example.invalid', '[MSRP] Office', 'office', true),
      ('${INACTIVE_REP}', 'msrp-old-rep@example.invalid', '[MSRP] Old Rep', 'sales_rep', false)
      ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role, is_active = EXCLUDED.is_active; COMMIT;`);
  const r = docker(['exec', '-i', NAME, 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-1'], { allowFailure: true, input: `
    INSERT INTO public.products (id, product_name, sku, is_active, product_form, inventory_unit, msrp_cents) VALUES
      ('${P1}', '[MSRP] One', 'MSRP-1', true, 'liquid', 'Gal', 1500),
      ('${P2}', '[MSRP] Two', 'MSRP-2', true, 'liquid', 'Gal', NULL),
      ('${P3}', '[MSRP] Three', 'MSRP-3', true, 'dry', 'Lb', 0);` });
  assert.equal(r.status, 0, `product seed failed:\n${r.stderr}`);
  // History rows written by the real trigger, as an admin: one MSRP change and one SKU change.
  const h = attempt(USERS.admin, `UPDATE public.products SET msrp_cents = 1999 WHERE id = '${P1}';
    UPDATE public.products SET sku = 'MSRP-2b' WHERE id = '${P2}';`, { commit: true });
  assert.equal(h, 'ok|<null>', `history seed failed: ${h}`);
  assert.equal(scalar(`SELECT string_agg(role || ':' || is_active, ',' ORDER BY id) FROM public.profiles WHERE id IN ('${Object.values(ACTORS).join("','")}');`).split(',').length, 6);

  const EVERY = 'msrp_cents:1500>1999,sku:MSRP-2>MSRP-2b';
  const hashBefore = policyHash();
  for (const who of ['admin', 'rep', 'office', 'driver', 'applicator']) assert.equal(history(ACTORS[who]), EVERY, `${who} reads every history row before`);
  console.log(`BEFORE: admin, rep, office, driver and applicator all read "${EVERY}" (the MSRP leak)`);

  const applied = run(candidate, ['-1']);
  assert.equal(applied.status, 0, `apply failed:\n${applied.stdout}\n${applied.stderr}`);
  console.log('APPLY: ok');

  // Case 1 and 2: who reads MSRP through the function.
  for (const who of NON_STAFF) assert.match(getMsrp(ACTORS[who]), /Permission denied: requires admin, sales_rep or office role/, `${who} refused`);
  const anon = docker(['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-A', '-t'],
    { input: `BEGIN; SET LOCAL ROLE anon; SELECT public.get_product_msrp(${PRODUCTS}); ROLLBACK;`, allowFailure: true });
  assert.match(anon.stderr, /permission denied for function get_product_msrp/);
  const pv = (pid) => Number(scalar(`SELECT pricing_version FROM public.products WHERE id = '${pid}';`));
  const expected = JSON.stringify({ [P1]: { msrp_cents: 1999, inventory_unit: 'Gal', pricing_version: pv(P1) },
    [P2]: { msrp_cents: null, inventory_unit: 'Gal', pricing_version: pv(P2) }, [P3]: { msrp_cents: 0, inventory_unit: 'Lb', pricing_version: pv(P3) } });
  for (const who of STAFF) {
    const got = getMsrp(ACTORS[who]);
    assert.ok(got.startsWith('ok|'), `${who}: ${got}`);
    assert.deepEqual(JSON.parse(got.slice(3)), JSON.parse(expected), `${who} reads every MSRP`);
  }
  assert.match(getMsrp(USERS.admin, "ARRAY[]::uuid[]"), /PRODUCT_IDS_REQUIRED/);
  assert.match(getMsrp(USERS.admin, 'array_fill(gen_random_uuid(), ARRAY[5001])'), /PRODUCT_IDS_REQUIRED/);
  console.log(`CASE 1-2: driver, applicator, inactive rep and anon refused; admin, rep and office read ${expected}; 0 and 5001 ids refused`);

  // Case 3: history rows.
  for (const who of STAFF) assert.equal(history(ACTORS[who]), EVERY, `${who} still reads every history row`);
  for (const who of ['driver', 'applicator']) assert.equal(history(ACTORS[who]), 'sku:MSRP-2>MSRP-2b', `${who} reads no MSRP row`);
  assert.equal(history(INACTIVE_REP), '', 'an inactive user reads no history (unchanged)');
  console.log('CASE 3: staff read MSRP + SKU history; driver and applicator read only the SKU row; inactive user reads none');

  // Case 4: an MSRP change moves pricing_version once, so the app's existing version guard covers MSRP.
  const version = () => scalar(`SELECT pricing_version || '|' || coalesce(msrp_cents::text, 'null') FROM public.products WHERE id = '${P1}';`);
  const upd = (uid, set, where = '') => attempt(uid, `SET LOCAL ROLE authenticated;
    UPDATE public.products SET ${set} WHERE id = '${P1}' ${where}; GET DIAGNOSTICS n = ROW_COUNT; v := n::text; RESET ROLE;`, { commit: true });
  const [v0] = version().split('|').map(Number);
  const pricingHistory = () => scalar(`SELECT count(*) FROM public.cost_history WHERE product_id = '${P1}';`);
  const pricingHistoryBefore = pricingHistory();
  assert.equal(upd(USERS.admin, 'msrp_cents = 2500'), 'ok|1');
  assert.equal(version(), `${v0 + 1}|2500`, 'MSRP-only change: version +1');
  assert.equal(pricingHistory(), pricingHistoryBefore, 'an MSRP-only change writes no pricing (cost) history row');
  assert.equal(upd(USERS.admin, 'msrp_cents = 2500'), 'ok|1');
  assert.equal(version(), `${v0 + 1}|2500`, 'same MSRP again: version unchanged');
  assert.equal(upd(USERS.admin, "msrp_cents = 2600, internal_notes = 'msrp proof'"), 'ok|1');
  assert.equal(version(), `${v0 + 2}|2600`, 'MSRP + a watched field: version +1, not +2');
  assert.equal(upd(USERS.admin, "sku = 'MSRP-1b'"), 'ok|1');
  assert.equal(version(), `${v0 + 2}|2600`, 'an unwatched field alone: version unchanged (as before)');
  assert.equal(upd(USERS.admin, 'msrp_cents = NULL'), 'ok|1');
  assert.equal(version(), `${v0 + 3}|null`, 'clearing MSRP: version +1');
  // The page's save: a stale page (loaded before another admin's MSRP change) matches 0 rows and is told to reload.
  assert.equal(upd(USERS.admin, 'msrp_cents = 999', `AND pricing_version = ${v0 + 2}`), 'ok|0');
  assert.equal(version(), `${v0 + 3}|null`, 'the stale save changed nothing');
  assert.equal(upd(USERS.admin, 'msrp_cents = 999', `AND pricing_version = ${v0 + 3}`), 'ok|1');
  assert.equal(version(), `${v0 + 4}|999`);
  for (const who of ['rep', 'office', 'driver', 'applicator']) {
    assert.equal(upd(ACTORS[who], 'msrp_cents = 1'), 'ok|0', `${who} cannot change MSRP (admin-only row rule, unchanged)`);
  }
  assert.match(upd(USERS.admin, 'msrp_cents = 100000001'), /products_msrp_cents_range/);
  assert.equal(version(), `${v0 + 4}|999`, 'refused writes changed nothing');
  assert.match(upd(USERS.admin, `pricing_version = ${v0 + 9}`), /permission denied for table products|PRODUCT_PRICING_VERSION_MANAGED_BY_DATABASE/, 'a client still cannot set the version');
  // The Setup workbook writer (admin-only) also moves the version once for an MSRP change.
  const fp = scalar(`SELECT public._product_setup_fingerprint(p) FROM public.products p WHERE id = '${P1}';`);
  const setup = attempt(USERS.admin, `v := public._apply_product_setup_update(jsonb_build_array(jsonb_build_object(
    'product_id', '${P1}', 'setup_fingerprint', '${fp}', 'changes', jsonb_build_object('msrp_cents', 1234))), '${USERS.admin}', 'msrp-setup-key')::text;`, { commit: true });
  assert.match(setup, new RegExp(`"pricing_version_after": ${v0 + 5}, "pricing_version_before": ${v0 + 4}`), setup);
  assert.equal(version(), `${v0 + 5}|1234`);
  assert.equal(pricingHistory(), pricingHistoryBefore, 'no MSRP or notes change wrote pricing (cost) history');
  console.log(`CASE 4: no pricing history rows from MSRP changes; MSRP change, clear and Setup save move pricing_version once (${v0} -> ${v0 + 5}); same value or unwatched field alone do not; MSRP + watched field moves once; a stale version guard matches 0 rows; rep, office, driver, applicator update 0 rows; out-of-range and client-set version refused`);
  assert.equal(history(USERS.driver).includes('msrp_cents'), false, 'driver still sees no MSRP history after the new writes');
  assert.equal(createdRows(USERS.driver), createdRows(USERS.admin), 'driver sees every "created" row (null field name)');

  // Re-apply refused; the reverse restores the old rule and drops both functions.
  const again = run(candidate, ['-1']);
  assert.match(again.stderr, /MSRP_STAFF_ONLY_PREFLIGHT: an MSRP function already exists/);
  const reverse = run(reverseSql, []);
  assert.equal(reverse.status, 0, `reverse failed:\n${reverse.stderr}`);
  assert.equal(policyHash(), hashBefore, 'reverse restores the exact history rule');
  assert.equal(scalar("SELECT count(*) FROM pg_proc WHERE proname IN ('get_product_msrp', 'version_product_msrp');"), '0');
  assert.equal(scalar("SELECT count(*) FROM pg_trigger WHERE tgname = 'trigger_z_version_product_msrp';"), '0');
  const [vr] = version().split('|').map(Number);
  assert.equal(upd(USERS.admin, 'msrp_cents = 4321'), 'ok|1');
  assert.equal(version(), `${vr}|4321`, 'after the reverse an MSRP change no longer moves the version (as before)');
  assert.match(history(USERS.driver), /msrp_cents:1500>1999/, 'after the reverse a driver reads MSRP history again (as before)');
  console.log('RE-APPLY refused; REVERSE: old rule restored, function and trigger dropped, MSRP no longer versions');
  console.log('\nMSRP_STAFF_ONLY_STEP1_PROOF_PASS');
} finally {
  if (!reuse) removeContainer();
}
