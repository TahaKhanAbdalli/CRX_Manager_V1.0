import { describe, expect, it } from 'vitest';
import type { Product, UnitConversion } from '../types';
import {
  SECTION_NAME_SUGGESTIONS, appendSection, copyMessage, copySection, fillBlankAcres, fillHint, fillPreview, fillResult, lineIsComplete,
  lineMoveBlockedReason, moveBlockedReason, moveSection, parseSectionAcres, passAcres, passLineCount, passPerAcre, passTotal, sectionCopyName,
} from './quoteSectionPasses';

const line = (over: Record<string, unknown> = {}) => ({
  _key: 'i1',
  id: 'row-1',
  product_id: 'p1',
  sort_order: 1,
  notes: 'Apply early',
  price_per_unit: 10,
  price_override: 12 as number | null,
  current_cost: 6,
  quoted_cost: { rowId: 'row-1', productId: 'p1', cost: 5 },
  use_todays_price: true,
  grower_confirmed_cents: 1200,
  suggested_rate: '32 oz',
  actual_rate: 24,
  rate_unit: 'oz',
  oz_per_acre: 24,
  price_per_acre: 1.88,
  acres: 120 as number | null,
  acres_source: 'field' as 'field' | 'typed' | undefined,
  acres_prefill: 'field_changed' as string | undefined,
  acres_confirmed: true as boolean | undefined,
  total_units_needed: 22.5 as number | null,
  unit_size: '2.5 gal',
  profit: 1,
  total_price: 225,
  net_margin: 0.1,
  calc_mode: 'rate_acres' as 'rate_acres' | 'units_direct',
  price_unit: 'gal',
  ...over,
});

const section = (over: Record<string, unknown> = {}) => ({
  _key: 's1',
  id: 'sec-1',
  section_name: 'Pre-emerge corn',
  sort_order: 1,
  section_notes: 'Before planting',
  section_header_notes: 'Header',
  needed_by_date: '2027-04-01',
  field_id: 'f1',
  timing: 'pre_plant',
  confidence: 'firm' as string | null,
  confidence_set_at_switch_on: true,
  confidence_reviewed: true,
  confidence_loaded: 'firm' as string | null,
  items: [line(), line({ _key: 'i2', id: 'row-2', product_id: '' }), line({ _key: 'i3', id: 'row-3', product_id: 'p3', calc_mode: 'units_direct', total_units_needed: 7 })],
  ...over,
});

let n = 0;
const keys = () => `_new${++n}`;

describe('section name suggestions', () => {
  it('lists the nine agreed names', () => {
    expect(SECTION_NAME_SUGGESTIONS).toEqual(['Burndown', 'Pre-emerge corn', 'Post-emerge corn', 'Pre-emerge soybean',
      'Post-emerge soybean', 'Fungicide corn', 'Fungicide soybean', 'Side dress', 'Seed treatment']);
  });
});

