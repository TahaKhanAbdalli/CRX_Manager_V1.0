/**
 * M14 opening balances (20270420180000): a customer's Chem Man balance carried into CRX. Owed = a posted invoice of
 * type opening_balance; credit = a prepay credit with source_type opening_balance. record_opening_balance is the
 * authority (admin only, open month, keyed); this file holds the dialog's preview rules and the reads behind the
 * Financials line.
 */
import { supabase, assertRpcResult } from './db';
import { addDaysToDate, parseLocalDate } from './dateUtils';
import { formatCents as fmt } from './money';
import { isInClosedMonth, openWindowText, type ClosedPeriod } from './m9Reversals';
import { isWholeCentDollarInput, MONEY_PRECISION_MESSAGE, parseDollarsToCents } from './parseCents';
import { sanitizeError } from './errorSanitizer';
import { Sentry } from './sentry';
import { toSentryError } from './sentryError';

const OPENING_BALANCE_LABEL = 'Opening balance';

export type OpeningKind = 'owed' | 'credit';
export interface OpeningBalance {
  kind: OpeningKind;
  cents: number;
  /** The as-of day (invoice date, or the credit's day). */
  day: string;
  /** Who entered it; null for reps and Office (the server leaves it out). */
  enteredBy: string | null;
  invoiceId?: string;
  invoiceNumber?: string;
  creditId?: string;
  /** False once voided or deleted (kept so a re-entry after a void gets its own retry key). */
  active: boolean;
}

const shortDay = (ymd: string) => parseLocalDate(ymd).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const monthName = (ymd: string) => parseLocalDate(ymd).toLocaleDateString('en-US', { month: 'long' });
/** Whole days from one date to another (b − a). */
export const daysBetween = (a: string, b: string) => Math.round((parseLocalDate(b).getTime() - parseLocalDate(a).getTime()) / 86_400_000);

/**
 * The typed amount in cents. A figure pasted from Chem Man may carry "$" and commas; a minus sign or brackets is refused
 * (Mason's #3146 review, MED 1): the kind (Owes us / Is in credit) gives the direction, never the sign. Blank is 0.
 */
export function parseOpeningAmount(input: string): { cents: number | null; error?: string } {
  // Only a leading "$" and the spaces around the figure go: "$10 $20" is two figures, never $1,020 (Sol r8 H4).
  const bare = input.trim().replace(/^\$\s*/, '');
  if (!bare) return { cents: 0 };
  if (/^[-(]|\)$/.test(bare)) return { cents: null, error: 'Enter the amount without a minus sign or brackets. For money the customer has with you, pick "Is in credit".' };
  // Commas only as thousands separators: "1,2,3" is a typo, not $123.00.
  if (bare.includes(',') && !/^\d{1,3}(,\d{3})+(\.\d*)?$/.test(bare)) return { cents: null, error: 'Enter a plain dollar amount, such as 1,250.00.' };
  const plain = bare.replace(/,/g, '');
  if (!isWholeCentDollarInput(plain)) {
    return { cents: null, error: /^\d*\.\d{3,}$/.test(plain) ? MONEY_PRECISION_MESSAGE : 'Enter a plain dollar amount, such as 1,250.00.' };
  }
  return { cents: parseDollarsToCents(plain) };
}

export type OpeningErrors = Partial<Record<'amount' | 'asOf' | 'due', string>>;
export function openingErrors(i: { amountCents: number | null; amountError?: string; asOf: string | null; today: string; closed: ClosedPeriod[]; due?: string | null; kind?: OpeningKind }): OpeningErrors {
  const e: OpeningErrors = {};
  if (i.amountError) e.amount = i.amountError;
  else if (i.amountCents === null) e.amount = MONEY_PRECISION_MESSAGE;
  else if (i.amountCents <= 0) e.amount = 'Enter an amount above $0.00.';
  else if (i.amountCents > 100_000_000_000) e.amount = 'Enter at most $1,000,000,000.00.';
  if (!i.asOf) e.asOf = 'Pick the as-of date.';
  else if (i.asOf < '2000-01-01') e.asOf = 'Check the year: dates before 01/01/2000 are not accepted.';
  else if (i.asOf > i.today) e.asOf = "Can't be after today.";
  else if (isInClosedMonth(i.asOf, i.closed)) e.asOf = `${monthName(i.asOf)} is closed. Use ${openWindowText(i.closed, i.today)}.`;
  else if (i.kind === 'credit' && i.asOf.slice(0, 7) !== i.today.slice(0, 7)) e.asOf = 'An opening credit is dated in this month.';
  if (i.due && i.due < '2000-01-01') e.due = 'Check the year: dates before 01/01/2000 are not accepted.';
  return e;
}

