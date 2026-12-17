/**
 * Pure math functions extracted from QuoteBuilder for testability.
 * These are the core pricing / unit-conversion calculations.
 *
 * NOT AUTHORITATIVE FOR PERSISTENCE. The server recalculates and persists all
 * quote line math in save_quote() (migration 20260528042000) — that is the
 * single source of truth for stored prices. These functions exist only for
 * unit-test coverage of the pricing rules and as a reference for live-preview
 * display math. They are NOT imported by QuoteBuilder's save payload, and new
 * code must NOT route persisted values through them — read the server-returned
 * values after save instead. (Foundation audit P2-E, 2026-05-28.)
 * One exception: QuoteBuilder compares a typed price with getQuoteTierPrice to decide
 * whether it is a price_override, which save_quote stores.
 */
import type { Product, UnitConversion } from '../types';
import { parseDollarsToCents } from './parseCents';

export type CalcMode = 'rate_acres' | 'units_direct';

export interface CalcItem {
  product_id: string;
  product?: Product;
  actual_rate: number | null;
  rate_unit: string | null;
  acres: number | null;
  price_per_unit: number;
  current_cost: number;
  oz_per_acre: number | null;
  price_per_acre: number | null;
  total_units_needed: number | null;
  total_price: number;
  profit: number;
  net_margin: number;
  suggested_rate: string | null;
  unit_size: string | null;
  notes: string | null;
  sort_order: number;
  calc_mode?: CalcMode;
  price_unit?: string | null;
}

/** Get tier price from product — pure function.
 * Falls back to tier1_price when tier2/3 is missing OR $0. Used by invoices; quotes use
 * getQuoteTierPrice, which keeps a stated $0. */
export function getTierPrice(product: Product, tierNum: number): number {
  const t1 = product.tier1_price || 0;
  if (tierNum === 1) return t1;
  if (tierNum === 2) return product.tier2_price || t1;
  return product.tier3_price || t1;
}

/** The quote price for a tier, keeping a stated $0: only a missing (null) tier-2/3 price falls
 * back to tier 1, matching save_quote's COALESCE and job pricing (Mason, 2026-10-23). */
export function getQuoteTierPrice(product: Product, tierNum: number): number {
  const own = tierNum === 1 ? product.tier1_price : tierNum === 2 ? product.tier2_price : product.tier3_price;
  return own ?? product.tier1_price ?? 0;
}

/** The product's price for a tier in integer cents, keeping a stated $0: only a missing (null)
 * tier-2/3 price falls back to tier 1. Null when the product states neither (or states a price
 * the whole-cent parser refuses). Used by job pricing. */
export function getStatedTierPriceCents(product: Product, tierNum: 1 | 2 | 3): number | null {
  const own = tierNum === 3 ? product.tier3_price : tierNum === 2 ? product.tier2_price : product.tier1_price;
  const dollars = own ?? product.tier1_price ?? null;
  return dollars == null ? null : parseDollarsToCents(String(dollars));
}

/** True when the product states no price for the tier (nor tier 1). The database refuses a $0
 * sale line for such a product (QUOTE/ORDER/INVOICE_PRICE_MISSING); a stated $0 is a price. */
export function isTierPriceMissing(
  product: Pick<Product, 'tier1_price' | 'tier2_price' | 'tier3_price'>,
  tierNum: number,
): boolean {
  const own = tierNum === 1 ? product.tier1_price : tierNum === 2 ? product.tier2_price : product.tier3_price;
  return (own ?? product.tier1_price) == null;
}

/** Look up unit→oz conversion factor — pure function */
export function getConversionFactor(
  unit: string | null,
  conversions: UnitConversion[]
): number {
  if (!unit) return 1;
  const conv = conversions.find(
    (c) => c.unit.toLowerCase() === unit.toLowerCase()
  );
  return conv ? conv.factor_oz : 1;
}

/** Seed and each have no conversions, so their stock unit never falls back to unit_size. */
export function stockUnitOf(product: Product): string | null {
  return product.product_form === 'seed' || product.product_form === 'each'
    ? product.inventory_unit
    : product.inventory_unit || product.unit_size;
}