describe('copySection', () => {
  it('names the copy, blank names included', () => {
    expect(sectionCopyName('Burndown')).toBe('Burndown (copy)');
    expect(sectionCopyName('  ')).toBe('Untitled section (copy)');
  });

  it('keeps what the rep entered and drops saved ids, level, tag, review, manual price and recorded cost', () => {
    n = 0;
    const source = section();
    const copy = copySection(source, keys);
    expect(copy._key).toBe('_new3');
    expect(copy).not.toHaveProperty('id');
    expect(copy.confidence).toBeNull();
    expect(copy).not.toHaveProperty('confidence_set_at_switch_on');
    expect(copy).not.toHaveProperty('confidence_reviewed');
    expect(copy).not.toHaveProperty('confidence_loaded');
    expect(copy).toMatchObject({ section_name: 'Pre-emerge corn (copy)', timing: 'pre_plant', needed_by_date: '2027-04-01',
      field_id: 'f1', section_notes: 'Before planting', section_header_notes: 'Header' });
    // The no-product line is never saved, so it is not copied.
    expect(copy.items.map((i) => i._key)).toEqual(['_new1', '_new2']);
    expect(copy.items.map((i) => i.sort_order)).toEqual([1, 2]);
    const [first, typedQty] = copy.items;
    for (const item of copy.items) {
      expect(item).not.toHaveProperty('id');
      expect(item).not.toHaveProperty('quoted_cost');
      expect(item).not.toHaveProperty('use_todays_price');
      expect(item).not.toHaveProperty('grower_confirmed_cents');
      expect(item.price_override).toBeNull();
    }
    expect(first).toMatchObject({ product_id: 'p1', actual_rate: 24, rate_unit: 'oz', suggested_rate: '32 oz', unit_size: '2.5 gal',
      price_unit: 'gal', notes: 'Apply early', acres: 120, acres_source: 'field', acres_prefill: 'field_changed', acres_confirmed: true });
    expect(typedQty).toMatchObject({ calc_mode: 'units_direct', total_units_needed: 7 });
    // The source is untouched.
    expect(source.items[0].id).toBe('row-1');
    expect(source.confidence).toBe('firm');
  });

  it('appends after the highest position and never renumbers existing (tied) positions', () => {
    const out = appendSection([{ _key: 'a', sort_order: 1 }, { _key: 'b', sort_order: 1 }], { _key: 'c', sort_order: 9 });
    expect(out.map((s) => [s._key, s.sort_order])).toEqual([['a', 1], ['b', 1], ['c', 2]]);
    expect(appendSection([], { _key: 'x', sort_order: 5 })[0].sort_order).toBe(1);
    expect(appendSection([{ _key: 'a', sort_order: 0 }], { _key: 'x', sort_order: 0 })[1].sort_order).toBe(1);
  });

  it('keeps notes as entered, intentional blanks included, and the copy is independent', () => {
    const source = section({ section_notes: '', section_header_notes: null,
      items: [line({ notes: '' }), line({ _key: 'i2', notes: null }), line({ _key: 'i3', notes: 'Own note' })] });
    const copy = copySection(source, keys);
    expect(copy).toMatchObject({ section_notes: '', section_header_notes: null });
    const copied = copy.items as unknown as Array<{ notes: string | null }>;
    expect(copied.map((i) => i.notes)).toEqual(['', null, 'Own note']);
    copied[2].notes = 'Changed on the copy';
    expect(source.items[2].notes).toBe('Own note');
  });

  it('drops the source line\'s product-switch note', () => {
    const copy = copySection(section({ items: [line({ rate_note: 'Typed quantity cleared' })] }), keys);
    expect(copy.items[0]).not.toHaveProperty('rate_note');
  });

  it('two copies get distinct keys', () => {
    const a = copySection(section(), keys);
    const b = copySection(section(), keys);
    expect(a._key).not.toBe(b._key);
    expect(new Set([...a.items, ...b.items].map((i) => i._key)).size).toBe(4);
  });
});

