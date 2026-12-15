import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Save } from 'lucide-react';
import Card, { CardHeader } from '../components/ui/Card';
import Button from '../components/ui/Button';
import Input from '../components/ui/Input';
import Skeleton from '../components/ui/Skeleton';
import UnsavedChangesModal from '../components/ui/UnsavedChangesModal';
import { useToast } from '../components/ui/Toast';
import { PURCHASE_ORDERS_CHANGED, usePurchaseOrderFeedback } from '../hooks/usePurchaseOrderFeedback';
import { useAuth } from '../contexts/AuthContext';
import { useIdempotencyKey } from '../hooks/useIdempotencyKey';
import { isDefinitiveRpcRejection } from '../lib/idempotency';
import {
  parsePurchaseOrderUnitCostDollars,
  purchaseOrderCentsToDollars,
  purchaseOrderLineTotalCents,
  purchaseOrderUnitCostCents,
} from '../lib/purchaseOrderMoney';
import { useUnsavedChanges } from '../hooks/useUnsavedChanges';
import { supabase, assertRpcResult } from '../lib/db';
import { runCriticalAction } from '../lib/criticalAction';
import type { POItemDraft, Product } from '../types';
import { Sentry } from '../lib/sentry';
import NewPurchaseOrderItems from '../components/purchase-orders/NewPurchaseOrderItems';
import NewPurchaseOrderProductPicker, { type PickerProduct } from '../components/purchase-orders/NewPurchaseOrderProductPicker';
import { PRODUCT_COLUMNS, withAdminCosts } from '../lib/costFields';
import { costForVendor, fetchPreferredVendorCost } from '../lib/poVendorSuggestion';
import { fetchAllRows, pageWithList } from '../lib/pagedRead';
import { purchaseOrderDraftIdentity, reviewPurchaseOrderCosts, validatePurchaseOrderItems } from '../lib/purchaseOrderDraft';

let keyCounter = 0;
const nextKey = () => `poi_${++keyCounter}`;

type PurchaseOrderEntryLocation = { key: string; pathname: string; search: string; browserEntry: string };

// The browser may already be at a different entry with the same URL before React catches up.
function browserEntry() {
  return JSON.stringify([window.location.href, window.history.state?.key, window.history.state?.idx]);
}

function earlierDraft(id: string | null, number: string | null) {
  return id && number ? { id, number, status: 'unchanged' as const } : null;
}

function verifySubmission(receipt: { po_id: string; status: string }, poId: string) {
  if (receipt.po_id !== poId || receipt.status !== 'submitted') {
    throw new Error('Submission did not confirm this purchase order.');
  }
}

function isDefinitiveNewWriteRejection(error: unknown, retryingUncertainWrite: boolean) {
  return !retryingUncertainWrite && isDefinitiveRpcRejection(error);
}

export default function NewPurchaseOrderRoute() {
  const { profile } = useAuth();
  // A fresh history entry for this route must not discard the form while a
  // create/submit response is unresolved. Keep the user boundary so a switched
  // account still receives a clean form.
  return <NewPurchaseOrder key={profile?.id || 'profile-loading'} />;
}

