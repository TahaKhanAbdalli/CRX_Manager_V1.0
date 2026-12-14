/**
 * MonthEndClose — Month-end workflow page
 * Current period status, checklist, batch statement generation, "Roll the Month" button.
 *
 * Sprint 10: Month-End Close
 */
import { useEffect, useState, useCallback, useRef, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Calendar, CheckCircle, AlertCircle, FileText, Download, Lock, RotateCcw } from 'lucide-react';
import Card from '../components/ui/Card';
import Button from '../components/ui/Button';
import Badge from '../components/ui/Badge';
import PageHeader from '../components/ui/PageHeader';
import Modal from '../components/ui/Modal';
import { useToast } from '../components/ui/Toast';
import { useAuth } from '../contexts/AuthContext';
import { supabase, assertRpcResult, sanitizeError } from '../lib/db';
import { Sentry } from '../lib/sentry';
import { useIdempotencyKey } from '../hooks/useIdempotencyKey';
import { getIdempotencyBindingRejection } from '../lib/idempotency';
import { logActivity } from '../lib/activityLogger';
import { downloadBatchStatements } from '../lib/statementPdf';
import { downloadBatchYearEndSummaries } from '../lib/yearEndSummaryPdf';
import { formatCents as fmt } from '../lib/money';
import { todayInBusinessTz } from '../lib/dateUtils';
import StatementPrintDialog from '../components/statements/StatementPrintDialog';
import YearEndSummaryDialog from '../components/reports/YearEndSummaryDialog';
import type { DetailedStatementData, StatementOptions, YearEndSummaryData } from '../types';
import type { YearEndSummaryOptions } from '../lib/yearEndSummaryPdf';
import { getRecognizedInvoiceCustomerIds } from '../lib/recognizedInvoiceCustomers';
import { toSentryError } from '../lib/sentryError';
import { fetchPrepayTie, type PrepayTie } from '../lib/m9Reversals';
import { receivedNote } from '../lib/paymentsReceived';

interface PeriodInfo {
  id?: string;
  period_start: string;
  period_end: string;
  status: 'open' | 'closed';
  closed_at?: string;
  closed_by?: string;
}

interface MonthlySummary {
  invoices: { posted_count: number; total_amount_cents: number; total_cost_cents: number; draft_count: number; voided_count: number };
  payments: { count: number; total_cents: number };
  orders: { count: number; total_cents: number };
  deliveries: { count: number; completed_count: number };
  applications: { count: number; total_acres: number };
  // basis 'billed_share': the database counts commission on the share of each sale billed (KI-125); absent before that is live
  commissions: { earned_cents: number; paid_count: number; basis?: 'billed_share' };
  ar_balance_cents: number;
  // M9 (20270301180000): refunds paid outside CRX and returned checks recorded in the month (absent before that is live)
  refunds?: { count: number; total_cents: number };
  returned_checks?: { count: number; total_cents: number };
  // M14 (20270420180000): opening balances carried over from Chem Man, left out of the invoice figures above
  opening_balances?: { owed_count: number; owed_cents: number; credit_count: number; credit_cents: number };
  // #2175: fingerprint of this month's figures; the close is refused unless it still matches (absent before that is live)
  review_token?: string;
}

// M7 gap 21 (20270319130000, Mason 2026-11-28: a warning, not a block): what Month-End lists for review before a close.
interface UnbilledDelivery {
  delivery_id: string;
  delivery_number: string | null;
  farm_name: string | null;
  completed_on: string;
  delivered_qty: number | null;
  unbilled_qty: number | null;
  unit: string | null;
  unbilled_cents: number | null;
  nothing_billed: boolean;
}
interface UnbilledRushOrder {
  order_id: string;
  order_number: string | null;
  farm_name: string | null;
  order_date: string;
}
export interface MonthUnbilled {
  deliveries: UnbilledDelivery[];
  rush_orders: UnbilledRushOrder[];
}
/** How many of each list the row shows; the rest are one click away on the Unbilled list. */
const UNBILLED_SHOWN = 5;
const UNBILLED_LIST_LINK = '/office-cockpit#cockpit-exceptions';

// #2175 (20270224120000): the server's close refusals, each with the operator's answer.
function closeRefusal(err: unknown): 'changed' | 'review' | 'reload' | 'reopened' | null {
  const message = String((err as { message?: unknown } | null)?.message ?? '');
  if (message.startsWith('CLOSE_FIGURES_CHANGED')) return 'changed';
  if (message.startsWith('CLOSE_REOPENED_SINCE')) return 'reopened';
  if (message.startsWith('CLOSE_REVIEW_REQUIRED: reload')) return 'reload';
  if (message.startsWith('CLOSE_REVIEW_REQUIRED')) return 'review';
  return null;
}


/** Money moved this month: payments received, returned checks or refunds paid outside CRX (M9, audit X2). */
const moneyMoved = (m: MonthlySummary) => m.payments.count > 0 || (m.returned_checks?.count ?? 0) > 0 || (m.refunds?.count ?? 0) > 0;

/** Payments Received's note, in Payment History's words (X3/X7): "11 payments, less 3 returned checks ($3,100.00)". */
const paymentsNote = (m: MonthlySummary) => receivedNote(m.payments.count, m.returned_checks?.count ?? 0, m.returned_checks?.total_cents ?? 0);

function paymentsReviewDetail(m: MonthlySummary): string {
  if (!moneyMoved(m)) return 'No payments this period';
  const received = m.payments.count > 0 || m.returned_checks?.count
    // The count includes checks entered on Prepay Credits; Payment History lists them in its note and CSV.
    ? `${paymentsNote(m)}, totaling ${fmt(m.payments.total_cents)}${m.payments.count > 0 ? ' (includes checks entered on Prepay Credits)' : ''}.`
    : '';
  const refunds = m.refunds?.count
    ? `${received ? 'Also ' : ''}${m.refunds.count} refund${m.refunds.count === 1 ? '' : 's'} paid outside CRX (${fmt(m.refunds.total_cents)}).`
    : '';
  return `${[received, refunds].filter(Boolean).join(' ')} Verify and check the box to confirm.`;
}

