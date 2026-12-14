#!/usr/bin/env node
// Run with Docker: node scripts/smoke/prove-field-app-unit-gaps-real-schema.mjs
// Replays the checked-in schema and migrations in a network-disabled container.
// Each probe calls the public RPC as a signed-in admin and rolls back its invoices and receipts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { asUser, attempt, buildContainer, id, psql, removeContainer, replay, ROOT, scalar, seedUsers, USERS } from './undo-paths/harness.mjs';

const CANDIDATE = '20270419190000_field_app_pricing_unit_gaps.sql';
const YEAR_END = '20270419190100_year_end_usage_per_unit.sql';
const SPLIT_ACRES = '20270419190200_split_acres_add_up.sql';
const RETIRE_PER_ACRE = '20270224110000_retire_per_acre_field_pricing.sql';
const CONVERTER = 'public.field_app_priced_quantity(numeric,text,text,text)';
const PRIVATE_CONVERTER = 'public._field_app_invoice_priced_quantity(numeric,text,text,text)';
const PREVIEW = 'public.preview_field_app_invoice_split(jsonb,jsonb,uuid,uuid,date)';
const WRITER = 'public._save_field_app_invoice_impl_20260714(uuid,jsonb,jsonb,jsonb,uuid,uuid,text)';
const SAVE = 'public.save_field_app_invoice(uuid,jsonb,jsonb,jsonb,uuid,uuid,text)';
const FARM = id('c1');
const GROWER = id('f1');
const BILLED = id('f2');
const SPLIT = id('f3');
const THIRDS = id('f4');
const THIRD_PAYER = id('c3');
const SECOND_PAYER = id('c2');
const products = [
  // 402 cents per gram makes the order of rounding observable by one cent.
  { id: id('d1'), unit: 'g', cost: 123, price: 402, qty: '28.3495', costCents: 3487, saleCents: 11396 },
  { id: id('d2'), unit: 'MG', cost: 2, price: 3, qty: '28349.5247', costCents: 56699, saleCents: 85049 },
  { id: id('d3'), unit: 'Lb', cost: 1200, price: 2600, qty: '0.0625', costCents: 75, saleCents: 163 },
];
let saveProbeNumber = 0;

function seed(field, override = 'NULL') {
  // Store the product's own rate unit so the fixture passes the existing product guard before the fix.
  // The invoice payload below changes the applied rate to oz, as the field-app editor can.
  const rows = products.map((p) => `('${p.id}', 'Proof ${p.unit}', '1933-${p.unit}', 'dry', '${p.unit}', '${p.unit}',
    '${p.unit}', '${p.unit}', ${p.cost}::numeric / 100, ${p.price}::numeric / 100, 0, true)`);
  seedUsers();
  psql(`INSERT INTO public.customers (id, farm_name, assigned_tier, is_active) VALUES ('${FARM}', '[PROVER] #1933', 1, true);
    INSERT INTO public.fields (id, customer_id, field_name, total_acres, is_active)
      VALUES ('${field}', '${FARM}', 'Proof field', 100, true);
    INSERT INTO public.field_billing_defaults (field_id, customer_id, split_pct, is_primary, price_override_cents) VALUES
      ('${field}', '${FARM}', 100, true, ${override});
    ALTER TABLE public.products DISABLE TRIGGER trigger_y_require_governed_product_pricing;
    INSERT INTO public.products (id, product_name, sku, product_form, inventory_unit, unit_size, rate_unit,
      container_unit, current_cost, tier1_price, tier1_margin, is_active) VALUES ${rows.join(',\n')};
    ALTER TABLE public.products ENABLE TRIGGER trigger_y_require_governed_product_pricing;`);
}

function json(value) {
  return `'${JSON.stringify(value).replaceAll("'", "''")}'::jsonb`;
}

function location(field) {
  return { field_id: field, map_number: 1, total_acres: 100, planted_acres: 100, applied_acres: 1, sort_order: 0 };
}

