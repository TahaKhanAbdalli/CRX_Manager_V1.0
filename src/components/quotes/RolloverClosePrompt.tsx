import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AlertTriangle, ArrowRight, Package } from 'lucide-react';
import Modal, { ALERT_BUTTON } from '../ui/Modal';
import Button from '../ui/Button';
import { useToast } from '../ui/Toast';
import { assertRpcResult, hasRpcCode, RpcErrorCodes, sanitizeError, supabaseUntyped } from '../../lib/db';
import { useIdempotencyKey } from '../../hooks/useIdempotencyKey';
import { getIdempotencyBindingRejection } from '../../lib/idempotency';
import { Sentry } from '../../lib/sentry';

/** What get_rollover_close_state returns (20270420170000). */
export interface RolloverLine { product_id: string; product_name: string; unit: string | null; booked: number; drawn: number; held: number }
export interface RolloverBlocker { kind: 'order' | 'job'; id: string; number: string; status: string; date?: string | null }
export type RolloverCloseState =
  | { role: 'none' | 'successor'; state: 'none' }
  | { role: 'successor'; state: 'ready' | 'blocked'; source: { id: string; quote_number: string; season: number | null; status: string; farm_name: string | null };
      open_since: string | null; lines: RolloverLine[]; blockers: RolloverBlocker[];
      /** Set when this booking was itself rolled over and replaced (the middle of a chain). */
      replaced_by?: { id: string; quote_number: string } | null }
  | { role: 'source'; state: 'replaced'; successor: { id: string; quote_number: string } };
type OpenState = Extract<RolloverCloseState, { state: 'ready' | 'blocked' }>;

const qty = (n: number, unit: string | null) => `${Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 })}${unit ? ` ${unit.toLowerCase()}` : ''}`;
const heldTotal = (lines: RolloverLine[]) => lines.filter((l) => l.held > 0).map((l) => qty(l.held, l.unit)).join(' and ');
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const shortDate = (iso: string | null | undefined) => {
  if (!iso) return null;
  // A date-only value (a job date) is a calendar day; parsed as UTC midnight it shows a day early west of UTC.
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  const d = day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])) : new Date(iso);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
};
const blockerWhat = (b: RolloverBlocker) => b.kind === 'order'
  ? `Order · ${b.status === 'partially_fulfilled' ? 'partly delivered' : `${b.status.replace('_', ' ')}, not delivered`}`
  : `Job · ${b.status.replace('_', ' ')}${b.date ? ` ${shortDate(b.date)}` : ''}`;
const sourceLabel = (s: OpenState) => `${s.source.quote_number}${s.source.farm_name || s.source.season
  ? ` (${[s.source.farm_name, s.source.season].filter(Boolean).join(', ')})` : ''}`;

interface Props {
  quoteId: string | undefined;
  quoteNumber: string;
  status: string;
  userId: string;
}

/**
 * B7 close prompt (design approved 2026-12-06): after a rolled-over booking is sent, offer to close the rest of the
 * booking it came from; a reminder stays on the new booking until that one closes. On the old booking, a line says
 * which booking replaced it.
 */
export default function RolloverClosePrompt(props: Props) {
  // A fresh prompt per booking (Luna r2): moving to another booking drops the open dialog, the status this screen saw
  // and any close still running, so neither a late reload nor a status change from the last booking reaches this one.
  // Per signed-in user too (Sol B7 MED 6): a read made for one user never shows to the next, and nothing shows before
  // the user is known.
  if (!props.userId) return null;
  return <RolloverClosePromptFor key={`${props.quoteId ?? ''}:${props.userId}`} {...props} />;
}

