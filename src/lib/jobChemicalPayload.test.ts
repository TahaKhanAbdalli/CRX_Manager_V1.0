import { describe, it, expect } from 'vitest';
import {
  buildJobChemicalsPayload, calculateJobChemicalTotals, costTextWhenBillableAgain, withVendorDecidedSupply, type JobChemicalPayloadSource,
} from './jobChemicalPayload';
import {
  jobStockPathForSourcing,
  jobSupportsVendorSourcing,
} from './jobSourcedFrom';

/**
 * buildJobChemicalsPayload turns free-text form rows into the payload written for
 * a job's chemicals. Two behaviors matter most:
 *   - money fields (cost/price per unit, in CENTS) must never become NaN or a float;
 *   - rate_per_acre distinguishes "not entered" (null) from a real 0, because a
 *     0 rate and an absent rate are different agronomic facts.
 */
function row(overrides: Partial<JobChemicalPayloadSource> = {}): JobChemicalPayloadSource {
  return {
    product_id: 'prod-1',
    quantity: '10',
    unit: 'gal',
    rate_per_acre: '2.5',
    rate_unit: 'oz/ac',
    cost_per_unit_cents: '1500',
    price_per_unit_cents: '2000',
    diluent_rate: '5',
    rei_hours: '12',
    phi_days: '7',
    warehouse: 'main',
    vendor: 'acme',
    customer_supplied: false,
    ...overrides,
  };
}

