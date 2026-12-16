import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import type { Product, UnitConversion } from '../types';
import {
  appendQuoteProgramSections, buildQuoteProgramSections, canReplaceQuoteStarter, parseQuoteProgramAcres,
  parseQuotePrograms, previewQuoteProgram, quoteProgramPreviewChanged,
} from './quoteProgramImport';

const liquid: Product = {
  id: 'liquid', product_name: 'Current liquid name', is_active: true,
  sku: null, category: null, use_timings: [], vendor: null, manufacturer: null,
  container_size: null, container_unit: null, container_type: null,
  epa_registration: null, is_rup: false, signal_word: null, rei_hours: null, phi_days: null,
  product_form: 'liquid', inventory_unit: 'Gal', unit_size: '2.5 Gal',
  current_cost: 4, tier1_price: 7.25, tier2_price: null, tier3_price: null, pricing_version: 1,
  tier1_price_per_acre: null, tier2_price_per_acre: null, tier3_price_per_acre: null,
  suggested_rate: '16 fl oz', rate_per_acre: 16, rate_unit: 'fl oz',
  max_label_rate: null, max_label_rate_unit: null,
  notes: 'Legacy note', quoting_notes: 'Product note', internal_notes: 'Never use this',
  created_at: '', updated_at: '',
};
const dry: Product = { ...liquid, id: 'dry', product_form: 'dry', inventory_unit: null, unit_size: 'Lb' };
const seed: Product = {
  ...liquid, id: 'seed', product_form: 'seed', inventory_unit: 'Unit', unit_size: '80k bag', tier1_price: 15,
};
const each: Product = { ...seed, id: 'each', product_form: 'each', inventory_unit: 'Ea' };
const conversions: UnitConversion[] = [
  { id: '1', unit: 'Gal', factor_oz: 128, unit_type: 'liquid', notes: null },
  { id: '2', unit: 'fl oz', factor_oz: 1, unit_type: 'liquid', notes: null },
  { id: '3', unit: 'oz', factor_oz: 1, unit_type: 'liquid', notes: null },
  { id: '4', unit: 'Dry oz', factor_oz: 1, unit_type: 'dry', notes: null },
  { id: '5', unit: 'Lb', factor_oz: 16, unit_type: 'dry', notes: null },
  { id: '6', unit: 'LB', factor_oz: 16, unit_type: 'dry', notes: null },
  { id: '7', unit: 'g', factor_oz: 0.03527396, unit_type: 'dry', notes: null },
  { id: '8', unit: 'MG', factor_oz: 0.00003527396, unit_type: 'dry', notes: null },
  { id: '9', unit: 'Ea', factor_oz: 1, unit_type: 'both', notes: null },
  { id: '10', unit: 'Unit', factor_oz: 1, unit_type: 'both', notes: null },
  { id: '11', unit: 'qt', factor_oz: 32, unit_type: 'liquid', notes: null },
];
const liquidRow = { product_id: liquid.id, product_name: 'Saved liquid name', rate: 32, rate_unit: 'FL OZ' };
const savedProgram = (items: unknown[], extra?: Record<string, unknown>) => ({
  id: 'program', name: 'Corn program', crop_type: 'Corn', season: '2027', is_active: true, items, ...extra,
});
function parseSingle(items: unknown[]) {
  const result = parseQuotePrograms(JSON.stringify([savedProgram(items)]));
  if (result.kind !== 'parsed' || !result.programs[0]) throw new Error('Invalid test program');
  return result.programs[0];
}
type PreviewOptions = Partial<Parameters<typeof previewQuoteProgram>[1]>;
function preview(rows: unknown[], inputs?: PreviewOptions) {
  return previewQuoteProgram(parseSingle(rows), {
    customerId: 'customer', tier: 1, acres: 80, products: [liquid, dry, seed], conversions, ...inputs,
  });
}
const drafts = (result: ReturnType<typeof preview>) => buildQuoteProgramSections(result, [], 'test');

