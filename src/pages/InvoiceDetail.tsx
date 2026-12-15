import { Fragment, useEffect, useState, useCallback, useRef } from 'react';
import { billingM4Enabled } from '../lib/billingFeatures';
import { Link, useParams, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Ban, Plus, Trash2, Search, FileText, Truck, Mail, RotateCcw, AlertTriangle, ShoppingCart, ChevronRight, Lock, AlertCircle,
} from 'lucide-react';
import Card from '../components/ui/Card';
import Button from '../components/ui/Button';
import Badge, { statusToBadgeVariant } from '../components/ui/Badge';
import Input from '../components/ui/Input';
import Modal from '../components/ui/Modal';
import { LoadFailedState } from '../components/ui/EmptyState';
import { useToast } from '../components/ui/Toast';
import { useAuth } from '../contexts/AuthContext';
import { useBelowCostApproval } from '../contexts/BelowCostApprovalContext';
import { supabase, sanitizeError, assertRpcResult, describePostInvoiceBlock, hasRpcCode, rpcAuthErrorMessage, RpcErrorCodes } from '../lib/db';
import {
  PAYMENT_RETRY_REFUSED_MESSAGE,
  duplicateCheckMessage,
  readDuplicateOutcome,
  showDuplicateRefusal,
  useTwoTapRecordAnyway,
  type DuplicateOutcome,
} from '../lib/paymentDuplicate';
import { requireGroupVersions, requirePostVersion } from '../lib/invoicePostVersion';
import { useUnsavedChanges } from '../hooks/useUnsavedChanges';
import UnsavedChangesModal from '../components/ui/UnsavedChangesModal';
import { assertInvoiceSendable } from '../lib/invoiceSendDisposition';
import { INVOICE_BILL_TO_COLUMNS, invoiceEmailKey, type InvoiceBillTo } from '../lib/invoiceBulkEmail';
import { useIdempotencyKey } from '../hooks/useIdempotencyKey';
import { useSaveShortcut } from '../hooks/useSaveShortcut';
import { generateIdempotencyKey, getIdempotencyBindingRejection, getIdempotencyMismatchResult, isDefinitiveRpcRejection, isMissingIntentBindingColumn, legacyIntentChanged } from '../lib/idempotency';
import { MONEY_PRECISION_MESSAGE, parseDollarsToCents } from '../lib/parseCents';
import PriceInput from '../components/invoices/PriceInput';
import { linePriceProblem } from '../lib/priceProblem';
import VendorSelect from '../components/orders/VendorSelect';
import { useVendorNames } from '../lib/useVendorNames';
import type { Invoice, InvoiceChargeType, InvoiceType, InvoiceStatus, Product, Customer, InvoiceShare, InvoicePrintOptions } from '../types';
import { CHARGE_TYPE_OPTIONS, chargeTypeLabel, fromScratchLinesProblem, invoiceBreakdown, invoiceMarginCents, isChargeLine, isComputedChargeLine, isFromScratchInvoice } from '../lib/invoiceChargeLines';
import { assertInvoiceLinesLoaded, isBillSplitInvoice, loadBillSplitPayers, readsBillSplitPayers, type BillSplitPayer, downloadInvoicePdf, downloadInvoicePdfPages, loadInvoiceActivity, loadInvoicePdfDataById, readablePayerPages, deriveFieldAppAppliedAcres, groupReturnCreditDisplayItems, InvoiceDetailsUnavailableError, mapInvoicePdfItem, type InvoicePdfData } from '../lib/invoicePdf';
import { formatCents as fmt, formatCentsMinus, centsTimesQuantity, centsToDollarInput } from '../lib/money';
import { formatSharePct, invoiceStatusBadge, statusLabel } from '../lib/statusLabel';
import { getTierPrice } from '../lib/quoteCalc';
import { ilikeOrPattern } from '../lib/recordSearch';
import { withBelowCostReason } from '../lib/belowCostApproval';
import { sendEmail, buildEmailHtml, invoiceEmailSnapshot, isInvoiceEmailSuppressed } from '../lib/emailService';
import { logActivity } from '../lib/activityLogger';
import { runCriticalAction } from '../lib/criticalAction';
import { retryGenericInvoiceCutover } from '../lib/genericInvoiceCutoverRetry';
import { Sentry } from '../lib/sentry';
import { fetchAllRows, pageWithList } from '../lib/pagedRead';
import { checkRUPCompliance, rupRegisterDisposition, RUP_POST_CHECK_FAILED_MESSAGE } from '../lib/rupCompliance';
import { GROUP_CHECK_FAILED, groupMemberRupFinding, type GroupMemberRupInput } from '../lib/splitGroupPostChecks';
import { brandDeliveryIds, brandPostWarningText, invoiceBrandWarnings, type BrandWarningLine } from '../lib/invoiceBrandWarnings';
import { hasRepeatedBrandTrip, invoiceBrandNotes } from '../../supabase/functions/_shared/brandNotes.ts';
import { loadDeliveryPicks } from '../lib/deliveryBrandPaper';
import Breadcrumbs from '../components/ui/Breadcrumbs';
import NextDraftButton from '../components/invoices/NextDraftButton';
import { invoiceDateTooFarProblem, latestInvoiceDate, todayInBusinessTz, parseLocalDate } from '../lib/dateUtils';
import { dueDateFromTerms } from '../lib/paymentTerms';
import WriteOffModal from '../components/invoices/WriteOffModal';
import StandingDiscountControl from '../components/invoices/StandingDiscountControl';
import InvoiceAmountDue, { type EarlyPayView } from '../components/invoices/InvoiceAmountDue';
import EarlyPayDiscountDialog, { EarlyPayChangeButton } from '../components/invoices/EarlyPayDiscountDialog';
import EarlyPayLine from '../components/invoices/EarlyPayLine';
import { earlyPayLine, earlyPayMissedText, earlyPayPdfLines } from '../lib/earlyPay';
import InvoicePayersTable from '../components/invoices/InvoicePayersTable';
import InvoicePaymentsCard from '../components/invoices/InvoicePaymentsCard';
import InvoiceActionsBar from '../components/invoices/InvoiceActionsBar';
import WatchdogFlagBanner from '../components/watchdog/WatchdogFlagBanner';
import InvoicePrintDialog from '../components/invoices/InvoicePrintDialog';
import ConfirmModal from '../components/ui/ConfirmModal';
import TransactionThread from '../components/ui/TransactionThread';
import { useCreditLimitCheck } from '../hooks/useGuardrails';
import GuardrailBanner from '../components/ui/GuardrailBanner';
import { ProductSearchResultRow } from '../components/products/ProductSearchResultRow';
import { INVOICE_COLUMNS, INVOICE_ITEM_COLUMNS, INVOICE_POST_VERSION_COLUMNS, INVOICES_POSTABLE, PRODUCT_COLUMNS, withAdminCost, withAdminCosts } from '../lib/costFields';
import { toSentryError } from '../lib/sentryError';

interface LineItem {
  id?: string;
  // What is typed in the line's price box while it is being edited (PriceInput); never saved.
  price_draft?: string | null;
  order_item_id?: string | null;
  product_id: string | null;
  product_name: string;
  description: string;
  quantity: number;
  unit_price_cents: number;
  extended_cents: number;
  cost_cents: number;
  rate_per_acre: number | null;
  acres: number | null;
  unit_size: string | null;
  sort_order: number;
  notes: string | null;
  tote_number: string | null;
  vendor?: string | null;
  price_source: 'quoted' | 'tier' | 'manual' | null;
  quoted_price_cents: number | null;
  /** Per-line split billing: set when this line was produced by a split billing line.
   *  Undefined until the split-billing migration lands; when set, its quantity/price
   *  are server-allocated and must not be edited (would clobber the split amount). */
  billing_line_id?: string | null;
  return_credit_cogs_cents?: number | null;
  return_credit_source_item_id?: string | null;
  /** Goal 3 charge line (freight, application fee, service, other): no product, quantity 1, no cost. */
  charge_type: InvoiceChargeType | null;
  // Field-application detail — preserved through edits so the machine-fee flag,
  // applied amounts and EPA/form survive a "bill actual" edit (#3 edit-path).
  is_application_fee: boolean;
  rate_unit: string | null;
  total_applied: number | null;
  total_applied_unit: string | null;
  total_applied_gl_lb: number | null;
  gl_lb_unit: string | null;
  epa_registration: string | null;
  product_form: string | null;
  /** Brand PR B-3: the delivered brands as saved (read-only; set by the database on every save). */
  brand_lines?: unknown;
  // Decisions 8 + 15 (Mason, 2026-11-22/23): an order-linked line's booked (or ordered) price, the price it was saved
  // at, and the reason typed when the new price differs from the booked one (Taha, 2026-12-01: one reason per line).
  booked_price_cents?: number | null;
  from_booking?: boolean;
  saved_price_cents?: number | null;
  price_change_reason?: string;
  price_reason_error?: boolean;
  needs_admin?: boolean;
}

const PRICE_REASON_TOAST = 'Add a reason for each price that differs from the booked or ordered price. Nothing was saved.';

