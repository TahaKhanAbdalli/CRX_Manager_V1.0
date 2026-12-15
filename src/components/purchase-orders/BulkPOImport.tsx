import { useState, useEffect, useRef } from 'react';
import { Upload, CheckCircle, AlertCircle, ChevronDown, ChevronRight, Trash2, Search, Sparkles } from 'lucide-react';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import Badge from '../ui/Badge';
import { useToast } from '../ui/Toast';
import { useAuth } from '../../contexts/AuthContext';
import { supabase, assertRpcResult } from '../../lib/db';
import { processDocumentWithOCR, isOCRSupported } from '../../lib/documentOCR';
import { Sentry } from '../../lib/sentry';
import { formatUSD as fmt } from '../../lib/money';
import type { Product } from '../../types';
import { resolveFuzzyProductIdentity } from '../../lib/productIdentityResolver';
import { ProductOptionDetails, type ProductOptionPresentationModel } from '../products/ProductOptionPresentation';
import { ProductSearchResultRow } from '../products/ProductSearchResultRow';
import {
  purchaseOrderCentsToDollars,
  purchaseOrderLineTotalCents,
  purchaseOrderUnitCostCents,
} from '../../lib/purchaseOrderMoney';
import { isWholeCentDollarInput, MONEY_PRECISION_MESSAGE, parseDollarsToCents } from '../../lib/parseCents';
import { PRODUCT_COLUMNS, withAdminCosts } from '../../lib/costFields';
import { fetchAllRows, pageWithList } from '../../lib/pagedRead';
import { toSentryError } from '../../lib/sentryError';
import {
  buildBulkPOIntentKey,
  buildBulkPOIdempotencyKey,
  bulkPOImportFailureGuidance,
  ensurePendingBulkPOIntent,
  getPendingBulkPOIntent,
  hasBulkPOIdentityText,
  loadPendingBulkPOIntents,
  markBulkPOIntentImported,
  normalizeBulkPOInvoiceDate,
  savePendingBulkPOIntents,
  trimBulkPOIdentityBoundary,
  type PendingBulkPOIntents,
} from '../../lib/bulkPOImportRetry';

// ---------- interfaces ----------

type PickerProduct = Product & ProductOptionPresentationModel;

interface ParsedPOItem {
  extracted_name: string;
  matched_product: Product | null;
  match_confidence: number;
  quantity_ordered: number;
  // What the admin typed, kept because a number can silently shorten an over-precise
  // entry (10.0000000000000001 becomes 10); the text is what gets checked.
  unit_cost_text: string;
  extended_total_text?: string | null;
  reference_amount?: string;
  unit_size: string;
  notes: string;
}

interface ParsedPO {
  source_file: string;
  source_index: number;
  unconfirmed?: boolean;
  source_size: number;
  source_last_modified: number;
  vendor_name: string;
  invoice_number: string;
  invoice_date: string;
  items: ParsedPOItem[];
  expectedCents?: string;
  removedLine?: boolean;
  raw_text: string;
  parse_errors: string[];
  expanded: boolean;
}

interface BulkPOImportProps {
  open: boolean;
  onClose: () => void;
  onSuccess: (unconfirmed?: { vendor: string; reference: string }[]) => void;
}

// ---------- helpers ----------

// A render copy that shares no entry objects with the marker ref, which
// ensurePendingBulkPOIntent / markBulkPOIntentImported mutate in place.
function snapshotPendingIntents(pending: PendingBulkPOIntents): PendingBulkPOIntents {
  return Object.fromEntries(Object.entries(pending).map(([key, intent]) => [key, { ...intent }]));
}

function buildParsedPOIntentKey(po: ParsedPO): string | null {
  return buildBulkPOIntentKey({
    vendorName: po.vendor_name,
    invoiceNumber: po.invoice_number,
    // Identity is vendor + reference. Never calculate cents from unresolved prices.
    invoiceDate: po.invoice_date,
    items: [],
  });
}

// Purchase cost must be exact whole cents. OCR can read $10.006 off a vendor
// document; that is refused for the admin to fix, never rounded (Mason's rule).
const VERIFIED_COST_MESSAGE = 'Check the supplier document and enter the verified unit cost.';
const UNIT_COST_REQUIRED_MESSAGE = 'Enter a unit cost (type 0 for no cost).';
const UNIT_COST_NEGATIVE_MESSAGE = 'Unit cost cannot be negative.';
const UNIT_COST_TOO_LARGE_MESSAGE = 'This unit cost is too large to save exactly.';

// Why this line's cost cannot be saved, or null when it can. A cleared box is
// missing, not $0: clearing a refused OCR cost must not import it at zero.
function unitCostError(item: ParsedPOItem): string | null {
  const typed = item.unit_cost_text.trim();
  if (!typed && item.reference_amount) return VERIFIED_COST_MESSAGE;
  if (!typed) return UNIT_COST_REQUIRED_MESSAGE;
  if (typed.startsWith('-')) return UNIT_COST_NEGATIVE_MESSAGE;
  if (!isWholeCentDollarInput(typed)) return MONEY_PRECISION_MESSAGE;
  // save_purchase_order receives dollars beside cents and refuses a pair that disagree
  // (PO_UNIT_COST_CENTS_MISMATCH), so an amount whose dollar number cannot carry its exact
  // cents (from about $90 billion up, e.g. 90071992547409.91) is refused here, not at save.
  const typedCents = parseDollarsToCents(typed);
  if (typedCents === null
    || purchaseOrderUnitCostCents(purchaseOrderCentsToDollars(typedCents)) !== typedCents) {
    return UNIT_COST_TOO_LARGE_MESSAGE;
  }
  if (item.extended_total_text != null) {
    const total = parseDollarsToCents(item.extended_total_text);
    if (total === null || purchaseOrderLineTotalCents(item.quantity_ordered, purchaseOrderCentsToDollars(typedCents)) !== total) {
      return 'The quantity and unit cost do not match the supplier line total. Check the original or enter this PO manually.';
    }
  }
  return null;
}

function hasWholeCentUnitCost(item: ParsedPOItem): boolean {
  return unitCostError(item) === null;
}

// The cents a line saves and totals. A typed cost comes from its exact text, never from a
// binary float; unitCostError has already refused any text that is not a plain amount with at
// most two decimals whose cents its dollar number carries exactly.
function unitCostCentsOf(item: ParsedPOItem): number {
  const cents = parseDollarsToCents(item.unit_cost_text.trim());
  if (cents === null) throw new Error(MONEY_PRECISION_MESSAGE);
  return cents;
}

// Only a complete matched line is saved, so only its cost can block the PO.
function costBlocksImport(item: ParsedPOItem): boolean {
  return Boolean(item.matched_product) && item.quantity_ordered > 0 && !hasWholeCentUnitCost(item);
}

function importQuantityError(item: ParsedPOItem): string | null {
  if (!Number.isFinite(item.quantity_ordered) || item.quantity_ordered <= 0) {
    return 'Enter a quantity greater than zero or remove this line.';
  }
  return null;
}

