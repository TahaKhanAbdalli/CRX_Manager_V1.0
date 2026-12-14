/**
 * reconciliation.ts — Cross-entity data integrity checks
 *
 * Pure computation functions that detect drift between related tables.
 * Each check takes pre-fetched data and returns a list of discrepancies.
 *
 * Usage:
 *   const report = await runReconciliationChecks();
 *   if (report.totalDiscrepancies > 0) { ... }
 *
 * Design:
 *   - Pure functions are testable without DB mocks
 *   - DB wrappers are thin and only fetch + delegate
 *   - All money values are in cents (bigint-safe integers)
 *   - Tolerance of ±1 cent for floating-point rounding
 */

import { supabase, supabaseUntyped } from './db';
import { fetchAllRows } from './pagedRead';
import { fetchBilledOutsideCrxDeliveryIds } from './deliveryExternalBilling';

// ─── Types ────────────────────────────────────────────────────────

export interface Discrepancy {
  /** Which check found the issue */
  check: string;
  /** Human-readable entity identifier (order number, product name, etc.) */
  entity: string;
  /** Entity UUID for linking */
  entityId: string;
  /** What was expected */
  expected: number;
  /** What was found */
  actual: number;
  /** Absolute difference */
  delta: number;
}

export interface ReconciliationReport {
  /** When the checks were run */
  timestamp: string;
  /** Per-check results */
  checks: CheckResult[];
  /** Total across all checks */
  totalDiscrepancies: number;
}

export interface CheckResult {
  name: string;
  description: string;
  passed: boolean;
  discrepancies: Discrepancy[];
  /** How many entities were checked */
  entitiesChecked: number;
}

// ─── Constants ────────────────────────────────────────────────────

/** Tolerate ±1 cent for floating-point rounding in dollar→cents conversions */
const TOLERANCE_CENTS = 1;

// ─── Pure Check Functions ─────────────────────────────────────────

/**
 * Check 1: Order totals vs line-item sums
 *
 * For each order, SUM(quantity × price_per_unit) across order_items
 * should equal the order total. Detects truncation bugs and manual edits.
 */
export interface OrderRow {
  id: string;
  order_number: string;
  total_price: number; // dollars
}

export interface OrderItemRow {
  order_id: string;
  total_price: number; // dollars — per-line extended total
}

export function checkOrderTotals(
  orders: OrderRow[],
  items: OrderItemRow[],
): Discrepancy[] {
  // Group items by order_id
  const itemsByOrder = new Map<string, OrderItemRow[]>();
  for (const item of items) {
    const list = itemsByOrder.get(item.order_id) ?? [];
    list.push(item);
    itemsByOrder.set(item.order_id, list);
  }

  const issues: Discrepancy[] = [];

  for (const order of orders) {
    const orderItems = itemsByOrder.get(order.id) ?? [];
    const computedCents = orderItems.reduce(
      (sum, i) => sum + Math.round(i.total_price * 100),
      0,
    );
    const storedCents = Math.round(order.total_price * 100);

    if (Math.abs(storedCents - computedCents) > TOLERANCE_CENTS) {
      issues.push({
        check: 'order_totals',
        entity: order.order_number,
        entityId: order.id,
        expected: computedCents,
        actual: storedCents,
        delta: Math.abs(storedCents - computedCents),
      });
    }
  }

  return issues;
}

/**
 * Check 2: Inventory ledger balance
 *
 * For each product, the current quantity_available summed over all its stock rows should equal:
 *   SUM(received) - SUM(delivered) + SUM(returned, signed) ± adjustments
 * History rows carry no stock-row id, so the comparison is per product, not per warehouse row.
 *
 * NOTE: This is an approximation because the initial inventory
 * load is also an "adjustment". We compare against the transaction
 * ledger running total.
 */
export interface InventoryRow {
  id: string;
  product_id: string;
  product_name: string;
  quantity_available: number;
}

/**
 * Historical `adjusted` ledger rows that recorded a quantity_prebooked-only
 * correction (before the `prebook_reconciliation` type existed). They never
 * changed quantity_available, so the ledger recompute must skip them — see
 * docs/workflows/INVENTORY_RULES.md "Caveats for anyone recomputing stock".
 * The ledger is append-only and these are all of them (2026-03-13/14:
 * migration 20260331900000's four rows plus the Trivapro swap fix).
 */
export const PREBOOK_ONLY_ADJUSTMENT_TX_IDS: ReadonlySet<string> = new Set([
  '14880dd6-9324-4a6e-a1fb-f951b87ad090', // Ammonium Sulfate - 51# Bag, +2200
  '23a36a20-db16-42a1-8346-ba9bd97894eb', // Gen Valor SX - 5#, +185
  'd6b92523-5bc2-43d5-a566-2b8399596a9b', // Roundup 5.4# Generic - Bulk, +265
  '86fc5133-776e-463c-ac6b-f67bbf1f76ae', // NIS 90 - 2.5 Gal, +35
  '386a1ce0-1cf7-422e-86f9-55cd105cc93f', // Trivapro - Bulk, +161
]);

export interface InventoryTransactionRow {
  id?: string;
  product_id: string;
  transaction_type:
    | 'received'
    | 'booked'
    | 'delivered'
    | 'returned'
    | 'adjusted'
    | 'transferred'
    | 'job_applied'
    | 'cancelled_delivery_reversal'
    | 'void_delivery_reversal'
    | 'prebooked'
    | 'released'
    | 'prebook_reconciliation'
    | 'tote_fill_out'
    | 'tote_fill_in'
    | 'field_load';
  quantity: number; // signed: positive = add, negative = subtract (for adjustments)
  from_location?: string | null;
  to_location?: string | null;
}

