import { describe, it, expect } from 'vitest';
import {
  acresForUnits,
  unitsForAcres,
  sellsWholeItems,
  savedPriceUnit,
  pdfLineRate,
  getTierPrice,
  getQuoteTierPrice,
  isTierPriceMissing,
  getConversionFactor,
  recalcItem,
  billedLine,
  pricedLine,
  exactRound2,
  catalogPricePerAcre,
  computeQuoteTotals,
  validateCommissionSplits,
  convertToGlLb,
  type CalcItem,
  type CalcMode,
} from './quoteCalc';
import type { Product, UnitConversion } from '../types';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeProduct(overrides?: Partial<Product>): Product {
  return {
    id: 'prod-1',
    product_name: 'Test Product',
    sku: null,
    category: null,
    use_timings: [],
    vendor: null,
    manufacturer: null,
    container_size: null,
    unit_size: null,
    epa_registration: null,
    is_rup: false,
    signal_word: null,
    rei_hours: null,
    phi_days: null,
    product_form: 'liquid',
    inventory_unit: 'Gallon',
    container_unit: null,
    container_type: null,
    current_cost: 10,
    cost_updated_date: null,
    tier1_price: 20,
    tier1_margin: null,
    tier1_gross_margin: null,
    tier2_price: 18,
    tier2_margin: null,
    tier2_gross_margin: null,
    tier3_price: 15,
    tier3_margin: null,
    tier3_gross_margin: null,
    tier1_price_per_acre: null,
    tier2_price_per_acre: null,
    tier3_price_per_acre: null,
    suggested_rate: null,
    rate_per_acre: null,
    rate_unit: null,
    max_label_rate: null,
    max_label_rate_unit: null,
    notes: null,
    quoting_notes: null,
    is_active: true,
    created_at: '',
    internal_notes: null,
    updated_at: '',
    ...overrides,
    pricing_version: overrides?.pricing_version ?? 1,
  };
}

function makeItem(overrides?: Partial<CalcItem>): CalcItem {
  return {
    product_id: 'prod-1',
    actual_rate: 32,
    rate_unit: 'fl oz',
    acres: 100,
    price_per_unit: 0,
    current_cost: 0,
    oz_per_acre: null,
    price_per_acre: null,
    total_units_needed: null,
    total_price: 0,
    profit: 0,
    net_margin: 0,
    suggested_rate: null,
    unit_size: null,
    notes: null,
    sort_order: 1,
    ...overrides,
  };
}

const conversions: UnitConversion[] = [
  { id: '1', unit: 'fl oz', factor_oz: 1, unit_type: 'liquid', notes: null },
  { id: '2', unit: 'Pint', factor_oz: 16, unit_type: 'liquid', notes: null },
  { id: '3', unit: 'Quart', factor_oz: 32, unit_type: 'liquid', notes: null },
  { id: '4', unit: 'Gallon', factor_oz: 128, unit_type: 'liquid', notes: null },
  { id: '5', unit: 'Lb', factor_oz: 16, unit_type: 'dry', notes: null },
  { id: '6', unit: 'Oz', factor_oz: 1, unit_type: 'dry', notes: null },
];

// ---------------------------------------------------------------------------
// getTierPrice
// ---------------------------------------------------------------------------

describe('getTierPrice', () => {
  const product = makeProduct({
    tier1_price: 20,
    tier2_price: 18,
    tier3_price: 15,
  });

  it('returns tier 1 price', () => {
    expect(getTierPrice(product, 1)).toBe(20);
  });

  it('returns tier 2 price', () => {
    expect(getTierPrice(product, 2)).toBe(18);
  });

  it('returns tier 3 price for tier 3', () => {
    expect(getTierPrice(product, 3)).toBe(15);
  });

  it('falls back to tier 3 for unknown tier numbers', () => {
    expect(getTierPrice(product, 99)).toBe(15);
  });

  it('returns 0 when tier price is null', () => {
    const p = makeProduct({ tier1_price: null });
    expect(getTierPrice(p, 1)).toBe(0);
  });
});

describe('getQuoteTierPrice', () => {
  it('keeps a stated $0 tier-2/3 price instead of falling back to tier 1', () => {
    const p = makeProduct({ tier1_price: 20, tier2_price: 0, tier3_price: 0 });
    expect(getQuoteTierPrice(p, 2)).toBe(0);
    expect(getQuoteTierPrice(p, 3)).toBe(0);
  });

  it('falls back to tier 1 only when the tier price is missing', () => {
    const p = makeProduct({ tier1_price: 20, tier2_price: null, tier3_price: null });
    expect(getQuoteTierPrice(p, 2)).toBe(20);
    expect(getQuoteTierPrice(p, 3)).toBe(20);
  });

  it('returns 0 when the product has no price at all', () => {
    const p = makeProduct({ tier1_price: null, tier2_price: null });
    expect(getQuoteTierPrice(p, 2)).toBe(0);
    expect(getQuoteTierPrice(p, 1)).toBe(0);
  });

  it('reads tier 3 for an unknown tier number, as save_quote does', () => {
    const p = makeProduct({ tier1_price: 20, tier2_price: 18, tier3_price: 0 });
    expect(getQuoteTierPrice(p, 99)).toBe(0);
  });

  it('leaves invoices on getTierPrice, which still treats a $0 tier price as missing', () => {
    const p = makeProduct({ tier1_price: 20, tier2_price: 0 });
    expect(getTierPrice(p, 2)).toBe(20);
    expect(getQuoteTierPrice(p, 2)).toBe(0);
  });

  it('prices a quote line at $0 for a tier-2 customer on a stated $0 tier-2 price', () => {
    const p = makeProduct({ tier1_price: 20, tier2_price: 0 });
    const item = recalcItem(makeItem({ product_id: p.id, acres: 10, actual_rate: 1 }), p, 2, []);
    expect(item.price_per_unit).toBe(0);
    expect(item.total_price).toBe(0);
  });
});