function importRowError(item: ParsedPOItem): string | null {
  return importQuantityError(item) ?? (!item.matched_product ? 'Match a product or remove this line.' : null);
}

function importPOBlockReason(po: ParsedPO): string | null {
  if (po.items.length === 0) return 'No product lines remain. Remove this PO or reprocess the document.';
  if (po.items.some((item) => importRowError(item))) {
    return 'Complete every product line or remove unwanted lines to use this upload.';
  }
  return null;
}

function supplierSubtotalError(po: ParsedPO): string | null {
  if (po.expectedCents == null || po.items.some(item => !hasWholeCentUnitCost(item))) return null;
  let subtotal = 0n;
  for (const item of po.items) {
    const line = purchaseOrderLineTotalCents(item.quantity_ordered, purchaseOrderCentsToDollars(unitCostCentsOf(item)));
    if (!Number.isSafeInteger(line)) return UNIT_COST_TOO_LARGE_MESSAGE;
    subtotal += BigInt(line);
  }
  if (subtotal.toString() === po.expectedCents) return null;
  if (po.removedLine) return 'After removing a line this order no longer matches the supplier subtotal. Check the original and enter this PO manually.';
  return 'The items do not match the supplier subtotal. Check every line against the original or enter this order manually.';
}

function savedLinesHaveWholeCentCosts(po: ParsedPO): boolean {
  return !po.items.some(costBlocksImport) && !supplierSubtotalError(po);
}

function fuzzyMatchProductWithScore(
  extractedName: string,
  products: PickerProduct[],
): { product: PickerProduct | null; score: number } {
  return resolveFuzzyProductIdentity(extractedName, products);
}

// ---------- Vision OCR parsing ----------

async function parseWithVisionOCR(
  file: File,
  filename: string,
  sourceIndex: number,
  products: PickerProduct[],
): Promise<ParsedPO> {
  const result = await processDocumentWithOCR(file, 'purchase_order');

  if (!result.success || !result.parsed_data) {
    return {
      source_file: filename,
      source_index: sourceIndex,
      source_size: file.size,
      source_last_modified: file.lastModified,
      vendor_name: '',
      invoice_number: '',
      invoice_date: '',
      items: [],
      raw_text: result.raw_text || '',
      parse_errors: [result.error || 'OCR processing failed'],
      expanded: true,
    };
  }

  const data = result.parsed_data as {
    vendor_name?: string;
    invoice_number?: string;
    invoice_date?: string;
    expectedCents?: string;
    items?: Array<{
      product_name: string;
      quantity: number;
      unit_cost?: number;
      extended_total_text?: string | null;
      unit_cost_text?: string;
      hasTotal?: boolean;
      unit_size?: string;
    }>;
  };

  const parse_errors: string[] = [];
  if (!data.vendor_name) parse_errors.push('Could not detect vendor name');
  if (!data.invoice_number) parse_errors.push('Could not detect invoice/PO number');
  if (!data.items || data.items.length === 0) parse_errors.push('No line items found');
  if (result.warning) parse_errors.push(result.warning);

  // Map OCR items to ParsedPOItem with local fuzzy matching against product catalog
  const items: ParsedPOItem[] = (data.items || []).map((ocrItem) => {
    const { product, score } = fuzzyMatchProductWithScore(ocrItem.product_name, products);
    const price = ocrItem.unit_cost_text;
    const total = ocrItem.extended_total_text;
    const checked = ocrItem.hasTotal === true && typeof total === 'string' && isWholeCentDollarInput(total)
      && typeof price === 'string' && /^\d+(?:\.\d+)?$/.test(price);
    return {
      extracted_name: ocrItem.product_name,
      matched_product: product,
      match_confidence: score,
      quantity_ordered: ocrItem.quantity || 0,
      // Never prefill a lone amount. It may be the extended price.
      unit_cost_text: checked ? price : '',
      reference_amount: checked ? undefined : (price || String(ocrItem.unit_cost ?? '')).replace(/^\$/, ''),
      extended_total_text: checked ? total : undefined,
      unit_size: ocrItem.unit_size || '',
      notes: '',
    };
  });

  return {
    source_file: filename,
    source_index: sourceIndex,
    source_size: file.size,
    source_last_modified: file.lastModified,
    vendor_name: data.vendor_name || '',
    invoice_number: data.invoice_number || '',
    // Do not invent today's date when OCR misses it. A time-dependent fallback
    // would change the durable duplicate-protection key on a later re-import.
    invoice_date: data.invoice_date || '',
    items,
    expectedCents: data.expectedCents,
    raw_text: result.raw_text,
    parse_errors,
    expanded: true,
  };
}

// ---------- component ----------

// Only a confirmed line validation can release an earlier uncertain request for correction.
function definiteRefusal(status: number, error: { code: string; message: string }, retry = false): boolean {
  if (status === 401 || status === 403 || (status === 404 && error.code === 'PGRST202')) return !retry;
  if (!(status >= 400 && status < 500) || status === 408 || status === 429) return false;
  if (retry) return error.code === '23514' && /^(WHOLE_ITEMS_ONLY|LINE_UNIT_NOT_STOCK_UNIT):/.test(error.message);
  return /^(?:22[A-Z0-9]{3}|23[A-Z0-9]{3}|P0001)$/.test(error.code);
}

function ImportUnitCost({ item, id, onChange }: {
  item: ParsedPOItem;
  id: string;
  onChange: (value: string) => void;
}) {
  return (
    <td className="px-3 py-2">
      <input
        type="number"
        value={item.unit_cost_text}
        onChange={e => onChange(e.target.value)}
        min="0"
        step="0.01"
        aria-label={`Unit cost for ${item.matched_product?.product_name ?? item.extracted_name}`}
        aria-invalid={costBlocksImport(item)}
        aria-describedby={[item.reference_amount && `${id}-reference`, costBlocksImport(item) && `${id}-cost-error`].filter(Boolean).join(' ') || undefined}
        className={`w-full px-2 py-1 text-sm border rounded-lg focus:outline-none focus:ring-1 focus:ring-crx-green/30 focus:border-crx-green ${
          costBlocksImport(item) ? 'border-red-400' : 'border-gray-200'
        }`}
      />
      {item.reference_amount && (
        <p id={`${id}-reference`} className="mt-1 text-xs text-secondary">
          Supplier amount ${item.reference_amount} (unit or line total unknown)
        </p>
      )}
      {costBlocksImport(item) && (
        <p id={`${id}-cost-error`} className="mt-1 text-xs text-red-600">
          {unitCostError(item)}
        </p>
      )}
    </td>
  );
}

