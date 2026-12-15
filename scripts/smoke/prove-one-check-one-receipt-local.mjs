#!/usr/bin/env node
/**
 * Acceptance proof for issue #3559 item 1, "one check, one receipt"
 * (docs/plans/2026-12-13-one-check-one-receipt-CONTRACT.md, section 5).
 *
 * Runs against THIS checkout's private test copy only (target checks as in prove-cancel-order-with-notice-local.mjs),
 * with invented farms, as real signed-in callers (role authenticated, auth.uid() set). Start the copy first:
 *   node scripts/local-app/walkthrough.mjs start     (stop it afterwards: ... walkthrough.mjs stop)
 * Run: node scripts/smoke/prove-one-check-one-receipt-local.mjs
 *
 * RED cases fail on today's database (the second receipt of one check saves); CONTROL cases pass before and after.
 * Prints ONE_CHECK_ONE_RECEIPT_PROOF_PASS only when every case passes; exits 1 otherwise.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const lanePath = process.platform === 'win32' ? root.toLowerCase() : root;
process.env.CRX_LOCAL_APP_PROFILE = 'screen-walk';
process.env.CRX_LOCAL_APP_LANE = createHash('sha256').update(lanePath).digest('hex').slice(0, 8);
const target = await import('../local-app/target.mjs');
const { localSql, startLocalSql } = await import('../local-app/e2e/local-db.ts');
target.assertCleanEnvironment();
const stateFile = resolve(root, 'scripts/local-app', target.STATE_FOLDER, 'local.env');
const state = Object.fromEntries(readFileSync(stateFile, 'utf8').split(/\r?\n/)
  .filter((line) => line.includes('=') && !line.startsWith('#')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
target.assertLocalState(state);

const q = (v) => (v === null || v === undefined ? 'NULL' : `'${String(v).replaceAll("'", "''")}'`);
const tag = randomUUID().slice(0, 6);
const today = localSql("SELECT (now() AT TIME ZONE 'America/Chicago')::date");

// ---- actors: the local admin, plus an office user and a sales rep made once for this proof -------------------------
const admin = localSql(`SELECT id FROM public.profiles WHERE email = ${q(state.LOCAL_TEST_EMAIL)} AND role = 'admin'`);
assert.match(admin, /^[0-9a-f-]{36}$/, 'local admin not found');
function actorFor(role, emailName) {
  const email = `${emailName}@fixture.example.test`;
  const existing = localSql(`SELECT id FROM public.profiles WHERE email = ${q(email)}`);
  if (existing) return existing;
  const id = randomUUID();
  localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    INSERT INTO auth.users (id, email) VALUES (${q(id)}, ${q(email)});
    INSERT INTO public.profiles (id, email, full_name, role, is_active)
      VALUES (${q(id)}, ${q(email)}, ${q('Invented One Check ' + role)}, ${q(role)}, true);
    COMMIT;`);
  return id;
}
const office = actorFor('office', 'one-check-office');
const rep = actorFor('sales_rep', 'one-check-rep');

// ---- database helpers ---------------------------------------------------------------------------------------------
const asUser = (uid, body, end = 'COMMIT') => `BEGIN;
  SET LOCAL "request.jwt.claim.sub" TO ${q(uid)};
  SET LOCAL "request.jwt.claims" TO ${q(JSON.stringify({ sub: uid, role: 'authenticated' }))};
  SET LOCAL ROLE authenticated;
  ${body}
  ${end};`;
/** Runs SQL as a signed-in user. Returns { ok, out } or { ok: false, err } (the database's message). */
function call(uid, body) {
  try { return { ok: true, out: localSql(asUser(uid, body)) }; } catch (e) {
    return { ok: false, err: String(e.stderr ?? e.message ?? e) };
  }
}
function newFarm(label, owed = 0) {
  const id = randomUUID();
  localSql(`INSERT INTO public.customers (id, farm_name, is_active) VALUES (${q(id)}, ${q(`Invented One Check ${label} ${tag}`)}, true)`);
  let invoice = null;
  if (owed > 0) {
    const r = call(admin, `SELECT public.record_opening_balance(${q(id)}, 'owed', ${owed}, ${q(today)}, NULL, 'Invented account proof', ${q(randomUUID())});`);
    assert(r.ok, `opening balance failed: ${r.err}`);
    invoice = JSON.parse(r.out).invoice_id;
  }
  return { id, invoice };
}
function paySql(farm, o) {
  const args = [
    `p_customer_id => ${q(farm.id)}`, `p_total_cents => ${o.total}`, `p_payment_method => ${q(o.method ?? 'check')}`,
    `p_reference_number => ${q(o.ref ?? null)}`, `p_check_number => ${q(o.check ?? null)}`,
    `p_allocations => ${q(JSON.stringify(o.allocations ?? []))}::jsonb`, `p_idempotency_key => ${q(o.key === undefined ? randomUUID() : o.key)}`,
  ];
  if (o.date) args.push(`p_payment_date => ${q(o.date)}`);
  if (o.expected) args.push(`p_expected_open_invoices => ${q(JSON.stringify(o.expected))}::jsonb`);
  if (o.token !== undefined) args.push(`p_confirm_duplicate_token => ${q(o.token)}`);
  return `SELECT public.allocate_payment(${args.join(', ')});`;
}
function prepaySql(farm, o) {
  const splits = o.splits ?? [o.total];
  const args = [
    `p_customer_id => ${q(farm.id)}`, `p_reference_number => ${q(o.ref)}`, `p_performed_by => auth.uid()`,
    `p_splits => ${q(JSON.stringify(splits.map((cents, i) => ({ label: `Bucket ${i + 1}`, amount_cents: cents }))))}::jsonb`,
    `p_expected_total_cents => ${splits.reduce((a, b) => a + b, 0)}`, `p_idempotency_key => ${q(o.key ?? randomUUID())}`,
  ];
  if (o.token !== undefined) args.push(`p_confirm_duplicate_token => ${q(o.token)}`);
  return `SELECT public.create_prepay_check_splits(${args.join(', ')});`;
}
const pay = (uid, farm, o) => call(uid, paySql(farm, o));
const prepay = (uid, farm, o) => call(uid, prepaySql(farm, o));
/** [active payment receipts, standalone prepay check credits] for the farm. */
const counts = (farm) => JSON.parse(localSql(`SELECT jsonb_build_array(
  (SELECT count(*) FROM public.allocation_sets WHERE customer_id = ${q(farm.id)} AND entity_type = 'payment' AND is_active),
  (SELECT count(*) FROM public.prepay_credits WHERE customer_id = ${q(farm.id)} AND source_type = 'check'))`));
