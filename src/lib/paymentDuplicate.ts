/**
 * One check, one receipt (#3559 item 1). The database decides whether a payment is already recorded:
 * allocate_payment and create_prepay_check_splits refuse it with DUPLICATE_CHECK_RECEIPT and a JSON
 * DETAIL (the earlier receipts and a match token). "Record Anyway" resends the same request with that
 * token. The screens no longer look the payment up themselves.
 */
import { useState } from 'react';
import { hasRpcCode, RpcErrorCodes } from './db';
import { formatCents } from './money';

// The retry key is kept on this refusal, so resending the first attempt's exact details redeems its
// receipt (see useIdempotencyKey). Reloading the page starts a new key.
export const PAYMENT_RETRY_REFUSED_MESSAGE =
  'This attempt was not saved, but an earlier attempt at this payment may have saved. Check Payment History, or ask an admin to check it. '
  + 'If the payment is there, do not enter it again. If it is not, enter it again. Either way, reload this page first';

function plainDuplicateMessage(outcome: DuplicateOutcome, closed = false) {
  const start = closed ? 'The payment you closed was not saved. That customer' : 'This attempt was not saved. This customer';
  return start + ' already has a receipt with this ' + (outcome.nonCheck ? 'reference' : 'check') + ' number and amount. '
    + 'Check Payment History first, or ask an admin to check it';
}

export interface DuplicateMatch {
  kind: string;
  paymentDate: string | null;
  totalCents: number;
  matchedNumber: string;
  shownNumber: string;
  shownDiffers: boolean;
}

/** One of the person's OWN entries that matched: the check number or the reference, as they typed it. */
export interface EnteredMatch {
  field: 'check_number' | 'reference';
  number: string;
}

export interface DuplicateRefusal {
  token: string;
  effectivePaymentDate?: string;
  /** Null when the database withholds the count (callers outside admin and Office get no receipt details). */
  matchCount: number | null;
  matches: DuplicateMatch[];
  entered?: EnteredMatch[];
}

/** A duplicate refusal: `refusal` is null when the database's detail is missing or malformed (no Record Anyway then). */
export interface DuplicateOutcome {
  refusal: DuplicateRefusal | null;
  nonCheck?: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function readMatch(value: unknown): DuplicateMatch | null {
  if (!isRecord(value)) return null;
  const { kind, payment_date: date, total_cents: total, matched_number: matched, shown_number: shown, shown_differs: differs } = value;
  if (typeof kind !== 'string' || typeof total !== 'number' || !Number.isSafeInteger(total)) return null;
  return {
    kind,
    paymentDate: typeof date === 'string' ? date : null,
    totalCents: total,
    matchedNumber: typeof matched === 'string' ? matched : '',
    shownNumber: typeof shown === 'string' ? shown : '',
    shownDiffers: differs === true,
  };
}

function readEntered(value: unknown): EnteredMatch[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const read = value.filter((e): e is EnteredMatch => isRecord(e) && (e.field === 'check_number' || e.field === 'reference')
    && typeof e.number === 'string' && e.number.trim() !== '');
  return read.length ? read.map(({ field, number }) => ({ field, number: number.trim() })) : undefined;
}

/**
 * The token and matches from the refusal's DETAIL text, or null when anything is missing or malformed. A redacted
 * refusal (sales reps and others outside admin and Office) lists no receipts and no count, only the token and which of
 * the person's own entries matched.
 */
export function parseDuplicateDetail(details: unknown): DuplicateRefusal | null {
  if (typeof details !== 'string') return null;
  let parsed: unknown;
  try { parsed = JSON.parse(details); } catch { return null; }
  if (!isRecord(parsed)) return null;
  const { match_token: token, match_count: count, matches } = parsed;
  const redacted = parsed.redacted === true;
  if (typeof token !== 'string' || token === '' || !Array.isArray(matches)) return null;
  if (redacted ? matches.length !== 0 : matches.length === 0) return null;
  const read = matches.map(readMatch);
  if (read.some((m) => m === null)) return null;
  const total = redacted ? null
    : typeof count === 'number' && Number.isSafeInteger(count) && count >= matches.length ? count : matches.length;
  const day = parsed.effective_payment_date;
  if (day !== undefined && (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day))) return null;
  const entered = readEntered(parsed.entered);
  return { token, effectivePaymentDate: day, matchCount: total, matches: read as DuplicateMatch[], ...(entered ? { entered } : {}) };
}

