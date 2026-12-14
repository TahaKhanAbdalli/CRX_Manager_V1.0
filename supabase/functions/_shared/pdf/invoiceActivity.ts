/**
 * invoiceActivity.ts — the Invoice Activity Log (M10, Chem Man layout): the sale, then each payment, prepay, credit
 * and write-off, with a running balance that ends at the invoice's Total due to the cent.
 *
 * Money rule: the stored totals on the invoice (paid, prepay, credit applied, write-off) are the truth, and the log
 * never recomputes one. The ledger rows only add dates and references. When a kind's rows don't add up to its stored
 * total (a read the role may not make, a row cap, a change since the page loaded), that kind prints as one undated
 * row of the stored total instead, so the log still ends at the balance the totals print.
 *
 * Shared by the app and send-email (no Deno, browser or app imports).
 */
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.57.4";

export type ActivityKind = 'PAY' | 'PREPAY' | 'CREDIT' | 'DISCOUNT' | 'WRITE-OFF';

/** One ledger row behind a stored total; cents is the amount as entered (positive). */
export interface InvoiceActivityEntry {
  kind: ActivityKind;
  /** YYYY-MM-DD, the business day. */
  date: string | null;
  cents: number;
  description: string;
}

export interface InvoiceActivityRow {
  date: string | null;
  transaction: string;
  description: string;
  /** Signed: what the row does to the balance. */
  amountCents: number;
  balanceCents: number;
}

/** The invoice fields the log reads (a subset of InvoicePdfData). */
export interface ActivityInvoice {
  invoice_number: string;
  invoice_date: string;
  invoice_type: string;
  total_amount_cents: number;
  paid_amount_cents: number;
  prepay_applied_cents: number;
  write_off_cents?: number;
  credit_applied_cents?: number;
  balance_cents: number;
  /**
   * M5's early-pay discount taken (get_invoice_early_pay, every role reads it): part of write_off_cents, a DISCOUNT row
   * of its own on early_pay_on (the last payment date counted, as the totals row's "paid 12/9" label).
   */
  early_pay_row?: { cents: number } | null;
  early_pay_on?: string | null;
  activity?: InvoiceActivityEntry[];
}

const SALE_LABEL: Record<string, string> = {
  chemical_sale: 'Chemical sale',
  field_application: 'Field application',
  misc_charge: 'Charge',
  credit_memo: 'Credit memo',
};

/** M5's discount taken; only write_offs.kind = 'early_pay_discount' is one (Taha, M10: "use M5 kind"). */
const discountCents = (inv: ActivityInvoice) => inv.early_pay_row?.cents ?? 0;

const KINDS: Array<{ kind: ActivityKind; stored: (inv: ActivityInvoice) => number; total: string }> = [
  { kind: 'PAY', stored: (inv) => inv.paid_amount_cents, total: 'Payments' },
  { kind: 'PREPAY', stored: (inv) => inv.prepay_applied_cents, total: 'Prepay applied' },
  { kind: 'CREDIT', stored: (inv) => inv.credit_applied_cents ?? 0, total: 'Credits applied' },
  // The early-pay discount comes from get_invoice_early_pay for every role (one row, never a ledger read), so it is
  // never matched against write_offs rows; the loader leaves the early-pay rows out.
  { kind: 'DISCOUNT', stored: () => 0, total: 'Early-pay discount' },
  { kind: 'WRITE-OFF', stored: (inv) => (inv.write_off_cents ?? 0) - discountCents(inv), total: 'Write-off' },
];

/**
 * Undated (stored-total) rows after the dated ones; same day in the KINDS order, then a fixed order, so neither the PDF
 * nor send-email's fingerprint of its data depends on the order a read returns rows in (Sol r2, r3).
 */
function byLogOrder(a: InvoiceActivityEntry, b: InvoiceActivityEntry): number {
  const order = (e: InvoiceActivityEntry) => KINDS.findIndex((k) => k.kind === e.kind);
  return (a.date ?? '9999').localeCompare(b.date ?? '9999') || order(a) - order(b)
    || a.description.localeCompare(b.description) || a.cents - b.cents;
}

/**
 * The log's rows, oldest first, each with the balance after it. Empty when the stored totals don't add up to the
 * stored balance (never print a log that ends somewhere else).
 */
export function invoiceActivityLog(inv: ActivityInvoice): InvoiceActivityRow[] {
  const isCreditMemo = inv.invoice_type === 'credit_memo';
  const entries: InvoiceActivityEntry[] = [];
  for (const { kind, stored, total } of KINDS) {
    const want = stored(inv);
    if (want === 0) continue;
    const mine = (inv.activity ?? []).filter((e) => e.kind === kind);
    const sum = mine.reduce((s, e) => s + e.cents, 0);
    if (mine.length > 0 && sum === want) {
      entries.push(...mine);
    } else {
      entries.push({ kind, date: null, cents: want, description: total });
    }
  }
  if (discountCents(inv) > 0) entries.push({ kind: 'DISCOUNT', date: inv.early_pay_on ?? null, cents: discountCents(inv), description: 'Early-pay discount' });
  entries.sort(byLogOrder);

  let balance = inv.total_amount_cents;
  const rows: InvoiceActivityRow[] = [{
    date: inv.invoice_date,
    transaction: inv.invoice_number,
    description: SALE_LABEL[inv.invoice_type] ?? 'Invoice',
    amountCents: inv.total_amount_cents,
    balanceCents: balance,
  }];
  for (const e of entries) {
    // A credit memo's credit used brings its (negative) balance up toward 0, as invoices.balance_cents does.
    const amount = e.kind === 'CREDIT' && isCreditMemo ? e.cents : -e.cents;
    balance += amount;
    rows.push({
      date: e.date,
      transaction: isCreditMemo && e.kind === 'CREDIT' ? 'APPLIED' : e.kind,
      description: e.description,
      amountCents: amount,
      balanceCents: balance,
    });
  }
  return balance === inv.balance_cents ? rows : [];
}

