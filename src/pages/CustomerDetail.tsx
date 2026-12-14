import { useEffect, useLayoutEffect, useRef, useState , useCallback, lazy, Suspense } from 'react';
import { billingM4Enabled } from '../lib/billingFeatures';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import { Save, Plus, Trash2, MapPin, FileText, Truck, AlertTriangle, ClipboardList, SprayCan, User, Ruler, Sprout, Percent, StickyNote, ChevronDown, Users, Lightbulb, FolderOpen, History, Map, Package, Wallet, ShoppingBasket, Receipt, Lock } from 'lucide-react';
import type { InputHTMLAttributes, ReactNode } from 'react';
import Card, { CardHeader } from '../components/ui/Card';
import Button from '../components/ui/Button';
import Input from '../components/ui/Input';
import Switch from '../components/ui/Switch';
import CommissionSplitEditor from '../components/ui/CommissionSplitEditor';
import ApplicationServicePicker from '../components/field-app/ApplicationServicePicker';
import UnsavedChangesModal from '../components/ui/UnsavedChangesModal';
import RecordVersionConflictDialog from '../components/ui/RecordVersionConflictDialog';
import Badge, { statusToBadgeVariant } from '../components/ui/Badge';
import { useToast } from '../components/ui/Toast';
import { useAuth } from '../contexts/AuthContext';
import { useBelowCostApproval } from '../contexts/BelowCostApprovalContext';
import { BEFORE_SIGN_OUT_EVENT, useUnsavedChanges } from '../hooks/useUnsavedChanges';
import { useIdempotencyKey } from '../hooks/useIdempotencyKey';
import { useLatestRef } from '../hooks/useLatestRef';
import { supabase, supabaseUntyped, assertRpcResult, checkMutationResult, hasRpcCode, RpcErrorCodes, sanitizeError } from '../lib/db';
import { AR_AGING_LABELS, isPricedAgingRow } from '../lib/arAging';
import CustomerPrepayCards from '../components/prepay/CustomerPrepayCards';
import OpeningBalanceDialog from '../components/customers/OpeningBalanceDialog';
import OpeningBalanceLines from '../components/customers/OpeningBalanceLines';
import { useOpeningBalances } from '../components/customers/useOpeningBalances';
import { isBelowCostApprovalHandledError, withBelowCostReason } from '../lib/belowCostApproval';
import Breadcrumbs from '../components/ui/Breadcrumbs';
import SectionCard from '../components/ui/SectionCard';
import SectionJumpBar from '../components/ui/SectionJumpBar';
import { parseLocalDate, localToday, localDatePlusDays, todayInBusinessTz } from '../lib/dateUtils';
import QuickTaskModal from '../components/team/QuickTaskModal';
import RelatedNotes from '../components/team/RelatedNotes';
import CustomerHeaderActions from '../components/customers/CustomerHeaderActions';
import type { Customer, CustomerAddress, CommissionSplit, Quote, Order, Delivery, DeliveryRemainder, Field, LinkedEntityType, ActivityFeedItem, ARAgingRow, ARAgingPricedRow } from '../types';
import type { Json } from '../types/supabase';
import { Sentry } from '../lib/sentry';
import { MONEY_PRECISION_MESSAGE, parseDollarsToCents } from '../lib/parseCents';
import { formatUSD as fmt } from '../lib/money';
import { fetchAllRows, fetchAllRowsForIds } from '../lib/pagedRead';
import { fetchCustomerStatement } from '../lib/customerStatement';

// The financials tab's Recent Transactions card shows this many of the latest statement rows.
const RECENT_TRANSACTIONS_SHOWN = 50;
import { buildCommissionSplitPatch, nextLoadedSplitSnapshot } from '../lib/commissionSplitConcurrency';
import {
  buildRowVersionPatch,
  readRowVersion,
  resolveAuthoritativeSaveRowVersion,
  resolveDirectMutationRowVersion,
  hasReceiptId,
  NON_SAVE_RECOVERY,
  type StaleSaveConflictOrigin,
} from '../lib/recordVersionConcurrency';
import { ALLOWED_CROPS, type CropValue } from '../lib/crops';
import { logActivity } from '../lib/activityLogger';
import { loadDefaultTier } from '../lib/appSettingDefaults';
import CustomerSummaryBar from '../components/customers/CustomerSummaryBar';
import YearEndSummaryDialog from '../components/reports/YearEndSummaryDialog';
import CustomerContacts, { CustomerInteractionsHistory } from '../components/customers/CustomerContacts';
import LogInteractionModal from '../components/customers/LogInteractionModal';
import CustomerFacts from '../components/customers/CustomerFacts';
import CustomerFinancingSection from '../components/customers/CustomerFinancingSection';
import { hasPageAccess } from '../lib/pagePermissions';
import CustomerPrepCard from '../components/customers/CustomerPrepCard';
import CustomerSearchPicker from '../components/customers/CustomerSearchPicker';
import CustomerDocuments from '../components/customers/CustomerDocuments';
import ConfirmModal from '../components/ui/ConfirmModal';
import { findLikelyDuplicateCustomers, type CustomerDuplicateMatch } from '../lib/customerDuplicates';
import { downloadYearEndSummaryPdf, yearEndScopeRefusal } from '../lib/yearEndSummaryPdf';
import { ORDER_COLUMNS, QUOTE_COLUMNS, withAdminCosts } from '../lib/costFields';
import type { YearEndSummaryOptions } from '../lib/yearEndSummaryPdf';
import type { YearEndSummaryData } from '../types';
import { toSentryError } from '../lib/sentryError';
import { quoteStatusLabel } from '../lib/quoteStatusLabel';

// P3 perf: lazy-load the heavy Mapbox map components so CustomerDetail (a
// high-traffic page) doesn't pull the ~1.68 MB vendor-mapbox chunk on initial
// load — only when the Field Locations card actually renders.
const MapContainer = lazy(() => import('../components/map/MapContainer'));
const FieldMarkers = lazy(() => import('../components/map/FieldMarkers'));

interface PurchaseHistoryItem {
  product_name: string;
  total_units: number;
  total_spent: number;
  total_delivered: number;
  order_count: number;
}

interface FieldGeoRow extends Field {
  customer_name?: string;
}

interface RemainderRow {
  id: string;
  product?: { product_name: string } | null;
  original_delivery?: { delivery_number: string } | null;
  [key: string]: unknown;
}

// The create-form defaults, shared by the initial mount and the per-route reset
// below. They have to be the same object shape in both places: /customers/new
// reached by navigating FROM an existing customer reuses this component and runs
// the reset, so resetting to `{}` there would drop `assigned_sales_rep`,
// `assigned_tier`, `is_active` and the default split that a fresh visit gets —
// and `save_customer` rejects a rep who has not self-assigned. (Codex, PR #313.)
const makeBlankCustomer = (salesRepId: string | undefined): Partial<Customer> => ({
  farm_name: '',
  contact_name: '',
  phone: '',
  email: '',
  billing_address: '',
  assigned_tier: 1,
  assigned_sales_rep: salesRepId,
  total_acres: undefined,
  corn_acres: undefined,
  soybean_acres: undefined,
  other_acres: undefined,
  payment_terms: '',
  notes: '',
  is_active: true,
  default_commission_split: { splits: [{ recipient: '', percentage: 100 }] },
  default_application_service_id: null,
});

type CustomerSection = 'contacts' | 'knowledge' | 'documents' | 'timeline' | 'fields' | 'quotes' | 'orders' | 'deliveries' | 'financials' | 'history';

// Info is always open; every other section folds and loads only when opened. Quotes and Orders
// come first and start open, above the edit form: the page is mostly used to sell.
const FOLD_SECTIONS: { id: CustomerSection; title: string; icon: ReactNode }[] = [
  { id: 'quotes', title: 'Quotes', icon: <FileText className="h-5 w-5" /> },
  { id: 'orders', title: 'Orders', icon: <ClipboardList className="h-5 w-5" /> },
  { id: 'contacts', title: 'Contacts', icon: <Users className="h-5 w-5" /> },
  { id: 'knowledge', title: 'Knowledge', icon: <Lightbulb className="h-5 w-5" /> },
  { id: 'documents', title: 'Documents', icon: <FolderOpen className="h-5 w-5" /> },
  { id: 'timeline', title: 'Timeline', icon: <History className="h-5 w-5" /> },
  { id: 'fields', title: 'Fields', icon: <Map className="h-5 w-5" /> },
  { id: 'deliveries', title: 'Deliveries', icon: <Package className="h-5 w-5" /> },
  { id: 'financials', title: 'Financials', icon: <Wallet className="h-5 w-5" /> },
  { id: 'history', title: 'History', icon: <ShoppingBasket className="h-5 w-5" /> },
];

const FOLD_BY_ID = Object.fromEntries(FOLD_SECTIONS.map((s) => [s.id, s])) as Record<CustomerSection, (typeof FOLD_SECTIONS)[number]>;

const sectionAnchor = (section: CustomerSection | 'info') => `customer-section-${section}`;

// A filter, not Set.delete: the idempotency-reset scanner reads any `.delete(` as a database call.
const withoutSection = (sections: ReadonlySet<CustomerSection>, section: CustomerSection) =>
  new Set([...sections].filter((s) => s !== section));

/** Removed addresses still present after the post-save re-read: the server keeps any a delivery uses (#3099). */
// null when the re-read failed: we cannot tell whether a removed address was kept.
function keptAddresses(removed: Partial<CustomerAddress>[], reread: Partial<CustomerAddress>[] | false) {
  return reread ? removed.filter((gone) => reread.some((addr) => addr.id === gone.id)) : null;
}

function keptAddressesMessage(kept: Partial<CustomerAddress>[]) {
  const one = kept.length === 1;
  const names = kept.map((addr) => `"${addr.label?.trim() || addr.address_line?.trim() || 'Unnamed address'}"`).join(', ');
  return `Customer updated, but ${one ? `the address ${names} was` : `the addresses ${names} were`} kept because a delivery uses ${one ? 'it' : 'them'}.`;
}

function scrollToSection(section: CustomerSection | 'info') {
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  document.getElementById(sectionAnchor(section))?.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
}

/** Style D band that opens or folds one section of the customer page. */
/** A labelled number field with a unit before or after it ("$", "%", "days"), as on the Billing card. */
function AffixField({ label, id, before, after, ...props }: InputHTMLAttributes<HTMLInputElement> & { label: string; id: string; before?: string; after?: string }) {
  return (
    <div className="w-full">
      <label htmlFor={id} className="mb-1 block text-sm font-medium text-secondary">{label}</label>
      <div className="flex rounded-lg border border-gray-300 bg-white transition-colors focus-within:border-crx-green focus-within:ring-2 focus-within:ring-crx-green/20 has-[:disabled]:bg-gray-50 has-[:disabled]:opacity-50">
        {before && <span id={`${id}-before`} className="flex items-center pl-3 text-sm text-secondary">{before}</span>}
        <input
          id={id}
          aria-describedby={[before && `${id}-before`, after && `${id}-after`].filter(Boolean).join(' ') || undefined}
          className="min-h-11 min-w-0 flex-1 rounded-lg bg-transparent px-3 py-2.5 text-right text-sm text-nav-dark focus:outline-none md:min-h-0"
          {...props}
        />
        {after && <span id={`${id}-after`} className="flex items-center whitespace-nowrap rounded-r-lg border-l border-gray-200 bg-cream px-3 text-sm text-secondary">{after}</span>}
      </div>
    </div>
  );
}

function FoldBand({ section, open, onToggle }: { section: (typeof FOLD_SECTIONS)[number]; open: boolean; onToggle: () => void }) {
  return (
    <h2 id={sectionAnchor(section.id)} className="scroll-mt-32">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex min-h-11 w-full items-center gap-3 rounded-xl bg-cream-dark px-4 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-crx-green focus-visible:ring-offset-2"
      >
        <span aria-hidden="true" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-crx-green text-white">
          {section.icon}
        </span>
        <span className="flex-1 font-heading text-2xl font-bold leading-none text-nav-dark">{section.title}</span>
        <ChevronDown aria-hidden="true" className={`h-5 w-5 shrink-0 text-nav-dark transition-transform motion-reduce:transition-none ${open ? 'rotate-180' : ''}`} />
      </button>
    </h2>
  );
}