export default function BulkPOImport({ open, onClose, onSuccess }: BulkPOImportProps) {
  const { toast } = useToast();
  const { profile } = useAuth();
  // Purchase cost is admin-only (Mason, 2026-10-20, Option B): a non-admin's import carries no
  // unit cost (the server would overrule it) and each line takes the catalog cost, flagged for an admin.
  const isAdmin = profile?.role === 'admin';

  const [files, setFiles] = useState<File[]>([]);
  const [parsing, setParsing] = useState(false);
  const [uploading, setUploading] = useState(false);
  const importingRef = useRef(false);
  const parseSequence = useRef(0);
  const attemptedSave = useRef(false);
  const [uncertainActor, setUncertainActor] = useState<string | null>(null);
  const actor = profile?.id + ':' + profile?.role;
  const confirmedSourceIndicesRef = useRef(new Set<number>());
  const createdSourceIndicesRef = useRef(new Set<number>());
  const sessionImportedCountRef = useRef(0);
  const sessionSkippedCountRef = useRef(0);
  const [confirmedSourceIndices, setConfirmedSourceIndices] = useState<ReadonlySet<number>>(new Set());
  const [createdSourceIndices, setCreatedSourceIndices] = useState<ReadonlySet<number>>(new Set());
  const [parsedPOs, setParsedPOs] = useState<ParsedPO[] | null>(null);
  const [uploadResults, setUploadResults] = useState<{
    imported: number;
    skipped: number;
    failed: number;
  } | null>(null);
  const [products, setProducts] = useState<PickerProduct[]>([]);
  const [vendors, setVendors] = useState<string[]>([]);
  const [showRawText, setShowRawText] = useState<number | null>(null);
  const pendingIntentsRef = useRef<PendingBulkPOIntents>({});
  // Render copy of the markers above, so "already imported" badges re-render on their own
  // instead of depending on an unrelated state change after handleImport mutates the ref.
  const [pendingIntentsView, setPendingIntentsView] = useState<PendingBulkPOIntents>({});
  const pendingProfileRef = useRef<string | null>(null);
  const refreshNeededRef = useRef(false);

  // Product search state
  const [productSearchOpen, setProductSearchOpen] = useState<{ poIdx: number; itemIdx: number } | null>(null);
  const [productQuery, setProductQuery] = useState('');

  // Only the newest load installs products: the load re-runs when the role changes, so an older
  // (cost-less) load must not overwrite an admin's costed list (Codex review).
  const productLoadSeqRef = useRef(0);
  const fetchProducts = async () => {
    const seq = ++productLoadSeqRef.current;
    // Paged: one read stops at 1,000 rows, so later products could not be matched.
    const { data, error } = await fetchAllRows((from, to) => pageWithList(supabase
      .from('products')
      .select(`${PRODUCT_COLUMNS}, product_family:product_families(name)`, { count: 'exact' })
      .eq('is_active', true)
      .order('product_name')
      .order('id')
      .range(from, to)));
    if (seq !== productLoadSeqRef.current) return;
    if (error) {
      Sentry.captureException(error, { tags: { source: 'fetch', action: 'load_bulk_po_products' } });
      toast('error', 'Failed to load products');
      return;
    }
    let prods: PickerProduct[];
    try {
      prods = await withAdminCosts('products', (data || []) as unknown as PickerProduct[], isAdmin);
    } catch (costErr) {
      if (seq !== productLoadSeqRef.current) return;
      Sentry.captureException(costErr, { tags: { source: 'fetch', action: 'load_bulk_po_product_costs' } });
      toast('error', 'Failed to load products');
      return;
    }
    if (seq !== productLoadSeqRef.current) return;
    setProducts(prods);
    setVendors([...new Set(prods.map((p) => p.vendor).filter(Boolean))] as string[]);
  };

  useEffect(() => {
    if (open) fetchProducts();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, isAdmin]);

  useEffect(() => {
    if (!profile?.id || pendingProfileRef.current === profile.id) return;
    pendingIntentsRef.current = loadPendingBulkPOIntents(localStorage, profile.id);
    setPendingIntentsView(snapshotPendingIntents(pendingIntentsRef.current));
    pendingProfileRef.current = profile.id;
  }, [profile?.id]);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (importingRef.current) return;
    const selected = Array.from(e.target.files || []);
    const valid: File[] = [];
    for (const f of selected) {
      if (f.size > 10 * 1024 * 1024) {
        toast('error', `${f.name} is too large. Maximum 10MB per file.`);
        continue;
      }
      if (!isOCRSupported(f)) {
        toast('error', `${f.name} is not a supported file type. Upload PDF or image files.`);
        continue;
      }
      valid.push(f);
    }
    if (valid.length > 0) {
      clearBatch();
      setFiles(valid);
    }
    e.target.value = '';
  };

  const handleParse = async () => {
    if (importingRef.current || files.length === 0) return;
    const request = ++parseSequence.current;
    setParsing(true);
    try {
      const results: ParsedPO[] = [];
      for (const [sourceIndex, file] of files.entries()) {
        try {
          const parsed = await parseWithVisionOCR(file, file.name, sourceIndex, products);
          if (request !== parseSequence.current) return;
          results.push(parsed);
        } catch (err) {
          if (request !== parseSequence.current) return;
          Sentry.captureException(toSentryError(err), { extra: { context: `Error parsing ${file.name}` } });
          results.push({
            source_file: file.name,
            source_index: sourceIndex,
            source_size: file.size,
            source_last_modified: file.lastModified,
            vendor_name: '',
            invoice_number: '',
            invoice_date: '',
            items: [],
            raw_text: '',
            parse_errors: [`Failed to process: ${err instanceof Error ? err.message : 'Unknown error'}`],
            expanded: true,
          });
        }
      }
      if (results.every((r) => r.items.length === 0)) {
        toast('error', 'Could not extract any line items from the uploaded files.');
      }
      setParsedPOs(results);
    } catch (err) {
      Sentry.captureException(toSentryError(err), { extra: { context: 'Parse error' } });
      toast('error', 'Error processing files');
    } finally {
      if (request === parseSequence.current) setParsing(false);
    }
  };

  // ---------- review edit handlers ----------

  const updatePOField = (poIdx: number, field: 'vendor_name' | 'invoice_number' | 'invoice_date', value: string) => {
    if (importingRef.current) return;
    setParsedPOs((prev) => {
      if (!prev?.[poIdx] || prev[poIdx].unconfirmed || confirmedSourceIndicesRef.current.has(prev[poIdx].source_index)) return prev;
      const copy = [...prev];
      copy[poIdx] = { ...copy[poIdx], [field]: value };
      return copy;
    });
  };

  const updateItemField = (
    poIdx: number,
    itemIdx: number,
    field: 'quantity_ordered' | 'unit_cost_text' | 'unit_size' | 'notes',
    value: string | number,
  ) => {
    if (importingRef.current) return;
    setParsedPOs((prev) => {
      if (!prev?.[poIdx] || prev[poIdx].unconfirmed || confirmedSourceIndicesRef.current.has(prev[poIdx].source_index)) return prev;
      const copy = [...prev];
      const items = [...copy[poIdx].items];
      items[itemIdx] = { ...items[itemIdx], [field]: value };
      copy[poIdx] = { ...copy[poIdx], items };
      return copy;
    });
  };

  const assignProduct = (poIdx: number, itemIdx: number, product: Product) => {
    if (importingRef.current) return;
    setParsedPOs((prev) => {
      if (!prev?.[poIdx] || prev[poIdx].unconfirmed || confirmedSourceIndicesRef.current.has(prev[poIdx].source_index)) return prev;
      const copy = [...prev];
      const items = [...copy[poIdx].items];
      items[itemIdx] = {
        ...items[itemIdx],
        matched_product: product,
        match_confidence: 1,
        unit_size: items[itemIdx].unit_size || product.unit_size || '',
      };
      copy[poIdx] = { ...copy[poIdx], items };
      return copy;
    });
    setProductSearchOpen(null);
    setProductQuery('');
  };

  const removeItem = (poIdx: number, itemIdx: number) => {
    if (importingRef.current) return;
    setParsedPOs((prev) => {
      if (!prev?.[poIdx] || prev[poIdx].unconfirmed || confirmedSourceIndicesRef.current.has(prev[poIdx].source_index)) return prev;
      const copy = [...prev];
      const items = copy[poIdx].items.filter((_, i) => i !== itemIdx);
      copy[poIdx] = { ...copy[poIdx], removedLine: true, items };
      return copy;
    });
  };

  const removePO = (poIdx: number) => {
    if (importingRef.current) return;
    setParsedPOs((prev) => {
      if (!prev?.[poIdx] || prev[poIdx].unconfirmed || confirmedSourceIndicesRef.current.has(prev[poIdx].source_index)) return prev;
      return prev.filter((_, i) => i !== poIdx);
    });
  };

  const toggleExpanded = (poIdx: number) => {
    setParsedPOs((prev) => {
      if (!prev) return prev;
      const copy = [...prev];
      copy[poIdx] = { ...copy[poIdx], expanded: !copy[poIdx].expanded };
      return copy;
    });
  };

  // ---------- import ----------

  const hasUnconfirmed = parsedPOs?.some(po => po.unconfirmed && !confirmedSourceIndices.has(po.source_index));
  const changedAccess = !!hasUnconfirmed && uncertainActor !== null && actor !== uncertainActor;
  const handleImport = async () => {
    if (importingRef.current || changedAccess || !parsedPOs || !profile) return;

    const remaining = parsedPOs.filter(po => !confirmedSourceIndicesRef.current.has(po.source_index));
    const importable = remaining.filter(po => !importPOBlockReason(po));

    if (importable.length === 0) {
      toast('error', 'Complete each PO line or remove unwanted lines before importing.');
      return;
    }

    importingRef.current = true;
    const resumedBatch = attemptedSave.current;
    attemptedSave.current = true;
    setProductSearchOpen(null);
    setProductQuery('');
    setUploading(true);
    let newSuccessCount = 0;
    let skippedCount = 0;
    // A completed pass must not hide unresolved documents that never entered the queue.
    const incompletePOCount = remaining.length - importable.length;
    let failedCount = incompletePOCount;
    let unclassifiedFailureCount = 0;

    try {
      for (const po of importable) {
        let awaitingReceipt = !!po.unconfirmed;
        let deadline: ReturnType<typeof setTimeout> | undefined;
        try {
          if (importPOBlockReason(po)) {
            toast('error', `${po.source_file}: complete every product line before importing.`);
            failedCount++;
            continue;
          }
          // Only an admin sends cost; a rep's import never carries the OCR cost.
          if (isAdmin && !savedLinesHaveWholeCentCosts(po)) {
            const reason = supplierSubtotalError(po) ?? unitCostError(po.items.find(costBlocksImport)!);
            toast('error', `${po.source_file}: fix the unit cost. ${reason}`);
            failedCount++;
            continue;
          }
          const intentKey = buildParsedPOIntentKey(po);
          if (!intentKey) {
            const missingField = !hasBulkPOIdentityText(po.vendor_name)
              ? 'vendor name'
              : 'vendor invoice number';
            toast('error', `${po.source_file}: enter the ${missingField} before importing.`);
            failedCount++;
            continue;
          }
          const deterministicIdempotencyKey = await buildBulkPOIdempotencyKey(profile.id, intentKey);
          const existingPendingIntent = getPendingBulkPOIntent(pendingIntentsRef.current, intentKey);
          const previouslyImportedPoId = existingPendingIntent?.status === 'imported'
            ? existingPendingIntent.poId
            : undefined;
          const pendingIntent = ensurePendingBulkPOIntent(
            pendingIntentsRef.current,
            intentKey,
            () => deterministicIdempotencyKey,
          );
          savePendingBulkPOIntents(localStorage, profile.id, pendingIntentsRef.current);

          const noteParts = [`Imported from PDF: ${po.source_file}`];
          if (po.invoice_number) noteParts.push(`Vendor ref: ${po.invoice_number}`);
          if (po.invoice_date) noteParts.push(`Vendor date: ${po.invoice_date}`);

          const itemsPayload = po.items.map((item) => {
            const line = {
              product_id: item.matched_product!.id,
              product_name: item.matched_product!.product_name,
              quantity_ordered: item.quantity_ordered,
              unit_size: item.unit_size || null,
              quantity_received: 0,
              notes: item.notes || null,
            };
            if (!isAdmin) return line;
            const unitCostCents = unitCostCentsOf(item);
            return {
              ...line,
              // savedLinesHaveWholeCentCosts refused any cost past two decimals
              // above, so this conversion is exact; both representations agree.
              unit_cost: purchaseOrderCentsToDollars(unitCostCents),
              unit_cost_cents: unitCostCents,
            };
          });
          const controller = new AbortController();
          deadline = setTimeout(() => controller.abort(), 60_000);
          refreshNeededRef.current = true;
          awaitingReceipt = true;
          const { data: poData, error: poError, status } = await supabase.rpc('save_purchase_order', {
            // Postgres uses NULL to select the create path; generated RPC types
            // cannot express nullability for a uuid parameter without a default.
            p_po_id: null as unknown as string,
            p_po_payload: {
              // The database allocates the number inside the same transaction
              // that inserts the PO, closing MAX+1 races between employees.
              po_number: null,
              // buildParsedPOIntentKey rejects an empty vendor before this RPC.
              vendor: trimBulkPOIdentityBoundary(po.vendor_name),
              status: 'draft',
              submitted_date: null,
              expected_delivery_date: null,
              notes: noteParts.join('\n'),
              // PostgreSQL alone derives the durable claim from vendor +
              // reference. This flag opts into that path without trusting a
              // browser-computed Unicode digest.
              bulk_import_intent_key: 'server-derived',
              bulk_import_vendor_reference: trimBulkPOIdentityBoundary(po.invoice_number),
              bulk_import_invoice_date: normalizeBulkPOInvoiceDate(po.invoice_date),
            },
            p_items: itemsPayload,
            p_performed_by: profile.id,
            p_idempotency_key: pendingIntent.idempotencyKey,
          }).abortSignal(controller.signal);

          if (poError) {
            awaitingReceipt = controller.signal.aborted || !definiteRefusal(status, poError, po.unconfirmed);
            throw poError;
          }
          if (!poData) throw new Error('Missing purchase order receipt');
          const savedPO = assertRpcResult<{
            po_id: string;
            status?: 'saved' | 'already_imported';
            po_number?: string;
          }>(poData, 'save_purchase_order');
          if (typeof savedPO.po_id !== 'string' || !savedPO.po_id.trim() || typeof savedPO.po_number !== 'string' || !savedPO.po_number.trim()) {
            throw new Error('Purchase order save did not return its ID and number');
          }
          awaitingReceipt = false;
          markBulkPOIntentImported(
            pendingIntentsRef.current,
            intentKey,
            savedPO.po_id,
            Date.now(),
            savedPO.po_number,
          );
          confirmedSourceIndicesRef.current.add(po.source_index);
          setConfirmedSourceIndices(new Set(confirmedSourceIndicesRef.current));
          savePendingBulkPOIntents(localStorage, profile.id, pendingIntentsRef.current);

          setPendingIntentsView(snapshotPendingIntents(pendingIntentsRef.current));
          const samePOReplay = Boolean(
            previouslyImportedPoId && previouslyImportedPoId === savedPO.po_id,
          );
          if (savedPO.status === 'already_imported' || samePOReplay) {
            skippedCount++;
            // The server may report an exact idempotency replay as "saved". A
            // matching browser marker proves it is the same PO, while a different
            // returned ID means an intentionally deleted PO was recreated.
          } else {
            newSuccessCount++;
            createdSourceIndicesRef.current.add(po.source_index);
            setCreatedSourceIndices(new Set(createdSourceIndicesRef.current));
          }
        } catch (error) {
          Sentry.captureException(toSentryError(error), { extra: { context: 'Error importing PO' } });
          const guidance = bulkPOImportFailureGuidance(error);
          if (guidance) toast('error', `${po.source_file}: ${guidance}`);
          if (awaitingReceipt) {
            setUncertainActor(actor);
            setParsedPOs(current => current?.map(row => row.source_index === po.source_index
              ? { ...row, unconfirmed: true } : row) ?? null);
            failedCount++;
            break;
          }
          if (po.unconfirmed) {
            setParsedPOs(current => current?.map(row => row.source_index === po.source_index
              ? { ...row, unconfirmed: false } : row) ?? null);
          }
          if (!guidance) unclassifiedFailureCount++;
          failedCount++;
        } finally {
          clearTimeout(deadline);
        }
      }

      setConfirmedSourceIndices(new Set(confirmedSourceIndicesRef.current));
      setCreatedSourceIndices(new Set(createdSourceIndicesRef.current));
      setPendingIntentsView(snapshotPendingIntents(pendingIntentsRef.current));
      sessionImportedCountRef.current += newSuccessCount;
      sessionSkippedCountRef.current += skippedCount;
      setUploadResults(failedCount === 0
        ? { imported: sessionImportedCountRef.current, skipped: sessionSkippedCountRef.current, failed: 0 }
        : null);

      if (newSuccessCount > 0) {
        const skippedSummary = sessionSkippedCountRef.current > 0
          ? ` ${sessionSkippedCountRef.current} document${sessionSkippedCountRef.current !== 1 ? 's were' : ' was'} already imported and skipped.`
          : '';
        const costNote = sessionSkippedCountRef.current > 0 && isAdmin
          ? ' Re-importing never changes saved PO lines or costs. Check skipped purchase order costs in Supplier POs.'
          : sessionSkippedCountRef.current > 0 ? ' Re-importing never changes saved PO lines.' : '';
        toast('success', `Imported ${sessionImportedCountRef.current} purchase order${sessionImportedCountRef.current !== 1 ? 's' : ''}.${skippedSummary}${costNote}`);
        // The parent closes this dialog on success. Let staff read combined retry results first.
        if (failedCount === 0 && !resumedBatch) {
          refreshNeededRef.current = false;
          clearBatch();
          onSuccess();
        }
      } else if (skippedCount > 0) {
        const costNote = isAdmin
          ? ' Re-importing never changes saved PO lines or costs. Check skipped purchase order costs in Supplier POs.'
          : ' Re-importing never changes saved PO lines.';
        const importedLabel = `purchase order${sessionImportedCountRef.current === 1 ? '' : 's'}`;
        const skippedLabel = `already imported document${sessionSkippedCountRef.current === 1 ? '' : 's'}`;
        toast('info', `This batch includes ${sessionImportedCountRef.current} ${importedLabel} and ${sessionSkippedCountRef.current} ${skippedLabel}.${costNote}`);
      }
      if (incompletePOCount > 0) {
        toast('error', 'Some purchase orders remain in review. Complete each line or follow the guidance shown on the order.');
      }
      if (unclassifiedFailureCount > 0) {
        toast('error', `${unclassifiedFailureCount} purchase order${unclassifiedFailureCount !== 1 ? 's' : ''} failed. Review and retry; successful imports will be skipped.`);
      }
    } finally {
      importingRef.current = false;
      setUploading(false);
    }
  };

  const handleClose = () => {
    if (importingRef.current) return;
    const unresolved = parsedPOs
      ?.filter(row => row.unconfirmed && !confirmedSourceIndicesRef.current.has(row.source_index))
      .map(row => ({ vendor: row.vendor_name.trim(), reference: row.invoice_number.trim() }));
    clearBatch();
    if (refreshNeededRef.current) {
      refreshNeededRef.current = false;
      onSuccess(unresolved);
    } else {
      onClose();
    }
  };

  const clearBatch = () => {
    parseSequence.current++;
    setParsing(false);
    attemptedSave.current = false;
    setUncertainActor(null);
    setShowRawText(null);
    setProductSearchOpen(null);
    setProductQuery('');
    setFiles([]);
    setParsedPOs(null);
    setUploadResults(null);
    confirmedSourceIndicesRef.current.clear();
    createdSourceIndicesRef.current.clear();
    sessionImportedCountRef.current = 0;
    sessionSkippedCountRef.current = 0;
    setConfirmedSourceIndices(new Set());
    setCreatedSourceIndices(new Set());
  };

  // ---------- derived stats ----------

  const totalMatched = parsedPOs?.reduce((sum, po) => sum + po.items.filter((i) => i.matched_product).length, 0) ?? 0;
  const totalRowsNeedingReview = parsedPOs?.reduce((sum, po) => sum + po.items.filter((item) => importRowError(item)).length, 0) ?? 0;
  const importablePOs = parsedPOs?.filter((po) => {
    if (confirmedSourceIndices.has(po.source_index)) return false;
    const intentKey = buildParsedPOIntentKey(po);
    // Persisted browser state is only a hint. The server owns duplicate
    // detection because an admin may have deleted the original PO since this
    // marker was written, intentionally making the document importable again.
    return intentKey !== null
      && !importPOBlockReason(po)
      && (!isAdmin || savedLinesHaveWholeCentCosts(po));
  }) ?? [];
  const totalImportableItems = importablePOs.reduce((sum, po) => sum + po.items.length, 0);

  const filteredProducts = products.filter((p) => {
    if (!productQuery.trim()) return true;
    const q = productQuery.toLowerCase();
    return (
      p.product_name.toLowerCase().includes(q) ||
      (p.sku && p.sku.toLowerCase().includes(q)) ||
      (p.vendor && p.vendor.toLowerCase().includes(q))
    );
  });

  // ---------- render ----------

  return (
    <Modal open={open} onClose={handleClose} closeDisabled={uploading} title="Import POs from Documents" size="large">
      <fieldset disabled={uploading} className="m-0 min-w-0 border-0 p-0">
      <div className="space-y-4" style={{ maxWidth: '900px' }}>
        {/* Instructions */}
        <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
          <div className="flex items-start gap-3">
            <Sparkles className="w-5 h-5 text-blue-600 shrink-0 mt-0.5" />
            <div className="text-sm text-blue-900">
              <p className="font-medium mb-1">Upload vendor invoices — PDF or photo</p>
              <ul className="list-disc list-inside space-y-0.5 text-xs">
                <li>Upload PDFs or photos (JPEG, PNG) of vendor invoices</li>
                <li>Google Vision OCR extracts vendor, invoice number, date, and line items</li>
                <li>Products are auto-matched to your catalog — review and correct before importing</li>
                <li>Each document creates a draft Purchase Order</li>
              </ul>
            </div>
          </div>
        </div>

        {/* State 1: File Selection */}
        {!parsedPOs && !uploadResults && (
          <>
            <div className="border-2 border-dashed border-gray-300 rounded-lg p-8 text-center">
              <Upload className="w-12 h-12 text-gray-400 mx-auto mb-3" />
              <input
                type="file"
                accept=".pdf,.jpg,.jpeg,.png,.webp,image/*"
                multiple
                onChange={handleFileChange}
                className="hidden"
                id="po-pdf-upload"
              />
              <label htmlFor="po-pdf-upload" className="cursor-pointer text-sm text-gray-600 hover:text-gray-900">
                {files.length > 0 ? (
                  <span className="text-crx-green font-medium">
                    {files.length} file{files.length !== 1 ? 's' : ''} selected:{' '}
                    {files.map((f) => f.name).join(', ')}
                  </span>
                ) : (
                  <span>
                    Click to upload
                    <br />
                    <span className="text-xs text-gray-500">PDF or image files (max 10MB each)</span>
                  </span>
                )}
              </label>
            </div>

            {files.length > 0 && (
              <Button onClick={handleParse} disabled={parsing} className="w-full">
                {parsing ? 'Processing with Vision OCR...' : `Process ${files.length} file${files.length !== 1 ? 's' : ''} with Vision OCR`}
              </Button>
            )}
          </>
        )}

        {/* State 2: Review & Edit */}
        {parsedPOs && !uploadResults && (
          <div className="space-y-4">
            {/* Summary cards */}
            <div className="grid grid-cols-3 gap-3">
              <div className="p-3 bg-green-50 border border-green-100 rounded-lg text-center">
                <CheckCircle className="w-5 h-5 text-green-600 mx-auto mb-1" />
                <p className="text-xl font-semibold text-green-600">{parsedPOs.length}</p>
                <p className="text-xs text-green-700">PO{parsedPOs.length !== 1 ? 's' : ''} parsed</p>
              </div>
              <div className="p-3 bg-green-50 border border-green-100 rounded-lg text-center">
                <CheckCircle className="w-5 h-5 text-green-600 mx-auto mb-1" />
                <p className="text-xl font-semibold text-green-600">{totalMatched}</p>
                <p className="text-xs text-green-700">Items matched</p>
              </div>
              <div className="p-3 bg-amber-50 border border-amber-100 rounded-lg text-center">
                <AlertCircle className="w-5 h-5 text-amber-600 mx-auto mb-1" />
                <p className="text-xl font-semibold text-amber-600">{totalRowsNeedingReview}</p>
                <p className="text-xs text-amber-700">Lines needing review</p>
              </div>
            </div>

            {/* Parsed POs accordion */}
            <div className="space-y-3 max-h-[500px] overflow-y-auto">
              {parsedPOs.map((po, poIdx) => {
                // The total sums every line, so any invalid cost makes it meaningless.
                const poTotalValid = po.items.length > 0 && po.items.every((item) => !importRowError(item) && hasWholeCentUnitCost(item));
                const poTotal = poTotalValid ? purchaseOrderCentsToDollars(po.items.reduce(
                  (sum, item) => sum + purchaseOrderLineTotalCents(item.quantity_ordered, purchaseOrderCentsToDollars(unitCostCentsOf(item))),
                  0,
                )) : 0;
                const subtotalError = isAdmin ? supplierSubtotalError(po) : null;
                const needsReview = isAdmin
                  ? !savedLinesHaveWholeCentCosts(po)
                  : po.items.some(item => !!item.reference_amount);
                const hasErrors = po.parse_errors.length > 0 || needsReview;
                const hasItems = po.items.length > 0;
                const missingIdentity = !hasBulkPOIdentityText(po.vendor_name)
                  ? 'Enter the vendor name.'
                  : !hasBulkPOIdentityText(po.invoice_number) ? 'Enter the vendor invoice number.' : null;
                const importBlockReason = [importPOBlockReason(po), hasItems && missingIdentity].filter(Boolean).join(' ');
                const intentKey = buildParsedPOIntentKey(po);
                const importedIntent = intentKey
                  ? getPendingBulkPOIntent(pendingIntentsView, intentKey)
                  : undefined;
                const alreadyImported = importedIntent?.status === 'imported' && !importBlockReason;
                const confirmedThisSession = confirmedSourceIndices.has(po.source_index);
                const createdThisSession = createdSourceIndices.has(po.source_index);

                return (
                  <fieldset key={poIdx} disabled={uploading || confirmedThisSession || po.unconfirmed} className="min-w-0 border border-gray-200 rounded-lg overflow-hidden">
                    {/* PO header */}
                    <div
                      className="p-4 bg-gray-50 flex items-center gap-3 cursor-pointer hover:bg-gray-100 transition-colors"
                      role="button"
                      tabIndex={0}
                      onClick={() => toggleExpanded(poIdx)}
                      onKeyDown={(e) => { if (e.target !== e.currentTarget) return; if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleExpanded(poIdx); } }}
                    >
                      {po.expanded ? (
                        <ChevronDown className="w-4 h-4 text-gray-500 shrink-0" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-gray-500 shrink-0" />
                      )}
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-medium text-nav-dark truncate">{po.source_file}</p>
                        <p className="text-xs text-secondary">
                          {po.vendor_name || 'No vendor'} &middot;{' '}
                          {po.invoice_number || 'No ref #'} &middot;{' '}
                          {po.items.length} item{po.items.length !== 1 ? 's' : ''}
                          {isAdmin && <> &middot;{' '}{poTotalValid ? fmt(poTotal) : '—'}</>}
                        </p>
                        {importBlockReason && (
                          <p role="status" className="mt-1 text-xs text-red-700">{importBlockReason}</p>
                        )}
                      </div>
                      {po.unconfirmed && !confirmedThisSession && (
                        <p role="alert" className="text-xs text-red-700">
                          Save unconfirmed. Later orders are paused. {changedAccess
                            ? 'Your access changed. Close and ask an admin to check Supplier POs'
                            : 'Retry this order unchanged or close to search Supplier POs'}{' '}
                          for each unconfirmed vendor reference. If no match appears, ask an admin to check before importing again.
                          Do not change the vendor or reference to start over.
                        </p>
                      )}
                      {alreadyImported && !createdThisSession && (
                        <Badge variant="info">Previously imported</Badge>
                      )}
                      {createdThisSession && <Badge variant="info">Save confirmed</Badge>}
                      {!po.unconfirmed && !confirmedThisSession && !alreadyImported && hasErrors && !hasItems && (
                        <Badge variant="error">Parse Failed</Badge>
                      )}
                      {!po.unconfirmed && !confirmedThisSession && !alreadyImported && importBlockReason && (hasItems || !hasErrors) && (
                        <Badge variant="error">Needs review</Badge>
                      )}
                      {!po.unconfirmed && !confirmedThisSession && !alreadyImported && !importBlockReason && hasErrors && hasItems && (
                        <Badge variant="warning">{needsReview ? 'Needs review' : 'Partial'}</Badge>
                      )}
                      {!po.unconfirmed && !confirmedThisSession && !alreadyImported && !importBlockReason && !hasErrors && hasItems && (
                        <Badge variant="success">Ready</Badge>
                      )}
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          removePO(poIdx);
                        }}
                        className="p-1 rounded text-gray-400 hover:text-red-500 hover:bg-red-50 transition-colors"
                        title="Remove this PO"
                        aria-label="Remove this PO"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    {/* Expanded content */}
                    {po.expanded && (
                      <div className="p-4 space-y-3">
                        {importBlockReason && importedIntent?.status === 'imported' && importedIntent.poNumber && (
                          <p className="text-sm text-blue-900">Check the previous import under {importedIntent.poNumber} in Supplier POs before retrying.</p>
                        )}
                        {alreadyImported && !createdThisSession && (
                          <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 text-sm text-blue-900">
                            {confirmedThisSession
                              ? `Already imported as ${importedIntent.poNumber || 'a purchase order'}. To re-import it after deletion, choose the files again.`
                              : `Previously imported as ${importedIntent.poNumber || 'a purchase order'}. Import will verify the live PO; if an admin deleted it, the document can be imported again.`}
                          </div>
                        )}
                        {/* Parse errors */}
                        {subtotalError && <p role="alert" className="text-sm text-red-600">{subtotalError}</p>}
                        {po.parse_errors.length > 0 && (
                          <div className="bg-amber-50 border border-amber-200 rounded-lg p-3">
                            <div className="flex items-center justify-between mb-1">
                              <p className="text-xs font-medium text-amber-800">Parse warnings:</p>
                              <button
                                onClick={() => {
                                  if (importingRef.current) return;
                                  setShowRawText(showRawText === po.source_index ? null : po.source_index);
                                }}
                                className="text-xs text-amber-700 underline hover:text-amber-900"
                              >
                                {showRawText === po.source_index ? 'Hide raw text' : 'Show raw text (debug)'}
                              </button>
                            </div>
                            <ul className="text-xs text-amber-700 space-y-0.5">
                              {po.parse_errors.map((err, i) => (
                                <li key={i}>&bull; {err}</li>
                              ))}
                            </ul>
                            {showRawText === po.source_index && po.raw_text && (
                              <pre className="mt-2 p-2 bg-white border border-amber-200 rounded text-xs text-gray-600 overflow-auto max-h-48 whitespace-pre-wrap font-mono">
                                {po.raw_text || '(no text extracted — PDF may be a scanned image)'}
                              </pre>
                            )}
                            {showRawText === po.source_index && !po.raw_text && (
                              <p className="mt-2 text-xs text-red-600 font-medium">
                                No text could be extracted. This PDF is likely a scanned image. Use the Blend Tickets OCR feature or a text-based PDF export from your vendor.
                              </p>
                            )}
                          </div>
                        )}

                        {/* Editable PO header fields */}
                        <div className="grid grid-cols-3 gap-3">
                          <div>
                            <label className="block text-xs font-medium text-secondary mb-1">Vendor</label>
                            <input
                              type="text"
                              value={po.vendor_name}
                              onChange={(e) => updatePOField(poIdx, 'vendor_name', e.target.value)}
                              list={`vendor-list-${poIdx}`}
                              placeholder="Vendor name..."
                              className="w-full px-2 py-1.5 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-crx-green/30 focus:border-crx-green"
                            />
                            <datalist id={`vendor-list-${poIdx}`}>
                              {vendors.map((v) => (
                                <option key={v} value={v} />
                              ))}
                            </datalist>
                          </div>
                          <div>
                            <label className="block text-xs font-medium text-secondary mb-1">Invoice / PO Ref</label>
                            <input
                              type="text"
                              value={po.invoice_number}
                              onChange={(e) => updatePOField(poIdx, 'invoice_number', e.target.value)}
                              placeholder="Reference #..."
                              className="w-full px-2 py-1.5 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-crx-green/30 focus:border-crx-green"
                            />
                          </div>
                          <div>
                            <label className="block text-xs font-medium text-secondary mb-1">Date</label>
                            <input
                              type="text"
                              value={po.invoice_date}
                              onChange={(e) => updatePOField(poIdx, 'invoice_date', e.target.value)}
                              placeholder="MM/DD/YYYY"
                              className="w-full px-2 py-1.5 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-crx-green/30 focus:border-crx-green"
                            />
                          </div>
                        </div>

                        {/* Line items table */}
                        {po.items.length > 0 ? (
                          <div className="overflow-x-auto">
                            <table className="w-full text-sm">
                              <thead>
                                <tr className="border-b border-gray-100 text-left text-xs text-secondary uppercase tracking-wide">
                                  <th className="px-3 py-2 font-medium">Extracted Name</th>
                                  <th className="px-3 py-2 font-medium">Matched Product</th>
                                  <th className="px-3 py-2 font-medium w-20">Conf.</th>
                                  <th className="px-3 py-2 font-medium w-24">Qty</th>
                                  {isAdmin && <th className="px-3 py-2 font-medium w-28">Unit Cost</th>}
                                  <th className="px-3 py-2 font-medium w-20">Size</th>
                                  {isAdmin && <th className="px-3 py-2 font-medium w-28">Total</th>}
                                  <th className="px-3 py-2 font-medium w-8" />
                                </tr>
                              </thead>
                              <tbody>
                                {po.items.map((item, itemIdx) => (
                                  <tr key={itemIdx} className="border-b border-gray-50 hover:bg-crx-green-tint transition-colors">
                                    <td className="px-3 py-2">
                                      <span className="text-xs text-secondary">{item.extracted_name}</span>
                                      {item.reference_amount && (
                                        <p className="mt-1 text-xs text-amber-800">Check the order quantity against the original. A package size can look like a quantity.</p>
                                      )}
                                    </td>
                                    <td className="px-3 py-2">
                                      {item.matched_product ? (
                                        <button
                                          onClick={() => {
                                            if (importingRef.current) return;
                                            setProductSearchOpen({ poIdx, itemIdx });
                                            setProductQuery('');
                                          }}
                                          className="text-left"
                                        >
                                          <p className="text-sm font-medium text-nav-dark hover:text-crx-green transition-colors">
                                            {item.matched_product.product_name}
                                          </p>
                                          <ProductOptionDetails product={item.matched_product as PickerProduct} />
                                        </button>
                                      ) : (
                                        <button
                                          onClick={() => {
                                            if (importingRef.current) return;
                                            setProductSearchOpen({ poIdx, itemIdx });
                                            setProductQuery(item.extracted_name);
                                          }}
                                          className="text-sm text-red-500 hover:text-red-700 font-medium flex items-center gap-1"
                                        >
                                          <Search className="w-3 h-3" />
                                          Select Product
                                        </button>
                                      )}
                                      {!item.matched_product && (
                                        <p className="mt-1 text-xs text-red-600">Match a product or remove this line.</p>
                                      )}
                                    </td>
                                    <td className="px-3 py-2">
                                      {item.match_confidence >= 0.85 ? (
                                        <Badge variant="success">High</Badge>
                                      ) : item.match_confidence >= 0.7 ? (
                                        <Badge variant="warning">Med</Badge>
                                      ) : item.matched_product ? (
                                        <Badge variant="default">Manual</Badge>
                                      ) : (
                                        <Badge variant="error">None</Badge>
                                      )}
                                    </td>
                                    <td className="px-3 py-2">
                                      {importQuantityError(item) && (
                                        <p id={`po-${poIdx}-item-${itemIdx}-quantity-error`} className="mb-1 text-xs text-red-600">
                                          Enter a quantity greater than zero or remove this line.
                                        </p>
                                      )}
                                      <input
                                        type="number"
                                        value={item.quantity_ordered || ''}
                                        aria-label={`Quantity for ${item.extracted_name}, PO ${poIdx + 1}, line ${itemIdx + 1}`}
                                        aria-invalid={Boolean(importQuantityError(item))}
                                        aria-describedby={importQuantityError(item)
                                          ? `po-${poIdx}-item-${itemIdx}-quantity-error` : undefined}
                                        onChange={(e) =>
                                          updateItemField(poIdx, itemIdx, 'quantity_ordered', parseFloat(e.target.value) || 0)
                                        }
                                        min="0"
                                        className={`w-full px-2 py-1 text-sm border rounded-lg focus:outline-none focus:ring-1 focus:ring-crx-green/30 focus:border-crx-green ${
                                          importQuantityError(item) ? 'border-red-400' : 'border-gray-200'
                                        }`}
                                      />
                                    </td>
                                    {isAdmin && (
                                      <ImportUnitCost
                                        item={item}
                                        id={`po-${poIdx}-item-${itemIdx}`}
                                        onChange={value => updateItemField(poIdx, itemIdx, 'unit_cost_text', value)}
                                      />
                                    )}
                                    <td className="px-3 py-2">
                                      <input
                                        type="text"
                                        value={item.unit_size}
                                        onChange={(e) => updateItemField(poIdx, itemIdx, 'unit_size', e.target.value)}
                                        className="w-full px-2 py-1 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-crx-green/30 focus:border-crx-green"
                                        placeholder="GL"
                                      />
                                    </td>
                                    {isAdmin && (
                                    <td className="px-3 py-2 font-mono text-sm text-nav-dark">
                                      {hasWholeCentUnitCost(item)
                                        ? fmt(purchaseOrderCentsToDollars(
                                          purchaseOrderLineTotalCents(item.quantity_ordered, purchaseOrderCentsToDollars(unitCostCentsOf(item))),
                                        ))
                                        : '—'}
                                    </td>
                                    )}
                                    <td className="px-3 py-2">
                                      <button
                                        onClick={() => removeItem(poIdx, itemIdx)}
                                        className="p-1 rounded text-gray-400 hover:text-red-500 hover:bg-red-50 transition-colors"
                                        aria-label="Remove item"
                                      >
                                        <Trash2 className="w-3 h-3" />
                                      </button>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                              {isAdmin && (
                              <tfoot>
                                <tr className="border-t border-gray-200">
                                  <td colSpan={6} className="px-3 py-2 text-right text-xs font-medium text-secondary">
                                    PO Total
                                  </td>
                                  <td className="px-3 py-2 font-mono text-sm font-semibold text-nav-dark">
                                    {poTotalValid ? fmt(poTotal) : '—'}
                                  </td>
                                  <td />
                                </tr>
                              </tfoot>
                              )}
                            </table>
                          </div>
                        ) : (
                          <p className="text-sm text-secondary text-center py-4">
                            No items could be extracted from this PDF.
                          </p>
                        )}
                      </div>
                    )}
                  </fieldset>
                );
              })}
            </div>

            {/* Action buttons */}
            <div className="flex justify-between items-center pt-2">
              <Button variant="secondary" disabled={uploading || hasUnconfirmed}
                onClick={() => { if (!importingRef.current && !hasUnconfirmed) clearBatch(); }}>
                Choose Different Files
              </Button>
              <Button onClick={handleImport} disabled={uploading || changedAccess || importablePOs.length === 0}>
                {uploading
                  ? 'Importing...'
                  : `Import ${importablePOs.length} PO${importablePOs.length !== 1 ? 's' : ''} (${totalImportableItems} item${totalImportableItems === 1 ? '' : 's'})`}
              </Button>
            </div>
          </div>
        )}

        {/* State 3: Results */}
        {uploadResults && (
          <div className="space-y-4">
            <div className="bg-green-50 border border-green-200 rounded-lg p-6 text-center">
              <CheckCircle className="w-10 h-10 text-green-600 mx-auto mb-3" />
              <p className="text-lg font-semibold text-green-800">Import Complete</p>
              <div className="text-sm text-green-700 mt-2 space-y-1">
                <p>Successfully imported: {uploadResults.imported} purchase order{uploadResults.imported !== 1 ? 's' : ''}</p>
                {uploadResults.skipped > 0 && (
                  <p>Already imported and skipped: {uploadResults.skipped}</p>
                )}
                {uploadResults.failed > 0 && (
                  <p className="text-red-600">Failed: {uploadResults.failed}</p>
                )}
              </div>
            </div>
            <div className="flex justify-end">
              <Button onClick={handleClose}>Close</Button>
            </div>
          </div>
        )}
      </div>
      </fieldset>

      {/* Product Search Modal */}
      {!uploading && productSearchOpen && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-[60] p-4">
          <div className="bg-white rounded-xl shadow-2xl w-full max-w-lg">
            <div className="p-5 border-b border-gray-100">
              <h3 className="text-lg font-semibold font-heading text-nav-dark">
                Select <span className="split-heading-accent">Product</span>
              </h3>
              {parsedPOs && (
                <p className="text-xs text-secondary mt-1">
                  Matching: &ldquo;{parsedPOs[productSearchOpen.poIdx]?.items[productSearchOpen.itemIdx]?.extracted_name}&rdquo;
                </p>
              )}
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
                  <p className="text-sm text-secondary py-4 text-center">No products found</p>
                ) : (
                  filteredProducts.map((p) => (
                    <ProductSearchResultRow
                      key={p.id}
                      product={p}
                      onClick={() => assignProduct(productSearchOpen.poIdx, productSearchOpen.itemIdx, p)}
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
    </Modal>
  );
}