describe('isTierPriceMissing', () => {
  it('treats a stated $0 as a price, as the sale-line trigger does', () => {
    expect(isTierPriceMissing(makeProduct({ tier1_price: null, tier2_price: 0 }), 2)).toBe(false);
    expect(isTierPriceMissing(makeProduct({ tier1_price: 0, tier2_price: null }), 2)).toBe(false);
  });

  it('is missing only when neither the tier nor tier 1 states a price', () => {
    expect(isTierPriceMissing(makeProduct({ tier1_price: 20, tier3_price: null }), 3)).toBe(false);
    expect(isTierPriceMissing(makeProduct({ tier1_price: null, tier2_price: 18 }), 1)).toBe(true);
    expect(isTierPriceMissing(makeProduct({ tier1_price: null, tier2_price: null, tier3_price: null }), 3)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// getConversionFactor
// ---------------------------------------------------------------------------

describe('getConversionFactor', () => {
  it('returns correct factor for fl oz', () => {
    expect(getConversionFactor('fl oz', conversions)).toBe(1);
  });

  it('returns correct factor for Gallon', () => {
    expect(getConversionFactor('Gallon', conversions)).toBe(128);
  });

  it('is case-insensitive', () => {
    expect(getConversionFactor('gallon', conversions)).toBe(128);
    expect(getConversionFactor('GALLON', conversions)).toBe(128);
  });

  it('returns 1 for null unit', () => {
    expect(getConversionFactor(null, conversions)).toBe(1);
  });

  it('returns 1 for unknown unit', () => {
    expect(getConversionFactor('Bushel', conversions)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// recalcItem — core pricing logic
// ---------------------------------------------------------------------------

describe('pdfLineRate (Sol, v0.5.0 release review)', () => {
  const line = { product: null, rate_unit: 'fl oz', actual_rate: 8, acres: null, price_per_unit: 16 };
  it('keeps a stale saved 0 $/acre off a priced hand-typed line', () => {
    expect(pdfLineRate({ ...line, calc_mode: 'units_direct', price_per_acre: 0 }).price_per_acre).toBeUndefined();
  });
  it('prints a hand-typed line $/acre from its rate, and a real $0.00 on a free product', () => {
    expect(pdfLineRate({ ...line, calc_mode: 'units_direct', price_per_acre: 1 }).price_per_acre).toBe(1);
    expect(pdfLineRate({ ...line, calc_mode: 'units_direct', price_per_acre: 0, price_per_unit: 0 }).price_per_acre).toBe(0);
    // A tiny rate that rounds to $0.00 is rate-figured (it has oz/acre), so it prints.
    expect(pdfLineRate({ ...line, calc_mode: 'units_direct', actual_rate: 0.1, oz_per_acre: 0.1, price_per_acre: 0 }).price_per_acre).toBe(0);
  });
  it('needs a rate on a hand-typed line and acres on a rate x acres line', () => {
    expect(pdfLineRate({ ...line, calc_mode: 'units_direct', actual_rate: 0, price_per_acre: 1 }).price_per_acre).toBeUndefined();
    expect(pdfLineRate({ ...line, calc_mode: 'rate_acres', price_per_acre: 1 }).price_per_acre).toBeUndefined();
    expect(pdfLineRate({ ...line, calc_mode: 'rate_acres', acres: 10, price_per_acre: 0 }).price_per_acre).toBe(0);
  });
});

describe('savedPriceUnit (#3582)', () => {
  const product = makeProduct({ inventory_unit: 'Gallon' });
  it('corrects a stated unit to the unit the saved quantity was counted in', () => {
    expect(savedPriceUnit({ price_unit: 'Quart', unit_size: 'Gallon', product })).toBe('Gallon');
    expect(savedPriceUnit({ price_unit: 'Quart', unit_size: null, product })).toBe('Gallon');
  });
  it('keeps the quoted quantity unit when the catalog unit changed since', () => {
    expect(savedPriceUnit({ price_unit: 'Gallon', unit_size: 'Gallon', product: makeProduct({ inventory_unit: 'Quart' }) })).toBe('Gallon');
  });
  it('fills in the unit for a line saved with none (Mason 2026-12-14)', () => {
    expect(savedPriceUnit({ price_unit: null, unit_size: 'Gallon', product })).toBe('Gallon');
    expect(savedPriceUnit({ price_unit: null, unit_size: null, product })).toBe('Gallon');
  });
});

describe('recalcItem', () => {
  it('prices per the unit it prints: a "/ Quart" pick on a 10-gallon line cannot save $100 for $10/qt (#3582)', () => {
    const product = makeProduct({ tier1_price: 10, current_cost: 5, inventory_unit: 'Gallon' });
    const line = { ...makeItem({ calc_mode: 'units_direct', total_units_needed: 10 }), price_unit: 'Quart' };
    const result = recalcItem(line, product, 1, conversions);
    // What the customer reads: price per printed unit × the quantity counted in that unit.
    const perPrinted = 128 / getConversionFactor(result.price_unit, conversions);
    expect(result.price_per_unit * (result.total_units_needed ?? 0) * perPrinted).toBe(result.total_price);
    expect(result.price_unit).toBe('Gallon');
    expect(result.total_price).toBe(100);
  });
  it('labels a rate-figured line in its stock unit too, keeping the exact total (#3582)', () => {
    const product = makeProduct({ tier1_price: 139.5, current_cost: 5, inventory_unit: 'Gallon' });
    const line = { ...makeItem({ actual_rate: 3.68, rate_unit: 'Gallon', acres: 1 }), price_unit: 'Quart' };
    const result = recalcItem(line, product, 1, conversions);
    expect(result.price_unit).toBe('Gallon');
    expect(result.total_units_needed).toBe(3.68);
    expect(result.total_price).toBe(513.36);
  });
  it('fills in the stock unit on a line saved with none, and adds no field to a line without one', () => {
    const result = recalcItem(makeItem({ calc_mode: 'units_direct', total_units_needed: 1 }), makeProduct(), 1, conversions);
    expect('price_unit' in result).toBe(false);
    const imported = recalcItem({ ...makeItem({ calc_mode: 'units_direct', total_units_needed: 1 }), price_unit: null }, makeProduct({ inventory_unit: 'Gallon' }), 1, conversions);
    expect(imported.price_unit).toBe('Gallon');
  });
  it('figures a line at a price and cost the screen supplies (a manual or locked price, the quoted cost)', () => {
    const product = makeProduct({ tier1_price: 20, current_cost: 10, inventory_unit: 'Gallon' });
    const result = recalcItem(makeItem({ actual_rate: 32, rate_unit: 'fl oz', acres: 100 }), product, 1, conversions, { pricePerUnit: 30, cost: 12 });
    expect(result.price_per_unit).toBe(30);
    expect(result.current_cost).toBe(12);
    expect(result.total_units_needed).toBe(25);
    expect(result.total_price).toBe(750);
    expect(result.profit).toBe(450);
  });
  it('prices a seed line with a blank rate unit per stock Lb', () => {
    const product = makeProduct({ product_form: 'seed', inventory_unit: 'Lb', unit_size: 'Ea', tier1_price: 12.5, rate_per_acre: 2, rate_unit: '' });
    const result = recalcItem(makeItem({ actual_rate: 2, rate_unit: '', acres: 10 }), product, 1, conversions);
    expect(result.total_units_needed).toBe(20);
    expect(result.price_per_acre).toBe(25);
    expect(result.total_price).toBe(250);
    expect(catalogPricePerAcre(product, 1, conversions)).toBe(25);
  });
  it('calculates correctly for liquid product: 32 fl oz/acre on 100 acres at $20/gal', () => {
    const product = makeProduct({
      tier1_price: 20,
      current_cost: 10,
      inventory_unit: 'Gallon',
    });
    const item = makeItem({
      actual_rate: 32,
      rate_unit: 'fl oz',
      acres: 100,
    });

    const result = recalcItem(item, product, 1, conversions);

    // 32 fl oz × 1 = 32 oz/acre
    expect(result.oz_per_acre).toBe(32);
    // 100 acres × 32 oz / 128 oz per gallon = 25 gallons
    expect(result.total_units_needed).toBe(25);
    // 25 gal × $20/gal = $500
    expect(result.total_price).toBe(500);
    // (20 - 10) × 25 = $250
    expect(result.profit).toBe(250);
    // 250/500 = 50%
    expect(result.net_margin).toBe(50);
  });

  it('calculates correctly for 1 quart/acre on 200 acres at $18/gal (tier 2)', () => {
    const product = makeProduct({
      tier2_price: 18,
      current_cost: 8,
      inventory_unit: 'Gallon',
    });
    const item = makeItem({
      actual_rate: 1,
      rate_unit: 'Quart',
      acres: 200,
    });

    const result = recalcItem(item, product, 2, conversions);

    // 1 Qt × 32 oz/Qt = 32 oz/acre
    expect(result.oz_per_acre).toBe(32);
    // 200 × 32 / 128 = 50 gal
    expect(result.total_units_needed).toBe(50);
    // 50 × 18 = 900
    expect(result.total_price).toBe(900);
    // (18 - 8) × 50 = 500
    expect(result.profit).toBe(500);
    // 500/900 = 55.56%
    expect(result.net_margin).toBeCloseTo(55.56, 1);
  });

  it('calculates correctly for dry product: 2 Lb/acre on 500 acres at $15/Lb', () => {
    const product = makeProduct({
      tier3_price: 15,
      current_cost: 6,
      inventory_unit: 'Lb',
      product_form: 'dry',
    });
    const item = makeItem({
      actual_rate: 2,
      rate_unit: 'Lb',
      acres: 500,
    });

    const result = recalcItem(item, product, 3, conversions);

    // 2 Lb × 16 oz = 32 oz/acre
    expect(result.oz_per_acre).toBe(32);
    // 500 × 32 / 16 oz-per-lb = 1000 Lb
    expect(result.total_units_needed).toBe(1000);
    // 1000 × 15 = 15000
    expect(result.total_price).toBe(15000);
    // (15 - 6) × 1000 = 9000
    expect(result.profit).toBe(9000);
    // 9000/15000 = 60%
    expect(result.net_margin).toBe(60);
  });

  it('returns 0s when actual_rate is 0', () => {
    const product = makeProduct();
    const item = makeItem({ actual_rate: 0 });
    const result = recalcItem(item, product, 1, conversions);

    expect(result.oz_per_acre).toBe(0);
    expect(result.total_units_needed).toBe(0);
    expect(result.total_price).toBe(0);
    expect(result.profit).toBe(0);
    expect(result.net_margin).toBe(0);
  });

  it('returns 0s when acres is 0', () => {
    const product = makeProduct();
    const item = makeItem({ acres: 0 });
    const result = recalcItem(item, product, 1, conversions);

    expect(result.total_units_needed).toBe(0);
    expect(result.total_price).toBe(0);
    expect(result.profit).toBe(0);
    expect(result.net_margin).toBe(0);
  });

  it('returns 0s when acres is null', () => {
    const product = makeProduct();
    const item = makeItem({ acres: null });
    const result = recalcItem(item, product, 1, conversions);

    expect(result.total_units_needed).toBe(0);
    expect(result.total_price).toBe(0);
  });

  it('handles null rate_unit (defaults factor to 1)', () => {
    const product = makeProduct({ inventory_unit: 'Gallon' });
    const item = makeItem({
      actual_rate: 128,
      rate_unit: null,
      acres: 10,
    });
    const result = recalcItem(item, product, 1, conversions);

    // 128 × 1 (null→1) = 128 oz/acre
    // 10 × 128 / 128 = 10 gal
    expect(result.total_units_needed).toBe(10);
  });

  it('handles product with zero cost (100% margin)', () => {
    const product = makeProduct({ current_cost: 0, tier1_price: 20, inventory_unit: 'Gallon' });
    const item = makeItem({ actual_rate: 128, rate_unit: 'fl oz', acres: 10 });
    const result = recalcItem(item, product, 1, conversions);

    // 10 gal × $20 = $200
    expect(result.total_price).toBe(200);
    // (20 - 0) × 10 = $200 profit
    expect(result.profit).toBe(200);
    // 200/200 = 100%
    expect(result.net_margin).toBe(100);
  });

  it('handles negative margin (cost > price)', () => {
    const product = makeProduct({ current_cost: 25, tier1_price: 20, inventory_unit: 'Gallon' });
    const item = makeItem({ actual_rate: 128, rate_unit: 'fl oz', acres: 10 });
    const result = recalcItem(item, product, 1, conversions);

    // 10 gal × $20 = $200 revenue
    expect(result.total_price).toBe(200);
    // (20 - 25) × 10 = -$50 (loss)
    expect(result.profit).toBe(-50);
    // -50/200 = -25%
    expect(result.net_margin).toBe(-25);
  });

  it('handles 1 pint/acre correctly (16 oz)', () => {
    const product = makeProduct({ inventory_unit: 'Gallon', tier1_price: 40, current_cost: 20 });
    const item = makeItem({ actual_rate: 1, rate_unit: 'Pint', acres: 80 });
    const result = recalcItem(item, product, 1, conversions);

    // 1 pint = 16 oz/acre
    expect(result.oz_per_acre).toBe(16);
    // 80 × 16 / 128 = 10 gal
    expect(result.total_units_needed).toBe(10);
    // 10 × 40 = $400
    expect(result.total_price).toBe(400);
  });

  // ── Regression: 24D Ester bug report (quote 2026-0271) ─────────────
  // Bug: price/acre showed $464 when it should be ~$3.26. Root cause was
  // rate_unit not auto-populating from product, so user entering "16" with
  // wrong rate_unit caused massive overcalculation.
  it('REGRESSION: 24D Ester — 16 fl oz/acre on 500 acres at $26.10/gal', () => {
    const product = makeProduct({
      product_name: '24D Ester',
      inventory_unit: 'Gallon',
      tier1_price: 26.10,
      current_cost: 26.10, // at-cost example
      product_form: 'liquid',
      rate_per_acre: 16,
      rate_unit: 'fl oz',
    });
    const item = makeItem({
      actual_rate: 16,
      rate_unit: 'fl oz',
      acres: 500,
    });

    const result = recalcItem(item, product, 1, conversions);

    // 16 fl oz × 1 = 16 oz/acre
    expect(result.oz_per_acre).toBe(16);
    // 500 × 16 / 128 = 62.5 gallons
    expect(result.total_units_needed).toBe(62.5);
    // $26.10 × (16/128) = $3.26/acre
    expect(result.price_per_acre).toBeCloseTo(3.26, 1);
    // $26.10 × 62.5 = $1,631.25
    expect(result.total_price).toBe(1631.25);
    // Price per acre should NOT be anywhere near $464
    expect(result.price_per_acre).toBeLessThan(5);
  });

  it('REGRESSION: detects wrong rate_unit mismatch (16 entered but unit is Pint not fl oz)', () => {
    // This is the ACTUAL bug scenario — user types "16" meaning oz but rate_unit is "Pint"
    const product = makeProduct({
      inventory_unit: 'Gallon',
      tier1_price: 26.10,
      current_cost: 26.10,
    });
    const item = makeItem({
      actual_rate: 16,
      rate_unit: 'Pint', // WRONG — user meant fl oz
      acres: 500,
    });

    const result = recalcItem(item, product, 1, conversions);

    // 16 Pint × 16 oz/Pint = 256 oz/acre — MUCH too high
    expect(result.oz_per_acre).toBe(256);
    // This would produce 1000 gallons and $26,100 — way too expensive
    expect(result.total_units_needed).toBe(1000);
    expect(result.total_price).toBe(26100);
    // price_per_acre = $26.10 × (256/128) = $52.20 — clearly wrong for 24D
    expect(result.price_per_acre).toBeCloseTo(52.2, 1);
  });

  // ── units_direct mode ───────────────────────────────────────────────
  it('units_direct: calculates price from total_units_needed directly', () => {
    const product = makeProduct({ tier1_price: 20, current_cost: 10, inventory_unit: 'Gallon' });
    const item = makeItem({
      calc_mode: 'units_direct' as CalcMode,
      total_units_needed: 25,
      actual_rate: null,
      rate_unit: null,
      acres: null,
    });
    const result = recalcItem(item, product, 1, conversions);

    expect(result.total_units_needed).toBe(25);
    expect(result.total_price).toBe(500);  // 25 × $20
    expect(result.profit).toBe(250);       // 25 × ($20 - $10)
    expect(result.net_margin).toBe(50);    // 250/500 = 50%
  });

  it('units_direct: $/acre comes from the rate, never quantity ÷ acres (Mason 2026-12-14)', () => {
    // 47.9 gal needed (0.3 gal/ac × 159.67 ac), 50 gal bought in 2.5s: $/acre stays rate × price.
    const product = makeProduct({ tier1_price: 20, current_cost: 10, inventory_unit: 'Gallon' });
    const item = makeItem({
      calc_mode: 'units_direct' as CalcMode,
      total_units_needed: 50,
      acres: 159.67,
      actual_rate: 0.3,
      rate_unit: 'Gallon',
    });
    const result = recalcItem(item, product, 1, conversions);

    expect(result.oz_per_acre).toBe(38.4);      // 0.3 gal × 128
    expect(result.price_per_acre).toBe(6);      // $20 × 0.3 gal
    expect(result.total_units_needed).toBe(50); // the typed quantity stays
    expect(result.total_price).toBe(1000);
  });

  it.each([null, NaN, Infinity, -Infinity, 0, -1])('units_direct: rate %s leaves oz/acre and $/acre blank', (actual_rate) => {
    const product = makeProduct({ tier1_price: 20, current_cost: 10, inventory_unit: 'Gallon' });
    const item = makeItem({ calc_mode: 'units_direct' as CalcMode, total_units_needed: 2.5, acres: 1, actual_rate, rate_unit: 'fl oz' });
    const result = recalcItem(item, product, 1, conversions);
    expect(result.oz_per_acre).toBeNull();
    expect(result.price_per_acre).toBeNull();
    expect(result.total_price).toBe(50);
  });

  it('units_direct: a blank or unknown rate unit leaves $/acre and acres blank, never factor 1 (Luna)', () => {
    const product = makeProduct({ tier1_price: 20, current_cost: 10, inventory_unit: 'Gallon' });
    for (const rate_unit of [null, '', 'Bushel']) {
      const item = makeItem({ calc_mode: 'units_direct' as CalcMode, total_units_needed: 50, acres: 1, actual_rate: 0.3, rate_unit });
      const result = recalcItem(item, product, 1, conversions);
      expect(result.price_per_acre).toBeNull();
      expect(result.oz_per_acre).toBeNull();
      expect(acresForUnits(50, item, product, conversions)).toBeNull();
    }
  });

  it('units_direct: a liquid rate on a dry stock unit is blank, never converted (Luna round 2)', () => {
    const product = makeProduct({ tier1_price: 20, current_cost: 10, inventory_unit: 'Lb', product_form: 'dry' });
    const item = makeItem({ calc_mode: 'units_direct' as CalcMode, total_units_needed: 10, acres: 1, actual_rate: 1, rate_unit: 'Gallon' });
    expect(recalcItem(item, product, 1, conversions).price_per_acre).toBeNull();
    expect(acresForUnits(10, item, product, conversions)).toBeNull();
    expect(unitsForAcres(1, item, product, conversions)).toBeNull();
    expect(unitsForAcres(10, { actual_rate: 32, rate_unit: 'fl oz' }, makeProduct({ inventory_unit: 'Gallon' }), conversions)).toBe(2.5);
  });

  it('$/acre follows the rate and the total follows the quantity sold: 100 acres at 7 fl oz, 7.5 gal (Mason, 2026-12-16)', () => {
    const product = makeProduct({ tier1_price: 120, current_cost: 60, inventory_unit: 'Gallon' });
    const line = { acres: 100, actual_rate: 7, rate_unit: 'fl oz' };
    const typed = recalcItem(makeItem({ ...line, calc_mode: 'units_direct' as CalcMode, total_units_needed: 7.5 }), product, 1, conversions);
    const figured = recalcItem(makeItem({ ...line, calc_mode: 'rate_acres' as CalcMode }), product, 1, conversions);
    // $120 x 7/128 = $6.56 either way; $120 x 7.5 = $900.00, or x 5.47 = $656.40.
    expect([typed.price_per_acre, typed.total_units_needed, typed.total_price]).toEqual([6.56, 7.5, 900]);
    expect([figured.price_per_acre, figured.total_units_needed, figured.total_price]).toEqual([6.56, 5.47, 656.4]);
  });

  it('a quantity saved in a unit that is no longer the stock unit is never refigured (Sol round 6)', () => {
    const qt: UnitConversion = { id: 'qt-r6', unit: 'qt', factor_oz: 32, unit_type: 'liquid', notes: null };
    const gallons = makeProduct({ inventory_unit: 'Gallon' });
    const rate = { actual_rate: 1, rate_unit: 'qt' };
    // 10 quarts cover 10 acres at a quart each; read as gallons they would say 40.
    expect(acresForUnits(10, { ...rate, unit_size: 'qt' }, gallons, [...conversions, qt])).toBeNull();
    expect(unitsForAcres(10, { ...rate, unit_size: 'qt' }, gallons, [...conversions, qt])).toBeNull();
    // The same unit however it is written, or no saved unit yet, still figures.
    for (const unit_size of [' gallon ', null, undefined]) {
      expect(acresForUnits(10, { ...rate, unit_size }, gallons, [...conversions, qt])).toBe(40);
    }
  });

  it('units_direct: the same unknown unit on both sides is blank unless the line counts seed or each (Sol)', () => {
    const item = makeItem({ calc_mode: 'units_direct' as CalcMode, total_units_needed: 10, acres: 1, actual_rate: 2, rate_unit: 'Bushel' });
    const liquid = makeProduct({ tier1_price: 20, current_cost: 10, inventory_unit: 'Bushel', product_form: 'liquid' });
    expect(recalcItem(item, liquid, 1, conversions).price_per_acre).toBeNull();
    const seed = makeProduct({ tier1_price: 20, current_cost: 10, inventory_unit: 'Bushel', product_form: 'seed' });
    expect(recalcItem(item, seed, 1, conversions).price_per_acre).toBe(40);
  });

  it('units_direct: a plain oz rate on dry Lb stock is weight ounces (KI-114); no quantity gives no acres (Sol)', () => {
    const conv: UnitConversion[] = [...conversions, { id: 'oz', unit: 'oz', factor_oz: 1, unit_type: 'liquid', notes: null }];
    const product = makeProduct({ tier1_price: 16, current_cost: 8, inventory_unit: 'Lb', product_form: 'dry' });
    const item = makeItem({ calc_mode: 'units_direct' as CalcMode, total_units_needed: 10, acres: 1, actual_rate: 8, rate_unit: 'oz' });
    // 8 oz = 0.5 Lb per acre at $16/Lb = $8.00/acre; 10 Lb covers 20 acres.
    expect(recalcItem(item, product, 1, conv).price_per_acre).toBe(8);
    expect(acresForUnits(10, item, product, conv)).toBe(20);
    expect(acresForUnits(0, item, product, conv)).toBeNull();
  });

  it('sellsWholeItems: Ea and Unit stock (case and spaces ignored) take whole quantities', () => {
    expect(sellsWholeItems(makeProduct({ inventory_unit: ' ea ' }))).toBe(true);
    expect(sellsWholeItems(makeProduct({ inventory_unit: 'Unit' }))).toBe(true);
    expect(sellsWholeItems(makeProduct({ inventory_unit: 'Gallon' }))).toBe(false);
    expect(sellsWholeItems(undefined)).toBe(false);
  });

  it('acresForUnits: a typed quantity covers quantity ÷ rate acres; no rate gives null', () => {
    const product = makeProduct({ inventory_unit: 'Gallon' });
    expect(acresForUnits(50, { actual_rate: 0.3, rate_unit: 'Gallon' }, product, conversions)).toBe(166.67);
    expect(acresForUnits(2.5, { actual_rate: 32, rate_unit: 'fl oz' }, product, conversions)).toBe(10);
    expect(acresForUnits(2.5, { actual_rate: null, rate_unit: null }, product, conversions)).toBeNull();
    expect(acresForUnits(null, { actual_rate: 1, rate_unit: 'Gallon' }, product, conversions)).toBeNull();
  });

  it('units_direct: handles zero units', () => {
    const product = makeProduct({ tier1_price: 20, inventory_unit: 'Gallon' });
    const item = makeItem({
      calc_mode: 'units_direct' as CalcMode,
      total_units_needed: 0,
      actual_rate: null,
      rate_unit: null,
      acres: null,
    });
    const result = recalcItem(item, product, 1, conversions);

    expect(result.total_price).toBe(0);
    expect(result.profit).toBe(0);
    expect(result.net_margin).toBe(0);
  });

  it('units_direct: works for dry products', () => {
    const product = makeProduct({ tier1_price: 3, current_cost: 1.50, inventory_unit: 'Lb', product_form: 'dry' });
    const item = makeItem({
      calc_mode: 'units_direct' as CalcMode,
      total_units_needed: 100,
      acres: 50,
      actual_rate: null,
      rate_unit: null,
    });
    const result = recalcItem(item, product, 1, conversions);

    expect(result.total_units_needed).toBe(100);
    expect(result.total_price).toBe(300);   // 100 × $3
    expect(result.profit).toBe(150);        // 100 × ($3 - $1.50)
    expect(result.oz_per_acre).toBeNull(); // no rate
  });
});

// ---------------------------------------------------------------------------
// computeQuoteTotals
// ---------------------------------------------------------------------------

describe('computeQuoteTotals', () => {
  it('adds line-rounded cost cents, with profit and margin from those same cents', () => {
    const totals = computeQuoteTotals([
      makeItem({ total_price: 0.5, current_cost: 0.01, total_units_needed: 0.5 }),
      makeItem({ total_price: 0.5, current_cost: 0.01, total_units_needed: 0.5 }),
    ]);
    expect(totals).toEqual({ totalPrice: 1, totalCost: 0.02, totalProfit: 0.98, totalMarginPct: 98 });
  });

  it('rounds decimal cost and percentage ties like PostgreSQL numeric', () => {
    expect(computeQuoteTotals([makeItem({ total_price: 1, current_cost: 0.01, total_units_needed: 14.5 })]).totalCost).toBe(0.15);
    expect(computeQuoteTotals([makeItem({ total_price: 200, current_cost: 197.99, total_units_needed: 1 })]))
      .toEqual({ totalPrice: 200, totalCost: 197.99, totalProfit: 2.01, totalMarginPct: 1.01 });
  });

  it('computes totals across multiple items', () => {
    const items: CalcItem[] = [
      makeItem({ total_price: 500, current_cost: 10, total_units_needed: 25 }),
      makeItem({ total_price: 300, current_cost: 5, total_units_needed: 20 }),
    ];

    const totals = computeQuoteTotals(items);

    expect(totals.totalPrice).toBe(800);
    // Cost: (10×25) + (5×20) = 250 + 100 = 350
    expect(totals.totalCost).toBe(350);
    // Profit: 800 - 350 = 450
    expect(totals.totalProfit).toBe(450);
    // Margin: 450/800 = 56.25%
    expect(totals.totalMarginPct).toBe(56.25);
  });

  it('returns 0s for empty items', () => {
    const totals = computeQuoteTotals([]);
    expect(totals.totalPrice).toBe(0);
    expect(totals.totalCost).toBe(0);
    expect(totals.totalProfit).toBe(0);
    expect(totals.totalMarginPct).toBe(0);
  });

  it('handles items with zero total_units_needed', () => {
    const items: CalcItem[] = [
      makeItem({ total_price: 0, current_cost: 10, total_units_needed: 0 }),
    ];
    const totals = computeQuoteTotals(items);
    expect(totals.totalMarginPct).toBe(0);
  });

  // --- NaN guard tests (production hardening) ---

  it('handles items with undefined total_price without producing NaN', () => {
    const items: CalcItem[] = [
      makeItem({ total_price: undefined as unknown as number, current_cost: 10, total_units_needed: 5 }),
      makeItem({ total_price: 200, current_cost: 8, total_units_needed: 10 }),
    ];
    const totals = computeQuoteTotals(items);
    expect(Number.isFinite(totals.totalPrice)).toBe(true);
    expect(totals.totalPrice).toBe(200);
    expect(Number.isFinite(totals.totalCost)).toBe(true);
    expect(totals.totalCost).toBe(130); // (10*5) + (8*10)
  });

  it('handles items with undefined current_cost without producing NaN', () => {
    const items: CalcItem[] = [
      makeItem({ total_price: 100, current_cost: undefined as unknown as number, total_units_needed: 5 }),
    ];
    const totals = computeQuoteTotals(items);
    expect(Number.isFinite(totals.totalCost)).toBe(true);
    expect(totals.totalCost).toBe(0);
    expect(totals.totalPrice).toBe(100);
  });
});

// ---------------------------------------------------------------------------
// validateCommissionSplits
// ---------------------------------------------------------------------------

describe('validateCommissionSplits', () => {
  it('returns null for splits summing to 100%', () => {
    expect(
      validateCommissionSplits([
        { recipient: 'Alice', percentage: 60 },
        { recipient: 'Bob', percentage: 40 },
      ])
    ).toBeNull();
  });

  it('returns error for splits summing to < 100%', () => {
    const result = validateCommissionSplits([
      { recipient: 'Alice', percentage: 50 },
      { recipient: 'Bob', percentage: 30 },
    ]);
    expect(result).toContain('80.00%');
  });

  it('returns error for splits summing to > 100%', () => {
    const result = validateCommissionSplits([
      { recipient: 'Alice', percentage: 60 },
      { recipient: 'Bob', percentage: 50 },
    ]);
    expect(result).toContain('110.00%');
  });

  it('returns null for empty splits', () => {
    expect(validateCommissionSplits([])).toBeNull();
  });

  it('handles single 100% split', () => {
    expect(
      validateCommissionSplits([{ recipient: 'Solo', percentage: 100 }])
    ).toBeNull();
  });

  it('tolerates floating point rounding (33.33 + 33.33 + 33.34)', () => {
    expect(
      validateCommissionSplits([
        { recipient: 'A', percentage: 33.33 },
        { recipient: 'B', percentage: 33.33 },
        { recipient: 'C', percentage: 33.34 },
      ])
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// convertToGlLb
// ---------------------------------------------------------------------------

describe('convertToGlLb', () => {
  // ── Liquid conversions ───────────────────────────────────────────────

  it('converts OZ to GL for liquid (÷128)', () => {
    const result = convertToGlLb(256, 'OZ', 'liquid');
    expect(result).toEqual({ value: 2, unit: 'GL' });
  });

  it('converts PT to GL for liquid (÷8)', () => {
    const result = convertToGlLb(16, 'PT', 'liquid');
    expect(result).toEqual({ value: 2, unit: 'GL' });
  });

  it('converts QT to GL for liquid (÷4)', () => {
    const result = convertToGlLb(8, 'QT', 'liquid');
    expect(result).toEqual({ value: 2, unit: 'GL' });
  });

  it('passes through GL for liquid', () => {
    const result = convertToGlLb(5, 'GL', 'liquid');
    expect(result).toEqual({ value: 5, unit: 'GL' });
  });

  it('treats unknown liquid unit as OZ→GL', () => {
    const result = convertToGlLb(128, 'EACH', 'liquid');
    expect(result).toEqual({ value: 1, unit: 'GL' });
  });

  // ── Dry conversions ─────────────────────────────────────────────────

  it('converts OZ to LB for dry (÷16)', () => {
    const result = convertToGlLb(32, 'OZ', 'dry');
    expect(result).toEqual({ value: 2, unit: 'LB' });
  });

  it('passes through LB for dry', () => {
    const result = convertToGlLb(10, 'LB', 'dry');
    expect(result).toEqual({ value: 10, unit: 'LB' });
  });

  it('treats unknown dry unit as LB pass-through', () => {
    const result = convertToGlLb(5, 'BAG', 'dry');
    expect(result).toEqual({ value: 5, unit: 'LB' });
  });

  // ── Null / undefined / empty unit (Sprint B fix) ────────────────────

  it('defaults null unit to OZ for liquid', () => {
    const result = convertToGlLb(128, null, 'liquid');
    expect(result).toEqual({ value: 1, unit: 'GL' });
  });

  it('defaults undefined unit to OZ for liquid', () => {
    const result = convertToGlLb(128, undefined, 'liquid');
    expect(result).toEqual({ value: 1, unit: 'GL' });
  });

  it('defaults empty string unit to OZ for liquid', () => {
    const result = convertToGlLb(128, '', 'liquid');
    expect(result).toEqual({ value: 1, unit: 'GL' });
  });

  it('defaults null unit to OZ for dry', () => {
    const result = convertToGlLb(16, null, 'dry');
    expect(result).toEqual({ value: 1, unit: 'LB' });
  });

  // ── Case insensitivity ──────────────────────────────────────────────

  it('handles lowercase unit strings', () => {
    expect(convertToGlLb(4, 'qt', 'liquid')).toEqual({ value: 1, unit: 'GL' });
    expect(convertToGlLb(16, 'oz', 'seed')).toBeNull();
    expect(convertToGlLb(2, 'Ea', 'each')).toBeNull();
    expect(convertToGlLb(16, 'oz', 'dry')).toEqual({ value: 1, unit: 'LB' });
  });

  it('handles mixed-case unit strings', () => {
    expect(convertToGlLb(8, 'Pt', 'liquid')).toEqual({ value: 1, unit: 'GL' });
  });

  // ── Zero value ──────────────────────────────────────────────────────

  it('handles zero totalApplied', () => {
    expect(convertToGlLb(0, 'QT', 'liquid')).toEqual({ value: 0, unit: 'GL' });
    expect(convertToGlLb(0, 'OZ', 'dry')).toEqual({ value: 0, unit: 'LB' });
  });
});

// ---------------------------------------------------------------------------
// catalogPricePerAcre (P2-5 — product-picker per-acre reference)
// ---------------------------------------------------------------------------
describe('catalogPricePerAcre', () => {
  // 64 fl oz/acre on a per-Gallon product priced $20/gal → 0.5 gal/ac × $20 = $10/ac.
  const perAcreProduct = makeProduct({
    inventory_unit: 'Gallon', rate_per_acre: 64, rate_unit: 'fl oz',
    tier1_price: 20, tier2_price: 18, tier3_price: 15,
  });

  it('computes the per-acre from the product\'s own rate + units (with unit conversion)', () => {
    expect(catalogPricePerAcre(perAcreProduct, 1, conversions)).toBe(10);   // 20 × 64/128
    expect(catalogPricePerAcre(perAcreProduct, 3, conversions)).toBe(7.5);  // 15 × 0.5
  });

  it('MATCHES recalcItem\'s line $/acre when a line uses the product\'s default rate', () => {
    const line = recalcItem(
      { calc_mode: 'rate_acres', actual_rate: 64, rate_unit: 'fl oz', acres: 100 } as unknown as CalcItem,
      perAcreProduct, 1, conversions,
    );
    expect(catalogPricePerAcre(perAcreProduct, 1, conversions)).toBe(line.price_per_acre);
  });

  it('IGNORES the broken trigger-maintained tierN_price_per_acre columns', () => {
    const withGarbageColumn = makeProduct({
      inventory_unit: 'Gallon', rate_per_acre: 64, rate_unit: 'fl oz', tier1_price: 20,
      tier1_price_per_acre: 16373.76, // the kind of garbage the trigger stores
    });
    expect(catalogPricePerAcre(withGarbageColumn, 1, conversions)).toBe(10); // recomputed, not 16373.76
  });

  it('shows $0/acre for a stated $0 tier-2 price, and tier 1 for a blank one', () => {
    const zeroTwo = makeProduct({ inventory_unit: 'Gallon', rate_per_acre: 64, rate_unit: 'fl oz', tier1_price: 20, tier2_price: 0 });
    const blankTwo = makeProduct({ inventory_unit: 'Gallon', rate_per_acre: 64, rate_unit: 'fl oz', tier1_price: 20, tier2_price: null });
    expect(catalogPricePerAcre(zeroTwo, 2, conversions)).toBe(0);
    expect(catalogPricePerAcre(blankTwo, 2, conversions)).toBe(10);
  });

  it('returns null when the product has no positive rate_per_acre', () => {
    expect(catalogPricePerAcre(makeProduct({ rate_per_acre: null }), 1, conversions)).toBeNull();
    expect(catalogPricePerAcre(makeProduct({ rate_per_acre: 0 }), 1, conversions)).toBeNull();
  });
});

// S09: the screen must show the total the database stores and bills. save_quote settles the
// quantity to 0.01 first, then rounds price × quantity and cost × quantity to the cent.
describe('billedLine', () => {
  it('bills 3 fl oz/acre on 157 acres of a $139.50 gallon at 3.68 gal = $513.36, as the database does', () => {
    expect(billedLine(139.5, 100, [3.6796875])).toEqual({ units: 3.68, totalPrice: 513.36, profit: 145.36, netMargin: 28.32 });
  });

  it('rounds a half cent away from zero, as PostgreSQL ROUND does', () => {
    expect(billedLine(0.5, 0, [0.01]).totalPrice).toBe(0.01);
    expect(billedLine(0.25, 0, [0.1]).totalPrice).toBe(0.03);
  });

  it('settles a half-hundredth quantity up, as the database does, not down through float noise', () => {
    // 0.01 unit/acre on 14.5 acres is 0.145 units: the database bills 0.15, Math.round gave 0.14.
    expect(billedLine(1, 0, [14.5, 0.01])).toMatchObject({ units: 0.15, totalPrice: 0.15 });
    expect(billedLine(1000, 0, [14.5, 0.01]).totalPrice).toBe(150);
  });

  it('rounds a half-hundredth margin up, as the database does', () => {
    // (0.32 - 0.03) / 0.32 × 100 is exactly 90.625; floats give 90.62499999999999.
    expect(billedLine(0.32, 0.03, [1]).netMargin).toBe(90.63);
  });

  it('settles a typed quantity exactly, never nudging it onto a half', () => {
    expect(billedLine(100, 0, [1.004999999999])).toMatchObject({ units: 1, totalPrice: 100 });
  });

  it('bills nothing for no quantity', () => {
    expect(billedLine(139.5, 100, [0])).toEqual({ units: 0, totalPrice: 0, profit: 0, netMargin: 0 });
  });
});

describe('exactRound2', () => {
  it('rounds an exact quotient half away from zero, including scientific-notation inputs', () => {
    expect(exactRound2([1e-7, 1450000])).toBe(0.15);
    expect(exactRound2([1], [3])).toBe(0.33);
    expect(exactRound2([-0.29, 100], [0.32])).toBe(-90.63);
    expect(exactRound2([1], [0])).toBe(0);
  });
});

describe('recalcItem per-acre total (S09)', () => {
  it('shows the billed total for a rate × acres line', () => {
    const product = makeProduct({ tier1_price: 139.5, current_cost: 100, inventory_unit: 'Gallon', unit_size: 'Gallon' });
    const line = recalcItem({ calc_mode: 'rate_acres', actual_rate: 3, rate_unit: 'fl oz', acres: 157 } as CalcItem, product, 1, conversions);
    expect(line.total_units_needed).toBe(3.68);
    expect(line.total_price).toBe(513.36);
  });

  it('figures a units-direct $/acre from the rate, as the per-acre trigger does', () => {
    const product = makeProduct({ tier1_price: 0.5, current_cost: 0, inventory_unit: 'Gallon', unit_size: 'Gallon' });
    const line = recalcItem({ calc_mode: 'units_direct', total_units_needed: 0.01, acres: 0.01, actual_rate: 1, rate_unit: 'Gallon' } as CalcItem, product, 1, conversions);
    expect(line.price_per_acre).toBe(0.5);
    expect(line.total_price).toBe(0.01);
  });

  it('figures a rate × acres $/acre exactly: 0.145 gal/acre at $1 is $0.15, as 100 acres bill $14.50', () => {
    const product = makeProduct({ tier1_price: 1, current_cost: 0, inventory_unit: 'Gallon', unit_size: 'Gallon' });
    const line = recalcItem({ calc_mode: 'rate_acres', actual_rate: 0.145, rate_unit: 'Gallon', acres: 100 } as CalcItem, product, 1, conversions);
    expect(line.price_per_acre).toBe(0.15);
    expect(line.total_price).toBe(14.5);
  });
});

describe('pricedLine', () => {
  it('rounds an order line half a cent up from the exact decimals, as create_direct_order stores it', () => {
    // 128.13 x 32.5 = 4164.225 exactly; float math gives 4164.22 (6 of 20 such live order lines were a cent off).
    expect(pricedLine(128.13, 100, 32.5)).toEqual({ totalPrice: 4164.23, profit: 914.23, netMargin: 21.95 });
    expect(Math.round(128.13 * 32.5 * 100) / 100).toBe(4164.22);
    expect(pricedLine(10, 0, 0)).toEqual({ totalPrice: 0, profit: 0, netMargin: 0 });
  });
});
