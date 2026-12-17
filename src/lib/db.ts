import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../types/supabase';
import { Sentry } from './sentry';
export { sanitizeError } from './errorSanitizer';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error(
    'Missing required environment variables: VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY must be set'
  );
}

const authLogoutUrl = new URL('auth/v1/logout', `${supabaseUrl.trim().replace(/\/$/, '')}/`).href;

export const supabase = createClient<Database>(supabaseUrl, supabaseAnonKey, {
  auth: {
    // Keep the session alive across page reloads and tab switches
    persistSession: true,
    // Automatically refresh the token before it expires — prevents
    // the user from being kicked out mid-workflow
    autoRefreshToken: true,
    // Detect OAuth/magic-link tokens in the URL after redirect
    detectSessionInUrl: true,
    // Use localStorage so the session survives tab switches and
    // browser restarts (default, but explicit for clarity)
    storage: window.localStorage,
  },
  global: {
    fetch: (url, options = {}) => {
      const requestId = crypto.randomUUID();
      const headers = new Headers(options.headers);
      headers.set('X-Request-ID', requestId);
      Sentry.addBreadcrumb({
        category: 'supabase',
        message: `${options.method || 'GET'} ${typeof url === 'string' ? url.replace(supabaseUrl, '') : url}`,
        data: { requestId },
        level: 'info',
      });
      if (options.method === 'POST' && typeof url === 'string' && url.split('?', 1)[0] === authLogoutUrl) {
        // Abort the request itself so the SDK can reach the existing device-only fallback.
        return fetch(url, { ...options, headers, signal: options.signal ?? AbortSignal.timeout(3_000) });
      }
      return fetch(url, { ...options, headers });
    },
  },
});

/**
 * Check a Supabase mutation result for silent RLS failures.
 * RLS-blocked updates/deletes return { data: null, count: 0 } with no error.
 * Call this after any .update() or .delete() to verify rows were affected.
 */
/**
 * Assert that an RPC call returned non-null data.
 * Supabase returns { data: null, error: null } when RLS denies access to
 * SECURITY DEFINER functions — this catches that silent failure.
 */
export function assertRpcResult<T>(data: unknown, rpcName: string): T {
  if (data === null || data === undefined) {
    throw new Error(`${rpcName} returned no data — operation may have been denied`);
  }
  return data as T;
}

export function checkMutationResult(
  result: { error: unknown; data: unknown; count?: number | null },
  operation: string
): void {
  if (result.error) throw result.error;
  // Audit #14: `data: null` is a silent RLS denial when `.select()` was used.
  // `.select()` returns `[]` (no match) or `[...rows]`; `.select().single()`
  // returns the row or null. In both cases, `data === null` after a mutation
  // means the row wasn't visible to the caller — treat as denied.
  if (result.data === null || result.data === undefined) {
    throw new Error(`${operation} failed: no rows were affected. You may not have permission.`);
  }
  if (Array.isArray(result.data) && result.data.length === 0) {
    throw new Error(`${operation} failed: no rows were affected. You may not have permission.`);
  }
}

/**
 * Canonical machine-readable error tokens raised by SECURITY DEFINER RPCs.
 *
 * Convention: SQL raises `'<TOKEN>'` or `'<TOKEN>: <human readable suffix>'`.
 * TS callers detect the token with `hasRpcCode(err, RpcErrorCodes.X)` rather
 * than substring matching the human suffix (which is fragile if the SQL
 * message text ever changes).
 *
 * Add new tokens here when you create a new RPC that uses this pattern. The
 * `as const` + indexed access type below makes the union exhaustive — a typo
 * at any callsite (`hasRpcCode(err, 'INSUFFICIENT_HOLD_INVENORY')`) becomes a
 * compile error.
 */