// How each type moves quantity_available. Types that only move quantity_prebooked
// (booked, prebooked, released, prebook_reconciliation) and unknown types count 0.
const LEDGER_DIRECTION: Partial<Record<InventoryTransactionRow['transaction_type'], 'add' | 'subtract' | 'signed'>> = {
  received: 'add',
  cancelled_delivery_reversal: 'add',
  void_delivery_reversal: 'add',
  delivered: 'subtract',
  job_applied: 'subtract',
  field_load: 'subtract',
  // Signed: positive = add, negative = subtract.
  adjusted: 'signed',
  transferred: 'signed',
  // A return receipt writes +qty; cancelling it writes -qty (KI-159).
  returned: 'signed',
  // tote_fill_out is the Bulk row (negative on a fill, positive on its undo);
  // tote_fill_in is the tote row (positive on a fill, negative on its undo).
  tote_fill_out: 'signed',
  tote_fill_in: 'signed',
};

function ledgerDelta(tx: InventoryTransactionRow): number {
  if (tx.transaction_type === 'field_load') {
    if (tx.to_location) return Math.abs(tx.quantity);
    if (tx.from_location) return -Math.abs(tx.quantity);
    return 0;
  }
  const direction = LEDGER_DIRECTION[tx.transaction_type];
  if (direction === 'add') return Math.abs(tx.quantity);
  if (direction === 'subtract') return -Math.abs(tx.quantity);
  return direction === 'signed' ? tx.quantity : 0;
}

export function checkInventoryLedger(
  inventory: InventoryRow[],
  transactions: InventoryTransactionRow[],
): Discrepancy[] {
  // Build expected quantity_available from transactions.
  const expectedByProduct = new Map<string, number>();

  for (const tx of transactions) {
    if (tx.id && PREBOOK_ONLY_ADJUSTMENT_TX_IDS.has(tx.id)) continue;
    expectedByProduct.set(tx.product_id, (expectedByProduct.get(tx.product_id) ?? 0) + ledgerDelta(tx));
  }

  // One total per product across every warehouse row (history has no stock-row id).
  const stockByProduct = new Map<string, { name: string; qty: number }>();
  for (const inv of inventory) {
    const entry = stockByProduct.get(inv.product_id);
    if (entry) entry.qty += inv.quantity_available;
    else stockByProduct.set(inv.product_id, { name: inv.product_name, qty: inv.quantity_available });
  }

  const issues: Discrepancy[] = [];

  // A product with history but no stock row left has stock 0 (a deleted row must still show up).
  for (const productId of expectedByProduct.keys()) {
    if (!stockByProduct.has(productId)) stockByProduct.set(productId, { name: productId, qty: 0 });
  }

  for (const [productId, stock] of stockByProduct) {
    const expectedQty = expectedByProduct.get(productId);
    // If no transactions exist, we can't verify (initial load only)
    if (expectedQty === undefined) continue;

    const diff = Math.abs(stock.qty - expectedQty);
    if (diff > 0.01) {
      issues.push({
        check: 'inventory_ledger',
        entity: stock.name,
        entityId: productId,
        expected: Math.round(expectedQty * 100) / 100,
        actual: Math.round(stock.qty * 100) / 100,
        delta: Math.round(diff * 100) / 100,
      });
    }
  }

  return issues;
}

/**
 * Check 3: Invoice payment integrity
 *
 * For each posted invoice, paid_amount_cents should equal the sum of
 * all payment allocations referencing that invoice.
 */
export interface InvoiceRow {
  id: string;
  invoice_number: string;
  order_id: string;
  invoice_type: string;
  paid_amount_cents: number;
  prepay_applied_cents: number;
  write_off_cents: number;
  credit_applied_cents: number;
  total_amount_cents: number;
  balance_cents: number;
}

/**
 * Source of truth for "how much has been paid against an invoice" is
 * `invoice_line_allocations.amount_cents` (written by allocate_payment in
 * Phase 14). The legacy `payments.amount` is kept for historical and
 * order-level reporting but is not always in sync per-invoice when an
 * order has multiple invoices or grower-share splits.
 */
export interface InvoiceLineAllocationRow {
  invoice_id: string;
  amount_cents: number;
  allocation_set_id?: string;
}

/**
 * M9: a returned (bounced) check takes its payment back off each invoice it paid. The allocation rows stay (they are
 * the closed month's history); `money_reversal_lines` rows of kind 'invoice_payment' record what came back off.
 */
export interface InvoicePaymentReversalRow {
  invoice_id: string;
  amount_cents: number;
}

export function checkInvoicePayments(
  invoices: InvoiceRow[],
  allocations: InvoiceLineAllocationRow[],
  reversals: InvoicePaymentReversalRow[] = [],
  activePaymentSetIds?: ReadonlySet<string>,
): Discrepancy[] {
  // Sum allocation cents per invoice_id (source of truth from allocate_payment), less returned checks. When the active
  // payment sets are given, only their allocation rows count (a voided payment's rows stay, under an inactive set).
  const allocatedByInvoice = new Map<string, number>();
  for (const a of allocations) {
    if (activePaymentSetIds && !(a.allocation_set_id && activePaymentSetIds.has(a.allocation_set_id))) continue;
    const current = allocatedByInvoice.get(a.invoice_id) ?? 0;
    allocatedByInvoice.set(a.invoice_id, current + a.amount_cents);
  }
  for (const r of reversals) {
    allocatedByInvoice.set(r.invoice_id, (allocatedByInvoice.get(r.invoice_id) ?? 0) - r.amount_cents);
  }

  const issues: Discrepancy[] = [];

  // For each posted invoice, sum of allocations should equal paid_amount_cents
  for (const inv of invoices) {
    const allocatedTotal = allocatedByInvoice.get(inv.id) ?? 0;
    if (Math.abs(inv.paid_amount_cents - allocatedTotal) > TOLERANCE_CENTS) {
      issues.push({
        check: 'invoice_payments',
        entity: inv.invoice_number,
        entityId: inv.id,
        expected: allocatedTotal,
        actual: inv.paid_amount_cents,
        delta: Math.abs(inv.paid_amount_cents - allocatedTotal),
      });
    }
  }

  return issues;
}

