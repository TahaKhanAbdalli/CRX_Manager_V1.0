import { beforeEach, describe, expect, it, vi } from 'vitest';

const { rpcSpy, captureSpy } = vi.hoisted(() => ({ rpcSpy: vi.fn(), captureSpy: vi.fn() }));
vi.mock('./db', async (importOriginal) => ({ ...(await importOriginal<typeof import('./db')>()), supabase: { rpc: rpcSpy } }));
vi.mock('./sentry', () => ({ Sentry: { captureException: captureSpy } }));

import {
  daysBetween, dueHelp, earlierInvoiceWarning, openingErrors, openingLineText, parseOpeningAmount, previewText, sendOpeningBalance,
} from './openingBalances';

const closed = [{ period_start: '2026-11-01', period_end: '2026-11-30' }];
const today = '2026-12-14';

describe('M14 opening balance rules', () => {
  it('refuses $0 and a closed or future as-of date before the server does', () => {
    expect(openingErrors({ amountCents: 0, asOf: '2026-11-30', today, closed })).toEqual({
      amount: 'Enter an amount above $0.00.',
      asOf: 'November is closed. Use Dec 1 to today.',
    });
    expect(openingErrors({ amountCents: null, asOf: '2026-12-15', today, closed })).toEqual({
      amount: 'Enter an amount with no more than two decimal places.',
      asOf: "Can't be after today.",
    });
    expect(openingErrors({ amountCents: 80000, asOf: today, today, closed })).toEqual({});
    expect(openingErrors({ amountCents: 80000, asOf: '0026-12-14', today, closed }).asOf).toBe('Check the year: dates before 01/01/2000 are not accepted.');
    // An opening credit is dated in the current month; an owed balance may be backdated in an open month.
    expect(openingErrors({ amountCents: 15000, asOf: '2026-11-20', today, closed: [], kind: 'credit' }).asOf).toBe('An opening credit is dated in this month.');
    expect(openingErrors({ amountCents: 15000, asOf: '2026-11-20', today, closed: [], kind: 'owed' })).toEqual({});
    expect(openingErrors({ amountCents: 100_000_000_001, asOf: today, today, closed }).amount).toBe('Enter at most $1,000,000,000.00.');
  });

  it('says how far past due an old due date is', () => {
    expect(daysBetween('2026-10-01', today)).toBe(74);
    expect(dueHelp('2026-10-01', today, today)).toBe('74 days past due. Opening balances draw no finance charge.');
    expect(dueHelp(null, today, today)).toMatch(/^Leave it as the as-of date/);
  });

  it('previews what the save will do, for each choice', () => {
    expect(previewText('owed', 'Cedar Bend Farms', 80000)).toBe('Cedar Bend Farms will owe $800.00 more. Shows on statements and aging. Not counted as sales.');
    expect(previewText('credit', 'Cedar Bend Farms', 15000)).toBe('Becomes $150.00 of prepay credit, labelled "Opening balance". It pays later invoices like any prepay. Not counted as cash received.');
  });

  it('names who entered it only when given a name (admins)', () => {
    const owed = { kind: 'owed' as const, cents: 80000, day: today, enteredBy: 'Mason Wells', invoiceId: 'i1', invoiceNumber: 'INV-2026-0123', active: true };
    expect(openingLineText(owed, 'Mason Wells')).toBe('Opening balance $800.00 owed · Dec 14 by Mason Wells');
    expect(openingLineText({ ...owed, kind: 'credit', cents: 15000 }, null)).toBe('Opening balance $150.00 in credit · Dec 14');
  });

  it('warns when a CRX invoice is dated on or before the as-of date, and offers the day before when it is open', () => {
    expect(earlierInvoiceWarning('2026-12-10', today, closed, today)).toEqual({
      text: 'This customer has a CRX invoice dated Dec 10. Date this before Dec 10 so payments clear it first.', useDay: '2026-12-09',
    });
    expect(earlierInvoiceWarning('2026-12-01', today, closed, today)?.useDay).toBeNull();
    expect(earlierInvoiceWarning('2026-12-10', '2026-12-09', closed, today)).toBeNull();
    expect(earlierInvoiceWarning(null, today, closed, today)).toBeNull();
  });

  it('reads a pasted Chem Man figure and refuses a sign or a format it cannot read (Mason review MED 1)', () => {
    expect(parseOpeningAmount('1,250.00')).toEqual({ cents: 125000 });
    expect(parseOpeningAmount(' $800 ')).toEqual({ cents: 80000 });
    expect(parseOpeningAmount('')).toEqual({ cents: 0 });
    const sign = 'Enter the amount without a minus sign or brackets. For money the customer has with you, pick "Is in credit".';
    expect(parseOpeningAmount('-1,250.00')).toEqual({ cents: null, error: sign });
    expect(parseOpeningAmount('(1,250.00)')).toEqual({ cents: null, error: sign });
    expect(parseOpeningAmount('$-5')).toEqual({ cents: null, error: sign });
    const format = 'Enter a plain dollar amount, such as 1,250.00.';
    for (const bad of ['1e5', 'abc', '12-34', '1.2.3']) expect(parseOpeningAmount(bad)).toEqual({ cents: null, error: format });
    // Commas must group thousands (Luna r7 MED): "1,2,3" is a typo, not $123.00.
    for (const bad of ['1,2,3', '12,50.00', '1,25', ',500', '1,,000']) expect(parseOpeningAmount(bad)).toEqual({ cents: null, error: format });
    expect(parseOpeningAmount('1,000,000.5')).toEqual({ cents: 100000050 });
    expect(parseOpeningAmount('$ 12,500')).toEqual({ cents: 1250000 });
    // Only a leading "$" and surrounding spaces are stripped (Sol r8 H4): two pasted figures are never joined.
    for (const bad of ['$10 $20', '10\n20', '1 000', '10$', '$$10']) expect(parseOpeningAmount(bad)).toEqual({ cents: null, error: format });
    expect(parseOpeningAmount('  $1,250.00\n')).toEqual({ cents: 125000 });
    expect(parseOpeningAmount('1.999')).toEqual({ cents: null, error: 'Enter an amount with no more than two decimal places.' });
    // The field error is the parser's, not "above $0.00".
    expect(openingErrors({ amountCents: null, amountError: format, asOf: today, today, closed }).amount).toBe(format);
  });
});