function saveCall(field, chemical) {
  const line = { description: 'Proof chemical', rate_per_acre: 1, sort_order: 0, ...chemical };
  const key = `proof-1933-save-${++saveProbeNumber}`;
  return `public.save_field_app_invoice(NULL,
    jsonb_build_object('invoice_date', (now() AT TIME ZONE 'America/Chicago')::date, 'salesman_id', '${USERS.admin}'),
    ${json([location(field)])}, ${json([line])}, '${USERS.admin}', NULL, '${key}')`;
}

function save(field, chemical) {
  const call = saveCall(field, chemical);
  const observation = chemical.rate_per_acre === 0
    ? `SELECT count(*) INTO v FROM public.invoice_items WHERE invoice_id = (r->'invoice_ids'->>0)::uuid;`
    : `SELECT concat_ws('|', ii.quantity, coalesce(nullif(ii.unit_size, ''), '-'), ii.unit_price_cents, ii.extended_cents,
      ii.cost_cents, ii.total_applied, coalesce(nullif(ii.total_applied_unit, ''), '-'), i.total_cost_cents, i.total_amount_cents)
      INTO STRICT v
      FROM public.invoices i JOIN public.invoice_items ii ON ii.invoice_id = i.id
     WHERE i.id = (r->'invoice_ids'->>0)::uuid
       AND ii.description IN ('Proof chemical', 'Proof chemical — included in grower share');`;
  return attempt(USERS.admin, `
    ${asUser(`r := ${call}; r2 := ${call};`)}
    IF r IS DISTINCT FROM r2 THEN RAISE EXCEPTION 'Save retry did not return the same receipt'; END IF;
    ${observation}`);
}

function productLine(product) {
  return { product_id: product.id, rate_unit: 'oz', unit_size: product.unit, cost_cents: product.cost, manual_override: false };
}

function assertDistinctSaves() {
  const line = productLine(products[0]);
  const first = saveCall(BILLED, line);
  const second = saveCall(BILLED, { ...line, rate_per_acre: 2 });
  // Keep both receipts in one transaction so a shared key would be observable.
  const stored = attempt(USERS.admin, `
    ${asUser(`r := ${first}; r2 := ${second};`)}
    SELECT string_agg(concat_ws('|', quantity, extended_cents), '|' ORDER BY quantity) INTO v
      FROM public.invoice_items
     WHERE invoice_id IN ((r->'invoice_ids'->>0)::uuid, (r2->'invoice_ids'->>0)::uuid)
       AND description = 'Proof chemical';`);
  assert.equal(stored, 'ok|28.3495|11396|56.6990|22793',
    'different rates save their own gram quantities and charges while both receipts exist');
}

function previewChemicalTotals() {
  const lines = products.map((p, index) => ({
    ...productLine(p), description: `Proof ${p.unit}`, rate_per_acre: 1, sort_order: index,
  }));
  return attempt(USERS.admin, `
    ${asUser(`r := public.preview_field_app_invoice_split(${json([location(BILLED)])}, ${json(lines)}, NULL, NULL,
      (now() AT TIME ZONE 'America/Chicago')::date);`)}
    SELECT string_agg(line->>'extended_cents', '|' ORDER BY ordinal) INTO v
    FROM jsonb_array_elements(r->'per_customer'->0->'lines') WITH ORDINALITY AS l(line, ordinal)
    WHERE line->>'kind' = 'chemical';`);
}

function assertPriced(field, product) {
  const { unit, qty, price, saleCents, cost, costCents } = product;
  const expected = field === GROWER
    ? `ok|${qty}|${unit}|0|0|${cost}|1.0000|oz|${costCents}|250000`
    : `ok|${qty}|${unit}|${price}|${saleCents}|${cost}|1.0000|oz|${costCents}|${saleCents}`;
  const line = productLine(product);
  if (field === GROWER) line.cost_cents = 'ignored in favor of catalog cost';
  assert.equal(save(field, line), expected, `${unit} on field ${field}`);
}