// A9: period for an arbitrary (year, month) so month-end can view/close ANY month,
// not just the current one. `month` is 0-indexed (JS Date convention).
function getPeriodForMonth(year: number, month: number): { start: string; end: string; label: string } {
  const start = `${year}-${String(month + 1).padStart(2, '0')}-01`;
  const lastDay = new Date(year, month + 1, 0).getDate();
  const end = `${year}-${String(month + 1).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
  const label = new Date(year, month, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  return { start, end, label };
}

interface ChecklistLink {
  to: string;
  label: string;
}

// Where each checklist line's items can be opened. Display only: the checks themselves are unchanged.
// Invoices has no URL filter (its open drafts show from every season by default); Field Invoices
// opens on its Drafts tab; Payment History opens on this month's dates.
function checklistLinks(period: { start: string; end: string }): Record<string, ChecklistLink[]> {
  return {
    invoices: [
      { to: '/invoices', label: 'Open chemical invoices' },
      { to: '/field-invoices?tab=drafts', label: 'Open field invoice drafts' },
    ],
    payments: [{ to: `/payment-history?from=${period.start}&to=${period.end}`, label: 'Open payment history' }],
    deliveries: [{ to: '/deliveries', label: 'Open deliveries' }],
    commissions: [{ to: '/commission-payments', label: 'Open commission payments' }],
    financeCharges: [{ to: '/ar-aging', label: 'Open AR Aging' }],
  };
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

export default function MonthEndClose() {
  const { profile } = useAuth();
  const isAdmin = profile?.role === 'admin';
  const { toast } = useToast();
  const closePeriodIdem = useIdempotencyKey('close_accounting_period', profile?.id || '');
  const generateStatementsIdem = useIdempotencyKey('generate_batch_statements', profile?.id || '');
  const reopenPeriodIdem = useIdempotencyKey('reopen_accounting_period', profile?.id || '');

  const [periods, setPeriods] = useState<PeriodInfo[]>([]);
  const [summary, setSummary] = useState<MonthlySummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [closing, setClosing] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [showCloseModal, setShowCloseModal] = useState(false);
  const [showReopenModal, setShowReopenModal] = useState(false);
  const [reopenTarget, setReopenTarget] = useState<PeriodInfo | null>(null);
  const [reopenReason, setReopenReason] = useState('');
  const [reopening, setReopening] = useState(false);
  const [showStatementDialog, setShowStatementDialog] = useState(false);
  const [showYeDialog, setShowYeDialog] = useState(false);
  // M1/M2: explicit review confirmation for payments and commissions
  const [reviewedPayments, setReviewedPayments] = useState(false);
  const [reviewedCommissions, setReviewedCommissions] = useState(false);
  // M7 gap 21: deliveries not fully billed and rush orders waiting for a price (ship-now/price-later, #2 v3).
  // A warning the admin reviews; a list that could not load is never treated as empty.
  const [reviewedUnbilled, setReviewedUnbilled] = useState(false);
  const [unbilled, setUnbilled] = useState<MonthUnbilled | null>(null);
  const [unbilledFailed, setUnbilledFailed] = useState(false);
  const [yeLoading, setYeLoading] = useState(false);
  // M9: the prepay balance check (today's figures). null while loading; a failed check blocks the close.
  const [prepayTie, setPrepayTie] = useState<PrepayTie[] | null>(null);
  const [prepayTieFailed, setPrepayTieFailed] = useState(false);

  // A9: month/year picker — defaults to the current business-clock month.
  const [initialBusinessToday] = useState(() => todayInBusinessTz());
  const [selectedYear, setSelectedYear] = useState(() => Number(initialBusinessToday.slice(0, 4)));
  const [selectedMonth, setSelectedMonth] = useState(() => Number(initialBusinessToday.slice(5, 7)) - 1);
  const current = getPeriodForMonth(selectedYear, selectedMonth);
  const todayStr = todayInBusinessTz();
  const businessYear = Number(todayStr.slice(0, 4));
  // A9: a period may only be closed once it has ENDED (owner rule, 2026-07-10).
  // Compares the period's END (not its start) — the old `start > today` check let an
  // admin close the current, in-progress month.
  const periodHasEnded = current.end < todayStr;
  const closeableOn = new Date(selectedYear, selectedMonth + 1, 1).toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });

  // A9 (Codex P1): monotonic token to ignore stale in-flight fetch responses when the
  // admin switches period mid-load (a slower OLD-period response must not overwrite the
  // NEW period's state, or close would use another month's checklist).
  const fetchTokenRef = useRef(0);

  // A9 (Codex R4): change the selected period AND clear its period-scoped state in the SAME
  // synchronous update, so no render ever treats the prior period's checklist/summary as
  // valid for the newly selected month (closes the one-render-frame stale-state window).
  const changePeriod = (year: number, month: number) => {
    // The period already shown: nothing to reload, and the fetch below would never re-run for it, so the page
    // would stay on its loading state (e2e, M9).
    if (year === selectedYear && month === selectedMonth) return;
    // A9 (Codex R5): invalidate any in-flight fetch for the OLD period SYNCHRONOUSLY, the
    // instant the period changes — otherwise a stale response resolving in the gap before
    // fetchData's own token bump could still set the old summary under the new period.
    fetchTokenRef.current++;
    setSelectedYear(year);
    setSelectedMonth(month);
    setLoading(true);       // show the spinner immediately — no flash of an empty checklist
    setSummary(null);
    setReviewedPayments(false);
    setReviewedCommissions(false);
    setReviewedUnbilled(false);
  };

  const fetchData = useCallback(async () => {
    const token = ++fetchTokenRef.current;
    setLoading(true);
    // A9 (Codex P1): reset the per-period review confirmations so a checkbox ticked for a
    // previously-viewed month never carries into the month being loaded now.
    setReviewedPayments(false);
    setReviewedCommissions(false);
    setReviewedUnbilled(false);

    // Fetch existing periods
    const { data: periodData, error: periodError } = await supabase
      .from('accounting_periods')
      .select('*')
      .order('period_end', { ascending: false })
      .limit(36);
    if (token !== fetchTokenRef.current) return;  // superseded by a newer period request
    if (periodError) {
      toast('error', 'Failed to load accounting periods');
    }
    setPeriods((periodData || []) as PeriodInfo[]);

    // Fetch monthly summary for current period
    const { data: summaryData, error } = await supabase.rpc('get_monthly_summary', {
      p_period_start: current.start,
      p_period_end: current.end,
    });
    if (token !== fetchTokenRef.current) return;  // superseded by a newer period request
    if (!error && summaryData) {
      setSummary(assertRpcResult<MonthlySummary>(summaryData, 'get_monthly_summary'));
    } else {
      // A9 (Codex P1): fail-closed — never leave the PRIOR period's summary driving the
      // checklist for the month now selected. No summary => allChecksPassed is false.
      setSummary(null);
      if (error) toast('error', 'Could not load the summary for this period — review before closing.');
    }

    // M7 gap 21: deliveries completed this month that are not fully billed, and rush orders waiting for a price.
    // FAIL CLOSED (Codex round-4 P1, kept): a list that cannot load never reads as "nothing unbilled"; the row then
    // stays open until an admin checks by hand and ticks it.
    const { data: unbilledData, error: unbilledError } = await supabase.rpc('get_month_end_unbilled', {
      p_period_start: current.start,
      p_period_end: current.end,
    });
    if (token !== fetchTokenRef.current) return;  // superseded by a newer period request
    let lists: MonthUnbilled | null = null;
    try {
      if (!unbilledError) lists = assertRpcResult<MonthUnbilled>(unbilledData, 'get_month_end_unbilled');
    } catch {
      lists = null;  // no answer (for example a refused read): handled as could-not-load below
    }
    if (isMonthUnbilled(lists)) {
      setUnbilled(lists);
      setUnbilledFailed(false);
    } else {
      setUnbilled(null);
      setUnbilledFailed(true);
      if (unbilledError) Sentry.captureException(toSentryError(unbilledError), { extra: { context: 'month_end_unbilled' } });
    }

    // M9: every customer's stored prepay against its credits. Fail closed: no answer, no close.
    try {
      const rows = await fetchPrepayTie();
      if (token !== fetchTokenRef.current) return;
      if (!Array.isArray(rows)) throw new Error('get_prepay_balance_check returned no list');
      setPrepayTie(rows);
      setPrepayTieFailed(false);
    } catch (err) {
      if (token !== fetchTokenRef.current) return;
      Sentry.captureException(toSentryError(err), { extra: { context: 'month_end_prepay_tie' } });
      setPrepayTie(null);
      setPrepayTieFailed(true);
    }

    setLoading(false);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current.start, current.end]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // A9 (Codex P2): each selected period is a distinct close intent. Reset the close
  // idempotency key whenever the period changes, so a lost response after a successful
  // server-side close can't replay that prior result onto a different month.
  const currentPeriodStatus = periods.find(
    (p) => p.period_start === current.start && p.period_end === current.end,
  );
  const isClosed = currentPeriodStatus?.status === 'closed';

  // Seeing the month closed settles any close whose reply was lost, so its key retires too:
  // otherwise a close after a reopen would replay the old receipt while the month stays open.
  useEffect(() => {
    closePeriodIdem.resetKey();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current.start, current.end, isClosed]);

  // Checklist items
  const links = checklistLinks(current);
  const monthName = MONTH_NAMES[selectedMonth];
  const nextMonthName = MONTH_NAMES[(selectedMonth + 1) % 12];
  const unbilledCount = unbilled ? unbilled.deliveries.length + unbilled.rush_orders.length : 0;
  const checklist = summary
    ? [
        {
          label: 'All invoices posted or voided',
          done: summary.invoices.draft_count === 0,
          detail: summary.invoices.draft_count > 0
            ? `${summary.invoices.draft_count} unposted invoice(s) remain`
            : `${summary.invoices.posted_count} recognized, ${summary.invoices.voided_count} voided`,
          links: summary.invoices.draft_count > 0 ? links.invoices : undefined,
        },
        {
          label: 'Payments reconciled',
          // M1: require explicit confirmation when money moved (not trivially satisfied). M9 (audit X2): a returned
          // check or a refund paid outside CRX is money moved too, even in a month with no payment received.
          done: !moneyMoved(summary) || reviewedPayments,
          detail: paymentsReviewDetail(summary),
          reviewKey: moneyMoved(summary) ? 'payments' : undefined,
          links: moneyMoved(summary) ? links.payments : undefined,
        },
        {
          label: 'Deliveries completed',
          done: summary.deliveries.count === summary.deliveries.completed_count || summary.deliveries.count === 0,
          detail: `${summary.deliveries.completed_count}/${summary.deliveries.count} deliveries completed`,
          links: summary.deliveries.completed_count < summary.deliveries.count ? links.deliveries : undefined,
        },
        {
          label: 'Commissions reviewed',
          // M2: require explicit confirmation when commissions are earned (not trivially satisfied)
          done: summary.commissions.earned_cents === 0 || reviewedCommissions,
          detail: summary.commissions.earned_cents === 0
            ? 'No commissions this period'
            : `${fmt(summary.commissions.earned_cents)} ${summary.commissions.basis === 'billed_share' ? 'on sales billed this period' : 'earned'}, ${summary.commissions.paid_count} paid. Verify and check the box to confirm.`,
          reviewKey: summary.commissions.earned_cents !== 0 ? 'commissions' : undefined,
          links: summary.commissions.earned_cents !== 0 ? links.commissions : undefined,
        },
        {
          label: 'Delivered, not billed yet',
          // M7 gap 21 (Mason, 2026-11-28): listed for review, not a block. Done when nothing is unbilled, or once an
          // admin ticks the box; a list that could not load is done only by the tick.
          done: unbilledFailed ? reviewedUnbilled : (unbilledCount === 0 || reviewedUnbilled),
          detail: unbilledFailed
            ? 'Could not check for unbilled deliveries. Reload the page, or open the Unbilled list and tick the box once you have checked it.'
            : unbilledCount === 0
              ? `Every ${monthName} delivery is billed and no rush order is waiting for a price.`
              : reviewedUnbilled
                ? unbilledStaySummary(unbilled!)
                : `Closing does not bill these. Bill them now, or review them and close. They stay on the Unbilled list for ${nextMonthName}.`,
          reviewKey: unbilledFailed || unbilledCount > 0 ? 'unbilled' : undefined,
          links: unbilledFailed ? [{ to: UNBILLED_LIST_LINK, label: 'Open the Unbilled list' }] : undefined,
          unbilled: true,
        },
        {
          label: 'Finance charges generated (optional)',
          done: true,
          detail: 'Generate from AR Aging page if needed. This step is optional.',
          links: links.financeCharges,
        },
        {
          label: 'Prepay balances tie',
          // M9: a customer whose stored prepay is not what its credits add up to blocks the close until it is fixed.
          done: !prepayTieFailed && prepayTie !== null && prepayTie.every((r) => r?.ok === true),
          detail: prepayTieFailed
            ? 'The prepay balance check could not run. Reload the page to try again'
            : prepayTie === null ? 'Checking prepay balances…' : `All ${prepayTie.length} customers with prepay tie.`,
          prepayTie: true,
        },
        // #2175: without the figures' review token the server refuses the close; say why Close stays off.
        ...(summary.review_token ? [] : [{
          label: 'Figures ready to close',
          done: false,
          detail: 'This page needs the latest update before it can close a month — reload the page',
        }]),
      ]
    : [];

  // Fail-closed: never enable close without a loaded summary for THIS period
  // (an empty checklist otherwise makes .every() vacuously true — Codex P1).
  // #2175: the close re-checks the figures against the token this page loaded, so no token = no close.
  const allChecksPassed = summary !== null && !!summary.review_token && checklist.every((c) => c.done);
  // Each row's section is fixed by what the month needs, not by the tick: a ticked row stays where it is
  // (it turns green and keeps its box, so it can be unticked).
  const needsReview = checklist.filter((c) => ('reviewKey' in c && c.reviewKey) || !c.done);
  const doneRows = checklist.filter((c) => !needsReview.includes(c));
  const openReviews = needsReview.filter((c) => !c.done).length;
  const closeHint = isClosed ? null
    : !periodHasEnded ? `This month has not ended yet. It can be closed on ${closeableOn}.`
      : !summary ? 'The figures for this month could not load. Reload the page before closing.'
        : !summary.review_token ? 'Reload this page before closing: it needs the latest update.'
        : openReviews > 0 ? `${openReviews} checklist item${openReviews === 1 ? '' : 's'} need${openReviews === 1 ? 's' : ''} your review before ${monthName} can close.`
          : null;
  const reviewChecked = (key: string) => (key === 'payments' ? reviewedPayments : key === 'commissions' ? reviewedCommissions : reviewedUnbilled);
  const setReviewChecked = (key: string, value: boolean) => {
    if (key === 'payments') setReviewedPayments(value);
    else if (key === 'commissions') setReviewedCommissions(value);
    else setReviewedUnbilled(value);
  };

  const handleClose = async () => {
    if (!profile) {
      toast('error', 'Cannot close period — profile not loaded. Please refresh.');
      return;
    }
    if (!periodHasEnded) {
      toast('error', 'Cannot close a period that has not ended yet.');
      return;
    }
    // A9 (Codex R4): self-guard so even a programmatic call can't close a period whose
    // checklist (for THIS selected period) isn't satisfied — not only the disabled button.
    if (!allChecksPassed) {
      toast('error', 'Complete the close checklist for this period before closing.');
      return;
    }
    setClosing(true);
    try {
      const closeKey = closePeriodIdem.getKey();
      const { data, error } = await supabase.rpc('close_accounting_period', {
        p_period_end: current.end,
        p_performed_by: profile.id,
        p_idempotency_key: closeKey,
        p_reviewed_token: summary?.review_token,
        p_payments_reviewed: reviewedPayments,
        p_commissions_reviewed: reviewedCommissions,
      });
      if (error) throw error;
      assertRpcResult(data, 'close_accounting_period');
      closePeriodIdem.resetKey();
      logActivity({ event: 'close_accounting_period', description: `Closed accounting period: ${current.label}`, performedBy: profile.id });
      toast('success', `Period closed: ${current.label}`);
      setShowCloseModal(false);
      fetchData();
    } catch (err: unknown) {
      // A key used for another request or person retires; a close cannot repeat (the body refuses a
      // period already closed), so reload to show one an earlier try made.
      const bindingRejection = getIdempotencyBindingRejection(err);
      if (bindingRejection === 'intent' || bindingRejection === 'actor') {
        closePeriodIdem.resetKey();
      }
      const refusal = closeRefusal(err);
      if (refusal === 'changed') {
        // The month stays open; the same key may close it after a fresh review.
        setReviewedPayments(false);
        setReviewedCommissions(false);
        setReviewedUnbilled(false);
        toast('error', "This month's figures changed since you reviewed them. Review the updated figures, then close again.");
      } else if (refusal === 'reopened') {
        // The key's receipt is for a close made before a reopen: retire it so the next close is a new one.
        closePeriodIdem.resetKey();
        setReviewedPayments(false);
        setReviewedCommissions(false);
        setReviewedUnbilled(false);
        toast('error', 'This month was reopened since your last close attempt. Check its status above; if it is open, review the figures and close again.');
      } else if (refusal === 'reload') {
        toast('error', 'The app was updated. Reload this page, then review and close the month again.');
      } else if (refusal === 'review') {
        toast('error', "Confirm you reviewed this month's payments and commissions before closing.");
      } else {
        Sentry.captureException(toSentryError(err), { tags: { source: 'critical_action', action: 'close_accounting_period' } });
        toast('error', sanitizeError(err));
      }
      // Any refusal may mean the month changed (or closed elsewhere): show current figures and the checklist.
      setShowCloseModal(false);
      fetchData();
    }
    setClosing(false);
  };

  const handleReopen = async () => {
    if (!reopenTarget?.id) return;
    if (!profile) {
      toast('error', 'Cannot reopen period — profile not loaded. Please refresh.');
      return;
    }
    // The server replays a reopen only for the same period and reason, so each pair has its own key.
    const reopenScope = JSON.stringify([reopenTarget.id, reopenReason]);
    setReopening(true);
    try {
      const key = reopenPeriodIdem.getKeyFor(reopenScope);
      const { data, error } = await supabase.rpc('reopen_accounting_period', {
        p_period_id: reopenTarget.id,
        p_reason: reopenReason,
        p_performed_by: profile.id,
        p_idempotency_key: key,
      });
      if (error) throw error;
      assertRpcResult(data, 'reopen_accounting_period');
      reopenPeriodIdem.resetKeyFor(reopenScope);
      logActivity({ event: 'reopen_accounting_period', description: `Reopened accounting period: ${reopenTarget.id}. Reason: ${reopenReason}`, performedBy: profile.id });
      toast('success', 'Accounting period reopened');
      setShowReopenModal(false);
      setReopenReason('');
      setReopenTarget(null);
      fetchData();
    } catch (err: unknown) {
      // A key used for another request or person retires (a reopen cannot repeat: the body refuses
      // an open period).
      const bindingRejection = getIdempotencyBindingRejection(err);
      if (bindingRejection === 'intent' || bindingRejection === 'actor') {
        reopenPeriodIdem.resetKeyFor(reopenScope);
        fetchData();
      }
      Sentry.captureException(toSentryError(err), { tags: { source: 'critical_action', action: 'reopen_accounting_period' } });
      toast('error', sanitizeError(err));
    }
    setReopening(false);
  };

  const handleGenerateStatements = async (options: StatementOptions) => {
    if (!profile) {
      toast('error', 'Cannot generate statements — profile not loaded. Please refresh.');
      return;
    }
    setShowStatementDialog(false);
    setGenerating(true);
    try {
      const stmtKey = generateStatementsIdem.getKey();
      const { data, error } = await supabase.rpc('generate_batch_statements', {
        p_as_of_date: options.as_of_date,
        p_performed_by: profile.id,
        p_mode: options.mode,
        p_idempotency_key: stmtKey,
      });
      if (error) throw error;

      const statements = assertRpcResult<DetailedStatementData[]>(data, 'generate_batch_statements');
      // assertRpcResult only rejects null/undefined, so the ARRAY check below is this
      // path's real validation of the reply, and the key is retired after it rather
      // than before (Codex MEDIUM, F1).
      //
      // Scope note, corrected after Codex LOW: generate_batch_statements is STABLE,
      // performs no writes and ignores p_idempotency_key entirely, so there is nothing
      // here to double-apply and a retry simply recomputes. The ordering is kept for
      // consistency with the other money paths, NOT because a duplicate is possible —
      // do not read this block as evidence that this RPC commits anything.
      if (!statements || !Array.isArray(statements)) {
        toast('error', 'generate_batch_statements returned an unexpected response — please retry.');
        setGenerating(false);
        return;
      }
      generateStatementsIdem.resetKey();
      if (statements.length === 0) {
        toast('info', 'No customers have outstanding balances');
        setGenerating(false);
        return;
      }

      await downloadBatchStatements(statements, options);
      toast('success', `Generated ${statements.length} customer statement(s)`);
    } catch (err: unknown) {
      Sentry.captureException(toSentryError(err), { tags: { source: 'critical_action', action: 'generate_batch_statements' } });
      toast('error', sanitizeError(err));
    }
    setGenerating(false);
  };

  const handleGenerateYearEnd = async (season: number, options: YearEndSummaryOptions) => {
    setYeLoading(true);
    try {
      // Page through every recognized invoice so the API row cap cannot
      // silently omit customers as the season grows.
      const uniqueIds = await getRecognizedInvoiceCustomerIds(season);
      if (uniqueIds.length === 0) {
        toast('info', `No customers have invoices for season ${season}`);
        setYeLoading(false);
        return;
      }

      toast('info', `Generating ${uniqueIds.length} year-end summary PDF(s)...`);

      // Batch RPC: single call replaces N individual calls
      const { data: batchResult, error: batchError } = await supabase.rpc('get_batch_year_end_summaries', {
        p_customer_ids: uniqueIds,
        p_season: season,
      });
      if (batchError) {
        toast('error', sanitizeError(batchError));
        setYeLoading(false);
        return;
      }
      const summaries = assertRpcResult<YearEndSummaryData[]>(batchResult, 'get_batch_year_end_summaries');
      await downloadBatchYearEndSummaries(summaries, options);
      toast('success', `Generated ${summaries.length} year-end summary PDF(s)`);
      setShowYeDialog(false);
    } catch (err: unknown) {
      Sentry.captureException(toSentryError(err), { tags: { source: 'critical_action', action: 'get_batch_year_end_summaries' } });
      toast('error', sanitizeError(err));
    }
    setYeLoading(false);
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20">
        <div className="w-8 h-8 border-4 border-crx-green border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  return (
    <div className="@container space-y-4">
      <PageHeader
        title="Month-End Close"
        subtitle="Review and close accounting periods"
        actions={(
          <div className="flex flex-wrap gap-2 items-center">
          {/* A9 month/year picker — view/close any month. STRUCTURAL race guard (Codex R6):
              the selects are disabled while a fetch (loading) OR a close (closing) is in
              flight, so at most ONE is ever in play — no stale response / post-close refresh
              can land under a newly-selected period. This makes the whole period-switch race
              class impossible by construction; the reactive guards (token, fail-closed
              summary, per-period idempotency reset) are defense-in-depth backup. */}
          <select
            value={selectedMonth}
            onChange={(e) => changePeriod(selectedYear, Number(e.target.value))}
            disabled={loading || closing}
            className="px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-crx-green focus:border-transparent disabled:opacity-50 disabled:cursor-not-allowed"
            aria-label="Month to review"
          >
            {MONTH_NAMES.map((m, i) => (
              <option key={m} value={i}>{m}</option>
            ))}
          </select>
          <select
            value={selectedYear}
            onChange={(e) => changePeriod(Number(e.target.value), selectedMonth)}
            disabled={loading || closing}
            className="px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-crx-green focus:border-transparent disabled:opacity-50 disabled:cursor-not-allowed"
            aria-label="Year to review"
          >
            {Array.from({ length: 3 }, (_, k) => businessYear - 2 + k).map((y) => (
              <option key={y} value={y}>{y}</option>
            ))}
          </select>
          <Button
            variant="secondary"
            icon={<Download className="w-4 h-4" />}
            onClick={() => setShowYeDialog(true)}
            loading={yeLoading}
          >
            Year-End Summaries
          </Button>
          <Button
            variant="secondary"
            icon={<FileText className="w-4 h-4" />}
            onClick={() => setShowStatementDialog(true)}
            loading={generating}
          >
            Generate Statements
          </Button>
          {!isClosed && (
            <Button
              icon={<Lock className="w-4 h-4" />}
              onClick={() => setShowCloseModal(true)}
              disabled={!allChecksPassed || !periodHasEnded}
              aria-describedby={closeHint ? 'month-end-close-hint' : undefined}
            >
              Roll the Month
            </Button>
          )}
          </div>
        )}
      />
      {closeHint && (
        <p id="month-end-close-hint" className="-mt-1 text-sm text-amber-800 lg:text-right">{closeHint}</p>
      )}

      {/* Current Period Status, with the month's figures (M7 layout, Taha 2026-11-28: one card, no half-empty column) */}
      <Card>
        <div className="flex items-center gap-3">
          <div className={`w-10 h-10 rounded-lg flex items-center justify-center ${isClosed ? 'bg-crx-green-light' : 'bg-amber-50'}`}>
            <Calendar className={`w-5 h-5 ${isClosed ? 'text-crx-green' : 'text-amber-600'}`} />
          </div>
          <div>
            <h2 className="text-lg font-semibold text-nav-dark">{current.label}</h2>
            <p className="text-sm text-secondary">{current.start} to {current.end}</p>
          </div>
          <div className="ml-auto">
            <Badge variant={isClosed ? 'success' : 'warning'}>
              {isClosed ? 'Closed' : 'Open'}
            </Badge>
          </div>
        </div>

        {isClosed && currentPeriodStatus?.closed_at && (
          <p className="mt-3 text-sm text-secondary">
            Closed on {new Date(currentPeriodStatus.closed_at).toLocaleString()}
          </p>
        )}

        {summary && (
          <>
            <h3 className="sr-only">Period Summary</h3>
            <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 border-t border-gray-200 pt-4 @min-[44rem]:grid-cols-4">
              <SummaryFigure label="Recognized Invoices" value={fmt(summary.invoices.total_amount_cents)} note={`${summary.invoices.posted_count} invoice${summary.invoices.posted_count === 1 ? '' : 's'}${summary.opening_balances ? ' · opening balances left out' : ''}`} />
              <SummaryFigure label="Cost of Goods" value={fmt(summary.invoices.total_cost_cents)} />
              <SummaryFigure label="Gross Margin" value={fmt(summary.invoices.total_amount_cents - summary.invoices.total_cost_cents)} valueClass="text-crx-green" />
              <SummaryFigure label="Payments Received" value={fmt(summary.payments.total_cents)} note={paymentsNote(summary)} />
            </dl>
            <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 border-t border-dashed border-gray-200 pt-3 @min-[44rem]:grid-cols-3 @min-[64rem]:grid-cols-5">
              <SummaryDetail label="Orders" value={`${summary.orders.count} · ${fmt(summary.orders.total_cents)}`} />
              <SummaryDetail label="Deliveries" value={`${summary.deliveries.completed_count}/${summary.deliveries.count} completed`} />
              <SummaryDetail label="Applications" value={`${summary.applications.count} · ${summary.applications.total_acres?.toLocaleString() || 0} ac`} />
              <SummaryDetail label={summary.commissions.basis === 'billed_share' ? 'Commissions on Sales Billed' : 'Commissions Earned'} value={fmt(summary.commissions.earned_cents)} />
              {summary.refunds && <SummaryDetail label="Prepay refunded" value={`${summary.refunds.count} · ${fmt(summary.refunds.total_cents)}`} />}
              {summary.returned_checks && <SummaryDetail label="Checks returned" value={`${summary.returned_checks.count} · ${fmt(summary.returned_checks.total_cents)}`} />}
              {summary.opening_balances && (summary.opening_balances.owed_count > 0 || summary.opening_balances.credit_count > 0) && (
                <SummaryDetail label="Opening balances (not sales)"
                  value={`${summary.opening_balances.owed_count} owed · ${fmt(summary.opening_balances.owed_cents)} · ${summary.opening_balances.credit_count} in credit · ${fmt(summary.opening_balances.credit_cents)}`} />
              )}
              {/* KI-130: today's receivables, not as of the period end (AR Aging has the as-of figure) */}
              <SummaryDetail label="Current AR (today)" value={fmt(summary.ar_balance_cents)}
                valueClass={`font-bold ${summary.ar_balance_cents > 0 ? 'text-red-600' : 'text-crx-green'}`} />
            </dl>
          </>
        )}
      </Card>

      {/* Close Checklist: rows that need a review first, then the rows already done */}
      <Card>
        <h3 className="text-sm font-semibold text-nav-dark">Close Checklist</h3>
        {needsReview.length > 0 && (
          <>
            <h4 id="month-end-needs-review" className="mt-4 mb-2 text-xs font-semibold text-secondary">Needs review ({needsReview.length})</h4>
            <ul className="space-y-2" aria-labelledby="month-end-needs-review">
              {needsReview.map((item) => 'prepayTie' in item && !item.done && prepayTie && !prepayTieFailed ? (
                <li key={item.label}><PrepayTieRow rows={prepayTie.filter((r) => !!r && r.ok !== true)} /></li>
              ) : (
                <li key={item.label}
                  className={item.done ? 'flex items-start gap-3 py-2' : 'flex items-start gap-3 rounded-[10px] border border-amber-200 bg-amber-50 p-3'}>
                  <RowIcon done={item.done} />
                  <div className="min-w-0 flex-1">
                    <p className={`text-sm font-medium ${item.done ? 'text-nav-dark' : 'text-amber-700'}`}>{item.label}</p>
                    <p className={`max-w-[62ch] text-xs ${'unbilled' in item && unbilledFailed ? 'text-red-700' : 'text-secondary'}`}>{item.detail}</p>
                    {'unbilled' in item && !item.done && unbilled && (
                      <UnbilledLists lists={unbilled} monthName={monthName} />
                    )}
                    <RowLinks links={item.links} />
                    {'reviewKey' in item && item.reviewKey && (
                      <label className="mt-2.5 flex min-h-11 cursor-pointer items-center gap-2.5 rounded-lg border border-gray-200 bg-white px-3 py-2">
                        <input
                          type="checkbox"
                          className="h-4.5 w-4.5 shrink-0 accent-crx-green"
                          checked={reviewChecked(item.reviewKey)}
                          onChange={(e) => setReviewChecked(item.reviewKey!, e.target.checked)}
                        />
                        <span className="text-sm text-nav-dark">
                          {item.reviewKey === 'unbilled'
                            ? `I have reviewed these. ${monthName} can close with them unbilled.`
                            : 'I have reviewed this and confirm it is correct'}
                        </span>
                      </label>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}

        {doneRows.length > 0 && (
          <>
            <h4 id="month-end-done" className="mt-4 mb-2 text-xs font-semibold text-secondary">Done ({doneRows.length})</h4>
            <ul className="grid grid-cols-1 gap-x-6 @min-[44rem]:grid-cols-2 @min-[64rem]:grid-cols-4" aria-labelledby="month-end-done">
              {doneRows.map((item) => (
                <li key={item.label} className="flex items-start gap-3 py-2">
                  <RowIcon done />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-nav-dark">{item.label}</p>
                    <p className="text-xs text-secondary">{item.detail}</p>
                    <RowLinks links={item.links} />
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}

        <div className="space-y-3">
          {!allChecksPassed && (
            <div className="mt-4 p-3 bg-amber-50 border border-amber-200 rounded-lg">
              <p className="text-sm text-amber-800">
                Resolve all checklist items before closing the period.
              </p>
            </div>
          )}

          {!periodHasEnded && (
            <div className="mt-4 p-3 bg-amber-50 border border-amber-200 rounded-lg">
              <p className="text-sm text-amber-800">
                This month has not ended yet. It can be closed on {closeableOn}.
              </p>
            </div>
          )}

          {isClosed && (
            <div className="mt-4 p-3 bg-crx-green-light border border-crx-green/20 rounded-lg">
              <p className="text-sm text-crx-green font-medium">
                This period has been closed. No new postings can be made to dates within this period.
              </p>
            </div>
          )}
        </div>

        {/* The close again at the foot of the checklist, so a phone or keyboard user who just ticked need not go back up. */}
        {!isClosed && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-gray-200 pt-3">
            <p className="text-sm text-amber-800">{closeHint ?? `${monthName} is ready to close.`}</p>
            <Button
              icon={<Lock className="w-4 h-4" />}
              onClick={() => setShowCloseModal(true)}
              disabled={!allChecksPassed || !periodHasEnded}
              aria-label={`Roll the Month: close ${current.label}`}
            >
              Roll the Month
            </Button>
          </div>
        )}
      </Card>

      {/* Recent Period History */}
      {periods.length > 0 && (
        <Card>
          <h3 className="text-sm font-semibold text-nav-dark mb-4">Period History</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-secondary border-b border-gray-100">
                  <th className="pb-2 pr-4">Period</th>
                  <th className="pb-2 pr-4">Status</th>
                  <th className="pb-2 pr-4">Closed At</th>
                  {isAdmin && <th className="pb-2 w-24"></th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-50">
                {periods.map((p) => (
                  <tr key={p.id || `${p.period_start}-${p.period_end}`}>
                    <td className="py-2 pr-4 font-medium text-nav-dark">
                      {new Date(p.period_start + 'T00:00:00').toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}
                    </td>
                    <td className="py-2 pr-4">
                      <Badge variant={p.status === 'closed' ? 'success' : 'warning'}>
                        {p.status === 'closed' ? 'Closed' : 'Open'}
                      </Badge>
                    </td>
                    <td className="py-2 text-secondary">
                      {p.closed_at ? new Date(p.closed_at).toLocaleString() : '-'}
                    </td>
                    {isAdmin && (
                      <td className="py-2 text-right">
                        {p.status === 'closed' && p.id && (
                          <button
                            onClick={() => { setReopenTarget(p); setShowReopenModal(true); }}
                            className="flex items-center gap-1 text-xs text-amber-600 hover:text-amber-700 font-medium"
                          >
                            <RotateCcw className="w-3 h-3" />
                            Reopen
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/* Statement Print Dialog */}
      <StatementPrintDialog
        open={showStatementDialog}
        onClose={() => setShowStatementDialog(false)}
        onGenerate={handleGenerateStatements}
        loading={generating}
        defaultDate={current.end}
      />

      {/* Year-End Summary Dialog */}
      <YearEndSummaryDialog
        open={showYeDialog}
        onClose={() => setShowYeDialog(false)}
        onGenerate={handleGenerateYearEnd}
        loading={yeLoading}
        batchMode
      />

      {/* Reopen Period Modal (admin only) */}
      <Modal open={showReopenModal} onClose={() => { setShowReopenModal(false); setReopenReason(''); }} title="Reopen Accounting Period">
        <div className="space-y-4">
          <p className="text-sm text-secondary">
            You are about to reopen the accounting period for{' '}
            <strong>
              {reopenTarget && new Date(reopenTarget.period_start + 'T00:00:00').toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}
            </strong>.
          </p>
          <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg">
            <p className="text-sm text-amber-800">
              Reopening allows new postings to dates within this period. This action is logged to the financial audit trail.
            </p>
          </div>
          <div>
            <label className="block text-sm font-medium text-nav-dark mb-1">Reason <span className="text-red-500">*</span></label>
            <textarea
              value={reopenReason}
              onChange={(e) => setReopenReason(e.target.value)}
              placeholder="Explain why this period needs to be reopened..."
              rows={3}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-crx-green"
            />
          </div>
          <div className="flex justify-end gap-3">
            <Button variant="ghost" onClick={() => { setShowReopenModal(false); setReopenReason(''); }}>Cancel</Button>
            <Button
              variant="danger"
              onClick={handleReopen}
              loading={reopening}
              disabled={!reopenReason.trim()}
            >
              Reopen Period
            </Button>
          </div>
        </div>
      </Modal>

      {/* Close Confirmation Modal */}
      <Modal open={showCloseModal} onClose={() => setShowCloseModal(false)} title="Close Accounting Period">
        <div className="space-y-4">
          <p className="text-sm text-secondary">
            You are about to close the accounting period for <strong>{current.label}</strong>.
          </p>
          <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg">
            <p className="text-sm text-amber-800">
              After closing, no invoices can be posted or payments recorded for dates within this period.
              This action is not easily reversible.
            </p>
          </div>
          <div className="flex justify-end gap-3">
            <Button variant="ghost" onClick={() => setShowCloseModal(false)}>Cancel</Button>
            <Button onClick={handleClose} loading={closing}>
              Close Period
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

/** M9: the customers whose stored prepay does not tie to their credits, each with a way to its prepay history. */
function PrepayTieRow({ rows }: { rows: PrepayTie[] }) {
  const total = rows.reduce((s, r) => s + Math.abs(r.difference_cents), 0);
  const signed = (c: number) => `${c > 0 ? '+' : c < 0 ? '−' : ''}${fmt(Math.abs(c))}`;
  const historyLink = (r: PrepayTie) => `/customers/${r.customer_id}?section=financials`;
  return (
    <div className="border-t border-gray-100 pt-3">
      <div className="flex items-start gap-3">
        <AlertCircle className="w-5 h-5 text-amber-500 shrink-0 mt-0.5" />
        <div className="flex-1">
          <p className="text-sm font-medium text-amber-700">Prepay balances don't tie · {rows.length} customer{rows.length === 1 ? '' : 's'}</p>
          <p className="text-xs text-secondary">{fmt(total)} in total. Open the history to find the cause.</p>
        </div>
      </div>
      <div className="mt-2.5 overflow-x-auto rounded-xl border border-gray-200">
        <table className="phone-stack w-full text-sm" aria-label="Customers whose prepay does not tie">
          <thead>
            <tr className="border-b border-gray-200 bg-cream-dark/50">
              <th className="px-4 py-2.5 text-left font-medium text-secondary">Customer</th>
              <th className="px-4 py-2.5 text-right font-medium text-secondary">Stored</th>
              <th className="whitespace-nowrap px-4 py-2.5 text-right font-medium text-secondary">Credits add up to</th>
              <th className="px-4 py-2.5 text-right font-medium text-secondary">Difference</th>
              <th className="px-4 py-2.5"><span className="sr-only">Action</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.customer_id} className="border-b border-gray-50 last:border-b-0">
                <td className="max-w-56 px-4 py-2"><Link to={historyLink(r)} title={r.farm_name} className="flex min-h-11 items-center font-medium text-crx-green md:min-h-10"><span className="truncate whitespace-nowrap">{r.farm_name}</span></Link></td>
                <td data-label="Stored" className="px-4 py-2 text-right tabular-nums">{fmt(r.stored_cents)}</td>
                <td data-label="Credits add up to" className="px-4 py-2 text-right tabular-nums">{fmt(r.credits_cents)}</td>
                <td data-label="Difference" className="px-4 py-2 text-right font-semibold tabular-nums">{signed(r.difference_cents)}</td>
                <td className="px-4 py-2 text-right">
                  {/* Its own layer, so no part of a stacked phone row can sit over the button (e2e F7). */}
                  <Link to={historyLink(r)} aria-label={`Open ${r.farm_name} prepay history`}
                    className="relative z-10 inline-flex h-11 items-center justify-center whitespace-nowrap rounded-lg border border-gray-300 bg-white px-4 text-sm font-medium text-nav-dark hover:bg-gray-50 md:h-10 max-md:w-full">
                    Open history
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function RowIcon({ done }: { done: boolean }) {
  return done
    ? <CheckCircle className="w-5 h-5 text-crx-green shrink-0 mt-0.5" role="img" aria-label="Done" />
    : <AlertCircle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" role="img" aria-label="Needs review" />;
}

function RowLinks({ links }: { links?: ChecklistLink[] }) {
  if (!links) return null;
  return (
    <div className="flex flex-wrap gap-x-4">
      {links.map((l) => (
        <Link key={l.to} to={l.to} className="inline-flex min-h-11 items-center text-xs font-medium text-crx-green hover:underline">
          {l.label}
        </Link>
      ))}
    </div>
  );
}

function SummaryFigure({ label, value, note, valueClass = '' }: { label: string; value: string; note?: string; valueClass?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-secondary">{label}</dt>
      <dd className={`mt-0.5 text-base font-semibold tabular-nums ${valueClass}`}>
        {value}
        {note && <span className="block text-xs font-normal text-secondary">{note}</span>}
      </dd>
    </div>
  );
}

function SummaryDetail({ label, value, valueClass = 'font-medium' }: { label: string; value: string; valueClass?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-secondary">{label}</dt>
      <dd className={`text-sm tabular-nums ${valueClass}`}>{value}</dd>
    </div>
  );
}

const shortDay = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const qty = (n: number | null) => Number(n ?? 0).toLocaleString('en-US', { maximumFractionDigits: 4 });
/** The deliveries' unbilled amount; a delivery with no known amount is named, never counted as $0. */
function unbilledAmount(rows: UnbilledDelivery[]): string {
  const known = rows.filter((r) => r.unbilled_cents != null);
  if (known.length === 0) return 'amount not known';
  const total = fmt(known.reduce((sum, r) => sum + (r.unbilled_cents as number), 0));
  return known.length < rows.length ? `${total} + amount not known` : total;
}
/** A list from get_month_end_unbilled with every row usable; anything else is handled as could-not-load. */
// get_month_end_unbilled returns every key (jsonb_build_object), so a missing key is malformed too.
const textOrNull = (x: unknown) => x === null || typeof x === 'string';
const numberOrNull = (x: unknown) => x === null || (typeof x === 'number' && Number.isFinite(x));
const centsOrNull = (x: unknown) => x === null || Number.isSafeInteger(x);
function isMonthUnbilled(v: MonthUnbilled | null): v is MonthUnbilled {
  return !!v && Array.isArray(v.deliveries) && Array.isArray(v.rush_orders)
    && v.deliveries.every((d) => !!d && typeof d.delivery_id === 'string' && typeof d.completed_on === 'string' && typeof d.nothing_billed === 'boolean'
      && textOrNull(d.delivery_number) && textOrNull(d.farm_name) && textOrNull(d.unit)
      && numberOrNull(d.delivered_qty) && numberOrNull(d.unbilled_qty) && centsOrNull(d.unbilled_cents))
    && v.rush_orders.every((o) => !!o && typeof o.order_id === 'string' && typeof o.order_date === 'string'
      && textOrNull(o.order_number) && textOrNull(o.farm_name));
}

/** The reviewed row's one-line summary: what stays unbilled when the month closes. */
function unbilledStaySummary(lists: MonthUnbilled): string {
  const parts = [
    lists.deliveries.length ? `${plural(lists.deliveries.length, 'delivery', 'deliveries')} (${unbilledAmount(lists.deliveries)})` : '',
    lists.rush_orders.length ? plural(lists.rush_orders.length, 'rush order', 'rush orders') : '',
  ].filter(Boolean);
  return `${parts.join(' and ')} stay${parts.length === 1 && (lists.deliveries.length + lists.rush_orders.length) === 1 ? 's' : ''} unbilled.`;
}

/** M7 gap 21: the month's deliveries not fully billed and rush orders waiting for a price, each opening its record. */
function UnbilledLists({ lists, monthName }: { lists: MonthUnbilled; monthName: string }) {
  const deliveries = lists.deliveries.slice(0, UNBILLED_SHOWN);
  const rush = lists.rush_orders.slice(0, UNBILLED_SHOWN);
  const both = lists.deliveries.length > 0 && lists.rush_orders.length > 0;
  const moreDeliveries = lists.deliveries.length > UNBILLED_SHOWN;
  const moreRush = lists.rush_orders.length > UNBILLED_SHOWN;
  return (
    <>
      <div className={`mt-2.5 grid grid-cols-1 gap-2.5 ${both ? '@min-[52rem]:grid-cols-[3fr_2fr] @min-[52rem]:items-start' : ''}`}>
        {lists.deliveries.length > 0 && (
          <UnbilledGroup
            title={`${plural(lists.deliveries.length, `${monthName} delivery`, `${monthName} deliveries`)} not fully billed`}
            total={unbilledAmount(lists.deliveries)}>
            {deliveries.map((d) => {
              const amount = d.unbilled_cents == null ? 'amount not known' : fmt(d.unbilled_cents);
              // Quantities only in one known unit: adding gallons to pounds means nothing.
              const state = d.nothing_billed
                ? 'nothing billed'
                : d.unit ? `${qty(d.unbilled_qty)} of ${qty(d.delivered_qty)} ${d.unit.toLowerCase()} not billed` : 'partly billed';
              return (
                <UnbilledRecord key={d.delivery_id} to={`/deliveries/${d.delivery_id}`}
                  label={`Delivery ${d.delivery_number ?? ''}, ${d.farm_name ?? ''}, ${shortDay(d.completed_on)}, ${state}, ${amount}`}
                  id={d.delivery_number ?? 'Delivery'} farm={d.farm_name} day={shortDay(d.completed_on)} amount={amount} note={state} />
              );
            })}
          </UnbilledGroup>
        )}
        {lists.rush_orders.length > 0 && (
          <UnbilledGroup title={`${plural(lists.rush_orders.length, 'rush order', 'rush orders')} waiting for a price`}>
            {rush.map((o) => (
              <UnbilledRecord key={o.order_id} to={`/orders/${o.order_id}`}
                label={`Order ${o.order_number ?? ''}, ${o.farm_name ?? ''}, ${shortDay(o.order_date)}, waiting for a price`}
                id={o.order_number ?? 'Order'} farm={o.farm_name} day={shortDay(o.order_date)} amount="no price yet" />
            ))}
          </UnbilledGroup>
        )}
      </div>
      <div className="flex flex-wrap gap-x-4">
        <Link to={UNBILLED_LIST_LINK} className="inline-flex min-h-11 items-center text-xs font-medium text-crx-green hover:underline">
          {moreDeliveries ? `Show all ${plural(lists.deliveries.length, 'delivery', 'deliveries')} in the Unbilled list` : 'Open the Unbilled list'}
        </Link>
        {moreRush && (
          <Link to="/orders" className="inline-flex min-h-11 items-center text-xs font-medium text-crx-green hover:underline">
            {`Show all ${plural(lists.rush_orders.length, 'rush order', 'rush orders')}`}
          </Link>
        )}
      </div>
    </>
  );
}

function UnbilledGroup({ title, total, children }: { title: string; total?: string; children: ReactNode }) {
  return (
    <div className="overflow-hidden rounded-lg border border-amber-200 bg-white">
      <h5 className="flex flex-wrap justify-between gap-x-3 gap-y-0.5 border-b border-amber-200 bg-amber-100/60 px-3 py-2 text-xs font-semibold text-amber-800">
        <span>{title}</span>
        {total && <span className="whitespace-nowrap tabular-nums">{total}</span>}
      </h5>
      <ul>{children}</ul>
    </div>
  );
}

function UnbilledRecord({ to, label, id, farm, day, amount, note }: {
  to: string; label: string; id: string; farm: string | null; day: string; amount: string; note?: string;
}) {
  return (
    <li className="border-t border-gray-100 first:border-t-0">
      <Link to={to} aria-label={label}
        className="grid min-h-12 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-3 py-1.5 text-nav-dark hover:bg-gray-50 focus-visible:outline-2 focus-visible:outline-crx-green">
        <span className="text-[13px] font-semibold text-crx-green">{id}</span>
        <span className="row-span-2 text-right text-[13px] tabular-nums whitespace-nowrap">
          {amount}
          {note && <span className="block text-xs text-secondary">{note}</span>}
        </span>
        <span className="flex min-w-0 flex-wrap gap-x-1.5 text-xs text-secondary">
          <span className="[overflow-wrap:anywhere]">{farm}</span>
          <span className="whitespace-nowrap">· {day}</span>
        </span>
      </Link>
    </li>
  );
}
