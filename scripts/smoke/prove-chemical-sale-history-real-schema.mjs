#!/usr/bin/env node
/**
 * Real-schema proof for M15, the chemical sale history report: 20270422180000_m15_chemical_sale_history.sql.
 * Plan: vault Plans/2026-12-03 M15 chemical history report plan.md, section 8. Written first: before the apply every
 * case fails (get_chemical_sale_history does not exist); after it every case passes; a second apply stops at its
 * preflight; the reverse script drops it and the migration applies again; get_chemical_history is byte-identical.
 *
 * Container: undo-paths/harness.mjs replays every post-baseline migration up to M15 (network none). Users: admin, rep,
 * driver (harness) and Office. Fixture (committed, test setup in replica mode as the per-payer prover seeds): November
 * 2026 chemical sales for four [M15] customers; the rep is in [M15] One Farm's commission split only.
 *   I1  One Farm, posted 11/03: Glyphosate 30 gal @ $21.50 (cost $15.20), Dual II Magnum (RUP) 10 gal @ $95.00
 *       (cost $71.30), plus a freight line, a standing discount line and an application-fee line.
 *   I2a/I2b  a 50/50 Bill Split of 2.50 gal Glyphosate @ $18.00 (cost $12.00): Farmer and Landlord each 1.25 gal,
 *       $22.50, one split group, posted 11/12.
 *   I3  One Farm, paid 11/20: Headline AMP 2.5 gal at $0.00 (cost $88.00), a no-charge line.
 *   I4  Other Farm, overdue 11/30: AMS 40 lb @ $0.85 (cost $0.55); the line's vendor Helena Agri, the product's CHS.
 *   Left out: a draft, a voided, a deleted and a credit memo with Glyphosate lines in November; posted sales on 10/31
 *   and 12/01; a misc charge with a product line.
 * Cases (each rolled back):
 *   1) one-payer sale: 2 rows equal to the invoice lines (qty, unit, price, total, cost, margin, EPA, RUP, Mfg).
 *   2) the 50/50 split: 2 rows, 1.25 gal each, own invoice numbers, one split group, 50% each; add up to the line.
 *   3) draft, voided, deleted, credit memo, misc charge: no rows. 4) charge, discount, application-fee lines: no rows.
 *   5) each filter alone and together; the date range inclusive on both ends (10/31 and 12/01 out, 11/30 in).
 *   6) line vendor wins over the product's. 7) the $0.00 line: shown, margin NULL.
 *   8) rep: own customers' rows only, cost/total cost/margin NULL, the rest equal to admin's.
 *   9) Office and driver refused. 10) a rep with Reports hidden refused. 11) the month ties out to posted chemical-sale
 *   product lines (total and cost by the P&L rule). 12) missing or reversed dates refused. 13) grants: anon none. 16) a field-and-acre split (Aug I7a/I7b): a plain "Split" on both rows, no percent.
 *
 * Run: node scripts/smoke/prove-chemical-sale-history-real-schema.mjs   (needs Docker)
 * Prints M15_CHEMICAL_SALE_HISTORY_PROOF_PASS; otherwise lists each failing case and exits 1.
 * CRX_M15_KEEP=1 keeps the container (snapshot m15_base); CRX_M15_CONTAINER=<name> reuses it.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const REUSE = process.env.CRX_M15_CONTAINER || null;
// Reuse only a container this prover kept (the harness names them crx-undo-paths-*): its reset drops the database.
if (REUSE && !/^crx-undo-paths-[\w-]+$/.test(REUSE)) throw new Error(`CRX_M15_CONTAINER must be a kept crx-undo-paths-* proof container, not ${REUSE}`);
if (REUSE) process.env.UNDO_PATHS_CONTAINER = REUSE;
const H = await import('./undo-paths/harness.mjs');
const { buildContainer, removeContainer, seedUsers, USERS, ROOT, NAME, docker, psql, scalar, id, attempt, asUser, refuse, signIn, applyAsOneMessage } = H;

const FILE = '20270422180000_m15_chemical_sale_history.sql';
const MIGRATION_PATH = path.join(ROOT, 'supabase/migrations', FILE);
const REVERSE = readFileSync(path.join(ROOT, 'scripts/smoke/chemical-sale-history-reverse.sql'), 'utf8').replaceAll('\r\n', '\n');
const KEEP = REUSE !== null || process.env.CRX_M15_KEEP === '1';
const OFFICE = id('a5');
const ADMIN = USERS.admin, REP = USERS.rep, DRIVER = USERS.driver;
const C = { one: id('b1'), farmer: id('b2'), landlord: id('b3'), other: id('b4') };
const P = { gly: id('c1'), dual: id('c2'), headline: id('c3'), ams: id('c4') };
const I = Object.fromEntries(['i1', 'i2a', 'i2b', 'i3', 'i4', 'draft', 'voided', 'deleted', 'credit', 'misc', 'oct', 'dec'].map((k, n) => [k, id(`d${n + 1}`)]));
const ORDER = id('e1'), OITEM = id('e2'), GROUP = id('e3');
// September fixtures (outside every November/5f range): RUP sources, a fee line with a product, a per-line split share.
const S = { i5: id('f1'), i6a: id('f2'), i6b: id('f3'), order: id('f4'), oitem: id('f5'), group: id('f6'), rupLine: id('f7'), regLine: id('f8') };
// August fixture: an order split by field and acre (order_item_field_allocations), billed to two payers in one group.
const F = { field: id('f9'), order: id('fa'), oitem: id('fb'), group: id('fc'), i7a: id('fd'), i7b: id('fe') };
const SEP = "DATE '2026-09-01', DATE '2026-09-30'";
const AUG = "DATE '2026-08-01', DATE '2026-08-31'";
const NOV = "DATE '2026-11-01', DATE '2026-11-30'";

const sq = (s) => (s === null ? 'NULL' : `'${String(s).replaceAll("'", "''")}'`);
/** Rows of the report as text, `cols` joined by ':' (NULL as '-'), rows by ','. */
const report = (args, cols) => `(SELECT coalesce(string_agg(concat_ws(':', ${cols.map((k) => `coalesce(${k.startsWith('(') ? k : `r.${k}`}::text, '-')`).join(', ')}), ',' ORDER BY r.invoice_date, r.invoice_number, r.line_order), '')
  FROM public.get_chemical_sale_history(${args}) r)`;
