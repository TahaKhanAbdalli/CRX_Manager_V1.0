import { useEffect, useState, useCallback, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  Plus,
  Trash2,
  Search,
  RotateCcw,
  AlertTriangle,
  X,
  PackageOpen,
} from 'lucide-react';
import Card, { CardHeader } from '../components/ui/Card';
import Button from '../components/ui/Button';
import Input from '../components/ui/Input';
import Modal from '../components/ui/Modal';
import { useToast } from '../components/ui/Toast';
import { useAuth } from '../contexts/AuthContext';
import { useBelowCostApproval } from '../contexts/BelowCostApprovalContext';
import { supabase, assertRpcResult } from '../lib/db';
import SalesRepField from '../components/orders/SalesRepField';
import { useActiveSalesReps, useOrderSalesRep } from '../lib/orderSalesRep';
import { createBelowCostReasonMemo, isBelowCostApprovalHandledError, withBelowCostReason } from '../lib/belowCostApproval';
import { sanitizeError } from '../lib/errorSanitizer';
import { Sentry } from '../lib/sentry';
import {
  UNCERTAIN_MUTATION_INTENT_CONFLICT,
  UNCERTAIN_MUTATION_RETRY_EXPIRED,
  useUncertainMutationIntent,
} from '../hooks/useUncertainMutationIntent';
import { useLatestRef } from '../hooks/useLatestRef';
import ClearExpiredIntentButton from '../components/ClearExpiredIntentButton';
import { getCommittedOrderIdFromMismatch, isDefinitiveRpcRejection } from '../lib/idempotency';
import {
  buildDirectArgs,
  buildRushArgs,
  findFinishedOrder,
  isNewOrderRequest,
  markDraftFinished,
  markEffectsRan,
  effectsRanFor,
  newOrderFormSignature,
  readStoredDraftId,
  readStoredDraftSignature,
  rekeyStoredDraft,
  sentAtNow,
  withCreateLock,
  type NewOrderRequest,
  type OrderFormFields,
} from '../lib/newOrderIntent';
import { useFormDraft } from '../hooks/useFormDraft';
import { useCreditLimitCheck } from '../hooks/useGuardrails';
import GuardrailBanner from '../components/ui/GuardrailBanner';
import OrderCreateBar from '../components/orders/OrderCreateBar';
import { useIsPhone } from '../hooks/useIsPhone';
import { warnIfSavedDirectOrderOverCreditLimit } from '../lib/creditLimit';
import { sendOrderConfirmedEmail } from '../lib/orderConfirmedEmail';
import { checkRUPCompliance } from '../lib/rupCompliance';
import { logActivity } from '../lib/activityLogger';
import { trackBusinessEvent } from '../lib/metrics';
import { localToday } from '../lib/dateUtils';
import CustomerSearchPicker, { CUSTOMER_SEARCH_SELECT, type CustomerSearchResult } from '../components/customers/CustomerSearchPicker';
import { fetchAllRows } from '../lib/pagedRead';
import { fetchOpenBookings, type OpenBooking } from '../lib/openBookings';
import { validateInventoryPositionShape } from '../lib/inventoryPositionValidator';
import { exactRound2, getQuoteTierPrice, isTierPriceMissing, pricedLine } from '../lib/quoteCalc';
import { inventoryPositionByProduct } from '../lib/inventoryPositionLookup';
import { CostAgeDot } from '../components/products/CostAgeDot';
import { ProductOptionDetails } from '../components/products/ProductOptionPresentation';
import { PRODUCT_COLUMNS, withAdminCosts } from '../lib/costFields';
import type { Product, Customer, InventoryPositionRow } from '../types';
import { toSentryError } from '../lib/sentryError';

// The order prices from the chosen customer's tier, so the picker reads it with the row.
const ORDER_CUSTOMER_SELECT = `${CUSTOMER_SEARCH_SELECT}, assigned_tier, assigned_sales_rep`;
type OrderCustomer = CustomerSearchResult & Pick<Customer, 'assigned_tier' | 'assigned_sales_rep'>;

interface LocalItem {
  _key: string;
  product_id: string;
  product_name: string;
  quantity: number;
  price_per_unit: number;
  price_override: number | null;
  unit_cost: number;
  unit_size: string | null;
  notes: string | null;
  profit: number;
  net_margin: number;
  total_price: number;
}

let keyCounter = 0;
function nextKey() {
  return `_k${++keyCounter}`;
}

function makeEmptyItem(): LocalItem {
  return {
    _key: nextKey(),
    product_id: '',
    product_name: '',
    quantity: 0,
    price_per_unit: 0,
    price_override: null,
    unit_cost: 0,
    unit_size: null,
    notes: null,
    profit: 0,
    net_margin: 0,
    total_price: 0,
  };
}

type CreatedOrder = { order_id: string; order_number?: string; warnings?: string[]; notice_marker_failed?: boolean };

