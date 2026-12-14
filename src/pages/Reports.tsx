import { useEffect, useState , useCallback, useMemo, useRef } from 'react';
import { Download, CheckCircle2, FileText, Sprout, AlertTriangle } from 'lucide-react';
import { Link } from 'react-router-dom';
import Card from '../components/ui/Card';
import DataTable, { type Column } from '../components/ui/DataTable';
import Badge, { statusToBadgeVariant } from '../components/ui/Badge';
import Button from '../components/ui/Button';
import SplitHeading from '../components/ui/SplitHeading';
import { useToast } from '../components/ui/Toast';
import { useAuth } from '../contexts/AuthContext';
import { hasPageAccess } from '../lib/pagePermissions';
import { supabase, assertRpcResult, sanitizeError } from '../lib/db';
import { isCommissionPayoutsOff } from '../lib/errorSanitizer';
import { generateIdempotencyKey, getIdempotencyBindingRejection } from '../lib/idempotency';
import { logActivity } from '../lib/activityLogger';
import { unavailableReasonText } from '../lib/historicalBalanceReasons';
import { exportToCSV, fmtCSV, fmtDateCSV, formatProductMoneyCSV } from '../lib/csvExport';
import { formatCents, formatExactUSD, formatUSD } from '../lib/money';
import { inventoryRowLeftOut, inventoryValueNote, summarizeInventoryValue } from '../lib/inventoryValue';
import { parseDollarsToCentsSigned } from '../lib/parseCents';
import LogbookReport from '../components/reports/LogbookReport';
import ChemicalSaleHistory from '../components/reports/ChemicalSaleHistory';
import { DATE_PRESETS } from '../lib/chemicalSaleHistory';
import ProductSearchPicker from '../components/products/ProductSearchPicker';
import YearEndSummaryDialog from '../components/reports/YearEndSummaryDialog';
import { computeSeason, seasonStartDate, seasonEndDate, getSeasonDates } from '../utils/season';
import { downloadYearEndSummaryPdf, downloadBatchYearEndSummaries, yearEndScopeRefusal } from '../lib/yearEndSummaryPdf';
import type { YearEndSummaryOptions } from '../lib/yearEndSummaryPdf';
import { localToday, formatLocalDate, parseLocalDate, todayInBusinessTz } from '../lib/dateUtils';
import { Sentry } from '../lib/sentry';
import { getRecognizedInvoiceCustomerIds } from '../lib/recognizedInvoiceCustomers';
import { fetchAllRows, fetchAllRowsForIds, pageWithList } from '../lib/pagedRead';
import { COMMISSION_COLUMNS, withAdminCosts } from '../lib/costFields';
import {
  DEFAULT_STALE_COST_AGE_DAYS,
  STALE_COST_AGE_OPTIONS,
  staleCostRows,
  type StaleCostAgeDays,
  type StaleCostRow,
} from '../lib/costFreshness';
import { formatMarginBasisPoints, nearCostReportRows, type NearCostReportProduct, type NearCostReportRow } from '../lib/nearCostReport';
import type {
  PnLRow, GrossSalesRow, CustomerBalanceRow, CustomerBalanceUnavailableRow,
  ChemicalHistoryRow, CommissionBalanceRow, CommissionHistoryReportPayload, CommissionPaymentDetailRow, InventoryCostRow,
  YearEndSummaryData,
} from '../types';
import type { Database } from '../types/supabase';
import { toSentryError } from '../lib/sentryError';

// ─── Category / Tab types ──────────────────────────────────────
type Category = 'profitability' | 'logbook' | 'financial' | 'operational' | 'year_end';
type ProfitTab = 'customer' | 'product' | 'commission' | 'revenue';
type FinancialTab = 'pnl' | 'gross_sales' | 'customer_balance' | 'commission_balance';
type OperationalTab = 'chemical_history' | 'inventory_cost' | 'stale_costs' | 'near_cost' | 'posted_applications' | 'price_list';
type CustomerBalanceDatabaseRow = Database['public']['Functions']['get_customer_balance_listing']['Returns'][number];

// Cost and margin are admin-only (Mason, 2026-10-15). The server refuses these
// reports to everyone else, so non-admins never see the tabs.
const ADMIN_ONLY_FINANCIAL_TABS: ReadonlySet<FinancialTab> = new Set(['pnl', 'gross_sales', 'commission_balance']);
const ADMIN_ONLY_OPERATIONAL_TABS: ReadonlySet<OperationalTab> = new Set(['inventory_cost', 'stale_costs', 'near_cost']);
// KI-133/KI-135: these reports are order-based (booked), not invoice-based like Bottom Line P&L.
const BOOKED_SALES_NOTE = 'Booked sales: confirmed and fulfilled orders, including lines not yet delivered; credits are not subtracted. '
  + 'Profit and margin use the saved pricing cost, not the supplier bill. Bottom Line P&L uses posted invoices.';
// Profit by customer / product / month is profit; a rep keeps only their own commissions.
const ADMIN_ONLY_PROFIT_TABS: ReadonlySet<ProfitTab> = new Set(['customer', 'product', 'revenue']);
const NO_COMMISSIONS: CommissionRow[] = [];
// A rep's own commission rows, without order_profit (profit is admin-only).
// Price list columns; an admin's list adds current_cost through withAdminCosts (cost is admin-only).
const PRICE_LIST_COLUMNS = 'id, product_name, sku, category, vendor, tier1_price, tier2_price, tier3_price, product_form, container_type, container_size, unit_size';
// Stale costs (To-Do 0.7): the product's own columns; current_cost and cost_updated_date come
// through withAdminCosts.
const STALE_COST_PRODUCT_COLUMNS = 'id, product_name, sku, category, vendor';
type StaleCostProduct = {
  id: string; product_name: string; sku: string | null; category: string | null; vendor: string | null;
  current_cost?: number | null; cost_updated_date?: string | null;
};
// Near-cost prices (#2599): the product's own columns, tier prices included; current_cost comes through withAdminCosts.
const NEAR_COST_PRODUCT_COLUMNS = 'id, product_name, sku, category, vendor, tier1_price, tier2_price, tier3_price';
const REP_COMMISSION_COLUMNS = 'id, recipient, order_id, job_id, commission_amount, split_percentage, order_date, status, paid_date';

// ─── Existing profitability interfaces (unchanged) ─────────────
// Quick-pay recovery messages tell the admin what to do next based on what this
// page is showing. If the refresh behind the message failed, the page is showing
// the state from BEFORE the click, so say so rather than let it read as current.
const STALE_COMMISSION_LIST_NOTE = ' The commission list on this page could not be refreshed just now, so reload before marking anything else paid.';

interface CustomerProfit {
  [k: string]: unknown;
  farm_name: string;
  total_revenue: number;
  total_profit: number;
  margin_pct: number;
  order_count: number;
}

interface ProductProfit {
  [k: string]: unknown;
  product_name: string;
  total_revenue: number;
  total_profit: number;
  units_sold: number;
  margin_pct: number;
}

interface CommissionRow {
  [k: string]: unknown;
  id: string;
  recipient: string;
  /** NULL on job-sourced rows (U8) — exactly one of order_id/job_id is set. */
  order_id: string | null;
  job_id: string | null;
  commission_amount: number;
  split_percentage: number;
  order_profit: number;
  order_date: string;
  status: string;
  paid_date: string | null;
}

type ProfitabilityReportRow =
  Database['public']['Functions']['get_profitability_report']['Returns'][number];

interface RevenueSummary {
  [k: string]: unknown;
  month: string;
  revenue: number;
  profit: number;
  orders: number;
}

// ─── Date preset logic ─────────────────────────────────────────
// Crop season = October 1 to September 30
function getPresetDates(preset: string): { start: string; end: string } {
  // Anchored to the America/Chicago BUSINESS day, never the viewer's own clock.
  // These presets drive company-wide reports — including the commission history
  // cutoff, whose RPC already rejects a future Chicago date — so "today" and
  // "this season" must mean the same thing to an admin in Denver at 11:30pm as
  // to one in Chicago, where it is already tomorrow. On September 30 that
  // disagreement moves the SEASON, not just the end date: local Sep 30 / Chicago
  // Oct 1 would open "This Season" on the season that just closed.
  //
  // parseLocalDate() rebuilds the Chicago Y-M-D at LOCAL midnight, so the season
  // helpers (which read getMonth/getFullYear) and formatLocalDate() all round-trip
  // that same business day.
  const businessToday = todayInBusinessTz();
  const now = parseLocalDate(businessToday);
  // Day arithmetic goes through setDate rather than subtracting milliseconds:
  // across a local DST spring-forward, `now - 30 * 86400000` lands at 23:00 on
  // the previous day and formatLocalDate() then reports a date one day early.
  const daysBefore = (days: number): string => {
    // Clone the single captured business-day anchor. Sampling Chicago "today"
    // again could straddle midnight and combine tomorrow's start with today's
    // end, silently shortening the requested range by one day.
    const d = new Date(now);
    d.setDate(d.getDate() - days);
    return formatLocalDate(d);
  };
  switch (preset) {
    case 'this_season':
      return getSeasonDates();
    case 'last_season': {
      const s = computeSeason() - 1;
      return { start: seasonStartDate(s), end: seasonEndDate(s) };
    }
    case 'ytd': {
      const s = computeSeason();
      return { start: seasonStartDate(s), end: todayInBusinessTz() };
    }
    case 'last30':
      return { start: daysBefore(30), end: formatLocalDate(now) };
    case 'last90':
      return { start: daysBefore(90), end: formatLocalDate(now) };
    default:
      return { start: '', end: '' };
  }
}

