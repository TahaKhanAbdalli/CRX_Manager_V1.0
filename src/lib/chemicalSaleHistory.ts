// M15 chemical sale history (20270422180000): the pure parts of the Sales view, so the totals line, the CSV and
// the print copy read the same numbers the screen shows.
import { formatCents } from './money';
import type { ChemicalSaleHistoryRow } from '../types';

/** The report date choices, the same six as the other Reports tabs. */
export const DATE_PRESETS = [
  { key: 'all', label: 'All Time' },
  { key: 'this_season', label: 'This Season' },
  { key: 'last_season', label: 'Last Season' },
  { key: 'ytd', label: 'YTD' },
  { key: 'last30', label: 'Last 30d' },
  { key: 'last90', label: 'Last 90d' },
] as const;

export interface ChemicalSaleFilters {
  productId: string;
  productName: string;
  customerId: string;
  customerName: string;
  vendor: string;
  manufacturer: string;
  category: string;
}

export const NO_SALE_FILTERS: ChemicalSaleFilters = {
  productId: '', productName: '', customerId: '', customerName: '', vendor: '', manufacturer: '', category: '',
};

/** How many optional filters are set (the phone Filters button's count). */
export function activeFilterCount(f: ChemicalSaleFilters): number {
  return [f.productId, f.customerId, f.vendor, f.manufacturer.trim(), f.category].filter(Boolean).length;
}

/** The RPC's arguments; blank filters are left out (the function defaults them to NULL). */
export function saleHistoryArgs(startDate: string, endDate: string, f: ChemicalSaleFilters) {
  return {
    p_start_date: startDate,
    p_end_date: endDate,
    p_product_id: f.productId || undefined,
    p_customer_id: f.customerId || undefined,
    p_vendor: f.vendor || undefined,
    p_manufacturer: f.manufacturer.trim() || undefined,
    p_category: f.category || undefined,
  };
}

// Quantities hold 4 places (invoice_items.quantity numeric(12,4)): sum them as whole ten-thousandths.
const Q = 10000;
const fmtQty = (n: number) => String(Math.round(n * Q) / Q);

/** Quantity per unit, never added across units: "65 gal · 40 lb". */
export function quantityByUnit(rows: readonly ChemicalSaleHistoryRow[]): string {
  const sums = new Map<string, number>();
  for (const r of rows) {
    const unit = r.unit || '(no unit)';
    sums.set(unit, (sums.get(unit) ?? 0) + Math.round(Number(r.quantity) * Q));
  }
  return [...sums].map(([unit, q]) => `${fmtQty(q / Q)} ${unit}`).join(' · ');
}

/** Margin % to one decimal, or null when there is no total. */
function marginPct(totalCents: number, costCents: number): number | null {
  if (totalCents === 0) return null;
  // Half away from zero, like the report's ROUND(..., 1): a -0.05% loss shows -0.1%, not 0.0%.
  const tenths = ((totalCents - costCents) * 1000) / totalCents;
  return (Math.sign(tenths) * Math.round(Math.abs(tenths))) / 10 || 0;
}

export interface SaleTotals {
  rows: number;
  quantity: string;
  totalCents: number;
  /** Admin only (null for a rep, whose rows carry no cost). */
  costCents: number | null;
  marginPct: number | null;
  /** $0.00 lines that carry cost: they lower the margin, so the note names them. */
  noChargeLines: number;
  noChargeCostCents: number;
  marginWithoutNoCharge: number | null;
}