/** Null when this is not the duplicate-check refusal; otherwise the refusal (or null detail to fall back to plain words). */
export function readDuplicateOutcome(err: unknown, method = 'check'): DuplicateOutcome | null {
  if (!hasRpcCode(err, RpcErrorCodes.DUPLICATE_CHECK_RECEIPT)) return null;
  const details = isRecord(err) ? err.details : undefined;
  return { refusal: parseDuplicateDetail(details), nonCheck: method !== 'check' };
}

/**
 * What a duplicate refusal shows: the warning when it carries a token (and this attempt is still the one on screen),
 * else the plain message; a refusal for a closed form says it was not saved.
 */
export function showDuplicateRefusal(
  outcome: DuplicateOutcome,
  attemptIsCurrent: boolean,
  openWarning: (outcome: DuplicateOutcome) => void,
  toast: (type: 'error', message: string) => void,
): void {
  if (!attemptIsCurrent) { toast('error', plainDuplicateMessage(outcome, true)); return; }
  if (outcome.refusal) openWarning(outcome);
  else toast('error', duplicateCheckMessage(outcome));
}

const KIND_WORDS: Record<string, string> = {
  payment: 'payment',
  prepay_check: 'Prepay Credits check',
  legacy: 'older payment',
};

function dated(day: string | null): string {
  return day ? ` dated ${new Date(`${day}T00:00:00`).toLocaleDateString('en-US')}` : '';
}

/**
 * The dialog text: the number the person typed, then each earlier receipt as its own numbered sentence (up to the five
 * the database sends, then "and N more"). The dialog shows plain text, so the receipts are numbered, not line-broken.
 */
const FIELD_WORDS = { check_number: 'check number', reference: 'reference number' } as const;

export function duplicateCheckMessage(outcome: DuplicateOutcome, typedNumber?: string): string {
  const refusal = outcome.refusal;
  if (!refusal) return plainDuplicateMessage(outcome);
  const entered = refusal.entered ?? [];
  // The database says which of the person's own entries matched; older refusals fall back to the number passed in.
  const number = entered.length === 1 ? FIELD_WORDS[entered[0].field]
    : entered.length > 1 ? 'number' : outcome.nonCheck ? 'reference number' : 'check number';
  const payment = outcome.nonCheck ? 'payment' : 'check';
  const typed = entered.length
    ? `You entered ${entered.map((e) => `${FIELD_WORDS[e.field]} ${e.number}`).join(' and ')}. `
    : typedNumber?.trim() ? `You entered ${number} ${typedNumber.trim()}. ` : '';
  if (refusal.matchCount === null) {
    return `${typed}This customer already has at least one receipt with this ${number} and amount. `
      + `Check Payment History first, or ask an admin to check it. Record it again only if this is a different ${payment}.`;
  }
  const lines = refusal.matches.map((m, i) => {
    const what = KIND_WORDS[m.kind] ?? 'receipt';
    const shown = m.shownNumber ? ` Payment History shows its number as ${m.shownNumber}.` : '';
    return `${i + 1}. A ${formatCents(m.totalCents)} ${what}${dated(m.paymentDate)}.${m.shownDiffers ? shown : ''}`;
  });
  const more = refusal.matchCount > refusal.matches.length ? ` And ${refusal.matchCount - refusal.matches.length} more.` : '';
  return `${typed}This customer already has ${refusal.matchCount === 1 ? 'a receipt' : `${refusal.matchCount} receipts`} with this ${number} and amount: `
    + `${lines.join(' ')}${more} Check Payment History first, or ask an admin to check it. Record it again only if this is a different ${payment}.`;
}

/**
 * Record Anyway takes two separate taps. The warning opens where the button that sent the save was, so the second tap of
 * a double tap would otherwise record a duplicate on its own. Each new warning (a new refusal) starts unarmed.
 */
export function useTwoTapRecordAnyway(outcome: DuplicateOutcome | undefined) {
  const [armedFor, setArmedFor] = useState<DuplicateOutcome | null>(null);
  const armed = outcome !== undefined && armedFor === outcome;
  return {
    label: armed ? 'Confirm Record Anyway' : 'Record Anyway',
    confirm: (record: () => void) => { if (armed) record(); else if (outcome) setArmedFor(outcome); },
  };
}
