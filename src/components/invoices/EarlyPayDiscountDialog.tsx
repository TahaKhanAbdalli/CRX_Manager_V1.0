import { useEffect, useId, useState } from 'react';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import DatePicker from '../ui/DatePicker';
import { useToast } from '../ui/Toast';
import { useAuth } from '../../contexts/AuthContext';
import { useIdempotencyKey } from '../../hooks/useIdempotencyKey';
import { assertRpcResult, sanitizeError, supabase } from '../../lib/db';
import { formatCents as fmt } from '../../lib/money';
import { formatEarlyPayDate } from '../../lib/earlyPay';
import { Sentry } from '../../lib/sentry';
import { toSentryError } from '../../lib/sentryError';

interface Props {
  open: boolean;
  onClose: () => void;
  invoiceId: string;
  invoiceNumber: string;
  customerName: string;
  invoiceDate: string;
  balanceCents: number;
  /** What the rate applies to: the invoice total less sales tax (get_invoice_early_pay's base_cents). */
  baseCents: number;
  current: { offerCents: number; discountDate: string | null; ratePct: number | null };
  /** Called with the invoice the save was for. */
  onSaved: (invoiceId: string) => void | Promise<void>;
}

/** A rate typed with at most two decimals, as hundredths of a percent; null if not a valid rate. */
function rateHundredths(text: string): number | null {
  const t = text.trim();
  if (!/^\d{1,2}(\.\d{1,2})?$/.test(t)) return null;
  const [whole, frac = ''] = t.split('.');
  return Number(whole) * 100 + Number(frac.padEnd(2, '0'));
}

/** Why the typed rate can't be saved (null when it can, or nothing is typed yet). */
function offerProblem(rate: string, rateOk: boolean, offerCents: number, balanceCents: number): string | null {
  if (!rateOk) return rate.trim() === '' ? null : 'Enter a rate above 0 and below 100, with at most two decimals.';
  if (offerCents <= 0) return 'This rate rounds to $0.00 on this invoice.';
  if (offerCents > balanceCents) return `The discount (${fmt(offerCents)}) is more than the balance still owed (${fmt(balanceCents)}).`;
  return null;
}

/**
 * Admin's early-pay discount on one posted chemical-sale invoice (M5; Mason 2026-11-04: "editable on each sale").
 * The database works out the amount (set_invoice_early_pay_discount); the preview here uses the same half-up rule.
 */
