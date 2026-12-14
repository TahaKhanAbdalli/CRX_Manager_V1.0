#!/usr/bin/env node
/**
 * Real-schema proof for M14 opening balances: 20270420180000_m14_opening_balances.sql.
 * Plan: vault Plans/2026-12-03 M14 opening balances plan.md, section 9. Written first: before the apply every case
 * fails (record_opening_balance does not exist); after it every case passes; a second apply stops at its preflight;
 * the reverse script restores the chain's bodies.
 *
 * Container: undo-paths/harness.mjs replays every post-baseline migration up to M14 (network none). Users: admin, rep,
 * driver (harness) and Office. Setup (committed): October 2026 is closed after the apply; one customer per case.
 * Cases (each rolled back unless it says otherwise):
 *   1) $800.00 owed: a posted opening-balance invoice with one line, balance $800.00, on aging and both statements.
 *   2) $150.00 credit: a prepay credit $150.00, stored prepay +$150.00, aging prepay column, M9 balance check clean.
 *   3) Month-End for the month: invoices and close receipt leave the $800.00 out; opening figure 1 owed $800.00 and
 *      1 credit $150.00; payments received unchanged.
 *   4) P&L for the month: revenue leaves it out.
 *   5) A $500.00 payment on it: $300.00 left; payments received +$500.00.
 *   6) The opening credit applied to a later $1,000.00 sale: the sale owes $850.00; the credit $0.00.
 *   7) Oldest first: Record Payment's open-invoice order (date, then entry time) lists an opening balance before a later sale.
 *   8) Due date 75 days back: in the 60-89 bucket.
 *   9) As-of date in closed October: refused; a payment today on an October opening balance works.
 *  10) Unpost refused; void in an open month works and leaves aging; void of an October one refused; write-off works.
 *      An Overdue opening balance (due date past) is voided by void_invoice (answers guide row 4.4b).
 *  11) Rep, Office and driver calling the writer: refused; the rep reads an own customer's opening balance (X8);
 *      Office records a payment on it.
 *  12) Same key twice: one invoice, same answer; the same key with other values: refused; a new key: a second invoice.
 *  13) No commission, no tax line, no discount, no early-pay: one charge line, tax $0, no discount date.
 *  14) Every month's Month-End figures (less the new figure) and P&L are identical before and after the apply.
 *  15) As-of aging the day before the as-of date: not on it, no "unavailable" flag; on the entry day: on it.
 *  16) An opening credit's amount can't be edited; an unused one is deleted; a refund paid outside CRX draws from one;
 *      the balance check stays clean.
 *  18) Customer purchase and spend reads (purchase summary, rep flags, prep card, year-end invoiced and count, call-list
 *      prospects) are unchanged by an opening balance; year-end outstanding includes it.
 *  19) get_customer_opening_balances: admin sees names; a rep sees an own customer only, without names; Office any; driver
 *      refused.
 *  20) Year-end summary: a rep reads an own customer's (X8 split rule) and is refused another's (Mason, #51 Q9).
 *  21) Prep card: a rep sees amount owed on an own customer only; prepay stays open to every rep.
 *  22) Year-end summary adds up: invoiced (sales) + opening_balance_cents = the invoice rows; a season holding only an
 *      opening balance is no prior season.
 *  23) Finance charges (preview and generate) leave an opening balance out.
 *  17) Guards: a line edit (any column, notes too), a total change, a direct insert of the type and a type change are
 *      refused; bad inputs are refused.
 *
 * Run: node scripts/smoke/prove-opening-balances-real-schema.mjs   (needs Docker)
 * Prints M14_OPENING_BALANCES_PROOF_PASS; otherwise lists each failing case and exits 1.
 * CRX_M14_CONTAINER=<name>: reuse a kept container built by an earlier run with CRX_M14_KEEP=1 (reset to its snapshot).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const REUSE = process.env.CRX_M14_CONTAINER || null;
if (REUSE) process.env.UNDO_PATHS_CONTAINER = REUSE;
const H = await import('./undo-paths/harness.mjs');
const { buildContainer, removeContainer, seedUsers, USERS, ROOT, NAME, docker, psql, scalar, id, attempt, asUser, refuse, signIn, claims } = H;

const FILE = '20270420180000_m14_opening_balances.sql';
const MIGRATION = readFileSync(path.join(ROOT, 'supabase/migrations', FILE), 'utf8').replaceAll('\r\n', '\n');
const REVERSE = readFileSync(path.join(ROOT, 'scripts/smoke/opening-balances-reverse.sql'), 'utf8').replaceAll('\r\n', '\n');
const KEEP = REUSE !== null || process.env.CRX_M14_KEEP === '1';
const OFFICE = id('a5');
const ADMIN = USERS.admin, REP = USERS.rep, DRIVER = USERS.driver;
const C = Object.fromEntries(['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9'].map((k, i) => [k, id(`b${i + 1}`)]));
const SALE2 = id('d2'), SALE3 = id('d3');
const TODAY = "(now() AT TIME ZONE 'America/Chicago')::date";
const NOV = "DATE '2026-11-10'";
const TODAY_YMD = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
const BODIES = ['public._month_close_figures_20270208(date,date)', 'public._get_bottom_line_pnl_cost_impl_20261019(date,date)',
  'public._m9_check_records_20270225(uuid,uuid,uuid[],uuid[],uuid[],bigint)', 'public.get_customer_purchase_summary(uuid,text)',
  'public.get_rep_customer_purchase_flags(text)', 'public.get_call_list_prepay_prospects(uuid,bigint)', 'public.get_customer_prep_card(uuid)',
  'public.get_customer_year_end_summary(uuid,integer)', 'public._generate_finance_charges_idem_impl_20260721(date,uuid,uuid[],text)',
  'public.preview_finance_charges(date)'];
const MONTHS = ['2026-09', '2026-10', '2026-11', '2026-12'];

const sq = (s) => (s === null ? 'NULL' : `'${String(s).replaceAll("'", "''")}'`);
/** The writer, as `authenticated`; the answer lands in r. */
const ob = (cust, kind, cents, asOf = TODAY, due = 'NULL', note = null, key = `k-${Math.random().toString(36).slice(2)}`) =>
  asUser(`r := public.record_opening_balance('${cust}', '${kind}', ${cents}, ${asOf}, ${due}, ${sq(note)}, '${key}');`);