/**
 * A saved line's price unit: the unit its saved quantity was counted in, kept as unit_size, else the stock
 * unit. A line saved with none (bulk import, templates) gets it too (#3582; Mason 2026-12-14: fill it in).
 */
export function savedPriceUnit(line: { price_unit?: string | null; unit_size: string | null; product?: Product | null }): string | null {
  return line.unit_size || (line.product ? stockUnitOf(line.product) : null) || line.price_unit || null;
}

/**
 * The PDF's rate unit as the screen reads it (a blank seed/each unit is the stock unit) and the line's $/acre:
 * a hand-typed line's comes from its rate, so it prints without acres too; a rate x acres line needs acres
 * (PR 10). A real $0.00 prints. A hand-typed line saved before that rule stored 0 for a priced product: that
 * stale 0 stays off the PDF, as before, until the line is refigured (Sol, v0.5.0 release review).
 */
export function pdfLineRate(i: {
  product?: Product | null; rate_unit: string | null; calc_mode?: string | null; actual_rate: number | null;
  acres: number | null; price_per_acre: number | null; price_per_unit: number | null; oz_per_acre?: number | null;
}): { rate_unit: string; price_per_acre: number | undefined } {
  // A rate-figured line always has oz/acre; a stale one saved before the rule has none. A rate-figured $0.00 prints.
  const staleZero = i.calc_mode === 'units_direct' && i.price_per_acre === 0 && (i.price_per_unit ?? 0) > 0 && !((i.oz_per_acre ?? 0) > 0);
  const shows = i.calc_mode === 'units_direct' ? (i.actual_rate ?? 0) > 0 : (i.acres ?? 0) > 0;
  return {
    rate_unit: (i.product ? rateUnitOf(i.rate_unit, i.product) : i.rate_unit) || '',
    price_per_acre: shows && !staleZero ? i.price_per_acre ?? undefined : undefined,
  };
}

/** A blank seed/each rate unit means the stock unit, never the 1-oz default. */
export function rateUnitOf(rateUnit: string | null | undefined, product: Product): string | null {
  return (product.product_form === 'seed' || product.product_form === 'each') && !rateUnit?.trim()
    ? product.inventory_unit
    : rateUnit ?? null;
}

/**
 * A hand-typed line's rate and stock unit factors, only when both units are known: never the
 * fallback factor 1 for a blank or unknown unit (Luna, 2026-12-14). The same unit on both sides
 * (a seed or each line counts in its own unit) needs no conversion; a liquid rate never converts to a
 * dry stock unit or the other way (Luna round 2: a bulk-imported line can carry one).
 */
function knownRateFactors(rateUnit: string | null, product: Product, conversions: UnitConversion[]): { rateOz: number; invOz: number } | null {
  const rate = rateUnitOf(rateUnit, product)?.trim().toLowerCase();
  const stock = stockUnitOf(product)?.trim().toLowerCase();
  if (!rate || !stock) return null;
  const known = (unit: string) => conversions.find((c) => c.unit.toLowerCase() === unit && c.factor_oz > 0);
  if (rate === stock) {
    // Seed and each lines count in their own unit (bags, units); any other unknown unit stays blank (Sol).
    const f = known(stock)?.factor_oz ?? (['seed', 'each'].includes(product.product_form ?? '') ? 1 : undefined);
    return f ? { rateOz: f, invOz: f } : null;
  }
  const r = known(rate);
  const i = known(stock);
  // A plain "oz" rate on dry stock means weight ounces (KI-114), as rate x acres lines read it.
  if (!r || !i || (r.unit_type !== i.unit_type && !(rate === 'oz' && i.unit_type === 'dry'))) return null;
  return { rateOz: r.factor_oz, invOz: i.factor_oz };
}

/** Stocked in a count unit (Ea or Unit): save_quote refuses a fractional quantity (WHOLE_ITEMS_ONLY). */
export function sellsWholeItems(product: Product | undefined): boolean {
  const unit = product ? stockUnitOf(product)?.replace(/\s+/g, '').toLowerCase() : undefined;
  return unit === 'ea' || unit === 'unit';
}

