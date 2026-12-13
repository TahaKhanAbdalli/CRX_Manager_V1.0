import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowLeft,
  Plus,
  Trash2,
  PackageCheck,
  ChevronDown,
  ChevronUp,
  CheckCircle2,
  AlertTriangle,
  Printer,
  RotateCcw,
  Search,
} from 'lucide-react';
import Card, { CardHeader } from '../ui/Card';
import Button from '../ui/Button';
import Badge from '../ui/Badge';
import { useToast } from '../ui/Toast';
import { useAuth } from '../../contexts/AuthContext';
import { hasRpcCode, RpcErrorCodes, sanitizeError, supabase, assertRpcResult } from '../../lib/db';
import {
  UNCERTAIN_MUTATION_INTENT_CONFLICT,
  UNCERTAIN_MUTATION_OTHER_SURFACE_MESSAGE,
  UNCERTAIN_MUTATION_RECONCILIATION_MESSAGE,
  useUncertainMutationIntent,
} from '../../hooks/useUncertainMutationIntent';
import { getIdempotencyMismatchResult } from '../../lib/idempotency';
import { Sentry } from '../../lib/sentry';
import { useActiveWarehouses, warehouseOptions } from '../../hooks/useActiveWarehouses';
import HelpTip from '../ui/HelpTip';
import { notifyDamagedReceiving } from '../../lib/notificationTriggers';
import { formatUSD as fmt } from '../../lib/money';
import type {
  Product,
  QuickReceiveItem,
  UsableReceivingCondition,
  QuickReceiveAllocation,
  QuickReceiveMatchResult,
} from '../../types';
import { ProductOptionDetails, type ProductOptionPresentationModel } from '../products/ProductOptionPresentation';
import { ProductSearchResultRow } from '../products/ProductSearchResultRow';
import { PRODUCT_COLUMNS } from '../../lib/costFields';
import { fetchAllRows, pageWithList } from '../../lib/pagedRead';
import ClearExpiredIntentButton from '../ClearExpiredIntentButton';
import { toSentryError } from '../../lib/sentryError';
import { wholeItemMessage } from '../../lib/units';
import { blockedRetryMessage, receiptUnitWarning, receivingUnit, checkShortBalances, CHANGED_RECEIPT_HELP, ENDED_RECEIPT_HELP, isUsableReceivingCondition, USABLE_RECEIVING_CONDITIONS, USABLE_RECEIVING_HELP } from '../../lib/usableReceiving';

type PickerProduct = Product & ProductOptionPresentationModel;
type QuickReceiveDraft = Omit<QuickReceiveItem, 'quantity' | 'condition'> & {
  quantity: number | null;
  condition: UsableReceivingCondition;
};

type QuickReceivePayloadItem = {
  po_item_id: string;
  quantity: number;
  condition: string;
  lot_number: string | null;
  notes: string | null;
  storage_location: string;
};

type QuickReceiveIntent = {
  itemsPayload: QuickReceivePayloadItem[];
  performedBy: string;
  receivedByName: string;
  vendor: string;
  storageLocation: string;
  matchResults: QuickReceiveMatchResult[];
  sourceItems: QuickReceiveItem[];
};

/* ─── helpers ─── */
let keyCounter = 0;
function nextKey() {
  return `qr_${++keyCounter}`;
}
function isStartedLine(item: QuickReceiveDraft) {
  return item.product_id || item.quantity !== null || item.condition !== 'good' || item.lot_number.trim() || item.notes.trim();
}

function validateReceiveRows(
  items: QuickReceiveDraft[],
  products: PickerProduct[],
  inputs: NodeListOf<HTMLInputElement> | undefined,
): { sourceItems: QuickReceiveItem[] } | { error: string } {
  const sourceItems: QuickReceiveItem[] = [];
  const seenProducts = new Set<string>();
  for (const [index, item] of items.entries()) {
    const badInput = inputs?.[index]?.validity.badInput;
    if (!isStartedLine(item) && !badInput) continue;
    if (!item.product_id) return { error: `Choose a product for line ${index + 1}.` };
    const quantity = item.quantity ?? 0;
    if (badInput || !Number.isFinite(quantity) || quantity <= 0) {
      return { error: `Enter a quantity greater than zero for "${item.product_name}".` };
    }
    if (seenProducts.has(item.product_id)) {
      return { error: `"${item.product_name}" appears more than once. Enter it once and receive separate lots one at a time.` };
    }
    const product = products.find((candidate) => candidate.id === item.product_id);
    const unit = receivingUnit(product);
    const message = wholeItemMessage(item.product_name, unit, quantity);
    if (message) return { error: message };
    seenProducts.add(item.product_id);
    sourceItems.push({ ...item, quantity });
  }
  return { sourceItems };
}

function quickRetryMessage(request: QuickReceiveIntent | null) {
  return blockedRetryMessage(request?.itemsPayload, request?.sourceItems);
}

const conditionVariant = (c: string): 'success' | 'error' | 'warning' | 'default' => {
  if (c === 'good') return 'success';
  if (c === 'damaged' || c === 'wrong_product') return 'error';
  if (c === 'short' || c === 'mixed') return 'warning';
  return 'default';
};

async function notifyQuickReceiveDamage(request: QuickReceiveIntent, damagedReceiptIntentIds: string[]) {
  const damagedItems = request.itemsPayload.filter((item) => item.condition !== 'good');
  if (damagedItems.length === 0) return;

  const firstReceivedLineId = request.itemsPayload[0]?.po_item_id;
  const firstAllocation = request.matchResults.flatMap((match) => match.allocations)
    .find((allocation) => allocation.po_item_id === firstReceivedLineId);
  if (!firstAllocation) return;

  const damagedInfo = damagedItems.map((item) => {
    const match = request.matchResults.find((candidate) =>
      candidate.allocations.some((allocation) => allocation.po_item_id === item.po_item_id)
    );
    return { productName: match?.product_name || 'Unknown', quantity: item.quantity, condition: item.condition };
  });
  await notifyDamagedReceiving(firstAllocation.po_number, damagedInfo,
    firstAllocation.purchase_order_id, damagedReceiptIntentIds);
}

