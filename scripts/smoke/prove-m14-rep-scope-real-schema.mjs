#!/usr/bin/env node
/**
 * Real-schema proof for the M14 follow-up: 20270424020000_m14_rep_scope_followup.sql (Mason's answers on #3146, 8 Dec).
 * Written first: before the apply every case fails; after it every case passes; a second apply stops at its preflight.
 *
 * Container: undo-paths/harness.mjs replays every post-baseline migration up to this file (network none). Users: admin,
 * rep, driver (harness), Office and an inactive rep.
 * Customers: c1 no rep; c5 the rep's own (its commission split names the rep, and the rep is its rep on record);
 * c6 the rep on record only (off the split); c7 a driver and c8 an inactive rep, each on record and on the split;
 * c9 like c5 (backfill); c10 like c5 with its opening balance in a month closed before the apply.
 * Cases (each rolled back):
 *   1) Statement: the rep reads an own customer's (split); another customer's is refused CUSTOMER_SCOPE_DENIED, the rep on
 *      record alone (c6) included; Office and admin read any customer's.
 *   2) An owed opening balance takes the rep on record (on the split) as its rep: the rep reads it under invoices_select, Record Payment
 *      lists it and the rep records a $100.00 payment on it, sending the open-invoice list as the browser does; another
 *      customer's stays hidden from the rep. With no active sales rep on record (none, a driver, an inactive rep) the
 *      invoice has no rep.
 *   3) Summary bar (get_customer_summary): a rep gets ar_balance_cents for an own customer and null for another's (the
 *      other figures still returned); Office and admin any (Mason, #51 Q9; Taha 10 Dec).
 *   4) Balance listing: the rep sees the opening balance of an own customer (c5) and not of c6, where they are only the
 *      rep on record; that invoice has no rep (Taha 10 Dec, option A).
 * Backfill: an opening balance recorded before the apply takes the rep on record when on the split (c9); off the split
 * (c6), a driver's customer (c7) or a closed month (c10) stays without one, and the apply still succeeds.
 *
 * Run: node scripts/smoke/prove-m14-rep-scope-real-schema.mjs   (needs Docker)
 * Prints M14_REP_SCOPE_PROOF_PASS; otherwise lists each failing case and exits 1.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const H = await import('./undo-paths/harness.mjs');
const { buildContainer, removeContainer, seedUsers, USERS, ROOT, NAME, docker, psql, scalar, id, attempt, asUser, refuse, signIn } = H;

const FILE = '20270424020000_m14_rep_scope_followup.sql';
const MIGRATION = readFileSync(path.join(ROOT, 'supabase/migrations', FILE), 'utf8').replaceAll('\r\n', '\n');
const OFFICE = id('a5'), OLD_REP = id('a6');
const ADMIN = USERS.admin, REP = USERS.rep, DRIVER = USERS.driver;
const C = { c1: id('b1'), c5: id('b5'), c6: id('b6'), c7: id('b7'), c8: id('b8'), c9: id('b9'), c10: id('ba') };
const TODAY = "(now() AT TIME ZONE 'America/Chicago')::date";
const ob = (cust, cents, key = `k-${Math.random().toString(36).slice(2)}`) =>
  asUser(`r := public.record_opening_balance('${cust}', 'owed', ${cents}, ${TODAY}, NULL, NULL, '${key}');`);
const salesman = (cust) => `COALESCE((SELECT salesman_id::text FROM public.invoices WHERE customer_id = '${cust}' AND invoice_type = 'opening_balance'), 'none')`;
const apply = () => docker(['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-1'], { input: MIGRATION, allowFailure: true });

function seed() {
  psql(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
    ('${OFFICE}', 'm14f-office@example.invalid', '{"full_name":"[M14F] Office","role":"office"}'::jsonb),
    ('${OLD_REP}', 'm14f-old-rep@example.invalid', '{"full_name":"[M14F] Old rep","role":"sales_rep"}'::jsonb);`);
  psql(`BEGIN;
    INSERT INTO public.customers (id, farm_name, is_active, credit_limit_cents, assigned_sales_rep) VALUES
      ('${C.c1}', '[M14F] c1 Farm', true, 2500000, NULL),
      ('${C.c5}', '[M14F] c5 Farm', true, 2500000, '${REP}'),
      ('${C.c6}', '[M14F] c6 Farm', true, 2500000, '${REP}'),
      ('${C.c7}', '[M14F] c7 Farm', true, 2500000, '${DRIVER}'),
      ('${C.c8}', '[M14F] c8 Farm', true, 2500000, '${OLD_REP}'),
      ('${C.c9}', '[M14F] c9 Farm', true, 2500000, '${REP}'),
      ('${C.c10}', '[M14F] c10 Farm', true, 2500000, '${REP}');
    UPDATE public.customers SET default_commission_split = jsonb_build_object('splits', jsonb_build_array(jsonb_build_object('recipient_user_id', '${REP}', 'percentage', 100)))
     WHERE id IN ('${C.c5}', '${C.c9}', '${C.c10}');
    -- The driver and the inactive rep are on their customers' splits, so only the role and active checks keep them off.
    UPDATE public.customers SET default_commission_split = jsonb_build_object('splits', jsonb_build_array(jsonb_build_object('recipient_user_id', assigned_sales_rep, 'percentage', 100)))
     WHERE id IN ('${C.c7}', '${C.c8}');
    -- Seeded as the database owner: the role-lock trigger refuses a direct profile write (no signed-in admin here).
    -- After the splits: a split may only name an active user.
    SET LOCAL session_replication_role = replica;
    UPDATE public.profiles SET is_active = false WHERE id = '${OLD_REP}';
    SET LOCAL session_replication_role = origin;
    COMMIT;`);
  assert.equal(scalar(`SELECT string_agg(role || ':' || is_active, ',' ORDER BY role) FROM public.profiles WHERE id IN ('${OFFICE}', '${OLD_REP}');`), 'office:true,sales_rep:false');
  // Recorded before the apply, by M14's writer (no rep): the backfill's input.
  for (const c of ['c6', 'c7', 'c9']) {
    const r = attempt(ADMIN, `${ob(C[c], 25000, `m14f-before-${c}`)} v := r ->> 'invoice_id';`, { commit: true });
    assert.match(r, /^ok\|/, `seed ${c}: ${r}`);
  }
  // c10: recorded last month, then that month is closed; the backfill must leave it (the M7 lock) and still apply.
  const lastDay = `(date_trunc('month', ${TODAY}) - interval '1 day')::date`;
  const r10 = attempt(ADMIN, `r := public.record_opening_balance('${C.c10}', 'owed', 25000, ${lastDay}, NULL, NULL, 'm14f-before-c10'); v := r ->> 'invoice_id';`, { commit: true });
  assert.match(r10, /^ok\|/, `seed c10: ${r10}`);
  psql(`INSERT INTO public.accounting_periods (period_start, period_end, status)
        VALUES (date_trunc('month', ${lastDay})::date, ${lastDay}, 'closed');`);
  assert.equal(scalar(`SELECT ${salesman(C.c6)} || '|' || ${salesman(C.c7)} || '|' || ${salesman(C.c9)} || '|' || ${salesman(C.c10)};`), 'none|none|none|none', 'M14 leaves the rep empty');
}

/** Each case: [label, PL/pgSQL body setting v (run as admin first), expected v]. */
const CASES = [
  ['1 statement: rep own customer only; Office and admin any', `
    ${ob(C.c5, 30000)} ${ob(C.c1, 20000)}
    ${signIn(REP)}
    ${asUser(`n := (SELECT count(*) FROM public.get_customer_statement('${C.c5}', ${TODAY} - 90, ${TODAY}) s WHERE s.amount_cents = 30000);`)}
    ${refuse(`PERFORM public.get_customer_statement('${C.c1}', ${TODAY} - 90, ${TODAY});`)} f0 := t;
    ${refuse(`PERFORM public.get_customer_statement('${C.c6}', ${TODAY} - 90, ${TODAY});`)} f1 := t;
    ${signIn(OFFICE)} ${asUser(`t2 := (SELECT count(*) FROM public.get_customer_statement('${C.c1}', ${TODAY} - 90, ${TODAY}) s WHERE s.amount_cents = 20000)::text;`)}
    ${signIn(ADMIN)} ${asUser(`f2 := (SELECT count(*) FROM public.get_customer_statement('${C.c1}', ${TODAY} - 90, ${TODAY}) s WHERE s.amount_cents = 20000)::text;`)}
    v := concat_ws('|', n, f0 ~ 'CUSTOMER_SCOPE_DENIED', f1 ~ 'CUSTOMER_SCOPE_DENIED', t2, f2);`,
    '1|true|true|1|1'],
  ['2 owed opening balance: the rep on record opens it, Record Payment lists it, the rep pays $100; another customer stays hidden', `
    ${ob(C.c5, 30000)} u := (r ->> 'invoice_id')::uuid;
    ${ob(C.c1, 20000)}
    ${signIn(REP)}
    ${asUser(`
      t := (SELECT count(*) FROM public.invoices WHERE id = u)::text;
      t2 := (SELECT count(*) FROM public.invoices WHERE customer_id = '${C.c1}' AND invoice_type = 'opening_balance')::text;
      -- Record Payment's open-invoice list as the rep's screen reads it (RLS), sent with the payment as the browser does.
      r3 := (SELECT jsonb_agg(jsonb_build_object('invoice_id', id::text, 'balance_cents', balance_cents)) FROM public.invoices
              WHERE customer_id = '${C.c5}' AND status IN ('posted', 'overdue') AND balance_cents > 0 AND deleted_at IS NULL);
      r2 := public.allocate_payment('${C.c5}', 10000, 'check', 'M14F-REP', '4004', ${TODAY}, 'm14f', jsonb_build_array(jsonb_build_object('invoice_id', u, 'amount_cents', 10000)), '${REP}', 'm14f-c2-rep-pay', r3);`)}
    ${signIn(ADMIN)}
    -- No active sales rep on record (none, a driver, an inactive rep): no rep on the invoice.
    ${ob(C.c1, 100)} f0 := r ->> 'invoice_id';
    ${ob(C.c7, 100, 'm14f-c2-c7')} f1 := r ->> 'invoice_id';
    ${ob(C.c8, 100)} f2 := r ->> 'invoice_id';
    v := concat_ws('|', (SELECT salesman_id::text FROM public.invoices WHERE id = u) = '${REP}', t, t2, jsonb_array_length(r3),
      (SELECT balance_cents FROM public.invoices WHERE id = u),
      (SELECT count(*) FROM public.invoices WHERE id IN (f0::uuid, f1::uuid, f2::uuid) AND salesman_id IS NULL));`,
    'true|1|0|1|20000|3'],
  ['3 summary bar: a rep sees AR balance on an own customer only (null for another\'s, the rest still shown); Office and admin any', `
    ${ob(C.c5, 30000)} ${ob(C.c1, 20000)}
    ${signIn(REP)}
    ${asUser(`r2 := public.get_customer_summary('${C.c5}'); r3 := public.get_customer_summary('${C.c1}');`)}
    ${signIn(OFFICE)} ${asUser(`t := public.get_customer_summary('${C.c1}') ->> 'ar_balance_cents';`)}
    ${signIn(ADMIN)} ${asUser(`t2 := public.get_customer_summary('${C.c1}') ->> 'ar_balance_cents';`)}
    v := concat_ws('|', r2 ->> 'ar_balance_cents', jsonb_typeof(r3 -> 'ar_balance_cents'), r3 ? 'order_count', r3 ->> 'credit_tier' IS NOT DISTINCT FROM (SELECT assigned_tier::text FROM public.customers WHERE id = '${C.c1}'), t, t2);`,
    '30000|null|true|true|20000|20000'],
  // Taha, 10 Dec (option A): the rep on record gets the opening invoice only while the commission split names them, so
  // an assigned rep off the split never sees the customer's amount owed (here: the balance listing, which lists a rep's
  // invoices by salesman_id).
  ['4 balance listing: an assigned rep on the split sees the opening balance; an assigned rep off the split does not', `
    ${ob(C.c5, 30000)} ${ob(C.c6, 40000)}
    ${signIn(REP)}
    ${asUser(`t := (SELECT count(*) FROM public.get_customer_balance_listing(${TODAY}) l WHERE l.customer_id = '${C.c5}')::text;
              t2 := (SELECT count(*) FROM public.get_customer_balance_listing(${TODAY}) l WHERE l.customer_id = '${C.c6}')::text;`)}
    v := concat_ws('|', t, t2, ${salesman(C.c6).replace("invoice_type = 'opening_balance'", "invoice_type = 'opening_balance' AND total_amount_cents = 40000")});`,
    '1|0|none'],
];