describe('moving sections', () => {
  const secs = [
    { _key: 'a', sort_order: 1, job: false },
    { _key: 'b', sort_order: 1, job: false },
    { _key: 'c', sort_order: 2, job: true },
    { _key: 'd', sort_order: 3, job: false },
  ];
  const live = (s: { job: boolean }) => s.job;

  it('tied neighbours (never-sent quote only) renumber 1..n', () => {
    expect(moveSection(secs, 'b', 'up').map((s) => [s._key, s.sort_order])).toEqual([['b', 1], ['a', 2], ['c', 3], ['d', 4]]);
    expect(moveSection(secs, 'a', 'up')).toBe(secs);
  });

  it('distinct positions swap only those two; a tie elsewhere stays', () => {
    const out = moveSection(secs, 'c', 'down');
    expect(out.map((s) => [s._key, s.sort_order])).toEqual([['a', 1], ['b', 1], ['d', 2], ['c', 3]]);
    expect(out[0]).toBe(secs[0]);
    expect(out[1]).toBe(secs[1]);
  });

  it('allows two unlocked sections on the same side of a live job', () => {
    expect(moveBlockedReason(secs, 'a', 'down', live)).toBeNull();
    expect(moveBlockedReason(secs, 'b', 'up', live)).toBeNull();
  });

  it('blocks the ends, a live-job section and moving past one', () => {
    expect(moveBlockedReason(secs, 'a', 'up', live)).toBe('Already the first section.');
    expect(moveBlockedReason(secs, 'd', 'down', live)).toBe('Already the last section.');
    expect(moveBlockedReason(secs, 'c', 'up', live)).toBe('A section with a scheduled job keeps its place.');
    expect(moveBlockedReason(secs, 'b', 'down', live)).toBe('Cannot move past a section with a scheduled job.');
    expect(moveBlockedReason(secs, 'd', 'up', live)).toBe('Cannot move past a section with a scheduled job.');
  });

  it('a one-section quote says so', () => {
    expect(moveBlockedReason([secs[0]], 'a', 'down', live)).toBe('This is the only section.');
  });

  it('a cancelled job (not live) does not block', () => {
    expect(moveBlockedReason(secs, 'd', 'up', () => false)).toBeNull();
  });

  it('on a sent quote no pass moves (Mason, 2026-12-12); before it is sent they do', () => {
    const none = () => false;
    expect(moveBlockedReason(secs, 'a', 'down', none, true)).toBe('Passes on a sent quote keep their order.');
    expect(moveBlockedReason(secs, 'a', 'down', none, false)).toBeNull();
    // The ends and job locks still give their own reason first.
    expect(moveBlockedReason(secs, 'a', 'up', none, true)).toBe('Already the first section.');
  });

  it('a swap touching a shared position renumbers, so the saved order matches the screen (Sol r4)', () => {
    const passes = [{ _key: 'a', sort_order: 1 }, { _key: 'b', sort_order: 2 }, { _key: 'c', sort_order: 2 }];
    expect(moveSection(passes, 'a', 'down').map((s) => [s._key, s.sort_order])).toEqual([['b', 1], ['a', 2], ['c', 3]]);
    const untied = [{ _key: 'a', sort_order: 1 }, { _key: 'b', sort_order: 4 }, { _key: 'c', sort_order: 9 }];
    expect(moveSection(untied, 'a', 'down').map((s) => [s._key, s.sort_order])).toEqual([['b', 1], ['a', 4], ['c', 9]]);
  });
});

