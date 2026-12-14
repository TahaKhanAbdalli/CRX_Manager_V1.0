#!/usr/bin/env node
/**
 * Before/after proof for 20270427160000_field_invoice_money_batch.sql (#2776, #2906, #2907, #3247, #3249, #3252,
 * #3253). Contract: docs/plans/2026-12-13-field-invoice-money-batch-CONTRACT.md.
 *
 * Builds the production-schema replay up to the migration (undo-paths harness, no network), runs every case on the
 * old Save and records the bug, applies the migration as one message, runs every case again with the fixed result,
 * then applies the reverse script and shows the old behavior is back. Every probe signs in, calls Save as the
 * browser role and rolls back.
 *
 * Run: node scripts/smoke/prove-field-invoice-money-batch-real-schema.mjs   (needs Docker)
 * Prints FIELD_INVOICE_MONEY_BATCH_PROOF_PASS; otherwise the first failing case and exits 1.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { ROOT, USERS, applyAsOneMessage, asUser, attempt, buildContainer, id, psql, refuse, removeContainer, seedUsers } from './undo-paths/harness.mjs';

const FILE = '20270427160000_field_invoice_money_batch.sql';
const ADMIN = USERS.admin;
const REP = USERS.rep;
const A = id('fb0a'); const B = id('fb0b');
const FA = id('fb1a'); const FB = id('fb1b'); const FAB = id('fb1c');
const LIQ = id('fb21'); const MG = id('fb22'); const LB = id('fb23');

// Fixture only: catalog rows written directly (the governed catalog paths are not under test here).
const fixture = `
  INSERT INTO public.customers (id, farm_name, assigned_tier, is_active) VALUES
    ('${A}', '[PROVER] Farm A', 1, true), ('${B}', '[PROVER] Farm B', 1, true);
  INSERT INTO public.fields (id, customer_id, field_name, total_acres, is_active) VALUES
    ('${FA}', '${A}', '[PROVER] Field A', 100, true), ('${FB}', '${B}', '[PROVER] Field B', 100, true),
    ('${FAB}', '${A}', '[PROVER] Field AB', 100, true);
  INSERT INTO public.field_billing_defaults (field_id, customer_id, split_pct, is_primary) VALUES
    ('${FA}', '${A}', 100, true), ('${FB}', '${B}', 100, true),
    ('${FAB}', '${A}', 50, true), ('${FAB}', '${B}', 50, false);
  SET session_replication_role = replica;
  INSERT INTO public.products (id, product_name, sku, product_form, inventory_unit, unit_size, rate_unit, container_unit,
    current_cost, tier1_price, tier2_price, tier3_price, is_active) VALUES
    ('${LIQ}', '[PROVER] Liquid', 'FB-LIQ', 'liquid', 'Gal', 'Gal', 'oz', 'Gal', 5, 30, 30, 30, true),
    ('${MG}', '[PROVER] Milligram', 'FB-MG', 'dry', 'mg', 'mg', 'oz', 'mg', 0.01, 0.02, 0.02, 0.02, true),
    ('${LB}', '[PROVER] Pound', 'FB-LB', 'dry', 'Lb', 'Lb', 'g', 'Lb', 4, 20, 20, 20, true);
  SET session_replication_role = origin;
`;

const chem = (product, rate, rateUnit, unit, extra = '') => `jsonb_build_object('product_id', '${product}',
  'description', '[PROVER] chem', 'rate_per_acre', ${rate}, 'rate_unit', '${rateUnit}', 'unit_size', '${unit}',
  'cost_cents', 1, 'unit_price_cents', 0, 'manual_override', false, 'sort_order', 0${extra})`;
const liquid = (rate = 16, extra = '') => chem(LIQ, rate, 'oz', 'Gal', extra);

/** One Save call: fields as [fieldId, appliedAcres] pairs, chemicals as a jsonb array expression. */
function save({ key, invoice = 'NULL', fields = [[FA, 10]], chemicals = `jsonb_build_array(${liquid()})`, version }) {
  const expected = version ? `, 'expected_location_ids', ${version}` : '';
  const locs = fields.map(([f, acres], i) => `jsonb_build_object('field_id', '${f}', 'map_number', ${i + 1},
    'total_acres', 100, 'planted_acres', 100, 'applied_acres', ${acres}, 'sort_order', ${i})`).join(', ');
  return `public.save_field_app_invoice(${invoice},
    jsonb_build_object('invoice_date', (now() AT TIME ZONE 'America/Chicago')::date, 'salesman_id', auth.uid()${expected}),
    jsonb_build_array(${locs}), ${chemicals}, auth.uid(), NULL, '${key}')`;
}
const first = "(r -> 'invoice_ids' ->> 0)::uuid";
const groupOrSelf = "(i.id = u OR i.invoice_group_id = (r ->> 'invoice_group_id')::uuid)";
const locationIds = `(SELECT COALESCE(jsonb_agg(l.id ORDER BY l.id), '[]'::jsonb) FROM public.field_app_locations l
  WHERE l.invoice_id = u OR l.invoice_group_id = (r ->> 'invoice_group_id')::uuid)`;