const inv = (field = 'id') => `(SELECT ${field} FROM public.invoices WHERE id = (r ->> 'invoice_id')::uuid)`;
const bodyMd5 = () => BODIES.map((sig) => scalar(`SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = to_regprocedure('${sig}');`));
const figures = () => JSON.parse(scalar(`SELECT jsonb_object_agg(m, jsonb_build_object(
    'close', public._month_close_figures_20270208(m::date, (m::date + interval '1 month' - interval '1 day')::date) - 'opening_balances',
    'pnl', (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.line_item) FROM public._get_bottom_line_pnl_cost_impl_20261019(m::date, (m::date + interval '1 month' - interval '1 day')::date) p)))::text
  FROM unnest(ARRAY[${MONTHS.map((m) => `'${m}-01'`).join(',')}]) m;`));

function resetOrBuild() {
  if (!REUSE) {
    buildContainer({ stopBefore: FILE });
    seedUsers();
    psql(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
      ('${OFFICE}', 'm14-office@example.invalid', '{"full_name":"[M14] Office","role":"office"}'::jsonb);`);
    // The snapshot a reused container resets to (pg_cron keeps a connection open; end it in the same session).
    if (KEEP) templateSql('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = \'postgres\' AND pid <> pg_backend_pid();', 'CREATE DATABASE m14_base TEMPLATE postgres;');
    return;
  }
  // Never drop the working database unless the snapshot is there to rebuild it from.
  assert.equal(docker(['exec', NAME, 'psql', '-U', 'postgres', '-d', 'template1', '-At', '-c', "SELECT count(*) FROM pg_database WHERE datname = 'm14_base';"]).stdout.trim(), '1', 'reuse: snapshot m14_base missing');
  templateSql('DROP DATABASE IF EXISTS postgres WITH (FORCE);', 'CREATE DATABASE postgres TEMPLATE m14_base OWNER postgres;');
}
function templateSql(...statements) {
  docker(['exec', NAME, 'psql', '-U', 'supabase_admin', '-d', 'template1', '-v', 'ON_ERROR_STOP=1', ...statements.flatMap((s) => ['-c', s])]);
}

function seed() {
  assert.equal(scalar(`SELECT role FROM public.profiles WHERE id = '${OFFICE}';`), 'office', 'Office user seeded');
  psql(`BEGIN;
    INSERT INTO public.customers (id, farm_name, is_active, credit_limit_cents) VALUES
      ${Object.entries(C).map(([k, v]) => `('${v}', '[M14] ${k} Farm', true, 2500000)`).join(',\n      ')};
    -- c5 belongs to the rep (a recipient in its commission split, the X8 rule).
    UPDATE public.customers SET default_commission_split = jsonb_build_object('splits', jsonb_build_array(jsonb_build_object('recipient_user_id', '${REP}', 'percent', 100)))
     WHERE id = '${C.c5}';
    -- c9 is charged interest at 18% a year with no grace days (case 23).
    UPDATE public.customers SET finance_charge_rate = 18, finance_charge_grace_days = 0, finance_charge_enabled = true WHERE id = '${C.c9}';
    -- Sales posted today: $1,000.00 for c2 (case 6), $450.00 for c3 (case 7). Seeded posted, as the M9 prover does.
    SET LOCAL session_replication_role = replica;
    INSERT INTO public.invoices (id, invoice_number, customer_id, invoice_type, status, invoice_date, due_date, total_amount_cents, created_by, posted_by, posted_at)
    VALUES ('${SALE2}', 'M14-SALE-2', '${C.c2}', 'misc_charge', 'posted', ${TODAY}, ${TODAY} + 30, 100000, '${ADMIN}', '${ADMIN}', now()),
           ('${SALE3}', 'M14-SALE-3', '${C.c3}', 'misc_charge', 'posted', ${TODAY}, ${TODAY} + 30, 45000, '${ADMIN}', '${ADMIN}', now());
    INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price_cents, extended_cents, cost_cents, sort_order, charge_type)
    VALUES ('${SALE2}', 'Service', 1, 100000, 100000, 0, 0, 'service'), ('${SALE3}', 'Service', 1, 45000, 45000, 0, 0, 'service');
    COMMIT;`);
}

// After the apply: c4 holds a $400.00 opening balance dated in October, then October is closed (cases 9 and 10).
function seedAfter() {
  const r = attempt(ADMIN, `${ob(C.c4, 'owed', 40000, "DATE '2026-10-20'", 'NULL', 'October', 'm14-seed-c4')} v := r ->> 'invoice_id';`, { commit: true });
  assert.match(r, /^ok\|/, `seed c4: ${r}`);
  const close = attempt(ADMIN, `${asUser(`r := public.close_accounting_period(DATE '2026-10-31', '${ADMIN}', 'm14-close-oct',
      public.get_monthly_summary(DATE '2026-10-01', DATE '2026-10-31') ->> 'review_token', true, true);`)} v := 'closed';`, { commit: true });
  assert.equal(close, 'ok|closed', `close October: ${close}`);
}
const OCT_OB = `(SELECT id FROM public.invoices WHERE customer_id = '${C.c4}' AND invoice_type = 'opening_balance')`;

/** Each case: [label, uid, PL/pgSQL body setting v, expected v]. */
const CASES = [
  ['1 owed $800: posted, one line, $800 owing, on aging and both statements', ADMIN, `
    ${ob(C.c1, 'owed', 80000, NOV, 'NULL', 'Test ledger')}
    v := concat_ws('|', ${inv('invoice_type')}, ${inv('status')}, ${inv('total_amount_cents')}, ${inv('balance_cents')},
      (SELECT count(*) FROM public.invoice_items WHERE invoice_id = (r ->> 'invoice_id')::uuid),
      ${inv('header_notes')}, ${inv('due_date')},
      (SELECT total_outstanding FROM public._get_ar_aging_impl_20270316(${TODAY}, '${C.c1}')),
      (SELECT count(*) FROM public.get_customer_statement('${C.c1}', DATE '2026-11-01', ${TODAY}) s WHERE s.amount_cents = 80000),
      (public.get_detailed_statement_data('${C.c1}', ${TODAY}, 'detailed')::text LIKE '%Opening balance from Chem Man (as of 11/10/2026) · Test ledger%'));`,
    'opening_balance|posted|80000|80000|1|Opening balance from Chem Man (as of 11/10/2026) · Test ledger|2026-11-10|800.00|1|true'],
  ['2 credit $150: prepay credit, stored balance, aging prepay, balance check clean', ADMIN, `
    ${ob(C.c6, 'credit', 15000, TODAY)}
    PERFORM public._m9_check_records_20270225('${C.c6}', NULL, ARRAY[]::uuid[], NULL, ARRAY[]::uuid[], 0);
    ${asUser(`t := (SELECT (x ->> 'ok') FROM jsonb_array_elements(public.get_prepay_balance_check('${C.c6}')) x);`)}
    v := concat_ws('|', (SELECT source_type || ':' || payment_method || ':' || bucket_label || ':' || original_amount_cents || ':' || balance_cents || ':' || (created_at AT TIME ZONE 'America/Chicago')::date
                           FROM public.prepay_credits WHERE id = (r ->> 'prepay_credit_id')::uuid),
      (SELECT prepay_balance_cents FROM public.customers WHERE id = '${C.c6}'),
      COALESCE((SELECT prepay_balance_cents::text FROM public._get_ar_aging_impl_20270316(${TODAY}, '${C.c6}')), 'no aging row'), t);`,
    `opening_balance:opening_balance:Opening balance:15000:15000:${TODAY_YMD}|15000|no aging row|true`],
  ['3 Month-End: invoices and receipt leave it out; opening figure; payments unchanged', ADMIN, `
    r2 := public._month_close_figures_20270208(DATE '2026-11-01', DATE '2026-11-30');
    ${ob(C.c1, 'owed', 80000, NOV)} ${ob(C.c6, 'credit', 15000, TODAY)}
    r3 := public._month_close_figures_20270208(DATE '2026-11-01', DATE '2026-11-30');
    v := concat_ws('|', (r3 -> 'invoices') = (r2 -> 'invoices'), (r3 -> 'close_receipt') = (r2 -> 'close_receipt'),
      (r3 -> 'payments') = (r2 -> 'payments'), (r3 -> 'opening_balances')::text,
      public._month_close_figures_20270208(date_trunc('month', ${TODAY})::date, ${TODAY}) -> 'opening_balances' ->> 'credit_cents');`,
    'true|true|true|{"owed_cents": 80000, "owed_count": 1, "credit_cents": 0, "credit_count": 0}|15000'],
  ['4 P&L leaves it out of revenue', ADMIN, `
    t := (SELECT amount::text FROM public._get_bottom_line_pnl_cost_impl_20261019(DATE '2026-11-01', DATE '2026-11-30') WHERE line_item = 'Revenue');
    ${ob(C.c1, 'owed', 80000, NOV)}
    v := concat_ws('|', t = (SELECT amount::text FROM public._get_bottom_line_pnl_cost_impl_20261019(DATE '2026-11-01', DATE '2026-11-30') WHERE line_item = 'Revenue'), r ->> 'invoice_id' IS NOT NULL);`,
    'true|true'],
  ['5 a $500 payment on it: $300 left, payments received +$500', ADMIN, `
    ${ob(C.c1, 'owed', 80000, NOV)}
    n := ((public._month_close_figures_20270208(date_trunc('month', ${TODAY})::date, ${TODAY}) -> 'payments' ->> 'total_cents'))::bigint;
    ${asUser(`r2 := public.allocate_payment('${C.c1}', 50000, 'check', 'M14-PAY', '1001', ${TODAY}, 'm14', jsonb_build_array(jsonb_build_object('invoice_id', r ->> 'invoice_id', 'amount_cents', 50000)), '${ADMIN}', 'm14-c5-pay');`)}
    v := concat_ws('|', ${inv('balance_cents')}, ((public._month_close_figures_20270208(date_trunc('month', ${TODAY})::date, ${TODAY}) -> 'payments' ->> 'total_cents'))::bigint - n);`,
    '30000|50000'],
  ['6 the opening credit pays a later $1,000 sale: owes $850, credit $0', ADMIN, `
    ${ob(C.c2, 'credit', 15000, TODAY)}
    ${asUser(`u := public.apply_prepay_to_invoice((r ->> 'prepay_credit_id')::uuid, '${SALE2}', 15000, '${ADMIN}', 'm14-c6-apply');`)}
    v := concat_ws('|', (SELECT balance_cents FROM public.invoices WHERE id = '${SALE2}'),
      (SELECT balance_cents FROM public.prepay_credits WHERE id = (r ->> 'prepay_credit_id')::uuid),
      (SELECT prepay_balance_cents FROM public.customers WHERE id = '${C.c2}'));`,
    '85000|0|0'],
  ['7 oldest first: Record Payment lists the opening balance before the later sale (the order Auto-Allocate follows)', ADMIN, `
    ${ob(C.c3, 'owed', 50000, NOV)}
    -- PaymentAllocation.tsx's open-invoice read: posted or overdue, balance > 0, invoice date then entry time.
    v := (SELECT string_agg((i.id = (r ->> 'invoice_id')::uuid)::text, ',' ORDER BY i.invoice_date, i.created_at, i.id)
            FROM public.invoices i WHERE i.customer_id = '${C.c3}' AND i.status IN ('posted', 'overdue') AND i.balance_cents > 0 AND i.deleted_at IS NULL);`,
    'true,false'],
  ['8 due 75 days back: in the 60-89 bucket', ADMIN, `
    ${ob(C.c1, 'owed', 80000, NOV, `${TODAY} - 75`)}
    v := (SELECT concat_ws('|', current_amount, days_30, days_60, days_90, over_90) FROM public._get_ar_aging_impl_20270316(${TODAY}, '${C.c1}'));`,
    '0.00|0.00|800.00|0.00|0.00'],
  ['9 closed October refused; a payment today on the October opening balance works', ADMIN, `
    ${refuse(`r := public.record_opening_balance('${C.c1}', 'owed', 1000, DATE '2026-10-15', NULL, NULL, 'm14-c9-oct');`)}
    ${asUser(`r2 := public.allocate_payment('${C.c4}', 10000, 'check', 'M14-OCT-PAY', '2002', ${TODAY}, 'm14', jsonb_build_array(jsonb_build_object('invoice_id', ${OCT_OB}, 'amount_cents', 10000)), '${ADMIN}', 'm14-c9-pay');`)}
    v := concat_ws('|', t ~ 'closed|CLOSED', (SELECT balance_cents FROM public.invoices WHERE id = ${OCT_OB}));`,
    'true|30000'],
  ['10 unpost refused; void open month off aging; void October refused; write-off works; Overdue voids', ADMIN, `
    ${ob(C.c1, 'owed', 80000, NOV)}
    ${refuse(`r2 := public.unpost_invoice((r ->> 'invoice_id')::uuid, '${ADMIN}', 'm14-c10-unpost');`)} f0 := t;
    ${asUser(`PERFORM public.void_invoice((r ->> 'invoice_id')::uuid, 'entered twice', 'm14-c10-void');`)}
    -- The read keeps the voided entry, marked not active (the dialog keys a re-entry after it apart).
    f2 := (SELECT (NOT active)::text FROM public.get_customer_opening_balances('${C.c1}') WHERE invoice_id = (r ->> 'invoice_id')::uuid);
    ${refuse(`PERFORM public.void_invoice(${OCT_OB}, 'wrong', 'm14-c10-void-oct');`)} f1 := t;
    ${asUser(`u := public.apply_write_off(${OCT_OB}, 40000, 'too high', '${ADMIN}', 'm14-c10-wo');`)}
    ${ob(C.c7, 'owed', 20000, NOV, `${TODAY} - 40`)}
    UPDATE public.invoices SET status = 'overdue' WHERE id = (r ->> 'invoice_id')::uuid AND status = 'posted';
    ${asUser(`PERFORM public.void_invoice((r ->> 'invoice_id')::uuid, 'overdue void', 'm14-c10-void-overdue');`)}
    v := concat_ws('|', f0 ~ 'OPENING_BALANCE_LOCKED', f2, COALESCE((SELECT total_outstanding FROM public._get_ar_aging_impl_20270316(${TODAY}, '${C.c1}')), 0),
      f1 ~ 'closed|CLOSED', (SELECT balance_cents FROM public.invoices WHERE id = ${OCT_OB}), ${inv('status')});`,
    'true|true|0|true|0|voided'],
  ['11 rep, Office, driver refused; rep reads own customer; Office takes a payment', ADMIN, `
    ${ob(C.c5, 'owed', 30000, NOV)}
    ${signIn(REP)} ${refuse(`r2 := public.record_opening_balance('${C.c5}', 'owed', 100, ${TODAY}, NULL, NULL, 'm14-c11-rep');`)} f0 := t;
    ${asUser(`t2 := (SELECT total_outstanding::text FROM public.get_customer_ar_aging('${C.c5}'));`)}
    ${signIn(DRIVER)} ${refuse(`r2 := public.record_opening_balance('${C.c5}', 'owed', 100, ${TODAY}, NULL, NULL, 'm14-c11-driver');`)} f1 := t;
    ${signIn(OFFICE)} ${refuse(`r2 := public.record_opening_balance('${C.c5}', 'owed', 100, ${TODAY}, NULL, NULL, 'm14-c11-office');`)} f2 := t;
    ${asUser(`r3 := public.allocate_payment('${C.c5}', 10000, 'check', 'M14-OFFICE', '3003', ${TODAY}, 'm14', jsonb_build_array(jsonb_build_object('invoice_id', r ->> 'invoice_id', 'amount_cents', 10000)), '${OFFICE}', 'm14-c11-office-pay');`)}
    v := concat_ws('|', f0 ~ 'INSUFFICIENT_ROLE', t2, f1 ~ 'INSUFFICIENT_ROLE', f2 ~ 'INSUFFICIENT_ROLE', ${inv('balance_cents')});`,
    'true|300.00|true|true|20000'],
  ['12 same key: one invoice; same key other values refused; new key: a second invoice', ADMIN, `
    ${ob(C.c1, 'owed', 80000, NOV, 'NULL', null, 'm14-c12')} r2 := r;
    ${ob(C.c1, 'owed', 80000, NOV, 'NULL', null, 'm14-c12')}
    ${refuse(`r3 := public.record_opening_balance('${C.c1}', 'owed', 80001, ${NOV}, NULL, NULL, 'm14-c12');`)}
    v := concat_ws('|', r = r2, t ~ 'IDEMPOTENCY', (SELECT count(*) FROM public.invoices WHERE customer_id = '${C.c1}' AND invoice_type = 'opening_balance'));
    ${ob(C.c1, 'owed', 3500, NOV, 'NULL', null, 'm14-c12-b')}
    v := v || '|' || (SELECT count(*) FROM public.invoices WHERE customer_id = '${C.c1}' AND invoice_type = 'opening_balance');
    -- The same balance again with a new key: refused unless confirmed (OPENING_BALANCE_DUPLICATE); confirmed: recorded.
    ${refuse(`r3 := public.record_opening_balance('${C.c1}', 'owed', 80000, ${NOV}, NULL, 'other note', 'm14-c12-dup');`)} v := v || '|' || (t ~ 'OPENING_BALANCE_DUPLICATE');
    ${asUser(`r3 := public.record_opening_balance('${C.c1}', 'owed', 80000, ${NOV}, NULL, NULL, 'm14-c12-dup-ok', true);`)}
    v := v || '|' || (SELECT count(*) FROM public.invoices WHERE customer_id = '${C.c1}' AND invoice_type = 'opening_balance');
    -- Once the earlier ones are voided, the same balance is recorded without confirming.
    ${asUser(`PERFORM public.void_invoice((r2 ->> 'invoice_id')::uuid, 'v', 'm14-c12-v1'); PERFORM public.void_invoice((r3 ->> 'invoice_id')::uuid, 'v', 'm14-c12-v2');`)}
    ${ob(C.c1, 'owed', 80000, NOV, 'NULL', null, 'm14-c12-after-void')}
    v := v || '|' || (r ->> 'invoice_id' IS NOT NULL);
    -- The first save's key again, now that its invoice is voided: refused, never reported as recorded.
    ${refuse(`r3 := public.record_opening_balance('${C.c1}', 'owed', 80000, ${NOV}, NULL, NULL, 'm14-c12');`)} v := v || '|' || (t ~ 'OPENING_BALANCE_REPLAY_VOIDED');`,
    'true|true|1|2|true|3|true|true'],
  ['13 no commission, tax, discount or early-pay', ADMIN, `
    n := (SELECT earned_cents FROM public._report_commission_cents_20270203(DATE '2026-11-01', DATE '2026-11-30'));
    ${ob(C.c1, 'owed', 80000, NOV)}
    v := concat_ws('|', (SELECT string_agg(charge_type || ':' || cost_cents, ',') FROM public.invoice_items WHERE invoice_id = (r ->> 'invoice_id')::uuid),
      public._invoice_sales_tax_cents_20270109((r ->> 'invoice_id')::uuid), ${inv('discount_date')} IS NULL, ${inv('discount_earned_cents')},
      (SELECT earned_cents FROM public._report_commission_cents_20270203(DATE '2026-11-01', DATE '2026-11-30')) = n);`,
    'other:0|0|true|0|true'],
  ['15 as-of aging the day before: not on it, no flag; today: on it', ADMIN, `
    ${ob(C.c1, 'owed', 80000, NOV)}
    v := concat_ws('|', COALESCE((SELECT total_outstanding::text || ':' || COALESCE(unavailable_reason, '-') FROM public._get_ar_aging_impl_20270316(DATE '2026-11-09', '${C.c1}')), 'absent'),
      (SELECT total_outstanding::text || ':' || COALESCE(unavailable_reason, '-') FROM public._get_ar_aging_impl_20270316(${TODAY}, '${C.c1}')));`,
    'absent|800.00:-'],
  ['16 delete an unused opening credit; refund outside CRX from one; balance check clean', ADMIN, `
    ${ob(C.c8, 'credit', 15000, TODAY)}
    ${refuse(`r2 := public.edit_prepay_credit((r ->> 'prepay_credit_id')::uuid, 900000, NULL, NULL, NULL, NULL, 'm14-c16-edit');`)} f0 := t;
    ${asUser(`r2 := public.delete_prepay_credit((r ->> 'prepay_credit_id')::uuid, 'entered twice', '${ADMIN}', 'm14-c16-del');`)}
    ${ob(C.c8, 'credit', 20000, TODAY)}
    ${asUser(`r3 := public.record_outside_refund('${C.c8}', 5000, ${TODAY}, 'QB check 1042', 'closing account', NULL, '${ADMIN}', 'm14-c16-refund');`)}
    ${asUser(`t := (SELECT (x ->> 'ok') FROM jsonb_array_elements(public.get_prepay_balance_check('${C.c8}')) x);`)}
    v := concat_ws('|', (SELECT prepay_balance_cents FROM public.customers WHERE id = '${C.c8}'), t, f0 ~ 'OPENING_BALANCE_LOCKED');`,
    '15000|true|true'],
  ['17 guards: line edit, direct insert, type change, season/posting stamp, credit delete and bad inputs refused', ADMIN, `
    ${ob(C.c1, 'owed', 80000, NOV)}
    BEGIN UPDATE public.invoice_items SET extended_cents = 1 WHERE invoice_id = (r ->> 'invoice_id')::uuid; f0 := 'NOT REFUSED'; EXCEPTION WHEN OTHERS THEN f0 := SQLERRM; END;
    BEGIN INSERT INTO public.invoices (customer_id, invoice_type, status, invoice_date, created_by) VALUES ('${C.c1}', 'opening_balance', 'draft', ${TODAY}, '${ADMIN}'); f1 := 'NOT REFUSED'; EXCEPTION WHEN OTHERS THEN f1 := SQLERRM; END;
    BEGIN UPDATE public.invoices SET invoice_type = 'misc_charge' WHERE id = (r ->> 'invoice_id')::uuid; f2 := 'NOT REFUSED'; EXCEPTION WHEN OTHERS THEN f2 := SQLERRM; END;
    BEGIN UPDATE public.invoices SET total_amount_cents = 800000 WHERE id = (r ->> 'invoice_id')::uuid; t2 := 'NOT REFUSED'; EXCEPTION WHEN OTHERS THEN t2 := SQLERRM; END;
    BEGIN UPDATE public.invoice_items SET notes = 'edited' WHERE invoice_id = (r ->> 'invoice_id')::uuid; t := 'NOT REFUSED'; EXCEPTION WHEN OTHERS THEN t := SQLERRM; END;
    BEGIN UPDATE public.invoices SET customer_id = '${C.c2}' WHERE id = (r ->> 'invoice_id')::uuid; f2 := f2 || ' / NOT REFUSED'; EXCEPTION WHEN OTHERS THEN f2 := f2 || ' / ' || SQLERRM; END;
    BEGIN UPDATE public.invoices SET due_date = due_date - 30 WHERE id = (r ->> 'invoice_id')::uuid; f2 := f2 || ' / NOT REFUSED'; EXCEPTION WHEN OTHERS THEN f2 := f2 || ' / ' || SQLERRM; END;
    BEGIN DELETE FROM public.invoices WHERE id = (r ->> 'invoice_id')::uuid; f2 := f2 || ' / NOT REFUSED'; EXCEPTION WHEN OTHERS THEN f2 := f2 || ' / ' || SQLERRM; END;
    BEGIN INSERT INTO public.prepay_credits (customer_id, original_amount_cents, balance_cents, season, source_type, created_by) VALUES ('${C.c1}', 100, 100, 2027, 'opening_balance', '${ADMIN}'); f1 := f1 || ' / NOT REFUSED'; EXCEPTION WHEN OTHERS THEN f1 := f1 || ' / ' || SQLERRM; END;
    v := concat_ws('|', f0 ~ 'OPENING_BALANCE_LOCKED', f1 ~ '^OPENING_BALANCE_RECORD_ONLY.* / OPENING_BALANCE_RECORD_ONLY', (f2 ~ '^OPENING_BALANCE_TYPE_LOCKED[^/]* / OPENING_BALANCE_LOCKED[^/]* / OPENING_BALANCE_LOCKED[^/]* / ' AND f2 !~ 'NOT REFUSED'),
      t2 ~ 'OPENING_BALANCE_LOCKED', t ~ 'OPENING_BALANCE_LOCKED');
    BEGIN UPDATE public.invoices SET season = season - 1 WHERE id = (r ->> 'invoice_id')::uuid; t := 'NOT REFUSED'; EXCEPTION WHEN OTHERS THEN t := SQLERRM; END;
    BEGIN UPDATE public.invoices SET posted_at = posted_at - interval '40 days' WHERE id = (r ->> 'invoice_id')::uuid; t := t || ' / NOT REFUSED'; EXCEPTION WHEN OTHERS THEN t := t || ' / ' || SQLERRM; END;
    BEGIN UPDATE public.invoices SET total_cost_cents = 50000 WHERE id = (r ->> 'invoice_id')::uuid; t := t || ' / NOT REFUSED'; EXCEPTION WHEN OTHERS THEN t := t || ' / ' || SQLERRM; END;
    v := v || '|' || (t ~ '^OPENING_BALANCE_LOCKED[^/]* / OPENING_BALANCE_LOCKED[^/]* / OPENING_BALANCE_LOCKED');
    ${ob(C.c1, 'credit', 100, TODAY)}
    BEGIN DELETE FROM public.prepay_credits WHERE id = (r ->> 'prepay_credit_id')::uuid; t := 'NOT REFUSED'; EXCEPTION WHEN OTHERS THEN t := SQLERRM; END;
    v := v || '|' || (t ~ 'OPENING_BALANCE_LOCKED');
    ${refuse(`r2 := public.record_opening_balance('${C.c1}', 'owed', 0, ${TODAY}, NULL, NULL, 'm14-c17-zero');`)} v := v || '|' || (t ~ 'INVALID_AMOUNT');
    ${refuse(`r2 := public.record_opening_balance('${C.c1}', 'gift', 100, ${TODAY}, NULL, NULL, 'm14-c17-kind');`)} v := v || '|' || (t ~ 'BAD_VALUE');
    ${refuse(`r2 := public.record_opening_balance('${C.c1}', 'owed', 100, ${TODAY} + 1, NULL, NULL, 'm14-c17-future');`)} v := v || '|' || (t ~ 'AS_OF_IN_FUTURE');
    ${refuse(`r2 := public.record_opening_balance('${C.c1}', 'credit', 100, ${TODAY}, ${TODAY}, NULL, 'm14-c17-due');`)} v := v || '|' || (t ~ 'BAD_VALUE');
    ${refuse(`r2 := public.record_opening_balance('${C.c1}', 'owed', 100, ${TODAY}, NULL, NULL, NULL);`)} v := v || '|' || (t ~ 'IDEMPOTENCY_KEY_REQUIRED');
    ${refuse(`r2 := public.record_opening_balance('${C.c1}', 'owed', 100, DATE '0026-11-10', NULL, NULL, 'm14-c17-old');`)} v := v || '|' || (t ~ 'BAD_VALUE');
    ${refuse(`r2 := public.record_opening_balance('${C.c1}', 'credit', 100, ${NOV}, NULL, NULL, 'm14-c17-credit-last-month');`)} v := v || '|' || (t ~ 'current month');
    ${refuse(`r2 := public.record_opening_balance('${C.c1}', 'owed', 100, ${TODAY}, DATE '1999-12-31', NULL, 'm14-c17-olddue');`)} v := v || '|' || (t ~ 'BAD_VALUE');
    ${refuse(`r2 := public.record_opening_balance('${id('ff')}', 'owed', 100, ${TODAY}, NULL, NULL, 'm14-c17-nocust');`)} v := v || '|' || (t ~ 'CUSTOMER_NOT_FOUND');
    -- The line guard reads the parent invoice as its owner, so the writer's RLS can't hide it (Sol r8 MED).
    v := v || '|' || (SELECT prosecdef FROM pg_proc WHERE oid = 'public._guard_opening_balance_lines_20270416()'::regprocedure);`,
    'true|true|true|true|true|true|true|true|true|true|true|true|true|true|true|true|true'],
  ['18 purchase and spend reads leave an opening balance out (year-end: invoiced and count)', ADMIN, `
    ${asUser(`r2 := public.get_customer_purchase_summary('${C.c3}', NULL) - 'top_products';
      t := (SELECT this_season_cents::text FROM public.get_rep_customer_purchase_flags(NULL) WHERE customer_id = '${C.c3}');
      t2 := (public.get_customer_prep_card('${C.c3}') -> 'last_invoice')::text;
      r3 := public.get_customer_year_end_summary('${C.c3}', public.compute_season(${TODAY})) -> 'financial';
      f0 := public.get_call_list_prepay_prospects(NULL, 0)::text;
      f1 := (public.get_customer_year_end_summary('${C.c3}', public.compute_season(${TODAY})) -> 'product_usage')::text;`)}
    ${ob(C.c3, 'owed', 50000, TODAY)}
    ${asUser(`v := concat_ws('|', (public.get_customer_purchase_summary('${C.c3}', NULL) - 'top_products') = r2,
      (SELECT this_season_cents::text FROM public.get_rep_customer_purchase_flags(NULL) WHERE customer_id = '${C.c3}') IS NOT DISTINCT FROM t,
      (public.get_customer_prep_card('${C.c3}') -> 'last_invoice')::text IS NOT DISTINCT FROM t2,
      (public.get_customer_year_end_summary('${C.c3}', public.compute_season(${TODAY})) -> 'financial' -> 'total_invoiced_cents') = r3 -> 'total_invoiced_cents',
      (public.get_customer_year_end_summary('${C.c3}', public.compute_season(${TODAY})) -> 'financial' -> 'invoice_count') = r3 -> 'invoice_count',
      (public.get_customer_year_end_summary('${C.c3}', public.compute_season(${TODAY})) -> 'financial' ->> 'outstanding_balance_cents')::bigint - (r3 ->> 'outstanding_balance_cents')::bigint,
      public.get_call_list_prepay_prospects(NULL, 0)::text = f0,
      (public.get_customer_year_end_summary('${C.c3}', public.compute_season(${TODAY})) -> 'product_usage')::text = f1);`)}`,
    'true|true|true|true|true|50000|true|true'],
  ['19 the Financials line read: rep own customer only, Office any, names for admins only, driver refused', ADMIN, `
    ${ob(C.c5, 'owed', 30000, NOV)} ${ob(C.c5, 'credit', 1500, TODAY)}
    ${asUser(`f2 := (SELECT count(*) || ':' || count(entered_by_name) FROM public.get_customer_opening_balances('${C.c5}'));`)}
    ${signIn(REP)} ${asUser(`t2 := (SELECT count(*) || ':' || count(entered_by_name) || ':' || sum(amount_cents) FROM public.get_customer_opening_balances('${C.c5}'));`)}
    ${refuse(`PERFORM public.get_customer_opening_balances('${C.c1}');`)} f0 := t;
    ${signIn(OFFICE)} ${asUser(`f1 := (SELECT count(*) || ':' || count(entered_by_name) FROM public.get_customer_opening_balances('${C.c5}'));`)}
    ${signIn(DRIVER)} ${refuse(`PERFORM public.get_customer_opening_balances('${C.c5}');`)}
    v := concat_ws('|', f2, t2, f0 ~ 'CUSTOMER_SCOPE_DENIED', f1, t ~ 'INSUFFICIENT_ROLE');`,
    '2:2|2:0:31500|true|2:0|true'],
  ['20 year-end summary: a rep reads an own customer only (Mason, #51 Q9); the opening balance is listed', ADMIN, `
    ${ob(C.c5, 'owed', 30000, TODAY)} ${ob(C.c1, 'owed', 20000, TODAY)}
    ${signIn(REP)}
    ${asUser(`v := (SELECT count(*) FROM jsonb_array_elements(public.get_customer_year_end_summary('${C.c5}', public.compute_season(${TODAY})) -> 'invoices') x WHERE x ->> 'invoice_type' = 'opening_balance')::text;`)}
    ${refuse(`PERFORM public.get_customer_year_end_summary('${C.c1}', public.compute_season(${TODAY}));`)}
    v := concat_ws('|', v, t ~ 'CUSTOMER_SCOPE_DENIED');`,
    '1|true'],
  ['21 prep card: a rep sees amount owed on an own customer only; prepay stays open to every rep (Mason, #51 Q9)', ADMIN, `
    ${ob(C.c5, 'owed', 30000, TODAY)} ${ob(C.c1, 'owed', 20000, TODAY)} ${ob(C.c1, 'credit', 1500, TODAY)}
    ${signIn(REP)}
    ${asUser(`v := concat_ws('|',
      public.get_customer_prep_card('${C.c5}') -> 'balance_credit' ->> 'open_ar_cents',
      (public.get_customer_prep_card('${C.c1}') -> 'balance_credit' -> 'open_ar_cents') = 'null'::jsonb,
      public.get_customer_prep_card('${C.c1}') -> 'balance_credit' ->> 'prepay_balance_cents');`)}
    ${signIn(ADMIN)}
    ${asUser(`v := concat_ws('|', v, public.get_customer_prep_card('${C.c1}') -> 'balance_credit' ->> 'open_ar_cents');`)}`,
    '30000|true|1500|20000'],
  ['22 year-end summary adds up: invoiced + opening balance = the invoice rows; a season holding only an opening balance is no prior season', ADMIN, `
    ${ob(C.c3, 'owed', 50000, TODAY)} ${ob(C.c6, 'owed', 20000, TODAY)}
    ${asUser(`r := public.get_customer_year_end_summary('${C.c3}', public.compute_season(${TODAY}));
      v := concat_ws('|',
        r -> 'financial' ->> 'opening_balance_cents',
        (r -> 'financial' ->> 'total_invoiced_cents')::bigint + (r -> 'financial' ->> 'opening_balance_cents')::bigint
          = (SELECT sum((x ->> 'total_amount_cents')::bigint) FROM jsonb_array_elements(r -> 'invoices') x),
        r -> 'financial' ->> 'invoice_count',
        public.get_customer_year_end_summary('${C.c6}', public.compute_season(${TODAY}) + 1) -> 'prior_season' = 'null'::jsonb);`)}`,
    '50000|true|1|true'],
  ['23 finance charges leave an opening balance out (Mason: no interest on Chem Man balances yet)', ADMIN, `
    ${ob(C.c9, 'owed', 100000, NOV, `${TODAY} - 75`)}
    ${asUser(`r := public.generate_finance_charges(${TODAY}, '${ADMIN}', ARRAY['${C.c9}']::uuid[], 'm14-c23-fc');
      v := concat_ws('|',
        (SELECT count(*) FROM public.preview_finance_charges(${TODAY}) p WHERE p.customer_id = '${C.c9}'),
        (SELECT count(*) FROM public.finance_charges WHERE customer_id = '${C.c9}'));`)}`,
    '0|0'],
];

function runCases(stage) {
  const failed = [];
  for (const [label, uid, body, expected] of CASES) {
    // psql prints booleans as t/f and numerics at full scale; compare the values.
    const got = attempt(uid, body).replace(/(\d+\.\d{2})0+\b/g, '$1').replace(/(?<=^|\||,)t(?=$|\||,)/g, 'true').replace(/(?<=^|\||,)f(?=$|\||,)/g, 'false');
    const pass = got === `ok|${expected}`;
    if (stage === 'before' ? pass : !pass) failed.push(`${label}\n    expected: ${stage === 'before' ? '(a failure)' : expected}\n    got:      ${got}`);
  }
  return failed;
}

let exitCode = 0;
try {
  resetOrBuild();
  seed();
  const before = runCases('before');
  if (before.length) throw new Error(`cases passed before the apply:\n  ${before.join('\n  ')}`);
  console.log(`BEFORE: all ${CASES.length} cases fail (no writer yet)`);
  const fig0 = figures(); const md5Before = bodyMd5();
  const apply = docker(['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-1'], { input: MIGRATION, allowFailure: true });
  if (apply.status !== 0) throw new Error(`apply failed:\n${apply.stderr}`);
  // 14) every month's figures and P&L identical before and after the apply (the new figure aside).
  assert.deepEqual(figures(), fig0, '14 Month-End figures and P&L changed for a month with no opening balance');
  console.log('PASS 14 every month identical before and after the apply');
  const again = docker(['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-1'], { input: MIGRATION, allowFailure: true });
  assert.notEqual(again.status, 0); assert.match(again.stderr, /M14_PREFLIGHT: already applied/);
  console.log('PASS a second apply stops at its preflight');
  // The reverse script restores the chain (before any opening-balance row exists), then the migration goes back on.
  const sqlIn = (input) => docker(['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-1'], { input, allowFailure: true });
  const rev = sqlIn(REVERSE);
  if (rev.status !== 0) throw new Error(`reverse failed:\n${rev.stderr}`);
  assert.deepEqual(bodyMd5(), md5Before, 'reverse restores the three bodies');
  assert.equal(scalar("SELECT count(*) FROM pg_proc WHERE proname = 'record_opening_balance';"), '0');
  const reapply = sqlIn(MIGRATION);
  if (reapply.status !== 0) throw new Error(`re-apply after reverse failed:\n${reapply.stderr}`);
  console.log('PASS the reverse script restores the bodies; the migration applies again after it');
  seedAfter();
  const after = runCases('after');
  if (after.length) throw new Error(`failing after the apply:\n  ${after.join('\n  ')}`);
  console.log(`AFTER: all ${CASES.length} cases pass`);
  console.log('M14_OPENING_BALANCES_PROOF_PASS');
} catch (e) {
  console.error(e.message); exitCode = 1;
} finally {
  if (!KEEP) removeContainer();
}
process.exit(exitCode);
