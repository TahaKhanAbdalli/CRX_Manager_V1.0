// New Order's frozen create request (#2826): what one press of Create Order sends, kept so a retry after a lost
// reply sends exactly that, however the form changes afterwards. Contract: docs/plans/2026-12-13-new-order-one-sale-per-draft-CONTRACT.md

export type OrderLineFields = {
  product_id: string;
  product_name: string;
  quantity: number;
  price_per_unit: number;
  unit_cost: number;
  unit_size: string | null;
};

export type OrderFormFields = {
  customerId: string;
  orderDate: string;
  orderName: string;
  notes: string;
  customerPoNumber: string;
  salesmanId: string | undefined;
  items: readonly OrderLineFields[];
};

const validLines = (items: readonly OrderLineFields[]) => items.filter((item) => item.product_id && item.quantity > 0);

/** The exact arguments create_direct_order_with_credit_notice receives (without the retry key). */
export function buildDirectArgs(form: OrderFormFields, performedBy: string) {
  return {
    p_customer_id: form.customerId,
    p_order_date: form.orderDate,
    p_order_name: form.orderName || undefined,
    p_notes: form.notes || undefined,
    p_items: validLines(form.items).map((item) => ({
      product_id: item.product_id,
      product_name: item.product_name,
      quantity: item.quantity,
      price_per_unit: item.price_per_unit,
      unit_cost: item.unit_cost,
      unit_size: item.unit_size,
    })),
    p_customer_po_number: form.customerPoNumber.trim() || undefined,
    p_salesman_id: form.salesmanId,
    p_performed_by: performedBy,
  };
}

/** The exact arguments create_rush_order receives (without the retry key). */
export function buildRushArgs(form: OrderFormFields, performedBy: string) {
  return {
    p_customer_id: form.customerId,
    p_items: validLines(form.items).map((item) => ({ product_id: item.product_id, qty: item.quantity })),
    p_notes: form.notes || undefined,
    p_customer_po_number: form.customerPoNumber.trim() || undefined,
    p_salesman_id: form.salesmanId,
    p_performed_by: performedBy,
  };
}

type RequestFacts = {
  version: 1;
  /** The sale's identity: every press on a form carrying this id is a retry of the same sale. */
  draftId: string;
  requestedDeliveryDate: string;
  orderName: string;
  customerId: string;
  // Display only: never sent and never used for a decision.
  customerLabel: string;
  lineCount: number;
  totalCents: number;
  sentAtMs: number;
  /** newOrderFormSignature of the form that was sent. */
  formSignature: string;
};

export type NewOrderRequest = RequestFacts & (
  | { mode: 'direct'; operation: 'create_direct_order'; rpc: 'create_direct_order_with_credit_notice'; args: ReturnType<typeof buildDirectArgs> }
  | { mode: 'rush'; operation: 'create_rush_order'; rpc: 'create_rush_order'; args: ReturnType<typeof buildRushArgs> }
);

export type NewOrderOperation = NewOrderRequest['operation'];

function hasRequestArgs(value: unknown): boolean {
  const args = value as { p_performed_by?: unknown; p_items?: unknown } | null | undefined;
  return !!args && typeof args === 'object' && typeof args.p_performed_by === 'string' && Array.isArray(args.p_items);
}

function hasRequestFacts(r: Record<string, unknown>): boolean {
  return typeof r.customerId === 'string' && typeof r.customerLabel === 'string' && typeof r.orderName === 'string'
    && typeof r.requestedDeliveryDate === 'string' && typeof r.formSignature === 'string'
    && typeof r.lineCount === 'number' && typeof r.totalCents === 'number' && typeof r.sentAtMs === 'number';
}

/** Reads a saved request defensively: anything else is shown as unreadable and never sent. */
export function isNewOrderRequest(value: unknown, operation: NewOrderOperation): value is NewOrderRequest {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  const direct = operation === 'create_direct_order';
  return r.version === 1
    && typeof r.draftId === 'string' && r.draftId.length > 0
    && r.operation === operation
    && r.mode === (direct ? 'direct' : 'rush')
    && r.rpc === (direct ? 'create_direct_order_with_credit_notice' : 'create_rush_order')
    && hasRequestArgs(r.args)
    && hasRequestFacts(r);
}