/* ═══════════════════════════════════════════════════════════════════ */
export default function QuickReceivePanel() {
  const navigate = useNavigate();
  const { profile } = useAuth();
  const { toast } = useToast();
  // Purchase cost is admin-only (Mason, 2026-10-18).
  const isAdmin = profile?.role === 'admin';
  const receiveIntent = useUncertainMutationIntent<QuickReceiveIntent>({
    operation: 'receive_po_items',
    userId: profile?.id || '',
    surface: 'quick-receive',
    getIntentIdentity: (intent) => ({
      p_items: intent.itemsPayload,
      p_performed_by: intent.performedBy,
      p_allow_over_receive: false,
    }),
  });

  /* ─── step control ─── */
  type Step = 'add_items' | 'review' | 'success';
  const [step, setStep] = useState<Step>('add_items');

  /* ─── step 1 state ─── */
  const [vendor, setVendor] = useState('');
  const [storageLocation, setStorageLocation] = useState('Main Warehouse');
  const activeWarehouses = useActiveWarehouses();
  const [items, setItems] = useState<QuickReceiveDraft[]>([]);
  const fieldsRef = useRef<HTMLFieldSetElement>(null);
  const [expandedItems, setExpandedItems] = useState<Set<string>>(new Set());
  const [products, setProducts] = useState<PickerProduct[]>([]);
  // The product list failed to load: no item can be added or matched until a reload.
  const [productsFailed, setProductsFailed] = useState(false);
  // Until the catalog read finishes, picking would search an empty list (CodeRabbit, #1017).
  const [productsLoading, setProductsLoading] = useState(true);
  // Bumped by Try again: reruns the catalog read below.
  const [catalogReloadKey, setCatalogReloadKey] = useState(0);
  const [vendors, setVendors] = useState<string[]>([]);

  /* ─── product search modal ─── */
  const [productSearchOpen, setProductSearchOpen] = useState<string | null>(null);
  const [productQuery, setProductQuery] = useState('');

  /* ─── step 2 state ─── */
  const [matchReview, setMatchReview] = useState<{
    results: QuickReceiveMatchResult[];
    sourceItems: QuickReceiveItem[];
    blockedRetry?: string | null;
    balanceError?: string;
    recovered?: boolean;
  } | null>(null);
  const matchResults = matchReview?.results;
  const recoveryEnded = matchReview?.recovered && !receiveIntent.isIntentLocked;
  const staleBalance = !receiveIntent.isIntentLocked && matchReview?.balanceError;
  const reviewRef = useRef<HTMLParagraphElement>(null);
  const blockedRetry = quickRetryMessage(receiveIntent.unresolvedIntent) || matchReview?.blockedRetry;
  const [matching, setMatching] = useState(false);
  const [overrides, setOverrides] = useState<Record<string, string>>({}); // productId -> poItemId
  const [unmatchedActions, setUnmatchedActions] = useState<Record<string, 'skip'>>({});
  // Units this receipt will not record: beyond every open PO, or beyond the one PO line picked for a price variance.
  const skippedUnits = (match: QuickReceiveMatchResult) => {
    const chosen = match.allocations.find((allocation) => allocation.po_item_id === overrides[match.product_id]);
    return chosen ? Math.max(0, match.quantity_requested - chosen.po_remaining_before) : match.quantity_unmatched;
  };

  /* ─── step 3 / submission ─── */
  // A price override sends the requested quantity to one line, capped at its capacity.
  const allocationCondition = (match: QuickReceiveMatchResult, allocation: QuickReceiveAllocation, condition: string) => {
    const frozen = receiveIntent.unresolvedIntent?.itemsPayload.find(item => item.po_item_id === allocation.po_item_id);
    if (frozen) return frozen.condition;
    const quantity = match.has_multiple_costs ? match.quantity_requested : allocation.quantity_allocated;
    return condition === 'short' && quantity < allocation.po_remaining_before ? 'short' : 'good';
  };
  const needsGood = (match: QuickReceiveMatchResult) => {
    if (receiveIntent.isIntentLocked || !match.allocations.length) return false;
    const source = matchReview?.sourceItems.find(item => item.product_id === match.product_id);
    if (source?.condition !== 'short') return false;
    const selected = match.has_multiple_costs
      ? match.allocations.filter(a => a.po_item_id === overrides[match.product_id])
      : match.allocations;
    return selected.length > 0 && selected.every(a => allocationCondition(match, a, source.condition) === 'good');
  };
  const [saving, setSaving] = useState(false);
  const [receiveCount, setReceiveCount] = useState(0);
  const [receiptCleanupFailed, setReceiptCleanupFailed] = useState(false);

  useEffect(() => {
    const recovered = receiveIntent.unresolvedIntent;
    if (!recovered || saving) return;
    setVendor(recovered.vendor);
    setStorageLocation(recovered.storageLocation);
    const blocked = quickRetryMessage(recovered);
    setMatchReview({
      recovered: true,
      results: recovered.matchResults,
      sourceItems: recovered.sourceItems,
      blockedRetry: blocked,
    });
    const selected: Record<string, string> = {};
    for (const match of recovered.matchResults) {
      if (!match.has_multiple_costs) continue;
      const chosen = match.allocations.find(a => recovered.itemsPayload.some(item => item.po_item_id === a.po_item_id));
      if (chosen) selected[match.product_id] = chosen.po_item_id;
    }
    setOverrides(selected);
    setUnmatchedActions({});
    setStep('review');
  }, [receiveIntent.unresolvedIntent, saving]);

  /* ─── load products + vendors ─── */
  useEffect(() => {
    // A read that lands after unmount or after a newer retry must not set state.
    let cancelled = false;
    (async () => {
      // Every active product, page by page: the product search filters this list
      // locally and the vendor list is built from it, so a read cut off at the
      // server's 1,000-row cap would hide products and vendors.
      const { data, error } = await fetchAllRows((from, to) => pageWithList(supabase
        .from('products')
        .select(`${PRODUCT_COLUMNS}, product_family:product_families(name)`, { count: 'exact' })
        .eq('is_active', true)
        .order('product_name')
        .order('id')
        .range(from, to)));
      if (cancelled) return;
      if (error) {
        Sentry.captureException(error, { tags: { source: 'fetch', action: 'load_quick_receive_products' } });
        toast('error', 'Failed to load Products. Retry before receiving inventory.');
        // No list rather than a short one; adding and matching items stay blocked.
        setProducts([]);
        setVendors([]);
        setProductsFailed(true);
        setProductsLoading(false);
        // An open picker would show "No products found" over the failure; close it.
        setProductSearchOpen(null);
        return;
      }
      setProductsFailed(false);
      setProductsLoading(false);
      const prods = (data || []) as unknown as PickerProduct[];
      setProducts(prods);
      const uv = [...new Set(prods.map((p) => p.vendor).filter(Boolean))] as string[];
      setVendors(uv.sort());
    })();
    return () => { cancelled = true; };
  // Toast identity is not a data dependency; this catalog loads once per panel mount (and on Try again).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalogReloadKey]);

  /* ─── item crud ─── */
  const addItem = () => {
    setItems((prev) => [
      ...prev,
      {
        key: nextKey(),
        product_id: '',
        product_name: '',
        sku: null,
        quantity: null,
        condition: 'good',
        lot_number: '',
        notes: '',
      },
    ]);
  };

  const removeItem = (key: string) => {
    setItems((prev) => prev.filter((i) => i.key !== key));
    setExpandedItems((prev) => {
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  };

  const updateItem = <K extends keyof QuickReceiveDraft>(key: string, field: K, value: QuickReceiveDraft[K]) => {
    setItems((prev) =>
      prev.map((i) => (i.key === key ? { ...i, [field]: value } : i))
    );
  };

  const assignProduct = (itemKey: string, product: Product) => {
    setItems((prev) =>
      prev.map((i) =>
        i.key === itemKey
          ? { ...i, product_id: product.id, product_name: product.product_name, sku: product.sku }
          : i
      )
    );
    setProductSearchOpen(null);
    setProductQuery('');
  };

  const toggleExpanded = (key: string) => {
    setExpandedItems((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  /* ─── product search filter ─── */
  const filteredProducts = products.filter((p) => {
    if (!productQuery.trim()) return true;
    const q = productQuery.toLowerCase();
    return (
      p.product_name.toLowerCase().includes(q) ||
      (p.sku && p.sku.toLowerCase().includes(q)) ||
      (p.vendor && p.vendor.toLowerCase().includes(q))
    );
  });

  const startedCount = items.filter(isStartedLine).length;

  /* ═══════════════════════════════════════════════════════════════════
     STEP 2: Match items to open POs
  ═══════════════════════════════════════════════════════════════════ */
  const handleReview = async () => {
    if (matching || productsFailed || productsLoading) return;
    const validated = validateReceiveRows(items, products, fieldsRef.current?.querySelectorAll('input[type="number"]'));
    if ('error' in validated) {
      toast('error', validated.error);
      return;
    }
    const { sourceItems } = validated;
    if (sourceItems.length === 0) {
      toast('error', 'Add at least one product with a quantity');
      return;
    }
    setProductSearchOpen(null);
    setMatching(true);
    try {
      const payload = sourceItems.map((i) => ({
        product_id: i.product_id,
        quantity: i.quantity,
        lot_number: i.lot_number || null,
      }));
      const { data, error } = await supabase.rpc('match_quick_receive_items', {
        p_items: payload,
        p_vendor: vendor || undefined,
      });
      if (error) throw error;
      const results = assertRpcResult<QuickReceiveMatchResult[]>(data, 'match_quick_receive_items');
      if (receiveIntent.getUnresolvedIntent()) {
        toast('warning', 'A saved receipt needs review. Check receiving history before matching another shipment.');
        return;
      }
      setMatchReview(current => current?.recovered ? current : { results, sourceItems });
      setOverrides({});
      setUnmatchedActions({});
      setStep('review');
    } catch (err: unknown) {
      Sentry.captureException(toSentryError(err), { extra: { context: 'match_quick_receive_items' } });
      toast('error', sanitizeError(err));
    } finally {
      setMatching(false);
    }
  };

  /* ═══════════════════════════════════════════════════════════════════
     STEP 3: Confirm & receive
  ═══════════════════════════════════════════════════════════════════ */
  const submitQuickReceive = async (request: QuickReceiveIntent) => {
    // Another tab can claim the same payload before this tab prepares its request.
    const blocked = quickRetryMessage(request);
    if (blocked) {
      toast('error', blocked);
      return;
    }
    const wasLockedReplay = receiveIntent.isIntentLocked;
    // Captured BEFORE the call: resolveIntent() below retires this intent, so
    // asking for the key again afterwards can mint a different one. The damaged
    // notification falls back to this exact key when the RPC returns no
    // receiving record IDs.
    const idemKey = receiveIntent.getIdempotencyKey();
    const { data, error } = await supabase.rpc('receive_po_items', {
      p_items: request.itemsPayload,
      p_performed_by: request.performedBy,
      p_idempotency_key: idemKey,
      p_allow_over_receive: false,
    });

    let result: Record<string, unknown>;
    if (error) {
      const receipt = getIdempotencyMismatchResult(error, 'receive_po_items');
      const committedRecordIds = receipt?.receiving_record_ids;
      if (
        receipt
        && Array.isArray(committedRecordIds)
        && committedRecordIds.length > 0
        && committedRecordIds.every((recordId) => typeof recordId === 'string')
      ) {
        result = receipt;
        toast('warning', 'The earlier receipt already completed. Showing its result instead of receiving it twice.');
      } else {
        throw error;
      }
    } else {
      result = assertRpcResult<Record<string, unknown>>(data, 'receive_po_items');
    }

    let cleanupFailed = false;
    try {
      await receiveIntent.resolveIntent();
      setReceiptCleanupFailed(false);
    } catch (resolveError) {
      cleanupFailed = true;
      setReceiptCleanupFailed(true);
      try {
        Sentry.captureException(resolveError, { tags: { source: 'durable-intent-resolve', page: 'quick-receiving', operation: 'receive_po_items' } });
      } catch { /* Reporting cannot change the confirmed receipt. */ }
      toast('warning', 'The receipt was saved once. This form stays locked to the same receipt because this browser could not clear its retry record. Retry unchanged; if it remains locked, reload and report it before recording another receipt on this device.');
    }

    const receivingRecordIds = result.receiving_record_ids;
    const hasReceivingRecordIds = (
      Array.isArray(receivingRecordIds)
      && receivingRecordIds.length > 0
      && receivingRecordIds.every((recordId) => typeof recordId === 'string')
    );
    // Bind the damaged-item alert to the committed receiving records when the
    // RPC returned them, and otherwise to THIS receipt's idempotency key — the
    // same fallback PurchaseOrderDetail uses. Gating the notification itself on
    // the IDs meant a contract regression that dropped receiving_record_ids
    // would silently swallow the damaged-goods alert: damaged stock recorded,
    // no admin notified, and no failed-notification row explaining the gap.
    // The PDF below still requires the real IDs and stays gated.
    const damagedReceiptIntentIds: string[] = hasReceivingRecordIds
      ? (receivingRecordIds as string[])
      : [idemKey];

    // Notifications and the PDF are non-critical side effects after the
    // database result is proven. Their failure must never retain a mutation
    // lock or cause another stock receipt.
    try {
      await notifyQuickReceiveDamage(request, damagedReceiptIntentIds);
    } catch {
      // Damaged-item notification is non-critical after a proven receipt.
    }

    // Automatic download belongs to the initial submission. A locked replay
    // reconciles the same saved receipt and must not emit another dated PDF.
    if (hasReceivingRecordIds && !wasLockedReplay) {
      try {
        const { downloadReceivingPdf } = await import('../../lib/receivingPdf');
        await downloadReceivingPdf({
          po_number: 'Quick Receive',
          vendor: request.vendor || 'Multiple / Unknown',
          received_at: new Date().toISOString(),
          received_by_name: request.receivedByName,
          storage_location: request.storageLocation,
          items: request.itemsPayload.map((item) => {
            const match = request.matchResults.find((candidate) =>
              candidate.allocations.some((allocation) => allocation.po_item_id === item.po_item_id)
            );
            const product = products.find(candidate => candidate.id === match?.product_id);
            return {
              unit_size: match?.allocations.find(a => a.po_item_id === item.po_item_id)?.unit_size || undefined,
              stock_unit: product?.inventory_unit || undefined,
              legacy_unit_label: product?.unit_size || undefined,
              product_name: match?.product_name || 'Unknown',
              quantity_received: item.quantity,
              condition: item.condition,
              lot_number: item.lot_number || undefined,
              notes: item.notes || undefined,
            };
          }),
        });
      } catch {
        // PDF is non-critical after a proven receipt.
      }
    }

    setReceiveCount(request.itemsPayload.length);
    if (cleanupFailed) return;
    setStep('success');
    toast('success', `Successfully received ${request.itemsPayload.length} item(s)`);
  };

  const handleConfirmReceive = async () => {
    if (staleBalance) return;
    if (receiveIntent.isForeignIntentLocked) {
      toast('error', UNCERTAIN_MUTATION_OTHER_SURFACE_MESSAGE);
      return;
    }
    if (receiveIntent.isRetryExpired) {
      toast('error', UNCERTAIN_MUTATION_RECONCILIATION_MESSAGE);
      return;
    }
    if (!profile) return;

    let request = receiveIntent.unresolvedIntent;
    if (blockedRetry) {
      toast('error', blockedRetry);
      return;
    }
    if (!receiveIntent.isIntentLocked) setReceiptCleanupFailed(false);
    if (request) {
      try {
        request = await receiveIntent.beginIntent(request, receiveIntent.reviewedRequest);
      } catch (error) {
        Sentry.captureException(toSentryError(error), {
          extra: { context: 'coordinate_quick_receive_retry' },
        });
        toast('error', receiptCleanupFailed
          ? 'These goods were already recorded once. This retry could not be prepared, so nothing further was sent. Do not receive these goods again on another device. Reload and check receiving history before retrying unchanged.'
          : 'This retry could not be prepared, so nothing further was sent. An earlier attempt may already have recorded these goods. Do not receive these goods again on another device. Reload and check receiving history before retrying unchanged.');
        return;
      }
    } else {
      if (!matchReview || matchReview.recovered) return;
      const { results: matchResults, sourceItems } = matchReview;

      // Defense in depth: refuse to submit if any price-variance product is missing an explicit PO choice.
      const unresolvedVariance = matchResults.find(
        (match) => match.has_multiple_costs && match.allocations.length > 0 && !overrides[match.product_id],
      );
      if (unresolvedVariance) {
        toast('error', `Choose which PO to receive ${unresolvedVariance.product_name} against — multiple POs at different prices.`);
        return;
      }

      const unresolvedUnmatched = matchResults.find(
        (match) => match.allocations.length > 0 && skippedUnits(match) > 0 && !unmatchedActions[match.product_id],
      );
      if (unresolvedUnmatched) {
        toast(
          'error',
          `Confirm skipping the ${skippedUnits(unresolvedUnmatched)} extra ${unresolvedUnmatched.product_name} unit(s). To receive them, use Receive on the PO page.`,
        );
        return;
      }

      const itemsPayload: QuickReceivePayloadItem[] = [];
      const filledBySplit: string[] = [];
      if (matchResults.some(needsGood)) {
        toast('error', 'Choose Good for filled lines. Short requires a remaining balance.');
        return;
      }
      for (const match of matchResults) {
        const sourceItem = sourceItems.find((item) => item.product_id === match.product_id);
        if (!sourceItem) continue;
        if (match.allocations.length === 0 && unmatchedActions[match.product_id] === 'skip') continue;
        if (match.allocations.length === 0 && !unmatchedActions[match.product_id]) continue;

        const manualOverride = overrides[match.product_id];
        if (manualOverride) {
          // Never more than the chosen line has left: Quick Receive never over-receives (KI-85).
          const chosen = match.allocations.find((allocation) => allocation.po_item_id === manualOverride);
          const quantity = Math.min(match.quantity_requested, chosen?.po_remaining_before ?? 0);
          if (!chosen || quantity <= 0) continue;
          itemsPayload.push({
            po_item_id: manualOverride,
            quantity,
            condition: allocationCondition(match, chosen, sourceItem.condition),
            lot_number: sourceItem.lot_number || null,
            notes: sourceItem.notes || null,
            storage_location: storageLocation,
          });
        } else {
          if (sourceItem.condition === 'short') filledBySplit.push(...match.allocations.map(a => a.po_item_id));
          for (const allocation of match.allocations) {
            itemsPayload.push({
              po_item_id: allocation.po_item_id,
              quantity: allocation.quantity_allocated,
              condition: allocationCondition(match, allocation, sourceItem.condition),
              lot_number: sourceItem.lot_number || null,
              notes: sourceItem.notes || null,
              storage_location: storageLocation,
            });
          }
        }
      }

      if (itemsPayload.length === 0) {
        toast('error', 'No items to receive — all were skipped or unmatched');
        return;
      }

      try {
        const balanceError = await checkShortBalances(itemsPayload, filledBySplit);
        if (!reviewRef.current) {
          toast('warning', 'Quick Receive closed before this receipt was sent. Check the Receiving Log before entering it again.');
          return;
        }
        if (balanceError) {
          setMatchReview(current => current === matchReview ? { ...matchReview, balanceError } : current);
          return;
        }
        request = await receiveIntent.beginIntent({
          itemsPayload,
          performedBy: profile.id,
          receivedByName: profile.full_name || 'Unknown',
          vendor,
          storageLocation,
          matchResults,
          sourceItems,
        }, receiveIntent.reviewedRequest);
      } catch (error) {
        if (error instanceof Error && error.message === UNCERTAIN_MUTATION_INTENT_CONFLICT) {
          setMatchReview(current => current === matchReview ? { ...matchReview, balanceError: CHANGED_RECEIPT_HELP } : current);
          return;
        }
        Sentry.captureException(toSentryError(error), {
          extra: { context: 'persist_quick_receive_intent' },
        });
        toast('error', 'Cannot safely save this receipt for exact retry. No inventory was changed.');
        return;
      }
    }

    if (!reviewRef.current) {
      toast('warning', 'Quick Receive closed during receipt preparation. Check receiving history and the saved request before entering goods again.');
      return;
    }
    try {
      await submitQuickReceive(request);
    } catch (error: unknown) {
      const disposition = await receiveIntent.classifyFailure(error);
      Sentry.captureException(toSentryError(error), {
        extra: { context: 'confirm_quick_receive', disposition },
      });
      if (disposition === 'resolved') {
        toast('warning', 'This receipt completed in another tab. Showing the completed receipt instead of receiving it twice.');
        setReceiveCount(request.itemsPayload.length);
        setStep('success');
      } else if (disposition === 'definitive') {
        if (hasRpcCode(error, RpcErrorCodes.RECEIVING_SHORT_FILLS_LINE)) {
          setMatchReview(current => current && { ...current, balanceError: sanitizeError(error) });
        }
        toast('error', sanitizeError(error));
      } else {
        toast('warning', 'The receipt may already be recorded. Retry the locked request unchanged to reconcile it.');
      }
    }
  };

  const receiveWithPendingState = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await handleConfirmReceive();
    } finally {
      setSaving(false);
    }
  };

  /* ─── reset for another receive ─── */
  const handleReset = () => {
    if (receiveIntent.isIntentLocked) {
      toast('warning', receiveIntent.isForeignIntentLocked ? UNCERTAIN_MUTATION_OTHER_SURFACE_MESSAGE : 'Finish reconciling the locked receipt before starting another shipment.');
      return;
    }
    setStep('add_items');
    setItems([]);
    setExpandedItems(new Set());
    setMatchReview(null);
    setOverrides({});
    setUnmatchedActions({});
    setReceiveCount(0);
    setVendor('');
    setStorageLocation('Main Warehouse');
  };

  /* ═══════════════════════════════════════════════════════════════════
     RENDER
  ═══════════════════════════════════════════════════════════════════ */
  return (
    <div className="space-y-4">
      {/* ── Header ── */}
      <button
        onClick={() => navigate('/receiving?tab=log')}
        className="flex items-center gap-2 text-sm text-secondary hover:text-nav-dark transition-colors"
      >
        <ArrowLeft className="w-4 h-4" />
        Back to Receiving Log
      </button>

      <div className="flex items-center gap-3">
        <PackageCheck className="w-6 h-6 text-crx-green" />
        <h2 className="text-xl font-semibold font-heading text-nav-dark">
          Quick <span className="split-heading-accent">Receive</span>
          <HelpTip text="Fast-track receiving without opening a specific PO. Add products, enter quantities and conditions, then submit. The system auto-matches items to open PO line items (oldest PO first)." className="ml-1" />
        </h2>
        {step !== 'add_items' && step !== 'success' && (
          <Badge variant="default">Step 2 of 2</Badge>
        )}
      </div>
      <p className="text-sm text-secondary -mt-2">
        Match products to open POs automatically. {USABLE_RECEIVING_HELP}
      </p>

      {/* ═══════════════════════════════════════════════════════════════
         STEP 1: ADD ITEMS
      ═══════════════════════════════════════════════════════════════ */}
      {step === 'add_items' && (
        <fieldset ref={fieldsRef} disabled={matching} className="min-w-0 space-y-4">
          {/* Vendor + Storage */}
          <Card>
            <CardHeader title="Shipment" accent="Info" />
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-4" data-testid="quick-receive-shipment-fields">
              <div>
                <label className="block text-sm font-medium text-secondary mb-1">
                  Vendor <span className="text-xs text-gray-400">(optional — helps match POs)</span>
                </label>
                <input
                  type="text"
                  value={vendor}
                  onChange={(e) => setVendor(e.target.value)}
                  list="qr-vendor-list"
                  placeholder="Enter or select vendor..."
                  className="min-h-11 w-full px-3 py-2.5 text-base md:text-sm text-nav-dark bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                />
                <datalist id="qr-vendor-list">
                  {vendors.map((v) => (
                    <option key={v} value={v} />
                  ))}
                </datalist>
              </div>
              <div>
                <label htmlFor="qr-storage-location" className="block text-sm font-medium text-secondary mb-1">Storage Location</label>
                <select
                  id="qr-storage-location"
                  value={storageLocation}
                  onChange={(e) => setStorageLocation(e.target.value)}
                  className="min-h-11 w-full px-3 py-2.5 text-base md:text-sm text-nav-dark bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                >
                  {warehouseOptions(activeWarehouses, storageLocation).map((loc) => (
                    <option key={loc} value={loc}>
                      {loc}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </Card>

          {/* Items list */}
          <Card>
            <div className="flex items-center justify-between mb-4">
              <CardHeader title="Items" accent="Received" />
              <Button
                icon={<Plus className="w-4 h-4" />}
                showChevron={false}
                onClick={addItem}
                disabled={productsFailed || productsLoading}
              >
                {productsLoading ? 'Loading products...' : 'Add Product'}
              </Button>
            </div>
            {productsFailed && (
              <div role="alert" className="mb-3 flex flex-wrap items-center justify-between gap-2 text-sm text-red-600">
                <span>Products could not be loaded, so items cannot be added or matched.</span>
                <button
                  type="button"
                  onClick={() => { setProductsLoading(true); setCatalogReloadKey((k) => k + 1); }}
                  className="font-medium underline hover:no-underline"
                >
                  Try again
                </button>
              </div>
            )}

            {items.length === 0 ? (
              <div className="text-center py-12">
                <PackageCheck className="w-12 h-12 mx-auto mb-3 text-gray-300" />
                <p className="text-sm text-secondary mb-3">No products added yet</p>
                <Button
                  icon={<Plus className="w-4 h-4" />}
                  showChevron={false}
                  onClick={addItem}
                  disabled={productsFailed || productsLoading}
                >
                  {productsLoading ? 'Loading products...' : 'Add First Product'}
                </Button>
              </div>
            ) : (
              <div className="space-y-3">
                {items.map((item) => (
                  <div
                    key={item.key}
                    className="border border-gray-100 rounded-lg p-4 hover:border-crx-green/30 transition-colors"
                  >
                    {/* Main row: product + qty */}
                    <div className="flex flex-wrap items-center gap-3 md:flex-nowrap">
                      {/* Product selector */}
                      <div className="w-full min-w-0 md:flex-1">
                        {item.product_id ? (
                          <button
                            onClick={() => {
                              setProductSearchOpen(item.key);
                              setProductQuery('');
                            }}
                            className="text-left w-full"
                          >
                            <p className="font-medium text-nav-dark text-sm truncate">
                              {item.product_name}
                            </p>
                            {products.find((candidate) => candidate.id === item.product_id) && (
                              <ProductOptionDetails product={products.find((candidate) => candidate.id === item.product_id)!} />
                            )}
                          </button>
                        ) : (
                          <button
                            onClick={() => {
                              setProductSearchOpen(item.key);
                              setProductQuery('');
                            }}
                            disabled={productsFailed || productsLoading}
                            className="flex items-center gap-2 text-crx-green hover:underline font-medium text-sm disabled:opacity-50 disabled:cursor-not-allowed disabled:no-underline"
                          >
                            <Search className="w-4 h-4" />
                            {productsLoading ? 'Loading products...' : 'Select Product'}
                          </button>
                        )}
                      </div>

                      {/* Quantity */}
                      <div className="w-full md:w-28">
                        <input
                          type="number"
                          inputMode="decimal"
                          aria-label="Quantity received"
                          value={item.quantity ?? ''}
                          onChange={(e) => updateItem(item.key, 'quantity', e.target.value === '' ? null : Number(e.target.value))}
                          min="0"
                          step="any"
                          placeholder="Qty"
                          className="min-h-11 w-full px-3 py-2.5 text-base md:text-sm text-center font-medium border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                        />
                      </div>

                      {/* Expand/collapse details */}
                      <button
                        onClick={() => toggleExpanded(item.key)}
                        className="p-2 rounded-lg text-gray-400 hover:text-nav-dark hover:bg-gray-50 transition-colors"
                        title="Details"
                        aria-label={expandedItems.has(item.key) ? 'Collapse details' : 'Expand details'}
                      >
                        {expandedItems.has(item.key) ? (
                          <ChevronUp className="w-4 h-4" />
                        ) : (
                          <ChevronDown className="w-4 h-4" />
                        )}
                      </button>

                      {/* Remove */}
                      <button
                        onClick={() => removeItem(item.key)}
                        className="p-2 rounded-lg text-gray-400 hover:text-red-500 hover:bg-red-50 transition-colors"
                        aria-label="Remove line item"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>

                    {/* Expanded detail fields */}
                    {expandedItems.has(item.key) && (
                      <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mt-3 pt-3 border-t border-gray-50">
                        <div>
                          <label className="block text-xs font-medium text-secondary mb-1">Condition</label>
                          <select
                            value={item.condition}
                            onChange={(e) => {
                              const condition = e.target.value;
                              if (isUsableReceivingCondition(condition)) updateItem(item.key, 'condition', condition);
                            }}
                            className="min-h-11 w-full px-3 py-2.5 text-base md:text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-crx-green/30 focus:border-crx-green"
                          >
                            {USABLE_RECEIVING_CONDITIONS.map((c) => (
                              <option key={c.value} value={c.value}>
                                {c.label}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-secondary mb-1">
                            Lot / Tote #
                          </label>
                          <input
                            type="text"
                            value={item.lot_number}
                            onChange={(e) => updateItem(item.key, 'lot_number', e.target.value)}
                            placeholder="e.g. T-1234"
                            className="min-h-11 w-full px-3 py-2.5 text-base md:text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-crx-green/30 focus:border-crx-green"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-secondary mb-1">Notes</label>
                          <input
                            type="text"
                            value={item.notes}
                            onChange={(e) => updateItem(item.key, 'notes', e.target.value)}
                            placeholder="Lot or delivery notes"
                            className="min-h-11 w-full px-3 py-2.5 text-base md:text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-crx-green/30 focus:border-crx-green"
                          />
                        </div>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Review button */}
            {items.length > 0 && (
              <div className="mt-6 flex justify-end">
                <Button
                  onClick={handleReview}
                  showChevron
                  disabled={matching || productsLoading || productsFailed}
                  icon={<PackageCheck className="w-4 h-4" />}
                >
                  {matching ? 'Matching...' : `Review & Match (${startedCount} item${startedCount !== 1 ? 's' : ''})`}
                </Button>
              </div>
            )}
          </Card>
        </fieldset>
      )}

      {/* ═══════════════════════════════════════════════════════════════
         STEP 2: REVIEW ALLOCATIONS
      ═══════════════════════════════════════════════════════════════ */}
      {step === 'review' && recoveryEnded && !saving && (
        <div className="space-y-4">
          <p role="alert">{ENDED_RECEIPT_HELP}</p>
          <Button onClick={() => window.location.reload()}>Reload receiving</Button>
        </div>
      )}
      {step === 'review' && !recoveryEnded && matchReview && matchResults && (
        <>
          <Card>
            <CardHeader title="PO" accent="Matching Results" />
            <p ref={reviewRef} className="text-sm text-secondary mt-1 mb-4">
              Review how products were matched to open Purchase Orders. Adjust if needed.
            </p>
            {receiveIntent.isIntentLocked && (
              <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
                {receiveIntent.isForeignIntentLocked
                  ? UNCERTAIN_MUTATION_OTHER_SURFACE_MESSAGE
                  : blockedRetry
                  ? blockedRetry
                  : receiveIntent.isRetryExpired
                  ? UNCERTAIN_MUTATION_RECONCILIATION_MESSAGE
                  : receiptCleanupFailed
                  ? 'These goods were recorded once. Browser cleanup failed; retry this same receipt unchanged. If it stays locked after reloading, report it before recording another shipment on this device.'
                  : 'This saved receiving request needs reconciliation before another shipment can be recorded. Retry it unchanged so inventory cannot be received twice.'}
                <ClearExpiredIntentButton intent={receiveIntent} operation="receive_po_items" />
              </div>
            )}

            <div className="space-y-4">
              {matchResults.map((match) => {
                const sourceItem = matchReview.sourceItems.find((i) => i.product_id === match.product_id);
                const product = products.find(product => product.id === match.product_id);
                const unit = receivingUnit(product) || 'units';
                const allocationUnit = (a: QuickReceiveAllocation) => receivingUnit(product, a.unit_size) || unit;
                const hasUnmatched = skippedUnits(match) > 0;
                const allUnmatched = match.allocations.length === 0;

                // Find max cost to identify no-return (cheaper) POs. The server now says so
                // itself (is_no_return), since a non-admin's reply carries no cost.
                const maxCost = match.allocations.length > 0
                  ? Math.max(...match.allocations.map((a) => a.unit_cost ?? 0))
                  : 0;

                return (
                  <div
                    key={match.product_id}
                    className={`border rounded-lg p-4 ${
                      allUnmatched
                        ? 'border-red-200 bg-red-50/50'
                        : hasUnmatched
                          ? 'border-amber-200 bg-amber-50/30'
                          : 'border-gray-100'
                    }`}
                  >
                    {/* Product header */}
                    <div className="flex items-center justify-between mb-3">
                      <div>
                        <p className="font-medium text-nav-dark">{match.product_name}</p>
                        <p className="text-xs text-secondary">
                          {match.quantity_requested} {match.allocations.some(a => receiptUnitWarning(a.unit_size, product?.inventory_unit)) ? 'total' : unit} received
                          {sourceItem?.lot_number && (
                            <span className="ml-2 font-mono bg-gray-100 px-1.5 py-0.5 rounded">
                              Lot: {sourceItem.lot_number}
                            </span>
                          )}
                        </p>
                      </div>
                      <div className="flex gap-2">
                        {allUnmatched && sourceItem && sourceItem.condition !== 'good' && (
                          <Badge variant={conditionVariant(sourceItem.condition)}>
                            {sourceItem.condition.replace(/_/g, ' ')}
                          </Badge>
                        )}
                        {match.has_multiple_costs && (
                          <Badge variant="warning">Price Variance</Badge>
                        )}
                        {allUnmatched && <Badge variant="error">Unmatched</Badge>}
                        {!allUnmatched && !hasUnmatched && (
                          <Badge variant="success">Matched</Badge>
                        )}
                      </div>
                    </div>

                    {/* Allocations */}
                    {needsGood(match) && (
                      <p role="alert" className="mb-2 text-sm text-red-700">
                        Go back to edit and choose Good for {match.product_name}. Short requires a remaining balance.
                      </p>
                    )}
                    {match.allocations.length > 0 && !match.has_multiple_costs && (
                      <div className="space-y-2">
                        {match.allocations.map((alloc) => (
                          <div
                            key={alloc.po_item_id}
                            className="flex items-center gap-3 bg-white rounded-lg px-3 py-2 border border-gray-50"
                          >
                            <CheckCircle2 className="w-4 h-4 text-crx-green shrink-0" />
                            <div className="flex-1 min-w-0">
                              <span className="text-sm font-medium text-nav-dark">
                                {alloc.po_number}
                              </span>
                              <span className="text-xs text-secondary ml-2">
                                {alloc.po_vendor}
                              </span>
                              <span className="block text-xs text-amber-800">{receiptUnitWarning(alloc.unit_size, product?.inventory_unit)}</span>
                            </div>
                            <span className="text-sm font-mono text-nav-dark">
                              {alloc.quantity_allocated} {allocationUnit(alloc)}
                              {sourceItem?.condition === 'short' && (
                                allocationCondition(match, alloc, sourceItem.condition) === 'short' ? ' · Short' : ' · Good'
                              )}
                            </span>
                            <span className="text-xs text-secondary">
                              ({alloc.po_remaining_after} {allocationUnit(alloc)} left on PO)
                            </span>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Multiple costs (no-return) — show radio picker */}
                    {match.has_multiple_costs && match.allocations.length > 0 && (
                      <div className="space-y-2">
                        <p className="text-xs font-medium text-amber-700 mb-2">
                          {receiveIntent.isIntentLocked ? 'Saved PO selection' : '⚠ Same product on multiple POs at different prices. Pick the correct PO:'}
                        </p>
                        {!receiveIntent.isIntentLocked && !overrides[match.product_id] && (
                          <p className="text-xs font-medium text-red-600 mb-1">
                            Required — pick one to enable Confirm.
                          </p>
                        )}
                        {match.allocations.map((alloc) => {
                          const isNoReturn = alloc.is_no_return ?? ((alloc.unit_cost ?? 0) < maxCost);
                          return (
                            <label
                              key={alloc.po_item_id}
                              className={`flex items-center gap-3 bg-white rounded-lg px-3 py-2.5 border cursor-pointer transition-colors ${
                                overrides[match.product_id] === alloc.po_item_id
                                  ? 'border-crx-green bg-crx-green-tint'
                                  : 'border-gray-100 hover:border-gray-200'
                              }`}
                            >
                              <input
                                type="radio"
                                name={`override_${match.product_id}`}
                                value={alloc.po_item_id}
                                checked={overrides[match.product_id] === alloc.po_item_id}
                                disabled={saving || receiveIntent.isIntentLocked}
                                onChange={() => {
                                  setOverrides((prev) => ({
                                    ...prev,
                                    [match.product_id]: alloc.po_item_id,
                                  }));
                                  // A different PO line skips a different number of units, so confirm again.
                                  setUnmatchedActions(({ [match.product_id]: _cleared, ...rest }) => rest);
                                }}
                                className="accent-crx-green"
                              />
                              <div className="flex-1">
                                <span className="text-sm font-medium text-nav-dark">
                                  {alloc.po_number}
                                </span>
                                <span className="block text-xs text-amber-800">{receiptUnitWarning(alloc.unit_size, product?.inventory_unit)}</span>
                                {isAdmin && (
                                  <span className="text-sm ml-2 font-mono">
                                    @ {fmt(alloc.unit_cost ?? 0)}/unit
                                  </span>
                                )}
                                {isNoReturn && (
                                  <Badge variant="warning" className="ml-2">
                                    NO-RETURN
                                  </Badge>
                                )}
                                {!isNoReturn && (
                                  <Badge variant="default" className="ml-2">
                                    REGULAR
                                  </Badge>
                                )}
                              </div>
                              <span className="text-xs text-secondary">
                                {alloc.po_remaining_before} {allocationUnit(alloc)} remaining
                                {overrides[match.product_id] === alloc.po_item_id && sourceItem?.condition === 'short' && (
                                  allocationCondition(match, alloc, sourceItem.condition) === 'short' ? ' · Short' : ' · Good'
                                )}
                                {(!receiveIntent.isIntentLocked || overrides[match.product_id] === alloc.po_item_id) && alloc.po_remaining_before < match.quantity_requested && (
                                  <span className="block text-amber-700">
                                    receives {alloc.po_remaining_before} {allocationUnit(alloc)}; skips {match.quantity_requested - alloc.po_remaining_before} {allocationUnit(alloc)}
                                  </span>
                                )}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    )}

                    {/* Unmatched remainder */}
                    {hasUnmatched && (
                      <div className="mt-3 p-3 rounded-lg bg-amber-50 border border-amber-200">
                        <div className="flex items-start gap-2">
                          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                          <div className="flex-1">
                            <p className="text-sm font-medium text-amber-800">
                              {allUnmatched
                                ? `No open PO found for ${match.quantity_unmatched} ${unit}`
                                : `${skippedUnits(match)} ${unit} exceed ${overrides[match.product_id] ? 'what the picked PO line has left' : 'open PO capacity'}`}
                            </p>
                            <div className="mt-2 space-y-1.5">
                              {/* Quick Receive never over-receives: that needs an admin and a reason on the PO page. */}
                              <label className="flex items-center gap-2 text-sm cursor-pointer">
                                <input
                                  type="radio"
                                  name={`unmatched_${match.product_id}`}
                                  value="skip"
                                  checked={
                                    unmatchedActions[match.product_id] === 'skip' ||
                                    (allUnmatched && !unmatchedActions[match.product_id])
                                  }
                                  disabled={saving || receiveIntent.isIntentLocked}
                                  onChange={() =>
                                    setUnmatchedActions((prev) => ({
                                      ...prev,
                                      [match.product_id]: 'skip',
                                    }))
                                  }
                                  className="accent-crx-green"
                                />
                                <span>{allUnmatched ? 'Skip this product entirely' : 'Skip the extra units (receive them on the PO page)'}</span>
                              </label>
                            </div>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </Card>

          {/* Action buttons */}
          {staleBalance && (
            <p role="alert" className="mb-3 text-sm text-red-700">
              {staleBalance} Go back to edit and match the products again.
            </p>
          )}
          {(() => {
            const hasUnresolvedVariance = matchResults.some(
              (m) => m.has_multiple_costs && m.allocations.length > 0 && !overrides[m.product_id],
            );
            // F6 fix: symmetric guard for partially-unmatched products
            const hasUnresolvedUnmatched = matchResults.some(
              (m) => m.allocations.length > 0 && skippedUnits(m) > 0 && !unmatchedActions[m.product_id],
            );
            const blocked = !receiveIntent.isIntentLocked && (hasUnresolvedVariance || hasUnresolvedUnmatched || matchResults.some(needsGood));
            const blockReason = hasUnresolvedVariance
              ? 'Pick a PO for each price-variance product before continuing.'
              : hasUnresolvedUnmatched
                ? 'Confirm skipping the extra units for each product before continuing.'
                : undefined;
            return (
              <div className="flex justify-between">
                <Button
                  variant="secondary"
                  onClick={() => setStep('add_items')}
                  disabled={saving || (receiveIntent.isIntentLocked && !receiveIntent.isForeignIntentLocked)}
                >
                  ← Back to Edit
                </Button>
                <Button
                  onClick={receiveWithPendingState}
                  disabled={receiveIntent.isForeignIntentLocked || receiveIntent.isRetryExpired || !!blockedRetry || !!staleBalance || saving || blocked}
                  icon={<PackageCheck className="w-4 h-4" />}
                  title={blockReason}
                >
                  {saving
                    ? 'Receiving...'
                    : receiveIntent.isIntentLocked
                      ? 'Retry Exact Receiving'
                      : 'Confirm & Receive'}
                </Button>
              </div>
            );
          })()}
        </>
      )}

      {/* ═══════════════════════════════════════════════════════════════
         STEP 3: SUCCESS
      ═══════════════════════════════════════════════════════════════ */}
      {step === 'success' && (
        <Card>
          <div className="text-center py-10">
            <CheckCircle2 className="w-16 h-16 mx-auto mb-4 text-crx-green" />
            <h2 className="text-xl font-semibold font-heading text-nav-dark mb-2">
              Shipment Received!
            </h2>
            <p className="text-sm text-secondary mb-8">
              Successfully received {receiveCount} item allocation{receiveCount !== 1 ? 's' : ''}.
              PO statuses and inventory have been updated.
            </p>
            <div className="flex items-center justify-center gap-4">
              <Button
                variant="secondary"
                icon={<Printer className="w-4 h-4" />}
                showChevron={false}
                onClick={() => {
                  // PDF was auto-downloaded on success; this is a re-print hint
                  toast('info', 'Receipt PDF was downloaded automatically after receiving');
                }}
              >
                Receipt Downloaded
              </Button>
              <Button
                icon={<RotateCcw className="w-4 h-4" />}
                showChevron={false}
                onClick={handleReset}
                disabled={receiveIntent.isIntentLocked}
              >
                Receive Another Shipment
              </Button>
            </div>
          </div>
        </Card>
      )}

      {/* ═══════════════════════════════════════════════════════════════
         PRODUCT SEARCH MODAL
      ═══════════════════════════════════════════════════════════════ */}
      {productSearchOpen && !matching && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl shadow-2xl w-full max-w-lg">
            <div className="p-5 border-b border-gray-100">
              <h3 className="text-lg font-semibold font-heading text-nav-dark">
                Select <span className="split-heading-accent">Product</span>
              </h3>
            </div>
            <div className="p-5">
              <input
                value={productQuery}
                onChange={(e) => setProductQuery(e.target.value)}
                className="w-full px-3 py-2.5 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green mb-3"
                placeholder="Search by name, SKU, or vendor..."
                // eslint-disable-next-line jsx-a11y/no-autofocus -- search input in just-opened picker; user expects to type immediately
                autoFocus
              />
              <div className="max-h-64 overflow-y-auto divide-y divide-gray-50">
                {filteredProducts.length === 0 ? (
                  <p className="text-sm text-secondary py-4 text-center">No products found</p>
                ) : (
                  filteredProducts.map((p) => (
                    <ProductSearchResultRow
                      key={p.id}
                      product={p}
                      onClick={() => assignProduct(productSearchOpen, p)}
                      trailing={p.vendor || null}
                    />
                  ))
                )}
              </div>
            </div>
            <div className="p-5 border-t border-gray-100 flex justify-end">
              <Button
                variant="secondary"
                onClick={() => {
                  setProductSearchOpen(null);
                  setProductQuery('');
                }}
              >
                Cancel
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