/** The rate fields, with the unit a saved quantity was counted in (blank on a line not saved yet: the stock unit). */
type RateOfLine = Pick<CalcItem, 'actual_rate' | 'rate_unit'> & { unit_size?: string | null };

// A quantity saved before the product's stock unit changed is not in today's unit: 10 quarts are not 10 gallons (Sol).
function countedInStockUnit(item: RateOfLine, product: Product, conversions: UnitConversion[]): boolean {
  const saved = item.unit_size?.trim().toLowerCase();
  if (!saved || saved === stockUnitOf(product)?.trim().toLowerCase()) return true;
  const f = knownRateFactors(saved, product, conversions);
  return !!f && f.rateOz === f.invOz;
}

/** The acres a typed quantity covers at the line's rate (quantity ÷ rate), or null with no rate or an unknown unit. */
export function acresForUnits(
  units: number | null,
  item: RateOfLine,
  product: Product,
  conversions: UnitConversion[],
): number | null {
  const rate = item.actual_rate || 0;
  const f = knownRateFactors(item.rate_unit, product, conversions);
  if (units == null || !(units > 0) || !(rate > 0) || !f || !countedInStockUnit(item, product, conversions)) return null;
  return exactRound2([units, f.invOz], [rate, f.rateOz]);
}

/** The quantity rate x acres needs (what Refigure qty sets), or null with no acres, no rate or an unknown unit. */
export function unitsForAcres(
  acres: number | null,
  item: RateOfLine,
  product: Product,
  conversions: UnitConversion[],
): number | null {
  const rate = item.actual_rate || 0;
  const f = knownRateFactors(item.rate_unit, product, conversions);
  if (acres == null || !(acres > 0) || !(rate > 0) || !f || !countedInStockUnit(item, product, conversions)) return null;
  return exactRound2([rate, acres, f.rateOz], [f.invOz]);
}

// PostgreSQL can return special numeric values as strings, which survive JSON serialization.
export function finiteQuoteRate(rate: number | null): number | null {
  return Number.isFinite(rate) ? rate : null;
}

/** A hand-typed line's $/acre and oz/acre from its rate (never quantity ÷ acres), or blank with no usable rate. */
function ratePerAcre(
  item: Pick<CalcItem, 'actual_rate' | 'rate_unit'>,
  pricePerUnit: number,
  product: Product,
  conversions: UnitConversion[],
): { oz_per_acre: number | null; price_per_acre: number | null } {
  const actualRate = finiteQuoteRate(item.actual_rate) ?? 0;
  const f = actualRate > 0 ? knownRateFactors(item.rate_unit, product, conversions) : null;
  return {
    oz_per_acre: f ? exactRound2([actualRate, f.rateOz]) : null,
    price_per_acre: f ? exactRound2([pricePerUnit, actualRate, f.rateOz], [f.invOz]) : null,
  };
}

/** Core pricing recalculation — pure function (no React deps) */
// A number as the exact decimal it prints as (the value typed or stored): [numerator, 10^scale].
function decimalOf(n: number): [bigint, bigint] {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(n));
  if (!m) return [0n, 1n]; // NaN or Infinity: callers pass finite inputs
  let digits = BigInt(m[2] + (m[3] ?? ''));
  const scale = (m[3] ?? '').length - Number(m[4] ?? 0);
  if (scale < 0) digits *= 10n ** BigInt(-scale);
  return [m[1] ? -digits : digits, 10n ** BigInt(Math.max(scale, 0))];
}

/**
 * The product of `nums` divided by the product of `dens`, rounded to 0.01 half away from zero,
 * like PostgreSQL's ROUND(numeric, 2) on save_quote's exact numeric arithmetic. Binary floats
 * cannot do this: 0.145 × 100 is 14.499999999999998, so Math.round gives 0.14 where the
 * database gives 0.15. The inputs are taken as the decimals they print as, never float results.
 */
