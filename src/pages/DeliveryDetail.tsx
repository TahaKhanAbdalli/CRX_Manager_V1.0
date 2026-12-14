import { useEffect, useRef, useState, useCallback, useLayoutEffect, useMemo, type ComponentProps } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  Phone, MapPin, CheckCircle2, Package, Download, WifiOff,
  Minus, Plus, Pencil, Ban, Camera, UserPlus, AlertTriangle, RefreshCw,
  PlayCircle, Lock, Zap, FileText, Mail, RotateCcw, MessageSquarePlus, Wrench, Undo2, ChevronRight,
} from 'lucide-react';
import Card from '../components/ui/Card';
import PhoneHeader from '../components/ui/PhoneHeader';
import SectionCard from '../components/ui/SectionCard';
import { LoadFailedState } from '../components/ui/EmptyState';
import HelpTip from '../components/ui/HelpTip';
import Button from '../components/ui/Button';
import Badge, { statusToBadgeVariant } from '../components/ui/Badge';
import Input from '../components/ui/Input';
import Modal from '../components/ui/Modal';
import ConfirmModal from '../components/ui/ConfirmModal';
import CompletionProofFields, { ProofOption } from '../components/deliveries/CompletionProofFields';
import { ISSUE_TYPE_LABELS } from '../lib/deliveryIssueTypes';
import { useLoadBoundSignature } from '../hooks/useLoadBoundSignature';
import { useToast } from '../components/ui/Toast';
import { isWholeItemUnit, wholeItemMessage } from '../lib/units';
import { useAuth } from '../contexts/AuthContext';
import { supabase, supabaseUntyped, assertRpcResult, sanitizeError, checkMutationResult } from '../lib/db';
import { useIdempotencyKey } from '../hooks/useIdempotencyKey';
import { useLatestRef } from '../hooks/useLatestRef';
import { digestIntentPayload, fingerprintIntentPayload, getIdempotencyBindingRejection } from '../lib/idempotency';
import Breadcrumbs from '../components/ui/Breadcrumbs';
import SectionJumpBar from '../components/ui/SectionJumpBar';
import { downloadDeliveryPdf } from '../lib/deliveryPdf';
import { loadDeliveryBrandInfo } from '../lib/deliveryBrandPaper';
import { receiptBrandNotes } from '../../supabase/functions/_shared/brandNotes.ts';
import { logActivity } from '../lib/activityLogger';
import { sumNeedByProduct } from '../lib/inventoryShortage';
import { sendEmail, EmailUnconfirmedError } from '../lib/emailService';
import { buildDeliveryReceiptHtml } from '../lib/deliveryReceiptEmail';
import { assertManualTripCurrent, manualReceiptSigner, readManualConfirmation } from '../lib/manualDeliveryConfirmation';
import { RECEIPT_COMPLETED_BY_EARLIER_ATTEMPT_MESSAGE, RECEIPT_NO_EMAIL_ON_FILE_MESSAGE } from '../lib/deliveryCompletionEmail';
import { buildLinesSeen, countTicketPhotosForLoad, fetchReceiptRecipient, LINES_CHANGED_ON_SERVER_MESSAGE, linesChangedOnServer, staleProofPhotoMessage, INVALID_SIGNATURE_MESSAGE, isLoadProofRefusal, isNetworkFailure, keptQuantity, LINES_LOADING_MESSAGE, type LineSeen, loadProofProblem, NOTHING_DELIVERED_MESSAGE, sameLinesSeen, SIGNATURE_LOAD_CHANGED_MESSAGE, isSignatureDataUrl, isSignatureImageMissing, evidencePhotoForLoad, reconcileFailedCompletion, signatureDigest, signatureImagePathFor, storedNoProofReason, uploadSignatureImage } from '../lib/deliveryEvidence';
import { notifySavedDeliveryCompletion } from '../lib/notificationTriggers';
import { checkRUPCompliance } from '../lib/rupCompliance';
import StartDeliveryModal from '../components/deliveries/StartDeliveryModal';
import FixDeliveryModal from '../components/deliveries/FixDeliveryModal';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { hasSignal, NO_SIGNAL_MESSAGE } from '../lib/connectivity';
import { countOrdinaryPhotos, hasPaperTicketPhoto, MAX_ORDINARY_DELIVERY_PHOTOS, MAX_PAPER_TICKET_PHOTOS, PAPER_TICKET_PHOTO_CAPTION, isValidPaperDeliveredOn, paperDeliveredAt, completedAtForKey, isValidNoProofReason, NO_PROOF_REASON_MAX_CHARS, NO_PROOF_REASON_MIN_CHARS, NO_PROOF_SIGNER, noProofReasonLength } from '../lib/paperTicket';
import type { Json } from '../types/supabase';
import { compressImage } from '../lib/imageCompression';
import { parseLocalDate, todayInBusinessTz } from '../lib/dateUtils';
import { formatCentsMinus } from '../lib/money';
import { invoiceStatusBadge } from '../lib/statusLabel';
import { Sentry } from '../lib/sentry';
import { fetchDeliveryFarm } from '../lib/driverFarms';
import {
  RECEIPT_SENDING_NOW_MESSAGE, closeDeliveryReceipt, isReceiptChanged, isReceiptSendingNow, receiptCloseScope,
  receiptMayAlreadyBeSent, readQueuedReceipt, queuedMeanwhileWarning, type ReceiptCloseResult,
} from '../lib/receiptsToCheck';
import { fetchAllRows, fetchAllRowsForIds } from '../lib/pagedRead';
import { activeInvoiceCountsTowardBilling, activeInvoiceCoversDelivery, fetchDeliveryBillingRemainders, fetchOrderBillingRemainder, unbilledRemainderLabel, type DeliveryBillingRemainder } from '../lib/deliveryInvoiceCoverage';
import { fetchSplitBillingOrderIds, SPLIT_BILLING_BLOCK_REASON } from '../lib/deliverySplitBilling';
import { ProductOptionDetails, productOptionLabel, type ProductOptionPresentationModel } from '../components/products/ProductOptionPresentation';
import { addDeliveryEditItem, removeDeliveryEditItem, type AvailableDeliveryEditItem, type DeliveryEditItem } from '../lib/deliveryEditItems';
import QuickTaskModal from '../components/team/QuickTaskModal';
import RelatedNotes from '../components/team/RelatedNotes';
import TransactionThread from '../components/ui/TransactionThread';
import PrivatePhoto, { PrivatePhotoButton } from '../components/ui/PrivatePhoto';
import { deliveryPhotoPath } from '../lib/privatePhotos';
import { billSplitCompletion, billSplitFailedMessage, createdInvoicesMessage } from '../lib/billSplitCompletion';
import { ORDER_ITEM_COLUMNS } from '../lib/costFields';
import { toSentryError } from '../lib/sentryError';
import { useUnsavedChanges } from '../hooks/useUnsavedChanges';
import { useDeliveryBrands } from '../components/deliveries/useDeliveryBrands';
import { DeliveryBrandsPanel } from '../components/deliveries/DeliveryBrandPicker';
import CorrectBrandsModal from '../components/deliveries/CorrectBrandsModal';
import { brandWarnings } from '../lib/deliveryBrands';
import { deliveryLineFigures, fetchOtherOpenByOrderLine } from '../lib/deliveryLineRemaining';
import type {
  Delivery, DeliveryItem, DeliveryPhoto, DeliveryRemainder,
  Customer, CustomerAddress, Profile, OrderItem, DeliveryIssueType, DeliveryCompletionEvidence, ReceiptRecipient,
  LinkedEntityType,
} from '../types';

const PRIORITY_LABELS: Record<string, string> = {
  low: 'Low',
  normal: 'Normal',
  high: 'High',
  urgent: 'Urgent',
};

type BadgeVariant = 'default' | 'success' | 'warning' | 'error' | 'info' | 'draft' | 'sent' | 'accepted' | 'declined' | 'expired';
const PRIORITY_BADGE: Record<string, BadgeVariant> = {
  low: 'default',
  normal: 'info',
  high: 'warning',
  urgent: 'error',
};

const PARTIAL_DELIVERY_HELP = 'Enter the quantities you delivered. After completion, an admin or sales rep can select Create Follow-up Delivery under Remaining Items to schedule the rest.';

interface CreateDeliveryInvoiceResult {
  success: boolean;
  delivery_id: string;
  invoice_id: string;
  invoice_number: string;
  /** Every payer's invoice on a Bill Split delivery. */
  invoice_numbers?: string[] | null;
  total_cents: number;
}