describe('section acres fill', () => {
  const items = [
    line({ _key: 'blank', acres: null, acres_source: undefined, acres_prefill: undefined }),
    line({ _key: 'zero', acres: 0 }),
    line({ _key: 'typed', acres: 80, acres_source: 'typed', acres_prefill: undefined }),
    line({ _key: 'qty', acres: null, calc_mode: 'units_direct', total_units_needed: 7 }),
    line({ _key: 'empty', product_id: '', acres: null }),
  ];

  it('fills blank and 0 product lines only, as typed, without a check hint', () => {
    const { items: out, changed } = fillBlankAcres(items, 120, new Map());
    expect(changed).toEqual(['blank', 'zero', 'qty']);
    const by = Object.fromEntries(out.map((i) => [i._key, i]));
    expect(by.blank).toMatchObject({ acres: 120, acres_source: 'typed', acres_prefill: undefined, acres_confirmed: undefined });
    expect(by.zero.acres).toBe(120);
    expect(by.typed).toBe(items[2]);
    expect(by.qty).toMatchObject({ acres: 120, calc_mode: 'units_direct', total_units_needed: 7 });
    expect(by.empty).toBe(items[4]);
  });

  it('refills lines the box filled, never a line the rep changed since', () => {
    const first = fillBlankAcres(items, 1200, new Map());
    const filled = new Map(first.changed.map((k) => [k, 1200]));
    const edited = first.items.map((i) => (i._key === 'zero' ? { ...i, acres: 90 } : i));
    const second = fillBlankAcres(edited, 100, filled);
    expect(second.changed).toEqual(['blank', 'qty']);
    expect(second.items.find((i) => i._key === 'zero')?.acres).toBe(90);
    expect(second.items.find((i) => i._key === 'typed')?.acres).toBe(80);
  });

  it('previews from the same rule: case 8 before and after a first fill', () => {
    expect(fillPreview(items, new Map())).toEqual({ blank: 3, refill: 0, acresOnly: 1, unchanged: 1 });
    expect(fillHint(fillPreview(items, new Map())))
      .toBe('3 lines with blank or 0 acres can be filled. Acres only on 1 typed-quantity line: the quantity stays. 1 line stays unchanged.');
    const first = fillBlankAcres(items, 1200, new Map());
    const filled = new Map(first.changed.map((k) => [k, 1200]));
    expect(fillPreview(first.items, filled)).toEqual({ blank: 0, refill: 3, acresOnly: 1, unchanged: 1 });
    expect(fillHint(fillPreview(first.items, filled)))
      .toBe('3 previously filled lines can be updated. Acres only on 1 typed-quantity line: the quantity stays. 1 line stays unchanged.');
    // A copy's fresh keys never inherit the refill.
    const rekeyed = first.items.map((i) => ({ ...i, _key: `${i._key}-copy` }));
    expect(fillPreview(rekeyed, filled)).toEqual({ blank: 0, refill: 0, acresOnly: 0, unchanged: 4 });
    expect(fillHint(fillPreview(rekeyed, filled))).toBe('No blank or 0 lines to fill. 4 lines stay unchanged.');
  });

  it('reports filled and corrected lines separately', () => {
    expect(fillResult(3, 0)).toBe('Filled 3 lines');
    expect(fillResult(0, 1)).toBe('Corrected 1 line');
    expect(fillResult(2, 1)).toBe('Filled 2 lines, corrected 1');
    expect(fillResult(0, 0)).toBe('No eligible lines to fill');
  });

  it('parses like the line Acres box and refuses anything but a number > 0', () => {
    expect(parseSectionAcres('120')).toBe(120);
    expect(parseSectionAcres('12.5')).toBe(12.5);
    for (const bad of ['', '0', '-4', 'abc']) expect(parseSectionAcres(bad)).toBeNull();
  });
});