/** Whole cents from a stored dollar amount, or null when there is none (never 0 for a missing price). */
function dollarsToCents(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

/** The booked (or ordered) price an order-linked line is compared with, and the price it was saved at (decision 8). */
function bookedPriceOf(row: Record<string, unknown>): Pick<LineItem, 'booked_price_cents' | 'from_booking' | 'saved_price_cents'> {
  const orderLine = row.order_item as { price_per_unit?: unknown; quote_item_id?: unknown } | null | undefined;
  return {
    booked_price_cents: orderLine && row.order_item_id ? dollarsToCents(orderLine.price_per_unit) : null,
    from_booking: Boolean(orderLine?.quote_item_id),
    saved_price_cents: Number.isFinite(Number(row.unit_price_cents)) ? Number(row.unit_price_cents) : null,
  };
}

/** The price an order-linked line is compared with: its order line's (Taha, 1 Dec, Q3). Other lines have none. */
function referencePrice(item: LineItem): { booked: number; fromBooking: boolean } | null {
  if (item.charge_type || !item.order_item_id || item.booked_price_cents == null) return null;
  return { booked: item.booked_price_cents, fromBooking: Boolean(item.from_booking) };
}

/**
 * Decisions 8 + 15: an order-linked line whose price now differs from its booked price, and from the price it was saved
 * at, needs a reason, up or down. A price put back to the booked price, or left at a price saved earlier, needs none. A
 * product on the order cannot be added as another line (Option A, Taha 1 Dec; the server refuses it).
 */
function needsPriceReason(item: LineItem): boolean {
  const ref = referencePrice(item);
  if (!ref || item.unit_price_cents === ref.booked) return false;
  return item.saved_price_cents != null && item.unit_price_cents !== item.saved_price_cents;
}

const PRICE_STALE_TOAST = 'A line price on this invoice changed since you opened it. Reload the invoice, then make your change again.';
const OUT_OF_DATE_TOAST = 'This copy of CRX is out of date. Reload the invoice, then make your change again. Nothing was saved.';
const ON_ORDER_TOAST = 'This product is already on the order. Change its price or quantity on its line. Nothing was saved.';
const errorMessage = (error: unknown) => String((error as { message?: unknown } | null)?.message ?? '');

/** The line ids a PRICE_CHANGE_REASON_REQUIRED refusal names, or null for any other error. */
function priceReasonRefusal(error: unknown): string[] | null {
  const message = errorMessage(error);
  const marker = 'PRICE_CHANGE_REASON_REQUIRED:';
  if (!message.startsWith(marker)) return null;
  try {
    const lines = (JSON.parse(message.slice(marker.length)) as { lines?: Array<{ line_id?: unknown }> }).lines ?? [];
    return lines.map((line) => String(line.line_id ?? ''));
  } catch {
    return [];
  }
}

const isPriceStale = (error: unknown) => errorMessage(error).startsWith('INVOICE_PRICE_STALE');


/** What Record Payment validated: the only values the duplicate check reads and the save sends. */
interface PaymentEntry {
  invoiceId: string;
  customerId: string;
  amountCents: number;
  allocationCents: number;
  method: string;
  reference: string;
  notes: string;
}

const statusBadge = (status: InvoiceStatus) => {
  const s = invoiceStatusBadge(status);
  return <Badge variant={s.variant} normalCase>{s.label}</Badge>;
};

export default function InvoiceDetail({ routeArea }: { routeArea?: 'field' | 'chemical' } = {}) {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { profile } = useAuth();
  const { toast } = useToast();
  const { runWithBelowCostApproval } = useBelowCostApproval();
  const isAdmin = profile?.role === 'admin';
  const isAdminOrRep = isAdmin || profile?.role === 'sales_rep';
  // Office (M8) drafts, posts and takes payments, with an admin's customer scope and no cost; never unposts or voids.
  const isOffice = profile?.role === 'office';
  const saveIdem = useIdempotencyKey(
    'save_invoice',
    `${profile?.id || ''}:${routeArea || 'all'}:${id || 'unknown'}`,
  );
  const legacySaveIntentRef = useRef<{ key: string; intent: string } | null>(null);
  const postIdem = useIdempotencyKey('post_invoice', profile?.id || '');
  const voidIdem = useIdempotencyKey('void_invoice', profile?.id || '');
  // PR-08 (2026-05-10): switched from record_invoice_payment to allocate_payment
  // so payments recorded here flow into the same `allocation_sets` ledger that
  // Payment History reads. The operation key follows the new RPC name so
  // idempotency cache hits resolve correctly.
  const payIdem = useIdempotencyKey('allocate_payment', profile?.id || '', id);
  const reverseWoIdem = useIdempotencyKey('reverse_write_off', profile?.id || '');
  // #27: reverse "Transfer to Scheduling" — push a job-built field invoice back to
  // its source job. This is the editor a TRANSFERRED field invoice actually opens in
  // (a transferred invoice has a job_id but NO field_app_locations, so the #24
  // discriminator routes it here, not to the per-acre FieldApplicationInvoice).
  // F1: scoped by the route id — its post-RPC reset moved after assertRpcResult, and
  // this component does NOT remount when the route id changes (App.tsx renders it
  // without a key) while lines ~820/~838 navigate to a DIFFERENT invoice. saveIdem
  // above is already record-scoped via its second argument, so only this one needed it.
  const transferToSchedulingIdem = useIdempotencyKey('transfer_invoice_to_job', profile?.id || '', id ?? '');
  // #28/U16b: Unpost — reverse a posting on a posted field-application or chemical-sale
  // invoice (returns it to the editable Unposted list). The RPC is type-agnostic.
  // #28/FIX 4: per-invoice AND per-group key cache so a retry reuses the same key while a
  // different invoice/group always gets its own. A single invoice uses unpost_invoice
  // (keyed by id); a SPLIT GROUP routes through the atomic unpost_invoice_group (FIX 4 —
  // all-or-nothing) under a `grp:<groupId>` key. A ref map (not the useIdempotencyKey
  // hook) so it's render-stable AND inherently per-group — no cross-group replay.
  const unpostKeysRef = useRef<Record<string, string>>({});
  const { warning: creditWarning, check: checkCreditLimit, dismiss: dismissCreditWarning } = useCreditLimitCheck();
  const isNew = id === 'new';
  // A new invoice made on this page has no order behind it, and save_invoice refuses an orderless
  // chemical sale, so every new chemical-route invoice is a misc charge (Goal 3; before this a
  // bare /invoices/new opened as a Chemical Sale that could never be saved).
  const isMiscChargeLocked = isNew && (routeArea !== 'field' || searchParams.get('type') === 'misc_charge');

  // Invoice header
  const [invoice, setInvoice] = useState<Partial<Invoice>>({
    invoice_type: isMiscChargeLocked ? 'misc_charge' : 'chemical_sale',
    status: 'draft',
    // An invoice date is a company-wide accounting fact, so it follows Crop RX's business
    // timezone, not the browser's. The browser's own date would let a user outside Chicago open a new
    // invoice dated 2026-09-30 while Chicago is already on 2026-10-01, filing it in season 2026
    // when the business day says 2027 (the server derives season from invoice_date since
    // migration 20260904180000).
    invoice_date: todayInBusinessTz(),
    customer_id: '',
    salesman_id: profile?.id || '',
    header_notes: '',
    footer_notes: '',
    purchase_order_ref: '',
  });
  const [paymentTerms, setPaymentTerms] = useState('Customer default');
  const [customDueDate, setCustomDueDate] = useState('');
  const [customTermsText, setCustomTermsText] = useState('');
  const isOrderlessMiscCharge = !isNew
    && invoice.invoice_type === 'misc_charge'
    && !invoice.order_id
    && !invoice.blend_ticket_id;
  const isInvoiceTypeLocked = isMiscChargeLocked || isOrderlessMiscCharge;
  // Goal 3: no order and no delivery behind it -> charge lines only (the database refuses product
  // lines on such an invoice, migration 20261021050000). Never on the field-invoices route.
  const isFromScratch = routeArea !== 'field' && isFromScratchInvoice(invoice);
  const vendorNames = useVendorNames(routeArea !== 'field');
  // Billing plan M1: a chemical sale backed by an order or a delivery also takes typed charge lines
  // (freight, service...) beside its products (migration 20261108160000).
  const takesCharges = isFromScratch || (routeArea !== 'field' && invoice.invoice_type === 'chemical_sale'
    && !!(invoice.order_id || invoice.delivery_id) && !invoice.blend_ticket_id);
  const [items, setItems] = useState<LineItem[]>([]);
  const [loading, setLoading] = useState(!isNew);
  // The invoice id whose load failed: the editor is replaced by "could not be loaded" (To-Do 10.5),
  // so Save cannot write an empty or another invoice's line list over the real one.
  const [loadFailedId, setLoadFailedId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Customer search
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [customerSearch, setCustomerSearch] = useState('');
  const [showCustomerDrop, setShowCustomerDrop] = useState(false);
  const [customerName, setCustomerName] = useState('');

  // Salesman list
  const [salespeople, setSalespeople] = useState<{ id: string; full_name: string }[]>([]);

  // Product search for adding items
  const [productSearch, setProductSearch] = useState('');
  const [productResults, setProductResults] = useState<Product[]>([]);
  const [productSearchLoading, setProductSearchLoading] = useState(false);
  const [showProductModal, setShowProductModal] = useState(false);

  // Print PDF
  const [printing, setPrinting] = useState(false);
  const printingRef = useRef(false);
  // Latest invoice id the route is showing — older in-flight fetches bail (stale guard).
  const activeInvoiceIdRef = useRef<string | undefined>(undefined);
  // Bumped by every invoice load; only the newest may publish.
  const invoiceLoadSeqRef = useRef(0);
  const productSearchRequestRef = useRef(0);
  // Add Product's by-id tier lookup: a single flight, bound to the invoice and customer it was
  // asked for. The ref holds the in-flight lookup's token (0 = none); switching invoices clears it.
  const addingProductRef = useRef(0);
  const addProductLookupSeqRef = useRef(0);
  const [addingProduct, setAddingProduct] = useState(false);
  const invoiceCustomerIdRef = useRef<string | null>(null);

  // Email invoice
  const [emailing, setEmailing] = useState(false);
  // The address an unchanged invoice already went to: asks before mailing another copy.
  const [resendTo, setResendTo] = useState<string | null>(null);
  // The extra copy's retry key, kept for the version-and-address key it follows until that copy is
  // confirmed sent, so a retry after a lost reply cannot mail a second copy.
  const copyKeyRef = useRef<{ forKey: string; key: string } | null>(null);
  const emailingRef = useRef(false);

  // Write-off modal + write-off list
  const [showWriteOff, setShowWriteOff] = useState(false);
  const [writeOffs, setWriteOffs] = useState<Array<{ id: string; amount_cents: number; reason: string; created_at: string; reversed_at: string | null; kind?: string }>>([]);
  // M5: the early-pay offer and the discount taken (get_invoice_early_pay), and admin's Change… dialog.
  const [earlyPay, setEarlyPay] = useState<EarlyPayView | null>(null);
  const [showEarlyPayDialog, setShowEarlyPayDialog] = useState(false);
  // The invoice on screen now: a save that finishes after a move to another invoice reloads nothing (Sol r1).
  const routeIdRef = useRef(id);
  useEffect(() => { routeIdRef.current = id; setShowEarlyPayDialog(false); }, [id]);
  const [showReverseWoModal, setShowReverseWoModal] = useState(false);
  const [reverseWoTarget, setReverseWoTarget] = useState<{ id: string; amount_cents: number } | null>(null);
  const [reverseWoReason, setReverseWoReason] = useState('');
  const [reversingWo, setReversingWo] = useState(false);

  // Print dialog
  const [showPrintDialog, setShowPrintDialog] = useState(false);
  const [shares, setShares] = useState<InvoiceShare[]>([]);
  const [billSplitPayers, setBillSplitPayers] = useState<BillSplitPayer[]>([]);
  // M10: the payers whose invoice this user may open, a page each in a one-page-per-payer print (pick 3).
  const [pagePayers, setPagePayers] = useState<BillSplitPayer[]>([]);
  // A line on the sale has its own payers: the shares are of the billed totals, not one split of every line.
  const [payersByLine, setPayersByLine] = useState(false);
  // Each split group member's status, for Who pays when there is no order (and so no sibling read).
  const [groupStatuses, setGroupStatuses] = useState<Record<string, string>>({});

  // Void modal
  const [showVoidModal, setShowVoidModal] = useState(false);
  const [voidReason, setVoidReason] = useState('');
  const [voiding, setVoiding] = useState(false);
  // #28/U16b: Unpost confirm + in-flight (field-application and chemical-sale invoices).
  const [showUnpostModal, setShowUnpostModal] = useState(false);
  const [unposting, setUnposting] = useState(false);

  // #27: reverse "Transfer to Scheduling" — confirm + in-flight state.
  const [showTransferToSchedulingModal, setShowTransferToSchedulingModal] = useState(false);
  const [transferringToScheduling, setTransferringToScheduling] = useState(false);

  // Payment modal
  const [showPayModal, setShowPayModal] = useState(false);
  // What the payment box held before an early-pay Fill, so Undo puts it back. null = no Fill in this form since it
  // opened or since a typed change, so no Undo is offered (Sol MED 18, Mason LOW 10).
  const [earlyPayPriorAmount, setEarlyPayPriorAmount] = useState<string | null>(null);
  // Final Sol F1: a Fill on a payment larger than the discounted amount keeps the payment and puts only the discounted
  // amount on this invoice (the rest goes to prepay). null = this invoice takes min(payment, balance).
  const [payAllocationCents, setPayAllocationCents] = useState<number | null>(null);
  useEffect(() => { if (showPayModal) { setEarlyPayPriorAmount(null); setPayAllocationCents(null); } }, [showPayModal]);
  // The database refused a check it already holds a receipt for: waiting on the user's answer. paymentDate is the
  // first attempt's day, sent explicitly by Record Anyway.
  const [duplicatePayment, setDuplicatePayment] = useState<{ outcome: DuplicateOutcome; payment: PaymentEntry; paymentDate: string } | null>(null);
  const recordAnyway = useTwoTapRecordAnyway(duplicatePayment?.outcome);
  // A refused edited retry: stays in the form until the next attempt, a toast is too short for it.
  const [payRetryRefused, setPayRetryRefused] = useState(false);
  // Moved on by leaving this invoice (or answering the duplicate warning), so a late reply drops its warning.
  const payAttemptRef = useRef(0);
  // The attempt the form was closed during: its late duplicate warning must not pop up over a form the person left.
  const payClosedRef = useRef(-1);
  // The day Record Anyway sent under each retry key: a plain retry after its lost reply must resend it, or the database
  // sees a different request (IDEMPOTENCY_ARGUMENT_MISMATCH) instead of returning the saved receipt.
  const overrideDayByKeyRef = useRef(new Map<string, string>());
  const [payAmount, setPayAmount] = useState('');
  const [payMethod, setPayMethod] = useState('check');
  const [payRef, setPayRef] = useState('');
  const [payNotes, setPayNotes] = useState('');
  const [payingInvoice, setPayingInvoice] = useState(false);
  // Apply Credit Memo (credit-memo apply, 2026-07-10): apply an available same-customer
  // credit memo against this open invoice via apply_credit_memo_to_invoice (net-zero).
  const [showApplyCreditModal, setShowApplyCreditModal] = useState(false);
  const [availableCredits, setAvailableCredits] = useState<Array<{ id: string; invoice_number: string; balance_cents: number }>>([]);
  const [selectedCreditId, setSelectedCreditId] = useState('');
  const [applyCreditAmount, setApplyCreditAmount] = useState('');
  const [applyingCredit, setApplyingCredit] = useState(false);
  const [unresolvedApplyCreditIntent, setUnresolvedApplyCreditIntent] = useState<{
    creditMemoId: string;
    creditMemoNumber: string;
    targetInvoiceId: string;
    amountCents: number;
  } | null>(null);
  const applyCreditAmountCents = parseDollarsToCents(applyCreditAmount);
  const applyCreditIntentScope = JSON.stringify([
    selectedCreditId,
    id || '',
    Number.isInteger(applyCreditAmountCents) ? applyCreditAmountCents : null,
  ]);
  const applyCreditIdem = useIdempotencyKey(
    'apply_credit_memo_to_invoice',
    profile?.id || '',
    applyCreditIntentScope,
  );

  // Parent order context
  const [parentOrder, setParentOrder] = useState<{ id: string; order_number: string; status?: string } | null>(null);
  // The invoice on screen, so a late save answer never marks the lines of another invoice opened since.
  const invoiceIdRef = useRef(id);
  // Final Sol HIGH 6: each visit of an invoice gets its own token, moved on when the screen leaves it (another invoice,
  // the same one reopened, or another page), so a save's late answer can tell it no longer owns the screen.
  const screenTokenRef = useRef(0);
  useEffect(() => {
    invoiceIdRef.current = id;
    screenTokenRef.current += 1;
    return () => { screenTokenRef.current += 1; };
  }, [id]);

  // Related deliveries (cross-link via shared order)
  const [relatedDeliveries, setRelatedDeliveries] = useState<Array<{
    id: string; delivery_number: string; scheduled_date: string; status: string;
    driver_name: string | null;
  }>>([]);

  // Sibling invoices + quote context for transaction thread
  const [siblingInvoices, setSiblingInvoices] = useState<{ id: string; invoice_number: string; status?: string }[]>([]);
  const [parentQuote, setParentQuote] = useState<{ id: string; quote_number: string } | null>(null);

  // Post loading
  const [posting, setPosting] = useState(false);
  // True while Post's pre-checks run, before the confirm opens. With `posting` it locks the form, so
  // nothing typed during the post flow can be lost to the reload that follows it.
  const [postChecking, setPostChecking] = useState(false);
  const postFlowBusy = posting || postChecking;
  const [showPostConfirm, setShowPostConfirm] = useState(false);
  // B1 (deep-dive H1): RUP warning surfaced in the post-confirm when the buyer
  // has no valid applicator license — posting is the legal point of sale.
  const [rupPostWarning, setRupPostWarning] = useState<string | null>(null);
  // Brand PR B-3: brand warnings on the same confirm ("Post anyway"); never a gate.
  const [brandPostWarning, setBrandPostWarning] = useState<string | null>(null);

  // ── Post binds the saved, reviewed invoice (Goal 3, migration 20261022022000) ──────────────
  // post_invoice / post_invoice_group post what is SAVED, and refuse if the saved invoice (or a
  // split sibling, or the group's membership) changed since this screen loaded it. So everything
  // Post sends or checks comes from the last load, never from the form: the version, and the
  // customer, total and products the credit-limit and RUP warnings run on.
  const savedPostRef = useRef<{
    version: string | null;
    customerId: string | null;
    totalCents: number;
    productIds: string[];
    groupVersions: Record<string, string | null>;
  } | null>(null);

  // Unsaved edits: a snapshot of every editable field is taken after each load (and each save,
  // which reloads); any difference from it is an unsaved edit. Post is blocked until they are
  // saved, because the version check above cannot see edits that exist only in the browser.
  // Optional text fields are normalized the way handleSave sends them (`|| null`), so typing
  // into an empty field and deleting it again is not an unsaved edit.
  const editSnapshot = JSON.stringify({
    customer_id: invoice.customer_id ?? null,
    invoice_type: invoice.invoice_type ?? null,
    invoice_date: invoice.invoice_date ?? null,
    salesman_id: invoice.salesman_id || null,
    purchase_order_ref: invoice.purchase_order_ref || null,
    header_notes: invoice.header_notes || null,
    footer_notes: invoice.footer_notes || null,
    paymentTerms,
    customDueDate,
    customTermsText,
    items,
  });
  const [savedEditSnapshot, setSavedEditSnapshot] = useState<string | null>(null);
  // Bumped when a load finishes, so the snapshot is taken from the committed loaded state.
  const [loadVersion, setLoadVersion] = useState(0);
  useEffect(() => {
    if (loadVersion === 0) return;
    setSavedEditSnapshot(editSnapshot);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- capture only when a load completes
  }, [loadVersion]);
  const hasUnsavedChanges = !isNew && savedEditSnapshot !== null && editSnapshot !== savedEditSnapshot;
  const UNSAVED_POST_MESSAGE = 'Save your changes before posting. Post bills the saved invoice, not unsaved edits.';
  // Leaving with unsaved edits asks first. A new invoice counts once anything was entered (a line,
  // a customer, a PO, notes or terms) or a default (today's date, the signed-in salesperson) was
  // changed. A navigation straight after a successful save sets skipUnsavedPromptRef so it is not stopped.
  const [newInvoiceDefaults] = useState(() => ({ invoice_date: invoice.invoice_date, salesman_id: invoice.salesman_id }));
  const newInvoiceHasInput = isNew && (
    items.length > 0
    || invoice.invoice_date !== newInvoiceDefaults.invoice_date
    || (invoice.salesman_id || '') !== (newInvoiceDefaults.salesman_id || '')
    || Boolean(invoice.customer_id)
    || Boolean(invoice.purchase_order_ref)
    || Boolean(invoice.header_notes)
    || Boolean(invoice.footer_notes)
    || paymentTerms !== 'Customer default'
  );
  const skipUnsavedPromptRef = useRef(false);
  const unsavedBlocker = useUnsavedChanges(isNew ? newInvoiceHasInput : hasUnsavedChanges, skipUnsavedPromptRef);

  const openPostConfirm = async () => {
    setPostChecking(true);
    try {
      await checkThenOpenPostConfirm();
    } finally {
      setPostChecking(false);
    }
  };

  const checkThenOpenPostConfirm = async () => {
    if (hasUnsavedChanges) {
      toast('error', UNSAVED_POST_MESSAGE);
      return;
    }
    const saved = savedPostRef.current;
    if (!saved) {
      toast('error', 'This invoice has not finished loading. Wait a moment, then post again.');
      return;
    }
    const checkedFor = activeInvoiceIdRef.current;
    postIdem.resetKey();
    let warning: string | null = null;
    // Brand PR B-3: the saved lines' delivered brands. With no unsaved edits (checked above) `items` is the saved copy.
    let brandLines: BrandWarningLine[] = items.map((it) => ({
      label: it.product_name || it.description || 'line',
      quantity: Number(it.quantity),
      order_item_id: it.order_item_id ?? null,
      product_id: it.product_id,
      delivery_id: invoice?.delivery_id ?? null,
      brand_lines: it.brand_lines,
    }));
    // A RUP finding is a warning on the confirm, not a gate. A check that could not run
    // is different: it stops here with RUP_POST_CHECK_FAILED_MESSAGE, so an unchecked
    // RUP sale never reaches the confirm looking clean.
    const stopUnchecked = () => toast('error', RUP_POST_CHECK_FAILED_MESSAGE);
    try {
      if (invoice?.invoice_group_id) {
        // Posting a grouped invoice posts EVERY sibling atomically via
        // post_invoice_group (see handlePost), so the RUP advisory must cover the
        // WHOLE group, not just the displayed invoice — a non-RUP sibling could
        // otherwise post a RUP sibling with no warning. Check each sibling's own
        // (customer, products) and aggregate. Still advisory, never a gate.
        // The siblings are read with their versions: if any changed (or the membership did) since
        // this screen loaded, the post would be refused, so reload now and show what would post.
        const { data: grp, error: grpError } = await supabase
          .from(INVOICES_POSTABLE)
          .select(`id, invoice_number, customer_id, delivery_id, ${INVOICE_POST_VERSION_COLUMNS}, invoice_items(product_id, order_item_id, description, quantity, brand_lines)`)
          .eq('invoice_group_id', invoice.invoice_group_id)
          .is('deleted_at', null);
        if (grpError || !Array.isArray(grp)) {
          stopUnchecked();
          return;
        }
        const current = Object.fromEntries(grp.map((m) => [m.id, m.invoice_post_version]));
        const loaded = saved.groupVersions;
        const same = Object.keys(current).length === Object.keys(loaded).length
          && Object.entries(current).every(([memberId, version]) => loaded[memberId] === version);
        if (!same) {
          toast('error', 'This split group was changed somewhere else since you opened it. It has been reloaded — check it, then post again.');
          fetchInvoice(id!);
          return;
        }
        const parts: string[] = [];
        for (const inv of grp as GroupMemberRupInput[]) {
          // Missing lines, products with no customer, or a failed read: the check did not run.
          const finding = await groupMemberRupFinding(inv);
          if (finding === GROUP_CHECK_FAILED) {
            stopUnchecked();
            return;
          }
          if (finding) parts.push(finding);
        }
        brandLines = (grp as Array<{ invoice_number: string; delivery_id: string | null; invoice_items: Array<{ product_id: string | null; order_item_id: string | null; description: string | null; quantity: number | null; brand_lines: unknown }> | null }>)
          .flatMap((m) => (m.invoice_items ?? []).map((it) => ({
            label: `${m.invoice_number} ${it.description || 'line'}`,
            quantity: Number(it.quantity ?? 0),
            order_item_id: it.order_item_id,
            product_id: it.product_id,
            delivery_id: m.delivery_id,
            brand_lines: it.brand_lines,
          })));
        if (parts.length > 0) {
          warning = `Posting this invoice group posts every invoice in it. Restricted-use products without a valid license — ${parts.join('; ')}. These will be recorded in the RUP sales register.`;
        }
      } else {
        // The SAVED customer and lines — what post_invoice posts — not the on-screen copy.
        const productIds = saved.productIds;
        if (productIds.length > 0) {
          // Products with no customer to check a license for is not a pass.
          if (!saved.customerId) {
            stopUnchecked();
            return;
          }
          const res = await checkRUPCompliance(saved.customerId, productIds);
          if (res.checkFailed) {
            stopUnchecked();
            return;
          }
          if (res.hasRUPProducts && !res.hasValidLicense) {
            // #6: align the warning's stated disposition with what the DB actually
            // records — missing license = NON-COMPLIANT, expired = WARNING (flagged).
            const disp = rupRegisterDisposition(res);
            warning = `This invoice includes restricted-use products (${res.rupProductNames.join(', ')}) and the customer has ${res.missingLicense ? 'NO applicator license' : 'only EXPIRED applicator licenses'} on file — it will be recorded as ${disp.label} in the RUP sales register.`;
          }
        }
      }
    } catch (err) {
      Sentry.captureException(toSentryError(err), { extra: { context: 'rup_post_check' } });
      stopUnchecked();
      return;
    }
    // The current picks: saved brands that no longer match them, and typed brands still waiting for the office's check.
    // A read that fails stops here, as the RUP check does.
    let brandWarning: string | null;
    try {
      const picks = await loadDeliveryPicks(brandDeliveryIds(brandLines));
      brandWarning = brandPostWarningText(invoiceBrandWarnings(brandLines, picks));
    } catch (err) {
      Sentry.captureException(toSentryError(err), { extra: { context: 'brand_post_check' } });
      toast('error', 'The delivered brands could not be checked, so the invoice was not posted. Try again.');
      return;
    }
    // The page moved to another invoice while this one was checked: its warnings are not that invoice's.
    if (activeInvoiceIdRef.current !== checkedFor) return;
    setRupPostWarning(warning);
    setBrandPostWarning(brandWarning);
    setShowPostConfirm(true);
  };

  // Fetch reference data
  useEffect(() => {
    const fetchRef = async () => {
      const [custRes, salesRes] = await Promise.all([
        // email + billing address feed Email and the printed invoice (buildInvoicePdfData, handleEmail);
        // assigned_tier prices each product added below (addProduct); save_invoice stores the sent price as-is.
        // Every active customer, page by page (Goal 4 M29): a 500-row cap left later names unpickable.
        fetchAllRows((from, to) => pageWithList(supabase.from('customers').select('id, farm_name, payment_terms, email, billing_address, city, state, zip, account_number, assigned_tier', { count: 'exact' }).eq('is_active', true).order('farm_name').order('id').range(from, to))),
        // PR-07 follow-up: profile_public_view exposes only id/full_name/role/is_active.
        supabase.from('profile_public_view').select('id, full_name').in('role', ['admin', 'sales_rep']).eq('is_active', true).order('full_name'),
      ]);
      if (custRes.error) {
        Sentry.captureException(custRes.error, { tags: { source: 'fetch', action: 'load_invoice_customer_picker' } });
        toast('error', 'The customer list could not be loaded. Reload to pick a customer.');
      } else {
        setCustomers((custRes.data ?? []) as Customer[]);
      }
      if (salesRes.data) setSalespeople(salesRes.data as { id: string; full_name: string }[]);
    };
    fetchRef();
  }, [toast]);

  // Throws when a read the editor depends on fails or answers with no list; fetchInvoice below
  // turns that into the failed state.
  const loadInvoice = useCallback(async (invoiceId: string, request: number) => {
    // Stale-fetch guard: on rapid invoice-to-invoice navigation an older
    // in-flight fetch must not render the previous invoice's amounts, and an older
    // load of the same invoice (A -> B -> A, or a reload after Save) must not
    // replace a newer one.
    const isStale = () => activeInvoiceIdRef.current !== invoiceId || invoiceLoadSeqRef.current !== request;
    setLoading(true);
    // No baseline and nothing to post while (re)loading; the end of this load sets both.
    setSavedEditSnapshot(null);
    savedPostRef.current = null;

    // #3 segregation PREFLIGHT (Codex r11): resolve the route-area redirect from a
    // MINIMAL row (invoice_type/job_id/status) BEFORE the full select('*') below, so
    // a cross-permission URL never leaks the forbidden full invoice row in the
    // network response. field invoices live under the field-invoices permission,
    // chemical sales under invoices; a field-invoices-only user opening a chemical
    // invoice id via /field-invoices/:id (or the inverse) must be bounced BEFORE the
    // row is fetched. Mirrors FieldApplicationInvoice's minimal preflight. (Codex R5/R11)
    const pre = await supabase
      .from('invoices')
      .select('invoice_type, job_id, blend_ticket_id, status')
      .eq('id', invoiceId)
      .maybeSingle();
    if (isStale()) return;
    if (pre.error) throw pre.error;
    if (!pre.data) {
      toast('error', 'Invoice not found');
      navigate('/invoices');
      return;
    }
    {
      const invType = (pre.data as { invoice_type?: string }).invoice_type;
      if (routeArea === 'field' && invType !== 'field_application') {
        toast('error', 'Not a field invoice');
        navigate('/field-invoices', { replace: true });
        return;
      }
      if (routeArea === 'chemical' && invType === 'field_application') {
        navigate(`/field-invoices/${invoiceId}`, { replace: true });
        return;
      }
      // A field invoice with NEITHER job_id NOR blend_ticket_id is ENGINE-built
      // (per-acre, has field_app_locations) — keep an editable one in the per-acre
      // editor, not this quantity-based one, even if reached by a direct URL /
      // bookmark. A blend-ticket field invoice (blend_ticket_id set, job_id NULL)
      // is quantity-based with no locations, so it STAYS in this editor. (Codex r13)
      const fieldJobId = (pre.data as { job_id?: string | null }).job_id;
      const fieldBlendId = (pre.data as { blend_ticket_id?: string | null }).blend_ticket_id;
      const fieldStatus = (pre.data as { status?: string }).status;
      // #A (Codex round-2): this preflight must NOT reference field_app_billing_set_id — an
      // explicit select of a column that only exists after the split migration would 400 every
      // invoice-detail load if the frontend deploys before the migration. A split-child DRAFT is
      // still routed to the per-acre editor here, which (via its own select('*') load, tolerant of
      // the column's absence) redirects it onward to the read-only Split Billing view. A POSTED
      // split child (status not draft/unposted) stays on THIS page and renders read-only from the
      // full select('*') load below (isSplitInvoice), which is deploy-order-safe.
      if (routeArea === 'field' && invType === 'field_application' && !fieldJobId && !fieldBlendId
          && (fieldStatus === 'draft' || fieldStatus === 'unposted')) {
        navigate(`/invoices/field-app/${invoiceId}`, { replace: true });
        return;
      }
    }

    // PR-07 follow-up: dropped salesman FK embed; resolve via profile_public_view.
    // invoice_post_version is read in this same query, before the lines below, so Post binds
    // what this load shows: a save landing mid-load makes the post refuse, never slip through.
    const { data, error } = await supabase
      .from(INVOICES_POSTABLE)
      .select(`${INVOICE_COLUMNS}, ${INVOICE_POST_VERSION_COLUMNS}, customer:customers(farm_name)`)
      .eq('id', invoiceId)
      .single();

    if (isStale()) return;
    // .single() reports a missing (or hidden) row as PGRST116; any other error is a failed read.
    if (error && error.code !== 'PGRST116') throw error;
    if (error || !data) {
      toast('error', 'Invoice not found');
      navigate('/invoices');
      return;
    }

    // Codex r4 P1: route a DRAFT/UNPOSTED split child to the Split Billing reopen editor so it
    // can be reviewed + Posted, REGARDLESS of job_id. Round-3 P2-1 stamped job_id onto every
    // child, which defeated the no-job preflight redirect above and stranded job-backed split
    // drafts on this generic page with no Post path (save-now/post-later broken). Detected here
    // from the tolerant select('*') load — NOT the preflight, which must stay off the parked
    // field_app_billing_set_id column for deploy-order safety. A POSTED split child still renders
    // read-only on this page (isSplitInvoice), unchanged.
    {
      const splitSetId = (data as { field_app_billing_set_id?: string | null }).field_app_billing_set_id;
      const splitStatus = (data as { status?: string }).status;
      if (splitSetId && (splitStatus === 'draft' || splitStatus === 'unposted')) {
        navigate(`/split-billing/${splitSetId}`, { replace: true });
        return;
      }
    }

    let salesman: { full_name: string } | null = null;
    const salesmanId = (data as { salesman_id?: string | null }).salesman_id;
    if (salesmanId) {
      const { data: smData } = await supabase
        .from('profile_public_view')
        .select('id, full_name')
        .eq('id', salesmanId)
        .maybeSingle();
      if (smData) salesman = { full_name: smData.full_name ?? '' };
    }
    // Attach salesman in the same shape the JSX consumes (`invoice.salesman?.full_name`).
    (data as Record<string, unknown>).salesman = salesman;

    if (isStale()) return;
    const loadedInvoice = data as Invoice;
    const loadedPaymentTerms = loadedInvoice.payment_terms || '';
    const loadedDueDate = loadedInvoice.due_date || '';
    let customerPaymentTerms = '';
    if (!loadedPaymentTerms.trim() && loadedInvoice.customer_id) {
      const { data: customerTerms, error: termsError } = await supabase
        .from('customers')
        .select('payment_terms')
        .eq('id', loadedInvoice.customer_id)
        .maybeSingle();
      // Unread terms would show a terms-stamped due date as a custom date, which Save then keeps.
      if (termsError) throw termsError;
      if (!customerTerms) throw new Error('The customer terms read returned no row');
      customerPaymentTerms = (customerTerms as { payment_terms?: string | null } | null)?.payment_terms?.trim() || '';
      if (isStale()) return;
    }
    // Cost is admin-only (Mason, 2026-10-15). An admin whose cost read fails must not reach
    // the editor: saving it would write zero cost onto every line.
    let costedInvoice = data as unknown as Invoice;
    costedInvoice = (await withAdminCost('invoices', costedInvoice, isAdmin)) as Invoice;
    if (isStale()) return;
    setInvoice(costedInvoice);
    const effectivePaymentTerms = loadedPaymentTerms.trim() || customerPaymentTerms;
    const normalizedTerms = effectivePaymentTerms.toLowerCase();
    const isReceiptAlias = ['due on receipt', 'due upon receipt', 'receipt', 'immediately'].includes(normalizedTerms);
    const isPreset = ['Net 30', 'Net 15', 'Net 60', 'Due on receipt'].includes(effectivePaymentTerms);
    // KI-14: a field-application invoice records whether its date was typed (due_date_is_custom);
    // other invoice types still compare the date with the stamp their terms give.
    const stampedDate = loadedInvoice.invoice_date ? dueDateFromTerms(loadedInvoice.invoice_date, effectivePaymentTerms) : '';
    const isPostingStamp = loadedDueDate !== '' && (
      loadedInvoice.invoice_type === 'field_application'
        ? !loadedInvoice.due_date_is_custom
        : loadedDueDate === stampedDate);
    const isEditableStatus = ['draft', 'unposted'].includes(loadedInvoice.status || '');
    if (loadedDueDate && !isPostingStamp && isEditableStatus) {
      setPaymentTerms('Custom date…');
      setCustomTermsText(loadedPaymentTerms);
      setCustomDueDate(loadedDueDate);
    } else if (isPreset) {
      setPaymentTerms(loadedPaymentTerms ? effectivePaymentTerms : 'Customer default');
      setCustomTermsText('');
      setCustomDueDate(isPostingStamp && isEditableStatus ? '' : loadedDueDate);
    } else if (isReceiptAlias) {
      setPaymentTerms('Due on receipt');
      setCustomTermsText('');
      setCustomDueDate(isPostingStamp && isEditableStatus ? '' : loadedDueDate);
    } else {
      setPaymentTerms(loadedPaymentTerms || 'Customer default');
      setCustomTermsText('');
      setCustomDueDate(isPostingStamp && isEditableStatus ? '' : loadedDueDate);
    }
    setCustomerName((data as unknown as { customer?: { farm_name: string } }).customer?.farm_name || '');

    // Fetch parent order for breadcrumb + related deliveries for cross-link
    if (data.order_id) {
      const [orderRes, delRes, invRes] = await Promise.all([
        supabase
          .from('orders')
          .select('id, order_number, quote_id, status')
          .eq('id', data.order_id)
          .maybeSingle(),
        // PR-07 follow-up: dropped driver FK embed; resolve via post-fetch below.
        supabase
          .from('deliveries')
          .select('id, delivery_number, scheduled_date, status, assigned_driver')
          .eq('order_id', data.order_id)
          .order('scheduled_date', { ascending: false }),
        supabase
          .from('invoices')
          .select('id, invoice_number, status')
          .eq('order_id', data.order_id)
          .not('status', 'in', '("voided","cancelled")')
          .order('invoice_number'),
      ]);
      if (isStale()) return;
      setParentOrder(orderRes.data as { id: string; order_number: string; status?: string } | null);

      // PR-07 follow-up: resolve driver names via profile_public_view.
      const delDriverIds = [...new Set(
        ((delRes.data || []) as Array<{ assigned_driver?: string | null }>)
          .map((d) => d.assigned_driver)
          .filter(Boolean) as string[]
      )];
      const delDriverMap: Record<string, string> = {};
      if (delDriverIds.length > 0) {
        const { data: driverData } = await supabase
          .from('profile_public_view')
          .select('id, full_name')
          .in('id', delDriverIds);
        if (isStale()) return;
        ((driverData || []) as { id: string; full_name: string }[]).forEach((p: { id: string; full_name: string }) => { delDriverMap[p.id] = p.full_name; });
      }
      setRelatedDeliveries(
        (delRes.data || []).map((d: Record<string, unknown>) => ({
          id: d.id as string,
          delivery_number: d.delivery_number as string,
          scheduled_date: d.scheduled_date as string,
          status: d.status as string,
          driver_name: d.assigned_driver ? delDriverMap[d.assigned_driver as string] || null : null,
        }))
      );
      setSiblingInvoices((invRes.data || []).map((i: Record<string, unknown>) => ({
        id: i.id as string, invoice_number: i.invoice_number as string, status: i.status as string | undefined,
      })));

      // Fetch quote context via parent order
      const orderWithQuote = orderRes.data as { id: string; order_number: string; quote_id?: string | null } | null;
      if (orderWithQuote?.quote_id) {
        const { data: qData } = await supabase
          .from('quotes').select('id, quote_number')
          .eq('id', orderWithQuote.quote_id).maybeSingle();
        if (isStale()) return;
        setParentQuote(qData as { id: string; quote_number: string } | null);
      } else { setParentQuote(null); }
    } else {
      setParentOrder(null);
      setRelatedDeliveries([]);
      setSiblingInvoices([]);
      setParentQuote(null);
    }

    // A split invoice posts its whole group: keep every member's version as this load saw it.
    const groupVersions: Record<string, string | null> = { [invoiceId]: data.invoice_post_version ?? null };
    const statuses: Record<string, string> = {};
    if (data.invoice_group_id) {
      const { data: members, error } = await supabase
        .from(INVOICES_POSTABLE)
        .select(`id, status, ${INVOICE_POST_VERSION_COLUMNS}`)
        .eq('invoice_group_id', data.invoice_group_id)
        .is('deleted_at', null);
      if (isStale()) return;
      if (error) throw error;
      if (!Array.isArray(members)) throw new Error('The split group read returned no list');
      // A member without an id (impossible; the view types make id nullable) would be left out of
      // the map, and post_invoice_group then refuses the changed membership.
      for (const m of members) {
        if (m.id && m.id !== invoiceId) groupVersions[m.id] = m.invoice_post_version ?? null;
        if (m.id && m.status) statuses[m.id] = m.status;
      }
    }
    setGroupStatuses(statuses);

    // Fetch items
    const { data: rawItemData, error: itemError } = await supabase
      .from('invoice_items')
      .select(`${INVOICE_ITEM_COLUMNS}, product:products(product_name), order_item:order_items(price_per_unit, quote_item_id)`)
      .eq('invoice_id', invoiceId)
      .order('sort_order');

    if (isStale()) return;
    // A failed line read must not leave an editable invoice with no lines (or the previous
    // invoice's): Save would write that list over the real one.
    if (itemError) throw itemError;
    if (!Array.isArray(rawItemData)) throw new Error('The invoice line read returned no list');
    const itemData = await withAdminCosts('invoice_items', rawItemData, isAdmin);
    if (isStale()) return;
    setItems(
      (itemData as unknown as Array<Record<string, unknown> & { id: string; product_id: string; product?: { product_name: string }; description: string; quantity: number; unit_price_cents: number; extended_cents: number; cost_cents?: number | null; rate_per_acre?: number | null; acres?: number | null; unit_size?: string; rate_unit?: string; total_applied?: number; sort_order?: number }>).map((it) => ({
        id: it.id,
        order_item_id: (it.order_item_id as string) ?? null,
        product_id: it.product_id,
        product_name: it.product?.product_name || it.description || '',
        description: it.description,
        quantity: Number(it.quantity),
        unit_price_cents: it.unit_price_cents,
        extended_cents: it.extended_cents,
        // Absent for non-admins; the server works out their cost on save.
        cost_cents: it.cost_cents ?? 0,
        rate_per_acre: it.rate_per_acre ? Number(it.rate_per_acre) : null,
        acres: it.acres ? Number(it.acres) : null,
        unit_size: it.unit_size ?? null,
        sort_order: it.sort_order,
        notes: it.notes as string | null,
        tote_number: (it.tote_number as string) ?? null,
        vendor: (it.vendor as string) ?? null,
        price_source: (it.price_source as LineItem['price_source']) ?? null,
        quoted_price_cents: it.quoted_price_cents != null ? Number(it.quoted_price_cents) : null,
        return_credit_cogs_cents: it.return_credit_cogs_cents != null ? Number(it.return_credit_cogs_cents) : null,
        return_credit_source_item_id: (it.return_credit_source_item_id as string) ?? null,
        charge_type: ((it as Record<string, unknown>).charge_type as InvoiceChargeType) ?? null,
        is_application_fee: Boolean((it as Record<string, unknown>).is_application_fee),
        rate_unit: ((it as Record<string, unknown>).rate_unit as string) ?? null,
        total_applied: (it as Record<string, unknown>).total_applied != null ? Number((it as Record<string, unknown>).total_applied) : null,
        total_applied_unit: ((it as Record<string, unknown>).total_applied_unit as string) ?? null,
        total_applied_gl_lb: (it as Record<string, unknown>).total_applied_gl_lb != null ? Number((it as Record<string, unknown>).total_applied_gl_lb) : null,
        gl_lb_unit: ((it as Record<string, unknown>).gl_lb_unit as string) ?? null,
        epa_registration: ((it as Record<string, unknown>).epa_registration as string) ?? null,
        product_form: ((it as Record<string, unknown>).product_form as string) ?? null,
        brand_lines: (it as Record<string, unknown>).brand_lines ?? null,
        ...bookedPriceOf(it),
      })) as LineItem[]
    );

    // Fetch shares
    const { data: shareData, error: shareError } = await supabase
      .from('invoice_shares')
      .select('*')
      .eq('invoice_id', invoiceId)
      .order('sort_order');
    if (isStale()) return;
    // Unread shares would print and email a split invoice without its share breakdown.
    if (shareError) throw shareError;
    if (!Array.isArray(shareData)) throw new Error('The invoice share read returned no list');
    setShares(shareData as InvoiceShare[]);

    // A chemical sale split across payers: each payer's invoice shows that delivery's payers.
    const payers = readsBillSplitPayers(data) && data.invoice_group_id && shareData.length === 0
      ? await loadBillSplitPayers(supabase, invoiceId)
      : [];
    if (isStale()) return;
    let byLine = false;
    if (payers.length > 1 && data.order_id) {
      const lineShares = await supabase
        .from('order_item_shares')
        .select('id, order_items!inner(order_id)', { count: 'exact', head: true })
        .eq('order_items.order_id', data.order_id);
      if (isStale()) return;
      // Display only: an unread count leaves the percentage out rather than show a possibly false one.
      byLine = !!lineShares.error || typeof lineShares.count !== 'number' || lineShares.count > 0;
    }
    // Print only: a failed read leaves the option out (readablePayerPages gives none), never the page.
    const pages = await readablePayerPages(payers);
    if (isStale()) return;
    setPayersByLine(byLine);
    setBillSplitPayers(payers);
    setPagePayers(pages.some((p) => p.invoice_id === invoiceId) ? pages : []);

    // Fetch write-offs
    const { data: woData, error: woError } = await supabase
      .from('write_offs')
      // '*': kind exists only once the M5 migration is applied (Sol r1); before it, the rows simply have no kind.
      .select('*')
      .eq('invoice_id', invoiceId)
      .order('created_at');
    if (isStale()) return;
    // Unread write-offs would hide the card, and with it the way to reverse one.
    if (woError) throw woError;
    if (!Array.isArray(woData)) throw new Error('The write-off read returned no list');
    setWriteOffs(woData as Array<{ id: string; amount_cents: number; reason: string; created_at: string; reversed_at: string | null; kind?: string }>);

    // M5: the early-pay offer and discount taken, as every role may read them (write-off rows are admin and Office).
    // The offer and its date are on the invoice; the read is needed only for the rate and a discount taken.
    let earlyPayView: EarlyPayView | null = null;
    if (loadedInvoice.invoice_type === 'chemical_sale' && ['posted', 'overdue', 'paid'].includes(loadedInvoice.status ?? '')) {
      const taxCents = (rawItemData as Array<{ charge_type?: string | null; extended_cents?: number | null }>)
        .filter((it) => it.charge_type === 'sales_tax').reduce((s, it) => s + Number(it.extended_cents ?? 0), 0);
      earlyPayView = {
        offerCents: Number(loadedInvoice.discount_earned_cents ?? 0), discountDate: loadedInvoice.discount_date ?? null,
        baseCents: Number(loadedInvoice.total_amount_cents ?? 0) - taxCents, ratePct: null, takenCents: 0, takenOn: null,
        today: todayInBusinessTz(),
      };
      if (earlyPayView.offerCents > 0 || Number(loadedInvoice.write_off_cents ?? 0) > 0) {
        const { data: epData, error: epError } = await supabase.rpc('get_invoice_early_pay', { p_invoice_ids: [invoiceId] });
        if (isStale()) return;
        // Before the M5 migration is applied the read does not exist, and a failed read must not take the invoice (and
        // its write-off controls) away (Sol MED 19): either way the invoice loads without the discount block.
        let epRows: unknown[] | null = null;
        if (!epError) { try { epRows = assertRpcResult<unknown[]>(epData, 'get_invoice_early_pay'); } catch { epRows = null; } }
        if (!Array.isArray(epRows)) {
          earlyPayView = null;
        } else {
          const ep = epRows[0] as { offer_cents: number; discount_date: string | null; base_cents: number; rate_pct: number | string | null; taken_cents: number; taken_on: string | null; paid_on: string | null; blocked: string | null } | undefined;
          if (ep) {
            earlyPayView = {
              ...earlyPayView, offerCents: ep.offer_cents, discountDate: ep.discount_date, baseCents: ep.base_cents,
              ratePct: ep.rate_pct == null ? null : Number(ep.rate_pct), takenCents: ep.taken_cents,
              takenOn: ep.paid_on ?? ep.taken_on, blocked: ep.blocked,
            };
          }
        }
      }
    }
    setEarlyPay(earlyPayView);

    // What Post posts and checks: the saved header and lines from this load, set only once every
    // read above succeeded, so the credit and RUP warnings never run on a partial invoice.
    savedPostRef.current = {
      version: data.invoice_post_version ?? null,
      customerId: data.customer_id ?? null,
      totalCents: Number(data.total_amount_cents ?? 0),
      productIds: (rawItemData as Array<{ product_id: string | null }>)
        .map((it) => it.product_id)
        .filter((p): p is string => Boolean(p)),
      groupVersions,
    };
    setLoading(false);
    // The screen now matches the saved invoice: take a new unsaved-edit baseline.
    setLoadVersion((v) => v + 1);
  }, [toast, navigate, routeArea, isAdmin]);

  // Any failed read (or a reply with no list) shows "could not be loaded" with Try again in place
  // of the editor, instead of "Invoice not found", an endless spinner, or a form whose Save could
  // write over the real invoice (To-Do 10.5).
  const fetchInvoice = useCallback(async (invoiceId: string) => {
    // A reload asked for an invoice the page has since left (a Save on A finishing after the move
    // to B) must not take a request number: that would cancel B's load and leave its spinner up.
    if (activeInvoiceIdRef.current !== invoiceId) return;
    const request = ++invoiceLoadSeqRef.current;
    setLoading(true);
    setLoadFailedId(null);
    try {
      await loadInvoice(invoiceId, request);
    } catch (err) {
      if (activeInvoiceIdRef.current !== invoiceId || invoiceLoadSeqRef.current !== request) return;
      Sentry.captureException(err instanceof Error ? err : new Error(sanitizeError(err)), { tags: { source: 'read', action: 'load_invoice' } });
      savedPostRef.current = null;
      setLoadFailedId(invoiceId);
      setLoading(false);
    }
  }, [loadInvoice]);

  // Fetch existing invoice
  useEffect(() => {
    activeInvoiceIdRef.current = id;
    if (!isNew && id) fetchInvoice(id);
  }, [id, isNew, fetchInvoice]);

  // /invoices/:id reuses this component, and a payment in progress belongs to the invoice it began on.
  useEffect(() => () => {
    payAttemptRef.current += 1;
    setShowPayModal(false);
    setDuplicatePayment(null);
    setPayRetryRefused(false);
    setPayMethod('check');
    setPayRef('');
    setPayNotes('');
  }, [id]);

  // Product search
  const searchProducts = useCallback(async (q: string) => {
    const requestId = ++productSearchRequestRef.current;
    if (q.length < 2) {
      setProductResults([]);
      setProductSearchLoading(false);
      return;
    }
    setProductSearchLoading(true);
    try {
      const { data, error } = await supabase
        .from('products')
        .select(`${PRODUCT_COLUMNS}, product_family:product_families(name)`)
        .eq('is_active', true)
        .or(`product_name.ilike.${ilikeOrPattern(q)},sku.ilike.${ilikeOrPattern(q)}`)
        .order('product_name')
        .limit(20);
      if (requestId !== productSearchRequestRef.current) return;
      if (error) {
        Sentry.captureException(error, { extra: { context: 'search_invoice_products' } });
        toast('error', 'Failed to search Products');
        setProductResults([]);
      } else {
        const costed = await withAdminCosts('products', (data || []) as unknown as Product[], isAdmin);
        if (requestId !== productSearchRequestRef.current) return;
        setProductResults(costed);
      }
    } catch (error) {
      if (requestId !== productSearchRequestRef.current) return;
      Sentry.captureException(error, { extra: { context: 'search_invoice_products' } });
      toast('error', 'Failed to search Products');
      setProductResults([]);
    } finally {
      if (requestId === productSearchRequestRef.current) setProductSearchLoading(false);
    }
  }, [toast, isAdmin]);

  const clearProductSearch = useCallback(() => {
    productSearchRequestRef.current += 1;
    setProductSearch('');
    setProductResults([]);
    setProductSearchLoading(false);
  }, []);

  useEffect(() => {
    const t = setTimeout(() => searchProducts(productSearch), 200);
    return () => clearTimeout(t);
  }, [productSearch, searchProducts]);

  useEffect(() => {
    invoiceCustomerIdRef.current = invoice.customer_id ?? null;
  }, [invoice.customer_id]);

  // Invalidates a pending by-id tier lookup: it will add nothing, and Add Product and Save unlock.
  const cancelPendingAddProduct = useCallback(() => {
    addingProductRef.current = 0;
    setAddingProduct(false);
  }, []);

  // A lookup started on the previous invoice must not keep this one's Add Product and Save locked.
  useEffect(() => {
    cancelPendingAddProduct();
  }, [id, cancelPendingAddProduct]);

  // Add product as line item
  const addProduct = async (product: Product) => {
    // save_invoice stores the price sent, so the customer's tier must be known before pricing.
    // The picker list holds only active customers and may not have loaded yet, so a
    // customer missing from it is read by id; if the tier cannot be read, refuse rather than
    // fall back to tier 1.
    let tier = 1;
    if (invoice.customer_id) {
      const listed = customers.find((c) => c.id === invoice.customer_id);
      if (listed) {
        tier = listed.assigned_tier || 1;
      } else {
        // One lookup at a time: a second click would add a duplicate line, and Save is disabled
        // meanwhile so it cannot persist the items without the line being added.
        if (addingProductRef.current) return;
        const lookup = ++addProductLookupSeqRef.current;
        addingProductRef.current = lookup;
        setAddingProduct(true);
        const requestedFor = id;
        const requestedCustomerId = invoice.customer_id;
        try {
          const { data, error } = await supabase
            .from('customers')
            .select('assigned_tier')
            .eq('id', requestedCustomerId)
            .maybeSingle();
          if (addingProductRef.current !== lookup || activeInvoiceIdRef.current !== requestedFor) return;
          if (invoiceCustomerIdRef.current !== requestedCustomerId) {
            toast('error', 'The customer changed while the product was being added. Add the product again.');
            return;
          }
          if (error || !data) {
            if (error) Sentry.captureException(error, { extra: { context: 'invoice_add_product_customer_tier' } });
            toast('error', "Could not load this customer's price tier. The product was not added; try again.");
            return;
          }
          tier = (data as { assigned_tier: number | null }).assigned_tier || 1;
        } catch (err) {
          // The client reports network failures as { error } above; this catches anything that
          // still throws. It adds nothing, and tells the user only if the lookup is still the
          // current one, under the same checks as an answered lookup.
          if (addingProductRef.current !== lookup || activeInvoiceIdRef.current !== requestedFor) return;
          if (invoiceCustomerIdRef.current !== requestedCustomerId) {
            toast('error', 'The customer changed while the product was being added. Add the product again.');
            return;
          }
          Sentry.captureException(toSentryError(err), { extra: { context: 'invoice_add_product_customer_tier' } });
          toast('error', "Could not load this customer's price tier. The product was not added; try again.");
          return;
        } finally {
          // Only the current lookup releases the lock; one invalidated by an invoice switch must
          // not unlock a newer lookup.
          if (addingProductRef.current === lookup) {
            addingProductRef.current = 0;
            setAddingProduct(false);
          }
        }
      }
    }

    // Shared helper: a product with no tier-2/3 price falls back to tier 1 instead of $0.
    // Exact decimal-to-cents parse (no binary-float rounding); a sub-cent price is refused.
    const priceCents = parseDollarsToCents(String(getTierPrice(product, tier)));
    const costCents = parseDollarsToCents(String(product.current_cost || 0));
    if (priceCents === null || costCents === null) {
      toast('error', `${product.product_name} has a price or cost with more than two decimal places. Fix it in Products before invoicing it.`);
      return;
    }

    setItems((prev) => [
      ...prev,
      {
        product_id: product.id,
        product_name: product.product_name,
        description: product.product_name,
        quantity: 1,
        unit_price_cents: priceCents,
        extended_cents: priceCents,
        cost_cents: costCents,
        rate_per_acre: product.rate_per_acre,
        acres: null,
        unit_size: product.unit_size,
        sort_order: prev.length,
        notes: null,
        tote_number: null,
        price_source: null,
        quoted_price_cents: null,
        charge_type: null,
        is_application_fee: false,
        rate_unit: null,
        total_applied: null,
        total_applied_unit: null,
        total_applied_gl_lb: null,
        gl_lb_unit: null,
        epa_registration: null,
        product_form: null,
      },
    ]);
    setShowProductModal(false);
    clearProductSearch();
  };

  // Goal 3: an invoice made from scratch takes charge lines only (a type, a description and an
  // amount; no product, cost or tax). Quantity stays 1, so the amount is the line total.
  const addChargeLine = () => {
    setItems((prev) => [
      ...prev,
      {
        product_id: null,
        product_name: '',
        description: '',
        quantity: 1,
        unit_price_cents: 0,
        extended_cents: 0,
        cost_cents: 0,
        rate_per_acre: null,
        acres: null,
        unit_size: null,
        sort_order: prev.length,
        notes: null,
        tote_number: null,
        price_source: null,
        quoted_price_cents: null,
        // No default: staff pick the type, and fromScratchLinesProblem refuses a save until they do.
        charge_type: null,
        is_application_fee: false,
        rate_unit: null,
        total_applied: null,
        total_applied_unit: null,
        total_applied_gl_lb: null,
        gl_lb_unit: null,
        epa_registration: null,
        product_form: null,
      },
    ]);
  };

  // Update line item
  const updateItem = (index: number, field: keyof LineItem, value: unknown) => {
    setItems((prev) => {
      const updated = [...prev];
      const item = { ...updated[index], [field]: value };
      // A new price clears a rep's "Needs an admin" note and asks for a fresh reason (Sol r1: a reason typed for one
      // price is never logged for another); a typed reason clears the missing-reason error.
      if (field === 'unit_price_cents' && value !== updated[index].unit_price_cents) {
        item.needs_admin = false;
        item.price_change_reason = '';
        item.price_reason_error = false;
      }
      if (field === 'price_change_reason' && String(value ?? '').trim()) item.price_reason_error = false;
      // Recalculate extended
      // Exact, as the database's safe_cents_qty: float math made 4.35 × 50¢ 217¢, not 218¢.
      if (field === 'quantity' || field === 'unit_price_cents') {
        item.extended_cents = centsTimesQuantity(item.unit_price_cents, item.quantity);
      }
      // Typing an older product-less line makes it a charge line: quantity 1 and the amount is the line total (the
      // database's charge-line shape check), so an older 3 × $25.00 line stays $75.00. Not a machine fee.
      if (field === 'charge_type' && value) {
        item.quantity = 1;
        item.unit_price_cents = item.extended_cents;
        item.is_application_fee = false;
      }
      updated[index] = item;
      return updated;
    });
  };

  const removeItem = (index: number) => {
    setItems((prev) => prev.filter((_, i) => i !== index));
  };

  // Save invoice
  const handleSave = async () => {
    if (addingProductRef.current) return;
    // A price box holding a typed price that can't be saved: name the line instead of saving its last good price.
    const badPrice = linePriceProblem(items);
    if (badPrice) { toast('error', badPrice); return; }
    if (paymentTerms === 'Custom date…' && !customDueDate) {
      toast('error', 'Choose a custom due date before saving.');
      return;
    }
    // KI-14: the database marks a field invoice's date as typed only when the date changes, so a "custom" date equal
    // to the date its terms already gave would be recalculated from the new terms on save (Sol, PR #1556).
    if (paymentTerms === 'Custom date…' && invoice.invoice_type === 'field_application'
      && !invoice.due_date_is_custom && customDueDate === (invoice.due_date || '')) {
      toast('error', "That is already this invoice's due date from its terms. Keep the terms, or choose a different custom date.");
      return;
    }
    // Per-line split billing (Codex P1 #6, 2026-07-18): a split child's line detail lives in
    // invoice_line_shares, keyed to invoice_items by billing_line_id. The generic save_invoice
    // deletes + recreates invoice_items, which would CASCADE those shares away and silently
    // destroy the split. Split invoices are only editable from the dedicated Split Billing
    // editor — hard-refuse a save here (defense-in-depth with the read-only UI below).
    if ((invoice as { field_app_billing_set_id?: string | null }).field_app_billing_set_id) {
      toast('error', 'This is a split-billing invoice — open it from the Split Billing editor to make changes.');
      return;
    }
    if (!invoice.customer_id) {
      toast('error', 'Please select a customer');
      return;
    }
    const dateProblem = invoiceDateTooFarProblem(invoice.invoice_date);
    if (dateProblem) {
      toast('error', dateProblem);
      return;
    }
    if (takesCharges) {
      const problem = fromScratchLinesProblem(isFromScratch ? items : items.filter((it) => !it.product_id));
      if (problem) {
        toast('error', problem);
        return;
      }
    }
    // Decisions 8 + 15: a price that differs from the booked price needs a reason before anything is sent.
    const missingReason = items
      .map((it, idx) => ({ it, idx }))
      .filter(({ it }) => !isComputedChargeLine(it.charge_type) && needsPriceReason(it) && !(it.price_change_reason ?? '').trim());
    if (missingReason.length > 0) {
      const missing = new Set(missingReason.map(({ idx }) => idx));
      setItems((prev) => prev.map((it, idx) => (missing.has(idx) ? { ...it, price_reason_error: true } : it)));
      toast('error', PRICE_REASON_TOAST);
      document.getElementById(`price-reason-${missingReason[0].idx}`)?.focus();
      return;
    }
    const outcome = await runCriticalAction<'saved' | 'reconciled' | 'blocked'>({
      action: async () => {
        const payload = {
          id: isNew ? undefined : id,
          customer_id: invoice.customer_id,
          // #3 segregation: on the field-invoices route the type is LOCKED to
          // field_application — never let an edit reclassify a field invoice into
          // Chemical Sales (which would move it out of a field-invoices-only
          // user's reach), regardless of the selector (Codex P2).
          invoice_type: routeArea === 'field' ? 'field_application' : (invoice.invoice_type || 'chemical_sale'),
          status: invoice.status || 'draft',
          season: invoice.season,
          salesman_id: invoice.salesman_id || null,
          invoice_date: invoice.invoice_date,
          payment_terms:
            paymentTerms === 'Customer default'
              ? null
              : paymentTerms === 'Custom date…'
                ? customTermsText || 'Custom'
                : paymentTerms,
          due_date: paymentTerms === 'Custom date…' ? customDueDate || null : null,
          purchase_order_ref: invoice.purchase_order_ref || null,
          header_notes: invoice.header_notes || null,
          footer_notes: invoice.footer_notes || null,
        };

        // The discount and tax lines are the database's (rebuilt at commit, dropped if the type changes): never sent back.
        const itemsPayload = items.filter((it) => !isComputedChargeLine(it.charge_type)).map((it, idx) => ({
          // Existing generated lines carry their server identity back to the
          // writer so it can preserve immutable order-line and historical-cost
          // lineage while rebuilding a draft invoice. New manual lines omit id.
          id: it.id,
          order_item_id: it.order_item_id,
          product_id: it.product_id,
          vendor: it.vendor ?? null,
          description: it.description || it.product_name,
          quantity: it.quantity,
          unit_price_cents: it.unit_price_cents,
          extended_cents: it.extended_cents,
          cost_cents: it.cost_cents,
          sort_order: idx,
          rate_per_acre: it.rate_per_acre,
          acres: it.acres,
          unit_size: it.unit_size,
          notes: it.notes,
          // Field-application detail preserved through the edit (#3 edit-path) —
          // null/false on chemical-sale lines, so save_invoice stays a no-op for them.
          is_application_fee: it.is_application_fee,
          rate_unit: it.rate_unit,
          total_applied: it.total_applied,
          total_applied_unit: it.total_applied_unit,
          total_applied_gl_lb: it.total_applied_gl_lb,
          gl_lb_unit: it.gl_lb_unit,
          epa_registration: it.epa_registration,
          product_form: it.product_form,
          price_source: it.price_source,
          quoted_price_cents: it.quoted_price_cents,
          charge_type: it.charge_type,
          // Decisions 8 + 15: the reason travels on its own line, only when the price differs from the booked one.
          ...(needsPriceReason(it) ? { price_change_reason: (it.price_change_reason ?? '').trim() } : {}),
          // Sol r1: the price this order-linked line had when the screen loaded, so a save from an older view is refused.
          ...(it.id && it.order_item_id && it.saved_price_cents != null ? { loaded_price_cents: it.saved_price_cents } : {}),
        }));

        const idemKey = saveIdem.getKey();
        const savingInvoiceId = id;
        const savingToken = screenTokenRef.current;
        const stillHere = () => screenTokenRef.current === savingToken && invoiceIdRef.current === savingInvoiceId;
        const intent = JSON.stringify({ invoice: payload, items: itemsPayload });
        const capability = await supabase
          .from('idempotency_keys')
          .select('request_fingerprint')
          .limit(1);
        if (capability.error) {
          if (!isMissingIntentBindingColumn(capability.error)) throw capability.error;
          // Frontend-first deployment compatibility: reuse an ambiguous key only
          // for byte-identical input. The old RPC cannot reconcile edited intent.
          if (legacyIntentChanged(legacySaveIntentRef.current, { key: idemKey, intent })) {
            toast('warning', 'The previous save may already have completed. Reload this invoice before submitting different changes.');
            return 'blocked';
          }
          legacySaveIntentRef.current = { key: idemKey, intent };
        }
        const { data, error } = await runWithBelowCostApproval((reason) => {
          return retryGenericInvoiceCutover(() => supabase.rpc('save_invoice', withBelowCostReason('save_invoice', {
            p_invoice: payload,
            p_items: itemsPayload,
            p_idempotency_key: idemKey,
          }, reason)));
        }, {
          // Decisions 8 + 15 (Taha, 2026-12-01): a rep's refused line keeps a "Needs an admin" note until its price
          // changes, and an admin's approval box opens with the reason already typed for the price change.
          onAdminRequired: (detail) => {
            if (!stillHere()) return;
            // The refused line: its product at the refused price (Sol r1), or every line of the product if none matches.
            setItems((prev) => {
              const productId = detail?.product_id ?? null;
              const price = detail?.unit_price_cents ?? null;
              const exact = prev.some((it) => it.product_id === productId && it.unit_price_cents === price);
              return prev.map((it) => (it.product_id === productId && (!exact || it.unit_price_cents === price)
                ? { ...it, needs_admin: true } : it));
            });
          },
          // Sol final HIGH 4: once another invoice is open, this save's answer shows and retries nothing there.
          isCurrent: stillHere,
          // Only the reasons typed for the lines the prompt lists (Sol r1).
          initialReason: (detail) => {
            const names = new Set((detail?.lines ?? []).map((line) => line.product_name).filter(Boolean));
            if (detail?.product_name) names.add(detail.product_name);
            return [...new Set(items.filter((it) => needsPriceReason(it)
              && names.has(it.product_name || it.description))
              .map((it) => (it.price_change_reason ?? '').trim()).filter(Boolean))].join('; ') || null;
          },
        });

        if (error) {
          const receipt = getIdempotencyMismatchResult(error, 'save_invoice');
          const committedInvoiceId = receipt?.invoice_id;
          if (typeof committedInvoiceId === 'string') {
            saveIdem.resetKey();
            legacySaveIntentRef.current = null;
            await fetchInvoice(committedInvoiceId);
            toast('warning', 'The earlier save already completed. The saved invoice has been reopened so you can review it before making another change.');
            if (id !== committedInvoiceId) {
              skipUnsavedPromptRef.current = true;
              navigate(`/invoices/${committedInvoiceId}`, { replace: true });
            }
            return 'reconciled';
          }
          // Sol r4: a refusal for an invoice no longer on screen says nothing on the one that is.
          if (!stillHere() && (isPriceStale(error) || priceReasonRefusal(error)
            || /^(INVOICE_SCREEN_OUT_OF_DATE|PRODUCT_ALREADY_ON_ORDER)/.test(errorMessage(error)))) return 'blocked';
          if (isPriceStale(error)) {
            toast('error', PRICE_STALE_TOAST);
            return 'blocked';
          }
          // Sol r3: an older copy of CRX sent no loaded price; Option A: a product already on the order was added.
          if (errorMessage(error).startsWith('INVOICE_SCREEN_OUT_OF_DATE')) {
            toast('error', OUT_OF_DATE_TOAST);
            return 'blocked';
          }
          if (errorMessage(error).startsWith('PRODUCT_ALREADY_ON_ORDER')) {
            toast('error', ON_ORDER_TOAST);
            return 'blocked';
          }
          const refusedLines = priceReasonRefusal(error);
          if (refusedLines) {
            if (!stillHere()) return 'blocked';
            const refused = (it: LineItem) => Boolean(it.id) && refusedLines.includes(it.id as string);
            // A refused line this screen does not see as changed means the invoice moved on since it loaded.
            if (!items.some((it) => refused(it) && needsPriceReason(it))) {
              toast('error', PRICE_STALE_TOAST);
              return 'blocked';
            }
            setItems((prev) => prev.map((it) => (refused(it) ? { ...it, price_reason_error: true } : it)));
            toast('error', PRICE_REASON_TOAST);
            return 'blocked';
          }
          throw error;
        }
        // The key must outlive the result check: assertRpcResult rejects a null reply
        // the server may already have committed, and the retry has to travel under the
        // SAME key so save_invoice can replay it.
        //
        // save_invoice RETURNS the invoice id for edits as well as creates, so the
        // reply is validated unconditionally. Validating only the isNew arm left every
        // EDIT retiring its key on a null reply and reporting "saved" — the original F1
        // failure mode, preserved (Codex HIGH, 2026-09-03).
        const savedId = assertRpcResult<string>(data, 'save_invoice');
        saveIdem.resetKey();
        legacySaveIntentRef.current = null;
        if (isNew) {
          // Everything is saved: let this navigation past the leave-page prompt.
          skipUnsavedPromptRef.current = true;
          navigate(`/invoices/${savedId}`, { replace: true });
        } else {
          await fetchInvoice(id!);
        }
        return 'saved';
      },
      toast,
      setLoading: setSaving,
      sentryTag: 'save_invoice',
    });
    if (outcome === 'saved') {
      toast('success', isNew ? 'Invoice created' : 'Invoice saved');
    }
  };

  // Post invoice
  const handlePost = async () => {
    if (hasUnsavedChanges) {
      toast('error', UNSAVED_POST_MESSAGE);
      return;
    }
    const saved = savedPostRef.current;
    if (!saved) {
      toast('error', 'This invoice has not finished loading. Wait a moment, then post again.');
      return;
    }
    // Credit-limit check on the SAVED customer and total — the account and amount post_invoice
    // posts. Limitation (unchanged): for a split group this checks THIS invoice's total only,
    // although post_invoice_group posts every sibling. Over the limit is a warning that "Continue
    // Anyway" overrides; a check that could not run stops the post with no override (the hook).
    // `posting` is set before the check so the form stays locked from the confirm to the end.
    setPosting(true);
    let creditOk: boolean;
    try {
      creditOk = await checkCreditLimit({ customerId: saved.customerId!, newAmountCents: saved.totalCents });
    } catch (err) {
      // The check fails closed on its own; this only guarantees the form is never left locked.
      setPosting(false);
      throw err;
    }
    if (!creditOk) {
      setPosting(false);
      return;
    }
    try {
      const idemKey = postIdem.getKey();
      // Phase 1 (2026-04-29): when the invoice belongs to a split group, route
      // through post_invoice_group so all siblings post atomically. Posting just
      // one member of a group would leave the group in a half-posted state.
      // Both send the versions this screen loaded; the server refuses if anything changed since.
      if (invoice.invoice_group_id) {
        const { data, error } = await supabase.rpc('post_invoice_group', {
          p_invoice_group_id: invoice.invoice_group_id,
          p_performed_by: (profile?.id ?? null) as string,
          p_expected_versions: requireGroupVersions(saved.groupVersions),
          p_idempotency_key: idemKey,
        });
        if (error) throw error;
        assertRpcResult(data, 'post_invoice_group');
      } else {
        // post_invoice RETURNS void — use .throwOnError() (no `=` capture).
        await supabase.rpc('post_invoice', {
          p_invoice_id: id!,
          p_expected_version: requirePostVersion(saved.version),
          p_idempotency_key: idemKey,
        }).throwOnError();
      }
      postIdem.resetKey();
      toast('success', invoice.invoice_group_id ? 'Invoice group posted' : 'Invoice posted');
      fetchInvoice(id!);
    } catch (err: unknown) {
      Sentry.captureException(toSentryError(err), {
        extra: { context: invoice.invoice_group_id ? 'post_invoice_group' : 'post_invoice' },
      });
      // This is the single-invoice posting flow, so it must speak the same
      // language as the batch screens: a deliberate billing gate explains what
      // to do next, anything else falls through to sanitizeError.
      const blocked = describePostInvoiceBlock(err);
      toast('error', blocked ?? sanitizeError(err));
      // Saved somewhere else since this screen loaded: show the current invoice, so the next
      // Post is of what the person has actually seen.
      if (hasRpcCode(err, RpcErrorCodes.INVOICE_CHANGED_SINCE_LOADED)) fetchInvoice(id!);
    }
    setPosting(false);
  };

  // Void invoice
  const handleVoid = async () => {
    setVoiding(true);
    let voidedGroup = false;
    try {
      const idemKey = voidIdem.getKey();
      // invoice_group_id is shared by governed order splits and field-application
      // customer groups. Try the ordinary lifecycle first; the database tells us
      // when this exact invoice has private split provenance and therefore must be
      // voided atomically with every governed sibling.
      const { data: invoiceVoidData, error: invoiceVoidError } = await supabase.rpc('void_invoice', {
        p_invoice_id: id!,
        p_void_reason: voidReason || 'Voided by admin',
        p_idempotency_key: idemKey,
      });
      // The canonical RPC currently RETURNS void (null). Keep the ordinary error
      // check above, while still validating any future non-null return contract.
      if (!invoiceVoidError && invoiceVoidData !== null) {
        assertRpcResult(invoiceVoidData, 'void_invoice');
      }
      const requiresGovernedGroupVoid = Boolean(
        invoiceVoidError
        && invoice.invoice_group_id
        && [invoiceVoidError.message, invoiceVoidError.details, invoiceVoidError.hint, invoiceVoidError.code]
          .filter(Boolean)
          .join(' ')
          .includes('SPLIT_INVOICE_GROUP_VOID_REQUIRED'),
      );

      if (requiresGovernedGroupVoid) {
        const { data, error } = await supabase.rpc('void_invoice_group', {
          p_invoice_group_id: invoice.invoice_group_id!,
          p_void_reason: voidReason || 'Voided by admin',
          p_idempotency_key: idemKey,
        });
        if (error) throw error;
        const memberCount = assertRpcResult<number>(data, 'void_invoice_group');
        if (memberCount < 1) throw new Error('void_invoice_group voided no invoices');
        voidedGroup = true;
      } else if (invoiceVoidError) {
        throw invoiceVoidError;
      }
      voidIdem.resetKey();
      toast('success', voidedGroup ? 'Invoice group voided' : 'Invoice voided');
      setShowVoidModal(false);
      fetchInvoice(id!);
    } catch (err: unknown) {
      Sentry.captureException(toSentryError(err), {
        extra: { context: voidedGroup ? 'void_invoice_group' : 'void_invoice' },
      });
      toast('error', sanitizeError(err));
    }
    setVoiding(false);
  };

  // #28/U16b: Unpost invoice — reverse a posting (posted/overdue -> unposted) on a
  // field-application or chemical-sale invoice, returning it to the editable Unposted
  // list. The RPC refuses a paid/voided invoice, one with payments/prepay applied, or
  // one in a closed accounting period — surfaced here as a toast.
  // FIX 4 (Wave 2a): a SPLIT GROUP routes through unpost_invoice_group, which unposts
  // ALL members in ONE transaction (all-or-nothing) — a single in-JS member loop could
  // leave a half-unposted group. A single invoice still uses unpost_invoice.
  const handleUnpost = async () => {
    if (!id || !profile) return;
    setUnposting(true);
    try {
      if (invoice.invoice_group_id) {
        // Per-GROUP key (keyed by invoice_group_id) so a retry reuses the same key while a
        // different group always gets its own — no cross-group replay (the server also
        // rejects a mismatched-group replay as a backstop). Cleared on success.
        const groupKeyId = `grp:${invoice.invoice_group_id}`;
        if (!unpostKeysRef.current[groupKeyId]) {
          unpostKeysRef.current[groupKeyId] = generateIdempotencyKey('unpost_invoice_group', `${profile.id}:${invoice.invoice_group_id}`);
        }
        const { data, error } = await supabase.rpc('unpost_invoice_group', {
          p_invoice_group_id: invoice.invoice_group_id,
          p_performed_by: profile.id,
          p_idempotency_key: unpostKeysRef.current[groupKeyId],
        });
        if (error) throw error;
        assertRpcResult(data, 'unpost_invoice_group');
        delete unpostKeysRef.current[groupKeyId];
        toast('success', 'Invoice group unposted');
      } else {
        if (!unpostKeysRef.current[id]) {
          unpostKeysRef.current[id] = generateIdempotencyKey('unpost_invoice', `${profile.id}:${id}`);
        }
        const { data, error } = await supabase.rpc('unpost_invoice', {
          p_invoice_id: id,
          p_performed_by: profile.id,
          p_idempotency_key: unpostKeysRef.current[id],
        });
        if (error) throw error;
        assertRpcResult(data, 'unpost_invoice');
        delete unpostKeysRef.current[id];
        toast('success', 'Invoice unposted');
      }
      setShowUnpostModal(false);
      fetchInvoice(id);
    } catch (err: unknown) {
      // A key used for another request or person retires (an unpost cannot repeat: the body refuses
      // an invoice that is no longer posted); reload so an unpost an earlier attempt made shows.
      const bindingRejection = getIdempotencyBindingRejection(err);
      if (bindingRejection === 'intent' || bindingRejection === 'actor') {
        delete unpostKeysRef.current[invoice.invoice_group_id ? `grp:${invoice.invoice_group_id}` : id];
        fetchInvoice(id);
      }
      Sentry.captureException(toSentryError(err), {
        extra: { context: invoice.invoice_group_id ? 'unpost_invoice_group' : 'unpost_invoice' },
      });
      toast('error', sanitizeError(err));
    } finally {
      setUnposting(false);
    }
  };

  // #27: Transfer back to Scheduling — the reverse of transfer_job_to_invoice.
  // Cancels this draft/unposted job-built field invoice (deletes its items + shares,
  // detaches the as-applied records) and returns the source job to 'completed' so it
  // can be re-worked / re-transferred. Idempotent (a double click / retry returns the
  // saved result, never double-reverses). The RPC also refuses a posted/paid invoice
  // with a plain-English message (the button is only shown for an editable one).
  const handleTransferToScheduling = async () => {
    if (!id || !profile || !invoice.job_id) return;
    setTransferringToScheduling(true);
    try {
      const idemKey = transferToSchedulingIdem.getKey();
      const { data, error } = await supabase.rpc('transfer_invoice_to_job', {
        p_invoice_id: id,
        p_performed_by: profile.id,
        p_idempotency_key: idemKey,
      });
      if (error) throw error;
      const result = assertRpcResult<{ job_id: string; job_number: string }>(data, 'transfer_invoice_to_job');
      transferToSchedulingIdem.resetKey();
      setShowTransferToSchedulingModal(false);
      toast('success', `Invoice returned to scheduling — job ${result.job_number} reopened`);
      navigate(`/jobs/${result.job_id}`);
    } catch (err: unknown) {
      // A key used for another request or person retires (the body refuses an invoice already sent
      // back); reload.
      const bindingRejection = getIdempotencyBindingRejection(err);
      if (bindingRejection === 'intent' || bindingRejection === 'actor') {
        transferToSchedulingIdem.resetKey();
        fetchInvoice(id);
      }
      Sentry.captureException(toSentryError(err), { extra: { context: 'transfer_invoice_to_job' } });
      toast('error', sanitizeError(err));
    }
    setTransferringToScheduling(false);
  };

  // Record payment via allocate_payment (PR-08, 2026-05-10).
  //
  // Pre-PR-08 this called `record_invoice_payment` which wrote to the
  // `payments` table — a different ledger than `/payment-history` reads
  // (`allocation_sets` + `invoice_line_allocations`). The two ledgers
  // co-existed and any payment recorded from this modal was invisible to
  // Payment History. allocate_payment with a single-invoice allocation
  // collapses the two paths onto one ledger.
  //
  // Behavior preserved: posted/overdue-only constraint, period guard,
  // amount-positive check, balance ceiling. Behavior added (latent — the
  // amount validation prevents it from firing in this flow): excess
  // payment becomes a prepay credit instead of erroring.
  const handlePayment = async () => {
    const amountCents = parseDollarsToCents(payAmount);
    if (amountCents === null) {
      toast('error', MONEY_PRECISION_MESSAGE);
      return;
    }
    if (amountCents <= 0) {
      toast('error', 'Enter a valid payment amount');
      return;
    }
    if (!id || !invoice?.customer_id) {
      toast('error', 'Cannot record payment — invoice has no customer linked');
      return;
    }
    const payment: PaymentEntry = {
      invoiceId: id,
      customerId: invoice.customer_id,
      amountCents,
      // Overpay -> prepay credit (parity with the Payments/allocation screen): cap this
      // invoice's allocation at its own balance and let allocate_payment bank any excess as
      // a prepay credit, instead of rejecting the whole payment for exceeding the balance.
      allocationCents: Math.min(payAllocationCents !== null && payAllocationCents <= amountCents ? payAllocationCents : amountCents,
        invoice.balance_cents || 0),
      method: payMethod,
      reference: payRef,
      notes: payNotes,
    };
    const attempt = ++payAttemptRef.current;
    setPayRetryRefused(false);
    setPayingInvoice(true);
    await recordPayment(payment, attempt);
  };

  // S4 (Taha 2026-12-08, warn): a payment filled to take the discount saves even if the offer was withdrawn or can no
  // longer be earned before the save; say what is still owed. A failed read only skips the warning.
  const warnIfDiscountMissed = async (invoiceId: string, owedCents: number) => {
    const { data, error } = await supabase.rpc('get_invoice_early_pay', { p_invoice_ids: [invoiceId] });
    if (error) return;
    let rows: Array<{ offer_cents: number; taken_cents: number; blocked: string | null; discount_date: string | null }>;
    try { rows = assertRpcResult(data, 'get_invoice_early_pay'); } catch { return; }
    const text = Array.isArray(rows) && rows[0] ? earlyPayMissedText(rows[0], owedCents) : null;
    if (text) toast('warning', text);
  };

  // Closing the form mid-save: the save still finishes, but a duplicate warning for it is no longer shown.
  const closePayModal = () => {
    payClosedRef.current = payAttemptRef.current;
    setShowPayModal(false);
  };

  // A refused or failed Record Payment: the duplicate warning, the retry-refused note, or the message.
  const handlePaymentFailure = (err: unknown, attempt: number, entry: PaymentEntry, firstDay: string) => {
    const duplicate = readDuplicateOutcome(err, entry.method);
    // An expected refusal, not a failure: kept out of Sentry.
    if (!duplicate) Sentry.captureException(toSentryError(err), { extra: { context: 'allocate_payment' } });
    // Whatever came back, the Record Anyway dialog (kept open, loading, while it was sent) is done.
    setDuplicatePayment(null);
    // A definite refusal means nothing saved under this key (a saved one would have replayed): the day Record Anyway
    // sent no longer binds the next try. The mismatch refusal says an earlier attempt may have saved, so it keeps it.
    if (isDefinitiveRpcRejection(err) && !hasRpcCode(err, RpcErrorCodes.IDEMPOTENCY_ARGUMENT_MISMATCH)) {
      overrideDayByKeyRef.current.delete(payIdem.getKey());
    }
    if (duplicate) {
      showDuplicateRefusal(
        duplicate,
        payAttemptRef.current === attempt && payClosedRef.current !== attempt,
        (outcome) => setDuplicatePayment({ outcome, payment: entry, paymentDate: outcome.refusal?.effectivePaymentDate ?? firstDay }),
        toast,
      );
    } else if (hasRpcCode(err, RpcErrorCodes.IDEMPOTENCY_ARGUMENT_MISMATCH) && payAttemptRef.current === attempt) {
      // The form can be closed during the save, and this refusal has to be seen.
      setPayRetryRefused(true);
      setShowPayModal(true);
    } else {
      toast('error', rpcAuthErrorMessage(err) ?? sanitizeError(err));
    }
  };

  // `override` is Record Anyway: the same attempt (same retry key and details) with the database's token and the
  // first attempt's day.
  const recordPayment = async (
    { invoiceId, customerId, amountCents, allocationCents, method, reference, notes }: PaymentEntry,
    attempt: number,
    override?: { token: string; paymentDate: string },
  ) => {
    if (payAttemptRef.current !== attempt) { setPayingInvoice(false); return; }
    const idemKey = payIdem.getKey();
    if (override) overrideDayByKeyRef.current.set(idemKey, override.paymentDate);
    const sentDay = overrideDayByKeyRef.current.get(idemKey);
    const firstDay = sentDay ?? todayInBusinessTz();
    const filledOffer = earlyPay && earlyPay.offerCents > 0 && !earlyPay.takenCents
      && allocationCents === (invoice?.balance_cents ?? 0) - earlyPay.offerCents ? earlyPay.offerCents : 0;
    setPayingInvoice(true);
    try {
      const { data, error } = await supabase.rpc('allocate_payment', {
        p_customer_id: customerId,
        p_total_cents: amountCents,
        p_payment_method: method,
        p_reference_number: reference || undefined,
        p_notes: notes || undefined,
        p_allocations: allocationCents > 0 ? [{ invoice_id: invoiceId, amount_cents: allocationCents }] : [],
        p_confirm_duplicate_token: override?.token,
        p_payment_date: sentDay,
        p_idempotency_key: idemKey,
      });
      if (error) throw error;
      const allocResult = assertRpcResult<{
        success: boolean;
        allocation_set_id: string;
        total_allocated_cents: number;
        prepay_created_cents: number;
        invoices_paid: number;
      }>(data, 'allocate_payment');
      payIdem.resetKey();
      overrideDayByKeyRef.current.delete(idemKey);
      const payMsgParts = [`Payment of ${fmt(amountCents)} recorded`];
      if (allocResult.prepay_created_cents > 0) {
        payMsgParts.push(`${fmt(allocResult.prepay_created_cents)} added as prepay credit`);
      }
      toast('success', payMsgParts.join('. '));
      if (filledOffer > 0) void warnIfDiscountMissed(invoiceId, filledOffer);
      setDuplicatePayment(null);
      setShowPayModal(false);
      setPayAmount('');
      setPayRef('');
      setPayNotes('');
      fetchInvoice(id!);
    } catch (err: unknown) {
      handlePaymentFailure(err, attempt, { invoiceId, customerId, amountCents, allocationCents, method, reference, notes }, firstDay);
    }
    setPayingInvoice(false);
  };

  // Apply a credit memo to THIS open invoice. Loads the customer's available (posted, negative-
  // balance) credit memos, then calls apply_credit_memo_to_invoice — net-zero: it lowers this
  // invoice's balance and consumes the credit, flipping the invoice to paid when it hits 0.
  const openApplyCredit = async () => {
    if (!invoice?.customer_id) { toast('error', 'This invoice has no customer linked'); return; }
    const { data, error } = await supabase
      .from('invoices')
      .select('id, invoice_number, balance_cents')
      .eq('customer_id', invoice.customer_id)
      .eq('invoice_type', 'credit_memo')
      .eq('status', 'posted')
      .lt('balance_cents', 0)
      .is('deleted_at', null)
      .order('invoice_date', { ascending: true });
    if (error) { toast('error', sanitizeError(error)); return; }
    let credits = (data || []) as Array<{ id: string; invoice_number: string; balance_cents: number }>;
    const unresolved = unresolvedApplyCreditIntent?.targetInvoiceId === id
      ? unresolvedApplyCreditIntent
      : null;
    if (unresolved) {
      const currentMemo = credits.find((credit) => credit.id === unresolved.creditMemoId);
      if (!currentMemo) {
        credits = [{
          id: unresolved.creditMemoId,
          invoice_number: unresolved.creditMemoNumber,
          balance_cents: -unresolved.amountCents,
        }, ...credits];
      }
      setAvailableCredits(credits);
      setSelectedCreditId(unresolved.creditMemoId);
      setApplyCreditAmount((unresolved.amountCents / 100).toFixed(2));
      setShowApplyCreditModal(true);
      return;
    }
    if (credits.length === 0) { toast('info', 'This customer has no available credit memos to apply'); return; }
    const first = credits[0];
    setAvailableCredits(credits);
    setSelectedCreditId(first.id);
    // default the amount to the smaller of the credit's available balance and what this invoice owes
    setApplyCreditAmount((Math.min(-first.balance_cents, invoice.balance_cents || 0) / 100).toFixed(2));
    setShowApplyCreditModal(true);
  };

  const handleApplyCredit = async () => {
    const amountCents = parseDollarsToCents(applyCreditAmount);
    if (amountCents === null) { toast('error', MONEY_PRECISION_MESSAGE); return; }
    if (amountCents <= 0) { toast('error', 'Enter a valid amount to apply'); return; }
    if (!selectedCreditId) { toast('error', 'Select a credit memo to apply'); return; }
    if (!profile) { toast('error', 'Cannot apply credit — profile not loaded. Please refresh.'); return; }
    const creditMemoNumber = availableCredits.find((credit) => credit.id === selectedCreditId)?.invoice_number
      || selectedCreditId;
    setUnresolvedApplyCreditIntent({
      creditMemoId: selectedCreditId,
      creditMemoNumber,
      targetInvoiceId: id!,
      amountCents,
    });
    setApplyingCredit(true);
    try {
      const key = applyCreditIdem.getKey();
      const { data, error } = await supabase.rpc('apply_credit_memo_to_invoice', {
        p_credit_memo_id: selectedCreditId,
        p_target_invoice_id: id!,
        p_amount_cents: amountCents,
        p_performed_by: profile.id,
        p_idempotency_key: key,
      });
      if (error) throw error;
      assertRpcResult(data, 'apply_credit_memo_to_invoice');
      applyCreditIdem.resetKey();
      setUnresolvedApplyCreditIntent(null);
      toast('success', `Applied ${fmt(amountCents)} credit to this invoice`);
      setShowApplyCreditModal(false);
      setSelectedCreditId('');
      setApplyCreditAmount('');
      if (id) fetchInvoice(id);
    } catch (err: unknown) {
      if (isDefinitiveRpcRejection(err)) {
        applyCreditIdem.resetKey();
        setUnresolvedApplyCreditIntent(null);
      }
      Sentry.captureException(toSentryError(err), { extra: { context: 'apply_credit_memo_to_invoice' } });
      toast('error', sanitizeError(err));
    }
    setApplyingCredit(false);
  };

  const handleReverseWriteOff = async () => {
    if (!reverseWoTarget) return;
    if (!profile) {
      toast('error', 'Cannot reverse write-off — profile not loaded. Please refresh.');
      return;
    }
    setReversingWo(true);
    try {
      const key = reverseWoIdem.getKey();
      const { data, error } = await supabase.rpc('reverse_write_off', {
        p_write_off_id: reverseWoTarget.id,
        p_reason: reverseWoReason,
        p_performed_by: profile.id,
        p_idempotency_key: key,
      });
      if (error) {
        // Refused as another request's retry key: nothing was reversed, so start the next try fresh.
        // Only 'intent' and 'actor' prove nothing committed under this key; a 'receipt' refusal keeps it.
        const bindingRejection = getIdempotencyBindingRejection(error);
        if (bindingRejection === 'intent' || bindingRejection === 'actor') reverseWoIdem.resetKey();
        throw error;
      }
      assertRpcResult(data, 'reverse_write_off');
      reverseWoIdem.resetKey();
      await logActivity({ event: 'write_off_reversed', description: `Write-off of ${fmt(reverseWoTarget.amount_cents)} reversed`, performedBy: profile.id, entityType: 'invoice', entityId: id });
      toast('success', 'Write-off reversed and balance restored');
      setShowReverseWoModal(false);
      setReverseWoReason('');
      setReverseWoTarget(null);
      if (id) fetchInvoice(id);
    } catch (err: unknown) {
      Sentry.captureException(toSentryError(err), { extra: { context: 'reverse_write_off' } });
      toast('error', sanitizeError(err));
    }
    setReversingWo(false);
  };

  // Build PDF data object (shared by print + email)
  // billTo: the customer row an email already read for its key, so the PDF prints exactly what the key covers.
  const buildInvoicePdfData = async (options?: InvoicePrintOptions, billTo?: InvoiceBillTo): Promise<InvoicePdfData> => {
    // Re-read the payers: another payer's invoice may have gained a charge since this page loaded
    // (the email path reads them fresh too).
    const printPayers = billSplitPayers.length > 0 && invoice?.invoice_group_id
      ? await loadBillSplitPayers(supabase, id!)
      : billSplitPayers;
    const { data: enrichedItems, error: itemsError } = await supabase
      .from('invoice_items')
      .select(`${INVOICE_ITEM_COLUMNS}, product:products(product_name, epa_registration, product_form)`)
      .eq('invoice_id', id!)
      .order('sort_order');
    // A failed line read must stop the print or email: otherwise the customer gets a PDF
    // with no lines under the stored total. A read that returns no lines for an invoice with a
    // non-zero total is the same failure. Print and Email toast this through runCriticalAction.
    const printedTotalCents = invoice.total_amount_cents ?? items.reduce((s, i) => s + i.extended_cents, 0);
    assertInvoiceLinesLoaded(itemsError, enrichedItems, printedTotalCents);

    // The billed customer's address, read by id: the picker list leaves out inactive customers and
    // may not have loaded, so a customer missing from it would print a blank address.
    let cust: InvoiceBillTo | null = null;
    if (billTo) {
      cust = billTo;
    } else if (invoice.customer_id) {
      const { data: custRow, error: custError } = await supabase
        .from('customers')
        .select('billing_address, city, state, zip, account_number, payment_terms')
        .eq('id', invoice.customer_id)
        .maybeSingle();
      if (custError || !custRow) throw new InvoiceDetailsUnavailableError();
      cust = custRow;
    }

    // ChemMan Gap-Closeout #2: wire the persisted diluent / carrier-water RATE
    // (gal/acre) into the PDF for a POSTED field-application invoice opened here
    // (/field-invoices/:id), so Print/Email from this detail page shows the same
    // "Diluent / Carrier Water" line the editor and list/email paths already print.
    // Only populate for field_application — the renderer omits the line when
    // diluent_gpa is absent, so a chemical-sale invoice (diluent_rate_gpa null/
    // absent) correctly never shows it. The renderer derives the TOTAL from
    // total_acres; invoice.total_acres is not reliably written on save, so when it
    // is null we fall back to the SHARED group-aware field_app_locations derivation
    // (same helper buildInvoicePdfDataFromRow uses) so the total matches every path.
    const isFieldApp = invoice.invoice_type === 'field_application';
    const diluentRate = isFieldApp ? (invoice.diluent_rate_gpa ?? undefined) : undefined;
    let diluentAcres = invoice.total_acres || undefined;
    if (diluentRate != null && (diluentAcres == null || diluentAcres <= 0)) {
      const derived = await deriveFieldAppAppliedAcres(id!, invoice.invoice_group_id ?? null);
      if (derived != null) diluentAcres = derived;
    }

    return {
      invoice_number: invoice.invoice_number || 'DRAFT',
      invoice_date: invoice.invoice_date || todayInBusinessTz(),
      due_date: invoice.due_date || undefined,
      invoice_type: invoice.invoice_type || 'chemical_sale',
      status: invoice.status || 'draft',
      customer_name: billTo?.farm_name || customerName,
      customer_address: cust?.billing_address || undefined,
      customer_city: cust?.city || undefined,
      customer_state: cust?.state || undefined,
      customer_zip: cust?.zip || undefined,
      account_number: cust?.account_number || undefined,
      payment_terms: invoice.payment_terms || cust?.payment_terms || undefined,
      salesman_name: salespeople.find((s) => s.id === invoice.salesman_id)?.full_name,
      purchase_order_ref: invoice.purchase_order_ref || undefined,
      header_notes: invoice.header_notes || undefined,
      footer_notes: invoice.footer_notes || undefined,
      crop_type: invoice.crop_type || undefined,
      field_names: invoice.field_names || undefined,
      total_acres: diluentAcres,
      applicator_name: invoice.applicator_name || undefined,
      vehicle_name: invoice.vehicle_name || undefined,
      application_date: invoice.application_date || undefined,
      // #2: diluent / carrier-water rate (gal/acre); renderer derives the total
      // from total_acres above. Absent for non-field invoices → line omitted.
      diluent_gpa: diluentRate,
      shares: shares.length > 0 ? shares.map(s => ({
        customer_name: s.customer_name,
        split_percentage: s.split_percentage,
        acres: s.acres,
        amount_cents: s.amount_cents,
      })) : printPayers.length > 0 ? printPayers : undefined,
      bill_split_on_load: isBillSplitInvoice(invoice),
      items: groupReturnCreditDisplayItems(invoice.invoice_type, enrichedItems.map(mapInvoicePdfItem)),
      total_amount_cents: printedTotalCents,
      total_cost_cents: invoice.total_cost_cents ?? items.reduce((s, i) => s + (i.is_application_fee ? i.cost_cents : Math.round(i.cost_cents * i.quantity)), 0),
      paid_amount_cents: invoice.paid_amount_cents ?? 0,
      prepay_applied_cents: invoice.prepay_applied_cents ?? 0,
      // Review #1873: the PDF's rows add up to the balance only with the write-off and the credit applied.
      write_off_cents: (invoice as { write_off_cents?: number | null }).write_off_cents ?? 0,
      credit_applied_cents: invoice.credit_applied_cents ?? 0,
      takes_charge_lines: takesCharges,
      balance_cents: invoice.balance_cents ?? 0,
      // M5 (Mason's review MED 2): Print shows the same early-pay row and note as the emailed PDF, from the read loaded
      // with the page.
      ...(invoice.invoice_type === 'chemical_sale' && earlyPay ? (() => {
        // Part of write_off_cents: never more than the totals this print uses (Sol r4 MED, as the shared loader).
        const taken = earlyPay.takenCents <= (invoice.write_off_cents ?? 0) ? earlyPay.takenCents : 0;
        const lines = earlyPayPdfLines({ offerCents: earlyPay.offerCents, discountDate: earlyPay.discountDate, balanceCents: invoice.balance_cents ?? 0,
          takenCents: taken, takenOn: earlyPay.takenOn, blocked: earlyPay.blocked ?? null }, todayInBusinessTz());
        return { early_pay_row: lines.row, early_pay_note: lines.note, early_pay_on: taken > 0 ? earlyPay.takenOn : null };
      })() : {}),
      // A chemical sale prints M5's words only: a failed M5 read must not print an offer that ended or is blocked (Sol r4
      // MED). A field application keeps its printed-only "Discount Earned" line (#33).
      discount_earned_cents: invoice.invoice_type === 'chemical_sale' ? 0 : invoice.discount_earned_cents ?? 0,
      // M10: the activity log's dated rows; it reconciles to the stored totals above, whatever this read returns.
      activity: await loadInvoiceActivity(id!, invoice.invoice_type),
      options,
    };
  };

  // Print invoice PDF
  const handlePrint = async (options?: InvoicePrintOptions) => {
    // Ref-based guard prevents multiple concurrent executions (triple-fire from click propagation)
    if (printingRef.current) return;
    printingRef.current = true;
    await runCriticalAction({
      action: async () => {
        if (options?.one_page_per_payer && pagePayers.length > 1) {
          // Read again now, and refuse rather than print a different set than the dialog named: a payer voided or no
          // longer open to this user since the screen loaded, or a failed read (Sol MED, r2).
          const changed = new Error('The payers on this sale changed since this page loaded, or could not be checked. Reload the page and print again.');
          const payersNow = await readablePayerPages(pagePayers);
          if (payersNow.length !== pagePayers.length) throw changed;
          // M10: every payer's own saved invoice, in payer order, one file for printing (email stays per payer).
          // This invoice too: unsaved edits on screen never mix with the other payers' saved pages (Luna r2 MED).
          const pages = await Promise.all(payersNow.map((p) => loadInvoicePdfDataById(p.invoice_id).then((d) => ({ ...d, options }))));
          if (pages.some((d) => d.status === 'voided' || d.status === 'cancelled')) throw changed;
          await downloadInvoicePdfPages(pages);
        } else {
          await downloadInvoicePdf(await buildInvoicePdfData(options));
        }
        setShowPrintDialog(false);
      },
      toast,
      successMessage: 'Invoice PDF downloaded',
      setLoading: (v) => { setPrinting(v); if (!v) printingRef.current = false; },
      sentryTag: 'print_invoice_pdf',
    });
    printingRef.current = false;
  };

  // Email invoice with PDF attachment
  // resend: the address the "Email Another Copy?" dialog named; the copy goes only there.
  const handleEmailInvoice = async (resend: string | false = false) => {
    setResendTo(null);
    if (!profile) {
      toast('error', 'Cannot email invoice — profile not loaded. Please refresh.');
      return;
    }
    if (isInvoiceEmailSuppressed(invoice)) {
      toast('info', 'This $0 invoice is recorded and shown in the account summary, but is not emailed.');
      return;
    }
    // Busy from the first click: a second click during the lookup would send a second email
    // (each send carries its own idempotency key).
    if (emailingRef.current) return;
    emailingRef.current = true;
    setEmailing(true);
    try {
      await sendInvoiceEmail(resend);
    } finally {
      emailingRef.current = false;
      setEmailing(false);
    }
  };

  const sendInvoiceEmail = async (resend: string | false) => {
    if (!profile) return;
    // Read the billed customer by id: the picker list skips inactive customers and may not have
    // loaded, so a customer missing from it would read as "no email on file".
    let custEmail: string | null = null;
    let billTo: InvoiceBillTo = {};
    if (invoice.customer_id) {
      const read = await supabase
        .from('customers')
        .select(INVOICE_BILL_TO_COLUMNS)
        .eq('id', invoice.customer_id)
        .maybeSingle()
        .then((r) => r, () => null);
      if (!read || read.error || !read.data) {
        toast('error', 'Could not load the customer\'s email address, so nothing was sent. Please try again.');
        return;
      }
      custEmail = read.data.email;
      billTo = read.data;
    }
    const cust = { email: custEmail };
    if (!cust.email) {
      toast('error', 'Customer does not have an email address on file');
      return;
    }
    if (resend && cust.email.trim().toLowerCase() !== resend.trim().toLowerCase()) {
      setResendTo(null);
      toast('error', `The customer's email changed to ${cust.email} since you were asked. Nothing was sent; click Email again.`);
      return;
    }
    await runCriticalAction({
      action: async () => {
        // The server draws the PDF from the saved invoice; this copy is only what the screen would print (KI-98).
        const pdfData = await buildInvoicePdfData(undefined, billTo);

        const amountStr = ((invoice.balance_cents || 0) / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
        const html = buildEmailHtml(`
          <h2 style="margin:0 0 16px;color:#111827;font-size:18px;">Invoice ${invoice.invoice_number || ''}</h2>
          <p style="margin:0 0 8px;color:#374151;">Amount Due: <strong>${amountStr}</strong></p>
          <p style="margin:0 0 8px;color:#374151;">Invoice Date: ${invoice.invoice_date || 'N/A'}</p>
          ${invoice.due_date ? `<p style="margin:0 0 8px;color:#374151;">Due Date: ${invoice.due_date}</p>` : ''}
          <p style="margin:16px 0 0;color:#374151;">Please find your invoice attached to this email.</p>
          <p style="margin:8px 0 0;color:#6b7280;font-size:13px;">If you have questions about this invoice, please contact us.</p>
        `);

        const liveVersion = await assertInvoiceSendable(id!);
        if (!liveVersion) throw new Error('Could not read this invoice. Reload and try again.');
        // The PDF above is this page's copy: never send it under a newer version's key (Luna 9.6).
        if (liveVersion !== invoice.updated_at) throw new Error('This invoice changed since you opened it. Reload the page and email it again.');
        const version = { id: id!, updated_at: liveVersion };
        const versionKey = await invoiceEmailKey(version, cust.email!, billTo);
        if (copyKeyRef.current?.forKey !== versionKey) {
          copyKeyRef.current = { forKey: versionKey, key: `invoice-email-${id}-copy-${crypto.randomUUID()}` };
        }
        const copyKey = copyKeyRef.current.key;
        const result = await sendEmail({
          to: cust.email!,
          subject: `Invoice ${invoice.invoice_number || ''} from Crop RX Solutions`,
          html,
          email_type: 'invoice',
          customer_id: invoice.customer_id!,
          resource_type: 'invoice',
          resource_id: id,
          idempotency_key: resend ? copyKey : versionKey,
          invoice_snapshot: invoiceEmailSnapshot(pdfData),
        });

        if (!result.success) throw new Error(result.error || 'Failed to send email');
        // This version already went to this address (from either screen), so the server sent nothing:
        // ask before mailing a deliberate extra copy, which gets its own key.
        if (result.deduplicated && !resend) {
          setResendTo(cust.email!);
          return 'ask' as const;
        }
        if (resend) copyKeyRef.current = null;
        // A copy key the server already used means that copy went on an earlier try.
        if (result.deduplicated) return 'copy_already_sent' as const;
        logActivity({ event: 'invoice_emailed', description: `Invoice ${invoice.invoice_number} emailed to ${cust.email}`, performedBy: profile.id, entityType: 'invoice', entityId: id, customerId: invoice.customer_id });
        return 'sent' as const;
      },
      toast,
      onSuccess: (outcome) => {
        if (outcome === 'sent') toast('success', `Invoice emailed to ${cust.email}`);
        if (outcome === 'copy_already_sent') toast('info', `The extra copy already went to ${cust.email} on an earlier try; not sent again.`);
      },
      sentryTag: 'email_invoice',
    });
  };

  // Split-billing invoices are managed only from the Split Billing editor; keep this
  // generic page strictly read-only for them so a save can't cascade away their line
  // shares (Codex P1 #6). Paired with the hard guard in handleSave.
  const isSplitInvoice = !!(invoice as { field_app_billing_set_id?: string | null }).field_app_billing_set_id;
  const canEdit = isAdminOrRep || isOffice;
  const showVendors = invoice.invoice_type === 'chemical_sale' && !isFromScratch;
  const editable = canEdit && !isSplitInvoice && (isNew || ['draft', 'unposted'].includes(invoice.status || ''));
  // The standing discount (M4b) and sales tax (M4a) lines are the database's own: shown, never edited or removed here.
  const rowEditable = (item: LineItem) => editable && !isComputedChargeLine(item.charge_type);
  // Option A: a saved line with no order line, for a product that has an order line on this invoice, keeps its price and
  // quantity (the server refuses a change; desk MED: only this invoice's order lines count); it can still be removed.
  const frozenLine = (item: LineItem) => Boolean(item.id) && !item.order_item_id && !item.charge_type && Boolean(item.product_id)
    && items.some((line) => Boolean(line.order_item_id) && line.product_id === item.product_id);
  const storedTotalCostCents = (invoice as { total_cost_cents?: number | null }).total_cost_cents;
  // Total Cost / Margin:
  // - Split invoice (Codex r5 P2): chemical items store PER-UNIT cost, but the header
  //   total_cost_cents holds the penny-exact largest-remainder-allocated COGS — recomputing
  //   cost_cents*quantity here would mis-display it (1¢ cost split 50/50 shows 1¢+1¢ vs the
  //   authoritative 1¢+0¢). Use the header total.
  // - Protected return credits also use the stored header because their grouped fractional lines
  //   telescope to the original penny-exact COGS. Recomputing each line can differ by one cent.
  // - Otherwise mirror save_invoice DELTA-E: a machine-fee line stores its EXACT extended cost
  //   (its quantity is acres, not a multiplier), so add it as-is; product lines store a per-unit
  //   cost -> x quantity. Using x quantity for the fee line would inflate Total Cost by acres.
  const isProtectedReturnCredit = invoice.invoice_type === 'credit_memo'
    && !editable
    && items.some((item) => item.return_credit_source_item_id != null || item.return_credit_cogs_cents != null);
  const totalCostCents = isSplitInvoice
    ? Number(storedTotalCostCents ?? 0)
    : isProtectedReturnCredit && storedTotalCostCents != null
      ? Number(storedTotalCostCents)
      : items.reduce((s, i) => s + (i.is_application_fee ? i.cost_cents : i.cost_cents * i.quantity), 0);
  const displayItems = editable
    ? items
    : groupReturnCreditDisplayItems(invoice.invoice_type, items);

  // Amount due: the lines' own sum, split into products, charges, discount and tax (display only), by the same
  // charge-line rule as the lines card below.
  const breakdown = invoiceBreakdown(items, takesCharges);
  // The total Amount due shows: the saved total, as the PDF prints it; a new invoice has none yet, so its lines add up.
  const amountDueTotalCents = isNew ? breakdown.totalCents : invoice.total_amount_cents || 0;
  const marginCents = invoiceMarginCents(items, totalCostCents);
  const marginBaseCents = marginCents + totalCostCents;
  const marginPct = marginBaseCents > 0 ? (marginCents / marginBaseCents) * 100 : null;
  // Bill Split: which payer this invoice is, and the delivery it splits.
  const thisPayerIndex = billSplitPayers.findIndex((p) => p.invoice_id === id);
  const thisPayer = thisPayerIndex >= 0 ? billSplitPayers[thisPayerIndex] : undefined;
  const thisDelivery = relatedDeliveries.find((d) => d.id === invoice.delivery_id);
  const isOpeningBalance = invoice.invoice_type === 'opening_balance';
  const typeLabel = isOpeningBalance ? 'Opening balance' : ((t) => t.charAt(0).toUpperCase() + t.slice(1))((invoice.invoice_type || '').replace(/_/g, ' '));
  const shortDate = (d: Date) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const subtitle = [
    thisPayer && billSplitPayers.length > 1
      ? (payersByLine ? thisPayer.customer_name : `${thisPayer.customer_name} pays ${formatSharePct(thisPayer.split_percentage)}`)
      : customerName,
    typeLabel,
    invoice.invoice_date && shortDate(new Date(invoice.invoice_date.split('T')[0] + 'T00:00:00')),
    invoice.posted_at && `Posted ${shortDate(new Date(invoice.posted_at))}`,
  ].filter(Boolean).join(' · ');
  // The lines in three groups, each keeping its index into items (displayItems is items while editable).
  const lineRows = displayItems.map((item, idx) => ({ item, idx }));
  const workedRows = lineRows.filter(({ item }) => isComputedChargeLine(item.charge_type));
  const chargeRows = lineRows.filter(({ item }) => !isComputedChargeLine(item.charge_type) && isChargeLine(item, takesCharges));
  const productRows = lineRows.filter((row) => !workedRows.includes(row) && !chargeRows.includes(row));
  const hasTotes = displayItems.some((i) => i.tote_number);
  const priceSourcePill = (item: LineItem) => (
    item.price_source === 'quoted' ? <span className="rounded bg-green-100 px-1.5 py-0.5 text-[10px] font-medium text-green-700" title={item.quoted_price_cents != null ? `Program price: ${fmt(item.quoted_price_cents)}` : undefined}>Quoted price</span>
      : item.price_source === 'tier' ? <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[10px] font-medium text-gray-600" title="Using customer tier pricing">Tier price</span>
        : item.price_source === 'manual' ? <span className="rounded bg-blue-100 px-1.5 py-0.5 text-[10px] font-medium text-blue-700" title="Manually set price">Manual price</span>
          : null
  );
  const lineLabel = (text: string) => <span aria-hidden="true" className="text-sm text-secondary xl:hidden">{text}</span>;
  const focusRing = 'focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green';
  const fieldInput = `mt-1 w-full min-h-11 px-3 py-2 text-sm border border-gray-200 rounded-lg md:min-h-0 ${focusRing}`;
  const lineInput = `w-full min-h-11 px-2 py-1 text-sm border border-gray-200 rounded-lg md:min-h-0 xl:w-24 ${focusRing}`;
  const chargeInput = `min-w-0 min-h-11 px-2 py-1 text-sm border border-gray-200 rounded-lg md:min-h-0 ${focusRing}`;
  const removeButton = 'inline-flex h-11 w-11 flex-none items-center justify-center rounded-lg text-secondary hover:bg-red-50 hover:text-red-600 md:h-8 md:w-8';
  const relatedRow = 'flex min-h-14 items-center gap-3 rounded-lg px-3 py-3 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-crx-green';

  // Customer filtered list
  const filteredCustomers = customerSearch.length >= 1
    ? customers.filter((c) =>
        c.farm_name.toLowerCase().includes(customerSearch.toLowerCase())
      ).slice(0, 10)
    : [];

  // Ctrl+S / Cmd+S presses Save changes, only while that button is shown and can be clicked.
  useSaveShortcut(handleSave, editable && !loading && !(!isNew && id && loadFailedId === id) && !saving && !addingProduct && !postFlowBusy);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20">
        <div className="w-8 h-8 border-4 border-crx-green border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (!isNew && id && loadFailedId === id) {
    return <LoadFailedState title="This invoice could not be loaded" onRetry={() => fetchInvoice(id)} />;
  }

  return (
    <div className="space-y-4 pb-36 md:pb-0">
      {/* Header */}
      <Breadcrumbs items={[
        { label: 'Invoices', href: '/invoices' },
        ...(parentOrder ? [{ label: parentOrder.order_number, href: `/orders/${parentOrder.id}` }] : []),
        { label: isNew ? 'New invoice' : invoice.invoice_number || 'Invoice' },
      ]} />
      {!isNew && (
        <TransactionThread
          quoteId={parentQuote?.id}
          quoteNumber={parentQuote?.quote_number}
          orderId={parentOrder?.id}
          orderNumber={parentOrder?.order_number}
          deliveries={relatedDeliveries.map(d => ({ id: d.id, number: d.delivery_number }))}
          invoices={siblingInvoices.map(i => ({ id: i.id, number: i.invoice_number }))}
          currentEntity="invoice"
          currentEntityId={id}
        />
      )}
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="font-heading text-2xl font-semibold text-nav-dark md:text-3xl">
              {isNew ? 'New invoice' : invoice.invoice_number}
            </h1>
            {!isNew && isOpeningBalance && <Badge variant="violet" normalCase>Opening balance</Badge>}
            {!isNew && statusBadge(invoice.status as InvoiceStatus)}
            {!isNew && invoice.invoice_group_id && (
              <span className="text-sm text-secondary">
                {thisPayerIndex >= 0 ? `Split invoice ${thisPayerIndex + 1} of ${billSplitPayers.length}` : 'Split invoice'}
              </span>
            )}
            {!isNew && <NextDraftButton currentId={id} disabled={postFlowBusy} />}
          </div>
          {subtitle && <p className="mt-1 text-sm text-secondary">{subtitle}</p>}
        </div>
        {/* Every action keeps today's condition and handler; the bar only groups them. */}
        <InvoiceActionsBar
          save={editable ? { onClick: handleSave, loading: saving, disabled: addingProduct || postFlowBusy } : undefined}
          post={!isNew && editable && (isAdminOrRep || isOffice)
            ? { onClick: () => void openPostConfirm(), loading: postFlowBusy, dirty: hasUnsavedChanges }
            : undefined}
          // #27: reverse Transfer to Scheduling — only for an editable (draft/unposted) field invoice that came
          // from a job. Pushes the invoice back to the job.
          transfer={!isNew && editable && invoice.invoice_type === 'field_application' && invoice.job_id
            ? { onClick: () => setShowTransferToSchedulingModal(true), loading: transferringToScheduling, disabled: transferringToScheduling }
            : undefined}
          print={!isNew ? { onClick: () => setShowPrintDialog(true) } : undefined}
          // Email gate:
          //   • Chemical-sale invoices keep the existing policy — posted + admin only.
          //   • #31 field-application parity: a transferred field invoice opens HERE (it has job_id but no
          //     field_app_locations), and ChemMan emails the bill from the field-app screens for unposted invoices
          //     and by sales reps too. So for invoice_type='field_application' surface Email on any saved,
          //     non-terminal invoice (draft/unposted/posted/overdue/paid) for admin + sales rep — matching the
          //     field-app editor/list Email actions.
          email={!isNew && (
            invoice.invoice_type === 'field_application'
              ? !['voided', 'cancelled'].includes(invoice.status || '')
              : (invoice.status === 'posted' && isAdmin)
          ) ? { onClick: () => void handleEmailInvoice(), loading: emailing } : undefined}
          // U1 (#41): posted OR overdue — an overdue invoice is the one a check most often arrives for;
          // allocate_payment and apply_write_off both accept it.
          recordPayment={!isNew && (invoice.status === 'posted' || invoice.status === 'overdue') && (isAdmin || isOffice) ? {
            disabled: payingInvoice,
            onClick: () => {
              // The retry key stays across opens: an earlier attempt's outcome may be unknown.
              setPayAmount(((invoice.balance_cents || 0) / 100).toFixed(2));
              setShowPayModal(true);
            },
          } : undefined}
          writeOff={!isNew && (invoice.status === 'posted' || invoice.status === 'overdue') && isAdmin
            ? { onClick: () => setShowWriteOff(true) }
            : undefined}
          // Apply Credit (credit-memo apply, 2026-07-10): admin+sales_rep, on a posted/overdue non-credit invoice
          // that still owes — put an available same-customer credit memo against it.
          applyCredit={!isNew && invoice.invoice_type !== 'credit_memo'
            && (invoice.status === 'posted' || invoice.status === 'overdue')
            && (invoice.balance_cents || 0) > 0 && isAdminOrRep
            ? { onClick: () => void openApplyCredit() }
            : undefined}
          // #28/U16b: Unpost — reverse a posting on a field-application or chemical-sale invoice back to the
          // Unposted list. Posted/overdue only; the RPC refuses one with payments/prepay or in a closed period.
          // U16b: explicitly gated to admin/sales_rep, matching the RPC. (Void stays admin-only below.)
          unpost={!isNew && (invoice.invoice_type === 'field_application' || invoice.invoice_type === 'chemical_sale')
            && (invoice.status === 'posted' || invoice.status === 'overdue') && isAdminOrRep
            ? { onClick: () => setShowUnpostModal(true), loading: unposting, disabled: unposting }
            : undefined}
          // M14: an Overdue opening balance can be voided too (void_invoice accepts it in an open month; the prover shows it).
          voidInvoice={!isNew && (invoice.status === 'posted' || (isOpeningBalance && invoice.status === 'overdue')) && isAdmin
            ? { onClick: () => { voidIdem.resetKey(); setShowVoidModal(true); } }
            : undefined}
        />
      </div>

      <GuardrailBanner warning={creditWarning} onDismiss={dismissCreditWarning} />

      {/* §2 Watchdog — inline advisory flags for this invoice (double-bill) and its
          source job (acre/rate/REI). Auto-refreshes the source job's flags on open. */}
      {!isNew && id && (
        <WatchdogFlagBanner
          invoiceId={id}
          jobId={invoice.job_id ?? undefined}
          autoRefresh
        />
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_340px] lg:items-start xl:grid-cols-[minmax(0,1fr)_380px]">
        {/* The rail comes first, so from md to lg it sits above the details, as on the sale page. Below md the
            rail and main column are display: contents and the cards follow the phone board: Amount due, the
            lines, Who pays and Related, then Details. From lg the rail stays in view beside the lines (decisions 8 + 15
            design, Taha 2026-12-01). */}
        <div className="contents md:grid md:min-w-0 md:gap-4 md:grid-cols-2 md:items-start lg:sticky lg:top-20 lg:col-start-2 lg:row-start-1 lg:grid-cols-1 lg:self-start">
          {/* A disabled fieldset locks the discount control while Post runs; it draws nothing itself. */}
          <fieldset disabled={postFlowBusy} className="order-1 m-0 min-w-0 border-0 p-0 md:order-none">
            <InvoiceAmountDue
              breakdown={breakdown}
              totalCents={amountDueTotalCents}
              dirty={hasUnsavedChanges}
              firstLabel={invoice.invoice_type === 'field_application' ? 'Subtotal' : 'Products'}
              writtenOffCents={(invoice as { write_off_cents?: number | null }).write_off_cents || 0}
              paidCents={isNew ? null : invoice.paid_amount_cents || 0}
              prepayCents={invoice.prepay_applied_cents || 0}
              // The balance takes credit applied off an invoice and adds it back on a credit memo (20260711021000).
              creditAppliedCents={(invoice.invoice_type === 'credit_memo' ? -1 : 1) * (invoice.credit_applied_cents || 0)}
              balanceCents={invoice.balance_cents || 0}
              // Cost is admin-only (Mason, 2026-10-15).
              admin={isAdmin ? { costCents: totalCostCents, marginCents, marginPct } : null}
              // M5: shown when there is an offer or a discount taken, and always to an admin on an open chemical sale.
              earlyPay={earlyPay && (earlyPay.offerCents > 0 || earlyPay.takenCents > 0
                || (isAdmin && (invoice.status === 'posted' || invoice.status === 'overdue'))) ? earlyPay : null}
              earlyPayAction={earlyPay && isAdmin && earlyPay.takenCents === 0 && (invoice.status === 'posted' || invoice.status === 'overdue') ? (
                <EarlyPayChangeButton hasOffer={earlyPay.offerCents > 0} onClick={() => setShowEarlyPayDialog(true)} />
              ) : undefined}
              discountControl={
                // The office's discount on this sale (billing plan M4b): admin, chemical-sale draft; off on live until
                // commission ships (billingM4Enabled).
                billingM4Enabled() && isAdmin && !isNew && invoice.id && invoice.invoice_type === 'chemical_sale' && invoice.status === 'draft' ? (
                  <StandingDiscountControl
                    invoiceId={invoice.id}
                    disabled={hasUnsavedChanges}
                    onChanged={() => fetchInvoice(invoice.id as string)}
                  />
                ) : undefined
              }
            />
          </fieldset>
          {(billSplitPayers.length > 1 || parentOrder || relatedDeliveries.length > 0) && (
            <div className="order-3 grid min-w-0 gap-4 md:order-none">
              {billSplitPayers.length > 1 && (
                <InvoicePayersTable
                  rows={billSplitPayers.map((payer) => ({
                    payerName: payer.customer_name,
                    invoiceId: payer.invoice_id,
                    invoiceNumber: payer.invoice_number ?? '',
                    pct: payer.split_percentage,
                    totalCents: payer.amount_cents,
                    status: payer.invoice_id === id ? invoice.status
                      : siblingInvoices.find((s) => s.id === payer.invoice_id)?.status ?? groupStatuses[payer.invoice_id],
                    isThis: payer.invoice_id === id,
                  }))}
                  saleHref={parentOrder ? `/orders/${parentOrder.id}` : undefined}
                  saleNumber={parentOrder?.order_number}
                />
              )}
              {(parentOrder || relatedDeliveries.length > 0) && (
                <Card padding={false}>
                  <section aria-labelledby="invoice-related-title">
                    <h2 id="invoice-related-title" className="px-5 pt-5 pb-2 font-heading text-xl font-semibold text-nav-dark">Related</h2>
                    <ul className="px-2 pb-2">
                      {parentOrder && (
                        <li className="border-t border-gray-100">
                          <Link to={`/orders/${parentOrder.id}`} className={relatedRow}>
                            <ShoppingCart className="h-4 w-4 flex-none text-secondary" aria-hidden="true" />
                            <span className="min-w-0 flex-1 font-semibold text-nav-dark">Sale {parentOrder.order_number}</span>
                            {parentOrder.status && (
                              <Badge variant={statusToBadgeVariant[parentOrder.status] || 'default'}>{statusLabel(parentOrder.status)}</Badge>
                            )}
                            <ChevronRight className="h-4 w-4 flex-none text-secondary" aria-hidden="true" />
                          </Link>
                        </li>
                      )}
                      {/* Related deliveries (cross-link via shared order) */}
                      {relatedDeliveries.map((del) => (
                        <li key={del.id} className="border-t border-gray-100">
                          <Link to={`/deliveries/${del.id}`} className={relatedRow}>
                            <Truck className="h-4 w-4 flex-none text-secondary" aria-hidden="true" />
                            <span className="flex min-w-0 flex-1 flex-col">
                              <span className="font-semibold text-nav-dark">Delivery {del.delivery_number}</span>
                              <span className="text-xs text-secondary">
                                {parseLocalDate(del.scheduled_date).toLocaleDateString()} · {del.driver_name || 'Unassigned'}
                              </span>
                            </span>
                            <Badge variant={statusToBadgeVariant[del.status] || 'default'}>{statusLabel(del.status)}</Badge>
                            <ChevronRight className="h-4 w-4 flex-none text-secondary" aria-hidden="true" />
                          </Link>
                        </li>
                      ))}
                    </ul>
                  </section>
                </Card>
              )}
            </div>
          )}
        </div>

        <div className="contents md:block md:min-w-0 md:space-y-4">
      {/* Disabled fieldsets lock every input and button in the invoice details and lines while
          Post runs; they draw nothing themselves. */}
      <fieldset disabled={postFlowBusy} className="order-4 m-0 min-w-0 border-0 p-0 md:order-none">
      <Card>
        <section aria-labelledby="invoice-details-title">
          <h2 id="invoice-details-title" className="mb-4 font-heading text-xl font-semibold text-nav-dark">Details</h2>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {/* Customer — read-only on the segregated field route (Codex): a field
                 invoice's customer is job-derived and mirrored in the share ledger;
                 it can't be changed here (save_invoice also locks it server-side). */}
            <div className="relative sm:col-span-2">
              <label htmlFor="invoice-bill-to" className="text-sm font-medium text-nav-dark">Bill to</label>
              {editable && routeArea !== 'field' ? (
                <div className="relative mt-1">
                  <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                  <input
                    id="invoice-bill-to"
                    type="text"
                    placeholder="Search customers..."
                    value={customerSearch || customerName}
                    onChange={(e) => {
                      setCustomerSearch(e.target.value);
                      setCustomerName('');
                      setShowCustomerDrop(true);
                    }}
                    onFocus={() => setShowCustomerDrop(true)}
                    className={`${fieldInput} pl-9`}
                  />
                  {showCustomerDrop && filteredCustomers.length > 0 && (
                    <div className="absolute z-10 mt-1 w-full bg-white border border-gray-200 rounded-lg shadow-lg max-h-48 overflow-auto">
                      {filteredCustomers.map((c) => (
                        <button
                          key={c.id}
                          className="w-full min-h-11 text-left px-3 py-2 text-sm hover:bg-gray-50 md:min-h-0"
                          onClick={() => {
                            setInvoice((prev) => ({ ...prev, customer_id: c.id }));
                            setCustomerName(c.farm_name);
                            setCustomerSearch('');
                            setShowCustomerDrop(false);
                          }}
                        >
                          {c.farm_name}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <p className="mt-1 text-sm text-nav-dark">{customerName}</p>
              )}
              {billSplitPayers.length > 1 && (
                <p className="mt-1 text-xs text-secondary">Set by the sale&apos;s split. Change who pays on the sale.</p>
              )}
            </div>

            {/* Date */}
            <div>
              <label htmlFor="invoice-date" className="text-sm font-medium text-nav-dark">Invoice date</label>
              {editable ? (
                <input
                  id="invoice-date"
                  type="date"
                  value={invoice.invoice_date?.split('T')[0] || ''}
                  onChange={(e) => setInvoice((prev) => ({ ...prev, invoice_date: e.target.value }))}
                  max={latestInvoiceDate()}
                  className={fieldInput}
                />
              ) : (
                <p className="mt-1 text-sm">{invoice.invoice_date ? new Date(invoice.invoice_date + 'T00:00:00').toLocaleDateString() : '-'}</p>
              )}
            </div>

            {/* Payment terms — follows the field-application invoice picker. */}
            <div>
              <label htmlFor="payment-terms" className="text-sm font-medium text-nav-dark">Payment terms</label>
              {editable ? (
                <>
                  <select
                    id="payment-terms"
                    value={paymentTerms}
                    onChange={(e) => {
                      setPaymentTerms(e.target.value);
                      if (e.target.value !== 'Custom date…') setCustomDueDate('');
                    }}
                    className={fieldInput}
                  >
                    <option value="Customer default">Customer default</option>
                    <option value="Net 30">Net 30</option>
                    <option value="Net 15">Net 15</option>
                    <option value="Net 60">Net 60</option>
                    <option value="Due on receipt">Due on receipt</option>
                    {!['Customer default', 'Net 30', 'Net 15', 'Net 60', 'Due on receipt', 'Custom date…'].includes(paymentTerms) && (
                      <option value={paymentTerms}>{paymentTerms} (legacy)</option>
                    )}
                    <option value="Custom date…">Custom date…</option>
                  </select>
                  {paymentTerms === 'Custom date…' && (
                    <input
                      id="custom-due-date"
                      type="date"
                      aria-label="Custom due date"
                      value={customDueDate}
                      onChange={(e) => setCustomDueDate(e.target.value)}
                      required
                      className={`${fieldInput} mt-2`}
                    />
                  )}
                </>
              ) : (
                <p className="mt-1 text-sm">
                  {invoice.payment_terms || 'Customer default'}
                  {invoice.due_date ? ` · due ${new Date(invoice.due_date + 'T00:00:00').toLocaleDateString()}` : ''}
                </p>
              )}
            </div>

            {/* Salesperson */}
            <div>
              <label htmlFor="invoice-salesperson" className="text-sm font-medium text-nav-dark">Salesperson</label>
              {editable ? (
                <select
                  id="invoice-salesperson"
                  value={invoice.salesman_id || ''}
                  onChange={(e) => setInvoice((prev) => ({ ...prev, salesman_id: e.target.value || null }))}
                  className={fieldInput}
                >
                  <option value="">No salesperson</option>
                  {salespeople.map((s) => (
                    <option key={s.id} value={s.id}>{s.full_name}</option>
                  ))}
                </select>
              ) : (
                <p className="mt-1 text-sm">{(invoice as unknown as { salesman?: { full_name: string } }).salesman?.full_name || '-'}</p>
              )}
            </div>

            {/* PO Ref */}
            <div>
              <label htmlFor="invoice-po" className="text-sm font-medium text-nav-dark">Customer PO #</label>
              {editable ? (
                <input
                  id="invoice-po"
                  type="text"
                  value={invoice.purchase_order_ref || ''}
                  onChange={(e) => setInvoice((prev) => ({ ...prev, purchase_order_ref: e.target.value }))}
                  placeholder="Customer PO #"
                  className={fieldInput}
                />
              ) : (
                <p className="mt-1 text-sm">{invoice.purchase_order_ref || '-'}</p>
              )}
            </div>

            {/* Type — locked to a read-only label on the segregated field route
                 (Codex P2): a field invoice must not be reclassified to Chemical
                 Sales from the field-invoices area. A new misc-charge entry is
                 locked in the selector below. */}
            <div>
              <label htmlFor="invoice-type" className="text-sm font-medium text-nav-dark">Invoice type</label>
              {editable && routeArea !== 'field' ? (
                <select
                  id="invoice-type"
                  value={invoice.invoice_type || 'chemical_sale'}
                  onChange={(e) => setInvoice((prev) => ({ ...prev, invoice_type: e.target.value as InvoiceType }))}
                  disabled={isInvoiceTypeLocked}
                  className={fieldInput}
                >
                  <option value="chemical_sale">Chemical sale</option>
                  {/* field_application is NOT selectable here — this editable
                      selector only renders on the chemical route (the field route
                      is read-only), and a chemical invoice must not be reclassified
                      into the segregated field area (Codex). Field invoices are
                      created from jobs / the field-app editor, never here. */}
                  <option value="misc_charge">Misc charge</option>
                </select>
              ) : (
                <p className="mt-1 text-sm">{isOpeningBalance ? 'Opening balance (not a sale)' : typeLabel}</p>
              )}
              {isInvoiceTypeLocked && (
                <p className="mt-1 text-sm text-gray-500">Locked: orderless misc charges cannot be reclassified</p>
              )}
            </div>
            {isOpeningBalance && (
              // M14: what an opening balance is on reports (design D, Details).
              <div>
                <p className="text-sm font-medium text-nav-dark">On reports</p>
                <p className="mt-1 text-sm">Statements and aging, not sales or P&amp;L. No commission, tax or early-pay discount.</p>
              </div>
            )}

            {/* Notes */}
            <div className="sm:col-span-2">
              <label htmlFor="invoice-notes" className="text-sm font-medium text-nav-dark">Notes on the invoice</label>
              {editable ? (
                <textarea
                  id="invoice-notes"
                  value={invoice.header_notes || ''}
                  onChange={(e) => setInvoice((prev) => ({ ...prev, header_notes: e.target.value }))}
                  rows={2}
                  className={fieldInput}
                />
              ) : (
                <p className="mt-1 text-sm text-secondary">{invoice.header_notes || '-'}</p>
              )}
            </div>
          </div>
        </section>
      </Card>
      </fieldset>

      {/* What this invoice bills: products, then the charges staff add, then the lines the database works out. */}
      <fieldset disabled={postFlowBusy} className="order-2 m-0 min-w-0 border-0 p-0 md:order-none">
      <Card padding={false}>
        <section aria-labelledby="invoice-lines-title">
          <div className="px-5 pt-5 pb-3">
            <h2 id="invoice-lines-title" className="font-heading text-xl font-semibold text-nav-dark">What this invoice bills</h2>
            {thisPayer && billSplitPayers.length > 1 && (
              <p className="mt-0.5 text-sm text-secondary">
                {/* No percentage: a payer can own whole lines or a dollar share, so one number would be false (attack MED-1). */}
                This payer&apos;s part of {thisDelivery ? `delivery ${thisDelivery.delivery_number}` : 'the delivery'}
              </p>
            )}
          </div>
          {/* Split-billing invoices are managed only from the Split Billing editor (see isSplitInvoice). */}
          {isSplitInvoice && (
            <p className="mx-5 mb-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
              Read-only: this per-line split invoice is managed from the Split Billing editor.
            </p>
          )}
          {editable && isFromScratch && (
            <p className="px-5 pb-3 text-xs text-secondary">
              This invoice has no order or delivery, so it takes charges only (freight, application fee, service or other). Sell product through an order or a quick delivery.
            </p>
          )}

          {(!isFromScratch || productRows.length > 0) && (
            productRows.length === 0 ? (displayItems.length === 0 && (
              <div className="border-t border-gray-100 px-5 py-8 text-center text-secondary">
                <FileText className="w-8 h-8 mx-auto mb-2 opacity-40" />
                <p className="text-sm">No line items yet. Add products to this invoice.</p>
              </div>
            )) : (
              <table className="block w-full text-sm xl:table">
                <thead className="hidden xl:table-header-group">
                  <tr className="border-y border-gray-100 bg-gray-50 text-left text-xs text-secondary">
                    <th className="px-5 py-2 font-medium">Product</th>
                    {showVendors && <th className="px-3 py-2 font-medium">Vendor</th>}
                    <th className="px-3 py-2 font-medium">Qty</th>
                    <th className="px-3 py-2 font-medium">Unit price</th>
                    {hasTotes && <th className="px-3 py-2 font-medium">Tote #</th>}
                    <th className="px-5 py-2 text-right font-medium">Amount</th>
                  </tr>
                </thead>
                <tbody className="block xl:table-row-group">
                  {productRows.map(({ item, idx }) => {
                    const name = item.product_name || item.description;
                    // Decisions 8 + 15: the reason box shows once the price box is left (not on each keystroke) and
                    // stays while it holds text.
                    const ref = referencePrice(item);
                    const showWhy = rowEditable(item) && !item.billing_line_id && needsPriceReason(item)
                      && (item.price_draft == null || (item.price_change_reason ?? '') !== '');
                    const lineColumns = 4 + (showVendors ? 1 : 0) + (hasTotes ? 1 : 0);
                    return (
                      <Fragment key={idx}>
                      <tr className="grid grid-cols-2 gap-x-3 gap-y-3 border-t border-gray-100 px-5 py-4 sm:grid-cols-3 xl:table-row xl:p-0">
                        <td className="col-start-1 row-start-1 min-w-0 sm:col-span-2 xl:table-cell xl:px-5 xl:py-3 xl:align-top">
                          <div className="font-medium text-nav-dark">{name}</div>
                          {(item.unit_size || (!rowEditable(item) && item.price_source)) && (
                            <div className="flex flex-wrap items-center gap-1.5 text-xs text-secondary">
                              {item.unit_size && <span>{item.unit_size}</span>}
                              {!rowEditable(item) && priceSourcePill(item)}
                            </div>
                          )}
                          {/* Brand PR B-3: the delivered brands, read-only (as of the last save). */}
                          {invoiceBrandNotes(item.brand_lines, item.quantity, isBillSplitInvoice(invoice), hasRepeatedBrandTrip(displayItems, idx)).map((note, noteIndex) => (
                            <div key={`${note}-${noteIndex}`} className="text-xs text-secondary">{note}</div>
                          ))}
                        </td>
                        {showVendors && (
                          // Decisions 8 + 15: Vendor above Qty and price below xl, so a reason box sits right under its price.
                          <td className="order-first col-span-2 flex flex-col gap-1 text-secondary sm:col-span-1 xl:table-cell xl:px-3 xl:py-3 xl:align-top">
                            {lineLabel('Vendor')}
                            {/* Only a delivered order line keeps a vendor through a save (20261118110000). */}
                            {rowEditable(item) && item.order_item_id && item.quantity > 0 ? (
                              <VendorSelect
                                label={`Vendor for ${item.product_name || item.description || 'line'}`}
                                value={item.vendor}
                                vendors={vendorNames}
                                disabled={saving}
                                onChange={(vendor) => updateItem(idx, 'vendor', vendor)}
                              />
                            ) : (item.vendor || '-')}
                          </td>
                        )}
                        <td className="flex flex-col gap-1 xl:table-cell xl:px-3 xl:py-3 xl:align-top">
                          {lineLabel('Qty')}
                          {rowEditable(item) && !item.billing_line_id && !item.charge_type && !(takesCharges && !item.product_id) && !frozenLine(item) ? (
                            <input
                              type="number"
                              aria-label={`Quantity for ${name || 'line'}`}
                              value={item.quantity}
                              onChange={(e) => updateItem(idx, 'quantity', Number(e.target.value) || 0)}
                              min={0}
                              step={0.01}
                              className={lineInput}
                            />
                          ) : (
                            <span className="tabular-nums">{item.quantity}</span>
                          )}
                        </td>
                        <td className="flex flex-col gap-1 xl:table-cell xl:px-3 xl:py-3 xl:align-top">
                          {lineLabel('Unit price')}
                          {rowEditable(item) && !item.billing_line_id && !frozenLine(item) ? (
                            <PriceInput
                              label={`Unit price for ${name || 'line'}`}
                              cents={item.unit_price_cents}
                              onCents={(cents) => updateItem(idx, 'unit_price_cents', cents)}
                              draft={item.price_draft}
                              onDraft={(text) => updateItem(idx, 'price_draft', text)}
                              className={lineInput.replace('xl:w-24', 'xl:w-28')}
                              helper={item.needs_admin ? { text: 'Needs an admin', tone: 'error' }
                                : ref
                                  ? { text: `${ref.fromBooking ? 'Booked' : 'Ordered'} at ${fmt(ref.booked)}` }
                                  : null}
                            />
                          ) : (
                            <span className="tabular-nums">{formatCentsMinus(item.unit_price_cents)}</span>
                          )}
                        </td>
                        {hasTotes && (
                          <td className="order-last col-span-2 text-secondary sm:col-span-3 xl:table-cell xl:px-3 xl:py-3 xl:align-top">
                            <span className="xl:hidden">Tote # </span>{item.tote_number || '-'}
                          </td>
                        )}
                        <td className="col-start-2 row-start-1 flex items-start justify-end gap-2 sm:col-start-3 xl:table-cell xl:px-5 xl:py-3 xl:text-right xl:align-top">
                          <span data-testid="invoice-line-amount" data-kind="product" className="whitespace-nowrap font-semibold tabular-nums text-nav-dark">{formatCentsMinus(item.extended_cents)}</span>
                          {rowEditable(item) && !item.billing_line_id && (
                            <button
                              type="button"
                              onClick={() => removeItem(idx)}
                              aria-label={`Remove ${name || 'line'}`}
                              className={removeButton}
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          )}
                        </td>
                      </tr>
                      {showWhy && ref && (
                        <tr className="block xl:table-row">
                          <td colSpan={lineColumns} className="block px-5 pb-4 xl:table-cell xl:pt-0 xl:pb-3.5">
                            <div className="grid gap-1 border-l-[3px] border-gray-300 py-0.5 pl-3 md:grid-cols-[minmax(0,36rem)]">
                              <label htmlFor={`price-reason-${idx}`} className="text-sm font-medium text-nav-dark">
                                Why {fmt(item.unit_price_cents)}, not the {ref.fromBooking ? 'booked' : 'ordered'} {fmt(ref.booked)}?{' '}
                                <span aria-hidden="true" className="text-red-600">*</span>
                              </label>
                              <input
                                id={`price-reason-${idx}`}
                                type="text"
                                required
                                maxLength={200}
                                value={item.price_change_reason ?? ''}
                                placeholder="For example: damaged jugs"
                                aria-invalid={item.price_reason_error ? true : undefined}
                                aria-describedby={`price-reason-${idx}-note`}
                                onChange={(e) => updateItem(idx, 'price_change_reason', e.target.value)}
                                className={`w-full min-h-11 rounded-lg border px-3 py-2 text-base focus:outline-none focus:ring-2 md:min-h-0 md:text-sm ${item.price_reason_error
                                  ? 'border-red-500 focus:border-red-500 focus:ring-red-500/20'
                                  : 'border-gray-300 focus:border-crx-green focus:ring-crx-green/20'}`}
                              />
                              <p
                                id={`price-reason-${idx}-note`}
                                className={item.price_reason_error ? 'flex min-h-5 items-center gap-1 text-xs font-medium text-red-600' : 'min-h-5 text-xs text-secondary'}
                              >
                                {item.price_reason_error && <AlertCircle className="h-3.5 w-3.5 flex-none" aria-hidden="true" />}
                                {item.price_reason_error ? 'Add a reason to save this price.' : 'Logged with your name and both prices.'}
                              </p>
                            </div>
                          </td>
                        </tr>
                      )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            )
          )}
          {editable && !isFromScratch && (
            <div className="px-5 pt-3 pb-4">
              <Button variant="secondary" className="min-h-11 md:min-h-0" icon={<Plus className="w-4 h-4" />} showChevron={false} onClick={() => setShowProductModal(true)}>
                Add product
              </Button>
            </div>
          )}

          {(chargeRows.length > 0 || (editable && takesCharges)) && (
            <div className="border-t border-gray-100 px-5 py-4">
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-secondary">Charges</h3>
                {editable && takesCharges && (
                  <Button variant="ghost" size="sm" className="min-h-11 text-crx-green md:min-h-0" icon={<Plus className="w-4 h-4" />} showChevron={false} onClick={addChargeLine}>
                    Add charge
                  </Button>
                )}
              </div>
              {chargeRows.length === 0 ? (isFromScratch && (
                <p className="mt-2 text-sm text-secondary">No charges yet. Add a charge to this invoice.</p>
              )) : (
                <ul className="mt-2 divide-y divide-gray-100">
                  {chargeRows.map(({ item, idx }) => (
                    <li key={idx} className="py-3">
                      {rowEditable(item) ? (
                        <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)_8rem_auto] sm:items-start">
                          <select
                            aria-label="Charge type"
                            value={item.charge_type ?? ''}
                            onChange={(e) => updateItem(idx, 'charge_type', (e.target.value || null) as InvoiceChargeType | null)}
                            className={`${chargeInput} col-span-2 sm:col-span-1`}
                          >
                            {!item.charge_type && <option value="">Pick a type</option>}
                            {CHARGE_TYPE_OPTIONS.map((option) => (
                              <option key={option.value} value={option.value}>{option.label}</option>
                            ))}
                          </select>
                          <input
                            type="text"
                            aria-label="Charge description"
                            placeholder="Description"
                            value={item.description}
                            onChange={(e) => updateItem(idx, 'description', e.target.value)}
                            className={`${chargeInput} col-span-2 sm:col-span-1`}
                          />
                          {!item.billing_line_id ? (
                            <PriceInput
                              // The box holds the unit price; the line's total is on data-cents. A typed charge is quantity 1
                              // (invoice_items_charge_line_shape_chk), so its box is the amount; an older untyped line may not be.
                              testProps={{ 'data-testid': 'invoice-line-amount', 'data-kind': 'charge', 'data-cents': item.extended_cents }}
                              label={`${item.quantity === 1 ? 'Amount' : 'Unit price'} for ${item.description || 'charge'}`}
                              cents={item.unit_price_cents}
                              onCents={(cents) => updateItem(idx, 'unit_price_cents', cents)}
                              draft={item.price_draft}
                              onDraft={(text) => updateItem(idx, 'price_draft', text)}
                              className={chargeInput}
                            />
                          ) : (
                            <span data-testid="invoice-line-amount" data-kind="charge" className="tabular-nums">{formatCentsMinus(item.extended_cents)}</span>
                          )}
                          {!item.billing_line_id && (
                            <button
                              type="button"
                              onClick={() => removeItem(idx)}
                              aria-label={`Remove ${item.description || 'charge'}`}
                              className={removeButton}
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          )}
                          {item.quantity !== 1 && (
                            <p className="col-span-2 text-xs tabular-nums text-secondary sm:col-span-4">
                              {item.quantity} × {formatCentsMinus(item.unit_price_cents)} = {formatCentsMinus(item.extended_cents)}
                            </p>
                          )}
                        </div>
                      ) : (
                        <div className="flex items-start justify-between gap-3 text-sm">
                          <span className="min-w-0">
                            <span className="font-medium text-nav-dark">{chargeTypeLabel(item.charge_type) || 'Charge'}</span>
                            {item.description && <span className="ml-1.5 text-secondary">{item.description}</span>}
                          </span>
                          <span data-testid="invoice-line-amount" data-kind="charge" className="whitespace-nowrap font-semibold tabular-nums text-nav-dark">{formatCentsMinus(item.extended_cents)}</span>
                        </div>
                      )}
                      {/* Brand PR B-3: the delivered brands, read-only (as of the last save). */}
                      {invoiceBrandNotes(item.brand_lines, item.quantity, isBillSplitInvoice(invoice), hasRepeatedBrandTrip(displayItems, idx)).map((note, noteIndex) => (
                        <div key={`${note}-${noteIndex}`} className="text-xs text-secondary">{note}</div>
                      ))}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {invoice.invoice_type === 'opening_balance' && (
            // M14: the server refuses unpost and line edits for an opening balance; this says what to do instead.
            <p className="border-t border-gray-100 px-5 py-3 text-[13px] text-secondary">
              An opening balance can't be unposted or edited. Too high? Write off the extra. Too low? Add the missing part as another opening balance.{isOffice ? ' Office: ask an admin.' : ''}
            </p>
          )}

          {/* The standing discount (M4b) and sales tax (M4a) lines are the database's own: shown, never edited or removed here. */}
          {workedRows.length > 0 && (
            <section aria-labelledby="invoice-worked-out-title" className="border-t border-gray-100 px-5 py-4">
              <h3 id="invoice-worked-out-title" className="text-xs font-semibold uppercase tracking-wide text-secondary">Worked out for you</h3>
              <ul className="mt-2 divide-y divide-gray-100">
                {workedRows.map(({ item, idx }) => (
                  <li key={idx} className="flex items-start justify-between gap-3 py-3 text-sm">
                    <span className="flex min-w-0 items-start gap-2">
                      <Lock className="mt-0.5 h-4 w-4 flex-none text-secondary" aria-hidden="true" />
                      <span>
                        <span className="font-medium text-nav-dark">{item.description}</span>{' '}
                        <span className="text-secondary">
                          {item.charge_type === 'sales_tax' ? 'on products and charges after discount' : 'off products, before tax'}
                        </span>
                      </span>
                    </span>
                    <span data-testid="invoice-line-amount" data-kind="worked" className={`whitespace-nowrap font-semibold tabular-nums ${hasUnsavedChanges ? 'text-secondary' : 'text-nav-dark'}`}>{formatCentsMinus(item.extended_cents)}</span>
                  </li>
                ))}
              </ul>
              {/* The database works these out again on save; until then they are the saved ones. */}
              {hasUnsavedChanges && <p className="text-xs text-secondary">Updates when you save</p>}
            </section>
          )}

          {/* "Invoice total" only when the lines add up to Amount due's total; a voided invoice keeps its lines
              under a $0.00 total, so its line sum is "Lines total" there (attack MED-2). */}
          <div className="flex justify-between gap-3 border-t border-gray-200 px-5 py-4 text-base font-semibold text-nav-dark">
            <span>{breakdown.totalCents === amountDueTotalCents ? 'Invoice total' : 'Lines total'}</span>
            <span className="tabular-nums">{formatCentsMinus(breakdown.totalCents)}</span>
          </div>
        </section>
      </Card>
      </fieldset>

      {/* Payments on this invoice; an admin marks a check that came back from its line (M9). Admin only: whether a
          check came back is admin-read, and a rep must never see a returned check as a live payment (Sol r2 H3). */}
      {!isNew && id && isAdmin && (
        <InvoicePaymentsCard
          // Re-read when a payment, void or return changes what the invoice was paid.
          key={`${id}-${invoice.paid_amount_cents ?? 0}-${invoice.status}`}
          className="order-5 md:order-none"
          invoiceId={id}
          invoiceNumber={invoice.invoice_number || 'this invoice'}
          farmName={customerName}
          isAdmin={isAdmin}
          onChanged={() => { void fetchInvoice(id); }}
        />
      )}

      {/* Write-Offs */}
      {writeOffs.length > 0 && (
        <Card className="order-5 md:order-none">
          <h3 className="text-sm font-semibold text-nav-dark mb-3">Write-offs</h3>
          <div className="divide-y divide-gray-50">
            {writeOffs.map((wo) => (
              <div key={wo.id} className="py-2 flex items-center justify-between gap-4">
                <div className="flex-1 min-w-0">
                  {wo.kind === 'early_pay_discount' && <span className="mr-2 text-sm font-medium text-nav-dark">Early-pay discount</span>}
                  <span className="text-sm font-medium text-nav-dark">{fmt(wo.amount_cents)}</span>
                  <span className="text-xs text-secondary ml-2">{wo.reason}</span>
                  <span className="text-xs text-secondary ml-2">{new Date(wo.created_at).toLocaleDateString()}</span>
                </div>
                {wo.reversed_at ? (
                  <span className="text-xs text-amber-600 font-medium">Reversed {new Date(wo.reversed_at).toLocaleDateString()}</span>
                ) : (
                  // An early-pay discount is given back by its own rule (a void or returned check), never by hand here:
                  // reversing it alone would leave $24.74 owed that nothing retakes (Sol MED 8, Mason LOW 5).
                  isAdmin && wo.kind !== 'early_pay_discount' && (
                    <button
                      onClick={() => { setReverseWoTarget(wo); setShowReverseWoModal(true); }}
                      className="flex min-h-11 items-center gap-1 text-xs text-amber-600 hover:text-amber-700 font-medium shrink-0 md:min-h-0"
                    >
                      <RotateCcw className="w-3 h-3" />
                      Reverse
                    </button>
                  )
                )}
              </div>
            ))}
          </div>
        </Card>
      )}

      {/* Void reason */}
      {invoice.void_reason && (
        <Card className="order-5 md:order-none">
          <div className="flex items-center gap-2 text-red-600">
            <Ban className="w-4 h-4" />
            <span className="text-sm font-medium">Void reason:</span>
            <span className="text-sm">{invoice.void_reason}</span>
          </div>
        </Card>
      )}
        </div>
      </div>

      {/* Product Search Modal */}
      {/* Closing the picker cancels a pending add, so a late tier answer cannot add the product. */}
      <Modal open={showProductModal} onClose={() => { cancelPendingAddProduct(); setShowProductModal(false); clearProductSearch(); }} title="Add Product" size="large">
        <div className="space-y-4">
          <div className="relative">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              type="text"
              placeholder="Search products by name or SKU..."
              value={productSearch}
              onChange={(e) => {
                const nextQuery = e.target.value;
                productSearchRequestRef.current += 1;
                setProductSearch(nextQuery);
                setProductResults([]);
                setProductSearchLoading(nextQuery.length >= 2);
              }}
              // eslint-disable-next-line jsx-a11y/no-autofocus -- search input in just-opened picker; user expects to type immediately
              autoFocus
              className="w-full pl-9 pr-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
            />
          </div>
          {productSearchLoading ? (
            <p className="text-sm text-secondary text-center py-4">Searching Products...</p>
          ) : productResults.length > 0 ? (
            <div className="max-h-60 overflow-auto divide-y divide-gray-50">
              {productResults.map((p) => (
                <ProductSearchResultRow key={p.id} product={p} onClick={() => addProduct(p)} trailing={<><div>T1: ${(p.tier1_price || 0).toFixed(2)}</div>{isAdmin && <div>Cost: ${(p.current_cost || 0).toFixed(2)}</div>}</>} />
              ))}
            </div>
          ) : productSearch.length >= 2 ? (
            <p className="text-sm text-secondary text-center py-4">No products found</p>
          ) : (
            <p className="text-sm text-secondary text-center py-4">Type at least 2 characters to search</p>
          )}
        </div>
      </Modal>

      {/* Void Modal */}
      <Modal open={showVoidModal} onClose={() => setShowVoidModal(false)} title="Void this invoice?">
        <div className="space-y-4">
          <p className="text-sm text-secondary">
            This will void invoice <strong>{invoice.invoice_number}</strong> and reverse any balance impact.
            This action cannot be easily undone.
          </p>
          <Input
            label="Reason for voiding"
            value={voidReason}
            onChange={(e) => setVoidReason(e.target.value)}
            placeholder="e.g., Entered in error, duplicate invoice"
          />
          <div className="flex justify-end gap-3">
            <Button variant="ghost" onClick={() => setShowVoidModal(false)}>Cancel</Button>
            <Button variant="danger" onClick={handleVoid} loading={voiding}>
              Void invoice
            </Button>
          </div>
        </div>
      </Modal>

      {/* M5: admin sets or changes the early-pay discount on this invoice. */}
      {earlyPay && invoice.id && (
        <EarlyPayDiscountDialog
          key={invoice.id}
          open={showEarlyPayDialog}
          // A save on invoice A that finishes after a move to B must not close B's dialog (Sol MED 9, Mason LOW 8).
          onClose={() => { if (routeIdRef.current === invoice.id) setShowEarlyPayDialog(false); }}
          invoiceId={invoice.id}
          invoiceNumber={invoice.invoice_number ?? ''}
          customerName={customerName}
          invoiceDate={invoice.invoice_date?.split('T')[0] ?? ''}
          balanceCents={invoice.balance_cents || 0}
          baseCents={earlyPay.baseCents}
          current={{ offerCents: earlyPay.offerCents, discountDate: earlyPay.discountDate, ratePct: earlyPay.ratePct }}
          onSaved={(savedId) => { if (routeIdRef.current === savedId) void fetchInvoice(savedId); }}
        />
      )}

      {/* Payment Modal */}
      <Modal
        open={showPayModal && !duplicatePayment}
        onClose={closePayModal}
        title="Record Payment"
      >
        <div className="space-y-4">
          <Input
            label="Amount ($)"
            type="number"
            value={payAmount}
            disabled={payingInvoice}
            onChange={(e) => { setPayAmount(e.target.value); setEarlyPayPriorAmount(null); setPayAllocationCents(null); }}
            min={0}
            step={0.01}
          />
          {/* M5: the early-pay offer, judged by today (this form records today's payments). */}
          {earlyPay && invoice.invoice_type && (() => {
            const typed = parseDollarsToCents(payAmount);
            const allocated = payAllocationCents ?? Math.min(typed ?? 0, invoice.balance_cents || 0);
            const line = earlyPayLine({
              invoiceType: invoice.invoice_type, balanceCents: invoice.balance_cents || 0, offerCents: earlyPay.takenCents > 0 ? 0 : earlyPay.offerCents,
              discountDate: earlyPay.discountDate, paymentDate: todayInBusinessTz(), blocked: earlyPay.blocked ?? null,
              allocatedCents: allocated, unallocatedCents: Number.MAX_SAFE_INTEGER,
            });
            return (
              <>
              <EarlyPayLine id="invoice-pay-early-pay" state={line} invoiceNumber={invoice.invoice_number ?? ''} disabled={payingInvoice} showPrepay={false}
                onFill={(cents) => {
                  setEarlyPayPriorAmount(payAmount);
                  if ((typed ?? 0) > cents) setPayAllocationCents(cents);
                  else { setPayAllocationCents(null); setPayAmount(centsToDollarInput(cents)); }
                }}
                onUndo={earlyPayPriorAmount === null ? undefined : () => { setPayAmount(earlyPayPriorAmount); setEarlyPayPriorAmount(null); setPayAllocationCents(null); }} />
              {payAllocationCents !== null && (typed ?? 0) > payAllocationCents && (
                <p className="text-sm text-secondary">{fmt((typed ?? 0) - payAllocationCents)} of this payment goes to prepay.</p>
              )}
              </>
            );
          })()}
          <div>
            <label className="text-sm font-medium text-nav-dark">Payment Method</label>
            <select
              value={payMethod}
              disabled={payingInvoice}
              onChange={(e) => setPayMethod(e.target.value)}
              className="mt-1 w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
            >
              <option value="check">Check</option>
              <option value="cash">Cash</option>
              <option value="wire">Wire Transfer</option>
              <option value="ach">ACH</option>
              <option value="credit_card">Credit Card</option>
            </select>
          </div>
          <Input label="Reference # (optional)" value={payRef} disabled={payingInvoice} onChange={(e) => setPayRef(e.target.value)} />
          <Input label="Notes (optional)" value={payNotes} disabled={payingInvoice} onChange={(e) => setPayNotes(e.target.value)} />
          {payRetryRefused && (
            <p role="alert" className="text-sm text-red-600">{PAYMENT_RETRY_REFUSED_MESSAGE}</p>
          )}
          <div className="flex justify-end gap-3">
            <Button variant="ghost" onClick={closePayModal}>Cancel</Button>
            <Button onClick={handlePayment} loading={payingInvoice}>Record Payment</Button>
          </div>
        </div>
      </Modal>

      {/* Apply Credit Memo Modal (credit-memo apply, 2026-07-10) */}
      <Modal
        open={showApplyCreditModal}
        onClose={() => { if (!applyingCredit) setShowApplyCreditModal(false); }}
        title="Apply a credit memo?"
        closeDisabled={applyingCredit}
      >
        <div className="space-y-4">
          <div>
            <label className="text-sm font-medium text-nav-dark">Credit Memo</label>
            <select
              aria-label="Credit Memo"
              value={selectedCreditId}
              disabled={applyingCredit || Boolean(unresolvedApplyCreditIntent)}
              onChange={(e) => {
                const c = availableCredits.find((x) => x.id === e.target.value);
                setSelectedCreditId(e.target.value);
                if (c) setApplyCreditAmount((Math.min(-c.balance_cents, invoice?.balance_cents || 0) / 100).toFixed(2));
              }}
              className="mt-1 w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
            >
              {availableCredits.map((c) => (
                <option key={c.id} value={c.id}>{c.invoice_number} — {fmt(-c.balance_cents)} available</option>
              ))}
            </select>
          </div>
          <Input
            label="Amount to apply ($)"
            type="number"
            value={applyCreditAmount}
            onChange={(e) => setApplyCreditAmount(e.target.value)}
            min={0}
            step={0.01}
            disabled={applyingCredit || Boolean(unresolvedApplyCreditIntent)}
          />
          {unresolvedApplyCreditIntent && (
            <p className="text-xs text-amber-700">
              The previous response was not confirmed. Retry this exact memo and amount so the server can replay the original result safely.
            </p>
          )}
          <p className="text-xs text-gray-500">
            This invoice owes {fmt(invoice?.balance_cents || 0)}. Applying a credit lowers the balance — it doesn&apos;t move money.
          </p>
          <div className="flex justify-end gap-3">
            <Button variant="ghost" onClick={() => setShowApplyCreditModal(false)} disabled={applyingCredit}>Cancel</Button>
            <Button onClick={handleApplyCredit} loading={applyingCredit} disabled={!selectedCreditId}>Apply Credit</Button>
          </div>
        </div>
      </Modal>

      {/* Reverse Write-Off Modal (admin only) */}
      <Modal open={showReverseWoModal} onClose={() => { setShowReverseWoModal(false); setReverseWoReason(''); }} title="Reverse Write-Off">
        <div className="space-y-4">
          <p className="text-sm text-secondary">
            This will reverse the write-off of <strong>{reverseWoTarget ? fmt(reverseWoTarget.amount_cents) : ''}</strong> and restore that amount to the invoice balance.
          </p>
          <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg">
            <p className="text-sm text-amber-800">
              The customer will owe this amount again after reversal. This action is logged to the financial audit trail.
            </p>
          </div>
          <div>
            <label className="block text-sm font-medium text-nav-dark mb-1">Reason <span className="text-red-500">*</span></label>
            <textarea
              value={reverseWoReason}
              onChange={(e) => setReverseWoReason(e.target.value)}
              placeholder="Explain why this write-off is being reversed..."
              rows={3}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-crx-green"
            />
          </div>
          <div className="flex justify-end gap-3">
            <Button variant="ghost" onClick={() => { setShowReverseWoModal(false); setReverseWoReason(''); }}>Cancel</Button>
            <Button variant="danger" onClick={handleReverseWriteOff} loading={reversingWo} disabled={!reverseWoReason.trim()}>
              Reverse Write-Off
            </Button>
          </div>
        </div>
      </Modal>

      {/* Write-Off Modal */}
      <WriteOffModal
        open={showWriteOff}
        onClose={() => setShowWriteOff(false)}
        invoiceId={id || ''}
        invoiceNumber={invoice.invoice_number || ''}
        balanceCents={invoice.balance_cents || 0}
        onSuccess={() => fetchInvoice(id!)}
      />

      {/* Print Dialog */}
      <InvoicePrintDialog
        // Remounted on every open, so its defaults (payer shares ticked) come back after an untick and close.
        key={`${invoice.id}:${billSplitPayers.length > 1 ? 'bill-split' : 'plain'}:${showPrintDialog ? 'open' : 'closed'}`}
        sharesOnByDefault={billSplitPayers.length > 1}
        open={showPrintDialog}
        onClose={() => setShowPrintDialog(false)}
        invoiceNumbers={invoice.invoice_number ? [invoice.invoice_number] : []}
        invoiceType={invoice.invoice_type || 'chemical_sale'}
        hasShares={shares.length > 1 || billSplitPayers.length > 1}
        payerPages={pagePayers}
        onPrint={handlePrint}
        loading={printing}
      />

      <UnsavedChangesModal
        open={unsavedBlocker.state === 'blocked'}
        onStay={() => unsavedBlocker.reset?.()}
        onLeave={() => unsavedBlocker.proceed?.()}
      />

      {/* Already emailed: an extra copy only on a deliberate yes */}
      <ConfirmModal
        open={resendTo != null}
        onClose={() => setResendTo(null)}
        onConfirm={() => handleEmailInvoice(resendTo ?? false)}
        title="Email Another Copy?"
        message={`This invoice was already emailed to ${resendTo ?? ''} and has not changed since. Send another copy?`}
        confirmLabel="Send Another Copy"
        variant="info"
        icon={Mail}
        loading={emailing}
      />

      {/* Post Invoice Confirm */}
      <ConfirmModal
        open={showPostConfirm}
        onClose={() => setShowPostConfirm(false)}
        onConfirm={() => { setShowPostConfirm(false); handlePost(); }}
        title="Post this invoice?"
        message={rupPostWarning || brandPostWarning
          ? `${[rupPostWarning, brandPostWarning].filter(Boolean).join(' ')} Post this invoice anyway? This will lock amounts and start AR aging.`
          : 'Post this invoice? This will lock amounts and start AR aging.'}
        confirmLabel={rupPostWarning || brandPostWarning ? 'Post anyway' : 'Post Invoice'}
        variant={rupPostWarning || brandPostWarning ? 'danger' : 'warning'}
        icon={AlertTriangle}
        loading={posting}
      />

      {/* #27: reverse Transfer to Scheduling confirm */}
      <ConfirmModal
        open={showTransferToSchedulingModal}
        onClose={() => setShowTransferToSchedulingModal(false)}
        onConfirm={handleTransferToScheduling}
        title="Transfer this invoice to scheduling?"
        message="Return this invoice to its source job? This cancels the invoice (its line items and customer shares are removed) and returns the job to Completed so it can be re-invoiced or cancelled. Only works on an unposted invoice."
        confirmLabel="Transfer to Scheduling"
        variant="info"
        icon={RotateCcw}
        loading={transferringToScheduling}
      />

      {/* #28/U16b: Unpost confirm — reverse a posting back to the Unposted list. */}
      <ConfirmModal
        open={showUnpostModal}
        onClose={() => setShowUnpostModal(false)}
        onConfirm={handleUnpost}
        title={invoice.invoice_group_id ? 'Unpost Invoice Group' : 'Unpost Invoice'}
        message={
          (invoice.invoice_group_id
            ? 'Return every posted invoice in this split group to the Unposted list? '
            : 'Return this invoice to the Unposted list? ') +
          'This reverses the posting so it becomes editable again and updates the affected month-end batch totals. An invoice with payments or prepay applied, or one in a closed accounting period, cannot be unposted.'
        }
        confirmLabel={invoice.invoice_group_id ? 'Unpost Group' : 'Unpost Invoice'}
        variant="warning"
        icon={RotateCcw}
        loading={unposting}
      />

      <ConfirmModal
        open={duplicatePayment !== null}
        onClose={() => { payAttemptRef.current += 1; setDuplicatePayment(null); }}
        onConfirm={() => recordAnyway.confirm(() => {
          const refusal = duplicatePayment?.outcome.refusal;
          if (!duplicatePayment || !refusal) return;
          setPayingInvoice(true);
          void recordPayment(duplicatePayment.payment, payAttemptRef.current, { token: refusal.token, paymentDate: duplicatePayment.paymentDate });
        })}
        title="Possible Duplicate Payment"
        message={duplicatePayment ? duplicateCheckMessage(duplicatePayment.outcome, duplicatePayment.payment.reference) : ''}
        confirmLabel={recordAnyway.label}
        variant="warning"
        loading={payingInvoice}
      />
    </div>
  );
}