/**
 * Check 4: Generated balance column integrity
 *
 * For each invoice, balance_cents should equal (type-aware, 5 levers since mig 20260711020000):
 *   (total_amount_cents - paid_amount_cents - prepay_applied_cents - write_off_cents)
 *     + (invoice_type === 'credit_memo' ? +credit_applied_cents : -credit_applied_cents)
 *
 * (PR-09 fix: write_off_cents was missing from the formula, causing every
 * written-off invoice to be flagged as a balance discrepancy.)
 * (credit-memo apply: credit_applied_cents is the 5th lever — consumes a memo, reduces an invoice.)
 *
 * Since this is a GENERATED ALWAYS column in Postgres, a mismatch
 * would indicate a catastrophic DB issue. This is a sanity check.
 */
export function checkInvoiceBalances(invoices: InvoiceRow[]): Discrepancy[] {
  const issues: Discrepancy[] = [];

  for (const inv of invoices) {
    const expected = inv.total_amount_cents - inv.paid_amount_cents - inv.prepay_applied_cents - inv.write_off_cents
      + (inv.invoice_type === 'credit_memo' ? inv.credit_applied_cents : -inv.credit_applied_cents);
    if (Math.abs(inv.balance_cents - expected) > TOLERANCE_CENTS) {
      issues.push({
        check: 'invoice_balance_formula',
        entity: inv.invoice_number,
        entityId: inv.id,
        expected,
        actual: inv.balance_cents,
        delta: Math.abs(inv.balance_cents - expected),
      });
    }
  }

  return issues;
}

/**
 * Check 5: Commission splits sum to 100%
 *
 * For each order with commissions, the split percentages should
 * sum to exactly 100. Detects corruption from manual edits.
 */
export interface CommissionRow {
  /** NULL on job-sourced rows (U8) — exactly one of order_id/job_id is set. */
  order_id: string | null;
  /** NULL on order-sourced rows. */
  job_id?: string | null;
  /** U8: the minting invoice — job rows group per GENERATION (a paid row that
   *  survived a void plus the re-invoice's fresh set must not share a bucket). */
  invoice_id?: string | null;
  /** Codex R1 P2: cancelled rows are excluded from split-sum grouping. */
  status?: string | null;
  order_number: string;
  split_percentage: number;
}

export function checkCommissionSplits(commissions: CommissionRow[]): Discrepancy[] {
  // Group by source entity. U8: job-sourced commissions have order_id NULL, so a
  // raw order_id key would collapse EVERY job's rows into one `null` bucket and
  // sum unrelated jobs' percentages — key on the lineage-qualified id instead.
  const byOrder = new Map<string, { orderNumber: string; totalPct: number }>();

  // Codex R8/R9 P2: job rows key on the minting invoice (the GENERATION) — a paid
  // row that survived a void shares job_id with the re-invoice's fresh set but
  // never its invoice_id. And a generation containing ANY cancelled row is a
  // reversal artifact (fully-cancelled, or paid-survivor + cancelled siblings on
  // both channels) — its live remainder legitimately totals less than 100, so the
  // whole bucket is excluded from the 100% identity rather than misreported.
  const keyOf = (c: CommissionRow): string =>
    c.order_id
      ?? (c.invoice_id ? `jobinv:${c.invoice_id}` : c.job_id ? `job:${c.job_id}` : 'unlinked');

  const reversedBuckets = new Set<string>();
  for (const c of commissions) {
    if (c.status === 'cancelled') reversedBuckets.add(keyOf(c));
  }

  for (const c of commissions) {
    const key = keyOf(c);
    if (reversedBuckets.has(key)) continue;
    const entry = byOrder.get(key) ?? { orderNumber: c.order_number, totalPct: 0 };
    entry.totalPct += c.split_percentage;
    byOrder.set(key, entry);
  }

  const issues: Discrepancy[] = [];

  for (const [orderId, entry] of byOrder) {
    if (Math.abs(entry.totalPct - 100) > 0.01) {
      issues.push({
        check: 'commission_splits',
        entity: entry.orderNumber,
        entityId: orderId,
        expected: 100,
        actual: Math.round(entry.totalPct * 100) / 100,
        delta: Math.round(Math.abs(entry.totalPct - 100) * 100) / 100,
      });
    }
  }

  return issues;
}

// ─── Check 6–10: New Cross-Entity Integrity Checks ──────────────

/** Tolerance for quantity comparisons (e.g. liquid measure rounding) */
const TOLERANCE_QTY = 0.01;

/** Invoice statuses that have been posted to the books (Check 3 scope). */
export const FINANCIAL_INVOICE_STATUSES: ReadonlySet<string> = new Set(['posted', 'paid', 'overdue']);

/**
 * Check 6: Quote-Hold Parity
 *
 * Every planned quote in an active status (draft/sent/revised) should
 * have at least one active inventory hold. Missing holds mean reserved
 * inventory isn't actually locked.
 */
export interface QuoteHoldRow {
  id: string;
  quote_number: string;
  is_planned: boolean;
  status: string;
}

