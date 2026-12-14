#!/usr/bin/env node
/**
 * Database proof for issue #3629 (customer statements show available prepayment),
 * docs/plans/2026-12-13-statements-show-available-prepay-CONTRACT.md, section 4 and corrections C1, C2, C10, R1-R3.
 *
 * Runs against THIS checkout's private test copy only (same target checks as prove-one-check-one-receipt-local.mjs),
 * with invented farms, as real signed-in callers (role authenticated, auth.uid() set). Start the copy first:
 *   node scripts/local-app/walkthrough.mjs start     (stop it afterwards: ... walkthrough.mjs stop)
 * Run: node scripts/smoke/prove-statement-prepay-local.mjs
 *
 * Cases that need the migration (new keys, refusals) are RED before it; CONTROL cases pass before and after.
 * Prints STATEMENT_PREPAY_PROOF_PASS only when every case passes; exits 1 otherwise. OBSERVE cases print what the
 * database did for the rare administrative edge cases (R4) and never fail the run, so read their output.
 * P13b (live drift report) is NOT here: it runs read-only against the live database by an authorized person.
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
const { localSql } = await import('../local-app/e2e/local-db.ts');
target.assertCleanEnvironment();
const stateFile = resolve(root, 'scripts/local-app', target.STATE_FOLDER, 'local.env');
const state = Object.fromEntries(readFileSync(stateFile, 'utf8').split(/\r?\n/)
  .filter((line) => line.includes('=') && !line.startsWith('#')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
target.assertLocalState(state);

const q = (v) => (v === null || v === undefined ? 'NULL' : `'${String(v).replaceAll("'", "''")}'`);
const tag = randomUUID().slice(0, 6);
const today = localSql("SELECT (now() AT TIME ZONE 'America/Chicago')::date");
const daysAgo = (n) => localSql(`SELECT (now() AT TIME ZONE 'America/Chicago')::date - ${n}`);
const CUTOFF_DAYS = 1; // the "past statement date" used by the history cases: yesterday
const BACK = 3; // fixtures that must predate the cutoff are moved this many days back

// ---- actors --------------------------------------------------------------------------------------------------------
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
      VALUES (${q(id)}, ${q(email)}, ${q('Invented Statement ' + role)}, ${q(role)}, true);
    COMMIT;`);
  return id;
}
const office = actorFor('office', 'statement-prepay-office');
const rep = actorFor('sales_rep', 'statement-prepay-rep');

// ---- database helpers ----------------------------------------------------------------------------------------------
const asUser = (uid, body) => `BEGIN;
  SET LOCAL "request.jwt.claim.sub" TO ${q(uid)};
  SET LOCAL "request.jwt.claims" TO ${q(JSON.stringify({ sub: uid, role: 'authenticated' }))};
  SET LOCAL ROLE authenticated;
  ${body}
  COMMIT;`;
function call(uid, body) {
  try { return { ok: true, out: localSql(asUser(uid, body)) }; } catch (e) {
    return { ok: false, err: String(e.stderr ?? e.message ?? e) };
  }
}
const okResult = (r, what) => assert(r.ok, `${what} failed: ${r.err}`);
const jsonOf = (r) => JSON.parse(r.out);
const refusedWith = (r, code, what) => {
  assert(r.ok === false, `${what} was NOT refused (it printed ${String(r.out).slice(0, 200)})`);
  assert(new RegExp(code).test(r.err), `${what} was refused for the wrong reason: ${r.err.trim().slice(0, 300)}`);
};
/** Runs SQL as the database owner with triggers off (to move rows back in time or to damage them on purpose). */
const owner = (sql) => localSql(`BEGIN; SET LOCAL session_replication_role = replica; ${sql} COMMIT;`);

