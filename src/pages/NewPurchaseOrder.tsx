import { useEffect, useRef, useState , useCallback } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Plus, Trash2, Save } from 'lucide-react';
import Card, { CardHeader } from '../components/ui/Card';
import Button from '../components/ui/Button';
import Input from '../components/ui/Input';
import Skeleton from '../components/ui/Skeleton';
import UnsavedChangesModal from '../components/ui/UnsavedChangesModal';
import { useToast } from '../components/ui/Toast';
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
import { formatUSD as fmt } from '../lib/money';
import type { POItemDraft, Product } from '../types';
import { Sentry } from '../lib/sentry';
import { ProductOptionDetails, type ProductOptionPresentationModel } from '../components/products/ProductOptionPresentation';
import { ProductSearchResultRow } from '../components/products/ProductSearchResultRow';
import { PRODUCT_COLUMNS, withAdminCosts } from '../lib/costFields';
import { costForVendor, fetchPreferredVendorCost } from '../lib/poVendorSuggestion';
import { fetchAllRows, pageWithList } from '../lib/pagedRead';
import { purchaseOrderDraftIdentity, reviewPurchaseOrderCosts, validatePurchaseOrderItems } from '../lib/purchaseOrderDraft';
import { receiptUnitWarning } from '../lib/usableReceiving';

type PickerProduct = Product & ProductOptionPresentationModel;

let keyCounter = 0;
const nextKey = () => `poi_${++keyCounter}`;

