import type { ReactNode } from 'react';
import Card from '../ui/Card';
import { formatCentsMinus as fmt } from '../../lib/money';
import { earlyPayBlockedWhy, formatEarlyPayDate } from '../../lib/earlyPay';
import type { InvoiceBreakdown } from '../../lib/invoiceChargeLines';

interface Props {
  breakdown: InvoiceBreakdown;
  /** The invoice's own total (total_amount_cents); the breakdown rows show only when saved and adding up to it, as on the PDF. */
  totalCents: number;
  /** Unsaved edits on a saved invoice: the saved total stays until Save, with no rows (unsaved rows would read as saved). */
  dirty?: boolean;
  /** The first row: "Products", or "Subtotal" on a field application (its fee is not a product). */
  firstLabel?: 'Products' | 'Subtotal';
  /** Written off so far (write_off_cents). */
  writtenOffCents?: number;
  /** Null on a new invoice: nothing paid or due yet. */
  paidCents: number | null;
  prepayCents: number;
  /** Credit applied, signed as the balance takes it off (credit_applied_cents; negative on a credit memo, whose balance it raises). */
  creditAppliedCents?: number;
  balanceCents: number;
  /** Admins only (cost is admin-only); null hides cost and margin. */
  admin: { costCents: number; marginCents: number; marginPct: number | null } | null;
  /** The standing discount control (admin, chemical-sale draft). */
  discountControl?: ReactNode;
  /** M5: the early-pay offer and the discount taken (get_invoice_early_pay); null hides the block. */
  earlyPay?: EarlyPayView | null;
  /** M5: admin's Change… / Set… button for the offer. */
  earlyPayAction?: ReactNode;
}

export interface EarlyPayView {
  offerCents: number;
  discountDate: string | null;
  baseCents: number;
  ratePct: number | null;
  takenCents: number;
  /** The day the discount was earned: the last payment date counted (get_invoice_early_pay's paid_on). */
  takenOn: string | null;
  /** Why an untaken offer can no longer be earned (get_invoice_early_pay's blocked), or null. */
  blocked?: string | null;
  /** Chicago business day, to say when an untaken offer has ended. */
  today: string;
}

/** The early-pay block at the foot of Amount due: the offer, or what was taken, or that it ended. */
function EarlyPayBlock({ view, balanceCents, action }: { view: EarlyPayView; balanceCents: number; action?: ReactNode }) {
  const { offerCents, discountDate, baseCents, ratePct, takenCents, takenOn, blocked, today } = view;
  let body: ReactNode;
  if (takenCents > 0) {
    body = (
      <p className="text-emerald-800">
        Taken: paid in full{takenOn ? ` on ${formatEarlyPayDate(takenOn)}` : ''}{discountDate ? `, by ${formatEarlyPayDate(discountDate)}` : ''}.
      </p>
    );
  } else if (offerCents > 0 && discountDate) {
    body = balanceCents <= 0 ? (
      <p className="text-secondary">Not taken: paid without the discount.</p>
    ) : blocked ? (
      <p className="text-secondary">
        {formatEarlyPayDate(discountDate)} offer can no longer be taken: {earlyPayBlockedWhy(blocked, discountDate)}.
      </p>
    ) : today > discountDate ? (
      <p className="text-secondary">Ended {formatEarlyPayDate(discountDate)}: not paid in full by then.</p>
    ) : (
      <>
        <p className="text-nav-dark"><span className="font-semibold">{fmt(offerCents)}</span> off if paid in full by <span className="font-semibold">{formatEarlyPayDate(discountDate)}</span></p>
        <p className="text-xs leading-[18px] text-secondary">
          {ratePct != null ? `${ratePct}% of ${fmt(baseCents)}, the total less sales tax. ` : ''}
          {balanceCents > offerCents ? `Pay ${fmt(balanceCents - offerCents)} by that date to take it.` : ''}
        </p>
      </>
    );
  } else {
    body = <p className="text-secondary">None on this invoice.</p>;
  }
  return (
    <section aria-labelledby="invoice-early-pay" className="space-y-1 border-t border-gray-100 pt-3">
      <div className="flex items-center justify-between gap-2">
        <h3 id="invoice-early-pay" className="text-sm font-semibold text-nav-dark">Early-pay discount</h3>
        {action}
      </div>
      {body}
    </section>
  );
}

function Row({ label, cents, className = 'text-secondary' }: { label: string; cents: number; className?: string }) {
  return (
    <div className={`flex justify-between gap-3 ${className}`}>
      <span>{label}</span>
      <span className="whitespace-nowrap tabular-nums text-nav-dark">{fmt(cents)}</span>
    </div>
  );
}

