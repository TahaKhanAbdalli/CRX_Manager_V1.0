import { describe, it, expect } from 'vitest';
import {
  parseCropPrograms,
  orderProgramsForJob,
  programItemToChemRowSeed,
  pickedProgramRate,
  firstItemMissingRate,
  type CropProgram,
  type ProgramItem,
} from './cropProgramHelpers';
import type { Product } from '../types';

const prog = (over: Partial<CropProgram>): CropProgram => ({
  id: 'p', name: 'P', description: '', crop_type: 'Corn', season: '2026',
  is_active: true, items: [], created_at: '', updated_at: '', ...over,
});

describe('parseCropPrograms', () => {
  it('parses a valid JSON array', () => {
    const v = JSON.stringify([prog({ id: 'a', name: 'A' })]);
    expect(parseCropPrograms(v).map((p) => p.id)).toEqual(['a']);
  });
  it('returns [] for null / empty / malformed / non-array', () => {
    expect(parseCropPrograms(null)).toEqual([]);
    expect(parseCropPrograms('')).toEqual([]);
    expect(parseCropPrograms('{not json')).toEqual([]);
    expect(parseCropPrograms(JSON.stringify({ foo: 1 }))).toEqual([]);
  });
});

describe('orderProgramsForJob', () => {
  const corn = prog({ id: 'corn', name: 'Corn Prog', crop_type: 'Corn' });
  const soy = prog({ id: 'soy', name: 'Soy Prog', crop_type: 'Soybeans' });
  const inactive = prog({ id: 'x', name: 'Old', crop_type: 'Corn', is_active: false });

  it('drops inactive programs', () => {
    expect(orderProgramsForJob([corn, inactive], []).map((p) => p.id)).toEqual(['corn']);
  });
  it('puts crop-matching programs first (case-insensitive), then alphabetical', () => {
    const ordered = orderProgramsForJob([soy, corn], ['corn']);
    expect(ordered.map((p) => p.id)).toEqual(['corn', 'soy']);
  });
  it('does not mutate the input array', () => {
    const input = [soy, corn];
    orderProgramsForJob(input, ['Corn']);
    expect(input.map((p) => p.id)).toEqual(['soy', 'corn']);
  });
});