/** Product lines of the saved invoice (or group) as text: quantity/cost/price/total_applied/gl_lb, by customer. */
const lines = (cols) => `(SELECT string_agg(${cols}, ';' ORDER BY h.customer_id, ii.sort_order, ii.id)
  FROM public.invoice_items ii JOIN public.invoices h ON h.id = ii.invoice_id
  WHERE ii.product_id IS NOT NULL AND (h.id = u OR h.invoice_group_id = (r ->> 'invoice_group_id')::uuid))`;
const code = "split_part(t, ':', 1)";

const run = (uid, body) => attempt(uid, `${fixture} ${body}`);

const cases = {
  // #2776: an admin's request cost is stored as sent; after, the catalog cost per sold unit (500 cents/Gal).
  costFromRequest: () => run(ADMIN, `${asUser(`r := ${save({ key: 'fb-2776-a' })};`)} u := ${first};
    v := ${lines('ii.cost_cents::text')};`),
  // #2776: a rep's draft keeps its first cost after the catalog cost changes (frozen); after, today's catalog cost.
  costAfterCatalogChange: () => run(REP, `${asUser(`r := ${save({ key: 'fb-2776-r1' })};`)} u := ${first};
    SET session_replication_role = replica; UPDATE public.products SET current_cost = 7 WHERE id = '${LIQ}';
    SET session_replication_role = origin;
    ${asUser(`r2 := ${save({ key: 'fb-2776-r2', invoice: 'u' })};`)}
    v := ${lines('ii.cost_cents::text')};`),
  // #2906: tab 1 and tab 2 load; tab 2 saves 32 oz; tab 1 saves its older 16 oz.
  staleTab: (grouped) => {
    const fields = grouped ? [[FA, 10], [FB, 10]] : [[FA, 10]];
    return run(ADMIN, `${asUser(`r := ${save({ key: 'fb-2906-c', fields })};`)} u := ${first}; r3 := ${locationIds};
      ${asUser(`r2 := ${save({ key: 'fb-2906-new', invoice: grouped ? "(r -> 'invoice_ids' ->> 1)::uuid" : 'u', fields, chemicals: `jsonb_build_array(${liquid(32)})`, version: 'r3' })};`)}
      ${refuse(`PERFORM ${save({ key: 'fb-2906-old', invoice: 'u', fields, version: 'r3' })};`)}
      v := ${code} || '|' || ${lines('ii.rate_per_acre::int::text')};`);
  },
  // #2906: receipts carry the version; a retry after a newer Save is marked superseded; a request without a version saves.
  receipts: () => run(ADMIN, `${asUser(`r := ${save({ key: 'fb-2906-r1' })};`)} u := ${first};
    IF (r -> 'saved_location_ids') IS DISTINCT FROM ${locationIds} THEN RAISE EXCEPTION 'create receipt has no version'; END IF;
    ${asUser(`r2 := ${save({ key: 'fb-2906-r2', invoice: 'u', version: "r -> 'saved_location_ids'", chemicals: `jsonb_build_array(${liquid(20)})` })};`)}
    IF (r2 -> 'saved_location_ids') IS DISTINCT FROM ${locationIds} OR (r2 -> 'saved_location_ids') = (r -> 'saved_location_ids') THEN
      RAISE EXCEPTION 'update did not advance the version'; END IF;
    ${asUser(`r3 := ${save({ key: 'fb-2906-r2', invoice: 'u', version: "r -> 'saved_location_ids'", chemicals: `jsonb_build_array(${liquid(20)})` })};`)}
    IF r3 IS DISTINCT FROM r2 THEN RAISE EXCEPTION 'exact retry did not return the receipt'; END IF;
    ${asUser(`r3 := ${save({ key: 'fb-2906-r3', invoice: 'u', chemicals: `jsonb_build_array(${liquid(24)})` })};`)}
    ${asUser(`r3 := ${save({ key: 'fb-2906-r2', invoice: 'u', version: "r -> 'saved_location_ids'", chemicals: `jsonb_build_array(${liquid(20)})` })};`)}
    v := COALESCE((r3 ->> 'draft_superseded'), 'unmarked') || '|' || ${lines('ii.rate_per_acre::int::text')};`),
  // #2907: a second chemical with a blank/zero/negative rate next to a valid one.
  blankRate: (rate) => run(ADMIN, `${refuse(`r := ${save({ key: 'fb-2907', chemicals: `jsonb_build_array(${liquid()}, ${chem(LB, rate, 'g', 'Lb')})` })};`)}
    IF t = 'NOT REFUSED' THEN u := ${first}; v := 'saved|' || ${lines("ii.product_id::text")}; ELSE v := t; END IF;`),
  // #3247: 0.4 ac at 0.0001 oz/ac of a product sold in mg: 0.00004 oz applied, 1.1340 mg billed.
  tinyApplied: (rate) => run(ADMIN, `${refuse(`r := ${save({ key: 'fb-3247', fields: [[FA, 0.4]], chemicals: `jsonb_build_array(${chem(MG, rate, 'oz', 'mg')})` })};`)}
    IF t = 'NOT REFUSED' THEN u := ${first}; v := 'saved|' || ${lines("ii.total_applied::text || '/' || ii.quantity::text")}; ELSE v := ${code}; END IF;`),
  // #3249: 40 g/ac x 10 ac (400 g) and 40000 mg/ac x 10 ac of a product sold in lb.
  glLb: (rate, unit) => run(ADMIN, `${asUser(`r := ${save({ key: 'fb-3249', chemicals: `jsonb_build_array(${chem(LB, rate, unit, 'Lb')})` })};`)} u := ${first};
    v := ${lines("ii.quantity::text || '/' || COALESCE(ii.total_applied_gl_lb::text, 'blank') || ' ' || COALESCE(ii.gl_lb_unit, '')")};`),
  // #3253: 1 oz/ac on a 10 ac field split 50/50: 5/128 gal = 0.0390625 each; field total 0.078125 -> 0.0781.
  splitRounding: () => run(ADMIN, `${asUser(`r := ${save({ key: 'fb-3253', fields: [[FAB, 10]], chemicals: `jsonb_build_array(${liquid(1)})` })};`)} u := ${first};
    v := ${lines('ii.quantity::text')} || '|sum ' || (SELECT SUM(ii.quantity)::text FROM public.invoice_items ii JOIN public.invoices i ON i.id = ii.invoice_id
      WHERE ii.product_id IS NOT NULL AND ${groupOrSelf});`),
  // #3253: the on-page split preview of the same field: each payer's chemical quantity / extended cents.
  previewSplit: () => run(ADMIN, `${asUser(`r := public.preview_field_app_invoice_split(jsonb_build_array(jsonb_build_object('field_id', '${FAB}',
    'map_number', 1, 'total_acres', 100, 'planted_acres', 100, 'applied_acres', 10, 'sort_order', 0)), jsonb_build_array(${liquid(1)}),
    NULL, NULL, (now() AT TIME ZONE 'America/Chicago')::date);`)}
    v := (SELECT string_agg((l ->> 'quantity') || '/' || (l ->> 'extended_cents'), ';' ORDER BY c ->> 'customer_id')
      FROM jsonb_array_elements(r -> 'per_customer') c CROSS JOIN LATERAL jsonb_array_elements(c -> 'lines') l WHERE l ->> 'kind' = 'chemical');`),
  // #3252: the split preview of a manual $6.00 typed per oz on a product now sold per Gal: quantity/price/extended.
  previewManualUnit: () => run(ADMIN, `${asUser(`r := public.preview_field_app_invoice_split(jsonb_build_array(jsonb_build_object('field_id', '${FA}',
    'map_number', 1, 'total_acres', 100, 'planted_acres', 100, 'applied_acres', 10, 'sort_order', 0)),
    jsonb_build_array(${chem(LIQ, 16, 'oz', 'oz', ", 'manual_override', true, 'unit_price_cents', 600")}),
    NULL, NULL, (now() AT TIME ZONE 'America/Chicago')::date);`)}
    v := (SELECT string_agg((l ->> 'quantity') || '/' || (l ->> 'unit_price_cents') || '/' || (l ->> 'extended_cents'), ';')
      FROM jsonb_array_elements(r -> 'per_customer') c CROSS JOIN LATERAL jsonb_array_elements(c -> 'lines') l WHERE l ->> 'kind' = 'chemical');`),
  // #3252: a manual $6.00 typed per oz (the line's old unit) on a product now sold per Gal.
  manualUnit: (sentUnit) => run(ADMIN, `${refuse(`r := ${save({ key: 'fb-3252', chemicals: `jsonb_build_array(${chem(LIQ, 16, 'oz', sentUnit, ", 'manual_override', true, 'unit_price_cents', 600")})` })};`)}
    IF t = 'NOT REFUSED' THEN u := ${first}; v := 'saved|' || ${lines("ii.unit_price_cents::text || '/' || ii.unit_size || ' = ' || ii.extended_cents")}; ELSE v := ${code}; END IF;`),
  // A rate with more than four places is stored rounded but billed unrounded.
  ratePrecision: () => run(ADMIN, `${refuse(`r := ${save({ key: 'fb-prec', chemicals: `jsonb_build_array(${liquid(16.00005)})` })};`)}
    IF t = 'NOT REFUSED' THEN u := ${first}; v := 'saved|' || ${lines("ii.rate_per_acre::text || ' billed ' || ii.quantity::text")}; ELSE v := ${code}; END IF;`),
  // Unchanged: 16 oz/ac x 10 ac = 1.25 Gal at $30.00 = $37.50, cost $5.00/Gal; a no-edit re-save keeps every number.
  ordinary: () => run(ADMIN, `${asUser(`r := ${save({ key: 'fb-ord-1' })};`)} u := ${first};
    f0 := ${lines("ii.quantity || '/' || ii.unit_price_cents || '/' || ii.extended_cents || '/' || ii.total_applied || '/' || ii.total_applied_gl_lb")};
    ${asUser(`r2 := ${save({ key: 'fb-ord-2', invoice: 'u' })};`)}
    v := f0 || '|' || (f0 = ${lines("ii.quantity || '/' || ii.unit_price_cents || '/' || ii.extended_cents || '/' || ii.total_applied || '/' || ii.total_applied_gl_lb")})::text
      || '|' || (SELECT total_amount_cents FROM public.invoices WHERE id = u);`),
  // Unchanged: a driver cannot save.
  driver: () => attempt(USERS.driver, `${refuse(`PERFORM ${save({ key: 'fb-drv' })};`)} v := t;`),
};