function newFarm(label) {
  const id = randomUUID();
  localSql(`INSERT INTO public.customers (id, farm_name, is_active) VALUES (${q(id)}, ${q(`Invented Statement ${label} ${tag}`)}, true)`);
  return { id, invoices: [], credits: [] };
}
/** An amount owed (a posted opening-balance invoice). back = days to move it into the past (invoice, posting, audit). */
function owe(farm, cents, back = 0) {
  const r = call(admin, `SELECT public.record_opening_balance(${q(farm.id)}, 'owed', ${cents}, ${q(today)}, NULL, 'Invented statement proof', ${q(randomUUID())}, true);`);
  okResult(r, 'opening balance owed');
  const invoice = jsonOf(r).invoice_id;
  farm.invoices.push(invoice);
  if (back) {
    owner(`UPDATE public.invoices SET invoice_date = invoice_date - ${back}, due_date = due_date - ${back},
             posted_at = posted_at - interval '${back} days', created_at = created_at - interval '${back} days' WHERE id = ${q(invoice)};
           UPDATE public.financial_audit_log SET created_at = created_at - interval '${back} days'
             WHERE entity_type = 'invoice' AND entity_id = ${q(invoice)};`);
  }
  return invoice;
}
/** Prepay on file (an opening credit). back = days to move its created/updated stamps into the past. */
function credit(farm, cents, back = 0) {
  const r = call(admin, `SELECT public.record_opening_balance(${q(farm.id)}, 'credit', ${cents}, ${q(today)}, NULL, 'Invented statement proof', ${q(randomUUID())}, true);`);
  okResult(r, 'opening balance credit');
  const id = jsonOf(r).prepay_credit_id;
  farm.credits.push(id);
  if (back) owner(`UPDATE public.prepay_credits SET created_at = now() - interval '${back} days', updated_at = now() - interval '${back} days' WHERE id = ${q(id)};`);
  return id;
}
/** An unapplied credit memo (a posted credit_memo invoice), as the existing statement smoke builds it. */
function memo(farm, cents) {
  const n = `[SMOKE]-3629-${tag}-${randomUUID().slice(0, 4)}`;
  localSql(`INSERT INTO public.invoices (invoice_number, customer_id, invoice_type, status, invoice_date, posted_at, total_amount_cents, created_by)
            VALUES (${q(n)}, ${q(farm.id)}, 'credit_memo', 'posted', ${q(today)}, now(), ${-cents}, ${q(admin)});`);
}
const applyPrepay = (uid, creditId, invoiceId, cents) =>
  call(uid, `SELECT public.apply_prepay_to_invoice(${q(creditId)}, ${q(invoiceId)}, ${cents}, auth.uid(), ${q(randomUUID())});`);
const payment = (farm, invoiceId, cents, ref) => call(admin,
  `SELECT public.allocate_payment(p_customer_id => ${q(farm.id)}, p_total_cents => ${cents}, p_payment_method => 'check', p_reference_number => ${q(ref)},
     p_check_number => ${q(ref)}, p_allocations => ${q(JSON.stringify([{ invoice_id: invoiceId, amount_cents: cents }]))}::jsonb, p_idempotency_key => ${q(randomUUID())});`);
const stmt = (uid, farm, date = today, mode = 'summary') =>
  call(uid, `SELECT public.get_detailed_statement_data(${q(farm.id)}, ${q(date)}, ${q(mode)});`);
const stmtOk = (farm, date, mode) => { const r = stmt(admin, farm, date, mode); okResult(r, 'statement'); return jsonOf(r); };
const cache = (farm) => Number(localSql(`SELECT prepay_balance_cents FROM public.customers WHERE id = ${q(farm.id)}`));
/** A customer whose statement at the past cutoff must keep working (control row: a guard that fires for everyone cannot pass). */
function controlStillWorks() {
  const c = newFarm('control');
  owe(c, 10001, BACK); credit(c, 2502, BACK);
  const s = stmtOk(c, daysAgo(CUTOFF_DAYS));
  assert.equal(s.prepay_available_cents, 2502, 'control customer lost its prepay figure');
}
const PAST = daysAgo(CUTOFF_DAYS);
const HIST = 'HISTORICAL_BALANCE_RECONSTRUCTION_UNAVAILABLE';

// ---- cases ---------------------------------------------------------------------------------------------------------
const cases = [];
const red = (id, name, fn) => cases.push({ id, name, kind: 'RED', fn });
const control = (id, name, fn) => cases.push({ id, name, kind: 'CONTROL', fn });
const observe = (id, name, fn) => cases.push({ id, name, kind: 'OBSERVE', fn });

