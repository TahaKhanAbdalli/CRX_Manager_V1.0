import { describe, it, expect } from 'vitest';
import { duplicateCheckMessage, parseDuplicateDetail, readDuplicateOutcome } from './paymentDuplicate';

const match = (over: object = {}) => ({
  kind: 'payment', payment_date: '2026-10-05', total_cents: 50000, matched_number: '1234', shown_number: '1234', shown_differs: false, ...over,
});
const detail = (over: object = {}) => JSON.stringify({
  kind: 'payment', payment_date: '2026-10-05', match_count: 1, matches: [match()], match_token: 'tok', ...over,
});
const refusal = (details: unknown) => ({ code: 'P0001', message: 'DUPLICATE_CHECK_RECEIPT: same check', details });

describe('readDuplicateOutcome', () => {
  it('ignores every other error', () => {
    expect(readDuplicateOutcome({ message: 'STALE_INVOICE_LIST: changed' })).toBeNull();
    expect(readDuplicateOutcome(new Error('Failed to fetch'))).toBeNull();
    expect(readDuplicateOutcome(null)).toBeNull();
  });

  it('reads the token and matches from the DETAIL', () => {
    const outcome = readDuplicateOutcome(refusal(detail()));
    expect(outcome?.refusal).toEqual({
      token: 'tok', matchCount: 1,
      matches: [{ kind: 'payment', paymentDate: '2026-10-05', totalCents: 50000, matchedNumber: '1234', shownNumber: '1234', shownDiffers: false }],
    });
  });

  it.each([
    ['missing', undefined],
    ['not json', 'oops'],
    ['an array', '[]'],
    ['malformed effective date', detail({ effective_payment_date: 'invalid' })],
    ['no token', detail({ match_token: undefined })],
    ['an empty token', detail({ match_token: '' })],
    ['no matches', detail({ matches: [] })],
    ['a match without a total', detail({ matches: [{ kind: 'payment' }] })],
  ])('a %s DETAIL is still the duplicate refusal, with no Record Anyway', (_name, details) => {
    expect(readDuplicateOutcome(refusal(details))).toEqual({ refusal: null, nonCheck: false });
  });
});

describe('parseDuplicateDetail', () => {
  const redacted = (over: object = {}) => JSON.stringify({
    kind: 'receipt', payment_date: null, match_count: null, matches: [], redacted: true, match_token: 'tok',
    entered: [{ field: 'reference', number: '111' }], ...over,
  });

  it('reads a redacted refusal: the token and the entries that matched, no receipts and no count', () => {
    expect(parseDuplicateDetail(redacted())).toEqual({
      token: 'tok', matchCount: null, matches: [], entered: [{ field: 'reference', number: '111' }],
    });
    expect(parseDuplicateDetail(redacted({ matches: [match()] }))).toBeNull();
    expect(parseDuplicateDetail(redacted({ match_token: '' }))).toBeNull();
  });

  it('never invents an entry the database did not send', () => {
    expect(parseDuplicateDetail(redacted({ entered: [{ field: 'memo', number: '1' }, { field: 'reference', number: ' ' }] }))?.entered)
      .toBeUndefined();
  });

  it('never reports fewer matches than it lists', () => {
    expect(parseDuplicateDetail(detail({ match_count: 0 }))?.matchCount).toBe(1);
    expect(parseDuplicateDetail(detail({ match_count: 9 }))?.matchCount).toBe(9);
  });
});

describe('duplicateCheckMessage', () => {
  it('names the earlier receipt, its date and its number', () => {
    const text = duplicateCheckMessage({ refusal: parseDuplicateDetail(detail()) });
    expect(text).toContain('a receipt with this check number and amount');
    expect(text).toContain('1. A $500.00 payment dated 10/5/2026.');
  });

  it('says so when Payment History shows a different number', () => {
    const text = duplicateCheckMessage({ refusal: parseDuplicateDetail(detail({ matches: [match({ shown_number: 'A-1234', shown_differs: true })] })) });
    expect(text).toContain('Payment History shows its number as A-1234.');
  });

  it('lists the matches sent and counts the rest', () => {
    const five = Array.from({ length: 5 }, (_, i) => match({ total_cents: 50000 + i }));
    const text = duplicateCheckMessage({ refusal: parseDuplicateDetail(detail({ match_count: 8, matches: five })) });
    expect(text).toContain('8 receipts');
    expect(text).toContain('And 3 more.');
    expect((text.match(/\d\. A \$/g) ?? []).length).toBe(5);
  });

  it('starts with the number the person typed', () => {
    const text = duplicateCheckMessage({ refusal: parseDuplicateDetail(detail()) }, ' #1234 ');
    expect(text.startsWith('You entered check number #1234. ')).toBe(true);
    expect(duplicateCheckMessage({ refusal: parseDuplicateDetail(detail()) })).not.toContain('You entered');
  });

  it('names the entry that matched, not the first field typed (Sol r2)', () => {
    const refusal = parseDuplicateDetail(detail({ entered: [{ field: 'reference', number: '111' }] }));
    const text = duplicateCheckMessage({ refusal }, '222');
    expect(text.startsWith('You entered reference number 111. ')).toBe(true);
    expect(text).not.toContain('222');
    expect(text).toContain('a receipt with this reference number and amount');
  });

  it('shows a redacted refusal without any receipt or count', () => {
    const refusal = parseDuplicateDetail(JSON.stringify({
      kind: 'receipt', match_count: null, matches: [], redacted: true, match_token: 'tok',
      entered: [{ field: 'check_number', number: '222' }, { field: 'reference', number: '222' }],
    }));
    const text = duplicateCheckMessage({ refusal });
    expect(text).toBe('You entered check number 222 and reference number 222. This customer already has at least one receipt with '
      + 'this number and amount. Check Payment History first, or ask an admin to check it. Record it again only if this is a different check.');
    expect(text).not.toMatch(/\$|dated|1\. /);
  });

  it('falls back to plain words without a usable detail', () => {
    expect(duplicateCheckMessage({ refusal: null })).toContain('already has a receipt with this check number and amount');
  });
});
