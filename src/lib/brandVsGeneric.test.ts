import { describe, expect, it } from 'vitest';
import {
  cmpEditors,
  cmpNamedLabel,
  cmpPriceVerdict,
  cmpProductLabel,
  cmpStaleSwapIdentities,
  cmpProfitVerdict,
  formatCmpMoney,
  formatCmpPercent,
  formatCmpQuantity,
  parseCmpRate,
  selectCmpRows,
} from './brandVsGeneric';
import type { CmpComparison, CmpOptions, CmpProgram, CmpRatio, CmpRow } from '../types';

const ratio = (numerator: number | string, denominator: number | string = 1): CmpRatio => ({
  numerator: String(numerator),
  denominator: String(denominator),
});

const program = (fields: Partial<CmpProgram> = {}): CmpProgram => ({
  product: null,
  price_per_acre: null,
  price_per_equivalent_unit: null,
  price_reason: null,
  price_date: null,
  savings: null,
  savings_percent: null,
  ...fields,
});

const row = (id: string, fields: Partial<CmpRow> = {}): CmpRow => ({
  parent_id: 'parent-' + id,
  parent_name: 'Premix ' + id,
  product_id: id,
  product_name: 'Package ' + id,
  category: 'Herbicide',
  chemicals: [{ id: 'invented-acid', name: 'Invented acid' }],
  groups: ['HRAC:15'],
  warnings: [],
  problems: [],
  base_unit: 'gal',
  approved_rate: null,
  rate: null,
  brand: program(),
  build: program(),
  copy: null,
  copy_status: 'none',
  copy_problem: null,
  copy_candidates: [],
  components: [],
  ...fields,
});

describe('Brand vs Generic comparisons', () => {
  it('rounds the final exact quantity or cents once, including a signed half cent', () => {
    expect(formatCmpQuantity(ratio(3344, 100))).toBe('33.44');
    expect(formatCmpQuantity(ratio(3344, 1000))).toBe('3.34');
    expect(formatCmpQuantity(ratio(209, 191))).toBe('1.09');
    expect(formatCmpMoney(ratio(-1, 2))).toBe('-$0.01');
    expect(formatCmpMoney(ratio(1, 2))).toBe('$0.01');
    expect(formatCmpMoney(ratio('9007199254740993'))).toBe('$90,071,992,547,409.93');
    expect(formatCmpMoney(null)).toBe('Unavailable');
    expect(formatCmpPercent(null)).toBe('Unavailable');
    expect(formatCmpPercent(ratio(-125, 10))).toBe('-12.5%');
  });

  it('keeps the price verdict exact at equality, at sub-cent differences and at zero brand price', () => {
    expect(cmpPriceVerdict(program({ savings: ratio(200), savings_percent: ratio(20) }))).toEqual({
      status: 'saving',
      text: 'Build saves $2.00/acre (20% off the brand price)',
    });
    expect(cmpPriceVerdict(program({ savings: ratio(0) }))).toEqual({
      status: 'no-saving',
      text: 'Not a saving to build ($0.00/acre)',
    });
    expect(cmpPriceVerdict(program({ savings: ratio(-200) }), 'copy')).toEqual({
      status: 'no-saving',
      text: 'Generic copy offers no saving ($2.00/acre)',
    });
    expect(cmpPriceVerdict(program({ savings: ratio(1, 3), savings_percent: ratio(1, 30) })).status).toBe('saving');
    expect(cmpPriceVerdict(null).status).toBe('unavailable');
  });

  it('shows every profit tie or missing competitor only when the RPC provided admin fields', () => {
    expect(cmpProfitVerdict(row('a'))).toBeNull();
    expect(cmpProfitVerdict(row('a', { profit_winners: ['brand'], profit_missing: [] })))
      .toBe('Brand earns more per acre');
    expect(cmpProfitVerdict(row('b', { copy: program(), profit_winners: ['brand', 'copy'], profit_missing: [] })))
      .toBe('Product profit tie: Brand, Generic copy');
    expect(cmpProfitVerdict(row('c', { profit_winners: ['build'], profit_missing: ['brand'] })))
      .toBe('Highest available product profit: Build. Missing profit for Brand.');
  });

  it('validates the positive rate schema without converting drafts to floating-point numbers', () => {
    expect(parseCmpRate('  000.000001  ')).toBe('0.000001');
    expect(parseCmpRate('.5')).toBe('0.5');
    expect(parseCmpRate('999999999.999999')).toBe('999999999.999999');
    for (const invalid of ['', '.', '2.', '0', '-1', '1e3', 'Infinity', '1000000000', '0.0000001']) {
      expect(parseCmpRate(invalid)).toBeNull();
    }
  });

  it('filters before sorting and paging with missing values last and stable ties by product ID', () => {
    const rows = [
      row('a', { build: program({ savings: ratio(1, 3), cost_savings: ratio(2) }) }),
      row('b', { build: program({ savings: ratio(2, 6), cost_savings: ratio(3) }) }),
      row('c', { build: program({ savings: ratio(34, 100), cost_savings: ratio(1) }) }),
      row('d', { groups: ['HRAC:3'] }),
      row('e', { profit_winners: [], profit_missing: ['brand', 'build'] }),
      row('f', { chemicals: [{ id: 'other', name: 'Other acid' }] }),
    ];
    const filters = { search: 'invented acid', group: 'HRAC:15', sort: 'price_savings' } as const;
    const first = selectCmpRows(rows, { ...filters, pageSize: 2 });
    expect(first.rows.map(({ product_id }) => product_id)).toEqual(['c', 'a']);
    expect(first.total).toBe(6);
    expect(first.filtered).toBe(4);
    expect(selectCmpRows(rows, { ...filters, pageSize: 2, page: 2 }).rows.map(({ product_id }) => product_id))
      .toEqual(['b', 'e']);
    expect(selectCmpRows(rows, { ...filters, sort: 'cost_savings', pageSize: 1 }).rows[0].product_id).toBe('b');
    expect(selectCmpRows(rows, { ...filters, invalidParentIds: new Set(['parent-c']) }).rows.map(({ product_id }) => product_id))
      .toEqual(['a', 'b', 'c', 'e']);
  });
});