describe('quote crop program amounts', () => {
  it('matches the hand-worked liquid, dry and seed amounts (proof 1)', () => {
    const result = preview([
      { ...liquidRow, notes: 'Staff only' },
      { product_id: dry.id, rate: 4, rate_unit: 'dry oz' },
      { product_id: seed.id, rate: 1, rate_unit: '' },
    ]);
    const [liquidLine, dryLine, seedLine] = drafts(result)[0].items;
    // 32 x 80 / 128 = 20 Gal, 4 x 80 / 16 = 20 Lb. 20 x $7.25 = $145.00.
    expect(liquidLine).toMatchObject({
      acres: 80, acres_source: 'typed', total_units_needed: 20, price_per_unit: 7.25, total_price: 145,
      actual_rate: 32, rate_unit: 'fl oz', unit_size: 'Gal', price_unit: 'Gal', notes: 'Product note',
      current_cost: 4, profit: 65, net_margin: 44.83, calc_mode: 'rate_acres', price_override: null,
    });
    expect(dryLine).toMatchObject({
      total_units_needed: 20, price_per_unit: 7.25, total_price: 145, rate_unit: 'Dry oz', unit_size: 'Lb',
      price_unit: 'Lb',
    });
    // 1 Unit x 80 ac = 80 Unit; at $15/Unit the total is $1,200.
    expect(seedLine).toMatchObject({ total_units_needed: 80, rate_unit: 'Unit', price_per_unit: 15, total_price: 1200 });
    expect(result.passes[0].rows[0]).toMatchObject({ staffNote: 'Staff only', stockUnit: 'Gal' });
    expect(liquidLine).not.toHaveProperty('staffNote');
    expect(liquidLine).not.toHaveProperty('quoted_cost');
    expect(liquidLine).not.toHaveProperty('grower_confirmed_cents');
  });

  it('settles fractional quantity then rounds a half-cent up (proof 1)', () => {
    // 1.451 Lb × 1 acre becomes 1.45 Lb, then × $0.10 = $0.145, rounded to $0.15.
    const result = preview([{ product_id: dry.id, rate: 1.451, rate_unit: 'LB' }], {
      products: [{ ...dry, tier1_price: 0.10 }], acres: 1,
    });
    expect(drafts(result)[0].items[0]).toMatchObject({ total_units_needed: 1.45, total_price: 0.15, rate_unit: 'LB' });
  });

  it('rounds Lb quantity before billing and converts a qt rate into Gal', () => {
    const result = preview([
      { product_id: dry.id, rate: 3.6797, rate_unit: 'LB' },
      { ...liquidRow, rate: 2.5, rate_unit: 'qt' },
    ], { acres: 1, products: [{ ...dry, inventory_unit: 'Lb', tier1_price: 139.5 }, liquid] });
    // 3.68 Lb × $139.50 = $513.36. 2.5 qt / 4 rounds to 0.63 Gal × $7.25 = $4.57.
    expect(drafts(result)[0].items).toMatchObject([
      { total_units_needed: 3.68, total_price: 513.36 },
      { total_units_needed: 0.63, total_price: 4.57 },
    ]);
  });

  it('uses tier 1 only for a missing tier price and preserves a stated zero (proof 2)', () => {
    const tier2 = (t1: number | null, t2: number | null) => preview([liquidRow], {
      tier: 2, products: [{ ...liquid, tier1_price: t1, tier2_price: t2 }],
    });
    expect(drafts(tier2(10, null))[0].items[0]).toMatchObject({ price_per_unit: 10, total_price: 200 });
    expect(drafts(tier2(10, 0))[0].items[0]).toMatchObject({ price_per_unit: 0, total_price: 0 });
    expect(tier2(null, null).passes[0].rows).toEqual([
      { number: 1, productId: liquid.id, productName: liquidRow.product_name, reason: "No price for this customer's tier" },
    ]);
  });

  it.each([[2, 9, 180], [3, 11, 220]])('prices 20 Gal at stated tier %i when tier 1 is null', (tier, price, total) => {
    const result = preview([liquidRow], {
      tier, products: [{ ...liquid, tier1_price: null, tier2_price: 9, tier3_price: 11 }],
    });
    expect(drafts(result)[0].items[0]).toMatchObject({ total_units_needed: 20, price_per_unit: price, total_price: total });
  });
});