red('P0', 'the migration is applied: the statement function returns the two new keys', () => {
  const def = localSql(`SELECT pg_get_functiondef('public.get_detailed_statement_data(uuid,date,text)'::regprocedure)`);
  assert(/amount_due_cents/.test(def) && /prepay_available_cents/.test(def) && /PREPAY_BALANCE_DRIFT/.test(def), 'function is the old definition');
});
red('P1', '$100.01 owed, $25.02 prepay, no memos: gross 10001, credits 0, prepay 2502, amount due 7499, net 10001; grants and attributes unchanged', () => {
  const farm = newFarm('P1'); owe(farm, 10001); credit(farm, 2502);
  const s = stmtOk(farm);
  assert.deepEqual([s.outstanding_balance_cents, s.open_credit_cents, s.prepay_available_cents, s.amount_due_cents, s.net_account_position_cents], [10001, 0, 2502, 7499, 10001]);
  const attrs = localSql(`SELECT json_build_object('secdef', prosecdef, 'vol', provolatile, 'cfg', proconfig, 'owner', pg_get_userbyid(proowner),
     'anon', has_function_privilege('anon', oid, 'EXECUTE'), 'auth', has_function_privilege('authenticated', oid, 'EXECUTE'),
     'pub', has_function_privilege('public', oid, 'EXECUTE'))
     FROM pg_proc WHERE oid = 'public.get_detailed_statement_data(uuid,date,text)'::regprocedure`);
  const a = JSON.parse(attrs);
  assert.equal(a.secdef, true); assert.equal(a.vol, 's'); assert.equal(a.anon, false); assert.equal(a.pub, false); assert.equal(a.auth, true);
  assert(a.cfg.some((c) => /search_path=.*public.*pg_temp/.test(c)), `search_path: ${a.cfg}`);
  assert.equal(a.owner, localSql(`SELECT pg_get_userbyid(proowner) FROM pg_proc WHERE oid = 'public.get_customer_ar_aging(uuid)'::regprocedure`), 'owner differs from sibling statement functions');
});
red('P2', '$25.00 credit memo and $10.00 prepay against $100.00 owed: amount due 6500, each counted once', () => {
  const farm = newFarm('P2'); owe(farm, 10000); memo(farm, 2500); credit(farm, 1000);
  const s = stmtOk(farm);
  assert.deepEqual([s.outstanding_balance_cents, s.open_credit_cents, s.prepay_available_cents, s.amount_due_cents], [10000, 2500, 1000, 6500]);
});
red('P3', 'prepay larger than the invoices ($150.00 vs $100.00): amount due -5000', () => {
  const farm = newFarm('P3'); owe(farm, 10000); credit(farm, 15000);
  assert.equal(stmtOk(farm).amount_due_cents, -5000);
});
red('P4', 'prepay partly applied ($125.03, $100.01 applied): gross 10001, prepay 2502, due 7499, applied part counted only in the invoice', () => {
  const farm = newFarm('P4'); const inv = owe(farm, 20002); const cr = credit(farm, 12503);
  okResult(applyPrepay(admin, cr, inv, 10001), 'apply prepay');
  const s = stmtOk(farm);
  assert.deepEqual([s.outstanding_balance_cents, s.prepay_available_cents, s.amount_due_cents], [10001, 2502, 7499]);
  assert.equal(cache(farm), 2502);
});
red('P5a', 'never-prepaid customer (cache 0, no credit rows): prepay 0 and amount due equals net position', () => {
  const farm = newFarm('P5a'); owe(farm, 10001);
  const s = stmtOk(farm);
  assert.deepEqual([s.prepay_available_cents, s.amount_due_cents, s.net_account_position_cents], [0, 10001, 10001]);
});
red('P5b', 'fully consumed credit (rows exist, sum 0): prepay 0, no refusal', () => {
  const farm = newFarm('P5b'); const inv = owe(farm, 8000); const cr = credit(farm, 5000);
  okResult(applyPrepay(admin, cr, inv, 5000), 'apply prepay');
  const s = stmtOk(farm);
  assert.deepEqual([s.outstanding_balance_cents, s.prepay_available_cents, s.amount_due_cents], [3000, 0, 3000]);
});
control('P6', 'a sales rep is refused; office and admin succeed', () => {
  const farm = newFarm('P6'); owe(farm, 10001);
  assert(stmt(rep, farm).ok === false, 'a sales rep was allowed to print a statement');
  okResult(stmt(office, farm), 'office'); okResult(stmt(admin, farm), 'admin');
});
control('P7', 'generating a statement (twice) changes no credit, application, invoice balance or cache', () => {
  const farm = newFarm('P7'); const inv = owe(farm, 20002); const cr = credit(farm, 12503);
  okResult(applyPrepay(admin, cr, inv, 10001), 'apply');
  const before = localSql(`SELECT json_build_object('credits', (SELECT json_agg(to_jsonb(p) ORDER BY id) FROM public.prepay_credits p WHERE customer_id = ${q(farm.id)}),
    'inv', (SELECT json_agg(json_build_object('id', id, 'bal', balance_cents, 'status', status) ORDER BY id) FROM public.invoices WHERE customer_id = ${q(farm.id)}),
    'cache', (SELECT prepay_balance_cents FROM public.customers WHERE id = ${q(farm.id)}))`);
  stmtOk(farm); stmtOk(farm, today, 'detailed');
  const after = localSql(`SELECT json_build_object('credits', (SELECT json_agg(to_jsonb(p) ORDER BY id) FROM public.prepay_credits p WHERE customer_id = ${q(farm.id)}),
    'inv', (SELECT json_agg(json_build_object('id', id, 'bal', balance_cents, 'status', status) ORDER BY id) FROM public.invoices WHERE customer_id = ${q(farm.id)}),
    'cache', (SELECT prepay_balance_cents FROM public.customers WHERE id = ${q(farm.id)}))`);
  assert.equal(after, before);
  const appCount = localSql(`SELECT count(*) FROM public.prepay_applications WHERE prepay_credit_id = ${q(farm.credits[0])}`);
  assert.equal(appCount, '1');
});
red('P8a', 'prepay received AFTER the statement date (earlier posted invoice): refused; a control customer still prints', () => {
  const farm = newFarm('P8a'); owe(farm, 10001, BACK); credit(farm, 2502); // credit created now, after yesterday's cutoff
  refusedWith(stmt(admin, farm, PAST), HIST, 'statement at yesterday');
  controlStillWorks();
});
red('P8b', 'prepay APPLIED after the statement date: refused', () => {
  const farm = newFarm('P8b'); const inv = owe(farm, 20002, BACK); const cr = credit(farm, 12503, BACK);
  okResult(applyPrepay(admin, cr, inv, 10001), 'apply now');
  refusedWith(stmt(admin, farm, PAST), HIST, 'statement at yesterday');
  controlStillWorks();
});
red('P8c', 'a payment recorded after the statement date: refused', () => {
  const farm = newFarm('P8c'); const inv = owe(farm, 20002, BACK); credit(farm, 2502, BACK);
  okResult(payment(farm, inv, 5000, '84001'), 'payment now');
  refusedWith(stmt(admin, farm, PAST), HIST, 'statement at yesterday');
  controlStillWorks();
});
red('P8d', 'a payment voided after the statement date (the payment itself dated before it): refused', () => {
  const farm = newFarm('P8d'); const inv = owe(farm, 20002, BACK); credit(farm, 2502, BACK);
  const p = payment(farm, inv, 5000, '84002'); okResult(p, 'payment');
  const setId = jsonOf(p).allocation_set_id;
  owner(`UPDATE public.allocation_sets SET created_at = created_at - interval '${BACK} days', updated_at = updated_at - interval '${BACK} days',
           payment_date = payment_date - ${BACK} WHERE id = ${q(setId)};`);
  okResult(stmt(admin, farm, PAST), 'statement before the void');
  okResult(call(admin, `SELECT public.void_payment(${q(setId)}, 'Invented proof void', auth.uid(), ${q(randomUUID())});`), 'void payment');
  refusedWith(stmt(admin, farm, PAST), HIST, 'statement at yesterday after the void');
  controlStillWorks();
});
red('P20', 'a returned check recorded after the statement date: refused', () => {
  const farm = newFarm('P20'); const inv = owe(farm, 20002, BACK); credit(farm, 2502, BACK);
  const p = payment(farm, inv, 5000, '84003'); okResult(p, 'payment');
  const setId = jsonOf(p).allocation_set_id;
  owner(`UPDATE public.allocation_sets SET created_at = created_at - interval '${BACK} days', updated_at = updated_at - interval '${BACK} days',
           payment_date = payment_date - ${BACK} WHERE id = ${q(setId)};`);
  okResult(stmt(admin, farm, PAST), 'statement before the return');
  okResult(call(admin, `SELECT public.record_returned_check(${q(setId)}, ${q(today)}, 'Invented proof bounce', auth.uid(), ${q(randomUUID())});`), 'returned check');
  refusedWith(stmt(admin, farm, PAST), HIST, 'statement at yesterday after the returned check');
  controlStillWorks();
});
red('P9', 'a refund (lowering a credit) after the statement date: refused', () => {
  const farm = newFarm('P9'); owe(farm, 10001, BACK); const cr = credit(farm, 5000, BACK);
  okResult(stmt(admin, farm, PAST), 'statement before the refund');
  okResult(call(admin, `SELECT public.record_outside_refund(${q(farm.id)}, 1000, ${q(today)}, ${q('RF' + tag)}, 'Invented proof refund', ${q(cr)}, auth.uid(), ${q(randomUUID())});`), 'refund');
  refusedWith(stmt(admin, farm, PAST), HIST, 'statement at yesterday after the refund');
  controlStillWorks();
});
control('P10', 'statement date before the first invoice, no prepay: no transactions, nothing to print', () => {
  const farm = newFarm('P10'); owe(farm, 10001);
  const s = stmtOk(farm, PAST);
  assert.equal(s.transactions.length, 0); assert.equal(s.prepay_available_cents, 0);
});
red('P11', 'date today, nothing changed: the prepay figure equals what Aging shows for the customer', () => {
  const farm = newFarm('P11'); owe(farm, 10001); credit(farm, 2502);
  const aging = call(admin, `SELECT prepay_balance_cents FROM public.get_customer_ar_aging(${q(farm.id)});`);
  okResult(aging, 'aging'); assert.equal(Number(aging.out), 2502);
  assert.equal(stmtOk(farm).prepay_available_cents, 2502);
});
control('P12', 'an old build keeps working: every old key is still there with the same meaning; the only new keys are the two additions', () => {
  const farm = newFarm('P12'); owe(farm, 10001); memo(farm, 1000); credit(farm, 2502);
  const s = stmtOk(farm);
  const oldKeys = ['customer', 'transactions', 'aging', 'outstanding_balance_cents', 'open_credit_cents', 'net_account_position_cents', 'as_of_date', 'mode'];
  assert.deepEqual(Object.keys(s).sort(), [...oldKeys, 'prepay_available_cents', 'amount_due_cents'].sort());
  assert.equal(s.net_account_position_cents, s.outstanding_balance_cents - s.open_credit_cents);
});
control('P13a', 'three-way equality for every customer: cached prepay = sum of credit balances = sum of the m9 recomputed balances', () => {
  const bad = localSql(`SELECT count(*) FROM (
    SELECT c.id, c.prepay_balance_cents AS cached,
           COALESCE(sum(pc.balance_cents), 0) AS summed,
           COALESCE(sum(public._prepay_credit_computed_balance_20270225(pc.id)), 0) AS computed
      FROM public.customers c LEFT JOIN public.prepay_credits pc ON pc.customer_id = c.id GROUP BY c.id) t
    WHERE cached IS DISTINCT FROM summed OR summed IS DISTINCT FROM computed`);
  assert.equal(bad, '0', `${bad} customers differ`);
});
control('P14', 'the new function body differs from the m8 body by added lines only', () => {
  const body = (file, start) => {
    const lines = readFileSync(resolve(root, 'supabase/migrations', file), 'utf8').split(/\r?\n/);
    const from = lines.findIndex((l, i) => i >= start && l.startsWith('CREATE OR REPLACE FUNCTION public.get_detailed_statement_data'));
    const to = lines.findIndex((l, i) => i > from && l === '$function$;');
    return lines.slice(from, to + 1);
  };
  const oldBody = body('20270405130000_m8_office_role.sql', 3800);
  const newBody = body('20270427150000_statement_amount_due_after_prepay.sql', 0);
  let j = 0; const added = [];
  for (const line of newBody) { if (j < oldBody.length && line === oldBody[j]) j += 1; else added.push(line); }
  assert.equal(j, oldBody.length, `an old line is missing or changed near: ${oldBody[j]}`);
  assert(added.length > 0 && added.length < 60, `${added.length} added lines`);
  assert(added.every((l) => /prepay|PREPAY|v_prepay|HISTORICAL|invoices i|customer_id|invoice_date|statement_invoice_was_posted_as_of|FROM|WHERE|AND|NOT EXISTS|THEN|SELECT|INTO|IF|END IF|^\s*$|--|\)|amount_due/.test(l)), 'an added line is not about prepay');
});
const moveCredit = (label, synced) => {
  const a = newFarm(`${label}a`); const b = newFarm(`${label}b`);
  owe(a, 10001, BACK); owe(b, 10001, BACK); const cr = credit(a, 3000, BACK);
  owner(`UPDATE public.prepay_credits SET customer_id = ${q(b.id)}, updated_at = now() WHERE id = ${q(cr)};`);
  if (synced) owner(`UPDATE public.customers SET prepay_balance_cents = 0 WHERE id = ${q(a.id)}; UPDATE public.customers SET prepay_balance_cents = 3000 WHERE id = ${q(b.id)};`);
  const out = [stmt(admin, a, PAST), stmt(admin, b, PAST)];
  // Leave the caches matching the credits so a rerun's P13a still holds.
  if (!synced) owner(`UPDATE public.customers SET prepay_balance_cents = 0 WHERE id = ${q(a.id)}; UPDATE public.customers SET prepay_balance_cents = 3000 WHERE id = ${q(b.id)};`);
  return out;
};
const say = (r) => (r.ok ? `prints prepay ${jsonOf(r).prepay_available_cents}` : `refused: ${r.err.trim().split('\n')[0].slice(0, 90)}`);
red('P15a', 'a credit moved to another customer after the date, cache left alone: both statements are refused (drift)', () => {
  const [sa, sb] = moveCredit('P15a', false);
  assert(!sa.ok && !sb.ok, `a moved credit must refuse both customers (old owner ${say(sa)}; new owner ${say(sb)})`);
});
observe('P15b', 'a credit moved to another customer after the date, cache edited in step: what each statement does', () => {
  const [sa, sb] = moveCredit('P15b', true);
  console.log(`        P15b old owner ${say(sa)}; new owner ${say(sb)}`);
});
const deleteCredit = (label, synced) => {
  const a = newFarm(label); owe(a, 10001, BACK); const cr = credit(a, 3000, BACK);
  owner(`DELETE FROM public.prepay_credits WHERE id = ${q(cr)};`);
  if (synced) owner(`UPDATE public.customers SET prepay_balance_cents = 0 WHERE id = ${q(a.id)};`);
  const out = stmt(admin, a, PAST);
  if (!synced) owner(`UPDATE public.customers SET prepay_balance_cents = 0 WHERE id = ${q(a.id)};`);
  return out;
};
red('P16a', 'a credit hard-deleted after the date, cache left alone: the statement is refused (drift)', () => {
  const r = deleteCredit('P16a', false);
  assert(!r.ok, `a deleted credit must refuse (${say(r)})`);
});
observe('P16b', 'a credit hard-deleted after the date, cache edited in step: what the statement does', () => {
  console.log(`        P16b ${say(deleteCredit('P16b', true))}`);
});
red('P19', 'a refund today: what is owed is unchanged and prepay drops by the refund (the refund line itself is on the Customer Statement tab, not in this statement)', () => {
  const farm = newFarm('P19'); owe(farm, 10001); const cr = credit(farm, 5000);
  okResult(call(admin, `SELECT public.record_outside_refund(${q(farm.id)}, 1000, ${q(today)}, ${q('RF19' + tag)}, 'Invented proof refund', ${q(cr)}, auth.uid(), ${q(randomUUID())});`), 'refund');
  const s = stmtOk(farm);
  assert.deepEqual([s.outstanding_balance_cents, s.prepay_available_cents, s.amount_due_cents], [10001, 4000, 6001]);
});
red('P17', 'a direct edit of the cached prepay balance trips the drift refusal (or the edit itself is blocked)', () => {
  const farm = newFarm('P17'); owe(farm, 10001); credit(farm, 2502);
  const f2 = newFarm('P17b'); owe(f2, 10001);
  // Put both caches back afterwards so a rerun's P13a (cache = sum of credits) still holds.
  const restore = () => owner(`UPDATE public.customers SET prepay_balance_cents = 2502 WHERE id = ${q(farm.id)}; UPDATE public.customers SET prepay_balance_cents = 0 WHERE id = ${q(f2.id)};`);
  try {
    let blocked = null;
    try { localSql(`UPDATE public.customers SET prepay_balance_cents = 9999 WHERE id = ${q(farm.id)};`); } catch (e) { blocked = String(e.stderr ?? e.message).trim().split('\n')[0]; }
    if (blocked) { console.log(`        P17 the edit itself is blocked: ${blocked.slice(0, 120)}`); return; }
    refusedWith(stmt(admin, farm), 'PREPAY_BALANCE_DRIFT', 'statement after a cache edit');
    owner(`UPDATE public.customers SET prepay_balance_cents = 500 WHERE id = ${q(f2.id)};`); // cache says 500, no credit rows
    refusedWith(stmt(admin, f2), 'PREPAY_BALANCE_DRIFT', 'statement with a cache and no credits');
  } finally { restore(); }
});
red('P21', 'prepay-only customer (no invoice): a past date is refused; today returns the figure with no transactions', () => {
  const farm = newFarm('P21'); credit(farm, 2502, BACK);
  refusedWith(stmt(admin, farm, PAST), HIST, 'past statement for a prepay-only customer');
  const s = stmtOk(farm);
  assert.deepEqual([s.transactions.length, s.prepay_available_cents], [0, 2502]);
});
red('P22', 'memo + prepay + partial payment: gross 15000, credits 3000, prepay 2000, amount due 10000', () => {
  const farm = newFarm('P22'); const inv = owe(farm, 20000); okResult(payment(farm, inv, 5000, '84004'), 'payment');
  memo(farm, 3000); credit(farm, 2000);
  const s = stmtOk(farm);
  assert.deepEqual([s.outstanding_balance_cents, s.open_credit_cents, s.prepay_available_cents, s.amount_due_cents, s.net_account_position_cents], [15000, 3000, 2000, 10000, 12000]);
});
red('BOUNDARY', 'amount table: prepay 0, 1, 2502, exactly the gross, 1 cent over, 999,999.99: amount due is always gross - credits - prepay', () => {
  const rows = [[0, 10001], [1, 10001], [2502, 10001], [10001, 10001], [10002, 10001], [99999999, 10001], [2502, 99999999]];
  for (const [prepay, owed] of rows) {
    const farm = newFarm(`B${prepay}`); owe(farm, owed); if (prepay) credit(farm, prepay);
    const s = stmtOk(farm);
    assert.equal(s.amount_due_cents, owed - prepay, `owed ${owed} prepay ${prepay}`);
    assert.equal(s.prepay_available_cents, prepay);
    assert(Number.isSafeInteger(s.amount_due_cents));
  }
});

// ---- run -----------------------------------------------------------------------------------------------------------
let failed = 0;
let observed = 0;
for (const c of cases) {
  try {
    await c.fn();
    if (c.kind === 'OBSERVE') { observed += 1; console.log(`OBSERVE  ${c.id} ${c.name}\n        OBSERVE, not asserted: admin direct-SQL path, no app screen does this`); } else console.log(`PASS  ${c.id} [${c.kind}] ${c.name}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL  ${c.id} [${c.kind}] ${c.name}\n        -> ${String(e.message).split('\n')[0].slice(0, 400)}`);
  }
}
const asserted = cases.length - observed;
console.log(`${asserted - failed} of ${asserted} asserted cases pass; ${failed} fail; ${observed} observed, not counted`);
if (failed) process.exit(1);
console.log('STATEMENT_PREPAY_PROOF_PASS');