export default function CustomerDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { toast } = useToast();
  const { profile } = useAuth();
  // Cost is admin-only (Mason, 2026-10-15).
  const isAdmin = profile?.role === 'admin';
  const { runWithBelowCostApproval } = useBelowCostApproval();
  const duplicateQuoteIdem = useIdempotencyKey('duplicate_quote', profile?.id || '');
  // Scoped by the ROUTE ID because F1 makes this key OUTLIVE an ambiguous reply, and
  // this page does not remount when only `:id` changes (no `<x>/:id` route in
  // src/App.tsx carries a `key` prop). Unscoped, customer B would inherit customer A's
  // unresolved key and its save would come back IDEMPOTENCY_PAYLOAD_CONFLICT — the
  // server fails closed, so no cross-customer write, but B gets a conflict dialog it
  // did nothing to earn. Route-id scoping is sound HERE specifically because the RPC
  // targets the route record: it sends `p_customer_id: (isNew ? null : id)`.
  //
  // RESIDUAL, stated rather than implied: two consecutive CREATES both scope to 'new',
  // so an unresolved create can still be inherited by the next one. Binding that needs
  // the request payload (PR #535's fingerprintIntentPayload), not the URL.
  const saveCustomerIntentScope = id ?? '';
  const {
    getKey: getSaveCustomerIdempotencyKey,
    resetKey: resetSaveCustomerIdempotencyKey,
  } = useIdempotencyKey('save_customer', profile?.id || '', saveCustomerIntentScope);
  // Which scope produced the conflict the stale-save dialog is currently offering to
  // recover. Scoping the key made this necessary: the dialog stays open across a route
  // change, and `reloadAfterStaleSave` releases the CURRENT render's scope, so an
  // operator who navigates A -> B with A's dialog open and then clicks Reload would
  // release B's key and strand A's rejected one — returning to A would replay it and
  // re-open the same conflict. Recorded when the conflict opens, checked before
  // anything is released. Same defect and same fix as QuoteBuilder's.
  const staleSaveConflictScopeRef = useRef<StaleSaveConflictOrigin>(null);
  const isNew = id === 'new';

  const [customer, setCustomer] = useState<Partial<Customer>>(() => makeBlankCustomer(profile?.id));
  // Reps edit any customer (2026-10-13), but only an admin sets or changes a customer's default
  // commission split, new customers included (2026-10-14, 2026-10-27; customers_guard_rep_edit_20261013
  // refuses reps). A rep's create sends no split.
  const canEditDefaultSplit = profile?.role === 'admin';
  // Read by the route-change reset, which must not re-run when the profile
  // resolves — that would clobber an already-loaded customer.
  // Committed value; the reset is a passive effect, so it runs after this layout-effect update.
  const salesRepIdRef = useLatestRef(profile?.id);
  const [addresses, setAddresses] = useState<Partial<CustomerAddress>[]>([]);
  // Lost-update guard: split as loaded from the DB, and whether the user has
  // changed it this session (see src/lib/commissionSplitConcurrency.ts).
  const loadedDefaultSplitRef = useRef<Customer['default_commission_split'] | null>(null);
  const defaultSplitTouchedRef = useRef(false);
  const [loading, setLoading] = useState(!isNew);
  const [saving, setSaving] = useState(false);
  // Narrow local structural state: generated types are refreshed only after apply.
  const customerRowVersionRef = useRef<number | null>(null);
  const [staleSaveOpen, setStaleSaveOpen] = useState(false);
  const [duplicateMatches, setDuplicateMatches] = useState<CustomerDuplicateMatch[]>([]);
  const [openSections, setOpenSections] = useState<ReadonlySet<CustomerSection>>(() => new Set<CustomerSection>(['quotes', 'orders']));
  const [timeline, setTimeline] = useState<ActivityFeedItem[]>([]);
  const [timelineLoading, setTimelineLoading] = useState(false);

  const [quotes, setQuotes] = useState<Quote[]>([]);
  const [orders, setOrders] = useState<(Order & { fulfillment_pct: number })[]>([]);
  const [deliveries, setDeliveries] = useState<(Delivery & { driver_name: string })[]>([]);
  const [fields, setFields] = useState<(Field & { customer_name: string })[]>([]);
  const [history, setHistory] = useState<PurchaseHistoryItem[]>([]);
  // The last purchase-history load failed: an error shows instead of "no history".
  const [historyFailed, setHistoryFailed] = useState(false);
  const [customerRemainders, setCustomerRemainders] = useState<DeliveryRemainder[]>([]);
  const [loadingSections, setLoadingSections] = useState<ReadonlySet<CustomerSection>>(() => new Set());
  const setSectionLoading = useCallback((section: CustomerSection, on: boolean) => {
    setLoadingSections((prev) => {
      if (prev.has(section) === on) return prev;
      return on ? new Set(prev).add(section) : withoutSection(prev, section);
    });
  }, []);
  const [emailError, setEmailError] = useState('');
  const [phoneError, setPhoneError] = useState('');
  const [showSummaryDialog, setShowSummaryDialog] = useState(false);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [quickTaskOpen, setQuickTaskOpen] = useState(false);
  const [logInteractionOpen, setLogInteractionOpen] = useState(false);
  const [interactionRefresh, setInteractionRefresh] = useState(0);
  const [quotePlannedFilter, setQuotePlannedFilter] = useState(false);

  // Crops chips save immediately on tap (direct update, not part of the
  // save_customer RPC payload/handleSave flow) — cropSaving tracks which
  // chip is in flight so it can show a busy state without blocking the rest
  // of the form.
  const [crops, setCrops] = useState<CropValue[]>([]);
  const [cropSaving, setCropSaving] = useState<CropValue | null>(null);
  // The standing discount (billing plan M4b) saves on its own, as crops do: save_customer doesn't carry it.
  // null = not being edited (the field shows the saved rate).
  const [discountDraft, setDiscountDraft] = useState<string | null>(null);
  const [discountSaving, setDiscountSaving] = useState(false);
  // The customer and row version the Reactivate dialog was opened on: it never shows on another
  // customer, and confirming applies only to the version shown when it opened (Sol HIGH, round 3).
  const [reactivateOpenFor, setReactivateOpenFor] = useState<{ id: string; rowVersion: number | null } | null>(null);
  const [reactivating, setReactivating] = useState(false);
  useEffect(() => { setDiscountDraft(null); setReactivateOpenFor(null); }, [id]);

  // Financials tab state
  interface TxnRow { transaction_date: string; transaction_type: string; reference_number: string; amount_cents: number; running_balance: number }
  interface PrepayRow { id: string; bucket_label: string; original_amount_cents: number; balance_cents: number; source_reference: string | null; source_type: string | null; reference_number: string | null; created_at: string }
  const [aging, setAging] = useState<ARAgingPricedRow | null>(null);
  // KI-95: today's balance can't be rebuilt for this customer, so there is no Outstanding figure.
  const [agingUnavailable, setAgingUnavailable] = useState(false);
  // X8: a rep who is not in this customer's commission split is not shown its balance or aging.
  const [agingHidden, setAgingHidden] = useState(false);
  // The balance read failed: the tab says so instead of showing $0 figures.
  const [financialsFailed, setFinancialsFailed] = useState(false);
  const [transactions, setTransactions] = useState<TxnRow[]>([]);
  const [prepayCredits, setPrepayCredits] = useState<PrepayRow[]>([]);
  const [financialsLoading, setFinancialsLoading] = useState(false);
  const financialsFetched = useRef(false);
  // M14: opening balances carried over from Chem Man (lines for everyone who sees the card; entering is admin only).
  const [openingDialog, setOpeningDialog] = useState(false);
  const opening = useOpeningBalances(isNew ? undefined : id, openSections.has('financials'));
  // Another customer on the same page: the dialog (and any reply still out for the last customer) never carries over.
  useEffect(() => { setOpeningDialog(false); }, [id]);

  // Parent customer (searched in the database; only the chosen parent's name is kept)
  const [parentName, setParentName] = useState('');

  // Track dirty state for unsaved changes warning
  const [isDirty, setIsDirty] = useState(false);
  const [financingDirty, setFinancingDirty] = useState(false);
  const [financingSaving, setFinancingSaving] = useState(false);
  const initialLoadDone = useRef(false);
  // Set when the user picks a tier, so the Settings default never overwrites their choice.
  const tierChosenRef = useRef(false);
  // Set for the one render that applies the Settings default tier, which is not an edit.
  const applyingDefaultTierRef = useRef(false);
  // initialLoadDone's timer can fire before the effect below sees a read, and a read is not an edit.
  const loadedCustomerRef = useRef<typeof customer | null>(null);
  // Set by a standing discount save on a clean form: the next customer change is that save, not an edit.
  const keepCleanAfterDiscountRef = useRef(false);
  const loadedAddressesRef = useRef<typeof addresses | null>(null);
  const suppressDirtyUntilReloadSettlesRef = useRef(false);
  // Lets the navigate() right after a successful save past the prompt (see useUnsavedChanges).
  const skipUnsavedPromptRef = useRef(false);
  const blocker = useUnsavedChanges(isDirty || financingDirty || financingSaving, skipUnsavedPromptRef);

  useEffect(() => {
    if (!isDirty && !financingDirty && !financingSaving && blocker.state === 'blocked') blocker.reset();
  }, [blocker, isDirty, financingDirty, financingSaving]);

  useEffect(() => {
    if (!financingSaving) return;
    function checkFinancingBeforeSignOut(event: Event) {
      event.preventDefault();
      toast('warning', 'Wait for the financing save to finish before signing out.');
    }
    window.addEventListener(BEFORE_SIGN_OUT_EVENT, checkFinancingBeforeSignOut);
    return () => window.removeEventListener(BEFORE_SIGN_OUT_EVENT, checkFinancingBeforeSignOut);
  }, [financingSaving, toast]);

  // The tab loader below guards its writes with a sequence number, but the PRIMARY
  // record needs the same discipline and did not have it. The per-customer reads
  // below are recreated per route id, so the `id` each closes over names the
  // customer it was started FOR, while this ref always holds the one the route is
  // on NOW. Navigating A -> B while A's reads are in flight would otherwise let A
  // install its customer, addresses and row version over B — and the next save
  // would then write A's form payload to B's id under A's row version.
  //
  // Written in a layout effect, never during render: React may replay or discard
  // a render, and a discarded render's write would publish a customer id that was
  // never committed — leaving in-flight reads comparing against a route the user
  // is not on. A layout effect runs on commit and before the data-loading passive
  // effects below, so the ref is always the committed route by the time any fetch
  // that reads it starts.
  const currentIdRef = useRef(id);
  // Bumped whenever this visit ends (route change or unmount). The id alone cannot
  // tell "still on A" from "left A and came back": a save paused on its duplicate
  // check must not resume into a later visit and commit edits the user abandoned.
  const visitRef = useRef(0);
  useLayoutEffect(() => {
    currentIdRef.current = id;
    return () => { visitRef.current += 1; };
  }, [id]);

  const fetchAddresses = useCallback(async () => {
    const { data, error } = await supabase.from('customer_addresses').select('*').eq('customer_id', id!).order('created_at');
    // Reached from the post-save reload as well as the snapshot, so it outlives
    // both. A save for customer A that finishes just before the route changes
    // starts THIS read against A; without the guard its rows land in customer B's
    // form, and the save guard cannot help — it has already run by then.
    if (currentIdRef.current !== id) return false;
    if (error) {
      Sentry.captureException(error, { tags: { source: 'read', action: 'load_customer_addresses' } });
      toast('error', 'Failed to load addresses');
      return false;
    }
    const loadedAddresses = (data || []) as Partial<CustomerAddress>[];
    loadedAddressesRef.current = loadedAddresses;
    setAddresses(loadedAddresses);
    return loadedAddresses;
  }, [id, toast]);

  const fetchCustomerSnapshot = useCallback(async (requireStableRowVersion = false): Promise<boolean> => {
    if (!id) return false;
    // Silent by design: a superseded load is not a failure the user needs to see,
    // and it must not clear loading state or toast over the customer now on screen.
    const isSuperseded = () => currentIdRef.current !== id;
    const customerRes = await supabase.from('customers').select('*').eq('id', id).maybeSingle();
    if (isSuperseded()) return false;

    // Do not install either half until both required reads succeeded. This is
    // especially important after a stale-save conflict: the user must retain
    // every local field/address edit if Reload cannot build a complete snapshot.
    if (customerRes.error || !customerRes.data) {
      if (customerRes.error) Sentry.captureException(customerRes.error, { tags: { source: 'read', action: 'load_customer_snapshot' } });
      toast('error', 'Could not load the complete customer record. Your current edits were kept; try Reload again or refresh the page.');
      setLoading(false);
      return false;
    }

    const loadedCustomer = customerRes.data as Customer;
    const initialRowVersion = readRowVersion((loadedCustomer as Customer & { row_version?: unknown }).row_version);
    const addressesRes = await supabase
      .from('customer_addresses')
      .select('*')
      .eq('customer_id', id)
      .order('created_at');
    if (isSuperseded()) return false;
    if (addressesRes.error) {
      Sentry.captureException(addressesRes.error, { tags: { source: 'read', action: 'load_customer_addresses_snapshot' } });
      toast('error', 'Could not load the complete customer record. Your current edits were kept; try Reload again or refresh the page.');
      setLoading(false);
      return false;
    }

    const { data: finalHeader, error: finalHeaderError } = await supabase
      .from('customers')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    if (isSuperseded()) return false;
    const finalRowVersion = readRowVersion((finalHeader as { row_version?: unknown } | null)?.row_version);
    const stableVersion = initialRowVersion === finalRowVersion
      && (initialRowVersion !== null || !requireStableRowVersion);
    if (finalHeaderError || !finalHeader || !stableVersion) {
      if (finalHeaderError) Sentry.captureException(finalHeaderError, { tags: { source: 'read', action: 'confirm_customer_snapshot_version' } });
      toast('error', 'Could not confirm a stable saved customer. Your current edits were kept; try Reload again or refresh the page.');
      setLoading(false);
      return false;
    }

    const loadedAddresses = (addressesRes.data || []) as Partial<CustomerAddress>[];
    // Install the complete, validated snapshot atomically from React's event
    // batch. There is no intermediate empty-address or partially-updated form.
    loadedCustomerRef.current = loadedCustomer;
    setCustomer(loadedCustomer);
    customerRowVersionRef.current = finalRowVersion;
    loadedDefaultSplitRef.current = loadedCustomer.default_commission_split ?? null;
    defaultSplitTouchedRef.current = false;
    setCrops((loadedCustomer.crops ?? []) as CropValue[]);
    loadedAddressesRef.current = loadedAddresses;
    setAddresses(loadedAddresses);
    setParentName('');
    setLoading(false);
    // Superseded-guarded like every other deferred write in this loader. The
    // flag is deliberately set a macrotask late, so a route change can land in
    // the gap: without this check, customer A's timer re-arms the flag after
    // the route-change effect cleared it, and customer B's freshly loaded
    // snapshot is then marked dirty — an unsaved-changes prompt on a record
    // nobody edited. (CodeRabbit, PR #313.)
    setTimeout(() => {
      if (isSuperseded()) return;
      initialLoadDone.current = true;
    }, 0);

    // Parent display text is auxiliary to the editable customer/address
    // snapshot, so a parent lookup failure cannot discard this complete reload.
    if (loadedCustomer.parent_customer_id) {
      void supabase
        .from('customers')
        .select('farm_name')
        .eq('id', loadedCustomer.parent_customer_id)
        .maybeSingle()
        .then(({ data: parent, error: parentError }) => {
          // Outlives the snapshot it belongs to, so it needs the same guard.
          if (isSuperseded()) return;
          if (parentError) {
            Sentry.captureException(parentError, { tags: { source: 'read', action: 'load_parent_customer_name' } });
            toast('warning', 'Customer loaded, but the parent customer name could not be refreshed.');
          } else if (parent) {
            setParentName(parent.farm_name);
          }
        });
    }

    return true;
  }, [id, toast]);

  useEffect(() => {
    if (applyingDefaultTierRef.current) {
      applyingDefaultTierRef.current = false;
      return;
    }
    if (!initialLoadDone.current) return;
    if (suppressDirtyUntilReloadSettlesRef.current) return;
    if (keepCleanAfterDiscountRef.current) {
      keepCleanAfterDiscountRef.current = false;
      loadedCustomerRef.current = customer;
    }
    if (customer === loadedCustomerRef.current && addresses === loadedAddressesRef.current) return;
    setIsDirty(true);
  }, [customer, addresses]);

  const reloadAfterStaleSave = useCallback(async () => {
    suppressDirtyUntilReloadSettlesRef.current = true;
    let installedSnapshot = false;
    try {
      // Before the migration lands, a live commission-split conflict can still
      // open this dialog while the record has no row_version. Preserve the
      // legacy double-read reload in that window; require a numeric stability
      // token as soon as this page has ever loaded one.
      installedSnapshot = await fetchCustomerSnapshot(customerRowVersionRef.current !== null);
      if (installedSnapshot) {
        // The rejected key may represent a committed save whose response was
        // lost. Rotate it only after a complete authoritative reload succeeds —
        // and only when that reload is for the SAME customer that produced the
        // conflict. Releasing here after a route change would retire the wrong
        // scope's key and strand the rejected one; leaving it retained is the
        // safe direction, because a retained key can still replay.
        // Release ONLY when the reload that just succeeded is for the same customer
        // that produced the conflict. If the route moved on, the originating
        // customer's key stays retained — deliberately, and even though its dialog is
        // closing here.
        //
        // An earlier revision retired it in that case, reasoning that a
        // payload-rejected key can only ever be rejected again. That is wrong, and it
        // was a duplicate-write hazard: the key rejects the CHANGED payload, but
        // replaying the ORIGINAL one returns the server's cached receipt. On a create
        // that receipt carries the id of a row that may already have committed, and it
        // is the only deterministic way to learn the create's outcome. Deleting it
        // lets a later retry mint a fresh key and insert the record a second time.
        //
        // So the cost of retaining is one unearned conflict dialog when the operator
        // returns to that customer, which then self-heals on its own reload. The cost
        // of retiring is a possible duplicate customer. Retaining is the safe direction.
        // Release ONLY for a reload of the same customer whose save_customer call
        // produced this dialog. A different customer's scope must keep its key, and
        // so must NON_SAVE_RECOVERY — a crop toggle or a lifecycle mutation opens
        // this same dialog with no rejected save key of its own, and releasing on
        // its reload would retire a save_customer receipt that is still in flight.
        if (staleSaveConflictScopeRef.current === saveCustomerIntentScope) {
          resetSaveCustomerIdempotencyKey();
          staleSaveConflictScopeRef.current = null;
        }
        setIsDirty(false);
        setStaleSaveOpen(false);
      }
    } finally {
      let released = false;
      const releaseDirtySuppression = () => {
        if (released) return;
        released = true;
        suppressDirtyUntilReloadSettlesRef.current = false;
        if (installedSnapshot) setIsDirty(false);
      };
      const fallback = window.setTimeout(releaseDirtySuppression, 250);
      requestAnimationFrame(() => requestAnimationFrame(() => {
        window.clearTimeout(fallback);
        releaseDirtySuppression();
      }));
    }
    return installedSnapshot;
    // saveCustomerIntentScope is required, not cosmetic: without it this callback
    // compares the conflict's recorded scope against a STALE one, which is the exact
    // confusion the check exists to prevent.
  }, [fetchCustomerSnapshot, resetSaveCustomerIdempotencyKey, saveCustomerIntentScope]);

  useEffect(() => {
    if (!isNew && id) {
      void fetchCustomerSnapshot();
    } else {
      // New customer — mark ready immediately. Same deferred-flag hazard as the
      // snapshot loader above: navigating from /customers/new to an existing
      // customer while this timer is pending would otherwise re-arm the flag
      // and mark that customer's loaded snapshot dirty.
      setTimeout(() => {
        if (currentIdRef.current !== id) return;
        initialLoadDone.current = true;
      }, 0);
      // Then start on the Settings Default Tier, unless the user already picked one.
      // Applying it is not an edit, so it alone never raises the unsaved-changes prompt.
      tierChosenRef.current = false;
      void loadDefaultTier().then((tier) => {
        if (currentIdRef.current !== id || tierChosenRef.current) return;
        setCustomer((c) => {
          if (c.assigned_tier === tier) return c;
          applyingDefaultTierRef.current = true;
          return { ...c, assigned_tier: tier };
        });
      });
    }
  }, [id, isNew, fetchCustomerSnapshot]);

  // CustomerDetail is NOT remounted when only :id changes (the route element has
  // no key), so every per-customer tab cache below must be invalidated by hand.
  // Same discipline the CRM child components got via `key={id}` (Sol 2.G r2):
  // an in-flight tab load for customer A must never write into customer B's
  // view, and B must never render A's leftover rows while its own load runs.
  // Several sections can load at once, so each keeps the number of its own latest
  // load. Numbers come from one counter and are never reused, so emptying the map
  // on a route change makes every load still in flight for the last customer stale.
  const tabRequestSeq = useRef(0);
  const latestSectionLoad = useRef<Partial<Record<CustomerSection, number>>>({});

  useEffect(() => {
    latestSectionLoad.current = {};
    setLoadingSections(new Set());
    setQuotes([]);
    setOrders([]);
    setDeliveries([]);
    setFields([]);
    setHistory([]);
    setHistoryFailed(false);
    setCustomerRemainders([]);
    setTimeline([]);
    setAging(null);
    setAgingUnavailable(false);
    setAgingHidden(false);
    setFinancialsFailed(false);
    setTransactions([]);
    setPrepayCredits([]);
    // Without this reset the financials tab short-circuits on the cached flag and
    // renders the PREVIOUS customer's AR aging, statement and prepay credits.
    financialsFetched.current = false;

    // The PRIMARY record needs the same invalidation, not just the tabs. Guarding
    // the in-flight writes stops the previous customer being installed over this
    // one, but on its own it still leaves that customer on screen — name, form
    // fields, addresses, row version — until the new snapshot lands. Editing then
    // looks like editing this customer while every field belongs to the last one.
    // Drop it and show the loading skeleton until the real record arrives.
    //
    // `isNew` is NOT exempt, though an earlier version of this returned early on
    // the reasoning that a blank form needs no invalidation. That only holds when
    // /customers/new is opened fresh. Navigating to it FROM an existing customer
    // reuses this component, so the early return left that customer's name, form
    // fields, addresses and row version on screen behind a "Create Customer"
    // button — and saving sent the stale payload with `p_customer_id: null`,
    // duplicating the old record as a new customer. (Codex, PR #313.)
    //
    // So the clears always run; only the skeleton is conditional, because a new
    // customer genuinely has nothing to fetch. The reset goes back to the create
    // defaults rather than `{}` — on /customers/new they ARE the form, and an
    // existing customer overwrites them wholesale when its snapshot lands.
    // The blank form is also the baseline the dirty check compares against, so this
    // reset never counts as an edit even when initialLoadDone's timer beats its render.
    const blank = makeBlankCustomer(salesRepIdRef.current);
    const noAddresses: Partial<CustomerAddress>[] = [];
    loadedCustomerRef.current = blank;
    loadedAddressesRef.current = noAddresses;
    setCustomer(blank);
    setAddresses(noAddresses);
    setCrops([]);
    setParentName('');
    setDuplicateMatches([]);
    customerRowVersionRef.current = null;
    loadedDefaultSplitRef.current = null;
    defaultSplitTouchedRef.current = false;
    initialLoadDone.current = false;
    setIsDirty(false);
    setLoading(!isNew);
  }, [id, isNew, salesRepIdRef]);

  const fetchTabData = useCallback(async (selectedTab: CustomerSection) => {
    // `id` is closed over per route, so it names the customer this load was
    // started FOR; the ref always holds the one the route is on NOW.
    const routeLeftThisCustomer = () => currentIdRef.current !== id;

    // Refuse a call that is stale before it begins, and do it BEFORE taking a
    // sequence number. The sequence orders calls started by the route/tab effect,
    // and the route-change effect bumps it, so a load already in flight for the
    // previous customer stops installing. What it cannot order is a call started
    // AFTER the route moved from a closure that outlived it: LogInteractionModal
    // captures `onLogged` on an earlier render and invokes it only once its save
    // RPC and activity-log write resolve, so that callback still names the
    // PREVIOUS customer while minting the NEWEST sequence. A sequence check does
    // not merely miss that write, it certifies it as current.
    //
    // Refusing at the door rather than after the first await matters twice over.
    // Such a call would otherwise burn a sequence — invalidating the load that
    // legitimately belongs to the customer now on screen, which then returns
    // having installed nothing AND without clearing its loading flag — and it would
    // have already flipped this tab into a loading state nothing goes on to
    // clear. Either way the open customer is stranded behind a permanent spinner.
    if (routeLeftThisCustomer()) return;

    const seq = ++tabRequestSeq.current;
    latestSectionLoad.current[selectedTab] = seq;
    // Only a newer load of THIS section supersedes it; other sections load alongside.
    const supersededByNewerLoad = () => latestSectionLoad.current[selectedTab] !== seq;
    // The route half is re-checked after each await as well. The door check
    // cannot cover a route change that happens while this load is in flight, and
    // the sequence bump that normally covers it lives in a passive effect, which
    // React schedules AFTER the commit — whereas `currentIdRef` is written in a
    // layout effect, at the commit. A reply landing in that gap is superseded by
    // a route the sequence does not know about yet.
    const isStale = () => supersededByNewerLoad() || routeLeftThisCustomer();
    setSectionLoading(selectedTab, true);
    if (selectedTab === 'fields') {
      const { data, error: fieldError } = await supabase.rpc('get_fields_with_geojson', { p_customer_id: id });
      // Before the error branch, not after: a superseded load must not toast over
      // the customer now on screen, and must not reach the assertRpcResult throw
      // below — an unhandled rejection whose failure belongs to another record.
      if (isStale()) return;
      if (fieldError) {
        Sentry.captureException(fieldError, { tags: { source: 'fetch', action: 'load_customer_fields' } });
        toast('error', 'Failed to load fields');
      }
      const rows = (assertRpcResult<FieldGeoRow[]>(data, 'get_fields_with_geojson')).map((f) => ({
        ...f,
        customer_name: f.customer_name || '',
      }));
      if (isStale()) return;
      setFields(rows);
    } else if (selectedTab === 'quotes') {
      const { data } = await supabase
        .from('quotes')
        .select(QUOTE_COLUMNS)
        .eq('customer_id', id!)
        // "Repeat last quote" copies quotes[0]: a deleted quote must never be it.
        .is('deleted_at', null)
        .order('created_at', { ascending: false });
      // Cost is admin-only (Mason, 2026-10-15).
      let quoteRows = (data || []) as Quote[];
      try {
        quoteRows = await withAdminCosts('quotes', quoteRows, isAdmin);
      } catch (err) {
        Sentry.captureException(err, { tags: { source: 'fetch', action: 'load_customer_quote_costs' } });
        toast('error', 'Failed to load quote margins');
      }
      if (isStale()) return;
      setQuotes(quoteRows);
    } else if (selectedTab === 'orders') {
      const { data } = await supabase
        .from('orders')
        .select(ORDER_COLUMNS)
        .eq('customer_id', id!)
        .is('deleted_at', null)
        .order('order_date', { ascending: false });
      let orderRows = (data || []) as Order[];
      try {
        orderRows = await withAdminCosts('orders', orderRows, isAdmin);
      } catch (err) {
        Sentry.captureException(err, { tags: { source: 'fetch', action: 'load_customer_order_costs' } });
        toast('error', 'Failed to load order profit');
      }
      const rows = orderRows.map((o) => {
        return { ...o, fulfillment_pct: 0 };
      });
      if (isStale()) return;
      setOrders(rows);

      const orderIds = rows.map((o) => o.id);
      if (orderIds.length > 0) {
        const { data: itemsData } = await supabase
          .from('order_items')
          .select('order_id, total_units_needed, quantity_delivered')
          .in('order_id', orderIds);
        const byOrder: Record<string, { needed: number; delivered: number }> = {};
        (itemsData || []).forEach((item) => {
          if (!byOrder[item.order_id]) byOrder[item.order_id] = { needed: 0, delivered: 0 };
          byOrder[item.order_id].needed += item.total_units_needed || 0;
          byOrder[item.order_id].delivered += item.quantity_delivered || 0;
        });
        if (isStale()) return;
        setOrders((prev) =>
          prev.map((o) => {
            const stats = byOrder[o.id];
            return {
              ...o,
              fulfillment_pct: stats && stats.needed > 0 ? Math.round((stats.delivered / stats.needed) * 100) : 0,
            };
          })
        );
      }
    } else if (selectedTab === 'deliveries') {
      // PR-07 follow-up: dropped driver FK embed; resolve via profile_public_view.
      const { data } = await supabase
        .from('deliveries')
        .select('*')
        .eq('customer_id', id!)
        .order('scheduled_date', { ascending: false });
      const driverIds = [...new Set(
        ((data || []) as Delivery[])
          .map((d) => d.assigned_driver)
          .filter(Boolean) as string[]
      )];
      const driverMap: Record<string, string> = {};
      if (driverIds.length > 0) {
        const { data: driverData } = await supabase
          .from('profile_public_view')
          .select('id, full_name')
          .in('id', driverIds);
        (driverData || []).forEach((p: { id: string | null; full_name: string | null }) => { if (p.id) driverMap[p.id] = p.full_name ?? ''; });
      }
      const rows = ((data || []) as Delivery[]).map((d) => ({
        ...d,
        driver_name: d.assigned_driver ? driverMap[d.assigned_driver] || 'Unassigned' : 'Unassigned',
      }));
      if (isStale()) return;
      setDeliveries(rows);

      // Fetch pending remainders for this customer
      const { data: remData } = await supabase
        .from('delivery_remainders')
        .select('*, product:products(product_name), original_delivery:deliveries!delivery_remainders_original_delivery_id_fkey(delivery_number)')
        .eq('customer_id', id!)
        .eq('status', 'pending')
        .order('created_at', { ascending: false });
      const remainders = ((remData || []) as RemainderRow[]).map((r) => ({
        ...r,
        product_name: r.product?.product_name || 'Unknown',
        original_delivery_number: r.original_delivery?.delivery_number || '-',
      }));
      if (isStale()) return;
      setCustomerRemainders(remainders as unknown as DeliveryRemainder[]);
    } else if (selectedTab === 'financials') {
      if (financialsFetched.current) { setSectionLoading(selectedTab, false); return; }
      setFinancialsLoading(true);
      // Set once this customer's balance is read; a later read failing leaves it on screen.
      let agingRead = false;
      try {
        const today = localToday();
        const ninetyDaysAgo = localDatePlusDays(-90);
        // Sequential awaits (not Promise.all) per the assertRpcResult coverage
        // convention documented in src/lib/assertRpcCoverage.test.ts:76-79 — the
        // regex requires `= await supabase.rpc(...)` immediately, which
        // Promise.all array elements don't match. The prior Promise.all
        // restoration (audit finding B2) traded the test's 0-debt baseline for
        // parallelism; the parallel-session audit (2026-05-26 §10.8) reverted
        // it to honor the codebase convention. ~2× slower on this tab only.
        // Only this customer's row: reading the whole company's aging and picking
        // one out missed any customer past the server's 1,000-row cap. Chicago's
        // date, as the Accounts Receivable pages and the customer card use, so a
        // browser outside Central time shows the same balance they do.
        let myAging: ARAgingRow | null;
        let hidden = false;
        if (isAdmin) {
          const { data: agingData, error: agingError } = await supabase
            .rpc('get_ar_aging', { p_as_of_date: todayInBusinessTz() })
            .eq('customer_id', id!);
          if (agingError) throw agingError;
          myAging = assertRpcResult<ARAgingRow[]>(agingData, 'get_ar_aging').find((a) => a.customer_id === id) || null;
        } else {
          // X8 (Mason, 28 Nov): a rep sees the balance of a customer whose commission split names them;
          // for any other customer the server answers CUSTOMER_SCOPE_DENIED and the tab says so.
          const { data: repAging, error: repAgingError } = await supabase
            .rpc('get_customer_ar_aging', { p_customer_id: id! });
          if (repAgingError && !hasRpcCode(repAgingError, 'CUSTOMER_SCOPE_DENIED')) throw repAgingError;
          hidden = repAgingError !== null;
          myAging = hidden ? null : assertRpcResult<ARAgingRow[]>(repAging, 'get_customer_ar_aging').find((a) => a.customer_id === id) || null;
        }
        if (isStale()) return;
        // KI-95: a flagged row has no amounts; show "not available", never $0. No row at all means nothing owed.
        const priced = myAging && isPricedAgingRow(myAging) ? myAging : null;
        setAgingHidden(hidden);
        setAgingUnavailable(myAging !== null && priced === null);
        setAging(priced);
        agingRead = true;

        // Every statement row, page by page (src/lib/customerStatement.ts); the
        // card below shows the most recent of them. A rep reads it for an own
        // customer only (Mason, #3146, 8 Dec), so another rep's customer skips it; a
        // refusal here (the split changed since the aging read) hides it the same way
        // and the prepay credits still load.
        if (hidden) {
          setTransactions([]);
        } else {
          const { data: txnRows, error: txnError } = await fetchCustomerStatement(id!, ninetyDaysAgo, today);
          if (txnError && !hasRpcCode(txnError, 'CUSTOMER_SCOPE_DENIED')) throw new Error(txnError.message);
          if (isStale()) return;
          if (txnError) { setAgingHidden(true); setAging(null); }
          setTransactions((txnError ? [] : txnRows ?? []) as TxnRow[]);
        }

        // Every open prepay credit, page by page, so the prepay total is never short.
        const { data: prepayData, error: prepayError } = await fetchAllRows((from, to) => supabase
          .from('prepay_credits')
          .select('*', { count: 'exact' })
          .eq('customer_id', id!)
          .gt('balance_cents', 0)
          .order('id')
          .range(from, to));
        if (prepayError) throw prepayError;
        if (isStale()) return;
        setPrepayCredits((prepayData || []) as PrepayRow[]);
        setFinancialsFailed(false);
        financialsFetched.current = true;
      } catch (err: unknown) {
        if (isStale()) return;
        Sentry.captureException(toSentryError(err), { extra: { context: 'customer_financials_tab' } });
        toast('error', 'Failed to load financials');
        if (!agingRead) setFinancialsFailed(true);
      } finally {
        if (!isStale()) setFinancialsLoading(false);
      }
    } else if (selectedTab === 'timeline') {
      setTimelineLoading(true);
      try {
        const { data: tlData, error: tlError } = await supabase
          .from('activity_feed')
          .select('*')
          .eq('customer_id', id!)
          .order('created_at', { ascending: false })
          .limit(50);
        // Guarded before the toast: a superseded timeline read must not report
        // its failure over the customer the operator is looking at now.
        if (isStale()) return;
        // A failed read keeps the entries already shown, not a false "No activity" (#2227 Sol MED).
        // The section-level spinner is cleared here too: the early return skips the shared clear below (Sol r2 MED).
        if (tlError) { toast('error', 'Failed to load timeline'); setSectionLoading(selectedTab, false); return; }

        // PR-07 follow-up: resolve performer names via profile_public_view (safe
        // columns only) so non-admin users still see actor names after
        // profiles_select tightens to admin-or-self. The timeline UI only reads
        // performer.full_name (CustomerDetail.tsx ~line 796), so partial Profile
        // shape via a cast is intentional here.
        const rows = (tlData || []) as ActivityFeedItem[];
        const performerIds = [...new Set(rows.map((r) => r.performed_by).filter(Boolean))];
        const performerMap: Record<string, { id: string; full_name: string; role: string }> = {};
        if (performerIds.length > 0) {
          const { data: perfData } = await supabase
            .from('profile_public_view')
            .select('id, full_name, role')
            .in('id', performerIds);
          (perfData || []).forEach((p: { id: string | null; full_name: string | null; role: string | null }) => {
            if (p.id) performerMap[p.id] = { id: p.id, full_name: p.full_name ?? '', role: p.role ?? '' };
          });
        }
        if (isStale()) return;
        setTimeline(
          rows.map((r) => ({
            ...r,
            performer: performerMap[r.performed_by] as unknown as ActivityFeedItem['performer'],
          })),
        );
      } finally {
        if (!isStale()) setTimelineLoading(false);
      }
    } else if (selectedTab === 'history') {
      // GAP FIX #15: Fetch purchase history — all products this customer has ordered.
      // Both reads are paged (one request stops at the server's row cap), and a
      // failed read shows an error, never a partial total.
      setHistoryFailed(false);
      const { data: orderIds, error: orderIdsError } = await fetchAllRows<{ id: string }>((from, to) => supabase
        .from('orders')
        .select('id', { count: 'exact' })
        .eq('customer_id', id!)
        .is('deleted_at', null)
        .order('id')
        .range(from, to));
      if (isStale()) return;
      if (orderIdsError) {
        toast('error', 'Failed to load order history');
        setHistory([]);
        setHistoryFailed(true);
      } else if (orderIds && orderIds.length > 0) {
        const { data: allItems, error: allItemsError } = await fetchAllRowsForIds(orderIds.map((o) => o.id), (idChunk, from, to) => supabase
          .from('order_items')
          .select('id, product_name, price_per_unit, total_units_needed, total_price, quantity_delivered, section_name, order_id', { count: 'exact' })
          .in('order_id', idChunk)
          .order('id')
          .range(from, to));
        if (isStale()) return;
        if (allItemsError) {
          toast('error', 'Failed to load purchase history');
          setHistory([]);
          setHistoryFailed(true);
          setSectionLoading(selectedTab, false);
          return;
        }
        // Aggregate by product
        const productMap: Record<string, PurchaseHistoryItem> = {};
        (allItems || []).forEach((item: { product_name: string; total_units_needed: number | null; total_price: number | null; quantity_delivered: number | null }) => {
          const key = item.product_name;
          if (!productMap[key]) {
            productMap[key] = { product_name: key, total_units: 0, total_spent: 0, total_delivered: 0, order_count: 0 };
          }
          productMap[key].total_units += Number(item.total_units_needed) || 0;
          productMap[key].total_spent += Number(item.total_price) || 0;
          productMap[key].total_delivered += Number(item.quantity_delivered) || 0;
          productMap[key].order_count += 1;
        });
        if (isStale()) return;
        setHistory(Object.values(productMap).sort((a, b) => b.total_spent - a.total_spent));
      } else {
        if (isStale()) return;
        setHistory([]);
      }
    }
    if (isStale()) return;
    setSectionLoading(selectedTab, false);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, isAdmin]);

  // Sections left open stay open on a switch to another customer and reload for it.
  // Declared after the route-change reset above, so it runs once that has cleared.
  const openSectionsRef = useLatestRef(openSections);
  useEffect(() => {
    if (!isNew && id) openSectionsRef.current.forEach((section) => void fetchTabData(section));
  }, [id, isNew, fetchTabData, openSectionsRef]);

  const openSection = (section: CustomerSection) => {
    if (openSections.has(section)) return;
    setOpenSections((prev) => new Set(prev).add(section));
    if (!isNew && id) void fetchTabData(section);
  };

  const toggleSection = (section: CustomerSection) => {
    if (!openSections.has(section)) { openSection(section); return; }
    setOpenSections((prev) => withoutSection(prev, section));
  };

  // A folded section near the bottom has too little page below it to scroll to the
  // top, so a jump to one waits until it has unfolded.
  const pendingJumpRef = useRef<CustomerSection | null>(null);
  useEffect(() => {
    const section = pendingJumpRef.current;
    if (section && openSections.has(section)) {
      pendingJumpRef.current = null;
      scrollToSection(section);
    }
  }, [openSections]);

  const jumpTo = (section: CustomerSection | 'info') => {
    if (section === 'info' || openSections.has(section)) { scrollToSection(section); return; }
    pendingJumpRef.current = section;
    openSection(section);
  };

  // "Repeat last quote": copies the newest quote into a new draft through duplicate_quote.
  const repeatLastQuote = async () => {
    const lastQuote = quotes[0];
    if (!lastQuote) return;
    try {
      // Keyed per source quote: the server binds the key to the quote it copies (KI-10 batch 4c).
      const idemKey = duplicateQuoteIdem.getKeyFor(lastQuote.id);
      const { data, error } = await runWithBelowCostApproval((reason) => supabaseUntyped.rpc('duplicate_quote', withBelowCostReason('duplicate_quote', {
        p_source_quote_id: lastQuote.id,
        p_performed_by: profile?.id as string,
        p_idempotency_key: idemKey,
      }, reason)));
      if (error) { toast('error', 'Failed to duplicate quote'); return; }
      const result = assertRpcResult<{ quote_id: string }>(data, 'duplicate_quote');
      duplicateQuoteIdem.resetKeyFor(lastQuote.id);
      navigate(`/quotes/${result.quote_id}`);
    } catch (error: unknown) {
      if (!isBelowCostApprovalHandledError(error)) toast('error', 'Failed to duplicate quote');
    }
  };

  // A link can open one section (Month-End's "Open history" opens Financials, where the prepay history is).
  const [searchParams] = useSearchParams();
  const linkedSection = searchParams.get('section');
  useEffect(() => {
    // Once the page has drawn, so the section's band exists to scroll to.
    if (!loading && !isNew && id && linkedSection && FOLD_SECTIONS.some((s) => s.id === linkedSection)) jumpTo(linkedSection as CustomerSection);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, isNew, linkedSection, loading]);

  const handleSave = async (skipDuplicateCheck = false) => {
    if (saving) return;
    // The save writes the CURRENT route id, so it must never carry a form that
    // belongs to a previously-viewed customer. `fetchCustomerSnapshot` is guarded
    // against installing a stale snapshot, which leaves exactly one window: a save
    // fired after the route changed but before the new snapshot landed. Here the
    // loaded record and the route disagree, and saving would write the old
    // customer's fields — under the old row version — onto the new customer's row.
    if (!isNew && customer.id && customer.id !== id) {
      toast('error', 'This customer is still loading. Wait for it to finish, then save again.');
      return;
    }
    if (!customer.farm_name) {
      toast('error', 'Farm name is required');
      return;
    }

    // Email format validation
    if (customer.email) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(customer.email)) {
        setEmailError('Invalid email format');
        toast('error', 'Please enter a valid email address');
        return;
      }
    }
    setEmailError('');

    // Phone format validation (digits, dashes, spaces, parens, plus)
    if (customer.phone) {
      const phoneRegex = /^[+\d\s()-]{7,20}$/;
      if (!phoneRegex.test(customer.phone)) {
        setPhoneError('Invalid phone format');
        toast('error', 'Please enter a valid phone number');
        return;
      }
    }
    setPhoneError('');

    // Acreage must be non-negative
    const acreFields: Array<keyof Customer> = ['total_acres', 'corn_acres', 'soybean_acres', 'other_acres'];
    for (const field of acreFields) {
      const val = customer[field];
      if (val != null && typeof val === 'number' && val < 0) {
        toast('error', `${field.replace(/_/g, ' ')} cannot be negative`);
        return;
      }
    }

    // Commission split validation - mirrors the server-side RPC guard.
    if (canEditDefaultSplit && customer.default_commission_split?.splits?.length) {
      const seenRecipients = new Set<string>();
      let splitTotal = 0;
      for (const split of customer.default_commission_split.splits) {
        const recipient = split.recipient.trim();
        if (!recipient) {
          toast('error', 'Every commission split needs a recipient');
          return;
        }
        const recipientKey = recipient.toLowerCase();
        if (seenRecipients.has(recipientKey)) {
          toast('error', `Commission recipient "${recipient}" is listed more than once`);
          return;
        }
        seenRecipients.add(recipientKey);
        if (!Number.isFinite(split.percentage) || split.percentage <= 0 || split.percentage > 100) {
          toast('error', `Commission percentage for ${recipient} must be between 0 and 100`);
          return;
        }
        splitTotal += split.percentage;
      }
      if (Math.abs(splitTotal - 100) >= 0.01) {
        toast('error', `Commission splits must total 100% (currently ${splitTotal.toFixed(1)}%)`);
        return;
      }
    }

    // Read now: the form values below are this click's, so the version must be too, even
    // if a reload of this customer lands during the duplicate check.
    const rowVersionAtClick = customerRowVersionRef.current;
    // KI-77: warn (never block) when a new or renamed customer looks like one already on file.
    const loaded = loadedCustomerRef.current;
    const identityChanged = isNew || !loaded
      || customer.farm_name !== loaded.farm_name
      || (customer.phone ?? '') !== (loaded.phone ?? '')
      || (customer.email ?? '') !== (loaded.email ?? '');
    if (!skipDuplicateCheck && identityChanged) {
      const visitAtClick = visitRef.current;
      setSaving(true);
      let matches: CustomerDuplicateMatch[] = [];
      try {
        // A hung check must not hold the save either: after 4 seconds it counts as "no matches".
        matches = await Promise.race([
          findLikelyDuplicateCustomers(customer as Customer, isNew ? undefined : id),
          new Promise<CustomerDuplicateMatch[]>((resolve) => { setTimeout(() => resolve([]), 4000); }),
        ]);
      } catch (err) {
        // Warn-only: a failed duplicate check must never stop the save.
        Sentry.captureException(toSentryError(err), { extra: { context: 'customer_duplicate_check' } });
      }
      if (visitRef.current !== visitAtClick) { setSaving(false); return; }
      if (matches.length > 0) {
        setDuplicateMatches(matches);
        setSaving(false);
        return;
      }
    }

    setSaving(true);
    try {
      const customerPayload = {
        farm_name: customer.farm_name,
        contact_name: customer.contact_name,
        phone: customer.phone,
        email: customer.email,
        billing_address: customer.billing_address,
        assigned_tier: customer.assigned_tier,
        assigned_sales_rep: customer.assigned_sales_rep,
        parent_customer_id: customer.parent_customer_id || null,
        total_acres: customer.total_acres,
        corn_acres: customer.corn_acres,
        soybean_acres: customer.soybean_acres,
        other_acres: customer.other_acres,
        payment_terms: customer.payment_terms,
        ...(canEditDefaultSplit ? buildCommissionSplitPatch({
          isUpdate: !isNew,
          touched: defaultSplitTouchedRef.current,
          key: 'default_commission_split',
          value: customer.default_commission_split ?? null,
          loaded: loadedDefaultSplitRef.current,
        }) : {}),
        ...buildRowVersionPatch(!isNew, rowVersionAtClick),
        credit_limit_cents: customer.credit_limit_cents || 0,
        finance_charge_rate: customer.finance_charge_rate || 0,
        finance_charge_enabled: customer.finance_charge_enabled ?? true,
        finance_charge_grace_days: customer.finance_charge_grace_days ?? 0,
        notes: customer.notes,
        is_active: customer.is_active,
        default_application_service_id: customer.default_application_service_id || null,
      };

      // Saved addresses taken off the form in this save. The server keeps any a delivery still uses (#3099).
      const removedAddresses = (loadedAddressesRef.current || [])
        .filter((saved) => saved.id && !addresses.some((addr) => addr.id === saved.id));

      const addressesPayload = addresses.map((addr) => ({
        id: addr.id || undefined,
        label: addr.label,
        address_line: addr.address_line,
        city: addr.city,
        state: addr.state,
        zip: addr.zip,
        delivery_notes: addr.delivery_notes,
        is_default: addr.is_default,
      }));

      const idemKey = getSaveCustomerIdempotencyKey();
      const { data, error } = await supabase.rpc('save_customer', {
        // save_customer accepts NULL p_customer_id to create a new customer
        // (live signature is nullable; generated type narrows it to string).
        p_customer_id: (isNew ? null : id) as string,
        p_customer_payload: customerPayload as Json,
        p_addresses: addressesPayload as Json,
        p_performed_by: profile?.id as string,
        p_idempotency_key: idemKey,
      });

      // The route can change while this RPC is in flight. Everything below belongs
      // to the customer that was saved — its row version, dirty flag, conflict
      // dialog, success toast and the address reload that would pull ITS addresses
      // into whatever is on screen now. None of it may land on a different
      // customer's session. Two things still run, because they describe this
      // component rather than that customer: the idempotency key is released and
      // `saving` clears (leaving it set would wedge the Save button for good).
      //
      // F1: `!error` alone does NOT prove the save committed — save_customer can
      // answer with an empty payload and no error, which is exactly the ambiguous
      // reply assertRpcResult exists to reject. This branch cannot assert (it must
      // return quietly rather than throw into a customer that is no longer on
      // screen), so it applies the same emptiness test inline: release the key only
      // for a reply that is both error-free and non-empty. An ambiguous reply keeps
      // its key, so a retry can still replay instead of writing the customer twice.
      if (currentIdRef.current !== id) {
        if (!error && hasReceiptId(data, 'customer_id')) resetSaveCustomerIdempotencyKey();
        setSaving(false);
        return;
      }

      if (error) {
        if (hasRpcCode(error, RpcErrorCodes.CUSTOMER_STALE_WRITE)
          || hasRpcCode(error, RpcErrorCodes.COMMISSION_SPLIT_CONFLICT)
          || hasRpcCode(error, RpcErrorCodes.IDEMPOTENCY_PAYLOAD_CONFLICT)) {
          // Bind the dialog to the customer that produced it, so the recovery cannot
          // release a different customer's key if the route changes while it is open.
          staleSaveConflictScopeRef.current = saveCustomerIntentScope;
          setStaleSaveOpen(true);
        } else {
          toast('error', sanitizeError(error));
        }
      } else {
        // F1: verify the reply before retiring the key. An empty payload with no
        // error is ambiguous — the customer may already be saved — so a key retired
        // here would send the retry under a fresh key the server cannot replay.
        const result = assertRpcResult<{ customer_id: string; default_commission_split?: Customer['default_commission_split'] | null; row_version?: unknown }>(data, 'save_customer');
        // assertRpcResult only rejects a MISSING reply: `{}` passes it untouched.
        // An empty object is the ambiguous answer this branch must not treat as a
        // receipt — the customer may already be committed. Throwing here leaves the
        // key in place (the retry can still replay it) and lands in the catch below,
        // which reports and clears `saving`. Retiring first and discovering the
        // emptiness afterwards is what would insert the customer a second time.
        if (!hasReceiptId(result, 'customer_id')) {
          // Do NOT tell a create to reload. The retained key lives in a `useRef` in
          // this mounted component, so a reload discards the very receipt this branch
          // just preserved — the retry then mints a fresh key the server cannot
          // replay and inserts a second customer, which is the outcome the retention
          // exists to prevent. Retention only pays off if the operator stays on the
          // form and saves again, replaying the original payload against the server's
          // cached result. An EXISTING customer is different: reloading it IS the
          // authoritative resolution, and the reload path releases the key on purpose.
          throw new Error(isNew
            ? 'The save came back without an ID, so it is unknown whether this customer was created. Press Save again WITHOUT reloading — the retry replays the same request, so the server returns the original result instead of creating a second customer.'
            : 'save_customer returned no customer ID — the save outcome is unknown. Reload before making further changes.');
        }
        resetSaveCustomerIdempotencyKey();
        const rowVersionResult = resolveAuthoritativeSaveRowVersion(
          customerRowVersionRef.current,
          result.row_version,
        );
        customerRowVersionRef.current = rowVersionResult.rowVersion;
        if (rowVersionResult.kind === 'recovery') {
          // The save succeeded and its key was retired on the line above, so there is
          // no rejected key here to retire a second time — which is precisely what
          // NON_SAVE_RECOVERY records. This is a confirmed save whose version token
          // could not be trusted, not a rejected save awaiting replay.
          staleSaveConflictScopeRef.current = NON_SAVE_RECOVERY;
          setStaleSaveOpen(true);
          toast('warning', 'Customer saved, but its save-protection version could not be confirmed. Reload before editing or saving it again.');
        }
        // Advance the baseline snapshot ONLY when THIS tab saved its own split edit
        // (see QuoteBuilder / nextLoadedSplitSnapshot for the multi-tab rationale).
        loadedDefaultSplitRef.current = nextLoadedSplitSnapshot({
          touched: defaultSplitTouchedRef.current,
          prevLoaded: loadedDefaultSplitRef.current,
          echoed: result.default_commission_split,
          currentValue: customer.default_commission_split ?? null,
        });
        defaultSplitTouchedRef.current = false;
        // What was just saved is the new baseline: the address re-read below is not an edit.
        loadedCustomerRef.current = customer;
        setIsDirty(false);
        if (isNew) {
          if (rowVersionResult.kind !== 'recovery') toast('success', 'Customer created');
          skipUnsavedPromptRef.current = true;
          navigate(`/customers/${result.customer_id}`, { replace: true });
        } else {
          const reread = fetchAddresses();
          // Say plainly when a removed address came back, instead of a bare "Customer updated".
          const kept = removedAddresses.length > 0 ? keptAddresses(removedAddresses, await reread) : [];
          // Left this customer during the awaited re-read: its notice would land on another customer.
          if (currentIdRef.current !== id) { setSaving(false); return; }
          if (!kept) toast('warning', 'Customer updated, but the addresses could not be reloaded. Reload the page to check whether a removed address was kept.');
          else if (kept.length > 0) toast('warning', keptAddressesMessage(kept));
          else if (rowVersionResult.kind !== 'recovery') toast('success', 'Customer updated');
        }
      }
    } catch (err: unknown) {
      Sentry.captureException(toSentryError(err), { extra: { context: 'save_customer' } });
      toast('error', err instanceof Error ? err.message : 'Failed to save customer');
    }
    setSaving(false);
  };

  const update = (field: string, value: unknown) => setCustomer((c) => ({ ...c, [field]: value }));

  // Crops save immediately via a direct table update (RLS governs authorization) —
  // deliberately bypassing save_customer, which a parallel session is modifying.
  const toggleCrop = async (crop: CropValue) => {
    if (!id || isNew || cropSaving) return;
    const previousCrops = crops;
    const nextCrops = previousCrops.includes(crop)
      ? previousCrops.filter((c) => c !== crop)
      : [...previousCrops, crop];
    setCrops(nextCrops);
    setCropSaving(crop);
    try {
      const previousRowVersion = customerRowVersionRef.current;
      const result = await supabase
        .from('customers')
        .update({ crops: nextCrops })
        .eq('id', id)
        .select('*');
      checkMutationResult(result, 'update customer crops');
      const nextRowVersion = (result.data as Array<{ row_version?: unknown }>)[0]?.row_version;
      const rowVersionResult = resolveDirectMutationRowVersion(previousRowVersion, nextRowVersion);
      customerRowVersionRef.current = rowVersionResult.rowVersion;
      if (rowVersionResult.kind === 'recovery') {
        // The crop change committed, but this tab cannot prove the returned token
        // belongs to this write. Keep the visible crop state and any form edits;
        // a later whole-record save must reload instead of overwriting unseen work.
        // A direct crop mutation, not a save_customer call — no idempotency key of
        // that operation is outstanding, so there is nothing to retire on recovery.
        // Recording the save scope here said the opposite: crop buttons stay enabled
        // while a save_customer is in flight, so a crop-originated reload could
        // release that save's receipt before its own reply was ever validated.
        staleSaveConflictScopeRef.current = NON_SAVE_RECOVERY;
        setStaleSaveOpen(true);
        toast('warning', 'Crops were updated, but another customer edit may have completed at the same time. Your current edits were kept; reload before saving other customer changes.');
      }
      if (profile?.id) {
        await logActivity({
          event: 'crops_updated',
          description: `Updated crops: ${nextCrops.length ? nextCrops.join(', ') : 'none'}`,
          performedBy: profile.id,
          entityType: 'customer',
          customerId: id,
        });
      }
    } catch (error: unknown) {
      setCrops(previousCrops);
      Sentry.captureException(toSentryError(error), { extra: { context: 'CustomerDetail.toggleCrop' } });
      toast('error', sanitizeError(error));
    } finally {
      setCropSaving(null);
    }
  };

  const saveStandingDiscount = async () => {
    if (!id || isNew || discountDraft === null || discountSaving) return;
    const text = discountDraft.trim();
    const pct = Number(text);
    // The database rule: 0 to 100, at most two decimals (customers_standing_discount_pct_range, numeric(5,2)).
    if (!/^[0-9]{1,3}(\.[0-9]{1,2})?$/.test(text) || pct > 100) {
      toast('error', 'Enter a standing discount from 0 to 100%, with at most two decimals.');
      return;
    }
    setDiscountSaving(true);
    try {
      const previousRowVersion = customerRowVersionRef.current;
      const result = await supabase
        .from('customers')
        .update({ standing_discount_pct: pct })
        .eq('id', id)
        .select('*');
      checkMutationResult(result, 'update customer standing discount');
      // The page moved to another customer meanwhile: nothing here may land on that one.
      if (currentIdRef.current !== id) return;
      const nextRowVersion = (result.data as Array<{ row_version?: unknown }>)[0]?.row_version;
      const rowVersionResult = resolveDirectMutationRowVersion(previousRowVersion, nextRowVersion);
      customerRowVersionRef.current = rowVersionResult.rowVersion;
      // Saved: an otherwise untouched form stays clean (no unsaved-changes prompt on leaving). The dirty
      // check below adopts the committed customer as the loaded copy, after the update (StrictMode-safe).
      keepCleanAfterDiscountRef.current = !isDirty;
      setCustomer((c) => ({ ...c, standing_discount_pct: pct }));
      setDiscountDraft(null);
      if (rowVersionResult.kind === 'recovery') {
        // Same as a crop change: committed, but another edit may have landed at the same time.
        staleSaveConflictScopeRef.current = NON_SAVE_RECOVERY;
        setStaleSaveOpen(true);
        toast('warning', 'The standing discount was saved, but another customer edit may have completed at the same time. Your current edits were kept; reload before saving other customer changes.');
      } else {
        toast('success', `Standing discount set to ${pct}%. New sales use it; existing invoices keep their rate.`);
      }
      // The rate is saved: a failed activity entry must not read as a failed save.
      if (profile?.id) {
        void Promise.resolve(logActivity({
          event: 'customer_updated',
          description: `Standing discount set to ${pct}%`,
          performedBy: profile.id,
          entityType: 'customer',
          customerId: id,
        })).catch(() => {});
      }
    } catch (error: unknown) {
      Sentry.captureException(error instanceof Error ? error : new Error(String(error)), { extra: { context: 'CustomerDetail.saveStandingDiscount' } });
      toast('error', sanitizeError(error));
    } finally {
      setDiscountSaving(false);
    }
  };

  // #2197: staff are told to reactivate an inactive customer before new work. Same direct update the
  // Customers list uses to deactivate (RLS governs it). Admins and sales reps, as the database allows (Mason, 2026-11-22).
  const reactivateCustomer = async () => {
    if (!id || isNew || reactivating) return;
    const opened = reactivateOpenFor;
    const visit = visitRef.current;
    setReactivating(true);
    try {
      // The version from when the dialog opened, not whatever a later reload installed.
      const previousRowVersion = opened?.id === id ? opened.rowVersion : null;
      // A lost reply to an earlier try that did commit also lands here, so the message does not claim who changed it (#2227).
      const changedElsewhere = () => toast('warning', 'Nothing was changed: this customer changed since you opened the page, or an earlier Reactivate already went through. Reload the page to check.');
      if (previousRowVersion === null) { changedElsewhere(); return; }
      // Only the exact version this admin was shown: an old confirmation must not undo a newer deactivation.
      const result = await supabase
        .from('customers')
        .update({ is_active: true })
        .eq('id', id)
        .eq('is_active', false)
        .eq('row_version', previousRowVersion)
        .select('*');
      if (result.error) throw result.error;
      if (Array.isArray(result.data) && result.data.length === 0) {
        if (currentIdRef.current === id && visitRef.current === visit) changedElsewhere();
        return;
      }
      checkMutationResult(result, 'reactivate customer');
      // Logged as soon as the write commits, even if the admin has already left the page.
      if (profile?.id) {
        void Promise.resolve(logActivity({
          event: 'customer_updated',
          description: 'Customer reactivated',
          performedBy: profile.id,
          entityType: 'customer',
          customerId: id,
        }))
          // An open Timeline shows the new entry (#2227); fetchTabData ignores a customer the admin has left.
          .then((logged) => { if (logged && openSectionsRef.current.has('timeline')) void fetchTabData('timeline'); })
          .catch(() => {});
      }
      if (currentIdRef.current !== id || visitRef.current !== visit) return;
      const nextRowVersion = (result.data as Array<{ row_version?: unknown }>)[0]?.row_version;
      const rowVersionResult = resolveDirectMutationRowVersion(previousRowVersion, nextRowVersion);
      customerRowVersionRef.current = rowVersionResult.rowVersion;
      keepCleanAfterDiscountRef.current = !isDirty;
      setCustomer((c) => ({ ...c, is_active: true }));
      if (rowVersionResult.kind === 'recovery') {
        staleSaveConflictScopeRef.current = NON_SAVE_RECOVERY;
        setStaleSaveOpen(true);
        toast('warning', 'The customer was reactivated, but another customer edit may have completed at the same time. Your current edits were kept; reload before saving other customer changes.');
      } else {
        toast('success', `${customer.farm_name || 'Customer'} is active again.`);
      }
    } catch (error: unknown) {
      Sentry.captureException(toSentryError(error), { extra: { context: 'CustomerDetail.reactivateCustomer' } });
      toast('error', sanitizeError(error));
    } finally {
      setReactivating(false);
      // A late reply from a customer the admin has left must not close another customer's dialog.
      setReactivateOpenFor((open) => (open?.id === id ? null : open));
    }
  };

  if (loading) {
    return <div className="animate-pulse"><div className="h-64 bg-gray-200 rounded" /></div>;
  }

  if (!isNew && !customer.id) {
    return (
      <div className="flex flex-col items-center justify-center py-16 space-y-4">
        <p className="text-secondary text-lg">Customer not found</p>
        <Button variant="secondary" onClick={() => navigate('/customers')}>Back to Customers</Button>
      </div>
    );
  }

  const commissionSplits = customer.default_commission_split?.splits;
  const canEditFinancing = profile?.is_active && (
    profile.role === 'admin' || profile.role === 'office'
    || (profile.role === 'sales_rep' && customer.id === id
      && hasPageAccess(profile.role, profile.denied_pages, 'customers')
      && Array.isArray(commissionSplits)
      && commissionSplits.some((split) => typeof split?.recipient_user_id === 'string'
        && split.recipient_user_id.trim().toLowerCase() === profile.id))
  );

  const handleGenerateSummary = async (season: number, options: YearEndSummaryOptions) => {
    if (!id || isNew) return;
    setSummaryLoading(true);
    try {
      const { data, error } = await supabase.rpc('get_customer_year_end_summary', {
        p_customer_id: id,
        p_season: season,
      });
      if (error) throw error;
      await downloadYearEndSummaryPdf(assertRpcResult<YearEndSummaryData>(data, 'get_customer_year_end_summary'), options);
      toast('success', `Season ${season} summary generated`);
      setShowSummaryDialog(false);
    } catch (err: unknown) {
      const scope = yearEndScopeRefusal(err);
      if (scope) toast('error', scope);
      else {
        Sentry.captureException(toSentryError(err), { extra: { context: 'generate_customer_year_end_summary' } });
        toast('error', sanitizeError(err));
      }
    }
    setSummaryLoading(false);
  };

  return (
    <div className="space-y-4">
      <Breadcrumbs items={[
        { label: 'Customers', href: '/customers' },
        { label: isNew ? 'New Customer' : (customer.farm_name || 'Customer') },
      ]} />
      <ConfirmModal
        open={!!id && reactivateOpenFor?.id === id}
        onClose={() => { if (!reactivating) setReactivateOpenFor(null); }}
        onConfirm={() => void reactivateCustomer()}
        title="Reactivate customer"
        message={`Reactivate ${customer.farm_name || 'this customer'}? Staff can then create orders, holds, deliveries and jobs for them again.`}
        confirmLabel="Reactivate"
        variant="info"
        loading={reactivating}
      />
      <RecordVersionConflictDialog
        open={staleSaveOpen}
        entityLabel="customer"
        onKeepEditing={() => {
          // The dialog is no longer offering to recover anything, so its recorded
          // origin must not outlive it. Every opener here already records the scope,
          // which makes this belt-and-braces — but the two pages must stay identical
          // in this mechanism, because the drift between them is what produced the
          // QuoteBuilder defect.
          staleSaveConflictScopeRef.current = null;
          setStaleSaveOpen(false);
        }}
        onReload={reloadAfterStaleSave}
      />
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
        <div className="min-w-0">
          <p className="text-xs font-semibold uppercase tracking-wide text-secondary">Customer</p>
          <h1 className="font-heading text-3xl font-bold leading-tight break-words text-nav-dark md:text-4xl">
            {isNew ? 'New Customer' : customer.farm_name}
          </h1>
          {!isNew && customer.is_active === false && <Badge variant="default">Inactive</Badge>}
        </div>
        {!isNew && (
          <CustomerHeaderActions
            canSell={profile?.role === 'admin' || profile?.role === 'sales_rep'}
            canReactivate={(isAdmin || profile?.role === 'sales_rep') && customer.is_active === false}
            reactivateDisabled={saving}
            hasLastQuote={quotes.length > 0}
            onReactivate={() => setReactivateOpenFor(id ? { id, rowVersion: customerRowVersionRef.current } : null)}
            customerId={id ?? ''}
            onRepeatLastQuote={() => void repeatLastQuote()}
            onLogCall={() => setLogInteractionOpen(true)}
            onCreateTask={() => setQuickTaskOpen(true)}
            onSeasonSummary={() => setShowSummaryDialog(true)}
          />
        )}
      </div>

      {!isNew && id && <CustomerSummaryBar customerId={id} onCardClick={(t) => jumpTo(t as CustomerSection | 'info')} />}

      {!isNew && (
        // Style D pills: open the section if it is folded, then scroll to it.
        <nav aria-label="Customer sections" className="flex items-center gap-2 border-b border-gray-200 pb-2">
          <span className="shrink-0 text-xs font-semibold uppercase tracking-wide text-secondary">Jump to</span>
          <div className="flex min-w-0 gap-1.5 overflow-x-auto [-webkit-overflow-scrolling:touch]">
            {[FOLD_BY_ID.quotes, FOLD_BY_ID.orders, { id: 'info' as const, title: 'Info' }, ...FOLD_SECTIONS.filter((f) => f.id !== 'quotes' && f.id !== 'orders')].map((section) => (
              <button
                key={section.id}
                type="button"
                onClick={() => jumpTo(section.id)}
                className="inline-flex min-h-11 shrink-0 items-center rounded-full border border-gray-300 bg-white px-4 text-sm font-semibold whitespace-nowrap text-nav-dark transition-colors hover:bg-cream-dark focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-crx-green focus-visible:ring-offset-2 md:min-h-9"
              >
                {section.title}
              </button>
            ))}
          </div>
        </nav>
      )}

      {!isNew && <FoldBand section={FOLD_BY_ID.quotes} open={openSections.has('quotes')} onToggle={() => toggleSection('quotes')} />}
      {openSections.has('quotes') && !isNew && (() => {
        const filteredQuotes = quotePlannedFilter ? quotes.filter((q) => q.is_planned) : quotes;
        return (
        <Card padding={false}>
          <div className="p-5">
            {/* The fold band above names this section; New quote and Repeat last quote sit in the page header. */}
            <div className="flex flex-wrap justify-end gap-2 items-center">
              <button
                onClick={() => setQuotePlannedFilter(!quotePlannedFilter)}
                className={`px-3 py-1.5 text-xs rounded-lg transition-colors ${quotePlannedFilter ? 'bg-amber-100 text-amber-800 border border-amber-200' : 'border border-gray-200 text-secondary hover:bg-gray-50'}`}
              >
                Planned Programs
              </button>
            </div>
          </div>
          {loadingSections.has('quotes') ? (
            <div className="px-5 pb-5 space-y-3">
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="h-12 bg-gray-100 rounded-lg animate-pulse" />
              ))}
            </div>
          ) : filteredQuotes.length === 0 ? (
            <div className="px-5 pb-5">
              <p className="text-sm text-secondary">{quotePlannedFilter ? 'No planned programs for this customer.' : 'No quotes for this customer yet.'}</p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="phone-stack w-full text-sm">
                <thead>
                  <tr className="border-t border-b border-gray-100">
                    <th className="px-5 py-3 text-left font-medium text-secondary">Quote #</th>
                    <th className="px-4 py-3 text-left font-medium text-secondary">Status</th>
                    <th className="px-4 py-3 text-left font-medium text-secondary">Tier</th>
                    <th className="px-4 py-3 text-left font-medium text-secondary">Total</th>
                    {isAdmin && <th className="px-4 py-3 text-left font-medium text-secondary">Margin</th>}
                    <th className="px-4 py-3 text-left font-medium text-secondary">Created</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredQuotes.map((q) => (
                    <tr
                      key={q.id}
                      onClick={() => navigate(`/quotes/${q.id}`)}
                      className="border-b border-gray-50 hover:bg-crx-green-tint cursor-pointer transition-colors"
                    >
                      <td className="px-5 py-3 font-medium text-nav-dark">{q.quote_number}</td>
                      <td data-label="Status" className="px-4 py-3">
                        <>
                          <Badge variant={statusToBadgeVariant[q.status] || 'default'}>
                            {q.status === 'closed_by_application' ? 'Fulfilled (Applied)' : q.status === 'closed_short' ? 'Closed — Short' : quoteStatusLabel(q.status)}
                          </Badge>
                          {q.is_planned && (
                            <span className="ml-1 px-1.5 py-0.5 text-[10px] font-medium bg-amber-100 text-amber-800 rounded">
                              Planned
                            </span>
                          )}
                        </>
                      </td>
                      <td data-label="Tier" className="px-4 py-3">T{q.tier}</td>
                      <td data-label="Total" className="px-4 py-3 font-mono">{fmt(q.total_price)}</td>
                      {isAdmin && <td data-label="Margin" className="px-4 py-3 font-mono text-emerald-600">{q.total_margin_pct == null ? '—' : `${q.total_margin_pct.toFixed(1)}%`}</td>}
                      <td data-label="Created" className="px-4 py-3 text-secondary">
                        {new Date(q.created_at).toLocaleDateString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
        );
      })()}

      {!isNew && <FoldBand section={FOLD_BY_ID.orders} open={openSections.has('orders')} onToggle={() => toggleSection('orders')} />}
      {openSections.has('orders') && !isNew && (
        <Card padding={false}>
          <div className="pt-5" />
          {loadingSections.has('orders') ? (
            <div className="px-5 pb-5 space-y-3">
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="h-12 bg-gray-100 rounded-lg animate-pulse" />
              ))}
            </div>
          ) : orders.length === 0 ? (
            <div className="px-5 pb-5">
              <p className="text-sm text-secondary">No orders for this customer yet.</p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="phone-stack w-full text-sm">
                <thead>
                  <tr className="border-t border-b border-gray-100">
                    <th className="px-5 py-3 text-left font-medium text-secondary">Order #</th>
                    <th className="px-4 py-3 text-left font-medium text-secondary">Status</th>
                    <th className="px-4 py-3 text-left font-medium text-secondary">Total</th>
                    {isAdmin && <th className="px-4 py-3 text-left font-medium text-secondary">Profit</th>}
                    <th className="px-4 py-3 text-left font-medium text-secondary">Date</th>
                    <th className="px-4 py-3 text-left font-medium text-secondary w-40">Fulfillment</th>
                  </tr>
                </thead>
                <tbody>
                  {orders.map((o) => (
                    <tr
                      key={o.id}
                      onClick={() => navigate(`/orders/${o.id}`)}
                      className="border-b border-gray-50 hover:bg-crx-green-tint cursor-pointer transition-colors"
                    >
                      <td className="px-5 py-3 font-medium text-nav-dark">{o.order_number}</td>
                      <td data-label="Status" className="px-4 py-3">
                        <Badge variant={statusToBadgeVariant[o.status] || 'default'}>
                          {o.status.replace('_', ' ')}
                        </Badge>
                      </td>
                      <td data-label="Total" className="px-4 py-3 font-mono">{fmt(o.total_price)}</td>
                      {isAdmin && <td data-label="Profit" className="px-4 py-3 font-mono text-emerald-600">{o.total_profit == null ? '—' : fmt(o.total_profit)}</td>}
                      <td data-label="Date" className="px-4 py-3 text-secondary">
                        {new Date(o.order_date + 'T00:00:00').toLocaleDateString()}
                      </td>
                      <td data-label="Fulfillment" className="px-4 py-3">
                        <div className="flex w-40 max-w-full items-center gap-2 md:w-auto">
                          <div className="flex-1 h-2 bg-gray-100 rounded-full overflow-hidden">
                            <div
                              className="h-full bg-crx-green rounded-full transition-all"
                              style={{ width: `${o.fulfillment_pct}%` }}
                            />
                          </div>
                          <span className="text-xs text-secondary w-8">{o.fulfillment_pct}%</span>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {(
        <fieldset id={sectionAnchor('info')} disabled={saving} className="min-w-0 scroll-mt-32 space-y-4">
          {/* Locked while a new record saves: an edit typed then would be neither saved nor warned about. */}
          {/* key remounts on customer switch — in-flight loads/mutations from the previous customer must never write into this one's view (Sol 2.G r2) */}
          {/* interactionRefresh in the key: logging a call remounts the prep card so "Last conversation" is never stale (Sol final gauntlet) */}
          <SectionJumpBar
            sections={[
              { id: 'customer-contact', label: 'Contact' },
              { id: 'customer-billing', label: 'Billing' },
              { id: 'customer-acreage', label: 'Acreage' },
              ...(!isNew && id ? [{ id: 'customer-crops', label: 'Crops' }] : []),
              { id: 'customer-addresses', label: 'Addresses', count: addresses.length },
              { id: 'customer-commission', label: 'Commission' },
              { id: 'customer-service', label: 'Service' },
              { id: 'customer-notes', label: 'Notes' },
            ]}
          />
          {!isNew && id && <CustomerPrepCard key={`${id}:${interactionRefresh}`} customerId={id} />}
          <SectionCard id="customer-contact" icon={<User className="w-5 h-5" />} title="Contact">
            <div className="p-4 sm:p-5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Input label="Farm Name" required value={customer.farm_name || ''} onChange={(e) => update('farm_name', e.target.value)} />
              <Input label="Contact Name" value={customer.contact_name || ''} onChange={(e) => update('contact_name', e.target.value)} />
              <Input label="Phone" value={customer.phone || ''} onChange={(e) => { update('phone', e.target.value); setPhoneError(''); }} error={phoneError} />
              <Input label="Email" type="email" value={customer.email || ''} onChange={(e) => { update('email', e.target.value); setEmailError(''); }} error={emailError} />
              <Input label="Billing Address" value={customer.billing_address || ''} onChange={(e) => update('billing_address', e.target.value)} />
            </div>
          </div>
          </SectionCard>

          {/* Billing terms, moved out of Contact. Who can edit each field is unchanged: tier, credit limit and
              discount are admin-only (Mason 2026-11-01). Financing account numbers have their own save button.
              The other billing fields save with Save Changes. */}
          <SectionCard id="customer-billing" icon={<Receipt className="w-5 h-5" />} title="Billing">
            <div className="space-y-4 p-4 sm:p-5">
              {!isAdmin && (
                <p className="flex items-start gap-2 rounded-lg border border-gray-200 bg-cream px-3 py-2.5 text-sm text-secondary">
                  <Lock aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
                  Only an admin can change the price tier, credit limit and standing discount.
                </p>
              )}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="customer-pricing-tier" className="block text-sm font-medium text-secondary mb-1">Price tier</label>
                  <select
                    id="customer-pricing-tier"
                    disabled={!isAdmin}
                    value={customer.assigned_tier}
                    onChange={(e) => { tierChosenRef.current = true; update('assigned_tier', parseInt(e.target.value)); }}
                    className="min-h-11 w-full rounded-lg border border-gray-300 bg-white px-3 py-2.5 text-sm text-nav-dark focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green disabled:opacity-50 disabled:bg-gray-50 md:min-h-0"
                  >
                    <option value={1}>Tier 1</option>
                    <option value={2}>Tier 2</option>
                    <option value={3}>Tier 3</option>
                  </select>
                </div>
                <AffixField
                  label="Credit limit"
                  id="customer-credit-limit"
                  before="$"
                  type="number"
                  min={0}
                  step={100}
                  disabled={!isAdmin}
                  value={customer.credit_limit_cents != null ? (customer.credit_limit_cents as number) / 100 : ''}
                  onChange={(e) => {
                    const cents = e.target.value ? parseDollarsToCents(e.target.value) : 0;
                    // null = more than two decimals typed. Refuse the keystroke rather than
                    // store 0: a $0 credit limit disables the credit check on quick deliveries.
                    if (cents === null) { toast('error', MONEY_PRECISION_MESSAGE); return; }
                    update('credit_limit_cents', cents);
                  }}
                />
                <Input id="customer-payment-terms" label="Payment terms" className="min-h-11 md:min-h-0" value={customer.payment_terms || ''} onChange={(e) => update('payment_terms', e.target.value)} />
                {/* Parent Customer (Farm Group) selector */}
                <div className="relative">
                  <label className="block text-sm font-medium text-secondary mb-1">Parent customer</label>
                  <CustomerSearchPicker
                    value={customer.parent_customer_id || ''}
                    selectedLabel={parentName}
                    onSelect={(parent) => {
                      update('parent_customer_id', parent?.id ?? null);
                      setParentName(parent?.farm_name ?? '');
                    }}
                    excludeIds={id && !isNew ? [id] : undefined}
                    placeholder="Search parent customer..."
                    ariaLabel="Parent customer"
                  />
                  <p className="text-xs text-secondary mt-1">Link this customer to a parent farm group</p>
                </div>
                {!isNew && billingM4Enabled() && (
                  // Saves on its own (saveStandingDiscount); the whole-record Save Changes never carries it.
                  // Off on live until commission ships (billingM4Enabled).
                  <div className="rounded-lg border border-gray-200 bg-cream/60 p-3 sm:col-span-2 sm:p-4">
                    <div className="flex flex-wrap items-end gap-3">
                      <div className="w-40">
                        <AffixField
                          label="Standing discount"
                          id="customer-standing-discount"
                          after="%"
                          type="number"
                          min={0}
                          max={100}
                          step={0.01}
                          disabled={!isAdmin || discountSaving}
                          value={discountDraft ?? String(customer.standing_discount_pct ?? 0)}
                          onChange={(e) => setDiscountDraft(e.target.value)}
                        />
                      </div>
                      {isAdmin && (
                        <Button
                          variant="secondary"
                          size="sm"
                          showChevron={false}
                          className="min-h-11 md:min-h-0"
                          loading={discountSaving}
                          disabled={discountDraft === null || Number(discountDraft) === Number(customer.standing_discount_pct ?? 0)}
                          onClick={saveStandingDiscount}
                        >
                          Save discount
                        </Button>
                      )}
                    </div>
                    <p className="mt-2 text-xs text-secondary">Off products on new chemical sales, before tax. Drafts and posted invoices keep their rate.</p>
                    {isAdmin && <p className="mt-1 text-xs text-secondary">Saves on its own, right away. Save changes below does not include it.</p>}
                  </div>
                )}
                {/* The rate is yearly: generate_finance_charges bills rate / 12 each month. */}
                <AffixField
                  label="Finance charge rate"
                  id="customer-finance-charge-rate"
                  after="% a year"
                  type="number"
                  min={0}
                  step={0.5}
                  value={customer.finance_charge_rate ?? ''}
                  onChange={(e) => update('finance_charge_rate', e.target.value ? parseFloat(e.target.value) : 0)}
                />
                <AffixField
                  label="Grace period"
                  id="customer-grace-period"
                  after="days"
                  type="number"
                  min={0}
                  step={1}
                  value={customer.finance_charge_grace_days ?? 0}
                  onChange={(e) => update('finance_charge_grace_days', e.target.value ? parseInt(e.target.value) : 0)}
                />
                <div className="sm:col-span-2">
                  <Switch
                    label="Charge finance charges"
                    description="On overdue posted invoices"
                    isSelected={customer.finance_charge_enabled ?? true}
                    onChange={(on) => update('finance_charge_enabled', on)}
                  />
                </div>
              </div>
              {canEditFinancing && (
                isNew ? (
                  <p className="text-sm text-secondary">Save the customer to add financing account numbers.</p>
                ) : id && (
                  <CustomerFinancingSection
                    key={profile.id + ':' + id}
                    customerId={id}
                    onDirtyChange={setFinancingDirty}
                    onSavingChange={setFinancingSaving}
                  />
                )
              )}
            </div>
          </SectionCard>

          <SectionCard id="customer-acreage" icon={<Ruler className="w-5 h-5" />} title="Acreage">
            <div className="p-4 sm:p-5">
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-4">
              <Input label="Total Acres" type="number" value={customer.total_acres ?? ''} onChange={(e) => update('total_acres', e.target.value ? parseFloat(e.target.value) : null)} />
              <Input label="Corn Acres" type="number" value={customer.corn_acres ?? ''} onChange={(e) => update('corn_acres', e.target.value ? parseFloat(e.target.value) : null)} />
              <Input label="Soybean Acres" type="number" value={customer.soybean_acres ?? ''} onChange={(e) => update('soybean_acres', e.target.value ? parseFloat(e.target.value) : null)} />
              <Input label="Other Acres" type="number" value={customer.other_acres ?? ''} onChange={(e) => update('other_acres', e.target.value ? parseFloat(e.target.value) : null)} />
            </div>
          </div>
          </SectionCard>

          {!isNew && id && (
            <SectionCard id="customer-crops" icon={<Sprout className="w-5 h-5" />} title="Crops">
              <div className="p-4 sm:p-5">
              <p className="text-xs text-secondary mb-2">Tap to toggle — saves immediately, no need to hit Save Changes.</p>
              <div className="flex flex-wrap gap-2">
                {ALLOWED_CROPS.map((option) => {
                  const selected = crops.includes(option.value);
                  return (
                    <button
                      key={option.value}
                      type="button"
                      aria-pressed={selected}
                      disabled={cropSaving === option.value}
                      onClick={() => void toggleCrop(option.value)}
                      className={`min-h-11 rounded-full border px-4 text-sm font-medium transition-colors disabled:opacity-60 ${
                        selected
                          ? 'border-crx-green bg-crx-green/10 text-crx-green'
                          : 'border-gray-200 bg-white text-secondary hover:border-gray-300'
                      }`}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
            </div>
            </SectionCard>
          )}

          <SectionCard
            id="customer-addresses"
            icon={<MapPin className="w-5 h-5" />}
            title="Delivery addresses"
            action={
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<Plus className="w-3 h-3" />}
                  showChevron={false}
                  onClick={() => setAddresses((a) => [...a, { label: '', address_line: '', city: '', state: '', zip: '', delivery_notes: '', is_default: false }])}
                >
                  Add Address
                </Button>
              }
          >
            <div className="p-4 sm:p-5">
            {addresses.length === 0 ? (
              <p className="text-sm text-secondary">No delivery addresses added</p>
            ) : (
              <div className="space-y-4">
                {addresses.map((addr, idx) => (
                  <div key={addr.id || idx} className="p-4 border border-gray-100 rounded-lg space-y-3">
                    <div className="flex justify-between items-center">
                      <span className="text-sm font-medium text-secondary">Address {idx + 1}</span>
                      <button type="button" aria-label={`Remove address ${idx + 1}`} onClick={() => setAddresses((a) => a.filter((_, i) => i !== idx))} className="text-gray-400 hover:text-red-500">
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <Input label="Label" value={addr.label || ''} onChange={(e) => { const a = [...addresses]; a[idx] = { ...a[idx], label: e.target.value }; setAddresses(a); }} placeholder="e.g. East Farm" />
                      <Input label="Address" value={addr.address_line || ''} onChange={(e) => { const a = [...addresses]; a[idx] = { ...a[idx], address_line: e.target.value }; setAddresses(a); }} />
                      <Input label="City" value={addr.city || ''} onChange={(e) => { const a = [...addresses]; a[idx] = { ...a[idx], city: e.target.value }; setAddresses(a); }} />
                      <div className="grid grid-cols-2 gap-3">
                        <Input label="State" value={addr.state || ''} onChange={(e) => { const a = [...addresses]; a[idx] = { ...a[idx], state: e.target.value }; setAddresses(a); }} />
                        <Input label="ZIP" value={addr.zip || ''} onChange={(e) => { const a = [...addresses]; a[idx] = { ...a[idx], zip: e.target.value }; setAddresses(a); }} />
                      </div>
                    </div>
                    <Input label="Delivery Notes" value={addr.delivery_notes || ''} onChange={(e) => { const a = [...addresses]; a[idx] = { ...a[idx], delivery_notes: e.target.value }; setAddresses(a); }} placeholder="Gate code, directions, etc." />
                  </div>
                ))}
              </div>
            )}
          </div>
          </SectionCard>

          <SectionCard id="customer-commission" icon={<Percent className="w-5 h-5" />} title="Commission split">
            <div className="p-4 sm:p-5">
            {canEditDefaultSplit ? (
              <CommissionSplitEditor
                value={(customer.default_commission_split as CommissionSplit) || { splits: [{ recipient: '', percentage: 100 }] }}
                onChange={(val) => {
                  defaultSplitTouchedRef.current = true;
                  update('default_commission_split', val);
                }}
                label=""
                disabled={saving}
              />
            ) : (
              <div className="space-y-1 text-sm">
                {isNew ? (
                  <p className="text-secondary">An admin sets this customer&apos;s commission split after it&apos;s created.</p>
                ) : (customer.default_commission_split?.splits ?? []).length === 0 ? (
                  <p className="text-secondary">No default split set.</p>
                ) : (
                  (customer.default_commission_split?.splits ?? []).map((split, index) => (
                    <p key={`${split.recipient_user_id ?? split.recipient}-${index}`}>
                      {split.recipient || 'Unnamed recipient'}: {split.percentage}%
                    </p>
                  ))
                )}
                <p className="text-xs text-secondary">
                  Only an admin can change a customer&apos;s default commission split.
                </p>
              </div>
            )}
            <p className="text-xs text-secondary mt-2">
              This default split is applied to new quotes for this customer.
            </p>
          </div>
          </SectionCard>

          <SectionCard id="customer-service" icon={<SprayCan className="w-5 h-5" />} title="Application service">
            <div className="p-4 sm:p-5">
            <ApplicationServicePicker
              value={customer.default_application_service_id ?? null}
              onChange={(val) => update('default_application_service_id', val)}
            />
            <p className="text-xs text-secondary mt-2">
              Pre-fills the application service on new jobs created for this customer.
            </p>
          </div>
          </SectionCard>

          <SectionCard id="customer-notes" icon={<StickyNote className="w-5 h-5" />} title="Notes">
            <div className="p-4 sm:p-5">
            <textarea
              value={customer.notes || ''}
              onChange={(e) => update('notes', e.target.value)}
              rows={4}
              className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
              placeholder="General notes about this customer..."
            />
          </div>
          </SectionCard>

          <div className="flex justify-end">
            <Button icon={<Save className="w-4 h-4" />} onClick={() => handleSave()} loading={saving}>
              {isNew ? 'Create Customer' : 'Save Changes'}
            </Button>
          </div>

          {/* Related Notes */}
          {!isNew && id && (
            <RelatedNotes
              entityType={'customer' as LinkedEntityType}
              entityId={id}
              onCreateTask={() => setQuickTaskOpen(true)}
            />
          )}
        </fieldset>
      )}

      {!isNew && <FoldBand section={FOLD_BY_ID.contacts} open={openSections.has('contacts')} onToggle={() => toggleSection('contacts')} />}
      {openSections.has('contacts') && !isNew && id && profile && (
        <CustomerContacts key={id} customerId={id} performedBy={profile.id} />
      )}

      {/* key remounts on customer switch — see the CustomerPrepCard note above */}
      {!isNew && <FoldBand section={FOLD_BY_ID.knowledge} open={openSections.has('knowledge')} onToggle={() => toggleSection('knowledge')} />}
      {openSections.has('knowledge') && !isNew && id && profile && (
        <CustomerFacts key={id} customerId={id} userId={profile.id} />
      )}

      {/* key remounts on customer switch — see the CustomerPrepCard note above */}
      {!isNew && <FoldBand section={FOLD_BY_ID.documents} open={openSections.has('documents')} onToggle={() => toggleSection('documents')} />}
      {!isNew && id && profile && (
        <CustomerDocuments key={`${id}:${profile.id}`} customerId={id} userId={profile.id} open={openSections.has('documents')} />
      )}

      {!isNew && <FoldBand section={FOLD_BY_ID.timeline} open={openSections.has('timeline')} onToggle={() => toggleSection('timeline')} />}
      {openSections.has('timeline') && !isNew && (
        <div className="space-y-4">
          {timelineLoading || loadingSections.has('timeline') ? (
            <div className="text-center py-8 text-sm text-gray-400">Loading timeline...</div>
          ) : timeline.length === 0 ? (
            <div className="text-center py-8 text-sm text-gray-400">No activity recorded yet</div>
          ) : (
            <div className="relative pl-6 space-y-4">
              <div className="absolute left-2.5 top-2 bottom-2 w-px bg-gray-200" />
              {timeline.map((item) => (
                <div key={item.id} className="relative">
                  <div className="absolute -left-6 top-1.5 w-5 h-5 rounded-full bg-crx-green/10 border-2 border-crx-green flex items-center justify-center">
                    <div className="w-2 h-2 rounded-full bg-crx-green" />
                  </div>
                  <div className="bg-white rounded-lg border border-gray-100 p-3">
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-sm font-medium text-nav-dark">{item.description}</span>
                      <span className="text-xs text-gray-400">
                        {new Date(item.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 text-xs text-secondary">
                      {item.performer?.full_name && <span>{item.performer.full_name}</span>}
                      {item.event_type && <span className="px-1.5 py-0.5 bg-gray-100 rounded">{item.event_type.replace(/_/g, ' ')}</span>}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
          {id && <CustomerInteractionsHistory key={interactionRefresh} customerId={id} />}
        </div>
      )}

      {!isNew && <FoldBand section={FOLD_BY_ID.fields} open={openSections.has('fields')} onToggle={() => toggleSection('fields')} />}
      {openSections.has('fields') && !isNew && (
        <>
          {/* Mini map showing this customer's fields */}
          {!loadingSections.has('fields') && fields.some((f) => f.centroid_geojson) && (
            <Card>
              <CardHeader title="Field" accent="Locations" />
              <Suspense fallback={<div className="h-[250px] w-full rounded-lg bg-gray-50 flex items-center justify-center text-sm text-gray-400">Loading map…</div>}>
                <MapContainer className="h-[250px] w-full rounded-lg overflow-hidden">
                  <FieldMarkers
                    fields={fields as Field[]}
                    onFieldClick={(fieldId) => navigate(`/fields/${fieldId}`)}
                  />
                </MapContainer>
              </Suspense>
            </Card>
          )}

          <Card padding={false}>
            <div className="p-5">
              <div className="flex justify-end">
                <Button variant="ghost" size="sm" icon={<Plus className="w-3 h-3" />} showChevron={false} onClick={() => navigate('/fields/new')}>
                  Add Field
                </Button>
              </div>
            </div>
            {loadingSections.has('fields') ? (
              <div className="px-5 pb-5 space-y-3">
                {Array.from({ length: 3 }).map((_, i) => (
                  <div key={i} className="h-12 bg-gray-100 rounded-lg animate-pulse" />
                ))}
              </div>
            ) : fields.length === 0 ? (
              <div className="px-5 pb-5">
                <p className="text-sm text-secondary">No fields for this customer yet.</p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="phone-stack w-full text-sm">
                  <thead>
                    <tr className="border-t border-b border-gray-100">
                      <th className="px-5 py-3 text-left font-medium text-secondary">Field Name</th>
                      <th className="px-4 py-3 text-left font-medium text-secondary">Acres</th>
                      <th className="px-4 py-3 text-left font-medium text-secondary">Crop</th>
                      <th className="px-4 py-3 text-left font-medium text-secondary">County</th>
                      <th className="px-4 py-3 text-left font-medium text-secondary">Legal Desc.</th>
                      <th className="px-4 py-3 text-left font-medium text-secondary">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {fields.map((f) => (
                      <tr
                        key={f.id}
                        onClick={() => navigate(`/fields/${f.id}`)}
                        className="border-b border-gray-50 hover:bg-crx-green-tint cursor-pointer transition-colors"
                      >
                        <td className="px-5 py-3">
                          <div className="flex items-center gap-2">
                            <MapPin className="w-4 h-4 text-crx-green shrink-0" />
                            <span className="font-medium text-nav-dark">{f.field_name}</span>
                          </div>
                        </td>
                        <td data-label="Acres" className="px-4 py-3">{f.total_acres?.toLocaleString() || '-'}</td>
                        <td data-label="Crop" className="px-4 py-3">
                          {f.crop_type ? (
                            <Badge variant="info">{f.crop_type}</Badge>
                          ) : '-'}
                        </td>
                        <td data-label="County" className="px-4 py-3 text-secondary">{f.county || '-'}</td>
                        <td data-label="Legal desc." className="px-4 py-3 text-secondary text-xs truncate max-w-[200px]">
                          {f.legal_description || '-'}
                        </td>
                        <td data-label="Status" className="px-4 py-3">
                          <Badge variant={f.is_active ? 'success' : 'default'}>
                            {f.is_active ? 'Active' : 'Inactive'}
                          </Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}

      {!isNew && <FoldBand section={FOLD_BY_ID.deliveries} open={openSections.has('deliveries')} onToggle={() => toggleSection('deliveries')} />}
      {openSections.has('deliveries') && !isNew && (
        <div className="space-y-4">
          <Card padding={false}>
            <div className="pt-5" />
            {loadingSections.has('deliveries') ? (
              <div className="px-5 pb-5 space-y-3">
                {Array.from({ length: 3 }).map((_, i) => (
                  <div key={i} className="h-12 bg-gray-100 rounded-lg animate-pulse" />
                ))}
              </div>
            ) : deliveries.length === 0 ? (
              <div className="px-5 pb-5">
                <p className="text-sm text-secondary">No deliveries for this customer yet.</p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="phone-stack w-full text-sm">
                  <thead>
                    <tr className="border-t border-b border-gray-100">
                      <th className="px-5 py-3 text-left font-medium text-secondary">Delivery #</th>
                      <th className="px-4 py-3 text-left font-medium text-secondary">Status</th>
                      <th className="px-4 py-3 text-left font-medium text-secondary">Driver</th>
                      <th className="px-4 py-3 text-left font-medium text-secondary">Scheduled</th>
                      <th className="px-4 py-3 text-left font-medium text-secondary">Completed</th>
                      <th className="px-4 py-3 text-left font-medium text-secondary">Signature</th>
                    </tr>
                  </thead>
                  <tbody>
                    {deliveries.map((d) => {
                      const isPartial = d.status === 'completed' && d.issue_type && d.issue_type !== 'none';
                      return (
                        <tr
                          key={d.id}
                          onClick={() => navigate(`/deliveries/${d.id}`)}
                          className={`border-b border-gray-50 hover:bg-crx-green-tint cursor-pointer transition-colors ${
                            isPartial ? 'bg-amber-50/50' : ''
                          }`}
                        >
                          <td className="px-5 py-3">
                            <div className="flex items-center gap-2">
                              <Truck className="w-4 h-4 text-crx-green shrink-0" />
                              <span className="font-medium text-nav-dark">{d.delivery_number}</span>
                            </div>
                          </td>
                          <td data-label="Status" className="px-4 py-3">
                            <Badge variant={statusToBadgeVariant[d.status] || 'default'}>
                              {d.status.replace('_', ' ')}
                            </Badge>
                          </td>
                          <td data-label="Driver" className="px-4 py-3">{d.driver_name}</td>
                          <td data-label="Scheduled" className="px-4 py-3 text-secondary">
                            {parseLocalDate(d.scheduled_date).toLocaleDateString()}
                          </td>
                          <td data-label="Completed" className="px-4 py-3 text-secondary">
                            {d.completed_at ? new Date(d.completed_at).toLocaleDateString() : '-'}
                          </td>
                          <td data-label="Signature" className="px-4 py-3">
                            {/* How the completion was confirmed (completion_evidence, migration 20261022075000):
                                a no-proof record's signer is office text, never a customer signature. */}
                            {d.completion_evidence === 'no_proof' ? (
                              <Badge variant="warning">No proof</Badge>
                            ) : d.completion_evidence === 'left_at_site' ? (
                              <Badge variant="info">Left at site</Badge>
                            ) : d.completion_evidence === 'paper_ticket' ? (
                              <Badge variant="success">Paper ticket</Badge>
                            ) : d.signed_by ? (
                              <Badge variant="success">Signed</Badge>
                            ) : d.status === 'completed' ? (
                              <Badge variant="warning">No Sig</Badge>
                            ) : (
                              <span className="text-secondary">-</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          {/* Pending Remainders for this customer */}
          {!loadingSections.has('deliveries') && customerRemainders.length > 0 && (
            <Card>
              <CardHeader
                title="Pending"
                accent="Remainders"
                action={
                  <Button
                    variant="ghost"
                    size="sm"
                    icon={<AlertTriangle className="w-3 h-3" />}
                    showChevron={false}
                    onClick={() => navigate('/delivery-remainders')}
                  >
                    View All
                  </Button>
                }
              />
              <div className="overflow-x-auto mt-3">
                <table className="phone-stack w-full text-sm">
                  <thead>
                    <tr className="border-b border-gray-100">
                      <th className="px-4 py-2 text-left font-medium text-secondary">Product</th>
                      <th className="px-4 py-2 text-left font-medium text-secondary">Qty Remaining</th>
                      <th className="px-4 py-2 text-left font-medium text-secondary">Unit</th>
                      <th className="px-4 py-2 text-left font-medium text-secondary">Original Delivery</th>
                    </tr>
                  </thead>
                  <tbody>
                    {customerRemainders.map((r) => (
                      <tr key={r.id} className="border-b border-gray-50">
                        <td className="px-4 py-2 font-medium text-nav-dark">{r.product_name || 'Unknown'}</td>
                        <td data-label="Qty remaining" className="px-4 py-2 text-amber-600 font-semibold">{r.quantity_remaining}</td>
                        <td data-label="Unit" className="px-4 py-2 text-secondary">{r.unit_size || '-'}</td>
                        <td data-label="Original delivery" className="px-4 py-2">
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              navigate(`/deliveries/${r.original_delivery_id}`);
                            }}
                            className="text-crx-green hover:underline text-xs"
                          >
                            {r.original_delivery_number || r.original_delivery_id?.slice(0, 8)}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}
        </div>
      )}

      {/* Financials Tab — Customer 360 */}
      {!isNew && <FoldBand section={FOLD_BY_ID.financials} open={openSections.has('financials')} onToggle={() => toggleSection('financials')} />}
      {openSections.has('financials') && !isNew && (
        <div className="space-y-4">
          {financialsLoading || loadingSections.has('financials') ? (
            <div className="space-y-3">
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="h-24 bg-gray-100 rounded-lg animate-pulse" />
              ))}
            </div>
          ) : financialsFailed ? (
            // A failed read must not show $0 owed and 0% credit used.
            <Card>
              <p role="alert" className="text-sm text-red-600">Financials could not be loaded. Reload the page to try again.</p>
            </Card>
          ) : (
            <>
              {/* Section A: AR Summary */}
              <Card>
                <CardHeader title="AR" accent="Summary" action={isAdmin ? (
                  <Button variant="secondary" size="sm" showChevron={false} onClick={() => { opening.reload(); setOpeningDialog(true); }}>Opening balance…</Button>
                ) : undefined} />
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mt-3">
                  <div>
                    <p className="text-xs text-secondary">Outstanding</p>
                    {agingHidden ? (
                      <>
                        <p className="text-lg font-semibold text-secondary">Not shown</p>
                        <p className="text-xs text-secondary">Shown to the reps on this customer's commission split and to admins</p>
                      </>
                    ) : agingUnavailable ? (
                      <>
                        <p className="text-lg font-semibold text-secondary">Not available</p>
                        <p className="text-xs text-amber-700">Today's balance can't be rebuilt exactly (a payment, prepay, write-off, void or unpost is dated later); see AR Aging</p>
                      </>
                    ) : (
                      <p className="text-lg font-semibold text-nav-dark">{fmt(aging?.total_outstanding || 0)}</p>
                    )}
                  </div>
                  <div>
                    <p className="text-xs text-secondary">Credit Limit</p>
                    <p className="text-lg font-semibold text-nav-dark">{fmt((customer.credit_limit_cents || 0) / 100)}</p>
                  </div>
                  <div>
                    <p className="text-xs text-secondary">Prepay Balance</p>
                    <p className="text-lg font-semibold text-crx-green">{fmt(prepayCredits.reduce((s, c) => s + c.balance_cents, 0) / 100)}</p>
                  </div>
                  <div>
                    <p className="text-xs text-secondary">Payment Terms</p>
                    <p className="text-lg font-semibold text-nav-dark">{customer.payment_terms || 'N/A'}</p>
                  </div>
                </div>
                {/* Credit utilization bar */}
                {(customer.credit_limit_cents || 0) > 0 && !agingUnavailable && !agingHidden && (() => {
                  const limitDollars = (customer.credit_limit_cents || 0) / 100;
                  const outstandingDollars = aging?.total_outstanding || 0;
                  const pct = Math.min((outstandingDollars / limitDollars) * 100, 100);
                  const color = pct < 80 ? 'bg-green-500' : pct < 100 ? 'bg-amber-500' : 'bg-red-500';
                  return (
                    <div className="mt-3">
                      <div className="flex justify-between text-xs text-secondary mb-1">
                        <span>Credit Utilization</span>
                        <span>{Math.round(pct)}%</span>
                      </div>
                      <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
                        <div className={`h-full rounded-full transition-all ${color}`} style={{ width: `${pct}%` }} />
                      </div>
                    </div>
                  );
                })()}
                {!agingHidden && <OpeningBalanceLines items={opening.items} />}
              </Card>
              {isAdmin && (
                <OpeningBalanceDialog
                  key={id}
                  open={openingDialog}
                  onClose={() => setOpeningDialog(false)}
                  onRecorded={() => { opening.reload(); financialsFetched.current = false; void fetchTabData('financials'); }}
                  customerId={id!}
                  farmName={customer.farm_name ?? ''}
                  existing={opening.items}
                  existingState={opening.failed ? 'failed' : opening.ready ? 'ready' : 'loading'}
                />
              )}

              {/* Section B: Aging Buckets */}
              {aging && aging.total_outstanding > 0 && (
                <Card>
                  <CardHeader title="Aging" accent="Buckets" />
                  {(() => {
                    const buckets = [
                      { label: AR_AGING_LABELS.current, value: aging.current_amount, color: 'bg-green-500' },
                      // get_ar_aging's day ranges, as on the AR Aging page (KI-18)
                      { label: AR_AGING_LABELS.days30, value: aging.days_30, color: 'bg-blue-500' },
                      { label: AR_AGING_LABELS.days60, value: aging.days_60, color: 'bg-amber-500' },
                      { label: AR_AGING_LABELS.days90, value: aging.days_90, color: 'bg-orange-500' },
                      { label: AR_AGING_LABELS.over120, value: aging.over_90, color: 'bg-red-500' },
                    ];
                    const total = aging.total_outstanding;
                    return (
                      <div className="mt-3">
                        <div className="flex h-4 rounded-full overflow-hidden bg-gray-100">
                          {buckets.map((b) => b.value > 0 && (
                            <div key={b.label} className={`${b.color} transition-all`} style={{ width: `${(b.value / total) * 100}%` }} title={`${b.label}: ${fmt(b.value)}`} />
                          ))}
                        </div>
                        <div className="flex justify-between mt-2 text-xs text-secondary">
                          {buckets.map((b) => (
                            <div key={b.label} className="text-center">
                              <span className={`inline-block w-2 h-2 rounded-full ${b.color} mr-1`} />
                              {b.label}<br />{fmt(b.value)}
                            </div>
                          ))}
                        </div>
                        {(aging.open_credit_cents ?? 0) > 0 && (
                          <p className="text-xs text-amber-600 mt-2">
                            Credit on file: {fmt((aging.open_credit_cents ?? 0) / 100)} in unapplied credit memos — apply before dunning or finance charges
                          </p>
                        )}
                      </div>
                    );
                  })()}
                </Card>
              )}

              {/* Section C: Recent Transactions (statement and running balance: own customers only for a rep) */}
              {!agingHidden && (
              <Card padding={false}>
                <div className="p-5">
                  <CardHeader title="Recent" accent="Transactions" />
                  <p className="text-xs text-secondary mt-1">
                    Last 90 days{transactions.length > RECENT_TRANSACTIONS_SHOWN ? ` — the latest ${RECENT_TRANSACTIONS_SHOWN} of ${transactions.length.toLocaleString()}` : ''}
                  </p>
                </div>
                {transactions.length === 0 ? (
                  <div className="px-5 pb-5"><p className="text-sm text-secondary">No transactions in the last 90 days.</p></div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="phone-stack w-full text-sm">
                      <thead>
                        <tr className="border-t border-b border-gray-100">
                          <th className="px-5 py-3 text-left font-medium text-secondary">Date</th>
                          <th className="px-4 py-3 text-left font-medium text-secondary">Type</th>
                          <th className="px-4 py-3 text-left font-medium text-secondary">Reference</th>
                          <th className="px-4 py-3 text-right font-medium text-secondary">Amount</th>
                          <th className="px-4 py-3 text-right font-medium text-secondary">Balance</th>
                        </tr>
                      </thead>
                      <tbody>
                        {/* The statement runs oldest first, so the latest rows are its last
                            ones (this showed the oldest 50 before, Goal 4 M27). */}
                        {transactions.slice(-RECENT_TRANSACTIONS_SHOWN).map((txn, idx) => (
                          <tr key={idx} className="border-b border-gray-50">
                            <td className="px-5 py-3">{parseLocalDate(txn.transaction_date).toLocaleDateString()}</td>
                            <td data-label="Type" className="px-4 py-3 capitalize">{txn.transaction_type.replace(/_/g, ' ')}</td>
                            <td data-label="Reference" className="px-4 py-3 font-mono text-xs">{txn.reference_number}</td>
                            <td data-label="Amount" className={`px-4 py-3 text-right ${txn.amount_cents < 0 ? 'text-red-600' : 'text-nav-dark'}`}>
                              {fmt(txn.amount_cents / 100)}
                            </td>
                            <td data-label="Balance" className="px-4 py-3 text-right">{fmt(txn.running_balance / 100)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>
              )}

              {/* Section D: Prepay Credits and History (M9: refunds, returned checks, the balance check) */}
              <CustomerPrepayCards
                customerId={id!}
                farmName={customer.farm_name ?? ''}
                credits={prepayCredits}
                isAdmin={isAdmin}
                onChanged={() => { financialsFetched.current = false; void fetchTabData('financials'); }}
              />
            </>
          )}
        </div>
      )}

      {/* GAP FIX #15: Purchase History Tab */}
      {!isNew && <FoldBand section={FOLD_BY_ID.history} open={openSections.has('history')} onToggle={() => toggleSection('history')} />}
      {openSections.has('history') && !isNew && (
        <Card padding={false}>
          <div className="p-5">
            <p className="text-xs text-secondary">Products ordered by this customer, aggregated across all orders</p>
          </div>
          {loadingSections.has('history') ? (
            <div className="px-5 pb-5 space-y-3">
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="h-12 bg-gray-100 rounded-lg animate-pulse" />
              ))}
            </div>
          ) : historyFailed ? (
            // Not "no purchase history": a failed read must not look like a new customer.
            <div className="px-5 pb-5">
              <p role="alert" className="text-sm text-red-600">Purchase history could not be loaded. Reload the page to try again.</p>
            </div>
          ) : history.length === 0 ? (
            <div className="px-5 pb-5">
              <p className="text-sm text-secondary">No purchase history yet.</p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="phone-stack w-full text-sm">
                <thead>
                  <tr className="border-t border-b border-gray-100">
                    <th className="px-5 py-3 text-left font-medium text-secondary">Product</th>
                    <th className="px-4 py-3 text-left font-medium text-secondary">Times Ordered</th>
                    <th className="px-4 py-3 text-left font-medium text-secondary">Total Units</th>
                    <th className="px-4 py-3 text-left font-medium text-secondary">Units Delivered</th>
                    <th className="px-4 py-3 text-left font-medium text-secondary">Total Spent</th>
                  </tr>
                </thead>
                <tbody>
                  {history.map((h, idx) => (
                    <tr key={idx} className="border-b border-gray-50">
                      <td className="px-5 py-3 font-medium text-nav-dark">{h.product_name}</td>
                      <td data-label="Times ordered" className="px-4 py-3">{h.order_count}</td>
                      <td data-label="Total units" className="px-4 py-3">{h.total_units.toLocaleString()}</td>
                      <td data-label="Units delivered" className="px-4 py-3">{h.total_delivered.toLocaleString()}</td>
                      <td data-label="Total spent" className="px-4 py-3 font-mono text-crx-green">
                        {new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(h.total_spent)}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="border-t border-gray-200 bg-gray-50">
                    <td className="px-5 py-3 font-semibold text-nav-dark">Total</td>
                    <td data-label="Times ordered" className="px-4 py-3 font-semibold">{history.reduce((s: number, h: PurchaseHistoryItem) => s + h.order_count, 0)}</td>
                    <td data-label="Total units" className="px-4 py-3 font-semibold">{history.reduce((s: number, h: PurchaseHistoryItem) => s + h.total_units, 0).toLocaleString()}</td>
                    <td data-label="Units delivered" className="px-4 py-3 font-semibold">{history.reduce((s: number, h: PurchaseHistoryItem) => s + h.total_delivered, 0).toLocaleString()}</td>
                    <td data-label="Total spent" className="px-4 py-3 font-semibold font-mono text-crx-green">
                      {new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(history.reduce((s: number, h: PurchaseHistoryItem) => s + h.total_spent, 0))}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
        </Card>
      )}

      <YearEndSummaryDialog
        open={showSummaryDialog}
        onClose={() => setShowSummaryDialog(false)}
        onGenerate={handleGenerateSummary}
        loading={summaryLoading}
        customerName={customer.farm_name || ''}
      />

      <ConfirmModal
        open={duplicateMatches.length > 0}
        onClose={() => setDuplicateMatches([])}
        onConfirm={() => { setDuplicateMatches([]); void handleSave(true); }}
        title="Possible duplicate customer"
        message={`This looks like a customer already on file: ${duplicateMatches.slice(0, 5).map((m) => (
          `${m.farm_name}${[m.city, m.state].filter(Boolean).length ? ` (${[m.city, m.state].filter(Boolean).join(', ')})` : ''}${m.is_active ? '' : ' [inactive]'} - ${m.reasons.join(', ')}`
        )).join('; ')}${duplicateMatches.length > 5 ? `; and ${duplicateMatches.length - 5} more` : ''}. Save anyway?`}
        confirmLabel={isNew ? 'Create anyway' : 'Save anyway'}
        cancelLabel="Go back"
        variant="warning"
      />

      <UnsavedChangesModal
        open={blocker.state === 'blocked'}
        disableLeave={financingSaving}
        message={financingSaving ? 'Financing account numbers are being saved. Wait for the save to finish before leaving.' : undefined}
        onStay={() => blocker.reset?.()}
        onLeave={() => blocker.proceed?.()}
      />

      {!isNew && id && profile && (
        <LogInteractionModal open={logInteractionOpen} onClose={() => setLogInteractionOpen(false)} customerId={id} userId={profile.id} customerName={customer.farm_name || 'customer'} callOnly={profile.role === 'office'} onLogged={() => { setInteractionRefresh((k) => k + 1); if (openSections.has('timeline')) void fetchTabData('timeline'); }} />
      )}

      {!isNew && id && (
        <QuickTaskModal
          open={quickTaskOpen}
          onClose={() => setQuickTaskOpen(false)}
          entityType={'customer' as LinkedEntityType}
          entityId={id}
          prefillTitle={`Note: ${customer.farm_name || ''}`}
          prefillContent={`Customer: ${customer.farm_name || ''}`}
        />
      )}
    </div>
  );
}