export const RpcErrorCodes = {
  RECEIVING_SHORT_FILLS_LINE: 'RECEIVING_SHORT_FILLS_LINE',
  CALLBACK_ACCESS_DENIED: 'CALLBACK_ACCESS_DENIED',
  CALLBACK_ALREADY_RECORDED: 'CALLBACK_ALREADY_RECORDED',
  CALLBACK_DATE_IN_PAST: 'CALLBACK_DATE_IN_PAST',
  CALLBACK_REPLAY_PAYLOAD_MISMATCH: 'CALLBACK_REPLAY_PAYLOAD_MISMATCH',
  CALLBACK_TASK_CHANGED: 'CALLBACK_TASK_CHANGED',
  CALLBACK_TASK_UNAVAILABLE: 'CALLBACK_TASK_UNAVAILABLE',
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  ACTOR_MISMATCH: 'ACTOR_MISMATCH',
  INSUFFICIENT_ROLE: 'INSUFFICIENT_ROLE',
  FORBIDDEN: 'FORBIDDEN',
  INVALID_HOLD_TYPE: 'INVALID_HOLD_TYPE',
  INVALID_QUANTITY: 'INVALID_QUANTITY',
  FORCE_REQUIRES_ADMIN: 'FORCE_REQUIRES_ADMIN',
  FORCE_REQUIRES_REASON: 'FORCE_REQUIRES_REASON',
  INSUFFICIENT_HOLD_INVENTORY: 'INSUFFICIENT_HOLD_INVENTORY',
  INVENTORY_NOT_FOUND: 'INVENTORY_NOT_FOUND',
  // adjust_inventory (20260911120000): a NULL, NaN or infinite delta is refused.
  INVALID_ADJUSTMENT_QUANTITY: 'INVALID_ADJUSTMENT_QUANTITY',
  // adjust_inventory cutover trigger: a receipt written without actor/fingerprint
  // binding (an old-body call caught mid-apply) is refused and the call rolls back.
  ADJUST_INVENTORY_UNBOUND_RECEIPT: 'ADJUST_INVENTORY_UNBOUND_RECEIPT',
  // save_purchase_order — global bulk-import claim identity guards
  BULK_PO_VENDOR_REQUIRED: 'BULK_PO_VENDOR_REQUIRED',
  BULK_PO_INTENT_VENDOR_CONFLICT: 'BULK_PO_INTENT_VENDOR_CONFLICT',
  // draw_down_quote / convert_quote_to_order booking guards (sell-side roadmap #1)
  BOOKING_CLOSED: 'BOOKING_CLOSED',
  BOOKING_OVERDRAWN: 'BOOKING_OVERDRAWN',
  BOOKING_PARTIALLY_DRAWN: 'BOOKING_PARTIALLY_DRAWN',
  BOOKING_FULLY_DRAWN: 'BOOKING_FULLY_DRAWN',
  BOOKING_DRAW_ORDER_LOCKED: 'BOOKING_DRAW_ORDER_LOCKED',
  // 20270420160000: a booking that already has a rolled-over booking (not deleted)
  ROLLOVER_ALREADY_ROLLED: 'ROLLOVER_ALREADY_ROLLED',
  // 20270420170000 (B7): the rollover close finds open work on the old booking.
  ROLLOVER_SOURCE_HAS_OPEN_WORK: 'ROLLOVER_SOURCE_HAS_OPEN_WORK',
  // 20270424000000: a template or rollover with nothing left but turned-off (off-season) products.
  QUOTE_ALL_PRODUCTS_TURNED_OFF: 'QUOTE_ALL_PRODUCTS_TURNED_OFF',
  // 20270424000000: an open booking whose turned-off product still has anything left to roll over (Taha 2026-12-11, option 2).
  ROLLOVER_PRODUCT_TURNED_OFF: 'ROLLOVER_PRODUCT_TURNED_OFF',
  // 20270420170000 (B7): a rolled-over booking's first send names the product or section to fix.
  ROLLOVER_SOURCE_CHANGED: 'ROLLOVER_SOURCE_CHANGED',
  ROLLOVER_FIRM_NEEDS_DATE: 'ROLLOVER_FIRM_NEEDS_DATE',
  ROLLOVER_SOURCE_NOT_SENT: 'ROLLOVER_SOURCE_NOT_SENT',
  // 20270427160400 (KI-193): a never-sent draft's first send names a line that is not ready (save it first).
  QUOTE_FIRST_SEND_NOT_READY: 'QUOTE_FIRST_SEND_NOT_READY',
  EMPTY_DRAW: 'EMPTY_DRAW',
  // restore_quote_version, once 20260816120000 is applied. A version restore
  // mints brand-new quote_items ids, so it cannot carry the per-line billing
  // provenance a draw stamps. Rather than drop that provenance (which was
  // proven to overbill across a restore that changes the line partition), the
  // server refuses the restore outright once the booking has been drawn.
  QUOTE_RESTORE_BLOCKED_BY_DRAW: 'QUOTE_RESTORE_BLOCKED_BY_DRAW',
  // The sent-price lock (migration 20261027040000): Convert, Partial Order, Schedule Job and an
  // accepted save refuse a quote whose prices, lines or customer differ from the version last
  // sent. The detail after the token is a plain-English instruction (re-send, or rewind).
  QUOTE_RESEND_REQUIRED: 'QUOTE_RESEND_REQUIRED',
  // create_job_from_quote_section (#3866): only an admin or the booking's saved rep may schedule a job.
  QUOTE_NOT_YOUR_BOOKING: 'QUOTE_NOT_YOUR_BOOKING',
  // A quote becomes sent or revised only once a version was sent (migration 20261105160000).
  QUOTE_SEND_REQUIRED: 'QUOTE_SEND_REQUIRED',
  // draw_down_quote per-tier order lines (migration 20260816120000). A booked
  // line with no unit price cannot be billed, and the split lines must add back
  // up to the quantity requested.
  BOOKED_PRICE_REQUIRED: 'BOOKED_PRICE_REQUIRED',
  // save_job raises the bare token (`RAISE EXCEPTION 'SHARE_NOT_100' USING
  // DETAIL = ...`) when a job's field shares do not total 100%. JobDetail used
  // to detect it with `err instanceof Error && err.message.includes(...)`, which
  // was dead on arrival: save_job's refusal arrives as a plain PostgREST object,
  // so the guard never matched and the friendly message never fired for a real
  // refusal. Registering the token here lets the caller use the object-aware
  // hasRpcCode() instead.
  SHARE_NOT_100: 'SHARE_NOT_100',
  PAYER_PROGRAM_ACCESS_DENIED: 'PAYER_PROGRAM_ACCESS_DENIED',
  PAYER_PROGRAM_NOT_OWNER: 'PAYER_PROGRAM_NOT_OWNER',
  PAYER_PROGRAM_LINK_CHANGED: 'PAYER_PROGRAM_LINK_CHANGED',
  PAYER_PROGRAM_PLAN_UNAVAILABLE: 'PAYER_PROGRAM_PLAN_UNAVAILABLE',
  PAYER_PROGRAM_JOB_UNAVAILABLE: 'PAYER_PROGRAM_JOB_UNAVAILABLE',
  PAYER_PROGRAM_BUSY: 'PAYER_PROGRAM_BUSY',
  // The product rate lock (migration 20261107060000): a rate change while locked, a correction of a
  // product changed since it was loaded, and a correction once rates were unlocked.
  PRODUCT_RATES_LOCKED: 'PRODUCT_RATES_LOCKED',
  PRODUCT_RATES_STALE: 'PRODUCT_RATES_STALE',
  PRODUCT_RATES_NOT_LOCKED: 'PRODUCT_RATES_NOT_LOCKED',
  PRODUCT_RATE_PREVIEW_CHANGED: 'PRODUCT_RATE_PREVIEW_CHANGED',
  // Tote fill (migration 20261117130000): stock, units, source or catalog cost changed since the preview.
  TOTE_FILL_PREVIEW_CHANGED: 'TOTE_FILL_PREVIEW_CHANGED',
  // Product parents (migration 20261108120000): the parent, a size or the sizes changed since loaded or previewed.
  PRODUCT_PARENT_STALE: 'PRODUCT_PARENT_STALE',
  PRODUCT_PARENT_SIZE_STALE: 'PRODUCT_PARENT_SIZE_STALE',
  PRODUCT_PARENT_RATES_STALE: 'PRODUCT_PARENT_RATES_STALE',
  // RT-4a rate cut-over (migration 20270125100000): changed since the preview, or already switched.
  PRODUCT_PARENT_CUTOVER_STALE: 'PRODUCT_PARENT_CUTOVER_STALE',
  PRODUCT_PARENT_CUTOVER_ALREADY_APPROVED: 'PRODUCT_PARENT_CUTOVER_ALREADY_APPROVED',
  PRODUCT_PARENT_CUTOVER_ALREADY_LEGACY: 'PRODUCT_PARENT_CUTOVER_ALREADY_LEGACY',
  PRODUCT_PARENT_CUTOVER_OVER_LABEL: 'PRODUCT_PARENT_CUTOVER_OVER_LABEL',
  PRODUCT_PARENT_CUTOVER_OVER_LABEL_REASON_TOO_LONG: 'PRODUCT_PARENT_CUTOVER_OVER_LABEL_REASON_TOO_LONG',
  // Setup workbook chemistry: definitive tab refusal codes from the workbook RPCs.
  WORKBOOK_WEIGHTS_REFUSED: 'WORKBOOK_WEIGHTS_REFUSED',
  WORKBOOK_INGREDIENTS_REFUSED: 'WORKBOOK_INGREDIENTS_REFUSED',
  WORKBOOK_NOTHING_TO_SAVE: 'WORKBOOK_NOTHING_TO_SAVE',
  // Crop + timing choices (migration 20261229120000): the choice changed since it was loaded.
  USE_TIMING_STALE: 'USE_TIMING_STALE',
  // Product weights (migration 20261207100000): a weight screen older than the subject, a lower-trust value
  // that needs Correct weight, and a draft entered for a pack or formulation that has since changed.
  PRODUCT_WEIGHT_STALE: 'PRODUCT_WEIGHT_STALE',
  PRODUCT_WEIGHT_LOWER_TRUST: 'PRODUCT_WEIGHT_LOWER_TRUST',
  PRODUCT_WEIGHT_BASIS_CHANGED: 'PRODUCT_WEIGHT_BASIS_CHANGED',
  PRODUCT_WEIGHT_BRANDS_CHANGED: 'PRODUCT_WEIGHT_BRANDS_CHANGED',
  PRODUCT_WEIGHT_NOT_ELIGIBLE: 'PRODUCT_WEIGHT_NOT_ELIGIBLE',
  PRODUCT_WEIGHT_NOT_LIQUID: 'PRODUCT_WEIGHT_NOT_LIQUID',
  PRODUCT_WEIGHT_REVIEW_NOT_OPEN: 'PRODUCT_WEIGHT_REVIEW_NOT_OPEN',
  PRODUCT_WEIGHT_REVIEW_RELOAD: 'PRODUCT_WEIGHT_REVIEW_RELOAD',
  // Parent brands (migration 20261123120000): grouping still off, and a grouped size's brands kept on its parent.
  PRODUCT_PARENT_GROUPING_NOT_OPEN: 'PRODUCT_PARENT_GROUPING_NOT_OPEN',
  PRODUCT_BRANDS_BELONG_TO_PARENT: 'PRODUCT_BRANDS_BELONG_TO_PARENT',
  // Raised by the screen, not SQL: the size joined, left or moved parents since its brand list loaded.
  PRODUCT_BRANDS_PARENT_CHANGED: 'PRODUCT_BRANDS_PARENT_CHANGED',
  CMP_STALE: 'CMP_STALE',
  CMP_IMPACT_CHANGED: 'CMP_IMPACT_CHANGED',
  // Delivery brands (20270104120000): someone else saved this delivery's brands since the screen loaded,
  // and a correction that would change a posted invoice.
  BRAND_PICKS_CHANGED: 'BRAND_PICKS_CHANGED',
  INVOICE_POSTED: 'INVOICE_POSTED',
  COST_BASIS_REQUIRED: 'COST_BASIS_REQUIRED',
  COST_BASIS_CENTS_REQUIRED: 'COST_BASIS_CENTS_REQUIRED',
  DRAW_ALLOCATION_MISMATCH: 'DRAW_ALLOCATION_MISMATCH',
  // Same migration: a draw line that matches no booked price tier, and a tier
  // asked to give up more units than were booked at it. Both are fail-closed
  // refusals with plain-English server messages, surfaced verbatim by the draw
  // modal's generic error branch — registered here so they are inside the typed
  // contract rather than only inside the SQL.
  DRAW_MIXED_TIER_UNMATCHED_LINE: 'DRAW_MIXED_TIER_UNMATCHED_LINE',
  DRAW_TIER_OVERCONSUMED: 'DRAW_TIER_OVERCONSUMED',
  // Same migration: a booked line carrying a negative or non-finite quantity
  // has no honest value to draw against. Runtime-reachable by the same draw
  // modal path as the two above, so it belongs in the typed contract too.
  BOOKING_QUANTITY_INVALID: 'BOOKING_QUANTITY_INVALID',
  // draw_down_quote intent wrapper: reject malformed product identifiers with
  // a governed token before PostgreSQL attempts the UUID cast.
  BOOKING_PRODUCT_INVALID: 'BOOKING_PRODUCT_INVALID',
  BOOKING_QUANTITY_PRECISION: 'BOOKING_QUANTITY_PRECISION',
  // draw_down_quote cutover barrier (migration 20260816110000). Raised only
  // while the tier-split cutover holds its advisory key; the draw is refused
  // instantly having written nothing, and retrying after the cutover succeeds.
  DRAW_DOWN_CUTOVER_IN_PROGRESS: 'DRAW_DOWN_CUTOVER_IN_PROGRESS',
  // close_quote_as_short — refuses while scheduled/in-progress jobs still exist (U5 #1)
  BOOKING_HAS_ACTIVE_JOBS: 'BOOKING_HAS_ACTIVE_JOBS',
  // create_job_from_quote_section — an accepted booking is a chemical sale; make a standalone job (U5 #103)
  QUOTE_ALREADY_CONVERTED: 'QUOTE_ALREADY_CONVERTED',
  JOB_QUOTE_UNIT_MISMATCH: 'JOB_QUOTE_UNIT_MISMATCH',
  // post_invoice / post_invoice_group ship-now-price-later gate (sell-side roadmap #2)
  PRICING_INCOMPLETE: 'PRICING_INCOMPLETE',
  // post_invoice / post_invoice_group deliver-before-billing gate (Wave A fix #5,
  // migration 20260813060000). A delivery-linked invoice cannot be posted until the
  // delivery is completed — the same click that corrects it to what actually went out.
  DELIVERY_NOT_COMPLETED: 'DELIVERY_NOT_COMPLETED',
  DELIVERY_MISSING: 'DELIVERY_MISSING',
  // post_invoice / post_invoice_group / batch_post_invoices reviewed-version binding (Goal 3,
  // migration 20261022022000): the saved invoice changed after the screen loaded it, or the
  // screen sent no version.
  INVOICE_CHANGED_SINCE_LOADED: 'INVOICE_CHANGED_SINCE_LOADED',
  INVOICE_VERSION_REQUIRED: 'INVOICE_VERSION_REQUIRED',
  // save_job edit-version check (20270302160000): the job changed after the page read its version.
  JOB_CHANGED_SINCE_LOADED: 'JOB_CHANGED_SINCE_LOADED',
  // return-credit COGS and year-end report guards (20260827041000/041100)
  RETURN_CREDIT_CUTOVER_IN_PROGRESS: 'RETURN_CREDIT_CUTOVER_IN_PROGRESS',
  CUSTOMER_SCOPE_DENIED: 'CUSTOMER_SCOPE_DENIED',
  PO_CUMULATIVE_BILLING_CONFIRMATION_REQUIRED: 'PO_CUMULATIVE_BILLING_CONFIRMATION_REQUIRED',
  // complete_cycle_count optimistic-concurrency refusal (20260831212415). Raised
  // when another client changed a counted quantity after the completing client
  // read its snapshot, so the completion would apply inventory adjustments the
  // operator never reviewed.
  CYCLE_COUNT_STALE_REVISION: 'CYCLE_COUNT_STALE_REVISION',
  // complete_cycle_count refusal when p_expected_item_revision is omitted entirely
  // (20260908120000). Only a client cached from before that migration can send no
  // revision; the server used to skip the staleness checks for it, which is the
  // defect being closed. The operator needs to reload to get the current build.
  CYCLE_COUNT_REVISION_REQUIRED: 'CYCLE_COUNT_REVISION_REQUIRED',
  RETURN_NOT_APPROVED: 'RETURN_NOT_APPROVED',
  RETURN_CREDIT_UNIT_MISMATCH: 'RETURN_CREDIT_UNIT_MISMATCH',
  RETURN_CREDIT_INVENTORY_UNIT_MISMATCH: 'RETURN_CREDIT_INVENTORY_UNIT_MISMATCH',
  RETURN_CREDIT_UNLINKED_COST_LINE: 'RETURN_CREDIT_UNLINKED_COST_LINE',
  RETURN_CREDIT_SOURCE_RECOGNITION_REQUIRED: 'RETURN_CREDIT_SOURCE_RECOGNITION_REQUIRED',
  RETURN_CREDIT_LEDGER_IMMUTABLE: 'RETURN_CREDIT_LEDGER_IMMUTABLE',
  RETURN_CREDIT_ISOLATION_UNSUPPORTED: 'RETURN_CREDIT_ISOLATION_UNSUPPORTED',
  RETURN_CREDIT_HEADER_RESULT_INVALID: 'RETURN_CREDIT_HEADER_RESULT_INVALID',
  RETURN_CREDIT_SOURCE_CONCURRENT: 'RETURN_CREDIT_SOURCE_CONCURRENT',
  RETURN_CREDIT_SOURCE_POST_REQUIRES_REISSUE: 'RETURN_CREDIT_SOURCE_POST_REQUIRES_REISSUE',
  RETURN_CREDIT_HEADER_IMMUTABLE: 'RETURN_CREDIT_HEADER_IMMUTABLE',
  RETURN_CREDIT_PARENT_IMMUTABLE: 'RETURN_CREDIT_PARENT_IMMUTABLE',
  RETURN_CREDIT_LINE_TOTAL_MISMATCH: 'RETURN_CREDIT_LINE_TOTAL_MISMATCH',
  RETURN_CREDIT_VOID_RELEASE_FAILED: 'RETURN_CREDIT_VOID_RELEASE_FAILED',
  RETURN_CREDIT_UNAPPLY_RELEASE_FAILED: 'RETURN_CREDIT_UNAPPLY_RELEASE_FAILED',
  ORDER_INVOICE_TERMINAL: 'ORDER_INVOICE_TERMINAL',
  // create_invoice_from_order — the order is split across fields; bill it per field owner
  ORDER_HAS_FIELD_SPLIT: 'ORDER_HAS_FIELD_SPLIT',
  ORDER_INVOICE_EXCEEDS_DELIVERED: 'ORDER_INVOICE_EXCEEDS_DELIVERED',
  ORDER_INVOICE_LINE_INVALID: 'ORDER_INVOICE_LINE_INVALID',
  // void_delivery / cancel_delivery — void the delivery's posted invoice first
  DELIVERY_HAS_POSTED_INVOICE: 'DELIVERY_HAS_POSTED_INVOICE',
  DELIVERY_COMPLETED_USE_VOID: 'DELIVERY_COMPLETED_USE_VOID',
  ORDER_LIFECYCLE_BUSY_RETRY: 'ORDER_LIFECYCLE_BUSY_RETRY',
  // price_order (sell-side roadmap #2 v2)
  INVALID_PRICE: 'INVALID_PRICE',
  ALREADY_PRICED: 'ALREADY_PRICED',
  ORDER_NOT_ACTIVE: 'ORDER_NOT_ACTIVE',
  // (booking-prepay earmark tokens PREPAY_CREDIT_NOT_FOUND / BOOKING_NOT_FOUND /
  // PREPAY_BOOKING_CUSTOMER_MISMATCH / PREPAY_CREDIT_IN_USE removed 2026-06-14 — the
  // earmark engine is shelved: docs/roadmap/shelved-earmark-engine/. They return with it.)
  // log_customer_interaction (CRM final-gauntlet retry-safety, 2026-07-17)
  INTERACTION_TYPE_INVALID: 'INTERACTION_TYPE_INVALID',
  INTERACTION_DIRECTION_INVALID: 'INTERACTION_DIRECTION_INVALID',
  INTERACTION_OCCURRED_AT_REQUIRED: 'INTERACTION_OCCURRED_AT_REQUIRED',
  INTERACTION_SUMMARY_REQUIRED: 'INTERACTION_SUMMARY_REQUIRED',
  INTERACTION_DURATION_INVALID: 'INTERACTION_DURATION_INVALID',
  INTERACTION_OUTCOME_INVALID: 'INTERACTION_OUTCOME_INVALID',
  INTERACTION_CONTACT_INVALID: 'INTERACTION_CONTACT_INVALID',
  INTERACTION_ACCESS_DENIED: 'INTERACTION_ACCESS_DENIED',
  INTERACTION_REPLAY_PAYLOAD_MISMATCH: 'INTERACTION_REPLAY_PAYLOAD_MISMATCH',
  FOLLOW_UP_TITLE_REQUIRED: 'FOLLOW_UP_TITLE_REQUIRED',
  // complete_team_note (Team Board delegation fix, 20260809130108)
  NOTE_ID_REQUIRED: 'NOTE_ID_REQUIRED',
  COMPLETED_FLAG_REQUIRED: 'COMPLETED_FLAG_REQUIRED',
  PROFILE_INACTIVE: 'PROFILE_INACTIVE',
  NOTE_NOT_FOUND: 'NOTE_NOT_FOUND',
  NOT_AUTHORIZED_TO_COMPLETE: 'NOT_AUTHORIZED_TO_COMPLETE',
  COMPLETE_REPLAY_PAYLOAD_MISMATCH: 'COMPLETE_REPLAY_PAYLOAD_MISMATCH',
  // create_rebate_claim / transition_rebate_claim (audit #33)
  PROGRAM_REQUIRED: 'PROGRAM_REQUIRED',
  QUANTITY_INVALID: 'QUANTITY_INVALID',
  CLAIM_AMOUNT_INVALID: 'CLAIM_AMOUNT_INVALID',
  CLAIM_ID_REQUIRED: 'CLAIM_ID_REQUIRED',
  STATUS_REQUIRED: 'STATUS_REQUIRED',
  CLAIM_NOT_FOUND: 'CLAIM_NOT_FOUND',
  INVALID_TRANSITION: 'INVALID_TRANSITION',
  PAID_AMOUNT_INVALID: 'PAID_AMOUNT_INVALID',
  // create_delivery_with_items / bulk_import_order / save_blend_recipe (audits #10, #31, #34)
  ORDER_ID_REQUIRED: 'ORDER_ID_REQUIRED',
  CUSTOMER_ID_REQUIRED: 'CUSTOMER_ID_REQUIRED',
  SCHEDULED_DATE_REQUIRED: 'SCHEDULED_DATE_REQUIRED',
  ITEMS_REQUIRED: 'ITEMS_REQUIRED',
  ITEMS_INVALID: 'ITEMS_INVALID',
  ITEM_INVALID: 'ITEM_INVALID',
  ORDER_NUMBER_REQUIRED: 'ORDER_NUMBER_REQUIRED',
  NAME_REQUIRED: 'NAME_REQUIRED',
  RECIPE_TYPE_INVALID: 'RECIPE_TYPE_INVALID',
  RECIPE_NOT_FOUND: 'RECIPE_NOT_FOUND',
  // create_delivery_with_items hardening (Codex 2026-05-17/18)
  ORDER_NOT_FOUND: 'ORDER_NOT_FOUND',
  CUSTOMER_ORDER_MISMATCH: 'CUSTOMER_ORDER_MISMATCH',
  ORDER_NOT_SCHEDULABLE: 'ORDER_NOT_SCHEDULABLE',
  ADDRESS_NOT_FOUND: 'ADDRESS_NOT_FOUND',
  ADDRESS_CUSTOMER_MISMATCH: 'ADDRESS_CUSTOMER_MISMATCH',
  ITEM_DUPLICATE_IN_REQUEST: 'ITEM_DUPLICATE_IN_REQUEST',
  ITEM_OVER_REMAINING_INCL_ACTIVE: 'ITEM_OVER_REMAINING_INCL_ACTIVE',
  ITEM_NOT_FOUND: 'ITEM_NOT_FOUND',
  ITEM_ORDER_MISMATCH: 'ITEM_ORDER_MISMATCH',
  ITEM_PRODUCT_MISMATCH: 'ITEM_PRODUCT_MISMATCH',
  // 2026-05-25 ultra-review RPC hardening
  COMMISSION_SPLIT_INVALID: 'COMMISSION_SPLIT_INVALID',
  SIGNATURE_REQUIRED: 'SIGNATURE_REQUIRED',
  REASON_REQUIRED: 'REASON_REQUIRED',
  INVALID_INVOICE_STATUS: 'INVALID_INVOICE_STATUS',
  INVALID_ORDER_STATUS: 'INVALID_ORDER_STATUS',
  INVALID_RETURN_STATUS: 'INVALID_RETURN_STATUS',
  INVALID_COMMISSION_PAYMENT_STATUS: 'INVALID_COMMISSION_PAYMENT_STATUS',
  INVOICE_NOT_FOUND: 'INVOICE_NOT_FOUND',
  CUSTOMER_NOT_FOUND: 'CUSTOMER_NOT_FOUND',
  QUOTE_NOT_FOUND: 'QUOTE_NOT_FOUND',
  // save_quote / save_customer whole-record optimistic concurrency.
  QUOTE_STALE_WRITE: 'QUOTE_STALE_WRITE',
  // save_quote (20261104130000): on another rep's sent booking, a rep may change prices only.
  QUOTE_PRICE_ONLY_FOR_OTHER_REPS: 'QUOTE_PRICE_ONLY_FOR_OTHER_REPS',
  // save_quote sales rep (20270426170000).
  QUOTE_REP_NOT_ALLOWED: 'QUOTE_REP_NOT_ALLOWED',
  QUOTE_REP_NOT_ELIGIBLE: 'QUOTE_REP_NOT_ELIGIBLE',
  QUOTE_REP_INVALID: 'QUOTE_REP_INVALID',
  ORDER_STALE_WRITE: 'ORDER_STALE_WRITE',
  ORDER_EXPECTED_VERSION_REQUIRED: 'ORDER_EXPECTED_VERSION_REQUIRED',
  // restore_quote_version trust boundary (20260826220000). Legacy snapshots
  // remain visible, but cannot re-enter the quote write path as authoritative cost.
  QUOTE_VERSION_LEGACY_UNTRUSTED: 'QUOTE_VERSION_LEGACY_UNTRUSTED',
  CUSTOMER_STALE_WRITE: 'CUSTOMER_STALE_WRITE',
  COMMISSION_SPLIT_CONFLICT: 'COMMISSION_SPLIT_CONFLICT',
  IDEMPOTENCY_PAYLOAD_CONFLICT: 'IDEMPOTENCY_PAYLOAD_CONFLICT',
  RETURN_NOT_FOUND: 'RETURN_NOT_FOUND',
  DELIVERY_NOT_FOUND: 'DELIVERY_NOT_FOUND',
  INVALID_AMOUNT: 'INVALID_AMOUNT',
  AMOUNT_EXCEEDS_BALANCE: 'AMOUNT_EXCEEDS_BALANCE',
  RETURN_CREDIT_EMPTY: 'RETURN_CREDIT_EMPTY',
  NO_PENDING_REMAINDERS: 'NO_PENDING_REMAINDERS',
  COMMISSION_PAYMENT_NOT_FOUND: 'COMMISSION_PAYMENT_NOT_FOUND',
  // assign_job_applicator / license gates (2026-06-10 deep-dive H1 B5)
  LICENSE_EXPIRED: 'LICENSE_EXPIRED',
  OVERRIDE_REQUIRES_ADMIN: 'OVERRIDE_REQUIRES_ADMIN',
  JOB_NOT_FOUND: 'JOB_NOT_FOUND',
  // B1 lot capture & trace — set_application_record_lots (2026-06-22)
  APPLICATION_RECORD_LOTS_STALE: 'APPLICATION_RECORD_LOTS_STALE',
  APPLICATION_RECORD_NOT_FOUND: 'APPLICATION_RECORD_NOT_FOUND',
  INVALID_LOTS_PAYLOAD: 'INVALID_LOTS_PAYLOAD',
  LOT_MISSING_PRODUCT: 'LOT_MISSING_PRODUCT',
  LOT_MISSING_NUMBER: 'LOT_MISSING_NUMBER',
  PRODUCT_NOT_ON_RECORD: 'PRODUCT_NOT_ON_RECORD',
  SOURCE_RECEIPT_MISMATCH: 'SOURCE_RECEIPT_MISMATCH',
  DUPLICATE_LOT: 'DUPLICATE_LOT',
  // save_field_app_invoice / post_invoice_group — per-acre billing guard (field-acre billing)
  ZERO_APPLIED_ACRES: 'ZERO_APPLIED_ACRES',
  // save_field_app_invoice: a single-farm invoice's fields now bill another farm, or several (#2058)
  FIELD_APP_PAYER_CHANGED: 'FIELD_APP_PAYER_CHANGED',
  // save_field_app_invoice: the draft was saved from another tab since this one loaded it (#2906)
  FIELD_APP_DRAFT_CHANGED: 'FIELD_APP_DRAFT_CHANGED',
  // Field-application invoice edit guard: the invoice keeps its filed season, so
  // changing its date across the October 1 boundary is refused by preview and save.
  INVOICE_SEASON_DATE_CHANGE_NOT_ALLOWED: 'INVOICE_SEASON_DATE_CHANGE_NOT_ALLOWED',
  FIELD_APPLICATION_VIA_SAVE_INVOICE_NOT_ALLOWED: 'FIELD_APPLICATION_VIA_SAVE_INVOICE_NOT_ALLOWED',
  INVOICE_FILED_SEASON_CHANGE_NOT_ALLOWED: 'INVOICE_FILED_SEASON_CHANGE_NOT_ALLOWED',
  // record_job_pre_notifications — field-app #40 pre-application customer notice
  INVALID_SUBJECT: 'INVALID_SUBJECT',
  INVALID_MESSAGE: 'INVALID_MESSAGE',
  NO_RECIPIENTS: 'NO_RECIPIENTS',
  JOB_NOT_PRE_NOTIFIABLE: 'JOB_NOT_PRE_NOTIFIABLE',
  // record_job_post_notifications — field-app #41 post-application customer notice
  JOB_NOT_POST_NOTIFIABLE: 'JOB_NOT_POST_NOTIFIABLE',
  NOTIFICATION_NOT_FOUND: 'NOTIFICATION_NOT_FOUND',
  // save_field_crop_history — A12 crop-history editor (structure-fix loop, 2026-07-02)
  FIELD_NOT_FOUND: 'FIELD_NOT_FOUND',
  CROP_TYPE_REQUIRED: 'CROP_TYPE_REQUIRED',
  // U6 blend<->job double-bill cross-guards (2026-07-06)
  // create_invoice_from_blend_ticket — ticket's job already has a live invoice
  JOB_ALREADY_INVOICED: 'JOB_ALREADY_INVOICED',
  // Goal 3 pricing (20261020210000): blend-ticket order/invoice with a product that has no price
  BLEND_TICKET_PRICE_MISSING: 'BLEND_TICKET_PRICE_MISSING',
  // create_invoice_from_blend_ticket — the quote lists a product twice at different prices
  BLEND_TICKET_QUOTE_PRICE_CHOICE_REQUIRED: 'BLEND_TICKET_QUOTE_PRICE_CHOICE_REQUIRED',
  // create_invoice_from_blend_ticket (20261021070000) — a line has no product; the $0 lines changed
  // between the approval window and Approve
  BLEND_TICKET_PRODUCT_UNMATCHED: 'BLEND_TICKET_PRODUCT_UNMATCHED',
  BELOW_COST_APPROVAL_STALE: 'BELOW_COST_APPROVAL_STALE',
  // create_invoice_from_blend_ticket (20261022020000) — a line's quantity rounds to 0 at 4 decimals
  BLEND_INVOICE_QUANTITY_ROUNDS_TO_ZERO: 'BLEND_INVOICE_QUANTITY_ROUNDS_TO_ZERO',
  // set_blend_ticket_product_quote_price refusals
  BLEND_TICKET_QUOTE_PRICE_INVALID_CHOICE: 'BLEND_TICKET_QUOTE_PRICE_INVALID_CHOICE',
  BLEND_TICKET_QUOTE_PRICE_LOCKED: 'BLEND_TICKET_QUOTE_PRICE_LOCKED',
  BLEND_TICKET_PRODUCT_NOT_FOUND: 'BLEND_TICKET_PRODUCT_NOT_FOUND',
  BLEND_TICKET_PRODUCT_NOT_UPDATED: 'BLEND_TICKET_PRODUCT_NOT_UPDATED',
  // Own-name refusal (Mason, 2026-10-06, narrowed 2026-10-13): a rep acts only on their own or
  // unassigned records.
  SALESMAN_SCOPE_DENIED: 'SALESMAN_SCOPE_DENIED',
  // transfer_job_to_invoice — a blend ticket for this job is already billed
  BLEND_TICKET_ALREADY_BILLED: 'BLEND_TICKET_ALREADY_BILLED',
  // transfer_job_to_invoice (U7 multi-owner split) — a job whose fields carry per-field
  // $/acre price overrides cannot be split by percentage (bill it as a single invoice)
  SPLIT_OVERRIDE_UNSUPPORTED: 'SPLIT_OVERRIDE_UNSUPPORTED',
  // transfer_job_to_invoice (U7) — a billed field's splits do not total 100%
  FIELD_SPLIT_NOT_100: 'FIELD_SPLIT_NOT_100',
  // transfer_job_to_invoice (U7) — a multi-owner job with zero billable acres
  SPLIT_NO_ACRES: 'SPLIT_NO_ACRES',
  // transfer_job_to_invoice intent binding — a cached pre-cutover implementation
  // must retry through the new wrapper, and every replay must retain the expected
  // job result identity before the receipt is trusted.
  TRANSFER_INVOICE_INTENT_CUTOVER_RETRY: 'TRANSFER_INVOICE_INTENT_CUTOVER_RETRY',
  TRANSFER_INVOICE_RESULT_INVALID: 'TRANSFER_INVOICE_RESULT_INVALID',
  IDEMPOTENCY_RESULT_INVALID: 'IDEMPOTENCY_RESULT_INVALID',
  IDEMPOTENCY_RECEIPT_MISSING: 'IDEMPOTENCY_RECEIPT_MISSING',
  // transfer_invoice_to_job (U7) — this invoice is one member of a multi-owner group;
  // return the job to scheduling by voiding each owner invoice instead
  JOB_BILLED_AS_GROUP: 'JOB_BILLED_AS_GROUP',
  // Permanent offline receipt staging/review guards (Stage 1B).
  OFFLINE_STAGE_RATE_LIMIT: 'OFFLINE_STAGE_RATE_LIMIT',
  OFFLINE_STAGE_DAILY_CAP: 'OFFLINE_STAGE_DAILY_CAP',
  OFFLINE_STAGE_REVIEW_BACKLOG: 'OFFLINE_STAGE_REVIEW_BACKLOG',
  OFFLINE_ACTION_NEEDS_REVIEW: 'OFFLINE_ACTION_NEEDS_REVIEW',
  OFFLINE_RESOLUTION_INVALID: 'OFFLINE_RESOLUTION_INVALID',
  OFFLINE_ACTION_NOT_REVIEWABLE: 'OFFLINE_ACTION_NOT_REVIEWABLE',
  OFFLINE_ACTION_ALREADY_RESOLVED: 'OFFLINE_ACTION_ALREADY_RESOLVED',
  IDEMPOTENCY_ARGUMENT_MISMATCH: 'IDEMPOTENCY_ARGUMENT_MISMATCH',
  // allocate_payment (20270316150000): the open invoices sent are no longer the customer's open invoices at those
  // balances (nothing saved), or the list sent is malformed.
  STALE_INVOICE_LIST: 'STALE_INVOICE_LIST',
  STALE_INVOICE_LIST_INVALID: 'STALE_INVOICE_LIST_INVALID',
  // allocate_payment / create_prepay_check_splits (20270427170000): the same customer already has a receipt with this
  // check number and total. Nothing saved; the DETAIL (JSON) carries the matches and the Record Anyway token.
  DUPLICATE_CHECK_RECEIPT: 'DUPLICATE_CHECK_RECEIPT',
  // check_idempotency (20260714230000_gauntlet_core_guards.sql) — raised when a
  // key already on file was minted for a DIFFERENT operation string. RPCs whose
  // operation scope includes the payload (the EDIT path of
  // admin_save_application_service) hit this on a legitimate
  // corrected resubmit, so callers detect it to rotate the key and retry rather
  // than surfacing it as a dead end. The CREATE path of
  // admin_save_application_service scopes on a CONSTANT operation string instead,
  // so one key creates at most one service — callers must NOT rotate there, or a
  // lost response plus any edited field manufactures a duplicate service.
  IDEMPOTENCY_CROSS_OP_KEY_REUSE: 'IDEMPOTENCY_CROSS_OP_KEY_REUSE',
  // Raised by every intent-bound mutating RPC: a missing or unusable key, a key
  // held by another actor, and a key reused for a different request. Most RPCs
  // raise these BARE, and pages classify them through src/lib/idempotency.ts
  // (isDefinitiveRpcRejection / getIdempotencyBindingRejection), which match the
  // token by EXACT equality. soft_delete_customer_document is the exception:
  // EVERY token it raises itself (AUTH_REQUIRED, INSUFFICIENT_ROLE,
  // IDEMPOTENCY_KEY_REQUIRED, IDEMPOTENCY_INTENT_MISMATCH,
  // IDEMPOTENCY_RESULT_INVALID, IDEMPOTENCY_HELPER_FAULT,
  // CUSTOMER_DOCUMENT_NOT_FOUND) carries a human suffix ("TOKEN: text"), which
  // those exact-match helpers do NOT recognise. Only the shared helper's own
  // refusals (IDEMPOTENCY_ACTOR_MISMATCH, IDEMPOTENCY_CROSS_OP_KEY_REUSE) pass
  // through bare. Its callers must classify every refusal with hasRpcCode /
  // rpcCodeDetail below, which accept both forms.
  IDEMPOTENCY_KEY_REQUIRED: 'IDEMPOTENCY_KEY_REQUIRED',
  IDEMPOTENCY_ACTOR_MISMATCH: 'IDEMPOTENCY_ACTOR_MISMATCH',
  IDEMPOTENCY_INTENT_MISMATCH: 'IDEMPOTENCY_INTENT_MISMATCH',
  IDEMPOTENCY_PAYLOAD_MISMATCH: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
  // Raised by soft_delete_customer_document when the shared idempotency helper
  // answers 22023 with anything other than an intent mismatch: an internal
  // fault, raised BEFORE any mutation, so it must not be shown as an
  // "we cannot tell whether it happened" replay outcome.
  IDEMPOTENCY_HELPER_FAULT: 'IDEMPOTENCY_HELPER_FAULT',
  // CRM relationship-intelligence loop (2026-07-16/17)
  CONTACT_NOT_FOUND: 'CONTACT_NOT_FOUND',
  FACT_NOT_FOUND: 'FACT_NOT_FOUND',
  FACT_ACCESS_DENIED: 'FACT_ACCESS_DENIED',
  FACT_ALREADY_REVIEWED: 'FACT_ALREADY_REVIEWED',
  FACT_VERDICT_INVALID: 'FACT_VERDICT_INVALID',
  FACT_VALUE_INVALID: 'FACT_VALUE_INVALID',
  FACT_NOT_CURRENT_VERIFIED: 'FACT_NOT_CURRENT_VERIFIED',
  FACT_EXPIRY_INVALID: 'FACT_EXPIRY_INVALID',
  PURCHASE_INTELLIGENCE_ACCESS_DENIED: 'PURCHASE_INTELLIGENCE_ACCESS_DENIED',
  CALL_LIST_ACCESS_DENIED: 'CALL_LIST_ACCESS_DENIED',
  CALL_LIST_INVALID_DAYS: 'CALL_LIST_INVALID_DAYS',
  // assign_customers_sales_rep — atomic Customer 360 ownership assignment.
  ASSIGNMENT_SALES_REP_INACTIVE: 'ASSIGNMENT_SALES_REP_INACTIVE',
  ASSIGNMENT_CUSTOMER_SET_CHANGED: 'ASSIGNMENT_CUSTOMER_SET_CHANGED',
  ASSIGNMENT_REPLAY_PAYLOAD_MISMATCH: 'ASSIGNMENT_REPLAY_PAYLOAD_MISMATCH',
  // soft_delete_customer_document (20260921180000). One token for "missing or
  // already removed" (before 20261013220000 also "a customer not assigned to
  // this rep"; reps may now remove documents of any customer).
  CUSTOMER_DOCUMENT_NOT_FOUND: 'CUSTOMER_DOCUMENT_NOT_FOUND',
  // upsert_product_brand (20261022086500_product_brands).
  BRAND_NAME_TAKEN: 'BRAND_NAME_TAKEN',
  BRAND_CHANGED: 'BRAND_CHANGED',
  BRAND_NAME_REQUIRED: 'BRAND_NAME_REQUIRED',
  BRAND_TEXT_TOO_LONG: 'BRAND_TEXT_TOO_LONG',
  BRAND_NOT_FOUND: 'BRAND_NOT_FOUND',
  EPA_REGISTRATION_INVALID: 'EPA_REGISTRATION_INVALID',
  // REG-1 switch-on (20261231220000): the one-time seed, its preview, and Sales to check before it ran.
  EPA_REGISTRATION_SEED_DONE: 'EPA_REGISTRATION_SEED_DONE',
  EPA_REGISTRATION_SEED_STALE: 'EPA_REGISTRATION_SEED_STALE',
  EPA_REGISTRATION_NOT_SEEDED: 'EPA_REGISTRATION_NOT_SEEDED',
  NOT_AUTHORIZED: 'NOT_AUTHORIZED',
  PRODUCT_NOT_FOUND: 'PRODUCT_NOT_FOUND',
  PRODUCT_INACTIVE: 'PRODUCT_INACTIVE',
  PRODUCT_DEACTIVATION_BLOCKED: 'PRODUCT_DEACTIVATION_BLOCKED',
  PRODUCT_ACTIVE_REVIEW_STALE: 'PRODUCT_ACTIVE_REVIEW_STALE',
  PRODUCT_CATEGORY_RETIRED: 'PRODUCT_CATEGORY_RETIRED',
  PRODUCT_CATEGORY_NAME_REQUIRED: 'PRODUCT_CATEGORY_NAME_REQUIRED',
  PRODUCT_CATEGORY_FIELDS_REQUIRED: 'PRODUCT_CATEGORY_FIELDS_REQUIRED',
  PRODUCT_CATEGORY_NAME_TOO_LONG: 'PRODUCT_CATEGORY_NAME_TOO_LONG',
  PRODUCT_CATEGORY_ALREADY_EXISTS: 'PRODUCT_CATEGORY_ALREADY_EXISTS',
  PRODUCT_SETUP_INVALID: 'PRODUCT_SETUP_INVALID',
  // set_product_margin_floors (20261025210000_product_margin_floors).
  MARGIN_FLOOR_PERCENT_INVALID: 'MARGIN_FLOOR_PERCENT_INVALID',
  MARGIN_FLOOR_PERCENT_REQUIRED: 'MARGIN_FLOOR_PERCENT_REQUIRED',
  MARGIN_FLOOR_PRODUCT_NOT_FOUND: 'MARGIN_FLOOR_PRODUCT_NOT_FOUND',
  MARGIN_FLOOR_PRODUCT_DUPLICATE: 'MARGIN_FLOOR_PRODUCT_DUPLICATE',
  MARGIN_FLOOR_ITEM_INVALID: 'MARGIN_FLOOR_ITEM_INVALID',
  MARGIN_FLOOR_ITEMS_REQUIRED: 'MARGIN_FLOOR_ITEMS_REQUIRED',
  MARGIN_FLOOR_ITEMS_TOO_MANY: 'MARGIN_FLOOR_ITEMS_TOO_MANY',
  MARGIN_FLOOR_REASON_TOO_LONG: 'MARGIN_FLOOR_REASON_TOO_LONG',
  MARGIN_FLOOR_HISTORY_APPEND_ONLY: 'MARGIN_FLOOR_HISTORY_APPEND_ONLY',
  // Pricing history append-only guards (20270311130000).
  COST_HISTORY_APPEND_ONLY: 'COST_HISTORY_APPEND_ONLY',
  QUOTE_PRICE_HISTORY_APPEND_ONLY: 'QUOTE_PRICE_HISTORY_APPEND_ONLY',
  // set_purchase_order_item_costs stale-screen refusal (20270223100000).
  PO_COST_CHANGED_SINCE_LOADED: 'PO_COST_CHANGED_SINCE_LOADED',
  // Preferred vendor enforcement (20261105180000, WP-PM-15b).
  ADMIN_REQUIRED: 'ADMIN_REQUIRED',
  PREFERRED_VENDOR_REQUIRED: 'PREFERRED_VENDOR_REQUIRED',
  PRODUCT_VENDOR_FOLLOWS_PREFERRED_VENDOR: 'PRODUCT_VENDOR_FOLLOWS_PREFERRED_VENDOR',
  VENDOR_IS_PREFERRED: 'VENDOR_IS_PREFERRED',
  SUPPLIER_LINK_NOT_FOUND: 'SUPPLIER_LINK_NOT_FOUND',
  VENDOR_NOT_FOUND: 'VENDOR_NOT_FOUND',
  // retire_uncertain_request (20261107150000_uncertain_request_clear_check, KI-27).
  REQUEST_KEY_NOT_OWNED: 'REQUEST_KEY_NOT_OWNED',
} as const;

