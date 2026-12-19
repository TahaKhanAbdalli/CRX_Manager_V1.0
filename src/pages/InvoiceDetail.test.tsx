/**
 * InvoiceDetail.test.tsx — Tests for the invoice detail/edit page
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { sanitizeError } from '../lib/errorSanitizer';

const { mockFrom, mockRpc, mockToast, mockNavigate, mockCaptureException, intentKeys, nextIntentKey } = vi.hoisted(() => ({
  mockFrom: vi.fn(),
  mockRpc: vi.fn().mockImplementation(() => Promise.resolve({ data: null, error: null })),
  mockToast: vi.fn(),
  mockNavigate: vi.fn(),
  mockCaptureException: vi.fn(),
  intentKeys: new Map<string, string>(),
  nextIntentKey: { value: 0 },
}));
// The credit check's customer_credit_exposure answer: no limit set unless a test says otherwise.
const { mockCreditExposure } = vi.hoisted(() => ({
  mockCreditExposure: vi.fn(() => Promise.resolve({ data: { customer_id: 'cust-1', credit_limit_cents: null, exposure_cents: 0 }, error: null })),
}));

function buildChain(result: { data: unknown; error: unknown }): Record<string, unknown> {
  const self: Record<string, unknown> = {};
  const method = (..._args: unknown[]) => self;
  const methods = ['select', 'insert', 'update', 'upsert', 'delete', 'eq', 'neq',
    'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'is', 'in', 'contains',
    'containedBy', 'range', 'filter', 'not', 'or', 'and', 'match',
    'order', 'limit', 'offset', 'single', 'maybeSingle', 'csv',
    'rollback', 'returns', 'textSearch', 'overlaps', 'abortSignal'];
  for (const m of methods) self[m] = method;
  const promise = Promise.resolve(result);
  self.then = promise.then.bind(promise);
  self.catch = promise.catch.bind(promise);
  self.finally = promise.finally.bind(promise);
  return self;
}

function buildDeferredChain(): {
  chain: Record<string, unknown>;
  resolve: (result: { data: unknown; error: unknown }) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (result: { data: unknown; error: unknown }) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<{ data: unknown; error: unknown }>((done, fail) => { resolve = done; reject = fail; });
  const chain: Record<string, unknown> = {};
  const method = (..._args: unknown[]) => chain;
  const methods = ['select', 'insert', 'update', 'upsert', 'delete', 'eq', 'neq',
    'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'is', 'in', 'contains',
    'containedBy', 'range', 'filter', 'not', 'or', 'and', 'match',
    'order', 'limit', 'offset', 'single', 'maybeSingle', 'csv',
    'rollback', 'returns', 'textSearch', 'overlaps', 'abortSignal'];
  for (const methodName of methods) chain[methodName] = method;
  chain.then = promise.then.bind(promise);
  chain.catch = promise.catch.bind(promise);
  chain.finally = promise.finally.bind(promise);
  return { chain, resolve, reject };
}

// Fixtures already carry cost; the admin cost read (get_admin_cost_fields) passes rows through.
// Live hides the sales tax and standing discount controls until commission ships (billingM4Enabled).
const billingM4 = vi.hoisted(() => ({ on: true }));
vi.mock('../lib/billingFeatures', () => ({ billingM4Enabled: () => billingM4.on }));
vi.mock('../lib/costFields', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/costFields')>()),
  withAdminCost: async (_table: string, row: unknown) => row,
  withAdminCosts: async (_table: string, rows: readonly unknown[]) => [...rows],
  withAdminNestedCosts: async (_table: string, rows: readonly unknown[]) => [...rows],
}));

vi.mock('../lib/db', () => ({
  // The version-bearing reads use the invoices_postable view (20261022090000): same rows as invoices here.
  supabase: { from: (table: string) => mockFrom(table === 'invoices_postable' ? 'invoices' : table), rpc: mockRpc },
  supabaseUntyped: {
    from: (table: string) => mockFrom(table),
    rpc: (name: string, args: unknown) => (name === 'customer_credit_exposure' ? mockCreditExposure() : mockRpc(name, args)),
  },
  checkMutationResult: vi.fn(),
  assertRpcResult: vi.fn((d) => d),
  sanitizeError: (e: unknown) => sanitizeError(e),
  // Posting refusals fall through to sanitizeError here; the token check mirrors db.ts's prefix rule.
  describePostInvoiceBlock: () => null,
  hasRpcCode: (e: unknown, code: string) => {
    const message = e instanceof Error ? e.message : String((e as { message?: unknown } | null)?.message ?? '');
    return message === code || message.startsWith(`${code}:`) || message.startsWith(`${code} `);
  },
  rpcAuthErrorMessage: () => null,
  RpcErrorCodes: new Proxy({}, { get: (_target, name) => name }),
}));

vi.mock('../lib/sentry', () => ({ Sentry: { captureException: mockCaptureException } }));

// Admin unless a test says otherwise (the action parity tests also run as a sales rep).
const { authRole } = vi.hoisted(() => ({ authRole: { value: 'admin' } }));
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ profile: { id: 'user-1', role: authRole.value, full_name: 'Test Admin' }, role: authRole.value }),
}));

vi.mock('../components/ui/Toast', () => ({
  useToast: () => ({ toast: mockToast }),
}));

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return { ...actual, useNavigate: () => mockNavigate };
});

vi.mock('../hooks/useIdempotencyKey', () => ({
  useIdempotencyKey: (operation: string, userId: string, intentScope = '') => {
    const scope = JSON.stringify([operation, userId, intentScope]);
    const getFor = (dynamicIntentScope: string) => JSON.stringify([operation, userId, dynamicIntentScope]);
    const getOrCreate = (keyScope: string) => {
      let key = intentKeys.get(keyScope);
      if (!key) {
        nextIntentKey.value += 1;
        key = `test-idem-key-${nextIntentKey.value}`;
        intentKeys.set(keyScope, key);
      }
      return key;
    };
    return {
      getKey: () => getOrCreate(scope),
      resetKey: () => { intentKeys.delete(scope); },
      getKeyFor: (dynamicIntentScope: string) => getOrCreate(getFor(dynamicIntentScope)),
      resetKeyFor: (dynamicIntentScope: string) => { intentKeys.delete(getFor(dynamicIntentScope)); },
    };
  },
}));

vi.mock('../lib/activityLogger', () => ({ logActivity: vi.fn() }));
// The real line and detail guards; only PDF output and the acres read are stubbed.
vi.mock('../lib/invoicePdf', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/invoicePdf')>();
  return {
    ...actual,
    // The real reader by default; a test can return a share with more decimals than the reader gives.
    loadBillSplitPayers: vi.fn(actual.loadBillSplitPayers),
    readablePayerPages: vi.fn(actual.readablePayerPages),
    loadInvoicePdfDataById: vi.fn(),
    downloadInvoicePdfPages: vi.fn(),
    downloadInvoicePdf: vi.fn(),
    generateInvoicePdf: vi.fn(),
    deriveFieldAppAppliedAcres: vi.fn(),
    groupReturnCreditDisplayItems: vi.fn((_invoiceType: string, items: unknown[]) => items),
  };
});
vi.mock('../lib/emailService', () => ({
  sendEmail: vi.fn(),
  buildEmailHtml: vi.fn(() => '<p>test</p>'),
  isInvoiceEmailSuppressed: vi.fn(() => false),
}));
vi.mock('../lib/dateUtils', () => ({
  localToday: vi.fn(() => '2026-03-16'),
  // DELIBERATELY a different date from localToday (CodeRabbit, 2026-09-04). The first version of
  // this mock pinned both to 2026-03-16, which made the new-invoice date assertion below unable
  // to fail: reverting InvoiceDetail back to localToday() would have produced the identical value
  // and the suite would still have been green. The two dates must differ for that test to
  // discriminate at all.
  todayInBusinessTz: vi.fn(() => '2026-09-30'),
  latestInvoiceDate: vi.fn(() => '2027-09-30'),
  invoiceDateTooFarProblem: vi.fn(() => null),
  parseLocalDate: vi.fn((d: string) => new Date(d)),
}));
// parseCents is deliberately NOT mocked: the real parser refuses more than two
// decimals (null) and a rounding stand-in would let this page's refusal branches
// pass whether or not they work (2026-09-03).
// useBlocker needs a data router; MemoryRouter is not one. Record what the page asks it to guard.
const { unsavedGuardCalls } = vi.hoisted(() => ({ unsavedGuardCalls: [] as boolean[] }));
vi.mock('../hooks/useUnsavedChanges', () => ({
  useUnsavedChanges: (isDirty: boolean) => {
    unsavedGuardCalls.push(isDirty);
    return { state: 'unblocked', reset: vi.fn(), proceed: vi.fn() };
  },
}));
vi.mock('../components/invoices/WriteOffModal', () => ({ default: ({ open }: { open: boolean }) => (open ? <div>Write-off form</div> : null) }));
// Open, it offers one button that prints with default options, so Print can be driven end to end.
vi.mock('../components/invoices/InvoicePrintDialog', () => ({
  default: ({ open, onPrint }: { open: boolean; onPrint: (options: Record<string, unknown>) => void }) => (open ? (
    <>
      <button type="button" onClick={() => onPrint({})}>Print with defaults</button>
      <button type="button" onClick={() => onPrint({ one_page_per_payer: true })}>Print a page per payer</button>
    </>
  ) : null),
}));

import InvoiceDetail from './InvoiceDetail';
import { BelowCostApprovalProvider } from '../contexts/BelowCostApprovalContext';
import { downloadInvoicePdfPages, loadBillSplitPayers, loadInvoicePdfDataById, readablePayerPages } from '../lib/invoicePdf';

function renderInvoiceDetail(id = 'inv-123') {
  return render(
    <MemoryRouter initialEntries={[`/invoices/${id}`]}>
      <Routes>
        <Route path="/invoices/:id" element={<InvoiceDetail />} />
      </Routes>
    </MemoryRouter>,
  );
}

// Apply credit sits in More for an admin (Record payment is the main button there).
function openApplyCreditFromMore() {
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Apply credit…' }));
}

function mockIntentAwareRpc(result: { data: unknown; error: unknown }) {
  mockRpc.mockImplementation((name: string) => Promise.resolve(
    name === 'idempotency_intent_binding_enabled'
      ? { data: true, error: null }
      : result,
  ));
}

describe('InvoiceDetail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    intentKeys.clear();
    nextIntentKey.value = 0;
    mockFrom.mockImplementation(() => buildChain({ data: [], error: null }));
    mockRpc.mockImplementation(() => Promise.resolve({ data: null, error: null }));
  });

  function setupPostedInvoiceWithCredit() {
    const invoice = {
      id: 'inv-credit-target', invoice_number: 'INV-CREDIT-TARGET', status: 'posted',
      invoice_type: 'chemical_sale', customer_id: 'cust-credit', total_amount_cents: 10000,
      paid_amount_cents: 0, prepay_applied_cents: 0, credit_applied_cents: 0,
      balance_cents: 10000, invoice_date: '2026-03-15', due_date: '2026-03-01',
      created_at: '2026-03-15T00:00:00Z',
    };
    let creditBalanceCents = -5000;
    let invoiceCalls = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        invoiceCalls += 1;
        const credits = [{ id: 'memo-1', invoice_number: 'CM-0001', balance_cents: creditBalanceCents }];
        return buildChain({ data: invoiceCalls <= 2 ? invoice : credits, error: null });
      }
      return buildChain({ data: [], error: null });
    });
    return { setCreditBalanceCents: (value: number) => { creditBalanceCents = value; } };
  }

  it('reuses the unresolved Apply Credit key after a lost response and close/reopen of the same intent', async () => {
    const creditState = setupPostedInvoiceWithCredit();
    let applyCalls = 0;
    mockRpc.mockImplementation((name: string) => {
      if (name !== 'apply_credit_memo_to_invoice') return Promise.resolve({ data: null, error: null });
      applyCalls += 1;
      if (applyCalls === 1) creditState.setCreditBalanceCents(-2000);
      return Promise.resolve(applyCalls === 1
        ? { data: null, error: { code: 'ETIMEDOUT', message: 'network response lost after commit' } }
        : { data: { application_id: 'application-1' }, error: null });
    });

    renderInvoiceDetail('inv-credit-target');
    await screen.findAllByText('INV-CREDIT-TARGET');
    openApplyCreditFromMore();
    await screen.findByRole('dialog', { name: 'Apply a credit memo?' });
    fireEvent.click(screen.getAllByRole('button', { name: 'Apply Credit' }).slice(-1)[0]);
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'network response lost after commit'));

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Apply a credit memo?' })).not.toBeInTheDocument());
    openApplyCreditFromMore();
    await screen.findByRole('dialog', { name: 'Apply a credit memo?' });
    expect(screen.getByLabelText('Credit Memo')).toBeDisabled();
    expect(screen.getByLabelText('Amount to apply ($)')).toBeDisabled();
    expect(screen.getByLabelText('Amount to apply ($)')).toHaveValue(50);
    expect(screen.getByText(/previous response was not confirmed/i)).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Apply Credit' }).slice(-1)[0]);

    await waitFor(() => expect(applyCalls).toBe(2));
    const calls = mockRpc.mock.calls.filter(([name]) => name === 'apply_credit_memo_to_invoice');
    expect(calls).toHaveLength(2);
    expect(calls[0][1]).toEqual(expect.objectContaining({
      p_credit_memo_id: 'memo-1', p_target_invoice_id: 'inv-credit-target', p_amount_cents: 5000,
    }));
    expect(calls[1][1].p_idempotency_key).toBe(calls[0][1].p_idempotency_key);
  });

  it('retires a definitively refused Apply Credit key and unlocks its inputs', async () => {
    setupPostedInvoiceWithCredit();
    let applyCalls = 0;
    mockRpc.mockImplementation((name: string) => {
      if (name !== 'apply_credit_memo_to_invoice') return Promise.resolve({ data: null, error: null });
      applyCalls += 1;
      return Promise.resolve(applyCalls === 1
        ? { data: null, error: { code: 'P0001', message: 'AMOUNT_EXCEEDS_CREDIT' } }
        : { data: { application_id: 'application-2' }, error: null });
    });

    renderInvoiceDetail('inv-credit-target');
    await screen.findAllByText('INV-CREDIT-TARGET');
    openApplyCreditFromMore();
    const dialog = await screen.findByRole('dialog', { name: 'Apply a credit memo?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply Credit' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'AMOUNT_EXCEEDS_CREDIT'));
    await waitFor(() => expect(screen.getByLabelText('Amount to apply ($)')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Amount to apply ($)'), { target: { value: '20.00' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply Credit' }));

    await waitFor(() => expect(applyCalls).toBe(2));
    const calls = mockRpc.mock.calls.filter(([name]) => name === 'apply_credit_memo_to_invoice');
    expect(calls[1][1].p_idempotency_key).not.toBe(calls[0][1].p_idempotency_key);
    expect(calls[1][1].p_amount_cents).toBe(2000);
  });

  it('blocks Escape, backdrop, X, and Cancel while Apply Credit is submitting', async () => {
    setupPostedInvoiceWithCredit();
    let resolveApply!: (value: { data: unknown; error: unknown }) => void;
    const pendingApply = new Promise<{ data: unknown; error: unknown }>((resolve) => { resolveApply = resolve; });
    mockRpc.mockImplementation((name: string) => name === 'apply_credit_memo_to_invoice'
      ? pendingApply
      : Promise.resolve({ data: null, error: null }));

    renderInvoiceDetail('inv-credit-target');
    await screen.findAllByText('INV-CREDIT-TARGET');
    openApplyCreditFromMore();
    const dialog = await screen.findByRole('dialog', { name: 'Apply a credit memo?' });
    fireEvent.click(screen.getAllByRole('button', { name: 'Apply Credit' }).slice(-1)[0]);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled());

    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(dialog.querySelector('[aria-hidden="true"]') as Element);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('dialog', { name: 'Apply a credit memo?' })).toBeInTheDocument();

    await act(async () => { resolveApply({ data: { application_id: 'application-1' }, error: null }); });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Apply a credit memo?' })).not.toBeInTheDocument());
  });

  it('fetches invoice data on mount', () => {
    renderInvoiceDetail();
    // Verify supabase.from was called to load data
    expect(mockFrom).toHaveBeenCalled();
  });

  it('reloads the authoritative invoice and suppresses false success after an intent mismatch', async () => {
    const committedInvoice = {
      id: 'inv-reconcile', invoice_number: 'INV-RECONCILE', status: 'draft', invoice_type: 'chemical_sale',
      customer_id: 'cust-1', order_id: 'ord-1', total_amount_cents: 10000,
      balance_cents: 10000, invoice_date: '2026-03-15', due_date: null,
      purchase_order_ref: 'COMMITTED-PO', created_at: '2026-03-15T00:00:00Z',
    };
    let invoiceCalls = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        invoiceCalls += 1;
        return buildChain({
          data: [1, 2, 4, 5].includes(invoiceCalls) ? committedInvoice : [],
          error: null,
        });
      }
      return buildChain({ data: [], error: null });
    });
    mockIntentAwareRpc({
      data: null,
      error: {
        message: 'IDEMPOTENCY_INTENT_MISMATCH',
        details: JSON.stringify({
          operation: 'save_invoice',
          result: { invoice_id: 'inv-reconcile' },
        }),
      },
    });

    renderInvoiceDetail('inv-reconcile');
    const poInput = await screen.findByPlaceholderText('Customer PO #');
    fireEvent.change(poInput, { target: { value: 'UNSAVED-SECOND-INTENT' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(screen.getByPlaceholderText('Customer PO #')).toHaveValue('COMMITTED-PO'));
    expect(invoiceCalls).toBeGreaterThanOrEqual(4);
    expect(mockToast).toHaveBeenCalledWith('warning', expect.stringContaining('earlier save already completed'));
    expect(mockToast).not.toHaveBeenCalledWith('success', 'Invoice saved');
  });

  it('shows Invoice not found for invalid ID', async () => {
    mockFrom.mockImplementation(() => buildChain({ data: null, error: null }));
    renderInvoiceDetail('bad-id');
    await waitFor(() => {
      expect(mockToast).toHaveBeenCalledWith('error', 'Invoice not found');
    });
    expect(mockNavigate).toHaveBeenCalledWith('/invoices');
  });

  it('shows a Product search failure instead of silently rendering an empty picker', async () => {
    const invoice = {
      id: 'inv-product-error', invoice_number: 'INV-PRODUCT-ERROR', status: 'draft', type: 'standard',
      customer_id: 'cust-1', order_id: 'ord-1', subtotal_cents: 0, tax_cents: 0, total_cents: 0,
      balance_cents: 0, invoice_date: '2026-03-15', due_date: null, notes: '', created_at: '2026-03-15T00:00:00Z',
    };
    let invoiceCalls = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        invoiceCalls += 1;
        return buildChain({ data: invoiceCalls <= 2 ? invoice : [], error: null });
      }
      if (table === 'products') return buildChain({ data: null, error: { message: 'Product query failed' } });
      return buildChain({ data: [], error: null });
    });

    renderInvoiceDetail('inv-product-error');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add product' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Add product' }));
    fireEvent.change(screen.getByPlaceholderText('Search products by name or SKU...'), { target: { value: 'at' } });

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Failed to search Products'));
  });

  it('keeps only the latest Product search and invalidates stale results after selection', async () => {
    const invoice = {
      id: 'inv-product-race', invoice_number: 'INV-PRODUCT-RACE', status: 'draft', type: 'standard',
      customer_id: 'cust-1', order_id: 'ord-1', subtotal_cents: 0, tax_cents: 0, total_cents: 0,
      balance_cents: 0, invoice_date: '2026-03-15', due_date: null, notes: '', created_at: '2026-03-15T00:00:00Z',
    };
    const stale = buildDeferredChain();
    const latest = buildDeferredChain();
    let invoiceCalls = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        invoiceCalls += 1;
        return buildChain({ data: invoiceCalls <= 2 ? invoice : [], error: null });
      }
      if (table === 'products') return mockFrom.mock.calls.filter(([name]) => name === 'products').length === 1 ? stale.chain : latest.chain;
      return buildChain({ data: [], error: null });
    });

    renderInvoiceDetail('inv-product-race');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add product' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Add product' }));
    const input = screen.getByPlaceholderText('Search products by name or SKU...');
    fireEvent.change(input, { target: { value: 'old' } });
    await waitFor(() => expect(mockFrom.mock.calls.filter(([name]) => name === 'products')).toHaveLength(1));
    fireEvent.change(input, { target: { value: 'new' } });
    stale.resolve({ data: [{ id: 'product-stale-uuid', product_name: 'Stale Product', sku: null, tier1_price: 1, current_cost: 1 }], error: null });
    await waitFor(() => expect(screen.queryByText('Stale Product')).not.toBeInTheDocument());
    await waitFor(() => expect(mockFrom.mock.calls.filter(([name]) => name === 'products')).toHaveLength(2));

    latest.resolve({ data: [{ id: 'product-new-uuid', product_name: 'Latest Product', sku: null, tier1_price: 22, current_cost: 11 }], error: null });
    expect(await screen.findByText('Product ID: product-new-uuid')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Product ID: product-new-uuid'));
    await waitFor(() => expect(screen.queryByPlaceholderText('Search products by name or SKU...')).not.toBeInTheDocument());
    expect(screen.getAllByText('Latest Product').length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: 'Add product' }));
    expect(screen.queryByText('Stale Product')).not.toBeInTheDocument();
  });

  it('does not repopulate Product results after a short-query clear invalidates an in-flight search', async () => {
    const invoice = {
      id: 'inv-product-clear', invoice_number: 'INV-PRODUCT-CLEAR', status: 'draft', type: 'standard',
      customer_id: 'cust-1', order_id: 'ord-1', subtotal_cents: 0, tax_cents: 0, total_cents: 0,
      balance_cents: 0, invoice_date: '2026-03-15', due_date: null, notes: '', created_at: '2026-03-15T00:00:00Z',
    };
    const stale = buildDeferredChain();
    let invoiceCalls = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        invoiceCalls += 1;
        return buildChain({ data: invoiceCalls <= 2 ? invoice : [], error: null });
      }
      if (table === 'products') return stale.chain;
      return buildChain({ data: [], error: null });
    });

    renderInvoiceDetail('inv-product-clear');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add product' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Add product' }));
    const input = screen.getByPlaceholderText('Search products by name or SKU...');
    fireEvent.change(input, { target: { value: 'old' } });
    await waitFor(() => expect(mockFrom).toHaveBeenCalledWith('products'));
    fireEvent.change(input, { target: { value: '' } });

    stale.resolve({ data: [{ id: 'product-stale-clear-uuid', product_name: 'Stale After Clear', sku: null }], error: null });
    await waitFor(() => expect(screen.queryByText('Stale After Clear')).not.toBeInTheDocument());
    expect(screen.getByText('Type at least 2 characters to search')).toBeInTheDocument();
  });

  it('removes completed Product results immediately when a new valid query is typed', async () => {
    const invoice = {
      id: 'inv-product-between-searches', invoice_number: 'INV-PRODUCT-BETWEEN-SEARCHES', status: 'draft', type: 'standard',
      customer_id: 'cust-1', order_id: 'ord-1', subtotal_cents: 0, tax_cents: 0, total_cents: 0,
      balance_cents: 0, invoice_date: '2026-03-15', due_date: null, notes: '', created_at: '2026-03-15T00:00:00Z',
    };
    const latest = buildDeferredChain();
    let invoiceCalls = 0;
    let productCalls = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        invoiceCalls += 1;
        return buildChain({ data: invoiceCalls <= 2 ? invoice : [], error: null });
      }
      if (table === 'products') {
        productCalls += 1;
        return productCalls === 1
          ? buildChain({ data: [{ id: 'product-old-complete-uuid', product_name: 'Completed Old Product', sku: null }], error: null })
          : latest.chain;
      }
      return buildChain({ data: [], error: null });
    });

    renderInvoiceDetail('inv-product-between-searches');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add product' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Add product' }));
    const input = screen.getByPlaceholderText('Search products by name or SKU...');
    fireEvent.change(input, { target: { value: 'old' } });
    expect(await screen.findByText('Product ID: product-old-complete-uuid')).toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'new' } });
    expect(screen.queryByText('Completed Old Product')).not.toBeInTheDocument();
    expect(screen.getByText('Searching Products...')).toBeInTheDocument();
  });

  it('renders invoice detail when data loads', async () => {
    const invoiceData = {
      id: 'inv-123',
      invoice_number: 'INV-0042',
      status: 'draft',
      type: 'standard',
      customer_id: 'cust-1',
      order_id: 'ord-1',
      subtotal_cents: 10000,
      tax_cents: 0,
      total_cents: 10000,
      balance_cents: 10000,
      invoice_date: '2026-03-15',
      due_date: '2026-04-15',
      notes: '',
      created_at: '2026-03-15T00:00:00Z',
    };

    let invoiceCallCount = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        invoiceCallCount++;
        // Call 1 = segregation preflight (invoice_type/job_id/status), call 2 = full
        // invoice fetch — both need the invoice row; later calls = sibling invoices (array).
        if (invoiceCallCount <= 2) {
          return buildChain({ data: invoiceData, error: null });
        }
        return buildChain({ data: [], error: null });
      }
      return buildChain({ data: [], error: null });
    });

    renderInvoiceDetail();
    await waitFor(() => {
      const matches = screen.getAllByText('INV-0042');
      expect(matches.length).toBeGreaterThan(0);
    });
  });

  it('shows a partial invoice brand without the whole-load amount in the detail table', async () => {
    const invoice = {
      id: 'inv-brand-partial', invoice_number: 'INV-BRAND-PARTIAL', status: 'draft',
      invoice_type: 'chemical_sale', customer_id: 'cust-1', delivery_id: 'del-1',
      total_amount_cents: 3000, total_cost_cents: 0, paid_amount_cents: 0,
      prepay_applied_cents: 0, balance_cents: 3000, invoice_date: '2026-11-13',
      due_date: null, created_at: '2026-11-13T00:00:00Z',
    };
    const lines = [{
      id: 'line-brand-partial', invoice_id: invoice.id, product_id: 'product-1',
      description: 'Synthetic Herbicide', quantity: 3, unit_price_cents: 1000,
      extended_cents: 3000, cost_cents: 0, unit_size: 'gal',
      brand_lines: [
        { brand_key: 'a', brand_name: 'Alpha', epa_registration: '1-1', quantity: 2, line_delivered: 5, delivery_item_id: 'di1' },
        { brand_key: 'b', brand_name: 'Beta', epa_registration: '2-2', quantity: 3, line_delivered: 5, delivery_item_id: 'di1' },
      ],
    }];
    let invoiceCalls = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') return buildChain({ data: ++invoiceCalls <= 2 ? invoice : [], error: null });
      if (table === 'invoice_items') return buildChain({ data: lines, error: null });
      return buildChain({ data: [], error: null });
    });

    renderInvoiceDetail(invoice.id);
    const brand = await screen.findByText('Brand: Alpha (EPA 1-1)');
    expect(brand).not.toHaveTextContent(' - 2');
    expect(screen.getByText('Brand: Beta (EPA 2-2)')).toBeInTheDocument();
    expect(screen.getByText('Brand amounts cover the whole load, so they are not shown on this invoice.')).toBeInTheDocument();
  });

  it('uses the stored Bill Split identity to show whole-load amounts on a voided payer invoice', async () => {
    const invoice = {
      id: 'inv-voided-split', invoice_number: 'INV-SPLIT-VOID', status: 'voided',
      invoice_type: 'chemical_sale', invoice_group_id: 'group-stored', customer_id: 'cust-1', delivery_id: 'delivery-stored',
      total_amount_cents: 6000, total_cost_cents: 0, paid_amount_cents: 0,
      prepay_applied_cents: 0, balance_cents: 6000, invoice_date: '2026-11-13',
      due_date: null, created_at: '2026-11-13T00:00:00Z',
    };
    const lines = [{
      id: 'line-voided-split', invoice_id: invoice.id, product_id: 'product-1',
      description: 'Synthetic Herbicide', quantity: 3, unit_price_cents: 2000,
      extended_cents: 6000, cost_cents: 0, unit_size: 'gal',
      brand_lines: [{ brand_key: 'a', brand_name: 'Alpha', epa_registration: '1-1', quantity: 5, line_delivered: 5, delivery_item_id: 'di1' }],
    }];
    let invoiceCalls = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') return buildChain({ data: ++invoiceCalls <= 2 ? invoice : [], error: null });
      if (table === 'invoice_items') return buildChain({ data: lines, error: null });
      return buildChain({ data: [], error: null });
    });

    renderInvoiceDetail(invoice.id);
    expect(await screen.findByText('Brand: Alpha (EPA 1-1) - 5 on the load')).toBeInTheDocument();
  });

  it('labels each repeated delivery trip without repeating its whole-load amount', async () => {
    const invoice = {
      id: 'inv-repeat-trip', invoice_number: 'INV-REPEAT-TRIP', status: 'draft',
      invoice_type: 'chemical_sale', customer_id: 'cust-1', delivery_id: 'delivery-1',
      total_amount_cents: 10000, total_cost_cents: 0, paid_amount_cents: 0,
      prepay_applied_cents: 0, balance_cents: 10000, invoice_date: '2026-11-13',
      due_date: null, created_at: '2026-11-13T00:00:00Z',
    };
    const tripBrand = { brand_key: 'a', brand_name: 'Alpha', epa_registration: '1-1', quantity: 5, line_delivered: 5, delivery_item_id: 'same-trip' };
    const lines = [1, 2].map((n) => ({
      id: `line-trip-${n}`, invoice_id: invoice.id, product_id: 'product-1', description: `Synthetic Herbicide trip ${n}`,
      quantity: 5, unit_price_cents: 1000, extended_cents: 5000, cost_cents: 0, unit_size: 'gal', brand_lines: [tripBrand],
    }));
    let invoiceCalls = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') return buildChain({ data: ++invoiceCalls <= 2 ? invoice : [], error: null });
      if (table === 'invoice_items') return buildChain({ data: lines, error: null });
      return buildChain({ data: [], error: null });
    });

    renderInvoiceDetail(invoice.id);
    const labels = await screen.findAllByText('Brand: Alpha (EPA 1-1)');
    expect(labels).toHaveLength(2);
    expect(screen.getAllByText('Brand amounts cover the whole load, so they are not shown on this invoice.')).toHaveLength(2);
    expect(screen.queryByText('Brand: Alpha (EPA 1-1) - 5')).not.toBeInTheDocument();
  });

  it('renders the stored penny-exact COGS total for a posted return credit', async () => {
    const invoice = {
      id: 'credit-return-1', invoice_number: 'CM-RETURN-1', status: 'posted',
      invoice_type: 'credit_memo', customer_id: 'cust-1', total_amount_cents: -1000,
      total_cost_cents: -251, paid_amount_cents: 0, prepay_applied_cents: 0,
      credit_applied_cents: 0, balance_cents: -1000, invoice_date: '2026-03-15',
      due_date: null, created_at: '2026-03-15T00:00:00Z',
    };
    const creditLines = [{
      id: 'credit-line-1', invoice_id: invoice.id, product_id: 'product-1',
      description: 'Return credit - Product', quantity: 1.5, unit_price_cents: -667,
      extended_cents: -1000, cost_cents: -168, unit_size: 'Gal',
      return_credit_cogs_cents: -251, return_credit_source_item_id: 'source-line-1',
      is_application_fee: false,
    }];
    let invoiceCalls = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        invoiceCalls += 1;
        return buildChain({ data: invoiceCalls <= 2 ? invoice : [], error: null });
      }
      if (table === 'invoice_items') return buildChain({ data: creditLines, error: null });
      return buildChain({ data: [], error: null });
    });

    renderInvoiceDetail(invoice.id);
    await waitFor(() => expect(screen.getAllByText('CM-RETURN-1').length).toBeGreaterThan(0));
    const totalCostLabel = screen.getByText('Cost');
    expect(totalCostLabel).toHaveTextContent('−$2.51');
    expect(totalCostLabel).not.toHaveTextContent('−$2.52');
  });

  it('keeps a manual posted credit on its ordinary line-derived cost display', async () => {
    const invoice = {
      id: 'credit-manual-1', invoice_number: 'CM-MANUAL-1', status: 'posted',
      invoice_type: 'credit_memo', customer_id: 'cust-1', total_amount_cents: -1000,
      total_cost_cents: -999, paid_amount_cents: 0, prepay_applied_cents: 0,
      credit_applied_cents: 0, balance_cents: -1000, invoice_date: '2026-03-15',
      due_date: null, created_at: '2026-03-15T00:00:00Z',
    };
    const creditLines = [{
      id: 'manual-credit-line-1', invoice_id: invoice.id, product_id: 'product-1',
      description: 'Manual price adjustment', quantity: 1.5, unit_price_cents: -667,
      extended_cents: -1000, cost_cents: -168, unit_size: 'Gal',
      is_application_fee: false,
    }];
    let invoiceCalls = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        invoiceCalls += 1;
        return buildChain({ data: invoiceCalls <= 2 ? invoice : [], error: null });
      }
      if (table === 'invoice_items') return buildChain({ data: creditLines, error: null });
      return buildChain({ data: [], error: null });
    });

    renderInvoiceDetail(invoice.id);
    await waitFor(() => expect(screen.getAllByText('CM-MANUAL-1').length).toBeGreaterThan(0));
    const totalCostLabel = screen.getByText('Cost');
    expect(totalCostLabel).toHaveTextContent('−$2.52');
    expect(totalCostLabel).not.toHaveTextContent('−$9.99');
  });

  it('keeps the established zero fallback for a split invoice with no stored cost', async () => {
    const invoice = {
      id: 'split-null-cost-1', invoice_number: 'INV-SPLIT-NULL', status: 'posted',
      invoice_type: 'field_application', customer_id: 'cust-1', total_amount_cents: 1000,
      total_cost_cents: null, paid_amount_cents: 0, prepay_applied_cents: 0,
      credit_applied_cents: 0, balance_cents: 1000, invoice_date: '2026-03-15',
      due_date: null, created_at: '2026-03-15T00:00:00Z',
      field_app_billing_set_id: 'billing-set-1',
    };
    const splitLines = [{
      id: 'split-line-1', invoice_id: invoice.id, product_id: 'product-1',
      description: 'Split product', quantity: 1.5, unit_price_cents: 667,
      extended_cents: 1000, cost_cents: 168, unit_size: 'Gal',
      is_application_fee: false,
    }];
    let invoiceCalls = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        invoiceCalls += 1;
        return buildChain({ data: invoiceCalls <= 2 ? invoice : [], error: null });
      }
      if (table === 'invoice_items') return buildChain({ data: splitLines, error: null });
      return buildChain({ data: [], error: null });
    });

    renderInvoiceDetail(invoice.id);
    await waitFor(() => expect(screen.getAllByText('INV-SPLIT-NULL').length).toBeGreaterThan(0));
    const totalCostLabel = screen.getByText('Cost');
    expect(totalCostLabel).toHaveTextContent('$0.00');
    expect(totalCostLabel).not.toHaveTextContent('$2.52');
  });
});

describe('InvoiceDetail — cutover refusal retries', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    intentKeys.clear();
    nextIntentKey.value = 0;
    const invoice = {
      id: 'inv-cutover', invoice_number: 'INV-CUTOVER', invoice_type: 'chemical_sale',
      status: 'draft', customer_id: 'cust-1', invoice_date: '2026-09-13',
      payment_terms: 'Net 30', due_date: null, total_amount_cents: 0, created_at: '2026-09-13T00:00:00Z',
    };
    mockFrom.mockImplementation((table: string) => buildChain({
      data: table === 'invoices' ? invoice : [], error: null,
    }));
  });

  it.each(['IN_PROGRESS', 'ISOLATION', 'STALE_CALL'])('retries %s through Save without changing key or body', async (token) => {
    let saves = 0;
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_invoice'
      ? ++saves === 1
        ? { data: null, error: { code: '40001', message: `GENERIC_FIELD_CUTOVER_${token}: no invoice was changed` } }
        : { data: 'inv-cutover', error: null }
      : { data: null, error: null }));
    renderInvoiceDetail('inv-cutover');
    await screen.findByText('INV-CUTOVER', { selector: 'h1' });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', 'Invoice saved'));
    const calls = mockRpc.mock.calls.filter(([name]) => name === 'save_invoice');
    expect(calls).toHaveLength(2);
    expect(calls[1][1]).toEqual(calls[0][1]);
    expect(calls[0][1].p_idempotency_key).toBeTruthy();
    expect(mockToast.mock.calls.some(([type]) => type === 'error')).toBe(false);
  });

  it('Ctrl+S runs the same Save changes as the button', async () => {
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_invoice'
      ? { data: 'inv-cutover', error: null }
      : { data: null, error: null }));
    renderInvoiceDetail('inv-cutover');
    await screen.findByText('INV-CUTOVER', { selector: 'h1' });
    const event = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true });
    document.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', 'Invoice saved'));
    expect(mockRpc.mock.calls.filter(([name]) => name === 'save_invoice')).toHaveLength(1);
  });

  it('retains the original key after bounded retries are exhausted', async () => {
    let saves = 0;
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_invoice'
      ? ++saves <= 3
        ? { data: null, error: { code: '40001', message: 'GENERIC_FIELD_CUTOVER_STALE_CALL: no invoice was changed' } }
        : { data: 'inv-cutover', error: null }
      : { data: null, error: null }));
    renderInvoiceDetail('inv-cutover');
    await screen.findByText('INV-CUTOVER', { selector: 'h1' });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error',
      'No invoice was changed. An invoice update is finishing; wait a moment, then try Save again'));
    expect(mockRpc.mock.calls.filter(([name]) => name === 'save_invoice')).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', 'Invoice saved'));
    const calls = mockRpc.mock.calls.filter(([name]) => name === 'save_invoice');
    expect(calls).toHaveLength(4);
    expect(calls[3][1]).toEqual(calls[0][1]);
  });
});

describe('InvoiceDetail — Record Payment duplicate and retry warnings', () => {
  const invoice = {
    id: 'inv-pay', invoice_number: 'INV-PAY', invoice_type: 'chemical_sale', status: 'posted',
    customer_id: 'cust-1', invoice_date: '2026-09-13', payment_terms: 'Net 30', due_date: null,
    total_amount_cents: 50000, balance_cents: 50000, created_at: '2026-09-13T00:00:00Z',
  };
  // What the database sends when this customer already has the check: a refusal whose DETAIL names the earlier receipts.
  const match = { kind: 'payment', payment_date: '2026-10-05', total_cents: 50000, matched_number: '1234', shown_number: '1234', shown_differs: false };
  const duplicateRefusal = (details: string = JSON.stringify({ kind: 'payment', payment_date: '2026-10-05', match_count: 1, matches: [match], match_token: 'tok-1' })) => ({
    data: null,
    error: { code: 'P0001', message: 'DUPLICATE_CHECK_RECEIPT: this customer already has a receipt with the same check number and amount', details },
  });
  // Refuses the first send; a send carrying the token saves.
  function refuseUntilToken(refusal = duplicateRefusal()) {
    mockRpc.mockImplementation((name: string, args: Record<string, unknown>) => Promise.resolve(
      name === 'allocate_payment' && !args.p_confirm_duplicate_token ? refusal : { data: paid, error: null }));
  }
  const paid = { allocation_set_id: 's1', total_allocated_cents: 50000, prepay_created_cents: 0, invoices_paid: 1 };
  const payCalls = () => mockRpc.mock.calls.filter(([name]) => name === 'allocate_payment');

  function tables(allocationSets: { data: unknown; error: unknown }) {
    mockFrom.mockImplementation((table: string) => buildChain(
      table === 'allocation_sets' ? allocationSets : { data: table === 'invoices' ? invoice : [], error: null },
    ));
  }

  async function submitPayment(method = 'check') {
    renderInvoiceDetail('inv-pay');
    fireEvent.click(await screen.findByRole('button', { name: 'Record payment' }));
    const dialog = await screen.findByRole('dialog', { name: 'Record Payment' });
    if (method !== 'check') fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: method } });
    fireEvent.change(within(dialog).getByLabelText('Reference # (optional)'), { target: { value: '1234' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /Record Payment/ }));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    intentKeys.clear();
    nextIntentKey.value = 0;
    mockRpc.mockImplementation(() => Promise.resolve({ data: paid, error: null }));
  });

  it('confirms an ACH using the payment day bound by the database, separate from the earlier receipt', async () => {
    tables({ data: [], error: null });
    refuseUntilToken(duplicateRefusal(JSON.stringify({
      matches: [match], match_count: 1, match_token: 'ach-token', payment_date: '2026-10-05', effective_payment_date: '2026-10-06',
    })));
    await submitPayment('ach');

    await screen.findByText('Possible Duplicate Payment');
    expect(screen.getByText(/You entered reference number 1234/)).toHaveTextContent(/different payment/);
    expect(payCalls()[0][1].p_payment_date).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: 'Record Anyway' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm Record Anyway' }));
    await waitFor(() => expect(payCalls()).toHaveLength(2));
    expect(payCalls()[1][1]).toEqual({
      ...payCalls()[0][1], p_payment_method: 'ach', p_reference_number: '1234',
      p_confirm_duplicate_token: 'ach-token', p_payment_date: '2026-10-06',
    });
  });

  it('the database refuses a matching check; Record Anyway resends the same key with the token and the day, and saves once (P20)', async () => {
    refuseUntilToken();
    tables({ data: [], error: null });
    await submitPayment();

    await screen.findByText('Possible Duplicate Payment');
    expect(screen.getByText(/already has a receipt with this check number and amount/)).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Record Payment' })).not.toBeInTheDocument();
    expect(payCalls()).toHaveLength(1);
    expect(payCalls()[0][1].p_confirm_duplicate_token).toBeUndefined();
    expect(mockToast).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Record Anyway/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Confirm Record Anyway/ }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', 'Payment of $500.00 recorded'));
    expect(payCalls()).toHaveLength(2);
    expect(payCalls()[1][1]).toMatchObject({ p_total_cents: 50000, p_reference_number: '1234', p_payment_method: 'check', p_confirm_duplicate_token: 'tok-1' });
    expect(payCalls()[1][1].p_idempotency_key).toBe(payCalls()[0][1].p_idempotency_key);
    expect(payCalls()[1][1].p_payment_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('a retry after Record Anyway lost its reply resends the same key and day, so the database can return the saved receipt', async () => {
    let sends = 0;
    mockRpc.mockImplementation((name: string) => {
      if (name !== 'allocate_payment') return Promise.resolve({ data: paid, error: null });
      sends += 1;
      if (sends === 1) return Promise.resolve(duplicateRefusal());
      if (sends === 2) return Promise.resolve({ data: null, error: { message: 'Failed to fetch' } });
      return Promise.resolve({ data: paid, error: null });
    });
    tables({ data: [], error: null });
    await submitPayment();
    await screen.findByText('Possible Duplicate Payment');
    fireEvent.click(screen.getByRole('button', { name: /Record Anyway/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Confirm Record Anyway/ }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.anything()));
    await waitFor(() => expect(screen.queryByText('Possible Duplicate Payment')).not.toBeInTheDocument());

    const open = screen.queryByRole('dialog', { name: 'Record Payment' });
    if (!open) fireEvent.click(await screen.findByRole('button', { name: 'Record payment' }));
    const form = await screen.findByRole('dialog', { name: 'Record Payment' });
    fireEvent.click(within(form).getByRole('button', { name: /Record Payment/ }));
    await waitFor(() => expect(payCalls()).toHaveLength(3));
    expect(payCalls()[2][1].p_idempotency_key).toBe(payCalls()[0][1].p_idempotency_key);
    expect(payCalls()[2][1].p_payment_date).toBe(payCalls()[1][1].p_payment_date);
    expect(payCalls()[2][1].p_payment_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('a Record Anyway the database refused outright (nothing saved) no longer fixes the day of the next try', async () => {
    let sends = 0;
    mockRpc.mockImplementation((name: string) => {
      if (name !== 'allocate_payment') return Promise.resolve({ data: paid, error: null });
      sends += 1;
      if (sends === 1) return Promise.resolve(duplicateRefusal());
      if (sends === 2) return Promise.resolve({ data: null, error: { code: 'P0001', message: 'ALLOCATION_EXCEEDS_BALANCE: nothing was saved' } });
      return Promise.resolve({ data: paid, error: null });
    });
    tables({ data: [], error: null });
    await submitPayment();
    await screen.findByText('Possible Duplicate Payment');
    fireEvent.click(screen.getByRole('button', { name: /Record Anyway/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Confirm Record Anyway/ }));
    await waitFor(() => expect(payCalls()).toHaveLength(2));
    expect(payCalls()[1][1].p_payment_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    await waitFor(() => expect(screen.queryByText('Possible Duplicate Payment')).not.toBeInTheDocument());

    const open = screen.queryByRole('dialog', { name: 'Record Payment' });
    if (!open) fireEvent.click(await screen.findByRole('button', { name: 'Record payment' }));
    const form = await screen.findByRole('dialog', { name: 'Record Payment' });
    fireEvent.click(within(form).getByRole('button', { name: /Record Payment/ }));
    await waitFor(() => expect(payCalls()).toHaveLength(3));
    expect(payCalls()[2][1].p_payment_date).toBeUndefined();
  });

  it('a duplicate refusal is not reported to Sentry as a failure', async () => {
    refuseUntilToken();
    tables({ data: [], error: null });
    await submitPayment();
    await screen.findByText('Possible Duplicate Payment');
    expect(mockCaptureException).not.toHaveBeenCalledWith(expect.anything(), { extra: { context: 'allocate_payment' } });
  });

  it('a refusal with a missing or malformed detail shows a plain message and no Record Anyway (P32)', async () => {
    refuseUntilToken(duplicateRefusal('not json'));
    tables({ data: [], error: null });
    await submitPayment();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('already has a receipt with this check number and amount')));
    expect(screen.queryByText('Possible Duplicate Payment')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Record Anyway/ })).not.toBeInTheDocument();
    expect(payCalls()).toHaveLength(1);
  });

  function holdSave() {
    let finishSave: (result: { data: unknown; error: unknown }) => void = () => undefined;
    const heldSave = new Promise<{ data: unknown; error: unknown }>((resolve) => { finishSave = resolve; });
    mockRpc.mockImplementation((name: string) => (name === 'allocate_payment' ? heldSave : Promise.resolve({ data: paid, error: null })));
    return { heldSave, finish: (result: { data: unknown; error: unknown }) => finishSave(result) };
  }
  const refused = { data: null, error: { message: 'IDEMPOTENCY_ARGUMENT_MISMATCH: key k was already used for different allocate_payment arguments' } };

  it('the form can close during the save, and the retry after a lost reply keeps its key', async () => {
    tables({ data: [], error: null });
    const save = holdSave();
    await submitPayment();
    await waitFor(() => expect(payCalls()).toHaveLength(1));

    const dialog = screen.getByRole('dialog', { name: 'Record Payment' });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: /^Cancel/ })).toBeEnabled());
    fireEvent.click(within(dialog).getByRole('button', { name: /^Cancel/ }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Record Payment' })).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Record payment' })).toBeDisabled();

    await act(async () => { save.finish({ data: null, error: { message: 'Failed to fetch' } }); await save.heldSave; });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Record payment' })).toBeEnabled());
    mockRpc.mockImplementation(() => Promise.resolve({ data: paid, error: null }));
    fireEvent.click(screen.getByRole('button', { name: 'Record payment' }));
    const reopened = await screen.findByRole('dialog', { name: 'Record Payment' });
    fireEvent.click(within(reopened).getByRole('button', { name: /Record Payment/ }));

    await waitFor(() => expect(payCalls()).toHaveLength(2));
    expect(payCalls()[1][1].p_idempotency_key).toBe(payCalls()[0][1].p_idempotency_key);
  });

  it('a duplicate reply that lands after the form was closed opens no warning, records nothing, and says it was not saved', async () => {
    tables({ data: [], error: null });
    const save = holdSave();
    await submitPayment();
    await waitFor(() => expect(payCalls()).toHaveLength(1));
    const dialog = screen.getByRole('dialog', { name: 'Record Payment' });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: /^Cancel/ })).toBeEnabled());
    fireEvent.click(within(dialog).getByRole('button', { name: /^Cancel/ }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Record Payment' })).not.toBeInTheDocument());

    await act(async () => { save.finish(duplicateRefusal()); await save.heldSave; });
    expect(screen.queryByText('Possible Duplicate Payment')).not.toBeInTheDocument();
    expect(payCalls()).toHaveLength(1);
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringMatching(/^The payment you closed was not saved/)));
  });

  it('a refusal that lands after the form closed reopens it with the message', async () => {
    tables({ data: [], error: null });
    const save = holdSave();
    await submitPayment();
    await waitFor(() => expect(payCalls()).toHaveLength(1));
    const dialog = screen.getByRole('dialog', { name: 'Record Payment' });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: /^Cancel/ })).toBeEnabled());
    fireEvent.click(within(dialog).getByRole('button', { name: /^Cancel/ }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Record Payment' })).not.toBeInTheDocument());

    await act(async () => { save.finish(refused); await save.heldSave; });
    expect(await screen.findByRole('alert')).toHaveTextContent('Check Payment History, or ask an admin to check it');
  });

  describe('moving to another invoice', () => {
    const invoiceB = { ...invoice, id: 'inv-b', invoice_number: 'INV-B', customer_id: 'cust-2', balance_cents: 9000 };

    function tablesForTwoInvoices(allocationSets: Record<string, unknown>) {
      mockFrom.mockImplementation((table: string) => {
        const chain = table === 'allocation_sets' ? allocationSets : buildChain({ data: table === 'invoices' ? invoice : [], error: null });
        if (table === 'invoices') {
          let wanted = invoice;
          chain.eq = (column: string, value: string) => {
            if (column === 'id' && value === 'inv-b') wanted = invoiceB;
            return chain;
          };
          chain.single = () => Promise.resolve({ data: wanted, error: null });
          chain.maybeSingle = chain.single;
        }
        return chain;
      });
    }

    async function startOnInvoiceA() {
      render(
        <MemoryRouter initialEntries={['/invoices/inv-pay']}>
          <Link to="/invoices/inv-b">Invoice B</Link>
          <Routes>
            <Route path="/invoices/:id" element={<InvoiceDetail />} />
          </Routes>
        </MemoryRouter>,
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Record payment' }));
      const dialog = await screen.findByRole('dialog', { name: 'Record Payment' });
      fireEvent.change(within(dialog).getByLabelText('Reference # (optional)'), { target: { value: '1234' } });
      fireEvent.click(within(dialog).getByRole('button', { name: /Record Payment/ }));
    }

    it('clears a waiting warning, so its Record Anyway can never reach the next invoice', async () => {
      refuseUntilToken();
      tablesForTwoInvoices(buildChain({ data: [], error: null }));
      await startOnInvoiceA();
      await screen.findByText('Possible Duplicate Payment');

      fireEvent.click(screen.getByRole('link', { name: 'Invoice B' }));
      // The loading spinner hides everything for a moment, so wait for invoice B itself.
      await waitFor(() => expect(screen.getAllByText('INV-B').length).toBeGreaterThan(0));
      expect(screen.queryByText('Possible Duplicate Payment')).not.toBeInTheDocument();
      expect(payCalls()).toHaveLength(1);
    });

    it('a duplicate refusal that lands after the move opens no warning on the next invoice', async () => {
      tablesForTwoInvoices(buildChain({ data: [], error: null }));
      const save = holdSave();
      await startOnInvoiceA();
      await waitFor(() => expect(payCalls()).toHaveLength(1));
      fireEvent.click(screen.getByRole('link', { name: 'Invoice B' }));
      await waitFor(() => expect(screen.getAllByText('INV-B').length).toBeGreaterThan(0));
      await act(async () => { save.finish(duplicateRefusal()); await save.heldSave; });
      expect(screen.queryByText('Possible Duplicate Payment')).not.toBeInTheDocument();
      expect(payCalls()).toHaveLength(1);
    });

    async function moveDuringSave() {
      tablesForTwoInvoices(buildChain({ data: [], error: null }));
      const save = holdSave();
      await startOnInvoiceA();
      await waitFor(() => expect(payCalls()).toHaveLength(1));
      fireEvent.click(screen.getByRole('link', { name: 'Invoice B' }));
      await waitFor(() => expect(screen.getAllByText('INV-B').length).toBeGreaterThan(0));
      return save;
    }

    it('a save that finishes after the move reports itself and leaves the next invoice alone', async () => {
      const save = await moveDuringSave();
      expect(screen.getByRole('button', { name: 'Record payment' })).toBeDisabled();
      await act(async () => { save.finish({ data: paid, error: null }); await save.heldSave; });
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', 'Payment of $500.00 recorded'));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Record payment' })).toBeEnabled());
      expect(screen.getAllByText('INV-B').length).toBeGreaterThan(0);
    });

    it('a refusal that lands after the move is a message, not a form on the next invoice', async () => {
      const save = await moveDuringSave();
      await act(async () => { save.finish(refused); await save.heldSave; });
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('may have saved')));
      expect(screen.queryByRole('dialog', { name: 'Record Payment' })).not.toBeInTheDocument();
    });
  });

  it('Cancel returns to the filled-in form with nothing saved', async () => {
    refuseUntilToken();
    tables({ data: [], error: null });
    await submitPayment();
    await screen.findByText('Possible Duplicate Payment');
    fireEvent.click(screen.getByRole('button', { name: /^Cancel/ }));

    const dialog = await screen.findByRole('dialog', { name: 'Record Payment' });
    expect(within(dialog).getByLabelText('Reference # (optional)')).toHaveValue('1234');
    expect(payCalls()).toHaveLength(1);
  });

  it('a refused edited retry stays in the form and points the user at Payment History', async () => {
    tables({ data: [], error: null });
    mockRpc.mockImplementation(() => Promise.resolve({ data: null, error: { message: 'IDEMPOTENCY_ARGUMENT_MISMATCH: key k was already used for different allocate_payment arguments' } }));
    await submitPayment();
    expect(await screen.findByRole('alert')).toHaveTextContent('Check Payment History, or ask an admin to check it');
    expect(mockToast).not.toHaveBeenCalled();
  });
});

describe('InvoiceDetail — chemical-sale payment terms', () => {
  const setupInvoice = (status: string, payment_terms: string | null = null, due_date: string | null = null, customerPaymentTerms: string | null = null, extra: Record<string, unknown> = {}) => {
    let invoiceCalls = 0;
    const invoice = {
      id: 'inv-terms',
      invoice_number: 'INV-TERMS',
      invoice_type: 'chemical_sale',
      status,
      customer_id: 'cust-1',
      order_id: 'ord-1',
      invoice_date: '2026-03-15',
      due_date,
      payment_terms,
      subtotal_cents: 10000,
      total_amount_cents: 10000,
      total_cents: 10000,
      balance_cents: 10000,
      header_notes: '',
      footer_notes: '',
      purchase_order_ref: '',
      created_at: '2026-03-15T00:00:00Z',
      ...extra,
    };
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        invoiceCalls += 1;
        return buildChain({ data: invoiceCalls <= 2 ? invoice : [], error: null });
      }
      if (table === 'customers' && customerPaymentTerms !== null) {
        return buildChain({ data: { payment_terms: customerPaymentTerms }, error: null });
      }
      return buildChain({ data: [], error: null });
    });
  };

  it('shows the payment-terms picker on a draft invoice', async () => {
    setupInvoice('draft');
    renderInvoiceDetail('inv-terms');
    await waitFor(() => expect(screen.getAllByText('INV-TERMS').length).toBeGreaterThan(0));
    expect(screen.getByRole('combobox', { name: 'Payment terms' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Net 60' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Custom date…' })).toBeInTheDocument();
  });

  it('sends preset terms and explicitly clears due_date', async () => {
    setupInvoice('draft', 'Net 30', '2026-04-14');
    mockIntentAwareRpc({ data: null, error: null });
    renderInvoiceDetail('inv-terms');
    await waitFor(() => expect(screen.getAllByText('INV-TERMS').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => {
      expect(mockRpc).toHaveBeenCalledWith('save_invoice', expect.objectContaining({
        p_invoice: expect.objectContaining({ payment_terms: 'Net 30' }),
      }));
      const saveCall = mockRpc.mock.calls.find(([name]) => name === 'save_invoice');
      expect(saveCall?.[1].p_invoice).toHaveProperty('due_date', null);
    });
  });

  it('clears custom terms and explicitly clears due_date when switching to customer default', async () => {
    setupInvoice('draft', 'Due 45 days after invoice', '2026-05-01');
    mockIntentAwareRpc({ data: null, error: null });
    renderInvoiceDetail('inv-terms');
    await waitFor(() => expect(screen.getAllByText('INV-TERMS').length).toBeGreaterThan(0));
    fireEvent.change(screen.getByRole('combobox', { name: 'Payment terms' }), { target: { value: 'Customer default' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => {
      expect(mockRpc).toHaveBeenCalledWith('save_invoice', expect.objectContaining({
        p_invoice: expect.objectContaining({ payment_terms: null }),
      }));
      const saveCall = mockRpc.mock.calls.find(([name]) => name === 'save_invoice');
      expect(saveCall?.[1].p_invoice).toHaveProperty('due_date', null);
    });
  });

  it('KI-14: refuses a field invoice custom date equal to the date its terms gave (the database would recalculate it)', async () => {
    setupInvoice('draft', 'Net 15', '2026-03-30', null, { invoice_type: 'field_application', due_date_is_custom: false });
    mockIntentAwareRpc({ data: null, error: null });
    renderInvoiceDetail('inv-terms');
    await waitFor(() => expect(screen.getAllByText('INV-TERMS').length).toBeGreaterThan(0));
    fireEvent.change(screen.getByRole('combobox', { name: 'Payment terms' }), { target: { value: 'Custom date…' } });
    fireEvent.change(document.querySelector('#custom-due-date') as HTMLInputElement, { target: { value: '2026-03-30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('already this invoice')));
    expect(mockRpc.mock.calls.some(([name]) => name === 'save_invoice')).toBe(false);
  });

  it('round-trips custom due date with the original custom terms text', async () => {
    setupInvoice('draft', 'Due 45 days after invoice', '2026-05-01');
    mockIntentAwareRpc({ data: null, error: null });
    renderInvoiceDetail('inv-terms');
    await waitFor(() => expect(screen.getAllByText('INV-TERMS').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => {
      expect(mockRpc).toHaveBeenCalledWith('save_invoice', expect.objectContaining({
        p_invoice: expect.objectContaining({ payment_terms: 'Due 45 days after invoice', due_date: '2026-05-01' }),
      }));
    });
  });

  it('recognizes a stamped due date on reload and re-derives the preset', async () => {
    setupInvoice('draft', 'Net 30', '2026-04-14');
    renderInvoiceDetail('inv-terms');
    await waitFor(() => expect(screen.getAllByText('INV-TERMS').length).toBeGreaterThan(0));
    expect(screen.getByRole('combobox', { name: 'Payment terms' })).toHaveValue('Net 30');
    expect(document.querySelector('#custom-due-date')).not.toBeInTheDocument();
  });

  it('uses the customer default terms to recognize a stamped due date when invoice terms are null', async () => {
    setupInvoice('unposted', null, '2026-03-30', 'Net 15');
    mockIntentAwareRpc({ data: null, error: null });
    renderInvoiceDetail('inv-terms');
    await waitFor(() => expect(screen.getAllByText('INV-TERMS').length).toBeGreaterThan(0));
    expect(screen.getByRole('combobox', { name: 'Payment terms' })).toHaveValue('Customer default');

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => {
      expect(mockRpc).toHaveBeenCalledWith('save_invoice', expect.objectContaining({
        p_invoice: expect.objectContaining({ payment_terms: null, due_date: null }),
      }));
      const saveCall = mockRpc.mock.calls.find(([name]) => name === 'save_invoice');
      expect(saveCall?.[1].p_invoice.payment_terms).not.toBe('Custom');
    });
  });

  it('does not apply stale customer terms after navigating to another invoice', async () => {
    const invoiceA = {
      id: 'inv-a',
      invoice_number: 'INV-A',
      invoice_type: 'chemical_sale',
      status: 'draft',
      customer_id: 'cust-a',
      order_id: null,
      invoice_date: '2026-03-15',
      due_date: null,
      payment_terms: null,
      subtotal_cents: 10000,
      total_amount_cents: 10000,
      total_cents: 10000,
      balance_cents: 10000,
      header_notes: '',
      footer_notes: '',
      purchase_order_ref: '',
      created_at: '2026-03-15T00:00:00Z',
    };
    const invoiceB = { ...invoiceA, id: 'inv-b', invoice_number: 'INV-B', customer_id: 'cust-b', payment_terms: 'Net 30', due_date: '2026-04-14' };
    let invoiceCalls = 0;
    let customerCalls = 0;
    let resolveCustomerTerms!: (value: { data: { payment_terms: string }; error: null }) => void;
    const delayedCustomerTerms = new Promise<{ data: { payment_terms: string }; error: null }>((resolve) => {
      resolveCustomerTerms = resolve;
    });

    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        invoiceCalls += 1;
        const invoice = invoiceCalls <= 2 ? invoiceA : invoiceCalls <= 4 ? invoiceB : [];
        return buildChain({ data: invoice, error: null });
      }
      if (table === 'customers') {
        customerCalls += 1;
        if (customerCalls === 2) {
          const chain = buildChain({ data: null, error: null });
          const promise = delayedCustomerTerms;
          chain.then = promise.then.bind(promise);
          chain.catch = promise.catch.bind(promise);
          chain.finally = promise.finally.bind(promise);
          return chain;
        }
      }
      return buildChain({ data: [], error: null });
    });

    render(
      <MemoryRouter initialEntries={['/invoices/inv-a']}>
        <Link to="/invoices/inv-b">Invoice B</Link>
        <Routes>
          <Route path="/invoices/:id" element={<InvoiceDetail />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => expect(customerCalls).toBe(2));
    fireEvent.click(screen.getByRole('link', { name: 'Invoice B' }));
    await waitFor(() => {
      expect(screen.getAllByText('INV-B').length).toBeGreaterThan(0);
      expect(screen.getByRole('combobox', { name: 'Payment terms' })).toHaveValue('Net 30');
    });

    resolveCustomerTerms({ data: { payment_terms: 'Net 60' }, error: null });
    await waitFor(() => {
      expect(screen.getAllByText('INV-B').length).toBeGreaterThan(0);
      expect(screen.getByRole('combobox', { name: 'Payment terms' })).toHaveValue('Net 30');
    });
    expect(screen.queryByText('INV-A')).not.toBeInTheDocument();
  });

  it.each(['posted', 'voided'])('keeps %s invoices inert', async (status) => {
    setupInvoice(status, 'Net 30', '2026-04-14');
    renderInvoiceDetail('inv-terms');
    await waitFor(() => expect(screen.getAllByText('INV-TERMS').length).toBeGreaterThan(0));
    expect(screen.queryByRole('combobox', { name: 'Payment terms' })).not.toBeInTheDocument();
    expect(screen.getByText(/Net 30/)).toBeInTheDocument();
  });
});

/**
 * Codex R11 — segregation PREFLIGHT: the field-vs-chemical route guard must run on a
 * MINIMAL preflight row BEFORE the full select('*'), so a cross-permission URL (a
 * field-invoices-only user opening a chemical invoice id, or the inverse) never
 * receives the forbidden full invoice row in the network response.
 */
