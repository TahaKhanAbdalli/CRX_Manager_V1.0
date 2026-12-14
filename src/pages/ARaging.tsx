/**
 * ARaging.tsx — AR Aging Report & Customer Statements
 *
 * Uses the get_ar_aging() and get_customer_statement() RPCs
 * to show aging buckets and generate printable customer statements.
 *
 * Convention (by design, confirmed 2026-06-16): the aging buckets are GROSS
 * receivables. get_ar_aging() sums positive invoice balances and does NOT net
 * out credit-memo negatives (unapplied customer credits), so a customer holding
 * an open credit memo shows their full owed amount here rather than a
 * credit-reduced figure. This is intentional — aging tracks what is owed, not net
 * position; credits are reflected against AR when applied via payment allocation.
 */
import { useEffect, useState, useCallback, useRef } from 'react';
import { DollarSign, FileText, Printer, TrendingDown, TrendingUp, ArrowLeft, Zap, FileStack, Mail, Send, AlertTriangle, RefreshCw } from 'lucide-react';
import Card from '../components/ui/Card';
import Button from '../components/ui/Button';
import Badge from '../components/ui/Badge';
import DataTable, { type Column } from '../components/ui/DataTable';
import { LoadFailedState } from '../components/ui/EmptyState';
import { useToast } from '../components/ui/Toast';
import { supabase, checkMutationResult, assertRpcResult } from '../lib/db';
import { runCriticalAction, CriticalActionHandledError } from '../lib/criticalAction';
import { fetchAllRows, pageWithList } from '../lib/pagedRead';
import { applyTableSearchSort } from '../lib/tableSearchSort';
import { fetchLastStatementEmailedAt, formatStatementEmailedDate } from '../lib/statementEmailLog';
import { fetchCustomerStatement } from '../lib/customerStatement';
import CustomerSearchPicker from '../components/customers/CustomerSearchPicker';
import { useCustomerParam } from '../hooks/useCustomerParam';
import { Sentry } from '../lib/sentry';
import { exportToCSV, fmtCSV, formatProductMoneyCSV } from '../lib/csvExport';
import { AR_AGING_LABELS, agingCents, isPricedAgingRow } from '../lib/arAging';
import { formatCents as fmtCents, formatUSD as fmt } from '../lib/money';
import { downloadStatementPdf, downloadBatchStatements, generateStatementPdf } from '../lib/statementPdf';
import { sendEmail, pdfToBase64, buildEmailHtml, EmailUnconfirmedError } from '../lib/emailService';
import { escapeHtml } from '../lib/proofNotification';
import { buildStatementEmailContent } from '../lib/statementEmail';
import { sanitizeError } from '../lib/errorSanitizer';
import { getStatementAccountPosition, reminderCoveredByCredit } from '../lib/statementBalance';
import { logActivity } from '../lib/activityLogger';
import { unavailableReasonText } from '../lib/historicalBalanceReasons';
import ConfirmModal from '../components/ui/ConfirmModal';
import StatementPrintDialog from '../components/statements/StatementPrintDialog';
import FinanceChargePreviewModal from '../components/invoices/FinanceChargePreviewModal';
import { useAuth } from '../contexts/AuthContext';
import { computeSeason } from '../utils/season';
import { localToday, parseLocalDate, localDatePlusDays, todayInBusinessTz } from '../lib/dateUtils';
import { SkeletonTable, SkeletonCard } from '../components/ui/Skeleton';
import type { ARAgingRow, ARAgingPricedRow, CustomerStatementRow, SeasonComparisonRow, DetailedStatementData, StatementOptions } from '../types';

// Excel misreads an en dash in a CSV with no byte-order mark, so the file uses a plain hyphen.
const csvHeader = (label: string) => label.replace(/–/g, '-');

type TabKey = 'aging' | 'statement' | 'season';

// The aging table's search box matches the customer name.
const AGING_SEARCH_KEYS = ['farm_name'];

type PreparedStatementEmail = { custId: string; stmtData: DetailedStatementData; base64: string; html: string };

// Names the customer for the screen only: it is shown, never sent to Sentry (the cause already went, tagged by id).
class StatementNotPreparedError extends Error {}

// Fetch, validate and render one customer's statement email. null = nothing to send (no open invoice, so no
// statement); 'no-email' = no address on file. Any failure names the customer and stops the whole batch.
async function prepareStatementEmail(
  custId: string,
  options: StatementOptions,
  farmName: string | undefined,
): Promise<PreparedStatementEmail | 'no-email' | null> {
  const { data, error } = await supabase.rpc('get_detailed_statement_data', {
    p_customer_id: custId,
    p_as_of_date: options.as_of_date,
    p_mode: options.mode,
  });
  if (error) {
    Sentry.captureException(error, { tags: { source: 'batch_email_statement', customer_id: custId } });
    throw new StatementNotPreparedError(`The statement for ${farmName ?? 'a selected customer'} could not be loaded, so no emails were sent. ${sanitizeError(error)}`.trim());
  }
  if (!data) throw new StatementNotPreparedError(`The statement for ${farmName ?? 'a selected customer'} came back empty, so no emails were sent.`);
  const stmtData = assertRpcResult<DetailedStatementData>(data, 'get_detailed_statement_data');
  try {
    // Check the payload is this customer, date and mode before deciding it has nothing to send.
    getStatementAccountPosition(stmtData, { customerId: custId, asOfDate: options.as_of_date, mode: options.mode });
    if (!stmtData.transactions?.length) return null;
    if (!stmtData.customer.email) return 'no-email';
    const base64 = pdfToBase64(await generateStatementPdf(stmtData, options));
    const html = buildEmailHtml(buildStatementEmailContent(stmtData, parseLocalDate(options.as_of_date).toLocaleDateString()));
    return { custId, stmtData, base64, html };
  } catch (prepareErr) {
    Sentry.captureException(prepareErr, { tags: { source: 'batch_email_statement', customer_id: custId } });
    throw new StatementNotPreparedError(`The statement for ${farmName ?? 'a selected customer'} could not be prepared, so no emails were sent. ${prepareErr instanceof Error ? prepareErr.message : ''}`.trim());
  }
}

// Resolve, validate and build the attachment of every recipient's statement before the first email goes: one unsafe
// historical cutoff or unbuildable statement fails the whole batch before it can become an unreported partial send.
// In a retry, a recipient now skipped (nothing to show, no email) is returned as unresolved: the earlier email may
// have reached them.
async function prepareStatementBatch(recipientIds: string[], options: StatementOptions, farmNames: Map<string, string>, isRetry: boolean) {
  const queue: PreparedStatementEmail[] = [];
  const retrySkipped: string[] = [];
  let noEmail = 0;
  for (const custId of recipientIds) {
    const prepared = await prepareStatementEmail(custId, options, farmNames.get(custId));
    if (prepared && prepared !== 'no-email') {
      queue.push(prepared);
      continue;
    }
    if (prepared === 'no-email') noEmail++;
    if (isRetry) retrySkipped.push(custId);
  }
  return { queue, noEmail, retrySkipped };
}

/** "1 statement" / "12 statements". */
function statementCount(n: number): string {
  return `${n} statement${n === 1 ? '' : 's'}`;
}


function statementKey(customerId: string, start: string, end: string): string {
  return `${customerId}|${start}|${end}`;
}

/** " — N FAILED to send, M not confirmed (...)" for a batch email toast; empty when neither. */
function sendProblemsNote(failed: number, unconfirmed: number): string {
  const failedNote = failed > 0 ? ` — ${failed} FAILED to send` : '';
  const unconfirmedNote = unconfirmed > 0
    ? `${failed > 0 ? ',' : ' —'} ${unconfirmed} not confirmed (may have reached the customer — check the email log before resending)`
    : '';
  return failedNote + unconfirmedNote;
}

/** An unconfirmed send may have reached the customer, so it is never counted as failed. */
function sendErrorKind(err: unknown): 'failed' | 'unconfirmed' {
  return err instanceof EmailUnconfirmedError ? 'unconfirmed' : 'failed';
}

const REMINDER_DATE_REASON = 'Reminders use the aging figures for today. Set the As of Date to today to send them.';