describe('pass $/acre', () => {
  const gal = { id: 'p1', inventory_unit: 'gal', unit_size: '2.5 gal', product_form: 'liquid' } as Product;
  const lbs = { id: 'p2', inventory_unit: 'lb', unit_size: '50 lb', product_form: 'dry' } as Product;
  const conv = [
    { unit: 'gal', factor_oz: 128, unit_type: 'liquid' },
    { unit: 'fl oz', factor_oz: 1, unit_type: 'liquid' },
    { unit: 'lb', factor_oz: 16, unit_type: 'dry' },
  ] as UnitConversion[];
  const productOf = (item: { product_id: string }) => [gal, lbs].find((p) => p.id === item.product_id);
  const rate = (over: Record<string, unknown>) => line({ rate_unit: 'fl oz', acres: 10, ...over });
  const none = () => false;
  const perAcre = (items: ReturnType<typeof line>[], incomplete: (i: ReturnType<typeof line>) => boolean = none) =>
    passPerAcre(items, incomplete, productOf, conv);

  it('sums every line\'s exact price x rate and rounds once (Sol: $0.625 + $0.625 is $1.25, not $1.26)', () => {
    // $10/gal at 8 fl oz/acre is $0.625/acre on both lines, hand-typed or rate x acres.
    expect(perAcre([rate({ price_per_unit: 10, actual_rate: 8 }),
      rate({ _key: 'b', price_per_unit: 10, actual_rate: 8, calc_mode: 'units_direct' })])).toEqual({ kind: 'per_acre', dollars: 1.25 });
    // A float trap: $2.01 x 64/128 is 1.005, half away from zero is $1.01.
    expect(perAcre([rate({ price_per_unit: 2.01, actual_rate: 64 })])).toEqual({ kind: 'per_acre', dollars: 1.01 });
  });

  it('never moves with the quantity bought or billed (Sol: 1.125 gal billed as 1.13)', () => {
    // 14.4 fl oz x 10 acres is 1.125 gal, billed 1.13 at $88.89 = $100.45; the pass still shows $10.00, rate x price.
    const rated = rate({ price_per_unit: 88.89, actual_rate: 14.4, total_units_needed: 1.13, total_price: 100.45 });
    const typed = rate({ ...rated, calc_mode: 'units_direct', total_units_needed: 50, total_price: 4444.5 });
    expect(perAcre([rated])).toEqual({ kind: 'per_acre', dollars: 10 });
    expect(perAcre([typed])).toEqual(perAcre([rated]));
  });

  it('is incomplete for a line with no usable rate: blank, unknown unit, liquid on dry stock, or no product', () => {
    for (const bad of [{ actual_rate: null }, { actual_rate: 0 }, { rate_unit: 'bag' }, { rate_unit: null },
      { product_id: 'p2', rate_unit: 'gal' }, { product_id: 'gone' }, { calc_mode: 'units_direct', actual_rate: null },
      // Astra: a unit the rate x acres line math reads differently (stray space), or a rate or price that is no number.
      { rate_unit: 'fl oz ' }, { actual_rate: Infinity }, { price_per_unit: Infinity }]) {
      expect(perAcre([rate({ price_per_unit: 10, actual_rate: 8 }), rate({ _key: 'b', price_per_unit: 10, actual_rate: 8, ...bad })]))
        .toEqual({ kind: 'incomplete' });
    }
    // A plain "oz" rate on dry stock is weight ounces (KI-114): 16 oz at $3/lb is $3.00/acre.
    const ozConv = [...conv, { unit: 'oz', factor_oz: 1, unit_type: 'liquid' }] as UnitConversion[];
    expect(passPerAcre([rate({ product_id: 'p2', rate_unit: 'oz', actual_rate: 16, price_per_unit: 3 })], none, productOf, ozConv))
      .toEqual({ kind: 'per_acre', dollars: 3 });
  });

  it('is incomplete for a price saved in a unit that is no longer the stock unit (Sol: $20/qt read as $20/gal)', () => {
    const saved = rate({ price_per_unit: 20, actual_rate: 1, rate_unit: 'gal', unit_size: 'qt' });
    const withQt = [...conv, { unit: 'qt', factor_oz: 32, unit_type: 'liquid' }] as UnitConversion[];
    expect(passPerAcre([saved], none, productOf, withQt)).toEqual({ kind: 'incomplete' });
    expect(passPerAcre([{ ...saved, unit_size: 'gal' }], none, productOf, withQt)).toEqual({ kind: 'per_acre', dollars: 20 });
    expect(passPerAcre([{ ...saved, unit_size: null }], none, productOf, withQt)).toEqual({ kind: 'per_acre', dollars: 20 });
  });

  it('with the screen\'s own completeness check, a hand-typed line with no quantity keeps the pass incomplete', () => {
    const notComplete = (i: ReturnType<typeof line>) => !lineIsComplete(i, productOf(i), conv);
    const typed = rate({ price_per_unit: 10, actual_rate: 64, calc_mode: 'units_direct', total_units_needed: 5 });
    expect(perAcre([typed, rate({ _key: 'b', price_per_unit: 10, actual_rate: 64 })], notComplete)).toEqual({ kind: 'per_acre', dollars: 10 });
    expect(perAcre([{ ...typed, total_units_needed: 0 }], notComplete)).toEqual({ kind: 'incomplete' });
  });

  it('counts a $0 line and ignores lines with no product', () => {
    expect(perAcre([rate({ price_per_unit: 10, actual_rate: 64 }), rate({ _key: 'b', price_per_unit: 0, actual_rate: 64 }),
      rate({ _key: 'c', product_id: '', acres: null })])).toEqual({ kind: 'per_acre', dollars: 5 });
  });

  it('figures $/acre whatever the acres (Mason 2026-12-15): unequal, blank or 0 acres still show it', () => {
    // $10/gal at 64 fl oz is $5.00/acre per line, so two lines are $10.00 at any acres.
    const two = (a: unknown, b: unknown) => [rate({ price_per_unit: 10, actual_rate: 64, acres: a }), rate({ _key: 'b', price_per_unit: 10, actual_rate: 64, acres: b })];
    expect(perAcre(two(200, 400))).toEqual({ kind: 'per_acre', dollars: 10 });
    expect(perAcre(two(100, null))).toEqual({ kind: 'per_acre', dollars: 10 });
    expect(perAcre(two(0, 0))).toEqual({ kind: 'per_acre', dollars: 10 });
    expect(perAcre([rate({ acres: 100, _key: 'x' }), rate({ acres: 90 })], (i) => i._key === 'x')).toEqual({ kind: 'incomplete' });
    expect(perAcre([rate({ product_id: '' })])).toBeNull();
    expect(perAcre([])).toBeNull();
  });

  it('$0.10 + $0.20 + $0.70 totals a $1.00 pass', () => {
    const three = [0.1, 0.2, 0.7].map((total_price) => line({ acres: 8, total_price }));
    expect(passTotal(three)).toBe(1);
  });

  it('totals and counts product lines only; a repeated product counts twice', () => {
    const lines = [line({ total_price: 5 }), line({ _key: 'b', total_price: 7 }), line({ product_id: '', total_price: 99 })];
    expect(passTotal(lines)).toBe(12);
    expect(passLineCount(lines)).toBe(2);
    expect(passAcres([line({ acres: 120 }), line({ acres: 120, calc_mode: 'units_direct' }), line({ product_id: '', acres: null })]))
      .toEqual({ kind: 'common', acres: 120 });
    expect(passAcres([line({ acres: 120 }), line({ acres: 90 })])).toEqual({ kind: 'mixed' });
    expect(passAcres([line({ acres: 120 }), line({ acres: null })])).toBeNull();
  });

  it('never uses cost', () => {
    const a = perAcre([rate({ current_cost: 1 })]);
    expect(a).toEqual(perAcre([rate({ current_cost: 999 })]));
    expect(a?.kind).toBe('per_acre');
  });
});