/** The due-date help: how far past due the typed date is, as of today. */
export function dueHelp(due: string | null, asOf: string | null, today: string): string {
  if (!due || due === asOf) return 'Leave it as the as-of date to age it from that date. Type Chem Man\'s oldest unpaid date to keep its age.';
  const late = daysBetween(due, today);
  return late > 0
    ? `${late} day${late === 1 ? '' : 's'} past due. Opening balances draw no finance charge.`
    : `Due ${shortDay(due)}.`;
}

/** The preview line under the form. */
export function previewText(kind: OpeningKind, farmName: string, cents: number | null): string {
  if (cents === null || cents <= 0) return kind === 'owed' ? 'Shows on statements and aging. Not counted as sales.' : 'Becomes prepay credit labelled "Opening balance". Not counted as cash received.';
  return kind === 'owed'
    ? `${farmName} will owe ${fmt(cents)} more. Shows on statements and aging. Not counted as sales.`
    : `Becomes ${fmt(cents)} of prepay credit, labelled "Opening balance". It pays later invoices like any prepay. Not counted as cash received.`;
}

/** "Opening balance $800.00 owed · Dec 14 by Mason Wells": the Financials line (the name only for admins). */
export function openingLineText(o: OpeningBalance, byName: string | null): string {
  const what = `${OPENING_BALANCE_LABEL} ${fmt(o.cents)} ${o.kind === 'owed' ? 'owed' : 'in credit'}`;
  return `${what} · ${shortDay(o.day)}${byName ? ` by ${byName}` : ''}`;
}

/** The warning when the customer already has a CRX invoice dated on or before the as-of date (payments clear oldest first). */
export function earlierInvoiceWarning(firstInvoiceDay: string | null, asOf: string | null, closed: ClosedPeriod[], today: string):
  { text: string; useDay: string | null } | null {
  if (!firstInvoiceDay || !asOf || asOf < firstInvoiceDay) return null;
  const before = addDaysToDate(firstInvoiceDay, -1);
  const open = !isInClosedMonth(before, closed) && before <= today;
  return {
    text: `This customer has a CRX invoice dated ${shortDay(firstInvoiceDay)}. ${open ? `Date this before ${shortDay(firstInvoiceDay)} so payments clear it first.` : 'No earlier date is open: pick the opening balance by hand in Record Payment.'}`,
    useDay: open ? before : null,
  };
}

/** The customer's opening balances (voided ones left out), newest first, with who entered them for admins. */
export async function loadOpeningBalances(customerId: string): Promise<OpeningBalance[]> {
  const { data, error } = await supabase.rpc('get_customer_opening_balances', { p_customer_id: customerId });
  if (error) throw error;
  type Row = { kind: OpeningKind; amount_cents: number; as_of: string; invoice_id: string | null; invoice_number: string | null; prepay_credit_id: string | null; entered_by_name: string | null; active: boolean };
  return assertRpcResult<Row[]>(data, 'get_customer_opening_balances').map((r) => ({
    kind: r.kind, cents: Number(r.amount_cents), day: r.as_of, enteredBy: r.entered_by_name,
    invoiceId: r.invoice_id ?? undefined, invoiceNumber: r.invoice_number ?? undefined, creditId: r.prepay_credit_id ?? undefined, active: !!r.active,
  }));
}

/** The customer's earliest CRX invoice that a payment could still clear (posted or overdue, owing; opening balances and
 * credit memos left out); null if none. A paid one is past allocation, so it never asks for an earlier date (Sol r8 LOW). */
export async function loadFirstInvoiceDay(customerId: string): Promise<string | null> {
  const { data, error } = await supabase.from('invoices').select('invoice_date')
    .eq('customer_id', customerId).not('invoice_type', 'in', '(opening_balance,credit_memo)').in('status', ['posted', 'overdue']).gt('balance_cents', 0)
    .is('deleted_at', null).order('invoice_date', { ascending: true }).limit(1);
  if (error) throw new Error(error.message);
  return (data?.[0] as { invoice_date?: string } | undefined)?.invoice_date ?? null;
}