/**
 * Admin only. While there are unsaved edits the total is the saved one, but cost and margin follow the edited lines;
 * the discount and tax lines are the database's, worked out again only on save.
 */
function CostAndMargin({ costCents, marginCents, marginPct, dirty }: NonNullable<Props['admin']> & { dirty: boolean }) {
  return (
    <div className="flex flex-wrap justify-between gap-x-3 gap-y-1 rounded-lg bg-gray-50 px-3 py-2 text-secondary">
      <span>Cost <span className="tabular-nums text-nav-dark">{fmt(costCents)}</span></span>
      <span>Margin <span className={`font-medium tabular-nums ${marginCents > 0 ? 'text-crx-green' : 'text-red-600'}`}>
        {fmt(marginCents)}{marginPct != null && ` · ${marginPct.toFixed(1)}%`}
      </span></span>
      {dirty && <span className="w-full text-xs">Cost and margin include your unsaved line edits; discount and tax update when you save.</span>}
    </div>
  );
}

/** What came off the total (money in, the early-pay discount, write-offs, credit) and the balance still owed. */
function PaidRows({ paidCents, prepayCents, earlyPayTakenCents, writtenOffCents, creditAppliedCents, balanceCents }: {
  paidCents: number; prepayCents: number; earlyPayTakenCents: number; writtenOffCents: number; creditAppliedCents: number; balanceCents: number;
}) {
  return (
    <>
      <Row label="Paid" cents={paidCents} />
      {prepayCents > 0 && <Row label="Prepay applied" cents={prepayCents} />}
      {earlyPayTakenCents > 0 && <Row label="Early-pay discount" cents={earlyPayTakenCents} className="text-secondary [&>span:last-child]:text-emerald-800" />}
      {writtenOffCents - earlyPayTakenCents > 0 && <Row label="Written off" cents={writtenOffCents - earlyPayTakenCents} />}
      {creditAppliedCents !== 0 && <Row label="Credit applied" cents={creditAppliedCents} />}
      <div className="flex justify-between gap-3 text-lg font-semibold text-nav-dark">
        <span>Balance due</span>
        <span className={`whitespace-nowrap tabular-nums ${balanceCents > 0 ? 'text-red-600' : 'text-crx-green'}`}>{fmt(balanceCents)}</span>
      </div>
    </>
  );
}

/** What the invoice adds up to (products, charges, discount, tax) and what is still owed. */
export default function InvoiceAmountDue({
  breakdown, totalCents, dirty = false, firstLabel = 'Products', writtenOffCents = 0, paidCents, prepayCents, creditAppliedCents = 0, balanceCents, admin, discountControl,
  earlyPay = null, earlyPayAction,
}: Props) {
  // M5: the early-pay discount taken is part of write_off_cents; it gets its own row.
  const earlyPayTakenCents = Math.min(earlyPay?.takenCents ?? 0, writtenOffCents);
  const { productsCents, charges, discount, tax } = breakdown;
  const showRows = !dirty && breakdown.totalCents === totalCents;
  return (
    <Card>
      <section aria-labelledby="invoice-amount-due" className="space-y-3 text-sm">
        <h2 id="invoice-amount-due" className="font-heading text-xl font-semibold text-nav-dark">Amount due</h2>
        {showRows && (
          <>
            {(productsCents !== 0 || charges.length === 0) && <Row label={firstLabel} cents={productsCents} />}
            {charges.map((c) => <Row key={c.label} label={c.label} cents={c.cents} />)}
            {discount && <Row label={discount.label} cents={discount.cents} />}
            {tax && <Row label={tax.label} cents={tax.cents} />}
          </>
        )}
        <div className={`flex justify-between gap-3 text-base font-semibold text-nav-dark ${showRows ? 'border-t border-gray-100 pt-3' : ''}`}>
          <span>Invoice total</span>
          <span className="tabular-nums">{fmt(totalCents)}</span>
        </div>
        {dirty && <p className="text-xs text-secondary">Totals update when you save</p>}
        {paidCents !== null && (
          <PaidRows paidCents={paidCents} prepayCents={prepayCents} earlyPayTakenCents={earlyPayTakenCents}
            writtenOffCents={writtenOffCents} creditAppliedCents={creditAppliedCents} balanceCents={balanceCents} />
        )}
        {admin && <CostAndMargin {...admin} dirty={dirty} />}
        {earlyPay && <EarlyPayBlock view={earlyPay} balanceCents={balanceCents} action={earlyPayAction} />}
        {discountControl && <div className="border-t border-gray-100 pt-3">{discountControl}</div>}
      </section>
    </Card>
  );
}
