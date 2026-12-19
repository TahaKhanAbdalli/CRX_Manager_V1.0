/**
 * PurchaseOrderDetail — route-currency race.
 *
 * Every guard this file covers has been mutation-tested: broken one at a time,
 * watched failing, restored. The one guard that no longer reddens anything is
 * named in the changelog entry rather than left looking covered.
 *
 * React Router reuses this component when only the :id param changes, so a
 * query started for PO A can resolve after the operator has already navigated
 * to PO B. Before the fix, PO A's line-item query landing last overwrote
 * `items` while `po` stayed B: the screen showed B's PO number above A's line
 * items, and a receive submitted from there carried A's `po_item_id` values.
 * `receive_po_items` derives the affected PO from the submitted item ids and
 * has no expected-PO parameter, so the goods were booked against PO A while
 * the operator believed they were receiving PO B.
 *
 * This suite stubs `@supabase/supabase-js` rather than `../lib/db`, so the REAL
 * db.ts runs and the REAL `assertRpcResult` and `sanitizeError` are exercised.
 * Stubbing `assertRpcResult` as a passthrough (`(d) => d`) would silently delete
 * the ambiguous-reply path from every test in this file.
 *
 * Each guard gets its own test, so removing one guard turns exactly one test
 * red. A guard whose failure is carried by a neighbouring guard is untested.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';

const harness = vi.hoisted(() => {
  // db.ts throws at import when these are missing, and it must import for real.
  const metaEnv = (import.meta as unknown as { env: Record<string, string> }).env;
  metaEnv.VITE_SUPABASE_URL = 'http://route-race.test';
  metaEnv.VITE_SUPABASE_ANON_KEY = 'route-race-anon-key';
  return {
    impl: null as null | {
      from: (table: string) => unknown;
      rpc: (name: string, args: unknown) => unknown;
    },
  };
});

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: (table: string) => harness.impl!.from(table),
    rpc: (name: string, args: unknown) => harness.impl!.rpc(name, args),
    auth: {
      getSession: async () => ({ data: { session: null }, error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    },
    channel: () => ({ on() { return this; }, subscribe() { return this; } }),
    removeChannel: () => {},
    storage: { from: () => ({ createSignedUrl: async () => ({ data: null, error: null }) }) },
  }),
}));

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  resetKey: vi.fn(),
  rpc: vi.fn(),
  // One lifecycle record per receive started in the CURRENT test, in start
  // order. `called`: that receive's RPC has been invoked. `answered`: it has
  // answered (not merely been called). `settled`: that receive's whole handler
  // has finished, whatever its outcome. Per receive, not per test, so a second
  // receive in the same test cannot hide behind the first one having settled.
  // Reset in beforeEach.
  receive: {
    records: [] as Array<{ called: boolean; answered: boolean; settled: boolean }>,
  },
}));

/** The receive currently running: the newest record that has not settled. */
function currentReceive() {
  const record = mocks.receive.records[mocks.receive.records.length - 1];
  return record && !record.settled ? record : undefined;
}

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({
    role: 'admin',
    profile: { id: 'admin-1', full_name: 'Admin' },
  }),
}));

vi.mock('../components/ui/Toast', () => ({
  useToast: () => ({ toast: mocks.toast }),
}));

vi.mock('../hooks/useIdempotencyKey', () => ({
  useIdempotencyKey: () => ({
    getKey: () => 'idem-1',
    resetKey: mocks.resetKey,
  }),
}));

// The receive handler awaits the durable-intent write (IndexedDB) BEFORE it
// reaches runCriticalAction, so a receive's lifecycle record has to open when
// that write starts, not when the wrapper below is entered; otherwise a test
// that ends during the write has no record and the guard cannot see the leak.
// Real hook, with only beginIntent wrapped.
vi.mock('../hooks/useUncertainMutationIntent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../hooks/useUncertainMutationIntent')>();
  return {
    ...actual,
    useUncertainMutationIntent: <T,>(
      ...args: Parameters<typeof actual.useUncertainMutationIntent<T>>
    ) => {
      const real = actual.useUncertainMutationIntent<T>(...args);
      return {
        ...real,
        beginIntent: (intent: T) => {
          const record = { called: false, answered: false, settled: false };
          mocks.receive.records.push(record);
          return real.beginIntent(intent).catch((error: unknown) => {
            // The handler's catch toasts and returns without running the
            // wrapper, so nothing later will settle this record.
            record.settled = true;
            throw error;
          });
        },
      };
    },
  };
});

