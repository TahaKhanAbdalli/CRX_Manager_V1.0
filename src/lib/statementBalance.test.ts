import { describe, it, expect } from 'vitest';
import { getStatementAccountPosition, reminderCoveredByCredit } from './statementBalance';
import type { DetailedStatementData } from '../types';

/**
 * getStatementAccountPosition is the fail-closed gate between a statement RPC
 * payload and a customer-facing document. A legacy payload missing the balance
 * disclosure fields must THROW rather than render a statement with a wrong or
 * absent account position — so the throw is the behavior under test, not an edge case.
 */
const base = {
  outstanding_balance_cents: 250_00,
  open_credit_cents: 50_00,
  net_account_position_cents: 200_00,
  prepay_available_cents: 0,
  amount_due_cents: 200_00,
} as unknown as DetailedStatementData;

describe('getStatementAccountPosition', () => {
  it('refuses a payload whose net account position is not gross less credit memos', () => {
    expect(() => getStatementAccountPosition({ ...base, net_account_position_cents: 199_99 } as DetailedStatementData)).toThrow();
  });

  it('returns the authoritative figures from a complete payload', () => {
    expect(getStatementAccountPosition(base)).toEqual({
      grossOpenInvoiceCents: 250_00,
      openCreditCents: 50_00,
      availablePrepayCents: 0,
      netAccountPositionCents: 200_00,
    });
  });

  it('passes cents through untouched — no rounding, no division', () => {
    const odd = {
      outstanding_balance_cents: 1,
      open_credit_cents: 0,
      net_account_position_cents: 1,
      prepay_available_cents: 0,
      amount_due_cents: 1,
    } as unknown as DetailedStatementData;
    expect(getStatementAccountPosition(odd)).toEqual({
      grossOpenInvoiceCents: 1,
      openCreditCents: 0,
      availablePrepayCents: 0,
      netAccountPositionCents: 1,
    });
  });

  it('accepts a zero balance (a paid-up customer is not a legacy payload)', () => {
    const zero = {
      outstanding_balance_cents: 0,
      open_credit_cents: 0,
      net_account_position_cents: 0,
      prepay_available_cents: 0,
      amount_due_cents: 0,
    } as unknown as DetailedStatementData;
    expect(getStatementAccountPosition(zero).netAccountPositionCents).toBe(0);
  });

  it('accepts a negative net position (customer in credit)', () => {
    const credit = {
      outstanding_balance_cents: 0,
      open_credit_cents: 75_00,
      net_account_position_cents: -75_00,
      prepay_available_cents: 0,
      amount_due_cents: -75_00,
    } as unknown as DetailedStatementData;
    expect(getStatementAccountPosition(credit).netAccountPositionCents).toBe(-75_00);
  });

  it.each([
    ['open_credit_cents missing', { outstanding_balance_cents: 1, net_account_position_cents: 1 }],
    ['net_account_position_cents missing', { outstanding_balance_cents: 1, open_credit_cents: 1 }],
    ['both missing', { outstanding_balance_cents: 1 }],
    [
      'open_credit_cents null',
      { outstanding_balance_cents: 1, open_credit_cents: null, net_account_position_cents: 1 },
    ],
    [
      'net_account_position_cents a string',
      { outstanding_balance_cents: 1, open_credit_cents: 1, net_account_position_cents: '1' },
    ],
  ])('throws when the balance disclosure is not ready: %s', (_label, payload) => {
    expect(() => getStatementAccountPosition(payload as unknown as DetailedStatementData)).toThrow(
      /balance disclosure is not ready/,
    );
  });

  it('fails closed rather than defaulting a missing figure to zero', () => {
    const legacy = {
      outstanding_balance_cents: 500_00,
    } as unknown as DetailedStatementData;
    // The dangerous alternative would be returning netAccountPositionCents: 0
    // on a customer who owes $500.
    expect(() => getStatementAccountPosition(legacy)).toThrow();
  });
});

/**
 * #3629: a customer's available prepayment is netted off the amount due, the
 * same way unapplied credit memos are. The database sends it (prepay_available_cents)
 * together with the amount due after credits and prepayment (amount_due_cents).
 * Example: $100.01 owed, no memos, $25.02 prepay -> $74.99 due.
 */
