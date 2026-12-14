import { toSentryError } from '../lib/sentryError';
import { useState, useEffect, useLayoutEffect, useRef , useCallback, useMemo } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { Save, Check, X, Plus, Trash2, Image as ImageIcon, AlertCircle, ClipboardCheck, RefreshCw, MapPin, FileText, Undo2 } from 'lucide-react';
import { sanitizeError, supabase, assertRpcResult, hasRpcCode, RpcErrorCodes } from '../lib/db';
import { CriticalActionHandledError, runCriticalAction } from '../lib/criticalAction';
import { blendQuotePriceSaveErrorMessage, blendTicketInvoiceRefusalMessage, blendTicketMissingPriceMessage, getBlendQuotePriceChoices, type BlendQuotePriceChoice } from '../lib/blendTicketPricing';
import { Sentry } from '../lib/sentry';
import { BLEND_TICKET_PRODUCT_COLUMNS, PRODUCT_COLUMNS } from '../lib/costFields';
import { blockedUnitSaveMessage, type UnitLoadState } from '../lib/units';
import { useIdempotencyKey } from '../hooks/useIdempotencyKey';
import { getIdempotencyBindingRejection } from '../lib/idempotency';
import { logActivity } from '../lib/activityLogger';
import { useAuth } from '../contexts/AuthContext';
import Button from '../components/ui/Button';
import Card from '../components/ui/Card';
import Input from '../components/ui/Input';
import SearchableSelect from '../components/ui/SearchableSelect';
import CustomerSearchPicker from '../components/customers/CustomerSearchPicker';
import { fetchAllRows } from '../lib/pagedRead';
import Badge from '../components/ui/Badge';
import Skeleton from '../components/ui/Skeleton';
import UnsavedChangesModal from '../components/ui/UnsavedChangesModal';
import HelpTip from '../components/ui/HelpTip';
import ConfirmModal from '../components/ui/ConfirmModal';
import { usePageMeta } from '../hooks/usePageMeta';
import { useToast } from '../components/ui/Toast';
import { useUnsavedChanges } from '../hooks/useUnsavedChanges';
import { validateBlendMath, type BlendMathWarning } from '../lib/blendMathValidator';
import Breadcrumbs from '../components/ui/Breadcrumbs';
import { useOCRThresholds } from '../hooks/useOCRThresholds';
import { useBelowCostApproval } from '../contexts/BelowCostApprovalContext';
import { withBelowCostReason } from '../lib/belowCostApproval';
import type { BlendTicket, BlendTicketProduct, BlendTicketImage, Product, Field, UnitConversion } from '../types';
import JobSearchPicker from '../components/jobs/JobSearchPicker';
import { jobSearchLabel } from '../lib/recordLabels';
import { batchAppRecordLoadWarning } from '../lib/jobSourcedFrom';
import { ProductOptionDetails, productOptionLabel, type ProductOptionPresentationModel } from '../components/products/ProductOptionPresentation';
import UnitSelect from '../components/blendtickets/UnitSelect';
import { useTicketWeights } from '../components/blendtickets/useTicketWeights';
import { warnWeightsChangedWhileSaving } from '../lib/blendTicketWeights';
import QuotePriceChoiceModal from '../components/blendtickets/QuotePriceChoiceModal';
import { BlendTicketPrintButton } from '../components/blendtickets/BlendTicketPrintButton';

type PickerProduct = Product & ProductOptionPresentationModel;

// Thrown inside loadTicketData when a newer load has started; it is not an error.
const STALE_TICKET_LOAD = Symbol('stale blend ticket load');

const readActiveApplicationServices = () => supabase.from('application_services')
  .select('id, name, vehicle_id').eq('is_active', true).order('sort_order');

type UndoFilingResult = {
  status?: string; inventory_transactions_reversed?: number; kept_on_job_lines?: number; over_taken_lines?: number;
} | null;

/** The toast after Undo Filing (reverse_application_record's result). */
function undoFilingMessage(result: UndoFilingResult): ['info' | 'success', string] {
  // not_found / already_reversed: this call changed no stock; the page reloads to show the current state.
  if (result?.status !== 'reversed') return ['info', 'This filing was already undone or removed; no stock changed. Refreshing the page.'];
  const notes = [
    (result.kept_on_job_lines ?? 0) > 0 && 'Some stock stays with the linked job.',
    (result.over_taken_lines ?? 0) > 0 && 'Extra stock other tickets for the job had taken is back in Main Warehouse.',
  ].filter(Boolean);
  if (notes.length > 0) return ['success', `Filing undone. ${notes.join(' ')} The lines are flagged for review in inventory.`];
  // A ticket that took nothing (its job had counted it, or no line matched a product) moves nothing back (Sol r6, r9).
  if (result.inventory_transactions_reversed === 0) return ['success', 'Filing undone. No stock changed: this ticket had not taken any stock.'];
  return ['success', 'Filing undone. The ticket’s stock is back in Main Warehouse.'];
}

/** The toast when Undo Filing is refused: an invoiced ticket or job is corrected through billing (Mason, 2026-11-29). */
function undoFilingErrorMessage(err: unknown): string {
  const message = err && typeof err === 'object' && 'message' in err ? String((err as { message: unknown }).message) : '';
  const invoiced = /^APPLICATION_RECORD_(JOB|TICKET)_INVOICED:/.exec(message)?.[1];
  if (!invoiced) return sanitizeError(err);
  return `Nothing was undone. ${invoiced === 'JOB' ? 'This ticket’s job is already invoiced' : 'This ticket has an active invoice'}, so it must be corrected through billing: void the invoice first, then undo the filing.`;
}

export { BlendTicketDetailRoute as BlendTicketDetail };

function BlendTicketDetailRoute() {
  const { id } = useParams<{ id: string }>();
  // A new ticket must never inherit the previous editor's form or pending actions.
  return <BlendTicketDetail key={id} id={id} />;
}

