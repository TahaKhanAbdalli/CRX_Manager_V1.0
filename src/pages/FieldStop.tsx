/**
 * Field Mode — per-stop runner ("/my-route/:id").
 *
 * The guided, one-thing-per-screen flow for a single delivery stop. ADDITIVE:
 * reuses the existing delivery RPCs/components; never edits DeliveryDetail.tsx.
 *
 * Flow: status-driven entry (scheduled → Arrive; in_progress → Verify) →
 * Verify items (full/short) → Signature → Review & Complete (optional photo)
 * → Done. Completion mirrors DeliveryDetail.handleComplete exactly (same
 * rpcParams, signature upload, notifications, customer email, invoice surfacing).
 * Completing needs a signal (Goal 5, Mason 2026-10-15): nothing is queued offline,
 * and a signed paper ticket photo can stand in for the on-screen signature.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  MapPin, PlayCircle, WifiOff, Minus, Plus, AlertTriangle, ChevronRight,
  Camera, CheckCircle2, ClipboardCheck, Receipt,
} from 'lucide-react';
import PhoneHeader from '../components/ui/PhoneHeader';
import PinnedAction from '../components/ui/PinnedAction';
import { useLoadBoundSignature } from '../hooks/useLoadBoundSignature';
import { billSplitCompletion, billSplitFailedMessage } from '../lib/billSplitCompletion';
import { supabase, assertRpcResult, sanitizeError, checkMutationResult } from '../lib/db';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../components/ui/Toast';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { useIdempotencyKey } from '../hooks/useIdempotencyKey';
import { useLatestRef } from '../hooks/useLatestRef';
import { digestIntentPayload, getIdempotencyBindingRejection } from '../lib/idempotency';
import { hasSignal, NO_SIGNAL_MESSAGE } from '../lib/connectivity';
import { countOrdinaryPhotos, hasPaperTicketPhoto, hasLeftAtSitePhoto, MAX_ORDINARY_DELIVERY_PHOTOS, MAX_PAPER_TICKET_PHOTOS, MAX_LEFT_AT_SITE_PHOTOS, PAPER_TICKET_PHOTO_CAPTION, LEFT_AT_SITE_PHOTO_CAPTION, isValidPaperDeliveredOn, paperDeliveredAt, completedAtForKey } from '../lib/paperTicket';
import { buildLinesSeen, countTicketPhotosForLoad, fetchReceiptRecipient, LINES_CHANGED_ON_SERVER_MESSAGE, linesChangedOnServer, staleProofPhotoMessage, INVALID_SIGNATURE_MESSAGE, isLoadProofRefusal, isNetworkFailure, keptQuantity, LINES_LOADING_MESSAGE, type LineSeen, loadProofProblem, NOTHING_DELIVERED_MESSAGE, sameLinesSeen, SIGNATURE_LOAD_CHANGED_MESSAGE, isSignatureDataUrl, isSignatureImageMissing, evidencePhotoForLoad, reconcileFailedCompletion, signatureDigest, signatureImagePathFor, uploadSignatureImage } from '../lib/deliveryEvidence';
import type { DeliveryCompletionEvidence, DeliveryIssueType, ReceiptRecipient } from '../types';
import { compressImage } from '../lib/imageCompression';
import { todayInBusinessTz } from '../lib/dateUtils';
import { logActivity } from '../lib/activityLogger';
import { notifySavedDeliveryCompletion } from '../lib/notificationTriggers';
import { RECEIPT_COMPLETED_BY_EARLIER_ATTEMPT_MESSAGE, RECEIPT_NO_EMAIL_ON_FILE_MESSAGE } from '../lib/deliveryCompletionEmail';
import { Sentry } from '../lib/sentry';
import { fetchDriverFarms } from '../lib/driverFarms';
import PrivatePhoto from '../components/ui/PrivatePhoto';
import { deliveryPhotoPath } from '../lib/privatePhotos';
import { toSentryError } from '../lib/sentryError';
import ConfirmModal from '../components/ui/ConfirmModal';
import { useUnsavedChanges } from '../hooks/useUnsavedChanges';
import { useDeliveryBrands } from '../components/deliveries/useDeliveryBrands';
import { DeliveryBrandsPanel } from '../components/deliveries/DeliveryBrandPicker';
import { brandWarnings } from '../lib/deliveryBrands';
import { fetchNextRouteStopId, ROUTE_NO_SIGNAL_MESSAGE } from '../lib/routeStops';
import StopContactActions, { type StopCoords } from '../components/route/StopContactActions';
import StopSavedCopy, { type SavedStopCopy } from '../components/route/StopSavedCopy';
import CompletionProofFields, { EmailReceiptOption, ProofOption } from '../components/deliveries/CompletionProofFields';
import { ISSUE_TYPE_LABELS } from '../lib/deliveryIssueTypes';
import { dropTodaySnapshot, saveTodaySnapshot, savedCopyAfterFailure, stopSnapshotKey } from '../lib/todaySnapshot';

interface StopItem {
  id: string;
  quantity: number;
  order_item_id: string | null;
  product_id: string | null;
  product: { product_name: string | null } | null;
}

interface StopPhoto {
  id: string;
  storage_path: string | null;
  image_url: string;
  caption: string | null;
  uploaded_at?: string | null;
  lines_seen?: LineSeen[] | null;
}

// The stop's own delivery address as one line ('' when missing or unreadable), with its map pin when it has one.
async function readStopAddress(addressId: string): Promise<{ line: string; coords: StopCoords | null; error: unknown }> {
  const { data, error } = await supabase
    .from('customer_addresses')
    .select('address_line, city, state, zip, latitude, longitude')
    .eq('id', addressId)
    .maybeSingle();
  const a = (data ?? {}) as { address_line?: string | null; city?: string | null; state?: string | null; zip?: string | null; latitude?: number | null; longitude?: number | null };
  // No pin from a failed read: Navigate then falls back to the address text.
  const coords = !error && typeof a.latitude === 'number' && typeof a.longitude === 'number' ? { lat: a.latitude, lng: a.longitude } : null;
  // A missing site row is a failure too: the driver must not start a stop with no verified destination.
  return { line: [a.address_line, a.city, a.state, a.zip].filter(Boolean).join(', '), coords, error: error ?? (data ? null : new Error('stop address not found')) };
}

// An email of only spaces is no email, so the missing-email warning still shows (#2167).
const hasEmail = (email: string | null | undefined): boolean => !!email?.trim();

// Only an open stop sends a receipt on completion, so only it reads the receipt recipient: when the email is
// missing, or no contact name is loaded (a driver's farm lookup has none) so the Signed by step can offer it.
function needsRecipientLookup(del: StopDelivery): boolean {
  if (del.status !== 'scheduled' && del.status !== 'in_progress') return false;
  return !hasEmail(del.customer?.email) || !del.customer?.contact_name;
}

// A driver's stop never asks the customers table for the farm: withStopFarm fills it from the driver lookup (#2018).
function stopColumns(isDriver: boolean): string {
  const base = 'id, delivery_number, status, updated_at, customer_id, order_id, created_by, delivery_address_id, delivery_notes, assigned_driver';
  return isDriver ? base : `${base}, customer:customers(farm_name, email, contact_name, phone, shipping_address, billing_address)`;
}

// A stop with its own delivery address shows only that one, read later; otherwise the farm's shipping address,
// else billing, like the printed load sheet (Mason, 2026-11-21).
function farmAddressFor(del: StopDelivery, farm: { shipping_address?: string | null; billing_address?: string | null } | null | undefined): string {
  if (del.delivery_address_id) return '';
  return farm?.shipping_address?.trim() || farm?.billing_address?.trim() || '';
}

// The stop with a driver's view of its farm (#2018); throws when the lookup fails. Others keep the joined farm.
async function withStopFarm(del: StopDelivery, isDriver: boolean): Promise<{ del: StopDelivery; address: string }> {
  if (!isDriver) return { del, address: farmAddressFor(del, del.customer) };
  const farm = (await fetchDriverFarms([del.customer_id])).get(del.customer_id);
  const customer = farm ? { farm_name: farm.farm_name, email: farm.email, contact_name: null, phone: farm.phone } : null;
  return { del: { ...del, customer }, address: farmAddressFor(del, farm) };
}

interface StopDelivery {
  id: string;
  delivery_number: string | null;
  status: string;
  updated_at: string | null;
  customer_id: string;
  order_id: string | null;
  created_by: string | null;
  delivery_address_id: string | null;
  delivery_notes: string | null;
  assigned_driver: string | null;
  customer: {
    farm_name: string | null; email: string | null; contact_name: string | null; phone?: string | null;
    shipping_address?: string | null; billing_address?: string | null;
  } | null;
}

function toSavedStopCopy(del: StopDelivery, items: StopItem[], addressLine: string, addressCoords: StopCoords | null): SavedStopCopy {
  return {
    id: del.id, delivery_number: del.delivery_number, status: del.status, delivery_notes: del.delivery_notes,
    farm_name: del.customer?.farm_name ?? null, phone: del.customer?.phone ?? null,
    address_line: addressLine, address_coords: addressCoords,
    items: items.map((it) => ({ id: it.id, quantity: it.quantity, product_name: it.product?.product_name ?? null })),
  };
}

type Step = 'arrive' | 'verify' | 'sign' | 'review' | 'done';
const STEP_ORDER: Step[] = ['arrive', 'verify', 'sign', 'review', 'done'];

export default function FieldStop() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { profile } = useAuth();
  const isDriver = profile?.role === 'driver';
  const userIdRef = useLatestRef(profile?.id ?? null);
  // The load shape is fixed at first render: a role refresh must not reload and reset entered quantities (Sol #2165 r4).
  const [loadAsDriver] = useState(isDriver);
  const { toast } = useToast();
  const isOnline = useOnlineStatus();
  const confirmIdem = useIdempotencyKey('confirm_delivery', profile?.id || '');
  const completeIdem = useIdempotencyKey('complete_delivery', profile?.id || '');
  const completionNoticeIdem = useIdempotencyKey('notify_saved_delivery_completion', profile?.id || '');
  // Retry key -> the p_completed_at its first send carried (see completedAtForKey).
  const sentCompletedAt = useRef(new Map<string, string | undefined>());
  const fileInputRef = useRef<HTMLInputElement>(null);
  const paperTicketInputRef = useRef<HTMLInputElement>(null);
  const leftAtSiteInputRef = useRef<HTMLInputElement>(null);
  // Latest stop id the route is showing — older in-flight fetches bail (H3 stale guard).
  const activeStopIdRef = useRef<string | undefined>(undefined);
  // #2167: each fetchStop call's ticket; only the newest load of the same stop may act, so an older failed
  // farm lookup cannot send the driver back to My Route after a newer load succeeded.
  const stopLoadSeqRef = useRef(0);

  const [delivery, setDelivery] = useState<StopDelivery | null>(null);
  const [items, setItems] = useState<StopItem[]>([]);
  const [itemsError, setItemsError] = useState(false);
  const [photos, setPhotos] = useState<StopPhoto[]>([]);
  const [deliveryQtys, setDeliveryQtys] = useState<Record<string, number>>({});
  const [addressLine, setAddressLine] = useState<string>('');
  const [addressCoords, setAddressCoords] = useState<StopCoords | null>(null);
  const [findingNextStop, setFindingNextStop] = useState(false);
  const [loading, setLoading] = useState(true);
  // A failed load in a dead spot shows today's saved copy of this stop, read-only, instead of leaving the stop.
  const [savedCopy, setSavedCopy] = useState<{ stop: SavedStopCopy; savedAt: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [step, setStep] = useState<Step>('arrive');
  const [signedBy, setSignedBy] = useState('');
  const [noOnePresent, setNoOnePresent] = useState(false);
  const [signatureDataUrl, setSignatureDataUrl] = useState<string | null>(null);
  // Goal 5 paper fallback: a photo of the signed paper ticket replaces the on-screen signature.
  const [usePaperTicket, setUsePaperTicket] = useState(false);
  const [paperDeliveredOn, setPaperDeliveredOn] = useState(todayInBusinessTz());
  const [emailOnComplete, setEmailOnComplete] = useState(true);
  // A problem with the delivery (short, damaged, refused...), sent with the completion exactly as the delivery detail sends it.
  const [issueType, setIssueType] = useState<DeliveryIssueType>('none');
  const [issueNotes, setIssueNotes] = useState('');
  // The receipt address when the customer row is hidden from this driver (see fetchReceiptRecipient).
  const [receiptRecipient, setReceiptRecipient] = useState<ReceiptRecipient | null>(null);
  // What the completion response said about billing, for the Done step (the same data the toasts use).
  const [doneBilling, setDoneBilling] = useState<DoneBillingResult | null>(null);
  // Stop-to-stop navigation (Next Stop) reuses this page; never carry paper mode onto the next stop.
  // Also drop the previous stop's photos, so a failed load for this stop shows none
  // (fails closed) instead of letting the last stop's ticket photo pass the check. The receipt
  // box and the Done step's billing line start fresh, as on a stop opened from My Route.
  useEffect(() => {
    setSavedCopy(null);
    setUsePaperTicket(false); setNoOnePresent(false); setSignedBy(''); setSignatureDataUrl(null);
    setPaperDeliveredOn(todayInBusinessTz()); setPhotos([]); setEmailOnComplete(true); setDoneBilling(null);
    setIssueType('none'); setIssueNotes('');
  }, [id]);
  // Brand PR B (B-2): which brand went off the truck, saved before completion. Never blocks a completion.
  const brandState = useDeliveryBrands(id, !!delivery && delivery.id === id && (delivery.status === 'scheduled' || delivery.status === 'in_progress'));
  // Tied to the stop that raised it: on another stop it never shows, so its Complete anyway cannot act there.
  const [brandWarning, setBrandWarning] = useState<{ stopId: string; list: string[] } | null>(null);
  const brandWarningList = brandWarning && brandWarning.stopId === id ? brandWarning.list : [];
  const brandLeaveBlocker = useUnsavedChanges(brandState.dirty && step !== 'done');

  // Every photo-list read and local add takes a number; only the newest read may replace the list,
  // so a slow older read can never drop a photo added (or keep one removed) after it started.
  const photoSeqRef = useRef(0);
  const fetchPhotos = useCallback(async () => {
    if (!id) return;
    const seq = ++photoSeqRef.current;
    const { data, error } = await supabase
      .from('delivery_photos')
      .select('id, storage_path, image_url, caption, uploaded_at, lines_seen')
      .eq('delivery_id', id)
      .order('sort_order');
    if (activeStopIdRef.current !== id) return; // stale guard (H3)
    if (seq !== photoSeqRef.current) return; // a newer read or local add superseded this one
    if (error) {
      // Keep what is on screen. Clearing it would hide a paper-ticket photo that is
      // already saved and block completion until the stop is reopened.
      Sentry.captureException(error, { extra: { context: 'Field Mode photo list refresh failed' } });
      return;
    }
    setPhotos((data || []) as StopPhoto[]);
  }, [id]);

  // keepQtys: the driver's entered amounts, kept (within each reloaded line) after a load-proof refusal (Luna).
  const fetchStop = useCallback(async (keepQtys?: Record<string, number>) => {
    if (!id) return;
    // Stale-route guard (H3): on rapid stop-to-stop navigation an older in-flight
    // fetch must not overwrite the current stop's delivery/items/address/photos —
    // handleComplete submits against the live route id plus this component state.
    const seq = ++stopLoadSeqRef.current;
    const isStale = () => activeStopIdRef.current !== id || stopLoadSeqRef.current !== seq;
    setLoading(true);
    const { data, error } = await supabase
      .from('deliveries')
      .select(stopColumns(loadAsDriver))
      .eq('id', id)
      .maybeSingle();

    if (isStale()) return;
    // Only a lost connection shows today's saved copy. Any answer from the server (no row: reassigned or gone;
    // access denied) removes the copy, and the driver goes back to My Route.
    const showSavedCopyOrLeave = (failure: unknown) => {
      const saved = savedCopyAfterFailure<SavedStopCopy>(stopSnapshotKey(id), userIdRef.current, isNetworkFailure(failure));
      if (saved?.data?.id === id) {
        setSavedCopy({ stop: saved.data, savedAt: saved.savedAt });
        setLoading(false);
        return;
      }
      toast('error', 'Could not load this stop');
      navigate('/my-route');
    };
    if (error || !data) {
      if (error) Sentry.captureException(error, { tags: { source: 'fetch', page: 'field-stop' } });
      showSavedCopyOrLeave(error);
      return;
    }

    // A driver reads the farm through get_driver_customers (#2018), not the customers table.
    let farmFailure: unknown = null;
    const stop = await withStopFarm(data as unknown as StopDelivery, loadAsDriver).catch((farmErr: unknown) => {
      Sentry.captureException(farmErr, { tags: { source: 'fetch', page: 'field-stop' } });
      farmFailure = farmErr;
      return null;
    });
    if (isStale()) return;
    if (!stop) {
      showSavedCopyOrLeave(farmFailure);
      return;
    }
    const { del, address: farmAddress } = stop;
    setSavedCopy(null);
    setDelivery(del);
    // A stop with its own delivery address shows only that one (read below); otherwise the farm's address.
    setAddressLine(farmAddress);
    setAddressCoords(null);
    setReceiptRecipient(null);
    if (needsRecipientLookup(del)) {
      void fetchReceiptRecipient(del.id)
        .then((recipient) => { if (!isStale()) setReceiptRecipient(recipient); })
        .catch((recipientErr: unknown) => Sentry.captureException(recipientErr, { level: 'warning', tags: { source: 'fetch', page: 'field-stop-recipient' } }));
    }
    if (del.status === 'scheduled') setStep('arrive');
    else if (del.status === 'in_progress') setStep('verify');
    else {
      dropTodaySnapshot(stopSnapshotKey(id), userIdRef.current);
      toast('info', `This stop is ${del.status} — opening full detail`);
      navigate(`/deliveries/${del.id}`);
      return;
    }

    const { data: itemData, error: itemErr } = await supabase
      .from('delivery_items')
      .select('id, quantity, order_item_id, product_id, product:products(product_name)')
      .eq('delivery_id', id);
    if (isStale()) return;
    // Don't let a failed items query masquerade as "No items on this delivery".
    setItemsError(!!itemErr);
    if (itemErr) {
      Sentry.captureException(itemErr, { tags: { source: 'fetch', page: 'field-stop-items' } });
      toast('error', 'Could not load delivery items — refresh before completing');
    }
    const loaded = ((itemData || []) as unknown as StopItem[]);
    setItems(loaded);
    const initQtys: Record<string, number> = {};
    loaded.forEach((it) => { initQtys[it.id] = keptQuantity(keepQtys, it.id, it.quantity); });
    setDeliveryQtys(initQtys);

    let stopAddress = { line: farmAddress, coords: null as StopCoords | null, loaded: true };
    if (del.delivery_address_id) {
      const { line, coords, error: addrErr } = await readStopAddress(del.delivery_address_id);
      if (isStale()) return;
      if (addrErr) {
        Sentry.captureException(addrErr, { tags: { source: 'fetch', page: 'field-stop-address' } });
        toast('error', 'Could not load the stop address. Check the delivery before driving.');
      }
      setAddressLine(line);
      setAddressCoords(coords);
      stopAddress = { line, coords, loaded: !addrErr };
    }
    // Only a complete load replaces the saved copy, so a dead spot never shows a half-loaded stop.
    if (!itemErr && stopAddress.loaded) {
      saveTodaySnapshot(stopSnapshotKey(id), userIdRef.current ?? '', toSavedStopCopy(del, loaded, stopAddress.line, stopAddress.coords));
    }
    await fetchPhotos();
    setLoading(false);
  }, [id, navigate, toast, fetchPhotos, loadAsDriver, userIdRef]);

  useEffect(() => { activeStopIdRef.current = id; fetchStop(); }, [id, fetchStop]);
  // Leaving the screen ends this stop, so a slow reply (e.g. Next Stop) can no longer navigate the driver.
  useEffect(() => () => { activeStopIdRef.current = undefined; }, []);

  // After a successful Arrive, re-read deliveries.updated_at so an offline
  // completion snapshots the POST-arrive value. confirm_delivery bumps
  // updated_at; without this refresh, offlineSync would flag the driver's OWN
  // Arrive as a conflicting external edit and silently drop the queued
  // completion on reconnect.
  const syncAfterArrive = async () => {
    const { data: refreshed, error } = await supabase
      .from('deliveries').select('updated_at').eq('id', id!).maybeSingle();
    const ua = (refreshed as { updated_at?: string | null } | null)?.updated_at ?? null;
    if (error || !ua) {
      // Couldn't confirm the post-Arrive updated_at. Don't leave a STALE
      // (pre-Arrive) timestamp on the row — an offline completion would then
      // snapshot it and self-conflict on replay. Reload fully instead.
      if (error) Sentry.captureException(error, { tags: { source: 'fetch', page: 'field-stop-arrive-resync' } });
      await fetchStop();
      return;
    }
    setDelivery((prev) => (prev ? { ...prev, status: 'in_progress', updated_at: ua } : prev));
    setStep('verify');
  };

  // ── Arrive (confirm_delivery: scheduled → in_progress) ──────────────────
  const handleArrive = async () => {
    if (!delivery || !profile || !id) return;
    // Stale-route guard (H3): never act on a delivery from a different stop than
    // the route currently shows (rapid stop-to-stop switch mid-load).
    if (delivery.id !== id) { toast('error', 'This stop just changed — please retry'); return; }
    // confirm_delivery is never queued offline (complete_delivery needs an
    // in_progress stop and a queued confirm has no replay caller).
    if (!isOnline) {
      toast('error', 'Connect to the internet to start this stop');
      return;
    }
    setConfirming(true);
    try {
      const { data, error } = await supabase.rpc('confirm_delivery', {
        p_delivery_id: id,
        p_idempotency_key: confirmIdem.getKeyFor(id),
      });
      if (error) throw error;
      assertRpcResult(data, 'confirm_delivery');
      confirmIdem.resetKeyFor(id);
      toast('success', 'Delivery started');
      await syncAfterArrive();
    } catch (err: unknown) {
      const msg = sanitizeError(err);
      // Stale screen: stop was already started elsewhere — re-read + resume at Verify.
      if (/in_progress|already/i.test(msg)) await syncAfterArrive();
      else toast('error', msg);
    }
    setConfirming(false);
  };

  const updateQty = (itemId: string, qty: number, max: number) => {
    setDeliveryQtys((prev) => ({ ...prev, [itemId]: Math.max(0, Math.min(qty, max)) }));
  };

  const isPartial = items.some((it) => (deliveryQtys[it.id] ?? it.quantity) < it.quantity);
  // What complete_delivery checks before it completes (migration 20261022075000).
  const completionEvidence: DeliveryCompletionEvidence = noOnePresent ? 'left_at_site' : usePaperTicket ? 'paper_ticket' : 'signature';
  // An email of only spaces is no email, so the missing-email warning still shows (#2167).
  const receiptEmail = delivery?.customer?.email?.trim() || receiptRecipient?.email?.trim() || null;
  // The lines on screen with their delivered amounts: the signature and the ticket photo are bound to
  // them (20270309170000). Null until the stop's lines are loaded.
  const currentLinesSeen = useMemo(
    () => (items.length ? buildLinesSeen(items, (it) => deliveryQtys[it.id] ?? it.quantity) : null),
    [items, deliveryQtys],
  );
  const currentLinesSeenRef = useLatestRef(currentLinesSeen);
  // The ticket photo sent (the newest taken for these lines, else the newest) counts only when it was taken for these lines and amounts (one without lines never does).
  const ticketPhoto = evidencePhotoForLoad(photos, PAPER_TICKET_PHOTO_CAPTION, currentLinesSeen);
  const ticketPhotoLines = ticketPhoto?.lines_seen;
  const ticketPhotoMatchesLoad = sameLinesSeen(ticketPhotoLines, currentLinesSeen);
  // The drop-location photo is bound the same way (Mason, 2026-11-25).
  const leftPhoto = evidencePhotoForLoad(photos, LEFT_AT_SITE_PHOTO_CAPTION, currentLinesSeen);
  const leftPhotoLines = leftPhoto?.lines_seen;
  const leftPhotoMatchesLoad = sameLinesSeen(leftPhotoLines, currentLinesSeen);
  const evidencePhotoLines = completionEvidence === 'left_at_site' ? leftPhotoLines : ticketPhotoLines;
  const sig = useLoadBoundSignature(signatureDataUrl, setSignatureDataUrl, currentLinesSeen);
  // The proof the chosen path needs is in place (the server checks it again).
  const evidenceReady = completionEvidence === 'left_at_site'
    ? leftPhotoMatchesLoad
    : completionEvidence === 'paper_ticket'
      ? ticketPhotoMatchesLoad && isValidPaperDeliveredOn(paperDeliveredOn)
      : !!signatureDataUrl;
  // What the driver can still edit while the signal check runs; compared after the check.
  const completionInputs = JSON.stringify([signedBy, deliveryQtys, usePaperTicket, noOnePresent, paperDeliveredOn, signatureDataUrl, emailOnComplete, issueType, issueNotes]);
  const completionInputsRef = useLatestRef(completionInputs);
  // Under 0.01 counts as nothing delivered, as on the server (DELIVERY_NOTHING_DELIVERED).
  const hasAnyQty = items.some((it) => (deliveryQtys[it.id] ?? it.quantity) >= 0.01);

  // ── Photo upload (copied/adapted from DeliveryDetail.handlePhotoUpload) ──
  const handlePhotoUpload = async (e: React.ChangeEvent<HTMLInputElement>, caption?: string) => {
    const files = e.target.files;
    if (!files || files.length === 0 || !profile || !id) return;
    if (!caption && countOrdinaryPhotos(photos) + files.length > MAX_ORDINARY_DELIVERY_PHOTOS) {
      toast('error', 'Maximum 10 photos per delivery');
      return;
    }
    // A ticket or drop-location photo is bound to the lines on screen, so it waits until they are loaded (Luna).
    if ((caption === PAPER_TICKET_PHOTO_CAPTION || caption === LEFT_AT_SITE_PHOTO_CAPTION) && !currentLinesSeen) { toast('error', LINES_LOADING_MESSAGE); return; }
    if (caption === PAPER_TICKET_PHOTO_CAPTION && countTicketPhotosForLoad(photos, currentLinesSeen) + files.length > MAX_PAPER_TICKET_PHOTOS) {
      toast('error', 'Maximum 2 ticket photos for these products and amounts');
      return;
    }
    if (caption === LEFT_AT_SITE_PHOTO_CAPTION && countTicketPhotosForLoad(photos, currentLinesSeen, LEFT_AT_SITE_PHOTO_CAPTION) + files.length > MAX_LEFT_AT_SITE_PHOTOS) {
      toast('error', 'Maximum 2 drop-location photos for these products and amounts');
      return;
    }
    setUploadingPhoto(true);
    let uploadCount = 0;
    // A signed-ticket or drop-location photo is saved with the lines and amounts on screen when it was taken (20270309170000).
    const linesAtPhoto = caption === PAPER_TICKET_PHOTO_CAPTION || caption === LEFT_AT_SITE_PHOTO_CAPTION ? currentLinesSeen : null;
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
        const { data: urlData } = supabase.storage.from('delivery-photos').getPublicUrl(storagePath);
        const photoResult = await supabase.from('delivery_photos').insert({
          delivery_id: id,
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
        // Show the saved row now, so the list does not depend on the refresh read below.
        const inserted = (photoResult.data || []) as StopPhoto[];
        if (activeStopIdRef.current === id) {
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
      await fetchPhotos();
    }
    setUploadingPhoto(false);
    if (fileInputRef.current) fileInputRef.current.value = '';
    if (paperTicketInputRef.current) paperTicketInputRef.current.value = '';
    if (leftAtSiteInputRef.current) leftAtSiteInputRef.current.value = '';
  };

  // ── Complete (mirrors DeliveryDetail.handleComplete) ────────────────────
  const requestComplete = () => {
    if (!signedBy.trim()) { toast('error', 'Enter who signed for the delivery'); return; }
    if (!hasAnyQty) { toast('error', NOTHING_DELIVERED_MESSAGE); return; }
    if (usePaperTicket && !hasPaperTicketPhoto(photos)) { toast('error', 'Take a photo of the signed paper ticket before completing'); return; }
    if (usePaperTicket && !isValidPaperDeliveredOn(paperDeliveredOn)) { toast('error', 'Enter the delivery date from the paper ticket (today or earlier)'); return; }
    if (completionEvidence === 'left_at_site' && !hasLeftAtSitePhoto(photos)) { toast('error', 'Take a photo of where the delivery was left before completing'); return; }
    if (completionEvidence === 'signature' && !signatureDataUrl) { toast('error', 'Have the customer sign on screen, or use a paper ticket'); return; }
    if (completionEvidence === 'signature' && !isSignatureDataUrl(signatureDataUrl)) { toast('error', INVALID_SIGNATURE_MESSAGE); return; }
    const proofProblem = loadProofProblem(completionEvidence, currentLinesSeen, sig.signedLines, evidencePhotoLines);
    if (proofProblem) { sig.reportProofProblem(proofProblem); return; }
    // A missing or mismatched brand only warns (Mason, 2026-11-09).
    const warnings = brandWarnings(brandState.brands, brandState.drafts, deliveryQtys);
    if (warnings.length > 0) { setBrandWarning({ stopId: id!, list: warnings }); return; }
    void handleComplete();
  };

  // Claimed synchronously before the first await, so a second tap can never start a second attempt.
  const submitClaimRef = useRef(false);
  const handleComplete = async () => {
    if (submitClaimRef.current) return;
    submitClaimRef.current = true;
    try {
      await runComplete();
    } catch (error: unknown) {
      // Only a follow-up after a confirmed completion can land here (the call itself is handled).
      Sentry.captureException(error, { level: 'warning', extra: { context: 'Field Mode completion follow-up failed after the delivery completed' } });
    } finally {
      submitClaimRef.current = false;
      setCompleting(false);
    }
  };

  const runComplete = async () => {
    if (!delivery || !profile || !id) return;
    // Stale-route guard (H3): a fast stop-to-stop switch must never complete the
    // WRONG stop — the route id is fresh but component state could still lag.
    if (delivery.id !== id) { toast('error', 'This stop just changed — please retry'); return; }
    if (completionEvidence === 'signature' && !isSignatureDataUrl(signatureDataUrl)) { toast('error', INVALID_SIGNATURE_MESSAGE); return; }
    // Caught here, before the signature image is uploaded: nothing delivered, or proof taken for other lines or amounts.
    if (!hasAnyQty) { toast('error', NOTHING_DELIVERED_MESSAGE); setStep('verify'); return; }
    const signedLinesAtSubmit = completionEvidence === 'signature' ? sig.signedLines : null;
    const proofProblem = loadProofProblem(completionEvidence, currentLinesSeen, signedLinesAtSubmit, evidencePhotoLines);
    if (proofProblem) { sig.reportProofProblem(proofProblem); return; }
    setCompleting(true);

    const quantitiesJson = isPartial
      ? Object.fromEntries(items.map((it) => [it.id, deliveryQtys[it.id] ?? it.quantity]))
      : null;
    const evidencePhoto = completionEvidence === 'paper_ticket'
      ? ticketPhoto
      : completionEvidence === 'left_at_site' ? leftPhoto : undefined;
    const intentParams = {
      p_delivery_id: id,
      p_signed_by: signedBy,
      p_performed_by: profile.id,
      ...(quantitiesJson ? { p_quantities: quantitiesJson } : {}),
      // The issue as the delivery detail sends it (DeliveryDetail runComplete): nothing when none is reported.
      ...(issueType !== 'none' ? { p_issue_type: issueType } : {}),
      ...(issueNotes.trim() ? { p_issue_notes: issueNotes.trim() } : {}),
      ...(usePaperTicket && paperDeliveredAt(paperDeliveredOn) ? { p_completed_at: paperDeliveredAt(paperDeliveredOn) } : {}),
      p_evidence: completionEvidence,
      // KI-25: the receipt is recorded in the same save and emailed by the server (send-delivery-receipts),
      // so a dropped signal can no longer lose it.
      ...(emailOnComplete ? { p_email_receipt: true } : {}),
      // The exact photo the screen shows as saved (the signature's reference comes from the key).
      ...(evidencePhoto ? { p_evidence_ref: evidencePhoto.id } : {}),
      // The lines the customer signed for (part of the key's scope: another list is a new attempt).
      ...(signedLinesAtSubmit ? { p_lines_seen: signedLinesAtSubmit } : {}),
    };
    // check_idempotency replays by key and operation only: bind the key to this exact
    // payload (stop, signer, quantities, issue, ticket date) so an edited retry, or another
    // stop, mints a fresh key. complete_delivery refuses an already-completed delivery.
    // Fingerprint the date the driver chose, not the completion time derived from it:
    // "today" sends no p_completed_at but becomes a past date after midnight, and an
    // exact retry across midnight must keep its key to replay the saved result.
    // complete_delivery replays on the key alone, so the scope uses the collision-resistant
    // SHA-256 digest (digestIntentPayload), never the 64-bit FNV fingerprint (see idempotency.ts).
    const completeScope = `complete:${await digestIntentPayload({
      ...intentParams,
      p_completed_at: undefined,
      delivered_on: usePaperTicket ? paperDeliveredOn : null,
      // A re-drawn signature is a new attempt: new key, new signature file.
      signature_digest: completionEvidence === 'signature' && signatureDataUrl ? await signatureDigest(signatureDataUrl) : null,
    })}`;
    const idemKey = completeIdem.getKeyFor(completeScope);
    // The server accepts only the image at the path it derives from this key; a retry of the key reuses it.
    const signaturePath = completionEvidence === 'signature' ? await signatureImagePathFor(id, idemKey) : undefined;
    const rpcParams = { ...intentParams, ...(signaturePath ? { p_evidence_ref: signaturePath } : {}), p_idempotency_key: idemKey };

    // Goal 5: completing a delivery needs a signal. Nothing is queued to sync later;
    // without a reachable server the stop stays exactly as it was.
    if (!(await hasSignal())) {
      toast('error', NO_SIGNAL_MESSAGE);
      return;
    }
    // Unsaved brand choices are saved first. Anything not saved (left out, refused, overtaken, or brands not
    // loaded) completes anyway as "not confirmed", which lands on the office's list. The seq is not part of the
    // completion's key: a retry replays on the key.
    const brandBaseSeq = await brandState.saveForCompletion();
    // The checks above can take a few seconds; re-check the stop did not change meanwhile.
    // These checks gate only the DISPATCH: once the call is sent, its result is always reconciled.
    const stillSameAttempt = () => {
      if (activeStopIdRef.current !== id) { toast('error', 'This stop just changed — please retry'); return false; }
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
    // The office may have changed the lines since this screen loaded them, and an "all full" completion sends no
    // amounts: check the server's lines before sending, so proof taken for the screen's lines never completes
    // the office's (Sol on #2614, HIGH 1).
    let serverLinesChanged: boolean;
    try {
      serverLinesChanged = await linesChangedOnServer(id, items);
    } catch (linesErr) {
      Sentry.captureException(toSentryError(linesErr), { level: 'warning', extra: { context: 'Field Mode line check before completion failed' } });
      toast('error', 'Could not check the products on this stop. The delivery was not completed; try again.');
      return;
    }
    if (serverLinesChanged) {
      toast('error', LINES_CHANGED_ON_SERVER_MESSAGE);
      sig.clearSignature();
      await fetchStop(deliveryQtys);
      if (activeStopIdRef.current === id) setStep('verify');
      return;
    }
    if (!stillSameAttempt()) return;
    // The server completes only once this attempt's signature image is saved, so it goes up first.
    // A failed upload does not stop the call: after a lost reply the earlier attempt may already have
    // completed the stop (storage then refuses the re-upload). The same key replays that completion,
    // or the server refuses SIGNATURE_IMAGE_MISSING and nothing changes.
    let signatureUploadError: unknown = null;
    if (signaturePath && signatureDataUrl) {
      try {
        await uploadSignatureImage(signaturePath, signatureDataUrl);
      } catch (sigErr) {
        signatureUploadError = sigErr;
        Sentry.captureException(toSentryError(sigErr), { level: 'warning', extra: { context: 'Field Mode signature upload before completion failed; sending the completion anyway' } });
      }
      if (!stillSameAttempt()) return;
    }

    // Sends this attempt exactly: the same inputs and key every time (a lost-reply replay included).
    // Retires the key on a confirmed result, a binding refusal, or SIGNATURE_IMAGE_MISSING (this key's
    // image is not saved and never will be under it, so the next tap is a fresh attempt).
    const sendCompletion = async (): Promise<unknown> => {
      // Work out the completion time on the first send, after the signal and route checks: if midnight
      // passed during them, a ticket dated "today" is now a past date and must carry its own timestamp.
      const { data, error: rpcError } = await supabase.rpc('complete_delivery', {
        ...rpcParams,
        p_record_completion_notice: true,
        p_brand_base_seq: brandBaseSeq,
        // A retry of this key resends the first send's value (completedAtForKey).
        p_completed_at: completedAtForKey(sentCompletedAt.current, rpcParams.p_idempotency_key, () => (
          usePaperTicket ? paperDeliveredAt(paperDeliveredOn) : undefined)),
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
    // An error toast for a stop the driver has already left names it.
    const forThisStop = (message: string) => (activeStopIdRef.current === id ? message : `Delivery ${delivery.delivery_number}: ${message}`);

    // The success path: toasts, activity, notifications and the receipt. Also run after a lost reply
    // whose identical replay returned the saved result.
    const finishCompleted = async (result: unknown) => {
      // The signature image went up before the call; the server recorded signature_url itself.
      const autoInvoice = result as { auto_invoice?: { invoice_number?: string } } | null;
      // A Bill Split drafts one invoice per payer and no auto_invoice; name them all.
      const billSplit = billSplitCompletion(result);
      const invoiceNum = autoInvoice?.auto_invoice?.invoice_number || billSplit.numbers.join(', ') || null;
      const plural = billSplit.numbers.length > 1;
      // Only the stop still on screen shows the Done step; the follow-ups below run regardless.
      const stillOnStop = activeStopIdRef.current === id;
      const autoNumber = autoInvoice?.auto_invoice?.invoice_number;
      if (stillOnStop) setDoneBilling({ numbers: autoNumber ? [autoNumber] : billSplit.numbers, failed: billSplit.failed });
      if (billSplit.failed) {
        toast('warning', forThisStop(billSplitFailedMessage(profile.role)));
      } else toast('success', invoiceNum
        ? `Delivery completed${isPartial ? ' (partial)' : ''}. Draft invoice${plural ? 's' : ''} ${invoiceNum} created.`
        : `Delivery completed${isPartial ? ' (partial)' : ''}`);

      logActivity({
        event: 'delivery_completed',
        description: `Delivery ${delivery.delivery_number} completed${isPartial ? ' (partial)' : ''}${completionEvidence === 'paper_ticket' ? ' (signed paper ticket photo)' : completionEvidence === 'left_at_site' ? ' (no one present; drop-location photo)' : ' (on-screen signature)'}${invoiceNum ? ` — draft invoice ${invoiceNum}` : ''} via Field Mode`,
        performedBy: profile.id,
        entityType: 'delivery',
        entityId: delivery.id,
        customerId: delivery.customer_id,
      });

      // From a driver the server sends no admin or commission alerts (notif_insert, 20260707010000,
      // always refused those browser writes); a remainder reaches the delivery's creator only when that
      // creator is this driver (20270315140000), so a sales rep who created it gets nothing.
      await notifySavedDeliveryCompletion(delivery.id, idemKey, completionNoticeIdem.getKeyFor(idemKey));

      // KI-25: the receipt was recorded with the completion; the server emails it (or lists it for the office).
      if (emailOnComplete && !receiptEmail) toast('warning', RECEIPT_NO_EMAIL_ON_FILE_MESSAGE);
      // A completed stop is no longer on today's route: its saved copy goes too.
      dropTodaySnapshot(stopSnapshotKey(id), profile.id);

      if (stillOnStop) setStep('done');
    };

    let result: unknown;
    try {
      result = await sendCompletion();
    } catch (error: unknown) {
      // Any replay-binding refusal (another request's or person's key, or a receipt that can never be
      // used) or SIGNATURE_IMAGE_MISSING retired the key in sendCompletion; nothing ran for THIS
      // request. Otherwise the key is still held: the reply may have been lost after a commit.
      const keyHeld = !getIdempotencyBindingRejection(error) && !isSignatureImageMissing(error);
      Sentry.captureException(error, { tags: { source: 'critical_action', action: 'complete_delivery' } });
      // Reconcile with the server for THIS stop. Completed with the key still held: resend the
      // identical call, which replays the saved result, and run the normal success path.
      const outcome = await reconcileFailedCompletion({ deliveryId: id, keyHeld, resend: sendCompletion, context: 'Field Mode' });
      if (outcome.kind === 'replayed') {
        await finishCompleted(outcome.result);
        return;
      }
      if (outcome.kind === 'completed_not_replayed') {
        toast('error', forThisStop(RECEIPT_COMPLETED_BY_EARLIER_ATTEMPT_MESSAGE));
      } else {
        toast('error', forThisStop(sanitizeError(error)));
        // The upload had already failed for a reason other than the signal: say what it was.
        if (isSignatureImageMissing(error) && signatureUploadError && !isNetworkFailure(signatureUploadError)) {
          toast('error', forThisStop(sanitizeError(signatureUploadError)));
        }
      }
      if (activeStopIdRef.current !== id) return;
      // A completion that already committed must show as completed, not as a stale form. Only the
      // status was read: a full reload would reset the driver's edited quantities, which a retry would
      // then send as full. Still open: refresh the photos (a refused photo may be gone).
      if (outcome.kind === 'completed_not_replayed' || outcome.kind === 'closed') await fetchStop(); // opens the completed delivery
      else if (outcome.kind === 'open' && isLoadProofRefusal(error)) {
        // Nothing delivered, or the proof is not for this load: clear the signature, reload the stop's
        // lines and photos and go back to the quantity step. No automatic retry.
        sig.clearSignature();
        await fetchStop(deliveryQtys);
        if (activeStopIdRef.current === id) setStep('verify');
      } else if (outcome.kind === 'open') await fetchPhotos();
      return;
    }
    await finishCompleted(result);
  };

  // Next Stop opens the next open stop on today's route, in My Route's order; none left (or no signal) goes to My Route.
  const goToNextStop = async () => {
    if (!id) return;
    setFindingNextStop(true);
    let nextStopId: string | null = null;
    try {
      nextStopId = await fetchNextRouteStopId(id);
    } catch (nextErr) {
      Sentry.captureException(nextErr, { tags: { source: 'fetch', page: 'field-stop-next' } });
    }
    setFindingNextStop(false);
    if (activeStopIdRef.current !== id) return; // the driver already left this stop
    navigate(nextStopId ? `/my-route/${nextStopId}` : '/my-route');
  };

  if (savedCopy) {
    return (
      <StopSavedCopy
        stop={savedCopy.stop}
        savedAt={savedCopy.savedAt}
        retrying={loading}
        onRetry={() => void fetchStop()}
        onBack={() => navigate('/my-route')}
      />
    );
  }
  if (loading) {
    return (
      <div className="max-w-2xl mx-auto">
        <div className="-mx-4 -mt-4 h-36 bg-nav-dark md:mx-0 md:mt-0 md:rounded-xl" />
        <div className="mt-4 h-40 bg-gray-100 rounded-xl animate-pulse" />
      </div>
    );
  }
  if (!delivery) return null;

  const farmName = delivery.customer?.farm_name || 'Unknown customer';
  // The farm's contact on file, offered as a one-tap Signed by name (the driver can still type another).
  const contactName = (delivery.customer?.contact_name || receiptRecipient?.contactName || '').trim();
  const shortCount = items.filter((it) => (deliveryQtys[it.id] ?? it.quantity) < it.quantity).length;

  return (
    <div className="phone-touch max-w-2xl mx-auto">
      <PhoneHeader
        title={farmName}
        eyebrow={delivery.delivery_number}
        back={{ label: 'My Route', onClick: () => navigate('/my-route') }}
        steps={{ labels: STEP_LABELS, current: STEP_ORDER.indexOf(step) }}
        className="-mx-4 -mt-4 mb-4 md:mx-0 md:mt-0 md:rounded-xl"
      />

      {!isOnline && step !== 'done' && (
        <div role="status" className="mb-3 flex items-start gap-2 rounded-lg border-l-4 border-amber-500 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <WifiOff className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <p>
            {ROUTE_NO_SIGNAL_MESSAGE}
            {step !== 'arrive' && ' If the customer is signing now, use a paper ticket, then complete here once you have signal.'}
          </p>
        </div>
      )}

      {step === 'arrive' && (
        <>
          <div className="bg-white border border-gray-200 rounded-xl overflow-hidden divide-y divide-gray-100">
            {addressLine && (
              <p className="flex items-start gap-2 px-4 py-3 text-base text-nav-dark">
                <MapPin className="w-5 h-5 mt-0.5 text-crx-green shrink-0" aria-hidden="true" /> {addressLine}
              </p>
            )}
            <StopContactActions phone={delivery.customer?.phone} address={addressLine} coords={addressCoords} />
            {delivery.delivery_notes && (
              <p className="bg-amber-50 border-l-4 border-amber-500 px-4 py-3 text-base text-amber-900 whitespace-pre-wrap break-words">{delivery.delivery_notes}</p>
            )}
            {!addressLine && !delivery.delivery_notes && (
              <p className="px-4 py-3 text-sm text-secondary">Tap Start Delivery when you arrive.</p>
            )}
          </div>
          <PinnedAction className={DESKTOP_INLINE} onClick={handleArrive} disabled={confirming || !isOnline}>
            <PlayCircle className="w-6 h-6" aria-hidden="true" />
            {confirming ? 'Starting…' : "I'm Here — Start Delivery"}
          </PinnedAction>
        </>
      )}

      {step === 'verify' && (
        <>
          <h2 className="font-heading text-lg font-semibold text-nav-dark mb-2">Confirm what's being delivered</h2>
          <ul className="bg-white border border-gray-200 rounded-xl overflow-hidden divide-y divide-gray-100">
            {items.map((it) => {
              const delivered = deliveryQtys[it.id] ?? it.quantity;
              const short = delivered < it.quantity;
              const name = it.product?.product_name || 'Product';
              return (
                <li key={it.id} className={`px-4 py-3 ${short ? 'bg-amber-50 border-l-4 border-amber-500' : ''}`}>
                  <p className="font-semibold text-nav-dark break-words">{name}</p>
                  <div className="mt-2 flex items-center justify-between gap-3">
                    <div className="min-w-0 text-sm">
                      <p className="text-secondary">Ordered {it.quantity}</p>
                      {short && (
                        <p className="flex items-center gap-1 font-medium text-amber-800">
                          <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" /> {it.quantity - delivered} short → remainder
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button type="button" aria-label="Decrease quantity" onClick={() => updateQty(it.id, delivered - 1, it.quantity)} className={STEPPER_BUTTON}><Minus className="w-6 h-6" aria-hidden="true" /></button>
                      <input
                        type="number"
                        inputMode="decimal"
                        step="any"
                        min={0}
                        max={it.quantity}
                        value={delivered}
                        onChange={(e) => updateQty(it.id, parseFloat(e.target.value) || 0, it.quantity)}
                        aria-label={`Delivered quantity for ${it.product?.product_name || 'item'}`}
                        className="h-12 w-20 rounded-xl border border-gray-300 bg-white text-center font-heading text-[1.75rem] font-bold tabular-nums text-nav-dark"
                      />
                      <button type="button" aria-label="Increase quantity" onClick={() => updateQty(it.id, delivered + 1, it.quantity)} className={STEPPER_BUTTON}><Plus className="w-6 h-6" aria-hidden="true" /></button>
                    </div>
                  </div>
                </li>
              );
            })}
            {items.length === 0 && (
              <li className="text-sm text-center px-4 py-6">
                {itemsError
                  ? <span className="text-amber-800">Could not load items — refresh before completing.</span>
                  : <span className="text-secondary">No items on this delivery.</span>}
              </li>
            )}
          </ul>
          <div className="mt-4"><DeliveryBrandsPanel state={brandState} busy={completing} /></div>
          {!hasAnyQty && <p className="text-sm text-amber-800 mt-3 text-center">At least one item needs a delivered quantity of at least 0.01.</p>}
          <PinnedAction className={DESKTOP_INLINE} disabled={!hasAnyQty} onClick={() => setStep('sign')}>
            {isPartial ? 'Continue with Partial' : 'All Full — Continue'}
            <ChevronRight className="w-6 h-6" aria-hidden="true" />
          </PinnedAction>
        </>
      )}

      {step === 'sign' && (
        <>
          <div className="bg-white border border-gray-200 rounded-xl p-4">
            <input ref={paperTicketInputRef} type="file" accept="image/*" capture="environment" onChange={(e) => handlePhotoUpload(e, PAPER_TICKET_PHOTO_CAPTION)} className="hidden" />
            <input ref={leftAtSiteInputRef} type="file" accept="image/*" capture="environment" onChange={(e) => handlePhotoUpload(e, LEFT_AT_SITE_PHOTO_CAPTION)} className="hidden" />
            <CompletionProofFields
              idPrefix="stop"
              signedBy={signedBy}
              onSignedByChange={setSignedBy}
              signerLocked={noOnePresent}
              contactName={contactName}
              usePaperTicket={usePaperTicket}
              onUsePaperTicketChange={setUsePaperTicket}
              showPaperTicketOption={!noOnePresent}
              paperTicket={{
                hasPhoto: ticketPhotoMatchesLoad,
                staleMessage: hasPaperTicketPhoto(photos) ? staleProofPhotoMessage(ticketPhotoLines, 'ticket') : undefined,
                deliveredOn: paperDeliveredOn,
                onDeliveredOnChange: setPaperDeliveredOn,
                onTakePhoto: () => paperTicketInputRef.current?.click(),
                takePhotoDisabled: uploadingPhoto || !isOnline || !currentLinesSeen || countTicketPhotosForLoad(photos, currentLinesSeen) >= MAX_PAPER_TICKET_PHOTOS,
                uploading: uploadingPhoto,
              }}
              onSignatureChange={sig.onSignatureChange}
              signatureKey={`signature-capture-${sig.canvasKey}`}
              issue={{ type: issueType, notes: issueNotes, onTypeChange: setIssueType, onNotesChange: setIssueNotes }}
              extraOptions={(
                <ProofOption
                  checked={noOnePresent}
                  onChange={(checked) => {
                    setNoOnePresent(checked);
                    setSignedBy(checked ? 'No one present — left at site' : '');
                    if (checked) { setSignatureDataUrl(null); setUsePaperTicket(false); }
                  }}
                >
                  No one present — left at site
                </ProofOption>
              )}
              alternateProof={noOnePresent ? (
                <div className="border border-gray-200 rounded-xl p-3 space-y-3">
                  {leftPhotoMatchesLoad ? (
                    <p className="flex items-center gap-2 text-sm text-green-700"><CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" /> Photo of the drop location saved</p>
                  ) : hasLeftAtSitePhoto(photos) ? (
                    <p className="text-sm text-amber-800">{staleProofPhotoMessage(leftPhotoLines, 'left_at_site')}</p>
                  ) : (
                    <p className="text-sm text-amber-800">Signature skipped because no one was present. Take a photo of where you left the delivery.</p>
                  )}
                  <button type="button" disabled={uploadingPhoto || !isOnline || !currentLinesSeen || countTicketPhotosForLoad(photos, currentLinesSeen, LEFT_AT_SITE_PHOTO_CAPTION) >= MAX_LEFT_AT_SITE_PHOTOS} onClick={() => leftAtSiteInputRef.current?.click()} className={SECONDARY_BUTTON}>
                    <Camera className="w-5 h-5" aria-hidden="true" /> {uploadingPhoto ? 'Uploading…' : 'Take Photo of Drop Location'}
                  </button>
                </div>
              ) : undefined}
            />
          </div>
          <div className="mt-3 space-y-1 text-center text-sm text-amber-800 empty:hidden">
            {!signedBy.trim() && <p>Enter who signed or choose no one present to continue.</p>}
            {signedBy.trim() && usePaperTicket && !ticketPhotoMatchesLoad && <p>Take the photo of the signed ticket to continue.</p>}
            {signedBy.trim() && usePaperTicket && !isValidPaperDeliveredOn(paperDeliveredOn) && <p>Enter the delivery date from the paper ticket (today or earlier) to continue.</p>}
            {signedBy.trim() && completionEvidence === 'signature' && !signatureDataUrl && <p>Have the customer sign above to continue.</p>}
            {noOnePresent && !leftPhotoMatchesLoad && <p>Take the drop-location photo to continue.</p>}
          </div>
          <PinnedAction className={DESKTOP_INLINE} disabled={!signedBy.trim() || !evidenceReady} onClick={() => setStep('review')}>
            Continue to Review <ChevronRight className="w-6 h-6" aria-hidden="true" />
          </PinnedAction>
        </>
      )}

      {step === 'review' && (
        <>
          <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
            <section className="px-4 py-3">
              <h2 className="font-heading text-lg font-semibold text-nav-dark mb-2">Add photo (optional)</h2>
              <input ref={fileInputRef} type="file" accept="image/*" capture="environment" multiple onChange={handlePhotoUpload} className="hidden" />
              {photos.length > 0 && (
                <div className="flex flex-wrap gap-2 mb-3">
                  {photos.map((p) => (
                    <PrivatePhoto key={p.id} bucket="delivery-photos" path={deliveryPhotoPath(p)} alt={p.caption || 'Delivery photo'} className="w-20 h-20 object-cover rounded-lg border border-gray-200" />
                  ))}
                </div>
              )}
              {/* Like the ticket and drop-location photo buttons: off without signal (the banner above says why). */}
              <button type="button" disabled={uploadingPhoto || !isOnline || countOrdinaryPhotos(photos) >= MAX_ORDINARY_DELIVERY_PHOTOS} onClick={() => fileInputRef.current?.click()} className={SECONDARY_BUTTON}>
                <Camera className="w-5 h-5" aria-hidden="true" /> {uploadingPhoto ? 'Uploading…' : 'Take Photo'}
              </button>
            </section>
            <dl className="border-t border-gray-200 divide-y divide-gray-100 text-base">
              <div className="flex justify-between gap-4 px-4 py-2.5"><dt className="font-semibold text-nav-dark">Delivery</dt><dd className={isPartial ? 'font-semibold text-amber-800' : 'text-nav-dark'}>{isPartial ? `Partial — ${shortCount} short` : 'Full delivery'}</dd></div>
              <div className="flex justify-between gap-4 px-4 py-2.5"><dt className="font-semibold text-nav-dark">Signed by</dt><dd className="text-nav-dark text-right break-words">{signedBy || '—'}</dd></div>
              <div className="flex justify-between gap-4 px-4 py-2.5"><dt className="font-semibold text-nav-dark">Photos</dt><dd className="text-nav-dark">{photos.length}</dd></div>
              {issueType !== 'none' && (
                <div className="flex justify-between gap-4 px-4 py-2.5"><dt className="font-semibold text-nav-dark">Issue</dt><dd className="font-semibold text-amber-800 text-right">{ISSUE_TYPE_LABELS[issueType]}</dd></div>
              )}
            </dl>
            {/* Always shown: a receipt is asked for unless unticked, even when this screen cannot see the email. */}
            <div className="border-t border-gray-100 px-4 py-1">
              <EmailReceiptOption checked={emailOnComplete} onChange={setEmailOnComplete} />
            </div>
          </div>

          <div className="mt-3 flex gap-2.5 rounded-xl border border-gray-200 bg-white px-3.5 py-3">
            <Receipt className="mt-0.5 h-5 w-5 shrink-0 text-crx-green" aria-hidden="true" />
            <p className="text-sm text-secondary">
              <strong className="block text-base text-nav-dark">What happens next</strong>
              Stock comes off the truck. The office takes care of billing, so you don&apos;t need to do anything about it.
            </p>
          </div>

          <PinnedAction className={DESKTOP_INLINE} disabled={completing} onClick={requestComplete}>
            <ClipboardCheck className="w-6 h-6" aria-hidden="true" /> {completing ? 'Completing…' : 'Complete Delivery'}
          </PinnedAction>
        </>
      )}

      {step === 'done' && (
        <>
          <div className="bg-white border border-gray-200 rounded-xl p-6 text-center">
            <CheckCircle2 className="w-14 h-14 text-crx-green mx-auto mb-3" aria-hidden="true" />
            <p className="font-heading text-2xl font-bold text-nav-dark">Delivery complete</p>
            <p className="text-sm text-secondary mt-1">Signed by {signedBy}</p>
          </div>
          <DoneBilling billing={doneBilling} />
          <PinnedAction className={DESKTOP_INLINE} onClick={() => void goToNextStop()} disabled={findingNextStop}>
            {findingNextStop ? 'Finding next stop…' : 'Next Stop'} <ChevronRight className="w-6 h-6" aria-hidden="true" />
          </PinnedAction>
        </>
      )}

      <ConfirmModal
        open={brandWarningList.length > 0}
        onClose={() => { setBrandWarning(null); setStep('verify'); }}
        onConfirm={() => {
          const raisedHere = brandWarning?.stopId === id;
          setBrandWarning(null);
          if (raisedHere) void handleComplete();
        }}
        title="Brands not complete"
        message={`${brandWarningList.join(' ')} You can still complete; the office will follow up.`}
        confirmLabel="Complete anyway"
        cancelLabel="Pick brand"
        variant="warning"
      />
      <ConfirmModal
        open={brandLeaveBlocker.state === 'blocked'}
        onClose={() => brandLeaveBlocker.reset?.()}
        onConfirm={() => brandLeaveBlocker.proceed?.()}
        title="Leave this stop?"
        message="Brand choices not saved. Leave anyway?"
        confirmLabel="Leave"
        cancelLabel="Stay"
        variant="warning"
      />
    </div>
  );
}

