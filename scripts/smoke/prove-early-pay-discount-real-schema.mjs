#!/usr/bin/env node
/**
 * Real-schema proof for 20270420190000_early_pay_discount_at_payment.sql (billing plan M5: the early-pay discount
 * comes off when the invoice is paid in full by its discount date; Mason 2026-11-04 and the 4 Nov plan, Taha
 * 2026-12-01: the payment date counts).
 *
 * Builds the production baseline plus every post-baseline migration before the candidate in a network-disabled
 * PostgreSQL container (scripts/smoke/undo-paths/harness.mjs), adds an Office user, then copies that database
 * (CREATE DATABASE ... TEMPLATE) so the run starts clean. Money moves only through the app's own functions as the
 * signed-in user (allocate_payment, create_prepay_check_splits, apply_prepay_to_invoice, batch_apply_prepayments,
 * void_payment, record_returned_check, void_invoice, apply_write_off). Fixture shortcuts, each named where used:
 * posted invoices are inserted with triggers off (no sale chain), and a closed month is an accounting_periods row.
 *   BEFORE (red): set_invoice_early_pay_discount does not exist; nightly B23's shape (offer typed on the invoice,
 *                 $1,212.26 paid by the date) leaves $24.74 owed (rolled back).
 *   APPLY:  refused under autocommit and while a chemical sale already carries an offer; then POSTFLIGHT_OK; a second
 *           apply is refused.
 *   AFTER (green): the plan's 18 cases (Plans/2026-12-01 M5 early-pay discount plan.md, section 9) and the 8 Dec cases 19-25 (Sol H1, H2, H6; unpost clears the offer; final Sol S1-S3), each printed. M5_COLLECT=1 runs 19-25 to the end and lists every red one.
 *   ROLLBACK: scripts/smoke/early-pay-discount-reverse.sql is refused while early-pay rows exist; on a second clean
 *             copy it restores the old schema and the migration then applies again.
 *
 * Run: node scripts/smoke/prove-early-pay-discount-real-schema.mjs   (needs Docker; never touches live)
 * RED_ONLY=1 stops after BEFORE. UNDO_PATHS_CONTAINER=<name> reuses a container built to just before the candidate.
 * Prints EARLY_PAY_DISCOUNT_PROOF_PASS on success.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildContainer, removeContainer, seedUsers, docker, USERS, ROOT, NAME, id } from './undo-paths/harness.mjs';

const CANDIDATE = '20270420190000_early_pay_discount_at_payment.sql';
const MIGRATION_PATH = path.join(ROOT, 'supabase', 'migrations', CANDIDATE);
const RED_ONLY = process.env.RED_ONLY === '1' || !existsSync(MIGRATION_PATH);
const RUN = randomUUID().slice(0, 8);
const DB = `m5_${RUN}`;
const DB2 = `m5b_${RUN}`;
const ADMIN = USERS.admin;
const REP = USERS.rep;
const OFFICE = id('a5');

const psqlArgs = (user = 'postgres', db = DB) => ['exec', '-i', NAME, 'psql', '-U', user, '-d', db, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-A', '-t'];
const sql = (text, { user, db, allowFailure } = {}) => docker(psqlArgs(user, db), { input: text, allowFailure });
const val = (text, opts) => sql(text, opts).stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? '';
const claims = (uid) => `SELECT set_config('request.jwt.claims', '{"sub":"${uid}","role":"authenticated"}', true), set_config('request.jwt.claim.sub', '${uid}', true);`;
/** A committed call as the signed-in user; returns its single value. */
const as = (uid, expr) => val(`BEGIN; ${claims(uid)} SET LOCAL ROLE authenticated; SELECT (${expr})::text; COMMIT;`);
/** The error of a call that must fail (as the signed-in user); nothing is kept. */
const refusedAs = (uid, expr) => {
  const r = sql(`BEGIN; ${claims(uid)} SET LOCAL ROLE authenticated; SELECT (${expr})::text; ROLLBACK;`, { allowFailure: true });
  assert.notEqual(r.status, 0, `${expr} as ${uid} must be refused`);
  return r.stderr;
};
/** Fixture shortcut: rows written with triggers off (posted invoices without the sale chain, closed months). */
const fixture = (body, db = DB) => sql(`BEGIN; SET LOCAL session_replication_role = replica; ${body} COMMIT;`, { user: 'supabase_admin', db });
function applyFile(text, name, { oneTransaction = true, db = DB } = {}) {
  const host = path.join(tmpdir(), `m5-${RUN}-${name}`);
  writeFileSync(host, text, 'utf8');
  try { docker(['cp', host, `${NAME}:/tmp/m5-${RUN}-${name}`]); } finally { unlinkSync(host); }
  const r = docker(['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', db, '-X', '-q', '-v', 'ON_ERROR_STOP=1',
    ...(oneTransaction ? ['-1'] : []), '-f', `/tmp/m5-${RUN}-${name}`], { allowFailure: true });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}
function copyDb(name) {
  for (let i = 0; ; i += 1) {
    const r = sql(`SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE datname = 'postgres' AND pid <> pg_backend_pid()
        AND backend_type <> 'client backend';
      CREATE DATABASE ${name} TEMPLATE postgres OWNER postgres;`, { db: 'template1', user: 'supabase_admin', allowFailure: true });
    if (r.status === 0) return;
    assert.ok(i < 20 && /being accessed by other users/.test(r.stderr), r.stderr);
  }
}

// Customers and invoices (fresh ids per run).
const C = Object.fromEntries(['A', 'B', 'Cc', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z', 'Ab', 'Ac', 'Ad', 'Ae', 'Af']
  .map((k) => [k, randomUUID()]));
const I = {};
let T; // Chicago today, YYYY-MM-DD
const day = (n) => `(DATE '${T}' + ${n})`;
/** Fixture shortcut: a posted invoice, dated `invDay` days from today, due 30 days later. */
const invoice = (key, cust, cents, { invDay = -5, type = 'chemical_sale', salesman = null, taxCents = 0, group = null } = {}) => {
  I[key] = randomUUID();
  return `INSERT INTO public.invoices (id, customer_id, invoice_number, invoice_type, status, total_amount_cents, created_by,
      invoice_date, due_date, posted_by, posted_at, salesman_id, invoice_group_id)
    VALUES ('${I[key]}', '${C[cust]}', '[M5] ${key} ${RUN}', '${type}', 'posted', ${cents}, '${ADMIN}', ${day(invDay)},
      ${day(invDay + 30)}, '${ADMIN}', now(), ${salesman ? `'${salesman}'` : 'NULL'}, ${group ? `'${group}'` : 'NULL'});
    ${taxCents ? `INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price_cents, extended_cents, sort_order, charge_type)
      VALUES ('${I[key]}', 'Sales tax', 1, ${taxCents}, ${taxCents}, 99, 'sales_tax');` : ''}`;
};
const pay = (cust, cents, key, inv, payDay = 0, uid = ADMIN) => as(uid, `public.allocate_payment('${C[cust]}', ${cents}, 'check', 'M5-${key}', 'M5-${key}',
  ${day(payDay)}, 'm5', '[{"invoice_id":"${I[inv]}","amount_cents":${Math.min(cents, 1e15)}}]'::jsonb, '${uid}', 'm5-pay-${key}-${RUN}') ->> 'allocation_set_id'`);