function before() {
  assert.equal(cases.costFromRequest(), 'ok|1', 'before: the request cost (1 cent) is stored');
  assert.equal(cases.costAfterCatalogChange(), 'ok|500', 'before: a rep re-save keeps the first cost');
  assert.equal(cases.staleTab(false), 'ok|NOT REFUSED|16', 'before: the older tab puts 16 oz back');
  assert.equal(cases.staleTab(true), 'ok|NOT REFUSED|16;16', 'before: the older tab overwrites the group');
  for (const rate of ['NULL', '0']) assert.equal(cases.blankRate(rate), `ok|saved|${LIQ}`, `before: the ${rate}-rate chemical is dropped`);
  assert.equal(cases.tinyApplied(0.0001), 'ok|saved|0.0000/1.1340', 'before: Total Applied 0 while 1.1340 mg is billed');
  assert.equal(cases.glLb(40, 'g'), 'ok|0.8818/blank', 'before: GL/LB blank for grams');
  assert.equal(cases.splitRounding(), 'ok|0.0391;0.0391|sum 0.0782', 'before: payers bill 0.0782 Gal for a 0.0781 Gal field');
  assert.equal(cases.previewSplit(), 'ok|0.0391/117;0.0391/117', 'before: the preview rounds each payer separately');
  assert.equal(cases.manualUnit('oz'), 'ok|saved|600/Gal = 750', 'before: $6.00 typed per oz is billed as $6.00 per Gal');
  assert.equal(cases.previewManualUnit(), 'ok|1.2500/600/750', 'before: the preview shows $6.00 per Gal');
  assert.equal(cases.ratePrecision(), 'ok|saved|16.0001 billed 1.2500', 'before: the stored rate differs from the billed one');
}

