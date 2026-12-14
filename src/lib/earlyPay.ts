/**
 * M5 early-pay discount (Mason 2026-11-04, the 4 Nov billing plan; Taha 2026-12-01): the discount comes off when a
 * chemical-sale invoice is paid in full by its discount date, judged by the payment date. The database takes it
 * (_early_pay_discount_sync_20270410); these helpers only tell the clerk, before saving, what will happen.
 */
import { parseLocalDate } from './dateUtils';
import { formatCents } from './money';

export type EarlyPayLineState =
  | { kind: 'none' }
  | { kind: 'offer'; offerCents: number; discountDate: string; fillCents: number; canFill: boolean }
  | { kind: 'filled'; offerCents: number; filledCents: number }
  | { kind: 'near_miss'; offerCents: number; owingCents: number; fillCents: number; toPrepayCents: number; canFill: boolean }
  | { kind: 'part'; restCents: number; discountDate: string }
  | { kind: 'ended'; discountDate: string; paymentDate: string }
  /** The database says the offer can no longer be earned (get_invoice_early_pay's blocked reason). */
  | { kind: 'blocked'; reason: string; discountDate: string };

export interface EarlyPayRowInput {
  invoiceType: string;
  balanceCents: number;
  /** invoices.discount_earned_cents: the offer printed on the invoice. */
  offerCents: number;
  discountDate: string | null;
  /** The payment date typed (YYYY-MM-DD, Chicago business day). */
  paymentDate: string;
  allocatedCents: number;
  /** get_invoice_early_pay: why the offer can no longer be earned (an earlier late payment, a write-off…). */
  blocked?: string | null;
  /** get_invoice_early_pay: a discount already taken (none is offered again). */
  takenCents?: number;
}

/**
 * The line under one open invoice on Record Payment. unallocatedCents = check amount not yet allocated (negative when
 * over-allocated).
 */
export function earlyPayLine(r: EarlyPayRowInput & { unallocatedCents: number }): EarlyPayLineState {
  if (r.invoiceType !== 'chemical_sale' || !(r.offerCents > 0) || !r.discountDate || (r.takenCents ?? 0) > 0) return { kind: 'none' };
  const fillCents = r.balanceCents - r.offerCents;
  if (fillCents <= 0) return { kind: 'none' };
  if (r.blocked) return { kind: 'blocked', reason: r.blocked, discountDate: r.discountDate };
  if (r.paymentDate > r.discountDate) return { kind: 'ended', discountDate: r.discountDate, paymentDate: r.paymentDate };
  const a = r.allocatedCents;
  if (a === fillCents) return { kind: 'filled', offerCents: r.offerCents, filledCents: fillCents };
  if (a > fillCents) {
    // After Fill the check has unallocatedCents + (a - fillCents) left: Fill is offered only when that covers what is
    // allocated (Sol MED 20 / Mason LOW 13), and that remainder is what goes to prepay.
    const leftAfterFill = r.unallocatedCents + (a - fillCents);
    return { kind: 'near_miss', offerCents: r.offerCents, owingCents: Math.max(r.balanceCents - a, 0), fillCents,
      toPrepayCents: Math.max(leftAfterFill, 0), canFill: leftAfterFill >= 0 };
  }
  if (a > 0) return { kind: 'part', restCents: fillCents - a, discountDate: r.discountDate };
  return { kind: 'offer', offerCents: r.offerCents, discountDate: r.discountDate, fillCents, canFill: r.unallocatedCents + a >= fillCents };
}

/** The one invoice this check pays in full with its discount (a hint beside Auto-Allocate); null if none or several. */
export function earlyPayMatch(
  checkCents: number,
  rows: Array<EarlyPayRowInput & { id: string; number: string }>,
): { id: string; number: string; fillCents: number } | null {
  const hits = rows.filter((r) => {
    const line = earlyPayLine({ ...r, unallocatedCents: checkCents });
    return ['offer', 'filled', 'near_miss', 'part'].includes(line.kind) && r.balanceCents - r.offerCents === checkCents;
  });
  // One match only, and not already filled with this check.
  return hits.length === 1 && hits[0].allocatedCents !== checkCents ? { id: hits[0].id, number: hits[0].number, fillCents: checkCents } : null;
}

/** The discounts the filled rows will take when the payment is applied. */
export function earlyPayTotal(rows: EarlyPayRowInput[]): number {
  return rows.reduce((s, r) => {
    const line = earlyPayLine({ ...r, unallocatedCents: 0 });
    return s + (line.kind === 'filled' ? line.offerCents : 0);
  }, 0);
}

/**
 * Prepay "apply full" (Mason's review MED 4; Q2: prepay applied by the date counts, as of the day it is applied):
 * with an offer still open today, the amount that pays the invoice in full with its discount, when the bucket covers
 * it; nothing when pending allocations already leave exactly the offer; otherwise the whole rest (min of bucket and
 * rest), as before. offer = null when there is none to take.
 */
export function prepayFullCents(
  r: { balanceCents: number; pendingCents: number; bucketCents: number },
  offer: { offerCents: number; discountDate: string } | null,
  today: string,
): { cents: number; discountCents: number } {
  const rest = r.balanceCents - r.pendingCents;
  const withDiscount = offer && today <= offer.discountDate ? rest - offer.offerCents : 0;
  // Final Sol F2: pending allocations already leave exactly the offer, so the discount is earned: add nothing.
  if (offer && today <= offer.discountDate && withDiscount === 0 && r.pendingCents > 0) return { cents: 0, discountCents: offer.offerCents };
  if (offer && withDiscount > 0 && r.bucketCents >= withDiscount) return { cents: withDiscount, discountCents: offer.offerCents };
  return { cents: Math.max(Math.min(r.bucketCents, rest), 0), discountCents: 0 };
}

/** Why an offer can no longer be earned (get_invoice_early_pay's blocked), in plain words for the screens. */
export function earlyPayBlockedWhy(reason: string, discountDate: string): string {
  switch (reason) {
    case 'late': return `an earlier payment on this invoice was dated after ${formatEarlyPayDate(discountDate)}`;
    case 'late_credit': return `a credit was applied to this invoice after ${formatEarlyPayDate(discountDate)}`;
    case 'write_off': return 'part of this invoice was written off';
    case 'month_closed': return "today's accounting month is closed";
    case 'offer_unapproved': return 'the offer was not set by an admin';
    default: return 'this invoice has money the discount cannot count';
  }
}

/**
 * S4 (Taha 2026-12-08, warn): a payment saved to take an early-pay discount that the database did not take (the offer
 * was withdrawn or changed, or it can no longer be earned) still saves; this says what is still owed. owedCents: the
 * offer the screen filled to, which the payment left unpaid. null when the discount was taken.
 */
export function earlyPayMissedText(
  read: { offer_cents: number; taken_cents: number; blocked: string | null; discount_date: string | null },
  owedCents: number,
): string | null {
  if (read.taken_cents > 0) return null;
  const owed = `${formatCents(owedCents)} still owed`;
  if (read.offer_cents <= 0) return `Offer withdrawn; ${owed}`;
  if (read.blocked && read.discount_date) return `Early-pay discount not taken (${earlyPayBlockedWhy(read.blocked, read.discount_date)}); ${owed}`;
  return `Early-pay discount not taken; ${owed}`;
}

/** "Dec 11, 2026" on screens. */
export function formatEarlyPayDate(day: string): string {
  return parseLocalDate(day).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

// The PDF's words live with the PDF builder (the send-email function prints them too).
export { earlyPayPdfLines, type EarlyPayPdfInput } from '../../supabase/functions/_shared/pdf/earlyPay.ts';
