import { describe, expect, it } from 'vitest';
import { detailCostState, parseSalesReportWithTotal, salesCents } from './salesReportWithTotal';
import type { SalesDetailRow } from '../types';

describe('salesCents', () => {
  it.each([
    [20.01, 2001n],
    [-0.05, -5n],
    [0, 0n],
    [-0, 0n],
    [2 ** 46 - 1, (2n ** 46n - 1n) * 100n],
  ])('reads %s as %s cents', (value, cents) => {
    expect(salesCents(value)).toBe(cents);
  });

  it.each([
    ['a fraction of a cent', 10.001],
    ['exponent form', 1e-7],
    ['the 2^46 lossless limit', 2 ** 46],
    ['below the negative limit', -(2 ** 46)],
    ['text', '10.00'],
    ['null', null],
    ['NaN', NaN],
    ['Infinity', Infinity],
  ])('refuses %s', (_label, value) => {
    expect(salesCents(value)).toBeNull();
  });
});

describe('detailCostState', () => {
  const row = (over: Partial<SalesDetailRow>) => ({ total_price: 10, cost: 6, profit: 4, margin_pct: 40, ...over }) as SalesDetailRow;
  it.each([
    ['ok', {}],
    ['ok', { total_price: 0, cost: 1, profit: -1, margin_pct: 0 }],
    ['masked', { cost: null, profit: null, margin_pct: null }],
    ['bad', { cost: null }],
    ['bad', { cost: 6.001, profit: 3.999 }],
    ['bad', { profit: 5 }],
    ['bad', { margin_pct: 40.1 }],
  ])('%s for %j', (state, over) => {
    expect(detailCostState(row(over as Partial<SalesDetailRow>))).toBe(state);
  });
});

const group = (over: Record<string, unknown> = {}) => ({
  group_key: 'Roundup', group_id: 'p1', total_quantity: 2.5, total_revenue: 20.01,
  total_cost: null, total_profit: null, margin_pct: null, order_count: 1, line_count: 1, ...over,
});

describe('parseSalesReportWithTotal', () => {
  it.each([
    [20.01, 12, 8.01, 40],
    [20, 19.99, 0.01, 0.1],
    [20, 20.01, -0.01, -0.1],
    [0, 1, -1, 0],
    [-10, 2, -12, 0],
  ])('#3674: checks the rounded margin on %s revenue with %s cost', (total_revenue, total_cost, total_profit, margin) => {
    const reply = (margin_pct: number) => ({
      order_total: 1, groups: [group({ total_revenue, total_cost, total_profit, margin_pct })],
    });
    expect(parseSalesReportWithTotal(reply(margin), 'product', true)).not.toBeNull();
    expect(parseSalesReportWithTotal(reply(99), 'product', true)).toBeNull();
  });

  it('keeps the distinct total, not the sum of the groups', () => {
    const r = parseSalesReportWithTotal({ order_total: 1, groups: [group(), group({ group_key: 'Atrazine', group_id: 'p2' })] }, 'product', false);
    expect(r?.order_total).toBe(1);
    expect(r?.groups).toHaveLength(2);
  });

  it('accepts an empty report and admin cost values', () => {
    expect(parseSalesReportWithTotal({ order_total: 0, groups: [] }, 'product', true)).toEqual({ order_total: 0, groups: [] });
    expect(parseSalesReportWithTotal({ order_total: 1, groups: [group({ total_cost: 12, total_profit: 8.01, margin_pct: 40 })] }, 'product', true)).not.toBeNull();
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
    expect(parseSalesReportWithTotal(reply, 'product', false)).toBeNull();
    expect(parseSalesReportWithTotal(reply, 'product', true)).toBeNull();
  });

  it('allows a product total below the summed groups but not a month or rep total', () => {
    const reply = (a: [string, string | null], b: [string, string | null]) => ({ order_total: 1, groups: [
      group({ group_key: a[0], group_id: a[1] }), group({ group_key: b[0], group_id: b[1] })] });
    expect(parseSalesReportWithTotal(reply(['Roundup', 'p1'], ['Atrazine', 'p2']), 'product', false)).not.toBeNull();
    expect(parseSalesReportWithTotal(reply(['Big Farm', 'c1'], ['Small Farm', 'c2']), 'customer', false)).not.toBeNull();
    expect(parseSalesReportWithTotal(reply(['2026-11', null], ['2026-12', null]), 'month', false)).toBeNull();
    expect(parseSalesReportWithTotal(reply(['Rep', 'r1'], ['Unassigned', null]), 'sales_rep', false)).toBeNull();
    expect(parseSalesReportWithTotal({ ...reply(['2026-11', null], ['2026-12', null]), order_total: 2 }, 'month', false)).not.toBeNull();
    expect(parseSalesReportWithTotal({ ...reply(['Rep', 'r1'], ['Unassigned', null]), order_total: 2 }, 'sales_rep', false)).not.toBeNull();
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
    expect(parseSalesReportWithTotal({ order_total: 1, groups }, by, false)).toBeNull();
  });

  it('accepts very large whole-cent amounts', () => {
    const big = group({ total_revenue: 134217728.02, total_cost: 99999999.99, total_profit: 34217728.03, margin_pct: 25.5 });
    expect(parseSalesReportWithTotal({ order_total: 1, groups: [big] }, 'product', true)).not.toBeNull();
  });

  it('handles more groups than one function call takes as arguments', () => {
    const groups = Array.from({ length: 200_000 }, (_, i) => group({ group_key: `k${i}`, group_id: `p${i}` }));
    expect(parseSalesReportWithTotal({ order_total: 200_000, groups }, 'customer', false)?.order_total).toBe(200_000);
  });
});