function after() {
  assert.equal(cases.costFromRequest(), 'ok|500');
  assert.equal(cases.costAfterCatalogChange(), 'ok|700');
  assert.equal(cases.staleTab(false), 'ok|FIELD_APP_DRAFT_CHANGED|32');
  assert.equal(cases.staleTab(true), 'ok|FIELD_APP_DRAFT_CHANGED|32;32');
  assert.equal(cases.receipts(), 'ok|true|24');
  for (const rate of ['NULL', '0', '-1', "'NaN'", "'Infinity'", "'abc'", "''"]) {
    assert.equal(cases.blankRate(rate), 'ok|FIELD_APP_CHEMICAL_RATE_REQUIRED: Enter a rate greater than 0 for "[PROVER] chem", or remove it.', `rate ${rate}`);
  }
  assert.equal(cases.tinyApplied(0.0001), 'ok|FIELD_APP_UNIT_AMOUNT_TOO_SMALL');
  assert.equal(cases.tinyApplied(0.001), 'ok|saved|0.0004/11.3398');
  assert.equal(cases.glLb(40, 'g'), 'ok|0.8818/0.8818 LB');
  assert.equal(cases.glLb(40000, 'mg'), 'ok|0.8818/0.8818 LB');
  assert.equal(cases.splitRounding(), 'ok|0.0391;0.0390|sum 0.0781');
  assert.equal(cases.previewSplit(), 'ok|0.0391/117;0.0390/117', 'the preview shows the quantities Save allocates');
  assert.equal(cases.manualUnit('oz'), 'ok|saved|76800/Gal = 96000');
  assert.equal(cases.previewManualUnit(), 'ok|1.2500/76800/96000', 'the preview converts the typed price as Save does');
  assert.equal(cases.manualUnit('Gal'), 'ok|saved|600/Gal = 750');
  assert.equal(cases.manualUnit('Ea'), 'ok|FIELD_APP_PRICE_UNIT_CHANGED');
  assert.equal(cases.ratePrecision(), 'ok|FIELD_APP_RATE_PRECISION');
}