export interface HoldRow {
  source_id: string;
  is_active: boolean;
}

const ACTIVE_QUOTE_STATUSES = new Set(['draft', 'sent', 'revised']);

export function checkQuoteHoldParity(
  quotes: QuoteHoldRow[],
  holds: HoldRow[],
): Discrepancy[] {
  // Build set of source_ids that have at least one active hold
  const sourceIdsWithActiveHold = new Set<string>();
  for (const h of holds) {
    if (h.is_active) {
      sourceIdsWithActiveHold.add(h.source_id);
    }
  }

  const issues: Discrepancy[] = [];

  for (const q of quotes) {
    // Only check planned quotes in active statuses
    if (!q.is_planned || !ACTIVE_QUOTE_STATUSES.has(q.status)) continue;

    if (!sourceIdsWithActiveHold.has(q.id)) {
      issues.push({
        check: 'quote_hold_parity',
        entity: q.quote_number,
        entityId: q.id,
        expected: 1,
        actual: 0,
        delta: 1,
      });
    }
  }

  return issues;
}

/**
 * Check 7: Delivery-Invoice Quantity Parity
 *
 * For each order+product combination, total delivered quantity should
 * approximately match total invoiced quantity. A large mismatch means
 * product was delivered but not billed (or vice versa).
 *
 * Only completed deliveries count as delivered (a cancelled or voided delivery
 * shipped nothing billable), only active invoices count as billed (the same
 * rule as src/lib/deliveryInvoiceCoverage.ts), and deliveries recorded in
 * delivery_external_billings were billed outside CRX, so they are not expected
 * to have a CRX invoice. Rows without a status are counted (callers that do
 * not load it keep the original behavior).
 */
export interface DeliveryItemCheckRow {
  order_id: string;
  product_id: string;
  quantity_delivered: number;
  delivery_id?: string;
  delivery_status?: string;
  delivery_deleted_at?: string | null;
}

export interface InvoiceItemCheckRow {
  order_id: string;
  product_id: string;
  quantity: number;
  invoice_type: string;
  invoice_status?: string;
  invoice_deleted_at?: string | null;
}

const NON_BILLING_INVOICE_STATUSES = new Set(['voided', 'cancelled']);

export function checkDeliveryInvoiceQuantityParity(
  deliveryItems: DeliveryItemCheckRow[],
  invoiceItems: InvoiceItemCheckRow[],
  externallyBilledDeliveryIds: ReadonlySet<string> = new Set(),
): Discrepancy[] {
  // Sum delivered quantity per order+product
  const deliveredByKey = new Map<string, number>();
  for (const di of deliveryItems) {
    if (!di.order_id || !di.product_id) continue;
    if (di.delivery_status !== undefined && di.delivery_status !== 'completed') continue;
    if (di.delivery_deleted_at) continue;
    if (di.delivery_id && externallyBilledDeliveryIds.has(di.delivery_id)) continue;
    const key = `${di.order_id}::${di.product_id}`;
    deliveredByKey.set(key, (deliveredByKey.get(key) ?? 0) + di.quantity_delivered);
  }

  // Sum invoiced quantity per order+product
  const invoicedByKey = new Map<string, number>();
  for (const ii of invoiceItems) {
    // Return credits now carry negative invoice_items for revenue/COGS reporting.
    // They are not additional billing against delivered quantity.
    if (ii.invoice_type === 'credit_memo') continue;
    if (ii.invoice_deleted_at) continue;
    if (ii.invoice_status !== undefined && NON_BILLING_INVOICE_STATUSES.has(ii.invoice_status)) continue;
    if (!ii.order_id || !ii.product_id) continue;
    const key = `${ii.order_id}::${ii.product_id}`;
    invoicedByKey.set(key, (invoicedByKey.get(key) ?? 0) + ii.quantity);
  }

  const issues: Discrepancy[] = [];

  // Check all keys that appear in either map
  const allKeys = new Set([...deliveredByKey.keys(), ...invoicedByKey.keys()]);

  for (const key of allKeys) {
    const delivered = deliveredByKey.get(key) ?? 0;
    const invoiced = invoicedByKey.get(key) ?? 0;
    const diff = Math.abs(delivered - invoiced);

    if (diff > TOLERANCE_QTY) {
      const [orderId, productId] = key.split('::');
      issues.push({
        check: 'delivery_invoice_qty_parity',
        entity: `Order ${orderId.slice(0, 8)}… / Product ${productId.slice(0, 8)}…`,
        entityId: orderId,
        expected: Math.round(delivered * 100) / 100,
        actual: Math.round(invoiced * 100) / 100,
        delta: Math.round(diff * 100) / 100,
      });
    }
  }

  return issues;
}

/**
 * Check 8: Pre-booked Inventory Consistency
 *
 * Per product, quantity_prebooked on inventory should approximately
 * match the sum of quantity_remaining across open order items.
 *
 * "Open" means a live order still owed product: status confirmed or
 * partially_fulfilled and not soft-deleted. A deleted or closed order's
 * leftover quantity_remaining must not count — otherwise a reservation that
 * was never released for a deleted order matches itself and the check passes.
 * Rows without order status are counted (original behavior).
 */
export interface InventoryPrebookRow {
  id: string;
  product_id: string;
  quantity_prebooked: number;
}

export interface OrderItemRemainingRow {
  product_id: string;
  quantity_remaining: number;
  order_status?: string;
  order_deleted_at?: string | null;
}

const OPEN_ORDER_STATUSES = new Set(['confirmed', 'partially_fulfilled']);