it('keeps nonzero trace quantities visible without changing two-decimal label examples', () => {
  expect(formatCmpQuantity(ratio(1, 1000))).toBe('<0.01');
  expect(formatCmpQuantity(ratio(1, 10000000), 6)).toBe('<0.000001');
  expect(formatCmpQuantity(ratio(0))).toBe('0');
});

it('always shows stable IDs for visually similar valid family, size and chemical names', () => {
  const first = { parent_id: 'family-1', parent_name: 'Field Mix', product_id: 'sku-one', product_name: 'Prime', unit: 'Gal', container_size: 1, container_unit: 'gal' };
  const second = { ...first, product_id: 'sku-two', product_name: 'Prime  X' };
  expect(cmpProductLabel(first)).toContain('Product ID sku-one · Family ID family-1 · 1 gal');
  expect(cmpProductLabel(second)).toContain('Product ID sku-two · Family ID family-1 · 1 gal');
  expect(cmpNamedLabel('Field Max', 'family-a')).toBe('ID family-a · Field Max');
  expect(cmpNamedLabel('Field  Max', 'family-b')).toBe('ID family-b · Field  Max');
  expect(cmpNamedLabel('Chemical X', 'acid-one')).toBe('ID acid-one · Chemical X');
  expect(cmpNamedLabel('Chemical  X', 'acid-two')).toBe('ID acid-two · Chemical  X');
});

it('batches stale swaps once and recognizes when the comparison and picker agree on withdrawal', () => {
  const swaps = Array.from({ length: 10 }, (_, index) => ({
    brand_product_id: `brand-${index}`, acid_ingredient_id: 'acid', product_id: 'withdrawn-generic',
  }));
  const product = { product_id: 'withdrawn-generic', product_name: 'Generic', parent_id: 'family', parent_name: 'Generic family',
    unit: 'Gal', container_size: 1, container_unit: 'gal' };
  const comparison = (problem: string | null) => ({ rows: swaps.map(swap => ({ product_id: swap.brand_product_id,
    components: [{ acid_ingredient_id: 'acid', product, problem }] })) } as unknown as CmpComparison);
  const options = { generics: [] } as unknown as CmpOptions;
  const identity = JSON.stringify(['acid', 'withdrawn-generic']);
  expect(cmpStaleSwapIdentities(swaps, comparison('This generic is withdrawn'), options)).toEqual([]);
  expect(cmpStaleSwapIdentities(swaps, comparison(null), options)).toEqual([identity]);
  expect(cmpStaleSwapIdentities(swaps, comparison('This generic is withdrawn'), { generics: [{ acid_ingredient_id: 'acid', product }] } as unknown as CmpOptions)).toEqual([identity]);
  expect(cmpStaleSwapIdentities(swaps, comparison(null), { generics: [{ acid_ingredient_id: 'acid', product }] } as unknown as CmpOptions)).toEqual([]);
});

