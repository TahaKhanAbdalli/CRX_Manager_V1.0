import { MAX_LOSSLESS_WHOLE_CENT_JSON_DOLLARS } from './money';
import { parseDollarsToCentsSigned } from './parseCents';
import type { SalesDetailRow, SalesSummaryRow } from '../types';

/** get_sales_report_with_total's reply: every group plus the distinct orders behind them (#2969). */
export interface SalesReportWithTotal {
  groups: SalesSummaryRow[];
  order_total: number;
}

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isAmount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
// Above this JSON number range adjacent cents can collapse to the same value (see money.ts).
export function salesCents(value: unknown): bigint | null {
  if (!isAmount(value) || Math.abs(value) >= MAX_LOSSLESS_WHOLE_CENT_JSON_DOLLARS) return null;
  const text = String(value);
  if (!/^-?\d+(?:\.\d{1,2})?$/.test(text)) return null;
  const cents = parseDollarsToCentsSigned(text);
  return cents === null ? null : BigInt(cents);
}

// Match round(profit / revenue * 100, 1), including negative ties away from zero.
// Mirrors margin_pct in get_sales_report_with_total and get_sales_detail_report: if either
// database formula changes, change this too, or every admin report will be refused.
export function salesMarginPct(profit: bigint, revenue: bigint): number {
  if (revenue <= 0n) return 0;
  const half = revenue / 2n;
  return Number((profit * 1000n + (profit < 0n ? -half : half)) / revenue) / 10;
}

/**
 * How a Sales Detail line's cost figures read for an admin: 'ok' when cost, profit and margin
 * are whole cents and agree with the line total; 'masked' when the server sent none (the role
 * changed server-side); 'bad' for anything else.
 */
export function detailCostState(r: SalesDetailRow): 'ok' | 'masked' | 'bad' {
  if (r.cost === null && r.profit === null && r.margin_pct === null) return 'masked';
  const revenue = salesCents(r.total_price);
  const cost = salesCents(r.cost);
  const profit = salesCents(r.profit);
  return revenue !== null && cost !== null && profit !== null && profit === revenue - cost
    && r.margin_pct === salesMarginPct(profit, revenue) ? 'ok' : 'bad';
}

/**
 * Checks a whole Sales Detail reply: a problem to show instead of the report, or whether the
 * admin's cost columns can be shown. The server can mask a later page before the open tab
 * learns the role changed, so masked lines hide cost rather than refuse the report.
 */
export function checkDetailRows(rows: SalesDetailRow[], forAdmin: boolean): { problem: string | null; showCost: boolean } {
  if (rows.some(r => salesCents(r.total_price) === null)) return { problem: 'a line amount is not in whole cents', showCost: false };
  const states = forAdmin ? rows.map(detailCostState) : [];
  if (states.includes('bad')) return { problem: 'a line has cost figures that do not add up', showCost: false };
  return { problem: null, showCost: forAdmin && states.every(s => s === 'ok') };
}

function amountsOk(r: Record<string, unknown>, forAdmin: boolean) {
  const revenue = salesCents(r.total_revenue);
  if (revenue === null) return false;
  if (!forAdmin) return r.total_cost === null && r.total_profit === null && r.margin_pct === null;
  const cost = salesCents(r.total_cost);
  const profit = salesCents(r.total_profit);
  return cost !== null && profit !== null && profit === revenue - cost
    && r.margin_pct === salesMarginPct(profit, revenue);
}

const isPositiveCount = (v: unknown): v is number => isCount(v) && v >= 1;

const MONTH_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * The group key and id match the requested grouping, so a reply shaped for another tab is
 * refused (#3517): a month is "YYYY-MM" with no id; a product or customer always has an id;
 * a rep has an id unless the orders have none ("Unassigned").
 */
function keyFitsGrouping(r: Record<string, unknown>, groupBy: string): boolean {
  if (typeof r.group_key !== 'string') return false;
  switch (groupBy) {
    case 'month': return r.group_id === null && MONTH_KEY.test(r.group_key);
    case 'product': case 'customer': return typeof r.group_id === 'string' && r.group_id !== '';
    case 'sales_rep': return (typeof r.group_id === 'string' && r.group_id !== '')
      || (r.group_id === null && r.group_key === 'Unassigned');
    default: return false;
  }
}

/** One group row has every field the screen reads, with the right type. */
function isGroupRow(g: unknown, groupBy: string, forAdmin: boolean): g is SalesSummaryRow {
  if (typeof g !== 'object' || g === null) return false;
  const r = g as Record<string, unknown>;
  // Every order in a group has at least one line in it.
  const countsOk = isPositiveCount(r.order_count) && isPositiveCount(r.line_count) && r.order_count <= r.line_count;
  return keyFitsGrouping(r, groupBy) && isAmount(r.total_quantity) && amountsOk(r, forAdmin) && countsOk;
}

// An order has one date and one sales rep, so it lands in exactly one month or rep group.
const ONE_GROUP_PER_ORDER = new Set(['month', 'sales_rep']);

/** True when every group appears once (the server groups by key and id). */
const groupsAreUnique = (groups: SalesSummaryRow[]) =>
  new Set(groups.map((g) => `${g.group_key}\u0000${g.group_id ?? ''}`)).size === groups.length;

/**
 * Checks the reply before the screen shows it; returns null for anything malformed or
 * self-contradictory, so the report shows an error instead of wrong totals.
 *
 * Accepted limits (#3517): a product or customer reply that drops a whole group whose orders all
 * appear in other groups still passes, and product and customer groups (both id-keyed) cannot be
 * told apart; the reply carries nothing to check either against. The database function is the
 * authority and is proven separately.
 */
export function parseSalesReportWithTotal(data: unknown, groupBy: string, forAdmin: boolean): SalesReportWithTotal | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const { groups, order_total: total } = data as Record<string, unknown>;
  if (!Array.isArray(groups) || !isCount(total) || !groups.every((g) => isGroupRow(g, groupBy, forAdmin)) || !groupsAreUnique(groups)) return null;
  const max = groups.reduce((m, g) => Math.max(m, g.order_count), 0);
  const sum = groups.reduce((a, g) => a + g.order_count, 0);
  // Each order is in at least one group and counted once overall.
  if (total < max || total > sum) return null;
  if (ONE_GROUP_PER_ORDER.has(groupBy) && total !== sum) return null;
  return { groups, order_total: total };
}