export function saleTotals(rows: readonly ChemicalSaleHistoryRow[], isAdmin: boolean): SaleTotals {
  const totalCents = rows.reduce((s, r) => s + Number(r.total_cents), 0);
  // A row with no cost makes the cost total unknown, not lower: no total and no margin then.
  const costKnown = isAdmin && rows.every((r) => r.total_cost_cents != null);
  const costCents = costKnown ? rows.reduce((s, r) => s + Number(r.total_cost_cents), 0) : null;
  const noCharge = rows.filter((r) => Number(r.total_cents) === 0 && Number(r.total_cost_cents ?? 0) > 0);
  const noChargeCostCents = isAdmin ? noCharge.reduce((s, r) => s + Number(r.total_cost_cents ?? 0), 0) : 0;
  return {
    rows: rows.length,
    quantity: quantityByUnit(rows),
    totalCents,
    costCents,
    marginPct: costCents === null ? null : marginPct(totalCents, costCents),
    noChargeLines: isAdmin ? noCharge.length : 0,
    noChargeCostCents,
    marginWithoutNoCharge: costCents === null || noCharge.length === 0 ? null : marginPct(totalCents, costCents - noChargeCostCents),
  };
}

export function totalsNote(t: SaleTotals): string {
  const base = 'Before standing discount and sales tax. Returns not subtracted. Quantities are summed per unit.';
  if (!t.noChargeLines || t.marginPct === null) return base;
  const lines = t.noChargeLines === 1 ? '1 no-charge line' : `${t.noChargeLines} no-charge lines`;
  const without = t.marginWithoutNoCharge === null ? '' : ` (${t.marginWithoutNoCharge.toFixed(1)}% without it)`;
  return `${base} Margin includes ${formatCents(t.noChargeCostCents)} cost on ${lines}${without}.`;
}

/** "Split · 50%" on a payer's row of a Bill Split sale. */
export function splitLabel(r: ChemicalSaleHistoryRow): string | null {
  if (!r.split_group_id) return null;
  return r.split_pct == null ? 'Split' : `Split · ${Number(Number(r.split_pct).toFixed(2))}%`;
}

export const isNoCharge = (r: ChemicalSaleHistoryRow) => Number(r.total_cents) === 0;

// Whole-cent integer arithmetic (no dividing to a float dollar), so every safe-integer cent value exports exactly.
const centsCSV = (v: unknown) => {
  if (v == null) return '';
  const c = Math.abs(Number(v));
  return `${Number(v) < 0 ? '-' : ''}${(c - (c % 100)) / 100}.${String(c % 100).padStart(2, '0')}`;
};

/** CSV columns in screen order; a rep's CSV has no cost or margin columns at all. */
export function saleHistoryCsvColumns(isAdmin: boolean) {
  const cols: { key: string; header: string; format?: (v: unknown, row: ChemicalSaleHistoryRow) => string }[] = [
    { key: 'invoice_date', header: 'Date' },
    { key: 'invoice_number', header: 'Invoice' },
    { key: 'customer_name', header: 'Customer' },
    { key: 'account_number', header: 'Acct #' },
    { key: 'product_name', header: 'Chemical' },
    { key: 'epa_registration', header: 'EPA Reg' },
    { key: 'is_rup', header: 'RUP', format: (v) => (v ? 'Yes' : '') },
    { key: 'manufacturer', header: 'Manufacturer' },
    { key: 'vendor', header: 'Vendor' },
    { key: 'category', header: 'Category' },
    { key: 'crop', header: 'Crop' },
    { key: 'acres', header: 'Acres', format: (v) => (v == null ? '' : String(v)) },
    { key: 'quantity', header: 'Qty', format: (v) => fmtQty(Number(v)) },
    { key: 'unit', header: 'Unit' },
    { key: 'unit_price_cents', header: 'Unit Price', format: centsCSV },
    { key: 'total_cents', header: 'Line Total (before standing discount and sales tax)', format: centsCSV },
    { key: 'split_pct', header: 'Split', format: (_v, r) => splitLabel(r) ?? '' },
  ];
  if (!isAdmin) return cols;
  return [...cols,
    { key: 'unit_cost_cents', header: 'Unit Cost', format: centsCSV },
    { key: 'total_cost_cents', header: 'Total Cost', format: centsCSV },
    { key: 'margin_pct', header: 'Margin %', format: (v: unknown) => (v == null ? '' : Number(v).toFixed(1)) },
  ];
}

export const fmtQuantity = fmtQty;
