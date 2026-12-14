#!/usr/bin/env node
/**
 * Real-schema proof for 20270423233000_office_reads_customer_prep_card.sql (Mason, 8 Dec: Office opens the Prep card).
 * Written first: on staging's schema an Office user is refused PURCHASE_INTELLIGENCE_ACCESS_DENIED by both reads the
 * card makes (get_customer_prep_card and get_customer_purchase_summary). This script asserts that before applying the file.
 *
 * Builds the production baseline plus every post-baseline migration before the file in a network-disabled PostgreSQL
 * container (scripts/smoke/undo-paths/harness.mjs), seeds admin, sales rep, driver, applicator, an office user (given the
 * role in Settings by the admin) and an inactive office user, one customer with a primary contact, a posted invoice and a
 * product line. Every case runs signed in as `authenticated`, as the screen's RPC calls do, in a rolled-back transaction.
 *   Before: admin and rep read both; driver, applicator, office and inactive office are refused.
 *   After:  office reads both, with the same payload shape as admin; no cost, margin or profit key anywhere in it;
 *           admin's payload is byte-identical to before; every other role's outcome is unchanged (driver, applicator,
 *           inactive office, and an office user whose role is changed away are still refused).
 *   Safety: autocommit apply refused; a second apply refused; a drifted body refused; owner, SECURITY DEFINER, STABLE,
 *           search_path and EXECUTE grants (authenticated, service_role) are kept.
 *
 * Run: node scripts/smoke/prove-office-prep-card-real-schema.mjs   (needs Docker; never touches live)
 * Prints OFFICE_PREP_CARD_PROOF_PASS on success. CRX_PROVER_KEEP_CONTAINER=1 keeps the container;
 * UNDO_PATHS_CONTAINER=crx-undo-paths-<x> OFFICE_PREP_CARD_REUSE=1 reuses one built up to (not including) the file.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { buildContainer, removeContainer, seedUsers, attempt, asUser, signIn, id, USERS, ROOT, NAME, docker, psql, scalar, applyAsOneMessage } from './undo-paths/harness.mjs';

const CANDIDATE = '20270423233000_office_reads_customer_prep_card.sql';
const FILE = path.join(ROOT, 'supabase', 'migrations', CANDIDATE);
const REVERSE = path.join(ROOT, 'scripts', 'smoke', 'office-prep-card-reverse.sql');
const lf = (f) => readFileSync(f, 'utf8').replaceAll('\r\n', '\n');
const run = (sql, flags = []) => docker(['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', ...flags, '-f', '-'], { input: sql, allowFailure: true });
// Plain psql: no ON_ERROR_STOP and no -1, so a statement that errors does not stop the ones after it (the way it could be run by hand).
const runPlain = (sql) => docker(['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-f', '-'], { input: sql, allowFailure: true });
const RUN = randomUUID().slice(0, 8);
const { admin: ADMIN, rep: REP, driver: DRIVER, applicator: APPLICATOR } = USERS;
const OFFICE = id('c1a1'); const OFFICE_OFF = id('c1a2'); const OFFICE_GONE = id('c1a3');
const C = randomUUID(); const P = randomUUID(); const P2 = randomUUID(); const INV = randomUUID();
const SIGS = ['public.get_customer_prep_card(uuid)', 'public.get_customer_purchase_summary(uuid,text)'];
const DENIED = /PURCHASE_INTELLIGENCE_ACCESS_DENIED/;
// The pins in the file (old definitions and is_office), used to fake a stale helper.
const PINS = Object.fromEntries(['oldCard', 'oldSumm', 'isOffice'].map((k, i) => [k, [...readFileSync(FILE, 'utf8').matchAll(/IS DISTINCT FROM '([0-9a-f]{32})'/g)].map((m) => m[1])[[0, 1, 2][i]]]));

function seedAll() {
  psql(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
    ('${OFFICE}', 'pc-office@example.invalid', '{"full_name":"[PC] Office","role":"driver"}'::jsonb),
    ('${OFFICE_OFF}', 'pc-office-off@example.invalid', '{"full_name":"[PC] Office off","role":"driver"}'::jsonb),
    ('${OFFICE_GONE}', 'pc-office-gone@example.invalid', '{"full_name":"[PC] Office gone","role":"driver"}'::jsonb) ON CONFLICT DO NOTHING;`);
  for (const [u, k] of [[OFFICE, 'a'], [OFFICE_OFF, 'b'], [OFFICE_GONE, 'c']]) {
    const role = attempt(ADMIN, asUser(`v := public.admin_update_profile('${u}', 'office', NULL, NULL, NULL, NULL, 'pc-role-${k}-${RUN}')::text;`), { commit: true });
    assert.match(role, /^ok\|.*"success" ?: ?true/, `the admin assigns the office role: ${role}`);
  }
  psql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE public.profiles SET is_active = false WHERE id = '${OFFICE_OFF}'; COMMIT;`, { user: 'supabase_admin' });
  psql(`BEGIN; SET LOCAL session_replication_role = replica;
    -- The rep is on the customer's commission split, so M14's rule (a rep sees open_ar_cents only on an own customer) shows it.
    INSERT INTO public.customers (id, farm_name, is_active, assigned_sales_rep, credit_limit_cents, default_commission_split) VALUES ('${C}', '[PC] Farm ${RUN}', true, '${REP}', 500000,
      jsonb_build_object('splits', jsonb_build_array(jsonb_build_object('recipient_user_id', '${REP}', 'percent', 100))));
    INSERT INTO public.customer_contacts (customer_id, name, is_primary, is_active, phone_display, phone_e164) VALUES ('${C}', '[PC] Contact', true, true, '(555) 010-0000', '+15550100000');
    INSERT INTO public.products (id, product_name, product_form, inventory_unit, is_active) VALUES ('${P}', '[PC] Product ${RUN}', 'liquid', 'Gal', true);
    INSERT INTO public.invoices (id, invoice_number, customer_id, invoice_type, status, invoice_date, total_amount_cents, season, created_by, salesman_id, posted_at)
      VALUES ('${INV}', 'PC-${RUN}', '${C}', 'chemical_sale', 'posted', current_date, 123400, public.current_season(), '${ADMIN}', '${REP}', now());
    INSERT INTO public.products (id, product_name, product_form, inventory_unit, is_active) VALUES ('${P2}', '[PC] Single unit ${RUN}', 'liquid', 'Gal', true);
    -- P is invoiced in two units (no unit, and Lb): its summed quantity must not mix them. P2 is in one unit: summed as before.
    INSERT INTO public.invoice_items (invoice_id, product_id, description, quantity, unit_price_cents, extended_cents, rate_unit)
      VALUES ('${INV}', '${P}', '[PC] line', 2, 61700, 123400, NULL), ('${INV}', '${P}', '[PC] line lb', 3, 0, 0, 'Lb'),
             ('${INV}', '${P2}', '[PC] single', 4, 250, 1000, 'Gal');
    -- A rep's unsent draft quote: Office cannot read quotes, so its open-quote count is null (Taha, 10 Dec; Sol r4 HIGH).
    INSERT INTO public.quotes (quote_number, customer_id, created_by, salesman_id, status) VALUES ('PC-Q-${RUN}', '${C}', '${REP}', '${REP}', 'draft');
    -- Verified facts: one with text, one with only a structured value (the table allows text OR json, never both).
    INSERT INTO public.customer_facts (customer_id, category, fact_key, value_text, status, reviewed_by, reviewed_at)
      VALUES ('${C}', 'communication', 'prefers_text', 'Prefers texts', 'verified', '${ADMIN}', now() - interval '2 minutes');
    INSERT INTO public.customer_facts (customer_id, category, fact_key, value_json, status, reviewed_by, reviewed_at)
      VALUES ('${C}', 'agronomy', 'program_notes', '{"margin_cents": 4200, "note": "JSON-ONLY-MARKER"}'::jsonb, 'verified', '${ADMIN}', now() - interval '1 minute');
    COMMIT;`, { user: 'supabase_admin' });
}

const ACTORS = [['admin', ADMIN], ['rep', REP], ['driver', DRIVER], ['applicator', APPLICATOR], ['office', OFFICE], ['office_inactive', OFFICE_OFF]];
const READS = {
  card: (a) => `${signIn(a)} BEGIN ${asUser(`r := public.get_customer_prep_card('${C}');`)} v := 'ok ' || r::text; EXCEPTION WHEN OTHERS THEN v := 'refused ' || SQLERRM; END;`,
  summary: (a) => `${signIn(a)} BEGIN ${asUser(`r := public.get_customer_purchase_summary('${C}', NULL);`)} v := 'ok ' || r::text; EXCEPTION WHEN OTHERS THEN v := 'refused ' || SQLERRM; END;`,
};
function probeAll(label) {
  const out = {};
  for (const [name, body] of Object.entries(READS)) {
    for (const [who, uid] of ACTORS) {
      const res = attempt(uid, body(uid));
      assert.match(res, /^ok\|/, `${label} ${name}/${who}: probe itself failed: ${res}`);
      out[`${name}/${who}`] = res.slice(3);
    }
  }
  console.log(`[${label}]`);
  for (const [k, v] of Object.entries(out)) console.log(`  ${k.padEnd(24)} ${v.slice(0, 90)}`);
  return out;
}
const allowed = (s) => s.startsWith('ok ');
const refusedByRole = (s) => s.startsWith('refused ') && DENIED.test(s);
function expect(out, officeAllowed, label) {
  const bad = [];
  for (const name of Object.keys(READS)) {
    for (const who of ['admin', 'rep']) if (!allowed(out[`${name}/${who}`])) bad.push(`${name}/${who}: expected a read, got ${out[`${name}/${who}`].slice(0, 100)}`);
    for (const who of ['driver', 'applicator', 'office_inactive']) if (!refusedByRole(out[`${name}/${who}`])) bad.push(`${name}/${who}: expected PURCHASE_INTELLIGENCE_ACCESS_DENIED, got ${out[`${name}/${who}`].slice(0, 100)}`);
    const o = out[`${name}/office`];
    if (officeAllowed ? !allowed(o) : !refusedByRole(o)) bad.push(`${name}/office: expected ${officeAllowed ? 'a read' : 'PURCHASE_INTELLIGENCE_ACCESS_DENIED'}, got ${o.slice(0, 100)}`);
  }
  assert.deepEqual(bad, [], `${label}:\n  ${bad.join('\n  ')}`);
}
const payload = (s) => JSON.parse(s.slice(3));
const keys = (v) => (v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [k, ...keys(x)]) : []);
const meta = () => SIGS.map((s) => scalar(`SELECT p.prosecdef::text || '|' || p.provolatile::text || '|' || p.proowner::regrole::text || '|' || COALESCE(array_to_string(p.proconfig, ','), '') || '|'
  || COALESCE((SELECT string_agg(a.grantee::regrole::text || ':' || a.privilege_type, ',' ORDER BY a.grantee::regrole::text) FROM aclexplode(p.proacl) a), '') FROM pg_proc p WHERE p.oid = '${s}'::regprocedure;`));
const bodyMd5 = () => SIGS.map((s) => scalar(`SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = '${s}'::regprocedure;`));

const reuse = process.env.OFFICE_PREP_CARD_REUSE === '1';
if (reuse && !/^crx-undo-paths-/.test(process.env.UNDO_PATHS_CONTAINER || '')) {
  throw new Error('OFFICE_PREP_CARD_REUSE needs UNDO_PATHS_CONTAINER naming a throwaway proof container (crx-undo-paths-*)');
}

async function main() {
  if (!reuse) { buildContainer({ stopBefore: CANDIDATE }); seedUsers(); }
  seedAll();
  const bodiesBefore = bodyMd5(); const metaBefore = meta();

  const before = probeAll('Before');
  expect(before, false, 'before the change (Office must be refused)');
  const adminCard = before['card/admin']; const adminSummary = before['summary/admin'];
  console.log('[before] reproduced: Office is refused by both reads the Prep card makes');

  // Any drift must be refused with nothing changed, even under plain psql (no ON_ERROR_STOP, no -1: the later statements must
  // not run once a check fails): a setting on either function, the one setting a lock must never hide (search_path), the helper
  // both reads trust (is_office), the owner's EXECUTE (a lock must not put it back), an extra overload, and the role list.
  const roleDef = scalar("SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'profiles_role_check';");
  for (const [what, drift, undo] of [
    ['a setting on the card', `ALTER FUNCTION ${SIGS[0]} SET work_mem = '64kB';`, `ALTER FUNCTION ${SIGS[0]} RESET work_mem;`],
    ['search_path on the summary', `ALTER FUNCTION ${SIGS[1]} SET search_path = pg_catalog, public, pg_temp;`, `ALTER FUNCTION ${SIGS[1]} SET search_path = public, pg_temp;`],
    ['is_office()', `ALTER FUNCTION public.is_office() SET work_mem = '64kB';`, `ALTER FUNCTION public.is_office() RESET work_mem;`],
    ['the owner EXECUTE on the summary', `REVOKE EXECUTE ON FUNCTION ${SIGS[1]} FROM postgres;`, `GRANT EXECUTE ON FUNCTION ${SIGS[1]} TO postgres;`],
    ['an extra summary overload', `CREATE FUNCTION public.get_customer_purchase_summary(p_customer_id uuid) RETURNS jsonb LANGUAGE sql AS $f$ SELECT '{}'::jsonb $f$;`, 'DROP FUNCTION public.get_customer_purchase_summary(uuid);'],
    ['the role list (office rejected)', `ALTER TABLE public.profiles DROP CONSTRAINT profiles_role_check; ALTER TABLE public.profiles ADD CONSTRAINT profiles_role_check CHECK (role <> 'office') NOT VALID;`, `ALTER TABLE public.profiles DROP CONSTRAINT profiles_role_check; ALTER TABLE public.profiles ADD CONSTRAINT profiles_role_check ${roleDef};`],
  ]) {
    assert.equal(run(drift).status, 0, `drift setup: ${what}`);
    const refused = runPlain(lf(FILE));
    assert.match(refused.stderr, /OFFICE_PREP_CARD_PREFLIGHT: /, `drift in ${what} names the preflight:\n${refused.stderr}`);
    assert.deepEqual(bodyMd5(), bodiesBefore, `a refused apply (${what}) changes nothing`);
    assert.equal(run(undo).status, 0, `drift undo: ${what}`);
    assert.deepEqual(meta(), metaBefore, `undo restored ${what}`);
  }

  // A same-named temp helper already in the session (different parameter name, so CREATE OR REPLACE cannot replace it)
  // that answers with the old pins must not be the one the checks use.
  assert.equal(run(`ALTER FUNCTION ${SIGS[0]} SET work_mem = '64kB';`).status, 0);
  const stale = runPlain(`CREATE FUNCTION pg_temp.office_prep_card_fingerprint(other text) RETURNS text LANGUAGE sql AS $s$ SELECT CASE other
      WHEN '${SIGS[0]}' THEN '${PINS.oldCard}' WHEN '${SIGS[1]}' THEN '${PINS.oldSumm}' ELSE '${PINS.isOffice}' END $s$;\n${lf(FILE)}`);
  assert.match(stale.stderr, /OFFICE_PREP_CARD_PREFLIGHT: /, `a stale helper must not decide:\n${stale.stderr}`);
  assert.deepEqual(bodyMd5(), bodiesBefore, 'a stale helper cannot make a drifted apply go through');
  assert.equal(run(`ALTER FUNCTION ${SIGS[0]} RESET work_mem;`).status, 0);

  const applied = applyAsOneMessage(FILE, { allowFailure: true });
  assert.equal(applied.status, 0, `the file must apply:\n${applied.stderr}`);
  const second = applyAsOneMessage(FILE, { allowFailure: true });
  assert.notEqual(second.status, 0, 'a second apply must refuse');
  assert.match(second.stderr, /OFFICE_PREP_CARD_PREFLIGHT: /, 'second apply names the preflight');
  const bodiesAfter = bodyMd5();
  assert.notEqual(bodiesAfter[0], bodiesBefore[0], 'the card body changed');
  assert.notEqual(bodiesAfter[1], bodiesBefore[1], 'the summary body changed');
  assert.deepEqual(meta(), metaBefore, 'owner, SECURITY DEFINER, volatility, search_path and grants are kept');

  const after = probeAll('After');
  expect(after, true, 'after the change');
  assert.equal(after['card/admin'], adminCard, 'admin card payload is unchanged');
  // The one intended change for admin: total_qty is NULL for the product invoiced in two units (it summed 5 before).
  const unmixed = payload(adminSummary); for (const t of unmixed.top_products) if (t.product_name === `[PC] Product ${RUN}`) t.total_qty = null;
  assert.deepEqual(payload(after['summary/admin']), unmixed, 'admin summary is unchanged except the mixed-unit total_qty');
  assert.deepEqual(payload(after['summary/rep']), unmixed, 'a sales rep summary is unchanged except the mixed-unit total_qty');
  for (const k of Object.keys(after)) if (!k.endsWith('/office') && !k.startsWith('summary/admin') && !k.startsWith('summary/rep')) assert.equal(after[k].replace(/\s+/g, ' '), before[k].replace(/\s+/g, ' '), `${k} unchanged`);

  const card = payload(after['card/office']); const summary = payload(after['summary/office']);
  assert.equal(card.farm_name, `[PC] Farm ${RUN}`);
  // Office is not a sales rep: M14's own-customer rule (open_ar_cents null off the commission split) does not apply to it.
  assert.equal(card.balance_credit.open_ar_cents, 123400);
  assert.equal(card.balance_credit.credit_limit_cents, 500000);
  assert.equal(card.contacts[0].name, '[PC] Contact');
  assert.deepEqual(summary.top_products.map((p) => [p.product_name, p.total_revenue_cents, p.total_qty === null ? null : Number(p.total_qty)]),
    [[`[PC] Product ${RUN}`, 123400, null], [`[PC] Single unit ${RUN}`, 1000, 4]], 'top products by revenue; a mixed-unit quantity is NULL, a single-unit one is summed');
  // Taha, 9 Dec: Office gets a fact's text, never its structured value_json. Admin and rep keep both.
  const adminFacts = payload(after['card/admin']).top_verified_facts;
  assert.deepEqual(adminFacts.map((f) => f.fact_key).sort(), ['prefers_text', 'program_notes'], 'admin sees both verified facts');
  assert.deepEqual(adminFacts.find((f) => f.fact_key === 'program_notes').value_json, { margin_cents: 4200, note: 'JSON-ONLY-MARKER' }, 'admin sees the structured value');
  assert.deepEqual(payload(after['card/rep']), payload(after['card/admin']), 'a sales rep still reads exactly what admin reads');
  assert.deepEqual(card.top_verified_facts, [{ category: 'communication', fact_key: 'prefers_text', value_text: 'Prefers texts', value_json: null }], 'Office sees the text fact only, with no value_json');
  assert.doesNotMatch(after['card/office'], /margin_cents|JSON-ONLY-MARKER|4200/, 'no part of the structured value reaches Office');
  // Taha, 10 Dec (Sol r4 HIGH): Office cannot read quotes, so its open-quote count is null; admin and rep still count the draft.
  assert.equal(card.open_workflow_counts.quotes, null, 'Office gets no open-quote count');
  assert.equal(Number(payload(after['card/admin']).open_workflow_counts.quotes), 1, 'admin still counts the draft quote');
  assert.equal(Number(payload(after['card/rep']).open_workflow_counts.quotes), 1, 'a sales rep still counts the draft quote');
  const adminForOffice = payload(after['card/admin']);
  adminForOffice.open_workflow_counts.quotes = null;
  adminForOffice.top_verified_facts = adminForOffice.top_verified_facts.filter((f) => f.value_text !== null);
  assert.deepEqual(card, adminForOffice, 'otherwise Office reads exactly what admin reads (card)');
  assert.deepEqual(summary, payload(after['summary/admin']), 'Office reads exactly what admin reads (summary, incl. total_invoiced_cents)');
  assert.deepEqual(card.top_products_by_quantity.map((p) => [p.product_name, p.unit, Number(p.total_quantity)]).sort(),
    [[`[PC] Product ${RUN}`, null, 2], [`[PC] Product ${RUN}`, 'Lb', 3], [`[PC] Single unit ${RUN}`, 'Gal', 4]], 'the card still lists quantities per product and unit');
  const leak = [...keys(card), ...keys(summary)].filter((k) => /cost|margin|profit/i.test(k));
  assert.deepEqual(leak, [], `no cost, margin or profit key: ${leak.join(',')}`);

  // p_season: Office may ask for another season, exactly as admin can (documented; the card sends none).
  const season = (u) => attempt(u, `${signIn(u)} BEGIN ${asUser(`r := public.get_customer_purchase_summary('${C}', '2020');`)} v := 'ok ' || r::text; EXCEPTION WHEN OTHERS THEN v := 'refused ' || SQLERRM; END;`);
  assert.equal(season(OFFICE), season(ADMIN), 'Office gets the same answer for another season as admin');
  assert.match(season(OFFICE), /^ok\|ok /, 'Office may ask for another season');
  assert.match(season(DRIVER), /^ok\|refused .*PURCHASE_INTELLIGENCE_ACCESS_DENIED/, 'a driver is still refused for another season');

  // Role change takes effect at once: an office user moved to driver is refused again.
  const moved = attempt(ADMIN, asUser(`v := public.admin_update_profile('${OFFICE_GONE}', 'driver', NULL, NULL, NULL, NULL, 'pc-role-gone-${RUN}')::text;`), { commit: true });
  assert.match(moved, /^ok\|.*"success" ?: ?true/, `the admin moves the role: ${moved}`);
  assert.match(attempt(OFFICE_GONE, READS.card(OFFICE_GONE)), /^ok\|refused .*PURCHASE_INTELLIGENCE_ACCESS_DENIED/, 'a former office user is refused');
  assert.match(attempt(OFFICE_GONE, READS.summary(OFFICE_GONE)), /^ok\|refused .*PURCHASE_INTELLIGENCE_ACCESS_DENIED/, 'a former office user is refused (summary)');

  // Rollback script: the forward file's definitions are its preflight, M14's (20270420180000) its postflight.
  // ... and must not be blocked by an unrelated change to the role list.
  assert.equal(run(`ALTER TABLE public.profiles DROP CONSTRAINT profiles_role_check; ALTER TABLE public.profiles ADD CONSTRAINT profiles_role_check CHECK (role IN ('admin','sales_rep','driver','applicator','entity_recipient','office','auditor')) NOT VALID;`).status, 0);
  const reversed = applyAsOneMessage(REVERSE, { allowFailure: true });
  assert.equal(reversed.status, 0, `the rollback must apply:\n${reversed.stderr}`);
  assert.equal(run(`ALTER TABLE public.profiles DROP CONSTRAINT profiles_role_check; ALTER TABLE public.profiles ADD CONSTRAINT profiles_role_check ${roleDef};`).status, 0);
  assert.deepEqual(bodyMd5(), bodiesBefore, 'the rollback restores both bodies');
  assert.deepEqual(meta(), metaBefore, 'the rollback keeps owner, grants and settings');
  expect(probeAll('Rolled back'), false, 'after the rollback (Office refused again)');
  const again = applyAsOneMessage(REVERSE, { allowFailure: true });
  assert.notEqual(again.status, 0, 'a second rollback must refuse');
  assert.match(again.stderr, /OFFICE_PREP_CARD_REVERSE_PREFLIGHT: /, 'second rollback names its preflight');

  // The forward file also applies, atomically, under plain autocommit psql (no -1, no ON_ERROR_STOP).
  const plain = runPlain(lf(FILE));
  assert.doesNotMatch(plain.stderr, /ERROR/, `plain psql apply:\n${plain.stderr}`);
  assert.deepEqual(bodyMd5(), bodiesAfter, 'plain psql applies exactly the same bodies');
  expect(probeAll('Re-applied'), true, 'after re-applying the forward file');
  console.log('OFFICE_PREP_CARD_PROOF_PASS');
}

try { await main(); } finally { if (process.env.CRX_PROVER_KEEP_CONTAINER !== '1' && !reuse) removeContainer(); }