const STEP_LABELS = ['Arrive', 'Items', 'Sign', 'Review', 'Done'];
const STEPPER_BUTTON = 'flex h-12 w-12 items-center justify-center rounded-xl bg-crx-green-light text-crx-green active:scale-95';
// The main button of each step is pinned above the phone's bottom navigation; on a desktop-width screen it sits in the page.
const DESKTOP_INLINE = 'md:static md:mx-0 md:bg-transparent md:px-0 md:backdrop-blur-none';
const SECONDARY_BUTTON = 'flex h-12 w-full items-center justify-center gap-2 rounded-xl border border-gray-300 bg-white font-semibold text-nav-dark active:scale-[0.99] disabled:opacity-50';

interface DoneBillingResult { numbers: string[]; failed: boolean }

/** The Done step's billing line: the invoice numbers, or that the office will finish a failed Bill Split. */
function DoneBilling({ billing }: { billing: DoneBillingResult | null }) {
  if (billing?.failed) {
    return (
      <div role="status" className="mt-3 flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-900">
        <AlertTriangle className="mt-0.5 h-[18px] w-[18px] shrink-0" aria-hidden="true" />
        <p><strong>The office will finish billing.</strong> The invoices for this delivery could not be made automatically. The office has been told. Nothing for you to do.</p>
      </div>
    );
  }
  const numbers = billing?.numbers ?? [];
  if (numbers.length === 0) return null;
  return (
    <div role="status" className="mt-3 flex items-start gap-2.5 rounded-xl border border-crx-green/25 bg-crx-green-light px-3 py-2.5 text-sm text-crx-green-hover">
      <Receipt className="mt-0.5 h-[18px] w-[18px] shrink-0" aria-hidden="true" />
      <p><strong>Invoices drafted.</strong> The office has {numbers.length} draft invoice{numbers.length > 1 ? 's' : ''} for this delivery ({numbers.join(', ')}).</p>
    </div>
  );
}