function routineShape() {
  return scalar(`SELECT jsonb_agg(CASE WHEN p.oid = '${WRITER}'::regprocedure THEN to_jsonb(p) - 'prosrc' ELSE to_jsonb(p) END
    ORDER BY p.oid) FROM pg_proc p
    WHERE p.oid IN ('${CONVERTER}'::regprocedure, '${PREVIEW}'::regprocedure, '${WRITER}'::regprocedure, '${SAVE}'::regprocedure);`);
}

function compareSaves(field) {
  const shape = routineShape();
  assertPriced(field, products[2]);
  for (const product of products.slice(0, 2)) {
    assert.match(save(field, productLine(product)), /^P0001\|FIELD_APP_UNIT_UNCONVERTIBLE:/, `${product.unit} fails before the migration`);
  }

  const candidate = readFileSync(path.join(ROOT, 'supabase', 'migrations', CANDIDATE), 'utf8').replaceAll('\r\n', '\n');
  psql(`BEGIN;\n${candidate}\nCOMMIT;`);
  assert.equal(routineShape(), shape, 'the wrapper and shared converter are identical, and the writer retains its settings');
  for (const product of products) assertPriced(field, product);
  assert.match(save(field, { ...productLine(products[1]), rate_per_acre: 3527.396 }),
    /^P0001\|FIELD_APP_QUANTITY_TOO_LARGE:/, 'a converted mg quantity that reaches the limit is refused');
}

function yearEndUsage() {
  // Two posted field invoices record the same gram product in grams and in dry ounces.
  return attempt(USERS.admin, `
    ${asUser(`r := ${saveCall(BILLED, { ...productLine(products[0]), rate_unit: 'g', rate_per_acre: 600 })};
      r2 := ${saveCall(BILLED, { ...productLine(products[0]), rate_per_acre: 16 })};`)}
    UPDATE public.invoices SET status = 'posted', posted_at = now()
     WHERE id IN ((r->'invoice_ids'->>0)::uuid, (r2->'invoice_ids'->>0)::uuid);
    SELECT season INTO STRICT n FROM public.invoices WHERE id = (r->'invoice_ids'->>0)::uuid;
    ${asUser(`r3 := public.get_customer_year_end_summary('${FARM}', n::integer);`)}
    SELECT string_agg(concat_ws('|', (pu->>'total_applied')::numeric, pu->>'total_applied_unit',
             (pu->>'total_quantity')::numeric, pu->>'unit_size', pu->>'total_cost_cents'), ';' ORDER BY pu->>'total_applied_unit')
      INTO v FROM jsonb_array_elements(r3->'product_usage') pu WHERE pu->>'product_name' = 'Proof g';`);
}

function assertYearEndPerUnit() {
  const before = yearEndUsage();
  assert.match(before, /^ok\|616\.0000\|[^;]*$/, `before the fix the report adds 600 g and 16 oz into one row: ${before}`);
  const fix = readFileSync(path.join(ROOT, 'supabase', 'migrations', YEAR_END), 'utf8').replaceAll('\r\n', '\n');
  psql(`BEGIN;\n${fix}\nCOMMIT;`);
  assert.equal(yearEndUsage(), 'ok|600.0000|g|600.0000|g|241200;16.0000|oz|453.5924|g|182344',
    'the year-end report lists the grams and the dry ounces on their own rows');
}

function splitShares() {
  // A 100.01-acre field split 50/50 between two payers.
  return attempt(USERS.admin, `
    ${asUser(`r := public.derive_customer_shares_from_fields(ARRAY['${SPLIT}']::uuid[], ${json({ [SPLIT]: 100.01 })});`)}
    SELECT string_agg(sr->>'share_acres', '|' ORDER BY (sr->>'is_primary')::boolean DESC) || '|' ||
           string_agg(sc->>'total_share_acres', '|' ORDER BY (sc->>'is_primary')::boolean DESC)
      INTO v FROM jsonb_array_elements(r->'rows') WITH ORDINALITY AS a(sr, n)
      JOIN jsonb_array_elements(r->'customers') WITH ORDINALITY AS b(sc, m) ON a.n = b.m;`);
}