const monthOf = (ymd: string) => parseLocalDate(ymd).toLocaleDateString('en-US', { month: 'long' });
const CLOSED_MONTH = /falls in closed accounting period/;
const DUPLICATE = /^OPENING_BALANCE_DUPLICATE\b/;
const REPLAY_VOIDED = /^OPENING_BALANCE_REPLAY_VOIDED\b/;
/** The server's plain refusals: nothing was saved, so no lock and no Sentry report (Mason's review LOW). */
const EXPECTED_REFUSAL = /^(AUTH_REQUIRED|INSUFFICIENT_ROLE|IDEMPOTENCY_KEY_REQUIRED|INVALID_AMOUNT|AS_OF_IN_FUTURE|BAD_VALUE|CUSTOMER_NOT_FOUND|CUSTOMER_REQUIRED|OPENING_BALANCE_DUPLICATE|OPENING_BALANCE_LOCKED|OPENING_BALANCE_NOT_POSTED|OPENING_BALANCE_REPLAY_VOIDED)\b|falls in closed accounting period/;
/** "Nothing was saved. …": the banner at the top of the dialog (design B5). */
function refusalText(error: { message?: string }, asOf: string, expected: boolean): string {
  if (!expected) return `This may or may not have saved (${sanitizeError(error)}). Press the button again: if it did save, you'll be told it is already recorded.`;
  return CLOSED_MONTH.test(error.message ?? '')
    ? `Nothing was saved. ${monthOf(asOf)} was closed on Month-End while this was open. Reopen ${monthOf(asOf)} there, or record it in the next open month.`
    : `Nothing was saved. ${sanitizeError(error)}`;
}

export type SendParams = { p_customer_id: string; p_kind: OpeningKind; p_amount_cents: number; p_as_of: string; p_due_date?: string; p_note?: string; p_idempotency_key: string; p_allow_duplicate: boolean };
export type SendResult = { kind: 'ok'; invoiceNumber: string | null } | { kind: 'duplicate' }
  | { kind: 'refused'; text: string; unknown: boolean; replayVoided?: boolean; beforeReceipt?: boolean };
/** Refused before the server looks up this key's receipt: says nothing about whether an earlier send of it saved (Sol r8 H1). */
const BEFORE_RECEIPT = /^(AUTH_REQUIRED|INSUFFICIENT_ROLE|IDEMPOTENCY_KEY_REQUIRED)\b/;
type Saved = { kind?: unknown; customer_id?: unknown; amount_cents?: unknown; as_of?: unknown; invoice_id?: unknown; invoice_number?: unknown; prepay_credit_id?: unknown };
/** One save: the database's answer sorted into recorded, "already recorded" (the tick), or a refusal banner. */
export async function sendOpeningBalance(params: SendParams): Promise<SendResult> {
  const { data, error } = await supabase.rpc('record_opening_balance', params);
  if (!error) {
    // A save names the entry it saved: this customer, kind, amount and as-of day, and its invoice or credit (Sol r8/r9 MED).
    const r = assertRpcResult<Saved>(data, 'record_opening_balance');
    const id = params.p_kind === 'owed' ? r.invoice_id : r.prepay_credit_id;
    if (r.customer_id === params.p_customer_id && r.kind === params.p_kind && Number(r.amount_cents) === params.p_amount_cents
        && r.as_of === params.p_as_of && typeof id === 'string' && id !== '') {
      return { kind: 'ok', invoiceNumber: typeof r.invoice_number === 'string' ? r.invoice_number : null };
    }
    const odd = new Error('record_opening_balance: the reply does not name the saved entry');
    Sentry.captureException(odd, { tags: { source: 'critical_action', action: 'record_opening_balance' } });
    return { kind: 'refused', text: refusalText(odd, params.p_as_of, false), unknown: true };
  }
  const msg = error.message ?? '';
  if (DUPLICATE.test(msg)) return { kind: 'duplicate' };
  const expected = EXPECTED_REFUSAL.test(msg);
  if (!expected) Sentry.captureException(toSentryError(error), { tags: { source: 'critical_action', action: 'record_opening_balance' } });
  if (REPLAY_VOIDED.test(msg)) return { kind: 'refused', text: 'That earlier save was voided or deleted since, so nothing new was saved. Press Record again to enter it anew.', unknown: false, replayVoided: true };
  return { kind: 'refused', text: refusalText(error, params.p_as_of, expected), unknown: !expected, beforeReceipt: BEFORE_RECEIPT.test(msg) };
}