describe('sendOpeningBalance sorts the database answer', () => {
  const params = { p_customer_id: 'c1', p_kind: 'owed' as const, p_amount_cents: 80000, p_as_of: '2026-12-14', p_idempotency_key: 'k1', p_allow_duplicate: false };
  const reply = (message: string) => rpcSpy.mockResolvedValueOnce({ data: null, error: { message } });
  beforeEach(() => { rpcSpy.mockReset(); captureSpy.mockReset(); });

  it('a save: ok with its invoice number', async () => {
    rpcSpy.mockResolvedValueOnce({ data: { kind: 'owed', customer_id: 'c1', amount_cents: 80000, as_of: '2026-12-14', invoice_id: 'i1', invoice_number: 'INV-1' }, error: null });
    await expect(sendOpeningBalance(params)).resolves.toEqual({ kind: 'ok', invoiceNumber: 'INV-1' });
    expect(rpcSpy).toHaveBeenCalledWith('record_opening_balance', params);
    // A reply for another customer or amount, or without the invoice, is an unknown outcome (Sol r8 MED).
    for (const odd of [{ invoice_number: 'INV-1' }, { kind: 'owed', customer_id: 'c2', amount_cents: 80000, invoice_id: 'i1' },
      { kind: 'owed', customer_id: 'c1', amount_cents: 80000, prepay_credit_id: 'p1' },
      { kind: 'owed', customer_id: 'c1', amount_cents: 80000, as_of: '2026-12-01', invoice_id: 'i1' }, // another day (Sol r9)
      { kind: 'owed', customer_id: 'c1', amount_cents: 80000, as_of: '2026-12-14', invoice_id: '' }]) {
      rpcSpy.mockResolvedValueOnce({ data: odd, error: null });
      await expect(sendOpeningBalance(params)).resolves.toMatchObject({ kind: 'refused', unknown: true });
    }
  });
  it('already recorded: the tick, no report', async () => {
    reply('OPENING_BALANCE_DUPLICATE: same kind, amount and as-of date');
    await expect(sendOpeningBalance(params)).resolves.toEqual({ kind: 'duplicate' });
    expect(captureSpy).not.toHaveBeenCalled();
  });
  it('a voided replay: a plain refusal that asks for a new key', async () => {
    reply('OPENING_BALANCE_REPLAY_VOIDED');
    await expect(sendOpeningBalance(params)).resolves.toMatchObject({ kind: 'refused', unknown: false, replayVoided: true });
    expect(captureSpy).not.toHaveBeenCalled();
  });
  it('a plain refusal (expired session, missing key, locked, closed month): nothing saved, no lock, no report', async () => {
    for (const msg of ['AUTH_REQUIRED', 'IDEMPOTENCY_KEY_REQUIRED: record_opening_balance', 'OPENING_BALANCE_LOCKED: posted', 'Date 2026-11-02 falls in closed accounting period']) {
      reply(msg);
      const r = await sendOpeningBalance(params);
      expect(r).toMatchObject({ kind: 'refused', unknown: false, beforeReceipt: /^(AUTH|IDEMP)/.test(msg) });
      expect(r.kind === 'refused' && r.text).toMatch(/^Nothing was saved\./);
    }
    expect(captureSpy).not.toHaveBeenCalled();
  });
  it('an unknown error: may have saved, the form locks, Sentry hears of it', async () => {
    reply('connection reset');
    const r = await sendOpeningBalance(params);
    expect(r).toMatchObject({ kind: 'refused', unknown: true });
    expect(r.kind === 'refused' && r.text).toMatch(/^This may or may not have saved/);
    expect(captureSpy).toHaveBeenCalledTimes(1);
  });
});