function runCases(stage) {
  const failed = [];
  for (const [label, body, expected] of CASES) {
    const got = attempt(ADMIN, body).replace(/(?<=^|\||,)t(?=$|\||,)/g, 'true').replace(/(?<=^|\||,)f(?=$|\||,)/g, 'false');
    const pass = got === `ok|${expected}`;
    if (stage === 'before' ? pass : !pass) failed.push(`${label}\n    expected: ${stage === 'before' ? '(a failure)' : expected}\n    got:      ${got}`);
  }
  return failed;
}

let exitCode = 0;
try {
  buildContainer({ stopBefore: FILE });
  seedUsers();
  seed();
  const before = runCases('before');
  if (before.length) throw new Error(`cases passed before the apply:\n  ${before.join('\n  ')}`);
  console.log(`BEFORE: all ${CASES.length} cases fail`);
  const first = apply();
  if (first.status !== 0) throw new Error(`apply failed:\n${first.stderr}`);
  assert.equal(scalar(`SELECT (${salesman(C.c9)} = '${REP}') || '|' || ${salesman(C.c6)} || '|' || ${salesman(C.c7)} || '|' || ${salesman(C.c10)};`), 'true|none|none|none', 'backfill');
  console.log('PASS backfill: the rep on record and on the split gets an earlier opening balance; off the split, a driver, or a closed month leaves it empty, and the apply still succeeds');
  const again = apply();
  assert.notEqual(again.status, 0); assert.match(again.stderr, /M14_REP_SCOPE_PREFLIGHT: already applied/);
  console.log('PASS a second apply stops at its preflight');
  const after = runCases('after');
  if (after.length) throw new Error(`failing after the apply:\n  ${after.join('\n  ')}`);
  console.log(`AFTER: all ${CASES.length} cases pass`);
  console.log('M14_REP_SCOPE_PROOF_PASS');
} catch (e) {
  console.error(e.message); exitCode = 1;
} finally {
  removeContainer();
}
process.exit(exitCode);
