import { describe, it, expect } from 'vitest';
import { primaryAction, lineNeedsRemoveConfirm, removeSectionMessage, sectionDrawnBlockReason, sectionNeedsRemoveConfirm, todaysPricesMessage } from './quoteBuilderView';

describe('sectionNeedsRemoveConfirm', () => {
  const blank = { saved: false, name: 'Section 3', anyLineNeedsConfirm: false, notes: [null, null], fieldId: null, neededBy: null, timing: null, confidence: null };
  it('skips a new, untouched section', () => {
    expect(sectionNeedsRemoveConfirm(blank)).toBe(false);
  });
  it('asks once anything was entered or the section is saved', () => {
    expect(sectionNeedsRemoveConfirm({ ...blank, saved: true })).toBe(true);
    expect(sectionNeedsRemoveConfirm({ ...blank, name: 'Pre-emerge corn' })).toBe(true);
    expect(sectionNeedsRemoveConfirm({ ...blank, anyLineNeedsConfirm: true })).toBe(true);
    expect(sectionNeedsRemoveConfirm({ ...blank, notes: ['', null] })).toBe(true);
    expect(sectionNeedsRemoveConfirm({ ...blank, fieldId: 'f1' })).toBe(true);
    expect(sectionNeedsRemoveConfirm({ ...blank, neededBy: '2027-04-01' })).toBe(true);
    expect(sectionNeedsRemoveConfirm({ ...blank, timing: 'pre_plant' })).toBe(true);
    expect(sectionNeedsRemoveConfirm({ ...blank, confidence: 'maybe' })).toBe(true);
  });
});

describe('removeSectionMessage', () => {
  it('names the section and its lines', () => {
    expect(removeSectionMessage({ name: 'Pre-emerge corn', lineCount: 6, booked: false, held: false }))
      .toBe('Remove section "Pre-emerge corn" and its 6 lines?');
    expect(removeSectionMessage({ name: ' ', lineCount: 1, booked: false, held: false }))
      .toBe('Remove section "Untitled section" and its 1 line?');
    expect(removeSectionMessage({ name: 'Burndown', lineCount: 0, booked: false, held: false }))
      .toBe('Remove section "Burndown"?');
  });
  it('says what saving changes on a booked quote, and the held stock only when held now', () => {
    const maybe = removeSectionMessage({ name: 'Burndown', lineCount: 2, booked: true, held: false });
    expect(maybe).toContain("takes these lines off the grower's booking.");
    expect(maybe).toContain('Save may refuse and say why.');
    expect(maybe).not.toContain('stock');
    expect(removeSectionMessage({ name: 'Burndown', lineCount: 2, booked: true, held: true }))
      .toContain('lets go of the stock held for it');
  });
});

const base = { isNew: false, unsentChange: null, canConvert: false, canDraw: false } as const;

describe('primaryAction', () => {
  it('previews for new and draft', () => {
    expect(primaryAction({ ...base, isNew: true, status: 'draft' })).toBe('preview');
    expect(primaryAction({ ...base, status: 'draft' })).toBe('preview');
  });
  it('creates an order for sent and clean revised', () => {
    expect(primaryAction({ ...base, status: 'sent' })).toBe('createOrder');
    expect(primaryAction({ ...base, status: 'revised' })).toBe('createOrder');
  });
  it('previews for revised with an unsent change', () => {
    for (const u of ['prices', 'unreadable', 'customer'] as const) {
      expect(primaryAction({ ...base, status: 'revised', unsentChange: u })).toBe('preview');
    }
  });
  it('accepted creates an order only when it can convert', () => {
    expect(primaryAction({ ...base, status: 'accepted', canConvert: true })).toBe('createOrder');
    expect(primaryAction({ ...base, status: 'accepted' })).toBeNull();
  });
  it('has no green action for ended states', () => {
    for (const status of ['declined', 'expired', 'cancelled', 'closed_short', 'closed_by_application'] as const) {
      expect(primaryAction({ ...base, status, canConvert: true })).toBeNull();
    }
  });
});