export function exactRound2(nums: number[], dens: number[] = []): number {
  return Number(exactRoundedCents(nums, dens)) / 100;
}

// The exact ratio product(nums) / product(dens), as [numerator, denominator].
function exactRatio(nums: number[], dens: number[] = []): [bigint, bigint] {
  let p = 1n;
  let q = 1n;
  for (const n of nums) { const [a, b] = decimalOf(n); p *= a; q *= b; }
  for (const d of dens) { const [a, b] = decimalOf(d); p *= b; q *= a; }
  return [p, q];
}

function exactRoundedCents(nums: number[], dens: number[] = []): bigint {
  return roundedCents(...exactRatio(nums, dens));
}

// p / q dollars to whole cents, half away from zero; 0 for a zero denominator.
function roundedCents(dollars: bigint, denominator: bigint): bigint {
  let p = dollars * 100n;
  let q = denominator;
  if (q === 0n) return 0n;
  const negative = (p < 0n) !== (q < 0n);
  if (p < 0n) p = -p;
  if (q < 0n) q = -q;
  const cents = p / q + (2n * (p % q) >= q ? 1n : 0n);
  return (negative ? -1n : 1n) * cents;
}

/**
 * A pass's selling $/acre: every line's exact price × rate (in stock units) per acre, summed exactly and
 * rounded once (Mason, 2026-12-14: $/acre comes from the rate, never the quantity bought). Null when any
 * line has no product or no usable rate, so the pass shows as incomplete. A unit with stray spaces is
 * not usable here: the rate x acres line math reads it untrimmed, so the two would disagree (Astra).
 */
export function exactRatePerAcreSum(
  lines: { item: RateOfLine & Pick<CalcItem, 'price_per_unit'>; product: Product | undefined }[],
  conversions: UnitConversion[],
): number | null {
  let p = 0n;
  let q = 1n;
  for (const { item, product } of lines) {
    const rate = item.actual_rate || 0;
    if (!product || !(rate > 0) || !Number.isFinite(rate) || !Number.isFinite(item.price_per_unit)) return null;
    if ([rateUnitOf(item.rate_unit, product), stockUnitOf(product)].some((u) => u != null && u !== u.trim())) return null;
    const f = knownRateFactors(item.rate_unit, product, conversions);
    if (!f) return null;
    // A price saved per an older stock unit is not a price per today's: no figure, never a wrong one (Sol, #4130).
    // A label that is no unit, like "2.5 gal", says nothing about that and is left alone.
    const saved = item.unit_size ? knownRateFactors(item.unit_size, product, conversions) : null;
    if (saved && saved.rateOz !== saved.invOz) return null;
    const [a, b] = exactRatio([item.price_per_unit, rate, f.rateOz], [f.invOz]);
    p = p * b + a * q;
    q *= b;
  }
  return Number(roundedCents(p, q)) / 100;
}

/**
 * A quote line's quantity and money, figured as save_quote figures them (S09): the quantity is
 * settled to 0.01 first, then price × quantity and cost × quantity are each rounded to the cent.
 * Figuring the total from the unsettled quantity showed $513.32 on screen and on the PDF for a
 * line the database stores and bills at $513.36 (3.68 gal × $139.50). The quantity is passed as
 * its factors (`unitNums` / `unitDens`) so it is settled from the exact inputs, as the database does.
 */
export function billedLine(pricePerUnit: number, cost: number, unitNums: number[], unitDens: number[] = []) {
  const units = exactRound2(unitNums, unitDens);
  return { units, ...pricedLine(pricePerUnit, cost, units) };
}

/**
 * An order line's money for a quantity taken as entered, as the order functions store it:
 * ROUND(quantity × price, 2), profit = that minus ROUND(quantity × cost, 2), margin to 0.01%.
 */
export function pricedLine(pricePerUnit: number, cost: number, quantity: number) {
  const totalPrice = exactRound2([pricePerUnit, quantity]);
  const profit = Math.round((totalPrice - exactRound2([cost, quantity])) * 100) / 100;
  const netMargin = totalPrice > 0 ? exactRound2([profit, 100], [totalPrice]) : 0;
  return { totalPrice, profit, netMargin };
}