export default function EarlyPayDiscountDialog({
  open, onClose, invoiceId, invoiceNumber, customerName, invoiceDate, balanceCents, baseCents, current, onSaved,
}: Props) {
  const { profile } = useAuth();
  const { toast } = useToast();
  const idem = useIdempotencyKey('set_invoice_early_pay_discount', profile?.id || '');
  const rateId = useId();
  const [rate, setRate] = useState('');
  const [date, setDate] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setRate(current.ratePct != null && current.offerCents > 0 ? String(current.ratePct) : '');
    setDate(current.offerCents > 0 ? current.discountDate : null);
  }, [open, invoiceId, current.ratePct, current.offerCents, current.discountDate]);

  const hundredths = rateHundredths(rate);
  const rateOk = hundredths !== null && hundredths > 0 && hundredths < 10000;
  // Whole cents, half up, exactly (BigInt): the database's own rule.
  const offerCents = rateOk ? Number((2n * BigInt(baseCents) * BigInt(hundredths) + 10000n) / 20000n) : 0;
  const dateOk = !!date && date >= invoiceDate;
  const problem = offerProblem(rate, rateOk, offerCents, balanceCents);
  // Taha 2026-12-01: an offer set after an on-time payment settles at once; the database decides (Sol r3: no promise),
  // and past exact whole numbers the comparison is not trusted.
  const settlesNow = offerCents === balanceCents && Number.isSafeInteger(balanceCents) && Number.isSafeInteger(offerCents);

  const save = async (remove: boolean) => {
    const scope = remove ? `${invoiceId}:remove` : `${invoiceId}:${hundredths}:${date}`;
    if (!remove && (hundredths === null || !date)) return;
    setSaving(true);
    try {
      const { data, error } = await supabase.rpc('set_invoice_early_pay_discount', {
        p_invoice_id: invoiceId,
        p_rate_pct: remove ? 0 : (hundredths as number) / 100,
        p_discount_date: remove ? null : date,
        p_idempotency_key: idem.getKeyFor(scope),
      });
      if (error) throw error;
      const result = assertRpcResult<{ offer_cents: number; taken_cents: number }>(data, 'set_invoice_early_pay_discount');
      idem.resetKeyFor(scope);
      toast('success', remove ? `Early-pay discount removed from ${invoiceNumber}`
        : result.taken_cents > 0 ? `Early-pay discount ${fmt(result.taken_cents)} taken: ${invoiceNumber} was already paid in full by that date`
          : `Early-pay discount set: ${fmt(result.offer_cents)} if paid in full by ${formatEarlyPayDate(date as string)}`);
      onClose();
    } catch (err: unknown) {
      Sentry.captureException(toSentryError(err), { extra: { context: 'set_invoice_early_pay_discount' } });
      toast('error', sanitizeError(err));
      setSaving(false);
      return;
    }
    setSaving(false);
    // The save is confirmed; a failed reload is the page's own load error, never a second save (Sol r1).
    try { await onSaved(invoiceId); } catch (err: unknown) {
      Sentry.captureException(toSentryError(err), { extra: { context: 'set_invoice_early_pay_discount reload' } });
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => { if (!saving) onClose(); }}
      closeDisabled={saving}
      title="Early-pay discount"
      subtitle={`${invoiceNumber} · ${customerName}`}
      footer={(
        <div className="flex flex-col-reverse gap-2 md:flex-row md:items-center">
          {current.offerCents > 0 && (
            <button type="button" disabled={saving} onClick={() => void save(true)}
              className="min-h-11 rounded-lg px-3 text-sm font-medium text-red-700 hover:bg-red-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-crx-green disabled:opacity-50 md:min-h-0 md:py-2">
              Remove offer
            </button>
          )}
          <span className="hidden flex-1 md:block" />
          <Button variant="secondary" className="min-h-11 md:min-h-0" disabled={saving} onClick={onClose}>Cancel</Button>
          <Button className="min-h-11 md:min-h-0" loading={saving} disabled={!rateOk || !dateOk || problem !== null} onClick={() => void save(false)}>
            Save
          </Button>
        </div>
      )}
    >
      <div className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-[8rem_minmax(0,1fr)]">
          <div>
            <label htmlFor={rateId} className="mb-1 block text-sm font-medium text-nav-dark">Discount</label>
            <span className="flex rounded-lg border border-gray-300 bg-white focus-within:border-crx-green focus-within:ring-2 focus-within:ring-crx-green/20">
              <input
                id={rateId}
                inputMode="decimal"
                value={rate}
                disabled={saving}
                aria-describedby={`${rateId}-help`}
                aria-invalid={problem !== null}
                onChange={(e) => setRate(e.target.value)}
                className="block min-h-11 w-full min-w-0 rounded-l-lg border-0 px-3 py-2 text-right text-base text-nav-dark focus:outline-none md:min-h-0 md:text-sm"
              />
              <span className="flex items-center rounded-r-lg border-l border-gray-200 bg-cream px-3 text-sm text-secondary">%</span>
            </span>
            <p id={`${rateId}-help`} className="mt-1 text-xs text-gray-500">Above 0, below 100</p>
          </div>
          <DatePicker
            label="Paid in full by"
            value={date}
            onChange={setDate}
            minValue={invoiceDate}
            disabled={saving}
            helper={`On or after the invoice date, ${formatEarlyPayDate(invoiceDate)}`}
          />
        </div>
        {problem && <p role="alert" className="text-sm text-red-600">{problem}</p>}
        <p className="text-xs text-secondary">The rate applies to the total less sales tax: {fmt(baseCents)}.</p>
        {rateOk && dateOk && !problem && (
          <div role="status" className="rounded-lg bg-crx-green-light/40 p-3 ring-1 ring-inset ring-emerald-200">
            {settlesNow ? (
              <p className="text-sm text-nav-dark">
                The rest owed is the discount (<span className="font-semibold">{fmt(offerCents)}</span>). If every payment was dated
                by {formatEarlyPayDate(date as string)}, saving takes it now; if not, nothing is saved and the reason is shown.
              </p>
            ) : (
              <>
                <p className="text-sm text-nav-dark">
                  Discount <span className="font-semibold">{fmt(offerCents)}</span> · grower pays{' '}
                  <span className="font-semibold">{fmt(balanceCents - offerCents)}</span> by {formatEarlyPayDate(date as string)}
                </p>
                <p className="mt-0.5 text-xs text-secondary">
                  Any payment dated by then that pays the rest in full takes it, with no extra step. Reprint or re-email the invoice so the grower sees it.
                </p>
              </>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

/** Admin's Change… / Set… link-button for the offer, at the foot of Amount due. */
export function EarlyPayChangeButton({ hasOffer, onClick }: { hasOffer: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} aria-label={hasOffer ? 'Change the early-pay discount' : 'Set an early-pay discount'}
      className="min-h-11 rounded px-1 text-sm font-semibold text-crx-green underline underline-offset-2 hover:text-crx-green-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-crx-green md:min-h-8">
      {hasOffer ? 'Change…' : 'Set…'}
    </button>
  );
}