/** A timestamp's business day (America/Chicago) as YYYY-MM-DD. */
function businessDay(ts: string | null | undefined): string | null {
  if (!ts) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(ts)) return ts;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  // From the parts, not a locale string: a runtime may print en-CA as something other than YYYY-MM-DD (Sol MED).
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(d).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

type Read = { data: unknown; error: unknown };

/**
 * The ledger rows behind an invoice's stored totals. Best-effort: a read the role may not make (a rep can't read
 * write_offs) or one that fails leaves that kind out, and invoiceActivityLog prints its stored total instead.
 */
export async function loadInvoiceActivity(db: SupabaseClient, invoiceId: string, invoiceType: string | null | undefined): Promise<InvoiceActivityEntry[]> {
  const isCreditMemo = invoiceType === 'credit_memo';
  // Never throws, not even while building a query: the PDF must not fail for want of its log's detail.
  const settle = async (q: () => PromiseLike<Read>): Promise<unknown[]> => {
    try {
      const r = await q();
      return r.error || !Array.isArray(r.data) ? [] : r.data;
    } catch {
      return [];
    }
  };
  const [allocs, prepays, credits, writeOffs] = await Promise.all([
    settle(() => db.from('invoice_line_allocations')
      .select('allocation_set_id, amount_cents, allocation_sets!invoice_line_allocations_allocation_set_id_fkey(is_active, entity_type, payment_method, check_number, reference_number, payment_date)')
      .eq('invoice_id', invoiceId)),
    settle(() => db.from('prepay_applications').select('applied_amount_cents, applied_at').eq('invoice_id', invoiceId)),
    settle(() => isCreditMemo
      ? db.from('credit_memo_applications').select('amount_cents, applied_at, other:invoices!credit_memo_applications_target_invoice_id_fkey(invoice_number)')
        .eq('credit_memo_id', invoiceId).is('reversed_at', null)
      : db.from('credit_memo_applications').select('amount_cents, applied_at, other:invoices!credit_memo_applications_credit_memo_id_fkey(invoice_number)')
        .eq('target_invoice_id', invoiceId).is('reversed_at', null)),
    settle(() => db.from('write_offs').select('amount_cents, created_at, kind').eq('invoice_id', invoiceId).is('reversed_at', null)),
  ]);

  // One row per payment (allocation set): a payment can cover several lines of the invoice.
  type Alloc = { allocation_set_id: string; amount_cents: number; allocation_sets: { is_active: boolean; entity_type: string; payment_method: string | null; check_number: string | null; reference_number: string | null; payment_date: string | null } | null };
  const pays = new Map<string, InvoiceActivityEntry>();
  for (const a of allocs as Alloc[]) {
    const s = a.allocation_sets;
    if (!s || !s.is_active || s.entity_type !== 'payment') continue;
    const prev = pays.get(a.allocation_set_id);
    if (prev) { prev.cents += Number(a.amount_cents); continue; }
    const how = s.check_number ? `check #${s.check_number}` : [s.payment_method, s.reference_number].filter(Boolean).join(' ');
    pays.set(a.allocation_set_id, { kind: 'PAY', date: businessDay(s.payment_date), cents: Number(a.amount_cents), description: how ? `Payment, ${how}` : 'Payment' });
  }
  type Prepay = { applied_amount_cents: number; applied_at: string | null };
  type Credit = { amount_cents: number; applied_at: string | null; other: { invoice_number: string | null } | null };
  type WriteOff = { amount_cents: number; created_at: string | null; kind?: string | null };
  return ([
    ...pays.values(),
    ...(prepays as Prepay[]).map((p): InvoiceActivityEntry => ({ kind: 'PREPAY', date: businessDay(p.applied_at), cents: Number(p.applied_amount_cents), description: 'Prepay applied' })),
    ...(credits as Credit[]).map((c): InvoiceActivityEntry => ({
      kind: 'CREDIT', date: businessDay(c.applied_at), cents: Number(c.amount_cents),
      description: isCreditMemo ? `Applied to invoice ${c.other?.invoice_number ?? ''}`.trim() : `Credit memo ${c.other?.invoice_number ?? ''} applied`.replace('  ', ' '),
    })),
    // M5's early-pay discount prints from get_invoice_early_pay (the same row for every role), not from its write-off.
    ...(writeOffs as WriteOff[]).filter((w) => w.kind !== 'early_pay_discount')
      .map((w): InvoiceActivityEntry => ({ kind: 'WRITE-OFF', date: businessDay(w.created_at), cents: Number(w.amount_cents), description: 'Write-off' })),
  ] as InvoiceActivityEntry[]).sort(byLogOrder);
}