describe('lineIsComplete (pass price)', () => {
  const conv: UnitConversion[] = [{ unit: 'gal', factor_oz: 128 }, { unit: 'fl oz', factor_oz: 1 }, { unit: 'bad', factor_oz: 0 }] as UnitConversion[];
  const prod = (over: Partial<Product> = {}) => ({ product_form: 'liquid', inventory_unit: 'gal', unit_size: '2.5 gal', ...over }) as Product;
  const rate = (over: Record<string, unknown> = {}) => line({ calc_mode: 'rate_acres', actual_rate: 2, rate_unit: 'gal', ...over }) as never;

  it('a typed quantity needs a quantity > 0', () => {
    expect(lineIsComplete(line({ calc_mode: 'units_direct', total_units_needed: 7 }) as never, undefined, [])).toBe(true);
    expect(lineIsComplete(line({ calc_mode: 'units_direct', total_units_needed: 0 }) as never, prod(), conv)).toBe(false);
  });

  it('a rate line needs a rate > 0 and known units, matched regardless of case', () => {
    expect(lineIsComplete(rate(), prod(), conv)).toBe(true);
    expect(lineIsComplete(rate({ rate_unit: 'GAL' }), prod(), conv)).toBe(true);
    // Matching units still have to be known ones (a legacy 'Jug' would price at the fallback factor 1).
    expect(lineIsComplete(rate({ rate_unit: 'GAL' }), prod(), [])).toBe(false);
    expect(lineIsComplete(rate({ rate_unit: 'Jug' }), prod({ inventory_unit: 'jug' }), conv)).toBe(false);
    expect(lineIsComplete(rate({ rate_unit: 'FL OZ' }), prod(), conv)).toBe(true);
    expect(lineIsComplete(rate({ actual_rate: 0 }), prod(), conv)).toBe(false);
    expect(lineIsComplete(rate(), undefined, conv)).toBe(false);
    // Missing liquid rate unit, unknown stock unit, a zero factor: never the fallback factor 1.
    expect(lineIsComplete(rate({ rate_unit: null }), prod(), conv)).toBe(false);
    expect(lineIsComplete(rate({ rate_unit: 'fl oz' }), prod({ inventory_unit: 'jug' }), conv)).toBe(false);
    expect(lineIsComplete(rate({ rate_unit: 'bad' }), prod(), conv)).toBe(false);
  });

  it('seed and each: a blank rate unit is the stock unit', () => {
    expect(lineIsComplete(rate({ rate_unit: '' }), prod({ product_form: 'seed', inventory_unit: 'bag' }), [])).toBe(true);
    expect(lineIsComplete(rate({ rate_unit: null }), prod({ product_form: 'each', inventory_unit: 'Each' }), [])).toBe(true);
    expect(lineIsComplete(rate({ rate_unit: '' }), prod({ product_form: 'seed', inventory_unit: null as never }), [])).toBe(false);
  });
});