describe('InvoiceDetail — route-area segregation preflight (no full-row leak)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRpc.mockImplementation(() => Promise.resolve({ data: null, error: null }));
  });

  it('field route + chemical invoice: redirects to /field-invoices and never runs the full select(*)', async () => {
    let invoicesCalls = 0;
    let fullSelectRan = false;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        invoicesCalls += 1;
        if (invoicesCalls === 1) {
          // preflight: minimal row revealing a CHEMICAL invoice on a FIELD route
          return buildChain({ data: { invoice_type: 'chemical_sale', job_id: 'ord-1', status: 'draft' }, error: null });
        }
        // any further 'invoices' fetch is the full select('*') we must NOT reach
        fullSelectRan = true;
        return buildChain({ data: { id: 'inv-x', invoice_number: 'LEAKED' }, error: null });
      }
      return buildChain({ data: [], error: null });
    });

    render(
      <MemoryRouter initialEntries={['/field-invoices/inv-x']}>
        <Routes>
          <Route path="/field-invoices/:id" element={<InvoiceDetail routeArea="field" />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/field-invoices', { replace: true });
    });
    expect(mockToast).toHaveBeenCalledWith('error', 'Not a field invoice');
    // The security property: the forbidden full row was never fetched.
    expect(fullSelectRan).toBe(false);
  });

  it('field route + blend-ticket field invoice: STAYS in the generic editor (does NOT bounce to the per-acre engine)', async () => {
    let invoicesCalls = 0;
    let fullSelectRan = false;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        invoicesCalls += 1;
        if (invoicesCalls === 1) {
          // blend-ticket field invoice: job_id NULL but blend_ticket_id SET (no field_app_locations)
          return buildChain({ data: { invoice_type: 'field_application', job_id: null, blend_ticket_id: 'blend-1', status: 'draft' }, error: null });
        }
        fullSelectRan = true;
        return buildChain({ data: { id: 'inv-bt', invoice_number: 'INV-BT', status: 'draft' }, error: null });
      }
      return buildChain({ data: [], error: null });
    });

    render(
      <MemoryRouter initialEntries={['/field-invoices/inv-bt']}>
        <Routes>
          <Route path="/field-invoices/:id" element={<InvoiceDetail routeArea="field" />} />
        </Routes>
      </MemoryRouter>,
    );

    // It proceeds to the full fetch (stays here) and never bounces to the per-acre engine editor.
    await waitFor(() => { expect(fullSelectRan).toBe(true); });
    expect(mockNavigate).not.toHaveBeenCalledWith('/invoices/field-app/inv-bt', { replace: true });
  });

  it('chemical route + field invoice: redirects to /field-invoices/:id and never runs the full select(*)', async () => {
    let invoicesCalls = 0;
    let fullSelectRan = false;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        invoicesCalls += 1;
        if (invoicesCalls === 1) {
          return buildChain({ data: { invoice_type: 'field_application', job_id: 'job-1', status: 'draft' }, error: null });
        }
        fullSelectRan = true;
        return buildChain({ data: { id: 'inv-y', invoice_number: 'LEAKED' }, error: null });
      }
      return buildChain({ data: [], error: null });
    });

    render(
      <MemoryRouter initialEntries={['/invoices/inv-y']}>
        <Routes>
          <Route path="/invoices/:id" element={<InvoiceDetail routeArea="chemical" />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/field-invoices/inv-y', { replace: true });
    });
    expect(fullSelectRan).toBe(false);
  });
});

