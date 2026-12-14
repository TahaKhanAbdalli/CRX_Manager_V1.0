/**
 * Near-cost report (#2599, Astra 38): active products already saved with a tier price at or below a 1%
 * margin over cost, below cost included. The price sheet's near-cost tick only sees rows being edited;
 * this lists the ones already saved. Read-only. Cost reaches the screen only through
 * get_admin_cost_fields (admin-only in the database), as on the Stale Costs report.
 */

export interface NearCostReportProduct {
  id: string;
  product_name: string;
  sku?: string | null;
  category?: string | null;
  vendor?: string | null;
  current_cost?: number | null;
  tier1_price?: number | null;
  tier2_price?: number | null;
  tier3_price?: number | null;
}

export interface NearCostReportRow {
  [k: string]: unknown;
  id: string;
  product_name: string;
  sku: string | null;
  category: string | null;
  vendor: string | null;
  current_cost: number;
  tier1_price: number | null;
  tier2_price: number | null;
  tier3_price: number | null;
  /** The listed tiers, e.g. "1, 3". */
  near_cost_tiers: string;
  /** The lowest listed tier's margin in hundredths of a percent (-500 = -5.00%); null for a $0 price. */
  lowest_margin_bp: number | null;
}

// Prices and costs are numeric dollars arriving as JSON numbers, and the database holds them to whole cents
// (products_*_whole_cents_chk), so rounding x100 restores the exact cents. A value that cannot be read exactly
// throws: the report then fails visibly instead of leaving the product out.
function cents(value: number | null | undefined): bigint | null {
  if (value == null) return null;
  const c = Math.round(value * 100);
  if (!Number.isSafeInteger(c) || c < 0) throw new Error(`near_cost: amount ${value} cannot be read exactly`);
  return BigInt(c);
}

/** (price - cost) / price in hundredths of a percent, rounded half away from zero; null for a $0 price. */
function marginBasisPoints(price: bigint, cost: bigint): number | null {
  if (price === 0n) return null;
  const numerator = (price - cost) * 10000n;
  const quotient = numerator / price;
  const remainder = numerator % price;
  const away = 2n * (remainder < 0n ? -remainder : remainder) >= price;
  return Number(away ? quotient + (numerator < 0n ? -1n : 1n) : quotient);
}

/** Products with any tier price whose margin over cost is 1% or less: (price - cost) / price <= 1%. */
export function nearCostReportRows(products: readonly NearCostReportProduct[]): NearCostReportRow[] {
  const rows: NearCostReportRow[] = [];
  for (const p of products) {
    const cost = cents(p.current_cost);
    if (cost === null) continue;
    const tiers: number[] = [];
    let lowest: number | null | undefined;
    for (const tier of [1, 2, 3] as const) {
      const price = cents(p[`tier${tier}_price`]);
      // 99 x price <= 100 x cost is (price - cost) / price <= 1%, without dividing.
      if (price === null || 99n * price > 100n * cost) continue;
      tiers.push(tier);
      const bp = marginBasisPoints(price, cost);
      // A $0 price (no margin at all) sorts as the lowest.
      if (lowest === undefined || bp === null || (lowest !== null && bp < lowest)) lowest = bp;
    }
    if (tiers.length === 0) continue;
    rows.push({
      id: p.id,
      product_name: p.product_name,
      sku: p.sku ?? null,
      category: p.category ?? null,
      vendor: p.vendor ?? null,
      current_cost: p.current_cost as number,
      tier1_price: p.tier1_price ?? null,
      tier2_price: p.tier2_price ?? null,
      tier3_price: p.tier3_price ?? null,
      near_cost_tiers: tiers.join(', '),
      lowest_margin_bp: lowest ?? null,
    });
  }
  // Worst first: $0 prices, then the lowest margin.
  return rows.sort((a, b) => {
    if (a.lowest_margin_bp !== b.lowest_margin_bp) {
      if (a.lowest_margin_bp === null) return -1;
      if (b.lowest_margin_bp === null) return 1;
      return a.lowest_margin_bp - b.lowest_margin_bp;
    }
    return a.product_name.localeCompare(b.product_name);
  });
}

/** "0.93%", "-5.00%", or "No margin ($0 price)". */
export function formatMarginBasisPoints(bp: number | null): string {
  if (bp === null) return 'No margin ($0 price)';
  const sign = bp < 0 ? '-' : '';
  const abs = Math.abs(bp);
  return `${sign}${Math.trunc(abs / 100)}.${String(abs % 100).padStart(2, '0')}%`;
}
