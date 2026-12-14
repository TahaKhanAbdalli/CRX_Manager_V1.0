import { describe, expect, it } from 'vitest';
import { formatMarginBasisPoints, nearCostReportRows, type NearCostReportProduct } from './nearCostReport';

const product = (id: string, cost: number | null, t1: number | null, t2: number | null = 100, t3: number | null = 100): NearCostReportProduct => ({
  id, product_name: id, sku: null, category: null, vendor: null,
  current_cost: cost, tier1_price: t1, tier2_price: t2, tier3_price: t3,
});

describe('nearCostReportRows (#2599)', () => {
  it('lists each tier at or below a 1% margin, below cost included', () => {
    // $6.46 on $6.40 is 0.93%; $6.47 is 1.08%; $5.00 is below cost.
    const [row] = nearCostReportRows([product('A', 6.4, 6.46, 6.47, 5)]);
    expect(row).toMatchObject({ id: 'A', near_cost_tiers: '1, 3', lowest_margin_bp: -2800, current_cost: 6.4 });
    expect(nearCostReportRows([product('B', 6.4, 6.47, 6.47, 6.47)])).toEqual([]);
  });

  it('includes exactly 1%, with no float error', () => {
    // 99 x 17.00 = 100 x 16.83 exactly; in plain floats 100 * 16.83 is 1682.9999999999998.
    expect(nearCostReportRows([product('A', 16.83, 17)])[0]).toMatchObject({ near_cost_tiers: '1', lowest_margin_bp: 100 });
    expect(nearCostReportRows([product('A', 99, 100)])[0].lowest_margin_bp).toBe(100);
    expect(nearCostReportRows([product('A', 16.82, 17)])).toEqual([]);
  });

  it('reads large whole-cent amounts exactly, and refuses one it cannot read', () => {
    expect(nearCostReportRows([product('A', 10_000_000, 10_000_000, 20_000_000, 20_000_000)])[0]).toMatchObject({ near_cost_tiers: '1', lowest_margin_bp: 0 });
    expect(() => nearCostReportRows([product('A', 1e20, 1)])).toThrow(/cannot be read exactly/);
  });

  it('skips a product with no cost, and a tier with no price', () => {
    expect(nearCostReportRows([product('A', null, 1)])).toEqual([]);
    expect(nearCostReportRows([product('A', 5, null, null, null)])).toEqual([]);
  });

  it('lists a $0 price as no margin, worst first', () => {
    const rows = nearCostReportRows([product('A', 6.4, 6.46), product('Z', 0, 0), product('M', 10, 9)]);
    expect(rows.map((r) => [r.id, r.lowest_margin_bp])).toEqual([['Z', null], ['M', -1111], ['A', 93]]);
  });

  it('formats hundredths of a percent', () => {
    expect(formatMarginBasisPoints(93)).toBe('0.93%');
    expect(formatMarginBasisPoints(-2800)).toBe('-28.00%');
    expect(formatMarginBasisPoints(-5)).toBe('-0.05%');
    expect(formatMarginBasisPoints(null)).toBe('No margin ($0 price)');
  });
});