it('ranks signed percentage losses accurately and leaves unavailable percentages last', () => {
  const rows = [
    row('large-loss', { build: program({ savings: ratio(-500), savings_percent: ratio(-50) }) }),
    row('small-loss', { build: program({ savings: ratio(-10), savings_percent: ratio(-1) }) }),
    row('break-even', { build: program({ savings: ratio(0), savings_percent: ratio(0) }) }),
    row('unknown', { build: program({ savings: ratio(-5), savings_percent: null }) }),
  ];
  expect(selectCmpRows(rows, { sort: 'price_percent' }).rows.map(r => r.product_id))
    .toEqual(['break-even', 'small-loss', 'large-loss', 'unknown']);
});

it('ranks exact benchmark, completeness, percentages, profit and margin independently for either generic option', () => {
  const complete = program({ price_per_acre: ratio(200), cost_per_acre: ratio(99), savings: ratio(20), savings_percent: ratio(10),
    cost_savings: ratio(5), cost_savings_percent: ratio(5), profit_per_acre: ratio(101), margin: ratio(101, 2) });
  const other = program({ price_per_acre: ratio(100), savings: ratio(-50), savings_percent: ratio(-100) });
  const zero = program({ price_per_acre: ratio(99), savings: ratio(-99), savings_percent: null });
  const rows = [
    row('a', { build: zero }), row('b', { build: other, copy: complete }),
    row('c', { build: complete }), row('d', { build: program({ ...complete, price_per_acre: ratio(6001, 30), cost_per_acre: ratio(80),
      savings: ratio(1), savings_percent: ratio(1001, 100), cost_savings: ratio(1), cost_savings_percent: ratio(3),
      profit_per_acre: ratio(120), margin: ratio(40) }) }),
  ];
  const order = (sort: NonNullable<Parameters<typeof selectCmpRows>[1]>['sort'], option: 'build' | 'copy' = 'build') =>
    selectCmpRows(rows, { sort, option }).rows.map(r => r.product_id).join('');
  expect(order('benchmark_price')).toBe('abcd');
  expect(order('benchmark_cost')).toBe('dcab');
  expect(order('price_percent')).toBe('dcba');
  expect(order('cost_percent')).toBe('cdab');
  expect(order('cost_complete')).toBe('cdab');
  expect(order('price_complete', 'copy')).toBe('bacd');
  expect(order('profit')).toBe('dcab');
  expect(order('margin')).toBe('cdab');
  expect(order('profit', 'copy')).toBe('bacd');
  expect(order('margin', 'copy')).toBe('bacd');
});

it('ranks the same exact winner across a large category at all page sizes', () => {
  const rows = Array.from({ length: 1201 }, (_, i) => row(String(i), {
    build: program({ savings: ratio(i, 10000) }),
  }));
  for (const pageSize of [5, 10, 25, 50]) {
    const result = selectCmpRows(rows, { pageSize, sort: 'price_savings' });
    expect(result.total).toBe(1201);
    expect(result.rows[0].product_id).toBe('1200');
  }
});

it('retains only editor identities and label warnings while waiting for a new price', () => {
  const priced = program({ price_per_acre: ratio(87137), cost_per_acre: ratio(87137), profit_per_acre: ratio(87137) });
  const original = row('pending', { brand: priced, build: priced, copy: priced, warnings: ['Safener differs'], profit_winners: ['brand'] });
  const editors = cmpEditors({ is_admin: true, rows: [original], unknown_category: null, duplicate_parent_ids: [], unknown_parent_ids: [], dropped_rate_parent_ids: [] });
  expect(editors.rows[0]).toMatchObject({ product_id: 'pending', warnings: ['Safener differs'], build: null, copy: null });
  expect(JSON.stringify(editors)).not.toMatch(/87137|profit_winners/);
});