const reportAs = (args, cols) => asUser(`v := ${report(args, cols)};`);
const NUMS = ['invoice_number', 'quantity', 'total_cents'];

function resetOrBuild() {
  if (!REUSE) {
    buildContainer({ stopBefore: FILE });
    seedUsers();
    psql(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
      ('${OFFICE}', 'm15-office@example.invalid', '{"full_name":"[M15] Office","role":"office"}'::jsonb);`);
    if (KEEP) templateSql("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'postgres' AND pid <> pg_backend_pid();", 'CREATE DATABASE m15_base TEMPLATE postgres;');
    return;
  }
  assert.equal(docker(['exec', NAME, 'psql', '-U', 'postgres', '-d', 'template1', '-At', '-c', "SELECT count(*) FROM pg_database WHERE datname = 'm15_base';"]).stdout.trim(), '1', 'reuse: snapshot m15_base missing');
  templateSql('DROP DATABASE IF EXISTS postgres WITH (FORCE);', 'CREATE DATABASE postgres TEMPLATE m15_base OWNER postgres;');
}
// The snapshot holds the replayed schema and users only; the fixture goes in on every run.
function resetAndSeed() { resetOrBuild(); seed(); }
function templateSql(...statements) {
  docker(['exec', NAME, 'psql', '-U', 'supabase_admin', '-d', 'template1', '-v', 'ON_ERROR_STOP=1', ...statements.flatMap((s) => ['-c', s])]);
}

function seed() {
  assert.equal(scalar(`SELECT role FROM public.profiles WHERE id = '${OFFICE}';`), 'office', 'Office user seeded');
  const inv = (key, cust, type, status, date, extra = {}) => `('${I[key]}', 'M15-${key.toUpperCase()}', '${cust}', '${type}', '${status}', DATE '${date}', 2026, '${ADMIN}', ${extra.order ? `'${extra.order}'` : 'NULL'}, ${extra.group ? `'${extra.group}'` : 'NULL'}, ${extra.deleted ? 'now()' : 'NULL'}, ${extra.crop ? sq(extra.crop) : 'NULL'}, ${status === 'draft' ? 'NULL' : 'now()'})`;
  const line = (key, prod, qty, unit, price, cost, sort, extra = {}) => `('${I[key]}', ${prod ? `'${prod}'` : 'NULL'}, ${sq(extra.desc ?? 'Product line')}, ${qty}, ${sq(unit)}, ${price}, ${extra.ext ?? `ROUND(${qty} * ${price})::bigint`}, ${cost}, ${sort}, ${sq(extra.charge ?? null)}, ${extra.fee ? 'true' : 'false'}, ${sq(extra.vendor ?? null)}, ${extra.acres ?? 'NULL'}, ${extra.oi ? `'${extra.oi}'` : 'NULL'})`;
  psql(`BEGIN;
    -- Test setup only: replica mode skips the governance triggers so the rows go in as written.
    SET LOCAL session_replication_role = replica;
    INSERT INTO public.customers (id, farm_name, account_number, is_active, default_commission_split) VALUES
      ('${C.one}', '[M15] One Farm', 'M15-1', true, jsonb_build_object('splits', jsonb_build_array(jsonb_build_object('recipient_user_id', '${REP}', 'percent', 100)))),
      ('${C.farmer}', '[M15] Farmer', 'M15-2', true, NULL),
      ('${C.landlord}', '[M15] Landlord', 'M15-3', true, jsonb_build_object('splits', jsonb_build_array(jsonb_build_object('recipient_user_id', '${ADMIN}', 'percent', 100)))),
      ('${C.other}', '[M15] Other Farm', 'M15-4', true, '{}'::jsonb);
    INSERT INTO public.products (id, product_name, manufacturer, vendor, category, epa_registration, is_rup, unit_size, product_form, inventory_unit) VALUES
      ('${P.gly}', '[M15] Glyphosate 4 Plus', 'Loveland', 'Nutrien Ag', 'Herbicide', '34704-890', false, 'gal', 'liquid', 'gal'),
      ('${P.dual}', '[M15] Dual II Magnum', 'Syngenta', 'Helena Agri', 'Herbicide', '100-818', true, 'gal', 'liquid', 'gal'),
      ('${P.headline}', '[M15] Headline AMP', 'BASF', 'CHS', 'Fungicide', '7969-289', false, 'gal', 'liquid', 'gal'),
      ('${P.ams}', '[M15] Spray-grade AMS', 'WinField', 'CHS', 'Adjuvant ', NULL, false, 'lb', 'dry', 'lb');
    INSERT INTO public.orders (id, order_number, customer_id) VALUES ('${ORDER}', 'M15-ORD-SPLIT', '${C.farmer}');
    INSERT INTO public.order_items (id, order_id, product_id) VALUES ('${OITEM}', '${ORDER}', '${P.gly}');
    INSERT INTO public.order_shares (order_id, customer_id, customer_name, split_percentage, amount_cents)
      VALUES ('${ORDER}', '${C.landlord}', '[M15] Landlord', 50, 2250);
    INSERT INTO public.invoices (id, invoice_number, customer_id, invoice_type, status, invoice_date, season, created_by, order_id, invoice_group_id, deleted_at, crop_type, posted_at) VALUES
      ${inv('i1', C.one, 'chemical_sale', 'posted', '2026-11-03', { crop: 'Corn' })},
      ${inv('i2a', C.farmer, 'chemical_sale', 'posted', '2026-11-12', { order: ORDER, group: GROUP })},
      ${inv('i2b', C.landlord, 'chemical_sale', 'posted', '2026-11-12', { order: ORDER, group: GROUP })},
      ${inv('i3', C.one, 'chemical_sale', 'paid', '2026-11-20')},
      ${inv('i4', C.other, 'chemical_sale', 'overdue', '2026-11-30')},
      ${inv('draft', C.one, 'chemical_sale', 'draft', '2026-11-05')},
      ${inv('voided', C.one, 'chemical_sale', 'voided', '2026-11-06')},
      ${inv('deleted', C.one, 'chemical_sale', 'posted', '2026-11-07', { deleted: true })},
      ${inv('credit', C.one, 'credit_memo', 'posted', '2026-11-08')},
      ${inv('misc', C.one, 'misc_charge', 'posted', '2026-11-09')},
      ${inv('oct', C.one, 'chemical_sale', 'posted', '2026-10-31')},
      ${inv('dec', C.one, 'chemical_sale', 'posted', '2026-12-01')};
    INSERT INTO public.invoice_items (invoice_id, product_id, description, quantity, unit_size, unit_price_cents, extended_cents, cost_cents, sort_order, charge_type, is_application_fee, vendor, acres, order_item_id) VALUES
      ${line('i1', P.gly, 30, 'gal', 2150, 1520, 0, { acres: 120 })},
      ${line('i1', P.dual, 10, 'gal', 9500, 7130, 1)},
      ${line('i1', null, 1, null, 2500, 0, 2, { charge: 'freight', desc: 'Freight' })},
      ${line('i1', null, 1, null, -1000, 0, 3, { charge: 'standing_discount', desc: 'Standing discount' })},
      ${line('i1', null, 1, null, 4000, 0, 4, { fee: true, desc: 'Application fee' })},
      ${line('i2a', P.gly, 1.25, 'gal', 1800, 1200, 0, { ext: 2250, oi: OITEM })},
      ${line('i2b', P.gly, 1.25, 'gal', 1800, 1200, 0, { ext: 2250, oi: OITEM })},
      ${line('i3', P.headline, 2.5, 'gal', 0, 8800, 0)},
      ${line('i4', P.ams, 40, 'lb', 85, 55, 0, { vendor: 'Helena Agri' })},
      ${['draft', 'voided', 'deleted', 'credit', 'misc', 'oct', 'dec'].map((k) => line(k, P.gly, 5, 'gal', 2000, 1500, 0)).join(',\n      ')};
    -- September: I5 has a line with a sale-time RUP record (product not RUP), a line whose own EPA reg is RUP in the
    -- registry, a plain line and an application-fee line that carries a product. I6a/I6b split a line 75/25 by its own
    -- share while the card says 50/50.
    INSERT INTO public.orders (id, order_number, customer_id) VALUES ('${S.order}', 'M15-ORD-SEP', '${C.farmer}');
    INSERT INTO public.order_items (id, order_id, product_id) VALUES ('${S.oitem}', '${S.order}', '${P.gly}');
    INSERT INTO public.order_shares (order_id, customer_id, customer_name, split_percentage, amount_cents)
      VALUES ('${S.order}', '${C.landlord}', '[M15] Landlord', 50, 1000);
    INSERT INTO public.order_item_shares (order_item_id, customer_id, split_percentage) VALUES ('${S.oitem}', '${C.landlord}', 25);
    INSERT INTO public.invoices (id, invoice_number, customer_id, invoice_type, status, invoice_date, season, created_by, order_id, invoice_group_id, posted_at) VALUES
      ('${S.i5}', 'M15-I5', '${C.one}', 'chemical_sale', 'posted', DATE '2026-09-15', 2026, '${ADMIN}', NULL, NULL, now()),
      ('${S.i6a}', 'M15-I6A', '${C.farmer}', 'chemical_sale', 'posted', DATE '2026-09-16', 2026, '${ADMIN}', '${S.order}', '${S.group}', now()),
      ('${S.i6b}', 'M15-I6B', '${C.landlord}', 'chemical_sale', 'posted', DATE '2026-09-16', 2026, '${ADMIN}', '${S.order}', '${S.group}', now());
    INSERT INTO public.invoice_items (id, invoice_id, product_id, description, quantity, unit_size, unit_price_cents, extended_cents, cost_cents, sort_order, is_application_fee, epa_registration, order_item_id) VALUES
      ('${S.rupLine}', '${S.i5}', '${P.headline}', 'Product line', 1, 'gal', 1000, 1000, 500, 0, false, NULL, NULL),
      ('${S.regLine}', '${S.i5}', '${P.gly}', 'Product line', 1, 'gal', 1000, 1000, 500, 1, false, '352-999', NULL),
      (gen_random_uuid(), '${S.i5}', '${P.gly}', 'Product line', 1, 'gal', 1000, 1000, 500, 2, false, NULL, NULL),
      (gen_random_uuid(), '${S.i5}', '${P.gly}', 'Application fee', 1, 'gal', 4000, 4000, 0, 3, true, NULL, NULL),
      (gen_random_uuid(), '${S.i5}', '${P.gly}', 'Product line', 2, NULL, 1000, 2000, 500, 4, false, NULL, NULL),
      (gen_random_uuid(), '${S.i6a}', '${P.gly}', 'Product line', 3, 'gal', 1000, 3000, 500, 0, false, NULL, '${S.oitem}'),
      (gen_random_uuid(), '${S.i6b}', '${P.gly}', 'Product line', 1, 'gal', 1000, 1000, 500, 0, false, NULL, '${S.oitem}');
    -- August: a field-and-acre split. The tenant is the order's customer and there are no card shares, so the card rule would
    -- have tagged the tenant "Split 100%"; the report shows a plain "Split" on both rows (case 16).
    INSERT INTO public.fields (id, customer_id, field_name, total_acres) VALUES ('${F.field}', '${C.farmer}', '[M15] North 40', 40);
    INSERT INTO public.orders (id, order_number, customer_id) VALUES ('${F.order}', 'M15-ORD-FIELD', '${C.farmer}');
    INSERT INTO public.order_items (id, order_id, product_id) VALUES ('${F.oitem}', '${F.order}', '${P.gly}');
    INSERT INTO public.order_item_field_allocations (order_item_id, field_id, acres) VALUES ('${F.oitem}', '${F.field}', 40);
    INSERT INTO public.invoices (id, invoice_number, customer_id, invoice_type, status, invoice_date, season, created_by, order_id, invoice_group_id, posted_at) VALUES
      ('${F.i7a}', 'M15-I7A', '${C.farmer}', 'chemical_sale', 'posted', DATE '2026-08-20', 2026, '${ADMIN}', '${F.order}', '${F.group}', now()),
      ('${F.i7b}', 'M15-I7B', '${C.landlord}', 'chemical_sale', 'posted', DATE '2026-08-20', 2026, '${ADMIN}', '${F.order}', '${F.group}', now());
    INSERT INTO public.invoice_items (id, invoice_id, product_id, description, quantity, unit_size, unit_price_cents, extended_cents, cost_cents, sort_order, is_application_fee, epa_registration, order_item_id) VALUES
      (gen_random_uuid(), '${F.i7a}', '${P.gly}', 'Product line', 3, 'gal', 1000, 3000, 500, 0, false, NULL, '${F.oitem}'),
      (gen_random_uuid(), '${F.i7b}', '${P.gly}', 'Product line', 2, 'gal', 1000, 2000, 500, 0, false, NULL, '${F.oitem}');
    INSERT INTO public.epa_registrations (epa_registration, rup_status, source, created_by, updated_by) VALUES ('352-999', 'yes', 'M15 proof (invented)', '${ADMIN}', '${ADMIN}')
      ON CONFLICT (epa_registration) DO UPDATE SET rup_status = 'yes';
    -- Headline's catalog EPA reg is RUP in the registry: a line that kept no EPA reg shows the catalog one, and its RUP tag follows it (case 1).
    INSERT INTO public.epa_registrations (epa_registration, rup_status, source, created_by, updated_by) VALUES ('7969-289', 'yes', 'M15 proof (invented)', '${ADMIN}', '${ADMIN}')
      ON CONFLICT (epa_registration) DO UPDATE SET rup_status = 'yes';
    INSERT INTO public.rup_sales_records (customer_id, product_id, sale_date, product_name, quantity, unit, buyer_name, invoice_id, invoice_item_id)
      VALUES ('${C.one}', '${P.headline}', DATE '2026-09-15', '[M15] Headline AMP', 1, 'gal', '[M15] One Farm', '${S.i5}', '${S.rupLine}');
    COMMIT;`);
}

const ALL = ['invoice_number', 'customer_name', 'account_number', 'product_name', 'epa_registration', 'manufacturer', 'vendor', 'category',
  'is_rup', 'crop', 'acres', 'quantity', 'unit', 'unit_price_cents', 'total_cents', 'unit_cost_cents', 'total_cost_cents', 'margin_pct'];
const NO_COST = ALL.filter((k) => !['unit_cost_cents', 'total_cost_cents', 'margin_pct'].includes(k));

/** Each case: [label, uid, PL/pgSQL body setting v, expected v]. */
const CASES = [
  ['1 one-payer sale: two rows equal to its product lines', ADMIN, reportAs(`${NOV}, NULL, '${C.one}'`, ALL),
    'M15-I1:[M15] One Farm:M15-1:[M15] Glyphosate 4 Plus:34704-890:Loveland:Nutrien Ag:Herbicide:false:Corn:120.00:30.0000:gal:2150:64500:1520:45600:29.3,'
    + 'M15-I1:[M15] One Farm:M15-1:[M15] Dual II Magnum:100-818:Syngenta:Helena Agri:Herbicide:true:Corn:-:10.0000:gal:9500:95000:7130:71300:24.9,'
    + 'M15-I3:[M15] One Farm:M15-1:[M15] Headline AMP:7969-289:BASF:CHS:Fungicide:true:-:-:2.5000:gal:0:0:8800:22000:-'],
  ['2 50/50 Bill Split: one row per payer, 1.25 gal each, own invoice, one group, 50%', ADMIN, `
    ${reportAs(`${NOV}, '${P.gly}'`, ['invoice_number', 'customer_name', 'quantity', 'total_cents', 'total_cost_cents', `(r.split_group_id = '${GROUP}')`, 'split_pct::numeric(5,2)'])}
    v := v || '|' || (SELECT sum(quantity)::text || ':' || sum(total_cents)::text FROM public.get_chemical_sale_history(${NOV}, '${P.gly}') r WHERE r.split_group_id IS NOT NULL);`,
    'M15-I1:[M15] One Farm:30.0000:64500:45600:-:-,M15-I2A:[M15] Farmer:1.2500:2250:1500:true:50.00,M15-I2B:[M15] Landlord:1.2500:2250:1500:true:50.00|2.5000:4500'],
  ['3+4 only posted/overdue/paid chemical-sale product lines in November', ADMIN, reportAs(NOV, ['invoice_number', 'product_name']),
    'M15-I1:[M15] Glyphosate 4 Plus,M15-I1:[M15] Dual II Magnum,M15-I2A:[M15] Glyphosate 4 Plus,M15-I2B:[M15] Glyphosate 4 Plus,M15-I3:[M15] Headline AMP,M15-I4:[M15] Spray-grade AMS'],
  ['5a product filter', ADMIN, reportAs(`${NOV}, '${P.gly}'`, NUMS), 'M15-I1:30.0000:64500,M15-I2A:1.2500:2250,M15-I2B:1.2500:2250'],
  ['5b customer filter is the payer, not the sale\'s customer', ADMIN, reportAs(`${NOV}, NULL, '${C.landlord}'`, NUMS), 'M15-I2B:1.2500:2250'],
  ['5c manufacturer contains, any case; a % is literal', ADMIN, `${reportAs(`${NOV}, NULL, NULL, NULL, 'LOVE'`, ['invoice_number'])}
    v := v || '|' || ${report(`${NOV}, NULL, NULL, NULL, '%'`, ['invoice_number'])};`, 'M15-I1,M15-I2A,M15-I2B|'],
  ['5d category; a stored trailing space still matches', ADMIN, `${reportAs(`${NOV}, NULL, NULL, NULL, NULL, 'Fungicide'`, ['invoice_number'])}
    v := v || '|' || ${report(`${NOV}, NULL, NULL, NULL, NULL, 'Adjuvant'`, ['invoice_number'])};`, 'M15-I3|M15-I4'],
  ['5e every filter together', ADMIN, reportAs(`${NOV}, '${P.gly}', '${C.landlord}', ' nutrien ag ', 'loveland', 'Herbicide'`, NUMS), 'M15-I2B:1.2500:2250'],
  ['5f dates inclusive on both ends; one day', ADMIN, `${reportAs("DATE '2026-11-30', DATE '2026-11-30'", ['invoice_number'])}
    v := v || '|' || ${report("DATE '2026-10-31', DATE '2026-12-01'", ['invoice_number'])};`,
    'M15-I4|M15-OCT,M15-I1,M15-I1,M15-I2A,M15-I2B,M15-I3,M15-I4,M15-DEC'],
  ['6 vendor: the line\'s wins over the product\'s', ADMIN, `${reportAs(`${NOV}, NULL, NULL, 'helena agri'`, ['invoice_number', 'product_name', 'vendor'])}
    v := v || '|' || ${report(`${NOV}, NULL, NULL, 'CHS'`, ['invoice_number'])};`,
    'M15-I1:[M15] Dual II Magnum:Helena Agri,M15-I4:[M15] Spray-grade AMS:Helena Agri|M15-I3'],
  ['7 $0.00 line: shown, margin blank', ADMIN, reportAs(`${NOV}, '${P.headline}'`, ['total_cents', 'total_cost_cents', 'margin_pct']), '0:22000:-'],
  ['8 rep: own customers only, no cost or margin, other columns equal admin\'s', ADMIN, `
    t := ${report(`${NOV}, NULL, '${C.one}'`, NO_COST)};
    ${signIn(REP)}
    ${asUser(`v := ${report(NOV, NO_COST)} = t;
      v := v || '|' || ${report(NOV, ['invoice_number', 'unit_cost_cents', 'total_cost_cents', 'margin_pct'])};
      v := v || '|' || ${report(`${NOV}, NULL, '${C.landlord}'`, ['invoice_number'])};`)}`,
    'true|M15-I1:-:-:-,M15-I1:-:-:-,M15-I3:-:-:-|'],
  ['9 Office and driver refused', ADMIN, `
    ${signIn(OFFICE)} ${refuse(`PERFORM * FROM public.get_chemical_sale_history(${NOV});`)} f0 := t;
    ${signIn(DRIVER)} ${refuse(`PERFORM * FROM public.get_chemical_sale_history(${NOV});`)}
    -- 'missing' when the report does not exist yet (before the apply), so that failure is told apart.
    v := CASE WHEN f0 ~ 'PAGE_ACCESS_DENIED' THEN 'true' WHEN f0 ~ 'get_chemical_sale_history.* does not exist' THEN 'missing' ELSE f0 END
      || '|' || CASE WHEN t ~ 'PAGE_ACCESS_DENIED' THEN 'true' WHEN t ~ 'get_chemical_sale_history.* does not exist' THEN 'missing' ELSE t END;`, 'true|true'],
  ['10 a rep with Reports hidden is refused', ADMIN, `
    UPDATE public.profiles SET denied_pages = ARRAY['reports'] WHERE id = '${REP}';
    ${signIn(REP)} ${refuse(`PERFORM * FROM public.get_chemical_sale_history(${NOV});`)}
    v := CASE WHEN t ~ 'PAGE_ACCESS_DENIED' THEN 'true' WHEN t ~ 'get_chemical_sale_history.* does not exist' THEN 'missing' ELSE t END;`, 'true'],
  ['11 the month ties out to posted chemical-sale product lines (total, cost by the P&L rule)', ADMIN, `
    ${asUser(`r := (SELECT jsonb_build_object('n', count(*), 't', sum(total_cents), 'c', sum(total_cost_cents)) FROM public.get_chemical_sale_history(${NOV}));`)}
    r2 := (SELECT jsonb_build_object('n', count(*), 't', sum(ii.extended_cents), 'c', sum(ROUND(ii.cost_cents * ii.quantity)::bigint))
             FROM public.invoice_items ii JOIN public.invoices i ON i.id = ii.invoice_id
            WHERE i.invoice_type = 'chemical_sale' AND i.status IN ('posted', 'overdue', 'paid') AND i.deleted_at IS NULL
              AND i.invoice_date BETWEEN ${NOV.replace(', ', ' AND ')} AND ii.product_id IS NOT NULL
              AND ii.charge_type IS NULL AND ii.is_application_fee IS NOT TRUE);
    v := (r = r2)::text || '|' || r::text;`, 'true|{"c": 144100, "n": 6, "t": 167400}'],
  ['12 missing or reversed dates refused', ADMIN, `
    ${refuse('PERFORM * FROM public.get_chemical_sale_history(NULL, DATE \'2026-11-30\');')} f0 := t;
    ${refuse('PERFORM * FROM public.get_chemical_sale_history(DATE \'2026-11-30\', DATE \'2026-11-01\');')}
    v := CASE WHEN f0 ~ 'CHEMICAL_SALE_HISTORY_DATES_INVALID' THEN 'true' WHEN f0 ~ 'get_chemical_sale_history.* does not exist' THEN 'missing' ELSE f0 END
      || '|' || CASE WHEN t ~ 'CHEMICAL_SALE_HISTORY_DATES_INVALID' THEN 'true' WHEN t ~ 'get_chemical_sale_history.* does not exist' THEN 'missing' ELSE t END;`, 'true|true'],
  ['14 RUP from the sale-time RUP record or the line registry status; a fee line with a product is left out', ADMIN,
    reportAs(SEP, ['invoice_number', 'line_order', 'is_rup', 'unit']), 'M15-I5:0:true:gal,M15-I5:1:true:gal,M15-I5:2:false:gal,M15-I5:4:false:-,M15-I6A:0:false:gal,M15-I6B:0:false:gal'],
  ['15 a line own split share wins over the card (75/25, not 50/50)', ADMIN,
    reportAs(SEP + ", '" + P.gly + "'", ['invoice_number', 'quantity', 'split_pct::numeric(5,2)']), 'M15-I5:1.0000:-,M15-I5:1.0000:-,M15-I5:2.0000:-,M15-I6A:3.0000:75.00,M15-I6B:1.0000:25.00'],
  ['16 a field-and-acre split shows a plain "Split" on every payer (no percent from the card rule)', ADMIN,
    reportAs(AUG, ['invoice_number', 'quantity', '(r.split_group_id IS NOT NULL)', 'split_pct::numeric(5,2)']), 'M15-I7A:3.0000:true:-,M15-I7B:2.0000:true:-'],
  ['13 grants: authenticated and service_role only; owner postgres, definer, pinned search_path', ADMIN, `
    v := (SELECT concat_ws('|', has_function_privilege('anon', p.oid, 'EXECUTE'), has_function_privilege('authenticated', p.oid, 'EXECUTE'),
            has_function_privilege('service_role', p.oid, 'EXECUTE'), pg_get_userbyid(p.proowner), p.prosecdef, array_to_string(p.proconfig, ';'),
            (SELECT string_agg(DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END, ',') FROM aclexplode(p.proacl) a))
            FROM pg_proc p WHERE p.oid = to_regprocedure('public.get_chemical_sale_history(date,date,uuid,uuid,text,text,text)'));
    v := COALESCE(v, 'missing');`,
    'false|true|true|postgres|true|search_path=public, pg_temp|authenticated,postgres,service_role'],
];

function runCases(stage) {
  const failed = [];
  for (const [label, uid, body, expected] of CASES) {
    const got = attempt(uid, body).replace(/(?<=^|\||,|:)t(?=$|\||,|:)/g, 'true').replace(/(?<=^|\||,|:)f(?=$|\||,|:)/g, 'false');
    const pass = got === `ok|${expected}`;
    // Before the apply, each case must fail for the one expected reason: the report does not exist yet.
    const ok = stage === 'before' ? /^42883\|.*get_chemical_sale_history|^ok\|missing(\|missing)?$/.test(got) : pass;
    if (!ok) failed.push(`${label}\n    expected: ${stage === 'before' ? '42883 report missing' : expected}\n    got:      ${got}`);
  }
  return failed;
}
const oldReportMd5 = () => scalar(`SELECT string_agg(md5(p.oid::regprocedure::text || prosrc || coalesce(array_to_string(proacl, ','), '')
    || prosecdef::text || proisstrict::text || provolatile::text || coalesce(array_to_string(proconfig, ';'), '') || pg_get_userbyid(proowner)
    || pg_get_function_arguments(p.oid) || pg_get_function_result(p.oid)), ',' ORDER BY p.oid::regprocedure::text)
  FROM pg_proc p WHERE p.proname IN ('get_chemical_history', '_get_chemical_history_cost_step2_impl');`);

let exitCode = 0;
try {
  resetAndSeed();
  const before = runCases('before');
  if (before.length) throw new Error(`cases did not fail for want of the report before the apply:\n  ${before.join('\n  ')}`);
  console.log(`BEFORE: all ${CASES.length} cases fail (no report yet)`);
  const md5Before = oldReportMd5();
  assert.equal(md5Before.split(',').length, 2, 'get_chemical_history and its impl must both exist before the apply');
  const apply = applyAsOneMessage(MIGRATION_PATH, { allowFailure: true });
  if (apply.status !== 0) throw new Error(`apply failed:\n${apply.stderr}`);
  assert.equal(oldReportMd5(), md5Before, 'get_chemical_history (Purchases) changed');
  console.log('PASS get_chemical_history and its impl are byte-identical after the apply');
  const sqlIn = (input) => docker(['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-1', '-f', '-'], { input, allowFailure: true });
  const again = sqlIn(readFileSync(MIGRATION_PATH, 'utf8'));
  assert.notEqual(again.status, 0); assert.match(again.stderr, /M15_PREFLIGHT: already applied/);
  console.log('PASS a second apply stops at its preflight');
  const rev = sqlIn(REVERSE);
  if (rev.status !== 0) throw new Error(`reverse failed:\n${rev.stderr}`);
  assert.equal(scalar("SELECT count(*) FROM pg_proc WHERE proname = 'get_chemical_sale_history';"), '0');
  // A column the report reads is missing: preflight refuses (one transaction, so the rename rolls back too).
  const noCol = sqlIn('ALTER TABLE public.invoice_items RENAME COLUMN sort_order TO m15_sort_order;\n' + readFileSync(MIGRATION_PATH, 'utf8'));
  assert.notEqual(noCol.status, 0, 'applied with invoice_items.sort_order missing');
  assert.match(noCol.stderr, /M15_PREFLIGHT: a column the report reads is missing: invoice_items\.sort_order/);
  console.log('PASS preflight refuses when a column the report reads is missing');
  const reapply = sqlIn(readFileSync(MIGRATION_PATH, 'utf8'));
  if (reapply.status !== 0) throw new Error(`re-apply after reverse failed:\n${reapply.stderr}`);
  console.log('PASS the reverse script drops it; the migration applies again after it');
  const after = runCases('after');
  if (after.length) throw new Error(`failing after the apply:\n  ${after.join('\n  ')}`);
  console.log(`AFTER: all ${CASES.length} cases pass`);
  console.log('M15_CHEMICAL_SALE_HISTORY_PROOF_PASS');
} catch (e) {
  console.error(e.message); exitCode = 1;
} finally {
  if (!KEEP) removeContainer();
}
process.exit(exitCode);