export type RpcErrorCode = (typeof RpcErrorCodes)[keyof typeof RpcErrorCodes];

/**
 * Returns true if the error message matches the given RPC error token.
 *
 * SQL raises `'TOKEN'` or `'TOKEN: human suffix'` — both shapes match. The
 * token must be at the START of the message (post any trailing punctuation
 * the database adds), so we look for `'TOKEN'` as either the whole message,
 * a prefix followed by `:`, or a prefix followed by whitespace.
 *
 * Prefer this over `message.includes(token)` because the latter false-
 * positives if the token appears inside a user-supplied note or another
 * error's text.
 */
// A raised RPC error reaches the client in two shapes: a real `Error`, OR a
// plain Supabase/PostgREST error OBJECT `{ code, message, details, hint }`
// (NOT an Error instance) when the caller `throw`s the `{ error }` from
// `supabase.rpc(...)`. Read `.message` off either; only fall back to String()
// for genuinely message-less values (so a plain object never stringifies to
// "[object Object]" and silently fails the token match).
function rpcErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string') {
    return (err as { message: string }).message;
  }
  return String(err ?? '');
}

export function hasRpcCode(err: unknown, code: RpcErrorCode): boolean {
  return rpcCodeDetail(err, code) !== null;
}

/**
 * The human suffix the database attached to an RPC error token, `''` when the
 * token was raised bare, or `null` when this error is not that token at all.
 *
 * Same prefix rules as `hasRpcCode` — exact `TOKEN`, `TOKEN:rest`, or
 * `TOKEN rest` — so `hasRpcCode` is just "did this return a string".
 * Prefer this over `message.includes(token)`, which false-positives if the
 * token appears inside a user-supplied note or another error's text.
 */