describe('getStatementAccountPosition with available prepayment (#3629)', () => {
  const withPrepay = {
    outstanding_balance_cents: 100_01,
    open_credit_cents: 0,
    net_account_position_cents: 100_01,
    prepay_available_cents: 25_02,
    amount_due_cents: 74_99,
  } as unknown as DetailedStatementData;

  it('returns the available prepayment and the amount due after it', () => {
    expect(getStatementAccountPosition(withPrepay)).toMatchObject({
      grossOpenInvoiceCents: 100_01,
      openCreditCents: 0,
      availablePrepayCents: 25_02,
      netAccountPositionCents: 74_99,
    });
  });

  it('nets credit memo and prepayment together without subtracting either twice', () => {
    const both = {
      outstanding_balance_cents: 100_00,
      open_credit_cents: 25_00,
      net_account_position_cents: 75_00,
      prepay_available_cents: 10_00,
      amount_due_cents: 65_00,
    } as unknown as DetailedStatementData;
    expect(getStatementAccountPosition(both)).toMatchObject({
      openCreditCents: 25_00,
      availablePrepayCents: 10_00,
      netAccountPositionCents: 65_00,
    });
  });

  it('lets prepayment larger than the invoices go negative (a credit balance)', () => {
    const over = {
      outstanding_balance_cents: 100_00,
      open_credit_cents: 0,
      net_account_position_cents: 100_00,
      prepay_available_cents: 150_00,
      amount_due_cents: -50_00,
    } as unknown as DetailedStatementData;
    expect(getStatementAccountPosition(over).netAccountPositionCents).toBe(-50_00);
  });

  it('leaves a customer with no prepayment exactly as before', () => {
    const none = {
      outstanding_balance_cents: 250_00,
      open_credit_cents: 50_00,
      net_account_position_cents: 200_00,
      prepay_available_cents: 0,
      amount_due_cents: 200_00,
    } as unknown as DetailedStatementData;
    expect(getStatementAccountPosition(none)).toMatchObject({
      availablePrepayCents: 0,
      netAccountPositionCents: 200_00,
    });
  });

  it.each([
    ['prepay_available_cents missing', { amount_due_cents: 74_99 }],
    ['amount_due_cents missing', { prepay_available_cents: 25_02 }],
    ['prepay_available_cents null (never read as zero)', { prepay_available_cents: null, amount_due_cents: 100_01 }],
    ['prepay_available_cents a string', { prepay_available_cents: '2502', amount_due_cents: 74_99 }],
    ['both missing (database not yet updated)', {}],
  ])('throws when the prepayment disclosure is not ready: %s', (_label, extra) => {
    const payload = {
      outstanding_balance_cents: 100_01,
      open_credit_cents: 0,
      net_account_position_cents: 100_01,
      ...extra,
    } as unknown as DetailedStatementData;
    expect(() => getStatementAccountPosition(payload)).toThrow(/balance disclosure is not ready/);
  });

  it('throws when the figures do not add up (gross - credits - prepayment must equal amount due)', () => {
    const broken = {
      ...withPrepay,
      amount_due_cents: 100_01, // prepayment not netted
    } as unknown as DetailedStatementData;
    expect(() => getStatementAccountPosition(broken)).toThrow(/balance disclosure is not ready/);
  });
});

describe('reminderCoveredByCredit (dunning hold, D1=B)', () => {
  it('holds when credit memos plus prepayment cover the overdue total', () => {
    expect(reminderCoveredByCredit(10_000, 4_000, 6_000)).toBe(true);
    expect(reminderCoveredByCredit(10_000, 0, 12_000)).toBe(true);
    expect(reminderCoveredByCredit(10_000, 12_000, 0)).toBe(true);
  });
  it('still reminds on partial cover, and when nothing is overdue', () => {
    expect(reminderCoveredByCredit(10_000, 4_000, 5_999)).toBe(false);
    expect(reminderCoveredByCredit(10_000, 0, 0)).toBe(false);
    expect(reminderCoveredByCredit(0, 5_000, 5_000)).toBe(false);
  });
});
