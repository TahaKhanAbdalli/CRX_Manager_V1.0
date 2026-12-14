/**
 * OpeningBalanceDialog — M14 (design approved 3 Dec, canvas page m14 B1–B5): the admin dialog "Opening balance".
 * Owes us posts an "Opening balance" invoice; Is in credit adds a prepay credit. Two warnings never block (an earlier
 * opening balance; a CRX invoice dated earlier). The database (record_opening_balance) decides and refuses; a refusal
 * shows at the top with "Nothing was saved". The same balance again (kind, amount, as-of date) is refused by the database
 * until the admin confirms a second one, as M9 does for a repeated refund reference (Taha 6 Dec).
 */
import { useEffect, useRef, useState } from 'react';
import { useIdempotencyKey } from '../../hooks/useIdempotencyKey';
import { Link } from 'react-router-dom';
import { AlertTriangle, CircleX, FilePlus2, Wallet } from 'lucide-react';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import DatePicker from '../ui/DatePicker';
import { useToast } from '../ui/Toast';
import { useAuth } from '../../contexts/AuthContext';
import { CriticalActionHandledError, runCriticalAction } from '../../lib/criticalAction';
import { formatCents as fmt } from '../../lib/money';
import { parseLocalDate, todayInBusinessTz } from '../../lib/dateUtils';
import { Sentry } from '../../lib/sentry';
import { toSentryError } from '../../lib/sentryError';
import { loadClosedPeriods, openWindowText, type ClosedPeriod } from '../../lib/m9Reversals';
import {
  dueHelp, earlierInvoiceWarning, loadFirstInvoiceDay, openingErrors, parseOpeningAmount, previewText, sendOpeningBalance,
  type OpeningBalance, type OpeningErrors, type OpeningKind, type SendParams,
} from '../../lib/openingBalances';
import { Choice, Field } from '../prepay/RefundOrReturnParts';
import { inputClass, textareaClass } from '../prepay/formClasses';

interface Props {
  open: boolean;
  onClose: () => void;
  /** After it was recorded: reload the financials. */
  onRecorded: () => void;
  customerId: string;
  farmName: string;
  /** The customer's opening balances already recorded (the "Already has" warning; the database is the authority). */
  existing: OpeningBalance[];
  /** Whether `existing` has been read for this opening: Record waits while it loads; a failed read is said, never blocks. */
  existingState: 'loading' | 'ready' | 'failed';
}

const shortDay = (ymd: string) => parseLocalDate(ymd).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
/** "2 fields need a fix: Amount owed, As of." */
function fixLine(errors: OpeningErrors, kind: OpeningKind): string {
  const keys = Object.keys(errors);
  const names = keys.map((k) => (k === 'amount' ? (kind === 'owed' ? 'Amount owed' : 'Credit amount') : k === 'due' ? 'Due date' : 'As of'));
  return `${keys.length} field${keys.length === 1 ? ' needs' : 's need'} a fix: ${names.join(', ')}.`;
}

const recordLabel = (saving: boolean, checking: boolean, secondOk: boolean, hasEarlier: boolean) =>
  saving ? 'Recording…' : checking ? 'Checking earlier balances…' : secondOk ? 'Record a second one' : hasEarlier ? 'Add another opening balance' : 'Record opening balance';

/** A save, its retry key and an unknown outcome belong to the admin who pressed Record: another admin signing in starts
 * the dialog afresh, and the first one's late reply lands on an unmounted dialog (Sol r9 H1). */
export default function OpeningBalanceDialog(props: Props) {
  const { profile } = useAuth();
  return <OpeningBalanceForm key={profile?.id ?? ''} {...props} />;
}