export function rpcCodeDetail(err: unknown, code: RpcErrorCode): string | null {
  const message = rpcErrorMessage(err);
  if (message === code) return '';
  if (message.startsWith(`${code}:`) || message.startsWith(`${code} `)) {
    return message.slice(code.length + 1).trim();
  }
  return null;
}

/**
 * Plain-English reason a post_invoice / post_invoice_group call was refused by
 * one of the deliberate billing gates, or `null` if the failure was something
 * else (which the caller should surface through `sanitizeError`).
 *
 * These are expected refusals, not faults: the office sees what to do next
 * rather than a raw database token. Every posting UI routes through here —
 * Invoices, InvoiceDetail, OfficeCockpit, OrderDetail and the field panel — so
 * the wording cannot drift between them.
 *
 * The delivery gates raise a different instruction per case: an in-flight
 * delivery should be completed, but a deleted, cancelled or voided one can
 * never be completed and the invoice must be voided instead. So we pass the
 * database's own sentence through rather than collapsing every refusal to one
 * fixed phrase — advice the operator cannot act on reads as a broken screen and
 * invites them to retry forever. The short fallbacks apply only if the token
 * ever arrives bare.
 */
export function describePostInvoiceBlock(err: unknown): string | null {
  if (hasRpcCode(err, RpcErrorCodes.PRICING_INCOMPLETE)) return 'needs pricing first';

  const notCompleted = rpcCodeDetail(err, RpcErrorCodes.DELIVERY_NOT_COMPLETED);
  if (notCompleted !== null) return notCompleted || 'complete the delivery first';

  const missing = rpcCodeDetail(err, RpcErrorCodes.DELIVERY_MISSING);
  if (missing !== null) return missing || 'its delivery record is missing — void this draft';

  const changed = rpcCodeDetail(err, RpcErrorCodes.INVOICE_CHANGED_SINCE_LOADED);
  if (changed !== null) return changed || 'changed after this screen loaded it — reload, check it, then post again';

  if (hasRpcCode(err, RpcErrorCodes.INVOICE_VERSION_REQUIRED)) return 'this screen is out of date — reload the page, then post again';

  return null;
}

