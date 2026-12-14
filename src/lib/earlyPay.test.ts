import { describe, expect, it } from 'vitest';
import { earlyPayBlockedWhy, earlyPayLine, earlyPayMatch, earlyPayPdfLines, earlyPayTotal, formatEarlyPayDate, prepayFullCents } from './earlyPay';

// CS-2026-0037: $1,237.00 owed, $24.74 off if paid in full by Dec 11, 2026 (M5, the approved mockup).
const base = { invoiceType: 'chemical_sale', balanceCents: 123700, offerCents: 2474, discountDate: '2026-12-11', paymentDate: '2026-12-09' };

describe('earlyPayLine (Record Payment, one line per invoice)', () => {
  it('offers the discounted amount when nothing is allocated', () => {
    expect(earlyPayLine({ ...base, allocatedCents: 0, unallocatedCents: 200000 }))
      .toEqual({ kind: 'offer', offerCents: 2474, discountDate: '2026-12-11', fillCents: 121226, canFill: true });
  });
  it('says the check is used up when Fill would over-allocate', () => {
    expect(earlyPayLine({ ...base, allocatedCents: 0, unallocatedCents: 0 })).toMatchObject({ kind: 'offer', canFill: false });
  });
  it('is filled when the allocation is exactly the discounted amount', () => {
    expect(earlyPayLine({ ...base, allocatedCents: 121226, unallocatedCents: 0 }))
      .toEqual({ kind: 'filled', offerCents: 2474, filledCents: 121226 });
  });
  it('warns on a near miss and on paying the full price', () => {
    expect(earlyPayLine({ ...base, allocatedCents: 123000, unallocatedCents: 0 }))
      .toEqual({ kind: 'near_miss', offerCents: 2474, owingCents: 700, fillCents: 121226, toPrepayCents: 1774, canFill: true });
    expect(earlyPayLine({ ...base, allocatedCents: 123700, unallocatedCents: 0 }))
      .toMatchObject({ kind: 'near_miss', owingCents: 0, toPrepayCents: 2474 });
  });
  it('omits the prepay promise when the check does not cover what is allocated', () => {
    expect(earlyPayLine({ ...base, allocatedCents: 123000, unallocatedCents: -23000 })).toMatchObject({ kind: 'near_miss', toPrepayCents: 0 });
  });
  it('says why when the database has ruled the offer out, and offers nothing once taken', () => {
    expect(earlyPayLine({ ...base, blocked: 'late', allocatedCents: 0, unallocatedCents: 999999 }))
      .toEqual({ kind: 'blocked', reason: 'late', discountDate: '2026-12-11' });
    expect(earlyPayLine({ ...base, takenCents: 2474, allocatedCents: 0, unallocatedCents: 999999 }).kind).toBe('none');
  });
  it('names the rest on a part payment', () => {
    expect(earlyPayLine({ ...base, allocatedCents: 50000, unallocatedCents: 0 }))
      .toEqual({ kind: 'part', restCents: 71226, discountDate: '2026-12-11' });
  });
  it('ends when the payment date is after the discount date', () => {
    expect(earlyPayLine({ ...base, paymentDate: '2026-12-12', allocatedCents: 121226, unallocatedCents: 0 }))
      .toEqual({ kind: 'ended', discountDate: '2026-12-11', paymentDate: '2026-12-12' });
    expect(earlyPayLine({ ...base, paymentDate: '2026-12-11', allocatedCents: 0, unallocatedCents: 999999 }).kind).toBe('offer');
  });
  it('shows nothing without a usable offer or on another invoice type', () => {
    expect(earlyPayLine({ ...base, offerCents: 0, allocatedCents: 0, unallocatedCents: 0 }).kind).toBe('none');
    expect(earlyPayLine({ ...base, discountDate: null, allocatedCents: 0, unallocatedCents: 0 }).kind).toBe('none');
    expect(earlyPayLine({ ...base, invoiceType: 'field_application', allocatedCents: 0, unallocatedCents: 0 }).kind).toBe('none');
    // An offer equal to the balance left can no longer be reached by a payment.
    expect(earlyPayLine({ ...base, balanceCents: 2474, allocatedCents: 0, unallocatedCents: 9999 }).kind).toBe('none');
  });
});

describe('earlyPayMatch and earlyPayTotal', () => {
  const rows = [
    { id: 'a', number: 'CS-2026-0029', ...base, offerCents: 0, allocatedCents: 0 },
    { id: 'b', number: 'CS-2026-0037', ...base, allocatedCents: 64000 },
  ];
  it('finds the one invoice the check pays in full with its discount, unless already filled', () => {
    expect(earlyPayMatch(121226, rows)).toEqual({ id: 'b', number: 'CS-2026-0037', fillCents: 121226 });
    expect(earlyPayMatch(121226, [{ ...rows[1], allocatedCents: 121226 }])).toBeNull();
    expect(earlyPayMatch(121226, [{ ...rows[1], paymentDate: '2026-12-12' }])).toBeNull();
    // Two invoices the check could pay: no single match, even after one is filled.
    expect(earlyPayMatch(121226, [{ ...rows[1], allocatedCents: 121226 }, { ...rows[1], id: 'c', number: 'CS-2026-0038', allocatedCents: 0 }])).toBeNull();
    expect(earlyPayMatch(121226, [{ ...rows[1], blocked: 'late' }])).toBeNull();
    expect(earlyPayMatch(100, rows)).toBeNull();
  });
  it('totals the discounts the filled rows will take', () => {
    expect(earlyPayTotal([{ ...rows[1], allocatedCents: 121226 }, rows[0]])).toBe(2474);
  });
});