vi.mock('../lib/criticalAction', () => ({
  runCriticalAction: async (options: {
    action: () => Promise<unknown>;
    toast: (kind: 'success' | 'error' | 'info' | 'warning', message: string) => void;
    onSuccess?: (result: unknown) => void;
    sentryTag?: string;
  }) => {
    // A receive's lifecycle record was opened when its durable-intent write
    // started (see the hook wrapper above); adopt it here. A receive that
    // reaches this wrapper some other way still gets a record of its own.
    // The RPC wrapper below marks it answered, and `finally` marks it settled.
    let record: { called: boolean; answered: boolean; settled: boolean } | undefined;
    if (options.sentryTag === 'receive_po_items') {
      record = currentReceive();
      if (!record) {
        record = { called: false, answered: false, settled: false };
        mocks.receive.records.push(record);
      }
    }
    try {
      const result = await options.action();
      options.onSuccess?.(result);
      return result;
    } catch (error) {
      // As the real helper does: a failed action becomes an error toast, not
      // an unhandled rejection, so a receive that fails still settles.
      options.toast('error', error instanceof Error ? error.message : String(error));
      return undefined;
    } finally {
      // This wrapper encloses the WHOLE receive handler -- RPC, IndexedDB
      // resolve, PDF import, refetches, and the success/warning/error toast --
      // so its completion is "the receive settled", whatever the outcome was.
      if (record) record.settled = true;
    }
  },
}));

// A successful receive downloads a PDF receipt. Under jsdom that writes a real
// file into the repo root, so without this the suite would leave an untracked
// PO-*_receiving_receipt.pdf behind on every run -- a dirty worktree that the
// push-proof gate refuses. The receipt is not what this suite is testing.
vi.mock('../lib/receivingPdf', () => ({
  generateReceivingPdf: vi.fn(async () => {}),
  downloadReceivingPdf: vi.fn(async () => {}),
}));
vi.mock('../lib/activityLogger', () => ({ logActivity: vi.fn() }));
vi.mock('../lib/notificationTriggers', () => ({
  notifyDamagedReceiving: vi.fn(),
}));

// Imported AFTER the mocks above so the page picks up the stubbed client.
const { default: PurchaseOrderDetail } = await import('./PurchaseOrderDetail');

type QueryResult = { data: unknown; error: unknown; count?: number };

/* ── Controllable query gate ──────────────────────────────────────────────
 * Every PO-scoped query (header / items / history) parks here instead of
 * resolving, and only a `release(key)` call fires it. That is what lets PO A's
 * line-item query resolve AFTER PO B has fully loaded. Queries outside those
 * three (e.g. the receiver-name lookup) resolve immediately, so a test only has
 * to sequence what it actually cares about.
 *
 * Parking is unconditional on purpose. An earlier version parked only the keys
 * a test had opted into, which made release() on any other key throw "no query
 * is waiting" -- the gate silently had nothing to sequence.
 */
const pending: Array<{ key: string; fire: () => void }> = [];
const PARKED_PREFIXES = ['header:', 'items:', 'history:', 'receivers:'];

/**
 * Wait for a query to reach the gate before releasing it. A component effect
 * starts its fetch during render, but the query only registers here on the
 * following microtask, so a release that assumed the entry was already parked
 * raced the very code it exists to sequence.
 */
async function waitForPending(key: string) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (pending.some((entry) => entry.key === key)) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  throw new Error(
    `No query is waiting for "${key}". Waiting: ${pending.map((e) => e.key).join(', ') || '(none)'}`,
  );
}

/**
 * Fire EVERY query parked under this key, including any that appear while the
 * earlier ones are settling -- not just the first.
 *
 * An effect that runs more than once parks the same key twice. Releasing only
 * one of them resolves a SUPERSEDED fetch, which by design writes nothing and
 * does not clear the loading flag, while the newest fetch -- the one that
 * actually owns that flag -- stays parked and the page sits on its skeleton
 * forever. That failed only under full-suite timing, where the extra run
 * happens; in isolation the suite passed while carrying the same latent bug.
 */