describe('lineNeedsRemoveConfirm', () => {
  it('is false for a blank line', () => {
    expect(lineNeedsRemoveConfirm({ product_id: null, units_needed: null })).toBe(false);
    expect(lineNeedsRemoveConfirm({ product_id: null, units_needed: 0 })).toBe(false);
  });
  it('is true with a product or a quantity', () => {
    expect(lineNeedsRemoveConfirm({ product_id: 'p1', units_needed: null })).toBe(true);
    expect(lineNeedsRemoveConfirm({ product_id: null, units_needed: 5 })).toBe(true);
  });
  it('is true for a productless line with other edits', () => {
    expect(lineNeedsRemoveConfirm({ product_id: null, units_needed: null, edited: true })).toBe(true);
    expect(lineNeedsRemoveConfirm({ product_id: null, units_needed: null, edited: false })).toBe(false);
  });
});

describe('todaysPricesMessage', () => {
  const t = { beforeTotal: 14380, afterTotal: 14422.5, tier: 1 };
  it('counts changed lines and formats the given totals', () => {
    expect(todaysPricesMessage({ ...t, changedCount: 3 })).toEqual({
      title: "3 lines now use today's Tier 1 prices",
      body: 'Total went from $14,380.00 to $14,422.50. Save draft to keep it.',
    });
  });
  it('says nothing changed', () => {
    expect(todaysPricesMessage({ ...t, changedCount: 0 })).toEqual({
      title: "Prices already match today's Tier 1 prices",
      body: 'Nothing changed.',
    });
  });
  it('uses singular for one line', () => {
    expect(todaysPricesMessage({ ...t, changedCount: 1, tier: 2 }).title).toBe("1 line now uses today's Tier 2 prices");
  });
});

describe('sectionDrawnBlockReason', () => {
  const atrazine = { product_id: 'p-atz', name: 'Atrazine', unit: 'Gal', drawn: 12 };
  const line = (product_id: string | null, units: number | null) => ({ product_id, units });
  it('blocks when the other sections no longer cover what was drawn', () => {
    expect(sectionDrawnBlockReason({ section: [line('p-atz', 20)], others: [], drawn: [atrazine] }))
      .toBe('12 Gal of Atrazine was already drawn from this booking, so this section stays.');
    expect(sectionDrawnBlockReason({ section: [line('p-atz', 20)], others: [line('p-atz', 11.99)], drawn: [atrazine] })).not.toBeNull();
    // Save compares the drawn figure exactly: a sliver over what is left still blocks.
    expect(sectionDrawnBlockReason({ section: [line('p-atz', 20)], others: [line('p-atz', 12)], drawn: [{ ...atrazine, drawn: 12.004 }] })).not.toBeNull();
  });
  it('allows when another section covers the drawn amount', () => {
    expect(sectionDrawnBlockReason({ section: [line('p-atz', 20)], others: [line('p-atz', 12)], drawn: [atrazine] })).toBeNull();
    // Float sums settle to hundredths: 4.1 + 7.9 covers 12.
    expect(sectionDrawnBlockReason({ section: [line('p-atz', 20)], others: [line('p-atz', 4.1), line('p-atz', 7.9)], drawn: [atrazine] })).toBeNull();
  });
  it('ignores products the section does not book, undrawn products, and empty lines', () => {
    expect(sectionDrawnBlockReason({ section: [line('p-other', 5), line('p-atz', 0), line(null, 3)], others: [], drawn: [atrazine] })).toBeNull();
    expect(sectionDrawnBlockReason({ section: [line('p-atz', 5)], others: [], drawn: [{ ...atrazine, drawn: 0 }] })).toBeNull();
    expect(sectionDrawnBlockReason({ section: [line('p-atz', 5)], others: [], drawn: [] })).toBeNull();
  });
  it('names the product furthest short, without a unit when it has none', () => {
    const glyphosate = { product_id: 'p-gly', name: 'Glyphosate', unit: null, drawn: 30.5 };
    expect(sectionDrawnBlockReason({ section: [line('p-atz', 20), line('p-gly', 40)], others: [line('p-gly', 10)], drawn: [atrazine, glyphosate] }))
      .toBe('30.5 of Glyphosate was already drawn from this booking, so this section stays.');
  });
});
