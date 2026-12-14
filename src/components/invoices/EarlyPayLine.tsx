import { forwardRef } from 'react';
import { AlertCircle, Check, Tag } from 'lucide-react';
import Button from '../ui/Button';
import { formatCents as fmt } from '../../lib/money';
import { earlyPayBlockedWhy, formatEarlyPayDate, type EarlyPayLineState } from '../../lib/earlyPay';

interface Props {
  id: string;
  state: EarlyPayLineState;
  invoiceNumber: string;
  disabled?: boolean;
  /** Puts this amount in the invoice's payment box. */
  onFill: (cents: number) => void;
  /** Takes a fill back out. */
  onUndo?: () => void;
  /** Record Payment: what a near-miss Fill frees goes to prepay. The single-invoice form replaces the amount instead. */
  showPrepay?: boolean;
}

const btn = 'min-h-11 shrink-0 md:min-h-0';

/**
 * One line under an invoice that offers an early-pay discount (M5): the offer, a fill that takes it, a near miss, a
 * part payment, or an offer that ended by the payment date. The database decides; this only says what will happen.
 * The ref lands on the line's button so focus can follow Fill / Undo.
 */
const EarlyPayLine = forwardRef<HTMLButtonElement, Props>(function EarlyPayLine(
  { id, state, invoiceNumber, disabled = false, onFill, onUndo, showPrepay = true },
  ref,
) {
  if (state.kind === 'none') return null;
  const row = 'flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] leading-5 text-secondary';
  const text = 'flex min-w-0 flex-[1_1_16rem] items-start gap-1.5';
  const tag = <Tag aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-crx-green" />;

  if (state.kind === 'blocked') {
    const why = earlyPayBlockedWhy(state.reason, state.discountDate);
    return (
      <div id={id} className={row}>
        <span className={text}>
          <Tag aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-gray-400" />
          <span>No early-pay discount: {why}.</span>
        </span>
      </div>
    );
  }
  if (state.kind === 'ended') {
    return (
      <div id={id} className={row}>
        <span className={text}>
          <Tag aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-gray-400" />
          <span>Early-pay discount ended {formatEarlyPayDate(state.discountDate)} (payment date {formatEarlyPayDate(state.paymentDate).replace(/, \d{4}$/, '')}).</span>
        </span>
      </div>
    );
  }
  if (state.kind === 'filled') {
    return (
      <div id={id} className={row}>
        <span className={`${text} text-emerald-800`}>
          <Check aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
          <span><span className="font-semibold">{fmt(state.filledCents)} filled: pays in full with the early-pay discount.</span> {fmt(state.offerCents)} comes off when you apply this payment; balance $0.00.</span>
        </span>
        {onUndo && (
          <Button ref={ref} variant="secondary" size="sm" showChevron={false} className={btn} disabled={disabled}
            aria-label={`Undo the fill on ${invoiceNumber}`} onClick={onUndo}>
            Undo
          </Button>
        )}
      </div>
    );
  }
  if (state.kind === 'part') {
    return (
      <div id={id} className={row}>
        <span className={text}>
          {tag}
          <span>Part payment: no discount yet. It is taken if the rest ({fmt(state.restCents)}) is paid by <span className="font-semibold text-nav-dark">{formatEarlyPayDate(state.discountDate)}</span>.</span>
        </span>
      </div>
    );
  }
  if (state.kind === 'near_miss') {
    return (
      <div id={id} className={row}>
        <span className={text}>
          <AlertCircle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
          <span>
            <span className="font-semibold text-nav-dark">
              {state.owingCents > 0 ? `Leaves ${fmt(state.owingCents)} owing, so no early-pay discount.` : 'Pays the full price, so no early-pay discount.'}
            </span>{' '}
            Fill {fmt(state.fillCents)} to take {fmt(state.offerCents)}{showPrepay && state.toPrepayCents > 0 ? ` (${fmt(state.toPrepayCents)} of the check goes to prepay)` : ''}.
          </span>
        </span>
        <Button ref={ref} variant="secondary" size="sm" showChevron={false} className={btn} disabled={disabled || !state.canFill}
          aria-label={`Fill ${fmt(state.fillCents)} on ${invoiceNumber} to take the ${fmt(state.offerCents)} discount`}
          aria-describedby={state.canFill ? undefined : `${id}-why`}
          onClick={() => onFill(state.fillCents)}>
          Fill {fmt(state.fillCents)}
        </Button>
        {!state.canFill && <span id={`${id}-why`} className="text-xs text-secondary">The check does not cover it</span>}
      </div>
    );
  }
  return (
    <div id={id} className={row}>
      <span className={text}>
        {tag}
        <span>Early-pay discount <span className="font-semibold text-nav-dark">{fmt(state.offerCents)}</span> if paid in full by <span className="font-semibold text-nav-dark">{formatEarlyPayDate(state.discountDate)}</span>.</span>
      </span>
      <Button ref={ref} variant="secondary" size="sm" showChevron={false} className={btn} disabled={disabled || !state.canFill}
        aria-label={`Fill ${fmt(state.fillCents)} on ${invoiceNumber} to take the ${fmt(state.offerCents)} discount`}
        aria-describedby={state.canFill ? undefined : `${id}-why`}
        onClick={() => onFill(state.fillCents)}>
        Fill {fmt(state.fillCents)}
      </Button>
      {!state.canFill && <span id={`${id}-why`} className="text-xs text-secondary">Not enough left of this check</span>}
    </div>
  );
});

export default EarlyPayLine;