export default function NewOrder() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { toast } = useToast();
  const { profile } = useAuth();
  const { runWithBelowCostApproval } = useBelowCostApproval();
  // One saved request per create RPC, in this browser (#2826). The retry key is minted from the RPC's own name (the server's
  // stuck-request clear looks the receipt up by it) and belongs to the draft, never to the editable form.
  const directIntent = useUncertainMutationIntent<NewOrderRequest>({
    operation: 'create_direct_order',
    userId: profile?.id || '',
    surface: 'new-order',
    getIntentIdentity: (intent) => intent.draftId,
  });
  const rushIntent = useUncertainMutationIntent<NewOrderRequest>({
    operation: 'create_rush_order',
    userId: profile?.id || '',
    surface: 'new-order',
    getIntentIdentity: (intent) => intent.draftId,
  });
  const { warning: creditWarning, check: checkCreditLimit, dismiss: dismissCreditWarning } = useCreditLimitCheck();

  // Customers this page knows by id: the draft's and the link's customer (read at load) plus each
  // customer picked. The picker searches the database, so no full customer list is loaded.
  const [customers, setCustomers] = useState<OrderCustomer[]>([]);
  // Set when the draft's or the link's customer could not be read: that customer is not selected,
  // and nothing is priced or saved from it.
  const [customerLoadError, setCustomerLoadError] = useState<string | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  // Set when the product list (or an admin's product costs) failed to load: the list is empty and
  // adding lines and saving are blocked, so nothing is priced from a missing or partial list.
  const [productsLoadFailed, setProductsLoadFailed] = useState(false);
  // True while the newest catalog read is in flight: a role-change reload replaces the list, and
  // an older one on screen must not be priced from meanwhile (Luna, #1017).
  const [productsLoading, setProductsLoading] = useState(true);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const customerIdParam = searchParams.get('customer_id') || '';
  const customerParamApplied = useRef(false);
  const [customerId, setCustomerId] = useState('');
  const [orderName, setOrderName] = useState('');
  const [orderDate, setOrderDate] = useState(localToday());
  const [requestedDeliveryDate, setRequestedDeliveryDate] = useState('');
  const [customerPoNumber, setCustomerPoNumber] = useState('');
  const [notes, setNotes] = useState('');
  const [items, setItems] = useState<LocalItem[]>([makeEmptyItem()]);
  // Ship-now/price-later (#2): when on, submit via create_rush_order (unpriced).
  const [priceLater, setPriceLater] = useState(false);
  // DORMANT (Mason 2026-06-13: field-staff rush ordering deferred — routes +
  // create_rush_order are admin/sales only). These guards stay as forward-prep for
  // the future field-staff feature; isFieldStaff is currently always false here, so
  // admin/sales see the full pricing UI unchanged. When the feature is built (with
  // scoped RLS on orders/order_items + PAGE_PERMISSIONS), re-open the routes and
  // these guards already hide all cost/profit/margin from field staff.
  const isFieldStaff = profile?.role === 'driver' || profile?.role === 'applicator';
  const isPhone = useIsPhone();
  // Cost is admin-only (Mason, 2026-10-15).
  const isAdmin = profile?.role === 'admin';
  // Office (M8) enters priced orders only; a rush order is priced later by an admin or rep.
  const canPriceLater = profile?.role !== 'office';
  // Week 4 item 5: the sale's rep, saved with the sale by the create (20270416020000). A sales rep's sale is theirs (the
  // database records it); an admin or Office picks one, filled from the customer's rep (M8 Q5).
  const picksRep = isAdmin || profile?.role === 'office';
  const { reps: salesReps, load: salesRepsLoad, retry: retrySalesReps } = useActiveSalesReps(picksRep);
  const salesRep = useOrderSalesRep(salesReps);
  const repFilledForRef = useRef('');
  // The same key as state, so a Create pressed on a render before the fill has run can tell (Sol HIGH 2, 4 Dec).
  const [repFilledFor, setRepFilledFor] = useState('');
  useEffect(() => {
    if (isFieldStaff) setPriceLater(true);
  }, [isFieldStaff]);
  // A restored draft or a role change never leaves Office in rush mode with the toggle hidden.
  useEffect(() => {
    if (!canPriceLater && priceLater) setPriceLater(false);
  }, [canPriceLater, priceLater]);
  // B1 (deep-dive H1): RUP point-of-sale warning — same pattern as QuoteBuilder
  const [rupWarnings, setRupWarnings] = useState<string[]>([]);

  // The below-cost reason approved under each retry key is sent again on a retry under that key:
  // without it the retry no longer matches the committed request, the replay is refused, and a
  // later resubmit could duplicate the order (Codex, PR #951). Keys live only while this page is
  // mounted; after a reload an approved but unconfirmed create asks for the approval again.
  const [belowCostReasonFor] = useState(createBelowCostReasonMemo);

  // Draft persistence: auto-saves form to sessionStorage so data survives
  // a PWA reload when the user switches away on mobile (e.g. to the calculator).
  // Codex round-7 P2: include priceLater so a reload doesn't silently downgrade a
  // rush (price-later) order back to a normal priced order on submit.
  // The rep pick is part of the draft, so a reload keeps a hand pick or an explicit "No sales rep" (Sol MED).
  // draftId is the sale's identity (#2826): every Create press on a form carrying it is a retry of the same sale.
  const [draftId, setDraftId] = useState(() => crypto.randomUUID());
  const draftState = { draftId, customerId, orderName, orderDate, requestedDeliveryDate, customerPoNumber, notes, items, priceLater, salesRepId: salesRep.repId, salesRepFilled: salesRep.filledId, salesRepFor: salesRep.filledFor };
  const liveFormRef = useLatestRef(draftState);
  // A tab never writes over a different sale's draft that another tab saved (Sol r3): it saves only into an empty slot or its own.
  const storedSlotId = readStoredDraftId();
  const ownsDraftSlot = storedSlotId === null || storedSlotId === draftId;
  const { draft, clearDraft, flushNow: flushDraftNow, flushLatest: flushLatestDraft } = useFormDraft<typeof draftState>('new-order', ownsDraftSlot ? draftState : undefined);

  // Restore draft on mount (runs once after loading completes)
  const [draftRestored, setDraftRestored] = useState(false);
  const unloadedDraftCustomerRef = useRef<string | null>(null);
  useEffect(() => {
    if (!loading && !draftRestored && draft) {
      // A draft customer whose row could not be read stays unselected (customerLoadError says why).
      const draftCustomerId = draft.customerId || '';
      const draftCustomerLoaded = customers.some((customer) => customer.id === draftCustomerId);
      // Picking that same customer again later must keep the draft's manual price overrides.
      unloadedDraftCustomerRef.current = draftCustomerId && !draftCustomerLoaded ? draftCustomerId : null;
      setCustomerId(draftCustomerLoaded ? draftCustomerId : '');
      setOrderName(draft.orderName || '');
      setOrderDate(draft.orderDate || localToday());
      setRequestedDeliveryDate(draft.requestedDeliveryDate || '');
      // A draft saved before this existed keeps the id this page made.
      if (draft.draftId) setDraftId(draft.draftId);
      setCustomerPoNumber(draft.customerPoNumber || '');
      setNotes(draft.notes || '');
      if (draft.priceLater) setPriceLater(true);
      if (draft.items && draft.items.length > 0) {
        // Re-key items to avoid stale React keys
        setItems(draft.items.map((item) => ({ ...item, _key: nextKey() })));
      }
      if (draft.salesRepId !== undefined) {
        salesRep.restore(draft.salesRepId, draft.salesRepFilled ?? null, draft.salesRepFor ?? null);
        repFilledForRef.current = '';  // fill again from the customer against the restored pick
        setRepFilledFor('');
      }
      setDraftRestored(true);
      toast('info', 'Draft restored — your previous entries have been recovered.');
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading]);

  const [duplicateProductNames, setDuplicateProductNames] = useState<string[]>([]);
  const [openBookings, setOpenBookings] = useState<OpenBooking[]>([]);
  const [openBookingsDismissed, setOpenBookingsDismissed] = useState(false);
  const [showProductModal, setShowProductModal] = useState(false);
  const [selectedItemKey, setSelectedItemKey] = useState<string | null>(null);
  const [productSearch, setProductSearch] = useState('');
  const [inventoryByProduct, setInventoryByProduct] = useState<Record<string, { available: number; prebooked: number; onOrder: number }>>({});

  // Only the newest load may install the product list: a role change re-runs this loader while an
  // older (cost-less) load may still be in flight (Luna round 3).
  const loadSeqRef = useRef(0);
  const customersPreloadedRef = useRef(false);
  const fetchData = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setProductsLoading(true);
    // Only the customers the form opens with are read here, once: the restored draft's and the
    // link's. A reload after a role change keeps the customers already known.
    const preloadCustomers = !customersPreloadedRef.current;
    const draftCustomerId = preloadCustomers ? draft?.customerId || '' : '';
    const linkCustomerId = preloadCustomers ? customerIdParam : '';
    const preloadIds = [...new Set([draftCustomerId, linkCustomerId].filter(Boolean))];
    const [customersRes, productsRes] = await Promise.all([
      preloadIds.length > 0
        ? supabase.from('customers').select(ORDER_CUSTOMER_SELECT).in('id', preloadIds)
        : Promise.resolve({ data: [] as OrderCustomer[], error: null }),
      fetchAllRows((from, to) => supabase
        .from('products')
        .select(`${PRODUCT_COLUMNS}, product_family:product_families(name)`, { count: 'exact' })
        .eq('is_active', true)
        .order('product_name')
        .order('id')
        .range(from, to)),
    ]);
    const { data: positionData, error: positionError } = await supabase.rpc('get_inventory_position');

    const preloadedCustomers = customersRes.error ? [] : ((customersRes.data || []) as unknown as OrderCustomer[]);
    if (customersRes.error) {
      Sentry.captureException(customersRes.error, { tags: { source: 'fetch', action: 'load_customers' } });
      toast('error', 'Failed to load customers. Please refresh.');
    }
    // A customer that failed to load or no longer exists is never priced at a default tier.
    const missingFromLink = !!linkCustomerId && !preloadedCustomers.some((customer) => customer.id === linkCustomerId);
    const missingFromDraft = !!draftCustomerId && !preloadedCustomers.some((customer) => customer.id === draftCustomerId);
    const preloadError = missingFromLink
      ? 'The customer from the link could not be loaded. Choose the customer before pricing or saving this order.'
      : missingFromDraft
        ? 'The customer saved in your draft could not be loaded. Choose the customer again before pricing or saving this order.'
        : null;
    if (productsRes.error) {
      Sentry.captureException(productsRes.error, { tags: { source: 'fetch', action: 'load_products' } });
      toast('error', 'Failed to load products. Please refresh.');
    }
    if (positionError) {
      Sentry.captureException(positionError, { tags: { source: 'fetch', action: 'load_inventory_position' } });
      toast('error', 'Failed to load inventory positions. Please refresh.');
    }

    if (positionError) {
      setInventoryByProduct({});
    } else {
      try {
        const positionRows = assertRpcResult<InventoryPositionRow[]>(positionData, 'get_inventory_position');
        validateInventoryPositionShape(positionRows);
        setInventoryByProduct(inventoryPositionByProduct(positionRows));
      } catch (err) {
        Sentry.captureException(toSentryError(err), { tags: { source: 'fetch', action: 'parse_inventory_position' } });
        toast('error', 'Inventory position data was malformed. Please refresh.');
        setInventoryByProduct({});
      }
    }

    // A failed read leaves no list at all, never a partial or previous one.
    let productRows = productsRes.error ? [] : ((productsRes.data || []) as Product[]);
    let productListFailed = !!productsRes.error;
    try {
      productRows = await withAdminCosts('products', productRows, isAdmin);
    } catch (err) {
      Sentry.captureException(err, { tags: { source: 'fetch', action: 'load_product_costs' } });
      toast('error', 'Failed to load product costs. Please refresh.');
      // Never offer an admin a product list without cost (Luna round 1).
      productRows = [];
      productListFailed = true;
    }
    if (seq !== loadSeqRef.current) return;

    if (preloadCustomers) {
      customersPreloadedRef.current = true;
      setCustomers((known) => [...known.filter((customer) => !preloadedCustomers.some((row) => row.id === customer.id)), ...preloadedCustomers]);
      setCustomerLoadError(preloadError);
    }
    setProducts(productRows);
    setProductsLoadFailed(productListFailed);
    setProductsLoading(false);
    setLoading(false);
  }, [toast, isAdmin, draft, customerIdParam]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Tier price lookup, by the rule the database checks order lines against: a stated $0 stays $0;
  // only a missing tier-2/3 price falls back to tier 1
  const getTierPrice = useCallback(
    (product: Product, tierNum: number): number => getQuoteTierPrice(product, tierNum),
    []
  );

  // Recalculate margin fields for a single item
  const recalcItem = useCallback(
    (item: LocalItem, tierNum: number): LocalItem => {
      const product = products.find((p) => p.id === item.product_id);
      if (!product) return item;

      const tierPrice = getTierPrice(product, tierNum);
      const pricePerUnit = item.price_override != null ? item.price_override : tierPrice;
      const qty = item.quantity || 0;
      const cost = product.current_cost || 0;

      // As create_direct_order stores it: ROUND(quantity × price, 2), exact decimals (To-Do 1.7).
      // A quantity that is not a real number (e.g. "1e309") stays non-finite, so the credit check refuses it.
      const line = Number.isFinite(pricePerUnit * qty)
        ? pricedLine(pricePerUnit, cost, qty)
        : { totalPrice: pricePerUnit * qty, profit: (pricePerUnit - cost) * qty };

      return {
        ...item,
        price_per_unit: pricePerUnit,
        unit_cost: cost,
        total_price: line.totalPrice,
        profit: line.profit,
        // The database's order-line margin: from the unit price and cost, not the rounded line.
        net_margin: pricePerUnit > 0 ? exactRound2([Number((pricePerUnit - cost).toFixed(6)), 100], [pricePerUnit]) : 0,
      };
    },
    [products, getTierPrice]
  );

  // Get current customer tier
  // RUP compliance check when customer or product SET changes (B1).
  // Keyed on the sorted product-id string (not the items array identity) so
  // quantity/price keystrokes don't re-fetch, and logged once per
  // customer+product-set so editing doesn't spam activity_feed.
  const rupProductKey = items.map((i) => i.product_id).filter(Boolean).sort().join(',');
  const lastRupLogKey = useRef('');
  useEffect(() => {
    if (!customerId || !rupProductKey) { setRupWarnings([]); return; }
    let cancelled = false;
    checkRUPCompliance(customerId, rupProductKey.split(',')).then((res) => {
      if (!cancelled) {
        setRupWarnings(res.warnings);
        const logKey = `${customerId}|${rupProductKey}`;
        if (res.warnings.length > 0 && !res.checkFailed && profile?.id && lastRupLogKey.current !== logKey) {
          lastRupLogKey.current = logKey;
          logActivity({ event: 'rup_compliance_warning', description: `RUP products (${res.rupProductNames.join(', ')}) on direct order for customer without valid license`, performedBy: profile.id, entityType: 'customer', entityId: customerId, customerId });
        }
      }
    });
    return () => { cancelled = true; };
  }, [customerId, rupProductKey, profile?.id]);

  const selectedCustomer = customers.find((c) => c.id === customerId);
  // Fill the admin's Sales rep from the customer whenever the customer (picked, restored from a draft or handed in
  // by a link) or the rep list changes; a rep picked by hand is only offered a replacement.
  // The assigned rep is in the key: a refreshed customer row with a new rep fills again (Luna).
  const repFillKey = `${customerId}|${selectedCustomer ? 1 : 0}|${selectedCustomer?.assigned_sales_rep ?? ''}|${salesReps.map((r) => r.id).join(',')}`;
  const repFillPending = picksRep && salesRepsLoad === 'ready' && repFilledFor !== repFillKey;
  useEffect(() => {
    // A customer id without its row is not filled: Create stays refused until the row is here (Sol fix r1 HIGH).
    if (!picksRep || salesRepsLoad !== 'ready' || (customerId && !selectedCustomer)) return;
    if (repFilledForRef.current === repFillKey) return;
    repFilledForRef.current = repFillKey;
    if (selectedCustomer) salesRep.applyCustomer(selectedCustomer);
    else if (!customerId) salesRep.clearCustomer();
    setRepFilledFor(repFillKey);
  }, [picksRep, salesRepsLoad, repFillKey, customerId, selectedCustomer, salesRep]);
  const customerTier = selectedCustomer?.assigned_tier || 1;

  const handleCustomerChange = useCallback((customer: OrderCustomer | null) => {
    if (!customer) {
      // An empty id is a cleared picker, not a re-tiering event; overrides must survive until a REAL customer pick re-tiers.
      setCustomerId('');
      return;
    }

    setCustomers((known) => [...known.filter((row) => row.id !== customer.id), customer]);
    setCustomerLoadError(null);
    setCustomerId(customer.id);
    // Recalculate all items with the new customer's tier, clearing overrides, except when this is
    // the draft's own customer chosen again after its row failed to load: its overrides stand.
    const keepOverrides = customer.id === unloadedDraftCustomerRef.current;
    unloadedDraftCustomerRef.current = null;
    const newTier = customer.assigned_tier || 1;
    setItems((previousItems) =>
      previousItems.map((item) => recalcItem(keepOverrides ? item : { ...item, price_override: null }, newTier))
    );
  }, [recalcItem]);

  // A delivery or customer detail page can hand a customer into order entry.
  // Apply the query parameter once after the customer list loads, then leave all
  // subsequent choices to the user.
  useEffect(() => {
    if (loading || customerParamApplied.current) return;
    customerParamApplied.current = true;

    if (!customerIdParam) return;
    const linkCustomer = customers.find((customer) => customer.id === customerIdParam);
    if (linkCustomer) {
      handleCustomerChange(linkCustomer);
    } else {
      // The link's customer could not be read (customerLoadError says so): select no customer
      // rather than keep a draft's, so nothing is priced or saved until the user chooses one.
      setCustomerId('');
    }
  }, [customerIdParam, customers, handleCustomerChange, loading]);

  useEffect(() => {
    if (!customerId) {
      setOpenBookings([]);
      setOpenBookingsDismissed(false);
      return;
    }

    let cancelled = false;
    setOpenBookings([]);
    setOpenBookingsDismissed(false);
    fetchOpenBookings(customerId).then((bookings) => {
      if (!cancelled) setOpenBookings(bookings);
    });

    return () => { cancelled = true; };
  }, [customerId]);

  const selectedProductKey = [...new Set(items.map((item) => item.product_id).filter(Boolean))]
    .sort()
    .join(',');
  useEffect(() => {
    if (!customerId || !selectedProductKey) {
      setDuplicateProductNames([]);
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const productIds = selectedProductKey.split(',');
        const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
        const { data: recentOrders, error: recentOrdersError } = await supabase
          .from('orders')
          .select('id')
          .eq('customer_id', customerId)
          .is('deleted_at', null)
          .gte('created_at', twoDaysAgo);

        if (recentOrdersError) throw recentOrdersError;
        const orderIds = ((recentOrders || []) as Array<{ id: string }>).map((order) => order.id);
        if (!orderIds.length) {
          if (!cancelled) setDuplicateProductNames([]);
          return;
        }

        const { data: recentOrderItems, error: recentOrderItemsError } = await supabase
          .from('order_items')
          .select('product_id')
          .in('order_id', orderIds)
          .in('product_id', productIds);

        if (recentOrderItemsError) throw recentOrderItemsError;
        const duplicateProductIds = [...new Set(
          ((recentOrderItems || []) as Array<{ product_id: string }>).map((item) => item.product_id)
        )];
        const productNames = duplicateProductIds.map(
          (productId) => products.find((product) => product.id === productId)?.product_name || 'Selected product'
        );
        if (!cancelled) setDuplicateProductNames(productNames);
      } catch {
        // This is a best-effort warning only. A failed lookup must never block a sale.
        if (!cancelled) setDuplicateProductNames([]);
      }
    }, 500);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [customerId, products, selectedProductKey]);

  const addItem = () => {
    setItems([...items, makeEmptyItem()]);
  };

  const removeItem = (key: string) => {
    if (items.length === 1) {
      toast('error', 'Cannot remove last item');
      return;
    }
    setItems(items.filter((item) => item._key !== key));
  };

  const updateItemFields = (key: string, updates: Partial<LocalItem>) => {
    setItems(
      items.map((item) => {
        if (item._key !== key) return item;
        const merged = { ...item, ...updates };
        return recalcItem(merged, customerTier);
      })
    );
  };

  // Legacy single-field update (for notes, unit_size, etc.)
  const updateItem = (key: string, field: keyof LocalItem, value: string | number | null) => {
    updateItemFields(key, { [field]: value });
  };

  const openProductModal = (itemKey: string) => {
    if (productsLoadFailed) {
      toast('error', 'Products failed to load. Refresh the page before adding products.');
      return;
    }
    if (productsLoading) {
      toast('error', 'Products are still loading. Try again in a moment.');
      return;
    }
    // No pricing for a customer whose row could not be loaded (it would fall back to tier 1).
    if (customerLoadError && !selectedCustomer) {
      toast('error', customerLoadError);
      return;
    }
    setSelectedItemKey(itemKey);
    setShowProductModal(true);
    setProductSearch('');
  };

  const selectProduct = (product: Product) => {
    if (!selectedItemKey) return;

    setItems(
      items.map((item) => {
        if (item._key !== selectedItemKey) return item;
        // Reset override when swapping product — fresh start with tier price
        const merged: LocalItem = {
          ...item,
          product_id: product.id,
          product_name: product.product_name,
          price_override: null,
          unit_cost: product.current_cost || 0,
          unit_size: product.unit_size || null,
        };
        return recalcItem(merged, customerTier);
      })
    );

    setShowProductModal(false);
    setSelectedItemKey(null);
  };

  // ── Create Order (#2826) ──────────────────────────────────────────────────────────────────────────────────
  // One sale per draft: the request is saved in this browser before it is sent and a retry resends exactly that
  // request under its key, however the form, tab or Direct/Rush switch changed since.
  const createInFlightRef = useRef(false);
  // Set when a retry found the saved request past its safe window (the hook's own clock check ran inside the press).
  const [retryExpiredSeen, setRetryExpiredSeen] = useState(false);
  // A retry the server refused outright: the saved request stays (a refusal does not prove the first send failed).
  const [retryRefusedSeen, setRetryRefusedSeen] = useState(false);
  // False once the person has left New Order: a late success then only says where the order is.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  // The order a press made or found, shown as a link when the page stays put.
  const [finishedOrder, setFinishedOrder] = useState<{ orderId: string; kept: boolean } | null>(null);

  const savedDirect = isNewOrderRequest(directIntent.unresolvedIntent, 'create_direct_order') ? directIntent.unresolvedIntent : null;
  const savedRush = isNewOrderRequest(rushIntent.unresolvedIntent, 'create_rush_order') ? rushIntent.unresolvedIntent : null;
  const previousRequest = savedDirect ?? savedRush;
  const hasPreviousRequest = directIntent.isIntentLocked || rushIntent.isIntentLocked;
  const previousUnreadable = hasPreviousRequest && !previousRequest;
  // Not shown for the request this very press is sending: it is not waiting, it is on its way.
  const showPrevious = hasPreviousRequest && !saving;
  const previousExpired = retryExpiredSeen || directIntent.isRetryExpired || rushIntent.isRetryExpired;
  const clearable = directIntent.clearableExpiredRequest ? directIntent : rushIntent.clearableExpiredRequest ? rushIntent : null;

  // Re-reads the saved requests from this browser's storage now (not from React state), so a press made while another
  // tab was finishing sees what that tab did. getIdempotencyKey re-reads the shared record before it answers.
  const readSavedRequest = () => {
    for (const [hook, operation] of [[directIntent, 'create_direct_order'], [rushIntent, 'create_rush_order']] as const) {
      try { hook.getIdempotencyKey(); } catch { /* only refreshes what this tab knows */ }
      const saved = hook.getUnresolvedIntent();
      if (saved !== null) return { hook, request: isNewOrderRequest(saved, operation) ? saved : null };
    }
    return null;
  };

  // The form is not what was sent: it becomes a new sale. Another tab's newer draft is never overwritten here.
  const keepAsNewSale = (request: NewOrderRequest) => {
    const nextDraftId = crypto.randomUUID();
    setDraftId(nextDraftId);
    const storedDraftId = readStoredDraftId();
    if (storedDraftId === request.draftId || storedDraftId === null) flushDraftNow({ ...liveFormRef.current, draftId: nextDraftId });
  };

  // Success, in the order that can never send the old form twice: the saved draft first, then the saved request.
  const settleSale = async (request: NewOrderRequest, hook: typeof directIntent, orderId: string, startSignature: string) => {
    const live = liveFormRef.current;
    const liveSignature = newOrderFormSignature(live);
    // Edited while the request was out: this page stays, so the person keeps what they are typing.
    const editedDuringSend = liveSignature !== startSignature;
    const storedDraftId = readStoredDraftId();
    let cleanupFailed = false;
    const effectsAlreadyRun = effectsRanFor(request.draftId);
    markDraftFinished(request.draftId, orderId);
    if (liveSignature === request.formSignature) {
      // The form on screen IS the order just made: never kept under a new id, where the finished check could not see it
      // (Sol r2 HIGH). Another tab's draft, or none (another tab already cleared it), is left alone.
      // The saved draft is cleared only when it is exactly the sold form; edits another tab saved under this sale (Sol r3)
      // are in no order, so they stay as a new sale.
      if (storedDraftId === request.draftId && readStoredDraftSignature() === request.formSignature) {
        clearDraft();
        if (readStoredDraftId() !== null) cleanupFailed = true;
      } else if (storedDraftId === request.draftId) {
        rekeyStoredDraft(crypto.randomUUID());
      }
    } else {
      keepAsNewSale(request);
    }
    try {
      await hook.resolveIntent();
    } catch (resolveError) {
      cleanupFailed = true;
      try { Sentry.captureException(toSentryError(resolveError), { tags: { source: 'durable-intent-resolve', page: 'new-order', operation: request.operation } }); } catch { /* reporting cannot change the saved order */ }
    }
    return { cleanupFailed, editedDuringSend, effectsAlreadyRun };
  };

  const runCreatedEffects = async (request: NewOrderRequest, result: CreatedOrder, idemKey: string, viaMismatch: boolean) => {
    const orderId = result.order_id;
    // Success-side work never changes the saved-request state: the order exists whatever these do.
    try {
      if (!viaMismatch) {
        for (const w of result.warnings ?? []) toast('warning', 'Inventory: ' + w);
        trackBusinessEvent('order_created', request.mode === 'rush'
          ? {
            message: `Rush order ${result.order_number} created — needs pricing`,
            data: { orderId, orderNumber: result.order_number ?? null, itemCount: request.lineCount, priceLater: true },
          }
          : {
            message: `Direct order created${request.orderName ? ` (${request.orderName})` : ''}`,
            data: { orderId, orderName: request.orderName || null, itemCount: request.lineCount },
          });
        if (request.mode === 'direct') {
          await warnIfSavedDirectOrderOverCreditLimit(request.customerId, idemKey, result.notice_marker_failed, toast);
          // Wave A.2 / P1-7: the customer "Order Confirmed" email goes out at the creation site (orders are born
          // confirmed). Fire-and-forget; the helper swallows its own errors.
          sendOrderConfirmedEmail(orderId);
        }
      }
    } catch (effectError) {
      try { Sentry.captureException(toSentryError(effectError), { tags: { source: 'new-order-after-create', operation: request.operation } }); } catch { /* ignore */ }
    }
  };

  const completeOrder = async (request: NewOrderRequest, hook: typeof directIntent, result: CreatedOrder, sent: { startSignature: string; idemKey: string; viaMismatch: boolean }) => {
    const orderId = result.order_id;
    const { viaMismatch } = sent;
    const { cleanupFailed, editedDuringSend, effectsAlreadyRun } = await settleSale(request, hook, orderId, sent.startSignature);
    // Another tab (or an earlier press) already ran the metric, credit notice and email for this order.
    if (!effectsAlreadyRun) {
      await runCreatedEffects(request, result, sent.idemKey, viaMismatch);
      markEffectsRan(request.draftId);
    }
    if (cleanupFailed) {
      setFinishedOrder({ orderId, kept: false });
      toast('warning', 'The order was saved, but this screen could not finish cleaning up. Open the order instead of creating it again.');
      return;
    }
    if (editedDuringSend) {
      setFinishedOrder({ orderId, kept: true });
      toast('warning', 'An earlier order was created. Your newer changes stay on this page as a new draft (saved drafts last 4 hours).');
      return;
    }
    if (!mountedRef.current) {
      // The person left New Order while this was out: never pull them back to a page they were not on.
      toast('success', `Order${result.order_number ? ` ${result.order_number}` : ''} was created. Find it under Orders.`, { sticky: true });
      return;
    }
    // Edited while the cleanup and follow-up work above ran: the first look could not see it, so it is kept the same way (Sol r3).
    if (newOrderFormSignature(liveFormRef.current) !== sent.startSignature) {
      keepAsNewSale(request);
      setFinishedOrder({ orderId, kept: true });
      toast('warning', 'An earlier order was created. Your newer changes stay on this page as a new draft (saved drafts last 4 hours).');
      return;
    }
    if (viaMismatch) {
      toast('warning', 'An earlier attempt with this request already created an order. Nothing new was created — opening that order now.');
    } else {
      toast('success', 'Order created successfully');
    }
    if (request.mode === 'direct' && request.requestedDeliveryDate && request.requestedDeliveryDate >= localToday()) {
      navigate(`/deliveries/new?order=${encodeURIComponent(orderId)}&date=${encodeURIComponent(request.requestedDeliveryDate)}`);
    } else {
      navigate(`/orders/${orderId}`);
    }
  };

  // The order exists once the reply is in: a failure while tidying up is never reported as "may not be saved".
  const finishAfterCreate = async (request: NewOrderRequest, hook: typeof directIntent, result: CreatedOrder, sent: { startSignature: string; idemKey: string; viaMismatch: boolean }) => {
    try {
      await completeOrder(request, hook, result, sent);
    } catch (error) {
      try { Sentry.captureException(toSentryError(error), { tags: { source: 'new-order-after-create', operation: request.operation } }); } catch { /* reporting cannot change the saved order */ }
      toast('warning', 'The order was saved, but this screen could not finish updating. Use Finish previous order to open it without making a second one, or check Orders.');
    }
  };

  const submitFrozen = async (request: NewOrderRequest, hook: typeof directIntent, startSignature: string) => {
    // Captured BEFORE the call: resolving the saved request retires it.
    const idemKey = hook.getIdempotencyKey();
    // The approved below-cost reason is added at send time and deliberately not saved (T13, T16).
    // One literal call per RPC, each reply asserted under its own name (assertRpcCoverage.test.ts).
    const send = async (): Promise<{ ok: false; error: unknown } | { ok: true; result: CreatedOrder }> => {
      if (request.mode === 'rush') {
        const { data, error } = await runWithBelowCostApproval((reason) => supabase.rpc('create_rush_order', withBelowCostReason('create_rush_order', {
          ...request.args,
          p_idempotency_key: idemKey,
        }, belowCostReasonFor(idemKey, reason))));
        return error ? { ok: false, error } : { ok: true, result: assertRpcResult<CreatedOrder>(data, 'create_rush_order') };
      }
      const { data, error } = await runWithBelowCostApproval((reason) => supabase.rpc('create_direct_order_with_credit_notice', withBelowCostReason('create_direct_order', {
        ...request.args,
        p_idempotency_key: idemKey,
      }, belowCostReasonFor(idemKey, reason))));
      return error ? { ok: false, error } : { ok: true, result: assertRpcResult<CreatedOrder>(data, 'create_direct_order_with_credit_notice') };
    };
    const reply = await send().catch((err: unknown) => {
      // Refused or backed out of: nothing committed with that reason, so the next try must not resend it (#2617).
      if (isBelowCostApprovalHandledError(err)) belowCostReasonFor.forget(idemKey);
      throw err;
    });
    if (!reply.ok) {
      // An intent refusal carries the order an earlier attempt under this key already created: open it
      // instead of letting the next click create a second order.
      const committedOrderId = getCommittedOrderIdFromMismatch(reply.error, request.operation);
      if (committedOrderId) {
        await finishAfterCreate(request, hook, { order_id: committedOrderId }, { startSignature, idemKey, viaMismatch: true });
        return;
      }
      throw reply.error;
    }
    await finishAfterCreate(request, hook, reply.result, { startSignature, idemKey, viaMismatch: false });
  };

  // True (and the notice shown) when this draft's order already exists, so a refused or stale press says so plainly.
  const reportAlreadyCreated = (forDraftId: string) => {
    const orderId = findFinishedOrder(forDraftId);
    if (!orderId) return false;
    setFinishedOrder({ orderId, kept: false });
    toast('warning', 'This order was already created. Nothing was sent.');
    return true;
  };

  const reportSendFailure = async (error: unknown, request: NewOrderRequest, hook: typeof directIntent, phase: 'first' | 'retry') => {
    if (isBelowCostApprovalHandledError(error)) {
      // Backed out of: nothing was sent. Only the press that saved the request may settle it.
      if (phase === 'first') await hook.resolveIntent().catch((resolveError: unknown) => Sentry.captureException(toSentryError(resolveError), { tags: { source: 'durable-intent-resolve', page: 'new-order' } }));
      return;
    }
    if (error instanceof Error && error.message === UNCERTAIN_MUTATION_RETRY_EXPIRED) {
      setRetryExpiredSeen(true);
      toast('error', 'This saved order request is too old to send again safely, so nothing was sent. Check Orders for this customer before creating anything.');
      return;
    }
    if (error instanceof Error && error.message === UNCERTAIN_MUTATION_INTENT_CONFLICT) {
      if (reportAlreadyCreated(request.draftId)) return;
      toast('error', 'This order request changed in another tab, so nothing was sent. Reload this page and check Orders before creating anything.');
      return;
    }
    // A refusal on a RETRY does not prove the first send failed (sign-in expired, role changed), so the saved request stays.
    if (phase === 'retry' && isDefinitiveRpcRejection(error)) {
      setRetryRefusedSeen(true);
      toast('error', `${sanitizeError(error)} The saved order request stays locked so nothing can be sent twice; the notice on this page says how it unlocks.`);
      Sentry.captureException(toSentryError(error), { tags: { source: 'critical_action', action: 'create_order_retry' } });
      return;
    }
    const disposition = await hook.classifyFailure(error);
    Sentry.captureException(toSentryError(error), { tags: { source: 'critical_action', action: 'create_order' }, extra: { disposition } });
    if (disposition === 'resolved') {
      const orderId = findFinishedOrder(request.draftId);
      if (orderId) setFinishedOrder({ orderId, kept: true });
      toast('warning', 'This order was already created in another tab. Nothing was sent twice. Reload this page and check Orders.');
    } else if (disposition === 'definitive') {
      toast('error', sanitizeError(error));
    } else {
      toast('warning', 'No answer came back, so the order may already be saved. Use Finish previous order to confirm it without making a second one.');
    }
  };

  const sendRequest = async (saved: NewOrderRequest, hook: typeof directIntent, phase: 'first' | 'retry', startSignature: string) => {
    let request = saved;
    try {
      // A retry claims the saved request exactly as Quick Receive does; it never passes the edited form.
      if (phase === 'retry') request = await hook.beginIntent(saved, hook.reviewedRequest);
      await submitFrozen(request, hook, startSignature);
    } catch (error: unknown) {
      await reportSendFailure(error, request, hook, phase);
    }
  };

  // The refusals a Create press gives before anything is saved or sent; the order total in cents when the form is ready.
  const cleanFormTotalCents = (): number | null => {
    // The customer's rep is only filled once the rep list has loaded: creating before then would quietly miss it (Luna).
    if (picksRep && salesRepsLoad !== 'ready') {
      toast('error', salesRepsLoad === 'failed' ? "The sales reps couldn't load. Retry them under Sales rep, then create the order." : 'The sales reps are still loading. Try again in a moment.');
      return null;
    }
    // Nor before the customer's rep is filled: this render's create would carry no rep (Sol HIGH 2, 4 Dec).
    if (repFillPending) {
      toast('error', "The sales rep is still being filled from the customer. Try again in a moment.");
      return null;
    }
    if (!customerId) {
      toast('error', customerLoadError ?? 'Please select a customer');
      return null;
    }
    // The order is priced from the customer's tier; never save without the customer's row.
    if (!selectedCustomer) {
      toast('error', 'The selected customer could not be loaded. Choose the customer again before saving.');
      return null;
    }
    if (productsLoadFailed) {
      toast('error', 'Products failed to load. Refresh the page before saving this order.');
      return null;
    }
    if (productsLoading) {
      toast('error', 'Products are still loading. Try again in a moment.');
      return null;
    }

    const validItems = items.filter((item) => item.product_id && item.quantity > 0);
    if (validItems.length === 0) {
      toast('error', 'Please add at least one item with quantity');
      return null;
    }
    return validItems.reduce((sum, i) => sum + Math.round(i.total_price * 100), 0);
  };

  // The presses that never start a new sale: a waiting request, an unreadable one, Finish with nothing waiting, an order already made.
  // Returns true when the press was settled here.
  const settleWithoutNewSale = async (kind: 'create' | 'finish'): Promise<boolean> => {
    const saved = readSavedRequest();
    if (saved) {
      if (kind === 'create') {
        toast('warning', 'An earlier order request is still waiting. Use Finish previous order first.');
      } else if (!saved.request) {
        toast('error', 'The saved order request could not be read, so nothing was sent. Check Orders for this customer before creating anything.');
      } else {
        // Edits are judged against the form of the ORIGINAL attempt, not the form on screen at this click.
        await sendRequest(saved.request, saved.hook, 'retry', saved.request.formSignature);
      }
      return true;
    }
    if (previousUnreadable) {
      toast('error', 'A saved order request could not be read, so nothing was sent. Check Orders for this customer before creating anything.');
      return true;
    }
    if (kind === 'finish') {
      toast('info', 'No earlier order is waiting to be finished.');
      return true;
    }
    // Another tab or an earlier press already made this draft's order: nothing is sent.
    return reportAlreadyCreated(draftId);
  };

  const otherModeTookDraft = async (hook: typeof directIntent, forDraftId: string) => {
    const other = hook === directIntent ? rushIntent : directIntent;
    try { other.getIdempotencyKey(); } catch { /* only refreshes what this tab knows */ }
    const theirs = other.getUnresolvedIntent();
    if (theirs === null && !findFinishedOrder(forDraftId)) return false;
    await hook.resolveIntent().catch((resolveError: unknown) => Sentry.captureException(toSentryError(resolveError), { tags: { source: 'durable-intent-resolve', page: 'new-order' } }));
    if (!reportAlreadyCreated(forDraftId)) toast('error', 'Another order request for this draft is already waiting. Reload this page and use Finish previous order. Nothing was sent.');
    return true;
  };

  const pressInLock = async (kind: 'create' | 'finish', profileId: string, pressSignature: string) => {
    if (await settleWithoutNewSale(kind)) return;

    const totalCents = cleanFormTotalCents();
    if (totalCents === null) return;

    // Guardrail: check credit limit before creating order. SKIP for field staff
    // (#2 Codex round 2 HIGH): their order is an UNPRICED rush order ($0), so the
    // check is meaningless — and the GuardrailBanner it raises would leak the
    // customer's credit limit + over-by $ (computed from the in-state tier price)
    // to a driver/applicator. The real credit exposure is assessed when an admin
    // prices the order (price_order) and at post time.
    if (!isFieldStaff) {
      const creditOk = await checkCreditLimit({ customerId, newAmountCents: totalCents });
      // The hook lets an overridden over-limit warning through and never a check that could not run.
      if (!creditOk) return;
    }

    // One reviewed snapshot: the credit check above, the arguments and the saved request all come from this render.
    const form: OrderFormFields = {
      customerId, orderDate, orderName, notes, customerPoNumber,
      salesmanId: picksRep ? salesRep.repId ?? undefined : undefined,
      items,
    };
    const facts = {
      version: 1 as const,
      draftId,
      requestedDeliveryDate,
      orderName,
      customerId,
      customerLabel: selectedCustomer?.farm_name ?? '',
      lineCount: validItems.length,
      totalCents,
      sentAtMs: sentAtNow(),
      formSignature: pressSignature,
    };
    const request: NewOrderRequest = priceLater
      ? { ...facts, mode: 'rush', operation: 'create_rush_order', rpc: 'create_rush_order', args: buildRushArgs(form, profileId) }
      : { ...facts, mode: 'direct', operation: 'create_direct_order', rpc: 'create_direct_order_with_credit_notice', args: buildDirectArgs(form, profileId) };
    const hook = priceLater ? rushIntent : directIntent;
    let claimed: NewOrderRequest;
    try {
      claimed = await hook.beginIntent(request, hook.reviewedRequest);
    } catch (error) {
      if (!(error instanceof Error && error.message === UNCERTAIN_MUTATION_INTENT_CONFLICT)) {
        Sentry.captureException(toSentryError(error), { extra: { context: 'persist_new_order_intent' } });
      }
      if (error instanceof Error && error.message === UNCERTAIN_MUTATION_INTENT_CONFLICT && reportAlreadyCreated(draftId)) return;
      toast('error', error instanceof Error && error.message === UNCERTAIN_MUTATION_INTENT_CONFLICT
        ? 'Another order request needs to be finished first. Reload this page, then use Finish previous order if it shows. Nothing was sent.'
        : 'Cannot safely save this order for a retry, so nothing was sent.');
      return;
    }
    // Saved first, then the other mode is looked at: two tabs racing Direct against Rush (no lock available) both
    // see each other here, so both back out and nothing is sent.
    if (await otherModeTookDraft(hook, claimed.draftId)) return;
    // The saved draft carries this sale's id before anything is sent, so a reload comes back to the same sale.
    flushLatestDraft();
    await sendRequest(claimed, hook, 'first', pressSignature);
  };

  const runPress = async (kind: 'create' | 'finish') => {
    // Taken before anything is awaited: a second click during the credit check or the lock wait is ignored.
    if (createInFlightRef.current) return;
    if (!profile) {
      toast('error', 'Please wait for profile to load');
      return;
    }
    createInFlightRef.current = true;
    setSaving(true);
    // This render's form is what the credit check, the sent arguments and the edited-during-send test all use.
    const pressSignature = newOrderFormSignature(draftState);
    try {
      await withCreateLock(profile.id, () => pressInLock(kind, profile.id, pressSignature));
    } catch (err: unknown) {
      toast('error', sanitizeError(err));
      Sentry.captureException(err, { tags: { source: 'critical_action', action: 'create_order' } });
    } finally {
      createInFlightRef.current = false;
      setSaving(false);
    }
  };

  const handleSave = () => { void runPress('create'); };
  const handleFinishPrevious = () => { void runPress('finish'); };
  // A cleared request may already be an order (the server cannot say): its sale never comes back with Create on (Sol r3).
  const forgetClearedSale = () => {
    const saleId = previousRequest?.draftId;
    if (saleId && readStoredDraftId() === saleId) clearDraft();
    startNewOrder();
  };
  // A blank form with a new sale id, so it can never be an accidental copy of the order just made.
  const startNewOrder = () => {
    // Only this tab's own draft: another tab's unsent draft is never deleted from here (Sol r3).
    if (readStoredDraftId() === draftId) clearDraft();
    setDraftId(crypto.randomUUID());
    setFinishedOrder(null);
    setCustomerId('');
    setOrderName('');
    setOrderDate(localToday());
    setRequestedDeliveryDate('');
    setCustomerPoNumber('');
    setNotes('');
    setItems([makeEmptyItem()]);
    setPriceLater(false);
    salesRep.clearCustomer();
    // No rep carried over from the last sale: the next customer fills its own (Sol r2 MED).
    salesRep.restore(null, null, null);
  };

  const filteredProducts = productSearch
    ? products.filter(
        (p) =>
          p.product_name.toLowerCase().includes(productSearch.toLowerCase()) ||
          p.manufacturer?.toLowerCase().includes(productSearch.toLowerCase())
      )
    : products;

  // Currency formatter
  const fmtUsd = (n: number) =>
    new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 }).format(n);

  // Order totals
  const validItems = items.filter((i) => i.product_id && i.quantity > 0);
  // Summed in whole cents: each line is already exact to the cent.
  const orderTotal = validItems.reduce((cents, i) => cents + Math.round(i.total_price * 100), 0) / 100;
  const orderProfit = validItems.reduce((cents, i) => cents + Math.round(i.profit * 100), 0) / 100;
  const orderMargin = orderTotal > 0 ? (orderProfit / orderTotal) * 100 : 0;

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="text-secondary">Loading...</div>
      </div>
    );
  }

  // Running total for the bar that stays on screen; field staff see no prices.
  const createBarTotal = isFieldStaff ? null : orderTotal;

  // What the amber notice says, from the saved request itself, never from the form being edited.
  const previousMessage = (): string => {
    const who = previousRequest?.customerLabel || 'this customer';
    const sentAt = previousRequest ? new Date(previousRequest.sentAtMs).toLocaleString() : '';
    if (previousUnreadable) {
      return `A saved order request could not be read, so it cannot be sent again. Check Orders for this customer before creating anything.${clearable ? '' : ' It unlocks 23 hours after it was sent.'}`;
    }
    if (previousExpired) return `This order request is too old to send again safely. Check Orders for ${who} on ${sentAt} before creating anything.`;
    if (!previousRequest) return '';
    if (retryRefusedSeen) {
      return `The server refused the saved order request for ${who} (sent ${sentAt}), so it was not made. It stays saved, and no other order can be sent from this browser, because a refusal on a second try does not prove the first try failed. Check Orders for this customer. Once 23 hours have passed since sending, a "clear this" button appears here. Finish previous order tries it again.`;
    }
    const money = previousRequest.mode === 'rush' ? 'awaiting pricing' : fmtUsd(previousRequest.totalCents / 100);
    const lines = `${previousRequest.lineCount} line${previousRequest.lineCount === 1 ? '' : 's'}`;
    return `Your last Create Order got no answer, so it may already be saved. Finish previous order sends it again without making a second one: ${who}, ${lines}, ${money}, ${previousRequest.mode === 'rush' ? 'Rush' : 'Direct'} order, sent ${sentAt}. Changes you made since are not in it and stay as a draft.`;
  };

  // The unconfirmed create (#2826), described from its own saved request, never from the form being edited.
  const previousNotice = (withClear: boolean) => {
    if (!showPrevious) return null;
    return (
      <div role="status" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
        <p>{previousMessage()}</p>
        {withClear && clearable && <ClearExpiredIntentButton intent={clearable} operation={clearable === directIntent ? 'create_direct_order' : 'create_rush_order'} onCleared={forgetClearedSale} />}
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {/* Desktop: the header stays on screen like the Quote Builder's (top-16 = TopBar height; -mx/-mt undo
          AppLayout main padding; not sticky on short landscape screens). Phone: the bottom bar carries Create Order. */}
      <div
        data-testid="order-header"
        className={isPhone
          ? 'flex items-center justify-between'
          : '[@media(min-height:600px)]:sticky top-16 z-20 -mx-4 -mt-4 lg:-mx-6 lg:-mt-6 flex items-center justify-between gap-4 border-b border-gray-200 bg-cream/95 px-4 py-3.5 backdrop-blur lg:px-6'}
      >
        <div className="flex items-center gap-3">
          <Button variant="ghost" size="sm" onClick={() => navigate('/orders')}>
            <ArrowLeft className="w-4 h-4" />
          </Button>
          <div>
            <h1 className="text-2xl font-bold text-nav-dark">New Order</h1>
            <p className="text-sm text-secondary">{priceLater ? 'Ship now, price later — rush order (unpriced)' : 'Create a direct order'}</p>
          </div>
        </div>
        <div className="flex flex-col items-end gap-2">
          {duplicateProductNames.length > 0 && (
            <div className="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800" role="status">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
              <span>This customer ordered {duplicateProductNames.join(', ')} in the last 2 days — possible duplicate.</span>
            </div>
          )}
          {!isPhone && (
            <OrderCreateBar placement="inline" totalDollars={createBarTotal} priceLater={priceLater} saving={saving} onCreate={handleSave} pendingPrevious={showPrevious} onFinishPrevious={handleFinishPrevious} />
          )}
        </div>
      </div>

      <GuardrailBanner warning={creditWarning} onDismiss={dismissCreditWarning} />

      {previousNotice(true)}

      {finishedOrder && (
        <div role="status" className="flex flex-wrap items-center gap-3 rounded-lg border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-900">
          <span>
            {finishedOrder.kept
              ? 'An earlier order was created from this draft. Your newer changes stay on this page as a new draft.'
              : 'This order was already created.'}
          </span>
          <Button size="sm" variant="secondary" onClick={() => navigate(`/orders/${finishedOrder.orderId}`)}>Open the order</Button>
          {!finishedOrder.kept && <Button size="sm" variant="secondary" onClick={startNewOrder}>Start a new order</Button>}
        </div>
      )}

      {rupWarnings.length > 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg p-3">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
            <div className="text-sm text-amber-800">
              {rupWarnings.map((w, i) => <p key={i}>{w}</p>)}
            </div>
          </div>
        </div>
      )}

      <Card>
        <CardHeader title="Order Information" />
        <div className="p-5 space-y-4">
          {openBookings.length > 0 && !openBookingsDismissed && (
            <div className="flex items-start gap-3 rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900">
              <div className="min-w-0 flex-1">
                <p>
                  This customer has {openBookings.length} open booking{openBookings.length === 1 ? '' : 's'}.
                  Product on a booking should usually be drawn from it (locked price) instead of a new order.
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {openBookings.map((booking) => (
                    // Opens the booking with its "Draw from booking" window already open.
                    <Button
                      key={booking.id}
                      variant="secondary"
                      size="sm"
                      icon={<PackageOpen className="h-4 w-4" />}
                      onClick={() => navigate(`/quotes/${booking.id}?draw=1`)}
                      className="min-h-11 md:min-h-9"
                    >
                      Draw from booking {booking.quote_number}
                    </Button>
                  ))}
                </div>
              </div>
              <button
                type="button"
                aria-label="Dismiss open bookings notice"
                onClick={() => setOpenBookingsDismissed(true)}
                className="rounded p-1 text-blue-500 hover:bg-blue-100 hover:text-blue-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          )}
          {canPriceLater && <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={priceLater}
              onChange={(e) => setPriceLater(e.target.checked)}
              disabled={isFieldStaff}
              className="rounded border-gray-300 text-crx-green focus:ring-crx-green disabled:opacity-50"
            />
            <span className="font-medium">Ship now, price later (rush order)</span>
            {isFieldStaff && <span className="text-xs text-secondary">(required for your role — pricing is set by an admin later)</span>}
          </label>}
          {priceLater && (
            <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 text-amber-800 text-sm">
              Price-later mode: the order is created <strong>unpriced</strong> (marked “needs pricing”) and inventory is reserved. The price/cost fields below are ignored — finalize prices later on the order's <strong>Set Pricing</strong> panel. The invoice can't be posted until then.
            </div>
          )}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="max-md:-order-2">
              <label htmlFor="new-order-customer" className="block text-sm font-medium text-nav-dark mb-1">
                Customer <span className="text-red-500">*</span>
              </label>
              {/* The old list read every customer (no active filter), so inactive ones stay findable. */}
              <CustomerSearchPicker<OrderCustomer>
                id="new-order-customer"
                value={customerId}
                selectedLabel={selectedCustomer?.farm_name ?? ''}
                onSelect={handleCustomerChange}
                select={ORDER_CUSTOMER_SELECT}
                activeOnly={false}
                placeholder="Search by farm name or account number..."
                ariaLabel="Customer"
              />
              {customerLoadError && (
                <p role="alert" className="mt-1 text-sm text-red-600">{customerLoadError}</p>
              )}
            </div>

            {/* Codex round-4 P2: hide Order Name + Order Date in rush/price-later
                mode — create_rush_order persists neither (it ships at CURRENT_DATE
                with an auto-generated number), so showing them would silently
                discard whatever the user typed. (Order-level Notes IS persisted
                via p_notes, so it stays visible below.) */}
            {!priceLater && (
              <div>
                <label className="block text-sm font-medium text-nav-dark mb-1">
                  Order Name
                </label>
                <Input
                  value={orderName}
                  onChange={(e) => setOrderName(e.target.value)}
                  placeholder="e.g., Corn Burndown"
                />
                <p className="text-xs text-secondary mt-1">Optional — order number is auto-generated</p>
              </div>
            )}

            {!priceLater && (
              <div>
                <label className="block text-sm font-medium text-nav-dark mb-1">
                  Order Date
                </label>
                <Input
                  type="date"
                  value={orderDate}
                  onChange={(e) => setOrderDate(e.target.value)}
                />
              </div>
            )}

            {!priceLater && (
              <Input
                label="Requested delivery (optional) — schedules next"
                type="date"
                value={requestedDeliveryDate}
                onChange={(e) => setRequestedDeliveryDate(e.target.value)}
              />
            )}

            <div>
              <label className="block text-sm font-medium text-nav-dark mb-1">
                Customer PO#
              </label>
              <Input
                value={customerPoNumber}
                onChange={(e) => setCustomerPoNumber(e.target.value)}
                placeholder="e.g., PO-12345"
              />
              <p className="text-xs text-secondary mt-1">Optional — customer&apos;s purchase order reference</p>
            </div>

            {(picksRep || profile?.role === 'sales_rep') && (
              <SalesRepField
                className="max-md:-order-1"
                selfName={picksRep ? undefined : profile?.full_name ?? ''}
                reps={salesReps}
                load={salesRepsLoad}
                onRetry={retrySalesReps}
                value={salesRep.repId}
                note={salesRep.note}
                onPick={salesRep.pick}
                onUse={salesRep.takeOffer}
                onKeep={salesRep.keep}
                disabled={saving}
              />
            )}
          </div>

          <div>
            <label className="block text-sm font-medium text-nav-dark mb-1">
              Notes
            </label>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={2}
              className="w-full px-3 py-2 border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green resize-none"
              placeholder="Additional notes..."
            />
          </div>
        </div>
      </Card>

      <Card>
        <CardHeader
          title="Order Items"
          action={
            <Button variant="secondary" size="sm" onClick={addItem} disabled={productsLoadFailed || (!!customerLoadError && !selectedCustomer)}>
              <Plus className="w-4 h-4" />
              Add Item
            </Button>
          }
        />
        <div className="p-5 space-y-3">
          {productsLoadFailed && (
            <p role="alert" className="text-sm text-red-600">Products failed to load. Refresh the page before adding products or saving this order.</p>
          )}
          {items.map((item) => (
            <div
              key={item._key}
              className="border border-gray-200 rounded-lg p-4 space-y-3"
            >
              <div className="flex items-start gap-3">
                <div className="flex-1 space-y-3">
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-secondary mb-1">
                        Product *
                      </label>
                      <button
                        type="button"
                        onClick={() => openProductModal(item._key)}
                        className="w-full px-3 py-2 text-left border border-gray-200 rounded-lg hover:border-crx-green transition-colors focus:outline-none focus:ring-2 focus:ring-crx-green/20"
                      >
                        {item.product_name ? <>
                          <span>{item.product_name}</span>
                          {products.find((product) => product.id === item.product_id) && <ProductOptionDetails product={products.find((product) => product.id === item.product_id)!} />}
                        </> : (
                          <span className="text-secondary flex items-center gap-2">
                            <Search className="w-4 h-4" />
                            Select product...
                          </span>
                        )}
                      </button>
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-secondary mb-1">
                        Quantity *
                      </label>
                      <Input
                        type="number"
                        step="0.01"
                        value={item.quantity || ''}
                        onChange={(e) =>
                          updateItem(item._key, 'quantity', parseFloat(e.target.value) || 0)
                        }
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                    {/* #2 (Codex round 2 BLOCKER): HIDE price/cost inputs from field
                        staff — a disabled input still renders its value (raw cost +
                        tier sell price) as legible greyed text. */}
                    {!isFieldStaff && (<>
                    <div>
                      <label className="block text-xs font-medium text-secondary mb-1">
                        Price per Unit
                      </label>
                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          step="any"
                          min={0}
                          disabled={priceLater}
                          value={item.price_per_unit || ''}
                          onChange={(e) => {
                            const val = e.target.value ? parseFloat(e.target.value) : 0;
                            const prod = products.find((p) => p.id === item.product_id);
                            const tierPrice = prod ? getTierPrice(prod, customerTier) : 0;
                            const isOverride = Math.abs(val - tierPrice) > 0.001;
                            updateItemFields(item._key, {
                              price_override: isOverride ? val : null,
                              price_per_unit: val,
                            });
                          }}
                          aria-label="Price per unit"
                          // A stated $0 tier price shows as 0.00, not as a missing price.
                          placeholder={item.product_id ? '0.00' : undefined}
                          className={`w-full px-3 py-2 text-sm border rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green ${
                            item.price_override != null
                              ? 'border-amber-400 bg-amber-50'
                              : 'border-gray-200'
                          }`}
                        />
                        {item.price_override != null && (
                          <button
                            onClick={() =>
                              updateItemFields(item._key, { price_override: null })
                            }
                            title={`Reset to tier ${customerTier} price: ${fmtUsd(
                              products.find((p) => p.id === item.product_id)
                                ? getTierPrice(products.find((p) => p.id === item.product_id)!, customerTier)
                                : 0
                            )}`}
                            aria-label="Reset price to catalog"
                            className="p-1.5 rounded text-amber-500 hover:text-amber-700 hover:bg-amber-100 transition-colors shrink-0"
                          >
                            <RotateCcw className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Wave A (ordering-cycle review 2026-08-09): unit cost is
                        display-only. create_direct_order now resolves cost from
                        products.current_cost and discards whatever the payload
                        carries, so an editable field here would show the rep a
                        profit and margin the saved order will not have. Read the
                        catalogue value, do not let it be typed over.
                        Cost is admin-only (Mason, 2026-10-15). */}
                    {isAdmin && (
                    <div>
                      <label className="block text-xs font-medium text-secondary mb-1">
                        Unit Cost
                      </label>
                      <Input
                        type="number"
                        step="0.01"
                        value={item.unit_cost || ''}
                        disabled
                        readOnly
                        title="Cost comes from the product catalog and cannot be edited here. Update the product to change it."
                      />
                    </div>
                    )}
                    </>)}

                    <div>
                      <label className="block text-xs font-medium text-secondary mb-1">
                        Unit Size
                      </label>
                      <Input
                        value={item.unit_size || ''}
                        onChange={(e) => updateItem(item._key, 'unit_size', e.target.value)}
                        placeholder="e.g., 2.5 gal"
                      />
                    </div>

                    {/* Codex round-4 P2: hide per-item Notes in rush/price-later
                        mode — create_rush_order takes only {product_id, qty} per
                        line and never stores item notes, so the field would be
                        silently discarded. */}
                    {!priceLater && (
                      <div>
                        <label className="block text-xs font-medium text-secondary mb-1">
                          Notes
                        </label>
                        <Input
                          value={item.notes || ''}
                          onChange={(e) => updateItem(item._key, 'notes', e.target.value)}
                          placeholder="Item notes..."
                        />
                      </div>
                    )}
                  </div>

                  {(() => {
                    // Early warning only: the database refuses this line on save (ORDER_PRICE_MISSING)
                    const prod = products.find((p) => p.id === item.product_id);
                    if (priceLater || !prod || item.price_per_unit || !isTierPriceMissing(prod, customerTier)) return null;
                    return (
                      <p role="status" className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
                        <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
                        {prod.product_name} has no tier {customerTier} price. Type a price per unit before saving.
                      </p>
                    );
                  })()}

                  {!isFieldStaff && item.product_id && item.quantity > 0 && (
                    <div className="bg-gray-50 rounded-lg p-3 text-sm">
                      <div className="flex flex-wrap gap-x-6 gap-y-1">
                        <div className="flex items-center gap-2">
                          <span className="text-secondary">Total:</span>
                          <span className="font-medium font-mono">
                            {fmtUsd(item.total_price)}
                          </span>
                        </div>
                        {/* #2 (Codex round 2 BLOCKER): never show cost/profit/margin
                            to field staff (driver/applicator) — recalcItem computes
                            real values from product cost/tier price even in rush mode.
                            Cost is admin-only (Mason, 2026-10-15). */}
                        {isAdmin && (<>
                        <div className="flex items-center gap-2">
                          <span className="text-secondary">Profit:</span>
                          <span className={`font-medium font-mono ${item.profit >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>
                            {fmtUsd(item.profit)}
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="text-secondary">Margin:</span>
                          <span className={`font-medium font-mono ${
                            item.net_margin >= 20 ? 'text-emerald-600' : item.net_margin >= 10 ? 'text-amber-600' : 'text-red-600'
                          }`}>
                            {item.net_margin.toFixed(1)}%
                          </span>
                        </div>
                        </>)}
                        {!isFieldStaff && item.price_override != null && (
                          <span className="text-xs text-amber-600 italic">price overridden</span>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                <button
                  onClick={() => removeItem(item._key)}
                  className="p-2 text-red-600 hover:bg-red-50 rounded-lg transition-colors"
                  title="Remove item"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>
          ))}
        </div>
      </Card>

      {/* Order Totals Summary — hidden for field staff (#2 Codex round 2: no pricing/margin) */}
      {!isFieldStaff && validItems.length > 0 && (
        <Card>
          <div className="p-5">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <h3 className="text-sm font-medium text-secondary uppercase tracking-wider">Order Totals</h3>
              <div className="flex flex-wrap items-center gap-6 text-sm">
                <div>
                  <span className="text-secondary mr-2">Total:</span>
                  <span className="font-semibold font-mono text-nav-dark">{fmtUsd(orderTotal)}</span>
                </div>
                {isAdmin && (<>
                <div>
                  <span className="text-secondary mr-2">Profit:</span>
                  <span className={`font-semibold font-mono ${orderProfit >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>
                    {fmtUsd(orderProfit)}
                  </span>
                </div>
                <div>
                  <span className="text-secondary mr-2">Margin:</span>
                  <span className={`font-semibold font-mono ${
                    orderMargin >= 20 ? 'text-emerald-600' : orderMargin >= 10 ? 'text-amber-600' : 'text-red-600'
                  }`}>
                    {orderMargin.toFixed(1)}%
                  </span>
                </div>
                </>)}
              </div>
            </div>
          </div>
        </Card>
      )}

      <Modal
        open={showProductModal}
        onClose={() => setShowProductModal(false)}
        title="Select Product"
        size="large"
      >
        <div className="space-y-4">
          <Input
            value={productSearch}
            onChange={(e) => setProductSearch(e.target.value)}
            placeholder="Search products..."
          />

          <div className="max-h-96 overflow-y-auto space-y-2">
            {filteredProducts.map((product) => {
              const tierPrice = getTierPrice(product, customerTier);
              const inv = inventoryByProduct[product.id];
              const onFloor = inv ? inv.available : 0;
              const netPos = inv ? inv.onOrder + inv.available - inv.prebooked : 0;

              return (
              <button
                key={product.id}
                onClick={() => selectProduct(product)}
                className="w-full text-left p-3 border border-gray-200 rounded-lg hover:border-crx-green hover:bg-gray-50 transition-colors"
              >
                <div className="flex flex-wrap items-center gap-x-2 font-medium text-nav-dark">{product.product_name}<CostAgeDot productId={product.id} /></div>
                <ProductOptionDetails product={product} />
                {product.manufacturer && (
                  <div className="text-xs text-secondary mt-1">{product.manufacturer}</div>
                )}
                <div className="flex items-center gap-4 mt-2 text-xs text-secondary">
                  {product.unit_size && <span>Size: {product.unit_size}</span>}
                  {!isFieldStaff && tierPrice > 0 && (
                    <span className="text-crx-green font-medium">
                      Price:{' '}
                      {new Intl.NumberFormat('en-US', {
                        style: 'currency',
                        currency: 'USD',
                      }).format(tierPrice)}
                    </span>
                  )}
                  <span className={onFloor > 0 ? 'text-blue-600' : 'text-gray-400'}>
                    On Floor: {onFloor.toLocaleString()}
                  </span>
                  <span className={netPos > 0 ? 'text-emerald-600' : netPos < 0 ? 'text-red-600' : 'text-gray-400'}>
                    Net: {netPos.toLocaleString()}
                  </span>
                </div>
              </button>
              );
            })}
          </div>

          {filteredProducts.length === 0 && (
            <div className="text-center py-8 text-secondary">No products found</div>
          )}
        </div>
      </Modal>

      {isPhone && previousNotice(false)}
      {isPhone && (
        <OrderCreateBar placement="bottom" totalDollars={createBarTotal} priceLater={priceLater} saving={saving} onCreate={handleSave} pendingPrevious={showPrevious} onFinishPrevious={handleFinishPrevious} />
      )}
    </div>
  );
}