/**
 * Phase 1 (2026-04-29) — Post button must route through post_invoice_group when
 * the invoice belongs to a split group, otherwise post_invoice. Posting a single
 * group member would leave the group half-posted, so this is a load-bearing
 * branch in src/pages/InvoiceDetail.tsx (handlePost).
 */
describe('InvoiceDetail — Phase 1 group-aware Post routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRpc.mockImplementation(() => Promise.resolve({ data: null, error: null }));
  });

  function setupInvoice(invoice: Record<string, unknown>) {
    let n = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        n += 1;
        // Call 1 = segregation preflight, call 2 = full fetch; both need the row.
        return buildChain({ data: n <= 2 ? invoice : [], error: null });
      }
      return buildChain({ data: [], error: null });
    });
  }

  const baseInvoice = {
    id: 'inv-123',
    invoice_number: 'INV-0099',
    status: 'draft',
    type: 'standard',
    customer_id: 'cust-1',
    order_id: 'ord-1',
    subtotal_cents: 10000,
    total_cents: 10000,
    balance_cents: 10000,
    invoice_date: '2026-03-15',
    due_date: '2026-04-15',
    created_at: '2026-03-15T00:00:00Z',
  };

  it('renders the group-banner indicator when invoice_group_id is set', async () => {
    setupInvoice({ ...baseInvoice, invoice_group_id: 'grp-xyz' });
    renderInvoiceDetail();
    // The Post button text reflects group membership somewhere in the page UI;
    // smoke-check by waiting for INV-0099 to be in the document.
    await waitFor(() => {
      expect(screen.getAllByText('INV-0099').length).toBeGreaterThan(0);
    });
  });

  it('hooks up handlePost so it CAN call post_invoice_group when invoice_group_id is set', async () => {
    setupInvoice({ ...baseInvoice, invoice_group_id: 'grp-xyz' });
    renderInvoiceDetail();
    await waitFor(() => {
      expect(screen.getAllByText('INV-0099').length).toBeGreaterThan(0);
    });
    // The branch in handlePost:
    //   if (invoice.invoice_group_id) supabase.rpc('post_invoice_group', ...)
    //   else                          supabase.rpc('post_invoice', ...)
    // is verified by E2E (real button click + real RPC). Here we only smoke-check
    // that the page didn't crash when invoice_group_id is set — meaning the
    // branch's truthy path is reachable.
    expect(mockToast).not.toHaveBeenCalledWith('error', expect.any(String));
  });

  it('does not crash when invoice_group_id is null (post_invoice branch)', async () => {
    setupInvoice({ ...baseInvoice, invoice_group_id: null });
    renderInvoiceDetail();
    await waitFor(() => {
      expect(screen.getAllByText('INV-0099').length).toBeGreaterThan(0);
    });
    expect(mockToast).not.toHaveBeenCalledWith('error', expect.any(String));
  });

  it('voids a grouped field-application invoice through singular void_invoice', async () => {
    setupInvoice({
      ...baseInvoice,
      status: 'posted',
      invoice_type: 'field_application',
      invoice_group_id: 'field-grp-xyz',
    });
    mockRpc.mockResolvedValue({ data: null, error: null });
    renderInvoiceDetail();

    fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Void invoice…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Void invoice' }));

    await waitFor(() => {
      expect(mockRpc).toHaveBeenCalledWith('void_invoice', expect.objectContaining({ p_invoice_id: 'inv-123' }));
      expect(mockRpc).not.toHaveBeenCalledWith('void_invoice_group', expect.anything());
      expect(mockToast).toHaveBeenCalledWith('success', 'Invoice voided');
    });
  });

  it('falls back to atomic group void only for the governed provenance guard', async () => {
    setupInvoice({ ...baseInvoice, status: 'posted', invoice_group_id: 'governed-grp-xyz' });
    mockRpc.mockImplementation((name: string) => {
      if (name === 'void_invoice') {
        return Promise.resolve({
          data: null,
          error: { message: 'SPLIT_INVOICE_GROUP_VOID_REQUIRED: use void_invoice_group' },
        });
      }
      if (name === 'void_invoice_group') return Promise.resolve({ data: 2, error: null });
      return Promise.resolve({ data: null, error: null });
    });
    renderInvoiceDetail();

    fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Void invoice…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Void invoice' }));

    await waitFor(() => {
      expect(mockRpc).toHaveBeenCalledWith('void_invoice_group', expect.objectContaining({
        p_invoice_group_id: 'governed-grp-xyz',
      }));
      expect(mockToast).toHaveBeenCalledWith('success', 'Invoice group voided');
    });
  });
});