function RolloverClosePromptFor({ quoteId, quoteNumber, status, userId }: Props) {
  const { toast } = useToast();
  const navigate = useNavigate();
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // Each read keeps the booking it was for; only the newest read for the booking on screen is shown (Luna r1).
  const [data, setData] = useState<{ quoteId: string; state: RolloverCloseState } | null>(null);
  const readSeq = useRef(0);
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  // Opening from the banner re-reads first; Close the rest waits for that read (Luna r7 LOW).
  const [refreshing, setRefreshing] = useState(false);
  const refreshSeq = useRef(0);
  const idem = useIdempotencyKey('close_rolled_over_source', userId);
  const isOpenStatus = status === 'sent' || status === 'revised';
  // A sent booking keeps its prompt after it is drawn on in full or closed (the old one may still be open).
  const reads = isOpenStatus || status === 'accepted' || status === 'closed_short' || status === 'closed_by_application';
  // The status now, for a close reply that lands after the booking left the readable statuses (Luna r6).
  const readsNow = useRef(reads);
  useEffect(() => { readsNow.current = reads; }, [reads]);
  // The dialog opens by itself only when this screen saw the booking's first Send (draft to sent). A later return to
  // sent (accepted, then an order cancelled) keeps the reminder but does not pop the dialog (Luna r5).
  const prevStatus = useRef(status);
  const promptOnLoad = useRef(false);

  const load = useCallback(async () => {
    if (!quoteId) return null;
    const mine = (readSeq.current += 1);
    try {
      const { data: raw, error } = await supabaseUntyped.rpc('get_rollover_close_state', { p_quote_id: quoteId });
      if (error) throw error;
      const next = assertRpcResult<RolloverCloseState>(raw, 'get_rollover_close_state');
      if (mine !== readSeq.current) return null;
      setData({ quoteId, state: next });
      return next;
    } catch (err) {
      // The reminder is advisory: any failed or empty read shows nothing rather than blocking the booking.
      Sentry.captureException(err, { tags: { source: 'read', action: 'get_rollover_close_state' } });
      // A failed read also drops an open dialog, so a later read can't bring it back unasked (Sol B7 r2 MED 12).
      if (mine === readSeq.current) { setData(null); setOpen(false); }
      return null;
    }
  }, [quoteId]);

  useEffect(() => {
    const was = prevStatus.current;
    prevStatus.current = status;
    if (!quoteId || !reads) { readSeq.current += 1; setData(null); setOpen(false); return; }
    promptOnLoad.current = isOpenStatus && was === 'draft';
    let live = true;
    void load().then((next) => {
      if (live && next && promptOnLoad.current && (next.state === 'ready' || next.state === 'blocked')) setOpen(true);
      promptOnLoad.current = false;
    });
    return () => { live = false; };
  }, [quoteId, status, isOpenStatus, reads, load]);

  const view = data && data.quoteId === quoteId ? data.state : null;
  if (!view || !quoteId) return null;
  if (view.role === 'source' && view.state === 'replaced') return <ReplacedLine successor={view.successor} />;
  if (view.state !== 'ready' && view.state !== 'blocked') return null;
  const s = view;
  const old = s.source.quote_number;
  const held = heldTotal(s.lines);

  const closeRest = async () => {
    setClosing(true);
    try {
      // No server code: the reply was lost, and the close may have committed. The same key replays it once, so the
      // rep still learns what was released (Sol B7 r2 MED 10).
      let res;
      let attempt = 0;
      do {
        res = await supabaseUntyped.rpc('close_rolled_over_source', {
          p_new_quote_id: quoteId, p_performed_by: userId, p_idempotency_key: idem.getKeyFor(quoteId),
        });
        attempt += 1;
      } while (res.error && !res.error.code && attempt < 2);
      const { data: raw, error } = res;
      if (error) {
        const binding = getIdempotencyBindingRejection(error);
        if (binding === 'intent' || binding === 'actor') idem.resetKeyFor(quoteId);
        throw error;
      }
      const done = assertRpcResult<{ status: string; already_closed?: boolean; released_lines?: { product_id: string; released_qty: number }[] }>(raw, 'close_rolled_over_source');
      idem.resetKeyFor(quoteId);
      // What this close released (Sol B7 MED 10), not what the dialog read earlier; units from the dialog's lines.
      const unitOf = new Map(s.lines.map((l) => [l.product_id, l.unit]));
      const released = (done.released_lines ?? []).filter((l) => l.released_qty > 0)
        .map((l) => qty(l.released_qty, unitOf.get(l.product_id) ?? null)).join(' and ');
      // A close reply after the user moved to another booking, or after this one went back to draft, shows no toast
      // (Sol B7 MED 9, r2 MED 13).
      if (mounted.current && readsNow.current) {
        setOpen(false);
        toast('success', done.already_closed ? `${old} was already closed.` : released ? `${old} closed. ${released} released.` : `${old} closed.`);
      }
    } catch (err) {
      // New work appeared since the dialog opened: the reload shows what is still open.
      if (!hasRpcCode(err, RpcErrorCodes.ROLLOVER_SOURCE_HAS_OPEN_WORK)) {
        Sentry.captureException(err instanceof Error ? err : new Error(String(err)), { tags: { source: 'mutation', action: 'close_rolled_over_source' } });
        if (mounted.current && readsNow.current) {
          toast('error', sanitizeError(err));
          setOpen(false);
        }
      }
    } finally {
      // Moved to another booking meanwhile: that screen reads its own state; nothing to reload here. A booking that left
      // the readable statuses (back to draft) shows nothing, so nothing to reload either.
      // The controls stay busy until the refresh lands, so a second click can't act on the old state (Sol B7 MED 7).
      if (mounted.current) {
        if (readsNow.current) await load();
        if (mounted.current) setClosing(false);
      }
    }
  };

  return (
    <>
      {s.replaced_by && <ReplacedLine successor={s.replaced_by} />}
      {/* Opening re-reads, so work finished elsewhere shows up without a reload (Sol B7 MED 8). */}
      <RolloverBanner s={s} held={held} closing={closing} onOpen={() => {
        setOpen(true);
        setRefreshing(true);
        // Only the newest opening's read releases the button (Sol B7 r2 MED 11).
        const mine = (refreshSeq.current += 1);
        void load().finally(() => { if (mounted.current && mine === refreshSeq.current) setRefreshing(false); });
      }} />
      <CloseDialog s={s} held={held} quoteNumber={quoteNumber} open={open} closing={closing} refreshing={refreshing}
        onClose={() => { if (!closing) setOpen(false); }} onCloseRest={closeRest}
        onOpenSource={() => navigate(`/quotes/${s.source.id}`)} />
    </>
  );
}

