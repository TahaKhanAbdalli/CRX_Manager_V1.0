/**
 * QuoteBuilder.test.tsx — Tests for the quote builder page
 */
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { todayInBusinessTz } from '../lib/dateUtils';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Suspense, type ComponentProps } from 'react';
import { Link, MemoryRouter, Route, RouterProvider, Routes, createMemoryRouter, useParams } from 'react-router-dom';
import type AddCropProgramDialog from '../components/quotes/AddCropProgramDialog';
import { buildQuoteProgramSections, parseQuotePrograms, previewQuoteProgram } from '../lib/quoteProgramImport';

// ── Hoisted mocks ──────────────────────────────────────────────────────────

const {
  mockFrom,
  mockRpc,
  mockToast,
  mockNavigate,
  dirtyStates,
  mockGenerateQuotePdf,
  mockSendEmail,
  mockNotifyLargeOrder,
  mockTrackBusinessEvent,
  mockSendOrderConfirmedEmail,
  mockResetIdempotencyKey,
  quoteIdempotencyState,
  quoteIdempotencyHandles,
  sharedResetKeyFor,
} = vi.hoisted(() => {
  // Generations are PER SCOPE, mirroring the real hook's per-scope Map. A single
  // shared counter would let a reset on quote B change the key later handed back
  // for quote A, which the real hook never does — a test written against that
  // stub would be asserting a property of the mock, not of the page.
  const quoteIdempotencyState = {
    generations: new Map<string, number>(),
    generationFor(scope: string) { return this.generations.get(scope) ?? 0; },
    bump(scope: string) { this.generations.set(scope, this.generationFor(scope) + 1); },
    reset() { this.generations.clear(); },
  };
  // One handle per scope, created once — see the useIdempotencyKey mock below for
  // why identity stability is load-bearing rather than tidiness.
  const mockResetIdempotencyKey = vi.fn((scope: string = '') => { quoteIdempotencyState.bump(scope); });
  const sharedResetKeyFor = (scopeValue: string) => mockResetIdempotencyKey(scopeValue);
  const quoteIdempotencyHandles = new Map<string, {
    getKey: () => string;
    resetKey: () => void;
    resetKeyFor: (scopeValue: string) => void;
  }>();
  return {
    mockFrom: vi.fn(),
    mockRpc: vi.fn().mockImplementation(() => Promise.resolve({ data: null, error: null })),
    mockToast: vi.fn(),
    mockNavigate: vi.fn(),
    dirtyStates: [] as boolean[],
    mockGenerateQuotePdf: vi.fn(() => ({ output: () => new Blob(['quote']) })),
    mockSendEmail: vi.fn(),
    mockNotifyLargeOrder: vi.fn(),
    mockTrackBusinessEvent: vi.fn(),
    mockSendOrderConfirmedEmail: vi.fn(),
    mockResetIdempotencyKey,
    quoteIdempotencyState,
    quoteIdempotencyHandles,
    sharedResetKeyFor,
  };
});

/**
 * Build a Supabase-like chain mock using real Promises.
 * Every chained method returns `self`, and `.then()` resolves with `result`.
 */
function buildChain(
  result: { data: unknown; error: unknown },
  onSelect?: (columns: unknown) => void,
): Record<string, unknown> {
  const self: Record<string, unknown> = {};
  const method = (..._args: unknown[]) => self;
  const methods = ['insert', 'update', 'upsert', 'delete', 'eq', 'neq',
    'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'is', 'in', 'contains',
    'containedBy', 'range', 'filter', 'not', 'or', 'and', 'match',
    'order', 'limit', 'offset', 'single', 'maybeSingle', 'csv',
    'rollback', 'returns', 'textSearch', 'overlaps', 'abortSignal'];
  for (const m of methods) {
    self[m] = method;
  }
  self.select = (columns: unknown) => {
    onSelect?.(columns);
    return self;
  };
  // Like the server, a list answers with its exact row count.
  const promise = Promise.resolve({ count: Array.isArray(result.data) ? result.data.length : null, ...result });
  self.then = promise.then.bind(promise);
  self.catch = promise.catch.bind(promise);
  self.finally = promise.finally.bind(promise);
  return self;
}

function buildPendingChain(): Record<string, unknown> {
  const self: Record<string, unknown> = {};
  const method = (..._args: unknown[]) => self;
  const methods = ['select', 'insert', 'update', 'upsert', 'delete', 'eq', 'neq',
    'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'is', 'in', 'contains',
    'containedBy', 'range', 'filter', 'not', 'or', 'and', 'match',
    'order', 'limit', 'offset', 'single', 'maybeSingle', 'csv',
    'rollback', 'returns', 'textSearch', 'overlaps', 'abortSignal'];
  for (const m of methods) {
    self[m] = method;
  }
  const promise = new Promise(() => {});
  self.then = promise.then.bind(promise);
  self.catch = promise.catch.bind(promise);
  self.finally = promise.finally.bind(promise);
  return self;
}

function buildUpdateChain(
  readResult: { data: unknown; error: unknown },
  updateResult: { data: unknown; error: unknown },
): Record<string, unknown> {
  let updated = false;
  const self: Record<string, unknown> = {};
  const method = (..._args: unknown[]) => self;
  const methods = ['insert', 'upsert', 'delete', 'eq', 'neq',
    'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'is', 'in', 'contains',
    'containedBy', 'range', 'filter', 'not', 'or', 'and', 'match',
    'order', 'limit', 'offset', 'single', 'maybeSingle', 'csv',
    'rollback', 'returns', 'textSearch', 'overlaps', 'abortSignal'];
  for (const m of methods) self[m] = method;
  self.update = (..._args: unknown[]) => {
    updated = true;
    return self;
  };
  self.select = (..._args: unknown[]) => self;
  const resolve = () => Promise.resolve(updated ? updateResult : readResult);
  self.then = (...args: Parameters<Promise<unknown>['then']>) => resolve().then(...args);
  self.catch = (...args: Parameters<Promise<unknown>['catch']>) => resolve().catch(...args);
  self.finally = (...args: Parameters<Promise<unknown>['finally']>) => resolve().finally(...args);
  return self;
}

// Fixtures already carry cost; the admin cost read (get_admin_cost_fields) passes rows through.
vi.mock('../lib/costFields', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/costFields')>()),
  withAdminCost: async (_table: string, row: unknown) => row,
  withAdminCosts: async (_table: string, rows: readonly unknown[]) => [...rows],
  withAdminNestedCosts: async (_table: string, rows: readonly unknown[]) => [...rows],
}));

vi.mock('../lib/db', async () => {
  // Use the REAL sanitizeError. A hand-written stub shaped
  // `e instanceof Error ? e.message : …` re-implements the defect this PR fixes
  // and would stay green against a fully regressed screen; a stub that just
  // reads `.message` skips the redaction entirely, so schema-identifier leaks
  // could not be caught here either.
  const { sanitizeError } = await vi.importActual<typeof import('../lib/errorSanitizer')>(
    '../lib/errorSanitizer',
  );
  // Use the REAL assertRpcResult for the same reason. The stub `vi.fn((d) => d)` is a
  // passthrough that never throws, which DELETES the ambiguous-reply path — an empty
  // payload with no error — from every test in this file. That path is precisely what
  // the F1 ordering exists to handle, so under the stub a screen that retires its
  // idempotency key before checking the reply stays green. Import the real one so the
  // defect can be expressed here at all (aliased-reset sweep, 2026-09-05).
  const { assertRpcResult } = await vi.importActual<typeof import('../lib/db')>('../lib/db');
  const hasRpcCode = (error: { message?: string }, code: string) => (
    error.message === code
    || error.message?.startsWith(`${code}:`) === true
    || error.message?.startsWith(`${code} `) === true
  );
  // Quote history now comes from get_quote_versions (cost is admin-only, 20261019230000); the
  // fixtures still describe it as the quote_versions table, so serve the RPC from that table.
  const rpcWithQuoteVersions = (name: string, args?: unknown) => (name === 'get_quote_versions'
    ? Promise.resolve(mockFrom('quote_versions') as PromiseLike<{ data?: unknown; error?: unknown } | undefined>)
      .then((r) => ({ data: r?.data ?? [], error: r?.error ?? null }))
    : mockRpc(name, args));
  return {
    supabase: { from: mockFrom, rpc: rpcWithQuoteVersions },
    supabaseUntyped: { from: mockFrom, rpc: rpcWithQuoteVersions },
    checkMutationResult: vi.fn(),
    assertRpcResult,
    hasRpcCode,
    RpcErrorCodes: {
      AUTH_REQUIRED: 'AUTH_REQUIRED', ACTOR_MISMATCH: 'ACTOR_MISMATCH',
      INSUFFICIENT_ROLE: 'INSUFFICIENT_ROLE', BOOKING_QUANTITY_INVALID: 'BOOKING_QUANTITY_INVALID',
      BOOKING_PRODUCT_INVALID: 'BOOKING_PRODUCT_INVALID', BOOKING_OVERDRAWN: 'BOOKING_OVERDRAWN',
      BOOKING_CLOSED: 'BOOKING_CLOSED', EMPTY_DRAW: 'EMPTY_DRAW',
      BOOKED_PRICE_REQUIRED: 'BOOKED_PRICE_REQUIRED', COST_BASIS_REQUIRED: 'COST_BASIS_REQUIRED',
      DRAW_ALLOCATION_MISMATCH: 'DRAW_ALLOCATION_MISMATCH', QUOTE_STALE_WRITE: 'QUOTE_STALE_WRITE',
      CUSTOMER_STALE_WRITE: 'CUSTOMER_STALE_WRITE', COMMISSION_SPLIT_CONFLICT: 'COMMISSION_SPLIT_CONFLICT',
      IDEMPOTENCY_PAYLOAD_CONFLICT: 'IDEMPOTENCY_PAYLOAD_CONFLICT',
      QUOTE_VERSION_LEGACY_UNTRUSTED: 'QUOTE_VERSION_LEGACY_UNTRUSTED',
      JOB_QUOTE_UNIT_MISMATCH: 'JOB_QUOTE_UNIT_MISMATCH',
      QUOTE_RESEND_REQUIRED: 'QUOTE_RESEND_REQUIRED', ROLLOVER_ALREADY_ROLLED: 'ROLLOVER_ALREADY_ROLLED',
      BOOKING_FULLY_DRAWN: 'BOOKING_FULLY_DRAWN', QUOTE_ALL_PRODUCTS_TURNED_OFF: 'QUOTE_ALL_PRODUCTS_TURNED_OFF',
      ROLLOVER_PRODUCT_TURNED_OFF: 'ROLLOVER_PRODUCT_TURNED_OFF',
      QUOTE_FIRST_SEND_NOT_READY: 'QUOTE_FIRST_SEND_NOT_READY', ROLLOVER_SOURCE_CHANGED: 'ROLLOVER_SOURCE_CHANGED',
      ROLLOVER_FIRM_NEEDS_DATE: 'ROLLOVER_FIRM_NEEDS_DATE', ROLLOVER_SOURCE_NOT_SENT: 'ROLLOVER_SOURCE_NOT_SENT',
    },
    rpcCodeDetail: (error: { message?: string }, code: string) => (
      hasRpcCode(error, code) ? (error.message ?? '').slice(code.length + 1).trim() : null
    ),
    rpcAuthErrorMessage: (error: { message?: string }) => (
      hasRpcCode(error, 'AUTH_REQUIRED') || hasRpcCode(error, 'ACTOR_MISMATCH')
        ? 'Your sign-in could not be verified. Refresh the page and try again.'
        : null
    ),
    sanitizeError,
  };
});

// The signed-in role; a test may change it to re-run the reference load (a role change does).
const authState = vi.hoisted(() => ({ role: 'admin', denied: [] as string[] }));

// The credit line (To-Do 1.8) has its own tests; its RPC would consume these tests' save_quote answers.
// The saved tier re-read (KI-105) answers Tier 1, like the fixtures' customers; a test overrides it.
const mockReadAssignedTier = vi.hoisted(() => vi.fn(async (_customerId: string) => 1));
vi.mock('../components/quotes/QuoteCustomerChecks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../components/quotes/QuoteCustomerChecks')>()),
  QuoteCreditStatus: () => null,
}));
vi.mock('../lib/customerTier', () => ({ readAssignedTier: mockReadAssignedTier }));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ profile: { id: 'user-1', role: authState.role, denied_pages: authState.denied, full_name: 'Test Admin' }, role: authState.role, deniedPages: authState.denied }),
}));

vi.mock('../components/ui/Toast', () => ({
  useToast: () => ({ toast: mockToast }),
}));

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return { ...actual, useNavigate: () => mockNavigate };
});

vi.mock('../hooks/useIdempotencyKey', () => ({
  // The mock MUST honour intentScope. A scope-blind stub returns one key for every
  // quote, so a regression test for "quote B must not inherit A's unresolved key"
  // would pass against a completely unscoped hook — it would prove a property of
  // the mock rather than of the page. The real hook keys a Map by
  // [operation, userId, intentScope]; this mirrors the scope half of that.
  // The returned functions MUST be identity-stable per scope, as the real hook's
  // useCallback ones are. A fresh object literal per render looks harmless and is
  // not: `fetchQuote` takes `resetSaveQuoteIdempotencyKey` as a dependency, so an
  // unstable identity re-creates it every render, re-runs the load effect, and the
  // page loads forever — every test then sees only the skeleton. That is a defect
  // in the mock, not in the page, and it is exactly the shape a mock must not
  // introduce: it made a correct component look broken (#618 + #603 merge).
  useIdempotencyKey: (_operation: string, _userId: string, intentScope = '') => {
    const cached = quoteIdempotencyHandles.get(intentScope);
    if (cached) return cached;
    const handle = {
      getKey: () => `test-idem-key-${intentScope}-${quoteIdempotencyState.generationFor(intentScope)}`,
      resetKey: () => mockResetIdempotencyKey(intentScope),
      // One key per named scope until that scope is retired, as the real hook does.
      getKeyFor: (scopeValue: string) =>
        `test-idem-key-${scopeValue}-${quoteIdempotencyState.generationFor(scopeValue)}`,
      // Retires a NAMED scope rather than the rendered one, as the real hook does.
      // Without this the page could not retire the key of a quote it has left.
      //
      // Shared across every scope, because the real hook memoizes `resetKeyFor` on
      // [operation, userId] alone — it does NOT move when the scope changes. A
      // per-scope copy here would be stable within a scope and unstable across one,
      // which is precisely the identity change `fetchQuote` must not see.
      resetKeyFor: sharedResetKeyFor,
    };
    quoteIdempotencyHandles.set(intentScope, handle);
    return handle;
  },
}));

vi.mock('../hooks/useUnsavedChanges', () => ({
  useUnsavedChanges: (dirty: boolean) => {
    dirtyStates.push(dirty);
    return ({
    setDirty: vi.fn(),
    confirmNavigation: vi.fn(() => true),
    showModal: false,
    handleConfirm: vi.fn(),
    handleCancel: vi.fn(),
    });
  },
}));

const { mockSentryCaptureMessage, mockSentryCaptureException } = vi.hoisted(() => ({
  mockSentryCaptureMessage: vi.fn(),
  mockSentryCaptureException: vi.fn(),
}));
vi.mock('../lib/sentry', () => ({
  Sentry: { captureMessage: mockSentryCaptureMessage, captureException: mockSentryCaptureException },
}));

vi.mock('../lib/productParents', () => {
  const empty = { parents: [], byProduct: new Map(), index: new Map() };
  return { useProductParents: () => empty, searchProductParents: async () => [] };
});
vi.mock('../lib/activityLogger', () => ({ logActivity: vi.fn() }));
vi.mock('../lib/notificationTriggers', () => ({ notifyLargeOrder: mockNotifyLargeOrder, notifyCreditLimitExceeded: vi.fn() }));
vi.mock('../lib/metrics', () => ({ trackBusinessEvent: mockTrackBusinessEvent }));
vi.mock('../lib/orderConfirmedEmail', () => ({ sendOrderConfirmedEmail: mockSendOrderConfirmedEmail }));
vi.mock('../lib/dateUtils', () => ({
  localDatePlusDays: vi.fn(() => '2026-04-15'),
  localToday: vi.fn(() => '2026-03-16'),
  todayInBusinessTz: vi.fn(() => '2026-03-16'),
  parseLocalDate: (dateStr: string) => {
    const [year, month, day] = dateStr.split('-').map(Number);
    return new Date(year, month - 1, day);
  },
}));
vi.mock('../components/quotes/PdfPagePreview', () => ({
  default: ({ blob }: { blob: Blob & { tag?: string } }) => <div data-testid="pdf-preview" data-tag={blob.tag} />,
}));
vi.mock('../lib/quotePdf', () => ({ downloadQuotePdf: vi.fn(), generateQuotePdf: mockGenerateQuotePdf }));
vi.mock('../lib/emailService', () => ({ sendEmail: mockSendEmail, pdfToBase64: vi.fn(), buildEmailHtml: vi.fn(() => '<p>test</p>') }));
vi.mock('../lib/rupCompliance', () => ({
  checkRUPCompliance: vi.fn().mockResolvedValue({ compliant: true, warnings: [], rupProductNames: [] }),
}));
// A stand-in with the real editor's percentage boxes (same labels), so a test can read and type the split.
vi.mock('../components/ui/CommissionSplitEditor', () => ({
  default: ({ value, onChange, disabled }: { value: { splits: Array<{ recipient: string; percentage: number }> }; onChange: (v: unknown) => void; disabled?: boolean }) => (
    <div data-testid="commission-split-editor">CommissionSplitEditor
      {value.splits.map((split, i) => (
        <input key={i} type="number" aria-label={`Commission percentage for split ${i + 1}`} data-recipient={split.recipient} value={split.percentage} disabled={disabled}
          onChange={(e) => onChange({ splits: value.splits.map((s, j) => (j === i ? { ...s, percentage: Number(e.target.value) } : s)) })} />
      ))}
    </div>
  ),
}));
vi.mock('../components/ui/UnsavedChangesModal', () => ({ default: () => null }));
// Has its own tests (LastChargedPrices.test.tsx); here a marker stands in, so its load and Retry stay
// out of these tests while who sees it is still checked.
const mockUseLastCharged = vi.hoisted(() => vi.fn());
vi.mock('../components/quotes/LastChargedPrices', () => ({ LastChargedPricesCard: () => <div data-testid="last-charged-card" /> }));
vi.mock('../hooks/useLastChargedPrices', () => ({
  // A test may return loaded data from mockUseLastCharged; otherwise it stays loading.
  useLastChargedPrices: (...args: unknown[]) => mockUseLastCharged(...args)
    ?? { products: [], state: { status: 'loading' }, retry: () => {} },
}));

// Capture an opening's callback so the page guard can be tested even when the dialog is disabled or gone.
const observeProgramDialog = vi.hoisted(() => vi.fn<(props: ComponentProps<typeof AddCropProgramDialog>) => void>());
vi.mock('../components/quotes/AddCropProgramDialog', async (importOriginal) => {
  const { default: Dialog } = await importOriginal<{ default: typeof AddCropProgramDialog }>();
  return { default: (props: ComponentProps<typeof Dialog>) => {
    if (props.open) observeProgramDialog(props);
    return <Dialog {...props} />;
  } };
});

import { preferredQuoteNotes } from '../lib/quoteNotes';
import QuoteBuilder from './QuoteBuilder';
import { downloadQuotePdf } from '../lib/quotePdf';
import { PRODUCT_COLUMNS, QUOTE_ITEM_COLUMNS } from '../lib/costFields';
// The REAL provider, not a stand-in. The hazard these tests cover is a property
// of the real one: it is mounted above the route, so its approval dialog — and
// the retry parked behind it — survive a navigation between quotes.
import { BelowCostApprovalProvider } from '../contexts/BelowCostApprovalContext';

function renderQuoteBuilder(id?: string) {
  const path = id ? `/quotes/${id}/edit` : '/quotes/new';
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/quotes/new" element={<QuoteBuilder />} />
        <Route path="/quotes/:id/edit" element={<QuoteBuilder />} />
      </Routes>
    </MemoryRouter>,
  );
}

// Save is enabled only while the quote has unsaved changes (repeated clicks on an unchanged
// quote sent duplicate saves), so a test that saves makes one real edit first. It types into
// the bottom note, which no test here asserts.
async function makeAnEdit(text = 'Edited before saving') {
  fireEvent.change(await screen.findByLabelText('Note at the bottom of the quote'), { target: { value: text } });
}

/**
 * Jump from one quote to another WITHOUT unmounting QuoteBuilder — the same reused
 * instance production gets, because no `<x>/:id` route in src/App.tsx carries a
 * `key` prop. A `<Link>` is used rather than `useNavigate`, which this file mocks.
 */
function renderQuoteBuilderWithQuoteSwitch(fromId: string, toId: string) {
  return render(
    <MemoryRouter initialEntries={[`/quotes/${fromId}/edit`]}>
      <Link to={`/quotes/${toId}/edit`}>Jump to quote B</Link>
      <Routes>
        <Route path="/quotes/:id/edit" element={<QuoteBuilder />} />
      </Routes>
    </MemoryRouter>,
  );
}

// A RECENT timestamp, not a literal. These fixtures once hardcoded
// a fixed created_at of 2026‑07‑25T00:00:00Z — a time bomb: useStaleQuoteCheck computes
// floor((Date.now() − created_at) / day) > 30, so on 2026-08-25T00:00:00Z (exactly
// created + 31 days) every conversion-path test silently detoured into the
// stale-quote guard and CI went permanently red on EVERY branch at midnight UTC.
// Five days old keeps the fixtures far from the staleness threshold forever, and a
// midnight-anchored ISO string keeps the rendered date deterministic within a run.
const RECENT_QUOTE_CREATED_AT = `${new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10)}T00:00:00.000Z`;

// The quote header read embeds its customer (customer:customers(*)); the page takes the customer's
// name and contact details from it, and refuses to save a quote whose customer did not load.
const QUOTE_FIXTURE_CUSTOMER = { id: 'customer-1', farm_name: 'Farm', email: 'grower@example.com', assigned_tier: 1, is_active: true };

function makeQuoteFixture(status: 'draft' | 'sent' | 'revised' | 'accepted' = 'draft', rowVersion?: number) {
  const quote = {
    id: `quote-${status}-${rowVersion ?? 'legacy'}`,
    quote_number: 'Q-version-test',
    customer_id: 'customer-1',
    customer: QUOTE_FIXTURE_CUSTOMER,
    created_by: 'user-1',
    tier: 1,
    valid_days: 30,
    header_notes: 'Version test header',
    footer_notes: '',
    status,
    is_planned: false,
    commission_split: { splits: [] },
    created_at: RECENT_QUOTE_CREATED_AT,
    // The expiry a send stores; the emailed PDF shows it (20261027040000).
    expires_at: '2026-11-25',
    ...(rowVersion === undefined ? {} : { row_version: rowVersion }),
  };
  const product = {
    id: 'product-1',
    product_name: 'Product',
    is_active: true,
    current_cost: 6,
    tier1_price: 10,
    unit_size: 'gal',
    inventory_unit: 'gal',
  };
  const section = {
    id: 'section-1',
    quote_id: quote.id,
    section_name: 'Products',
    // A level, so Send and Revise skip the Just-quoting reminder unless a test asks for it.
    confidence: 'maybe',
    sort_order: 0,
    section_notes: null,
    section_header_notes: null,
    needed_by_date: null,
    field_id: null,
  };
  const item = {
    id: 'item-1',
    quote_id: quote.id,
    section_id: section.id,
    product_id: product.id,
    sort_order: 0,
    product,
    calc_mode: 'units_direct',
    total_units_needed: 2,
    price_per_unit: 10,
    price_override: null,
    current_cost: 6,
    suggested_rate: null,
    actual_rate: null,
    rate_unit: null,
    oz_per_acre: null,
    price_per_acre: null,
    acres: null,
    unit_size: 'gal',
    profit: 8,
    total_price: 20,
    net_margin: 40,
    notes: null,
    price_unit: null,
  };
  return { quote, product, section, item };
}

function configureDrawDownFixture(
  drawError: { message: string; details?: string; code?: string },
  { failRecoveryLoad = false }: { failRecoveryLoad?: boolean } = {},
) {
  const fixture = makeQuoteFixture('sent', 7);
  let quoteItemReads = 0;
  mockFrom.mockImplementation((table: string) => {
    if (table === 'quote_items') quoteItemReads += 1;
    if (table === 'quote_items' && failRecoveryLoad && quoteItemReads >= 3) {
      return buildChain({ data: null, error: { message: 'booking balance unavailable' } });
    }
    const data = table === 'quotes'
      ? fixture.quote
      : table === 'quote_sections'
        ? [fixture.section]
        : table === 'quote_items'
          ? [fixture.item]
          : table === 'customers'
            ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
            : table === 'products'
              ? [fixture.product]
              : [];
    return buildChain({ data, error: null });
  });
  mockRpc.mockImplementation((name: string) => Promise.resolve(
    name === 'draw_down_quote'
      ? { data: null, error: drawError }
      : { data: null, error: null },
  ));
  return { ...fixture, quoteItemReads: () => quoteItemReads };
}

async function submitOneUnitDraw(quoteId: string) {
  renderQuoteBuilder(quoteId);
  const createOrderButton = await screen.findByRole('button', { name: 'Draw from booking' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await waitFor(() => expect(dirtyStates[dirtyStates.length - 1]).toBe(false));
  fireEvent.click(createOrderButton);
  fireEvent.click(await screen.findByRole('menuitem', { name: /Choose amounts/ }));
  expect(mockToast).not.toHaveBeenCalledWith('warning', 'Save the quote before drawing down the booking');
  const dialog = await screen.findByRole('dialog', { name: 'Draw from booking' });
  const quantity = await within(dialog).findByRole('spinbutton', { name: 'Quantity to draw for Product' });
  fireEvent.change(quantity, { target: { value: '1' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Create order' }));
}

// The by-id read of a saved quote's section fields, held open until the test releases it.
function holdFieldReadById() {
  let release!: (result: { data: unknown; error: unknown }) => void;
  const read = new Promise<{ data: unknown; error: unknown }>((resolve) => { release = resolve; });
  let readsById = 0;
  const fieldsChain = () => {
    let byId = false;
    const self: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'neq', 'or', 'not', 'order', 'limit', 'range', 'ilike', 'is']) self[m] = () => self;
    self.in = () => { byId = true; readsById += 1; return self; };
    const settle = () => (byId ? read : Promise.resolve({ data: [], error: null }));
    self.then = (...args: Parameters<Promise<unknown>['then']>) => settle().then(...args);
    self.catch = (...args: Parameters<Promise<unknown>['catch']>) => settle().catch(...args);
    self.finally = (...args: Parameters<Promise<unknown>['finally']>) => settle().finally(...args);
    return self;
  };
  return { fieldsChain, release, read, readsById: () => readsById };
}

const FAR_FIELD_FARM = { id: 'customer-3', farm_name: 'Far Field Farm', assigned_tier: 3, is_active: true };
const HOME_QUARTER_OF_CUSTOMER_1 = { id: 'field-1', field_name: 'Home Quarter', customer_id: 'customer-1', total_acres: 80, measured_acres: null, override_acres: null };

// Picks Far Field Farm while the saved field is loading, then lets the field (the original
// customer's) arrive: the only path that clears a saved section field on open.
async function pickCustomerThenReleaseField(held: ReturnType<typeof holdFieldReadById>, afterPick?: () => void) {
  await waitFor(() => expect(held.readsById()).toBeGreaterThan(0));
  const customerBox = screen.getByRole('combobox', { name: 'Customer' });
  fireEvent.change(customerBox, { target: { value: 'Far' } });
  fireEvent.click(await screen.findByRole('option', { name: /Far Field Farm/ }));
  expect(customerBox).toHaveValue('Far Field Farm');
  afterPick?.();
  await act(async () => {
    held.release({ data: [HOME_QUARTER_OF_CUSTOMER_1], error: null });
    await held.read;
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}


/** save_quote's item_ids for a one-line save: the sent line's client key -> the stored line id. */
const lineIds = (args: unknown, id: string) => Object.fromEntries(((args as { p_sections?: Array<{ items: Array<{ client_key: string }> }> })
  ?.p_sections ?? []).flatMap((sec) => sec.items).map((item) => [item.client_key, id]));

describe('QuoteBuilder', () => {
  const NOTES_PLACEHOLDER = 'Notes visible at the top of the quote...';
  const openMoreMenu = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
    return within(screen.getByRole('menu')).getAllByRole('menuitem').map((el) => el.textContent);
  };

  it('loads every line when the server answers one page at a time (Sol HIGH: a save would delete the lines left out)', async () => {
    const fixture = makeQuoteFixture('draft', 7);
    const lines = ['line-a', 'line-b', 'line-c'].map((id, i) => ({ ...fixture.item, id, sort_order: i }));
    mockFrom.mockImplementation((table: string) => {
      if (table !== 'quote_items') {
        return buildChain({ data: table === 'quotes' ? fixture.quote : table === 'quote_sections' ? [fixture.section]
          : table === 'products' ? [fixture.product] : [], error: null });
      }
      // The server's row cap, at 2 instead of 1,000.
      let range = [0, 1];
      const self: Record<string, unknown> = {};
      for (const name of ['select', 'eq', 'order', 'in']) self[name] = () => self;
      self.range = (from: number, to: number) => { range = [from, Math.min(to, from + 1)]; return self; };
      self.then = (done: (r: unknown) => unknown, failed?: (e: unknown) => unknown) =>
        Promise.resolve({ data: lines.slice(range[0], range[1] + 1), error: null, count: lines.length }).then(done, failed);
      return self;
    });
    renderQuoteBuilder(fixture.quote.id);
    await waitFor(() => expect(screen.getAllByRole('spinbutton', { name: 'Quantity' })).toHaveLength(3));
  });

  it.each([
    { role: 'sales_rep', creator: 'other-user', locked: true },
    { role: 'sales_rep', creator: null, locked: true },
    { role: 'sales_rep', creator: 'user-1', locked: false },
    { role: 'admin', creator: 'other-user', locked: false },
  ])('keeps draft edits creator/admin-only: $role, creator $creator', async ({ role, creator, locked }) => {
    authState.role = role;
    const fixture = makeQuoteFixture('draft', 7);
    const quote = { ...fixture.quote, created_by: creator, salesman_id: 'user-1' };
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? quote
      : table === 'quote_sections' ? [fixture.section] : table === 'quote_items' ? [fixture.item]
        : table === 'products' ? [fixture.product] : [], error: null }));
    renderQuoteBuilder(quote.id);
    const notes = await screen.findByPlaceholderText(NOTES_PLACEHOLDER);
    for (const control of [notes, screen.getByRole('combobox', { name: 'Customer' }),
      screen.getByRole('spinbutton', { name: 'Quantity' }), screen.getByPlaceholderText('Section name')]) {
      if (locked) expect(control).toBeDisabled(); else expect(control).toBeEnabled();
    }
    if (locked) {
      expect(screen.getByText(/Only this draft’s creator or an admin can edit it/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Save draft/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Add product' })).not.toBeInTheDocument();
      expect(screen.queryByText('Add a section')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Add a crop program' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Preview & send' })).not.toBeInTheDocument();
    } else {
      expect(screen.queryByText(/Only this draft’s creator/)).not.toBeInTheDocument();
      expect(screen.getAllByRole('button', { name: /Save draft/ }).length).toBeGreaterThan(0);
      expect(screen.getByRole('button', { name: 'Add a crop program' })).toBeEnabled();
      expect(screen.getAllByRole('button', { name: 'Preview & send' }).length).toBeGreaterThan(0);
    }
    const menu = await openMoreMenu();
    expect(menu.includes('Book and draw all')).toBe(!locked);
    expect(menu.includes('Cancel quote')).toBe(!locked);
    expect(menu).toContain('Download PDF');
    expect(mockRpc.mock.calls.some(([name]) => name === 'save_quote')).toBe(false);
  });

  // #3866: the booking's saved rep (salesman_id) schedules even when someone else created the draft, without saving it,
  // and even without the Job Schedule page (Mason 2026-12-14), staying on the booking instead of opening the job.
  it.each(['allowed', 'denied', 'mixed units'])('the booking rep schedules on a draft someone else created, separate from editing (%s)', async (scenario) => {
    if (scenario === 'denied') authState.denied = ['jobs'];
    authState.role = 'sales_rep';
    const fixture = makeQuoteFixture('draft', 7);
    const quote = { ...fixture.quote, created_by: 'other-user', salesman_id: 'user-1', is_planned: true };
    const section = { ...fixture.section, field_id: 'field-1' };
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? quote
      : table === 'quote_sections' ? [section] : table === 'quote_items' ? [fixture.item]
        : table === 'products' ? [fixture.product] : table === 'fields' ? [HOME_QUARTER_OF_CUSTOMER_1] : [], error: null }));
    mockRpc.mockImplementation((name: string) => Promise.resolve({
      data: name === 'create_job_from_quote_section' ? { job_id: 'job-1881' } : null,
      error: name === 'create_job_from_quote_section' && scenario === 'mixed units' ? { message: 'JOB_QUOTE_UNIT_MISMATCH' } : null,
    }));
    renderQuoteBuilder(quote.id);
    expect(await screen.findByText(/Only this draft’s creator or an admin can edit it/)).toBeInTheDocument();
    const schedule = await screen.findByRole('button', { name: 'Schedule job' });
    expect(schedule).toBeEnabled();
    fireEvent.click(schedule);
    fireEvent.click(await screen.findByRole('button', { name: 'Schedule anyway' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('create_job_from_quote_section', expect.objectContaining({
      p_quote_id: quote.id, p_section_id: section.id, p_performed_by: 'user-1',
    })));
    expect(mockRpc.mock.calls.some(([name]) => name === 'save_quote')).toBe(false);
    if (scenario === 'mixed units') {
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringMatching(/Price unit.*stock unit/)));
      expect(mockNavigate).not.toHaveBeenCalledWith('/jobs/job-1881');
      expect(schedule).toBeEnabled();
      return;
    }
    if (scenario === 'denied') {
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', expect.stringMatching(/^Job .*scheduled from/)));
      expect(mockNavigate).not.toHaveBeenCalledWith('/jobs/job-1881');
      return;
    }
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/jobs/job-1881'));
  });

  it.each([true, false])('refuses to schedule a section with a rate but no acres anywhere, which plans a job on 0 acres (all blank: %s; Sol HIGH)', async (allBlank) => {
    const fixture = makeQuoteFixture('draft', 7);
    const quote = { ...fixture.quote, is_planned: true };
    const section = { ...fixture.section, field_id: 'field-1' };
    const item = { ...fixture.item, calc_mode: 'units_direct', total_units_needed: 10, actual_rate: 1, rate_unit: 'gal', acres: null };
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? quote
      : table === 'quote_sections' ? [section] : table === 'quote_items' ? (allBlank ? [item] : [item, { ...item, id: 'line-with-acres', sort_order: 2, acres: 40 }])
        : table === 'products' ? [fixture.product] : table === 'fields' ? [HOME_QUARTER_OF_CUSTOMER_1] : [], error: null }));
    renderQuoteBuilder(quote.id);
    fireEvent.click(await screen.findByRole('button', { name: 'Schedule job' }));
    const anyway = screen.queryByRole('button', { name: 'Schedule anyway' });
    if (anyway) fireEvent.click(anyway);
    const asked = () => mockRpc.mock.calls.some(([name]) => name === 'create_job_from_quote_section');
    if (allBlank) await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringMatching(/has a rate but no acres.*before scheduling a job/)));
    else await waitFor(() => expect(asked()).toBe(true));
    expect(asked()).toBe(!allBlank);
  });

  // Sol round 6 HIGH: 100 gal typed to buy, then the rate corrected to 0.4 gal on 100 acres. The job takes all 100 gal.
  it.each([
    ['draft', 100, true], ['sent', 100, true], ['sent', 40, false],
  ] as const)('asks before a job takes a typed quantity that differs from rate × acres (%s, %s gal)', async (status, typed, asks) => {
    const fixture = makeQuoteFixture(status, 7);
    const quote = { ...fixture.quote, is_planned: true };
    const section = { ...fixture.section, field_id: 'field-1' };
    const item = { ...fixture.item, calc_mode: 'units_direct', total_units_needed: typed, actual_rate: 0.4, rate_unit: 'gal', acres: 100 };
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? quote
      : table === 'quote_sections' ? [section] : table === 'quote_items' ? [item]
        : table === 'products' ? [fixture.product] : table === 'fields' ? [HOME_QUARTER_OF_CUSTOMER_1]
          : table === 'unit_conversions' ? [{ id: 'c-gal', unit: 'gal', factor_oz: 128, unit_type: 'liquid', notes: null }] : [], error: null }));
    renderQuoteBuilder(quote.id);
    const schedule = await screen.findByRole('button', { name: 'Schedule job' });
    const asked = () => mockRpc.mock.calls.some(([name]) => name === 'create_job_from_quote_section');
    fireEvent.click(schedule);
    if (!asks) {
      await waitFor(() => expect(asked()).toBe(true));
      expect(screen.queryByRole('button', { name: 'Schedule anyway' })).not.toBeInTheDocument();
      return;
    }
    // One dialog, with the draft warning in it when the booking is a draft.
    expect(await screen.findByText(/"Product" has 100 gal entered by hand; rate × acres needs 40 gal\./)).toBeInTheDocument();
    expect(screen.queryByText(/hasn't been sent to the customer yet/) !== null).toBe(status === 'draft');
    expect(asked()).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Schedule anyway' })).not.toBeInTheDocument());
    expect(asked()).toBe(false);
    fireEvent.click(schedule);
    fireEvent.click(await screen.findByRole('button', { name: 'Schedule anyway' }));
    await waitFor(() => expect(asked()).toBe(true));
    expect(screen.queryByRole('button', { name: 'Schedule anyway' })).not.toBeInTheDocument();
  });

  // Mason's QA, 2026-12-16: 0.09 typed one key at a time saved $9, and 1.9999 saved 29 gal, because the box was
  // rewritten between keys. The keys land on what the box shows, as in a browser; Chrome reports "5." as 5.
  describe('numbers typed one key at a time', () => {
    const typeKeys = (box: HTMLInputElement, text: string) => {
      fireEvent.focus(box);
      let shown = '';
      for (const key of text) {
        shown += key;
        const reported = shown.replace(/\.$/, '');
        fireEvent.change(box, { target: { value: reported } });
        if (box.value !== reported) shown = box.value;
      }
      return shown;
    };
    const box = (name: string) => screen.getByRole<HTMLInputElement>('spinbutton', { name });
    const open = async (over: Record<string, unknown> = {}) => {
      const fixture = makeQuoteFixture('draft', 7);
      const item = { ...fixture.item, calc_mode: 'rate_acres', total_units_needed: 3, actual_rate: 0.3, rate_unit: 'gal', acres: 10, ...over };
      mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? fixture.quote
        : table === 'quote_sections' ? [fixture.section] : table === 'quote_items' ? [item]
          : table === 'products' ? [fixture.product]
            : table === 'unit_conversions' ? [{ id: 'c-gal', unit: 'gal', factor_oz: 128, unit_type: 'liquid', notes: null }] : [], error: null }));
      renderQuoteBuilder(fixture.quote.id);
      await screen.findByRole('spinbutton', { name: 'Quantity' });
      return fixture;
    };
    const savedLine = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
      const yes = await screen.findByRole('button', { name: "Yes, they're right" }, { timeout: 300 }).catch(() => null);
      if (yes) fireEvent.click(yes);
      await waitFor(() => expect(mockRpc.mock.calls.some(([name]) => name === 'save_quote')).toBe(true));
      const call = mockRpc.mock.calls.find(([name]) => name === 'save_quote') as unknown as [string, { p_sections: { items: Record<string, unknown>[] }[] }];
      return call[1].p_sections[0].items[0];
    };

    it.each(['0.01', '0.05', '0.09', '0.10', '0.75', '20.25'])('price %s', async (text) => {
      await open();
      expect(typeKeys(box('Price per unit'), text)).toBe(text);
      // Saved while the box still has focus.
      expect((await savedLine()).price_per_unit).toBe(Number(text));
      fireEvent.blur(box('Price per unit'));
      expect(Number(box('Price per unit').value)).toBe(Number(text));
    });

    it.each([
      ['1.9999', 2], ['9.9999', 10], ['12.3456', 12.35], ['2.05', 2.05], ['50', 50],
    ])('quantity %s settles once to %s, with typed, confirmed and blank acres', async (text, units) => {
      for (const over of [{ acres: 10 }, { acres: 10, acres_prefill: 'from_qty', acres_confirmed: true }, { acres: null }]) {
        await open(over);
        expect(typeKeys(box('Quantity'), text)).toBe(text);
        expect(box('Acres').value).toBe(over.acres == null ? String(Math.round((units / 0.3) * 100) / 100) : '10');
        expect(screen.getAllByText(`$${(units * 10).toFixed(2)}`).length).toBeGreaterThan(0);
        fireEvent.blur(box('Quantity'));
        expect(box('Quantity').value).toBe(String(units));
        cleanup();
      }
    });

    it('saves the settled quantity while the box still has focus', async () => {
      await open();
      typeKeys(box('Quantity'), '1.9999');
      expect((await savedLine()).total_units_needed).toBe(2);
    });

    it('clearing the quantity clears only acres it filled; typing it again fills them again', async () => {
      await open({ acres: null });
      typeKeys(box('Quantity'), '50');
      expect(box('Acres').value).toBe('166.67');
      fireEvent.change(box('Quantity'), { target: { value: '' } });
      expect(box('Acres').value).toBe('');
      expect(screen.queryByText(/Figured from quantity/)).not.toBeInTheDocument();
      typeKeys(box('Quantity'), '30');
      expect(box('Acres').value).toBe('100');
      // Acres the rep typed stay.
      typeKeys(box('Acres'), '80');
      fireEvent.change(box('Quantity'), { target: { value: '' } });
      expect(box('Acres').value).toBe('80');
    });

    it('the rate, acres and section acres boxes keep every key', async () => {
      await open();
      expect(typeKeys(box('Actual rate'), '0.0625')).toBe('0.0625');
      expect(typeKeys(box('Acres'), '10.055')).toBe('10.055');
      expect(typeKeys(box('Acres for this section'), '0.05')).toBe('0.05');
    });
  });

  // Mason, 2026-12-16: "the little $/Acre should stay same whether i have 7.5g or 5.46g on product totals".
  it('typing 7.5 gal over 100 acres at 7 fl oz keeps $/acre, moves the total, and Schedule job shows 7.5 and 5.47', async () => {
    const fixture = makeQuoteFixture('draft', 7);
    const quote = { ...fixture.quote, is_planned: true };
    const section = { ...fixture.section, field_id: 'field-1' };
    const line = { ...fixture.item, actual_rate: 7, rate_unit: 'fl oz', acres: 100, price_per_acre: 0.55, oz_per_acre: 7 };
    let item = { ...line, calc_mode: 'rate_acres', total_units_needed: 5.47, total_price: 54.7 };
    const conversion = (unit: string, factor_oz: number) => ({ id: `c-${unit}`, unit, factor_oz, unit_type: 'liquid', notes: null });
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? quote
      : table === 'quote_sections' ? [section] : table === 'quote_items' ? [item]
        : table === 'products' ? [fixture.product] : table === 'fields' ? [HOME_QUARTER_OF_CUSTOMER_1]
          : table === 'unit_conversions' ? [conversion('gal', 128), conversion('fl oz', 1)] : [], error: null }));
    const first = renderQuoteBuilder(quote.id);
    // $10 x 7/128 = $0.55 an acre, before and after.
    expect((await screen.findAllByText('$0.55 / acre')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('$54.70').length).toBeGreaterThan(0);
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Quantity' }), { target: { value: '7.5' } });
    expect(screen.getAllByText('$0.55 / acre').length).toBeGreaterThan(0);
    expect(screen.getAllByText('$75.00').length).toBeGreaterThan(0);
    first.unmount();

    item = { ...line, calc_mode: 'units_direct', total_units_needed: 7.5, total_price: 75 };
    renderQuoteBuilder(quote.id);
    fireEvent.click(await screen.findByRole('button', { name: 'Schedule job' }));
    expect(await screen.findByText(/"Product" has 7\.5 gal entered by hand; rate × acres needs 5\.47 gal\./)).toBeInTheDocument();
    expect(mockRpc.mock.calls.some(([name]) => name === 'create_job_from_quote_section')).toBe(false);
  });

  it('closes the schedule confirm when the rep moves to another booking (Sol round 7)', async () => {
    const fixture = makeQuoteFixture('draft', 7);
    const bookingA = { ...fixture.quote, id: 'quote-a', header_notes: 'Booking A', is_planned: true };
    const bookingB = { ...fixture.quote, id: 'quote-b', header_notes: 'Booking B', is_planned: true };
    let current = { quote: bookingA, sectionId: 'section-a' };
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? current.quote
      : table === 'quote_sections' ? [{ ...fixture.section, id: current.sectionId, quote_id: current.quote.id, field_id: 'field-1' }]
        : table === 'quote_items' ? [{ ...fixture.item, section_id: current.sectionId }]
          : table === 'products' ? [fixture.product] : table === 'fields' ? [HOME_QUARTER_OF_CUSTOMER_1] : [], error: null }));
    renderQuoteBuilderWithQuoteSwitch(bookingA.id, bookingB.id);
    await screen.findByDisplayValue('Booking A');
    fireEvent.click(await screen.findByRole('button', { name: 'Schedule job' }));
    await screen.findByRole('button', { name: 'Schedule anyway' });
    current = { quote: bookingB, sectionId: 'section-b' };
    fireEvent.click(screen.getByText('Jump to quote B'));
    await screen.findByDisplayValue('Booking B');
    expect(screen.queryByRole('button', { name: 'Schedule anyway' })).not.toBeInTheDocument();
  });

  it.each([false, true])('a late job number is not announced on a newer visit to the same booking (Sol round 6; left and came back: %s)', async (cameBack) => {
    authState.denied = ['jobs'];
    authState.role = 'sales_rep';
    const fixture = makeQuoteFixture('draft', 7);
    const quote = { ...fixture.quote, salesman_id: 'user-1', is_planned: true };
    const section = { ...fixture.section, field_id: 'field-1' };
    let answerJob!: (v: unknown) => void;
    const lateJob = new Promise((res) => { answerJob = res; });
    mockFrom.mockImplementation((table: string) => {
      const chain = buildChain({ data: table === 'quotes' ? quote
        : table === 'quote_sections' ? [section] : table === 'quote_items' ? [fixture.item]
          : table === 'products' ? [fixture.product] : table === 'fields' ? [HOME_QUARTER_OF_CUSTOMER_1] : [], error: null });
      const { select } = chain as { select: (columns: unknown) => unknown };
      if (table === 'jobs') {
        chain.select = (columns: unknown) => (columns === 'customer_id, job_number'
          ? { eq: () => ({ single: () => lateJob }) } : select(columns));
      }
      return chain;
    });
    mockRpc.mockImplementation((name: string) => Promise.resolve({ data: name === 'create_job_from_quote_section' ? { job_id: 'job-1881' } : null, error: null }));
    render(
      <MemoryRouter initialEntries={[`/quotes/${quote.id}/edit`]}>
        <Link to="/quotes/quote-other/edit">Other booking</Link>
        <Link to={`/quotes/${quote.id}/edit`}>Same booking</Link>
        <Routes><Route path="/quotes/:id/edit" element={<QuoteBuilder />} /></Routes>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Schedule job' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Schedule anyway' }));
    expect((await screen.findAllByText(/Job \(new\)/)).length).toBeGreaterThan(0);
    if (cameBack) {
      fireEvent.click(screen.getByRole('link', { name: 'Other booking' }));
      fireEvent.click(screen.getByRole('link', { name: 'Same booking' }));
      await screen.findByRole('button', { name: 'Schedule job' });
    }
    await act(async () => { answerJob({ data: { customer_id: null, job_number: 'J-9' }, error: null }); });
    const announced = mockToast.mock.calls.some(([, message]) => /^Job J-9 scheduled from/.test(String(message)));
    expect(announced).toBe(!cameBack);
  });

  it('hides Schedule job from a rep who is not the booking rep, even its creator (#3866)', async () => {
    authState.role = 'sales_rep';
    const fixture = makeQuoteFixture('draft', 7);
    const quote = { ...fixture.quote, created_by: 'user-1', salesman_id: 'other-user', is_planned: true };
    const section = { ...fixture.section, field_id: 'field-1' };
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? quote
      : table === 'quote_sections' ? [section] : table === 'quote_items' ? [fixture.item]
        : table === 'products' ? [fixture.product] : table === 'fields' ? [HOME_QUARTER_OF_CUSTOMER_1] : [], error: null }));
    renderQuoteBuilder(quote.id);
    expect(await screen.findByRole('combobox', { name: 'Customer' })).toBeInTheDocument();
    expect(await screen.findByText('Section total')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Schedule job' })).not.toBeInTheDocument();
    expect(screen.getByText("Only the booking's rep can schedule")).toBeInTheDocument();
  });

  it('keeps another rep’s revised booking price edits available', async () => {
    authState.role = 'sales_rep';
    const fixture = makeQuoteFixture('sent', 7);
    const quote = { ...fixture.quote, status: 'revised', created_by: 'other-user' };
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? quote
      : table === 'quote_sections' ? [fixture.section] : table === 'quote_items' ? [fixture.item]
        : table === 'products' ? [fixture.product] : [], error: null }));
    renderQuoteBuilder(quote.id);
    expect(await screen.findByRole('spinbutton', { name: 'Price per unit' })).toBeEnabled();
    expect(screen.getAllByRole('button', { name: /Save changes/ }).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Only this draft’s creator/)).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Draw from booking' })[0]).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Add a crop program' })).toBeDisabled();
  });

  it('lets a rep create a draft, follow the saved route and keep editing and saving it', async () => {
    authState.role = 'sales_rep';
    const fixture = makeQuoteFixture('draft', 7);
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? fixture.quote
      : table === 'quote_sections' ? [fixture.section] : table === 'quote_items' ? [fixture.item]
        : table === 'products' ? [fixture.product] : table === 'customers' ? [{ ...QUOTE_FIXTURE_CUSTOMER, default_commission_split: { splits: [] } }] : [], error: null }));
    mockRpc.mockImplementation((name: string) => Promise.resolve({ data: name === 'save_quote'
      ? { quote_id: fixture.quote.id, row_version: 7, item_ids: {} }
      : name === 'generate_quote_number' ? 'Q-new-owner' : null, error: null }));
    const router = createMemoryRouter([{ path: '/quotes/new', element: <QuoteBuilder /> },
      { path: '/quotes/:id', element: <QuoteBuilder /> }], { initialEntries: ['/quotes/new'] });
    mockNavigate.mockImplementation((path: string) => { void router.navigate(path); });
    const view = render(<RouterProvider router={router} />);
    try {
      fireEvent.change(await screen.findByRole('combobox', { name: 'Customer' }), { target: { value: 'Farm' } });
      fireEvent.click(await screen.findByRole('option', { name: /Farm/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Add one' }));
      fireEvent.click(screen.getByRole('button', { name: /Select product/i }));
      const picker = await screen.findByPlaceholderText('Search by name, SKU, category, or vendor...');
      fireEvent.click(within(picker.closest('[role="dialog"]') as HTMLElement).getAllByText(fixture.product.product_name).slice(-1)[0]);
      fireEvent.change(screen.getByRole('spinbutton', { name: 'Quantity' }), { target: { value: '2' } });
      fireEvent.click(screen.getAllByRole('button', { name: /Save draft/ })[0]);
      await waitFor(() => expect(router.state.location.pathname).toBe(`/quotes/${fixture.quote.id}`));
      const notes = await screen.findByDisplayValue(fixture.quote.header_notes);
      expect(notes).toBeEnabled();
      expect(screen.getByRole('spinbutton', { name: 'Quantity' })).toBeEnabled();
      expect(screen.queryByText(/Only this draft’s creator/)).not.toBeInTheDocument();
      fireEvent.change(notes, { target: { value: 'Own follow-up edit' } });
      fireEvent.click(screen.getAllByRole('button', { name: /Save draft/ })[0]);
      await waitFor(() => expect(mockRpc.mock.calls.filter(([name]) => name === 'save_quote')).toHaveLength(2));
      expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({ p_quote_id: fixture.quote.id,
        p_quote_payload: expect.objectContaining({ header_notes: 'Own follow-up edit' }) }));
    } finally {
      view.unmount();
      mockNavigate.mockReset();
      router.dispose();
    }
  });

  it('refuses an already-open Book as order confirmation after admin access changes to a non-owner rep', async () => {
    const fixture = makeQuoteFixture('draft', 7);
    const quote = { ...fixture.quote, created_by: 'other-user' };
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? quote
      : table === 'quote_sections' ? [fixture.section] : table === 'quote_items' ? [fixture.item]
        : table === 'products' ? [fixture.product] : [], error: null }));
    const view = renderQuoteBuilder(quote.id);
    await openMoreMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Book and draw all' }));
    await screen.findByRole('alertdialog', { name: 'Book and draw all?' });
    authState.role = 'sales_rep';
    view.rerender(<MemoryRouter initialEntries={[`/quotes/${quote.id}/edit`]}><Routes>
      <Route path="/quotes/:id/edit" element={<QuoteBuilder />} />
    </Routes></MemoryRouter>);
    const dialog = await screen.findByRole('alertdialog', { name: 'Book and draw all?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Book and draw all' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Only this draft’s creator or an admin can edit it.'));
    expect(mockRpc.mock.calls.some(([name]) => ['save_quote', 'create_quote_version', 'convert_quote_to_order'].includes(name))).toBe(false);
  });

  it.each(['admin', 'sales_rep'])('uses line-rounded totals in the %s save payload without exposing costs', async (role) => {
    authState.role = role;
    const { quote, product: baseProduct, section, item } = makeQuoteFixture('draft', 7);
    const product = { ...baseProduct, current_cost: role === 'admin' ? 0.01 : 0, tier1_price: 1 };
    const items = ['item-a', 'item-b'].map((id) => ({ ...item, id, product, current_cost: product.current_cost,
      price_per_unit: 1, total_units_needed: 0.5, total_price: 0.5, profit: role === 'admin' ? 0.49 : 0, net_margin: 98 }));
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? quote
      : table === 'quote_sections' ? [section] : table === 'quote_items' ? items
        : table === 'products' ? [product] : [], error: null }));
    mockRpc.mockImplementation((name: string) => Promise.resolve({ data: name === 'save_quote' ? { quote_id: quote.id, row_version: 8 } : null, error: null }));
    renderQuoteBuilder(quote.id);
    const summary = await screen.findByRole('region', { name: 'Summary' });
    const figure = (label: string) => within(summary).queryByText(label)?.nextElementSibling?.textContent;
    await waitFor(() => expect(figure('Quote total')).toBe('$1.00'));
    if (role === 'admin') {
      expect(figure('Total cost')).toBe('$0.02');
      expect(figure('Profit · margin')).toContain('$0.98');
      expect(figure('Profit · margin')).toContain('98.0%');
    } else {
      expect(within(summary).queryByText('Total cost')).not.toBeInTheDocument();
      expect(within(summary).queryByText('Profit · margin')).not.toBeInTheDocument();
    }
    fireEvent.change(screen.getByPlaceholderText(NOTES_PLACEHOLDER), { target: { value: 'Totals check' } });
    fireEvent.click(screen.getAllByRole('button', { name: /Save draft/ })[0]);
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
      p_quote_payload: expect.objectContaining({ total_price: 1, total_cost: role === 'admin' ? 0.02 : 0,
        total_profit: role === 'admin' ? 0.98 : 1, total_margin_pct: role === 'admin' ? 98 : 100 }),
    })));
  });

  it('prefers customer-facing quoting guidance and falls back to the grower description', () => {
    expect(preferredQuoteNotes({ quoting_notes: 'Customer quote guidance', notes: 'Grower copy' }))
      .toBe('Customer quote guidance');
    expect(preferredQuoteNotes({ quoting_notes: null, notes: 'Grower copy' }))
      .toBe('Grower copy');
    expect(preferredQuoteNotes({ quoting_notes: '   ', notes: '  Grower copy  ' }))
      .toBe('Grower copy');
  });

  beforeEach(() => {
    vi.clearAllMocks();
    quoteIdempotencyState.reset();
    quoteIdempotencyHandles.clear();
    sessionStorage.clear();
    dirtyStates.length = 0;
    authState.denied = [];
    authState.role = 'admin';
    mockFrom.mockImplementation(() => buildChain({ data: [], error: null }));
    mockRpc.mockImplementation((name: string) => Promise.resolve({
      data: name === 'generate_quote_number' ? 'Q-2026-0042' : null, error: null,
    }));
    mockSendEmail.mockResolvedValue({ deduplicated: false });
  });

  describe('Add a crop program', () => {
    const fixture = makeQuoteFixture('draft', 7);
    const product = { ...fixture.product, product_form: 'liquid', inventory_unit: 'Gal', unit_size: 'Gal' };
    const section = { ...fixture.section, confidence: fixture.section.confidence as string | null };
    const program = {
      name: 'Corn program', crop_type: 'Corn', season: '2027', is_active: true,
      items: [
        { product_id: 'missing', product_name: 'Unlinked herbicide', rate: 32, rate_unit: 'fl oz', section_name: 'First pass' },
        { product_id: product.id, rate: 32, rate_unit: 'fl oz', section_name: 'Pre-emerge', notes: 'Staff note here' },
        { product_id: product.id, rate: 16, rate_unit: 'fl oz', section_name: 'Post-emerge' },
      ],
    };
    const settingValue = JSON.stringify([program]);
    const conversions = [
      { unit: 'Gal', factor_oz: 128, unit_type: 'liquid' },
      { unit: 'fl oz', factor_oz: 1, unit_type: 'liquid' },
    ];
    const programRead = vi.fn();
    const importButton = () => screen.getByRole('button', { name: 'Add a crop program' });
    const names = () => screen.getAllByRole<HTMLInputElement>('combobox', { name: 'Section name' }).map((input) => input.value);
    const lastOpening = () => observeProgramDialog.mock.lastCall![0];

    function setUp({ sections = [section], items = [fixture.item], customerLoadFailed = false } = {}) {
      const quote = { ...fixture.quote, customer: customerLoadFailed ? null : fixture.quote.customer };
      programRead.mockReset().mockImplementation(() => buildChain({ data: { setting_value: settingValue }, error: null }));
      mockFrom.mockImplementation((table: string) => {
        if (table === 'app_settings') {
          const chain = buildChain({ data: null, error: null });
          chain.eq = (_column: string, key: string) => key === 'crop_programs' ? programRead() : chain;
          return chain;
        }
        return buildChain({ data: table === 'quotes' ? quote : table === 'quote_sections' ? sections
          : table === 'quote_items' ? items : table === 'products' ? [product]
            : table === 'unit_conversions' ? conversions : table === 'customers' ? [QUOTE_FIXTURE_CUSTOMER] : [], error: null });
      });
    }

    async function pickProgram() {
      const dialog = await screen.findByRole('dialog', { name: 'Add a crop program' });
      fireEvent.click(await within(dialog).findByRole('button', { name: /Crop program/ }));
      fireEvent.click(await screen.findByRole('option', { name: /Corn program/ }));
    }

    async function confirmImport() {
      await pickProgram();
      fireEvent.change(screen.getByRole('textbox', { name: 'Acres (optional)' }), { target: { value: '80' } });
      expect(screen.getByText(/Unlinked herbicide/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Add 2 products' }));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add a crop program' })).not.toBeInTheDocument());
    }

    function resultFor(opening: ReturnType<typeof lastOpening>) {
      const parsed = parseQuotePrograms(settingValue);
      if (parsed.kind !== 'parsed' || !opening.customerId) throw new Error('Expected an opening with valid program data and a customer');
      const preview = previewQuoteProgram(parsed.programs[0], {
        customerId: opening.customerId, tier: opening.tier, products: opening.products,
        conversions: opening.conversions, acres: 80,
      });
      expect(preview.acceptedCount).toBe(2);
      return {
        quoteId: opening.quoteId, customerId: preview.customerId, tier: preview.tier, programName: program.name,
        sections: buildQuoteProgramSections(preview, opening.currentSections, 'test-program'),
      };
    }

    it('reads the setting when opened, retries a reported failure, and cancels cleanly', async () => {
      setUp();
      programRead.mockImplementationOnce(buildPendingChain)
        .mockReturnValueOnce(buildChain({ data: null, error: { message: 'Programs unavailable' } }));
      renderQuoteBuilder(fixture.quote.id);
      await screen.findByRole('button', { name: 'Add a crop program' });
      expect(programRead).not.toHaveBeenCalled();
      fireEvent.click(importButton());
      expect(await screen.findByText('Loading saved programs…')).toBeInTheDocument();
      expect(screen.queryByText('No saved crop programs.')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      fireEvent.click(importButton());
      expect(await screen.findByText('Saved programs could not be loaded.')).toBeInTheDocument();
      expect(mockSentryCaptureException).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
        tags: { source: 'fetch', page: 'quote_builder', action: 'load_crop_programs' },
      }));
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      await pickProgram();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(programRead).toHaveBeenCalledTimes(3);
      expect(names()).toEqual(['Products']);
      expect(screen.getByRole('button', { name: 'Save draft' })).toBeDisabled();
    });

    it('shows a failed customer load instead of waiting for prices on a saved quote', async () => {
      setUp({ customerLoadFailed: true });
      renderQuoteBuilder(fixture.quote.id);
      fireEvent.click(await screen.findByRole('button', { name: 'Add a crop program' }));
      await pickProgram();
      expect(screen.getByText("This quote's customer could not be loaded. Refresh the page.")).toBeVisible();
      expect(screen.queryByText("Loading this customer's prices…")).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Add to quote' })).toBeDisabled();
    });

    it('preserves an existing section, appends Just quoting sections, and becomes dirty without saving', async () => {
      setUp();
      renderQuoteBuilder(fixture.quote.id);
      await screen.findByDisplayValue('Products');
      expect(screen.getByRole('button', { name: 'Save draft' })).toBeDisabled();
      fireEvent.click(importButton());
      await confirmImport();
      expect(names()).toEqual(['Products', 'Pre-emerge', 'Post-emerge']);
      expect(screen.getAllByRole('radio', { name: 'Just quoting', checked: true })).toHaveLength(2);
      expect(screen.getAllByLabelText<HTMLInputElement>('Acres', { exact: true }).map((input) => input.value)).toEqual(['', '80', '80']);
      expect(screen.getByRole('button', { name: 'Save draft' })).toBeEnabled();
      expect(dirtyStates.at(-1)).toBe(true);
      expect(mockRpc).not.toHaveBeenCalledWith('save_quote', expect.anything());
    });

    it.each([
      { starter: 'untouched', kept: [] },
      { starter: 'renamed while open', kept: ['Existing notes'] },
      { starter: 'removed with another section present', kept: ['Section 2'] },
      { starter: 'with a second section', kept: ['Section 1', 'Section 2'] },
    ])('imports into a new draft with the starter $starter', async ({ starter, kept }) => {
      setUp();
      renderQuoteBuilder();
      const customer = await screen.findByRole('combobox', { name: 'Customer' });
      fireEvent.change(customer, { target: { value: 'Farm' } });
      fireEvent.click(await screen.findByRole('option', { name: /Farm/ }));
      if (starter === 'removed with another section present' || starter === 'with a second section') {
        fireEvent.click(screen.getByRole('button', { name: /Add a section/ }));
      }
      if (starter === 'removed with another section present') {
        fireEvent.click(screen.getByRole('button', { name: 'Actions for section Section 1' }));
        fireEvent.click(screen.getByRole('menuitem', { name: 'Remove section' }));
      }
      fireEvent.click(importButton());
      if (starter === 'renamed while open') {
        fireEvent.change(screen.getByRole('combobox', { name: 'Section name' }), { target: { value: 'Existing notes' } });
      }
      await confirmImport();
      expect(names()).toEqual([...kept, 'Pre-emerge', 'Post-emerge']);
    });

    it('appends after a saved empty Section 1', async () => {
      setUp({ sections: [{ ...section, section_name: 'Section 1', confidence: null }], items: [] });
      renderQuoteBuilder(fixture.quote.id);
      await screen.findByDisplayValue('Section 1');
      fireEvent.click(importButton());
      await confirmImport();
      expect(names()).toEqual(['Section 1', 'Pre-emerge', 'Post-emerge']);
    });

    it('replaces the starter created when a saved quote loads with zero sections', async () => {
      setUp({ sections: [], items: [] });
      renderQuoteBuilder(fixture.quote.id);
      await screen.findByDisplayValue('Section 1');
      fireEvent.click(importButton());
      await confirmImport();
      expect(names()).toEqual(['Pre-emerge', 'Post-emerge']);
    });

    it('keeps the last imported section under the same removal rule as a hand-added section', async () => {
      setUp();
      renderQuoteBuilder();
      const customer = await screen.findByRole('combobox', { name: 'Customer' });
      fireEvent.change(customer, { target: { value: 'Farm' } });
      fireEvent.click(await screen.findByRole('option', { name: /Farm/ }));
      fireEvent.click(importButton());
      await confirmImport();
      fireEvent.click(screen.getByRole('button', { name: 'Actions for section Pre-emerge' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Remove section…' }));
      fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Remove this section?' })).getByRole('button', { name: 'Remove section' }));
      expect(names()).toEqual(['Post-emerge']);
      // The last section keeps its menu (Duplicate, Move) but never offers Remove (PR 7).
      fireEvent.click(screen.getByRole('button', { name: 'Actions for section Post-emerge' }));
      expect(screen.getByRole('menuitem', { name: /Duplicate section/ })).toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: /Remove section/ })).not.toBeInTheDocument();
    });

    it('sends the same save_quote item payload for hand and program lines with equal explicit inputs', async () => {
      setUp({ sections: [], items: [] });
      renderQuoteBuilder(fixture.quote.id);
      await screen.findByDisplayValue('Section 1');
      fireEvent.click(screen.getByRole('button', { name: 'Add one' }));
      fireEvent.click(screen.getByRole('button', { name: 'Select product' }));
      const picker = await screen.findByPlaceholderText(/search by name, SKU, category, or vendor/i);
      fireEvent.change(picker, { target: { value: product.product_name } });
      fireEvent.click(await screen.findByRole('button', { name: new RegExp(product.product_name) }));
      fireEvent.change(screen.getByRole('spinbutton', { name: 'Actual rate' }), { target: { value: '32' } });
      fireEvent.click(screen.getByRole('button', { name: /Rate unit/ }));
      fireEvent.click(screen.getByRole('option', { name: 'fl oz' }));
      fireEvent.change(screen.getByRole('spinbutton', { name: 'Acres' }), { target: { value: '80' } });
      fireEvent.click(importButton());
      await confirmImport();
      fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      const [, args] = mockRpc.mock.calls.find(([name]) => name === 'save_quote')!;
      const { p_sections: [hand, imported] } = args as { p_sections: Array<{ items: Array<Record<string, unknown>> }> };
      const { client_key: handKey, ...handPayload } = hand.items[0];
      const { client_key: importKey, ...importPayload } = imported.items[0];
      expect(handKey).not.toBe(importKey);
      expect(handPayload).toEqual(importPayload);
    });

    it('refuses stale customer and tier results in the page even if the dialog reports success', async () => {
      setUp();
      renderQuoteBuilder(fixture.quote.id);
      await screen.findByDisplayValue('Products');
      fireEvent.click(importButton());
      await pickProgram();
      const opening = lastOpening();
      const result = resultFor(opening);
      expect(opening.onConfirm({ ...result, tier: 3 })).toBe(false);
      expect(opening.onConfirm({ ...result, customerId: 'other-customer' })).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: 'Clear customer' }));
      expect(lastOpening().customerId).toBeNull();
      expect(opening.onConfirm(result)).toBe(false);
      expect(names()).toEqual(['Products']);
    });

    it('refuses a Confirm from a previous new-draft instance after returning from an open quote', async () => {
      setUp();
      render(<MemoryRouter initialEntries={['/quotes']}>
        <Link to={`/quotes/${fixture.quote.id}`}>Open saved quote</Link>
        <Link to="/quotes">Start another draft</Link>
        <Routes><Route path="/quotes/:id?" element={<QuoteBuilder />} /></Routes>
      </MemoryRouter>);
      fireEvent.change(await screen.findByRole('combobox', { name: 'Customer' }), { target: { value: 'Farm' } });
      fireEvent.click(await screen.findByRole('option', { name: /Farm/ }));
      fireEvent.click(importButton());
      await pickProgram();
      const opening = lastOpening();
      const result = resultFor(opening);
      fireEvent.click(screen.getByRole('link', { name: 'Open saved quote' }));
      await screen.findByDisplayValue('Products');
      fireEvent.click(screen.getByRole('link', { name: 'Start another draft' }));
      await waitFor(() => expect(importButton()).toBeEnabled());
      fireEvent.click(importButton());
      expect(lastOpening().quoteId).not.toBe(opening.quoteId);
      expect(lastOpening().onConfirm(result)).toBe(false);
      expect(opening.onConfirm(result)).toBe(false);
      expect(names()).toHaveLength(1);
    });

    it('refuses a pending Confirm while a Save is in progress', async () => {
      setUp();
      mockRpc.mockImplementation((name: string) => name === 'save_quote'
        ? new Promise(() => {}) : Promise.resolve({ data: null, error: null }));
      renderQuoteBuilder(fixture.quote.id);
      await makeAnEdit();
      const save = screen.getByRole('button', { name: 'Save draft' });
      fireEvent.click(importButton());
      await pickProgram();
      const opening = lastOpening();
      fireEvent.click(save);
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      expect(lastOpening().saving).toBe(true);
      expect(importButton()).toHaveAccessibleDescription('Wait for the save to finish.');
      expect(opening.onConfirm(resultFor(opening))).toBe(false);
      expect(names()).toEqual(['Products']);
    });

    it('refuses the old Confirm and restores focus without scrolling after switching to a read-only quote', async () => {
      setUp();
      const sent = { ...fixture.quote, id: 'quote-other', status: 'sent' as const };
      renderQuoteBuilderWithQuoteSwitch(fixture.quote.id, sent.id);
      await screen.findByDisplayValue('Products');
      fireEvent.click(importButton());
      await pickProgram();
      const opening = lastOpening();
      mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? sent
        : table === 'quote_sections' ? [{ ...section, section_name: 'Booked section' }]
          : table === 'quote_items' ? [fixture.item] : [], error: null }));
      const scrollIntoView = vi.fn();
      const originalScrollIntoView = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = scrollIntoView;
      try {
        fireEvent.click(screen.getByRole('link', { name: 'Jump to quote B' }));
        const bookedSection = await screen.findByRole('group', { name: 'Booked section' });
        expect(screen.queryByRole('button', { name: 'Add a crop program' })).not.toBeInTheDocument();
        expect(screen.queryByRole('dialog', { name: 'Add a crop program' })).not.toBeInTheDocument();
        expect(opening.onConfirm(resultFor(opening))).toBe(false);
        expect(names()).toEqual(['Booked section']);
        await waitFor(() => expect(bookedSection).toHaveFocus());
        expect(scrollIntoView.mock.contexts).not.toContain(bookedSection);
      } finally {
        if (originalScrollIntoView) Element.prototype.scrollIntoView = originalScrollIntoView;
        else Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
      }
    });
  });

  describe('product MSRP', () => {
    function renderQuoteWithMsrp(msrp_cents: number | null | undefined, inventory_unit = 'Gal') {
      const { quote, product: baseProduct, section, item } = makeQuoteFixture('draft', 7);
      const product = { ...baseProduct, msrp_cents, inventory_unit };
      mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? quote
        : table === 'quote_sections' ? [section] : table === 'quote_items' ? [{ ...item, product }]
          : table === 'products' ? [product] : [], error: null }));
      renderQuoteBuilder(quote.id);
      return screen.findByRole('button', { name: product.product_name });
    }

    it.each([
      [1250, 'Gal', 'MSRP $12.50 / Gal'],
      [0, 'Gal', 'MSRP $0.00 / Gal'],
      [1250, ' ', 'MSRP $12.50'],
    ])('shows %s cents with inventory unit %j as %s', async (cents, unit, hint) => {
      await renderQuoteWithMsrp(cents, unit);
      expect(await screen.findByText(hint)).toBeInTheDocument();
    });

    it.each([null, undefined])('omits the hint when MSRP is %s', async (cents) => {
      await renderQuoteWithMsrp(cents);
      expect(screen.queryByText(/^MSRP /)).not.toBeInTheDocument();
    });

    it('hides the MSRP hint when customer view opens', async () => {
      await renderQuoteWithMsrp(1250);
      expect(await screen.findByText('MSRP $12.50 / Gal')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: /Customer view/ }));

      expect(await screen.findByText(/^Customer view: cost/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Product' })).toBeInTheDocument();
      expect(screen.queryByText(/^MSRP /)).not.toBeInTheDocument();
    });
  });

  it('prices from the searched customer\'s tier and clears a section field of another customer', async () => {
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'customers'
        ? [{ id: 'customer-3', farm_name: 'Far Field Farm', assigned_tier: 3, is_active: true }]
        : table === 'fields'
          ? [{ id: 'field-9', field_name: 'North Forty', customer_id: 'customer-9', total_acres: 40, measured_acres: null, override_acres: null }]
          : [],
      error: null,
    }));
    renderQuoteBuilder();

    const fieldBox = await screen.findByRole('combobox', { name: 'Field for Section 1' });
    fireEvent.change(fieldBox, { target: { value: 'No' } });
    fireEvent.click(await screen.findByRole('option', { name: /North Forty/ }));
    expect(fieldBox).toHaveValue('North Forty');

    const customerBox = screen.getByRole('combobox', { name: 'Customer' });
    fireEvent.change(customerBox, { target: { value: 'Far' } });
    fireEvent.click(await screen.findByRole('option', { name: /Far Field Farm/ }));

    expect(customerBox).toHaveValue('Far Field Farm');
    expect(screen.getByDisplayValue('Tier 3')).toBeInTheDocument();
    // North Forty belongs to another customer, so the section no longer names it, and the
    // user is told to check that section's acres (Luna, #1017).
    await waitFor(() => expect(fieldBox).toHaveValue(''));
    expect(mockToast).toHaveBeenCalledWith('warning', expect.stringContaining("Check those lines' acres"));
  });

  describe('start from a template with off-season products (20270424000000, Mason 2026-12-08)', () => {
    const startFromTemplate = async (answer: { data: unknown; error: unknown }) => {
      mockFrom.mockImplementation((table: string) => buildChain({
        data: table === 'quote_templates' ? [{ id: 'tpl-1', template_name: 'Spring burndown', is_active: true, sections: [] }]
          : table === 'customers' ? [{ ...QUOTE_FIXTURE_CUSTOMER, default_commission_split: { splits: [] } }] : [],
        error: null,
      }));
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'create_quote_from_template' ? answer : { data: null, error: null }));
      renderQuoteBuilder();
      fireEvent.change(await screen.findByRole('combobox', { name: 'Customer' }), { target: { value: 'Farm' } });
      fireEvent.click(await screen.findByRole('option', { name: /Farm/ }));
      fireEvent.click(await screen.findByRole('button', { name: /Start from a template/ }));
      fireEvent.click(await screen.findByRole('option', { name: 'Spring burndown' }));
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('create_quote_from_template', expect.objectContaining({ p_template_id: 'tpl-1' })));
    };

    it('does not open /quotes/undefined when a retry answers "Already processed" (Luna on KI-193, MED)', async () => {
      await startFromTemplate({ data: { status: 'duplicate', message: 'Already processed' }, error: null });
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('info', 'This quote was already created. Find it under Quotes.'));
      expect(mockNavigate).not.toHaveBeenCalledWith('/quotes/undefined');
    });

    it('names the products it left out', async () => {
      await startFromTemplate({ data: { status: 'created', quote_id: 'quote-from-tpl', quote_number: 'Q-1',
        left_out_products: ['Seasonal B', 'Seasonal C'] }, error: null });
      await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/quotes/quote-from-tpl'));
      expect(mockToast).toHaveBeenCalledWith('warning',
        'Q-1: 2 off-season products were left out: Seasonal B, Seasonal C. Add them by hand once they are turned back on.',
        { sticky: true });
    });

    it('says which products are turned off when the template has nothing else', async () => {
      await startFromTemplate({ data: null, error: { message: 'QUOTE_ALL_PRODUCTS_TURNED_OFF: every product in template Spring burndown is turned off (Seasonal B). Turn one back on first.', code: 'P0001' } });
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error',
        'Every product in template Spring burndown is turned off (Seasonal B). Turn one back on first.'));
      expect(mockNavigate).not.toHaveBeenCalled();
    });
  });

  it("a customer change that clears the section field keeps every line's acres and flags them (Mason, #2713)", async () => {
    const { quote, product, section, item } = makeQuoteFixture('draft', 7);
    const typedItem = { ...item, id: 'item-2', sort_order: 1, acres: 15 };
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item, typedItem]
            : table === 'customers'
              ? [{ id: 'customer-3', farm_name: 'Far Field Farm', assigned_tier: 3, is_active: true }]
              : table === 'fields'
                ? [{ id: 'field-1', field_name: 'Home Quarter', customer_id: 'customer-1', total_acres: 80, measured_acres: 40, override_acres: null }]
                : table === 'products'
                  ? [product]
                  : [],
      error: null,
    }));
    renderQuoteBuilder(quote.id);

    const fieldBox = await screen.findByRole('combobox', { name: /^Field for/ });
    // The second line's acres are typed by hand, and happen to equal the field's.
    await waitFor(() => expect(screen.getAllByLabelText('Acres')).toHaveLength(2));
    fireEvent.change(screen.getAllByLabelText('Acres')[1], { target: { value: '40' } });
    fireEvent.change(fieldBox, { target: { value: 'Ho' } });
    fireEvent.click(await screen.findByRole('option', { name: /Home Quarter/ }));
    // The pick fills the empty line's acres from the field (measured before total); typed acres stay.
    await waitFor(() => expect(screen.getAllByLabelText('Acres').map((el) => (el as HTMLInputElement).value)).toEqual(['40', '40']));

    const customerBox = screen.getByRole('combobox', { name: 'Customer' });
    fireEvent.change(customerBox, { target: { value: 'Far' } });
    fireEvent.click(await screen.findByRole('option', { name: /Far Field Farm/ }));

    // Home Quarter belongs to another customer: the section drops it; acres are never rewritten,
    // only flagged for the rep to check (Mason, 2026-11-27, #2713).
    await waitFor(() => expect(fieldBox).toHaveValue(''));
    expect(screen.getAllByLabelText('Acres').map((el) => (el as HTMLInputElement).value)).toEqual(['40', '40']);
    for (const box of screen.getAllByLabelText('Acres')) expect(box).toHaveClass('bg-amber-50');
  });

  it('replacing or clearing the field by hand never rewrites acres, and flags every line (Mason, #2713)', async () => {
    const { quote, product, section, item } = makeQuoteFixture('draft', 7);
    const typedItem = { ...item, id: 'item-2', sort_order: 1, acres: 15 };
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item, typedItem]
            : table === 'fields'
              ? [
                { id: 'field-1', field_name: 'Home Quarter', customer_id: 'customer-1', total_acres: 40, measured_acres: null, override_acres: null },
                { id: 'field-2', field_name: 'North Eighty', customer_id: 'customer-1', total_acres: 80, measured_acres: null, override_acres: null },
              ]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    }));
    renderQuoteBuilder(quote.id);
    const acres = () => screen.getAllByLabelText('Acres').map((el) => (el as HTMLInputElement).value);
    const fieldBox = await screen.findByRole('combobox', { name: /^Field for/ });
    await waitFor(() => expect(acres()).toHaveLength(2));

    fireEvent.change(fieldBox, { target: { value: 'Ho' } });
    fireEvent.click(await screen.findByRole('option', { name: /Home Quarter/ }));
    await waitFor(() => expect(acres()).toEqual(['40', '15']));

    // Replacing the field keeps every line's acres and flags them for the rep to check.
    fireEvent.change(fieldBox, { target: { value: 'No' } });
    fireEvent.click(await screen.findByRole('option', { name: /North Eighty/ }));
    await waitFor(() => expect(fieldBox).toHaveValue('North Eighty'));
    expect(acres()).toEqual(['40', '15']);
    for (const box of screen.getAllByLabelText('Acres')) expect(box).toHaveClass('bg-amber-50');

    // Clearing the field changes no acres either.
    fireEvent.click(screen.getByRole('button', { name: /^Clear field/ }));
    await waitFor(() => expect(fieldBox).toHaveValue(''));
    expect(acres()).toEqual(['40', '15']);
  });

  it('refuses to clear a saved field while it is still loading, then clears it once loaded, keeping saved acres', async () => {
    const { quote, product, section, item } = makeQuoteFixture('draft', 7);
    const held = holdFieldReadById();
    mockFrom.mockImplementation((table: string) => (table === 'fields' ? held.fieldsChain() : buildChain({
      data: table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [{ ...section, field_id: 'field-1' }]
          : table === 'quote_items'
            ? [{ ...item, acres: 80 }]
            : table === 'products'
              ? [product]
              : [],
      error: null,
    })));
    renderQuoteBuilder(quote.id);
    const acres = () => screen.getAllByLabelText('Acres').map((el) => (el as HTMLInputElement).value);
    await screen.findByRole('combobox', { name: /^Field for/ });
    await waitFor(() => expect(held.readsById()).toBeGreaterThan(0));

    fireEvent.click(screen.getByRole('button', { name: /^Clear field/ }));
    expect(mockToast).toHaveBeenCalledWith('error', "This section's field is still loading. Try again in a moment.");
    expect(acres()).toEqual(['80']);

    await act(async () => {
      held.release({ data: [{ ...HOME_QUARTER_OF_CUSTOMER_1, total_acres: 80 }], error: null });
      await held.read;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const fieldBox = screen.getByRole('combobox', { name: /^Field for/ });
    expect(fieldBox).toHaveValue('Home Quarter');
    fireEvent.click(screen.getByRole('button', { name: /^Clear field/ }));
    await waitFor(() => expect(fieldBox).toHaveValue(''));
    expect(acres()).toEqual(['80']);
  });

  it('keeps a saved field whose read failed locked, with its acres and the refresh warning', async () => {
    const { quote, product, section, item } = makeQuoteFixture('draft', 7);
    const held = holdFieldReadById();
    mockFrom.mockImplementation((table: string) => (table === 'fields' ? held.fieldsChain() : buildChain({
      data: table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [{ ...section, field_id: 'field-1' }]
          : table === 'quote_items'
            ? [{ ...item, acres: 80 }]
            : table === 'products'
              ? [product]
              : [],
      error: null,
    })));
    renderQuoteBuilder(quote.id);
    await screen.findByRole('combobox', { name: /^Field for/ });
    await waitFor(() => expect(held.readsById()).toBeGreaterThan(0));
    await act(async () => {
      held.release({ data: null, error: { message: 'fields unavailable' } });
      await held.read;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // The read failed: the field cannot be cleared (its acres cannot be attributed, and clearing it
    // would drop the refresh-before-saving warning), and nothing changes.
    expect(screen.getByText("This quote's fields could not be loaded. Refresh the page before saving.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Clear field/ }));
    expect(mockToast).toHaveBeenCalledWith('error', "This section's field could not be loaded. Refresh the page before changing it.");
    expect(screen.getByRole('button', { name: /^Clear field/ })).toBeInTheDocument();
    expect(screen.getAllByLabelText('Acres').map((el) => (el as HTMLInputElement).value)).toEqual(['80']);
    expect(screen.getByText("This quote's fields could not be loaded. Refresh the page before saving.")).toBeInTheDocument();
  });

  it('keeps a saved line\'s acres when its field is replaced after reopening, even when they match the old field', async () => {
    const { quote, product, section, item } = makeQuoteFixture('draft', 7);
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [{ ...section, field_id: 'field-1' }]
          : table === 'quote_items'
            // Typed by hand as 80, the same as the saved field's acres; the source is not stored.
            ? [{ ...item, acres: 80 }]
            : table === 'fields'
              ? [
                { id: 'field-1', field_name: 'Home Quarter', customer_id: 'customer-1', total_acres: 80, measured_acres: null, override_acres: null },
                { id: 'field-2', field_name: 'North Field', customer_id: 'customer-1', total_acres: 120, measured_acres: null, override_acres: null },
              ]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    }));
    renderQuoteBuilder(quote.id);
    const fieldBox = await screen.findByRole('combobox', { name: /^Field for/ });
    await waitFor(() => expect(fieldBox).toHaveValue('Home Quarter'));

    fireEvent.change(fieldBox, { target: { value: 'No' } });
    fireEvent.click(await screen.findByRole('option', { name: /North Field/ }));
    await waitFor(() => expect(fieldBox).toHaveValue('North Field'));
    expect(screen.getAllByLabelText('Acres').map((el) => (el as HTMLInputElement).value)).toEqual(['80']);
    expect(mockToast).toHaveBeenCalledWith('warning', "This section's saved lines keep their acres. Check them against the new field.");
  });

  it('keeps a line\'s unit price when a late-loading foreign field is cleared', async () => {
    const { quote, product: baseProduct, section, item } = makeQuoteFixture('draft', 7);
    // Tier 3 differs from the tier-1 price the saved line starts at.
    const product = { ...baseProduct, tier3_price: 7 };
    const savedItem = { ...item, acres: 80, product };
    const held = holdFieldReadById();
    mockFrom.mockImplementation((table: string) => (table === 'fields' ? held.fieldsChain() : buildChain({
      data: table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [{ ...section, field_id: 'field-1' }]
          : table === 'quote_items'
            ? [savedItem]
            : table === 'customers'
              ? [FAR_FIELD_FARM]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    })));
    renderQuoteBuilder(quote.id);

    const fieldBox = await screen.findByRole('combobox', { name: /^Field for/ });
    // The customer pick re-prices the line for its tier; clearing the field afterwards must not
    // re-price it again.
    const unitPrice = () => (screen.getByLabelText('Price per unit') as HTMLInputElement).value;
    let priceAfterPick = '';
    await pickCustomerThenReleaseField(held, () => { priceAfterPick = unitPrice(); });
    expect(fieldBox).toHaveValue('');
    expect(screen.getAllByLabelText('Acres').map((el) => (el as HTMLInputElement).value)).toEqual(['80']);
    expect(Number(priceAfterPick)).toBe(7);
    expect(unitPrice()).toBe(priceAfterPick);
  });

  it('keeps a saved rate line\'s acres and total when its foreign field is cleared, product or not', async () => {
    const { quote, section, item } = makeQuoteFixture('draft', 7);
    const unreadableItem = {
      ...item, product: null, calc_mode: 'rate_acres', actual_rate: 1, rate_unit: 'gal',
      acres: 80, total_units_needed: 80, total_price: 800, profit: 320,
    };
    const held = holdFieldReadById();
    mockFrom.mockImplementation((table: string) => (table === 'fields' ? held.fieldsChain() : buildChain({
      data: table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [{ ...section, field_id: 'field-1' }]
          : table === 'quote_items'
            ? [unreadableItem]
            : table === 'customers'
              ? [FAR_FIELD_FARM]
              : [],
      error: null,
    })));
    renderQuoteBuilder(quote.id);

    await screen.findByRole('combobox', { name: /^Field for/ });
    expect(screen.getAllByText('$800.00').length).toBeGreaterThan(0);
    await pickCustomerThenReleaseField(held);
    expect(screen.getAllByLabelText('Acres').map((el) => (el as HTMLInputElement).value)).toEqual(['80']);
    expect(screen.getAllByText('$800.00').length).toBeGreaterThan(0);
  });

  it('clears a saved section field of the original customer when it loads after another customer was picked', async () => {
    const { quote, product, section, item } = makeQuoteFixture('draft', 7);
    const savedSection = { ...section, field_id: 'field-1' };
    // The saved line's acres came from its field; the second line's were typed.
    const fieldItem = { ...item, acres: 80 };
    const typedItem = { ...item, id: 'item-2', sort_order: 1, acres: 15 };
    const held = holdFieldReadById();
    mockFrom.mockImplementation((table: string) => (table === 'fields' ? held.fieldsChain() : buildChain({
      data: table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [savedSection]
          : table === 'quote_items'
            ? [fieldItem, typedItem]
            : table === 'customers'
              ? [{ id: 'customer-3', farm_name: 'Far Field Farm', assigned_tier: 3, is_active: true }]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    })));

    renderQuoteBuilder(quote.id);
    const fieldBox = await screen.findByRole('combobox', { name: /^Field for/ });
    // While the saved field is still loading, the user picks a different customer; the saved
    // field then arrives: it belongs to the ORIGINAL customer, so the section drops it.
    await pickCustomerThenReleaseField(held);
    expect(fieldBox).toHaveValue('');
    expect(screen.queryByDisplayValue('Home Quarter')).not.toBeInTheDocument();
    expect(screen.getAllByLabelText('Acres').map((el) => (el as HTMLInputElement).value)).toEqual(['80', '15']);
  });

  it('does not clear quote B\'s saved field when a field read started for quote A lands after the switch', async () => {
    const { quote: quoteA, product, section, item } = makeQuoteFixture('draft', 7);
    // B belongs to another customer but keeps the same saved field (it was moved after B was saved).
    const quoteB = { ...quoteA, id: 'quote-b', quote_number: 'Q-b', header_notes: 'Quote B header', customer_id: 'customer-2' };
    const savedSection = { ...section, field_id: 'field-1' };
    const savedItem = { ...item, acres: 80 };
    const held = holdFieldReadById();
    let quoteReads = 0;
    mockFrom.mockImplementation((table: string) => (table === 'fields' ? held.fieldsChain() : buildChain({
      data: table === 'quotes'
        ? (quoteReads++ === 0 ? quoteA : quoteB)
        : table === 'quote_sections'
          ? [savedSection]
          : table === 'quote_items'
            ? [savedItem]
            : table === 'products'
              ? [product]
              : [],
      error: null,
    })));

    renderQuoteBuilderWithQuoteSwitch(quoteA.id, quoteB.id);
    await waitFor(() => expect(held.readsById()).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('link', { name: 'Jump to quote B' }));
    await screen.findByDisplayValue('Quote B header');

    // A's read lands while B is open: B was only opened, so its saved field and acres stay.
    await act(async () => {
      held.release({ data: [HOME_QUARTER_OF_CUSTOMER_1], error: null });
      await held.read;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByRole('combobox', { name: /^Field for/ })).toHaveValue('Home Quarter');
    expect(screen.getAllByLabelText('Acres').map((el) => (el as HTMLInputElement).value)).toEqual(['80']);
  });

  it('clears a foreign saved field when the customer is picked away and back while the field loads', async () => {
    const { quote, product, section, item } = makeQuoteFixture('draft', 7);
    const savedSection = { ...section, field_id: 'field-1' };
    const held = holdFieldReadById();
    mockFrom.mockImplementation((table: string) => (table === 'fields' ? held.fieldsChain() : buildChain({
      data: table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [savedSection]
          : table === 'quote_items'
            ? [{ ...item, acres: 80 }]
            : table === 'customers'
              ? [FAR_FIELD_FARM, QUOTE_FIXTURE_CUSTOMER]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    })));
    renderQuoteBuilder(quote.id);
    const fieldBox = await screen.findByRole('combobox', { name: /^Field for/ });
    await waitFor(() => expect(held.readsById()).toBeGreaterThan(0));

    // Far Field Farm is picked, then the quote's own customer again, before the field arrives.
    const customerBox = screen.getByRole('combobox', { name: 'Customer' });
    fireEvent.change(customerBox, { target: { value: 'Far' } });
    fireEvent.click(await screen.findByRole('option', { name: /Far Field Farm/ }));
    fireEvent.change(customerBox, { target: { value: 'Farm' } });
    fireEvent.click(await screen.findByRole('option', { name: /^Farm/ }));
    expect(customerBox).toHaveValue('Farm');

    // The field belongs to neither: the picks count, so the section drops it.
    await act(async () => {
      held.release({ data: [{ ...HOME_QUARTER_OF_CUSTOMER_1, customer_id: 'customer-elsewhere' }], error: null });
      await held.read;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(fieldBox).toHaveValue('');
    expect(screen.getAllByLabelText('Acres').map((el) => (el as HTMLInputElement).value)).toEqual(['80']);
  });

  it('clears quote B\'s foreign field when a customer is picked on B before quote A\'s field read lands', async () => {
    const { quote: quoteA, product, section, item } = makeQuoteFixture('draft', 7);
    const quoteB = { ...quoteA, id: 'quote-b', quote_number: 'Q-b', header_notes: 'Quote B header', customer_id: 'customer-2' };
    const savedSection = { ...section, field_id: 'field-1' };
    const savedItem = { ...item, acres: 80 };
    const held = holdFieldReadById();
    let quoteReads = 0;
    mockFrom.mockImplementation((table: string) => (table === 'fields' ? held.fieldsChain() : buildChain({
      data: table === 'quotes'
        ? (quoteReads++ === 0 ? quoteA : quoteB)
        : table === 'quote_sections'
          ? [savedSection]
          : table === 'quote_items'
            ? [savedItem]
            : table === 'customers'
              ? [FAR_FIELD_FARM]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    })));

    renderQuoteBuilderWithQuoteSwitch(quoteA.id, quoteB.id);
    await waitFor(() => expect(held.readsById()).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('link', { name: 'Jump to quote B' }));
    await screen.findByDisplayValue('Quote B header');

    // On B the user picks another customer; A's read then lands with the original customer's field.
    await pickCustomerThenReleaseField(held);
    expect(screen.getByRole('combobox', { name: /^Field for/ })).toHaveValue('');
    expect(screen.getAllByLabelText('Acres').map((el) => (el as HTMLInputElement).value)).toEqual(['80']);
  });

  it('keeps a saved section field that now belongs to another customer when the quote is only opened (CodeRabbit, #1017)', async () => {
    const { quote, product, section, item } = makeQuoteFixture('draft', 7);
    const savedSection = { ...section, field_id: 'field-1' };
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [savedSection]
          : table === 'quote_items'
            ? [item]
            : table === 'fields'
              // The field was moved to another customer after the quote was saved.
              ? [{ id: 'field-1', field_name: 'Home Quarter', customer_id: 'customer-elsewhere', total_acres: 80, measured_acres: null, override_acres: null }]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    }));

    renderQuoteBuilder(quote.id);
    const fieldBox = await screen.findByRole('combobox', { name: /^Field for/ });
    await waitFor(() => expect(fieldBox).toHaveValue('Home Quarter'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(fieldBox).toHaveValue('Home Quarter');
  });

  it('clears the product list and blocks new lines when a reload of the products fails', async () => {
    let productsFail = false;
    let failedReads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table !== 'products') return buildChain({ data: [], error: null });
      if (!productsFail) {
        return buildChain({ data: [{ id: 'product-1', product_name: 'Alpha Herbicide', is_active: true }], error: null });
      }
      failedReads += 1;
      return buildChain({ data: null, error: { message: 'products unavailable' } });
    });
    const view = renderQuoteBuilder();
    expect(await screen.findByRole('button', { name: 'Add one' })).toBeInTheDocument();
    await waitFor(() => expect(mockFrom).toHaveBeenCalledWith('products'));
    expect(screen.queryByText(/Products failed to load/)).not.toBeInTheDocument();

    // A role change re-runs the reference load; this time the product read fails.
    productsFail = true;
    authState.role = 'sales';
    view.rerender(
      <MemoryRouter initialEntries={['/quotes/new']}>
        <Routes>
          <Route path="/quotes/new" element={<QuoteBuilder />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText(/Products failed to load\. Refresh the page before adding products or saving this quote\./)).toBeInTheDocument();
    expect(failedReads).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: 'Add one' }));
    expect(mockToast).toHaveBeenCalledWith('error', 'Products failed to load. Refresh the page before adding products.');
    // No line was added: the section still offers its first line.
    expect(screen.getByRole('button', { name: 'Add one' })).toBeInTheDocument();
  });

  it('no line can be added or priced, and nothing saved, until the products and unit conversions finish loading', async () => {
    // The product read is held open until the test releases it; until then every unit
    // would convert at a factor of 1, so the page must refuse to add, price or save.
    let releaseProducts!: (result: { data: unknown; error: unknown }) => void;
    const productsRead = new Promise<{ data: unknown; error: unknown }>((resolve) => { releaseProducts = resolve; });
    const heldChain = () => {
      const self: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'neq', 'or', 'not', 'order', 'limit', 'range', 'in', 'is']) self[m] = () => self;
      self.then = (...args: Parameters<Promise<unknown>['then']>) => productsRead.then(...args);
      self.catch = (...args: Parameters<Promise<unknown>['catch']>) => productsRead.catch(...args);
      self.finally = (...args: Parameters<Promise<unknown>['finally']>) => productsRead.finally(...args);
      return self;
    };
    mockFrom.mockImplementation((table: string) => {
      if (table === 'products') return heldChain();
      return buildChain({
        data: table === 'customers' ? [{ id: 'customer-3', farm_name: 'Far Field Farm', assigned_tier: 3, is_active: true }] : [],
        error: null,
      });
    });
    renderQuoteBuilder();

    const customerBox = await screen.findByRole('combobox', { name: 'Customer' });
    fireEvent.change(customerBox, { target: { value: 'Far' } });
    fireEvent.click(await screen.findByRole('option', { name: /Far Field Farm/ }));
    expect(customerBox).toHaveValue('Far Field Farm');

    // Adding a line is refused while the products load.
    fireEvent.click(await screen.findByRole('button', { name: 'Add one' }));
    expect(mockToast).toHaveBeenCalledWith('error', 'Products are still loading. Try again in a moment.');
    expect(screen.getByRole('button', { name: 'Add one' })).toBeInTheDocument();

    // Saving is refused too, before any save reaches the server.
    mockToast.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /Save draft/ }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Products are still loading. Try again in a moment.'));
    expect(mockRpc).not.toHaveBeenCalledWith('save_quote', expect.anything());

    // Once the products land, adding a line works.
    await act(async () => {
      releaseProducts({ data: [{ id: 'product-1', product_name: 'Alpha Herbicide', is_active: true }], error: null });
      await productsRead;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    mockToast.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Add one' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Add one' })).not.toBeInTheDocument());
    expect(mockToast).not.toHaveBeenCalledWith('error', 'Products are still loading. Try again in a moment.');
  });

  it('refuses a customer, tier or section field change while saved lines exist and products are still loading, then allows it', async () => {
    // Repricing a saved line before unit conversions load would convert at a factor of 1.
    let releaseProducts!: (result: { data: unknown; error: unknown }) => void;
    const productsRead = new Promise<{ data: unknown; error: unknown }>((resolve) => { releaseProducts = resolve; });
    const heldChain = () => {
      const self: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'neq', 'or', 'not', 'order', 'limit', 'range', 'in', 'is']) self[m] = () => self;
      self.then = (...args: Parameters<Promise<unknown>['then']>) => productsRead.then(...args);
      self.catch = (...args: Parameters<Promise<unknown>['catch']>) => productsRead.catch(...args);
      self.finally = (...args: Parameters<Promise<unknown>['finally']>) => productsRead.finally(...args);
      return self;
    };
    const product = { id: 'product-1', product_name: 'Alpha Herbicide', is_active: true, tier1_price: 10, tier2_price: 9, tier3_price: 8 };
    const quote = {
      id: 'quote-77', quote_number: 'Q-2026-0077', customer_id: null, tier: 1, valid_days: 30,
      header_notes: null, footer_notes: null, status: 'draft', is_planned: false, commission_split: null,
      created_at: RECENT_QUOTE_CREATED_AT,
    };
    const section = {
      id: 'section-1', quote_id: quote.id, section_name: 'Products', sort_order: 1, section_notes: null,
      section_header_notes: null, needed_by_date: null, field_id: null,
    };
    const item = {
      id: 'item-1', quote_id: quote.id, section_id: section.id, product_id: product.id, sort_order: 1, product,
      calc_mode: 'units_direct', total_units_needed: 1, price_per_unit: 10, price_override: null, suggested_rate: null,
      actual_rate: null, rate_unit: null, oz_per_acre: null, price_per_acre: null, acres: null, unit_size: null,
      total_price: 10, notes: null, price_unit: null,
    };
    mockFrom.mockImplementation((table: string) => {
      if (table === 'products') return heldChain();
      const data = table === 'quotes' ? quote
        : table === 'quote_sections' ? [section]
          : table === 'quote_items' ? [item]
            : table === 'customers' ? [{ id: 'customer-3', farm_name: 'Far Field Farm', assigned_tier: 3, is_active: true }]
              : table === 'fields' ? [{ id: 'field-9', field_name: 'North Forty', customer_id: null, total_acres: 40, is_active: true }]
                : [];
      return buildChain({ data, error: null });
    });
    renderQuoteBuilder(quote.id);

    // A field's acres would reprice the saved line, so the field pick waits too (CodeRabbit, #1017).
    const fieldBox = await screen.findByRole('combobox', { name: 'Field for Products' });
    fireEvent.focus(fieldBox);
    fireEvent.change(fieldBox, { target: { value: 'North' } });
    fireEvent.click(await screen.findByRole('option', { name: /North Forty/ }));
    expect(mockToast).toHaveBeenCalledWith('error', 'Products are still loading. Try again in a moment.');
    expect(fieldBox).toHaveValue('');
    mockToast.mockClear();

    const customerBox = await screen.findByRole('combobox', { name: 'Customer' });
    fireEvent.focus(customerBox);
    fireEvent.change(customerBox, { target: { value: 'Far' } });
    fireEvent.click(await screen.findByRole('option', { name: /Far Field Farm/ }));
    expect(mockToast).toHaveBeenCalledWith('error', 'Products are still loading. Try again in a moment.');
    expect(customerBox).toHaveValue('');
    const tierSelect = screen.getByDisplayValue('Tier 1');
    fireEvent.change(tierSelect, { target: { value: '2' } });
    expect(tierSelect).toHaveValue('1');

    await act(async () => {
      releaseProducts({ data: [product], error: null });
      await productsRead;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    mockToast.mockClear();
    fireEvent.focus(customerBox);
    fireEvent.change(customerBox, { target: { value: 'Far' } });
    fireEvent.click(await screen.findByRole('option', { name: /Far Field Farm/ }));
    expect(customerBox).toHaveValue('Far Field Farm');
    expect(screen.getByDisplayValue('Tier 3')).toBeInTheDocument();
    expect(mockToast).not.toHaveBeenCalledWith('error', 'Products are still loading. Try again in a moment.');
  });

  it('renders the Quote Builder heading for a new quote', async () => {
    renderQuoteBuilder();
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1, name: 'New quote' })).toBeInTheDocument();
    });
  });

  it('uses the server quote number without deriving a browser year', async () => {
    mockRpc.mockImplementation((name: string) => Promise.resolve({
      data: name === 'generate_quote_number' ? 'Q-2026-9876' : null, error: null,
    }));
    renderQuoteBuilder();
    expect(await screen.findByText('Q-2026-9876')).toBeInTheDocument();
    expect(mockFrom).not.toHaveBeenCalledWith('quotes');
  });

  it('waits for server numbering before enabling Save Draft', async () => {
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'customers' ? [{ id: 'customer-3', farm_name: 'Far Field Farm', assigned_tier: 3, is_active: true }] : [],
      error: null,
    }));
    let resolveNumber!: (result: { data: string; error: null }) => void;
    const number = new Promise<{ data: string; error: null }>((resolve) => { resolveNumber = resolve; });
    mockRpc.mockImplementation((name: string) => name === 'generate_quote_number'
      ? number : Promise.resolve({ data: null, error: null }));
    renderQuoteBuilder();
    const save = await screen.findByRole('button', { name: 'Save draft' });
    expect(save).toBeDisabled();
    expect(mockToast).not.toHaveBeenCalledWith('error', expect.stringContaining('quote number'));
    await act(async () => resolveNumber({ data: 'Q-2026-9876', error: null }));
    expect(await screen.findByText('Q-2026-9876')).toBeInTheDocument();
    // The number alone is nothing to save: Save stays disabled until the quote changes.
    expect(save).toBeDisabled();
    expect(save).toHaveAttribute('title', 'No changes to save');
    const customer = await screen.findByRole('combobox', { name: 'Customer' });
    fireEvent.change(customer, { target: { value: 'Far' } });
    fireEvent.click(await screen.findByRole('option', { name: /Far Field Farm/ }));
    await waitFor(() => expect(save).toBeEnabled());
  });

  it.each(['error', 'empty', 'blank', 'throw'])('refuses to invent a quote number after a server %s', async (failure) => {
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'customers' ? [{ id: 'customer-3', farm_name: 'Far Field Farm', assigned_tier: 3, is_active: true }] : [],
      error: null,
    }));
    mockRpc.mockImplementation((name: string) => {
      if (name !== 'generate_quote_number') return Promise.resolve({ data: null, error: null });
      if (failure === 'throw') return Promise.reject(new Error('offline'));
      return Promise.resolve({ data: failure === 'blank' ? '' : null, error: failure === 'error' ? { message: 'unavailable', code: 'P0001', details: 'number allocation refused', hint: 'retry later' } : null });
    });
    renderQuoteBuilder();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Failed to generate quote number. Use Retry quote number to try again.'));
    const customer = await screen.findByRole('combobox', { name: 'Customer' });
    fireEvent.change(customer, { target: { value: 'Far' } });
    fireEvent.click(await screen.findByRole('option', { name: /Far Field Farm/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save draft' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'A quote number could not be confirmed. Use Retry quote number to try again.'));
    expect(mockFrom).not.toHaveBeenCalledWith('quotes');
    expect(screen.queryByText(/^Q-\d{4}-\d+$/)).not.toBeInTheDocument();
    expect(mockRpc).not.toHaveBeenCalledWith('save_quote', expect.anything());
    if (failure === 'error') {
      expect(mockSentryCaptureException).toHaveBeenCalledWith(expect.objectContaining({
        message: 'unavailable', code: 'P0001', details: 'number allocation refused', hint: 'retry later',
      }), { extra: expect.objectContaining({
        context: 'generate_quote_number', code: 'P0001', details: 'number allocation refused', hint: 'retry later',
      }) });
    }
  });

  it('keeps a confirmed new-quote number when a role change reloads reference data', async () => {
    mockFrom.mockImplementation(() => buildChain({ data: [], error: null }));
    mockRpc.mockImplementation((name: string) => Promise.resolve({
      data: name === 'generate_quote_number' ? 'Q-2026-9876' : null, error: null,
    }));
    const view = renderQuoteBuilder();
    expect(await screen.findByText('Q-2026-9876')).toBeInTheDocument();
    const productReads = () => mockFrom.mock.calls.filter(([table]) => table === 'products').length;
    const readsBefore = productReads();

    authState.role = 'sales';
    view.rerender(
      <MemoryRouter initialEntries={['/quotes/new']}>
        <Routes>
          <Route path="/quotes/new" element={<QuoteBuilder />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(productReads()).toBeGreaterThan(readsBefore));
    expect(screen.getByText('Q-2026-9876')).toBeInTheDocument();
    expect(mockRpc.mock.calls.filter(([name]) => name === 'generate_quote_number')).toHaveLength(1);
  });

  it('retries a failed quote number without clearing the form', async () => {
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'customers' ? [{ id: 'customer-3', farm_name: 'Far Field Farm', assigned_tier: 3, is_active: true }] : [],
      error: null,
    }));
    let numberAvailable = false;
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'generate_quote_number' && !numberAvailable
      ? { data: null, error: { message: 'unavailable' } }
      : { data: name === 'generate_quote_number' ? 'Q-2026-9876' : null, error: null }));
    renderQuoteBuilder();
    const retry = await screen.findByRole('button', { name: 'Retry quote number' });
    const customer = await screen.findByRole('combobox', { name: 'Customer' });
    fireEvent.change(customer, { target: { value: 'Far' } });
    fireEvent.click(await screen.findByRole('option', { name: /Far Field Farm/ }));
    numberAvailable = true;
    fireEvent.click(retry);
    expect(await screen.findByText('Q-2026-9876')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry quote number' })).not.toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Customer' })).toHaveValue('Far Field Farm');
  });

  it('opens the exact receipt-proven order after a changed draw intent', async () => {
    const priorOrderId = '99999999-9999-9999-9999-999999999999';
    const { quote } = configureDrawDownFixture({
      message: 'IDEMPOTENCY_INTENT_MISMATCH',
      details: JSON.stringify({
        operation: 'draw_down_quote',
        result: { order_id: priorOrderId, order_number: 'O-EXISTING' },
      }),
    });

    await submitOneUnitDraw(quote.id);

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith(`/orders/${priorOrderId}`));
    expect(mockResetIdempotencyKey).toHaveBeenCalledTimes(1);
    expect(mockToast).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('already created an order'),
    );
    expect(screen.queryByRole('dialog', { name: 'Draw from booking' })).not.toBeInTheDocument();
  });

  it('sends the operator to Orders when a changed-intent receipt cannot be opened', async () => {
    const fixture = configureDrawDownFixture({
      message: 'IDEMPOTENCY_INTENT_MISMATCH',
      details: JSON.stringify({ operation: 'draw_down_quote', result: null }),
    });

    await submitOneUnitDraw(fixture.quote.id);

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('prior outcome could not be opened'),
    ));
    expect(mockToast).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('Check Orders for this booking before drawing again'),
    );
    expect(mockToast).not.toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('booking balance was reloaded; try again'),
    );
    expect(mockResetIdempotencyKey).toHaveBeenCalledTimes(1);
    expect(mockNavigate).not.toHaveBeenCalledWith(expect.stringMatching(/^\/orders\//));
    expect(screen.queryByRole('dialog', { name: 'Draw from booking' })).not.toBeInTheDocument();
  });

  // S14 (KI-11): the reply to Partial Order is lost after the server made the order, and the rep
  // reloads. The in-memory key is gone, so a fresh tap would make a second order. The screen keeps
  // the unconfirmed draw in this tab and offers to finish it with its original key.
  describe('a lost Partial Order reply, then a reload', () => {
    const drawCalls = () => mockRpc.mock.calls
      .filter(([name]) => name === 'draw_down_quote')
      .map(([, args]) => args as { p_idempotency_key: string; p_draws: unknown[] });

    async function reloadAndOpenDraw(quoteId: string) {
      cleanup();
      // A reload loses the hook's memory: a fresh key would be minted for this booking.
      quoteIdempotencyState.bump(quoteId);
      renderQuoteBuilder(quoteId);
      const createOrderButton = await screen.findByRole('button', { name: 'Draw from booking' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await waitFor(() => expect(dirtyStates[dirtyStates.length - 1]).toBe(false));
      fireEvent.click(createOrderButton);
      fireEvent.click(await screen.findByRole('menuitem', { name: /Choose amounts/ }));
      return screen.findByRole('dialog', { name: 'Draw from booking' });
    }

    it('finishes the unconfirmed draw with its original key, so it is made once', async () => {
      const fixture = configureDrawDownFixture({ message: 'Failed to fetch' });
      await submitOneUnitDraw(fixture.quote.id);
      await waitFor(() => expect(drawCalls()).toHaveLength(1));
      const first = drawCalls()[0];

      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'draw_down_quote'
        ? { data: { status: 'created', order_id: 'order-1', order_number: 'ORD-1', fully_drawn: false }, error: null }
        : { data: null, error: null }));
      const dialog = await reloadAndOpenDraw(fixture.quote.id);
      expect(await within(dialog).findByText(/got no reply/)).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Finish it' }));

      await waitFor(() => expect(drawCalls()).toHaveLength(2));
      expect(drawCalls()[1].p_idempotency_key).toBe(first.p_idempotency_key);
      expect(drawCalls()[1].p_draws).toEqual(first.p_draws);
      await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/orders/order-1'));
      expect(sessionStorage.length).toBe(0);
    });

    it('offers nothing to finish after a confirmed draw', async () => {
      const fixture = configureDrawDownFixture({ message: 'unused' });
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'draw_down_quote'
        ? { data: { status: 'created', order_id: 'order-1', order_number: 'ORD-1', fully_drawn: false }, error: null }
        : { data: null, error: null }));
      await submitOneUnitDraw(fixture.quote.id);
      await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/orders/order-1'));

      const dialog = await reloadAndOpenDraw(fixture.quote.id);
      await within(dialog).findByRole('spinbutton');
      expect(within(dialog).queryByText(/got no reply/)).not.toBeInTheDocument();
      expect(within(dialog).queryByRole('button', { name: 'Finish it' })).not.toBeInTheDocument();
    });

    it('forgets the unconfirmed draw once the server refuses its key', async () => {
      const fixture = configureDrawDownFixture({ message: 'IDEMPOTENCY_ACTOR_MISMATCH' });
      await submitOneUnitDraw(fixture.quote.id);
      await waitFor(() => expect(mockResetIdempotencyKey).toHaveBeenCalled());
      expect(sessionStorage.length).toBe(0);
    });

    it('keeps the draw for a hand check when the server refuses its receipt', async () => {
      const fixture = configureDrawDownFixture({ message: 'IDEMPOTENCY_RESULT_INVALID' });
      await submitOneUnitDraw(fixture.quote.id);
      await waitFor(() => expect(mockResetIdempotencyKey).toHaveBeenCalled());
      expect(sessionStorage.length).toBe(2); // the kept draw and its booking version (KI-190)

      const dialog = await reloadAndOpenDraw(fixture.quote.id);
      expect(await within(dialog).findByRole('button', { name: 'I checked' })).toBeInTheDocument();
      expect(within(dialog).queryByRole('button', { name: 'Finish it' })).not.toBeInTheDocument();
    });

    it('does not send a draw when the browser cannot keep its safety note', async () => {
      const fixture = configureDrawDownFixture({ message: 'Failed to fetch' });
      const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
      await submitOneUnitDraw(fixture.quote.id);
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('could not keep a safety note')));
      expect(drawCalls()).toHaveLength(0);
      setItem.mockRestore();
    });

    it('keeps an earlier lost draw when a later retry is refused before its receipt is read', async () => {
      const fixture = configureDrawDownFixture({ message: 'Failed to fetch' });
      await submitOneUnitDraw(fixture.quote.id);
      await waitFor(() => expect(drawCalls()).toHaveLength(1));

      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'draw_down_quote'
        ? { data: null, error: { code: 'P0001', message: 'DRAW_DOWN_CUTOVER_IN_PROGRESS' } }
        : { data: null, error: null }));
      let dialog = await reloadAndOpenDraw(fixture.quote.id);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Finish it' }));
      await waitFor(() => expect(drawCalls()).toHaveLength(2));
      await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Finish it' })).not.toBeDisabled());
      expect(sessionStorage.length).toBe(2); // the kept draw and its booking version (KI-190)

      dialog = await reloadAndOpenDraw(fixture.quote.id);
      expect(await within(dialog).findByText(/got no reply/)).toBeInTheDocument();
    });

    it('will not finish a draw older than the server keeps its receipt', async () => {
      const fixture = configureDrawDownFixture({ message: 'Failed to fetch' });
      await submitOneUnitDraw(fixture.quote.id);
      await waitFor(() => expect(drawCalls()).toHaveLength(1));

      const dialog = await reloadAndOpenDraw(fixture.quote.id);
      const finish = await within(dialog).findByRole('button', { name: 'Finish it' });
      const stored = JSON.parse(sessionStorage.getItem(sessionStorage.key(0)!)!);
      sessionStorage.setItem(sessionStorage.key(0)!, JSON.stringify({ ...stored, sentAt: stored.sentAt - 24 * 60 * 60 * 1000 - 1 }));
      fireEvent.click(finish);

      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('can no longer be finished safely')));
      expect(drawCalls()).toHaveLength(1);
      expect(within(dialog).queryByRole('button', { name: 'Finish it' })).not.toBeInTheDocument();

      // A new draw is refused too, until the rep says they checked the booking's orders.
      fireEvent.change(await within(dialog).findByRole('spinbutton'), { target: { value: '1' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create order' }));
      await waitFor(() => expect(mockToast.mock.calls.filter(([, text]) => String(text).includes('can no longer be finished safely'))).toHaveLength(2));
      expect(drawCalls()).toHaveLength(1);
      fireEvent.click(within(dialog).getByRole('button', { name: 'I checked' }));
      expect(sessionStorage.length).toBe(0);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create order' }));
      await waitFor(() => expect(drawCalls()).toHaveLength(2));
      expect(drawCalls()[1].p_idempotency_key).not.toBe(drawCalls()[0].p_idempotency_key);
    });

    it('offers nothing to finish after the server clearly refused the draw', async () => {
      const fixture = configureDrawDownFixture({ code: 'P0001', message: 'BOOKING_OVERDRAWN: only 5 gal left' });
      await submitOneUnitDraw(fixture.quote.id);
      await waitFor(() => expect(drawCalls()).toHaveLength(1));
      await waitFor(() => expect(sessionStorage.length).toBe(0));

      const dialog = await reloadAndOpenDraw(fixture.quote.id);
      await within(dialog).findByRole('spinbutton');
      expect(within(dialog).queryByText(/got no reply/)).not.toBeInTheDocument();
    });
  });

  it('maps a malformed draw product to a governed operator error', async () => {
    const fixture = configureDrawDownFixture({ message: 'BOOKING_PRODUCT_INVALID: draw product id must be a UUID' });

    await submitOneUnitDraw(fixture.quote.id);

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error',
      'A draw line has an invalid product reference. Refresh the booking and try again.',
    ));
  });

  it('retires another actor retry and reloads the booking balance in the open modal', async () => {
    const fixture = configureDrawDownFixture({ message: 'IDEMPOTENCY_ACTOR_MISMATCH' });

    await submitOneUnitDraw(fixture.quote.id);

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('belongs to another signed-in user'),
    ));
    expect(mockResetIdempotencyKey).toHaveBeenCalledTimes(1);
    expect(fixture.quoteItemReads()).toBeGreaterThanOrEqual(3);
    const dialog = screen.getByRole('dialog', { name: 'Draw from booking' });
    expect(within(dialog).getByRole('spinbutton')).toHaveValue(null);
    expect(mockNavigate).not.toHaveBeenCalledWith(expect.stringMatching(/^\/orders\//));
  });

  it('does not claim the booking balance reloaded when mismatch recovery reads fail', async () => {
    const fixture = configureDrawDownFixture(
      { message: 'IDEMPOTENCY_ACTOR_MISMATCH' },
      { failRecoveryLoad: true },
    );

    await submitOneUnitDraw(fixture.quote.id);

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('booking balance could not be reloaded'),
    ));
    expect(mockToast).not.toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('booking balance was reloaded'),
    );
    expect(mockResetIdempotencyKey).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: 'Draw from booking' })).not.toBeInTheDocument();
  });

  // Item 10 (Mason 2026-10-26/27): a customer may take more than is left on a booking. The rep
  // sees how much over, the booked and today's price, and chooses (today's by default); the extra
  // becomes its own order (20261029110000).
  describe('taking more than is left on a booking', () => {
    async function openDrawAndEnter(qty: string, { booked, drawn }: { booked?: number; drawn?: number } = {}) {
      const fixture = configureDrawDownFixture({ message: 'unused' });
      // Today's tier price rose to $11.00 after the booking at $10.00.
      const product = { ...fixture.product, tier1_price: 11 };
      mockFrom.mockImplementation((table: string) => buildChain({
        data: table === 'quotes' ? fixture.quote
          : table === 'quote_sections' ? [fixture.section]
          : table === 'quote_items' ? [{ ...fixture.item, product, total_units_needed: booked ?? fixture.item.total_units_needed }]
          : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
          : table === 'products' ? [product]
          : table === 'quote_product_draws' && drawn != null ? [{ product_id: product.id, quantity_drawn: drawn }]
          : [],
        error: null,
      }));
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'draw_down_quote'
        ? { data: { status: 'created', order_id: 'order-1', order_number: 'ORD-1', fully_drawn: true,
            extra_order_id: 'order-2', extra_order_number: 'ORD-2' }, error: null }
        : { data: null, error: null }));
      renderQuoteBuilder(fixture.quote.id);
      const createOrderButton = await screen.findByRole('button', { name: 'Draw from booking' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await waitFor(() => expect(dirtyStates[dirtyStates.length - 1]).toBe(false));
      fireEvent.click(createOrderButton);
      fireEvent.click(await screen.findByRole('menuitem', { name: /Choose amounts/ }));
      const dialog = await screen.findByRole('dialog', { name: 'Draw from booking' });
      fireEvent.change(await within(dialog).findByRole('spinbutton'), { target: { value: qty } });
      return dialog;
    }
    function sentDraws() {
      const call = mockRpc.mock.calls.find(([name]) => name === 'draw_down_quote');
      return (call?.[1] as { p_draws: unknown[] }).p_draws;
    }

    it('shows how much over, both prices, and defaults to today’s price', async () => {
      const dialog = await openDrawAndEnter('3');
      expect(within(dialog).getByText(/1 gal over the booking/)).toBeInTheDocument();
      expect(within(dialog).getByText(/Booked \$10\.00/)).toBeInTheDocument();
      expect(within(dialog).getByText(/today \$11\.00/)).toBeInTheDocument();
      expect(within(dialog).getByRole('radio', { name: /Today's price/ })).toBeChecked();

      fireEvent.click(within(dialog).getByRole('button', { name: 'Create order' }));
      await waitFor(() => expect(sentDraws()).toEqual([{ product_id: 'product-1', quantity: 3, extra_price: 'today' }]));
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', expect.stringContaining('ORD-2')));
    });

    // KI-190: Partial Order draws against the booking the rep reviewed, like Whole Convert.
    it('sends the booking version this screen showed', async () => {
      const dialog = await openDrawAndEnter('1');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create order' }));
      await waitFor(() => {
        const call = mockRpc.mock.calls.find(([name]) => name === 'draw_down_quote');
        expect((call?.[1] as { p_expected_row_version?: unknown }).p_expected_row_version).toBe(7);
      });
    });

    it('a booking that changed since it was opened is refused: nothing ordered, reload asked', async () => {
      const dialog = await openDrawAndEnter('1');
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'draw_down_quote'
        ? { data: null, error: { code: 'P0001', message: 'QUOTE_STALE_WRITE: this booking changed since you opened it' } }
        : { data: null, error: null }));
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create order' }));
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning', expect.stringContaining('changed since you opened it')));
      expect(mockToast).not.toHaveBeenCalledWith('success', expect.anything());
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Draw from booking' })).not.toBeInTheDocument());
      expect(await screen.findByText('Reload this quote before saving?')).toBeInTheDocument();
    });

    it('refuses locally when the booking moved on between loading this screen and opening the dialog', async () => {
      const fixture = configureDrawDownFixture({ message: 'unused' });
      const tables = (quote: unknown) => (table: string) => buildChain({
        data: table === 'quotes' ? quote
          : table === 'quote_sections' ? [fixture.section]
          : table === 'quote_items' ? [fixture.item]
          : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
          : table === 'products' ? [fixture.product]
          : [],
        error: null,
      });
      mockFrom.mockImplementation(tables(fixture.quote));
      renderQuoteBuilder(fixture.quote.id);
      const createOrderButton = await screen.findByRole('button', { name: 'Draw from booking' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await waitFor(() => expect(dirtyStates[dirtyStates.length - 1]).toBe(false));
      // Another rep drew from the booking: the database is now at version 8, this screen at 7.
      mockFrom.mockImplementation(tables({ ...fixture.quote, row_version: 8 }));
      fireEvent.click(createOrderButton);
      fireEvent.click(await screen.findByRole('menuitem', { name: /Choose amounts/ }));
      const dialog = await screen.findByRole('dialog', { name: 'Draw from booking' });
      fireEvent.change(await within(dialog).findByRole('spinbutton'), { target: { value: '1' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create order' }));
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning', expect.stringContaining('changed since you opened it')));
      expect(mockRpc.mock.calls.some(([name]) => name === 'draw_down_quote')).toBe(false);
      expect(await screen.findByText('Reload this quote before saving?')).toBeInTheDocument();
    });

    it('Send all remaining fills each line with what is left; Create order still sends it', async () => {
      const dialog = await openDrawAndEnter('', { booked: 5, drawn: 1.5 });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Send all remaining' }));
      expect(within(dialog).getByRole('spinbutton', { name: 'Quantity to draw for Product' })).toHaveValue(3.5);
      // Filling sends nothing by itself: the rep confirms with the window's own button.
      expect(mockRpc.mock.calls.some(([name]) => name === 'draw_down_quote')).toBe(false);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create order' }));
      await waitFor(() => expect(sentDraws()).toEqual([{ product_id: 'product-1', quantity: 3.5 }]));
    });

    it('a ?draw=1 link opens the draw window by itself and drops the flag', async () => {
      const fixture = configureDrawDownFixture({ message: 'unused' });
      render(
        <MemoryRouter initialEntries={[`/quotes/${fixture.quote.id}?draw=1`]}>
          <Routes><Route path="/quotes/:id" element={<QuoteBuilder />} /></Routes>
        </MemoryRouter>,
      );
      const dialog = await screen.findByRole('dialog', { name: 'Draw from booking' });
      expect(await within(dialog).findByRole('spinbutton', { name: 'Quantity to draw for Product' })).toHaveValue(null);
      expect(mockNavigate).toHaveBeenCalledWith({ pathname: `/quotes/${fixture.quote.id}`, search: '' }, { replace: true });
      expect(mockRpc.mock.calls.some(([name]) => name === 'draw_down_quote')).toBe(false);
    });

    it('sends the booked price when the rep picks it', async () => {
      const dialog = await openDrawAndEnter('3');
      fireEvent.click(within(dialog).getByRole('radio', { name: /Booked price/ }));
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create order' }));
      await waitFor(() => expect(sentDraws()).toEqual([{ product_id: 'product-1', quantity: 3, extra_price: 'booked' }]));
    });

    // S02: bookings are saved to 0.01, so a draw of 333.333 would leave 0.001 that nothing can draw.
    it('refuses a quantity with more than 2 decimal places before sending', async () => {
      const dialog = await openDrawAndEnter('1.555');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create order' }));
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('at most 2 decimal places')));
      expect(mockRpc.mock.calls.some(([name]) => name === 'draw_down_quote')).toBe(false);
    });

    it('sends a quantity in whole hundredths', async () => {
      const dialog = await openDrawAndEnter('1.55');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create order' }));
      await waitFor(() => expect(sentDraws()).toEqual([{ product_id: 'product-1', quantity: 1.55 }]));
    });

    // S02's closing draw: 50 - (16.67 + 16.67) is 16.659999999999997 in floats, which showed as the
    // amount left and made a typed 16.66 look 3.55e-15 over the booking.
    it('shows what is left in whole hundredths and treats the exact closing draw as not over', async () => {
      const dialog = await openDrawAndEnter('16.66', { booked: 50, drawn: 33.34 });
      expect(within(dialog).getByText('16.66 gal')).toBeInTheDocument();
      expect(within(dialog).queryByText(/over the booking/)).not.toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create order' }));
      await waitFor(() => expect(sentDraws()).toEqual([{ product_id: 'product-1', quantity: 16.66 }]));
    });

    it('a draw within what is left sends no price choice and shows no over line', async () => {
      const dialog = await openDrawAndEnter('1');
      expect(within(dialog).queryByText(/over the booking/)).not.toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create order' }));
      await waitFor(() => expect(sentDraws()).toEqual([{ product_id: 'product-1', quantity: 1 }]));
    });
  });

  it('shows loading skeleton while fetching data for existing quote', () => {
    mockFrom.mockImplementation(() => buildPendingChain());
    mockRpc.mockImplementation(() => new Promise(() => {}));
    renderQuoteBuilder('quote-123');
    const skeletons = document.querySelectorAll('.animate-pulse');
    expect(skeletons.length).toBeGreaterThan(0);
  });

  it('renders customer select dropdown', async () => {
    renderQuoteBuilder();
    await waitFor(() => {
      expect(screen.getByPlaceholderText('Select a customer...')).toBeInTheDocument();
    });
  });

  it('shows Save Draft button', async () => {
    renderQuoteBuilder();
    await waitFor(() => {
      expect(screen.getByText('Save draft')).toBeInTheDocument();
    });
  });

  it('renders breadcrumbs with Quotes link and New Quote', async () => {
    renderQuoteBuilder();
    await waitFor(() => {
      expect(screen.getByText('Quotes')).toBeInTheDocument();
      expect(within(screen.getByRole('navigation', { name: 'Breadcrumb' })).getByText('New quote')).toBeInTheDocument();
    });
  });

  it('lists legacy-format saved versions instead of hiding the quote history', async () => {
    const { quote, product, section, item } = makeQuoteFixture('sent', 7);
    // The exact shape of the rows that exist in production: written by the original frontend
    // writer, with the quote fields at the top level and no `quote` key. The strict snapshot
    // validator cannot read these, and dropping them used to remove the Versions button
    // entirely from any quote whose saved versions were all in this shape.
    const legacySnapshot = {
      quote_number: 'Q-version-test',
      customer_id: 'customer-1',
      customer_name: 'Farm',
      tier: 1,
      valid_days: 30,
      header_notes: null,
      footer_notes: null,
      commission_split: null,
      totals: { total_price: 1234 },
      sections: [],
    };
    const legacyRow = (id: string, versionNumber: number, sentAt: string) => ({
      id,
      quote_id: quote.id,
      version_number: versionNumber,
      sent_by: 'profile-1',
      sent_at: sentAt,
      sent_method: null,
      snapshot_data: legacySnapshot,
      pdf_url: null,
      notes: null,
      restore_trusted_at: null,
    });
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', email: 'grower@example.com', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [product]
                : table === 'quote_versions'
                  ? [
                      legacyRow('version-2', 2, '2026-03-16T15:43:15.915Z'),
                      legacyRow('version-1', 1, '2026-03-16T15:42:47.023Z'),
                    ]
                  : [],
      error: null,
    }));

    renderQuoteBuilder(quote.id);

    fireEvent.click(await screen.findByRole('tab', { name: /^History/ }));

    // Both rows are listed, and neither claims an item count or a total — those could only
    // come from a snapshot this build has already refused to read.
    expect(await screen.findAllByText(/Saved in an older format/)).toHaveLength(2);
    expect(screen.getByText('v1')).toBeInTheDocument();
    expect(screen.getByText('v2')).toBeInTheDocument();

    // The old behaviour warned the operator on every single load and reported to Sentry.
    // A legacy snapshot is expected historical data, not an incident.
    expect(mockToast).not.toHaveBeenCalledWith('warning', expect.stringContaining('could not be displayed'));
    expect(mockSentryCaptureMessage).not.toHaveBeenCalled();

    // Listing a row must not make it actionable: an unreadable snapshot can reach neither the
    // compare view nor restore. Without this, adding an onClick to the row would still pass.
    const legacyRowNode = screen.getAllByText(/Saved in an older format/)[0].closest('div')?.parentElement;
    expect(legacyRowNode).toBeTruthy();
    expect(legacyRowNode).not.toHaveAttribute('role');
    expect(legacyRowNode).not.toHaveAttribute('tabindex');
    fireEvent.click(legacyRowNode!);
    expect(screen.queryByRole('button', { name: /Restore/i })).not.toBeInTheDocument();
  });

  it('keeps version history in saved order when a newer version is unreadable', async () => {
    // Codex on #592: the page rendered every readable version and then every unreadable one, so
    // a quote whose NEWEST version is unreadable displayed it underneath the older readable
    // ones — v2, v1, v3 — and the history claimed an order the data does not have.
    const { quote, product, section, item } = makeQuoteFixture('sent', 7);
    const versionRow = (
      id: string,
      versionNumber: number,
      sentAt: string,
      snapshotData: unknown,
    ) => ({
      id,
      quote_id: quote.id,
      version_number: versionNumber,
      sent_by: 'profile-1',
      sent_at: sentAt,
      sent_method: null,
      snapshot_data: snapshotData,
      pdf_url: null,
      notes: null,
      restore_trusted_at: null,
    });
    // The legacy shape the strict validator refuses: quote fields at the top level, no `quote` key.
    const unreadableSnapshot = {
      quote_number: 'Q-version-order',
      customer_id: 'customer-1',
      customer_name: 'Farm',
      tier: 1,
      valid_days: 30,
      header_notes: null,
      footer_notes: null,
      commission_split: null,
      totals: { total_price: 4321 },
      sections: [],
    };
    const readableSnapshot = (totalPrice: number) => ({
      quote: {
        quote_number: 'Q-version-order',
        customer_id: 'customer-1',
        tier: 1,
        status: 'sent',
        total_price: totalPrice,
        total_cost: 0,
        total_profit: totalPrice,
        total_margin_pct: 100,
        valid_days: 30,
        expires_at: null,
        header_notes: null,
        footer_notes: null,
        is_planned: false,
        commission_split: null,
      },
      sections: [],
    });

    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', email: 'grower@example.com', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [product]
                : table === 'quote_versions'
                  // The server returns one version_number-descending sequence; the newest is the
                  // one this build cannot read.
                  ? [
                      versionRow('version-3', 3, '2026-03-16T15:44:00.000Z', unreadableSnapshot),
                      versionRow('version-2', 2, '2026-03-16T15:43:00.000Z', readableSnapshot(200)),
                      versionRow('version-1', 1, '2026-03-16T15:42:00.000Z', readableSnapshot(100)),
                    ]
                  : [],
      error: null,
    }));

    renderQuoteBuilder(quote.id);

    fireEvent.click(await screen.findByRole('tab', { name: /^History/ }));

    // Guard the fixture: if all three landed in one bucket the ordering claim would be vacuous.
    expect(await screen.findByText(/Saved in an older format/)).toBeInTheDocument();
    expect(screen.getAllByText(/Saved in an older format/)).toHaveLength(1);

    expect(screen.getAllByText(/^v\d+$/).map((node) => node.textContent))
      .toEqual(['v3', 'v2', 'v1']);
  });

  it('reports an unreadable version the server stamped as restorable instead of calling it old', async () => {
    // restore_trusted_at is set only by the current writer, so a row carrying it should always
    // parse. One that does not is corruption or writer/validator drift — the user sees the same
    // "unavailable" either way, so the alarm has to fire on our side.
    const { quote, product, section, item } = makeQuoteFixture('sent', 7);
    const unreadableTrustedRow = {
      id: 'version-9',
      quote_id: quote.id,
      version_number: 9,
      sent_by: 'profile-1',
      sent_at: '2026-09-06T10:00:00.000Z',
      sent_method: null,
      snapshot_data: { quote_number: 'Q-drift', totals: { total_price: 10 }, sections: [] },
      pdf_url: null,
      notes: null,
      restore_trusted_at: '2026-09-06T10:00:01.000Z',
    };
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', email: 'grower@example.com', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [product]
                : table === 'quote_versions'
                  ? [unreadableTrustedRow]
                  : [],
      error: null,
    }));

    renderQuoteBuilder(quote.id);

    fireEvent.click(await screen.findByRole('tab', { name: /^History/ }));

    expect(await screen.findByText('Details unavailable')).toBeInTheDocument();
    // Calling it an older format would be a guess: the server says this row is current.
    expect(screen.queryByText(/Saved in an older format/)).not.toBeInTheDocument();
    expect(mockSentryCaptureMessage).toHaveBeenCalledWith(
      'server-trusted quote version failed snapshot validation',
      expect.objectContaining({ level: 'error' }),
    );
  });

  it('handles quote not found gracefully when editing invalid ID', async () => {
    mockFrom.mockImplementation(() => buildChain({ data: null, error: null }));
    renderQuoteBuilder('nonexistent-id');
    await waitFor(() => {
      expect(mockToast).toHaveBeenCalledWith('error', 'Quote not found');
    });
    expect(mockNavigate).toHaveBeenCalledWith('/quotes');
  });

  it('renders the commission split editor', async () => {
    renderQuoteBuilder();
    await waitFor(() => {
      expect(screen.getByTestId('commission-split-editor')).toBeInTheDocument();
    });
  });

  it('loads and renders the real Product family on a persisted quote row', async () => {
    const product = {
      id: '11111111-1111-4111-8111-111111111111',
      product_name: 'Exact Product',
      sku: 'SKU-EXACT',
      is_active: true,
      inventory_unit: 'gal',
      packaging_variant: '2 x 2.5 gal',
      return_policy: 'returnable',
      is_full_tote_only: false,
      product_family: { name: 'Family Alpha' },
    };
    const quote = {
      id: 'quote-123',
      quote_number: 'Q-2026-0123',
      customer_id: null,
      tier: 1,
      valid_days: 30,
      header_notes: null,
      footer_notes: null,
      status: 'draft',
      is_planned: false,
      commission_split: null,
      created_at: RECENT_QUOTE_CREATED_AT,
    };
    const section = {
      id: 'section-1',
      quote_id: quote.id,
      section_name: 'Products',
      sort_order: 1,
      section_notes: null,
      section_header_notes: null,
      needed_by_date: null,
      field_id: null,
    };
    const item = {
      id: 'item-1',
      quote_id: quote.id,
      section_id: section.id,
      product_id: product.id,
      sort_order: 1,
      product,
      calc_mode: 'units_direct',
      total_units_needed: 1,
      price_per_unit: 1000,
      price_override: null,
      current_cost: 700,
      suggested_rate: null,
      actual_rate: null,
      rate_unit: null,
      oz_per_acre: null,
      price_per_acre: null,
      acres: null,
      unit_size: null,
      profit: 300,
      total_price: 1000,
      net_margin: 30,
      notes: null,
      price_unit: null,
    };
    const quoteItemSelects: unknown[] = [];

    mockFrom.mockImplementation((table: string) => {
      const data = table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'products'
              ? [product]
              : [];
      return buildChain(
        { data, error: null },
        table === 'quote_items' ? (columns) => quoteItemSelects.push(columns) : undefined,
      );
    });

    renderQuoteBuilder(quote.id);

    expect(await screen.findByText('SKU-EXACT · Family Alpha · 2 x 2.5 gal')).toBeInTheDocument();
    expect(screen.getByText('Return: returnable')).toBeInTheDocument();
    expect(quoteItemSelects).toContain(`${QUOTE_ITEM_COLUMNS}, product:products(${PRODUCT_COLUMNS}, product_family:product_families(name))`);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('preserves a stale edit until Reload Quote replaces it and sends the refreshed version on the next save', async () => {
    const quote = { id: 'quote-stale', quote_number: 'Q-stale', customer_id: 'customer-1', customer: QUOTE_FIXTURE_CUSTOMER, tier: 1, valid_days: 30, header_notes: 'Original header', footer_notes: '', status: 'draft', is_planned: false, commission_split: { splits: [] }, row_version: 7, created_at: RECENT_QUOTE_CREATED_AT };
    const reloadedQuote = { ...quote, header_notes: 'Newer header', row_version: 8 };
    const product = { id: 'product-1', product_name: 'Product', is_active: true, current_cost: 6, tier1_price: 10, unit_size: 'gal', inventory_unit: 'gal' };
    const section = { id: 'section-1', quote_id: quote.id, section_name: 'Products', confidence: 'maybe', sort_order: 0, section_notes: null, section_header_notes: null, needed_by_date: null, field_id: null };
    const item = { id: 'item-1', quote_id: quote.id, section_id: section.id, product_id: product.id, sort_order: 0, product, calc_mode: 'units_direct', total_units_needed: 2, price_per_unit: 10, price_override: null, current_cost: 6, suggested_rate: null, actual_rate: null, rate_unit: null, oz_per_acre: null, price_per_acre: null, acres: null, unit_size: 'gal', profit: 8, total_price: 20, net_margin: 40, notes: null, price_unit: null };
    let quoteReads = 0;
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? (++quoteReads <= 2 ? quote : reloadedQuote) : table === 'quote_sections' ? [section] : table === 'quote_items' ? [item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [product] : [], error: null }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote' ? { data: null, error: { message: 'QUOTE_STALE_WRITE' } } : { data: null, error: null }));
    renderQuoteBuilder(quote.id);
    const header = await screen.findByDisplayValue('Original header');
    fireEvent.change(header, { target: { value: 'Unsaved header edit' } });
    fireEvent.click(screen.getByText('Save draft'));
    expect(await screen.findByText('Reload Quote')).toBeInTheDocument();
    expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
      p_quote_payload: expect.objectContaining({ row_version_expected: 7, header_notes: 'Unsaved header edit' }),
    }));
    const readsBeforeKeepEditing = quoteReads;
    fireEvent.click(screen.getByText('Keep editing'));
    await waitFor(() => expect(screen.queryByText('Reload Quote')).not.toBeInTheDocument());
    expect((screen.getByDisplayValue('Unsaved header edit') as HTMLTextAreaElement).value).toBe('Unsaved header edit');
    expect(quoteReads).toBe(readsBeforeKeepEditing);

    fireEvent.click(screen.getByText('Save draft'));
    await screen.findByText('Reload Quote');
    fireEvent.click(screen.getByText('Reload Quote'));
    await waitFor(() => expect((screen.getByDisplayValue('Newer header') as HTMLTextAreaElement).value).toBe('Newer header'));
    expect(screen.queryByText('Reload Quote')).not.toBeInTheDocument();
    await waitFor(() => expect(dirtyStates[dirtyStates.length - 1]).toBe(false));
    await makeAnEdit();
    fireEvent.click(screen.getByText('Save draft'));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
      p_quote_payload: expect.objectContaining({ row_version_expected: 8, header_notes: 'Newer header' }),
    })));
  });

  // save_quote refuses QUOTE_ITEM_AMBIGUOUS_COST when a saved quote holds two
  // lines of one product and the save does not say which line is which.
  it('names every saved line on each save so two lines of one product keep their own costs', async () => {
    const { quote, product, section, item } = makeQuoteFixture('draft', 7);
    const secondLine = { ...item, id: 'item-2', sort_order: 1, total_units_needed: 5, total_price: 50, profit: 20 };
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? quote : table === 'quote_sections' ? [section] : table === 'quote_items' ? [item, secondLine] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [product] : [], error: null }));
    let saves = 0;
    mockRpc.mockImplementation((name: string, args: { p_sections?: Array<{ items: Array<{ client_key: string }> }> }) => {
      if (name !== 'save_quote') return Promise.resolve({ data: null, error: null });
      saves += 1;
      // Mint visibly new ids so the next save can only send them if the page installed this map.
      const itemIds = Object.fromEntries((args.p_sections ?? []).flatMap((s) => s.items)
        .map((line, index) => [line.client_key, `saved-${saves}-${index}`]));
      return Promise.resolve({ data: { status: 'saved', quote_id: quote.id, row_version: 7 + saves, item_ids: itemIds }, error: null });
    });
    const sentLines = (call: number) => (mockRpc.mock.calls.filter(([name]) => name === 'save_quote')[call][1] as {
      p_sections: Array<{ items: Array<{ id: string | null; client_key: string; product_id: string }> }>;
    }).p_sections.flatMap((s) => s.items);

    renderQuoteBuilder(quote.id);
    const header = await screen.findByDisplayValue('Version test header');
    fireEvent.change(header, { target: { value: 'First edit' } });
    fireEvent.click(screen.getByText('Save draft'));
    await waitFor(() => expect(saves).toBe(1));
    const first = sentLines(0);
    expect(first.map((line) => line.id)).toEqual(['item-1', 'item-2']);
    expect(first.every((line) => line.product_id === product.id && line.client_key)).toBe(true);
    await waitFor(() => expect(dirtyStates[dirtyStates.length - 1]).toBe(false));

    fireEvent.change(screen.getByDisplayValue('First edit'), { target: { value: 'Second edit' } });
    fireEvent.click(screen.getByText('Save draft'));
    await waitFor(() => expect(saves).toBe(2));
    expect(sentLines(1).map((line) => line.id)).toEqual(['saved-1-0', 'saved-1-1']);
  });

  // save_quote kept a section (and the spray job scheduled from it) only when the save names it (20270125110000).
  it('names each saved section on every save and installs the ids the save returns', async () => {
    const { quote, product, section, item } = makeQuoteFixture('draft', 7);
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? quote : table === 'quote_sections' ? [section] : table === 'quote_items' ? [item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [product] : [], error: null }));
    let saves = 0;
    mockRpc.mockImplementation((name: string, args: { p_sections?: Array<{ client_key: string }> }) => {
      if (name !== 'save_quote') return Promise.resolve({ data: null, error: null });
      saves += 1;
      // The first reply carries no map (a receipt cached before it existed); the second mints new ids.
      const sectionIds = saves === 1 ? undefined : Object.fromEntries((args.p_sections ?? []).map((s) => [s.client_key, `sec-${saves}`]));
      return Promise.resolve({ data: { status: 'saved', quote_id: quote.id, row_version: 7 + saves, item_ids: {}, section_ids: sectionIds }, error: null });
    });
    const sent = (call: number) => mockRpc.mock.calls.filter(([name]) => name === 'save_quote')[call][1] as {
      p_quote_payload: { section_ids_v1?: boolean };
      p_sections: Array<{ id: string | null; client_key: string }>;
    };
    const edit = async (from: string, to: string, count: number) => {
      fireEvent.change(await screen.findByDisplayValue(from), { target: { value: to } });
      fireEvent.click(screen.getByText('Save draft'));
      await waitFor(() => expect(saves).toBe(count));
      await waitFor(() => expect(dirtyStates[dirtyStates.length - 1]).toBe(false));
    };

    renderQuoteBuilder(quote.id);
    await edit('Version test header', 'First edit', 1);
    expect(sent(0).p_quote_payload.section_ids_v1).toBe(true);
    expect(sent(0).p_sections.map((s) => s.id)).toEqual([section.id]);
    expect(sent(0).p_sections[0].client_key).toBeTruthy();
    // No map in the reply: the sections were re-created, so the old id is not sent again.
    await edit('First edit', 'Second edit', 2);
    expect(sent(1).p_sections.map((s) => s.id)).toEqual([null]);
    await edit('Second edit', 'Third edit', 3);
    expect(sent(2).p_sections.map((s) => s.id)).toEqual(['sec-2']);
  });

  it('warns that a section with a live job keeps its lines and that a new name, notes or date does not reach the job', async () => {
    const fixture = makeQuoteFixture('draft', 7);
    const quote = { ...fixture.quote, is_planned: true };
    const section = { ...fixture.section, field_id: 'field-1' };
    const job = { id: 'job-7', job_number: 'J-7', status: 'scheduled', quote_section_id: section.id };
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? quote
      : table === 'quote_sections' ? [section] : table === 'quote_items' ? [fixture.item]
        : table === 'products' ? [fixture.product] : table === 'fields' ? [HOME_QUARTER_OF_CUSTOMER_1]
          : table === 'jobs' ? [job] : [], error: null }));
    renderQuoteBuilder(quote.id);
    expect(await screen.findByText(/Job J-7 was scheduled from this section. Its products, quantities, prices, needed-by date and field stay as booked; a new name or notes here does not change the job/)).toBeInTheDocument();
  });

  it('refuses Schedule job on a section whose id a save did not return, and says to save and reload', async () => {
    const fixture = makeQuoteFixture('draft', 7);
    const quote = { ...fixture.quote, is_planned: true };
    const section = { ...fixture.section, field_id: 'field-1' };
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? quote
      : table === 'quote_sections' ? [section] : table === 'quote_items' ? [fixture.item]
        : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
          : table === 'products' ? [fixture.product] : table === 'fields' ? [HOME_QUARTER_OF_CUSTOMER_1] : [], error: null }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
      ? { data: { status: 'saved', quote_id: quote.id, row_version: 8, item_ids: {} }, error: null }
      : { data: null, error: null }));
    renderQuoteBuilder(quote.id);
    fireEvent.change(await screen.findByDisplayValue('Version test header'), { target: { value: 'First edit' } });
    fireEvent.click(screen.getByText('Save draft'));
    await waitFor(() => expect(dirtyStates[dirtyStates.length - 1]).toBe(false));
    fireEvent.click(await screen.findByRole('button', { name: 'Schedule job' }));
    // No draft confirmation first: the rep is told at once (Sol round 3 LOW).
    expect(screen.queryByRole('button', { name: 'Schedule anyway' })).not.toBeInTheDocument();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'This section is not saved yet. Save the quote, then reload it if this message comes back, before scheduling a job from it.'));
    expect(mockRpc.mock.calls.some(([name]) => name === 'create_job_from_quote_section')).toBe(false);
  });

  // Bookings Phase A (20270127110000): timing and confidence per section, on every booking, not only Planned ones; never on the PDF.
  it('sends each section’s timing and confidence, and a timing pick fills an empty needed-by date', async () => {
    const fixture = makeQuoteFixture('draft', 7);
    const quote = { ...fixture.quote, is_planned: false };
    const section = { ...fixture.section, timing: 'pre_plant', confidence: 'firm' };
    // '{}' parses to the default windows; with no row the Timing pick stays off (a failed read).
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'app_settings' ? { setting_value: '{}' } : table === 'quotes' ? quote : table === 'quote_sections' ? [section] : table === 'quote_items' ? [fixture.item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [fixture.product] : [], error: null }));
    let saves = 0;
    mockRpc.mockImplementation((name: string) => {
      if (name !== 'save_quote') return Promise.resolve({ data: null, error: null });
      saves += 1;
      return Promise.resolve({ data: { status: 'saved', quote_id: quote.id, row_version: 7 + saves, item_ids: {}, section_ids: {} }, error: null });
    });
    const sentSection = (call: number) => (mockRpc.mock.calls.filter(([name]) => name === 'save_quote')[call][1] as {
      p_sections: Array<{ timing: string | null; confidence: string | null; needed_by_date: string | null }>;
    }).p_sections[0];

    renderQuoteBuilder(quote.id);
    const timing = await screen.findByLabelText('Timing') as HTMLSelectElement;
    await waitFor(() => expect(timing.value).toBe('pre_plant'));
    expect(screen.getByRole('radio', { name: 'Firm' })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: 'Maybe' }));
    fireEvent.click(screen.getByText('Save draft'));
    await waitFor(() => expect(saves).toBe(1));
    expect(sentSection(0)).toMatchObject({ timing: 'pre_plant', confidence: 'maybe', needed_by_date: null });
    await waitFor(() => expect(dirtyStates[dirtyStates.length - 1]).toBe(false));

    fireEvent.change(screen.getByLabelText('Timing'), { target: { value: 'late_summer' } });
    fireEvent.click(screen.getByText('Save draft'));
    await waitFor(() => expect(saves).toBe(2));
    expect(sentSection(1).timing).toBe('late_summer');
    expect(sentSection(1).needed_by_date).toBe('2026-07-16');
    await waitFor(() => expect(dirtyStates[dirtyStates.length - 1]).toBe(false));

    // Sol (2026-11-20) MED: an auto-filled date follows a later timing change; a typed date stays.
    fireEvent.change(screen.getByLabelText('Timing'), { target: { value: 'pre_plant' } });
    fireEvent.click(screen.getByText('Save draft'));
    await waitFor(() => expect(saves).toBe(3));
    expect(sentSection(2).needed_by_date).toBe('2026-03-16');
  });

  it('a date a timing pick filled still follows a later timing change on another day (Luna MED)', async () => {
    const fixture = makeQuoteFixture('draft', 7);
    const quote = { ...fixture.quote, is_planned: false };
    const section = { ...fixture.section, timing: null, confidence: null, needed_by_date: null };
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'app_settings' ? { setting_value: '{}' } : table === 'quotes' ? quote : table === 'quote_sections' ? [section] : table === 'quote_items' ? [fixture.item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [fixture.product] : [], error: null }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
      ? { data: { status: 'saved', quote_id: quote.id, row_version: 8, item_ids: {}, section_ids: {} }, error: null }
      : { data: null, error: null }));
    try {
      renderQuoteBuilder(quote.id);
      const timing = await screen.findByLabelText('Timing') as HTMLSelectElement;
      await waitFor(() => expect(timing).not.toBeDisabled());
      fireEvent.change(timing, { target: { value: 'pre_plant' } }); // fills today, 2026-03-16
      vi.mocked(todayInBusinessTz).mockReturnValue('2026-03-20');
      fireEvent.change(screen.getByLabelText('Timing'), { target: { value: 'late_summer' } });
      fireEvent.click(screen.getByText('Save draft'));
      await waitFor(() => expect(mockRpc.mock.calls.some(([name]) => name === 'save_quote')).toBe(true));
      const sent = (mockRpc.mock.calls.find(([name]) => name === 'save_quote')![1] as {
        p_sections: Array<{ timing: string | null; needed_by_date: string | null }>;
      }).p_sections[0];
      expect(sent).toMatchObject({ timing: 'late_summer', needed_by_date: '2026-07-16' });
    } finally {
      vi.mocked(todayInBusinessTz).mockReturnValue('2026-03-16');
    }
  });

  it('a timing change keeps a needed-by date the rep chose', async () => {
    const fixture = makeQuoteFixture('draft', 7);
    const quote = { ...fixture.quote, is_planned: false };
    const section = { ...fixture.section, timing: 'pre_plant', confidence: 'firm', needed_by_date: '2030-05-05' };
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'app_settings' ? { setting_value: '{}' } : table === 'quotes' ? quote : table === 'quote_sections' ? [section] : table === 'quote_items' ? [fixture.item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [fixture.product] : [], error: null }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
      ? { data: { status: 'saved', quote_id: quote.id, row_version: 8, item_ids: {}, section_ids: {} }, error: null }
      : { data: null, error: null }));

    renderQuoteBuilder(quote.id);
    const timing = await screen.findByLabelText('Timing') as HTMLSelectElement;
    await waitFor(() => expect(timing.value).toBe('pre_plant'));
    await waitFor(() => expect(timing).not.toBeDisabled());
    fireEvent.change(timing, { target: { value: 'late_summer' } });
    fireEvent.click(screen.getByText('Save draft'));
    await waitFor(() => expect(mockRpc.mock.calls.some(([name]) => name === 'save_quote')).toBe(true));
    const sent = (mockRpc.mock.calls.find(([name]) => name === 'save_quote')![1] as {
      p_sections: Array<{ timing: string | null; needed_by_date: string | null }>;
    }).p_sections[0];
    expect(sent).toMatchObject({ timing: 'late_summer', needed_by_date: '2030-05-05' });
  });

  it('a timing pick on a section with a live job leaves its needed-by date empty (the job locks it)', async () => {
    const fixture = makeQuoteFixture('draft', 7);
    const quote = { ...fixture.quote, is_planned: true };
    const section = { ...fixture.section, field_id: 'field-1', needed_by_date: null };
    const job = { id: 'job-7', job_number: 'J-7', status: 'scheduled', quote_section_id: section.id };
    // Serve the timing windows so the pick is live and only the job rule can keep the date empty.
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'app_settings' ? { setting_value: '{}' } : table === 'quotes' ? quote
      : table === 'quote_sections' ? [section] : table === 'quote_items' ? [fixture.item]
        : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
          : table === 'products' ? [fixture.product] : table === 'fields' ? [HOME_QUARTER_OF_CUSTOMER_1]
            : table === 'jobs' ? [job] : [], error: null }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
      ? { data: { status: 'saved', quote_id: quote.id, row_version: 8, item_ids: {}, section_ids: {} }, error: null }
      : { data: null, error: null }));
    renderQuoteBuilder(quote.id);
    await screen.findByText(/Job J-7 was scheduled from this section/);
    await waitFor(() => expect(screen.getByLabelText('Timing')).not.toBeDisabled());
    fireEvent.change(screen.getByLabelText('Timing'), { target: { value: 'in_season' } });
    fireEvent.click(screen.getByText('Save draft'));
    await waitFor(() => expect(mockRpc.mock.calls.some(([name]) => name === 'save_quote')).toBe(true));
    const sent = (mockRpc.mock.calls.find(([name]) => name === 'save_quote')![1] as {
      p_sections: Array<{ timing: string | null; needed_by_date: string | null }>;
    }).p_sections[0];
    expect(sent).toMatchObject({ timing: 'in_season', needed_by_date: null });
  });

  it('lets another rep change a revised booking’s level (Revise, rule 6) but keeps its timing read-only', async () => {
    const fixture = makeQuoteFixture('revised', 7);
    const quote = { ...fixture.quote, is_planned: true, created_by: 'other-rep' };
    const section = { ...fixture.section, timing: 'in_season', confidence: 'maybe' };
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? quote : table === 'quote_sections' ? [section] : table === 'quote_items' ? [fixture.item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [fixture.product] : [], error: null }));
    mockRpc.mockResolvedValue({ data: null, error: null });
    authState.role = 'sales_rep';
    try {
      renderQuoteBuilder(quote.id);
      const timing = await screen.findByLabelText('Timing') as HTMLSelectElement;
      await waitFor(() => expect(timing.value).toBe('in_season'));
      expect(timing).toBeDisabled();
      expect(screen.getByRole('radio', { name: 'Maybe' })).toBeChecked();
      expect(screen.getByRole('radio', { name: 'Firm' })).not.toBeDisabled();
      // The price-only path refuses a timing change, so the date is read-only too.
      for (const seg of screen.getAllByRole('spinbutton', { name: /Needed by/ })) expect(seg).toHaveAttribute('aria-disabled', 'true');
    } finally {
      authState.role = 'admin';
    }
  });

  describe('booking levels (Firm / Maybe / Just quoting, Mason 2026-11-20)', () => {
    const levelSetup = (sectionOverrides: Record<string, unknown>, status: 'draft' | 'sent' | 'revised' = 'draft') => {
      const fixture = makeQuoteFixture(status, 7);
      const section = { ...fixture.section, ...sectionOverrides };
      mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? fixture.quote : table === 'quote_sections' ? [section] : table === 'quote_items' ? [fixture.item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [fixture.product] : [], error: null }));
      // The save answers its one line's id, as save_quote does: a pre-send save stops on a line it did not answer.
      mockRpc.mockImplementation((name: string, args?: unknown) => Promise.resolve(name === 'save_quote'
        ? { data: { status: 'saved', quote_id: fixture.quote.id, row_version: 8, item_ids: lineIds(args, fixture.item.id), section_ids: {} }, error: null }
        : { data: { version_number: 1, row_version: 9 }, error: null }));
      renderQuoteBuilder(fixture.quote.id);
      return fixture;
    };
    const savedSection = () => (mockRpc.mock.calls.find(([name]) => name === 'save_quote')![1] as {
      p_sections: Array<Record<string, unknown>>;
    }).p_sections[0];

    it('offers Firm, Maybe and Just quoting (no Likely), badges the section and saves the pick', async () => {
      levelSetup({ confidence: null });
      const justQuoting = await screen.findByRole('radio', { name: 'Just quoting' });
      expect(justQuoting).toBeChecked();
      expect(screen.queryByRole('radio', { name: 'Likely' })).not.toBeInTheDocument();
      expect(screen.getByText('Price only. Nothing is held or bought.')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('radio', { name: 'Firm' }));
      // A Firm draft holds nothing until it is sent (C2).
      expect(screen.getByText('Holds stock once this booking is sent. Nothing is held while it is a draft.')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('radio', { name: 'Maybe' }));
      expect(screen.getByText('Counts in the Maybe planning total on Purchasing. Never holds or buys.')).toBeInTheDocument();
      fireEvent.click(screen.getByText('Save draft'));
      await waitFor(() => expect(mockRpc.mock.calls.some(([name]) => name === 'save_quote')).toBe(true));
      expect(savedSection()).toMatchObject({ confidence: 'maybe' });
      expect(savedSection()).not.toHaveProperty('confidence_reviewed');
    });

    it('saves Just quoting as blank', async () => {
      levelSetup({ confidence: 'firm' });
      fireEvent.click(await screen.findByRole('radio', { name: 'Just quoting' }));
      fireEvent.click(screen.getByText('Save draft'));
      await waitFor(() => expect(mockRpc.mock.calls.some(([name]) => name === 'save_quote')).toBe(true));
      expect(savedSection()).toMatchObject({ confidence: null });
    });

    it('shows "Set at switch-on" until Mark reviewed, which sends confidence_reviewed and keeps the level', async () => {
      levelSetup({ confidence: 'firm', confidence_set_at_switch_on: true });
      expect(await screen.findByText('Set at switch-on.')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /Mark reviewed/ }));
      expect(screen.queryByText('Set at switch-on.')).not.toBeInTheDocument();
      fireEvent.click(screen.getByText('Save draft'));
      await waitFor(() => expect(mockRpc.mock.calls.some(([name]) => name === 'save_quote')).toBe(true));
      expect(savedSection()).toMatchObject({ confidence: 'firm', confidence_reviewed: true });
    });

    it('reminds, never blocks, on Mark as presented with a section just quoting', async () => {
      const fixture = levelSetup({ confidence: null });
      fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Mark as presented' }));
      expect(await screen.findByText(/This section is just a quote and won't reserve or buy stock: Products/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Go back' }));
      expect(mockRpc.mock.calls.some(([name]) => name === 'create_quote_version')).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: 'Mark as presented' }));
      await screen.findByText(/This section is just a quote and won't reserve or buy stock/);
      fireEvent.click(screen.getAllByRole('button', { name: 'Mark as presented' }).at(-1)!);
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('create_quote_version', expect.objectContaining({ p_quote_id: fixture.quote.id })));
    });

    it('says which booking it was already rolled over to when Roll over is refused, cleaned (20270420160000, B7)', async () => {
      const fixture = levelSetup({ confidence: 'firm' }, 'sent');
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'rollover_quote_to_season'
        ? { data: null, error: { message: 'ROLLOVER_ALREADY_ROLLED: This booking was already rolled over to Q-2028-\u202E0001. A booking can be rolled over only once; change the new booking instead.', code: 'P0001' } }
        : { data: { status: 'saved', quote_id: fixture.quote.id, row_version: 8, item_ids: {}, section_ids: {} }, error: null }));
      fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Roll over to next season' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Roll over' }));
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error',
        'This booking was already rolled over to Q-2028-0001. A booking can be rolled over only once; change the new booking instead.'));
      expect(mockToast).not.toHaveBeenCalledWith('error', 'Failed to roll over quote');
    });

    const rollOver = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Roll over to next season' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Roll over' }));
    };

    it('does not open /quotes/undefined when a retried rollover answers "Already processed" (Luna on KI-193, MED)', async () => {
      const fixture = levelSetup({ confidence: 'firm' }, 'sent');
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'rollover_quote_to_season'
        ? { data: { status: 'duplicate', message: 'Already processed' }, error: null }
        : { data: { status: 'saved', quote_id: fixture.quote.id, row_version: 8, item_ids: {}, section_ids: {} }, error: null }));
      await rollOver();
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('info',
        'This rollover was already made. Find the new booking under Quotes.'));
      expect(mockNavigate).not.toHaveBeenCalledWith('/quotes/undefined');
    });

    it('does not leave the page the rep moved to when the rollover answers late (Luna on KI-193, LOW)', async () => {
      const fixture = levelSetup({ confidence: 'firm' }, 'sent');
      let answer: (v: unknown) => void = () => {};
      mockRpc.mockImplementation((name: string) => (name === 'rollover_quote_to_season'
        ? new Promise((resolve) => { answer = resolve; })
        : Promise.resolve({ data: { status: 'saved', quote_id: fixture.quote.id, row_version: 8, item_ids: {}, section_ids: {} }, error: null })));
      await rollOver();
      await waitFor(() => expect(mockRpc.mock.calls.some(([name]) => name === 'rollover_quote_to_season')).toBe(true));
      cleanup();
      await act(async () => { answer({ data: { status: 'created', quote_id: 'quote-next', quote_number: 'Q-2028-0001', season: 2028,
        remainder_rollover: false, left_out_products: [] }, error: null }); });
      expect(mockToast).toHaveBeenCalledWith('success', 'Rolled over to season 2028: Q-2028-0001');
      expect(mockNavigate).not.toHaveBeenCalledWith('/quotes/quote-next');
    });

    it('names the off-season products a rollover left out (20270424000000, Mason 2026-12-08)', async () => {
      const fixture = levelSetup({ confidence: 'firm' }, 'sent');
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'rollover_quote_to_season'
        ? { data: { status: 'created', quote_id: 'quote-next', quote_number: 'Q-2028-0001', season: 2028, remainder_rollover: false,
          left_out_products: ['Seasonal B'] }, error: null }
        : { data: { status: 'saved', quote_id: fixture.quote.id, row_version: 8, item_ids: {}, section_ids: {} }, error: null }));
      await rollOver();
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning',
        'Q-2028-0001: 1 off-season product was left out: Seasonal B. Add it by hand once it is turned back on.', { sticky: true }));
      expect(mockToast).toHaveBeenCalledWith('success', 'Rolled over to season 2028: Q-2028-0001');
      expect(mockNavigate).toHaveBeenCalledWith('/quotes/quote-next');
    });

    it.each([
      ['left nothing out', { left_out_products: [] }],
      ['is from before the change', {}],
    ])('adds no note when the rollover answer %s', async (_label, extra) => {
      const fixture = levelSetup({ confidence: 'firm' }, 'sent');
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'rollover_quote_to_season'
        ? { data: { status: 'created', quote_id: 'quote-next', quote_number: 'Q-2028-0001', season: 2028, remainder_rollover: false, ...extra }, error: null }
        : { data: { status: 'saved', quote_id: fixture.quote.id, row_version: 8, item_ids: {}, section_ids: {} }, error: null }));
      await rollOver();
      await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/quotes/quote-next'));
      // Any warning, with or without the sticky option (Sol on a5a291f5a, LOW 11).
      expect(mockToast.mock.calls.filter(([type]) => type === 'warning')).toEqual([]);
    });

    it('says which products are turned off when nothing else is left to roll over', async () => {
      const fixture = levelSetup({ confidence: 'firm' }, 'sent');
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'rollover_quote_to_season'
        ? { data: null, error: { message: 'QUOTE_ALL_PRODUCTS_TURNED_OFF: every product left on Q-2027-0001 is turned off (Seasonal B). Turn one back on first.', code: 'P0001' } }
        : { data: { status: 'saved', quote_id: fixture.quote.id, row_version: 8, item_ids: {}, section_ids: {} }, error: null }));
      await rollOver();
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error',
        'Every product left on Q-2027-0001 is turned off (Seasonal B). Turn one back on first.'));
      expect(mockNavigate).not.toHaveBeenCalledWith('/quotes/quote-next');
    });

    it('says which turned-off product still has something left, and at which level (Taha 2026-12-11)', async () => {
      const fixture = levelSetup({ confidence: 'firm' }, 'sent');
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'rollover_quote_to_season'
        ? { data: null, error: { message: 'ROLLOVER_PRODUCT_TURNED_OFF: turn Seasonal B back on first: 5 Gal Firm and 20 Gal Maybe left', code: 'P0001' } }
        : { data: { status: 'saved', quote_id: fixture.quote.id, row_version: 8, item_ids: {}, section_ids: {} }, error: null }));
      await rollOver();
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Turn Seasonal B back on first: 5 Gal Firm and 20 Gal Maybe left'));
      expect(mockNavigate).not.toHaveBeenCalledWith('/quotes/quote-next');
    });

    it('closes the Roll over dialog once the rollover succeeds, so the new quote never opens under it (Test 1, B7)', async () => {
      const fixture = levelSetup({ confidence: 'firm' }, 'sent');
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'rollover_quote_to_season'
        ? { data: { quote_id: 'quote-new', quote_number: 'Q-2026-0003', season: 2028, remainder_rollover: false }, error: null }
        : { data: { status: 'saved', quote_id: fixture.quote.id, row_version: 8, item_ids: {}, section_ids: {} }, error: null }));
      fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Roll over to next season' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Roll over' }));
      await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/quotes/quote-new'));
      expect(screen.queryByRole('button', { name: 'Roll over' })).not.toBeInTheDocument();
      expect(screen.queryByText('Roll over to new season')).not.toBeInTheDocument();
    });

    it('a late rollover reply for quote A never closes quote B\'s Roll over dialog (Sol MED, Test 1 B7)', async () => {
      const fixture = makeQuoteFixture('sent', 7);
      const quoteA = { ...fixture.quote, id: 'quote-a', header_notes: 'Quote A header' };
      const quoteB = { ...fixture.quote, id: 'quote-b', header_notes: 'Quote B header' };
      let quoteReads = 0;
      mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? (quoteReads++ === 0 ? quoteA : quoteB) : table === 'quote_sections' ? [{ ...fixture.section, confidence: 'firm' }] : table === 'quote_items' ? [fixture.item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [fixture.product] : [], error: null }));
      let finishA!: (v: unknown) => void;
      mockRpc.mockImplementation((name: string) => (name === 'rollover_quote_to_season'
        ? new Promise((resolve) => { finishA = resolve; })
        : Promise.resolve({ data: null, error: null })));
      renderQuoteBuilderWithQuoteSwitch(quoteA.id, quoteB.id);
      await screen.findByDisplayValue('Quote A header');
      fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Roll over to next season' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Roll over' }));
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      fireEvent.click(screen.getByRole('link', { name: 'Jump to quote B' }));
      await screen.findByDisplayValue('Quote B header');
      fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Roll over to next season' }));
      expect(await screen.findByText('Roll over to new season')).toBeInTheDocument();
      await act(async () => {
        finishA({ data: { quote_id: 'quote-new', quote_number: 'Q-2026-0003', season: 2028, remainder_rollover: false }, error: null });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(screen.getByText('Roll over to new season')).toBeInTheDocument();
    });

    it('a late rollover reply never closes the dialog after the route moved to another quote without closing it (Sol r3 MED)', async () => {
      const fixture = makeQuoteFixture('sent', 7);
      const quoteA = { ...fixture.quote, id: 'quote-a', header_notes: 'Quote A header' };
      const quoteB = { ...fixture.quote, id: 'quote-b', header_notes: 'Quote B header' };
      let quoteReads = 0;
      mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? (quoteReads++ === 0 ? quoteA : quoteB) : table === 'quote_sections' ? [{ ...fixture.section, confidence: 'firm' }] : table === 'quote_items' ? [fixture.item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [fixture.product] : [], error: null }));
      let finishA!: (v: unknown) => void;
      mockRpc.mockImplementation((name: string) => (name === 'rollover_quote_to_season'
        ? new Promise((resolve) => { finishA = resolve; })
        : Promise.resolve({ data: null, error: null })));
      renderQuoteBuilderWithQuoteSwitch(quoteA.id, quoteB.id);
      await screen.findByDisplayValue('Quote A header');
      fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Roll over to next season' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Roll over' }));
      fireEvent.click(screen.getByRole('link', { name: 'Jump to quote B' }));
      await screen.findByDisplayValue('Quote B header');
      expect(screen.getByText('Roll over to new season')).toBeInTheDocument();
      await act(async () => {
        finishA({ data: { quote_id: 'quote-new', quote_number: 'Q-2026-0003', season: 2028, remainder_rollover: false }, error: null });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(screen.getByText('Roll over to new season')).toBeInTheDocument();
    });

    it('a late rollover reply never closes the dialog after the route went to another quote and back (Sol r4 MED)', async () => {
      const fixture = makeQuoteFixture('sent', 7);
      const quoteA = { ...fixture.quote, id: 'quote-a', header_notes: 'Quote A header' };
      const quoteB = { ...fixture.quote, id: 'quote-b', header_notes: 'Quote B header' };
      let current = quoteA;
      mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? current : table === 'quote_sections' ? [{ ...fixture.section, confidence: 'firm' }] : table === 'quote_items' ? [fixture.item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [fixture.product] : [], error: null }));
      let finishA!: (v: unknown) => void;
      mockRpc.mockImplementation((name: string) => (name === 'rollover_quote_to_season'
        ? new Promise((resolve) => { finishA = resolve; })
        : Promise.resolve({ data: null, error: null })));
      render(
        <MemoryRouter initialEntries={[`/quotes/${quoteA.id}/edit`]}>
          <Link to={`/quotes/${quoteB.id}/edit`}>Jump to quote B</Link>
          <Link to={`/quotes/${quoteA.id}/edit`}>Back to quote A</Link>
          <Routes>
            <Route path="/quotes/:id/edit" element={<QuoteBuilder />} />
          </Routes>
        </MemoryRouter>,
      );
      await screen.findByDisplayValue('Quote A header');
      fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Roll over to next season' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Roll over' }));
      current = quoteB;
      fireEvent.click(screen.getByRole('link', { name: 'Jump to quote B' }));
      await screen.findByDisplayValue('Quote B header');
      current = quoteA;
      fireEvent.click(screen.getByRole('link', { name: 'Back to quote A' }));
      await screen.findByDisplayValue('Quote A header');
      expect(await screen.findByText('Roll over to new season')).toBeInTheDocument();
      await act(async () => {
        finishA({ data: { quote_id: 'quote-new', quote_number: 'Q-2026-0003', season: 2028, remainder_rollover: false }, error: null });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(screen.getByText('Roll over to new season')).toBeInTheDocument();
    });

    it('a late rollover reply never closes the same quote\'s dialog once it was cancelled and opened again (Sol r2 MED)', async () => {
      const fixture = levelSetup({ confidence: 'firm' }, 'sent');
      let finish!: (v: unknown) => void;
      mockRpc.mockImplementation((name: string) => (name === 'rollover_quote_to_season'
        ? new Promise((resolve) => { finish = resolve; })
        : Promise.resolve({ data: { status: 'saved', quote_id: fixture.quote.id, row_version: 8, item_ids: {}, section_ids: {} }, error: null })));
      fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Roll over to next season' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Roll over' }));
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Roll over to next season' }));
      expect(await screen.findByText('Roll over to new season')).toBeInTheDocument();
      await act(async () => {
        finish({ data: { quote_id: 'quote-new', quote_number: 'Q-2026-0003', season: 2028, remainder_rollover: false }, error: null });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(screen.getByText('Roll over to new season')).toBeInTheDocument();
    });

    it('labels held stock as the booking’s (holds are per booking and product, not per section)', async () => {
      const fixture = makeQuoteFixture('sent', 7);
      const section = { ...fixture.section, confidence: 'firm' };
      mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? fixture.quote : table === 'quote_sections' ? [section] : table === 'quote_items' ? [fixture.item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [fixture.product] : table === 'inventory_holds' ? [{ product_id: fixture.item.product_id, quantity: 7, expires_at: null }] : [], error: null }));
      mockRpc.mockResolvedValue({ data: null, error: null });
      renderQuoteBuilder(fixture.quote.id);
      expect(await screen.findByText(/Held for this booking: 7/)).toBeInTheDocument();
      // An unsaved pick does not hide stock the booking still holds (Sol r4 MED 4).
      fireEvent.click(screen.getByRole('radio', { name: 'Maybe' }));
      expect(screen.getByText(/Held for this booking: 7/)).toBeInTheDocument();
    });

    it('keeps the switch-on tag when a level is changed and changed back (only Mark reviewed clears it)', async () => {
      levelSetup({ confidence: 'firm', confidence_set_at_switch_on: true });
      await screen.findByText('Set at switch-on.');
      fireEvent.click(screen.getByRole('radio', { name: 'Maybe' }));
      expect(screen.queryByText('Set at switch-on.')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('radio', { name: 'Firm' }));
      expect(screen.getByText('Set at switch-on.')).toBeInTheDocument();
      // An unrelated edit, so there is something to save.
      fireEvent.change(screen.getByLabelText('Section name'), { target: { value: 'Products north' } });
      fireEvent.click(screen.getByText('Save draft'));
      await waitFor(() => expect(mockRpc.mock.calls.some(([name]) => name === 'save_quote')).toBe(true));
      expect(savedSection().confidence_reviewed).toBeUndefined();
    });

    it('closes the reminder and does nothing when another booking opens before Continue (Sol r3 MED 4)', async () => {
      const fixture = makeQuoteFixture('draft', 7);
      const section = { ...fixture.section, confidence: null };
      mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? fixture.quote : table === 'quote_sections' ? [section] : table === 'quote_items' ? [fixture.item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [fixture.product] : [], error: null }));
      mockRpc.mockResolvedValue({ data: { version_number: 1, row_version: 9 }, error: null });
      renderQuoteBuilderWithQuoteSwitch(fixture.quote.id, 'quote-b');
      fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Mark as presented' }));
      await screen.findByText(/This section is just a quote/);
      fireEvent.click(screen.getByText('Jump to quote B'));
      await waitFor(() => expect(screen.queryByText(/This section is just a quote/)).not.toBeInTheDocument());
      expect(mockRpc.mock.calls.some(([name]) => name === 'create_quote_version')).toBe(false);
    });

    it('keeps Mark as presented off while an email send is in flight (Sol r3 MED 5)', async () => {
      const fixture = makeQuoteFixture('draft', 7);
      mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? fixture.quote : table === 'quote_sections' ? [fixture.section] : table === 'quote_items' ? [fixture.item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', email: 'grower@example.com', assigned_tier: 1, is_active: true }] : table === 'products' ? [fixture.product] : [], error: null }));
      // The email's version freeze never answers, so the send stays in flight. A never-sent draft is saved first (KI-193).
      mockRpc.mockImplementation((name: string, args?: unknown) => (name === 'create_quote_version' ? new Promise(() => {})
        : Promise.resolve(name === 'save_quote' ? { data: { status: 'saved', quote_id: fixture.quote.id, row_version: 8, item_ids: lineIds(args, fixture.item.id) }, error: null }
          : name === 'quote_is_rollover_draft' ? { data: false, error: null } : { data: null, error: null })));
      renderQuoteBuilder(fixture.quote.id);
      fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
      const mark = await screen.findByRole('button', { name: 'Mark as presented' });
      expect(mark).not.toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: 'Email to grower' }));
      await waitFor(() => expect(mockRpc.mock.calls.some(([name]) => name === 'create_quote_version')).toBe(true));
      expect(screen.getByRole('button', { name: 'Mark as presented' })).toBeDisabled();
    });

    it('hides the PDF totals only for this quote: redraws the preview, locks during an email, resets on another quote', async () => {
      const fixture = makeQuoteFixture('draft', 7);
      mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? fixture.quote : table === 'quote_sections' ? [fixture.section] : table === 'quote_items' ? [fixture.item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', email: 'grower@example.com', assigned_tier: 1, is_active: true }] : table === 'products' ? [fixture.product] : [], error: null }));
      mockRpc.mockImplementation((name: string) => (name === 'create_quote_version' ? new Promise(() => {}) : Promise.resolve({ data: null, error: null })));
      renderQuoteBuilderWithQuoteSwitch(fixture.quote.id, 'quote-b');
      const lastPdf = () => (mockGenerateQuotePdf.mock.calls.at(-1) as unknown as [{ hide_totals?: boolean }])[0];
      fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
      await waitFor(() => expect(lastPdf().hide_totals).toBe(false));
      fireEvent.click(screen.getByRole('switch', { name: /Hide totals on the PDF/ }));
      await waitFor(() => expect(lastPdf().hide_totals).toBe(true));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Email to grower' })).toBeEnabled());
      fireEvent.click(screen.getByRole('button', { name: 'Email to grower' }));
      await waitFor(() => expect(screen.getByRole('switch', { name: /Hide totals on the PDF/ })).toBeDisabled());
      fireEvent.click(screen.getByText('Jump to quote B'));
      // The open panel stays; the other quote starts with totals shown.
      await waitFor(() => expect(screen.getByRole('switch', { name: /Hide totals on the PDF/ })).not.toBeChecked());
    });

    it('drops an older holds read that answers after a newer one (Sol r3 HIGH 2)', async () => {
      const fixture = makeQuoteFixture('sent', 7);
      const section = { ...fixture.section, confidence: 'firm' };
      let releaseFirst: (value: { data: unknown; error: unknown }) => void = () => {};
      const firstRead = new Promise<{ data: unknown; error: unknown }>((resolve) => { releaseFirst = resolve; });
      let holdReads = 0;
      mockFrom.mockImplementation((table: string) => {
        if (table === 'inventory_holds') {
          holdReads += 1;
          if (holdReads === 1) {
            const chain = buildChain({ data: [], error: null });
            chain.then = firstRead.then.bind(firstRead);
            return chain;
          }
          return buildChain({ data: [{ product_id: fixture.item.product_id, quantity: 5, expires_at: null }], error: null });
        }
        return buildChain({ data: table === 'quotes' ? fixture.quote : table === 'quote_sections' ? [section] : table === 'quote_items' ? [fixture.item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [fixture.product] : [], error: null });
      });
      mockRpc.mockResolvedValue({ data: null, error: null });
      renderQuoteBuilderWithQuoteSwitch(fixture.quote.id, 'quote-b');
      await screen.findByText(/Held for this booking: 5/);
      fireEvent.click(screen.getByText('Jump to quote B'));
      await waitFor(() => expect(holdReads).toBeGreaterThanOrEqual(2));
      await screen.findByText(/Held for this booking: 5/);
      // The first booking's read answers last, with its own figure: it must not replace the current one.
      await act(async () => { releaseFirst({ data: [{ product_id: fixture.item.product_id, quantity: 99, expires_at: null }], error: null }); });
      expect(screen.queryByText(/Held for this booking: 99/)).not.toBeInTheDocument();
      expect(screen.getByText(/Held for this booking: 5/)).toBeInTheDocument();
    });

    it('sends without a reminder when every section has a level', async () => {
      const fixture = levelSetup({ confidence: 'maybe' });
      fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Mark as presented' }));
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('create_quote_version', expect.objectContaining({ p_quote_id: fixture.quote.id })));
      expect(screen.queryByText(/just a quote and won't reserve/)).not.toBeInTheDocument();
    });
  });

  it('stops naming a line as its saved line once it is switched to another product, even if switched back', async () => {
    const fixture = makeQuoteFixture('draft', 7);
    const alpha = { ...fixture.product, product_name: 'Alpha Chem' };
    const beta = { ...fixture.product, id: 'product-2', product_name: 'Beta Chem' };
    const first = { ...fixture.item, product: alpha };
    const second = { ...fixture.item, id: 'item-2', sort_order: 1, product: alpha };
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? fixture.quote : table === 'quote_sections' ? [fixture.section] : table === 'quote_items' ? [first, second] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [alpha, beta] : [], error: null }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
      ? { data: { status: 'saved', quote_id: fixture.quote.id, row_version: 8, item_ids: {} }, error: null }
      : { data: null, error: null }));

    renderQuoteBuilder(fixture.quote.id);
    const pick = async (lineIndex: number, productName: string) => {
      fireEvent.click((await screen.findAllByRole('button', { name: /Alpha Chem|Beta Chem/ }))[lineIndex]);
      const picker = await screen.findByPlaceholderText('Search by name, SKU, category, or vendor...');
      const dialog = picker.closest('[role="dialog"]') as HTMLElement;
      fireEvent.click(within(dialog).getByText(productName));
      await waitFor(() => expect(screen.queryByPlaceholderText('Search by name, SKU, category, or vendor...')).not.toBeInTheDocument());
    };
    await pick(0, 'Beta Chem');
    await pick(0, 'Alpha Chem');
    // A replacement clears the typed quantity (#3563), so the rep types it again.
    fireEvent.change(screen.getAllByLabelText('Quantity')[0], { target: { value: '2' } });
    fireEvent.click(screen.getByText('Save draft'));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
    const lines = (mockRpc.mock.calls.find(([name]) => name === 'save_quote')![1] as {
      p_sections: Array<{ items: Array<{ id: string | null; product_id: string }> }>;
    }).p_sections.flatMap((s) => s.items);
    expect(lines.map((line) => [line.id, line.product_id])).toEqual([[null, 'product-1'], ['item-2', 'product-1']]);
  });

  it('shows Reload/review for a stale draft save after another tab sent the quote', async () => {
    const { quote, product, section, item } = makeQuoteFixture('draft', 7);
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
      ? {
          data: null,
          error: {
            code: 'P0001',
            message: 'QUOTE_STALE_WRITE: quote changed after this page opened — reload to review the current quote before saving',
          },
        }
      : { data: null, error: null }));

    renderQuoteBuilder(quote.id);
    const header = await screen.findByDisplayValue(quote.header_notes);
    fireEvent.change(header, { target: { value: 'Keep stale draft edit for review' } });
    fireEvent.click(screen.getByText('Save draft'));

    expect(await screen.findByText('Reload Quote')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Keep stale draft edit for review')).toBeInTheDocument();
    expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
      p_quote_payload: expect.objectContaining({
        status: 'draft',
        row_version_expected: 7,
        header_notes: 'Keep stale draft edit for review',
      }),
    }));
    expect(mockToast).not.toHaveBeenCalledWith('error', expect.anything());
  });

  /**
   * F1, ALIASED-RESET CLASS — driven through the real save handler rather than read
   * off the source.
   *
   * `save_quote` answering `{ data: null, error: null }` is the AMBIGUOUS reply: no
   * error came back, but the payload is empty, so this tab cannot tell whether the
   * quote committed. assertRpcResult exists to reject exactly that. Retiring the key
   * before that check — which is what main did, through the destructured rename the
   * literal `resetKey()` sweep could not see — sends the operator's retry under a
   * BRAND-NEW key. The server cannot recognise a key it has never seen, so it writes
   * the quote a second time.
   *
   * The two assertions bind the PAIR: the key is not retired, AND the retry actually
   * travels under the original key. Asserting only the first would still pass if the
   * retry minted a fresh key some other way.
   */
  it('keeps the save_quote key when the reply is empty, so the retry replays instead of double-writing', async () => {
    const { quote, product, section, item } = makeQuoteFixture('draft', 7);
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    }));
    // An empty success envelope on every attempt: the reply stays ambiguous, so the
    // key must stay put no matter how many times the operator presses Save.
    mockRpc.mockImplementation(() => Promise.resolve({ data: null, error: null }));

    renderQuoteBuilder(quote.id);
    await makeAnEdit();
    fireEvent.click(await screen.findByText('Save draft'));

    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
      p_idempotency_key: `test-idem-key-${quote.id}-0`,
    })));
    expect(
      mockResetIdempotencyKey,
      'an empty save_quote reply is ambiguous — the key must survive it so a retry can replay',
    ).not.toHaveBeenCalled();

    // The reply was ambiguous, so the quote still has unsaved changes: the retry needs no new edit.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save draft' })).toBeEnabled());
    fireEvent.click(screen.getByText('Save draft'));
    await waitFor(() => {
      const saves = mockRpc.mock.calls.filter(([name]) => name === 'save_quote');
      expect(saves.length).toBeGreaterThan(1);
    });
    const saveKeys = mockRpc.mock.calls
      .filter(([name]) => name === 'save_quote')
      .map(([, args]) => (args as { p_idempotency_key: string }).p_idempotency_key);
    expect(
      new Set(saveKeys),
      'every retry of an unresolved save must carry the SAME key, or the server writes the quote twice',
    ).toEqual(new Set([`test-idem-key-${quote.id}-0`]));
  });

  /**
   * The half of the ambiguous-reply space the test above does NOT cover.
   *
   * `{ data: null }` is rejected by assertRpcResult, which throws before the key is
   * ever retired — so that test passes even against code that retires first and
   * checks later. `{ data: {} }` is the reply that actually gets through:
   * assertRpcResult rejects only a MISSING reply, so an empty object reaches the
   * caller looking like a success that simply has no id in it.
   *
   * On an edit route the old code then read `result.quote_id || quoteId` and took the
   * id straight off the URL, so the unverified save reported itself as confirmed AND
   * its key was gone. On a create there is no URL id to borrow, so the retry minted a
   * fresh key the server could not recognise and wrote the quote a second time.
   */
  it('keeps the save_quote key when the reply is an empty OBJECT, not just when it is missing', async () => {
    const { quote, product, section, item } = makeQuoteFixture('draft', 7);
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    }));
    mockRpc.mockImplementation(() => Promise.resolve({ data: {}, error: null }));

    renderQuoteBuilder(quote.id);
    await makeAnEdit();
    fireEvent.click(await screen.findByText('Save draft'));

    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
      p_idempotency_key: `test-idem-key-${quote.id}-0`,
    })));
    expect(
      mockResetIdempotencyKey,
      'an empty save_quote OBJECT is ambiguous — retiring the key here is what writes the quote twice',
    ).not.toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('came back without an ID'));

    // The reply was ambiguous, so the quote still has unsaved changes: the retry needs no new edit.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save draft' })).toBeEnabled());
    fireEvent.click(screen.getByText('Save draft'));
    await waitFor(() => {
      const saves = mockRpc.mock.calls.filter(([name]) => name === 'save_quote');
      expect(saves.length).toBeGreaterThan(1);
    });
    const saveKeys = mockRpc.mock.calls
      .filter(([name]) => name === 'save_quote')
      .map(([, args]) => (args as { p_idempotency_key: string }).p_idempotency_key);
    expect(new Set(saveKeys)).toEqual(new Set([`test-idem-key-${quote.id}-0`]));
  });

  /**
   * Retaining the key is only half a retry. The server fingerprints the WHOLE request
   * — `md5(quote_id || quote_payload || sections || performed_by)` in
   * 20260812115236_quote_items_cost_at_quote_snapshot.sql:348 — and answers a replay
   * whose fingerprint differs with IDEMPOTENCY_PAYLOAD_CONFLICT rather than the cached
   * result. `expires_at` was built from `Date.now()` on every save, so the retry this
   * page instructs the operator to perform sent a different millisecond every time and
   * could never redeem the key it had just been told to keep.
   *
   * `Date.now` is forced to advance here on purpose. Two clicks in a real test run can
   * land inside the same millisecond, and this test would then pass against the very
   * bug it exists to catch.
   *
   * Covered on the EDIT path. The create path builds its payload from the same lines
   * with the same frozen clock and differs only in the scope string (`'new'`), but
   * driving a create to a save through this harness needs a customer and an item
   * selected in the UI, so create is reasoned, not executed, here.
   */
  it('sends a byte-identical payload on the retry, not just an identical key', async () => {
    const { quote, product, section, item } = makeQuoteFixture('draft', 7);
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    }));
    // First attempt is ambiguous, so the key is retained. Second attempt is the retry.
    mockRpc
      .mockImplementationOnce(() => Promise.resolve({ data: {}, error: null }))
      .mockImplementation(() => Promise.resolve({
        data: { quote_id: quote.id, row_version: 8 },
        error: null,
      }));

    renderQuoteBuilder(quote.id);
    await screen.findByText('Save draft');
    await makeAnEdit();

    let clock = 1_800_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      clock += 60_000;
      return clock;
    });

    try {
      fireEvent.click(screen.getByText('Save draft'));
      await waitFor(() => {
        expect(mockRpc.mock.calls.filter(([name]) => name === 'save_quote').length).toBe(1);
      });
      expect(mockResetIdempotencyKey).not.toHaveBeenCalled();

      // The reply was ambiguous, so the quote still has unsaved changes: the retry needs no new edit.
      await waitFor(() => expect(screen.getByRole('button', { name: 'Save draft' })).toBeEnabled());
      fireEvent.click(screen.getByText('Save draft'));
      await waitFor(() => {
        expect(mockRpc.mock.calls.filter(([name]) => name === 'save_quote').length).toBe(2);
      });

      const saves = mockRpc.mock.calls
        .filter(([name]) => name === 'save_quote')
        .map(([, args]) => args as {
          p_idempotency_key: string;
          p_quote_payload: Record<string, unknown>;
          p_sections: unknown;
        });

      expect(saves[1].p_idempotency_key).toBe(saves[0].p_idempotency_key);
      expect(
        saves[1].p_quote_payload.expires_at,
        'expires_at moved between attempts, so the server fingerprint cannot match',
      ).toBe(saves[0].p_quote_payload.expires_at);
      // Everything the server hashes, not only the field that regressed.
      expect(saves[1].p_quote_payload).toEqual(saves[0].p_quote_payload);
      expect(saves[1].p_sections).toEqual(saves[0].p_sections);

      // The retry redeemed the receipt, so the key is finally retired.
      await waitFor(() => expect(mockResetIdempotencyKey).toHaveBeenCalled());
    } finally {
      nowSpy.mockRestore();
    }
  });

  // Item 9 (Mason 2026-10-26/27): a booking runs to season end (Sept 30) unless the rep picks a
  // date. The database applies the pick at each send; the screen sends it with every save.
  describe('expiry: season end or a picked date', () => {
    function serveDraft(overrides: Record<string, unknown>) {
      const { quote, product, section, item } = makeQuoteFixture('draft', 7);
      const served = { ...quote, ...overrides };
      mockFrom.mockImplementation((table: string) => buildChain({
        data: table === 'quotes' ? served
          : table === 'quote_sections' ? [section]
          : table === 'quote_items' ? [item]
          : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
          : table === 'products' ? [product]
          : [],
        error: null,
      }));
      mockRpc.mockImplementation(() => Promise.resolve({ data: { quote_id: served.id, row_version: 8 }, error: null }));
      return served;
    }
    // Expires is a kit Dropdown (trigger button + listbox); a picked date shows in the kit DatePicker.
    const expiresTrigger = () => screen.getByRole('button', { name: /Expires/ });
    const expiryDay = () => ['month', 'day', 'year'].map((t) => within(screen.getByRole('group', { name: 'Expiry date' }))
      .getAllByRole('spinbutton').find((el) => el.getAttribute('data-type') === t)!.textContent).join('/');
    async function saveDraftPayload() {
      await makeAnEdit();
      fireEvent.click(screen.getByText('Save draft'));
      await waitFor(() => {
        expect(mockRpc.mock.calls.filter(([name]) => name === 'save_quote').length).toBe(1);
      });
      const [, args] = mockRpc.mock.calls.find(([name]) => name === 'save_quote')!;
      return (args as { p_quote_payload: Record<string, unknown> }).p_quote_payload;
    }

    it('keeps a picked date and sends it as the expiry', async () => {
      const quote = serveDraft({ chosen_expiry_date: '2026-12-15' });
      renderQuoteBuilder(quote.id);
      await screen.findByText('Save draft');

      expect(expiresTrigger()).toHaveTextContent('Pick a date');
      expect(expiryDay()).toBe('12/15/2026');
      const payload = await saveDraftPayload();
      expect(payload.chosen_expiry_date).toBe('2026-12-15');
      expect(payload.expires_at).toBe('2026-12-15');
    });

    it('switching to season end clears the pick and shows Sept 30', async () => {
      const quote = serveDraft({ chosen_expiry_date: '2026-12-15' });
      renderQuoteBuilder(quote.id);
      await screen.findByText('Save draft');

      fireEvent.click(expiresTrigger());
      // "Today" is pinned to 2026-03-16 above: season 2026, which ends Sept 30, 2026.
      fireEvent.click(screen.getByRole('option', { name: 'Sep 30, 2026 (season end)' }));
      expect(screen.queryByRole('group', { name: 'Expiry date' })).not.toBeInTheDocument();
      expect(expiresTrigger()).toHaveTextContent('Sep 30, 2026 (season end)');
      const payload = await saveDraftPayload();
      expect(payload.chosen_expiry_date).toBeNull();
      expect(payload.expires_at).toBe('2026-09-30');
      expect(payload).not.toHaveProperty('valid_days');
    });

    it('expiry "Pick a date" opens the DatePicker', async () => {
      const quote = serveDraft({ chosen_expiry_date: null });
      renderQuoteBuilder(quote.id);
      await screen.findByText('Save draft');
      expect(screen.queryByRole('group', { name: 'Expiry date' })).not.toBeInTheDocument();

      fireEvent.click(expiresTrigger());
      fireEvent.click(screen.getByRole('option', { name: 'Pick a date' }));
      expect(expiresTrigger()).toHaveTextContent('Pick a date');
      expect(await screen.findByRole('group', { name: 'Expiry date' })).toBeInTheDocument();
      const payload = await saveDraftPayload();
      expect(payload.chosen_expiry_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(payload.expires_at).toBe(payload.chosen_expiry_date);
      // The DatePicker shows the same plain day the quote stores.
      const [y, m, d] = String(payload.chosen_expiry_date).split('-').map(Number);
      expect(expiryDay()).toBe(`${m}/${d}/${y}`);
    });

    it('a quote with no pick opens on season end', async () => {
      const quote = serveDraft({ chosen_expiry_date: null });
      renderQuoteBuilder(quote.id);
      await screen.findByText('Save draft');

      expect(expiresTrigger()).toHaveTextContent('Sep 30, 2026 (season end)');
      expect((await saveDraftPayload()).chosen_expiry_date).toBeNull();
    });

    // 20270428100000 (Mason 2026-12-10): a quote rolled over to a later season runs to that season's end.
    it('a rolled-over quote for next season opens on next season end', async () => {
      const quote = serveDraft({ chosen_expiry_date: null, season: 2027 });
      renderQuoteBuilder(quote.id);
      await screen.findByText('Save draft');

      expect(expiresTrigger()).toHaveTextContent('Sep 30, 2027 (season end)');
      expect(screen.getByText(/Expires Sep 30, 2027/)).toBeInTheDocument();
      const payload = await saveDraftPayload();
      expect(payload.chosen_expiry_date).toBeNull();
      expect(payload.expires_at).toBe('2027-09-30');
    });

    // Sol 2026-12-14: a rolled-over quote sent before the fix keeps its stored date; the header shows that,
    // not next season's end, while Expires still offers what a re-send would store.
    it('a sent quote shows its stored expiry, not a re-worked one', async () => {
      const quote = serveDraft({ chosen_expiry_date: null, season: 2027, status: 'sent', expires_at: '2026-09-30' });
      renderQuoteBuilder(quote.id);

      expect(await screen.findByText(/Expires Sep 30, 2026/)).toBeInTheDocument();
      expect(screen.queryByText(/Expires Sep 30, 2027/)).not.toBeInTheDocument();
    });

    // Codex on #3850: Revise quote (no reload) prints what the revision's next send stores, not the stored date.
    it('revising that sent quote shows the season end its next send stores', async () => {
      const quote = serveDraft({ chosen_expiry_date: null, season: 2027, status: 'sent', expires_at: '2026-09-30' });
      renderQuoteBuilder(quote.id);
      expect(await screen.findByText(/Expires Sep 30, 2026/)).toBeInTheDocument();

      fireEvent.click(await screen.findByRole('button', { name: 'Revise quote' }));
      expect(await screen.findByText(/Expires Sep 30, 2027/)).toBeInTheDocument();
    });

    // Sol 2026-12-14 round 2: a revised quote's pick switched back to season end shows the season end the next send stores.
    it('a revised quote with a pick switched to season end shows the season end', async () => {
      const quote = serveDraft({ chosen_expiry_date: '2026-12-15', status: 'revised', expires_at: '2026-12-15' });
      renderQuoteBuilder(quote.id);
      expect(await screen.findByText(/Expires Dec 15, 2026/)).toBeInTheDocument();

      await waitFor(() => expect(expiresTrigger()).toBeEnabled());
      fireEvent.click(expiresTrigger());
      fireEvent.click(screen.getByRole('option', { name: 'Sep 30, 2026 (season end)' }));
      expect(await screen.findByText(/Expires Sep 30, 2026/)).toBeInTheDocument();
    });

    // Sol 2026-12-14 round 3: a saved, unsent revision with its pick cleared shows what its next send stores.
    it('a saved revision with its pick cleared shows the season end, not the old stored pick', async () => {
      const quote = serveDraft({ chosen_expiry_date: null, status: 'revised', expires_at: '2026-12-15' });
      renderQuoteBuilder(quote.id);

      expect(await screen.findByText(/Expires Sep 30, 2026/)).toBeInTheDocument();
      expect(screen.queryByText(/Expires Dec 15, 2026/)).not.toBeInTheDocument();
    });

    it('a quote with an earlier season keeps this season end', async () => {
      const quote = serveDraft({ chosen_expiry_date: null, season: 2025 });
      renderQuoteBuilder(quote.id);
      await screen.findByText('Save draft');

      expect(expiresTrigger()).toHaveTextContent('Sep 30, 2026 (season end)');
    });
  });

  /**
   * Only ONE of this page's eleven dialog openers is a save_quote conflict.
   *
   * The other ten are lifecycle actions — decline, email, version restore, convert,
   * book-as-order — that own no save_quote key at all. Recording the save scope at
   * those sites made the dialog claim an origin it did not have, so the reload it
   * offered retired a save_quote receipt whose own reply had never been validated.
   */
  it('does not let a decline-originated recovery reload release the save_quote key', async () => {
    const quote = { id: 'quote-decline-key', quote_number: 'Q-decline-key', customer_id: 'customer-1', customer: QUOTE_FIXTURE_CUSTOMER, tier: 1, valid_days: 30, header_notes: 'Local note', footer_notes: '', status: 'sent', is_planned: false, commission_split: { splits: [] }, row_version: 7, created_at: RECENT_QUOTE_CREATED_AT };
    const product = { id: 'product-1', product_name: 'Product', is_active: true, current_cost: 6, tier1_price: 10, unit_size: 'gal', inventory_unit: 'gal' };
    const section = { id: 'section-1', quote_id: quote.id, section_name: 'Products', confidence: 'maybe', sort_order: 0, section_notes: null, section_header_notes: null, needed_by_date: null, field_id: null };
    const item = { id: 'item-1', quote_id: quote.id, section_id: section.id, product_id: product.id, sort_order: 0, product, calc_mode: 'units_direct', total_units_needed: 2, price_per_unit: 10, price_override: null, current_cost: 6, suggested_rate: null, actual_rate: null, rate_unit: null, oz_per_acre: null, price_per_acre: null, acres: null, unit_size: 'gal', profit: 8, total_price: 20, net_margin: 40, notes: null, price_unit: null };
    mockFrom.mockImplementation((table: string) => {
      if (table === 'quotes') {
        return buildUpdateChain(
          { data: quote, error: null },
          { data: [{ ...quote, status: 'declined', row_version: 9 }], error: null },
        );
      }
      const data = table === 'quote_sections' ? [section] : table === 'quote_items' ? [item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [product] : [];
      return buildChain({ data, error: null });
    });

    renderQuoteBuilder(quote.id);
    await screen.findByDisplayValue('Local note');
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Decline quote' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Decline quote' }));

    fireEvent.click(await screen.findByText('Reload Quote'));
    await waitFor(() => expect(screen.queryByText('Reload Quote')).not.toBeInTheDocument());

    expect(
      mockResetIdempotencyKey,
      'a decline owns no save_quote key, so the recovery reload it opens must retire none',
    ).not.toHaveBeenCalled();
  });

  /**
   * The cost of F1 retention, paid for by scoping — raised by the gpt-5.6-sol review
   * of dff631f1 as the QuoteBuilder mirror of a finding already fixed in
   * CustomerDetail.
   *
   * Retaining the key past an ambiguous reply is the whole point of F1, but a
   * page-wide key then OUTLIVES the quote it was minted for. QuoteBuilder does not
   * remount when only `:id` changes, so quote B's save would go out under quote A's
   * unresolved key. The server fingerprints the payload against the cached key and
   * answers IDEMPOTENCY_PAYLOAD_CONFLICT — it fails closed, so there is no
   * cross-quote write — but B gets a conflict dialog it did nothing to earn.
   *
   * The fix scopes the key to the quote the RPC actually targets. This test binds
   * that: it deliberately reads the key OFF THE WIRE for B, so it fails if the scope
   * argument is dropped (both quotes would then share `test-idem-key--0`).
   */
  it('does not hand quote B the unresolved key minted for quote A', async () => {
    const { quote: quoteA, product, section, item } = makeQuoteFixture('draft', 7);
    const quoteB = { ...quoteA, id: 'quote-b', quote_number: 'Q-b', header_notes: 'Quote B header' };
    let quoteReads = 0;
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? (quoteReads++ === 0 ? quoteA : quoteB)
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    }));
    // Ambiguous on every attempt, so A's key is still outstanding when B is opened.
    mockRpc.mockImplementation(() => Promise.resolve({ data: null, error: null }));

    renderQuoteBuilderWithQuoteSwitch(quoteA.id, quoteB.id);
    await makeAnEdit();
    fireEvent.click(await screen.findByText('Save draft'));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
      p_idempotency_key: `test-idem-key-${quoteA.id}-0`,
    })));
    expect(mockResetIdempotencyKey).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('link', { name: 'Jump to quote B' }));
    await screen.findByDisplayValue('Quote B header');

    await makeAnEdit();
    fireEvent.click(screen.getByText('Save draft'));
    await waitFor(() => {
      const saves = mockRpc.mock.calls.filter(([name]) => name === 'save_quote');
      expect(saves.length).toBeGreaterThan(1);
    });
    const saveKeys = mockRpc.mock.calls
      .filter(([name]) => name === 'save_quote')
      .map(([, args]) => (args as { p_idempotency_key: string }).p_idempotency_key);
    const lastSaveKey = saveKeys[saveKeys.length - 1];
    expect(
      lastSaveKey,
      "quote B must mint its OWN key — inheriting A's unresolved key earns B a conflict dialog it did not cause",
    ).toBe(`test-idem-key-${quoteB.id}-0`);
  });

  /**
   * The second-order cost of scoping the key, raised by the gpt-5.6-sol review of
   * 5dad64e2 as a NEW interaction the scoping itself created.
   *
   * `reloadAfterStaleSave` releases the CURRENT render's scope. While one page-wide key
   * existed that was always the right one. Once the key is scoped, the stale-save dialog
   * — which stays open across a route change — can be recovered on a DIFFERENT quote:
   * clicking Reload would then retire quote B's key and strand quote A's rejected one,
   * so returning to A replays the same rejected key and re-opens the same conflict.
   *
   * The recovery is now bound to the quote that produced it. Retaining A's key is the
   * safe direction: a retained key can still replay, a wrongly retired one cannot.
   */
  it('retires neither quote\'s key when A\'s conflict dialog is recovered after a route change', async () => {
    const { quote: quoteA, product, section, item } = makeQuoteFixture('draft', 7);
    const quoteB = { ...quoteA, id: 'quote-b', quote_number: 'Q-b', header_notes: 'Quote B header' };
    let quoteReads = 0;
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? (quoteReads++ === 0 ? quoteA : quoteB)
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(
      name === 'save_quote'
        ? { data: null, error: { message: 'IDEMPOTENCY_PAYLOAD_CONFLICT' } }
        : { data: null, error: null },
    ));

    renderQuoteBuilderWithQuoteSwitch(quoteA.id, quoteB.id);
    await makeAnEdit();
    fireEvent.click(await screen.findByText('Save draft'));
    // A's save is rejected, so A's recovery dialog opens.
    expect(await screen.findByText('Reload Quote')).toBeInTheDocument();

    // The operator navigates to B with that dialog still open, then recovers it.
    fireEvent.click(screen.getByRole('link', { name: 'Jump to quote B' }));
    await screen.findByDisplayValue('Quote B header');
    fireEvent.click(screen.getByText('Reload Quote'));
    await waitFor(() => expect(screen.queryByText('Reload Quote')).not.toBeInTheDocument());

    expect(
      mockResetIdempotencyKey,
      "recovering A's conflict must not retire quote B's key — B never had an unresolved save",
    ).not.toHaveBeenCalledWith(quoteB.id);
    // And it must not retire A's key either, even though A's dialog is what closed.
    //
    // An earlier revision did retire it, on the reasoning that a payload-rejected key
    // can only ever be rejected again. That was a duplicate-write hazard: the key
    // rejects the CHANGED payload, but replaying the ORIGINAL one returns the server's
    // cached receipt, which on a create is the only way to learn the id of a row that
    // may already have committed. Retiring it lets a later retry insert twice.
    //
    // Retaining costs one unearned conflict dialog on returning to A, which self-heals
    // on A's own reload. That is the cheaper side of the trade, so this asserts the
    // key survives.
    expect(
      mockResetIdempotencyKey,
      "A's key is the receipt handle for a create that may have committed — recovery on another quote must not retire it",
    ).not.toHaveBeenCalledWith(quoteA.id);
  });

  it('recovers a legacy cached save after the migration boundary and releases its unusable key', async () => {
    const { quote, product, section, item } = makeQuoteFixture('draft', 7);
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    }));
    let saveAttempts = 0;
    mockRpc.mockImplementation((name: string) => {
      if (name !== 'save_quote') return Promise.resolve({ data: null, error: null });
      saveAttempts += 1;
      return Promise.resolve(saveAttempts === 1
        ? { data: null, error: { message: 'IDEMPOTENCY_PAYLOAD_CONFLICT' } }
        : { data: { quote_id: quote.id, row_version: 8 }, error: null });
    });

    renderQuoteBuilder(quote.id);
    await makeAnEdit();
    fireEvent.click(await screen.findByText('Save draft'));

    expect(await screen.findByText('Reload Quote')).toBeInTheDocument();
    expect(mockRpc).toHaveBeenLastCalledWith('save_quote', expect.objectContaining({
      p_idempotency_key: `test-idem-key-${quote.id}-0`,
    }));
    expect(mockResetIdempotencyKey).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Reload Quote'));
    await waitFor(() => expect(screen.queryByText('Reload Quote')).not.toBeInTheDocument());
    expect(mockResetIdempotencyKey).toHaveBeenCalledTimes(1);
    await makeAnEdit();
    fireEvent.click(screen.getByText('Save draft'));
    // The fresh key's save; a cost refresh may follow it.
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
      p_idempotency_key: `test-idem-key-${quote.id}-1`,
    })));
  });

  it('keeps a pre-migration existing Quote save compatible when both tokens are absent', async () => {
    const { quote, product, section, item } = makeQuoteFixture();
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
      ? { data: { quote_id: quote.id }, error: null }
      : { data: null, error: null }));

    renderQuoteBuilder(quote.id);
    await makeAnEdit();
    fireEvent.click(await screen.findByText('Save draft'));

    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
      p_quote_payload: expect.objectContaining({ row_version_expected: null }),
    })));
    expect(mockToast).not.toHaveBeenCalledWith('warning', expect.stringContaining('save-protection version'));
    expect(screen.queryByText('Reload Quote')).not.toBeInTheDocument();
  });

  it('reloads a pre-migration Quote after a commission-split conflict without requiring a row-version token', async () => {
    const { quote, product, section, item } = makeQuoteFixture();
    const reloadedQuote = {
      ...quote,
      header_notes: 'Saved by the other workflow',
      commission_split: { splits: [{ sales_rep_id: 'admin-1', percentage: 100 }] },
    };
    let quoteReads = 0;
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? (++quoteReads <= 2 ? quote : reloadedQuote)
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
      ? { data: null, error: { code: 'P0001', message: 'COMMISSION_SPLIT_CONFLICT: changed elsewhere' } }
      : { data: null, error: null }));

    renderQuoteBuilder(quote.id);
    const header = await screen.findByDisplayValue(quote.header_notes);
    fireEvent.change(header, { target: { value: 'Unsaved local edit' } });
    fireEvent.click(screen.getByText('Save draft'));
    fireEvent.click(await screen.findByRole('button', { name: 'Reload Quote' }));

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reload Quote' })).not.toBeInTheDocument());
    expect(screen.getByDisplayValue('Saved by the other workflow')).toBeInTheDocument();
    expect(mockToast).not.toHaveBeenCalledWith('error', expect.stringContaining('stable saved quote'));
  });

  it('adopts an exact N+1 save token and sends it on the next same-page save', async () => {
    const { quote, product, section, item } = makeQuoteFixture('draft', 7);
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    }));
    let saveCalls = 0;
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
      ? { data: { quote_id: quote.id, row_version: ++saveCalls === 1 ? 8 : 9 }, error: null }
      : { data: null, error: null }));

    renderQuoteBuilder(quote.id);
    await makeAnEdit();
    fireEvent.click(await screen.findByText('Save draft'));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
      p_quote_payload: expect.objectContaining({ row_version_expected: 7 }),
    })));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save draft' })).toHaveAttribute('title', 'No changes to save'));
    await makeAnEdit('Second edit');
    await waitFor(() => expect(screen.getByText('Save draft')).not.toBeDisabled());

    fireEvent.click(screen.getByText('Save draft'));
    await waitFor(() => {
      const quoteSaves = mockRpc.mock.calls.filter(([name]) => name === 'save_quote');
      expect(quoteSaves).toHaveLength(2);
      expect(quoteSaves[1][1]).toEqual(expect.objectContaining({
        p_quote_payload: expect.objectContaining({ row_version_expected: 8 }),
      }));
    });
    expect(mockToast).not.toHaveBeenCalledWith('warning', expect.stringContaining('save-protection version'));
    expect(screen.queryByText('Reload Quote')).not.toBeInTheDocument();
  });

  it('rejects a missing authoritative save token after a numeric Quote token was loaded', async () => {
    const { quote, product, section, item } = makeQuoteFixture('draft', 7);
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
      ? { data: { quote_id: quote.id }, error: null }
      : { data: null, error: null }));

    renderQuoteBuilder(quote.id);
    await makeAnEdit();
    fireEvent.click(await screen.findByText('Save draft'));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('save-protection version could not be confirmed'),
    ));
    expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
      p_quote_payload: expect.objectContaining({ row_version_expected: 7 }),
    }));
  });

  it('keeps a pre-migration same-page reopen compatible when its reread remains tokenless', async () => {
    const { quote, product, section, item } = makeQuoteFixture('accepted');
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? quote
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'revert_quote_status'
      ? { data: { success: true, old_status: 'accepted', new_status: 'sent' }, error: null }
      : name === 'save_quote'
        ? { data: { quote_id: quote.id }, error: null }
        : { data: null, error: null }));

    renderQuoteBuilder(quote.id);
    fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Un-accept' }));
    fireEvent.change(screen.getByPlaceholderText('Why is this quote being reopened?'), {
      target: { value: 'Corrected customer request' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Un-accept' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', 'Quote reopened to sent.'));
    expect(mockToast).not.toHaveBeenCalledWith('warning', expect.stringContaining('save-protection version'));
    fireEvent.click(await screen.findByRole('button', { name: 'Revise quote' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
      p_quote_payload: expect.objectContaining({ row_version_expected: null }),
    })));
    expect(mockToast).not.toHaveBeenCalledWith('warning', expect.stringContaining('save-protection version'));
    expect(screen.queryByText('Reload Quote')).not.toBeInTheDocument();
  });

  it('keeps a committed direct decline visible and opens recovery when its returned version jumps from 7 to 9', async () => {
    const quote = { id: 'quote-direct-jump', quote_number: 'Q-direct-jump', customer_id: 'customer-1', customer: QUOTE_FIXTURE_CUSTOMER, tier: 1, valid_days: 30, header_notes: 'Keep this local note', footer_notes: '', status: 'sent', is_planned: false, commission_split: { splits: [] }, row_version: 7, created_at: RECENT_QUOTE_CREATED_AT };
    const product = { id: 'product-1', product_name: 'Product', is_active: true, current_cost: 6, tier1_price: 10, unit_size: 'gal', inventory_unit: 'gal' };
    const section = { id: 'section-1', quote_id: quote.id, section_name: 'Products', confidence: 'maybe', sort_order: 0, section_notes: null, section_header_notes: null, needed_by_date: null, field_id: null };
    const item = { id: 'item-1', quote_id: quote.id, section_id: section.id, product_id: product.id, sort_order: 0, product, calc_mode: 'units_direct', total_units_needed: 2, price_per_unit: 10, price_override: null, current_cost: 6, suggested_rate: null, actual_rate: null, rate_unit: null, oz_per_acre: null, price_per_acre: null, acres: null, unit_size: 'gal', profit: 8, total_price: 20, net_margin: 40, notes: null, price_unit: null };
    mockFrom.mockImplementation((table: string) => {
      if (table === 'quotes') {
        return buildUpdateChain(
          { data: quote, error: null },
          { data: [{ ...quote, status: 'declined', row_version: 9 }], error: null },
        );
      }
      const data = table === 'quote_sections' ? [section] : table === 'quote_items' ? [item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [product] : [];
      return buildChain({ data, error: null });
    });

    renderQuoteBuilder(quote.id);
    fireEvent.change(await screen.findByDisplayValue('Keep this local note'), { target: { value: 'Keep this local edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Decline quote' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Decline quote' }));

    expect(await screen.findByText('Reload Quote')).toBeInTheDocument();
    expect(screen.getAllByText('Declined')).not.toHaveLength(0);
    expect(screen.getByDisplayValue('Keep this local edit')).toBeInTheDocument();
    expect(mockToast).toHaveBeenCalledWith('warning', expect.stringContaining('another edit may have completed'));
  });

  it('keeps the conflict dialog and every local quote edit when Reload cannot read sections', async () => {
    const quote = { id: 'quote-partial', quote_number: 'Q-partial', customer_id: 'customer-1', customer: QUOTE_FIXTURE_CUSTOMER, tier: 1, valid_days: 30, header_notes: 'Original header', footer_notes: '', status: 'draft', is_planned: false, commission_split: { splits: [] }, row_version: 7, created_at: RECENT_QUOTE_CREATED_AT };
    const product = { id: 'product-1', product_name: 'Product', is_active: true, current_cost: 6, tier1_price: 10, unit_size: 'gal', inventory_unit: 'gal' };
    const section = { id: 'section-1', quote_id: quote.id, section_name: 'Products', confidence: 'maybe', sort_order: 0, section_notes: null, section_header_notes: null, needed_by_date: null, field_id: null };
    const item = { id: 'item-1', quote_id: quote.id, section_id: section.id, product_id: product.id, sort_order: 0, product, calc_mode: 'units_direct', total_units_needed: 2, price_per_unit: 10, price_override: null, current_cost: 6, suggested_rate: null, actual_rate: null, rate_unit: null, oz_per_acre: null, price_per_acre: null, acres: null, unit_size: 'gal', profit: 8, total_price: 20, net_margin: 40, notes: null, price_unit: null };
    let sectionReads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'quote_sections' && ++sectionReads > 1) return buildChain({ data: null, error: { message: 'sections unavailable' } });
      const data = table === 'quotes' ? quote : table === 'quote_sections' ? [section] : table === 'quote_items' ? [item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [product] : [];
      return buildChain({ data, error: null });
    });
    mockRpc.mockResolvedValue({ data: null, error: { message: 'QUOTE_STALE_WRITE' } });
    renderQuoteBuilder(quote.id);
    const header = await screen.findByDisplayValue('Original header');
    fireEvent.change(header, { target: { value: 'Keep this quote edit' } });
    fireEvent.click(screen.getByText('Save draft'));
    await screen.findByText('Reload Quote');
    fireEvent.click(screen.getByText('Reload Quote'));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('current edits were kept')));
    expect(screen.getByText('Reload Quote')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Keep this quote edit')).toBeInTheDocument();
  });

  it('keeps the conflict dialog and local quote when the header version changes during Reload', async () => {
    const quote = { id: 'quote-unstable-reload', quote_number: 'Q-unstable', customer_id: 'customer-1', customer: QUOTE_FIXTURE_CUSTOMER, tier: 1, valid_days: 30, header_notes: 'Original header', footer_notes: '', status: 'draft', is_planned: false, commission_split: { splits: [] }, row_version: 7, created_at: RECENT_QUOTE_CREATED_AT };
    const changedQuote = { ...quote, header_notes: 'Other writer header', row_version: 8 };
    const product = { id: 'product-1', product_name: 'Product', is_active: true, current_cost: 6, tier1_price: 10, unit_size: 'gal', inventory_unit: 'gal' };
    const section = { id: 'section-1', quote_id: quote.id, section_name: 'Products', confidence: 'maybe', sort_order: 0, section_notes: null, section_header_notes: null, needed_by_date: null, field_id: null };
    const item = { id: 'item-1', quote_id: quote.id, section_id: section.id, product_id: product.id, sort_order: 0, product, calc_mode: 'units_direct', total_units_needed: 2, price_per_unit: 10, price_override: null, current_cost: 6, suggested_rate: null, actual_rate: null, rate_unit: null, oz_per_acre: null, price_per_acre: null, acres: null, unit_size: 'gal', profit: 8, total_price: 20, net_margin: 40, notes: null, price_unit: null };
    let quoteReads = 0;
    mockFrom.mockImplementation((table: string) => {
      const quoteData = table === 'quotes'
        ? (++quoteReads <= 2 ? quote : quoteReads === 3 ? changedQuote : { row_version: 9 })
        : null;
      return buildChain({ data: table === 'quotes' ? quoteData : table === 'quote_sections' ? [section] : table === 'quote_items' ? [item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [product] : [], error: null });
    });
    mockRpc.mockResolvedValue({ data: null, error: { message: 'QUOTE_STALE_WRITE' } });
    renderQuoteBuilder(quote.id);
    const header = await screen.findByDisplayValue('Original header');
    fireEvent.change(header, { target: { value: 'Keep this quote edit' } });
    fireEvent.click(screen.getByText('Save draft'));
    await screen.findByText('Reload Quote');
    fireEvent.click(screen.getByText('Reload Quote'));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('stable saved quote')));
    expect(screen.getByText('Reload Quote')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Keep this quote edit')).toBeInTheDocument();
  });

  it('uses the reread token after reopening before the next revise/save', async () => {
    const quote = { id: 'quote-reopen', quote_number: 'Q-reopen', customer_id: 'customer-1', customer: QUOTE_FIXTURE_CUSTOMER, tier: 1, valid_days: 30, header_notes: '', footer_notes: '', status: 'accepted', is_planned: false, commission_split: { splits: [] }, row_version: 7, created_at: RECENT_QUOTE_CREATED_AT };
    const product = { id: 'product-1', product_name: 'Product', is_active: true, current_cost: 6, tier1_price: 10, unit_size: 'gal', inventory_unit: 'gal' };
    const section = { id: 'section-1', quote_id: quote.id, section_name: 'Products', confidence: 'maybe', sort_order: 0, section_notes: null, section_header_notes: null, needed_by_date: null, field_id: null };
    const item = { id: 'item-1', quote_id: quote.id, section_id: section.id, product_id: product.id, sort_order: 0, product, calc_mode: 'units_direct', total_units_needed: 2, price_per_unit: 10, price_override: null, current_cost: 6, suggested_rate: null, actual_rate: null, rate_unit: null, oz_per_acre: null, price_per_acre: null, acres: null, unit_size: 'gal', profit: 8, total_price: 20, net_margin: 40, notes: null, price_unit: null };
    let quoteReads = 0;
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? (++quoteReads <= 2 ? quote : { row_version: 8 }) : table === 'quote_sections' ? [section] : table === 'quote_items' ? [item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [product] : [], error: null }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'revert_quote_status'
      ? { data: { success: true, old_status: 'accepted', new_status: 'sent' }, error: null }
      : { data: { quote_id: quote.id, row_version: 9 }, error: null }));
    renderQuoteBuilder(quote.id);
    fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Un-accept' }));
    fireEvent.change(screen.getByPlaceholderText('Why is this quote being reopened?'), { target: { value: 'Corrected customer request' } });
    fireEvent.click(screen.getByRole('button', { name: 'Un-accept' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Revise quote' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
      p_quote_payload: expect.objectContaining({ row_version_expected: 8 }),
    })));
    expect(screen.queryByText('Reload Quote')).not.toBeInTheDocument();
  });

  it('fails closed instead of adopting a jumped post-reopen token', async () => {
    const quote = { id: 'quote-jumped-token', quote_number: 'Q-jumped', customer_id: 'customer-1', customer: QUOTE_FIXTURE_CUSTOMER, tier: 1, valid_days: 30, header_notes: '', footer_notes: '', status: 'accepted', is_planned: false, commission_split: { splits: [] }, row_version: 7, created_at: RECENT_QUOTE_CREATED_AT };
    const product = { id: 'product-1', product_name: 'Product', is_active: true, current_cost: 6, tier1_price: 10, unit_size: 'gal', inventory_unit: 'gal' };
    const section = { id: 'section-1', quote_id: quote.id, section_name: 'Products', confidence: 'maybe', sort_order: 0, section_notes: null, section_header_notes: null, needed_by_date: null, field_id: null };
    const item = { id: 'item-1', quote_id: quote.id, section_id: section.id, product_id: product.id, sort_order: 0, product, calc_mode: 'units_direct', total_units_needed: 2, price_per_unit: 10, price_override: null, current_cost: 6, suggested_rate: null, actual_rate: null, rate_unit: null, oz_per_acre: null, price_per_acre: null, acres: null, unit_size: 'gal', profit: 8, total_price: 20, net_margin: 40, notes: null, price_unit: null };
    let quoteReads = 0;
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? (++quoteReads <= 2 ? quote : { row_version: 9 }) : table === 'quote_sections' ? [section] : table === 'quote_items' ? [item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [product] : [], error: null }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'revert_quote_status'
      ? { data: { success: true, old_status: 'accepted', new_status: 'sent' }, error: null }
      : { data: { quote_id: quote.id, row_version: 10 }, error: null }));
    renderQuoteBuilder(quote.id);
    fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Un-accept' }));
    fireEvent.change(screen.getByPlaceholderText('Why is this quote being reopened?'), { target: { value: 'Corrected customer request' } });
    fireEvent.click(screen.getByRole('button', { name: 'Un-accept' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning', expect.stringContaining('save-protection version could not be confirmed')));
    expect(mockToast).not.toHaveBeenCalledWith('success', 'Quote reopened to sent.');
    fireEvent.click(await screen.findByRole('button', { name: 'Revise quote' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
      p_quote_payload: expect.objectContaining({ row_version_expected: null }),
    })));
  });

  it('keeps the committed reopened status and gives refresh guidance when its token reread fails', async () => {
    const quote = { id: 'quote-reopen-read-fail', quote_number: 'Q-reopen-read-fail', customer_id: 'customer-1', customer: QUOTE_FIXTURE_CUSTOMER, tier: 1, valid_days: 30, header_notes: '', footer_notes: '', status: 'accepted', is_planned: false, commission_split: { splits: [] }, row_version: 7, created_at: RECENT_QUOTE_CREATED_AT };
    let quoteReads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'quotes') {
        quoteReads += 1;
        return buildChain(quoteReads <= 2 ? { data: quote, error: null } : { data: null, error: { message: 'row version read failed' } });
      }
      return buildChain({ data: table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : [], error: null });
    });
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'revert_quote_status'
      ? { data: { success: true, old_status: 'accepted', new_status: 'sent' }, error: null }
      : { data: null, error: null }));
    renderQuoteBuilder(quote.id);
    fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Un-accept' }));
    fireEvent.change(screen.getByPlaceholderText('Why is this quote being reopened?'), { target: { value: 'Corrected customer request' } });
    fireEvent.click(screen.getByRole('button', { name: 'Un-accept' }));
    await waitFor(() => expect(screen.getByText('Booked')).toBeInTheDocument());
    expect(mockToast).toHaveBeenCalledWith('warning', expect.stringContaining('was reopened'));
    expect(mockToast).not.toHaveBeenCalledWith('success', 'Quote reopened to sent.');
  });

  it('uses the reread token after freezing a quote before the next revise/save', async () => {
    const quote = { id: 'quote-freeze', quote_number: 'Q-freeze', customer_id: 'customer-1', customer: QUOTE_FIXTURE_CUSTOMER, tier: 1, valid_days: 30, header_notes: '', footer_notes: '', status: 'draft', is_planned: false, commission_split: { splits: [] }, row_version: 7, created_at: RECENT_QUOTE_CREATED_AT };
    const product = { id: 'product-1', product_name: 'Product', is_active: true, current_cost: 6, tier1_price: 10, unit_size: 'gal', inventory_unit: 'gal' };
    const section = { id: 'section-1', quote_id: quote.id, section_name: 'Products', confidence: 'maybe', sort_order: 0, section_notes: null, section_header_notes: null, needed_by_date: null, field_id: null };
    const item = { id: 'item-1', quote_id: quote.id, section_id: section.id, product_id: product.id, sort_order: 0, product, calc_mode: 'units_direct', total_units_needed: 2, price_per_unit: 10, price_override: null, current_cost: 6, suggested_rate: null, actual_rate: null, rate_unit: null, oz_per_acre: null, price_per_acre: null, acres: null, unit_size: 'gal', profit: 8, total_price: 20, net_margin: 40, notes: null, price_unit: null };
    let quoteReads = 0;
    let quoteSaves = 0;
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? (++quoteReads <= 2 ? quote : { row_version: 9 }) : table === 'quote_sections' ? [section] : table === 'quote_items' ? [item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [product] : [], error: null }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
      ? { data: { quote_id: quote.id, row_version: ++quoteSaves === 1 ? 8 : 10 }, error: null }
      : { data: { version_number: 1, row_version: 9 }, error: null }));
    vi.stubGlobal('URL', { ...URL, createObjectURL: vi.fn(() => 'blob:quote'), revokeObjectURL: vi.fn() });
    renderQuoteBuilder(quote.id);
    fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Mark as presented' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('create_quote_version', expect.objectContaining({
      p_expected_row_version: 8,
    })));
    await waitFor(() => expect(screen.getByText('Booked')).toBeInTheDocument());
    fireEvent.click(await screen.findByRole('button', { name: 'Revise quote' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
      p_quote_payload: expect.objectContaining({ row_version_expected: 9 }),
    })));
    expect(screen.queryByText('Reload Quote')).not.toBeInTheDocument();
  });

  it('locks the form while Mark as presented is still recording the version (Sol #1980 r5)', async () => {
    const quote = { id: 'quote-present-lock', quote_number: 'Q-lock', customer_id: 'customer-1', customer: QUOTE_FIXTURE_CUSTOMER, tier: 1, valid_days: 30, header_notes: '', footer_notes: '', status: 'draft', is_planned: false, commission_split: { splits: [] }, row_version: 7, created_at: RECENT_QUOTE_CREATED_AT };
    const product = { id: 'product-1', product_name: 'Product', is_active: true, current_cost: 6, tier1_price: 10, unit_size: 'gal', inventory_unit: 'gal' };
    const section = { id: 'section-1', quote_id: quote.id, section_name: 'Products', confidence: 'maybe', sort_order: 0, section_notes: null, section_header_notes: null, needed_by_date: null, field_id: null };
    const item = { id: 'item-1', quote_id: quote.id, section_id: section.id, product_id: product.id, sort_order: 0, product, calc_mode: 'units_direct', total_units_needed: 2, price_per_unit: 10, price_override: null, current_cost: 6, suggested_rate: null, actual_rate: null, rate_unit: null, oz_per_acre: null, price_per_acre: null, acres: null, unit_size: 'gal', profit: 8, total_price: 20, net_margin: 40, notes: null, price_unit: null };
    let finishVersion: (value: unknown) => void = () => {};
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? quote : table === 'quote_sections' ? [section] : table === 'quote_items' ? [item] : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? [product] : [], error: null }));
    mockRpc.mockImplementation((name: string) => name === 'save_quote'
      ? Promise.resolve({ data: { quote_id: quote.id, row_version: 8 }, error: null })
      : name === 'create_quote_version'
        ? new Promise((resolve) => { finishVersion = resolve; })
        : Promise.resolve({ data: null, error: null }));
    vi.stubGlobal('URL', { ...URL, createObjectURL: vi.fn(() => 'blob:quote'), revokeObjectURL: vi.fn() });
    renderQuoteBuilder(quote.id);
    expect(await screen.findByDisplayValue('Products')).toBeEnabled();
    fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Mark as presented' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('create_quote_version', expect.anything()));
    // Version still recording: an edit made now would not be in the sent booking.
    expect(screen.getByDisplayValue('Products')).toBeDisabled();
    finishVersion({ data: { version_number: 1, row_version: 9 }, error: null });
    await waitFor(() => expect(screen.getByText('Booked')).toBeInTheDocument());
  });

  it('requires a numeric reload and a new confirmed freeze before retrying an aborted email', async () => {
    const { quote, product, section, item } = makeQuoteFixture('sent', 7); // sent: a never-sent draft is saved first (KI-193), covered there
    let quoteReads = 0;
    let recoveryReadMode: 'jumped' | 'tokenless' | 'stable' | 'refrozen' = 'jumped';
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? (++quoteReads <= 2
            ? quote
            : recoveryReadMode === 'tokenless'
              ? { ...quote, status: 'sent', row_version: undefined }
              : { ...quote, status: 'sent', row_version: recoveryReadMode === 'refrozen' ? 10 : 9 })
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', email: 'grower@example.com', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    }));
    mockRpc.mockImplementation(() => Promise.resolve({
      data: {
        version_number: 1,
        status: 'created',
        row_version: recoveryReadMode === 'refrozen' ? 10 : 8,
      },
      error: null,
    }));

    renderQuoteBuilder(quote.id);
    fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Email to grower' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('save-protection version could not be confirmed'),
    ));
    expect(mockToast).toHaveBeenCalledWith(
      'error',
      expect.stringContaining('email was NOT sent'),
    );
    fireEvent.click(screen.getByRole('button', { name: /Keep editing/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Email to grower' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error',
      expect.stringContaining('email was NOT sent'),
    ));
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(mockToast).not.toHaveBeenCalledWith('success', expect.stringContaining('Quote emailed'));

    recoveryReadMode = 'tokenless';
    fireEvent.click(screen.getByRole('button', { name: 'Reload Quote' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error',
      expect.stringContaining('stable saved quote'),
    ));
    expect(screen.getByText('Reload Quote')).toBeInTheDocument();
    expect(mockSendEmail).not.toHaveBeenCalled();

    recoveryReadMode = 'stable';
    fireEvent.click(screen.getByRole('button', { name: 'Reload Quote' }));
    await waitFor(() => expect(screen.queryByText('Reload Quote')).not.toBeInTheDocument());
    recoveryReadMode = 'refrozen';
    // The reload rebuilds the preview with the reloaded prices; Email waits for it.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Email to grower' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Email to grower' }));
    await waitFor(() => expect(mockSendEmail).toHaveBeenCalledTimes(1));
    expect(mockRpc.mock.calls.filter(([name]) => name === 'create_quote_version')).toHaveLength(2);
  });

  it('creates and confirms a new version before emailing an already-sent quote after remount', async () => {
    const fixture = makeQuoteFixture('draft', 7);
    const { product, section, item } = fixture;
    const quote = { ...fixture.quote, status: 'sent' };
    let quoteReads = 0;
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? (++quoteReads <= 2 ? quote : { ...quote, row_version: 8 })
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', email: 'grower@example.com', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(
      name === 'create_quote_version'
        ? { data: { version_number: 2, status: 'created', row_version: 8 }, error: null }
        : { data: null, error: null },
    ));

    renderQuoteBuilder(quote.id);
    fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Email to grower' }));

    await waitFor(() => expect(mockSendEmail).toHaveBeenCalledTimes(1));
    expect(mockRpc).toHaveBeenCalledWith('create_quote_version', expect.objectContaining({
      p_quote_id: quote.id,
      p_method: 'emailed',
      p_expected_row_version: 7,
    }));
    // The PDF carries the expiry this send stored, read as a local date, not created_at + valid_days.
    expect(mockGenerateQuotePdf).toHaveBeenCalledWith(
      expect.objectContaining({ expires_at: new Date(2026, 10, 25).toISOString() }),
      expect.anything(),
    );
    expect(mockToast).toHaveBeenCalledWith('success', expect.stringContaining('Quote emailed'));
  });

  it('does not email the quote when the expiry its send stored cannot be read', async () => {
    const fixture = makeQuoteFixture('draft', 7);
    const { product, section, item } = fixture;
    const quote = { ...fixture.quote, status: 'sent' };
    let quoteReads = 0;
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? (++quoteReads <= 2 ? quote : quoteReads === 3 ? { ...quote, row_version: 8 } : { ...quote, row_version: 8, expires_at: null })
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', email: 'grower@example.com', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(
      name === 'create_quote_version'
        ? { data: { version_number: 2, status: 'created', row_version: 8 }, error: null }
        : { data: null, error: null },
    ));

    renderQuoteBuilder(quote.id);
    fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Email to grower' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('expiry date could not be read')));
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('replays the same version key and original token after the snapshot succeeds but email delivery fails', async () => {
    const { quote, product, section, item } = makeQuoteFixture('sent', 7); // sent: a never-sent draft is saved first (KI-193), covered there
    let quoteReads = 0;
    let createVersionCalls = 0;
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? (++quoteReads <= 2 ? quote : { ...quote, status: 'sent', row_version: 8 })
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', email: 'grower@example.com', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    }));
    mockRpc.mockImplementation((name: string) => {
      if (name === 'create_quote_version') {
        createVersionCalls += 1;
        return Promise.resolve({
          data: {
            version_number: 1,
            status: createVersionCalls === 1 ? 'created' : 'duplicate',
            row_version: 8,
          },
          error: null,
        });
      }
      return Promise.resolve({ data: null, error: null });
    });
    mockSendEmail
      .mockRejectedValueOnce(new Error('email transport failed'))
      .mockResolvedValueOnce({ deduplicated: false });

    renderQuoteBuilder(quote.id);
    fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Email to grower' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'email transport failed'));

    fireEvent.click(screen.getByRole('button', { name: 'Email to grower' }));
    await waitFor(() => expect(mockSendEmail).toHaveBeenCalledTimes(2));

    const versionCalls = mockRpc.mock.calls.filter(([name]) => name === 'create_quote_version');
    expect(versionCalls).toHaveLength(2);
    expect(versionCalls[0][1]).toEqual(expect.objectContaining({
      p_expected_row_version: 7,
    }));
    expect(versionCalls[1][1]).toEqual(expect.objectContaining({
      p_idempotency_key: versionCalls[0][1].p_idempotency_key,
      p_expected_row_version: 7,
    }));
    expect(mockToast).toHaveBeenCalledWith('success', expect.stringContaining('Quote emailed'));
  });

  it('uses the cached post token when the first lifecycle response is lost', async () => {
    const { quote, product, section, item } = makeQuoteFixture('sent', 7); // sent: a never-sent draft is saved first (KI-193), covered there
    let quoteReads = 0;
    let createVersionCalls = 0;
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? (++quoteReads <= 2 ? quote : { ...quote, status: 'sent', row_version: 8 })
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', email: 'grower@example.com', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    }));
    mockRpc.mockImplementation((name: string) => {
      if (name === 'create_quote_version') {
        createVersionCalls += 1;
        return Promise.resolve(createVersionCalls === 1
          ? { data: null, error: { message: 'network response lost' } }
          : {
              data: {
                version_number: 1,
                status: 'duplicate',
                row_version: 8,
              },
              error: null,
            });
      }
      return Promise.resolve({ data: null, error: null });
    });

    renderQuoteBuilder(quote.id);
    fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Email to grower' }));
    // ASSERTION DELIBERATELY CHANGED (H5 follow-up). This waited on the canned
    // literal 'Failed to email the quote', which only appeared because the
    // create_quote_version failure — a PLAIN OBJECT from a non-throwing rpc, so
    // `err instanceof Error` was false — had its real message discarded. The
    // subject of this test is the cached post token, not the toast text; it now
    // waits on the reason the server actually gave.
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'network response lost'));
    expect(mockSendEmail).not.toHaveBeenCalled();
    // The message reaching the operator went through the REAL sanitizer, so a
    // raw schema identifier could never have been passed along with it.
    const shownHere = mockToast.mock.calls.map((c) => String(c[1])).join(' | ');
    expect(shownHere).not.toMatch(/permission denied for|schema cache|relation "/i);

    fireEvent.click(screen.getByRole('button', { name: 'Email to grower' }));
    await waitFor(() => expect(mockSendEmail).toHaveBeenCalledTimes(1));

    const versionCalls = mockRpc.mock.calls.filter(([name]) => name === 'create_quote_version');
    expect(versionCalls).toHaveLength(2);
    expect(versionCalls[1][1]).toEqual(expect.objectContaining({
      p_idempotency_key: versionCalls[0][1].p_idempotency_key,
      p_expected_row_version: 7,
    }));
    expect(screen.queryByRole('button', { name: 'Reload Quote' })).not.toBeInTheDocument();
  });

  it('holds a stale version action key until a stable reload, then retries with the refreshed quote token', async () => {
    const { quote, product, section, item } = makeQuoteFixture('sent', 7); // sent: a never-sent draft is saved first (KI-193), covered there
    let quoteReads = 0;
    let createVersionCalls = 0;
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? (++quoteReads <= 2
            ? quote
            : { ...quote, row_version: quoteReads <= 4 ? 8 : 9 })
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', email: 'grower@example.com', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    }));
    mockRpc.mockImplementation((name: string) => {
      if (name === 'create_quote_version') {
        createVersionCalls += 1;
        return Promise.resolve(createVersionCalls === 1
          ? { data: null, error: { message: 'QUOTE_STALE_WRITE' } }
          : { data: { version_number: 2, status: 'created', row_version: 9 }, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    });

    renderQuoteBuilder(quote.id);
    fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Email to grower' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reload Quote' })).toBeInTheDocument());
    expect(mockSendEmail).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Keep editing/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Email to grower' }));
    expect(createVersionCalls).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: 'Reload Quote' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reload Quote' })).not.toBeInTheDocument());
    // ONE release, not two. The version-action key is retired, because this reload is
    // that action's own recovery. The save_quote key is NOT, because no save_quote
    // conflict happened here — an email/version failure opened this dialog. The
    // second release this once expected was the coupling CodeRabbit flagged at
    // CustomerDetail:964: a lifecycle recovery retiring a whole-record save receipt
    // whose own reply was never validated.
    expect(mockResetIdempotencyKey).toHaveBeenCalledTimes(1);

    // The reload rebuilds the preview with the reloaded prices; Email waits for it.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Email to grower' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Email to grower' }));
    await waitFor(() => expect(mockSendEmail).toHaveBeenCalledTimes(1));
    expect(mockRpc).toHaveBeenCalledWith('create_quote_version', expect.objectContaining({
      p_expected_row_version: 8,
    }));
  });

  it('converts a sent quote in one step, without saving it as accepted first (KI-12)', async () => {
    const fixture = makeQuoteFixture('sent', 7);
    const quote = { ...fixture.quote, created_at: new Date().toISOString() };
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes' ? quote
        : table === 'quote_sections' ? [fixture.section]
          : table === 'quote_items' ? [fixture.item]
            : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
              : table === 'products' ? [fixture.product]
                : [],
      error: null,
    }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'convert_quote_to_order'
      ? { data: { status: 'converted', order_id: 'order-1', order_number: 'O-1', warnings: [] }, error: null }
      : { data: null, error: null }));

    renderQuoteBuilder(quote.id);
    const opener = await screen.findByRole('button', { name: 'Draw from booking' });
    await waitFor(() => expect(opener).toBeEnabled());
    fireEvent.click(opener);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Whole booking' }));
    const dialog = await screen.findByRole('dialog', { name: /Draw the whole booking/ });
    const convertButton = within(dialog).getByRole('button', { name: 'Create order' });
    await waitFor(() => expect(convertButton).toBeEnabled());
    fireEvent.click(convertButton);

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/orders/order-1'));
    // The RPC accepts the quote in the same transaction as the order, against the loaded token.
    expect(mockRpc).toHaveBeenCalledWith(
      'convert_quote_to_order',
      expect.objectContaining({ p_quote_id: quote.id, p_expected_row_version: 7 }),
    );
    expect(mockRpc).not.toHaveBeenCalledWith('save_quote', expect.anything());
  });

  it('leaves the quote status alone when the conversion fails', async () => {
    const fixture = makeQuoteFixture('sent', 7);
    const quote = { ...fixture.quote, created_at: new Date().toISOString() };
    const quoteUpdates: unknown[] = [];
    mockFrom.mockImplementation((table: string) => {
      const chain = buildChain({
        data: table === 'quotes' ? quote
          : table === 'quote_sections' ? [fixture.section]
            : table === 'quote_items' ? [fixture.item]
              : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
                : table === 'products' ? [fixture.product]
                  : [],
        error: null,
      });
      if (table === 'quotes') {
        chain.update = (values: unknown) => {
          quoteUpdates.push(values);
          return chain;
        };
      }
      return chain;
    });
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'convert_quote_to_order'
      ? { data: null, error: { message: 'COST_BASIS_REQUIRED: a line has no cost' } }
      : { data: null, error: null }));

    renderQuoteBuilder(quote.id);
    const opener = await screen.findByRole('button', { name: 'Draw from booking' });
    await waitFor(() => expect(opener).toBeEnabled());
    fireEvent.click(opener);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Whole booking' }));
    const dialog = await screen.findByRole('dialog', { name: /Draw the whole booking/ });
    const convertButton = within(dialog).getByRole('button', { name: 'Create order' });
    await waitFor(() => expect(convertButton).toBeEnabled());
    fireEvent.click(convertButton);

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('no recorded cost')));
    expect(mockRpc).not.toHaveBeenCalledWith('save_quote', expect.anything());
    expect(quoteUpdates).toEqual([]);
    expect(mockNavigate).not.toHaveBeenCalledWith(expect.stringContaining('/orders/'));
  });

  // Item 11 (Mason 2026-10-26): a rep is warned when cost has gone up since a line was quoted,
  // without seeing any cost number (20261030090000 returns yes/no flags only).
  describe('cost-rise warning for reps', () => {
    function serveSentQuote(alerts: Array<{ quote_item_id: string; cost_rose: boolean; below_cost: boolean }>) {
      const fixture = makeQuoteFixture('sent', 7);
      mockFrom.mockImplementation((table: string) => buildChain({
        data: table === 'quotes' ? fixture.quote
          : table === 'quote_sections' ? [fixture.section]
            : table === 'quote_items' ? [fixture.item]
              : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
                : table === 'products' ? [fixture.product]
                  : [],
        error: null,
      }));
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'get_quote_cost_alerts'
        ? { data: alerts, error: null }
        : { data: null, error: null }));
      return fixture;
    }

    it('tells a rep the cost has gone up, with no numbers', async () => {
      authState.role = 'sales_rep';
      const fixture = serveSentQuote([{ quote_item_id: 'item-1', cost_rose: true, below_cost: false }]);
      renderQuoteBuilder(fixture.quote.id);
      expect(await screen.findByText('Cost has gone up since this was quoted.')).toBeInTheDocument();
      expect(mockRpc).toHaveBeenCalledWith('get_quote_cost_alerts', { p_quote_id: fixture.quote.id });
      expect(screen.queryByText(/today \$/)).not.toBeInTheDocument();
    });

    it('tells a rep when the price is below today’s cost', async () => {
      authState.role = 'sales_rep';
      const fixture = serveSentQuote([{ quote_item_id: 'item-1', cost_rose: true, below_cost: true }]);
      renderQuoteBuilder(fixture.quote.id);
      expect(await screen.findByText("Below today's cost: converting needs an admin's approval.")).toBeInTheDocument();
      expect(screen.queryByText('Cost has gone up since this was quoted.')).not.toBeInTheDocument();
    });

    it('does not ask for the flags for an admin, who sees the costs themselves', async () => {
      const fixture = serveSentQuote([{ quote_item_id: 'item-1', cost_rose: true, below_cost: false }]);
      renderQuoteBuilder(fixture.quote.id);
      await screen.findByRole('spinbutton', { name: 'Price per unit' });
      expect(mockRpc).not.toHaveBeenCalledWith('get_quote_cost_alerts', expect.anything());
      expect(screen.queryByText('Cost has gone up since this was quoted.')).not.toBeInTheDocument();
    });
  });

  // Item 11a / KI-82: after Save an admin sees the cost the database recorded for each saved line,
  // not the cost the page loaded with, and the just-saved quote is not marked as changed.
  it('shows each saved line’s recorded cost after Save, without marking the quote changed', async () => {
    const { quote, product, section, item } = makeQuoteFixture('draft', 7);
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes' ? quote
        : table === 'quote_sections' ? [section]
          : table === 'quote_items' ? [item]
            : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
              : table === 'products' ? [product]
                : [],
      error: null,
    }));
    mockRpc.mockImplementation((name: string, args?: unknown) => {
      if (name === 'save_quote') {
        const line = (args as { p_sections: Array<{ items: Array<{ client_key: string; price_per_unit: number }> }> }).p_sections[0].items[0];
        return Promise.resolve({ data: {
          quote_id: quote.id, row_version: 8,
          item_ids: { [line.client_key]: 'item-1' },
          item_prices: { [line.client_key]: line.price_per_unit },
        }, error: null });
      }
      if (name === 'get_admin_cost_fields') {
        // The database recorded $7.00 for the saved line, today's cost for the product; the page
        // loaded both at $6.00.
        const table = (args as { p_table: string }).p_table;
        return Promise.resolve({ data: table === 'quote_items'
          ? { 'item-1': { current_cost: 7, profit: 6, net_margin: 30, cost_at_quote_cents: 700 } }
          : { 'product-1': { current_cost: 7 } }, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    });

    renderQuoteBuilder(quote.id);
    await screen.findByText('$6.00');
    await waitFor(() => expect(dirtyStates[dirtyStates.length - 1]).toBe(false));
    await makeAnEdit();
    fireEvent.click(screen.getByText('Save draft'));

    expect(await screen.findByText('$7.00')).toBeInTheDocument();
    // Today's cost is re-read too, so the line never shows a stale "today" beside the recorded cost.
    expect(screen.queryByText(/today \$6\.00/)).not.toBeInTheDocument();
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('get_admin_cost_fields', { p_table: 'products', p_ids: ['product-1'] }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('get_admin_cost_fields', { p_table: 'quote_items', p_ids: ['item-1'] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(dirtyStates[dirtyStates.length - 1]).toBe(false);
  });

  describe('sent-price lock (To-Do 1.2)', () => {
    // A revised quote whose V1 was sent at 10.00; the catalog tier 1 price is 12.00 today.
    function configureLockedQuote(quoteTier = 1, todayTier1Price = 12) {
      const fixture = makeQuoteFixture('sent', 7);
      const quote = { ...fixture.quote, status: 'revised', created_at: new Date().toISOString(), tier: quoteTier };
      const product = { ...fixture.product, tier1_price: todayTier1Price };
      const item = { ...fixture.item, product };
      const sentVersion = {
        id: 'version-1',
        quote_id: quote.id,
        version_number: 1,
        sent_by: 'user-1',
        sent_at: '2026-10-25T15:00:00.000Z',
        sent_method: 'presented',
        snapshot_data: {
          quote: {
            quote_number: quote.quote_number, customer_id: 'customer-1', tier: 1, status: 'sent',
            total_price: 20, total_cost: 12, total_profit: 8, total_margin_pct: 40, valid_days: 30,
            expires_at: null, header_notes: null, footer_notes: null, is_planned: false, commission_split: null,
          },
          sections: [{
            section_name: 'Products', confidence: 'maybe', sort_order: 0, section_notes: null, section_header_notes: null,
            needed_by_date: null,
            items: [{
              quote_item_id: 'item-1', price_override: null, product_id: 'product-1', product_name: 'Product',
              sku: null, sort_order: 0, notes: null, price_per_unit: 10, current_cost: 6, suggested_rate: null,
              actual_rate: null, rate_unit: null, oz_per_acre: null, price_per_acre: null, acres: null,
              total_units_needed: 2, unit_size: 'gal', profit: 8, total_price: 20, net_margin: 40,
              calc_mode: 'units_direct', price_unit: null,
            }],
          }],
        },
        pdf_url: null,
        notes: null,
        restore_trusted_at: '2026-10-25T15:00:00.000Z',
      };
      mockFrom.mockImplementation((table: string) => buildChain({
        data: table === 'quotes' ? quote
          : table === 'quote_sections' ? [fixture.section]
            : table === 'quote_items' ? [item]
              : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
                : table === 'products' ? [product]
                  : table === 'quote_versions' ? [sentVersion]
                    : [],
        error: null,
      }));
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
        ? { data: { quote_id: quote.id, row_version: 8, item_ids: { } }, error: null }
        : name === 'restore_quote_version'
          ? { data: { status: 'restored', restored_from_version: 1, quote_id: quote.id, row_version: 8 }, error: null }
          : { data: null, error: null }));
      return { quote, sentVersion };
    }
    const savedLine = () => (mockRpc.mock.calls.find(([name]) => name === 'save_quote')?.[1] as {
      p_sections: Array<{ items: Array<{ id: string | null; price_per_unit: number; price_override: number | null; use_todays_price: boolean }> }>;
    }).p_sections[0].items[0];

    // KI-105 (Sol): "Use Tier N" must not change only the label while the lines keep another tier's price.
    it('"Use Tier 1" on a sent Tier 2 quote moves its locked lines to the current Tier 1 price', async () => {
      const { quote } = configureLockedQuote(2);
      renderQuoteBuilder(quote.id);
      const price = await screen.findByRole('spinbutton', { name: 'Price per unit' });
      await waitFor(() => expect(price).toBeEnabled());
      expect(price).toHaveValue(10);
      fireEvent.click(await screen.findByRole('button', { name: 'Switch to Tier 1' }));

      expect(screen.queryByText(/this quote uses Tier/)).not.toBeInTheDocument();
      expect(price).toHaveValue(12);
      fireEvent.click(screen.getByRole('checkbox', { name: 'Grower agreed to $12.00 (was $10.00)' }));
      fireEvent.click(screen.getByRole('button', { name: /Save Draft|Save Changes|Save/ }));
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      expect(savedLine()).toMatchObject({ id: 'item-1', price_per_unit: 12, use_todays_price: true });
    });

    it('picking the sent tier again after "Use Tier 1" puts back the sent price (Sol, #1605)', async () => {
      const { quote } = configureLockedQuote(2);
      renderQuoteBuilder(quote.id);
      const price = await screen.findByRole('spinbutton', { name: 'Price per unit' });
      await waitFor(() => expect(price).toBeEnabled());
      fireEvent.click(await screen.findByRole('button', { name: 'Switch to Tier 1' }));
      expect(price).toHaveValue(12);
      fireEvent.change(screen.getByDisplayValue('Tier 1'), { target: { value: '2' } });

      expect(price).toHaveValue(10);
      fireEvent.click(screen.getByRole('checkbox', { name: 'Keep Tier 2' }));
      fireEvent.click(screen.getByRole('button', { name: /Save Draft|Save Changes|Save/ }));
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      expect(savedLine()).toMatchObject({ id: 'item-1', price_per_unit: 10, use_todays_price: false });
    });

    it('keeps the sent price through an edit after the catalog price rose', async () => {
      const { quote } = configureLockedQuote();
      renderQuoteBuilder(quote.id);
      expect(await screen.findByText(/Prices stay as sent in version 1/)).toBeInTheDocument();
      const units = await screen.findByRole('spinbutton', { name: 'Quantity' });
      await waitFor(() => expect(units).toBeEnabled());
      fireEvent.change(units, { target: { value: '3' } });
      expect(screen.getByRole('spinbutton', { name: 'Price per unit' })).toHaveValue(10);
      fireEvent.click(screen.getByRole('button', { name: /Save Draft|Save Changes|Save/ }));

      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      expect(savedLine()).toMatchObject({ id: 'item-1', price_per_unit: 10, price_override: null, use_todays_price: false });
    });

    it('gives the Use today link a real 40px box at md, with no pseudo hit area', async () => {
      const { quote } = configureLockedQuote();
      renderQuoteBuilder(quote.id);
      const link = await screen.findByRole('button', { name: 'Use today $12.00' });
      expect(link.className).toContain('md:min-h-10');
      expect(link.className).not.toContain('md:after:h-8');
      expect(link.className).not.toContain('after:');
    });

    // Item 10b (Mason 2026-10-27, 20261029120000): a changed price applies without a re-send; a
    // higher one needs the rep's "grower agreed" tick. Until then (#1105) it needed a re-send.
    it('takes today\'s price on one line only when asked, with no re-send but the grower\'s OK', async () => {
      const { quote } = configureLockedQuote();
      renderQuoteBuilder(quote.id);
      fireEvent.click(await screen.findByRole('button', { name: 'Use today $12.00' }));

      expect(screen.getByRole('spinbutton', { name: 'Price per unit' })).toHaveValue(12);
      expect(screen.getByText('Sent at $10.00')).toBeInTheDocument();
      expect(screen.queryByText(/Prices or lines changed after version 1 was sent/)).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('checkbox', { name: 'Grower agreed to $12.00 (was $10.00)' }));
      fireEvent.click(screen.getByRole('button', { name: /Save Draft|Save Changes|Save/ }));
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      expect(savedLine()).toMatchObject({ id: 'item-1', price_per_unit: 12, price_override: null, use_todays_price: true, grower_confirmed: true });
    });

    it('keeps the price the database stored at the last save, not the one loaded', async () => {
      const { quote } = configureLockedQuote();
      mockRpc.mockImplementation((name: string, args?: unknown) => {
        if (name !== 'save_quote') return Promise.resolve({ data: null, error: null });
        const line = (args as { p_sections: Array<{ items: Array<{ client_key: string; price_per_unit: number }> }> })
          .p_sections[0].items[0];
        return Promise.resolve({ data: {
          quote_id: quote.id, row_version: 8,
          item_ids: { [line.client_key]: 'item-1' },
          item_prices: { [line.client_key]: line.price_per_unit },
        }, error: null });
      });
      renderQuoteBuilder(quote.id);
      const price = await screen.findByRole('spinbutton', { name: 'Price per unit' });
      await waitFor(() => expect(price).toBeEnabled());
      fireEvent.change(price, { target: { value: '11' } });
      fireEvent.click(screen.getByRole('checkbox', { name: 'Grower agreed to $11.00 (was $10.00)' }));
      fireEvent.click(screen.getByRole('button', { name: /Save Draft|Save Changes|Save/ }));
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      // The save succeeded, so the quote is clean again and Save waits for the next change.
      await waitFor(() => expect(screen.getByRole('button', { name: /Save Draft|Save Changes|Save/ })).toHaveAttribute('title', 'No changes to save'));

      // Clearing the manual price returns the line to what the database now holds (11), not 10.
      fireEvent.click(screen.getByRole('button', { name: 'Reset the manual price' }));
      expect(screen.getByRole('spinbutton', { name: 'Price per unit' })).toHaveValue(11);
    });

    it('names a line by the row id its save returned, not only the id it loaded with', async () => {
      const { quote, sentVersion } = configureLockedQuote();
      // The sent version names the row the next save returns (item-2), as for a line added and
      // saved since the page loaded: its local item never carries that id.
      sentVersion.snapshot_data.sections[0].items[0].quote_item_id = 'item-2';
      mockRpc.mockImplementation((name: string, args?: unknown) => {
        if (name !== 'save_quote') return Promise.resolve({ data: null, error: null });
        const line = (args as { p_sections: Array<{ items: Array<{ client_key: string; price_per_unit: number }> }> })
          .p_sections[0].items[0];
        return Promise.resolve({ data: {
          quote_id: quote.id, row_version: 8,
          item_ids: { [line.client_key]: 'item-2' },
          item_prices: { [line.client_key]: line.price_per_unit },
        }, error: null });
      });
      renderQuoteBuilder(quote.id);
      expect(await screen.findByText('New since version 1')).toBeInTheDocument();
      const units = await screen.findByRole('spinbutton', { name: 'Quantity' });
      await waitFor(() => expect(units).toBeEnabled());
      fireEvent.change(units, { target: { value: '3' } });
      fireEvent.click(screen.getByRole('button', { name: /Save Draft|Save Changes|Save/ }));

      await waitFor(() => expect(screen.queryByText('New since version 1')).not.toBeInTheDocument());
      expect(screen.queryByText(/Prices or lines changed after version 1 was sent/)).not.toBeInTheDocument();
    });

    it('asks for a reload when the database stored a different price than the screen shows', async () => {
      const { quote } = configureLockedQuote();
      // The catalog moved to 13.00 after the page loaded at 12.00: save_quote prices today's line at 13.
      mockRpc.mockImplementation((name: string, args?: unknown) => {
        if (name !== 'save_quote') return Promise.resolve({ data: null, error: null });
        const line = (args as { p_sections: Array<{ items: Array<{ client_key: string }> }> }).p_sections[0].items[0];
        return Promise.resolve({ data: {
          quote_id: quote.id, row_version: 8,
          item_ids: { [line.client_key]: 'item-1' },
          item_prices: { [line.client_key]: 13 },
        }, error: null });
      });
      renderQuoteBuilder(quote.id);
      fireEvent.click(await screen.findByRole('button', { name: 'Use today $12.00' }));
      fireEvent.click(screen.getByRole('checkbox', { name: 'Grower agreed to $12.00 (was $10.00)' }));
      fireEvent.click(screen.getByRole('button', { name: /Save Draft|Save Changes|Save/ }));

      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning', expect.stringContaining('Reload the quote to see the saved prices')));
      expect(await screen.findByRole('button', { name: 'Reload Quote' })).toBeInTheDocument();
    });

    it('opens a new quote whose create stored a different price, instead of a reload that cannot recover it', async () => {
      // On /quotes/new the reload dialog cannot load the quote (the route names none) and the next
      // save would send no quote id, creating a second quote. The create opens the saved quote.
      const product = { id: 'product-1', product_name: 'Product', is_active: true, current_cost: 6, tier1_price: 10, unit_size: 'gal', inventory_unit: 'gal' };
      mockFrom.mockImplementation((table: string) => buildChain({
        data: table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true,
          default_commission_split: { splits: [{ recipient: 'Rep', percentage: 100 }] } }]
          : table === 'products' ? [product]
            : [],
        error: null,
      }));
      mockRpc.mockImplementation((name: string, args?: unknown) => {
        if (name === 'generate_quote_number') return Promise.resolve({ data: 'Q-2026-0042', error: null });
        if (name !== 'save_quote') return Promise.resolve({ data: null, error: null });
        const line = (args as { p_sections: Array<{ items: Array<{ client_key: string }> }> }).p_sections[0].items[0];
        return Promise.resolve({ data: {
          quote_id: 'quote-new', row_version: 1,
          item_ids: { [line.client_key]: 'item-1' },
          item_prices: { [line.client_key]: 13 },
        }, error: null });
      });
      renderQuoteBuilder();
      const customerBox = await screen.findByRole('combobox', { name: 'Customer' });
      fireEvent.change(customerBox, { target: { value: 'Farm' } });
      fireEvent.click(await screen.findByRole('option', { name: /Farm/ }));
      fireEvent.click(await screen.findByRole('button', { name: 'Add one' }));
      fireEvent.click(await screen.findByRole('button', { name: /Select product/ }));
      const picker = await screen.findByRole('dialog');
      fireEvent.click(await within(picker).findByRole('button', { name: /T1 price/ }));
      fireEvent.change(await screen.findByRole('spinbutton', { name: 'Quantity' }), { target: { value: '2' } });
      fireEvent.click(screen.getByRole('button', { name: /Save draft/ }));

      await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/quotes/quote-new', { replace: true }));
      expect(mockToast).toHaveBeenCalledWith('warning', expect.stringContaining('Check the saved prices before sending it'));
      expect(screen.queryByRole('button', { name: 'Reload Quote' })).not.toBeInTheDocument();
    });

    it('does not mark the quote presented when its save stored a different price than the preview showed', async () => {
      const { quote } = configureLockedQuote();
      mockRpc.mockImplementation((name: string, args?: unknown) => {
        if (name !== 'save_quote') return Promise.resolve({ data: { version_number: 2, row_version: 9 }, error: null });
        const line = (args as { p_sections: Array<{ items: Array<{ client_key: string }> }> }).p_sections[0].items[0];
        return Promise.resolve({ data: {
          quote_id: quote.id, row_version: 8,
          item_ids: { [line.client_key]: 'item-1' },
          item_prices: { [line.client_key]: 13 },
        }, error: null });
      });
      vi.stubGlobal('URL', { ...URL, createObjectURL: vi.fn(() => 'blob:quote'), revokeObjectURL: vi.fn() });
      renderQuoteBuilder(quote.id);
      // Preview opens only for a saved quote with no unsaved changes; the save Mark as presented runs stores $13.
      await screen.findByRole('button', { name: 'Use today $12.00' });
      fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Mark as presented' }));

      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning', expect.stringContaining('Reload the quote to see the saved prices')));
      expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything());
      expect(mockRpc).not.toHaveBeenCalledWith('create_quote_version', expect.anything());
    });

    // Quotes UI redesign, Feedback fixes: same apply, then a toast built from the page's rounded totals.
    it('Use today\'s prices shows the result toast', async () => {
      const { quote } = configureLockedQuote();
      renderQuoteBuilder(quote.id);
      const price = await screen.findByRole('spinbutton', { name: 'Price per unit' });
      await waitFor(() => expect(price).toBeEnabled());
      expect(price).toHaveValue(10);
      mockToast.mockClear();
      fireEvent.click(screen.getByRole('button', { name: "Use today's prices" }));

      expect(price).toHaveValue(12);
      expect(mockToast).toHaveBeenCalledTimes(1);
      expect(mockToast).toHaveBeenCalledWith(
        'success',
        "1 line now uses today's Tier 1 prices. Total went from $20.00 to $24.00. Save draft to keep it.",
      );
    });

    it('Use today\'s prices with nothing to change says so', async () => {
      const { quote } = configureLockedQuote(1, 10);
      renderQuoteBuilder(quote.id);
      const price = await screen.findByRole('spinbutton', { name: 'Price per unit' });
      await waitFor(() => expect(price).toBeEnabled());
      mockToast.mockClear();
      fireEvent.click(screen.getByRole('button', { name: "Use today's prices" }));

      expect(price).toHaveValue(10);
      expect(mockToast).toHaveBeenCalledTimes(1);
      expect(mockToast).toHaveBeenCalledWith('info', "Prices already match today's Tier 1 prices. Nothing changed.");
    });

    it('rewinds to the version last sent in one confirmed step', async () => {
      const { quote, sentVersion } = configureLockedQuote();
      // A line the customer was not sent still needs a re-send (a changed price no longer does).
      sentVersion.snapshot_data.sections[0].items[0].quote_item_id = 'item-2';
      renderQuoteBuilder(quote.id);
      fireEvent.click(await screen.findByRole('button', { name: 'Rewind to version 1' }));
      const dialog = await screen.findByRole('alertdialog', { name: 'Rewind to version 1?' });
      expect(within(dialog).getByText(/every section's Timing and Confidence are cleared/)).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Rewind to version 1' }));

      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith(
        'restore_quote_version',
        expect.objectContaining({ p_quote_id: quote.id, p_version_id: 'version-1' }),
      ));
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', 'Restored from version 1'));
    });
  });

  // KI-105 (Mason, 2026-11-05): anyone may quote at a tier other than the customer's assigned one, but
  // only on purpose: Save needs "Use Tier N" or the "Quote at Tier M anyway" tick. Screen only.
  describe('tier check (KI-105)', () => {
    function renderDraftAtTier(quoteTier: number) {
      const fixture = makeQuoteFixture('draft', 7);
      const quote = { ...fixture.quote, tier: quoteTier };
      const product = { ...fixture.product, tier2_price: 9 };
      mockFrom.mockImplementation((table: string) => buildChain({
        data: table === 'quotes' ? quote
          : table === 'quote_sections' ? [fixture.section]
            : table === 'quote_items' ? [{ ...fixture.item, product, price_per_unit: quoteTier === 2 ? 9 : 10 }]
              : table === 'products' ? [product]
                : [],
        error: null,
      }));
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
        ? { data: { quote_id: quote.id, row_version: 8 }, error: null }
        : { data: null, error: null }));
      renderQuoteBuilder(quote.id);
    }
    const save = () => fireEvent.click(screen.getByRole('button', { name: /Save Draft|Save Changes|Save/ }));
    const saveCalls = () => mockRpc.mock.calls.filter(([name]) => name === 'save_quote');

    it('refuses Save at another tier until "Quote at Tier 2 anyway" is ticked', async () => {
      renderDraftAtTier(2);
      expect(await screen.findByText('This customer is assigned Tier 1; this quote uses Tier 2.')).toBeInTheDocument();
      await waitFor(() => expect(screen.getByRole('spinbutton', { name: 'Price per unit' })).toBeEnabled());
      await makeAnEdit();
      save();
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('This customer is assigned Tier 1.')));
      expect(saveCalls()).toHaveLength(0);

      fireEvent.click(screen.getByRole('checkbox', { name: 'Keep Tier 2' }));
      save();
      await waitFor(() => expect(saveCalls()).toHaveLength(1));
      expect(saveCalls()[0][1]).toMatchObject({ p_quote_payload: expect.objectContaining({ tier: 2 }) });
    });

    it('"Use Tier 1" switches the quote and its prices back, and Save needs nothing more', async () => {
      renderDraftAtTier(2);
      const price = await screen.findByRole('spinbutton', { name: 'Price per unit' });
      await waitFor(() => expect(price).toBeEnabled());
      expect(price).toHaveValue(9);
      fireEvent.click(await screen.findByRole('button', { name: 'Switch to Tier 1' }));
      expect(price).toHaveValue(10);
      expect(screen.queryByText(/this quote uses Tier/)).not.toBeInTheDocument();
      save();
      await waitFor(() => expect(saveCalls()).toHaveLength(1));
      expect(saveCalls()[0][1]).toMatchObject({ p_quote_payload: expect.objectContaining({ tier: 1 }) });
    });

    it('checks the tier the customer has now, not the one loaded with the quote (Sol)', async () => {
      renderDraftAtTier(1);
      await waitFor(() => expect(screen.getByRole('spinbutton', { name: 'Price per unit' })).toBeEnabled());
      await makeAnEdit();
      expect(screen.queryByText(/this quote uses Tier/)).not.toBeInTheDocument();
      mockReadAssignedTier.mockResolvedValueOnce(2);
      save();
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('This customer is assigned Tier 2.')));
      expect(saveCalls()).toHaveLength(0);
      expect(await screen.findByText('This customer is assigned Tier 2; this quote uses Tier 1.')).toBeInTheDocument();
    });

    it('a tick for the old assigned tier does not carry over when the assigned tier changes', async () => {
      renderDraftAtTier(2);
      await waitFor(() => expect(screen.getByRole('spinbutton', { name: 'Price per unit' })).toBeEnabled());
      await makeAnEdit();
      fireEvent.click(await screen.findByRole('checkbox', { name: 'Keep Tier 2' }));
      mockReadAssignedTier.mockResolvedValueOnce(3);
      save();
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('This customer is assigned Tier 3.')));
      expect(saveCalls()).toHaveLength(0);
      expect(screen.getByRole('checkbox', { name: 'Keep Tier 2' })).not.toBeChecked();
    });

    it('abandons a save whose tier changed while the assigned tier was being read (Luna, #1605)', async () => {
      renderDraftAtTier(1);
      await waitFor(() => expect(screen.getByRole('spinbutton', { name: 'Price per unit' })).toBeEnabled());
      await makeAnEdit();
      let answer: (tier: number) => void = () => {};
      mockReadAssignedTier.mockImplementationOnce(() => new Promise<number>((resolve) => { answer = resolve; }));
      save();
      await waitFor(() => expect(mockReadAssignedTier).toHaveBeenCalled());
      fireEvent.change(screen.getByDisplayValue('Tier 1'), { target: { value: '2' } });
      answer(1);
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'The price tier or customer changed while saving. Save again.'));
      expect(saveCalls()).toHaveLength(0);
    });

    it('a tick does not survive leaving the quote and coming back (Luna, #1605)', async () => {
      const fixture = makeQuoteFixture('draft', 7);
      const quoteA = { ...fixture.quote, tier: 2 };
      const quoteB = { ...quoteA, id: 'quote-b', quote_number: 'Q-b', header_notes: 'Quote B header' };
      const reads = [quoteA, quoteA, quoteB, quoteB, quoteA]; // each load reads the quote twice
      let quoteReads = 0;
      mockFrom.mockImplementation((table: string) => buildChain({
        data: table === 'quotes' ? reads[Math.min(quoteReads++, reads.length - 1)]
          : table === 'quote_sections' ? [fixture.section]
            : table === 'quote_items' ? [{ ...fixture.item, price_per_unit: 9 }]
              : table === 'products' ? [{ ...fixture.product, tier2_price: 9 }]
                : [],
        error: null,
      }));
      render(
        <MemoryRouter initialEntries={[`/quotes/${quoteA.id}/edit`]}>
          <Link to={`/quotes/${quoteB.id}/edit`}>To B</Link>
          <Link to={`/quotes/${quoteA.id}/edit`}>To A</Link>
          <Routes><Route path="/quotes/:id/edit" element={<QuoteBuilder />} /></Routes>
        </MemoryRouter>,
      );
      fireEvent.click(await screen.findByRole('checkbox', { name: 'Keep Tier 2' }));
      expect(screen.getByRole('checkbox', { name: 'Keep Tier 2' })).toBeChecked();
      fireEvent.click(screen.getByRole('link', { name: 'To B' }));
      await screen.findByDisplayValue('Quote B header');
      fireEvent.click(screen.getByRole('link', { name: 'To A' }));
      await waitFor(() => expect(screen.queryByDisplayValue('Quote B header')).not.toBeInTheDocument());
      expect(await screen.findByRole('checkbox', { name: 'Keep Tier 2' })).not.toBeChecked();
    });

    it('refuses Save when the assigned tier cannot be read', async () => {
      renderDraftAtTier(1);
      await waitFor(() => expect(screen.getByRole('spinbutton', { name: 'Price per unit' })).toBeEnabled());
      await makeAnEdit();
      mockReadAssignedTier.mockRejectedValueOnce(new Error('network'));
      save();
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', "The customer's price tier could not be checked. Try again in a moment."));
      expect(saveCalls()).toHaveLength(0);
    });
  });

  // Item 10b (Mason 2026-10-27): a booked price on a sent booking changes straight away, with no
  // re-send. A higher price needs the rep's "grower agreed" tick; a lower one does not
  // (20261029120000 records each change).
  describe('changing a booked price on a sent booking', () => {
    async function openRevisedAndSetPrice(price: string) {
      const fixture = makeQuoteFixture('sent', 7);
      const quote = { ...fixture.quote, status: 'revised', created_at: new Date().toISOString() };
      mockFrom.mockImplementation((table: string) => buildChain({
        data: table === 'quotes' ? quote
          : table === 'quote_sections' ? [fixture.section]
            : table === 'quote_items' ? [fixture.item]
              : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
                : table === 'products' ? [fixture.product]
                  : [],
        error: null,
      }));
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
        ? { data: { quote_id: quote.id, row_version: 8, item_ids: {} }, error: null }
        : { data: null, error: null }));
      renderQuoteBuilder(quote.id);
      const priceInput = await screen.findByRole('spinbutton', { name: 'Price per unit' });
      await waitFor(() => expect(priceInput).toBeEnabled());
      fireEvent.change(priceInput, { target: { value: price } });
      fireEvent.blur(priceInput);
    }
    const savedLine = () => {
      const call = mockRpc.mock.calls.find(([name]) => name === 'save_quote');
      return (call?.[1] as { p_sections: Array<{ items: Array<Record<string, unknown>> }> }).p_sections[0].items[0];
    };

    it('a higher price needs the "grower agreed" tick before it saves', async () => {
      await openRevisedAndSetPrice('12');
      const tick = await screen.findByRole('checkbox', { name: 'Grower agreed to $12.00 (was $10.00)' });
      fireEvent.click(screen.getByText('Save changes'));
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('Grower agreed')));
      expect(mockRpc.mock.calls.filter(([name]) => name === 'save_quote')).toHaveLength(0);

      fireEvent.click(tick);
      fireEvent.click(screen.getByText('Save changes'));
      await waitFor(() => expect(savedLine()).toMatchObject({ price_override: 12, grower_confirmed: true }));
    });

    it('a lower price saves with no tick', async () => {
      await openRevisedAndSetPrice('9');
      expect(screen.queryByRole('checkbox', { name: /Grower agreed/ })).not.toBeInTheDocument();
      fireEvent.click(screen.getByText('Save changes'));
      await waitFor(() => expect(savedLine()).toMatchObject({ price_override: 9 }));
      expect(savedLine()).not.toHaveProperty('grower_confirmed');
    });
  });

  it('saves an edited revised quote as revised, then converts it with the new token', async () => {
    const fixture = makeQuoteFixture('sent', 7);
    const quote = { ...fixture.quote, status: 'revised', created_at: new Date().toISOString() };
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes' ? quote
        : table === 'quote_sections' ? [fixture.section]
          : table === 'quote_items' ? [fixture.item]
            : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
              : table === 'products' ? [fixture.product]
                : [],
      error: null,
    }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
      ? { data: { quote_id: quote.id, row_version: 8, item_ids: { } }, error: null }
      : name === 'convert_quote_to_order'
        ? { data: { status: 'converted', order_id: 'order-3', order_number: 'O-3', warnings: [] }, error: null }
        : { data: null, error: null }));

    renderQuoteBuilder(quote.id);
    const units = await screen.findByRole('spinbutton', { name: 'Quantity' });
    await waitFor(() => expect(units).toBeEnabled());
    fireEvent.change(units, { target: { value: '3' } });
    const opener = screen.getByRole('button', { name: 'Draw from booking' });
    fireEvent.click(opener);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Whole booking' }));
    const dialog = await screen.findByRole('dialog', { name: /Draw the whole booking/ });
    const convertButton = within(dialog).getByRole('button', { name: 'Create order' });
    await waitFor(() => expect(convertButton).toBeEnabled());
    fireEvent.click(convertButton);

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/orders/order-3'));
    const saves = mockRpc.mock.calls.filter(([name]) => name === 'save_quote');
    expect(saves).toHaveLength(1);
    expect((saves[0][1] as { p_quote_payload: { status: string } }).p_quote_payload.status).toBe('revised');
    expect(mockRpc).toHaveBeenCalledWith(
      'convert_quote_to_order',
      expect.objectContaining({ p_quote_id: quote.id, p_expected_row_version: 8 }),
    );
  });

  it('resumes an accepted quote through convert without saving it', async () => {
    const fixture = makeQuoteFixture('accepted', 7);
    const quote = { ...fixture.quote, created_at: new Date().toISOString() };
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes' ? quote
        : table === 'quote_sections' ? [fixture.section]
          : table === 'quote_items' ? [fixture.item]
            : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
              : table === 'products' ? [fixture.product]
                : [],
      error: null,
    }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'convert_quote_to_order'
      ? { data: { status: 'already_converted', order_id: 'order-4', warnings: [] }, error: null }
      : { data: null, error: null }));

    renderQuoteBuilder(quote.id);
    const opener = await screen.findByRole('button', { name: 'Draw from booking' });
    await waitFor(() => expect(opener).toBeEnabled());
    fireEvent.click(opener);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Whole booking' }));
    const dialog = await screen.findByRole('dialog', { name: /Draw the whole booking/ });
    const convertButton = within(dialog).getByRole('button', { name: 'Create order' });
    await waitFor(() => expect(convertButton).toBeEnabled());
    fireEvent.click(convertButton);

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/orders/order-4'));
    expect(mockToast).toHaveBeenCalledWith('info', expect.stringContaining('whole booking was already drawn'));
    expect(mockRpc).not.toHaveBeenCalledWith('save_quote', expect.anything());
    expect(mockTrackBusinessEvent).not.toHaveBeenCalled();
    expect(mockSendOrderConfirmedEmail).not.toHaveBeenCalled();
  });

  it('Book as Order marks the draft sent, then converts it without an accepted save', async () => {
    const { quote, product, section, item } = makeQuoteFixture('draft', 7);
    let quoteReads = 0;
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? (++quoteReads <= 3 ? quote : { ...quote, status: 'sent', row_version: 9 })
        : table === 'quote_sections' ? [section]
          : table === 'quote_items' ? [item]
            : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
              : table === 'products' ? [product]
                : [],
      error: null,
    }));
    mockRpc.mockImplementation((name: string, args?: unknown) => Promise.resolve(
      name === 'save_quote'
        ? { data: { quote_id: quote.id, row_version: 8, item_ids: lineIds(args, item.id) }, error: null }
        : name === 'create_quote_version'
          ? { data: { version_number: 1, status: 'created', row_version: 9 }, error: null }
          : name === 'convert_quote_to_order'
            ? { data: { status: 'converted', order_id: 'order-5', order_number: 'O-5', warnings: [] }, error: null }
            : { data: null, error: null },
    ));

    renderQuoteBuilder(quote.id);
    await waitFor(() => {
      if (!screen.queryByRole('menu')) fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
      const bookAsOrderOpener = screen.getByRole('menuitem', { name: 'Book and draw all' });
      expect(bookAsOrderOpener).not.toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(bookAsOrderOpener);
      expect(screen.getByRole('alertdialog', { name: 'Book and draw all?' })).toBeInTheDocument();
    });
    fireEvent.click(within(screen.getByRole('alertdialog', { name: 'Book and draw all?' })).getByRole('button', { name: 'Book and draw all' }));

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/orders/order-5'));
    const saveStatuses = mockRpc.mock.calls
      .filter(([name]) => name === 'save_quote')
      .map(([, args]) => (args as { p_quote_payload: { status: string } }).p_quote_payload.status);
    expect(saveStatuses).toEqual(['draft']);
    expect(mockRpc).toHaveBeenCalledWith(
      'convert_quote_to_order',
      expect.objectContaining({ p_quote_id: quote.id, p_expected_row_version: 9 }),
    );
  });

  it('keeps a saved line at its quoted cost through an edit, and shows today\'s cost beside it', async () => {
    const fixture = makeQuoteFixture('draft', 7);
    // The product costs 8.00 today; the line was quoted at 6.00.
    const product = { ...fixture.product, current_cost: 8 };
    const item = { ...fixture.item, product };
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes' ? fixture.quote
        : table === 'quote_sections' ? [fixture.section]
          : table === 'quote_items' ? [item]
            : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
              : table === 'products' ? [product]
                : [],
      error: null,
    }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
      ? { data: { quote_id: fixture.quote.id, row_version: 8, item_ids: {} }, error: null }
      : { data: null, error: null }));

    renderQuoteBuilder(fixture.quote.id);
    expect(await screen.findByText('today $8.00 · up')).toBeInTheDocument();
    const units = await screen.findByRole('spinbutton', { name: 'Quantity' });
    await waitFor(() => expect(units).toBeEnabled());
    fireEvent.change(units, { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: /Save draft/ }));

    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
    const saveArgs = mockRpc.mock.calls.find(([name]) => name === 'save_quote')?.[1] as {
      p_sections: Array<{ items: Array<{ id: string | null; current_cost: number; profit: number; total_units_needed: number }> }>;
    };
    const savedLine = saveArgs.p_sections[0].items[0];
    expect(savedLine.id).toBe('item-1');
    expect(savedLine.total_units_needed).toBe(3);
    expect(savedLine.current_cost).toBe(6);
    expect(savedLine.profit).toBe(12);
  });

  it('prices a replacement row at today\'s cost, not the cost recorded for the row it replaced', async () => {
    const fixture = makeQuoteFixture('draft', 7);
    // The product costs 8.00 today; row item-1 was quoted at 6.00.
    const product = { ...fixture.product, current_cost: 8 };
    const item = { ...fixture.item, product };
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes' ? fixture.quote
        : table === 'quote_sections' ? [fixture.section]
          : table === 'quote_items' ? [item]
            : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
              : table === 'products' ? [product]
                : [],
      error: null,
    }));
    // The save stores this line as a new row (as after switching its product away and back),
    // which the server stamps at today's cost.
    let saves = 0;
    mockRpc.mockImplementation((name: string, args?: unknown) => {
      if (name !== 'save_quote') return Promise.resolve({ data: null, error: null });
      const line = (args as { p_sections: Array<{ items: Array<{ client_key: string }> }> }).p_sections[0].items[0];
      saves += 1;
      return Promise.resolve({ data: { quote_id: fixture.quote.id, row_version: 7 + saves, item_ids: { [line.client_key]: 'item-9' } }, error: null });
    });
    type SaveArgs = { p_sections: Array<{ items: Array<{ id: string | null; current_cost: number }> }> };
    const saveCalls = () => mockRpc.mock.calls.filter(([name]) => name === 'save_quote').map(([, a]) => (a as SaveArgs).p_sections[0].items[0]);

    renderQuoteBuilder(fixture.quote.id);
    const units = await screen.findByRole('spinbutton', { name: 'Quantity' });
    await waitFor(() => expect(units).toBeEnabled());
    fireEvent.change(units, { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: /Save draft/ }));
    await waitFor(() => expect(saveCalls()).toHaveLength(1));
    // The save succeeded, so the quote is clean again until the next change below.
    await waitFor(() => expect(screen.getByRole('button', { name: /Save draft/ })).toHaveAttribute('title', 'No changes to save'));

    fireEvent.change(units, { target: { value: '4' } });
    fireEvent.click(screen.getByRole('button', { name: /Save draft/ }));
    await waitFor(() => expect(saveCalls()).toHaveLength(2));
    expect(saveCalls()[1]).toMatchObject({ id: 'item-9', current_cost: 8 });
  });

  it('locks the quote and the Cancel button while Convert checks for a recent order', async () => {
    const fixture = makeQuoteFixture('draft', 7);
    const quote = { ...fixture.quote, status: 'sent', created_at: new Date().toISOString() };
    mockFrom.mockImplementation((table: string) => (table === 'orders'
      // The recent-order lookup never answers, so the test sees the page mid-lookup.
      ? buildPendingChain()
      : buildChain({
        data: table === 'quotes' ? quote
          : table === 'quote_sections' ? [fixture.section]
            : table === 'quote_items' ? [fixture.item]
              : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
                : table === 'products' ? [fixture.product]
                  : [],
        error: null,
      })));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
      ? { data: { quote_id: quote.id, row_version: 8, item_ids: {} }, error: null }
      : { data: null, error: null }));

    renderQuoteBuilder(quote.id);
    const opener = await screen.findByRole('button', { name: 'Draw from booking' });
    await waitFor(() => expect(opener).toBeEnabled());
    fireEvent.click(opener);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Whole booking' }));
    const dialog = await screen.findByRole('dialog', { name: /Draw the whole booking/ });
    const convertButton = within(dialog).getByRole('button', { name: 'Create order' });
    await waitFor(() => expect(convertButton).toBeEnabled());
    fireEvent.click(convertButton);

    // Convert works from the quote as it was clicked, so it cannot be edited or cancelled now.
    await waitFor(() => expect(screen.getByDisplayValue(quote.header_notes)).toBeDisabled());
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(mockRpc).not.toHaveBeenCalledWith('convert_quote_to_order', expect.anything());
  });

  it('locks the quote while it converts to an order, then opens the order', async () => {
    const fixture = makeQuoteFixture('draft', 7);
    const quote = { ...fixture.quote, status: 'sent', created_at: new Date().toISOString() };
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes' ? quote
        : table === 'quote_sections' ? [fixture.section]
          : table === 'quote_items' ? [fixture.item]
            : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
              : table === 'products' ? [fixture.product]
                : [],
      error: null,
    }));
    let releaseConvert!: () => void;
    mockRpc.mockImplementation((name: string) => {
      if (name === 'save_quote') {
        return Promise.resolve({ data: { quote_id: quote.id, row_version: 8, item_ids: {} }, error: null });
      }
      if (name === 'convert_quote_to_order') {
        return new Promise((resolve) => {
          releaseConvert = () => resolve({ data: { status: 'converted', order_id: 'order-2', order_number: 'O-2', warnings: [] }, error: null });
        });
      }
      return Promise.resolve({ data: null, error: null });
    });

    renderQuoteBuilder(quote.id);
    const opener = await screen.findByRole('button', { name: 'Draw from booking' });
    await waitFor(() => expect(opener).toBeEnabled());
    fireEvent.click(opener);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Whole booking' }));
    const dialog = await screen.findByRole('dialog', { name: /Draw the whole booking/ });
    const convertButton = within(dialog).getByRole('button', { name: 'Create order' });
    await waitFor(() => expect(convertButton).toBeEnabled());
    fireEvent.click(convertButton);
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('convert_quote_to_order', expect.anything()));

    // An edit made now would not be in the order, and the page leaves for it afterwards.
    expect(screen.getByDisplayValue(quote.header_notes)).toBeDisabled();
    expect(screen.getByRole('switch', { name: /^Planned program/ })).toBeDisabled();
    releaseConvert();

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/orders/order-2'));
  });

  it('stops Book as Order when mark-presented cannot confirm the frozen quote token', async () => {
    const { quote, product, section, item } = makeQuoteFixture('draft', 7);
    let quoteReads = 0;
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'quotes'
        ? (++quoteReads <= 3 ? quote : { row_version: 10 })
        : table === 'quote_sections'
          ? [section]
          : table === 'quote_items'
            ? [item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [product]
                : [],
      error: null,
    }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(
      name === 'save_quote'
        ? { data: { quote_id: quote.id, row_version: 8 }, error: null }
        : name === 'create_quote_version'
          ? { data: { version_number: 1, status: 'created', row_version: 9 }, error: null }
          : { data: null, error: null },
    ));

    renderQuoteBuilder(quote.id);
    await waitFor(() => {
      if (!screen.queryByRole('menu')) fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
      const bookAsOrderOpener = screen.getByRole('menuitem', { name: 'Book and draw all' });
      expect(bookAsOrderOpener).not.toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(bookAsOrderOpener);
      expect(screen.getByRole('alertdialog', { name: 'Book and draw all?' })).toBeInTheDocument();
    });
    const initialBookDialog = screen.getByRole('alertdialog', { name: 'Book and draw all?' });
    fireEvent.click(within(initialBookDialog).getByRole('button', { name: 'Book and draw all' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('save-protection version could not be confirmed'),
    ));
    expect(mockToast).not.toHaveBeenCalledWith('error', expect.stringContaining('quote was frozen'));
    fireEvent.click(screen.getByRole('button', { name: /Keep editing/i }));
    const retryBookDialog = await screen.findByRole('alertdialog', { name: 'Book and draw all?' });
    expect(within(retryBookDialog).getByText('Mark this quote as sent (booked) and draw the whole booking into one order now?')).toBeInTheDocument();
    fireEvent.click(within(retryBookDialog).getByRole('button', { name: 'Book and draw all' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error',
      expect.stringContaining('Reload the quote, then try Book and draw all again'),
    ));
    expect(mockToast).not.toHaveBeenCalledWith('error', expect.stringContaining('quote was frozen'));
    expect(mockRpc).not.toHaveBeenCalledWith('convert_quote_to_order', expect.anything());
    expect(mockToast).not.toHaveBeenCalledWith('success', expect.stringContaining('marked as presented'));
  });

  // ── Route changes must never save the quote the operator left ─────────────
  //
  // App.tsx routes both `quotes/new` and `quotes/:id` to one <QuoteBuilder />
  // with no `key`, so moving between two saved quotes re-runs the id effect on
  // the SAME mounted component: quoteId, the form contents and the save target
  // all survive the navigation. These tests drive a real data router the same
  // way, with deliberately delayed loads, and mount the real page.

  /**
   * Suspends forever when the route names `on`. Rendered AFTER <QuoteBuilder/>
   * inside a Suspense boundary, so QuoteBuilder's render for the new id has
   * already run by the time this unwinds and React throws the attempt away.
   */
  const foreverPending = new Promise(() => {});
  function SuspendForever({ on }: { on: string }) {
    const { id } = useParams();
    if (id === on) throw foreverPending;
    return null;
  }

  function openableGate() {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    return { opened, open };
  }

  /**
   * A Supabase-like chain that decides its result LAZILY, when the query is
   * finally awaited. Every `.eq()` has landed by then, so the resolver can see
   * which quote is being requested and hold that quote's load open.
   */
  function buildLazyChain(
    resolveResult: (filters: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>,
  ): Record<string, unknown> {
    const filters: Record<string, unknown> = {};
    const self: Record<string, unknown> = {};
    const passthrough = (..._args: unknown[]) => self;
    const methods = ['select', 'insert', 'update', 'upsert', 'delete', 'neq',
      'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'is', 'in', 'contains',
      'containedBy', 'range', 'filter', 'not', 'or', 'and', 'match',
      'order', 'limit', 'offset', 'single', 'maybeSingle', 'csv',
      'rollback', 'returns', 'textSearch', 'overlaps', 'abortSignal'];
    for (const m of methods) self[m] = passthrough;
    self.eq = (column: unknown, value: unknown) => {
      filters[String(column)] = value;
      return self;
    };
    // Recorded so the resolver can tell a load's OPENING header read (the only
    // one that joins the customer) from the confirm-version read that follows
    // it. That is what lets one quote be loaded twice with different content.
    self.select = (columns: unknown) => {
      filters.__select = columns;
      return self;
    };
    let started: Promise<{ data: unknown; error: unknown }> | null = null;
    const run = () => {
      if (!started) started = resolveResult(filters);
      return started;
    };
    self.then = (...args: Parameters<Promise<unknown>['then']>) => run().then(...args);
    self.catch = (...args: Parameters<Promise<unknown>['catch']>) => run().catch(...args);
    self.finally = (...args: Parameters<Promise<unknown>['finally']>) => run().finally(...args);
    return self;
  }

  function makeSwitchFixture(id: string, quoteNumber: string) {
    const base = makeQuoteFixture('draft');
    const quote = { ...base.quote, id, quote_number: quoteNumber };
    const section = { ...base.section, id: `section-${id}`, quote_id: id };
    const item = { ...base.item, id: `item-${id}`, quote_id: id, section_id: section.id };
    return { quote, section, item, product: base.product };
  }

  /**
   * Per-load control for ONE quote id: entry `n` applies to the n-th load of
   * that quote. `wait` holds that load open; `quoteNumber` gives it distinct
   * content so the test can tell which of two loads of the SAME quote installed.
   */
  type QuoteLoadPlan = Record<string, { wait?: Promise<void>; quoteNumber?: string }[]>;

  function renderQuoteSwitch(
    fixtures: ReturnType<typeof makeSwitchFixture>[],
    gates: Record<string, Promise<void>>,
    options: {
      failSectionsFor?: string;
      loadPlan?: QuoteLoadPlan;
      belowCostApproval?: boolean;
      suspendOn?: string;
      startOnNewQuote?: boolean;
    } = {},
  ) {
    const byId = new Map(fixtures.map((f) => [f.quote.id, f]));
    const loadCounts = new Map<string, number>();
    mockFrom.mockImplementation((table: string) => buildLazyChain(async (filters) => {
      const requestedId = String(filters.quote_id ?? filters.id ?? '');
      const fixture = byId.get(requestedId);
      // A load opens with the header read that joins the customer; the later
      // read of the same table is the confirm-version read within that load.
      const opensALoad = table === 'quotes'
        && String(filters.__select ?? '').includes('customer:customers');
      let step: { wait?: Promise<void>; quoteNumber?: string } | undefined;
      if (opensALoad) {
        const nth = loadCounts.get(requestedId) ?? 0;
        loadCounts.set(requestedId, nth + 1);
        step = options.loadPlan?.[requestedId]?.[nth];
      }
      if (step?.wait) await step.wait;
      const gate = gates[requestedId];
      if (fixture && gate) await gate;
      switch (table) {
        case 'quotes':
          if (!fixture) return { data: null, error: null };
          return {
            data: step?.quoteNumber
              ? { ...fixture.quote, quote_number: step.quoteNumber }
              : fixture.quote,
            error: null,
          };
        case 'quote_sections':
          return options.failSectionsFor === requestedId
            ? { data: null, error: { message: 'sections unavailable' } }
            : { data: fixture ? [fixture.section] : [], error: null };
        case 'quote_items':
          return { data: fixture ? [fixture.item] : [], error: null };
        case 'customers':
          return {
            data: [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }],
            error: null,
          };
        case 'products':
          return { data: [fixtures[0].product], error: null };
        default:
          return { data: [], error: null };
      }
    }));
    // A render React BEGINS and then throws away. `suspendOn` names the quote id
    // whose render suspends and never resolves: QuoteBuilder is rendered first
    // with the new id, then the sibling below suspends, so React discards the
    // whole attempt and the PREVIOUS quote stays committed on screen. Production
    // discards renders for its own reasons — an interrupted transition, an error
    // retry — and this is the deterministic way to reproduce one. The scaffold
    // creates the interruption; it never touches the ref under test.
    const routeElement = options.suspendOn
      ? (
        <Suspense fallback={<div>route suspended</div>}>
          <QuoteBuilder />
          <SuspendForever on={options.suspendOn} />
        </Suspense>
      )
      : <QuoteBuilder />;
    const router = createMemoryRouter(
      // `quotes/:id` is App.tsx's real pattern for a saved quote. Using it here
      // means both ids resolve to the SAME route, so React Router reuses the
      // element instead of remounting it — which is precisely the condition
      // these tests exist to cover.
      [
        ...(options.startOnNewQuote ? [{ path: '/quotes/new', element: routeElement }] : []),
        { path: '/quotes/:id', element: routeElement },
      ],
      { initialEntries: [options.startOnNewQuote ? '/quotes/new' : `/quotes/${fixtures[0].quote.id}`] },
    );
    // Mounted OUTSIDE the router, mirroring App.tsx's RootLayout: the provider
    // sits above the route, so navigating between quotes neither unmounts the
    // approval dialog nor abandons the retry waiting on it.
    render(options.belowCostApproval
      ? <BelowCostApprovalProvider><RouterProvider router={router} /></BelowCostApprovalProvider>
      : <RouterProvider router={router} />);
    return router;
  }

  async function goToQuote(router: ReturnType<typeof createMemoryRouter>, id: string) {
    await act(async () => { await router.navigate(`/quotes/${id}`); });
  }

  async function flushPendingWork() {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }

  it('KI-193 review: A succeeding cannot retire B email retry after a lost reply', async () => {
    const a = makeSwitchFixture('quote-a', 'Q-A');
    const b = makeSwitchFixture('quote-b', 'Q-B');
    a.quote.status = b.quote.status = 'sent';
    mockRpc.mockImplementation((name: string) => Promise.resolve({
      data: name === 'get_quote_versions' ? [] : name === 'create_quote_version' ? { version_number: 1 } : null,
      error: null,
    }));
    let finishA!: (value: { deduplicated: boolean }) => void;
    mockSendEmail.mockImplementationOnce(() => new Promise(resolve => { finishA = resolve; }))
      .mockRejectedValueOnce(new Error('Reply lost'))
      .mockResolvedValue({ deduplicated: true });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:quote');
    const router = renderQuoteSwitch([a, b], {});
    async function emailShownQuote() {
      fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
      const preview = await screen.findByRole('dialog', { name: 'Preview and send' });
      const email = within(preview).getByRole('button', { name: 'Email to grower' });
      await waitFor(() => expect(email).toBeEnabled());
      fireEvent.click(email);
    }
    await emailShownQuote();
    await waitFor(() => expect(mockSendEmail).toHaveBeenCalledTimes(1));
    await goToQuote(router, b.quote.id);
    await screen.findAllByText('Q-B');
    await emailShownQuote();
    await waitFor(() => expect(mockSendEmail).toHaveBeenCalledTimes(2));
    const bKey = mockSendEmail.mock.calls[1][0].idempotency_key;
    expect(bKey).not.toBe(mockSendEmail.mock.calls[0][0].idempotency_key);
    await act(async () => { finishA({ deduplicated: false }); });
    const preview = await screen.findByRole('dialog', { name: 'Preview and send' });
    const retry = within(preview).getByRole('button', { name: 'Email to grower' });
    await waitFor(() => expect(retry).toBeEnabled());
    fireEvent.click(retry);
    await waitFor(() => expect(mockSendEmail).toHaveBeenCalledTimes(3));
    expect(mockSendEmail.mock.calls[2][0].idempotency_key).toBe(bKey);
  });

  it('a draft whose history fails to load never shows the history of the quote opened before it (Sol MED, #4115)', async () => {
    const a = makeSwitchFixture('quote-a', 'Q-A');
    const b = makeSwitchFixture('quote-b', 'Q-B');
    a.quote.status = 'sent';
    const router = renderQuoteSwitch([a, b], {});
    await screen.findAllByText('Q-A');
    const served = mockFrom.getMockImplementation()!;
    let historyFails = false;
    mockFrom.mockImplementation((table: string) => (table !== 'quote_versions' ? served(table) : buildChain(historyFails
      ? { data: null, error: { message: 'history unavailable' } }
      : { data: [{ id: 'v1', version_number: 1, sent_at: '2026-12-01T00:00:00Z', sent_method: 'emailed', snapshot_data: { sections: [] } }], error: null })));
    await goToQuote(router, b.quote.id);
    await screen.findAllByText('Q-B');
    await goToQuote(router, a.quote.id);
    await screen.findAllByText('Q-A');
    expect(await screen.findByRole('tab', { name: /history/i })).toBeInTheDocument();
    historyFails = true;
    await goToQuote(router, b.quote.id);
    await screen.findAllByText('Q-B');
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning', 'Quote loaded, but version history could not be refreshed.'));
    await waitFor(() => expect(screen.queryByRole('tab', { name: /history/i })).not.toBeInTheDocument());
  });

  it('KI-193 review: a late email freeze cannot mark the newly opened draft sent', async () => {
    const a = makeSwitchFixture('quote-a', 'Q-A');
    const b = makeSwitchFixture('quote-b', 'Q-B');
    a.quote.status = 'sent';
    let finish!: (value: unknown) => void;
    mockRpc.mockImplementation((name: string) => name === 'quote_is_rollover_draft'
      ? Promise.resolve({ data: true, error: null })
      : name === 'create_quote_version' ? new Promise(resolve => { finish = resolve; })
      : Promise.resolve({ data: null, error: null }));
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:quote');
    const router = renderQuoteSwitch([a, b], {});
    fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
    const preview = await screen.findByRole('dialog', { name: 'Preview and send' });
    fireEvent.click(within(preview).getByRole('button', { name: 'Email to grower' }));
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    await goToQuote(router, b.quote.id);
    await screen.findAllByText('Q-B');
    await act(async () => { finish({ data: { version_number: 1, row_version: 8 }, error: null }); });
    fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
    const nextPreview = await screen.findByRole('dialog', { name: 'Preview and send' });
    expect(within(nextPreview).getByRole('button', { name: 'Mark as presented' })).toBeEnabled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('KI-193 review: concurrent rollovers retain each quote lock when returning to A', async () => {
    const a = makeSwitchFixture('quote-a', 'Q-A');
    const b = makeSwitchFixture('quote-b', 'Q-B');
    mockRpc.mockImplementation((name: string) => name === 'rollover_quote_to_season'
      ? new Promise(() => {}) : Promise.resolve({ data: null, error: null }));
    const router = renderQuoteSwitch([a, b], {});
    async function openRollover() {
      fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Roll over to next season' }));
      return screen.findByRole('button', { name: 'Roll over' });
    }
    fireEvent.click(await openRollover());
    await goToQuote(router, b.quote.id);
    await screen.findAllByText('Q-B');
    // The open dialog travels with the mounted page.
    fireEvent.click(await screen.findByRole('button', { name: 'Roll over' }));
    await waitFor(() => expect(mockRpc.mock.calls.filter(([name]) => name === 'rollover_quote_to_season')).toHaveLength(2));
    await goToQuote(router, a.quote.id);
    await screen.findAllByText('Q-A');
    expect(screen.getByRole('button', { name: 'Roll over' })).toBeDisabled();
    expect(screen.getByRole('spinbutton', { name: 'Target season' })).toBeDisabled();
  });

  it('ignores a late new-quote number after a saved quote opens', async () => {
    const quoteB = makeSwitchFixture('quote-b', 'Q-BBB-2');
    let resolveNumber!: (result: { data: string; error: null }) => void;
    const number = new Promise<{ data: string; error: null }>((resolve) => { resolveNumber = resolve; });
    mockRpc.mockImplementation((name: string) => name === 'generate_quote_number'
      ? number : Promise.resolve({ data: null, error: null }));
    const router = renderQuoteSwitch([quoteB], {}, { startOnNewQuote: true });
    await waitFor(() => expect(mockRpc.mock.calls.some(([name]) => name === 'generate_quote_number')).toBe(true));

    await goToQuote(router, 'quote-b');
    expect(await screen.findAllByText('Q-BBB-2')).not.toHaveLength(0);

    await act(async () => resolveNumber({ data: 'Q-2026-9999', error: null }));
    await flushPendingWork();
    expect(screen.queryByText('Q-2026-9999')).not.toBeInTheDocument();
    expect(screen.getAllByText('Q-BBB-2')).not.toHaveLength(0);
  });

  it('stops presenting quote A once the route points at a quote B that has not loaded', async () => {
    const quoteA = makeSwitchFixture('quote-a', 'Q-AAA-1');
    const quoteB = makeSwitchFixture('quote-b', 'Q-BBB-2');
    const gateB = openableGate();
    const router = renderQuoteSwitch([quoteA, quoteB], { 'quote-b': gateB.opened });

    expect(await screen.findAllByText('Q-AAA-1')).not.toHaveLength(0);
    await screen.findByRole('button', { name: /Save draft/ });

    await goToQuote(router, 'quote-b');

    // The URL says quote B. Quote A's form must not still be sitting there
    // looking current, and its Save button must not still be live: the save
    // target is quoteId, which is still A until B installs.
    await waitFor(() => expect(screen.queryAllByText('Q-AAA-1')).toHaveLength(0));
    expect(screen.queryAllByText('Q-BBB-2')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /Save draft/ })).not.toBeInTheDocument();
    expect(mockRpc).not.toHaveBeenCalledWith('save_quote', expect.anything());

    gateB.open();
    expect(await screen.findAllByText('Q-BBB-2')).not.toHaveLength(0);
  });

  it('drops quote B late response after the operator has already moved on to quote C', async () => {
    const quoteA = makeSwitchFixture('quote-a', 'Q-AAA-1');
    const quoteB = makeSwitchFixture('quote-b', 'Q-BBB-2');
    const quoteC = makeSwitchFixture('quote-c', 'Q-CCC-3');
    const gateB = openableGate();
    const router = renderQuoteSwitch([quoteA, quoteB, quoteC], { 'quote-b': gateB.opened });

    expect(await screen.findAllByText('Q-AAA-1')).not.toHaveLength(0);

    // A -> B (slow) -> C (fast). C wins the race and installs first.
    await goToQuote(router, 'quote-b');
    await goToQuote(router, 'quote-c');
    expect(await screen.findAllByText('Q-CCC-3')).not.toHaveLength(0);

    // B's reply finally arrives. It describes a quote the page left two
    // navigations ago, so it must install nothing.
    gateB.open();
    await flushPendingWork();

    expect(screen.getAllByText('Q-CCC-3')).not.toHaveLength(0);
    expect(screen.queryAllByText('Q-BBB-2')).toHaveLength(0);
  });

  // The next two tests exist to keep each HALF of the load guard load-bearing.
  // Every test above navigates between DIFFERENT quotes, where the route binding
  // alone is enough — so on those alone the call-order half could be deleted
  // with the suite still green, and vice versa. These two separate the halves.

  it('keeps the newer load of the SAME quote when the older one lands last', async () => {
    // A -> B -> A on ONE quote. Both loads are for quote A and the route ends on
    // quote A, so the route binding cannot tell them apart: only CALL ORDER can.
    const quoteA = makeSwitchFixture('quote-a', 'Q-AAA-STALE');
    const quoteB = makeSwitchFixture('quote-b', 'Q-BBB-2');
    const firstOpenOfA = openableGate();
    const router = renderQuoteSwitch([quoteA, quoteB], {}, {
      loadPlan: {
        'quote-a': [
          { wait: firstOpenOfA.opened, quoteNumber: 'Q-AAA-STALE' },
          { quoteNumber: 'Q-AAA-FRESH' },
        ],
      },
    });

    await goToQuote(router, 'quote-b');
    expect(await screen.findAllByText('Q-BBB-2')).not.toHaveLength(0);

    await goToQuote(router, 'quote-a');
    expect(await screen.findAllByText('Q-AAA-FRESH')).not.toHaveLength(0);

    // The very first open of quote A now replies, last. It is the same record
    // the URL names, but it is an OLDER read of it, so it must install nothing.
    firstOpenOfA.open();
    await flushPendingWork();

    expect(screen.getAllByText('Q-AAA-FRESH')).not.toHaveLength(0);
    expect(screen.queryAllByText('Q-AAA-STALE')).toHaveLength(0);
  });

  it('refuses a reload started from a stale closure even though it holds the newest load serial', async () => {
    // reloadAfterStaleSave calls fetchQuote with the quoteId captured in its
    // closure. Fired after the operator has moved on, that call MINTS THE
    // NEWEST serial for the quote they left - so call order cannot catch it and
    // would actively certify the stale snapshot. Only the route binding can.
    const quoteA = makeSwitchFixture('quote-a', 'Q-AAA-1');
    const quoteB = makeSwitchFixture('quote-b', 'Q-BBB-2');
    mockRpc.mockImplementation((name: string) => Promise.resolve(
      name === 'save_quote'
        ? { data: null, error: { message: 'QUOTE_STALE_WRITE' } }
        : { data: null, error: null },
    ));
    const router = renderQuoteSwitch([quoteA, quoteB], {}, {
      failSectionsFor: 'quote-b',
      loadPlan: { 'quote-a': [{}, { quoteNumber: 'Q-AAA-RELOADED' }] },
    });

    expect(await screen.findAllByText('Q-AAA-1')).not.toHaveLength(0);

    // Save quote A and lose the version race, which opens the reload dialog.
    await makeAnEdit();
    fireEvent.click(await screen.findByRole('button', { name: /Save draft/ }));
    await screen.findByRole('button', { name: /Reload Quote/i });

    // Move to quote B; its load fails. Quote A's form - and this still-open dialog -
    // no longer come back under quote B's address: the page says quote B could not be
    // loaded (To-Do 10.5), so the stale reload cannot even be fired.
    await goToQuote(router, 'quote-b');
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error',
      expect.stringContaining('Could not load the complete quote'),
    ));
    expect(await screen.findByText('This quote could not be loaded')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Reload Quote/i })).not.toBeInTheDocument();
    await flushPendingWork();
    expect(screen.queryAllByText('Q-AAA-RELOADED')).toHaveLength(0);
    // The reload never completed, so the key that may represent a committed
    // save must NOT have been rotated.
    expect(mockResetIdempotencyKey).not.toHaveBeenCalled();
  });

  // Raised by the exact-SHA gpt-5.6-sol review of `a9793c311`, as a P2. The save
  // guard reads the load serial, and the serial is a SHARED resource: a doomed load
  // that takes a number on its way to rejecting itself supersedes whatever is
  // legitimately in flight for the quote on screen. Refusing at the door is the
  // only place that cannot burn one.
  it('refuses a doomed reload at the door, without reading the database or taking a load serial', async () => {
    const quoteA = makeSwitchFixture('quote-a', 'Q-AAA-1');
    const quoteB = makeSwitchFixture('quote-b', 'Q-BBB-2');
    mockRpc.mockImplementation((name: string) => Promise.resolve(
      name === 'save_quote'
        ? { data: null, error: { message: 'QUOTE_STALE_WRITE' } }
        : { data: null, error: null },
    ));
    const router = renderQuoteSwitch([quoteA, quoteB], {}, {
      failSectionsFor: 'quote-b',
      loadPlan: { 'quote-a': [{}, { quoteNumber: 'Q-AAA-RELOADED' }] },
    });

    expect(await screen.findAllByText('Q-AAA-1')).not.toHaveLength(0);
    await makeAnEdit();
    fireEvent.click(await screen.findByRole('button', { name: /Save draft/ }));
    await screen.findByRole('button', { name: /Reload Quote/i });

    // Move to quote B. The reload dialog's closure still names quote A, so firing
    // it now is a load for a quote the operator has left.
    await goToQuote(router, 'quote-b');
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error',
      expect.stringContaining('Could not load the complete quote'),
    ));

    // The failed switch shows quote B's failed state, so the reload dialog that
    // names quote A is gone: the doomed reload has no button to start it.
    expect(await screen.findByText('This quote could not be loaded')).toBeInTheDocument();
    const readsAfterFailedSwitch = mockFrom.mock.calls.filter((c) => c[0] === 'quotes').length;
    expect(screen.queryByRole('button', { name: /Reload Quote/i })).not.toBeInTheDocument();
    await flushPendingWork();

    // No read of quote A is issued afterwards, so no serial is consumed.
    expect(mockFrom.mock.calls.filter((c) => c[0] === 'quotes').length)
      .toBe(readsAfterFailedSwitch);
    expect(screen.queryAllByText('Q-AAA-RELOADED')).toHaveLength(0);
  });

  it('a failed switch shows quote B could not be loaded, with no Save, Close or Revert over quote A', async () => {
    const quoteA = makeSwitchFixture('quote-a', 'Q-AAA-1');
    const quoteB = makeSwitchFixture('quote-b', 'Q-BBB-2');
    const router = renderQuoteSwitch([quoteA, quoteB], {}, { failSectionsFor: 'quote-b' });

    expect(await screen.findAllByText('Q-AAA-1')).not.toHaveLength(0);

    // Quote A's form used to stay under quote B's URL, where Save was refused but
    // Close / Revert (which send the URL's quote B) were still offered from quote A's
    // status. The page now says quote B could not be loaded instead.
    await goToQuote(router, 'quote-b');
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error',
      expect.stringContaining('Could not load the complete quote'),
    ));

    expect(await screen.findByText('This quote could not be loaded')).toBeInTheDocument();
    expect(screen.queryAllByText('Q-AAA-1')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /Save draft/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Close|Revert/ })).not.toBeInTheDocument();
    expect(mockRpc).not.toHaveBeenCalledWith('save_quote', expect.anything());
    expect(mockRpc).not.toHaveBeenCalledWith('revert_quote_status', expect.anything());
  });

  // ── ...and neither may a save's REPLY ──────────────────────────────────────
  //
  // The refusal above runs before the request is sent, so it cannot cover state
  // written after the reply lands. `save_quote` installs the authoritative
  // row-version token, the commission baseline and (for a create) `quoteId`, and
  // its callers then clear dirty, toast and navigate. A route change during the
  // round trip puts all of that on the wrong quote.

  function withRowVersion(fixture: ReturnType<typeof makeSwitchFixture>, rowVersion: number) {
    return { ...fixture, quote: { ...fixture.quote, row_version: rowVersion } };
  }

  /**
   * The empty-reply branch sits ABOVE `editingSessionChanged()`, so it needed its own
   * session check — raised as a P2 by the exact-SHA gpt-5.6-sol review of `451727ee9`.
   *
   * An ambiguous `{}` reply for quote A that lands after the operator has moved to
   * quote B must still retain A's key, but it must not SAY anything: an unqualified
   * "the save came back without an ID" toast over quote B reads as a failure of the
   * quote on screen, which is the same route-reply leak the guard below exists to
   * stop. Silence plus retention is the correct pair here.
   */
  it('stays silent about quote A empty reply once the operator has moved to quote B', async () => {
    const quoteA = withRowVersion(makeSwitchFixture('quote-a', 'Q-AAA-1'), 3);
    const quoteB = withRowVersion(makeSwitchFixture('quote-b', 'Q-BBB-2'), 11);
    const saveReply = openableGate();
    let saveCalls = 0;
    mockRpc.mockImplementation(async (name: string) => {
      if (name !== 'save_quote') return { data: null, error: null };
      saveCalls += 1;
      if (saveCalls === 1) {
        await saveReply.opened;
        // The ambiguous reply: no error, and no receipt in it.
        return { data: {}, error: null };
      }
      return { data: { quote_id: 'quote-b', row_version: 12 }, error: null };
    });
    const router = renderQuoteSwitch([quoteA, quoteB], {});

    expect(await screen.findAllByText('Q-AAA-1')).not.toHaveLength(0);
    await makeAnEdit();
    fireEvent.click(await screen.findByRole('button', { name: /Save draft/ }));
    await waitFor(() => expect(saveCalls).toBe(1));

    await goToQuote(router, 'quote-b');
    expect(await screen.findAllByText('Q-BBB-2')).not.toHaveLength(0);

    saveReply.open();
    await flushPendingWork();

    expect(
      mockToast.mock.calls.map((c) => String(c[1])).join(' | '),
      "quote A's ambiguous reply must not report a failure over quote B",
    ).not.toMatch(/came back without an ID/);

    // Retention is the other half of the pair: A's key must survive, unretired.
    expect(mockResetIdempotencyKey).not.toHaveBeenCalledWith('quote-a');
  });

  it('drops a late save_quote reply for quote A rather than installing its token on quote B', async () => {
    const quoteA = withRowVersion(makeSwitchFixture('quote-a', 'Q-AAA-1'), 3);
    const quoteB = withRowVersion(makeSwitchFixture('quote-b', 'Q-BBB-2'), 11);
    const saveReply = openableGate();
    let saveCalls = 0;
    mockRpc.mockImplementation(async (name: string) => {
      if (name !== 'save_quote') return { data: null, error: null };
      saveCalls += 1;
      if (saveCalls === 1) {
        await saveReply.opened;
        // Quote A's own authoritative token, one past the 3 it loaded with.
        return { data: { quote_id: 'quote-a', row_version: 4 }, error: null };
      }
      return { data: { quote_id: 'quote-b', row_version: 12 }, error: null };
    });
    const router = renderQuoteSwitch([quoteA, quoteB], {});

    expect(await screen.findAllByText('Q-AAA-1')).not.toHaveLength(0);
    await makeAnEdit();
    fireEvent.click(await screen.findByRole('button', { name: /Save draft/ }));
    await waitFor(() => expect(saveCalls).toBe(1));

    // Leave for quote B while quote A's save is still in flight.
    await goToQuote(router, 'quote-b');
    expect(await screen.findAllByText('Q-BBB-2')).not.toHaveLength(0);

    saveReply.open();
    await flushPendingWork();

    // Quote A's success is not quote B's.
    expect(mockToast).not.toHaveBeenCalledWith('success', 'Quote saved as draft');

    // The decisive check. Quote B's own token must still be the one it saves
    // against — proving quote A's reply neither replaced it nor cleared it.
    await makeAnEdit();
    fireEvent.click(await screen.findByRole('button', { name: /Save draft/ }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
      p_quote_id: 'quote-b',
      p_quote_payload: expect.objectContaining({ row_version_expected: 11 }),
      // Generation 0 for quote B's OWN scope, not 1 for a shared one. #618 wrote
      // this as `test-idem-key-1` because a page-wide key had to ROTATE off quote
      // A's committed save before B could safely use it. #603 scopes the key per
      // quote, so B never held A's key to begin with and there is nothing for A's
      // save to rotate away from B. The hazard #618 was guarding against is gone
      // rather than merely re-checked — but the assertion still binds it, because
      // a regression to a page-wide key would hand B `test-idem-key--1` here.
      p_idempotency_key: 'test-idem-key-quote-b-0',
    })));
  });

  it('keeps quote A failed save off quote B, and says which quote failed', async () => {
    const quoteA = withRowVersion(makeSwitchFixture('quote-a', 'Q-AAA-1'), 3);
    const quoteB = withRowVersion(makeSwitchFixture('quote-b', 'Q-BBB-2'), 11);
    const saveReply = openableGate();
    mockRpc.mockImplementation(async (name: string) => {
      if (name !== 'save_quote') return { data: null, error: null };
      await saveReply.opened;
      return { data: null, error: { message: 'QUOTE_STALE_WRITE' } };
    });
    const router = renderQuoteSwitch([quoteA, quoteB], {});

    expect(await screen.findAllByText('Q-AAA-1')).not.toHaveLength(0);
    await makeAnEdit();
    fireEvent.click(await screen.findByRole('button', { name: /Save draft/ }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));

    await goToQuote(router, 'quote-b');
    expect(await screen.findAllByText('Q-BBB-2')).not.toHaveLength(0);

    saveReply.open();
    await flushPendingWork();

    // Quote A's stale-write recovery dialog must not appear over quote B, whose
    // own record is untouched and has nothing to recover.
    expect(screen.queryByText('Reload Quote')).not.toBeInTheDocument();
    // But the failure is not swallowed either: the operator left believing quote
    // A saved, and it did not. The toast names it, because the page they are
    // looking at is a different quote.
    expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('Q-AAA-1'));
    // ...and it must not claim a rollback it cannot know about. A reply lost in
    // transit after PostgreSQL committed arrives through this same error branch,
    // which is exactly why the retry key is retained. Raised as a P2 on this branch.
    const [, failureMessage] = mockToast.mock.calls.find(
      (call) => call[0] === 'error' && String(call[1]).includes('Q-AAA-1'),
    )!;
    expect(failureMessage).not.toMatch(/were not stored|was not saved|no changes were/i);
    expect(failureMessage).toMatch(/could not be confirmed/i);
  });

  // Raised by the exact-SHA gpt-5.6-sol review of this branch, as CRX-1/High.
  // A route-only binding is not enough, because a route id is not unique over
  // time: leave quote A for B and come back, and the id matches again. The reply
  // would then be accepted into a DIFFERENT editing session of the same quote and
  // report edits saved that were never sent. The load serial separates the two
  // sessions, because returning to quote A re-runs its load.
  it('drops a late save_quote reply for quote A after the operator left and came BACK to quote A', async () => {
    const quoteA = withRowVersion(makeSwitchFixture('quote-a', 'Q-AAA-1'), 3);
    const quoteB = withRowVersion(makeSwitchFixture('quote-b', 'Q-BBB-2'), 11);
    const saveReply = openableGate();
    let saveCalls = 0;
    mockRpc.mockImplementation(async (name: string) => {
      if (name !== 'save_quote') return { data: null, error: null };
      saveCalls += 1;
      if (saveCalls === 1) {
        await saveReply.opened;
        // Quote A's own authoritative token, one past the 3 its FIRST load held.
        return { data: { quote_id: 'quote-a', row_version: 4 }, error: null };
      }
      return { data: { quote_id: 'quote-a', row_version: 4 }, error: null };
    });
    const router = renderQuoteSwitch([quoteA, quoteB], {}, {
      // The second load of quote A carries distinct content, so the test can tell
      // which of the two editing sessions of the SAME quote is on screen.
      loadPlan: { 'quote-a': [{}, { quoteNumber: 'Q-AAA-REOPENED' }] },
    });

    expect(await screen.findAllByText('Q-AAA-1')).not.toHaveLength(0);
    await makeAnEdit();
    fireEvent.click(await screen.findByRole('button', { name: /Save draft/ }));
    await waitFor(() => expect(saveCalls).toBe(1));

    // Leave quote A with its save still in flight, then come straight back to it.
    await goToQuote(router, 'quote-b');
    expect(await screen.findAllByText('Q-BBB-2')).not.toHaveLength(0);
    await goToQuote(router, 'quote-a');
    expect(await screen.findAllByText('Q-AAA-REOPENED')).not.toHaveLength(0);

    saveReply.open();
    await flushPendingWork();

    // The reply belongs to the session the operator abandoned, so it may not
    // report success over the freshly loaded one — that dirty-clear would mark
    // edits made after the return as saved when they were never sent.
    expect(mockToast).not.toHaveBeenCalledWith('success', 'Quote saved as draft');

    // The decisive check. The reopened session loaded at version 3, so version 3
    // is what it must still save against — proving the abandoned save's token
    // was neither installed over it nor cleared.
    await makeAnEdit();
    fireEvent.click(await screen.findByRole('button', { name: /Save draft/ }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
      p_quote_id: 'quote-a',
      p_quote_payload: expect.objectContaining({ row_version_expected: 3 }),
    })));
  });

  // Raised by the exact-SHA gpt-5.6-sol review of `e403d00a3`, as a P2 — the
  // shadow of this branch's own guard. `routeQuoteIdRef` was written DURING
  // RENDER, so a render React began and then discarded moved it even though the
  // previous quote was still the committed screen. The save guard reads that ref,
  // so it would drop a VALID reply after the database had committed: the save
  // succeeds, the data is right, and only the confirmation is suppressed — the
  // operator saves again and lands in stale-write recovery on a money document.
  it('accepts quote A save reply when a render for quote B was discarded before commit', async () => {
    const quoteA = withRowVersion(makeSwitchFixture('quote-a', 'Q-AAA-1'), 3);
    const quoteB = withRowVersion(makeSwitchFixture('quote-b', 'Q-BBB-2'), 11);
    const saveReply = openableGate();
    mockRpc.mockImplementation(async (name: string) => {
      if (name !== 'save_quote') return { data: null, error: null };
      await saveReply.opened;
      return { data: { quote_id: 'quote-a', row_version: 4 }, error: null };
    });
    const router = renderQuoteSwitch([quoteA, quoteB], {}, { suspendOn: 'quote-b' });

    expect(await screen.findAllByText('Q-AAA-1')).not.toHaveLength(0);
    await makeAnEdit();
    fireEvent.click(await screen.findByRole('button', { name: /Save draft/ }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));

    // Begin a navigation to quote B whose render never completes. Quote A is
    // still what the operator is looking at, and its load never got superseded:
    // passive effects do not run for a discarded render, so the load serial has
    // not moved either. Only a render-time route write could have moved.
    await goToQuote(router, 'quote-b');
    expect(screen.getAllByText('Q-AAA-1')).not.toHaveLength(0);

    saveReply.open();
    await flushPendingWork();

    // The decisive check. This save belongs to the quote still on screen, so its
    // reply must be installed and confirmed, not discarded.
    expect(mockToast).toHaveBeenCalledWith('success', 'Quote saved as draft');
    // ...and the authoritative token it carried must be what the next save uses.
    await makeAnEdit('Second edit');
    fireEvent.click(await screen.findByRole('button', { name: /Save draft/ }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
      p_quote_id: 'quote-a',
      p_quote_payload: expect.objectContaining({ row_version_expected: 4 }),
    })));
  });

  // Raised by the exact-SHA gpt-5.6-sol review of `d6b12058b`, as a P2. A payload
  // conflict is not merely "unconfirmed": the server has bound this key to a
  // DIFFERENT payload and can never accept the current one under it again. The
  // in-route branch recovers through the reload dialog, which rotates the key —
  // but that dialog cannot be shown for a quote the operator has left, so the
  // moved-session return used to strand the key poisoned for the life of the
  // component. The key is scoped by operation and user, not by record, so every
  // later save of ANY quote repeated the same conflict.
  it('retires a payload-conflicted key on the reopen, not on the conflict, and not on another quote', async () => {
    const quoteA = withRowVersion(makeSwitchFixture('quote-a', 'Q-AAA-1'), 3);
    const quoteB = withRowVersion(makeSwitchFixture('quote-b', 'Q-BBB-2'), 11);
    const quoteC = withRowVersion(makeSwitchFixture('quote-c', 'Q-CCC-3'), 7);
    const saveReply = openableGate();
    mockRpc.mockImplementation(async (name: string) => {
      if (name !== 'save_quote') return { data: null, error: null };
      await saveReply.opened;
      return { data: null, error: { message: 'IDEMPOTENCY_PAYLOAD_CONFLICT' } };
    });
    const router = renderQuoteSwitch([quoteA, quoteB, quoteC], {}, {
      loadPlan: { 'quote-a': [{}, { quoteNumber: 'Q-AAA-REOPENED' }] },
    });

    expect(await screen.findAllByText('Q-AAA-1')).not.toHaveLength(0);
    await makeAnEdit();
    fireEvent.click(await screen.findByRole('button', { name: /Save draft/ }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));

    // Leave quote A, then let its conflict reply land.
    await goToQuote(router, 'quote-b');
    expect(await screen.findAllByText('Q-BBB-2')).not.toHaveLength(0);
    saveReply.open();
    await flushPendingWork();

    // Quote A's recovery dialog still may not open over quote B.
    expect(screen.queryByRole('button', { name: /Reload Quote/i })).not.toBeInTheDocument();
    // And the key is a RECEIPT as well as a retry token — it may stand for a save
    // that committed and lost its reply — so the conflict alone must not retire
    // it. #603 shipped that shortcut and reverted it the same day.
    expect(mockResetIdempotencyKey).not.toHaveBeenCalled();

    // A complete authoritative load of a DIFFERENT quote must not count either:
    // it resolves nothing about what happened to quote A. This step exists because
    // without it the scoping half of the check is unprovable — the conflict lands
    // after quote B has already finished loading, so quote B alone can never
    // exercise it.
    await goToQuote(router, 'quote-c');
    expect(await screen.findAllByText('Q-CCC-3')).not.toHaveLength(0);
    expect(mockResetIdempotencyKey).not.toHaveBeenCalled();

    // Reopening quote A IS the authoritative reload the receipt was waiting for.
    await goToQuote(router, 'quote-a');
    expect(await screen.findAllByText('Q-AAA-REOPENED')).not.toHaveLength(0);
    expect(mockResetIdempotencyKey).toHaveBeenCalled();

    // The decisive check: the next save carries a FRESH key, so it is no longer
    // rejected by a key the server bound to an earlier payload.
    await makeAnEdit();
    fireEvent.click(await screen.findByRole('button', { name: /Save draft/ }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
      p_quote_id: 'quote-a',
      // Generation 1 within quote A's OWN scope: the reopen retired A's key, and
      // only A's. Scoped by #603, so the spelling carries the quote id.
      p_idempotency_key: 'test-idem-key-quote-a-1',
    })));
  });

  // ── ...and neither may an approval given while looking at another quote ────
  //
  // Raised by the exact-SHA gpt-5.6-sol review of `d6b12058b`, as a High. The
  // below-cost dialog is GLOBAL and mounted above the route, so the send it is
  // holding survives a navigation — and it names the product, never the quote.
  // The operator can therefore be shown "approve this below-cost price" while
  // looking at quote B and, by approving, write quote A.
  const BELOW_COST_ERROR = {
    message: 'BELOW_COST_REASON_REQUIRED: {"operation":"save_quote","product_name":"Roundup PowerMAX"}',
  };

  async function approveBelowCost() {
    const reasonBox = await screen.findByLabelText(/Approval reason/i);
    // The dialog clears its reason in an effect when it opens. Under React 19
    // that effect can still be queued when the box first appears, and a reason
    // typed before it runs is wiped — Approve stays disabled and the click sends
    // nothing (CI, PR #930). The dialog moves focus inside itself only after that
    // effect has run (Modal focuses from a frame its own open effect schedules, and
    // nothing in the dialog uses autoFocus), so type once it has. The enabled check
    // turns any wipe this misses into a plain failure rather than a short count.
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement));
    fireEvent.change(reasonBox, { target: { value: 'matched a competitor quote' } });
    const approve = screen.getByRole('button', { name: /Approve and Retry/i });
    expect(approve).toBeEnabled();
    fireEvent.click(approve);
    await flushPendingWork();
  }

  // The positive control for the test below. Without it, a broken dialog harness
  // — no retry ever sent — would satisfy the refusal assertions perfectly.
  it('sends the below-cost retry when the operator is still on the quote being approved', async () => {
    const quoteA = withRowVersion(makeSwitchFixture('quote-a', 'Q-AAA-1'), 3);
    const quoteB = withRowVersion(makeSwitchFixture('quote-b', 'Q-BBB-2'), 11);
    const saveArgs: unknown[] = [];
    mockRpc.mockImplementation(async (name: string, args: unknown) => {
      if (name !== 'save_quote') return { data: null, error: null };
      saveArgs.push(args);
      return saveArgs.length === 1
        ? { data: null, error: BELOW_COST_ERROR }
        : { data: { quote_id: 'quote-a', row_version: 4 }, error: null };
    });
    renderQuoteSwitch([quoteA, quoteB], {}, { belowCostApproval: true });

    expect(await screen.findAllByText('Q-AAA-1')).not.toHaveLength(0);
    await makeAnEdit();
    fireEvent.click(await screen.findByRole('button', { name: /Save draft/ }));

    await approveBelowCost();

    expect(saveArgs).toHaveLength(2);
    expect(saveArgs[1]).toEqual(expect.objectContaining({ p_quote_id: 'quote-a' }));
    expect(mockToast).toHaveBeenCalledWith('success', 'Quote saved as draft');
  });

  it('refuses the below-cost retry for quote A once the operator has moved to quote B', async () => {
    const quoteA = withRowVersion(makeSwitchFixture('quote-a', 'Q-AAA-1'), 3);
    const quoteB = withRowVersion(makeSwitchFixture('quote-b', 'Q-BBB-2'), 11);
    let saveCalls = 0;
    mockRpc.mockImplementation(async (name: string) => {
      if (name !== 'save_quote') return { data: null, error: null };
      saveCalls += 1;
      return saveCalls === 1
        ? { data: null, error: BELOW_COST_ERROR }
        : { data: { quote_id: 'quote-a', row_version: 4 }, error: null };
    });
    const router = renderQuoteSwitch([quoteA, quoteB], {}, { belowCostApproval: true });

    expect(await screen.findAllByText('Q-AAA-1')).not.toHaveLength(0);
    await makeAnEdit();
    fireEvent.click(await screen.findByRole('button', { name: /Save draft/ }));
    // Quote A's save is now parked on the dialog rather than on the network.
    await screen.findByLabelText(/Approval reason/i);

    await goToQuote(router, 'quote-b');
    expect(await screen.findAllByText('Q-BBB-2')).not.toHaveLength(0);
    // The dialog is still up, over quote B, and nothing on it says quote A —
    // which is exactly why the approval it collects cannot be trusted to mean
    // quote A. It names a product and a shortfall, and no record at all.
    expect(screen.getByRole('button', { name: /Approve and Retry/i })).toBeInTheDocument();
    expect(screen.queryAllByText(/Q-AAA-1/)).toHaveLength(0);

    await approveBelowCost();

    // The decisive check. The retry is never sent, so quote A is not written
    // from consent the operator gave while looking at a different quote.
    expect(saveCalls).toBe(1);
    expect(mockToast).not.toHaveBeenCalledWith('success', 'Quote saved as draft');
    // Not silent, either: they approved something, so they are told it did not
    // apply and to which quote. Nothing was written on this path — the first
    // attempt was rejected by PostgreSQL — so unlike the lost-reply message this
    // one is entitled to say the quote was not saved.
    expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('Q-AAA-1'));
    const [, refusalMessage] = mockToast.mock.calls.find(
      (call) => call[0] === 'error' && String(call[1]).includes('Q-AAA-1'),
    )!;
    expect(refusalMessage).toMatch(/was not saved/i);
  });
  describe('header and actions (Quotes UI redesign)', () => {
    function renderAtStatus(status: string, isPlanned = true, orders: unknown[] = []) {
      const quote = { id: `quote-${status}`, quote_number: 'Q-HDR-1', customer_id: 'customer-1', customer: QUOTE_FIXTURE_CUSTOMER, created_by: 'user-1', tier: 1, valid_days: 30, header_notes: '', footer_notes: '', status, is_planned: isPlanned, commission_split: { splits: [] }, row_version: 1, created_at: RECENT_QUOTE_CREATED_AT };
      mockFrom.mockImplementation((table: string) => buildChain({
        data: table === 'quotes' ? quote : table === 'customers' ? [QUOTE_FIXTURE_CUSTOMER] : table === 'orders' ? orders : [],
        error: null,
      }));
      renderQuoteBuilder(quote.id);
    }

    async function loaded() {
      await screen.findByRole('heading', { level: 1, name: 'Q-HDR-1' });
      await waitFor(() => expect(dirtyStates[dirtyStates.length - 1]).toBe(false));
    }

    const header = () => screen.getByTestId('quote-header');
    const menuItemNames = () => screen.queryAllByRole('menuitem')
      .filter((el) => el.getAttribute('aria-disabled') !== 'true')
      .map((el) => el.querySelector('[slot="label"]')?.textContent ?? el.textContent ?? '');

    function stubPhone() {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query === '(max-width: 767px)', media: query, onchange: null,
        addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
      }));
    }

    /**
     * Every action a user can run from the header (and, on a phone, the bottom bar): enabled buttons
     * plus enabled items of both menus. On a phone the preview icon and the green Preview & send are
     * one action, so names are de-duplicated there.
     */
    function availableActions(phone = false): string[] {
      const regions = [header(), screen.queryByTestId('quote-bottom-bar')].filter((el): el is HTMLElement => !!el);
      const names: string[] = [];
      for (const region of regions) {
        for (const button of within(region).getAllByRole('button')) {
          // Skips the menu triggers (their items are read below), help tips and the Quotes breadcrumb.
          const name = button.getAttribute('aria-label') ?? button.textContent?.trim() ?? '';
          if ((button as HTMLButtonElement).disabled || ['More actions', 'Draw from booking', 'More info', 'Quotes'].includes(name)) continue;
          names.push(name === 'Preview and send' ? 'Preview & send' : name);
        }
      }
      fireEvent.click(within(header()).getByRole('button', { name: 'More actions' }));
      names.push(...menuItemNames());
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
      const createOrder = regions.map((r) => within(r).queryByRole('button', { name: 'Draw from booking' })).find(Boolean);
      if (createOrder) {
        fireEvent.click(createOrder);
        names.push(...menuItemNames());
        fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
      }
      return (phone ? [...new Set(names)] : names).sort();
    }

    /** Today's show and enable conditions (QuoteBuilder before the redesign), one action name each. */
    function todaysActions(status: string, role: string, planned: boolean): string[] {
      const open = status === 'sent' || status === 'revised';
      const names = ['Download PDF', 'Customer view (hide costs)', 'Save as template', 'Roll over to next season'];
      if (status === 'draft') names.push('Save draft');
      if (status === 'revised') names.push('Save changes'); // a revised quote saves as revised
      if (status === 'draft' || open) names.push('Preview & send');
      if (status === 'draft') names.push('Book and draw all');
      if (open || status === 'accepted') names.push('Whole booking');
      if (open) names.push('Choose amounts…', "Close short (grower won't take the rest)", 'Decline quote');
      if (open && planned) names.push('Close as applied (we applied the product)');
      if (status === 'sent') names.push('Revise quote');
      if (status === 'draft' || open) names.push('Cancel quote');
      if (role === 'admin' && ['accepted', 'declined', 'expired', 'cancelled'].includes(status)) {
        names.push(status === 'accepted' ? 'Un-accept' : 'Reopen');
      }
      return names.sort();
    }

    it('draft: Preview & send is the green button', async () => {
      renderAtStatus('draft');
      await loaded();
      const preview = within(header()).getByRole('button', { name: 'Preview & send' });
      expect(preview.className).toContain('bg-crx-green');
      expect(within(header()).getByRole('button', { name: 'Save draft' }).className).not.toContain('bg-crx-green');
      expect(within(header()).queryByRole('button', { name: 'Draw from booking' })).not.toBeInTheDocument();
    });

    it('sent: Draw from booking is green, Revise quote is visible, Decline and Cancel are in More', async () => {
      renderAtStatus('sent');
      await loaded();
      expect(within(header()).getByRole('button', { name: 'Draw from booking' }).className).toContain('bg-crx-green');
      expect(within(header()).getByRole('button', { name: 'Revise quote' })).toBeInTheDocument();
      expect(within(header()).getByRole('button', { name: 'Preview & send' }).className).not.toContain('bg-crx-green');
      expect(within(header()).queryByRole('button', { name: /Decline|Cancel quote/ })).not.toBeInTheDocument();
      fireEvent.click(within(header()).getByRole('button', { name: 'More actions' }));
      const items = within(screen.getByRole('menu')).getAllByRole('menuitem').map((el) => el.textContent);
      expect(items.slice(-2)).toEqual(['Decline quote', 'Cancel quote']);
      expect(screen.getByRole('menuitem', { name: 'Cancel quote' }).className).toContain('text-red-700');
    });

    it('admin sees Reopen in More on a declined quote; a sales rep does not', async () => {
      renderAtStatus('declined');
      await loaded();
      fireEvent.click(within(header()).getByRole('button', { name: 'More actions' }));
      expect(screen.getByRole('menuitem', { name: 'Reopen' })).toBeInTheDocument();
      cleanup();

      authState.role = 'sales_rep';
      renderAtStatus('declined');
      await loaded();
      fireEvent.click(within(header()).getByRole('button', { name: 'More actions' }));
      expect(screen.queryByRole('menuitem', { name: 'Reopen' })).not.toBeInTheDocument();
    });

    it('shows the plain status label and Unsaved changes from the dirty flag', async () => {
      renderAtStatus('closed_short');
      await loaded();
      expect(within(header()).getByText('Closed short')).toBeInTheDocument();
      expect(within(header()).queryByText('Unsaved changes')).not.toBeInTheDocument();
      cleanup();

      renderAtStatus('draft');
      await loaded();
      fireEvent.change(screen.getByPlaceholderText(/top of the quote|header notes/i), { target: { value: 'Changed' } });
      expect(await within(header()).findByText('Unsaved changes')).toBeInTheDocument();
    });

    it('phone: top bar with back, number, preview and More; Save draft and the green action stay at the bottom', async () => {
      stubPhone();
      try {
        renderAtStatus('sent', true, [{ id: 'order-hdr-1', order_number: 'O-HDR-1' }]);
        await loaded();
        // The quote's orders stay reachable on a phone.
        expect(within(await screen.findByLabelText('Transaction thread')).getByText(/O-HDR-1/)).toBeInTheDocument();
        const top = header();
        expect(within(top).getByRole('link', { name: 'Back to quotes' })).toHaveAttribute('href', '/quotes');
        expect(within(top).getByRole('button', { name: 'Preview and send' })).toBeInTheDocument();
        const bar = screen.getByTestId('quote-bottom-bar');
        expect(within(bar).getByRole('button', { name: 'Draw from booking' }).className).toContain('bg-crx-green');
        // Sent quotes cannot be saved as a draft (the button was always disabled), so the bar holds only the green action.
        expect(within(bar).queryByRole('button', { name: 'Save draft' })).not.toBeInTheDocument();
        // The visible secondaries join the menu on a phone.
        fireEvent.click(within(top).getByRole('button', { name: 'More actions' }));
        expect(screen.getByRole('menuitem', { name: 'Revise quote' })).toBeInTheDocument();
        expect(screen.getByRole('menuitem', { name: 'Download PDF' })).toBeInTheDocument();
        cleanup();

        renderAtStatus('draft');
        await loaded();
        const draftBar = screen.getByTestId('quote-bottom-bar');
        expect(within(draftBar).getByRole('button', { name: 'Save draft' })).toBeInTheDocument();
        expect(within(draftBar).getByRole('button', { name: 'Preview & send' }).className).toContain('bg-crx-green');
      } finally {
        vi.unstubAllGlobals();
      }
    });

    // Review Focus 3: no status gains an action it does not have today, and none loses one.
    it.each(['draft', 'sent', 'revised', 'accepted', 'declined', 'expired', 'cancelled', 'closed_by_application', 'closed_short'])(
      '%s: the header offers exactly today’s actions to an admin and a sales rep',
      async (status) => {
        try {
          for (const phone of [false, true]) {
            if (phone) stubPhone();
            for (const role of ['admin', 'sales_rep']) {
              for (const planned of [true, false]) {
                authState.role = role;
                dirtyStates.length = 0;
                renderAtStatus(status, planned);
                await loaded();
                // Save is still offered, but only once there is something to save: on a just-loaded
                // quote it is shown disabled, so it is checked on its own and the first edit enables it.
                const saveLabel = status === 'draft' ? 'Save draft' : status === 'revised' ? 'Save changes' : null;
                expect(availableActions(phone), `${status} / ${role} / planned=${planned} / phone=${phone}`)
                  .toEqual(todaysActions(status, role, planned).filter((name) => name !== saveLabel));
                if (saveLabel) {
                  const saves = () => screen.getAllByRole('button', { name: saveLabel });
                  for (const save of saves()) {
                    expect(save).toBeDisabled();
                    expect(save).toHaveAttribute('title', 'No changes to save');
                  }
                  await makeAnEdit();
                  await waitFor(() => { for (const save of saves()) expect(save).toBeEnabled(); });
                }
                cleanup();
              }
            }
          }
        } finally {
          vi.unstubAllGlobals();
        }
      },
    );
  });

  describe('notices, summary strip and details (Quotes UI redesign)', () => {
    function serve(status: 'draft' | 'sent', settlement: Record<string, unknown> | null = null, quoteOverrides: Record<string, unknown> = {}) {
      const fixture = makeQuoteFixture(status, 7);
      const quote = { ...fixture.quote, ...quoteOverrides };
      mockFrom.mockImplementation((table: string) => buildChain({
        data: table === 'quotes' ? quote
          : table === 'quote_sections' ? [fixture.section]
            : table === 'quote_items' ? [fixture.item]
              : table === 'customers' ? [QUOTE_FIXTURE_CUSTOMER]
                : table === 'products' ? [fixture.product]
                  : [],
        error: null,
      }));
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'get_booking_settlement'
        ? { data: settlement, error: null }
        : { data: null, error: null }));
      renderQuoteBuilder(quote.id);
      return quote;
    }
    const summary = () => screen.getByRole('region', { name: 'Summary' });
    // Each figure is a label with its value right after it.
    const figure = (label: string) => within(summary()).queryByText(label)?.nextElementSibling?.textContent ?? null;

    it('summary shows total, cost, profit and margin for admin', async () => {
      serve('draft');
      // The fixture line: 2 gal at $10.00 (cost $6.00), so $20.00, cost $12.00, profit $8.00, 40.0%.
      await waitFor(() => expect(figure('Quote total')).toBe('$20.00'));
      expect(figure('Total cost')).toBe('$12.00');
      expect(figure('Profit · margin')).toBe('$8.00 · 40.0%');
    });

    it('summary hides cost, profit and margin for a sales rep and in Customer view', async () => {
      authState.role = 'sales_rep';
      serve('draft');
      await waitFor(() => expect(figure('Quote total')).toBe('$20.00'));
      expect(within(summary()).queryByText('Total cost')).not.toBeInTheDocument();
      expect(within(summary()).queryByText('Profit · margin')).not.toBeInTheDocument();
      expect(summary().textContent).not.toMatch(/\$12\.00|\$8\.00|40\.0%/);
      cleanup();

      authState.role = 'admin';
      serve('draft');
      await waitFor(() => expect(figure('Total cost')).toBe('$12.00'));
      fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
      expect(screen.getByLabelText('Confidence')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('menuitem', { name: /Customer view/ }));
      expect(figure('Quote total')).toBe('$20.00');
      expect(screen.queryByLabelText('Confidence')).not.toBeInTheDocument();
      expect(within(summary()).queryByText('Total cost')).not.toBeInTheDocument();
      expect(within(summary()).queryByText('Profit · margin')).not.toBeInTheDocument();
      expect(summary().textContent).not.toMatch(/\$12\.00|\$8\.00|40\.0%/);
    });

    it('booking figures show only when the settlement shows today', async () => {
      const settlement = { found: true, booked_cents: 10000, drawn_cents: 2500, remaining_cents: 7500, prepay_remaining_cents: 0, prepay_earmarked_cents: 0, prepay_applied_cents: 0, lines: [] };
      serve('sent', settlement);
      await waitFor(() => expect(figure('Booked')).toBe('$100.00'));
      expect(figure('Drawn')).toBe('$25.00');
      expect(figure('Left to draw')).toBe('$75.00');
      expect(within(summary()).getByRole('progressbar', { name: 'Drawn of booked' })).toHaveAttribute('aria-valuenow', '25');
      // Valid list markup: every child of a dl item is a dt or dd.
      for (const item of Array.from(summary().querySelectorAll('dl > div'))) {
        expect(Array.from(item.children).map((el) => el.tagName)).toEqual(['DT', 'DD']);
      }
      cleanup();

      // Not found: no booking figures, as the settlement card is hidden today.
      serve('sent', { found: false });
      await waitFor(() => expect(figure('Quote total')).toBe('$20.00'));
      expect(within(summary()).queryByText('Booked')).not.toBeInTheDocument();
      cleanup();

      // A draft cannot be drawn from, so the settlement never shows.
      serve('draft', settlement);
      await waitFor(() => expect(figure('Quote total')).toBe('$20.00'));
      expect(within(summary()).queryByText('Booked')).not.toBeInTheDocument();
      expect(within(summary()).queryByRole('progressbar')).not.toBeInTheDocument();
    });

    it('tier mismatch appears in the tier helper line with Switch to Tier N and Keep Tier M', async () => {
      serve('draft', null, { tier: 2 });
      const field = await screen.findByTestId('tier-field');
      expect(await within(field).findByText('This customer is assigned Tier 1; this quote uses Tier 2.')).toBeInTheDocument();
      const keep = within(field).getByRole('checkbox', { name: 'Keep Tier 2' });
      fireEvent.click(keep);
      expect(keep).toBeChecked();
      fireEvent.click(within(field).getByRole('button', { name: 'Switch to Tier 1' }));
      await waitFor(() => expect(within(field).queryByText(/this quote uses Tier/)).not.toBeInTheDocument());
      expect(within(field).getByRole('button', { name: /Pricing tier/ })).toHaveTextContent('Tier 1');
    });

    it('Planned program switch keeps its disabled rules', async () => {
      serve('draft');
      const draftSwitch = await screen.findByRole('switch', { name: /^Planned program/ });
      await waitFor(() => expect(draftSwitch).toBeEnabled());
      // Moved off the header: only the Planned chip shows there.
      expect(within(screen.getByTestId('quote-header')).queryByRole('switch')).not.toBeInTheDocument();
      fireEvent.click(draftSwitch);
      expect(draftSwitch).toBeChecked();
      expect(within(screen.getByTestId('quote-header')).getByText('Planned')).toBeInTheDocument();
      cleanup();

      // A sent quote cannot be edited until it is revised (!canEdit && isEditing).
      serve('sent');
      const sentSwitch = await screen.findByRole('switch', { name: /^Planned program/ });
      await screen.findByRole('button', { name: 'Revise quote' });
      expect(sentSwitch).toBeDisabled();
    });
  });

  describe('tabs (Quotes UI redesign)', () => {
    const SETTLEMENT = { found: true, booked_cents: 10000, drawn_cents: 2500, remaining_cents: 7500, prepay_remaining_cents: 0, prepay_earmarked_cents: 0, prepay_applied_cents: 0, lines: [] };
    const readableSnapshot = (quoteId: string, total: number) => ({
      quote: {
        quote_number: 'Q-tabs', customer_id: 'customer-1', tier: 1, status: 'sent', total_price: total,
        total_cost: 0, total_profit: total, total_margin_pct: 100, valid_days: 30, expires_at: null,
        header_notes: null, footer_notes: null, is_planned: false, commission_split: null,
      },
      sections: [],
      quote_id: quoteId,
    });
    function serveTabs(status: 'draft' | 'sent', opts: { settlement?: Record<string, unknown> | null; versions?: number } = {}) {
      const fixture = makeQuoteFixture(status, 7);
      const { quote } = fixture;
      const versions = Array.from({ length: opts.versions ?? 0 }, (_, i) => {
        const n = (opts.versions ?? 0) - i;
        return {
          id: `version-${n}`, quote_id: quote.id, version_number: n, sent_by: 'profile-1',
          sent_at: `2026-03-16T15:4${n}:00.000Z`, sent_method: null, pdf_url: null, notes: null,
          restore_trusted_at: null, snapshot_data: readableSnapshot(quote.id, 100 * n),
        };
      });
      mockFrom.mockImplementation((table: string) => buildChain({
        data: table === 'quotes' ? quote
          : table === 'quote_sections' ? [fixture.section]
            : table === 'quote_items' ? [fixture.item]
              : table === 'customers' ? [QUOTE_FIXTURE_CUSTOMER]
                : table === 'products' ? [fixture.product]
                  : table === 'quote_versions' ? versions
                    : [],
        error: null,
      }));
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'get_booking_settlement'
        ? { data: opts.settlement ?? null, error: null }
        : { data: null, error: null }));
      renderQuoteBuilder(quote.id);
    }
    const tabNames = () => screen.getAllByRole('tab').map((t) => t.textContent);

    it('Products is the default tab and a plain draft shows only the tabs that apply', async () => {
      serveTabs('draft');
      const products = await screen.findByRole('tab', { name: /^Products/ });
      expect(products).toHaveAttribute('aria-selected', 'true');
      expect(products).toHaveTextContent('1');
    });

    it('Booking balance shows exactly when the settlement shows today, and keeps its per-product table', async () => {
      serveTabs('sent', { settlement: { ...SETTLEMENT, lines: [{ product_id: 'p', product_name: 'Tab Product', booked_qty: 5, drawn_qty: 1, remaining_qty: 4 }] } });
      fireEvent.click(await screen.findByRole('tab', { name: 'Booking balance' }));
      expect(await screen.findByText('Tab Product')).toBeInTheDocument();
      // The strip is the only place in the tab that shows Booked once its duplicate figures are gone
      // (the header's status badge also reads Booked for a sent quote).
      expect(screen.getAllByText('Booked')).toHaveLength(3); // status badge + strip label + table header
      expect(screen.queryByText('Remaining to draw')).not.toBeInTheDocument();
      cleanup();

      serveTabs('sent', { settlement: { found: false } });
      await screen.findByRole('tab', { name: /^Products/ });
      expect(screen.queryByRole('tab', { name: 'Booking balance' })).not.toBeInTheDocument();
      cleanup();

      serveTabs('draft', { settlement: SETTLEMENT });
      await screen.findByRole('tab', { name: /^Products/ });
      expect(screen.queryByRole('tab', { name: 'Booking balance' })).not.toBeInTheDocument();
    });

    it('Last charged shows under its four conditions only', async () => {
      serveTabs('draft');
      expect(await screen.findByRole('tab', { name: 'Last charged' })).toBeInTheDocument();
      expect(screen.queryByTestId('last-charged-card')).not.toBeInTheDocument();
      // The data loads with the page (Products showing), not when the tab opens.
      await waitFor(() => expect(mockUseLastCharged).toHaveBeenCalledWith(
        'customer-1',
        [expect.objectContaining({ productId: expect.any(String) })],
        true,
      ));
      fireEvent.click(screen.getByRole('tab', { name: 'Last charged' }));
      expect(screen.getByTestId('last-charged-card')).toBeInTheDocument();

      // Customer View hides it, and the selected tab falls back to Products for good.
      fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
      fireEvent.click(screen.getByRole('menuitem', { name: /Customer view/ }));
      expect(screen.queryByRole('tab', { name: 'Last charged' })).not.toBeInTheDocument();
      expect(screen.getByRole('tab', { name: /^Products/ })).toHaveAttribute('aria-selected', 'true');
      fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
      fireEvent.click(screen.getByRole('menuitem', { name: /Leave customer view/ }));
      // Leaving Customer View brings the tab back, but the page stays on Products.
      expect(await screen.findByRole('tab', { name: 'Last charged' })).toHaveAttribute('aria-selected', 'false');
      expect(screen.getByRole('tab', { name: /^Products/ })).toHaveAttribute('aria-selected', 'true');
      cleanup();

      // A sales rep sees it; another role never does.
      authState.role = 'sales_rep';
      serveTabs('draft');
      expect(await screen.findByRole('tab', { name: 'Last charged' })).toBeInTheDocument();
      cleanup();

      authState.role = 'driver';
      mockUseLastCharged.mockClear();
      serveTabs('draft');
      await screen.findByRole('tab', { name: /^Products/ });
      expect(screen.queryByRole('tab', { name: 'Last charged' })).not.toBeInTheDocument();
      expect(mockUseLastCharged).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), true);
      cleanup();

      // No customer, no tab.
      authState.role = 'admin';
      renderQuoteBuilder();
      await screen.findByRole('tab', { name: /^Products/ });
      expect(screen.queryByRole('tab', { name: 'Last charged' })).not.toBeInTheDocument();
    });

    it('a customer with no product lines has no Last charged tab', async () => {
      const fixture = makeQuoteFixture('draft', 7);
      const emptySection = { ...fixture.section };
      mockFrom.mockImplementation((table: string) => buildChain({
        data: table === 'quotes' ? fixture.quote
          : table === 'quote_sections' ? [emptySection]
            : table === 'customers' ? [QUOTE_FIXTURE_CUSTOMER]
              : table === 'products' ? [fixture.product]
                : [],
        error: null,
      }));
      renderQuoteBuilder(fixture.quote.id);
      await screen.findByRole('tab', { name: /^Products/ });
      await screen.findByDisplayValue('Version test header');
      expect(screen.queryByRole('tab', { name: 'Last charged' })).not.toBeInTheDocument();
    });

    it('an empty Booking balance tab says nothing is booked', async () => {
      serveTabs('sent', { settlement: SETTLEMENT });
      fireEvent.click(await screen.findByRole('tab', { name: 'Booking balance' }));
      expect(screen.getByText('Nothing booked on this quote yet.')).toBeInTheDocument();
    });

    it('the Booking balance tab is called Booking on a phone', async () => {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query === '(max-width: 767px)', media: query, onchange: null,
        addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
      }));
      try {
        serveTabs('sent', { settlement: SETTLEMENT });
        expect(await screen.findByRole('tab', { name: 'Booking' })).toBeInTheDocument();
        expect(screen.queryByRole('tab', { name: 'Booking balance' })).not.toBeInTheDocument();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('History shows with the version count, keeps compare and restore, and the menu item is gone', async () => {
      serveTabs('draft', { versions: 2 });
      const history = await screen.findByRole('tab', { name: /^History/ });
      expect(history).toHaveTextContent('2');
      expect(tabNames()).toEqual(expect.arrayContaining([expect.stringMatching(/^History/)]));
      fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
      expect(screen.queryByRole('menuitem', { name: /Version history/ })).not.toBeInTheDocument();
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

      fireEvent.click(history);
      fireEvent.click(await screen.findByText('v2'));
      fireEvent.click(screen.getByRole('button', { name: /Compare/ }));
      expect(screen.getByText('Comparing V2 vs Current')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /Exit compare/ }));
      fireEvent.click(screen.getByRole('button', { name: /^Restore$/ }));
      expect(screen.getByText('Restore V2? Timing and Confidence will be cleared.')).toBeInTheDocument();
    });

    it('a quote with no saved versions has no History tab', async () => {
      serveTabs('draft');
      await screen.findByRole('tab', { name: /^Products/ });
      expect(screen.queryByRole('tab', { name: /^History/ })).not.toBeInTheDocument();
    });
  });

  describe('sections and lines (Quotes UI redesign)', () => {
    // A window this many px wide: every max-width media query answers as a browser would.
    function stubWidth(px: number) {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: px <= Number(/max-width: (\d+)px/.exec(query)?.[1] ?? Infinity), media: query, onchange: null,
        addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
      }));
    }
    const stubPhone = () => stubWidth(390);

    // A draft with two lines of one product: 2 gal ($20.00, cost $6.00, profit $8.00, 40.0%) and 3 gal ($30.00).
    function serveLines(productName = 'Product', firstPatch: Record<string, unknown> = {}, status: 'draft' | 'sent' | 'revised' | 'accepted' = 'draft') {
      const fixture = makeQuoteFixture(status, 7);
      const product = { ...fixture.product, product_name: productName };
      const first = { ...fixture.item, product, ...firstPatch };
      const second = { ...fixture.item, id: 'item-2', sort_order: 1, product, total_units_needed: 3, total_price: 30, profit: 12 };
      mockFrom.mockImplementation((table: string) => buildChain({
        data: table === 'quotes' ? fixture.quote
          : table === 'quote_sections' ? [fixture.section]
            : table === 'quote_items' ? [first, second]
              : table === 'customers' ? [QUOTE_FIXTURE_CUSTOMER]
                : table === 'products' ? [product]
                  : [],
        error: null,
      }));
      renderQuoteBuilder(fixture.quote.id);
    }
    async function loaded() {
      const prices = await screen.findAllByRole('spinbutton', { name: 'Price per unit' });
      await waitFor(() => expect(prices[0]).toBeEnabled());
      await waitFor(() => expect(dirtyStates[dirtyStates.length - 1]).toBe(false));
    }
    const quoteTotal = () => within(screen.getByRole('region', { name: 'Summary' })).getByText('Quote total').nextElementSibling?.textContent;
    const priceInputs = () => screen.queryAllByRole('spinbutton', { name: 'Price per unit' });

    it('removing a line with a product asks first and names product, amount and new total', async () => {
      serveLines();
      await loaded();
      expect(quoteTotal()).toBe('$50.00');

      fireEvent.click(screen.getByRole('button', { name: 'Actions for line 1 in Products' }));
      fireEvent.click(screen.getByRole('menuitem', { name: /^Remove line/ }));
      let dialog = await screen.findByRole('alertdialog', { name: 'Remove this line?' });
      expect(dialog).toHaveTextContent('Product, 2 gal, $20.00. The quote total drops to $30.00.');
      expect(priceInputs()).toHaveLength(2);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Keep line' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog', { name: 'Remove this line?' })).not.toBeInTheDocument());
      expect(priceInputs()).toHaveLength(2);
      expect(quoteTotal()).toBe('$50.00');

      fireEvent.click(screen.getByRole('button', { name: 'Actions for line 1 in Products' }));
      fireEvent.click(screen.getByRole('menuitem', { name: /^Remove line/ }));
      dialog = await screen.findByRole('alertdialog', { name: 'Remove this line?' });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Remove line' }));
      await waitFor(() => expect(priceInputs()).toHaveLength(1));
      expect(quoteTotal()).toBe('$30.00');
    });

    it('removing a blank line does not ask', async () => {
      mockFrom.mockImplementation((table: string) => buildChain({
        data: table === 'products' ? [{ id: 'product-1', product_name: 'Alpha Herbicide', is_active: true }] : [],
        error: null,
      }));
      renderQuoteBuilder();
      await waitFor(() => expect(mockFrom).toHaveBeenCalledWith('products'));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      fireEvent.click(await screen.findByRole('button', { name: 'Add one' }));
      expect(await screen.findByRole('button', { name: /Select product/ })).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Actions for line 1 in Section 1' }));
      fireEvent.click(screen.getByRole('menuitem', { name: /^Remove line/ }));
      expect(screen.queryByRole('alertdialog', { name: 'Remove this line?' })).not.toBeInTheDocument();
      await waitFor(() => expect(screen.queryByRole('button', { name: /Select product/ })).not.toBeInTheDocument());
      expect(screen.getByRole('button', { name: 'Add one' })).toBeInTheDocument();
    });

    // Review Focus 2: a sales rep and Customer view never see a line's cost, profit or margin.
    it('line cost and margin column is absent for a sales rep and in Customer view', async () => {
      const lineTable = () => screen.getByRole('columnheader', { name: 'Total' }).closest('table') as HTMLElement;
      const costText = /\$6\.00|today \$|\$8\.00 · 40\.0%|40\.0%/;

      // Admin control: the column and its figures are there.
      serveLines();
      await loaded();
      expect(screen.getByRole('columnheader', { name: 'Cost · margin' })).toBeInTheDocument();
      expect(lineTable().textContent).toMatch(costText);
      cleanup();

      authState.role = 'sales_rep';
      serveLines();
      await loaded();
      expect(screen.queryByRole('columnheader', { name: 'Cost · margin' })).not.toBeInTheDocument();
      expect(lineTable().textContent).not.toMatch(costText);
      cleanup();

      authState.role = 'admin';
      serveLines();
      await loaded();
      fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
      fireEvent.click(screen.getByRole('menuitem', { name: /Customer view/ }));
      expect(screen.queryByRole('columnheader', { name: 'Cost · margin' })).not.toBeInTheDocument();
      expect(lineTable().textContent).not.toMatch(costText);
      cleanup();

      // Line cards (phone): the same rule.
      stubPhone();
      try {
        serveLines();
        await loaded();
        expect(screen.getByRole('article', { name: 'Line 1, Product' }).textContent).toMatch(costText);
        cleanup();

        authState.role = 'sales_rep';
        serveLines();
        await loaded();
        expect(screen.getByRole('article', { name: 'Line 1, Product' }).textContent).not.toMatch(costText);
        cleanup();

        authState.role = 'admin';
        serveLines();
        await loaded();
        fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
        fireEvent.click(screen.getByRole('menuitem', { name: /Customer view/ }));
        expect(screen.getByRole('article', { name: 'Line 1, Product' }).textContent).not.toMatch(costText);
      } finally {
        vi.unstubAllGlobals();
      }
      cleanup();

      // 1024 to 1279 px: cards too; an admin's cost shows, still never for a rep or in Customer view.
      stubWidth(1024);
      try {
        serveLines();
        await loaded();
        expect(screen.queryByRole('table')).not.toBeInTheDocument();
        expect(screen.getByRole('article', { name: 'Line 1, Product' }).textContent).toMatch(costText);
        cleanup();

        authState.role = 'sales_rep';
        serveLines();
        await loaded();
        expect(screen.getByRole('article', { name: 'Line 1, Product' }).textContent).not.toMatch(costText);
        cleanup();

        authState.role = 'admin';
        serveLines();
        await loaded();
        fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
        fireEvent.click(screen.getByRole('menuitem', { name: /Customer view/ }));
        expect(screen.getByRole('article', { name: 'Line 1, Product' }).textContent).not.toMatch(costText);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    // A quote that can't be edited takes no edits at all, so it never shows "Unsaved changes" it can't save.
    it.each(['accepted', 'sent'] as const)('a %s quote shows its fields disabled and no add actions; collapse and tabs still work', async (status) => {
      serveLines('Product', {}, status);
      await screen.findAllByRole('spinbutton', { name: 'Price per unit' });
      // The Needed-by date picker's segments are spinbuttons that mark themselves aria-disabled.
      for (const input of screen.getAllByRole('spinbutton')) {
        if (input.getAttribute('aria-disabled') !== 'true') expect(input).toBeDisabled();
      }
      expect(screen.getAllByRole('spinbutton', { name: /Needed by/ }).length).toBeGreaterThan(0);
      expect(screen.getByRole('combobox', { name: 'Section name' })).toBeDisabled();
      expect(screen.getByRole('textbox', { name: /Note at the top/ })).toBeDisabled();
      expect(screen.getByRole('button', { name: /Pricing tier/ })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Actions for line 1 in Products' })).toBeDisabled();
      expect(screen.queryByRole('button', { name: /Add product/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Add a section/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Add note (above|below) products/ })).not.toBeInTheDocument();
      expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument();

      const collapse = screen.getByRole('button', { name: 'Collapse section' });
      expect(collapse).toBeEnabled();
      fireEvent.click(collapse);
      expect(screen.getByRole('button', { name: 'Expand section' })).toBeEnabled();
      const tabs = screen.getAllByRole('tab');
      expect(tabs.length).toBeGreaterThan(1);
      for (const tab of tabs) expect(tab).toBeEnabled();
    });

    it('a draft keeps every field editable', async () => {
      serveLines();
      await loaded();
      for (const input of screen.getAllByRole('spinbutton')) expect(input).toBeEnabled();
      expect(screen.getByRole('combobox', { name: 'Section name' })).toBeEnabled();
      expect(screen.getByRole('button', { name: /Add product/ })).toBeEnabled();
      expect(screen.getByRole('button', { name: /Add a section/ })).toBeEnabled();
    });

    // A revised quote is a live booking: the server refuses revised -> draft, so its save keeps it revised.
    it('a revised quote offers Save changes, which saves it as revised, never as a draft', async () => {
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
        ? { data: { quote_id: 'quote-revised-7', row_version: 8, item_ids: {} }, error: null }
        : { data: null, error: null }));
      serveLines('Product', {}, 'revised');
      await loaded();
      expect(screen.queryByRole('button', { name: /Save draft/ })).not.toBeInTheDocument();
      await makeAnEdit();
      fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      const args = mockRpc.mock.calls.find(([name]) => name === 'save_quote')?.[1] as { p_quote_payload: { status: string } };
      expect(args.p_quote_payload.status).toBe('revised');
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', 'Changes saved. Send the quote again when it is ready.'));
      cleanup();
      mockRpc.mockClear();

      // A draft still saves as a draft.
      serveLines();
      await loaded();
      expect(screen.queryByRole('button', { name: 'Save changes' })).not.toBeInTheDocument();
      await makeAnEdit();
      fireEvent.click(screen.getByRole('button', { name: /Save draft/ }));
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      const draftArgs = mockRpc.mock.calls.find(([name]) => name === 'save_quote')?.[1] as { p_quote_payload: { status: string } };
      expect(draftArgs.p_quote_payload.status).toBe('draft');
    });

    // Repeated clicks on an unchanged quote sent duplicate saves (Taha): Save waits for a change.
    it.each([['draft', 'Save draft'], ['revised', 'Save changes']] as const)(
      'a %s quote enables %s only while it has unsaved changes',
      async (status, label) => {
        mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
          ? { data: { quote_id: `quote-${status}-7`, row_version: 8, item_ids: {} }, error: null }
          : { data: null, error: null }));
        serveLines('Product', {}, status);
        await loaded();
        const save = () => screen.getByRole('button', { name: label });
        expect(save()).toBeDisabled();
        expect(save()).toHaveAttribute('title', 'No changes to save');

        // A lower price, so a revised quote needs no "grower agreed" tick.
        fireEvent.change(priceInputs()[0], { target: { value: '9' } });
        fireEvent.blur(priceInputs()[0]);
        await waitFor(() => expect(save()).toBeEnabled());
        expect(save()).not.toHaveAttribute('title');

        fireEvent.click(save());
        await waitFor(() => expect(save()).toHaveAttribute('title', 'No changes to save'));
        expect(save()).toBeDisabled();
        expect(mockRpc.mock.calls.filter(([name]) => name === 'save_quote')).toHaveLength(1);
      },
    );

    // Changing a value and typing the old one back left Save on (Taha): clean means "same as saved".
    it('an edit changed back to the saved value turns Save draft off again', async () => {
      serveLines();
      await loaded();
      const save = () => screen.getByRole('button', { name: 'Save draft' });
      const note = await screen.findByLabelText('Note at the bottom of the quote');
      const savedNote = (note as HTMLTextAreaElement).value;
      const savedPrice = (priceInputs()[0] as HTMLInputElement).value;

      fireEvent.change(note, { target: { value: `${savedNote} extra` } });
      await waitFor(() => expect(save()).toBeEnabled());
      fireEvent.change(note, { target: { value: savedNote } });
      await waitFor(() => expect(save()).toBeDisabled());

      fireEvent.change(priceInputs()[0], { target: { value: '9' } });
      fireEvent.blur(priceInputs()[0]);
      await waitFor(() => expect(save()).toBeEnabled());
      fireEvent.change(priceInputs()[0], { target: { value: savedPrice } });
      fireEvent.blur(priceInputs()[0]);
      await waitFor(() => expect(save()).toBeDisabled());
      expect(save()).toHaveAttribute('title', 'No changes to save');
      expect(screen.queryByText(/unsaved changes/i)).not.toBeInTheDocument();
    });

    it('a failed save keeps Save draft enabled, so the user can retry without another edit', async () => {
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
        ? { data: null, error: { message: 'connection reset' } }
        : { data: null, error: null }));
      serveLines();
      await loaded();
      fireEvent.change(priceInputs()[0], { target: { value: '9' } });
      fireEvent.blur(priceInputs()[0]);
      const save = () => screen.getByRole('button', { name: 'Save draft' });
      await waitFor(() => expect(save()).toBeEnabled());

      fireEvent.click(save());
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.anything()));
      await waitFor(() => expect(save()).toBeEnabled());
      expect(save()).not.toHaveAttribute('title');

      fireEvent.click(save());
      await waitFor(() => expect(mockRpc.mock.calls.filter(([name]) => name === 'save_quote')).toHaveLength(2));
    });

    it('Edit note opens the line note, Done shows it, and Save draft sends it', async () => {
      serveLines();
      await loaded();
      fireEvent.click(screen.getByRole('button', { name: 'Actions for line 1 in Products' }));
      fireEvent.click(screen.getByRole('menuitem', { name: /note$/ }));
      const note = await screen.findByRole('textbox', { name: 'Line note' });
      fireEvent.change(note, { target: { value: 'Apply before rain' } });
      fireEvent.click(screen.getByRole('button', { name: 'Done' }));
      expect(screen.queryByRole('textbox', { name: 'Line note' })).not.toBeInTheDocument();
      expect(screen.getByText('Note: Apply before rain')).toBeInTheDocument();

      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
        ? { data: { quote_id: 'quote-draft-7', row_version: 8, item_ids: {} }, error: null }
        : { data: null, error: null }));
      fireEvent.click(screen.getByRole('button', { name: /Save draft/ }));
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      const saveArgs = mockRpc.mock.calls.find(([name]) => name === 'save_quote')?.[1] as {
        p_sections: Array<{ items: Array<{ id: string | null; notes: string | null }> }>;
      };
      expect(saveArgs.p_sections[0].items[0]).toMatchObject({ id: 'item-1', notes: 'Apply before rain' });
    });

    // A draft whose one line's product carries a default note, with optional section and line patches.
    function serveNoted(itemPatch: Record<string, unknown> = {}, sectionPatch: Record<string, unknown> = {}) {
      const fixture = makeQuoteFixture('draft', 7);
      const product = { ...fixture.product, quoting_notes: 'Shake well' };
      mockFrom.mockImplementation((table: string) => buildChain({
        data: table === 'quotes' ? fixture.quote
          : table === 'quote_sections' ? [{ ...fixture.section, ...sectionPatch }]
            : table === 'quote_items' ? [{ ...fixture.item, product, ...itemPatch }]
              : table === 'customers' ? [QUOTE_FIXTURE_CUSTOMER]
                : table === 'products' ? [product]
                  : [],
        error: null,
      }));
      renderQuoteBuilder(fixture.quote.id);
    }

    it('E9: a blanked line note hides Reset note; the open editor offers Use default note, which restores it', async () => {
      serveNoted({ notes: 'Custom' });
      await loaded();
      expect(screen.getByRole('button', { name: 'Reset note' })).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Actions for line 1 in Products' }));
      fireEvent.click(screen.getByRole('menuitem', { name: /note$/ }));
      const note = await screen.findByRole('textbox', { name: 'Line note' });
      fireEvent.change(note, { target: { value: '' } });
      fireEvent.click(screen.getByRole('button', { name: 'Done' }));
      expect(screen.queryByRole('button', { name: 'Reset note' })).not.toBeInTheDocument();
      expect(screen.queryByText(/^Note:/)).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Actions for line 1 in Products' }));
      fireEvent.click(screen.getByRole('menuitem', { name: /note$/ }));
      fireEvent.click(await screen.findByRole('button', { name: 'Use default note' }));
      expect(screen.getByRole('textbox', { name: 'Line note' })).toHaveValue('Shake well');
      expect(screen.queryByRole('button', { name: 'Use default note' })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Done' }));
      expect(screen.getByText('Note: Shake well')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Reset note' })).not.toBeInTheDocument();
    });

    it('B5: no below-section note box without a saved section_notes', async () => {
      serveNoted();
      await loaded();
      expect(screen.queryByRole('textbox', { name: 'Note printed below this section' })).not.toBeInTheDocument();
    });

    it('B5: a blank below-section note from an older quote still shows its box', async () => {
      serveNoted({}, { section_notes: '' });
      await loaded();
      expect(screen.getByRole('textbox', { name: 'Note printed below this section' })).toHaveValue('');
      expect(screen.queryByRole('button', { name: 'Add note below products' })).not.toBeInTheDocument();
    });

    it('B5: the note printed below a section can be edited or removed, and the PDF gets the change', async () => {
      serveNoted({}, { section_notes: 'Old rollover note' });
      await loaded();
      const box = screen.getByRole('textbox', { name: 'Note printed below this section' });
      expect(box).toHaveValue('Old rollover note');
      const pdfSections = () => (mockGenerateQuotePdf.mock.calls.at(-1) as unknown as [{ sections: Array<{ section_notes?: string }> }])[0].sections;
      const closePreview = async () => {
        fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Preview and send' })).not.toBeInTheDocument());
      };

      let savedVersion = 7;
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
        ? { data: { quote_id: 'quote-draft-7', row_version: ++savedVersion, item_ids: {} }, error: null }
        : { data: null, error: null }));
      const saveBeforePreview = async () => {
        fireEvent.click(screen.getByRole('button', { name: /Save draft/ }));
        await waitFor(() => expect(dirtyStates.at(-1)).toBe(false));
      };

      // Clearing the text keeps the box, so the rep can retype.
      fireEvent.change(box, { target: { value: '' } });
      expect(screen.getByRole('textbox', { name: 'Note printed below this section' })).toBe(box);
      fireEvent.change(box, { target: { value: 'Edited below note' } });
      await saveBeforePreview();
      fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
      await screen.findByRole('dialog', { name: 'Preview and send' });
      await waitFor(() => expect(mockGenerateQuotePdf).toHaveBeenCalled());
      expect(pdfSections()[0].section_notes).toBe('Edited below note');
      await closePreview();

      fireEvent.click(screen.getByRole('button', { name: 'Remove the note printed below this section' }));
      expect(screen.queryByRole('textbox', { name: 'Note printed below this section' })).not.toBeInTheDocument();
      const callsBefore = mockGenerateQuotePdf.mock.calls.length;
      await saveBeforePreview();
      fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
      await screen.findByRole('dialog', { name: 'Preview and send' });
      await waitFor(() => expect(mockGenerateQuotePdf.mock.calls.length).toBeGreaterThan(callsBefore));
      expect(pdfSections()[0].section_notes).toBeUndefined();
    });

    // Mason 2026-12-12: each section offers a note above and a note below its products, each edited where it prints.
    const saveSectionsOf = async () => {
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
        ? { data: { quote_id: 'quote-draft-7', row_version: 8, item_ids: {} }, error: null }
        : { data: null, error: null }));
      mockRpc.mockClear();
      fireEvent.click(screen.getByRole('button', { name: /Save draft/ }));
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      return (mockRpc.mock.calls.find(([name]) => name === 'save_quote')?.[1] as {
        p_sections: Array<{ section_notes: string | null; section_header_notes: string | null }>;
      }).p_sections[0];
    };
    const noteBox = (where: 'above' | 'below') => screen.queryByRole('textbox', { name: `Note printed ${where} this section` });
    const addNote = (where: 'above' | 'below') => screen.queryByRole('button', { name: `Add note ${where} products` });

    it('a new section offers both notes; each opens its box on its own side of the products', async () => {
      mockFrom.mockImplementation(() => buildChain({ data: [], error: null }));
      renderQuoteBuilder();
      const above = await screen.findByRole('button', { name: 'Add note above products' });
      expect(addNote('below')).toBeInTheDocument();

      fireEvent.click(above);
      const aboveBox = noteBox('above')!;
      await waitFor(() => expect(aboveBox).toHaveFocus());
      expect(addNote('above')).not.toBeInTheDocument();
      fireEvent.click(addNote('below')!);
      const belowBox = noteBox('below')!;
      expect(addNote('below')).not.toBeInTheDocument();
      // Above box, then the section's products ("No products yet"), then the below box.
      const empty = screen.getByText(/No products yet/);
      expect(aboveBox.compareDocumentPosition(empty) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(empty.compareDocumentPosition(belowBox) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('typed notes save to their own fields; Clear keeps the box, Remove closes it and saves none, and it can be added again', async () => {
      serveNoted();
      await loaded();
      fireEvent.click(addNote('above')!);
      fireEvent.change(noteBox('above')!, { target: { value: 'Apply before 10am' } });
      fireEvent.click(addNote('below')!);
      fireEvent.change(noteBox('below')!, { target: { value: 'Keep from freezing' } });
      // The products sit between the two boxes.
      const line = screen.getAllByRole('spinbutton', { name: 'Price per unit' })[0];
      expect(noteBox('above')!.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(line.compareDocumentPosition(noteBox('below')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(await saveSectionsOf()).toMatchObject({ section_header_notes: 'Apply before 10am', section_notes: 'Keep from freezing' });

      fireEvent.click(screen.getByRole('button', { name: 'Clear the note printed above this section' }));
      expect(noteBox('above')).toHaveValue('');
      expect(noteBox('above')).toHaveFocus();
      fireEvent.click(screen.getByRole('button', { name: 'Remove the note printed below this section' }));
      expect(noteBox('below')).not.toBeInTheDocument();
      expect(addNote('below')).toBeInTheDocument();
      expect(addNote('above')).not.toBeInTheDocument();
      expect(await saveSectionsOf()).toMatchObject({ section_header_notes: null, section_notes: null });

      fireEvent.click(screen.getByRole('button', { name: 'Remove the note printed above this section' }));
      expect(noteBox('above')).not.toBeInTheDocument();
      fireEvent.click(addNote('below')!);
      expect(noteBox('below')).toHaveValue('');
      fireEvent.change(noteBox('below')!, { target: { value: 'Re-added' } });
      expect(await saveSectionsOf()).toMatchObject({ section_header_notes: null, section_notes: 'Re-added' });
    });

    it('Customer view offers no new section notes; a saved one still shows', async () => {
      serveNoted({}, { section_header_notes: 'Apply before 10am' });
      await loaded();
      expect(addNote('below')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
      fireEvent.click(screen.getByRole('menuitem', { name: /Customer view/ }));
      expect(addNote('above')).not.toBeInTheDocument();
      expect(addNote('below')).not.toBeInTheDocument();
      expect(noteBox('above')).toHaveValue('Apply before 10am');
    });

    it('a line note says it will not print when the chosen PDF layout has no Notes column', async () => {
      serveNoted({ notes: 'Custom' });
      await loaded();
      // No layouts load in this test, so the built-in default (no Notes column) applies.
      expect(screen.getByText('Not on the PDF: the chosen layout has no Notes column.')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
      fireEvent.click(screen.getByRole('menuitem', { name: /Customer view/ }));
      expect(screen.queryByText(/Not on the PDF/)).not.toBeInTheDocument();
    });

    // A new quote whose product list is `catalog`, with the picker open on a blank line.
    async function openPickerWith(catalog: Array<Record<string, unknown>>) {
      mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'products' ? catalog : [], error: null }));
      renderQuoteBuilder();
      await waitFor(() => expect(mockFrom).toHaveBeenCalledWith('products'));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      fireEvent.click(await screen.findByRole('button', { name: 'Add one' }));
      fireEvent.click(await screen.findByRole('button', { name: /Select product/ }));
      const search = await screen.findByPlaceholderText('Search by name, SKU, category, or vendor...');
      return { search, dialog: search.closest('[role="dialog"]') as HTMLElement };
    }
    const pickerRows = (dialog: HTMLElement) => within(dialog).queryAllByRole('button', { name: /^Item / });

    it('P2: the product picker shows 50 rows, Show 50 more adds the rest, and a new search starts at 50 again', async () => {
      const catalog = Array.from({ length: 60 }, (_, i) => ({ id: `p-${i + 1}`, product_name: `Item ${i + 1}`, is_active: true, tier1_price: 1 }));
      const { search, dialog } = await openPickerWith(catalog);
      await waitFor(() => expect(pickerRows(dialog)).toHaveLength(50));
      const more = within(dialog).getByRole('button', { name: 'Show 50 more (10 left)' });
      fireEvent.click(more);
      expect(pickerRows(dialog)).toHaveLength(60);
      expect(within(dialog).queryByRole('button', { name: /^Show 50 more/ })).not.toBeInTheDocument();
      await waitFor(() => expect(pickerRows(dialog).at(-1)).toHaveFocus());

      fireEvent.change(search, { target: { value: 'Item' } });
      expect(pickerRows(dialog)).toHaveLength(50);
      expect(within(dialog).getByRole('button', { name: 'Show 50 more (10 left)' })).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Show 50 more (10 left)' }));
      expect(pickerRows(dialog)).toHaveLength(60);
      fireEvent.change(search, { target: { value: 'nothing like this' } });
      expect(within(dialog).getByText('No products found')).toBeInTheDocument();
      // Back to an earlier search: it starts at 50 again, not the 60 shown before.
      fireEvent.change(search, { target: { value: 'Item' } });
      expect(pickerRows(dialog)).toHaveLength(50);
    });

    it('E5: category toggles filter the picker (Fertilizer = any fertilizer), combine with search, and All restores', async () => {
      const catalog = [
        ['Item Herb', 'Herbicide'], ['Item Foliar', 'Foliar Fertilizer'], ['Item Liquid', 'Liquid Fertilizer'],
        ['Item Dry', 'Dry Water Soluble Fertilizer'], ['Item Seed', 'Seed Treatment'], ['Item Bio', 'Biological'],
      ].map(([product_name, category], i) => ({ id: `p-${i}`, product_name, category, is_active: true, tier1_price: 1 }));
      const { search, dialog } = await openPickerWith(catalog);
      const names = () => pickerRows(dialog).map((row) => catalog.find((p) => row.textContent?.startsWith(p.product_name))?.product_name);
      const toggle = (name: string) => within(within(dialog).getByRole('group', { name: 'Product category' })).getByRole('button', { name });
      await waitFor(() => expect(pickerRows(dialog)).toHaveLength(6));
      expect(toggle('All')).toHaveAttribute('aria-pressed', 'true');

      fireEvent.click(toggle('Fertilizer'));
      expect(toggle('Fertilizer')).toHaveAttribute('aria-pressed', 'true');
      expect(toggle('All')).toHaveAttribute('aria-pressed', 'false');
      expect(names()).toEqual(['Item Foliar', 'Item Liquid', 'Item Dry']);

      fireEvent.change(search, { target: { value: 'liquid' } });
      expect(names()).toEqual(['Item Liquid']);
      fireEvent.change(search, { target: { value: 'bio' } });
      expect(within(dialog).getByText('No products found in Fertilizer. Try All.')).toBeInTheDocument();
      fireEvent.change(search, { target: { value: '' } });

      fireEvent.click(toggle('Seed treatment'));
      expect(names()).toEqual(['Item Seed']);
      fireEvent.click(toggle('All'));
      expect(names()).toHaveLength(6);
    });

    // Found at 768 px: the sr-only "Line actions" header is absolutely positioned; without a positioned
    // scroller it escapes the table's overflow and widens the page.
    it('the line table scrolls inside a positioned wrapper', async () => {
      serveLines();
      await loaded();
      const wrapper = screen.getByRole('columnheader', { name: 'Total' }).closest('table')?.parentElement;
      expect(wrapper).toHaveClass('relative', 'overflow-x-auto');
      expect(within(wrapper as HTMLElement).getByText('Line actions')).toHaveClass('sr-only');
    });

    // Product table v2 (#6): the table fits its card from 1280 px; below that each line is a card.
    const firstRow = () => within(screen.getByRole('columnheader', { name: 'Total' }).closest('table') as HTMLElement).getAllByRole('row')[1];

    it('from 1280 px the line table fits its card, with $/acre under each Total and cost in its own column', async () => {
      stubWidth(1280);
      try {
        serveLines('Product', { price_per_acre: 2.5 });
        await loaded();
        const table = screen.getByRole('columnheader', { name: 'Total' }).closest('table') as HTMLElement;
        expect(table).toHaveClass('table-fixed', 'w-full');
        expect(table.className).not.toMatch(/min-w-\[/);
        expect(screen.getByRole('columnheader', { name: 'Rate per acre' })).toBeInTheDocument();
        expect(screen.queryByRole('columnheader', { name: '$/acre' })).not.toBeInTheDocument();
        expect(screen.queryByRole('article')).not.toBeInTheDocument();

        const cells = within(firstRow()).getAllByRole('cell');
        expect(cells[6].textContent).toMatch(/^\$20\.00\$2\.50 \/ acre/);
        const second = within(table).getAllByRole('row')[2];
        expect(within(second).getAllByRole('cell')[6].textContent).toMatch(/^\$30\.00Add a rate to show \$\/acre/);
        expect(screen.getByRole('columnheader', { name: 'Cost · margin' })).toBeInTheDocument();
        expect(cells[6].textContent).toBe('$20.00$2.50 / acre');
        expect(cells[7].textContent).toMatch(/\$8\.00 · 40\.0%$/);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('below 1280 px each line is a card: 4 labelled fields (2 across on a phone), then $/acre and the total', async () => {
      stubWidth(1279);
      try {
        serveLines('Product', { price_per_acre: 2.5 });
        await loaded();
        expect(screen.queryByRole('table')).not.toBeInTheDocument();
        const card = screen.getByRole('article', { name: 'Line 1, Product' });
        const fields = card.querySelector('.grid') as HTMLElement;
        expect(fields).toHaveClass('grid-cols-2', 'md:@min-[36rem]:grid-cols-4');
        expect(Array.from(fields.children, (f) => f.firstElementChild?.textContent)).toEqual(['Rate per acre', 'Acres', 'Quantity', 'Price']);
        expect(within(card).getByText('$2.50 / acre')).toBeInTheDocument();
        expect(within(card).getByText('$20.00')).toBeInTheDocument();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('each number and its unit share one box, and every control keeps its label', async () => {
      serveLines('Product', { price_unit: 'gal', rate_unit: 'gal' });
      await loaded();
      const row = firstRow();
      const boxOf = (name: string) => within(row).getByRole('spinbutton', { name }).parentElement as HTMLElement;

      expect(within(boxOf('Actual rate')).getByRole('button', { name: /Rate unit/ })).toHaveTextContent('gal');
      // The price unit is fixed text: the unit the quantity is counted in, never a pick (#3582).
      expect(within(boxOf('Price per unit')).queryByRole('button', { name: /Price unit/ })).not.toBeInTheDocument();
      expect(within(boxOf('Price per unit')).getByLabelText('Price unit')).toHaveTextContent('/ gal');
      expect(boxOf('Quantity')).toHaveTextContent('gal');
      // Entered by hand keeps its green box and caption.
      expect(boxOf('Quantity')).toHaveClass('border-crx-green');
      expect(within(row).getByText('Entered by hand')).toBeInTheDocument();
      expect(within(row).getByRole('spinbutton', { name: 'Acres' })).toHaveClass('text-right', 'tabular-nums');
      for (const name of ['Actual rate', 'Quantity', 'Price per unit']) {
        expect(within(boxOf(name)).getByRole('spinbutton', { name })).toHaveClass('text-right', 'tabular-nums');
      }

      // The box clips the trigger's own ring, so keyboard focus marks the unit trigger inside it.
      const rateUnit = within(boxOf('Actual rate')).getByRole('button', { name: /Rate unit/ });
      fireEvent.keyDown(document.body, { key: 'Tab' });
      act(() => rateUnit.focus());
      expect(rateUnit).toHaveAttribute('data-focus-visible', 'true');
      expect(rateUnit.closest('.w-auto\\!')?.className).toMatch(/\[&_button\[data-focus-visible\]\]:ring-2/);
      act(() => rateUnit.blur());

      fireEvent.change(within(row).getByRole('spinbutton', { name: 'Price per unit' }), { target: { value: '12' } });
      expect(boxOf('Price per unit')).toHaveClass('border-amber-400');
      expect(within(row).getByRole('button', { name: 'Reset the manual price' })).toBeInTheDocument();
    });

    it('a saved line labelled per quart on a per-gallon quantity loads per gallon (#3582)', async () => {
      serveLines('Product', { price_unit: 'qt' });
      await loaded();
      const box = within(firstRow()).getByRole('spinbutton', { name: 'Price per unit' }).parentElement as HTMLElement;
      expect(within(box).getByLabelText('Price unit')).toHaveTextContent('/ gal');
    });

    it('a saved line with no price unit (bulk import, template) shows its stock unit (#3582, Mason 2026-12-14)', async () => {
      serveLines('Product', { price_unit: null });
      await loaded();
      const box = within(firstRow()).getByRole('spinbutton', { name: 'Price per unit' }).parentElement as HTMLElement;
      expect(within(box).getByLabelText('Price unit')).toHaveTextContent('/ gal');
    });

    it('the section header always shows the Section total', async () => {
      serveLines();
      await loaded();
      const caption = screen.getByText('Section total');
      expect(caption.nextElementSibling).toHaveTextContent('$50.00');
      // A phone shows the amount only; the caption is still read out.
      expect(caption).toHaveClass('max-md:sr-only');
    });

    // Review Focus 1: a long name wraps on the 360 px card instead of being cut off behind a tooltip.
    it('a line card at 360 px keeps a 60-character product name readable', async () => {
      const longName = 'Synthetic pre-emerge herbicide concentrate, long label names';
      expect(longName).toHaveLength(60);
      stubPhone();
      try {
        serveLines(longName);
        await loaded();
        const card = screen.getByRole('article', { name: `Line 1, ${longName}` });
        expect(within(card).queryByRole('table')).not.toBeInTheDocument();
        const name = within(card).getByText(longName);
        expect(name.className).toMatch(/break-words/);
        for (let el: HTMLElement | null = name; el && el !== card; el = el.parentElement) {
          expect(el.className).not.toMatch(/\btruncate\b|line-clamp|text-ellipsis/);
        }
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('the product cell shows the last charge only once the Last charged data has loaded', async () => {
      mockUseLastCharged.mockReturnValue({
        products: [],
        state: { status: 'loaded', requestKey: 'customer-1|product-1', byProduct: new Map([['product-1', { product_id: 'product-1', unit_price_cents: 870, price_tier: 1, unit_size: 'gal', charged_on: '2026-03-14', source: 'invoice' }]]) },
        retry: () => {},
      });
      try {
        serveLines();
        await loaded();
        expect(screen.getAllByText('Last charged $8.70 / gal on Mar 14, 2026')).toHaveLength(2);
        cleanup();

        mockUseLastCharged.mockReturnValue({ products: [], state: { status: 'loaded', requestKey: 'k', byProduct: new Map() }, retry: () => {} });
        serveLines();
        await loaded();
        expect(screen.getAllByText('First time for this customer')).toHaveLength(2);
        cleanup();

        mockUseLastCharged.mockReset();
        serveLines();
        await loaded();
        expect(screen.queryByText(/Last charged \$|First time for this customer/)).not.toBeInTheDocument();
      } finally {
        mockUseLastCharged.mockReset();
      }
    });
  });
  describe('preview and send dialog (Quotes UI redesign)', () => {
    function serveAt(status: string, customer: Record<string, unknown> = QUOTE_FIXTURE_CUSTOMER) {
      const fixture = makeQuoteFixture('draft', 7);
      const quote = { ...fixture.quote, status, customer };
      mockFrom.mockImplementation((table: string) => buildChain({
        data: table === 'quotes'
          ? quote
          : table === 'quote_sections'
            ? [fixture.section]
            : table === 'quote_items'
              ? [fixture.item]
              : table === 'customers'
                ? [customer]
                : table === 'products'
                  ? [fixture.product]
                  : [],
        error: null,
      }));
      renderQuoteBuilder(quote.id);
    }

    async function openPreview() {
      fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
      return screen.findByRole('dialog', { name: 'Preview and send' });
    }

    it.each(['page', 'preview'] as const)('blocks %s PDF download for an edited saved quote', async (surface) => {
      serveAt('draft');
      await screen.findByDisplayValue('Version test header');
      await makeAnEdit('Unsaved PDF regression edit');
      if (surface === 'preview') {
        // The preview (and its Download) does not open over unsaved changes (KI-193, Taha 2026-12-11).
        fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
        await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
          'warning', 'You have unsaved changes. Save the quote before previewing it.',
        ));
        expect(screen.queryByRole('dialog', { name: 'Preview and send' })).not.toBeInTheDocument();
      } else {
        fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
        fireEvent.click(await screen.findByRole('menuitem', { name: 'Download PDF' }));
        await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
          'warning', 'You have unsaved changes. Save the quote before downloading the PDF.',
        ));
      }
      expect(downloadQuotePdf).not.toHaveBeenCalled();
    });

    it.each(['page', 'preview'] as const)('downloads a clean saved quote from %s', async (surface) => {
      serveAt('draft');
      await screen.findByDisplayValue('Version test header');
      if (surface === 'preview') {
        const dialog = await openPreview();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Download' }));
      } else {
        fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
        fireEvent.click(await screen.findByRole('menuitem', { name: 'Download PDF' }));
      }
      await waitFor(() => expect(downloadQuotePdf).toHaveBeenCalledTimes(1));
      expect(mockToast).not.toHaveBeenCalledWith('warning', expect.anything());
    });

    it("column chips keep today's defaults and toggle the same 12 columns", async () => {
      serveAt('draft');
      const dialog = await openPreview();
      const chips = within(within(dialog).getByRole('group', { name: 'Columns on the PDF' })).getAllByRole('button');
      expect(chips.map((c) => c.textContent)).toEqual([
        'Product', 'Category', 'Notes', 'Suggested rate', 'Rate', 'Unit', 'Acres', 'Quantity', 'Container', 'Price', '$/Acre', 'Total',
      ]);
      expect(chips.filter((c) => c.getAttribute('aria-pressed') === 'true').map((c) => c.textContent))
        .toEqual(['Product', 'Rate', 'Acres', 'Quantity', 'Price', 'Total']);

      fireEvent.click(within(dialog).getByRole('button', { name: 'Category' }));
      fireEvent.click(within(dialog).getByRole('button', { name: 'Total' }));
      expect(within(dialog).getByRole('button', { name: 'Category' })).toHaveAttribute('aria-pressed', 'true');
      expect(within(dialog).getByRole('button', { name: 'Total' })).toHaveAttribute('aria-pressed', 'false');

      fireEvent.click(within(dialog).getByRole('button', { name: 'Download' }));
      await waitFor(() => expect(vi.mocked(downloadQuotePdf)).toHaveBeenCalledWith(
        expect.anything(),
        ['product', 'actual_rate', 'acres', 'qty', 'price_unit', 'category'],
      ));
    });

    it('toggling a chip redraws the preview with the new columns; the emailed PDF is built as before', async () => {
      const fixture = makeQuoteFixture('draft', 7);
      const quote = { ...fixture.quote, status: 'sent' };
      let quoteReads = 0;
      mockFrom.mockImplementation((table: string) => buildChain({
        data: table === 'quotes'
          ? (++quoteReads <= 2 ? quote : { ...quote, row_version: 8 })
          : table === 'quote_sections'
            ? [fixture.section]
            : table === 'quote_items'
              ? [fixture.item]
              : table === 'customers'
                ? [QUOTE_FIXTURE_CUSTOMER]
                : table === 'products'
                  ? [fixture.product]
                  : [],
        error: null,
      }));
      mockRpc.mockImplementation((name: string) => Promise.resolve(
        name === 'create_quote_version'
          ? { data: { version_number: 2, status: 'created', row_version: 8 }, error: null }
          : { data: null, error: null },
      ));
      renderQuoteBuilder(quote.id);
      const defaults = ['product', 'actual_rate', 'acres', 'qty', 'price_unit', 'total_price'];
      const dialog = await openPreview();

      // The preview prints the same rich line data as Download, with the active columns.
      expect(mockGenerateQuotePdf).toHaveBeenCalledTimes(1);
      expect(mockGenerateQuotePdf).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sections: [expect.objectContaining({
            items: [expect.objectContaining({ category: '', inventory_unit: 'gal', unit_size: 'gal' })],
          })],
        }),
        defaults,
      );

      fireEvent.click(within(dialog).getByRole('button', { name: 'Category' }));
      await waitFor(() => expect(mockGenerateQuotePdf).toHaveBeenCalledTimes(2));
      expect(mockGenerateQuotePdf).toHaveBeenLastCalledWith(expect.anything(), [...defaults, 'category']);

      fireEvent.click(within(dialog).getByRole('button', { name: 'Email to grower' }));
      await waitFor(() => expect(mockSendEmail).toHaveBeenCalledTimes(1));
      expect(mockGenerateQuotePdf).toHaveBeenCalledTimes(3);
      // The email still builds its own PDF: the quote's saved issue date and the expiry its send stored.
      expect(mockGenerateQuotePdf).toHaveBeenLastCalledWith(
        expect.objectContaining({ created_at: RECENT_QUOTE_CREATED_AT, expires_at: new Date(2026, 10, 25).toISOString() }),
        [...defaults, 'category'],
      );
    });

    it('PR 10: Per Acre is in the layout list, and preview and email print the screen pass $/acre with no cost', async () => {
      const fixture = makeQuoteFixture('draft', 7);
      const quote = { ...fixture.quote, status: 'sent' };
      // 2 gal at $10 over 8 acres at 0.25 gal/acre: $10 x 0.25 = $2.50 per acre.
      const item = { ...fixture.item, acres: 8, actual_rate: 0.25, rate_unit: 'gal', price_per_acre: 2.5 };
      let quoteReads = 0;
      mockFrom.mockImplementation((table: string) => buildChain({
        data: table === 'quotes'
          ? (++quoteReads <= 2 ? quote : { ...quote, row_version: 8 })
          : table === 'quote_sections' ? [fixture.section]
            : table === 'quote_items' ? [item]
              : table === 'customers' ? [QUOTE_FIXTURE_CUSTOMER]
                : table === 'products' ? [fixture.product]
                  : table === 'unit_conversions' ? [{ id: 'c-gal', unit: 'gal', factor_oz: 128, unit_type: 'liquid', notes: null }] : [],
        error: null,
      }));
      mockRpc.mockImplementation((name: string) => Promise.resolve(
        name === 'create_quote_version'
          ? { data: { version_number: 2, status: 'created', row_version: 8 }, error: null }
          : { data: null, error: null },
      ));
      renderQuoteBuilder(quote.id);
      const perAcre = ['product', 'actual_rate', 'acres', 'price_per_acre', 'total_price'];
      const dialog = await openPreview();
      fireEvent.click(within(dialog).getByRole('button', { name: /PDF layout/ }));
      fireEvent.click(await screen.findByRole('option', { name: 'Per Acre' }));
      await waitFor(() => expect(mockGenerateQuotePdf).toHaveBeenLastCalledWith(expect.anything(), perAcre));
      const pdfOf = (call: unknown) => (call as [{ sections: Array<{ per_acre?: number; items: Array<{ price_per_acre?: number }> }>; totals: Record<string, number> }])[0];
      const preview = pdfOf(mockGenerateQuotePdf.mock.calls.at(-1));
      expect(preview.sections[0].per_acre).toBe(2.5);
      expect(preview.sections[0].items[0].price_per_acre).toBe(2.5);
      expect(preview.totals).toEqual({ totalPrice: 20 });

      fireEvent.click(within(dialog).getByRole('button', { name: 'Email to grower' }));
      await waitFor(() => expect(mockSendEmail).toHaveBeenCalledTimes(1));
      expect((mockGenerateQuotePdf.mock.calls.at(-1) as unknown as [unknown, string[]])[1]).toEqual(perAcre);
      const emailed = pdfOf(mockGenerateQuotePdf.mock.calls.at(-1));
      expect(emailed.sections[0].per_acre).toBe(2.5);
      expect(emailed.totals).toEqual({ totalPrice: 20 });
      expect(emailed).toEqual(expect.objectContaining({ created_at: RECENT_QUOTE_CREATED_AT, expires_at: new Date(2026, 10, 25).toISOString() }));
    });

    // A job is planned on these acres, so a wrong unit left in place would bill the wrong quantity (Sol HIGH).
    it.each([1, null])('acres figured from a typed quantity follow the rate and its unit; typed acres stay (rate at first: %s)', async (firstRate) => {
      const fixture = makeQuoteFixture('draft', 7);
      const item = { ...fixture.item, acres: null, actual_rate: firstRate, rate_unit: 'gal', total_units_needed: null, calc_mode: 'rate_acres' };
      const conversion = (unit: string, factor_oz: number) => ({ id: `c-${unit}`, unit, factor_oz, unit_type: 'liquid', notes: null });
      mockFrom.mockImplementation((table: string) => buildChain({
        data: table === 'quotes' ? fixture.quote : table === 'quote_sections' ? [fixture.section]
          : table === 'quote_items' ? [item] : table === 'customers' ? [QUOTE_FIXTURE_CUSTOMER] : table === 'products' ? [fixture.product]
            : table === 'unit_conversions' ? [conversion('gal', 128), conversion('qt', 32)] : [],
        error: null,
      }));
      renderQuoteBuilder(fixture.quote.id);
      const acres = await screen.findByRole('spinbutton', { name: 'Acres' });
      const type = (name: string, value: string) => fireEvent.change(screen.getByRole('spinbutton', { name }), { target: { value } });
      const pickUnit = async (unit: string) => {
        fireEvent.click(screen.getByRole('button', { name: /Rate unit/ }));
        fireEvent.click(await screen.findByRole('option', { name: unit }));
      };
      type('Quantity', '10');
      // Quantity first, rate second: blank acres fill the same way (Sol HIGH).
      if (!firstRate) {
        expect(acres).toHaveValue(null);
        type('Actual rate', '1');
        expect(screen.getByText(/Figured from quantity/)).toBeInTheDocument();
      }
      expect(acres).toHaveValue(10);
      await pickUnit('qt');
      expect(acres).toHaveValue(40);
      expect(screen.getByRole('spinbutton', { name: 'Quantity' })).toHaveValue(10);
      type('Actual rate', '2');
      expect(acres).toHaveValue(20);
      // No rate: the acres cannot be figured, so they go blank instead of keeping the old number.
      type('Actual rate', '');
      expect(acres).toHaveValue(null);
      expect(screen.queryByText(/Figured from quantity/)).not.toBeInTheDocument();
      type('Actual rate', '4');
      expect(acres).toHaveValue(10);
      // Acres the rep typed are never changed.
      type('Acres', '25');
      await pickUnit('gal');
      expect(acres).toHaveValue(25);
    });

    it('PR 10: a pass with no acres gets no pass $/acre; a hand-typed line keeps its rate $/acre (Sol)', async () => {
      const fixture = makeQuoteFixture('draft', 7);
      // A typed-quantity line's $/acre comes from its rate, so it still prints without acres.
      const item = { ...fixture.item, acres: null, actual_rate: 0.125, rate_unit: 'gal', price_per_acre: 2.5 };
      mockFrom.mockImplementation((table: string) => buildChain({
        data: table === 'quotes' ? fixture.quote
          : table === 'quote_sections' ? [fixture.section]
            : table === 'quote_items' ? [item]
              : table === 'customers' ? [QUOTE_FIXTURE_CUSTOMER]
                : table === 'products' ? [fixture.product] : [],
        error: null,
      }));
      renderQuoteBuilder(fixture.quote.id);
      await openPreview();
      const pdf = (mockGenerateQuotePdf.mock.calls.at(-1) as unknown as [{ sections: Array<{ per_acre?: number; items: Array<{ price_per_acre?: number }> }> }])[0];
      expect(pdf.sections[0].per_acre).toBeUndefined();
      expect(pdf.sections[0].items[0].price_per_acre).toBe(2.5);
    });

    describe('preview rebuilds', () => {
      const tagged = (tag: string) => ({ output: () => Object.assign(new Blob([tag]), { tag }) });
      const deferred = () => {
        let resolve!: (v: unknown) => void;
        let reject!: (e: unknown) => void;
        const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
        return { promise, resolve, reject };
      };
      const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
      afterEach(() => { vi.useRealTimers(); });

      it('shows only the latest columns when toggles overlap a build in flight', async () => {
        serveAt('draft');
        mockGenerateQuotePdf.mockImplementationOnce(() => tagged('A'));
        const dialog = await openPreview();
        expect(screen.getByTestId('pdf-preview')).toHaveAttribute('data-tag', 'A');
        vi.useFakeTimers();
        const category = within(dialog).getByRole('button', { name: 'Category' });
        const container = within(dialog).getByRole('button', { name: 'Container' });

        // A to B, build B in flight, then back to A: B's late result is dropped.
        const b = deferred();
        mockGenerateQuotePdf.mockImplementationOnce(() => b.promise as never);
        fireEvent.click(category);
        await advance(200);
        expect(screen.getByText('Updating preview…')).toBeInTheDocument();
        expect(screen.getByTestId('pdf-preview')).toHaveAttribute('data-tag', 'A');
        fireEvent.click(category);
        await act(async () => { b.resolve(tagged('B')); });
        await advance(500);
        expect(screen.getByTestId('pdf-preview')).toHaveAttribute('data-tag', 'A');
        expect(screen.queryByText('Updating preview…')).not.toBeInTheDocument();

        // A to B to C: B resolves after C was requested and is ignored.
        const b2 = deferred();
        const c = deferred();
        mockGenerateQuotePdf.mockImplementationOnce(() => b2.promise as never).mockImplementationOnce(() => c.promise as never);
        fireEvent.click(category);
        await advance(200);
        fireEvent.click(container);
        await advance(200);
        await act(async () => { c.resolve(tagged('C')); });
        await act(async () => { b2.resolve(tagged('B2')); });
        await advance(500);
        expect(screen.getByTestId('pdf-preview')).toHaveAttribute('data-tag', 'C');
      });

      it("drops a late first preview: quote A's after the page moves to quote B, and an older click's", async () => {
        const fixture = makeQuoteFixture('draft', 7);
        const quoteA = { ...fixture.quote, customer: QUOTE_FIXTURE_CUSTOMER };
        const quoteB = { ...quoteA, id: 'quote-b', quote_number: 'Q-b', header_notes: 'Quote B header' };
        let quoteReads = 0;
        mockFrom.mockImplementation((table: string) => buildChain({
          data: table === 'quotes'
            ? (quoteReads++ === 0 ? quoteA : quoteB)
            : table === 'quote_sections'
              ? [fixture.section]
              : table === 'quote_items'
                ? [fixture.item]
                : table === 'customers'
                  ? [QUOTE_FIXTURE_CUSTOMER]
                  : table === 'products'
                    ? [fixture.product]
                    : [],
          error: null,
        }));
        renderQuoteBuilderWithQuoteSwitch(quoteA.id, quoteB.id);
        const a = deferred();
        mockGenerateQuotePdf.mockImplementationOnce(() => a.promise as never);
        fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
        fireEvent.click(screen.getByRole('link', { name: 'Jump to quote B' }));
        await screen.findByDisplayValue('Quote B header');
        await act(async () => { a.resolve(tagged('A')); });
        expect(screen.queryByRole('dialog', { name: 'Preview and send' })).not.toBeInTheDocument();

        // On B, two quick clicks: the first build lands last and must not replace the second.
        const first = deferred();
        mockGenerateQuotePdf.mockImplementationOnce(() => first.promise as never).mockImplementationOnce(() => tagged('B2'));
        const preview = screen.getByRole('button', { name: 'Preview & send' });
        fireEvent.click(preview);
        fireEvent.click(preview);
        const dialog = await screen.findByRole('dialog', { name: 'Preview and send' });
        expect(within(dialog).getByTestId('pdf-preview')).toHaveAttribute('data-tag', 'B2');
        await act(async () => { first.resolve(tagged('B1')); });
        expect(within(dialog).getByTestId('pdf-preview')).toHaveAttribute('data-tag', 'B2');
      });

      it('keeps the last good pages and says so when a rebuild fails, then clears on success', async () => {
        serveAt('draft');
        mockGenerateQuotePdf.mockImplementationOnce(() => tagged('A'));
        const dialog = await openPreview();
        vi.useFakeTimers();
        mockGenerateQuotePdf.mockImplementationOnce(() => Promise.reject(new Error('boom')) as never);
        fireEvent.click(within(dialog).getByRole('button', { name: 'Category' }));
        await advance(200);
        expect(screen.getByText('Preview could not update. Download and email use the columns and totals setting you picked.')).toBeInTheDocument();
        expect(screen.getByTestId('pdf-preview')).toHaveAttribute('data-tag', 'A');

        mockGenerateQuotePdf.mockImplementationOnce(() => tagged('D'));
        fireEvent.click(within(dialog).getByRole('button', { name: 'Container' }));
        await advance(200);
        expect(screen.queryByText(/Preview could not update/)).not.toBeInTheDocument();
        expect(screen.getByTestId('pdf-preview')).toHaveAttribute('data-tag', 'D');
      });
    });

    it('Email to grower is off with a reason when the quote is new, has unsaved changes, or the customer has no email', async () => {
      renderQuoteBuilder();
      let dialog = await openPreview();
      expect(within(dialog).getByRole('button', { name: 'Email to grower' })).toBeDisabled();
      expect(within(dialog).getByRole('button', { name: 'Email to grower' })).toHaveAccessibleDescription('Save the quote before emailing it.');
      expect(within(dialog).getByRole('button', { name: 'Save quote' })).toBeInTheDocument();
      cleanup();

      serveAt('draft');
      await screen.findByRole('heading', { level: 1, name: 'Q-version-test' });
      await waitFor(() => expect(dirtyStates[dirtyStates.length - 1]).toBe(false));
      // A saved, unchanged quote: Email is on and there is nothing to save.
      dialog = await openPreview();
      expect(within(dialog).getByRole('button', { name: 'Email to grower' })).toBeEnabled();
      expect(within(dialog).queryByRole('button', { name: 'Save quote' })).not.toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
      // An edited saved quote: the preview does not open at all (KI-193, Taha 2026-12-11).
      fireEvent.change(screen.getByPlaceholderText(/top of the quote/i), { target: { value: 'Changed' } });
      fireEvent.click(screen.getByRole('button', { name: 'Preview & send' }));
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning', 'You have unsaved changes. Save the quote before previewing it.'));
      expect(screen.queryByRole('dialog', { name: 'Preview and send' })).not.toBeInTheDocument();
      cleanup();

      serveAt('draft', { ...QUOTE_FIXTURE_CUSTOMER, email: null });
      dialog = await openPreview();
      expect(within(dialog).getByText('No email address on file')).toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: 'Email to grower' })).toBeDisabled();
      expect(within(dialog).getByRole('button', { name: 'Email to grower' })).toHaveAccessibleDescription('No email on file for this customer');
      expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('an edited saved quote is saved on the page first; then the preview opens ready to email, with no Save quote', async () => {
      serveAt('draft');
      await screen.findByRole('heading', { level: 1, name: 'Q-version-test' });
      await waitFor(() => expect(dirtyStates[dirtyStates.length - 1]).toBe(false));
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
        ? { data: { status: 'saved', quote_id: 'quote-version-test', row_version: 8, item_ids: {} }, error: null }
        : { data: null, error: null }));
      fireEvent.change(screen.getByPlaceholderText(/top of the quote/i), { target: { value: 'Changed' } });
      fireEvent.click(screen.getByRole('button', { name: 'Preview & send' }));
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning', 'You have unsaved changes. Save the quote before previewing it.'));
      expect(screen.queryByRole('dialog', { name: 'Preview and send' })).not.toBeInTheDocument();

      fireEvent.click(screen.getAllByRole('button', { name: /Save draft/ })[0]);
      await waitFor(() => expect(dirtyStates[dirtyStates.length - 1]).toBe(false));
      const saves = mockRpc.mock.calls.filter(([name]) => name === 'save_quote');
      expect(saves).toHaveLength(1);
      expect(saves[0][1]).toEqual(expect.objectContaining({ p_quote_payload: expect.objectContaining({ header_notes: 'Changed' }) }));
      const dialog = await openPreview();
      await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Email to grower' })).toBeEnabled());
      expect(within(dialog).queryByRole('button', { name: 'Save quote' })).not.toBeInTheDocument();
    });

    it('a new quote saved from the preview opens its saved page and the preview comes back ready to email', async () => {
      const fixture = makeQuoteFixture('draft', 7);
      mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? { ...fixture.quote, customer: QUOTE_FIXTURE_CUSTOMER }
        : table === 'quote_sections' ? [fixture.section] : table === 'quote_items' ? [fixture.item]
          : table === 'products' ? [fixture.product] : table === 'customers' ? [{ ...QUOTE_FIXTURE_CUSTOMER, default_commission_split: { splits: [] } }] : [], error: null }));
      mockRpc.mockImplementation((name: string) => Promise.resolve({ data: name === 'save_quote'
        ? { quote_id: fixture.quote.id, row_version: 7, item_ids: {} }
        : name === 'generate_quote_number' ? 'Q-new-preview' : null, error: null }));
      const router = createMemoryRouter([{ path: '/quotes/new', element: <QuoteBuilder /> },
        { path: '/quotes/:id', element: <QuoteBuilder /> }], { initialEntries: ['/quotes/new'] });
      mockNavigate.mockImplementation((path: string) => { void router.navigate(path); });
      const view = render(<RouterProvider router={router} />);
      try {
        fireEvent.change(await screen.findByRole('combobox', { name: 'Customer' }), { target: { value: 'Farm' } });
        fireEvent.click(await screen.findByRole('option', { name: /Farm/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Add one' }));
        fireEvent.click(screen.getByRole('button', { name: /Select product/i }));
        const picker = await screen.findByPlaceholderText('Search by name, SKU, category, or vendor...');
        fireEvent.click(within(picker.closest('[role="dialog"]') as HTMLElement).getAllByText(fixture.product.product_name).slice(-1)[0]);
        fireEvent.change(screen.getByRole('spinbutton', { name: 'Quantity' }), { target: { value: '2' } });
        const dialog = await openPreview();
        expect(within(dialog).getByRole('button', { name: 'Email to grower' })).toBeDisabled();
        const previewBuildsBeforeSave = mockGenerateQuotePdf.mock.calls.length;

        fireEvent.click(within(dialog).getByRole('button', { name: 'Save quote' }));
        await waitFor(() => expect(router.state.location.pathname).toBe(`/quotes/${fixture.quote.id}`));
        // The saved quote loads (the page shows its skeleton meanwhile), then the preview is back.
        await screen.findByRole('heading', { level: 1, name: fixture.quote.quote_number });
        const reopened = await screen.findByRole('dialog', { name: 'Preview and send' });
        await waitFor(() => expect(within(reopened).getByRole('button', { name: 'Email to grower' })).toBeEnabled());
        expect(within(reopened).queryByRole('button', { name: 'Save quote' })).not.toBeInTheDocument();
        // The preview is rebuilt from the saved quote, so it shows the prices the email will carry.
        await waitFor(() => expect(mockGenerateQuotePdf.mock.calls.length).toBeGreaterThan(previewBuildsBeforeSave));
        expect(mockRpc.mock.calls.filter(([name]) => name === 'save_quote')).toHaveLength(1);
      } finally {
        view.unmount();
        mockNavigate.mockReset();
        router.dispose();
      }
    });

    it('a refused save from Mark as presented on an unchanged saved draft lists why in the preview', async () => {
      const fixture = makeQuoteFixture('draft', 7);
      mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? { ...fixture.quote, customer: QUOTE_FIXTURE_CUSTOMER }
        : table === 'quote_sections' ? [fixture.section] : table === 'customers' ? [QUOTE_FIXTURE_CUSTOMER]
          : table === 'products' ? [fixture.product] : [], error: null }));
      renderQuoteBuilder(fixture.quote.id);
      await screen.findByRole('heading', { level: 1, name: fixture.quote.quote_number });
      const dialog = await openPreview();
      expect(within(dialog).queryByRole('button', { name: 'Save quote' })).not.toBeInTheDocument();

      fireEvent.click(within(dialog).getByRole('button', { name: 'Mark as presented' }));
      // A section left just quoting asks first; go on past that reminder.
      const goOn = screen.queryAllByRole('button', { name: 'Mark as presented' });
      if (goOn.length > 1) fireEvent.click(goOn.at(-1)!);
      const problems = await within(dialog).findByRole('alert', { name: 'Problems to fix before saving' });
      expect(problems).toHaveTextContent('has no products');
      expect(screen.getByRole('dialog', { name: 'Preview and send' })).toBeInTheDocument();
      expect(mockRpc.mock.calls.some(([name]) => name === 'create_quote_version')).toBe(false);
    });

    it('a refused Save quote keeps the preview open and lists why there, each item jumping to its box', async () => {
      mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'customers'
        ? [{ ...QUOTE_FIXTURE_CUSTOMER, default_commission_split: { splits: [] } }] : [], error: null }));
      mockRpc.mockImplementation((name: string) => Promise.resolve({ data: name === 'generate_quote_number' ? 'Q-new-refused' : null, error: null }));
      renderQuoteBuilder();
      fireEvent.change(await screen.findByRole('combobox', { name: 'Customer' }), { target: { value: 'Farm' } });
      fireEvent.click(await screen.findByRole('option', { name: /Farm/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Add one' }));
      const dialog = await openPreview();

      fireEvent.click(within(dialog).getByRole('button', { name: 'Save quote' }));
      const problems = await within(dialog).findByRole('alert', { name: 'Problems to fix before saving' });
      expect(problems).toHaveTextContent('Not saved: fix 1 item.');
      expect(screen.getByRole('dialog', { name: 'Preview and send' })).toBeInTheDocument();
      expect(mockRpc.mock.calls.filter(([name]) => name === 'save_quote')).toHaveLength(0);

      fireEvent.click(within(problems).getAllByRole('button')[0]);
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Preview and send' })).not.toBeInTheDocument());
    });

    it('a new quote saved from the preview keeps the PDF layout picked there', async () => {
      const fixture = makeQuoteFixture('draft', 7);
      const tpl = (id: string, name: string, columns: string[], isDefault: boolean) => ({
        id, template_name: name, columns, is_default: isDefault, is_system: true, created_by: null,
        created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
      });
      const templates = [tpl('tpl-default', 'Standard', ['product', 'qty', 'price_unit', 'total_price'], true),
        tpl('tpl-no-prices', 'No prices', ['product', 'qty'], false)];
      mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? { ...fixture.quote, customer: QUOTE_FIXTURE_CUSTOMER }
        : table === 'quote_sections' ? [fixture.section] : table === 'quote_items' ? [fixture.item]
          : table === 'quote_pdf_templates' ? templates
            : table === 'products' ? [fixture.product] : table === 'customers' ? [{ ...QUOTE_FIXTURE_CUSTOMER, default_commission_split: { splits: [] } }] : [], error: null }));
      mockRpc.mockImplementation((name: string) => Promise.resolve({ data: name === 'save_quote'
        ? { quote_id: fixture.quote.id, row_version: 7, item_ids: {} }
        : name === 'generate_quote_number' ? 'Q-new-layout' : null, error: null }));
      const router = createMemoryRouter([{ path: '/quotes/new', element: <QuoteBuilder /> },
        { path: '/quotes/:id', element: <QuoteBuilder /> }], { initialEntries: ['/quotes/new'] });
      mockNavigate.mockImplementation((path: string) => { void router.navigate(path); });
      const view = render(<RouterProvider router={router} />);
      try {
        fireEvent.change(await screen.findByRole('combobox', { name: 'Customer' }), { target: { value: 'Farm' } });
        fireEvent.click(await screen.findByRole('option', { name: /Farm/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Add one' }));
        fireEvent.click(screen.getByRole('button', { name: /Select product/i }));
        const picker = await screen.findByPlaceholderText('Search by name, SKU, category, or vendor...');
        fireEvent.click(within(picker.closest('[role="dialog"]') as HTMLElement).getAllByText(fixture.product.product_name).slice(-1)[0]);
        fireEvent.change(screen.getByRole('spinbutton', { name: 'Quantity' }), { target: { value: '2' } });
        const dialog = await openPreview();
        fireEvent.click(within(dialog).getByRole('button', { name: /PDF layout/ }));
        fireEvent.click(await screen.findByRole('option', { name: 'No prices' }));
        await waitFor(() => expect(within(dialog).getByRole('button', { name: /PDF layout/ })).toHaveTextContent('No prices'));

        fireEvent.click(within(dialog).getByRole('button', { name: 'Save quote' }));
        await waitFor(() => expect(router.state.location.pathname).toBe(`/quotes/${fixture.quote.id}`));
        await screen.findByRole('heading', { level: 1, name: fixture.quote.quote_number });
        const reopened = await screen.findByRole('dialog', { name: 'Preview and send' });
        await waitFor(() => expect(within(reopened).getByRole('button', { name: 'Email to grower' })).toBeEnabled());
        // The saved page reloads the layouts but keeps the one picked, so the preview and the email leave prices off.
        expect(within(reopened).getByRole('button', { name: /PDF layout/ })).toHaveTextContent('No prices');
        await waitFor(() => expect(mockGenerateQuotePdf).toHaveBeenLastCalledWith(expect.anything(), ['product', 'qty']));
      } finally {
        view.unmount();
        mockNavigate.mockReset();
        router.dispose();
      }
    });

    it('a new quote saved from the preview keeps the built-in Per Acre layout picked there (PR 10)', async () => {
      const fixture = makeQuoteFixture('draft', 7);
      const tpl = (id: string, name: string, columns: string[], isDefault: boolean) => ({
        id, template_name: name, columns, is_default: isDefault, is_system: true, created_by: null,
        created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
      });
      const templates = [tpl('tpl-default', 'Standard', ['product', 'qty', 'price_unit', 'total_price'], true),
        tpl('tpl-no-prices', 'No prices', ['product', 'qty'], false)];
      mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? { ...fixture.quote, customer: QUOTE_FIXTURE_CUSTOMER }
        : table === 'quote_sections' ? [fixture.section] : table === 'quote_items' ? [fixture.item]
          : table === 'quote_pdf_templates' ? templates
            : table === 'products' ? [fixture.product] : table === 'customers' ? [{ ...QUOTE_FIXTURE_CUSTOMER, default_commission_split: { splits: [] } }] : [], error: null }));
      mockRpc.mockImplementation((name: string) => Promise.resolve({ data: name === 'save_quote'
        ? { quote_id: fixture.quote.id, row_version: 7, item_ids: {} }
        : name === 'generate_quote_number' ? 'Q-new-layout' : null, error: null }));
      const router = createMemoryRouter([{ path: '/quotes/new', element: <QuoteBuilder /> },
        { path: '/quotes/:id', element: <QuoteBuilder /> }], { initialEntries: ['/quotes/new'] });
      mockNavigate.mockImplementation((path: string) => { void router.navigate(path); });
      const view = render(<RouterProvider router={router} />);
      try {
        fireEvent.change(await screen.findByRole('combobox', { name: 'Customer' }), { target: { value: 'Farm' } });
        fireEvent.click(await screen.findByRole('option', { name: /Farm/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Add one' }));
        fireEvent.click(screen.getByRole('button', { name: /Select product/i }));
        const picker = await screen.findByPlaceholderText('Search by name, SKU, category, or vendor...');
        fireEvent.click(within(picker.closest('[role="dialog"]') as HTMLElement).getAllByText(fixture.product.product_name).slice(-1)[0]);
        fireEvent.change(screen.getByRole('spinbutton', { name: 'Quantity' }), { target: { value: '2' } });
        const dialog = await openPreview();
        fireEvent.click(within(dialog).getByRole('button', { name: /PDF layout/ }));
        fireEvent.click(await screen.findByRole('option', { name: 'Per Acre' }));
        await waitFor(() => expect(within(dialog).getByRole('button', { name: /PDF layout/ })).toHaveTextContent('Per Acre'));

        fireEvent.click(within(dialog).getByRole('button', { name: 'Save quote' }));
        await waitFor(() => expect(router.state.location.pathname).toBe(`/quotes/${fixture.quote.id}`));
        await screen.findByRole('heading', { level: 1, name: fixture.quote.quote_number });
        const reopened = await screen.findByRole('dialog', { name: 'Preview and send' });
        await waitFor(() => expect(within(reopened).getByRole('button', { name: 'Email to grower' })).toBeEnabled());
        // The saved page reloads the saved layouts but keeps the built-in one picked.
        expect(within(reopened).getByRole('button', { name: /PDF layout/ })).toHaveTextContent('Per Acre');
        await waitFor(() => expect(mockGenerateQuotePdf).toHaveBeenLastCalledWith(expect.anything(), ['product', 'actual_rate', 'acres', 'price_per_acre', 'total_price']));
      } finally {
        view.unmount();
        mockNavigate.mockReset();
        router.dispose();
      }
    });

    it('Per Acre picked while the saved layouts are still loading stays picked when they arrive (PR 10)', async () => {
      const fixture = makeQuoteFixture('draft', 7);
      let releaseLayouts: (value: { data: unknown[]; error: null }) => void = () => undefined;
      const layoutsReply = new Promise<{ data: unknown[]; error: null }>((resolve) => { releaseLayouts = resolve; });
      mockFrom.mockImplementation((table: string) => (table === 'quote_pdf_templates'
        ? { select: () => ({ order: () => layoutsReply }) }
        : buildChain({ data: table === 'products' ? [fixture.product]
          : table === 'customers' ? [{ ...QUOTE_FIXTURE_CUSTOMER, default_commission_split: { splits: [] } }] : [], error: null })));
      mockRpc.mockImplementation((name: string) => Promise.resolve({ data: name === 'generate_quote_number' ? 'Q-slow-layouts' : null, error: null }));
      const router = createMemoryRouter([{ path: '/quotes/new', element: <QuoteBuilder /> }], { initialEntries: ['/quotes/new'] });
      const view = render(<RouterProvider router={router} />);
      try {
        fireEvent.change(await screen.findByRole('combobox', { name: 'Customer' }), { target: { value: 'Farm' } });
        fireEvent.click(await screen.findByRole('option', { name: /Farm/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Add one' }));
        fireEvent.click(screen.getByRole('button', { name: /Select product/i }));
        const picker = await screen.findByPlaceholderText('Search by name, SKU, category, or vendor...');
        fireEvent.click(within(picker.closest('[role="dialog"]') as HTMLElement).getAllByText(fixture.product.product_name).slice(-1)[0]);
        fireEvent.change(screen.getByRole('spinbutton', { name: 'Quantity' }), { target: { value: '2' } });
        const dialog = await openPreview();
        fireEvent.click(within(dialog).getByRole('button', { name: /PDF layout/ }));
        fireEvent.click(await screen.findByRole('option', { name: 'Per Acre' }));
        await waitFor(() => expect(within(dialog).getByRole('button', { name: /PDF layout/ })).toHaveTextContent('Per Acre'));

        await act(async () => {
          releaseLayouts({ data: [{ id: 'tpl-default', template_name: 'Standard', columns: ['product', 'qty', 'total_price'], is_default: true,
            is_system: true, created_by: null, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' }], error: null });
          await layoutsReply;
        });
        expect(within(dialog).getByRole('button', { name: /PDF layout/ })).toHaveTextContent('Per Acre');
      } finally {
        view.unmount();
        router.dispose();
      }
    });

    it('Ctrl+S saves the quote like Save draft, and does nothing with no changes or while a dialog is open', async () => {
      serveAt('draft');
      await screen.findByRole('heading', { level: 1, name: 'Q-version-test' });
      await waitFor(() => expect(dirtyStates[dirtyStates.length - 1]).toBe(false));
      mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
        ? { data: { status: 'saved', quote_id: 'quote-version-test', row_version: 8, item_ids: {} }, error: null }
        : { data: null, error: null }));
      const saveCount = () => mockRpc.mock.calls.filter(([name]) => name === 'save_quote').length;
      const ctrlS = () => act(async () => {
        fireEvent.keyDown(document, { key: 's', ctrlKey: true });
        await new Promise((r) => setTimeout(r, 0));
      });

      await ctrlS();
      expect(saveCount()).toBe(0);

      fireEvent.change(screen.getByPlaceholderText(/top of the quote/i), { target: { value: 'Changed' } });
      // Any open dialog: preview and rollover both refuse an edited saved quote.
      fireEvent.click(screen.getByRole('button', { name: 'Actions for line 1 in Products' }));
      fireEvent.click(screen.getByRole('menuitem', { name: /^Remove line/ }));
      const removeDialog = await screen.findByRole('alertdialog', { name: 'Remove this line?' });
      await ctrlS();
      expect(saveCount()).toBe(0);
      fireEvent.click(within(removeDialog).getByRole('button', { name: 'Keep line' }));

      await ctrlS();
      await waitFor(() => expect(saveCount()).toBe(1));
      await waitFor(() => expect(dirtyStates[dirtyStates.length - 1]).toBe(false));
      expect(mockToast).toHaveBeenCalledWith('success', 'Quote saved as draft');
    });

    it('Mark as presented is enabled only for draft and revised', async () => {
      for (const [status, enabled] of [['draft', true], ['revised', true], ['sent', false]] as const) {
        serveAt(status);
        const dialog = await openPreview();
        const button = within(dialog).getByRole('button', { name: 'Mark as presented' });
        if (enabled) expect(button).toBeEnabled();
        else expect(button).toBeDisabled();
        cleanup();
      }
    });
  });

  // KI-193 (#2182): a duplicated quote or a template draft could be emailed without the save that
  // reprices a never-sent draft and checks its lines. The first send now saves first (today's tier
  // price, the rate/unit and rate/acres checks), and names the prices set by hand before it goes.
  describe('first send of a never-sent draft (KI-193, #2182)', () => {
    type Line = { client_key: string; price_per_unit: number; price_override: number | null };
    /** A never-sent draft (no versions). `todayPrice` is what save_quote stores for a line with no manual price. */
    function serveDraft(itemOverrides: Record<string, unknown>, { todayPrice = 10, status = 'draft' }: { todayPrice?: number | null; status?: 'draft' | 'sent' } = {}) {
      const fixture = makeQuoteFixture(status, 7);
      const product = { ...fixture.product, tier1_price: todayPrice };
      const item = { ...fixture.item, product, ...itemOverrides };
      let rowVersion = 7;
      mockFrom.mockImplementation((table: string) => buildChain({
        data: table === 'quotes' ? { ...fixture.quote, row_version: rowVersion }
          : table === 'quote_sections' ? [fixture.section]
            : table === 'quote_items' ? [item]
              : table === 'customers' ? [QUOTE_FIXTURE_CUSTOMER]
                : table === 'products' ? [product]
                  : table === 'quote_versions' && status === 'sent' ? [{ id: 'v1', version_number: 1, sent_at: '2026-12-01T00:00:00Z', sent_method: 'emailed', snapshot_data: { sections: [] } }]
                    : [],
        error: null,
      }));
      mockRpc.mockImplementation((name: string, args?: unknown) => {
        if (name === 'save_quote') {
          rowVersion = 8;
          const line = (args as { p_sections: Array<{ items: Line[] }> }).p_sections[0].items[0];
          return Promise.resolve({ data: {
            quote_id: fixture.quote.id, row_version: 8,
            item_ids: { [line.client_key]: 'item-1' },
            item_prices: { [line.client_key]: line.price_override ?? todayPrice },
          }, error: null });
        }
        if (name === 'quote_is_rollover_draft') return Promise.resolve({ data: false, error: null });
        if (name === 'create_quote_version') {
          rowVersion = 9;
          return Promise.resolve({ data: { status: 'created', version_number: 1, row_version: 9 }, error: null });
        }
        return Promise.resolve({ data: null, error: null });
      });
      vi.stubGlobal('URL', { ...URL, createObjectURL: vi.fn(() => 'blob:quote'), revokeObjectURL: vi.fn() });
      renderQuoteBuilder(fixture.quote.id);
      return fixture;
    }
    const rpcNames = () => mockRpc.mock.calls.map(([name]) => name);
    async function emailIt() {
      fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
      const dialog = await screen.findByRole('dialog', { name: 'Preview and send' });
      const email = within(dialog).getByRole('button', { name: 'Email to grower' });
      await waitFor(() => expect(email).toBeEnabled());
      fireEvent.click(email);
    }
    const RATE_LINE = { calc_mode: 'rate_acres', actual_rate: 2, rate_unit: 'oz', total_units_needed: null, total_price: null, profit: null, net_margin: null };

    it('KI-193 review: presented asks before saving inherited manual prices', async () => {
      serveDraft({ price_per_unit: 15, price_override: 15, total_price: 30 }, { todayPrice: 12 });
      fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
      const preview = await screen.findByRole('dialog', { name: 'Preview and send' });
      fireEvent.click(within(preview).getByRole('button', { name: 'Mark as presented' }));
      const check = await screen.findByRole('alertdialog', { name: 'Check the prices set by hand' });
      expect(rpcNames()).not.toContain('save_quote');
      fireEvent.click(within(check).getByRole('button', { name: 'Keep prices and mark as presented' }));
      await waitFor(() => expect(rpcNames()).toContain('create_quote_version'));
    });

    it('Mark as presented shows why a rolled-over booking was refused (KI-193, Sol r5 MED)', async () => {
      serveDraft({ price_per_unit: 10, total_price: 20 });
      const served = mockRpc.getMockImplementation()!;
      mockRpc.mockImplementation((name: string, args?: unknown) => (name === 'create_quote_version'
        ? Promise.resolve({ data: null, error: { code: 'P0001', message: "ROLLOVER_SOURCE_CHANGED: Check Atrazine 4L: last season's booking now has 538.77 Gal Firm left, but this booking holds 588.77." } })
        : served(name, args)));
      fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
      const preview = await screen.findByRole('dialog', { name: 'Preview and send' });
      fireEvent.click(within(preview).getByRole('button', { name: 'Mark as presented' }));
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('now has 538.77 Gal Firm left')));
    });

    it('KI-193 review: the price check says "not set" for a product with no tier price, not $0.00', async () => {
      serveDraft({ price_per_unit: 15, price_override: 15, total_price: 30 }, { todayPrice: null });
      fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
      const preview = await screen.findByRole('dialog', { name: 'Preview and send' });
      fireEvent.click(within(preview).getByRole('button', { name: 'Mark as presented' }));
      const check = await screen.findByRole('alertdialog', { name: 'Check the prices set by hand' });
      expect(check).toHaveTextContent('$15.00 (tier 1 price not set)');
    });

    it('KI-193 review: Book and draw all stays off while an email is still saving', async () => {
      serveDraft({ price_per_unit: 10, total_price: 20 }, { todayPrice: 10 });
      await screen.findByRole('button', { name: 'Preview & send' });
      const served = mockRpc.getMockImplementation()!;
      mockRpc.mockImplementation((name: string, args?: unknown) => (name === 'save_quote' ? new Promise(() => {}) : served(name, args)));
      await emailIt();
      await waitFor(() => expect(rpcNames()).toContain('save_quote'));
      const preview = screen.getByRole('dialog', { name: 'Preview and send' });
      fireEvent.click(within(preview).getAllByRole('button', { name: /^close/i })[0]);
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Preview and send' })).not.toBeInTheDocument());
      await openMoreMenu();
      expect(screen.getByRole('menuitem', { name: 'Book and draw all' })).toHaveAttribute('aria-disabled', 'true');
    });

    it('KI-193 review: email uses and retires the quote-specific retry key', async () => {
      serveDraft({}, { status: 'sent' });
      await emailIt();
      await waitFor(() => expect(mockSendEmail).toHaveBeenCalled());
      expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({
        idempotency_key: 'test-idem-key-quote-sent-7-0',
      }));
      expect(mockResetIdempotencyKey).toHaveBeenCalledWith('quote-sent-7');
    });

    it('fixture 1a: a duplicate at an old tier price is saved first; today\'s price stops the send for a reload', async () => {
      // Copied at $10; the catalog is $12 today. save_quote stores $12, so nothing is frozen or emailed at $10.
      serveDraft({ price_per_unit: 10, total_price: 20 }, { todayPrice: 12 });
      await emailIt();
      await waitFor(() => expect(rpcNames()).toContain('save_quote'));
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning', expect.stringContaining('Reload the quote to see the saved prices')));
      expect(rpcNames()).not.toContain('create_quote_version');
      expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('fixture 1b: names a price set by hand before the first send; kept, it survives into the save, version and PDF', async () => {
      // Copied manual price $15 on a product whose tier price is $12 today.
      serveDraft({ price_per_unit: 15, price_override: 15, total_price: 30 }, { todayPrice: 12 });
      await emailIt();
      const check = await screen.findByRole('alertdialog', { name: 'Check the prices set by hand' });
      expect(check).toHaveTextContent('Product: $15.00 (tier 1 price $12.00)');
      expect(rpcNames()).not.toContain('create_quote_version');
      fireEvent.click(within(check).getByRole('button', { name: 'Keep prices and email grower' }));
      await waitFor(() => expect(mockSendEmail).toHaveBeenCalledTimes(1));
      const saved = mockRpc.mock.calls.find(([name]) => name === 'save_quote')![1] as { p_sections: Array<{ items: Line[] }> };
      expect(saved.p_sections[0].items[0]).toEqual(expect.objectContaining({ price_per_unit: 15, price_override: 15 }));
      expect(rpcNames().indexOf('save_quote')).toBeLessThan(rpcNames().indexOf('create_quote_version'));
      expect(mockGenerateQuotePdf).toHaveBeenLastCalledWith(expect.objectContaining({
        sections: [expect.objectContaining({ items: [expect.objectContaining({ price_per_unit: 15 })] })],
      }), expect.anything());
    });

    it('fixture 1b: lists a price set by hand even when it matches the tier price on screen, and locks the quote while it sends', async () => {
      // The tier price on screen was read when the quote opened and may be out of date; the save keeps a manual price.
      serveDraft({ price_per_unit: 12, price_override: 12, total_price: 24 }, { todayPrice: 12 });
      await emailIt();
      const check = await screen.findByRole('alertdialog', { name: 'Check the prices set by hand' });
      expect(check).toHaveTextContent('Product: $12.00 (tier 1 price $12.00)');
      // Luna r1: no edit can slip in between the click and what is saved, frozen and emailed.
      expect(screen.getByPlaceholderText(/top of the quote/i)).toBeDisabled();
      fireEvent.click(within(check).getByRole('button', { name: 'Keep prices and email grower' }));
      await waitFor(() => expect(mockSendEmail).toHaveBeenCalledTimes(1));
    });

    it('fixture 1b: "Let me check" stops the send with nothing saved or frozen', async () => {
      serveDraft({ price_per_unit: 15, price_override: 15, total_price: 30 }, { todayPrice: 12 });
      await emailIt();
      const check = await screen.findByRole('alertdialog', { name: 'Check the prices set by hand' });
      fireEvent.click(within(check).getByRole('button', { name: 'Let me check' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog', { name: 'Check the prices set by hand' })).not.toBeInTheDocument());
      expect(rpcNames()).not.toContain('save_quote');
      expect(rpcNames()).not.toContain('create_quote_version');
      expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('a rolled-over quantity the save stores differently (2 gal -> 2.01 gal) stops the first send for a reload (Sol HIGH, KI-193)', async () => {
      // Rollover copied 2 gal and rounded the acres to 0.67; the save works 0.67 ac x 3 gal/ac out again as 2.01 gal.
      const fixture = serveDraft({ ...RATE_LINE, actual_rate: 3, rate_unit: 'gal', acres: 0.67, total_units_needed: 2, total_price: 20 });
      await screen.findByRole('button', { name: 'Preview & send' });
      const loaded = mockFrom.getMockImplementation()!;
      mockFrom.mockImplementation((table: string) => (table === 'quote_items'
        ? buildChain({ data: [{ ...fixture.item, id: 'item-1', total_units_needed: 2.01, total_price: 20.1 }], error: null })
        : loaded(table)));
      await emailIt();
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning', expect.stringContaining('stored with a different quantity or total than this page shows')));
      expect(rpcNames()).toContain('save_quote');
      expect(rpcNames()).not.toContain('create_quote_version');
      expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('a retry after a failed first freeze freezes with a fresh attempt on the new row version (Sol MED, KI-193)', async () => {
      serveDraft({ price_per_unit: 10, total_price: 20 }, { todayPrice: 10 });
      await screen.findByRole('button', { name: 'Preview & send' });
      const served = mockRpc.getMockImplementation()!;
      let saves = 0;
      let freezes = 0;
      mockRpc.mockImplementation((name: string, args?: unknown) => {
        if (name === 'save_quote') {
          saves += 1;
          return served(name, args).then((r: { data: Record<string, unknown> }) => ({ ...r, data: { ...r.data, row_version: 7 + saves } }));
        }
        if (name === 'create_quote_version') {
          freezes += 1;
          return Promise.resolve(freezes === 1 ? { data: null, error: { message: 'network response lost' } }
            : { data: { status: 'created', version_number: 1, row_version: 13 }, error: null });
        }
        return served(name, args);
      });
      await emailIt();
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'network response lost'));
      // The page then reads as changed (the save installed its ids); the rep saves, then emails again.
      fireEvent.click(screen.getAllByRole('button', { name: /Save draft/ })[0]);
      await waitFor(() => expect(saves).toBe(2));
      const retry = within(screen.getByRole('dialog', { name: 'Preview and send' })).getByRole('button', { name: 'Email to grower' });
      await waitFor(() => expect(retry).toBeEnabled());
      fireEvent.click(retry);
      await waitFor(() => expect(freezes).toBe(2));
      const calls = mockRpc.mock.calls.filter(([name]) => name === 'create_quote_version').map(([, a]) => a as { p_idempotency_key: string; p_expected_row_version: number });
      expect(saves).toBe(3);
      expect(calls[0].p_expected_row_version).toBe(8);
      expect(calls[1].p_expected_row_version).toBe(10);
      expect(calls[1].p_idempotency_key).not.toBe(calls[0].p_idempotency_key);
    });

    // D1 (Taha 2026-12-11): a rolled-over draft skips the pre-send save; a duplicate and a template draft keep it.
    async function emailAsDraftKind(rolledOver: boolean) {
      await screen.findByRole('button', { name: 'Preview & send' });
      const served = mockRpc.getMockImplementation()!;
      mockRpc.mockImplementation((name: string, args?: unknown) => (name === 'quote_is_rollover_draft'
        ? Promise.resolve({ data: rolledOver, error: null }) : served(name, args)));
      await emailIt();
      await waitFor(() => expect(mockSendEmail).toHaveBeenCalledTimes(1));
    }
    it('D1: a rolled-over draft is emailed as rolled over, with no pre-send save', async () => {
      serveDraft({ ...RATE_LINE, actual_rate: 3, rate_unit: 'gal', acres: 0.67, total_units_needed: 2, total_price: 20 });
      await emailAsDraftKind(true);
      expect(mockRpc).toHaveBeenCalledWith('quote_is_rollover_draft', { p_quote_id: 'quote-draft-7' });
      expect(rpcNames()).not.toContain('save_quote');
      expect(rpcNames()).toContain('create_quote_version');
    });
    it('D1: a duplicated draft keeps the pre-send save', async () => {
      serveDraft({ price_per_unit: 10, total_price: 20 }, { todayPrice: 10 });
      await emailAsDraftKind(false);
      expect(rpcNames().indexOf('save_quote')).toBeGreaterThan(-1);
      expect(rpcNames().indexOf('save_quote')).toBeLessThan(rpcNames().indexOf('create_quote_version'));
    });
    it('D1: a template draft keeps the pre-send save', async () => {
      serveDraft({ ...RATE_LINE, acres: 40, total_units_needed: null, total_price: null });
      await emailAsDraftKind(false);
      expect(rpcNames().indexOf('save_quote')).toBeGreaterThan(-1);
      expect(rpcNames().indexOf('save_quote')).toBeLessThan(rpcNames().indexOf('create_quote_version'));
    });

    // Claude review (15 Dec): with the helper missing (rollback, or screen live before the migration), sending still works.
    // KI-193 review MED: a rolled-over draft must never be saved for want of the answer, so the old Email runs (no save).
    it('D1: a missing rollover helper keeps the old Email: no pre-send save, then sent', async () => {
      serveDraft({ ...RATE_LINE, actual_rate: 3, rate_unit: 'gal', acres: 0.67, total_units_needed: 2, total_price: 20 });
      await screen.findByRole('button', { name: 'Preview & send' });
      const served = mockRpc.getMockImplementation()!;
      mockRpc.mockImplementation((name: string, args?: unknown) => (name === 'quote_is_rollover_draft'
        ? Promise.resolve({ data: null, error: { code: 'PGRST202', message: 'Could not find the function public.quote_is_rollover_draft(p_quote_id) in the schema cache' } })
        : served(name, args)));
      await emailIt();
      await waitFor(() => expect(mockSendEmail).toHaveBeenCalledTimes(1));
      expect(rpcNames()).not.toContain('save_quote');
      expect(rpcNames()).toContain('create_quote_version');
    });

    it('KI-193 review: a stored quantity that differs only past the cent (1.004 vs 1.00) still stops the send', async () => {
      const fixture = serveDraft({ calc_mode: 'units_direct', total_units_needed: 1.004, price_per_unit: 10, total_price: 10.04 });
      await screen.findByRole('button', { name: 'Preview & send' });
      const loaded = mockFrom.getMockImplementation()!;
      mockFrom.mockImplementation((table: string) => (table === 'quote_items'
        ? buildChain({ data: [{ ...fixture.item, id: 'item-1', total_units_needed: '1.00', total_price: '10.04' }], error: null })
        : loaded(table)));
      await emailIt();
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning', expect.stringContaining('stored with a different quantity or total than this page shows')));
      expect(rpcNames()).not.toContain('create_quote_version');
      expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('a quote with more lines than one server page holds is checked whole after the save, and goes out', async () => {
      const fixture = serveDraft({});
      const lines = ['item-1', 'item-2', 'item-3'].map((id, i) => ({ ...fixture.item, id, sort_order: i }));
      const loaded = mockFrom.getMockImplementation()!;
      mockFrom.mockImplementation((table: string) => {
        if (table !== 'quote_items') return loaded(table);
        // The server's row cap, at 2 instead of 1,000.
        let range = [0, 1];
        const self: Record<string, unknown> = {};
        for (const name of ['select', 'eq', 'order', 'in']) self[name] = () => self;
        self.range = (from: number, to: number) => { range = [from, Math.min(to, from + 1)]; return self; };
        self.then = (done: (r: unknown) => unknown, failed?: (e: unknown) => unknown) =>
          Promise.resolve({ data: lines.slice(range[0], range[1] + 1), error: null, count: lines.length }).then(done, failed);
        return self;
      });
      const served = mockRpc.getMockImplementation()!;
      mockRpc.mockImplementation((name: string, args?: unknown) => {
        if (name !== 'save_quote') return served(name, args);
        const sent = (args as { p_sections: Array<{ items: Line[] }> }).p_sections.flatMap((section) => section.items);
        return served(name, args).then((r: { data: Record<string, unknown> }) => ({ ...r, data: { ...r.data,
          item_ids: Object.fromEntries(sent.map((line, i) => [line.client_key, lines[i].id])),
          item_prices: Object.fromEntries(sent.map((line) => [line.client_key, 10])),
        } }));
      });
      await emailIt();
      await waitFor(() => expect(mockSendEmail).toHaveBeenCalledTimes(1));
      const saved = mockRpc.mock.calls.find(([name]) => name === 'save_quote')![1] as { p_sections: Array<{ items: Line[] }> };
      expect(saved.p_sections.flatMap((section) => section.items)).toHaveLength(3);
    });

    it('KI-193 review: a save reply missing a sent line stops the send', async () => {
      serveDraft({ price_per_unit: 10, total_price: 20 }, { todayPrice: 10 });
      await screen.findByRole('button', { name: 'Preview & send' });
      const served = mockRpc.getMockImplementation()!;
      mockRpc.mockImplementation((name: string, args?: unknown) => (name === 'save_quote'
        ? served(name, args).then((r: { data: Record<string, unknown> }) => ({ ...r, data: { ...r.data, item_ids: {}, item_prices: {} } }))
        : served(name, args)));
      await emailIt();
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning', expect.stringContaining('stored with a different quantity or total than this page shows')));
      expect(rpcNames()).not.toContain('create_quote_version');
    });

    it('KI-193 review: Email stays off while Mark as presented is still saving', async () => {
      serveDraft({ price_per_unit: 10, total_price: 20 }, { todayPrice: 10 });
      await screen.findByRole('button', { name: 'Preview & send' });
      const served = mockRpc.getMockImplementation()!;
      mockRpc.mockImplementation((name: string, args?: unknown) => (name === 'save_quote' ? new Promise(() => {}) : served(name, args)));
      fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
      const preview = await screen.findByRole('dialog', { name: 'Preview and send' });
      await waitFor(() => expect(within(preview).getByRole('button', { name: 'Email to grower' })).toBeEnabled());
      fireEvent.click(within(preview).getByRole('button', { name: 'Mark as presented' }));
      await waitFor(() => expect(rpcNames()).toContain('save_quote'));
      expect(within(preview).getByRole('button', { name: 'Email to grower' })).toBeDisabled();
    });

    it('fixture 2a: a template line with a rate but no acres is refused: no version, no email', async () => {
      serveDraft({ ...RATE_LINE, acres: null });
      await emailIt();
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Not saved: fix 1 item.'));
      expect(within(screen.getByRole('alert', { name: 'Problems to fix before saving' })).getByText(/has a rate but no acres/)).toBeInTheDocument();
      expect(rpcNames()).not.toContain('create_quote_version');
      expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('fixture 2b: a template line with a rate but no unit is refused: no version, no email', async () => {
      serveDraft({ ...RATE_LINE, rate_unit: null, acres: 40 });
      await emailIt();
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Not saved: fix 1 item.'));
      expect(within(screen.getByRole('alert', { name: 'Problems to fix before saving' })).getByText(/has a rate but no unit/)).toBeInTheDocument();
      expect(rpcNames()).not.toContain('create_quote_version');
      expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('fixture 2c: a valid template draft is saved, then frozen, then emailed', async () => {
      serveDraft({ ...RATE_LINE, acres: 40, price_per_unit: 10 });
      await emailIt();
      await waitFor(() => expect(mockSendEmail).toHaveBeenCalledTimes(1));
      expect(rpcNames().indexOf('save_quote')).toBeGreaterThanOrEqual(0);
      expect(rpcNames().indexOf('save_quote')).toBeLessThan(rpcNames().indexOf('create_quote_version'));
    });

    it('pin: re-emailing an already-sent quote does not save it again (its prices are locked)', async () => {
      serveDraft({}, { status: 'sent' });
      await emailIt();
      await waitFor(() => expect(mockSendEmail).toHaveBeenCalledTimes(1));
      expect(rpcNames()).not.toContain('save_quote');
    });

    it('Preview refuses unsaved changes, as Download PDF does', async () => {
      serveDraft({});
      await screen.findByDisplayValue('Version test header');
      await makeAnEdit('Unsaved preview edit');
      fireEvent.click(await screen.findByRole('button', { name: 'Preview & send' }));
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
        'warning', 'You have unsaved changes. Save the quote before previewing it.',
      ));
      expect(screen.queryByRole('dialog', { name: 'Preview and send' })).not.toBeInTheDocument();
      expect(mockGenerateQuotePdf).not.toHaveBeenCalled();
    });
  });

  // #3409 Sol r5 MED: a second Roll over click while the first is in flight could let a late reply close the
  // wrong dialog. Roll over and the target-season picker stay off until the reply lands.
  it('keeps Roll over and the target season off while a rollover is running', async () => {
    const fixture = makeQuoteFixture('sent', 7);
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? fixture.quote : table === 'quote_sections' ? [fixture.section] : table === 'quote_items' ? [fixture.item] : table === 'customers' ? [QUOTE_FIXTURE_CUSTOMER] : table === 'products' ? [fixture.product] : [], error: null }));
    let finish: (value: unknown) => void = () => {};
    mockRpc.mockImplementation((name: string) => (name === 'rollover_quote_to_season'
      ? new Promise((resolve) => { finish = resolve; })
      : Promise.resolve({ data: null, error: null })));
    renderQuoteBuilder(fixture.quote.id);
    fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Roll over to next season' }));
    const rollOver = await screen.findByRole('button', { name: 'Roll over' });
    fireEvent.click(rollOver);
    await waitFor(() => expect(rollOver).toBeDisabled());
    expect(screen.getByRole('spinbutton', { name: 'Target season' })).toBeDisabled();
    fireEvent.click(rollOver);
    expect(mockRpc.mock.calls.filter(([name]) => name === 'rollover_quote_to_season')).toHaveLength(1);
    finish({ data: { status: 'created', quote_id: 'quote-next', quote_number: 'Q-2028-0001', season: 2028, remainder_rollover: false }, error: null });
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/quotes/quote-next'));
  });
});

// To-Do 10.5: a saved quote whose reads fail says so; it never shows an empty quote
// (whose Save would replace the real lines) or prices at a factor of 1.
describe('QuoteBuilder load failures', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    quoteIdempotencyState.reset();
    quoteIdempotencyHandles.clear();
    sessionStorage.clear();
    dirtyStates.length = 0;
    authState.role = 'admin';
    mockRpc.mockImplementation(() => Promise.resolve({ data: null, error: null }));
  });

  // Serves a saved quote; `fail` names a table whose read fails, and how.
  function serveQuote(
    fixture: ReturnType<typeof makeQuoteFixture>,
    fail: { table?: string; mode?: 'error' | 'nodata' } = {},
  ) {
    mockFrom.mockImplementation((table: string) => {
      if (table === fail.table) {
        return buildChain(fail.mode === 'nodata'
          ? { data: null, error: null }
          : { data: null, error: { message: 'connection reset' } });
      }
      const data = table === 'quotes'
        ? fixture.quote
        : table === 'quote_sections'
          ? [fixture.section]
          : table === 'quote_items'
            ? [fixture.item]
            : table === 'customers'
              ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }]
              : table === 'products'
                ? [fixture.product]
                : [];
      return buildChain({ data, error: null });
    });
  }

  it.each([
    ['quotes', 'error'],
    ['quote_sections', 'nodata'],
    ['quote_items', 'nodata'],
  ] as const)('a first load whose %s read fails (%s) says the quote could not be loaded, with no Save, and Try again opens it', async (table, mode) => {
    const fixture = makeQuoteFixture('draft', 3);
    serveQuote(fixture, { table, mode });
    renderQuoteBuilder(fixture.quote.id);

    expect(await screen.findByText('This quote could not be loaded')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Save draft/ })).not.toBeInTheDocument();

    serveQuote(fixture);
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }));
    expect(await screen.findByRole('button', { name: /Save draft/ })).toBeInTheDocument();
    expect(screen.queryByText('This quote could not be loaded')).not.toBeInTheDocument();
    expect(screen.getAllByText('Q-version-test').length).toBeGreaterThan(0);
  });

  it('a unit-conversion read that answers with no list counts as failed, so lines are not priced at a factor of 1', async () => {
    const fixture = makeQuoteFixture('draft', 3);
    serveQuote(fixture, { table: 'unit_conversions', mode: 'nodata' });
    renderQuoteBuilder(fixture.quote.id);

    await screen.findByRole('button', { name: /Save draft/ });
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Failed to load unit conversions.'));
  });

  it('a failed booking settlement says so instead of hiding the booked / drawn / remaining card', async () => {
    const fixture = makeQuoteFixture('sent', 3);
    serveQuote(fixture);
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'get_booking_settlement'
      ? { data: null, error: { message: 'connection reset' } }
      : { data: null, error: null }));
    renderQuoteBuilder(fixture.quote.id);

    expect(await screen.findByText('The booking settlement could not be loaded')).toBeInTheDocument();

    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'get_booking_settlement'
      ? { data: { found: true, booked_cents: 12345, drawn_cents: 0, remaining_cents: 12345, prepay_remaining_cents: 0, prepay_earmarked_cents: 0, prepay_applied_cents: 0, lines: [] }, error: null }
      : { data: null, error: null }));
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }));
    // "Booked" shows once, in the summary strip (the balance tab holds the per-product table).
    expect(await screen.findAllByText('Booked')).toHaveLength(1);
    expect(screen.queryByText('The booking settlement could not be loaded')).not.toBeInTheDocument();
  });

  // Quote Page Upgrades PR 7: building passes fast (E3, E2, E1, F2).
  describe('building passes (PR 7)', () => {
    type SavedSection = { id: string | null; client_key: string; section_name: string; sort_order: number; confidence: string | null;
      needed_by_date: string | null; timing: string | null; section_notes: string | null;
      items: Array<{ id: string | null; client_key: string; price_per_unit: number; price_override: number | null; current_cost: number;
        total_units_needed: number | null; calc_mode: string; notes: string | null }> };
    const savedSections = () => {
      const call = mockRpc.mock.calls.filter(([name]) => name === 'save_quote').slice(-1)[0];
      return (call?.[1] as { p_sections: SavedSection[] }).p_sections;
    };
    const sectionMenu = async (name: string) => {
      fireEvent.click(await screen.findByRole('button', { name: `Actions for section ${name}` }));
      return screen.getByRole('menu');
    };
    const setUpPasses = (opts: { status?: 'draft' | 'revised'; createdBy?: string; sections?: Array<Record<string, unknown>>;
      items?: Array<Record<string, unknown>>; jobs?: Array<Record<string, unknown>>; role?: string;
      products?: Array<Record<string, unknown>>; save?: () => Promise<unknown>;
      holds?: Array<Record<string, unknown>>; settlement?: Record<string, unknown> } = {}) => {
      authState.role = opts.role ?? 'admin';
      const fixture = makeQuoteFixture(opts.status === 'revised' ? 'sent' : 'draft', 7);
      const quote = { ...fixture.quote, status: opts.status ?? 'draft', created_by: opts.createdBy ?? 'user-1' };
      const section = { ...fixture.section, confidence: 'firm', confidence_set_at_switch_on: true, sort_order: 1,
        section_name: 'Pre-emerge corn', section_notes: 'Before planting', timing: 'pre_plant', needed_by_date: '2027-04-01' };
      const sections = opts.sections ?? [section];
      const items = opts.items ?? [{ ...fixture.item, price_override: 12, price_per_unit: 12, total_price: 24, notes: 'Apply early' }];
      mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? quote
        : table === 'quote_sections' ? sections : table === 'quote_items' ? items
          : table === 'customers' ? [{ ...QUOTE_FIXTURE_CUSTOMER }] : table === 'products' ? (opts.products ?? [fixture.product])
            : table === 'jobs' ? (opts.jobs ?? []) : table === 'inventory_holds' ? (opts.holds ?? [])
              : table === 'unit_conversions' ? [{ id: 'c-gal', unit: 'gal', factor_oz: 128, unit_type: 'liquid', notes: null }] : [], error: null }));
      mockRpc.mockImplementation((name: string) => (name === 'save_quote' && opts.save ? opts.save() : Promise.resolve(name === 'save_quote'
        ? { data: { status: 'saved', quote_id: quote.id, row_version: 8, item_ids: {} }, error: null }
        : { data: name === 'get_quote_versions' ? [] : name === 'get_booking_settlement' ? (opts.settlement ?? null) : null, error: null })));
      renderQuoteBuilder(quote.id);
      return { fixture, quote, section };
    };

    it('offers the nine pass names while keeping free typing', async () => {
      setUpPasses();
      const name = await screen.findByRole('combobox', { name: 'Section name' });
      // Opening lists every suggestion even while the box holds a name (the browser list hid them; Mason 2026-12-15).
      fireEvent.focus(name);
      const options = within(await screen.findByRole('listbox')).getAllByRole('option').map((o) => o.textContent);
      expect(options).toEqual(['Burndown', 'Pre-emerge corn', 'Post-emerge corn', 'Pre-emerge soybean', 'Post-emerge soybean',
        'Fungicide corn', 'Fungicide soybean', 'Side dress', 'Seed treatment']);
      fireEvent.mouseDown(within(screen.getByRole('listbox')).getByRole('option', { name: 'Side dress' }));
      expect(name).toHaveValue('Side dress');
      fireEvent.change(name, { target: { value: 'My own pass' } });
      expect(name).toHaveValue('My own pass');
    });

    it('duplicates a pass at the end at Just quoting and today’s price, and saves it as a new section', async () => {
      // The original line was quoted at cost 5; today's product cost is 6.
      setUpPasses({ items: [{ ...makeQuoteFixture('draft', 7).item, price_override: 12, price_per_unit: 12, total_price: 24, notes: 'Apply early', current_cost: 5, price_unit: 'Qt' }] });
      // The original is marked reviewed; the copy must not carry that.
      fireEvent.click(await screen.findByRole('button', { name: 'Mark reviewed: Pre-emerge corn' }));
      const menu = await sectionMenu('Pre-emerge corn');
      fireEvent.click(within(menu).getByRole('menuitem', { name: /Duplicate section/ }));
      await waitFor(() => expect(screen.getAllByRole<HTMLInputElement>('combobox', { name: 'Section name' }).map((i) => i.value))
        .toEqual(['Pre-emerge corn', 'Pre-emerge corn (copy)']));
      expect(mockToast).toHaveBeenCalledWith('warning', expect.stringContaining('1 price changed'));
      // The copy shows Just quoting; the original keeps Firm.
      const copyCard = screen.getByRole('group', { name: 'Pre-emerge corn (copy)' });
      expect(within(copyCard).getByRole('radio', { name: 'Just quoting' })).toBeChecked();
      expect(within(copyCard).queryByText('Set at switch-on.')).not.toBeInTheDocument();
      fireEvent.click(screen.getAllByRole('button', { name: /Save draft/ })[0]);
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      const [original, copy] = savedSections();
      expect(original).toMatchObject({ id: 'section-1', sort_order: 1, confidence: 'firm', confidence_reviewed: true });
      expect(original.items[0]).toMatchObject({ id: 'item-1', price_per_unit: 12, price_override: 12, current_cost: 5 });
      expect(copy).toMatchObject({ id: null, section_name: 'Pre-emerge corn (copy)', sort_order: 2, confidence: null,
        timing: 'pre_plant', needed_by_date: '2027-04-01', section_notes: 'Before planting' });
      expect(copy).not.toHaveProperty('confidence_reviewed');
      expect(copy.client_key).not.toBe(original.client_key);
      expect(copy.items).toHaveLength(1);
      expect(copy.items[0]).toMatchObject({ id: null, price_per_unit: 10, price_override: null, current_cost: 6,
        calc_mode: 'units_direct', total_units_needed: 2, notes: 'Apply early' });
      expect(copy.items[0].client_key).not.toBe(original.items[0].client_key);
      // A saved "Qt" label on a per-gallon line loads and saves as its quantity unit (#3582); the copy takes the stock unit too.
      expect((original.items[0] as Record<string, unknown>).price_unit).toBe('gal');
      expect((copy.items[0] as Record<string, unknown>).price_unit).toBe(makeQuoteFixture('draft', 7).product.inventory_unit);
      expect(document.activeElement).toHaveValue('Pre-emerge corn (copy)');
    });

    it('a line saved with no price unit and its duplicate both save the stock unit (#3582, Mason 2026-12-14)', async () => {
      setUpPasses({ items: [{ ...makeQuoteFixture('draft', 7).item, price_unit: null }] });
      const menu = await sectionMenu('Pre-emerge corn');
      fireEvent.click(within(menu).getByRole('menuitem', { name: /Duplicate section/ }));
      await waitFor(() => expect(screen.getAllByRole('combobox', { name: 'Section name' })).toHaveLength(2));
      fireEvent.click(screen.getAllByRole('button', { name: /Save draft/ })[0]);
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      const [original, copy] = savedSections();
      expect((original.items[0] as Record<string, unknown>).price_unit).toBe('gal');
      expect((copy.items[0] as Record<string, unknown>).price_unit).toBe(makeQuoteFixture('draft', 7).product.inventory_unit);
    });

    it('two quick Duplicates make two removable copies', async () => {
      setUpPasses();
      for (let i = 0; i < 2; i += 1) {
        const menu = await sectionMenu('Pre-emerge corn');
        fireEvent.click(within(menu).getByRole('menuitem', { name: /Duplicate section/ }));
      }
      await waitFor(() => expect(screen.getAllByRole('combobox', { name: 'Section name' })).toHaveLength(3));
      fireEvent.click(screen.getAllByRole('button', { name: 'Actions for section Pre-emerge corn (copy)' })[0]);
      fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Remove section…' }));
      fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Remove this section?' })).getByRole('button', { name: 'Remove section' }));
      await waitFor(() => expect(screen.getAllByRole('combobox', { name: 'Section name' })).toHaveLength(2));
      fireEvent.click(screen.getAllByRole('button', { name: /Save draft/ })[0]);
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      const saved = savedSections();
      expect(saved.map((s) => s.id)).toEqual(['section-1', null]);
      expect(new Set(saved.flatMap((s) => [s.client_key, ...s.items.map((i) => i.client_key)])).size).toBe(4);
    });

    it('moves a pass and renumbers the order; the ends and a one-section quote disable Move with a reason', async () => {
      const second = { ...makeQuoteFixture('draft', 7).section, id: 'section-2', section_name: 'Burndown', sort_order: 1, confidence: null };
      const first = { ...makeQuoteFixture('draft', 7).section, sort_order: 1, section_name: 'Pre-emerge corn' };
      const item = makeQuoteFixture('draft', 7).item;
      setUpPasses({ sections: [first, second], items: [item, { ...item, id: 'item-2', section_id: 'section-2' }] });
      const menu = await sectionMenu('Pre-emerge corn');
      expect(within(menu).getByRole('menuitem', { name: /Move up/ })).toHaveAttribute('aria-disabled', 'true');
      expect(within(menu).getByText('Already the first section.')).toBeInTheDocument();
      fireEvent.click(within(menu).getByRole('menuitem', { name: /Move down/ }));
      await waitFor(() => expect(screen.getAllByRole<HTMLInputElement>('combobox', { name: 'Section name' }).map((i) => i.value))
        .toEqual(['Burndown', 'Pre-emerge corn']));
      fireEvent.click(screen.getAllByRole('button', { name: /Save draft/ })[0]);
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      expect(savedSections().map((s) => [s.id, s.sort_order])).toEqual([['section-2', 1], ['section-1', 2]]);
    });

    it('on a sent quote no pass moves (Mason, 2026-12-12)', async () => {
      const fx = makeQuoteFixture('sent', 7);
      const second = { ...fx.section, id: 'section-2', section_name: 'Burndown', sort_order: 2, confidence: null };
      const first = { ...fx.section, sort_order: 1, section_name: 'Pre-emerge corn' };
      setUpPasses({ status: 'revised', sections: [first, second], items: [fx.item, { ...fx.item, id: 'item-2', section_id: 'section-2' }] });
      const menu = await sectionMenu('Pre-emerge corn');
      expect(within(menu).getByRole('menuitem', { name: /Move down/ })).toHaveAttribute('aria-disabled', 'true');
      expect(within(menu).getByText('Passes on a sent quote keep their order.')).toBeInTheDocument();
      fireEvent.click(within(menu).getByRole('menuitem', { name: /Move down/ }));
      expect(screen.getAllByRole('button', { name: /^Actions for section /, hidden: true }).map((b) => b.getAttribute('aria-label')))
        .toEqual(['Actions for section Pre-emerge corn', 'Actions for section Burndown']);
    });

    it('removing a pass or a line keeps every survivor’s saved position, so a draw bills the same price (Codex, PR 7)', async () => {
      // Two sent passes share position 1 (older data); a draw takes the tie by id, so renumbering
      // them on Remove would change which sent price the first partial order bills.
      const fx = makeQuoteFixture('sent', 7);
      const first = { ...fx.section, sort_order: 1, section_name: 'Pre-emerge corn' };
      const second = { ...fx.section, id: 'section-2', section_name: 'Burndown', sort_order: 1, confidence: null };
      const lines = [1, 1, 3].map((sort, i) => ({ ...fx.item, id: `item-${i + 2}`, section_id: 'section-2', sort_order: sort }));
      setUpPasses({ status: 'revised', sections: [first, second], items: [{ ...fx.item, sort_order: 1 }, ...lines] });
      const saveButton = async () => (await screen.findAllByRole('button', { name: /Save changes/ }))[0];
      await waitFor(async () => expect(await saveButton()).toHaveAttribute('title', 'No changes to save'));
      // Undoing a new copy alone leaves nothing to save.
      fireEvent.click(within(await sectionMenu('Pre-emerge corn')).getByRole('menuitem', { name: /Duplicate section/ }));
      await waitFor(() => expect(screen.getAllByRole('combobox', { name: 'Section name' })).toHaveLength(3));
      fireEvent.click(within(await sectionMenu('Pre-emerge corn (copy)')).getByRole('menuitem', { name: 'Remove section…' }));
      fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Remove this section?' })).getByRole('button', { name: 'Remove section' }));
      await waitFor(() => expect(screen.getAllByRole('combobox', { name: 'Section name' })).toHaveLength(2));
      await waitFor(async () => expect(await saveButton()).toHaveAttribute('title', 'No changes to save'));
      // A real edit plus removing a tied line: the kept lines and both passes keep their numbers.
      fireEvent.change(screen.getAllByRole('combobox', { name: 'Section name' })[1], { target: { value: 'Burndown early' } });
      fireEvent.click(screen.getByRole('button', { name: 'Actions for line 1 in Burndown early' }));
      fireEvent.click(screen.getByRole('menuitem', { name: /^Remove line/ }));
      fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Remove this line?' })).getByRole('button', { name: 'Remove line' }));
      await waitFor(() => expect(screen.getAllByRole('button', { name: /^Actions for line \d+ in Burndown early/ })).toHaveLength(2));
      fireEvent.click(await saveButton());
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      const saved = savedSections();
      expect(saved.map((s) => [s.id, s.sort_order])).toEqual([['section-1', 1], ['section-2', 1]]);
      expect(saved[1].items.map((i) => [i.id, (i as Record<string, unknown>).sort_order])).toEqual([['item-3', 1], ['item-4', 3]]);
    });

    it('Duplicate counts copied, changed and left-out lines separately; an equal manual price is no change', async () => {
      const fx = makeQuoteFixture('draft', 7);
      // A manual price equal to today's $10, plus two lines of one turned-off product.
      setUpPasses({ items: [{ ...fx.item, price_override: 10 },
        { ...fx.item, id: 'item-off', product_id: 'prod-off', sort_order: 2 }, { ...fx.item, id: 'item-off2', product_id: 'prod-off', sort_order: 3 }] });
      const menu = await sectionMenu('Pre-emerge corn');
      fireEvent.click(within(menu).getByRole('menuitem', { name: /Duplicate section/ }));
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning',
        'Added "Pre-emerge corn (copy)" as Just quoting with 1 product line. 2 lines left out: the product is turned off. Save the quote to keep it.'));
      fireEvent.click(screen.getAllByRole('button', { name: /Save draft/ })[0]);
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      const [original, copy] = savedSections();
      expect(original.items).toHaveLength(3);
      expect(copy.items).toHaveLength(1);
    });

    it('Duplicate of a section whose every product is turned off adds an empty copy that needs a product before Save', async () => {
      const fx = makeQuoteFixture('draft', 7);
      setUpPasses({ items: [{ ...fx.item, product_id: 'prod-off' }, { ...fx.item, id: 'item-2', product_id: 'prod-off', sort_order: 2 }] });
      const menu = await sectionMenu('Pre-emerge corn');
      fireEvent.click(within(menu).getByRole('menuitem', { name: /Duplicate section/ }));
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning',
        'Added "Pre-emerge corn (copy)" as Just quoting with 0 product lines. 2 lines left out: the product is turned off. Add a product to it before you save.'));
      expect(screen.getAllByRole('button', { name: /^Actions for section /, hidden: true })).toHaveLength(2);
      fireEvent.click(screen.getAllByRole('button', { name: /Save draft/ })[0]);
      await waitFor(() => expect(screen.getByRole('region', { name: 'Problems to fix before saving', hidden: true })).toHaveTextContent(
        'Section "Pre-emerge corn (copy)" has no products. Add items or remove the section.'));
      expect(mockRpc).not.toHaveBeenCalledWith('save_quote', expect.anything());
    });

    it('notes above and below the products and line notes travel with a copy and a move; editing the copy leaves the source', async () => {
      const fx = makeQuoteFixture('draft', 7);
      const source = { ...fx.section, sort_order: 1, section_name: 'Pre-emerge corn', section_notes: 'Footer kept', section_header_notes: 'Above the products' };
      setUpPasses({ sections: [source], items: [{ ...fx.item, notes: '' }, { ...fx.item, id: 'item-2', sort_order: 2, notes: 'Own note' }] });
      fireEvent.click(within(await sectionMenu('Pre-emerge corn')).getByRole('menuitem', { name: /Duplicate section/ }));
      const copyCard = await screen.findByRole('group', { name: 'Pre-emerge corn (copy)' });
      const copyNote = within(copyCard).getByLabelText('Note printed above this section');
      expect(copyNote).toHaveValue('Above the products');
      fireEvent.change(copyNote, { target: { value: 'Copy only' } });
      expect(within(screen.getByRole('group', { name: 'Pre-emerge corn' })).getByLabelText('Note printed above this section'))
        .toHaveValue('Above the products');
      fireEvent.click(within(await sectionMenu('Pre-emerge corn (copy)')).getByRole('menuitem', { name: /Move up/ }));
      await waitFor(() => expect(screen.getAllByRole<HTMLInputElement>('combobox', { name: 'Section name' }).map((i) => i.value))
        .toEqual(['Pre-emerge corn (copy)', 'Pre-emerge corn']));
      fireEvent.click(within(screen.getByRole('group', { name: 'Pre-emerge corn (copy)' })).getByRole('button', { name: 'Collapse section' }));
      fireEvent.click(within(screen.getByRole('group', { name: 'Pre-emerge corn (copy)' })).getByRole('button', { name: 'Expand section' }));
      fireEvent.click(screen.getAllByRole('button', { name: /Save draft/ })[0]);
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      const [copy, original] = savedSections() as Array<SavedSection & { section_header_notes: string | null }>;
      expect([copy.id, copy.sort_order, original.id, original.sort_order]).toEqual([null, 1, 'section-1', 2]);
      expect(copy).toMatchObject({ section_header_notes: 'Copy only', section_notes: 'Footer kept' });
      expect(original).toMatchObject({ section_header_notes: 'Above the products', section_notes: 'Footer kept' });
      expect(copy.items.map((i) => i.notes)).toEqual(original.items.map((i) => i.notes));
      expect(original.items.map((i) => i.notes)[1]).toBe('Own note');
    });

    it('a collapsed pass shows its product-line count and common acres; mixed acres show no figure', async () => {
      const fx = makeQuoteFixture('draft', 7);
      const second = { ...fx.section, id: 'section-2', section_name: 'Burndown', sort_order: 2 };
      setUpPasses({ sections: [{ ...fx.section, sort_order: 1, section_name: 'Pre-emerge corn' }, second], items: [
        { ...fx.item, id: 'a1', acres: 120 },
        { ...fx.item, id: 'a2', acres: 120, calc_mode: 'rate_acres', actual_rate: 2, rate_unit: 'gal', total_units_needed: 240, total_price: 2400 },
        { ...fx.item, id: 'b1', section_id: 'section-2', acres: 120 },
        { ...fx.item, id: 'b2', section_id: 'section-2', acres: 90 },
      ] });
      const summary = (text: string) => (_: string, el: Element | null) => el?.tagName === 'SPAN' && el.textContent === text;
      for (const name of ['Pre-emerge corn', 'Burndown']) {
        const card = await screen.findByRole('group', { name });
        expect(within(card).queryByText(/product lines/)).not.toBeInTheDocument();
        fireEvent.click(within(card).getByRole('button', { name: 'Collapse section' }));
      }
      expect(within(screen.getByRole('group', { name: 'Pre-emerge corn' })).getByText(summary('2 product lines · 120 acres'))).toBeInTheDocument();
      expect(within(screen.getByRole('group', { name: 'Burndown' })).getByText(summary('2 product lines'))).toBeInTheDocument();
      // Item 4: the header total is the exact-cents pass total.
      expect(within(screen.getByRole('group', { name: 'Pre-emerge corn' })).getByText('$2,420.00')).toBeInTheDocument();
    });

    it('common acres with an incomplete rate line show "Incomplete line", not a figure', async () => {
      const fx = makeQuoteFixture('draft', 7);
      setUpPasses({ items: [
        { ...fx.item, id: 'a1', acres: 100 },
        { ...fx.item, id: 'a2', acres: 100, calc_mode: 'rate_acres', actual_rate: 2, rate_unit: null, total_units_needed: 0, total_price: 0 },
      ] });
      expect(await screen.findByText('Incomplete line')).toBeInTheDocument();
      expect(screen.queryByText(/per acre for this section/)).not.toBeInTheDocument();
    });

    it('a one-section quote shows Duplicate and a disabled Move, never Remove', async () => {
      setUpPasses();
      const menu = await sectionMenu('Pre-emerge corn');
      expect(within(menu).getByRole('menuitem', { name: /Duplicate section/ })).not.toHaveAttribute('aria-disabled');
      expect(within(menu).getByRole('menuitem', { name: /Move up/ })).toHaveAttribute('aria-disabled', 'true');
      expect(within(menu).getByRole('menuitem', { name: /Move down/ })).toHaveAttribute('aria-disabled', 'true');
      expect(within(menu).queryByRole('menuitem', { name: /Remove section/ })).not.toBeInTheDocument();
    });

    it('locks every section control on another rep’s revised booking, with a reason', async () => {
      setUpPasses({ status: 'revised', createdBy: 'other-user', role: 'sales_rep' });
      expect(await screen.findByRole('combobox', { name: 'Section name' })).toBeDisabled();
      expect(screen.getByRole('button', { name: /Add a section/ })).toBeDisabled();
      expect(screen.getByText("Only the quote's rep or an admin can change sections.", { selector: '#add-section-hint' })).toBeInTheDocument();
      expect(screen.getByLabelText('Acres for this section')).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Fill blank lines' })).toBeDisabled();
      const menu = await sectionMenu('Pre-emerge corn');
      for (const item of [/Duplicate section/, /Move up/, /Move down/]) {
        expect(within(menu).getByRole('menuitem', { name: item })).toHaveAttribute('aria-disabled', 'true');
      }
      expect(within(menu).getAllByText("Only the quote's rep or an admin can change sections.")).toHaveLength(3);
    });

    it('Move up and Move down on a product change its place in the section, and Save keeps the new order (Mason 2026-12-17)', async () => {
      const fx = makeQuoteFixture('draft', 7);
      const section = { ...fx.section, sort_order: 1, section_name: 'Burndown' };
      setUpPasses({ sections: [section], items: ['First', 'Second', 'Third'].map((notes, i) => ({ ...fx.item, id: `item-${i + 1}`, sort_order: i + 1, notes })) });
      const lineMenu = async (n: number) => {
        fireEvent.click(await screen.findByRole('button', { name: `Actions for line ${n} in Burndown` }));
        return screen.getByRole('menu');
      };
      let menu = await lineMenu(1);
      expect(within(menu).getByRole('menuitem', { name: /Move up/ })).toHaveAttribute('aria-disabled', 'true');
      expect(within(menu).getByText('Already the first product.')).toBeInTheDocument();
      fireEvent.click(within(menu).getByRole('menuitem', { name: /Move down/ }));
      await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
      menu = await lineMenu(3);
      fireEvent.click(within(menu).getByRole('menuitem', { name: /Move up/ }));
      await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
      fireEvent.click(screen.getAllByRole('button', { name: /Save draft/ })[0]);
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      const saved = savedSections()[0].items as unknown as Array<{ notes: string; sort_order: number }>;
      expect([...saved].sort((a, b) => a.sort_order - b.sort_order).map((i) => i.notes)).toEqual(['Second', 'Third', 'First']);
    });

    it('a live job keeps its section in place and its acres frozen; Duplicate still appends after it', async () => {
      const fixture = makeQuoteFixture('draft', 7);
      const top = { ...fixture.section, id: 'section-0', section_name: 'Burndown', sort_order: 1, confidence: null };
      const jobbed = { ...fixture.section, sort_order: 2, section_name: 'Pre-emerge corn' };
      const job = { id: 'job-7', job_number: 'J-7', status: 'scheduled', quote_section_id: jobbed.id };
      setUpPasses({ sections: [top, jobbed], items: [{ ...fixture.item, section_id: 'section-0', id: 'item-0' }, fixture.item], jobs: [job] });
      await screen.findByText(/Job J-7 was scheduled from this section/);
      let menu = await sectionMenu('Burndown');
      expect(within(menu).getByRole('menuitem', { name: /Move down/ })).toHaveAttribute('aria-disabled', 'true');
      expect(within(menu).getByText('Cannot move past a section with a scheduled job.')).toBeInTheDocument();
      fireEvent.keyDown(menu, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
      menu = await sectionMenu('Pre-emerge corn');
      expect(within(menu).getByRole('menuitem', { name: /Move up/ })).toHaveAttribute('aria-disabled', 'true');
      expect(within(menu).getByText('A section with a scheduled job keeps its place.')).toBeInTheDocument();
      fireEvent.click(within(menu).getByRole('menuitem', { name: /Duplicate section/ }));
      await waitFor(() => expect(screen.getAllByRole<HTMLInputElement>('combobox', { name: 'Section name' }).map((i) => i.value))
        .toEqual(['Burndown', 'Pre-emerge corn', 'Pre-emerge corn (copy)']));
      const jobCard = screen.getByRole('group', { name: 'Pre-emerge corn' });
      expect(within(jobCard).getByLabelText('Acres for this section')).toBeDisabled();
      expect(within(jobCard).getByText('A scheduled job keeps these acres.')).toBeInTheDocument();
      expect(within(screen.getByRole('group', { name: 'Pre-emerge corn (copy)' })).queryByText(/Job J-7/)).not.toBeInTheDocument();
      fireEvent.click(screen.getAllByRole('button', { name: /Save draft/ })[0]);
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      expect(savedSections().map((s) => [s.id, s.sort_order, s.confidence])).toEqual([['section-0', 1, null], ['section-1', 2, 'maybe'], [null, 3, null]]);
    });

    // Quote Page Upgrades PR 1 (B3): Remove section asks first, names the section and its lines, and Keep loses nothing.
    it('Remove section asks with the name and line count; Keep section keeps it, and an untouched new section goes at once', async () => {
      const fixture = makeQuoteFixture('draft', 7);
      const second = { ...fixture.section, id: 'section-2', section_name: 'Burndown', sort_order: 2, confidence: null };
      setUpPasses({ sections: [{ ...fixture.section, section_name: 'Pre-emerge corn' }, second],
        items: [fixture.item, { ...fixture.item, id: 'item-2' }, { ...fixture.item, id: 'item-3', section_id: 'section-2' }] });
      const names = () => screen.getAllByRole<HTMLInputElement>('combobox', { name: 'Section name' }).map((i) => i.value);
      await waitFor(() => expect(names()).toEqual(['Pre-emerge corn', 'Burndown']));
      fireEvent.click(within(await sectionMenu('Pre-emerge corn')).getByRole('menuitem', { name: 'Remove section…' }));
      let dialog = await screen.findByRole('alertdialog', { name: 'Remove this section?' });
      expect(within(dialog).getByText('Remove section "Pre-emerge corn" and its 2 lines?')).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Keep section' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
      expect(names()).toEqual(['Pre-emerge corn', 'Burndown']);
      expect(screen.getAllByRole('button', { name: /^Actions for line \d+ in Pre-emerge corn/ })).toHaveLength(2);
      // A draft says nothing about a booking.
      fireEvent.click(within(await sectionMenu('Pre-emerge corn')).getByRole('menuitem', { name: 'Remove section…' }));
      dialog = await screen.findByRole('alertdialog', { name: 'Remove this section?' });
      expect(within(dialog).queryByText(/booked/)).not.toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Remove section' }));
      await waitFor(() => expect(names()).toEqual(['Burndown']));
      // A new section nobody touched goes without a question, as a blank line does.
      fireEvent.click(screen.getByRole('button', { name: /Add a section/ }));
      await waitFor(() => expect(names()).toEqual(['Burndown', 'Section 2']));
      fireEvent.click(within(await sectionMenu('Section 2')).getByRole('menuitem', { name: 'Remove section' }));
      await waitFor(() => expect(names()).toEqual(['Burndown']));
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      // Keeping its default name but picking a level is a change: it asks.
      fireEvent.click(screen.getByRole('button', { name: /Add a section/ }));
      await waitFor(() => expect(names()).toEqual(['Burndown', 'Section 2']));
      fireEvent.click(within(screen.getByRole('group', { name: 'Section 2' })).getByRole('radio', { name: 'Maybe' }));
      fireEvent.click(within(await sectionMenu('Section 2')).getByRole('menuitem', { name: 'Remove section…' }));
      expect(within(await screen.findByRole('alertdialog', { name: 'Remove this section?' })).getByText('Remove section "Section 2"?')).toBeInTheDocument();
    });

    it('Remove section re-checks on confirm: a save that started after the question keeps the section', async () => {
      const fixture = makeQuoteFixture('draft', 7);
      const second = { ...fixture.section, id: 'section-2', section_name: 'Burndown', sort_order: 2, confidence: null };
      setUpPasses({ sections: [{ ...fixture.section, section_name: 'Pre-emerge corn' }, second],
        items: [fixture.item, { ...fixture.item, id: 'item-3', section_id: 'section-2' }], save: () => new Promise(() => {}) });
      fireEvent.click(within(await sectionMenu('Pre-emerge corn')).getByRole('menuitem', { name: 'Remove section…' }));
      const dialog = await screen.findByRole('alertdialog', { name: 'Remove this section?' });
      fireEvent.change(screen.getAllByRole('combobox', { name: 'Section name' })[1], { target: { value: 'Burndown early' } });
      fireEvent.click(screen.getAllByRole('button', { name: /Save draft/ })[0]);
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      fireEvent.click(within(dialog).getByRole('button', { name: 'Remove section' }));
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning', 'Wait for the save to finish.'));
      expect(screen.getAllByRole<HTMLInputElement>('combobox', { name: 'Section name' }).map((i) => i.value)).toEqual(['Pre-emerge corn', 'Burndown early']);
    });

    it('a live job greys out Remove section with the job named (save_quote refuses SECTION_HAS_JOB)', async () => {
      const fixture = makeQuoteFixture('draft', 7);
      const top = { ...fixture.section, id: 'section-0', section_name: 'Burndown', sort_order: 1, confidence: null };
      const jobbed = { ...fixture.section, sort_order: 2, section_name: 'Pre-emerge corn' };
      const job = { id: 'job-7', job_number: 'J-7', status: 'scheduled', quote_section_id: jobbed.id };
      setUpPasses({ sections: [top, jobbed], items: [{ ...fixture.item, section_id: 'section-0', id: 'item-0' }, fixture.item], jobs: [job] });
      await screen.findByText(/Job J-7 was scheduled from this section/);
      const menu = await sectionMenu('Pre-emerge corn');
      const remove = within(menu).getByRole('menuitem', { name: /Remove section/ });
      expect(remove).toHaveAttribute('aria-disabled', 'true');
      expect(within(menu).getByText('Job J-7 was scheduled from this section, so it stays on this quote.')).toBeInTheDocument();
      fireEvent.click(remove);
      fireEvent.keyDown(menu, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      expect(screen.getAllByRole('combobox', { name: 'Section name' })).toHaveLength(2);
    });

    it('a saved Firm section of a booked quote says Save takes it off the booking and lets go of held stock', async () => {
      const fixture = makeQuoteFixture('sent', 7);
      const second = { ...fixture.section, id: 'section-2', section_name: 'Burndown', sort_order: 2, confidence: 'maybe' };
      setUpPasses({ status: 'revised', sections: [{ ...fixture.section, section_name: 'Pre-emerge corn', confidence: 'firm' }, second],
        items: [fixture.item, { ...fixture.item, id: 'item-3', section_id: 'section-2' }],
        holds: [{ product_id: fixture.item.product_id, quantity: 2, expires_at: null }] });
      // #3662: the clause needs stock held now; wait for the holds read the section card shows.
      await within(await screen.findByRole('group', { name: 'Pre-emerge corn' })).findByText(/Held for this booking/);
      fireEvent.click(within(await sectionMenu('Pre-emerge corn')).getByRole('menuitem', { name: 'Remove section…' }));
      let dialog = await screen.findByRole('alertdialog', { name: 'Remove this section?' });
      expect(within(dialog).getByText(/^Remove section "Pre-emerge corn" and its 1 line\? This quote is booked\. Saving takes these lines off the grower's booking and lets go of the stock held for it\. If some was already drawn, Save may refuse and say why\.$/)).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Keep section' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
      // A Maybe section holds no stock, so it does not mention any.
      fireEvent.click(within(await sectionMenu('Burndown')).getByRole('menuitem', { name: 'Remove section…' }));
      dialog = await screen.findByRole('alertdialog', { name: 'Remove this section?' });
      expect(within(dialog).getByText(/This quote is booked\./)).toBeInTheDocument();
      expect(within(dialog).queryByText(/stock/)).not.toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Keep section' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
      // The clause follows the SAVED level: switching Firm to Maybe on screen still holds the stock until Save.
      fireEvent.click(within(screen.getByRole('group', { name: 'Pre-emerge corn' })).getByRole('radio', { name: 'Maybe' }));
      fireEvent.click(within(await sectionMenu('Pre-emerge corn')).getByRole('menuitem', { name: 'Remove section…' }));
      dialog = await screen.findByRole('alertdialog', { name: 'Remove this section?' });
      expect(within(dialog).getByText(/lets go of the stock held for it/)).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Keep section' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
      // A section added since the quote was booked is not on the booking yet.
      fireEvent.click(screen.getByRole('button', { name: /Add a section/ }));
      fireEvent.change(screen.getAllByRole('combobox', { name: 'Section name' }).at(-1)!, { target: { value: 'Side dress' } });
      fireEvent.click(within(await sectionMenu('Side dress')).getByRole('menuitem', { name: 'Remove section…' }));
      dialog = await screen.findByRole('alertdialog', { name: 'Remove this section?' });
      expect(within(dialog).getByText('Remove section "Side dress"?')).toBeInTheDocument();
    });

    // #3662: a Firm section with nothing held right now (holds lapsed or released) does not promise to let go of stock.
    it('a saved Firm section with no stock held now leaves out the held-stock clause', async () => {
      const fixture = makeQuoteFixture('sent', 7);
      const second = { ...fixture.section, id: 'section-2', section_name: 'Burndown', sort_order: 2, confidence: 'maybe' };
      setUpPasses({ status: 'revised', sections: [{ ...fixture.section, section_name: 'Pre-emerge corn', confidence: 'firm' }, second],
        items: [fixture.item, { ...fixture.item, id: 'item-3', section_id: 'section-2' }] });
      fireEvent.click(within(await sectionMenu('Pre-emerge corn')).getByRole('menuitem', { name: 'Remove section…' }));
      const dialog = await screen.findByRole('alertdialog', { name: 'Remove this section?' });
      expect(within(dialog).getByText(/This quote is booked\. Saving takes these lines off the grower's booking\. If some/)).toBeInTheDocument();
      expect(within(dialog).queryByText(/stock/)).not.toBeInTheDocument();
    });

    // #3662 (Mason, 2026-12-13): Remove is greyed out up front when the other sections no longer cover what was drawn.
    const drawnSettlement = (drawn: number) => ({ success: true, found: true, quote_id: makeQuoteFixture('sent', 7).quote.id,
      booked_cents: 0, drawn_cents: 0, remaining_cents: 0, prepay_remaining_cents: 0, prepay_earmarked_cents: 0, prepay_applied_cents: 0,
      lines: [{ product_id: 'product-1', product_name: 'Product', booked_qty: 4, drawn_qty: drawn, remaining_qty: 0, locked_price: 10, booked_cents: 0, drawn_cents: 0, remaining_cents: 0 }] });
    const drawnSections = () => {
      const fixture = makeQuoteFixture('sent', 7);
      return {
        sections: [{ ...fixture.section, section_name: 'Pre-emerge corn', confidence: 'maybe' },
          { ...fixture.section, id: 'section-2', section_name: 'Burndown', sort_order: 2, confidence: 'maybe' }],
        items: [fixture.item, { ...fixture.item, id: 'item-3', section_id: 'section-2' }],
      };
    };

    it('greys out Remove section when the other sections would book less than was drawn, naming product and amount', async () => {
      // Each section books 2 gal; 3 gal was drawn, so neither section can go.
      setUpPasses({ status: 'revised', ...drawnSections(), settlement: drawnSettlement(3) });
      const reason = '3 gal of Product was already drawn from this booking, so this section stays.';
      const menu = await sectionMenu('Pre-emerge corn');
      // A greyed-out item opens no question, so it shows no dots.
      await waitFor(() => expect(within(menu).getByRole('menuitem', { name: 'Remove section' })).toHaveAttribute('aria-disabled', 'true'));
      expect(within(menu).getByText(reason)).toBeInTheDocument();
      fireEvent.click(within(menu).getByRole('menuitem', { name: /Remove section/ }));
      fireEvent.keyDown(menu, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      expect(screen.getAllByRole('combobox', { name: 'Section name' })).toHaveLength(2);
    });

    it('keeps Remove section allowed when another section still covers what was drawn', async () => {
      // 2 gal drawn; the other section's 2 gal covers it.
      setUpPasses({ status: 'revised', ...drawnSections(), settlement: drawnSettlement(2) });
      // The balance has loaded (the summary strip shows it), so the rule has run.
      await screen.findAllByText('Left to draw');
      const menu = await sectionMenu('Pre-emerge corn');
      expect(within(menu).getByRole('menuitem', { name: 'Remove section…' })).not.toHaveAttribute('aria-disabled');
      fireEvent.click(within(menu).getByRole('menuitem', { name: 'Remove section…' }));
      const dialog = await screen.findByRole('alertdialog', { name: 'Remove this section?' });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Remove section' }));
      await waitFor(() => expect(screen.getAllByRole<HTMLInputElement>('combobox', { name: 'Section name' }).map((i) => i.value)).toEqual(['Burndown']));
    });

    it('does not block while the booking balance is unknown; Save stays the backstop', async () => {
      setUpPasses({ status: 'revised', ...drawnSections(), settlement: undefined });
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('get_booking_settlement', expect.anything()));
      const menu = await sectionMenu('Pre-emerge corn');
      expect(within(menu).getByRole('menuitem', { name: 'Remove section…' })).not.toHaveAttribute('aria-disabled');
      fireEvent.click(within(menu).getByRole('menuitem', { name: 'Remove section…' }));
      expect(within(await screen.findByRole('alertdialog', { name: 'Remove this section?' })).getByText(/Save may refuse and say why\./)).toBeInTheDocument();
    });

    it('after a removal, keyboard focus moves to the neighbouring section card', async () => {
      const fixture = makeQuoteFixture('draft', 7);
      const second = { ...fixture.section, id: 'section-2', section_name: 'Burndown', sort_order: 2, confidence: null };
      setUpPasses({ sections: [{ ...fixture.section, section_name: 'Pre-emerge corn' }, second],
        items: [fixture.item, { ...fixture.item, id: 'item-3', section_id: 'section-2' }] });
      fireEvent.click(within(await sectionMenu('Pre-emerge corn')).getByRole('menuitem', { name: 'Remove section…' }));
      fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Remove this section?' })).getByRole('button', { name: 'Remove section' }));
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('group', { name: 'Burndown' })));
    });

    // Quote Page Upgrades PR 1 (B4): the template and the rollover copy the SAVED quote.
    it('Save as template and Roll over are greyed out with unsaved edits, and refuse when pressed after an edit', async () => {
      setUpPasses();
      const more = async () => {
        fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
        return screen.getByRole('menu');
      };
      // Clean: both open. The edit below happens with the dialog open, so the press itself must check.
      fireEvent.click(within(await more()).getByRole('menuitem', { name: 'Save as template' }));
      fireEvent.change(await screen.findByPlaceholderText('e.g., 2026 Soybean Program'), { target: { value: 'Corn program' } });
      fireEvent.change(screen.getAllByRole('combobox', { name: 'Section name' })[0], { target: { value: 'Edited pass' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save template' }));
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning', 'Save first. Your unsaved changes would be left out.'));
      expect(mockRpc).not.toHaveBeenCalledWith('save_quote_template', expect.anything());
      // The dialog closes so the rep can reach Save.
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Save template' })).not.toBeInTheDocument());
      const menu = await more();
      for (const name of ['Save as template', 'Roll over to next season']) {
        expect(within(menu).getByRole('menuitem', { name: new RegExp(name) })).toHaveAttribute('aria-disabled', 'true');
      }
      expect(within(menu).getAllByText('Save first. Your unsaved changes would be left out.')).toHaveLength(2);
    });

    it('Roll over refuses while a save is in flight, and runs once the save lands', async () => {
      let finishSave: (value: unknown) => void = () => {};
      const { quote } = setUpPasses({ save: () => new Promise((resolve) => { finishSave = resolve; }) });
      const base = mockRpc.getMockImplementation()!;
      mockRpc.mockImplementation((name: string, args?: unknown) => (name === 'rollover_quote_to_season'
        ? Promise.resolve({ data: { quote_id: 'quote-rolled', quote_number: 'Q-2028-0009', season: 2028, remainder_rollover: false }, error: null })
        : base(name, args)));
      const openRollover = async () => {
        fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
        fireEvent.click(screen.getByRole('menuitem', { name: 'Roll over to next season' }));
        return screen.findByRole('button', { name: 'Roll over' });
      };
      await openRollover();
      fireEvent.change(screen.getAllByRole('combobox', { name: 'Section name' })[0], { target: { value: 'Edited pass' } });
      fireEvent.click(screen.getAllByRole('button', { name: /Save draft/ })[0]);
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      fireEvent.click(screen.getByRole('button', { name: 'Roll over' }));
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning', 'Wait for the save to finish.'));
      expect(mockRpc).not.toHaveBeenCalledWith('rollover_quote_to_season', expect.anything());
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Roll over' })).not.toBeInTheDocument());
      // While it saves, the menu says so.
      fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
      expect(screen.getByRole('menuitem', { name: /Save as template/ })).toHaveAttribute('aria-disabled', 'true');
      expect(within(screen.getByRole('menu')).getAllByText('Wait for the save to finish.')).toHaveLength(2);
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
      await act(async () => { finishSave({ data: { status: 'saved', quote_id: quote.id, row_version: 8, item_ids: {} }, error: null }); });
      await waitFor(() => expect(screen.getAllByRole('button', { name: /Save draft/ })[0]).toHaveAttribute('title', 'No changes to save'));
      fireEvent.click(await openRollover());
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('rollover_quote_to_season', expect.objectContaining({ p_quote_id: quote.id })));
    });

    it('a cancelled job does not freeze its section', async () => {
      const fixture = makeQuoteFixture('draft', 7);
      const top = { ...fixture.section, id: 'section-0', section_name: 'Burndown', sort_order: 1, confidence: null };
      const jobbed = { ...fixture.section, sort_order: 2, section_name: 'Pre-emerge corn' };
      const job = { id: 'job-8', job_number: 'J-8', status: 'cancelled', quote_section_id: jobbed.id };
      setUpPasses({ sections: [top, jobbed], items: [{ ...fixture.item, section_id: 'section-0', id: 'item-0' }, fixture.item], jobs: [job] });
      const menu = await sectionMenu('Burndown');
      expect(within(menu).getByRole('menuitem', { name: /Move down/ })).not.toHaveAttribute('aria-disabled');
      fireEvent.keyDown(menu, { key: 'Escape' });
      expect(within(screen.getByRole('group', { name: 'Pre-emerge corn' })).getByLabelText('Acres for this section')).toBeEnabled();
      // PR 1: save_quote still refuses dropping a section any job came from, cancelled too (SECTION_HAS_JOB).
      await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
      const jobMenu = await sectionMenu('Pre-emerge corn');
      expect(within(jobMenu).getByRole('menuitem', { name: /Remove section/ })).toHaveAttribute('aria-disabled', 'true');
      expect(within(jobMenu).getByText('Job J-8 was scheduled from this section, so it stays on this quote.')).toBeInTheDocument();
    });

    it('a cancelled job listed after a live one does not unlock the section (Sol, #4130)', async () => {
      const fixture = makeQuoteFixture('draft', 7);
      const jobs = ['scheduled', 'cancelled'].map((status, i) => ({ id: `job-${i}`, job_number: `J-${i}`, status, quote_section_id: fixture.section.id }));
      setUpPasses({ sections: [fixture.section], items: [fixture.item, { ...fixture.item, id: 'item-2' }], jobs });
      expect(await screen.findByRole('button', { name: 'Job J-0' })).toBeInTheDocument();
      expect(screen.getByLabelText('Acres for this section')).toBeDisabled();
    });

    it('locks the section controls while a save runs', async () => {
      setUpPasses({ save: () => new Promise(() => {}) });
      fireEvent.change(await screen.findByRole('combobox', { name: 'Section name' }), { target: { value: 'Renamed' } });
      fireEvent.click(screen.getAllByRole('button', { name: /Save draft/ })[0]);
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
      expect(screen.getByRole('button', { name: 'Actions for section Renamed' })).toBeDisabled();
      expect(screen.getByRole('button', { name: /Add a section/ })).toBeDisabled();
      expect(screen.getByText('Wait for the save to finish.', { selector: '#add-section-hint' })).toBeInTheDocument();
      expect(screen.getByLabelText('Acres for this section')).toBeDisabled();
    });

    it('typing in the section Acres box alone leaves the quote unchanged', async () => {
      setUpPasses();
      fireEvent.change(await screen.findByLabelText('Acres for this section'), { target: { value: '50' } });
      expect(screen.getAllByRole('button', { name: /Save draft/ })[0]).toBeDisabled();
    });

    it('hides $/acre while a line shows the missing tier price warning', async () => {
      const fixture = makeQuoteFixture('draft', 7);
      const unpriced = { ...fixture.product, id: 'product-2', product_name: 'Unpriced', tier1_price: null };
      setUpPasses({ products: [fixture.product, unpriced], items: [
        // Hand-typed lines count at their rate $/acre (Mason, 2026-12-14): 0.02 gal/acre.
        { ...fixture.item, id: 'a1', acres: 100, current_cost: 4.75, actual_rate: 0.02, rate_unit: 'gal', price_per_acre: 0.2 },
        { ...fixture.item, id: 'a2', product_id: 'product-2', product: unpriced, acres: 100, price_per_unit: 0, total_price: 0, total_units_needed: 2, actual_rate: 0.02, rate_unit: 'gal' },
      ] });
      expect(await screen.findByText('No tier 1 price. Type one.')).toBeInTheDocument();
      expect(screen.queryByText(/per acre for this section/)).not.toBeInTheDocument();
      fireEvent.change(screen.getAllByRole('spinbutton', { name: 'Price per unit' })[1], { target: { value: '5' } });
      // $20 + $10 over 100 acres: selling price, never the 4.75 cost.
      expect(await screen.findByText('$0.30 per acre for this section')).toBeInTheDocument();
    });

    it('shows each pass’s selling $/acre while building, even with unequal acres, and nothing in Customer view', async () => {
      const fixture = makeQuoteFixture('draft', 7);
      const second = { ...fixture.section, id: 'section-2', section_name: 'Burndown', sort_order: 2 };
      setUpPasses({ sections: [{ ...fixture.section, sort_order: 1, section_name: 'Pre-emerge corn' }, second], items: [
        // Hand-typed lines add their rate $/acre: $10.00 + $2.35.
        { ...fixture.item, id: 'a1', acres: 100, total_units_needed: 100, total_price: 1000.01, actual_rate: 1, rate_unit: 'gal', price_per_acre: 10 },
        { ...fixture.item, id: 'a2', acres: 100, total_units_needed: 23.45, total_price: 234.55, actual_rate: 0.235, rate_unit: 'gal', price_per_acre: 2.35 },
        { ...fixture.item, id: 'b1', section_id: 'section-2', acres: 100, total_units_needed: 100, total_price: 1000.01, actual_rate: 1, rate_unit: 'gal' },
        { ...fixture.item, id: 'b2', section_id: 'section-2', acres: 90, total_units_needed: 90, total_price: 900.01, actual_rate: 1, rate_unit: 'gal' },
      ] });
      expect(await screen.findByText('$12.35 per acre for this section')).toBeInTheDocument();
      // 100 and 90 acres still get a figure from price x rate (Mason 2026-12-15); "Mixed acres" is gone.
      expect(screen.getAllByText(/per acre for this section/)).toHaveLength(2);
      expect(screen.queryByText('Mixed acres')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: /Customer view/ }));
      expect(await screen.findByText(/^Customer view: cost/)).toBeInTheDocument();
      expect(screen.queryByText(/per acre for this section/)).not.toBeInTheDocument();
      expect(screen.queryByText('Mixed acres')).not.toBeInTheDocument();
    });
  });
});

// USE-2 sheet 3.4: each line shows its product's label adjuvants; never blocks, never saved.
describe('QuoteBuilder label adjuvants', () => {
  const FOUR = [
    { kind: 'required', adjuvant_types: ['HS-MSO', 'MSO', 'COC'], preferred: 'HS-MSO' },
    { kind: 'required', adjuvant_types: ['AMS'], when: 'hard water', note: '8.5 lb per 100 gal' },
    { kind: 'recommended', adjuvant_types: ['Drift reduction'] },
    { kind: 'do_not_use', adjuvant_types: ['UAN', 'NIS'] },
  ];
  const row = (n: string, list: unknown) => ({ epa_registration: n, registration_status: 'active', cancelled_on: null, label_url: null, label_adjuvants: list, registration_version: 1 });

  beforeEach(() => {
    vi.clearAllMocks();
    quoteIdempotencyState.reset();
    quoteIdempotencyHandles.clear();
    sessionStorage.clear();
    dirtyStates.length = 0;
    authState.role = 'admin';
  });

  function serve(products: Array<Record<string, unknown>>, items: Array<Record<string, unknown>>, fixture: ReturnType<typeof makeQuoteFixture>) {
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? fixture.quote : table === 'quote_sections' ? [fixture.section] : table === 'quote_items' ? items : table === 'customers' ? [{ id: 'customer-1', farm_name: 'Farm', assigned_tier: 1, is_active: true }] : table === 'products' ? products : [], error: null }));
  }

  it('shows every statement on a reopened quote, names the number, hides in customer view, and the quote still saves', async () => {
    const fixture = makeQuoteFixture('draft', 7);
    const product = { ...fixture.product, epa_registration: '100-1234' };
    serve([product], [{ ...fixture.item, product }], fixture);
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'get_epa_registrations'
      ? { data: [row('100-1234', FOUR)], error: null }
      : name === 'save_quote'
        ? { data: { status: 'saved', quote_id: fixture.quote.id, row_version: 8, item_ids: {} }, error: null }
        : { data: null, error: null }));

    renderQuoteBuilder(fixture.quote.id);
    const note = await screen.findByRole('note', { name: 'Label 100-1234 adjuvants' });
    expect(note).toHaveTextContent('Requires one of: HS-MSO (preferred), MSO, COC');
    expect(note).toHaveTextContent('When hard water: requires: AMS');
    expect(note).toHaveTextContent('8.5 lb per 100 gal');
    expect(note).toHaveTextContent('Recommended: Drift reduction');
    expect(note).toHaveTextContent('Do not use: UAN or NIS');
    expect(mockRpc).toHaveBeenCalledWith('get_epa_registrations', { p_numbers: ['100-1234'] });

    await makeAnEdit();
    fireEvent.click(screen.getByText('Save draft'));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
    const sent = JSON.stringify(mockRpc.mock.calls.find(([name]) => name === 'save_quote')![1]);
    expect(sent).not.toContain('HS-MSO');

    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Customer view/ }));
    await waitFor(() => expect(screen.queryByRole('note', { name: 'Label 100-1234 adjuvants' })).not.toBeInTheDocument());
  });

  it('never shows the first product\'s label after the line is switched before its read returns', async () => {
    const fixture = makeQuoteFixture('draft', 7);
    const alpha = { ...fixture.product, product_name: 'Alpha Chem', epa_registration: '100-1' };
    const beta = { ...fixture.product, id: 'product-2', product_name: 'Beta Chem', epa_registration: '200-2' };
    serve([alpha, beta], [{ ...fixture.item, product: alpha }], fixture);
    let releaseAlpha!: () => void;
    mockRpc.mockImplementation((name: string, args?: { p_numbers?: string[] }) => {
      if (name !== 'get_epa_registrations') return Promise.resolve({ data: null, error: null });
      if (args?.p_numbers?.[0] === '100-1') {
        return new Promise((resolve) => { releaseAlpha = () => resolve({ data: [row('100-1', [{ kind: 'required', adjuvant_types: ['COC'] }])], error: null }); });
      }
      return Promise.resolve({ data: [row('200-2', null)], error: null });
    });

    renderQuoteBuilder(fixture.quote.id);
    expect(await screen.findByText('Checking label…')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Alpha Chem' }));
    const picker = await screen.findByPlaceholderText('Search by name, SKU, category, or vendor...');
    fireEvent.click(within(picker.closest('[role="dialog"]') as HTMLElement).getByText('Beta Chem'));
    expect(await screen.findByText('Label 200-2: adjuvants not reviewed')).toBeInTheDocument();
    await act(async () => { releaseAlpha(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.queryByText(/COC/)).not.toBeInTheDocument();
    expect(screen.queryByText(/100-1/)).not.toBeInTheDocument();
    expect(screen.getByText('Label 200-2: adjuvants not reviewed')).toBeInTheDocument();
  });

  it('says it could not check when the read fails, never "not reviewed"; a product with no number says nothing', async () => {
    const fixture = makeQuoteFixture('draft', 7);
    const alpha = { ...fixture.product, product_name: 'Alpha Chem', epa_registration: '100-1' };
    const plain = { ...fixture.product, id: 'product-2', product_name: 'Plain Chem', epa_registration: null };
    serve([alpha, plain], [{ ...fixture.item, product: alpha }, { ...fixture.item, id: 'item-2', sort_order: 1, product_id: plain.id, product: plain }], fixture);
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'get_epa_registrations'
      ? { data: null, error: { message: 'boom' } }
      : { data: null, error: null }));

    renderQuoteBuilder(fixture.quote.id);
    expect(await screen.findAllByText('Couldn\'t check the label')).toHaveLength(1);
    expect(screen.queryByText(/not reviewed/)).not.toBeInTheDocument();
  });
});

// Mason, 17 Nov: a quote's commission split starts from the customer's split (plan 2026-11-18). A split typed by
// hand, or one a saved quote already has, is never replaced without the user choosing to.
describe('QuoteBuilder commission split from the customer', () => {
  const SPLIT = { splits: [{ recipient: 'Test Rep One', percentage: 60 }, { recipient: 'Test Rep Two', percentage: 40 }] };
  const withSplit = { id: 'customer-1', farm_name: 'Big Sky Farms 18', assigned_tier: 1, is_active: true, default_commission_split: SPLIT };
  const noSplit = { id: 'customer-2', farm_name: 'Cedar Creek Farms 12', assigned_tier: 1, is_active: true, default_commission_split: null };
  const percent = (n: number) => (screen.getByRole('spinbutton', { name: `Commission percentage for split ${n}` }) as HTMLInputElement).value;
  const FROM = "From Big Sky Farms 18's split.";
  const NONE = 'Cedar Creek Farms 12 has no split. Pick one.';
  const pick = async (name: string) => {
    const clear = screen.queryByRole('button', { name: 'Clear customer' });
    if (clear) fireEvent.click(clear);
    fireEvent.change(await screen.findByRole('combobox', { name: 'Customer' }), { target: { value: name.split(' ')[0] } });
    fireEvent.click(await screen.findByRole('option', { name: new RegExp(name) }));
  };

  beforeEach(() => {
    vi.clearAllMocks();
    quoteIdempotencyState.reset();
    quoteIdempotencyHandles.clear();
    sessionStorage.clear();
    dirtyStates.length = 0;
    authState.role = 'admin';
  });

  function serveNew(customers: unknown[] = [withSplit, noSplit]) {
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'customers' ? customers : [], error: null }));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'generate_quote_number' ? { data: 'Q-2026-0100', error: null } : { data: null, error: null }));
  }

  it.each(['admin', 'sales_rep'])('a new quote takes the picked customer\'s split and says where it came from (%s)', async (role) => {
    authState.role = role;
    serveNew();
    renderQuoteBuilder();
    await pick('Big Sky Farms 18');
    await waitFor(() => expect(percent(1)).toBe('60'));
    expect(percent(2)).toBe('40');
    expect(screen.getByRole('spinbutton', { name: 'Commission percentage for split 1' })).toHaveAttribute('data-recipient', 'Test Rep One');
    expect(screen.getByText(FROM)).toBeInTheDocument();
  });

  it('a customer with no split resets it to the blank row, never keeping the previous customer\'s split', async () => {
    serveNew();
    renderQuoteBuilder();
    await pick('Big Sky Farms 18');
    await waitFor(() => expect(percent(2)).toBe('40'));
    await pick('Cedar Creek Farms 12');
    await waitFor(() => expect(screen.queryByRole('spinbutton', { name: 'Commission percentage for split 2' })).not.toBeInTheDocument());
    expect(percent(1)).toBe('100');
    expect(screen.getByText(NONE)).toBeInTheDocument();
    expect(screen.queryByText(FROM)).not.toBeInTheDocument();
  });

  it('a split changed by hand is never replaced by a customer, and nothing asks', async () => {
    serveNew();
    renderQuoteBuilder();
    fireEvent.change(await screen.findByRole('spinbutton', { name: 'Commission percentage for split 1' }), { target: { value: '90' } });
    await pick('Big Sky Farms 18');
    await screen.findByRole('button', { name: 'Clear customer' });
    expect(percent(1)).toBe('90');
    expect(screen.queryByRole('spinbutton', { name: 'Commission percentage for split 2' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Use it' })).not.toBeInTheDocument();
    expect(screen.queryByText(FROM)).not.toBeInTheDocument();
  });

  it('editing the customer\'s split by hand removes "From …", and the next customer leaves the edit alone', async () => {
    serveNew();
    renderQuoteBuilder();
    await pick('Big Sky Farms 18');
    await waitFor(() => expect(screen.getByText(FROM)).toBeInTheDocument());
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Commission percentage for split 1' }), { target: { value: '70' } });
    await waitFor(() => expect(screen.queryByText(FROM)).not.toBeInTheDocument());
    await pick('Cedar Creek Farms 12');
    await screen.findByRole('button', { name: 'Clear customer' });
    expect(percent(1)).toBe('70');
    expect(percent(2)).toBe('40');
    expect(screen.queryByText(NONE)).not.toBeInTheDocument();
  });

  // Taha's manual test, 18 Nov: Big Sky, then Cedar Creek, kept 60/40 with no note at all.
  it('a touch that leaves the customer\'s split as it was does not count as an edit: the next customer still resets it', async () => {
    serveNew();
    renderQuoteBuilder();
    await pick('Big Sky Farms 18');
    await waitFor(() => expect(percent(1)).toBe('60'));
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Commission percentage for split 1' }), { target: { value: '61' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Commission percentage for split 1' }), { target: { value: '60' } });
    await pick('Cedar Creek Farms 12');
    await waitFor(() => expect(screen.queryByRole('spinbutton', { name: 'Commission percentage for split 2' })).not.toBeInTheDocument());
    expect(percent(1)).toBe('100');
    expect(screen.getByText(NONE)).toBeInTheDocument();
  });

  it('clearing the customer also drops a split that only came from them (Sol MED)', async () => {
    serveNew();
    renderQuoteBuilder();
    await pick('Big Sky Farms 18');
    await waitFor(() => expect(percent(2)).toBe('40'));
    fireEvent.click(screen.getByRole('button', { name: 'Clear customer' }));
    await waitFor(() => expect(screen.queryByRole('spinbutton', { name: 'Commission percentage for split 2' })).not.toBeInTheDocument());
    expect(percent(1)).toBe('100');
    expect(screen.queryByText(FROM)).not.toBeInTheDocument();
  });

  it('after the customer is cleared, a split typed to match their old one still counts as typed (Sol MED)', async () => {
    serveNew();
    renderQuoteBuilder();
    await pick('Big Sky Farms 18');
    await waitFor(() => expect(percent(1)).toBe('60'));
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Commission percentage for split 1' }), { target: { value: '70' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clear customer' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Clear customer' })).not.toBeInTheDocument());
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Commission percentage for split 1' }), { target: { value: '60' } });
    await pick('Cedar Creek Farms 12');
    await screen.findByRole('button', { name: 'Clear customer' });
    expect(percent(1)).toBe('60');
    expect(percent(2)).toBe('40');
    expect(screen.queryByText(NONE)).not.toBeInTheDocument();
  });

  it('switching straight to another customer with a typed split keeps it typed, even when typed back to the first customer\'s (Sol MED)', async () => {
    serveNew();
    renderQuoteBuilder();
    await pick('Big Sky Farms 18');
    await waitFor(() => expect(percent(1)).toBe('60'));
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Commission percentage for split 1' }), { target: { value: '70' } });
    fireEvent.change(await screen.findByRole('combobox', { name: 'Customer' }), { target: { value: 'Cedar' } });
    fireEvent.click(await screen.findByRole('option', { name: /Cedar Creek Farms 12/ }));
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Customer' })).toHaveValue('Cedar Creek Farms 12'));
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Commission percentage for split 1' }), { target: { value: '60' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clear customer' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Clear customer' })).not.toBeInTheDocument());
    expect(percent(1)).toBe('60');
    expect(percent(2)).toBe('40');
  });

  it('a customer with a stored split that can\'t be used says so, rather than "has no split" (Sol LOW)', async () => {
    const unusable = { ...noSplit, id: 'customer-5', farm_name: 'Fox Hill Farms 5', default_commission_split: { splits: [{ recipient: 'A', percentage: '60' }, { recipient: 'B', percentage: '40' }] } };
    serveNew([unusable]);
    renderQuoteBuilder();
    await pick('Fox Hill Farms 5');
    expect(await screen.findByText("Fox Hill Farms 5's saved split can't be used. Pick one.")).toBeInTheDocument();
    expect(percent(1)).toBe('100');
  });

  it('a customer whose stored split is damaged is picked cleanly: tier set, the split can\'t be used (Sol HIGH)', async () => {
    const damaged = { ...noSplit, id: 'customer-4', farm_name: 'Elm Row Farms 4', assigned_tier: 2, default_commission_split: { splits: [null] } };
    serveNew([damaged]);
    renderQuoteBuilder();
    await pick('Elm Row Farms 4');
    expect(await screen.findByText("Elm Row Farms 4's saved split can't be used. Pick one.")).toBeInTheDocument();
    expect(percent(1)).toBe('100');
    expect(screen.getByRole('button', { name: /Pricing tier/ })).toHaveTextContent('Tier 2');
  });

  it('a saved quote keeps its own split when its customer changes, and nothing asks', async () => {
    const fixture = makeQuoteFixture('draft', 7);
    const quote = { ...fixture.quote, customer_id: 'customer-2', customer: noSplit, commission_split: { splits: [{ recipient: 'Test Admin', percentage: 100 }] } };
    mockFrom.mockImplementation((table: string) => buildChain({ data: table === 'quotes' ? quote : table === 'quote_sections' ? [fixture.section] : table === 'quote_items' ? [fixture.item] : table === 'customers' ? [withSplit, noSplit] : table === 'products' ? [fixture.product] : [], error: null }));
    renderQuoteBuilder(quote.id);
    await waitFor(() => expect(screen.getByRole('spinbutton', { name: 'Commission percentage for split 1' })).toHaveAttribute('data-recipient', 'Test Admin'));
    await pick('Big Sky Farms 18');
    await screen.findByRole('button', { name: 'Clear customer' });
    expect(percent(1)).toBe('100');
    expect(screen.getByRole('spinbutton', { name: 'Commission percentage for split 1' })).toHaveAttribute('data-recipient', 'Test Admin');
    expect(screen.queryByRole('spinbutton', { name: 'Commission percentage for split 2' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Use it' })).not.toBeInTheDocument();
    expect(screen.queryByText(/'s split\.|has no split/)).not.toBeInTheDocument();
  });
});