describe('PDF wording', () => {
  it('offers before payment, ends after the date, names the discount once taken', () => {
    const d = { offerCents: 2474, discountDate: '2026-12-11', balanceCents: 123700, takenCents: 0, takenOn: null };
    expect(earlyPayPdfLines(d, '2026-12-09')).toEqual({ note: 'Early-pay discount: $24.74 if paid in full by 12/11/2026 (pay $1,212.26).', row: null });
    expect(earlyPayPdfLines(d, '2026-12-12')).toEqual({ note: 'Early-pay discount ended 12/11/2026.', row: null });
    expect(earlyPayPdfLines({ ...d, balanceCents: 0, takenCents: 2474, takenOn: '2026-12-09' }, '2026-12-20'))
      .toEqual({ note: null, row: { label: 'Early-pay discount (paid 12/9, by 12/11)', cents: 2474 } });
    expect(earlyPayPdfLines({ ...d, offerCents: 0, discountDate: null }, '2026-12-09')).toEqual({ note: null, row: null });
  });
  it('formats dates for screens', () => {
    expect(formatEarlyPayDate('2026-12-11')).toBe('Dec 11, 2026');
  });
});

// 8 Dec (Sol MED 20 / Mason LOW 13; Mason MED 4; Sol H1/H2).
describe('8 Dec fixes', () => {
  it('a near-miss Fill is off when the check cannot fund it, and the prepay share is what is left after Fill', () => {
    // $1,000.00 check, $1,230.00 allocated: after Fill $1,212.26 the check is still $212.26 short.
    expect(earlyPayLine({ ...base, allocatedCents: 123000, unallocatedCents: -23000 })).toMatchObject({ kind: 'near_miss', canFill: false, toPrepayCents: 0 });
    // $1,220.00 check, $1,230.00 allocated: Fill leaves $7.74 for prepay.
    expect(earlyPayLine({ ...base, allocatedCents: 123000, unallocatedCents: -1000 })).toMatchObject({ kind: 'near_miss', canFill: true, toPrepayCents: 774 });
  });
  it('prepay Full pays in full with the discount while the offer is open and the bucket covers it', () => {
    const offer = { offerCents: 2474, discountDate: '2026-12-11' };
    expect(prepayFullCents({ balanceCents: 123700, pendingCents: 0, bucketCents: 300000 }, offer, '2026-12-09')).toEqual({ cents: 121226, discountCents: 2474 });
    expect(prepayFullCents({ balanceCents: 123700, pendingCents: 50000, bucketCents: 300000 }, offer, '2026-12-11')).toEqual({ cents: 71226, discountCents: 2474 });
    // Too little in the bucket, the date passed, or no offer: the whole rest, as before.
    expect(prepayFullCents({ balanceCents: 123700, pendingCents: 0, bucketCents: 100000 }, offer, '2026-12-09')).toEqual({ cents: 100000, discountCents: 0 });
    expect(prepayFullCents({ balanceCents: 123700, pendingCents: 0, bucketCents: 300000 }, offer, '2026-12-12')).toEqual({ cents: 123700, discountCents: 0 });
    expect(prepayFullCents({ balanceCents: 123700, pendingCents: 0, bucketCents: 300000 }, null, '2026-12-09')).toEqual({ cents: 123700, discountCents: 0 });
  });
  it('names the new reasons an offer is blocked', () => {
    expect(earlyPayBlockedWhy('late_credit', '2026-12-11')).toBe('a credit was applied to this invoice after Dec 11, 2026');
    expect(earlyPayBlockedWhy('month_closed', '2026-12-11')).toBe("today's accounting month is closed");
  });
  it('the PDF prints no offer the database has ruled out (Sol H6, Mason MED 1)', () => {
    expect(earlyPayPdfLines({ offerCents: 2474, discountDate: '2026-12-11', balanceCents: 113700, takenCents: 0, takenOn: null, blocked: 'write_off' }, '2026-12-09'))
      .toEqual({ note: null, row: null });
  });
});

describe('8 Dec final Sol fixes (S1, S4)', () => {
  it('says what is still owed when a filled discount was not taken, and nothing when it was', async () => {
    const { earlyPayMissedText, earlyPayBlockedWhy } = await import('./earlyPay');
    const read = { offer_cents: 2474, taken_cents: 0, blocked: null, discount_date: '2026-12-11' };
    expect(earlyPayMissedText({ ...read, taken_cents: 2474 }, 2474)).toBeNull();
    expect(earlyPayMissedText({ ...read, offer_cents: 0, discount_date: null }, 2474)).toBe('Offer withdrawn; $24.74 still owed');
    expect(earlyPayMissedText({ ...read, blocked: 'month_closed' }, 2474))
      .toBe("Early-pay discount not taken (today's accounting month is closed); $24.74 still owed");
    expect(earlyPayMissedText(read, 2474)).toBe('Early-pay discount not taken; $24.74 still owed');
    expect(earlyPayBlockedWhy('offer_unapproved', '2026-12-11')).toBe('the offer was not set by an admin');
  });
});

describe('8 Dec final Sol F2', () => {
  it('prepay Full adds nothing when pending allocations already pay the invoice down to its offer', () => {
    const offer = { offerCents: 2474, discountDate: '2026-12-11' };
    expect(prepayFullCents({ balanceCents: 123700, pendingCents: 121226, bucketCents: 300000 }, offer, '2026-12-09'))
      .toEqual({ cents: 0, discountCents: 2474 });
    // Nothing pending: Full pays the rest as before (Sol narrow LOW).
    expect(prepayFullCents({ balanceCents: 2474, pendingCents: 0, bucketCents: 10000 }, offer, '2026-12-09'))
      .toEqual({ cents: 2474, discountCents: 0 });
  });
});