function splitSaveGrams() {
  // Save a 1 g/acre line on that field; both payers' invoices together bill the grams applied.
  const line = { ...productLine(products[0]), description: 'Proof chemical', rate_unit: 'g', rate_per_acre: 1, sort_order: 0 };
  const where = { field_id: SPLIT, map_number: 1, total_acres: 200, planted_acres: 200, applied_acres: 100.01, sort_order: 0 };
  return attempt(USERS.admin, `
    ${asUser(`r := public.save_field_app_invoice(NULL,
      jsonb_build_object('invoice_date', (now() AT TIME ZONE 'America/Chicago')::date, 'salesman_id', '${USERS.admin}'),
      ${json([where])}, ${json([line])}, '${USERS.admin}', NULL, 'proof-1933-split-${++saveProbeNumber}');`)}
    SELECT concat_ws('|', sum(ii.quantity), sum(ii.extended_cents)) INTO v
      FROM public.invoice_items ii
     WHERE ii.invoice_id IN (SELECT value::uuid FROM jsonb_array_elements_text(r->'invoice_ids'))
       AND ii.description = 'Proof chemical';`);
}

function assertSplitAcresAddUp() {
  psql(`INSERT INTO public.customers (id, farm_name, assigned_tier, is_active) VALUES ('${SECOND_PAYER}', '[PROVER] #1933 payer 2', 1, true);
    INSERT INTO public.fields (id, customer_id, field_name, total_acres, is_active)
      VALUES ('${SPLIT}', '${FARM}', 'Proof split field', 200, true);
    INSERT INTO public.field_billing_defaults (field_id, customer_id, split_pct, is_primary, price_override_cents) VALUES
      ('${SPLIT}', '${FARM}', 50, true, NULL), ('${SPLIT}', '${SECOND_PAYER}', 50, false, NULL);`);
  assert.equal(splitShares(), 'ok|50.01|50.01|50.01|50.01', 'before the fix each payer rounds 50.005 acres up');
  assert.equal(splitSaveGrams(), 'ok|100.0200|40208', 'before the fix the two invoices bill 100.02 g for 100.01 g applied');
  const fix = readFileSync(path.join(ROOT, 'supabase', 'migrations', SPLIT_ACRES), 'utf8').replaceAll('\r\n', '\n');
  psql(`BEGIN;\n${fix}\nCOMMIT;`);
  assert.equal(splitShares(), 'ok|50.01|50.00|50.01|50.00', 'the payer acres add up to the 100.01 acres treated');
  assert.equal(splitSaveGrams(), 'ok|100.0100|40204', 'the two invoices together bill the 100.01 g applied');
  // Sol round 5: a legacy three-way 33.33% split (99.99% in total, inside the allowed tolerance) still bills the whole field.
  psql(`INSERT INTO public.customers (id, farm_name, assigned_tier, is_active) VALUES ('${THIRD_PAYER}', '[PROVER] #1933 payer 3', 1, true);
    INSERT INTO public.fields (id, customer_id, field_name, total_acres, is_active)
      VALUES ('${THIRDS}', '${FARM}', 'Proof thirds field', 2000, true);
    INSERT INTO public.field_billing_defaults (field_id, customer_id, split_pct, is_primary, price_override_cents) VALUES
      ('${THIRDS}', '${FARM}', 33.33, true, NULL), ('${THIRDS}', '${SECOND_PAYER}', 33.33, false, NULL),
      ('${THIRDS}', '${THIRD_PAYER}', 33.33, false, NULL);`);
  assert.equal(thirdsShares(80.01), 'ok|80.01|26.67,26.67,26.67|80.01', 'three 33.33% payers bill the 80.01 acres treated');
  assert.equal(thirdsShares(1000), 'ok|1000.00|333.34,333.33,333.33|1000.00', 'and the 1,000 acres treated');
}