describe('strict programs and ordered row checks (proof 3)', () => {
  it.each(['{', '', '{}', 'true', 'null'])('rejects unreadable setting %j', (raw) => {
    expect(parseQuotePrograms(raw)).toEqual({ kind: 'unreadable' });
  });

  it('skips invalid entries and keeps duplicate or missing IDs selectable by position', () => {
    const raw = JSON.stringify([
      savedProgram([liquidRow]),
      4,
      savedProgram([{ ...liquidRow, rate: 64 }], { name: 'Second duplicate' }),
      savedProgram([], { id: undefined, name: 'Missing ID' }),
      savedProgram([], { is_active: false }),
      savedProgram([], { is_active: 'true' }),
    ]);
    const result = parseQuotePrograms(raw);
    expect(result).toMatchObject({
      kind: 'parsed', skippedProgramRows: [2, 6],
      programs: [
        { position: 0, name: 'Corn program', rows: [{ rate: 32 }] },
        { position: 2, name: 'Second duplicate', rows: [{ rate: 64 }] },
        { position: 3, name: 'Missing ID', rows: [] },
      ],
    });
    expect(parseQuotePrograms(null)).toEqual({ kind: 'parsed', skippedProgramRows: [], programs: [] });
  });

  it.each<{ label: string; row: unknown; inputs?: PreviewOptions; reason: string }>([
    { label: 'non-object row', row: null, reason: 'Could not be read' },
    { label: 'null unit is a malformed row even with a missing product', row: { product_id: 'missing', rate_unit: null }, reason: 'Could not be read' },
    { label: 'inactive even when its form and rate are invalid', row: { ...liquidRow, rate: null },
      inputs: { products: [{ ...liquid, is_active: false, product_form: null }] },
      reason: 'Product no longer active or not found' },
    { label: 'unlinked ID never falls back to name', row: { ...liquidRow, product_id: 'gone', product_name: liquid.product_name },
      reason: 'Product no longer active or not found' },
    { label: 'missing name', row: { ...liquidRow, product_id: 'gone', product_name: ' ' },
      reason: 'Product no longer active or not found' },
    { label: 'no form before unknown stock', row: liquidRow, inputs: { products: [{ ...liquid, product_form: null, inventory_unit: '?' }] },
      reason: "Product's form is not set or not supported; fix it on the product page" },
    { label: 'capitalized form', row: liquidRow, inputs: { products: [{ ...liquid, product_form: 'Liquid' as Product['product_form'] }] },
      reason: "Product's form is not set or not supported; fix it on the product page" },
    { label: 'stock lookup is untrimmed and precedes rate presence', row: { ...liquidRow, rate: null },
      inputs: { products: [{ ...liquid, inventory_unit: ' Gal' }] },
      reason: "Product's stock unit can't be used for rates; fix it on the product page" },
    { label: 'stock does not get the calculator default factor', row: liquidRow, inputs: { products: [{ ...liquid, inventory_unit: 'Unknown' }] },
      reason: "Product's stock unit can't be used for rates; fix it on the product page" },
    { label: 'stock factor must be finite and positive', row: liquidRow,
      inputs: { conversions: [{ ...conversions[0], factor_oz: Infinity }, ...conversions.slice(1)] },
      reason: "Product's stock unit can't be used for rates; fix it on the product page" },
    { label: 'no count stock for liquid', row: liquidRow, inputs: { products: [{ ...liquid, inventory_unit: 'Ea' }] },
      reason: "Product's stock unit can't be used for rates; fix it on the product page" },
    { label: 'liquid stocked in Lb', row: liquidRow, inputs: { products: [{ ...liquid, inventory_unit: 'Lb' }] },
      reason: "Product's stock unit can't be used for rates; fix it on the product page" },
    { label: 'dry fallback stock in Gal', row: { ...liquidRow, product_id: dry.id },
      inputs: { products: [{ ...dry, unit_size: 'Gal' }] }, reason: "Product's stock unit can't be used for rates; fix it on the product page" },
    { label: 'seed stocked in an unlisted unit', row: { ...liquidRow, product_id: seed.id },
      inputs: { products: [{ ...seed, inventory_unit: 'Gal' }] },
      reason: "Product's stock unit can't be used for rates; fix it on the product page" },
    { label: 'absent rate before bad unit', row: { ...liquidRow, rate: undefined, rate_unit: '?' }, reason: 'No rate in the program' },
    { label: 'string rate before bad unit', row: { ...liquidRow, rate: '32', rate_unit: '?' }, reason: 'Program rate is not a positive number' },
    { label: 'zero rate', row: { ...liquidRow, rate: 0 }, reason: 'Program rate is not a positive number' },
    { label: 'count application unit on liquid', row: { ...liquidRow, rate_unit: 'Ea' }, reason: 'Count units must be entered by hand' },
    { label: 'seed in Lb on Unit stock', row: { product_id: seed.id, rate: 2, rate_unit: 'Lb' },
      reason: "Program unit 'Lb' doesn't fit this product" },
    { label: 'different class of ounce before missing price', row: { ...liquidRow, rate_unit: 'Dry oz' },
      inputs: { products: [{ ...liquid, tier1_price: null }] }, reason: "Program unit 'Dry oz' doesn't fit this product" },
    { label: 'rate lookup is untrimmed', row: { ...liquidRow, rate_unit: 'fl oz ' }, reason: "Program unit 'fl oz ' doesn't fit this product" },
    { label: 'liquid rate unit is required', row: { ...liquidRow, rate_unit: undefined }, reason: 'No rate unit in the program' },
    { label: 'empty liquid rate unit', row: { ...liquidRow, rate_unit: '' }, reason: 'No rate unit in the program' },
    { label: 'blank dry rate unit', row: { ...liquidRow, product_id: dry.id, rate_unit: '  ' }, reason: 'No rate unit in the program' },
    { label: 'no MG for gram fallback stock', row: { ...liquidRow, product_id: dry.id, rate_unit: 'MG' },
      inputs: { products: [{ ...dry, unit_size: 'g' }] }, reason: "Program unit 'MG' doesn't fit this product" },
    { label: 'rate conversion factor must be positive', row: liquidRow,
      inputs: { conversions: conversions.map((row) => row.unit === 'fl oz' ? { ...row, factor_oz: 0 } : row) },
      reason: "Program unit 'FL OZ' doesn't fit this product" },
    { label: 'missing price precedes an oversized amount', row: { ...liquidRow, rate: 1e300 },
      inputs: { acres: 1e100, products: [{ ...liquid, tier1_price: null }] }, reason: "No price for this customer's tier" },
    { label: 'sized beyond finite output', row: { ...liquidRow, rate: 1e300 }, inputs: { acres: 1e100 },
      reason: 'Amount too large; check the rate and acres' },
  ])('returns the first reason for $label', ({ row, inputs, reason }) => {
    expect(preview([row], inputs).passes[0].rows[0]).toMatchObject({ reason });
  });

  it.each([
    [seed, 'unit', 'Unit'], [{ ...seed, inventory_unit: 'lb' }, '', 'lb'],
    [{ ...seed, inventory_unit: 'lb' }, 'LB', 'lb'], [{ ...seed, inventory_unit: 'Lb' }, 'lb', 'Lb'],
    [each, '', 'Ea'], [each, 'Ea', 'Ea'],
  ] satisfies [Product, string, string][])('keeps the stock spelling for $product_form (%j, %j)', (product, savedUnit, stockUnit) => {
    const result = preview([{ product_id: product.id, rate: 1.5, rate_unit: savedUnit }], { acres: 8, products: [product] });
    // 1.5 stock units/acre × 8 acres = 12 units at $15.
    expect(drafts(result)[0].items[0]).toMatchObject({ rate_unit: stockUnit, unit_size: stockUnit, total_units_needed: 12, total_price: 180 });
  });

  it('accepts lower-case liquid stock and calculates in its original spelling', () => {
    const result = preview([liquidRow], { products: [{ ...liquid, inventory_unit: 'gal' }] });
    expect(drafts(result)[0].items[0]).toMatchObject({ unit_size: 'gal', total_units_needed: 20 });
  });

  it.each([
    { name: 'quantity', rate: 1, acres: 1e14, price: 0 },
    { name: 'unit price', rate: 1, acres: 1, price: 1e14 },
    { name: 'total', rate: 1e8, acres: 100, price: 1e5 },
    { name: 'acres', rate: 1e-9, acres: Number.MAX_SAFE_INTEGER + 1, price: 0 },
    { name: 'ounces per acre with blank acres', rate: 1e12, acres: null, price: 0 },
    { name: 'price per acre with blank acres', rate: 100, acres: null, price: 1e12 },
  ])('skips finite $name outside the browser safe range', ({ rate, acres, price }) => {
    const result = preview([{ ...liquidRow, rate, rate_unit: 'Gal' }], {
      acres, products: [{ ...liquid, tier1_price: price }],
    });
    expect(result.passes[0].rows[0]).toMatchObject({ reason: 'Amount too large; check the rate and acres' });
  });

  it('accepts an in-range quantity, price, total and acres near their limits', () => {
    const cases = [
      { rate: 9e10, acres: 1000, price: 1, quantity: 9e13, total: 9e13 },
      { rate: 1, acres: 1, price: 9e13, quantity: 1, total: 9e13 },
      { rate: 1e-12, acres: Number.MAX_SAFE_INTEGER, price: 0, quantity: 9007.2, total: 0 },
    ];
    for (const { rate, acres, price, quantity, total } of cases) {
      const result = preview([{ ...liquidRow, rate, rate_unit: 'Gal' }], {
        acres, products: [{ ...liquid, tier1_price: price }],
      });
      expect(drafts(result)[0].items[0]).toMatchObject({ acres, price_per_unit: price, total_units_needed: quantity, total_price: total });
    }
  });

  it('rejects a parsed nonfinite number instead of treating it as absent', () => {
    const raw = JSON.stringify([savedProgram([liquidRow])]).replace('"rate":32', '"rate":1e400');
    const parsed = parseQuotePrograms(raw);
    if (parsed.kind !== 'parsed') throw new Error('Expected valid JSON');
    const result = previewQuoteProgram(parsed.programs[0], { customerId: 'customer', tier: 1, acres: 1, conversions, products: [liquid] });
    expect(result.passes[0].rows[0]).toMatchObject({ reason: 'Program rate is not a positive number' });
  });
});