describe('buildJobChemicalsPayload', () => {
  it('maps a fully populated row', () => {
    expect(buildJobChemicalsPayload([row()])[0]).toEqual({
      product_id: 'prod-1',
      quantity: 10,
      unit: 'gal',
      rate_per_acre: 2.5,
      rate_unit: 'oz/ac',
      cost_per_unit_cents: 1500,
      price_per_unit_cents: 2000,
      diluent_rate: '5',
      rei_hours: '12',
      phi_days: '7',
      warehouse: 'main',
      vendor: 'acme',
      customer_supplied: false,
      sort_order: 0,
      driver: null,
    });
  });

  it('keeps the serialized legacy payload byte-for-byte unchanged while sourcing is not ready', () => {
    const legacyPayload = [{
      product_id: 'prod-1',
      quantity: 10,
      unit: 'gal',
      rate_per_acre: 2.5,
      rate_unit: 'oz/ac',
      cost_per_unit_cents: 1500,
      price_per_unit_cents: 2000,
      diluent_rate: '5',
      rei_hours: '12',
      phi_days: '7',
      warehouse: 'main',
      vendor: 'acme',
      customer_supplied: false,
      sort_order: 0,
      driver: null,
    }];
    const actual = buildJobChemicalsPayload([row({ source_vendor_id: 'vendor-1' })]);
    expect(JSON.stringify(actual)).toBe(JSON.stringify(legacyPayload));
  });

  it('sends a non-Customer source vendor with customer_supplied false when sourcing is enabled', () => {
    const payload = buildJobChemicalsPayload([row({
      customer_supplied: false,
      source_vendor_id: 'vendor-1',
    })], true)[0];

    expect(payload).toMatchObject({ customer_supplied: false, source_vendor_id: 'vendor-1' });
  });

  describe('F06: driver is persisted so a reloaded line knows which field was typed', () => {
    it.each(['rate', 'qty'] as const)('sends %j through unchanged', (driver) => {
      expect(buildJobChemicalsPayload([row({ driver })])[0].driver).toBe(driver);
    });
    it('sends null when unknown — the server stores NULL and the grid leaves the line as saved', () => {
      expect(buildJobChemicalsPayload([row()])[0].driver).toBeNull();
      expect(buildJobChemicalsPayload([row({ driver: undefined })])[0].driver).toBeNull();
    });
    it('never sends any other string, because save_job refuses it (CHEM_DRIVER_INVALID)', () => {
      const stale = { ...row(), driver: 'total' as unknown as 'rate' };
      expect(buildJobChemicalsPayload([stale])[0].driver).toBeNull();
    });
  });

  it('assigns sort_order from array position, preserving row order', () => {
    const out = buildJobChemicalsPayload([
      row({ product_id: 'a' }),
      row({ product_id: 'b' }),
      row({ product_id: 'c' }),
    ]);
    expect(out.map((r) => [r.product_id, r.sort_order])).toEqual([
      ['a', 0],
      ['b', 1],
      ['c', 2],
    ]);
  });

  it('returns an empty array for no rows', () => {
    expect(buildJobChemicalsPayload([])).toEqual([]);
  });

  describe('money fields stay integer cents', () => {
    it.each([
      ['', 0],
      ['abc', 0],
      ['0', 0],
      ['1500', 1500],
      ['1500.9', 1500], // parseInt truncates — cents never become fractional
    ])('parses cost %j as %i cents', (raw, expected) => {
      expect(buildJobChemicalsPayload([row({ cost_per_unit_cents: raw })])[0].cost_per_unit_cents)
        .toBe(expected);
    });

    it('never yields NaN for malformed money input', () => {
      const out = buildJobChemicalsPayload([
        row({ cost_per_unit_cents: 'oops', price_per_unit_cents: '' }),
      ])[0];
      expect(Number.isNaN(out.cost_per_unit_cents)).toBe(false);
      expect(Number.isNaN(out.price_per_unit_cents)).toBe(false);
      expect(out.cost_per_unit_cents).toBe(0);
      expect(out.price_per_unit_cents).toBe(0);
    });

    it('keeps cents as integers', () => {
      const out = buildJobChemicalsPayload([row({ price_per_unit_cents: '2000' })])[0];
      expect(Number.isInteger(out.price_per_unit_cents)).toBe(true);
    });
  });

  describe('rate_per_acre distinguishes absent from zero', () => {
    it('a real 0 is preserved, not coerced to null', () => {
      expect(buildJobChemicalsPayload([row({ rate_per_acre: '0' })])[0].rate_per_acre).toBe(0);
    });

    it.each(['', 'abc'])('non-numeric %j becomes null', (raw) => {
      expect(buildJobChemicalsPayload([row({ rate_per_acre: raw })])[0].rate_per_acre).toBeNull();
    });

    it('keeps fractional rates', () => {
      expect(buildJobChemicalsPayload([row({ rate_per_acre: '0.75' })])[0].rate_per_acre).toBe(0.75);
    });
  });

  describe('quantity', () => {
    it.each([
      ['', 0],
      ['abc', 0],
      ['12.5', 12.5],
    ])('parses %j as %d', (raw, expected) => {
      expect(buildJobChemicalsPayload([row({ quantity: raw })])[0].quantity).toBe(expected);
    });
  });

  describe('optional text fields collapse empty string to null', () => {
    it.each(['unit', 'rate_unit', 'diluent_rate', 'rei_hours', 'phi_days', 'warehouse', 'vendor'] as const)(
      '%s becomes null when blank',
      (field) => {
        const out = buildJobChemicalsPayload([row({ [field]: '' })])[0];
        expect(out[field]).toBeNull();
      },
    );
  });

  it('preserves zero REI and PHI values', () => {
    const textZero = buildJobChemicalsPayload([row({ rei_hours: '0', phi_days: '0' })])[0];
    expect(textZero.rei_hours).toBe('0');
    expect(textZero.phi_days).toBe('0');

    // The payload boundary must also preserve a numeric zero instead of treating it as blank.
    const numericZeroRow = Object.assign(row(), { rei_hours: 0, phi_days: 0 });
    const numericZero = buildJobChemicalsPayload([numericZeroRow])[0];
    expect(numericZero.rei_hours).toBe(0);
    expect(numericZero.phi_days).toBe(0);
  });

  it('maps null and undefined REI/PHI values to null', () => {
    const nullishRow = Object.assign(row(), { rei_hours: null, phi_days: undefined });
    const payload = buildJobChemicalsPayload([nullishRow])[0];
    expect(payload.rei_hours).toBeNull();
    expect(payload.phi_days).toBeNull();
  });

  it('customer_supplied defaults to false and preserves true', () => {
    expect(buildJobChemicalsPayload([row({ customer_supplied: true })])[0].customer_supplied).toBe(true);
    expect(buildJobChemicalsPayload([row({ customer_supplied: false })])[0].customer_supplied).toBe(false);
  });

  describe('job chemical totals', () => {
    it('bills a line from any vendor other than Customer normally (Mason, 2026-11-30)', () => {
      const vendorLine = row({
        quantity: '1',
        cost_per_unit_cents: '10000',
        price_per_unit_cents: '7500',
        source_vendor_id: 'vendor-1',
      });
      expect(calculateJobChemicalTotals([vendorLine])).toEqual({
        totalCostCents: 10000,
        totalPriceCents: 7500,
      });
    });

    describe('on a batch job the vendor picked decides, not the checkbox (Mason, 2026-12-02)', () => {
      const vendors = [
        { id: 'customer', name: 'Customer', isCustomerSource: true },
        { id: 'partner', name: 'Spray Partner', isCustomerSource: false },
      ];
      const line = (overrides: Partial<JobChemicalPayloadSource>) => row({
        quantity: '2', cost_per_unit_cents: '1500', price_per_unit_cents: '2000', ...overrides,
      });

      it('vendor Customer with the box unticked bills $0 and is sent as customer supplied at $0', () => {
        const billed = withVendorDecidedSupply([line({ source_vendor_id: 'customer', customer_supplied: false })], true, vendors);
        expect(calculateJobChemicalTotals(billed)).toEqual({ totalCostCents: 0, totalPriceCents: 0 });
        expect(buildJobChemicalsPayload(billed, true)[0]).toMatchObject({
          customer_supplied: true, cost_per_unit_cents: 0, price_per_unit_cents: 0, source_vendor_id: 'customer',
        });
      });

      it('another vendor with the box ticked bills normally', () => {
        const billed = withVendorDecidedSupply([line({ source_vendor_id: 'partner', customer_supplied: true })], true, vendors);
        expect(calculateJobChemicalTotals(billed)).toEqual({ totalCostCents: 3000, totalPriceCents: 4000 });
        expect(buildJobChemicalsPayload(billed, true)[0]).toMatchObject({ customer_supplied: false, price_per_unit_cents: 2000 });
      });

      it('CRX stock (no vendor) bills even with a stale tick; a plain line is unchanged', () => {
        const stale = line({ source_vendor_id: null, customer_supplied: true });
        const plain = line({ source_vendor_id: null, customer_supplied: false });
        const billed = withVendorDecidedSupply([stale, plain], true, vendors);
        expect(calculateJobChemicalTotals(billed)).toEqual({ totalCostCents: 6000, totalPriceCents: 8000 });
        expect(billed[1]).toBe(plain);
      });

      it('a vendor missing from the list is left exactly as typed (its price is never zeroed)', () => {
        const saved = line({ source_vendor_id: 'unknown', customer_supplied: true });
        expect(withVendorDecidedSupply([saved], true, vendors)[0]).toBe(saved);
      });

      it('old-path job (or sources not read yet): the checkbox still decides, rows untouched', () => {
        const rows = [line({ source_vendor_id: 'customer', customer_supplied: false }), line({ customer_supplied: true })];
        const billed = withVendorDecidedSupply(rows, false, vendors);
        expect(billed).toBe(rows);
        expect(calculateJobChemicalTotals(billed)).toEqual({ totalCostCents: 3000, totalPriceCents: 4000 });
      });

      it('the Customer line keeps its typed price in the editor rows, so switching back restores it', () => {
        const rows = [line({ source_vendor_id: 'customer' })];
        withVendorDecidedSupply(rows, true, vendors);
        expect(rows[0].price_per_unit_cents).toBe('2000');
      });
    });

    it('leaves a customer-supplied line out of both price and cost totals', () => {
      const ownLine = row({
        quantity: '1',
        cost_per_unit_cents: '10000',
        price_per_unit_cents: '7500',
        customer_supplied: true,
        source_vendor_id: 'customer-vendor-1',
      });
      expect(calculateJobChemicalTotals([ownLine])).toEqual({
        totalCostCents: 0,
        totalPriceCents: 0,
      });
    });

    it('sends vendor source on a new batch job only when ready, and still bills the line', () => {
      const unavailable = { available: false, path: null } as const;
      const newJobPath = jobStockPathForSourcing(null, unavailable, {
        available: true,
        path: 'batch',
      });
      const vendorLine = row({
        quantity: '1',
        cost_per_unit_cents: '10000',
        price_per_unit_cents: '7500',
        source_vendor_id: 'vendor-1',
      });
      const ready = jobSupportsVendorSourcing(true, true, newJobPath);
      const readyPayload = buildJobChemicalsPayload([vendorLine], ready)[0];
      expect(readyPayload).toMatchObject({ source_vendor_id: 'vendor-1', customer_supplied: false });
      expect(readyPayload).not.toHaveProperty('stock_path');
      expect(calculateJobChemicalTotals([vendorLine])).toEqual({
        totalCostCents: 10000,
        totalPriceCents: 7500,
      });

      const disabled = jobSupportsVendorSourcing(false, true, newJobPath);
      const disabledPayload = buildJobChemicalsPayload([vendorLine], disabled)[0];
      expect(disabledPayload).not.toHaveProperty('source_vendor_id');
      expect(disabledPayload).not.toHaveProperty('stock_path');
      expect(calculateJobChemicalTotals([vendorLine])).toEqual({
        totalCostCents: 10000,
        totalPriceCents: 7500,
      });
    });

    it('keeps at-completion payload and totals unchanged', () => {
      const unavailable = { available: false, path: null } as const;
      const newJobPath = jobStockPathForSourcing(null, unavailable, {
        available: true,
        path: 'at_completion',
      });
      const vendorLine = row({
        quantity: '1',
        cost_per_unit_cents: '10000',
        price_per_unit_cents: '7500',
        source_vendor_id: 'vendor-1',
      });

      expect(jobSupportsVendorSourcing(true, true, newJobPath)).toBe(false);
      const payload = buildJobChemicalsPayload([vendorLine], false)[0];
      expect(payload).not.toHaveProperty('source_vendor_id');
      expect(payload).not.toHaveProperty('stock_path');
      expect(calculateJobChemicalTotals([vendorLine])).toEqual({
        totalCostCents: 10000,
        totalPriceCents: 7500,
      });
    });
  });
});

describe('costTextWhenBillableAgain (a line moved off "Customer")', () => {
  it('re-costs from the catalog when the units match', () => {
    expect(costTextWhenBillableAgain('0', 'gal', 'gal', 6, true)).toBe('600');
  });
  it('asks for an admin cost when the catalog has none, and keeps a stated zero', () => {
    expect(costTextWhenBillableAgain('0', 'gal', 'gal', null, true)).toBe('');
    expect(costTextWhenBillableAgain('0', 'gal', 'gal', 0, true)).toBe('0');
  });
  it('leaves the whole-cent cost input blank when stock and line units differ', () => {
    expect(costTextWhenBillableAgain('0', 'gal', 'fl oz', 6, true)).toBe('');
  });
  it("leaves a rep's row as it was: save_job sets a rep's cost", () => {
    expect(costTextWhenBillableAgain('0', 'gal', 'fl oz', 6, false)).toBe('0');
  });
});
