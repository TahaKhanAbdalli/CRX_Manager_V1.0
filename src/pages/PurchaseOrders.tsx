import { useEffect, useState, useMemo, useCallback, useRef, useSyncExternalStore, useLayoutEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { localToday, parseLocalDate, todayInBusinessTz } from '../lib/dateUtils';
import {
  Plus,
  Upload,
  FileText,
  Clock,
  PackageCheck,
  CheckCircle2,
  Download,
  XCircle,
  Package,
  AlertTriangle,
} from 'lucide-react';
import Card from '../components/ui/Card';
import Button from '../components/ui/Button';
import DataTable, { type Column } from '../components/ui/DataTable';
import Badge, { statusToBadgeVariant } from '../components/ui/Badge';
import BulkActionBar from '../components/ui/BulkActionBar';
import BulkDeleteConfirmModal from '../components/ui/BulkDeleteConfirmModal';
import HelpTip from '../components/ui/HelpTip';
import PageHeader from '../components/ui/PageHeader';
import { useToast } from '../components/ui/Toast';
import { PURCHASE_ORDERS_CHANGED, usePurchaseOrderFeedback } from '../hooks/usePurchaseOrderFeedback';
import { useAuth } from '../contexts/AuthContext';
import { supabase, assertRpcResult } from '../lib/db';
import { fetchAllRows, pageWithList } from '../lib/pagedRead';
import { useRowSelection, createCheckboxColumn } from '../hooks/useRowSelection';
import { exportToCSV, fmtCSV, fmtDateCSV } from '../lib/csvExport';
import { formatUSD as fmt } from '../lib/money';
import { purchaseOrderCentsToDollars, purchaseOrderLineTotalCents } from '../lib/purchaseOrderMoney';
import { downloadReportPdf, type ReportPdfColumn } from '../lib/reportPdf';
import { sanitizeError } from '../lib/errorSanitizer';
import { Sentry } from '../lib/sentry';
import { toSentryError } from '../lib/sentryError';
import { receiptUnitWarning, receivingUnit, sumReceiptQuantities } from '../lib/usableReceiving';
import { normalizeIdentityText } from '../lib/bulkPOImportRetry';
import BulkPOImport from '../components/purchase-orders/BulkPOImport';
import { SkeletonTable, SkeletonCard } from '../components/ui/Skeleton';
import type { PurchaseOrder } from '../types';
import { PURCHASE_ORDER_COLUMNS, withAdminCosts } from '../lib/costFields';
import { useIdempotencyKey } from '../hooks/useIdempotencyKey';
import { applyTableSearchSort } from '../lib/tableSearchSort';

const CANCELLABLE = ['draft', 'submitted'];
const PO_SEARCH_KEYS = ['po_number', 'vendor', 'vendorReference'];

// Keep the warning across in-app navigation in this tab, without writing invoice references to storage.
let pendingReview: { userId: string; orders: { vendor: string; reference: string }[] } | null = null;

function importReference({ notes }: PurchaseOrder) {
  if (!notes?.startsWith('Imported from PDF: ')) return '';
  const [header, reference] = notes.split(/\r?\n/, 2);
  // Older imports separated fields and appended notes with periods.
  const marker = '. Vendor ref: ';
  const fields = header.split(marker);
  if (fields.length === 1 && reference?.startsWith('Vendor ref: ')) return reference.slice('Vendor ref: '.length).trim();
  return fields.length === 2 ? fields[1].split('. Vendor date: ', 1)[0].trim() : '';
}

const OUTSTANDING_SEARCH_KEYS = ['product_name', 'vendor', 'po_number'];
const isCancellable = (po: PurchaseOrder) => CANCELLABLE.includes(po.status);
const isOverdue = (date: string | null, today: string) => !!date && date < today;
const formatPdfDate = (date: unknown) => fmtDateCSV(date) || '-';
const formatSubmittedDate = (date: unknown) =>
  formatPdfDate(typeof date === 'string' && date.includes('T') ? todayInBusinessTz(new Date(date)) : date);
// Display only. Avoid subtraction artifacts without rounding tiny open quantities to zero.
const quantityFormat = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 15, useGrouping: false });
const displayQuantity = (value: unknown) => quantityFormat.format(Number(value));

/* ── Outstanding item shape (joined from PO items + PO header) ── */
interface OutstandingItem {
  id: string;
  purchase_order_id: string;
  po_number: string;
  vendor: string;
  po_status: string;
  product_id: string;
  product_name: string;
  quantity_ordered: number;
  quantity_received: number;
  quantity_remaining: number;
  unit_cost: number;
  unit_size: string | null;
  unit_warning: string | null;
  expected_delivery_date: string | null;
  outstanding_value: number;
  outstanding_value_cents: number;
}

// A confirmed batch belongs to this account in this tab, even across page changes.
const CANCELLATION_WARNING = 'Moving to another page in the app won’t stop the batch. Keep this tab open. Closing or refreshing it can interrupt the batch, and requests already sent may still complete. Check order statuses before retrying.';
const activeCancellations = new Map<string, string>();
const cancellationKeys = new Map<string, Map<string, string>>();
const cancellationNotices = new Map<string, string>();
const cancellationListeners = new Set<() => void>();
function subscribeToCancellation(listener: () => void) {
  cancellationListeners.add(listener);
  return () => { cancellationListeners.delete(listener); };
}
function showCancellation(userId: string, progress: string) {
  if (progress) activeCancellations.set(userId, progress);
  else activeCancellations.delete(userId);
  if (activeCancellations.size > 0) window.addEventListener('beforeunload', preventBatchUnload);
  else window.removeEventListener('beforeunload', preventBatchUnload);
  for (const listener of cancellationListeners) listener();
}
function preventBatchUnload(event: BeforeUnloadEvent) { event.preventDefault(); }
async function isSameCancellationAccount(userId: string) {
  try {
    const { data: { session }, error } = await supabase.auth.getSession();
    if (error) throw error;
    return session?.user.id === userId;
  } catch (err) {
    Sentry.captureException(toSentryError(err), { tags: { action: 'cancel_purchase_order_session_check' } });
    return null;
  }
}