const refused = (r) => !r.ok && /DUPLICATE_CHECK_RECEIPT/.test(r.err);
const okResult = (r, what) => assert(r.ok, `${what} should have saved but was refused: ${r.err}`);
const mustRefuse = (r, what) => {
  assert(r.ok === false, `${what} was NOT refused: a second receipt of the same check was saved`);
  assert(refused(r), `${what} was refused for the wrong reason: ${r.err.trim().slice(0, 300)}`);
  return r;
};
/** The warning carries a token naming the receipts the person reviewed; Record Anyway sends it back. */
const tokenOf = (r) => { const m = /match_token"?\s*:\s*"([0-9a-f]{16,})"/.exec(r.err); assert(m, `refusal carried no match_token: ${r.err.slice(0, 300)}`); return m[1]; };
const jsonOf = (r) => JSON.parse(r.out);
const detailOf = (r) => { const m = /DETAIL:\s+(\{.*\})/.exec(r.err); assert(m, `refusal carried no JSON DETAIL: ${r.err.slice(0, 300)}`); return JSON.parse(m[1]); };
/** Direct fixture edits as the database owner with triggers off (invented farms only). */
const asSuper = (sql) => localSql(`BEGIN; SET LOCAL session_replication_role = replica; ${sql} COMMIT;`);
const overrides = (farm) => Number(localSql(`SELECT count(*) FROM public.activity_feed WHERE event_type = 'duplicate_check_recorded_anyway' AND customer_id = ${q(farm.id)}`));
const hex = (s) => Buffer.from(s, 'utf8').toString('hex');
const sqlNorm = (s) => localSql(`SELECT public._normalize_check_ref_20261213(convert_from(decode('${hex(s)}', 'hex'), 'UTF8'))`);
/** The retired TypeScript rule (src/lib/paymentDuplicate.ts before this change). */
const tsNorm = (s) => s.normalize('NFC').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();

// ---- cases ---------------------------------------------------------------------------------------------------------
const cases = [];
const red = (id, name, fn) => cases.push({ id, name, kind: 'RED', fn });
const control = (id, name, fn) => cases.push({ id, name, kind: 'CONTROL', fn });
const REF = '78251';

red('P1', 'payment first, then the same check in Prepay Credits: prepay refused, nothing written', () => {
  const farm = newFarm('P1', 50000);
  okResult(pay(admin, farm, { total: 10001, ref: REF, allocations: [{ invoice_id: farm.invoice, amount_cents: 10001 }] }), 'payment');
  mustRefuse(prepay(admin, farm, { ref: REF, total: 10001 }), 'prepay of the same check');
  assert.deepEqual(counts(farm), [1, 0]);
});
red('P2', 'prepay first, then the same check in Record Payment: payment refused, nothing written', () => {
  const farm = newFarm('P2', 50000);
  okResult(prepay(admin, farm, { ref: REF, total: 10001 }), 'prepay');
  mustRefuse(pay(admin, farm, { total: 10001, ref: REF, allocations: [{ invoice_id: farm.invoice, amount_cents: 10001 }] }), 'payment of the same check');
  assert.deepEqual(counts(farm), [0, 1]);
});

/** Starts a held-open first save and a second save 1.5 s later; returns both outcomes. */
async function race(first, second, { rollbackFirst = false } = {}) {
  const run = (sql) => {
    const child = startLocalSql();
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const done = new Promise((res) => child.on('close', (code) => res({ code, out, err, t1: Date.now() })));
    child.stdin.end(sql);
    return { done, t0: Date.now() };
  };
  const a = run(asUser(first.uid, `${first.sql}\n SELECT pg_sleep(4);`, rollbackFirst ? 'ROLLBACK' : 'COMMIT'));
  await new Promise((r) => setTimeout(r, 1500));
  const b = run(asUser(second.uid, second.sql));
  const [ra, rb] = await Promise.all([a.done, b.done]);
  return { a: { ...ra, ms: ra.t1 - a.t0 }, b: { ...rb, ms: rb.t1 - b.t0 } };
}
red('P3a', 'two sessions at once, payment held open while a prepay of the same check starts: second waits, then is refused', async () => {
  const farm = newFarm('P3a');
  const r = await race({ uid: admin, sql: paySql(farm, { total: 10001, ref: REF }) }, { uid: admin, sql: prepaySql(farm, { ref: REF, total: 10001 }) });
  assert.equal(r.a.code, 0, `first save failed: ${r.a.err}`);
  assert.notEqual(r.b.code, 0, 'the second save ran at the same time and was NOT refused');
  assert(/DUPLICATE_CHECK_RECEIPT/.test(r.b.err), `second save refused for the wrong reason: ${r.b.err.slice(0, 300)}`);
  assert(r.b.ms > 2000, `second save did not wait for the first (took ${r.b.ms} ms)`);
  assert.deepEqual(counts(farm), [1, 0]);
});
red('P3b', 'two sessions at once, both Record Payment of the same check: second waits, then is refused', async () => {
  const farm = newFarm('P3b');
  const r = await race({ uid: admin, sql: paySql(farm, { total: 10001, ref: REF }) }, { uid: office, sql: paySql(farm, { total: 10001, ref: `#${REF}` }) });
  assert.equal(r.a.code, 0, `first save failed: ${r.a.err}`);
  assert.notEqual(r.b.code, 0, 'the second payment ran at the same time and was NOT refused');
  assert(/DUPLICATE_CHECK_RECEIPT/.test(r.b.err), `second payment refused for the wrong reason: ${r.b.err.slice(0, 300)}`);
  assert.deepEqual(counts(farm), [1, 0]);
});

red('P4a', 'refused payment, then the same key with Record Anyway (office) saves, and the override is logged', () => {
  const farm = newFarm('P4a');
  okResult(prepay(admin, farm, { ref: REF, total: 10001 }), 'first receipt');
  const key = randomUUID();
  const warn = mustRefuse(pay(office, farm, { total: 10001, ref: REF, key }), 'payment');
  const r = pay(office, farm, { total: 10001, ref: REF, key, token: tokenOf(warn) });
  okResult(r, 'Record Anyway payment');
  assert.deepEqual(counts(farm), [1, 1]);
  const setId = jsonOf(r).allocation_set_id;
  assert.equal(localSql(`SELECT count(*) FROM public.activity_feed WHERE event_type = 'duplicate_check_recorded_anyway' AND customer_id = ${q(farm.id)} AND performed_by = ${q(office)}`), '1');
  assert.equal(localSql(`SELECT (new_values->>'duplicate_check_override') FROM public.financial_audit_log WHERE entity_id = ${q(setId)} AND operation_type = 'payment_allocated'`), 'true');
});
red('P4b', 'refused prepay check, then the same key with Record Anyway (admin) saves, and the override is logged', () => {
  const farm = newFarm('P4b');
  okResult(pay(admin, farm, { total: 10001, ref: REF }), 'first receipt');
  const key = randomUUID();
  const warn = mustRefuse(prepay(admin, farm, { ref: REF, total: 10001, key }), 'prepay');
  okResult(prepay(admin, farm, { ref: REF, total: 10001, key, token: tokenOf(warn) }), 'Record Anyway prepay');
  assert.equal(counts(farm)[1], 1);
  assert.equal(localSql(`SELECT count(*) FROM public.activity_feed WHERE event_type = 'duplicate_check_recorded_anyway' AND customer_id = ${q(farm.id)}`), '1');
});
red('P4c', 'a sales rep who may record the payment can also Record Anyway', () => {
  const farm = newFarm('P4c');
  okResult(pay(admin, farm, { total: 10001, ref: REF }), 'first receipt');
  const key = randomUUID();
  const warn = mustRefuse(pay(rep, farm, { total: 10001, ref: REF, key }), 'rep payment');
  okResult(pay(rep, farm, { total: 10001, ref: REF, key, token: tokenOf(warn) }), 'rep Record Anyway');
});
red('P5', 'a confirmation token with no earlier receipt saves and writes no override log', () => {
  const farm = newFarm('P5');
  okResult(pay(admin, farm, { total: 10001, ref: REF, token: 'deadbeefdeadbeefdeadbeef' }), 'payment with a token');
  assert.equal(localSql(`SELECT count(*) FROM public.activity_feed WHERE event_type = 'duplicate_check_recorded_anyway' AND customer_id = ${q(farm.id)}`), '0');
});

control('P6', 'unchanged retry (same key, same request) returns the saved receipt, not a refusal; payment and prepay', () => {
  const farm = newFarm('P6');
  const key = randomUUID(); const k2 = randomUUID();
  const first = pay(admin, farm, { total: 10001, ref: REF, key });
  okResult(first, 'payment'); okResult(pay(admin, farm, { total: 10001, ref: REF, key }), 'payment retry');
  assert.equal(jsonOf(pay(admin, farm, { total: 10001, ref: REF, key })).allocation_set_id, jsonOf(first).allocation_set_id);
  const farm2 = newFarm('P6b');
  okResult(prepay(admin, farm2, { ref: REF, total: 10001, key: k2 }), 'prepay'); okResult(prepay(admin, farm2, { ref: REF, total: 10001, key: k2 }), 'prepay retry');
  assert.deepEqual(counts(farm), [1, 0]); assert.deepEqual(counts(farm2), [0, 1]);
});
control('P7', 'same key with a changed request is the retry-key mismatch, not the duplicate refusal', () => {
  const farm = newFarm('P7');
  const key = randomUUID();
  okResult(pay(admin, farm, { total: 10001, ref: REF, key }), 'payment');
  const r = pay(admin, farm, { total: 10002, ref: REF, key });
  assert(!r.ok && /IDEMPOTENCY_ARGUMENT_MISMATCH/.test(r.err), `unexpected: ${r.err ?? r.out}`);
  const k2 = randomUUID(); const f2 = newFarm('P7b');
  okResult(prepay(admin, f2, { ref: REF, total: 10001, key: k2 }), 'prepay');
  const r2 = prepay(admin, f2, { ref: REF, total: 10002, key: k2 });
  assert(!r2.ok && /IDEMPOTENCY_INTENT_MISMATCH/.test(r2.err), `prepay uses its own mismatch code: ${r2.err ?? r2.out}`);
});
control('P8', 'different check numbers, same amount: both save, in both screens', () => {
  const farm = newFarm('P8');
  okResult(pay(admin, farm, { total: 10001, ref: '83101' }), 'payment');
  okResult(prepay(admin, farm, { ref: '83102', splits: [6000, 4001] }), 'prepay split $60.00 + $40.01');
  okResult(pay(admin, farm, { total: 10001, ref: '83103' }), 'second payment');
  assert.deepEqual(counts(farm), [2, 2]);
});
control('P9', 'same number, different amount: both save', () => {
  const farm = newFarm('P9');
  okResult(pay(admin, farm, { total: 10001, ref: REF }), 'payment');
  okResult(prepay(admin, farm, { ref: REF, total: 10002 }), 'prepay with another amount');
  okResult(pay(admin, farm, { total: 10003, ref: REF }), 'payment with another amount');
});
control('P10', 'same number and amount for a different customer (partner farm): saves', () => {
  const a = newFarm('P10a'); const b = newFarm('P10b');
  okResult(pay(admin, a, { total: 10001, ref: REF }), 'farm A');
  okResult(pay(admin, b, { total: 10001, ref: REF }), 'farm B payment');
  okResult(prepay(admin, newFarm('P10c'), { ref: REF, total: 10001 }), 'a third farm, prepay check');
});
control('P11', 'blank reference twice: both save, no warning', () => {
  const farm = newFarm('P11');
  okResult(pay(admin, farm, { total: 10001, ref: '' }), 'first'); okResult(pay(admin, farm, { total: 10001 }), 'second');
});
red('P12', '"#78251", " 78251 " and "78-251" are the same check as "78251"', () => {
  for (const variant of ['#78251', ' 78251 ', '78-251']) {
    const farm = newFarm('P12');
    okResult(pay(admin, farm, { total: 10001, ref: REF }), 'payment');
    mustRefuse(prepay(admin, farm, { ref: variant, total: 10001 }), `prepay with "${variant}"`);
  }
});
red('P13', 'a check saved as prepay buckets $60.00 + $40.01 is one $100.01 receipt: entering it in Record Payment is refused', () => {
  const farm = newFarm('P13');
  okResult(prepay(admin, farm, { ref: REF, splits: [6000, 4001] }), 'split check');
  mustRefuse(pay(admin, farm, { total: 10001, ref: REF }), 'payment of the same check');
  okResult(pay(admin, farm, { total: 6000, ref: REF }), 'a different amount is a different check');
});
red('P14', 'a check paying $60.00 of an invoice with $40.01 left as prepay is one receipt: Prepay Credits for it is refused', () => {
  const farm = newFarm('P14', 50000);
  okResult(pay(admin, farm, { total: 10001, ref: REF, allocations: [{ invoice_id: farm.invoice, amount_cents: 6000 }] }), 'payment with leftover');
  mustRefuse(prepay(admin, farm, { ref: REF, total: 10001 }), 'prepay of the same check');
  assert.deepEqual(counts(farm), [1, 0]);
});
control('P15a', 'a voided payment no longer matches: the check can be entered again', () => {
  const farm = newFarm('P15a');
  const first = pay(admin, farm, { total: 10001, ref: REF }); okResult(first, 'payment');
  okResult(call(admin, `SELECT public.void_payment(${q(jsonOf(first).allocation_set_id)}, 'Invented void for proof', ${q(admin)}, ${q(randomUUID())});`), 'void');
  okResult(prepay(admin, farm, { ref: REF, total: 10001 }), 'prepay after the void');
});
control('P15b', 'a returned (bounced) payment and a returned prepay check no longer match', () => {
  const farm = newFarm('P15b');
  const first = pay(admin, farm, { total: 10001, ref: REF }); okResult(first, 'payment');
  okResult(call(admin, `SELECT public.record_returned_check(${q(jsonOf(first).allocation_set_id)}, ${q(today)}, 'Invented bank return', ${q(admin)}, ${q(randomUUID())}, NULL);`), 'return payment');
  const second = prepay(admin, farm, { ref: REF, total: 10001 }); okResult(second, 'prepay after return');
  const credit = jsonOf(second).credit_ids[0];
  okResult(call(admin, `SELECT public.record_returned_check(NULL, ${q(today)}, 'Invented bank return', ${q(admin)}, ${q(randomUUID())}, ${q(credit)});`), 'return prepay check');
  okResult(pay(admin, farm, { total: 10001, ref: REF }), 'payment after both returns');
});
red('P4d', 'a Record Anyway token for a DIFFERENT earlier receipt does not override a new match', () => {
  const farm = newFarm('P4d');
  okResult(pay(admin, farm, { total: 10001, ref: REF }), 'first receipt');
  const r = pay(office, farm, { total: 10001, ref: REF, token: 'deadbeefdeadbeefdeadbeef' });
  mustRefuse(r, 'payment carrying a token that names nothing the person reviewed');
  assert.deepEqual(counts(farm), [1, 0]);
});
red('P4e', 'lost reply after Record Anyway: unchanged retry keeps one receipt and one override log', () => {
  const farm = newFarm('P4e');
  okResult(prepay(admin, farm, { ref: REF, total: 10001 }), 'first receipt');
  const key = randomUUID();
  const warn = mustRefuse(pay(office, farm, { total: 10001, ref: REF, key }), 'payment');
  const t = tokenOf(warn);
  okResult(pay(office, farm, { total: 10001, ref: REF, key, token: t }), 'Record Anyway');
  okResult(pay(office, farm, { total: 10001, ref: REF, key, token: t }), 'retry of Record Anyway');
  assert.deepEqual(counts(farm), [1, 1]);
  assert.equal(localSql(`SELECT count(*) FROM public.activity_feed WHERE event_type = 'duplicate_check_recorded_anyway' AND customer_id = ${q(farm.id)}`), '1');
});
control('P21', 'two DIFFERENT checks for one customer at the same moment both save (passes today; must still pass behind the customer-level lock)', async () => {
  const farm = newFarm('P21');
  const r = await race({ uid: admin, sql: paySql(farm, { total: 10001, ref: 'AAA1' }) }, { uid: office, sql: paySql(farm, { total: 10002, ref: 'BBB2' }) });
  assert.equal(r.a.code, 0, `first save failed: ${r.a.err}`);
  assert.equal(r.b.code, 0, `second, different check failed: ${r.b.err.trim().slice(0, 300)}`);
  assert.deepEqual(counts(farm), [2, 0]);
});
red('P22', 'a payment carrying check number 123 AND reference 456 matches an earlier receipt of 456 (either field, either entry order)', () => {
  const farm = newFarm('P22');
  okResult(prepay(admin, farm, { ref: '456', total: 10001 }), 'first receipt');
  mustRefuse(pay(admin, farm, { total: 10001, check: '123', ref: '456' }), 'payment with both fields');
  const farm2 = newFarm('P22b');
  okResult(pay(admin, farm2, { total: 10001, check: '123', ref: '456' }), 'first receipt, both fields');
  mustRefuse(pay(admin, farm2, { total: 10001, ref: '456' }), 'payment with only the second field');
  mustRefuse(prepay(admin, farm2, { ref: '123', total: 10001 }), 'prepay with the first field');
  assert.deepEqual(counts(farm2), [1, 0]);
});
red('P24', 'two separate $100.00 prepay checks (two historical batches: same time, number and total, distinct audit rows, built directly, E22) are two receipts: a third $100.00 is refused naming 2 matches, a $200.00 is not', () => {
  const farm = newFarm('P24');
  const when = '2026-11-02 15:00:00+00';
  for (const n of [1, 2]) {
    const credit = randomUUID();
    asSuper(`INSERT INTO public.prepay_credits (id, customer_id, season, original_amount_cents, balance_cents, payment_method, reference_number, source_type, source_reference, created_by, created_at)
        VALUES (${q(credit)}, ${q(farm.id)}, 2027, 10000, 10000, 'check', ${q(REF)}, 'check', ${q(REF)}, ${q(admin)}, ${q(when)});
      INSERT INTO public.financial_audit_log (operation_type, entity_type, entity_id, actor_user_id, new_values, total_impact_cents, description)
        VALUES ('prepay_credit_created', 'prepay_credit', ${q(farm.id)}, ${q(admin)}, ${q(JSON.stringify({ reference_number: REF, credit_ids: [credit], total_cents: 10000 }))}::jsonb, 10000, 'Invented fixture ${n}');`);
  }
  const r = mustRefuse(prepay(admin, farm, { ref: REF, total: 10000 }), 'a third identical $100.00');
  assert.equal(detailOf(r).match_count, 2, 'both historical batches should match');
  okResult(prepay(admin, farm, { ref: REF, total: 20000 }), 'a $200.00 check (matches no single receipt)');
});
control('P16', 'one overload of each writer exists', () => {
  assert.equal(localSql(`SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('allocate_payment', 'create_prepay_check_splits')`), '2');
});
red('P16b', 'both writers take the Record Anyway confirmation token as their last argument, defaulting to NULL', () => {
  for (const fn of ['allocate_payment', 'create_prepay_check_splits']) {
    const args = localSql(`SELECT pg_get_function_arguments(oid) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = ${q(fn)}`);
    assert(/p_confirm_duplicate_token text DEFAULT NULL::text$/.test(args), `${fn} arguments end with: ...${args.slice(-90)}`);
  }
});
control('P17', 'a caller who may not record prepay checks (sales rep) learns nothing about duplicates', () => {
  const farm = newFarm('P17');
  okResult(pay(admin, farm, { total: 10001, ref: REF }), 'payment');
  const r = prepay(rep, farm, { ref: REF, total: 10001 });
  assert(!r.ok && !/DUPLICATE_CHECK_RECEIPT/.test(r.err) && /NOT_AUTHORIZED/.test(r.err), `unexpected: ${r.err ?? r.out}`);
});

// ---- cases written with PR A (contract section 5, "to write with PR A" and the round 2 additions) --------------------
const driver = actorFor('driver', 'one-check-driver');
const onlyKeys = (o, keys) => assert.deepEqual(Object.keys(o).sort(), keys.sort());

red('P17b', 'office and sales rep get the refusal (kind, date, count, token only); a user who may not record learns nothing (through the writers, as signed-in roles)', () => {
  const farm = newFarm('P17b');
  okResult(pay(admin, farm, { total: 10001, ref: REF }), 'first receipt');
  const d = detailOf(mustRefuse(prepay(office, farm, { ref: REF, total: 10001 }), 'office prepay'));
  onlyKeys(d, ['effective_payment_date', 'kind', 'match_count', 'match_token', 'matches', 'payment_date']);
  onlyKeys(d.matches[0], ['kind', 'matched_number', 'payment_date', 'shown_differs', 'shown_number', 'total_cents']);
  assert.equal(d.kind, 'payment'); assert.equal(d.match_count, 1); assert.equal(d.payment_date, today);
  onlyKeys(detailOf(mustRefuse(pay(rep, farm, { total: 10001, ref: REF }), 'rep payment')), ['effective_payment_date', 'kind', 'match_count', 'match_token', 'matches', 'payment_date']);
  const nobody = pay(driver, farm, { total: 10001, ref: REF });
  assert(!nobody.ok && !/DUPLICATE_CHECK_RECEIPT/.test(nobody.err) && /Not authorized/.test(nobody.err), `a driver must get the role refusal: ${nobody.err ?? nobody.out}`);
});

red('P23', 'the database number rule equals the retired TypeScript rule for accents, composed/decomposed forms, non-Latin and full-width digits, capitals, punctuation', () => {
  const samples = ['78251', '#78251', ' 78-251 ', 'ABC-123', 'abc123', 'Caf\u00e9 9', 'Cafe\u0301 9', '\u0665\u0666\u0667', '\uff21\uff22\uff23\uff11\uff12\uff13', '\u0661\u0662-\u0663', '\u00c9COLE 7', 'e\u0301cole 7', '', '   ', '###'];
  const wrong = samples.filter((s) => sqlNorm(s) !== tsNorm(s)).map((s) => JSON.stringify(s));
  assert.equal(wrong.length, 0, `database and TypeScript rules differ for: ${wrong.join(', ')}`);
  const farm = newFarm('P23');
  okResult(pay(admin, farm, { total: 10001, ref: 'Caf\u00e9 9' }), 'payment with a composed accent');
  mustRefuse(prepay(admin, farm, { ref: 'cafe\u0301-9', total: 10001 }), 'prepay with the decomposed accent, lower case, punctuation');
});
red('E20', 'contextual casing (Greek final sigma, dotted capital I, ligature capitals) gives the same value in the database as the retired TypeScript rule, under the real database locale', () => {
  const samples = ['\u03a3\u0391\u03a3', '\u03a3\u0391\u03a3 12', '\u0391\u03a3', '\u0130STANBUL', '\u01c5', 'STRASSE', 'Stra\u00dfe'];
  const wrong = samples.filter((s) => sqlNorm(s) !== tsNorm(s)).map((s) => `${JSON.stringify(s)}: db=${JSON.stringify(sqlNorm(s))} ts=${JSON.stringify(tsNorm(s))}`);
  assert.equal(wrong.length, 0, `the rules differ (the "superset of today's warnings" claim is not made): ${wrong.join('; ')}`);
});

red('P25', 'Record Anyway writes exactly one override row per receipt, also after replays, for both writers; who can read it is recorded', () => {
  const farm = newFarm('P25');
  okResult(prepay(admin, farm, { ref: REF, total: 10001 }), 'first receipt');
  const key = randomUUID(); const warn = mustRefuse(pay(office, farm, { total: 10001, ref: REF, key }), 'payment');
  const token = tokenOf(warn);
  for (let i = 0; i < 3; i += 1) okResult(pay(office, farm, { total: 10001, ref: REF, key, token }), `Record Anyway attempt ${i + 1}`);
  assert.equal(overrides(farm), 1, 'replays must not write a second override row');
  assert.equal(localSql(`SELECT count(*) FROM public.financial_audit_log
    WHERE operation_type = 'payment_allocated' AND new_values->>'customer_id' = ${q(farm.id)}
      AND new_values->>'duplicate_check_override' = 'true'`), '1');
  const farm2 = newFarm('P25b');
  okResult(pay(admin, farm2, { total: 10001, ref: REF }), 'first receipt');
  const k2 = randomUUID(); const t2 = tokenOf(mustRefuse(prepay(admin, farm2, { ref: REF, total: 10001, key: k2 }), 'prepay'));
  for (let i = 0; i < 2; i += 1) okResult(prepay(admin, farm2, { ref: REF, total: 10001, key: k2, token: t2 }), `prepay Record Anyway attempt ${i + 1}`);
  assert.equal(overrides(farm2), 1);
  assert.equal(localSql(`SELECT count(*) FROM public.financial_audit_log
    WHERE operation_type = 'prepay_credit_created' AND entity_id = ${q(farm2.id)}
      AND new_values->>'duplicate_check_override' = 'true'`), '1');
  const related = localSql(`SELECT related_entity_type FROM public.activity_feed WHERE event_type = 'duplicate_check_recorded_anyway' AND customer_id = ${q(farm2.id)}`);
  assert.equal(related, 'prepay_credit');
  const seen = {};
  for (const [name, uid] of [['admin', admin], ['office', office], ['rep', rep]]) {
    const r = call(uid, `SELECT count(*) FROM public.activity_feed WHERE event_type = 'duplicate_check_recorded_anyway' AND customer_id = ${q(farm.id)};`);
    seen[name] = r.ok ? r.out : `error: ${r.err.trim().slice(0, 80)}`;
  }
  console.log(`        activity log readers of the override row (admin/office/rep): ${JSON.stringify(seen)}`);
  assert.equal(seen.admin, '1', 'an admin must be able to read the override row');
});

red('P26', 'a live legacy payments row, a payment with a null total_payment_cents, and a prepay batch with no creation audit row each count as the earlier receipt; a deleted legacy row does not', () => {
  const a = newFarm('P26a');
  const legacy = randomUUID();
  asSuper(`INSERT INTO public.payments (id, order_id, customer_id, payment_date, amount, payment_method, reference_number, recorded_by)
    VALUES (${q(legacy)}, ${q(randomUUID())}, ${q(a.id)}, ${q(today)}, 100.01, 'check', ${q(REF)}, ${q(admin)});`);
  assert.equal(detailOf(mustRefuse(pay(admin, a, { total: 10001, ref: REF }), 'payment over a legacy row')).kind, 'legacy');
  asSuper(`UPDATE public.payments SET deleted_at = now() WHERE id = ${q(legacy)};`);
  okResult(pay(admin, a, { total: 10001, ref: REF }), 'payment after the legacy row was deleted');
  const b = newFarm('P26b', 50000);
  const first = pay(admin, b, { total: 10001, ref: REF, allocations: [{ invoice_id: b.invoice, amount_cents: 10001 }] }); okResult(first, 'payment');
  asSuper(`UPDATE public.allocation_sets SET total_payment_cents = NULL WHERE id = ${q(jsonOf(first).allocation_set_id)};`);
  mustRefuse(prepay(admin, b, { ref: REF, total: 10001 }), 'prepay over a payment known only by total_allocated_cents');
  const c = newFarm('P26c');
  okResult(prepay(admin, c, { ref: REF, splits: [6000, 4001] }), 'batch');
  asSuper(`DELETE FROM public.financial_audit_log WHERE operation_type = 'prepay_credit_created' AND entity_id = ${q(c.id)};`);
  mustRefuse(pay(admin, c, { total: 10001, ref: REF }), 'payment over a batch with no audit row');
});

red('P27', 'a batch returned in full, or in part (historical), no longer matches; a spent batch still matches', () => {
  const a = newFarm('P27a');
  const first = prepay(admin, a, { ref: REF, splits: [6000, 4001] }); okResult(first, 'batch');
  okResult(call(admin, `SELECT public.record_returned_check(NULL, ${q(today)}, 'Invented bank return', ${q(admin)}, ${q(randomUUID())}, ${q(jsonOf(first).credit_ids[1])});`), 'return through the second bucket');
  okResult(pay(admin, a, { total: 10001, ref: REF }), 'payment after the whole batch was returned');
  const b = newFarm('P27b');
  const second = prepay(admin, b, { ref: REF, splits: [6000, 4001] }); okResult(second, 'batch');
  asSuper(`INSERT INTO public.money_reversals (kind, customer_id, entry_date, amount_cents, reason, prepay_credit_id, occurred_on, performed_by)
    VALUES ('returned_check', ${q(b.id)}, ${q(today)}, 6000, 'Invented historical partial return', ${q(jsonOf(second).credit_ids[0])}, ${q(today)}, ${q(admin)});`);
  okResult(pay(admin, b, { total: 10001, ref: REF }), 'payment after one bucket was returned (the batch counts as returned)');
  const c = newFarm('P27c');
  okResult(prepay(admin, c, { ref: REF, splits: [6000, 4001] }), 'batch');
  asSuper(`UPDATE public.prepay_credits SET balance_cents = 0 WHERE customer_id = ${q(c.id)};`);
  mustRefuse(pay(admin, c, { total: 10001, ref: REF }), 'payment over a fully spent batch');
});
red('E18', 'returning one check batch through the real return function is stored so it stops matching, and the batch cannot be returned twice', () => {
  const farm = newFarm('E18');
  const batch = prepay(admin, farm, { ref: REF, splits: [6000, 4001] }); okResult(batch, 'batch');
  okResult(call(admin, `SELECT public.record_returned_check(NULL, ${q(today)}, 'Invented bank return', ${q(admin)}, ${q(randomUUID())}, ${q(jsonOf(batch).credit_ids[0])});`), 'return');
  const stored = localSql(`SELECT count(*) FROM public.money_reversals WHERE customer_id = ${q(farm.id)} AND kind = 'returned_check'`);
  console.log(`        return of a two-bucket batch stored ${stored} reversal row(s)`);
  const second = call(admin, `SELECT public.record_returned_check(NULL, ${q(today)}, 'Invented second return', ${q(admin)}, ${q(randomUUID())}, ${q(jsonOf(batch).credit_ids[1])});`);
  assert(!second.ok && /CHECK_ALREADY_RETURNED/.test(second.err), `the batch was returned a second time: ${second.err ?? second.out}`);
  assert.equal(localSql(`SELECT count(*) FROM public.money_reversals WHERE customer_id = ${q(farm.id)} AND kind = 'returned_check'`), stored, 'the refused second return still wrote a row');
  okResult(prepay(admin, farm, { ref: REF, total: 10001 }), 'the check entered again after the return');
});

red('P28', 'a Record Anyway token goes stale when the matched receipt is voided and replaced: the same token is refused again with a new token', () => {
  const farm = newFarm('P28');
  const a = pay(admin, farm, { total: 10001, ref: REF }); okResult(a, 'receipt A');
  const key = randomUUID();
  const t1 = tokenOf(mustRefuse(pay(office, farm, { total: 10001, ref: REF, key }), 'second payment'));
  okResult(call(admin, `SELECT public.void_payment(${q(jsonOf(a).allocation_set_id)}, 'Invented void for proof', ${q(admin)}, ${q(randomUUID())});`), 'void A');
  okResult(prepay(admin, farm, { ref: REF, total: 10001 }), 'replacement receipt');
  const again = mustRefuse(pay(office, farm, { total: 10001, ref: REF, key, token: t1 }), 'Record Anyway with the old token');
  assert.notEqual(tokenOf(again), t1, 'the new refusal must carry a fresh token');
  assert.deepEqual(counts(farm), [0, 1]);
});
red('P35', 'a payment set with no date is not a receipt Payment History lists, so it never matches (the database forbids one; proven with the guard lifted inside a rolled-back transaction)', () => {
  assert.equal(localSql(`SELECT convalidated FROM pg_constraint WHERE conname = 'allocation_sets_payment_has_date'`), 't');
  const farm = newFarm('P35');
  const a = pay(admin, farm, { total: 10001, ref: REF }); okResult(a, 'receipt');
  const out = localSql(`BEGIN;
    ALTER TABLE public.allocation_sets DROP CONSTRAINT allocation_sets_payment_has_date;
    UPDATE public.allocation_sets SET payment_date = NULL WHERE id = ${q(jsonOf(a).allocation_set_id)};
    SELECT COALESCE(public._check_duplicate_receipt_20261213(${q(farm.id)}, ARRAY['${REF}'], 10001, NULL, NULL, 'payment', 'test', '{}')::text, 'NO_MATCH');
    ROLLBACK;`).split('\n').pop();
  assert.equal(out.trim(), 'NO_MATCH');
  mustRefuse(pay(admin, farm, { total: 10001, ref: REF }), 'the dated receipt still matches after the rolled-back test');
});
red('P36', 'a prepay batch written by the real writer is found through its customer-keyed audit row (entity_type, entity_id = customer), so the lookup can use that index', () => {
  const farm = newFarm('P36');
  okResult(prepay(admin, farm, { ref: REF, total: 10001, splits: [6000, 4001] }), 'two-bucket prepay check');
  assert.equal(localSql(`SELECT count(*) FROM public.financial_audit_log WHERE operation_type = 'prepay_credit_created' AND entity_type = 'prepay_credit' AND entity_id = ${q(farm.id)}`), '1');
  const d = detailOf(mustRefuse(pay(admin, farm, { total: 10001, ref: REF }), 'payment for the same check'));
  assert.equal(d.kind, 'prepay_check'); assert.equal(d.match_count, 1);
  assert.equal(d.matches[0].total_cents, 10001);
});
red('P37', 'the override description names the number that matched (the reference), not the check number typed beside it', () => {
  const farm = newFarm('P37');
  okResult(pay(admin, farm, { total: 10001, ref: REF }), 'first receipt');
  const key = randomUUID();
  const token = tokenOf(mustRefuse(pay(office, farm, { total: 10001, check: 'AAA-1', ref: REF, key }), 'second payment with a different check number but the same reference'));
  okResult(pay(office, farm, { total: 10001, check: 'AAA-1', ref: REF, key, token }), 'Record Anyway');
  const text = localSql(`SELECT description FROM public.activity_feed WHERE event_type = 'duplicate_check_recorded_anyway' AND customer_id = ${q(farm.id)}`);
  // 20270429120000 (v0.5.0 apply review 5, H2): every override entry carries one generic text that names no receipt.
  if (localSql("SELECT to_regprocedure('public._activity_duplicate_override_generic_text()') IS NOT NULL") === 't') {
    assert.equal(text, 'A receipt was recorded again on purpose after a duplicate warning (Record Anyway). Admins can see the matching receipt in the financial audit log.');
  } else {
    assert(text.startsWith(`Check ${REF} for `), `description should name the matched number: ${text}`);
  }
});
red('E15', 'a matched receipt whose date or total is edited while the warning is open: the old token is refused again with a new token', () => {
  const farm = newFarm('E15');
  const a = pay(admin, farm, { total: 10001, ref: REF }); okResult(a, 'receipt');
  const key = randomUUID();
  const t1 = tokenOf(mustRefuse(pay(office, farm, { total: 10001, ref: REF, key }), 'second payment'));
  asSuper(`UPDATE public.allocation_sets SET payment_date = payment_date - 1 WHERE id = ${q(jsonOf(a).allocation_set_id)};`);
  const again = mustRefuse(pay(office, farm, { total: 10001, ref: REF, key, token: t1 }), 'Record Anyway after the date was edited');
  assert.notEqual(tokenOf(again), t1);
});

red('P29', 'prepay vs prepay at the same moment: second waits then is refused; if the first rolls back, the second saves', async () => {
  const farm = newFarm('P29');
  const r = await race({ uid: admin, sql: prepaySql(farm, { ref: REF, total: 10001 }) }, { uid: office, sql: prepaySql(farm, { ref: REF, total: 10001 }) });
  assert.equal(r.a.code, 0, `first save failed: ${r.a.err}`);
  assert(r.b.code !== 0 && /DUPLICATE_CHECK_RECEIPT/.test(r.b.err), `second prepay not refused: ${r.b.err.slice(0, 300)}`);
  assert(r.b.ms > 2000, `second prepay did not wait (${r.b.ms} ms)`);
  assert.deepEqual(counts(farm), [0, 1]);
  const farm2 = newFarm('P29b');
  const r2 = await race({ uid: admin, sql: prepaySql(farm2, { ref: REF, total: 10001 }) }, { uid: office, sql: prepaySql(farm2, { ref: REF, total: 10001 }) }, { rollbackFirst: true });
  assert.equal(r2.b.code, 0, `second prepay should save after the first rolled back: ${r2.b.err.slice(0, 300)}`);
  assert.deepEqual(counts(farm2), [0, 1]);
});

red('P4f', 'an identical retry overlapping the first request (same key, same request) waits and replays, never warns; if the first rolls back it saves as new; payment and prepay', async () => {
  const farm = newFarm('P4f'); const key = randomUUID();
  const sql = paySql(farm, { total: 10001, ref: REF, key });
  const r = await race({ uid: admin, sql }, { uid: admin, sql });
  assert.equal(r.a.code, 0, `first failed: ${r.a.err}`);
  assert.equal(r.b.code, 0, `identical overlapping retry failed (a warning?): ${r.b.err.slice(0, 300)}`);
  assert.equal(JSON.parse(r.b.out).allocation_set_id, JSON.parse(r.a.out).allocation_set_id, 'the retry must replay the first receipt');
  assert.deepEqual(counts(farm), [1, 0]);
  const farm2 = newFarm('P4f2'); const key2 = randomUUID();
  const sql2 = prepaySql(farm2, { ref: REF, total: 10001, key: key2 });
  const r2 = await race({ uid: admin, sql: sql2 }, { uid: admin, sql: sql2 });
  assert.equal(r2.b.code, 0, `identical overlapping prepay retry failed: ${r2.b.err.slice(0, 300)}`);
  assert.deepEqual(counts(farm2), [0, 1]);
  const farm3 = newFarm('P4f3'); const key3 = randomUUID();
  const sql3 = paySql(farm3, { total: 10001, ref: REF, key: key3 });
  const r3 = await race({ uid: admin, sql: sql3 }, { uid: admin, sql: sql3 }, { rollbackFirst: true });
  assert.equal(r3.b.code, 0, `retry after the first rolled back failed: ${r3.b.err.slice(0, 300)}`);
  assert.deepEqual(counts(farm3), [1, 0]);
});

red('P11b', 'a duplicate AND a stale invoice list together gives the duplicate warning; a stale list alone still gives the stale refusal', () => {
  const farm = newFarm('P11b', 50000);
  okResult(pay(admin, farm, { total: 10001, ref: REF, allocations: [{ invoice_id: farm.invoice, amount_cents: 10001 }] }), 'first receipt');
  const stale = [{ invoice_id: farm.invoice, balance_cents: 50000 }];
  mustRefuse(pay(admin, farm, { total: 10001, ref: REF, allocations: [{ invoice_id: farm.invoice, amount_cents: 10001 }], expected: stale }), 'duplicate with a stale list');
  const alone = pay(admin, farm, { total: 10002, ref: 'ZZ-9', allocations: [{ invoice_id: farm.invoice, amount_cents: 10002 }], expected: stale });
  assert(!alone.ok && /STALE_INVOICE_LIST/.test(alone.err) && !/DUPLICATE_CHECK_RECEIPT/.test(alone.err), `stale alone: ${alone.err ?? alone.out}`);
});
red('P21b', 'two different checks with competing invoice snapshots: the second keeps the stale-list refusal, with no false duplicate', async () => {
  const farm = newFarm('P21b', 50000);
  const expected = [{ invoice_id: farm.invoice, balance_cents: 50000 }];
  const r = await race(
    { uid: admin, sql: paySql(farm, { total: 10001, ref: 'AAA1', allocations: [{ invoice_id: farm.invoice, amount_cents: 10001 }], expected }) },
    { uid: office, sql: paySql(farm, { total: 10002, ref: 'BBB2', allocations: [{ invoice_id: farm.invoice, amount_cents: 10002 }], expected }) });
  assert.equal(r.a.code, 0, `first failed: ${r.a.err}`);
  assert(r.b.code !== 0 && /STALE_INVOICE_LIST/.test(r.b.err) && !/DUPLICATE_CHECK_RECEIPT/.test(r.b.err), `second: ${r.b.err.slice(0, 300)}`);
  assert.deepEqual(counts(farm), [1, 0]);
});

red('P33', 'a failing override log write (activity or audit row), in either writer, rolls the whole save back; the same key and token then succeed once', () => {
  const sqlFail = (table, cond) => `CREATE OR REPLACE FUNCTION public.zz_force_fail_3559() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'FORCED_LOG_FAILURE'; END $$;
    CREATE TRIGGER zz_force_fail_3559 BEFORE INSERT ON public.${table} FOR EACH ROW WHEN (${cond}) EXECUTE FUNCTION public.zz_force_fail_3559();`;
  const dropFail = (table) => `DROP TRIGGER IF EXISTS zz_force_fail_3559 ON public.${table};`;
  const targets = [
    ['activity_feed', "NEW.event_type = 'duplicate_check_recorded_anyway'"],
    ['financial_audit_log', "NEW.new_values ->> 'duplicate_check_override' = 'true'"],
  ];
  try {
    for (const [table, cond] of targets) {
      for (const writer of ['payment', 'prepay']) {
        const farm = newFarm(`P33 ${table} ${writer}`);
        okResult(writer === 'payment' ? prepay(admin, farm, { ref: REF, total: 10001 }) : pay(admin, farm, { total: 10001, ref: REF }), 'first receipt');
        const key = randomUUID();
        const send = (token) => (writer === 'payment' ? pay(office, farm, { total: 10001, ref: REF, key, token }) : prepay(admin, farm, { ref: REF, total: 10001, key, token }));
        const token = tokenOf(mustRefuse(send(undefined), `${writer} warning`));
        const before = JSON.stringify(counts(farm));
        localSql(sqlFail(table, cond));
        const failed = send(token);
        localSql(dropFail(table));
        assert(!failed.ok && /FORCED_LOG_FAILURE/.test(failed.err), `${table}/${writer}: the forced failure did not reach the save: ${failed.err ?? failed.out}`);
        assert.equal(JSON.stringify(counts(farm)), before, `${table}/${writer}: a failed log write left a receipt behind`);
        okResult(send(token), `${table}/${writer}: same key and token after the failure`);
        assert.equal(overrides(farm), 1, `${table}/${writer}: exactly one override row`);
      }
    }
  } finally {
    for (const [table] of targets) localSql(dropFail(table));
    localSql('DROP FUNCTION IF EXISTS public.zz_force_fail_3559();');
  }
});

red('E16', 'audit-row membership: two creation audit rows for one batch still match as ONE batch; a batch whose audit row lists only one bucket splits like Payment History', () => {
  const a = newFarm('E16a');
  okResult(prepay(admin, a, { ref: REF, splits: [6000, 4001] }), 'batch');
  asSuper(`INSERT INTO public.financial_audit_log (operation_type, entity_type, entity_id, actor_user_id, new_values, total_impact_cents, description)
    SELECT operation_type, entity_type, entity_id, actor_user_id, new_values, total_impact_cents, 'Invented second audit row' FROM public.financial_audit_log
     WHERE operation_type = 'prepay_credit_created' AND entity_id = ${q(a.id)};`);
  assert.equal(detailOf(mustRefuse(pay(admin, a, { total: 10001, ref: REF }), 'payment over a batch with two audit rows')).match_count, 1);
  const b = newFarm('E16b');
  const made = prepay(admin, b, { ref: REF, splits: [6000, 4001] }); okResult(made, 'batch');
  asSuper(`UPDATE public.financial_audit_log SET new_values = jsonb_set(new_values, '{credit_ids}', jsonb_build_array(${q(jsonOf(made).credit_ids[0])}::text))
     WHERE operation_type = 'prepay_credit_created' AND entity_id = ${q(b.id)};`);
  okResult(pay(admin, b, { total: 10001, ref: REF }), 'whole total after the audit row lost a bucket (the buckets are two receipts there)');
  mustRefuse(pay(admin, b, { total: 6000, ref: REF }), 'the first bucket alone is a $60.00 receipt');
});

red('E17', 'a payment known only by total_allocated_cents counts at that total; its linked overpayment credit is never a second check', () => {
  const farm = newFarm('E17', 50000);
  const first = pay(admin, farm, { total: 10001, ref: REF, allocations: [{ invoice_id: farm.invoice, amount_cents: 6000 }] }); okResult(first, 'payment with a leftover');
  asSuper(`UPDATE public.allocation_sets SET total_payment_cents = NULL WHERE id = ${q(jsonOf(first).allocation_set_id)};`);
  okResult(prepay(admin, farm, { ref: REF, total: 4001 }), 'the leftover amount is not the earlier receipt');
  mustRefuse(prepay(admin, farm, { ref: REF, total: 6000 }), 'the total Payment History shows for the null-total payment');
});

red('E19', 'one transaction recording the same check for two customers saves both (no cross-customer warning)', () => {
  const a = newFarm('E19a'); const b = newFarm('E19b');
  okResult(call(admin, prepaySql(a, { ref: REF, total: 10001 }) + prepaySql(b, { ref: REF, total: 10001 })), 'two customers, one transaction');
  assert.deepEqual(counts(a), [0, 1]); assert.deepEqual(counts(b), [0, 1]);
});

control('P31', 'callers built for the old signatures (no token argument, positional or named) still work against the new database', () => {
  const farm = newFarm('P31');
  okResult(call(admin, `SELECT public.allocate_payment(${q(farm.id)}, 10001, 'check', ${q('P31-1')}, NULL, NULL, NULL, '[]'::jsonb, NULL, ${q(randomUUID())}, NULL);`), 'old 11-argument positional payment call');
  okResult(call(admin, `SELECT public.create_prepay_check_splits(${q(farm.id)}, ${q('P31-2')}, '[{"label":"A","amount_cents":10001}]'::jsonb, NULL, ${q(randomUUID())}, 10001);`), 'old 6-argument positional prepay call');
  assert.deepEqual(counts(farm), [1, 1]);
});

red('P30', 'owner, SECURITY DEFINER, search path and grants of all five functions are exactly the expected ones; no API role can call a helper or the inner function; the other prepay check writers are listed', () => {
  const want = [
    '_check_duplicate_receipt_20261213:postgres:false:{"search_path=public, pg_temp"}:{postgres=X/postgres}',
    '_create_prepay_check_splits_replay_impl_20261015:postgres:true:{"search_path=public, pg_temp"}:{postgres=X/postgres}',
    '_normalize_check_ref_20261213:postgres:false:{"search_path=public, pg_temp"}:{postgres=X/postgres}',
    'allocate_payment:postgres:true:{"search_path=public, pg_temp"}:{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}',
    'create_prepay_check_splits:postgres:true:{"search_path=public, pg_temp"}:{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}',
  ].join('\n');
  const got = localSql(`SELECT string_agg(proname || ':' || pg_get_userbyid(proowner) || ':' || prosecdef || ':' || COALESCE(proconfig::text, '') || ':' || COALESCE(proacl::text, '<default>'), E'\\n' ORDER BY proname)
    FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('allocate_payment', 'create_prepay_check_splits', '_create_prepay_check_splits_replay_impl_20261015', '_normalize_check_ref_20261213', '_check_duplicate_receipt_20261213')`);
  assert.equal(got, want);
  for (const sql of ["SELECT public._normalize_check_ref_20261213('x');", "SELECT public._check_duplicate_receipt_20261213(NULL, NULL, 1, NULL, NULL, 'x', 'test', '{}');"]) {
    const r = call(admin, sql);
    assert(!r.ok && /permission denied/.test(r.err), `a signed-in user could call an internal helper: ${r.err ?? r.out}`);
  }
  const writers = localSql(`SELECT string_agg(proname, ', ' ORDER BY proname) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
    AND prosrc ~* 'insert\\s+into\\s+(public\\.)?prepay_credits' AND prosrc ~* 'source_type' AND prosrc LIKE '%''check''%'`);
  console.log(`        functions that insert source_type check prepay credits: ${writers}`);
  assert.equal(writers, '_create_prepay_check_splits_replay_impl_20261015', 'an unexpected function also inserts check prepay credits: it would bypass the customer lock');
});

const scopeReverse = readFileSync(resolve(root, 'scripts/smoke/20270429001200_check_receipt_scope_and_binding-reverse.sql'), 'utf8');
const scopeForward = readFileSync(resolve(root, 'supabase/migrations/20270429001200_check_receipt_scope_and_binding.sql'), 'utf8');

red('P16r', 'both reverses restore the previous functions exactly and both migrations apply again (P34)', () => {
  const rev = readFileSync(resolve(root, 'scripts/smoke/20270427170000_one_check_one_receipt-reverse.sql'), 'utf8');
  const fwd = readFileSync(resolve(root, 'supabase/migrations/20270427170000_one_check_one_receipt.sql'), 'utf8');
  const farm = newFarm('P16r');
  let reversed = false;
  try {
    localSql(`BEGIN;\nSET LOCAL ROLE postgres;\n${scopeReverse}\n${rev}\nCOMMIT;`); reversed = true;
    assert.equal(localSql(`SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('_normalize_check_ref_20261213', '_check_duplicate_receipt_20261213')`), '0');
    okResult(pay(admin, farm, { total: 10001, ref: REF }), 'payment on the restored function');
    okResult(prepay(admin, farm, { ref: REF, total: 10001 }), 'the same check in prepay on the restored function (the hole is back, as before the change)');
    const tab = pay(admin, farm, { total: 10001, ref: 'P34', token: 'abc' });
    assert(!tab.ok && /p_confirm_duplicate_token|does not exist|Could not find/.test(tab.err), `a tab sending the token must fail on the old signature: ${tab.err ?? tab.out}`);
  } finally {
    if (reversed) localSql(`BEGIN;\nSET LOCAL ROLE postgres;\n${fwd}\n${scopeForward}\nCOMMIT;`);
  }
  const fresh = newFarm('P16r2');
  okResult(pay(admin, fresh, { total: 10001, ref: REF }), 'payment after re-applying');
  mustRefuse(prepay(admin, fresh, { ref: REF, total: 10001 }), 'prepay after re-applying');
});

red('P38', 'a signed-in user cannot write the override log event type directly; ordinary activity inserts still work; Record Anyway still writes the event (definer writers bypass the policy)', () => {
  const farm = newFarm('P38');
  const ins = (type, uid) => call(uid, `INSERT INTO public.activity_feed (event_type, description, performed_by, related_entity_type, related_entity_id, customer_id)
    VALUES (${q(type)}, 'Invented forged entry', ${q(uid)}, 'customer', ${q(farm.id)}, ${q(farm.id)});`);
  for (const [who, uid] of [['office', office], ['sales rep', rep], ['admin', admin]]) {
    const r = ins('duplicate_check_recorded_anyway', uid);
    assert(!r.ok && /row-level security/i.test(r.err), `${who} wrote the override log event directly: ${r.err ?? r.out}`);
  }
  assert.equal(overrides(farm), 0);
  okResult(ins('note_added', office), 'an ordinary activity insert by office');
  const reset = ins('auth_password_reset_forged', office);
  assert(!reset.ok && /row-level security/i.test(reset.err), 'the earlier reset-row rule must still hold');
  okResult(pay(admin, farm, { total: 10001, ref: REF }), 'first receipt');
  const key = randomUUID();
  const token = tokenOf(mustRefuse(pay(office, farm, { total: 10001, ref: REF, key }), 'warning'));
  okResult(pay(office, farm, { total: 10001, ref: REF, key, token }), 'Record Anyway');
  assert.equal(overrides(farm), 1, 'Record Anyway must still write exactly one override row');
  const prepayFarm = newFarm('P38b');
  okResult(prepay(admin, prepayFarm, { ref: REF, total: 10001 }), 'first prepay');
  const key2 = randomUUID();
  const token2 = tokenOf(mustRefuse(prepay(office, prepayFarm, { ref: REF, total: 10001, key: key2 }), 'prepay warning'));
  okResult(prepay(office, prepayFarm, { ref: REF, total: 10001, key: key2, token: token2 }), 'prepay Record Anyway');
  assert.equal(overrides(prepayFarm), 1);
});

red('P39', 'the token also covers the number the warning showed: editing the earlier receipt reference after the warning voids the confirmation', () => {
  const farm = newFarm('P39');
  okResult(prepay(admin, farm, { ref: REF, total: 10001 }), 'earlier check');
  const key = randomUUID();
  const t1 = tokenOf(mustRefuse(pay(office, farm, { total: 10001, ref: REF, key }), 'warning'));
  asSuper(`UPDATE public.prepay_credits SET reference_number = '78252' WHERE customer_id = ${q(farm.id)};`);
  const again = mustRefuse(pay(office, farm, { total: 10001, ref: REF, key, token: t1 }), 'Record Anyway with the stale token after the reference changed');
  assert.notEqual(tokenOf(again), t1, 'the new warning must carry a fresh token');
  assert.equal(detailOf(again).matches[0].shown_number, '78252');
  assert.equal(overrides(farm), 0);
});

red('P40', 'Prepay Credits checks the closed month BEFORE the duplicate lookup: a closed month never offers Record Anyway', () => {
  const farm = newFarm('P40');
  okResult(prepay(admin, farm, { ref: REF, total: 10001 }), 'earlier check');
  const month = localSql(`SELECT date_trunc('month', (now() AT TIME ZONE 'America/Chicago')::date)::date`);
  asSuper(`INSERT INTO public.accounting_periods (period_start, period_end, status)
    VALUES (DATE '${month}', (DATE '${month}' + interval '1 month - 1 day')::date, 'closed');`);
  try {
    const r = prepay(admin, farm, { ref: REF, total: 10001 });
    assert(!r.ok, 'a prepay check in a closed month was not refused');
    assert(!refused(r), `the duplicate warning came before the closed-month refusal: ${r.err.trim().slice(0, 300)}`);
    assert(/PERIOD|closed/i.test(r.err), `refused for the wrong reason: ${r.err.trim().slice(0, 300)}`);
  } finally {
    asSuper(`DELETE FROM public.accounting_periods WHERE period_start = DATE '${month}';`);
  }
});

red('P41', 'the registered receipt chain rolls back after all assertions under the runner role', () => {
  const chain = readFileSync(resolve(root, 'scripts/smoke/smoke-check-receipt-scope.sql'), 'utf8');
  assert.throws(() => localSql(`BEGIN; SET LOCAL ROLE postgres;\n${chain}\nROLLBACK;`),
    (e) => /ERROR:\s+SMOKE_PASS_ROLLBACK\b/.test(String(e.stderr ?? e.message)));
});

red('P42', 'legacy ACH and unknown methods do not block a check', () => {
  const farm = newFarm('P42');
  const first = pay(admin, farm, { total: 10001, ref: REF, method: 'ach' });
  okResult(first, 'ACH');
  asSuper(`UPDATE public.allocation_sets SET payment_method = NULL WHERE id = ${q(jsonOf(first).allocation_set_id)};
    INSERT INTO public.payments (order_id, customer_id, payment_date, amount, payment_method, reference_number, recorded_by)
    VALUES (${q(randomUUID())}, ${q(farm.id)}, ${q(today)}, 100.01, 'ach', ${q(REF)}, ${q(admin)});`);
  const wire = mustRefuse(pay(admin, farm, { total: 10001, ref: REF, method: 'wire' }), 'wire over legacy ACH');
  assert.equal(detailOf(wire).kind, 'legacy');
  okResult(prepay(admin, farm, { total: 10001, ref: REF }), 'check over non-check receipts');
  mustRefuse(pay(admin, farm, { total: 10001, ref: REF }), 'check over the real prepay check');
});

red('P43', 'payment token binds key, allocations, snapshot and raw numbers, with the same effective date', () => {
  const farm = newFarm('P43', 50000);
  okResult(prepay(admin, farm, { ref: REF, total: 10001 }), 'earlier check');
  const request = { total: 10001, ref: REF, key: randomUUID(), allocations: [{ invoice_id: farm.invoice, amount_cents: 6000 }] };
  const token = tokenOf(mustRefuse(pay(admin, farm, request), 'payment warning'));
  for (const edit of [
    { key: randomUUID() }, { key: null }, { allocations: [] }, { expected: [] }, { check: 'second' }, { ref: '#' + REF },
  ]) {
    const again = mustRefuse(pay(admin, farm, { ...request, ...edit, token }), JSON.stringify(edit));
    assert.notEqual(tokenOf(again), token);
  }
  assert.equal(overrides(farm), 0);
  const confirmed = { ...request, token, date: today };
  const saved = pay(admin, farm, confirmed);
  okResult(saved, 'payment with the explicit day');
  assert.deepEqual(jsonOf(pay(admin, farm, confirmed)), jsonOf(saved));
  assert.equal(localSql(`SELECT balance_cents FROM public.invoices WHERE id = ${q(farm.invoice)}`), '44000');
  assert.equal(overrides(farm), 1);
});

red('P44', 'changed prepay splits require fresh confirmation even with unchanged total and matches', () => {
  const farm = newFarm('P44');
  okResult(pay(admin, farm, { total: 10001, ref: REF }), 'earlier check');
  const request = { ref: REF, splits: [6000, 4001], key: randomUUID() };
  const token = tokenOf(mustRefuse(prepay(admin, farm, request), 'prepay warning'));
  const changed = { ...request, splits: [4001, 6000] };
  const fresh = tokenOf(mustRefuse(prepay(admin, farm, { ...changed, token }), 'edited splits'));
  assert.notEqual(fresh, token);
  assert.deepEqual(counts(farm), [1, 0]);
  okResult(prepay(admin, farm, { ...changed, token: fresh }), 'fresh confirmation');
  assert.deepEqual(counts(farm), [1, 2]);
  assert.equal(overrides(farm), 1);
});

control('P45', 'app roles have no direct receipt or financial audit writes', () => {
  assert.equal(localSql(`SELECT count(*) FROM unnest(ARRAY['anon', 'authenticated']) r(role_name)
    CROSS JOIN unnest(ARRAY['public.prepay_credits', 'public.allocation_sets', 'public.financial_audit_log']) t(tbl)
    WHERE has_table_privilege(r.role_name, t.tbl, 'INSERT, UPDATE, DELETE')
       OR has_any_column_privilege(r.role_name, t.tbl, 'INSERT, UPDATE')`), '0');
});

// ---- run -----------------------------------------------------------------------------------------------------------
let failed = 0;
for (const c of cases) {
  try { await c.fn(); console.log(`PASS  ${c.id} [${c.kind}] ${c.name}`); } catch (e) {
    failed += 1;
    console.log(`FAIL  ${c.id} [${c.kind}] ${c.name}\n        -> ${String(e.message).split('\n')[0].slice(0, 400)}`);
  }
}
console.log(`${cases.length - failed} of ${cases.length} cases pass; ${failed} fail`);
if (failed) process.exit(1);
console.log('ONE_CHECK_ONE_RECEIPT_PROOF_PASS');
