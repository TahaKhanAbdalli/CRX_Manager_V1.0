import type { DetailedStatementData } from '../types';

const NOT_READY =
  'Statement generation is temporarily unavailable because the database balance disclosure is not ready.';

const isCents = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value);

/** What the screen asked for; a payload for anything else is refused (never printed). */
export type StatementRequest = { customerId: string; asOfDate: string; mode: 'summary' | 'detailed' };

/**
 * The ONE place statement balance figures are read. It returns the account-position figures and
 * rejects legacy or inconsistent RPC payloads before a customer-facing document can be generated.
 * `netAccountPositionCents` carries the payload's `amount_due_cents` (after credit memos and available prepayment);
 * the payload's own `net_account_position_cents` (credit memos only) must still equal gross - credits.
 * A missing figure is never treated as zero.
 */
export function getStatementAccountPosition(data: DetailedStatementData, request?: StatementRequest) {
  const gross = data.outstanding_balance_cents;
  const credits = data.open_credit_cents;
  const prepay = data.prepay_available_cents;
  const due = data.amount_due_cents;
  if (
    !isCents(gross) ||
    !isCents(credits) ||
    !isCents(prepay) ||
    !isCents(due) ||
    !isCents(data.net_account_position_cents) ||
    credits < 0 ||
    prepay < 0 ||
    gross - credits - prepay !== due ||
    data.net_account_position_cents !== gross - credits ||
    (request &&
      (data.customer?.id !== request.customerId ||
        data.as_of_date !== request.asOfDate ||
        data.mode !== request.mode))
  ) {
    throw new Error(NOT_READY);
  }

  return {
    grossOpenInvoiceCents: gross,
    openCreditCents: credits,
    availablePrepayCents: prepay,
    netAccountPositionCents: due,
  };
}

/**
 * Overdue-reminder hold (Mason 2026-07-11 for credit memos; prepayment added 2026-12-13): skip a customer whose
 * unapplied credit memos plus available prepayment cover the whole overdue total. Partial cover still reminds.
 */
export function reminderCoveredByCredit(overdueCents: number, creditCents: number, prepayCents: number): boolean {
  return overdueCents > 0 && creditCents + prepayCents >= overdueCents;
}
