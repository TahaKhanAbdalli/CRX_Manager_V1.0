import { describe, expect, it } from 'vitest';
import { parseSalesReportWithTotal } from './salesReportWithTotal';

const group = (over: Record<string, unknown> = {}) => ({
  group_key: 'Roundup', group_id: 'p1', total_quantity: 2.5, total_revenue: 20.01,
  total_cost: null, total_profit: null, margin_pct: null, order_count: 1, line_count: 1, ...over,
});

describe('parseSalesReportWithTotal', () => {
  it('keeps the distinct total, not the sum of the groups', () => {
    const r = parseSalesReportWithTotal({ order_total: 1, groups: [group(), group({ group_key: 'Atrazine', group_id: 'p2' })] }, 'product');
    expect(r?.order_total).toBe(1);
    expect(r?.groups).toHaveLength(2);
  });

  it('accepts an empty report and admin cost values', () => {
    expect(parseSalesReportWithTotal({ order_total: 0, groups: [] }, 'product')).toEqual({ order_total: 0, groups: [] });
    expect(parseSalesReportWithTotal({ order_total: 1, groups: [group({ total_cost: 12, total_profit: 8.01, margin_pct: 40 })] }, 'product')).not.toBeNull();
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['no total', { groups: [] }],
    ['a text total', { order_total: '1', groups: [] }],
    ['a negative total', { order_total: -1, groups: [] }],
    ['a fractional total', { order_total: 1.5, groups: [group()] }],
    ['no groups', { order_total: 0 }],
    ['a total with no groups', { order_total: 7, groups: [] }],
    ['a total above the summed groups', { order_total: 3, groups: [group(), group({ group_id: 'p2' })] }],
    ['a total below the biggest group', { order_total: 1, groups: [group({ order_count: 2, line_count: 2 })] }],
    ['a group with no revenue', { order_total: 1, groups: [group({ total_revenue: undefined })] }],
    ['a group with text revenue', { order_total: 1, groups: [group({ total_revenue: '20' })] }],
    ['a group with a zero count', { order_total: 0, groups: [group({ order_count: 0 })] }],
    ['a group with no key', { order_total: 1, groups: [group({ group_key: null })] }],
    ['a group with no cost field', { order_total: 1, groups: [{ ...group(), total_cost: undefined }] }],
    ['a group with more orders than lines', { order_total: 2, groups: [group({ order_count: 2, line_count: 1 })] }],
    ['the same group twice', { order_total: 1, groups: [group(), group()] }],
    ['a group with fractional cents', { order_total: 1, groups: [group({ total_revenue: 20.015 })] }],
    ['cost and margin without profit', { order_total: 1, groups: [group({ total_cost: 12, margin_pct: 40 })] }],
    ['groups mixing admin cost fields and none', { order_total: 1, groups: [group(), group({ group_id: 'p2', total_cost: 12, total_profit: 8.01, margin_pct: 40 })] }],
    ['cost with fractional cents', { order_total: 1, groups: [group({ total_cost: 12.001, total_profit: 8.01, margin_pct: 40 })] }],
    // #3517: profit must be revenue minus cost to the cent.
    ['profit that is not revenue minus cost', { order_total: 1, groups: [group({ total_cost: 12, total_profit: 8, margin_pct: 40 })] }],
    // #3517: a stray fraction of a cent on a very large amount.
    ['a large amount with a stray fraction of a cent', { order_total: 1, groups: [group({ total_revenue: 1000000000.000001 })] }],
    ['an amount too large to hold exact cents', { order_total: 1, groups: [group({ total_revenue: 2 ** 60 })] }],
    // #3517: product rows always carry the product's id.
    ['a product group with no id', { order_total: 1, groups: [group({ group_id: null })] }],
  ])('refuses %s', (_label, reply) => {
    expect(parseSalesReportWithTotal(reply, 'product')).toBeNull();
  });

  it('allows a product total below the summed groups but not a month or rep total', () => {
    const reply = (a: [string, string | null], b: [string, string | null]) => ({ order_total: 1, groups: [
      group({ group_key: a[0], group_id: a[1] }), group({ group_key: b[0], group_id: b[1] })] });
    expect(parseSalesReportWithTotal(reply(['Roundup', 'p1'], ['Atrazine', 'p2']), 'product')).not.toBeNull();
    expect(parseSalesReportWithTotal(reply(['Big Farm', 'c1'], ['Small Farm', 'c2']), 'customer')).not.toBeNull();
    expect(parseSalesReportWithTotal(reply(['2026-11', null], ['2026-12', null]), 'month')).toBeNull();
    expect(parseSalesReportWithTotal(reply(['Rep', 'r1'], ['Unassigned', null]), 'sales_rep')).toBeNull();
    expect(parseSalesReportWithTotal({ ...reply(['2026-11', null], ['2026-12', null]), order_total: 2 }, 'month')).not.toBeNull();
    expect(parseSalesReportWithTotal({ ...reply(['Rep', 'r1'], ['Unassigned', null]), order_total: 2 }, 'sales_rep')).not.toBeNull();
  });

  // #3517: a reply shaped for another grouping is refused.
  it.each([
    ['product rows for a month request', [group()], 'month'],
    ['a month row with an id', [group({ group_key: '2026-11', group_id: 'x' })], 'month'],
    ['a month that is not YYYY-MM', [group({ group_key: '2026-13', group_id: null })], 'month'],
    ['a month key with a trailing line break', [group({ group_key: '2026-11\n', group_id: null })], 'month'],
    ['month rows for a product request', [group({ group_key: '2026-11', group_id: null })], 'product'],
    ['month rows for a rep request', [group({ group_key: '2026-11', group_id: null })], 'sales_rep'],
    ['an unknown grouping', [group()], 'category'],
  ])('refuses %s', (_label, groups, by) => {
    expect(parseSalesReportWithTotal({ order_total: 1, groups }, by)).toBeNull();
  });

  it('accepts very large whole-cent amounts', () => {
    const big = group({ total_revenue: 134217728.02, total_cost: 99999999.99, total_profit: 34217728.03, margin_pct: 25.5 });
    expect(parseSalesReportWithTotal({ order_total: 1, groups: [big] }, 'product')).not.toBeNull();
  });

  it('handles more groups than one function call takes as arguments', () => {
    const groups = Array.from({ length: 200_000 }, (_, i) => group({ group_key: `k${i}`, group_id: `p${i}` }));
    expect(parseSalesReportWithTotal({ order_total: 200_000, groups }, 'customer')?.order_total).toBe(200_000);
  });
});