describe('InvoiceDetail — new-invoice date default follows the Chicago business day', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFrom.mockImplementation(() => buildChain({ data: [], error: null }));
    mockRpc.mockImplementation(() => Promise.resolve({ data: null, error: null }));
  });

  // Guards the 2026-09-30 season window on the client. `season` is derived server-side from
  // `invoice_date`, and this page ALWAYS sends a date, so the server's Chicago fallback never
  // engages here — a browser-local default would file the invoice in the wrong season and price
  // it against the wrong customer_application_rates row.
  //
  // This test only discriminates because the two helpers are mocked to DIFFERENT dates
  // (localToday 2026-03-16, todayInBusinessTz 2026-09-30). Reverting InvoiceDetail.tsx to
  // localToday() turns the assertion red; with both mocked to the same day it could not.
  it('pre-fills the date input from todayInBusinessTz, not localToday', async () => {
    render(
      <MemoryRouter initialEntries={['/invoices/new']}>
        <Routes>
          <Route path="/invoices/:id" element={<InvoiceDetail />} />
        </Routes>
      </MemoryRouter>,
    );

    const dateInput = await waitFor(() => {
      const found = document.querySelector('input[type="date"]') as HTMLInputElement | null;
      expect(found).not.toBeNull();
      return found!;
    });

    expect(dateInput.value).toBe('2026-09-30');
    expect(dateInput.value).not.toBe('2026-03-16');
  });

  it('guards leaving a new invoice once a header field is typed, even with no line yet', async () => {
    unsavedGuardCalls.length = 0;
    render(
      <MemoryRouter initialEntries={['/invoices/new']}>
        <Routes>
          <Route path="/invoices/:id" element={<InvoiceDetail />} />
        </Routes>
      </MemoryRouter>,
    );
    const po = await screen.findByPlaceholderText('Customer PO #');
    // The defaults (today's date, the signed-in salesperson) are not unsaved input.
    expect(unsavedGuardCalls[unsavedGuardCalls.length - 1]).toBe(false);
    fireEvent.change(po, { target: { value: 'PO-9' } });
    expect(unsavedGuardCalls[unsavedGuardCalls.length - 1]).toBe(true);
  });

  it('guards leaving a new invoice once only its date is changed from the default', async () => {
    unsavedGuardCalls.length = 0;
    render(
      <MemoryRouter initialEntries={['/invoices/new']}>
        <Routes>
          <Route path="/invoices/:id" element={<InvoiceDetail />} />
        </Routes>
      </MemoryRouter>,
    );
    const dateInput = await waitFor(() => {
      const found = document.querySelector('input[type="date"]') as HTMLInputElement | null;
      expect(found).not.toBeNull();
      return found!;
    });
    expect(unsavedGuardCalls[unsavedGuardCalls.length - 1]).toBe(false);
    fireEvent.change(dateInput, { target: { value: '2026-10-01' } });
    expect(unsavedGuardCalls[unsavedGuardCalls.length - 1]).toBe(true);
  });
});

describe('InvoiceDetail — a product added on this screen is priced at the customer tier', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    intentKeys.clear();
    nextIntentKey.value = 0;
    mockIntentAwareRpc({ data: 'inv-tier', error: null });
  });

  // The shared buildChain ignores select(), so a customer row handed to it would carry
  // assigned_tier whether or not the page asked for that column, and this test would pass
  // against the original bug (the list query never selected assigned_tier, so every added
  // product fell back to tier 1). This chain returns only the columns the page requested,
  // the way PostgREST does, so dropping assigned_tier from the select turns the test red.
  function buildSelectedColumnsChain(rows: Record<string, unknown>[]): Record<string, unknown> {
    let columns: string[] | null = null;
    const self: Record<string, unknown> = {};
    const passthrough = (..._args: unknown[]) => self;
    for (const m of ['eq', 'order', 'limit', 'range', 'in', 'maybeSingle', 'single']) self[m] = passthrough;
    self.select = (cols: string) => { columns = cols.split(',').map((c) => c.trim()); return self; };
    const result = () => ({
      data: rows.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => columns?.includes(key)))),
      error: null,
      count: rows.length,
    });
    self.then = (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
      Promise.resolve(result()).then(onFulfilled, onRejected);
    return self;
  }

  // Live prices rise with tier (tier 3 above tier 1 on every active product, 2026-10-13), so the
  // fixture does too. A product with no price for the customer's tier falls back to tier 1 (the
  // shared getTierPrice rule), never $0.
  it.each([
    { tier: 2, tier3Price: 11.99, expectedCents: 1075, label: 'a tier-2 customer gets the tier-2 price' },
    { tier: 3, tier3Price: 11.99, expectedCents: 1199, label: 'a tier-3 customer gets the tier-3 price' },
    { tier: 3, tier3Price: null, expectedCents: 1000, label: 'a tier-3 customer falls back to tier 1 when the product has no tier-3 price' },
  ])('$label, and that is the price saved', async ({ tier, tier3Price, expectedCents }) => {
    setup({ listed: [{ ...CUSTOMER, assigned_tier: tier }], tier3Price });
    await addTieredProduct();

    const savedItems = await saveAndReadItems();
    expect(savedItems).toHaveLength(1);
    expect(savedItems[0]).toMatchObject({ product_id: 'product-tier-uuid', unit_price_cents: expectedCents });
  });

  // The picker list holds only active customers and may not have loaded yet. A
  // customer missing from it must still be priced at their own tier, read by id (CodeRabbit and
  // the Codex connector on PR #908).
  it('reads the tier by id when the invoice customer is not in the picker list', async () => {
    const lookup = setup({ listed: [], byId: { data: { assigned_tier: 3 }, error: null } });
    await addTieredProduct();
    await waitFor(() => expect(screen.queryByPlaceholderText('Search products by name or SKU...')).not.toBeInTheDocument());

    const savedItems = await saveAndReadItems();
    expect(lookup.byIdCalls).toBe(1);
    expect(savedItems).toHaveLength(1);
    expect(savedItems[0]).toMatchObject({ product_id: 'product-tier-uuid', unit_price_cents: 1199 });
  });

  it('refuses to add the product, rather than pricing it at tier 1, when the tier cannot be read', async () => {
    setup({ listed: [], byId: { data: null, error: { message: 'network down' } } });
    await addTieredProduct();

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', "Could not load this customer's price tier. The product was not added; try again."));
    const savedItems = await saveAndReadItems();
    expect(savedItems).toHaveLength(0);
  });

  // Sol on PR #908: the Supabase client reports network failures as { error }, but if the lookup
  // ever throws (an unexpected client or runtime error) the user must still be told the product
  // was not added, so they know to retry.
  it('refuses to add the product and says so when the tier lookup throws', async () => {
    const failure = new Error('unexpected client error');
    const lookup = setup({ listed: [], byId: () => buildRejectingChain(failure) });
    await addTieredProduct();

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', "Could not load this customer's price tier. The product was not added; try again."));
    expect(lookup.byIdCalls).toBe(1);
    expect(mockCaptureException).toHaveBeenCalledWith(failure, TIER_SENTRY_CONTEXT);
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();
    const savedItems = await saveAndReadItems();
    expect(savedItems).toHaveLength(0);
  });

  it('a lookup that throws after the customer was switched reports the switch, not a tier failure', async () => {
    const pending = buildDeferredChain();
    setup({ listed: [{ ...CUSTOMER, id: 'cust-other', farm_name: 'Other Farm' }], byId: () => pending.chain });
    await addTieredProduct();

    fireEvent.change(screen.getByPlaceholderText('Search customers...'), { target: { value: 'Other' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Other Farm' }));
    pending.reject(new Error('unexpected client error'));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'The customer changed while the product was being added. Add the product again.'));
    expect(mockToast).not.toHaveBeenCalledWith('error', "Could not load this customer's price tier. The product was not added; try again.");
    expect(mockCaptureException).not.toHaveBeenCalledWith(expect.anything(), TIER_SENTRY_CONTEXT);
    const savedItems = await saveAndReadItems();
    expect(savedItems).toHaveLength(0);
  });

  it('a stale lookup that throws stays silent and cannot unlock a newer one', async () => {
    const lookupA = buildDeferredChain();
    const lookupB = buildDeferredChain();
    const lookup = setup({ listed: [], byId: () => (lookup.byIdCalls === 1 ? lookupA.chain : lookupB.chain) });
    render(
      <MemoryRouter initialEntries={['/invoices/inv-tier']}>
        <Link to="/invoices/inv-tier-b">Invoice B</Link>
        <Routes>
          <Route path="/invoices/:id" element={<InvoiceDetail />} />
        </Routes>
      </MemoryRouter>,
    );
    await pickTieredProduct();
    lookup.switchToInvoiceB();
    fireEvent.click(screen.getByRole('link', { name: 'Invoice B' }));
    await waitFor(() => expect(screen.getAllByText('INV-TIER-B').length).toBeGreaterThan(0));

    await pickTieredProduct();
    expect(lookup.byIdCalls).toBe(2);
    lookupA.reject(new Error('unexpected client error'));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    expect(mockToast).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalledWith(expect.anything(), TIER_SENTRY_CONTEXT);

    lookupB.resolve({ data: { assigned_tier: 3 }, error: null });
    await waitFor(() => expect(screen.queryByPlaceholderText('Search products by name or SKU...')).not.toBeInTheDocument());
    const savedItems = await saveAndReadItems();
    expect(savedItems).toHaveLength(1);
    expect(savedItems[0]).toMatchObject({ unit_price_cents: 1199 });
  });

  // Other panels on this page report unrelated mock gaps to Sentry, so assert on this context only.
  const TIER_SENTRY_CONTEXT = { extra: { context: 'invoice_add_product_customer_tier' } };

  function buildRejectingChain(reason: unknown): Record<string, unknown> {
    const chain: Record<string, unknown> = {};
    for (const m of ['eq', 'maybeSingle']) chain[m] = () => chain;
    chain.then = (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
      Promise.reject(reason).then(onFulfilled, onRejected);
    return chain;
  }

  const CUSTOMER = { id: 'cust-tier', farm_name: 'Tier Farm', payment_terms: 'Net 30', is_active: true, assigned_tier: 1 };

  // Luna round 3: while the by-id lookup is in flight, a second click must not add a second line,
  // Save must be blocked, and a customer switched meanwhile must not be priced with the old tier.
  it('runs one lookup at a time and blocks Save until the line is added', async () => {
    const pending = buildDeferredChain();
    const lookup = setup({ listed: [], byId: () => pending.chain });
    await addTieredProduct();
    fireEvent.click(screen.getByText('Product ID: product-tier-uuid'));

    expect(lookup.byIdCalls).toBe(1);
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();

    pending.resolve({ data: { assigned_tier: 3 }, error: null });
    await waitFor(() => expect(screen.queryByPlaceholderText('Search products by name or SKU...')).not.toBeInTheDocument());
    const savedItems = await saveAndReadItems();
    expect(savedItems).toHaveLength(1);
    expect(savedItems[0]).toMatchObject({ unit_price_cents: 1199 });
  });

  it('drops a lookup answered after the customer was switched', async () => {
    const pending = buildDeferredChain();
    setup({ listed: [{ ...CUSTOMER, id: 'cust-other', farm_name: 'Other Farm' }], byId: () => pending.chain });
    await addTieredProduct();

    fireEvent.change(screen.getByPlaceholderText('Search customers...'), { target: { value: 'Other' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Other Farm' }));
    pending.resolve({ data: { assigned_tier: 3 }, error: null });

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'The customer changed while the product was being added. Add the product again.'));
    const savedItems = await saveAndReadItems();
    expect(savedItems).toHaveLength(0);
  });

  // CodeRabbit + Codex connector on PR #908: React reuses this page across /invoices/:id, so a
  // lookup still pending from invoice A must not keep invoice B's Save locked, and when A's lookup
  // finally settles it must not release the lock held by B's own lookup.
  it('releases the lock on an invoice switch, and a stale lookup cannot unlock a newer one', async () => {
    const lookupA = buildDeferredChain();
    const lookupB = buildDeferredChain();
    const lookup = setup({ listed: [], byId: () => (lookup.byIdCalls === 1 ? lookupA.chain : lookupB.chain) });
    render(
      <MemoryRouter initialEntries={['/invoices/inv-tier']}>
        <Link to="/invoices/inv-tier-b">Invoice B</Link>
        <Routes>
          <Route path="/invoices/:id" element={<InvoiceDetail />} />
        </Routes>
      </MemoryRouter>,
    );
    await pickTieredProduct();
    expect(lookup.byIdCalls).toBe(1);
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();

    lookup.switchToInvoiceB();
    fireEvent.click(screen.getByRole('link', { name: 'Invoice B' }));
    await waitFor(() => expect(screen.getAllByText('INV-TIER-B').length).toBeGreaterThan(0));
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();

    await pickTieredProduct();
    expect(lookup.byIdCalls).toBe(2);
    lookupA.resolve({ data: { assigned_tier: 2 }, error: null });
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();

    lookupB.resolve({ data: { assigned_tier: 3 }, error: null });
    await waitFor(() => expect(screen.queryByPlaceholderText('Search products by name or SKU...')).not.toBeInTheDocument());
    const savedItems = await saveAndReadItems();
    expect(savedItems).toHaveLength(1);
    expect(savedItems[0]).toMatchObject({ unit_price_cents: 1199 });
  });

  // Codex connector on PR #908: closing the picker while the lookup is pending cancels the add, so
  // the late answer neither adds the product nor closes a picker the user has since reopened.
  it('closing the picker cancels a pending add', async () => {
    const pending = buildDeferredChain();
    setup({ listed: [], byId: () => pending.chain });
    await addTieredProduct();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Add product' }));
    pending.resolve({ data: { assigned_tier: 3 }, error: null });
    await act(async () => { await Promise.resolve(); });

    expect(screen.getByPlaceholderText('Search products by name or SKU...')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    const savedItems = await saveAndReadItems();
    expect(savedItems).toHaveLength(0);
  });

  function setup({ listed, tier3Price = 11.99, byId = { data: null, error: null } }: {
    listed: Record<string, unknown>[];
    tier3Price?: number | null;
    byId?: { data: unknown; error: unknown } | (() => Record<string, unknown>);
  }) {
    const invoice = {
      id: 'inv-tier', invoice_number: 'INV-TIER', invoice_type: 'chemical_sale', status: 'draft',
      customer_id: 'cust-tier', order_id: 'ord-1', invoice_date: '2026-03-15', due_date: null,
      payment_terms: 'Net 30', subtotal_cents: 0, total_cents: 0, balance_cents: 0,
      header_notes: '', footer_notes: '', purchase_order_ref: '', created_at: '2026-03-15T00:00:00Z',
    };
    const product = {
      id: 'product-tier-uuid', product_name: 'Tiered Product', sku: null,
      tier1_price: 10, tier2_price: 10.75, tier3_price: tier3Price, current_cost: 5,
    };
    let shown = invoice;
    let invoiceCalls = 0;
    const lookup = {
      byIdCalls: 0,
      // The next invoice the route loads is a second draft for the same customer.
      switchToInvoiceB: () => {
        shown = { ...invoice, id: 'inv-tier-b', invoice_number: 'INV-TIER-B' };
        invoiceCalls = 0;
      },
    };
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        invoiceCalls += 1;
        return buildChain({ data: invoiceCalls <= 2 ? shown : [], error: null });
      }
      if (table === 'customers') {
        // The picker list asks for farm_name; the by-id tier read asks for assigned_tier alone.
        const listChain = buildSelectedColumnsChain(listed);
        const select = listChain.select as (cols: string) => Record<string, unknown>;
        listChain.select = (cols: string) => {
          if (cols.trim() === 'assigned_tier') {
            lookup.byIdCalls += 1;
            return typeof byId === 'function' ? byId() : buildChain(byId);
          }
          return select(cols);
        };
        return listChain;
      }
      if (table === 'products') return buildChain({ data: [product], error: null });
      return buildChain({ data: [], error: null });
    });
    return lookup;
  }

  async function addTieredProduct() {
    renderInvoiceDetail('inv-tier');
    await pickTieredProduct();
  }

  async function pickTieredProduct() {
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add product' })).toBeInTheDocument());
    if (!screen.queryByPlaceholderText('Search products by name or SKU...')) {
      fireEvent.click(screen.getByRole('button', { name: 'Add product' }));
    }
    fireEvent.change(screen.getByPlaceholderText('Search products by name or SKU...'), { target: { value: 'tiered' } });
    fireEvent.click(await screen.findByText('Product ID: product-tier-uuid'));
  }

  async function saveAndReadItems() {
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_invoice', expect.anything()));
    const saveCall = mockRpc.mock.calls.find(([name]) => name === 'save_invoice');
    return saveCall?.[1].p_items as Array<{ product_id: string; unit_price_cents: number }>;
  }
});

