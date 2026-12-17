import { describe, expect, it } from 'vitest';
import { findQuoteSaveProblems, notSavedMessage, typedQuantityNotes, type SaveCheckItem, type SaveCheckSection } from './quoteSaveCheck';
import type { Product, UnitConversion } from '../types';

const line = (over: Partial<SaveCheckItem> = {}): SaveCheckItem => ({
  _key: 'l1', product_id: 'p1', calc_mode: 'rate_acres', total_units_needed: null,
  actual_rate: 2, rate_unit: 'Gal', acres: 40, price_per_unit: 10.5, ...over,
});
const section = (items: SaveCheckItem[], _key = 's1', section_name = 'Corn'): SaveCheckSection => ({ _key, section_name, items });
const check = (over: Partial<Parameters<typeof findQuoteSaveProblems>[0]> = {}) => findQuoteSaveProblems({
  customerId: 'c1', commissionSplits: [], sections: [section([line()])], productName: () => 'Alpha', hasTypedValues: (item) => item.acres !== null || item.actual_rate !== null || item.rate_unit !== null, ...over,
});
const messages = (over: Parameters<typeof check>[0]) => check(over).map((p) => p.message);

describe('findQuoteSaveProblems', () => {
  it('passes a clean quote, including a hand-entered quantity and a blank extra line', () => {
    expect(check()).toEqual([]);
    expect(check({ sections: [section([
      line({ calc_mode: 'units_direct', total_units_needed: 5, actual_rate: null, acres: null, rate_unit: null }),
      line({ _key: 'l2', product_id: '', actual_rate: null, acres: null, rate_unit: null }),
    ])] })).toEqual([]);
  });

  it('lists every problem at once, in page order', () => {
    const found = check({
      customerId: '',
      commissionSplits: [{ recipient: 'A', percentage: 50 }],
      sections: [
        section([line({ product_id: '' })], 's0', 'Empty'),
        section([
          line({ _key: 'a', calc_mode: 'units_direct', total_units_needed: 0 }),
          line({ _key: 'b', actual_rate: null, acres: null }),
          line({ _key: 'c', rate_unit: null, acres: null }),
          line({ _key: 'd', actual_rate: null }),
        ]),
      ],
    });
    expect(found.map((p) => p.message)).toEqual([
      'Please select a customer',
      'Commission splits sum to 50.00%, expected 100%',
      'Section "Empty" has no products. Add items or remove the section.',
      '"Alpha" in "Corn" has no units needed set.',
      '"Alpha" in "Corn" has no rate or acres set.',
      '"Alpha" in "Corn" has a rate but no unit. Please select one.',
      '"Alpha" in "Corn" has a rate but no acres. Both are required.',
      '"Alpha" in "Corn" has acres but no rate. Both are required.',
    ]);
    expect(found.map((p) => p.target.kind)).toEqual(['customer', 'commission', 'section', 'line', 'line', 'line', 'line', 'line']);
    expect(found[5].target).toEqual({ kind: 'line', sectionKey: 's1', itemKey: 'c', field: 'Rate unit' });
  });

  it('does not ask for the blank starter commission split before a customer is picked', () => {
    const starter = [{ recipient: '', percentage: 100 }];
    expect(messages({ customerId: '', commissionSplits: starter })).toEqual(['Please select a customer']);
    expect(messages({ commissionSplits: starter })).toEqual(['Every commission split needs a recipient']);
  });

  it('refuses a typed negative rate or acres, in either mode', () => {
    expect(messages({ sections: [section([
      line({ actual_rate: -2, acres: -40 }),
      line({ _key: 'l2', calc_mode: 'units_direct', total_units_needed: 5, actual_rate: null, acres: -1 }),
    ])] })).toEqual([
      '"Alpha" in "Corn" has a negative rate.',
      '"Alpha" in "Corn" has negative acres.',
      '"Alpha" in "Corn" has negative acres.',
    ]);
  });

  it('still lists the line\'s other problems next to a negative (#3797)', () => {
    expect(messages({ sections: [section([line({ actual_rate: -2, rate_unit: null })])] })).toEqual([
      '"Alpha" in "Corn" has a negative rate.',
      '"Alpha" in "Corn" has a rate but no unit. Please select one.',
    ]);
  });

  it('refuses a sub-cent price at the price box, alongside the line\'s other problems (#3798)', () => {
    const found = check({ sections: [section([line({ price_per_unit: 10.005, actual_rate: null })])] });
    expect(found.map((p) => p.message)).toEqual([
      '"Alpha" in "Corn" has a price with more than two decimal places. Enter an amount with no more than two decimal places.',
      '"Alpha" in "Corn" has acres but no rate. Both are required.',
    ]);
    expect(found[0].target).toEqual({ kind: 'line', sectionKey: 's1', itemKey: 'l1', field: 'Price per unit' });
    for (const ok of [0, 10, 10.1, 10.05, 1234.99]) expect(check({ sections: [section([line({ price_per_unit: ok })])] })).toEqual([]);
  });

  it('lists a no-product line with typed values instead of dropping it (#3815)', () => {
    const found = check({ sections: [section([line(), line({ _key: 'l2', product_id: '', actual_rate: null, rate_unit: null, acres: 12 })])] });
    expect(found.map((p) => p.message)).toEqual(['A line in "Corn" has no product. Pick a product or remove the line.']);
    expect(found[0].target).toEqual({ kind: 'line', sectionKey: 's1', itemKey: 'l2', field: 'Select product' });
  });

  it('keeps the customer load error and the unnamed-product fallback', () => {
    expect(messages({ customerId: null, customerLoadError: 'Could not load' })).toEqual(['Could not load']);
    expect(messages({ productName: () => undefined, sections: [section([line({ actual_rate: null })])] }))
      .toEqual(['"An item" in "Corn" has acres but no rate. Both are required.']);
  });

  it('words the count', () => {
    expect(notSavedMessage(1)).toBe('Not saved: fix 1 item.');
    expect(notSavedMessage(3)).toBe('Not saved: fix 3 items.');
  });
});