function OpeningBalanceForm({ open, onClose, onRecorded, customerId, farmName, existing, existingState }: Props) {
  const { profile } = useAuth();
  const { toast } = useToast();
  const today = todayInBusinessTz();
  const [kind, setKind] = useState<OpeningKind>('owed');
  const [amount, setAmount] = useState('');
  const [asOf, setAsOf] = useState<string | null>(today);
  const [due, setDue] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [closed, setClosed] = useState<ClosedPeriod[]>([]);
  const [firstInvoiceDay, setFirstInvoiceDay] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setFirstInvoiceDay(null);
    setClosed([]); // never the last opening's months: a failed read leaves the hint out (Sol r8 MED)
    // Both are previews only: a failed read leaves the hint out and never blocks a save.
    loadClosedPeriods().then((c) => { if (live) setClosed(c); }).catch((err) => Sentry.captureException(toSentryError(err), { extra: { context: 'm14_closed_periods' } }));
    loadFirstInvoiceDay(customerId).then((d) => { if (live) setFirstInvoiceDay(d); }).catch((err) => Sentry.captureException(toSentryError(err), { extra: { context: 'm14_first_invoice' } }));
    return () => { live = false; };
  }, [open, customerId]);

  const parsed = parseOpeningAmount(amount);
  const amountCents = parsed.cents;
  const errors = openingErrors({ amountCents, amountError: parsed.error, asOf, today, closed, due: kind === 'owed' ? due : null, kind });
  const errorCount = Object.keys(errors).length;
  const err = (k: keyof typeof errors) => (tried ? errors[k] : undefined);
  const earlier = kind === 'owed' ? earlierInvoiceWarning(firstInvoiceDay, asOf, closed, today) : null;
  const latest = existing.find((o) => o.active);
  const dueSent = kind === 'owed' && due && due !== asOf ? due : null;
  // The database refused this exact balance as already recorded: the admin may confirm a second one. The confirmation
  // belongs to the entry it was given for; changing the kind, amount or date takes it back.
  const entryId = JSON.stringify([customerId, kind, amountCents, asOf]);
  const [duplicateFor, setDuplicateFor] = useState<string | null>(null);
  const [secondOkFor, setSecondOkFor] = useState<string | null>(null);
  // A send whose outcome is unknown may have saved: the form stays as sent (Record again replays it, or Cancel) so an
  // edited resend can never record a second balance; closing reloads the Financials so a landed save shows.
  const [uncertain, setUncertain] = useState(false);
  // A changed entry starts clean: no tick and no refusal carried over from other values.
  useEffect(() => { setSecondOkFor(null); setRefused(null); }, [entryId]);
  // A reply that lands after this dialog is gone (another customer opened on the page) never acts on the new screen.
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const duplicate = duplicateFor === entryId;
  const secondOk = duplicate && secondOkFor === entryId;
  // One retry key per exact send: a double click or a resend after a lost reply replays it; the database's duplicate
  // check covers a resend from a reopened dialog.
  const key = useIdempotencyKey('record_opening_balance', profile?.id || '', JSON.stringify([entryId, dueSent, note.trim(), secondOk]));

  const reset = () => { setKind('owed'); setAmount(''); setAsOf(today); setDue(null); setNote(''); setTried(false); setRefused(null); setDuplicateFor(null); setSecondOkFor(null); setUncertain(false); };
  const close = () => { if (saving) return; if (uncertain) onRecorded(); reset(); onClose(); };

  const record = async () => {
    setTried(true);
    if (amountCents === null || !asOf || existingState === 'loading' || (!uncertain && (errorCount || (duplicate && !secondOk)))) return;
    setRefused(null);
    const params: SendParams = { p_customer_id: customerId, p_kind: kind, p_amount_cents: amountCents, p_as_of: asOf,
      p_due_date: dueSent ?? undefined, p_note: note.trim() || undefined, p_idempotency_key: key.getKey(), p_allow_duplicate: secondOk };
    const result = await runCriticalAction({
      action: async () => {
        const r = await sendOpeningBalance(params).catch((e: unknown) => { setUncertain(true); throw e; });
        // A duplicate is a definite answer (this key saved nothing): it ends an unknown outcome, so the tick is usable.
        if (r.kind === 'duplicate') {
          setDuplicateFor(entryId); setUncertain(false);
          // Said aloud in the banner (role alert); focus moves to the tick, since Record is disabled until it is ticked.
          setRefused('Nothing was saved. The same opening balance is already recorded. Tick the box below to record a second, separate one.');
        }
        if (r.kind === 'refused') {
          // A refusal raised before the receipt check (signed out, role) says nothing about an earlier unknown press:
          // the form stays as sent until a retry gets a real answer (Sol r8 H1).
          const stillUnknown = r.unknown || (uncertain && !!r.beforeReceipt);
          setRefused(stillUnknown && !r.unknown ? `Your earlier press may have saved. ${r.text.replace(/^Nothing was saved\. /, '')} Then press Record again: if it saved, you'll be told it is already recorded.` : r.text);
          setUncertain(stillUnknown);
          if (r.replayVoided) key.resetKey();
        }
        if (r.kind !== 'ok') throw new CriticalActionHandledError(r.kind);
        return r;
      },
      toast,
      setLoading: setSaving,
      sentryTag: 'record_opening_balance',
    });
    if (!result || !alive.current) return;
    key.resetKey();
    toast('success', `Opening balance recorded${result.invoiceNumber ? ` · ${result.invoiceNumber}` : ''}`);
    onRecorded();
    reset();
    onClose();
  };

  return (
    <Modal
      open={open}
      onClose={close}
      closeDisabled={saving}
      title="Opening balance"
      subtitle={`${farmName} · from Chem Man`}
      maxWidth="max-w-2xl"
      footer={
        <div className="flex w-full flex-col-reverse gap-2.5 md:flex-row md:items-center md:justify-end">
          {tried && errorCount > 0 && (
            <span role="alert" className="text-center text-[13px] text-red-600 max-md:order-last md:mr-auto md:text-left">{fixLine(errors, kind)}</span>
          )}
          <Button variant="ghost" onClick={close} disabled={saving} className="max-md:order-first max-md:min-h-11">Cancel</Button>
          {/* Record waits for the earlier balances: it says so with a spinner, never a pale label that reads as broken (Test 1). */}
          <span role="status" className="sr-only">{existingState === 'loading' ? 'Checking earlier opening balances. Record opens when done.' : ''}</span>
          <Button onClick={record} loading={saving || existingState === 'loading'} disabled={duplicate && !secondOk} className="max-md:min-h-11">
            {recordLabel(saving, existingState === 'loading', secondOk, !!latest)}
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3.5">
        {existingState === 'failed' && (
          <p className="flex gap-2.5 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-[13px] text-amber-800">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Couldn't check this customer's earlier opening balances. Look at Financials before adding one.</span>
          </p>
        )}
        <Notices refused={refused} latest={(duplicate && existing.find((o) => o.active && o.kind === kind && o.cents === amountCents && o.day === asOf)) || latest} duplicate={duplicate} amountCents={amountCents} asOf={asOf} kind={kind}
          secondOk={secondOk} onSecondOk={(v) => setSecondOkFor(v ? entryId : null)} saving={saving} locked={uncertain} />
        <fieldset disabled={saving || uncertain} className="m-0 flex min-w-0 flex-col gap-3.5 border-0 p-0">
        <OpeningFields kind={kind} setKind={setKind} amount={amount} setAmount={setAmount} asOf={asOf} setAsOf={setAsOf}
          due={due} setDue={setDue} dueSent={dueSent} note={note} setNote={setNote} err={err} closed={closed} today={today}
          earlier={earlier} preview={previewText(kind, farmName, amountCents)} />
        </fieldset>
      </div>
    </Modal>
  );
}