export default function NewPurchaseOrder() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { profile } = useAuth();
  const { toast } = useToast();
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
  const fieldsRef = useRef<HTMLFieldSetElement>(null);
  const saveInProgress = useRef<Promise<unknown> | null>(null);
  const pendingWrite = useRef(false);
  const [savedPoId, setSavedPoId] = useState<string | null>(null);
  const [savedPoNumber, setSavedPoNumber] = useState<string | null>(null);
  const [productSearchOpen, setProductSearchOpen] = useState<string | null>(null);
  const [productQuery, setProductQuery] = useState('');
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
  const saveIdem = useIdempotencyKey('save_purchase_order', profile?.id || '');
  const submitIdem = useIdempotencyKey('submit_purchase_order', profile?.id || '');

  const poIntentHash = purchaseOrderDraftIdentity(vendor, expectedDate, notes, savedPoId, items);
  useEffect(() => {
    saveIdem.resetKey();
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
    if (seq !== productLoadSeqRef.current) return;
    if (loadError) {
      Sentry.captureException(loadError, { tags: { source: 'fetch', action: 'load_purchase_order_products' } });
      toast('error', 'Failed to load Products. Retry before creating this purchase order.');
      // Never a short or earlier list.
      setProducts([]);
      setProductsLoadFailed(true);
      setProductsLoading(false);
      return;
    }
    setProducts(prods);
    setProductsLoadFailed(false);
    if (isAdmin) {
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
    const catalog = product.current_cost || 0;
    const suggestion = await fetchPreferredVendorCost(product.id);
    if (!suggestion) return;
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
  const firstItemKey = items[0]?.key ?? '';
  useEffect(() => {
    if (preselectApplied.current || !preselectProductId || products.length === 0) return;
    const prod = products.find((p) => p.id === preselectProductId);
    if (!prod) return;
    preselectApplied.current = true;
    setItems((prev) => prev.map((i, idx) => (idx === 0
      ? { ...i, product_id: prod.id, unit_cost: String(prod.current_cost || ''), unit_size: prod.inventory_unit?.trim() || prod.unit_size || '', costFromAdmin: isAdmin } : i)));
    if (prod.vendor && !vendorRef.current) setVendor(vendorRef.current = prod.vendor);
    if (isAdmin) void suggestPreferredVendorCost(firstItemKey, prod);
  }, [products, preselectProductId, isAdmin, firstItemKey, suggestPreferredVendorCost]);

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
    setProductQuery('');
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
    if (saveInProgress.current) return;
    if (productsLoadFailed) {
      toast('error', 'Products could not be loaded. Use Retry before saving this purchase order.');
      return;
    }
    if (!vendor.trim()) {
      toast('error', 'Please enter a vendor name');
      return;
    }
    const validation = validatePurchaseOrderItems(items, products, fieldsRef.current?.querySelectorAll('input[type="number"]'));
    if ('error' in validation) {
      toast('error', validation.error);
      return;
    }
    const { validItems } = validation;
    if (validItems.length === 0) {
      toast('error', 'Add at least one item with a product and quantity');
      return;
    }

    const costs = isAdmin ? reviewPurchaseOrderCosts(validItems, items, products) : {};
    if (costs.error) {
      toast('error', costs.error);
      return;
    }
    if (costs.warning) toast('warning', costs.warning);

    if (!profile) {
      toast('error', 'Please wait for profile to load');
      return;
    }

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
          const idemKey = saveIdem.getKey();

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
            pendingWrite.current = !isDefinitiveRpcRejection(error);
            throw error;
          }

          const result = assertRpcResult<{ po_id: string; po_number?: string }>(data, 'save_purchase_order');
          poId = result.po_id;
          if (!poId) throw new Error('Purchase order save did not return an ID');
          if (!result.po_number) throw new Error('Purchase order save did not return its allocated number');
          poNumber = result.po_number;
          pendingWrite.current = false;
          saveIdem.resetKey();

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
          const submitKey = submitIdem.getKey();
          pendingWrite.current = true;
          const { data: submitData, error: submitError } = await supabase.rpc('submit_purchase_order', {
            p_po_id: poId,
            p_performed_by: profile.id,
            p_idempotency_key: submitKey,
          });
          if (submitError) {
            pendingWrite.current = !isDefinitiveRpcRejection(submitError);
            throw submitError;
          }
          assertRpcResult<{ po_id: string; status: string }>(submitData, 'submit_purchase_order');
          pendingWrite.current = false;
          submitIdem.resetKey();
        }

        setIsDirty(false);
        skipUnsavedPromptRef.current = true;
        navigate(`/purchase-orders/${poId}`, { replace: true });

        return { poNumber, isFirstSave };
      },
      toast,
      successMessage: submitStatus === 'submitted'
        ? 'Purchase order submitted'
        : !savedPoId ? 'Draft created' : 'Draft saved',
      setLoading: setSaving,
      sentryTag: 'save_purchase_order',
    });
    saveInProgress.current = write;
    await write.finally(() => { saveInProgress.current = null; });
  };

  const filteredProducts = products.filter((p) => {
    if (!productQuery.trim()) return true;
    const q = productQuery.toLowerCase();
    return (
      p.product_name.toLowerCase().includes(q) ||
      (p.sku && p.sku.toLowerCase().includes(q)) ||
      (p.vendor && p.vendor.toLowerCase().includes(q))
    );
  });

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
      <fieldset ref={fieldsRef} disabled={saving} className="min-w-0 space-y-4">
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

      <Card padding={false}>
        <div className="p-5">
          <div className="flex items-center justify-between mb-4">
            <CardHeader title="Line" accent="Items" />
            <Button
              variant="ghost"
              size="sm"
              icon={<Plus className="w-3 h-3" />}
              showChevron={false}
              onClick={addItem}
            >
              Add Item
            </Button>
          </div>

          {productsLoadFailed && (
            <p role="alert" className="px-4 pt-3 text-sm text-red-600">
              Products could not be loaded. This purchase order cannot be saved until they load.
              <button
                type="button"
                onClick={() => { setProductsLoading(true); fetchProducts(); }}
                className="ml-2 font-medium text-red-700 underline hover:text-red-800"
              >
                Retry
              </button>
            </p>
          )}

          {items.length === 0 ? (
            <p className="text-sm text-secondary text-center py-6">
              No items added.{' '}
              <button onClick={addItem} className="text-crx-green hover:underline font-medium">
                Add one
              </button>
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-gray-100 text-left text-xs text-secondary uppercase tracking-wide">
                    <th className="px-4 py-3 font-medium min-w-[220px]">Product</th>
                    <th className="px-4 py-3 font-medium w-28">Qty</th>
                    {isAdmin && <th className="px-4 py-3 font-medium w-32">Unit Cost</th>}
                    <th className="px-4 py-3 font-medium w-24">Unit</th>
                    {isAdmin && <th className="px-4 py-3 font-medium w-32">Line Total</th>}
                    <th className="px-4 py-3 font-medium w-10" />
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => {
                    const prod = products.find((p) => p.id === item.product_id);
                    const unitCost = parsePurchaseOrderUnitCostDollars(item.unit_cost);
                    return (
                      <tr key={item.key} className="border-b border-gray-50 hover:bg-crx-green-tint transition-colors">
                        <td className="px-4 py-3">
                          {prod ? (
                            <button
                              onClick={() => {
                                setProductSearchOpen(item.key);
                                setProductQuery('');
                              }}
                              className="text-left"
                            >
                              <p className="font-medium text-nav-dark">{prod.product_name}</p>
                              <ProductOptionDetails product={prod} />
                              <span className="block text-xs text-amber-800">{receiptUnitWarning(item.unit_size, prod.inventory_unit)}</span>
                            </button>
                          ) : (
                            <button
                              onClick={() => {
                                setProductSearchOpen(item.key);
                                setProductQuery('');
                              }}
                              className="text-crx-green hover:underline font-medium text-sm"
                            >
                              Select Product
                            </button>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <input
                            type="number"
                            aria-label={`Quantity for ${prod?.product_name || 'line'}`}
                            value={item.quantity_ordered}
                            onChange={(e) => updateItem(item.key, 'quantity_ordered', e.target.value)}
                            min="0"
                            step="any"
                            className="w-full px-2 py-1.5 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-crx-green/30 focus:border-crx-green"
                          />
                        </td>
                        {isAdmin && (
                        <td className="px-4 py-3">
                          <input
                            type="text"
                            inputMode="decimal"
                            aria-label={`Unit cost for ${prod?.product_name || 'line'}`}
                            // A chosen product with a blank or bad cost is announced as invalid, and the totals show "—" (#2683).
                            aria-invalid={!!item.product_id && unitCost === null}
                            value={item.unit_cost}
                            onChange={(e) => updateItem(item.key, 'unit_cost', e.target.value)}
                            className={`w-full px-2 py-1.5 text-sm border rounded-lg focus:outline-none focus:ring-1 focus:ring-crx-green/30 focus:border-crx-green ${item.product_id && unitCost === null ? 'border-red-400' : 'border-gray-200'}`}
                          />
                        </td>
                        )}
                        <td className="px-4 py-3">
                          <input
                            type="text"
                            value={item.unit_size}
                            onChange={(e) => updateItem(item.key, 'unit_size', e.target.value)}
                            className="w-full px-2 py-1.5 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-crx-green/30 focus:border-crx-green"
                            placeholder="Gal"
                          />
                        </td>
                        {isAdmin && (
                        <td className="px-4 py-3 font-mono text-nav-dark">
                          {unitCost === null ? '—' : fmt(purchaseOrderCentsToDollars(
                            purchaseOrderLineTotalCents(Number(item.quantity_ordered), unitCost)))}
                        </td>
                        )}
                        <td className="px-4 py-3">
                          {items.length > 1 && (
                            <button
                              onClick={() => removeItem(item.key)}
                              className="p-1 rounded text-gray-400 hover:text-red-500 hover:bg-red-50 transition-colors"
                              aria-label="Remove line item"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                {isAdmin && (
                <tfoot>
                  <tr className="border-t border-gray-200">
                    <td colSpan={4} className="px-4 py-3 text-right font-medium text-secondary">
                      Total
                    </td>
                    <td className="px-4 py-3 font-mono font-semibold text-nav-dark">
                      {items.some((i) => i.product_id && parsePurchaseOrderUnitCostDollars(i.unit_cost) === null) ? '—' : fmt(totalCost)}
                    </td>
                    <td />
                  </tr>
                </tfoot>
                )}
              </table>
            </div>
          )}
        </div>
      </Card>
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
          disabled={saving || productsLoadFailed}
        >
          {savedPoId ? 'Save Draft' : 'Save as Draft'}
        </Button>
        <Button
          onClick={() => handleSave('submitted')}
          disabled={saving || productsLoadFailed}
        >
          {saving ? 'Saving...' : 'Submit PO'}
        </Button>
      </div>

      {productSearchOpen && !saving && (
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
                className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green mb-3"
                placeholder="Search by name, SKU, or vendor..."
                // eslint-disable-next-line jsx-a11y/no-autofocus -- search input in just-opened picker; user expects to type immediately
                autoFocus
              />
              <div className="max-h-64 overflow-y-auto divide-y divide-gray-50">
                {filteredProducts.length === 0 ? (
                  <p className="text-sm text-secondary py-4 text-center">
                    {productsLoadFailed ? 'Products could not be loaded. Close this and use Retry.' : 'No products found'}
                  </p>
                ) : (
                  filteredProducts.map((p) => (
                    <ProductSearchResultRow
                      key={p.id}
                      product={p}
                      onClick={() => assignProduct(productSearchOpen, p)}
                      trailing={isAdmin ? fmt(p.current_cost || 0) : undefined}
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

      <UnsavedChangesModal
        open={blocker.state === 'blocked'}
        onStay={() => blocker.reset?.()}
        onLeave={() => blocker.proceed?.()}
      />
    </div>
  );
}