function thirdsShares(acres) {
  return attempt(USERS.admin, `
    ${asUser(`r := public.derive_customer_shares_from_fields(ARRAY['${THIRDS}']::uuid[], ${json({ [THIRDS]: acres })});`)}
    SELECT concat_ws('|', sum((sr->>'share_acres')::numeric),
             string_agg(sr->>'share_acres', ',' ORDER BY (sr->>'share_acres')::numeric DESC),
             (SELECT sum((sc->>'total_share_acres')::numeric) FROM jsonb_array_elements(r->'customers') sc))
      INTO v FROM jsonb_array_elements(r->'rows') sr;`);
}

const manual = { manual_override: true, unit_price_cents: 20, cost_cents: 17 };
const missing = /^P0001\|FIELD_APP_UNIT_UNCONVERTIBLE: Set the unit for "Proof chemical" before saving its cost\./;
const subcent = /^P0001\|FIELD_APP_UNIT_AMOUNT_TOO_SMALL:/;

try {
  buildContainer({ stopBefore: CANDIDATE });
  // Temporarily mark the three candidates as replayed so the rest of the base loads first.
  const candidates = [CANDIDATE, YEAR_END, SPLIT_ACRES].map((file) => file.slice(0, -4));
  psql(`INSERT INTO supabase_migrations.schema_migrations (version, name) VALUES ${candidates.map((name) => `('${name.slice(0, 14)}', '${name}')`).join(', ')};`);
  replay();
  psql(`DELETE FROM supabase_migrations.schema_migrations WHERE name IN (${candidates.map((name) => `'${name}'`).join(', ')});`);
  seed(BILLED);
  assert.equal(previewChemicalTotals(), 'ok|0|0|163', 'Preview omits the g and MG charges before the migration');
  compareSaves(BILLED);
  assertDistinctSaves();
  assert.equal(previewChemicalTotals(), 'ok|0|0|163', 'Preview still omits the g and MG charges once Save bills them');
  assert.equal(save(BILLED, { ...productLine(products[1]), rate_per_acre: 3527.3959 }),
    'ok|99999997.1650|MG|3|299999991|2|3527.3959|oz|199999994|299999991',
    'a converted quantity just below the limit still saves');
  // Mason, 2026-12-06 (Sol round 3): a metric line's rate must fit the four places the line stores, so Save
  // never rounds it, drops it, or changes its charge on a re-save. A longer rate is refused in plain words.
  const precision = /^P0001\|FIELD_APP_RATE_PRECISION: The rate for "Proof chemical" has more than 4 decimal places\./;
  assert.match(save(BILLED, { ...productLine(products[1]), rate_per_acre: 3527.39599999 }), precision,
    'a metric rate just under the limit with extra places is refused, not rounded up');
  assert.match(save(BILLED, { ...productLine(products[1]), rate_per_acre: 0.02525 }), precision,
    'a five-place rate on a product sold in mg is refused');
  assert.match(save(BILLED, { ...productLine(products[2]), rate_unit: 'g', rate_per_acre: 0.02525 }), precision,
    'a five-place gram rate on a product sold in pounds is refused');
  assert.match(save(BILLED, { ...productLine(products[1]), rate_per_acre: 0.0253 }), /^ok\|/,
    'a four-place metric rate still saves');
  assert.equal(save(BILLED, { ...productLine(products[2]), rate_per_acre: 0.02525 }),
    'ok|0.0016|Lb|2600|4|1200|0.0253|oz|2|4',
    'a five-place oz rate on a product sold in pounds is unchanged by the metric rule');
  assert.match(save(BILLED, { ...productLine(products[2]), rate_unit: 'MG', rate_per_acre: 100000000 }),
    /^P0001\|FIELD_APP_QUANTITY_TOO_LARGE: The applied amount for "Proof chemical" is too large to record in MG\./,
    'an applied amount that cannot be stored is refused in plain words, not a numeric overflow');
  // Sol round 2: a positive rate or sold quantity that would round to zero is refused, never dropped or billed at $0.
  assert.match(save(BILLED, { ...productLine(products[1]), rate_per_acre: 0.00004 }), precision,
    'a positive metric rate that would round to zero is refused, not silently dropped');
  assert.match(save(BILLED, { ...productLine(products[2]), rate_unit: 'MG', rate_per_acre: 20 }),
    /^P0001\|FIELD_APP_UNIT_AMOUNT_TOO_SMALL: The quantity for "Proof chemical" is too small to record in /,
    'a positive applied amount that rounds to zero in the sold unit is refused, not billed at $0');
  assert.match(save(BILLED, { ...productLine(products[1]), manual_override: true, unit_price_cents: 0.4 }),
    subcent, 'a positive sub-cent price refuses through the authenticated writer');
  assert.match(save(BILLED, { ...productLine(products[1]), cost_cents: 0.4 }),
    subcent, 'a positive sub-cent cost refuses through the authenticated writer');
  // The real catalog separately enforces whole-cent costs and prices, so the sub-cent
  // writer probes use the admin's exact inputs without altering catalog constraints.
  assert.match(save(BILLED, { ...manual, rate_unit: '\t', unit_size: ' ' }), missing, 'billed cost with blank units');
  assert.equal(save(BILLED, { ...manual, rate_per_acre: 0, cost_cents: 'invalid' }), 'ok|0',
    'a zero-quantity line does not parse cost or persist a line');
  assert.equal(scalar(`SELECT public.field_app_priced_quantity(1, 'oz', 'g', 'dry') IS NULL
    AND public.field_app_priced_quantity(1, 'Dry oz', 'MG', 'dry') IS NULL
    AND public.field_app_priced_quantity(1, 'MG', 'lb', 'dry') IS NULL
    AND public._field_app_invoice_priced_quantity(1000, 'milligrams', 'g', 'dry') = 1
    AND public._field_app_invoice_priced_quantity(1, 'oz', 'MG', 'liquid') IS NULL
    AND public._field_app_invoice_priced_quantity(1, 'fl oz', 'g', 'dry') IS NULL;`), 't',
  'the shared converter still refuses the new conversions, and the private one only converts dry units');
  assert.equal(scalar(`SELECT NOT EXISTS (
    SELECT 1 FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
    WHERE p.oid = '${PRIVATE_CONVERTER}'::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
  ) AND NOT has_function_privilege('anon', '${PRIVATE_CONVERTER}', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', '${PRIVATE_CONVERTER}', 'EXECUTE')
    AND NOT has_function_privilege('service_role', '${PRIVATE_CONVERTER}', 'EXECUTE')`), 't',
  'the converter is private to the writer owner');
  assertYearEndPerUnit();
  assertSplitAcresAddUp();
  console.log('[current schema] Preview omissions, distinct billed saves, sub-cent refusals, quantity limit, manual cost and private converter passed');
} finally {
  removeContainer();
}

try {
  // The current schema rejects per-acre prices in field defaults and invoice shares.
  // Replay to the last schema that allowed them for the retained grower-share branch.
  buildContainer({ stopBefore: RETIRE_PER_ACRE });
  seed(GROWER, '250000');
  compareSaves(GROWER);
  assert.match(save(GROWER, manual), missing, 'grower-share cost with no unit');
  assert.equal(save(GROWER, { ...manual, rate_unit: 'oz' }), 'ok|1.0000|oz|0|0|17|1.0000|oz|17|250000');
  assert.equal(save(GROWER, { ...manual, cost_cents: 0 }), 'ok|1.0000|-|0|0|0|1.0000|-|0|250000');
  assert.match(save(GROWER, { ...manual, rate_unit: 'MG', cost_cents: 0.4 }),
    subcent, 'a positive sub-cent cost refuses on a grower-share manual line');
  console.log('[pre-retirement schema] grower-share controls and refusals passed');
} finally {
  removeContainer();
}

console.log('FIELD_APP_UNIT_GAPS_PROOF_PASS');
