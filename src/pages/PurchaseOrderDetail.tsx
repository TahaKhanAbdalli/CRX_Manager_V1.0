import { useEffect, useLayoutEffect, useRef, useState , useCallback } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { PackageCheck, Pencil, Ban, Download, Send, RotateCcw, MessageSquarePlus, FileDown, Mail, PackageX } from 'lucide-react';
import Card, { CardHeader } from '../components/ui/Card';
import Button from '../components/ui/Button';
import Badge, { statusToBadgeVariant } from '../components/ui/Badge';
import Modal from '../components/ui/Modal';
import Input from '../components/ui/Input';
import Select from '../components/ui/Select';
import { useToast } from '../components/ui/Toast';
import { useAuth } from '../contexts/AuthContext';
import { supabase, sanitizeError, assertRpcResult, hasRpcCode, RpcErrorCodes } from '../lib/db';
import { runCriticalAction } from '../lib/criticalAction';
import { useIdempotencyKey } from '../hooks/useIdempotencyKey';
import { useActiveWarehouses, warehouseOptions } from '../hooks/useActiveWarehouses';
import { fingerprintIntentPayload, getIdempotencyBindingRejection } from '../lib/idempotency';
import {
  UNCERTAIN_MUTATION_INTENT_CONFLICT,
  UNCERTAIN_MUTATION_OTHER_SURFACE_MESSAGE,
  UNCERTAIN_MUTATION_RECONCILIATION_MESSAGE,
  useUncertainMutationIntent,
} from '../hooks/useUncertainMutationIntent';
import {
  purchaseOrderCentsToDollars,
  purchaseOrderLineTotalCents,
  purchaseOrderUnitCostCents,
} from '../lib/purchaseOrderMoney';
import { buildPurchaseOrderEditItemsPayload } from '../lib/purchaseOrderEditPayload';
import { notifyDamagedReceiving } from '../lib/notificationTriggers';
import { logActivity } from '../lib/activityLogger';
import Breadcrumbs from '../components/ui/Breadcrumbs';
import { parseLocalDate } from '../lib/dateUtils';
import { formatCents, formatUSD as fmt } from '../lib/money';
import { isWholeCentDollarInput, MONEY_PRECISION_MESSAGE, parseDollarsToCents } from '../lib/parseCents';
import QuickTaskModal from '../components/team/QuickTaskModal';
import RelatedNotes from '../components/team/RelatedNotes';
import HelpTip from '../components/ui/HelpTip';
import PurchaseOrderVendorBills from '../components/purchase-orders/PurchaseOrderVendorBills';
import type { PurchaseOrder, PurchaseOrderItem, PurchaseOrderItemCostChange, PurchaseOrderCostChangeSource, POStatus, ReceivingRecord, ReceivingCondition, UsableReceivingCondition, LinkedEntityType, Vendor } from '../types';
import ConfirmModal from '../components/ui/ConfirmModal';
import { buildPurchaseOrderEmailPayload, purchaseOrderEmailBlocker, sendEmail } from '../lib/emailService';
import { COMPANY_ORDERING_EMAIL } from '../lib/companyInfo';
import type { PdfPurchaseOrderData } from '../lib/purchaseOrderPdf';
import { purchaseOrderPdfFingerprint } from '../lib/purchaseOrderFingerprint';
import { Sentry } from '../lib/sentry';
import { fetchAllRows, pageWithList } from '../lib/pagedRead';
import { LoadFailedState } from '../components/ui/EmptyState';
import { getIdempotencyMismatchResult } from '../lib/idempotency';
import { ProductOptionDetails, type ProductOptionPresentationModel } from '../components/products/ProductOptionPresentation';
import { ProductSearchResultRow } from '../components/products/ProductSearchResultRow';
import { PRODUCT_COLUMNS, PURCHASE_ORDER_COLUMNS, PURCHASE_ORDER_ITEM_COLUMNS, withAdminCost, withAdminCosts } from '../lib/costFields';
import ClearExpiredIntentButton from '../components/ClearExpiredIntentButton';
import { toSentryError } from '../lib/sentryError';
import { wholeItemMessage } from '../lib/units';
import { blockedRetryMessage, receiptUnitWarning, receivingUnit, sumReceiptQuantities, checkShortBalances, CHANGED_RECEIPT_HELP, ENDED_RECEIPT_HELP, isUsableReceivingCondition, USABLE_RECEIVING_CONDITIONS, USABLE_RECEIVING_HELP } from '../lib/usableReceiving';

const COST_CHANGE_SOURCE_LABEL: Record<PurchaseOrderCostChangeSource, string> = {
  entered: 'Entered on the PO',
  edited: 'Edited on the PO',
  catalog_default: 'Catalog cost (rep line)',
  set_by_admin: 'Set / corrected by admin',
  confirmed: 'Confirmed by admin',
};

type PickerProduct = ProductOptionPresentationModel & {
  unit_size?: string | null;
};

/* ─── Condition badge helpers ─── */
const conditionVariant = (c: string): 'success' | 'error' | 'warning' | 'default' => {
  if (c === 'good') return 'success';
  if (c === 'damaged' || c === 'wrong_product') return 'error';
  if (c === 'short' || c === 'mixed') return 'warning';
  return 'default';
};
const conditionLabel = (c: string) =>
  c.replace(/_/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());