export function checkPrebookedInventory(
  inventory: InventoryPrebookRow[],
  orderItems: OrderItemRemainingRow[],
): Discrepancy[] {
  // Sum quantity_remaining per product
  const remainingByProduct = new Map<string, number>();
  for (const oi of orderItems) {
    if (oi.order_deleted_at) continue;
    if (oi.order_status !== undefined && !OPEN_ORDER_STATUSES.has(oi.order_status)) continue;
    remainingByProduct.set(
      oi.product_id,
      (remainingByProduct.get(oi.product_id) ?? 0) + oi.quantity_remaining,
    );
  }

  const issues: Discrepancy[] = [];

  for (const inv of inventory) {
    const expectedPrebooked = remainingByProduct.get(inv.product_id) ?? 0;
    const diff = Math.abs(inv.quantity_prebooked - expectedPrebooked);

    if (diff > TOLERANCE_QTY) {
      issues.push({
        check: 'prebooked_inventory',
        entity: `Product ${inv.product_id.slice(0, 8)}…`,
        entityId: inv.id,
        expected: Math.round(expectedPrebooked * 100) / 100,
        actual: Math.round(inv.quantity_prebooked * 100) / 100,
        delta: Math.round(diff * 100) / 100,
      });
    }
  }

  return issues;
}

/**
 * Check 9: Return-Credit Linkage
 *
 * Every return in 'credited' status must have a non-null credit_invoice_id.
 * A credited return without a linked invoice means the credit was never
 * actually issued.
 */
export interface ReturnCheckRow {
  id: string;
  return_number: string;
  status: string;
  credit_invoice_id: string | null;
}

export function checkReturnCreditLinkage(returns: ReturnCheckRow[]): Discrepancy[] {
  const issues: Discrepancy[] = [];

  for (const r of returns) {
    if (r.status !== 'credited') continue;

    if (!r.credit_invoice_id) {
      issues.push({
        check: 'return_credit_linkage',
        entity: r.return_number,
        entityId: r.id,
        expected: 1, // should have a credit invoice
        actual: 0,
        delta: 1,
      });
    }
  }

  return issues;
}

/**
 * Check 10: Customer AR Consistency
 *
 * Verifies no non-voided invoice has a NULL balance_cents, which would
 * indicate a data integrity issue in the AR ledger.
 */
export interface CustomerARInvoiceRow {
  id: string;
  invoice_number: string;
  customer_id: string;
  balance_cents: number | null;
  status: string;
}

export function checkCustomerARConsistency(
  invoices: CustomerARInvoiceRow[],
): Discrepancy[] {
  const issues: Discrepancy[] = [];

  for (const inv of invoices) {
    // Skip voided invoices
    if (inv.status === 'voided') continue;

    if (inv.balance_cents === null || inv.balance_cents === undefined) {
      issues.push({
        check: 'customer_ar_consistency',
        entity: inv.invoice_number,
        entityId: inv.id,
        expected: 0, // should have a numeric balance
        actual: -1,  // sentinel for NULL
        delta: 1,
      });
    }
  }

  return issues;
}

// ─── DB Wrapper ───────────────────────────────────────────────────

// A ledger recompute over a partial read reports false discrepancies (or hides
// real ones), so every check reads its rows with the shared pager.
export { fetchAllRows };

/**
 * Runs all reconciliation checks against the live database.
 *
 * Returns a structured report with pass/fail per check and
 * details on every discrepancy found.
 */