function ReplacedLine({ successor }: { successor: { id: string; quote_number: string } }) {
  return (
    <p className="flex flex-wrap items-center gap-1.5 text-sm text-secondary" data-testid="rollover-replaced">
      Replaced by{' '}
      <Link to={`/quotes/${successor.id}`} className="font-semibold text-crx-green underline-offset-2 hover:underline">
        {successor.quote_number}
      </Link>
      <span aria-hidden="true">·</span> still open until you close the rest.
    </p>
  );
}

function bannerText(s: OpenState, held: string) {
  const old = s.source.quote_number;
  if (s.state === 'ready') {
    return { lead: `${old} is still open.`, rest: held ? `It holds up to ${held} from last season until you close the rest.` : 'It stays open until you close the rest.' };
  }
  const orders = s.blockers.filter((b) => b.kind === 'order').length;
  const jobs = s.blockers.filter((b) => b.kind === 'job').length;
  const waiting = [orders && plural(orders, 'order'), jobs && plural(jobs, 'job')].filter(Boolean).join(' and ');
  return {
    lead: `${old} is waiting on ${waiting}.`,
    rest: held ? `It holds up to ${held} from last season until those are done and you close the rest.` : 'It stays open until those are done and you close the rest.',
  };
}

function RolloverBanner({ s, held, closing, onOpen }: { s: OpenState; held: string; closing: boolean; onOpen: () => void }) {
  const { lead, rest } = bannerText(s, held);
  const since = shortDate(s.open_since);
  return (
    <section
      aria-labelledby="rollover-banner-lead"
      className="flex flex-col gap-2.5 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-3 text-sm leading-snug text-amber-900 md:flex-row md:items-center md:justify-between"
      data-testid="rollover-banner"
    >
      <div className="flex gap-2.5">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <p className="m-0">
          <b id="rollover-banner-lead">{lead}</b> {rest}{since && ` Open since ${since}.`}
        </p>
      </div>
      <Button variant="secondary" onClick={onOpen} disabled={closing} className="min-h-11 w-full shrink-0 md:w-auto">
        {s.state === 'ready' ? `Close the rest of ${s.source.quote_number}…` : `View open work on ${s.source.quote_number}`}
      </Button>
    </section>
  );
}

interface DialogProps {
  s: OpenState; held: string; quoteNumber: string; open: boolean; closing: boolean; refreshing: boolean;
  onClose: () => void; onCloseRest: () => void; onOpenSource: () => void;
}

function CloseDialog({ s, held, quoteNumber, open, closing, refreshing, onClose, onCloseRest, onOpenSource }: DialogProps) {
  const ready = s.state === 'ready';
  const old = s.source.quote_number;
  return (
    <Modal
      open={open}
      onClose={onClose}
      closeDisabled={closing}
      size="alert"
      maxWidth="md:max-w-[620px] lg:max-w-[672px]"
      icon={ready ? Package : AlertTriangle}
      iconClassName={ready ? 'bg-crx-green-light text-crx-green' : 'bg-amber-50 text-amber-800'}
      title={ready ? 'Close the rest of last season’s booking?' : 'Last season’s booking can’t close yet'}
      footer={ready ? (
        <>
          <p className="m-0 text-center text-[13px] leading-snug text-secondary max-md:order-last md:mr-auto md:max-w-[300px] md:text-left">
            Not now keeps {old} open{held ? ' and holding stock' : ''}. A reminder stays on {quoteNumber}.
          </p>
          <Button variant="secondary" onClick={onClose} disabled={closing} className={ALERT_BUTTON}>Not now</Button>
          <Button onClick={onCloseRest} loading={closing} disabled={refreshing} className={ALERT_BUTTON}>Close the rest</Button>
        </>
      ) : (
        <>
          <Button variant="secondary" onClick={onOpenSource} className={ALERT_BUTTON}>Open {old}</Button>
          <Button onClick={onClose} className={ALERT_BUTTON} data-autofocus>Got it</Button>
        </>
      )}
    >
      <div className="flex flex-col gap-4 pt-1 text-sm text-nav-dark">
        <p className="m-0 text-secondary">
          {quoteNumber} was sent. {sourceLabel(s)} {ready ? (held ? 'is still open and still holds stock.' : 'is still open.') : 'has work still open, so it stays open.'}
        </p>
        {ready ? <ReadyBody s={s} /> : <BlockedBody s={s} held={held} quoteNumber={quoteNumber} />}
      </div>
    </Modal>
  );
}