export default function DeliveryDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { role, profile } = useAuth();
  const { toast } = useToast();
  const editIdem = useIdempotencyKey('edit_delivery', profile?.id || '');
  // Only the latest attempt keeps its retry key: going back to an older edit applies it again instead of
  // replaying a result that a later edit may have replaced.
  const lastEditScopeRef = useRef<string | null>(null);
  // An Unassigned save with no confirmed reply may have cleared the driver (Sol r7 HIGH 4, #2364).
  const clearUnconfirmedRef = useRef(false);
  const cancelIdem = useIdempotencyKey('cancel_delivery', profile?.id || '');
  // F1: create_followup_delivery is the ONLY retained key on this page, and it is
  // scoped by the route id. Its payload is exactly (p_original_delivery_id,
  // p_performed_by, p_idempotency_key) — nothing a retry can vary — so the route id
  // fully binds the request. The scope is required because this component does NOT
  // remount when the route id changes (App.tsx renders it without a key, effects are
  // keyed on [id]) and the success path below navigates straight to a DIFFERENT
  // delivery; unscoped, a retained key could replay delivery A's receipt against
  // delivery B.
  const followupIdem = useIdempotencyKey('create_followup_delivery', profile?.id || '', id ?? '');
  const confirmIdem = useIdempotencyKey('confirm_delivery', profile?.id || '');
  const completeIdem = useIdempotencyKey('complete_delivery', profile?.id || '');
  const completionNoticeIdem = useIdempotencyKey('notify_saved_delivery_completion', profile?.id || '');
  // Retry key -> the p_completed_at its first send carried (see completedAtForKey).
  const sentCompletedAt = useRef(new Map<string, string | undefined>());
  const voidIdem = useIdempotencyKey('void_delivery', profile?.id || '');
  const reassignIdem = useIdempotencyKey('reassign_delivery', profile?.id || '');
  const createInvoiceIdem = useIdempotencyKey('create_invoice_for_unbilled_delivery', profile?.id || '');
  const receiptCloseIdem = useIdempotencyKey('close_delivery_receipt', profile?.id || '');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const paperTicketInputRef = useRef<HTMLInputElement>(null);

  const [delivery, setDelivery] = useState<Delivery | null>(null);
  const [items, setItems] = useState<DeliveryItem[]>([]);
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [address, setAddress] = useState<CustomerAddress | null>(null);
  const [driver, setDriver] = useState<Profile | null>(null);
  const [photos, setPhotos] = useState<DeliveryPhoto[]>([]);
  const [remainders, setRemainders] = useState<DeliveryRemainder[]>([]);
  const [loading, setLoading] = useState(true);
  // The delivery whose last load failed. The page then shows "could not be loaded"
  // in place of a delivery with no lines (whose Edit could save over the real ones)
  // or "Delivery not found" (To-Do 10.5).
  const [loadFailedId, setLoadFailedId] = useState<string | null>(null);
  const [rupWarnings, setRupWarnings] = useState<string[]>([]);
  const [inventoryWarnings, setInventoryWarnings] = useState<string[]>([]);

  // Signature signed URL (generated on demand for privacy)
  const [signedSignatureUrl, setSignedSignatureUrl] = useState<string | null>(null);
  // The signed URL could not be made: only then (or when the image fails to load) say it cannot be shown.
  const [signatureUrlFailed, setSignatureUrlFailed] = useState(false);
  const signatureRouteIdRef = useRef(id);
  // Every photo-list read and local add takes a number; only the newest read may replace the list,
  // so a slow older read can never drop a photo added (or keep one removed) after it started.
  const photoSeqRef = useRef(0);

  // This route reuses the same component instance. Retire the previous delivery's
  // private signature before paint, and make every async URL response prove it
  // still belongs to the active route before publishing it.
  useLayoutEffect(() => {
    signatureRouteIdRef.current = id;
    setSignedSignatureUrl(null);
    setSignatureUrlFailed(false);
    return () => { signatureRouteIdRef.current = undefined; };
  }, [id]);

  // Driver completion state
  const [signedBy, setSignedBy] = useState('');
  const [signatureDataUrl, setSignatureDataUrl] = useState<string | null>(null);
  // Goal 5 paper fallback: a photo of the signed paper ticket replaces the on-screen signature.
  const [usePaperTicket, setUsePaperTicket] = useState(false);
  const [paperDeliveredOn, setPaperDeliveredOn] = useState(todayInBusinessTz());
  // Admin-only "Record without proof" (office layout): a written reason replaces the customer's proof.
  const [useNoProof, setUseNoProof] = useState(false);
  const [noProofReason, setNoProofReason] = useState('');
  const [completing, setCompleting] = useState(false);
  // Claimed synchronously at the start of a completion, so a second tap never starts a second attempt.
  const completeClaimRef = useRef(false);
  const [sendingEmail, setSendingEmail] = useState(false);
  const [resendCopyCheck, setResendCopyCheck] = useState<ReceiptCloseResult | null>(null);
  // An "already sent" answer belongs to the delivery it was asked for; a new route never reuses it (Luna LOW).
  useEffect(() => { setResendCopyCheck(null); }, [id]);
  const [quickTaskOpen, setQuickTaskOpen] = useState(false);
  const [deliveryQtys, setDeliveryQtys] = useState<Record<string, number>>({});
  const [driverIssueType, setDriverIssueType] = useState<DeliveryIssueType>('none');
  const [driverIssueNotes, setDriverIssueNotes] = useState('');
  const [autoInvoiceId, setAutoInvoiceId] = useState<string | null>(null);
  const [emailOnComplete, setEmailOnComplete] = useState(true);
  // The receipt address when the customer row is hidden from this user (an assigned driver; see fetchReceiptRecipient).
  const [receiptRecipient, setReceiptRecipient] = useState<ReceiptRecipient | null>(null);
  const isOnline = useOnlineStatus();

  // Edit mode state
  const [editing, setEditing] = useState(false);
  const [editDriver, setEditDriver] = useState('');
  const [editDriverAtOpen, setEditDriverAtOpen] = useState('');
  const [editDate, setEditDate] = useState('');
  const [editTime, setEditTime] = useState('');
  const [editWindowStart, setEditWindowStart] = useState('');
  const [editWindowEnd, setEditWindowEnd] = useState('');
  const [editAddress, setEditAddress] = useState('');
  const [editPriority, setEditPriority] = useState('normal');
  const [editNotes, setEditNotes] = useState('');
  const [editItems, setEditItems] = useState<Array<DeliveryEditItem<ProductOptionPresentationModel>>>([]);
  // Order items available to add (not already on delivery)
  const [availableOrderItems, setAvailableOrderItems] = useState<Array<AvailableDeliveryEditItem<ProductOptionPresentationModel>>>([]);
  const [addresses, setAddresses] = useState<CustomerAddress[]>([]);
  const [drivers, setDrivers] = useState<Profile[]>([]);
  const [savingEdit, setSavingEdit] = useState(false);

  // Cancel modal state
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelling, setCancelling] = useState(false);

  // Void modal state (admin only, completed deliveries)
  const [voidOpen, setVoidOpen] = useState(false);
  const [voidReason, setVoidReason] = useState('');
  const [voiding, setVoiding] = useState(false);

  // Reassign state
  const [reassigning, setReassigning] = useState(false);
  const [reassignConfirmOpen, setReassignConfirmOpen] = useState(false);

  // Complete delivery confirm state
  const [completeConfirmOpen, setCompleteConfirmOpen] = useState(false);

  // A follow-up delivery reuses this page. Before paint, drop everything the previous
  // delivery's completion could use: its items and quantities, signer, signature, issue,
  // paper mode, photos and an open confirm box. Until the new delivery's items load,
  // completion has nothing to submit (fails closed).
  useLayoutEffect(() => {
    // Hide the previous delivery entirely (spinner) until this route's record loads, so no
    // action (complete, cancel, void...) can be taken while the old details are on screen.
    setDelivery(null);
    setLoading(true);
    setItems([]);
    setDeliveryQtys({});
    setSignedBy('');
    setSignatureDataUrl(null);
    setDriverIssueType('none');
    setDriverIssueNotes('');
    setCompleteConfirmOpen(false);
    setUsePaperTicket(false);
    setUseNoProof(false);
    setNoProofReason('');
    setPaperDeliveredOn(todayInBusinessTz());
    setPhotos([]);
  }, [id]);

  // Completion may only use a delivery and item set that belong to the route on screen.
  const completionStateMatchesRoute = () =>
    !!delivery && delivery.id === id && items.length > 0 && items.every((item) => item.delivery_id === id);

  // Office re-bill state for a completed delivery with no active covering invoice.
  const [createInvoiceConfirmOpen, setCreateInvoiceConfirmOpen] = useState(false);
  // A4: what the confirmation showed, frozen when it opened, for the delivery it opened on; the server refuses a
  // different scope, amount or quantity (UNBILLED_SCOPE_CHANGED).
  const [confirmIntent, setConfirmIntent] = useState<ConfirmIntent>(NO_CONFIRM_INTENT);
  const [creatingInvoice, setCreatingInvoice] = useState(false);

  // Photo upload state
  const [uploadingPhoto, setUploadingPhoto] = useState(false);

  // Followup state
  const [creatingFollowup, setCreatingFollowup] = useState(false);

  // Start delivery state
  const [startModalOpen, setStartModalOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);

  // Order context for items display
  const [orderItemContext, setOrderItemContext] = useState<Record<string, { ordered: number; delivered: number; remaining: number; otherOpen: number }>>({});

  // Parent order for cross-link
  const [parentOrder, setParentOrder] = useState<{ id: string; order_number: string } | null>(null);

  // Related invoices (cross-link via shared order)
  const [relatedInvoices, setRelatedInvoices] = useState<RelatedInvoice[]>([]);
  // False until this delivery's invoice reads return: the card says Loading, never "No invoice yet".
  const [invoicesLoaded, setInvoicesLoaded] = useState(false);
  // A4: delivered units no active invoice bills yet, when an invoice covers this delivery only in part.
  const [billingRemainder, setBillingRemainder] = useState<DeliveryBillingRemainder | null>(null);
  // The remainder read failed: the page must not look fully billed.
  const [remainderUnknown, setRemainderUnknown] = useState(false);

  // H5: true when the server's ORDER_NEEDS_SPLIT_BILLING guard would refuse a
  // single backfilled invoice for this delivery's order. Defaults to false and
  // stays false on a read failure — see the fail-open note in
  // fetchSplitBillingOrderIds.
  const [orderNeedsSplitBilling, setOrderNeedsSplitBilling] = useState(false);

  // The reason this delivery was billed outside CRX (delivery_external_billings,
  // admin/sales-rep readable), or null. The server refuses to invoice such a delivery; on a
  // read failure this stays null and that refusal still applies.
  const [billedOutsideCrxReason, setBilledOutsideCrxReason] = useState<string | null>(null);

  // Sibling deliveries + quote context for transaction thread
  const [siblingDeliveries, setSiblingDeliveries] = useState<{ id: string; delivery_number: string }[]>([]);
  const [parentQuote, setParentQuote] = useState<{ id: string; quote_number: string } | null>(null);
  // Load call order, so only the newest fetchDelivery for this route may publish.
  const fetchSeqRef = useRef(0);
  // Edit stays locked until the reload started after a save (or a doubtful clear) has fully loaded,
  // so Edit never opens on the delivery as it was before that save (Sol #2364 r9).
  const [editRefreshSeq, setEditRefreshSeq] = useState(0);
  const [loadedSeq, setLoadedSeq] = useState(0);
  const editLocked = editRefreshSeq > loadedSeq;

  // The order context, invoices and remainders belong to the delivery they were read for:
  // drop them on a route change so none shows under the next delivery while it loads.
  useLayoutEffect(() => {
    setRemainders([]);
    setParentOrder(null);
    setRelatedInvoices([]);
    setInvoicesLoaded(false);
    setBillingRemainder(null);
    setCreateInvoiceConfirmOpen(false);
    setConfirmIntent(NO_CONFIRM_INTENT);
    setSiblingDeliveries([]);
    setParentQuote(null);
  }, [id]);

  const isDriver = role === 'driver';
  // The load shape is fixed at first render: a role refresh must not reload and reset entered quantities (Sol #2165 r4).
  const [loadAsDriver] = useState(isDriver);
  const isAdmin = role === 'admin';
  const isAdminOrRep = role === 'admin' || role === 'sales_rep';
  // Billing staff (admin or office, M8) read every invoice, so they see what is left to bill and Bill the rest.
  const canBill = isAdmin || role === 'office';
  const canEdit = isAdminOrRep && delivery?.status !== 'completed' && delivery?.status !== 'cancelled';
  // Only scheduled and in-progress deliveries cancel; a completed one is voided (admin-only).
  const canCancel = isAdminOrRep && (delivery?.status === 'scheduled' || delivery?.status === 'in_progress');
  const canVoid = isAdmin && delivery?.status === 'completed';
  const [fixOpen, setFixOpen] = useState(false);
  const isAssignedDriver = isDriver && profile?.id === delivery?.assigned_driver;
  // Brand PR B (B-2): which brand went off the truck, saved before completion. Brands never block a completion.
  const brandState = useDeliveryBrands(id, !!delivery && delivery.id === id
    && (delivery.status === 'scheduled' || delivery.status === 'in_progress') && (isAdminOrRep || isAssignedDriver));
  const [correctBrandsOpen, setCorrectBrandsOpen] = useState(false);
  // An edited correction in the Correct brands dialog asks before leaving too.
  const [correctionDirty, setCorrectionDirty] = useState(false);
  const brandLeaveBlocker = useUnsavedChanges(brandState.dirty || correctionDirty);
  const canConfirm = (isAdminOrRep || isAssignedDriver) && delivery?.status === 'scheduled';
  const receiptEmail = customer?.email || receiptRecipient?.email || null;
  // What complete_delivery checks before it completes (migration 20261022075000).
  // no_proof is offered only to an admin on the office layout (the server refuses anyone else).
  const completionEvidence: DeliveryCompletionEvidence = isAdmin && useNoProof ? 'no_proof' : usePaperTicket ? 'paper_ticket' : 'signature';
  // A delivery recorded without proof is signed with the fixed office text, never a customer's name.
  const completionSignedBy = completionEvidence === 'no_proof' ? NO_PROOF_SIGNER : signedBy;
  // Mirrors the server's per-delivery coverage guard (U2 #34).
  // An invoice linked by delivery_id also covers it (a delivery with no order has no order_id to match).
  const hasActiveRelatedInvoice = delivery != null && relatedInvoices.some((invoice) =>
    activeInvoiceCoversDelivery(invoice, delivery.id, delivery.order_id)
    || (invoice.delivery_id === delivery.id && activeInvoiceCountsTowardBilling(invoice))
  );
  // A4: an invoice bills fewer units than were delivered, so the rest is still to bill. Billing staff only: other roles may
  // not see every invoice (invoices RLS), so their remainder could count billed units as unbilled.
  const shortBilled = canBill && hasActiveRelatedInvoice && billingRemainder !== null;
  const needsBilling = !hasActiveRelatedInvoice || shortBilled;
  // A whole-order invoice covers the order, so Bill the rest drafts every unbilled unit on the order.
  const wholeOrderInvoiced = relatedInvoices.some((invoice) => invoice.delivery_id === null && activeInvoiceCountsTowardBilling(invoice));
  // Re-read after every invoice load (a Create Invoice reloads them), only where the note can show.
  const remainderDeliveryId = canBill && invoicesLoaded && delivery?.status === 'completed' && hasActiveRelatedInvoice ? delivery.id : null;
  useEffect(() => {
    setBillingRemainder(null);
    setRemainderUnknown(false);
    if (!remainderDeliveryId) return undefined;
    let live = true;
    void loadBillingRemainder(remainderDeliveryId).then((r) => {
      if (!live) return;
      setBillingRemainder(r === 'failed' ? null : r);
      setRemainderUnknown(r === 'failed');
    });
    return () => { live = false; };
  }, [remainderDeliveryId, relatedInvoices]);
  // A Bill Split sale's rest is redrafted by voiding its group; the server refuses Bill the rest on it.
  const billSplitRest = shortBilled && relatedInvoices.some((invoice) =>
    invoice.delivery_id === delivery?.id && invoice.invoice_group_id !== null && activeInvoiceCountsTowardBilling(invoice));
  // What the confirmation shows is what the server must still find (UNBILLED_SCOPE_CHANGED otherwise).
  const expectedScope = !hasActiveRelatedInvoice ? 'new' : wholeOrderInvoiced ? 'rest_order' : 'rest_delivery';
  // A4: freeze what the confirmation shows. On a whole-order invoice the rest is the order's, read fresh.
  const openCreateInvoiceConfirm = async () => {
    if (!delivery) return;
    let rest = shortBilled ? billingRemainder : null;
    if (expectedScope === 'rest_order' && delivery.order_id) {
      rest = await fetchOrderBillingRemainder(delivery.order_id);
      if (!rest) { toast('error', 'Could not read what is left to bill on this order. Refresh the page and try again.'); return; }
    }
    setConfirmIntent({ deliveryId: delivery.id, scope: expectedScope, rest: rest ? unbilledRemainderLabel(rest) : null,
      cents: expectedScope === 'new' || !rest ? null : rest.unbilledCents, units: expectedScope === 'new' || !rest ? null : rest.unbilledQty });
    setCreateInvoiceConfirmOpen(true);
  };
  // RPC is admin or office (finding #78's backfill twin; M8); sales_reps bill jobs, not stray deliveries.
  // H5: also mirror the server's ORDER_NEEDS_SPLIT_BILLING refusal via the shared
  // predicate, so this surface and IntegrityCleanupPanel cannot drift apart.
  const canCreateInvoice = canBill
    && delivery?.status === 'completed'
    && needsBilling
    && !orderNeedsSplitBilling
    && billedOutsideCrxReason === null;
  // Only worth explaining where the button would otherwise have been offered.
  const splitBillingBlocksInvoice = canBill
    && delivery?.status === 'completed'
    && needsBilling
    && orderNeedsSplitBilling
    && billedOutsideCrxReason === null;

  // keepQtys: the entered partial amounts, kept (within each reloaded line) after a load-proof refusal (Luna).
  const fetchDelivery = useCallback(async (keepQtys?: Record<string, number>) => {
    // Never carry the previous delivery's billed-outside-CRX badge onto this one.
    setBilledOutsideCrxReason(null);
    // This page is reused across deliveries: a slow load for the previous one must
    // never publish its items, quantities or photos onto the delivery now on screen.
    // Two loads of the SAME delivery can overlap (the first open and a refresh after an
    // action): only the newest may publish, so an older failure cannot hide a newer page.
    const seq = ++fetchSeqRef.current;
    const isStale = () => signatureRouteIdRef.current !== id || seq !== fetchSeqRef.current;
    const failLoad = (message: string) => {
      toast('error', message);
      setLoadFailedId(id ?? null);
      setLoading(false);
    };
    const { data: delData, error: delError } = await supabase
      .from('deliveries')
      .select('*')
      .eq('id', id!)
      .maybeSingle();
    if (isStale()) return;

    if (delError) {
      Sentry.captureException(delError, { extra: { context: 'load_delivery', deliveryId: id } });
      failLoad(sanitizeError(delError));
      return;
    }

    if (delData) {
      const del = delData as Delivery;
      setDelivery(del);

      const photoSeq = ++photoSeqRef.current;
      try {
        const [custRes, itemsRes, addrRes, driverRes, photosRes] = await Promise.all([
          // A driver reads the farm through get_driver_customers (#2018): nothing financial.
          fetchDeliveryFarm(del.customer_id, loadAsDriver),
          supabase.from('delivery_items').select('*, product:products(id, product_name, sku, unit_size, packaging_variant, container_size, container_unit, inventory_unit, return_policy, is_full_tote_only, product_family:product_families(name))').eq('delivery_id', id!),
          del.delivery_address_id
            ? supabase.from('customer_addresses').select('*').eq('id', del.delivery_address_id).maybeSingle()
            : Promise.resolve({ data: null, error: null }),
          // PR-07 follow-up: read driver name via profile_public_view (UI uses
          // only .full_name — see lines ~1534/1626/2395).
          del.assigned_driver
            ? supabase.from('profile_public_view').select('id, full_name, role, is_active').eq('id', del.assigned_driver).maybeSingle()
            : Promise.resolve({ data: null }),
          supabase.from('delivery_photos').select('*').eq('delivery_id', id!).order('sort_order'),
        ]);
        if (isStale()) return;

        // No list, or no customer row read, is a failed load too: with no lines on screen
        // Edit would offer every order line as new and save over the real ones.
        if (itemsRes.error || !itemsRes.data || custRes.error) {
          Sentry.captureException(itemsRes.error ?? custRes.error ?? new Error('delivery_items read returned no list'), { extra: { context: 'load_delivery_items', deliveryId: del.id } });
          failLoad('Failed to load delivery items');
          return;
        }
        // An unread delivery site fails the load, or Navigate would fall back to the farm's default address.
        if (del.delivery_address_id && (addrRes.error || !addrRes.data)) {
          Sentry.captureException(addrRes.error ?? new Error('delivery site not found'), { extra: { context: 'load_delivery_address', deliveryId: del.id } });
          failLoad("Could not load this delivery's site address");
          return;
        }

        setCustomer(custRes.data as Customer | null);
        setReceiptRecipient(null);
        // Only an open delivery sends a receipt on completion.
        if (!custRes.data && (del.status === 'scheduled' || del.status === 'in_progress')) {
          void fetchReceiptRecipient(del.id).then((recipient) => { if (!isStale()) setReceiptRecipient(recipient); });
        }
        const loadedItems = (itemsRes.data || []) as unknown as DeliveryItem[];
        setItems(loadedItems);
        const initQtys: Record<string, number> = {};
        loadedItems.forEach((item) => { initQtys[item.id] = keptQuantity(keepQtys, item.id, item.quantity); });
        setDeliveryQtys(initQtys);
        setAddress(addrRes.data as CustomerAddress | null);
        setDriver(driverRes.data as Profile | null);
        if (photoSeq === photoSeqRef.current) setPhotos((photosRes.data || []) as DeliveryPhoto[]);

        // Invoices linked straight to this delivery, merged with the order's below.
        const byDelivery = await fetchInvoicesByDelivery(del.id);
        if (isStale()) return;
        if (!byDelivery) { failLoad('Failed to load this delivery\'s invoices'); return; }

        // Fetch order item context for items display
        if (del.order_id) {
          // H5: does the server's split-billing guard cover this order? Read via
          // the shared predicate so this page and the integrity panel ask the
          // same question. `order_item_field_allocations` is admin/sales_rep
          // readable (RLS `oifa_select`); a driver never sees the button anyway.
          const orderIdForSplitCheck = del.order_id;
          const [oiRes, otherOpenRes, orderRes, invRes, splitRes, externalBillingRes] = await Promise.all([
            supabase
              .from('order_items')
              .select('id, total_units_needed, quantity_delivered, quantity_remaining')
              .eq('order_id', del.order_id),
            fetchOtherOpenByOrderLine(del.order_id, del.id),
            supabase
              .from('orders')
              .select('id, order_number, quote_id')
              .eq('id', del.order_id)
              .maybeSingle(),
            supabase
              .from('invoices')
              .select(RELATED_INVOICE_COLUMNS)
              .eq('order_id', del.order_id)
              .is('deleted_at', null)
              .order('invoice_date', { ascending: false }),
            fetchSplitBillingOrderIds([orderIdForSplitCheck]),
            // Not yet in the generated types; admin/sales-rep readable under RLS.
            supabaseUntyped
              .from('delivery_external_billings')
              .select('reason')
              .eq('delivery_id', del.id)
              .maybeSingle(),
          ]);
          if (isStale()) return;
          // A failed order read would show the delivery with no order, quote or thread.
          if (orderRes.error) {
            Sentry.captureException(orderRes.error, { extra: { context: 'load_delivery_order', deliveryId: del.id } });
            failLoad('Failed to load this delivery\'s order');
            return;
          }
          // Without its invoices the page would hide them and could offer
          // "Create invoice" for a delivery that is already billed.
          if (invRes.error || !invRes.data) {
            Sentry.captureException(invRes.error ?? new Error('invoices read returned no list'), { extra: { context: 'load_delivery_invoices', deliveryId: del.id } });
            failLoad('Failed to load this delivery\'s invoices');
            return;
          }
          if (externalBillingRes.error) {
            // Fail OPEN like the split-billing read above: keep the button; the server's
            // DELIVERY_BILLED_OUTSIDE_CRX guard still refuses, in plain English.
            Sentry.captureException(externalBillingRes.error, {
              extra: { context: 'load_delivery_external_billing', deliveryId: del.id },
            });
          } else if (signatureRouteIdRef.current === id) {
            // Publish only if this response still belongs to the delivery on screen.
            setBilledOutsideCrxReason((externalBillingRes.data as { reason: string } | null)?.reason ?? null);
          }
          if (splitRes.error) {
            // Fail OPEN: keep the button. The server still refuses, and this page
            // already surfaces that refusal verbatim via sanitizeError().
            Sentry.captureException(splitRes.error, {
              extra: { context: 'load_split_billing_eligibility', orderId: orderIdForSplitCheck },
            });
            setOrderNeedsSplitBilling(false);
          } else {
            setOrderNeedsSplitBilling(splitRes.data?.has(orderIdForSplitCheck) ?? false);
          }
          if (oiRes.error) {
            toast('error', sanitizeError(oiRes.error));
          } else if (oiRes.data) {
            const ctx: Record<string, { ordered: number; delivered: number; remaining: number; otherOpen: number }> = {};
            oiRes.data.forEach((oi: { id: string; total_units_needed: number; quantity_delivered: number; quantity_remaining: number }) => {
              ctx[oi.id] = {
                ordered: oi.total_units_needed,
                delivered: oi.quantity_delivered,
                remaining: oi.quantity_remaining,
                otherOpen: otherOpenRes[oi.id] ?? 0,
              };
            });
            setOrderItemContext(ctx);
          }
          setParentOrder(orderRes.data as { id: string; order_number: string } | null);
          setRelatedInvoices(mergeRelatedInvoices(invRes.data, byDelivery));
          setInvoicesLoaded(true);

          // Fetch sibling deliveries for transaction thread
          const { data: sibDels } = await supabase
            .from('deliveries').select('id, delivery_number')
            .eq('order_id', del.order_id).order('delivery_number');
          if (isStale()) return;
          setSiblingDeliveries((sibDels || []).map((d: Record<string, unknown>) => ({
            id: d.id as string, delivery_number: d.delivery_number as string,
          })));

          // Fetch quote context via parent order
          if (orderRes.data) {
            const parentOrderData = orderRes.data as { id: string; order_number: string; quote_id?: string | null };
            if (parentOrderData.quote_id) {
              const { data: qData } = await supabase
                .from('quotes').select('id, quote_number')
                .eq('id', parentOrderData.quote_id).maybeSingle();
              if (isStale()) return;
              setParentQuote(qData as { id: string; quote_number: string } | null);
            } else { setParentQuote(null); }
          } else {
            // The order read failed or found nothing: never keep another delivery's quote link.
            setParentQuote(null);
          }
        } else {
          // Orphan delivery: no order, so no split-billing state, order, invoices,
          // sibling deliveries or quote to carry over from a previously viewed delivery.
          setOrderNeedsSplitBilling(false);
          setBilledOutsideCrxReason(null);
          setParentOrder(null);
          setRelatedInvoices(mergeRelatedInvoices([], byDelivery));
          setInvoicesLoaded(true);
          setSiblingDeliveries([]);
          setParentQuote(null);
        }

        // Fetch remainders for completed deliveries
        if (del.status === 'completed') {
          const { data: remData, error: remError } = await supabase
            .from('delivery_remainders')
            .select('*, product:products(product_name)')
            .eq('original_delivery_id', id!);
          if (isStale()) return;
          // Without its remainders a completed delivery would show none (or another
          // delivery's) under "Remaining Items", so a failed read fails the page.
          if (remError || !remData) {
            Sentry.captureException(remError ?? new Error('delivery_remainders read returned no list'), { extra: { context: 'load_delivery_remainders', deliveryId: del.id } });
            failLoad('Failed to load this delivery\'s remaining items');
            return;
          }
          setRemainders((remData as Array<DeliveryRemainder & { product?: { product_name: string } | null }>).map((r) => ({
            ...r,
            product_name: r.product?.product_name || 'Unknown',
          })) as DeliveryRemainder[]);

          // Generate signed URL for signature (privacy: no permanent public URLs)
          if (del.signature_url) {
            const { data: signedData, error: signedErr } = await supabase.storage
              .from('delivery-signatures')
              .createSignedUrl(del.signature_url, 3600); // 1 hour expiry
            if (signatureRouteIdRef.current === id) {
              if (signedData?.signedUrl) {
                setSignedSignatureUrl(signedData.signedUrl);
                setSignatureUrlFailed(false);
              } else {
                if (signedErr) Sentry.captureException(signedErr, { level: 'warning', extra: { context: 'Signed URL for delivery signature', deliveryId: del.id } });
                setSignatureUrlFailed(true);
              }
            }
          }
        }
      } catch {
        if (isStale()) return;
        failLoad('Failed to load delivery details. Please try again.');
        return;
      }
    }
    setLoadFailedId(null);
    setLoading(false);
    setLoadedSeq(seq);
  }, [id, toast, loadAsDriver]);

  // fetchDelivery takes its load number before its first await, so this lock waits for exactly that load.
  const refreshAfterEdit = () => {
    fetchDelivery();
    setEditRefreshSeq(fetchSeqRef.current);
  };

  useEffect(() => {
    if (id) fetchDelivery();
  }, [id, fetchDelivery]);

  // RUP compliance check
  useEffect(() => {
    if (!customer || !items.length) return;
    const productIds = items.map((i) => i.product_id).filter(Boolean);
    if (!productIds.length) return;
    let cancelled = false;
    checkRUPCompliance(customer.id, productIds).then((res) => {
      if (!cancelled) setRupWarnings(res.warnings);
    });
    return () => { cancelled = true; };
  }, [customer, items]);

  // Inventory availability check — warn (don't block) if stock is low
  useEffect(() => {
    if (!items.length || !delivery || (delivery.status !== 'scheduled' && delivery.status !== 'in_progress')) {
      setInventoryWarnings([]);
      return;
    }
    const productIds = [...new Set(items.map((i) => i.product_id).filter(Boolean))];
    if (!productIds.length) { setInventoryWarnings([]); return; }
    let cancelled = false;

    (async () => {
      const { data: invData, error: invErr } = await supabase
        .from('inventory')
        .select('product_id, quantity_available')
        .in('product_id', productIds)
        .eq('location', 'Main Warehouse');

      if (cancelled || invErr) return;

      const invMap: Record<string, number> = {};
      for (const row of (invData || []) as Array<{ product_id: string; quantity_available: number }>) {
        invMap[row.product_id] = (invMap[row.product_id] || 0) + Number(row.quantity_available);
      }

      // Sum the need per PRODUCT before comparing — a tier-split booking puts
      // the same product on several lines. See src/lib/inventoryShortage.ts.
      const warnings: string[] = [];
      for (const need of sumNeedByProduct(
        items.map((item) => ({
          productId: item.product_id,
          label: (item.product as unknown as { product_name: string })?.product_name || 'Unknown',
          quantity: item.quantity,
        }))
      )) {
        const available = invMap[need.productId] ?? 0;
        if (available < need.quantity) {
          warnings.push(`${need.label}: need ${need.quantity}, only ${available} on hand`);
        }
      }
      if (!cancelled) setInventoryWarnings(warnings);
    })();

    return () => { cancelled = true; };
  }, [items, delivery]);

  const updateDeliveryQty = (itemId: string, qty: number, max: number) => {
    if (completeClaimRef.current) return;
    setDeliveryQtys((prev) => ({ ...prev, [itemId]: Math.max(0, Math.min(qty, max)) }));
  };

  const isPartialDelivery = items.some((item) => (deliveryQtys[item.id] ?? item.quantity) < item.quantity);
  // Everything the driver can still edit while the signal check runs. Compared after the check so
  // an edit made during it is never silently dropped in favour of the values captured at confirm.
  const completionInputs = JSON.stringify([signedBy, deliveryQtys, driverIssueType, driverIssueNotes, usePaperTicket, paperDeliveredOn, signatureDataUrl, emailOnComplete, completionEvidence, noProofReason]);
  const completionInputsRef = useLatestRef(completionInputs);
  // Under 0.01 counts as nothing delivered, as on the server (DELIVERY_NOTHING_DELIVERED).
  const hasAnyQty = items.some((item) => (deliveryQtys[item.id] ?? item.quantity) >= 0.01);
  // The lines on screen with their delivered amounts: the signature and the ticket photo are bound to
  // them (20270309170000). Null until the delivery's lines are loaded.
  const currentLinesSeen = useMemo(
    () => (items.length ? buildLinesSeen(items, (item) => deliveryQtys[item.id] ?? item.quantity) : null),
    [items, deliveryQtys],
  );
  const currentLinesSeenRef = useLatestRef(currentLinesSeen);
  const currentTicketPhoto = evidencePhotoForLoad(photos, PAPER_TICKET_PHOTO_CAPTION, currentLinesSeen);
  // The ticket photo sent (the newest taken for these lines, else the newest) counts only when it was taken for these lines and amounts (one without lines never does).
  const ticketPhotoMatchesLoad = !!currentTicketPhoto && sameLinesSeen(currentTicketPhoto.lines_seen, currentLinesSeen);
  const sig = useLoadBoundSignature(signatureDataUrl, setSignatureDataUrl, currentLinesSeen);

  // ── Edit Mode ──────────────────────────────────────────────────────────

  const startEditing = async () => {
    if (!delivery || !customer || editLocked) return;
    // A reload that starts while the form loads makes this copy of the delivery old (Sol #2364 r11).
    const openSeq = fetchSeqRef.current;
    setEditDriver(delivery.assigned_driver || '');
    setEditDriverAtOpen(delivery.assigned_driver || '');
    clearUnconfirmedRef.current = false;
    setEditDate(delivery.scheduled_date);
    setEditTime(delivery.scheduled_time || '');
    setEditWindowStart(delivery.delivery_window_start || '');
    setEditWindowEnd(delivery.delivery_window_end || '');
    setEditAddress(delivery.delivery_address_id || '');
    setEditPriority(delivery.priority || 'normal');
    setEditNotes(delivery.delivery_notes || '');

    // Fetch addresses, drivers, order items for edit dropdowns
    const [addrRes, driverRes, oiRes] = await Promise.all([
      supabase.from('customer_addresses').select('*').eq('customer_id', customer.id).order('is_default', { ascending: false }),
      // PR-07 follow-up: driver picker only uses id/full_name/role; safe via view.
      supabase.from('profile_public_view').select('id, full_name, role, is_active').in('role', ['driver', 'admin', 'sales_rep']).eq('is_active', true).order('full_name'),
      supabase.from('order_items').select(`${ORDER_ITEM_COLUMNS}, product:products(id, product_name, sku, unit_size, packaging_variant, container_size, container_unit, inventory_unit, return_policy, is_full_tote_only, product_family:product_families(name))`).eq('order_id', delivery.order_id).order('section_name'),
    ]);
    if (oiRes.error) {
      Sentry.captureException(oiRes.error, { extra: { context: 'load_delivery_edit_order_items', deliveryId: delivery.id } });
      toast('error', 'Failed to load order items for delivery editing');
      return;
    }
    setAddresses((addrRes.data || []) as CustomerAddress[]);
    setDrivers((driverRes.data || []) as Profile[]);
    const allOrderItems = (oiRes.data || []) as unknown as Array<OrderItem & {
      product?: ProductOptionPresentationModel;
    }>;

    // For scheduled deliveries, calculate real max quantities
    // by checking what other active deliveries have scheduled for each order item
    const isScheduled = delivery.status === 'scheduled';
    const otherScheduledMap: Record<string, number> = {};

    if (isScheduled) {
      // Step 1: Find OTHER active delivery IDs for this order
      // Both reads go page by page: one request stopped at the server's row cap
      // and understated what other deliveries already claim (Goal 4, DeliveryDetail
      // scheduled quantities). A failed read stops editing rather than allowing
      // a quantity the order cannot cover.
      const { data: otherDeliveries, error: otherDeliveriesError } = await fetchAllRows((from, to) => supabase
        .from('deliveries')
        .select('id', { count: 'exact' })
        .eq('order_id', delivery.order_id)
        .in('status', ['scheduled', 'in_progress'])
        .neq('id', delivery.id)
        .order('id')
        .range(from, to));
      if (otherDeliveriesError) {
        Sentry.captureException(otherDeliveriesError, { extra: { context: 'load_delivery_edit_other_deliveries', deliveryId: delivery.id } });
        toast('error', 'Failed to load other deliveries for this order');
        return;
      }

      const otherDelIds = ((otherDeliveries || []) as Array<{ id: string }>).map((d) => d.id);

      // Step 2: Fetch delivery_items on those other deliveries
      if (otherDelIds.length > 0) {
        const { data: otherDelItems, error: otherDelItemsError } = await fetchAllRowsForIds(otherDelIds, (idChunk, from, to) => supabase
          .from('delivery_items')
          .select('id, order_item_id, quantity', { count: 'exact' })
          .in('delivery_id', idChunk)
          .order('id')
          .range(from, to));
        if (otherDelItemsError) {
          Sentry.captureException(otherDelItemsError, { extra: { context: 'load_delivery_edit_other_delivery_items', deliveryId: delivery.id } });
          toast('error', 'Failed to load other deliveries for this order');
          return;
        }

        for (const row of (otherDelItems || []) as Array<{ order_item_id: string; quantity: number }>) {
          otherScheduledMap[row.order_item_id] = (otherScheduledMap[row.order_item_id] || 0) + Number(row.quantity);
        }
      }
    }

    // Map current items for editing with correct max_quantity
    const currentItemIds = new Set(items.map((i) => i.order_item_id));
    setEditItems(items.map((item) => {
      const oi = allOrderItems.find((o) => o.id === item.order_item_id);
      const remaining = oi?.quantity_remaining ?? item.quantity;
      const otherScheduled = otherScheduledMap[item.order_item_id] || 0;
      // Max = what's remaining on the order minus what other deliveries claim
      const maxQty = isScheduled ? Math.max(remaining - otherScheduled, 0) : item.quantity;
      return {
        order_item_id: item.order_item_id,
        product_id: item.product_id,
        product_name: (item.product as unknown as { product_name: string })?.product_name || 'Unknown',
        quantity: item.quantity,
        max_quantity: maxQty,
        unit_size: item.unit_size || '',
        product: item.product as unknown as ProductOptionPresentationModel,
      };
    }));

    // Build list of order items NOT on this delivery that still have quantity remaining
    if (isScheduled) {
      const addable = allOrderItems
        .filter((oi) => !currentItemIds.has(oi.id) && oi.quantity_remaining > 0)
        .map((oi) => {
          const otherScheduled = otherScheduledMap[oi.id] || 0;
          const maxQty = Math.max(oi.quantity_remaining - otherScheduled, 0);
          return {
            order_item_id: oi.id,
            product_id: oi.product_id,
            product_name: oi.product_name,
            max_quantity: maxQty,
            unit_size: oi.unit_size || '',
            product: oi.product as unknown as ProductOptionPresentationModel,
          };
        })
        .filter((item) => item.max_quantity > 0);
      setAvailableOrderItems(addable);
    } else {
      setAvailableOrderItems([]);
    }

    if (fetchSeqRef.current !== openSeq) { toast('info', 'This delivery just changed. Click Edit again.'); return; }
    setEditing(true);
  };

  const saveEdit = async () => {
    if (!delivery || !profile) return;
    // An edit can recreate the delivery's lines, which would orphan unsaved brand choices: save them first.
    if (brandState.dirty) {
      toast('error', 'Press Save brands (or clear the unfinished brand choice) first, then save the delivery changes.');
      return;
    }

    // Validate: if scheduled and items changed, must have at least 1 item with qty > 0
    const isScheduled = delivery.status === 'scheduled';
    const activeEditItems = editItems.filter((i) => i.quantity > 0);
    if (isScheduled && activeEditItems.length === 0) {
      toast('error', 'Delivery must have at least one item. Cancel the delivery instead.');
      return;
    }

    const editFraction = activeEditItems.map((i) => wholeItemMessage(i.product_name, i.unit_size || '', i.quantity)).find(Boolean);
    if (editFraction) {
      toast('error', `Nothing was saved. ${editFraction}`);
      return;
    }

    setSavingEdit(true);

    const itemsPayload = editItemsPayload(isScheduled, activeEditItems);

    const editArgs = {
      p_delivery_id: id!,
      p_assigned_driver: pickedDriverArg(editDriver, editDriverAtOpen, clearUnconfirmedRef.current),
      p_scheduled_date: editDate,
      p_scheduled_time: editTime || undefined,
      p_delivery_window_start: editWindowStart || undefined,
      p_delivery_window_end: editWindowEnd || undefined,
      p_delivery_address_id: editAddress || undefined,
      p_delivery_notes: editNotes || undefined,
      p_priority: editPriority,
      p_items: itemsPayload,
      ...clearDriverArg(editDriver, editDriverAtOpen),
    };
    // One key per delivery and exact edit: an exact retry reuses it, a different edit gets its own.
    const editScope = fingerprintIntentPayload([editArgs]);
    if (lastEditScopeRef.current && lastEditScopeRef.current !== editScope) editIdem.resetKeyFor(lastEditScopeRef.current);
    lastEditScopeRef.current = editScope;
    // finally: an empty reply (assertRpcResult throws) must not leave Save, Cancel and the driver list locked.
    try {
      const { data, error } = await supabase.rpc('edit_delivery', {
        ...editArgs,
        p_performed_by: profile.id,
        p_idempotency_key: editIdem.getKeyFor(editScope),
      });

      if (error) {
        toast('error', sanitizeError(error));
        // The form is stale: close it and reload, so the next edit starts from the current delivery.
        if (isStaleEditFormError(error)) { setEditing(false); refreshAfterEdit(); }
      } else {
        applyEditSaved(assertRpcResult<EditDeliveryResult>(data, 'edit_delivery'), editScope, isScheduled);
      }
    } catch (err) {
      // An unconfirmed reply keeps the key, so Save again replays the server's answer.
      toast('error', sanitizeError(err));
      if (editArgs.p_clear_driver) clearUnconfirmedRef.current = true;
    } finally {
      setSavingEdit(false);
    }
  };

  const applyEditSaved = (edited: EditDeliveryResult, editScope: string, isScheduled: boolean) => {
    editIdem.resetKeyFor(editScope);
    // A changed or removed line loses its brand picks (20270104120000); say which, so they are picked again.
    const dropped = (edited.brand_lines_dropped ?? []).map((d) => (
      (items.find((i) => i.product_id === d.product_id)?.product as { product_name?: string } | undefined)?.product_name || 'a product'));
    if (dropped.length > 0) toast('warning', `Brand picks were cleared for ${[...new Set(dropped)].join(', ')}. Pick the brands again.`);
    // Unsaved choices on those lines described the old line, so they are dropped too, never re-saved.
    void brandState.reload({ discard: (edited.brand_lines_dropped ?? []).map((d) => d.old_delivery_item_id) });
    toast('success', isScheduled ? 'Delivery and items updated' : 'Delivery updated');
    setEditing(false);
    refreshAfterEdit();
  };

  // ── Cancel Delivery ────────────────────────────────────────────────────

  const handleCancel = async () => {
    if (!profile) return;
    setCancelling(true);
    // One key per exact request (this delivery + this reason): an edited reason gets its own key, and
    // an exact retry reuses the first key, which the server (replay-binding batch 3b, 20261019235000)
    // replays only for the same person and the same delivery and reason.
    const reason = cancelReason.trim() || 'Cancelled';
    const cancelScope = JSON.stringify([id!, reason]);
    try {
      const idemKey = cancelIdem.getKeyFor(cancelScope);
      const { data: cancelResult, error } = await supabase.rpc('cancel_delivery', {
        p_delivery_id: id!,
        p_cancel_reason: reason,
        p_performed_by: profile.id,
        p_idempotency_key: idemKey,
      });
      if (error) throw error;
      // Retire the key only after a confirmed result: an empty reply keeps it, so retrying the same
      // request replays the server's saved receipt. A binding refusal is retired in the catch.
      const cancelData = assertRpcResult<{
        items_restored?: number;
        draft_invoices_cancelled?: number;
        draft_invoices_voided?: number;
        posted_invoices_flagged?: number;
      }>(cancelResult, 'cancel_delivery');
      cancelIdem.resetKeyFor(cancelScope);
      // Show detailed summary toast with cascade info
      const parts: string[] = ['Delivery cancelled.'];
      if ((cancelData.items_restored ?? 0) > 0) parts.push(`Inventory restored for ${cancelData.items_restored} item(s).`);
      if (((cancelData.draft_invoices_cancelled ?? cancelData.draft_invoices_voided) ?? 0) > 0) parts.push(`${cancelData.draft_invoices_cancelled ?? cancelData.draft_invoices_voided} draft invoice(s) cancelled.`);
      if ((cancelData.posted_invoices_flagged ?? 0) > 0) parts.push(`Admin notified about ${cancelData.posted_invoices_flagged} posted invoice(s) needing review.`);
      toast('success', parts.join(' '));
      setCancelOpen(false);
      setCancelReason('');
      fetchDelivery();
    } catch (err) {
      // Any replay-binding refusal (another request's or person's key, or a receipt that can never be
      // used) retires the key; nothing ran for THIS request. A cancel cannot repeat: the next try runs
      // fresh and the body refuses a delivery already cancelled. Reload so a cancel an earlier attempt
      // already committed shows.
      if (getIdempotencyBindingRejection(err)) {
        cancelIdem.resetKeyFor(cancelScope);
        fetchDelivery();
      }
      toast('error', sanitizeError(err));
    } finally {
      setCancelling(false);
    }
  };

  // ── Void Delivery (admin only, completed) ─────────────────────────────

  const handleVoidDelivery = async () => {
    if (!profile || !delivery) return;
    setVoiding(true);
    // One key per exact request (this delivery + this reason), as for cancel above.
    const reason = voidReason.trim();
    const voidScope = JSON.stringify([id!, reason]);
    try {
      const idemKey = voidIdem.getKeyFor(voidScope);
      const { data: voidResult, error } = await supabase.rpc('void_delivery', {
        p_delivery_id: id!,
        p_reason: reason,
        p_performed_by: profile.id,
        p_idempotency_key: idemKey,
      });
      if (error) throw error;
      // Retire the key only after a confirmed result (an empty reply keeps it for an exact retry).
      const voidData = assertRpcResult<{ posted_invoices_exist?: boolean }>(voidResult, 'void_delivery');
      voidIdem.resetKeyFor(voidScope);
      const parts: string[] = [`Delivery ${delivery.delivery_number} voided.`];
      if (voidData.posted_invoices_exist) {
        parts.push('Warning: posted invoices linked to this order require manual review.');
      }
      toast('success', parts.join(' '));
      await logActivity({ event: 'delivery_voided', description: `Delivery ${delivery.delivery_number} voided`, performedBy: profile.id, entityType: 'delivery', entityId: id!, customerId: delivery.customer_id });
      setVoidOpen(false);
      setVoidReason('');
      fetchDelivery();
    } catch (err) {
      // Any binding refusal retires the key (a void cannot repeat: the body refuses a delivery that
      // is no longer completed); reload so a void an earlier attempt committed shows.
      if (getIdempotencyBindingRejection(err)) {
        voidIdem.resetKeyFor(voidScope);
        fetchDelivery();
      }
      toast('error', sanitizeError(err));
    } finally {
      setVoiding(false);
    }
  };

  // ── Reassign (Take This Delivery) ─────────────────────────────────────

  const handleReassign = async () => {
    if (!profile || !delivery) return;

    setReassigning(true);
    setReassignConfirmOpen(false);
    try {
      // Keyed per delivery: following a link to another delivery never reuses this one's key.
      const { data, error } = await supabase.rpc('reassign_delivery', {
        p_delivery_id: id!,
        p_new_driver: profile.id,
        p_performed_by: profile.id,
        p_idempotency_key: reassignIdem.getKeyFor(id!),
      });

      if (error) {
        toast('error', sanitizeError(error));
      } else {
        assertRpcResult(data, 'reassign_delivery');
        reassignIdem.resetKeyFor(id!);
        toast('success', 'Delivery assigned to you');
        fetchDelivery();
      }
    } finally {
      setReassigning(false);
    }
  };

  // ── Photo Upload ───────────────────────────────────────────────────────

  const handlePhotoUpload = async (e: React.ChangeEvent<HTMLInputElement>, caption?: string) => {
    const files = e.target.files;
    if (!files || files.length === 0 || !profile || !delivery) return;

    if (!caption && countOrdinaryPhotos(photos) + files.length > MAX_ORDINARY_DELIVERY_PHOTOS) {
      toast('error', 'Maximum 10 photos per delivery');
      return;
    }
    // A ticket or drop-location photo is bound to the lines on screen, so it waits until they are loaded (Luna).
    if (caption === PAPER_TICKET_PHOTO_CAPTION && !currentLinesSeen) { toast('error', LINES_LOADING_MESSAGE); return; }
    if (caption === PAPER_TICKET_PHOTO_CAPTION && countTicketPhotosForLoad(photos, currentLinesSeen) + files.length > MAX_PAPER_TICKET_PHOTOS) {
      toast('error', 'Maximum 2 ticket photos for these products and amounts');
      return;
    }

    setUploadingPhoto(true);
    let uploadCount = 0;
    // A signed-ticket photo is saved with the lines and amounts on screen when it was taken (20270309170000).
    const linesAtPhoto = caption === PAPER_TICKET_PHOTO_CAPTION ? currentLinesSeen : null;

    for (const rawFile of Array.from(files)) {
      try {
        const file = await compressImage(rawFile);
        const ext = file.name.split('.').pop() || 'jpg';
        const storagePath = `delivery-photos/${id}/${Date.now()}_${uploadCount}.${ext}`;

        const { error: uploadErr } = await supabase.storage
          .from('delivery-photos')
          .upload(storagePath, file, { contentType: file.type, cacheControl: '0' });

        if (uploadErr) {
          toast('error', `Upload failed: ${uploadErr.message}`);
          continue;
        }

        const { data: urlData } = supabase.storage
          .from('delivery-photos')
          .getPublicUrl(storagePath);

        const photoResult = await supabase.from('delivery_photos').insert({
          delivery_id: id!,
          storage_path: storagePath,
          image_url: urlData.publicUrl,
          uploaded_by: profile.id,
          file_size: file.size,
          sort_order: photos.length + uploadCount,
          ...(caption ? { caption } : {}),
          ...(linesAtPhoto ? { lines_seen: linesAtPhoto } : {}),
        }).select();
        if (photoResult.error) {
          toast('error', `Photo saved to storage but DB record failed: ${photoResult.error.message}`);
          continue;
        }
        checkMutationResult(photoResult, 'Insert delivery photo');
        // Show the saved row now, so a required ticket photo does not depend on the
        // refresh read below succeeding.
        const inserted = (photoResult.data || []) as DeliveryPhoto[];
        if (signatureRouteIdRef.current === id) {
          photoSeqRef.current++; // an older in-flight read must not replace the list without this photo
          setPhotos((prev) => [...prev, ...inserted.filter((row) => !prev.some((p) => p.id === row.id))]);
        }

        uploadCount++;
      } catch (err) {
        Sentry.captureException(err, { tags: { source: 'critical_action', action: 'upload_delivery_photo' } });
        toast('error', 'Photo upload failed. Please try again.');
      }
    }

    if (uploadCount > 0) {
      toast('success', `${uploadCount} photo${uploadCount > 1 ? 's' : ''} uploaded`);
      // Refresh only the photos. A full fetchDelivery() resets the driver's edited
      // partial quantities to full, and the paper-ticket photo is taken right before
      // Complete, so a short delivery would be recorded as full.
      const uploadDeliveryId = id;
      const photoSeq = ++photoSeqRef.current;
      const { data: refreshedPhotos, error: photosErr } = await supabase
        .from('delivery_photos').select('*').eq('delivery_id', uploadDeliveryId!).order('sort_order');
      if (photosErr) {
        Sentry.captureException(photosErr, { extra: { context: 'Refresh delivery photos after upload' } });
        toast('error', 'Photo saved, but the photo list could not refresh. Reopen the delivery to see it.');
      } else if (signatureRouteIdRef.current === uploadDeliveryId && photoSeq === photoSeqRef.current) {
        setPhotos((refreshedPhotos || []) as DeliveryPhoto[]);
      }
    }
    setUploadingPhoto(false);
    if (fileInputRef.current) fileInputRef.current.value = '';
    if (paperTicketInputRef.current) paperTicketInputRef.current.value = '';
  };

  // ── Follow-up Delivery ─────────────────────────────────────────────────

  const handleCreateFollowup = async () => {
    if (!profile) return;
    const startedPath = window.location.pathname;
    setCreatingFollowup(true);

    // F1 (Codex round 5): retaining the key past the assert is only worth anything if the
    // user can still SPEND it. assertRpcResult throws on an ambiguous reply — the exact case
    // the retained key exists for — and without finally, setCreatingFollowup(false) never ran,
    // so the button stayed disabled and the only way out was to navigate away, which unmounts
    // this page and drops the key. The retry then travelled under a FRESH key the server
    // cannot replay, which is the duplicate F1 is meant to prevent. try/finally makes the
    // retained key reachable, matching handleStartDelivery below.
    try {
      const idemKey = followupIdem.getKey();
      const { data, error } = await supabase.rpc('create_followup_delivery', {
        p_original_delivery_id: id!,
        p_performed_by: profile.id,
        p_idempotency_key: idemKey,
      });
      if (error) throw error;
      const result = assertRpcResult<{ delivery_id: string; delivery_number: string; item_count: number }>(data, 'create_followup_delivery');
      followupIdem.resetKey();
      toast('success', `Follow-up delivery ${result.delivery_number} created with ${result.item_count} items`);
      // The address can change before React unmounts this page while the next route loads.
      if (signatureRouteIdRef.current === id && window.location.pathname === startedPath) navigate(`/deliveries/${result.delivery_id}`);
    } catch (err: unknown) {
      toast('error', sanitizeError(err));
    } finally {
      setCreatingFollowup(false);
    }
  };

  // ── Start Delivery (Confirm) ──────────────────────────────────────────

  const handleStartDelivery = async () => {
    if (!delivery || !profile) return;
    setConfirming(true);
    try {
      const { data, error } = await supabase.rpc('confirm_delivery', {
        p_delivery_id: id!,
        p_idempotency_key: confirmIdem.getKeyFor(id!),
      });
      if (error) throw error;
      assertRpcResult(data, 'confirm_delivery');
      confirmIdem.resetKeyFor(id!);
      toast('success', `Delivery ${delivery.delivery_number} started`);
      setStartModalOpen(false);
      fetchDelivery();
    } catch (err: unknown) {
      toast('error', sanitizeError(err));
    }
    setConfirming(false);
  };

  // ── Complete Delivery (Driver) ─────────────────────────────────────────

  const requestComplete = () => {
    if (!completionStateMatchesRoute()) {
      toast('error', 'This delivery is still loading. Please try again in a moment.');
      return;
    }
    if (completionEvidence !== 'no_proof' && !signedBy.trim()) {
      toast('error', 'Please enter a signature name');
      return;
    }
    if (!delivery || !profile) return;
    if (!hasAnyQty) {
      toast('error', NOTHING_DELIVERED_MESSAGE);
      return;
    }
    if (completionEvidence === 'no_proof') {
      if (!isValidNoProofReason(noProofReason)) {
        toast('error', `Write why there is no proof (${NO_PROOF_REASON_MIN_CHARS} to ${NO_PROOF_REASON_MAX_CHARS} characters)`);
        return;
      }
      if (!isValidPaperDeliveredOn(paperDeliveredOn)) {
        toast('error', 'Enter the delivery date (today or earlier)');
        return;
      }
      setCompleteConfirmOpen(true);
      return;
    }
    if (completionEvidence === 'signature' && !signatureDataUrl) {
      toast('error', 'Have the customer sign on screen, or tick the paper ticket box and photograph the signed ticket');
      return;
    }
    if (completionEvidence === 'signature' && !isSignatureDataUrl(signatureDataUrl)) {
      toast('error', INVALID_SIGNATURE_MESSAGE);
      return;
    }
    if (usePaperTicket && !hasPaperTicketPhoto(photos)) {
      toast('error', 'Take a photo of the signed paper ticket before completing');
      return;
    }
    const proofProblem = loadProofProblem(completionEvidence, currentLinesSeen, sig.signedLines, currentTicketPhoto?.lines_seen);
    if (proofProblem) { sig.reportProofProblem(proofProblem); return; }
    if (usePaperTicket && !isValidPaperDeliveredOn(paperDeliveredOn)) {
      toast('error', 'Enter the delivery date from the paper ticket (today or earlier)');
      return;
    }
    setCompleteConfirmOpen(true);
  };

  const handleComplete = async () => {
    if (completeClaimRef.current) return;
    completeClaimRef.current = true;
    try {
      await runComplete();
    } catch (error: unknown) {
      // Only a follow-up after a confirmed completion can land here (the call itself is handled).
      Sentry.captureException(error, { level: 'warning', extra: { context: 'Delivery completion follow-up failed after the delivery completed' } });
    } finally {
      completeClaimRef.current = false;
      setCompleting(false);
    }
  };

  const runComplete = async () => {
    if (!delivery || !profile) return;
    setCompleteConfirmOpen(false);
    if (!completionStateMatchesRoute()) {
      toast('error', 'This delivery is still loading. Please try again in a moment.');
      return;
    }
    // The submitted mode decides every follow-up below (never a checkbox read later).
    const submittedEvidence = completionEvidence;
    const usePaperTicket = submittedEvidence === 'paper_ticket';
    // A paper ticket and a no-proof record both carry the day it was really delivered (back-datable).
    const usesDeliveredOn = usePaperTicket || submittedEvidence === 'no_proof';
    if (submittedEvidence === 'signature' && !isSignatureDataUrl(signatureDataUrl)) {
      toast('error', INVALID_SIGNATURE_MESSAGE);
      return;
    }
    if (submittedEvidence === 'no_proof' && !isValidNoProofReason(noProofReason)) {
      toast('error', `Write why there is no proof (${NO_PROOF_REASON_MIN_CHARS} to ${NO_PROOF_REASON_MAX_CHARS} characters)`);
      return;
    }
    // Products sold by the whole item (Ea, Unit) take whole figures; the server refuses a fraction too (WHOLE_ITEMS_ONLY).
    const fraction = items.map((item) => wholeItemMessage(
      (item.product as unknown as { product_name?: string } | null)?.product_name || 'This product',
      item.unit_size || '', deliveryQtys[item.id] ?? item.quantity,
    )).find(Boolean);
    if (fraction) {
      toast('error', `The delivery was not completed. ${fraction}`);
      return;
    }
    // Caught here, before the signature image is uploaded: nothing delivered, or proof taken for other lines or amounts.
    if (!hasAnyQty) { toast('error', NOTHING_DELIVERED_MESSAGE); return; }
    const signedLinesAtSubmit = submittedEvidence === 'signature' ? sig.signedLines : null;
    const proofProblem = loadProofProblem(submittedEvidence, currentLinesSeen, signedLinesAtSubmit, currentTicketPhoto?.lines_seen);
    if (proofProblem) { sig.reportProofProblem(proofProblem); return; }
    setCompleting(true);
    const deliveryId = id!;

    const quantitiesJson = isPartialDelivery
      ? Object.fromEntries(items.map((item) => [item.id, deliveryQtys[item.id] ?? item.quantity]))
      : null;

    const ticketPhoto = usePaperTicket ? currentTicketPhoto : undefined;
    const intentParams = {
      p_delivery_id: deliveryId,
      p_signed_by: completionSignedBy,
      p_performed_by: profile.id,
      ...(quantitiesJson ? { p_quantities: quantitiesJson } : {}),
      ...(driverIssueType !== 'none' ? { p_issue_type: driverIssueType } : {}),
      ...(driverIssueNotes.trim() ? { p_issue_notes: driverIssueNotes.trim() } : {}),
      ...(usesDeliveredOn && paperDeliveredAt(paperDeliveredOn) ? { p_completed_at: paperDeliveredAt(paperDeliveredOn) } : {}),
      p_evidence: submittedEvidence,
      // KI-25: the receipt is recorded in the same save and emailed by the server (send-delivery-receipts),
      // so a dropped signal can no longer lose it. A no-proof record sends no receipt.
      ...(emailOnComplete && submittedEvidence !== 'no_proof' ? { p_email_receipt: true } : {}),
      // The exact ticket photo the screen shows as saved (the signature's reference comes from the key).
      ...(ticketPhoto ? { p_evidence_ref: ticketPhoto.id } : {}),
      // no_proof: the reason exactly as typed (the server collapses whitespace; an exact retry resends it).
      ...(submittedEvidence === 'no_proof' ? { p_evidence_ref: noProofReason } : {}),
      // The lines the customer signed for (part of the key's scope: another list is a new attempt).
      ...(signedLinesAtSubmit ? { p_lines_seen: signedLinesAtSubmit } : {}),
    };
    // check_idempotency replays a saved result by key and operation only, so bind the
    // key to this exact payload: an edited retry (signer, quantities, issue, ticket date)
    // mints a fresh key and can never be answered with an earlier attempt's receipt.
    // A fresh key cannot complete twice: complete_delivery refuses a non-in_progress delivery.
    // Fingerprint the date the driver chose, not the completion time derived from it:
    // "today" sends no p_completed_at but becomes a past date after midnight, and an
    // exact retry across midnight must keep its key to replay the saved result.
    // complete_delivery replays on the key alone, so the scope uses the collision-resistant
    // SHA-256 digest (digestIntentPayload), never the 64-bit FNV fingerprint (see idempotency.ts).
    const completeScope = `complete:${await digestIntentPayload({
      ...intentParams,
      p_completed_at: undefined,
      delivered_on: usesDeliveredOn ? paperDeliveredOn : null,
      // A re-drawn signature is a new attempt: new key, new signature file.
      signature_digest: submittedEvidence === 'signature' && signatureDataUrl ? await signatureDigest(signatureDataUrl) : null,
    })}`;
    const idemKey = completeIdem.getKeyFor(completeScope);
    // The server accepts only the image at the path it derives from this key; a retry of the key reuses it.
    const signaturePath = submittedEvidence === 'signature' ? await signatureImagePathFor(deliveryId, idemKey) : undefined;
    const rpcParams: {
      p_delivery_id: string;
      p_signed_by: string;
      p_performed_by?: string;
      p_idempotency_key?: string;
      p_completed_at?: string;
      p_quantities?: Json;
      p_issue_type?: string;
      p_issue_notes?: string;
      p_evidence: DeliveryCompletionEvidence;
      p_evidence_ref?: string;
      p_email_receipt?: boolean;
      p_lines_seen?: LineSeen[];
    } = { ...intentParams, ...(signaturePath ? { p_evidence_ref: signaturePath } : {}), p_idempotency_key: idemKey };

    // Goal 5: completing a delivery needs a signal. Nothing is queued to sync later;
    // without a reachable server the delivery stays exactly as it was.
    if (!(await hasSignal())) {
      toast('error', NO_SIGNAL_MESSAGE);
      return;
    }
    // Unsaved brand choices are saved first. Anything not saved (left out, refused, overtaken, or brands not
    // loaded) completes anyway as "not confirmed", which lands on the office's list. The seq is not part of the
    // completion's key: a retry replays on the key.
    const brandBaseSeq = await brandState.saveForCompletion();
    // The checks above can take a few seconds; never complete (or upload for) a delivery the user has left.
    // These checks gate only the DISPATCH: once the call is sent, its result is always reconciled.
    const stillSameAttempt = () => {
      if (signatureRouteIdRef.current !== id) {
        toast('error', 'This delivery changed before it was completed. It was not completed; please retry.');
        return false;
      }
      if (completionInputsRef.current !== completionInputs) {
        toast('error', 'Details changed while checking for signal. The delivery was not completed; check them and tap Complete Delivery again.');
        return false;
      }
      // Lines or amounts changed since signing: stop before the image goes up (the screen asks for a new signature).
      if (signedLinesAtSubmit && !sameLinesSeen(signedLinesAtSubmit, currentLinesSeenRef.current)) {
        toast('error', SIGNATURE_LOAD_CHANGED_MESSAGE);
        return false;
      }
      return true;
    };
    if (!stillSameAttempt()) return;
    // The lines may have changed since this screen loaded them, and an "all full" completion sends no amounts:
    // proof is checked against the server's lines first (Sol on #2614, HIGH 1). No proof is not bound.
    if (submittedEvidence !== 'no_proof') {
      let serverLinesChanged: boolean;
      try {
        serverLinesChanged = await linesChangedOnServer(deliveryId, items);
      } catch (linesErr) {
        Sentry.captureException(toSentryError(linesErr), { level: 'warning', extra: { context: 'Line check before delivery completion failed' } });
        toast('error', 'Could not check the products on this delivery. It was not completed; try again.');
        return;
      }
      if (serverLinesChanged) {
        toast('error', LINES_CHANGED_ON_SERVER_MESSAGE);
        sig.clearSignature();
        await fetchDelivery(deliveryQtys);
        return;
      }
      if (!stillSameAttempt()) return;
    }
    // The server completes only once this attempt's signature image is saved, so it goes up first.
    // A failed upload does not stop the call: after a lost reply the earlier attempt may already have
    // completed the delivery (storage then refuses the re-upload). The same key replays that
    // completion, or the server refuses SIGNATURE_IMAGE_MISSING and nothing changes.
    let signatureUploadError: unknown = null;
    if (signaturePath && signatureDataUrl) {
      try {
        await uploadSignatureImage(signaturePath, signatureDataUrl);
      } catch (sigErr) {
        signatureUploadError = sigErr;
        Sentry.captureException(toSentryError(sigErr), { level: 'warning', extra: { context: 'Signature upload before delivery completion failed; sending the completion anyway' } });
      }
      if (!stillSameAttempt()) return;
    }

    // Sends this attempt exactly: the same inputs and key every time (a lost-reply replay included).
    // Retire the payload-bound key only after a confirmed result: an empty reply keeps it, so retrying
    // the same payload replays the server's saved receipt. A replay-binding refusal (another person's
    // key or an unusable receipt) or SIGNATURE_IMAGE_MISSING (this key's image is not saved and never
    // will be under it) retires it too, so the next tap is a fresh attempt.
    const sendCompletion = async (): Promise<unknown> => {
      // Work out the completion time on the first send, after the signal and route checks: if midnight
      // passed during them, a date of "today" is now a past date and must carry its own timestamp.
      const { data, error: rpcError } = await supabase.rpc('complete_delivery', {
        ...rpcParams,
        p_record_completion_notice: true,
        p_brand_base_seq: brandBaseSeq,
        // A retry of this key resends the first send's value (completedAtForKey).
        p_completed_at: completedAtForKey(sentCompletedAt.current, idemKey, () => (
          usesDeliveredOn ? paperDeliveredAt(paperDeliveredOn) : undefined)),
      });
      try {
        if (rpcError) throw rpcError;
        assertRpcResult(data, 'complete_delivery');
      } catch (error: unknown) {
        if (getIdempotencyBindingRejection(error) || isSignatureImageMissing(error)) {
          completeIdem.resetKeyFor(completeScope);
        }
        throw error;
      }
      completeIdem.resetKeyFor(completeScope);
      return data;
    };
    // An error toast for a delivery the user has already left names it.
    const forThisDelivery = (message: string) => (signatureRouteIdRef.current === deliveryId ? message : `Delivery ${delivery.delivery_number}: ${message}`);

    // The success path: toasts, activity, notifications and the receipt. Also run after a lost reply
    // whose identical replay returned the saved result.
    const finishCompleted = async (completeResult: unknown) => {
      // The signature image went up before the call; the server recorded signature_url itself.
      // Reload first, so the status and the invoices it drafted show at once. The follow-ups below
      // (notifications, the no-proof reason read) never hold the page on the old state.
      if (signatureRouteIdRef.current === deliveryId) fetchDelivery();

      // Show auto-invoice info if created
      const autoInvoice = completeResult as { auto_invoice?: { invoice_id?: string; invoice_number?: string } } | null;
      const invoiceNum = autoInvoice?.auto_invoice?.invoice_number;
      const invoiceId = autoInvoice?.auto_invoice?.invoice_id;
      if (invoiceId && signatureRouteIdRef.current === deliveryId) setAutoInvoiceId(invoiceId);

      // U9 (#37): complete_delivery now warns-not-blocks on short stock. It
      // proceeded, flagged the ledger row for review, and notified admins.
      const stockResult = completeResult as { stock_warning?: boolean; short_stock_count?: number } | null;
      if (stockResult?.stock_warning) {
        const shortN = stockResult.short_stock_count ?? 0;
        toast('warning', `Delivery completed, but ${shortN} product(s) were short — on-hand inventory went negative. Admins have been notified to review.`);
      }

      const billSplit = billSplitCompletion(completeResult);
      if (billSplit.failed) {
        toast('warning', billSplitFailedMessage(role));
      } else if (billSplit.numbers.length > 0) {
        toast('success', `Delivery completed${isPartialDelivery ? ' (partial)' : ''}. Draft invoices ${billSplit.numbers.join(', ')} created.`);
      } else if (invoiceNum) {
        toast('success', isPartialDelivery
          ? `Delivery completed (partial). Draft invoice ${invoiceNum} created.`
          : `Delivery completed. Draft invoice ${invoiceNum} created.`);
      } else {
        toast('success', isPartialDelivery ? 'Delivery completed (partial quantities)' : 'Delivery completed');
      }
      const proofText = submittedEvidence === 'no_proof'
        ? ` (recorded without proof: ${await storedNoProofReason(deliveryId, noProofReason)})`
        : usePaperTicket ? ' (signed paper ticket photo)' : ' (on-screen signature)';
      logActivity({ event: 'delivery_completed', description: `Delivery ${delivery.delivery_number} completed${isPartialDelivery ? ' (partial)' : ''}${proofText}${invoiceNum ? ` — draft invoice ${invoiceNum} auto-created` : ''}`, performedBy: profile.id, entityType: 'delivery', entityId: delivery.id, customerId: delivery.customer_id });

      await notifySavedDeliveryCompletion(deliveryId, idemKey, completionNoticeIdem.getKeyFor(idemKey));

      // === Customer receipt (KI-25): recorded with the completion; the server emails it ===
      if (submittedEvidence === 'no_proof') {
        // No customer confirmed this delivery, so no automatic "your delivery was completed" receipt.
        toast('info', 'Recorded without proof. No receipt was emailed; the office can send one later with Email Confirmation.');
      } else if (emailOnComplete && !receiptEmail) {
        toast('warning', RECEIPT_NO_EMAIL_ON_FILE_MESSAGE);
      }
    };

    let completeResult: unknown;
    try {
      completeResult = await sendCompletion();
    } catch (error: unknown) {
      // A binding refusal or SIGNATURE_IMAGE_MISSING retired the key in sendCompletion; nothing ran for
      // THIS request. Otherwise the key is still held: the reply may have been lost after a commit.
      const keyHeld = !getIdempotencyBindingRejection(error) && !isSignatureImageMissing(error);
      Sentry.captureException(error, { tags: { source: 'critical_action', action: 'complete_delivery' } });
      // Reconcile with the server for THIS delivery. Completed with the key still held: resend the
      // identical call, which replays the saved result, and run the normal success path.
      const outcome = await reconcileFailedCompletion({ deliveryId, keyHeld, resend: sendCompletion, context: 'Delivery detail' });
      if (outcome.kind === 'replayed') {
        await finishCompleted(outcome.result);
        return;
      }
      if (outcome.kind === 'completed_not_replayed') {
        toast('error', forThisDelivery(RECEIPT_COMPLETED_BY_EARLIER_ATTEMPT_MESSAGE));
      } else {
        toast('error', forThisDelivery(sanitizeError(error)));
        // The upload had already failed for a reason other than the signal: say what it was.
        if (isSignatureImageMissing(error) && signatureUploadError && !isNetworkFailure(signatureUploadError)) {
          toast('error', forThisDelivery(sanitizeError(signatureUploadError)));
        }
      }
      if (signatureRouteIdRef.current !== deliveryId) return;
      // A completion that already committed must show as completed, not as a stale form. Only the
      // status was read: a full reload would reset the edited partial quantities, which a retry would
      // then send as full. Still open: refresh only the photos (a refused photo may be gone).
      if (outcome.kind === 'completed_not_replayed' || outcome.kind === 'closed') {
        await fetchDelivery();
      } else if (outcome.kind === 'open' && isLoadProofRefusal(error)) {
        // Nothing delivered, or the proof is not for this load: clear the signature and reload the
        // delivery's lines and photos, so the stale proof no longer counts. No automatic retry.
        sig.clearSignature();
        await fetchDelivery(deliveryQtys);
      } else if (outcome.kind === 'open') {
        const photoSeq = ++photoSeqRef.current;
        const { data: refreshedPhotos, error: photosErr } = await supabase
          .from('delivery_photos').select('*').eq('delivery_id', deliveryId).order('sort_order');
        if (photosErr) {
          Sentry.captureException(photosErr, { level: 'warning', extra: { context: 'Refresh delivery photos after a failed completion', deliveryId } });
        } else if (signatureRouteIdRef.current === deliveryId && photoSeq === photoSeqRef.current) {
          setPhotos((refreshedPhotos || []) as DeliveryPhoto[]);
        }
      }
      return;
    }
    await finishCompleted(completeResult);
  };

  // KI-25: pause any receipt still queued for the server before a hand send; null = stop (the server is sending it now).
  const pauseQueuedReceipt = async (deliveryId: string): Promise<ReceiptCloseResult | null> => {
    try {
      const scope = receiptCloseScope(deliveryId, 'manual_send');
      const paused = await closeDeliveryReceipt(deliveryId, 'manual_send', receiptCloseIdem.getKeyFor(scope));
      receiptCloseIdem.resetKeyFor(scope);
      return paused;
    } catch (err: unknown) {
      if (isReceiptSendingNow(err)) {
        if (signatureRouteIdRef.current === deliveryId) toast('warning', RECEIPT_SENDING_NOW_MESSAGE); // only on its own page (Luna LOW)
        return null;
      }
      throw err;
    }
  };

  // After the hand send: mark the paused receipt handled. A failure only leaves it on the office list.
  const closeSentReceipt = async (deliveryId: string, queuedAt: string | null, deliveryNumber: string, pausedNow: boolean) => {
    // Only an admin marks a receipt handled, a rep's own hand send included (Mason, 2026-11-24): the server refuses it.
    if (!isAdmin && pausedNow) {
      toast('info', `Delivery ${deliveryNumber}: its receipt stays on "Customer receipts to check" until an admin marks it handled.`);
      return;
    }
    if (!queuedAt) {
      // None was queued when the send started, so none is closed; one queued meanwhile may still be emailed (Sol LOW).
      // A failed read says so rather than staying silent; each warning names its delivery, as the page may have moved on (#2291).
      const warning = await readQueuedReceipt(deliveryId).then(queuedMeanwhileWarning,
        () => 'The email went out, but the app could not check whether a new receipt was queued meanwhile. The server may email the customer a second receipt.');
      if (warning) toast('warning', `Delivery ${deliveryNumber}: ${warning}`);
      return;
    }
    // Only the receipt this send covered: the server refuses if it was queued again since (#2251).
    const scope = receiptCloseScope(deliveryId, 'handled', queuedAt);
    try {
      await closeDeliveryReceipt(deliveryId, 'handled', receiptCloseIdem.getKeyFor(scope), queuedAt);
      receiptCloseIdem.resetKeyFor(scope);
    } catch (err: unknown) {
      if (isReceiptChanged(err)) {
        receiptCloseIdem.resetKeyFor(scope); // a refusal is final for this receipt: never keep its key (#2291)
        toast('warning', "The email went out. This delivery's receipt changed while it was sending, so it was left as it is.");
        return;
      }
      // The email went out; the paused receipt just stays on the office list for someone to mark handled.
      Sentry.captureException(err instanceof Error ? err : new Error(String(err)), {
        level: 'warning', extra: { context: 'close_delivery_receipt after Email Confirmation', deliveryId },
      });
      // Not "mark it handled": the close may have failed because a newer receipt the customer is owed replaced it (Sol HIGH).
      toast('warning', 'The email went out, but the app could not confirm its receipt was closed. It stays on "Customer receipts to check" for an admin, who should check it before marking anything handled: if this delivery was completed again, the customer may be owed a newer receipt.');
    }
  };

  // A paused receipt whose hand send never went out: the server will not send it either, so say so (Taha LOW).
  const warnHeldNotSent = (deliveryNumber: string, mayHaveSent: boolean) => {
    const message = mayHaveSent
      ? `Delivery ${deliveryNumber}: the server may already have emailed this receipt. It is on "Customer receipts to check" and the server will not send it again. Check with the customer before sending; an admin can mark it handled.`
      : `Delivery ${deliveryNumber}: the email did not go out. Its receipt is on "Customer receipts to check" and the server will not send it. Send it again, or an admin can mark it handled.`;
    toast('warning', message);
  };
  const warnEarlierHeld = (deliveryNumber: string, earlierHeld: boolean, heldNotSent: boolean) => {
    if (earlierHeld && !heldNotSent) toast('warning', `Delivery ${deliveryNumber}: the server may already have emailed this receipt. It is on "Customer receipts to check" and the server will not send it again. Check with the customer before sending; an admin can mark it handled.`);
  };
  const wasEarlierHeld = (confirmedFor: string | undefined, deliveryId: string) =>
    confirmedFor === deliveryId && resendCopyCheck?.outcome === 'paused';
  const toastResendError = (deliveryId: string, error: unknown) => {
    if (signatureRouteIdRef.current === deliveryId) toast('error', sanitizeError(error));
  };

  // ── Resend Delivery Confirmation Email ──────────────────────────────────
  // KI-25: before the hand send, any receipt still queued for the server is paused on the office list, so the server
  // cannot email a second copy afterwards; once this email goes out it is marked handled. A hand send that fails
  // leaves it on "Customer receipts to check" instead of lost. confirmedFor: the delivery whose "already sent"
  // warning the office confirmed; it skips the pause only for that same delivery (Luna HIGH: a late answer for
  // another delivery must never stand in for this one's pause).
  const handleResendEmail = async (confirmedFor?: string) => {
    if (!delivery || !customer?.email || !profile) {
      toast('error', customer?.email ? 'Delivery not loaded' : 'No customer email on file');
      return;
    }
    setResendCopyCheck(null);
    setSendingEmail(true);
    let heldNotSent = false;
    let heldMayHaveSent = false;
    const earlierHeld = wasEarlierHeld(confirmedFor, delivery.id);
    try {
      const prepared = await readManualConfirmation(delivery.id, delivery.customer_id);
      if (signatureRouteIdRef.current !== delivery.id) return;
      // Always asked, a confirmed second copy too: the server refuses a delivery no longer completed (Sol HIGH).
      const paused = await pauseQueuedReceipt(delivery.id);
      if (!paused) return;
      heldNotSent = paused.outcome === 'paused';
      heldMayHaveSent = receiptMayAlreadyBeSent(paused);
      // The office moved to another delivery while this answer was on its way: send nothing, show nothing.
      if (signatureRouteIdRef.current !== delivery.id) return;
      if (confirmedFor !== delivery.id && heldMayHaveSent) { heldNotSent = false; setResendCopyCheck(paused); return; }
      // The current picks, so a brand corrected after completion shows (Brand PR B-3).
      const brandInfo = await loadDeliveryBrandInfo(delivery.id);
      // Moved to another delivery during the lookup: send nothing; the paused receipt stays listed (Luna MED).
      if (signatureRouteIdRef.current !== delivery.id) return;
      await assertManualTripCurrent(prepared, delivery.customer_id);
      if (signatureRouteIdRef.current !== delivery.id) return;
      const deliveredLines = prepared.lines.filter((item) => item.quantity_delivered! > 0)
        .map((item) => ({ name: item.product?.product_name || 'Product', qty: item.quantity_delivered!, ...brandInfo.get(item.id) }));

      // A delivery recorded without proof has no customer signer to show (its signer is office text).
      const html = buildDeliveryReceiptHtml({
        variant: 'confirmation',
        deliveryNumber: prepared.trip.delivery_number,
        contactName: customer.contact_name ?? null,
        dateText: new Date(prepared.trip.completed_at!).toLocaleDateString(),
        lines: deliveredLines,
        signedBy: manualReceiptSigner(prepared.trip),
        isPartial: prepared.isPartial,
      });

      await sendEmail({
        to: customer.email,
        subject: `Delivery ${delivery.delivery_number} Confirmation — Crop RX Solutions`,
        html,
        email_type: 'delivery_completed',
        customer_id: delivery.customer_id,
        resource_type: 'delivery',
        resource_id: delivery.id,
        idempotency_key: `delivery-resend-${delivery.id}-${Date.now()}`,
      });
      heldNotSent = false;
      toast('success', `Confirmation email sent to ${customer.email}`);
      await closeSentReceipt(delivery.id, paused.queued_at, delivery.delivery_number, paused.outcome === 'paused');
    } catch (err: unknown) {
      toastResendError(delivery.id, err);
      warnEarlierHeld(delivery.delivery_number, earlierHeld, heldNotSent);
      // No answer came back: the email may have gone out, so never say it did not (Codex P2).
      if (heldNotSent && err instanceof EmailUnconfirmedError) {
        heldNotSent = false;
        toast('warning', `Delivery ${delivery.delivery_number}: the email may have gone out. Its receipt is on "Customer receipts to check" and the server will not send it. Check before sending again; an admin can mark it handled.`);
      }
    } finally {
      if (heldNotSent) warnHeldNotSent(delivery.delivery_number, heldMayHaveSent);
      setSendingEmail(false);
    }
  };

  // U16a: office-visible twin of IntegrityCleanup's admin-only backfill (finding #78).
  const handleCreateInvoice = async () => {
    if (!delivery || !profile) return;
    // The confirmation belongs to the delivery it opened on.
    if (confirmIntent.deliveryId !== delivery.id) { setCreateInvoiceConfirmOpen(false); return; }
    setCreatingInvoice(true);

    try {
      const { data, error } = await supabase.rpc('create_invoice_for_unbilled_delivery', {
        p_delivery_id: confirmIntent.deliveryId,
        p_performed_by: profile.id,
        p_idempotency_key: createInvoiceIdem.getKeyFor(confirmIntent.deliveryId),
        p_expected_scope: confirmIntent.scope,
        p_expected_cents: confirmIntent.cents ?? undefined,
        p_expected_units: confirmIntent.units ?? undefined,
      });
      if (error) throw error;

      const result = assertRpcResult<CreateDeliveryInvoiceResult>(
        data,
        'create_invoice_for_unbilled_delivery'
      );
      createInvoiceIdem.resetKeyFor(delivery.id);
      setCreateInvoiceConfirmOpen(false);
      toast('success', createdInvoicesMessage(result));
      await fetchDelivery();
    } catch (err: unknown) {
      Sentry.captureException(toSentryError(err), {
        extra: { context: 'create_invoice_for_unbilled_delivery', deliveryId: delivery.id },
      });
      toast('error', sanitizeError(err));
    } finally {
      setCreatingInvoice(false);
    }
  };

  // ── Loading / Not Found ────────────────────────────────────────────────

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
        title="This delivery could not be loaded"
        onRetry={() => { setLoading(true); fetchDelivery(); }}
      />
    );
  }

  if (!delivery) {
    return (
      <div className="text-center py-16">
        <p className="text-secondary">Delivery not found</p>
        <Button variant="ghost" className="mt-4" onClick={() => navigate('/deliveries')}>
          Back to Deliveries
        </Button>
      </div>
    );
  }

  const addressText = address
    ? [address.address_line, address.city, address.state, address.zip].map((part) => part?.trim()).filter(Boolean).join(', ')
    : customer?.shipping_address?.trim() || customer?.billing_address?.trim() || '';
  const fullAddress = addressText || 'No address on file';

  const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(fullAddress)}`;

  const canTakeDelivery =
    profile &&
    delivery.assigned_driver !== profile.id &&
    (delivery.status === 'scheduled' || delivery.status === 'in_progress') &&
    (isAdminOrRep || (isDriver && !delivery.assigned_driver));

  const canUploadPhoto =
    delivery.status !== 'cancelled' &&
    (isAdminOrRep || (isDriver && delivery.assigned_driver === profile?.id));

  const hasPendingRemainders = remainders.some((r) => r.status === 'pending');

  // ═══════════════════════════════════════════════════════════════════════
  // DRIVER VIEW (Style D phone layout)
  // ═══════════════════════════════════════════════════════════════════════

  // Shared by both layouts. The driver layout used to omit it, so a driver's
  // Complete Delivery tap opened nothing (found during the Goal 5 offline check).
  // A missing or mismatched brand only warns (Mason, 2026-11-09).
  const completeBrandWarnings = brandWarnings(brandState.brands, brandState.drafts, deliveryQtys);
  const completeConfirmModal = (
    <>
      <ConfirmModal
        open={completeConfirmOpen}
        onClose={() => setCompleteConfirmOpen(false)}
        onConfirm={handleComplete}
        title="Complete Delivery"
        message={`${completeBrandWarnings.length > 0 ? `${completeBrandWarnings.join(' ')} You can still complete; the office will follow up. ` : ''}${completionEvidence === 'no_proof' ? 'Record this delivery as completed WITHOUT customer proof? Your name and reason are saved with it. ' : ''}${isPartialDelivery
          ? 'Complete this delivery with partial quantities? This will update inventory and cannot be undone.'
          : 'Complete this delivery? This will update inventory and cannot be undone.'}`}
        confirmLabel={completeBrandWarnings.length > 0 ? 'Complete anyway' : 'Complete Delivery'}
        cancelLabel={completeBrandWarnings.length > 0 ? 'Pick brand' : undefined}
        variant="warning"
        loading={completing}
      />
      <ConfirmModal
        open={brandLeaveBlocker.state === 'blocked'}
        onClose={() => brandLeaveBlocker.reset?.()}
        onConfirm={() => brandLeaveBlocker.proceed?.()}
        title="Leave this delivery?"
        message="Brand choices not saved. Leave anyway?"
        confirmLabel="Leave"
        cancelLabel="Stay"
        variant="warning"
      />
    </>
  );

  // The signed-paper-ticket proof, as the shared completion step shows it (driver and office alike).
  const paperTicketProof = {
    // Only a photo of the current load counts (a NULL or older photo never matches).
    hasPhoto: ticketPhotoMatchesLoad,
    staleMessage: hasPaperTicketPhoto(photos) ? staleProofPhotoMessage(currentTicketPhoto?.lines_seen, 'ticket') : undefined,
    deliveredOn: paperDeliveredOn,
    onDeliveredOnChange: setPaperDeliveredOn,
    onTakePhoto: () => paperTicketInputRef.current?.click(),
    takePhotoDisabled: uploadingPhoto || !isOnline || !currentLinesSeen || countTicketPhotosForLoad(photos, currentLinesSeen) >= MAX_PAPER_TICKET_PHOTOS,
    uploading: uploadingPhoto,
  };
  // A problem with the delivery, reported in the same completion step (driver and office alike) and sent with it.
  const completionIssue = {
    type: driverIssueType,
    notes: driverIssueNotes,
    onTypeChange: setDriverIssueType,
    onNotesChange: setDriverIssueNotes,
  };

  if (isDriver) {
    const isActive = delivery.status !== 'completed' && delivery.status !== 'cancelled';
    const canStart = delivery.status === 'scheduled' && (isAssignedDriver || isAdminOrRep);
    const stepIndex = DRIVER_STEPS.findIndex((step) => step.status === delivery.status);
    return (
      // `.phone-touch` stretches each HelpTip trigger to 44px; centre its icon in that box.
      <div className="phone-touch -m-4 lg:-m-6 min-h-screen bg-cream pb-[calc(5.5rem+env(safe-area-inset-bottom))] md:pb-6 [&_[role=button]]:inline-flex [&_[role=button]]:items-center [&_[role=button]]:justify-center">
        <PhoneHeader
          title={customer?.farm_name ?? ''}
          eyebrow={
            <span className="flex flex-wrap items-center gap-2 text-sm text-gray-400">
              {delivery.delivery_number}
              {delivery.is_quick_delivery && (
                <Badge variant="warning" size="sm">
                  <span className="flex items-center gap-1"><Zap className="w-3 h-3" />Quick</span>
                </Badge>
              )}
              {delivery.priority && delivery.priority !== 'normal' && (
                <Badge variant={PRIORITY_BADGE[delivery.priority] || 'default'} size="sm">
                  {PRIORITY_LABELS[delivery.priority]}
                </Badge>
              )}
              <Badge variant={statusToBadgeVariant[delivery.status] || 'default'} size="sm">
                {delivery.status.replace('_', ' ')}
              </Badge>
            </span>
          }
          back={{ label: 'Deliveries', onClick: () => navigate('/deliveries') }}
          steps={stepIndex >= 0 ? { labels: DRIVER_STEPS.map((step) => step.label), current: stepIndex } : undefined}
          className="sm:px-6"
        >
          <p className="mt-2 text-sm text-gray-300">
            {parseLocalDate(delivery.scheduled_date).toLocaleDateString()}
            {delivery.scheduled_time && ` at ${delivery.scheduled_time}`}
            {delivery.delivery_window_start && delivery.delivery_window_end &&
              ` (${delivery.delivery_window_start} - ${delivery.delivery_window_end})`}
          </p>
        </PhoneHeader>

        <div className="space-y-4 p-4 sm:p-6">
          {/* Take, call and navigate: one list */}
          <div className="overflow-hidden rounded-xl border border-gray-200 bg-white divide-y divide-gray-100">
            {canTakeDelivery && (
              <button
                type="button"
                onClick={() => setReassignConfirmOpen(true)}
                disabled={reassigning}
                className="flex w-full items-center gap-3 px-4 py-3 text-left md:hover:bg-crx-green-tint disabled:opacity-50 transition-colors"
              >
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-crx-green text-white">
                  <UserPlus className="w-5 h-5" />
                </span>
                <span>
                  <span className="block font-semibold text-nav-dark">{reassigning ? 'Reassigning...' : 'Take This Delivery'}</span>
                  <span className="block text-sm text-secondary">Assign to yourself</span>
                </span>
              </button>
            )}
            {customer?.phone && (
              <a
                href={`tel:${customer.phone}`}
                className="flex items-center gap-3 px-4 py-3 hover:bg-crx-green-tint transition-colors"
              >
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-crx-green-light text-crx-green">
                  <Phone className="w-5 h-5" />
                </span>
                <span>
                  <span className="block font-semibold text-nav-dark">Call Customer</span>
                  <span className="block text-sm text-secondary">{customer.phone}</span>
                </span>
              </a>
            )}
            {addressText ? (
              <a
                href={mapsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-3 px-4 py-3 hover:bg-crx-green-tint transition-colors"
              >
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-crx-green-light text-crx-green">
                  <MapPin className="w-5 h-5" />
                </span>
                <span className="min-w-0">
                  <span className="block font-semibold text-nav-dark">Navigate to Address</span>
                  <span className="block text-sm text-secondary">{fullAddress}</span>
                </span>
              </a>
            ) : (
              // Maps with an empty search opens nowhere useful, so there is nothing to tap.
              <div aria-disabled="true" className="flex items-center gap-3 px-4 py-3">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-gray-100 text-gray-400">
                  <MapPin className="w-5 h-5" />
                </span>
                <span className="min-w-0">
                  <span className="block font-semibold text-secondary">Navigate to Address</span>
                  <span className="block text-sm text-secondary">{fullAddress}</span>
                </span>
              </div>
            )}
          </div>

          {/* RUP Compliance Warning */}
          {rupWarnings.length > 0 && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl p-4">
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
                <div className="text-sm text-amber-800">
                  {rupWarnings.map((w, i) => <p key={i}>{w}</p>)}
                </div>
              </div>
            </div>
          )}

          {/* Inventory Warning (driver view) */}
          {inventoryWarnings.length > 0 && (delivery.status === 'scheduled' || delivery.status === 'in_progress') && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl p-4">
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
                <div>
                  <p className="text-sm font-semibold text-amber-800">Low Inventory Warning</p>
                  <div className="text-sm text-amber-700 mt-1">
                    {inventoryWarnings.map((w, i) => <p key={i}>{w}</p>)}
                  </div>
                  <p className="text-xs text-amber-600 mt-1">Delivery can still proceed — verify physical stock.</p>
                </div>
              </div>
            </div>
          )}

          {/* Products: one list; a row delivering less than planned turns amber */}
          <section>
            <h2 className="mb-2 flex items-center font-heading text-xl font-bold text-nav-dark">Products<HelpTip text={PARTIAL_DELIVERY_HELP} className="ml-1" /></h2>
            <ul className="overflow-hidden rounded-xl border border-gray-200 bg-white divide-y divide-gray-100">
              {items.map((item) => {
                const currentQty = deliveryQtys[item.id] ?? item.quantity;
                const productName = (item.product as unknown as { product_name: string })?.product_name;
                const short = isActive
                  ? currentQty < item.quantity
                  : delivery.status === 'completed' && item.quantity_delivered < item.quantity;
                return (
                  <li key={item.id} className={`px-4 py-3 ${short ? 'border-l-4 border-amber-500 bg-amber-50' : ''}`}>
                    <p className="font-heading text-lg font-bold text-nav-dark">{productName || 'Unknown'}</p>
                    {item.product && <ProductOptionDetails product={item.product as unknown as ProductOptionPresentationModel} textClassName="text-secondary" />}
                    <p className={`text-sm ${short ? 'font-medium text-amber-800' : 'text-secondary'}`}>
                      {delivery.status === 'completed'
                        ? `Delivered: ${item.quantity_delivered}/${item.quantity} ${item.unit_size || 'units'}`
                        : `Planned: ${item.quantity} ${item.unit_size || 'units'}`}
                      {short && isActive && ' · less than planned'}
                    </p>
                    {isActive && (
                      <div className="mt-3 flex items-center gap-3">
                        <button
                          type="button"
                          onClick={() => updateDeliveryQty(item.id, currentQty - 1, item.quantity)}
                          disabled={completing}
                          aria-label={`Less ${productName || 'item'}`}
                          className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-crx-green-light text-crx-green hover:bg-crx-green-tint transition-colors"
                        >
                          <Minus className="w-6 h-6" />
                        </button>
                        <input
                          type="number"
                          value={currentQty}
                          onChange={(e) => updateDeliveryQty(item.id, parseFloat(e.target.value) || 0, item.quantity)}
                          disabled={completing}
                          className="h-12 w-0 min-w-0 flex-1 rounded-xl border border-gray-300 bg-white text-center font-heading text-[1.75rem]! font-bold tabular-nums text-nav-dark focus:outline-none focus:ring-2 focus:ring-crx-green focus:border-crx-green"
                          min="0"
                          step={isWholeItemUnit(item.unit_size) ? 1 : 'any'}
                          aria-label={`Quantity for ${productName || 'item'}`}
                        />
                        <button
                          type="button"
                          onClick={() => updateDeliveryQty(item.id, currentQty + 1, item.quantity)}
                          disabled={completing}
                          aria-label={`More ${productName || 'item'}`}
                          className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-crx-green-light text-crx-green hover:bg-crx-green-tint transition-colors"
                        >
                          <Plus className="w-6 h-6" />
                        </button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>

          {isActive && <DeliveryBrandsPanel state={brandState} busy={completing} />}

          {/* How the completion was confirmed: signature, photo proof, or recorded without proof */}
          <CompletionProofCards key={`${delivery.id}:${signedSignatureUrl ?? ''}`} delivery={delivery} signedSignatureUrl={signedSignatureUrl} signatureUrlFailed={signatureUrlFailed} />

          {/* Photo upload (driver) */}
          {canUploadPhoto && (
            <section className="rounded-xl border border-gray-200 bg-white p-4">
              <div className="flex items-center justify-between mb-3">
                <h2 className="flex items-center font-heading text-xl font-bold text-nav-dark">Delivery Photos<HelpTip text="Take up to 10 photos as proof of delivery — product condition, drop location, etc. They stay on the delivery record for staff; they are not sent to the customer." className="ml-1" /></h2>
                <span className="text-sm text-secondary">{countOrdinaryPhotos(photos)}/{MAX_ORDINARY_DELIVERY_PHOTOS}</span>
              </div>
              {photos.length > 0 && (
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 mb-3">
                  {photos.map((photo) => (
                    <PrivatePhoto
                      key={photo.id}
                      bucket="delivery-photos"
                      path={deliveryPhotoPath(photo)}
                      alt={photo.caption || 'Delivery photo'}
                      className="w-full h-36 sm:h-48 object-contain rounded-lg border border-gray-200 bg-gray-50"
                      placeholderClassName="text-gray-500"
                    />
                  ))}
                </div>
              )}
              {countOrdinaryPhotos(photos) < MAX_ORDINARY_DELIVERY_PHOTOS && (
                <>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    multiple
                    onChange={handlePhotoUpload}
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={uploadingPhoto}
                    className="w-full min-h-12 flex items-center justify-center gap-2 font-semibold text-nav-dark border border-gray-300 rounded-xl hover:bg-cream-dark disabled:opacity-50 transition-colors"
                  >
                    <Camera className="w-5 h-5" />
                    {uploadingPhoto ? 'Uploading...' : 'Add Photo'}
                  </button>
                </>
              )}
            </section>
          )}

          {/* Not started yet: the Start button is pinned at the bottom */}
          {delivery.status === 'scheduled' && (
            <section className="rounded-xl border border-gray-200 bg-white p-4 text-center">
              <Package className="w-10 h-10 text-gray-400 mx-auto mb-2" />
              <h2 className="flex items-center justify-center font-heading text-xl font-bold text-nav-dark">
                Delivery Not Started
                {canStart && <HelpTip text="Marks this delivery as in-progress. You can now adjust quantities, capture photos, and get the customer's signature." className="ml-1" />}
              </h2>
              <p className="text-sm text-secondary mt-1">
                Verify inventory on your truck, then start this delivery to begin.
              </p>
            </section>
          )}

          {/* Complete delivery section — only when in_progress; the Complete button is pinned at the bottom */}
          {delivery.status === 'in_progress' && (
            <section className="rounded-xl border border-gray-200 bg-white p-4 space-y-4">
              <h2 className="flex items-center font-heading text-xl font-bold text-nav-dark">Complete Delivery<HelpTip text="Finalizes the delivery, deducts inventory, and creates a draft invoice. Select Email delivery receipt to customer to request a receipt if we have an email address." className="ml-1" /></h2>
              <CompletionProofFields
                idPrefix="driver"
                signedBy={signedBy}
                onSignedByChange={setSignedBy}
                usePaperTicket={usePaperTicket}
                onUsePaperTicketChange={setUsePaperTicket}
                paperTicket={paperTicketProof}
                onSignatureChange={sig.onSignatureChange}
                signatureKey={String(sig.canvasKey)}
                receipt={{ checked: emailOnComplete, onChange: setEmailOnComplete }}
                issue={completionIssue}
              />
              <input ref={paperTicketInputRef} type="file" accept="image/*" capture="environment" onChange={(e) => handlePhotoUpload(e, PAPER_TICKET_PHOTO_CAPTION)} className="hidden" />
              {!isOnline && (
                <div className="flex items-center gap-2 p-3 bg-amber-50 border border-amber-200 rounded-lg text-amber-800 text-sm">
                  <WifiOff className="h-4 w-4 shrink-0" />
                  <span>No signal. A delivery can only be completed with signal; nothing is saved offline. If the customer is signing now, use a paper ticket and complete it here once you have signal.</span>
                </div>
              )}
            </section>
          )}
        </div>

        {/* Main action, pinned above the phone's bottom navigation; in the page flow from md up */}
        {(canStart || delivery.status === 'in_progress') && (
          <div className="fixed inset-x-0 bottom-[calc(2.75rem+1px+env(safe-area-inset-bottom))] z-20 border-t border-gray-200 bg-cream/95 px-4 py-2 backdrop-blur md:static md:border-0 md:bg-transparent md:px-6 md:py-0 md:backdrop-blur-none">
            {canStart ? (
              <button type="button" onClick={() => setStartModalOpen(true)} className={DRIVER_MAIN_ACTION_CLASS}>
                <PlayCircle className="w-6 h-6" />
                Start Delivery
              </button>
            ) : (
              <button type="button" onClick={requestComplete} disabled={completing} className={DRIVER_MAIN_ACTION_CLASS}>
                <CheckCircle2 className="w-6 h-6" />
                {completing ? 'Completing...' : 'Complete Delivery'}
              </button>
            )}
          </div>
        )}

        {completeConfirmModal}

        {/* Start Delivery Modal (driver view) */}
        <StartDeliveryModal
          open={startModalOpen}
          onClose={() => setStartModalOpen(false)}
          onConfirm={handleStartDelivery}
          delivery={delivery}
          items={items.map((i) => ({
            id: i.id,
            product_name: (i.product as unknown as { product_name: string })?.product_name,
            quantity: i.quantity,
            unit_size: i.unit_size ?? undefined,
          }))}
          loading={confirming}
        />
      </div>
    );
  }

  // ═══════════════════════════════════════════════════════════════════════
  // ADMIN / SALES REP VIEW (light desktop UI)
  // ═══════════════════════════════════════════════════════════════════════

  // Always there once the delivery is completed, so the page never says nothing about billing.
  const showInvoicesCard = delivery.status === 'completed' || relatedInvoices.length > 0;
  const jumpSections = [
    ...(showInvoicesCard ? [{ id: 'delivery-invoices', label: 'Invoices', count: relatedInvoices.length }] : []),
    ...(!editing ? [{ id: 'delivery-products', label: 'Products', count: items.length }] : []),
    ...(delivery.status === 'in_progress' && isAdminOrRep ? [{ id: 'delivery-complete', label: 'Complete' }] : []),
    ...(delivery.status === 'completed' && remainders.length > 0 ? [{ id: 'delivery-remaining', label: 'Remaining', count: remainders.length }] : []),
    { id: 'delivery-photos', label: 'Photos', count: photos.length },
  ];

  return (
    <div className="space-y-4">
      <Breadcrumbs items={[
        { label: 'Deliveries', href: '/deliveries' },
        { label: delivery.delivery_number },
      ]} />

      <TransactionThread
        quoteId={parentQuote?.id}
        quoteNumber={parentQuote?.quote_number}
        orderId={parentOrder?.id}
        orderNumber={parentOrder?.order_number}
        deliveries={siblingDeliveries.map(d => ({ id: d.id, number: d.delivery_number }))}
        invoices={relatedInvoices.map(i => ({ id: i.id, number: i.invoice_number }))}
        currentEntity="delivery"
        currentEntityId={delivery.id}
      />

      {/* Header Card */}
      <Card>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="text-4xl font-bold font-heading text-nav-dark flex items-center gap-2">
              {delivery.delivery_number}
              {delivery.is_quick_delivery && (
                <Badge variant="warning" size="sm">
                  <span className="flex items-center gap-1"><Zap className="w-3 h-3" />Quick</span>
                </Badge>
              )}
            </h2>
            <div className="flex items-center gap-2 mt-1">
              <span className="text-sm text-secondary">{customer?.farm_name}</span>
              {parentOrder && (
                <>
                  <span className="text-gray-300">·</span>
                  <button
                    onClick={() => navigate(`/orders/${parentOrder.id}`)}
                    className="text-sm text-crx-green hover:underline font-medium"
                  >
                    {parentOrder.order_number}
                  </button>
                </>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canConfirm && !editing && (
              <Button
                size="sm"
                icon={<PlayCircle className="w-4 h-4" />}
                showChevron={false}
                onClick={() => setStartModalOpen(true)}
              >
                Start Delivery
              </Button>
            )}
            {canEdit && !editing && (
              <Button
                variant="secondary"
                size="sm"
                icon={<Pencil className="w-4 h-4" />}
                showChevron={false}
                onClick={startEditing}
                disabled={editLocked}
              >
                Edit
              </Button>
            )}
            {canTakeDelivery && (
              <Button
                variant="secondary"
                size="sm"
                icon={<UserPlus className="w-4 h-4" />}
                showChevron={false}
                onClick={() => setReassignConfirmOpen(true)}
                disabled={reassigning}
                loading={reassigning}
              >
                Take Delivery
              </Button>
            )}
            <Button
              variant="secondary"
              size="sm"
              icon={<Download className="w-4 h-4" />}
              showChevron={false}
              onClick={async () => {
                // Pre-fetch signature image as base64 data URL for jsPDF
                let sigDataUrl: string | undefined;
                if (signedSignatureUrl) {
                  try {
                    const resp = await fetch(signedSignatureUrl);
                    const blob = await resp.blob();
                    sigDataUrl = await new Promise<string>((resolve) => {
                      const reader = new FileReader();
                      reader.onloadend = () => resolve(reader.result as string);
                      reader.readAsDataURL(blob);
                    });
                  } catch {
                    // Fall back to no signature in PDF
                  }
                }
                // Brand PR B-3: the brands under each line, from the current picks.
                let brandInfo;
                try {
                  brandInfo = await loadDeliveryBrandInfo(delivery.id);
                } catch (err) {
                  Sentry.captureException(toSentryError(err), { extra: { context: 'delivery_pdf_brands', deliveryId: delivery.id } });
                  toast('error', 'The delivered brands could not be loaded. Try printing again.');
                  return;
                }
                downloadDeliveryPdf({
                  delivery_number: delivery.delivery_number,
                  order_number: parentOrder?.order_number || '-',
                  customer_name: customer?.farm_name || 'Customer',
                  customer_address: address
                    ? [address.address_line, address.city, address.state, address.zip].filter(Boolean).join(', ')
                    : customer?.shipping_address || customer?.billing_address || undefined,
                  contact_name: customer?.contact_name || undefined,
                  contact_phone: customer?.phone || undefined,
                  driver_name: driver?.full_name || 'Unassigned',
                  scheduled_date: delivery.scheduled_date,
                  completed_at: delivery.completed_at || undefined,
                  status: delivery.status,
                  signed_by: delivery.signed_by || undefined,
                  signature_image_data_url: sigDataUrl,
                  delivery_notes: delivery.delivery_notes || undefined,
                  items: items.map((i) => ({
                    product_name: i.product?.product_name || 'Unknown',
                    quantity: i.quantity,
                    quantity_delivered: delivery.status === 'completed' ? i.quantity_delivered : undefined,
                    unit_size: i.unit_size || '-',
                    tote_number: i.tote_number || undefined,
                    brand_notes: receiptBrandNotes({ ...brandInfo.get(i.id), qty: i.quantity_delivered ?? i.quantity }),
                  })),
                });
              }
              }
            >
              Receipt PDF
            </Button>
            {/* Only admin and sales rep can send it: its first step (close_delivery_receipt) refuses every other role,
                so office and applicators never see a button that always fails for them (#2927). Drivers get the
                phone view above, which has no Email Confirmation; this check keeps them out of it here too. */}
            {delivery.status === 'completed' && customer?.email && isAdminOrRep && (
              <Button
                variant="secondary"
                size="sm"
                icon={<Mail className="w-4 h-4" />}
                showChevron={false}
                onClick={() => { void handleResendEmail(); }}
                loading={sendingEmail}
              >
                Email Confirmation
              </Button>
            )}
            <ConfirmModal
              open={resendCopyCheck !== null && resendCopyCheck.delivery_id === delivery.id}
              onClose={() => {
                // The server may already have sent it: never say it did not go out (Taha LOW).
                if (resendCopyCheck?.outcome === 'paused') toast('warning', `Delivery ${delivery.delivery_number}: the server may already have emailed this receipt. It is on "Customer receipts to check" and the server will not send it again. Check with the customer before sending; an admin can mark it handled.`);
                setResendCopyCheck(null);
              }}
              onConfirm={() => { void handleResendEmail(resendCopyCheck?.delivery_id); }}
              title="Receipt may already be sent"
              message={resendCopyCheck?.sent_at
                ? `The server already emailed this receipt to the customer on ${new Date(resendCopyCheck.sent_at).toLocaleString()}. Send another copy?`
                : 'The server may already have emailed this receipt to the customer. Send another copy?'}
              confirmLabel="Send another copy"
              variant="warning"
              loading={sendingEmail}
            />
            <Button
              variant="secondary"
              size="sm"
              icon={<MessageSquarePlus className="w-4 h-4" />}
              showChevron={false}
              onClick={() => setQuickTaskOpen(true)}
            >
              Create Task
            </Button>
            {canCancel && (
              <Button
                variant="danger"
                size="sm"
                icon={<Ban className="w-4 h-4" />}
                showChevron={false}
                onClick={() => setCancelOpen(true)}
              >
                Cancel
              </Button>
            )}
            {canVoid && (
              <Button
                variant="danger"
                size="sm"
                icon={<RotateCcw className="w-4 h-4" />}
                showChevron={false}
                onClick={() => setVoidOpen(true)}
              >
                Void Delivery
              </Button>
            )}
            {canVoid && delivery.order_id && (
              <Button variant="danger" size="sm" icon={<Wrench className="w-4 h-4" />} showChevron={false} onClick={() => setFixOpen(true)}>
                Fix Delivery
              </Button>
            )}
            {isAdmin && delivery.status === 'completed' && (
              <Button variant="secondary" size="sm" showChevron={false} onClick={() => setCorrectBrandsOpen(true)}>
                Correct brands
              </Button>
            )}
            {isAdminOrRep && delivery.status === 'completed' && delivery.order_id && (
              <Button
                variant="secondary"
                size="sm"
                icon={<Undo2 className="w-4 h-4" />}
                showChevron={false}
                onClick={() => navigate(`/returns?customer=${encodeURIComponent(delivery.customer_id)}&order=${encodeURIComponent(delivery.order_id)}`)}
              >
                Return Product
              </Button>
            )}
            {delivery.priority && delivery.priority !== 'normal' && (
              <Badge variant={PRIORITY_BADGE[delivery.priority] || 'default'} size="md">
                {PRIORITY_LABELS[delivery.priority]}
              </Badge>
            )}
            <Badge variant={statusToBadgeVariant[delivery.status] || 'default'} size="md">
              {delivery.status.replace('_', ' ')}
            </Badge>
          </div>
        </div>

        {/* Delivery info — read mode */}
        {!editing && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mt-6">
            <div>
              <p className="text-xs text-secondary">Scheduled</p>
              <p className="text-sm font-medium text-nav-dark">
                {parseLocalDate(delivery.scheduled_date).toLocaleDateString()}
                {delivery.scheduled_time && ` at ${delivery.scheduled_time}`}
              </p>
              {delivery.delivery_window_start && delivery.delivery_window_end && (
                <p className="text-xs text-secondary mt-0.5">
                  Window: {delivery.delivery_window_start} - {delivery.delivery_window_end}
                </p>
              )}
            </div>
            <div>
              <p className="text-xs text-secondary">Driver</p>
              <p className="text-sm font-medium text-nav-dark">
                {driver?.full_name || 'Unassigned'}
              </p>
            </div>
            <div>
              <p className="text-xs text-secondary">Address</p>
              <p className="text-sm font-medium text-nav-dark">{fullAddress}</p>
            </div>
            <div>
              <p className="text-xs text-secondary">Phone</p>
              <p className="text-sm font-medium text-nav-dark">{customer?.phone || '-'}</p>
            </div>
            {delivery.delivery_notes && (
              <div className="col-span-2 sm:col-span-4">
                <p className="text-xs text-secondary">Notes</p>
                <p className="text-sm text-nav-dark">{delivery.delivery_notes}</p>
              </div>
            )}
          </div>
        )}

        {/* Delivery info — edit mode */}
        {editing && (
          <div className="mt-6 space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-sm font-medium text-secondary mb-1">Assigned Driver</label>
                <select
                  value={editDriver}
                  onChange={(e) => setEditDriver(e.target.value)}
                  disabled={savingEdit}
                  className="w-full px-3 py-2 text-sm text-nav-dark bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                >
                  {/* The server refuses to unassign a started delivery; assign another driver instead. */}
                  <option value="" disabled={!!editDriverAtOpen && delivery.status === 'in_progress'}>Unassigned</option>
                  {/* Keyed on the driver at open, so it stays selectable after another pick. */}
                  {editDriverAtOpen && !drivers.some((d) => d.id === editDriverAtOpen) && (
                    <option value={editDriverAtOpen}>
                      {driver?.full_name ? `Current driver: ${driver.full_name}` : 'Current driver (not in list)'}
                    </option>
                  )}
                  {drivers.map((d) => (
                    <option key={d.id} value={d.id}>{d.full_name} ({d.role})</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium text-secondary mb-1">Priority</label>
                <select
                  value={editPriority}
                  onChange={(e) => setEditPriority(e.target.value)}
                  className="w-full px-3 py-2 text-sm text-nav-dark bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                >
                  {Object.entries(PRIORITY_LABELS).map(([key, label]) => (
                    <option key={key} value={key}>{label}</option>
                  ))}
                </select>
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Input
                label="Scheduled Date"
                type="date"
                value={editDate}
                onChange={(e) => setEditDate(e.target.value)}
              />
              <Input
                label="Scheduled Time"
                type="time"
                value={editTime}
                onChange={(e) => setEditTime(e.target.value)}
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Input
                label="Delivery Window Start"
                type="time"
                value={editWindowStart}
                onChange={(e) => setEditWindowStart(e.target.value)}
              />
              <Input
                label="Delivery Window End"
                type="time"
                value={editWindowEnd}
                onChange={(e) => setEditWindowEnd(e.target.value)}
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-secondary mb-1">Delivery Address</label>
              <select
                value={editAddress}
                onChange={(e) => setEditAddress(e.target.value)}
                className="w-full px-3 py-2 text-sm text-nav-dark bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
              >
                <option value="">Use farm address (shipping, else billing)</option>
                {addresses.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label} - {[a.address_line, a.city, a.state].filter(Boolean).join(', ')}
                  </option>
                ))}
              </select>
            </div>
            <Input
              label="Delivery Notes"
              value={editNotes}
              onChange={(e) => setEditNotes(e.target.value)}
              placeholder="Special instructions, gate codes, etc."
            />

            {/* Delivery items — editable when scheduled, locked when in_progress */}
            <div>
              <h4 className="text-sm font-medium text-secondary mb-2">Delivery Items</h4>
              {delivery.status !== 'scheduled' && (
                <div className="p-3 bg-blue-50 rounded-lg border border-blue-200 text-sm text-blue-700 mb-3 flex items-start gap-2">
                  <Lock className="w-4 h-4 mt-0.5 shrink-0" />
                  <div>
                    <p className="font-medium">Items are locked while delivery is in progress</p>
                    <p className="text-xs mt-1">Adjust quantities during completion if needed.</p>
                  </div>
                </div>
              )}
              {delivery.status === 'scheduled' && (
                <div className="p-3 bg-green-50 rounded-lg border border-green-200 text-sm text-green-700 mb-3 flex items-start gap-2">
                  <Pencil className="w-4 h-4 mt-0.5 shrink-0" />
                  <div>
                    <p className="font-medium">You can add, remove, or adjust items</p>
                    <p className="text-xs mt-1">Removed items will stay on the order for a future delivery.</p>
                  </div>
                </div>
              )}
              <div className="space-y-2">
                {editItems.map((item) => (
                  <div key={item.order_item_id} className="flex items-center gap-3 p-3 bg-gray-50 rounded-lg">
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium text-nav-dark truncate">{item.product_name}</p>
                      {item.product && <ProductOptionDetails product={item.product} />}
                      <p className="text-xs text-secondary">
                        {item.unit_size || 'units'}
                        {delivery.status === 'scheduled' && (
                          <span className="ml-2 text-secondary">· max {item.max_quantity}</span>
                        )}
                      </p>
                    </div>
                    {delivery.status === 'scheduled' ? (
                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => setEditItems((prev) =>
                            prev.map((i) =>
                              i.order_item_id === item.order_item_id
                                ? { ...i, quantity: Math.max(0, i.quantity - 1) }
                                : i
                            )
                          )}
                          className="w-8 h-8 rounded-lg border border-gray-200 flex items-center justify-center hover:bg-gray-100 transition-colors"
                        >
                          <Minus className="w-3.5 h-3.5 text-secondary" />
                        </button>
                        <input
                          type="number"
                          value={item.quantity}
                          onChange={(e) => {
                            const val = parseFloat(e.target.value) || 0;
                            setEditItems((prev) =>
                              prev.map((i) =>
                                i.order_item_id === item.order_item_id
                                  ? { ...i, quantity: Math.max(0, Math.min(val, i.max_quantity)) }
                                  : i
                              )
                            );
                          }}
                          className="w-20 text-center px-2 py-1.5 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                          min="0"
                          max={item.max_quantity}
                          step={isWholeItemUnit(item.unit_size) ? 1 : 'any'}
                        />
                        <button
                          onClick={() => setEditItems((prev) =>
                            prev.map((i) =>
                              i.order_item_id === item.order_item_id
                                ? { ...i, quantity: Math.min(i.quantity + 1, i.max_quantity) }
                                : i
                            )
                          )}
                          className="w-8 h-8 rounded-lg border border-gray-200 flex items-center justify-center hover:bg-gray-100 transition-colors"
                        >
                          <Plus className="w-3.5 h-3.5 text-secondary" />
                        </button>
                        <button
                          onClick={() => {
                            const next = removeDeliveryEditItem(editItems, availableOrderItems, item.order_item_id);
                            setEditItems(next.editItems);
                            setAvailableOrderItems(next.availableItems);
                          }}
                          className="w-8 h-8 rounded-lg border border-red-200 flex items-center justify-center hover:bg-red-50 transition-colors"
                          title="Remove from delivery"
                        >
                          <Ban className="w-3.5 h-3.5 text-red-500" />
                        </button>
                      </div>
                    ) : (
                      <p className="text-sm font-mono font-medium text-nav-dark">{item.quantity}</p>
                    )}
                  </div>
                ))}
              </div>

              {/* Add item from order — only for scheduled deliveries */}
              {delivery.status === 'scheduled' && availableOrderItems.length > 0 && (
                <div className="mt-3">
                  <label className="block text-xs font-medium text-secondary mb-1">Add item from order</label>
                  <select
                    value=""
                    onChange={(e) => {
                      const oiId = e.target.value;
                      if (!oiId) return;
                      const next = addDeliveryEditItem(editItems, availableOrderItems, oiId);
                      setEditItems(next.editItems);
                      setAvailableOrderItems(next.availableItems);
                    }}
                    className="w-full px-3 py-2 text-sm text-nav-dark bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                  >
                    <option value="">Select a product to add...</option>
                    {availableOrderItems.map((a) => (
                      <option key={a.order_item_id} value={a.order_item_id}>
                        {a.product ? productOptionLabel(a.product) : a.product_name} — up to {a.max_quantity} {a.unit_size || 'units'}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>

            <div className="flex justify-end gap-3 pt-2">
              <Button variant="secondary" onClick={() => {
                setEditing(false);
                // After a clear whose reply never came, reload: the cached driver may no longer be true.
                if (clearUnconfirmedRef.current) refreshAfterEdit();
              }} disabled={savingEdit}>Cancel</Button>
              <Button onClick={saveEdit} loading={savingEdit}>Save Changes</Button>
            </div>
          </div>
        )}
      </Card>

      {jumpSections.length > 2 && <SectionJumpBar sections={jumpSections} />}

      {/* Cancel info for cancelled deliveries */}
      {delivery.status === 'cancelled' && delivery.cancel_reason && (
        <Card>
          <div className="flex items-start gap-3">
            <Ban className="w-5 h-5 text-red-500 mt-0.5 shrink-0" />
            <div>
              <h3 className="text-sm font-semibold text-red-700">Cancelled</h3>
              <p className="text-sm text-secondary mt-1">{delivery.cancel_reason}</p>
              {delivery.cancelled_at && (
                <p className="text-xs text-secondary mt-1">
                  {new Date(delivery.cancelled_at).toLocaleString()}
                </p>
              )}
            </div>
          </div>
        </Card>
      )}

      {/* Auto-created invoice banner */}
      {delivery.status === 'completed' && autoInvoiceId && (
        <Card>
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <FileText className="w-5 h-5 text-crx-green" />
              <p className="text-sm font-medium text-nav-dark">
                A draft invoice was auto-created for this delivery.
              </p>
            </div>
            <Button
              size="sm"
              icon={<FileText className="w-4 h-4" />}
              onClick={() => navigate(`/invoices/${autoInvoiceId}`)}
              showChevron
            >
              View Invoice
            </Button>
          </div>
        </Card>
      )}

      {showInvoicesCard && (
        <DeliveryInvoicesCard
          invoices={relatedInvoices}
          deliveryId={delivery.id}
          loading={!invoicesLoaded}
          remainderUnknown={delivery.status === 'completed' && invoicesLoaded && remainderUnknown}
          unbilled={delivery.status === 'completed' && invoicesLoaded && needsBilling ? {
            isAdmin: canBill,
            rest: shortBilled && billingRemainder ? unbilledRemainderLabel(billingRemainder) : null,
            billedOutsideCrxReason,
            createInvoice: billSplitRest ? 'bill_split' : canCreateInvoice ? 'offer' : splitBillingBlocksInvoice ? 'split' : null,
            creating: creatingInvoice,
            onCreate: () => { void openCreateInvoiceConfirm(); },
          } : null}
        />
      )}

      {/* Issue info for completed deliveries with issues */}
      {delivery.status === 'completed' && delivery.issue_type && delivery.issue_type !== 'none' && (
        <Card>
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-amber-500 mt-0.5 shrink-0" />
            <div>
              <h3 className="text-sm font-semibold text-amber-700">
                Issue Reported: {ISSUE_TYPE_LABELS[delivery.issue_type] || delivery.issue_type}
              </h3>
              {delivery.issue_notes && (
                <p className="text-sm text-secondary mt-1">{delivery.issue_notes}</p>
              )}
            </div>
          </div>
        </Card>
      )}

      {/* How the completion was confirmed: signature, photo proof, or recorded without proof */}
      <CompletionProofCards key={`${delivery.id}:${signedSignatureUrl ?? ''}`} delivery={delivery} signedSignatureUrl={signedSignatureUrl} signatureUrlFailed={signatureUrlFailed} />

      {/* Inventory Warning */}
      {inventoryWarnings.length > 0 && (delivery.status === 'scheduled' || delivery.status === 'in_progress') && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg p-3">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <p className="text-sm font-semibold text-amber-800">Low Inventory Warning</p>
              <div className="text-sm text-amber-700 mt-1">
                {inventoryWarnings.map((w, i) => <p key={i}>{w}</p>)}
              </div>
              <p className="text-xs text-amber-600 mt-1">Delivery can still proceed — verify physical stock.</p>
            </div>
          </div>
        </div>
      )}

      {/* Products table with order context */}
      {!editing && (
        <SectionBand id="delivery-products" icon={<Package className="w-5 h-5" />} title="Products">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100">
                  <th className="px-4 py-3 text-left font-medium text-secondary">Product</th>
                  <th className="px-4 py-3 text-right font-medium text-secondary">Ordered</th>
                  <th className="px-4 py-3 text-right font-medium text-secondary">Prev. Delivered</th>
                  <th className="px-4 py-3 text-right font-medium text-secondary">This Delivery</th>
                  {delivery.status === 'completed' && (
                    <th className="px-4 py-3 text-right font-medium text-secondary">Actual</th>
                  )}
                  <th className="px-4 py-3 text-right font-medium text-secondary" title="Ordered, less what is delivered and what is on open deliveries">Remaining After</th>
                  <th className="px-4 py-3 text-left font-medium text-secondary">Unit</th>
                  {items.some((i) => i.tote_number) && (
                    <th className="px-4 py-3 text-left font-medium text-secondary">Tote #</th>
                  )}
                </tr>
              </thead>
              <tbody>
                {items.map((item) => {
                  const ctx = orderItemContext[item.order_item_id];
                  const ordered = ctx?.ordered ?? item.quantity;
                  const thisDelivery = item.quantity;
                  const { prevDelivered, remainingAfter } = deliveryLineFigures({
                    status: delivery.status,
                    ordered,
                    orderDelivered: ctx?.delivered ?? 0,
                    otherOpen: ctx?.otherOpen ?? 0,
                    scheduled: thisDelivery,
                    actual: item.quantity_delivered ?? 0,
                  });
                  return (
                    <tr key={item.id} className="border-b border-gray-50">
                      <td className="px-4 py-3 font-medium text-nav-dark">
                        {(item.product as unknown as { product_name: string })?.product_name || 'Unknown'}
                      </td>
                      <td className="px-4 py-3 text-right font-mono">{ordered}</td>
                      <td className="px-4 py-3 text-right font-mono text-secondary">{prevDelivered}</td>
                      <td className="px-4 py-3 text-right font-mono">{thisDelivery}</td>
                      {delivery.status === 'completed' && (
                        <td className="px-4 py-3 text-right font-mono">
                          <span className={item.quantity_delivered < item.quantity ? 'text-amber-600 font-medium' : ''}>
                            {item.quantity_delivered}
                          </span>
                          {item.quantity_delivered < item.quantity && (
                            <span className="text-xs text-amber-500 ml-1">(partial)</span>
                          )}
                        </td>
                      )}
                      <td className="px-4 py-3 text-right font-mono">
                        <span className={remainingAfter > 0 ? 'text-amber-600 font-medium' : 'text-green-600'}>
                          {remainingAfter}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-secondary">{item.unit_size || '-'}</td>
                      {items.some((i) => i.tote_number) && (
                        <td className="px-4 py-3 text-secondary">{item.tote_number || '-'}</td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </SectionBand>
      )}

      {(delivery.status === 'scheduled' || delivery.status === 'in_progress') && isAdminOrRep && (brandState.loadFailed || brandState.brands) && (
        <div className="rounded-xl border border-gray-200 bg-white p-4">
          <DeliveryBrandsPanel state={brandState} busy={completing} />
        </div>
      )}

      {/* Complete Delivery section — admin/sales_rep view when in_progress */}
      {delivery.status === 'in_progress' && isAdminOrRep && (
        <SectionBand id="delivery-complete" icon={<CheckCircle2 className="w-5 h-5" />} title="Complete Delivery">

          {/* Quantity adjustments per item */}
          <div className="space-y-2 mb-4">
            <p className="text-sm text-secondary">Adjust quantities if partial delivery:<HelpTip text={PARTIAL_DELIVERY_HELP} className="ml-1" /></p>
            {items.map((item) => {
              const currentQty = deliveryQtys[item.id] ?? item.quantity;
              return (
                <div key={item.id} className="flex items-center gap-3 p-3 bg-gray-50 rounded-lg">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-nav-dark truncate">
                      {(item.product as unknown as { product_name: string })?.product_name || 'Unknown'}
                    </p>
                    <p className="text-xs text-secondary">Planned: {item.quantity} {item.unit_size || 'units'}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => updateDeliveryQty(item.id, currentQty - 1, item.quantity)}
                      disabled={completing}
                      className="w-8 h-8 rounded-lg border border-gray-200 flex items-center justify-center hover:bg-gray-100 transition-colors"
                    >
                      <Minus className="w-3.5 h-3.5 text-secondary" />
                    </button>
                    <input
                      type="number"
                      value={currentQty}
                      onChange={(e) => updateDeliveryQty(item.id, parseFloat(e.target.value) || 0, item.quantity)}
                      disabled={completing}
                      className="w-20 text-center px-2 py-1.5 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                      min="0"
                      step={isWholeItemUnit(item.unit_size) ? 1 : 'any'}
                    />
                    <button
                      onClick={() => updateDeliveryQty(item.id, currentQty + 1, item.quantity)}
                      disabled={completing}
                      className="w-8 h-8 rounded-lg border border-gray-200 flex items-center justify-center hover:bg-gray-100 transition-colors"
                    >
                      <Plus className="w-3.5 h-3.5 text-secondary" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="mb-4 max-w-2xl">
            <input ref={paperTicketInputRef} type="file" accept="image/*" capture="environment" onChange={(e) => handlePhotoUpload(e, PAPER_TICKET_PHOTO_CAPTION)} className="hidden" />
            <CompletionProofFields
              idPrefix="office"
              signedBy={completionSignedBy}
              onSignedByChange={setSignedBy}
              signerLocked={completionEvidence === 'no_proof'}
              usePaperTicket={usePaperTicket}
              onUsePaperTicketChange={setUsePaperTicket}
              showPaperTicketOption={completionEvidence !== 'no_proof'}
              paperTicket={paperTicketProof}
              onSignatureChange={sig.onSignatureChange}
              signatureKey={String(sig.canvasKey)}
              extraOptions={isAdmin && (
                <ProofOption
                  checked={useNoProof}
                  onChange={(checked) => {
                    setUseNoProof(checked);
                    if (checked) { setUsePaperTicket(false); setSignatureDataUrl(null); }
                  }}
                  help="Only when there is no signature and no ticket photo, for example a delivery confirmed by phone. Your name, the time and your written reason are saved with the delivery. No receipt is emailed automatically."
                >
                  Record without proof (admin only)
                </ProofOption>
              )}
              alternateProof={completionEvidence === 'no_proof' ? (
                  <div className="border border-amber-300 rounded-lg p-3 bg-amber-50 space-y-2">
                    <label htmlFor="no-proof-reason" className="flex items-center gap-2 text-sm font-medium text-amber-900">
                      <AlertTriangle className="w-4 h-4 shrink-0" /> Why is there no proof? (required)
                    </label>
                    <textarea
                      id="no-proof-reason"
                      value={noProofReason}
                      onChange={(e) => setNoProofReason(e.target.value)}
                      rows={3}
                      maxLength={2000}
                      placeholder="For example: customer confirmed by phone on 10/21 that all items arrived"
                      aria-describedby="no-proof-reason-count"
                      className="w-full px-3 py-2 text-sm border border-amber-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                    />
                    <p
                      id="no-proof-reason-count"
                      className={`text-xs ${isValidNoProofReason(noProofReason) ? 'text-secondary' : 'text-amber-800'}`}
                    >
                      {noProofReasonLength(noProofReason)} / {NO_PROOF_REASON_MAX_CHARS} characters (at least {NO_PROOF_REASON_MIN_CHARS})
                    </p>
                    <div>
                      <label htmlFor="no-proof-delivered-on" className="block text-sm font-medium text-amber-900 mb-1">Delivered on</label>
                      <input
                        id="no-proof-delivered-on"
                        type="date"
                        value={paperDeliveredOn}
                        max={todayInBusinessTz()}
                        onChange={(e) => setPaperDeliveredOn(e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-amber-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                      />
                    </div>
                  </div>
              ) : undefined}
              // Shown whenever a receipt can be asked for, even when this screen cannot see the email.
              receipt={completionEvidence !== 'no_proof' ? { checked: emailOnComplete, onChange: setEmailOnComplete } : undefined}
              issue={completionIssue}
            />
          </div>

          {!isOnline && (
            <p role="alert" className="flex items-start gap-2 mb-4 text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
              <WifiOff className="w-4 h-4 mt-0.5 shrink-0" />
              No signal. A delivery can only be completed with signal; nothing is saved offline.
            </p>
          )}

          <div className="flex justify-end">
            <Button
              onClick={requestComplete}
              loading={completing}
              icon={<CheckCircle2 className="w-4 h-4" />}
            >
              {isPartialDelivery ? 'Complete (Partial)' : 'Complete Delivery'}
            </Button>
          </div>
        </SectionBand>
      )}

      {/* Remainders for completed partial deliveries */}
      {delivery.status === 'completed' && remainders.length > 0 && (
        <SectionBand
          id="delivery-remaining"
          icon={<RefreshCw className="w-5 h-5" />}
          title="Remaining Items"
          action={hasPendingRemainders && isAdminOrRep && (
            <Button
              size="sm"
              icon={<RefreshCw className="w-4 h-4" />}
              onClick={handleCreateFollowup}
              loading={creatingFollowup}
            >
              Create Follow-up Delivery
            </Button>
          )}
        >
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100">
                  <th className="px-4 py-3 text-left font-medium text-secondary">Product</th>
                  <th className="px-4 py-3 text-left font-medium text-secondary">Remaining</th>
                  <th className="px-4 py-3 text-left font-medium text-secondary">Status</th>
                </tr>
              </thead>
              <tbody>
                {remainders.map((rem) => (
                  <tr key={rem.id} className="border-b border-gray-50">
                    <td className="px-4 py-3 font-medium text-nav-dark">
                      {rem.product_name || 'Unknown'}
                    </td>
                    <td className="px-4 py-3 text-amber-600 font-medium">
                      {rem.quantity_remaining} {rem.unit_size || 'units'}
                    </td>
                    <td className="px-4 py-3">
                      <Badge
                        variant={rem.status === 'pending' ? 'warning' : rem.status === 'scheduled' ? 'info' : rem.status === 'fulfilled' ? 'success' : 'default'}
                        size="sm"
                      >
                        {rem.status}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </SectionBand>
      )}

      {/* Related Notes */}
      <RelatedNotes
        entityType={'delivery' as LinkedEntityType}
        entityId={id!}
        onCreateTask={() => setQuickTaskOpen(true)}
      />

      {/* Photos section */}
      <SectionBand
        id="delivery-photos"
        icon={<Camera className="w-5 h-5" />}
        title={`Delivery Photos${photos.length > 0 ? ` (${photos.length})` : ''}`}
        action={canUploadPhoto && countOrdinaryPhotos(photos) < MAX_ORDINARY_DELIVERY_PHOTOS && (
          <>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              onChange={handlePhotoUpload}
              className="hidden"
            />
            <Button
              variant="secondary"
              size="sm"
              icon={<Camera className="w-4 h-4" />}
              showChevron={false}
              onClick={() => fileInputRef.current?.click()}
              loading={uploadingPhoto}
            >
              Upload Photo
            </Button>
          </>
        )}
      >
        {photos.length === 0 ? (
          <p className="text-sm text-secondary text-center py-6">No photos uploaded</p>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
            {photos.map((photo) => (
              <div key={photo.id} className="relative group">
                <PrivatePhotoButton
                  bucket="delivery-photos"
                  path={deliveryPhotoPath(photo)}
                  alt={photo.caption || 'Delivery photo'}
                  viewerTitle={photo.caption || 'Delivery photo'}
                  className="w-full h-48 object-contain rounded-lg border border-gray-200 bg-gray-50 cursor-pointer"
                />
                {photo.caption && (
                  <p className="text-xs text-secondary mt-1 truncate">{photo.caption}</p>
                )}
              </div>
            ))}
          </div>
        )}
      </SectionBand>


      {/* Start Delivery Modal */}
      <StartDeliveryModal
        open={startModalOpen}
        onClose={() => setStartModalOpen(false)}
        onConfirm={handleStartDelivery}
        delivery={delivery}
        items={items.map((i) => ({
          id: i.id,
          product_name: (i.product as unknown as { product_name: string })?.product_name,
          quantity: i.quantity,
          unit_size: i.unit_size ?? undefined,
        }))}
        loading={confirming}
      />

      {delivery && (
        <FixDeliveryModal open={fixOpen} onClose={() => setFixOpen(false)} deliveryId={delivery.id} deliveryNumber={delivery.delivery_number} />
      )}
      {delivery && isAdmin && (
        <CorrectBrandsModal open={correctBrandsOpen} onClose={() => setCorrectBrandsOpen(false)} deliveryId={delivery.id} onDirtyChange={setCorrectionDirty} />
      )}

      {/* Void Delivery Modal */}
      <Modal open={voidOpen} onClose={() => setVoidOpen(false)} title="Void Completed Delivery">
        <div className="space-y-4">
          <div className="flex items-center gap-3 p-3 bg-red-50 rounded-lg">
            <RotateCcw className="w-5 h-5 text-red-600 shrink-0" />
            <p className="text-sm text-red-800">
              You are about to void delivery <strong>{delivery?.delivery_number}</strong>. This will:
              <ul className="mt-1 list-disc list-inside space-y-0.5">
                <li>Restore all inventory to the warehouse</li>
                <li>Reverse order item delivery quantities</li>
                <li>Delete delivery remainders from this delivery</li>
                <li>Cancel any draft invoices for this delivery or its order</li>
              </ul>
              <span className="block mt-2 font-semibold text-red-900">This action cannot be undone. If a posted invoice exists, the void is refused: try Fix Delivery, which undoes both together or tells you why it can't.</span>
            </p>
          </div>
          <div>
            <label className="block text-sm font-medium text-nav-dark mb-1">Void Reason <span className="text-red-500">*</span></label>
            <textarea
              value={voidReason}
              onChange={(e) => setVoidReason(e.target.value)}
              placeholder="Enter reason for voiding this delivery..."
              rows={3}
              className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green resize-none"
            />
          </div>
          <div className="flex justify-end gap-3 pt-2">
            <Button variant="ghost" onClick={() => setVoidOpen(false)}>Go Back</Button>
            <Button
              variant="danger"
              icon={<RotateCcw className="w-4 h-4" />}
              onClick={handleVoidDelivery}
              loading={voiding}
              disabled={!voidReason.trim()}
            >
              Void Delivery
            </Button>
          </div>
        </div>
      </Modal>

      {/* Cancel Modal */}
      <Modal open={cancelOpen} onClose={() => setCancelOpen(false)} title="Cancel Delivery">
        <div className="space-y-4">
          <div className="flex items-center gap-3 p-3 bg-red-50 rounded-lg">
            <Ban className="w-5 h-5 text-red-600 shrink-0" />
            <p className="text-sm text-red-800">
              You are about to cancel delivery <strong>{delivery.delivery_number}</strong>.
              The assigned driver will be notified.
              {delivery.status === 'completed' && (
                <span className="block mt-1 font-semibold">
                  This delivery was already completed. Cancelling will reverse all inventory changes and restore stock to the warehouse.
                </span>
              )}
            </p>
          </div>
          <div>
            <label className="block text-sm font-medium text-nav-dark mb-1">Cancel Reason</label>
            <textarea
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              placeholder="Enter reason for cancellation..."
              rows={3}
              className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green resize-none"
            />
          </div>
          <div className="flex justify-end gap-3 pt-2">
            <Button variant="ghost" onClick={() => setCancelOpen(false)}>Go Back</Button>
            <Button
              variant="danger"
              icon={<Ban className="w-4 h-4" />}
              onClick={handleCancel}
              loading={cancelling}
            >
              Cancel Delivery
            </Button>
          </div>
        </div>
      </Modal>

      <QuickTaskModal
        open={quickTaskOpen}
        onClose={() => setQuickTaskOpen(false)}
        entityType={'delivery' as LinkedEntityType}
        entityId={id!}
        prefillTitle={`Follow up: ${delivery.delivery_number}`}
        prefillContent={`Customer: ${customer?.farm_name || 'Unknown'}\nDriver: ${driver?.full_name || 'Unassigned'}\nDate: ${delivery.scheduled_date}`}
        prefillAssignee={delivery.assigned_driver || ''}
      />

      <ConfirmModal
        open={createInvoiceConfirmOpen}
        onClose={() => {
          if (!creatingInvoice) setCreateInvoiceConfirmOpen(false);
        }}
        onConfirm={() => { void handleCreateInvoice(); }}
        title={confirmIntent.scope !== 'new' ? 'Bill the rest of this delivery?' : 'Create an invoice for this delivery?'}
        message={confirmIntent.scope !== 'new'
          ? `This makes a draft invoice for the units of delivery ${delivery.delivery_number} not billed yet (${confirmIntent.rest ?? 'see the invoices card'}).${confirmIntent.scope === 'rest_order' ? ' This order has a whole-order invoice, so the draft bills every unbilled unit on the order.' : ''} If the billing changes before you confirm, nothing is drafted and the page asks you to reload.`
          : `This makes a draft invoice for completed delivery ${delivery.delivery_number}.`}
        confirmLabel={confirmIntent.scope !== 'new' ? 'Bill the rest' : 'Create invoice'}
        variant="info"
        loading={creatingInvoice}
      />

      {/* Reassign confirm modal */}
      <ConfirmModal
        open={reassignConfirmOpen}
        onClose={() => setReassignConfirmOpen(false)}
        onConfirm={handleReassign}
        title="Take This Delivery"
        message={`Take delivery ${delivery.delivery_number}? The current driver will be notified.`}
        confirmLabel="Take Delivery"
        variant="warning"
        loading={reassigning}
      />

      {completeConfirmModal}
    </div>
  );
}

// Style D phone layout for the driver view.
const DRIVER_STEPS = [
  { status: 'scheduled', label: 'Scheduled' },
  { status: 'in_progress', label: 'Started' },
  { status: 'completed', label: 'Completed' },
];
const DRIVER_MAIN_ACTION_CLASS =
  'flex h-14 w-full items-center justify-center gap-2 rounded-xl bg-crx-green font-heading text-xl font-bold text-white hover:bg-crx-green-hover disabled:opacity-50 transition-colors';

interface RelatedInvoice {
  id: string; invoice_number: string; invoice_date: string; status: string;
  total_amount_cents: number; order_id: string; delivery_id: string | null;
  invoice_type: string; deleted_at: string | null;
  /** Set on a Bill Split (or field split) group's invoices. */
  invoice_group_id: string | null;
  /** The invoice's customer (each payer has its own invoice on a Bill Split). */
  bill_to: string | null;
}

const RELATED_INVOICE_COLUMNS = 'id, invoice_number, invoice_date, status, total_amount_cents, order_id, delivery_id, invoice_type, deleted_at, invoice_group_id, customer:customers!invoices_customer_id_fkey(farm_name)';

/** Read-only, same RLS as the order read: invoices linked by delivery_id, or null (reported) when the read fails. */
async function fetchInvoicesByDelivery(deliveryId: string): Promise<Record<string, unknown>[] | null> {
  const { data, error } = await supabase.from('invoices').select(RELATED_INVOICE_COLUMNS).eq('delivery_id', deliveryId).is('deleted_at', null);
  if (error || !data) {
    Sentry.captureException(error ?? new Error('delivery invoices read returned no list'), { extra: { context: 'load_delivery_invoices_by_delivery', deliveryId } });
    return null;
  }
  return data as unknown as Record<string, unknown>[];
}

// The server keeps a driver it is not given, so picking "Unassigned" over the driver the form opened with asks it
// to clear that driver; it refuses (DRIVER_CHANGED) if the delivery has another driver by then (20270226163000).
// A form that opened with no driver never clears (a Take Delivery since then must survive its save).
type EditDeliveryResult = { brand_lines_dropped?: { old_delivery_item_id: string; product_id: string | null }[] };

// Refusals that mean the form showed an older delivery (driver changed, or the delivery started).
function isStaleEditFormError(error: { message?: string }): boolean {
  return /^(DRIVER_CHANGED|DRIVER_CLEAR_STARTED|Cannot edit delivery items once delivery is in progress)\b/.test(error.message ?? '');
}

// Send a driver only when the user changed it: an untouched list keeps whatever driver the delivery has now,
// so a stale form saving other fields never puts back a driver dispatch replaced (Taha, #2364).
// After an unconfirmed Unassigned the delivery may have no driver, so a picked driver is always sent.
function pickedDriverArg(chosen: string, atOpen: string, clearUnconfirmed: boolean): string | undefined {
  return chosen && (chosen !== atOpen || clearUnconfirmed) ? chosen : undefined;
}

function clearDriverArg(chosen: string, atOpen: string): { p_clear_driver?: true; p_expected_driver?: string } {
  return !chosen && atOpen ? { p_clear_driver: true, p_expected_driver: atOpen } : {};
}

/** The edit's line items: sent only for a scheduled delivery. */
function editItemsPayload(isScheduled: boolean, active: { order_item_id: string; product_id: string; quantity: number; unit_size?: string | null }[]) {
  return isScheduled
    ? active.map((i) => ({ order_item_id: i.order_item_id, product_id: i.product_id, quantity: i.quantity, unit_size: i.unit_size || null }))
    : null;
}

/** The order's invoices plus those linked by delivery_id, one row per invoice id, newest first. */
function mergeRelatedInvoices(byOrder: Record<string, unknown>[], byDelivery: Record<string, unknown>[]): RelatedInvoice[] {
  const byId = new Map<string, RelatedInvoice>();
  for (const row of [...byOrder, ...byDelivery]) {
    const inv = toRelatedInvoice(row);
    if (!byId.has(inv.id)) byId.set(inv.id, inv);
  }
  return [...byId.values()].sort((a, b) => b.invoice_date.localeCompare(a.invoice_date));
}

/** One row of the related-invoices read, with the invoice's customer as "Bill to". */
function toRelatedInvoice(inv: Record<string, unknown>): RelatedInvoice {
  return {
    id: inv.id as string,
    invoice_number: inv.invoice_number as string,
    invoice_date: inv.invoice_date as string,
    status: inv.status as string,
    total_amount_cents: Number(inv.total_amount_cents || 0),
    order_id: inv.order_id as string,
    delivery_id: inv.delivery_id as string | null,
    invoice_type: inv.invoice_type as string,
    deleted_at: inv.deleted_at as string | null,
    invoice_group_id: (inv.invoice_group_id as string | null | undefined) ?? null,
    bill_to: (inv.customer as { farm_name?: string | null } | null)?.farm_name ?? null,
  };
}

interface ConfirmIntent {
  deliveryId: string | null;
  scope: 'new' | 'rest_delivery' | 'rest_order';
  rest: string | null;
  cents: number | null;
  units: number | null;
}
const NO_CONFIRM_INTENT: ConfirmIntent = { deliveryId: null, scope: 'new', rest: null, cents: null, units: null };

/** A4: what an invoice leaves unbilled on this delivery; 'failed' when it could not be read. */
async function loadBillingRemainder(deliveryId: string): Promise<DeliveryBillingRemainder | null | 'failed'> {
  const { data, error } = await fetchDeliveryBillingRemainders([deliveryId]);
  if (error || !data) {
    Sentry.captureException(error, { extra: { context: 'load_delivery_billing_remainder', deliveryId } });
    return 'failed';
  }
  return data.get(deliveryId) ?? null;
}

/**
 * Every invoice on the delivery's sale (as the thread above shows), one link per row; this
 * delivery's own invoices carry a "This delivery" tag. Once completed it never disappears: with
 * nothing billing this delivery it says so (see UnbilledNote).
 */
function DeliveryInvoicesCard({ invoices, deliveryId, loading, unbilled, remainderUnknown }: {
  invoices: RelatedInvoice[];
  deliveryId: string;
  loading: boolean;
  unbilled: UnbilledNoteProps | null;
  remainderUnknown: boolean;
}) {
  return (
    <SectionCard id="delivery-invoices" icon={<FileText className="w-5 h-5" />} title="Invoices on this sale">
      <div className="px-4 py-3 md:px-5">
        {invoices.length > 0 && (
          <>
            <div aria-hidden="true" className="hidden xl:grid grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_7rem_6.5rem_1rem] gap-x-4 px-3 pb-2 text-xs font-medium text-secondary">
              <span>Invoice</span><span>Bill to</span><span className="text-right">Total</span><span>Status</span><span />
            </div>
            <ul className="divide-y divide-gray-100 border-t border-gray-100">
              {invoices.map((inv) => <InvoiceRow key={inv.id} invoice={inv} thisDelivery={inv.delivery_id === deliveryId} />)}
            </ul>
          </>
        )}
        {loading && <p role="status" className="text-sm text-secondary">Loading invoices…</p>}
        {unbilled && <div className={invoices.length > 0 ? 'mt-3' : ''}><UnbilledNote {...unbilled} /></div>}
        {remainderUnknown && !unbilled && (
          <p role="alert" className="mt-3 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-3 text-sm text-amber-900">
            <AlertTriangle className="mt-0.5 h-[18px] w-[18px] shrink-0" aria-hidden="true" />
            Could not check whether every delivered unit is billed. Refresh the page to check again.
          </p>
        )}
      </div>
    </SectionCard>
  );
}

interface UnbilledNoteProps {
  isAdmin: boolean;
  /** A4: an invoice bills this delivery only in part ("4 of 10 not billed ($160.00)"). */
  rest: string | null;
  billedOutsideCrxReason: string | null;
  createInvoice: 'offer' | 'split' | 'bill_split' | null;
  creating: boolean;
  onCreate: () => void;
}

/**
 * A completed delivery with no active CRX invoice. Billed outside CRX: the stored reason (admins only). Otherwise
 * an admin is told nothing is billed and gets Create invoice… under today's condition (or the
 * disabled split-billing button with its reason); others may not see every invoice (invoices RLS).
 */
function UnbilledNote({ isAdmin, rest, billedOutsideCrxReason, createInvoice, creating, onCreate }: UnbilledNoteProps) {
  const label = rest ? 'Bill the rest…' : 'Create invoice…';
  // The stored reason is admin-only, as before this card; others get the plain empty text below.
  if (isAdmin && billedOutsideCrxReason !== null) {
    return (
      <div className="flex items-start gap-3 rounded-lg border border-gray-200 bg-gray-50 px-3.5 py-3 text-sm text-nav-dark">
        <FileText className="mt-0.5 h-[18px] w-[18px] shrink-0 text-secondary" aria-hidden="true" />
        <p className="min-w-0 flex-1"><strong>Billed outside CRX.</strong> {billedOutsideCrxReason}</p>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-3 text-sm text-amber-900">
      <AlertTriangle className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
      {rest
        ? <p className="min-w-0 flex-1"><strong>Not fully billed.</strong> {rest}: the invoice bills fewer units than were delivered.</p>
        : isAdmin
        ? <p className="min-w-0 flex-1"><strong>No invoice yet.</strong> This delivery is complete but nothing has been billed.</p>
        : <p className="min-w-0 flex-1"><strong>No invoices you can see for this delivery.</strong> Ask the office whether it has been billed.</p>}
      {createInvoice === 'offer' && (
        <Button variant="secondary" size="sm" showChevron={false} onClick={onCreate} disabled={creating} className="min-h-11 md:min-h-0">
          {label}
        </Button>
      )}
      {createInvoice === 'bill_split' && (
        <p className="w-full text-xs">Billed per payer (Bill Split): void its Bill Split invoices, then Create invoice drafts it again in full.</p>
      )}
      {/* H5: the server would refuse this one. Show it disabled with the reason. */}
      {createInvoice === 'split' && (
        <span className="flex items-center gap-1">
          <Button variant="secondary" size="sm" showChevron={false} disabled className="min-h-11 md:min-h-0">{label}</Button>
          <HelpTip text={SPLIT_BILLING_BLOCK_REASON} />
        </span>
      )}
    </div>
  );
}

/** One invoice: a single link. Phone and tablet stack it; xl and up line it up as a table row. */
function InvoiceRow({ invoice, thisDelivery }: { invoice: RelatedInvoice; thisDelivery: boolean }) {
  return (
    <li>
      <Link
        to={`/invoices/${invoice.id}`}
        className="grid min-h-11 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 rounded-lg px-3 py-3 hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-crx-green xl:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_7rem_6.5rem_1rem]"
      >
        <span className="order-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 xl:order-none">
          <span className="truncate font-semibold text-crx-green">{invoice.invoice_number}</span>
          {thisDelivery && <span className="shrink-0 rounded-full bg-crx-green-light px-2 py-0.5 text-xs font-medium text-crx-green">This delivery</span>}
        </span>
        <span className="order-3 truncate text-secondary xl:order-none xl:text-nav-dark">{invoice.bill_to ?? ''}</span>
        <span className="order-2 text-right font-semibold tabular-nums text-nav-dark xl:order-none">{formatCentsMinus(invoice.total_amount_cents)}</span>
        <span className="order-4 justify-self-end xl:order-none xl:justify-self-start">
          <Badge variant={invoiceStatusBadge(invoice.status).variant} size="sm" normalCase>{invoiceStatusBadge(invoice.status).label}</Badge>
        </span>
        <ChevronRight className="hidden h-4 w-4 text-secondary xl:block" aria-hidden="true" />
      </Link>
    </li>
  );
}

/** The shared Style D section band with this screen's padded body. */
function SectionBand({ children, ...band }: ComponentProps<typeof SectionCard>) {
  return (
    <SectionCard {...band}>
      <div className="p-5">{children}</div>
    </SectionCard>
  );
}

const EVIDENCE_LABELS: Record<string, string> = {
  signature: 'On-screen signature',
  paper_ticket: 'Signed paper ticket (photo below)',
  left_at_site: 'No one present (drop-location photo below)',
};
// A value this screen does not know yet (a newer server) still gets a card, with a neutral label.
const UNKNOWN_EVIDENCE_LABEL = 'Recorded proof (type not shown here)';

/**
 * How a completed delivery was confirmed, shown on both layouts. Every evidence type gets a text
 * card, even when the signature image cannot be loaded. The signature image appears only for a
 * signature completion (or a legacy row from before completion_evidence existed).
 */
function CompletionProofCards({ delivery, signedSignatureUrl, signatureUrlFailed }: {
  delivery: Delivery;
  signedSignatureUrl: string | null;
  signatureUrlFailed: boolean;
}) {
  const [imageFailed, setImageFailed] = useState(false);
  const evidence = delivery.completion_evidence ?? null;
  // A voided delivery recorded without proof keeps its amber card, so that record stays visible.
  if (delivery.status !== 'completed' && !(delivery.status === 'voided' && evidence === 'no_proof')) return null;
  const strong = 'font-medium text-nav-dark';
  const completedLine = delivery.completed_at
    ? <p>Completed: {new Date(delivery.completed_at).toLocaleString()}</p>
    : null;

  if (evidence === 'no_proof') {
    return (
      <div className="rounded-xl p-5 border border-amber-300 bg-amber-50 text-sm text-amber-900 space-y-0.5">
        <h3 className="flex items-center gap-2 font-semibold mb-2 text-lg font-heading text-amber-900">
          <AlertTriangle className="w-5 h-5 shrink-0" /> Recorded without proof
        </h3>
        <p className="font-medium">Recorded by office: no customer signature or photo.</p>
        <p>Reason: <span className="font-medium whitespace-pre-wrap break-words">{delivery.completion_evidence_ref || '-'}</span></p>
        <p>Recorded by: <span className="font-medium">{delivery.completion_no_proof_by_name || '-'}</span></p>
        {delivery.completion_no_proof_at && <p>Recorded at: {new Date(delivery.completion_no_proof_at).toLocaleString()}</p>}
        {completedLine}
      </div>
    );
  }

  const box = 'bg-white rounded-xl p-5 border border-gray-200 shadow-card text-sm text-secondary';
  const title = 'text-lg font-semibold font-heading text-nav-dark mb-3';

  if (evidence && evidence !== 'signature') {
    return (
      <div className={`${box} space-y-0.5`}>
        <h3 className={title}>Proof of Delivery</h3>
        <p>Signed by: <span className={strong}>{delivery.signed_by || '-'}</span></p>
        <p>Confirmed by: <span className={strong}>{EVIDENCE_LABELS[evidence] ?? UNKNOWN_EVIDENCE_LABEL}</span></p>
        {completedLine}
      </div>
    );
  }

  // signature, or a legacy completion (NULL evidence) that has a signature on file.
  if (evidence !== 'signature' && !delivery.signature_url) return null;
  const showImage = !!signedSignatureUrl && !imageFailed;
  // Say it cannot be shown only once that is known: no file on record, the link failed, or the image failed.
  const imageUnavailable = imageFailed || signatureUrlFailed || !delivery.signature_url;
  return (
    <div className={box}>
      <h3 className={title}>Signature</h3>
      <div className="flex items-start gap-4 flex-wrap">
        {showImage ? (
          <img
            src={signedSignatureUrl}
            alt="Customer signature"
            onError={() => setImageFailed(true)}
            className="border border-gray-200 rounded-lg max-w-xs"
          />
        ) : imageUnavailable ? (
          <p className="text-amber-700">The signature image could not be shown here.</p>
        ) : (
          <p role="status" className="text-secondary">Loading signature...</p>
        )}
        <div className="space-y-0.5">
          <p>Signed by: <span className={strong}>{delivery.signed_by || '-'}</span></p>
          {evidence && <p>Confirmed by: <span className={strong}>{EVIDENCE_LABELS[evidence]}</span></p>}
          {completedLine}
        </div>
      </div>
    </div>
  );
}