/**
 * Re-price one quote line. `basis` is the price and cost the line is figured at when the screen
 * knows better than today's tier price and cost (a manual price, a locked sent price, the
 * quote-time cost); without it, today's tier price and cost.
 */
export function recalcItem<T extends CalcItem>(
  item: T,
  product: Product,
  tierNum: number,
  conversions: UnitConversion[],
  basis?: { pricePerUnit: number; cost: number },
): T {
  const pricePerUnit = basis?.pricePerUnit ?? getQuoteTierPrice(product, tierNum);
  const cost = basis?.cost ?? (product.current_cost || 0);
  const mode = item.calc_mode || 'rate_acres';
  // Stock unit: inventory_unit, falling back to unit_size for liquid/dry only
  const inventoryUnitFactorOz = getConversionFactor(stockUnitOf(product), conversions);
  // The price is always per the stock unit the quantity is counted in, so that is the unit it prints, also on
  // a line saved with none (#3582; Mason 2026-12-14: fill it in).
  const priceUnit = 'price_unit' in item ? { price_unit: stockUnitOf(product) } : {};

  if (mode === 'units_direct') {
    // User entered total_units_needed directly — skip rate×acres computation
    const enteredUnits = item.total_units_needed || 0;
    const billed = billedLine(pricePerUnit, cost, [enteredUnits]);

    // Per acre always comes from the rate, never quantity ÷ acres: buying 50 gal when 47.9 is
    // needed must not raise the grower's $/acre. No rate: blank (Mason, 2026-12-14).
    return {
      ...item,
      ...priceUnit,
      price_per_unit: pricePerUnit,
      current_cost: cost,
      ...ratePerAcre(item, pricePerUnit, product, conversions),
      total_units_needed: billed.units,
      total_price: billed.totalPrice,
      profit: billed.profit,
      net_margin: billed.netMargin,
    };
  }

  // Default: rate_acres mode — compute units from rate × acres
  const actualRate = item.actual_rate || 0;
  const acres = item.acres || 0;

  const rateUnitFactorOz = getConversionFactor(rateUnitOf(item.rate_unit, product), conversions);
  const billed = inventoryUnitFactorOz > 0
    ? billedLine(pricePerUnit, cost, [acres, actualRate, rateUnitFactorOz], [inventoryUnitFactorOz])
    : billedLine(pricePerUnit, cost, [0]);

  return {
    ...item,
    ...priceUnit,
    price_per_unit: pricePerUnit,
    current_cost: cost,
    oz_per_acre: exactRound2([actualRate, rateUnitFactorOz]),
    price_per_acre: inventoryUnitFactorOz > 0
      ? exactRound2([pricePerUnit, actualRate, rateUnitFactorOz], [inventoryUnitFactorOz])
      : 0,
    total_units_needed: billed.units,
    total_price: billed.totalPrice,
    profit: billed.profit,
    net_margin: billed.netMargin, // stored as percentage
  };
}

/**
 * A product's CATALOG price PER ACRE at a tier — the cost/acre if applied at its
 * OWN standard rate_per_acre. Computed the SAME way recalcItem prices a line's
 * per-acre (tierPrice × rateInOz / inventoryUnitFactorOz), so the value shown in
 * the product picker equals the line's $/acre once the product is added at its
 * default rate. Reference-only, for comparing products by cost-per-acre (P2-5).
 *
 * Deliberately recomputes rather than reading products.tierN_price_per_acre.
 * Those stored columns are now maintained CORRECTLY (unit-fixed 2026-07-03,
 * migration 20260702190000 — same formula as here), but we recompute live so the
 * picker always reflects the VIEWING customer's tier and can never lag a save.
 * (Before that fix they used a unit-inconsistent formula — rate in oz over
 * container_size in gal — and were wildly wrong: ~43% over $500/acre, up to $16k.)
 *
 * Returns null when the product has no positive rate_per_acre, or the inventory
 * unit doesn't convert (factor 0) — never a fabricated number.
 */
