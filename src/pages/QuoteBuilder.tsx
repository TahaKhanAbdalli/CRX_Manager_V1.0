import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useNavigate, useLocation } from 'react-router-dom';
import {
  Save,
  Send,
  ShoppingCart,
  Plus,
  Trash2,
  Search,
  ChevronDown,
  ChevronRight,
  Download,
  AlertTriangle,
  Pencil,
  RotateCcw,
  Eye,
  EyeOff,
  Check,
  CheckCircle,
  Copy,
  CalendarClock,
  PackageOpen,
  XCircle,
  Ban,
  Undo2,
  ArrowLeft,
  Clock,
  Lock,
  ArrowUp,
  ArrowDown,
} from 'lucide-react';
import Card from '../components/ui/Card';
import Tabs from '../components/ui/Tabs';
import AddCropProgramDialog from '../components/quotes/AddCropProgramDialog';
import { LastChargedPricesCard } from '../components/quotes/LastChargedPrices';
import NumberBox from '../components/quotes/NumberBox';
import PdfPagePreview from '../components/quotes/PdfPagePreview';
import { useLastChargedPrices } from '../hooks/useLastChargedPrices';
import { LoadFailedState } from '../components/ui/EmptyState';
import Button from '../components/ui/Button';
import { QuoteCreditStatus, TierMismatchNote } from '../components/quotes/QuoteCustomerChecks';
import { readAssignedTier } from '../lib/customerTier';

// Ties a "quote at this tier anyway" tick to one quote, customer and pair of tiers, so opening another
// quote, or the customer's assigned tier changing, never inherits it.
const tierChoiceKey = (quoteId: string | null | undefined, customerId: string, tier: number, assignedTier: number) =>
  `${quoteId ?? 'new'}:${customerId}:${tier}:${assignedTier}`;
import CustomerSearchPicker, { CUSTOMER_SEARCH_SELECT, type CustomerSearchResult } from '../components/customers/CustomerSearchPicker';
import FieldSearchPicker, { FIELD_SEARCH_SELECT, type FieldSearchResult } from '../components/fields/FieldSearchPicker';
import { fetchAllRows, fetchAllRowsForIds, pageWithList } from '../lib/pagedRead';
import { billableAcres } from '../lib/fieldGeometry';
import Modal from '../components/ui/Modal';
import ConfirmModal from '../components/ui/ConfirmModal';
import RecordVersionConflictDialog from '../components/ui/RecordVersionConflictDialog';
import UnsavedChangesModal from '../components/ui/UnsavedChangesModal';
import { useToast } from '../components/ui/Toast';
import Badge, { statusToBadgeVariant } from '../components/ui/Badge';
import { useAuth } from '../contexts/AuthContext';
import { useBelowCostApproval } from '../contexts/BelowCostApprovalContext';
import { useUnsavedChanges } from '../hooks/useUnsavedChanges';
import { useLatestRef } from '../hooks/useLatestRef';
import { useLoad } from '../hooks/useLoad';
import { useSaveShortcut } from '../hooks/useSaveShortcut';
import { sanitizeError, supabase, supabaseUntyped, assertRpcResult, checkMutationResult, hasRpcCode, rpcAuthErrorMessage, rpcCodeDetail, RpcErrorCodes } from '../lib/db';
import {
  convertQuoteToOrderWithRowVersion,
  createQuoteVersionWithRowVersion,
  isMissingLifecycleSignature,
  restoreQuoteVersionWithRowVersion,
} from '../lib/quoteLifecycleRpc';
import { runCriticalAction } from '../lib/criticalAction';
import { Sentry } from '../lib/sentry';
import { useIdempotencyKey } from '../hooks/useIdempotencyKey';
import { getIdempotencyBindingRejection, getIdempotencyMismatchResult, isDefinitiveRpcRejection } from '../lib/idempotency';
import { clearPendingRetry, loadPendingRetry, markPendingRetryForCheck, savePendingRetry, type PendingRetry } from '../lib/pendingRetry';
import { logActivity } from '../lib/activityLogger';
import { PRODUCT_COLUMNS, QUOTE_COLUMNS, QUOTE_ITEM_COLUMNS, fetchAdminCostFields, withAdminCost, withAdminCosts, withAdminNestedCosts } from '../lib/costFields';
import { formatUSD, formatCents, quantityTimesDollarsCents } from '../lib/money';
import { formatMsrp } from '../lib/productMsrp';
import BookingDrawLines, { type DrawRow } from '../components/quotes/BookingDrawLines';
import RolloverClosePrompt from '../components/quotes/RolloverClosePrompt';
import { BelowCostApprovalHandledError, isBelowCostApprovalHandledError, withBelowCostReason } from '../lib/belowCostApproval';
import { acresForUnits, catalogPricePerAcre, computeQuoteTotals, exactRound2, finiteQuoteRate, sellsWholeItems, unitsForAcres, getQuoteTierPrice, isTierPriceMissing, recalcItem as recalcQuoteLine, savedPriceUnit, pdfLineRate } from '../lib/quoteCalc';
import { findQuoteSaveProblems, notSavedMessage, typedQuantityNotes, type SaveProblemTarget } from '../lib/quoteSaveCheck';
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
import { notifyLargeOrder, notifyCreditLimitExceeded } from '../lib/notificationTriggers';
import { warnIfOverCreditLimit } from '../lib/creditLimit';
import { sendOrderConfirmedEmail } from '../lib/orderConfirmedEmail';
import { trackBusinessEvent } from '../lib/metrics';
import { localDatePlusDays, localToday, parseLocalDate, todayInBusinessTz } from '../lib/dateUtils';
import { computeSeason, quoteSeasonEnd } from '../utils/season';
import { loadQuoteValidDays, pickedExpiryStart, loadTimingWindows, timingWindowStart, type BookingTiming, type BookingConfidence, type TimingWindows } from '../lib/appSettingDefaults';
import Select from '../components/ui/Select';
import { downloadQuotePdf, generateQuotePdf } from '../lib/quotePdf';
import { PER_ACRE_LAYOUT } from '../lib/quotePdfLayout';
import { sendEmail, pdfToBase64, buildEmailHtml } from '../lib/emailService';
import { escapeHtml } from '../lib/proofNotification';
import { checkRUPCompliance } from '../lib/rupCompliance';
import { preferredQuoteNotes } from '../lib/quoteNotes';
import { assignQuoteProduct, rateSwitchNote } from '../lib/quoteProductLine';
import { appendQuoteProgramSections, type QuoteProgramImportResult } from '../lib/quoteProgramImport';
import { adaptQuoteVersionList, orderedQuoteVersionHistory, type QuoteVersionRow, type UnreadableQuoteVersion } from '../lib/quoteVersionAdapter';
import { resendRequiredMessage, samePrice, sentItemsOf, sentLineState, unsentQuoteChange, type PriceLockLine, type QuotePriceChange } from '../lib/quotePriceLock';
import Breadcrumbs from '../components/ui/Breadcrumbs';
import HelpTip from '../components/ui/HelpTip';
import Dropdown from '../components/ui/Dropdown';
import DatePicker from '../components/ui/DatePicker';
import Switch from '../components/ui/Switch';
import TransactionThread from '../components/ui/TransactionThread';
import ActionMenu, { type ActionMenuItem } from '../components/ui/ActionMenu';
import { useIsBelowXl, useIsPhone } from '../hooks/useIsPhone';
import { lineNeedsRemoveConfirm, primaryAction, removeSectionMessage, sectionDrawnBlockReason, sectionNeedsRemoveConfirm, todaysPricesMessage } from '../lib/quoteBuilderView';
import { formatChargedOn } from '../lib/lastChargedPrices';
import { quoteBadgeVariant, quoteStatusLabel } from '../lib/quoteStatusLabel';
import CommissionSplitEditor from '../components/ui/CommissionSplitEditor';
import QuoteSplitNote, { type SplitNote } from '../components/quotes/QuoteSplitNote';
import { customerSplit, sameSplit } from '../lib/commissionSplitSource';
import { customerRepDefault, NO_REP, preparedByName, quoteRepErrorMessage, repOptions, useStaffDirectory } from '../lib/quoteSalesRep';
import { useStaleQuoteCheck } from '../hooks/useGuardrails';
import GuardrailBanner from '../components/ui/GuardrailBanner';
import { FullToteOnlyBadge, PolicyBadge, normalizeReturnPolicy, productPackageText, type ProductOptionPresentationModel } from '../components/products/ProductOptionPresentation';
import { ProductSearchResultRow } from '../components/products/ProductSearchResultRow';
import { rateUnitOptionsForProduct } from '../lib/units';
import { useProductParents } from '../lib/productParents';
import { QuoteLineCost } from '../components/quotes/QuoteLineCost';
import QuoteLineAdjuvants from '../components/quotes/QuoteLineAdjuvants';
import { useCancelledRegistrations } from '../lib/epaRegistrationStatus';
import type {
  Quote,
  QuoteSection,
  QuoteItem,
  QuoteVersion,
  QuotePdfTemplate,
  QuoteTemplate,
  Product,
  Customer,
  UnitConversion,
  CommissionSplit,
  QuoteStatus,
  BookingSettlement,
  JobStatus,
} from '../types';
import type { Json } from '../types/supabase';
import { pairCompareLines } from '../lib/quoteCompare';
import {
  SECTION_NAME_SUGGESTIONS, appendSection, copyMessage, copySection, fillBlankAcres, fillHint, fillPreview, fillResult, lineIsComplete,
  moveBlockedReason, moveSection, parseSectionAcres, passAcres, passLineCount, passPerAcre, passTotal,
} from '../lib/quoteSectionPasses';

interface LocalSection {
  _key: string;
  id?: string;
  section_name: string;
  sort_order: number;
  section_notes: string | null;
  section_header_notes: string | null;
  needed_by_date: string | null;
  field_id: string | null;
  timing?: BookingTiming | null;
  confidence?: BookingConfidence | null;
  /** Set by the one-time switch-on (Mason, 2026-11-20 rule 7) until a rep changes or reviews the level. */
  confidence_set_at_switch_on?: boolean;
  /** The rep tapped Mark reviewed: the next save clears the switch-on tag. */
  confidence_reviewed?: boolean;
  /** The level as loaded: the tag shows only while the level is still that one (a changed level clears it on save). */
  confidence_loaded?: BookingConfidence | null;
  items: LocalItem[];
}

const TIMING_OPTIONS = [
  { value: 'pre_plant', label: 'Pre-plant' },
  { value: 'in_season', label: 'In season' },
  { value: 'late_summer', label: 'Late summer' },
];
// Booking levels (Mason, 2026-11-20): Firm, Maybe, or blank shown as Just quoting. Likely is gone.
const CONFIDENCE_LEVELS: { value: BookingConfidence | null; label: string; help: string }[] = [
  { value: 'firm', label: 'Firm', help: 'Buys and holds stock for this grower.' },
  { value: 'maybe', label: 'Maybe', help: 'Counts in the Maybe planning total on Purchasing. Never holds or buys.' },
  { value: null, label: 'Just quoting', help: 'Price only. Nothing is held or bought.' },
];
const FIRM_DRAFT_HELP = 'Holds stock once this booking is sent. Nothing is held while it is a draft.';
// PR 6 auto-save (#3285): Mason asked for every 30 seconds.
const AUTO_SAVE_MS = 30_000;
// What save_quote's reply writes back into the sections (ids, level baselines): not the rep's edits.
const AUTO_SAVE_BOOKKEEPING = new Set(['id', 'confidence_loaded', 'confidence_set_at_switch_on']);
// Matches no form, so the quote stays unsaved until the next save.
const EDITED_DURING_AUTO_SAVE = JSON.stringify(['edited during auto-save']);
const AUTO_SAVE_BUSY = 'An auto-save is finishing. Try again in a moment.';
// A save clears each saved level's review tick, so the form it leaves matches the sent one either way.
const matchesAutoSaved = (sent: string, now: string): boolean => now === sent
  || now === JSON.stringify(JSON.parse(sent), (key, value) => (key === 'confidence_reviewed' ? undefined : value));
const confidenceLevel = (value: BookingConfidence | null | undefined) =>
  CONFIDENCE_LEVELS.find((level) => level.value === (value ?? null)) ?? CONFIDENCE_LEVELS[2];
const CONFIDENCE_BADGE: Record<string, 'success' | 'warning' | 'default'> = { firm: 'success', maybe: 'warning', quote: 'default' };
// A section's level as saved: the picker's value, its saved baseline and the switch-on tag.
const loadedLevel = (s: { confidence?: BookingConfidence | null; confidence_set_at_switch_on?: boolean }) => ({
  confidence: s.confidence ?? null,
  confidence_loaded: s.confidence ?? null,
  confidence_set_at_switch_on: s.confidence_set_at_switch_on === true,
});

type CalcMode = 'rate_acres' | 'units_direct';

// Keeps the reason-bearing retry key safely below PostgreSQL B-tree entry limits.
// The server independently fingerprints the full request, so the exact reason
// remains bound to the idempotency receipt rather than being trusted from the key.
const MAX_REVERT_REASON_LENGTH = 500;
const DRAFT_EDIT_PERMISSION_MESSAGE = 'Only this draft’s creator or an admin can edit it.';

interface LocalItem {
  _key: string;
  id?: string;
  product_id: string;
  sort_order: number;
  notes: string | null;
  price_per_unit: number;
  price_override: number | null;
  current_cost: number;
  // The cost save_quote recorded when this saved line was quoted (cost_at_quote_cents), with the
  // saved row and product it belongs to. The server keeps that cost while the line keeps that row
  // and product, so the page prices the line from it instead of today's product cost; a new line,
  // or one saved as a replacement row after a product switch, takes today's cost, as the server
  // stamps it. Absent for non-admins.
  quoted_cost?: { rowId: string; productId: string; cost: number };
  // "Use today's price" (20261027040000): once the quote has been sent, a saved line keeps its
  // stored price (savedLineIdsRef) unless it has a manual price or this asks for today's price.
  use_todays_price?: boolean;
  // A higher booked price on a sent quote needs the rep's "grower agreed" tick (20261029120000).
  // Holds the price, in cents, the tick confirmed, so changing the price again clears it.
  grower_confirmed_cents?: number;
  suggested_rate: string | null;
  actual_rate: number | null;
  rate_unit: string | null;
  oz_per_acre: number | null;
  price_per_acre: number | null;
  acres: number | null;
  // Where this page set the acres: a field pick or the Acres box. Not saved, so a loaded line has
  // neither, and a cleared field keeps its acres even when they equal the field's: the source
  // cannot be told apart, and guessing could delete typed acres.
  acres_source?: 'field' | 'typed';
  // A new line's acres this page copied from the line above or the section's field, so the rep
  // need not retype them (Mason, 2026-11-24). A one-time copy, so the hint says "Copied". Shown as a hint by the Acres box until the rep types
  // there; not saved. A prefilled line with nothing else in it still counts as untouched.
  // 'field_changed': the section's field changed or was cleared after these acres were set. Acres
  // are never rewritten then, only flagged for the rep to check (Mason, 2026-11-27, #2713).
  // 'product_changed': the line's product was swapped while it had acres, saved lines too, since
  // a loaded line has no marker (Sol round 8, #2713).
  // 'customer_changed': the quote's customer changed while the line had acres (Sol round 9, #2713).
  // from_qty: figured from a typed quantity (quantity ÷ rate); until checked, more typing refigures them.
  acres_prefill?: 'line_above' | 'field' | 'field_changed' | 'product_changed' | 'customer_changed' | 'from_qty';
  // The rep confirmed these flagged acres when saving: no longer highlighted. A later field change
  // or product change flags them again (Mason, 2026-11-27, #2713).
  acres_confirmed?: boolean;
  // Shown under the rate after a switch to a different product, until the rep edits the rate. Not saved.
  rate_note?: string;
  total_units_needed: number | null;
  unit_size: string | null;
  profit: number;
  total_price: number;
  net_margin: number;
  product?: Product;
  calc_mode: CalcMode;
  price_unit: string | null;
}

// The picked customer's tier and default commission split set the quote's; the contact columns
// feed the PDF and email.
const QUOTE_CUSTOMER_SELECT =
  `${CUSTOMER_SEARCH_SELECT}, assigned_tier, default_commission_split, email, phone, billing_address, contact_name, assigned_sales_rep`;
type QuoteCustomer = CustomerSearchResult
  & Pick<Customer, 'assigned_tier' | 'default_commission_split' | 'email' | 'phone' | 'billing_address' | 'contact_name' | 'assigned_sales_rep'>;

// A section's field supplies its acres (override → measured → legacy total).
const QUOTE_FIELD_SELECT = `${FIELD_SEARCH_SELECT}, measured_acres, override_acres`;
type FieldOption = FieldSearchResult & {
  customer_id: string | null;
  total_acres: number | null;
  measured_acres: number | null;
  override_acres: number | null;
};


interface ActivePlannedHold {
  product_id: string;
  quantity: number;
  expires_at: string | null;
}

// The line table's "no unit" choice (the old select's "--" option).
const NO_UNIT = '__none__';
// Text-link buttons in the Products tab: 44 px tall below 768 px; from 768 px a 40 px hit area
// (an invisible ::after) so the link does not stretch its row.
// Real box (no pseudo area) for links that sit next to each other, so hit areas can't overlap.
const LINK_BOX = 'min-h-11 md:inline-flex md:min-h-10 md:items-center';
const LINK_HIT = "relative min-h-11 md:min-h-0 after:absolute after:inset-x-0 after:top-1/2 after:h-10 after:-translate-y-1/2 after:content-['']";
// A section's two notes: the PDF prints section_header_notes above its products, section_notes below.
const SECTION_NOTE_FIELDS = ['section_header_notes', 'section_notes'] as const;
type SectionNoteField = (typeof SECTION_NOTE_FIELDS)[number];
// Product picker: rows shown per "Show more" press, and its category toggles.
const PRODUCT_PICKER_PAGE = 50;
const PRODUCT_CATEGORY_FILTERS = ['All', 'Herbicide', 'Fungicide', 'Insecticide', 'Adjuvant', 'Fertilizer', 'Seed treatment'] as const;
type ProductCategoryFilter = typeof PRODUCT_CATEGORY_FILTERS[number];
// Fertilizer covers Foliar, Liquid and Dry Water Soluble Fertilizer; the rest match exactly (any case).
const matchesProductCategory = (category: string | null | undefined, filter: ProductCategoryFilter) => {
  if (filter === 'All') return true;
  const c = (category ?? '').trim().toLowerCase();
  return filter === 'Fertilizer' ? c.includes('fertilizer') : c === filter.toLowerCase();
};
// Number boxes in the line table and cards: 44 px below 768 px, 40 px above.
const LINE_INPUT = 'w-full min-w-0 h-11 md:h-10 px-2 rounded-lg border text-base md:text-sm text-right text-nav-dark tabular-nums focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green disabled:bg-gray-50 disabled:cursor-not-allowed';
// A number and its unit in one box: the input on the left, the unit on a cream strip on the right.
// The caller adds the border colour (the input's hand-set states tint the whole box).
const UNIT_BOX = 'flex w-full min-w-0 h-11 md:h-10 items-stretch overflow-hidden rounded-lg border focus-within:border-crx-green focus-within:ring-2 focus-within:ring-crx-green/20 has-[input:disabled]:bg-gray-50!';
const UNIT_BOX_INPUT = 'w-full min-w-0 flex-1 bg-transparent px-1.5 text-base md:text-sm text-right text-nav-dark tabular-nums focus:outline-none disabled:cursor-not-allowed';
const UNIT_STRIP = 'shrink-0 flex items-center border-l border-gray-200 bg-cream px-2 text-sm text-secondary';
// The unit Dropdown as the box's right end: its trigger loses its own border and fills the strip.
// The box clips the trigger's ring, so keyboard focus (RAC's data-focus-visible) tints it and draws an inset ring.
const UNIT_SELECT = 'w-auto! shrink-0 max-w-[60%] border-l border-gray-200 bg-cream [&_button]:h-full [&_button]:rounded-none [&_button]:border-0 [&_button]:bg-transparent [&_button]:gap-0.5 [&_button]:px-1.5 [&_button_svg]:h-3.5 [&_button_svg]:w-3.5 [&_button[data-focus-visible]]:bg-crx-green-tint [&_button[data-focus-visible]]:ring-2 [&_button[data-focus-visible]]:ring-inset [&_button[data-focus-visible]]:ring-crx-green/40';
const UNIT_LABEL = 'flex shrink-0 items-center border-l border-gray-200 bg-cream px-1.5 text-sm text-gray-700 whitespace-nowrap';

// One muted line under a quote line's product name: SKU, family and package, the fields
// ProductOptionDetails shows, without their labels. Missing ones are left out.
function productMetaLine(p: ProductOptionPresentationModel): string {
  return [p.sku, p.product_family?.name, productPackageText(p)].filter(Boolean).join(' · ');
}

/** What happened to a line's rate after a product switch (PR 8). Staff only. */
function RateNote({ item, hidden }: { item: LocalItem; hidden: boolean }) {
  const id = rateNoteId(item, hidden);
  return id ? <p id={id} role="status" className="mt-1 text-xs text-amber-800">{item.rate_note}</p> : null;
}
/** The rate note's id while it shows, for the rate box's aria-describedby. */
function rateNoteId(item: LocalItem, hidden: boolean): string | undefined {
  return item.rate_note && !hidden ? `line-rate-note-${item._key}` : undefined;
}

/** A line's Acres box. Auto-filled acres stay highlighted, saying where they came from, until the
 *  rep types there or confirms them when saving (Mason, #2445). */
function LineAcres({ item, onAcres, disabled }: { item: LocalItem; onAcres: (acres: number | null) => void; disabled: boolean }) {
  const hintId = `line-acres-hint-${item._key}`;
  const unchecked = item.acres != null && !!item.acres_prefill && !item.acres_confirmed;
  return (
    <>
      <input
        type="number"
        value={item.acres ?? ''}
        onChange={(e) => onAcres(e.target.value ? parseFloat(e.target.value) : null)}
        aria-label="Acres"
        aria-describedby={unchecked ? hintId : undefined}
        disabled={disabled}
        className={`${LINE_INPUT} ${unchecked ? 'border-amber-400 bg-amber-50' : 'border-gray-300'}`}
        step="any"
        min={0}
      />
      {unchecked && (
        <p id={hintId} className="mt-1 text-xs text-amber-800">
          {item.acres_prefill === 'line_above' ? 'Copied from line above'
            : item.acres_prefill === 'field_changed' ? 'Field changed'
            : item.acres_prefill === 'product_changed' ? 'Product changed'
            : item.acres_prefill === 'customer_changed' ? 'Customer changed'
            : item.acres_prefill === 'from_qty' ? 'Figured from quantity' : 'Filled from field'}: check
        </p>
      )}
    </>
  );
}

/** A job is planned on the section's largest acres: a rate with no acres anywhere would plan it on 0 (Sol HIGH). */
const plansOnZeroAcres = (items: LocalItem[]) =>
  items.some((i) => (i.actual_rate ?? 0) > 0) && !items.some((i) => (i.acres ?? 0) > 0);

/** KI-193: the database names the line or rolled-over product a first send refused and what to do. */
const isNamedSendRefusal = (err: unknown) =>
  [RpcErrorCodes.QUOTE_FIRST_SEND_NOT_READY, RpcErrorCodes.ROLLOVER_SOURCE_CHANGED,
    RpcErrorCodes.ROLLOVER_FIRM_NEEDS_DATE, RpcErrorCodes.ROLLOVER_SOURCE_NOT_SENT].some((code) => hasRpcCode(err, code));

/** A section note's box, drawn where its text prints. Clear empties it and keeps it open; Remove
 *  closes it. An empty note saves as none either way. */
// A hand-typed quantity stays until the rep refigures it from rate × acres, or refigures acres from it (Mason, 2026-12-14).

/** One dialog before scheduling: a typed quantity the job will take as it is, and the draft warning. */
function scheduleConfirmMessage(typedQuantities: string, isDraft: boolean): string {
  return [
    typedQuantities && `${typedQuantities} The job will use the quantity entered by hand: that much is held for the job and billed, and it comes off what is left on this booking. To use rate × acres instead, cancel${isDraft ? '' : ', revise the booking'}, press Refigure qty or correct the line, and save first.`,
    isDraft && "This booking is still a draft and hasn't been sent to the customer yet. You can schedule a job now, but the booking and its pricing may still change before it's sent. Continue?",
  ].filter(Boolean).join(' ');
}

// A typed rate refigures a rate x acres line; a hand-typed quantity stays put and only its $/acre follows the rate.
function ratePatch(item: LocalItem, value: string): Partial<LocalItem> {
  return {
    actual_rate: value ? parseFloat(value) : null,
    calc_mode: item.calc_mode === 'units_direct' ? 'units_direct' : 'rate_acres',
    rate_note: undefined,
  };
}

function HandTypedQuantityNote({ item, locked, acresLocked, canRefigureQty, canRefigureAcres, onRefigureQty, onRefigureAcres }: {
  item: LocalItem; locked: boolean; acresLocked: boolean; canRefigureQty: boolean; canRefigureAcres: boolean;
  onRefigureQty: () => void; onRefigureAcres: () => void;
}) {
  if (item.calc_mode !== 'units_direct') return null;
  return (
    <p className="mt-1 flex items-center gap-2 text-xs text-crx-green">
      Entered by hand
      {!locked && canRefigureQty && (
        <button type="button" onClick={onRefigureQty} className="underline hover:no-underline" aria-label="Refigure quantity from rate and acres">
          Refigure qty
        </button>
      )}
      {!locked && !acresLocked && canRefigureAcres && (
        <button type="button" onClick={onRefigureAcres} className="underline hover:no-underline" aria-label="Refigure acres from quantity and rate">
          Refigure acres
        </button>
      )}
    </p>
  );
}

function SectionNoteEditor({ id, where, value, disabled, onChange, onClear, onRemove }: {
  id: string; where: 'above' | 'below'; value: string | null; disabled: boolean;
  onChange: (value: string) => void; onClear: () => void; onRemove: () => void;
}) {
  const label = `Note printed ${where} this section`;
  return (
    <div className="px-3 md:px-4 pt-2 pb-1">
      <div className="mb-1 flex flex-wrap items-center gap-x-3 text-xs text-secondary">
        <span id={id}>{label}</span>
        {where === 'above' && (
          <HelpTip text="Prints above this section's products on the PDF. Use for delivery instructions like 'Apply before 10am' or 'Requires cool storage'." />
        )}
        <button
          type="button"
          onClick={() => { onClear(); document.getElementById(`${id}-input`)?.focus(); }}
          disabled={disabled}
          aria-label={`Clear the note printed ${where} this section`}
          className={`${LINK_BOX} font-medium text-crx-green hover:underline`}
        >
          Clear
        </button>
        <button
          type="button"
          onClick={onRemove}
          disabled={disabled}
          aria-label={`Remove the note printed ${where} this section`}
          className={`${LINK_BOX} font-medium text-crx-green hover:underline`}
        >
          Remove
        </button>
      </div>
      <textarea
        id={`${id}-input`}
        value={value ?? ''}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        aria-labelledby={id}
        rows={2}
        placeholder={`Note for the grower, printed ${where} this section's products`}
        className="w-full text-base md:text-sm border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green resize-y"
      />
    </div>
  );
}

/** Each unchecked auto-filled line as "Product: N ac", so the rep sees what they approve (Sol round 9, #2713). */
function uncheckedAcresLines(sections: LocalSection[]): string[] {
  const keys = uncheckedAcres(sections);
  return sections.flatMap((sec) => sec.items)
    .filter((i) => keys.has(i._key))
    .map((i) => `${i.product?.product_name || 'An item'}: ${i.acres} ac`);
}

/** Each unchecked auto-filled line's key, with the acres the rep is asked about. */
function uncheckedAcres(sections: LocalSection[]): Map<string, number | null> {
  return new Map(sections.flatMap((sec) => sec.items)
    .filter((i) => i.acres_prefill && !i.acres_confirmed && i.product_id && i.acres != null)
    .map((i) => [i._key, i.acres]));
}

// A line the database would refuse for a missing tier price (QUOTE_PRICE_MISSING): it shows the warning and hides the pass $/acre.
function showsMissingTierPrice(item: LocalItem, prod: Product | undefined, tier: number): prod is Product {
  return !!prod && item.price_override == null && !item.price_per_unit && isTierPriceMissing(prod, tier);
}

// The quote's totals: line sums, then rounded to the cent. The page's one totals rule.
function quoteTotals(sections: LocalSection[]) {
  return computeQuoteTotals(sections.flatMap((sec) => sec.items));
}

interface CostAlert {
  quote_item_id: string;
  cost_rose: boolean;
  below_cost: boolean;
}

// A saved line on a sent quote whose price went up since it was saved: it needs the rep's
// "grower agreed" tick before it saves (Mason 2026-10-27, 20261029120000).
function priceRaise(
  saved: { productId: string; price: number } | undefined,
  item: { product_id: string; price_per_unit: number },
): { fromCents: number; toCents: number } | null {
  if (!saved || saved.productId !== item.product_id) return null;
  const fromCents = Math.round(saved.price * 100);
  const toCents = Math.round(item.price_per_unit * 100);
  return toCents > fromCents ? { fromCents, toCents } : null;
}

type DrawRequestLine = { product_id: string; quantity: number; extra_price?: 'today' | 'booked' };
const isDrawRequest = (request: unknown): request is DrawRequestLine[] => Array.isArray(request)
  && request.every((line) => typeof line?.product_id === 'string' && Number.isFinite(line.quantity) && line.quantity > 0
    && (line.extra_price === undefined || line.extra_price === 'today' || line.extra_price === 'booked'));

const isRowVersionNote = (request: unknown): request is number => Number.isSafeInteger(request) && (request as number) > 0;

let keyCounter = 0;
// The price changes save_quote recorded on this quote's sent lines (quote_price_changes, read-only
// to admins and reps). null when the read failed.
async function loadQuotePriceChanges(quoteId: string): Promise<QuotePriceChange[] | null> {
  // supabaseUntyped: quote_price_changes is not in the generated types yet.
  const { data, error } = await fetchAllRows<QuotePriceChange>((from, to) => pageWithList(supabaseUntyped
    .from('quote_price_changes')
    .select('id, quote_item_id, product_id, new_price_cents, sent_version, grower_confirmed_by', { count: 'exact' })
    .eq('quote_id', quoteId)
    .order('id')
    .range(from, to)));
  if (error) {
    Sentry.captureException(error, { tags: { source: 'read', action: 'load_quote_price_changes' } });
    return null;
  }
  return data ?? [];
}

function nextKey() {
  return `_k${++keyCounter}`;
}

function makeEmptyItem(): LocalItem {
  return {
    _key: nextKey(),
    product_id: '',
    sort_order: 1,
    notes: null,
    price_per_unit: 0,
    price_override: null,
    current_cost: 0,
    suggested_rate: null,
    actual_rate: null,
    rate_unit: null,
    oz_per_acre: null,
    price_per_acre: null,
    acres: null,
    total_units_needed: null,
    unit_size: null,
    profit: 0,
    total_price: 0,
    net_margin: 0,
    calc_mode: 'rate_acres',
    price_unit: null,
  };
}

function hasUserEnteredItemValues(item: LocalItem): boolean {
  return item.notes !== null
    || item.price_override !== null
    || item.actual_rate !== null
    || item.rate_unit !== null
    || (item.acres !== null && (!item.acres_prefill || item.acres_prefill === 'field_changed' || item.acres_prefill === 'product_changed'
      || item.acres_prefill === 'customer_changed'))
    || item.total_units_needed !== null
    || item.unit_size !== null
    || item.price_unit !== null
    || item.calc_mode !== 'rate_acres';
}

/** Whether a line still names the saved row (and product) its recorded quote-time cost belongs to. */
function holdsQuotedCost(
  item: LocalItem,
  productId: string,
  saved: { id: string; productId: string } | undefined,
): item is LocalItem & { quoted_cost: NonNullable<LocalItem['quoted_cost']> } {
  return item.quoted_cost != null
    && item.quoted_cost.productId === productId
    && saved?.productId === productId
    && saved.id === item.quoted_cost.rowId;
}

function makeEmptySection(order: number): LocalSection {
  return {
    _key: nextKey(),
    section_name: `Section ${order}`,
    sort_order: order,
    section_notes: null,
    section_header_notes: null,
    needed_by_date: null,
    field_id: null,
    items: [],
  };
}

/**
 * Listing an unreadable saved version must not mean going quiet about it.
 *
 * A row the server never stamped as restorable is expected historical data — it predates the
 * current snapshot shape — and reporting one on every page load would be noise. A row the server
 * DID stamp is one the current writer produced, so failing this app's snapshot validation means
 * either the stored snapshot is corrupt or the writer and the validator have drifted apart. That
 * is silent from the user's side (the version simply reads as unavailable), so it has to be
 * visible from ours. One report per load, not one per row.
 */
function reportUntrustworthyQuoteVersions(unreadable: UnreadableQuoteVersion[], quoteId: string) {
  const anomalies = unreadable.filter((v) => v.server_trusted);
  if (anomalies.length === 0) return;
  Sentry.captureMessage('server-trusted quote version failed snapshot validation', {
    level: 'error',
    tags: { source: 'read', action: 'load_quote_versions' },
    extra: { quoteId, versionNumbers: anomalies.map((v) => v.version_number) },
  });
}

// What a new quote's commission split starts as before a customer with a split is picked.
const NEW_QUOTE_SPLIT: CommissionSplit = { splits: [{ recipient: '', percentage: 100 }] };
// Matches no quote id: what a closed screen's route refs hold.
const LEFT_SCREEN = 'left-screen';

// Every arrival at a new quote (the top bar's New, a link, also from an unsaved new quote) starts a fresh screen, so
// nothing of the quote left behind (its id, rep, lines, sections or send target) carries over (Mason 2026-12-14,
// Sol r7-r10). A new quote's first save, which opens its saved page, keeps the same screen so an edit typed
// meanwhile stays (#3672).
export default function QuoteBuilderPage() {
  const { id } = useParams();
  const { key } = useLocation();
  const [shown, setShown] = useState({ id, key });
  const [screen, setScreen] = useState(0);
  if (id !== shown.id || key !== shown.key) {
    setShown({ id, key });
    if (!id) setScreen((n) => n + 1);
  }
  return <QuoteBuilder key={screen} />;
}

/**
 * A quote's sections and lines, all of them: read past the server's 1,000-row cap, because a save replaces every
 * stored line and would delete the ones a capped read left out (Sol HIGH, #4115).
 */
function readQuoteSectionsAndLines(quoteId: string) {
  return Promise.all([
    // Ties in sort_order fall back to id, the order save_quote reads as "above" for a live job's section.
    fetchAllRows((from, to) => pageWithList(supabase.from('quote_sections').select('*', { count: 'exact' })
      .eq('quote_id', quoteId).order('sort_order').order('id').range(from, to))),
    fetchAllRows((from, to) => pageWithList(supabase
      .from('quote_items')
      .select(`${QUOTE_ITEM_COLUMNS}, product:products(${PRODUCT_COLUMNS}, product_family:product_families(name))`, { count: 'exact' })
      .eq('quote_id', quoteId)
      // Tied lines show in the order a draw takes them (save_quote: sort_order, then id).
      .order('sort_order')
      .order('id')
      .range(from, to))),
  ]);
}

function QuoteBuilder() {
  const { id } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { toast } = useToast();
  const { profile, deniedPages } = useAuth();
  const { runWithBelowCostApproval } = useBelowCostApproval();
  const convertQuoteIdem = useIdempotencyKey('convert_quote_to_order', profile?.id || '');
  // A committed conversion can be replayed from the idempotency cache with
  // status:'created'. Keep that marker so a lost response can still trigger
  // the client-only email/alerts once, but suppress duplicate side effects if
  // this mounted page observes the same stable order_id more than once.
  const firedConvertSideEffects = useRef<Set<string>>(new Set());
  const plannedHoldsIdem = useIdempotencyKey('create_planned_holds', profile?.id || '');
  const saveTemplateIdem = useIdempotencyKey('save_quote_template', profile?.id || '');
  const fromTemplateIdem = useIdempotencyKey('create_quote_from_template', profile?.id || '');
  const rolloverIdem = useIdempotencyKey('rollover_quote_to_season', profile?.id || '');
  // Version idempotency is quote-specific. Reusing one key after navigating
  // between Quotes could otherwise replay a version created for another Quote.
  const {
    getKey: getCreateVersionIdempotencyKey,
    resetKey: resetCreateVersionIdempotencyKey,
  } = useIdempotencyKey(
    'create_quote_version',
    `${profile?.id || ''}:${id || ''}`,
  );
  const {
    getKey: getRestoreVersionIdempotencyKey,
    resetKey: resetRestoreVersionIdempotencyKey,
  } = useIdempotencyKey(
    'restore_quote_version',
    `${profile?.id || ''}:${id || ''}`,
  );
  const scheduleJobIdem = useIdempotencyKey('create_job_from_quote_section', profile?.id || '');
  const drawDownIdem = useIdempotencyKey('draw_down_quote', profile?.id || '');
  const emailQuoteIdem = useIdempotencyKey('send_email_quote', profile?.id || '');
  const closeAppliedIdem = useIdempotencyKey('close_quote_as_applied', profile?.id || '');
  const closeShortIdem = useIdempotencyKey('close_quote_as_short', profile?.id || '');

  // Partial booking draw-down (sell-side roadmap #1): pull part of the booked
  // quantities into an order; the quote stays open with the remaining balance.
  const [showDrawModal, setShowDrawModal] = useState(false);
  const [drawRows, setDrawRows] = useState<DrawRow[]>([]);
  const [drawLoading, setDrawLoading] = useState(false);
  const [drawing, setDrawing] = useState(false);
  // S14: a draw whose reply never came, kept in this tab across a reload (see pendingRetry).
  const [pendingDraw, setPendingDraw] = useState<PendingRetry<DrawRequestLine[]> | null>(null);
  const drawPendingName = JSON.stringify(['draw_down_quote', profile?.id || '', id || '']);
  // KI-190: the booking version a kept draw was sent with, under the same key, so a resend
  // carries exactly the version the rep approved.
  const drawVersionPendingName = JSON.stringify(['draw_down_quote_version', profile?.id || '', id || '']);
  // With a key, clear only notes that still belong to that key: a late reply for an earlier
  // send must not wipe a newer draw's note. Without one (the rep's own "forget"), clear both.
  const clearDrawNotes = (key?: string) => {
    if (key === undefined || loadPendingRetry(drawPendingName, isDrawRequest)?.key === key) {
      clearPendingRetry(drawPendingName);
    }
    if (key === undefined || loadPendingRetry(drawVersionPendingName, isRowVersionNote)?.key === key) {
      clearPendingRetry(drawVersionPendingName);
    }
  };
  // Booking settlement (roadmap #6c): read-only booked/drawn/remaining + prepay
  // position for an open booking (sent/revised quote), via get_booking_settlement.
  const [bookingSettlement, setBookingSettlement] = useState<BookingSettlement | null>(null);
  // The settlement read failed: the money card says so instead of disappearing.
  const [bookingSettlementFailed, setBookingSettlementFailed] = useState(false);
  const [bookingSettlementAttempt, setBookingSettlementAttempt] = useState(0);
  // The saved quote this route opened could not be read: show that, not a blank new-quote form.
  const [quoteLoadFailedId, setQuoteLoadFailedId] = useState<string | null>(null);
  const { warning: staleWarning, check: checkStaleQuote, dismiss: dismissStaleWarning } = useStaleQuoteCheck();
  const isEditing = Boolean(id);

  const [loading, setLoading] = useState(isEditing);
  const [saving, setSaving] = useState(false);
  // PR 6 auto-save (#3285): one at a time, never with the form locked. A quiet refusal pauses it
  // until the rep presses Save draft or opens another quote.
  // The quote an auto-save is running for: it blocks only that quote's saves (keys and row versions are per quote).
  const [autoSavingFor, setAutoSavingFor] = useState<string | null>(null);
  // Quotes with an auto-save request still unanswered: each blocks only its own quote (#3889).
  const autoSaveInFlightRef = useRef(new Set<string>());
  const autoSaving = autoSavingFor !== null && autoSavingFor === (id ?? null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const autoSavePausedRef = useRef(false);
  // Why the last auto-save returned nothing: 'deferred' tries again next tick; anything else pauses it.
  const autoSaveOutcomeRef = useRef<'deferred' | 'job' | 'refused'>('refused');
  // Set each render: is an auto-save of this edit snapshot still due right now? Read just before sending.
  // The edit snapshot on screen now, for the runner's own check when a save answers.
  const autoSaveLatestEditRef = useRef('');
  const autoSaveStillDueRef = useRef<(editAtTick: string) => boolean>(() => false);
  const [autoSaveNote, setAutoSaveNote] = useState<{ kind: 'problems' | 'paused' | 'job' | 'reload' } | { kind: 'saved'; at: Date } | null>(null);
  // Kept locally rather than in generated DB types until post-apply regeneration.
  const quoteRowVersionRef = useRef<number | null>(null);
  // KI-190: the booking version the open Partial Order dialog was prepared from, read from the
  // database before its balance, and the quote it belongs to.
  const [drawSnapshot, setDrawSnapshot] = useState<{ quoteId: string; rowVersion: number } | null>(null);
  const currentQuoteIdRef = useRef<string | undefined>(undefined);
  // Unlike the dialog's open/closed state, this latch survives "Keep Editing".
  // Only a complete, stable Quote reload may clear it.
  const quoteVersionRecoveryRequiredRef = useRef(false);
  const createVersionAttemptRef = useRef<{
    key: string;
    expectedRowVersion: number | null;
  } | null>(null);
  const restoreVersionAttemptRef = useRef<{
    key: string;
    versionId: string;
    expectedRowVersion: number | null;
  } | null>(null);
  const resetCreateVersionAfterReloadRef = useRef(false);
  const resetRestoreVersionAfterReloadRef = useRef(false);
  const resetConvertAfterReloadRef = useRef(false);
  // Once this tab has observed a numeric token, recovery must never downgrade
  // it to the frontend-first legacy tokenless contract.
  const quoteNumericVersionRequiredRef = useRef(false);
  // The quote whose save was rejected with IDEMPOTENCY_PAYLOAD_CONFLICT while the
  // operator was no longer in that editing session, so the recovery dialog could
  // not be shown for it. The server has bound this key to a different payload, so
  // every later save reusing it — of ANY quote, because the key is scoped by
  // operation and user — is rejected the same way until the key rotates.
  //
  // The key is NOT rotated here. It is a receipt as well as a retry token: it may
  // represent a save that committed and lost its reply, and replaying the original
  // payload is the only deterministic way to learn that. Retiring it early is what
  // #603 shipped and reverted. Rotation happens where it is sanctioned — after an
  // authoritative reload of this existing quote resolves the outcome — which is
  // the same rule `reloadAfterStaleSave` already follows.
  const payloadConflictQuoteIdRef = useRef<string | null>(null);
  const [staleSaveOpen, setStaleSaveOpen] = useState(false);

  const getCreateVersionAttempt = useCallback(() => {
    const key = getCreateVersionIdempotencyKey();
    if (createVersionAttemptRef.current?.key === key) {
      return createVersionAttemptRef.current;
    }
    const attempt = {
      key,
      expectedRowVersion: quoteRowVersionRef.current,
    };
    createVersionAttemptRef.current = attempt;
    return attempt;
  }, [getCreateVersionIdempotencyKey]);

  const resetCreateVersionAttempt = useCallback(() => {
    createVersionAttemptRef.current = null;
    resetCreateVersionIdempotencyKey();
  }, [resetCreateVersionIdempotencyKey]);

  const getRestoreVersionAttempt = useCallback((versionId: string) => {
    if (restoreVersionAttemptRef.current?.versionId === versionId) {
      return restoreVersionAttemptRef.current;
    }
    // Selecting a different snapshot is a new action intent and must not reuse
    // a key that the server may already have bound to the previous version.
    resetRestoreVersionIdempotencyKey();
    const attempt = {
      key: getRestoreVersionIdempotencyKey(),
      versionId,
      expectedRowVersion: quoteRowVersionRef.current,
    };
    restoreVersionAttemptRef.current = attempt;
    return attempt;
  }, [getRestoreVersionIdempotencyKey, resetRestoreVersionIdempotencyKey]);

  const resetRestoreVersionAttempt = useCallback(() => {
    restoreVersionAttemptRef.current = null;
    resetRestoreVersionIdempotencyKey();
  }, [resetRestoreVersionIdempotencyKey]);

  const [converting, setConverting] = useState(false);
  const [quoteCreatedAt, setQuoteCreatedAt] = useState<string | null>(null);
  const [confirmConvertOpen, setConfirmConvertOpen] = useState(false);
  const [confirmBookAsOrderOpen, setConfirmBookAsOrderOpen] = useState(false);
  const [bookingAsOrder, setBookingAsOrder] = useState(false);
  const [duplicateOrderConfirmOpen, setDuplicateOrderConfirmOpen] = useState(false);
  const [duplicateOrderMsg, setDuplicateOrderMsg] = useState('');

  const [customerId, setCustomerId] = useState('');
  const customerIdRef = useLatestRef(customerId);
  // Whether a customer was picked since the open quote loaded (picking one and back still counts).
  const customerPickedSinceLoadRef = useRef(false);
  const [{ tier, appliedTierCustomerId }, setPricingTier] = useState<{ tier: number; appliedTierCustomerId: string | null }>({
    tier: 1, appliedTierCustomerId: null,
  });
  // A tier other than the customer's assigned one is saved only once chosen on purpose (KI-105).
  const [tierChoice, setTierChoice] = useState('');
  // What the tier check (KI-105) depends on, as on screen now; Save compares it after its re-read.
  const tierInputsRef = useRef('');
  // The id a new quote's first save opens: its tick carries over; opening any other quote clears it.
  const keepTierChoiceForRef = useRef<string | null>(null);
  // The id a new quote's first save opens: the PDF layout picked in the preview carries over too.
  const keepPdfLayoutForRef = useRef<string | null>(null);
  // A layout the rep picks while the saved layouts are still loading stays picked (Per Acre is listed at once).
  const pdfLayoutPickedRef = useRef(false);
  useEffect(() => { tierInputsRef.current = `${customerId}|${tier}|${tierChoice}`; }, [customerId, tier, tierChoice]);
  // The expiry date the rep picked; null = season end (Mason 2026-10-26/27). The database
  // applies it at each send (20261029100000).
  const [chosenExpiryDate, setChosenExpiryDate] = useState<string | null>(null);
  // The loaded quote's own season (set by rollover), kept with its id so another quote never shows it.
  // sentExpiry: a sent quote's stored expiry, which its header and PDF show until the next send.
  const [loadedSeason, setLoadedSeason] = useState<
    { quoteId: string; season: number | null; sentExpiry: string | null } | null>(null);
  const loadedExpiry = loadedSeason && loadedSeason.quoteId === id ? loadedSeason : null;
  // Default expiry = end of the quote's own season, as the send stores it (20270428100000).
  const seasonEnd = quoteSeasonEnd(loadedExpiry?.season ?? null);
  // A send stores exactly the date this page works out, so after one the worked-out date is shown.
  // Only for the quote that was sent: a late reply must not clear another quote's stored date.
  const clearSentExpiry = (sentQuoteId: string) => setLoadedSeason((prev) => (prev?.quoteId === sentQuoteId ? { ...prev, sentExpiry: null } : prev));
  // The late settings reply below reads the current quote's season end, not the one at mount.
  const seasonEndRef = useRef(seasonEnd);
  useEffect(() => { seasonEndRef.current = seasonEnd; }, [seasonEnd]);
  // Calls only state setters, so the memoized fetchQuote can call it without listing it.
  const applyLoadedExpiry = (q: Pick<Quote, 'id' | 'season' | 'chosen_expiry_date' | 'status' | 'expires_at'>) => {
    setChosenExpiryDate(q.chosen_expiry_date ?? null);
    setLoadedSeason({
      // Only an issued quote (not a draft or an unsent revision) with no pick: then the stored date is the season
      // end its last send set, and any later send stores that date or a later one. A pick shows itself.
      quoteId: q.id,
      season: q.season ?? null,
      sentExpiry: ['draft', 'revised'].includes(q.status) || q.chosen_expiry_date ? null : q.expires_at || null,
    });
  };
  // Settings "Default Quote Valid Days": where "Pick a date" starts (null = season end).
  const [quoteValidDays, setQuoteValidDays] = useState<number | null>(null);
  // Set when "Pick a date" is chosen before the setting arrives, so the start is redone once it does.
  const pickedBeforeValidDaysRef = useRef(false);
  const validDaysLoadedRef = useRef(false);
  useEffect(() => {
    let cancelled = false;
    void loadQuoteValidDays().then((days) => {
      if (cancelled) return;
      validDaysLoadedRef.current = true;
      setQuoteValidDays(days);
      if (pickedBeforeValidDaysRef.current) {
        pickedBeforeValidDaysRef.current = false;
        setChosenExpiryDate((current) => (current === null ? null : pickedExpiryStart(todayInBusinessTz(), days, seasonEndRef.current)));
      }
    });
    return () => { cancelled = true; };
  }, []);
  // Booking timing windows: picking a timing fills an empty needed-by date (A-R1).
  // null until the saved windows arrive; the Timing pick waits so it never fills a date from the defaults.
  const [timingWindows, setTimingWindows] = useState<TimingWindows | null>(null);
  // Section key -> the needed-by date a Timing pick filled this session, so it still counts as auto-filled on a later day.
  const autoFilledNeededBy = useRef<Map<string, string>>(new Map());
  // E1 section Acres box (PR 7): its typed value per section key (never saved, not a quote change),
  // and line key -> the acres it filled since the last save or reload, so filling again fixes a typo.
  const [sectionAcresInput, setSectionAcresInput] = useState<Record<string, string>>({});
  // State, not a ref, so the Fill hint renders from it; never on a line, saved, or in the unsaved check.
  const [sectionAcresFilled, setSectionAcresFilled] = useState<ReadonlyMap<string, number>>(() => new Map());
  // A duplicated or moved section: scroll to it and focus its name (a copy) or its card (a move) once it renders.
  const focusSectionRef = useRef<{ key: string; target: 'name' | 'card' } | null>(null);
  useEffect(() => {
    let cancelled = false;
    void loadTimingWindows().then((w) => { if (!cancelled) setTimingWindows(w); });
    return () => { cancelled = true; };
  }, []);
  const [headerNotes, setHeaderNotes] = useState('');
  const [footerNotes, setFooterNotes] = useState('');
  const [commissionSplit, setCommissionSplit] = useState<CommissionSplit>(NEW_QUOTE_SPLIT);
  // Lost-update guard: split as loaded from the DB, and whether the user has
  // changed it this session (see src/lib/commissionSplitConcurrency.ts).
  const loadedCommissionSplitRef = useRef<CommissionSplit | null>(null);
  const commissionSplitTouchedRef = useRef(false);
  // Counts the rep's split edits, so a reply clears the touched flag only for the edit it carried (PR 6).
  const commissionTouchSerialRef = useRef(0);
  // Where the split came from, or a pending choice to take the customer's (plan 2026-11-18); and the split the app
  // last put there. A split that differs from it was changed by hand, which a customer change must never overwrite
  // (a touch that leaves the same split is not a change: Taha's test, 18 Nov).
  const [splitNote, setSplitNote] = useState<SplitNote>(null);
  const autoSplitRef = useRef<CommissionSplit>(NEW_QUOTE_SPLIT);
  // The split as last set, read by the customer handlers so a clear and a pick in one batch see the same value as
  // the ref they compare it to (Sol MED, 19 Nov). Every write goes through putSplit.
  const splitNowRef = useRef<CommissionSplit>(NEW_QUOTE_SPLIT);
  const putSplit = (v: CommissionSplit) => { splitNowRef.current = v; setCommissionSplit(v); };
  // Sales rep (PR 3b): the rep saved on the quote, and the box's value once changed (null = unchanged, so the key is
  // not sent and the server's default or the saved rep stands). An admin's own pick survives a customer change.
  // The saved rep travels with the loaded quote's owner (below); a pick belongs to the load it was made on.
  const [pickedRep, setPickedRep] = useState<{ id: string | null; load: number; status: string } | null>(null);
  const { staff, load: staffLoad, retry: retryStaff } = useStaffDirectory(Boolean(profile?.id));
  const [quoteNumber, setQuoteNumber] = useState('');
  // Only a new quote allocates a number; an existing quote's number arrives with its row.
  const [quoteNumberLoading, setQuoteNumberLoading] = useState(!id);
  const [status, setStatus] = useState<QuoteStatus>('draft');
  // Header and PDF: a picked date, else what an issued quote's last send stored, else what the next send will
  // store. A revision in progress (Revise quote, no reload) prints what its next send stores.
  const shownExpiry = chosenExpiryDate
    ?? (['draft', 'revised'].includes(status) ? null : loadedExpiry?.sentExpiry)
    ?? seasonEnd;
  const [quoteId, setQuoteId] = useState<string | null>(id || null);
  // The saved quote whose snapshot is on screen. `quoteId` starts as the URL's id
  // before anything loads, so it cannot tell a loaded quote from a failed first load.
  const [installedQuoteId, setInstalledQuoteId] = useState<string | null>(null);
  // Counts quotes loaded from the database: an open preview rebuilds from the loaded (saved) prices.
  const [quoteLoadCount, setQuoteLoadCount] = useState(0);
  const [loadedQuoteOwner, setLoadedQuoteOwner] = useState<{ quoteId: string; createdBy: string | null; salesmanId: string | null } | null>(null);
  // Scoped by the quote this save actually TARGETS. F1 makes an ambiguous reply
  // RETAIN this key, and QuoteBuilder does not remount when only `:id` changes (no
  // `<x>/:id` route in src/App.tsx carries a `key` prop). Page-wide, an unresolved
  // key minted for quote A would therefore be sent with quote B's payload; the
  // server fingerprints the mismatch and answers IDEMPOTENCY_PAYLOAD_CONFLICT, so
  // it fails closed with no cross-quote write — but B gets a conflict dialog it
  // did nothing to earn. `create_quote_version` below already scopes this way, for
  // this same reason.
  //
  // The scope mirrors `p_quote_id` EXACTLY (see the save_quote call), so it binds
  // the record the RPC writes rather than the route — which is why route-id
  // scoping would be wrong here: `/quotes/new` has no route id, and `quoteId` is
  // state that the create path reassigns after the save.
  //
  // RESIDUAL, stated rather than implied: every create scopes to 'new', so an
  // unresolved create can still be inherited by the next create on this mount.
  // Binding that needs PR #535's fingerprintIntentPayload.
  const saveQuoteIntentScope = (quoteId && isEditing) ? quoteId : 'new';
  const {
    getKey: getSaveQuoteIdempotencyKey,
    resetKey: resetSaveQuoteIdempotencyKey,
    resetKeyFor: resetSaveQuoteKeyFor,
  } = useIdempotencyKey('save_quote', profile?.id || '', saveQuoteIntentScope);
  // Which scope produced the conflict the stale-save dialog is currently offering to
  // recover. Scoping the key made this necessary: the dialog stays open across a route
  // change, and `reloadAfterStaleSave` releases the CURRENT render's scope, so an
  // operator who navigates A -> B with A's dialog open and then clicks Reload would
  // release B's key and leave A's rejected one in place. Recorded at the moment the
  // conflict opens, checked before anything is released.
  //
  // EVERY site that opens this dialog must record the scope. An opener that skips it
  // leaves the PREVIOUS quote's scope standing, and the comparison below then refuses
  // to release the CURRENT quote's key after its own authoritative reload — so that
  // quote's next edited save fails closed and forces a reload that discards the
  // operator's edits. Recording at only the save-conflict branch was exactly that
  // defect. Keep Editing clears the record because the dialog it belonged to is gone;
  // the reload path clears it only when it actually releases, since a reload for a
  // DIFFERENT quote must leave the originating quote's key retained.
  const staleSaveConflictScopeRef = useRef<StaleSaveConflictOrigin>(null);

  // The wall clock one save_quote attempt is pinned to, per intent scope.
  //
  // The server fingerprints the WHOLE request — quote id, the entire quote payload,
  // the sections, and the actor — into `v_request_fingerprint`
  // (20260812115236_quote_items_cost_at_quote_snapshot.sql:348) and rejects a replay
  // whose fingerprint differs with IDEMPOTENCY_PAYLOAD_CONFLICT. `expires_at` and
  // `sent_at` are derived from `Date.now()`, so a plain re-send regenerates them to a
  // different millisecond and can never match the original.
  //
  // Without this, the recovery instruction below — press Save again on the SAME
  // retained key — is impossible to carry out: the retained key would be a receipt no
  // request this page can build could ever redeem, and a create whose first attempt
  // committed server-side would be stranded with no way back to it.
  //
  // So the first save under a given key records the instant, and every retry under
  // that same key reuses it. Retiring the key mints a new one, which is a new attempt
  // and takes a fresh instant. Keyed by scope and stamped with the key it was minted
  // for, so an A -> B -> A navigation cannot hand quote A's retry quote B's clock.
  //
  // Only the CLOCK is frozen, never the payload. If the operator edits the quote —
  // the expiry included — the fingerprint legitimately changes and the server is
  // right to refuse: that is a different request, not a retry.
  const saveQuoteAttemptClockRef = useRef<Map<string, { key: string; atMs: number }>>(new Map());
  const [isPlanned, setIsPlanned] = useState(false);
  const [wasPlanned, setWasPlanned] = useState(false);

  const [sections, setSections] = useState<LocalSection[]>(() => [makeEmptySection(1)]);
  const [starterSectionKey, setStarterSectionKey] = useState<string | null>(() => sections[0]._key);
  const setLoadedSections = useCallback((loaded: LocalSection[]) => {
    const starter = loaded.length === 0 ? makeEmptySection(1) : null;
    setStarterSectionKey(starter?._key ?? null);
    setSections(starter ? [starter] : loaded);
    // A (re)load starts the section Acres boxes empty, with no lines counted as filled by them.
    setSectionAcresFilled(new Map());
    setSectionAcresInput({});
  }, []);
  const [draftInstanceId, setDraftInstanceId] = useState(() => `new-quote-${nextKey()}`);
  const [cropProgramOpening, setCropProgramOpening] = useState<{ key: string; quoteContext: string } | null>(null);
  // The chosen customer's row: from the picker, the ?customer_id= link, or the saved quote. The
  // picker searches the database, so no customer list is loaded.
  const [customerRow, setCustomerRow] = useState<QuoteCustomer | null>(null);
  // Set when the link's or the saved quote's customer could not be read; saving is blocked.
  const [customerLoadError, setCustomerLoadError] = useState<string | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  // Set when the product list (or an admin's product costs) failed to load: the list is empty and
  // adding lines and saving are blocked, so nothing is priced from a missing or partial list.
  const [productsLoadFailed, setProductsLoadFailed] = useState(false);
  // Until the product list and unit conversions land, every unit would convert at a factor of 1.
  const [referenceDataReady, setReferenceDataReady] = useState(false);
  const [unitConversions, setUnitConversions] = useState<UnitConversion[]>([]);
  // Fields this page knows by id: each section's saved field (read by id) plus each field picked.
  const [fields, setFields] = useState<Record<string, FieldOption>>({});
  const [fieldLoadError, setFieldLoadError] = useState<string | null>(null);
  const [activePlannedHolds, setActivePlannedHolds] = useState<ActivePlannedHold[]>([]);

  const [productSearchOpen, setProductSearchOpen] = useState<{
    sectionKey: string;
    itemKey: string;
  } | null>(null);
  const [productQuery, setProductQuery] = useState('');
  const [productCategory, setProductCategory] = useState<ProductCategoryFilter>('All');
  // How many picker rows show; any change of search, category, target or reopening starts again at 50.
  const [productRowCount, setProductRowCount] = useState(PRODUCT_PICKER_PAGE);
  const productListRef = useRef<HTMLDivElement>(null);
  const [keepProductPickerOpen, setKeepProductPickerOpen] = useState(false);
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(new Set());
  // Products tab: the line waiting on "Remove this line?", and which notes are open for editing.
  const [removeLineTarget, setRemoveLineTarget] = useState<{ sectionKey: string; itemKey: string } | null>(null);
  const [removeSectionTarget, setRemoveSectionTarget] = useState<string | null>(null);
  const [openSectionNotes, setOpenSectionNotes] = useState<Set<string>>(new Set());
  const [editingLineNote, setEditingLineNote] = useState<string | null>(null);
  const [rupWarnings, setRupWarnings] = useState<string[]>([]);
  const [quoteVersions, setQuoteVersions] = useState<QuoteVersion[]>([]);
  const [unreadableQuoteVersions, setUnreadableQuoteVersions] = useState<UnreadableQuoteVersion[]>([]);
  // Tagged with its quote, so a late reply for another quote is never read as this one's. A
  // quote whose list never loaded has none, and the page asks for a re-send rather than promising
  // a price the database may refuse; a failed refresh keeps the last list read.
  const [priceChanges, setPriceChanges] = useState<{ quoteId: string; rows: QuotePriceChange[] } | null>(null);
  const priceChangesSerialRef = useRef(0);
  const refreshPriceChanges = useCallback(async (forQuoteId: string) => {
    const serial = ++priceChangesSerialRef.current;
    const rows = await loadQuotePriceChanges(forQuoteId);
    if (rows && serial === priceChangesSerialRef.current) setPriceChanges({ quoteId: forQuoteId, rows });
  }, []);
  const savedVersionCount = quoteVersions.length + unreadableQuoteVersions.length;
  // A quote with a sent version keeps its prices (save_quote, 20261027040000). The version last
  // sent to the customer is the price authority that Convert, Partial Order and Schedule Job check.
  // A sent or revised quote counts as locked even if its version list failed to load, so the
  // page never re-prices what the server keeps.
  const priceLocked = savedVersionCount > 0 || status === 'sent' || status === 'revised';
  const lastSentVersion = useMemo(
    () => quoteVersions.reduce<QuoteVersion | null>(
      (latest, v) => (latest == null || v.version_number > latest.version_number ? v : latest), null),
    [quoteVersions],
  );
  const lastSentItems = useMemo(() => sentItemsOf(lastSentVersion), [lastSentVersion]);
  // One newest-first list, not readable-then-unreadable: see orderedQuoteVersionHistory. The two
  // state arrays stay separate because everything else (restore, compare, the Sentry report) may
  // only ever see the readable ones.
  const orderedVersionHistory = useMemo(
    () => orderedQuoteVersionHistory({ versions: quoteVersions, unreadable: unreadableQuoteVersions }),
    [quoteVersions, unreadableQuoteVersions],
  );
  const [selectedVersion, setSelectedVersion] = useState<QuoteVersion | null>(null);
  const [compareMode, setCompareMode] = useState(false);
  const [activeTab, setActiveTab] = useState('products');
  const [confirmRestore, setConfirmRestore] = useState<string | null>(null);
  const [confirmRewindOpen, setConfirmRewindOpen] = useState(false);
  const [revising, setRevising] = useState(false);
  // Quote lifecycle terminal actions (sell-side roadmap #5 — unstick lifecycle):
  // decline/cancel set a terminal status (triggers release holds); un-accept/
  // reopen routes through the hardened admin-only revert_quote_status RPC.
  const [confirmDeclineOpen, setConfirmDeclineOpen] = useState(false);
  // The open "check auto-filled acres" question and its answer's resolver (Mason, #2445).
  const [acresCheck, setAcresCheck] = useState<{ lines: string[]; answer: (ok: boolean) => void } | null>(null);
  const acresCheckRef = useLatestRef(acresCheck);
  // Moving to another quote cancels an open check, so its answer can never save the quote left behind (Sol, #2445).
  useEffect(() => () => acresCheckRef.current?.answer(false), [id, acresCheckRef]);
  // KI-193: before a never-sent draft's first send, the prices set by hand that differ from today's tier price
  // (a duplicate copies them) are named for the rep to keep or check. Same shape as the acres check.
  const [manualPriceCheck, setManualPriceCheck] = useState<{ lines: string[]; answer: (ok: boolean) => void } | null>(null);
  const manualPriceCheckRef = useLatestRef(manualPriceCheck);
  useEffect(() => () => manualPriceCheckRef.current?.answer(false), [id, manualPriceCheckRef]);
  const [confirmCancelOpen, setConfirmCancelOpen] = useState(false);
  const [statusActionLoading, setStatusActionLoading] = useState(false);
  // Close a booking we fulfilled by APPLYING product (job applications), as
  // opposed to delivering it (convert/draw = chemical sale). Distinct terminal
  // status; releases any un-applied leftover; never double-bills. (owner 2026-07-03)
  const [confirmCloseAppliedOpen, setConfirmCloseAppliedOpen] = useState(false);
  const [closingApplied, setClosingApplied] = useState(false);
  // Close a booking the customer ABANDONED (walked away / took only part): the
  // un-fulfilled remainder is released back to free inventory. Distinct terminal
  // status 'closed_short'; never bills. The escape hatch for a partially-drawn
  // booking that Decline/Cancel/Expire refuse (BOOKING_PARTIALLY_DRAWN). (#1)
  const [confirmCloseShortOpen, setConfirmCloseShortOpen] = useState(false);
  const [closingShort, setClosingShort] = useState(false);
  // Draft bookings CAN be scheduled server-side (a pre-planned draft is valid),
  // but we warn first because the booking hasn't been sent to the customer. (#103)
  const [confirmDraftScheduleKey, setConfirmDraftScheduleKey] = useState<string | null>(null);
  const [showRevertModal, setShowRevertModal] = useState(false);
  const [revertReason, setRevertReason] = useState('');
  // Bind the retry key to the exact action intent. A network-uncertain retry
  // reuses its key, while navigating to another quote or editing the reason
  // produces a new key that cannot replay the prior quote's result.
  const revertStatusIdem = useIdempotencyKey(
    'revert_quote_status',
    `${profile?.id || ''}:${id || ''}:${revertReason.trim()}`,
  );
  const [reverting, setReverting] = useState(false);
  // #3 Stage A: email the quote PDF to the grower via the send-email Edge Function.
  // Retain every pending quote: opening another quote neither locks it nor forgets the first send.
  const [emailingQuoteIds, setEmailingQuoteIds] = useState<ReadonlySet<string>>(new Set());
  const emailingQuoteIdsRef = useRef(new Set<string>());
  const emailingGrower = quoteId !== null && emailingQuoteIds.has(quoteId);
  const [lastQuoteEmailAt, setLastQuoteEmailAt] = useState<string | null>(null);
  const [customerView, setCustomerView] = useState(false);
  const [showPreviewModal, setShowPreviewModal] = useState(false);

  // Transaction thread: related orders, deliveries, invoices from this quote
  const [threadOrders, setThreadOrders] = useState<{ id: string; order_number: string; deliveries: { id: string; delivery_number: string }[]; invoices: { id: string; invoice_number: string }[] }[]>([]);
  const [previewPdfBlob, setPreviewPdfBlob] = useState<Blob | null>(null);
  const [markingPresented, setMarkingPresented] = useState(false);
  // The columns the shown preview was drawn with; the effect below redraws when the chips change.
  const previewColumnsKeyRef = useRef<string | null>(null);
  // The key the preview on screen was built for (state, so Email can wait for a rebuild).
  const [previewBuiltKey, setPreviewBuiltKey] = useState<string | null>(null);
  const [previewRebuild, setPreviewRebuild] = useState<'idle' | 'updating' | 'failed'>('idle');
  // Bumped per Preview click and on a move to another quote, so a late first build never opens or
  // replaces the preview. A layout effect, so it moves on commit with routeQuoteIdRef.
  const previewRunRef = useRef(0);
  useLayoutEffect(() => {
    previewRunRef.current += 1;
  }, [id]);
  const [pdfTemplates, setPdfTemplates] = useState<QuotePdfTemplate[]>([]);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null);
  const [customColumns, setCustomColumns] = useState<string[] | null>(null);
  // The customer PDF leaves out section totals and the totals box (several options on one quote). Per session, like the columns.
  const [hidePdfTotals, setHidePdfTotals] = useState(false);

  // Quote template state
  const [quoteTemplates, setQuoteTemplates] = useState<QuoteTemplate[]>([]);
  const [creatingFromTemplate, setCreatingFromTemplate] = useState(false);
  // The customer is kept with the pick: the dialog must never create a draft for another quote's customer.
  const [templateToConfirm, setTemplateToConfirm] = useState<{ templateId: string; customerId: string } | null>(null);
  const [showSaveTemplateModal, setShowSaveTemplateModal] = useState(false);
  const [templateName, setTemplateName] = useState('');
  const [templateDescription, setTemplateDescription] = useState('');
  const [showRolloverModal, setShowRolloverModal] = useState(false);
  // Counts each opening of the Roll over dialog, and each route change (a visit can carry the open dialog): a reply
  // closes only the opening and visit it was sent from (Sol r1-r4 MED).
  const rolloverOpeningRef = useRef(0);
  const [rolloverSeason, setRolloverSeason] = useState(() => computeSeason() + 1);
  // #3409 Sol r5 MED: one rollover at a time per quote; a second click's late reply could close the wrong dialog.
  // Retain every pending quote so A stays locked after starting a rollover on B.
  const [rollingOverIds, setRollingOverIds] = useState<ReadonlySet<string>>(new Set());
  const rollingOverRef = useRef(new Set<string>());
  const isPhone = useIsPhone();
  // The line table needs 1280 px (at 1024 with the sidebar open its number boxes cut values off); below that each line is a card.
  const lineCards = useIsBelowXl();

  // Track dirty state for unsaved changes warning
  const [isDirty, setIsDirty] = useState(false);
  const initialLoadDone = useRef(false);
  const suppressDirtyUntilReloadSettlesRef = useRef(false);
  // Set just before an update the page makes itself (KI-82: a saved line's recorded cost), so the
  // next sections change does not mark the just-saved quote as changed.
  const skipNextDirtyRef = useRef(false);
  const initialLoadGenerationRef = useRef(0);
  const [installedLoadGeneration, setInstalledLoadGeneration] = useState(0);
  // Saved quote_items id (and the product it was saved with) per on-screen line,
  // keyed by `_key`. save_quote keeps a line's quote-time cost only when the save
  // names which saved line each row is; without ids, two lines of one product are
  // refused as QUOTE_ITEM_AMBIGUOUS_COST. A ref, not section state: installing the
  // ids a save returns must not mark the just-saved quote dirty.
  // `price` is the price_per_unit the database holds for that row (loaded, then each save's
  // item_prices): a sent quote keeps it on later saves (20261027040000). `todayApplied` marks a
  // "use today's price" choice the database already stored, so it is applied once, not again.
  // Lines "Use Tier N" moved to today's price (KI-105). Picking another tier from the menu undoes it,
  // so a sent price is never replaced by a choice the operator walked back (Sol, #1605).
  // Each line's state before "Use Tier N", put back exactly when the tier menu undoes it (Codex, #1605).
  const useTierUndoRef = useRef(new Map<string, { useToday: boolean; applied?: boolean }>());
  const savedLineIdsRef = useRef(new Map<string, {
    id: string;
    productId: string;
    price: number;
    todayApplied?: boolean;
  }>());
  // The render-side copy of savedLineIdsRef, set with it on load and on each save. A line added and
  // saved since the page loaded has no local id, so the price lock names it from here.
  const [savedLineIdByKey, setSavedLineIdByKey] = useState<ReadonlyMap<string, { id: string; productId: string; price: number }>>(new Map());
  // Item 11: a rep's cost-rise flags per saved line id (no cost numbers).
  const [costAlerts, setCostAlerts] = useState<ReadonlyMap<string, CostAlert>>(new Map());
  const priceLockLineOf = useCallback((item: LocalItem): PriceLockLine => {
    const saved = savedLineIdByKey.get(item._key);
    return {
      id: saved && saved.productId === item.product_id ? saved.id : undefined,
      product_id: item.product_id,
      price_per_unit: item.price_per_unit,
      saved_price_per_unit: saved && saved.productId === item.product_id ? saved.price : undefined,
    };
  }, [savedLineIdByKey]);
  // The database's re-send rule as the page can see it (src/lib/quotePriceLock.ts).
  const unsentChange = useMemo(() => unsentQuoteChange({
    lastSent: lastSentVersion,
    newestVersionNumber: [...quoteVersions, ...unreadableQuoteVersions]
      .reduce((newest, v) => Math.max(newest, v.version_number), 0),
    customerId,
    lines: sections.flatMap((sec) => sec.items.filter((item) => item.product_id).map(priceLockLineOf)),
    priceChanges: priceChanges && priceChanges.quoteId === quoteId ? priceChanges.rows : [],
  }), [lastSentVersion, quoteVersions, unreadableQuoteVersions, customerId, sections, priceLockLineOf, priceChanges, quoteId]);
  // Lines switched to another product since the last save was sent. A switched
  // line stops being its saved line, even if it is later switched back, so the
  // reply of a save that was in flight must not hand it an id again.
  const switchedLineKeysRef = useRef(new Set<string>());
  // Serial number for quote loads. App.tsx routes every /quotes/:id to this one
  // element with no `key`, so navigating between two saved quotes re-runs the id
  // effect WITHOUT remounting. A load whose serial is no longer current has been
  // superseded — by a route change, or by a newer reload of the same quote — and
  // describes a record this page is no longer showing, so it must install
  // nothing: not the form, not quoteId, not the row-version token.
  const quoteLoadSerialRef = useRef(0);
  // The quote the URL currently names. The serial above orders CALLS; this binds
  // a call to a RECORD, and the two operands have genuinely independent sources
  // (one from this component's own call order, one from the router). Both are
  // needed: `fetchQuote` is also called from stale closures that survive a
  // navigation — the stale-save reload and the post-conversion refetch — and such
  // a call MINTS THE NEWEST SERIAL for the quote the operator already left, so a
  // serial check alone would certify the stale snapshot as current instead of
  // rejecting it.
  //
  // Written in a LAYOUT EFFECT, never during render. React may begin rendering a
  // transition to another quote and then discard that render while the current
  // one is still the committed screen; a render-time write publishes the new id
  // anyway. The save guard reads this ref to decide whether its reply still
  // belongs on screen, so a route that "changed" only inside a discarded render
  // makes it drop a VALID reply after the database has committed — leaving the
  // stale row-version token and a dirty form, and sending the operator's retry
  // into stale-write recovery on a document that drives cost and price. A layout
  // effect runs on commit, and before the passive effects that start the loads,
  // so every reader still sees the committed route. Same discipline, and the same
  // reasoning, as `CustomerDetail.tsx`'s `currentIdRef`.
  const routeQuoteIdRef = useRef<string | null>(id ?? null);
  useLayoutEffect(() => {
    routeQuoteIdRef.current = id ?? null;
    rolloverOpeningRef.current += 1;
  }, [id]);
  // A screen closed by New (QuoteBuilderPage starts a fresh one) has left its quote: every late reply it still
  // awaits (tier check, save, below-cost approval, auto-save tick, draw) sees the route and load move, and stops.
  useLayoutEffect(() => () => {
    routeQuoteIdRef.current = LEFT_SCREEN;
    currentQuoteIdRef.current = LEFT_SCREEN;
    quoteLoadSerialRef.current += 1;
  }, []);
  // Set right before a navigate() that follows a committed save, so the router's
  // stale "dirty" check cannot show a false Unsaved Changes prompt (see useUnsavedChanges).
  const skipUnsavedPromptRef = useRef(false);
  const blocker = useUnsavedChanges(isDirty, skipUnsavedPromptRef);

  // Status-based guards
  const currentStatus = status || 'draft';
  const isAdmin = profile?.role === 'admin';
  const draftEditLocked = isEditing && currentStatus === 'draft' && !isAdmin
    && (!profile?.id || loadedQuoteOwner?.quoteId !== id || loadedQuoteOwner?.createdBy !== profile.id);
  const canEdit = !draftEditLocked && ['draft', 'revised'].includes(currentStatus);
  // Save keeps a revised quote revised (Save changes); everything else saves as a draft.
  const savesAsRevised = isEditing && currentStatus === 'revised';
  // Codex round-7 P2: include 'sent' so a frozen sent quote can still be re-emailed —
  // "Preview Quote" is the only route to the Email-to-Grower button, and
  // handleEmailToGrower explicitly supports re-sending an already-sent quote and
  // creates a newly confirmed version snapshot before every send.
  const canSend = !draftEditLocked && ['draft', 'revised', 'sent'].includes(currentStatus);
  // The server conversion RPC deliberately resumes an accepted Quote that has
  // no Order and returns the existing Order when one already exists. Keeping
  // accepted Quotes convertible gives a sales rep a safe retry path when a
  // conversion's reply was lost, or for a quote accepted before conversion was
  // made atomic (KI-12).
  const canConvert = ['sent', 'revised', 'accepted'].includes(currentStatus);
  // Both whole conversion and draw_down_quote accept sent/revised bookings.
  const canDraw = currentStatus === 'sent' || currentStatus === 'revised';

  // Quote lifecycle terminal/reopen actions (roadmap #5). The status-transition
  // trigger allows: draft/sent/revised → cancelled; sent/revised → declined;
  // accepted/declined/expired/cancelled → sent (admin revert RPC only).
  const staffSeesLastCharged = !customerView && (isAdmin || profile?.role === 'sales_rep');
  const lastChargedLines = sections.flatMap((section) => section.items.map((item) => ({
    productId: item.product_id,
    productName: item.product?.product_name ?? 'Product',
  })));
  // Loads on page load and when the customer or product set changes, whichever tab shows.
  const lastCharged = useLastChargedPrices(customerId, lastChargedLines, staffSeesLastCharged);
  // USE-2: each line's label adjuvants, read for the products' own EPA numbers (a reminder, never blocks).
  const lineRegistrations = useCancelledRegistrations(sections.flatMap((section) => section.items.map((item) =>
    (item.product || products.find((p) => p.id === item.product_id))?.epa_registration)));
  // Cost, profit and margin are admin-only (Mason, 2026-10-15); Customer View hides them for an admin too.
  const hideCost = customerView || !isAdmin;
  const canCancel = isEditing && !draftEditLocked && ['draft', 'sent', 'revised'].includes(currentStatus);
  const canDecline = isEditing && ['sent', 'revised'].includes(currentStatus);
  // "Close — fulfilled by application" is only for a PLANNED open booking (the
  // application channel), in parity with the close_quote_as_applied RPC
  // (sent/revised + is_planned). A plain non-planned sales quote uses convert/
  // decline, not this. (Codex 2026-07-03 P2)
  const canCloseApplied = isEditing && isPlanned && ['sent', 'revised'].includes(currentStatus);
  // "Close — Short" (customer walked away, release the remainder) is for ANY open
  // booking (planned or not) — parity with close_quote_as_short, which does NOT
  // require is_planned (a non-planned open booking can also be abandoned; it just
  // has no crop holds to release). (#1)
  const canCloseShort = isEditing && ['sent', 'revised'].includes(currentStatus);
  // A booking only takes new scheduled jobs while it's not terminal AND not
  // 'accepted' — parity with create_job_from_quote_section's status guard: once a
  // booking is closed/declined/cancelled/expired it's terminal, and 'accepted'
  // means it was converted to a chemical SALE (order) so scheduling a job would
  // double-count the product (finding #103 — QUOTE_ALREADY_CONVERTED). Draft
  // stays schedulable (warn-only). (#103)
  // #3866 (Mason, 2026-12-14): only an admin or the booking's saved rep (quotes.salesman_id) may schedule; no creator fallback.
  const isBookingRep = profile?.role === 'sales_rep' && !!profile.id && loadedQuoteOwner?.quoteId === quoteId && loadedQuoteOwner?.salesmanId === profile.id;
  // A user without the Job Schedule page cannot open a job, so the screen never sends them there. Only admins and reps
  // schedule, both roles of that page; pagePermissions is not imported here because it pulls in every page (proof 5).
  const canOpenJobs = isAdmin || !deniedPages.includes('jobs');
  const bookingTakesJobs = isPlanned && !['accepted', 'declined', 'expired', 'cancelled', 'closed_by_application', 'closed_short'].includes(currentStatus);
  const canScheduleJobs = bookingTakesJobs && (isAdmin || isBookingRep);
  // Another rep sees why the button is missing (UI_PATTERNS: hide denied actions and say why), once the rep is known.
  const scheduleBlockedNotRep = bookingTakesJobs && profile?.role === 'sales_rep' && !isBookingRep && loadedQuoteOwner?.quoteId === quoteId;
  // Show an inline explanation where the Schedule-Job button would be, on an
  // accepted planned booking, so the user knows to make a standalone job. (#103)
  const scheduleBlockedAccepted = isPlanned && currentStatus === 'accepted';
  const canRevert = isEditing && isAdmin && ['accepted', 'declined', 'expired', 'cancelled'].includes(currentStatus);
  const revertLabel = currentStatus === 'accepted' ? 'Un-accept' : 'Reopen';

  // Sales rep box (PR 3b). A new quote shows what the server will store when the box is left alone: a rep's own
  // name, or for an admin the customer's assigned rep if active. A saved quote shows its saved rep.
  const self = profile?.id ? { id: profile.id, name: profile.full_name || '' } : null;
  const savedRepId = loadedQuoteOwner?.salesmanId ?? null;
  // A pick made before the quote (re)loaded, or before its status changed without a save (Decline, Close), is gone
  // for good: hidden in that same render so the quote never looks clean with an unsaved pick (Sol r5), and discarded
  // so a later Reopen or Revise back to the old status can never bring it back (Sol r6; Mason 2026-12-14).
  const pickStale = !!pickedRep && (pickedRep.load !== quoteLoadCount || pickedRep.status !== status);
  if (pickStale) setPickedRep(null);
  const pick = pickedRep && !pickStale ? pickedRep : null;
  const repDefault = quoteId ? savedRepId
    : profile?.role === 'sales_rep' ? profile.id
      : customerRepDefault(customerRow?.id === customerId ? customerRow?.assigned_sales_rep : null, staff);
  const pickId = pick?.id ?? null;
  const shownRepId = pick ? pickId : repDefault;
  // An admin picks anyone eligible; a rep may only put their own name on their own saved quote that names nobody
  // (the server also refuses a rolled-over one).
  const repEditable = canEdit && (isAdmin
    || (profile?.role === 'sales_rep' && !!quoteId && savedRepId === null && loadedQuoteOwner?.createdBy === profile.id));
  const pickRep = (value: string) => setPickedRep({ id: value === NO_REP ? null : value, load: quoteLoadCount, status });
  // "Prepared by" needs the staff names; a PDF made before they load would leave the row out without saying so.
  const pdfWaitsForStaff = () => {
    // Only when the name it needs is not known yet: the signed-in person's own name always is (Sol r2 MED). A new
    // admin quote left alone waits too while its customer has a rep, who can't be checked until the list loads.
    const customerRep = !quoteId && !pick && profile?.role !== 'sales_rep' && customerRow?.id === customerId
      ? customerRow?.assigned_sales_rep : null;
    const needed = shownRepId ?? customerRep ?? (quoteId ? (loadedQuoteOwner?.createdBy ?? null) : (profile?.id ?? null));
    if (staffLoad === 'ready' || !needed || needed === profile?.id) return false;
    toast('warning', staffLoad === 'failed'
      ? "The sales reps couldn't load, so the PDF can't name its rep. Use Retry under Sales rep, then try again."
      : 'The sales reps are still loading. Try again in a moment.');
    return true;
  };
  const preparedBy = preparedByName(shownRepId, quoteId ? (loadedQuoteOwner?.createdBy ?? null) : (profile?.id ?? null), staff, self);

  // The form compared as one value, so an edit typed back to what was saved makes the quote clean
  // again (Save turns off, no "Unsaved changes") instead of staying changed.
  const formSnapshot = useMemo(
    // rate_note is a screen hint, not part of the quote.
    // The rep counts once changed (a new quote's default follows its customer, which already counts).
    () => JSON.stringify([customerId, tier, chosenExpiryDate, headerNotes, footerNotes, sections, commissionSplit, isPlanned,
      // On a new quote any pick counts (even "No sales rep" over a blank default); on a saved one, picking the saved rep back is clean.
      quoteId ? (pick ? pickId : savedRepId) : (pick ? ['picked', pickId] : null)],
    // A save writes "not reviewed" as false where it was unset: the same to the rep, so a save that changed
    // nothing (the pre-send save, say) leaves the quote clean (KI-193 review).
    (key, value) => (key === 'rate_note' || (key === 'confidence_reviewed' && value !== true) ? undefined : value)),
    [customerId, tier, chosenExpiryDate, headerNotes, footerNotes, sections, commissionSplit, isPlanned, pick, pickId, savedRepId, quoteId],
  );
  const cleanSnapshotRef = useRef('');
  // The form without what a save itself writes back (section ids, booking-level baselines), so an
  // auto-save can tell the rep's edits typed while it ran from its own bookkeeping.
  const editSnapshot = useMemo(
    // A save writes "not reviewed" as false where it was unset: the same to the rep, so the same here.
    () => JSON.stringify(JSON.parse(formSnapshot), (key, value) => (AUTO_SAVE_BOOKKEEPING.has(key)
      || (key === 'confidence_reviewed' && value !== true) ? undefined : value)),
    [formSnapshot],
  );
  // The edit snapshot an auto-save sent, set when it commits; the quote turns clean only if the form still matches.
  const autoSaveSentRef = useRef<string | null>(null);
  // The same while it is in flight: a form typed back to the old saved one must not turn clean meanwhile.
  const autoSaveInFlightEditRef = useRef<string | null>(null);

  // Whatever is on screen when the quote turns clean (loaded, saved, reverted) is "no changes".
  // Declared before the check below so it runs first in the same commit.
  useEffect(() => {
    if (isDirty) return;
    const sent = autoSaveSentRef.current ?? autoSaveInFlightEditRef.current;
    autoSaveSentRef.current = null;
    if (sent !== null && !matchesAutoSaved(sent, editSnapshot)) {
      // Typed while the auto-save ran: not saved yet, even if typed back to the old saved form.
      cleanSnapshotRef.current = EDITED_DURING_AUTO_SAVE;
      setIsDirty(true);
      return;
    }
    cleanSnapshotRef.current = formSnapshot;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the quote turns clean, not on every edit
  }, [isDirty]);

  // Dirty = the form differs from the last clean state (after initial load)
  useEffect(() => {
    // Changes the page makes itself while loading are the saved state.
    if (!initialLoadDone.current || suppressDirtyUntilReloadSettlesRef.current) {
      cleanSnapshotRef.current = formSnapshot;
      return;
    }
    if (skipNextDirtyRef.current) {
      skipNextDirtyRef.current = false;
      if (!isDirty) cleanSnapshotRef.current = formSnapshot;
      return;
    }
    setIsDirty(formSnapshot !== cleanSnapshotRef.current);
  }, [formSnapshot, isDirty]);

  // Release initial-load dirty suppression only after React has committed the
  // complete installed snapshot. Timer/frame releases can run before that
  // commit on a busy device and let a late passive update mark a saved quote
  // dirty, blocking its first draw-down attempt.
  useEffect(() => {
    if (installedLoadGeneration === 0) return;
    if (initialLoadGenerationRef.current !== installedLoadGeneration) return;
    initialLoadDone.current = true;
    suppressDirtyUntilReloadSettlesRef.current = false;
    setIsDirty(false);
  }, [installedLoadGeneration]);

  // Booking settlement (roadmap #6c): for an open booking (saved sent/revised
  // quote), load booked/drawn/remaining + prepay position. Re-runs when the
  // status changes (e.g. after a draw flips it). Read-only; clears otherwise.
  useEffect(() => {
    const isOpenBooking = isEditing && quoteId && (currentStatus === 'sent' || currentStatus === 'revised');
    if (!isOpenBooking) { setBookingSettlement(null); setBookingSettlementFailed(false); return; }
    // A new read (Try again, or another quote) starts clean: no earlier failure or figures.
    setBookingSettlementFailed(false);
    setBookingSettlement(null);
    let cancelled = false;
    (async () => {
      try {
        const { data, error } = await supabase.rpc('get_booking_settlement', { p_quote_id: quoteId });
        if (error) throw error;
        const s = assertRpcResult<BookingSettlement>(data, 'get_booking_settlement');
        if (cancelled) return;
        setBookingSettlement(s && s.found ? s : null);
        setBookingSettlementFailed(false);
      } catch (err) {
        if (cancelled) return;
        Sentry.captureException(err instanceof Error ? err : new Error(String(err)), { tags: { source: 'fetch', action: 'get_booking_settlement' } });
        setBookingSettlement(null);
        setBookingSettlementFailed(true);
      }
    })();
    return () => { cancelled = true; };
  }, [isEditing, quoteId, currentStatus, bookingSettlementAttempt]);
  // #3662: each drawn product with its name and unit, once per balance read (Remove section reads it per section).
  const drawnProducts = useMemo(() => {
    if (!bookingSettlement?.lines) return null;
    const catalog = new Map(products.map((prod) => [prod.id, prod]));
    return bookingSettlement.lines.map((line) => {
      const product = catalog.get(line.product_id);
      return { product_id: line.product_id, name: product?.product_name || line.product_name || 'Unknown product', unit: product?.inventory_unit ?? null, drawn: Number(line.drawn_qty) || 0 };
    });
  }, [bookingSettlement, products]);

  // Item 11 (Mason 2026-10-26): a rep is told when a line's cost has gone up since it was quoted,
  // as yes/no flags only (20261030090000); admins see the costs themselves (QuoteLineCost).
  // Re-read whenever the saved lines change, so a save shows the flags of the lines it stored.
  useEffect(() => {
    if (isAdmin || !isEditing || !quoteId || savedLineIdByKey.size === 0) { setCostAlerts(new Map()); return; }
    let cancelled = false;
    (async () => {
      try {
        const { data, error } = await supabase.rpc('get_quote_cost_alerts', { p_quote_id: quoteId });
        if (error) throw error;
        const rows = assertRpcResult<CostAlert[]>(data, 'get_quote_cost_alerts');
        if (!cancelled) setCostAlerts(new Map(rows.map((row) => [row.quote_item_id, row])));
      } catch (err) {
        if (cancelled) return;
        // A warning only: a failed read shows no flag and never blocks the quote.
        Sentry.captureException(err instanceof Error ? err : new Error(String(err)), { tags: { source: 'fetch', action: 'get_quote_cost_alerts' } });
        setCostAlerts(new Map());
      }
    })();
    return () => { cancelled = true; };
  }, [isAdmin, isEditing, quoteId, savedLineIdByKey]);

  // Only the newest read may set the display: an older one (another booking, or before a save) is dropped.
  const plannedHoldsReadRef = useRef(0);
  // undefined once this page is left, so a late answer can tell (Luna on KI-193, LOW).
  const shownQuoteIdRef = useRef<string | null | undefined>(null);
  useLayoutEffect(() => { shownQuoteIdRef.current = quoteId; return () => { shownQuoteIdRef.current = undefined; }; }, [quoteId]);
  const loadActivePlannedHolds = useCallback(async (targetQuoteId: string) => {
    // A late read for a booking no longer on screen (a save that finished after another booking
    // opened) neither starts nor cancels the shown booking's read.
    if (targetQuoteId !== shownQuoteIdRef.current) return;
    const read = ++plannedHoldsReadRef.current;
    const { data, error } = await supabase
      .from('inventory_holds')
      .select('product_id, quantity, expires_at')
      .eq('hold_type', 'crop_program')
      .eq('source_id', targetQuoteId)
      .eq('is_active', true);
    if (read !== plannedHoldsReadRef.current || targetQuoteId !== shownQuoteIdRef.current) return;
    if (error) {
      setActivePlannedHolds([]);
      return;
    }
    setActivePlannedHolds((data || []) as ActivePlannedHold[]);
  }, []);

  // Firm sections of a sent or revised booking hold stock (Planned or not), so every saved booking shows its holds.
  useEffect(() => {
    if (!quoteId) {
      plannedHoldsReadRef.current += 1;
      setActivePlannedHolds([]);
      return;
    }
    void loadActivePlannedHolds(quoteId);
  }, [quoteId, status, loadActivePlannedHolds]);
  // Another booking shows no holds until its own read answers.
  useEffect(() => { setActivePlannedHolds([]); }, [quoteId]);

  const loadQuoteEmailStatus = useCallback(async (targetQuoteNumber: string) => {
    const emailStatusLoad = quoteLoadSerialRef.current;
    // send-email records this quote reference as its attachment_name, not resource_id.
    const { data, error } = await supabase
      .from('email_log')
      .select('created_at')
      .eq('email_type', 'quote')
      .eq('attachment_name', `Quote-${targetQuoteNumber}.pdf`)
      .eq('status', 'sent')
      .order('created_at', { ascending: false })
      .limit(1);
    if (quoteLoadSerialRef.current !== emailStatusLoad) return;
    if (error) {
      setLastQuoteEmailAt(null);
      return;
    }
    setLastQuoteEmailAt(data?.[0]?.created_at ?? null);
  }, []);

  useEffect(() => {
    if (!quoteId || !quoteNumber) {
      setLastQuoteEmailAt(null);
      return;
    }
    void loadQuoteEmailStatus(quoteNumber);
  }, [quoteId, quoteNumber, loadQuoteEmailStatus]);

  // RUP compliance check when the customer or the PRODUCT SET changes. Keyed by a
  // stable product-set string (NOT `sections`) so editing quantities/prices/notes
  // does not re-run the check, and the activity log is deduped per
  // (customer, product-set) via lastRupLogKey — matching the NewOrder flow. Without
  // the dedup, every section edit flooded activity_feed with identical
  // rup_compliance_warning rows (Codex 2026-06-13 round-3 finding 2).
  const rupProductKey = sections.flatMap((s) => s.items.map((i) => i.product_id)).filter(Boolean).sort().join(',');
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
          logActivity({ event: 'rup_compliance_warning', description: `RUP products (${res.rupProductNames.join(', ')}) on quote for customer without valid license`, performedBy: profile.id, entityType: 'customer', entityId: customerId, customerId });
        }
      }
    });
    return () => { cancelled = true; };
  }, [customerId, rupProductKey, profile?.id]);

  // Fetch transaction thread data (orders/deliveries/invoices linked to this quote)
  useEffect(() => {
    if (!isEditing || !id) { setThreadOrders([]); return; }
    let cancelled = false;
    (async () => {
      const { data: orders } = await supabase
        .from('orders').select('id, order_number')
        .eq('quote_id', id).order('order_number');
      if (cancelled || !orders?.length) { if (!cancelled) setThreadOrders([]); return; }
      const orderIds = orders.map(o => o.id);
      const [delRes, invRes] = await Promise.all([
        supabase.from('deliveries').select('id, delivery_number, order_id').in('order_id', orderIds),
        supabase.from('invoices').select('id, invoice_number, order_id').in('order_id', orderIds)
          .not('status', 'in', '("voided","cancelled")'),
      ]);
      if (cancelled) return;
      setThreadOrders(orders.map(o => ({
        id: o.id, order_number: o.order_number as string,
        deliveries: (delRes.data || []).filter((d: Record<string, unknown>) => d.order_id === o.id)
          .map((d: Record<string, unknown>) => ({ id: d.id as string, delivery_number: d.delivery_number as string })),
        invoices: (invRes.data || []).filter((i: Record<string, unknown>) => i.order_id === o.id)
          .map((i: Record<string, unknown>) => ({ id: i.id as string, invoice_number: i.invoice_number as string })),
      })));
    })();
    return () => { cancelled = true; };
  }, [isEditing, id]);

  // Only the newest load may install the product list: a role change re-runs this loader while an
  // older (cost-less) load may still be in flight (Luna round 3).
  const referenceSeqRef = useRef(0);
  const fetchReferenceData = useCallback(async () => {
    const seq = ++referenceSeqRef.current;
    setReferenceDataReady(false);
    // Customers and fields are searched by their pickers; the product list is read whole because
    // pricing, the product picker's local search and the admin cost overlay all use it.
    const [prodRes, convRes] = await Promise.all([
      fetchAllRows((from, to) => pageWithList(supabase
        .from('products')
        .select(`${PRODUCT_COLUMNS}, product_family:product_families(name)`, { count: 'exact' })
        .eq('is_active', true)
        .order('product_name')
        .order('id')
        .range(from, to))),
      supabase.from('unit_conversions').select('*'),
    ]);

    // A read that answers with no list is a failed read too: an empty conversion
    // table would price every unit at a factor of 1 (To-Do 10.5).
    const prodFailed = !!prodRes.error || !prodRes.data;
    const convFailed = !!convRes.error || !convRes.data;
    if (prodFailed) {
      Sentry.captureException(prodRes.error ?? new Error('products read returned no list'), { tags: { source: 'fetch', page: 'quote_builder' } });
      toast('error', 'Failed to load products.');
    }
    if (convFailed) {
      Sentry.captureException(convRes.error ?? new Error('unit_conversions read returned no list'), { tags: { source: 'fetch', page: 'quote_builder' } });
      toast('error', 'Failed to load unit conversions.');
    }

    // Cost and margin are admin-only (Mason, 2026-10-15): only an admin's product list carries cost.
    // A failed read leaves no list at all, never a partial or previous one. Without unit conversions
    // every unit would convert at a factor of 1, so that failure blocks pricing the same way.
    let productRows = prodFailed || convFailed ? [] : ((prodRes.data || []) as unknown as Product[]);
    let productListFailed = prodFailed || convFailed;
    try {
      productRows = await withAdminCosts('products', productRows, isAdmin);
    } catch (costErr) {
      Sentry.captureException(costErr, { tags: { source: 'fetch', page: 'quote_builder', action: 'load_product_costs' } });
      toast('error', 'Failed to load product costs.');
      // Never offer an admin a product list without cost (Luna round 1).
      productRows = [];
      productListFailed = true;
    }
    if (seq !== referenceSeqRef.current) return;

    setProducts(productRows);
    setProductsLoadFailed(productListFailed);
    setUnitConversions(convFailed ? [] : (convRes.data as UnitConversion[]));
    setReferenceDataReady(!productListFailed);
  }, [toast, isAdmin]);

  // Opening a saved quote reuses this mounted page, so a late allocation must not replace its number.
  const quoteNumberSeqRef = useRef(0);
  // A new-quote session allocates once; a reference-data reload must not replace its number.
  const newQuoteNumberRequestedRef = useRef(false);
  const generateQuoteNumber = async () => {
    const seq = ++quoteNumberSeqRef.current;
    // Use server-side sequence to prevent race conditions
    setQuoteNumberLoading(true);
    // Never keep a previous quote's number if this allocation fails.
    setQuoteNumber('');
    try {
      const { data, error } = await supabase.rpc('generate_quote_number');
      if (error) throw Object.assign(new Error(error.message), error);
      if (!data) throw new Error('Quote number unavailable');
      if (seq !== quoteNumberSeqRef.current) return;
      setQuoteNumber(assertRpcResult<string>(data, 'generate_quote_number'));
    } catch (err) {
      Sentry.captureException(err, { extra: { context: 'generate_quote_number', ...(err instanceof Error ? err : {}) } });
      if (seq === quoteNumberSeqRef.current) {
        toast('error', 'Failed to generate quote number. Use Retry quote number to try again.');
      }
    } finally {
      if (seq === quoteNumberSeqRef.current) setQuoteNumberLoading(false);
    }
  };

  const clearQuoteRowVersionWithRefreshWarning = useCallback((action: string) => {
    if (quoteRowVersionRef.current !== null) {
      quoteNumericVersionRequiredRef.current = true;
    }
    quoteRowVersionRef.current = null;
    quoteVersionRecoveryRequiredRef.current = true;
    staleSaveConflictScopeRef.current = NON_SAVE_RECOVERY;
    setStaleSaveOpen(true);
    toast('warning', `The quote was ${action}, but its save-protection version could not be confirmed. Refresh before editing, revising, or converting it.`);
    // No scope in the dep list, and none needed: this opener records the module
    // constant NON_SAVE_RECOVERY, which cannot go stale in a closure. Stamping a
    // scope here is what needed the dependency — and was the wrong thing to stamp.
  }, [toast]);

  const applyDirectQuoteMutationRowVersion = useCallback((
    previousRowVersion: number | null,
    returnedRowVersion: unknown,
    action: string,
  ): boolean => {
    const rowVersionResult = resolveDirectMutationRowVersion(previousRowVersion, returnedRowVersion);
    quoteRowVersionRef.current = rowVersionResult.rowVersion;
    if (rowVersionResult.kind !== 'recovery') {
      if (rowVersionResult.rowVersion !== null) {
        quoteNumericVersionRequiredRef.current = true;
      }
      return true;
    }

    // The direct lifecycle update committed, but a jumped/missing token could
    // belong to another writer. Do not adopt it: preserve local edits and make
    // the next whole-record save fail closed until the operator reloads.
    quoteVersionRecoveryRequiredRef.current = true;
    staleSaveConflictScopeRef.current = NON_SAVE_RECOVERY;
    setStaleSaveOpen(true);
    toast('warning', `The quote was ${action}, but another edit may have completed at the same time. Your current edits were kept; reload before saving, revising, or converting it.`);
    return false;
    // No scope dependency — see clearQuoteRowVersionWithRefreshWarning above.
  }, [toast]);

  // An RPC response without row_version must never be followed by a blind
  // adoption of whatever a second writer committed after us. Only the one
  // version this mutation can produce is safe to install.
  const refreshQuoteRowVersionAfterMutation = useCallback(async (
    mutatedQuoteId: string,
    previousRowVersion: number | null,
    expectedRowVersion: number | null,
    action: string,
  ): Promise<boolean> => {
    const mutationLoad = quoteLoadSerialRef.current;
    const { data, error } = await supabase
      .from('quotes')
      .select('id, row_version')
      .eq('id', mutatedQuoteId)
      .maybeSingle();
    if (routeQuoteIdRef.current !== mutatedQuoteId || quoteLoadSerialRef.current !== mutationLoad) return false;
    const nextRowVersion = readRowVersion((data as { row_version?: unknown } | null)?.row_version);

    if (!error
      && data
      && previousRowVersion === null
      && expectedRowVersion === null
      && nextRowVersion === null
      && !quoteNumericVersionRequiredRef.current) {
      quoteRowVersionRef.current = null;
      return true;
    }

    if (error || !data || previousRowVersion === null || expectedRowVersion === null || nextRowVersion !== expectedRowVersion) {
      if (error) {
        Sentry.captureException(error, { tags: { source: 'read', action: 'refresh_quote_row_version_after_mutation' } });
      }
      clearQuoteRowVersionWithRefreshWarning(action);
      return false;
    }

    quoteRowVersionRef.current = nextRowVersion;
    quoteNumericVersionRequiredRef.current = true;
    return true;
  }, [clearQuoteRowVersionWithRefreshWarning]);

  const installAuthoritativeQuoteRowVersion = useCallback((authoritativeRowVersion: unknown, action: string): boolean => {
    const rowVersionResult = resolveAuthoritativeSaveRowVersion(
      quoteRowVersionRef.current,
      authoritativeRowVersion,
    );
    quoteRowVersionRef.current = rowVersionResult.rowVersion;
    if (rowVersionResult.kind === 'recovery') {
      clearQuoteRowVersionWithRefreshWarning(action);
      return false;
    }
    if (rowVersionResult.rowVersion !== null) {
      quoteNumericVersionRequiredRef.current = true;
    }
    return true;
  }, [clearQuoteRowVersionWithRefreshWarning]);

  // U13 (#111): quote_section.id -> the job already scheduled from it (if any).
  // Populated by fetchQuote + updated locally right after a successful schedule
  // so the badge/hide-button logic never needs a full page reload.
  const [sectionJobs, setSectionJobs] = useState<Record<string, { id: string; job_number: string; status: JobStatus }>>({});

  const fetchQuote = useCallback(async (quoteId: string, requireStableRowVersion = false): Promise<boolean> => {
    // Refuse at the door, BEFORE taking a serial. A load for a quote the operator
    // has already left is doomed either way — it would reject itself below — but
    // taking a number on the way past is NOT free. The serial is a shared resource:
    // burning one supersedes the legitimate load of the quote now on screen, which
    // then installs nothing and strands the page behind a skeleton that never
    // clears, and it makes an unrelated in-flight SAVE of that quote look like it
    // belongs to an editing session that ended.
    //
    // Reachable through the delayed post-conversion `fetchQuote(savedId)` below and
    // through `reloadAfterStaleSave`, both of which run from closures that survive a
    // navigation. Same discipline as CustomerDetail's tab loader.
    if (routeQuoteIdRef.current !== quoteId) return false;
    const loadSerial = ++quoteLoadSerialRef.current;
    // Two independent halves; neither subsumes the other, and each has its own
    // regression test. `supersededByNewerLoad` orders CALLS, so reopening the
    // SAME quote twice still resolves to the newer call. `routeLeftThisQuote`
    // binds this call to a RECORD, so a load started from a stale closure
    // cannot install merely because it holds the newest serial.
    //
    // Re-checked after every await. A load that must not install returns false
    // without touching form state, toasts, navigation or `loading` — whichever
    // load is current owns all of those now.
    const supersededByNewerLoad = () => quoteLoadSerialRef.current !== loadSerial;
    const routeLeftThisQuote = () => routeQuoteIdRef.current !== quoteId;
    const mustNotInstall = () => supersededByNewerLoad() || routeLeftThisQuote();

    const quoteRes = await supabase
      .from('quotes')
      .select(`${QUOTE_COLUMNS}, customer:customers(*)`)
      .eq('id', quoteId)
      .maybeSingle();
    if (mustNotInstall()) return false;

    if (quoteRes.error || !quoteRes.data) {
      if (quoteRes.error) {
        Sentry.captureException(quoteRes.error, { tags: { source: 'read', action: 'load_quote_snapshot' } });
      }
      if (!quoteRes.error) {
        toast('error', 'Quote not found');
        navigate('/quotes');
      } else {
        toast('error', 'Could not load the complete quote. Your current edits were kept; try Reload again or refresh the page.');
      }
      setQuoteLoadFailedId(quoteId);
      setLoading(false);
      return false;
    }

    const initialRowVersion = readRowVersion((quoteRes.data as Quote & { row_version?: unknown }).row_version);
    const [sectionsRes, itemsRes] = await readQuoteSectionsAndLines(quoteId);
    if (mustNotInstall()) return false;

    // Build and validate the complete editable snapshot before changing any
    // form state. A failed Reload must never replace an operator's local work
    // with an empty quote, sections, or items list.
    // A read that answers with no list counts as failed too: installing it would
    // show an empty quote whose next Save replaces the real lines (To-Do 10.5).
    if (sectionsRes.error || itemsRes.error || !sectionsRes.data || !itemsRes.data) {
      Sentry.captureException(sectionsRes.error ?? itemsRes.error ?? new Error('quote sections or items read returned no list'), { tags: { source: 'read', action: sectionsRes.error || !sectionsRes.data ? 'load_quote_sections_snapshot' : 'load_quote_items_snapshot' } });
      toast('error', 'Could not load the complete quote. Your current edits were kept; try Reload again or refresh the page.');
      setQuoteLoadFailedId(quoteId);
      setLoading(false);
      return false;
    }

    const { data: finalHeader, error: finalHeaderError } = await supabase
      .from('quotes')
      .select('id, row_version')
      .eq('id', quoteId)
      .maybeSingle();
    if (mustNotInstall()) return false;

    // Cost and margin are admin-only (Mason, 2026-10-15): only an admin's copy carries them.
    let costedQuote = quoteRes.data as unknown as Quote;
    let costedItems = (itemsRes.data || []) as unknown as QuoteItem[];
    try {
      costedQuote = (await withAdminCost('quotes', costedQuote, isAdmin)) as Quote;
      costedItems = await withAdminCosts('quote_items', costedItems, isAdmin);
      costedItems = await withAdminNestedCosts('products', costedItems, 'product', isAdmin);
    } catch (costErr) {
      Sentry.captureException(costErr, { tags: { source: 'read', action: 'load_quote_costs' } });
      if (mustNotInstall()) return false;
      toast('error', 'Could not load the complete quote. Your current edits were kept; try Reload again or refresh the page.');
      setQuoteLoadFailedId(quoteId);
      setLoading(false);
      return false;
    }
    if (mustNotInstall()) return false;

    const finalRowVersion = readRowVersion((finalHeader as { row_version?: unknown } | null)?.row_version);
    const stableVersion = initialRowVersion === finalRowVersion
      && (initialRowVersion !== null || !requireStableRowVersion);
    if (finalHeaderError || !finalHeader || !stableVersion) {
      if (finalHeaderError) Sentry.captureException(finalHeaderError, { tags: { source: 'read', action: 'confirm_quote_snapshot_version' } });
      toast('error', 'Could not confirm a stable saved quote. Your current edits were kept; try Reload again or refresh the page.');
      setQuoteLoadFailedId(quoteId);
      setLoading(false);
      return false;
    }

    const q = costedQuote;
    const dbSections = (sectionsRes.data as QuoteSection[]) || [];
    const dbItems = costedItems;

    const localSections: LocalSection[] = dbSections.map((s) => ({
      _key: nextKey(),
      id: s.id,
      section_name: s.section_name,
      sort_order: s.sort_order,
      section_notes: s.section_notes,
      section_header_notes: s.section_header_notes,
      needed_by_date: s.needed_by_date || null,
      field_id: s.field_id || null,
      timing: s.timing ?? null,
      ...loadedLevel(s),
      items: dbItems
        .filter((item) => item.section_id === s.id)
        .map((item) => {
          return {
            _key: nextKey(),
            id: item.id,
            product_id: item.product_id,
            sort_order: item.sort_order,
            notes: item.notes,
            price_per_unit: item.price_per_unit,
            price_override: item.price_override ?? null,
            // Absent for non-admins; the server re-derives cost on save either way.
            current_cost: item.current_cost ?? 0,
            quoted_cost: item.current_cost != null
              ? { rowId: item.id, productId: item.product_id, cost: item.current_cost }
              : undefined,
            suggested_rate: item.suggested_rate,
            actual_rate: finiteQuoteRate(item.actual_rate),
            rate_unit: item.rate_unit,
            oz_per_acre: item.oz_per_acre,
            price_per_acre: item.price_per_acre,
            acres: item.acres,
            total_units_needed: item.total_units_needed,
            unit_size: item.unit_size,
            profit: item.profit ?? 0,
            total_price: item.total_price,
            net_margin: item.net_margin ?? 0,
            product: item.product,
            calc_mode: (item.calc_mode as CalcMode) || 'rate_acres',
            price_unit: savedPriceUnit(item),
          };
        }),
    }));

    // The complete snapshot is now known-good. Install its related form state
    // together so React never observes an error-path partial reload.
    suppressDirtyUntilReloadSettlesRef.current = true;
    quoteRowVersionRef.current = finalRowVersion;
    quoteNumericVersionRequiredRef.current = finalRowVersion !== null;
    quoteVersionRecoveryRequiredRef.current = false;
    // This IS the authoritative reload that a rejected save key was waiting for:
    // the operator is looking at what the database actually holds for this quote,
    // so the receipt has served its purpose and the key may finally rotate. Same
    // condition `reloadAfterStaleSave` uses, reached through the ordinary reopen
    // instead of the recovery dialog — which the moved-session path cannot show.
    // Scoped to the quote the conflict belongs to: reloading a DIFFERENT quote
    // resolves nothing about this one.
    // Retired BY NAME rather than through the current render's scope.
    //
    // The demonstrated reason is identity, not correctness of the target: the scoped
    // `resetKey` changes whenever the scope changes, and #618 made it a dependency of
    // `fetchQuote`. Since the scope is derived from `quoteId` STATE, which lags the
    // route until `setQuoteId` below, that dependency re-created `fetchQuote` on
    // every navigation and re-ran the load effect — loading each quote twice, which
    // is what broke #618's own A -> B -> A load-ordering tests when the two changes
    // met. `resetKeyFor` is memoized on [operation, userId] alone and does not move.
    //
    // Naming the quote is also the honest form of the call: this line means "retire
    // the key belonging to the quote being reopened", and `resetKey()` only says that
    // while the rendered scope happens to already be `q.id`. It does today — a
    // mutation of this line back to `resetKey()` still passes the suite, so the
    // wrong-target failure is NOT a bug observed here and is not claimed as one.
    // `resetKeyFor(q.id)` removes the dependence on that coincidence.
    if (payloadConflictQuoteIdRef.current === q.id) {
      payloadConflictQuoteIdRef.current = null;
      resetSaveQuoteKeyFor(q.id);
    }
    setQuoteId(q.id);
    setInstalledQuoteId(q.id);
    setQuoteLoadCount((n) => n + 1);
    setLoadedQuoteOwner({ quoteId: q.id, createdBy: q.created_by ?? null, salesmanId: q.salesman_id ?? null });
    setQuoteLoadFailedId(null);
    setQuoteNumber(q.quote_number);
    setCustomerId(q.customer_id);
    customerPickedSinceLoadRef.current = false;
    // The quote read embeds its customer (customer:customers(*)); a quote whose customer did not
    // come back cannot be saved, since the screen cannot show who it is for.
    const loadedCustomer = (q as Quote & { customer?: QuoteCustomer | null }).customer ?? null;
    setCustomerRow(loadedCustomer);
    setCustomerLoadError(q.customer_id && !loadedCustomer
      ? "This quote's customer could not be loaded. Refresh the page before saving."
      : null);
    setPricingTier({ tier: q.tier, appliedTierCustomerId: loadedCustomer?.id === q.customer_id ? q.customer_id : null });
    pickedBeforeValidDaysRef.current = false;
    applyLoadedExpiry(q);
    setHeaderNotes(q.header_notes || '');
    setFooterNotes(q.footer_notes || '');
    setStatus(q.status);
    setIsPlanned(q.is_planned || false);
    setWasPlanned(q.is_planned || false);
    putSplit(q.commission_split ?? { splits: [] });
    loadedCommissionSplitRef.current = q.commission_split ?? null;
    commissionSplitTouchedRef.current = false;
    setSplitNote(null);
    autoSplitRef.current = q.commission_split ?? { splits: [] };
    setQuoteCreatedAt(q.created_at || null);
    savedLineIdsRef.current = new Map(
      localSections.flatMap((s) => s.items)
        .filter((item) => item.id)
        .map((item) => [item._key, { id: item.id as string, productId: item.product_id, price: item.price_per_unit }]),
    );
    setSavedLineIdByKey(new Map(savedLineIdsRef.current));
    setLoadedSections(localSections);

    // U13 (#111): which sections already have a job scheduled from them, so the
    // badge renders and the "Schedule Job" button hides on load (not just after
    // a fresh schedule this session).
    const { data: sectionJobsData, error: sectionJobsError } = await supabase
      .from('jobs')
      .select('id, job_number, status, quote_section_id')
      .eq('quote_id', quoteId)
      .is('deleted_at', null)
      .not('quote_section_id', 'is', null);
    if (mustNotInstall()) return false;

    if (sectionJobsError) {
      Sentry.captureException(sectionJobsError, { tags: { source: 'read', action: 'load_quote_section_jobs' } });
      toast('warning', 'Quote loaded, but scheduled-job badges could not be refreshed.');
    } else {
      const sectionJobMap: Record<string, { id: string; job_number: string; status: JobStatus }> = {};
      ((sectionJobsData || []) as { id: string; job_number: string; status: JobStatus; quote_section_id: string }[])
        .forEach((j) => { sectionJobMap[j.quote_section_id] = { id: j.id, job_number: j.job_number, status: j.status }; });
      setSectionJobs(sectionJobMap);
    }

    // Fetch version history for this quote
    const { data: versionsData, error: versionsError } = await supabase
      .rpc('get_quote_versions', { p_quote_id: quoteId });
    if (mustNotInstall()) return false;

    if (versionsError) {
      Sentry.captureException(versionsError, { tags: { source: 'read', action: 'load_quote_versions' } });
      toast('warning', 'Quote loaded, but version history could not be refreshed.');
    } else {
      // Snapshots older than the current shape are listed, not hidden: see
      // adaptQuoteVersionList. They are an expected part of the historical data, so they
      // raise neither a toast nor a Sentry report on every load. A row the SERVER trusts that
      // still fails validation is not that, and is reported.
      const { versions, unreadable } = adaptQuoteVersionList(
        assertRpcResult<QuoteVersionRow[]>(versionsData, 'get_quote_versions'),
      );
      setQuoteVersions(versions);
      setUnreadableQuoteVersions(unreadable);
      reportUntrustworthyQuoteVersions(unreadable, quoteId);
    }
    await refreshPriceChanges(quoteId);
    if (mustNotInstall()) return false;

    setLoading(false);
    const loadGeneration = ++initialLoadGenerationRef.current;
    setInstalledLoadGeneration(loadGeneration);
    return true;
  }, [toast, navigate, resetSaveQuoteKeyFor, isAdmin, refreshPriceChanges, setLoadedSections]);

  const reloadAfterStaleSave = useCallback(async () => {
    if (!quoteId) return false;
    suppressDirtyUntilReloadSettlesRef.current = true;
    let installedSnapshot = false;
    try {
      // Commission-split conflicts already exist in production, before the
      // row-version migration. Allow the legacy tokenless double-read reload
      // during that rollout window, but stay strict once a numeric token has
      // been loaded for this quote.
      installedSnapshot = await fetchQuote(quoteId, quoteNumericVersionRequiredRef.current);
      if (installedSnapshot) {
        // The rejected key may represent a committed save whose response was
        // lost. Rotate it only after a complete authoritative reload succeeds —
        // and only when the reload that just succeeded is for the SAME quote that
        // produced the conflict. If the operator navigated away with the dialog
        // open, releasing here would retire the wrong scope's key and strand the
        // rejected one; leaving it retained is the safe direction, because a
        // retained key can still replay.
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
        // returns to that quote, which then self-heals on its own reload. The cost of
        // retiring is a possible duplicate quote. Retaining is the safe direction.
        // Release ONLY for a reload of the same quote whose save_quote call produced
        // this dialog. A different quote's scope must keep its key, and so must
        // NON_SAVE_RECOVERY: ten of this page's eleven openers are lifecycle actions
        // with no rejected save key of their own, and releasing on their reload would
        // retire a save_quote receipt whose own reply was never validated.
        if (staleSaveConflictScopeRef.current === saveQuoteIntentScope) {
          resetSaveQuoteIdempotencyKey();
          staleSaveConflictScopeRef.current = null;
        }
        if (resetCreateVersionAfterReloadRef.current) {
          resetCreateVersionAttempt();
          resetCreateVersionAfterReloadRef.current = false;
        }
        if (resetRestoreVersionAfterReloadRef.current) {
          resetRestoreVersionAttempt();
          resetRestoreVersionAfterReloadRef.current = false;
        }
        if (resetConvertAfterReloadRef.current) {
          convertQuoteIdem.resetKey();
          resetConvertAfterReloadRef.current = false;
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
  }, [
    convertQuoteIdem,
    fetchQuote,
    quoteId,
    resetCreateVersionAttempt,
    resetRestoreVersionAttempt,
    resetSaveQuoteIdempotencyKey,
    // Required, not cosmetic: without it this callback compares the conflict's
    // recorded scope against a STALE one, which is the exact confusion the check
    // exists to prevent.
    saveQuoteIntentScope,
  ]);

  useEffect(() => {
    fetchReferenceData();
    // Saving a new quote from the preview opens its saved page; the layout the rep picked stays.
    const keepPdfLayout = !!id && keepPdfLayoutForRef.current === id;
    keepPdfLayoutForRef.current = null;
    pdfLayoutPickedRef.current = false;
    // Hidden totals stay off on another quote, so one quote's choice never hides another's unseen.
    if (!keepPdfLayout) setHidePdfTotals(false);
    // Fetch PDF templates (non-critical, inline to avoid TDZ issue with useCallback ordering)
    supabase.from('quote_pdf_templates').select('*').order('is_default', { ascending: false })
      .then(({ data }) => {
        if (data) {
          const templates = data as QuotePdfTemplate[];
          setPdfTemplates(templates);
          const defaultTemplate = templates.find((t) => t.is_default);
          if (defaultTemplate) {
            setSelectedTemplateId((current) => ((keepPdfLayout || pdfLayoutPickedRef.current) && current && (current === PER_ACRE_LAYOUT.id || templates.some((t) => t.id === current))
              ? current : defaultTemplate.id));
          }
        }
      });
    // Fetch quote templates for new quotes
    if (!id) {
      supabase.from('quote_templates').select('*').eq('is_active', true).order('template_name')
        .then(({ data }) => { if (data) setQuoteTemplates(data as QuoteTemplate[]); });
    }
    if (isEditing && id) {
      // This effect also runs on a route change between two saved quotes, where
      // the previous quote's form is still mounted and filled in. Present the
      // skeleton until THIS id's snapshot installs, so the operator is never
      // shown quote A's numbers under quote B's address.
      setLoading(true);
      quoteNumberSeqRef.current += 1;
      newQuoteNumberRequestedRef.current = false;
      setQuoteNumberLoading(false);
      // A tier tick or "Use Tier N" belongs to one visit to a quote (Luna, #1605).
      if (keepTierChoiceForRef.current !== id) setTierChoice('');
      keepTierChoiceForRef.current = null;
      useTierUndoRef.current = new Map();
      fetchQuote(id);
    } else if (!newQuoteNumberRequestedRef.current) {
      newQuoteNumberRequestedRef.current = true;
      setDraftInstanceId(`new-quote-${nextKey()}`);
      setPickedRep(null);
      generateQuoteNumber().then(() => {
        // Allow a tick for state to settle before tracking changes
        setTimeout(() => { initialLoadDone.current = true; }, 0);
      }).catch(() => { /* Number-generation failures are reported inside generateQuoteNumber. */ });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, fetchQuote, fetchReferenceData, isEditing]);

  const selectedCustomer = customerRow && customerRow.id === customerId ? customerRow : undefined;
  const tierApplied = !!selectedCustomer && appliedTierCustomerId === customerId;
  const assignedTier = selectedCustomer?.assigned_tier ?? null;
  const tierMismatch = assignedTier != null && tier !== assignedTier;
  const tierChosen = tierMismatch && tierChoice === tierChoiceKey(id, customerId, tier, assignedTier);

  // Saved sections name their field by id only; read those fields by id (no active filter: it is
  // the saved record) for their names. One that fails to load or no longer exists blocks saving
  // until the section's field is chosen again.
  const unresolvedFieldKey = [...new Set(sections
    .map((sec) => sec.field_id)
    .filter((fieldId): fieldId is string => !!fieldId && !fields[fieldId]))]
    .sort()
    .join(',');
  const unresolvedFieldIds = unresolvedFieldKey ? unresolvedFieldKey.split(',') : [];

  // Repricing lines before products and unit conversions load would convert every unit at a
  // factor of 1, so a tier change waits for them. With no lines there is nothing to reprice.
  const repriceBlocked = !referenceDataReady && sections.some((sec) => sec.items.length > 0);

  // A new quote's split follows the picked customer (Mason, 17 Nov) while it is still what the app put there; a split
  // changed by hand, or a saved quote's, is never replaced and nothing asks (Taha option A, 19 Nov: the offer
  // machinery drew Sol HIGHs three rounds running). A touch that leaves the same split is not a change (Taha, 18 Nov).
  const applyCustomerSplit = (cust: QuoteCustomer) => {
    if (isEditing || !sameSplit(splitNowRef.current, autoSplitRef.current)) {
      setSplitNote(null);
      // A kept typed split is measured against the blank row from now on, not the last customer's (Sol MED).
      if (!isEditing) autoSplitRef.current = NEW_QUOTE_SPLIT;
      return;
    }
    const theirs = customerSplit(cust.default_commission_split);
    putSplit(theirs ?? NEW_QUOTE_SPLIT);
    autoSplitRef.current = theirs ?? NEW_QUOTE_SPLIT;
    commissionSplitTouchedRef.current = true;
    commissionTouchSerialRef.current += 1;
    setSplitNote(theirs ? { kind: 'from', customer: cust.farm_name, split: theirs }
      : { kind: 'none', customer: cust.farm_name, unusable: cust.default_commission_split != null }); // Sol LOW
  };

  // A different customer may farm different acres: every line with acres is flagged, field or not,
  // and never rewritten (Sol rounds 9-10, Mason, 2026-11-29, #2713).
  const flagCustomerAcres = (sec: LocalSection): LocalSection => ({
    ...sec,
    items: sec.items.map((item) => ((item.acres ?? 0) > 0
      ? { ...item, acres_prefill: item.acres_prefill ?? 'customer_changed', acres_confirmed: undefined }
      : item)),
  });

  const handleCustomerChange = (cust: QuoteCustomer | null): boolean => {
    if (!cust) {
      // Clearing is the first half of a change: flag now, so clear-then-pick cannot skip the check (Sol round 10).
      if (customerId) setSections((prev) => prev.map(flagCustomerAcres));
      setCustomerId('');
      setPricingTier((prev) => ({ ...prev, appliedTierCustomerId: null }));
      setSplitNote(null);
      // A new quote's split that only came from that customer goes with them; a split changed by hand stays. With
      // no customer the blank row is what counts as untouched, so typing their old split back counts as typed (Sol MEDs).
      if (!isEditing && sameSplit(splitNowRef.current, autoSplitRef.current)) putSplit(NEW_QUOTE_SPLIT);
      if (!isEditing) autoSplitRef.current = NEW_QUOTE_SPLIT;
      return true;
    }
    if (repriceBlocked) {
      toast('error', 'Products are still loading. Try again in a moment.');
      return false;
    }
    const customerChanged = !!customerId && customerId !== cust.id;
    // A saved quote keeps its rep when its customer changes; the admin changes the box by hand (Mason 2026-12-13).
    customerPickedSinceLoadRef.current = true;
    setCustomerId(cust.id);
    setCustomerRow(cust);
    setCustomerLoadError(null);
    setPricingTier({ tier: cust.assigned_tier, appliedTierCustomerId: cust.id });
    applyCustomerSplit(cust);
    recalcAllForTier(cust.assigned_tier);
    // A section's field must belong to the quote's customer: clear any that does not. A saved
    // field still loading by id is kept; the unresolved-field check blocks saving until it loads.
    // Every line keeps its acres and is flagged for the rep to check (Mason, 2026-11-27, #2713).
    const clearedSections = sections.filter((sec) => sec.field_id && fields[sec.field_id] && fields[sec.field_id].customer_id !== cust.id);
    if (clearedSections.length > 0 || customerChanged) {
      setSections((prev) => prev.map((sec) => {
        const kept = sec.field_id && fields[sec.field_id] && fields[sec.field_id].customer_id !== cust.id
          ? clearSectionField(sec)
          : sec;
        return customerChanged ? flagCustomerAcres(kept) : kept;
      }));
    }
    if (clearedSections.length > 0) {
      toast('warning', `The previous customer's field was removed from ${clearedSections.map((sec) => sec.section_name || 'a section').join(', ')}. Check those lines' acres.`);
    } else if (customerChanged && sections.some((sec) => sec.items.some((item) => (item.acres ?? 0) > 0))) {
      toast('warning', 'The customer changed. Check the acres highlighted in yellow.');
    }
    return true;
  };

  const getTierPrice = useCallback(
    (product: Product, tierNum: number): number => {
      // A stated $0 tier price stays $0 (as save_quote stores it); only a missing one falls back to tier 1
      return getQuoteTierPrice(product, tierNum);
    },
    []
  );

  // The server lock (20261027040000) as the page applies it: once the quote has been sent, a line
  // still naming its saved row (same product, as savedLineIdFor sends it) keeps the price the
  // database stored for that row, unless a "use today's price" choice is not yet saved. A draft
  // that was never sent follows the tier price. Reads a ref: call it from handlers and
  // recalcItem, never during render.
  const lockedPriceFor = useCallback((item: LocalItem, productId: string): number | null => {
    if (!priceLocked) return null;
    const saved = savedLineIdsRef.current.get(item._key);
    if (!saved || saved.productId !== productId) return null;
    if (item.use_todays_price && !saved.todayApplied) return null;
    return saved.price;
  }, [priceLocked]);

  // The price and cost a line is figured at: a manual price, else its locked sent price, else
  // today's tier price; and its quote-time cost, else today's cost.
  const lineBasisFor = useCallback((item: LocalItem, product: Product, tierPrice: number) => {
    return {
      pricePerUnit: item.price_override ?? lockedPriceFor(item, product.id) ?? tierPrice,
      // The recorded cost holds only while the line still names the saved row it was recorded for:
      // a replacement row (saved after a product switch) is stamped by the server at today's cost.
      cost: holdsQuotedCost(item, product.id, savedLineIdsRef.current.get(item._key))
        ? item.quoted_cost.cost
        : (product.current_cost || 0),
    };
  }, [lockedPriceFor]);

  // The tested calculator (quoteCalc, To-Do 1.7), figured at this page's price and cost for the line.
  const recalcItem = useCallback(
    (item: LocalItem, tierNum: number): LocalItem => {
      const product = item.product || products.find((p) => p.id === item.product_id);
      if (!product) return item;
      return recalcQuoteLine(item, product, tierNum, unitConversions, lineBasisFor(item, product, getTierPrice(product, tierNum)));
    },
    [products, getTierPrice, unitConversions, lineBasisFor]
  );

  // Clearing a section's field never changes a line's acres, quantity or price: every line with
  // acres is flagged instead, so the rep checks it before the next save or PDF (Mason, 2026-11-27,
  // #2713: "flag, don't rewrite"). Dropping acres had let a cleared field export a $0 line, and a
  // saved line's acres have no known source to drop by (Sol, #2713). Nothing is repriced, so this
  // needs neither the product nor the unit conversions, which may still be loading.
  const clearSectionField = (sec: LocalSection): LocalSection => ({
    ...sec,
    field_id: null,
    items: sec.items.map((item) => ((item.acres ?? 0) > 0
      ? { ...item, acres_prefill: item.acres_prefill ?? 'field_changed', acres_confirmed: undefined }
      : item)),
  });
  const clearSectionFieldRef = useLatestRef(clearSectionField);
  // The saved field ids whose by-id read has finished (loaded, missing or failed). Until it has, the
  // acres a field filled in cannot be told apart, so the section's field cannot be cleared or
  // replaced (Codex and Luna, #1049). Unknown ids count as loading, even before the read starts.
  const fieldIdsSettledRef = useRef<Set<string>>(new Set());
  // Saved field ids whose read FAILED: their acres still cannot be told apart, and clearing the
  // field would also drop the refresh-before-saving warning, so they stay locked until a reload.
  // A field that no longer exists (read fine, row missing) can be replaced (Codex, #1049).
  const fieldIdsFailedRef = useRef<Set<string>>(new Set());

  // Load the saved sections' unresolved fields by id (see unresolvedFieldKey above).
  useEffect(() => {
    if (!unresolvedFieldKey) {
      setFieldLoadError(null);
      return;
    }
    let cancelled = false;
    const ids = unresolvedFieldKey.split(',');
    const settle = () => { ids.forEach((fieldId) => fieldIdsSettledRef.current.add(fieldId)); };
    const fail = () => { ids.forEach((fieldId) => fieldIdsFailedRef.current.add(fieldId)); };
    supabase
      .from('fields')
      .select(QUOTE_FIELD_SELECT)
      .in('id', ids)
      .then(({ data, error }) => {
        if (cancelled) return;
        settle();
        if (error) {
          fail();
          Sentry.captureException(error, { tags: { source: 'fetch', page: 'quote_builder', action: 'load_section_fields' } });
          setFieldLoadError("This quote's fields could not be loaded. Refresh the page before saving.");
          return;
        }
        const rows = (data || []) as unknown as FieldOption[];
        if (rows.length > 0) setFields((known) => ({ ...known, ...Object.fromEntries(rows.map((row) => [row.id, row])) }));
        // The customer may have changed while these were loading: a field that belongs to another
        // customer is then cleared, as a pick would have cleared it. A plain load never clears a
        // saved field (CodeRabbit, #1017): a field later moved to another customer stays as saved.
        // What counts is a pick since the open quote loaded, not the customer when the read started:
        // another quote sharing these field ids may be open by now, and opening it is not a pick; a
        // pick and a pick back to the saved customer still is (CodeRabbit and Luna, #1049).
        const currentCustomerId = customerIdRef.current;
        const customerChanged = customerPickedSinceLoadRef.current;
        const foreign = new Set(rows
          .filter((row) => customerChanged && currentCustomerId && row.customer_id !== currentCustomerId)
          .map((row) => row.id));
        if (foreign.size > 0) {
          setSections((prev) => prev.map((sec) => (sec.field_id && foreign.has(sec.field_id)
            ? clearSectionFieldRef.current(sec)
            : sec)));
          toast('warning', "The previous customer's field was removed from this quote. Check those lines' acres.");
        }
        if (rows.length < ids.length) {
          setFieldLoadError('A field on this quote no longer exists. Choose the section\'s field again before saving.');
        }
      }, (err: unknown) => {
        if (cancelled) return;
        settle();
        fail();
        Sentry.captureException(err instanceof Error ? err : new Error(String(err)), { tags: { source: 'fetch', page: 'quote_builder', action: 'load_section_fields' } });
        setFieldLoadError("This quote's fields could not be loaded. Refresh the page before saving.");
      });
    return () => { cancelled = true; };
  }, [unresolvedFieldKey, customerIdRef, clearSectionFieldRef, toast]);

  // A tier change re-prices the tier-priced lines and keeps manual (negotiated) prices (pricing
  // plan, section 7 finding 3); on a sent quote the saved prices stay as well.
  const recalcAllForTier = (tierNum: number) => {
    setSections((prev) =>
      prev.map((sec) => ({
        ...sec,
        items: sec.items.map((item) => recalcItem(item, tierNum)),
      }))
    );
  };

  // `toAssigned` is "Use Tier N" from the tier note: on a sent quote it also moves each line without a
  // negotiated price to today's Tier N price (as "Use today" does), so the label never changes while the
  // lines keep another tier's locked price (Sol, KI-105). The tier menu itself keeps sent prices.
  const applyTier = (t: number, toAssigned = false) => {
    if (repriceBlocked) {
      toast('error', 'Products are still loading. Try again in a moment.');
      return;
    }
    setPricingTier((prev) => ({ ...prev, tier: t }));
    const undo = useTierUndoRef.current;
    useTierUndoRef.current = new Map();
    if (!toAssigned || !priceLocked) {
      undo.forEach((before, key) => {
        const saved = savedLineIdsRef.current.get(key);
        if (saved) saved.todayApplied = before.applied;
      });
      setSections((prev) => prev.map((sec) => ({
        ...sec,
        items: sec.items.map((item) => {
          const before = undo.get(item._key);
          return recalcItem(before ? { ...item, use_todays_price: before.useToday } : item, t);
        }),
      })));
      return;
    }
    const repriced = (item: LocalItem) => !!item.product_id && item.price_override == null;
    // A new choice: send it again even where an earlier one was saved.
    const keys = new Set(sections.flatMap((sec) => sec.items.filter(repriced).map((item) => item._key)));
    // Pressing "Use Tier N" twice keeps the state from before the first press.
    useTierUndoRef.current = new Map(sections.flatMap((sec) => sec.items.filter((item) => keys.has(item._key)))
      .map((item) => [item._key, undo.get(item._key)
        ?? { useToday: !!item.use_todays_price, applied: savedLineIdsRef.current.get(item._key)?.todayApplied }]));
    savedLineIdsRef.current.forEach((saved, key) => { if (keys.has(key)) saved.todayApplied = false; });
    setSections((prev) => prev.map((sec) => ({
      ...sec,
      items: sec.items.map((item) => recalcItem(repriced(item) ? { ...item, use_todays_price: true } : item, t)),
    })));
  };

  // "Update to today's prices" for the whole quote (Mason, 2026-10-14): every line, manual prices
  // included, takes today's tier price. A price change means the quote must be sent again.
  const applyTodaysPricesToAllLines = () => {
    if (!referenceDataReady) {
      toast('error', 'Products are still loading. Try again in a moment.');
      return;
    }
    // A new choice: send it again even where an earlier one was saved.
    savedLineIdsRef.current.forEach((saved) => { saved.todayApplied = false; });
    useTierUndoRef.current = new Map();
    const toToday = (secs: LocalSection[]) => secs.map((sec) => ({
      ...sec,
      items: sec.items.map((item) => (item.product_id
        ? recalcItem({ ...item, price_override: null, use_todays_price: true }, tier)
        : item)),
    }));
    setSections(toToday);
    // The message only: the same repricing of the lines on screen (it keeps every line, in order),
    // so line i before pairs with line i after; totals by the page's own rule.
    const after = toToday(sections);
    const beforeLines = sections.flatMap((sec) => sec.items);
    const changedCount = after.flatMap((sec) => sec.items)
      .filter((item, i) => Math.round(item.price_per_unit * 100) !== Math.round(beforeLines[i].price_per_unit * 100))
      .length;
    const message = todaysPricesMessage({ changedCount, beforeTotal: totals.totalPrice, afterTotal: quoteTotals(after).totalPrice, tier });
    toast(changedCount > 0 ? 'success' : 'info', `${message.title}. ${message.body}`);
  };

  const handleCustomerChangeRef = useLatestRef(handleCustomerChange);

  // Auto-set customer from URL query param (e.g., /quotes/new?customer_id=xxx)
  // The link's customer is read by id with the old list's filter (active customers only). One
  // that fails to load or is not found is reported and left unselected, never priced at a default.
  useEffect(() => {
    if (id) return;
    const presetCustomerId = new URLSearchParams(location.search).get('customer_id');
    if (!presetCustomerId) return;
    let cancelled = false;
    supabase
      .from('customers')
      .select(QUOTE_CUSTOMER_SELECT)
      .eq('id', presetCustomerId)
      .eq('is_active', true)
      .maybeSingle()
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) Sentry.captureException(error, { tags: { source: 'fetch', page: 'quote_builder', action: 'load_link_customer' } });
        // A customer the user already chose wins over the link, as before.
        if (customerIdRef.current) return;
        const cust = error ? null : (data as unknown as QuoteCustomer | null);
        if (!cust) {
          setCustomerLoadError('The customer from the link could not be loaded. Choose the customer before saving this quote.');
          return;
        }
        // Lines may already exist (the link read is separate from the product read), so the link
        // customer is applied exactly like a pick: reprice for its tier and clear foreign fields.
        if (!handleCustomerChangeRef.current(cust)) {
          setCustomerLoadError('The customer from the link was not applied while products were loading. Choose the customer before saving this quote.');
        }
      });
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, location.search]);

  const updateItem = (
    sectionKey: string,
    itemKey: string,
    updates: Partial<LocalItem>
  ) => {
    // A line priced before unit conversions load would convert at a factor of 1.
    if (!referenceDataReady) {
      toast('error', 'Products are still loading. Try again in a moment.');
      return;
    }
    setSections((prev) =>
      prev.map((sec) => {
        if (sec._key !== sectionKey) return sec;
        return {
          ...sec,
          items: sec.items.map((item) => {
            if (item._key !== itemKey) return item;
            const merged = { ...item, ...updates };
            // Acres a typed quantity filled (still unchecked) follow a corrected rate or unit, and go blank when they
            // cannot be figured; a rate typed after the quantity fills blank acres the same way. A job is planned on
            // them (Sol HIGH). Typed or checked acres stay (Mason, 2026-12-14).
            if (('actual_rate' in updates || 'rate_unit' in updates) && merged.calc_mode === 'units_direct'
              && (merged.acres == null || (merged.acres_prefill === 'from_qty' && !merged.acres_confirmed))) {
              const product = merged.product || products.find((p) => p.id === merged.product_id);
              merged.acres = product ? acresForUnits(merged.total_units_needed, merged, product, unitConversions) : null;
              if (merged.acres != null) Object.assign(merged, { acres_source: 'typed', acres_prefill: 'from_qty', acres_confirmed: undefined });
            }
            return recalcItem(merged, tier);
          }),
        };
      })
    );
  };

  // Typed or refigured acres: the section Acres box never refills these lines.
  const forgetSectionAcres = (itemKeys: string[]) => setSectionAcresFilled((prev) => {
    if (!itemKeys.some((key) => prev.has(key))) return prev;
    const next = new Map(prev);
    for (const key of itemKeys) next.delete(key);
    return next;
  });

  // A typed quantity fills blank acres as quantity ÷ rate; typed acres stay (Mason, 2026-12-14).
  const typeQuantity = (sectionKey: string, item: LocalItem, product: Product | undefined, value: string) => {
    const typed = value ? parseFloat(value) : null;
    // The box passes the whole text typed so far, so the quantity is rounded once from it, never from a rounded
    // number (Mason's QA, 2026-12-16). Acres follow the settled quantity (Luna, 2026-12-14).
    const units = typed != null && Number.isFinite(typed) ? exactRound2([typed]) : typed;
    // Blank acres, or acres this typing already filled: each keystroke refigures them (Luna round 2), and they go
    // blank with the quantity (Mason's QA, 2026-12-16). Typed or checked acres stay.
    const fillable = item.acres == null || (item.acres_prefill === 'from_qty' && !item.acres_confirmed);
    const acres = product && fillable ? acresForUnits(units, item, product, unitConversions) : null;
    if (acres != null) forgetSectionAcres([item._key]);
    updateItem(sectionKey, item._key, {
      total_units_needed: units,
      calc_mode: 'units_direct',
      rate_note: undefined,
      ...(acres != null ? { acres, acres_source: 'typed' as const, acres_prefill: 'from_qty' as const, acres_confirmed: undefined }
        : fillable ? { acres: null } : {}),
    });
  };

  // Refigure qty needs acres and a rate in a known unit; whole-item stock would refuse a fractional result.
  const canRefigureQty = (item: LocalItem, product: Product | undefined) => {
    const units = product ? unitsForAcres(item.acres, item, product, unitConversions) : null;
    return units != null && (!sellsWholeItems(product) || Number.isInteger(units));
  };

  // The acres each hand-typed line (or just one) would get from quantity ÷ rate; lines that cannot be figured are left out.
  const acresToRefigure = (sec: LocalSection, onlyItemKey?: string) => {
    const refigured = new Map<string, number>();
    for (const item of sec.items) {
      if (item.calc_mode !== 'units_direct' || (onlyItemKey && item._key !== onlyItemKey)) continue;
      const product = item.product || products.find((p) => p.id === item.product_id);
      const acres = product ? acresForUnits(item.total_units_needed, item, product, unitConversions) : null;
      if (acres != null) refigured.set(item._key, acres);
    }
    return refigured;
  };

  // Refigure acres from a hand-typed quantity and the rate (quantity ÷ rate), for one line or every
  // hand-typed line in a section; lines with no rate keep their acres (Mason, 2026-12-14).
  const refigureAcres = (sectionKey: string, onlyItemKey?: string) => {
    if (!referenceDataReady) {
      toast('error', 'Products are still loading. Try again in a moment.');
      return;
    }
    const sec = sections.find((s) => s._key === sectionKey);
    const refigured = sec ? acresToRefigure(sec, onlyItemKey) : new Map<string, number>();
    if (refigured.size === 0) return;
    forgetSectionAcres([...refigured.keys()]);
    setSections((prev) => prev.map((s) => (s._key !== sectionKey ? s : {
      ...s,
      items: s.items.map((item) => {
        // Acres change neither a hand-typed line's quantity, price nor $/acre, so nothing is repriced (Sol).
        // They come from the quantity bought, not the field, so Save still asks the rep to check them (Sol).
        const acres = refigured.get(item._key);
        return acres == null ? item
          : { ...item, acres, acres_source: 'typed' as const, acres_prefill: 'from_qty' as const, acres_confirmed: undefined };
      }),
    })));
  };

  const closeProductPicker = () => {
    if (productSearchOpen) {
      const { sectionKey, itemKey } = productSearchOpen;
      setSections((prev) =>
        prev.map((section) => {
          if (section._key !== sectionKey) return section;
          const targetItem = section.items.find((item) => item._key === itemKey);
          if (!targetItem || targetItem.product_id || hasUserEnteredItemValues(targetItem)) return section;

          return {
            ...section,
            // Survivors keep their positions: renumbering would change which sent price a draw uses (Codex, PR 7).
            items: section.items.filter((item) => item._key !== itemKey),
          };
        })
      );
    }
    setProductSearchOpen(null);
    setProductQuery('');
    setProductCategory('All');
    setKeepProductPickerOpen(false);
  };

  const assignProduct = (sectionKey: string, itemKey: string, product: Product) => {
    setSections((prev) =>
      prev.map((sec) => {
        if (sec._key !== sectionKey) return sec;
        return {
          ...sec,
          items: sec.items.map((item) => {
            if (item._key !== itemKey) return item;
            const assigned = assignQuoteProduct(item, product, tier);
            const switched = !!item.product_id && item.product_id !== product.id;
            const updated: LocalItem = {
              ...assigned,
              // A new product's acres are checked again: the old product's check does not carry over (Sol, #2713).
              acres_confirmed: undefined,
              acres_prefill: switched && (item.acres ?? 0) > 0
                ? (item.acres_prefill ?? 'product_changed') : item.acres_prefill,
              rate_note: switched ? rateSwitchNote(item, assigned, item.calc_mode === 'units_direct') : item.rate_note,
            };
            return recalcItem(updated, tier);
          }),
        };
      })
    );
  };

  const pickQuoteProduct = (product: Product) => {
    if (!productSearchOpen) return;
    const { sectionKey, itemKey } = productSearchOpen;
    const currentProductId = sections
      .find((sec) => sec._key === sectionKey)?.items
      .find((item) => item._key === itemKey)?.product_id;
    if (currentProductId !== product.id) {
      if (currentProductId) {
        savedLineIdsRef.current.delete(itemKey);
        switchedLineKeysRef.current.add(itemKey);
      }
      assignProduct(sectionKey, itemKey, product);
    }

    if (keepProductPickerOpen) {
      const nextItemKey = addItem(sectionKey);
      setProductSearchOpen({ sectionKey, itemKey: nextItemKey });
      setProductQuery('');
      return;
    }
    closeProductPicker();
  };

  const addSection = () => {
    if (passLockReason) return;
    setSections((prev) => appendSection(prev, makeEmptySection(prev.length + 1)));
  };

  // A job scheduled from a saved section and not cancelled freezes its place, field, date and lines.
  const hasLiveJob = (sec: LocalSection) => Boolean(sec.id && sectionJobs[sec.id] && sectionJobs[sec.id].status !== 'cancelled');

  // E2 Duplicate (PR 7): a clean copy at Just quoting, appended last and priced like newly picked
  // lines (today's tier price and cost). Nothing reaches the server until Save.
  const duplicateSection = (key: string) => {
    if (!referenceDataReady) {
      toast('error', 'Products are still loading. Try again in a moment.');
      return;
    }
    const source = sections.find((sec) => sec._key === key);
    if (passLockReason || !source) return;
    // Products turned off since the quote was built are left out: the server refuses to save them.
    const catalog = new Map(products.map((prod) => [prod.id, prod]));
    const kept = { ...source, items: source.items.filter((item) => !item.product_id || catalog.has(item.product_id)) };
    // Lines, not products: two lines of one turned-off product are two left out.
    const leftOut = source.items.length - kept.items.length;
    const copied = copySection<LocalItem, LocalSection>(kept, nextKey);
    // Priced like a newly picked line: today's catalog product, and its own price unit (a kept
    // "/ Qt" label on a per-gallon catalog price would print the wrong unit, Sol).
    const copy: LocalSection = { ...copied, items: copied.items.map((item) => {
      const product = (item.product_id && catalog.get(item.product_id)) || item.product;
      return recalcItem({ ...item, price_unit: product?.inventory_unit || null, product }, tier);
    }) };
    // A needed-by date the Timing pick filled still follows the copy's timing.
    const autoFilled = autoFilledNeededBy.current.get(key);
    if (autoFilled && autoFilled === source.needed_by_date) autoFilledNeededBy.current.set(copy._key, autoFilled);
    focusSectionRef.current = { key: copy._key, target: 'name' };
    setSections((prev) => appendSection(prev, copy));
    // The copy keeps the source's product lines in order, so line i pairs with line i.
    const sourceLines = kept.items.filter((item) => !!item.product_id);
    const changed = copy.items
      .filter((item, i) => quantityTimesDollarsCents(1, item.price_per_unit) !== quantityTimesDollarsCents(1, sourceLines[i].price_per_unit))
      .length;
    // With every product left out the copy is empty; Save refuses an empty section, so the rep adds one.
    const message = copyMessage(copy.section_name, copy.items.length, changed, leftOut);
    toast(message.tone, message.text);
  };

  const moveSectionBy = (key: string, direction: 'up' | 'down') => {
    const sec = sections.find((s) => s._key === key);
    if (passLockReason || !sec || moveBlockedReason(sections, key, direction, hasLiveJob, priceLocked)) return;
    setSections((prev) => (moveBlockedReason(prev, key, direction, hasLiveJob, priceLocked) ? prev : moveSection(prev, key, direction)));
    // Follow the moved section so the rep (and keyboard focus) keeps their place.
    focusSectionRef.current = { key, target: 'card' };
    toast('success', `Moved ${sec.section_name || 'the section'} ${direction}`);
  };

  // E1 "Fill blank lines" (PR 7): the section box's acres on product lines with blank or 0 acres.
  const fillSectionAcres = (key: string) => {
    if (!referenceDataReady) {
      toast('error', 'Products are still loading. Try again in a moment.');
      return;
    }
    const acres = parseSectionAcres(sectionAcresInput[key] ?? '');
    const sec = sections.find((s) => s._key === key);
    if (passLockReason || !sec || hasLiveJob(sec)) return;
    if (acres == null) {
      toast('info', 'Type acres above 0.');
      return;
    }
    // The hint and the action read the same lines through the same rule (fillKind).
    const boxFilled = sectionAcresFilled;
    const preview = fillPreview(sec.items, boxFilled);
    const { changed } = fillBlankAcres(sec.items, acres, boxFilled);
    setSectionAcresFilled((prev) => {
      const next = new Map(prev);
      changed.forEach((itemKey) => next.set(itemKey, acres));
      return next;
    });
    setSections((prev) => prev.map((s) => {
      if (s._key !== key) return s;
      const filled = fillBlankAcres(s.items, acres, boxFilled);
      const repriced = new Set(filled.changed);
      return { ...s, items: filled.items.map((item) => (repriced.has(item._key) ? recalcItem(item, tier) : item)) };
    }));
    setSectionAcresInput((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    toast(changed.length > 0 ? 'success' : 'info', fillResult(preview.blank, preview.refill));
    // The cleared box disables Fill; keep keyboard focus in the box.
    document.getElementById(`section-acres-${key}`)?.focus();
  };

  const removeSection = (key: string) => {
    // Survivors keep their positions: on a sent quote two passes may share one, and renumbering
    // them would change which sent price a draw that names no line uses (Codex, PR 7).
    setSections((prev) => prev.filter((s) => s._key !== key));
  };

  // B3 (PR 1): the section locks Duplicate and Move use, then any job, cancelled too: save_quote refuses dropping its
  // section (SECTION_HAS_JOB). #3662: then a booked product the other sections no longer cover (BOOKING_OVERDRAWN).
  // Until the booking balance loads (or if it fails), Save's own refusal is the backstop.
  const removeSectionLines = (sec: LocalSection) => sec.items.map((item) => ({ product_id: item.product_id || null, units: item.total_units_needed }));
  const removeSectionBlockedReason = (sec: LocalSection) => {
    const job = sec.id ? sectionJobs[sec.id] : undefined;
    if (passLockReason) return passLockReason;
    if (job) return `Job ${job.job_number} was scheduled from this section, so it stays on this quote.`;
    if (!isEditing || !(currentStatus === 'sent' || currentStatus === 'revised') || !drawnProducts) return null;
    return sectionDrawnBlockReason({
      section: removeSectionLines(sec),
      others: sections.filter((other) => other._key !== sec._key).flatMap(removeSectionLines),
      // A product deactivated since is missing from the active catalog; the section's own line still carries its unit.
      drawn: drawnProducts.map((d) => (d.unit ? d : { ...d, unit: sec.items.find((item) => item.product_id === d.product_id)?.product?.inventory_unit ?? null })),
    });
  };
  // A new, untouched section goes at once; the menu shows "Remove section…" exactly when an allowed removal asks.
  const removeSectionAsks = (sec: LocalSection) => sectionNeedsRemoveConfirm({
    saved: !!sec.id,
    name: sec.section_name,
    anyLineNeedsConfirm: sec.items.some((item) => lineNeedsRemoveConfirm({ product_id: item.product_id || null, units_needed: item.total_units_needed, edited: hasUserEnteredItemValues(item) })),
    notes: [sec.section_notes, sec.section_header_notes],
    fieldId: sec.field_id,
    neededBy: sec.needed_by_date,
    timing: sec.timing ?? null,
    confidence: sec.confidence ?? null,
  });
  const requestRemoveSection = (sec: LocalSection) => {
    if (removeSectionBlockedReason(sec)) return;
    if (removeSectionAsks(sec)) setRemoveSectionTarget(sec._key);
    else removeSectionKeepFocus(sec._key);
  };
  // The menu button that removed it goes with the section: keep keyboard focus on a neighbour (Luna, PR 1).
  const removeSectionKeepFocus = (key: string) => {
    const at = sections.findIndex((sec) => sec._key === key);
    const neighbour = sections[at + 1] ?? sections[at - 1];
    removeSection(key);
    if (neighbour) requestAnimationFrame(() => document.getElementById(`quote-section-${neighbour._key}`)?.focus());
  };

  const updateSectionName = (key: string, name: string) => {
    setSections((prev) =>
      prev.map((s) => (s._key === key ? { ...s, section_name: name } : s))
    );
  };

  const setSectionTiming = (key: string, timing: BookingTiming | null) => {
    // Read before the updater so a replayed updater sees the same values (it must stay pure).
    const priorAutoFilled = autoFilledNeededBy.current.get(key);
    const filled = timing && timingWindows ? timingWindowStart(timingWindows, timing, todayInBusinessTz()) : null;
    setSections((prev) => prev.map((s) => {
      if (s._key !== key) return s;
      // A live job's section keeps its needed-by date (save_quote refuses SECTION_HAS_JOB_LOCKED).
      const jobLocked = Boolean(s.id && sectionJobs[s.id] && sectionJobs[s.id].status !== 'cancelled');
      if (jobLocked || !filled) return { ...s, timing };
      // Only a date this screen's Timing pick filled follows the new timing; any other date (typed, or saved earlier) stays.
      const autoFilled = Boolean(s.needed_by_date && priorAutoFilled === s.needed_by_date);
      if (s.needed_by_date && !autoFilled) return { ...s, timing };
      autoFilledNeededBy.current.set(key, filled);
      return { ...s, timing, needed_by_date: filled };
    }));
  };

  // A new level clears the section's "set at switch-on" tag on save (the server does it); Mark reviewed
  // clears it while keeping the level.
  const setSectionConfidence = (key: string, value: BookingConfidence | null) => {
    setSections((prev) => prev.map((s) => (s._key === key ? { ...s, confidence: value } : s)));
  };
  const markSectionConfidenceReviewed = (key: string) => {
    setSections((prev) => prev.map((s) => (s._key === key ? { ...s, confidence_reviewed: true } : s)));
  };

  const updateSectionField = (key: string, field: keyof LocalSection, value: string | null) => {
    setSections((prev) =>
      prev.map((s) => (s._key === key ? { ...s, [field]: value } : s))
    );
  };

  // Returns false to refuse the pick (the picker keeps its label): a field's acres reprice the
  // section's lines, which must wait for products and unit conversions (CodeRabbit, #1017).
  const handleSectionFieldChange = (sectionKey: string, field: FieldOption | null): boolean => {
    if (field && repriceBlocked) {
      toast('error', 'Products are still loading. Try again in a moment.');
      return false;
    }
    const currentFieldId = sections.find((sec) => sec._key === sectionKey)?.field_id;
    if (currentFieldId && !fields[currentFieldId] && fieldIdsFailedRef.current.has(currentFieldId)) {
      toast('error', "This section's field could not be loaded. Refresh the page before changing it.");
      return false;
    }
    if (currentFieldId && !fields[currentFieldId] && !fieldIdsSettledRef.current.has(currentFieldId)) {
      toast('error', "This section's field is still loading. Try again in a moment.");
      return false;
    }
    if (field) setFields((known) => ({ ...known, [field.id]: field }));
    const effectiveAcres = field ? billableAcres(field.override_acres, field.measured_acres, field.total_acres) : null;
    // Saved lines keep acres whose source is unknown, so the user is told to check them (Luna, #1049).
    const currentSection = sections.find((sec) => sec._key === sectionKey);
    if (currentFieldId && currentFieldId !== field?.id && currentSection?.items.some((item) => !!item.acres && item.acres_source === undefined)) {
      toast('warning', "This section's saved lines keep their acres. Check them against the new field.");
    }

    setSections((prev) =>
      prev.map((section) => {
        if (section._key !== sectionKey) return section;
        // Picking the same field again changes nothing (Sol, #2713).
        if ((field?.id ?? null) === (section.field_id ?? null)) return section;
        // A new, replaced or cleared field never changes acres already on a line; those lines are
        // flagged for the rep to check, and only lines with no acres take the new field's (Mason,
        // 2026-11-27, #2713).
        const cleared = clearSectionField(section);
        const withField = { ...cleared, field_id: field?.id ?? null };
        if (effectiveAcres == null) return withField;
        return {
          ...withField,
          items: withField.items.map((item) => {
            if ((item.acres ?? 0) !== 0) return item;
            return recalcItem({
              ...item,
              acres: effectiveAcres,
              acres_source: 'field',
              // Filled without the rep typing, so it is checked before saving like a new line's (Sol, #2445).
              acres_prefill: 'field',
              acres_confirmed: undefined,
              calc_mode: item.calc_mode === 'units_direct' ? 'units_direct' : 'rate_acres',
            }, tier);
          }),
        };
      })
    );
    return true;
  };

  function addItem(sectionKey: string): string {
    if (productsLoadFailed) {
      toast('error', 'Products failed to load. Refresh the page before adding products.');
      return '';
    }
    if (!referenceDataReady) {
      toast('error', 'Products are still loading. Try again in a moment.');
      return '';
    }
    const newItem = makeEmptyItem();
    setSections((prev) =>
      prev.map((sec) => {
        if (sec._key !== sectionKey) return sec;
        // After the highest position: removals leave gaps, so the count could repeat a kept line's.
        newItem.sort_order = sec.items.reduce((max, item) => Math.max(max, item.sort_order), 0) + 1;
        return { ...sec, items: [...sec.items, { ...newItem, ...prefilledAcres(sec) }] };
      })
    );
    return newItem._key;
  }

  // A new line starts with the acres of the line above it in its section, or else its section's
  // field's acres, so the rep need not retype them; the box stays editable. Only a new line is
  // filled: existing lines and anything typed are never changed here.
  function prefilledAcres(sec: LocalSection): Pick<LocalItem, 'acres' | 'acres_source' | 'acres_prefill'> | null {
    const above = sec.items[sec.items.length - 1];
    const field = sec.field_id ? fields[sec.field_id] : undefined;
    const fieldAcres = field ? billableAcres(field.override_acres, field.measured_acres, field.total_acres) : null;
    const fromField = { acres: fieldAcres, acres_source: 'field', acres_prefill: 'field' } as const;
    if (above?.acres != null && above.acres > 0) {
      // A saved line's acres have no known source: they may predate a field change (Taha, #2445) or
      // be a partial-field treatment (Sol, #2445), so neither they nor the field's are guessed and
      // the new line starts empty, as before.
      if (above.acres_source === undefined) return null;
      // A copy keeps the source of the acres it copied.
      return { acres: above.acres, acres_source: above.acres_source, acres_prefill: 'line_above' };
    }
    // Acres typed as 0 on the line above mean "none here": the new line starts empty (Luna, #2445).
    if (above?.acres != null) return null;
    if (fieldAcres != null && fieldAcres > 0) return fromField;
    return null;
  }

  const removeItem = (sectionKey: string, itemKey: string) => {
    setSections((prev) =>
      prev.map((sec) => {
        if (sec._key !== sectionKey) return sec;
        // Survivors keep their positions (see removeSection).
        return { ...sec, items: sec.items.filter((i) => i._key !== itemKey) };
      })
    );
  };

  // Decision 4: a line with a product, a quantity or any other entered value asks first; an untouched line goes at once.
  const requestRemoveItem = (sectionKey: string, item: LocalItem) => {
    if (lineNeedsRemoveConfirm({ product_id: item.product_id || null, units_needed: item.total_units_needed, edited: hasUserEnteredItemValues(item) })) {
      setRemoveLineTarget({ sectionKey, itemKey: item._key });
    } else {
      removeItem(sectionKey, item._key);
    }
  };

  // "Edit note" from a line's menu: focus the note once the menu has closed and handed focus back.
  useEffect(() => {
    if (!editingLineNote) return;
    const frame = requestAnimationFrame(() => document.getElementById(`line-note-${editingLineNote}`)?.focus());
    return () => cancelAnimationFrame(frame);
  }, [editingLineNote]);

  const toggleSectionCollapse = (key: string) => {
    setCollapsedSections((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const totals = useMemo(() => quoteTotals(sections), [sections]);

  // KI-82: after a save, show an admin the cost the database recorded for each saved line. A new
  // line, or one switched to another product, is stamped at today's cost, which may have moved since
  // this page loaded. Display only: the saved prices, costs and totals are already right.
  const refreshSavedLineCosts = async (sessionChanged: () => boolean) => {
    const saved = savedLineIdsRef.current;
    let costs: Awaited<ReturnType<typeof fetchAdminCostFields>>;
    try {
      costs = await fetchAdminCostFields('quote_items', [...saved.values()].map((line) => line.id));
    } catch (err) {
      Sentry.captureException(err instanceof Error ? err : new Error(String(err)), { tags: { source: 'fetch', action: 'refresh_saved_line_costs' } });
      toast('warning', 'The quote was saved, but its cost figures could not be refreshed. Reload the quote to see them.');
      return;
    }
    // The operator moved to another quote while this read was in flight: leave that one alone.
    if (sessionChanged()) return;
    const recordedCost = (key: string) => {
      const line = saved.get(key);
      const cost = line ? costs.get(line.id)?.current_cost : undefined;
      return line && typeof cost === 'number' ? { line, cost } : null;
    };
    const differs = (item: LocalItem) => {
      const recorded = recordedCost(item._key);
      return recorded != null && !samePrice(recorded.cost, item.current_cost);
    };
    const stale = sections.flatMap((sec) => sec.items).filter(differs);
    if (stale.length === 0) return;
    // Such a line was stamped at today's cost, so the product's cost has moved since this page
    // loaded: re-read it too, or the line would show a stale "today" cost beside the recorded one.
    let productCosts: Awaited<ReturnType<typeof fetchAdminCostFields>> = new Map();
    try {
      productCosts = await fetchAdminCostFields('products', stale.map((item) => item.product_id));
    } catch (err) {
      Sentry.captureException(err instanceof Error ? err : new Error(String(err)), { tags: { source: 'fetch', action: 'refresh_saved_line_product_costs' } });
    }
    if (sessionChanged()) return;
    const todayCost = (productId: string) => {
      const cost = productCosts.get(productId)?.current_cost;
      return typeof cost === 'number' ? cost : null;
    };
    setProducts((prev) => prev.map((product) => {
      const cost = todayCost(product.id);
      return cost != null ? { ...product, current_cost: cost } : product;
    }));
    skipNextDirtyRef.current = true;
    setSections((prev) => prev.map((sec) => ({
      ...sec,
      items: sec.items.map((item) => {
        const recorded = recordedCost(item._key);
        if (!recorded || !differs(item)) return item;
        const cost = todayCost(item.product_id);
        // A line carries its own copy of the product, which shows its "today" cost.
        const product = item.product && cost != null ? { ...item.product, current_cost: cost } : item.product;
        return recalcItem({
          ...item,
          product,
          quoted_cost: { rowId: recorded.line.id, productId: recorded.line.productId, cost: recorded.cost },
        }, tier);
      }),
    })));
  };

  // Auto-filled acres set the quantity, the price and a job's treated acres, so the rep checks
  // them once before a save or a PDF (Mason, #2445: auto-fill, then confirm).
  const confirmAutoAcres = async (): Promise<boolean> => {
    const lines = uncheckedAcresLines(sections);
    if (lines.length === 0) return true;
    if (acresCheckRef.current) return false; // one question at a time; a second action waits for a new click (Luna, #2445)
    const ok = await new Promise<boolean>((answer) => setAcresCheck({ lines, answer }));
    setAcresCheck(null);
    return ok;
  };
  const confirmManualPrices = async (): Promise<boolean> => {
    // Every price set by hand is listed, even one that matches the tier price on screen: that price was read when
    // the quote opened and may be out of date, and the save keeps a manual price as it is (Luna, KI-193).
    const lines = sections.flatMap((sec) => sec.items).flatMap((item) => {
      const prod = item.product || products.find((p) => p.id === item.product_id);
      if (!prod || item.price_override == null) return [];
      return [`${prod.product_name}: ${formatUSD(item.price_override)} (tier ${tier} price ${isTierPriceMissing(prod, tier) ? 'not set' : formatUSD(getQuoteTierPrice(prod, tier))})`];
    });
    if (lines.length === 0) return true;
    if (manualPriceCheckRef.current) return false;
    const ok = await new Promise<boolean>((answer) => setManualPriceCheck({ lines, answer }));
    setManualPriceCheck(null);
    return ok;
  };
  // A successful save marks the acres the rep checked, and only those (same line, same acres), as
  // checked: the highlight goes. A line added or changed meanwhile is still asked about (Luna, #2713).
  const acceptAutoAcres = (checked: Map<string, number | null>) => setSections((prev) => prev.map((sec) => ({
    ...sec,
    items: sec.items.map((i) => (i.acres_prefill && checked.has(i._key) && checked.get(i._key) === i.acres
      ? { ...i, acres_confirmed: true } : i)),
  })));

  // The problem list the last refused Save opened. Recomputed as the rep types; it closes once clear.
  const [saveProblemsFor, setSaveProblemsFor] = useState<string | null>(null);
  const saveProblemsScope = `${id ?? ''}|${quoteId ?? ''}`;
  const saveProblemsNow = () => findQuoteSaveProblems({
    customerId,
    customerLoadError,
    commissionSplits: commissionSplit.splits,
    sections,
    productName: (item) => (item.product || products.find((p) => p.id === item.product_id))?.product_name,
    // A typed-then-cleared quantity leaves the mode switched with nothing in it: that alone is not typed work (Sol).
    hasTypedValues: (item) => hasUserEnteredItemValues({ ...item, calc_mode: 'rate_acres' }),
  });
  const saveProblems = saveProblemsFor === saveProblemsScope ? saveProblemsNow() : [];
  if (saveProblemsFor !== null && saveProblems.length === 0) setSaveProblemsFor(null);

  const jumpTargetRef = useRef<SaveProblemTarget | null>(null);
  const [jumpCount, setJumpCount] = useState(0);
  const goToProblem = (target: SaveProblemTarget) => {
    jumpTargetRef.current = target;
    // Save can be pressed inside a pop-up: close it, or the list and the box stay hidden behind it.
    setShowPreviewModal(false);
    setPreviewPdfBlob(null);
    setConfirmConvertOpen(false);
    setConfirmBookAsOrderOpen(false);
    setDuplicateOrderConfirmOpen(false);
    if (target.kind === 'section' || target.kind === 'line') {
      setActiveTab('products');
      setCollapsedSections((prev) => {
        const next = new Set(prev);
        next.delete(target.sectionKey);
        return next;
      });
    }
    setJumpCount((n) => n + 1);
  };

  // `auto` (PR 6): the auto-save. Same request and checks, but it never asks, jumps or toasts; a
  // refusal just returns null (the caller pauses auto-save). A committed save's reprice warning still shows.
  // beforeSend also checks that the saved quantities and totals match the screen before freezing a version.
  const saveQuote = async (newStatus?: QuoteStatus, auto = false, { beforeSend = false }: { beforeSend?: boolean } = {}): Promise<string | null> => {
    // One save at a time on the one retry key and row version.
    if (!auto && id && autoSaveInFlightRef.current.has(id)) {
      toast('warning', AUTO_SAVE_BUSY);
      return null;
    }
    const say: typeof toast = auto ? () => {} : toast;
    // Fail closed when the loaded quote is not the quote the URL names. The
    // skeleton normally hides the form for the whole transition, but a load that
    // ERRORS clears `loading` while deliberately keeping the previous quote's
    // edits on screen — leaving a live Save button over the record the operator
    // navigated away from. `p_quote_id` below is this same `quoteId`, so
    // refusing before any RPC also means no idempotency key is ever minted
    // against the wrong quote.
    // A first load that failed leaves `quoteId` equal to the URL's id over an empty
    // form; saving that would replace the real quote's lines (To-Do 10.5).
    if (isEditing && (quoteId !== id || installedQuoteId !== id)) {
      say('error', 'This quote has not finished loading. Refresh the page before saving so your changes go to the right quote.');
      return null;
    }
    if (draftEditLocked) {
      say('error', DRAFT_EDIT_PERMISSION_MESSAGE);
      return null;
    }
    // Never save a quote whose customer, section fields or product list did not load.
    if (customerId && !selectedCustomer) {
      say('error', customerLoadError ?? 'The selected customer could not be loaded. Choose the customer again before saving.');
      return null;
    }
    if (unresolvedFieldIds.length > 0) {
      say('error', fieldLoadError ?? 'The fields on this quote are still loading. Try again in a moment.');
      return null;
    }
    if (productsLoadFailed) {
      say('error', 'Products failed to load. Refresh the page before saving this quote.');
      return null;
    }
    if (!referenceDataReady) {
      say('error', 'Products are still loading. Try again in a moment.');
      return null;
    }
    if (!quoteNumber) {
      if (quoteNumberLoading) {
        say('error', 'The quote number is still loading. Please wait a moment and try again.');
      } else {
        say('error', `A quote number could not be confirmed. ${isEditing ? 'Please refresh and try again.' : 'Use Retry quote number to try again.'}`);
      }
      return null;
    }
    if (!profile) return null;
    // Every plain form problem at once (PR 5, E4), before any confirmation question.
    const problems = saveProblemsNow();
    if (problems.length > 0) {
      if (auto) return null;
      setSaveProblemsFor(saveProblemsScope);
      say('error', notSavedMessage(problems.length));
      goToProblem(problems[0].target);
      return null;
    }
    // Only a missing customer makes this null, and that is listed above; this narrows the type.
    if (!selectedCustomer) return null;
    if (!auto) setSaveProblemsFor(null);
    const checkedAcres = uncheckedAcres(sections);
    // The acres check is a question, so only a pressed Save asks it.
    if (auto ? checkedAcres.size > 0 : !(await confirmAutoAcres())) return null;

    if (priceLocked) {
      const unconfirmed = sections.flatMap((sec) => sec.items).find((item) => {
        const raise = item.product_id ? priceRaise(savedLineIdsRef.current.get(item._key), item) : null;
        return raise && item.grower_confirmed_cents !== raise.toCents;
      });
      if (unconfirmed) {
        say('error', 'A booked price went up. Tick "Grower agreed" under that price once the grower has agreed, then save.');
        return null;
      }
    }

    // KI-105: a tier other than the customer's assigned one needs "Use Tier N" or the tick. The assigned
    // tier is re-read here, since an admin may have changed it while this quote was open (Sol).
    // Screen-only BY DECISION (Mason, 2026-11-05, DECISION_LOG): anyone may quote at any tier, so
    // save_quote does not check the tick, and an admin change landing after this read is not caught.
    // The operator may open another quote during the read; this save then belongs to neither (Codex, #1605).
    const routeAtTierRead = routeQuoteIdRef.current;
    const loadAtTierRead = quoteLoadSerialRef.current;
    const currentAssignedTier = await readAssignedTier(customerId).catch((err: unknown) => {
      Sentry.captureException(err, { tags: { action: 'quote_tier_check' } });
      return null;
    });
    if (routeQuoteIdRef.current !== routeAtTierRead || quoteLoadSerialRef.current !== loadAtTierRead) return null;
    // The tier, customer or tick changed during the read: this save would send the old ones (Luna, #1605).
    if (tierInputsRef.current !== `${customerId}|${tier}|${tierChoice}`) {
      if (auto) autoSaveOutcomeRef.current = 'deferred';
      say('error', 'The price tier or customer changed while saving. Save again.');
      return null;
    }
    if (currentAssignedTier === null) {
      say('error', "The customer's price tier could not be checked. Try again in a moment.");
      return null;
    }
    if (currentAssignedTier !== selectedCustomer.assigned_tier) {
      // Only if the operator has not picked another customer while the read ran (Luna, #1605).
      setCustomerRow((row) => (row?.id === customerId ? { ...row, assigned_tier: currentAssignedTier } : row));
    }
    if (tier !== currentAssignedTier && tierChoice !== tierChoiceKey(id, customerId, tier, currentAssignedTier)) {
      say('error', customerView
        ? 'Turn off Customer View and confirm the price tier before saving.'
        : `This customer is assigned Tier ${currentAssignedTier}. Use Tier ${currentAssignedTier}, or tick "Quote at Tier ${tier} anyway", before saving.`);
      return null;
    }

    if (auto) {
      // Read last, so a job made from this draft by anyone (reps and admins see every job) stops it:
      // its save would re-sync that job's stock, and auto-save never touches holds or orders.
      const jobs = await supabase.from('jobs').select('id', { count: 'exact', head: true })
        .eq('quote_id', id as string).neq('status', 'cancelled').is('deleted_at', null);
      if (routeQuoteIdRef.current !== routeAtTierRead || quoteLoadSerialRef.current !== loadAtTierRead) return null;
      if (!jobs.error && jobs.count !== 0) autoSaveOutcomeRef.current = 'job';
      if (jobs.error || jobs.count !== 0) return null;
      // Nothing typed or opened since the tick, so the request is the form on screen (Astra).
      if (!autoSaveStillDueRef.current(editSnapshot)) {
        autoSaveOutcomeRef.current = 'deferred';
        return null;
      }
    }

    // Minted before the payload so the frozen clock can be bound to it. `getKey`
    // returns the SAME key until it is retired, so this is a read, not a new attempt.
    const idemKey = getSaveQuoteIdempotencyKey();
    const previousAttempt = saveQuoteAttemptClockRef.current.get(saveQuoteIntentScope);
    let saveAttemptAtMs: number;
    if (previousAttempt && previousAttempt.key === idemKey) {
      saveAttemptAtMs = previousAttempt.atMs;
    } else {
      // eslint-disable-next-line react-hooks/purity -- runs inside the async saveQuote handler, not during render
      saveAttemptAtMs = Date.now();
      saveQuoteAttemptClockRef.current.set(saveQuoteIntentScope, { key: idemKey, atMs: saveAttemptAtMs });
    }

    const repSent = pick;
    const quotePayload = {
      quote_number: quoteNumber,
      customer_id: customerId,
      created_by: profile.id,
      tier,
      status: newStatus || status,
      ...buildCommissionSplitPatch({
        isUpdate: Boolean(quoteId && isEditing),
        touched: commissionSplitTouchedRef.current,
        key: 'commission_split',
        value: { splits: commissionSplit.splits },
        loaded: loadedCommissionSplitRef.current,
      }),
      ...buildRowVersionPatch(Boolean(quoteId && isEditing), quoteRowVersionRef.current),
      total_price: totals.totalPrice,
      total_cost: totals.totalCost,
      total_profit: totals.totalProfit,
      total_margin_pct: totals.totalMarginPct,
      chosen_expiry_date: chosenExpiryDate,
      // A draft shows the expiry a send would set; a send sets the real one.
      expires_at: chosenExpiryDate ?? seasonEnd,
      header_notes: headerNotes || null,
      footer_notes: footerNotes || null,
      is_planned: isPlanned,
      // The server keeps each section's id (and the jobs scheduled from it) only when told the screen sends them.
      section_ids_v1: true,
      // Only a changed box is sent; left alone, the server's default (new quote) or the saved rep stands.
      // A pick back to the saved rep is no change, so a retry after a lost reply sends the same payload (Sol r2 MED).
      ...(repSent && (!quoteId || pickId !== savedRepId) ? { salesman_id: pickId } : {}),
      ...(newStatus === 'sent' ? { sent_at: new Date(saveAttemptAtMs).toISOString() } : {}),
    };

    // A saved id is sent only while the line still holds the product it was saved
    // with. A line switched to another product is no longer named as its old line;
    // the server prices it like any unnamed line.
    const savedLineIdFor = (item: LocalItem): string | null => {
      const saved = savedLineIdsRef.current.get(item._key);
      return saved && saved.productId === item.product_id ? saved.id : null;
    };
    // A "use today's price" choice is sent until a save stores it, then the stored price holds.
    const wantsTodaysPrice = (item: LocalItem): boolean => item.use_todays_price === true
      && !savedLineIdsRef.current.get(item._key)?.todayApplied;
    const sentLineProducts = new Map<string, { productId: string; price: number; todayChosen: boolean; units: number | null; total: number | null }>();
    let repricedLines = 0;
    switchedLineKeysRef.current.clear();

    // Build sections JSON for the atomic RPC
    const sectionsPayload = sections.map((sec) => ({
      // A section id names a section of THIS saved quote; a new quote has none to name.
      id: quoteId ? sec.id ?? null : null,
      client_key: sec._key,
      section_name: sec.section_name,
      sort_order: sec.sort_order,
      section_notes: sec.section_notes || null,
      section_header_notes: sec.section_header_notes || null,
      needed_by_date: sec.needed_by_date || null,
      field_id: sec.field_id || null,
      timing: sec.timing ?? null,
      confidence: sec.confidence ?? null,
      ...(sec.confidence_reviewed ? { confidence_reviewed: true } : {}),
      items: sec.items
        .filter((item) => item.product_id)
        .map((item) => {
          sentLineProducts.set(item._key, {
            productId: item.product_id,
            price: item.price_per_unit,
            todayChosen: item.use_todays_price === true,
            units: item.total_units_needed ?? null,
            total: item.total_price ?? null,
          });
          return {
            id: savedLineIdFor(item),
            client_key: item._key,
            product_id: item.product_id,
            sort_order: item.sort_order,
            notes: item.notes || null,
            price_per_unit: item.price_per_unit,
            price_override: item.price_override ?? null,
            // On a sent quote the server keeps the line's saved price unless this asks for today's.
            use_todays_price: wantsTodaysPrice(item),
            ...(item.grower_confirmed_cents === Math.round(item.price_per_unit * 100) ? { grower_confirmed: true } : {}),
            current_cost: item.current_cost,
            suggested_rate: item.suggested_rate,
            actual_rate: finiteQuoteRate(item.actual_rate),
            rate_unit: item.rate_unit,
            oz_per_acre: item.oz_per_acre,
            price_per_acre: item.price_per_acre,
            acres: item.acres,
            total_units_needed: item.total_units_needed,
            unit_size: item.unit_size,
            profit: item.profit,
            total_price: item.total_price,
            net_margin: item.net_margin,
            calc_mode: item.calc_mode || 'rate_acres',
            price_unit: item.price_unit || null,
          };
        }),
    }));

    // What this request sends, so its reply marks as saved only what it carried: an edit typed while an
    // auto-save runs (the form stays open) keeps its own flags for the next save (PR 6).
    const commissionTouchAtSend = commissionTouchSerialRef.current;
    const commissionTouchedAtSend = commissionSplitTouchedRef.current;
    const acresFilledAtSend = sectionAcresFilled;
    const tierUndoAtSend = useTierUndoRef.current;
    const levelSent = (sec: LocalSection) => JSON.stringify([sec.confidence ?? null, sec.confidence_reviewed === true]);
    const levelsAtSend = new Map(sections.map((sec) => [sec._key, { key: levelSent(sec), confidence: sec.confidence ?? null }]));
    try {
      // Which record, and which editing session of it, this request belongs to —
      // captured BEFORE it is sent. The entry check at the top of this function
      // cannot stand in for either: that ran before the request existed, and
      // everything installed below is written AFTER the reply lands.
      // `runWithBelowCostApproval` can also park this await on an operator
      // decision, which widens the window from a round trip to however long that
      // dialog stays open.
      //
      // Two operands, and each is load-bearing on its own.
      //
      // The route id is NOT unique over time. Leaving quote A for B and returning
      // to A restores it, so a route-only check would accept this reply into a
      // DIFFERENT editing session of the same quote: the callers would clear the
      // dirty flag over edits made after the return, which were never part of this
      // request, and report them saved. The load serial is what separates those
      // sessions, because returning to A re-runs `fetchQuote` and mints a new one.
      //
      // The serial alone is not enough either, for the reason documented at its
      // declaration: `fetchQuote` is also called from stale closures, and such a
      // call mints the NEWEST serial for a record the operator has already left.
      const routeAtSend = routeQuoteIdRef.current;
      const loadAtSend = quoteLoadSerialRef.current;
      const editingSessionChanged = () =>
        routeQuoteIdRef.current !== routeAtSend || quoteLoadSerialRef.current !== loadAtSend;
      const quoteNumberAtSend = quoteNumber;
      // The record this request actually targets — component state, not the route.
      // Null on a create, which has no record to reopen.
      const quoteIdAtSend = (quoteId && isEditing) ? quoteId : null;
      // From here the request may reach the database, so the form it carries is what an edit is checked against.
      if (auto) autoSaveInFlightEditRef.current = editSnapshot;
      // An auto-save never asks for a below-cost approval: it sends the first attempt only, and a
      // refusal just stops it (Save draft asks).
      const runSave: typeof runWithBelowCostApproval = auto
        ? async (attempt) => attempt(null, null)
        : runWithBelowCostApproval;
      const { data, error } = await runSave((reason) => {
        // `reason` is non-null ONLY on the post-approval retry, so this never
        // touches the first send.
        //
        // The below-cost dialog parks that first send on an operator decision,
        // and it is a GLOBAL dialog that names the product and nothing else —
        // never which quote is being approved. If the operator moved to another
        // quote (or reloaded this one) while it was open, the approval they just
        // gave was given while looking at a different record, so it may not be
        // spent on this one. Refuse the retry rather than send it.
        //
        // Refusing HERE, before the request exists, is what makes this safe to
        // report plainly: the first attempt was rejected by PostgreSQL, which
        // rolls back, and the retry is never sent — so unlike the lost-reply
        // case below, the outcome is known and the message may say so.
        if (reason !== null && editingSessionChanged()) {
          say('error', `Quote ${quoteNumberAtSend || 'you were editing'} was not saved. The below-cost approval finished after you left that quote, so it was not applied. Reopen the quote and save again.`);
          throw new BelowCostApprovalHandledError();
        }
        return supabase.rpc('save_quote', withBelowCostReason('save_quote', {
          p_quote_id: quoteIdAtSend as string,
          p_quote_payload: quotePayload as Json,
          p_sections: sectionsPayload,
          p_performed_by: profile.id,
          p_idempotency_key: idemKey,
        }, reason));
      });

      // The editing session this save belonged to is gone. Quote A's failure is
      // not quote B's, so neither the stale-write recovery dialog nor a bare error
      // toast may land here. It is not swallowed either: the operator left
      // believing this saved. Name the quote, because what they are looking at is
      // a different one — or a freshly reloaded copy of the same one — and an
      // unqualified failure would read as belonging to it.
      //
      // Latching `quoteVersionRecoveryRequiredRef` here would be actively wrong on
      // the return-to-A path: it would strand a freshly loaded quote behind a
      // "reload before saving" gate it has already satisfied.
      //
      // Deliberately does NOT touch the idempotency key. The outcome here is
      // genuinely unknown, so the key must survive for the retry (F1) exactly as it
      // does on the in-route error paths below.
      //
      // And because it is unknown, the message must not claim a rollback. A reply
      // lost in transit AFTER PostgreSQL committed arrives through this same
      // `error` branch, so "your changes were not stored" would be a guess stated
      // as fact — and the operator is not even looking at this quote to check. Say
      // what is true (unconfirmed) and what to do about it. The retained key is
      // what makes the retry safe if it did commit.
      if (error && editingSessionChanged()) {
        // A payload conflict is not merely "unconfirmed" — the server has bound
        // this key to a DIFFERENT payload, so it can never accept the current one
        // again. The in-route branch below recovers through the reload dialog,
        // which rotates the key; that dialog cannot be shown here, because it
        // belongs to a quote the operator has left. Remember which quote is
        // waiting for that reload instead. Without this the key stays poisoned for
        // the life of the component and every later save — of any quote, since the
        // key is scoped by operation and user rather than by record — repeats the
        // same conflict.
        if (hasRpcCode(error, RpcErrorCodes.IDEMPOTENCY_PAYLOAD_CONFLICT) && quoteIdAtSend) {
          payloadConflictQuoteIdRef.current = quoteIdAtSend;
        }
        say('error', `Quote ${quoteNumberAtSend || 'you were editing'} could not be confirmed as saved. Reopen it to check, and save again if your changes are missing.`);
        return null;
      }

      // Save draft repeats the same request, so it meets the same refusal and shows today's dialog.
      if (error && auto) return null;
      if (error) {
        if (hasRpcCode(error, RpcErrorCodes.QUOTE_STALE_WRITE)
          || hasRpcCode(error, RpcErrorCodes.COMMISSION_SPLIT_CONFLICT)
          || hasRpcCode(error, RpcErrorCodes.IDEMPOTENCY_PAYLOAD_CONFLICT)) {
          quoteVersionRecoveryRequiredRef.current = true;
          // The ONE opener that leaves a rejected save_quote key outstanding, so the
          // ONLY one allowed to record a scope. Bind the dialog to the quote that
          // produced it, so the recovery cannot release a different quote's key if
          // the route changes while it is open.
          staleSaveConflictScopeRef.current = saveQuoteIntentScope;
          setStaleSaveOpen(true);
          return null;
        }
        if (hasRpcCode(error, RpcErrorCodes.QUOTE_PRICE_ONLY_FOR_OTHER_REPS)) {
          say('error', 'This is another rep\'s booking, so you can change its prices only. Undo your other changes and save again, or ask the booking\'s rep or an admin to make them.');
          return null;
        }
        const repMessage = quoteRepErrorMessage(error);
        if (repMessage) {
          say('error', repMessage);
          return null;
        }
        say('error', error.message || 'Failed to save quote');
        return null;
      }

      const result = assertRpcResult<{ quote_id: string; commission_split?: CommissionSplit | null; row_version?: unknown; item_ids?: Record<string, unknown> | null; item_prices?: Record<string, unknown> | null; section_ids?: Record<string, unknown> | null; salesman_id?: string | null }>(data, 'save_quote');
      // A save_quote that answers with an EMPTY payload and no error is ambiguous —
      // the row may already be committed — so retiring the key first would send the
      // user's retry under a fresh key the server cannot replay, writing the quote
      // twice. `assertRpcResult` does NOT catch that: it rejects only a MISSING
      // reply, and `{}` passes through it untouched. So the receipt has to be tested
      // here, before the key is retired. The old `|| quoteId` fallback made this
      // worse than a missed check — on an edit route it manufactured a plausible id
      // out of the URL, so an unverified save reported itself as a confirmed one.
      if (!hasReceiptId(result, 'quote_id')) {
        // The key is retained either way — this reply proves nothing about what
        // committed. Two things still have to be right about how we SAY that.
        //
        // Only speak to the operator if they are still in the session that sent this
        // save. Quote A's unqualified failure toast over quote B is the same
        // route-reply leak `editingSessionChanged()` exists to stop, and this early
        // return sits above it.
        //
        // And do not tell a CREATE to reload. The key lives in a `useRef` inside this
        // mounted component, so a reload discards the very receipt that was just
        // retained — the retry then mints a fresh key the server cannot replay and
        // inserts a second quote, which is the outcome this whole branch exists to
        // prevent. Retention only pays off if the operator stays on the form and
        // retries, replaying the original payload against the server's cached result.
        // An EXISTING quote is different: reloading it IS the authoritative
        // resolution, and the reload path releases the key deliberately.
        if (!editingSessionChanged()) {
          say('error', saveQuoteIntentScope === 'new'
            ? 'The save came back without an ID, so it is unknown whether this quote was created. Press Save Draft again WITHOUT reloading. The retry replays the same request, so the server returns the original result instead of creating a second quote.'
            : 'The quote save came back without an ID, so its outcome is unknown. Reload the quote before making further changes.');
        }
        return null;
      }
      resetSaveQuoteIdempotencyKey();
      const savedQuoteId = result.quote_id;
      // The editing session that sent this save is gone, so nothing below belongs
      // to what is on screen now: the authoritative row-version token, the
      // commission baseline, `setQuoteId`, and — through the `null` return — the
      // callers' dirty-clear, success toast and navigation. Every caller gates
      // its post-save work on a non-null id, so returning `null` suppresses them.
      //
      // Placed AFTER the reply is verified and the key rotated, not before. This
      // save committed; retiring its key is correct and must happen wherever the
      // reply lands, or a later unrelated save would replay this committed
      // result. Rotating it in a second, earlier place would also re-introduce
      // the reset-before-verify ordering that `idempotency-reset-order.test.ts`
      // pins this file against.
      //
      // #618 wrote that "the reply is verified" against `assertRpcResult` alone,
      // which only rejects a MISSING reply. The receipt test above is what makes
      // the sentence true, and it is why the reset now sits below it rather than
      // above the assert as it did on main.
      if (editingSessionChanged()) return null;
      // save_quote rewrites every line; install the id each one now has so the
      // next save can name it. A line switched to another product while this save
      // was in flight gets none, so it is still sent unnamed. A reply without the
      // map (a receipt cached before it existed) keeps the ids already held, which
      // still name this quote's lines.
      if (result.item_ids && typeof result.item_ids === 'object' && !Array.isArray(result.item_ids)) {
        // Each saved row's stored price (item_prices, 20261027040000) becomes the price a sent
        // quote keeps. A reply without it (a receipt cached before it existed) keeps the price
        // the page sent, which the server computed the same way.
        const storedPrices = result.item_prices && typeof result.item_prices === 'object' && !Array.isArray(result.item_prices)
          ? result.item_prices
          : {};
        const savedLineIds: typeof savedLineIdsRef.current = new Map();
        for (const [clientKey, itemId] of Object.entries(result.item_ids)) {
          const sent = sentLineProducts.get(clientKey);
          if (!sent || typeof itemId !== 'string' || switchedLineKeysRef.current.has(clientKey)) continue;
          const storedPrice = storedPrices[clientKey];
          const price = typeof storedPrice === 'number' && Number.isFinite(storedPrice) ? storedPrice : sent.price;
          if (!samePrice(price, sent.price)) repricedLines += 1;
          savedLineIds.set(clientKey, {
            id: itemId,
            productId: sent.productId,
            price,
            todayApplied: sent.todayChosen,
          });
        }
        savedLineIdsRef.current = savedLineIds;
        setSavedLineIdByKey(new Map(savedLineIds));
        // A saved fill counts as the rep's acres: the section box no longer refills it.
        setSectionAcresFilled((prev) => new Map([...prev].filter(([key, acres]) =>
          !sentLineProducts.has(key) || acresFilledAtSend.get(key) !== acres)));
        // The save is the new baseline: a later tier change no longer undoes "Use Tier N" (one made since stays).
        if (useTierUndoRef.current === tierUndoAtSend) useTierUndoRef.current = new Map();
        // The save recorded any changed price; read the record the database will check.
        await refreshPriceChanges(result.quote_id);
        if (editingSessionChanged()) return null;
      }
      // save_quote answers each section's id (section_ids, 20270125110000); the next save names them
      // so the section, and any job scheduled from it, is kept. A reply without the map (a receipt
      // cached before it existed) means the sections were re-created, so the old ids are dropped.
      const sectionIds = result.section_ids && typeof result.section_ids === 'object' && !Array.isArray(result.section_ids)
        ? result.section_ids
        : null;
      // The saved level is now the baseline: a changed or reviewed level cleared its switch-on tag.
      const saved = (sec: LocalSection): LocalSection => ({
        ...sec,
        confidence_loaded: sec.confidence ?? null,
        confidence_set_at_switch_on: sec.confidence_set_at_switch_on === true && !sec.confidence_reviewed
          && (sec.confidence ?? null) === (sec.confidence_loaded ?? null),
        confidence_reviewed: false,
      });
      setSections((prev) => prev.map((sec) => {
        const id = sectionIds?.[sec._key];
        const withId = typeof id === 'string' ? { ...sec, id } : sectionIds ? sec : { ...sec, id: undefined };
        // A section added since this request left keeps its level unsaved; one changed since keeps its new
        // level and review, over the level this request saved.
        const sent = levelsAtSend.get(sec._key);
        if (!sent) return withId;
        return sent.key === levelSent(sec) ? saved(withId) : { ...withId, confidence_loaded: sent.confidence };
      }));
      // The save committed, but conversion and other chained actions must not
      // continue unless this tab can install the exact authoritative token.
      if (!installAuthoritativeQuoteRowVersion(result.row_version, 'saved')) {
        return null;
      }
      // Advance the baseline snapshot ONLY when THIS tab saved its own split edit;
      // an untouched save keeps the old baseline (still shown in the editor) so a
      // later edit fail-closed-conflicts if another tab changed the split.
      loadedCommissionSplitRef.current = nextLoadedSplitSnapshot({
        touched: commissionTouchedAtSend,
        prevLoaded: loadedCommissionSplitRef.current,
        echoed: result.commission_split,
        currentValue: { splits: commissionSplit.splits },
      });
      if (commissionTouchSerialRef.current === commissionTouchAtSend) commissionSplitTouchedRef.current = false;
      // The rep the database stored is what the box shows. An answer without it (a database before 20270426170000)
      // cannot confirm a changed rep, so the quote must be reloaded rather than reported saved.
      if (result.salesman_id !== undefined) {
        setLoadedQuoteOwner((o) => (o && o.quoteId === savedQuoteId ? { ...o, salesmanId: result.salesman_id ?? null } : o));
        // Only the pick this save sent is settled; one made while it ran stays changed.
        setPickedRep((now) => (now === repSent ? null : now));
      } else if (repSent && quoteIdAtSend) {
        // (A create has no saved page to reload; Save Draft opens it, which loads the stored rep.)
        quoteVersionRecoveryRequiredRef.current = true;
        staleSaveConflictScopeRef.current = NON_SAVE_RECOVERY;
        setStaleSaveOpen(true);
        say('warning', 'The quote was saved, but its sales rep could not be confirmed. Reload the quote to check it.');
        return null;
      }
      if (!quoteId || !isEditing) {
        setQuoteId(savedQuoteId);
        setInstalledQuoteId(savedQuoteId);
        setLoadedQuoteOwner({ quoteId: savedQuoteId, createdBy: profile.id, salesmanId: result.salesman_id ?? null });
      }
      // The database priced a line from the catalog as it is now, which changed since this page
      // loaded, so the lines and totals shown are not the saved ones. The save stands, but no
      // chained action (Mark Presented, email, convert) may continue from it: they get no id, and
      // later attempts wait for a reload, so the customer never gets a price they were not shown.
      // A line the screen shows as loaded (a rollover's copied quantity, say) can be stored differently: the save
      // works the quantity out again from rate x acres. Before a send, read the stored lines back and stop on any
      // difference, so the grower never gets a quantity or total the version and order do not hold. Every line sent
      // must come back, compared as the exact decimal it is (1.004 is not 1.00), never as a rounded float.
      if (beforeSend && repricedLines === 0 && quoteIdAtSend) {
        const lineKeys = new Map([...savedLineIdsRef.current].map(([key, line]) => [line.id, key]));
        const { data: storedLines, error: storedErr } = lineKeys.size === 0 ? { data: [], error: null }
          // Chunked and paged: a big quote has more ids than one URL holds and more lines than the server's row cap.
          : await fetchAllRowsForIds([...lineKeys.keys()], (idChunk, from, to) => pageWithList(supabase.from('quote_items')
            .select('id, total_units_needed::text, total_price::text', { count: 'exact' }).in('id', idChunk).order('id').range(from, to)));
        if (editingSessionChanged()) return null;
        // The decimal as written, trailing zeros dropped ('588.770' and 588.77 match; blank reads as 0).
        const decimal = (v: unknown) => String(v ?? 0).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
        const restated = storedErr || !Array.isArray(storedLines) || lineKeys.size !== sentLineProducts.size
          || storedLines.length !== lineKeys.size
          ? Math.max(sentLineProducts.size, 1)
          : (storedLines as Array<{ id: string; total_units_needed: unknown; total_price: unknown }>).filter((row) => {
              const sent = sentLineProducts.get(lineKeys.get(row.id) ?? '');
              return !sent || decimal(row.total_units_needed) !== decimal(sent.units) || decimal(row.total_price) !== decimal(sent.total);
            }).length;
        if (restated > 0) {
          quoteVersionRecoveryRequiredRef.current = true;
          staleSaveConflictScopeRef.current = NON_SAVE_RECOVERY;
          setStaleSaveOpen(true);
          toast('warning', `The quote was saved, but ${restated === 1 ? 'one line was' : `${restated} lines were`} stored with a different quantity or total than this page shows. Reload the quote to see the saved lines before sending it.`);
          return null;
        }
      }
      if (repricedLines > 0) {
        const repricedCount = repricedLines === 1 ? 'one line was' : `${repricedLines} lines were`;
        // A create has no saved page to reload yet (the route is still /quotes/new), so the
        // reload dialog could never recover it and the next save would create a second quote.
        // Only Save Draft creates, and it opens the saved quote, which loads the stored prices.
        if (!quoteIdAtSend) {
          toast('warning', `The quote was saved, but ${repricedCount} priced at today's catalog price, which changed since this page loaded. Check the saved prices before sending it.`);
          acceptAutoAcres(checkedAcres);
          return savedQuoteId;
        }
        quoteVersionRecoveryRequiredRef.current = true;
        staleSaveConflictScopeRef.current = NON_SAVE_RECOVERY;
        setStaleSaveOpen(true);
        toast('warning', `The quote was saved, but ${repricedCount} priced at today's catalog price, which changed since this page loaded. Reload the quote to see the saved prices before sending it.`);
        return null;
      }
      // Not after an auto-save: the form stayed open, so it could reprice over a tier changed meanwhile.
      if (isAdmin && !auto && savedLineIdsRef.current.size > 0) {
        await refreshSavedLineCosts(editingSessionChanged);
      }
      // A rep who moved to another quote meanwhile never checked that quote's acres (Codex, #2713).
      if (!editingSessionChanged()) acceptAutoAcres(checkedAcres);
      return savedQuoteId;
    } catch (err: unknown) {
      if (isBelowCostApprovalHandledError(err)) return null;
      Sentry.captureException(err instanceof Error ? err : new Error(String(err)), { extra: { context: 'save_quote' } });
      say('error', err instanceof Error ? err.message : 'Failed to save quote');
      return null;
    }
  };

  const handleSaveDraft = async () => {
    if (id && autoSaveInFlightRef.current.has(id)) { toast('warning', AUTO_SAVE_BUSY); return; }
    setSaving(true);
    // Always unlock the form (it is locked while saving), whatever the steps below throw.
    try {
      // A revised quote is a live booking and the server refuses revised -> draft: its edits save as revised.
      const result = await saveQuote(savesAsRevised ? 'revised' : 'draft');
      if (result) {
        setIsDirty(false);
        autoSavePausedRef.current = false;
        setAutoSaveNote(null);
        toast('success', savesAsRevised ? 'Changes saved. Send the quote again when it is ready.' : 'Quote saved as draft');
        trackBusinessEvent(isEditing ? 'quote_updated' : 'quote_created', {
          message: `Quote ${quoteNumber} ${isEditing ? 'updated' : 'created'}`,
          data: { quoteId: result, quoteNumber, customer: selectedCustomer?.farm_name ?? '' },
        });
        // Quote activity is logged in-transaction by save_quote() (migration line 290-299).
        // A frontend logActivity() here would double-log every save.
        // Planned program hold management
        if (isPlanned && profile) {
          // The quote is already saved, so a hold failure must not stop the steps below: a new
          // quote still has to open its saved page, or the next save would create a second quote.
          try {
            const holdIdemKey = plannedHoldsIdem.getKey();
            const { data: holdData, error: holdError } = await supabase.rpc('create_planned_holds', {
              p_quote_id: result,
              p_performed_by: profile.id,
              p_idempotency_key: holdIdemKey,
            });
            if (holdError) {
              // Refused as another request's or another person's retry key: nothing changed, so start the next try fresh.
              // Only 'intent' and 'actor' prove nothing committed under this key; a 'receipt' refusal keeps it.
              const bindingRejection = getIdempotencyBindingRejection(holdError);
              if (bindingRejection === 'intent' || bindingRejection === 'actor') plannedHoldsIdem.resetKey();
              Sentry.captureException(holdError, { tags: { source: 'mutation', action: 'create_planned_holds' } });
              toast('error', `Failed to create inventory holds: ${sanitizeError(holdError)}`);
            }
            else {
              assertRpcResult(holdData, 'create_planned_holds');
              plannedHoldsIdem.resetKey();
              toast('success', 'Inventory holds created for planned program');
              await loadActivePlannedHolds(result);
            }
          } catch (holdErr) {
            // An unconfirmed reply keeps the retry key, so the next save replays instead of holding twice.
            Sentry.captureException(holdErr, { tags: { source: 'mutation', action: 'create_planned_holds' } });
            toast('error', `The quote was saved, but its inventory holds could not be confirmed: ${sanitizeError(holdErr)}`);
          }
        } else {
          // save_quote synchronizes the booking's holds (its Firm sections) in the same transaction.
          if (wasPlanned) setWasPlanned(false);
          // Display only: the save is done, so it does not wait for this read.
          void loadActivePlannedHolds(result);
        }

        if (!isEditing) {
          skipUnsavedPromptRef.current = true;
          // The new quote's tier tick (KI-105) stays with it once it has an id.
          setTierChoice((choice) => (choice.startsWith('new:') ? `${result}${choice.slice(3)}` : choice));
      keepTierChoiceForRef.current = result;
          keepPdfLayoutForRef.current = result;
          // #3672: the saved page reloads the quote, so nothing may be typed until it has (the reload would drop it).
          setLoading(true);
          navigate(`/quotes/${result}`, { replace: true });
        }
      }
    } finally {
      setSaving(false);
    }
  };

  // Save as template handler
  const handleSaveTemplate = async () => {
    if (!quoteId || !profile) return;
    if (saveFirstReason) { setShowSaveTemplateModal(false); toast('warning', saveFirstReason); return; }
    const tmplIdemKey = saveTemplateIdem.getKey();
    const { data, error } = await supabase.rpc('save_quote_template', {
      p_quote_id: quoteId,
      p_template_name: templateName.trim(),
      p_description: templateDescription.trim() || undefined,
      p_performed_by: profile.id,
      p_idempotency_key: tmplIdemKey,
    });
    if (error) { toast('error', 'Failed to save template'); return; }
    assertRpcResult(data, 'save_quote_template');
    saveTemplateIdem.resetKey();
    toast('success', `Template "${templateName}" saved`);
    setShowSaveTemplateModal(false);
    setTemplateName('');
    setTemplateDescription('');
  };

  // Off-season products (20270424000000, Mason 2026-12-08): a template or rollover leaves a turned-off product's
  // lines out and names it, or refuses when nothing else is left. The note stays until dismissed: the rep may need
  // the names after the Unsaved Changes prompt or once the new quote has loaded (Sol on #3403, MED).
  const noteLeftOut = (names: string[] | undefined, quoteNumber: string) => {
    if (!names?.length) return;
    const one = names.length === 1;
    // Named by quote: the note stays across screens, so it must say which quote it is for (Sol on cd8bf22cf, HIGH 2).
    toast('warning', `${quoteNumber}: ${names.length} off-season product${one ? ' was' : 's were'} left out: ${names.join(', ')}. `
      + `Add ${one ? 'it' : 'them'} by hand once ${one ? 'it is' : 'they are'} turned back on.`, { sticky: true });
  };
  const allTurnedOff = (error: unknown) => {
    const detail = rpcCodeDetail(error, RpcErrorCodes.QUOTE_ALL_PRODUCTS_TURNED_OFF)
      ?? rpcCodeDetail(error, RpcErrorCodes.ROLLOVER_PRODUCT_TURNED_OFF);
    return detail ? detail.charAt(0).toUpperCase() + detail.slice(1) : null;
  };

  // Create from template handler
  const createFromTemplate = async (templateId: string) => {
    if (!templateId || !customerId || !profile) return;
    // One key per customer until a quote is confirmed: this RPC checks only the key, so an edited retry after a
    // lost reply must replay the quote it already created rather than create a second one.
    const ftScope = customerId;
    const shownAtStart = quoteId;
    setCreatingFromTemplate(true);
    try {
      const { data, error } = await supabase.rpc('create_quote_from_template', {
        p_template_id: templateId,
        p_customer_id: customerId,
        p_performed_by: profile.id,
        p_idempotency_key: fromTemplateIdem.getKeyFor(ftScope),
      });
      if (error) { toast('error', allTurnedOff(error) ?? 'Failed to create from template'); return; }
      const result = assertRpcResult<{ quote_id?: string; quote_number: string; left_out_products?: string[] }>(data, 'create_quote_from_template');
      fromTemplateIdem.resetKeyFor(ftScope);
      // A retry past the receipt answers only "Already processed", with no quote (Luna on KI-193, MED).
      if (!result.quote_id) { toast('info', 'This quote was already created. Find it under Quotes.'); return; }
      noteLeftOut(result.left_out_products, result.quote_number);
      // The rep may have moved on while it ran; the note names the new quote (Luna on KI-193, LOW).
      if (shownQuoteIdRef.current !== shownAtStart) return;
      // The draft now exists: a stale dirty check must not hold the rep here, where a second pick makes a second draft.
      skipUnsavedPromptRef.current = true;
      navigate(`/quotes/${result.quote_id}`);
    } finally {
      setCreatingFromTemplate(false);
    }
  };

  // The template's draft replaces this page, at the customer's own tier and default split. Picking the customer
  // fills those by itself, so only a change beyond what it filled is worth asking about before it is dropped.
  const handleSelectTemplate = (templateId: string) => {
    const typed = (snapshot: string) => {
      const [, , expiry, header, footer, secs, , planned] = JSON.parse(snapshot || '[]') as unknown[];
      return JSON.stringify([expiry, header, footer, secs, planned]);
    };
    const changedByHand = typed(formSnapshot) !== typed(cleanSnapshotRef.current)
      || (assignedTier !== null && tier !== assignedTier)
      || !sameSplit(splitNowRef.current, autoSplitRef.current);
    // A sales rep picked by hand is a choice too, and the template's draft takes the default, so it always asks
    // (even while a slow load still holds the form clean; Sol r1 HIGH, r2 MED).
    if ((isDirty && changedByHand) || pick !== null) setTemplateToConfirm({ templateId, customerId });
    else void createFromTemplate(templateId);
  };

  // Seasonal rollover handler
  const handleRollover = async () => {
    if (!quoteId || !profile || rollingOverRef.current.has(quoteId)) return;
    if (saveFirstReason) { setShowRolloverModal(false); toast('warning', saveFirstReason); return; }
    rollingOverRef.current.add(quoteId);
    setRollingOverIds(new Set(rollingOverRef.current));
    try {
      await rollOver(quoteId, profile.id);
    } finally {
      rollingOverRef.current.delete(quoteId);
      setRollingOverIds(new Set(rollingOverRef.current));
    }
  };
  const rollOver = async (quoteId: string, performedBy: string) => {
    // One key per source quote until confirmed: this RPC checks only the key, so a changed season after a lost
    // reply must replay the rollover it already made rather than create a second quote.
    const rollScope = quoteId;
    const shownAtStart = quoteId;
    const opening = rolloverOpeningRef.current;
    const { data, error } = await supabase.rpc('rollover_quote_to_season', {
      p_quote_id: quoteId,
      p_new_season: rolloverSeason,
      p_performed_by: performedBy,
      p_idempotency_key: rolloverIdem.getKeyFor(rollScope),
    });
    if (error) {
      if (hasRpcCode(error, RpcErrorCodes.BOOKING_FULLY_DRAWN)) {
        toast('error', 'This booking is fully drawn. All quantities are already drawn on orders or jobs. Nothing left to roll over.');
      } else if (hasRpcCode(error, RpcErrorCodes.ROLLOVER_ALREADY_ROLLED)) {
        // The server names the booking it was already rolled over to; cleaned like the Send path (Sol B7 r2 LOW 21).
        toast('error', sanitizeError(error));
      } else {
        toast('error', allTurnedOff(error) ?? 'Failed to roll over quote');
      }
      return;
    }
    const result = assertRpcResult<{ quote_id?: string; quote_number: string; season: number; remainder_rollover: boolean; left_out_products?: string[] }>(data, 'rollover_quote_to_season');
    rolloverIdem.resetKeyFor(rollScope);
    // The page stays mounted on the new quote: a dialog left open would roll the new draft over on the next press.
    // Only the opening and visit that sent it: a late reply never closes a dialog opened again, or one the route
    // carried away and back (Back, Forward, a link) while the reply was pending (Sol r1-r4 MED).
    if (rolloverOpeningRef.current === opening && routeQuoteIdRef.current === rollScope) setShowRolloverModal(false);
    if (!result.quote_id) { toast('info', 'This rollover was already made. Find the new booking under Quotes.'); return; }
    toast('success', `Rolled over to season ${result.season}: ${result.quote_number}`);
    noteLeftOut(result.left_out_products, result.quote_number);
    // The rep may have moved on while it ran; the toast names the new booking (Luna on KI-193, LOW).
    if (shownQuoteIdRef.current === shownAtStart) navigate(`/quotes/${result.quote_id}`);
  };

  // F2 (PR 7, PR 10): a pass's selling $/acre, one rule for the screen and the PDF; never cost.
  const productOfLine = (item: LocalItem) => item.product || products.find((p) => p.id === item.product_id);
  const sectionPassRate = (sec: LocalSection) => passPerAcre(sec.items, (item) => {
    const prod = productOfLine(item);
    return showsMissingTierPrice(item, prod, tier) || !lineIsComplete(item, prod, unitConversions);
  }, productOfLine, unitConversions);

  // Download, the preview and the email print the same data; the email passes its stored dates.
  const buildQuotePdfData = (dates?: { created_at: string; expires_at: string }) => ({
    quote_number: quoteNumber,
    customer_name: selectedCustomer?.farm_name || 'Customer',
    customer_email: selectedCustomer?.email || undefined,
    customer_phone: selectedCustomer?.phone || undefined,
    customer_address: selectedCustomer?.billing_address || undefined,
    // The quote's rep, else its creator, else nothing (Mason 2026-12-10); the same as the screen's box.
    sales_rep_name: preparedBy,
    created_at: dates?.created_at ?? new Date().toISOString(),
    expires_at: dates?.expires_at ?? parseLocalDate(shownExpiry).toISOString(),
    tier,
    header_notes: headerNotes || undefined,
    footer_notes: footerNotes || undefined,
    sections: sections.map((sec) => {
      const rate = sectionPassRate(sec);
      return {
        section_name: sec.section_name,
        section_notes: sec.section_notes || undefined,
        section_header_notes: sec.section_header_notes || undefined,
        per_acre: rate?.kind === 'per_acre' ? rate.dollars : undefined,
        items: sec.items
          .filter((i) => i.product_id)
          .map((i) => ({
            product_name: i.product?.product_name || '',
            category: i.product?.category || '',
            notes: i.notes || undefined,
            suggested_rate: i.product?.suggested_rate || undefined,
            calc_mode: i.calc_mode,
            actual_rate: i.actual_rate || 0,
            ...pdfLineRate(i),
            acres: i.acres || 0,
            total_units_needed: i.total_units_needed || 0,
            inventory_unit: i.product?.inventory_unit || undefined,
            unit_size: i.product?.unit_size || undefined,
            price_per_unit: i.price_per_unit,
            price_unit: i.price_unit || undefined,
            total_price: i.total_price,
          })),
      };
    }),
    totals: { totalPrice: totals.totalPrice },
    hide_totals: hidePdfTotals,
  });

  // === GAP FIX #1: Download Quote as PDF ===
  const handleDownloadPdf = async () => {
    // A rate line with no acres prices at $0; Save refuses it, so the PDF does too (Sol, #2713).
    const noAcres = sections.flatMap((sec) => sec.items).find((i) => i.product_id
      && i.calc_mode !== 'units_direct' && (i.actual_rate ?? 0) > 0 && !((i.acres ?? 0) > 0));
    if (noAcres) {
      const prod = noAcres.product || products.find((p) => p.id === noAcres.product_id);
      toast('error', `"${prod?.product_name || 'An item'}" has a rate but no acres. Add its acres before downloading the PDF.`);
      return;
    }
    if (isDirty) { toast('warning', 'You have unsaved changes. Save the quote before downloading the PDF.'); return; }
    if (pdfWaitsForStaff()) return;
    if (!(await confirmAutoAcres())) return;
    await runCriticalAction({
      action: async () => {
        await downloadQuotePdf(buildQuotePdfData(), customColumns || getTemplateColumns(selectedTemplateId));
      },
      toast,
      successMessage: 'PDF downloaded',
      sentryTag: 'download_quote_pdf',
    });
  };

  // Rule 8 (Mason, 2026-11-20): on Send or Revise, a section left Just quoting gets a reminder that
  // it won't reserve or buy stock. It never blocks: Continue runs the action.
  // The reminder belongs to the booking it opened on: another booking closes it, and Continue checks it.
  const [levelReminder, setLevelReminder] = useState<{ verb: string; names: string[]; run: () => void; quoteId: string } | null>(null);
  const withLevelReminder = (verb: string, run: () => void) => {
    const names = sections
      .filter((sec) => !sec.confidence && sec.items.some((item) => item.product_id))
      .map((sec) => sec.section_name || 'Untitled section');
    if (names.length === 0) run();
    else setLevelReminder({ verb, names, run, quoteId: `${id ?? ''}|${quoteId ?? ''}` });
  };
  useEffect(() => { setLevelReminder(null); }, [id, quoteId]);

  const handleReviseQuote = async () => {
    if (!quoteId) return;
    setRevising(true);
    const savedId = await saveQuote('revised');
    if (savedId) {
      setStatus('revised');
      setIsDirty(false);
      toast('success', 'Quote is now in revised mode. You can edit and re-send.');
    }
    setRevising(false);
  };

  // Decline / Cancel a quote (roadmap #5). The status-transition + hold-release
  // triggers do the DB work; we only flip the status under RLS. Guardrail: never
  // abandon an open booking's holds from here — a partially-drawn booking must be
  // closed via its orders first (parity with the Quotes list bulk-delete skip).
  const setTerminalStatus = async (newStatus: 'declined' | 'cancelled') => {
    if (!id) return;
    if (id && autoSaveInFlightRef.current.has(id)) { toast('warning', AUTO_SAVE_BUSY); return; }
    const verb = newStatus === 'declined' ? 'decline' : 'cancel';
    setStatusActionLoading(true);
    try {
      const [orderDrawsRes, jobDrawsRes] = await Promise.all([
        supabase
          .from('quote_product_draws')
          .select('quantity_drawn')
          .eq('quote_id', id)
          .gt('quantity_drawn', 0)
          .limit(1),
        // Layer 2: a job reservation also blocks a terminal transition — the
        // _enforce_quote_terminal_not_drawn trigger now counts job draws too.
        supabaseUntyped
          .from('job_product_draws')
          .select('quantity_drawn')
          .eq('quote_id', id)
          .gt('quantity_drawn', 0)
          .limit(1),
      ]);
      if (orderDrawsRes.error) throw orderDrawsRes.error;
      if (jobDrawsRes.error) throw jobDrawsRes.error;
      if ((orderDrawsRes.data && orderDrawsRes.data.length > 0) || (jobDrawsRes.data && jobDrawsRes.data.length > 0)) {
        toast('warning', `This booking has already been partly drawn or has job reservations. Close it from its orders or jobs (draw or cancel the remaining balance) before you ${verb} the quote.`);
        return;
      }
      const previousRowVersion = quoteRowVersionRef.current;
      const result = await supabase
        .from('quotes')
        .update({ status: newStatus, updated_at: new Date().toISOString() })
        .eq('id', id)
        .select('id, row_version');
      checkMutationResult(result, `${verb === 'decline' ? 'Decline' : 'Cancel'} quote`);
      setStatus(newStatus);
      const trustedRowVersion = applyDirectQuoteMutationRowVersion(
        previousRowVersion,
        (result.data as Array<{ row_version?: unknown }>)[0]?.row_version,
        'updated',
      );
      if (trustedRowVersion) setIsDirty(false);
      await logActivity({
        event: newStatus === 'declined' ? 'quote_declined' : 'quote_cancelled',
        description: `Quote ${quoteNumber} ${newStatus}`,
        performedBy: profile?.id || '',
        entityType: 'quote',
        entityId: id,
      });
      toast('success', `Quote ${newStatus}. Any inventory holds were released.`);
    } catch (err) {
      Sentry.captureException(err instanceof Error ? err : new Error(String(err)), { tags: { source: 'mutation', action: `quote_${newStatus}` } });
      toast('error', sanitizeError(err));
    } finally {
      setStatusActionLoading(false);
      setConfirmDeclineOpen(false);
      setConfirmCancelOpen(false);
    }
  };

  // Close a booking we fulfilled by APPLYING product for the customer (job
  // applications), NOT by delivering it (convert/draw = chemical sale). Flips to
  // the distinct terminal status 'closed_by_application' via the actor-bound,
  // idempotent close_quote_as_applied RPC, which releases any un-applied leftover
  // back to free inventory and reports how much. Never double-bills — the
  // customer was already billed through each job's application invoice. (owner 2026-07-03)
  const handleCloseAsApplied = async () => {
    if (!id) return;
    setClosingApplied(true);
    try {
      const previousRowVersion = quoteRowVersionRef.current;
      // supabaseUntyped: close_quote_as_applied is a Layer 2 RPC not yet in the
      // generated types (matches get_dispatch_stock_status / job_product_draws usage).
      const { data, error } = await supabaseUntyped.rpc('close_quote_as_applied', {
        p_quote_id: id,
        p_performed_by: profile!.id,
        // Keyed per quote, so a retry here can never redeem another quote's close.
        p_idempotency_key: closeAppliedIdem.getKeyFor(id),
      });
      if (error) {
        // Refused as another request's or another person's retry key: nothing changed, so start the next try fresh.
        // Only 'intent' and 'actor' prove nothing committed under this key; a 'receipt' refusal keeps it.
        const bindingRejection = getIdempotencyBindingRejection(error);
        if (bindingRejection === 'intent' || bindingRejection === 'actor') closeAppliedIdem.resetKeyFor(id);
        throw error;
      }
      const result = assertRpcResult<{ status: string; released_units?: number; active_jobs_remaining?: number; warnings?: string[] }>(data, 'close_quote_as_applied');
      closeAppliedIdem.resetKeyFor(id);
      setStatus((result.status as QuoteStatus) || 'closed_by_application');
      const rowVersionConfirmed = await refreshQuoteRowVersionAfterMutation(id, previousRowVersion, previousRowVersion === null ? null : previousRowVersion + 1, 'closed as fulfilled by application');
      setIsDirty(false);
      const warnings = result.warnings || [];
      if (rowVersionConfirmed) {
        toast('success', warnings.length > 0
          ? `Booking closed as fulfilled by application. ${warnings.join('. ')}.`
          : 'Booking closed as fulfilled by application.');
      } else if (warnings.length > 0) {
        toast('warning', `Booking close warnings: ${warnings.join('. ')}.`);
      }
    } catch (err) {
      Sentry.captureException(err instanceof Error ? err : new Error(String(err)), { tags: { source: 'mutation', action: 'close_quote_as_applied' } });
      if (hasRpcCode(err, RpcErrorCodes.BOOKING_CLOSED)) {
        toast('warning', 'This booking is no longer open. Refresh the page to see its current status.');
      } else {
        toast('error', sanitizeError(err));
      }
    } finally {
      setClosingApplied(false);
      setConfirmCloseAppliedOpen(false);
    }
  };

  // Close a booking the customer ABANDONED (walked away, or drew only part and
  // never took the rest). Flips to the terminal status 'closed_short' via the
  // actor-bound, idempotent close_quote_as_short RPC, which releases the
  // un-fulfilled remainder back to free inventory. Never bills — any drawn
  // portion was already billed via its order; the remainder was never billed.
  // Refuses if scheduled/in-progress jobs still exist (BOOKING_HAS_ACTIVE_JOBS). (#1)
  const handleCloseAsShort = async () => {
    if (!id) return;
    setClosingShort(true);
    try {
      const previousRowVersion = quoteRowVersionRef.current;
      // supabaseUntyped: close_quote_as_short is a new RPC not yet in the
      // generated types (matches close_quote_as_applied usage).
      const { data, error } = await supabaseUntyped.rpc('close_quote_as_short', {
        p_quote_id: id,
        p_performed_by: profile!.id,
        // Keyed per quote, so a retry here can never redeem another quote's close.
        p_idempotency_key: closeShortIdem.getKeyFor(id),
      });
      if (error) {
        // Refused as another request's or another person's retry key: nothing changed, so start the next try fresh.
        // Only 'intent' and 'actor' prove nothing committed under this key; a 'receipt' refusal keeps it.
        const bindingRejection = getIdempotencyBindingRejection(error);
        if (bindingRejection === 'intent' || bindingRejection === 'actor') closeShortIdem.resetKeyFor(id);
        throw error;
      }
      const result = assertRpcResult<{ status: string; released_units?: number; warnings?: string[] }>(data, 'close_quote_as_short');
      closeShortIdem.resetKeyFor(id);
      setStatus((result.status as QuoteStatus) || 'closed_short');
      const rowVersionConfirmed = await refreshQuoteRowVersionAfterMutation(id, previousRowVersion, previousRowVersion === null ? null : previousRowVersion + 1, 'closed short');
      setIsDirty(false);
      const warnings = result.warnings || [];
      if (rowVersionConfirmed) {
        toast('success', warnings.length > 0
          ? `Booking closed short. ${warnings.join('. ')}.`
          : 'Booking closed short.');
      } else if (warnings.length > 0) {
        toast('warning', `Booking close warnings: ${warnings.join('. ')}.`);
      }
    } catch (err) {
      Sentry.captureException(err instanceof Error ? err : new Error(String(err)), { tags: { source: 'mutation', action: 'close_quote_as_short' } });
      if (hasRpcCode(err, RpcErrorCodes.BOOKING_HAS_ACTIVE_JOBS)) {
        toast('warning', 'This booking still has scheduled or in-progress jobs. Cancel or complete them first, then close the booking as short.');
      } else if (hasRpcCode(err, RpcErrorCodes.BOOKING_CLOSED)) {
        toast('warning', 'This booking is no longer open. Refresh the page to see its current status.');
      } else {
        toast('error', sanitizeError(err));
      }
    } finally {
      setClosingShort(false);
      setConfirmCloseShortOpen(false);
    }
  };

  // Un-accept / Reopen a quote back to 'sent' (roadmap #5, fixes W4). Routes
  // through the admin-only hardened revert_quote_status RPC, which blocks
  // reverting an accepted quote that already has an order.
  const handleRevertStatus = async () => {
    if (!id) return;
    const normalizedReason = revertReason.trim();
    if (!normalizedReason) {
      toast('warning', 'Please enter a reason for reopening this quote.');
      return;
    }
    if (normalizedReason.length > MAX_REVERT_REASON_LENGTH) {
      toast('warning', `Reopen reason must be ${MAX_REVERT_REASON_LENGTH} characters or fewer.`);
      return;
    }
    setReverting(true);
    try {
      const previousRowVersion = quoteRowVersionRef.current;
      const idemKey = revertStatusIdem.getKey();
      const { data, error } = await supabase.rpc('revert_quote_status', {
        p_quote_id: id,
        p_reason: normalizedReason,
        p_performed_by: profile?.id,
        p_idempotency_key: idemKey,
      });
      if (error) throw error;
      const result = assertRpcResult<{ success: boolean; old_status: string; new_status: string }>(data, 'revert_quote_status');
      revertStatusIdem.resetKey();
      setStatus((result.new_status as QuoteStatus) || 'sent');
      const rowVersionConfirmed = await refreshQuoteRowVersionAfterMutation(id, previousRowVersion, previousRowVersion === null ? null : previousRowVersion + 1, 'reopened');
      // Codex round-9 P2: a PLANNED quote's holds are now rebuilt ATOMICALLY inside
      // revert_quote_status (20260613290000) — same transaction as the status flip, so
      // there is no sent-without-holds window. The previous client-side recreate-after-
      // revert was non-atomic and is removed.
      setShowRevertModal(false);
      setRevertReason('');
      if (rowVersionConfirmed) {
        toast('success', `Quote reopened to ${result.new_status}.`);
      }
    } catch (err) {
      Sentry.captureException(err instanceof Error ? err : new Error(String(err)), { tags: { source: 'critical_action', action: 'revert_quote_status' } });
      if (hasRpcCode(err, RpcErrorCodes.INSUFFICIENT_ROLE)) {
        toast('error', 'Only an admin can reopen a quote.');
      } else if (hasRpcCode(err, RpcErrorCodes.QUOTE_SEND_REQUIRED)) {
        toast('error', 'This quote was never sent to the customer, so it cannot be reopened. Create a new quote instead.');
      } else {
        // Server messages here are plain-English and actionable (e.g. "an order
        // has already been created from it") — surface them as-is.
        toast('error', sanitizeError(err));
      }
    } finally {
      setReverting(false);
    }
  };

  const handlePreviewQuote = async () => {
    if (pdfWaitsForStaff()) return;
    // Like Download PDF: an edited saved quote is saved before it is previewed. A new quote keeps the preview's Save.
    if (quoteId && isDirty) { toast('warning', 'You have unsaved changes. Save the quote before previewing it.'); return; }
    await runCriticalAction({
      action: async () => {
        const columns = customColumns || getTemplateColumns(selectedTemplateId);
        const run = ++previewRunRef.current;
        const doc = await generateQuotePdf(buildQuotePdfData(), columns);
        if (run !== previewRunRef.current) return;
        previewColumnsKeyRef.current = `${columns.join(',')}|${quoteLoadCount}|${hidePdfTotals}|${preparedBy ?? ''}`;
        setPreviewBuiltKey(previewColumnsKeyRef.current);
        setPreviewPdfBlob(doc.output('blob'));
        setShowPreviewModal(true);
      },
      toast,
      sentryTag: 'preview_quote_pdf',
    });
  };

  // #3 Stage A: email the quote PDF to the grower via the send-email Edge Function.
  // The Edge Function records the send in email_log and dedupes on the idempotency key.
  const handleEmailToGrower = async () => {
    if (draftEditLocked) { toast('error', DRAFT_EDIT_PERMISSION_MESSAGE); return; }
    if (!quoteId) { toast('warning', 'Save the quote before emailing it.'); return; }
    if (quoteVersionRecoveryRequiredRef.current) {
      staleSaveConflictScopeRef.current = NON_SAVE_RECOVERY;
      setStaleSaveOpen(true);
      toast('error', 'The email was NOT sent. Reload the quote, then email it again.');
      return;
    }
    // Codex P1: an existing quote with unsaved edits still has quoteId, so the
    // emailed PDF would render local edits the DB + version history don't have —
    // the grower would get an unreproducible quote. Block until saved.
    if (isDirty) { toast('warning', 'You have unsaved changes. Save the quote before emailing it.'); return; }
    if (pdfWaitsForStaff()) return;
    if (!selectedCustomer?.email) { toast('error', 'This customer has no email address on file.'); return; }
    if (!profile) { toast('error', 'You must be signed in to send a quote.'); return; }
    // Mark as presented runs its own save and freeze on this quote: one send at a time (KI-193 review).
    if (markingPresented) return;
    const emailingFor = quoteId;
    if (emailingQuoteIdsRef.current.has(emailingFor)) return;
    // This quote's version key, so a send confirmed after the rep opened another quote still retires it.
    const retireVersionKey = resetCreateVersionIdempotencyKey;
    emailingQuoteIdsRef.current.add(emailingFor);
    setEmailingQuoteIds(new Set(emailingQuoteIdsRef.current));
    const emailLoad = quoteLoadSerialRef.current;
    const emailStillShown = () => routeQuoteIdRef.current === emailingFor && quoteLoadSerialRef.current === emailLoad;
    // Before dispatch, leaving the saved snapshot cancels this send; an already-dispatched email still settles.
    const emailMayContinue = () => {
      if (emailStillShown()) return true;
      toast('warning', `Quote ${quoteNumber} was NOT emailed. Reopen it and send again.`);
      return false;
    };
    try {
      // KI-193: a draft never sent is saved first, as Mark presented does, so it goes out at today's tier price and
      // passes Save's line checks. A save that priced a line differently from the screen stops here and asks for a
      // reload, so the grower never gets a price the rep was not shown. Prices set by hand are named first.
      if (!priceLocked) {
        if (!(await confirmManualPrices()) || !emailMayContinue()) return;
        // D1 (Taha 2026-12-11): a rolled-over draft is sent as it was rolled over. Its save would work the copied
        // quantities out again from rounded acres and slip past B7's Send check; it was priced at today's tier when
        // made, and the database's first-send check still checks it. Duplicates and template drafts are saved.
        const { data: rolledData, error: rolledErr } = await supabaseUntyped.rpc('quote_is_rollover_draft', { p_quote_id: quoteId });
        if (!emailMayContinue()) return;
        // A missing helper (rolled back, or this screen live before its migration) keeps the old Email: no pre-send
        // save, so a rolled-over draft is never saved here (its quantities worked out again) for want of the answer.
        const noHelper = isMissingLifecycleSignature(rolledErr, 'quote_is_rollover_draft');
        if (rolledErr && !noHelper) throw rolledErr;
        if (!noHelper && assertRpcResult<boolean>(rolledData, 'quote_is_rollover_draft') !== true) {
          if (!(await saveQuote(status, false, { beforeSend: true })) || !emailMayContinue()) return;
          // The save moved the quote to a new row version, so a freeze attempt held from an earlier failed send names
          // an old one: start a fresh attempt (Sol, KI-193). A freeze that did commit would have made this save fail.
          resetCreateVersionAttempt();
        }
      }
      // #2 (Codex P1): FREEZE the current saved Quote before every email so the
      // grower's PDF always has a confirmed, reproducible version record. This
      // includes re-emailing an already-sent Quote after a tab remount; an
      // in-memory retry latch cannot protect that path. create_quote_version
      // snapshots the version and atomically sets status='sent'. Keep its
      // quote-scoped idempotency key until the whole send succeeds so a retry
      // after a downstream email failure replays the same snapshot.
      const previousRowVersion = quoteRowVersionRef.current;
      const freezeAttempt = getCreateVersionAttempt();
      const { data: freezeVer, error: freezeErr } = await createQuoteVersionWithRowVersion({
        p_quote_id: quoteId,
        p_performed_by: profile.id,
        p_method: 'emailed',
        p_idempotency_key: freezeAttempt.key,
        p_expected_row_version: freezeAttempt.expectedRowVersion,
      });
      if (!emailMayContinue()) return;
      if (freezeErr) throw freezeErr;
      const freezeResult = freezeVer;
      setStatus('sent');
      clearSentExpiry(quoteId);
      const rowVersionConfirmed = await refreshQuoteRowVersionAfterMutation(
        quoteId,
        previousRowVersion,
        previousRowVersion === null ? null : readRowVersion(freezeResult.row_version),
        'sent',
      );
      if (!emailMayContinue()) return;
      fetchVersions();
      // The snapshot/status change committed, but a missing or jumped token
      // means the local lines may no longer match that frozen snapshot. Never
      // send the locally rendered PDF until a reload proves what was frozen.
      if (!rowVersionConfirmed) {
        // A new key makes the next same-tab attempt create and confirm a fresh
        // snapshot of the reloaded authoritative Quote instead of replaying the
        // mismatched version. A remount naturally receives a new key too.
        resetCreateVersionAttempt();
        toast('error', 'The quote was frozen, but the email was NOT sent. Reload the quote, then email it again.');
        return;
      }
      // Each send starts a new validity window (20261027040000), so the PDF shows the expiry the
      // database just stored, not one worked out from the creation date. The version key is kept,
      // so a retry replays this send and reads the same date.
      const { data: sentQuote, error: expiryErr } = await supabase
        .from('quotes')
        .select('expires_at')
        .eq('id', quoteId)
        .maybeSingle();
      if (!emailMayContinue()) return;
      const sentExpiry = (sentQuote as { expires_at?: string | null } | null)?.expires_at;
      if (expiryErr || !sentExpiry) {
        if (expiryErr) Sentry.captureException(expiryErr, { tags: { source: 'read', action: 'email_quote_expiry' } });
        toast('error', 'The quote was frozen, but the email was NOT sent: its expiry date could not be read. Email it again.');
        return;
      }
      // Same PDF as preview and download. Codex round-8 P2: the issue date stays the quote's persisted
      // created_at, not today's; the expiry is the one this send stored (a date-only value, read as a local date).
      const pdfData = buildQuotePdfData({
        created_at: quoteCreatedAt || new Date().toISOString(),
        expires_at: parseLocalDate(sentExpiry).toISOString(),
      });
      const doc = await generateQuotePdf(pdfData, customColumns || getTemplateColumns(selectedTemplateId));
      if (!emailMayContinue()) return;
      const base64 = pdfToBase64(doc);
      const idemKey = emailQuoteIdem.getKeyFor(emailingFor);
      const result = await sendEmail({
        to: selectedCustomer.email,
        subject: `Quote ${quoteNumber} from Crop Rx Solutions`,
        html: buildEmailHtml(
          `<p>Hi ${escapeHtml(selectedCustomer.contact_name || selectedCustomer.farm_name || 'there')},</p>` +
          `<p>Please find your quote <strong>${escapeHtml(quoteNumber)}</strong> attached as a PDF. ` +
          `Let us know if you have any questions or would like to proceed.</p>` +
          `<p>Thank you,<br/>Crop Rx Solutions</p>`
        ),
        email_type: 'quote',
        customer_id: customerId,
        resource_type: 'quote',
        resource_id: quoteId,
        idempotency_key: idemKey,
        attachments: [{ filename: `Quote-${quoteNumber}.pdf`, content: base64 }],
      });
      emailQuoteIdem.resetKeyFor(emailingFor);
      // Codex round-8 P2: reset the version idem key only now that the whole send
      // succeeded — a failure before this point keeps the key so a retry replays the
      // same create_quote_version (returns 'duplicate') instead of snapshotting again.
      if (emailStillShown()) resetCreateVersionAttempt();
      else retireVersionKey();
      if (result.deduplicated) {
        toast('info', 'This quote was already emailed (duplicate send skipped).');
      } else {
        toast('success', `Quote emailed to ${selectedCustomer.email}`);
      }
      if (emailStillShown()) await loadQuoteEmailStatus(quoteNumber);
      await logActivity({
        event: 'quote_emailed',
        description: `Quote ${quoteNumber} emailed to ${selectedCustomer.email}`,
        performedBy: profile?.id || '',
        entityType: 'quote',
        entityId: quoteId,
        customerId,
      });
    } catch (err) {
      Sentry.captureException(err instanceof Error ? err : new Error(String(err)), { tags: { source: 'critical_action', action: 'email_quote_to_grower' } });
      if (!emailStillShown()) return;
      if (hasRpcCode(err, RpcErrorCodes.QUOTE_STALE_WRITE)
        || hasRpcCode(err, RpcErrorCodes.IDEMPOTENCY_PAYLOAD_CONFLICT)) {
        resetCreateVersionAfterReloadRef.current = true;
        quoteVersionRecoveryRequiredRef.current = true;
        staleSaveConflictScopeRef.current = NON_SAVE_RECOVERY;
        setStaleSaveOpen(true);
        toast('error', 'The quote changed and the email was NOT sent. Reload the quote, then review and send it again.');
      } else {
        toast('error', sanitizeError(err));
      }
    } finally {
      emailingQuoteIdsRef.current.delete(emailingFor);
      setEmailingQuoteIds(new Set(emailingQuoteIdsRef.current));
    }
  };

  const handleMarkPresented = async (): Promise<boolean> => {
    if (!quoteId) {
      toast('error', 'Save the quote first, then mark it presented');
      return false;
    }
    if (!profile) return false;
    if (!priceLocked && !(await confirmManualPrices())) return false;
    // Save current state first
    const savedId = await saveQuote(status === 'draft' ? 'draft' : status, false, { beforeSend: true });
    if (!savedId) return false;
    // The save moved the quote to a new row version: an attempt held from an earlier refused press names an old one
    // (same as the email path; Claude review, 15 Dec).
    resetCreateVersionAttempt();
    try {
      // Create version snapshot via RPC
      const previousRowVersion = quoteRowVersionRef.current;
      const presentAttempt = getCreateVersionAttempt();
      const { data: versionData, error } = await createQuoteVersionWithRowVersion({
        p_quote_id: savedId,
        p_performed_by: profile.id,
        p_method: 'presented',
        p_idempotency_key: presentAttempt.key,
        p_expected_row_version: presentAttempt.expectedRowVersion,
      });
      if (error) throw error;
      const ver = versionData;
      // Version creation can update the quote. Keep the committed sent status
      // even if the follow-up version read fails; that condition clears the
      // local token and tells the operator to refresh instead of faking failure.
      setStatus('sent');
      clearSentExpiry(savedId);
      const rowVersionConfirmed = await refreshQuoteRowVersionAfterMutation(
        savedId,
        previousRowVersion,
        previousRowVersion === null ? null : readRowVersion(ver.row_version),
        'presented',
      );
      resetCreateVersionAttempt();
      setShowPreviewModal(false);
      setPreviewPdfBlob(null);
      setIsDirty(false);
      fetchVersions();
      try {
        await logActivity({ event: 'quote_presented', description: `Quote ${quoteNumber} V${ver.version_number} marked as presented to ${selectedCustomer?.farm_name || 'customer'}`, performedBy: profile.id, entityType: 'quote', entityId: savedId, customerId });
      } catch (logError) {
        // The version/status change already committed. Do not strand Book as Order
        // because the secondary activity-feed write failed.
        Sentry.captureException(logError instanceof Error ? logError : new Error(String(logError)), { tags: { source: 'activity_log', action: 'quote_presented' } });
      }
      if (rowVersionConfirmed) {
        toast('success', `Quote marked as presented (version ${ver.version_number})`);
      }
      // Book-as-Order chains from this boolean. A committed sent transition
      // with an unconfirmed token must stop before customer/order conversion,
      // including during the supported pre-migration compatibility window.
      return rowVersionConfirmed;
    } catch (err: unknown) {
      Sentry.captureException(err instanceof Error ? err : new Error(String(err)), { tags: { source: 'critical_action', action: 'create_quote_version' } });
      if (hasRpcCode(err, RpcErrorCodes.QUOTE_STALE_WRITE)
        || hasRpcCode(err, RpcErrorCodes.IDEMPOTENCY_PAYLOAD_CONFLICT)) {
        resetCreateVersionAfterReloadRef.current = true;
        quoteVersionRecoveryRequiredRef.current = true;
        staleSaveConflictScopeRef.current = NON_SAVE_RECOVERY;
        setStaleSaveOpen(true);
        toast('error', 'The quote changed before it could be marked presented. Reload and review it before trying again.');
      } else {
        toast('error', isNamedSendRefusal(err) ? sanitizeError(err) : 'Failed to mark as presented');
      }
      return false;
    }
  };

  const AVAILABLE_PDF_COLUMNS = [
    { key: 'product', label: 'Product' },
    { key: 'category', label: 'Category' },
    { key: 'notes', label: 'Notes' },
    { key: 'sug_rate', label: 'Suggested rate' },
    { key: 'actual_rate', label: 'Rate' },
    { key: 'rate_unit', label: 'Unit' },
    { key: 'acres', label: 'Acres' },
    { key: 'qty', label: 'Quantity' },
    { key: 'unit_size', label: 'Container' },
    { key: 'price_unit', label: 'Price' },
    { key: 'price_per_acre', label: '$/Acre' },
    { key: 'total_price', label: 'Total' },
  ] as const;

  // The saved layouts, then the Per Acre layout (PR 10), which lives in code.
  const pdfLayouts = [...pdfTemplates.map((t) => ({ id: t.id, template_name: t.template_name, columns: t.columns as readonly string[] })), PER_ACRE_LAYOUT];
  const getTemplateColumns = (templateId: string | null): string[] => {
    const t = pdfLayouts.find((p) => p.id === templateId);
    return t ? [...t.columns] : ['product', 'actual_rate', 'acres', 'qty', 'price_unit', 'total_price'];
  };

  // The preview follows the chosen layout and columns (display only: nothing sends or saves this blob).
  const activePdfColumns = customColumns || getTemplateColumns(selectedTemplateId);
  const activePdfColumnsKey = activePdfColumns.join(',');
  // Line notes print only in a Notes column; the default layout has none.
  const lineNotesPrint = activePdfColumns.includes('notes');
  // Saving from the preview reloads the saved quote, whose prices can differ: that rebuilds it too.
  // The Prepared-by name is in the key, so a rep saved while the preview is open redraws it.
  const activePreviewKey = `${activePdfColumnsKey}|${quoteLoadCount}|${hidePdfTotals}|${preparedBy ?? ''}`;
  const buildQuotePdfDataRef = useLatestRef(buildQuotePdfData);
  useEffect(() => {
    if (!showPreviewModal || previewColumnsKeyRef.current === activePreviewKey) {
      setPreviewRebuild('idle');
      return;
    }
    let stale = false;
    const timer = setTimeout(async () => {
      setPreviewRebuild('updating');
      try {
        const doc = await generateQuotePdf(buildQuotePdfDataRef.current(), activePdfColumnsKey ? activePdfColumnsKey.split(',') : []);
        if (stale) return;
        previewColumnsKeyRef.current = activePreviewKey;
        setPreviewBuiltKey(activePreviewKey);
        setPreviewPdfBlob(doc.output('blob'));
        setPreviewRebuild('idle');
      } catch (err) {
        // Keep the last good preview; Download and Email build their own PDF.
        if (!stale) setPreviewRebuild('failed');
        Sentry.captureException(err instanceof Error ? err : new Error(String(err)), { tags: { source: 'read', action: 'preview_quote_pdf' } });
      }
    }, 200);
    return () => { stale = true; clearTimeout(timer); };
  }, [showPreviewModal, activePdfColumnsKey, activePreviewKey, buildQuotePdfDataRef]);

  const fetchVersions = useCallback(async () => {
    if (!quoteId) return;
    const versionsLoad = quoteLoadSerialRef.current;
    // Cost keys arrive NULL for non-admins (get_quote_versions).
    const { data, error } = await supabase.rpc('get_quote_versions', { p_quote_id: quoteId });
    if (routeQuoteIdRef.current !== quoteId || quoteLoadSerialRef.current !== versionsLoad) return;
    if (error) {
      Sentry.captureException(error, { tags: { source: 'read', action: 'load_quote_versions' } });
      return;
    }
    const { versions, unreadable } = adaptQuoteVersionList(
      assertRpcResult<QuoteVersionRow[]>(data, 'get_quote_versions'),
    );
    setQuoteVersions(versions);
    setUnreadableQuoteVersions(unreadable);
    reportUntrustworthyQuoteVersions(unreadable, quoteId);
    void refreshPriceChanges(quoteId);
  }, [quoteId, refreshPriceChanges]);

  const handleRestoreVersion = async (versionId: string, versionNumber?: number) => {
    if (!quoteId || !profile) return;
    if (quoteVersionRecoveryRequiredRef.current) {
      staleSaveConflictScopeRef.current = NON_SAVE_RECOVERY;
      setStaleSaveOpen(true);
      toast('error', 'Reload the quote before restoring a saved version.');
      return;
    }
    const restoreAttempt = getRestoreVersionAttempt(versionId);
    let restoreResponse;
    try {
      restoreResponse = await runWithBelowCostApproval((reason) => restoreQuoteVersionWithRowVersion(
        withBelowCostReason('restore_quote_version', {
          p_quote_id: quoteId,
          p_version_id: versionId,
          p_performed_by: profile.id,
          p_idempotency_key: restoreAttempt.key,
          p_expected_row_version: restoreAttempt.expectedRowVersion,
        }, reason),
      ));
    } catch (error: unknown) {
      if (isBelowCostApprovalHandledError(error)) return;
      throw error;
    }
    const { data, error } = restoreResponse;
    if (error) {
      // Restore-after-draw refusal (migration 20260816120000). A version
      // restore mints brand-new quote_items ids, so it cannot carry the
      // per-line billing provenance a draw stamps; dropping that provenance was
      // proven to overbill across a restore that changes the line partition, so
      // the server refuses instead. The message explains the alternative (edit
      // the quote directly), so surface it rather than the generic toast.
      if (hasRpcCode(error, RpcErrorCodes.QUOTE_RESTORE_BLOCKED_BY_DRAW)) {
        const errMsg = (error instanceof Error ? error.message : null)
          || (typeof error.message === 'string' ? error.message : null)
          || 'This booking has already been drawn down into an order, so an earlier version cannot be restored. Edit the quote directly instead.';
        toast('error', errMsg);
      // Drawn-version guard (Codex r2 MED): the server blocks restoring a
      // snapshot that would drop a drawn product or fall below its drawn
      // quantity. The server message names the product and quantities.
      } else if (hasRpcCode(error, RpcErrorCodes.BOOKING_OVERDRAWN)) {
        const errMsg = (error instanceof Error ? error.message : null)
          || (typeof error.message === 'string' ? error.message : null)
          || 'This version books less than what has already been drawn down to orders.';
        toast('error', errMsg);
      } else if (hasRpcCode(error, RpcErrorCodes.QUOTE_VERSION_LEGACY_UNTRUSTED)) {
        toast('error', 'This older saved version cannot be restored because its cost snapshot was not created through the protected version workflow. Create a new version from the current quote instead.');
      } else if (hasRpcCode(error, RpcErrorCodes.QUOTE_STALE_WRITE)
        || hasRpcCode(error, RpcErrorCodes.IDEMPOTENCY_PAYLOAD_CONFLICT)) {
        resetRestoreVersionAfterReloadRef.current = true;
        quoteVersionRecoveryRequiredRef.current = true;
        staleSaveConflictScopeRef.current = NON_SAVE_RECOVERY;
        setStaleSaveOpen(true);
        toast('error', 'The quote changed before the version could be restored. Reload and review it before trying again.');
      } else if (String((error as { message?: unknown }).message ?? '').includes('jobs_quote_section_id_fkey')) {
        // A restore re-creates every section, so it cannot keep the section a spray job was scheduled from.
        toast('error', 'This booking has a spray job, so an earlier version cannot be restored. Edit the booking directly instead.');
      } else {
        toast('error', 'Failed to restore version');
      }
      return;
    }
    if (!data) return;
    resetRestoreVersionAttempt();
    toast('success', `Restored from version ${versionNumber ?? selectedVersion?.version_number ?? '?'}`);
    setConfirmRestore(null);
    setSelectedVersion(null);
    // The restore rewrote every line, so the held line ids no longer name them.
    // The reload re-seeds them from the database; forgetting them first means a
    // save that somehow ran before it could only be refused, never mismatch costs.
    savedLineIdsRef.current = new Map();
    // Reload quote data
    window.location.reload();
  };
  const [schedulingJobSectionKey, setSchedulingJobSectionKey] = useState<string | null>(null);
  // What the rep must see before a job takes the saved quantities: typed ones that differ from rate × acres.
  const typedQuantityWarning = (sectionKey: string | null) => typedQuantityNotes(
    sections.find((s) => s._key === sectionKey)?.items ?? [], productOfLine, unitConversions).join(' ');

  const handleScheduleJob = async (sectionKey: string) => {
    const sec = sections.find((s) => s._key === sectionKey);
    if (!sec || !quoteId || !profile) return;
    if (id && autoSaveInFlightRef.current.has(id)) { toast('warning', AUTO_SAVE_BUSY); return; }
    // #3816 (Mason, 2026-12-14): the job copies the SAVED quantities and field, so refuse while the screen shows unsaved edits.
    if (isDirty) { toast('warning', 'You have unsaved changes. Save the quote before scheduling a job.'); return; }
    // A section with no saved id (new, or re-created by a save whose reply had no section map) cannot be named.
    if (!sec.id) {
      toast('error', 'This section is not saved yet. Save the quote, then reload it if this message comes back, before scheduling a job from it.');
      return;
    }
    // U13 (#111): create_job_from_quote_section only inserts a job_fields row
    // `IF v_section.field_id IS NOT NULL` — a field-less section would silently
    // create a job with ZERO locations (no acres, nothing to apply chemicals on
    // or dispatch). Block here rather than let that job get created.
    if (!sec.field_id) {
      toast('error', 'Select a Field for this section before scheduling a job. A job needs a location to apply chemicals on and to dispatch.');
      return;
    }
    if (plansOnZeroAcres(sec.items)) {
      toast('error', 'This section has a rate but no acres. Add the acres and save before scheduling a job.');
      return;
    }
    setSchedulingJobSectionKey(sectionKey);
    // A late reply must not toast on, or touch, another booking this screen has moved to.
    const shownAtStart = shownQuoteIdRef.current;
    // Leaving and reopening the same booking reloads it; that newer visit reads its own job badge.
    const loadAtStart = quoteLoadSerialRef.current;
    const sameVisit = () => shownQuoteIdRef.current === shownAtStart && quoteLoadSerialRef.current === loadAtStart;
    try {
      const idemKey = scheduleJobIdem.getKey();
      const { data, error } = await supabase.rpc('create_job_from_quote_section', {
        p_quote_id: quoteId,
        p_section_id: sec.id,
        p_performed_by: profile.id,
        p_idempotency_key: idemKey,
      });
      if (error) throw error;
      const result = assertRpcResult<{ job_id: string }>(data, 'create_job_from_quote_section');
      scheduleJobIdem.resetKey();
      // U13 (#111): record the badge immediately (no reload needed) + it also
      // hides the "Schedule Job" button for this section (the RPC would reject
      // a second job for the same section anyway — this makes that visible
      // BEFORE the user clicks, instead of via an error toast).
      setSectionJobs((prev) => ({ ...prev, [sec.id as string]: { id: result.job_id, job_number: '(new)', status: 'scheduled' } }));
      // #3866 (Mason, 2026-12-14): the booking's rep may schedule without the Job Schedule page;
      // such a user stays on the booking and is told the job number instead of opening a page they can't.
      if (canOpenJobs) {
        toast('success', `Job scheduled from "${sec.section_name}"`);
        navigate(`/jobs/${result.job_id}`);
      }
      const noNumber = () => {
        if (!canOpenJobs && sameVisit()) toast('success', `Job scheduled from "${sec.section_name}". Reload the booking to see its job number.`);
      };
      void (async () => {
        try {
          const { data: createdJob, error: createdJobError } = await supabase
            .from('jobs')
            .select('customer_id, job_number')
            .eq('id', result.job_id)
            .single();
          if (createdJobError) { noNumber(); return; }
          if (!canOpenJobs && sameVisit()) {
            setSectionJobs((prev) => (prev[sec.id as string]?.id === result.job_id ? { ...prev, [sec.id as string]: { ...prev[sec.id as string], job_number: createdJob.job_number } } : prev));
            toast('success', `Job ${createdJob.job_number} scheduled from "${sec.section_name}"`);
          }
          void warnIfOverCreditLimit(createdJob.customer_id, toast);
        } catch {
          // Non-blocking — the job is already committed and navigation has started.
          noNumber();
        }
      })();
    } catch (err: unknown) {
      if (hasRpcCode(err, RpcErrorCodes.JOB_QUOTE_UNIT_MISMATCH)) {
        toast('error', 'Job not scheduled. Match Price unit and quantity to each product’s stock unit. If the saved quantity unit is wrong, ask the office to review the line. Check the price and quantity before saving and resending changes.');
      } else {
        Sentry.captureException(err instanceof Error ? err : new Error(String(err)), { extra: { context: 'schedule_job_from_quote' } });
        toast('error', hasRpcCode(err, RpcErrorCodes.QUOTE_RESEND_REQUIRED) ? resendRequiredMessage(err)
          : hasRpcCode(err, RpcErrorCodes.QUOTE_NOT_YOUR_BOOKING) ? "Only this booking's rep or an admin can schedule a job from it."
          : sanitizeError(err));
      }
    }
    setSchedulingJobSectionKey(null);
  };


  // KI-190: a late reply for a booking this screen no longer shows must not touch it.
  useEffect(() => {
    currentQuoteIdRef.current = id;
    setDrawSnapshot(null);
  }, [id]);

  // Partial booking draw-down: open the modal with the per-product balance
  const openDrawDownModal = async () => {
    if (!id) return false;
    // Draw-down bills at this quote's locked prices, so a current-price stale guard
    // would be misleading and block the first click without protecting the customer.
    if (isDirty) {
      toast('warning', 'Save the quote before drawing down the booking');
      return false;
    }
    let loaded = false;
    setPendingDraw(loadPendingRetry(drawPendingName, isDrawRequest));
    setDrawSnapshot(null);
    setDrawLoading(true);
    setShowDrawModal(true);
    try {
      // KI-190: read the booking's version BEFORE its balance. A draw that lands in between
      // makes the server refuse (safe); the draw sends this version.
      const versionRes = await supabase.from('quotes').select('id, row_version').eq('id', id).maybeSingle();
      if (versionRes.error) throw versionRes.error;
      const loadedRowVersion = readRowVersion((versionRes.data as { row_version?: unknown } | null)?.row_version);
      if (loadedRowVersion === null) throw new Error('The booking version could not be read');
      const [itemsRes, drawsRes, jobDrawsRes] = await Promise.all([
        supabase.from('quote_items').select('product_id, total_units_needed').eq('quote_id', id),
        supabase.from('quote_product_draws').select('product_id, quantity_drawn').eq('quote_id', id),
        // Layer 2 (§6.5): a job reservation also consumes the drawable booking, so the
        // modal's remaining MUST subtract job draws too — otherwise it shows too much
        // and lets the user submit an amount draw_down_quote now rejects as
        // BOOKING_OVERDRAWN. Fold job draws into `drawn` (order + job) so drawn +
        // remaining = booked, matching the server-side balance.
        supabaseUntyped.from('job_product_draws').select('product_id, quantity_drawn').eq('quote_id', id),
      ]);
      if (itemsRes.error) throw itemsRes.error;
      if (drawsRes.error) throw drawsRes.error;
      if (jobDrawsRes.error) throw jobDrawsRes.error;
      const drawnByProduct = new Map<string, number>();
      (drawsRes.data || []).forEach((d) => drawnByProduct.set(d.product_id, Number(d.quantity_drawn) || 0));
      (jobDrawsRes.data || []).forEach((d: { product_id: string; quantity_drawn: number | null }) =>
        drawnByProduct.set(d.product_id, (drawnByProduct.get(d.product_id) || 0) + (Number(d.quantity_drawn) || 0)));
      const bookedByProduct = new Map<string, number>();
      (itemsRes.data || []).forEach((it) => {
        if (!it.product_id) return;
        bookedByProduct.set(it.product_id, (bookedByProduct.get(it.product_id) || 0) + (Number(it.total_units_needed) || 0));
      });
      const rows = Array.from(bookedByProduct.entries())
        .filter(([, booked]) => booked > 0)
        .map(([productId, bookedSum]): DrawRow => {
          // Quantities are whole hundredths (S02); summing them as floats shows 333.34000000000003
          // and makes a typed 16.66 look 3.55e-15 over, so settle each figure to hundredths.
          const booked = Math.round(bookedSum * 100) / 100;
          const drawn = Math.round((drawnByProduct.get(productId) || 0) * 100) / 100;
          const product = products.find((p) => p.id === productId);
          // The quote is saved (checked above), so the screen's lines are the booked lines.
          const bookedLines = sections.flatMap((sec) => sec.items)
            .filter((it) => it.product_id === productId && (it.total_units_needed ?? 0) > 0);
          return {
            product_id: productId,
            product_name: product?.product_name || 'Unknown product',
            unit: product?.inventory_unit ?? null,
            booked,
            drawn,
            remaining: Math.max(Math.round((booked - drawn) * 100) / 100, 0),
            qty: '',
            bookedPrice: bookedLines.length ? bookedLines[bookedLines.length - 1].price_per_unit : null,
            todayPrice: product ? getQuoteTierPrice(product, tier) : null,
            extraPrice: 'today',
          };
        })
        .sort((a, b) => a.product_name.localeCompare(b.product_name));
      setDrawRows(rows);
      setDrawSnapshot({ quoteId: id, rowVersion: loadedRowVersion });
      loaded = true;
    } catch (error: unknown) {
      Sentry.captureException(error, { tags: { source: 'critical_action', action: 'draw_down_quote_load' } });
      toast('error', 'Failed to load the booking balance');
      setShowDrawModal(false);
    }
    setDrawLoading(false);
    return loaded;
  };

  // A "Draw from booking" link (the New Order page's open-booking notice) arrives with ?draw=1.
  // Once this booking and the product list have loaded, open the draw window once and drop the
  // flag, so a refresh or Back does not open it again. The window works exactly as from the menu.
  const drawRequested = new URLSearchParams(location.search).get('draw') === '1';
  const openDrawDownModalRef = useLatestRef(openDrawDownModal);
  const autoDrawHandledForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!drawRequested || !id || loading || installedLoadGeneration === 0 || !referenceDataReady) return;
    if (autoDrawHandledForRef.current === id) return;
    autoDrawHandledForRef.current = id;
    const otherParams = new URLSearchParams([...new URLSearchParams(location.search)].filter(([name]) => name !== 'draw')).toString();
    navigate({ pathname: location.pathname, search: otherParams ? `?${otherParams}` : '' }, { replace: true });
    if (canDraw) void openDrawDownModalRef.current();
    else toast('info', 'This quote is not an open booking, so there is nothing to draw from it.');
  }, [drawRequested, id, loading, installedLoadGeneration, referenceDataReady, canDraw, location.pathname, location.search, navigate, toast, openDrawDownModalRef]);

  // KI-190: close the draw dialog and ask for a reload of the whole booking.
  const openDrawReloadPrompt = (message: string) => {
    setShowDrawModal(false);
    quoteVersionRecoveryRequiredRef.current = true;
    staleSaveConflictScopeRef.current = NON_SAVE_RECOVERY;
    setStaleSaveOpen(true);
    toast('warning', message);
    setDrawing(false);
  };

  // KI-190: the server refused a draw because the booking is not at the version it carried.
  // The receipt check runs first, so this send ordered nothing.
  const handleDrawStaleWrite = (error: unknown, resend: boolean, drawScope: string, drawKey: string) => {
    if (resend) {
      // The first send under this key may still be on its way: keep the note, flagged for a
      // hand check that blocks new draws until the rep has looked.
      markPendingRetryForCheck(drawPendingName);
    } else {
      clearDrawNotes(drawKey);
      drawDownIdem.resetKeyFor(drawScope);
    }
    // A late reply for a booking this screen no longer shows changes nothing else here.
    if (currentQuoteIdRef.current !== drawScope) { setDrawing(false); return; }
    const kept = loadPendingRetry(drawPendingName, isDrawRequest);
    setPendingDraw(kept ? { ...kept, expired: resend } : null);
    if (resend) {
      openDrawReloadPrompt('This retry was refused because the booking changed. The first attempt may still go through, so check the orders on this booking before drawing again.');
      return;
    }
    const detail = rpcCodeDetail(error, RpcErrorCodes.QUOTE_STALE_WRITE)?.replace(/^[:\s]+/, '') ?? '';
    openDrawReloadPrompt(detail
      ? detail.charAt(0).toUpperCase() + detail.slice(1)
      : 'This booking changed since you opened it. Nothing was ordered. Reload to see what is left and the prices, then try again.');
  };

  // `resume` re-sends a draw whose reply never came, exactly as it was sent and with its key, so the
  // server returns the order it already made or makes it once (S14).
  const handleDrawDown = async (resume?: PendingRetry<DrawRequestLine[]>) => {
    if (!id) return;
    let drawPayload: DrawRequestLine[];
    if (resume) {
      drawPayload = resume.request;
    } else {
      const draws = drawRows
        .map((r) => ({ ...r, quantity: parseFloat(r.qty) || 0 }))
        .filter((d) => d.quantity > 0);
      if (draws.length === 0) {
        toast('warning', 'Enter a quantity for at least one product');
        return;
      }
      const closed = draws.find((d) => d.remaining <= 0);
      if (closed) {
        toast('error', `${closed.product_name}: nothing left on this booking`);
        return;
      }
      // S02: bookings are saved to 0.01, so a finer draw (333.333) would leave a remainder nothing can draw.
      // Read from the typed text, not the float: 333.33 * 100 is not exactly 33333.
      const tooFine = draws.find((d) => !/^\d*(\.\d{0,2})?$/.test(d.qty.trim()));
      if (tooFine) {
        toast('error', `${tooFine.product_name}: use at most 2 decimal places (for example 333.33), the same as the booking.`);
        return;
      }
      // The price choice is sent only for a quantity over what is left, so every other draw
      // is the same request as before.
      drawPayload = draws.map((d) => ({
        product_id: d.product_id,
        quantity: d.quantity,
        ...(d.quantity > d.remaining ? { extra_price: d.extraPrice } : {}),
      }));
    }
    setDrawing(true);
    // One key per quote: the server binds this key to its request, so edited details after a lost reply are refused with the committed result (a re-entered quantity can newly exceed what is left).
    // A key kept from before a reload wins over a fresh one, for the same reason (S14).
    const drawScope = id ?? '';
    const kept = loadPendingRetry(drawPendingName, isDrawRequest);
    // Past the receipt's lifetime (or with its receipt refused) the server can no longer tell whether
    // that draw was made, so any send could make a second order: refuse until the rep has checked.
    if (kept?.expired || (resume && kept?.key !== resume.key)) {
      setPendingDraw(kept);
      setDrawing(false);
      toast('error', 'An earlier draw from this booking did not finish, may have gone through, and can no longer be finished safely. Check the orders on this booking first.');
      return;
    }
    const drawKey = resume?.key ?? kept?.key ?? drawDownIdem.getKeyFor(drawScope);
    // An earlier send with this key got no reply, so it may have made the order.
    const earlierUnresolved = kept?.key === drawKey;
    // KI-190: the dialog's balance belongs to drawSnapshot; its booked prices come from this
    // screen. For a fresh draw both must be the same booking version, or the rep would order
    // against terms they never saw: reload first, before any retry note exists. A resend of an
    // earlier draw skips this: the server returns that draw's order if it went through, and
    // checks the version itself if it didn't.
    const drawVersion = drawSnapshot?.quoteId === id ? drawSnapshot.rowVersion : null;
    if (!resume && !earlierUnresolved
        && (drawVersion === null || drawVersion !== quoteRowVersionRef.current)) {
      openDrawReloadPrompt('This booking changed since you opened it. Nothing was ordered. Reload to see what is left and the prices, then try again.');
      return;
    }
    // Without the note, a lost reply could not be finished after a reload, and a fresh key could draw twice.
    if (!savePendingRetry(drawPendingName, drawKey, drawPayload)) {
      setDrawing(false);
      toast('error', 'This browser could not keep a safety note for the draw from booking, so it was not sent. Allow this site to store data, or use another browser, then try again.');
      return;
    }
    // The version this send carries: a fresh draw's dialog version, or the version kept with
    // the earlier send under this key (none for a note from before KI-190: the server then
    // returns that draw's order if it went through, and refuses it if not).
    const keptVersion = loadPendingRetry(drawVersionPendingName, isRowVersionNote);
    const sendVersion = resume || earlierUnresolved
      ? (keptVersion?.key === drawKey ? keptVersion.request : null)
      : drawVersion;
    if (!resume && !earlierUnresolved && sendVersion !== null
        && !savePendingRetry(drawVersionPendingName, drawKey, sendVersion)) {
      // Without it a lost reply could only be resent with no version: don't send.
      clearDrawNotes(drawKey);
      setDrawing(false);
      toast('error', 'This browser could not keep a safety note for the draw from booking, so it was not sent. Allow this site to store data, or use another browser, then try again.');
      return;
    }
    try {
      const { data, error } = await runWithBelowCostApproval((reason) => supabaseUntyped.rpc('draw_down_quote', withBelowCostReason('draw_down_quote', {
        p_quote_id: id,
        p_draws: drawPayload,
        p_performed_by: profile!.id,
        p_idempotency_key: drawKey,
        // KI-190: the booking version the dialog was prepared from. A booking that another
        // draw or an edit changed since is refused (QUOTE_STALE_WRITE), as Whole Convert does.
        p_expected_row_version: sendVersion,
      }, reason)));
      if (error) throw error;
      const result = assertRpcResult<{ status: string; order_id?: string; order_number?: string; warnings?: string[]; fully_drawn?: boolean; extra_order_id?: string; extra_order_number?: string }>(data, 'draw_down_quote');
      drawDownIdem.resetKeyFor(drawScope);
      clearDrawNotes(drawKey);
      setPendingDraw(null);
      toast('success', `Order ${result.order_number || ''} created${result.fully_drawn ? '. Booking fully drawn' : '. Booking stays open'}`
        + (result.extra_order_number ? `. The amount over the booking is order ${result.extra_order_number}.` : ''));
      if (result.warnings && result.warnings.length > 0) {
        result.warnings.forEach((w) => toast('warning', `Inventory: ${w}`));
      }
      trackBusinessEvent('quote_drawn_down', {
        message: `Booking draw → Order ${result.order_number || ''}`,
        data: { orderId: result.order_id ?? '', orderNumber: result.order_number ?? '', quoteId: id },
      });
      sendOrderConfirmedEmail(result.order_id!);
      if (result.extra_order_id) sendOrderConfirmedEmail(result.extra_order_id);
      setIsDirty(false);
      setShowDrawModal(false);
      skipUnsavedPromptRef.current = true;
      navigate(`/orders/${result.order_id}`);
    } catch (error: unknown) {
      // The server answered and wrote nothing (or the rep cancelled the below-cost approval), so
      // there is no lost reply to finish: forget the kept draw. Only a missing reply keeps it, and
      // so does an earlier lost reply: some refusals (cutover, sign-in) come before the receipt
      // check, so refusing this send says nothing about whether that earlier one made the order.
      if ((isBelowCostApprovalHandledError(error) || isDefinitiveRpcRejection(error)) && !earlierUnresolved) {
        clearDrawNotes(drawKey);
        setPendingDraw(null);
      }
      if (isBelowCostApprovalHandledError(error)) {
        setDrawing(false);
        return;
      }

      // A retained draw key is bound to one actor and one exact set of draw
      // quantities. A binding refusal performed no work for THIS request and
      // makes that key permanently unusable, so retire it before the operator
      // tries again. If the receipt identifies an earlier committed order,
      // open that order rather than suggesting a second draw.
      const bindingRejection = getIdempotencyBindingRejection(error);
      if (bindingRejection) {
        drawDownIdem.resetKeyFor(drawScope);
        // A receipt under this key (refused as damaged, missing or for other quantities) means an
        // earlier send may have made an order: keep the note, flagged for a hand check, which blocks
        // new draws until the rep confirms. Another user's key says nothing was made here.
        if (bindingRejection === 'actor') {
          clearDrawNotes(drawKey);
        } else {
          markPendingRetryForCheck(drawPendingName);
        }
        // Flagged here too, so a failed storage write cannot bring back "Finish it" on this screen;
        // after a reload, finishing re-sends the same key and the server refuses it again.
        const keptAfter = loadPendingRetry(drawPendingName, isDrawRequest);
        setPendingDraw(keptAfter && bindingRejection !== 'actor' ? { ...keptAfter, expired: true } : keptAfter);
        const committedResult = bindingRejection === 'intent'
          ? getIdempotencyMismatchResult(error, 'draw_down_quote')
          : null;
        const committedOrderId = typeof committedResult?.order_id === 'string'
          && committedResult.order_id.length > 0
          ? committedResult.order_id
          : null;

        if (committedOrderId) {
          clearDrawNotes(drawKey);
          setPendingDraw(null);
          setShowDrawModal(false);
          toast('warning', 'An earlier attempt with this retry already created an order. No new draw was made. Opening that order now.');
          navigate(`/orders/${committedOrderId}`);
          setDrawing(false);
          return;
        }

        if (bindingRejection !== 'intent') {
          Sentry.captureException(error instanceof Error ? error : new Error(String(error)), {
            tags: { source: 'critical_action', action: `draw_down_quote_${bindingRejection}_mismatch` },
          });
        }
        if (bindingRejection === 'intent') {
          setShowDrawModal(false);
          toast('warning', 'That retry key was already used, but its prior outcome could not be opened. Nothing new was drawn. Check Orders for this booking before drawing again.');
          setDrawing(false);
          return;
        }
        const balanceReloaded = await openDrawDownModal();
        const recoveryStep = balanceReloaded
          ? 'The booking balance was reloaded; try again.'
          : 'The booking balance could not be reloaded; refresh the page and check Orders before drawing again.';
        toast('warning', bindingRejection === 'actor'
          ? `That retry belongs to another signed-in user, so nothing new was drawn. ${recoveryStep}`
          : `The database could not confirm this retry outcome, so nothing was drawn now. ${recoveryStep}`);
        setDrawing(false);
        return;
      }

      // KI-190: the booking changed since this screen loaded it, and nothing was ordered.
      // Reload the whole quote (balance and booked prices) before another draw.
      if (hasRpcCode(error, RpcErrorCodes.QUOTE_STALE_WRITE)) {
        handleDrawStaleWrite(error, Boolean(resume || earlierUnresolved), drawScope, drawKey);
        return;
      }

      Sentry.captureException(error, { tags: { source: 'critical_action', action: 'draw_down_quote' } });
      const errObj = error as Record<string, unknown> | null;
      const errMsg = (error instanceof Error ? error.message : null)
        || (errObj && typeof errObj.message === 'string' ? errObj.message : null)
        || (errObj && typeof errObj.details === 'string' ? errObj.details : null)
        || 'Could not draw from booking';
      // Friendly mapping for the booking guards — UX parity with the convert
      // path (2026-06-10 error-prevention review §3 LOW). BOOKING_PARTIALLY_DRAWN
      // can't fire here: draw_down_quote IS the partial path.
      const authError = rpcAuthErrorMessage(error);
      if (authError) {
        toast('error', authError);
      } else if (hasRpcCode(error, RpcErrorCodes.INSUFFICIENT_ROLE)) {
        toast('error', 'Only active administrators and sales representatives can draw from bookings.');
      } else if (hasRpcCode(error, RpcErrorCodes.BOOKING_OVERDRAWN)) {
        // The server message already names the product and remaining balance
        // (e.g. another draw landed from a second tab) — surface it as-is.
        toast('error', errMsg);
      } else if (hasRpcCode(error, RpcErrorCodes.BOOKING_CLOSED)) {
        toast('error', 'This booking is closed. You can draw only from a booked or revised quote.');
      } else if (hasRpcCode(error, RpcErrorCodes.EMPTY_DRAW)) {
        toast('warning', 'Enter a quantity for at least one product');
      } else if (hasRpcCode(error, RpcErrorCodes.BOOKING_QUANTITY_INVALID)) {
        toast('error', errMsg);
      } else if (hasRpcCode(error, RpcErrorCodes.BOOKING_PRODUCT_INVALID)) {
        toast('error', 'A draw line has an invalid product reference. Refresh the booking and try again.');
      } else if (hasRpcCode(error, RpcErrorCodes.BOOKING_QUANTITY_PRECISION)) {
        toast('error', 'Use at most 2 decimal places for each quantity (for example 333.33), the same as the booking.');
      } else if (hasRpcCode(error, RpcErrorCodes.QUOTE_RESEND_REQUIRED)) {
        toast('error', resendRequiredMessage(error));
      } else if (hasRpcCode(error, RpcErrorCodes.BOOKED_PRICE_REQUIRED)) {
        // Server message names the product and says what to fix — surface as-is.
        toast('error', errMsg);
      } else if (hasRpcCode(error, RpcErrorCodes.COST_BASIS_REQUIRED)) {
        // This one carries only a product id, which means nothing to an
        // operator — say what to do instead. Cost is NOT editable here: this
        // page only displays item.current_cost. The quote-time cost snapshot
        // is stamped from the product when a line is inserted and is immutable
        // after that, so the repair is to fix the product, then rebuild the
        // line (CodeRabbit PR #404 — a reload alone changes nothing).
        toast('error', 'A booked product on this quote has no cost recorded. Set the cost on the product under Products, then remove and re-add that line on this quote and save it, then draw from booking again.');
      } else if (hasRpcCode(error, RpcErrorCodes.DRAW_ALLOCATION_MISMATCH)) {
        // Safety net, not an operator mistake: the draw refused rather than
        // billing units it could not match to a booked price.
        toast('error', `${errMsg}. Nothing was drawn. Check the quote's booked quantities, then try again.`);
      } else {
        toast('error', errMsg);
      }
    }
    setDrawing(false);
  };

  const handleConvertToOrder = async () => {
    if (quoteVersionRecoveryRequiredRef.current) {
      staleSaveConflictScopeRef.current = NON_SAVE_RECOVERY;
      setStaleSaveOpen(true);
      toast('error', 'The order was not created. Reload the quote, then draw the whole booking again.');
      return;
    }
    // Guardrail: check for stale quote before converting
    if (quoteCreatedAt) {
      const fresh = checkStaleQuote(quoteCreatedAt);
      if (!fresh && !staleWarning?.dismissed) return;
    }

    // Duplicate order warning: check for recent orders for same customer
    if (customerId) {
      // Lock the form (and the confirm dialog's Cancel) from the click: this handler converts
      // from the quote as it is now, so nothing may change or be cancelled during the lookup.
      setConverting(true);
      try {
        const sevenDaysAgo = localDatePlusDays(-7);
        const { data: recentOrders } = await supabase
          .from('orders')
          .select('order_number, order_date')
          .eq('customer_id', customerId)
          .is('deleted_at', null)
          .gte('order_date', sevenDaysAgo)
          .order('order_date', { ascending: false })
          .limit(1);
        if (recentOrders && recentOrders.length > 0) {
          const recent = recentOrders[0];
          // eslint-disable-next-line react-hooks/purity -- runs inside the async handleConvertToOrder handler after an await, not during render
          const daysAgo = Math.ceil((Date.now() - new Date(recent.order_date + 'T00:00:00').getTime()) / 86400000);
          setDuplicateOrderMsg(`This customer already has order ${recent.order_number} from ${daysAgo} day(s) ago. Convert this quote to another order?`);
          setDuplicateOrderConfirmOpen(true);
          setConverting(false);
          return;
        }
      } catch { /* ignore — don't block conversion if check fails */ }
    }

    await executeConvertToOrder();
  };

  const executeConvertToOrder = async () => {
    setDuplicateOrderConfirmOpen(false);
    setConverting(true);
    setConfirmConvertOpen(false);

    // A partially-drawn booking must never be whole-converted. The RPC refuses it
    // (BOOKING_PARTIALLY_DRAWN); checking the draw ledger up front routes staff
    // to the Partial Order flow with a clearer message. Fail closed: if the
    // ledger can't be read, don't start the conversion.
    if (id) {
      try {
        const [orderDrawRes, jobDrawRes] = await Promise.all([
          supabase
            .from('quote_product_draws')
            .select('quantity_drawn')
            .eq('quote_id', id)
            .gt('quantity_drawn', 0)
            .limit(1),
          // Layer 2: a job reservation also makes the booking partially drawn —
          // whole conversion would re-order units a job already holds/bills (§6.5).
          // job_product_draws isn't in the generated types yet → untyped client.
          supabaseUntyped
            .from('job_product_draws')
            .select('quantity_drawn')
            .eq('quote_id', id)
            .gt('quantity_drawn', 0)
            .limit(1),
        ]);
        if (orderDrawRes.error) throw orderDrawRes.error;
        if (jobDrawRes.error) throw jobDrawRes.error;
        if ((orderDrawRes.data && orderDrawRes.data.length > 0) || (jobDrawRes.data && jobDrawRes.data.length > 0)) {
          toast('warning', 'This booking has already been partly drawn or has job reservations. Use "Choose amounts" under Draw from booking for what is left instead of drawing the whole booking.');
          setConverting(false);
          return;
        }
      } catch (error: unknown) {
        Sentry.captureException(error, { tags: { source: 'critical_action', action: 'convert_quote_draw_check' } });
        toast('error', 'Could not verify the booking balance. Please try again');
        setConverting(false);
        return;
      }
    }

    // convert_quote_to_order marks a sent or revised quote accepted in the same
    // transaction that creates its order, so the quote is never accepted without
    // one (KNOWN_ISSUES KI-12). Saving it as accepted first did exactly that when
    // the order then failed. Only unsaved edits are saved first, under the quote's
    // own status. An accepted quote is the recovery path: the RPC creates the
    // missing order or returns the existing one, with no whole-quote save.
    const savedId = isDirty && (status === 'sent' || status === 'revised')
      ? await saveQuote(status)
      : quoteId;
    if (!savedId) {
      setConverting(false);
      return;
    }
    // The edits are saved even if the conversion below is refused.
    if (isDirty) setIsDirty(false);

    try {
      // Atomic RPC: order creation + items + inventory prebooking + commissions
      const idemKey = convertQuoteIdem.getKey();
      const expectedRowVersion = quoteRowVersionRef.current;
      const { data, error } = await runWithBelowCostApproval((reason) => convertQuoteToOrderWithRowVersion(
        withBelowCostReason('convert_quote_to_order', {
          p_quote_id: savedId,
          p_performed_by: profile!.id,
          p_idempotency_key: idemKey,
          p_expected_row_version: expectedRowVersion,
        }, reason),
      ));

      if (error) throw error;

      convertQuoteIdem.resetKey();
      const result = data;
      if (!result.order_id) {
        throw new Error('Order conversion completed without an order ID');
      }
      const alreadyConverted = result.status === 'already_converted';
      if (alreadyConverted) {
        toast('info', 'The whole booking was already drawn. Opening the existing order.');
      } else {
        toast('success', `Order ${result.order_number || ''} created`);
      }
      const shouldFireConversionSideEffects = !alreadyConverted
        && !firedConvertSideEffects.current.has(result.order_id);
      if (shouldFireConversionSideEffects) {
        firedConvertSideEffects.current.add(result.order_id);
      }

      // Show any inventory warnings returned by the server.
      if (result.warnings && result.warnings.length > 0) {
        result.warnings.forEach((w) => toast('warning', `Inventory: ${w}`));
      }
      // A server replay for an accepted Quote returns the existing Order. Do
      // not emit creation telemetry, alerts, or customer email a second time.
      if (shouldFireConversionSideEffects) {
        trackBusinessEvent('quote_converted_to_order', {
          message: `Quote converted → Order ${result.order_number || ''}`,
          data: { orderId: result.order_id, orderNumber: result.order_number ?? '', quoteId: savedId },
        });
        notifyLargeOrder(result.order_id, result.order_number || '', selectedCustomer?.farm_name || 'customer', totals.totalPrice);
        // Wave A.2 / P1-7: send the customer "Order Confirmed" email at the
        // creation site (orders are born at status='confirmed' — there is no
        // transition to gate on). Fire-and-forget; helper swallows its own errors.
        sendOrderConfirmedEmail(result.order_id);

        // Phase 3.3: Credit limit check — warn (not block) if exceeded
        if (customerId) {
          try {
            const { data: creditCheck } = await supabase.rpc('check_customer_credit_limit', {
              p_customer_id: customerId,
            });
            const cl = assertRpcResult<{ exceeded?: boolean; farm_name?: string; outstanding_ar?: number; credit_limit?: number } | null>(creditCheck, 'check_customer_credit_limit');
            if (cl && cl.exceeded) {
              const fmtCl = (n: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(n);
              toast('warning', `Credit limit warning: ${selectedCustomer?.farm_name || 'Customer'} outstanding AR ${fmtCl(cl.outstanding_ar ?? 0)} exceeds limit ${fmtCl(cl.credit_limit ?? 0)}`);
              notifyCreditLimitExceeded(selectedCustomer?.farm_name || 'Customer', cl.outstanding_ar ?? 0, cl.credit_limit ?? 0, customerId);
            }
          } catch {
            // Non-blocking — credit limit check should not prevent navigation
          }
        }
      }

      // Bug #31 fix: Clear dirty state before navigate to prevent unsaved changes dialog
      setIsDirty(false);
      skipUnsavedPromptRef.current = true;
      navigate(`/orders/${result.order_id}`);
    } catch (error: unknown) {
      if (isBelowCostApprovalHandledError(error)) {
        setConverting(false);
        return;
      }
      Sentry.captureException(error, { tags: { source: 'critical_action', action: 'convert_quote_to_order' } });

      if (hasRpcCode(error, RpcErrorCodes.QUOTE_STALE_WRITE)
        || hasRpcCode(error, RpcErrorCodes.IDEMPOTENCY_PAYLOAD_CONFLICT)) {
        resetConvertAfterReloadRef.current = true;
        quoteVersionRecoveryRequiredRef.current = true;
        staleSaveConflictScopeRef.current = NON_SAVE_RECOVERY;
        setStaleSaveOpen(true);
        toast('warning', 'The quote changed while conversion was starting. Its order outcome was left untouched; reload and review before retrying.');
        setConverting(false);
        return;
      }

      // Lost-response-after-commit must not resurrect the booking (push-gate P1).
      let liveQuoteStatus: string | null = null;
      try {
        const { data: liveQuote, error: liveQuoteError } = await supabase
          .from('quotes')
          .select('status')
          .eq('id', savedId)
          .maybeSingle();
        if (liveQuoteError) throw liveQuoteError;
        liveQuoteStatus = liveQuote?.status ?? null;
      } catch {
        // A failed verification leaves the conversion outcome unknown. Do not
        // write a recovery status without proving the quote is still open.
      }

      if (liveQuoteStatus === 'accepted') {
        let createdOrderId: string | null = null;
        try {
          const { data: createdOrders, error: createdOrderError } = await supabase
            .from('orders')
            .select('id')
            .eq('quote_id', savedId)
            .is('deleted_at', null)
            .order('created_at', { ascending: false })
            .limit(1);
          if (createdOrderError) throw createdOrderError;
          createdOrderId = createdOrders?.[0]?.id ?? null;
        } catch (orderLookupError) {
          Sentry.captureException(orderLookupError, { tags: { source: 'read', action: 'find_order_after_committed_quote_convert' } });
        }

        if (createdOrderId) {
          toast('success', 'The order was created. Opening it');
          setIsDirty(false);
          skipUnsavedPromptRef.current = true;
          navigate(`/orders/${createdOrderId}`);
        } else {
          toast('warning', 'The quote was accepted, but its order could not be found. Check the Orders page');
          try {
            await fetchQuote(savedId);
          } catch (refetchError) {
            Sentry.captureException(refetchError, { tags: { source: 'read', action: 'refetch_quote_after_committed_convert' } });
          }
        }
        setConverting(false);
        return;
      }

      if (liveQuoteStatus === null) {
        // The conversion RPC is transactional, so a genuine failure leaves the
        // status unchanged. A recovery write is only safe after a successful
        // read proves the quote was not accepted.
        toast('warning', 'Could not verify the outcome. Check the Orders page before retrying. The quote status was left unchanged.');
        setConverting(false);
        return;
      }

      // Friendly mapping for the booking guards (server-side backstop for the
      // pre-check above — e.g. a draw landed from another tab mid-convert).
      if (hasRpcCode(error, RpcErrorCodes.BOOKING_PARTIALLY_DRAWN)) {
        toast('warning', 'This booking has already been partly drawn. Use "Choose amounts" under Draw from booking for what is left instead of drawing the whole booking.');
      } else if (hasRpcCode(error, RpcErrorCodes.BOOKING_CLOSED)) {
        toast('error', 'This booking is closed. You can draw only from a booked or revised quote.');
      } else if (hasRpcCode(error, RpcErrorCodes.QUOTE_RESEND_REQUIRED)) {
        toast('error', resendRequiredMessage(error));
      } else if (hasRpcCode(error, RpcErrorCodes.COST_BASIS_REQUIRED)) {
        // A line saved before quote-time costs were recorded has none. Convert no longer
        // re-saves the quote, so it is no longer stamped on the way (KI-12).
        toast('error', 'A line on this quote has no recorded cost. Revise the quote and save it, then draw the whole booking again.');
      } else {
      // Bug #30 fix: Extract error message from Supabase RPC error objects
      const errObj = error as Record<string, unknown> | null;
      const errMsg = (error instanceof Error ? error.message : null)
        || (errObj && typeof errObj.message === 'string' ? errObj.message : null)
        || (errObj && typeof errObj.details === 'string' ? errObj.details : null)
        || (errObj && typeof errObj.hint === 'string' ? errObj.hint : null)
        || 'Failed to create order';
      toast('error', errMsg);
      }
      // The conversion rolled back as a whole, so the quote keeps its status.
    }
    setConverting(false);
  };

  // U16b: one-step booking for a clean, saved draft. Mark Presented uses the
  // existing create_quote_version path (snapshot + sent), then the existing
  // conversion handler applies all stale/duplicate/draw-down guards. If the
  // first step succeeds but conversion fails, the quote stays sent, so staff can
  // retry with the normal Convert button.
  const handleBookAsOrder = async () => {
    setBookingAsOrder(true);
    try {
      if (quoteVersionRecoveryRequiredRef.current) {
        staleSaveConflictScopeRef.current = NON_SAVE_RECOVERY;
        setStaleSaveOpen(true);
        toast('error', 'The order was not created. Reload the quote, then try Book and draw all again.');
        return;
      }
      // A lost mark-sent response leaves the DB sent while the UI thinks draft —
      // resume the chain from the true state (push-gate P2).
      let alreadyMarkedSent = false;
      if (quoteId) {
        try {
          const { data: liveQuote, error: liveQuoteError } = await supabase
            .from('quotes')
            .select('status')
            .eq('id', quoteId)
            .maybeSingle();
          if (liveQuoteError) throw liveQuoteError;
          const liveStatus = liveQuote?.status;
          if (liveStatus === 'sent' || liveStatus === 'revised') {
            setStatus(liveStatus);
            alreadyMarkedSent = true;
          }
        } catch {
          // If the live-status check fails, continue with the existing flow.
        }
      }

      if (!alreadyMarkedSent) {
        const markedSent = await handleMarkPresented();
        if (!markedSent) {
          return;
        }
      }
      setConfirmBookAsOrderOpen(false);
      await handleConvertToOrder();
    } finally {
      setBookingAsOrder(false);
    }
  };

  // A parent's name or nickname finds its sizes (PAR-1).
  const { index: parentIndex } = useProductParents();
  const filteredProducts = useMemo(() => {
    const inCategory = products.filter((p) => matchesProductCategory(p.category, productCategory));
    if (!productQuery.trim()) return inCategory;
    const q = productQuery.toLowerCase();
    return inCategory.filter(
      (p) =>
        p.product_name.toLowerCase().includes(q) ||
        (p.sku && p.sku.toLowerCase().includes(q)) ||
        (p.category && p.category.toLowerCase().includes(q)) ||
        (p.vendor && p.vendor.toLowerCase().includes(q)) ||
        parentIndex.get(p.id)?.name.toLowerCase().includes(q) ||
        parentIndex.get(p.id)?.nickname?.toLowerCase().includes(q)
    );
  }, [parentIndex, products, productQuery, productCategory]);
  useEffect(() => {
    setProductRowCount(PRODUCT_PICKER_PAGE);
    if (productListRef.current) productListRef.current.scrollTop = 0;
  }, [productQuery, productCategory, productSearchOpen]);
  const productsLeft = Math.max(0, filteredProducts.length - productRowCount);

  const fmt = formatUSD; // quote math is dollar-denominated (not cents)

  const pct = (n: number) => `${n.toFixed(1)}%`; // net_margin is already stored as percentage

  // Save draft's disabled state, shared by the page's Save buttons, the preview's Save quote and Ctrl+S.
  // Also off while a template creates its draft: that draft replaces this page, so a save then would race it.
  const saveDraftDisabled = (!canEdit && isEditing) || (!isEditing && quoteNumberLoading) || (!isDirty && !saving) || creatingFromTemplate || autoSaving;
  // Ctrl+S / Cmd+S presses Save draft, only while that button is on screen and can be clicked.
  useSaveShortcut(handleSaveDraft, !loading && !(isEditing && id && installedQuoteId !== id && quoteLoadFailedId === id)
    && (!isEditing || canEdit) && !saveDraftDisabled && !saving && !converting);

  // An edit made during a save, mark-presented, order action or template draft would miss what was written.
  const formLocked = saving || converting || drawing || markingPresented || emailingGrower || bookingAsOrder || creatingFromTemplate;
  const readOnly = isEditing && !canEdit;
  const editLocked = formLocked || readOnly;
  // Scroll to a save problem and put the cursor in its box, once the form is unlocked again.
  useEffect(() => {
    const target = jumpTargetRef.current;
    if (!target || formLocked || revising) return;
    const elementId = target.kind === 'customer' ? 'quote-customer'
      : target.kind === 'commission' ? 'quote-commission-split'
      : target.kind === 'section' ? `quote-section-${target.sectionKey}`
      : `quote-line-${target.itemKey}`;
    const box = document.getElementById(elementId);
    if (!box) return;
    jumpTargetRef.current = null;
    const field = target.kind === 'line' ? box.querySelector<HTMLElement>(`[aria-label="${target.field}"]`)
      : target.kind === 'commission' ? box.querySelector<HTMLElement>('input, button')
      : null;
    box.scrollIntoView?.({ block: 'center' });
    (field ?? box).focus({ preventScroll: true });
  }, [jumpCount, formLocked, revising, collapsedSections, activeTab]);
  // Another rep can edit prices and booking confidence on a revised quote, but cannot add sections.
  const otherRepsQuote = isEditing && !isAdmin
    && (!profile?.id || loadedQuoteOwner?.quoteId !== id || loadedQuoteOwner?.createdBy !== profile.id);
  const planningLocked = editLocked || otherRepsQuote;

  const programQuoteId = id ?? draftInstanceId;
  const programQuoteContext = `${location.key}|${programQuoteId}|${quoteId ?? ''}|${quoteLoadCount}`;
  const canImportProgram = canEdit && !readOnly && !otherRepsQuote && !loading
    && (isEditing ? quoteId === id && installedQuoteId === id : !quoteNumberLoading);
  const activeProgramOpening = canImportProgram && cropProgramOpening?.quoteContext === programQuoteContext
    ? cropProgramOpening : null;
  const programSaveInProgress = formLocked || revising;
  // B4 (PR 1): the template and the rollover copy the SAVED quote, so unsaved or in-flight edits would be left out.
  const saveFirstReason = programSaveInProgress ? 'Wait for the save to finish.'
    : isDirty ? 'Save first. Your unsaved changes would be left out.' : null;

  // PR 6 auto-save (#3285): a saved, loaded draft this user may edit, with unsaved edits, while nothing else
  // saves or asks (so never during Send, Book or Schedule). Never a draft a spray job was made from: its save
  // re-syncs the job's stock, and auto-save never touches holds or orders.
  const autoSaveJobOff = isEditing && status === 'draft' && sections.some(hasLiveJob);
  // A save leaves out a line with no product yet, so auto-save waits rather than mark its typed values saved.
  const autoSaveEmptyLine = sections.some((sec) => sec.items.some((item) => !item.product_id));
  const autoSaveDue = (): boolean => {
    const ready: unknown[] = [isEditing, id, status === 'draft', quoteId === id, installedQuoteId === id, canEdit, isDirty,
      // Still loading: wait for the next tick rather than stop.
      referenceDataReady, unresolvedFieldIds.length === 0, quoteNumber];
    const busy: unknown[] = [loading, customerView, autoSaveJobOff, formLocked, revising, schedulingJobSectionKey,
      emailingGrower, statusActionLoading, staleSaveOpen, acresCheck, quoteVersionRecoveryRequiredRef.current,
      productsLoadFailed, customerId && !selectedCustomer, autoSaveEmptyLine,
      // Any open pop-up (preview and send, book, schedule, below-cost approval, leave-page) waits too.
      document.querySelector('[aria-modal="true"]')];
    return ready.every(Boolean) && !busy.some(Boolean);
  };
  const runAutoSave = async () => {
    const quoteAtTick = id;
    if (!quoteAtTick || autoSaveInFlightRef.current.has(quoteAtTick) || autoSavePausedRef.current || !autoSaveDue()) return;
    // PR 5's shared check: problems only show as a quiet line, never a toast, jump or list.
    if (saveProblemsNow().length > 0) { setAutoSaveNote({ kind: 'problems' }); return; }
    const routeAtTick = routeQuoteIdRef.current;
    const loadAtTick = quoteLoadSerialRef.current;
    // Read through a function: the save sets it while this awaits.
    const outcome = () => autoSaveOutcomeRef.current;
    const deferred = () => outcome() === 'deferred';
    const sameSession = () => mountedRef.current && routeQuoteIdRef.current === routeAtTick && quoteLoadSerialRef.current === loadAtTick;
    const stop = (kind: 'paused' | 'job') => {
      autoSavePausedRef.current = true;
      // A committed save whose reply asks for a reload (repriced lines, unconfirmed row version) says so.
      setAutoSaveNote({ kind: kind === 'paused' && quoteVersionRecoveryRequiredRef.current ? 'reload' : kind });
      // A sent request may have reached the database, so a form typed back to the old saved one stays unsaved.
      if (autoSaveInFlightEditRef.current !== null) cleanSnapshotRef.current = EDITED_DURING_AUTO_SAVE;
    };
    autoSaveInFlightRef.current.add(quoteAtTick);
    setAutoSavingFor(quoteAtTick);
    try {
      autoSaveOutcomeRef.current = 'refused';
      const saved = await saveQuote('draft', true);
      if (!sameSession()) return;
      if (saved && matchesAutoSaved(editSnapshot, autoSaveLatestEditRef.current)) {
        autoSaveSentRef.current = editSnapshot;
        setIsDirty(false);
        setAutoSaveNote({ kind: 'saved', at: new Date() });
      } else if (saved) {
        // Typed while it ran: saved up to the request, the rest waits for the next one.
        cleanSnapshotRef.current = EDITED_DURING_AUTO_SAVE;
        setAutoSaveNote({ kind: 'saved', at: new Date() });
      } else if (outcome() === 'job') {
        stop('job');
      } else if (!deferred()) {
        stop('paused');
      }
    } catch (err: unknown) {
      Sentry.captureException(err, { tags: { action: 'quote_auto_save' } });
      if (sameSession()) stop('paused');
    } finally {
      autoSaveInFlightRef.current.delete(quoteAtTick);
      if (mountedRef.current) setAutoSavingFor((current) => (current === quoteAtTick ? null : current));
      // A late reply after another quote (or a reload) opened leaves that session's typed-edit tracking alone (#3889).
      if (sameSession()) autoSaveInFlightEditRef.current = null;
    }
  };
  const autoSaveTickRef = useRef(runAutoSave);
  useLayoutEffect(() => {
    autoSaveTickRef.current = runAutoSave;
    autoSaveStillDueRef.current = (editAtTick) => mountedRef.current && editAtTick === editSnapshot && autoSaveDue();
    autoSaveLatestEditRef.current = editSnapshot;
  });
  useEffect(() => {
    const timer = window.setInterval(() => { void autoSaveTickRef.current(); }, AUTO_SAVE_MS);
    return () => window.clearInterval(timer);
  }, []);
  // Another quote, or a reload of this one, starts fresh.
  useEffect(() => {
    autoSavePausedRef.current = false;
    autoSaveSentRef.current = null;
    autoSaveInFlightEditRef.current = null;
    setAutoSaveNote(null);
  }, [id, quoteLoadCount]);
  const programDisabledReason = otherRepsQuote ? "Only the quote's rep or an admin can add sections from a program."
    : programSaveInProgress ? 'Wait for the save to finish.'
    : !canImportProgram ? 'Loading the quote…' : null;
  const programHint = programDisabledReason ?? (!customerId ? 'Choose the customer first.' : null);
  // PR 7: the section controls (name list, Add, Duplicate, Move, section acres) lock as the program
  // import does; the server refuses another rep's section changes (QUOTE_PRICE_ONLY_FOR_OTHER_REPS).
  const passLockReason = readOnly ? 'This quote cannot be edited.'
    : otherRepsQuote ? "Only the quote's rep or an admin can change sections."
    : programSaveInProgress ? 'Wait for the save to finish.'
    : schedulingJobSectionKey ? 'Wait for the job to be scheduled.'
    : !canImportProgram ? 'Loading the quote…' : null;
  const programRead = useLoad(activeProgramOpening?.key ?? null, async () => {
    const { data, error } = await supabase.from('app_settings').select('setting_value')
      .eq('setting_key', 'crop_programs').maybeSingle();
    if (error) throw error;
    return data?.setting_value ?? null;
  }, { report: { tags: { source: 'fetch', page: 'quote_builder', action: 'load_crop_programs' } } });
  // Check the committed opening and edit state even if an older Confirm handler is called.
  const programAppendRef = useRef<{
    opening: NonNullable<typeof activeProgramOpening>;
    starterKey: string | null;
    quoteId: string;
    customerId: string;
    tier: number;
  } | null>(null);
  const importedSectionToShow = useRef<string | null>(null);
  const restoreSectionsFocus = useRef(false);
  const closeCropProgram = useCallback(() => {
    programAppendRef.current = null;
    setCropProgramOpening(null);
  }, []);
  useEffect(() => {
    if (cropProgramOpening && !activeProgramOpening) {
      restoreSectionsFocus.current = true;
      closeCropProgram();
    }
  }, [cropProgramOpening, activeProgramOpening, closeCropProgram]);
  useEffect(() => {
    const importedKey = importedSectionToShow.current;
    if (!importedKey && !restoreSectionsFocus.current) return;
    if (loading || (isEditing && installedQuoteId !== id)) return;
    const target = document.getElementById(`quote-section-${importedKey ?? sections[0]?._key}`);
    if (!target) return;
    importedSectionToShow.current = null;
    restoreSectionsFocus.current = false;
    target.focus({ preventScroll: true });
    if (importedKey) target.scrollIntoView?.({ block: 'start' });
  }, [activeProgramOpening, id, installedQuoteId, isEditing, loading, sections]);
  // A duplicated or moved section: scroll to it and focus its name or card.
  useEffect(() => {
    const pending = focusSectionRef.current;
    if (!pending) return;
    const card = document.getElementById(`quote-section-${pending.key}`);
    if (!card) return;
    focusSectionRef.current = null;
    card.scrollIntoView?.({ block: 'start' });
    const target = pending.target === 'name' ? card.querySelector<HTMLInputElement>('input[aria-label="Section name"]') : card;
    target?.focus({ preventScroll: true });
  }, [sections]);

  useLayoutEffect(() => {
    programAppendRef.current = activeProgramOpening && !programSaveInProgress && tierApplied
      ? { opening: activeProgramOpening, starterKey: starterSectionKey, quoteId: programQuoteId, customerId, tier } : null;
    return () => { programAppendRef.current = null; };
  }, [activeProgramOpening, customerId, programQuoteId, programSaveInProgress, starterSectionKey, tier, tierApplied]);
  const confirmCropProgram = (result: QuoteProgramImportResult) => {
    const append = programAppendRef.current;
    const firstSection = result.sections[0];
    if (!firstSection || !append || append.opening !== activeProgramOpening || result.quoteId !== append.quoteId
      || result.customerId !== append.customerId || result.tier !== append.tier) return false;
    programAppendRef.current = null;
    importedSectionToShow.current = firstSection._key;
    setSections((prev) => appendQuoteProgramSections(prev, result.sections, append.starterKey));
    toast('success', `Added ${result.sections.length} ${result.sections.length === 1 ? 'section' : 'sections'} from ${result.programName}. Save the quote to keep them.`);
    return true;
  };

  if (loading) {
    return (
      <div className="animate-pulse space-y-4">
        <div className="h-10 bg-gray-200 rounded w-48" />
        <div className="h-64 bg-gray-200 rounded" />
        <div className="h-64 bg-gray-200 rounded" />
      </div>
    );
  }

  // The quote this URL names never loaded. An empty form would read as a quote with no lines,
  // and another quote's form left on screen would offer Close / Revert, which act on this
  // URL's quote while showing the other one's status (compliance review, PR #1073).
  if (isEditing && id && installedQuoteId !== id && quoteLoadFailedId === id) {
    return (
      <LoadFailedState
        title="This quote could not be loaded"
        onRetry={() => { setLoading(true); fetchQuote(id); }}
      />
    );
  }

  // Header actions (spec "Actions by state"). Each action keeps today's show and enable
  // conditions and handler; only where it sits changes.
  const primary = primaryAction({ isNew: !isEditing, status: currentStatus, unsentChange, canConvert, canDraw });
  const showSaveDraft = !isEditing || canEdit; // elsewhere Save draft was always disabled
  const showCreateOrder = isEditing && (canConvert || canDraw);
  const showRevise = isEditing && currentStatus === 'sent';
  const pdfVisible = primary === null && !isPhone; // closed quotes: Download PDF is the visible action
  const createOrderItems: ActionMenuItem[] = [
    {
      id: 'convert', label: 'Whole booking', icon: <ShoppingCart className="w-4 h-4" />,
      onAction: () => setConfirmConvertOpen(true),
      disabled: !canConvert || converting,
      disabledReason: canConvert ? undefined : 'Drawing the whole booking is available once the quote is booked (sent) or revised.',
    },
    {
      id: 'draw', label: 'Choose amounts…', icon: <PackageOpen className="w-4 h-4" />,
      onAction: () => { openDrawDownModal(); },
      disabled: !canDraw || drawLoading,
      disabledReason: canDraw ? undefined : 'Draw from booking is available once the quote is booked (sent) or revised.',
    },
  ];
  const moreItems: ActionMenuItem[] = [
    ...(!pdfVisible ? [{ id: 'pdf', label: 'Download PDF', icon: <Download className="w-4 h-4" />, onAction: handleDownloadPdf }] : []),
    {
      id: 'customer-view', label: customerView ? 'Leave customer view' : 'Customer view (hide costs)',
      icon: customerView ? <Eye className="w-4 h-4" /> : <EyeOff className="w-4 h-4" />,
      onAction: () => setCustomerView(!customerView),
    },
    ...(quoteId ? [{ id: 'template', label: 'Save as template', icon: <Copy className="w-4 h-4" />, onAction: () => setShowSaveTemplateModal(true),
      disabled: !!saveFirstReason, disabledReason: saveFirstReason ?? undefined }] : []),
    ...(quoteId ? [{ id: 'rollover', label: 'Roll over to next season', icon: <RotateCcw className="w-4 h-4" />, onAction: () => { rolloverOpeningRef.current += 1; setShowRolloverModal(true); },
      disabled: !!saveFirstReason, disabledReason: saveFirstReason ?? undefined }] : []),
    ...(isEditing && !!quoteId && currentStatus === 'draft' && !draftEditLocked && !isDirty ? [{
      id: 'book', label: 'Book and draw all', icon: <ShoppingCart className="w-4 h-4" />,
      onAction: () => setConfirmBookAsOrderOpen(true), disabled: bookingAsOrder || emailingGrower,
    }] : []),
    ...(canRevert ? [{
      id: 'revert', label: revertLabel, icon: <Undo2 className="w-4 h-4" />,
      onAction: () => { setRevertReason(''); setShowRevertModal(true); }, disabled: reverting,
    }] : []),
    // The phone top bar has no room for secondaries, so they join the menu there.
    ...(isPhone && showRevise ? [{ id: 'revise', label: revising ? 'Revising…' : 'Revise quote', icon: <Pencil className="w-4 h-4" />, onAction: () => withLevelReminder('Revise', () => { void handleReviseQuote(); }), disabled: revising }] : []),
    ...(isPhone && showCreateOrder && primary !== 'createOrder' ? createOrderItems.map((item) => ({ ...item, group: 'Draw from booking' })) : []),
    ...(canCloseApplied ? [{
      id: 'close-applied', label: 'Close as applied (we applied the product)', icon: <CheckCircle className="w-4 h-4" />, group: 'Close this booking',
      onAction: () => setConfirmCloseAppliedOpen(true), disabled: closingApplied,
    }] : []),
    ...(canCloseShort ? [{
      id: 'close-short', label: "Close short (grower won't take the rest)", icon: <PackageOpen className="w-4 h-4" />, group: 'Close this booking',
      onAction: () => setConfirmCloseShortOpen(true), disabled: closingShort,
    }] : []),
    ...(canDecline ? [{
      id: 'decline', label: 'Decline quote', icon: <XCircle className="w-4 h-4" />, danger: true,
      onAction: () => setConfirmDeclineOpen(true), disabled: statusActionLoading,
    }] : []),
    ...(canCancel ? [{
      id: 'cancel', label: 'Cancel quote', icon: <Ban className="w-4 h-4" />, danger: true,
      onAction: () => setConfirmCancelOpen(true), disabled: statusActionLoading,
    }] : []),
  ];
  const moreMenu = <ActionMenu label="More actions" items={moreItems} />;
  const createOrderMenu = (variant: 'primary' | 'secondary') => (
    <ActionMenu label="Draw from booking" items={createOrderItems} trigger={{ text: 'Draw from booking', variant, icon: <ShoppingCart className="w-4 h-4" /> }} />
  );
  const tall = 'h-11 md:h-10';
  const saveDraftButton = (className = '') => (
    <Button
      variant="secondary"
      icon={<Save className="w-4 h-4" />}
      onClick={handleSaveDraft}
      loading={saving || autoSaving}
      // Nothing to save until something changes: repeated clicks would only resend the same quote.
      disabled={saveDraftDisabled}
      title={!isDirty && !saving ? 'No changes to save' : undefined}
      className={`${tall} ${className}`}
    >
      {saving || autoSaving ? 'Saving…' : savesAsRevised ? 'Save changes' : 'Save draft'}
    </Button>
  );
  // The preview's send panel: an unsaved quote offers Save quote first, and Email says why it is off.
  const quoteUnsaved = !quoteId || isDirty;
  const previewNeedsSave = quoteUnsaved && showSaveDraft;
  // A new quote with no customer picked yet is told to save (which asks for the customer), not that an email is missing.
  const emailBlockedReason = (selectedCustomer || !quoteUnsaved) && !selectedCustomer?.email
    ? 'No email on file for this customer'
    : quoteUnsaved ? 'Save the quote before emailing it.'
      // After a save the preview rebuilds with the saved prices; Email waits so it never sits beside old ones.
      // A failed rebuild keeps the old preview with its warning, and Email builds its own PDF.
      : showPreviewModal && previewRebuild !== 'failed' && previewBuiltKey !== activePreviewKey ? 'Updating the preview…'
        : null;
  const previewButton = (variant: 'primary' | 'secondary') => (
    <Button variant={variant} icon={<Eye className="w-4 h-4" />} onClick={handlePreviewQuote} className={tall}>
      Preview &amp; send
    </Button>
  );
  const greenAction = primary === 'preview' && canSend
    ? previewButton('primary')
    : primary === 'createOrder' && showCreateOrder
      ? createOrderMenu('primary')
      : null;
  const statusBadge = isEditing && (
    <Badge normalCase dot variant={quoteBadgeVariant(currentStatus)}>{quoteStatusLabel(currentStatus)}</Badge>
  );
  const plannedChip = isPlanned && <Badge normalCase variant="warning">Planned</Badge>;
  const unsavedNote = isDirty && (
    <span className="inline-flex items-center gap-1.5 text-sm text-amber-800">
      <Clock className="w-4 h-4" aria-hidden="true" />
      Unsaved changes
    </span>
  );
  const autoSaveProblemCount = autoSaveNote?.kind === 'problems' && isDirty ? saveProblemsNow().length : 0;
  const autoSaveText = !isEditing || status !== 'draft' || !canEdit || customerView ? null
    : autoSaveJobOff || autoSaveNote?.kind === 'job' ? 'Auto-save is off: a job was scheduled from this quote.'
    : autoSaving ? 'Auto-saving…'
    : autoSaveNote?.kind === 'reload' ? 'Auto-save stopped: reload the quote.'
    : autoSaveNote?.kind === 'paused' && isDirty ? 'Auto-save stopped: press Save draft.'
    : autoSaveProblemCount > 0 ? notSavedMessage(autoSaveProblemCount)
    : autoSaveEmptyLine && isDirty ? 'Auto-save waits: pick a product for the new line.'
    : autoSaveNote?.kind === 'saved' && !isDirty ? `Auto-saved ${autoSaveNote.at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
    : null;
  const autoSaveNeedsAction = (autoSaveNote?.kind === 'paused' && isDirty) || autoSaveNote?.kind === 'reload' || autoSaveProblemCount > 0;
  // Only a line that asks for something is announced; "Saving…" and "Auto-saved" every 30 s would be noise.
  const autoSaveLine = (
    <span data-testid="quote-auto-save" className={`text-sm ${autoSaveNeedsAction ? 'text-amber-800' : 'text-secondary'}`}>
      <span role="status">{autoSaveNeedsAction || autoSaveText?.startsWith('Auto-save is off') ? autoSaveText : null}</span>
      <span aria-hidden="true">{autoSaveNeedsAction || autoSaveText?.startsWith('Auto-save is off') ? null : autoSaveText}</span>
    </span>
  );
  // A new quote's number, held until its first save.
  const pendingNumber = !isEditing && quoteNumber && <span className="text-secondary tabular-nums">{quoteNumber}</span>;
  const retryNumber = !isEditing && !quoteNumber && !quoteNumberLoading && (
    <Button variant="secondary" size="sm" icon={<RotateCcw className="w-4 h-4" />} onClick={generateQuoteNumber} className={tall}>
      Retry quote number
    </Button>
  );
  const subline = [
    selectedCustomer?.farm_name,
    `Tier ${tier}`,
    `Expires ${parseLocalDate(shownExpiry).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`,
  ].filter(Boolean).join(' · ');
  const title = isEditing ? (quoteNumber || 'Quote') : 'New quote';
  // Summary strip: the totals memo and the booking settlement, as the Totals and Settlement cards show them.
  const settlement = isEditing && canDraw && bookingSettlement?.found ? bookingSettlement : null;
  // Each tab shows exactly when its old card did.
  const tabAvailable: Record<string, boolean> = {
    products: true,
    balance: settlement !== null,
    last: staffSeesLastCharged && !!customerId && lastChargedLines.some((line) => !!line.productId),
    history: isEditing && savedVersionCount > 0,
  };
  // A tab that goes away while selected sends the page back to Products for good (not just for now).
  if (!tabAvailable[activeTab]) setActiveTab('products');
  const shownTab = tabAvailable[activeTab] ? activeTab : 'products';
  const settlementHasPrepay = (settlement?.prepay_remaining_cents ?? 0) > 0 || (settlement?.prepay_earmarked_cents ?? 0) > 0;
  const settlementEmpty = !settlementHasPrepay && (settlement?.lines?.length ?? 0) === 0;
  const productCount = sections.reduce((sum, sec) => sum + sec.items.length, 0);
  const bookedCents = settlement?.booked_cents ?? 0;
  const drawnPct = bookedCents > 0 ? Math.min(100, Math.max(0, Math.round(((settlement?.drawn_cents ?? 0) / bookedCents) * 100))) : 0;
  const summaryFigures: { label: string; value: ReactNode }[] = [{ label: 'Quote total', value: fmt(totals.totalPrice) }];
  if (!hideCost) {
    summaryFigures.push(
      { label: 'Total cost', value: fmt(totals.totalCost) },
      { label: 'Profit · margin', value: <>{fmt(totals.totalProfit)} <span className="text-[15px] font-medium text-secondary">· {totals.totalMarginPct.toFixed(1)}%</span></> },
    );
  }
  if (settlement) {
    summaryFigures.push(
      { label: 'Booked', value: formatCents(settlement.booked_cents ?? 0) },
      { label: 'Drawn', value: formatCents(settlement.drawn_cents ?? 0) },
      { label: 'Left to draw', value: formatCents(settlement.remaining_cents ?? 0) },
    );
  }
  const drawnBar = settlement && (
    <div role="progressbar" aria-label="Drawn of booked" aria-valuemin={0} aria-valuemax={100} aria-valuenow={drawnPct} className="h-1.5 rounded-full bg-cream-dark">
      <div className="h-1.5 rounded-full bg-crx-green" style={{ width: `${drawnPct}%` }} />
    </div>
  );
  // Desktop: one row of cells split by 1px rules. Phone: a stacked card.
  const summaryStrip = (
    <section aria-label="Summary" className={isPhone ? 'rounded-xl border border-gray-200 bg-white p-3.5' : 'overflow-hidden rounded-xl border border-gray-200 bg-gray-200'}>
      <dl className={isPhone ? 'flex flex-col gap-2' : 'flex flex-wrap gap-px'}>
        {summaryFigures.map((f, i) => (
          <div key={f.label} className={isPhone ? 'flex items-baseline justify-between gap-3' : 'flex flex-[1_1_10rem] flex-col gap-0.5 bg-white px-4 py-3.5'}>
            <dt className={`text-secondary ${isPhone && i > 0 ? 'text-sm' : 'text-[13px]'}`}>{f.label}</dt>
            {/* A dl item holds only dt/dd, so the desktop bar sits inside the dd. */}
            <dd className={`tabular-nums text-nav-dark ${isPhone && i > 0 ? 'text-sm font-medium' : 'text-[22px] font-semibold leading-tight'}`}>
              {f.value}
              {!isPhone && f.label === 'Left to draw' && <div className="mt-1.5">{drawnBar}</div>}
            </dd>
          </div>
        ))}
      </dl>
      {isPhone && drawnBar && <div className="mt-2.5">{drawnBar}</div>}
    </section>
  );
  const hasBottomBar = isPhone && (showSaveDraft || !!greenAction);
  // The shared component carries its own mb-4; the wrapper drops it inside the header.
  const thread = isEditing && threadOrders.length > 0 && (
    <div className="[&>div]:mb-0">
      <TransactionThread
        quoteId={quoteId || undefined}
        quoteNumber={quoteNumber || undefined}
        orders={threadOrders.map(o => ({ id: o.id, number: o.order_number }))}
        deliveries={threadOrders.flatMap(o => o.deliveries.map(d => ({ id: d.id, number: d.delivery_number })))}
        invoices={threadOrders.flatMap(o => o.invoices.map(i => ({ id: i.id, number: i.invoice_number })))}
        currentEntity="quote"
        currentEntityId={quoteId || undefined}
      />
    </div>
  );

  return (
    // Scroll margins keep a focused control clear of the sticky bars: TopBar + quote header above
    // (about 112 px on a phone, up to about 210 px on desktop), MobileBottomNav + bottom bar below (about 115 px).
    <div className="space-y-4 [&_:is(a,button,input,select,textarea,[role=spinbutton],[tabindex])]:scroll-mt-32 md:[&_:is(a,button,input,select,textarea,[role=spinbutton],[tabindex])]:scroll-mt-56 max-md:[&_:is(a,button,input,select,textarea,[role=spinbutton],[tabindex])]:scroll-mb-32">
      {isPhone ? (
        <>
          {/* top-14 = TopBar phone height (h-14); -mx-4 -mt-4 undo AppLayout main padding (p-4). */}
          <div data-testid="quote-header" className="sticky top-14 z-20 -mx-4 -mt-4 flex h-14 items-center gap-1 border-b border-gray-200 bg-white px-1">
            <Link to="/quotes" aria-label="Back to quotes" className="inline-flex h-11 w-11 items-center justify-center rounded-lg text-nav-dark">
              <ArrowLeft className="w-5 h-5" aria-hidden="true" />
            </Link>
            <h1 className="min-w-0 flex-1 truncate font-heading text-[22px] font-semibold text-nav-dark">{title}</h1>
            {canSend && (
              <button type="button" aria-label="Preview and send" onClick={handlePreviewQuote} className="inline-flex h-11 w-11 items-center justify-center rounded-lg text-nav-dark">
                <Eye className="w-5 h-5" aria-hidden="true" />
              </button>
            )}
            {moreMenu}
          </div>
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              {pendingNumber}
              {statusBadge}
              {plannedChip}
              {unsavedNote}
              {autoSaveLine}
              {retryNumber}
            </div>
            {selectedCustomer?.farm_name && <span className="text-base font-semibold text-nav-dark break-words">{selectedCustomer.farm_name}</span>}
          </div>
          {thread}
        </>
      ) : (
        // top-16 = TopBar height (md:h-16); -mx/-mt undo AppLayout main padding (p-4, lg:p-6). Not sticky on short landscape screens.
        <div data-testid="quote-header" className="[@media(min-height:600px)]:sticky top-16 z-20 -mx-4 -mt-4 lg:-mx-6 lg:-mt-6 flex flex-col gap-2.5 border-b border-gray-200 bg-cream/95 px-4 py-3.5 backdrop-blur lg:px-6">
          <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1">
            <Breadcrumbs items={[
              { label: 'Quotes', href: '/quotes' },
              { label: isEditing ? (quoteNumber || 'Quote') : 'New quote' },
            ]} />
            {thread}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-3">
            <div className="flex min-w-0 flex-col gap-0.5">
              <div className="flex flex-wrap items-center gap-2.5">
                <h1 className="font-heading text-3xl font-semibold leading-tight text-nav-dark">{title}</h1>
                {pendingNumber}
                {retryNumber}
                {statusBadge}
                {plannedChip}
                {unsavedNote}
                {autoSaveLine}
              </div>
              <p className="text-secondary">{subline}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {showRevise && (
                <Button variant="secondary" icon={<Pencil className="w-4 h-4" />} onClick={() => withLevelReminder('Revise', () => { void handleReviseQuote(); })} loading={revising} className={tall}>
                  Revise quote
                </Button>
              )}
              {canSend && primary !== 'preview' && previewButton('secondary')}
              {showSaveDraft && saveDraftButton()}
              {showCreateOrder && primary !== 'createOrder' && createOrderMenu('secondary')}
              {pdfVisible && (
                <Button variant="secondary" icon={<Download className="w-4 h-4" />} onClick={handleDownloadPdf} className={tall}>
                  Download PDF
                </Button>
              )}
              {greenAction}
              {moreMenu}
            </div>
          </div>
        </div>
      )}

      {summaryStrip}

      {/* Covers a stale warning left active when the convert-confirm modal closes; draw-down no longer raises it. */}
      {!confirmConvertOpen && (
        <GuardrailBanner warning={staleWarning} onDismiss={dismissStaleWarning} />
      )}

      {draftEditLocked && (
        <Notice tone="warn" icon={<Lock className="h-4.5 w-4.5" aria-hidden="true" />}>
          <span>{DRAFT_EDIT_PERMISSION_MESSAGE} You can still use available job actions.</span>
        </Notice>
      )}

      {isEditing && quoteId && (
        <RolloverClosePrompt quoteId={quoteId} quoteNumber={quoteNumber} status={currentStatus} userId={profile?.id || ''} />
      )}

      {isEditing && !canEdit && !draftEditLocked && currentStatus !== 'sent' && (
        <Notice tone="warn" icon={<Lock className="h-4.5 w-4.5" aria-hidden="true" />}>
          <span>This quote is in <strong>{quoteStatusLabel(currentStatus)}</strong> status and cannot be edited.</span>
        </Notice>
      )}

      {isEditing && currentStatus === 'sent' && !canEdit && (
        <Notice tone="info" icon={<Lock className="h-4.5 w-4.5" aria-hidden="true" />}>
          <span>This quote is booked (sent to the customer). Click <strong>Revise quote</strong> to make changes, then re-send.</span>
        </Notice>
      )}

      {isEditing && currentStatus === 'revised' && priceLocked && (lastSentVersion || unsentChange === 'unreadable') && (
        <Notice
          role="status"
          tone={unsentChange ? 'warn' : 'info'}
          icon={unsentChange ? <AlertTriangle className="h-4.5 w-4.5" aria-hidden="true" /> : <Lock className="h-4.5 w-4.5" aria-hidden="true" />}
          actions={<>
            <Button
              variant="secondary"
              size="sm"
              showChevron={false}
              onClick={applyTodaysPricesToAllLines}
              disabled={!canEdit || formLocked}
              className={tall}
            >
              Use today&apos;s prices
            </Button>
            {unsentChange && unsentChange !== 'unreadable' && lastSentVersion && (
              <Button
                variant="secondary"
                size="sm"
                showChevron={false}
                icon={<RotateCcw className="w-3.5 h-3.5" />}
                onClick={() => setConfirmRewindOpen(true)}
                disabled={formLocked}
                className={tall}
              >
                Rewind to version {lastSentVersion.version_number}
              </Button>
            )}
          </>}
        >
          <span>
            {unsentChange === 'unreadable' || !lastSentVersion
              ? 'The version last sent to the customer cannot be shown here.'
              : unsentChange === 'customer'
                ? `The customer changed after version ${lastSentVersion.version_number} was sent.`
                : unsentChange === 'prices'
                  ? `Prices or lines changed after version ${lastSentVersion.version_number} was sent.`
                  : `Prices stay as sent in version ${lastSentVersion.version_number} unless you change them.`}
          </span>
          <HelpTip
            text={unsentChange
              ? 'Send the revised quote to the customer before converting it, drawing from it or scheduling a job.'
              : 'A price you change applies without a re-send; a higher one needs the grower\u2019s OK. Quantity and note changes need no re-send.'}
          />
        </Notice>
      )}

      {customerView && (
        <Notice tone="brand" icon={<EyeOff className="h-4.5 w-4.5" aria-hidden="true" />}>
          <span className="font-medium">Customer view: cost, profit, and margin columns hidden</span>
        </Notice>
      )}

      {/* Booking settlement (roadmap #6c): open-booking position. Read-only. */}
      {isEditing && canDraw && bookingSettlementFailed && (
        <Card>
          <LoadFailedState
            title="The booking settlement could not be loaded"
            onRetry={() => setBookingSettlementAttempt((n) => n + 1)}
          />
        </Card>
      )}
      <fieldset disabled={editLocked} aria-busy={formLocked} className="space-y-4 min-w-0">
      {!id && quoteTemplates.length > 0 && (
        <div className="max-w-sm">
          <Dropdown
            label="Start from a template"
            value={null}
            placeholder="Blank quote"
            onChange={handleSelectTemplate}
            options={quoteTemplates.map((t) => ({ value: t.id, label: t.template_name }))}
            helper={!customerId && 'Select a customer first to use a template'}
            disabled={formLocked}
          />
        </div>
      )}

      {/* RAC controls ignore the disabled fieldset, so each one also takes editLocked. */}
      <Card>
        <h2 className="mb-4 font-heading text-xl font-semibold text-nav-dark">Details</h2>
        <div className="grid grid-cols-1 gap-x-5 gap-y-1 md:grid-cols-2 lg:grid-cols-4">
          <div className="md:col-span-2">
            <label htmlFor="quote-customer" className="block text-sm font-medium text-secondary mb-1">
              Customer
            </label>
            {/* Active customers only, as the old list loaded. */}
            <CustomerSearchPicker<QuoteCustomer>
              id="quote-customer"
              value={customerId}
              selectedLabel={selectedCustomer?.farm_name ?? ''}
              onSelect={handleCustomerChange}
              select={QUOTE_CUSTOMER_SELECT}
              placeholder="Select a customer..."
              ariaLabel="Customer"
              disabled={editLocked}
            />
            <div className="min-h-5">
              {customerLoadError && (
                <p role="alert" className="mt-1 text-sm text-red-600">{customerLoadError}</p>
              )}
              {fieldLoadError && unresolvedFieldIds.length > 0 && (
                <p role="alert" className="mt-1 text-sm text-red-600">{fieldLoadError}</p>
              )}
              {productsLoadFailed && (
                <p role="alert" className="mt-1 text-sm text-red-600">Products failed to load. Refresh the page before adding products or saving this quote.</p>
              )}
              {!customerView && selectedCustomer && <QuoteCreditStatus customerId={selectedCustomer.id} />}
            </div>
          </div>
          <div data-testid="tier-field">
            <Dropdown
              label="Pricing tier"
              value={String(tier)}
              onChange={(v) => applyTier(parseInt(v))}
              options={[1, 2, 3].map((n) => ({ value: String(n), label: `Tier ${n}` }))}
              disabled={editLocked}
            />
            {/* The note takes the Dropdown's empty helper line (mt-1 + min-h-5). */}
            {!customerView && tierMismatch && (
              <div className="-mt-5">
                <TierMismatchNote
                  tier={tier}
                  assignedTier={assignedTier}
                  acknowledged={tierChosen}
                  onUseAssigned={() => applyTier(assignedTier, true)}
                  onAcknowledge={(checked) => setTierChoice(checked ? tierChoiceKey(id, customerId, tier, assignedTier) : '')}
                />
              </div>
            )}
          </div>
          <div className="flex flex-col">
            <Dropdown
              label="Expires"
              value={chosenExpiryDate ? 'date' : 'season'}
              onChange={(v) => {
                const pickDate = v === 'date';
                pickedBeforeValidDaysRef.current = pickDate && !validDaysLoadedRef.current;
                setChosenExpiryDate(pickDate ? pickedExpiryStart(todayInBusinessTz(), quoteValidDays, seasonEnd) : null);
              }}
              options={[
                { value: 'season', label: `${parseLocalDate(seasonEnd).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })} (season end)` },
                { value: 'date', label: 'Pick a date' },
              ]}
              helper={!chosenExpiryDate && status !== 'draft' && 'A change applies when the quote is sent again.'}
              disabled={editLocked}
            />
            {chosenExpiryDate && (
              <DatePicker
                aria-label="Expiry date"
                value={chosenExpiryDate}
                minValue={todayInBusinessTz()}
                onChange={(v) => { pickedBeforeValidDaysRef.current = false; setChosenExpiryDate(v || seasonEnd); }}
                helper={status !== 'draft' && 'A change applies when the quote is sent again.'}
                disabled={editLocked}
              />
            )}
          </div>
          <div data-testid="sales-rep-field">
            <Dropdown
              label="Sales rep"
              value={staffLoad === 'ready' ? (shownRepId ?? NO_REP) : null}
              placeholder={staffLoad === 'failed' ? 'Sales reps unavailable' : 'Loading…'}
              onChange={pickRep}
              options={repOptions({ staff, currentIds: [shownRepId, quoteId ? savedRepId : null], isAdmin, self })}
              // The same wording and Retry link as New Order's Sales rep.
              helper={staffLoad === 'failed'
                ? (
                  <span className="flex items-center gap-x-2">
                    <span className="text-red-600">Couldn&apos;t load the sales reps.</span>
                    <button type="button" className="font-medium text-crx-green hover:underline focus-visible:underline focus-visible:outline-none" onClick={retryStaff}>Retry</button>
                  </span>
                )
                : staffLoad === 'loading' ? 'Loading sales reps…'
                  : canEdit && !isAdmin && !repEditable ? 'Only an admin can change the sales rep.'
                    : !shownRepId && (preparedBy ? `The PDF says prepared by ${preparedBy}.` : 'The PDF names no one.')}
              disabled={editLocked || !repEditable || staffLoad !== 'ready'}
            />
          </div>
        </div>
        <div className="mt-3 grid grid-cols-1 gap-x-5 gap-y-4 border-t border-cream-dark pt-4 lg:grid-cols-2">
          <div id="quote-commission-split" tabIndex={-1} className="min-w-0 scroll-mt-24">
            <CommissionSplitEditor
              label="Commission split"
              value={commissionSplit}
              onChange={(val) => {
                commissionSplitTouchedRef.current = true;
                commissionTouchSerialRef.current += 1;
                setSplitNote(null);
                putSplit(val);
              }}
              disabled={editLocked}
            />
            <QuoteSplitNote note={splitNote} />
          </div>
          <div className="flex items-start justify-between gap-3 self-start rounded-lg border border-gray-200 px-3.5 py-1">
            <Switch
              label="Planned program"
              description="Needed to schedule spray jobs. Stock is held by Firm sections."
              isSelected={isPlanned}
              onChange={setIsPlanned}
              isDisabled={formLocked || (!canEdit && isEditing)}
            />
            <HelpTip text="Turn on to schedule spray jobs from this booking. It no longer holds stock: Firm sections of a sent booking do. Set the Needed By date so you can forecast when product will move." className="mt-2" />
          </div>
          <label className="flex flex-col gap-1 text-sm font-medium text-secondary">
            Note at the top of the quote
            <textarea
              value={headerNotes}
              onChange={(e) => setHeaderNotes(e.target.value)}
              rows={2}
              className="w-full px-3 py-2 text-sm font-normal text-nav-dark border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
              placeholder="Notes visible at the top of the quote..."
            />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium text-secondary">
            Note at the bottom of the quote
            <textarea
              value={footerNotes}
              onChange={(e) => setFooterNotes(e.target.value)}
              rows={2}
              className="w-full px-3 py-2 text-sm font-normal text-nav-dark border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
              placeholder="Notes visible at the bottom of the quote (terms, disclaimers, etc.)..."
            />
          </label>
        </div>
      </Card>

      {rupWarnings.length > 0 && (
        <Notice tone="warn" icon={<AlertTriangle className="h-4.5 w-4.5" aria-hidden="true" />}>
          <div className="flex flex-col gap-1">
            {rupWarnings.map((w, i) => <p key={i}>{w}</p>)}
          </div>
        </Notice>
      )}

      </fieldset>

      <Tabs
        ariaLabel="Quote sections"
        activeKey={shownTab}
        onChange={setActiveTab}
        tabs={[
          {
            key: 'products',
            label: 'Products',
            count: productCount,
            content: (
              <fieldset disabled={formLocked} aria-busy={formLocked} className="min-w-0 space-y-4 pt-4">
      {sections.map((sec) => {
        const isCollapsed = collapsedSections.has(sec._key);
        // Item 4 (PR 7): product lines summed in exact cents, as the quote total.
        const sectionTotal = passTotal(sec.items);
        // F2 (PR 7): the pass's selling price per acre while building; never cost.
        const passRate = customerView ? null : sectionPassRate(sec);
        const commonAcres = passAcres(sec.items);
        const liveJob = hasLiveJob(sec);
        const sectionLockReason = passLockReason ?? (!referenceDataReady ? 'Products are still loading.' : null);
        const acresLockReason = sectionLockReason ?? (liveJob ? 'A scheduled job keeps these acres.' : null);
        // Move reprices nothing, so it does not wait for products.
        const moveReason = (direction: 'up' | 'down') => passLockReason ?? moveBlockedReason(sections, sec._key, direction, hasLiveJob, priceLocked);
        // A section note's box shows while it has a value (even '') or was opened by its Add or Clear link.
        // An empty box saves as no note. Remove closes it.
        const noteOpen = (field: SectionNoteField) => sec[field] != null || openSectionNotes.has(`${sec._key}:${field}`);
        const setNoteOpen = (field: SectionNoteField, open: boolean) => setOpenSectionNotes((prev) => {
          const next = new Set(prev);
          if (open) next.add(`${sec._key}:${field}`); else next.delete(`${sec._key}:${field}`);
          return next;
        });
        const noteId = (field: SectionNoteField) => `section-${field === 'section_header_notes' ? 'above' : 'below'}-note-${sec._key}`;
        const sectionNoteEditor = (field: SectionNoteField) => noteOpen(field) && (
          <SectionNoteEditor
            id={noteId(field)}
            where={field === 'section_header_notes' ? 'above' : 'below'}
            value={sec[field]}
            // Another rep's booking: Save refuses note changes, so the box is not editable.
            disabled={planningLocked}
            onChange={(value) => updateSectionField(sec._key, field, value)}
            onClear={() => { setNoteOpen(field, true); updateSectionField(sec._key, field, null); }}
            onRemove={() => { setNoteOpen(field, false); updateSectionField(sec._key, field, null); }}
          />
        );
        const addSectionNote = (field: SectionNoteField) => {
          setNoteOpen(field, true);
          // Focus once the textarea has rendered; never on a remount (collapse, tab switch).
          requestAnimationFrame(() => document.getElementById(`${noteId(field)}-input`)?.focus());
        };
        const addableNotes = customerView ? [] : SECTION_NOTE_FIELDS.filter((field) => !noteOpen(field));

        // Each line's controls are built once and laid out as a table row (1024 px and up) or a card.
        // What one line needs before its cells are drawn.
        const linePriceFacts = (item: LocalItem) => {
          const prod =
            item.product ||
            products.find((p) => p.id === item.product_id);
          const todayPrice = prod ? getTierPrice(prod, tier) : null;
          const todayPriceOffer = priceLocked && canEdit
            && todayPrice != null
            && Math.round(todayPrice * 100) !== Math.round(item.price_per_unit * 100)
            ? todayPrice
            : null;
          const sentState = priceLocked && lastSentVersion && item.product_id
            ? sentLineState(lastSentItems, priceLockLineOf(item))
            : null;
          const sentHint = sentState == null || !lastSentVersion
            ? null
            : sentState.kind === 'new'
              ? `New since version ${lastSentVersion.version_number}`
              : `Sent at ${formatCents(sentState.sentCents)}`;
          const costAlert = isAdmin ? undefined : costAlerts.get(savedLineIdByKey.get(item._key)?.id ?? '');
          const costHint = costAlert?.below_cost
            ? "Below today's cost: converting needs an admin's approval."
            : costAlert?.cost_rose ? 'Cost has gone up since this was quoted.' : null;
          return { prod, todayPrice, todayPriceOffer, sentState, sentHint, costAlert, costHint };
        };
        const lineProductFacts = (item: LocalItem, { prod }: ReturnType<typeof linePriceFacts>) => {
          const openPicker = () => {
            setProductSearchOpen({
              sectionKey: sec._key,
              itemKey: item._key,
            });
            setProductQuery('');
          };
          // Only from Last charged data already loaded for this customer and these products.
          const charged = lastCharged.state;
          const charge = staffSeesLastCharged && prod && charged.status === 'loaded' ? charged.byProduct.get(item.product_id) ?? null : undefined;
          const lastChargeText = charge === undefined
            ? null
            : charge
              ? `Last charged ${formatCents(charge.unit_price_cents)}${charge.unit_size ? ` / ${charge.unit_size}` : ''} on ${formatChargedOn(charge.charged_on)}`
              : 'First time for this customer';
          const defaultNote = prod ? preferredQuoteNotes(prod) : null;
          const noteEditing = editingLineNote === item._key;
          const allowNoUnit = prod?.product_form !== 'seed' && prod?.product_form !== 'each';
          const unitChoices = rateUnitOptionsForProduct(unitConversions, prod?.product_form, prod?.inventory_unit);
          // A unit the list no longer offers stays listed, so the line still shows what it holds.
          const unitOptions = (current: string | null, label: (unit: string) => string) => [
            ...(allowNoUnit ? [{ value: NO_UNIT, label: '--' }] : []),
            ...unitChoices.map((uc) => ({ value: uc.unit, label: label(uc.unit) })),
            ...(current && !unitChoices.some((uc) => uc.unit === current) ? [{ value: current, label: label(current) }] : []),
          ];
          return { openPicker, charged, charge, lastChargeText, defaultNote, noteEditing, allowNoUnit, unitChoices, unitOptions };
        };
        const lineFacts = (item: LocalItem) => {
          const priceFacts = linePriceFacts(item);
          // Mason, 2026-12-14 (#3815): a line's boxes open once it has a product, so nothing is typed in a unit the
          // product then changes. Save still lists a no-product line that holds values (filled before this).
          const noProduct = !item.product_id;
          return { ...priceFacts, ...lineProductFacts(item, priceFacts), noProduct, unitLocked: editLocked || noProduct };
        };
        type LineFacts = ReturnType<typeof lineFacts>;

        const lineProduct = (item: LocalItem, { prod, openPicker, lastChargeText, defaultNote, noteEditing }: LineFacts) => {
          const inventoryUnit = prod?.inventory_unit?.trim();
          return (
            <div className="min-w-0">
              {prod ? (
                <button
                  type="button"
                  onClick={openPicker}
                  className={`${LINK_HIT} text-left font-medium text-nav-dark break-words hover:text-crx-green`}
                >
                  {prod.product_name}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={openPicker}
                  aria-label="Select product"
                  className={`${LINK_HIT} inline-flex items-center gap-1 font-medium text-crx-green hover:underline`}
                >
                  <Search className="w-3.5 h-3.5" />
                  Select product
                </button>
              )}
              {prod && (
                <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-secondary" data-product-id={prod.id}>
                  {productMetaLine(prod) && <span className="min-w-0 break-words">{productMetaLine(prod)}</span>}
                  <PolicyBadge policy={normalizeReturnPolicy(prod.return_policy)} />
                  {prod.is_full_tote_only && <FullToteOnlyBadge />}
                </div>
              )}
              {prod && !customerView && (
                <QuoteLineAdjuvants epaRegistration={prod.epa_registration} rows={lineRegistrations.rows} lookup={lineRegistrations.lookup} />
              )}
              {item.suggested_rate && <p className="mt-0.5 text-xs text-secondary">Suggested {item.suggested_rate}</p>}
              {prod && !customerView && typeof prod.msrp_cents === 'number' && (
                <p className="mt-0.5 text-xs text-secondary">
                  MSRP {formatMsrp(prod.msrp_cents)}{inventoryUnit && ` / ${inventoryUnit}`}
                </p>
              )}
              {lastChargeText && <p className="mt-0.5 text-xs text-secondary">{lastChargeText}</p>}
              {lineNote(item, defaultNote, noteEditing)}
            </div>
          );
        };

        // A line's note: its editor while open, else the note and its Reset note link.
        const lineNote = (item: LocalItem, defaultNote: string | null, noteEditing: boolean) => (
            <>
              {noteEditing ? (
                <div className="mt-1.5">
                  <textarea
                    id={`line-note-${item._key}`}
                    value={item.notes || ''}
                    onChange={(e) => updateItem(sec._key, item._key, { notes: e.target.value || null })}
                    rows={2}
                    placeholder="Product notes..."
                    aria-label="Line note"
                    className="w-full text-base md:text-sm border border-gray-300 rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green resize-y"
                  />
                  <button
                    type="button"
                    onClick={() => setEditingLineNote(null)}
                    className={`${LINK_BOX} text-xs font-medium text-crx-green hover:underline`}
                  >
                    Done
                  </button>
                  {defaultNote && item.notes !== defaultNote && (
                    <button
                      type="button"
                      onClick={() => updateItem(sec._key, item._key, { notes: defaultNote })}
                      className={`${LINK_BOX} ml-3 text-xs font-medium text-crx-green hover:underline`}
                    >
                      Use default note
                    </button>
                  )}
                </div>
              ) : item.notes && (
                <p className="mt-1 text-xs italic text-secondary break-words">Note: {item.notes}</p>
              )}
              {!customerView && !lineNotesPrint && (noteEditing || item.notes) && (
                <p className="mt-0.5 text-xs text-secondary">Not on the PDF: the chosen layout has no Notes column.</p>
              )}
              {/* A deliberately blanked note stays blank; the open editor's "Use default note" restores it. */}
              {!noteEditing && defaultNote && item.notes?.trim() && item.notes !== defaultNote && (
                <button
                  type="button"
                  onClick={() => updateItem(sec._key, item._key, { notes: defaultNote })}
                  title="Reset to default"
                  className={`${LINK_BOX} text-xs font-medium text-crx-green hover:underline`}
                >
                  Reset note
                </button>
              )}
            </>
        );

        // The sent, cost and "Use today" hints under a line price.
        const linePriceHints = (item: LocalItem, { todayPriceOffer, sentHint, costAlert, costHint }: LineFacts) => (
          !customerView && (sentHint || todayPriceOffer != null || costHint) && (
            <div className="mt-1 flex flex-wrap items-center gap-x-1 text-xs">
              {sentHint && <span className="text-amber-700">{sentHint}</span>}
              {costHint && (
                <span className={costAlert?.below_cost ? 'text-red-600' : 'text-amber-700'}>{costHint}</span>
              )}
              {todayPriceOffer != null && (
                <>
                  {(sentHint || costHint) && <span aria-hidden="true" className="text-secondary">·</span>}
                  <button
                    type="button"
                    onClick={() => {
                      // A new choice: send it again even if an earlier one was saved.
                      const saved = savedLineIdsRef.current.get(item._key);
                      if (saved) saved.todayApplied = false;
                      useTierUndoRef.current.delete(item._key);
                      updateItem(sec._key, item._key, {
                        price_override: null,
                        use_todays_price: true,
                      });
                    }}
                    disabled={editLocked}
                    className={`${LINK_BOX} font-semibold text-crx-green hover:underline disabled:opacity-50`}
                  >
                    Use today {fmt(todayPriceOffer)}
                  </button>
                </>
              )}
            </div>
          )
        );
        const linePrice = (item: LocalItem, f: LineFacts) => {
          const { prod, noProduct } = f;
          return (
            <>
              <div className={`${UNIT_BOX} ${
                item.price_override != null
                  ? 'border-amber-400 bg-amber-50'
                  : 'border-gray-300 bg-white'
              }`}>
                <NumberBox
                  key={item.product_id}
                  value={item.price_per_unit || ''}
                  onText={(text) => {
                    const val = text ? parseFloat(text) : 0;
                    // A manual price is one that differs from what the line
                    // would otherwise take: its saved price on a sent quote,
                    // else today's tier price.
                    const basePrice = (prod ? lockedPriceFor(item, prod.id) : null)
                      ?? (prod ? getTierPrice(prod, tier) : 0);
                    const isOverride = Math.abs(val - basePrice) > 0.001;
                    updateItem(sec._key, item._key, {
                      price_override: isOverride ? val : null,
                      price_per_unit: val,
                    });
                  }}
                  aria-label="Price per unit"
                  disabled={noProduct}
                  // A stated $0 tier price shows as 0.00, not as a missing price.
                  placeholder={prod ? '0.00' : undefined}
                  className={UNIT_BOX_INPUT}
                  step="any"
                  min={0}
                />
                {/* Fixed: the price is per the unit the quantity is counted in (#3582). */}
                <span aria-label="Price unit" className={UNIT_LABEL}>
                  {item.price_unit ? `/ ${item.price_unit}` : '--'}
                </span>
              </div>
              {item.price_override != null && (
                <p className="mt-1 text-xs text-amber-800">
                  Set by hand ·{' '}
                  <button
                    type="button"
                    onClick={() =>
                      updateItem(sec._key, item._key, {
                        price_override: null,
                      })
                    }
                    title={priceLocked
                      ? 'Reset to the price saved on this line'
                      : `Reset to tier ${tier} price: ${fmt(prod ? getTierPrice(prod, tier) : 0)}`}
                    aria-label="Reset the manual price"
                    className={`${LINK_BOX} font-semibold text-crx-green hover:underline`}
                  >
                    Reset
                  </button>
                </p>
              )}
              {/* Early warning only: the database refuses this line on save (QUOTE_PRICE_MISSING) */}
              {!customerView && showsMissingTierPrice(item, prod, tier) && (
                <p role="status" className="mt-1 flex items-center gap-1 text-xs text-amber-800">
                  <AlertTriangle className="w-3 h-3 shrink-0" />
                  No tier {tier} price. Type one.
                </p>
              )}
              {!customerView && priceLocked && (() => {
                const raise = priceRaise(savedLineIdByKey.get(item._key), item);
                return raise && (
                  <label className="mt-1 flex items-start gap-1.5 text-xs text-amber-800">
                    <input
                      type="checkbox"
                      checked={item.grower_confirmed_cents === raise.toCents}
                      disabled={editLocked}
                      onChange={(e) => updateItem(sec._key, item._key, {
                        grower_confirmed_cents: e.target.checked ? raise.toCents : undefined,
                      })}
                      className="mt-0.5 h-4 w-4 shrink-0 accent-crx-green"
                    />
                    Grower agreed to {formatCents(raise.toCents)} (was {formatCents(raise.fromCents)})
                  </label>
                );
              })()}
              {linePriceHints(item, f)}
            </>
          );
        };

        // A hand-typed line with no rate has no $/acre: say what fills it (Mason, 2026-12-14).
        const linePerAcre = (item: LocalItem) => (item.price_per_acre == null && item.calc_mode === 'units_direct'
          ? 'Add a rate to show $/acre'
          : `${item.price_per_acre != null ? fmt(item.price_per_acre) : '–'} / acre`);
        const lineParts = (item: LocalItem, n: number) => {
          const f = lineFacts(item);
          const { prod, openPicker, allowNoUnit, unitOptions, noProduct, unitLocked } = f;
          const product = lineProduct(item, f);
          const rate = (
            <>
              <div className={`${UNIT_BOX} border-gray-300 bg-white`}>
                <input
                  type="number"
                  value={item.actual_rate ?? ''}
                  onChange={(e) => updateItem(sec._key, item._key, ratePatch(item, e.target.value))}
                  aria-label="Actual rate"
                  aria-describedby={rateNoteId(item, customerView)}
                  disabled={noProduct}
                  className={UNIT_BOX_INPUT}
                  step="any"
                  min={0}
                />
                <Dropdown
                  aria-label="Rate unit"
                  noHelperRow
                  value={item.rate_unit || (allowNoUnit ? NO_UNIT : null)}
                  onChange={(v) =>
                    updateItem(sec._key, item._key, {
                      rate_unit: v === NO_UNIT ? null : v || null,
                      rate_note: undefined,
                    })
                  }
                  options={unitOptions(item.rate_unit, (unit) => unit)}
                  placeholder="--"
                  disabled={unitLocked}
                  className={UNIT_SELECT}
                />
              </div>
              <RateNote item={item} hidden={customerView} />
              {item.oz_per_acre != null && (
                <p className="mt-1 text-xs text-secondary tabular-nums">{item.oz_per_acre.toFixed(2)} oz/acre</p>
              )}
            </>
          );
          const acres = (
            <LineAcres
              item={item}
              disabled={noProduct}
              onAcres={(value) => {
                forgetSectionAcres([item._key]);
                updateItem(sec._key, item._key, {
                  acres: value,
                  acres_source: 'typed',
                  acres_prefill: undefined,
                  acres_confirmed: undefined,
                  // A hand-typed quantity stays until the rep presses Refigure (Mason, 2026-12-14).
                  calc_mode: item.calc_mode === 'units_direct' ? 'units_direct' : 'rate_acres',
                });
              }}
            />
          );
          const quantity = (
            <>
              <div className={`${UNIT_BOX} ${
                item.calc_mode === 'units_direct'
                  ? 'border-crx-green bg-crx-green-tint'
                  : 'border-gray-300 bg-white'
              }`}>
                <NumberBox
                  key={item.product_id}
                  value={item.total_units_needed ?? ''}
                  onText={(text) => typeQuantity(sec._key, item, prod, text)}
                  aria-label="Quantity"
                  disabled={noProduct}
                  className={UNIT_BOX_INPUT}
                  step="any"
                  min={0}
                />
                {prod?.inventory_unit && <span className={UNIT_STRIP}>{prod.inventory_unit}</span>}
              </div>
              <HandTypedQuantityNote
                item={item}
                locked={editLocked}
                canRefigureQty={!acresLockReason && canRefigureQty(item, prod)}
                acresLocked={!!acresLockReason}
                canRefigureAcres={acresToRefigure(sec, item._key).size > 0}
                onRefigureQty={() => updateItem(sec._key, item._key, { calc_mode: 'rate_acres', rate_unit: item.rate_unit?.trim() || null, rate_note: undefined })}
                onRefigureAcres={() => refigureAcres(sec._key, item._key)}
              />
            </>
          );
          const price = linePrice(item, f);
          // Admin only, never in Customer view (hideCost): cost when quoted beside today's, then profit and margin.
          const cost = !hideCost && (
            <div>
              <QuoteLineCost
                quotedCost={item.current_cost}
                // A line not yet quoted (new, or switched to another product)
                // already shows today's cost.
                todayCost={holdsQuotedCost(item, item.product_id, savedLineIdByKey.get(item._key))
                  ? prod?.current_cost ?? null
                  : null}
                pricePerUnit={item.price_per_unit}
              />
              <div className="mt-0.5 font-medium text-crx-green tabular-nums whitespace-nowrap">
                {fmt(item.profit)} · {pct(item.net_margin)}
              </div>
            </div>
          );
          const menu = (
            <ActionMenu
              label={`Actions for line ${n} in ${sec.section_name || 'Untitled section'}`}
              disabled={editLocked}
              items={[
                ...(prod ? [{ id: 'change', label: 'Change product', onAction: openPicker }] : []),
                {
                  id: 'note', label: item.notes ? 'Edit note' : 'Add note', onAction: () => setEditingLineNote(item._key),
                  ...(prod ? {} : { disabled: true, disabledReason: 'Pick a product first' }),
                },
                {
                  id: 'remove',
                  label: lineNeedsRemoveConfirm({ product_id: item.product_id || null, units_needed: item.total_units_needed, edited: hasUserEnteredItemValues(item) }) ? 'Remove line…' : 'Remove line',
                  icon: <Trash2 className="w-4 h-4" />,
                  danger: true,
                  onAction: () => requestRemoveItem(sec._key, item),
                },
              ]}
            />
          );
          const perAcre = linePerAcre(item);
          return { prod, product, rate, acres, quantity, price, perAcre, cost, menu };
        };

        return (
          <Card key={sec._key} id={`quote-section-${sec._key}`} role="group" aria-label={sec.section_name || 'Untitled section'}
            tabIndex={-1} className="scroll-mt-24" padding={false}>
            <div className={`flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5 md:px-4 ${isCollapsed ? '' : 'border-b border-cream-dark'}`}>
              <button
                type="button"
                onClick={() => toggleSectionCollapse(sec._key)}
                className="h-11 w-11 md:h-10 md:w-10 shrink-0 inline-flex items-center justify-center rounded-md text-secondary hover:bg-gray-100"
                aria-label={isCollapsed ? 'Expand section' : 'Collapse section'}
                aria-expanded={!isCollapsed}
              >
                {isCollapsed ? (
                  <ChevronRight className="w-4.5 h-4.5" />
                ) : (
                  <ChevronDown className="w-4.5 h-4.5" />
                )}
              </button>
              <input
                value={sec.section_name}
                onChange={(e) => updateSectionName(sec._key, e.target.value)}
                aria-label="Section name"
                list="section-name-suggestions"
                autoComplete="off"
                // A starter name ("Section 2") hides the suggestions, which filter by what is typed: select it so typing replaces it.
                onFocus={(e) => { if (/^Section \d+$/.test(e.target.value)) e.target.select(); }}
                disabled={!!passLockReason}
                title={passLockReason ?? undefined}
                aria-describedby={passLockReason && !readOnly ? 'add-section-hint' : undefined}
                className="disabled:cursor-not-allowed min-w-0 flex-1 md:flex-none md:w-56 h-11 md:h-10 -ml-1.5 px-1.5 rounded-md border border-transparent bg-transparent text-lg font-semibold font-heading text-nav-dark hover:border-gray-200 focus:border-crx-green focus:outline-none focus:ring-2 focus:ring-crx-green/20"
                placeholder="Section name"
              />
              {/* The section's level, so a long booking can be scanned collapsed. Internal: hidden in Customer view. */}
              {/* On a phone the badge gets its own row under the name, so the name keeps its width. */}
              {!customerView && (
                <div className="max-md:order-[9998] max-md:w-full max-md:pl-11">
                  <Badge variant={CONFIDENCE_BADGE[sec.confidence ?? 'quote']} dot normalCase>
                    {confidenceLevel(sec.confidence).label}
                  </Badge>
                </div>
              )}
              {/* Item 1 (PR 7): a collapsed pass says what it holds; on a phone it wraps under the name. */}
              {isCollapsed && (
                <span className="text-sm text-secondary tabular-nums max-md:order-[9998] max-md:w-full max-md:pl-11">
                  {passLineCount(sec.items)} product {passLineCount(sec.items) === 1 ? 'line' : 'lines'}
                  {commonAcres?.kind === 'common' && ` · ${commonAcres.acres.toLocaleString('en-US')} acres`}
                </span>
              )}
              <div className="order-last md:order-none w-full md:w-auto flex flex-wrap items-center gap-2">
                <div className="flex w-full sm:w-auto items-center gap-2">
                  <span className="text-xs text-secondary whitespace-nowrap">Field</span>
                  {/* Active fields only (the customer's, once one is chosen), as the old list loaded. */}
                  <FieldSearchPicker<FieldOption>
                    value={sec.field_id || ''}
                    selectedLabel={(sec.field_id && fields[sec.field_id]?.field_name) || ''}
                    onSelect={(field) => handleSectionFieldChange(sec._key, field)}
                    select={QUOTE_FIELD_SELECT}
                    customerId={customerId || null}
                    placeholder="Search fields..."
                    ariaLabel={`Field for ${sec.section_name || 'section'}`}
                    disabled={readOnly}
                    className="min-w-0 flex-1 sm:flex-none sm:w-56"
                  />
                </div>
                {/* U13 (#111): per-section job badge: a section that already has a
                    scheduled job links straight to it (and the Schedule job button
                    hides, since a 2nd job per section is rejected server-side). */}
                {sec.id && sectionJobs[sec.id] && !canOpenJobs && (
                  <Badge className="shrink-0" variant={statusToBadgeVariant[sectionJobs[sec.id].status] || 'info'}>Job {sectionJobs[sec.id].job_number}</Badge>
                )}
                {sec.id && sectionJobs[sec.id] && canOpenJobs && (
                  <button
                    type="button"
                    onClick={() => navigate(`/jobs/${sectionJobs[sec.id as string].id}`)}
                    className="shrink-0 min-h-11 md:min-h-10"
                    title="Open the job scheduled from this section"
                  >
                    <Badge variant={statusToBadgeVariant[sectionJobs[sec.id as string].status] || 'info'}>
                      Job {sectionJobs[sec.id as string].job_number}
                    </Badge>
                  </button>
                )}
                {canScheduleJobs && quoteId && sec.items.length > 0 && !(sec.id && sectionJobs[sec.id]) && (
                  <Button variant="ghost" size="sm" icon={<CalendarClock className="w-3.5 h-3.5" />} showChevron={false} onClick={() => sec.id && !isDirty && (currentStatus === 'draft' || typedQuantityWarning(sec._key)) ? setConfirmDraftScheduleKey(sec._key) : handleScheduleJob(sec._key)} loading={schedulingJobSectionKey === sec._key} className="min-h-11 md:min-h-10">
                    Schedule job
                  </Button>
                )}
                {scheduleBlockedNotRep && quoteId && sec.id && sec.items.length > 0 && !sectionJobs[sec.id] && (
                  <span className="inline-flex items-center gap-1 text-xs text-secondary">
                    <Lock className="w-3 h-3" aria-hidden="true" />
                    Only the booking's rep can schedule
                    <HelpTip text="Only this booking's rep or an admin can schedule a spray job from it. Ask them to schedule it." />
                  </span>
                )}
                {scheduleBlockedAccepted && quoteId && sec.id && sec.items.length > 0 && (
                  <span className="inline-flex items-center gap-1 text-xs text-secondary">
                    <XCircle className="w-3 h-3 text-orange-500" />
                    Sold, make a standalone job
                    <HelpTip text="This whole booking was drawn into a chemical sale (order). To do field work, create a standalone job from the Jobs page. Scheduling from a sold booking would double-count the product." />
                  </span>
                )}
              </div>
              {/* Always shown; on a phone it shares the first row with the name and the caption is read, not shown. */}
              <div className="ml-auto flex shrink-0 flex-col items-end leading-tight">
                <span className="text-xs text-secondary max-md:sr-only">Section total</span>
                <strong className="text-[17px] md:text-lg font-semibold text-nav-dark tabular-nums whitespace-nowrap">{fmt(sectionTotal)}</strong>
                {passRate && (
                  passRate.kind !== 'per_acre'
                    ? <span className="text-xs text-secondary whitespace-nowrap">{passRate.kind === 'mixed' ? 'Mixed acres' : 'Incomplete line'}</span>
                    : (
                      <span className="text-xs text-secondary tabular-nums whitespace-nowrap">
                        <span aria-hidden="true">{fmt(passRate.dollars)} / acre</span>
                        <span className="sr-only">{fmt(passRate.dollars)} per acre for this section</span>
                      </span>
                    )
                )}
              </div>
              <ActionMenu
                label={`Actions for section ${sec.section_name || 'Untitled section'}`}
                disabled={editLocked}
                items={[
                  { id: 'duplicate-section', label: 'Duplicate section', icon: <Copy className="w-4 h-4" />, onAction: () => duplicateSection(sec._key),
                    description: 'Adds a copy at the end as Just quoting, at today\'s prices.',
                    disabled: !!sectionLockReason, disabledReason: sectionLockReason ?? undefined },
                  { id: 'move-section-up', label: 'Move up', icon: <ArrowUp className="w-4 h-4" />, onAction: () => moveSectionBy(sec._key, 'up'),
                    disabled: !!moveReason('up'), disabledReason: moveReason('up') ?? undefined },
                  { id: 'move-section-down', label: 'Move down', icon: <ArrowDown className="w-4 h-4" />, onAction: () => moveSectionBy(sec._key, 'down'),
                    disabled: !!moveReason('down'), disabledReason: moveReason('down') ?? undefined },
                  ...(sections.length > 1
                    ? (() => {
                      const blocked = removeSectionBlockedReason(sec);
                      // The dots promise a question; a greyed-out item opens none.
                      return [{ id: 'remove-section', label: !blocked && removeSectionAsks(sec) ? 'Remove section…' : 'Remove section', icon: <Trash2 className="w-4 h-4" />, danger: true, onAction: () => requestRemoveSection(sec),
                        disabled: !!blocked, disabledReason: blocked ?? undefined }];
                    })()
                    : []),
                ]}
              />
              {sec.id && sectionJobs[sec.id] && sectionJobs[sec.id].status !== 'cancelled' && (
                <p className="order-last w-full text-xs text-amber-700">
                  Job {sectionJobs[sec.id].job_number} was scheduled from this section. Its products, quantities, prices, needed-by date and field stay as booked; a new name or notes here does not change the job, so change those on the job too.
                </p>
              )}
              {/* Planning picks feed the purchasing plan on every booking; Firm sections of a sent booking hold stock. */}
              <div className="order-last w-full flex flex-wrap items-start gap-x-3 sm:gap-x-6 gap-y-2">
                <div className="min-w-0 flex-1 basis-36 sm:flex-none sm:w-52">
                  <div className="mb-1 flex items-center gap-1 text-sm font-medium text-secondary">
                    Needed by
                    <HelpTip text="When the customer needs the product, not when the quote expires. Used for inventory forecasting and delivery scheduling." />
                  </div>
                  <DatePicker
                    aria-label="Needed by"
                    value={sec.needed_by_date || null}
                    onChange={(value) => { autoFilledNeededBy.current.delete(sec._key); updateSectionField(sec._key, 'needed_by_date', value || null); }}
                    disabled={planningLocked || Boolean(sec.id && sectionJobs[sec.id] && sectionJobs[sec.id].status !== 'cancelled')}
                  />
                </div>
                <div className="min-w-0 flex-1 basis-36 sm:flex-none sm:w-40">
                  <Select
                    id={`section-timing-${sec._key}`}
                    label="Timing"
                    placeholder="Not set"
                    options={TIMING_OPTIONS}
                    value={sec.timing ?? ''}
                    onChange={(e) => setSectionTiming(sec._key, (e.target.value || null) as BookingTiming | null)}
                    disabled={planningLocked || !timingWindows}
                  />
                </div>
                {/* E1 (PR 7): one acres figure for the section's blank lines; never saved by itself. */}
                {!readOnly && !customerView && (
                  <div className="min-w-0 flex-1 basis-36 sm:flex-none sm:w-64">
                    <label htmlFor={`section-acres-${sec._key}`} className="mb-1 block text-sm font-medium text-secondary">Acres for this section</label>
                    <div className="flex items-center gap-2">
                      <div className="w-24 shrink-0">
                      <input
                        id={`section-acres-${sec._key}`}
                        type="number"
                        inputMode="decimal"
                        min={0}
                        step="any"
                        value={sectionAcresInput[sec._key] ?? ''}
                        onChange={(e) => { const value = e.target.value; setSectionAcresInput((prev) => ({ ...prev, [sec._key]: value })); }}
                        onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); fillSectionAcres(sec._key); } }}
                        disabled={!!acresLockReason}
                        aria-describedby={`section-acres-help-${sec._key}`}
                        className={`${LINE_INPUT} border-gray-300`}
                      />
                      </div>
                      <Button variant="secondary" size="sm" showChevron={false} className="min-h-11 md:min-h-10 whitespace-nowrap"
                        disabled={!!acresLockReason || parseSectionAcres(sectionAcresInput[sec._key] ?? '') == null}
                        onClick={() => fillSectionAcres(sec._key)}>
                        Fill blank lines
                      </Button>
                    </div>
                    <p id={`section-acres-help-${sec._key}`} className="mt-1 text-xs text-secondary">
                      {acresLockReason ?? fillHint(fillPreview(sec.items, sectionAcresFilled))}
                    </p>
                  </div>
                )}
                {/* Internal rating: hidden in Customer view, like costs. */}
                {!customerView && (() => {
                  const level = confidenceLevel(sec.confidence);
                  const help = level.value === 'firm' && currentStatus === 'draft' ? FIRM_DRAFT_HELP : level.help;
                  const labelId = `section-confidence-label-${sec._key}`;
                  const helpId = `section-confidence-help-${sec._key}`;
                  const tagId = `section-confidence-tag-${sec._key}`;
                  // Another rep may change a level once the booking is revised (Mason, 2026-11-20 rule 6).
                  const locked = editLocked;
                  return (
                    <div className="w-full sm:w-auto sm:flex-1 sm:basis-72 sm:max-w-[360px]">
                      <span id={labelId} className="mb-1 block text-sm font-medium text-secondary">Confidence</span>
                      <div role="radiogroup" aria-labelledby={labelId} aria-describedby={helpId}
                        className={`grid grid-cols-[1fr_1fr_1.3fr] rounded-lg border border-gray-400 bg-white ${locked ? 'opacity-60' : ''}`}>
                        {CONFIDENCE_LEVELS.map((option) => {
                          const checked = (sec.confidence ?? null) === option.value;
                          return (
                            <label key={option.label}
                              className={`relative flex min-h-11 md:min-h-10 items-center justify-center whitespace-nowrap px-2 text-sm first:rounded-l-[7px] last:rounded-r-[7px] [&:not(:first-child)]:border-l [&:not(:first-child)]:border-gray-400 has-[:focus-visible]:z-[1] has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-nav-dark ${checked ? 'bg-crx-green-light font-semibold text-crx-green shadow-[inset_0_0_0_2px_var(--color-crx-green)]' : 'font-medium text-nav-dark'} ${locked ? 'cursor-not-allowed' : 'cursor-pointer'}`}>
                              <input type="radio" name={`section-confidence-${sec._key}`} className="absolute opacity-0 pointer-events-none"
                                checked={checked} disabled={locked}
                                onChange={() => setSectionConfidence(sec._key, option.value)} />
                              <span>{option.label}</span>
                            </label>
                          );
                        })}
                      </div>
                      <p id={helpId} className={`mt-1 text-xs ${level.value === 'firm' && currentStatus === 'draft' ? 'text-amber-800' : 'text-secondary'}`}>{help}</p>
                      {sec.confidence_set_at_switch_on && !sec.confidence_reviewed && (sec.confidence ?? null) === (sec.confidence_loaded ?? null) && (
                        <div className="flex flex-wrap items-center gap-x-1 text-xs text-blue-800">
                          <span id={tagId}>Set at switch-on.</span>
                          <Button variant="ghost" size="sm" showChevron={false} disabled={locked}
                            aria-describedby={tagId} aria-label={`Mark reviewed: ${sec.section_name || 'section'}`}
                            onClick={() => markSectionConfidenceReviewed(sec._key)} className="min-h-11 md:min-h-10 text-xs">
                            Mark reviewed
                          </Button>
                        </div>
                      )}
                    </div>
                  );
                })()}
                {/* Holds have one row per quote item; this per-section view aggregates the quote's matching rows for each product. */}
                {/* Only Firm sections hold stock, so only they show the booking's holds. */}
                {!customerView && quoteId && sec.confidence_loaded === 'firm' && activePlannedHolds.length > 0 && (
                  <div className="sm:pt-7 flex flex-col items-start gap-0.5 text-xs text-secondary">
                    {Array.from(new Set(sec.items.map((item) => item.product_id).filter(Boolean))).map((productId) => {
                      const holds = activePlannedHolds.filter((candidate) => candidate.product_id === productId);
                      if (holds.length === 0) return null;
                      const heldQuantity = holds.reduce((sum, hold) => sum + hold.quantity, 0);
                      const earliestExpiry = holds.reduce<string | null>((earliest, hold) => {
                        if (hold.expires_at == null) return earliest;
                        return earliest == null || hold.expires_at < earliest ? hold.expires_at : earliest;
                      }, null);
                      const unit = products.find((product) => product.id === productId)?.inventory_unit;
                      const isLapsed = earliestExpiry != null && earliestExpiry.slice(0, 10) <= localToday();
                      return (
                        <span key={productId}>
                          Held for this booking: {heldQuantity}{unit ? ` ${unit}` : ''} &middot; {earliestExpiry ? (
                            <>expires <span className={isLapsed ? 'text-red-600 font-medium' : undefined}>{parseLocalDate(earliestExpiry.slice(0, 10)).toLocaleDateString()}{isLapsed ? ' (lapsed)' : ''}</span></>
                          ) : 'no expiry (no needed-by date)'}
                        </span>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            {!isCollapsed && (
              <fieldset disabled={readOnly} className="min-w-0">
              {/* Each section note's box sits where it prints on the PDF: above or below the products. */}
              {sectionNoteEditor('section_header_notes')}
              {sec.items.length === 0 ? (
                <p className="px-3 md:px-4 pt-2 pb-4 text-sm text-secondary">
                  No products yet.{readOnly ? null : ' '}
                  {!readOnly && <button
                    type="button"
                    onClick={() => addItem(sec._key)}
                    className={`${LINK_HIT} text-crx-green hover:underline font-medium`}
                  >
                    Add one
                  </button>}
                </p>
              ) : lineCards ? (
                // Below 1024 px: one card per line. Fields sit 2 across on a phone and 4 across from 768 px,
                // once the card has the room (36rem; not with the sidebar open at 768 px).
                <div className="mt-2 divide-y divide-cream-dark border-t border-cream-dark">
                  {sec.items.map((item, idx) => {
                    const line = lineParts(item, idx + 1);
                    return (
                      <article
                        key={item._key}
                        id={`quote-line-${item._key}`}
                        tabIndex={-1}
                        aria-label={line.prod ? `Line ${idx + 1}, ${line.prod.product_name}` : `Line ${idx + 1}`}
                        className="@container px-3 py-3.5 md:px-4 space-y-3"
                      >
                        <div className="flex items-start gap-2">
                          <span aria-hidden="true" className="mt-2.5 md:mt-0 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-cream-dark text-xs font-semibold text-secondary tabular-nums">{idx + 1}</span>
                          <div className="flex-1 min-w-0">{line.product}</div>
                          {line.menu}
                        </div>
                        <div className="grid grid-cols-2 md:@min-[36rem]:grid-cols-4 gap-x-2.5 gap-y-3">
                          <div className="min-w-0"><span aria-hidden="true" className="mb-1 block text-[13px] font-medium text-secondary">Rate per acre</span>{line.rate}</div>
                          <div className="min-w-0"><span aria-hidden="true" className="mb-1 block text-[13px] font-medium text-secondary">Acres</span>{line.acres}</div>
                          <div className="min-w-0"><span aria-hidden="true" className="mb-1 block text-[13px] font-medium text-secondary">Quantity</span>{line.quantity}</div>
                          <div className="min-w-0"><span aria-hidden="true" className="mb-1 block text-[13px] font-medium text-secondary">Price</span>{line.price}</div>
                        </div>
                        <div className="flex items-end justify-between gap-3 border-t border-cream-dark pt-2.5">
                          <div className="min-w-0 text-[13px] text-secondary">
                            <div className="tabular-nums">{line.perAcre}</div>
                            {line.cost}
                          </div>
                          <strong className="shrink-0 text-lg font-semibold text-nav-dark tabular-nums">{fmt(item.total_price)}</strong>
                        </div>
                      </article>
                    );
                  })}
                </div>
              ) : (
                // 1024 px and up: fixed columns that fit the card, Product takes what is left and wraps.
                // The number columns widen once the card is 72rem. overflow-x-auto only guards a zoomed page.
                // relative: the sr-only header is absolutely positioned and must stay inside this wrapper.
                <div className="@container relative mt-2 overflow-x-auto">
                  <table className="w-full table-fixed text-sm">
                    <colgroup>
                      <col className="w-9 @min-[72rem]:w-10" />
                      <col />
                      <col className="w-29 @min-[72rem]:w-39" />
                      <col className="w-17 @min-[72rem]:w-23" />
                      <col className="w-24 @min-[72rem]:w-33" />
                      <col className="w-33 @min-[72rem]:w-42" />
                      <col className="w-24 @min-[72rem]:w-28" />
                      {!hideCost && <col className="w-32 @min-[72rem]:w-33" />}
                      <col className="w-12" />
                    </colgroup>
                    <thead>
                      <tr className="border-t border-cream-dark bg-cream/60 text-left text-xs text-secondary">
                        <th scope="col" className="py-2.5 pl-3 pr-1 font-medium md:pl-4">#</th>
                        <th scope="col" className="py-2.5 px-1.5 font-medium">Product</th>
                        <th scope="col" className="py-2.5 px-1.5 font-medium">Rate per acre</th>
                        <th scope="col" className="py-2.5 px-1.5 font-medium">Acres</th>
                        <th scope="col" className="py-2.5 px-1.5 font-medium">Quantity</th>
                        <th scope="col" className="py-2.5 px-1.5 font-medium">Price</th>
                        <th scope="col" className="py-2.5 px-1.5 font-medium text-right">Total</th>
                        {!hideCost && <th scope="col" className="py-2.5 px-1.5 font-medium text-right">Cost · margin</th>}
                        <th scope="col" className="py-2.5 px-1"><span className="sr-only">Line actions</span></th>
                      </tr>
                    </thead>
                    <tbody>
                      {sec.items.map((item, idx) => {
                        const line = lineParts(item, idx + 1);
                        return (
                          <tr key={item._key} id={`quote-line-${item._key}`} tabIndex={-1} className="border-t border-cream-dark align-top">
                            <td className="py-3 pl-3 pr-1 pt-5 text-xs text-secondary tabular-nums md:pl-4">{idx + 1}</td>
                            <td className="py-3 px-1.5 break-words">{line.product}</td>
                            <td className="py-3 px-1.5">{line.rate}</td>
                            <td className="py-3 px-1.5">{line.acres}</td>
                            <td className="py-3 px-1.5">{line.quantity}</td>
                            <td className="py-3 px-1.5">{line.price}</td>
                            <td className="py-3 px-1.5 pt-5 text-right">
                              <div className="font-semibold text-nav-dark tabular-nums">{fmt(item.total_price)}</div>
                              <div className="mt-1 text-xs text-secondary tabular-nums">{line.perAcre}</div>
                            </td>
                            {/* Fixed columns: the cost's no-wrap parts may wrap rather than run into the next column. */}
                            {!hideCost && <td className="py-3 px-1.5 pt-5 text-right text-xs [&_*]:whitespace-normal">{line.cost}</td>}
                            <td className="py-2 px-1 text-right">{line.menu}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              {sectionNoteEditor('section_notes')}
              {/* Customer view is shown to the grower: it offers no new notes. */}
              {!readOnly && (sec.items.length > 0 || addableNotes.length > 0) && (
                <div className="flex flex-col gap-1 border-t border-cream-dark px-3 py-3 md:flex-row md:flex-wrap md:items-center md:gap-x-4 md:px-4">
                  {sec.items.length > 0 && (
                    <Button
                      variant="secondary"
                      icon={<Plus className="w-4 h-4" />}
                      showChevron={false}
                      onClick={() => addItem(sec._key)}
                      className="min-h-11 w-full md:min-h-10 md:w-auto"
                    >
                      Add product
                    </Button>
                  )}
                  {!customerView && !editLocked && !acresLockReason && acresToRefigure(sec).size > 0 && (
                    <button
                      type="button"
                      onClick={() => refigureAcres(sec._key)}
                      className="-ml-2 inline-flex min-h-11 md:min-h-10 items-center self-start px-2 text-left text-sm font-medium text-crx-green hover:underline md:self-auto"
                    >
                      Refigure acres from hand-typed quantities
                    </button>
                  )}
                  {addableNotes.map((field) => (
                    <button
                      key={field}
                      type="button"
                      onClick={() => addSectionNote(field)}
                      disabled={planningLocked}
                      className="-ml-2 inline-flex min-h-11 md:min-h-10 items-center gap-1.5 self-start px-2 text-left text-sm font-medium text-crx-green hover:underline disabled:opacity-50 disabled:no-underline md:self-auto"
                    >
                      <Plus className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                      {field === 'section_header_notes' ? 'Add note above products' : 'Add note below products'}
                    </button>
                  ))}
                </div>
              )}
              </fieldset>
            )}
          </Card>
        );
      })}

      <datalist id="section-name-suggestions">
        {SECTION_NAME_SUGGESTIONS.map((name) => <option key={name} value={name} />)}
      </datalist>
      {!readOnly && <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col">
        <button
          type="button"
          onClick={addSection}
          disabled={!!passLockReason}
          aria-describedby={passLockReason ? 'add-section-hint' : undefined}
          className="w-full flex flex-1 items-center md:justify-center gap-3 rounded-xl border-[1.5px] border-dashed border-gray-300 px-4 py-4 text-left text-nav-dark transition-colors enabled:hover:border-crx-green enabled:hover:bg-crx-green-tint disabled:opacity-50"
        >
          <span className="h-8 w-8 shrink-0 inline-flex items-center justify-center rounded-full bg-crx-green-light text-crx-green">
            <Plus className="w-4 h-4" aria-hidden="true" />
          </span>
          <span className="flex flex-col leading-snug">
            <span className="font-semibold">Add a section</span>
            <span className="text-[13px] text-secondary">Group products by field or timing, like &quot;Pre-emerge corn&quot;. Each section gets its own total on the PDF. Use a section&apos;s ⋯ menu to duplicate or move it.</span>
          </span>
        </button>
        {passLockReason && <p id="add-section-hint" className="mt-1 px-4 text-[13px] text-secondary">{passLockReason}</p>}
        </div>
        <div className="flex flex-col">
          <button type="button" aria-haspopup="dialog" aria-label="Add a crop program"
            aria-describedby={programHint ? 'crop-program-hint' : undefined}
            disabled={!!programDisabledReason}
            onClick={() => setCropProgramOpening({ key: nextKey(), quoteContext: programQuoteContext })}
            className="w-full flex flex-1 items-center md:justify-center gap-3 rounded-xl border-[1.5px] border-dashed border-gray-300 px-4 py-4 text-left text-nav-dark transition-colors enabled:hover:border-crx-green enabled:hover:bg-crx-green-tint disabled:opacity-50"
          >
            <span className="h-8 w-8 shrink-0 inline-flex items-center justify-center rounded-full bg-crx-green-light text-crx-green">
              <Plus className="w-4 h-4" aria-hidden="true" />
            </span>
            <span className="flex flex-col leading-snug">
              <span className="font-semibold">Add a crop program</span>
              <span className="text-[13px] text-secondary">Add sections from a saved program</span>
            </span>
          </button>
          {programHint && <p id="crop-program-hint" className="mt-1 px-4 text-[13px] text-secondary">{programHint}</p>}
        </div>
      </div>}
              </fieldset>
            ),
          },
          ...(settlement ? [{
            key: 'balance',
            label: isPhone ? 'Booking' : 'Booking balance',
            content: <div className="pt-4"><Card>
          {settlementEmpty && <p className="text-sm text-secondary">Nothing booked on this quote yet.</p>}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-sm">
            {/* Prepaid cell hidden while there is no earmarked prepay — the booking-prepay
                earmark engine is shelved (docs/roadmap/shelved-earmark-engine/), so this
                reads 0 for now and lights up automatically when the engine returns. */}
            {((settlement.prepay_remaining_cents ?? 0) > 0 || (settlement.prepay_earmarked_cents ?? 0) > 0) && (
              <div>
                <div className="text-secondary">Prepaid (remaining)</div>
                <div className="font-semibold text-crx-green">{formatCents(settlement.prepay_remaining_cents ?? 0)}</div>
              </div>
            )}
          </div>
          {(settlement.prepay_earmarked_cents ?? 0) > 0 && (
            <div className="mt-2 text-xs text-secondary">
              Prepay earmarked {formatCents(settlement.prepay_earmarked_cents ?? 0)} · applied {formatCents(settlement.prepay_applied_cents ?? 0)}
            </div>
          )}
          {settlement.lines && settlement.lines.length > 0 && (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-gray-100 text-secondary">
                    <th className="px-2 py-1 text-left font-medium">Product</th>
                    <th className="px-2 py-1 text-right font-medium">Booked</th>
                    <th className="px-2 py-1 text-right font-medium">Drawn</th>
                    <th className="px-2 py-1 text-right font-medium">Remaining</th>
                  </tr>
                </thead>
                <tbody>
                  {settlement.lines.map((ln) => (
                    (() => {
                      const unit = products.find((product) => product.id === ln.product_id)?.inventory_unit;
                      const suffix = unit ? ` ${unit}` : '';
                      return (
                        <tr key={ln.product_id} className="border-b border-gray-50">
                          <td className="px-2 py-1">{ln.product_name ?? '–'}</td>
                          <td className="px-2 py-1 text-right">{ln.booked_qty}{suffix}</td>
                          <td className="px-2 py-1 text-right">{ln.drawn_qty}{suffix}</td>
                          <td className="px-2 py-1 text-right">{ln.remaining_qty}{suffix}</td>
                        </tr>
                      );
                    })()
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card></div>,
          }] : []),
          ...(tabAvailable.last ? [{
            key: 'last',
            label: 'Last charged',
            content: <div className="pt-4"><LastChargedPricesCard products={lastCharged.products} state={lastCharged.state} onRetry={lastCharged.retry} /></div>,
          }] : []),
          ...(tabAvailable.history ? [{
            key: 'history',
            label: 'History',
            count: savedVersionCount,
            content: <div className="pt-4"><Card>
          {/* Version list */}
          <div className="divide-y divide-gray-100">
            {orderedVersionHistory.map((entry) => {
              if (!entry.readable) {
                /*
                  Saved versions whose snapshot this build cannot read. Listed at all so a quote whose
                  only versions are legacy still shows its history, and shown without an item count or
                  total because both would have to be read out of a snapshot that cannot be trusted.
                  Not selectable, so they reach neither the compare view nor restore.

                  Only rows the server itself treats as legacy are called an older format; a row the
                  server stamped as restorable says only that its details are unavailable, because
                  calling it old would be a guess. Those also raise a Sentry report - see
                  reportUntrustworthyQuoteVersions.
                */
                const u = entry.version;
                return (
                  <div key={u.id} className="py-3 px-3 flex items-center justify-between">
                    <div>
                      <span className="font-medium text-secondary">v{u.version_number}</span>
                      <span className="text-secondary text-sm ml-3">
                        {new Date(u.sent_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })}
                      </span>
                    </div>
                    <div className="text-sm text-secondary italic">
                      {u.server_trusted
                        ? 'Details unavailable'
                        : 'Saved in an older format · details unavailable'}
                    </div>
                  </div>
                );
              }
              const v = entry.version;
              const itemCount = v.snapshot_data?.sections?.reduce(
                (sum, s) => sum + (s.items?.length || 0), 0
              ) || 0;
              const totalPrice = v.snapshot_data?.quote?.total_price || 0;
              const isSelected = selectedVersion?.id === v.id;
              return (
                <div
                  key={v.id}
                  className={`py-3 px-3 flex items-center justify-between cursor-pointer transition-colors ${isSelected ? 'bg-crx-green/10 border-l-4 border-crx-green' : 'hover:bg-gray-50'}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    setSelectedVersion(isSelected ? null : v);
                    setCompareMode(false);
                    setConfirmRestore(null);
                  }}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedVersion(isSelected ? null : v); setCompareMode(false); setConfirmRestore(null); } }}
                >
                  <div>
                    <span className="font-medium text-nav-dark">v{v.version_number}</span>
                    <span className="text-secondary text-sm ml-3">
                      {new Date(v.sent_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })}
                    </span>
                  </div>
                  <div className="text-sm text-secondary">
                    {itemCount} item{itemCount !== 1 ? 's' : ''} &middot;{' '}
                    {fmt(totalPrice)}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Selected version details */}
          {selectedVersion && !compareMode && (
            <div className="border-t border-gray-200 p-4">
              <div className="flex items-center justify-between mb-3">
                <h4 className="font-semibold text-nav-dark">V{selectedVersion.version_number} Snapshot</h4>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<Eye className="w-3.5 h-3.5" />}
                    showChevron={false}
                    onClick={() => setCompareMode(true)}
                  >
                    Compare
                  </Button>
                  {canEdit && (
                    <>
                      {confirmRestore === selectedVersion.id ? (
                        <div className="flex items-center gap-2 bg-amber-50 border border-amber-200 rounded-lg px-3 py-1">
                          <span className="text-sm text-amber-800">Restore V{selectedVersion.version_number}? Timing and Confidence will be cleared.</span>
                          <Button
                            size="sm"
                            icon={<CheckCircle className="w-3.5 h-3.5" />}
                            showChevron={false}
                            onClick={() => handleRestoreVersion(selectedVersion.id)}
                          >
                            Yes
                          </Button>
                          <Button
                            size="sm"
                            variant="secondary"
                            showChevron={false}
                            onClick={() => setConfirmRestore(null)}
                          >
                            No
                          </Button>
                        </div>
                      ) : (
                        <Button
                          size="sm"
                          variant="secondary"
                          icon={<RotateCcw className="w-3.5 h-3.5" />}
                          showChevron={false}
                          onClick={() => setConfirmRestore(selectedVersion.id)}
                        >
                          Restore
                        </Button>
                      )}
                    </>
                  )}
                  <Button
                    size="sm"
                    variant="secondary"
                    showChevron={false}
                    onClick={() => { setSelectedVersion(null); setConfirmRestore(null); }}
                  >
                    Close
                  </Button>
                </div>
              </div>
              <div className="text-sm text-secondary mb-3">
                Total: {fmt(selectedVersion.snapshot_data?.quote?.total_price || 0)}
                {' '}&middot;{' '}
                {!hideCost && <>Margin: {(selectedVersion.snapshot_data?.quote?.total_margin_pct || 0).toFixed(1)}%</>}
              </div>
              {selectedVersion.snapshot_data?.sections?.map((sec, si) => (
                <div key={si} className="mb-3">
                  <div className="flex items-center gap-2">
                    <h5 className="text-sm font-medium text-nav-dark mb-1">{sec.section_name}</h5>
                    {sec.needed_by_date && <span className="text-xs text-amber-600 mb-1">Needed by: {sec.needed_by_date}</span>}
                  </div>
                  {sec.section_header_notes && <p className="text-xs text-secondary italic mb-1">{sec.section_header_notes}</p>}
                  {sec.section_notes && <p className="text-xs text-secondary mb-1">{sec.section_notes}</p>}
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="border-b border-gray-200 text-secondary">
                          <th className="text-left py-1 pr-2">Product</th>
                          <th className="text-right py-1 px-2">Rate</th>
                          <th className="text-right py-1 px-2">Acres</th>
                          <th className="text-right py-1 px-2">Units</th>
                          <th className="text-right py-1 px-2">Price/Unit</th>
                          <th className="text-right py-1 pl-2">Total</th>
                        </tr>
                      </thead>
                      <tbody>
                        {sec.items?.map((item, ii) => (
                          <tr key={ii} className="border-b border-gray-100">
                            <td className="py-1 pr-2 text-nav-dark">{item.product_name}</td>
                            <td className="py-1 px-2 text-right text-secondary">
                              {item.actual_rate ? `${item.actual_rate} ${item.rate_unit || ''}` : '-'}
                            </td>
                            <td className="py-1 px-2 text-right text-secondary">{item.acres ?? '-'}</td>
                            <td className="py-1 px-2 text-right text-secondary">{item.total_units_needed ?? '-'}</td>
                            <td className="py-1 px-2 text-right text-secondary">{fmt(item.price_per_unit)}</td>
                            <td className="py-1 pl-2 text-right font-medium text-nav-dark">{fmt(item.total_price)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Compare mode: show differences between selected version and current quote */}
          {selectedVersion && compareMode && (
            <div className="border-t border-gray-200 p-4">
              <div className="flex items-center justify-between mb-3">
                <h4 className="font-semibold text-nav-dark">
                  Comparing V{selectedVersion.version_number} vs Current
                </h4>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<EyeOff className="w-3.5 h-3.5" />}
                    showChevron={false}
                    onClick={() => setCompareMode(false)}
                  >
                    Exit compare
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    showChevron={false}
                    onClick={() => { setSelectedVersion(null); setCompareMode(false); setConfirmRestore(null); }}
                  >
                    Close
                  </Button>
                </div>
              </div>
              {/* Price comparison summary */}
              {(() => {
                const vTotal = selectedVersion.snapshot_data?.quote?.total_price || 0;
                const cTotal = totals.totalPrice;
                const diff = cTotal - vTotal;
                return (
                  <div className={`rounded-lg p-3 mb-3 text-sm ${diff > 0 ? 'bg-green-50 text-green-800' : diff < 0 ? 'bg-red-50 text-red-800' : 'bg-gray-50 text-secondary'}`}>
                    V{selectedVersion.version_number} Total: {fmt(vTotal)} &rarr; Current: {fmt(cTotal)}
                    {diff !== 0 && (
                      <span className="ml-2 font-medium">
                        ({diff > 0 ? '+' : ''}{fmt(diff)})
                      </span>
                    )}
                  </div>
                );
              })()}
              {/* Item-level comparison */}
              {(() => {
                const versionItems = (selectedVersion.snapshot_data?.sections || []).flatMap(
                  s => (s.items || []).map(i => ({
                    line_id: i.quote_item_id ?? null,
                    product_id: i.product_id,
                    product_name: i.product_name,
                    price_per_unit: i.price_per_unit,
                    total_price: i.total_price,
                    section: s.section_name,
                  }))
                );
                const currentItems = sections.flatMap(
                  s => s.items.filter(i => i.product_id).map(i => ({
                    line_id: i.id ?? null,
                    product_id: i.product_id,
                    product_name: i.product?.product_name || '',
                    price_per_unit: i.price_per_unit,
                    total_price: i.total_price,
                    section: s.section_name,
                  }))
                );
                // KI-201: pair by the saved line, never by product alone.
                const compareRows = pairCompareLines(versionItems, currentItems);

                return (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="border-b border-gray-200 text-secondary">
                          <th className="text-left py-1 pr-2">Product</th>
                          <th className="text-right py-1 px-2">V{selectedVersion.version_number} Price</th>
                          <th className="text-right py-1 px-2">Current price</th>
                          <th className="text-right py-1 px-2">V{selectedVersion.version_number} Total</th>
                          <th className="text-right py-1 pl-2">Current total</th>
                          <th className="text-right py-1 pl-2">Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {compareRows.map(({ key, version: vItem, current: cItem }) => {
                          const isAdded = !vItem && cItem;
                          const isRemoved = vItem && !cItem;
                          const priceChanged = vItem && cItem && (
                            Math.abs(vItem.price_per_unit - cItem.price_per_unit) > 0.001
                            || Math.abs(vItem.total_price - cItem.total_price) > 0.005
                          );
                          const bgClass = isAdded ? 'bg-green-50' : isRemoved ? 'bg-red-50' : priceChanged ? 'bg-amber-50' : '';
                          return (
                            <tr key={key} className={`border-b border-gray-100 ${bgClass}`}>
                              <td className="py-1 pr-2 text-nav-dark">
                                {vItem?.product_name || cItem?.product_name || ''}
                                <span className="block text-secondary">{cItem?.section || vItem?.section}</span>
                              </td>
                              <td className="py-1 px-2 text-right text-secondary">{vItem ? fmt(vItem.price_per_unit) : '-'}</td>
                              <td className="py-1 px-2 text-right text-secondary">{cItem ? fmt(cItem.price_per_unit) : '-'}</td>
                              <td className="py-1 px-2 text-right text-secondary">{vItem ? fmt(vItem.total_price) : '-'}</td>
                              <td className="py-1 pl-2 text-right text-secondary">{cItem ? fmt(cItem.total_price) : '-'}</td>
                              <td className="py-1 pl-2 text-right">
                                {isAdded && <Badge variant="success">Added</Badge>}
                                {isRemoved && <Badge variant="error">Removed</Badge>}
                                {priceChanged && <Badge variant="warning">Changed</Badge>}
                                {!isAdded && !isRemoved && !priceChanged && <span className="text-secondary">-</span>}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                );
              })()}
            </div>
          )}
        </Card></div>,
          }] : []),
        ]}
      />


      <AddCropProgramDialog
        open={activeProgramOpening !== null}
        quoteId={programQuoteId}
        canEdit={canImportProgram}
        isAdmin={isAdmin}
        customerView={customerView}
        customerId={customerId || null}
        customerLoadError={customerLoadError}
        tier={tier}
        tierApplied={tierApplied}
        products={products}
        conversions={unitConversions}
        productsLoadFailed={productsLoadFailed}
        referenceDataReady={referenceDataReady}
        saving={programSaveInProgress}
        programsRead={programRead.status === 'loaded' ? { status: 'loaded', settingValue: programRead.data }
          : programRead.status === 'failed' ? { status: 'failed', retry: () => { void programRead.reload(); } }
          : { status: 'loading' }}
        currentSections={sections}
        onConfirm={confirmCropProgram}
        onClose={closeCropProgram}
      />

      <Modal
        open={productSearchOpen !== null}
        onClose={closeProductPicker}
        title="Select"
        accent="Product"
        maxWidth="max-w-2xl"
      >
        <div className="space-y-3">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
            <input
              value={productQuery}
              onChange={(e) => setProductQuery(e.target.value)}
              className="w-full pl-9 pr-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
              placeholder="Search by name, SKU, category, or vendor..."
              // eslint-disable-next-line jsx-a11y/no-autofocus -- search input in just-opened picker; user expects to type immediately
              autoFocus
            />
          </div>
          <label className="inline-flex items-center gap-2 text-sm text-secondary cursor-pointer">
            <input
              type="checkbox"
              checked={keepProductPickerOpen}
              onChange={(e) => setKeepProductPickerOpen(e.target.checked)}
              className="rounded border-gray-300 text-crx-green focus:ring-crx-green"
            />
            Keep open to add several
          </label>
          <div role="group" aria-label="Product category" className="flex flex-wrap gap-2">
            {PRODUCT_CATEGORY_FILTERS.map((filter) => (
              <button
                key={filter}
                type="button"
                aria-pressed={productCategory === filter}
                onClick={() => setProductCategory(filter)}
                className={`inline-flex h-11 items-center rounded-full border px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-crx-green focus-visible:ring-offset-2 md:h-10 ${productCategory === filter ? 'border-crx-green bg-crx-green-light text-crx-green' : 'border-gray-300 bg-white text-nav-dark hover:bg-gray-50'}`}
              >
                {filter}
              </button>
            ))}
          </div>
          <div ref={productListRef} className="max-h-80 overflow-y-auto divide-y divide-gray-50">
            {filteredProducts.length === 0 ? (
              <p className="text-sm text-secondary py-4 text-center">
                {productCategory === 'All' ? 'No products found' : `No products found in ${productCategory}. Try All.`}
              </p>
            ) : (
              filteredProducts.slice(0, productRowCount).map((p) => {
                // P2-5: catalog $/acre at this tier, computed correctly from the
                // product's own rate + units (NOT the broken tierN_price_per_acre
                // columns) — matches what the line will show once added.
                const perAcre = catalogPricePerAcre(p, tier, unitConversions);
                return (
                <ProductSearchResultRow
                  key={p.id}
                  product={p}
                  onClick={() => pickQuoteProduct(p)}
                  trailing={<><p className="font-mono text-sm text-nav-dark">{fmt(getTierPrice(p, tier))}</p><p className="text-xs text-gray-400">T{tier} price</p>{perAcre != null && <p className="text-xs font-mono text-crx-green" title={`Approx. $/acre at tier ${tier}, applied at this product's standard rate`}>{fmt(perAcre)}/ac</p>}</>}
                />
                );
              })
            )}
            {productsLeft > 0 && (
              <button
                type="button"
                onClick={() => {
                  setProductRowCount(productRowCount + PRODUCT_PICKER_PAGE);
                  // The button leaves once nothing is left; focus then moves to the last row instead of the page.
                  if (productsLeft <= PRODUCT_PICKER_PAGE) {
                    requestAnimationFrame(() => (productListRef.current?.lastElementChild as HTMLElement | null)?.focus());
                  }
                }}
                className="min-h-11 w-full px-3 py-2 text-sm font-medium text-crx-green hover:bg-gray-50 hover:underline md:min-h-10"
              >
                Show {PRODUCT_PICKER_PAGE} more ({productsLeft} left)
              </button>
            )}
          </div>
        </div>
      </Modal>

      <Modal
        open={confirmConvertOpen}
        onClose={() => { if (!converting) setConfirmConvertOpen(false); }}
        title="Draw the whole booking?"
        footer={
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <Button
              variant="secondary"
              showChevron={false}
              onClick={() => setConfirmConvertOpen(false)}
              disabled={converting}
              className="min-h-11 w-full sm:w-auto"
            >
              Cancel
            </Button>
            <Button
              icon={<ShoppingCart className="w-4 h-4" />}
              onClick={handleConvertToOrder}
              loading={converting}
              className="min-h-11 w-full sm:w-auto"
            >
              {converting ? 'Creating order…' : 'Create order'}
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          <GuardrailBanner warning={staleWarning} onDismiss={dismissStaleWarning} />
          <p className="text-sm text-secondary">
            This will accept the quote and create a new order for{' '}
            {selectedCustomer?.farm_name || 'the customer'} with all line items. The
            quote status will be updated to accepted.
          </p>
        </div>
      </Modal>

      <Modal
        open={showPreviewModal}
        onClose={() => { setShowPreviewModal(false); setPreviewPdfBlob(null); }}
        title="Preview and send"
        subtitle={selectedCustomer?.farm_name ? `${quoteNumber} for ${selectedCustomer.farm_name}` : quoteNumber}
        size="wide"
      >
        {/* Phone: pages, then options, with the actions pinned at the bottom. md+: pages left, options and actions in a 360px side panel. */}
        <div className="-mx-6 -my-5 flex h-[calc(100%+2.5rem)] flex-col md:grid md:grid-cols-[minmax(0,1fr)_360px] md:grid-rows-[minmax(0,1fr)_auto]">
          <div className="min-h-0 flex-1 overflow-y-auto md:contents">
            <div className="bg-cream-dark p-4 md:row-span-2 md:overflow-y-auto md:p-7">
              {previewRebuild === 'failed' && (
                <p className="mb-3 text-sm text-secondary">Preview could not update. Download and email use the columns and totals setting you picked.</p>
              )}
              <div role="status" aria-live="polite" className={previewRebuild === 'updating' ? 'mb-3 text-xs text-secondary' : 'sr-only'}>
                {previewRebuild === 'updating' ? 'Updating preview…' : ''}
              </div>
              {previewPdfBlob && <PdfPagePreview blob={previewPdfBlob} title={`Quote ${quoteNumber}`} />}
            </div>
            <div className="flex flex-col gap-5 p-4 md:overflow-y-auto md:border-l md:border-gray-200 md:px-6 md:py-5">
              <Dropdown
                label="PDF layout"
                value={selectedTemplateId}
                placeholder="Default layout"
                onChange={(v) => { pdfLayoutPickedRef.current = true; setSelectedTemplateId(v); setCustomColumns(null); }}
                options={pdfLayouts.map((t) => ({ value: t.id, label: t.template_name }))}
                noHelperRow
              />
              <fieldset className="flex min-w-0 flex-col gap-2.5">
                <legend className="mb-2.5 text-sm font-medium text-secondary">Columns on the PDF</legend>
                <div className="flex flex-wrap gap-2">
                  {AVAILABLE_PDF_COLUMNS.map((col) => {
                    const isActive = activePdfColumns.includes(col.key);
                    return (
                      <button
                        key={col.key}
                        type="button"
                        aria-pressed={isActive}
                        onClick={() => {
                          const cols = [...activePdfColumns];
                          if (isActive) cols.splice(cols.indexOf(col.key), 1);
                          else cols.push(col.key);
                          setCustomColumns(cols);
                        }}
                        className={`inline-flex h-11 items-center rounded-full border px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-crx-green focus-visible:ring-offset-2 md:h-10 ${isActive ? 'border-crx-green bg-crx-green-light text-crx-green' : 'border-gray-300 bg-white text-nav-dark hover:bg-gray-50'}`}
                      >
                        {col.label}
                      </button>
                    );
                  })}
                </div>
                <p className="text-sm text-secondary">The preview updates as you pick.</p>
              </fieldset>
              <Switch
                label="Hide totals on the PDF"
                description="Leaves out each section total and the quote total box. Line prices still print."
                isSelected={hidePdfTotals}
                onChange={setHidePdfTotals}
                isDisabled={emailingGrower}
              />
              <div className="flex flex-col gap-1.5 rounded-lg border border-cream-dark bg-cream p-3.5 text-sm">
                <span className="font-medium text-nav-dark">Sending to</span>
                <span className="break-all text-nav-dark">{selectedCustomer?.email || 'No email address on file'}</span>
                {lastQuoteEmailAt && (
                  <span className="inline-flex items-center gap-1.5 text-crx-green">
                    <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
                    Last emailed {new Date(lastQuoteEmailAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                  </span>
                )}
              </div>
            </div>
          </div>
          <div className="flex shrink-0 flex-col gap-2.5 border-t border-gray-200 bg-white px-4 pt-4 pb-[calc(1rem+env(safe-area-inset-bottom))] md:border-l md:px-6 md:pb-5">
            {/* An unsaved quote can't be emailed: Save quote runs the page's own Save draft, then Email turns on. */}
            {previewNeedsSave && (
              <Button
                variant="primary"
                icon={<Save className="w-4 h-4" />}
                onClick={handleSaveDraft}
                loading={saving || autoSaving}
                disabled={saveDraftDisabled}
                className="h-11 w-full"
              >
                {saving || autoSaving ? 'Saving…' : 'Save quote'}
              </Button>
            )}
            <Button
              variant={previewNeedsSave ? 'secondary' : 'primary'}
              icon={<Send className="w-4 h-4" />}
              onClick={() => withLevelReminder('Email', () => { void handleEmailToGrower(); })}
              loading={emailingGrower}
              disabled={emailBlockedReason !== null || markingPresented}
              aria-describedby={emailBlockedReason ? 'quote-email-blocked-reason' : undefined}
              className="h-11 w-full"
            >
              {emailingGrower ? 'Sending…' : 'Email to grower'}
            </Button>
            {emailBlockedReason && <p id="quote-email-blocked-reason" className="-mt-1 text-xs text-secondary">{emailBlockedReason}</p>}
            <div className="flex gap-2.5">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => withLevelReminder('Mark as presented', () => {
                  void (async () => {
                    setMarkingPresented(true);
                    try { await handleMarkPresented(); } finally { setMarkingPresented(false); }
                  })();
                })}
                loading={markingPresented}
                // One send at a time: an email in flight owns the quote's version (Sol r3 MED 5).
                disabled={emailingGrower || (status !== 'draft' && status !== 'revised')}
                className="min-h-11 flex-1 whitespace-nowrap md:min-h-10"
              >
                {markingPresented ? 'Marking…' : 'Mark as presented'}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                icon={<Download className="w-4 h-4" />}
                onClick={handleDownloadPdf}
                className="min-h-11 flex-1 whitespace-nowrap md:min-h-10"
              >
                Download
              </Button>
            </div>
            <p className="text-xs text-secondary">Mark as presented books the quote as sent without emailing, for quotes you hand over in person.</p>
          </div>
        </div>
      </Modal>

      <UnsavedChangesModal
        open={blocker.state === 'blocked'}
        onStay={() => blocker.reset?.()}
        onLeave={() => blocker.proceed?.()}
      />

      {showSaveTemplateModal && (
        <Modal open={showSaveTemplateModal} onClose={() => setShowSaveTemplateModal(false)} title="Save as template" footer={
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <Button variant="secondary" onClick={() => setShowSaveTemplateModal(false)} className="min-h-11 w-full sm:w-auto">
              Cancel
            </Button>
            <Button onClick={handleSaveTemplate} disabled={!templateName.trim()} className="min-h-11 w-full sm:w-auto">
              Save template
            </Button>
          </div>
        }>
          <div className="space-y-4">
            <div>
              <label className="block text-sm font-medium mb-1">Template name</label>
              <input
                value={templateName}
                onChange={(e) => setTemplateName(e.target.value)}
                placeholder="e.g., 2026 Soybean Program"
                className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg"
              />
            </div>
            <div>
              <label className="block text-sm font-medium mb-1">Description (optional)</label>
              <textarea
                value={templateDescription}
                onChange={(e) => setTemplateDescription(e.target.value)}
                placeholder="When to use this template..."
                rows={2}
                className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg"
              />
            </div>
          </div>
        </Modal>
      )}

      {showDrawModal && (
        <Modal open={showDrawModal} onClose={() => setShowDrawModal(false)} title="Draw from booking" footer={
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <Button variant="secondary" onClick={() => setShowDrawModal(false)} className="min-h-11 w-full sm:w-auto">
              Cancel
            </Button>
            <Button
              onClick={() => handleDrawDown()}
              disabled={drawing || drawLoading || !drawRows.some((r) => (parseFloat(r.qty) || 0) > 0)}
              className="min-h-11 w-full sm:w-auto"
            >
              {drawing ? 'Creating…' : 'Create order'}
            </Button>
          </div>
        }>
          <div className="space-y-4">
            <p className="text-sm text-secondary">
              Enter how much of each booked product to send now. The quote keeps the
              remaining balance and stays open until it is fully drawn. You can send more than
              is left: the extra goes on its own order at the price you choose.
            </p>
            {pendingDraw?.expired && (
              <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 text-amber-800 text-sm flex items-start justify-between gap-3">
                <p>
                  Your last draw from this booking ({new Date(pendingDraw.sentAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}) did not finish
                  and may have gone through, but it can no longer be finished safely. Check the orders on this booking before drawing again.
                </p>
                <Button
                  size="sm"
                  onClick={() => {
                    clearDrawNotes();
                    setPendingDraw(null);
                  }}
                  className="shrink-0 min-h-11 md:min-h-10"
                >
                  I checked
                </Button>
              </div>
            )}
            {pendingDraw && !pendingDraw.expired && (
              <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 text-amber-800 text-sm flex items-start justify-between gap-3">
                <p>
                  Your last draw from this booking ({new Date(pendingDraw.sentAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}) got no reply,
                  so it may already have gone through. Finish it to get that order: it is made once, never twice.
                </p>
                <Button
                  size="sm"
                  onClick={() => handleDrawDown(pendingDraw)}
                  disabled={drawing}
                  className="shrink-0 min-h-11 md:min-h-10"
                >
                  Finish it
                </Button>
              </div>
            )}
            {drawLoading ? (
              <p className="text-sm text-secondary">Loading booking balance…</p>
            ) : (
              <BookingDrawLines rows={drawRows} onChange={setDrawRows} drawing={drawing} stacked={isPhone} />
            )}
          </div>
        </Modal>
      )}

      {showRolloverModal && (
        <Modal open={showRolloverModal} onClose={() => setShowRolloverModal(false)} title="Roll over to new season" footer={
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <Button variant="secondary" onClick={() => setShowRolloverModal(false)} className="min-h-11 w-full sm:w-auto">
              Cancel
            </Button>
            <Button onClick={handleRollover} disabled={quoteId !== null && rollingOverIds.has(quoteId)} className="min-h-11 w-full sm:w-auto">
              Roll over
            </Button>
          </div>
        }>
          <div className="space-y-4">
            <p className="text-sm text-secondary">
              Creates a new draft quote with the same products and program structure,
              but with updated pricing from current product prices. On an open booking, a product that
              is turned off (off-season) and still has anything left must be turned back on first; on a
              finished booking it is left out, and you are told which.
              An open booking's sections keep their level (Firm, Maybe or Just quoting), and their
              need dates move to the target season; Firm holds stock once the new quote is sent.
              A finished booking starts as Just quoting with no need dates.
            </p>
            <div>
              <label htmlFor="rollover-season" className="block text-sm font-medium mb-1">Target season</label>
              <input
                id="rollover-season"
                type="number"
                disabled={quoteId !== null && rollingOverIds.has(quoteId)}
                value={rolloverSeason}
                onChange={(e) => setRolloverSeason(parseInt(e.target.value))}
                className="w-32 px-3 py-2 text-sm border border-gray-200 rounded-lg"
              />
            </div>
          </div>
        </Modal>
      )}

      <RecordVersionConflictDialog
        open={staleSaveOpen}
        entityLabel="quote"
        onKeepEditing={() => {
          // The dialog is no longer offering to recover anything, so its recorded
          // origin must not outlive it. Keeping the record here is what let a
          // dismissed conflict on one quote block the next quote's release.
          staleSaveConflictScopeRef.current = null;
          setStaleSaveOpen(false);
        }}
        onReload={reloadAfterStaleSave}
      />

      {lastSentVersion && (
        <ConfirmModal
          open={confirmRewindOpen}
          onClose={() => setConfirmRewindOpen(false)}
          onConfirm={async () => {
            setConfirmRewindOpen(false);
            await handleRestoreVersion(lastSentVersion.id, lastSentVersion.version_number);
          }}
          title={`Rewind to version ${lastSentVersion.version_number}?`}
          message={`Put this quote back to version ${lastSentVersion.version_number}, the version last sent to the customer? Changes made since then, saved or not, are discarded, and every section's Timing and Confidence are cleared. The sales rep stays as it is now.`}
          confirmLabel={`Rewind to version ${lastSentVersion.version_number}`}
          variant="info"
          icon={RotateCcw}
        />
      )}

      {/* Decision 4: names the product and its amount, and the quote total without the line (the page's totals rule). */}
      {(() => {
        const target = removeLineTarget && sections.find((sec) => sec._key === removeLineTarget.sectionKey)
          ?.items.find((item) => item._key === removeLineTarget.itemKey);
        if (!removeLineTarget || !target) return null;
        const prod = target.product || products.find((p) => p.id === target.product_id);
        const unit = prod?.inventory_unit;
        const quantity = target.total_units_needed ? `, ${target.total_units_needed.toLocaleString()}${unit ? ` ${unit}` : ''}` : '';
        const totalAfter = quoteTotals(sections.map((sec) => (sec._key === removeLineTarget.sectionKey
          ? { ...sec, items: sec.items.filter((item) => item._key !== removeLineTarget.itemKey) }
          : sec))).totalPrice;
        return (
          <ConfirmModal
            open
            onClose={() => setRemoveLineTarget(null)}
            onConfirm={() => {
              removeItem(removeLineTarget.sectionKey, removeLineTarget.itemKey);
              setRemoveLineTarget(null);
            }}
            title="Remove this line?"
            message={`${prod?.product_name ?? 'This line'}${quantity}, ${fmt(target.total_price)}. The quote total drops to ${fmt(totalAfter)}.`}
            confirmLabel="Remove line"
            cancelLabel="Keep line"
            variant="danger"
          />
        );
      })()}

      {/* B3 (PR 1): names the section and its line count; a booked quote's saved section says what Save changes. */}
      {(() => {
        const target = removeSectionTarget ? sections.find((sec) => sec._key === removeSectionTarget) : undefined;
        if (!target) return null;
        return (
          <ConfirmModal
            open
            onClose={() => setRemoveSectionTarget(null)}
            onConfirm={() => {
              setRemoveSectionTarget(null);
              const blocked = removeSectionBlockedReason(target);
              if (blocked) { toast('warning', blocked); return; }
              removeSectionKeepFocus(target._key);
            }}
            title="Remove this section?"
            message={removeSectionMessage({
              name: target.section_name,
              lineCount: passLineCount(target.items),
              booked: !!target.id && (currentStatus === 'sent' || currentStatus === 'revised'),
              // Held now: the same per-product match the section's "Held for this booking" line uses.
              held: target.confidence_loaded === 'firm'
                && target.items.some((item) => !!item.product_id && activePlannedHolds.some((hold) => hold.product_id === item.product_id)),
            })}
            confirmLabel="Remove section"
            cancelLabel="Keep section"
            variant="danger"
          />
        );
      })()}

      <ConfirmModal
        open={templateToConfirm !== null && !id && templateToConfirm.customerId === customerId}
        onClose={() => setTemplateToConfirm(null)}
        onConfirm={() => {
          const picked = templateToConfirm;
          setTemplateToConfirm(null);
          if (picked && !id && picked.customerId === customerId) void createFromTemplate(picked.templateId);
        }}
        title="Start from this template?"
        message="The template makes a new draft at the price tier and split set for this customer. What you changed on this page (lines, notes, expiry, tier, split, sales rep or Planned) will not be kept."
        confirmLabel="Use template"
        cancelLabel="Keep editing"
        variant="warning"
        icon={AlertTriangle}
      />

      <ConfirmModal
        open={confirmBookAsOrderOpen}
        onClose={() => setConfirmBookAsOrderOpen(false)}
        onConfirm={handleBookAsOrder}
        title="Book and draw all?"
        message="Mark this quote as sent (booked) and draw the whole booking into one order now?"
        confirmLabel="Book and draw all"
        variant="info"
        icon={ShoppingCart}
        loading={bookingAsOrder || converting}
      />

      <ConfirmModal
        open={levelReminder !== null}
        onClose={() => setLevelReminder(null)}
        onConfirm={() => {
          const pending = levelReminder;
          setLevelReminder(null);
          if (pending && pending.quoteId === `${id ?? ''}|${quoteId ?? ''}`) pending.run();
        }}
        title={`${levelReminder?.verb ?? 'Send'} with ${levelReminder?.names.length === 1 ? '1 section' : `${levelReminder?.names.length ?? 0} sections`} just quoting?`}
        message={`${levelReminder?.names.length === 1 ? "This section is just a quote and won't reserve or buy stock" : "These sections are just a quote and won't reserve or buy stock"}: ${levelReminder?.names.join(', ') ?? ''}. Set ${levelReminder?.names.length === 1 ? 'it' : 'them'} to Firm or Maybe first if the grower is counting on ${levelReminder?.names.length === 1 ? 'it' : 'them'}.`}
        confirmLabel={levelReminder?.verb ?? 'Continue'}
        cancelLabel="Go back"
        variant="warning"
        icon={AlertTriangle}
      />

      <ConfirmModal
        open={acresCheck !== null}
        onClose={() => acresCheck?.answer(false)}
        onConfirm={() => acresCheck?.answer(true)}
        title="Check the auto-filled acres"
        message={`${acresCheck?.lines.length === 1 ? '1 line has' : `${acresCheck?.lines.length ?? 0} lines have`} acres filled in automatically (highlighted in yellow): ${acresCheck?.lines.join('; ') ?? ''}. They can set the quantity, the price and the treated acres. Are they right?`}
        confirmLabel="Yes, they're right"
        cancelLabel="Let me check"
        variant="warning"
        icon={AlertTriangle}
      />

      <ConfirmModal
        open={manualPriceCheck !== null}
        onClose={() => manualPriceCheck?.answer(false)}
        onConfirm={() => manualPriceCheck?.answer(true)}
        title="Check the prices set by hand"
        message={`${manualPriceCheck?.lines.length === 1 ? '1 line keeps' : `${manualPriceCheck?.lines.length ?? 0} lines keep`} a price set by hand, shown beside the tier price on screen: ${manualPriceCheck?.lines.join('; ') ?? ''}. A duplicated quote copies them. Keep them for this send?`}
        confirmLabel="Keep them and send"
        cancelLabel="Let me check"
        variant="warning"
        icon={AlertTriangle}
      />

      <ConfirmModal
        open={confirmDeclineOpen}
        onClose={() => setConfirmDeclineOpen(false)}
        onConfirm={() => setTerminalStatus('declined')}
        title="Decline this quote?"
        message={`Mark quote ${quoteNumber} as declined? This releases any inventory holds. It is final, though an admin can reopen it later if needed.`}
        confirmLabel="Decline quote"
        variant="danger"
        icon={XCircle}
        loading={statusActionLoading}
      />

      <ConfirmModal
        open={confirmCancelOpen}
        onClose={() => setConfirmCancelOpen(false)}
        onConfirm={() => setTerminalStatus('cancelled')}
        title="Cancel this quote?"
        cancelLabel="Keep quote"
        message={`Cancel quote ${quoteNumber}? This releases any inventory holds. It is final, though an admin can reopen it later if needed.`}
        confirmLabel="Cancel quote"
        variant="danger"
        icon={Ban}
        loading={statusActionLoading}
      />

      <ConfirmModal
        open={confirmCloseAppliedOpen}
        onClose={() => setConfirmCloseAppliedOpen(false)}
        onConfirm={handleCloseAsApplied}
        title="Close booking as applied?"
        message={`Close booking ${quoteNumber} as fulfilled by application. We applied the product for the customer. Any product still unapplied goes back to free inventory. The customer was already billed through each job's application invoice, so this never bills again. This is terminal.`}
        confirmLabel="Close booking"
        icon={CheckCircle}
        loading={closingApplied}
      />

      <ConfirmModal
        open={confirmCloseShortOpen}
        onClose={() => setConfirmCloseShortOpen(false)}
        onConfirm={handleCloseAsShort}
        title="Close booking short?"
        message={`Close booking ${quoteNumber} short? Use this when the customer won't take the rest of this booking (the customer walked away). The un-fulfilled remainder is released back to free inventory. Any product already drawn was billed on its order, so this never bills again. This is terminal. (If jobs are still scheduled against this booking, cancel or complete them first.)`}
        confirmLabel="Close booking"
        icon={PackageOpen}
        loading={closingShort}
      />

      <ConfirmModal
        // Closed once its section is gone: browser Back to another booking must not leave it open there (Sol round 7).
        open={sections.some((s) => s._key === confirmDraftScheduleKey)}
        onClose={() => setConfirmDraftScheduleKey(null)}
        onConfirm={() => { const k = confirmDraftScheduleKey; setConfirmDraftScheduleKey(null); if (k) handleScheduleJob(k); }}
        title={currentStatus === 'draft' ? 'Schedule job from a draft booking?' : 'Schedule the quantity entered by hand?'}
        message={scheduleConfirmMessage(typedQuantityWarning(confirmDraftScheduleKey), currentStatus === 'draft')}
        confirmLabel="Schedule anyway"
        icon={CalendarClock}
      />

      {showRevertModal && (
        <Modal open={showRevertModal} onClose={() => { if (!reverting) { setShowRevertModal(false); setRevertReason(''); } }} title={`${revertLabel} quote`} footer={
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <Button
              variant="secondary"
              onClick={() => { setShowRevertModal(false); setRevertReason(''); }}
              disabled={reverting}
              className="min-h-11 w-full sm:w-auto"
            >
              Cancel
            </Button>
            <Button
              onClick={handleRevertStatus}
              disabled={reverting || !revertReason.trim()}
              className="min-h-11 w-full sm:w-auto"
            >
              {reverting ? 'Reopening…' : revertLabel}
            </Button>
          </div>
        }>
          <div className="space-y-4">
            <p className="text-sm text-secondary">
              Reopens quote {quoteNumber} back to <strong>Booked</strong> so it can be edited,
              re-sent, or drawn from again.{' '}
              {currentStatus === 'accepted'
                ? 'Blocked if an order has already been created from this quote.'
                : 'The quote re-enters the active pipeline.'}
            </p>
            <div>
              <label className="block text-sm font-medium mb-1">Reason <span className="text-red-600">*</span></label>
              <textarea
                value={revertReason}
                onChange={(e) => setRevertReason(e.target.value)}
                maxLength={MAX_REVERT_REASON_LENGTH}
                rows={3}
                placeholder="Why is this quote being reopened?"
                className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
              />
              <p className="mt-1 text-xs text-secondary text-right">
                {revertReason.length}/{MAX_REVERT_REASON_LENGTH}
              </p>
            </div>
          </div>
        </Modal>
      )}

      <ConfirmModal
        open={duplicateOrderConfirmOpen}
        onClose={() => setDuplicateOrderConfirmOpen(false)}
        onConfirm={executeConvertToOrder}
        title="Draw the whole booking anyway?"
        message={duplicateOrderMsg}
        confirmLabel="Create order anyway"
        variant="warning"
      />

      {saveProblems.length > 0 && (
        <div role="region" aria-label="Problems to fix before saving"
          className={`sticky z-20 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800 shadow-lg ${hasBottomBar ? 'bottom-[calc(7.5rem+env(safe-area-inset-bottom))]' : 'bottom-4'}`}>
          <div className="flex items-center justify-between gap-3">
            <p className="font-semibold">{notSavedMessage(saveProblems.length)}</p>
            <button type="button" onClick={() => setSaveProblemsFor(null)} className="min-h-11 md:min-h-8 px-2 font-medium underline">
              Hide
            </button>
          </div>
          <ul className="max-h-24 overflow-y-auto">
            {saveProblems.map((problem, index) => (
              <li key={index}>
                <button type="button" onClick={() => goToProblem(problem.target)}
                  className="min-h-11 md:min-h-8 w-full text-left underline-offset-2 hover:underline">
                  {problem.message}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Phone: sticky above MobileBottomNav (min-h-11 + 1px border + safe area); -mx-4 undoes AppLayout main p-4.
          It sits in the page flow, so it never covers the last content. */}
      {hasBottomBar && (
        <div data-testid="quote-bottom-bar" className="sticky bottom-[calc(2.75rem+1px+env(safe-area-inset-bottom))] z-20 -mx-4 flex gap-2 border-t border-gray-200 bg-white px-4 pb-3.5 pt-2.5 shadow-[0_-1px_4px_rgba(0,0,0,0.08)]">
          {showSaveDraft && saveDraftButton('flex-1')}
          {greenAction && <div className="flex flex-[1.4] [&>*]:w-full">{greenAction}</div>}
        </div>
      )}
    </div>
  );
}

const NOTICE_TONES = {
  info: 'bg-blue-50 border-blue-100 text-blue-900',
  warn: 'bg-amber-50 border-amber-200 text-amber-800',
  brand: 'bg-crx-green-tint border-crx-green/20 text-crx-green',
} as const;

/** One-line page notice: icon, text (long help behind a HelpTip in the text), then its actions. */
function Notice({ tone, icon, actions, role, children }: {
  tone: keyof typeof NOTICE_TONES;
  icon: ReactNode;
  actions?: ReactNode;
  role?: 'status';
  children: ReactNode;
}) {
  return (
    <div role={role} className={`flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-3.5 py-2.5 text-sm ${NOTICE_TONES[tone]}`}>
      <div className="flex min-w-0 flex-[1_1_20rem] items-start gap-2">
        <span className="mt-0.5 shrink-0">{icon}</span>
        <div className="flex min-w-0 flex-wrap items-center gap-x-1">{children}</div>
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}