function BlendTicketDetail({ id }: { id: string | undefined }) {
  const navigate = useNavigate();
  const { profile } = useAuth();
  usePageMeta();
  const { toast } = useToast();
  const ocrThresholds = useOCRThresholds();
  const saveIdem = useIdempotencyKey('save_blend_ticket', profile?.id || '');
  const appRecordIdem = useIdempotencyKey('create_application_record_from_blend_ticket', profile?.id || '');
  const undoFilingIdem = useIdempotencyKey('reverse_application_record', profile?.id || '');
  const resetFilingKey = appRecordIdem.resetKey;
  // True while Create App Record is waiting on the server, so a load can't drop the key it is using.
  const filingInFlightRef = useRef(false);
  const fieldsIdem = useIdempotencyKey('save_blend_ticket_fields', profile?.id || '');
  const approveIdem = useIdempotencyKey('batch_approve_blend_tickets', profile?.id || '');
  const rejectIdem = useIdempotencyKey('batch_reject_blend_tickets', profile?.id || '');

  const [ticket, setTicket] = useState<BlendTicket | null>(null);
  const [images, setImages] = useState<BlendTicketImage[]>([]);
  const [products, setProducts] = useState<BlendTicketProduct[]>([]);
  const [allProducts, setAllProducts] = useState<PickerProduct[]>([]);
  const [unitConversions, setUnitConversions] = useState<UnitConversion[]>([]);
  const [unitLoad, setUnitLoad] = useState<UnitLoadState>('pending');
  // Farm name of the chosen customer; the picker searches as you type, so no customer list is loaded.
  const [customerLabel, setCustomerLabel] = useState('');
  // Goal 4: the product catalog and the field list are read whole, page by page.
  // A failed read clears the list and closes what depends on it (adding or
  // choosing products, saving the ticket, choosing or saving fields).
  const [catalogLoadFailed, setCatalogLoadFailed] = useState(false);
  const [fieldsLoadFailed, setFieldsLoadFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [ticketLoadFailed, setTicketLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [selectedImageIndex, setSelectedImageIndex] = useState(0);
  const [warnings, setWarnings] = useState<BlendMathWarning[]>([]);
  // DM-2: the ticket and lines exactly as last loaded, which the weight read must match.
  const [weightPageRead, setWeightPageRead] = useState<{ header: Record<string, unknown>; lines: ReadonlyArray<Record<string, unknown>> } | null>(null);
  const [showRawOcr, setShowRawOcr] = useState(false);
  const [isDirty, setIsDirty] = useState(false);
  const [fieldsDirty, setFieldsDirty] = useState(false);
  const [saveHydrationRequired, setSaveHydrationRequired] = useState(false);
  const [hasApplicationRecord, setHasApplicationRecord] = useState(false);
  const [applicationRecordId, setApplicationRecordId] = useState<string | null>(null);
  // The ticket that record was loaded or filed for: the header can switch tickets before the record does (Sol r8).
  const [applicationRecordTicketId, setApplicationRecordTicketId] = useState<string | null>(null);
  const [hasActiveInvoice, setHasActiveInvoice] = useState(false);
  const initialLoadDone = useRef(false);
  const loadSeqRef = useRef(0);
  // Ignore late action replies after this ticket's editor leaves the route.
  const routeIdRef = useRef(id);
  const routeAbortRef = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    routeIdRef.current = id;
    routeAbortRef.current = controller;
    return () => {
      routeIdRef.current = undefined;
      controller.abort();
    };
  }, [id]);
  const hasUnsavedChanges = isDirty || fieldsDirty || saveHydrationRequired;
  const blocker = useUnsavedChanges(hasUnsavedChanges);

  // Jobs for job linking (B6)
  // Label of the linked job; the job picker searches the database, so no job list is loaded.
  const [jobLabel, setJobLabel] = useState('');
  const [selectedJobId, setSelectedJobId] = useState<string>('');
  const [appServices, setAppServices] = useState<{ id: string; name: string; vehicle_id: string | null }[]>([]);
  const [appServicesStatus, setAppServicesStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const appServicesRead = useRef(0);

  // Application fields state
  const [availableFields, setAvailableFields] = useState<Field[]>([]);
  const [ticketFields, setTicketFields] = useState<{ field_id: string; customer_id: string | null; planned_acres: string; field_name?: string; customer_name?: string }[]>([]);
  const [savingFields, setSavingFields] = useState(false);

  // Confirm modal states
  const [approveConfirmOpen, setApproveConfirmOpen] = useState(false);
  const [rejectConfirmOpen, setRejectConfirmOpen] = useState(false);
  const [removeProductConfirmOpen, setRemoveProductConfirmOpen] = useState(false);
  const [removeProductIndex, setRemoveProductIndex] = useState<number | null>(null);
  const [reprocessConfirmOpen, setReprocessConfirmOpen] = useState(false);
  const [reprocessing, setReprocessing] = useState(false);
  const [duplicateWarning, setDuplicateWarning] = useState<{ message: string; dupeId: string; dupeNumber: string } | null>(null);
  const [createInvoiceConfirmOpen, setCreateInvoiceConfirmOpen] = useState(false);
  const [creatingInvoice, setCreatingInvoice] = useState(false);
  const invoiceIdem = useIdempotencyKey('create_invoice_from_blend_ticket', profile?.id || '');
  const { runWithBelowCostApproval } = useBelowCostApproval();
  // Goal 3 pricing: the quote lists a product twice at different prices, so staff pick one.
  const [quotePriceChoices, setQuotePriceChoices] = useState<BlendQuotePriceChoice[] | null>(null);
  const [savingQuotePrices, setSavingQuotePrices] = useState(false);
  const quotePriceIdem = useIdempotencyKey('set_blend_ticket_product_quote_price', profile?.id || '');

  const [formData, setFormData] = useState({
    customer_id: '',
    ticket_date: '',
    ticket_time: '',
    job_number: '',
    invoice_number: '',
    driver_name: '',
    applicator_name: '',
    mixer_name: '',
    tank_number: '',
    vehicle_info: '',
    application_service_id: '',
    field_names: '',
    total_acres: '',
    application_rate: '',
    total_volume: '',
    total_volume_unit: '',
    notes: '',
  });
  // The exact form and product objects the last server hydration set. A render
  // that still shows them is hydration, not an edit, however late its effects run.
  const hydratedStateRef = useRef<{ formData: typeof formData | null; products: BlendTicketProduct[] | null }>({
    formData: null,
    products: null,
  });

  const contentLocked = Boolean(ticket && (
    ticket.order_link_status === 'linked'
    || ticket.payment_status !== 'unbilled'
    || hasActiveInvoice
    || hasApplicationRecord
  ));
  // The blend_ticket_fields trigger deliberately does not lock on order linkage.
  // It rejects only when an active direct invoice or application-record
  // provenance exists, so keep this predicate narrower than contentLocked.
  // payment_status is maintained by the billing lifecycle and is also the
  // fail-closed proxy when invoice SELECT RLS hides another user's invoice.
  const fieldsLocked = Boolean(ticket && (
    ticket.payment_status !== 'unbilled'
    || hasActiveInvoice
    || hasApplicationRecord
  ));
  const fieldControlsDisabled = fieldsLocked || saveHydrationRequired || fieldsLoadFailed;
  // The saved customer's row did not come back with the ticket (deleted or hidden),
  // so its name is unknown. Nothing is saved or billed against it until a customer is chosen.
  const customerRowMissing = Boolean(
    ticket?.customer_id && !ticket.customer
    && (formData.customer_id === ticket.customer_id || formData.customer_id === ''),
  );

  const invoiceActionBlockReason = !ticket
    ? 'Blend ticket is still loading.'
    : hasUnsavedChanges
      ? 'Save your ticket changes before creating an invoice.'
      : hasActiveInvoice
        ? 'This blend ticket already has an active invoice. Void or cancel it before creating another invoice.'
        : ticket.order_link_status === 'linked'
          ? 'This blend ticket is still marked as linked to a sales order from before order linking was switched off. Ask an admin to clear it before creating an invoice.'
          : !ticket.customer_id
            ? 'Assign a customer before creating an invoice.'
            : customerRowMissing
              ? 'This ticket\'s customer could not be loaded. Choose the customer again before creating an invoice.'
            : products.length === 0
              ? 'Add at least one product before creating an invoice.'
              : null;

  const canReprocessOcr = ticket?.source === 'ocr'
    && ticket.review_status === 'unreviewed'
    && ticket.order_link_status === 'unlinked'
    && ticket.payment_status === 'unbilled'
    && !hasUnsavedChanges;

  const applyAppServices = useCallback((result: Awaited<ReturnType<typeof readActiveApplicationServices>>) => {
    if (result.error) {
      Sentry.captureException(result.error, { extra: { context: 'blend_ticket_application_services' } });
      setAppServicesStatus('failed');
      return;
    }
    setAppServices(result.data || []);
    setAppServicesStatus('ready');
  }, []);

  const retryApplicationServices = async () => {
    const seq = ++appServicesRead.current;
    setAppServicesStatus('loading');
    const result = await readActiveApplicationServices();
    if (seq === appServicesRead.current && routeIdRef.current === id) applyAppServices(result);
  };

  const loadTicketData = useCallback(async () => {
    if (routeIdRef.current !== id) return;
    // Only the newest load for this mounted editor may apply its results.
    const seq = ++loadSeqRef.current;
    const isCurrent = () => seq === loadSeqRef.current && routeIdRef.current === id;
    const ensureCurrent = () => {
      if (!isCurrent()) throw STALE_TICKET_LOAD;
    };
    const serviceRead = ++appServicesRead.current;
    setRefreshing(true);
    try {
      const [
        ticketResult, imagesResult, productsResult, allProductsResult, fieldsResult,
        applicationRecordResult, activeInvoiceResult, appServicesResult, ticketFieldsResult,
      ] = await Promise.all([
        // PR-07 follow-up: dropped uploader/reviewer/salesman FK embeds;
        // resolved via profile_public_view post-fetch (see below).
        supabase
          .from('blend_tickets')
          .select(`
            *,
            customer:customers(id, farm_name),
            field:fields(id, field_name),
            job:jobs!blend_tickets_job_id_fkey(job_number, job_date, customer:customers(farm_name))
          `)
          .eq('id', id!)
          .single(),
        supabase
          .from('blend_ticket_images')
          .select('*')
          .eq('blend_ticket_id', id!)
          .order('upload_order'),
        supabase
          .from('blend_ticket_products')
          .select(`${BLEND_TICKET_PRODUCT_COLUMNS}, product:products(${PRODUCT_COLUMNS})`)
          .eq('blend_ticket_id', id!)
          .order('sequence_order'),
        // Goal 4: the catalog and field list are read whole, page by page; one
        // request would stop silently at the server's row cap.
        fetchAllRows((from, to) => supabase
          .from('products')
          .select(`${PRODUCT_COLUMNS}, product_family:product_families(name)`, { count: 'exact' })
          .eq('is_active', true)
          .order('product_name')
          .order('id')
          .range(from, to)),
        fetchAllRows((from, to) => supabase
          .from('fields')
          .select('id, field_name, customer_id', { count: 'exact' })
          .order('field_name')
          .order('id')
          .range(from, to)),
        supabase
          .from('application_records')
          .select('id')
          .eq('source_type', 'blend_ticket')
          .eq('source_id', id!)
          .limit(1),
        supabase
          .from('invoices')
          .select('id')
          .eq('blend_ticket_id', id!)
          .is('deleted_at', null)
          .or('status.is.null,status.not.in.(voided,cancelled)')
          .limit(1),
        readActiveApplicationServices(),
        supabase.from('blend_ticket_fields')
          .select('field_id, customer_id, planned_acres, sort_order')
          .eq('blend_ticket_id', id!)
          .order('sort_order'),
      ]);
      ensureCurrent();

      if (ticketResult.error) throw ticketResult.error;
      if (imagesResult.error) throw imagesResult.error;
      if (productsResult.error) throw productsResult.error;
      if (applicationRecordResult.error) throw applicationRecordResult.error;
      if (activeInvoiceResult.error) throw activeInvoiceResult.error;
      if (ticketFieldsResult.error) throw ticketFieldsResult.error;

      // PR-07 follow-up: resolve uploader/reviewer/salesman names via
      // profile_public_view (safe columns only). UI uses .full_name.
      const tdata = ticketResult.data as { uploaded_by?: string | null; reviewed_by?: string | null; salesman_id?: string | null };
      const profIds = [tdata?.uploaded_by, tdata?.reviewed_by, tdata?.salesman_id].filter(Boolean) as string[];
      const profMap: Record<string, { id: string; full_name: string }> = {};
      if (profIds.length > 0) {
        const { data: profRows } = await supabase
          .from('profile_public_view')
          .select('id, full_name')
          .in('id', profIds);
        ensureCurrent();
        ((profRows || []) as { id: string; full_name: string }[]).forEach((p: { id: string; full_name: string }) => {
          profMap[p.id] = p;
        });
      }
      const enrichedTicket = {
        ...ticketResult.data,
        uploader: tdata?.uploaded_by ? profMap[tdata.uploaded_by] || null : null,
        reviewer: tdata?.reviewed_by ? profMap[tdata.reviewed_by] || null : null,
        salesman: tdata?.salesman_id ? profMap[tdata.salesman_id] || null : null,
      };
      const fetchedImages = imagesResult.data || [];
      let unavailableImageCount = 0;
      const imagesWithSignedUrls = await Promise.all(
        fetchedImages.map(async (img: BlendTicketImage) => {
          if (img.storage_path) {
            const { data, error: signedUrlError } = await supabase.storage
              .from('blend-ticket-images')
              .createSignedUrl(img.storage_path, 3600);
            if (signedUrlError || !data?.signedUrl) {
              unavailableImageCount += 1;
              const signingFailure = signedUrlError
                || new Error(`Failed to sign blend ticket image ${img.id}`);
              Sentry.captureException(
                signingFailure,
                { level: 'warning', extra: { context: 'blend_ticket_image_sign', imageId: img.id } },
              );
              return { ...img, image_url: '' };
            }
            return { ...img, image_url: data.signedUrl };
          }
          return img;
        })
      );
      ensureCurrent();
      if (unavailableImageCount > 0) {
        toast(
          'warning',
          `${unavailableImageCount} ticket image${unavailableImageCount === 1 ? '' : 's'} could not be loaded. The rest of the ticket is still available.`,
        );
      }
      // The required reads are complete. Pause tracking only while applying their snapshot.
      initialLoadDone.current = false;
      setImages(imagesWithSignedUrls);
      const hydratedProducts = (productsResult.data || []) as BlendTicketProduct[];
      hydratedStateRef.current.products = hydratedProducts;
      setProducts(hydratedProducts);
      if (allProductsResult.error) {
        Sentry.captureException(allProductsResult.error, {
          level: 'warning',
          extra: { context: 'blend_ticket_product_catalog' },
        });
        toast('error', 'The Product catalog could not be loaded, so products cannot be added, changed or saved. Reload to try again.');
      }
      // A failed read clears the list: never keep a previous or partial one.
      setCatalogLoadFailed(Boolean(allProductsResult.error));
      setAllProducts(allProductsResult.error ? [] : (allProductsResult.data || []) as unknown as PickerProduct[]);
      if (fieldsResult.error) {
        Sentry.captureException(fieldsResult.error, {
          level: 'warning',
          extra: { context: 'blend_ticket_field_list' },
        });
        toast('error', 'The Field list could not be loaded, so application fields cannot be changed. Reload to try again.');
      }
      setFieldsLoadFailed(Boolean(fieldsResult.error));
      const allFields = fieldsResult.error ? [] : (fieldsResult.data || []) as Field[];
      setAvailableFields(allFields);
      setCustomerLabel(ticketResult.data.customer?.farm_name ?? '');
      const linkedJob = (ticketResult.data as { job?: { job_number: string; job_date: string | null; customer: { farm_name: string | null } | null } | null }).job;
      // A linked job the reader cannot see keeps its link; only the label says so.
      setJobLabel(linkedJob ? jobSearchLabel(linkedJob) : ticketResult.data.job_id ? 'Linked job (not visible)' : '');
      setHasApplicationRecord((applicationRecordResult.data || []).length > 0);
      setApplicationRecordId(applicationRecordResult.data?.[0]?.id ?? null);
      // No filing on the server and none in flight: a kept filing key can only replay a record that was undone
      // (both replies lost), so drop it. A second real filing is refused by the database (Luna r12 pre-Sol).
      if ((applicationRecordResult.data || []).length === 0 && !filingInFlightRef.current) resetFilingKey();
      setApplicationRecordTicketId(id ?? null);
      setHasActiveInvoice((activeInvoiceResult.data || []).length > 0);
      setSelectedJobId(ticketResult.data.job_id || '');
      if (serviceRead === appServicesRead.current) applyAppServices(appServicesResult);
      setTicketFields((ticketFieldsResult.data || []).map((btf: { field_id: string; customer_id: string | null; planned_acres: number | null }) => {
          const f = allFields.find(af => af.id === btf.field_id);
          return { field_id: btf.field_id, customer_id: btf.customer_id, planned_acres: btf.planned_acres?.toString() || '', field_name: f?.field_name || '' };
        }));
      setFieldsDirty(false);

      const hydratedForm = {
        customer_id: ticketResult.data.customer_id || '',
        ticket_date: ticketResult.data.ticket_date || '',
        ticket_time: ticketResult.data.ticket_time || '',
        job_number: ticketResult.data.job_number || '',
        invoice_number: ticketResult.data.invoice_number || '',
        driver_name: ticketResult.data.driver_name || '',
        applicator_name: ticketResult.data.applicator_name || '',
        mixer_name: ticketResult.data.mixer_name || '',
        tank_number: ticketResult.data.tank_number || '',
        vehicle_info: ticketResult.data.vehicle_info || '',
        application_service_id: ticketResult.data.application_service_id || '',
        field_names: ticketResult.data.field_names || '',
        total_acres: ticketResult.data.total_acres?.toString() || '',
        application_rate: ticketResult.data.application_rate || '',
        total_volume: ticketResult.data.total_volume?.toString() || '',
        total_volume_unit: ticketResult.data.total_volume_unit || '',
        notes: ticketResult.data.notes || '',
      };
      hydratedStateRef.current.formData = hydratedForm;
      setFormData(hydratedForm);
      // Publish the header only after the required editor data has loaded.
      setTicket(enrichedTicket as BlendTicket);
      setWeightPageRead({ header: ticketResult.data as Record<string, unknown>, lines: hydratedProducts as unknown as Record<string, unknown>[] });
      setSaveHydrationRequired(false);
      setTicketLoadFailed(false);
      // Let the hydrated state render before tracking edits. The warning below can still be pending.
      requestAnimationFrame(() => {
        if (!isCurrent()) return;
        initialLoadDone.current = true;
        setLoading(false);
        setRefreshing(false);
      });
      // Duplicate detection is informational and can fail independently of the editor load.
      setDuplicateWarning(null);
      if (ticketResult.data.ticket_number && ticketResult.data.ticket_date) {
        try {
          const { data: dupeData, error: dupeError } = await supabase.rpc('check_duplicate_blend_ticket', {
            p_ticket_number: ticketResult.data.ticket_number,
            p_ticket_date: ticketResult.data.ticket_date,
          });
          ensureCurrent();
          if (dupeError) throw dupeError;
          assertRpcResult(dupeData, 'check_duplicate_blend_ticket');
          const dupe = (dupeData || []).find((d: { id: string }) => d.id !== ticketResult.data.id) as { id: string; ticket_number: string } | undefined;
          if (dupe) {
            setDuplicateWarning({
              message: `A ticket with this number and date already exists (${dupe.ticket_number}). This may be a duplicate.`,
              dupeId: dupe.id,
              dupeNumber: dupe.ticket_number,
            });
          }
        } catch (error) {
          ensureCurrent();
          Sentry.captureException(error, { level: 'warning', extra: { context: 'blend_ticket_duplicate_check' } });
        }
      }
    } catch (error) {
      if (error === STALE_TICKET_LOAD || !isCurrent()) return;
      Sentry.captureException(error, { tags: { source: 'fetch', page: 'blend_ticket_detail' } });
      toast('error', 'Failed to load blend ticket. Please try again.');
      setTicketLoadFailed(true);
      setLoading(false);
      setRefreshing(false);
    }
  }, [id, toast, resetFilingKey, applyAppServices]);

  useEffect(() => {
    if (id) {
      loadTicketData();
    }
  }, [id, loadTicketData]);

  useEffect(() => {
    supabase.from('unit_conversions').select('*').order('unit').then(({ data, error }) => {
      if (error) {
        // The unit fields are pickers, not free text, so an empty list leaves the
        // operator no way to enter a unit at all. Say so instead of failing quietly.
        Sentry.captureException(error, { tags: { source: 'fetch', action: 'load_unit_conversions' } });
        setUnitLoad('failed');
        toast('error', 'The Unit list could not be loaded. Refresh before changing any unit on this ticket.');
        return;
      }
      setUnitConversions((data || []) as UnitConversion[]);
      setUnitLoad('loaded');
    });
  }, [toast]);

  const weightLines = useMemo(() => products.map((p) => {
    const catalog = allProducts.find((candidate) => candidate.id === p.product_id);
    return { id: p.id, product_id: p.product_id, product_name: p.product_name, quantity: p.quantity, unit: p.unit,
      catalogForm: catalog ? (catalog.product_form ?? null) : (p.product?.product_form ?? null) };
  }), [products, allProducts]);
  const ticketWeights = useTicketWeights({
    ticketId: id ?? null,
    pageRead: weightPageRead,
    lines: weightLines,
    headerTotal: formData.total_volume ? parseFloat(formData.total_volume) : null,
    headerUnit: formData.total_volume_unit || null,
  });

  useEffect(() => {
    const ticketData = {
      total_acres: formData.total_acres ? parseFloat(formData.total_acres) : null,
      total_volume: formData.total_volume ? parseFloat(formData.total_volume) : null,
      total_volume_unit: formData.total_volume_unit || null,
      application_rate: formData.application_rate || null,
    };
    // The rate check guards a billing path: create_invoice_from_blend_ticket prices
    // each line from rate_per_acre and its unit, falling back to the product's own
    // rate_unit when the line leaves it blank. Hand the catalog row's units over so
    // the warning and the invoice agree about the line.
    //
    // Resolve that row from `allProducts` by the line's CURRENT product_id, never from
    // the `p.product` joined at load time. The picker writes `product_id` and
    // `product_name` only (see the SearchableSelect below), so `p.product` still
    // describes the PREVIOUS product after a switch — and is `undefined` outright on a
    // newly added line, which silently disabled billing's own rate-unit fallback.
    // `ManualTicketCreate` already resolves it this way; this matches it.
    const productData = products.map(p => {
      // `allProducts` is filtered to is_active, so a line pointing at a retired
      // product keeps the row joined at load time rather than losing its units.
      const catalog = allProducts.find((candidate) => candidate.id === p.product_id);
      return {
        product_name: p.product_name,
        quantity: p.quantity,
        unit: p.unit,
        rate_per_acre: p.rate_per_acre,
        rate_per_acre_unit: p.rate_per_acre_unit,
        product_form: catalog ? (catalog.product_form ?? null) : (p.product?.product_form ?? null),
        product_rate_unit: catalog ? (catalog.rate_unit ?? null) : (p.product?.rate_unit ?? null),
        product_inventory_unit: catalog
          ? (catalog.inventory_unit || catalog.unit_size || null)
          : (p.product?.inventory_unit || p.product?.unit_size || null),
      };
    });
    setWarnings(validateBlendMath(ticketData, productData, ticketWeights.options));
  }, [products, allProducts, formData.total_acres, formData.total_volume, formData.total_volume_unit, formData.application_rate, ticketWeights.options]);

  // Track dirty state from form changes
  useEffect(() => {
    const hydrated = hydratedStateRef.current;
    if (formData === hydrated.formData && products === hydrated.products) return;
    if (initialLoadDone.current) setIsDirty(true);
  }, [formData, products]);

  async function handleSave() {
    if (!ticket) return;
    // A successful save can be followed by a failed hydration request. In
    // that state the local ticket still carries the pre-save concurrency
    // token, so a no-change retry must be a no-op instead of submitting a
    // guaranteed stale snapshot.
    if (saveHydrationRequired) {
      toast('error', 'The changes were saved, but the refreshed ticket could not be loaded. Reopen this ticket before saving again.');
      return;
    }
    if (fieldsDirty) {
      toast('error', 'Save the Application Fields section before saving ticket details.');
      return;
    }
    if (reprocessing || ticket.status === 'processing') {
      toast('error', 'Wait for OCR processing to finish before saving ticket details.');
      return;
    }
    if (contentLocked) {
      toast('error', 'Ticket details are locked after billing.');
      return;
    }
    if (catalogLoadFailed) {
      toast('error', 'The Product catalog could not be loaded. Reload this ticket before saving.');
      return;
    }
    if (customerRowMissing) {
      toast('error', 'This ticket\'s customer could not be loaded. Choose the customer again before saving.');
      return;
    }
    // Only block when the missing list is actually costing the ticket a unit. A
    // blank rate unit bills off the product's own rate_unit, but it should be a
    // choice the operator made, not one a failed fetch made for them.
    const unitBlock = blockedUnitSaveMessage(
      unitLoad,
      unitConversions,
      products.some((p) => !p.unit || !p.rate_per_acre_unit),
    );
    if (unitBlock) {
      toast('error', unitBlock);
      return;
    }

    // DM-2: the weights shown when Save was pressed, compared after the save with the ones the ticket kept.
    const weightPreview = ticketWeights;
    const weightPreviewLines = weightLines;
    await runCriticalAction({
      action: async () => {
        const ticketPayload = {
          _expected_updated_at: ticket.updated_at,
          customer_id: formData.customer_id || null,
          ticket_date: formData.ticket_date || null,
          ticket_time: formData.ticket_time || null,
          job_number: formData.job_number || null,
          job_id: selectedJobId || null,
          invoice_number: formData.invoice_number || null,
          driver_name: formData.driver_name || null,
          applicator_name: formData.applicator_name || null,
          mixer_name: formData.mixer_name || null,
          tank_number: formData.tank_number || null,
          vehicle_info: formData.vehicle_info || null,
          application_service_id: formData.application_service_id || null,
          field_names: formData.field_names || null,
          total_acres: formData.total_acres ? parseFloat(formData.total_acres) : null,
          application_rate: formData.application_rate || null,
          total_volume: formData.total_volume ? parseFloat(formData.total_volume) : null,
          total_volume_unit: formData.total_volume_unit || null,
          notes: formData.notes || null,
        };

        const productsPayload = products.map(p => ({
          id: p.id,
          product_id: p.product_id,
          product_name: p.product_name,
          quantity: p.quantity,
          unit: p.unit,
          lot_number: p.lot_number,
          rate_per_acre: p.rate_per_acre,
          rate_per_acre_unit: p.rate_per_acre_unit,
          sequence_order: p.sequence_order,
        }));

        const saveKey = saveIdem.getKey();
        const { data: saveData, error } = await supabase.rpc('save_blend_ticket', {
          p_ticket_id: ticket.id,
          p_ticket_payload: ticketPayload,
          p_products: productsPayload,
          p_performed_by: profile!.id,
          p_idempotency_key: saveKey,
        });
        if (error) throw error;
        assertRpcResult(saveData, 'save_blend_ticket');
        saveIdem.resetKey();

        // Remain fail-closed until loadTicketData replaces the pre-save
        // updated_at token. A failed hydration leaves this guard armed.
        setSaveHydrationRequired(true);
        setIsDirty(false);
        void warnWeightsChangedWhileSaving(ticket.id, weightPreviewLines, weightPreview,
          (message) => toast('warning', message), 'blend_ticket_detail_saved_weights');
        await loadTicketData();
      },
      toast,
      setLoading: setSaving,
      sentryTag: 'save_blend_ticket',
    });
  }

  const toastForTicket = (origin: BlendTicket): typeof toast => (kind, message) => {
    toast(kind, routeIdRef.current === origin.id ? message : `Blend ticket ${origin.ticket_number}: ${message}`);
  };

  async function handleApprove() {
    if (!ticket || !profile || ticketLoadFailed || refreshing) return;
    setApproveConfirmOpen(false);
    if (hasUnsavedChanges) {
      toast('error', 'Save your ticket changes before approving it.');
      return;
    }

    await runCriticalAction({
      action: async () => {
        // Route through the RPC (not a raw .update) for DB-level role/actor
        // enforcement, the status='completed' & review_status='unreviewed' guard,
        // and idempotency. A single ticket is a one-element batch.
        const { data, error } = await supabase.rpc('batch_approve_blend_tickets', {
          p_ticket_ids: [ticket.id],
          p_approved_by: profile.id,
          p_idempotency_key: approveIdem.getKeyFor(ticket.id),
        });
        if (error) throw error;
        const result = assertRpcResult<{ approved_count: number }>(data, 'batch_approve_blend_tickets');
        approveIdem.resetKeyFor(ticket.id);
        if (result.approved_count < 1) {
          throw new Error('Blend ticket could not be approved — it may already be reviewed or not yet completed.');
        }
        logActivity({ event: 'blend_ticket_approved', description: `Blend ticket ${ticket.ticket_number} approved`, performedBy: profile.id, entityType: 'blend_ticket', entityId: ticket.id, customerId: ticket.customer_id || undefined });
      },
      toast: toastForTicket(ticket),
      sentryTag: 'approve_blend_ticket',
      onSuccess: () => {
        if (routeIdRef.current === ticket.id) navigate('/blend-tickets');
        else toast('success', `Blend ticket ${ticket.ticket_number} was approved.`);
      },
    });
  }

  async function handleReject() {
    if (!ticket || !profile || ticketLoadFailed || refreshing) return;
    setRejectConfirmOpen(false);
    if (hasUnsavedChanges) {
      toast('error', 'Save or discard your ticket changes before rejecting it.');
      return;
    }

    await runCriticalAction({
      action: async () => {
        // Route through the RPC (not a raw .update) for DB-level role/actor
        // enforcement, the status='completed' & review_status='unreviewed' guard,
        // and idempotency. A single ticket is a one-element batch.
        const { data, error } = await supabase.rpc('batch_reject_blend_tickets', {
          p_ticket_ids: [ticket.id],
          p_rejected_by: profile.id,
          p_idempotency_key: rejectIdem.getKeyFor(ticket.id),
        });
        if (error) throw error;
        const result = assertRpcResult<{ rejected_count: number }>(data, 'batch_reject_blend_tickets');
        rejectIdem.resetKeyFor(ticket.id);
        if (result.rejected_count < 1) {
          throw new Error('Blend ticket could not be rejected — it may already be reviewed or not yet completed.');
        }
        logActivity({ event: 'blend_ticket_rejected', description: `Blend ticket ${ticket.ticket_number} rejected`, performedBy: profile.id, entityType: 'blend_ticket', entityId: ticket.id, customerId: ticket.customer_id || undefined });
      },
      toast: toastForTicket(ticket),
      sentryTag: 'reject_blend_ticket',
      onSuccess: () => {
        if (routeIdRef.current === ticket.id) navigate('/blend-tickets');
        else toast('success', `Blend ticket ${ticket.ticket_number} was rejected.`);
      },
    });
  }

  async function handleSaveFields() {
    if (!ticket || !profile || !fieldsDirty) return;
    if (fieldsLocked) {
      toast('error', 'Application fields are locked after invoicing or application record creation.');
      return;
    }
    if (saveHydrationRequired) {
      toast('error', 'The refreshed ticket could not be loaded. Reopen this ticket before changing its lifecycle state.');
      return;
    }
    if (fieldsLoadFailed) {
      toast('error', 'The Field list could not be loaded. Reload this ticket before saving application fields.');
      return;
    }
    setSavingFields(true);
    try {
      const payload = ticketFields.map(tf => ({
        field_id: tf.field_id,
        customer_id: tf.customer_id,
        planned_acres: tf.planned_acres ? Number(tf.planned_acres) : null,
      }));
      const { data, error } = await supabase.rpc('save_blend_ticket_fields', {
        p_blend_ticket_id: ticket.id,
        p_fields: payload,
        p_performed_by: profile.id,
        p_idempotency_key: fieldsIdem.getKey(),
      });
      if (error) throw error;
      assertRpcResult(data, 'save_blend_ticket_fields');
      fieldsIdem.resetKey();
      setFieldsDirty(false);
      await logActivity({ event: 'blend_ticket_fields_saved', description: `Saved ${payload.length} field assignments for ${ticket.ticket_number}`, performedBy: profile.id, entityType: 'blend_ticket', entityId: ticket.id });
      toast('success', `Saved ${payload.length} field assignment${payload.length !== 1 ? 's' : ''}`);
    } catch (err: unknown) {
      Sentry.captureException(toSentryError(err), { extra: { context: 'save_fields' } });
      toast('error', sanitizeError(err));
    }
    setSavingFields(false);
  }

  function addTicketField() {
    if (!ticket) return;
    if (fieldsLocked) {
      toast('error', 'Application fields are locked after invoicing or application record creation.');
      return;
    }
    if (saveHydrationRequired) {
      toast('error', 'The refreshed ticket could not be loaded. Reopen this ticket before editing application fields.');
      return;
    }
    if (fieldsLoadFailed) {
      toast('error', 'The Field list could not be loaded. Reload this ticket before adding application fields.');
      return;
    }
    setTicketFields(previous => [
      ...previous,
      { field_id: '', customer_id: ticket.customer_id, planned_acres: '', field_name: '' },
    ]);
    setFieldsDirty(true);
  }

  function updateTicketField(index: number, updates: Partial<(typeof ticketFields)[number]>) {
    if (fieldsLocked) {
      toast('error', 'Application fields are locked after invoicing or application record creation.');
      return;
    }
    if (saveHydrationRequired) {
      toast('error', 'The refreshed ticket could not be loaded. Reopen this ticket before editing application fields.');
      return;
    }
    setTicketFields(previous => previous.map((field, fieldIndex) => (
      fieldIndex === index ? { ...field, ...updates } : field
    )));
    setFieldsDirty(true);
  }

  function removeTicketField(index: number) {
    if (fieldsLocked) {
      toast('error', 'Application fields are locked after invoicing or application record creation.');
      return;
    }
    if (saveHydrationRequired) {
      toast('error', 'The refreshed ticket could not be loaded. Reopen this ticket before editing application fields.');
      return;
    }
    setTicketFields(previous => previous.filter((_, fieldIndex) => fieldIndex !== index));
    setFieldsDirty(true);
  }

  async function handleReprocessOCR() {
    if (!ticket || !profile) return;
    setReprocessConfirmOpen(false);
    if (!canReprocessOcr) {
      toast('error', 'OCR can only be reprocessed while the ticket is unreviewed, unlinked, and unbilled.');
      return;
    }
    setReprocessing(true);
    try {
      const { data: imgs, error: imageLookupError } = await supabase.from('blend_ticket_images').select('id').eq('blend_ticket_id', ticket.id).order('upload_order').limit(1);
      if (imageLookupError) throw imageLookupError;
      if (!imgs?.length) { toast('error', 'No image found'); setReprocessing(false); return; }
      const resp = await supabase.functions.invoke('process-blend-ticket', { body: { blend_ticket_id: ticket.id, reprocess: true } });
      if (resp.error) {
        // The function answers 410 once scanned-ticket OCR is turned off (#2563).
        if ((resp.error as { context?: { status?: number } }).context?.status === 410) {
          toast('error', 'Scanned-ticket OCR is turned off. Fix the fields on this ticket directly; do not create a second ticket for the same application.');
          setReprocessing(false);
          return;
        }
        throw resp.error;
      }
      const edgeResult = resp.data as { success?: boolean; status?: string; error?: string } | null;
      if (edgeResult?.status === 'already_processing') {
        toast('info', 'OCR is already processing this ticket.');
        await loadTicketData();
        setReprocessing(false);
        return;
      }
      if (!edgeResult?.success) {
        throw new Error(edgeResult?.error || 'OCR re-processing did not complete');
      }
      toast('success', 'OCR re-processing complete');
      await logActivity({ event: 'blend_ticket_reprocessed', description: `Re-processed OCR for ${ticket.ticket_number}`, performedBy: profile.id, entityType: 'blend_ticket', entityId: ticket.id });
      // loadTicketData suspends dirty tracking itself and restores the prior mode if the
      // reload fails; clearing it here first would leave later edits untracked after a failure.
      await loadTicketData();
    } catch (err: unknown) {
      Sentry.captureException(toSentryError(err), { extra: { context: 'reprocess_ocr' } });
      toast('error', sanitizeError(err));
    }
    setReprocessing(false);
  }

  function updateProduct(index: number, field: keyof BlendTicketProduct, value: BlendTicketProduct[keyof BlendTicketProduct]) {
    if (contentLocked) {
      toast('error', 'Ticket details are locked after billing or application record creation.');
      return;
    }
    // Functional updater: the product-select onChange fires updateProduct twice back-to-back
    // (product_id then product_name). Reading `products` from the closure made the second call
    // overwrite the first (product_id was lost -> $0 pricing / FK crash on create-order). Using
    // the previous-state form composes both updates correctly.
    setProducts(prev => {
      const updated = [...prev];
      updated[index] = { ...updated[index], [field]: value };
      return updated;
    });
  }

  function addProduct() {
    if (!ticket) return;
    if (catalogLoadFailed) {
      toast('error', 'The Product catalog could not be loaded. Reload this ticket before adding products.');
      return;
    }
    if (contentLocked) {
      toast('error', 'Ticket details are locked after billing or application record creation.');
      return;
    }

    const newProduct: BlendTicketProduct = {
      id: crypto.randomUUID(),
      blend_ticket_id: ticket.id,
      product_id: null,
      product_name: '',
      quantity: 0,
      unit: null,
      lot_number: null,
      rate_per_acre: null,
      rate_per_acre_unit: null,
      sequence_order: products.length + 1,
      confidence_score: 0,
      manually_corrected: true,
      unit_cost_cents: null,
      unit_price_cents: null,
      created_at: new Date().toISOString(),
    };
    // Add/remove are part of the version-checked save snapshot. Persisting a
    // blank row here would advance the parent version and make this page's own
    // next Save stale; keeping it local also avoids abandoned blank DB rows.
    setProducts(previous => [...previous, newProduct]);
  }

  function removeProduct(index: number) {
    if (contentLocked) {
      toast('error', 'Ticket details are locked after billing or application record creation.');
      return;
    }
    setRemoveProductConfirmOpen(false);
    setRemoveProductIndex(null);
    setProducts(previous => previous
      .filter((_, productIndex) => productIndex !== index)
      .map((product, productIndex) => ({ ...product, sequence_order: productIndex + 1 })));
  }

  async function handleCreateInvoice() {
    if (!ticket || !profile || ticketLoadFailed || refreshing) return;
    const isCurrent = () => routeIdRef.current === ticket.id;
    setCreateInvoiceConfirmOpen(false);
    if (invoiceActionBlockReason) {
      toast('error', invoiceActionBlockReason);
      return;
    }

    await runCriticalAction({
      action: async () => {
        const key = invoiceIdem.getKey();
        // Goal 3 pricing: a product the quote lists at $0 bills at $0, but only after an admin
        // approves it with a reason in the below-cost window (the database asks before any invoice
        // number is used, and records each approval). A refusal saves nothing, so the approved
        // retry reuses the same key. The approval sends back the exact $0 lines the window showed
        // (line, product, why it is $0, its cost, and the rate/acres/per-acre-price basis); if any
        // changed meanwhile the database refuses
        // (BELOW_COST_APPROVAL_STALE) instead of billing lines the admin never saw.
        // #2743: a ticket with $0 lines and other below-cost lines asks again with a list of every line, which
        // carries no $0 list, so later retries in this click keep sending the $0 lines the first window approved.
        type ApprovalDetail = Parameters<Parameters<typeof runWithBelowCostApproval>[0]>[1];
        let approvedZeroLines: NonNullable<ApprovalDetail>['zero_lines'] = [];
        const zeroLinesToSend = (detail: ApprovalDetail) => {
          if (detail?.zero_lines?.length) approvedZeroLines = detail.zero_lines;
          return approvedZeroLines.map(({ line_id, product_id, kind, cost_cents, basis }) => ({
            line_id, product_id, kind, cost_cents, basis,
          }));
        };
        const { data, error } = await runWithBelowCostApproval((reason, detail) => supabase.rpc('create_invoice_from_blend_ticket', withBelowCostReason('create_invoice_from_blend_ticket', {
          p_blend_ticket_id: ticket.id,
          p_created_by: profile.id,
          p_idempotency_key: key,
          ...(reason ? { p_approved_zero_lines: zeroLinesToSend(detail) } : {}),
        }, reason)), { isCurrent, signal: routeAbortRef.current?.signal });
        if (error) {
          // U6 #91a: the ticket's job already has a live invoice — billing the ticket
          // too would double-charge. Give a plain-English reason instead of the raw token.
          if (hasRpcCode(error, RpcErrorCodes.JOB_ALREADY_INVOICED)) {
            throw new Error('This blend ticket is tied to a job that has already been invoiced. Billing the ticket too would double-charge the customer — void that job invoice first if you meant to re-bill here.');
          }
          // Goal 3 pricing: nothing was invoiced; staff pick the quoted price, then bill again.
          const choices = getBlendQuotePriceChoices(error);
          if (choices) {
            if (isCurrent()) setQuotePriceChoices(choices);
            else toastForTicket(ticket)('info', 'Open the ticket to choose a quoted price before creating the invoice.');
            throw new CriticalActionHandledError('quote price choice required');
          }
          const missingPrice = blendTicketMissingPriceMessage(error);
          if (missingPrice) throw new Error(missingPrice);
          const refusal = blendTicketInvoiceRefusalMessage(error, new Map(
            products.flatMap((p) => (p.product_id ? [[p.product_id, p.product_name] as const] : []))));
          if (refusal) throw new Error(refusal);
          throw error;
        }
        // Phase 1 (2026-04-29): RPC return shape changed from uuid to
        // { invoice_ids: string[], invoice_group_id: string | null }.
        // Multi-customer fields produce grouped split invoices; single-customer
        // fields produce a single invoice (array length 1).
        const result = assertRpcResult<{ invoice_ids: string[]; invoice_group_id: string | null }>(
          data, 'create_invoice_from_blend_ticket'
        );
        const firstInvoiceId = result.invoice_ids?.[0];
        if (!firstInvoiceId) throw new Error('No invoice id returned from RPC');
        if (profile) logActivity({
          event: 'invoice_created_from_blend_ticket',
          description: `Invoice${result.invoice_ids.length > 1 ? `s (${result.invoice_ids.length})` : ''} created from blend ticket ${ticket.ticket_number}${result.invoice_group_id ? ` (group)` : ''}`,
          performedBy: profile.id,
          entityType: 'invoice',
          entityId: firstInvoiceId,
        });
        if (isCurrent()) navigate(`/invoices/${firstInvoiceId}`);
      },
      toast: toastForTicket(ticket),
      setLoading: (busy) => { if (isCurrent()) setCreatingInvoice(busy); },
      successMessage: 'Invoice created from blend ticket',
      sentryTag: 'create_invoice_from_blend_ticket',
    });
  }

  async function handleSaveQuotePrices(picks: Record<string, string>) {
    if (!ticket || !profile || !quotePriceChoices) return;
    await runCriticalAction({
      action: async () => {
        // Each pick is its own database call. If one fails after others saved, reload, keep only
        // the unsaved lines in the window and say exactly which saved, so nothing is half-hidden.
        const saved: string[] = [];
        for (const choice of quotePriceChoices) {
          const quoteItemId = picks[choice.blendTicketProductId];
          if (!quoteItemId) throw new Error(`Pick a price for ${choice.productName} first.`);
          const scope = `${choice.blendTicketProductId}:${quoteItemId}`;
          try {
            const { data, error } = await supabase.rpc('set_blend_ticket_product_quote_price', {
              p_blend_ticket_product_id: choice.blendTicketProductId,
              p_quote_item_id: quoteItemId,
              p_performed_by: profile.id,
              p_idempotency_key: quotePriceIdem.getKeyFor(scope),
            });
            if (error) throw error;
            const result = assertRpcResult<{ success: boolean; unit_price_cents: number }>(data, 'set_blend_ticket_product_quote_price');
            if (!result.success) throw new Error('The picked price was not saved.');
          } catch (err: unknown) {
            const reason = blendQuotePriceSaveErrorMessage(err) ?? sanitizeError(err);
            if (saved.length === 0) throw new Error(reason);
            setQuotePriceChoices(quotePriceChoices.filter((c) => !saved.includes(c.blendTicketProductId)));
            await loadTicketData();
            const savedNames = quotePriceChoices
              .filter((c) => saved.includes(c.blendTicketProductId))
              .map((c) => c.productName)
              .join(', ');
            throw new Error(`Saved the price for ${savedNames}, but not for ${choice.productName}: ${reason}`);
          }
          // A confirmed save retires its retry key, so picking this same line again later is a
          // new request rather than a replay of this one.
          quotePriceIdem.resetKeyFor(scope);
          saved.push(choice.blendTicketProductId);
        }
        setQuotePriceChoices(null);
        await loadTicketData();
      },
      toast,
      setLoading: setSavingQuotePrices,
      successMessage: quotePriceChoices.length > 1
        ? 'Prices saved. Click Create Invoice again to bill this ticket.'
        : 'Price saved. Click Create Invoice again to bill this ticket.',
      sentryTag: 'set_blend_ticket_product_quote_price',
    });
  }

  const [creatingAppRecord, setCreatingAppRecord] = useState(false);
  const [appRecordConfirmOpen, setAppRecordConfirmOpen] = useState(false);

  function handleCreateApplicationRecord() {
    if (!ticket || !profile) return;
    if (hasUnsavedChanges) {
      toast('error', 'Save your ticket changes before creating an application record.');
      return;
    }
    setAppRecordConfirmOpen(true);
  }

  async function executeCreateApplicationRecord() {
    if (!ticket || !profile) return;
    setAppRecordConfirmOpen(false);
    if (hasUnsavedChanges) {
      toast('error', 'Save your ticket changes before creating an application record.');
      return;
    }
    // File only the ticket on screen, and only once the screen has caught up with the route (Sol r9).
    const filedTicketId = ticket.id;
    if (filedTicketId !== routeIdRef.current) {
      toast('info', 'The ticket on screen is still changing, so nothing was filed. Try again once it has loaded.');
      return;
    }
    setCreatingAppRecord(true);
    filingInFlightRef.current = true;
    try {
      const appRecKey = appRecordIdem.getKey();
      const { data: appRecData, error } = await supabase.rpc('create_application_record_from_blend_ticket', {
        p_blend_ticket_id: ticket.id,
        p_performed_by: profile.id,
        p_idempotency_key: appRecKey,
      });
      if (error) {
        // Refused as another request's or another person's retry key: nothing changed, so start the next try fresh.
        // Only 'intent' and 'actor' prove nothing committed under this key; a 'receipt' refusal keeps it.
        const bindingRejection = getIdempotencyBindingRejection(error);
        if (bindingRejection === 'intent' || bindingRejection === 'actor') appRecordIdem.resetKey();
        throw error;
      }
      assertRpcResult(appRecData, 'create_application_record_from_blend_ticket');
      appRecordIdem.resetKey();
      // The record exists before this page is refreshed, so arm the same
      // downstream lock immediately and do not allow a newly dirty field draft
      // that the database trigger would reject. Only if this ticket is still on screen:
      // another ticket opened meanwhile must not take this one's record id (Sol r6).
      if (routeIdRef.current === filedTicketId) {
        setHasApplicationRecord(true);
        // The RPC returns the new record ids (uuid[]); a ticket files one record.
        const createdRecordId = Array.isArray(appRecData) ? appRecData[0] : null;
        setApplicationRecordId(typeof createdRecordId === 'string' ? createdRecordId : null);
        setApplicationRecordTicketId(filedTicketId);
      }
      logActivity({ event: 'application_record_created', description: `Application record created from blend ticket ${ticket.ticket_number}`, performedBy: profile.id, entityType: 'blend_ticket', entityId: ticket.id, customerId: ticket.customer_id || undefined });
      const loadWarning = await batchAppRecordLoadWarning(ticket.job_id);
      // Named, because a late reply can arrive while another ticket is on screen (Luna r11).
      if (loadWarning) toast('warning', `Blend ticket ${ticket.ticket_number}: ${loadWarning}`);
      else toast('success', `Application record created for blend ticket ${ticket.ticket_number}`);
    } catch (err: unknown) {
      Sentry.captureException(toSentryError(err), { extra: { context: 'create_application_record_from_blend_ticket' } });
      toast('error', sanitizeError(err));
    } finally {
      filingInFlightRef.current = false;
      setCreatingAppRecord(false);
    }
  }

  // Undo filing (admin): reverse_application_record puts the ticket's stock back; if the ticket was counted with its
  // completed job, the job keeps what it still needs. This is the correction for a ticket filed against the wrong job;
  // a hand stock adjustment alone leaves the ticket counted with that job.
  const [undoingFiling, setUndoingFiling] = useState(false);
  // The record the open confirmation is for, captured when it opens: the route can switch tickets meanwhile.
  const [undoFilingRecordId, setUndoFilingRecordId] = useState<string | null>(null);
  // A confirmation belongs to the ticket it was opened on: switching tickets closes it for good (Luna r10, r11).
  useEffect(() => { setUndoFilingRecordId(null); setAppRecordConfirmOpen(false); }, [id]);
  // Only the record of the ticket on screen can be undone.
  const shownRecordId = ticket && ticket.id === id && applicationRecordTicketId === ticket.id ? applicationRecordId : null;
  // Same test as reverse_application_record's refusal (Mason 2026-11-26): void the invoice first.
  const undoFilingBlockReason = ticket && (ticket.payment_status === 'billed' || hasActiveInvoice)
    ? 'This ticket has an active invoice, so its filing cannot be undone. Void the invoice first, then undo the filing.'
    : null;

  async function executeUndoFiling() {
    const recordId = undoFilingRecordId;
    const undoRouteId = id;
    setUndoFilingRecordId(null);
    if (!ticket || !profile || !recordId) return;
    if (recordId !== shownRecordId || routeIdRef.current !== ticket.id) {
      toast('info', 'The ticket on screen changed, so nothing was undone. Check the ticket and try again.');
      return;
    }
    setUndoingFiling(true);
    try {
      const { data, error } = await supabase.rpc('reverse_application_record', {
        p_application_record_id: recordId,
        p_idempotency_key: undoFilingIdem.getKeyFor(recordId),
        // The database refuses a record that is not this ticket's filing (Sol r9).
        p_expected_source_id: ticket.id,
      });
      if (error) {
        const bindingRejection = getIdempotencyBindingRejection(error);
        if (bindingRejection === 'intent' || bindingRejection === 'actor') undoFilingIdem.resetKeyFor(recordId);
        throw error;
      }
      assertRpcResult(data, 'reverse_application_record');
      undoFilingIdem.resetKeyFor(recordId);
      // The record is gone (reversed, or already gone): a filing key kept from a lost reply would replay the
      // deleted record on the next Create App Record instead of filing again (Codex P2 on #2679).
      // Only while this ticket is on screen: the key is screen-wide, and another ticket's pending filing may own it (Luna r8).
      if (routeIdRef.current === undoRouteId) appRecordIdem.resetKey();
      const result = data as UndoFilingResult;
      // reverse_application_record writes its own application_record_reversed activity entry.
      const [level, message] = undoFilingMessage(result);
      toast(level, `Blend ticket ${ticket.ticket_number}: ${message}`);
      // Moved to another ticket meanwhile: reloading would put this ticket's data on that ticket's screen.
      if (routeIdRef.current === undoRouteId) await loadTicketData();
    } catch (err: unknown) {
      Sentry.captureException(toSentryError(err), { extra: { context: 'reverse_application_record' } });
      toast('error', `Blend ticket ${ticket.ticket_number}: ${undoFilingErrorMessage(err)}`);
    } finally {
      setUndoingFiling(false);
    }
  }

  if (loading) {
    return (
      <div className="space-y-6" aria-busy="true">
        <Skeleton className="h-12 w-64" />
        <Skeleton className="h-96 w-full" />
        <div className="flex justify-end">
          <Button disabled>
            <Save className="h-4 w-4" />
            Save Changes
          </Button>
        </div>
      </div>
    );
  }

  if (!ticket) {
    return (
      <div className="text-center py-12">
        {ticketLoadFailed ? (
          <>
            <p role="alert" className="text-secondary">Could not load this blend ticket.</p>
            <Button className="mt-4" disabled={refreshing} onClick={() => { void loadTicketData(); }}>Retry ticket refresh</Button>
          </>
        ) : <p className="text-gray-600">Ticket not found</p>}
        <Button className="mt-4" onClick={() => navigate('/blend-tickets')}>
          Back to Tickets
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {ticketLoadFailed && (
        <Card className="flex flex-wrap items-center gap-3 p-4">
          <p role="alert" className="text-sm text-secondary">
            Could not refresh this ticket. The previous details are still shown.
            {isDirty || fieldsDirty ? ' Your draft is still visible. Reload the page to review the latest values.' : ' Retry the refresh to continue.'}
          </p>
          <Button size="sm" variant="secondary" disabled={refreshing || isDirty || fieldsDirty}
            onClick={() => { void loadTicketData(); }}>
            Retry ticket refresh
          </Button>
        </Card>
      )}
    <fieldset
      disabled={saving || savingFields || refreshing || ticketLoadFailed}
      className="m-0 min-w-0 space-y-6 border-0 p-0"
      aria-busy={saving || savingFields || refreshing}
    >
      <Breadcrumbs items={[
        { label: 'Blend Tickets', href: '/blend-tickets' },
        { label: ticket.ticket_number },
      ]} />

      {duplicateWarning && (
        <div className="flex items-center justify-between gap-2 bg-yellow-50 border border-yellow-200 text-yellow-800 rounded-lg px-4 py-3 text-sm">
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" />
            {duplicateWarning.message}
          </div>
          <button
            onClick={() => navigate(`/blend-tickets/${duplicateWarning.dupeId}`)}
            className="text-yellow-700 hover:text-yellow-900 underline font-medium shrink-0 text-xs"
          >
            View {duplicateWarning.dupeNumber}
          </button>
        </div>
      )}

      <div className="flex items-center justify-between">
        <div className="flex items-center gap-4">
          <div>
            <h1 className="text-3xl font-bold text-gray-900">{ticket.ticket_number}</h1>
            <p className="text-gray-600 mt-1">
              Uploaded {new Date(ticket.created_at).toLocaleString()}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <Badge variant={ticket.status === 'completed' ? 'success' : 'warning'}>
            {ticket.status}
          </Badge>
          <Badge variant={ticket.review_status === 'approved' ? 'success' : 'default'}>
            {ticket.review_status}
          </Badge>
          <Badge variant={
            ticket.payment_status === 'billed' ? 'success' :
            ticket.payment_status === 'prepaid' ? 'info' :
            ticket.payment_status === 'no_charge' ? 'warning' : 'default'
          }>
            {ticket.payment_status.replace('_', ' ')}
          </Badge>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Card className="p-6">
          <h2 className="text-lg font-semibold mb-4 flex items-center gap-2">
            <ImageIcon className="h-5 w-5" />
            Ticket Images
          </h2>

          {images.length > 0 ? (
            <div className="space-y-4">
              <div className="aspect-[4/3] bg-gray-100 rounded-lg overflow-hidden border border-gray-200">
                {images[selectedImageIndex]?.image_url ? (
                  <img
                    src={images[selectedImageIndex].image_url}
                    alt="Ticket"
                    className="w-full h-full object-contain"
                  />
                ) : (
                  <div className="flex h-full items-center justify-center px-6 text-center text-sm text-gray-500">
                    Image temporarily unavailable. Reload to try again.
                  </div>
                )}
              </div>

              {images.length > 1 && (
                <div className="grid grid-cols-4 gap-2">
                  {images.map((image, index) => (
                    <button
                      key={image.id}
                      onClick={() => setSelectedImageIndex(index)}
                      className={`aspect-square rounded-lg overflow-hidden border-2 transition-colors ${
                        selectedImageIndex === index
                          ? 'border-blue-500'
                          : 'border-gray-200 hover:border-gray-300'
                      }`}
                    >
                      {image.image_url ? (
                        <img
                          src={image.image_url}
                          alt={`Ticket ${index + 1}`}
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <span className="flex h-full items-center justify-center px-1 text-center text-xs text-gray-500">
                          Unavailable
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              )}

              <div className="bg-gray-50 p-3 rounded-lg">
                <div className="text-sm text-gray-600">
                  <p>
                    <span className="font-medium">OCR Confidence:</span>{' '}
                    <span
                      className={`font-semibold ${
                        ticket.ocr_confidence_score >= ocrThresholds.auto_approve
                          ? 'text-green-600'
                          : ticket.ocr_confidence_score >= ocrThresholds.needs_review
                          ? 'text-yellow-600'
                          : 'text-red-600'
                      }`}
                    >
                      {ticket.ocr_confidence_score}%
                    </span>
                  </p>
                </div>
              </div>
            </div>
          ) : (
            <p className="text-gray-500 text-center py-8">No images available</p>
          )}
        </Card>

        <fieldset
          disabled={contentLocked}
          className="m-0 min-w-0 border-0 p-0"
          aria-label="Ticket details editor"
        >
        <Card className="p-6">
          <h2 className="text-lg font-semibold mb-4">Ticket Information</h2>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="md:col-span-2">
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Customer
              </label>
              <CustomerSearchPicker
                value={formData.customer_id}
                selectedLabel={customerLabel}
                onSelect={(customer) => {
                  const customerId = customer?.id ?? '';
                  // A linked job must belong to the ticket's customer (the save refuses
                  // BLEND_JOB_CUSTOMER_MISMATCH), so a customer change unlinks it.
                  if (customerId !== formData.customer_id && selectedJobId) {
                    setSelectedJobId('');
                    setJobLabel('');
                    toast('info', 'The linked job belonged to the previous customer, so it was unlinked.');
                  }
                  setFormData({ ...formData, customer_id: customerId });
                  setCustomerLabel(customer?.farm_name ?? '');
                }}
                placeholder="Search customers..."
                ariaLabel="Customer"
              />
              {customerRowMissing && (
                <p role="alert" className="mt-1 text-xs text-red-600">
                  This ticket&apos;s saved customer could not be loaded. Choose the customer again before saving or billing.
                </p>
              )}
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Ticket Date
              </label>
              <Input
                type="date"
                value={formData.ticket_date}
                onChange={(e) => setFormData({ ...formData, ticket_date: e.target.value })}
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Ticket Time
              </label>
              <Input
                type="text"
                value={formData.ticket_time}
                onChange={(e) => setFormData({ ...formData, ticket_time: e.target.value })}
                placeholder="e.g. 2:30 PM"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Job # <span className="text-xs text-secondary font-normal">(OCR text)</span>
              </label>
              <Input
                type="text"
                value={formData.job_number}
                onChange={(e) => setFormData({ ...formData, job_number: e.target.value })}
                placeholder="Job / work order number"
              />
            </div>
            <div>
              <label className="text-sm font-medium text-gray-700 mb-1 flex items-center">
                Link to Job
                <HelpTip className="ml-1" text="Linking connects this ticket to a scheduled application job — the 'we apply it' path. It does not bill anything on its own: the customer is billed later, either from the job (Transfer to Invoice) or directly here with Create Invoice. Do one or the other for a given application, never both, or you double-charge." />
              </label>
              <JobSearchPicker
                value={selectedJobId}
                selectedLabel={jobLabel}
                customerId={formData.customer_id}
                disabled={!formData.customer_id}
                onSelect={(job) => {
                  setSelectedJobId(job?.id ?? '');
                  setJobLabel(job ? jobSearchLabel(job) : '');
                  setIsDirty(true);
                }}
                placeholder={formData.customer_id ? "No linked job. Search this customer's jobs..." : 'Choose a customer to link a job'}
                ariaLabel="Link to Job"
                clearLabel="Unlink job"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Invoice #
              </label>
              <Input
                type="text"
                value={formData.invoice_number}
                onChange={(e) => setFormData({ ...formData, invoice_number: e.target.value })}
                placeholder="Invoice reference"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Driver Name
              </label>
              <Input
                type="text"
                value={formData.driver_name}
                onChange={(e) => setFormData({ ...formData, driver_name: e.target.value })}
                placeholder="Enter driver name"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Applicator Name
              </label>
              <Input
                type="text"
                value={formData.applicator_name}
                onChange={(e) => setFormData({ ...formData, applicator_name: e.target.value })}
                placeholder="Enter applicator name"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Mixer Name
              </label>
              <Input
                type="text"
                value={formData.mixer_name}
                onChange={(e) => setFormData({ ...formData, mixer_name: e.target.value })}
                placeholder="Person who mixed the blend"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Tank #
              </label>
              <Input
                type="text"
                value={formData.tank_number}
                onChange={(e) => setFormData({ ...formData, tank_number: e.target.value })}
                placeholder="Enter tank number"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Vehicle
              </label>
              <Input
                type="text"
                value={formData.vehicle_info}
                onChange={(e) => setFormData({ ...formData, vehicle_info: e.target.value })}
                placeholder="Vehicle / rig description"
              />
            </div>
            <div>
              <label htmlFor="blend-application-service" className="block text-sm font-medium text-gray-700 mb-1">Application Service</label>
              <select
                id="blend-application-service"
                value={formData.application_service_id}
                disabled={appServicesStatus !== 'ready'}
                onChange={(e) => setFormData({ ...formData, application_service_id: e.target.value })}
                className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
              >
                <option value="">None (no application fee)</option>
                {formData.application_service_id && !appServices.some((svc) => svc.id === formData.application_service_id) && (
                  <option value={formData.application_service_id}>Saved service unavailable</option>
                )}
                {appServices.map((svc) => (<option key={svc.id} value={svc.id}>{svc.name}</option>))}
              </select>
              {appServicesStatus === 'failed' && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <p role="alert" className="text-xs text-red-600">Application services could not be loaded.</p>
                  <Button size="sm" variant="secondary" onClick={() => { void retryApplicationServices(); }}>
                    Retry application services
                  </Button>
                </div>
              )}
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Field Names / Locations
              </label>
              <Input
                type="text"
                value={formData.field_names}
                onChange={(e) => setFormData({ ...formData, field_names: e.target.value })}
                placeholder="Comma-separated field names"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Total Acres
              </label>
              <Input
                type="number"
                step="0.01"
                value={formData.total_acres}
                onChange={(e) => setFormData({ ...formData, total_acres: e.target.value })}
                placeholder="0"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Application Rate
              </label>
              <Input
                type="text"
                value={formData.application_rate}
                onChange={(e) => setFormData({ ...formData, application_rate: e.target.value })}
                placeholder="e.g. 10 gal/acre"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Total Volume
              </label>
              <div className="flex gap-2">
                <Input
                  type="number"
                  step="0.01"
                  value={formData.total_volume}
                  onChange={(e) => setFormData({ ...formData, total_volume: e.target.value })}
                  placeholder="0"
                />
                <Input
                  type="text"
                  value={formData.total_volume_unit}
                  onChange={(e) => setFormData({ ...formData, total_volume_unit: e.target.value })}
                  placeholder="gal"
                  className="w-24"
                />
              </div>
            </div>

            <div className="md:col-span-2">
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Notes
              </label>
              <textarea
                value={formData.notes}
                onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
                placeholder="Add notes..."
                rows={3}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              />
            </div>
          </div>
        </Card>
        </fieldset>
      </div>

      <fieldset
        disabled={contentLocked || catalogLoadFailed}
        className="m-0 min-w-0 border-0 p-0"
        aria-label="Ticket products editor"
      >
      <Card className="p-6">
        <div className="flex items-center justify-between mb-4">
          <div>
            <h2 className="text-lg font-semibold">Products</h2>
            {ticketWeights.status !== 'loading' && products.length > 0 && (
              <p className="text-sm text-gray-600" data-testid="ticket-total-weight">{ticketWeights.total}</p>
            )}
          </div>
          <Button size="sm" onClick={addProduct} disabled={catalogLoadFailed}>
            <Plus className="h-4 w-4" />
            Add Product
          </Button>
        </div>
        {catalogLoadFailed && (
          <p role="alert" className="mb-4 text-sm text-red-600">
            The Product catalog could not be loaded, so products cannot be added, changed or saved. Reload this ticket to try again.
          </p>
        )}

        <div className="space-y-4">
          {products.map((product, index) => {
            const catalog = allProducts.find((candidate) => candidate.id === product.product_id);
            const productForm = catalog
              ? (catalog.product_form ?? null)
              : (product.product?.product_form ?? null);
            const inventoryUnit = catalog ? catalog.inventory_unit : product.product?.inventory_unit;
            return (
            <div key={product.id} className={`grid grid-cols-12 gap-3 items-start p-4 rounded-lg ${
              !product.manually_corrected && product.confidence_score > 0 && product.confidence_score < 70
                ? 'bg-yellow-50 border border-yellow-200'
                : 'bg-gray-50'
            }`}>
              <div className="col-span-12 md:col-span-3">
                <label className="block text-xs font-medium text-gray-700 mb-1">
                  Product
                </label>
                <SearchableSelect
                  options={allProducts.map((p) => ({ value: p.id, label: productOptionLabel(p) }))}
                  value={product.product_id || ''}
                  onChange={(value) => {
                    updateProduct(index, 'product_id', value || null);
                    const selectedProduct = allProducts.find(p => p.id === value);
                    if (selectedProduct) {
                      updateProduct(index, 'product_name', selectedProduct.product_name);
                    }
                  }}
                  placeholder="Select Product"
                  disabled={catalogLoadFailed}
                />
                {allProducts.find((candidate) => candidate.id === product.product_id) && (
                  <ProductOptionDetails product={allProducts.find((candidate) => candidate.id === product.product_id)!} />
                )}
              </div>

              <div className="col-span-4 md:col-span-1">
                <label className="block text-xs font-medium text-gray-700 mb-1">
                  Qty
                </label>
                <Input
                  type="number"
                  step="0.01"
                  value={product.quantity}
                  onChange={(e) => updateProduct(index, 'quantity', parseFloat(e.target.value) || 0)}
                />
              </div>

              <div className="col-span-4 md:col-span-1">
                <label className="block text-xs font-medium text-gray-700 mb-1">
                  Unit
                </label>
                <UnitSelect
                  unitConversions={unitConversions}
                  form={productForm}
                  inventoryUnit={inventoryUnit}
                  value={product.unit || ''}
                  onChange={(value) => updateProduct(index, 'unit', value)}
                  disabled={contentLocked}
                  ariaLabel={`Quantity unit for ${product.product_name || 'product'}`}
                />
              </div>

              <div className="col-span-4 md:col-span-2">
                <label className="block text-xs font-medium text-gray-700 mb-1">
                  Rate/Acre
                </label>
                <Input
                  type="number"
                  step="0.01"
                  value={product.rate_per_acre ?? ''}
                  onChange={(e) => updateProduct(index, 'rate_per_acre', e.target.value ? parseFloat(e.target.value) : null)}
                />
              </div>

              <div className="col-span-4 md:col-span-1">
                <label className="block text-xs font-medium text-gray-700 mb-1">
                  Rate unit (per acre)
                </label>
                <UnitSelect
                  unitConversions={unitConversions}
                  form={productForm}
                  inventoryUnit={inventoryUnit}
                  value={product.rate_per_acre_unit || ''}
                  onChange={(value) => updateProduct(index, 'rate_per_acre_unit', value)}
                  disabled={contentLocked}
                  ariaLabel={`Rate unit per acre for ${product.product_name || 'product'}`}
                />
              </div>

              <div className="col-span-6 md:col-span-3">
                <label className="block text-xs font-medium text-gray-700 mb-1">
                  Lot Number
                </label>
                <Input
                  type="text"
                  value={product.lot_number || ''}
                  onChange={(e) => updateProduct(index, 'lot_number', e.target.value)}
                  placeholder="Lot #"
                />
              </div>

              <div className="col-span-2 md:col-span-1 flex items-end">
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label="Remove product"
                  onClick={() => { setRemoveProductIndex(index); setRemoveProductConfirmOpen(true); }}
                  className="text-red-600 hover:text-red-700 hover:bg-red-50"
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>

              {ticketWeights.lines[index] && (
                <p className="col-span-12 text-xs text-gray-600" data-testid="ticket-line-weight">
                  Weight: {ticketWeights.lines[index].text}
                </p>
              )}

              {(product.confidence_score > 0 || product.manually_corrected) && (
                <div className="col-span-12 flex items-center gap-2 text-xs">
                  {product.manually_corrected ? (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-green-100 text-green-700 font-medium">
                      <Check className="w-3 h-3" /> Verified
                    </span>
                  ) : product.confidence_score < 70 ? (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-red-100 text-red-700 font-medium">
                      <AlertCircle className="w-3 h-3" /> Low confidence — verify
                    </span>
                  ) : product.confidence_score < ocrThresholds.auto_approve ? (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-yellow-100 text-yellow-700 font-medium">
                      <AlertCircle className="w-3 h-3" /> {product.confidence_score}% — review
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-green-50 text-green-600">
                      {product.confidence_score}%
                    </span>
                  )}
                  {!product.manually_corrected && product.confidence_score > 0 && (
                    <div className="flex-1 max-w-[120px] h-1.5 bg-gray-200 rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full ${
                          product.confidence_score >= ocrThresholds.auto_approve ? 'bg-green-500'
                          : product.confidence_score >= 70 ? 'bg-yellow-500'
                          : 'bg-red-500'
                        }`}
                        style={{ width: `${product.confidence_score}%` }}
                      />
                    </div>
                  )}
                </div>
              )}
            </div>
            );
          })}

          {products.length === 0 && (
            <p className="text-center text-gray-500 py-8">
              No products found. Add products manually or wait for OCR processing.
            </p>
          )}
        </div>
      </Card>
      </fieldset>

      {/* Application Fields Section */}
      <fieldset disabled={fieldControlsDisabled} aria-disabled={fieldControlsDisabled} className="contents">
      <Card className="p-6">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-semibold flex items-center gap-2">
            <MapPin className="h-5 w-5" />
            Application Fields
          </h2>
          {ticket.review_status === 'unreviewed' && (
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="secondary"
                onClick={addTicketField}
                disabled={fieldControlsDisabled}
              >
                <Plus className="h-4 w-4" /> Add Field
              </Button>
              {fieldsDirty && (
                <Button size="sm" onClick={handleSaveFields} loading={savingFields} disabled={fieldControlsDisabled}>
                  <Save className="h-4 w-4" /> Save Fields
                </Button>
              )}
            </div>
          )}
        </div>

        {fieldsLoadFailed && (
          <p role="alert" className="mb-3 text-sm text-red-600">
            The Field list could not be loaded, so application fields cannot be changed. Reload this ticket to try again.
          </p>
        )}

        {ticketFields.length > 0 ? (
          <div className="space-y-3">
            {ticketFields.map((tf, idx) => (
              <div key={idx} className="grid grid-cols-12 gap-3 items-end">
                <div className="col-span-5">
                  <label className="block text-xs font-medium text-gray-600 mb-1">Field</label>
                  <SearchableSelect
                    options={availableFields
                      .filter(f => !ticket.customer_id || f.customer_id === ticket.customer_id || f.customer_id === tf.customer_id)
                      .map((f) => ({ value: f.id, label: f.field_name }))}
                    value={tf.field_id}
                    onChange={(value) => {
                      const selectedField = availableFields.find(f => f.id === value);
                      updateTicketField(idx, {
                        field_id: value,
                        field_name: selectedField?.field_name || '',
                        customer_id: selectedField?.customer_id || tf.customer_id,
                      });
                    }}
                    placeholder="Select field..."
                    disabled={fieldControlsDisabled}
                  />
                </div>
                <div className="col-span-4">
                  <label className="block text-xs font-medium text-gray-600 mb-1">Planned Acres</label>
                  <input
                    type="number"
                    value={tf.planned_acres}
                    onChange={(e) => updateTicketField(idx, { planned_acres: e.target.value })}
                    placeholder="0"
                    disabled={fieldControlsDisabled}
                    className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                  />
                </div>
                <div className="col-span-3 flex justify-end">
                  {ticket.review_status === 'unreviewed' && (
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-label="Remove application field"
                      onClick={() => removeTicketField(idx)}
                      disabled={fieldControlsDisabled}
                      className="text-red-600 hover:text-red-700 hover:bg-red-50"
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  )}
                </div>
              </div>
            ))}
            {(() => {
              const totalPlanned = ticketFields.reduce((sum, tf) => sum + (Number(tf.planned_acres) || 0), 0);
              const ticketAcres = ticket.total_acres || 0;
              const diff = ticketAcres > 0 ? Math.abs(totalPlanned - ticketAcres) / ticketAcres * 100 : 0;
              return (
                <div className={`text-sm mt-2 ${diff > 5 ? 'text-yellow-600' : 'text-gray-500'}`}>
                  Total planned: {totalPlanned} acres
                  {ticketAcres > 0 && <> | Ticket total: {ticketAcres} acres</>}
                  {diff > 5 && <span className="ml-2 font-medium">({diff.toFixed(0)}% difference)</span>}
                </div>
              );
            })()}
          </div>
        ) : (
          <p className="text-gray-500 text-center py-4 text-sm">
            No fields assigned. {ticket.review_status === 'unreviewed' ? 'Click "Add Field" to assign application fields.' : ''}
          </p>
        )}
      </Card>
      </fieldset>

      {/* Create Invoice directly from Blend Ticket (Pillar 1) */}
      {/* codex-driven hunt cycle 4: gate on payment_status === 'unbilled' to match the
          RPC's actual guard (create_invoice_from_blend_ticket rejects anything not
          'unbilled'). The old `!== 'billed'` test also showed the card for prepaid /
          no_charge tickets, giving a Create Invoice button that always errored.
          Re-bill-after-void still works — the sync trigger resets billed -> unbilled. */}
      {ticket.review_status === 'approved' && ticket.payment_status === 'unbilled' && (
        <Card className="p-6 border-crx-green/30 bg-crx-green-light/20">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-semibold text-nav-dark flex items-center gap-2">
                <FileText className="h-4 w-4 text-crx-green" />
                Direct Invoice
                <HelpTip text="Create Invoice bills the customer NOW straight from this ticket — the 'we applied it' path (a field-application invoice; no order or delivery needed). Choose this OR the job's Transfer to Invoice for a given application, never both, or the customer is billed twice." />
              </h3>
              <p className="text-xs text-secondary mt-1">
                Create an invoice directly from this blend ticket — no order required.
              </p>
            </div>
            <Button
              size="sm"
              onClick={() => setCreateInvoiceConfirmOpen(true)}
              loading={creatingInvoice}
          disabled={Boolean(invoiceActionBlockReason)}
            >
              <FileText className="h-4 w-4" />
              Create Invoice
            </Button>
          </div>
          {invoiceActionBlockReason && (
            <p className="text-xs text-yellow-600 mt-2">{invoiceActionBlockReason}</p>
          )}
        </Card>
      )}

      <ConfirmModal
        open={createInvoiceConfirmOpen}
        onClose={() => setCreateInvoiceConfirmOpen(false)}
        onConfirm={handleCreateInvoice}
        title="Create Invoice from Blend Ticket"
        message={`This will create a draft invoice for ${ticket.customer?.farm_name || 'this customer'} with ${products.length} product(s). The blend ticket will be marked as "billed".`}
        confirmLabel="Create Invoice"
        variant="info"
      />

      {/* Pick the quoted price (Goal 3 pricing) */}
      <QuotePriceChoiceModal
        choices={quotePriceChoices}
        saving={savingQuotePrices}
        onClose={() => setQuotePriceChoices(null)}
        onConfirm={handleSaveQuotePrices}
      />

      {/* Two tiers, deliberately. A "couldn't check this" note is the COMMON case
          on a real ticket, and rendering it in the same alarmed amber as a genuine
          mismatch is how a banner gets trained into wallpaper. Only a comparison
          that actually ran and disagreed gets the warning styling. */}
      {warnings.some((w) => w.level === 'mismatch') && (
        <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-4 space-y-1">
          <div className="flex items-center gap-2 text-yellow-800 font-medium text-sm">
            <AlertCircle className="h-4 w-4" />
            Math Validation Warnings
          </div>
          {warnings.filter((w) => w.level === 'mismatch').map((w, i) => (
            <p key={i} className="text-sm text-yellow-700 ml-6">- {w.message}</p>
          ))}
        </div>
      )}

      {warnings.some((w) => w.level === 'unchecked') && (
        <div className="bg-gray-50 border border-gray-200 rounded-lg p-4 space-y-1">
          <div className="text-gray-600 font-medium text-sm">Not automatically checked</div>
          {warnings.filter((w) => w.level === 'unchecked').map((w, i) => (
            <p key={i} className="text-sm text-gray-500 ml-2">- {w.message}</p>
          ))}
        </div>
      )}

      {/* E2: Raw OCR Text Viewer */}
      {ticket.raw_ocr_text && (
        <div className="border border-gray-200 rounded-lg overflow-hidden">
          <button
            onClick={() => setShowRawOcr(!showRawOcr)}
            className="w-full flex items-center justify-between px-4 py-2.5 bg-gray-50 hover:bg-gray-100 transition-colors text-sm font-medium text-gray-700"
          >
            <span className="flex items-center gap-2">
              <FileText className="w-4 h-4" />
              Raw OCR Text
            </span>
            <span className="text-xs text-gray-400">{showRawOcr ? 'Hide' : 'Show'}</span>
          </button>
          {showRawOcr && (
            <pre className="p-4 text-xs text-gray-600 bg-white overflow-x-auto whitespace-pre-wrap max-h-64 overflow-y-auto font-mono border-t border-gray-200">
              {ticket.raw_ocr_text}
            </pre>
          )}
        </div>
      )}

      <div className="flex flex-wrap justify-end gap-3">
        <BlendTicketPrintButton ticketId={ticket.id} pageRead={weightPageRead}
          disabled={hasUnsavedChanges || saving || savingFields || savingQuotePrices || reprocessing} />
        {ticket.source === 'ocr' && (
          <Button
            variant="secondary"
            onClick={() => setReprocessConfirmOpen(true)}
            loading={reprocessing}
            disabled={!canReprocessOcr}
          >
            <RefreshCw className="h-4 w-4" />
            Re-process OCR
          </Button>
        )}
        <Button variant="secondary" onClick={() => navigate('/blend-tickets')}>
          Cancel
        </Button>
        {ticket.status === 'completed' && ticket.review_status === 'unreviewed' && (
          <>
            <Button variant="secondary" onClick={() => setRejectConfirmOpen(true)} disabled={hasUnsavedChanges} className="text-red-600 hover:text-red-700">
              <X className="h-4 w-4" />
              Reject
            </Button>
            <Button variant="secondary" onClick={() => setApproveConfirmOpen(true)} disabled={hasUnsavedChanges} className="text-green-600 hover:text-green-700">
              <Check className="h-4 w-4" />
              Approve
            </Button>
          </>
        )}
        {ticket.review_status === 'approved' && (
          <span className="inline-flex items-center gap-1">
            <Button variant="secondary" onClick={handleCreateApplicationRecord} loading={creatingAppRecord} disabled={hasUnsavedChanges}>
              <ClipboardCheck className="h-4 w-4" />
              Create App Record
            </Button>
            <HelpTip text="Create Application Record files the legal as-applied record (product, field, date, rate) for compliance. It does NOT bill anyone — it's the regulatory paperwork, separate from Create Invoice (billing) and from linking to a job." />
          </span>
        )}
        {profile?.role === 'admin' && hasApplicationRecord && shownRecordId && (
          <span className="inline-flex items-center gap-1">
            <Button variant="secondary" onClick={() => setUndoFilingRecordId(shownRecordId)} loading={undoingFiling} disabled={hasUnsavedChanges || Boolean(undoFilingBlockReason)}>
              <Undo2 className="h-4 w-4" />
              Undo Filing
            </Button>
            <HelpTip text={undoFilingBlockReason ?? "Undo Filing deletes this ticket's application record and puts its stock back. If the ticket was counted with its completed job, the job keeps the stock it still needs. Use it to fix a ticket filed against the wrong job, then relink and file again. Do not fix that with a stock adjustment."} />
          </span>
        )}
        <Button
          onClick={handleSave}
          disabled={saveHydrationRequired || saving || fieldsDirty || reprocessing || ticket.status === 'processing' || contentLocked || catalogLoadFailed || customerRowMissing}
        >
          <Save className="h-4 w-4" />
          {saving ? 'Saving...' : 'Save Changes'}
        </Button>
      </div>

      <UnsavedChangesModal
        open={blocker.state === 'blocked'}
        onStay={() => blocker.reset?.()}
        onLeave={() => blocker.proceed?.()}
      />

      <ConfirmModal
        open={appRecordConfirmOpen}
        onClose={() => setAppRecordConfirmOpen(false)}
        onConfirm={executeCreateApplicationRecord}
        title="Create Application Record"
        message="Create an application record from this approved blend ticket?"
        confirmLabel="Create Record"
        variant="info"
        icon={ClipboardCheck}
        loading={creatingAppRecord}
      />

      <ConfirmModal
        open={undoFilingRecordId !== null && undoFilingRecordId === shownRecordId}
        onClose={() => setUndoFilingRecordId(null)}
        onConfirm={executeUndoFiling}
        title="Undo Filing"
        message="Delete this ticket's application record and put its stock back? If it was counted with its completed job, the job keeps the stock it still needs. Any lot numbers, quantities or receiving links corrected in Application Records will be lost: re-enter them after you relink the ticket and file it again."
        confirmLabel="Undo Filing"
        variant="danger"
        icon={Undo2}
        loading={undoingFiling}
      />

      <ConfirmModal
        open={approveConfirmOpen}
        onClose={() => setApproveConfirmOpen(false)}
        onConfirm={handleApprove}
        title="Approve Blend Ticket"
        message="Approve this blend ticket?"
        confirmLabel="Approve"
        variant="info"
      />

      <ConfirmModal
        open={rejectConfirmOpen}
        onClose={() => setRejectConfirmOpen(false)}
        onConfirm={handleReject}
        title="Reject Blend Ticket"
        message="Reject this blend ticket?"
        confirmLabel="Reject"
        variant="danger"
      />

      <ConfirmModal
        open={removeProductConfirmOpen}
        onClose={() => { setRemoveProductConfirmOpen(false); setRemoveProductIndex(null); }}
        onConfirm={() => { if (removeProductIndex !== null) removeProduct(removeProductIndex); }}
        title="Remove Product"
        message="Remove this product from the ticket?"
        confirmLabel="Remove"
        variant="danger"
      />

      <ConfirmModal
        open={reprocessConfirmOpen}
        onClose={() => setReprocessConfirmOpen(false)}
        onConfirm={handleReprocessOCR}
        title="Re-process OCR"
        message="This will re-run OCR on the stored images, preserve existing manual values, and refresh unmatched OCR products. Continue?"
        confirmLabel="Re-process"
        variant="warning"
      />
    </fieldset>
    </div>
  );
}