async function release(key: string) {
  await waitForPending(key);
  for (let pass = 0; pass < 10; pass += 1) {
    const index = pending.findIndex((entry) => entry.key === key);
    if (index === -1) break;
    const [entry] = pending.splice(index, 1);
    await act(async () => {
      entry.fire();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function isWaiting(key: string) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return pending.some((entry) => entry.key === key);
}

/**
 * The PO number renders in the breadcrumb AND in the page heading, so a
 * single-element query throws "found multiple elements". What these tests care
 * about is which purchase order the page is presenting, not how many places it
 * says so -- and, for the absence checks, that it is presenting the other one
 * nowhere at all.
 */
async function expectShowsPo(poNumber: string) {
  await waitFor(
    () => {
      expect(screen.getAllByText(poNumber).length).toBeGreaterThan(0);
    },
    { timeout: 5000 },
  );
}

function expectShowingNow(text: string) {
  expect(screen.getAllByText(text).length).toBeGreaterThan(0);
}

function expectAbsent(text: string) {
  expect(screen.queryAllByText(text)).toHaveLength(0);
}

/* ── Fixtures ─────────────────────────────────────────────────────────── */
const productA = {
  id: 'product-a',
  product_name: 'Atrazine 4L',
  sku: 'SKU-A',
  unit_size: '2.5 GL',
  packaging_variant: 'Jug',
  container_size: 2.5,
  container_unit: 'GL',
  inventory_unit: 'GAL',
  return_policy: 'returnable',
  product_family: { name: 'Herbicide' },
};
const productB = {
  id: 'product-b',
  product_name: 'Roundup PowerMax',
  sku: 'SKU-B',
  unit_size: '30 GL',
  packaging_variant: 'Drum',
  container_size: 30,
  container_unit: 'GL',
  inventory_unit: 'GAL',
  return_policy: 'non_returnable',
  product_family: { name: 'Herbicide' },
};

function makePo(id: string, number: string, vendor: string) {
  return {
    id,
    po_number: number,
    vendor,
    status: 'submitted',
    submitted_date: '2026-07-01',
    expected_delivery_date: null,
    notes: null,
    total_cost: 1000,
    created_at: '2026-07-01T00:00:00Z',
    updated_at: '2026-07-01T00:00:00Z',
  };
}

function makeItem(id: string, poId: string, product: typeof productA) {
  return {
    id,
    purchase_order_id: poId,
    product_id: product.id,
    product,
    quantity_ordered: 10,
    quantity_received: 0,
    unit_cost: 100,
    unit_cost_cents: 10000,
    unit_size: product.unit_size,
    notes: null,
  };
}

const historyRecordA = {
  id: 'rec-a1',
  purchase_order_id: 'po-a',
  po_item_id: 'item-a1',
  product_id: 'product-a',
  product: { product_name: 'Atrazine 4L' },
  quantity_received: 3,
  received_by: null,
  received_at: '2026-07-02T00:00:00Z',
  notes: null,
  condition: 'good',
  lot_number: 'LOT-A-ONLY',
  storage_location: 'Main Warehouse',
  unit_size: '2.5 GL',
  created_at: '2026-07-02T00:00:00Z',
};

let posById: Record<string, unknown>;
let itemsByPo: Record<string, unknown[]>;
let historyByPo: Record<string, unknown[]>;
let profilesById: Record<string, { id: string; full_name: string }>;

/* ── Query builder ────────────────────────────────────────────────────── */
interface Op { fn: string; args: unknown[] }

function findOp(ops: Op[], fn: string, first?: string) {
  return ops.find((o) => o.fn === fn && (first === undefined || o.args[0] === first));
}

function describeQuery(table: string, ops: Op[]): { key: string; rows: unknown[] } {
  if (table === 'purchase_orders') {
    const id = findOp(ops, 'eq', 'id')?.args[1] as string;
    return { key: `header:${id}`, rows: posById[id] ? [posById[id]] : [] };
  }
  if (table === 'purchase_order_items') {
    const id = findOp(ops, 'eq', 'purchase_order_id')?.args[1] as string;
    return { key: `items:${id}`, rows: itemsByPo[id] || [] };
  }
  if (table === 'receiving_records') {
    const id = findOp(ops, 'eq', 'purchase_order_id')?.args[1] as string;
    return { key: `history:${id}`, rows: historyByPo[id] || [] };
  }
  // The receiver-name lookup is a SECOND await inside fetchReceivingHistory.
  // It needs its own gate key: the guard after it can only be tested if this
  // query can be made to resolve after the operator has moved to another PO.
  if (table === 'profile_public_view') {
    const ids = (findOp(ops, 'in', 'id')?.args[1] as string[]) || [];
    return {
      key: `receivers:${ids.join(',')}`,
      rows: ids.map((receiverId) => profilesById[receiverId]).filter(Boolean),
    };
  }
  return { key: `other:${table}`, rows: [] };
}

class Query implements PromiseLike<QueryResult> {
  private ops: Op[] = [];
  private mode: 'maybe' | 'one' | null = null;
  constructor(private table: string) {}

  private push(fn: string, args: unknown[]) {
    this.ops.push({ fn, args });
    return this;
  }

  select(...a: unknown[]) { return this.push('select', a); }
  eq(...a: unknown[]) { return this.push('eq', a); }
  neq(...a: unknown[]) { return this.push('neq', a); }
  in(...a: unknown[]) { return this.push('in', a); }
  is(...a: unknown[]) { return this.push('is', a); }
  not(...a: unknown[]) { return this.push('not', a); }
  or(...a: unknown[]) { return this.push('or', a); }
  ilike(...a: unknown[]) { return this.push('ilike', a); }
  order(...a: unknown[]) { return this.push('order', a); }
  limit(...a: unknown[]) { return this.push('limit', a); }
  range(...a: unknown[]) { return this.push('range', a); }
  maybeSingle() { this.mode = 'maybe'; return this; }
  single() { this.mode = 'one'; return this; }

  then<R1 = QueryResult, R2 = never>(
    onFulfilled?: ((value: QueryResult) => R1 | PromiseLike<R1>) | null,
    onRejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): PromiseLike<R1 | R2> {
    const { key, rows } = describeQuery(this.table, this.ops);
    const value: QueryResult = this.mode
      ? { data: rows[0] ?? null, error: null }
      : { data: rows, error: null, count: rows.length };

    if (PARKED_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      return new Promise<QueryResult>((resolve) => {
        pending.push({ key, fire: () => resolve(value) });
      }).then(onFulfilled, onRejected);
    }
    return Promise.resolve(value).then(onFulfilled, onRejected);
  }
}

/* ── Harness ──────────────────────────────────────────────────────────── */
function GoToPoB() {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate('/purchase-orders/po-b')}>
      go-to-po-b
    </button>
  );
}

function GoToPoA() {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate('/purchase-orders/po-a')}>
      go-to-po-a
    </button>
  );
}