export default function ARaging() {
  const { toast } = useToast();
  const { profile } = useAuth();
  const [tab, setTab] = useState<TabKey>('aging');
  const [loading, setLoading] = useState(true);
  const [showFinanceChargePreview, setShowFinanceChargePreview] = useState(false);
  const [showStatementDialog, setShowStatementDialog] = useState(false);
  const [printingStatement, setPrintingStatement] = useState(false);
  const [printCustomerId, setPrintCustomerId] = useState<string | null>(null);
  const [printCustomerName, setPrintCustomerName] = useState('');
  // The date of the screen Print Statement was opened from: the aging table's as-of date,
  // or the Customer Statement tab's end date, so the PDF covers the day on screen.
  const [printDefaultDate, setPrintDefaultDate] = useState('');

  // Batch statement selection
  const [selectedCustomers, setSelectedCustomers] = useState<Set<string>>(new Set());
  // The aging table's search box, kept here so Select All and the batch actions see the same rows as the screen.
  const [agingSearch, setAgingSearch] = useState('');
  // When each customer's statement was last emailed (from the email log); null until read.
  const [lastEmailedAt, setLastEmailedAt] = useState<Map<string, string> | null>(null);
  const [lastEmailedFailed, setLastEmailedFailed] = useState(false);
  const [showBatchStatementDialog, setShowBatchStatementDialog] = useState(false);
  const [batchPrinting, setBatchPrinting] = useState(false);

  // AR Reminder emails
  const [sendingReminders, setSendingReminders] = useState(false);
  // Batch email statements
  const [emailingStatements, setEmailingStatements] = useState(false);

  // Confirm modals
  const [showARReminderConfirm, setShowARReminderConfirm] = useState(false);
  // Which email confirm is open: the plain Email (never touches a pending resend) or Send again / Retry.
  const [emailConfirm, setEmailConfirm] = useState<'email' | 'resend' | null>(null);
  // A deliberate "send again" press mints one random id; every email of that press carries it, so a retry of the
  // same press is still de-duplicated while a new press sends a fresh, corrected statement.
  const [emailResendId, setEmailResendId] = useState<string | null>(null);
  // Set after a "Send again" run that had failed or unconfirmed sends: the id stays and the customers not confirmed
  // delivered, with the date, are frozen with it, so a retry goes to them whatever the filter or date now show.
  const [emailRetry, setEmailRetry] = useState<{ recipients: string[]; names: string[]; date: string } | null>(null);

  // Aging
  const [agingData, setAgingData] = useState<ARAgingPricedRow[]>([]);
  // Customers whose balance cannot be shown as of this date (no amounts): listed, never in the totals.
  const [agingUnavailable, setAgingUnavailable] = useState<ARAgingRow[]>([]);
  // The last aging load failed: the tab shows an error instead of zero totals.
  const [agingFailed, setAgingFailed] = useState(false);
  // Only the newest aging load may set state; an older date's load finishing late is ignored.
  const agingLoadSeq = useRef(0);
  // Only the newest statement load (the customer last picked) may set state.
  const statementLoadSeq = useRef(0);
  // Chicago's date, the same day the Accounts Receivable summary strip asks for,
  // so the strip and this table agree whatever the viewer's own clock says.
  const [asOfDate, setAsOfDate] = useState(() => todayInBusinessTz());

  // Statement
  // The A/R screens' shared customer box: the choice lives in ?customer= and carries between tabs.
  const { customerId: selectedCustomer, customerName: selectedCustomerName, customerLabel, setCustomer } = useCustomerParam();
  const [stmtStart, setStmtStart] = useState(() => localDatePlusDays(-90));
  const [stmtEnd, setStmtEnd] = useState(localToday());
  const [statementData, setStatementData] = useState<CustomerStatementRow[]>([]);
  const [stmtCustomerName, setStmtCustomerName] = useState('');
  // Which customer and date range the shown statement was loaded for, so an empty one can say
  // so (and a changed customer or range goes back to the prompt).
  const [stmtLoadedKey, setStmtLoadedKey] = useState<string | null>(null);
  // The customer and range whose statement read last failed: shown as failed, not as "no transactions".
  const [stmtFailedKey, setStmtFailedKey] = useState<string | null>(null);
  const statementIsCurrent = stmtLoadedKey === statementKey(selectedCustomer, stmtStart, stmtEnd);
  const statementFailed = stmtFailedKey !== null && stmtFailedKey === statementKey(selectedCustomer, stmtStart, stmtEnd);

  // Season Comparison
  const currentSeason = computeSeason();
  const [seasonA, setSeasonA] = useState(currentSeason);
  const [seasonB, setSeasonB] = useState(currentSeason - 1);
  const [seasonData, setSeasonData] = useState<SeasonComparisonRow[]>([]);
  // The last comparison read failed: no rows, so the old seasons' figures never sit under the new labels.
  const [seasonFailed, setSeasonFailed] = useState(false);
  const seasonLoadSeq = useRef(0);
  const lastEmailedLoadSeq = useRef(0);

  const fetchAging = useCallback(async () => {
    const seq = ++agingLoadSeq.current;
    setLoading(true);
    // Read every page: the server cuts a function's rows off at 1,000, which
    // dropped the smallest balances from the list and the totals.
    const { data, error } = await fetchAllRows((from, to) => pageWithList(supabase
      .rpc('get_ar_aging', { p_as_of_date: asOfDate }, { count: 'exact' })
      // The function's own order (largest balance first), then the unique customer id.
      .order('total_outstanding', { ascending: false })
      .order('customer_id')
      .range(from, to)));
    // A newer as-of date was picked while this one loaded.
    if (seq !== agingLoadSeq.current) return;
    if (error || data === null || data === undefined) {
      Sentry.captureException(error ?? new Error('get_ar_aging returned no data'), { tags: { source: 'fetch', page: 'ar_aging' } });
      toast('error', 'Failed to load AR aging data');
      // No rows and no totals: the previous date's or a partial list would look current.
      setAgingData([]);
      setAgingUnavailable([]);
      setSelectedCustomers(new Set());
      setAgingFailed(true);
      setLoading(false);
      return;
    }
    const allRows = assertRpcResult<ARAgingRow[]>(data, 'get_ar_aging');
    const rows = allRows.filter(isPricedAgingRow);
    setAgingData(rows);
    setAgingUnavailable(allRows.filter((r) => !isPricedAgingRow(r)));
    // Batch statements act on the selection: keep only customers on this date's list.
    const onList = new Set(rows.map((r) => r.customer_id));
    setSelectedCustomers((prev) => new Set([...prev].filter((id) => onList.has(id))));
    setAgingFailed(false);
    setLoading(false);
  }, [asOfDate, toast]);

  const fetchSeasonComparison = useCallback(async () => {
    const seq = ++seasonLoadSeq.current;
    setLoading(true);
    const { data, error } = await supabase.rpc('get_season_comparison', {
      p_season_a: seasonA,
      p_season_b: seasonB,
    });
    // Another pair of seasons was picked while this one loaded.
    if (seq !== seasonLoadSeq.current) return;
    if (error || data === null || data === undefined) {
      Sentry.captureException(error ?? new Error('get_season_comparison returned no data'), { tags: { source: 'fetch', page: 'ar_aging' } });
      toast('error', 'Failed to load season comparison');
      setSeasonData([]);
      setSeasonFailed(true);
      setLoading(false);
      return;
    }
    setSeasonData(assertRpcResult<SeasonComparisonRow[]>(data, 'get_season_comparison'));
    setSeasonFailed(false);
    setLoading(false);
  }, [seasonA, seasonB, toast]);

  const loadLastEmailed = useCallback(async () => {
    const seq = ++lastEmailedLoadSeq.current;
    try {
      const sent = await fetchLastStatementEmailedAt();
      // A newer read (after a batch email) started while this one loaded.
      if (seq !== lastEmailedLoadSeq.current) return;
      setLastEmailedAt(sent);
      setLastEmailedFailed(false);
    } catch (err) {
      if (seq !== lastEmailedLoadSeq.current) return;
      Sentry.captureException(err, { tags: { source: 'fetch', page: 'ar_aging', action: 'load_last_statement_emailed' } });
      setLastEmailedAt(null);
      setLastEmailedFailed(true);
    }
  }, []);

  useEffect(() => {
    if (tab === 'aging') void loadLastEmailed();
  }, [tab, loadLastEmailed]);

  // Batch print and email act only on customers the table is showing right now. Select All
  // picks the rows the search leaves on screen. A ticked customer the search hides keeps its
  // tick (Taha's rule) but is never printed, emailed or counted until the search shows it again.
  const visibleAgingRows = applyTableSearchSort(agingData, AGING_SEARCH_KEYS, agingSearch, null, 'asc');
  const searchHidesRows = visibleAgingRows.length !== agingData.length;
  const selectedVisibleIds = visibleAgingRows.filter((r) => selectedCustomers.has(r.customer_id)).map((r) => r.customer_id);
  const emailRecipientIds = emailRetry?.recipients ?? selectedVisibleIds;
  const allVisibleSelected = visibleAgingRows.length > 0 && selectedVisibleIds.length === visibleAgingRows.length;
  const hiddenTickedCount = agingData.filter((r) => selectedCustomers.has(r.customer_id)).length - selectedVisibleIds.length;

  useEffect(() => {
    if (tab === 'aging') fetchAging();
    if (tab === 'season') fetchSeasonComparison();
  }, [tab, asOfDate, seasonA, seasonB, fetchAging, fetchSeasonComparison]);

  const fetchStatement = async () => {
    if (!selectedCustomer) {
      toast('error', 'Select a customer first');
      return;
    }
    const seq = ++statementLoadSeq.current;
    setLoading(true);
    setStmtCustomerName(selectedCustomerName || 'Customer');

    // Every row, page by page (src/lib/customerStatement.ts).
    const { data, error } = await fetchCustomerStatement(selectedCustomer, stmtStart, stmtEnd);
    if (seq !== statementLoadSeq.current) return;
    if (error || !data) {
      Sentry.captureException(error ?? new Error('get_customer_statement returned no data'), { tags: { source: 'fetch', page: 'ar_aging' } });
      toast('error', 'Failed to load customer statement');
      // Never leave the previous customer's statement under this one's name.
      setStatementData([]);
      setStmtLoadedKey(null);
      setStmtFailedKey(statementKey(selectedCustomer, stmtStart, stmtEnd));
      setLoading(false);
      return;
    }
    setStatementData(data);
    setStmtLoadedKey(statementKey(selectedCustomer, stmtStart, stmtEnd));
    setStmtFailedKey(null);
    setTab('statement');
    setLoading(false);
  };

  // Totals for aging, in cents
  const agingTotals = agingData.reduce(
    (acc, r) => ({
      current: acc.current + agingCents(r.current_amount),
      d30: acc.d30 + agingCents(r.days_30),
      d60: acc.d60 + agingCents(r.days_60),
      d90: acc.d90 + agingCents(r.days_90),
      over90: acc.over90 + agingCents(r.over_90),
      total: acc.total + agingCents(r.total_outstanding),
    }),
    { current: 0, d30: 0, d60: 0, d90: 0, over90: 0, total: 0 }
  );

  // A failed or unfinished read says so: it must never read as "never emailed".
  const lastEmailedCell = (customerId: string) => {
    if (lastEmailedFailed) return <span className="text-amber-700" title="The email log could not be read. Reload the page to try again.">Could not load</span>;
    if (!lastEmailedAt) return <span className="text-secondary">…</span>;
    const sentAt = lastEmailedAt.get(customerId);
    return sentAt
      ? <span className="whitespace-nowrap">{formatStatementEmailedDate(sentAt)}</span>
      : <span className="text-secondary">None on record</span>;
  };

  const unavailableItem = (r: ARAgingRow) => (
    <li key={r.customer_id}>
      <span className="font-medium">{r.farm_name}</span>
      {' — '}
      {unavailableReasonText(r.unavailable_reason)}
    </li>
  );

  const agingColumns: Column<ARAgingPricedRow>[] = [
    {
      key: 'customer_id' as keyof ARAgingPricedRow,
      header: '',
      className: 'w-10',
      render: (r) => (
        <input
          type="checkbox"
          checked={selectedCustomers.has(r.customer_id)}
          aria-label={`Select ${r.farm_name}`}
          onChange={(e) => {
            e.stopPropagation();
            toggleCustomerSelect(r.customer_id);
          }}
          onClick={(e) => e.stopPropagation()}
          className="w-4 h-4 rounded border-gray-300 text-crx-green focus:ring-crx-green"
        />
      ),
    },
    {
      key: 'farm_name',
      header: 'Customer',
      sortable: true,
      render: (r) => (
        <button
          className="font-medium text-crx-green hover:underline text-left"
          onClick={(e) => {
            e.stopPropagation();
            fetchStatementForCustomer(r.customer_id, r.farm_name);
          }}
        >
          {r.farm_name}
        </button>
      ),
    },
    {
      key: 'current_amount',
      header: AR_AGING_LABELS.current,
      sortable: true,
      render: (r) => <span className="font-mono">{fmt(r.current_amount)}</span>,
    },
    {
      key: 'days_30',
      header: AR_AGING_LABELS.days30,
      sortable: true,
      render: (r) => (
        <span className={`font-mono ${r.days_30 > 0 ? 'text-yellow-600' : ''}`}>
          {fmt(r.days_30)}
        </span>
      ),
    },
    {
      key: 'days_60',
      header: AR_AGING_LABELS.days60,
      sortable: true,
      render: (r) => (
        <span className={`font-mono ${r.days_60 > 0 ? 'text-orange-600' : ''}`}>
          {fmt(r.days_60)}
        </span>
      ),
    },
    {
      key: 'days_90',
      header: AR_AGING_LABELS.days90,
      sortable: true,
      render: (r) => (
        <span className={`font-mono ${r.days_90 > 0 ? 'text-red-500' : ''}`}>
          {fmt(r.days_90)}
        </span>
      ),
    },
    {
      key: 'over_90',
      header: AR_AGING_LABELS.over120,
      sortable: true,
      render: (r) => (
        <span className={`font-mono ${r.over_90 > 0 ? 'text-red-700 font-semibold' : ''}`}>
          {fmt(r.over_90)}
        </span>
      ),
    },
    {
      key: 'total_outstanding',
      header: 'Total Outstanding',
      sortable: true,
      render: (r) => <span className="font-mono font-semibold">{fmt(r.total_outstanding)}</span>,
    },
    {
      key: 'prepay_balance_cents',
      header: 'Prepay on file',
      sortable: true,
      render: (r) => {
        const prepayBalance = r.prepay_balance_cents ?? 0;
        return prepayBalance > 0
          ? <span className="font-mono text-crx-green">{fmtCents(prepayBalance)}</span>
          : <span className="text-secondary">—</span>;
      },
    },
    {
      key: 'open_credit_cents',
      header: 'Credit on file',
      sortable: true,
      render: (r) => {
        const openCredit = r.open_credit_cents ?? 0;
        return openCredit > 0
          ? <span className="font-mono text-amber-600" title="Unapplied credit memo balance - apply it to an invoice before dunning or charging interest">{fmtCents(openCredit)}</span>
          : <span className="text-secondary">—</span>;
      },
    },
    {
      key: 'last_statement_emailed',
      header: 'Last emailed',
      render: (r) => lastEmailedCell(r.customer_id),
    },
    {
      key: 'invoice_count' as keyof ARAgingPricedRow,
      header: '',
      render: (r) => (
        <button
          className="text-crx-green hover:text-crx-green/70 p-1"
          title="Print Statement"
          onClick={(e) => {
            e.stopPropagation();
            openStatementDialog(r.customer_id, r.farm_name, asOfDate);
          }}
        >
          <Printer className="w-4 h-4" />
        </button>
      ),
    },
  ];

  const stmtColumns: Column<CustomerStatementRow>[] = [
    {
      key: 'transaction_date',
      header: 'Date',
      render: (r) => parseLocalDate(r.transaction_date).toLocaleDateString(),
    },
    {
      key: 'transaction_type',
      header: 'Type',
      render: (r) => (
        <Badge
          variant={
            r.transaction_type === 'invoice'
              ? 'default'
              : r.transaction_type === 'payment'
                ? 'success'
                : 'info'
          }
        >
          {r.transaction_type}
        </Badge>
      ),
    },
    { key: 'reference_number', header: 'Ref #', render: (r) => r.reference_number || '-' },
    { key: 'description', header: 'Description' },
    {
      key: 'amount_cents',
      header: 'Amount',
      render: (r) => (
        <span className={`font-mono ${r.amount_cents < 0 ? 'text-crx-green' : 'text-nav-dark'}`}>
          {r.amount_cents < 0 ? '(' + fmtCents(Math.abs(r.amount_cents)) + ')' : fmtCents(r.amount_cents)}
        </span>
      ),
    },
    {
      key: 'running_balance',
      header: 'Balance',
      render: (r) => <span className="font-mono font-semibold">{fmtCents(r.running_balance)}</span>,
    },
  ];

  const seasonColumns: Column<SeasonComparisonRow>[] = [
    { key: 'metric', header: 'Metric', render: (r) => <span className="font-medium">{r.metric}</span> },
    {
      key: 'season_a_val',
      header: `Season ${seasonA}`,
      render: (r) => (
        <span className="font-mono">
          {r.metric === 'Revenue' || r.metric === 'Profit' ? fmt(r.season_a_val) : r.season_a_val.toLocaleString()}
        </span>
      ),
    },
    {
      key: 'season_b_val',
      header: `Season ${seasonB}`,
      render: (r) => (
        <span className="font-mono">
          {r.metric === 'Revenue' || r.metric === 'Profit' ? fmt(r.season_b_val) : r.season_b_val.toLocaleString()}
        </span>
      ),
    },
    {
      key: 'change_pct',
      header: 'Change',
      render: (r) =>
        r.change_pct !== null ? (
          <span className={`flex items-center gap-1 font-semibold ${r.change_pct >= 0 ? 'text-crx-green' : 'text-red-600'}`}>
            {r.change_pct >= 0 ? <TrendingUp className="w-4 h-4" /> : <TrendingDown className="w-4 h-4" />}
            {r.change_pct >= 0 ? '+' : ''}{r.change_pct}%
          </span>
        ) : (
          <span className="text-secondary">N/A</span>
        ),
    },
  ];

  const fetchStatementForCustomer = async (custId: string, custName: string) => {
    const seq = ++statementLoadSeq.current;
    setLoading(true);
    setStmtCustomerName(custName);
    setCustomer({ id: custId, farm_name: custName });
    // Every row, page by page (src/lib/customerStatement.ts).
    const { data, error } = await fetchCustomerStatement(custId, stmtStart, stmtEnd);
    if (seq !== statementLoadSeq.current) return;
    if (error || !data) {
      Sentry.captureException(error ?? new Error('get_customer_statement returned no data'), { tags: { source: 'fetch', page: 'ar_aging' } });
      toast('error', 'Failed to load statement');
      // Never leave the previous customer's statement under this one's name.
      setStatementData([]);
      setStmtLoadedKey(null);
      setStmtFailedKey(statementKey(custId, stmtStart, stmtEnd));
      // Open the statement tab anyway, where the failure is shown with Try again.
      setTab('statement');
      setLoading(false);
      return;
    }
    setStatementData(data);
    setStmtLoadedKey(statementKey(custId, stmtStart, stmtEnd));
    setStmtFailedKey(null);
    setTab('statement');
    setLoading(false);
  };

  const handleFinanceChargeSuccess = () => {
    fetchAging();
  };

  const openStatementDialog = (custId: string, custName: string, defaultDate: string) => {
    setPrintCustomerId(custId);
    setPrintCustomerName(custName);
    setPrintDefaultDate(defaultDate);
    setShowStatementDialog(true);
  };

  const handlePrintStatement = async (options: StatementOptions) => {
    if (!printCustomerId) return;
    setShowStatementDialog(false);
    await runCriticalAction({
      action: async () => {
        const { data, error } = await supabase.rpc('get_detailed_statement_data', {
          p_customer_id: printCustomerId,
          p_as_of_date: options.as_of_date,
          p_mode: options.mode,
        });
        if (error) throw error;

        const stmtData = assertRpcResult<DetailedStatementData>(data, 'get_detailed_statement_data');
        // The payload must be this customer, date and mode before "nothing to print" is believed.
        if (stmtData) getStatementAccountPosition(stmtData, { customerId: printCustomerId, asOfDate: options.as_of_date, mode: options.mode });
        // No open invoice, no document (a customer with only prepayment gets no statement).
        if (!stmtData || !stmtData.transactions || stmtData.transactions.length === 0) {
          toast('info', `No outstanding balance for ${printCustomerName}`);
          return;
        }

        await downloadStatementPdf(stmtData, options);
      },
      toast,
      successMessage: `Statement downloaded for ${printCustomerName}`,
      setLoading: setPrintingStatement,
      sentryTag: 'print_statement',
    });
  };

  // Batch statement selection helpers
  const toggleCustomerSelect = (id: string) => {
    setSelectedCustomers((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAllCustomers = () => {
    // Only the shown rows change: ticks the search hides are left as they are.
    const shown = visibleAgingRows.map((r) => r.customer_id);
    setSelectedCustomers((prev) => {
      const next = new Set(prev);
      for (const id of shown) {
        if (allVisibleSelected) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  };

  const handleBatchStatements = async (options: StatementOptions) => {
    setShowBatchStatementDialog(false);
    await runCriticalAction({
      action: async () => {
        const stmtDataList: DetailedStatementData[] = [];
        for (const custId of selectedVisibleIds) {
          const { data, error } = await supabase.rpc('get_detailed_statement_data', {
            p_customer_id: custId,
            p_as_of_date: options.as_of_date,
            p_mode: options.mode,
          });
          if (error) {
            Sentry.captureException(error, { tags: { source: 'batch_statement', customer_id: custId } });
            // A partial PDF batch can look complete to the operator. Abort the
            // whole download when any selected statement cannot be trusted.
            throw error;
          }
          const stmtData = assertRpcResult<DetailedStatementData>(data, 'get_detailed_statement_data');
          // Validate before any PDF downloads, empty ones too (a wrong customer, date or mode must not be skipped
          // as "nothing to print"): one untrustworthy statement aborts the whole batch.
          if (!stmtData) throw new Error('A selected statement came back empty, so nothing was downloaded.');
          getStatementAccountPosition(stmtData, { customerId: custId, asOfDate: options.as_of_date, mode: options.mode });
          if (stmtData.transactions?.length) stmtDataList.push(stmtData);
        }

        if (stmtDataList.length === 0) {
          toast('info', 'No customers had outstanding balances for statements');
          return;
        }

        await downloadBatchStatements(stmtDataList, options);
      },
      toast,
      successMessage: 'Downloaded batch statement(s)',
      setLoading: setBatchPrinting,
      sentryTag: 'batch_print_statements',
    });
  };

  // === A5: Send AR Reminders to all overdue customers ===
  // The prepayment hold reads the Aging figures for the date on screen, so reminders only run for today.
  const remindersAllowedForDate = asOfDate === todayInBusinessTz();
  const handleSendARReminders = async () => {
    if (!profile) return;
    setShowARReminderConfirm(false);
    if (!remindersAllowedForDate) {
      toast('error', REMINDER_DATE_REASON);
      return;
    }
    await runCriticalAction({
      action: async () => {
        const { data, error } = await supabase.rpc('get_ar_reminder_candidates');
        if (error) throw error;

        type ARReminderInvoice = { invoice_number: string; balance_cents: number; days_past_due: number };
        type ARReminderCandidate = {
          customer_id: string;
          farm_name: string;
          email: string;
          // get_ar_reminder_candidates returns total_balance in DOLLARS (SUM(...)/100.0),
          // NOT a *_cents value. The UI sums the per-invoice balance_cents below for a
          // cents-consistent total instead of reading this field directly.
          total_balance: number;
          max_days_past_due: number;
          open_credit_cents: number;
          prepay_balance_cents: number;
          invoices: ARReminderInvoice[];
        };
        const candidates = assertRpcResult<ARReminderCandidate[]>(data, 'get_ar_reminder_candidates');

        if (candidates.length === 0) {
          toast('info', 'No customers are overdue past the AR reminder threshold');
          return;
        }

        let sent = 0;
        let skipped = 0;
        let failed = 0;
        let unconfirmed = 0;
        let heldForCredit = 0;

        for (const cust of candidates) {
          const reminderLevel = cust.max_days_past_due >= 90 ? 90 : cust.max_days_past_due >= 60 ? 60 : 30;

          // codex-driven hunt cycle 3: the RPC returns total_balance in dollars, but
          // the email rendered fmtCents(custTotalCents) — a field that does
          // not exist — so the outstanding total showed as $NaN. Sum the per-invoice
          // balance_cents (all > 0; the RPC filters balance_cents > 0) for a correct,
          // cents-consistent total.
          const custTotalCents = cust.invoices.reduce((sum, inv) => sum + inv.balance_cents, 0);

          // Option B (Mason, 2026-07-11; prepayment added 2026-12-13): never dun an account whose unapplied
          // credit memos plus available prepayment fully cover the overdue total — hold it so the office applies
          // the credit instead of emailing a past-due notice. Partial cover still reminds for the full amount.
          // The prepayment is the customer's CURRENT balance returned by the reminder RPC itself (not the page's
          // Aging load, which can be stale).
          if (reminderCoveredByCredit(custTotalCents, cust.open_credit_cents ?? 0, cust.prepay_balance_cents ?? 0)) {
            heldForCredit++;
            continue;
          }

          // Check dedup — skip if already sent today at this level
          const { data: existing } = await supabase
            .from('ar_reminder_tracking')
            .select('id')
            .eq('customer_id', cust.customer_id)
            .eq('reminder_level', reminderLevel)
            .eq('sent_date', localToday())
            .maybeSingle();

          if (existing) {
            skipped++;
            continue;
          }

          const invoiceRows = cust.invoices
            .map((inv) => `<tr>
              <td style="padding:6px 12px;border:1px solid #e2e8f0;font-size:13px;">${inv.invoice_number}</td>
              <td style="padding:6px 12px;border:1px solid #e2e8f0;font-size:13px;text-align:right;">${fmtCents(inv.balance_cents)}</td>
              <td style="padding:6px 12px;border:1px solid #e2e8f0;font-size:13px;text-align:right;">${inv.days_past_due} days</td>
            </tr>`)
            .join('');

          const urgencyColor = reminderLevel >= 90 ? '#dc2626' : reminderLevel >= 60 ? '#d97706' : '#2563eb';
          const urgencyLabel = reminderLevel >= 90 ? 'URGENT' : reminderLevel >= 60 ? 'Past Due' : 'Reminder';

          const html = buildEmailHtml(`
            <h2 style="color:#1e293b;margin:0 0 12px;">Account ${urgencyLabel}</h2>
            <p style="color:#475569;font-size:14px;line-height:1.6;">
              Dear ${escapeHtml(cust.farm_name)},
            </p>
            <p style="color:#475569;font-size:14px;line-height:1.6;">
              Our records show an outstanding balance of
              <strong style="color:${urgencyColor};">${fmtCents(custTotalCents)}</strong>
              on your account. Please see the details below:
            </p>
            <table style="width:100%;border-collapse:collapse;margin:16px 0;">
              <tr style="background:#f8fafc;">
                <th style="padding:6px 12px;border:1px solid #e2e8f0;font-size:12px;text-align:left;color:#64748b;">Invoice</th>
                <th style="padding:6px 12px;border:1px solid #e2e8f0;font-size:12px;text-align:right;color:#64748b;">Balance</th>
                <th style="padding:6px 12px;border:1px solid #e2e8f0;font-size:12px;text-align:right;color:#64748b;">Days Past Due</th>
              </tr>
              ${invoiceRows}
              <tr style="background:#f8fafc;">
                <td style="padding:8px 12px;border:1px solid #e2e8f0;font-size:13px;font-weight:700;">Total</td>
                <td style="padding:8px 12px;border:1px solid #e2e8f0;font-size:13px;font-weight:700;text-align:right;color:${urgencyColor};">${fmtCents(custTotalCents)}</td>
                <td style="padding:8px 12px;border:1px solid #e2e8f0;font-size:13px;"></td>
              </tr>
            </table>
            <p style="color:#475569;font-size:14px;line-height:1.6;">
              Please remit payment at your earliest convenience. If you have already sent payment,
              please disregard this notice.
            </p>
            <p style="color:#475569;font-size:14px;line-height:1.6;">
              Questions? Contact us at 618-843-0413 or reply to this email.
            </p>
          `);

          try {
            const emailResult = await sendEmail({
              to: cust.email,
              subject: `${urgencyLabel}: Outstanding Balance — Crop RX Solutions`,
              html,
              email_type: 'ar_reminder',
              customer_id: cust.customer_id,
              idempotency_key: `ar-reminder-${cust.customer_id}-${reminderLevel}-${localToday()}`,
            });

            if (emailResult.success) {
              // The edge function dedupes via idempotency key — a replay means no
              // new email went out, so count it as skipped, not sent (but still
              // backfill the tracking row below so the pre-check works next run).
              if (emailResult.deduplicated) {
                skipped++;
              } else {
                // A genuine send happened — count it even if dedup tracking fails below.
                sent++;
              }
              // Track in ar_reminder_tracking for dedup. A tracking failure must NOT
              // recount the customer as skipped/failed (the email went out) — but it
              // does mean tomorrow's run may re-send, so capture it loudly.
              try {
                const trackResult = await supabase.from('ar_reminder_tracking').insert({
                  customer_id: cust.customer_id,
                  reminder_level: reminderLevel,
                  sent_date: localToday(),
                  email_log_id: emailResult.email_log_id || null,
                }).select();
                checkMutationResult(trackResult, 'Insert AR reminder tracking');
              } catch (trackErr) {
                Sentry.captureException(trackErr, { tags: { source: 'mutation', action: 'ar_reminder_tracking_insert' } });
              }
            } else {
              failed++;
              Sentry.captureMessage(`AR reminder send returned failure for customer ${cust.customer_id}`, { level: 'error', tags: { action: 'send_ar_reminders' } });
            }
          } catch (sendErr) {
            // Unconfirmed may have reached the customer: never report it as failed.
            if (sendErr instanceof EmailUnconfirmedError) unconfirmed++;
            // A real send failure is NOT a dedup skip — count and report it distinctly.
            else failed++;
            Sentry.captureException(sendErr, { tags: { action: 'send_ar_reminders' } });
          }
        }

        logActivity({ event: 'ar_reminders_sent', description: `Sent ${sent} AR reminder(s) to overdue customers (${skipped} skipped/deduped, ${failed} failed, ${unconfirmed} not confirmed, ${heldForCredit} held: credit or prepayment on file covers balance)`, performedBy: profile.id, entityType: 'system' });
        const heldNote = heldForCredit > 0 ? `, ${heldForCredit} held (credit or prepayment on file covers balance — apply it)` : '';
        const problems = sendProblemsNote(failed, unconfirmed);
        if (problems) {
          toast('error', `Sent ${sent} AR reminder(s)${problems}${skipped > 0 ? `, ${skipped} skipped (already sent today)` : ''}${heldNote}`);
        } else {
          toast('success', `Sent ${sent} AR reminder(s)${skipped > 0 ? `, ${skipped} skipped (already sent today)` : ''}${heldNote}`);
        }
      },
      toast,
      setLoading: setSendingReminders,
      sentryTag: 'send_ar_reminders',
    });
  };

  // === A6: Email batch statements to selected customers ===
  // After a "Send again" run: keep the id and freeze, with the date, only the customers whose email is not confirmed
  // delivered; once none are left the resend ends.
  const settleResend = (unresolved: string[], names: Map<string, string>, date: string) => {
    setEmailRetry(unresolved.length > 0 ? { recipients: unresolved, names: unresolved.map((id) => names.get(id) ?? 'a customer'), date } : null);
    if (unresolved.length === 0) setEmailResendId(null);
  };
  const handleEmailBatchStatements = async (options: StatementOptions, resendId: string | null = null, recipientIds: string[] = selectedVisibleIds) => {
    setShowBatchStatementDialog(false);
    // A retry of a "Send again" whose earlier emails to these customers are not confirmed delivered.
    const isRetry = resendId !== null && emailRetry !== null;
    await runCriticalAction({
      action: async () => {
        let sent = 0;
        const sendProblems = { failed: 0, unconfirmed: 0 };
        let statementsDeduped = 0;

        const farmNames = new Map(agingData.map((r) => [r.customer_id, r.farm_name]));
        let batch: Awaited<ReturnType<typeof prepareStatementBatch>>;
        try {
          batch = await prepareStatementBatch(recipientIds, options, farmNames, isRetry);
        } catch (prepareErr) {
          if (!(prepareErr instanceof StatementNotPreparedError)) throw prepareErr;
          // Shown on screen only; its cause already went to Sentry under the customer id.
          toast('error', sanitizeError(prepareErr));
          throw new CriticalActionHandledError('statement not prepared');
        }
        const { queue: statementQueue, noEmail } = batch;
        const retrySkipped = batch.retrySkipped.length;
        // Customers whose email under this resend id is not confirmed delivered: they stay in the retry.
        const unresolved = [...batch.retrySkipped];

        for (const { custId, stmtData, base64, html } of statementQueue) {
          const custEmail = stmtData.customer.email as string;

          try {
            const emailResult = await sendEmail({
              to: custEmail,
              subject: `Statement of Account — Crop RX Solutions`,
              html,
              email_type: 'statement',
              customer_id: custId,
              // Deterministic key (no Date.now()) so a retried "email all" batch dedupes per
              // (customer, statement date) instead of double-sending. "-v2" marks the statement format that
              // nets prepayment; a deliberate "send again" press adds its own random id.
              idempotency_key: `statement-email-${custId}-${options.as_of_date}-v2${resendId ? `-r${resendId}` : ''}`,
              attachments: [{
                filename: `Statement-${stmtData.customer.farm_name.replace(/[^a-zA-Z0-9]/g, '_')}-${options.as_of_date}.pdf`,
                content: base64,
              }],
            });
            if (emailResult.success) {
              // Idempotency replay = no new email — don't inflate the sent count.
              if (emailResult.deduplicated) {
                statementsDeduped++;
              } else {
                sent++;
              }
            } else {
              sendProblems.failed++;
              unresolved.push(custId);
              Sentry.captureMessage(`Statement email send returned failure for customer ${custId}`, { level: 'error', tags: { action: 'email_batch_statements' } });
            }
          } catch (sendErr) {
            // A failed statement email must be counted and reported — a customer
            // who never received their statement was previously undetectable.
            sendProblems[sendErrorKind(sendErr)]++;
            unresolved.push(custId);
            Sentry.captureException(sendErr, { tags: { action: 'email_batch_statements', customer_id: custId } });
          }
        }

        if (profile) {
          logActivity({ event: 'batch_statements_emailed', description: `Emailed ${sent} statement(s)${resendId ? ' (send again)' : ''}${statementsDeduped > 0 ? ` (${statementsDeduped} already sent — deduped)` : ''}${noEmail > 0 ? ` (${noEmail} had no email)` : ''}${sendProblemsNote(sendProblems.failed, sendProblems.unconfirmed)}`, performedBy: profile.id, entityType: 'system' });
        }
        const stmtProblems = sendProblemsNote(sendProblems.failed, sendProblems.unconfirmed)
          + (retrySkipped > 0
            ? ` — ${retrySkipped} from the earlier send now have nothing to send or no email on file, and the earlier email may have reached them: check the email log`
            : '');
        if (stmtProblems) {
          toast('error', `Emailed ${sent} statement(s)${stmtProblems}${statementsDeduped > 0 ? `, ${statementsDeduped} already sent` : ''}${noEmail > 0 ? `, ${noEmail} had no email on file` : ''}`);
        } else {
          toast('success', `Emailed ${sent} statement(s)${statementsDeduped > 0 ? ` — ${statementsDeduped} already sent (deduped)` : ''}${noEmail > 0 ? ` — ${noEmail} customer(s) had no email on file` : ''}`);
        }
        // A clean run ends this "send again"; a partial one keeps its id so "Retry the same send" cannot double-send.
        if (resendId) settleResend(unresolved, farmNames, options.as_of_date);
      },
      toast,
      setLoading: setEmailingStatements,
      sentryTag: 'email_batch_statements',
    });
    // The Last emailed column shows the sends that just went out.
    void loadLastEmailed();
  };

  const seasonOptions = Array.from({ length: 5 }, (_, i) => currentSeason - i);

  if (loading) {
    return (
      <div className="p-6 space-y-6">
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
          <SkeletonCard />
          <SkeletonCard />
          <SkeletonCard />
          <SkeletonCard />
        </div>
        <SkeletonTable rows={8} />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-xl font-semibold font-heading text-nav-dark">AR Aging & Statements</h2>
        <div className="flex gap-2">
          {selectedVisibleIds.length > 0 && (
            <>
              <Button
                variant="secondary"
                size="sm"
                icon={<FileStack className="w-4 h-4" />}
                onClick={() => setShowBatchStatementDialog(true)}
                loading={batchPrinting}
              >
                Batch Print ({selectedVisibleIds.length})
              </Button>
              <Button
                variant="secondary"
                size="sm"
                icon={<Mail className="w-4 h-4" />}
                onClick={() => setEmailConfirm('email')}
                loading={emailingStatements}
              >
                Email {statementCount(selectedVisibleIds.length)}
              </Button>
            </>
          )}
          {/* A pending retry stays reachable whatever the search, ticks or date now show. */}
          {(selectedVisibleIds.length > 0 || emailRetry) && (
            <Button
              variant="secondary"
              size="sm"
              icon={<RefreshCw className="w-4 h-4" />}
              onClick={() => {
                setEmailResendId((current) => current ?? crypto.randomUUID());
                setEmailConfirm('resend');
              }}
              loading={emailingStatements}
            >
              {emailRetry ? 'Retry the same send' : 'Send again'} ({emailRecipientIds.length})
            </Button>
          )}
          {profile?.role === 'admin' && (
            <>
              <Button
                variant="secondary"
                size="sm"
                icon={<Send className="w-4 h-4" />}
                onClick={() => setShowARReminderConfirm(true)}
                disabled={agingFailed || loading || !remindersAllowedForDate}
                title={remindersAllowedForDate ? undefined : REMINDER_DATE_REASON}
                loading={sendingReminders}
              >
                Send AR Reminders
              </Button>
              <Button
                variant="secondary"
                size="sm"
                icon={<Zap className="w-4 h-4" />}
                onClick={() => setShowFinanceChargePreview(true)}
              >
                Preview Finance Charges
              </Button>
            </>
          )}
        </div>
      </div>

      {/* Tabs */}
      <div className="flex gap-1 bg-gray-100 p-1 rounded-lg w-fit">
        {[
          { key: 'aging' as TabKey, label: 'AR Aging' },
          { key: 'statement' as TabKey, label: 'Customer Statement' },
          // Season Comparison has a Profit row: admins only (cost and margin are admin-only; Office sees billed amounts).
          ...(profile?.role === 'admin' ? [{ key: 'season' as TabKey, label: 'Season Comparison' }] : []),
        ].map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={`px-4 py-2 text-sm font-medium rounded-md transition-colors ${
              tab === t.key
                ? 'bg-white text-nav-dark shadow-sm'
                : 'text-secondary hover:text-nav-dark'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* ========== AR AGING TAB ========== */}
      {tab === 'aging' && (
        <>
          {/* Controls */}
          <Card>
            <div className="flex items-end gap-4">
              <div>
                <label className="block text-xs font-medium text-secondary mb-1">As of Date</label>
                <input
                  type="date"
                  value={asOfDate}
                  disabled={emailingStatements}
                  // The resend id is kept across a date change: the email key includes the date, and a half-finished send must retry with the same id.
                  onChange={(e) => setAsOfDate(e.target.value)}
                  className="px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                />
              </div>
              <Button variant="secondary" size="sm" onClick={fetchAging}>
                Refresh
              </Button>
              {visibleAgingRows.length > 0 && (
                <button
                  onClick={toggleAllCustomers}
                  className="text-xs text-crx-green hover:underline ml-2"
                >
                  {/* With a search typed, say that only the customers it shows are picked or cleared. */}
                  {allVisibleSelected
                    ? (searchHidesRows ? `Deselect ${visibleAgingRows.length} Shown` : 'Deselect All')
                    : searchHidesRows ? `Select All ${visibleAgingRows.length} Shown` : 'Select All'}
                </button>
              )}
              {hiddenTickedCount > 0 && (
                <span className="text-xs text-secondary">{hiddenTickedCount} more ticked, hidden by your search</span>
              )}
              <div className="ml-auto">
                <Button
                  variant="secondary"
                  size="sm"
                  // A failed or unfinished load must not export as if it were the whole list.
                  disabled={agingFailed || loading}
                  onClick={() =>
                    exportToCSV(
                      // Customers that cannot be shown as of this date stay in the file, with blank amounts.
                      [...agingData, ...agingUnavailable] as unknown as Record<string, unknown>[],
                      [
                        { key: 'farm_name', header: 'Customer' },
                        { key: 'current_amount', header: AR_AGING_LABELS.current, format: formatProductMoneyCSV },
                        { key: 'days_30', header: csvHeader(AR_AGING_LABELS.days30), format: formatProductMoneyCSV },
                        { key: 'days_60', header: csvHeader(AR_AGING_LABELS.days60), format: formatProductMoneyCSV },
                        { key: 'days_90', header: csvHeader(AR_AGING_LABELS.days90), format: formatProductMoneyCSV },
                        { key: 'over_90', header: AR_AGING_LABELS.over120, format: formatProductMoneyCSV },
                        { key: 'total_outstanding', header: 'Total', format: formatProductMoneyCSV },
                        {
                          key: 'unavailable_reason',
                          header: 'Note',
                          format: (v) => (v ? `Cannot be shown as of this date: ${unavailableReasonText(String(v))}` : ''),
                        },
                      ],
                      'ar_aging_report'
                    )
                  }
                >
                  Export CSV
                </Button>
              </div>
            </div>
          </Card>

          {/* A failed load shows no totals or table: zeros would read as "nothing owed". */}
          {agingFailed ? (
            <Card>
              <LoadFailedState title="AR aging could not be loaded" onRetry={() => { void fetchAging(); }} />
            </Card>
          ) : (
          <>
          {agingUnavailable.length > 0 && (
            <div role="alert" className="flex gap-3 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
              <AlertTriangle className="h-5 w-5 shrink-0 text-amber-600" aria-hidden="true" />
              <div>
                <p className="font-semibold">
                  {agingUnavailable.length === 1 ? '1 customer cannot' : `${agingUnavailable.length} customers cannot`} be shown as of this date
                </p>
                <p className="mt-0.5">Their balance on this date can't be rebuilt exactly, so it is not guessed. They are left out of every total below.</p>
                <ul className="mt-2 list-disc pl-5 space-y-0.5">
                  {agingUnavailable.slice(0, 10).map(unavailableItem)}
                </ul>
                {/* A date far back can flag most customers: the first ten, then the rest on request. */}
                {agingUnavailable.length > 10 && (
                  <details className="mt-1">
                    <summary className="cursor-pointer font-medium">Show all {agingUnavailable.length}</summary>
                    <ul className="mt-1 list-disc pl-5 space-y-0.5">{agingUnavailable.slice(10).map(unavailableItem)}</ul>
                  </details>
                )}
              </div>
            </div>
          )}

          {/* Summary Cards */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <Card>
              <p className="text-xs text-secondary mb-1">Total Outstanding</p>
              <p className="text-xl font-semibold font-heading text-red-600">{fmtCents(agingTotals.total)}</p>
              {agingUnavailable.length > 0 && (
                <p className="text-xs text-amber-700 mt-1">Excludes {agingUnavailable.length} customer{agingUnavailable.length === 1 ? '' : 's'} not shown</p>
              )}
            </Card>
            <Card>
              <p className="text-xs text-secondary mb-1">{AR_AGING_LABELS.current}</p>
              <p className="text-xl font-semibold font-heading text-nav-dark">{fmtCents(agingTotals.current)}</p>
            </Card>
            <Card>
              <p className="text-xs text-secondary mb-1">{AR_AGING_LABELS.days30to89}</p>
              <p className="text-xl font-semibold font-heading text-orange-600">
                {fmtCents(agingTotals.d30 + agingTotals.d60)}
              </p>
            </Card>
            <Card>
              <p className="text-xs text-secondary mb-1">{AR_AGING_LABELS.days90plus}</p>
              <p className="text-xl font-semibold font-heading text-red-700">
                {fmtCents(agingTotals.d90 + agingTotals.over90)}
              </p>
            </Card>
          </div>

          {/* Aging Table */}
          <Card padding={false}>
            <div className="p-5">
              <DataTable<ARAgingPricedRow>
                columns={agingColumns}
                data={agingData}
                loading={loading}
                searchable
                searchPlaceholder="Search customers..."
                searchKeys={AGING_SEARCH_KEYS}
                searchValue={agingSearch}
                onSearchChange={setAgingSearch}
                emptyTitle={agingUnavailable.length > 0 ? 'No balances can be shown for this date' : 'No outstanding receivables'}
                emptyDescription={agingUnavailable.length > 0
                  ? 'Every customer with a balance on this date is listed above as one that cannot be shown.'
                  : 'All customer balances are current.'}
              />
            </div>
          </Card>

          {/* Totals footer row */}
          {agingData.length > 0 && (
            <Card>
              <div className="grid grid-cols-7 gap-2 text-sm">
                <span className="font-semibold">
                  Totals
                  {agingUnavailable.length > 0 && (
                    <span className="block text-xs font-normal text-amber-700">excl. {agingUnavailable.length} not shown</span>
                  )}
                </span>
                <span className="font-mono font-semibold">{fmtCents(agingTotals.current)}</span>
                <span className="font-mono font-semibold text-yellow-600">{fmtCents(agingTotals.d30)}</span>
                <span className="font-mono font-semibold text-orange-600">{fmtCents(agingTotals.d60)}</span>
                <span className="font-mono font-semibold text-red-500">{fmtCents(agingTotals.d90)}</span>
                <span className="font-mono font-semibold text-red-700">{fmtCents(agingTotals.over90)}</span>
                <span className="font-mono font-semibold">{fmtCents(agingTotals.total)}</span>
              </div>
            </Card>
          )}
          </>
          )}
        </>
      )}

      {/* ========== CUSTOMER STATEMENT TAB ========== */}
      {tab === 'statement' && (
        <>
          <Card>
            <div className="flex flex-wrap items-end gap-4">
              {statementData.length > 0 && (
                <button
                  onClick={() => {
                    setStatementData([]);
                    setStmtLoadedKey(null);
                    setTab('aging');
                  }}
                  className="flex items-center gap-1 text-sm text-crx-green hover:underline"
                >
                  <ArrowLeft className="w-4 h-4" /> Back to Aging
                </button>
              )}
              <div>
                <label htmlFor="ar-statement-customer" className="block text-xs font-medium text-secondary mb-1">Customer</label>
                <CustomerSearchPicker
                  id="ar-statement-customer"
                  value={selectedCustomer}
                  selectedLabel={customerLabel}
                  onSelect={(customer) => {
                    setCustomer(customer);
                    // A changed customer or date needs a fresh load, even back to a loaded one (Sol, #1049).
                    setStmtLoadedKey(null);
                  }}
                  activeOnly={false}
                  placeholder="Select customer..."
                  ariaLabel="Statement customer"
                  className="min-w-[200px]"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-secondary mb-1">From</label>
                <input
                  type="date"
                  value={stmtStart}
                  onChange={(e) => { setStmtStart(e.target.value); setStmtLoadedKey(null); }}
                  className="px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-secondary mb-1">To</label>
                <input
                  type="date"
                  value={stmtEnd}
                  onChange={(e) => { setStmtEnd(e.target.value); setStmtLoadedKey(null); }}
                  className="px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                />
              </div>
              <Button icon={<FileText className="w-4 h-4" />} onClick={fetchStatement}>
                Load Transactions
              </Button>
              {selectedCustomer && (
                <Button
                  variant="secondary"
                  icon={<Printer className="w-4 h-4" />}
                  onClick={() => {
                    openStatementDialog(selectedCustomer, selectedCustomerName || 'Customer', stmtEnd);
                  }}
                  loading={printingStatement}
                >
                  Print Statement
                </Button>
              )}
            </div>
          </Card>

          {/* Shown only for the customer and range it was loaded for: the period line reads the inputs. */}
          {statementIsCurrent && statementData.length > 0 && (
            <>
              <Card>
                <div className="flex items-center justify-between">
                  <div>
                    <h2 className="text-lg font-semibold text-nav-dark">{stmtCustomerName}</h2>
                    <p className="text-sm text-secondary">
                      Statement period: {parseLocalDate(stmtStart).toLocaleDateString()} –{' '}
                      {parseLocalDate(stmtEnd).toLocaleDateString()}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-xs text-secondary">Ending Balance</p>
                    <p className="text-xl font-semibold font-heading text-red-600">
                      {statementData.length > 0
                        ? fmtCents(statementData[statementData.length - 1].running_balance)
                        : '$0.00'}
                    </p>
                  </div>
                </div>
              </Card>

              <Card padding={false}>
                <div className="p-5">
                  <DataTable<CustomerStatementRow>
                    columns={stmtColumns}
                    data={statementData}
                    loading={loading}
                    emptyTitle="No transactions found"
                    emptyDescription="No activity in the selected date range."
                  />
                </div>
              </Card>

              <div className="flex justify-end">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() =>
                    exportToCSV(
                      statementData as unknown as Record<string, unknown>[],
                      [
                        { key: 'transaction_date', header: 'Date' },
                        { key: 'transaction_type', header: 'Type' },
                        { key: 'reference_number', header: 'Ref #' },
                        { key: 'description', header: 'Description' },
                        { key: 'amount_cents', header: 'Amount ($)', format: (v: unknown) => fmtCSV((Number(v) || 0) / 100) },
                        { key: 'running_balance', header: 'Balance ($)', format: (v: unknown) => fmtCSV((Number(v) || 0) / 100) },
                      ],
                      `statement_${stmtCustomerName.replace(/\s+/g, '_')}`
                    )
                  }
                >
                  Export CSV
                </Button>
              </div>
            </>
          )}

          {statementFailed && !loading && (
            <Card>
              <LoadFailedState title="This statement could not be loaded" onRetry={() => { void fetchStatement(); }} />
            </Card>
          )}

          {!(statementIsCurrent && statementData.length > 0) && !statementFailed && !loading && selectedCustomer && (
            <Card>
              <div className="text-center py-8">
                <DollarSign className="w-10 h-10 text-gray-300 mx-auto mb-2" />
                <p className="text-secondary">
                  {statementIsCurrent
                    ? 'No transactions in this date range.'
                    : 'Select a customer and date range, then click Load Transactions.'}
                </p>
              </div>
            </Card>
          )}
        </>
      )}

      {/* ========== SEASON COMPARISON TAB ========== */}
      {tab === 'season' && (
        <>
          <Card>
            <div className="flex items-end gap-4">
              <div>
                <label className="block text-xs font-medium text-secondary mb-1">Season A</label>
                <select
                  value={seasonA}
                  onChange={(e) => setSeasonA(Number(e.target.value))}
                  className="px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                >
                  {seasonOptions.map((s) => (
                    <option key={s} value={s}>
                      {s - 1}/{s} Season
                    </option>
                  ))}
                </select>
              </div>
              <span className="text-sm text-secondary pb-2">vs</span>
              <div>
                <label className="block text-xs font-medium text-secondary mb-1">Season B</label>
                <select
                  value={seasonB}
                  onChange={(e) => setSeasonB(Number(e.target.value))}
                  className="px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                >
                  {seasonOptions.map((s) => (
                    <option key={s} value={s}>
                      {s - 1}/{s} Season
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </Card>

          <Card padding={false}>
            <div className="p-5">
              <DataTable<SeasonComparisonRow>
                columns={seasonColumns}
                data={seasonData}
                loading={loading}
                loadError={seasonFailed}
                onRetry={() => { void fetchSeasonComparison(); }}
                emptyTitle="No comparison data"
                emptyDescription="Select two seasons to compare."
              />
            </div>
          </Card>
        </>
      )}

      {/* Statement Print Dialog */}
      <StatementPrintDialog
        // The dialog reads defaultDate once, so start it afresh when that date changes.
        key={`print-${printDefaultDate}`}
        open={showStatementDialog}
        onClose={() => setShowStatementDialog(false)}
        onGenerate={handlePrintStatement}
        loading={printingStatement}
        defaultDate={printDefaultDate}
      />

      {/* Batch Statement Print Dialog */}
      <StatementPrintDialog
        key={`batch-print-${asOfDate}`}
        open={showBatchStatementDialog}
        onClose={() => setShowBatchStatementDialog(false)}
        onGenerate={handleBatchStatements}
        loading={batchPrinting}
        defaultDate={asOfDate}
      />

      {/* Finance Charge Preview Modal */}
      <FinanceChargePreviewModal
        open={showFinanceChargePreview}
        onClose={() => setShowFinanceChargePreview(false)}
        asOfDate={asOfDate}
        onSuccess={handleFinanceChargeSuccess}
      />

      {/* AR Reminder Confirm Modal */}
      <ConfirmModal
        open={showARReminderConfirm}
        onClose={() => setShowARReminderConfirm(false)}
        onConfirm={handleSendARReminders}
        title="Send AR Reminders"
        message="Send AR reminder emails to every customer overdue past the AR reminder threshold (set in Settings)?"
        confirmLabel="Send Emails"
        variant="info"
        loading={sendingReminders}
      />

      {/* Email Statements Confirm Modal */}
      <ConfirmModal
        open={emailConfirm !== null}
        onClose={() => setEmailConfirm(null)}
        onConfirm={() => {
          setEmailConfirm(null);
          if (emailConfirm === 'resend') {
            handleEmailBatchStatements({ mode: 'summary', show_shares: true, as_of_date: emailRetry?.date ?? asOfDate }, emailResendId, emailRecipientIds);
          } else {
            handleEmailBatchStatements({ mode: 'summary', show_shares: true, as_of_date: asOfDate });
          }
        }}
        title={emailConfirm === 'resend' ? 'Send Statements Again' : 'Email Statements'}
        message={emailConfirm !== 'resend'
          ? `Email a statement to each of the ${selectedVisibleIds.length} selected customer${selectedVisibleIds.length === 1 ? '' : 's'}? Customers with no email on file or nothing to show are skipped. Only customers shown in the list (after your search) are included.`
          : emailRetry
          ? `Retry the earlier Send again for the ${emailRetry.recipients.length} customer${emailRetry.recipients.length === 1 ? '' : 's'} whose statement was not confirmed delivered: ${emailRetry.names.slice(0, 5).join(', ')}${emailRetry.names.length > 5 ? ` and ${emailRetry.names.length - 5} more` : ''}. The statement date stays ${parseLocalDate(emailRetry.date).toLocaleDateString()}, whatever the list or date on screen now show. Customers already confirmed are not emailed again.`
          : `Email a new statement to each of the ${emailRecipientIds.length} selected customer${emailRecipientIds.length === 1 ? '' : 's'}, even if one was already sent for this date? Use this to send a corrected statement. Customers with no email on file or nothing to show are skipped. Only customers shown in the list (after your search) are included.`}
        confirmLabel={emailConfirm === 'resend' ? `Send again ${statementCount(emailRecipientIds.length)}` : `Email ${statementCount(selectedVisibleIds.length)}`}
        variant="info"
        loading={emailingStatements}
      />
    </div>
  );
}