function OpeningFields({ kind, setKind, amount, setAmount, asOf, setAsOf, due, setDue, dueSent, note, setNote, err, closed, today, earlier, preview }: {
  kind: OpeningKind; setKind: (k: OpeningKind) => void; amount: string; setAmount: (v: string) => void;
  asOf: string | null; setAsOf: (v: string | null) => void; due: string | null; setDue: (v: string | null) => void; dueSent: string | null;
  note: string; setNote: (v: string) => void; err: (k: keyof OpeningErrors) => string | undefined; closed: ClosedPeriod[]; today: string;
  earlier: ReturnType<typeof earlierInvoiceWarning>; preview: string;
}) {
  return (
    <>
      <fieldset>
        <legend className="mb-2 text-sm font-medium text-secondary">On switch day, this customer…</legend>
        <div className="grid gap-3 min-[360px]:grid-cols-2">
          <Choice checked={kind === 'owed'} onPick={() => setKind('owed')} icon={<FilePlus2 className="h-4 w-4" />} title="Owes us" text="Posts an invoice they owe" />
          <Choice checked={kind === 'credit'} onPick={() => setKind('credit')} icon={<Wallet className="h-4 w-4" />} title="Is in credit" text="Adds prepay they can use" />
        </div>
      </fieldset>
      <div className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
        <Field id="m14-amount" label={kind === 'owed' ? 'Amount owed' : 'Credit amount'} required error={err('amount')}>
          <div className="relative">
            <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-500" aria-hidden="true">$</span>
            <input id="m14-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-invalid={!!err('amount')}
              aria-describedby="m14-amount-help" className={`${inputClass(err('amount'))} pl-7 tabular-nums`} data-autofocus />
          </div>
        </Field>
        <div className="flex min-w-0 flex-col gap-1.5">
          <DatePicker label="As of *" value={asOf} onChange={setAsOf} error={err('asOf')}
            helper={`Open month only: ${openWindowText(closed, today)}`} />
        </div>
        {kind === 'owed' && (
          <div className="flex min-w-0 flex-col gap-1.5 sm:col-span-2">
            <DatePicker label="Due date (optional)" value={due ?? asOf} onChange={setDue} error={err('due')} helper={dueHelp(dueSent, asOf, today)} />
          </div>
        )}
      </div>
      {earlier && (
        <p className="flex flex-wrap items-center gap-2.5 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-[13px] text-amber-800">
          <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">{earlier.text}</span>
          {earlier.useDay && (
            <Button variant="secondary" size="sm" showChevron={false} onClick={() => setAsOf(earlier.useDay)}>Use {shortDay(earlier.useDay)}</Button>
          )}
        </p>
      )}
      <Field id="m14-note" label="Note (optional)" helper="Where the figure came from. It shows on the customer's detailed statement.">
        <textarea id="m14-note" value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={2000} className={textareaClass()} />
      </Field>
      <p aria-live="polite" className="rounded-xl border border-gray-200 bg-cream px-3.5 py-3 text-[13px] text-nav-dark">
        {preview}
      </p>
    </>
  );
}