export default function Reports() {
  const { role, profile, deniedPages } = useAuth();
  const { toast } = useToast();
  const isAdmin = role === 'admin';

  // ─── Category / sub-tab state ───────────────────────────────
  const [category, setCategory] = useState<Category>('profitability');
  const [profitTab, setProfitTab] = useState<ProfitTab>(() => (isAdmin ? 'customer' : 'commission'));
  const [financialTab, setFinancialTab] = useState<FinancialTab>(() => (isAdmin ? 'pnl' : 'customer_balance'));
  const [operationalTab, setOperationalTab] = useState<OperationalTab>(() => (isAdmin ? 'inventory_cost' : 'chemical_history'));

  // ─── Date range ─────────────────────────────────────────────
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [loading, setLoading] = useState(false);
  // The reports (`category:tab`) whose last load failed. Each shows an error and cannot be
  // exported, instead of an empty or partial table that looks complete. One entry per report,
  // so a late failure of one report can never clear another's.
  const [failedReports, setFailedReports] = useState<ReadonlySet<string>>(() => new Set());
  const markReportFailed = useCallback((key: string) => setFailedReports((s) => (s.has(key) ? s : new Set(s).add(key))), []);
  const reportLoaded = useCallback((key: string) => setFailedReports((s) => {
    if (!s.has(key)) return s;
    const next = new Set(s);
    next.delete(key);
    return next;
  }), []);
  // Only the newest tab or date load may set report data or clear `loading`; an older
  // multi-page read finishing late is ignored.
  const reportLoadSeq = useRef(0);

  // ─── PROFITABILITY data (original) ──────────────────────────
  const [customerData, setCustomerData] = useState<CustomerProfit[]>([]);
  const [productData, setProductData] = useState<ProductProfit[]>([]);
  const [commissionData, setCommissionData] = useState<CommissionRow[]>([]);
  // Which role the loaded commission rows were fetched for. A rep sees only their own rows
  // without order profit, so rows loaded under another role are never shown or exported.
  const [commissionDataForAdmin, setCommissionDataForAdmin] = useState<boolean | null>(null);
  const commissionsLoadId = useRef(0);
  const visibleCommissions = commissionDataForAdmin === isAdmin ? commissionData : NO_COMMISSIONS;
  const [revenueData, setRevenueData] = useState<RevenueSummary[]>([]);
  const [selectedCommissions, setSelectedCommissions] = useState<Set<string>>(new Set());
  const [markingPaid, setMarkingPaid] = useState(false);
  // One retained idempotency key per (admin, date, commission selection) — the
  // same scope the server now fingerprints. A retry of the SAME click reuses its
  // key, so a network timeout cannot create a second payment; anything the server
  // would see as a different request gets a different scope and therefore a
  // different key, so an intent/actor refusal is unreachable from this page.
  //
  // The key is random rather than derived from the ids: after a batch succeeds
  // its scope is cleared, so if that payment is later VOIDED and the same
  // commissions are marked paid again, the next click is a genuinely new request
  // instead of replaying the voided payment's receipt and reporting success for
  // a batch that was never created.
  //
  // The payment DATE travels with the key rather than sitting in the scope. The
  // server fingerprints the date, so a click at 23:59 whose response was lost
  // could not be replayed at 00:01 if the date were recomputed — the retry would
  // look like a different request, mint a new key, and try to create a SECOND
  // batch for commissions the first click may already have paid.
  const markPaidKeys = useRef(new Map<string, { key: string; date: string }>());

  // ─── FINANCIAL data ─────────────────────────────────────────
  const [pnlData, setPnlData] = useState<PnLRow[]>([]);
  const [grossSalesData, setGrossSalesData] = useState<GrossSalesRow[]>([]);
  const [grossSalesGroupBy, setGrossSalesGroupBy] = useState<'product' | 'customer' | 'salesman'>('product');
  const [custBalanceData, setCustBalanceData] = useState<CustomerBalanceRow[]>([]);
  // Customers whose balance cannot be shown as of this date (no amounts): listed, never in the table.
  // Flagged rows carry no amounts (all NULL), so the type keeps arithmetic off them.
  const [custBalanceUnavailable, setCustBalanceUnavailable] = useState<CustomerBalanceUnavailableRow[]>([]);
  const [commBalanceData, setCommBalanceData] = useState<CommissionBalanceRow[]>([]);
  const [commPaymentDetailData, setCommPaymentDetailData] = useState<CommissionPaymentDetailRow[]>([]);
  const [commissionAsOfDate, setCommissionAsOfDate] = useState('');
  const [commissionReportError, setCommissionReportError] = useState(false);
  const [commissionReportLoading, setCommissionReportLoading] = useState(false);
  const commissionRequestId = useRef(0);

  // The route is shared with sales reps, but the historical commission ledger RPC is
  // admin-only. Invalidate any in-flight admin response and leave the tab immediately if
  // the current session loses admin access while this page is open.
  useEffect(() => {
    if (isAdmin || !ADMIN_ONLY_FINANCIAL_TABS.has(financialTab)) return;
    commissionRequestId.current += 1;
    setFinancialTab('customer_balance');
    setPnlData([]);
    setGrossSalesData([]);
    setCommBalanceData([]);
    setCommPaymentDetailData([]);
    setCommissionAsOfDate('');
    setCommissionReportError(false);
    setCommissionReportLoading(false);
  }, [isAdmin, financialTab]);

  // The cutoff the commission RPC would be asked for right now, derived exactly
  // as fetchCommissionBalance derives it.
  const commissionRequestedAsOf = (() => {
    const businessToday = todayInBusinessTz();
    return endDate && endDate < businessToday ? endDate : businessToday;
  })();
  // Exporting is only honest when the rows in state are a COMPLETED, error-free
  // load of the cutoff currently selected. A failed refresh deliberately keeps
  // the previous rows on screen behind a warning banner, and a pending refresh
  // still shows the old cutoff's rows — a CSV carries neither the banner nor the
  // cutoff, so it must not be produced in either state.
  const commissionExportReady =
    !commissionReportLoading
    && !commissionReportError
    && commissionAsOfDate !== ''
    && commissionAsOfDate === commissionRequestedAsOf;

  // ─── OPERATIONAL data ───────────────────────────────────────
  const [chemHistoryData, setChemHistoryData] = useState<ChemicalHistoryRow[]>([]);
  const [chemProductId, setChemProductId] = useState('');
  const [chemProductName, setChemProductName] = useState('');
  // M15: Sales (billed, get_chemical_sale_history) or Purchases (today's get_chemical_history, purchase rows only).
  const [chemView, setChemView] = useState<'sales' | 'purchases'>('sales');
  const [inventoryCostData, setInventoryCostData] = useState<InventoryCostRow[]>([]);
  const [staleCostProducts, setStaleCostProducts] = useState<StaleCostProduct[]>([]);
  const [staleCostAge, setStaleCostAge] = useState<StaleCostAgeDays>(DEFAULT_STALE_COST_AGE_DAYS);
  const staleCostData = useMemo(() => staleCostRows(staleCostProducts, staleCostAge), [staleCostProducts, staleCostAge]);
  const [nearCostData, setNearCostData] = useState<NearCostReportRow[]>([]);
  // Active products the report could not judge because they have no saved cost.
  const [nearCostNoCost, setNearCostNoCost] = useState(0);
  useEffect(() => {
    if (isAdmin || !ADMIN_ONLY_PROFIT_TABS.has(profitTab)) return;
    setProfitTab('commission');
    setCustomerData([]);
    setProductData([]);
    setRevenueData([]);
  }, [isAdmin, profitTab]);
  // Leave the admin-only Inventory Cost tab if this session is (or becomes) a non-admin.
  useEffect(() => {
    if (isAdmin || !ADMIN_ONLY_OPERATIONAL_TABS.has(operationalTab)) return;
    setOperationalTab('chemical_history');
    setInventoryCostData([]);
    setStaleCostProducts([]);
    setNearCostData([]);
  }, [isAdmin, operationalTab]);
  const [priceListData, setPriceListData] = useState<Record<string, unknown>[]>([]);
  const [priceListError, setPriceListError] = useState(false);
  const [priceListLoaded, setPriceListLoaded] = useState(false);
  const priceListRequestId = useRef(0);
  // Its own pending flag: the shared `loading` can be cleared by another report's request
  // while a Price List load is still running.
  const [priceListPending, setPriceListPending] = useState(false);
  const priceListExportReady = !loading && !priceListPending && !priceListError && priceListLoaded;
  const [postedAppsData, setPostedAppsData] = useState<Record<string, unknown>[]>([]);

  // ─── YEAR-END data ────────────────────────────────────────
  const [yeCustomerOptions, setYeCustomerOptions] = useState<{ id: string; name: string }[]>([]);
  const [yeSelectedCustomer, setYeSelectedCustomer] = useState('');
  const [showYeDialog, setShowYeDialog] = useState(false);
  const [yeLoading, setYeLoading] = useState(false);
  const [yeBatchMode, setYeBatchMode] = useState(false);

  // ─── PROFITABILITY sub-fetchers ────────────────────────────
  // By customer, by product and by month come from get_profitability_report (To-Do 0.6): each line's
  // cost saved at the time of sale, every order that is not cancelled, voided or a draft, unpriced
  // rush lines left out, and the same rule as the sales reports. The server adds the figures up; the
  // page only lays them out. Every group is read page by page (one request stops at the server's row
  // cap), and a failed read clears its table and marks the report failed.
  const fetchProfitabilityGroups = useCallback(async (
    groupBy: 'customer' | 'product' | 'month',
  ): Promise<ProfitabilityReportRow[] | null> => {
    // pageWithList: a page answered with no list is a failure, not an empty report.
    const { data, error } = await fetchAllRows<ProfitabilityReportRow>((from, to) => pageWithList(supabase
      .rpc('get_profitability_report', {
        p_group_by: groupBy,
        p_start_date: startDate || undefined,
        p_end_date: endDate || undefined,
      }, { count: 'exact' })
      // One row per group: the group key is unique, so the pages neither skip nor repeat a row.
      .order('group_key')
      .range(from, to)));
    if (error) {
      Sentry.captureException(new Error(error.message), { extra: { context: `profitability_report_${groupBy}` } });
      return null;
    }
    return assertRpcResult<ProfitabilityReportRow[]>(data, 'get_profitability_report');
  }, [startDate, endDate]);

  const fetchCustomerProfitability = useCallback(async () => {
    const seq = reportLoadSeq.current;
    const rows = await fetchProfitabilityGroups('customer');
    if (seq !== reportLoadSeq.current) return;
    if (!rows) {
      setCustomerData([]);
      markReportFailed('profitability:customer');
      toast('error', 'Failed to load customer profitability.');
      return;
    }
    setCustomerData(rows
      .map((row) => ({
        farm_name: row.group_key,
        total_revenue: row.total_revenue,
        total_profit: row.total_profit,
        margin_pct: row.margin_pct,
        order_count: row.order_count,
      }))
      .sort((a, b) => b.total_revenue - a.total_revenue));
    reportLoaded('profitability:customer');
  }, [fetchProfitabilityGroups, toast, reportLoaded, markReportFailed]);

  const fetchProductProfitability = useCallback(async () => {
    const seq = reportLoadSeq.current;
    const rows = await fetchProfitabilityGroups('product');
    if (seq !== reportLoadSeq.current) return;
    if (!rows) {
      setProductData([]);
      markReportFailed('profitability:product');
      toast('error', 'Failed to load product profitability.');
      return;
    }
    setProductData(rows
      .map((row) => ({
        product_name: row.group_key,
        total_revenue: row.total_revenue,
        total_profit: row.total_profit,
        units_sold: row.units_sold,
        margin_pct: row.margin_pct,
      }))
      .sort((a, b) => b.total_revenue - a.total_revenue));
    reportLoaded('profitability:product');
  }, [fetchProfitabilityGroups, toast, reportLoaded, markReportFailed]);

  // Returns whether the commission list on screen is now current. The quick-pay
  // recovery messages send the admin to a list to work out what actually
  // happened, so a refresh that failed has to be admitted rather than papered
  // over with "check the list".
  // Never throws — see the same note on fetchPayments in CommissionPayments.tsx.
  // Both recovery paths in handleMarkPaid await this from inside their own
  // catch, so a rejection here would discard the specific "some commissions were
  // already batched" warning and surface nothing in its place.
  const fetchCommissions = useCallback(async (): Promise<boolean> => {
    const loadId = ++commissionsLoadId.current;
    const forAdmin = isAdmin;
    // A failed refresh clears the list and its selection: a stale or partial list must not
    // be batched for payment or shown with an unpaid total.
    const fail = () => {
      setCommissionData([]);
      setCommissionDataForAdmin(null);
      setSelectedCommissions(new Set());
      markReportFailed('profitability:commission');
      toast('error', 'Failed to load commissions.');
    };
    try {
      // Cost is admin-only (Mason, 2026-10-15): order_profit comes from get_admin_cost_fields.
      const { data, error } = await fetchAllRows<CommissionRow>((from, to) => {
        let query = supabase
          .from('commissions')
          .select(isAdmin ? COMMISSION_COLUMNS : REP_COMMISSION_COLUMNS, { count: 'exact' });
        if (!isAdmin && profile) query = query.eq('recipient_user_id', profile.id);
        if (startDate) query = query.gte('order_date', startDate);
        if (endDate) query = query.lte('order_date', endDate);
        return query
          .order('order_date', { ascending: false })
          .order('id')
          .range(from, to) as unknown as PromiseLike<{ data: CommissionRow[] | null; error: { message: string } | null; count?: number | null }>;
      });
      // A newer load (for example after a role change) owns the result; drop this one.
      if (loadId !== commissionsLoadId.current) return true;
      if (error) { fail(); return false; }
      const rows = await withAdminCosts('commissions', data || [], forAdmin);
      if (loadId !== commissionsLoadId.current) return true;
      setCommissionData(rows);
      setCommissionDataForAdmin(forAdmin);
      setSelectedCommissions(new Set());
      reportLoaded('profitability:commission');
      return true;
    } catch (err) {
      if (loadId !== commissionsLoadId.current) return true;
      Sentry.captureException(toSentryError(err), { extra: { context: 'load_commissions' } });
      fail();
      return false;
    }
  }, [isAdmin, profile, startDate, endDate, toast, reportLoaded, markReportFailed]);

  const fetchRevenue = useCallback(async () => {
    const seq = reportLoadSeq.current;
    const rows = await fetchProfitabilityGroups('month');
    if (seq !== reportLoadSeq.current) return;
    if (!rows) {
      setRevenueData([]);
      markReportFailed('profitability:revenue');
      toast('error', 'Failed to load revenue data.');
      return;
    }
    setRevenueData(rows
      .map((row) => ({
        month: row.group_key,
        revenue: row.total_revenue,
        profit: row.total_profit,
        orders: row.order_count,
      }))
      .sort((a, b) => b.month.localeCompare(a.month)));
    reportLoaded('profitability:revenue');
  }, [fetchProfitabilityGroups, toast, reportLoaded, markReportFailed]);

  // ─── PROFITABILITY parent fetcher ────────────────────────────
  const fetchProfitability = useCallback(async () => {
    const seq = ++reportLoadSeq.current;
    setLoading(true);
    if (profitTab === 'customer' && isAdmin) await fetchCustomerProfitability();
    if (profitTab === 'product' && isAdmin) await fetchProductProfitability();
    if (profitTab === 'commission') await fetchCommissions();
    if (profitTab === 'revenue' && isAdmin) await fetchRevenue();
    if (seq === reportLoadSeq.current) setLoading(false);
  }, [profitTab, isAdmin, fetchCustomerProfitability, fetchProductProfitability, fetchCommissions, fetchRevenue]);

  // ─── FINANCIAL sub-fetchers ─────────────────────────────────
  // The report functions return one row per group, customer, product or transaction, and the
  // server cuts a function's rows off at its row cap too, so each is read page by page. Pages
  // are separate calls, so each read sorts on every column after the report's own order: the
  // rows then come back in one fixed sequence on every call, and no row can repeat or go
  // missing at a page seam (rows equal in every column are interchangeable).
  const fetchPnL = useCallback(async () => {
    if (!startDate || !endDate) { setPnlData([]); reportLoaded('financial:pnl'); return; }
    const seq = reportLoadSeq.current;
    // P&L is a fixed handful of line items, far below the row cap, whose function order is the
    // order the cards show; one call keeps that order.
    const { data, error } = await supabase.rpc('get_bottom_line_pnl', { p_start_date: startDate, p_end_date: endDate });
    if (seq !== reportLoadSeq.current) return;
    if (error) {
      setPnlData([]);
      markReportFailed('financial:pnl');
      toast('error', `P&L failed: ${error.message}`);
      return;
    }
    setPnlData(assertRpcResult<PnLRow[]>(data, 'get_bottom_line_pnl'));
    reportLoaded('financial:pnl');
  }, [startDate, endDate, toast, reportLoaded, markReportFailed]);

  const fetchGrossSales = useCallback(async () => {
    if (!startDate || !endDate) { setGrossSalesData([]); reportLoaded('financial:gross_sales'); return; }
    const seq = reportLoadSeq.current;
    const { data, error } = await fetchAllRows<GrossSalesRow>((from, to) => supabase
      .rpc('get_gross_sales_report', {
        p_start_date: startDate,
        p_end_date: endDate,
        p_group_by: grossSalesGroupBy,
      }, { count: 'exact' })
      .order('total_revenue', { ascending: false })
      .order('group_name')
      .order('total_cost')
      .order('gross_profit')
      .order('margin_pct')
      .order('units_sold')
      .order('order_count')
      .range(from, to));
    if (seq !== reportLoadSeq.current) return;
    if (error) {
      setGrossSalesData([]);
      markReportFailed('financial:gross_sales');
      toast('error', `Gross sales failed: ${error.message}`);
      return;
    }
    setGrossSalesData(assertRpcResult<GrossSalesRow[]>(data, 'get_gross_sales_report'));
    reportLoaded('financial:gross_sales');
  }, [startDate, endDate, grossSalesGroupBy, toast, reportLoaded, markReportFailed]);

  const fetchCustomerBalance = useCallback(async () => {
    const asOf = endDate || localToday();
    const seq = reportLoadSeq.current;
    const { data, error } = await fetchAllRows<CustomerBalanceDatabaseRow>((from, to) => supabase
      .rpc('get_customer_balance_listing', { p_as_of_date: asOf }, { count: 'exact' })
      // The function's own order (largest balance first), then the unique customer id.
      .order('outstanding_balance', { ascending: false })
      .order('customer_id')
      .range(from, to));
    if (seq !== reportLoadSeq.current) return;
    if (error) {
      setCustBalanceData([]);
      setCustBalanceUnavailable([]);
      markReportFailed('financial:customer_balance');
      toast('error', `Customer balance failed: ${error.message}`);
      return;
    }
    const allRows = assertRpcResult<CustomerBalanceDatabaseRow[]>(data, 'get_customer_balance_listing');
    setCustBalanceData(allRows.filter((r): r is CustomerBalanceRow => r.unavailable_reason === null));
    setCustBalanceUnavailable(allRows.filter((r): r is CustomerBalanceUnavailableRow => r.unavailable_reason !== null));
    reportLoaded('financial:customer_balance');
  }, [endDate, toast, reportLoaded, markReportFailed]);

  const fetchCommissionBalance = useCallback(async () => {
    if (!isAdmin) {
      commissionRequestId.current += 1;
      setCommBalanceData([]);
      setCommPaymentDetailData([]);
      setCommissionAsOfDate('');
      setCommissionReportError(false);
      setCommissionReportLoading(false);
      return;
    }
    // The RPC's cutoff and future-date guard are Chicago-business-day based.
    // A viewer in another timezone must not accidentally ask for Chicago tomorrow,
    // and shared presets such as "This Season" may end after today.
    const businessToday = todayInBusinessTz();
    const asOf = endDate && endDate < businessToday ? endDate : businessToday;
    const requestId = ++commissionRequestId.current;
    setCommissionReportLoading(true);
    setCommissionReportError(false);
    try {
      const { data: reportData, error: reportError } = await supabase.rpc('get_commission_history_report', { p_as_of_date: asOf });
      if (requestId !== commissionRequestId.current) return;
      if (reportError) {
        setCommissionReportError(true);
        toast('error', `Commission report failed: ${reportError.message}`);
        return;
      }
      const report = assertRpcResult<CommissionHistoryReportPayload>(reportData, 'get_commission_history_report');
      if (
        report.as_of_date !== asOf
        || !Array.isArray(report.balance_rows)
        || !Array.isArray(report.payment_detail_rows)
      ) {
        throw new Error('get_commission_history_report returned an invalid payload');
      }

      setCommBalanceData(report.balance_rows);
      setCommPaymentDetailData(report.payment_detail_rows);
      setCommissionAsOfDate(asOf);
      setCommissionReportError(false);
    } catch (err) {
      if (requestId !== commissionRequestId.current) return;
      setCommissionReportError(true);
      toast('error', `Commission report failed: ${sanitizeError(err)}`);
    } finally {
      if (requestId === commissionRequestId.current) {
        setCommissionReportLoading(false);
      }
    }
  }, [endDate, isAdmin, toast]);

  // ─── FINANCIAL parent fetcher ─────────────────────────────────
  const fetchFinancial = useCallback(async () => {
    const seq = ++reportLoadSeq.current;
    setLoading(true);
    if (financialTab === 'pnl' && isAdmin) await fetchPnL();
    if (financialTab === 'gross_sales' && isAdmin) await fetchGrossSales();
    if (financialTab === 'customer_balance') await fetchCustomerBalance();
    if (financialTab === 'commission_balance' && isAdmin) await fetchCommissionBalance();
    if (seq === reportLoadSeq.current) setLoading(false);
  }, [financialTab, isAdmin, fetchPnL, fetchGrossSales, fetchCustomerBalance, fetchCommissionBalance]);

  // ─── OPERATIONAL sub-fetchers ───────────────────────────────
  const fetchChemHistory = useCallback(async () => {
    if (!chemProductId || !startDate || !endDate) { setChemHistoryData([]); reportLoaded('operational:chemical_history'); return; }
    const seq = reportLoadSeq.current;
    const { data, error } = await fetchAllRows<ChemicalHistoryRow>((from, to) => supabase
      .rpc('get_chemical_history', {
        p_product_id: chemProductId,
        p_start_date: startDate,
        p_end_date: endDate,
      }, { count: 'exact' })
      .order('transaction_date', { ascending: false })
      .order('transaction_type')
      .order('reference_number')
      .order('customer_name')
      .order('quantity')
      .order('unit')
      .order('unit_price')
      .order('total_amount')
      .order('notes')
      .range(from, to));
    if (seq !== reportLoadSeq.current) return;
    if (error) {
      setChemHistoryData([]);
      markReportFailed('operational:chemical_history');
      toast('error', `Chemical history failed: ${error.message}`);
      return;
    }
    // M15: Sales lives in its own view (billed lines); Purchases keeps only this report's purchase rows.
    setChemHistoryData(assertRpcResult<ChemicalHistoryRow[]>(data, 'get_chemical_history').filter((r) => r.transaction_type === 'Purchase'));
    reportLoaded('operational:chemical_history');
  }, [chemProductId, startDate, endDate, toast, reportLoaded, markReportFailed]);

  const fetchInventoryCost = useCallback(async () => {
    const seq = reportLoadSeq.current;
    const { data, error } = await fetchAllRows<InventoryCostRow>((from, to) => supabase
      .rpc('get_inventory_cost_report', undefined, { count: 'exact' })
      // The function's own order (product name), then product id + location: unique per stock row,
      // so a product stocked in two places can't be split or repeated across pages.
      .order('product_name')
      .order('product_id')
      .order('location')
      .range(from, to));
    if (seq !== reportLoadSeq.current) return;
    if (error) {
      setInventoryCostData([]);
      markReportFailed('operational:inventory_cost');
      toast('error', `Inventory cost failed: ${error.message}`);
      return;
    }
    setInventoryCostData(assertRpcResult<InventoryCostRow[]>(data, 'get_inventory_cost_report'));
    reportLoaded('operational:inventory_cost');
  }, [toast, reportLoaded, markReportFailed]);

  // Every active product with its cost and "as of" date (admin-only, through get_admin_cost_fields).
  // A failed read clears the list and marks the report failed, so a partial list never shows.
  const fetchStaleCosts = useCallback(async () => {
    const seq = reportLoadSeq.current;
    const fail = () => {
      setStaleCostProducts([]);
      markReportFailed('operational:stale_costs');
      toast('error', 'Failed to load stale costs.');
    };
    // pageWithList: a page answered with no list is a failure, not "no stale costs".
    const { data, error } = await fetchAllRows<StaleCostProduct>((from, to) => pageWithList(supabase
      .from('products')
      .select<string, StaleCostProduct>(STALE_COST_PRODUCT_COLUMNS, { count: 'exact' })
      .eq('is_active', true)
      .order('product_name')
      .order('id')
      .range(from, to)));
    if (seq !== reportLoadSeq.current) return;
    if (error) {
      Sentry.captureException(new Error(error.message), { extra: { context: 'stale_costs_load' } });
      fail();
      return;
    }
    let products: StaleCostProduct[];
    try {
      products = await withAdminCosts('products', data || [], isAdmin);
    } catch (err) {
      if (seq !== reportLoadSeq.current) return;
      Sentry.captureException(err, { extra: { context: 'stale_costs_load' } });
      fail();
      return;
    }
    if (seq !== reportLoadSeq.current) return;
    setStaleCostProducts(products);
    reportLoaded('operational:stale_costs');
  }, [toast, isAdmin, reportLoaded, markReportFailed]);

  // Every active product with a tier price at or below a 1% margin over cost (#2599), the same reads as
  // Stale Costs. A failed read, or a product the cost read did not return, clears the list and marks the
  // report failed, so a partial list never reads as "no near-cost prices".
  // shortcut: prices and cost are two reads a moment apart, so a price change between them can show or hide
  // one product until the next refresh; move it into one database read if that ever matters.
  const fetchNearCost = useCallback(async () => {
    const seq = reportLoadSeq.current;
    const fail = (err: unknown) => {
      Sentry.captureException(err, { extra: { context: 'near_cost_load' } });
      setNearCostData([]);
      markReportFailed('operational:near_cost');
      toast('error', 'Failed to load near-cost prices.');
    };
    const { data, error } = await fetchAllRows<NearCostReportProduct>((from, to) => pageWithList(supabase
      .from('products')
      .select<string, NearCostReportProduct>(NEAR_COST_PRODUCT_COLUMNS, { count: 'exact' })
      .eq('is_active', true)
      .order('product_name')
      .order('id')
      .range(from, to)));
    if (seq !== reportLoadSeq.current) return;
    if (error) { fail(new Error(error.message)); return; }
    let products: NearCostReportProduct[];
    let rows: NearCostReportRow[];
    try {
      products = await withAdminCosts('products', data || [], isAdmin);
      if (products.some((p) => !('current_cost' in p))) throw new Error('near_cost: cost read missed a product');
      rows = nearCostReportRows(products);
    } catch (err) {
      if (seq === reportLoadSeq.current) fail(err);
      return;
    }
    if (seq !== reportLoadSeq.current) return;
    setNearCostData(rows);
    setNearCostNoCost(products.filter((p) => p.current_cost == null).length);
    reportLoaded('operational:near_cost');
  }, [toast, isAdmin, reportLoaded, markReportFailed]);

  // Reads every active product page by page (one request stops at the row cap).
  // A failed page clears the list and shows an error, so a partial price list
  // never appears, or exports, as if it were complete.
  const fetchPriceList = useCallback(async () => {
    // Only the newest load may set state; an older one finishing late is ignored.
    const requestId = ++priceListRequestId.current;
    setPriceListPending(true);
    let data: Record<string, unknown>[] | null = null;
    try {
      const result = await fetchAllRows<Record<string, unknown>>((from, to) => supabase
        .from('products')
        // Cost is admin-only (Mason, 2026-10-15): never read from the table; admins add it below.
        .select<string, Record<string, unknown>>(PRICE_LIST_COLUMNS, { count: 'exact' })
        .eq('is_active', true)
        .order('product_name')
        .order('id')
        .range(from, to));
      if (result.error) {
        Sentry.captureException(new Error(result.error.message), { extra: { context: 'price_list_load' } });
      } else {
        // The pages are separate reads, so a product added, renamed or deactivated during them
        // can shift the offsets and skip or repeat a row. Read the active ids again afterwards:
        // the list is accepted only if it has no repeats and exactly the same products as that
        // second read, so a membership change still in effect when the second read runs shows as
        // an error. This is not a transactional snapshot (an off-then-on flip between the reads
        // is not seen).
        const rows = result.data ?? [];
        const recheck = await fetchAllRows<{ id: string }>((from, to) => supabase
          .from('products')
          .select('id', { count: 'exact' })
          .eq('is_active', true)
          .order('id')
          .range(from, to));
        const listIds = new Set(rows.map((r) => r.id as string));
        const recheckIds = new Set((recheck.data ?? []).map((r) => r.id));
        const sameProducts = !recheck.error
          && listIds.size === rows.length
          && recheckIds.size === listIds.size
          && [...listIds].every((id) => recheckIds.has(id));
        if (!sameProducts) {
          Sentry.captureException(new Error('Price list read was not a complete snapshot'), {
            extra: { context: 'price_list_load', rows: rows.length, uniqueIds: listIds.size, recheckRows: recheckIds.size, recheckError: recheck.error?.message },
          });
        } else {
          data = await withAdminCosts('products', rows as Array<Record<string, unknown> & { id: string }>, isAdmin);
        }
      }
    } catch (err) {
      Sentry.captureException(err, { extra: { context: 'price_list_load' } });
    }
    if (requestId !== priceListRequestId.current) return;
    setPriceListPending(false);
    if (!data) {
      setPriceListData([]);
      setPriceListLoaded(false);
      setPriceListError(true);
      toast('error', 'Failed to load price list.');
      return;
    }
    setPriceListError(false);
    setPriceListData(data);
    setPriceListLoaded(true);
  }, [isAdmin, toast]);

  const fetchPostedApplications = useCallback(async () => {
    // PR-07 follow-up: dropped `applicator:profiles(full_name)` embed; applicator
    // names resolved via profile_public_view post-fetch (sales_rep loses
    // profiles SELECT once 20260510999999_profiles_select_tighten lands).
    // U10 (2026-07-06): application_records now carries an applicator_name snapshot
    // (as-of-application, filled for new rows) — prefer it and only fall back to the
    // profiles join for old rows where it's NULL.
    const seq = reportLoadSeq.current;
    const fail = () => {
      setPostedAppsData([]);
      markReportFailed('operational:posted_applications');
      toast('error', 'Failed to load posted applications.');
    };
    type PostedApplicationRow = Record<string, unknown> & {
      customer?: { farm_name?: string };
      field?: { field_name?: string };
      applicator_id?: string | null;
      applicator_name?: string | null;
    };
    // Every posted application in the range, page by page (`id` is the unique last sort
    // key the pager needs); this list used to stop at 500.
    const { data: pages, error } = await fetchAllRows((from, to) => {
      let query = supabase
        .from('application_records')
        .select('id, record_number, application_date, customer:customers(farm_name), field:fields(field_name), applicator_id, applicator_name, applicator_license_number, total_acres, invoice_id, season', { count: 'exact' })
        .not('invoice_id', 'is', null);
      if (startDate) query = query.gte('application_date', startDate);
      if (endDate) query = query.lte('application_date', endDate);
      return query
        .order('application_date', { ascending: false })
        .order('id')
        .range(from, to);
    });
    if (seq !== reportLoadSeq.current) return;
    if (error) { fail(); return; }

    const rows = (pages || []) as unknown as PostedApplicationRow[];

    const applicatorIds = [...new Set(
      rows.filter((r) => !r.applicator_name).map((r) => r.applicator_id).filter(Boolean) as string[]
    )];

    const applicators = await fetchAllRowsForIds(applicatorIds, (idChunk, from, to) => supabase
      .from('profile_public_view')
      .select('id, full_name', { count: 'exact' })
      .in('id', idChunk)
      .order('id')
      .range(from, to));
    if (seq !== reportLoadSeq.current) return;
    // Missing names would show as "Unknown" applicators, as if that were the record.
    if (applicators.error) { fail(); return; }
    const applicatorNameMap: Record<string, string> = Object.fromEntries(
      ((applicators.data || []) as Array<{ id: string; full_name: string }>).map((a) => [a.id, a.full_name])
    );

    setPostedAppsData(rows.map((r) => ({
      ...r,
      customer_name: r.customer?.farm_name || 'Unknown',
      field_name: r.field?.field_name || '-',
      applicator_name: r.applicator_name || (r.applicator_id ? (applicatorNameMap[r.applicator_id] || 'Unknown') : '-'),
    })));
    reportLoaded('operational:posted_applications');
  }, [startDate, endDate, toast, reportLoaded, markReportFailed]);

  // ─── OPERATIONAL parent fetcher ───────────────────────────────
  const fetchOperational = useCallback(async () => {
    const seq = ++reportLoadSeq.current;
    setLoading(true);
    if (operationalTab === 'chemical_history' && chemView === 'purchases') await fetchChemHistory();
    if (operationalTab === 'inventory_cost' && isAdmin) await fetchInventoryCost();
    if (operationalTab === 'stale_costs' && isAdmin) await fetchStaleCosts();
    if (operationalTab === 'near_cost' && isAdmin) await fetchNearCost();
    if (operationalTab === 'price_list') await fetchPriceList();
    if (operationalTab === 'posted_applications') await fetchPostedApplications();
    if (seq === reportLoadSeq.current) setLoading(false);
  }, [operationalTab, chemView, isAdmin, fetchChemHistory, fetchInventoryCost, fetchStaleCosts, fetchNearCost, fetchPriceList, fetchPostedApplications]);

  // ─── Fetch on tab/date change ───────────────────────────────
  useEffect(() => {
    if (category === 'profitability') fetchProfitability();
    if (category === 'financial') fetchFinancial();
    if (category === 'operational') fetchOperational();
  }, [category, profitTab, financialTab, operationalTab, startDate, endDate, grossSalesGroupBy, chemProductId, fetchProfitability, fetchFinancial, fetchOperational]);

  // ─── YEAR-END fetchers / handlers ──────────────────────
  useEffect(() => {
    if (category === 'year_end' && yeCustomerOptions.length === 0) {
      // Every active customer, page by page: this picker used to stop at 1,000.
      fetchAllRows<{ id: string; farm_name: string }>((from, to) => supabase
        .from('customers')
        .select('id, farm_name', { count: 'exact' })
        .eq('is_active', true)
        .order('farm_name')
        .order('id')
        .range(from, to))
        .then(({ data, error }) => {
          // Batch "Generate All" finds customers itself; only the single-customer picker is affected.
          if (error) { toast('error', 'Failed to load the customer list. Reload to try again.'); return; }
          setYeCustomerOptions((data || []).map((r) => ({ id: r.id, name: r.farm_name })));
        });
    }
  }, [category, yeCustomerOptions.length, toast]);

  const handleYeGenerate = async (season: number, options: YearEndSummaryOptions) => {
    setYeLoading(true);
    try {
      if (yeBatchMode) {
        // Batch: page through every recognized invoice so the API row cap cannot
        // silently omit customers as the season grows.
        // No assigned-rep filter (the 2026-10-13 change removed the dead non-admin branch).
        // Generate All is admin-only; reps open any customer's summary in single-customer mode.
        const uniqueIds = await getRecognizedInvoiceCustomerIds(season);
        if (uniqueIds.length === 0) {
          toast('info', `No customers have invoices for season ${season}`);
          setYeLoading(false);
          return;
        }

        toast('info', `Generating ${uniqueIds.length} summary PDF(s)...`);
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
        toast('success', `Generated ${summaries.length} season summary PDF(s)`);
      } else {
        // Single customer
        if (!yeSelectedCustomer) { toast('error', 'Select a customer'); setYeLoading(false); return; }
        const { data, error } = await supabase.rpc('get_customer_year_end_summary', {
          p_customer_id: yeSelectedCustomer,
          p_season: season,
        });
        if (error) throw error;
        await downloadYearEndSummaryPdf(assertRpcResult<YearEndSummaryData>(data, 'get_customer_year_end_summary'), options);
        toast('success', `Season ${season} summary generated`);
      }
      setShowYeDialog(false);
    } catch (err: unknown) {
      const scope = yearEndScopeRefusal(err);
      if (scope) toast('error', scope);
      else {
        Sentry.captureException(toSentryError(err), { extra: { context: 'generate_year_end_summary' } });
        toast('error', sanitizeError(err));
      }
    }
    setYeLoading(false);
  };

  // ─── Commission payment-batch creation ──────────────────────
  const handleMarkPaid = async () => {
    if (selectedCommissions.size === 0) { toast('error', 'Select at least one commission'); return; }
    // Guard rather than assert. Everything below needs the actor id — it is
    // both half the idempotency scope and the p_performed_by the server binds
    // the receipt to — and a non-null assertion on a value the rest of this
    // file treats as nullable would throw a TypeError INSIDE the try, where
    // the catch reports it as a payment attempt of unknown outcome. Refusing
    // up front is the honest answer: nothing was sent.
    const actor = profile;
    if (!actor) { toast('error', 'Your profile is still loading — try again in a moment.'); return; }
    // Only pending commissions can be marked paid
    const selected = visibleCommissions.filter((c) => selectedCommissions.has(c.id));
    const nonPending = selected.filter((c) => c.status !== 'pending');
    if (nonPending.length > 0) {
      toast('error', `${nonPending.length} selected commission(s) are not in 'pending' status — only pending commissions can be marked paid`);
      return;
    }
    setMarkingPaid(true);
    const today = todayInBusinessTz();
    // Hoisted out of the try: one click makes one call PER RECIPIENT, so a
    // refusal on the third recipient leaves the first two genuinely paid. The
    // catch below has to be able to say so instead of claiming nothing happened.
    let totalBatched = 0;
    // Counted BEFORE each call, not after. `totalBatched` only rises once a
    // response comes back, so a recipient whose payment commits but whose
    // response is lost leaves it at zero — and on a single-recipient click that
    // makes a committed batch indistinguishable from nothing having happened.
    let attempted = 0;
    // The scope whose call is in flight right now. A binding refusal poisons
    // exactly this one key and no other, so the catch block needs to know which
    // it was. Declared out here because the catch cannot see the try's scope.
    let scopeInFlight: string | null = null;
    try {
      // Group by recipient — RPC requires all commissions per call belong to same recipient
      const byRecipient = new Map<string, string[]>();
      for (const c of selected) {
        const rid = (c as Record<string, unknown>).recipient_user_id as string;
        if (!byRecipient.has(rid)) byRecipient.set(rid, []);
        byRecipient.get(rid)!.push(c.id);
      }

      // Scopes touched by THIS click, retired together once the whole loop
      // finishes. Retiring inside the loop strands a partial batch: if
      // recipient A succeeds and recipient B times out, dropping A's key means
      // the retry sends A a NEW key, the server refuses A (its commissions are
      // already in a non-voided payment), the loop throws, and B is never
      // reached. Keeping A's key lets the retry replay A's receipt and carry on
      // to B, which is the whole point of retaining a key.
      const scopesThisClick: string[] = [];
      const createdPaymentIds: string[] = [];
      for (const [, ids] of byRecipient) {
        // Sorted and de-duplicated to match the server-side fingerprint, so
        // re-selecting the same commissions in a different order is the same
        // scope here as it is there.
        const scope = `${actor.id}|${[...new Set(ids)].sort().join('-')}`;
        let entry = markPaidKeys.current.get(scope);
        if (!entry) {
          // First attempt for this selection: mint the key and freeze the date
          // with it, so every replay sends the same date the server already
          // fingerprinted.
          entry = { key: generateIdempotencyKey('create_commission_payment', actor.id), date: today };
          markPaidKeys.current.set(scope, entry);
        }
        scopesThisClick.push(scope);
        scopeInFlight = scope;
        attempted += 1;
        const { data, error } = await supabase.rpc('create_commission_payment', {
          p_commission_ids: ids,
          p_payment_method: 'other',
          p_reference: '',
          p_payment_date: entry.date,
          p_notes: 'Quick pay from Reports page',
          p_performed_by: actor.id,
          p_idempotency_key: entry.key,
        });
        if (error) throw new Error(error.message);
        createdPaymentIds.push(assertRpcResult<string>(data, 'create_commission_payment'));
        totalBatched += ids.length;
      }

      // A retained key does not create anything on a retry — it replays the
      // ORIGINAL outcome. So a success here is not proof that a live batch
      // exists: if the first attempt's response was lost and someone then VOIDED
      // that payment, this click replays a receipt pointing at a batch that no
      // longer holds these commissions. Confirm every returned payment is still
      // live before saying the work landed; a row that is voided or missing
      // means those commissions are still unpaid. This read and the message are
      // not one atomic step — a void landing between them still slips past — so
      // it narrows the window rather than closing it, and the refreshed list,
      // not the toast, is the authority on what those batches are now.
      const { data: statusRows, error: statusError } = await supabase
        .from('commission_payments')
        .select('id,status')
        .in('id', createdPaymentIds);
      // A batch that came back VOIDED is a proven reversal. A batch that did not
      // come back at all — because the read failed, or because the row was not
      // returned — proves nothing, and must not be counted as a void: telling the
      // admin a payout was reversed when it may be perfectly intact is its own
      // way of causing a duplicate.
      if (statusError) {
        Sentry.captureException(new Error(statusError.message), { extra: { context: 'mark_commissions_paid_status_readback' } });
      }
      const statusById = new Map<string, string>();
      for (const r of (statusRows || []) as Array<{ id?: string | null; status?: string | null }>) {
        if (r?.id) statusById.set(r.id, String(r.status ?? ''));
      }
      const voidedCount = createdPaymentIds.filter((id) => statusById.get(id) === 'voided').length;
      const unverifiedCount = createdPaymentIds.filter((id) => !statusById.has(id)).length;
      // A batch that came back POSTED is still a success — those commissions
      // are paid — but the plain message below calls every batch "unposted"
      // and tells the admin to go and post it. On a replay that is false: the
      // first attempt's response was lost, another admin posted the resulting
      // batch, and this retry replayed the original receipt. Sending someone
      // to post an already-posted payout is how a second one gets created.
      const postedCount = createdPaymentIds.filter((id) => statusById.get(id) === 'posted').length;

      // Every recipient landed AND its outcome has been read back, so the click
      // is finished and its keys are spent. Retiring them here — not mid-loop,
      // and not before the read above — closes the void-then-repay window for a
      // click that SUCCEEDED: the next click on the same commissions is then a
      // genuinely new request rather than a replay. Doing it before the read
      // would have made the catch block's promise false, since that block tells
      // the admin the keys were kept and the retry will replay them.
      for (const done of scopesThisClick) markPaidKeys.current.delete(done);

      const listIsCurrent = await fetchCommissions();
      if (voidedCount > 0 || unverifiedCount > 0) {
        const parts: string[] = [];
        if (voidedCount > 0) {
          parts.push(`${voidedCount} of ${createdPaymentIds.length} payment batch(es) this click pointed at ${voidedCount === 1 ? 'has' : 'have'} since been voided, so those commissions are still unpaid`);
        }
        if (unverifiedCount > 0) {
          parts.push(`${unverifiedCount} could not be read back just now, so ${unverifiedCount === 1 ? 'its' : 'their'} current state is unconfirmed`);
        }
        toast('warning', `${parts.join('; ')}. Check Commission Payments before marking them paid again.${listIsCurrent ? '' : STALE_COMMISSION_LIST_NOTE}`);
      } else if (postedCount > 0) {
        const remaining = createdPaymentIds.length - postedCount;
        toast('success', `${totalBatched} commission(s) are in ${createdPaymentIds.length} payment batch(es). ${postedCount} ${postedCount === 1 ? 'is' : 'are'} already posted — nothing further to do for ${postedCount === 1 ? 'that one' : 'those'}${remaining > 0 ? `; review and post the remaining ${remaining} in Commission Payments` : ''}.${listIsCurrent ? '' : STALE_COMMISSION_LIST_NOTE}`);
        logActivity({ event: 'commission_payment_batch_created', description: `${totalBatched} commission(s) in ${createdPaymentIds.length} payment batch(es) via Reports (${postedCount} already posted)`, performedBy: actor.id });
      } else {
        toast('success', `${totalBatched} commission(s) added to ${byRecipient.size} unposted payment batch${byRecipient.size > 1 ? 'es' : ''}. Review and post ${byRecipient.size > 1 ? 'them' : 'it'} in Commission Payments.`);
        logActivity({ event: 'commission_payment_batch_created', description: `${totalBatched} commission(s) added to unposted payment batches via Reports`, performedBy: actor.id });
      }
    } catch (err: unknown) {
      // Payouts are off until M16 (20270309010000): a definite refusal, nothing was created or paid.
      if (totalBatched === 0 && isCommissionPayoutsOff(err)) {
        toast('error', sanitizeError(err));
        return;
      }
      // Backstop only. The scoping above should make a binding refusal
      // unreachable from this page, so if one arrives the scope and the server
      // fingerprint have drifted apart — drop the one key that was refused so
      // the admin is not locked out of quick-pay, and report how far the loop
      // got.
      //
      // Only that one. Clearing the whole map also threw away the keys of
      // recipients this same click had ALREADY paid, which is the exact partial
      // batch the design above exists to protect: recipient A lands, recipient B
      // is refused, and a cleared map sends A a NEW key on the retry, which the
      // server refuses because A's commissions already sit in a live payment —
      // so the loop dies before it ever reaches B and the admin cannot finish
      // the action without editing the selection by hand. It also discarded keys
      // belonging to entirely unrelated earlier clicks.
      const rejection = getIdempotencyBindingRejection(err);
      if (rejection) {
        if (scopeInFlight) markPaidKeys.current.delete(scopeInFlight);
        Sentry.captureException(toSentryError(err), { extra: { context: `mark_commissions_paid_${rejection}_mismatch` } });
        const refusalListIsCurrent = await fetchCommissions();
        // Never claim "nothing was created" outright — recipients processed
        // before the refusal really were paid, and telling the admin otherwise
        // invites a duplicate batch. Even with totalBatched at zero the database
        // only proved that THIS attempt did no new work: the refusal means a
        // receipt already existed under this key, and that receipt can point at
        // a batch an earlier attempt committed. So the zero case says "nothing
        // new", never "no batch exists", and still sends the admin to look.
        toast('warning', totalBatched > 0
          ? `That retry could not be matched to this request. ${totalBatched} commission(s) were already added to a payment batch before it stopped — check Commission Payments before trying again.${refusalListIsCurrent ? '' : STALE_COMMISSION_LIST_NOTE}`
          : `That retry could not be matched to this request, so nothing new was created by this attempt — but an earlier attempt may already have created a batch. Check Commission Payments before trying again.${refusalListIsCurrent ? '' : STALE_COMMISSION_LIST_NOTE}`);
      } else {
        Sentry.captureException(toSentryError(err), { extra: { context: 'mark_commissions_paid' } });
        // Ordinary failure (timeout, network, a server guard). Earlier recipients
        // in this same click may already be batched, so refresh the list BEFORE
        // saying anything and name how many landed — a bare error message reads
        // as "nothing happened" and invites a duplicate batch. The keys for this
        // click are deliberately NOT retired here: retrying replays them.
        const genericListIsCurrent = await fetchCommissions();
        const detail = err instanceof Error ? err.message : 'Failed to update commissions';
        // Three different situations, and only the third may say nothing
        // happened. `totalBatched` counts CONFIRMED recipients, so the recipient
        // this stopped on is unaccounted for either way — a lost response on a
        // committed payment looks exactly like a failure. Refreshing does not
        // settle it: a new batch leaves the commissions 'pending', so this list
        // looks the same whether or not one was created. Commission Payments is
        // the only place that answers the question, so send the admin there
        // whenever a call actually went out.
        toast('error', totalBatched > 0
          ? `${detail} — ${totalBatched} commission(s) were already added to a payment batch before it stopped, and the one it stopped on may have been added too. Check Commission Payments before trying again.${genericListIsCurrent ? '' : STALE_COMMISSION_LIST_NOTE}`
          : attempted > 0
            ? `${detail} — a payment batch may still have been created. Check Commission Payments before trying again.${genericListIsCurrent ? '' : STALE_COMMISSION_LIST_NOTE}`
            : detail);
      }
    } finally {
      // In a finally, not after the catch: both recovery paths above await
      // fetchCommissions(), and a throw from either would otherwise leave this
      // flag set and Mark Paid disabled until a reload.
      setMarkingPaid(false);
    }
  };

  const toggleCommissionSelect = (id: string) => {
    setSelectedCommissions((prev) => {
      const next = new Set(prev);
      if (next.has(id)) { next.delete(id); } else { next.add(id); }
      return next;
    });
  };

  const toggleSelectAll = () => {
    const pendingIds = visibleCommissions.filter((c) => c.status === 'pending').map((c) => c.id);
    setSelectedCommissions(selectedCommissions.size === pendingIds.length && pendingIds.length > 0 ? new Set() : new Set(pendingIds));
  };

  // ─── Date preset helper ─────────────────────────────────────
  const applyPreset = (preset: string) => {
    if (preset === 'all') { setStartDate(''); setEndDate(''); }
    else { const { start, end } = getPresetDates(preset); setStartDate(start); setEndDate(end); }
  };

  // The date preset the current range matches (the Sales view marks it), or null for a custom range.
  const activePreset = !startDate && !endDate ? 'all'
    : DATE_PRESETS.find((p) => p.key !== 'all' && getPresetDates(p.key).start === startDate && getPresetDates(p.key).end === endDate)?.key ?? null;

  // The Sales view needs a date range, so opening it with both dates blank starts on This Season rather than an empty
  // "Pick a start and end date". Only when the view opens: a range the user changes or clears afterwards is left alone.
  useEffect(() => {
    if (category === 'operational' && operationalTab === 'chemical_history' && chemView === 'sales' && !startDate && !endDate) applyPreset('this_season');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [category, operationalTab, chemView]);

  // ─── Formatting ─────────────────────────────────────────────
  const fmt = (n: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(n);

  // ─── CSV export (profitability) ─────────────────────────────
  const handleProfitCSV = () => {
    if (!isAdmin && ADMIN_ONLY_PROFIT_TABS.has(profitTab)) return;
    if (profitTab === 'customer') {
      exportToCSV(customerData, [
        { key: 'farm_name', header: 'Customer' },
        { key: 'total_revenue', header: 'Booked Sales', format: fmtCSV },
        { key: 'total_profit', header: 'Profit', format: fmtCSV },
        { key: 'margin_pct', header: 'Margin %', format: (v) => `${Number(v).toFixed(1)}%` },
        { key: 'order_count', header: 'Orders' },
      ], 'customer_profitability');
    } else if (profitTab === 'product') {
      exportToCSV(productData, [
        { key: 'product_name', header: 'Product' },
        { key: 'total_revenue', header: 'Booked Sales', format: fmtCSV },
        { key: 'total_profit', header: 'Profit', format: fmtCSV },
        { key: 'units_sold', header: 'Units Sold' },
        { key: 'margin_pct', header: 'Margin %', format: (v) => `${Number(v).toFixed(1)}%` },
      ], 'product_profitability');
    } else if (profitTab === 'commission') {
      exportToCSV(visibleCommissions, [
        { key: 'order_date', header: 'Date', format: fmtDateCSV },
        { key: 'recipient', header: 'Recipient' },
        { key: 'commission_amount', header: 'Commission', format: fmtCSV },
        { key: 'split_percentage', header: 'Split %', format: (v) => `${v}%` },
        ...(isAdmin ? [{ key: 'order_profit', header: 'Order Profit', format: fmtCSV }] : []),
        { key: 'status', header: 'Status' },
        { key: 'paid_date', header: 'Paid Date', format: fmtDateCSV },
      ], 'commissions');
    } else if (profitTab === 'revenue') {
      exportToCSV(revenueData, [
        { key: 'month', header: 'Month' },
        { key: 'revenue', header: 'Booked Sales', format: fmtCSV },
        { key: 'profit', header: 'Profit', format: fmtCSV },
        { key: 'orders', header: 'Orders' },
      ], 'revenue_summary');
    }
    toast('success', 'Report exported');
  };

  // ─── Generic CSV/PDF export for financial/operational ───────
  const handleFinancialCSV = () => {
    if (!isAdmin && ADMIN_ONLY_FINANCIAL_TABS.has(financialTab)) return;
    if (financialTab === 'pnl') {
      exportToCSV(pnlData as unknown as Record<string, unknown>[], [
        { key: 'line_item', header: 'Line Item' },
        { key: 'amount', header: 'Amount', format: fmtCSV },
        { key: 'pct_of_revenue', header: '% of Revenue', format: (v) => `${Number(v).toFixed(1)}%` },
      ], 'bottom_line_pnl');
    } else if (financialTab === 'gross_sales') {
      exportToCSV(grossSalesData as unknown as Record<string, unknown>[], [
        { key: 'group_name', header: grossSalesGroupBy.charAt(0).toUpperCase() + grossSalesGroupBy.slice(1) },
        { key: 'total_revenue', header: 'Booked Sales', format: fmtCSV },
        { key: 'total_cost', header: 'COGS', format: fmtCSV },
        { key: 'gross_profit', header: 'Gross Profit', format: fmtCSV },
        { key: 'margin_pct', header: 'Margin %', format: (v) => `${Number(v).toFixed(1)}%` },
        { key: 'order_count', header: 'Orders' },
      ], `gross_sales_by_${grossSalesGroupBy}`);
    } else if (financialTab === 'customer_balance') {
      // Customers that cannot be shown as of this date stay in the file, with blank amounts.
      const blankIfFlagged = (format: (v: unknown) => string) => (v: unknown) => (v === null || v === undefined ? '' : format(v));
      exportToCSV([...custBalanceData, ...custBalanceUnavailable] as unknown as Record<string, unknown>[], [
        { key: 'farm_name', header: 'Customer' },
        { key: 'total_invoiced', header: 'Invoiced', format: blankIfFlagged(fmtCSV) },
        { key: 'total_paid', header: 'Paid', format: blankIfFlagged(fmtCSV) },
        { key: 'outstanding_balance', header: 'Balance', format: blankIfFlagged(fmtCSV) },
        { key: 'open_credit', header: 'Credit Available', format: blankIfFlagged(fmtCSV) },
        { key: 'invoice_count', header: 'Invoices' },
        { key: 'oldest_unpaid_date', header: 'Oldest Unpaid', format: fmtDateCSV },
        {
          key: 'unavailable_reason',
          header: 'Note',
          format: (v) => (v ? `Cannot be shown as of this date: ${unavailableReasonText(String(v))}` : ''),
        },
      ], 'customer_balance_listing');
    } else if (financialTab === 'commission_balance' && isAdmin) {
      if (!commissionExportReady) {
        toast('error', 'Commission export unavailable until the report finishes loading for the selected date.');
        return;
      }
      exportToCSV(commBalanceData as unknown as Record<string, unknown>[], [
        { key: 'recipient_name', header: 'Salesperson' },
        { key: 'total_earned', header: 'Earned', format: formatExactUSD },
        { key: 'total_paid', header: 'Paid', format: formatExactUSD },
        { key: 'outstanding_balance', header: 'Outstanding', format: formatExactUSD },
        { key: 'pending_count', header: 'Pending' },
        { key: 'paid_count', header: 'Paid Count' },
      ], `commission_balance_as_of_${commissionAsOfDate}`);
    }
    toast('success', 'Report exported');
  };

  const handleOperationalCSV = () => {
    if (!isAdmin && ADMIN_ONLY_OPERATIONAL_TABS.has(operationalTab)) return;
    if (operationalTab === 'chemical_history') {
      exportToCSV(chemHistoryData as unknown as Record<string, unknown>[], [
        { key: 'transaction_date', header: 'Date', format: fmtDateCSV },
        { key: 'transaction_type', header: 'Type' },
        { key: 'reference_number', header: 'Reference' },
        { key: 'customer_name', header: 'Customer/Vendor' },
        { key: 'quantity', header: 'Qty' },
        { key: 'unit', header: 'Unit' },
        // Blank, not $0.00, where a non-admin's purchase price is withheld.
        { key: 'unit_price', header: 'Price', format: (v) => (v == null ? '' : fmtCSV(v)) },
        { key: 'total_amount', header: 'Total', format: (v) => (v == null ? '' : fmtCSV(v)) },
      ], 'chemical_history');
    } else if (operationalTab === 'inventory_cost') {
      // Left-out rows carry no value, so the column sums to the total on screen (KI-135).
      exportToCSV(inventoryCostData.map((r) => {
        const leftOut = inventoryRowLeftOut(r.quantity_available, r.unit_cost);
        return { ...r, total_cost_value: leftOut ? null : r.total_cost_value, in_total: leftOut ? `No - ${leftOut}` : 'Yes' };
      }) as unknown as Record<string, unknown>[], [
        { key: 'product_name', header: 'Product' },
        { key: 'sku', header: 'SKU' },
        { key: 'category', header: 'Category' },
        { key: 'location', header: 'Location' },
        { key: 'quantity_available', header: 'Qty Available' },
        { key: 'unit_cost', header: 'Unit Cost', format: fmtCSV },
        { key: 'total_cost_value', header: 'Total Value', format: (v) => (v == null ? '' : fmtCSV(v)) },
        { key: 'in_total', header: 'In Total' },
        { key: 'below_reorder', header: 'Below Reorder', format: (v) => v ? 'Yes' : 'No' },
      ], 'inventory_cost');
    } else if (operationalTab === 'stale_costs') {
      if (staleCostData.length === 0) {
        toast('info', 'No stale costs to export.');
        return;
      }
      exportToCSV(staleCostData, [
        { key: 'product_name', header: 'Product' },
        { key: 'sku', header: 'SKU' },
        { key: 'category', header: 'Category' },
        { key: 'vendor', header: 'Vendor' },
        { key: 'current_cost', header: 'Cost', format: (v) => (v == null ? '' : fmtCSV(v)) },
        { key: 'cost_as_of', header: 'Cost As Of', format: (v) => (v == null ? '' : String(v)) },
        { key: 'cost_age_days', header: 'Days Old', format: (v) => (v == null ? 'Unknown' : String(v)) },
      ], `stale_costs_over_${staleCostAge}_days`);
    } else if (operationalTab === 'near_cost') {
      if (nearCostData.length === 0) {
        toast('info', 'No near-cost prices to export.');
        return;
      }
      const price = (v: unknown) => (v == null ? '' : fmtCSV(v));
      exportToCSV(nearCostData, [
        { key: 'product_name', header: 'Product' },
        { key: 'sku', header: 'SKU' },
        { key: 'category', header: 'Category' },
        { key: 'vendor', header: 'Vendor' },
        { key: 'current_cost', header: 'Cost', format: price },
        { key: 'tier1_price', header: 'Tier 1', format: price },
        { key: 'tier2_price', header: 'Tier 2', format: price },
        { key: 'tier3_price', header: 'Tier 3', format: price },
        { key: 'near_cost_tiers', header: 'Tiers At 1% Margin Or Less' },
        { key: 'lowest_margin_bp', header: 'Lowest Margin (Of Price)', format: (v) => formatMarginBasisPoints(v as number | null) },
      ], 'near_cost_prices');
    } else if (operationalTab === 'price_list') {
      if (!priceListExportReady) {
        toast('error', 'Price list export unavailable until the full list loads.');
        return;
      }
      exportToCSV(priceListData, [
        { key: 'product_name', header: 'Product' },
        { key: 'sku', header: 'SKU' },
        { key: 'category', header: 'Category' },
        { key: 'vendor', header: 'Vendor' },
        ...(isAdmin ? [{ key: 'current_cost', header: 'Cost', format: formatProductMoneyCSV }] : []),
        { key: 'tier1_price', header: 'Tier 1', format: formatProductMoneyCSV },
        { key: 'tier2_price', header: 'Tier 2', format: formatProductMoneyCSV },
        { key: 'tier3_price', header: 'Tier 3', format: formatProductMoneyCSV },
      ], 'price_list_internal');
    }
    toast('success', 'Report exported');
  };

  const handleCommissionPaymentDetailCSV = () => {
    if (!isAdmin) return;
    if (!commissionExportReady) {
      toast('error', 'Payment detail export unavailable until the report finishes loading for the selected date.');
      return;
    }
    exportToCSV(commPaymentDetailData as unknown as Record<string, unknown>[], [
      { key: 'payment_number', header: 'Payment Number' },
      { key: 'payment_date', header: 'Payment Date', format: fmtDateCSV },
      { key: 'recipient_name', header: 'Recipient' },
      { key: 'source_type', header: 'Source Type' },
      { key: 'source_number', header: 'Source Number' },
      { key: 'customer_name', header: 'Customer' },
      { key: 'commission_order_date', header: 'Commission Date', format: fmtDateCSV },
      { key: 'settled_amount', header: 'Settled Amount', format: formatExactUSD },
    ], `commission_payment_detail_as_of_${commissionAsOfDate}`);
    toast('success', 'Payment detail exported');
  };

  // ─── Column definitions ─────────────────────────────────────
  const customerCols: Column<CustomerProfit>[] = [
    { key: 'farm_name', header: 'Customer', sortable: true, render: (r) => <span className="font-medium text-nav-dark">{r.farm_name}</span> },
    { key: 'total_revenue', header: 'Booked Sales', sortable: true, render: (r) => <span className="font-mono">{fmt(r.total_revenue)}</span> },
    { key: 'total_profit', header: 'Profit', sortable: true, render: (r) => <span className="font-mono text-crx-green">{fmt(r.total_profit)}</span> },
    { key: 'margin_pct', header: 'Margin', sortable: true, render: (r) => `${r.margin_pct.toFixed(1)}%` },
    { key: 'order_count', header: 'Orders', sortable: true },
  ];

  const productCols: Column<ProductProfit>[] = [
    { key: 'product_name', header: 'Product', sortable: true, render: (r) => <span className="font-medium text-nav-dark">{r.product_name}</span> },
    { key: 'total_revenue', header: 'Booked Sales', sortable: true, render: (r) => <span className="font-mono">{fmt(r.total_revenue)}</span> },
    { key: 'total_profit', header: 'Profit', sortable: true, render: (r) => <span className="font-mono text-crx-green">{fmt(r.total_profit)}</span> },
    { key: 'units_sold', header: 'Units Sold', sortable: true },
    { key: 'margin_pct', header: 'Margin', sortable: true, render: (r) => `${r.margin_pct.toFixed(1)}%` },
  ];

  const commissionCols: Column<CommissionRow>[] = [
    ...(isAdmin ? [{
      key: '_select' as keyof CommissionRow,
      header: (
        <input type="checkbox" checked={selectedCommissions.size > 0 && selectedCommissions.size === visibleCommissions.filter((c) => c.status === 'pending').length} onChange={toggleSelectAll} aria-label="Select all pending commissions" className="w-4 h-4 rounded border-gray-300 text-crx-green focus:ring-crx-green" />
      ) as unknown as string,
      render: (r: CommissionRow) => r.status === 'pending' ? (
        <input type="checkbox" checked={selectedCommissions.has(r.id)} onChange={() => toggleCommissionSelect(r.id)} aria-label={`Select commission for ${r.recipient}`} className="w-4 h-4 rounded border-gray-300 text-crx-green focus:ring-crx-green" />
      ) : null,
    } as Column<CommissionRow>] : []),
    { key: 'order_date', header: 'Date', sortable: true, render: (r) => parseLocalDate(r.order_date).toLocaleDateString() },
    { key: 'recipient', header: 'Recipient', sortable: true, render: (r) => <span className="font-medium text-nav-dark">{r.recipient}</span> },
    { key: 'commission_amount', header: 'Commission', sortable: true, render: (r) => <span className="font-mono font-medium">{fmt(r.commission_amount)}</span> },
    { key: 'split_percentage', header: 'Split %', sortable: true, render: (r) => `${r.split_percentage}%` },
    ...(isAdmin ? [{ key: 'order_profit', header: 'Order Profit', sortable: true, render: (r: CommissionRow) => <span className="font-mono">{fmt(r.order_profit)}</span> } as Column<CommissionRow>] : []),
    { key: 'status', header: 'Status', render: (r) => <Badge variant={statusToBadgeVariant[r.status] || 'default'}>{r.status}</Badge> },
    { key: 'paid_date', header: 'Paid', sortable: true, render: (r) => r.paid_date ? parseLocalDate(r.paid_date).toLocaleDateString() : '-' },
  ];

  const revenueCols: Column<RevenueSummary>[] = [
    { key: 'month', header: 'Month', sortable: true },
    { key: 'revenue', header: 'Booked Sales', sortable: true, render: (r) => <span className="font-mono">{fmt(r.revenue)}</span> },
    { key: 'profit', header: 'Profit', sortable: true, render: (r) => <span className="font-mono text-crx-green">{fmt(r.profit)}</span> },
    { key: 'orders', header: 'Orders', sortable: true },
  ];

  const pnlCols: Column<PnLRow>[] = [
    { key: 'line_item', header: 'Line Item', render: (r) => <span className={r.line_item === 'Net Profit' || r.line_item === 'Revenue' ? 'font-bold text-nav-dark' : ''}>{r.line_item}</span> },
    { key: 'amount', header: 'Amount', render: (r) => <span className={`font-mono ${r.line_item === 'Net Profit' ? 'text-crx-green font-bold text-lg' : ''}`}>{fmt(r.amount)}</span> },
    { key: 'pct_of_revenue', header: '% of Revenue', render: (r) => `${r.pct_of_revenue.toFixed(1)}%` },
  ];

  const grossSalesCols: Column<GrossSalesRow>[] = [
    { key: 'group_name', header: grossSalesGroupBy.charAt(0).toUpperCase() + grossSalesGroupBy.slice(1), sortable: true, render: (r) => <span className="font-medium text-nav-dark">{r.group_name}</span> },
    { key: 'total_revenue', header: 'Booked Sales', sortable: true, render: (r) => <span className="font-mono">{fmt(r.total_revenue)}</span> },
    { key: 'total_cost', header: 'COGS', sortable: true, render: (r) => <span className="font-mono">{fmt(r.total_cost)}</span> },
    { key: 'gross_profit', header: 'Gross Profit', sortable: true, render: (r) => <span className="font-mono text-crx-green">{fmt(r.gross_profit)}</span> },
    { key: 'margin_pct', header: 'Margin', sortable: true, render: (r) => `${r.margin_pct.toFixed(1)}%` },
    { key: 'order_count', header: 'Orders', sortable: true },
  ];

  const custUnavailableItem = (r: (typeof custBalanceUnavailable)[number]) => (
    <li key={r.customer_id}><span className="font-medium">{r.farm_name}</span>{' — '}{unavailableReasonText(r.unavailable_reason)}</li>
  );

  const custBalanceCols: Column<CustomerBalanceRow>[] = [
    { key: 'farm_name', header: 'Customer', sortable: true, render: (r) => <span className="font-medium text-nav-dark">{r.farm_name}</span> },
    { key: 'total_invoiced', header: 'Invoiced', sortable: true, render: (r) => <span className="font-mono">{fmt(r.total_invoiced)}</span> },
    { key: 'total_paid', header: 'Paid', sortable: true, render: (r) => <span className="font-mono">{fmt(r.total_paid)}</span> },
    { key: 'outstanding_balance', header: 'Balance', sortable: true, render: (r) => <span className={`font-mono font-bold ${r.outstanding_balance > 0 ? 'text-red-600' : 'text-crx-green'}`}>{fmt(r.outstanding_balance)}</span> },
    { key: 'open_credit', header: 'Credit Available', sortable: true, render: (r) => r.open_credit > 0 ? <span className="font-mono text-amber-600">{fmt(r.open_credit)}</span> : <span className="text-secondary">—</span> },
    { key: 'invoice_count', header: 'Invoices', sortable: true },
    { key: 'oldest_unpaid_date', header: 'Oldest Unpaid', sortable: true, render: (r) => r.oldest_unpaid_date ? new Date(r.oldest_unpaid_date + 'T00:00:00').toLocaleDateString() : '-' },
  ];

  const commBalanceCols: Column<CommissionBalanceRow>[] = [
    { key: 'recipient_name', header: 'Salesperson', sortable: true, render: (r) => <span className="font-medium text-nav-dark">{r.recipient_name}</span> },
    { key: 'total_earned', header: 'Total Earned', sortable: true, render: (r) => <span className="font-mono">{formatExactUSD(r.total_earned)}</span> },
    { key: 'total_paid', header: 'Total Paid', sortable: true, render: (r) => <span className="font-mono">{formatExactUSD(r.total_paid)}</span> },
    { key: 'outstanding_balance', header: 'Outstanding', sortable: true, render: (r) => <span className={`font-mono font-bold ${r.outstanding_balance > 0 ? 'text-amber-600' : 'text-crx-green'}`}>{formatExactUSD(r.outstanding_balance)}</span> },
    { key: 'pending_count', header: 'Pending', sortable: true },
    { key: 'paid_count', header: 'Paid', sortable: true },
  ];

  const commPaymentDetailCols: Column<CommissionPaymentDetailRow>[] = [
    { key: 'payment_number', header: 'Payment #', sortable: true, render: (r) => <span className="font-medium text-nav-dark">{r.payment_number}</span> },
    { key: 'payment_date', header: 'Payment Date', sortable: true, render: (r) => parseLocalDate(r.payment_date).toLocaleDateString() },
    { key: 'recipient_name', header: 'Recipient', sortable: true },
    { key: 'source_number', header: 'Order / Job', sortable: true, render: (r) => `${r.source_type}: ${r.source_number}` },
    { key: 'customer_name', header: 'Customer', sortable: true },
    { key: 'commission_order_date', header: 'Commission Date', sortable: true, render: (r) => parseLocalDate(r.commission_order_date).toLocaleDateString() },
    { key: 'settled_amount', header: 'Settled', sortable: true, render: (r) => <span className="font-mono font-medium">{formatExactUSD(r.settled_amount)}</span> },
  ];

  const chemHistoryCols: Column<ChemicalHistoryRow>[] = [
    { key: 'transaction_date', header: 'Date', sortable: true, render: (r) => new Date(r.transaction_date + 'T00:00:00').toLocaleDateString() },
    { key: 'transaction_type', header: 'Type', render: (r) => <Badge variant={r.transaction_type === 'Sale' ? 'success' : 'info'}>{r.transaction_type}</Badge> },
    { key: 'reference_number', header: 'Reference', render: (r) => <span className="font-medium text-nav-dark">{r.reference_number}</span> },
    { key: 'customer_name', header: 'Customer/Vendor', sortable: true },
    { key: 'quantity', header: 'Qty', sortable: true, render: (r) => `${r.quantity} ${r.unit || ''}` },
    { key: 'unit_price', header: 'Unit Price', render: (r) => <span className="font-mono">{r.unit_price == null ? '—' : fmt(r.unit_price)}</span> },
    { key: 'total_amount', header: 'Total', sortable: true, render: (r) => <span className="font-mono">{r.total_amount == null ? '—' : fmt(r.total_amount)}</span> },
  ];

  const inventoryCostCols: Column<InventoryCostRow>[] = [
    { key: 'product_name', header: 'Product', sortable: true, render: (r) => <span className="font-medium text-nav-dark">{r.product_name}</span> },
    { key: 'sku', header: 'SKU' },
    { key: 'category', header: 'Category', sortable: true },
    { key: 'location', header: 'Location', sortable: true, render: (r) => r.location ?? <span className="text-secondary">No stock record</span> },
    { key: 'quantity_available', header: 'Qty', sortable: true },
    { key: 'net_available', header: 'Net Available', sortable: true, render: (r) => <span className="font-mono">{r.net_available}</span> },
    { key: 'unit_cost', header: 'Unit Cost', render: (r) => <span className="font-mono">{fmt(r.unit_cost)}</span> },
    { key: 'total_cost_value', header: 'Total Value', sortable: true, render: (r) => {
      const leftOut = inventoryRowLeftOut(r.quantity_available, r.unit_cost);
      return leftOut ? <span className="text-xs text-secondary">{leftOut === 'below zero' ? 'Below zero, not counted' : leftOut === 'no cost' ? 'No cost, value unknown' : 'Unreadable quantity'}</span> : <span className="font-mono font-medium">{fmt(r.total_cost_value)}</span>;
    } },
    { key: 'below_reorder', header: 'Status', render: (r) => r.below_reorder ? <Badge variant="error">Low Stock</Badge> : <Badge variant="success">OK</Badge> },
  ];

  const staleCostCols: Column<StaleCostRow>[] = [
    { key: 'product_name', header: 'Product', sortable: true, render: (r) => <span className="font-medium text-nav-dark">{r.product_name}</span> },
    { key: 'sku', header: 'SKU' },
    { key: 'category', header: 'Category', sortable: true },
    { key: 'vendor', header: 'Vendor', sortable: true },
    // Cents shown: a cost that moved by cents must not look unchanged (this page's fmt rounds to dollars).
    { key: 'current_cost', header: 'Cost', render: (r) => <span className="font-mono">{r.current_cost != null ? formatUSD(r.current_cost) : '-'}</span> },
    // Not sortable: the list comes oldest first with undated costs on top, and a sort would put them last.
    { key: 'cost_as_of', header: 'Cost As Of', render: (r) => (r.cost_as_of ? parseLocalDate(r.cost_as_of).toLocaleDateString() : <Badge variant="warning">Unknown</Badge>) },
    { key: 'cost_age_days', header: 'Days Old', render: (r) => <span className="font-mono">{r.cost_age_days ?? '—'}</span> },
  ];

  // Cents shown, as on Stale Costs: $6.46 and $6.47 on a $6.40 cost fall either side of 1%.
  const nearCostPrice = (v: number | null) => <span className="font-mono">{v != null ? formatUSD(v) : '-'}</span>;
  const nearCostCols: Column<NearCostReportRow>[] = [
    { key: 'product_name', header: 'Product', sortable: true, render: (r) => <span className="font-medium text-nav-dark">{r.product_name}</span> },
    { key: 'sku', header: 'SKU' },
    { key: 'category', header: 'Category', sortable: true },
    { key: 'vendor', header: 'Vendor', sortable: true },
    { key: 'current_cost', header: 'Cost', render: (r) => nearCostPrice(r.current_cost) },
    { key: 'tier1_price', header: 'Tier 1', render: (r) => nearCostPrice(r.tier1_price) },
    { key: 'tier2_price', header: 'Tier 2', render: (r) => nearCostPrice(r.tier2_price) },
    { key: 'tier3_price', header: 'Tier 3', render: (r) => nearCostPrice(r.tier3_price) },
    { key: 'near_cost_tiers', header: 'Tiers At 1% Margin Or Less' },
    // Not sortable: the list comes worst first.
    { key: 'lowest_margin_bp', header: 'Lowest Margin (Of Price)', render: (r) => <span className={`font-mono ${r.lowest_margin_bp === null || r.lowest_margin_bp < 0 ? 'text-red-700' : ''}`}>{formatMarginBasisPoints(r.lowest_margin_bp)}</span> },
  ];

  const priceListCols: Column<Record<string, unknown>>[] = [
    { key: 'product_name', header: 'Product', sortable: true, render: (r) => <span className="font-medium text-nav-dark">{r.product_name as string}</span> },
    { key: 'sku', header: 'SKU' },
    { key: 'category', header: 'Category', sortable: true },
    { key: 'vendor', header: 'Vendor', sortable: true },
    ...(isAdmin ? [{ key: 'current_cost', header: 'Cost', render: (r: Record<string, unknown>) => <span className="font-mono">{r.current_cost != null ? fmt(r.current_cost as number) : '-'}</span> } as Column<Record<string, unknown>>] : []),
    { key: 'tier1_price', header: 'Tier 1', render: (r) => <span className="font-mono">{r.tier1_price != null ? fmt(r.tier1_price as number) : '-'}</span> },
    { key: 'tier2_price', header: 'Tier 2', render: (r) => <span className="font-mono">{r.tier2_price != null ? fmt(r.tier2_price as number) : '-'}</span> },
    { key: 'tier3_price', header: 'Tier 3', render: (r) => <span className="font-mono">{r.tier3_price != null ? fmt(r.tier3_price as number) : '-'}</span> },
  ];

  const postedAppsCols: Column<Record<string, unknown>>[] = [
    { key: 'application_date', header: 'Date', sortable: true, render: (r) => new Date((r.application_date as string) + 'T00:00:00').toLocaleDateString() },
    { key: 'record_number', header: 'Record #', render: (r) => <span className="font-medium text-nav-dark">{r.record_number as string}</span> },
    { key: 'customer_name', header: 'Customer', sortable: true },
    { key: 'field_name', header: 'Field' },
    { key: 'applicator_name', header: 'Applicator' },
    { key: 'total_acres', header: 'Acres', sortable: true },
    { key: 'season', header: 'Season' },
  ];

  // Unpaid commission total, summed in whole cents. An amount that is not an exact
  // whole-cent decimal makes the total unknown (shown as a dash), never a guessed number.
  // The report on screen, as recorded in failedReports, and whether its last load failed.
  const currentReportKey = category === 'profitability' ? `profitability:${profitTab}`
    : category === 'financial' ? `financial:${financialTab}`
      : category === 'operational' ? `operational:${operationalTab}`
        : category;
  const reportFailed = failedReports.has(currentReportKey);
  const reportFailedBanner = reportFailed && (
    <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
      This report could not be loaded completely, so it is not shown and cannot be exported. Reload to try again.
    </div>
  );

  const unpaidTotalCents = failedReports.has('profitability:commission') ? null : visibleCommissions
    .filter((c) => c.status === 'pending')
    .reduce<number | null>((sum, c) => {
      if (sum === null) return null;
      const text = String(c.commission_amount);
      if (!/^-?\d+(\.\d{1,2})?$/.test(text)) return null;
      const cents = parseDollarsToCentsSigned(text);
      return cents === null ? null : sum + cents;
    }, 0);

  const categories: { key: Category; label: string }[] = [
    { key: 'profitability', label: 'Profitability' },
    { key: 'logbook', label: 'Application Logbook' },
    { key: 'financial', label: 'Financial' },
    { key: 'operational', label: 'Operational' },
    { key: 'year_end', label: 'Year-End Summaries' },
  ];

  const profitTabs = ([
    { key: 'customer', label: 'By Customer' },
    { key: 'product', label: 'By Product' },
    { key: 'commission', label: 'Commissions' },
    { key: 'revenue', label: 'Booked Sales Summary' },
  ] as { key: ProfitTab; label: string }[]).filter((t) => isAdmin || !ADMIN_ONLY_PROFIT_TABS.has(t.key));

  const financialTabs = ([
    { key: 'pnl', label: 'P&L' },
    { key: 'gross_sales', label: 'Gross Sales' },
    { key: 'customer_balance', label: 'Customer Balance' },
    { key: 'commission_balance', label: 'Commission Balance' },
  ] as { key: FinancialTab; label: string }[]).filter((t) => isAdmin || !ADMIN_ONLY_FINANCIAL_TABS.has(t.key));

  const operationalTabs = ([
    { key: 'inventory_cost', label: 'Inventory Cost' },
    { key: 'stale_costs', label: 'Stale Costs' },
    { key: 'near_cost', label: 'Near-Cost Prices' },
    { key: 'chemical_history', label: 'Chemical History' },
    { key: 'posted_applications', label: 'Posted Applications' },
    { key: 'price_list', label: 'Price List' },
  ] as { key: OperationalTab; label: string }[]).filter((t) => isAdmin || !ADMIN_ONLY_OPERATIONAL_TABS.has(t.key));

  // ─── Date filter bar (shared across profitability/financial/operational)
  const dateFilterBar = (onCSV: () => void, csvDisabled = false) => (
    <Card>
      <div className="flex flex-wrap items-end gap-3">
        {category === 'operational' && operationalTab === 'inventory_cost' ? (
          <p className="py-2 text-sm text-secondary">Stock as of when this report loaded. Dates don't apply to this report.</p>
        ) : (<>
        <div>
          <label className="block text-xs font-medium text-secondary mb-1">Start Date</label>
          <input type="date" aria-label="Start Date" value={startDate} onChange={(e) => setStartDate(e.target.value)} className="px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green" />
        </div>
        <div>
          <label className="block text-xs font-medium text-secondary mb-1">End Date</label>
          <input type="date" aria-label="End Date" value={endDate} onChange={(e) => setEndDate(e.target.value)} className="px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green" />
        </div>
        <div className="flex gap-1.5">
          {[
            { key: 'all', label: 'All Time' },
            { key: 'this_season', label: 'This Season' },
            { key: 'last_season', label: 'Last Season' },
            { key: 'ytd', label: 'YTD' },
            { key: 'last30', label: 'Last 30d' },
            { key: 'last90', label: 'Last 90d' },
          ].map((p) => (
            <button key={p.key} onClick={() => applyPreset(p.key)} className="px-3 py-2 text-xs font-medium rounded-lg border border-gray-200 hover:bg-crx-green-tint hover:border-crx-green hover:text-crx-green transition-colors">
              {p.label}
            </button>
          ))}
        </div>
        </>)}

        {/* Gross sales group-by selector */}
        {category === 'financial' && isAdmin && financialTab === 'gross_sales' && (
          <div>
            <label className="block text-xs font-medium text-secondary mb-1">Group By</label>
            <select value={grossSalesGroupBy} onChange={(e) => setGrossSalesGroupBy(e.target.value as 'product' | 'customer' | 'salesman')} aria-label="Group by" className="px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green">
              <option value="product">Product</option>
              <option value="customer">Customer</option>
              <option value="salesman">Salesman</option>
            </select>
          </div>
        )}

        {/* Chemical history product selector */}
        {category === 'operational' && operationalTab === 'chemical_history' && (
          <div>
            <label className="block text-xs font-medium text-secondary mb-1">Product</label>
            <ProductSearchPicker
              value={chemProductId}
              selectedLabel={chemProductName}
              onSelect={(p) => { setChemProductId(p?.id ?? ''); setChemProductName(p?.product_name ?? ''); }}
              ariaLabel="Select product"
              className="min-w-[260px]"
            />
          </div>
        )}

        <div className="ml-auto">
          <Button variant="secondary" size="sm" icon={<Download className="w-4 h-4" />} showChevron={false} onClick={onCSV} disabled={csvDisabled}>
            Export CSV
          </Button>
        </div>
      </div>
    </Card>
  );

  return (
    <div className="space-y-6">
      <SplitHeading title="Reports" accent="& Analytics" />

      {hasPageAccess(role, deniedPages, 'field-profitability') && (
      <Link to="/field-profitability" className="block max-w-xl">
        <Card hover className="group h-full">
          <div className="flex items-start gap-4">
            <div className="rounded-lg bg-crx-green-tint p-3 text-crx-green">
              <Sprout className="h-6 w-6" />
            </div>
            <div>
              <h2 className="font-semibold text-nav-dark group-hover:text-crx-green">Field Profitability</h2>
              <p className="mt-1 text-sm text-secondary">
                Compare applied acres, revenue, cost, margin, and margin per acre by field and season.
              </p>
            </div>
          </div>
        </Card>
      </Link>
      )}

      {/* Category selector */}
      <div className="flex gap-2 flex-wrap">
        {categories.map((c) => (
          <button
            key={c.key}
            onClick={() => setCategory(c.key)}
            className={`px-5 py-2.5 text-sm font-semibold rounded-lg transition-colors border ${
              category === c.key
                ? 'bg-crx-green text-white border-crx-green'
                : 'bg-white text-secondary border-gray-200 hover:border-crx-green hover:text-crx-green'
            }`}
          >
            {c.label}
          </button>
        ))}
      </div>

      {/* ═══ PROFITABILITY ═══ */}
      {category === 'profitability' && (
        <>
          <div className="flex gap-1 bg-gray-100 p-1 rounded-lg w-fit">
            {profitTabs.map((t) => (
              <button key={t.key} onClick={() => setProfitTab(t.key)} className={`px-4 py-2 text-sm font-medium rounded-md transition-colors ${profitTab === t.key ? 'bg-white text-nav-dark shadow-sm' : 'text-secondary hover:text-nav-dark'}`}>
                {t.label}
              </button>
            ))}
          </div>

          {dateFilterBar(handleProfitCSV, reportFailed)}

          {reportFailedBanner}

          {profitTab !== 'commission' && <p className="text-xs text-secondary">{BOOKED_SALES_NOTE}</p>}

          {profitTab === 'commission' && (
            <div className="flex items-center justify-between bg-amber-50 border border-amber-200 rounded-lg px-4 py-3">
              <div className="flex items-center gap-4">
                <span className="text-sm text-amber-800"><span className="font-semibold">Unpaid commissions:</span> {unpaidTotalCents === null ? '—' : fmt(unpaidTotalCents / 100)}</span>
                {selectedCommissions.size > 0 && <span className="text-sm text-secondary">{selectedCommissions.size} selected</span>}
              </div>
              {isAdmin && selectedCommissions.size > 0 && (
                <Button size="sm" icon={<CheckCircle2 className="w-4 h-4" />} onClick={handleMarkPaid} loading={markingPaid}>Create Payment Batch</Button>
              )}
            </div>
          )}

          {!reportFailed && <Card padding={false}>
            <div className="p-5">
              {isAdmin && profitTab === 'customer' && <DataTable data={customerData as unknown as Record<string, unknown>[]} columns={customerCols as unknown as Column<Record<string, unknown>>[]} searchable searchPlaceholder="Search customers..." searchKeys={['farm_name']} emptyTitle="No customer data" loading={loading} />}
              {isAdmin && profitTab === 'product' && <DataTable data={productData as unknown as Record<string, unknown>[]} columns={productCols as unknown as Column<Record<string, unknown>>[]} searchable searchPlaceholder="Search products..." searchKeys={['product_name']} emptyTitle="No product data" loading={loading} />}
              {profitTab === 'commission' && <DataTable data={visibleCommissions as unknown as Record<string, unknown>[]} columns={commissionCols as unknown as Column<Record<string, unknown>>[]} emptyTitle="No commissions" loading={loading} />}
              {isAdmin && profitTab === 'revenue' && <DataTable data={revenueData as unknown as Record<string, unknown>[]} columns={revenueCols as unknown as Column<Record<string, unknown>>[]} emptyTitle="No revenue data" loading={loading} />}
            </div>
          </Card>}
        </>
      )}

      {/* ═══ LOGBOOK ═══ */}
      {category === 'logbook' && <LogbookReport />}

      {/* ═══ FINANCIAL ═══ */}
      {category === 'financial' && (
        <>
          <div className="flex gap-1 bg-gray-100 p-1 rounded-lg w-fit">
            {financialTabs.map((t) => (
              <button key={t.key} onClick={() => setFinancialTab(t.key)} className={`px-4 py-2 text-sm font-medium rounded-md transition-colors ${financialTab === t.key ? 'bg-white text-nav-dark shadow-sm' : 'text-secondary hover:text-nav-dark'}`}>
                {t.label}
              </button>
            ))}
          </div>

          {dateFilterBar(handleFinancialCSV, reportFailed || (isAdmin && financialTab === 'commission_balance' && !commissionExportReady))}

          {reportFailedBanner}

          {/* P&L summary cards */}
          {isAdmin && financialTab === 'pnl' && pnlData.length > 0 && (
            <div className="grid grid-cols-1 md:grid-cols-5 gap-3">
              {pnlData.map((row) => (
                <Card key={row.line_item}>
                  <div className="text-center">
                    <p className="text-xs text-secondary mb-1">{row.line_item}</p>
                    <p className={`text-lg font-bold font-mono ${row.line_item === 'Net Profit' ? 'text-crx-green' : 'text-nav-dark'}`}>{fmt(row.amount)}</p>
                    <p className="text-xs text-secondary">{row.pct_of_revenue.toFixed(1)}% of revenue</p>
                  </div>
                </Card>
              ))}
            </div>
          )}

          {isAdmin && financialTab === 'commission_balance' && commissionAsOfDate && (
            <div className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900">
              Balance and payout detail shown through {parseLocalDate(commissionAsOfDate).toLocaleDateString()}.
              {endDate > commissionAsOfDate && ' The selected range ends in the future, so this report is capped at today.'}
            </div>
          )}

          {isAdmin && financialTab === 'gross_sales' && <p className="text-xs text-secondary">{BOOKED_SALES_NOTE}</p>}

          {isAdmin && financialTab === 'commission_balance' && commissionReportError && (
            <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
              The selected commission report could not be loaded. Any results below are from the last successful run; empty tables are not a confirmed zero.
            </div>
          )}

          {!reportFailed && <Card padding={false}>
            <div className="p-5">
              {isAdmin && financialTab === 'pnl' && <DataTable data={pnlData as unknown as Record<string, unknown>[]} columns={pnlCols as unknown as Column<Record<string, unknown>>[]} emptyTitle="No P&L data" emptyDescription="Select a date range to generate P&L" loading={loading} />}
              {isAdmin && financialTab === 'gross_sales' && <DataTable data={grossSalesData as unknown as Record<string, unknown>[]} columns={grossSalesCols as unknown as Column<Record<string, unknown>>[]} searchable searchKeys={['group_name']} emptyTitle="No gross sales data" emptyDescription="Select a date range" loading={loading} />}
              {financialTab === 'customer_balance' && !loading && custBalanceUnavailable.length > 0 && (
                <div role="alert" className="mb-4 flex gap-3 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
                  <AlertTriangle className="h-5 w-5 shrink-0 text-amber-600" aria-hidden="true" />
                  <div>
                    <p className="font-semibold">
                      {custBalanceUnavailable.length === 1 ? '1 customer cannot' : `${custBalanceUnavailable.length} customers cannot`} be shown as of this date
                    </p>
                    <p className="mt-0.5">Their balance on this date can't be rebuilt exactly, so it is not guessed. They are left out of the table below.</p>
                    <ul className="mt-2 list-disc pl-5 space-y-0.5">
                      {custBalanceUnavailable.slice(0, 10).map(custUnavailableItem)}
                    </ul>
                    {/* A date far back can flag most customers: the first ten, then the rest on request. */}
                    {custBalanceUnavailable.length > 10 && (
                      <details className="mt-1">
                        <summary className="cursor-pointer font-medium">Show all {custBalanceUnavailable.length}</summary>
                        <ul className="mt-1 list-disc pl-5 space-y-0.5">{custBalanceUnavailable.slice(10).map(custUnavailableItem)}</ul>
                      </details>
                    )}
                  </div>
                </div>
              )}
              {financialTab === 'customer_balance' && <DataTable data={custBalanceData as unknown as Record<string, unknown>[]} columns={custBalanceCols as unknown as Column<Record<string, unknown>>[]} searchable searchKeys={['farm_name']} emptyTitle={custBalanceUnavailable.length > 0 ? 'No balances can be shown for this date' : 'No outstanding balances'} loading={loading} />}
              {isAdmin && financialTab === 'commission_balance' && (
                <>
                  <h3 className="mb-4 text-base font-semibold text-nav-dark">Balance by salesperson</h3>
                  <DataTable data={commBalanceData as unknown as Record<string, unknown>[]} columns={commBalanceCols as unknown as Column<Record<string, unknown>>[]} searchable searchKeys={['recipient_name']} emptyTitle="No commission data" loading={loading || commissionReportLoading} />
                </>
              )}
            </div>
          </Card>}

          {isAdmin && financialTab === 'commission_balance' && (
            <Card padding={false}>
              <div className="p-5">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-base font-semibold text-nav-dark">Payment reconciliation</h3>
                    <p className="mt-1 text-sm text-secondary">Each posted payment is tied to the commission lines it settled as of the selected date.</p>
                  </div>
                  <Button variant="secondary" size="sm" icon={<Download className="w-4 h-4" />} showChevron={false} onClick={handleCommissionPaymentDetailCSV} disabled={!commissionExportReady || commPaymentDetailData.length === 0}>
                    Export Payment Detail
                  </Button>
                </div>
                <DataTable
                  data={commPaymentDetailData as unknown as Record<string, unknown>[]}
                  columns={commPaymentDetailCols as unknown as Column<Record<string, unknown>>[]}
                  searchable
                  searchKeys={['payment_number', 'recipient_name', 'source_number', 'customer_name']}
                  emptyTitle="No posted commission payments"
                  emptyDescription="Posted payment lines through the selected date will appear here."
                  loading={loading || commissionReportLoading}
                />
              </div>
            </Card>
          )}
        </>
      )}

      {/* ═══ OPERATIONAL ═══ */}
      {category === 'operational' && (
        <>
          <div className="flex gap-1 bg-gray-100 p-1 rounded-lg w-fit">
            {operationalTabs.map((t) => (
              <button key={t.key} onClick={() => setOperationalTab(t.key)} className={`px-4 py-2 text-sm font-medium rounded-md transition-colors ${operationalTab === t.key ? 'bg-white text-nav-dark shadow-sm' : 'text-secondary hover:text-nav-dark'}`}>
                {t.label}
              </button>
            ))}
          </div>

          {operationalTab === 'chemical_history' && (
            <div className="flex gap-1 bg-gray-100 p-1 rounded-lg w-fit" role="group" aria-label="Chemical history view">
              {([['sales', 'Sales'], ['purchases', 'Purchases']] as const).map(([key, text]) => (
                <button key={key} type="button" aria-pressed={chemView === key} onClick={() => setChemView(key)}
                  className={`inline-flex min-h-11 items-center gap-1.5 px-4 py-2 text-sm font-medium rounded-md border transition-colors md:min-h-0 ${chemView === key ? 'bg-crx-green-tint text-crx-green border-crx-green' : 'border-transparent text-secondary hover:text-nav-dark'}`}>
                  {chemView === key && <CheckCircle2 className="w-4 h-4" aria-hidden="true" />}{text}
                </button>
              ))}
            </div>
          )}

          {operationalTab === 'chemical_history' && chemView === 'sales' ? (
            // Keyed by the signed-in user: a different user on the same screen starts with nothing of the last one's.
            <ChemicalSaleHistory key={profile?.id ?? 'signed-out'} isAdmin={isAdmin} startDate={startDate} endDate={endDate}
              onDates={(start, end) => { setStartDate(start); setEndDate(end); }} onPreset={applyPreset}
              activePreset={activePreset} presetDates={getPresetDates} />
          ) : (<>
          {dateFilterBar(handleOperationalCSV, reportFailed || (operationalTab === 'price_list' && !priceListExportReady) || ((operationalTab === 'inventory_cost' || operationalTab === 'chemical_history') && loading))}

          {reportFailedBanner}

          {operationalTab === 'price_list' && priceListError && (
            <div role="alert" className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-sm text-red-700">
              The price list could not be loaded completely, so it is not shown and cannot be exported. Refresh the page to try again.
            </div>
          )}
          {operationalTab === 'price_list' && priceListExportReady && (
            <div className="bg-blue-50 border border-blue-200 rounded-lg px-4 py-3 text-sm text-blue-800">
              <span className="font-semibold">Active products:</span> {priceListData.length}
            </div>
          )}

          {/* Inventory cost total */}
          {/* Hidden while loading so the strip never shows the previous load's stock. */}
          {isAdmin && operationalTab === 'inventory_cost' && !loading && inventoryCostData.length > 0 && (() => {
            // A row with no location is an active product with no stock record, not a stock row.
            const stockRows = (rows: InventoryCostRow[]) => rows.filter((r) => r.location != null).length;
            const stockRowsLabel = (n: number) => `${n} stock ${n === 1 ? 'row' : 'rows'}`;
            const belowReorder = inventoryCostData.filter((r) => r.below_reorder);
            const valuation = summarizeInventoryValue(inventoryCostData.map((r) => ({ quantity: r.quantity_available, unitCost: r.unit_cost, rowValue: r.total_cost_value })));
            const note = inventoryValueNote(valuation);
            return (
            <div className="flex flex-wrap items-center gap-6 bg-blue-50 border border-blue-200 rounded-lg px-4 py-3">
              <span className="text-sm text-blue-800">
                <span className="font-semibold">Current inventory value at price-list cost:</span>{' '}
                {formatCents(valuation.valueCents)}
                {note && <span className="ml-2 text-xs">({note})</span>}
              </span>
              <span className="text-sm text-blue-800">
                <span className="font-semibold">Products:</span> {new Set(inventoryCostData.map((r) => r.product_id)).size}
                {' '}({stockRowsLabel(stockRows(inventoryCostData))})
              </span>
              <span className="text-sm text-red-600">
                <span className="font-semibold">Below Reorder:</span> {new Set(belowReorder.map((r) => r.product_id)).size}
                {' '}({stockRowsLabel(stockRows(belowReorder))})
              </span>
            </div>
            );
          })()}

          {isAdmin && operationalTab === 'stale_costs' && !reportFailed && !loading && (
            <div className="flex flex-wrap items-center gap-4 bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 text-sm text-amber-900">
              <label className="flex items-center gap-2">
                <span className="font-semibold">Cost not changed in over</span>
                <select
                  value={staleCostAge}
                  onChange={(e) => setStaleCostAge(Number(e.target.value) as StaleCostAgeDays)}
                  className="px-2 py-1 text-sm border border-amber-300 rounded-md bg-white"
                >
                  {STALE_COST_AGE_OPTIONS.map((days) => <option key={days} value={days}>{days} days</option>)}
                </select>
              </label>
              <span>
                <span className="font-semibold">Products:</span> {staleCostData.length} of {staleCostProducts.length} active
                {' '}({staleCostData.filter((r) => r.cost_age_days === null).length} with no date)
              </span>
            </div>
          )}

          {isAdmin && operationalTab === 'near_cost' && !reportFailed && !loading && (
            <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 text-sm text-amber-900">
              <span className="font-semibold">Products:</span> {nearCostData.length} active with a tier price at 1% margin or less (margin as a share of the price; below cost included).
              {nearCostNoCost > 0 && ` ${nearCostNoCost} active with no saved cost are not checked.`}
              {' '}Read only: change prices on the product or the price sheet. (The price sheet's near-cost tick uses within 2% over cost.)
            </div>
          )}

          {!reportFailed && !(operationalTab === 'price_list' && priceListError) && <Card padding={false}>
            <div className="p-5">
              {isAdmin && operationalTab === 'stale_costs' && <DataTable data={staleCostData} columns={staleCostCols as unknown as Column<Record<string, unknown>>[]} searchable searchPlaceholder="Search products..." searchKeys={['product_name', 'sku', 'category', 'vendor']} emptyTitle="No stale costs" emptyDescription="Every active product's cost changed within the selected age." loading={loading} />}
              {isAdmin && operationalTab === 'near_cost' && <DataTable data={nearCostData} columns={nearCostCols as unknown as Column<Record<string, unknown>>[]} searchable searchPlaceholder="Search products..." searchKeys={['product_name', 'sku', 'category', 'vendor']} emptyTitle="No near-cost prices" emptyDescription="No active product with a saved cost has a tier price at 1% margin or less." loading={loading} />}
              {isAdmin && operationalTab === 'inventory_cost' && <DataTable data={inventoryCostData as unknown as Record<string, unknown>[]} columns={inventoryCostCols as unknown as Column<Record<string, unknown>>[]} searchable searchPlaceholder="Search products..." searchKeys={['product_name', 'sku', 'category', 'location']} emptyTitle="No inventory data" loading={loading} />}
              {operationalTab === 'chemical_history' && <DataTable data={chemHistoryData as unknown as Record<string, unknown>[]} columns={chemHistoryCols as unknown as Column<Record<string, unknown>>[]} emptyTitle={chemProductId ? 'No purchases in this range' : 'Pick a product to see its purchases'} emptyDescription={chemProductId ? 'Purchase orders received for this product in the date range show here.' : 'Purchases shows one product at a time, as it does today.'} loading={loading} />}
              {operationalTab === 'posted_applications' && <DataTable data={postedAppsData} columns={postedAppsCols} searchable searchKeys={['customer_name', 'record_number']} emptyTitle="No posted applications" loading={loading} />}
              {operationalTab === 'price_list' && <DataTable data={priceListData} columns={priceListCols} searchable searchPlaceholder="Search products..." searchKeys={['product_name', 'sku', 'vendor']} emptyTitle="No products" loading={loading || priceListPending} />}
            </div>
          </Card>}
          </>)}
        </>
      )}

      {/* ═══ YEAR-END SUMMARIES ═══ */}
      {category === 'year_end' && (
        <>
          <Card>
            <div className="space-y-4">
              <div>
                <h3 className="text-sm font-semibold text-nav-dark mb-1">Year-End Customer Summaries</h3>
                <p className="text-xs text-secondary">
                  Generate comprehensive season summary PDFs with financials, product usage, acreage, invoice history, and year-over-year comparisons.
                </p>
              </div>

              <div className="flex flex-wrap items-end gap-4">
                <div className="flex-1 min-w-[250px]">
                  <label className="block text-xs font-medium text-secondary mb-1">Customer</label>
                  <select
                    value={yeSelectedCustomer}
                    onChange={(e) => setYeSelectedCustomer(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                  >
                    <option value="">— Select Customer —</option>
                    {yeCustomerOptions.map((c) => (
                      <option key={c.id} value={c.id}>{c.name}</option>
                    ))}
                  </select>
                </div>

                <Button
                  size="sm"
                  icon={<FileText className="w-4 h-4" />}
                  onClick={() => { setYeBatchMode(false); setShowYeDialog(true); }}
                  disabled={!yeSelectedCustomer}
                >
                  Generate Summary
                </Button>

                {isAdmin && (
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<FileText className="w-4 h-4" />}
                    onClick={() => { setYeBatchMode(true); setShowYeDialog(true); }}
                  >
                    Generate All
                  </Button>
                )}
              </div>
            </div>
          </Card>
        </>
      )}

      {/* Year-End Summary Dialog */}
      <YearEndSummaryDialog
        open={showYeDialog}
        onClose={() => setShowYeDialog(false)}
        onGenerate={handleYeGenerate}
        loading={yeLoading}
        customerName={yeBatchMode ? undefined : yeCustomerOptions.find((c) => c.id === yeSelectedCustomer)?.name}
        batchMode={yeBatchMode}
      />
    </div>
  );
}
