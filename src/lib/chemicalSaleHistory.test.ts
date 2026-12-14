import { describe, expect, it } from 'vitest';
import {
  NO_SALE_FILTERS, activeFilterCount, quantityByUnit, saleHistoryArgs, saleHistoryCsvColumns, saleTotals, splitLabel, totalsNote,
} from './chemicalSaleHistory';
import type { ChemicalSaleHistoryRow } from '../types';

const row = (o: Partial<ChemicalSaleHistoryRow>): ChemicalSaleHistoryRow => ({
  invoice_date: '2026-11-03', invoice_id: 'i', invoice_number: 'INV-1', invoice_item_id: Math.random().toString(36), line_order: 0,
  customer_id: 'c', customer_name: 'Farm', account_number: '1', product_id: 'p', product_name: 'Gly', epa_registration: null,
  manufacturer: null, vendor: null, category: null, is_rup: false, crop: null, acres: null, quantity: 1, unit: 'gal',
  unit_price_cents: 0, total_cents: 0, unit_cost_cents: null, total_cost_cents: null, margin_pct: null, split_group_id: null, split_pct: null, ...o,
});

describe('chemical sale history helpers', () => {
  it('sums quantity per unit, never across units, to 4 places', () => {
    expect(quantityByUnit([row({ quantity: 30 }), row({ quantity: 1.25 }), row({ quantity: 1.25 }), row({ quantity: 40, unit: 'lb' }), row({ quantity: 0.1 }), row({ quantity: 0.2 })]))
      .toBe('32.8 gal · 40 lb');
  });

  it('totals an admin view in cents and names the no-charge line in the margin note', () => {
    const rows = [
      row({ total_cents: 64500, total_cost_cents: 45600 }),
      row({ total_cents: 0, total_cost_cents: 22000 }),
    ];
    const t = saleTotals(rows, true);
    expect(t).toMatchObject({ rows: 2, totalCents: 64500, costCents: 67600, marginPct: -4.8, noChargeLines: 1, noChargeCostCents: 22000, marginWithoutNoCharge: 29.3 });
    expect(totalsNote(t)).toBe('Before standing discount and sales tax. Returns not subtracted. Quantities are summed per unit. Margin includes $220.00 cost on 1 no-charge line (29.3% without it).');
  });

  it('shows no admin cost or margin total when any row has no cost, rather than counting it as $0', () => {
    const t = saleTotals([row({ total_cents: 10000, total_cost_cents: 6000 }), row({ total_cents: 10000, total_cost_cents: null })], true);
    expect(t.costCents).toBeNull();
    expect(t.marginPct).toBeNull();
    expect(t.marginWithoutNoCharge).toBeNull();
  });

  it('rounds a tiny loss away from zero like the report does (-0.05% shows -0.1%)', () => {
    expect(saleTotals([row({ total_cents: 2000, total_cost_cents: 2001 })], true).marginPct).toBe(-0.1);
  });

  it('keeps a line with no unit apart from one recorded as "units"', () => {
    expect(quantityByUnit([row({ quantity: 5, unit: null as unknown as string }), row({ quantity: 10, unit: 'units' })])).toBe('5 (no unit) · 10 units');
  });

  it('names no-charge cost in the note only when there is a margin to qualify', () => {
    const t = saleTotals([row({ total_cents: 0, total_cost_cents: 22000 })], true);
    expect(t.marginPct).toBeNull();
    expect(totalsNote(t)).not.toMatch(/Margin includes/);
  });

  it('labels the CSV amount as the line total before discount and tax', () => {
    expect(saleHistoryCsvColumns(true).map((c) => c.header)).toContain('Line Total (before standing discount and sales tax)');
  });

  it('writes CSV cents exactly, with no float rounding', () => {
    const total = saleHistoryCsvColumns(true).find((c) => c.key === 'total_cents')!;
    const fmt = (v: unknown) => total.format!(v, row({}));
    expect(fmt(7036874417766401)).toBe('70368744177664.01');
    expect(fmt(-2250)).toBe('-22.50');
    expect(fmt(5)).toBe('0.05');
    expect(fmt('1999')).toBe('19.99');
    expect(fmt(null)).toBe('');
  });

  it('gives a rep no cost, margin or no-charge cost', () => {
    const t = saleTotals([row({ total_cents: 0 }), row({ total_cents: 2250 })], false);
    expect(t).toMatchObject({ totalCents: 2250, costCents: null, marginPct: null, noChargeLines: 0 });
    expect(totalsNote(t)).not.toContain('Margin');
  });

  it('leaves cost and margin out of a rep CSV entirely', () => {
    const rep = saleHistoryCsvColumns(false).map((c) => c.header);
    const admin = saleHistoryCsvColumns(true).map((c) => c.header);
    expect(rep).not.toEqual(expect.arrayContaining(['Unit Cost']));
    expect(rep.some((h) => /cost|margin/i.test(h))).toBe(false);
    expect(admin.slice(-3)).toEqual(['Unit Cost', 'Total Cost', 'Margin %']);
  });

  it('sends blank filters as absent and counts the set ones', () => {
    expect(saleHistoryArgs('2026-11-01', '2026-11-30', NO_SALE_FILTERS)).toEqual({
      p_start_date: '2026-11-01', p_end_date: '2026-11-30', p_product_id: undefined, p_customer_id: undefined,
      p_vendor: undefined, p_manufacturer: undefined, p_category: undefined,
    });
    const f = { ...NO_SALE_FILTERS, vendor: 'CHS', manufacturer: '  bay ' };
    expect(saleHistoryArgs('a', 'b', f)).toMatchObject({ p_vendor: 'CHS', p_manufacturer: 'bay' });
    expect(activeFilterCount(f)).toBe(2);
  });

  it('labels a split payer row with its share', () => {
    expect(splitLabel(row({}))).toBeNull();
    expect(splitLabel(row({ split_group_id: 'g', split_pct: 50 }))).toBe('Split · 50%');
    expect(splitLabel(row({ split_group_id: 'g', split_pct: 33.333333 }))).toBe('Split · 33.33%');
  });
});