const setOffer = (inv, rate, dateDay, key, uid = ADMIN) => as(uid, `public.set_invoice_early_pay_discount('${I[inv]}', ${rate}, ${dateDay === null ? 'NULL' : day(dateDay)}, 'm5-set-${key}-${RUN}')`);
const state = (inv) => val(`SELECT status || '|' || balance_cents || '|' || write_off_cents || '|' ||
  (SELECT count(*) FROM public.write_offs w WHERE w.invoice_id = i.id AND w.kind = 'early_pay_discount' AND w.reversed_at IS NULL) || '|' ||
  (SELECT count(*) FROM public.write_offs w WHERE w.invoice_id = i.id AND w.kind = 'early_pay_discount' AND w.reversed_at IS NOT NULL)
  FROM public.invoices i WHERE id = '${I[inv]}';`);

const REUSE = Boolean(process.env.UNDO_PATHS_CONTAINER);
const made = [];
try {
  if (!REUSE) {
    buildContainer({ stopBefore: CANDIDATE });
    seedUsers();
  }
  copyDb(DB); made.push(DB);
  sql(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES ('${OFFICE}', 'm5-office@example.invalid',
    '{"full_name":"[M5] Office","role":"office"}'::jsonb) ON CONFLICT (id) DO NOTHING;`);
  assert.equal(val(`SELECT role FROM public.profiles WHERE id = '${OFFICE}';`), 'office');
  T = val("SELECT (now() AT TIME ZONE 'America/Chicago')::date;");
  sql(`INSERT INTO public.customers (id, farm_name, is_active) VALUES ${Object.entries(C).map(([k, v]) => `('${v}', '[M5] Farm ${k} ${RUN}', true)`).join(', ')};`);

  // ---------------------------------------------------------------- BEFORE (red)
  assert.equal(val("SELECT to_regprocedure('public.set_invoice_early_pay_discount(uuid,numeric,date,text)') IS NULL;"), 't');
  assert.match(refusedAs(ADMIN, "public.get_invoice_early_pay(ARRAY[gen_random_uuid()])"), /function public\.get_invoice_early_pay\(uuid\[\]\) does not exist/);
  fixture(invoice('red', 'A', 123700));
  const red = val(`BEGIN;
    UPDATE public.invoices SET discount_earned_cents = 2474, discount_date = ${day(5)} WHERE id = '${I.red}';
    ${claims(ADMIN)} SET LOCAL ROLE authenticated;
    SELECT public.allocate_payment('${C.A}', 121226, 'check', 'RED', 'RED', ${day(0)}, 'm5', '[{"invoice_id":"${I.red}","amount_cents":121226}]'::jsonb, '${ADMIN}', 'm5-red-${RUN}');
    RESET ROLE;
    SELECT status || '|' || balance_cents FROM public.invoices WHERE id = '${I.red}';
    ROLLBACK;`);
  assert.equal(red, 'posted|2474', 'before M5 the discount is never taken');
  console.log('[before] red: set_invoice_early_pay_discount and get_invoice_early_pay do not exist; B23\'s shape ($24.74 offer typed on the invoice, $1,212.26 paid by the date) leaves posted with $24.74 owed');
  if (RED_ONLY) {
    console.log('\nRED_ONLY: stopped after BEFORE');
  } else {

  // ---------------------------------------------------------------- APPLY
  const MIGRATION = readFileSync(MIGRATION_PATH, 'utf8').replaceAll('\r\n', '\n');
  const REVERSE = readFileSync(path.join(ROOT, 'scripts', 'smoke', 'early-pay-discount-reverse.sql'), 'utf8').replaceAll('\r\n', '\n');
  const applied = () => val("SELECT count(*) FROM pg_proc WHERE proname IN ('set_invoice_early_pay_discount', 'get_invoice_early_pay', '_early_pay_discount_sync_20270410');");
  const auto = applyFile(MIGRATION, 'migration.sql', { oneTransaction: false });
  assert.notEqual(auto.status, 0);
  assert.match(auto.out, /M5_EARLY_PAY_PREFLIGHT: apply this file as ONE transaction/);
  assert.equal(applied(), '0');
  fixture(`UPDATE public.invoices SET discount_earned_cents = 2474, discount_date = ${day(5)} WHERE id = '${I.red}';`);
  const offered = applyFile(MIGRATION, 'migration.sql');
  assert.notEqual(offered.status, 0);
  assert.match(offered.out, /M5_EARLY_PAY_PREFLIGHT: 1 chemical-sale invoice\(s\) already carry an early-pay offer/);
  assert.equal(applied(), '0');
  fixture(`UPDATE public.invoices SET discount_earned_cents = 0, discount_date = NULL WHERE id = '${I.red}';`);
  const once = applyFile(MIGRATION, 'migration.sql');
  assert.equal(once.status, 0, once.out);
  assert.match(once.out, /M5_EARLY_PAY_POSTFLIGHT_OK/);
  const again = applyFile(MIGRATION, 'migration.sql');
  assert.notEqual(again.status, 0);
  assert.match(again.out, /M5_EARLY_PAY_PREFLIGHT: already applied/);
  console.log('[apply] refused under autocommit and while a chemical sale already carries an offer (nothing changed); POSTFLIGHT_OK; a second apply is refused');

  // ---------------------------------------------------------------- AFTER (green)
  const AUDIT = (inv, op) => val(`SELECT count(*) FROM public.financial_audit_log f JOIN public.write_offs w ON w.id = f.entity_id
    WHERE w.invoice_id = '${I[inv]}' AND f.operation_type = '${op}' AND f.new_values ->> 'kind' = 'early_pay_discount';`);

  // 1. B23
  fixture(invoice('b23', 'A', 123700));
  const set1 = JSON.parse(setOffer('b23', 2, 5, 'b23'));
  assert.equal(set1.offer_cents, 2474);
  assert.equal(set1.base_cents, 123700);
  assert.equal(state('b23'), 'posted|123700|0|0|0');
  const b23Set = pay('A', 121226, 'b23', 'b23');
  assert.equal(state('b23'), 'paid|0|2474|1|0');
  assert.equal(AUDIT('b23', 'write_off_applied'), '1');
  assert.equal(val(`SELECT reason || '|' || created_by FROM public.write_offs WHERE invoice_id = '${I.b23}';`),
    `Early-pay discount: paid in full by ${val(`SELECT to_char(${day(5)}, 'MM/DD/YYYY');`)}|${ADMIN}`);
  const read1 = JSON.parse(as(ADMIN, `public.get_invoice_early_pay(ARRAY['${I.b23}']::uuid[])`))[0];
  assert.equal(read1.paid_on, T);
  assert.equal(read1.taken_cents, 2474);
  assert.equal(read1.blocked, null);
  console.log('[1] B23: admin sets 2% = $24.74 by today+5; a $1,212.26 check dated today: paid, $0.00 owed, one early-pay write-off row ($24.74, reason names the date, who), one write_off_applied audit row');

  // 2. part payment
  fixture(invoice('part', 'B', 123700));
  setOffer('part', 2, 5, 'part');
  pay('B', 50000, 'part', 'part');
  assert.equal(state('part'), 'posted|73700|0|0|0');
  console.log('[2] part payment $500.00: $737.00 owed, no discount');

  // 3. two payments by the date
  pay('B', 71226, 'part2', 'part');
  assert.equal(state('part'), 'paid|0|2474|1|0');
  console.log('[3] $500.00 then $712.26, both by the date: taken on the second, $0.00 owed');

  // 4. late, and a backdated completing check while an earlier payment is after the date
  fixture(invoice('late', 'Cc', 123700, { invDay: -10 }));
  setOffer('late', 2, -1, 'late');
  pay('Cc', 121226, 'late', 'late');
  assert.equal(state('late'), 'posted|2474|0|0|0');
  fixture(invoice('back', 'D', 123700, { invDay: -10 }));
  setOffer('back', 2, -3, 'back');
  pay('D', 50000, 'back1', 'back', 0);
  pay('D', 71226, 'back2', 'back', -4);
  assert.equal(state('back'), 'posted|2474|0|0|0');
  console.log('[4] check dated after the discount date: no discount, $24.74 owed; a backdated completing check while an earlier payment is dated after the date: no discount');

  // 5. one cent short; full price
  fixture(invoice('short', 'E', 123700) + invoice('full', 'E', 123700));
  setOffer('short', 2, 5, 'short');
  setOffer('full', 2, 5, 'full');
  pay('E', 121225, 'short', 'short');
  assert.equal(state('short'), 'posted|2475|0|0|0');
  pay('E', 123700, 'full', 'full');
  assert.equal(state('full'), 'paid|0|0|0|0');
  console.log('[5] $1,212.25 (one cent short): $24.75 owed, no discount; $1,237.00 (full price): paid, no discount row');

  // 6. prepay, single and batch apply (Q2)
  fixture(invoice('pp1', 'F', 123700) + invoice('pp2', 'F', 123700));
  setOffer('pp1', 2, 5, 'pp1');
  setOffer('pp2', 2, 5, 'pp2');
  as(ADMIN, `public.create_prepay_check_splits('${C.F}', 'M5-PP', '[{"label":"A","amount_cents":300000}]'::jsonb, '${ADMIN}', 'm5-pp-${RUN}')`);
  const credit = val(`SELECT id FROM public.prepay_credits WHERE customer_id = '${C.F}';`);
  as(ADMIN, `public.apply_prepay_to_invoice('${credit}', '${I.pp1}', 121226, '${ADMIN}', 'm5-pp1-${RUN}')`);
  assert.equal(state('pp1'), 'paid|0|2474|1|0');
  as(ADMIN, `public.batch_apply_prepayments('[{"prepay_credit_id":"${credit}","invoice_id":"${I.pp2}","amount_cents":121226}]'::jsonb, '${ADMIN}', 'm5-pp2-${RUN}')`);
  assert.equal(state('pp2'), 'paid|0|2474|1|0');
  console.log('[6] $1,212.26 of prepay applied by the date: taken, single apply and batch apply (Q2, recommended)');

  // 7. a write-off is not a payment; credit applied alone never takes it
  fixture(invoice('wo', 'G', 123700));
  setOffer('wo', 2, 5, 'wo');
  as(ADMIN, `public.apply_write_off('${I.wo}', 121226, 'bad debt', '${ADMIN}', 'm5-wo-${RUN}')`);
  assert.equal(state('wo'), 'posted|2474|121226|0|0');
  fixture(invoice('cm', 'G', 123700));
  setOffer('cm', 2, 5, 'cm');
  sql(`UPDATE public.invoices SET credit_applied_cents = 121226 WHERE id = '${I.cm}';`); // triggers on, no money in
  assert.equal(state('cm'), 'posted|2474|0|0|0');
  console.log('[7] a write-off down to $24.74 and a credit applied down to $24.74 (no money in): not taken');

  // 7b (Sol r1 HIGH 1, 2): a write-off or money the rule cannot date never supplies part of "paid in full"
  fixture(invoice('wo1', 'G', 123700) + invoice('legacy', 'G', 123700));
  setOffer('wo1', 2, 5, 'wo1');
  setOffer('legacy', 2, 5, 'legacy');
  as(ADMIN, `public.apply_write_off('${I.wo1}', 121225, 'bad debt', '${ADMIN}', 'm5-wo1-${RUN}')`);
  pay('G', 1, 'wo1', 'wo1');
  assert.equal(state('wo1'), 'posted|2474|121225|0|0');
  fixture(`UPDATE public.invoices SET paid_amount_cents = 50000 WHERE id = '${I.legacy}';`);
  pay('G', 71226, 'legacy', 'legacy');
  assert.equal(state('legacy'), 'posted|2474|0|0|0');
  const blocked = JSON.parse(as(ADMIN, `public.get_invoice_early_pay(ARRAY['${I.wo1}', '${I.legacy}']::uuid[])`));
  assert.deepEqual(blocked.map((b) => b.blocked).sort(), ['unmatched_money', 'write_off']);
  console.log('[7b] a $1,212.25 write-off then a one-cent check, and $500.00 of money with no payment row (legacy or hand edit) then a timely $712.26: not taken; the read names why (write_off, unmatched_money)');

  // 7c (Sol r1 MED 6): voiding the late payment that spoiled it lets the timely one earn it
  fixture(invoice('lateVoid', 'G', 123700, { invDay: -10 }));
  setOffer('lateVoid', 2, -1, 'lateVoid');
  const lateSet = pay('G', 2474, 'lateVoid1', 'lateVoid', 0);
  pay('G', 121226, 'lateVoid2', 'lateVoid', -2);
  assert.equal(state('lateVoid'), 'paid|0|0|0|0');
  as(ADMIN, `public.void_payment('${lateSet}', 'entered by mistake', '${ADMIN}', 'm5-latevoid-${RUN}')`);
  assert.equal(state('lateVoid'), 'paid|0|2474|1|0');
  console.log('[7c] a late $24.74 check and a timely $1,212.26 one: paid in full, no discount; the late check voided: the timely one takes the $24.74');

  // 7d (Sol r2 HIGH 3): a discount already taken is judged again at commit; the timely check voided and replaced by a
  // late one in the same transaction gives it back.
  fixture(invoice('swap', 'V', 123700, { invDay: -10 }));
  setOffer('swap', 2, -1, 'swap');
  const swapSet = pay('V', 121226, 'swap1', 'swap', -2);
  assert.equal(state('swap'), 'paid|0|2474|1|0');
  sql(`BEGIN; ${claims(ADMIN)} SET LOCAL ROLE authenticated;
    SELECT public.void_payment('${swapSet}', 'replaced', '${ADMIN}', 'm5-swap-void-${RUN}');
    SELECT public.allocate_payment('${C.V}', 121226, 'check', 'M5-swap2', 'M5-swap2', ${day(0)}, 'm5',
      '[{"invoice_id":"${I.swap}","amount_cents":121226}]'::jsonb, '${ADMIN}', 'm5-pay-swap2-${RUN}');
    COMMIT;`);
  assert.equal(state('swap'), 'posted|2474|0|0|1');
  assert.equal(AUDIT('swap', 'write_off_reversed'), '1');
  console.log('[7d] taken by a timely $1,212.26 check; in one transaction that check voided and a $1,212.26 check dated after the date recorded: given back, $24.74 owed');

  // 7e (Sol r2 HIGH 4): write_off_cents with no write-off row behind it (legacy or a hand edit) blocks it too.
  fixture(invoice('ghost', 'W', 123700));
  setOffer('ghost', 2, 5, 'ghost');
  fixture(`UPDATE public.invoices SET write_off_cents = 121225 WHERE id = '${I.ghost}';`);
  pay('W', 1, 'ghost', 'ghost');
  assert.equal(state('ghost'), 'posted|2474|121225|0|0');
  assert.equal(JSON.parse(as(ADMIN, `public.get_invoice_early_pay(ARRAY['${I.ghost}']::uuid[])`))[0].blocked, 'write_off');
  console.log('[7e] $1,212.25 in write_off_cents with no write-off row, then a timely one-cent check: not taken; the read names why (write_off)');

  // 8. void_payment gives it back
  fixture(invoice('void', 'H', 123700));
  setOffer('void', 2, 5, 'void');
  const voidSet = pay('H', 121226, 'void', 'void');
  assert.equal(state('void'), 'paid|0|2474|1|0');
  as(ADMIN, `public.void_payment('${voidSet}', 'entered twice', '${ADMIN}', 'm5-void-${RUN}')`);
  assert.equal(state('void'), 'posted|123700|0|0|1');
  assert.equal(AUDIT('void', 'write_off_reversed'), '1');
  console.log('[8] void_payment of the completing check: given back, $1,237.00 owed, the row reversed (who, when, why), one write_off_reversed audit row');

  // 9. returned check in the open month, then a new check by the date
  fixture(invoice('ret', 'I', 123700));
  setOffer('ret', 2, 5, 'ret');
  const retSet = pay('I', 121226, 'ret', 'ret');
  as(ADMIN, `public.record_returned_check('${retSet}', ${day(0)}, 'NSF', '${ADMIN}', 'm5-ret-${RUN}', NULL)`);
  assert.equal(state('ret'), 'posted|123700|0|0|1');
  pay('I', 121226, 'ret2', 'ret');
  assert.equal(state('ret'), 'paid|0|2474|1|1');
  console.log('[9] returned check (open month): given back, $1,237.00 owed; a new $1,212.26 check by the date takes it again');

  // 10. returned check after the discount's month is closed
  fixture(invoice('closed', 'J', 123700));
  setOffer('closed', 2, 5, 'closed');
  const closedSet = pay('J', 121226, 'closed', 'closed');
  const lastMonth = val(`SELECT (date_trunc('month', DATE '${T}') - interval '1 month')::date;`);
  fixture(`UPDATE public.allocation_sets SET payment_date = DATE '${lastMonth}' + 20 WHERE id = '${closedSet}';
    UPDATE public.invoices SET invoice_date = DATE '${lastMonth}' + 1, discount_date = DATE '${lastMonth}' + 25 WHERE id = '${I.closed}';
    UPDATE public.write_offs SET created_at = (DATE '${lastMonth}' + 20)::timestamp AT TIME ZONE 'America/Chicago' + interval '12 hours' WHERE invoice_id = '${I.closed}';
    INSERT INTO public.accounting_periods (period_start, period_end, status) VALUES (DATE '${lastMonth}', (DATE '${lastMonth}' + interval '1 month - 1 day')::date, 'closed');`);
  const before10 = val(`SELECT to_jsonb(w) FROM public.write_offs w WHERE invoice_id = '${I.closed}';`);
  as(ADMIN, `public.record_returned_check('${closedSet}', ${day(0)}, 'NSF', '${ADMIN}', 'm5-closed-${RUN}', NULL)`);
  assert.equal(state('closed'), 'posted|121226|2474|1|0');
  assert.equal(val(`SELECT to_jsonb(w) FROM public.write_offs w WHERE invoice_id = '${I.closed}';`), before10);
  assert.equal(val(`SELECT count(*) FROM public.money_reversals WHERE allocation_set_id = '${closedSet}';`), '1');
  console.log('[10] returned check after the discount\'s month closed: the return records, $1,212.26 owed again, the discount row untouched (known limit: never write a closed month)');
  fixture(`DELETE FROM public.accounting_periods WHERE period_start = DATE '${lastMonth}';`);

  // 11. void_payment then void_invoice (KI-99): nothing left active
  fixture(invoice('vinv2', 'K', 123700));
  setOffer('vinv2', 2, 5, 'vinv2');
  const vSet = pay('K', 121226, 'vinv2', 'vinv2');
  as(ADMIN, `public.void_payment('${vSet}', 'to void the invoice', '${ADMIN}', 'm5-vinv-p-${RUN}')`);
  pay('K', 121226, 'vinv2b', 'vinv2');
  assert.equal(state('vinv2'), 'paid|0|2474|1|1');
  const vSet2 = val(`SELECT id FROM public.allocation_sets WHERE check_number = 'M5-vinv2b';`);
  as(ADMIN, `public.void_payment('${vSet2}', 'to void the invoice', '${ADMIN}', 'm5-vinv-p2-${RUN}')`);
  as(ADMIN, `public.void_invoice('${I.vinv2}', 'wrong customer', 'm5-vinv-${RUN}')`);
  assert.equal(val(`SELECT status || '|' || write_off_cents FROM public.invoices WHERE id = '${I.vinv2}';`), 'voided|0');
  assert.equal(val(`SELECT count(*) FILTER (WHERE reversed_at IS NULL) || '|' || count(*) FROM public.write_offs WHERE invoice_id = '${I.vinv2}';`), '0|2');
  console.log('[11] taken, given back by a void, taken again by a new check, given back again; then void_invoice: both early-pay rows reversed, none active, write_off_cents $0.00');

  // 12. replay; one active row only
  fixture(invoice('rp', 'L', 123700));
  setOffer('rp', 2, 5, 'rp');
  const first = pay('L', 121226, 'rp', 'rp');
  const replay = pay('L', 121226, 'rp', 'rp');
  assert.equal(replay, first);
  assert.equal(state('rp'), 'paid|0|2474|1|0');
  const dup = sql(`INSERT INTO public.write_offs (invoice_id, customer_id, amount_cents, reason, kind) VALUES ('${I.rp}', '${C.L}', 1, 'x', 'early_pay_discount');`, { allowFailure: true });
  assert.match(dup.stderr, /write_offs_one_active_early_pay/);
  const badKind = sql(`INSERT INTO public.write_offs (invoice_id, customer_id, amount_cents, reason, kind) VALUES ('${I.rp}', '${C.L}', 1, 'x', 'other');`, { allowFailure: true });
  assert.match(badKind.stderr, /write_offs_kind_check/);
  console.log('[12] the same check replayed (same key): the first answer, one discount row; a second active early-pay row and an unknown kind are refused by the database');

  // 13. split: each payer's own invoice
  const group = randomUUID();
  fixture(invoice('farmer', 'M', 61850, { group }) + invoice('landlord', 'N', 61850, { group }));
  setOffer('farmer', 2, 5, 'farmer');
  setOffer('landlord', 2, -1, 'landlord');
  pay('M', 60613, 'farmer', 'farmer');
  pay('N', 60613, 'landlord', 'landlord');
  assert.equal(state('farmer'), 'paid|0|1237|1|0');
  assert.equal(state('landlord'), 'posted|1237|0|0|0');
  console.log('[13] split sale: farmer pays $606.13 by his date and gets $12.37 off; landlord pays after his date and still owes $12.37');

  // 14. commission (#2149) unchanged; payouts still off
  const month = `DATE '${T.slice(0, 8)}01', (DATE '${T.slice(0, 8)}01' + interval '1 month - 1 day')::date`;
  const comBefore = val(`SELECT earned_cents || '|' || paid_count FROM public._report_commission_cents_20270203(${month});`);
  fixture(invoice('com', 'P', 123700));
  setOffer('com', 2, 5, 'com');
  pay('P', 121226, 'com', 'com');
  assert.equal(state('com'), 'paid|0|2474|1|0');
  assert.equal(val(`SELECT earned_cents || '|' || paid_count FROM public._report_commission_cents_20270203(${month});`), comBefore);
  assert.equal(val('SELECT public._commission_payouts_enabled();'), 'f');
  console.log(`[14] commission: the billed-share figure for the month is unchanged by a discount (${comBefore}); payout batches stay off until M16`);

  // 14b (Sol r2 HIGH 5; Taha 2026-12-01: an offer set after an on-time payment settles at once): the rest owed equals
  // the new offer and every payment is dated by its date: taken now. A payment dated after it: refused, nothing kept.
  fixture(invoice('whole', 'P', 123700) + invoice('wholeLate', 'X', 123700, { invDay: -10 }));
  pay('P', 121226, 'whole', 'whole');
  const settled = JSON.parse(setOffer('whole', 2, 5, 'whole'));
  assert.deepEqual([settled.offer_cents, settled.taken_cents], [2474, 2474]);
  assert.equal(state('whole'), 'paid|0|2474|1|0');
  assert.equal(AUDIT('whole', 'write_off_applied'), '1');
  assert.equal(val(`SELECT count(*) FROM public.financial_audit_log WHERE entity_id = '${I.whole}' AND new_values ->> 'kind' = 'early_pay_offer';`), '1');
  pay('X', 121226, 'wholeLate', 'wholeLate', -2);
  assert.match(refusedAs(ADMIN, `public.set_invoice_early_pay_discount('${I.wholeLate}', 2, ${day(-5)}, 'm5-wholelate-${RUN}')`), /EARLY_PAY_NOT_EARNED: .*dated after/);
  assert.equal(state('wholeLate'), 'posted|2474|0|0|0');
  assert.equal(val(`SELECT discount_earned_cents FROM public.invoices WHERE id = '${I.wholeLate}';`), '0');
  console.log('[14b] $1,212.26 paid on time, then the admin sets 2% ($24.74, the rest owed): taken at once (paid, one write_off_applied row); the same with the payment dated after the new date: refused (EARLY_PAY_NOT_EARNED), no offer kept');

  // 15. who
  fixture(invoice('rep', 'Q', 123700, { salesman: REP }) + invoice('other', 'Q', 50000));
  assert.match(refusedAs(REP, `public.set_invoice_early_pay_discount('${I.rep}', 2, ${day(5)}, 'm5-rep-${RUN}')`), /EARLY_PAY_ADMIN_ONLY/);
  assert.match(refusedAs(OFFICE, `public.set_invoice_early_pay_discount('${I.rep}', 2, ${day(5)}, 'm5-off-${RUN}')`), /EARLY_PAY_ADMIN_ONLY/);
  assert.match(refusedAs(ADMIN, `public.set_invoice_early_pay_discount('${I.rep}', 2, ${day(5)}, NULL)`), /IDEMPOTENCY/);
  setOffer('rep', 2, 5, 'rep');
  pay('Q', 121226, 'rep', 'rep', 0, REP);
  assert.equal(state('rep'), 'paid|0|2474|1|0');
  assert.equal(as(REP, `(SELECT count(*) FROM public.write_offs WHERE invoice_id = '${I.rep}')`), '0');
  const repRead = JSON.parse(as(REP, `public.get_invoice_early_pay(ARRAY['${I.rep}', '${I.other}']::uuid[])`));
  assert.deepEqual(repRead.map((r) => [r.invoice_id, r.offer_cents, r.taken_cents, Number(r.rate_pct)]), [[I.rep, 2474, 2474, 2]]);
  const officeRead = JSON.parse(as(OFFICE, `public.get_invoice_early_pay(ARRAY['${I.rep}', '${I.other}']::uuid[])`));
  assert.equal(officeRead.length, 2);
  for (const who of [USERS.driver, USERS.applicator]) {
    assert.equal(as(who, `public.get_invoice_early_pay(ARRAY['${I.rep}']::uuid[])`), '[]');
  }
  const anon = sql(`BEGIN; SET LOCAL ROLE anon; SELECT public.get_invoice_early_pay(ARRAY['${I.rep}']::uuid[]); ROLLBACK;`, { allowFailure: true });
  assert.match(anon.stderr, /permission denied for function get_invoice_early_pay/);
  const internal = sql(`BEGIN; ${claims(ADMIN)} SET LOCAL ROLE authenticated; SELECT public._early_pay_discount_sync_20270410('${I.rep}', true); ROLLBACK;`, { allowFailure: true });
  assert.match(internal.stderr, /permission denied for function _early_pay_discount_sync_20270410/);
  console.log('[15] who: a rep and Office cannot set the offer (EARLY_PAY_ADMIN_ONLY), a key is required; a rep\'s own payment takes it (rule-based); the rep reads no write-off row but get_invoice_early_pay shows the discount on his invoice only; Office reads both; driver and applicator get none; anon and the internal rule are closed');

  // 16. field invoice: unchanged
  fixture(invoice('field', 'R', 123700, { type: 'field_application' }) + `UPDATE public.invoices SET discount_earned_cents = 2474, discount_date = ${day(5)} WHERE invoice_number = '[M5] field ${RUN}';`);
  pay('R', 121226, 'field', 'field');
  assert.equal(state('field'), 'posted|2474|0|0|0');
  assert.match(refusedAs(ADMIN, `public.set_invoice_early_pay_discount('${I.field}', 2, ${day(5)}, 'm5-field-${RUN}')`), /EARLY_PAY_INVOICE_NOT_OPEN/);
  console.log('[16] field-application invoice with an owner-typed $24.74, paid down to it: never taken; the set call refuses it (Mason\'s lane)');

  // 17. base and rounding; validation; remove
  fixture(invoice('tax', 'S', 130000, { taxCents: 6575 }));
  const taxed = JSON.parse(setOffer('tax', 2, 5, 'tax'));
  assert.deepEqual([taxed.base_cents, taxed.offer_cents], [123425, 2469]);
  assert.match(refusedAs(ADMIN, `public.set_invoice_early_pay_discount('${I.tax}', 2.005, ${day(5)}, 'm5-v1-${RUN}')`), /EARLY_PAY_RATE_INVALID/);
  assert.match(refusedAs(ADMIN, `public.set_invoice_early_pay_discount('${I.tax}', 100, ${day(5)}, 'm5-v2-${RUN}')`), /EARLY_PAY_RATE_INVALID/);
  assert.match(refusedAs(ADMIN, `public.set_invoice_early_pay_discount('${I.tax}', 2, ${day(-30)}, 'm5-v3-${RUN}')`), /EARLY_PAY_DATE_BEFORE_INVOICE/);
  assert.match(refusedAs(ADMIN, `public.set_invoice_early_pay_discount('${I.tax}', 2, NULL, 'm5-v4-${RUN}')`), /EARLY_PAY_DATE_REQUIRED/);
  assert.match(refusedAs(ADMIN, `public.set_invoice_early_pay_discount('${I.tax}', 2, 'infinity'::date, 'm5-v9-${RUN}')`), /EARLY_PAY_DATE_REQUIRED/);
  assert.match(refusedAs(ADMIN, `public.set_invoice_early_pay_discount('${I.tax}', 0.0001, ${day(5)}, 'm5-v5-${RUN}')`), /EARLY_PAY_RATE_INVALID/);
  assert.match(refusedAs(ADMIN, `public.set_invoice_early_pay_discount('${I.b23}', 3, ${day(5)}, 'm5-v6-${RUN}')`), /EARLY_PAY_INVOICE_NOT_OPEN/);
  fixture(invoice('small', 'S', 1000));
  assert.match(refusedAs(ADMIN, `public.set_invoice_early_pay_discount('${I.small}', 0.01, ${day(5)}, 'm5-v8-${RUN}')`), /EARLY_PAY_AMOUNT_ZERO/);
  pay('S', 990, 'small', 'small');
  assert.match(refusedAs(ADMIN, `public.set_invoice_early_pay_discount('${I.small}', 50, ${day(5)}, 'm5-v7-${RUN}')`), /EARLY_PAY_ABOVE_BALANCE: .*more than the balance/);
  const removed = JSON.parse(setOffer('tax', 0, null, 'tax-rm'));
  assert.equal(removed.offer_cents, 0);
  assert.equal(val(`SELECT discount_earned_cents || '|' || COALESCE(discount_date::text, 'none') FROM public.invoices WHERE id = '${I.tax}';`), '0|none');
  assert.equal(val(`SELECT count(*) FROM public.financial_audit_log WHERE entity_id = '${I.tax}' AND new_values ->> 'kind' = 'early_pay_offer';`), '2');
  const replaySet = setOffer('tax', 0, null, 'tax-rm');
  assert.equal(JSON.parse(replaySet).offer_cents, 0);
  assert.match(refusedAs(ADMIN, `public.set_invoice_early_pay_discount('${I.tax}', 1, ${day(5)}, 'm5-set-tax-rm-${RUN}')`), /IDEMPOTENCY_INTENT_MISMATCH/);
  console.log('[17] base = total less sales tax ($1,300.00 - $65.75 = $1,234.25), 2% = $24.685 -> $24.69 half up; refused: 2.005%, 100%, a date before the invoice, no date, a rate rounding to $0, a paid invoice, an offer above the balance; rate 0 removes it; two audit rows; the same key replays, a changed request is refused');

  // 18. M7: an invoice of a closed month
  fixture(invoice('m7', 'T', 123700));
  setOffer('m7', 2, 5, 'm7');
  fixture(`UPDATE public.invoices SET invoice_date = DATE '${lastMonth}' + 3 WHERE id = '${I.m7}';
    INSERT INTO public.accounting_periods (period_start, period_end, status) VALUES (DATE '${lastMonth}', (DATE '${lastMonth}' + interval '1 month - 1 day')::date, 'closed');`);
  pay('T', 121226, 'm7', 'm7');
  assert.equal(state('m7'), 'paid|0|2474|1|0');
  fixture(invoice('m7b', 'U', 123700));
  fixture(`UPDATE public.invoices SET invoice_date = DATE '${lastMonth}' + 3 WHERE id = '${I.m7b}';`);
  assert.match(refusedAs(ADMIN, `public.set_invoice_early_pay_discount('${I.m7b}', 2, ${day(5)}, 'm5-m7b-${RUN}')`), /closed accounting period/);
  console.log('[18] M7: an invoice of a closed month paid on time this month takes its discount (closed-month invoice money fields only); setting an offer on a closed-month invoice is refused');

  // ---------------------------------------------------------------- 8 Dec fixes (Taha's triage of the final Sol and
  // Mason's 2 Dec review). M5_COLLECT=1 prints each failure and carries on, so one run shows every red case.
  fixture(`DELETE FROM public.accounting_periods WHERE period_start = DATE '${lastMonth}';`); // case 18 closed it
  const collected = [];
  const fix = (label, fn) => {
    try { fn(); } catch (e) {
      if (process.env.M5_COLLECT !== '1') throw e;
      collected.push(label);
      console.log(`[red] ${label}: ${String(e.message).split('\n').slice(0, 6).join(' / ')}`);
    }
  };

  // 19 (Sol H1): today's month closed, a check dated in an open month: the payment saves, no discount, the read says why.
  fix('19', () => {
    const lm = val(`SELECT (date_trunc('month', DATE '${T}') - interval '1 month')::date;`);
    const thisMonth = val(`SELECT date_trunc('month', DATE '${T}')::date;`);
    I.h1 = randomUUID();
    fixture(`INSERT INTO public.invoices (id, customer_id, invoice_number, invoice_type, status, total_amount_cents, created_by,
        invoice_date, due_date, posted_by, posted_at)
      VALUES ('${I.h1}', '${C.Y}', '[M5] h1 ${RUN}', 'chemical_sale', 'posted', 123700, '${ADMIN}', DATE '${lm}' + 1, DATE '${lm}' + 31, '${ADMIN}', now());`);
    as(ADMIN, `public.set_invoice_early_pay_discount('${I.h1}', 2, DATE '${lm}' + 25, 'm5-h1-set-${RUN}')`);
    fixture(`INSERT INTO public.accounting_periods (period_start, period_end, status) VALUES (DATE '${thisMonth}', (DATE '${thisMonth}' + interval '1 month - 1 day')::date, 'closed');`);
    try {
      const r = sql(`BEGIN; ${claims(ADMIN)} SET LOCAL ROLE authenticated;
        SELECT public.allocate_payment('${C.Y}', 121226, 'check', 'M5-h1', 'M5-h1', DATE '${lm}' + 20, 'm5',
          '[{"invoice_id":"${I.h1}","amount_cents":121226}]'::jsonb, '${ADMIN}', 'm5-pay-h1-${RUN}');
        COMMIT;`, { allowFailure: true });
      assert.equal(r.status, 0, `the timely payment must save: ${r.stderr}`);
      assert.equal(state('h1'), 'posted|2474|0|0|0');
      assert.equal(JSON.parse(as(ADMIN, `public.get_invoice_early_pay(ARRAY['${I.h1}']::uuid[])`))[0].blocked, 'month_closed');
    } finally {
      fixture(`DELETE FROM public.accounting_periods WHERE period_start = DATE '${thisMonth}';`);
    }
  });
  console.log('[19] today\'s month closed, a $1,212.26 check dated in last (open) month by the date: the payment saves, no discount ($24.74 owed), the read says month_closed (Sol H1)');

  // 20 (Sol H2; Taha 2026-12-08): a credit counts only if applied on or before the discount date.
  fix('20', () => {
    fixture(invoice('lc', 'Z', 123700, { invDay: -10 }) + invoice('lcMemo', 'Z', -21226, { type: 'credit_memo' })
      + invoice('okc', 'Ab', 123700) + invoice('okcMemo', 'Ab', -21226, { type: 'credit_memo' }));
    setOffer('lc', 2, -1, 'lc');
    as(ADMIN, `public.apply_credit_memo_to_invoice('${I.lcMemo}', '${I.lc}', 21226, '${ADMIN}', 'm5-lc-cm-${RUN}')`);
    pay('Z', 100000, 'lc', 'lc', -2);
    assert.equal(state('lc'), 'posted|2474|0|0|0', 'a credit applied after the date: no discount');
    assert.equal(JSON.parse(as(ADMIN, `public.get_invoice_early_pay(ARRAY['${I.lc}']::uuid[])`))[0].blocked, 'late_credit');
    setOffer('okc', 2, 5, 'okc');
    as(ADMIN, `public.apply_credit_memo_to_invoice('${I.okcMemo}', '${I.okc}', 21226, '${ADMIN}', 'm5-okc-cm-${RUN}')`);
    pay('Ab', 100000, 'okc', 'okc');
    assert.equal(state('okc'), 'paid|0|2474|1|0', 'a credit applied by the date still counts');
  });
  console.log('[20] a $212.26 credit applied after the discount date plus a $1,000.00 check dated before it: no discount, the read says late_credit; the same credit applied by the date: taken (Sol H2, Taha 8 Dec)');

  // 21 (Sol H6 / Mason MED 1): an offer nothing can earn is refused at any amount, so no PDF promises it.
  fix('21', () => {
    fixture(invoice('woSet', 'Ac', 123700));
    as(ADMIN, `public.apply_write_off('${I.woSet}', 10000, 'damaged', '${ADMIN}', 'm5-woset-${RUN}')`);
    assert.match(refusedAs(ADMIN, `public.set_invoice_early_pay_discount('${I.woSet}', 2, ${day(5)}, 'm5-woset-set-${RUN}')`),
      /EARLY_PAY_NOT_EARNED: .*written off/);
    assert.equal(val(`SELECT COALESCE(discount_earned_cents, 0) || '|' || COALESCE(discount_date::text, '-') FROM public.invoices WHERE id = '${I.woSet}';`), '0|-');
  });
  console.log('[21] a $100.00 write-off, then the admin sets 2%: refused (EARLY_PAY_NOT_EARNED, part written off), no offer kept (Sol H6, Mason MED 1)');

  // 22 (Mason MED 3): unpost clears the offer, so an edited and reposted invoice never takes the old cents.
  fix('22', () => {
    fixture(invoice('unp', 'Ac', 123700));
    setOffer('unp', 2, 5, 'unp');
    as(ADMIN, `public.unpost_invoice('${I.unp}', '${ADMIN}', 'm5-unp-${RUN}')`);
    assert.equal(val(`SELECT status || '|' || COALESCE(discount_earned_cents, 0) || '|' || COALESCE(discount_date::text, '-') FROM public.invoices WHERE id = '${I.unp}';`), 'unposted|0|-');
    assert.equal(val(`SELECT count(*) FROM public.financial_audit_log WHERE entity_id = '${I.unp}' AND new_values ->> 'reason' = 'unposted';`), '1');
  });
  console.log('[22] an invoice with a 2% offer is unposted: the offer is cleared (one audit row), so a repost starts with none (Mason MED 3)');
  // 23 (final Sol S1; Taha 8 Dec): only the admin setter's offer can be taken. An offer written any other way (an
  // import, a hand edit), or changed after the setter wrote it, is ignored: the payment saves, no discount.
  fix('23', () => {
    fixture(invoice('rogue', 'Ad', 123700) + `UPDATE public.invoices SET discount_earned_cents = 2474, discount_date = ${day(5)} WHERE invoice_number = '[M5] rogue ${RUN}';`);
    pay('Ad', 121226, 'rogue', 'rogue');
    assert.equal(state('rogue'), 'posted|2474|0|0|0', 'an offer the setter never wrote: not taken');
    assert.equal(JSON.parse(as(ADMIN, `public.get_invoice_early_pay(ARRAY['${I.rogue}']::uuid[])`))[0].blocked, 'offer_unapproved');
    fixture(invoice('bumped', 'Ad', 123700));
    setOffer('bumped', 2, 5, 'bumped');
    fixture(`UPDATE public.invoices SET discount_earned_cents = 4948 WHERE id = '${I.bumped}';`);
    pay('Ad', 118752, 'bumped', 'bumped');
    assert.equal(state('bumped'), 'posted|4948|0|0|0', 'an offer raised after the setter wrote it: not taken');
  });
  console.log('[23] an offer typed straight onto the invoice, and a 2% offer raised to 4% by hand after the setter: a timely check to each leaves it owed, the read says offer_unapproved (final Sol S1)');

  // 24 (final Sol S2; Taha 8 Dec): reverse_write_off cannot take back an earned discount; void_invoice still can.
  fix('24', () => {
    fixture(invoice('rev', 'Ae', 123700) + invoice('vpp', 'Ae', 123700));
    setOffer('rev', 2, 5, 'rev');
    pay('Ae', 121226, 'rev', 'rev');
    assert.equal(state('rev'), 'paid|0|2474|1|0');
    const epRow = val(`SELECT id FROM public.write_offs WHERE invoice_id = '${I.rev}' AND kind = 'early_pay_discount';`);
    assert.match(refusedAs(ADMIN, `public.reverse_write_off('${epRow}', 'by hand', '${ADMIN}', 'm5-rev-${RUN}')`), /EARLY_PAY_REVERSE_REFUSED/);
    assert.equal(state('rev'), 'paid|0|2474|1|0');
    setOffer('vpp', 2, 5, 'vpp');
    as(ADMIN, `public.create_prepay_check_splits('${C.Ae}', 'M5-VPP', '[{"label":"A","amount_cents":121226}]'::jsonb, '${ADMIN}', 'm5-vpp-c-${RUN}')`);
    const vppCredit = val(`SELECT id FROM public.prepay_credits WHERE customer_id = '${C.Ae}';`);
    as(ADMIN, `public.apply_prepay_to_invoice('${vppCredit}', '${I.vpp}', 121226, '${ADMIN}', 'm5-vpp-a-${RUN}')`);
    assert.equal(state('vpp'), 'paid|0|2474|1|0');
    as(ADMIN, `public.void_invoice('${I.vpp}', 'wrong customer', 'm5-vpp-v-${RUN}')`);
    assert.equal(val(`SELECT status || '|' || write_off_cents FROM public.invoices WHERE id = '${I.vpp}';`), 'voided|0');
  });
  console.log('[24] an earned $24.74 discount: reverse_write_off refused (EARLY_PAY_REVERSE_REFUSED), still paid; a prepay-settled invoice with its discount is still voided by void_invoice (final Sol S2)');

  // 25 (final Sol S3; Taha 8 Dec): the credit total must match its credit-memo applications, like cash and prepay.
  fix('25', () => {
    fixture(invoice('ghostCredit', 'Af', 123700));
    setOffer('ghostCredit', 2, 5, 'ghostCredit');
    fixture(`UPDATE public.invoices SET credit_applied_cents = 21226 WHERE id = '${I.ghostCredit}';`);
    pay('Af', 100000, 'ghostCredit', 'ghostCredit');
    assert.equal(state('ghostCredit'), 'posted|2474|0|0|0', '$212.26 of credit with no credit-memo application: not taken');
    assert.equal(JSON.parse(as(ADMIN, `public.get_invoice_early_pay(ARRAY['${I.ghostCredit}']::uuid[])`))[0].blocked, 'unmatched_money');
  });
  console.log('[25] $212.26 in credit_applied_cents with no credit-memo application, then a timely $1,000.00 check: not taken, the read says unmatched_money (final Sol S3)');
  if (collected.length) throw new Error(`red cases: ${collected.join(', ')}`);

  // ---------------------------------------------------------------- ROLLBACK
  const busy = applyFile(REVERSE, 'reverse.sql');
  assert.notEqual(busy.status, 0);
  assert.match(busy.out, /M5_EARLY_PAY_REVERSE: early-pay discount rows exist/);
  assert.equal(applied(), '3');
  copyDb(DB2); made.push(DB2);
  const clean = applyFile(MIGRATION, 'migration2.sql', { db: DB2 });
  assert.equal(clean.status, 0, clean.out);
  const autoBack = applyFile(REVERSE, 'reverse2.sql', { db: DB2, oneTransaction: false });
  assert.notEqual(autoBack.status, 0);
  assert.match(autoBack.out, /M5_EARLY_PAY_REVERSE: apply this file as ONE transaction/);
  const back = applyFile(REVERSE, 'reverse3.sql', { db: DB2 });
  assert.equal(back.status, 0, back.out);
  assert.equal(val("SELECT count(*) FROM pg_proc WHERE proname LIKE '%early_pay%';", { db: DB2 }), '0');
  assert.equal(val("SELECT count(*) FROM pg_attribute WHERE attrelid = 'public.write_offs'::regclass AND attname = 'kind' AND NOT attisdropped;", { db: DB2 }), '0');
  assert.equal(val("SELECT count(*) FROM pg_trigger WHERE tgname = 'invoices_early_pay_discount_20270410';", { db: DB2 }), '0');
  const reapply = applyFile(MIGRATION, 'migration3.sql', { db: DB2 });
  assert.equal(reapply.status, 0, reapply.out);
  console.log('[rollback] refused while early-pay rows exist and under autocommit; on a clean copy it drops the column, index, trigger and functions; the migration then applies again');

  console.log('\nEARLY_PAY_DISCOUNT_PROOF_PASS');
  }
} finally {
  for (const db of made) sql(`DROP DATABASE IF EXISTS ${db} WITH (FORCE);`, { db: 'template1', user: 'supabase_admin', allowFailure: true });
  if (!REUSE && process.env.KEEP_CONTAINER !== '1') removeContainer();
}