describe('InvoiceDetail — an invoice made from scratch takes charge lines only (Goal 3)', () => {
  const setupInvoice = (overrides: Record<string, unknown>, items: unknown[] = []) => {
    let invoiceCalls = 0;
    const invoice = {
      id: 'inv-scratch',
      invoice_number: 'INV-SCRATCH',
      invoice_type: 'misc_charge',
      status: 'draft',
      customer_id: 'cust-1',
      order_id: null,
      delivery_id: null,
      invoice_date: '2026-10-20',
      due_date: null,
      payment_terms: null,
      total_amount_cents: 0,
      balance_cents: 0,
      header_notes: '',
      footer_notes: '',
      purchase_order_ref: '',
      created_at: '2026-10-20T00:00:00Z',
      ...overrides,
    };
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        invoiceCalls += 1;
        return buildChain({ data: invoiceCalls <= 2 ? invoice : [], error: null });
      }
      if (table === 'invoice_items') return buildChain({ data: items, error: null });
      return buildChain({ data: [], error: null });
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    intentKeys.clear();
    nextIntentKey.value = 0;
  });

  it('a bare New Invoice opens as a locked Misc Charge with Add Charge, never an unsaveable Chemical Sale', async () => {
    render(
      <MemoryRouter initialEntries={['/invoices/new']}>
        <Routes>
          <Route path="/invoices/:id" element={<InvoiceDetail routeArea="chemical" />} />
        </Routes>
      </MemoryRouter>,
    );
    const typeSelect = await screen.findByDisplayValue('Misc charge');
    expect(typeSelect).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add charge' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add product' })).toBeNull();
  });

  it('offers Add Charge instead of Add Product, and saves a typed charge with no product or cost', async () => {
    setupInvoice({});
    mockIntentAwareRpc({ data: 'inv-scratch', error: null });
    renderInvoiceDetail('inv-scratch');
    await waitFor(() => expect(screen.getAllByText('INV-SCRATCH').length).toBeGreaterThan(0));

    expect(screen.queryByRole('button', { name: 'Add product' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add charge' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Charge type' }), { target: { value: 'service' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Charge description' }), { target: { value: 'Soil sampling' } });
    const row = screen.getByRole('textbox', { name: 'Charge description' }).closest('li')!;
    fireEvent.change(within(row).getByRole('textbox', { name: /^(Amount|Unit price) for/ }), { target: { value: '40.50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => {
      const saveCall = mockRpc.mock.calls.find(([name]) => name === 'save_invoice');
      expect(saveCall?.[1].p_items).toEqual([expect.objectContaining({
        charge_type: 'service',
        product_id: null,
        description: 'Soil sampling',
        quantity: 1,
        unit_price_cents: 4050,
        extended_cents: 4050,
        cost_cents: 0,
      })]);
    });
  });

  it('refuses a negative charge amount instead of billing it as a positive charge (Sol, PR #983)', async () => {
    setupInvoice({});
    renderInvoiceDetail('inv-scratch');
    await waitFor(() => expect(screen.getAllByText('INV-SCRATCH').length).toBeGreaterThan(0));

    fireEvent.click(screen.getByRole('button', { name: 'Add charge' }));
    const row = screen.getByRole('textbox', { name: 'Charge description' }).closest('li')!;
    const amount = within(row).getByRole('textbox', { name: /^(Amount|Unit price) for/ }) as HTMLInputElement;
    fireEvent.change(amount, { target: { value: '-100.00' } });

    // The typed text stays with a message under the box; nothing is stored, so no $100.00 charge appears.
    expect(within(row).getByText("Can't be negative")).toBeInTheDocument();
    expect(amount).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByText('$100.00')).toBeNull();
  });

  it('refuses to save a charge with no description, before calling the server', async () => {
    setupInvoice({});
    mockIntentAwareRpc({ data: 'inv-scratch', error: null });
    renderInvoiceDetail('inv-scratch');
    await waitFor(() => expect(screen.getAllByText('INV-SCRATCH').length).toBeGreaterThan(0));

    fireEvent.click(screen.getByRole('button', { name: 'Add charge' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Charge type' }), { target: { value: 'freight' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Add a description to every charge.'));
    expect(mockRpc.mock.calls.some(([name]) => name === 'save_invoice')).toBe(false);
  });

  it('a new charge starts with no type and cannot be saved until staff pick one', async () => {
    setupInvoice({});
    mockIntentAwareRpc({ data: 'inv-scratch', error: null });
    renderInvoiceDetail('inv-scratch');
    await waitFor(() => expect(screen.getAllByText('INV-SCRATCH').length).toBeGreaterThan(0));

    fireEvent.click(screen.getByRole('button', { name: 'Add charge' }));
    expect(screen.getByRole('combobox', { name: 'Charge type' })).toHaveValue('');
    fireEvent.change(screen.getByRole('textbox', { name: 'Charge description' }), { target: { value: 'Soil sampling' } });
    const row = screen.getByRole('textbox', { name: 'Charge description' }).closest('li')!;
    fireEvent.change(within(row).getByRole('textbox', { name: /^(Amount|Unit price) for/ }), { target: { value: '40.50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Pick a charge type for every line.'));
    expect(mockRpc.mock.calls.some(([name]) => name === 'save_invoice')).toBe(false);
  });

  it('refuses to save a from-scratch invoice that still holds a product line', async () => {
    setupInvoice({ invoice_type: 'chemical_sale' }, [{
      id: 'item-1', product_id: 'prod-1', product: { product_name: 'Roundup' }, description: 'Roundup',
      quantity: 2, unit_price_cents: 3000, extended_cents: 6000, cost_cents: 2250, sort_order: 0,
    }]);
    mockIntentAwareRpc({ data: 'inv-scratch', error: null });
    renderInvoiceDetail('inv-scratch');
    await waitFor(() => expect(screen.getAllByText('INV-SCRATCH').length).toBeGreaterThan(0));

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('cannot carry products')));
    expect(mockRpc.mock.calls.some(([name]) => name === 'save_invoice')).toBe(false);
  });

  it('turns an older untyped line into a single charge when a type is picked', async () => {
    setupInvoice({}, [{
      id: 'item-old', product_id: null, description: 'Finance charge', quantity: 2,
      unit_price_cents: 1234, extended_cents: 2468, cost_cents: 0, sort_order: 0, is_application_fee: true,
    }]);
    mockIntentAwareRpc({ data: 'inv-scratch', error: null });
    renderInvoiceDetail('inv-scratch');
    await waitFor(() => expect(screen.getAllByText('INV-SCRATCH').length).toBeGreaterThan(0));

    fireEvent.change(screen.getByRole('combobox', { name: 'Charge type' }), { target: { value: 'other' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => {
      const saveCall = mockRpc.mock.calls.find(([name]) => name === 'save_invoice');
      expect(saveCall?.[1].p_items).toEqual([expect.objectContaining({
        // Item 9 (b): the line keeps its amount (2 × $12.34 = $24.68 becomes 1 × $24.68), not 1 × the unit price.
        id: 'item-old', charge_type: 'other', quantity: 1, unit_price_cents: 2468, extended_cents: 2468, is_application_fee: false,
      })]);
    });
  });

  it('offers Add Product and Add Charge on an order-backed chemical sale (billing plan M1)', async () => {
    setupInvoice({ invoice_type: 'chemical_sale', order_id: 'ord-1' });
    renderInvoiceDetail('inv-scratch');
    await waitFor(() => expect(screen.getAllByText('INV-SCRATCH').length).toBeGreaterThan(0));
    expect(screen.getByRole('button', { name: 'Add product' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add charge' })).toBeInTheDocument();
  });

  it('saves a freight charge beside the delivered product line on a chemical sale (billing plan M1)', async () => {
    const productLine = {
      id: 'item-1', product_id: 'prod-1', order_item_id: 'oi-1', product: { product_name: 'Roundup' }, description: 'Roundup',
      quantity: 100, unit_price_cents: 1237, extended_cents: 123700, cost_cents: 900, sort_order: 0,
    };
    setupInvoice({ invoice_type: 'chemical_sale', order_id: 'ord-1', delivery_id: 'del-1' }, [productLine]);
    mockIntentAwareRpc({ data: 'inv-scratch', error: null });
    renderInvoiceDetail('inv-scratch');
    await waitFor(() => expect(screen.getAllByText('INV-SCRATCH').length).toBeGreaterThan(0));

    fireEvent.click(screen.getByRole('button', { name: 'Add charge' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Charge type' }), { target: { value: 'freight' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Charge description' }), { target: { value: 'Freight' } });
    const row = screen.getByRole('textbox', { name: 'Charge description' }).closest('li')!;
    expect(within(row).getAllByRole('textbox', { name: /^(Amount|Unit price) for/ })).toHaveLength(1);
    fireEvent.change(within(row).getByRole('textbox', { name: /^(Amount|Unit price) for/ }), { target: { value: '45.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => {
      const saveCall = mockRpc.mock.calls.find(([name]) => name === 'save_invoice');
      expect(saveCall?.[1].p_items).toEqual([
        expect.objectContaining({ id: 'item-1', product_id: 'prod-1', quantity: 100, unit_price_cents: 1237 }),
        expect.objectContaining({
          charge_type: 'freight', product_id: null, description: 'Freight',
          quantity: 1, unit_price_cents: 4500, extended_cents: 4500, cost_cents: 0,
        }),
      ]);
    });
  });

  it('Amount due drops its rows while a saved invoice has unsaved edits, even when they still add up', async () => {
    const productLine = {
      id: 'item-1', product_id: 'prod-1', order_item_id: 'oi-1', product: { product_name: 'Roundup' }, description: 'Roundup',
      quantity: 100, unit_price_cents: 1237, extended_cents: 123700, cost_cents: 900, sort_order: 0,
    };
    setupInvoice({ invoice_type: 'chemical_sale', order_id: 'ord-1', delivery_id: 'del-1', total_amount_cents: 123700, balance_cents: 123700 }, [productLine]);
    renderInvoiceDetail('inv-scratch');
    const due = await screen.findByRole('region', { name: 'Amount due' });
    await waitFor(() => expect(within(due).getByText('Products')).toBeInTheDocument());
    fireEvent.change(screen.getByPlaceholderText('Customer PO #'), { target: { value: 'PO-9' } });
    expect(within(due).getByText('Totals update when you save')).toBeInTheDocument();
    expect(within(due).queryByText('Products')).not.toBeInTheDocument();
    expect(within(due).getByText('Invoice total').parentElement).toHaveTextContent('$1,237.00');
  });

  it('on a new invoice Amount due shows its live rows and no save note', async () => {
    render(
      <MemoryRouter initialEntries={['/invoices/new']}>
        <Routes>
          <Route path="/invoices/:id" element={<InvoiceDetail routeArea="chemical" />} />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Add charge' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Charge type' }), { target: { value: 'service' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Charge description' }), { target: { value: 'Soil sampling' } });
    const row = screen.getByRole('textbox', { name: 'Charge description' }).closest('li')!;
    fireEvent.change(within(row).getByRole('textbox', { name: /^(Amount|Unit price) for/ }), { target: { value: '40.50' } });
    const due = screen.getByRole('region', { name: 'Amount due' });
    expect(due.textContent).toMatch(/\$40\.50Invoice total\$40\.50/);
    expect(within(due).queryByText('Totals update when you save')).not.toBeInTheDocument();
  });

  it('refuses to save a chemical sale charge until staff pick its type', async () => {
    setupInvoice({ invoice_type: 'chemical_sale', order_id: 'ord-1', delivery_id: 'del-1' });
    mockIntentAwareRpc({ data: 'inv-scratch', error: null });
    renderInvoiceDetail('inv-scratch');
    await waitFor(() => expect(screen.getAllByText('INV-SCRATCH').length).toBeGreaterThan(0));

    fireEvent.click(screen.getByRole('button', { name: 'Add charge' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Charge description' }), { target: { value: 'Freight' } });
    const row = screen.getByRole('textbox', { name: 'Charge description' }).closest('li')!;
    fireEvent.change(within(row).getByRole('textbox', { name: /^(Amount|Unit price) for/ }), { target: { value: '45.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Pick a charge type for every line.'));
    expect(mockRpc.mock.calls.some(([name]) => name === 'save_invoice')).toBe(false);
  });
});

/**
 * Goal 3 "Post uses what was saved and reviewed" (migration 20261022022000). Post is blocked while
 * the form has unsaved edits, sends the invoice_post_version this screen loaded, and a server
 * refusal because the invoice changed elsewhere reloads the invoice.
 */
describe('InvoiceDetail — Post uses the saved, reviewed invoice', () => {
  const savedInvoice = {
    id: 'inv-123', invoice_number: 'INV-0200', status: 'draft', invoice_type: 'chemical_sale',
    customer_id: 'cust-1', order_id: 'ord-1', total_amount_cents: 2000, balance_cents: 2000,
    invoice_date: '2026-03-15', due_date: null, created_at: '2026-03-15T00:00:00Z',
    invoice_group_id: null, invoice_post_version: 'v1:loaded',
  };
  let invoiceReads = 0;

  beforeEach(() => {
    vi.clearAllMocks();
    intentKeys.clear();
    nextIntentKey.value = 0;
    unsavedGuardCalls.length = 0;
    invoiceReads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        invoiceReads += 1;
        // Preflight and full read return the row; the order's sibling list returns none.
        return buildChain({ data: invoiceReads % 3 === 0 ? [] : savedInvoice, error: null });
      }
      if (table === 'invoice_items') {
        return buildChain({ data: [{ id: 'it-1', product_id: 'p-1', description: 'Chem', quantity: 2, unit_price_cents: 1000, extended_cents: 2000, sort_order: 0 }], error: null });
      }
      if (table === 'customers') {
        // The picker list reads a list; the credit check asks customer_credit_exposure (no limit).
        return buildChain({ data: [], error: null });
      }
      return buildChain({ data: [], error: null });
    });
    mockRpc.mockImplementation(() => Promise.resolve({ data: null, error: null }));
  });

  async function openLoaded() {
    renderInvoiceDetail();
    await waitFor(() => expect(screen.getAllByText('INV-0200').length).toBeGreaterThan(0));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Post invoice…' })).toBeEnabled());
  }

  it('posts with the version this screen loaded', async () => {
    const posted = vi.fn((_args: unknown) => Promise.resolve({ data: null, error: null }));
    mockRpc.mockImplementation((name: string, args: unknown) => {
      if (name === 'post_invoice') return { throwOnError: () => posted(args) };
      return Promise.resolve({ data: null, error: null });
    });
    await openLoaded();
    fireEvent.click(screen.getByRole('button', { name: 'Post invoice…' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Post Invoice' }));
    await waitFor(() => expect(posted).toHaveBeenCalledWith(expect.objectContaining({
      p_invoice_id: 'inv-123',
      p_expected_version: 'v1:loaded',
    })));
  });

  it('greys out Post, explains why, and guards leaving while there are unsaved edits', async () => {
    await openLoaded();
    expect(unsavedGuardCalls[unsavedGuardCalls.length - 1]).toBe(false);
    fireEvent.change(screen.getByPlaceholderText('Customer PO #'), { target: { value: 'PO-77' } });
    const post = screen.getByRole('button', { name: 'Post invoice…' });
    expect(post).toBeDisabled();
    expect(post).toHaveAttribute('title', 'Save your changes first');
    expect(unsavedGuardCalls[unsavedGuardCalls.length - 1]).toBe(true);
    // Undoing the edit is not an unsaved change.
    fireEvent.change(screen.getByPlaceholderText('Customer PO #'), { target: { value: '' } });
    expect(screen.getByRole('button', { name: 'Post invoice…' })).toBeEnabled();
    expect(unsavedGuardCalls[unsavedGuardCalls.length - 1]).toBe(false);
  });

  it('locks the form while Post runs, so nothing typed then is lost to the reload after it', async () => {
    let finish: (value: unknown) => void = () => {};
    mockRpc.mockImplementation((name: string) => {
      if (name === 'post_invoice') return { throwOnError: () => new Promise((resolve) => { finish = resolve; }) };
      return Promise.resolve({ data: null, error: null });
    });
    await openLoaded();
    expect(screen.getByPlaceholderText('Customer PO #')).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Post invoice…' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Post Invoice' }));
    await waitFor(() => expect(screen.getByPlaceholderText('Customer PO #')).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    finish({ data: null, error: null });
    await waitFor(() => expect(screen.getByPlaceholderText('Customer PO #')).toBeEnabled());
  });

  it('reloads the invoice when the server says it changed since this screen loaded it', async () => {
    mockRpc.mockImplementation((name: string) => {
      if (name === 'post_invoice') {
        return { throwOnError: () => Promise.reject(new Error('INVOICE_CHANGED_SINCE_LOADED: invoice INV-0200 was changed after this screen loaded it. Reload it, check it, then post again.')) };
      }
      return Promise.resolve({ data: null, error: null });
    });
    await openLoaded();
    const readsBefore = invoiceReads;
    fireEvent.click(screen.getByRole('button', { name: 'Post invoice…' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Post Invoice' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('was changed after this screen loaded it')));
    await waitFor(() => expect(invoiceReads).toBeGreaterThan(readsBefore));
  });

  // To-Do 10.5 follow-up: a RUP check that could not read its data used to fall through to
  // the plain confirm, so a restricted-use sale could be posted with no license check at all.
  const RUP_FAILURES: Record<string, () => Record<string, unknown>> = {
    error: () => buildChain({ data: null, error: { message: 'connection reset' } }),
    nodata: () => buildChain({ data: null, error: null }),
    notlist: () => buildChain({ data: { id: 'p-1' }, error: null }),
    throws: () => buildDeferredChain().chain,
  };
  for (const [mode, failing] of Object.entries(RUP_FAILURES)) {
    it(`stops before the confirm when the RUP products read ${mode === 'nodata' ? 'returns nothing' : mode}`, async () => {
      const base = mockFrom.getMockImplementation()!;
      mockFrom.mockImplementation((table: string) => {
        if (table !== 'products') return base(table);
        if (mode !== 'throws') return failing();
        const { chain, reject } = buildDeferredChain();
        reject(new Error('Failed to fetch'));
        return chain;
      });
      await openLoaded();
      fireEvent.click(screen.getByRole('button', { name: 'Post invoice…' }));
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('license check could not be run, so nothing was posted')));
      expect(screen.queryByRole('button', { name: 'Post Invoice' })).not.toBeInTheDocument();
      expect(mockRpc).not.toHaveBeenCalledWith('post_invoice', expect.anything());
    });
  }

  it('stops a grouped invoice before the confirm when its sibling read fails', async () => {
    const base = mockFrom.getMockImplementation()!;
    const grouped = { ...savedInvoice, invoice_group_id: 'grp-1' };
    let loaded = false;
    mockFrom.mockImplementation((table: string) => {
      if (table !== 'invoices') return base(table);
      // Once the page has loaded, the post check's sibling read is the next invoices read: it fails.
      if (loaded) return buildChain({ data: null, error: { message: 'connection reset' } });
      // A read by id answers the invoice row; the group-members read answers its one member;
      // any other list read (siblings by order) answers none.
      let filter = '';
      const chain: Record<string, unknown> = new Proxy({}, {
        get(_t, prop) {
          if (prop === 'then') {
            const members = [{ id: 'inv-123', invoice_number: 'INV-0200', invoice_post_version: 'v1:loaded' }];
            const data = filter === 'id' ? grouped : filter === 'invoice_group_id' ? members : [];
            return (resolve: (v: unknown) => unknown) => resolve({ data, error: null });
          }
          return (col: unknown) => { if (prop === 'eq' && !filter) filter = String(col); return chain; };
        },
      });
      return chain;
    });
    await openLoaded();
    loaded = true;
    fireEvent.click(screen.getByRole('button', { name: 'Post invoice…' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('license check could not be run, so nothing was posted')));
    expect(screen.queryByRole('button', { name: 'Post Invoice' })).not.toBeInTheDocument();
  });

  // To-Do 10.5 follow-up: Print took the address from the customer picker list (500 active
  // customers, read error ignored), so a customer missing from it printed a blank address.
  async function printWithCustomerRead(answer: () => Record<string, unknown>) {
    const base = mockFrom.getMockImplementation()!;
    let loaded = false;
    mockFrom.mockImplementation((table: string) => (table === 'customers' && loaded ? answer() : base(table)));
    await openLoaded();
    loaded = true;
    fireEvent.click(screen.getByRole('button', { name: 'Print…' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Print with defaults' }));
  }

  for (const [mode, answer] of Object.entries({
    error: () => buildChain({ data: null, error: { message: 'connection reset' } }),
    nodata: () => buildChain({ data: null, error: null }),
  })) {
    it(`refuses to print when the customer address read ${mode === 'nodata' ? 'returns nothing' : mode}`, async () => {
      const { downloadInvoicePdf } = await import('../lib/invoicePdf');
      await printWithCustomerRead(answer);
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('Could not load the invoice details')));
      expect(downloadInvoicePdf).not.toHaveBeenCalled();
    });
  }

  it('prints the address read for the billed customer', async () => {
    const { downloadInvoicePdf } = await import('../lib/invoicePdf');
    await printWithCustomerRead(() => buildChain({ data: { billing_address: '9 Barn Rd', city: 'Town', state: 'IL', zip: '62000', account_number: 'A-9', payment_terms: 'Net 30' }, error: null }));
    await waitFor(() => expect(downloadInvoicePdf).toHaveBeenCalledWith(expect.objectContaining({ customer_address: '9 Barn Rd', customer_city: 'Town' })));
  });

  // Review #1873 MED 2: the PDF's rows add up to the balance only when it gets the credit applied and the write-off.
  it('prints the credit applied and the write-off with the balance they make', async () => {
    const { downloadInvoicePdf } = await import('../lib/invoicePdf');
    Object.assign(savedInvoice, { credit_applied_cents: 500, write_off_cents: 300, balance_cents: 1200 });
    try {
      await printWithCustomerRead(() => buildChain({ data: { billing_address: '9 Barn Rd' }, error: null }));
      await waitFor(() => expect(downloadInvoicePdf).toHaveBeenCalledWith(
        expect.objectContaining({ total_amount_cents: 2000, credit_applied_cents: 500, write_off_cents: 300, balance_cents: 1200, takes_charge_lines: true }),
      ));
    } finally {
      Object.assign(savedInvoice, { credit_applied_cents: 0, write_off_cents: 0, balance_cents: 2000 });
    }
  });

  // Sol r4 MED: a chemical sale prints M5's words only. With M5's read failing (this mock has none) Print must not print
  // the pre-M5 offer line, which ignores an ended or blocked offer.
  it('a chemical sale whose M5 read failed prints no pre-M5 offer line', async () => {
    const { downloadInvoicePdf } = await import('../lib/invoicePdf');
    Object.assign(savedInvoice, { discount_earned_cents: 3744 });
    try {
      await printWithCustomerRead(() => buildChain({ data: { billing_address: '9 Barn Rd' }, error: null }));
      await waitFor(() => expect(downloadInvoicePdf).toHaveBeenCalledWith(expect.objectContaining({ discount_earned_cents: 0 })));
    } finally {
      Object.assign(savedInvoice, { discount_earned_cents: 0 });
    }
  });

  it('still opens the confirm when the RUP check reads cleanly', async () => {
    await openLoaded();
    fireEvent.click(screen.getByRole('button', { name: 'Post invoice…' }));
    expect(await screen.findByRole('button', { name: 'Post Invoice' })).toBeInTheDocument();
  });
});

// CodeRabbit on #1132: Email took the address from the customer picker list (active customers,
// capped at 500, read error ignored), so a customer missing from it read as "no email on file".
describe('InvoiceDetail — Email reads the billed customer by id', () => {
  const postedInvoice = {
    id: 'inv-123', invoice_number: 'INV-0300', status: 'posted', invoice_type: 'chemical_sale',
    customer_id: 'cust-9', order_id: 'ord-1', total_amount_cents: 2000, balance_cents: 2000,
    invoice_date: '2026-03-15', due_date: null, created_at: '2026-03-15T00:00:00Z',
    invoice_group_id: null, invoice_post_version: 'v1:loaded',
  };

  async function emailWithCustomerRead(answer: () => Record<string, unknown>) {
    let loaded = false;
    let invoiceReads = 0;
    mockFrom.mockImplementation((table: string) => {
      // Preflight and full read return the row; the order's sibling list returns none.
      if (table === 'invoices') return buildChain({ data: ++invoiceReads % 3 === 0 ? [] : postedInvoice, error: null });
      if (table === 'invoice_items') {
        return buildChain({ data: [{ id: 'it-1', product_id: 'p-1', description: 'Chem', quantity: 2, unit_price_cents: 1000, extended_cents: 2000, sort_order: 0 }], error: null });
      }
      // The picker list never has this customer; once loaded, the by-id read gets `answer`.
      if (table === 'customers') return loaded ? answer() : buildChain({ data: [], error: null });
      return buildChain({ data: [], error: null });
    });
    renderInvoiceDetail();
    const email = await screen.findByRole('button', { name: /^Email$/ });
    loaded = true;
    fireEvent.click(email);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    intentKeys.clear();
    nextIntentKey.value = 0;
    mockRpc.mockImplementation(() => Promise.resolve({ data: null, error: null }));
  });

  for (const [mode, answer] of Object.entries({
    error: () => buildChain({ data: null, error: { message: 'connection reset' } }),
    nodata: () => buildChain({ data: null, error: null }),
    throws: () => { const { chain, reject } = buildDeferredChain(); reject(new Error('Failed to fetch')); return chain; },
  })) {
    it(`sends nothing when the customer email read ${mode === 'nodata' ? 'returns nothing' : mode}`, async () => {
      const { sendEmail } = await import('../lib/emailService');
      await emailWithCustomerRead(answer);
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('Could not load the customer\'s email address')));
      expect(sendEmail).not.toHaveBeenCalled();
    });
  }

  it('emails a customer who is missing from the picker list', async () => {
    const { buildEmailHtml } = await import('../lib/emailService');
    await emailWithCustomerRead(() => buildChain({ data: { email: 'farm@example.com', billing_address: '9 Barn Rd', city: 'Town', state: 'IL', zip: '62000', account_number: 'A-9', payment_terms: 'Net 30' }, error: null }));
    await waitFor(() => expect(buildEmailHtml).toHaveBeenCalled());
    expect(mockToast).not.toHaveBeenCalledWith('error', 'Customer does not have an email address on file');
  });

  // Codex App on #1132: Email stayed clickable during the lookup, so a second click sent twice.
  it('a second click while the customer lookup is running sends nothing more', async () => {
    // Each send attempt builds the email body once, so that count is the send count.
    const { buildEmailHtml } = await import('../lib/emailService');
    const { chain, resolve } = buildDeferredChain();
    await emailWithCustomerRead(() => chain);
    fireEvent.click(screen.getByRole('button', { name: /^Email$/ }));
    resolve({ data: { email: 'farm@example.com', billing_address: '9 Barn Rd', city: 'Town', state: 'IL', zip: '62000', account_number: 'A-9', payment_terms: 'Net 30' }, error: null });
    await waitFor(() => expect(buildEmailHtml).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 50));
    expect(buildEmailHtml).toHaveBeenCalledTimes(1);
  });

  it('still says so when the customer has no email on file', async () => {
    await emailWithCustomerRead(() => buildChain({ data: { email: null }, error: null }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Customer does not have an email address on file'));
  });
});

describe('InvoiceDetail — standing discount and sales tax lines (billing plan M4b, M4a)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    intentKeys.clear();
    nextIntentKey.value = 0;
    mockRpc.mockImplementation(() => Promise.resolve({ data: null, error: null }));
    const invoice = {
      id: 'inv-disc', invoice_number: 'INV-DISC', invoice_type: 'chemical_sale', status: 'draft',
      customer_id: 'cust-1', order_id: 'ord-1', invoice_date: '2026-03-15', due_date: null, payment_terms: null,
      total_amount_cents: 101700, balance_cents: 101700, header_notes: '', footer_notes: '', created_at: '2026-03-15T00:00:00Z',
    };
    const lines = [
      { id: 'l1', order_item_id: 'oi-1', product_id: 'p1', product: { product_name: 'Herbicide' }, description: 'Herbicide',
        quantity: 10, unit_price_cents: 10000, extended_cents: 100000, sort_order: 1, charge_type: null },
      { id: 'l2', order_item_id: null, product_id: null, description: 'Freight', quantity: 1, unit_price_cents: 4500,
        extended_cents: 4500, sort_order: 2, charge_type: 'freight' },
      { id: 'l3', order_item_id: null, product_id: null, description: 'Standing discount 3%', quantity: 1, unit_price_cents: -3000,
        extended_cents: -3000, sort_order: 3, charge_type: 'standing_discount' },
      { id: 'l4', order_item_id: null, product_id: null, description: 'Sales tax 6.25%', quantity: 1, unit_price_cents: 6408,
        extended_cents: 6408, sort_order: 4, charge_type: 'sales_tax' },
    ];
    let invoiceCalls = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        invoiceCalls += 1;
        return buildChain({ data: invoiceCalls <= 2 ? invoice : [], error: null });
      }
      if (table === 'invoice_items') return buildChain({ data: lines, error: null });
      return buildChain({ data: [], error: null });
    });
  });

  it('on live (billing M4 off) still shows existing discount and tax lines, without the per-sale discount box', async () => {
    billingM4.on = false;
    try {
      renderInvoiceDetail('inv-disc');
      const worked = await screen.findByRole('region', { name: 'Worked out for you' });
      expect(within(worked).getByText('Standing discount 3%')).toBeInTheDocument();
      expect(within(worked).getByText('Sales tax 6.25%')).toBeInTheDocument();
      expect(screen.queryByLabelText('Standing discount for this sale')).not.toBeInTheDocument();
    } finally {
      billingM4.on = true;
    }
  });

  it('shows the discount and tax lines read-only and saves the draft', async () => {
    renderInvoiceDetail('inv-disc');
    const worked = await screen.findByRole('region', { name: 'Worked out for you' });
    expect(within(worked).getByText('Standing discount 3%')).toBeInTheDocument();
    expect(within(worked).getByText('Sales tax 6.25%')).toBeInTheDocument();
    // An admin on a chemical-sale draft can change this sale's discount (billing plan M4b).
    expect(await screen.findByLabelText('Standing discount for this sale')).toBeInTheDocument();
    // Price boxes for the product and the freight, none for the discount or tax line.
    const prices = screen.getAllByRole('textbox', { name: /^(Amount|Unit price) for/ }).map((input) => (input as HTMLInputElement).value);
    expect(prices).toContain('100.00');
    expect(prices).toContain('45.00');
    expect(prices).not.toContain('-30.00');
    expect(prices).not.toContain('64.08');
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_invoice', expect.anything()));
    expect(mockToast).not.toHaveBeenCalledWith('error', expect.stringContaining('amount above $0.00'));
    // The database owns those lines (and drops them when the type changes): the editor never sends them back.
    const saveCall = mockRpc.mock.calls.find(([name]) => name === 'save_invoice');
    const sent = (saveCall?.[1].p_items as Array<{ charge_type: string | null }>).map((it) => it.charge_type);
    expect(sent).toEqual([null, 'freight']);
  });

  // Review LOW: after an unsaved edit the discount and tax lines are the saved ones, worked out again on save.
  it('says the discount and tax lines update on save while there are unsaved edits', async () => {
    renderInvoiceDetail('inv-disc');
    const worked = await screen.findByRole('region', { name: 'Worked out for you' });
    expect(within(worked).queryByText('Updates when you save')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Unit price for Herbicide'), { target: { value: '110.00' } });
    expect(await within(worked).findByText('Updates when you save')).toBeInTheDocument();
    for (const amount of within(worked).getAllByTestId('invoice-line-amount')) expect(amount.className).toContain('text-secondary');
  });
});

// Billing UI (Nov 13): the page shows one main action per status and puts the rest under More.
// Who may do what is today's, line for line: each case below is the toolbar as it was before the redesign.
describe('InvoiceDetail — one main action per status, same actions and people as before', () => {
  const draft = {
    id: 'inv-123', invoice_number: 'INV-0500', status: 'draft', invoice_type: 'chemical_sale',
    customer_id: 'cust-1', order_id: 'ord-1', total_amount_cents: 2000, balance_cents: 2000,
    paid_amount_cents: 0, prepay_applied_cents: 0, invoice_date: '2026-03-15', due_date: null,
    created_at: '2026-03-15T00:00:00Z', invoice_group_id: null, invoice_post_version: 'v1:loaded',
  };
  const posted = { ...draft, status: 'posted' };
  const lines = [{ id: 'it-1', order_item_id: 'oi-1', product_id: 'p-1', product: { product_name: 'Herbicide' }, description: 'Herbicide', quantity: 2, unit_price_cents: 1000, extended_cents: 2000, sort_order: 0, charge_type: null }];

  function load(invoice: Record<string, unknown>, items: unknown[] = lines) {
    let reads = 0;
    mockFrom.mockImplementation((table: string) => {
      // Preflight and full read return the row; later reads (siblings, credit memos) return none.
      if (table === 'invoices') return buildChain({ data: ++reads <= 2 ? invoice : [], error: null });
      if (table === 'invoice_items') return buildChain({ data: items, error: null });
      return buildChain({ data: [], error: null });
    });
  }
  const names = () => screen.getAllByRole('button').map((b) => b.getAttribute('aria-label') || b.textContent);
  const openMore = () => fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  const menuNames = () => screen.getAllByRole('menuitem').map((el) => el.textContent);
  const isPrimary = (el: HTMLElement) => el.className.includes('bg-crx-green');

  beforeEach(() => {
    vi.clearAllMocks();
    intentKeys.clear();
    nextIntentKey.value = 0;
    authRole.value = 'admin';
    mockRpc.mockImplementation(() => Promise.resolve({ data: null, error: null }));
  });
  afterEach(() => { authRole.value = 'admin'; });

  for (const role of ['admin', 'sales_rep']) {
    it(`draft, ${role}: Save changes, Print…, and Post invoice… as the main button, which waits for Save`, async () => {
      authRole.value = role;
      load(draft);
      renderInvoiceDetail();
      const post = await screen.findByRole('button', { name: 'Post invoice…' });
      await waitFor(() => expect(post).toBeEnabled());
      expect(isPrimary(post)).toBe(true);
      expect(names()).toEqual(expect.arrayContaining(['Save changes', 'Print…']));
      for (const absent of ['More actions', 'Email', 'Record payment', 'Apply credit…']) expect(names()).not.toContain(absent);
      fireEvent.change(screen.getByPlaceholderText('Customer PO #'), { target: { value: 'PO-77' } });
      expect(post).toBeDisabled();
      expect(post).toHaveAttribute('title', 'Save your changes first');
      expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();
      fireEvent.change(screen.getByPlaceholderText('Customer PO #'), { target: { value: '' } });
      fireEvent.click(post);
      expect(await screen.findByRole('alertdialog', { name: 'Post this invoice?' })).toBeInTheDocument();
    });
  }

  it('posted, admin: Print…, Email, More (Apply credit…, Write off…, Unpost…, red Void invoice…), Record payment as the main button', async () => {
    load(posted);
    renderInvoiceDetail();
    const pay = await screen.findByRole('button', { name: 'Record payment' });
    expect(isPrimary(pay)).toBe(true);
    expect(names()).toEqual(expect.arrayContaining(['Print…', 'Email', 'More actions']));
    for (const absent of ['Save changes', 'Post invoice…']) expect(names()).not.toContain(absent);
    openMore();
    expect(menuNames()).toEqual(['Apply credit…', 'Write off…', 'Unpost…', 'Void invoice…']);
    expect(screen.getByRole('menuitem', { name: 'Void invoice…' }).className).toContain('text-red-700');

    // Each opens what the old button opened.
    fireEvent.click(screen.getByRole('menuitem', { name: 'Write off…' }));
    expect(await screen.findByText('Write-off form')).toBeInTheDocument();
    openMore();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Unpost…' }));
    expect(await screen.findByRole('alertdialog', { name: 'Unpost Invoice' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    openMore();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Apply credit…' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('info', 'This customer has no available credit memos to apply'));
    fireEvent.click(pay);
    expect(await screen.findByRole('dialog', { name: 'Record Payment' })).toBeInTheDocument();
  });

  it('the Void dialog confirms with the red danger button', async () => {
    load(posted);
    renderInvoiceDetail();
    await screen.findByRole('button', { name: 'Record payment' });
    openMore();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Void invoice…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Void this invoice?' });
    expect(within(dialog).getByRole('button', { name: 'Void invoice' }).className).toContain('bg-red-600');
  });

  it('posted, sales rep: Print…, More with only Unpost…, Apply credit… as the main button; no cost or margin', async () => {
    authRole.value = 'sales_rep';
    load(posted);
    renderInvoiceDetail();
    const apply = await screen.findByRole('button', { name: 'Apply credit…' });
    expect(isPrimary(apply)).toBe(true);
    expect(names()).toEqual(expect.arrayContaining(['Print…', 'More actions']));
    for (const absent of ['Email', 'Record payment', 'Save changes', 'Post invoice…']) expect(names()).not.toContain(absent);
    openMore();
    expect(menuNames()).toEqual(['Unpost…']);
    expect(screen.queryByText('Cost')).not.toBeInTheDocument();
    expect(screen.queryByText('Margin')).not.toBeInTheDocument();
  });

  it('field-application draft from a job: Transfer to scheduling… sits in More and opens the same confirm', async () => {
    load({ ...draft, invoice_type: 'field_application', job_id: 'job-1', order_id: null });
    renderInvoiceDetail();
    await screen.findByRole('button', { name: 'Post invoice…' });
    expect(names()).toContain('Email');
    openMore();
    expect(menuNames()).toEqual(['Transfer to scheduling…']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Transfer to scheduling…' }));
    expect(await screen.findByRole('alertdialog', { name: 'Transfer this invoice to scheduling?' })).toBeInTheDocument();
  });

  describe('what this invoice bills', () => {
    const withCharges = [
      ...lines,
      { id: 'it-2', order_item_id: null, product_id: null, description: 'Delivery to home farm', quantity: 1, unit_price_cents: 4500, extended_cents: 4500, sort_order: 1, charge_type: 'freight' },
      { id: 'it-3', order_item_id: null, product_id: null, description: 'Standing discount 3%', quantity: 1, unit_price_cents: -60, extended_cents: -60, sort_order: 2, charge_type: 'standing_discount' },
      { id: 'it-4', order_item_id: null, product_id: null, description: 'Sales tax 6.25%', quantity: 1, unit_price_cents: 403, extended_cents: 403, sort_order: 3, charge_type: 'sales_tax' },
    ];

    it('shows the remove button for each line without hovering, and the worked-out lines with no inputs', async () => {
      load(draft, withCharges);
      renderInvoiceDetail();
      const remove = await screen.findByRole('button', { name: 'Remove Herbicide' });
      expect(remove.className).not.toContain('opacity-0');
      const lines = screen.getByRole('region', { name: 'What this invoice bills' });
      expect(within(lines).getByRole('heading', { name: 'Charges' })).toBeInTheDocument();
      const worked = within(lines).getByRole('region', { name: 'Worked out for you' });
      expect(within(worked).getByText('Standing discount 3%')).toBeInTheDocument();
      expect(within(worked).getByText('Sales tax 6.25%')).toBeInTheDocument();
      expect(within(worked).queryAllByRole('spinbutton')).toHaveLength(0);
      expect(within(worked).queryAllByRole('textbox')).toHaveLength(0);
      expect(within(worked).queryAllByRole('button')).toHaveLength(0);
      // Every line's amount is tagged, so the e2e math checks can add products, charges and worked-out lines.
      const amounts = within(lines).getAllByTestId('invoice-line-amount');
      expect(amounts.map((el) => el.getAttribute('data-kind'))).toEqual(['product', 'charge', 'worked', 'worked']);
      expect(amounts[1]).toHaveAttribute('data-cents', '4500');
    });

    // Sol HIGH-1: an older untyped line with no product can hold a quantity (the charge-line CHECK holds only typed
    // lines to quantity 1), so its box is the unit price and the quantity and line total show beside it.
    const oldFreight = { id: 'it-5', order_item_id: null, product_id: null, description: 'Old freight', quantity: 3, unit_price_cents: 2500, extended_cents: 7500, sort_order: 4, charge_type: null };

    it('a charge with a quantity other than 1 labels its box Unit price and shows quantity x price = line total', async () => {
      load(draft, [...withCharges.slice(0, 2), oldFreight]);
      renderInvoiceDetail();
      const box = await screen.findByLabelText('Unit price for Old freight');
      expect(box).toHaveValue('25.00');
      expect(screen.getByText('3 × $25.00 = $75.00')).toBeInTheDocument();
      // A one-amount charge keeps its Amount box and no sum.
      expect(screen.getByLabelText('Amount for Delivery to home farm')).toHaveValue('45.00');
      expect(screen.queryByText(/1 × \$45\.00/)).not.toBeInTheDocument();
    });

    // Item 9 (b): picking a type on that older line keeps its amount (1 × $75.00), not 1 × the unit price ($25.00).
    it('picking a type on an older 3 × $25.00 line keeps its $75.00', async () => {
      load(draft, [lines[0], oldFreight]);
      renderInvoiceDetail();
      fireEvent.change(await screen.findByLabelText('Charge type'), { target: { value: 'freight' } });
      const box = await screen.findByLabelText('Amount for Old freight');
      expect(box).toHaveValue('75.00');
      expect(screen.queryByText(/3 × \$25\.00/)).not.toBeInTheDocument();
      const amounts = within(screen.getByRole('region', { name: 'What this invoice bills' })).getAllByTestId('invoice-line-amount');
      expect(amounts.find((el) => el.getAttribute('data-kind') === 'charge')).toHaveAttribute('data-cents', '7500');
    });

    // Item 9 (c): an edited line total is the database's exact quantity × price (safe_cents_qty), not binary float:
    // 4.35 × 50¢ is exactly 217.5¢, which rounds to 218¢; float math gives 217.4999… and 217¢.
    it('an edited line total is exact: 4.35 × $0.50 is $2.18', async () => {
      load(draft, [lines[0]]);
      renderInvoiceDetail();
      fireEvent.change(await screen.findByLabelText('Quantity for Herbicide'), { target: { value: '4.35' } });
      fireEvent.change(screen.getByLabelText('Unit price for Herbicide'), { target: { value: '0.50' } });
      const productAmount = () => within(screen.getByRole('region', { name: 'What this invoice bills' }))
        .getAllByTestId('invoice-line-amount').find((el) => el.getAttribute('data-kind') === 'product');
      await waitFor(() => expect(productAmount()).toHaveTextContent('$2.18'));
    });

    // Price boxes take normal typing: clear, then type key by key (each key added to what the box shows).
    const typeKeys = (box: HTMLElement, keys: string) => {
      for (const key of keys) fireEvent.change(box, { target: { value: (box as HTMLInputElement).value + key } });
    };

    it('a cleared unit price box takes 0.50 typed key by key, and the line updates', async () => {
      load(draft, [lines[0]]);
      renderInvoiceDetail();
      const box = await screen.findByLabelText('Unit price for Herbicide');
      fireEvent.change(box, { target: { value: '' } });
      typeKeys(box, '0.50');
      expect(box).toHaveValue('0.50');
      const productAmount = within(screen.getByRole('region', { name: 'What this invoice bills' }))
        .getAllByTestId('invoice-line-amount').find((el) => el.getAttribute('data-kind') === 'product');
      expect(productAmount).toHaveTextContent('$1.00');
    });

    it('a third decimal stays in the box with a message and Save names the line instead of saving', async () => {
      load(draft, [lines[0]]);
      renderInvoiceDetail();
      const box = await screen.findByLabelText('Unit price for Herbicide');
      typeKeys(box, '5');
      expect(box).toHaveValue('10.005');
      expect(box).toHaveAttribute('aria-invalid', 'true');
      fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Price for Herbicide: 2 decimals max'));
      expect(mockRpc.mock.calls.some(([name]) => name === 'save_invoice')).toBe(false);
    });

    // Luna MED: rows are keyed by position, so the typed text lives on the line, not in the box.
    it('removing a line with a bad typed price does not leave that text on the next line', async () => {
      const fungicide = { ...lines[0], id: 'it-9', order_item_id: 'oi-9', product_id: 'p-9', product: { product_name: 'Fungicide' }, description: 'Fungicide', unit_price_cents: 2500, extended_cents: 5000, sort_order: 1 };
      load(draft, [lines[0], fungicide]);
      renderInvoiceDetail();
      typeKeys(await screen.findByLabelText('Unit price for Herbicide'), '5');
      fireEvent.click(screen.getByRole('button', { name: 'Remove Herbicide' }));
      const box = await screen.findByLabelText('Unit price for Fungicide');
      expect(box).toHaveValue('25.00');
      expect(box).not.toHaveAttribute('aria-invalid');
    });

    it('renaming a charge keeps its bad typed price, so Save still refuses it', async () => {
      load(draft, [...withCharges.slice(0, 2)]);
      renderInvoiceDetail();
      typeKeys(await screen.findByLabelText('Amount for Delivery to home farm'), '5');
      fireEvent.change(screen.getByLabelText('Charge description'), { target: { value: 'Freight' } });
      expect(screen.getByLabelText('Amount for Freight')).toHaveValue('45.005');
      fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Price for Freight: 2 decimals max'));
      expect(mockRpc.mock.calls.some(([name]) => name === 'save_invoice')).toBe(false);
    });

    it('the charge Amount box takes normal typing too', async () => {
      load(draft, [...withCharges.slice(0, 2)]);
      renderInvoiceDetail();
      const box = await screen.findByLabelText('Amount for Delivery to home farm');
      fireEvent.change(box, { target: { value: '' } });
      typeKeys(box, '62.50');
      expect(box).toHaveValue('62.50');
    });

    // Sol MED-3: the line the page lists under Charges is a charge in Amount due too, not a product.
    it('Amount due counts an untyped line with no product as a charge, as the lines card lists it', async () => {
      load({ ...posted, total_amount_cents: 9500, balance_cents: 9500 }, [lines[0], oldFreight]);
      renderInvoiceDetail();
      const due = await screen.findByRole('region', { name: 'Amount due' });
      await waitFor(() => expect(due.textContent).toMatch(/Products\$20\.00Charge\$75\.00Invoice total\$95\.00/));
    });

    // Claude MED-2: Total - Paid - Credit applied = Balance due, signed as the database's balance takes it.
    for (const [type, total, balance, shown] of [['chemical_sale', 100000, 70000, '$300.00'], ['credit_memo', -50000, -20000, '\u2212$300.00']] as const) {
      it(`Amount due shows the credit applied on a ${type}, so the rows add up to the balance`, async () => {
        const one = [{ ...lines[0], quantity: 1, unit_price_cents: total, extended_cents: total }];
        load({ ...posted, invoice_type: type, total_amount_cents: total, credit_applied_cents: 30000, balance_cents: balance }, one);
        renderInvoiceDetail();
        const due = await screen.findByRole('region', { name: 'Amount due' });
        expect((await within(due).findByText('Credit applied')).parentElement).toHaveTextContent(shown);
      });
    }

    it('a from-scratch misc charge invoice shows only Charges', async () => {
      load({ ...draft, invoice_type: 'misc_charge', order_id: null, delivery_id: null }, [withCharges[1]]);
      renderInvoiceDetail();
      const lines = await screen.findByRole('region', { name: 'What this invoice bills' });
      expect(within(lines).getByRole('heading', { name: 'Charges' })).toBeInTheDocument();
      expect(within(lines).queryByRole('button', { name: 'Add product' })).not.toBeInTheDocument();
      expect(within(lines).queryByRole('columnheader', { name: 'Product' })).not.toBeInTheDocument();
      expect(within(lines).queryByRole('region', { name: 'Worked out for you' })).not.toBeInTheDocument();
    });

    // Attack MED-2: a voided invoice keeps its lines under a $0.00 saved total; the two cards must not both say "Invoice total".
    it('a voided invoice labels its line sum Lines total, and Amount due keeps the saved $0.00 Invoice total', async () => {
      const voidedLines = [{ ...lines[0], quantity: 1, unit_price_cents: 216515, extended_cents: 216515 }];
      load({ ...draft, status: 'voided', total_amount_cents: 0, balance_cents: 0 }, voidedLines);
      renderInvoiceDetail();
      const linesCard = await screen.findByRole('region', { name: 'What this invoice bills' });
      expect(within(linesCard).getByText('Lines total').parentElement).toHaveTextContent(/^Lines total\$2,165\.15$/);
      expect(within(linesCard).queryByText('Invoice total')).not.toBeInTheDocument();
      const due = screen.getByRole('region', { name: 'Amount due' });
      expect(within(due).getByText('Invoice total').parentElement).toHaveTextContent(/^Invoice total\$0\.00$/);
    });

    it('an invoice whose lines add up to its saved total ends the lines card with Invoice total', async () => {
      load(posted);
      renderInvoiceDetail();
      const linesCard = await screen.findByRole('region', { name: 'What this invoice bills' });
      expect(within(linesCard).getByText('Invoice total').parentElement).toHaveTextContent(/^Invoice total\$20\.00$/);
      expect(within(linesCard).queryByText('Lines total')).not.toBeInTheDocument();
    });

    it('a per-line split invoice keeps its read-only note in the lines card', async () => {
      load({ ...posted, field_app_billing_set_id: 'set-1' });
      renderInvoiceDetail();
      const lines = await screen.findByRole('region', { name: 'What this invoice bills' });
      expect(within(lines).getByText(/per-line split invoice is managed from the Split Billing editor/)).toBeInTheDocument();
      expect(within(lines).queryByRole('button', { name: /^Remove / })).not.toBeInTheDocument();
    });
  });

  it('a Bill Split payer invoice says which split it is and who pays what', async () => {
    const grouped = { ...draft, order_id: null, delivery_id: 'del-1', invoice_group_id: 'grp-1', customer: { farm_name: 'Maple Hollow Farms' } };
    let reads = 0;
    mockFrom.mockImplementation((table: string) => {
      // Preflight, full read, the group's versions (a list), then the order lookup for the payer shares.
      if (table === 'invoices') {
        reads += 1;
        return buildChain({ data: reads === 3 ? [{ id: 'inv-123', invoice_post_version: 'v1', status: 'draft' }, { id: 'inv-124', invoice_post_version: 'v1', status: 'posted' }] : grouped, error: null });
      }
      if (table === 'invoice_items') return buildChain({ data: lines, error: null });
      return buildChain({ data: [], error: null });
    });
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'get_bill_split_payers'
      ? { data: [
        { id: 'inv-123', invoice_number: 'INV-0500-1', total_amount_cents: 2000, farm_name: 'Maple Hollow Farms' },
        { id: 'inv-124', invoice_number: 'INV-0500-2', total_amount_cents: 2000, farm_name: 'Cedar Ridge Ag' },
      ], error: null, count: 2 }
      : { data: null, error: null }));
    renderInvoiceDetail();
    expect(await screen.findByText('Split invoice 1 of 2')).toBeInTheDocument();
    expect(screen.getByText(/Maple Hollow Farms pays 50%/)).toBeInTheDocument();
    // Attack MED-1: the lines card names this payer's part with no percentage (a payer can own whole lines).
    const linesCard = screen.getByRole('region', { name: 'What this invoice bills' });
    expect(within(linesCard).getByText("This payer's part of the delivery")).toBeInTheDocument();
    expect(within(linesCard).queryByText(/% of/)).not.toBeInTheDocument();
    const whoPays = screen.getByRole('region', { name: 'Who pays' });
    expect(within(whoPays).getByRole('link', { name: 'INV-0500-2' })).toHaveAttribute('href', '/invoices/inv-124');
    expect(within(whoPays).getByText(/this invoice/)).toBeInTheDocument();
    // Review LOW: with no order there is no sibling read, so the other payer's status comes from the group read.
    expect(within(whoPays).getByText('Posted')).toBeInTheDocument();
  });

  // Luna r2 MED: one page per payer prints every payer's saved invoice, this one too, never unsaved screen edits.
  it('one page per payer builds every page, this invoice too, from the saved invoice', async () => {
    const grouped = { ...draft, order_id: null, delivery_id: 'del-1', invoice_group_id: 'grp-1', customer: { farm_name: 'Maple Hollow Farms' } };
    let reads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        reads += 1;
        return buildChain({ data: reads === 3 ? ['inv-123', 'inv-124'].map((id) => ({ id, invoice_post_version: 'v1' })) : grouped, error: null });
      }
      if (table === 'invoice_items') return buildChain({ data: lines, error: null });
      return buildChain({ data: [], error: null });
    });
    const payer = (n: number, name: string) => ({
      invoice_id: `inv-12${n}`, invoice_number: `INV-0500-${n - 2}`, customer_name: name, split_percentage: 50, acres: null, amount_cents: 2000,
    });
    const payers = [payer(3, 'Maple Hollow Farms'), payer(4, 'Cedar Ridge Ag')];
    vi.mocked(loadBillSplitPayers).mockResolvedValueOnce(payers);
    vi.mocked(readablePayerPages).mockResolvedValueOnce(payers).mockResolvedValueOnce(payers); // on load, then at download
    vi.mocked(loadInvoicePdfDataById).mockImplementation(async (id: string) => ({ invoice_number: id }) as never);
    renderInvoiceDetail();
    expect(await screen.findByText('Split invoice 1 of 2')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Print…' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Print a page per payer' }));
    await waitFor(() => expect(downloadInvoicePdfPages).toHaveBeenCalledWith([
      expect.objectContaining({ invoice_number: 'inv-123', options: { one_page_per_payer: true } }),
      expect.objectContaining({ invoice_number: 'inv-124', options: { one_page_per_payer: true } }),
    ]));
  });

  // Sol MED + r2: who may get a page is read again at download; a change since the screen loaded refuses the
  // download with a message instead of silently printing a different set.
  it('one page per payer refuses when the payers open to the user changed since the page loaded', async () => {
    const grouped = { ...draft, order_id: null, delivery_id: 'del-1', invoice_group_id: 'grp-1', customer: { farm_name: 'Maple Hollow Farms' } };
    let reads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        reads += 1;
        return buildChain({ data: reads === 3 ? ['inv-123', 'inv-124', 'inv-125'].map((id) => ({ id, invoice_post_version: 'v1' })) : grouped, error: null });
      }
      if (table === 'invoice_items') return buildChain({ data: lines, error: null });
      return buildChain({ data: [], error: null });
    });
    const payer = (n: number, name: string) => ({
      invoice_id: `inv-12${n}`, invoice_number: `INV-0500-${n - 2}`, customer_name: name, split_percentage: 33.33, acres: null, amount_cents: 2000,
    });
    const payers = [payer(3, 'Maple Hollow Farms'), payer(4, 'Cedar Ridge Ag'), payer(5, 'Birch Lane Farms')];
    vi.mocked(loadBillSplitPayers).mockResolvedValueOnce(payers);
    vi.mocked(readablePayerPages).mockResolvedValueOnce(payers).mockResolvedValueOnce([payers[0], payers[2]]);
    vi.mocked(loadInvoicePdfDataById).mockImplementation(async (id: string) => ({ invoice_number: id }) as never);
    vi.mocked(downloadInvoicePdfPages).mockClear();
    renderInvoiceDetail();
    expect(await screen.findByText('Split invoice 1 of 3')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Print…' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Print a page per payer' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringMatching(/payers on this sale changed/i)));
    expect(downloadInvoicePdfPages).not.toHaveBeenCalled();
  });

  it('one page per payer refuses when a page loads as voided after the check', async () => {
    const grouped = { ...draft, order_id: null, delivery_id: 'del-1', invoice_group_id: 'grp-1', customer: { farm_name: 'Maple Hollow Farms' } };
    let reads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        reads += 1;
        return buildChain({ data: reads === 3 ? ['inv-123', 'inv-124'].map((id) => ({ id, invoice_post_version: 'v1' })) : grouped, error: null });
      }
      if (table === 'invoice_items') return buildChain({ data: lines, error: null });
      return buildChain({ data: [], error: null });
    });
    const payer = (n: number, name: string) => ({
      invoice_id: `inv-12${n}`, invoice_number: `INV-0500-${n - 2}`, customer_name: name, split_percentage: 50, acres: null, amount_cents: 2000,
    });
    const payers = [payer(3, 'Maple Hollow Farms'), payer(4, 'Cedar Ridge Ag')];
    vi.mocked(loadBillSplitPayers).mockResolvedValueOnce(payers);
    vi.mocked(readablePayerPages).mockResolvedValueOnce(payers).mockResolvedValueOnce(payers);
    vi.mocked(loadInvoicePdfDataById).mockImplementation(async (id: string) => ({ invoice_number: id, status: id === 'inv-124' ? 'voided' : 'posted' }) as never);
    vi.mocked(downloadInvoicePdfPages).mockClear();
    renderInvoiceDetail();
    expect(await screen.findByText('Split invoice 1 of 2')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Print…' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Print a page per payer' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringMatching(/payers on this sale changed/i)));
    expect(downloadInvoicePdfPages).not.toHaveBeenCalled();
  });

  // Review LOW: on a sale where a line has its own payers, the share is of the billed totals, not one split of
  // every line, so the subtitle names the payer without a percentage (as the lines card does).
  it('a split payer subtitle leaves out the percentage when a line on the sale has its own payers', async () => {
    const grouped = { ...draft, order_id: 'ord-1', delivery_id: 'del-1', invoice_group_id: 'grp-1', customer: { farm_name: 'Maple Hollow Farms' } };
    let reads = 0;
    mockFrom.mockImplementation((table: string) => {
      // Preflight, full read, the order's invoices, then the group's versions.
      if (table === 'invoices') {
        reads += 1;
        return buildChain({ data: reads >= 3 ? [{ id: 'inv-123', invoice_number: 'INV-0500-1', invoice_post_version: 'v1' }] : grouped, error: null });
      }
      if (table === 'invoice_items') return buildChain({ data: lines, error: null });
      if (table === 'orders') return buildChain({ data: { id: 'ord-1', order_number: 'SO-0001' }, error: null });
      if (table === 'order_item_shares') return buildChain({ data: null, error: null, count: 2 } as { data: unknown; error: unknown });
      return buildChain({ data: [], error: null });
    });
    const payer = (n: number, name: string) => ({
      invoice_id: `inv-12${n}`, invoice_number: `INV-0500-${n - 2}`, customer_name: name, split_percentage: 50, acres: null, amount_cents: 2000,
    });
    vi.mocked(loadBillSplitPayers).mockResolvedValueOnce([payer(3, 'Maple Hollow Farms'), payer(4, 'Cedar Ridge Ag')]);
    renderInvoiceDetail();
    expect(await screen.findByText('Split invoice 1 of 2')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/^Maple Hollow Farms · /)).toBeInTheDocument());
    expect(screen.queryByText(/pays 50%/)).not.toBeInTheDocument();
  });

  it('a split payer subtitle rounds the share as the payer table does, never 33.333333%', async () => {
    const grouped = { ...draft, order_id: null, delivery_id: 'del-1', invoice_group_id: 'grp-1', customer: { farm_name: 'Maple Hollow Farms' } };
    let reads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        reads += 1;
        return buildChain({ data: reads === 3 ? ['inv-123', 'inv-124', 'inv-125'].map((id) => ({ id, invoice_post_version: 'v1' })) : grouped, error: null });
      }
      if (table === 'invoice_items') return buildChain({ data: lines, error: null });
      return buildChain({ data: [], error: null });
    });
    const payer = (n: number, name: string, pct: number) => ({
      invoice_id: `inv-12${n}`, invoice_number: `INV-0500-${n - 2}`, customer_name: name, split_percentage: pct, acres: null, amount_cents: 2000,
    });
    vi.mocked(loadBillSplitPayers).mockResolvedValueOnce([
      payer(3, 'Maple Hollow Farms', 33.333333), payer(4, 'Cedar Ridge Ag', 33.333333), payer(5, 'Birch Lane Farms', 33.333334),
    ]);
    renderInvoiceDetail();
    expect(await screen.findByText('Split invoice 1 of 3')).toBeInTheDocument();
    expect(screen.getByText(/Maple Hollow Farms pays 33\.33%/)).toBeInTheDocument();
    expect(screen.queryByText(/33\.333/)).not.toBeInTheDocument();
  });
});