/**
 * Converts save-RPC session/identity failures into a safe, useful message for
 * end users. Raw database tokens remain available to logs and tests through
 * `hasRpcCode`, but should not be shown directly in field workflows.
 */
export function rpcAuthErrorMessage(err: unknown): string | null {
  if (
    hasRpcCode(err, RpcErrorCodes.AUTH_REQUIRED)
    || hasRpcCode(err, RpcErrorCodes.ACTOR_MISMATCH)
  ) {
    return 'Your sign-in could not be verified. Refresh the page and try again.';
  }
  return null;
}

/**
 * Safe operator recovery for the two intent-wrapper failures that must not fall
 * through to a raw PostgreSQL token. Neither branch rotates the idempotency key:
 * the cutover case should retry the same request, while an invalid result must be
 * reconciled from a fresh job read before the operator decides whether to retry.
 */
export function isTransferInvoiceResultInvalid(err: unknown): boolean {
  return hasRpcCode(err, RpcErrorCodes.TRANSFER_INVOICE_RESULT_INVALID)
    || hasRpcCode(err, RpcErrorCodes.IDEMPOTENCY_RESULT_INVALID)
    || hasRpcCode(err, RpcErrorCodes.IDEMPOTENCY_RECEIPT_MISSING);
}

/** Shown when a transfer result could not be verified, and again if a retry is attempted before reconciliation. */
export const TRANSFER_INVOICE_UNVERIFIED_MESSAGE =
  'The server could not verify the invoice result. Refresh this job and confirm whether an invoice was created before trying again.';