export async function runReconciliationChecks(): Promise<ReconciliationReport> {
  const checks: CheckResult[] = [];

  // ── Check 1: Order totals ──────────────────────────────────────
  try {
    const [ordersRes, itemsRes] = await Promise.all([
      fetchAllRows((from, to) => supabase
        .from('orders')
        .select('id, order_number, total_price', { count: 'exact' })
        .not('total_price', 'is', null)
        .order('id')
        .range(from, to)),
      fetchAllRows((from, to) => supabase
        .from('order_items')
        .select('id, order_id, total_price', { count: 'exact' })
        .order('id')
        .range(from, to)),
    ]);

    if (ordersRes.error) throw new Error(`Orders query failed: ${ordersRes.error.message}`);
    if (itemsRes.error) throw new Error(`Order items query failed: ${itemsRes.error.message}`);
    const orders = (ordersRes.data ?? []) as OrderRow[];
    const items = (itemsRes.data ?? []) as OrderItemRow[];
    const disc = checkOrderTotals(orders, items);

    checks.push({
      name: 'Order Totals',
      description: 'Order total matches the sum of its line-item totals',
      passed: disc.length === 0,
      discrepancies: disc,
      entitiesChecked: orders.length,
    });
  } catch (err) {
    checks.push({
      name: 'Order Totals',
      description: `Order total matches the sum of its line-item totals [ERROR: ${err instanceof Error ? err.message : String(err)}]`,
      passed: false,
      discrepancies: [],
      entitiesChecked: 0,
    });
  }

  // ── Check 2: Inventory ledger ──────────────────────────────────
  try {
    const [invRes, txRes] = await Promise.all([
      fetchAllRows((from, to) => supabase
        .from('inventory')
        .select('id, product_id, quantity_available, products(product_name)', { count: 'exact' })
        .not('quantity_available', 'is', null)
        .order('id')
        .range(from, to)),
      fetchAllRows((from, to) => supabase
        .from('inventory_transactions')
        .select('id, product_id, transaction_type, quantity, from_location, to_location', { count: 'exact' })
        .order('id')
        .range(from, to)),
    ]);

    if (invRes.error) throw new Error(`Inventory query failed: ${invRes.error.message}`);
    if (txRes.error) throw new Error(`Inventory transactions query failed: ${txRes.error.message}`);
    const inventory = (invRes.data ?? []).map((r: Record<string, unknown>) => ({
      id: r.id as string,
      product_id: r.product_id as string,
      product_name: (r.products as Record<string, unknown>)?.product_name as string ?? 'Unknown',
      quantity_available: r.quantity_available as number,
    }));
    const transactions = (txRes.data ?? []) as InventoryTransactionRow[];
    const disc = checkInventoryLedger(inventory, transactions);

    checks.push({
      name: 'Inventory Ledger',
      description: 'Inventory quantity matches transaction history running total',
      passed: disc.length === 0,
      discrepancies: disc,
      entitiesChecked: new Set([...inventory.map((r) => r.product_id), ...transactions.map((t) => t.product_id)]).size,
    });
  } catch (err) {
    checks.push({
      name: 'Inventory Ledger',
      description: `Inventory quantity matches transaction history running total [ERROR: ${err instanceof Error ? err.message : String(err)}]`,
      passed: false,
      discrepancies: [],
      entitiesChecked: 0,
    });
  }

  // ── Check 3 & 4: Invoice payments + balance formula (each check in its own try) ────────────
  let checkedInvoices: Array<InvoiceRow & { status: string }> | null = null;
  let invoiceLoadError = '';
  try {
    const invoiceRes = await fetchAllRows((from, to) => supabase
      .from('invoices')
      .select('id, invoice_number, order_id, invoice_type, status, paid_amount_cents, prepay_applied_cents, write_off_cents, credit_applied_cents, total_amount_cents, balance_cents', { count: 'exact' })
      .not('status', 'in', '("voided","cancelled")')
      .is('deleted_at', null)
      .order('id')
      .range(from, to));
    if (invoiceRes.error) throw new Error(`Invoices query failed: ${invoiceRes.error.message}`);
    checkedInvoices = (invoiceRes.data ?? []) as Array<InvoiceRow & { status: string }>;
  } catch (err) {
    invoiceLoadError = err instanceof Error ? err.message : String(err);
  }

  try {
    if (!checkedInvoices) throw new Error(invoiceLoadError);
    const [allocRes, reversalRes, setRes] = await Promise.all([
      fetchAllRows((from, to) => supabase
        .from('invoice_line_allocations')
        .select('id, invoice_id, amount_cents, allocation_set_id', { count: 'exact' })
        .order('id')
        .range(from, to)),
      // M9 (migration 20270301180000; not in the generated types yet): payments taken back by a returned check.
      fetchAllRows((from, to) => supabaseUntyped
        .from('money_reversal_lines')
        .select('id, invoice_id, amount_cents', { count: 'exact' })
        .eq('line_kind', 'invoice_payment')
        .order('id')
        .range(from, to)),
      fetchAllRows((from, to) => supabase
        .from('allocation_sets')
        .select('id', { count: 'exact' })
        .eq('is_active', true)
        .eq('entity_type', 'payment')
        .order('id')
        .range(from, to)),
    ]);
    if (allocRes.error) throw new Error(`Allocations query failed: ${allocRes.error.message}`);
    if (reversalRes.error) throw new Error(`Returned-check reversals query failed: ${reversalRes.error.message}`);
    if (setRes.error) throw new Error(`Payment sets query failed: ${setRes.error.message}`);
    const allocations = (allocRes.data ?? []) as InvoiceLineAllocationRow[];
    const reversals = (reversalRes.data ?? []) as InvoicePaymentReversalRow[];
    const activePaymentSetIds = new Set(((setRes.data ?? []) as Array<{ id: string }>).map((r) => r.id));
    // A posted invoice moves on to 'paid' or 'overdue', so filtering on 'posted'
    // alone skipped every invoice that had money against it.
    const financialInvoices = checkedInvoices.filter((inv) => FINANCIAL_INVOICE_STATUSES.has(inv.status));

    const payDisc = checkInvoicePayments(financialInvoices, allocations, reversals, activePaymentSetIds);
    checks.push({
      name: 'Invoice Payments',
      description: 'Invoice paid_amount_cents matches SUM of invoice_line_allocations.amount_cents of active payments (source of truth from allocate_payment), less returned checks',
      passed: payDisc.length === 0,
      discrepancies: payDisc,
      entitiesChecked: financialInvoices.length,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    checks.push({
      name: 'Invoice Payments',
      description: `Invoice paid_amount_cents matches SUM of payments per order [ERROR: ${errMsg}]`,
      passed: false,
      discrepancies: [],
      entitiesChecked: 0,
    });
  }

  try {
    if (!checkedInvoices) throw new Error(invoiceLoadError);
    const balDisc = checkInvoiceBalances(checkedInvoices);
    checks.push({
      name: 'Invoice Balance Formula',
      description: 'balance_cents = total - paid - prepay (GENERATED ALWAYS sanity check)',
      passed: balDisc.length === 0,
      discrepancies: balDisc,
      entitiesChecked: checkedInvoices.length,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    checks.push({
      name: 'Invoice Balance Formula',
      description: `balance_cents = total - paid - prepay (GENERATED ALWAYS sanity check) [ERROR: ${errMsg}]`,
      passed: false,
      discrepancies: [],
      entitiesChecked: 0,
    });
  }

  // ── Check 5: Commission splits ─────────────────────────────────
  try {
    const { data, error: commErr } = await fetchAllRows((from, to) => supabase
      .from('commissions')
      .select('id, order_id, job_id, invoice_id, status, order_number, split_percentage', { count: 'exact' })
      .order('id')
      .range(from, to));
    if (commErr) throw new Error(`Commissions query failed: ${commErr.message}`);

    const commissions = (data ?? []) as CommissionRow[];
    const disc = checkCommissionSplits(commissions);

    checks.push({
      name: 'Commission Splits',
      description: 'Commission split percentages sum to 100% per order/job',
      passed: disc.length === 0,
      discrepancies: disc,
      entitiesChecked: new Set(commissions.map((c) => c.order_id ?? `job:${c.job_id}`)).size,
    });
  } catch (err) {
    checks.push({
      name: 'Commission Splits',
      description: `Commission split percentages sum to 100% per order [ERROR: ${err instanceof Error ? err.message : String(err)}]`,
      passed: false,
      discrepancies: [],
      entitiesChecked: 0,
    });
  }

  // ── Check 6: Quote-Hold Parity ──────────────────────────────────
  try {
    const [quotesRes, holdsRes] = await Promise.all([
      fetchAllRows((from, to) => supabase
        .from('quotes')
        .select('id, quote_number, is_planned, status', { count: 'exact' })
        .is('deleted_at', null)
        .order('id')
        .range(from, to)),
      fetchAllRows((from, to) => supabase
        .from('inventory_holds')
        .select('id, source_id, is_active', { count: 'exact' })
        .order('id')
        .range(from, to)),
    ]);

    if (quotesRes.error) throw new Error(`Quotes query failed: ${quotesRes.error.message}`);
    if (holdsRes.error) throw new Error(`Holds query failed: ${holdsRes.error.message}`);
    const quotes = (quotesRes.data ?? []) as QuoteHoldRow[];
    const holds = (holdsRes.data ?? []) as HoldRow[];
    const disc = checkQuoteHoldParity(quotes, holds);

    checks.push({
      name: 'Quote-Hold Parity',
      description: 'Planned quotes in active statuses have at least one active inventory hold',
      passed: disc.length === 0,
      discrepancies: disc,
      entitiesChecked: quotes.filter((q) => q.is_planned && ACTIVE_QUOTE_STATUSES.has(q.status)).length,
    });
  } catch (err) {
    checks.push({
      name: 'Quote-Hold Parity',
      description: `Planned quotes in active statuses have at least one active inventory hold [ERROR: ${err instanceof Error ? err.message : String(err)}]`,
      passed: false,
      discrepancies: [],
      entitiesChecked: 0,
    });
  }

  // ── Check 7: Delivery-Invoice Quantity Parity ───────────────────
  try {
    const [deliveryItemsRes, invoiceItemsRes, externalBillingRes, remaindersRes] = await Promise.all([
      fetchAllRows((from, to) => supabase
        .from('delivery_items')
        .select('id, delivery_id, product_id, quantity_delivered, deliveries(order_id, status, deleted_at)', { count: 'exact' })
        .order('id')
        .range(from, to)),
      fetchAllRows((from, to) => supabase
        .from('invoice_items')
        .select('id, product_id, quantity, invoices(order_id, invoice_type, status, deleted_at)', { count: 'exact' })
        .order('id')
        .range(from, to)),
      fetchBilledOutsideCrxDeliveryIds(),
      // X9 / #3055: units a live or settled return took off the units on no invoice were never to be billed. The view
      // nets them out of unbilled_qty, so delivered - billed - unbilled is what was returned before billing.
      fetchAllRows((from, to) => supabaseUntyped
        .from('delivery_billing_remainders')
        .select('delivery_id, order_id, order_item_id, product_id, delivered_qty, billed_qty, unbilled_qty', { count: 'exact' })
        .order('delivery_id')
        .order('order_item_id')
        .order('product_id')
        .range(from, to)),
    ]);

    if (deliveryItemsRes.error) throw new Error(`Delivery items query failed: ${deliveryItemsRes.error.message}`);
    if (invoiceItemsRes.error) throw new Error(`Invoice items query failed: ${invoiceItemsRes.error.message}`);
    if (externalBillingRes.error) throw new Error(`External billing query failed: ${externalBillingRes.error.message}`);
    if (remaindersRes.error) throw new Error(`Billing remainders query failed: ${remaindersRes.error.message}`);
    // Returned-before-billing units count as negative deliveries, so the check expects only what was left to bill
    // (a delivery billed outside CRX is skipped with its returns). Units at the view's 4 decimals.
    const units = (n: unknown) => Math.round(Number(n) * 1e4);
    const returnedBeforeBilling = ((remaindersRes.data ?? []) as Array<Record<string, unknown>>)
      .map((r) => ({ r, qty: units(r.delivered_qty) - units(r.billed_qty) - units(r.unbilled_qty) }))
      .filter(({ qty }) => qty > 0)
      .map(({ r, qty }) => ({
        order_id: r.order_id as string,
        delivery_id: r.delivery_id as string,
        product_id: r.product_id as string,
        quantity_delivered: -qty / 1e4,
      }));
    const deliveryItems = (deliveryItemsRes.data ?? []).map((r: Record<string, unknown>) => ({
      order_id: (r.deliveries as Record<string, unknown>)?.order_id as string,
      delivery_id: r.delivery_id as string,
      delivery_status: (r.deliveries as Record<string, unknown>)?.status as string,
      delivery_deleted_at: (r.deliveries as Record<string, unknown>)?.deleted_at as string | null,
      product_id: r.product_id as string,
      quantity_delivered: r.quantity_delivered as number,
    }));
    const invoiceItems = (invoiceItemsRes.data ?? []).map((r: Record<string, unknown>) => ({
      order_id: (r.invoices as Record<string, unknown>)?.order_id as string,
      invoice_type: (r.invoices as Record<string, unknown>)?.invoice_type as string,
      invoice_status: (r.invoices as Record<string, unknown>)?.status as string,
      invoice_deleted_at: (r.invoices as Record<string, unknown>)?.deleted_at as string | null,
      product_id: r.product_id as string,
      quantity: r.quantity as number,
    }));
    const disc = checkDeliveryInvoiceQuantityParity([...deliveryItems, ...returnedBeforeBilling], invoiceItems, externalBillingRes.data ?? new Set());

    checks.push({
      name: 'Delivery-Invoice Quantity Parity',
      description: 'Total delivered quantity matches total invoiced quantity per order+product',
      passed: disc.length === 0,
      discrepancies: disc,
      entitiesChecked: new Set([
        ...deliveryItems.map((d) => `${d.order_id}::${d.product_id}`),
        ...invoiceItems.map((i) => `${i.order_id}::${i.product_id}`),
      ]).size,
    });
  } catch (err) {
    checks.push({
      name: 'Delivery-Invoice Quantity Parity',
      description: `Total delivered quantity matches total invoiced quantity per order+product [ERROR: ${err instanceof Error ? err.message : String(err)}]`,
      passed: false,
      discrepancies: [],
      entitiesChecked: 0,
    });
  }

  // ── Check 8: Pre-booked Inventory ───────────────────────────────
  try {
    const [invPrebookRes, orderItemsRes] = await Promise.all([
      fetchAllRows((from, to) => supabase
        .from('inventory')
        .select('id, product_id, quantity_prebooked', { count: 'exact' })
        .order('id')
        .range(from, to)),
      fetchAllRows((from, to) => supabase
        .from('order_items')
        .select('id, product_id, quantity_remaining, orders(status, deleted_at)', { count: 'exact' })
        .gt('quantity_remaining', 0)
        .order('id')
        .range(from, to)),
    ]);

    if (invPrebookRes.error) throw new Error(`Inventory prebook query failed: ${invPrebookRes.error.message}`);
    if (orderItemsRes.error) throw new Error(`Order items remaining query failed: ${orderItemsRes.error.message}`);
    const inventoryPrebook = (invPrebookRes.data ?? []) as InventoryPrebookRow[];
    const orderItemsRemaining: OrderItemRemainingRow[] = (orderItemsRes.data ?? []).map((r: Record<string, unknown>) => ({
      product_id: r.product_id as string,
      quantity_remaining: r.quantity_remaining as number,
      order_status: (r.orders as Record<string, unknown>)?.status as string,
      order_deleted_at: (r.orders as Record<string, unknown>)?.deleted_at as string | null,
    }));
    const disc = checkPrebookedInventory(inventoryPrebook, orderItemsRemaining);

    checks.push({
      name: 'Pre-booked Inventory',
      description: 'Inventory quantity_prebooked matches SUM of open order quantity_remaining per product',
      passed: disc.length === 0,
      discrepancies: disc,
      entitiesChecked: inventoryPrebook.length,
    });
  } catch (err) {
    checks.push({
      name: 'Pre-booked Inventory',
      description: `Inventory quantity_prebooked matches SUM of open order quantity_remaining per product [ERROR: ${err instanceof Error ? err.message : String(err)}]`,
      passed: false,
      discrepancies: [],
      entitiesChecked: 0,
    });
  }

  // ── Check 9: Return-Credit Linkage ──────────────────────────────
  try {
    const { data: returnsData, error: retErr } = await fetchAllRows((from, to) => supabase
      .from('returns')
      .select('id, return_number, status, credit_invoice_id', { count: 'exact' })
      .is('deleted_at', null)
      .order('id')
      .range(from, to));
    if (retErr) throw new Error(`Returns query failed: ${retErr.message}`);

    const returns = (returnsData ?? []) as ReturnCheckRow[];
    const disc = checkReturnCreditLinkage(returns);

    checks.push({
      name: 'Return-Credit Linkage',
      description: 'Credited returns have a linked credit invoice',
      passed: disc.length === 0,
      discrepancies: disc,
      entitiesChecked: returns.filter((r) => r.status === 'credited').length,
    });
  } catch (err) {
    checks.push({
      name: 'Return-Credit Linkage',
      description: `Credited returns have a linked credit invoice [ERROR: ${err instanceof Error ? err.message : String(err)}]`,
      passed: false,
      discrepancies: [],
      entitiesChecked: 0,
    });
  }

  // ── Check 10: Customer AR Consistency ───────────────────────────
  try {
    const { data: arInvoiceData, error: arErr } = await fetchAllRows((from, to) => supabase
      .from('invoices')
      .select('id, invoice_number, customer_id, balance_cents, status', { count: 'exact' })
      .is('deleted_at', null)
      .order('id')
      .range(from, to));
    if (arErr) throw new Error(`AR invoices query failed: ${arErr.message}`);

    const arInvoices = (arInvoiceData ?? []) as CustomerARInvoiceRow[];
    const disc = checkCustomerARConsistency(arInvoices);

    checks.push({
      name: 'Customer AR Consistency',
      description: 'Non-voided invoices have non-null balance_cents',
      passed: disc.length === 0,
      discrepancies: disc,
      entitiesChecked: arInvoices.filter((i) => i.status !== 'voided').length,
    });
  } catch (err) {
    checks.push({
      name: 'Customer AR Consistency',
      description: `Non-voided invoices have non-null balance_cents [ERROR: ${err instanceof Error ? err.message : String(err)}]`,
      passed: false,
      discrepancies: [],
      entitiesChecked: 0,
    });
  }

  return {
    timestamp: new Date().toISOString(),
    checks,
    totalDiscrepancies: checks.reduce((sum, c) => sum + c.discrepancies.length, 0),
  };
}