describe('quote crop program drafts', () => {
  it('groups in first-appearance order, preserves rows and omits all-skipped passes on append', () => {
    const result = preview([
      { ...liquidRow, product_id: 'missing', section_name: 'Skip' },
      { ...liquidRow, section_name: '  First Pass ' },
      { ...liquidRow, section_name: ' ' },
      { ...liquidRow, section_name: 'first pass' },
    ], { acres: null });
    expect(result.passes.map((pass) => [pass.name, pass.rows.map((row) => row.number)])).toEqual([
      ['Skip', [1]], ['First Pass', [2, 4]], ['Program pass', [3]],
    ]);
    const draftSections = drafts(result);
    expect(draftSections.map((section) => section.section_name)).toEqual(['First Pass', 'Program pass']);
    expect(draftSections[0]).toMatchObject({
      confidence: null, section_notes: null, section_header_notes: null, field_id: null, needed_by_date: null,
    });
    expect(draftSections[0]).not.toHaveProperty('id');
    expect(draftSections[0]).not.toHaveProperty('timing');
    expect(draftSections[0]).not.toHaveProperty('confidence_set_at_switch_on');
    expect(draftSections[0]).not.toHaveProperty('confidence_reviewed');
    expect(draftSections[0].items.map((line) => line.sort_order)).toEqual([1, 2]);
    const line = draftSections[0].items[0];
    expect(line).toMatchObject({ acres: null, total_units_needed: 0, total_price: 0 });
    expect(line).not.toHaveProperty('id');
    expect(line).not.toHaveProperty('acres_source');
    expect(line).not.toHaveProperty('acres_prefill');
    const keys = draftSections.flatMap((section) => [section._key, ...section.items.map((item) => item._key)]);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('parses blank acres, zero and number-input values and refuses invalid acres', () => {
    expect(parseQuoteProgramAcres('')).toEqual({ acres: null });
    expect(parseQuoteProgramAcres('.')).toEqual({ acres: null, incomplete: true });
    expect(parseQuoteProgramAcres('0')).toEqual({ acres: 0 });
    expect(parseQuoteProgramAcres('0.')).toEqual({ acres: 0 });
    expect(parseQuoteProgramAcres('8.')).toEqual({ acres: 8 });
    expect(parseQuoteProgramAcres('.25')).toEqual({ acres: 0.25 });
    expect(parseQuoteProgramAcres('8e1')).toEqual({ acres: 80 });
    for (const invalid of ['-', 'e', '5e', '-1', '1.2.3', '1e400', '  ', '6ac']) {
      expect(parseQuoteProgramAcres(invalid)).toHaveProperty('error');
    }
  });

  it.each(['0.0199999999999999999', '80.000000000000001', '1e-9999', '9007199254740990.5'])(
    'refuses acres that change before calculation: %s', (text) => {
      expect(parseQuoteProgramAcres(text)).toEqual({ acres: null, error: 'Enter acres with fewer significant digits.' });
    },
  );

  it('allows equivalent decimal spellings without discarding significant digits', () => {
    for (const text of ['-0', '-0.0', '080', '80.50', '.5', '5.', '1E2', '1e+2', '5e-324']) {
      expect(parseQuoteProgramAcres(text)).toEqual({ acres: Number(text) });
    }
    expect(parseQuoteProgramAcres('000080.0100000000000000000')).toEqual({ acres: 80.01 });
    expect(parseQuoteProgramAcres('0.00000010')).toEqual({ acres: 1e-7 });
    expect(parseQuoteProgramAcres('8.001e+1')).toEqual({ acres: 80.01 });
  });

  it('skips every preview row with an acres error when acres are negative', () => {
    const programRows = [
      liquidRow,
      { ...liquidRow, product_id: dry.id, rate_unit: 'Dry oz' },
      { ...liquidRow, product_id: seed.id, rate_unit: 'Unit' },
    ];
    const result = preview(programRows, { acres: -1 });
    const rows = result.passes.flatMap((pass) => pass.rows);
    expect(result.acceptedCount).toBe(0);
    expect(rows).toEqual(programRows.map((row, index) => ({
      number: index + 1,
      productId: row.product_id,
      productName: row.product_name,
      reason: 'Enter acres as a number of 0 or more.',
    })));
  });

  it('only replaces the recorded empty default starter inside a nonempty append', () => {
    const starter = { _key: '_k1', section_name: 'Section 1', items: [], sort_order: 1 };
    expect(canReplaceQuoteStarter([starter], '_k1')).toBe(true);
    expect(canReplaceQuoteStarter([starter], null)).toBe(false);
    expect(canReplaceQuoteStarter([{ ...starter, confidence: null }], '_k1')).toBe(true);
    for (const edited of [
      { id: 'saved' }, { _key: '_k2' }, { section_name: 'Another' }, { items: [{ _key: 'line' }] },
      { confidence: 'maybe' }, { section_notes: 'note' }, { section_header_notes: 'note' },
      { timing: 'pre_plant' }, { field_id: 'field' }, { needed_by_date: '2027-01-01' },
      { confidence_set_at_switch_on: true }, { confidence_reviewed: true },
    ]) {
      expect(canReplaceQuoteStarter([{ ...starter, ...edited }], '_k1')).toBe(false);
    }
    const untouched = [starter];
    expect(appendQuoteProgramSections(untouched, [], '_k1')).toBe(untouched);
    const add = drafts(preview([
      { ...liquidRow, product_id: 'missing', section_name: 'Skipped first' },
      { ...liquidRow, section_name: 'First accepted' },
      { ...liquidRow, section_name: 'Second accepted' },
    ]));
    expect(appendQuoteProgramSections(untouched, add, '_k1')).toMatchObject([
      { section_name: 'First accepted', sort_order: 1 }, { section_name: 'Second accepted', sort_order: 2 },
    ]);
    const other = { ...starter, _key: '_k2', sort_order: 8, section_name: 'First accepted', section_notes: 'Unrelated edit' };
    const appended = appendQuoteProgramSections([other, starter], add, '_k1');
    expect(appended[0]).toBe(other);
    expect(appended[1]).toBe(starter);
    expect(appended[2]).toMatchObject({ section_name: 'First accepted', sort_order: 9 });
    expect(appended[3]).toMatchObject({ section_name: 'Second accepted', sort_order: 10 });
  });

  it('avoids key collisions with existing section and line keys', () => {
    const [section] = buildQuoteProgramSections(preview([liquidRow]), [
      { _key: 'test-1', sort_order: 1, items: [{ _key: 'test-3' }] },
    ], 'test');
    expect(section._key).toBe('test-2');
    expect(section.items[0]._key).toBe('test-4');
  });

  it('compares reviewed customer, IDs, pricing, package, units and skip results by value', () => {
    const before = preview([liquidRow]);
    expect(quoteProgramPreviewChanged(before, preview([liquidRow], { products: [{ ...liquid, current_cost: 9 }] }))).toBe(false);
    for (const changed of [
      preview([liquidRow], { customerId: 'other' }),
      preview([liquidRow], { acres: 81 }),
      preview([liquidRow], { products: [{ ...liquid, tier1_price: 7.26 }] }),
      preview([liquidRow], { products: [{ ...liquid, product_name: 'Renamed' }] }),
      preview([liquidRow], { products: [{ ...liquid, packaging_variant: 'Different package' }] }),
      preview([liquidRow], { products: [{ ...liquid, inventory_unit: 'fl oz' }] }),
      preview([liquidRow], { products: [{ ...liquid, inventory_unit: 'gal' }] }),
      preview([liquidRow], { products: [] }),
      preview([{ ...liquidRow, product_id: 'other' }], { products: [{ ...liquid, id: 'other' }] }),
    ]) {
      expect(quoteProgramPreviewChanged(before, changed)).toBe(true);
    }
  });

  it('checks conversions even when the price and quantity are zero', () => {
    const options = { acres: null, products: [{ ...liquid, tier1_price: 0 }] };
    const before = preview([liquidRow], options);
    const changed = conversions.map((unit) => unit.unit === 'Gal' ? { ...unit, factor_oz: 64 } : unit);
    expect(quoteProgramPreviewChanged(before, preview([liquidRow], { ...options, conversions: changed }))).toBe(true);
  });

  it('requires review for a per-acre price change alone', () => {
    const before = preview([liquidRow], { acres: null });
    const after = structuredClone(before);
    const row = after.passes[0].rows[0];
    if (!('line' in row)) throw new Error('Expected accepted line');
    row.line.price_per_acre = 3.63;
    expect(quoteProgramPreviewChanged(before, after)).toBe(true);
  });

  it('requires review for a price unit change alone with blank acres', () => {
    const before = preview([liquidRow], { acres: null });
    const after = structuredClone(before);
    const row = after.passes[0].rows[0];
    if (!('line' in row)) throw new Error('Expected accepted line');
    row.line.price_unit = 'fl oz';
    expect(quoteProgramPreviewChanged(before, after)).toBe(true);
  });

  it('compares raw sub-cent prices, exponent totals and quantities at zero price', () => {
    const withPrice = (price: number) => preview([liquidRow], { products: [{ ...liquid, tier1_price: price }] });
    const free = withPrice(0);
    expect(quoteProgramPreviewChanged(withPrice(1e-7), free)).toBe(true);

    // Isolate the comparator from check 10, which refuses totals this large.
    const withAmounts = (total: number, quantity: number) => {
      const result = structuredClone(free);
      const row = result.passes[0].rows[0];
      if (!('line' in row)) throw new Error('Expected accepted line');
      result.passes[0].rows[0] = { ...row, line: { ...row.line, total_price: total, total_units_needed: quantity } };
      return result;
    };
    expect(quoteProgramPreviewChanged(withAmounts(1e21, 20), withAmounts(5e21, 20))).toBe(true);
    expect(quoteProgramPreviewChanged(free, withAmounts(0, 21))).toBe(true);
  });
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(file);
    return /\.[cm]?[jt]sx?$/.test(entry.name) ? [file] : [];
  });
}

const srcRoot = path.resolve('src');
const sourceIndex = new Set(sourceFiles(srcRoot));
const forbidden = /^(?:cropProgramHelpers|chemCalculator|recipeHelpers)\.[cm]?[jt]sx?$/;
const localImports = new Map<string, string[]>();

function resolveSource(file: string, specifier: string): string | undefined {
  const base = specifier.startsWith('.') ? path.resolve(path.dirname(file), specifier)
    : specifier.startsWith('@/') ? path.join(srcRoot, specifier.slice(2)) : null;
  if (!base || !base.startsWith(`${srcRoot}${path.sep}`)) return;
  const extensions = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'];
  return [base, ...extensions.map((ext) => base + ext), ...extensions.map((ext) => path.join(base, `index${ext}`))]
    .find((candidate) => sourceIndex.has(candidate));
}

function importsFrom(file: string): string[] {
  const cached = localImports.get(file);
  if (cached) return cached;
  const { importedFiles } = ts.preProcessFile(readFileSync(file, 'utf8'), true, true);
  const imports = importedFiles.flatMap(({ fileName }) => {
    const imported = resolveSource(file, fileName);
    return imported ? [imported] : [];
  });
  localImports.set(file, imports);
  return imports;
}

function jobsImportPaths(file: string, stopAt?: string): string[][] {
  const visited = new Set<string>();
  const paths: string[][] = [];
  function visit(current: string, parents: string[]) {
    if (current === stopAt || visited.has(current)) return;
    visited.add(current);
    const chain = [...parents, path.relative(srcRoot, current).split(path.sep).join('/')];
    if (forbidden.test(path.basename(current))) paths.push(chain);
    for (const imported of importsFrom(current)) visit(imported, chain);
  }
  visit(file, []);
  return paths;
}

it('walks every quote import and confines Jobs paths to the existing cross-screen test routes (proof 5)', () => {
  const files = [...sourceIndex].filter((file) => /quote/i.test(path.basename(file)) || /[\\/]components[\\/]quotes[\\/]/.test(file));
  expect(files).toContain(path.join(srcRoot, 'pages', 'QuoteBuilder.tsx'));
  const pagePermissions = path.join(srcRoot, 'lib', 'pagePermissions.ts');
  // Remove the permitted test route from the search so even an alternate chain around it fails.
  expect(files.sort().flatMap((file) => {
    const isTest = /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path.basename(file));
    return jobsImportPaths(file, isTest ? pagePermissions : undefined);
  })).toEqual([]);
}, 15_000);

it('finds a banned helper from JobDetail as a positive control (proof 5)', () => {
  const chains = jobsImportPaths(path.join(srcRoot, 'pages', 'JobDetail.tsx'));
  expect(chains.length).toBeGreaterThan(0);
});