/** Vendor names match ignoring case and runs of spaces (the send-email gate does the same). */
const normalizeVendorName = (name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase();

/* ─── Per-item receive state ─── */
interface ReceiveItemState {
  qty: string;
  condition: UsableReceivingCondition;
  lot_number: string;
  notes: string;
}

function receiptBalance(item: PurchaseOrderItem, quantity = 0) {
  return sumReceiptQuantities([item.quantity_ordered, -item.quantity_received, -quantity]);
}

function hasReceiptDetails(entry: ReceiveItemState) {
  return entry.condition !== 'good' || entry.lot_number.trim() !== '' || entry.notes.trim() !== '';
}

function receiptUnit(item: PurchaseOrderItem) {
  return receivingUnit(item.product, item.unit_size);
}

function invalidReceiptLine(items: PurchaseOrderItem[], entries: Record<string, ReceiveItemState>) {
  for (const item of items) {
    const entry = entries[item.id];
    if (!entry) continue;
    const quantity = Number(entry.qty);
    const name = item.product?.product_name || item.product_name || 'this item';
    if (!Number.isFinite(quantity) || quantity < 0) {
      return `Enter zero or a positive quantity for "${name}".`;
    }
    if (quantity === 0 && hasReceiptDetails(entry)) {
      return `Enter a quantity greater than zero for "${name}", or remove its receipt details to skip it.`;
    }
    if (!quantity) continue;
    const balance = receiptBalance(item, quantity);
    if (!Number.isFinite(balance)) return `Reload the order to check the balance for "${name}".`;
    if (entry.condition === 'short' && balance <= 0) {
      return `Choose Good for "${name}". Short requires a remaining balance.`;
    }
    const message = wholeItemMessage(name, receivingUnit(item.product) || receiptUnit(item), quantity);
    if (message) return message;
  }
  return null;
}

interface ReceivePoIntent {
  performedBy: string;
  itemsPayload: Array<{
    po_item_id: string;
    quantity: number;
    condition: ReceivingCondition;
    lot_number: string | null;
    notes: string | null;
    storage_location: string;
  }>;
  finalPayload: Array<{
    po_item_id: string;
    quantity: number;
    condition: ReceivingCondition;
    lot_number: string | null;
    notes: string | null;
    storage_location: string;
    over_receive_reason?: string;
  }>;
  allowOverReceive: boolean;
  storageLocation: string;
}

export default function PurchaseOrderDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { role, profile } = useAuth();
  const { toast } = useToast();
  const receiveIntent = useUncertainMutationIntent<ReceivePoIntent>({
    operation: 'receive_po_items',
    userId: profile?.id || '',
    surface: 'purchase-order-detail',
    scope: id || '',
    getIntentIdentity: (intent) => ({
      p_items: intent.finalPayload,
      p_performed_by: intent.performedBy,
      p_allow_over_receive: intent.allowOverReceive,
    }),
  });
  const savePOIdem = useIdempotencyKey('save_purchase_order', profile?.id || '');
  const {
    getKey: getSubmitPOKey,
    resetKey: resetSubmitPOKey,
  } = useIdempotencyKey('submit_purchase_order', `${profile?.id || ''}:${id || ''}`);
  const cancelPOIdem = useIdempotencyKey('cancel_purchase_order', profile?.id || '');
  const closePOIdem = useIdempotencyKey('close_purchase_order_short', profile?.id || '');
  const reverseIdem = useIdempotencyKey('reverse_receiving_record', profile?.id || '');
  const setCostsIdem = useIdempotencyKey('set_purchase_order_item_costs', profile?.id || '');
  const [poPdfBusy, setPoPdfBusy] = useState(false);
  // The vendor and PDF data an admin is about to confirm emailing.
  const [emailPO, setEmailPO] = useState<{ data: PdfPurchaseOrderData; header: PurchaseOrder; lines: PurchaseOrderItem[] } | null>(null);
  const [emailingPO, setEmailingPO] = useState(false);
  const [po, setPo] = useState<PurchaseOrder | null>(null);
  const [items, setItems] = useState<PurchaseOrderItem[]>([]);
  // Kept across a failed send so a retry replays the same email, never a second one.
  // Scoped to what the PDF says: after a cost or quantity change a send is a new email,
  // not a replay of the old one.
  const emailPOIdem = useIdempotencyKey(
    'email_purchase_order',
    `${profile?.id || ''}:${id || ''}`,
    purchaseOrderPdfFingerprint(po, items),
  );
  const [loading, setLoading] = useState(true);
  const [savingOther, setSaving] = useState(false);
  const [receiving, setReceiving] = useState(false);
  const saving = savingOther || receiving;
  const [quickTaskOpen, setQuickTaskOpen] = useState(false);

  /* Receive modal state */
  const [receiveOpen, setReceiveOpen] = useState(false);
  const receiveFillRef = useRef<HTMLDivElement>(null);
  // Bumped on every open, so a late receipt only closes the form that sent it (#3634).
  const receiveFormGenRef = useRef(0);
  const blockedRetry = blockedRetryMessage(receiveIntent.unresolvedIntent?.finalPayload);
  const [balanceError, setBalanceError] = useState<string | null>(null);
  const staleBalance = !receiveIntent.isIntentLocked && balanceError;
  const canCloseReceive = !saving && (!receiveIntent.isIntentLocked || receiveIntent.isForeignIntentLocked || !!blockedRetry);
  const [receiveCleanupFailed, setReceiveCleanupFailed] = useState(false);
  const [receiveItems, setReceiveItems] = useState<Record<string, ReceiveItemState>>({});
  const [storageLocation, setStorageLocation] = useState('Main Warehouse');
  const activeWarehouses = useActiveWarehouses();
  const [receiveStep, setReceiveStep] = useState<'fill' | 'review' | 'recovered'>('fill');
  const recoveryEnded = receiveStep === 'recovered' && !receiveIntent.isIntentLocked;
  // Phase 21 — Cleanup G2: over-receive is now opt-in (admin-only) with a required reason.
  // The previous default `p_allow_over_receive: true` produced 15 actual over-receive
  // events in production by accepting whatever quantity was entered without a check.
  const [allowOverReceive, setAllowOverReceive] = useState(false);
  const [overReceiveReason, setOverReceiveReason] = useState('');

  // React Router can reuse this component when only the route parameter changes.
  // The durable receiving record is PO-scoped; the submit key still rotates here.
  useEffect(() => {
    resetSubmitPOKey();
    setReceiveOpen(false);
    setReceiveCleanupFailed(false);
  }, [id, resetSubmitPOKey]);

  useEffect(() => {
    const recovered = receiveIntent.unresolvedIntent;
    // Review reads the frozen payload directly. Never copy it into a fresh draft.
    if (!recovered || receiving) return;
    setStorageLocation(recovered.storageLocation);
    setAllowOverReceive(recovered.allowOverReceive);
    setOverReceiveReason(recovered.finalPayload.find((item) => item.over_receive_reason)?.over_receive_reason || '');
    setReceiveStep('recovered');
    receiveFormGenRef.current += 1;
    setReceiveOpen(true);
  }, [receiveIntent.unresolvedIntent, receiving]);

  /* Admin unit-cost entry, correction and confirmation (Option B, Mason 2026-10-20: reps order and receive without cost) */
  const [costOpen, setCostOpen] = useState(false);
  const [costItems, setCostItems] = useState<PurchaseOrderItem[]>([]);
  const [costDrafts, setCostDrafts] = useState<Record<string, string>>({});
  const [costReason, setCostReason] = useState('');
  /* Admin-only cost history (purchase_order_item_cost_changes; RLS returns nothing to anyone else) */
  const [costHistory, setCostHistory] = useState<Array<PurchaseOrderItemCostChange & { changed_by_name: string; product_name: string }>>([]);
  // "No cost changes" is shown only after a load succeeded; a pending or failed load says so.
  const [costHistoryStatus, setCostHistoryStatus] = useState<'loading' | 'ready' | 'error'>('loading');

  /* Edit modal state */
  const [editOpen, setEditOpen] = useState(false);
  // Whether the edit form was filled while the viewer was an admin, so it holds the real costs. A rep's
  // form holds "0" for every cost; if the session is promoted before Save, those must not be sent (Codex).
  const [editHasCosts, setEditHasCosts] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [closeShortOpen, setCloseShortOpen] = useState(false);
  const [closeShortReason, setCloseShortReason] = useState('');
  const [cancelReason, setCancelReason] = useState('');
  const [editForm, setEditForm] = useState({
    vendor: '',
    status: 'draft' as POStatus,
    submitted_date: '',
    expected_delivery_date: '',
    notes: '',
  });
  const [editItems, setEditItems] = useState<Array<{
    id: string;
    product_id: string;
    product_name: string;
    unit_size: string;
    quantity_ordered: string;
    unit_cost: string;
    quantity_received: number;
    product: PickerProduct | null;
  }>>([]);
  const [editProductSearch, setEditProductSearch] = useState<number | null>(null); // index of item being changed
  const [editProductQuery, setEditProductQuery] = useState('');
  const [editProductResults, setEditProductResults] = useState<PickerProduct[]>([]);

  /* Receiving history */
  const [receivingHistory, setReceivingHistory] = useState<ReceivingRecord[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  // A failed history read says so, never "No items have been received yet."
  const [historyFailed, setHistoryFailed] = useState(false);
  // The PO id whose header or lines failed to load: shown as "could not be loaded",
  // never as "Purchase order not found" or a header above an empty line list.
  const [loadFailedId, setLoadFailedId] = useState<string | null>(null);

  // React Router reuses this component when only the :id param changes, so the
  // previous PO's header, lines and receiving history are still in state when
  // the next PO starts loading. Blank them synchronously before the load effect
  // below runs: otherwise `fetchPO` sets the new header first and awaits the
  // lines separately, painting PO B's number above PO A's line items.
  // The PO the operator is actually looking at, updated synchronously on every
  // route change. A fetch compares the id it was STARTED for against this, so
  // the two operands never share a source: one comes from the (possibly stale)
  // closure, the other from the live route. Deriving both from `po` or `items`
  // would compare a superseded load against itself and could never fire.
  const routeIdRef = useRef(id);

  useLayoutEffect(() => {
    routeIdRef.current = id;
    setBalanceError(null);
    setReceiveStep('fill');
    setPo(null);
    setItems([]);
    setReceivingHistory([]);
    setHistoryFailed(false);
    setCostHistory([]);
    setCostHistoryStatus('loading');
    setLoading(true);
    setHistoryLoading(true);
    return () => { routeIdRef.current = undefined; };
  }, [id]);

  // Route-currency guard, two halves -- each closes a hole the other cannot.
  //
  // The TICKET orders calls. A fetch may only write state -- including the
  // loading flags it owns -- while it still holds the newest ticket. Without
  // it, PO A's item query landing last would leave PO B's header above PO A's
  // lines, and a receive submitted from that screen carries A's po_item_ids:
  // `receive_po_items` derives the PO from the submitted ids and has no
  // expected-PO parameter to cross-check, so the goods would be recorded
  // against the wrong purchase order.
  //
  // The ROUTE check binds a call to the PO it was started for. A ticket alone
  // cannot do this: every action handler below (receive, reverse, save, submit,
  // cancel) calls `fetchPO` after awaiting an RPC, from the closure of the
  // render it started on. Navigate A -> B while that RPC is in flight and the
  // stale closure re-fetches PO A and MINTS THE NEWEST TICKET for it, so the
  // ticket check certifies A as current and paints A's header and lines at B's
  // URL. Edit and Cancel then act on routed id B while the screen shows A.
  // The same check also covers the gap between the reset above and the load
  // effect below, where a PO A response can land before PO B has taken a
  // ticket at all.
  const poFetchTokenRef = useRef(0);
  const historyFetchTokenRef = useRef(0);
  const costHistoryFetchTokenRef = useRef(0);

  /* Reverse receiving modal */
  const [reverseOpen, setReverseOpen] = useState(false);
  const [reverseRecord, setReverseRecord] = useState<ReceivingRecord | null>(null);
  const [reverseReason, setReverseReason] = useState('');
  const [reversing, setReversing] = useState(false);

  const isAdmin = role === 'admin';
  const canManagePO = role === 'admin' || role === 'sales_rep';
  const canReceive = canManagePO;

  const fetchPO = useCallback(async () => {
    // Refuse a call minted by a stale render closure before it can TAKE THE
    // TICKET. Rejecting it later is not enough: the route effect has already
    // raised `loading` for the PO being navigated to, and a stale call that
    // takes the newest ticket disqualifies that live fetch -- so its answer is
    // refused as superseded, this one's is refused as route-stale, and neither
    // survivor is left to lower the flag. The destination PO then sits on its
    // skeleton until a reload. Found by the `gpt-5.6-sol` push-proof review.
    if (routeIdRef.current !== id) return;

    const token = ++poFetchTokenRef.current;
    const startedForId = id;
    // A superseded fetch owns nothing: it must not write data and must not
    // clear `loading`, which now belongs to the newer fetch still in flight.
    const isCurrentFetch = () =>
      poFetchTokenRef.current === token && routeIdRef.current === startedForId;

    const { data: rawPoData, error: poReadError } = await supabase
      .from('purchase_orders')
      .select(PURCHASE_ORDER_COLUMNS)
      .eq('id', id!)
      .maybeSingle();

    if (!isCurrentFetch()) return;

    // Purchase cost is admin-only (Mason, 2026-10-18).
    let poData = rawPoData as unknown as PurchaseOrder | null;
    let poError: unknown = poReadError;
    if (!poReadError && poData) {
      try {
        poData = await withAdminCost('purchase_orders', poData, isAdmin);
      } catch (costErr) {
        poError = costErr;
      }
      if (!isCurrentFetch()) return;
    }

    // Fails the whole page: a PO shown from an older read, or a header over an
    // empty line list, would let staff receive or edit against lines they cannot see.
    const failLoad = () => {
      setPo(null);
      setItems([]);
      setLoadFailedId(startedForId ?? null);
      setLoading(false);
    };

    if (poError) {
      Sentry.captureException(poError, { tags: { source: 'fetch', action: 'load_purchase_order' } });
      toast('error', 'Failed to load purchase order');
      failLoad();
      return;
    }
    if (poData) {
      const { data: rawItemsData, error: itemsReadError } = await supabase
        .from('purchase_order_items')
        .select(`${PURCHASE_ORDER_ITEM_COLUMNS}, product:products(${PRODUCT_COLUMNS}, product_family:product_families(name))`)
        .eq('purchase_order_id', id!);

      if (!isCurrentFetch()) return;

      let itemsData = (rawItemsData || []) as unknown as PurchaseOrderItem[];
      // No list at all is a failed read, not a PO with no lines.
      let itemsError: unknown = itemsReadError ?? (Array.isArray(rawItemsData) ? null : new Error('purchase order lines read returned no list'));
      if (!itemsError) {
        try {
          itemsData = await withAdminCosts('purchase_order_items', itemsData, isAdmin);
        } catch (costErr) {
          itemsError = costErr;
        }
        if (!isCurrentFetch()) return;
      }

      if (itemsError) {
        Sentry.captureException(itemsError, { tags: { source: 'fetch', action: 'load_purchase_order_items' } });
        toast('error', 'Failed to load purchase order products');
        failLoad();
        return;
      }
      setPo(poData as PurchaseOrder);
      setItems(itemsData);
      setBalanceError(null);
    } else {
      // A missing PO must not leave the previously loaded PO's lines on screen.
      setPo(null);
      setItems([]);
    }
    setLoadFailedId(null);
    setLoading(false);
  }, [id, toast, isAdmin]);

  const fetchReceivingHistory = useCallback(async () => {
    // Refuse a call minted by a stale render closure BEFORE raising the loading
    // flag. The action handlers re-fetch after awaiting their RPC, so a receive
    // started on PO A can call this while the operator is already on PO B. Such
    // a call takes the newest ticket, so the guard below rejects it only AFTER
    // the await -- and by then it has already put the history card on its
    // skeleton with no later fetch coming to take it off. Unlike `fetchPO`,
    // which never raises `loading` itself, this one must screen at the door.
    if (routeIdRef.current !== id) return;

    const token = ++historyFetchTokenRef.current;
    const startedForId = id;
    const isCurrentFetch = () =>
      historyFetchTokenRef.current === token && routeIdRef.current === startedForId;

    setHistoryLoading(true);
    // PR-07 follow-up: dropped receiver FK embed; resolved via profile_public_view.
    const { data, error } = await supabase
      .from('receiving_records')
      .select('*, product:products(product_name)')
      .eq('purchase_order_id', id!)
      .order('received_at', { ascending: false });

    if (!isCurrentFetch()) return;

    if (error || !Array.isArray(data)) {
      // Supabase RETURNS this error (doesn't throw) — surface it instead of
      // silently leaving the receiving history empty (Field Mode F6 class).
      // No list at all is the same failure, not "nothing received yet".
      Sentry.captureException(error ?? new Error('receiving history read returned no list'), { tags: { source: 'fetch', action: 'load_po_receiving_history' } });
      toast('error', 'Could not load receiving history.');
      setReceivingHistory([]);
      setHistoryFailed(true);
    } else {
      const receiverIds = [...new Set(
        (data as Array<{ received_by?: string | null }>)
          .map((r) => r.received_by)
          .filter(Boolean) as string[]
      )];
      const receiverMap: Record<string, string> = {};
      if (receiverIds.length > 0) {
        const { data: receivers } = await supabase
          .from('profile_public_view')
          .select('id, full_name')
          .in('id', receiverIds);
        if (!isCurrentFetch()) return;
        (receivers || []).forEach((p: { id: string | null; full_name: string | null }) => { if (p.id) receiverMap[p.id] = p.full_name ?? ''; });
      }
      const rows = (data as Array<ReceivingRecord & { product?: { product_name: string }; received_by?: string | null }>).map((r) => ({
        ...r,
        product_name: r.product?.product_name || 'Unknown',
        received_by_name: r.received_by ? receiverMap[r.received_by] || 'Unknown' : 'Unknown',
      }));
      setReceivingHistory(rows as ReceivingRecord[]);
      setHistoryFailed(false);
    }
    setHistoryLoading(false);
  }, [id, toast]);

  // Every change to this purchase order's line costs: who, when, from what, to what, and why.
  const fetchCostHistory = useCallback(async () => {
    if (!isAdmin || routeIdRef.current !== id) return;
    const token = ++costHistoryFetchTokenRef.current;
    const startedForId = id;
    const isCurrentFetch = () =>
      costHistoryFetchTokenRef.current === token && routeIdRef.current === startedForId;

    // Paged: one request stops at the row cap, which would silently drop the oldest entries.
    const { data, error } = await fetchAllRows((from, to) => pageWithList(supabase
      .from('purchase_order_item_cost_changes')
      .select('id, purchase_order_id, purchase_order_item_id, product_id, old_unit_cost_cents, new_unit_cost_cents, quantity_received_at_change, source, reason, changed_by, created_at', { count: 'exact' })
      .eq('purchase_order_id', id!)
      .order('created_at', { ascending: false })
      .order('id')
      .range(from, to)));
    if (!isCurrentFetch()) return;
    if (error) {
      Sentry.captureException(error, { tags: { source: 'fetch', action: 'load_po_cost_history' } });
      toast('error', 'Could not load the cost history.');
      setCostHistoryStatus('error');
      return;
    }
    const rows = (data ?? []) as PurchaseOrderItemCostChange[];
    const actorIds = [...new Set(rows.map((r) => r.changed_by).filter(Boolean) as string[])];
    const nameById: Record<string, string> = {};
    if (actorIds.length > 0) {
      const { data: people } = await supabase
        .from('profile_public_view')
        .select('id, full_name')
        .in('id', actorIds);
      if (!isCurrentFetch()) return;
      (people || []).forEach((p: { id: string | null; full_name: string | null }) => { if (p.id) nameById[p.id] = p.full_name ?? ''; });
    }
    // Each entry names the product it was recorded under, not the line's product today.
    const productIds = [...new Set(rows.map((r) => r.product_id).filter(Boolean) as string[])];
    const productNameById: Record<string, string> = {};
    if (productIds.length > 0) {
      const { data: products } = await supabase
        .from('products')
        .select('id, product_name')
        .in('id', productIds);
      if (!isCurrentFetch()) return;
      (products || []).forEach((p: { id: string; product_name: string | null }) => { productNameById[p.id] = p.product_name ?? ''; });
    }
    setCostHistory(rows.map((r) => ({
      ...r,
      changed_by_name: r.changed_by ? nameById[r.changed_by] || 'Unknown' : 'System',
      product_name: (r.product_id && productNameById[r.product_id]) || 'Unknown product',
    })));
    setCostHistoryStatus('ready');
  }, [id, isAdmin, toast]);

  useEffect(() => {
    if (id) {
      fetchPO();
      fetchReceivingHistory();
      fetchCostHistory();
    }
  }, [id, fetchPO, fetchReceivingHistory, fetchCostHistory]);

  /* ─── Open receive modal ─── */
  const openReceiveModal = () => {
    receiveFormGenRef.current += 1;
    if (receiveIntent.isIntentLocked || recoveryEnded) {
      setReceiveStep('recovered');
      setReceiveOpen(true);
      return;
    }
    const initial: Record<string, ReceiveItemState> = {};
    items.forEach((item) => {
      initial[item.id] = {
        qty: '0',
        condition: 'good',
        lot_number: '',
        notes: '',
      };
    });
    setReceiveItems(initial);
    setStorageLocation('Main Warehouse');
    setReceiveStep('fill');
    setAllowOverReceive(false);
    setOverReceiveReason('');
    setReceiveOpen(true);
  };

  const updateReceiveItem = <K extends keyof ReceiveItemState>(itemId: string, field: K, value: ReceiveItemState[K]) => {
    setReceiveItems((prev) => ({
      ...prev,
      [itemId]: { ...prev[itemId], [field]: value },
    }));
  };

  const overReceiveError = (wouldOverReceive: boolean) => {
    if (!wouldOverReceive) return null;
    if (role !== 'admin') return 'Over-receive requires admin role. Reduce the quantity to remaining-to-receive or fewer.';
    if (!allowOverReceive) return 'Quantity exceeds remaining-to-receive. Check the over-receive override and provide a reason.';
    if (!overReceiveReason.trim()) return 'Reason is required when over-receiving.';
    return null;
  };

  /* ─── Submit receive ─── */
  const handleReceive = async () => {
    if (!profile) return;

    let request: ReceivePoIntent;
    let idemKey: string;
    // Whether this submission is a RETRY of a frozen request rather than a fresh
    // receive. `completedElsewhere` cannot answer that: an ordinary same-payload
    // replay is returned by receive_po_items as a NORMAL success — the SQL does
    // `RETURN v_replay -> 'result'` with no error and no replay marker
    // (20260831233000_bind_section9_replays_to_intent.sql), so every
    // `completedElsewhere = true` assignment sits in the RPC ERROR branch and none
    // of them fires. Gating post-commit side effects on it alone left the common
    // replay completely unguarded. (gpt-5.6-sol on 2ff8bdafc.)
    let wasLockedReplay = false;
    // Declared out here, alongside wasLockedReplay, because onSuccess below has to
    // read it. As a flag local to the submit block it was invisible to onSuccess,
    // which then fired a green "Receiving reconciled" straight after the warning
    // toast that says the workflow is still locked -- two contradictory messages
    // about the same submission.
    let cleanupFailed = false;
    const formGen = receiveFormGenRef.current;
    try {
      const lockedRequest = receiveIntent.unresolvedIntent;
      if (lockedRequest) {
        wasLockedReplay = true;
        // A committed receipt reduces the live remaining quantity. Revalidating
        // against that refreshed state would deadlock the exact replay that must
        // reconcile a lost response, so locked retries use the frozen request.
        request = await receiveIntent.beginIntent(lockedRequest, receiveIntent.reviewedRequest);
      } else {
        if (!receiveIntent.isIntentLocked) setReceiveCleanupFailed(false);
        // Defence in depth behind the route-currency guard. `receive_po_items`
        // resolves the affected PO from the submitted po_item_ids alone, so a
        // payload built from another PO's lines silently books goods against
        // that PO. Refuse rather than submit when what is on screen does not
        // belong to the PO in the address bar.
        const foreignLine = items.find((item) => item.purchase_order_id !== id);
        if (foreignLine || (po && po.id !== id)) {
          toast('error', 'This purchase order is still loading. Refresh the page before receiving items.');
          return;
        }

        const itemsPayload = items
          .filter((item) => Number(receiveItems[item.id]?.qty) > 0)
          .map((item) => {
            const ri = receiveItems[item.id];
            return {
              po_item_id: item.id,
              quantity: Number(ri.qty),
              condition: ri.condition,
              lot_number: ri.lot_number || null,
              notes: ri.notes || null,
              storage_location: storageLocation,
            };
          });

        if (itemsPayload.length === 0) {
          toast('error', 'Enter a quantity for at least one item');
          return;
        }

        // Compute whether any line would over-receive based on remaining-to-receive
        const wouldOverReceive = itemsPayload.some((ip) => {
          const poItem = items.find((i) => i.id === ip.po_item_id);
          if (!poItem) return false;
          return receiptBalance(poItem, ip.quantity) < 0;
        });

        const overrideError = overReceiveError(wouldOverReceive);
        if (overrideError) {
          toast('error', overrideError);
          return;
        }

        // Send the reason as a dedicated field. The RPC decides which locked line
        // is actually over-received and appends the audit marker server-side.
        const finalPayload = wouldOverReceive
          ? itemsPayload.map((ip) => ({
              ...ip,
              over_receive_reason: overReceiveReason.trim(),
            }))
          : itemsPayload;

        const problem = await checkShortBalances(finalPayload);
        if (routeIdRef.current !== id) {
          toast('warning', 'The order closed before this receipt was sent. Check the Receiving Log before entering it again.');
          return;
        }
        if (problem) {
          setBalanceError(problem);
          return;
        }
        request = await receiveIntent.beginIntent({
          performedBy: profile.id,
          itemsPayload,
          finalPayload,
          allowOverReceive: wouldOverReceive && allowOverReceive,
          storageLocation,
        }, receiveIntent.reviewedRequest);
      }
      if (routeIdRef.current !== id) {
        toast('warning', 'Order closed during receipt preparation. Check receiving history and the saved request before entering goods again.');
        return;
      }
      idemKey = receiveIntent.getIdempotencyKey();
    } catch (error) {
      Sentry.captureException(toSentryError(error), { tags: { source: 'durable-intent', page: 'purchase-order-detail' } });
      // "Nothing was received" is only true for a FIRST attempt. When a frozen
      // request is already pending, this same catch is reached by a RETRY — and the
      // storage failure that broke the earlier post-commit cleanup is exactly what
      // breaks preparation now, so the retry after a committed receipt is the most
      // likely way to land here. Telling that operator nothing was received
      // contradicts the warning they just read and pushes them to receive again from
      // another browser or device, where no local pending intent exists, a FRESH key
      // is minted, and the server has no way to recognise the duplicate — the one
      // outcome this whole intent mechanism exists to prevent.
      // (gpt-5.6-sol on 2ff8bdafc.)
      if (wasLockedReplay) {
        toast(
          'error',
          'This retry could not be prepared, so nothing further was sent — but do NOT receive these '
          + 'goods again on another device. An earlier attempt may already have recorded them. '
          + 'Reload this page and check the receiving history below before doing anything else.',
        );
        return;
      }
      if (error instanceof Error && error.message === UNCERTAIN_MUTATION_INTENT_CONFLICT) {
        if (routeIdRef.current === id) setBalanceError(CHANGED_RECEIPT_HELP);
        return;
      }
      toast('error', 'Receiving could not be safely prepared. Nothing was received; refresh and try again.');
      return;
    }

    await runCriticalAction({
      action: async () => {
        const { data, error } = await supabase.rpc('receive_po_items_with_excess_notice', {
          p_items: request.finalPayload,
          p_performed_by: request.performedBy,
          p_idempotency_key: idemKey,
          p_allow_over_receive: request.allowOverReceive,
        });
        let responseData: unknown;
        let completedElsewhere = false;
        if (error) {
          const receipt = getIdempotencyMismatchResult(error, 'receive_po_items');
          const committedRecordIds = receipt?.receiving_record_ids;
          if (
            Array.isArray(committedRecordIds)
            && committedRecordIds.length > 0
            && committedRecordIds.every((recordId) => typeof recordId === 'string')
          ) {
            responseData = receipt;
            completedElsewhere = true;
            toast('warning', 'The earlier receiving update already completed. The PO has been refreshed instead of receiving it twice.');
          } else {
            const disposition = await receiveIntent.classifyFailure(error);
            if (disposition === 'resolved') {
              responseData = receipt;
              completedElsewhere = true;
              toast('warning', 'This receiving update completed in another tab. The PO has been refreshed instead of receiving it twice.');
            } else if (disposition === 'definitive') {
              if (routeIdRef.current === id && hasRpcCode(error, RpcErrorCodes.RECEIVING_SHORT_FILLS_LINE)) {
                setBalanceError(sanitizeError(error));
              }
              throw error;
            } else {
              throw new Error('The receiving update may already be recorded. Retry the locked request unchanged to reconcile it.');
            }
          }
        } else {
          responseData = assertRpcResult(data, 'receive_po_items_with_excess_notice');
        }
        // POST-COMMIT, and it can reject: resolveIntent() writes to IndexedDB, which
        // fails on quota, in a private window, or against a corrupted store. The
        // protective block below existed for exactly this hazard but started one line
        // too late, so a cleanup rejection reported a COMMITTED receive as failed and
        // skipped the damaged-goods alert, the PDF and the refresh.
        //
        // Deliberately does NOT retire or rotate the key when this fails. A failed
        // resolve leaves the intent PENDING, which is the safe direction: a later
        // retry replays under the SAME key and reconciles against the committed
        // receipt. Clearing the key here is what would let a retry mint a fresh one
        // and receive the goods a second time.
        try {
          await receiveIntent.resolveIntent();
          setReceiveCleanupFailed(false);
        } catch (resolveErr) {
          cleanupFailed = true;
          setReceiveCleanupFailed(true);
          // Telemetry alone is NOT enough here, and treating it as enough was the
          // defect (gpt-5.6-sol on c127bd535). Retaining the key prevents a
          // double-receive, but it does not preserve LIVENESS: the intent stays
          // PENDING, so handleReceive replays the frozen request and the operator
          // cannot receive a different shipment until this clears. A silent success
          // message would leave them to discover that as a mystery.
          //
          // `cleanupFailed` keeps the modal open below. It must be a LOCAL flag, not
          // a re-read of the recovery effect's state: that effect is edge-triggered
          // on the identity of `unresolvedIntent`, and a failed resolve leaves the
          // very same object in place. Nothing re-runs it, so the form the earlier
          // wording promised would "reopen" was in fact closed one line later and
          // never came back on its own. (gpt-5.6-sol on 862cd144d.)
          //
          // Say what happened and what to do. Submitting the reopened form again is
          // safe: it replays under the same key, reconciles against the receipt that
          // already committed, and takes the completedElsewhere path rather than
          // receiving the goods twice.
          try {
            Sentry.captureException(resolveErr, { tags: { source: 'durable-intent-resolve', page: 'purchase-order-detail', operation: 'receive_po_items' } });
          } catch {
            // Nothing left to report through; the receipt still stands.
          }
          // Do not promise the retry will WORK. Resubmitting runs the same local
          // cleanup that just failed, so a transient rejection clears and a
          // persistently broken store does not — and once the retry window expires,
          // handleReceive refuses before it even attempts reconciliation. Telling the
          // operator "submit it again to clear it" as if it always succeeds hands them
          // an instruction that can loop forever. State the outcome that is certain
          // (the goods are recorded), the action that may work, and the escalation
          // when it does not. (gpt-5.6-sol on 862cd144d.)
          toast(
            'warning',
            'These goods WERE received and recorded — that part is safe and will not be undone. '
            + 'A local record could not be cleared, so the receiving form stays open showing this '
            + 'same receipt. Submitting it again is safe and will not receive twice; it may clear '
            + 'the record. If it keeps coming back, reload the page, and if it still persists this '
            + 'browser cannot clear it — report it, and do not attempt other receipts on this '
            + 'device until it is resolved.',
          );
        }
        const receivingRecordIds = (responseData as { receiving_record_ids?: string[] } | null)?.receiving_record_ids || [];
        const damagedReceiptIntentIds = receivingRecordIds.length > 0 ? receivingRecordIds : [idemKey];

        // AUDIT 3.2: Notify admins about damaged/non-good items.
        //
        // Everything from here to setReceiveOpen(false) is POST-COMMIT: the
        // inventory is already recorded and resolveIntent() above has retired the
        // retry lock. If any of it rejects, runCriticalAction reports the whole
        // action as failed for a receive that actually succeeded, the modal stays
        // open, and the operator's retry mints a FRESH key against the retired
        // intent — receiving the same goods a second time. So this block must not
        // be able to throw, whatever the notification helpers do later.
        try {
        // AUDIT 3.2: Notify admins about damaged/non-good items.
        //
        // This runs on a REPLAY too — deliberately NOT gated on
        // `completedElsewhere`. The receipt has committed, possibly on an earlier
        // attempt whose response never reached this tab, so the damaged goods are
        // recorded while nobody has necessarily been told about them. Gating this
        // on a first commit meant a retried receive silently dropped the damage
        // alert: inventory correct, damage report never sent. Re-alerting is
        // prevented by the receipt-derived idempotency key
        // (`damagedReceiptIntentIds`), which falls back to this request's own key
        // when the replay carried no receiving_record_ids.
        if (po) {
          const damagedItems = request.itemsPayload
            .filter((ip) => ip.condition && ip.condition !== 'good')
            .map((ip) => {
              const poItem = items.find((i) => i.id === ip.po_item_id);
              return {
                productName: (poItem?.product as unknown as { product_name: string } | undefined)?.product_name || 'Unknown',
                quantity: ip.quantity,
                condition: ip.condition,
              };
            });
          if (damagedItems.length > 0) {
            await notifyDamagedReceiving(po.po_number, damagedItems, po.id, damagedReceiptIntentIds);
          }
        }

        } catch (notifyErr) {
          // Never surface a post-commit notification failure as a receiving
          // failure — see the comment above this block. The reporter itself is
          // wrapped for the same reason logNotificationFailure wraps its own
          // Sentry calls: an exception escaping HERE would report a committed
          // receipt as failed, and the operator's retry mints a fresh key
          // against the already-retired intent, receiving the goods twice.
          // A guard whose own error path can throw is not a guard.
          try {
            Sentry.captureException(notifyErr);
          } catch {
            // Nothing left to report through; the receipt still stands.
          }
        }

        // Offer PDF download.
        //
        // Scoped to a first, non-replay commit: the slip is stamped with `new Date()` and the
        // CURRENT operator, but a replay is answering for a receipt that committed
        // EARLIER, possibly in another tab or by another person. Regenerating it
        // here produced a receiving document stating the wrong time and the wrong
        // receiver — a paper record that goes in a vendor file.
        //
        // What is traded, stated honestly rather than as "nothing is lost", which
        // was an overstatement (gpt-5.6-sol on 2ff8bdafc): receiving history's own
        // download button (`handleDownloadHistoryPdf`) prints from the STORED
        // record, so it carries the real `received_at` and `received_by_name` — but
        // it prints ONE record per row (`items: [record]`), so a multi-line receipt
        // cannot be reproduced there as a single grouped slip, and its product and
        // receiver names are joined from CURRENT data rather than an at-receipt
        // snapshot. A correct one-line-at-a-time reprint beats a single slip
        // asserting a receiving time and a receiver that never happened, so the
        // trade is deliberate — but it is a trade.
        // (gpt-5.6-sol on 862cd144d.)
        //
        // `wasLockedReplay` is the half that actually matters in practice: the
        // ordinary retry of an identical request comes back as a NORMAL success, so
        // `completedElsewhere` stays false and this gate never closed for the very
        // case it was written for. A retry of a frozen request is answering for a
        // receipt that may already have committed, so it gets the same treatment.
        // (gpt-5.6-sol on 2ff8bdafc.)
        if (receivingRecordIds && receivingRecordIds.length > 0 && po && !completedElsewhere && !wasLockedReplay) {
          try {
            const { downloadReceivingPdf } = await import('../lib/receivingPdf');
            await downloadReceivingPdf({
              po_number: po.po_number,
              vendor: po.vendor,
              received_at: new Date().toISOString(),
              received_by_name: profile.full_name || 'Unknown',
              storage_location: request.storageLocation,
              items: request.itemsPayload.map((ip) => {
                const poItem = items.find((i) => i.id === ip.po_item_id);
                return {
                  product_name: (poItem?.product as unknown as { product_name: string } | undefined)?.product_name || 'Unknown',
                  quantity_received: ip.quantity,
                  condition: ip.condition,
                  lot_number: ip.lot_number || undefined,
                  unit_size: poItem?.unit_size || undefined,
                  stock_unit: poItem?.product?.inventory_unit || undefined,
                  legacy_unit_label: poItem?.product?.unit_size || undefined,
                  notes: ip.notes || undefined,
                };
              }),
            });
          } catch {
            // PDF download is non-critical
          }
        }
        // Keep the form open when the local cleanup failed, so the warning toast's
        // "the receiving form stays open showing this same receipt" is TRUE. The
        // reopen it used to promise never happened: closing here left the operator
        // with an expiring toast and no visible trace of the blocked intent.
        if (!cleanupFailed && receiveFormGenRef.current === formGen) {
          setReceiveOpen(false);
          // Only our own reconciled retry can resume entry after the order reloads.
          if (wasLockedReplay && !completedElsewhere && routeIdRef.current === id) {
            setLoading(true);
            setReceiveStep('fill');
          }
        }
        fetchPO();
        fetchReceivingHistory();
        return completedElsewhere;
      },
      toast,
      sentryTag: 'receive_po_items',
      onSuccess: (completedElsewhere) => {
        // `completedElsewhere` already announced itself with its own warning toast
        // in the RPC error branch — adding a second message here would report one
        // outcome twice.
        if (completedElsewhere) return;
        // "Items received and inventory updated" asserts that THIS submission
        // performed the receipt. On a retry of a frozen request that is not
        // established: the server returns a cached result for a receipt that may
        // have committed on an earlier attempt, and it arrives as an ORDINARY
        // success, so nothing above has said anything yet. Both cases end with the
        // goods recorded exactly once — say that, which is true either way and does
        // not credit this attempt with work it may not have done.
        // (gpt-5.6-sol on 2ff8bdafc.)
        // The durable intent could not be cleared, so the workflow is still locked and
        // the form is still open on this same receipt. The warning toast already said
        // so; a success message on top of it would tell the operator the opposite of
        // what the screen is showing them. The goods ARE recorded -- that is what the
        // warning explains -- so nothing further is announced here.
        if (cleanupFailed) return;
        if (wasLockedReplay) {
          toast('success', 'Receiving reconciled — these goods are recorded once, and the PO is up to date.');
          return;
        }
        toast('success', 'Items received and inventory updated');
      },
    });
  };

  /* ─── Download receiving PDF for a history entry ─── */
  const handleDownloadHistoryPdf = async (record: ReceivingRecord) => {
    if (!po) return;
    const poItem = items.find((item) => item.id === record.po_item_id);
    try {
      const { downloadReceivingPdf } = await import('../lib/receivingPdf');
      await downloadReceivingPdf({
        po_number: po.po_number,
        vendor: po.vendor,
        received_at: record.received_at,
        received_by_name: record.received_by_name || 'Unknown',
        storage_location: record.storage_location,
        items: [{
          product_name: record.product_name || 'Unknown',
          quantity_received: record.quantity_received,
          condition: record.condition,
          lot_number: record.lot_number || undefined,
          unit_size: record.unit_size || undefined,
          stock_unit: poItem?.product?.inventory_unit || undefined,
          legacy_unit_label: poItem?.product?.unit_size || undefined,
          notes: record.notes || undefined,
        }],
      });
      toast('success', 'Receiving receipt downloaded');
    } catch {
      toast('error', 'Failed to download receipt');
    }
  };

  /* ─── Purchase order PDF + emailed copy (To-Do 0.15, admin-only: it shows costs) ─── */
  // The copy goes to the company ordering address, never a vendor: orders are placed
  // by hand through each supplier's portal (Mason, 2026-10-26). The vendor record
  // only fills in the PDF's vendor block.
  // POs store the vendor by name, so match it to the one active vendor of that name.
  const loadPOVendor = async (vendorName: string): Promise<Vendor | null> => {
    const { data, error } = await supabase
      .from('vendors')
      .select('id, name, contact_name, phone, email, address, default_payment_terms, default_payment_terms_days, notes, created_at, updated_at, deleted_at')
      .is('deleted_at', null);
    if (error) throw error;
    const wanted = normalizeVendorName(vendorName);
    const matches = ((data || []) as Vendor[]).filter((v) => normalizeVendorName(v.name) === wanted);
    if (matches.length > 1) throw new Error(`More than one vendor is named "${vendorName}"`);
    return matches[0] ?? null;
  };

  // The PDF is built from a fresh read of the PO and its lines, never from what this page
  // loaded earlier: another admin may have corrected a cost or a date since.
  const loadPOForPdf = async (poId: string): Promise<{ header: PurchaseOrder; lines: PurchaseOrderItem[] }> => {
    const [{ data: header, error: headerError }, { data: lines, error: linesError }] = await Promise.all([
      supabase.from('purchase_orders').select(PURCHASE_ORDER_COLUMNS).eq('id', poId).maybeSingle(),
      supabase
        .from('purchase_order_items')
        .select(`${PURCHASE_ORDER_ITEM_COLUMNS}, product:products(${PRODUCT_COLUMNS}, product_family:product_families(name))`)
        .eq('purchase_order_id', poId),
    ]);
    if (headerError) throw headerError;
    if (!header) throw new Error('This purchase order no longer exists');
    if (linesError) throw linesError;
    if (!Array.isArray(lines)) throw new Error('purchase order lines read returned no list');
    return {
      header: header as unknown as PurchaseOrder,
      lines: await withAdminCosts('purchase_order_items', lines as unknown as PurchaseOrderItem[], true),
    };
  };

  const buildPOPdfData = (header: PurchaseOrder, vendor: Vendor | null, lines: PurchaseOrderItem[]): PdfPurchaseOrderData => ({
    po_number: header.po_number,
    status: header.status,
    submitted_date: header.submitted_date,
    expected_delivery_date: header.expected_delivery_date,
    notes: header.notes,
    vendor: vendor
      ? { name: vendor.name, contact_name: vendor.contact_name, phone: vendor.phone, email: vendor.email, address: vendor.address }
      : { name: header.vendor },
    lines: lines.map((item) => ({
      product_name: item.product?.product_name || item.product_name || 'Unknown',
      epa_registration: item.product?.epa_registration,
      unit_size: item.unit_size,
      quantity_ordered: item.quantity_ordered,
      unit_cost: item.unit_cost ?? null,
      cost_needs_review: item.cost_needs_review,
      notes: item.notes,
    })),
  });

  const handleDownloadPOPdf = async () => {
    if (!po || !isAdmin) return;
    setPoPdfBusy(true);
    try {
      const { header, lines } = await loadPOForPdf(po.id);
      const vendor = await loadPOVendor(header.vendor);
      const data = buildPOPdfData(header, vendor, lines);
      const { downloadPurchaseOrderPdf } = await import('../lib/purchaseOrderPdf');
      await downloadPurchaseOrderPdf(data);
      toast('success', 'Purchase order PDF downloaded');
    } catch (err) {
      Sentry.captureException(err, { tags: { source: 'pdf', action: 'download_purchase_order_pdf' } });
      toast('error', `Could not build the purchase order PDF: ${sanitizeError(err)}`);
    } finally {
      setPoPdfBusy(false);
    }
  };

  const handleEmailPOClick = async () => {
    if (!po || !isAdmin) return;
    setPoPdfBusy(true);
    try {
      const { header, lines } = await loadPOForPdf(po.id);
      const vendor = await loadPOVendor(header.vendor);
      const blocker = purchaseOrderEmailBlocker({ status: header.status, lines });
      if (blocker) {
        toast('warning', blocker);
        return;
      }
      // The retry key belongs to the PO on screen; if it changed, show the change first.
      if (purchaseOrderPdfFingerprint(header, lines) !== purchaseOrderPdfFingerprint(po, items)) {
        toast('warning', 'This purchase order changed since the page loaded. Reload the page, check it, then email it.');
        return;
      }
      setEmailPO({ data: buildPOPdfData(header, vendor, lines), header, lines });
    } catch (err) {
      Sentry.captureException(err, { tags: { source: 'fetch', action: 'load_purchase_order_for_email' } });
      toast('error', `Could not load the purchase order: ${sanitizeError(err)}`);
    } finally {
      setPoPdfBusy(false);
    }
  };

  const handleConfirmEmailPO = async () => {
    if (!po || !emailPO || !profile) return;
    setEmailingPO(true);
    try {
      // The server draws the PO PDF from the saved order and attaches it (KI-98).
      const { header, lines } = emailPO;
      const result = await sendEmail(buildPurchaseOrderEmailPayload({
        vendorName: emailPO.data.vendor.name,
        purchaseOrderId: po.id,
        poNumber: header.po_number,
        expectedDeliveryDate: header.expected_delivery_date
          ? parseLocalDate(header.expected_delivery_date).toLocaleDateString('en-US')
          : null,
        idempotencyKey: emailPOIdem.getKey(),
        // The server refuses the send unless this is still the PO.
        snapshot: {
          po_number: header.po_number,
          vendor: header.vendor,
          submitted_date: header.submitted_date,
          expected_delivery_date: header.expected_delivery_date,
          notes: header.notes,
          lines: lines.map((line) => ({
            id: line.id,
            product_id: line.product_id,
            product_name: line.product?.product_name || line.product_name || 'Unknown',
            epa_registration: line.product?.epa_registration ?? null,
            unit_size: line.unit_size,
            notes: line.notes,
            quantity_ordered: line.quantity_ordered,
            unit_cost: line.unit_cost ?? 0,
          })),
        },
      }));
      // Confirmed success only: a failed or lost send keeps the key, so a retry replays it.
      emailPOIdem.resetKey();
      // Logged on a replay too: the first attempt's email went out even if its answer was lost.
      toast(
        result.deduplicated ? 'info' : 'success',
        result.deduplicated
          ? 'This purchase order copy was already emailed (duplicate send skipped).'
          : `Purchase order copy emailed to ${COMPANY_ORDERING_EMAIL}`,
      );
      await logActivity({
        event: 'purchase_order_emailed',
        description: `Copy of purchase order ${po.po_number} (${emailPO.data.vendor.name}) emailed to ${COMPANY_ORDERING_EMAIL}${result.deduplicated ? ' (confirmed on retry)' : ''}`,
        performedBy: profile.id,
        entityType: 'purchase_order',
        entityId: po.id,
      });
      setEmailPO(null);
    } catch (err) {
      Sentry.captureException(err, { tags: { source: 'email', action: 'email_purchase_order' } });
      toast('error', `Purchase order email failed: ${sanitizeError(err)}`);
    } finally {
      setEmailingPO(false);
    }
  };

  const openReverseModal = (rec: ReceivingRecord) => {
    // Retain the key across modal reopen. A lost response must replay the same
    // reversal intent; the server rejects changed input before a fresh key is minted.
    setReverseRecord(rec);
    setReverseReason('');
    setReverseOpen(true);
  };

  const handleReverseReceiving = async () => {
    if (!reverseRecord || !profile) return;
    if (!reverseReason.trim()) {
      toast('error', 'Please provide a reason for the reversal');
      return;
    }
    setReversing(true);
    try {
      const reverseKey = reverseIdem.getKey();
      const { data, error } = await supabase.rpc('reverse_receiving_record', {
        p_record_id: reverseRecord.id,
        p_reason: reverseReason.trim(),
        p_performed_by: profile.id,
        p_idempotency_key: reverseKey,
      });
      if (error) throw error;
      assertRpcResult(data, 'reverse_receiving_record');
      reverseIdem.resetKey();
      await logActivity({ event: 'receiving_reversed', description: `Receiving record reversed for PO ${po?.po_number}: ${reverseReason.trim()}`, performedBy: profile.id, entityType: 'purchase_order', entityId: po?.id });
      toast('success', 'Receiving record reversed and inventory adjusted');
      setReverseOpen(false);
      setReverseRecord(null);
      fetchPO();
      fetchReceivingHistory();
    } catch (err: unknown) {
      // A lost response leaves the reversal COMMITTED. The operator then edits
      // the reason and retries, which re-sends the retained key with different
      // input, so `check_idempotency_intent` answers IDEMPOTENCY_INTENT_MISMATCH
      // and hands the committed receipt back in its DETAIL payload.
      //
      // Rotating the key on that receipt throws away the only proof the work
      // happened AND guarantees the next attempt fails for an unrelated reason:
      // `reverse_receiving_record` deletes the row (20260831160000...sql:195),
      // so a fresh key hits `Receiving record not found`. Meanwhile neither
      // refresh runs, so the already-reversed row stays on screen and clickable.
      // Redeem the receipt instead — the same shape the receive path above uses.
      //
      // The record id is compared so a receipt belonging to a DIFFERENT record
      // can never close this modal or claim this row was handled; only a receipt
      // for the record actually on screen is allowed to stand in for success.
      const receipt = getIdempotencyMismatchResult(err, 'reverse_receiving_record');
      if (receipt && receipt.record_id === reverseRecord.id) {
        reverseIdem.resetKey();
        toast('warning', 'That reversal already completed. The PO has been refreshed instead of reversing it twice.');
        setReverseOpen(false);
        setReverseRecord(null);
        fetchPO();
        fetchReceivingHistory();
      } else {
        if (getIdempotencyBindingRejection(err)) {
          reverseIdem.resetKey();
        }
        toast('error', sanitizeError(err));
      }
    }
    setReversing(false);
  };

  const openEditModal = () => {
    // Retain the key across modal reopen until success or a proven binding rejection.
    if (!po) return;
    setEditForm({
      vendor: po.vendor,
      status: po.status,
      submitted_date: po.submitted_date || '',
      expected_delivery_date: po.expected_delivery_date || '',
      notes: po.notes || '',
    });
    setEditItems(items.map(item => ({
      id: item.id,
      product_id: item.product_id,
      product_name: (item.product as unknown as { product_name: string })?.product_name || 'Unknown',
      unit_size: item.unit_size || '',
      quantity_ordered: String(item.quantity_ordered),
      unit_cost: String(item.unit_cost ?? 0),
      quantity_received: item.quantity_received,
      product: (item.product || null) as unknown as PickerProduct | null,
    })));
    setEditHasCosts(isAdmin);
    setEditProductSearch(null);
    setEditProductQuery('');
    setEditOpen(true);
  };

  // Search products for swapping unreceived PO line items
  useEffect(() => {
    if (editProductSearch === null || editProductQuery.length < 2) {
      setEditProductResults([]);
      return;
    }
    const timer = setTimeout(async () => {
      const { data, error } = await supabase
        .from('products')
        .select('id, product_name, sku, unit_size, packaging_variant, container_size, container_unit, inventory_unit, return_policy, is_full_tote_only, product_family:product_families(name)')
        .ilike('product_name', `%${editProductQuery}%`)
        .eq('is_active', true)
        .limit(8);
      if (error) {
        Sentry.captureException(error, { tags: { source: 'fetch', action: 'search_purchase_order_products' } });
        toast('error', 'Product search failed. Retry before changing this line.');
        setEditProductResults([]);
        return;
      }
      setEditProductResults((data || []) as unknown as PickerProduct[]);
    }, 250);
    return () => clearTimeout(timer);
  }, [editProductQuery, editProductSearch, toast]);

  const handleSaveEdit = async () => {
    if (!po || !profile) return;
    const includeCost = isAdmin && editHasCosts;
    // An admin's typed cost must be exact whole cents: blank or more than two decimals is refused,
    // never sent as $0 or rounded. A received line's cost is not editable here (it is locked).
    if (includeCost && editItems.some((item) => item.quantity_received === 0 && !isWholeCentDollarInput(item.unit_cost.trim()))) {
      toast('error', `Enter a unit cost for every line. ${MONEY_PRECISION_MESSAGE}`);
      return;
    }
    setSaving(true);

    // Assigned inside the try so the catch can retire the exact scope it used.
    let saveScope = '';
    try {
      // Keep received lines in-place and preserve the exact selected Product UUID
      // for editable lines when the RPC updates this PO atomically.
      const itemsPayload = buildPurchaseOrderEditItemsPayload(editItems, { includeCost });

      const poPayload = {
        vendor: editForm.vendor,
        status: editForm.status,
        submitted_date: editForm.submitted_date || null,
        expected_delivery_date: editForm.expected_delivery_date || null,
        notes: editForm.notes || null,
      };
      // save_purchase_order only checks that a cached receipt belongs to the same
      // PO id — it binds neither the actor nor the edited payload (verified
      // against the live catalog; no 20260831 migration adds that binding). A
      // key retained across a reopened edit modal would therefore let an EDITED
      // retry replay the earlier receipt and report a save that never happened.
      // Scope the key to the exact edit so changed content mints a fresh one.
      saveScope = `save-po:${id}:${fingerprintIntentPayload([poPayload, itemsPayload])}`;
      const savePOKey = savePOIdem.getKeyFor(saveScope);
      const { data, error } = await supabase.rpc('save_purchase_order', {
        p_po_id: id!,
        p_po_payload: poPayload,
        p_items: itemsPayload,
        p_performed_by: profile.id,
        p_idempotency_key: savePOKey,
      });

      if (error) throw error;
      assertRpcResult(data, 'save_purchase_order');
      savePOIdem.resetKeyFor(saveScope);

      toast('success', 'Purchase order updated');
      setEditOpen(false);
      fetchPO();
      fetchCostHistory();
    } catch (err: unknown) {
      if (getIdempotencyBindingRejection(err)) {
        if (saveScope) savePOIdem.resetKeyFor(saveScope);
        toast('warning', 'That retry belongs to a different purchase-order edit. Nothing was changed; retry with a fresh key.');
      } else {
        toast('error', sanitizeError(err));
      }
    }
    setSaving(false);
  };

  const openCostModal = () => {
    setCostItems(items);
    setCostDrafts(Object.fromEntries(items.map((item) => [item.id, String(item.unit_cost ?? 0)])));
    setCostReason('');
    setCostOpen(true);
  };

  // Exact decimal text to whole cents through the house shape guard: more than two decimals, a sign,
  // exponent text or malformed text is refused, never rounded or read as $0 (Luna round 4).
  const parseCostDraft = (draft: string): number | null => {
    const text = draft.trim();
    if (!isWholeCentDollarInput(text)) return null;
    const cents = parseDollarsToCents(text);
    return cents === null || !Number.isSafeInteger(cents) ? null : cents;
  };

  /**
   * The lines the cost modal would send: every line whose cost changed, plus every line a rep
   * added (cost_needs_review) whose cost is kept as is, which confirms it. Sorted by line id so a
   * lost-response retry rebuilds the same request whatever order the lines reloaded in (Luna round 3).
   */
  // A line with any receiving record counts as received even after a reversal took its quantity back
  // to zero: the server requires a reason for those too (Luna).
  const receivedLineIds = new Set(receivingHistory.map((r) => r.po_item_id));
  const costChanges = costItems.flatMap((item) => {
    const draft = costDrafts[item.id];
    if (draft === undefined || draft.trim() === '') return [];
    const cents = parseCostDraft(draft);
    if (cents === null) return [];
    const currentCents = purchaseOrderUnitCostCents(item.unit_cost ?? 0);
    const changed = cents !== currentCents;
    return changed || item.cost_needs_review
      ? [{
        // The server compares COALESCE(unit_cost_cents, 0) on the locked row, so send the stored cents the screen loaded.
        line: { id: item.id, unit_cost_cents: cents, expected_unit_cost_cents: item.unit_cost_cents === undefined ? currentCents : (item.unit_cost_cents ?? 0), expected_product_id: item.product_id },
        changed, lowered: cents < currentCents, received: item.quantity_received > 0 || receivedLineIds.has(item.id),
      }]
      : [];
  }).sort((a, b) => (a.line.id < b.line.id ? -1 : a.line.id > b.line.id ? 1 : 0));
  // A change to a received line must say why (Mason, 2026-10-20); the server refuses it otherwise.
  const costReasonRequired = costChanges.some((c) => c.changed && c.received);

  // Admin-only: set, correct or confirm unit cost, received lines included. Changes only the cost
  // and the purchase order total; never inventory or the product's catalog cost.
  const handleSaveCosts = async () => {
    if (!po || !profile || !isAdmin) return;
    if (costItems.some((item) => item.purchase_order_id !== id)) {
      toast('error', 'Reload the purchase order and try again');
      return;
    }
    const invalid = costItems.some((item) => {
      const draft = costDrafts[item.id];
      if (draft === undefined || draft.trim() === '') return false;
      return parseCostDraft(draft) === null;
    });
    if (invalid) {
      toast('error', `Unit cost cannot be negative or too large. ${MONEY_PRECISION_MESSAGE}`);
      return;
    }
    if (costChanges.length === 0) {
      setCostOpen(false);
      return;
    }
    // A closed-short PO's costs never go down (Mason, 2026-11-11); the server refuses with PO_CLOSED_COST_CUT.
    if (po.status === 'closed' && costChanges.some((c) => c.lowered)) {
      toast('error', 'This purchase order was closed short: a cost can be raised but not lowered. Fix a price mistake on the vendor bill or with a vendor credit.');
      return;
    }
    const reason = costReason.trim();
    if (costReasonRequired && !reason) {
      toast('error', 'Say why the cost of a received line is changing');
      return;
    }
    if (reason.length > 500) {
      toast('error', 'Keep the reason to 500 characters');
      return;
    }
    const lines = costChanges.map(({ line }) => line);
    setSaving(true);
    const costScope = `set-po-costs:${id}:${fingerprintIntentPayload([lines, reason])}`;
    try {
      const { data, error } = await supabase.rpc('set_purchase_order_item_costs', {
        p_po_id: id!,
        p_items: lines,
        p_reason: reason || undefined,
        p_performed_by: profile.id,
        p_idempotency_key: setCostsIdem.getKeyFor(costScope),
      });
      if (error) throw error;
      assertRpcResult(data, 'set_purchase_order_item_costs');
      setCostsIdem.resetKeyFor(costScope);
      const result = data as { lines_changed?: number; lines_confirmed?: number } | null;
      toast('success', (result?.lines_changed ?? 0) > 0 ? 'Unit cost saved' : 'Unit cost confirmed');
      setCostOpen(false);
      fetchPO();
      fetchCostHistory();
    } catch (err: unknown) {
      if (getIdempotencyBindingRejection(err)) {
        setCostsIdem.resetKeyFor(costScope);
        toast('warning', 'That retry belongs to a different cost entry. Nothing was changed; save again.');
      } else {
        Sentry.captureException(err, { tags: { source: 'write', action: 'set_purchase_order_item_costs' } });
        toast('error', sanitizeError(err));
        // A stale screen: reload so reopening the modal shows (and expects) the current costs.
        if (hasRpcCode(err, 'PO_COST_CHANGED_SINCE_LOADED')) {
          setCostOpen(false);
          fetchPO();
        }
      }
    }
    setSaving(false);
  };

  const handleSubmitPO = async () => {
    if (!po || !profile) return;
    if (po.status !== 'draft') {
      toast('error', `Cannot submit a PO in '${po.status}' status — must be draft`);
      return;
    }
    setSaving(true);
    try {
      // Submission is a separate intent from editing. Keep this key across a
      // lost-response retry so the RPC replays the committed submit instead of
      // applying a stale draft snapshot.
      const submitKey = getSubmitPOKey();
      const { data, error } = await supabase.rpc('submit_purchase_order', {
        p_po_id: id!,
        p_performed_by: profile.id,
        p_idempotency_key: submitKey,
      });
      if (error) throw error;
      assertRpcResult(data, 'submit_purchase_order');
      resetSubmitPOKey();
      toast('success', `Purchase order ${po.po_number} submitted`);
      fetchPO();
    } catch (err: unknown) {
      if (getIdempotencyBindingRejection(err)) {
        resetSubmitPOKey();
        toast('warning', 'That retry belongs to a different purchase-order submission. Nothing was submitted; retry with a fresh key.');
      } else {
        toast('error', sanitizeError(err));
      }
    }
    setSaving(false);
  };

  const handleCancel = async () => {
    if (!po || !profile) return;
    setSaving(true);

    // cancel_purchase_order replays on the KEY ALONE — it checks neither the PO
    // id nor the reason (verified against the live catalog; no 20260831
    // migration adds that binding). A key retained across a reopened dialog on a
    // DIFFERENT purchase order would replay this receipt and report that order
    // cancelled when nothing happened. Scope the key to the exact cancellation.
    const cancelScope = `cancel-po:${id}:${fingerprintIntentPayload([cancelReason || 'Cancelled'])}`;
    try {
      const cancelKey = cancelPOIdem.getKeyFor(cancelScope);
      const { data, error } = await supabase.rpc('cancel_purchase_order', {
        p_po_id: id!,
        p_reason: cancelReason || 'Cancelled',
        p_performed_by: profile.id,
        p_idempotency_key: cancelKey,
      });

      if (error) throw error;
      assertRpcResult(data, 'cancel_purchase_order');
      cancelPOIdem.resetKeyFor(cancelScope);

      toast('success', 'Purchase order cancelled');
      setCancelOpen(false);
      setCancelReason('');
      fetchPO();
    } catch (err: unknown) {
      if (getIdempotencyBindingRejection(err)) {
        cancelPOIdem.resetKeyFor(cancelScope);
        toast('warning', 'That retry belongs to a different cancellation. The purchase order was not changed; retry with a fresh key.');
      } else {
        toast('error', sanitizeError(err));
      }
    }
    setSaving(false);
  };

  const handleCloseShort = async () => {
    const reason = closeShortReason.trim();
    if (!po || !profile || !reason) return;
    setSaving(true);
    // The server binds the key to caller, PO and reason; scope it the same way so a changed reason gets a fresh key.
    const closeScope = `close-po:${id}:${fingerprintIntentPayload([reason])}`;
    try {
      const { data, error } = await supabase.rpc('close_purchase_order_short', {
        p_po_id: id!,
        p_reason: reason,
        p_idempotency_key: closePOIdem.getKeyFor(closeScope),
      });
      if (error) throw error;
      assertRpcResult(data, 'close_purchase_order_short');
      closePOIdem.resetKeyFor(closeScope);
      toast('success', (data as { status?: string } | null)?.status === 'already_closed'
        ? 'This purchase order was already closed short'
        : 'Purchase order closed short');
      setCloseShortOpen(false);
      setCloseShortReason('');
      fetchPO();
    } catch (err: unknown) {
      if (getIdempotencyBindingRejection(err)) {
        closePOIdem.resetKeyFor(closeScope);
        toast('warning', 'That retry belongs to a different close. The purchase order was not changed; retry with a fresh key.');
      } else {
        toast('error', sanitizeError(err));
      }
    }
    setSaving(false);
  };

  if (loading) {
    return (
      <div className="space-y-4">
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className="h-32 bg-gray-100 rounded-xl animate-pulse" />
        ))}
      </div>
    );
  }

  if (loadFailedId === id) {
    return (
      <LoadFailedState
        title="This purchase order could not be loaded"
        onRetry={() => { setLoading(true); fetchPO(); fetchReceivingHistory(); fetchCostHistory(); }}
      />
    );
  }

  if (!po) {
    return (
      <div className="text-center py-16">
        <p className="text-secondary">Purchase order not found</p>
        <Button variant="ghost" className="mt-4" onClick={() => navigate('/purchase-orders')}>
          Back to Purchase Orders
        </Button>
      </div>
    );
  }

  /* What a close short takes off order: each line's unreceived remainder */
  const closeShortRemainder = items
    .map((item) => ({ item, left: receiptBalance(item) }))
    .filter(({ left }) => left > 0);
  const statusLabel = po.status === 'closed' ? 'closed short' : po.status.replace(/_/g, ' ');

  /* Items with qty entered for review step */
  const reviewEntries = receiveIntent.unresolvedIntent
    ? Object.fromEntries(receiveIntent.unresolvedIntent.finalPayload.map(
      (item) => [item.po_item_id, { ...item, qty: String(item.quantity) }] as const,
    ))
    : receiveItems;
  const reviewItems = items.filter((item) => Number(reviewEntries[item.id]?.qty) > 0);

  const handleReviewReceive = () => {
    const invalid = Array.from(receiveFillRef.current?.querySelectorAll<HTMLInputElement>('input[type="number"]') || [])
      .find((input) => input.validity.badInput);
    if (invalid) {
      invalid.focus();
      toast('error', `Check ${invalid.getAttribute('aria-label')?.toLowerCase() || 'the quantity'}. Enter zero or a positive number.`);
      return;
    }
    const entryError = invalidReceiptLine(items, receiveItems);
    if (entryError) {
      toast('error', entryError);
      return;
    }
    if (reviewItems.length === 0) {
      toast('error', 'Enter a quantity for at least one item.');
      return;
    }
    setReceiveStep('review');
  };

  const receiveWithPendingState = async () => {
    if (saving || recoveryEnded || staleBalance) return;
    if (receiveIntent.isForeignIntentLocked) {
      toast('error', UNCERTAIN_MUTATION_OTHER_SURFACE_MESSAGE);
      return;
    }
    if (receiveIntent.isRetryExpired) {
      toast('error', UNCERTAIN_MUTATION_RECONCILIATION_MESSAGE);
      return;
    }
    const entryError = receiveIntent.isIntentLocked
      ? blockedRetry
      : invalidReceiptLine(items, receiveItems);
    if (entryError) {
      toast('error', entryError);
      return;
    }
    setReceiving(true);
    try {
      await handleReceive();
    } finally {
      setReceiving(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Header */}
      <Breadcrumbs items={[
        { label: 'Purchase Orders', href: '/purchase-orders' },
        { label: po.po_number || 'PO' },
      ]} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl font-semibold font-heading text-nav-dark">
          {po.po_number}
          <HelpTip text="Use Receive Items to record usable goods, including quantities and lot numbers. See Receiving History for past receipts." className="ml-1" />
        </h2>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {canReceive && (blockedRetry || po.status === 'submitted' || po.status === 'partially_received') && (
            <Button icon={<PackageCheck className="w-4 h-4" />} onClick={openReceiveModal}>
              {blockedRetry ? 'Review Saved Receipt' : 'Receive Items'}
            </Button>
          )}
          {canManagePO && po.status === 'draft' && (
            <Button icon={<Send className="w-4 h-4" />} onClick={handleSubmitPO} loading={saving}>
              Submit PO
            </Button>
          )}
          {isAdmin && (
            <>
              <Button
                variant="secondary"
                icon={<FileDown className="w-4 h-4" />}
                showChevron={false}
                onClick={handleDownloadPOPdf}
                disabled={poPdfBusy}
              >
                Download PDF
              </Button>
              {(po.status === 'submitted' || po.status === 'partially_received') && (
                <Button
                  variant="secondary"
                  icon={<Mail className="w-4 h-4" />}
                  showChevron={false}
                  onClick={handleEmailPOClick}
                  disabled={poPdfBusy}
                >
                  Email PO Copy
                </Button>
              )}
            </>
          )}
          <Button
            variant="secondary"
            icon={<MessageSquarePlus className="w-4 h-4" />}
            showChevron={false}
            onClick={() => setQuickTaskOpen(true)}
          >
            Create Task
          </Button>
          {canManagePO && po.status === 'partially_received' && (
            <Button variant="secondary" icon={<PackageX className="w-4 h-4" />} onClick={() => { setCloseShortReason(''); setCloseShortOpen(true); }}>
              Close Short
            </Button>
          )}
          {canManagePO && po.status !== 'cancelled' && po.status !== 'fully_received' && po.status !== 'closed' && (
            <>
              <Button variant="secondary" icon={<Pencil className="w-4 h-4" />} onClick={openEditModal}>
                Edit
              </Button>
              {canManagePO && (po.status === 'draft' || po.status === 'submitted') && (
                <Button variant="danger" icon={<Ban className="w-4 h-4" />} onClick={() => setCancelOpen(true)}>
                  Cancel PO
                </Button>
              )}
            </>
          )}
        </div>
      </div>

      {/* PO Summary Card */}
      <Card>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="text-xl font-semibold font-heading text-nav-dark">{po.po_number}</h2>
            <p className="text-sm text-secondary mt-1">{po.vendor}</p>
          </div>
          <Badge variant={statusToBadgeVariant[po.status] || 'default'} size="md">
            {statusLabel}
          </Badge>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mt-6">
          <div>
            <p className="text-xs text-secondary">Submitted</p>
            <p className="text-sm font-medium text-nav-dark">
              {po.submitted_date ? parseLocalDate(po.submitted_date).toLocaleDateString() : '-'}
            </p>
          </div>
          <div>
            <p className="text-xs text-secondary">Expected Delivery</p>
            <p className="text-sm font-medium text-nav-dark">
              {po.expected_delivery_date
                ? parseLocalDate(po.expected_delivery_date).toLocaleDateString()
                : '-'}
            </p>
          </div>
          {isAdmin && (
            <div>
              <p className="text-xs text-secondary">Total Cost</p>
              <p className="text-sm font-medium text-nav-dark">{fmt(po.total_cost ?? 0)}</p>
            </div>
          )}
          <div>
            <p className="text-xs text-secondary">Status</p>
            <p className="text-sm font-medium text-nav-dark capitalize">
              {statusLabel}
            </p>
          </div>
        </div>
      </Card>

      {/* Cancel Info Banner */}
      {po.status === 'cancelled' && po.cancelled_at && (
        <div className="bg-red-50 border border-red-200 rounded-xl p-4">
          <p className="text-sm font-medium text-red-800">This purchase order was cancelled</p>
          <p className="text-xs text-red-600 mt-1">
            {new Date(po.cancelled_at).toLocaleDateString()} at{' '}
            {new Date(po.cancelled_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            {po.cancel_reason && <> &mdash; {po.cancel_reason}</>}
          </p>
        </div>
      )}

      {/* Closed Short Banner */}
      {po.status === 'closed' && po.closed_at && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-4">
          <p className="text-sm font-medium text-amber-800">This purchase order was closed short</p>
          <p className="text-xs text-amber-700 mt-1">
            {new Date(po.closed_at).toLocaleDateString()} at{' '}
            {new Date(po.closed_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            {po.close_reason && <> &mdash; {po.close_reason}</>}
          </p>
          <p className="text-xs text-amber-700 mt-1">What was received stays in stock. The rest no longer counts as on order.</p>
        </div>
      )}

      {/* Line Items */}
      <Card padding={false}>
        <div className="p-5">
          <div className="flex items-start justify-between gap-2">
            <CardHeader title="Line" accent="Items" />
            {isAdmin && po.status !== 'cancelled' && items.length > 0 && (
              <Button variant="secondary" size="sm" onClick={openCostModal}>
                {items.some((item) => item.cost_needs_review) ? 'Confirm / Correct Cost' : 'Correct Unit Cost'}
              </Button>
            )}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100">
                  <th className="px-4 py-3 text-left font-medium text-secondary">Product</th>
                  <th className="px-4 py-3 text-left font-medium text-secondary">Qty Ordered</th>
                  <th className="px-4 py-3 text-left font-medium text-secondary">Qty Received</th>
                  {isAdmin && <th className="px-4 py-3 text-left font-medium text-secondary">Unit Cost</th>}
                  {isAdmin && <th className="px-4 py-3 text-left font-medium text-secondary">Line Total</th>}
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id} className="border-b border-gray-50">
                    <td className="px-4 py-3 font-medium text-nav-dark">
                      {(item.product as unknown as { product_name: string })?.product_name || 'Unknown'}
                    </td>
                    <td className="px-4 py-3">{item.quantity_ordered} {receiptUnit(item)}</td>
                    <td className="px-4 py-3">
                      <span
                        className={
                          item.quantity_received >= item.quantity_ordered
                            ? 'text-emerald-600 font-medium'
                            : ''
                        }
                      >
                        {item.quantity_received}
                      </span>
                    </td>
                    {isAdmin && (
                      <td className="px-4 py-3 font-mono">
                        {(item.unit_cost ?? 0) === 0
                          ? <Badge variant="warning">Needs cost</Badge>
                          : fmt(item.unit_cost ?? 0)}
                        {item.cost_needs_review && (item.unit_cost ?? 0) !== 0 && (
                          <span className="ml-2 font-sans">
                            <Badge variant="warning">Unconfirmed</Badge>
                          </span>
                        )}
                      </td>
                    )}
                    {isAdmin && (
                      <td className="px-4 py-3 font-mono">
                        {fmt(purchaseOrderCentsToDollars(
                          purchaseOrderLineTotalCents(item.quantity_ordered, item.unit_cost ?? 0),
                        ))}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </Card>

      {/* Cost History (admins only) */}
      {isAdmin && (
        <Card padding={false}>
          <div className="p-5">
            <CardHeader title="Cost" accent="History" />
            {costHistoryStatus === 'error' ? (
              <div className="py-4 text-sm text-red-600">
                Could not load the cost history.{' '}
                <button type="button" className="underline font-medium" onClick={() => { setCostHistoryStatus('loading'); fetchCostHistory(); }}>
                  Try again
                </button>
              </div>
            ) : costHistory.length === 0 ? (
              <p className="text-sm text-secondary py-4">
                {costHistoryStatus === 'loading' ? 'Loading cost history…' : 'No cost changes recorded yet.'}
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-gray-100">
                      <th className="px-4 py-3 text-left font-medium text-secondary">When</th>
                      <th className="px-4 py-3 text-left font-medium text-secondary">Product</th>
                      <th className="px-4 py-3 text-left font-medium text-secondary">Change</th>
                      <th className="px-4 py-3 text-left font-medium text-secondary">How</th>
                      <th className="px-4 py-3 text-left font-medium text-secondary">By</th>
                      <th className="px-4 py-3 text-left font-medium text-secondary">Reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {costHistory.map((h) => {
                      return (
                        <tr key={h.id} className="border-b border-gray-50">
                          <td className="px-4 py-3 whitespace-nowrap">{new Date(h.created_at).toLocaleString()}</td>
                          <td className="px-4 py-3">{h.product_name}</td>
                          <td className="px-4 py-3 font-mono whitespace-nowrap">
                            {h.old_unit_cost_cents === null ? '' : `${formatCents(h.old_unit_cost_cents)} → `}
                            {formatCents(h.new_unit_cost_cents)}
                          </td>
                          <td className="px-4 py-3">
                            {COST_CHANGE_SOURCE_LABEL[h.source]}
                            {h.quantity_received_at_change > 0 && <span className="ml-1 text-xs text-secondary">(after receiving)</span>}
                          </td>
                          <td className="px-4 py-3">{h.changed_by_name}</td>
                          <td className="px-4 py-3 text-secondary">{h.reason || ''}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </Card>
      )}

      {/* Related Notes */}
      <RelatedNotes
        entityType={'purchase_order' as LinkedEntityType}
        entityId={id!}
        onCreateTask={() => setQuickTaskOpen(true)}
      />

      {isAdmin && po.status !== 'draft' && <PurchaseOrderVendorBills poId={po.id} status={po.status} />}

      {/* Receiving History */}
      <Card padding={false}>
        <div className="p-5">
          <CardHeader title="Receiving" accent="History" />
          {historyLoading ? (
            <div className="h-20 bg-gray-50 rounded-lg animate-pulse" />
          ) : historyFailed ? (
            <LoadFailedState title="The receiving history could not be loaded" onRetry={fetchReceivingHistory} />
          ) : receivingHistory.length === 0 ? (
            <p className="text-sm text-secondary py-4">No items have been received yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-gray-100">
                    <th className="px-4 py-3 text-left font-medium text-secondary">Date</th>
                    <th className="px-4 py-3 text-left font-medium text-secondary">Product</th>
                    <th className="px-4 py-3 text-left font-medium text-secondary">Qty</th>
                    <th className="px-4 py-3 text-left font-medium text-secondary">Condition</th>
                    <th className="px-4 py-3 text-left font-medium text-secondary">Lot #</th>
                    <th className="px-4 py-3 text-left font-medium text-secondary">Location</th>
                    <th className="px-4 py-3 text-left font-medium text-secondary">By</th>
                    <th className="px-4 py-3 text-left font-medium text-secondary">Notes</th>
                    <th className="px-4 py-3 w-10"></th>
                    <th className="px-4 py-3 w-20"></th>
                  </tr>
                </thead>
                <tbody>
                  {receivingHistory.map((rec) => (
                    <tr key={rec.id} className="border-b border-gray-50">
                      <td className="px-4 py-3">
                        <div>
                          <p className="text-sm">{new Date(rec.received_at).toLocaleDateString()}</p>
                          <p className="text-xs text-secondary">
                            {new Date(rec.received_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                          </p>
                        </div>
                      </td>
                      <td className="px-4 py-3 font-medium text-nav-dark">{rec.product_name || '-'}</td>
                      <td className="px-4 py-3 font-mono">
                        {rec.quantity_received}
                        {rec.unit_size && <span className="text-xs text-secondary ml-1">({rec.unit_size})</span>}
                      </td>
                      <td className="px-4 py-3">
                        <Badge variant={conditionVariant(rec.condition)}>
                          {conditionLabel(rec.condition)}
                        </Badge>
                      </td>
                      <td className="px-4 py-3 text-xs font-mono text-secondary">{rec.lot_number || '-'}</td>
                      <td className="px-4 py-3 text-xs text-secondary">{rec.storage_location}</td>
                      <td className="px-4 py-3 text-xs">{rec.received_by_name || '-'}</td>
                      <td className="px-4 py-3 text-xs text-secondary max-w-[150px] truncate">{rec.notes || '-'}</td>
                      <td className="px-4 py-3">
                        <button
                          onClick={() => handleDownloadHistoryPdf(rec)}
                          className="text-crx-green hover:text-crx-green/80 transition-colors"
                          title="Download receipt"
                        >
                          <Download className="w-4 h-4" />
                        </button>
                      </td>
                      <td className="px-4 py-3">
                        {isAdmin ? (
                          <button
                            onClick={() => openReverseModal(rec)}
                            className="text-red-400 hover:text-red-600 transition-colors"
                            title="Reverse this receiving entry"
                          >
                            <RotateCcw className="w-4 h-4" />
                          </button>
                        ) : (
                          <button
                            disabled
                            className="text-gray-300 cursor-not-allowed"
                            title="Ask an admin to reverse this receive."
                            aria-label="Ask an admin to reverse this receive"
                          >
                            <RotateCcw className="w-4 h-4" />
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Card>

      {/* Enhanced Receive Modal */}
      <Modal
        open={receiveOpen}
        onClose={() => {
          if (canCloseReceive) setReceiveOpen(false);
        }}
        closeDisabled={!canCloseReceive}
        title="Receive"
        accent="Items"
        size="large"
      >
        {recoveryEnded && !saving ? (
          <div className="space-y-4">
            <p role="alert">{ENDED_RECEIPT_HELP}</p>
            <Button onClick={() => window.location.reload()}>Reload order</Button>
          </div>
        ) : receiveStep === 'fill' ? (
          <div ref={receiveFillRef} className="space-y-4">
            <p className="text-sm text-secondary">{USABLE_RECEIVING_HELP}</p>
            {/* Storage location */}
            <div>
              <label htmlFor="po-storage-location" className="block text-sm font-medium text-nav-dark mb-1">Storage Location</label>
              <Select
                id="po-storage-location"
                value={storageLocation}
                onChange={(e) => setStorageLocation(e.target.value)}
                options={warehouseOptions(activeWarehouses, storageLocation).map((name) => ({ value: name, label: name }))}
              />
            </div>

            <div className="border-t pt-4">
              <h4 className="text-sm font-medium text-nav-dark mb-3">Items to Receive</h4>
              <div className="space-y-4">
                {items.map((item) => {
                  const remaining = receiptBalance(item);
                  const ri = receiveItems[item.id];
                  if (!ri) return null;
                  const enteredQty = Number(ri.qty);
                  const afterReceipt = receiptBalance(item, enteredQty);
                  const isOverReceive = enteredQty > 0 && afterReceipt < 0;

                  return (
                    <div
                      key={item.id}
                      className={`border rounded-xl p-4 space-y-3 ${isOverReceive ? 'border-orange-200 bg-orange-50/30' : 'border-gray-100'}`}
                    >
                      <div className="flex items-center justify-between">
                        <div>
                          <p className="text-sm font-medium text-nav-dark">
                            {(item.product as unknown as { product_name: string })?.product_name || 'Unknown'}
                          </p>
                          <p className="text-xs text-secondary">
                            {remaining > 0 ? `${remaining} remaining` : 'Fully received'} of {item.quantity_ordered}
                            {receiptUnit(item) && <span> ({receiptUnit(item)})</span>}
                          </p>
                          <p className="text-xs text-amber-800">{receiptUnitWarning(item.unit_size, item.product?.inventory_unit)}</p>
                          {isOverReceive && (
                            <p className="text-xs text-orange-600 font-medium mt-0.5">
                              ⚠ Over-receive: {-afterReceipt} extra — admin will be notified
                            </p>
                          )}
                        </div>
                        <div className="w-24">
                          <Input
                            type="number"
                            min="0"
                            step="any"
                            aria-label={`Quantity for ${item.product?.product_name || item.product_name || 'this item'}`}
                            value={ri.qty}
                            onChange={(e) => updateReceiveItem(item.id, 'qty', e.target.value)}
                            placeholder="0"
                          />
                        </div>
                      </div>

                      {(enteredQty > 0 || ri.condition !== 'good' || ri.lot_number || ri.notes) && (
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pl-4 border-l-2 border-crx-green/30">
                          <div>
                            <label htmlFor={`receive-condition-${item.id}`} className="block text-xs text-secondary mb-1">Condition</label>
                            <Select
                              id={`receive-condition-${item.id}`}
                              value={ri.condition}
                              onChange={(e) => {
                                const condition = e.target.value;
                                if (isUsableReceivingCondition(condition)) updateReceiveItem(item.id, 'condition', condition);
                              }}
                              options={USABLE_RECEIVING_CONDITIONS}
                            />
                          </div>
                          <div>
                            <label className="block text-xs text-secondary mb-1">Lot Number</label>
                            <Input
                              value={ri.lot_number}
                              onChange={(e) => updateReceiveItem(item.id, 'lot_number', e.target.value)}
                              placeholder="Optional"
                            />
                          </div>
                          <div className="sm:col-span-1">
                            <label className="block text-xs text-secondary mb-1">Notes</label>
                            <Input
                              value={ri.notes}
                              onChange={(e) => updateReceiveItem(item.id, 'notes', e.target.value)}
                              placeholder="Lot or delivery notes"
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <Button variant="secondary" onClick={() => setReceiveOpen(false)} disabled={!canCloseReceive}>
                Cancel
              </Button>
              <Button
                onClick={handleReviewReceive}
                showChevron
              >
                Review ({reviewItems.length} item{reviewItems.length !== 1 ? 's' : ''})
              </Button>
            </div>
          </div>
        ) : (
          /* Review Step */
          <div className="space-y-4">
            {receiveIntent.isIntentLocked && (
              <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
                {receiveIntent.isForeignIntentLocked
                  ? UNCERTAIN_MUTATION_OTHER_SURFACE_MESSAGE
                  : blockedRetry
                  ? blockedRetry
                  : receiveIntent.isRetryExpired
                  ? UNCERTAIN_MUTATION_RECONCILIATION_MESSAGE
                  : receiveCleanupFailed
                  ? 'These goods were recorded once. Browser cleanup failed; retry this same receipt unchanged. If it stays locked after reloading, report it before receiving another shipment on this device.'
                  : 'This saved receiving request needs reconciliation before another can be submitted. Retry this exact receipt unchanged.'}
                <ClearExpiredIntentButton intent={receiveIntent} operation="receive_po_items" />
              </div>
            )}
            <div className="bg-gray-50 rounded-xl p-4">
              <p className="text-xs text-secondary mb-2">STORAGE LOCATION</p>
              <p className="text-sm font-medium text-nav-dark">{storageLocation}</p>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-gray-100">
                    <th className="px-3 py-2 text-left font-medium text-secondary">Product</th>
                    <th className="px-3 py-2 text-left font-medium text-secondary">Qty</th>
                    <th className="px-3 py-2 text-left font-medium text-secondary">Condition</th>
                    <th className="px-3 py-2 text-left font-medium text-secondary">Lot #</th>
                    <th className="px-3 py-2 text-left font-medium text-secondary">Notes</th>
                  </tr>
                </thead>
                <tbody>
                  {reviewItems.map((item) => {
                    const ri = reviewEntries[item.id];
                    const enteredQty = Number(ri.qty);
                    const isOver = receiptBalance(item, enteredQty) < 0;
                    return (
                      <tr key={item.id} className="border-b border-gray-50">
                        <td className="px-3 py-2 font-medium text-nav-dark">
                          {(item.product as unknown as { product_name: string })?.product_name || 'Unknown'}
                        </td>
                        <td className="px-3 py-2 font-mono">
                          {ri.qty} {receiptUnit(item) && `(${receiptUnit(item)})`}
                          <span className="block font-sans text-xs text-amber-800">{receiptUnitWarning(item.unit_size, item.product?.inventory_unit)}</span>
                          {isOver && (
                            <span className="text-xs text-orange-600 font-medium ml-1">⚠ over</span>
                          )}
                        </td>
                        <td className="px-3 py-2">
                          <Badge variant={conditionVariant(ri.condition)}>
                            {conditionLabel(ri.condition)}
                          </Badge>
                        </td>
                        <td className="px-3 py-2 text-xs font-mono">{ri.lot_number || '-'}</td>
                        <td className="px-3 py-2 text-xs text-secondary">{ri.notes || '-'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Phase 21 — Over-receive override (admin-only). Surface only when
                at least one line exceeds the remaining-to-receive amount. */}
            {(() => {
              const wouldOver = reviewItems.some((item) => {
                const qty = Number(reviewEntries[item.id]?.qty);
                return receiptBalance(item, qty) < 0;
              });
              if (!wouldOver) return null;
              if (role !== 'admin') {
                return (
                  <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
                    One or more lines exceed the remaining-to-receive quantity. Only admins can record an over-receive. Reduce the quantity to continue, or ask an admin to record this.
                  </div>
                );
              }
              return (
                <div className="rounded-md border border-amber-300 bg-amber-50 p-3 space-y-2">
                  <label className="flex items-center gap-2 text-sm font-medium text-amber-900">
                    <input
                      type="checkbox"
                      checked={allowOverReceive}
                      onChange={(e) => setAllowOverReceive(e.target.checked)}
                      disabled={saving || receiveIntent.isIntentLocked}
                      className="rounded border-amber-400"
                    />
                    Confirm over-receive (admin override)
                  </label>
                  <p className="text-xs text-amber-800 ml-6">
                    One or more lines have a received quantity greater than the remaining ordered quantity. This will record the actual amount delivered and exceed the PO total. A reason is required.
                  </p>
                  {allowOverReceive && (
                    <textarea
                      value={overReceiveReason}
                      onChange={(e) => setOverReceiveReason(e.target.value)}
                      placeholder="Reason (e.g. vendor over-shipped and we are keeping the extra)"
                      rows={2}
                      disabled={saving || receiveIntent.isIntentLocked}
                      className="ml-6 w-[calc(100%-1.5rem)] rounded border border-amber-400 px-2 py-1 text-sm"
                    />
                  )}
                </div>
              );
            })()}

            {staleBalance && (
              <div className="space-y-2">
                <p role="alert" className="text-sm text-red-700">{staleBalance} Reload the order and enter the receipt again.</p>
                <Button onClick={() => window.location.reload()}>Reload order</Button>
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setReceiveStep('fill')} disabled={saving || receiveIntent.isIntentLocked}>
                Back
              </Button>
              <Button variant="secondary" onClick={() => setReceiveOpen(false)} disabled={!canCloseReceive}>
                Cancel
              </Button>
              <Button onClick={receiveWithPendingState} loading={saving} disabled={receiveIntent.isForeignIntentLocked || receiveIntent.isRetryExpired || !!blockedRetry || !!staleBalance}>
                {receiveIntent.isIntentLocked ? 'Retry Exact Receiving' : 'Confirm & Receive'}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Edit Modal */}
      <Modal open={editOpen} onClose={() => setEditOpen(false)} title="Edit Purchase" accent="Order">
        <div className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-nav-dark mb-1">Vendor</label>
            <Input
              value={editForm.vendor}
              onChange={(e) => setEditForm(prev => ({ ...prev, vendor: e.target.value }))}
              placeholder="Vendor name"
            />
          </div>
          {/* Status is changed through workflow actions (Submit, Receive, Cancel), not manual dropdown */}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-medium text-nav-dark mb-1">Submitted Date</label>
              <Input
                type="date"
                value={editForm.submitted_date}
                onChange={(e) => setEditForm(prev => ({ ...prev, submitted_date: e.target.value }))}
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-nav-dark mb-1">Expected Delivery</label>
              <Input
                type="date"
                value={editForm.expected_delivery_date}
                onChange={(e) => setEditForm(prev => ({ ...prev, expected_delivery_date: e.target.value }))}
              />
            </div>
          </div>
          <div>
            <label className="block text-sm font-medium text-nav-dark mb-1">Notes</label>
            <Input
              value={editForm.notes}
              onChange={(e) => setEditForm(prev => ({ ...prev, notes: e.target.value }))}
              placeholder="Notes (printed on the PO PDF)"
            />
          </div>

          <div className="border-t pt-4">
            <h4 className="text-sm font-medium text-nav-dark mb-3">Line Items</h4>
            <div className="space-y-3">
              {editItems.map((item, idx) => {
                const isReceived = item.quantity_received > 0;
                return (
                <div key={item.id || idx} className={`grid ${isAdmin && editHasCosts ? 'grid-cols-[1fr_100px_100px]' : 'grid-cols-[1fr_100px]'} gap-2 items-start`}>
                  <div>
                    {isReceived ? (
                      <>
                        <p className="text-sm font-medium text-nav-dark">{item.product_name}</p>
                        {item.product && <ProductOptionDetails product={item.product} />}
                        <p className="text-xs text-amber-600">Received line locked · {item.quantity_received} received</p>
                      </>
                    ) : editProductSearch === idx ? (
                      <div className="relative">
                        <Input
                          value={editProductQuery}
                          onChange={(e) => setEditProductQuery(e.target.value)}
                          placeholder="Search products..."
                          // eslint-disable-next-line jsx-a11y/no-autofocus -- search input in inline editor; user just clicked to edit a row
                          autoFocus
                        />
                        {editProductResults.length > 0 && (
                          <div className="absolute z-10 left-0 right-0 top-full mt-1 bg-white border rounded-md shadow-lg max-h-48 overflow-y-auto">
                            {editProductResults.map((p) => (
                              <ProductSearchResultRow
                                key={p.id}
                                product={p}
                                trailing={null}
                                onClick={() => {
                                  const newItems = [...editItems];
                                  newItems[idx] = {
                                    ...newItems[idx],
                                    product_id: p.id,
                                    product_name: p.product_name || 'Unnamed product',
                                    unit_size: p.inventory_unit || p.unit_size || '',
                                    product: p,
                                  };
                                  setEditItems(newItems);
                                  setEditProductSearch(null);
                                  setEditProductQuery('');
                                }}
                              />
                            ))}
                          </div>
                        )}
                        <button
                          type="button"
                          className="text-xs text-secondary hover:text-nav-dark mt-1"
                          onClick={() => { setEditProductSearch(null); setEditProductQuery(''); }}
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <div>
                        <button
                          type="button"
                          className="text-sm font-medium text-nav-dark hover:text-crx-green text-left"
                          onClick={() => { setEditProductSearch(idx); setEditProductQuery(''); }}
                        >
                          {item.product_name}
                        </button>
                        {item.product && <ProductOptionDetails product={item.product} />}
                        <p className="text-xs text-crx-green">Click to change product</p>
                      </div>
                    )}
                  </div>
                  <div>
                    <label className="block text-xs text-secondary mb-1">Qty</label>
                    <Input
                      type="number"
                      min="0"
                      step="0.01"
                      value={item.quantity_ordered}
                      disabled={item.quantity_received > 0}
                      onChange={(e) => {
                        const newItems = [...editItems];
                        newItems[idx].quantity_ordered = e.target.value;
                        setEditItems(newItems);
                      }}
                    />
                  </div>
                  {isAdmin && editHasCosts && (
                  <div>
                    <label className="block text-xs text-secondary mb-1">Cost</label>
                    <Input
                      type="number"
                      min="0"
                      step="0.01"
                      value={item.unit_cost}
                      disabled={item.quantity_received > 0}
                      onChange={(e) => {
                        const newItems = [...editItems];
                        newItems[idx].unit_cost = e.target.value;
                        setEditItems(newItems);
                      }}
                    />
                  </div>
                  )}
                </div>
                );
              })}
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setEditOpen(false)}>
              Cancel
            </Button>
            <Button onClick={handleSaveEdit} loading={saving}>
              Save Changes
            </Button>
          </div>
        </div>
      </Modal>

      {/* Reverse Receiving Modal (Admin only) */}
      <Modal open={reverseOpen} onClose={() => setReverseOpen(false)} title="Reverse Receiving" accent="Record">
        <div className="space-y-4">
          {reverseRecord && (
            <div className="bg-gray-50 rounded-xl p-4 text-sm space-y-1">
              <p><span className="text-secondary">Product:</span> <span className="font-medium text-nav-dark">{reverseRecord.product_name}</span></p>
              <p><span className="text-secondary">Qty received:</span> <span className="font-mono font-medium">{reverseRecord.quantity_received}</span></p>
              <p><span className="text-secondary">Received on:</span> {new Date(reverseRecord.received_at).toLocaleString()}</p>
            </div>
          )}
          <div className="bg-amber-50 border border-amber-200 rounded-xl p-3">
            <p className="text-sm text-amber-800">
              This will delete the receiving record and subtract the quantity from inventory. This cannot be undone.
            </p>
          </div>
          <div>
            <label className="block text-sm font-medium text-nav-dark mb-1">Reason <span className="text-red-500">*</span></label>
            <Input
              value={reverseReason}
              onChange={(e) => setReverseReason(e.target.value)}
              placeholder="e.g. Wrong product, data entry error, etc."
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setReverseOpen(false)}>
              Cancel
            </Button>
            <Button variant="danger" onClick={handleReverseReceiving} loading={reversing}>
              Reverse Record
            </Button>
          </div>
        </div>
      </Modal>

      {/* Unit cost: set, correct or confirm (admins only) */}
      {/* Gated on isAdmin too: a role change mid-session must not leave loaded costs on screen. */}
      <Modal open={isAdmin && costOpen && costItems[0]?.purchase_order_id === id} onClose={() => setCostOpen(false)} title="Unit" accent="Cost">
        <div className="space-y-4">
          <p className="text-sm text-secondary">
            Unit cost per line, received lines included. This changes only the purchase order&apos;s cost and total:
            it never moves inventory and never changes the product&apos;s catalog cost. Lines marked Unconfirmed were
            added by a sales rep at the catalog cost; saving them as shown confirms them.
          </p>
          {po.status === 'closed' && (
            <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-3">
              This purchase order was closed short: a cost can be raised but not lowered. Fix a price mistake on the vendor
              bill or with a vendor credit.
            </p>
          )}
          {costItems.map((item) => (
            <div key={item.id} className="grid grid-cols-3 items-center gap-3">
              <span className="col-span-2 text-sm text-nav-dark">
                {(item.product as unknown as { product_name: string })?.product_name || item.product_name || 'Unknown'}
                {item.quantity_received > 0 && <span className="ml-2 text-xs text-secondary">(received)</span>}
                {item.cost_needs_review && <span className="ml-2"><Badge variant="warning">Unconfirmed</Badge></span>}
              </span>
              <Input
                type="number"
                min="0"
                step="0.01"
                aria-label={`Unit cost for ${(item.product as unknown as { product_name?: string } | undefined)?.product_name || item.product_name || 'line'}`}
                value={costDrafts[item.id] ?? ''}
                onChange={(e) => setCostDrafts((prev) => ({ ...prev, [item.id]: e.target.value }))}
              />
            </div>
          ))}
          <div>
            <label htmlFor="po-cost-reason" className="block text-sm font-medium text-nav-dark mb-1">
              Reason {costReasonRequired ? '(required: a received line is changing)' : '(optional)'}
            </label>
            <Input
              id="po-cost-reason"
              value={costReason}
              maxLength={500}
              onChange={(e) => setCostReason(e.target.value)}
              placeholder="e.g. Vendor invoice 4471 shows $11.00"
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setCostOpen(false)}>
              Close
            </Button>
            <Button onClick={handleSaveCosts} loading={saving} disabled={costReasonRequired && !costReason.trim()}>
              Save Cost
            </Button>
          </div>
        </div>
      </Modal>

      {/* Cancel PO Modal */}

      <Modal open={cancelOpen} onClose={() => setCancelOpen(false)} title="Cancel Purchase" accent="Order">
        <div className="space-y-4">
          <p className="text-sm text-secondary">
            Are you sure you want to cancel <span className="font-medium text-nav-dark">{po.po_number}</span>?
            The PO will remain visible but marked as cancelled.
          </p>
          <div>
            <label className="block text-sm font-medium text-nav-dark mb-1">Reason (optional)</label>
            <Input
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              placeholder="e.g. Duplicate order, vendor issue, etc."
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setCancelOpen(false)}>
              Keep PO
            </Button>
            <Button variant="danger" onClick={handleCancel} loading={saving}>
              Cancel PO
            </Button>
          </div>
        </div>
      </Modal>

      {/* Close Short Modal */}
      <Modal open={closeShortOpen} onClose={() => { if (!saving) setCloseShortOpen(false); }} title="Close Purchase Order" accent="Short">
        <div className="space-y-4">
          <p className="text-sm text-secondary">
            Close <span className="font-medium text-nav-dark">{po.po_number}</span> short? What was received stays received.
            The rest below stops counting as on order. This cannot be undone: if the vendor ships it later, put it on a new PO.
          </p>
          {closeShortRemainder.length > 0 && (
            <ul className="text-sm text-nav-dark bg-gray-50 rounded-lg p-3 space-y-1">
              {closeShortRemainder.map(({ item, left }) => (
                <li key={item.id}>
                  {item.product_name || 'Product'}: {left} {receiptUnit(item)} not coming
                </li>
              ))}
            </ul>
          )}
          <p className="text-xs text-secondary">This does not notify the vendor.</p>
          <div>
            <label htmlFor="close-short-reason" className="block text-sm font-medium text-nav-dark mb-1">Reason (required)</label>
            <Input
              id="close-short-reason"
              value={closeShortReason}
              onChange={(e) => setCloseShortReason(e.target.value)}
              disabled={saving}
              placeholder="e.g. Vendor discontinued the product"
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setCloseShortOpen(false)} disabled={saving}>
              Keep PO Open
            </Button>
            <Button variant="danger" onClick={handleCloseShort} loading={saving} disabled={!closeShortReason.trim()}>
              Close Short
            </Button>
          </div>
        </div>
      </Modal>

      <QuickTaskModal
        open={quickTaskOpen}
        onClose={() => setQuickTaskOpen(false)}
        entityType={'purchase_order' as LinkedEntityType}
        entityId={id!}
        prefillTitle={`Follow up: ${po.po_number}`}
        prefillContent={`PO: ${po.po_number}`}
      />

      <ConfirmModal
        open={isAdmin && emailPO !== null}
        onClose={() => { if (!emailingPO) setEmailPO(null); }}
        onConfirm={handleConfirmEmailPO}
        title={`Email a copy of ${po.po_number}?`}
        message={emailPO
          ? `This emails the purchase order PDF for ${emailPO.data.vendor.name}, with its unit costs and total, to ${COMPANY_ORDERING_EMAIL}, for placing the order through the vendor's portal. Nothing is sent to the vendor.`
          : ''}
        confirmLabel="Send Email"
        variant="info"
        icon={Mail}
        loading={emailingPO}
      />
    </div>
  );
}