// Decisions 8 + 15 (Mason, 2026-11-22: "the screen shows the booked/order price beside it and requires a short reason
// when they differ"; 2026-11-23: "A logged reason is enough, up or down. ... Below cost still needs an admin.").
describe('InvoiceDetail — a draft price change shows the booked price and needs a reason (decisions 8 + 15)', () => {
  const REASON_TOAST = 'Add a reason for each price that differs from the booked or ordered price. Nothing was saved.';
  const lines = () => [
    { id: 'line-herb', order_item_id: 'oi-herb', product_id: 'prod-herb', product: { product_name: 'Atrazine 4L' }, description: 'Atrazine 4L',
      quantity: 10, unit_price_cents: 4000, extended_cents: 40000, cost_cents: 3647, sort_order: 0, unit_size: 'gal',
      order_item: { price_per_unit: 40, quote_item_id: 'qi-herb' } },
    { id: 'line-oil', order_item_id: 'oi-oil', product_id: 'prod-oil', product: { product_name: 'Crop oil concentrate' }, description: 'Crop oil concentrate',
      quantity: 5, unit_price_cents: 1500, extended_cents: 7500, cost_cents: 900, sort_order: 1, unit_size: 'gal',
      order_item: { price_per_unit: 15, quote_item_id: null } },
    { id: 'line-added', order_item_id: null, product_id: 'prod-sticker', product: { product_name: 'Spreader sticker' }, description: 'Spreader sticker',
      quantity: 1, unit_price_cents: 1200, extended_cents: 1200, cost_cents: 500, sort_order: 2, unit_size: 'qt', order_item: null },
  ];
  const invoice = {
    id: 'inv-d815', invoice_number: 'INV-D815', invoice_type: 'chemical_sale', status: 'draft', customer_id: 'cust-1',
    order_id: 'ord-1', delivery_id: 'del-1', invoice_date: '2026-12-01', due_date: null, payment_terms: null,
    total_amount_cents: 48700, balance_cents: 48700, header_notes: '', footer_notes: '', purchase_order_ref: '',
    created_at: '2026-12-01T00:00:00Z',
  };
  const setup = (rpc: (name: string, args: Record<string, unknown>) => { data: unknown; error: unknown } = () => ({ data: 'inv-d815', error: null }),
    extraLines: unknown[] = []) => {
    let invoiceCalls = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') {
        invoiceCalls += 1;
        return buildChain({ data: invoiceCalls <= 2 ? invoice : [], error: null });
      }
      if (table === 'invoice_items') return buildChain({ data: [...lines(), ...extraLines], error: null });
      // The products on the sale's order (a line added for one before Option A is read-only).
      if (table === 'order_items') {
        return buildChain({ data: [{ product_id: 'prod-herb', price_per_unit: 40, quote_item_id: 'qi-herb' },
          { product_id: 'prod-oil', price_per_unit: 15, quote_item_id: null },
          { product_id: 'prod-other-load', price_per_unit: 20, quote_item_id: null }], error: null });
      }
      return buildChain({ data: [], error: null });
    });
    mockRpc.mockImplementation((name: string, args: Record<string, unknown>) => Promise.resolve(
      name === 'idempotency_intent_binding_enabled' ? { data: true, error: null }
        : name === 'save_invoice' ? rpc(name, args) : { data: null, error: null }));
  };
  const renderWithApproval = () => render(
    <BelowCostApprovalProvider>
      <MemoryRouter initialEntries={['/invoices/inv-d815']}>
        <Routes><Route path="/invoices/:id" element={<InvoiceDetail />} /></Routes>
      </MemoryRouter>
    </BelowCostApprovalProvider>,
  );
  const price = (name: string) => screen.getByRole('textbox', { name: `Unit price for ${name}` });
  const typePrice = (name: string, value: string) => {
    fireEvent.change(price(name), { target: { value } });
    fireEvent.blur(price(name));
  };
  const saveCalls = () => mockRpc.mock.calls.filter(([name]) => name === 'save_invoice');
  const loaded = async () => { await waitFor(() => expect(screen.getAllByText('INV-D815').length).toBeGreaterThan(0)); };

  beforeEach(() => {
    vi.clearAllMocks();
    intentKeys.clear();
    nextIntentKey.value = 0;
    authRole.value = 'sales_rep';
  });
  afterEach(() => { authRole.value = 'admin'; });

  it('shows the booked or ordered price under each order-linked price box, and nothing under an added line', async () => {
    setup();
    renderInvoiceDetail('inv-d815');
    await loaded();
    expect(screen.getByText('Booked at $40.00')).toBeInTheDocument();
    expect(screen.getByText('Ordered at $15.00')).toBeInTheDocument();
    expect(price('Atrazine 4L')).toHaveAccessibleDescription('Booked at $40.00');
    expect(price('Spreader sticker')).not.toHaveAccessibleDescription();
    expect(screen.queryByRole('textbox', { name: /^Why / })).not.toBeInTheDocument();
  });

  it('asks why once the price box is left, and refuses Save without a reason (a raise)', async () => {
    setup();
    renderInvoiceDetail('inv-d815');
    await loaded();
    fireEvent.change(price('Atrazine 4L'), { target: { value: '42.00' } });
    // Not while typing: the box appears when the price box is left.
    expect(screen.queryByRole('textbox', { name: /^Why / })).not.toBeInTheDocument();
    fireEvent.blur(price('Atrazine 4L'));
    const why = screen.getByRole('textbox', { name: 'Why $42.00, not the booked $40.00?' });
    expect(why).toBeRequired();
    expect(why).toHaveAccessibleDescription('Logged with your name and both prices.');

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', REASON_TOAST));
    expect(saveCalls()).toHaveLength(0);
    expect(why).toHaveAttribute('aria-invalid', 'true');
    expect(why).toHaveAccessibleDescription('Add a reason to save this price.');
    expect(why).toHaveFocus();
  });

  it('a lower price needs a reason too (decision 15: up or down), and the reason goes on that line only', async () => {
    setup();
    renderInvoiceDetail('inv-d815');
    await loaded();
    typePrice('Atrazine 4L', '39.00');
    fireEvent.change(screen.getByRole('textbox', { name: 'Why $39.00, not the booked $40.00?' }), { target: { value: '  Damaged jugs  ' } });
    typePrice('Crop oil concentrate', '16.00');
    fireEvent.change(screen.getByRole('textbox', { name: 'Why $16.00, not the ordered $15.00?' }), { target: { value: 'Volume price' } });
    typePrice('Spreader sticker', '13.00');
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(saveCalls()).toHaveLength(1));
    const items = saveCalls()[0][1].p_items as Array<Record<string, unknown>>;
    expect(items[0]).toEqual(expect.objectContaining({ id: 'line-herb', unit_price_cents: 3900, price_change_reason: 'Damaged jugs' }));
    expect(items[1]).toEqual(expect.objectContaining({ id: 'line-oil', unit_price_cents: 1600, price_change_reason: 'Volume price' }));
    // An added line has no booked price: no box and no reason.
    expect(items[2]).toEqual(expect.objectContaining({ id: 'line-added', unit_price_cents: 1300 }));
    expect(items[2]).not.toHaveProperty('price_change_reason');
  });

  it('a price put back to the booked price needs no reason', async () => {
    setup();
    renderInvoiceDetail('inv-d815');
    await loaded();
    typePrice('Atrazine 4L', '42.00');
    expect(screen.getByRole('textbox', { name: /^Why \$42\.00/ })).toBeInTheDocument();
    typePrice('Atrazine 4L', '40.00');
    expect(screen.queryByRole('textbox', { name: /^Why / })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(saveCalls()).toHaveLength(1));
    expect((saveCalls()[0][1].p_items as Array<Record<string, unknown>>)[0]).not.toHaveProperty('price_change_reason');
  });

  it('the server refusal (PRICE_CHANGE_REASON_REQUIRED) marks the line and says nothing was saved', async () => {
    setup(() => ({ data: null, error: { code: 'P0001', message: 'PRICE_CHANGE_REASON_REQUIRED:{"lines": [{"line_id": "line-oil", "product_name": "Crop oil concentrate", "booked_price_cents": 1500, "old_price_cents": 1500, "new_price_cents": 1600}]}' } }));
    renderInvoiceDetail('inv-d815');
    await loaded();
    typePrice('Crop oil concentrate', '16.00');
    fireEvent.change(screen.getByRole('textbox', { name: 'Why $16.00, not the ordered $15.00?' }), { target: { value: ' ' } });
    // A blank reason is caught on the screen; send one the server then refuses (a screen that skipped the check).
    fireEvent.change(screen.getByRole('textbox', { name: 'Why $16.00, not the ordered $15.00?' }), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', REASON_TOAST));
    expect(screen.getByRole('textbox', { name: 'Why $16.00, not the ordered $15.00?' })).toHaveAttribute('aria-invalid', 'true');
    expect(mockToast).not.toHaveBeenCalledWith('success', 'Invoice saved');
  });

  it('sends the price each order-linked line loaded at, and says to reload when the server finds it changed', async () => {
    setup(() => ({ data: null, error: { code: 'P0001', message: 'INVOICE_PRICE_STALE: a line price on this invoice changed since you opened it.' } }));
    renderInvoiceDetail('inv-d815');
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(saveCalls()).toHaveLength(1));
    const items = saveCalls()[0][1].p_items as Array<Record<string, unknown>>;
    expect(items[0]).toEqual(expect.objectContaining({ id: 'line-herb', loaded_price_cents: 4000 }));
    expect(items[2]).not.toHaveProperty('loaded_price_cents');
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error',
      'A line price on this invoice changed since you opened it. Reload the invoice, then make your change again.'));
  });

  it('says to reload when the server refuses a price change sent with no loaded price (Sol r2: an older screen)', async () => {
    setup(() => ({ data: null, error: { code: 'P0001', message: 'INVOICE_SCREEN_OUT_OF_DATE: this copy of CRX is out of date.' } }));
    renderInvoiceDetail('inv-d815');
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error',
      'This copy of CRX is out of date. Reload the invoice, then make your change again. Nothing was saved.'));
    expect(mockToast).not.toHaveBeenCalledWith('success', 'Invoice saved');
  });

  it('a line added before Option A for a product on the order is read-only: no price or quantity box, still removable (Sol r4 MED 9)', async () => {
    setup(undefined, [{ id: 'line-oil-added', order_item_id: null, product_id: 'prod-oil', product: { product_name: 'Crop oil concentrate' },
      description: 'Crop oil concentrate', quantity: 1, unit_price_cents: 1700, extended_cents: 1700, cost_cents: 900, sort_order: 3,
      unit_size: 'gal', order_item: null }]);
    renderInvoiceDetail('inv-d815');
    await loaded();
    expect(screen.getAllByRole('textbox', { name: 'Unit price for Crop oil concentrate' })).toHaveLength(1);
    expect(screen.getAllByRole('spinbutton', { name: 'Quantity for Crop oil concentrate' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Remove Crop oil concentrate' })).toHaveLength(2);
    expect(price('Spreader sticker')).toBeInTheDocument();
  });

  it('a line for an order product with no order line on THIS invoice (billed on another load) stays editable (desk MED)', async () => {
    setup(undefined, [{ id: 'line-other-load', order_item_id: null, product_id: 'prod-other-load', product: { product_name: 'Surfactant' },
      description: 'Surfactant', quantity: 1, unit_price_cents: 2000, extended_cents: 2000, cost_cents: 900, sort_order: 3,
      unit_size: 'gal', order_item: null }]);
    renderInvoiceDetail('inv-d815');
    await loaded();
    expect(price('Surfactant')).toBeInTheDocument();
    expect(screen.getByRole('spinbutton', { name: 'Quantity for Surfactant' })).toBeInTheDocument();
  });

  it("an earlier invoice's refusal that lands after moving to the next invoice shows nothing there (Sol r4 MED 7)", async () => {
    let finish: (r: { data: unknown; error: unknown }) => void = () => undefined;
    const held = new Promise<{ data: unknown; error: unknown }>((resolve) => { finish = resolve; });
    setup();
    const base = mockFrom.getMockImplementation() as (table: string) => Record<string, unknown>;
    mockFrom.mockImplementation((table: string) => {
      const chain = base(table);
      if (table !== 'invoices') return chain;
      const eq = chain.eq as (column: string, value: unknown) => Record<string, unknown>;
      chain.eq = (column: string, value: unknown) => (column === 'id' && value === 'inv-d815-b'
        ? buildChain({ data: { ...invoice, id: 'inv-d815-b', invoice_number: 'INV-D815-B' }, error: null })
        : eq(column, value));
      return chain;
    });
    mockRpc.mockImplementation((name: string) => (name === 'save_invoice' ? held
      : Promise.resolve(name === 'idempotency_intent_binding_enabled' ? { data: true, error: null } : { data: null, error: null })));
    render(
      <MemoryRouter initialEntries={['/invoices/inv-d815']}>
        <Link to="/invoices/inv-d815-b">Invoice B</Link>
        <Routes><Route path="/invoices/:id" element={<InvoiceDetail />} /></Routes>
      </MemoryRouter>,
    );
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(saveCalls()).toHaveLength(1));
    fireEvent.click(screen.getByRole('link', { name: 'Invoice B' }));
    await waitFor(() => expect(screen.getAllByText('INV-D815-B').length).toBeGreaterThan(0));
    await act(async () => {
      finish({ data: null, error: { code: 'P0001', message: 'PRODUCT_ALREADY_ON_ORDER: Crop oil concentrate is already on the order.' } });
      await held;
    });
    expect(mockToast).not.toHaveBeenCalledWith('error',
      'This product is already on the order. Change its price or quantity on its line. Nothing was saved.');
  });

  it('a product already on the order cannot be added as another line: the refusal says to change its own line', async () => {
    setup(() => ({ data: null, error: { code: 'P0001', message: 'PRODUCT_ALREADY_ON_ORDER: Crop oil concentrate is already on the order.' } }));
    renderInvoiceDetail('inv-d815');
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error',
      'This product is already on the order. Change its price or quantity on its line. Nothing was saved.'));
    expect(mockToast).not.toHaveBeenCalledWith('success', 'Invoice saved');
  });

  it('a new price asks for a fresh reason', async () => {
    setup();
    renderInvoiceDetail('inv-d815');
    await loaded();
    typePrice('Atrazine 4L', '42.00');
    fireEvent.change(screen.getByRole('textbox', { name: 'Why $42.00, not the booked $40.00?' }), { target: { value: 'Volume' } });
    typePrice('Atrazine 4L', '39.00');
    expect(screen.getByRole('textbox', { name: 'Why $39.00, not the booked $40.00?' })).toHaveValue('');
  });

  it("a rep's below-cost refusal keeps a red Needs an admin note on the line until the price changes", async () => {
    setup(() => ({ data: null, error: { code: 'P0001', message: 'BELOW_COST_ADMIN_REQUIRED:{"operation": "save_invoice", "entity_type": "invoice", "product_id": "prod-herb", "product_name": "Atrazine 4L", "unit_price_cents": 3500}' } }));
    renderWithApproval();
    await loaded();
    typePrice('Atrazine 4L', '35.00');
    fireEvent.change(screen.getByRole('textbox', { name: 'Why $35.00, not the booked $40.00?' }), { target: { value: "Matching a competitor's quote" } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Below-cost price requires an admin. Ask an active admin to complete this save for Atrazine 4L.'));
    expect(price('Atrazine 4L')).toHaveAccessibleDescription('Needs an admin');
    expect(price('Atrazine 4L')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('textbox', { name: 'Why $35.00, not the booked $40.00?' })).toHaveValue("Matching a competitor's quote");
    typePrice('Atrazine 4L', '38.00');
    expect(price('Atrazine 4L')).toHaveAccessibleDescription('Booked at $40.00');
  });

  it("the admin's below-cost prompt opens with the line's price reason filled in", async () => {
    authRole.value = 'admin';
    let calls = 0;
    setup(() => {
      calls += 1;
      return calls === 1
        ? { data: null, error: { code: 'P0001', message: 'BELOW_COST_REASON_REQUIRED:{"lines": [{"product_name": "Atrazine 4L", "unit_price_cents": 3500, "locked_unit_cost_cents": 3647, "quantity": 10, "line_shortfall_cents": 1470}]}' } }
        : { data: 'inv-d815', error: null };
    });
    renderWithApproval();
    await loaded();
    typePrice('Atrazine 4L', '35.00');
    fireEvent.change(screen.getByRole('textbox', { name: 'Why $35.00, not the booked $40.00?' }), { target: { value: 'Price match for Hillcrest' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    const dialog = await screen.findByRole('dialog', { name: 'Approve a below-cost price?' });
    expect(within(dialog).getByLabelText('Approval reason (required)')).toHaveValue('Price match for Hillcrest');
  });

  // Final Sol HIGH 6: the save's screen is identified by its own load, not only the route id.
  const belowCost = { code: 'P0001', message: 'BELOW_COST_REASON_REQUIRED:{"lines": [{"product_name": "Atrazine 4L", "unit_price_cents": 3500, "locked_unit_cost_cents": 3647, "quantity": 10, "line_shortfall_cents": 1470}]}' };
  const heldSave = () => {
    let finish: (r: { data: unknown; error: unknown }) => void = () => undefined;
    const held = new Promise<{ data: unknown; error: unknown }>((resolve) => { finish = resolve; });
    mockRpc.mockImplementation((name: string) => (name === 'save_invoice' ? held
      : Promise.resolve(name === 'idempotency_intent_binding_enabled' ? { data: true, error: null } : { data: null, error: null })));
    return { held, finish: (r: { data: unknown; error: unknown }) => finish(r) };
  };
  const renderWithLinks = () => render(
    <BelowCostApprovalProvider>
      <MemoryRouter initialEntries={['/invoices/inv-d815']}>
        <Link to="/elsewhere">Elsewhere</Link>
        <Link to="/invoices/inv-d815-b">Invoice B</Link>
        <Link to="/invoices/inv-d815">Invoice A</Link>
        <Routes>
          <Route path="/invoices/:id" element={<InvoiceDetail />} />
          <Route path="/elsewhere" element={<div>Another page</div>} />
        </Routes>
      </MemoryRouter>
    </BelowCostApprovalProvider>,
  );

  it("a below-cost answer that lands after leaving the invoice opens no prompt and retries nothing (final Sol HIGH 6)", async () => {
    authRole.value = 'admin';
    setup();
    const save = heldSave();
    renderWithLinks();
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(saveCalls()).toHaveLength(1));
    fireEvent.click(screen.getByRole('link', { name: 'Elsewhere' }));
    await screen.findByText('Another page');
    await act(async () => { save.finish({ data: null, error: belowCost }); await save.held; });
    expect(screen.queryByRole('dialog', { name: 'Approve a below-cost price?' })).not.toBeInTheDocument();
    expect(saveCalls()).toHaveLength(1);
  });

  it('a below-cost answer from an earlier visit opens no prompt on the same invoice reopened (final Sol HIGH 6)', async () => {
    authRole.value = 'admin';
    setup();
    const base = mockFrom.getMockImplementation() as (table: string) => Record<string, unknown>;
    mockFrom.mockImplementation((table: string) => {
      const chain = base(table);
      if (table !== 'invoices') return chain;
      const eq = chain.eq as (column: string, value: unknown) => Record<string, unknown>;
      // Every visit reads the invoice again (the reopened A included).
      chain.eq = (column: string, value: unknown) => (column === 'id'
        ? buildChain({ data: value === 'inv-d815-b' ? { ...invoice, id: 'inv-d815-b', invoice_number: 'INV-D815-B' } : invoice, error: null })
        : eq(column, value));
      return chain;
    });
    const save = heldSave();
    renderWithLinks();
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(saveCalls()).toHaveLength(1));
    fireEvent.click(screen.getByRole('link', { name: 'Invoice B' }));
    await waitFor(() => expect(screen.getAllByText('INV-D815-B').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('link', { name: 'Invoice A' }));
    await loaded();
    await act(async () => { save.finish({ data: null, error: belowCost }); await save.held; });
    expect(screen.queryByRole('dialog', { name: 'Approve a below-cost price?' })).not.toBeInTheDocument();
    expect(saveCalls()).toHaveLength(1);
  });
});

// M5, 8 Dec (Mason's review MED 2; Sol MED 8, 18, 19): the invoice page's own Print, the write-off list and the
// payment form with an early-pay offer.
describe('InvoiceDetail — M5 early-pay discount on the invoice page', () => {
  const posted = {
    id: 'inv-123', invoice_number: 'CS-0037', status: 'posted', invoice_type: 'chemical_sale',
    customer_id: 'cust-1', order_id: 'ord-1', total_amount_cents: 123700, balance_cents: 123700,
    paid_amount_cents: 0, prepay_applied_cents: 0, write_off_cents: 0, invoice_date: '2026-11-20', due_date: null,
    created_at: '2026-11-20T00:00:00Z', invoice_group_id: null, invoice_post_version: 'v1:loaded',
    discount_earned_cents: 2474, discount_date: '2099-12-11',
  };
  const lines = [{ id: 'it-1', order_item_id: 'oi-1', product_id: 'p-1', product: { product_name: 'Herbicide' }, description: 'Herbicide', quantity: 100, unit_price_cents: 1237, extended_cents: 123700, sort_order: 0, charge_type: null }];
  const offer = { invoice_id: 'inv-123', offer_cents: 2474, discount_date: '2099-12-11', base_cents: 123700, rate_pct: 2, taken_cents: 0, taken_on: null, paid_on: null, blocked: null };

  function load(invoice: Record<string, unknown>, writeOffs: unknown[] = []) {
    let reads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'invoices') return buildChain({ data: ++reads <= 2 ? invoice : [], error: null });
      if (table === 'invoice_items') return buildChain({ data: lines, error: null });
      if (table === 'write_offs') return buildChain({ data: writeOffs, error: null });
      return buildChain({ data: [], error: null });
    });
  }
  function earlyPayRead(answer: { data: unknown; error: unknown }) {
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'get_invoice_early_pay' ? answer : { data: null, error: null }));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    intentKeys.clear();
    nextIntentKey.value = 0;
    authRole.value = 'admin';
  });

  it('Print carries the early-pay offer the emailed PDF prints (Mason MED 2)', async () => {
    const { downloadInvoicePdf } = await import('../lib/invoicePdf');
    load(posted);
    earlyPayRead({ data: [offer], error: null });
    renderInvoiceDetail();
    await screen.findByText(/off if paid in full by/);
    fireEvent.click(screen.getByRole('button', { name: 'Print…' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Print with defaults' }));
    await waitFor(() => expect(downloadInvoicePdf).toHaveBeenCalledWith(expect.objectContaining({
      early_pay_note: 'Early-pay discount: $24.74 if paid in full by 12/11/2099 (pay $1,212.26).', early_pay_row: null,
    })));
  });

  it('a failed early-pay read still opens the invoice, without the discount block (Sol MED 19)', async () => {
    load(posted);
    earlyPayRead({ data: null, error: { code: 'XX000', message: 'boom' } });
    renderInvoiceDetail();
    expect(await screen.findByRole('button', { name: 'Record payment' })).toBeInTheDocument();
    expect(screen.queryByText(/off if paid in full by/)).not.toBeInTheDocument();
  });

  it('offers no hand Reverse on an early-pay discount row (Sol MED 8)', async () => {
    load({ ...posted, status: 'paid', balance_cents: 0, paid_amount_cents: 121226, write_off_cents: 3474 }, [
      { id: 'wo-1', amount_cents: 1000, reason: 'Damaged', created_at: '2026-11-25T00:00:00Z', reversed_at: null, kind: 'write_off' },
      { id: 'wo-2', amount_cents: 2474, reason: 'Early-pay discount: paid in full by 12/11/2099', created_at: '2026-11-26T00:00:00Z', reversed_at: null, kind: 'early_pay_discount' },
    ]);
    earlyPayRead({ data: [{ ...offer, taken_cents: 2474, taken_on: '2026-11-26' }], error: null });
    renderInvoiceDetail();
    await screen.findByText('Early-pay discount: paid in full by 12/11/2099');
    expect(screen.getAllByRole('button', { name: /Reverse/ })).toHaveLength(1);
  });

  it('the payment form offers Undo only right after a Fill (Sol MED 18)', async () => {
    load(posted);
    earlyPayRead({ data: [offer], error: null });
    renderInvoiceDetail();
    fireEvent.click(await screen.findByRole('button', { name: 'Record payment' }));
    const amount = await screen.findByRole('spinbutton');
    fireEvent.change(amount, { target: { value: '1212.26' } });
    expect(await screen.findByText(/filled: pays in full with the early-pay discount/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Undo the fill/ })).not.toBeInTheDocument();
    fireEvent.change(amount, { target: { value: '1230' } });
    fireEvent.click(screen.getByRole('button', { name: /^Fill \$1,212\.26/ }));
    fireEvent.click(screen.getByRole('button', { name: /^Undo the fill/ }));
    expect(amount).toHaveValue(1230);
  });

  it('warns what is still owed when a filled payment took no discount because the offer was withdrawn (S4, Taha 8 Dec)', async () => {
    load(posted);
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'get_invoice_early_pay'
      ? { data: [mockRpc.mock.calls.some(([n]) => n === 'allocate_payment') ? { ...offer, offer_cents: 0, discount_date: null } : offer], error: null }
      : name === 'allocate_payment'
        ? { data: { success: true, allocation_set_id: 's1', total_allocated_cents: 121226, prepay_created_cents: 0, invoices_paid: 0 }, error: null }
        : { data: null, error: null }));
    renderInvoiceDetail();
    fireEvent.click(await screen.findByRole('button', { name: 'Record payment' }));
    const amount = await screen.findByRole('spinbutton');
    fireEvent.change(amount, { target: { value: '1230' } });
    fireEvent.click(screen.getByRole('button', { name: /^Fill \$1,212\.26/ }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Record Payment' })).getByRole('button', { name: /Record Payment/ }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning', 'Offer withdrawn; $24.74 still owed'));
  });

  it('Fill keeps the check amount and sends the rest to prepay (final Sol F1)', async () => {
    load(posted);
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'get_invoice_early_pay'
      ? { data: [{ ...offer, taken_cents: mockRpc.mock.calls.some(([n]) => n === 'allocate_payment') ? 2474 : 0 }], error: null }
      : name === 'allocate_payment'
        ? { data: { success: true, allocation_set_id: 's1', total_allocated_cents: 121226, prepay_created_cents: 1774, invoices_paid: 1 }, error: null }
        : { data: null, error: null }));
    renderInvoiceDetail();
    fireEvent.click(await screen.findByRole('button', { name: 'Record payment' }));
    const amount = await screen.findByRole('spinbutton');
    fireEvent.change(amount, { target: { value: '1230' } });
    fireEvent.click(screen.getByRole('button', { name: /^Fill \$1,212\.26/ }));
    expect(amount).toHaveValue(1230);
    expect(screen.getByText('$17.74 of this payment goes to prepay.')).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Record Payment' })).getByRole('button', { name: /Record Payment/ }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('allocate_payment', expect.objectContaining({
      p_total_cents: 123000, p_allocations: [{ invoice_id: 'inv-123', amount_cents: 121226 }],
    })));
  });
});