// A new mount (or account) gets a clean form; unsaved edits are still guarded before navigation.
function NewPurchaseOrder() {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const activeLocationKey = useRef(location.key);
  const locationGeneration = useRef(0);
  useLayoutEffect(() => {
    if (activeLocationKey.current !== location.key) locationGeneration.current++;
    activeLocationKey.current = location.key;
  }, [location.key]);
  const { profile } = useAuth();
  const { toast: toastLocal } = useToast();
  const { isCurrentAtLocation, isCurrentAtPath, notify } = usePurchaseOrderFeedback(profile?.id);
  // Purchase cost is admin-only (Mason, 2026-10-18 and 2026-10-20, Option B): reps create the purchase
  // order without unit cost; the server gives a rep line the catalog cost and flags it for an admin.
  const isAdmin = profile?.role === 'admin';

  const [vendor, setVendor] = useState('');
  // Read when an async cost lookup returns, so it checks the vendor on the form then.
  const vendorRef = useRef(vendor);
  useEffect(() => { vendorRef.current = vendor; }, [vendor]);
  const [expectedDate, setExpectedDate] = useState('');
  const [notes, setNotes] = useState('');
  const [items, setItems] = useState<POItemDraft[]>([
    { key: nextKey(), product_id: '', quantity_ordered: '', unit_cost: '', unit_size: '' },
  ]);
  const [products, setProducts] = useState<PickerProduct[]>([]);
  const [vendors, setVendors] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [writeRole, setWriteRole] = useState(profile?.role);
  const [retryRefused, setRetryRefused] = useState(false);
  const [writeUncertain, setWriteUncertain] = useState(false);
  const [uncertainAction, setUncertainAction] = useState<'draft' | 'submitted' | null>(null);
  const [savedOrderNotice, setSavedOrderNotice] = useState<{
    id: string;
    number: string;
    status: 'draft' | 'submitted' | 'unchanged';
  } | null>(null);
  const roleChanged = (saving || writeUncertain) && profile?.role !== writeRole;
  const retryBlocked = roleChanged || retryRefused;
  const fieldsRef = useRef<HTMLFieldSetElement>(null);
  const saveInProgress = useRef<Promise<unknown> | null>(null);
  const pendingWrite = useRef(false);
  const uncertainWriteLocation = useRef<PurchaseOrderEntryLocation | null>(null);
  const [savedPoId, setSavedPoId] = useState<string | null>(null);
  const [savedPoNumber, setSavedPoNumber] = useState<string | null>(null);
  const [productSearchOpen, setProductSearchOpen] = useState<string | null>(null);
  const [productsLoading, setProductsLoading] = useState(true);
  // A failed catalog load blocks save and submit and offers Retry; the draft on screen is kept.
  const [productsLoadFailed, setProductsLoadFailed] = useState(false);

  // Track dirty state for unsaved changes warning
  // Set by the user's own edits. The catalog load, a ?product= pre-fill and cost suggestions
  // rewrite the lines too: unsaved work only once a draft exists, since submit re-saves on isDirty.
  const [isDirty, setIsDirty] = useState(false);
  const savedPoIdRef = useRef<string | null>(null);
  // Lets the navigate() right after a successful save past the prompt (see useUnsavedChanges).
  const skipUnsavedPromptRef = useRef(false);
  const blocker = useUnsavedChanges(isDirty, skipUnsavedPromptRef);
  const { getKey: getSaveKey, resetKey: resetSaveKey } = useIdempotencyKey('save_purchase_order', profile?.id || '');
  const { getKey: getSubmitKey, resetKey: resetSubmitKey } = useIdempotencyKey('submit_purchase_order', profile?.id || '');

  const poIntentHash = purchaseOrderDraftIdentity(vendor, expectedDate, notes, savedPoId, items);
  useEffect(() => {
    if (pendingWrite.current) return;
    resetSaveKey();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [poIntentHash]);

  // Only the newest load installs products: the load re-runs when the role resolves, so an older
  // (cost-less) load must not overwrite an admin's costed list (same guard as BulkPOImport).
  const productLoadSeqRef = useRef(0);
  const fetchProducts = useCallback(async () => {
    const seq = ++productLoadSeqRef.current;
    // Goal 4: the catalog is read whole, page by page; one request would stop silently at the row cap.
    const { data, error } = await fetchAllRows((from, to) => pageWithList(supabase
      .from('products')
      .select(`${PRODUCT_COLUMNS}, product_family:product_families(name)`, { count: 'exact' })
      .eq('is_active', true)
      .order('product_name')
      .order('id')
      .range(from, to)));
    let prods: PickerProduct[] = [];
    let loadError: unknown = error;
    if (!error) {
      try {
        prods = await withAdminCosts('products', (data || []) as unknown as PickerProduct[], isAdmin);
      } catch (costErr) {
        loadError = costErr;
      }
    }
    // A promotion can finish loading during a rep save. Only a settled write
    // can accept new cost suggestions. A refused save still needs those costs.
    if (isAdmin && pendingWrite.current) await saveInProgress.current;
    if (seq !== productLoadSeqRef.current) return;
    if (loadError) {
      Sentry.captureException(loadError, { tags: { source: 'fetch', action: 'load_purchase_order_products' } });
      toastLocal('error', 'Failed to load Products. Retry before creating this purchase order.');
      // Never a short or earlier list.
      setProducts([]);
      setProductsLoadFailed(true);
      setProductsLoading(false);
      return;
    }
    setProducts(prods);
    setProductsLoadFailed(false);
    if (isAdmin && !pendingWrite.current) {
      // A promoted session: lines picked while cost was hidden take the costed catalog's cost now.
      const byId = new Map(prods.map((p) => [p.id, p]));
      setItems((prev) => prev.map((i) => {
        const prod = i.product_id && !i.costFromAdmin ? byId.get(i.product_id) : undefined;
        return prod ? { ...i, unit_cost: String(prod.current_cost || ''), costFromAdmin: true } : i;
      }));
      if (savedPoIdRef.current) setIsDirty(true);
    }
    const uniqueVendors = [...new Set(prods.map((p) => p.vendor).filter(Boolean))] as string[];
    setVendors(uniqueVendors.sort());
    setProductsLoading(false);
  // The catalog loader is intentionally stable for the initial page fetch (and the role).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin]);

  useEffect(() => {
    fetchProducts();
  }, [fetchProducts]);

  // An admin's line starts at the preferred vendor's newest cost while the PO is for that vendor.
  // Skipped once the line changed product or cost meanwhile.
  const suggestPreferredVendorCost = useCallback(async (itemKey: string, product: Product) => {
    const requestedAtLocation = activeLocationKey.current;
    const requestedAtGeneration = locationGeneration.current;
    const catalog = product.current_cost || 0;
    const suggestion = await fetchPreferredVendorCost(product.id);
    if (!suggestion || activeLocationKey.current !== requestedAtLocation
      || locationGeneration.current !== requestedAtGeneration) return;
    // Applying a new cost while the saved snapshot is in flight can leave it marked clean.
    await saveInProgress.current;
    // A lost reply must retry the reviewed costs, even if a suggestion arrived while saving.
    if (pendingWrite.current) return;
    const unitCost = costForVendor(suggestion, vendorRef.current, catalog); // the vendor on the form now, not at selection
    setItems((prev) => prev.map((i) => (i.key === itemKey && i.product_id === product.id && !i.costEdited && Number(i.unit_cost) === catalog
      ? { ...i, suggestion, unit_cost: String(unitCost || ''), ...(unitCost !== catalog ? { costFromAdmin: true } : {}) } : i)));
    if (savedPoIdRef.current) setIsDirty(true);
  }, []);

  // Reorder deep-link: pre-fill the first line from ?product=<id> once products load.
  const preselectProductId = searchParams.get('product') || '';
  const preselectApplied = useRef(false);
  const preselectTargetKey = useRef<string | null>(null);
  const resetForNewEntry = useCallback(() => {
    vendorRef.current = '';
    setVendor('');
    setExpectedDate('');
    setNotes('');
    const newLineKey = nextKey();
    setItems([{ key: newLineKey, product_id: '', quantity_ordered: '', unit_cost: '', unit_size: '' }]);
    setSavedPoId(null);
    savedPoIdRef.current = null;
    setSavedPoNumber(null);
    setIsDirty(false);
    skipUnsavedPromptRef.current = false;
    setProductSearchOpen(null);
    // The router can finish a new entry after the reply. Keep its recovery link until dismissed.
    preselectApplied.current = false;
    preselectTargetKey.current = newLineKey;
    uncertainWriteLocation.current = null;
    resetSaveKey();
    resetSubmitKey();
  }, [resetSaveKey, resetSubmitKey]);
  const locationKeyRef = useRef(location.key);
  useEffect(() => {
    if (locationKeyRef.current === location.key) return;
    locationKeyRef.current = location.key;
    // A repeated New PO entry normally starts a fresh form. While a write is
    // unresolved, retain its original values and retry key until confirmed.
    if (saveInProgress.current || pendingWrite.current) return;
    resetForNewEntry();
  }, [location.key, resetForNewEntry]);
  const firstItemKey = items[0]?.key ?? '';
  useEffect(() => {
    // The location reset effect runs first. Wait for its new line key before
    // assigning a reorder product or starting its vendor cost lookup.
    if (preselectTargetKey.current && firstItemKey !== preselectTargetKey.current) return;
    if (preselectTargetKey.current === firstItemKey) preselectTargetKey.current = null;
    if (preselectApplied.current || !preselectProductId || products.length === 0
      || saveInProgress.current || pendingWrite.current) return;
    const prod = products.find((p) => p.id === preselectProductId);
    if (!prod) return;
    preselectApplied.current = true;
    setItems((prev) => prev.map((i, idx) => (idx === 0
      ? { ...i, product_id: prod.id, unit_cost: String(prod.current_cost || ''), unit_size: prod.inventory_unit?.trim() || prod.unit_size || '', costFromAdmin: isAdmin } : i)));
    if (prod.vendor && !vendorRef.current) setVendor(vendorRef.current = prod.vendor);
    if (isAdmin) void suggestPreferredVendorCost(firstItemKey, prod);
  }, [products, preselectProductId, isAdmin, firstItemKey, suggestPreferredVendorCost, writeUncertain, saving]);

  // A user edit to the lines: unsaved work.
  const editItems: typeof setItems = (update) => { setIsDirty(true); setItems(update); };

  const addItem = () => {
    editItems((prev) => [
      ...prev,
      { key: nextKey(), product_id: '', quantity_ordered: '', unit_cost: '', unit_size: '' },
    ]);
  };

  const removeItem = (key: string) => {
    editItems((prev) => prev.filter((i) => i.key !== key));
  };

  const updateItem = (key: string, field: keyof POItemDraft, value: string | number) => {
    editItems((prev) =>
      prev.map((i) => (i.key === key
        ? { ...i, [field]: value, ...(field === 'unit_cost' ? { costFromAdmin: isAdmin, costEdited: true } : {}) }
        : i))
    );
  };

  const assignProduct = (itemKey: string, product: Product) => {
    editItems((prev) =>
      prev.map((i) =>
        i.key === itemKey
          ? {
              ...i,
              product_id: product.id,
              unit_cost: String(product.current_cost || ''),
              unit_size: product.inventory_unit?.trim() || product.unit_size || '',
              costFromAdmin: isAdmin,
              costEdited: false, suggestion: undefined,
            }
          : i
      )
    );
    // The product's vendor is its preferred vendor (WP-PM-15b): suggest it when none is entered yet.
    if (product.vendor && !vendorRef.current) setVendor(vendorRef.current = product.vendor);
    setProductSearchOpen(null);
    if (isAdmin) void suggestPreferredVendorCost(itemKey, product);
  };

  const changeVendor = (next: string) => {
    setVendor(next);
    editItems((prev) => prev.map((i) => (i.suggestion && !i.costEdited ? { ...i,
      unit_cost: String(costForVendor(i.suggestion, next, products.find((p) => p.id === i.product_id)?.current_cost || 0) || '') } : i)));
  };

  const totalCostCents = items.reduce(
    (sum, i) => sum + purchaseOrderLineTotalCents(Number(i.quantity_ordered), parsePurchaseOrderUnitCostDollars(i.unit_cost) ?? 0),
    0,
  );
  const totalCost = purchaseOrderCentsToDollars(totalCostCents);

  const handleSave = async (submitStatus: 'draft' | 'submitted') => {
    if (saveInProgress.current || retryBlocked) return;
    setProductSearchOpen(null);
    if (productsLoadFailed) {
      toastLocal('error', 'Products could not be loaded. Use Retry before saving this purchase order.');
      return;
    }
    if (!vendor.trim()) {
      toastLocal('error', 'Please enter a vendor name');
      return;
    }
    const validation = validatePurchaseOrderItems(items, products, fieldsRef.current?.querySelectorAll('input[type="number"]'));
    if ('error' in validation) {
      toastLocal('error', validation.error);
      return;
    }
    const { validItems } = validation;
    if (validItems.length === 0) {
      toastLocal('error', 'Add at least one item with a product and quantity');
      return;
    }

    const costs = isAdmin ? reviewPurchaseOrderCosts(validItems, items, products) : {};
    if (costs.error) {
      toastLocal('error', costs.error);
      return;
    }
    if (costs.warning) toastLocal('warning', costs.warning);

    if (!profile) {
      toastLocal('error', 'Please wait for profile to load');
      return;
    }

    let confirmedDraft = savedPoNumber;
    let draftForFailure: typeof savedOrderNotice = earlierDraft(savedPoId, savedPoNumber);
    let retryingUncertainWrite = pendingWrite.current;
    const startedLocation = uncertainWriteLocation.current ?? {
      key: location.key,
      pathname: location.pathname,
      search: location.search,
      browserEntry: browserEntry(),
    };
    setWriteRole(profile.role);
    uncertainWriteLocation.current = startedLocation;
    const isAtStartedLocation = () => browserEntry() === startedLocation.browserEntry
      && activeLocationKey.current === startedLocation.key
      && isCurrentAtLocation(startedLocation.pathname, startedLocation.search);
    let savedOrderForNewEntry: { id: string; number: string; status: 'draft' | 'submitted' } | null = null;
    let submitAttempted = false;
    let submitRefused = false;
    let draftRefused = false;

    const handleRejection = (error: unknown) => {
      const refused = isDefinitiveNewWriteRejection(error, retryingUncertainWrite);
      pendingWrite.current = !refused;
      setWriteUncertain(!refused);
      setUncertainAction(refused ? null : submitStatus);
      if (refused) uncertainWriteLocation.current = null;
      // A refused retry cannot establish whether the original write committed.
      if (retryingUncertainWrite && isDefinitiveRpcRejection(error)) setRetryRefused(true);
      return refused;
    };
    const write = runCriticalAction({
      action: async () => {
        let poId = savedPoId;
        const isFirstSave = !poId;

        // Only generate a PO number on first save
        let poNumber = savedPoNumber;
        // A retry after the draft was saved but submit's response was uncertain
        // must replay submit directly. Re-saving could try to downgrade an
        // already-submitted PO back to draft.
        const shouldSaveDraft = submitStatus === 'draft' || !poId || isDirty;

        if (shouldSaveDraft) {
          const idemKey = getSaveKey();

          const poPayload = {
            // New PO numbers are allocated atomically by save_purchase_order.
            // Existing edits keep the number already returned by the server.
            po_number: poNumber,
            vendor: vendor.trim(),
            status: 'draft',
            submitted_date: null,
            expected_delivery_date: expectedDate || null,
            notes: notes || null,
          };

          const itemsPayload = validItems.map((i) => {
            const line = {
              product_id: i.product_id,
              product_name: products.find((p) => p.id === i.product_id)?.product_name || null,
              quantity_ordered: Number(i.quantity_ordered),
              unit_size: i.unit_size || null,
              quantity_received: 0,
            };
            // A non-admin sends no cost; save_purchase_order ignores one anyway.
            if (!isAdmin) return line;
            const unitCostCents = purchaseOrderUnitCostCents(Number(i.unit_cost));
            return {
              ...line,
              unit_cost: purchaseOrderCentsToDollars(unitCostCents),
              unit_cost_cents: unitCostCents,
            };
          });

          pendingWrite.current = true;
          setWriteUncertain(false);
          const { data, error } = await supabase.rpc('save_purchase_order', {
            // Postgres uses NULL to select the create path; generated RPC types
            // cannot express nullability for a uuid parameter without a default.
            p_po_id: poId as string,
            p_po_payload: poPayload,
            p_items: itemsPayload,
            p_performed_by: profile.id,
            p_idempotency_key: idemKey,
          });

          if (error) {
            draftRefused = handleRejection(error);
            throw error;
          }

          const result = assertRpcResult<{ po_id: string; po_number?: string }>(data, 'save_purchase_order');
          poId = result.po_id;
          if (!poId) throw new Error('Purchase order save did not return an ID');
          if (!result.po_number) throw new Error('Purchase order save did not return its allocated number');
          poNumber = result.po_number;
          confirmedDraft = poNumber;
          // Recovering the draft settles its retry. Submission is a separate first attempt.
          retryingUncertainWrite = false;
          draftForFailure = { id: poId, number: poNumber, status: 'draft' };
          pendingWrite.current = false;
          setWriteUncertain(false);
          setUncertainAction(null);
          resetSaveKey();

          if (isFirstSave) {
            setSavedPoId(savedPoIdRef.current = poId);
            setSavedPoNumber(result.po_number);
          }

          // The form now matches the durable draft. If submit fails, the user
          // can retry without recreating or unnecessarily resaving the PO.
          setIsDirty(false);
        }

        if (!poId) throw new Error('Purchase order ID is unavailable');

        if (submitStatus === 'submitted') {
          const submitKey = getSubmitKey();
          submitAttempted = true;
          pendingWrite.current = true;
          setWriteUncertain(false);
          const { data: submitData, error: submitError } = await supabase.rpc('submit_purchase_order', {
            p_po_id: poId,
            p_performed_by: profile.id,
            p_idempotency_key: submitKey,
          });
          if (submitError) {
            submitRefused = handleRejection(submitError);
            throw submitError;
          }
          const receipt = assertRpcResult<{ po_id: string; status: string }>(submitData, 'submit_purchase_order');
          verifySubmission(receipt, poId);
          pendingWrite.current = false;
          setWriteUncertain(false);
          setUncertainAction(null);
          resetSubmitKey();
        }

        setIsDirty(false);
        if (isAtStartedLocation()) {
          skipUnsavedPromptRef.current = true;
          navigate(`/purchase-orders/${poId}`, { replace: true });
        } else if (isCurrentAtPath(startedLocation.pathname)) {
          savedOrderForNewEntry = {
            id: poId,
            number: poNumber || confirmedDraft || 'Purchase order',
            status: submitStatus,
          };
        }

        uncertainWriteLocation.current = null;
        return { poNumber, isFirstSave };
      },
      toast: (kind, message) => {
        if (kind === 'error' && pendingWrite.current) {
          setWriteUncertain(true);
          setUncertainAction(submitStatus);
        }
        const order = confirmedDraft || 'Purchase order';
        if (kind === 'error' && confirmedDraft && submitStatus === 'submitted') {
          const outcome = !submitAttempted
            ? (draftRefused ? 'The draft update was refused. No submission was sent.' : 'The draft update was not confirmed. No submission was sent.')
            : submitRefused
              ? 'Submission was refused. Check the saved order.'
              : 'The submission result was not confirmed; it may already be submitted. Check the order status before retrying.';
          const refusal = submitRefused || draftRefused ? outcome : undefined;
          notify('error', refusal && !isAtStartedLocation() ? refusal : `${order}. ${outcome} ${message}`, refusal);
        } else {
          const refusal = draftRefused
            ? confirmedDraft ? 'The draft update was refused.' : 'The draft was refused. No order was created.'
            : undefined;
          notify(kind, refusal && !isAtStartedLocation() ? refusal : message, refusal);
        }
      },
      successMessage: submitStatus === 'submitted'
        ? 'Purchase order submitted'
        : !savedPoId ? 'Draft created' : 'Draft saved',
      setLoading: setSaving,
      sentryTag: 'save_purchase_order',
    });
    saveInProgress.current = write;
    const result = await write.finally(() => {
      saveInProgress.current = null;
      window.dispatchEvent(new Event(PURCHASE_ORDERS_CHANGED));
    });
    // Only replace this form if the user requested another reorder while waiting.
    if (pendingWrite.current || isAtStartedLocation() || !isCurrentAtPath(startedLocation.pathname)) return;
    resetForNewEntry();
    setSavedOrderNotice(result === undefined ? draftForFailure : savedOrderForNewEntry);
  };

  if (productsLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-48 w-full rounded-xl" />
        <Skeleton className="h-64 w-full rounded-xl" />
        <Skeleton className="h-10 w-48 ml-auto" />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <button
        onClick={() => navigate('/purchase-orders')}
        className="flex items-center gap-2 text-sm text-secondary hover:text-nav-dark transition-colors"
      >
        <ArrowLeft className="w-4 h-4" />
        Back to Purchase Orders
      </button>

      {/* Locked while a new record saves: an edit typed then would be neither saved nor warned about. */}
      {writeUncertain && (
        <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950">
          We could not confirm this purchase order update. Its details are locked.{' '}
          {roleChanged ? 'Your role changed. Ask an admin to check the order before continuing.'
            : retryRefused ? 'The retry was refused. Ask an admin to check the original order before correcting it.'
            : 'Retry the same action with the original details before starting another purchase order.'}
          {retryBlocked && (
            <a className="ml-2 underline" href={savedPoId ? `/purchase-orders/${savedPoId}` : '/purchase-orders'}
              onClick={(event) => { event.preventDefault(); navigate(event.currentTarget.pathname); }}>
              {savedPoId ? 'Check order status' : 'Check order list'}
            </a>
          )}
        </div>
      )}
      {savedOrderNotice && (
        <div role="status" className="flex items-center justify-between gap-3 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-950">
          <span>
            {savedOrderNotice.status === 'unchanged'
              ? `Changes to ${savedOrderNotice.number} were refused. Check the existing draft.`
              : `${savedOrderNotice.number} was ${savedOrderNotice.status === 'submitted' ? 'submitted' : 'saved as a draft'} while you opened another reorder.`}
            {' '}<a
              className="font-medium underline"
              href={`/purchase-orders/${savedOrderNotice.id}`}
              onClick={(event) => {
                event.preventDefault();
                navigate(`/purchase-orders/${savedOrderNotice.id}`);
              }}
            >View this order</a>
          </span>
          <button type="button" className="shrink-0 underline" onClick={() => setSavedOrderNotice(null)}>Dismiss</button>
        </div>
      )}
      {productsLoadFailed && (
        <p role="alert" className="px-4 pt-3 text-sm text-red-600">
          Products could not be loaded. This purchase order cannot be saved until they load.
          <button type="button" onClick={() => { setProductsLoading(true); void fetchProducts(); }}
            className="ml-2 font-medium text-red-700 underline hover:text-red-800">
            Retry
          </button>
        </p>
      )}
      <fieldset ref={fieldsRef} disabled={saving || writeUncertain} className="min-w-0 space-y-4">
      <Card>
        <CardHeader title="New Purchase" accent="Order" />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mt-4">
          <div>
            <label htmlFor="new-po-vendor" className="block text-sm font-medium text-secondary mb-1">Vendor</label>
            <div className="relative">
              <input
                type="text"
                id="new-po-vendor"
                aria-describedby="new-po-vendor-help"
                value={vendor}
                onChange={(e) => changeVendor(e.target.value)}
                list="vendor-list"
                placeholder="Enter or select vendor..."
                className="w-full px-3 py-2 text-sm text-nav-dark bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
              />
              <datalist id="vendor-list">
                {vendors.map((v) => (
                  <option key={v} value={v} />
                ))}
              </datalist>
            </div>
            <p id="new-po-vendor-help" className="mt-1 text-xs text-secondary">Suggestions come from products. To link a bill, use the vendor name shown on the Vendors page.</p>
          </div>
          <Input
            label="Expected Delivery Date"
            type="date"
            value={expectedDate}
            onChange={(e) => { setIsDirty(true); setExpectedDate(e.target.value); }}
          />
        </div>
        <div className="mt-4">
          <Input
            label="Notes printed on the PO (optional)"
            value={notes}
            onChange={(e) => { setIsDirty(true); setNotes(e.target.value); }}
            placeholder="Notes for the supplier..."
          />
        </div>
      </Card>

      <NewPurchaseOrderItems
        items={items}
        products={products}
        isAdmin={isAdmin && !roleChanged}
        totalCost={totalCost}
        addItem={addItem}
        removeItem={removeItem}
        updateItem={updateItem}
        selectProduct={setProductSearchOpen}
      />
      </fieldset>

      <div className="flex justify-end gap-3">
        <Button variant="secondary" onClick={() => navigate('/purchase-orders')}>
          Cancel
        </Button>
        <Button
          variant="secondary"
          icon={<Save className="w-4 h-4" />}
          showChevron={false}
          onClick={() => handleSave('draft')}
          disabled={saving || retryBlocked || productsLoadFailed || (writeUncertain && uncertainAction !== 'draft')}
        >
          {savedPoId ? 'Save Draft' : 'Save as Draft'}
        </Button>
        <Button
          onClick={() => handleSave('submitted')}
          disabled={saving || retryBlocked || productsLoadFailed || (writeUncertain && uncertainAction !== 'submitted')}
        >
          {saving ? 'Saving...' : 'Submit PO'}
        </Button>
      </div>

      {productSearchOpen && !saving && !writeUncertain && (
        <NewPurchaseOrderProductPicker
          open={blocker.state !== 'blocked'}
          products={products}
          isAdmin={isAdmin}
          productsLoadFailed={productsLoadFailed}
          onSelect={(product) => assignProduct(productSearchOpen, product)}
          onClose={() => setProductSearchOpen(null)}
        />
      )}

      <UnsavedChangesModal
        open={blocker.state === 'blocked'}
        onStay={() => blocker.reset?.()}
        onLeave={() => blocker.proceed?.()}
      />
    </div>
  );
}