export function catalogPricePerAcre(
  product: Product,
  tierNum: number,
  conversions: UnitConversion[]
): number | null {
  const rate = product.rate_per_acre;
  if (rate == null || !Number.isFinite(rate) || rate <= 0) return null;
  const inventoryUnitFactorOz = getConversionFactor(stockUnitOf(product), conversions);
  if (!(inventoryUnitFactorOz > 0)) return null;
  const rateInOz = rate * getConversionFactor(rateUnitOf(product.rate_unit, product), conversions);
  const perAcre = getQuoteTierPrice(product, tierNum) * (rateInOz / inventoryUnitFactorOz);
  return Math.round(perAcre * 100) / 100;
}

/** Compute quote-level totals from items */
export function computeQuoteTotals(items: CalcItem[]): {
  totalPrice: number;
  totalCost: number;
  totalProfit: number;
  totalMarginPct: number;
} {
  let totalPriceCents = 0n;
  let totalCostCents = 0n;
  for (const item of items) {
    totalPriceCents += exactRoundedCents([item.total_price || 0]);
    totalCostCents += exactRoundedCents([item.current_cost || 0, item.total_units_needed || 0]);
  }
  const totalPrice = Number(totalPriceCents) / 100;
  const totalCost = Number(totalCostCents) / 100;
  const totalProfit = Number(totalPriceCents - totalCostCents) / 100;
  return {
    totalPrice,
    totalCost,
    totalProfit,
    totalMarginPct: totalPrice > 0 ? exactRound2([totalProfit, 100], [totalPrice]) : 0,
  };
}

/** Mirror the database commission-split contract for immediate UI feedback. */
export function validateCommissionSplits(
  splits: Array<{ recipient: string; recipient_user_id?: string | null; percentage: number }>
): string | null {
  if (splits.length === 0) return null;

  const seenRecipients = new Set<string>();
  let sum = 0;
  for (const split of splits) {
    const recipient = split.recipient.trim();
    if (!recipient) return 'Every commission split needs a recipient';

    const recipientKey = recipient.toLowerCase();
    if (seenRecipients.has(recipientKey)) {
      return `Commission recipient "${recipient}" is listed more than once`;
    }
    seenRecipients.add(recipientKey);

    if (!Number.isFinite(split.percentage) || split.percentage <= 0 || split.percentage > 100) {
      return `Commission percentage for "${recipient}" must be greater than 0 and no more than 100`;
    }
    sum += split.percentage;
  }

  if (Math.abs(sum - 100) > 0.01) {
    return `Commission splits sum to ${sum.toFixed(2)}%, expected 100%`;
  }
  return null;
}

/**
 * Convert total applied quantity to gallons (liquid) or pounds (dry).
 * Liquid: OZ→GL (/128), PT→GL (/8), QT→GL (/4), GL stays.
 * Dry:    OZ→LB (/16), LB stays.
 * Seed/each: no weight or volume equivalent.
 */
export function convertToGlLb(
  totalApplied: number,
  unit: string | null | undefined,
  productForm: 'liquid' | 'dry' | string,
): { value: number; unit: string } | null {
  if (productForm === 'seed' || productForm === 'each') return null;
  const u = (unit || 'OZ').toUpperCase();

  if (productForm === 'dry') {
    if (u === 'OZ') return { value: totalApplied / 16, unit: 'LB' };
    if (u === 'LB') return { value: totalApplied, unit: 'LB' };
    // Unknown dry unit — assume already in LB
    return { value: totalApplied, unit: 'LB' };
  }
  // Liquid
  if (u === 'OZ') return { value: totalApplied / 128, unit: 'GL' };
  if (u === 'PT') return { value: totalApplied / 8, unit: 'GL' };
  if (u === 'QT') return { value: totalApplied / 4, unit: 'GL' };
  if (u === 'GL') return { value: totalApplied, unit: 'GL' };
  // Unknown liquid unit — default to OZ→GL
  return { value: totalApplied / 128, unit: 'GL' };
}