describe('programItemToChemRowSeed', () => {
  const item: ProgramItem = {
    product_id: 'prod1', product_name: 'Atrazine', rate: 32, rate_unit: 'oz/acre',
    section_name: 'Pre-Emerge', notes: '',
  };
  // A per-GALLON product dosed by the OUNCE — the mismatch that would over-bill.
  const galProduct = {
    id: 'prod1', product_name: 'Atrazine', current_cost: 5, tier1_price: 10,
    tier2_price: 9, tier3_price: 8, rate_unit: 'oz/acre', unit_size: 'gal',
    product_form: 'liquid', vendor: 'Acme', rei_hours: 12, phi_days: 30,
  } as unknown as Product;

  it("maps the program's per-acre rate, defers quantity, reconciles the measure unit", () => {
    const seed = programItemToChemRowSeed(item, galProduct, 1);
    expect(seed.product_id).toBe('prod1');
    expect(seed.rate_per_acre).toBe('32');
    expect(seed.rate_unit).toBe('oz/acre'); // the program's per-acre dosing unit is preserved
    expect(seed.unit).toBe('oz');           // measure unit reconciled to the rate's base (was 'gal')
    expect(seed.quantity).toBe('0');        // re-derived from rate × acres by the caller
    expect(seed.driver).toBe('rate');
  });

  it('MONEY: reconciles per-unit cost/price when the rate unit differs from the stock unit', () => {
    // $12.80/gal ÷ 128 oz/gal = 10¢/oz exactly. So 100ac × 4oz = 400 oz × 10¢ = $40 (correct),
    // NOT 400 "gal" × $12.80 = $5,120 (the 128× over-bill Codex flagged). $5/gal cost → 3.9¢ → 4.
    const exactProduct = { ...galProduct, tier1_price: 12.8 } as Product;
    expect(programItemToChemRowSeed(item, exactProduct, 1).price_per_unit_cents).toBe('10');
    expect(programItemToChemRowSeed(item, galProduct, 1).cost_per_unit_cents).toBe('4');
    expect(programItemToChemRowSeed(item, galProduct, 1).unit).toBe('oz');
  });

  it('MONEY: leaves the price blank when the per-oz price is not whole cents', () => {
    // $10/gal is 7.8125¢/oz and $8/gal is 6.25¢/oz: a rounded 8¢ or 6¢ would bill the line wrongly.
    expect(programItemToChemRowSeed(item, galProduct, 1).price_per_unit_cents).toBe('');
    expect(programItemToChemRowSeed(item, galProduct, 3).price_per_unit_cents).toBe('');
  });

  it('MONEY: normalizes "Dry oz" so a dry per-lb product reconciles (not 16× over-billed)', () => {
    const dryItem: ProgramItem = { ...item, rate: 32, rate_unit: 'Dry oz' };
    const lbProduct = {
      id: 'p2', product_name: 'AMS', current_cost: 8, tier1_price: 16, tier2_price: 15,
      tier3_price: 14, rate_unit: 'oz', unit_size: 'lb', product_form: 'dry',
    } as unknown as Product;
    const seed = programItemToChemRowSeed(dryItem, lbProduct, 1);
    expect(seed.rate_unit).toBe('oz');            // "Dry oz" → "oz" (dry-ness from product_form)
    expect(seed.unit).toBe('oz');                 // reconciled to the rate base (was 'lb')
    expect(seed.price_per_unit_cents).toBe('100'); // $16/lb ÷ 16 oz/lb = $1.00/oz
    expect(seed.cost_per_unit_cents).toBe('50');   // $8/lb ÷ 16 = 50¢/oz
    // 100 ac × 32 oz = 3200 oz × $1.00 = $3200 = 200 lb × $16/lb (correct; not 16×).
  });

  it('MONEY: a missing tier-2/3 price falls back to tier 1, not $0', () => {
    const ozProduct = { ...galProduct, unit_size: 'oz', tier2_price: null, tier3_price: null } as unknown as Product;
    expect(programItemToChemRowSeed(item, ozProduct, 2).price_per_unit_cents).toBe('1000');
    expect(programItemToChemRowSeed(item, ozProduct, 3).price_per_unit_cents).toBe('1000');
  });

  it('MONEY: a stated zero tier price stays zero, not the tier-1 price', () => {
    const ozProduct = { ...galProduct, unit_size: 'oz', tier3_price: 0 } as unknown as Product;
    expect(programItemToChemRowSeed(item, ozProduct, 3).price_per_unit_cents).toBe('0');
  });

  it('leaves per-stock cost/price untouched when the units already match', () => {
    const ozProduct = { ...galProduct, unit_size: 'oz' } as unknown as Product;
    const seed = programItemToChemRowSeed(item, ozProduct, 1);
    expect(seed.unit).toBe('oz');
    expect(seed.cost_per_unit_cents).toBe('500');   // no conversion — common case unchanged
    expect(seed.price_per_unit_cents).toBe('1000');
  });

  it('takes vendor/REI/PHI from the live product', () => {
    const seed = programItemToChemRowSeed(item, galProduct, 1);
    expect(seed.vendor).toBe('Acme');
    expect(seed.rei_hours).toBe('12');
    expect(seed.phi_days).toBe('30');
  });

  it('MONEY: leaves the price blank for a product that states no price', () => {
    const unpriced = { ...galProduct, tier1_price: null, tier2_price: null, tier3_price: null } as unknown as Product;
    expect(programItemToChemRowSeed(item, unpriced, 2).price_per_unit_cents).toBe('');
  });

  it('is safe when the product is missing (deleted/inactive) — no price/cost, keeps rate', () => {
    const seed = programItemToChemRowSeed(item, undefined, 2);
    // No price is known: blank, so the job's save check asks for one instead of billing $0.
    expect(seed.price_per_unit_cents).toBe('');
    expect(seed.cost_per_unit_cents).toBe('0');
    expect(seed.rate_per_acre).toBe('32');
    expect(seed.rate_unit).toBe('oz/acre'); // program unit still applies
  });
});

// Regression against the EXACT live production program (app_settings.crop_programs,
// project rhyzpcqhnizqbxphqdkr, captured 2026-07-03) — proves the parse + map handle
// real data incl. a decimal rate (9.6) and a non-standard unit ("Dry oz").
describe('live production data: "2026 Wells NON-GMO"', () => {
  const LIVE = '[{"id":"37f36b07-91bc-4f4c-a577-0a64a696d79c","name":"2026 Wells NON-GMO","description":"Non-GMO Program","crop_type":"Corn","season":"2026","is_active":true,"items":[{"product_id":"53966e2b-be1a-498a-8aa2-675aedef17f1","product_name":"Gen Callisto","rate":4,"rate_unit":"oz","section_name":"Pre-Emerge","notes":""},{"product_id":"af04c5aa-f15d-4507-98e7-4b154b5a987e","product_name":"Atrazine 4L - 2.5 Gal","rate":64,"rate_unit":"oz","section_name":"Pre-Emerge","notes":""},{"product_id":"768cd6c9-70d4-40fa-bd05-c1ba68294466","product_name":"NIS 90 - 2.5 Gal","rate":9.6,"rate_unit":"oz","section_name":"Pre-Emerge","notes":""},{"product_id":"da3a29ed-2994-44b5-921d-96dca2547bce","product_name":"Ammonium Sulfate - 51# Bag","rate":32,"rate_unit":"Dry oz","section_name":"Pre-Emerge","notes":""}],"created_at":"2026-02-11T18:45:36.498Z","updated_at":"2026-02-11T18:45:36.498Z"}]';

  it('parses the live JSON and preserves each per-acre rate/unit through the mapping', () => {
    const programs = parseCropPrograms(LIVE);
    expect(programs).toHaveLength(1);
    expect(programs[0].name).toBe('2026 Wells NON-GMO');
    expect(programs[0].crop_type).toBe('Corn');
    expect(programs[0].items).toHaveLength(4);

    // Product not in the (empty) catalog here → mapper stays safe, carries rate+unit.
    const seeds = programs[0].items.map((it) => programItemToChemRowSeed(it, undefined, 1));
    expect(seeds.map((s) => s.rate_per_acre)).toEqual(['4', '64', '9.6', '32']); // decimal preserved
    // "Dry oz" (real Ammonium Sulfate line) normalizes to "oz" so it reconciles.
    expect(seeds.map((s) => s.rate_unit)).toEqual(['oz', 'oz', 'oz', 'oz']);
    expect(seeds.every((s) => s.driver === 'rate')).toBe(true);
  });

  it('sorts before a non-Corn program for a Corn job', () => {
    const live = parseCropPrograms(LIVE);
    const soy = prog({ id: 'soy', name: 'Soy', crop_type: 'Soybeans' });
    const ordered = orderProgramsForJob([soy, ...live], ['Corn']);
    expect(ordered[0].name).toBe('2026 Wells NON-GMO');
  });
});