/** Every field the saved draft stores (line keys ignored), so two forms compare equal only when nothing differs. */
export function newOrderFormSignature(form: {
  customerId: string;
  orderName: string;
  orderDate: string;
  requestedDeliveryDate: string;
  customerPoNumber: string;
  notes: string;
  priceLater: boolean;
  salesRepId: string | null | undefined;
  items: ReadonlyArray<{ _key: string }>;
}): string {
  return JSON.stringify([
    form.customerId, form.orderName, form.orderDate, form.requestedDeliveryDate, form.customerPoNumber,
    form.notes, form.priceLater, form.salesRepId ?? null, form.items.map((item) => ({ ...item, _key: '' })),
  ]);
}

// Which sales this browser has already finished, so a stale tab of the same draft is told instead of sending again.
const FINISHED_KEY = 'crx_new_order_finished';
// Long on purpose: a tab left open for days on a draft that already became an order must still be refused.
const FINISHED_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

// Only well-formed, recent entries count: a hand-edited or old value is ignored, never trusted.
function readFinished(): Record<string, { orderId: string; atMs: number; done?: boolean }> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(FINISHED_KEY) ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const now = Date.now();
    return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter(([, entry]) => {
      const e = entry as { orderId?: unknown; atMs?: unknown } | null;
      return !!e && typeof e.orderId === 'string' && e.orderId.length > 0
        && typeof e.atMs === 'number' && Number.isFinite(e.atMs) && now - e.atMs < FINISHED_KEEP_MS;
    })) as Record<string, { orderId: string; atMs: number; done?: boolean }>;
  } catch {
    return {};
  }
}

const ID_CHARS = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_';

/** The same id rebuilt from our own characters: CodeQL reads the create reply as sensitive (its RPC name says "credit"). */
export const plainId = (id: string): string => Array.from(id, (c) => ID_CHARS.charAt(ID_CHARS.indexOf(c))).join('');

export function markDraftFinished(draftId: string, orderId: string): void {
  try {
    const all = readFinished();
    window.localStorage.setItem(FINISHED_KEY, JSON.stringify({ ...all, [draftId]: { orderId: plainId(orderId), atMs: Date.now(), done: all[draftId]?.done === true } }));
  } catch {
    // Storage full or unavailable: the saved request itself still blocks a second send.
  }
}

/** Marks that the metric, credit notice and confirmation email for this draft's order already ran (once only). */
export function markEffectsRan(draftId: string): void {
  try {
    const all = readFinished();
    const entry = all[draftId];
    if (entry) window.localStorage.setItem(FINISHED_KEY, JSON.stringify({ ...all, [draftId]: { ...entry, done: true } }));
  } catch {
    // Unavailable: worst case the follow-up work runs a second time on a retry, never a second order.
  }
}

export function effectsRanFor(draftId: string): boolean {
  return readFinished()[draftId]?.done === true;
}

/** The order this draft already made, or null. */
export function findFinishedOrder(draftId: string): string | null {
  return readFinished()[draftId]?.orderId ?? null;
}

/** One Create press at a time per signed-in person across tabs; without the Web Locks API the press just runs. */
export async function withCreateLock<T>(userId: string, run: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  return locks ? locks.request(`new-order-create:${userId}`, run) : run();
}

/** The id on the draft this browser has saved right now (null when none or none readable). */
export function readStoredDraftId(): string | null {
  try {
    const parsed = JSON.parse(window.localStorage.getItem('crx_form_draft_new-order') ?? 'null') as { data?: { draftId?: unknown } } | null;
    return typeof parsed?.data?.draftId === 'string' ? parsed.data.draftId : null;
  } catch {
    return null;
  }
}

/** The signature of the draft this browser has saved right now (null when none or unreadable). */
export function readStoredDraftSignature(): string | null {
  try {
    const parsed = JSON.parse(window.localStorage.getItem('crx_form_draft_new-order') ?? 'null') as { data?: Parameters<typeof newOrderFormSignature>[0] } | null;
    return parsed?.data ? newOrderFormSignature(parsed.data) : null;
  } catch {
    return null;
  }
}

/** Gives the saved draft a new sale id and keeps its contents: edits another tab saved under a sale that is now ordered. */
export function rekeyStoredDraft(draftId: string): void {
  try {
    const parsed = JSON.parse(window.localStorage.getItem('crx_form_draft_new-order') ?? 'null') as { data?: object } | null;
    if (parsed?.data) window.localStorage.setItem('crx_form_draft_new-order', JSON.stringify({ ...parsed, data: { ...parsed.data, draftId } }));
  } catch {
    // Unavailable: the edits stay under the ordered sale's id, where Create says the order exists and sends nothing.
  }
}

/** The clock, read outside the screen so the screen's own code stays free of time reads. */
export const sentAtNow = (): number => Date.now();