function Notices({ refused, latest, duplicate, amountCents, asOf, kind, secondOk, onSecondOk, saving, locked }: {
  refused: string | null; latest: OpeningBalance | undefined; duplicate: boolean; amountCents: number | null; asOf: string | null;
  kind: OpeningKind; secondOk: boolean; onSecondOk: (v: boolean) => void; saving: boolean; locked: boolean;
}) {
  const tick = useRef<HTMLInputElement>(null);
  useEffect(() => { if (duplicate && !saving) tick.current?.focus(); }, [duplicate, saving]);
  return (
    <>
      {refused && (
        <p role="alert" className="flex gap-2.5 rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 text-[13px] text-red-700">
          <CircleX className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" /><span>{refused}</span>
        </p>
      )}
      {latest && (
        <p className="flex gap-2.5 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-[13px] text-amber-800">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span><b>Already has an opening balance of {fmt(latest.cents)} from {shortDay(latest.day)}</b>
            {/* No way out of the dialog while a save owns it (Sol r8 MED). */}
            {latest.invoiceId && <> on {saving
              ? <span className="font-semibold">{latest.invoiceNumber}</span>
              : <Link to={`/invoices/${latest.invoiceId}`} className="font-semibold text-inherit underline">{latest.invoiceNumber}</Link>}</>}.
            {' '}Add another only for a missing amount. A wrong one is fixed {latest.kind === 'credit' ? 'in Prepayment Manager' : 'on its invoice'}.</span>
        </p>
      )}
      {duplicate && amountCents !== null && asOf && (
        <label className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-[13px] text-amber-800">
          <input ref={tick} type="checkbox" checked={secondOk} onChange={(e) => onSecondOk(e.target.checked)} disabled={saving || locked} className="mt-0.5 h-4 w-4 shrink-0 accent-crx-green" />
          <span><b>The same opening balance is already recorded</b> ({fmt(amountCents)} {kind === 'owed' ? 'owed' : 'in credit'}, as of {shortDay(asOf)}). Tick to record a second, separate one.</span>
        </label>
      )}
    </>
  );
}