export function transferInvoiceErrorMessage(err: unknown): string | null {
  if (hasRpcCode(err, RpcErrorCodes.TRANSFER_INVOICE_INTENT_CUTOVER_RETRY)) {
    return 'The invoice safety update finished during this transfer. Try Transfer to Invoice again — the app will safely reuse the same request.';
  }
  if (isTransferInvoiceResultInvalid(err)) {
    return TRANSFER_INVOICE_UNVERIFIED_MESSAGE;
  }
  return null;
}

/**
 * A transfer reply with no data and no error is as unverifiable as a malformed one
 * (CodeRabbit, PR #708). Call it before the generic RPC assert so the empty reply throws
 * TRANSFER_INVOICE_RESULT_INVALID and both screens reconcile instead of showing a
 * generic error.
 */
export function assertTransferDataPresent(data: unknown): void {
  if (data === null || data === undefined) {
    throw new Error(`${RpcErrorCodes.TRANSFER_INVOICE_RESULT_INVALID}: transfer returned no data`);
  }
}

// invoices.id is a Postgres uuid; any version, canonical 8-4-4-4-12 hex, no padding.
const TRANSFER_INVOICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A transfer screen must not retire its request key on a result for another job.
 * A legacy receipt is scoped only to (key, operation), so a replay can carry any
 * job's result (Sol, PR #638). A missing or different job_id throws
 * TRANSFER_INVOICE_RESULT_INVALID, which both callers already route to
 * reconciliation: reload the job first, and only then allow a new key.
 * The RPC always returns invoice_id (the anchor member for a split), and callers
 * retire the key and navigate on it, so a missing, blank or non-UUID one throws the
 * same code (CodeRabbit, PRs #699 and #720).
 */
export function assertTransferResultForJob<T extends { job_id?: unknown; invoice_id?: unknown }>(result: T, jobId: string): T {
  const returnedJobId = typeof result.job_id === 'string' ? result.job_id.toLowerCase() : null;
  if (returnedJobId === null || returnedJobId !== jobId.toLowerCase()) {
    throw new Error(`${RpcErrorCodes.TRANSFER_INVOICE_RESULT_INVALID}: transfer result is not for the requested job`);
  }
  if (typeof result.invoice_id !== 'string' || !TRANSFER_INVOICE_ID_PATTERN.test(result.invoice_id)) {
    throw new Error(`${RpcErrorCodes.TRANSFER_INVOICE_RESULT_INVALID}: transfer result has no invoice id`);
  }
  return result;
}

/**
 * Untyped Supabase client alias for tables/RPCs not yet in the generated
 * `src/types/supabase.ts` (e.g., newly migrated tables applied only locally).
 * Cast to the plain SupabaseClient to bypass the Database type constraints
 * while still using the same underlying connection and auth session.
 * Use this ONLY for new tables/RPCs; prefer the typed `supabase` everywhere else.
 */
export const supabaseUntyped: SupabaseClient = supabase as unknown as SupabaseClient;