const KEEP = process.env.CRX_FIMB_KEEP === '1';
// CRX_FIMB_REUSE=1 with UNDO_PATHS_CONTAINER: rerun against an already-built (and reversed) container while iterating.
const REUSE = process.env.CRX_FIMB_REUSE === '1';
try {
  if (REUSE) psql(`DELETE FROM supabase_migrations.schema_migrations WHERE version = '${FILE.slice(0, 14)}';`);
  else { buildContainer({ stopBefore: FILE }); seedUsers(); }
  const ordinaryBefore = cases.ordinary();
  assert.equal(ordinaryBefore, 'ok|1.2500/3000/3750/160.0000/1.2500|true|3750');
  assert.match(cases.driver(), /^ok\|Not authorized/);
  before();
  console.log('[proof] before: every bug reproduced on the old Save');
  applyAsOneMessage(path.join(ROOT, 'supabase/migrations', FILE));
  const second = applyAsOneMessage(path.join(ROOT, 'supabase/migrations', FILE), { allowFailure: true });
  assert.match(second.stderr, /FIELD_INVOICE_MONEY_BATCH_PREFLIGHT/, 'a second apply stops at its preflight');
  after();
  assert.equal(cases.ordinary(), ordinaryBefore, 'an ordinary single-payer line bills exactly as before');
  assert.match(cases.driver(), /^ok\|Not authorized/);
  console.log('[proof] after: every case fixed; ordinary billing unchanged');
  psql(`BEGIN;\n${readFileSync(path.join(ROOT, 'scripts/smoke/field-invoice-money-batch-reverse.sql'), 'utf8').replaceAll('\r\n', '\n')}\nCOMMIT;`);
  before();
  console.log('[proof] reverse: old behavior restored');
  console.log('FIELD_INVOICE_MONEY_BATCH_PROOF_PASS');
} finally {
  if (!KEEP) removeContainer();
}
