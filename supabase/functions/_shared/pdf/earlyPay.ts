/**
 * M5 early-pay discount wording on a chemical-sale invoice PDF (both layouts; the app and the send-email function).
 * The amounts come from get_invoice_early_pay, so every role prints the same words.
 */
import { formatCents as fmt } from "./theme.ts";

export interface EarlyPayPdfInput {
  offerCents: number;
  discountDate: string | null;
  balanceCents: number;
  takenCents: number;
  takenOn: string | null;
  /** get_invoice_early_pay's reason the offer can no longer be earned: no offer is printed then (Sol H6, Mason MED 1). */
  blocked?: string | null;
}

/** "12/11/2026" and "12/9" from a YYYY-MM-DD day, with no time zone shift. */
const mdy = (day: string) => { const [y, m, d] = day.split("-"); return `${m}/${d}/${y}`; };
const md = (day: string) => { const [, m, d] = day.split("-"); return `${Number(m)}/${Number(d)}`; };

/** Today in the business's time zone, as YYYY-MM-DD (the server runs on UTC). */
export function chicagoToday(now = new Date()): string {
  // From date parts: a locale string's shape depends on the runtime's ICU data (Sol r4 MED).
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(now).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/**
 * A row above Balance due once taken; else a note under it: the offer, or "ended" once the date has passed with the
 * balance still open. today = Chicago business day.
 */
export function earlyPayPdfLines(d: EarlyPayPdfInput, today: string): { note: string | null; row: { label: string; cents: number } | null } {
  if (d.takenCents > 0) {
    const when = [d.takenOn && `paid ${md(d.takenOn)}`, d.discountDate && `by ${md(d.discountDate)}`].filter(Boolean).join(", ");
    return { note: null, row: { label: when ? `Early-pay discount (${when})` : "Early-pay discount", cents: d.takenCents } };
  }
  if (!(d.offerCents > 0) || !d.discountDate || d.balanceCents <= 0 || d.blocked) return { note: null, row: null };
  if (today > d.discountDate) return { note: `Early-pay discount ended ${mdy(d.discountDate)}.`, row: null };
  const pay = d.balanceCents - d.offerCents;
  if (pay <= 0) return { note: null, row: null };
  return { note: `Early-pay discount: ${fmt(d.offerCents)} if paid in full by ${mdy(d.discountDate)} (pay ${fmt(pay)}).`, row: null };
}