function ReadyBody({ s }: { s: OpenState }) {
  const old = s.source.quote_number;
  return (
    <>
      <table className="w-full border-collapse max-md:hidden">
        <caption className="sr-only">What’s left on {old}</caption>
        <thead>
          <tr className="text-xs text-secondary">
            <th scope="col" className="pb-1.5 pr-3 text-left font-semibold">Product</th>
            <th scope="col" className="w-[180px] pb-1.5 pr-3 text-left font-semibold">On {old}</th>
            <th scope="col" className="w-[110px] pb-1.5 text-right font-semibold">Released</th>
          </tr>
        </thead>
        <tbody>
          {s.lines.map((l) => (
            <tr key={l.product_id} className="border-t border-cream-dark">
              <th scope="row" className="break-words py-2.5 pr-3 text-left font-medium">{l.product_name}</th>
              <td className="py-2.5 pr-3 text-[13px] text-secondary">{qty(l.drawn, null)} of {qty(l.booked, l.unit)} drawn</td>
              <td className={`whitespace-nowrap py-2.5 text-right ${l.held > 0 ? 'text-base font-semibold text-crx-green' : 'text-secondary'}`}>
                {l.held > 0 ? qty(l.held, l.unit) : 'Nothing left'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <ul aria-label={`What’s left on ${old}`} className="m-0 list-none p-0 md:hidden">
        {s.lines.map((l) => (
          <li key={l.product_id} className="flex items-center justify-between gap-3 border-t border-cream-dark py-2.5">
            <span className="flex min-w-0 flex-col gap-0.5 break-words">
              <span className="font-medium">{l.product_name}</span>
              <span className="text-[13px] text-secondary">{qty(l.drawn, null)} of {qty(l.booked, l.unit)} drawn</span>
            </span>
            {l.held > 0 ? (
              <span className="flex flex-col items-end">
                <span className="text-xs text-secondary">Released</span>
                <span className="whitespace-nowrap text-base font-semibold text-crx-green">{qty(l.held, l.unit)}</span>
              </span>
            ) : <span className="whitespace-nowrap text-secondary">Nothing left</span>}
          </li>
        ))}
      </ul>
      <div className="flex flex-col gap-1">
        <p className="m-0">Released product goes back to free stock. Product already drawn stays on its orders and jobs, so nothing bills again.</p>
        <p className="m-0 text-[13px] text-secondary">This can’t be undone.</p>
      </div>
    </>
  );
}

function BlockedBody({ s, held, quoteNumber }: { s: OpenState; held: string; quoteNumber: string }) {
  const old = s.source.quote_number;
  return (
    <>
      <section aria-labelledby="rollover-open-h" className="flex flex-col">
        <h3 id="rollover-open-h" className="m-0 pb-1.5 text-xs font-semibold text-secondary">Still open on {old}</h3>
        <ul className="m-0 list-none p-0">
          {s.blockers.map((b) => (
            <li key={`${b.kind}-${b.id}`} className="flex items-center justify-between gap-3 border-t border-cream-dark py-2">
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="font-semibold">{b.number}</span>
                <span className="text-[13px] text-secondary">{blockerWhat(b)}</span>
              </span>
              <Link
                to={b.kind === 'order' ? `/orders/${b.id}` : `/jobs/${b.id}`}
                aria-label={`View ${b.kind} ${b.number}`}
                className="inline-flex min-h-11 items-center gap-1.5 whitespace-nowrap font-semibold text-crx-green"
              >
                View {b.kind} <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </Link>
            </li>
          ))}
        </ul>
      </section>
      <p className="m-0">
        Finish or cancel these, then close the rest from here.{held ? ` Until then it holds up to ${held}, and a reminder stays on ${quoteNumber}.` : ` A reminder stays on ${quoteNumber}.`}
      </p>
    </>
  );
}