export default function PurchaseOrders() {
  const { role, profile } = useAuth();
  const authUserIdRef = useRef(profile?.id);
  useEffect(() => { authUserIdRef.current = profile?.id; }, [profile?.id]);
  const navigate = useNavigate();
  const { toast } = useToast();
  usePurchaseOrderFeedback(profile?.id);
  const cancelIdem = useIdempotencyKey('cancel_purchase_order', profile?.id || '');
  // Purchase cost is admin-only (Mason, 2026-10-18).
  const isAdmin = role === 'admin';
  const [pos, setPos] = useState<PurchaseOrder[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [loading, setLoading] = useState(true);
  // A failed read shows "could not be loaded", never "No purchase orders" and zero counts.
  const [loadFailed, setLoadFailed] = useState(false);
  const [statusFilter, setStatusFilter] = useState('');
  const [poSearch, setPoSearch] = useState('');
  /* Admins: purchase orders with a rep line at an unconfirmed catalog cost (20261021140000) */
  const [costReviewPoIds, setCostReviewPoIds] = useState<Set<string>>(new Set());
  const [costReviewOnly, setCostReviewOnly] = useState(false);
  // False when the flag read failed: the filter is then off and disabled, never an empty queue that hides every PO.
  const [costReviewFlagsLoaded, setCostReviewFlagsLoaded] = useState(true);
  const [importOpen, setImportOpen] = useState(false);
  const [review, setReview] = useState(() => pendingReview);
  const unconfirmed = review && review.userId === profile?.id ? review.orders : [];
  const [cancelModalOpen, setCancelModalOpen] = useState(false);
  const cancelProgress = useSyncExternalStore(subscribeToCancellation,
    () => activeCancellations.get(profile?.id || '') ?? '');
  const cancellationNotice = useSyncExternalStore(subscribeToCancellation,
    () => cancellationNotices.get(profile?.id || '') ?? '');
  const cancelling = !!cancelProgress;
  const [exporting, setExporting] = useState(false);
  const [activeTab, setActiveTab] = useState<'all' | 'outstanding'>('all');

  /* ── Outstanding items state ── */
  const [outstandingItems, setOutstandingItems] = useState<OutstandingItem[]>([]);
  const [outstandingLoading, setOutstandingLoading] = useState(true);
  // A failed read shows "could not be loaded", never "All PO items have been fully received" and $0.
  const [outstandingFailed, setOutstandingFailed] = useState(false);
  const [vendorFilter, setVendorFilter] = useState('');
  const [outstandingSearch, setOutstandingSearch] = useState('');
  const wasCancelling = useRef(cancelling);

  const canManagePO = role === 'admin' || role === 'sales_rep';
  useEffect(() => {
    if (!profile?.id || !cancellationNotice) return;
    const userId = profile.id;
    const pendingNotice = cancellationNotice;
    const revealNotice = (message: string) => {
      if (cancellationNotices.get(userId) !== pendingNotice) return;
      cancellationNotices.delete(userId);
      toast('warning', message);
      for (const listener of cancellationListeners) listener();
    };
    void isSameCancellationAccount(userId).then((same) => {
      if (same && authUserIdRef.current === userId) revealNotice(pendingNotice);
      else if (same === null && authUserIdRef.current === userId) {
        // Retain the counts for the next verified visit.
        toast('warning', 'We could not confirm your account during cancellation. Review order statuses before retrying.');
      }
    });
  }, [cancellationNotice, profile?.id, toast]);
  const canBulkAction = canManagePO && !cancelling && !refreshing;

  // A refresh after a receive/cancel/delete is a multi-page read; an older,
  // slower load must not overwrite the newer list, so only the latest may set state.
  const fetchPOsSeq = useRef(0);
  const fetchPOs = useCallback(async () => {
    const seq = ++fetchPOsSeq.current;
    // Read every page: a single request is silently cut off at the server's row cap.
    const { data, error } = await fetchAllRows((from, to) => pageWithList(supabase
      .from('purchase_orders')
      .select(PURCHASE_ORDER_COLUMNS, { count: 'exact' })
      .order('created_at', { ascending: false })
      .order('id')
      .range(from, to)));
    if (seq !== fetchPOsSeq.current) return;
    let rows = (data || []) as unknown as PurchaseOrder[];
    let loadError: unknown = error;
    if (!error) {
      try {
        rows = await withAdminCosts('purchase_orders', rows, isAdmin);
      } catch (costErr) {
        loadError = costErr;
      }
      if (seq !== fetchPOsSeq.current) return;
    }
    // Admins: which purchase orders have a rep line whose catalog cost nobody has confirmed yet.
    // Cancelled purchase orders are left out: their cost can no longer change. A failure here only
    // costs the filter its count; the list itself still loads.
    let reviewIds = new Set<string>();
    let flagsLoaded = true;
    if (!loadError && isAdmin) {
      const { data: flagged, error: flaggedError } = await fetchAllRows((from, to) => pageWithList(supabase
        .from('purchase_order_items')
        .select('id, purchase_order_id, purchase_orders!inner(status)', { count: 'exact' })
        .eq('cost_needs_review', true)
        .neq('purchase_orders.status', 'cancelled')
        .order('id')
        .range(from, to)));
      if (seq !== fetchPOsSeq.current) return;
      if (flaggedError) {
        Sentry.captureException(flaggedError, { tags: { source: 'fetch', action: 'load_po_cost_review_flags' } });
        toast('warning', 'Could not load which purchase orders have costs to confirm.');
        flagsLoaded = false;
      } else {
        reviewIds = new Set(((flagged || []) as Array<{ purchase_order_id: string }>).map((r) => r.purchase_order_id));
      }
    }
    setRefreshing(false);
    if (loadError) {
      Sentry.captureException(loadError, { tags: { source: 'fetch', action: 'load_purchase_orders' } });
      toast('error', 'Failed to load purchase orders. Please try again.');
      setPos([]);
      setCostReviewPoIds(new Set());
      setCostReviewFlagsLoaded(false);
      setCostReviewOnly(false);
      setLoadFailed(true);
      setLoading(false);
      return;
    }
    setLoadFailed(false);
    setPos(rows);
    setCostReviewPoIds(reviewIds);
    setCostReviewFlagsLoaded(flagsLoaded);
    if (!flagsLoaded) setCostReviewOnly(false);
    setLoading(false);
  }, [toast, isAdmin]);

  // Same stale-load guard: only the latest outstanding-items read may set state.
  const fetchOutstandingSeq = useRef(0);
  const fetchOutstandingItems = useCallback(async () => {
    const seq = ++fetchOutstandingSeq.current;
    setOutstandingLoading(true);
    // No explicit limit here still meant the server's silent row cap, and these rows
    // feed the outstanding-value totals, so read every page.
    const { data, error } = await fetchAllRows((from, to) => pageWithList(supabase
      .from('purchase_order_items')
      .select(`
        id,
        purchase_order_id,
        product_id,
        product_name,
        quantity_ordered,
        quantity_received,
        unit_size,
        product:products(product_name, inventory_unit, unit_size),
        purchase_orders!inner(po_number, vendor, status, expected_delivery_date)
      `, { count: 'exact' })
      .in('purchase_orders.status', ['submitted', 'partially_received'])
      .order('id')
      .range(from, to)));
    if (seq !== fetchOutstandingSeq.current) return;
    let costedRows = (data || []) as unknown as Array<Record<string, unknown> & { id: string }>;
    let loadError: unknown = error;
    if (!error) {
      try {
        costedRows = await withAdminCosts('purchase_order_items', costedRows, isAdmin);
      } catch (costErr) {
        loadError = costErr;
      }
      if (seq !== fetchOutstandingSeq.current) return;
    }
    if (loadError) {
      Sentry.captureException(loadError, { tags: { source: 'fetch', action: 'load_outstanding_items' } });
      toast('error', 'Failed to load outstanding items.');
      setOutstandingItems([]);
      setOutstandingFailed(true);
      setOutstandingLoading(false);
      return;
    }
    const items: OutstandingItem[] = (costedRows as Record<string, unknown>[])
      .filter((row) => row.product_id)
      .map((row) => {
        const po = row.purchase_orders as Record<string, unknown>;
        const ordered = row.quantity_ordered as number;
        const received = row.quantity_received as number;
        const remaining = sumReceiptQuantities([ordered, -received]);
        const product = row.product as { product_name: string; inventory_unit: string | null; unit_size: string | null } | null;
        return {
          id: row.id as string,
          purchase_order_id: row.purchase_order_id as string,
          po_number: po.po_number as string,
          vendor: po.vendor as string,
          po_status: po.status as string,
          product_id: row.product_id as string,
          product_name: product?.product_name || (row.product_name as string) || 'Unknown Product',
          quantity_ordered: ordered,
          quantity_received: received,
          quantity_remaining: remaining,
          // Absent for non-admins, who never see unit cost or value.
          unit_cost: (row.unit_cost as number | null | undefined) ?? 0,
          unit_size: receivingUnit(product, row.unit_size as string | null) || null,
          unit_warning: receiptUnitWarning(row.unit_size as string | null, product?.inventory_unit),
          expected_delivery_date: po.expected_delivery_date as string | null,
          // Exact whole cents (CodeRabbit money check); dollars only for display.
          outstanding_value_cents: purchaseOrderLineTotalCents(remaining, (row.unit_cost as number | null | undefined) ?? 0),
          outstanding_value: purchaseOrderCentsToDollars(
            purchaseOrderLineTotalCents(remaining, (row.unit_cost as number | null | undefined) ?? 0)),
        };
      })
      .filter((item) => item.quantity_remaining > 0)
      .sort((a, b) => a.vendor.localeCompare(b.vendor) || a.po_number.localeCompare(b.po_number));
    setOutstandingItems(items);
    setOutstandingFailed(false);
    setOutstandingLoading(false);
  }, [toast, isAdmin]);

  useEffect(() => {
    void fetchPOs();
  }, [fetchPOs]);

  // Load each time the tab is opened, so it is current and a failure can be
  // retried. Keying on "no items yet" re-ran the read forever when there were
  // none or the read failed (a toast every pass).
  useEffect(() => {
    if (activeTab === 'outstanding') fetchOutstandingItems();
  }, [activeTab, fetchOutstandingItems]);

  const refreshAfterWrite = useCallback(() => {
    setRefreshing(true);
    void fetchPOs();
    if (activeTab === 'outstanding') void fetchOutstandingItems();
    else {
      fetchOutstandingSeq.current++;
      setOutstandingItems([]);
    }
  }, [activeTab, fetchPOs, fetchOutstandingItems]);

  useLayoutEffect(() => {
    window.addEventListener(PURCHASE_ORDERS_CHANGED, refreshAfterWrite);
    return () => window.removeEventListener(PURCHASE_ORDERS_CHANGED, refreshAfterWrite);
  }, [refreshAfterWrite]);

  useLayoutEffect(() => {
    const batchJustFinished = wasCancelling.current && !cancelling;
    wasCancelling.current = cancelling;
    if (batchJustFinished) refreshAfterWrite();
  }, [cancelling, refreshAfterWrite]);

  /* ─── Summary stats ─── */
  const counts = useMemo(() => {
    const draft = pos.filter((p) => p.status === 'draft').length;
    const submitted = pos.filter((p) => p.status === 'submitted').length;
    const partial = pos.filter((p) => p.status === 'partially_received').length;
    const full = pos.filter((p) => p.status === 'fully_received').length;
    return { draft, submitted, partial, full };
  }, [pos]);

  const recovering = canManagePO && unconfirmed.length > 0;
  const filtered = pos.filter((p) => {
    if (recovering) {
      const vendor = normalizeIdentityText(p.vendor);
      const reference = normalizeIdentityText(importReference(p));
      return unconfirmed.some(row => normalizeIdentityText(row.vendor) === vendor && normalizeIdentityText(row.reference) === reference);
    }
    if (statusFilter && p.status !== statusFilter) return false;
    // Admin-only: a role change mid-session hides the button, so the filter must stop applying too.
    if (isAdmin && costReviewOnly && costReviewFlagsLoaded && !costReviewPoIds.has(p.id)) return false;
    return true;
  });

  const searchablePOs = filtered.map(po => ({ ...po, vendorReference: importReference(po) }));
  const visiblePOs = applyTableSearchSort(searchablePOs, PO_SEARCH_KEYS, recovering ? '' : poSearch.trim(), null, 'asc');
  const selectablePOs = visiblePOs.filter(isCancellable);

  /* ─── Outstanding items stats & filtering ─── */
  const outstandingVendors = useMemo(
    () => [...new Set(outstandingItems.map((i) => i.vendor))].sort(),
    [outstandingItems]
  );

  const filteredOutstanding = useMemo(
    () => applyTableSearchSort(
      vendorFilter ? outstandingItems.filter((i) => i.vendor === vendorFilter) : outstandingItems,
      OUTSTANDING_SEARCH_KEYS, outstandingSearch.trim(), null, 'asc'
    ),
    [outstandingItems, outstandingSearch, vendorFilter]
  );

  const today = localToday();
  const outstandingStats = useMemo(() => {
    const totalItems = filteredOutstanding.length;
    const unit = filteredOutstanding[0]?.unit_size?.trim();
    const singleUnit = unit && filteredOutstanding.every((i) => i.unit_size?.trim().toLowerCase() === unit.toLowerCase());
    const totalQty = singleUnit ? sumReceiptQuantities(filteredOutstanding.map(i => i.quantity_remaining)) : null;
    const totalValue = purchaseOrderCentsToDollars(
      filteredOutstanding.reduce((s, i) => s + i.outstanding_value_cents, 0));
    const vendorCount = new Set(filteredOutstanding.map((i) => i.vendor)).size;
    const overdue = filteredOutstanding.filter((i) => isOverdue(i.expected_delivery_date, today)).length;
    return { totalItems, totalQty, unit, totalValue, vendorCount, overdue };
  }, [filteredOutstanding, today]);

  // ─── Row selection (PO list tab) ───
  const { selected, toggleSelect, toggleAll, clearSelection, selectedCount, selectedRows, allSelected } =
    useRowSelection({
      data: selectablePOs,
      pruneTo: selectablePOs,
      getId: (p) => p.id,
    });

  useEffect(() => {
    if (!selectedCount && !cancelling) setCancelModalOpen(false);
  }, [selectedCount, cancelling]);

  const checkboxCol = useMemo(
    () => createCheckboxColumn<PurchaseOrder>(selected, toggleSelect, (p) => p.id, isCancellable),
    [selected, toggleSelect]
  );

  const dataColumns: Column<PurchaseOrder>[] = [
    {
      key: 'po_number',
      header: 'PO #',
      sortable: true,
      render: (row) => {
        const reference = importReference(row);
        return (
          <>
            <span className="font-medium text-nav-dark">{row.po_number}</span>
            {reference && <span className="block break-all text-xs text-secondary">Vendor ref: {reference}</span>}
          </>
        );
      },
    },
    { key: 'vendor', header: 'Vendor', sortable: true },
    {
      key: 'status',
      header: 'Status',
      sortable: true,
      render: (row) => (
        <Badge variant={statusToBadgeVariant[row.status] || 'default'}>
          {row.status === 'closed' ? 'closed short' : row.status.replace(/_/g, ' ')}
        </Badge>
      ),
    },
    {
      key: 'total_cost',
      header: 'Total Cost',
      sortable: true,
      render: (row) => <span className="font-mono text-sm">{fmt(row.total_cost ?? 0)}</span>,
    },
    {
      key: 'submitted_date',
      header: 'Submitted',
      sortable: true,
      render: (row) =>
        row.submitted_date ? parseLocalDate(row.submitted_date).toLocaleDateString() : '-',
    },
    {
      key: 'expected_delivery_date',
      header: 'Expected Delivery',
      sortable: true,
      render: (row) =>
        row.expected_delivery_date
          ? parseLocalDate(row.expected_delivery_date).toLocaleDateString()
          : '-',
    },
  ];

  // Purchase cost is admin-only (Mason, 2026-10-18).
  const visibleDataColumns = isAdmin ? dataColumns : dataColumns.filter((c) => c.key !== 'total_cost');
  const columns = canBulkAction ? [checkboxCol, ...visibleDataColumns] : visibleDataColumns;

  /* ── Outstanding items columns ── */
  const outstandingColumns: Column<OutstandingItem>[] = [
    {
      key: 'vendor',
      header: 'Vendor',
      sortable: true,
      render: (row) => <span className="font-medium text-nav-dark">{row.vendor}</span>,
    },
    {
      key: 'po_number',
      header: 'PO #',
      sortable: true,
      render: (row) => <span className="text-blue-600 font-medium">{row.po_number}</span>,
    },
    {
      key: 'product_name',
      header: 'Product',
      sortable: true,
      render: (row) => <span className="font-medium">{row.product_name}</span>,
    },
    {
      key: 'quantity_ordered',
      header: 'Ordered',
      sortable: true,
      render: (row) => <span className="font-mono">{row.quantity_ordered}</span>,
    },
    {
      key: 'quantity_received',
      header: 'Received',
      sortable: true,
      render: (row) => <span className="font-mono text-crx-green">{row.quantity_received}</span>,
    },
    {
      key: 'quantity_remaining',
      header: 'Remaining',
      sortable: true,
      render: (row) => (
        <>
          <span className="font-mono font-semibold text-amber-600">
            {displayQuantity(row.quantity_remaining)}{row.unit_size ? ` ${row.unit_size}` : ''}
          </span>
          {row.unit_warning && <span className="block whitespace-normal text-xs text-amber-800">{row.unit_warning}</span>}
        </>
      ),
    },
    {
      key: 'outstanding_value',
      header: 'Value',
      sortable: true,
      render: (row) => <span className="font-mono text-sm">{fmt(row.outstanding_value)}</span>,
    },
    {
      key: 'po_status',
      header: 'PO Status',
      sortable: true,
      render: (row) => (
        <Badge variant={statusToBadgeVariant[row.po_status] || 'default'}>
          {row.po_status === 'closed' ? 'closed short' : row.po_status.replace(/_/g, ' ')}
        </Badge>
      ),
    },
    {
      key: 'expected_delivery_date',
      header: 'Expected',
      sortable: true,
      render: (row) => {
        if (!row.expected_delivery_date) return <span className="text-gray-300">—</span>;
        const d = parseLocalDate(row.expected_delivery_date);
        const overdue = isOverdue(row.expected_delivery_date, today);
        return (
          <span className={overdue ? 'text-red-600 font-medium' : ''}>
            {d.toLocaleDateString()}
            {overdue && <AlertTriangle className="w-3 h-3 inline ml-1" />}
          </span>
        );
      },
    },
  ];

  // ─── Bulk action handlers ───────────────────────────────────
  const handleExportCSV = () => {
    exportToCSV(selectedRows as unknown as Record<string, unknown>[], [
      { key: 'po_number', header: 'PO #' },
      { key: 'vendor', header: 'Vendor' },
      { key: 'status', header: 'Status' },
      ...(isAdmin ? [{ key: 'total_cost', header: 'Total Cost', format: (v: unknown) => fmtCSV(v as number) }] : []),
      { key: 'submitted_date', header: 'Submitted', format: (v) => fmtDateCSV(v as string) },
      { key: 'expected_delivery_date', header: 'Expected Delivery', format: (v) => fmtDateCSV(v as string) },
    ], 'purchase_orders');
    toast('success', `Exported ${selectedRows.length} PO(s) to CSV`);
  };

  const handleExportPDF = async () => {
    setExporting(true);
    try {
      const pdfCols: ReportPdfColumn[] = [
        { header: 'PO #', key: 'po_number' },
        { header: 'Vendor', key: 'vendor' },
        { header: 'Status', key: 'status' },
        ...(isAdmin ? [{ header: 'Total Cost', key: 'total_cost', align: 'right' as const, format: (v: unknown) => fmt(Number(v)) }] : []),
        { header: 'Submitted', key: 'submitted_date', format: formatSubmittedDate },
        { header: 'Expected', key: 'expected_delivery_date', format: formatPdfDate },
      ];
      await downloadReportPdf({
        title: 'Purchase Orders',
        subtitle: `${selectedRows.length} PO(s) selected`,
        columns: pdfCols,
        data: selectedRows as unknown as Record<string, unknown>[],
      });
      toast('success', `Downloaded PDF with ${selectedRows.length} PO(s)`);
    } catch (err) {
      toast('error', sanitizeError(err));
    }
    setExporting(false);
  };

  const outstandingFilters = [
    vendorFilter && `Vendor: ${vendorFilter}`,
    outstandingSearch.trim() && `Search: ${outstandingSearch.trim()}`,
  ].filter(Boolean).join(' | ');

  const handleExportOutstandingCSV = () => {
    exportToCSV(filteredOutstanding as unknown as Record<string, unknown>[], [
      { key: 'vendor', header: 'Vendor' },
      { key: 'po_number', header: 'PO #' },
      { key: 'product_name', header: 'Product' },
      { key: 'unit_size', header: 'Unit' },
      ...(filteredOutstanding.some(row => row.unit_warning) ? [{ key: 'unit_warning', header: 'Unit Warning' }] : []),
      { key: 'quantity_ordered', header: 'Qty Ordered' },
      { key: 'quantity_received', header: 'Qty Received' },
      { key: 'quantity_remaining', header: 'Qty Remaining', format: displayQuantity },
      ...(isAdmin ? [
        { key: 'unit_cost', header: 'Unit Cost', format: (v: unknown) => fmtCSV(v as number) },
        { key: 'outstanding_value', header: 'Outstanding Value', format: (v: unknown) => fmtCSV(v as number) },
      ] : []),
      { key: 'po_status', header: 'PO Status' },
      { key: 'expected_delivery_date', header: 'Expected Delivery', format: (v) => fmtDateCSV(v as string) },
      ...(outstandingFilters ? [{ key: 'filters', header: 'Report Filters', format: () => outstandingFilters }] : []),
    ], outstandingFilters ? 'outstanding_po_items_filtered' : 'outstanding_po_items');
    toast('success', `Exported ${filteredOutstanding.length} outstanding item(s) to CSV`);
  };

  const handleExportOutstandingPDF = async () => {
    setExporting(true);
    try {
      const pdfCols: ReportPdfColumn[] = [
        { header: 'Vendor', key: 'vendor' },
        { header: 'PO #', key: 'po_number' },
        { header: 'Product', key: 'product_name' },
        { header: 'Unit', key: 'unit_size' },
        ...(filteredOutstanding.some(row => row.unit_warning) ? [{ header: 'Unit Warning', key: 'unit_warning' }] : []),
        { header: 'Ordered', key: 'quantity_ordered', align: 'right' },
        { header: 'Received', key: 'quantity_received', align: 'right' },
        { header: 'Remaining', key: 'quantity_remaining', align: 'right', format: displayQuantity },
        ...(isAdmin ? [{ header: 'Value', key: 'outstanding_value', align: 'right' as const, format: (v: unknown) => fmt(Number(v)) }] : []),
        { header: 'Expected', key: 'expected_delivery_date', format: formatPdfDate },
      ];
      await downloadReportPdf({
        title: 'Outstanding PO Items',
        subtitle: outstandingFilters || 'All Vendors',
        columns: pdfCols,
        data: filteredOutstanding as unknown as Record<string, unknown>[],
      });
      toast('success', `Downloaded PDF with ${filteredOutstanding.length} outstanding item(s)`);
    } catch (err) {
      toast('error', sanitizeError(err));
    }
    setExporting(false);
  };

  const handleCancel = async () => {
    if (!profile || activeCancellations.has(profile.id)) return;
    setCancelModalOpen(false);
    const batch = selectedRows.filter(isCancellable);
    let cancelledCount = 0;
    let attempted = 0;
    const confirmOwner = async () => {
      // Retry a transient read once. Only a confirmed owner can continue or see results.
      const same = await isSameCancellationAccount(profile.id) ?? await isSameCancellationAccount(profile.id);
      if (same && authUserIdRef.current === profile.id) return true;
      const reason = same === null
        ? 'We could not confirm your account during cancellation.'
        : 'Your account changed while purchase orders were being cancelled.';
      const counts = `${cancelledCount} confirmed, ${attempted - cancelledCount} unconfirmed, ${batch.length - attempted} not attempted.`;
      cancellationNotices.set(profile.id, `${reason} ${counts} Review order statuses before retrying.`);
      return false;
    };
    try {
      for (const [index, po] of batch.entries()) {
        showCancellation(profile.id, `Preparing cancellation ${po.po_number} (${index + 1} of ${batch.length})`);
        if (!await confirmOwner()) return;
        showCancellation(profile.id, `Cancelling ${po.po_number} (${index + 1} of ${batch.length})`);
        // KI-182: retain one random key per user and PO across route changes, so an uncertain result replays
        // the same intent; a key built from the user and PO could be guessed and used first elsewhere.
        const userKeys = cancellationKeys.get(profile.id) ?? new Map<string, string>();
        cancellationKeys.set(profile.id, userKeys);
        const idempotencyKey = userKeys.get(po.id) ?? cancelIdem.getKeyFor(po.id);
        userKeys.set(po.id, idempotencyKey);
        try {
          attempted++;
          const { data, error } = await supabase.rpc('cancel_purchase_order', {
            p_po_id: po.id,
            p_performed_by: profile.id,
            p_idempotency_key: idempotencyKey,
          });
          if (error) throw error;
          const reply = assertRpcResult<{ po_id: string; status: string }>(data, 'cancel_purchase_order');
          if (reply.po_id !== po.id || !['cancelled', 'already_cancelled'].includes(reply.status)) {
            throw new Error('Cancellation was not confirmed. Check the order status before retrying.');
          }
          cancelIdem.resetKeyFor(po.id);
          userKeys.delete(po.id);
          cancelledCount++;
          if (!userKeys.size) cancellationKeys.delete(profile.id);
        } catch (err) {
          Sentry.captureException(toSentryError(err), { tags: { action: 'cancel_purchase_order' } });
          if (!await confirmOwner()) return;
          toast('error', `Failed to cancel PO ${po.po_number}: ${sanitizeError(err)}`);
        }
      }
      if (cancelledCount > 0 && await confirmOwner()) {
        toast('success', `Cancelled ${cancelledCount} purchase order(s)`);
      }
    } finally {
      if (authUserIdRef.current === profile.id) clearSelection();
      showCancellation(profile.id, '');
    }
  };

  const bulkActions = [
    { key: 'csv', label: 'Export CSV', icon: <Download className="w-4 h-4" />, onClick: handleExportCSV },
    { key: 'pdf', label: 'Download PDF', icon: <FileText className="w-4 h-4" />, onClick: handleExportPDF, loading: exporting },
    { key: 'cancel', label: 'Cancel POs', icon: <XCircle className="w-4 h-4" />, onClick: () => setCancelModalOpen(true), variant: 'danger' as const },
  ];

  if (loading) {
    return (
      <div className="p-6 space-y-6">
        {cancelProgress && (
          <div role="status" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950">
            <strong>{cancelProgress}</strong>
            <p>{CANCELLATION_WARNING}</p>
          </div>
        )}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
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
      <PageHeader
        title="Purchase"
        accent="Orders"
        subtitle={<HelpTip text="Manage supplier purchase orders. Use the 'Outstanding Items' tab to see all products still awaiting delivery across all POs — no need to check each PO individually." />}
        actions={(
          <>
          {activeTab === 'all' && canBulkAction && (
            <BulkActionBar
              selectedCount={selectedCount}
              actions={bulkActions}
              onDeselectAll={clearSelection}
            />
          )}
        {canManagePO && activeTab === 'all' && (
          <div className="flex gap-2">
            <Button
              variant="secondary"
              icon={<Upload className="w-4 h-4" />}
              showChevron={false}
              onClick={() => setImportOpen(true)}
            >
              Import from PDF
            </Button>
            <Button icon={<Plus className="w-4 h-4" />} onClick={() => navigate('/purchase-orders/new')}>
              New PO
            </Button>
          </div>
        )}
        {activeTab === 'outstanding' && (
          <div className="flex gap-2">
            <Button
              variant="secondary"
              icon={<Download className="w-4 h-4" />}
              showChevron={false}
              onClick={handleExportOutstandingCSV}
              disabled={outstandingLoading || cancelling || filteredOutstanding.length === 0}
            >
              Export CSV
            </Button>
            <Button
              variant="secondary"
              icon={<FileText className="w-4 h-4" />}
              showChevron={false}
              onClick={handleExportOutstandingPDF}
              disabled={outstandingLoading || cancelling || filteredOutstanding.length === 0 || exporting}
            >
              {exporting ? 'Generating...' : 'Download PDF'}
            </Button>
          </div>
        )}
          </>
        )}
      />

      {cancelProgress && (
        <div role="status" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950">
          <strong>{cancelProgress}</strong>
          <p>{CANCELLATION_WARNING}</p>
        </div>
      )}

      {/* Tab Toggle */}
      <div className="flex border-b border-gray-200">
        <button
          onClick={() => setActiveTab('all')}
          className={`px-4 py-2.5 text-sm font-medium border-b-2 transition-colors ${
            activeTab === 'all'
              ? 'border-crx-green text-crx-green'
              : 'border-transparent text-secondary hover:text-nav-dark hover:border-gray-300'
          }`}
        >
          All POs
        </button>
        <button
          onClick={() => setActiveTab('outstanding')}
          className={`px-4 py-2.5 text-sm font-medium border-b-2 transition-colors flex items-center gap-2 ${
            activeTab === 'outstanding'
              ? 'border-crx-green text-crx-green'
              : 'border-transparent text-secondary hover:text-nav-dark hover:border-gray-300'
          }`}
        >
          <Package className="w-4 h-4" />
          Outstanding Items
          {!cancelling && !outstandingLoading && outstandingItems.length > 0 && (
            <span className={`text-xs px-1.5 py-0.5 rounded-full ${
              activeTab === 'outstanding' ? 'bg-crx-green/10 text-crx-green' : 'bg-gray-100 text-secondary'
            }`}>
              {outstandingItems.length}
            </span>
          )}
        </button>
      </div>

      {/* ─── All POs Tab ─── */}
      {activeTab === 'all' && (
        <>
          {/* Hide previous counts until the latest read succeeds. */}
          {!cancelling && !loadFailed && !refreshing && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <button disabled={recovering} onClick={() => setStatusFilter(statusFilter === 'draft' ? '' : 'draft')} className="text-left">
              <Card>
                <div className="flex items-center gap-3 mb-2">
                  <div className="w-10 h-10 rounded-lg bg-gray-100 flex items-center justify-center">
                    <FileText className="w-5 h-5 text-gray-500" />
                  </div>
                  <span className="text-sm text-secondary">Draft</span>
                </div>
                <p className="text-2xl font-semibold font-heading text-gray-500">{counts.draft}</p>
              </Card>
            </button>
            <button disabled={recovering} onClick={() => setStatusFilter(statusFilter === 'submitted' ? '' : 'submitted')} className="text-left">
              <Card>
                <div className="flex items-center gap-3 mb-2">
                  <div className="w-10 h-10 rounded-lg bg-blue-50 flex items-center justify-center">
                    <Clock className="w-5 h-5 text-blue-600" />
                  </div>
                  <span className="text-sm text-secondary">Awaiting Receipt</span>
                </div>
                <p className="text-2xl font-semibold font-heading text-blue-600">{counts.submitted}</p>
              </Card>
            </button>
            <button disabled={recovering} onClick={() => setStatusFilter(statusFilter === 'partially_received' ? '' : 'partially_received')} className="text-left">
              <Card>
                <div className="flex items-center gap-3 mb-2">
                  <div className="w-10 h-10 rounded-lg bg-amber-50 flex items-center justify-center">
                    <PackageCheck className="w-5 h-5 text-amber-600" />
                  </div>
                  <span className="text-sm text-secondary">Partially Received</span>
                </div>
                <p className="text-2xl font-semibold font-heading text-amber-600">{counts.partial}</p>
              </Card>
            </button>
            <button disabled={recovering} onClick={() => setStatusFilter(statusFilter === 'fully_received' ? '' : 'fully_received')} className="text-left">
              <Card>
                <div className="flex items-center gap-3 mb-2">
                  <div className="w-10 h-10 rounded-lg bg-crx-green-light flex items-center justify-center">
                    <CheckCircle2 className="w-5 h-5 text-crx-green" />
                  </div>
                  <span className="text-sm text-secondary">Fully Received</span>
                </div>
                <p className="text-2xl font-semibold font-heading text-crx-green">{counts.full}</p>
              </Card>
            </button>
          </div>
          )}

          {recovering && (
            <div role="alert" className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
              <p>Unconfirmed imports. Only matching vendors and references are shown. Check each order against the original.
                These are possible matches from notes. Older or edited notes may be incomplete. Reloading clears this warning. If a match is missing or unclear, ask an admin to check before importing again.</p>
              <ul>{unconfirmed.map(({ vendor, reference }, index) => (
                <li key={index} className="break-words">{vendor} · {reference}</li>
              ))}</ul>
              <Button variant="secondary" onClick={() => {
                clearSelection();
                pendingReview = null;
                setReview(null);
                setStatusFilter('');
                setCostReviewOnly(false);
                setPoSearch('');
              }}>Show all orders</Button>
            </div>
          )}
          {/* Data Table */}
          <Card padding={false}>
            <div className="p-5">
              <DataTable<PurchaseOrder>
                data={visiblePOs}
                columns={columns}
                searchable={!recovering}
                searchPlaceholder="Search purchase orders..."
                searchValue={poSearch}
                onSearchChange={setPoSearch}
onRowClick={!cancelling && !refreshing ? (row) => navigate(`/purchase-orders/${row.id}`) : undefined}
                emptyTitle={recovering || poSearch.trim() ? 'No matching purchase orders' : 'No purchase orders'}
                emptyDescription={recovering || poSearch.trim()
                  ? 'Try the vendor or PO number. If an import was unconfirmed, ask an admin to check before importing again.'
                  : 'Create a PO to order products from vendors'}
                emptyAction={
                  canManagePO && !recovering && !poSearch.trim() ? (
                    <Button icon={<Plus className="w-4 h-4" />} onClick={() => navigate('/purchase-orders/new')}>
                      New PO
                    </Button>
                  ) : undefined
                }
                loading={loading || refreshing}
                loadError={loadFailed}
                onRetry={() => { setLoading(true); fetchPOs(); }}
                filters={!recovering && (
                  <div className="flex gap-2 items-center flex-wrap">
                    <select
                      value={statusFilter}
                      onChange={(e) => setStatusFilter(e.target.value)}
                      aria-label="Filter by PO status"
                      className="px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                    >
                      <option value="">All Statuses</option>
                      <option value="draft">Draft</option>
                      <option value="submitted">Submitted</option>
                      <option value="partially_received">Partially Received</option>
                      <option value="fully_received">Fully Received</option>
                      <option value="cancelled">Cancelled</option>
                      <option value="closed">Closed Short</option>
                    </select>
                    {statusFilter && (
                      <button
                        onClick={() => setStatusFilter('')}
                        className="text-xs text-crx-green hover:underline"
                      >
                        Clear
                      </button>
                    )}
                    {isAdmin && (
                      <button
                        type="button"
                        onClick={() => setCostReviewOnly((on) => !on)}
                        disabled={!costReviewFlagsLoaded}
                        aria-pressed={costReviewOnly}
                        className={`px-3 py-2 text-sm rounded-lg border transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${costReviewOnly
                          ? 'border-amber-300 bg-amber-50 text-amber-800'
                          : 'border-gray-200 text-secondary hover:text-nav-dark'}`}
                      >
                        Costs to confirm ({costReviewFlagsLoaded ? costReviewPoIds.size : '?'})
                      </button>
                    )}
                    {canBulkAction && selectablePOs.length > 0 && (
                      <button
                        onClick={toggleAll}
                        className="px-3 py-2 text-xs font-medium text-secondary hover:text-nav-dark transition-colors"
                      >
                        {allSelected ? 'Deselect All' : 'Select All'}
                      </button>
                    )}
                  </div>
                )}
              />
            </div>
          </Card>
        </>
      )}

      {/* ─── Outstanding Items Tab ─── */}
      {activeTab === 'outstanding' && cancelling && (
        <p role="status">Outstanding items will refresh when cancellations finish.</p>
      )}
      {activeTab === 'outstanding' && !cancelling && (
        <>
          {/* Summary Cards: hidden after a failed read, where the totals would read 0 and $0 */}
          {!outstandingLoading && !outstandingFailed && (
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-4">
            <Card>
              <div className="flex items-center gap-3 mb-2">
                <div className="w-10 h-10 rounded-lg bg-amber-50 flex items-center justify-center">
                  <Package className="w-5 h-5 text-amber-600" />
                </div>
                <span className="text-sm text-secondary">Line Items</span>
              </div>
              <p className="text-2xl font-semibold font-heading text-amber-600">{outstandingStats.totalItems}</p>
            </Card>
            <Card>
              <div className="flex items-center gap-3 mb-2">
                <div className="w-10 h-10 rounded-lg bg-blue-50 flex items-center justify-center">
                  <PackageCheck className="w-5 h-5 text-blue-600" />
                </div>
                <span className="text-sm text-secondary">Total Qty</span>
              </div>
              <p className="text-2xl font-semibold font-heading text-blue-600">
                {outstandingStats.totalQty === null
                  ? (outstandingStats.totalItems ? 'By line' : '0')
                  : `${displayQuantity(outstandingStats.totalQty)} ${outstandingStats.unit}`}
              </p>
            </Card>
            {isAdmin && (
            <Card>
              <div className="flex items-center gap-3 mb-2">
                <div className="w-10 h-10 rounded-lg bg-crx-green-light flex items-center justify-center">
                  <FileText className="w-5 h-5 text-crx-green" />
                </div>
                <span className="text-sm text-secondary">Outstanding Value</span>
              </div>
              <p className="text-2xl font-semibold font-heading text-crx-green">{fmt(outstandingStats.totalValue)}</p>
            </Card>
            )}
            <Card>
              <div className="flex items-center gap-3 mb-2">
                <div className="w-10 h-10 rounded-lg bg-gray-100 flex items-center justify-center">
                  <Clock className="w-5 h-5 text-gray-500" />
                </div>
                <span className="text-sm text-secondary">Vendors</span>
              </div>
              <p className="text-2xl font-semibold font-heading text-gray-600">{outstandingStats.vendorCount}</p>
            </Card>
            <Card>
              <div className="flex items-center gap-3 mb-2">
                <div className="w-10 h-10 rounded-lg bg-red-50 flex items-center justify-center">
                  <AlertTriangle className="w-5 h-5 text-red-500" />
                </div>
                <span className="text-sm text-secondary">Overdue</span>
              </div>
              <p className="text-2xl font-semibold font-heading text-red-500">{outstandingStats.overdue}</p>
            </Card>
          </div>
          )}

          {/* Outstanding Items Table */}
          <Card padding={false}>
            <div className="p-5">
              <DataTable<OutstandingItem>
                data={filteredOutstanding}
                columns={isAdmin ? outstandingColumns : outstandingColumns.filter((c) => c.key !== 'outstanding_value')}
                searchable
                searchPlaceholder="Search by product, vendor, or PO#..."
                searchValue={outstandingSearch}
                onSearchChange={setOutstandingSearch}
                onRowClick={!cancelling ? (row) => navigate(`/purchase-orders/${row.purchase_order_id}`) : undefined}
                emptyTitle="No outstanding items"
                emptyDescription="No submitted or partially received lines with stock left to receive match this view."
                loading={outstandingLoading}
                loadError={outstandingFailed}
                onRetry={fetchOutstandingItems}
                filters={
                  <div className="flex gap-2 items-center flex-wrap">
                    <select
                      value={vendorFilter}
                      onChange={(e) => setVendorFilter(e.target.value)}
                      aria-label="Filter by vendor"
                      className="px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                    >
                      <option value="">All Vendors</option>
                      {outstandingVendors.map((v) => (
                        <option key={v} value={v}>{v}</option>
                      ))}
                    </select>
                    {vendorFilter && (
                      <button
                        onClick={() => setVendorFilter('')}
                        className="text-xs text-crx-green hover:underline"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                }
              />
            </div>
          </Card>
        </>
      )}

      <BulkPOImport
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onSuccess={(orders = []) => {
          setImportOpen(false);
          if (orders.length && profile) {
            const combined = [...unconfirmed, ...orders];
            pendingReview = { userId: profile.id, orders: combined.filter((item, i) =>
              combined.findIndex(row => row.vendor === item.vendor && row.reference === item.reference) === i) };
            setReview(pendingReview);
            setLoading(true);
            clearSelection();
            setStatusFilter('');
            setCostReviewOnly(false);
            setPoSearch('');
          }
          fetchPOs();
        }}
      />

      <BulkDeleteConfirmModal
        open={cancelModalOpen && selectedCount > 0}
        onClose={() => setCancelModalOpen(false)}
        count={selectedCount}
        entityName="purchase order"
        actionWord="cancel"
        onConfirm={handleCancel}
      />
    </div>
  );
}