describe('copyMessage', () => {
  it('names the copy, says Just quoting, and counts copied, changed and omitted lines separately', () => {
    expect(copyMessage('Burndown (copy)', 3, 0, 0)).toEqual({ tone: 'success',
      text: 'Added "Burndown (copy)" as Just quoting with 3 product lines. Save the quote to keep it.' });
    expect(copyMessage('Burndown (copy)', 1, 1, 2)).toEqual({ tone: 'warning',
      text: 'Added "Burndown (copy)" as Just quoting with 1 product line. 1 price changed to today\'s price. 2 lines left out: the product is turned off. Check the prices, then save.' });
    expect(copyMessage('Burndown (copy)', 0, 0, 2).text)
      .toBe('Added "Burndown (copy)" as Just quoting with 0 product lines. 2 lines left out: the product is turned off. Add a product to it before you save.');
  });

describe('Fill after a product change (Luna round 2)', () => {
  it('a box-filled line whose product changed is left for the rep to check', () => {
    const items = [{ _key: 'k', product_id: 'p2', acres: 120, acres_source: 'typed' as const, acres_prefill: 'product_changed' }];
    const { changed } = fillBlankAcres(items, 80, new Map([['k', 120]]));
    expect(changed).toEqual([]);
  });
});

});

describe('lineMoveBlockedReason (Mason, 2026-12-17: rearrange the products in a section)', () => {
  const lines = [{ _key: 'a' }, { _key: 'b' }, { _key: 'c' }];
  it('lets a line move inside a draft section, up to its ends', () => {
    expect(lineMoveBlockedReason(lines, 'b', 'up', false, false)).toBeNull();
    expect(lineMoveBlockedReason(lines, 'b', 'down', false, false)).toBeNull();
    expect(lineMoveBlockedReason(lines, 'a', 'up', false, false)).toBe('Already the first product.');
    expect(lineMoveBlockedReason(lines, 'c', 'down', false, false)).toBe('Already the last product.');
    expect(lineMoveBlockedReason([lines[0]], 'a', 'down', false, false)).toBe('This is the only product in the section.');
  });
  it('keeps the order of a scheduled section and of a sent quote', () => {
    expect(lineMoveBlockedReason(lines, 'b', 'up', true, false)).toBe('A section with a scheduled job keeps its order.');
    expect(lineMoveBlockedReason(lines, 'b', 'up', false, true)).toBe('Products on a sent quote keep their order.');
  });
});