function renderAtPoA() {
  return render(
    <MemoryRouter initialEntries={['/purchase-orders/po-a']}>
      <GoToPoB />
      <GoToPoA />
      <Routes>
        <Route path="/purchase-orders/:id" element={<PurchaseOrderDetail />} />
      </Routes>
    </MemoryRouter>,
  );
}

async function navigateToPoB() {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'go-to-po-b' }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function navigateToPoA() {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'go-to-po-a' }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/**
 * Release ONE parked query when several share a key, chosen by arrival order.
 * Two fetches for the SAME purchase order park under the same key, and the
 * ticket guard only matters when the OLDER of them answers LAST -- an ordering
 * `release` cannot express, because it drains every match oldest-first.
 */
async function fireNthPending(key: string, index: number) {
  await waitForPending(key);
  const matches = pending.filter((entry) => entry.key === key);
  const entry = matches[index];
  if (!entry) {
    throw new Error(`no parked "${key}" at index ${index} (parked: ${matches.length})`);
  }
  pending.splice(pending.indexOf(entry), 1);
  await act(async () => {
    entry.fire();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function loadPo(poId: string) {
  await release(`header:${poId}`);
  await release(`items:${poId}`);
  await release(`history:${poId}`);
}

/**
 * Every receive started in this test is in a state that cannot leak into the
 * next test: its handler has finished, whatever the outcome, or its RPC was
 * called and deliberately never answered (parked), so nothing runs after it.
 * A receive that started but has not even called the RPC yet is still doing
 * its pre-RPC work (the IndexedDB intent write) and is NOT safe.
 */
function receiveSettled() {
  return mocks.receive.records.every(
    (record) => record.settled || (record.called && !record.answered),
  );
}

/**
 * Wait for a receive whose RPC has been allowed to answer to actually finish.
 *
 * The RPC answering is not the end of the receive: the handler then resolves
 * the durable intent in IndexedDB, dynamically imports the PDF module,
 * refetches, and only then raises its toast. Locally that tail lands inside
 * the same act() that released the RPC; on a loaded CI runner it lands AFTER
 * the test has returned. The toast mock is shared by every test in this file,
 * so a straggling toast is then counted by the NEXT test -- and
 * `submitReceive` reads any toast as "the receive reached an outcome", stops
 * sampling before the RPC has fired, and returns undefined. That is the flake
 * seen on PR #605 (run 34199500247, attempt 1). Every test that lets a receive
 * answer must wait for the handler to settle before it ends; the afterEach
 * below enforces it. "Settled" is the critical-action wrapper returning, so
 * a receive that ends in a warning (completed elsewhere) or an error toast
 * settles just like a successful one.
 */
async function awaitReceiveSettled() {
  // Wait for THIS receive -- the newest one started -- not for "some receive
  // has settled", so a second receive in a test cannot ride on the first.
  const record = mocks.receive.records[mocks.receive.records.length - 1];
  if (!record) throw new Error('awaitReceiveSettled() called before any receive started');
  await waitFor(() => expect(record.settled).toBe(true), { timeout: 5000 });
}

/** Drive the receive modal end to end and return the RPC arguments, if any. */
async function submitReceive(quantity: string) {
  // Only THIS receive's own lifecycle record decides when sampling stops, and
  // only an RPC call made by THIS receive is returned: a toast or a call left
  // over from an earlier receive (a straggler from a previous test, or a first
  // receive in the same test) must not end the loop or be handed back here.
  const recordsBefore = mocks.receive.records.length;
  const rpcCallsBefore = mocks.rpc.mock.calls.length;
  fireEvent.click(screen.getByRole('button', { name: /receive items/i }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getAllByRole('spinbutton')[0], { target: { value: quantity } });
  fireEvent.click(within(dialog).getByRole('button', { name: /^review \(/i }));
  await act(async () => {
    fireEvent.click(await within(dialog).findByRole('button', { name: /confirm & receive/i }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  // The receive path writes a durable mutation intent to IndexedDB before it
  // calls the RPC, so the outcome is several async turns away from the click.
  // Settle until this receive's record shows the RPC was called or the handler
  // finished; sampling after a single tick reads "not yet" as "never", which
  // would let a broken guard look exactly like a working one. A receive the
  // page refuses before the intent write (route-stale lines, no quantity)
  // opens no record and has no tail, so the loop simply runs out.
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const record = mocks.receive.records[recordsBefore];
    if (record && (record.called || record.settled)) break;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  return mocks.rpc.mock.calls
    .slice(rpcCallsBefore)
    .find((call) => call[0] === 'receive_po_items_with_excess_notice');
}

describe('PurchaseOrderDetail route-currency race', () => {
  afterEach(() => {
    // Unmount first. Testing Library's own afterEach does this too, but a
    // hook that throws stops the later hooks, and a page left mounted turns
    // one clear failure into a cascade of "found multiple elements" in the
    // tests that follow.
    cleanup();
    // A receive whose RPC answered but whose tail is still running when the
    // test returns keeps writing -- toasts, refetches, parked queries -- into
    // whichever test runs next. Refuse to end a test in that state rather than
    // let the leak surface as a flake somewhere else in the file. A receive
    // whose RPC was called but never answered (parked for the whole test) is
    // fine: nothing runs after an answer that never comes.
    if (!receiveSettled()) {
      throw new Error(
        'A receive started in this test (its RPC answered, or it had not even called the '
          + 'RPC yet), but the test returned before the receive settled. Call '
          + 'awaitReceiveSettled() before the test ends (or leave the RPC parked and never '
          + 'answer it), or its tail lands in the next test and breaks submitReceive there.',
      );
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    pending.length = 0;
    mocks.receive.records.length = 0;
    window.localStorage.clear();
    window.sessionStorage.clear();
    // The receive path records a durable mutation intent in IndexedDB before it
    // will call the RPC, and fails CLOSED when that store is unavailable. jsdom
    // ships no IndexedDB, so without this every receive would be refused with
    // "Receiving could not be safely prepared" and the payload assertions below
    // would pass for the wrong reason. Same shim the rest of the suite uses.
    globalThis.indexedDB = new IDBFactory();
    posById = {
      'po-a': makePo('po-a', 'PO-A-1001', 'Vendor Alpha'),
      'po-b': makePo('po-b', 'PO-B-2002', 'Vendor Bravo'),
    };
    itemsByPo = {
      'po-a': [makeItem('item-a1', 'po-a', productA)],
      'po-b': [makeItem('item-b1', 'po-b', productB)],
    };
    historyByPo = { 'po-a': [], 'po-b': [] };
    profilesById = { 'user-a': { id: 'user-a', full_name: 'Receiver Alpha' } };
    // `assertRpcResult` is the REAL helper in this suite, so every RPC the page
    // or any child fires must answer with a shape it accepts. `RelatedNotes`
    // renders unconditionally and calls `get_notes_for_entity` on mount; a null
    // or non-array answer makes it throw inside an uncaught async effect, which
    // fails the run on the `Errors` line without failing any single test.
    mocks.rpc.mockImplementation((name: string) =>
      Promise.resolve(
        name === 'get_notes_for_entity'
          ? { data: [], error: null }
          : { data: { receiving_record_ids: ['rec-new'] }, error: null },
      ),
    );
    harness.impl = {
      from: (table: string) => new Query(table),
      rpc: (name: string, args: unknown) => {
        const result = mocks.rpc(name, args);
        // Every RPC passes through here, including one a test re-mocks to hold
        // open, so this is the one place that can see the receive ANSWER (as
        // opposed to being called). The afterEach guard keys off that.
        if (name === 'receive_po_items_with_excess_notice') {
          // The page never runs two receives at once, so the record that is
          // still open when the RPC is called is this receive's own.
          const record = currentReceive();
          if (!record) throw new Error('receive_po_items was called outside the receive handler');
          record.called = true;
          const markAnswered = () => {
            record.answered = true;
          };
          Promise.resolve(result).then(markAnswered, markAnswered);
        }
        return result;
      },
    };
  });

  it("drops PO A's line items when they resolve after the operator moved to PO B", async () => {
    renderAtPoA();

    await release('header:po-a');
    await release('history:po-a');
    expect(await isWaiting('items:po-a')).toBe(true);

    // Operator navigates to PO B — same component instance, no unmount.
    await navigateToPoB();
    await loadPo('po-b');
    await expectShowsPo('PO-B-2002');

    // PO A's stale line-item query now resolves LAST.
    await release('items:po-a');

    expectShowingNow('PO-B-2002');
    expectAbsent('PO-A-1001');
    expect(screen.getAllByText('Roundup PowerMax').length).toBeGreaterThan(0);
    expectAbsent('Atrazine 4L');

    // A receive submitted from this screen cannot carry PO A's item ids.
    const rpcCall = await submitReceive('4');
    expect(rpcCall).toBeDefined();
    expect(rpcCall![1].p_items).toEqual([
      expect.objectContaining({ po_item_id: 'item-b1', quantity: 4 }),
    ]);
    expect(JSON.stringify(rpcCall![1])).not.toContain('item-a1');
    await awaitReceiveSettled();
  });

  it("drops PO A's header when it resolves after PO B finished loading", async () => {
    renderAtPoA();

    await navigateToPoB();
    await loadPo('po-b');
    await expectShowsPo('PO-B-2002');

    await release('header:po-a');

    expectShowingNow('PO-B-2002');
    expectAbsent('PO-A-1001');
    expectAbsent('Vendor Alpha');
  });

  it("never renders PO B's header above PO A's line items while PO B is loading", async () => {
    renderAtPoA();
    await release('header:po-a');
    await release('items:po-a');
    await release('history:po-a');
    await expectShowsPo('PO-A-1001');
    expect(screen.getAllByText('Atrazine 4L').length).toBeGreaterThan(0);

    await navigateToPoB();

    // PO B's header arrives while its line items are still in flight. PO A's
    // lines must not appear under PO B's number for even one render.
    await release('header:po-b');
    expectAbsent('Atrazine 4L');

    await release('items:po-b');
    await release('history:po-b');
    await expectShowsPo('PO-B-2002');
    expect(screen.getAllByText('Roundup PowerMax').length).toBeGreaterThan(0);
  });

  it("drops PO A's receiving history when it resolves after PO B loaded", async () => {
    historyByPo['po-a'] = [historyRecordA];
    renderAtPoA();

    await release('header:po-a');
    await release('items:po-a');
    expect(await isWaiting('history:po-a')).toBe(true);

    await navigateToPoB();
    await loadPo('po-b');
    await expectShowsPo('PO-B-2002');

    await release('history:po-a');

    expectAbsent('LOT-A-ONLY');
    // Settled, not wedged on the history loading skeleton.
    expect(screen.getByText(/no items have been received yet/i)).toBeInTheDocument();
  });

  it("drops PO A's receiver-name lookup when it resolves after PO B loaded", async () => {
    // fetchReceivingHistory awaits TWICE: the receiving records, then the
    // receiver names. Guarding only the first await leaves the second one able
    // to publish PO A's history while PO B is on screen, so each await gets its
    // own test rather than trusting one to cover both.
    historyByPo['po-a'] = [{ ...historyRecordA, received_by: 'user-a' }];
    renderAtPoA();

    await release('header:po-a');
    await release('items:po-a');
    await release('history:po-a');
    expect(await isWaiting('receivers:user-a')).toBe(true);

    await navigateToPoB();
    await loadPo('po-b');
    await expectShowsPo('PO-B-2002');

    // PO A's receiver-name lookup now resolves LAST.
    await release('receivers:user-a');

    expectAbsent('LOT-A-ONLY');
    expectAbsent('Receiver Alpha');
    // Settled, not wedged on the history loading skeleton.
    expect(screen.getByText(/no items have been received yet/i)).toBeInTheDocument();
  });

  it('refuses a receive whose line items belong to a different purchase order', async () => {
    // The state the race used to produce, and that a refactor could reintroduce.
    itemsByPo['po-b'] = [makeItem('item-a1', 'po-a', productA)];
    renderAtPoA();
    await navigateToPoB();
    await loadPo('po-b');
    await expectShowsPo('PO-B-2002');

    const rpcCall = await submitReceive('4');

    expect(rpcCall).toBeUndefined();
    expect(mocks.toast).toHaveBeenCalledWith(
      'error',
      expect.stringMatching(/still loading.*refresh/i),
    );
  });

  it('leaves the page usable after a superseded fetch is dropped', async () => {
    renderAtPoA();
    await release('header:po-a');
    await release('history:po-a');

    await navigateToPoB();
    await loadPo('po-b');
    await release('items:po-a');

    // No wedged spinner: the real PO B content is interactive.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /receive items/i })).toBeEnabled();
    });
    expectShowingNow('PO-B-2002');
  });

  it('drops a superseded fetch for the SAME purchase order (A -> B -> A)', async () => {
    // The ticket's own job, and the one thing the route check cannot do: both
    // fetches below were started for PO A, so their route ids AGREE and only
    // call order separates them. Without this case the ticket half is carried
    // by the route half and could be deleted with every test still green.
    historyByPo['po-a'] = [historyRecordA];
    renderAtPoA();
    // PO A's first load is in flight. Leave it parked and walk away from it.
    expect(await isWaiting('header:po-a')).toBe(true);

    await navigateToPoB();
    await loadPo('po-b');
    await expectShowsPo('PO-B-2002');

    // PO A changed while the operator was on PO B, so the abandoned load and
    // the current one now disagree -- otherwise a stale overwrite of the same
    // record would be invisible and the test would prove nothing.
    posById['po-a'] = makePo('po-a', 'PO-A-1001', 'Vendor Alpha Revised');
    historyByPo['po-a'] = [{ ...historyRecordA, lot_number: 'LOT-A-REVISED' }];

    await navigateToPoA();

    // Two header:po-a and two history:po-a fetches are parked: [0] the
    // abandoned first load, carrying the pre-change values, and [1] the
    // current one. Answer the CURRENT one and finish its load...
    await fireNthPending('header:po-a', 1);
    await release('items:po-a');
    await fireNthPending('history:po-a', 1);
    await expectShowsPo('Vendor Alpha Revised');
    await expectShowsPo('LOT-A-REVISED');

    // ...then let the ABANDONED answers land last. Same PO, same route, older
    // calls -- the ticket is the only thing that can still tell them apart.
    await fireNthPending('header:po-a', 0);
    await fireNthPending('history:po-a', 0);

    expectShowingNow('Vendor Alpha Revised');
    expectAbsent('Vendor Alpha');
    expectShowingNow('LOT-A-REVISED');
    expectAbsent('LOT-A-ONLY');
  });

  it("drops a finished action's refetch when the operator navigated away mid-RPC", async () => {
    // Every action handler on this page -- receive, reverse, save, submit,
    // cancel -- calls fetchPO() after awaiting its RPC, from the closure of the
    // render it started on. A ticket alone cannot catch that: the stale closure
    // MINTS THE NEWEST TICKET for PO A, so an order-only guard certifies it as
    // current and paints A over B. Only comparing the id the fetch started for
    // against the live route catches it.
    // Give PO A a receiving record: the stale refetch reloads history too, and
    // an empty fixture would hide a stale install behind an empty list.
    historyByPo['po-a'] = [historyRecordA];
    renderAtPoA();
    await loadPo('po-a');
    await expectShowsPo('PO-A-1001');

    // Hold the receive RPC open so the operator can navigate while it is in
    // flight -- the whole point is that the handler resumes after the route
    // has already changed.
    let completeReceive: (() => void) | undefined;
    mocks.rpc.mockImplementation((name: string) => {
      if (name === 'get_notes_for_entity') return Promise.resolve({ data: [], error: null });
      if (name === 'receive_po_items_with_excess_notice') {
        return new Promise((resolve) => {
          completeReceive = () =>
            resolve({ data: { receiving_record_ids: ['rec-new'] }, error: null });
        });
      }
      return Promise.resolve({ data: { receiving_record_ids: ['rec-new'] }, error: null });
    });

    expect(await submitReceive('3')).toBeDefined();
    expect(completeReceive).toBeDefined();

    await navigateToPoB();
    await loadPo('po-b');
    await expectShowsPo('PO-B-2002');

    // PO A's receive lands now. Its success path refetches PO A.
    await act(async () => {
      completeReceive!();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await awaitReceiveSettled();
    // Neither stale refetch may even reach the network: both are refused at the
    // door, because a call that gets that far has already taken the ticket the
    // live PO B fetch needs (see the two wedge tests below).
    expect(await isWaiting('header:po-a')).toBe(false);
    expect(await isWaiting('history:po-a')).toBe(false);

    expectShowingNow('PO-B-2002');
    expectAbsent('PO-A-1001');
    expectAbsent('Vendor Alpha');
    expectAbsent('Atrazine 4L');
    expectAbsent('LOT-A-ONLY');
  });

  it("leaves PO B's receiving history settled when a stale action refetch resolves", async () => {
    // The guards above stop a stale refetch WRITING the wrong PO's data. They
    // do not, on their own, stop it raising the history skeleton: the stale
    // call took the newest ticket, so the post-await guard rejects it only
    // after `setHistoryLoading(true)` has already run -- and no later fetch is
    // coming to lower the flag, because the operator is settled on PO B. The
    // result is PO B's receiving card stuck on its skeleton until a reload.
    // This is the `VendorBillDetail` wedge the ticket design exists to avoid,
    // reintroduced through the action handlers' back door.
    renderAtPoA();
    await loadPo('po-a');
    await expectShowsPo('PO-A-1001');

    let completeReceive: (() => void) | undefined;
    mocks.rpc.mockImplementation((name: string) => {
      if (name === 'get_notes_for_entity') return Promise.resolve({ data: [], error: null });
      if (name === 'receive_po_items_with_excess_notice') {
        return new Promise((resolve) => {
          completeReceive = () =>
            resolve({ data: { receiving_record_ids: ['rec-new'] }, error: null });
        });
      }
      return Promise.resolve({ data: { receiving_record_ids: ['rec-new'] }, error: null });
    });

    expect(await submitReceive('3')).toBeDefined();
    expect(completeReceive).toBeDefined();

    await navigateToPoB();
    await loadPo('po-b');
    await expectShowsPo('PO-B-2002');
    // PO B has no receiving records, so its settled card reads this. If a stale
    // call raises the skeleton, this text is replaced by the pulse placeholder.
    expectShowingNow('No items have been received yet.');

    await act(async () => {
      completeReceive!();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await awaitReceiveSettled();

    // A refused call must not have started a history query -- parking one would
    // mean it got past the door with the flag already raised.
    expect(await isWaiting('history:po-a')).toBe(false);
    expectShowingNow('No items have been received yet.');
  });

  it('keeps PO B loadable when an action finishes while PO B is still in flight', async () => {
    // The wedge above, one level worse: on the WHOLE PAGE rather than one card,
    // and reached without either fetch writing a thing.
    //
    //   1. Route B raises `loading` and starts ticket N.
    //   2. PO A's action finishes and its stale closure starts ticket N+1.
    //   3. B's answer is refused -- superseded ticket.
    //   4. A's answer is refused -- stale route.
    //
    // Neither survivor reaches `setLoading(false)`, because each is rejected by
    // the half the other passes, so PO B sits on its skeleton until a reload.
    // The stale closure does not merely lose the race here: taking the ticket is
    // what DISQUALIFIES the live fetch. Refusing it at the door is what keeps
    // PO B's ticket B's.
    renderAtPoA();
    await loadPo('po-a');
    await expectShowsPo('PO-A-1001');

    let completeReceive: (() => void) | undefined;
    mocks.rpc.mockImplementation((name: string) => {
      if (name === 'get_notes_for_entity') return Promise.resolve({ data: [], error: null });
      if (name === 'receive_po_items_with_excess_notice') {
        return new Promise((resolve) => {
          completeReceive = () =>
            resolve({ data: { receiving_record_ids: ['rec-new'] }, error: null });
        });
      }
      return Promise.resolve({ data: { receiving_record_ids: ['rec-new'] }, error: null });
    });

    expect(await submitReceive('3')).toBeDefined();
    expect(completeReceive).toBeDefined();

    // Navigate but leave PO B's header PARKED -- unlike every other test here,
    // PO B must still be in flight when PO A's action lands, or the collision
    // this guards against cannot happen.
    await navigateToPoB();
    expect(await isWaiting('header:po-b')).toBe(true);

    await act(async () => {
      completeReceive!();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // PO A's whole receive tail has run to its toast before PO B's header is
    // allowed to answer, so the collision below is fully played out.
    await awaitReceiveSettled();

    // PO B's header answers now. If its ticket survived, the fetch continues to
    // the line items; if the stale closure stole it, this response is dropped
    // and no second query is ever issued.
    await release('header:po-b');
    expect(await isWaiting('items:po-b')).toBe(true);

    await release('items:po-b');
    await release('history:po-b');
    await expectShowsPo('PO-B-2002');
    expectAbsent('PO-A-1001');
  });

  /**
   * #3634: a receipt still finishing its post-save PDF step must not close a
   * Receive Items form the operator opened after it. The same form cannot be
   * dismissed mid-receipt (checked below), but a route change closes it, so
   * the operator can open a NEW form -- on another PO, or back on this one.
   */
  async function receiveWithParkedPdf() {
    const pdf = await import('../lib/receivingPdf');
    let finishPdf: (() => void) | undefined;
    vi.mocked(pdf.downloadReceivingPdf).mockImplementationOnce(
      () => new Promise<void>((resolve) => { finishPdf = resolve; }),
    );
    renderAtPoA();
    await loadPo('po-a');
    await expectShowsPo('PO-A-1001');
    expect(await submitReceive('3')).toBeDefined();
    await waitFor(() => expect(finishPdf).toBeDefined());

    // Every dismiss path of the in-flight form stays blocked (existing protection).
    const dialog = screen.getByRole('dialog');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBe(dialog);
    // The real backdrop (Modal's aria-hidden overlay) must not close it either.
    const backdrop = dialog.firstElementChild as HTMLElement;
    expect(backdrop).toHaveAttribute('aria-hidden', 'true');
    expect(backdrop).toHaveClass('bg-black/50');
    fireEvent.click(backdrop);
    expect(screen.getByRole('dialog')).toBe(dialog);
    for (const button of within(dialog).getAllByRole('button', { name: /cancel|close/i })) {
      expect(button).toBeDisabled();
    }
    return () => finishPdf!();
  }

  async function openFormAndType(quantity: string) {
    fireEvent.click(screen.getByRole('button', { name: /receive items/i }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getAllByRole('spinbutton')[0], { target: { value: quantity } });
    return dialog;
  }

  async function finishLateReceipt(finishPdf: () => void) {
    await act(async () => {
      finishPdf();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await awaitReceiveSettled();
  }

  it("keeps PO B's newly opened Receive Items form open when PO A's receipt finishes late", async () => {
    const finishPdf = await receiveWithParkedPdf();
    await navigateToPoB();
    await loadPo('po-b');
    await expectShowsPo('PO-B-2002');
    expect(screen.queryByRole('dialog')).toBeNull();

    const dialog = await openFormAndType('5');
    await finishLateReceipt(finishPdf);

    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(within(dialog).getAllByRole('spinbutton')[0]).toHaveValue(5);
    expect(within(dialog).getByText('Roundup PowerMax')).toBeInTheDocument();
    // Still usable afterwards: Cancel is enabled again and closes it.
    fireEvent.click(within(dialog).getByRole('button', { name: /^cancel$/i }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('keeps a form reopened on the SAME PO (A -> B -> A) open when the earlier receipt finishes late', async () => {
    const finishPdf = await receiveWithParkedPdf();
    await navigateToPoB();
    await loadPo('po-b');
    await navigateToPoA();
    await loadPo('po-a');
    await expectShowsPo('PO-A-1001');

    const dialog = await openFormAndType('2');
    await finishLateReceipt(finishPdf);
    // Let the late refetch it triggered answer too.
    if (await isWaiting('header:po-a')) await loadPo('po-a');

    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(within(dialog).getAllByRole('spinbutton')[0]).toHaveValue(2);
  });
});