describe('typedQuantityNotes', () => {
  const product = { id: 'p1', product_name: 'Alpha', product_form: 'liquid', inventory_unit: 'Gal', unit_size: 'Gal' } as unknown as Product;
  const conversions: UnitConversion[] = [
    { id: 'g', unit: 'Gal', factor_oz: 128, unit_type: 'liquid', notes: null }, { id: 'q', unit: 'Qt', factor_oz: 32, unit_type: 'liquid', notes: null },
    { id: 'o', unit: 'fl oz', factor_oz: 1, unit_type: 'liquid', notes: null }];
  const typed = (over = {}) => ({ ...line(), calc_mode: 'units_direct' as const, total_units_needed: 100, actual_rate: 0.4, acres: 100, unit_size: 'Gal', product, ...over });
  const notes = (over = {}) => typedQuantityNotes([typed(over)], (item) => item.product, conversions);

  it('names both numbers when a typed quantity differs from rate × acres (Sol round 6 HIGH)', () => {
    expect(notes()).toEqual(['"Alpha" has 100 Gal entered by hand; rate × acres needs 40 Gal.']);
    expect(notes({ total_units_needed: 7.5, actual_rate: 7, rate_unit: 'fl oz' })).toEqual(['"Alpha" has 7.5 Gal entered by hand; rate × acres needs 5.47 Gal.']);
  });
  it('compares with the acres the job is planned on: the most in the section, not the line\'s own (Sol round 7 HIGH)', () => {
    const other = typed({ _key: 'l2', calc_mode: 'rate_acres', actual_rate: 1, total_units_needed: 100 });
    const of = (over = {}) => typedQuantityNotes([typed({ total_units_needed: 40, actual_rate: 1, ...over }), other], (item) => item.product, conversions);
    expect(of({ acres: 40 })).toEqual(['"Alpha" has 40 Gal entered by hand; rate × the job\'s 100 acres needs 100 Gal.']);
    expect(of({ acres: null })).toEqual(['"Alpha" has 40 Gal entered by hand; rate × the job\'s 100 acres needs 100 Gal.']);
    expect(of({ acres: 40, total_units_needed: 100 })).toEqual([]);
  });
  it('asks when the rate was cleared but the job has acres: the typed quantity is all the job has (Sol HIGH, 2026-12-17)', () => {
    const asked = ['"Alpha" has 100 Gal entered by hand and no rate, so it can\'t be checked against the job\'s 100 acres.'];
    expect(notes({ actual_rate: null })).toEqual(asked);
    expect(notes({ actual_rate: 0, rate_unit: null })).toEqual(asked);
  });
  it('asks when the job has no acres, with or without a rate (Sol HIGH, 2026-12-17)', () => {
    const asked = ['"Alpha" has 100 Gal entered by hand and the section has no acres, so the job is planned on 0 acres.'];
    expect(notes({ acres: null })).toEqual(asked);
    expect(notes({ acres: 0, actual_rate: null })).toEqual(asked);
  });
  it('says nothing when they match to the cent, or the quantity is worked out from the rate', () => {
    expect(notes({ total_units_needed: 40 })).toEqual([]);
    expect(notes({ total_units_needed: 33.33, actual_rate: 1 / 3 })).toEqual([]);
    expect(notes({ calc_mode: 'rate_acres' })).toEqual([]);
  });
  it('never passes a line it cannot compare: an unknown rate unit, an old quantity unit, or no product', () => {
    const cannot = (unit: string) => [`"Alpha" has 100 ${unit} entered by hand; it can't be compared with rate × acres.`];
    expect(notes({ rate_unit: 'Bushel' })).toEqual(cannot('Gal'));
    expect(notes({ unit_size: 'Qt' })).toEqual(cannot('Qt'));
    expect(notes({ product: undefined })).toEqual([`"A product" has 100 Gal entered by hand; it can't be compared with rate × acres.`]);
  });
});