describe('pickedProgramRate (#3537)', () => {
  const flOz = { id: 'a', rate_per_acre: 32, rate_unit: 'fl oz', inventory_unit: 'Gal', product_form: 'liquid' as const };
  const galNoDefault = { id: 'b', rate_per_acre: null, rate_unit: 'Gal', inventory_unit: 'Gal', product_form: 'liquid' as const };
  const row = { product_id: 'a', rate: 32, rate_unit: 'fl oz' };

  it('switching to a product with a default loads that rate and its catalog unit', () => {
    const pt = { id: 'c', rate_per_acre: 1.5, rate_unit: 'pt', inventory_unit: 'Gal', product_form: 'liquid' as const };
    expect(pickedProgramRate(row, pt)).toEqual({ rate: 1.5, rate_unit: 'pt' });
  });
  it('seed and each products use the inventory unit', () => {
    const seed = { id: 'd', rate_per_acre: 2, rate_unit: 'fl oz', inventory_unit: 'Bag', product_form: 'seed' as const };
    expect(pickedProgramRate(row, seed)).toEqual({ rate: 2, rate_unit: 'Bag' });
  });
  it('switching to a product with no default leaves the rate blank, never 32 Gal', () => {
    const out = pickedProgramRate(row, galNoDefault);
    expect(out).toEqual({ rate: 0, rate_unit: 'Gal' });
    expect(firstItemMissingRate([{ product_id: 'b', ...out }])).toBe(0);
  });
  it('re-picking the same product keeps the typed rate and its unit', () => {
    expect(pickedProgramRate({ product_id: 'a', rate: 40, rate_unit: 'oz' }, flOz)).toEqual({ rate: 40, rate_unit: 'oz' });
  });
  it('a new row keeps a typed rate (and its own, maybe blank, unit) only when the product has no default', () => {
    const fresh = { product_id: '', rate: 5, rate_unit: '' };
    expect(pickedProgramRate(fresh, galNoDefault)).toEqual({ rate: 5, rate_unit: '' });
    expect(pickedProgramRate(fresh, flOz)).toEqual({ rate: 32, rate_unit: 'fl oz' });
  });
  it('a cleared row (rate blanked by the page) picking a no-default product stays blank', () => {
    expect(pickedProgramRate({ product_id: '', rate: 0, rate_unit: 'fl oz' }, galNoDefault)).toEqual({ rate: 0, rate_unit: 'Gal' });
  });
  it('never treats Infinity or NaN as a rate', () => {
    expect(pickedProgramRate({ product_id: 'a', rate: Infinity, rate_unit: 'oz' }, flOz)).toEqual({ rate: 32, rate_unit: 'fl oz' });
    expect(firstItemMissingRate([{ product_id: 'a', rate: NaN, rate_unit: 'oz' }])).toBe(0);
  });
});

describe('firstItemMissingRate (#3537)', () => {
  it('finds a product row with a blank rate or unit, ignores empty rows', () => {
    expect(firstItemMissingRate([{ product_id: 'a', rate: 0, rate_unit: 'oz' }])).toBe(0);
    expect(firstItemMissingRate([{ product_id: 'a', rate: 4, rate_unit: 'oz' }, { product_id: 'b', rate: 4, rate_unit: '' }])).toBe(1);
    expect(firstItemMissingRate([{ product_id: '', rate: 0, rate_unit: '' }, { product_id: 'a', rate: 4, rate_unit: 'oz' }])).toBe(-1);
  });
});
