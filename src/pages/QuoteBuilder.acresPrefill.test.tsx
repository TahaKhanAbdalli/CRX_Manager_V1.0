/**
 * QuoteBuilder.acresPrefill.test.tsx — a new quote line starts with acres (Mason, 2026-11-24).
 *
 * Reps retyped the acres on every line. A new line now takes the acres of the line above it in
 * its section, or else the section field's acres, shows where they came from until the rep types
 * there, and never changes another line. Totals use whatever the box holds, as before.
 * Uses the real data router, as QuoteBuilder.saveNavigation.test.tsx does; only the database,
 * auth, toast and side-effect libraries are mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RouterProvider, createMemoryRouter } from 'react-router';

vi.mock('react-router-dom', async () => vi.importActual('react-router'));

const { mockFrom, mockRpc, mockToast } = vi.hoisted(() => ({
  mockFrom: vi.fn(),
  mockRpc: vi.fn(),
  mockToast: vi.fn(),
}));

vi.mock('../lib/db', async () => {
  const { assertRpcResult } = await vi.importActual<typeof import('../lib/db')>('../lib/db');
  return {
    supabase: { from: mockFrom, rpc: mockRpc },
    supabaseUntyped: { from: mockFrom, rpc: mockRpc },
    checkMutationResult: vi.fn(),
    assertRpcResult,
    hasRpcCode: () => false,
    RpcErrorCodes: {},
    rpcAuthErrorMessage: () => null,
    sanitizeError: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});
// Fixtures already carry cost; the admin cost read passes rows through.
vi.mock('../lib/costFields', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/costFields')>()),
  withAdminCost: async (_table: string, row: unknown) => row,
  withAdminCosts: async (_table: string, rows: readonly unknown[]) => [...rows],
  withAdminNestedCosts: async (_table: string, rows: readonly unknown[]) => [...rows],
}));
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ profile: { id: 'user-1', role: 'admin', full_name: 'Test Admin' }, role: 'admin' }),
}));
vi.mock('../components/ui/Toast', () => ({ useToast: () => ({ toast: mockToast }) }));
vi.mock('../lib/sentry', () => ({ Sentry: { captureMessage: vi.fn(), captureException: vi.fn() } }));
vi.mock('../lib/activityLogger', () => ({ logActivity: vi.fn() }));
vi.mock('../lib/notificationTriggers', () => ({ notifyLargeOrder: vi.fn(), notifyCreditLimitExceeded: vi.fn() }));
vi.mock('../lib/metrics', () => ({ trackBusinessEvent: vi.fn() }));
vi.mock('../lib/orderConfirmedEmail', () => ({ sendOrderConfirmedEmail: vi.fn() }));
vi.mock('../lib/quotePdf', () => ({ downloadQuotePdf: vi.fn(), generateQuotePdf: vi.fn() }));
vi.mock('../lib/emailService', () => ({ sendEmail: vi.fn(), pdfToBase64: vi.fn(), buildEmailHtml: vi.fn(() => '') }));
vi.mock('../lib/rupCompliance', () => ({
  checkRUPCompliance: vi.fn().mockResolvedValue({ compliant: true, warnings: [], rupProductNames: [] }),
}));
vi.mock('../components/quotes/QuoteCustomerChecks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../components/quotes/QuoteCustomerChecks')>()),
  QuoteCreditStatus: () => null,
}));
vi.mock('../lib/customerTier', () => ({ readAssignedTier: async () => 1 }));
vi.mock('../components/ui/CommissionSplitEditor', () => ({ default: () => null }));
vi.mock('../lib/quoteProductLine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/quoteProductLine')>();
  return { ...actual, assignQuoteProduct: vi.fn(actual.assignQuoteProduct) };
});

import { assignQuoteProduct } from '../lib/quoteProductLine';
import QuoteBuilder from './QuoteBuilder';

const customer = {
  id: 'customer-1', farm_name: 'North Farm', assigned_tier: 1, is_active: true,
  default_commission_split: { splits: [{ recipient: 'Test Admin', percentage: 100 }] },
};
const product = {
  id: 'product-1', product_name: 'Alpha Chem', is_active: true, current_cost: 6, tier1_price: 10,
  unit_size: 'gal', inventory_unit: 'gal', rate_per_acre: 2, rate_unit: 'gal',
};
const field = { id: 'field-1', field_name: 'Home Quarter', customer_id: 'customer-1', total_acres: 80, measured_acres: null, override_acres: null };
const fieldB = { id: 'field-2', field_name: 'West Half', customer_id: 'customer-1', total_acres: 120, measured_acres: null, override_acres: null };

/** A saved draft: one section on Home Quarter, one line at 80 ac (a loaded line has no acres source). */
const savedQuote = {
  id: 'quote-1', quote_number: 'Q-2026-0009', customer_id: 'customer-1', customer, created_by: 'user-1', tier: 1,
  valid_days: 30, header_notes: '', footer_notes: '', status: 'draft', is_planned: false,
  commission_split: { splits: [] }, created_at: new Date().toISOString(), row_version: 3,
};
const savedSection = {
  id: 'section-1', quote_id: 'quote-1', section_name: 'Section 1', sort_order: 0, section_notes: null,
  section_header_notes: null, needed_by_date: null, field_id: 'field-1',
};
const savedItem = {
  id: 'item-1', quote_id: 'quote-1', section_id: 'section-1', product_id: 'product-1', sort_order: 0, product,
  calc_mode: 'rate_acres', total_units_needed: 160, price_per_unit: 10, price_override: null, current_cost: 6,
  suggested_rate: 2, actual_rate: 2, rate_unit: 'gal', oz_per_acre: null, price_per_acre: null, acres: 80,
  unit_size: 'gal', profit: 640, total_price: 1600, net_margin: 40, notes: null,
};

/** Like `chain`, but a single-row read answers the row (the saved quote's header). */
function rowChain(data: unknown) {
  const self = chain(data);
  const row = Array.isArray(data) ? data[0] ?? null : data;
  self.single = () => Promise.resolve({ data: row, error: null });
  self.maybeSingle = () => Promise.resolve({ data: row, error: null });
  return self;
}

/** A Supabase-like query chain: every filter returns itself, awaiting it answers `data`. */
function chain(data: unknown) {
  const self: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'neq', 'in', 'is', 'not', 'or', 'gte', 'lte', 'order', 'limit', 'range', 'ilike']) {
    self[m] = () => self;
  }
  self.single = () => Promise.resolve({ data: null, error: null });
  self.maybeSingle = () => Promise.resolve({ data: null, error: null });
  const promise = Promise.resolve({ data, error: null });
  self.then = promise.then.bind(promise);
  return self;
}

function renderNewQuote() {
  const router = createMemoryRouter(
    [{ path: '/quotes/new', element: <QuoteBuilder /> }, { path: '/quotes/:id', element: <p>Saved</p> }],
    { initialEntries: ['/quotes/new'] },
  );
  render(<RouterProvider router={router} />);
}

const acres = () => screen.getAllByLabelText('Acres').map((el) => (el as HTMLInputElement).value);

async function pickCustomer() {
  const customerBox = await screen.findByRole('combobox', { name: 'Customer' });
  fireEvent.change(customerBox, { target: { value: 'North' } });
  fireEvent.click(await screen.findByRole('option', { name: /North Farm/ }));
}

async function pickProductOnLastLine() {
  const selects = await screen.findAllByRole('button', { name: /Select product/ });
  fireEvent.click(selects[selects.length - 1]);
  const picker = await screen.findByPlaceholderText('Search by name, SKU, category, or vendor...');
  fireEvent.click(within(picker.closest('[role="dialog"]') as HTMLElement).getByText('Alpha Chem'));
  await waitFor(() => expect(screen.queryByPlaceholderText('Search by name, SKU, category, or vendor...')).not.toBeInTheDocument());
  expect(assignQuoteProduct).toHaveBeenCalledWith(expect.objectContaining({ product_id: '' }), expect.objectContaining(product), 1);
}

describe('QuoteBuilder — acres on a new line', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFrom.mockImplementation((table: string) => chain(
      table === 'customers' ? [customer] : table === 'products' ? [product] : table === 'fields' ? [field] : [],
    ));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
      ? { data: { status: 'saved', quote_id: '5c1d9e2a-7b3f-4a6e-8d0c-1f2e3a4b5c6d', row_version: 1, item_ids: {} }, error: null }
      : name === 'generate_quote_number'
        ? { data: 'Q-2026-0001', error: null }
        : { data: null, error: null }));
  });

  it('copies the line above, says so until the rep types, and never changes the line above', { timeout: 20000 }, async () => {
    renderNewQuote();
    await pickCustomer();
    fireEvent.click(await screen.findByRole('button', { name: 'Add one' }));
    // No line above and no field: the first line starts empty, with no hint.
    expect(acres()).toEqual(['']);
    expect(screen.queryByText(/^Filled from/)).not.toBeInTheDocument();
    await pickProductOnLastLine();
    fireEvent.change(screen.getByLabelText('Acres'), { target: { value: '40' } });

    fireEvent.click(screen.getByRole('button', { name: 'Add product' }));
    await waitFor(() => expect(acres()).toEqual(['40', '40']));
    const hint = screen.getByText(/^Copied from line above/);
    expect(screen.getAllByLabelText('Acres')[1]).toHaveAttribute('aria-describedby', hint.id);
    expect(screen.getAllByLabelText('Acres')[0]).not.toHaveAttribute('aria-describedby');

    // The rep's own number replaces it; the hint goes, and the line above keeps its acres.
    fireEvent.change(screen.getAllByLabelText('Acres')[1], { target: { value: '55' } });
    expect(acres()).toEqual(['40', '55']);
    expect(screen.queryByText(/^Copied from line above/)).not.toBeInTheDocument();

    // A later line copies the line just above it, not the first line.
    fireEvent.click(screen.getByRole('button', { name: 'Add product' }));
    await waitFor(() => expect(acres()).toEqual(['40', '55', '55']));
  });

  it("fills from the section's field when the line above has none", { timeout: 20000 }, async () => {
    renderNewQuote();
    await pickCustomer();
    const fieldBox = await screen.findByRole('combobox', { name: 'Field for Section 1' });
    fireEvent.change(fieldBox, { target: { value: 'Ho' } });
    fireEvent.click(await screen.findByRole('option', { name: /Home Quarter/ }));
    await waitFor(() => expect(fieldBox).toHaveValue('Home Quarter'));

    fireEvent.click(await screen.findByRole('button', { name: 'Add one' }));
    await waitFor(() => expect(acres()).toEqual(['80']));
    expect(screen.getByText(/^Filled from field/)).toBeInTheDocument();

    // Cleared by hand, the next line has no acres above it and takes the field's again.
    fireEvent.change(screen.getByLabelText('Acres'), { target: { value: '' } });
    expect(screen.queryByText(/^Filled from field/)).not.toBeInTheDocument();
    await pickProductOnLastLine();
    fireEvent.click(screen.getByRole('button', { name: 'Add product' }));
    await waitFor(() => expect(acres()).toEqual(['', '80']));
    expect(screen.getByText(/^Filled from field/)).toBeInTheDocument();

    // A third line, filled from the field and given no product yet.
    fireEvent.click(screen.getByRole('button', { name: 'Add product' }));
    await waitFor(() => expect(acres()).toEqual(['', '80', '80']));

    // Clearing the field never changes acres: the filled lines keep theirs and stay flagged (Mason, #2713).
    fireEvent.click(screen.getByRole('button', { name: /^Clear field/ }));
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Field for Section 1' })).toHaveValue(''));
    expect(acres()).toEqual(['', '80', '80']);
    expect(screen.getByText(/^Filled from field: check/)).toBeInTheDocument();
    expect(screen.getByText(/^Copied from line above: check/)).toBeInTheDocument();

    // The third line is still untouched after the clear: closing its picker drops it.
    const selects = screen.getAllByRole('button', { name: /Select product/ });
    fireEvent.click(selects[selects.length - 1]);
    fireEvent.keyDown(await screen.findByPlaceholderText('Search by name, SKU, category, or vendor...'), { key: 'Escape' });
    await waitFor(() => expect(acres()).toEqual(['', '80']));
  });

  it("a reopened quote's new line below a saved line starts empty: neither the saved acres nor the field's are guessed (Taha, Sol, #2445)", { timeout: 20000 }, async () => {
    mockFrom.mockImplementation((table: string) => rowChain(
      table === 'quotes' ? savedQuote : table === 'quote_sections' ? [savedSection] : table === 'quote_items' ? [savedItem]
        : table === 'customers' ? [customer] : table === 'products' ? [product] : table === 'fields' ? [field, fieldB] : [],
    ));
    mockRpc.mockImplementation((name: string) => Promise.resolve({ data: name === 'get_quote_versions' ? [] : null, error: null }));
    const router = createMemoryRouter(
      [{ path: '/quotes/:id/edit', element: <QuoteBuilder /> }],
      { initialEntries: ['/quotes/quote-1/edit'] },
    );
    render(<RouterProvider router={router} />);
    await waitFor(() => expect(acres()).toEqual(['80']));

    const fieldBox = await screen.findByRole('combobox', { name: 'Field for Section 1' });
    fireEvent.change(fieldBox, { target: { value: 'West' } });
    fireEvent.click(await screen.findByRole('option', { name: /West Half/ }));
    await waitFor(() => expect(fieldBox).toHaveValue('West Half'));
    // The saved line keeps its acres, flagged for the rep to check before the next save (Sol, #2713).
    expect(acres()).toEqual(['80']);
    expect(mockToast).toHaveBeenCalledWith('warning', expect.stringContaining('saved lines keep their acres'));
    expect(screen.getByText(/^Field changed: check/)).toBeInTheDocument();
    expect(screen.getByLabelText('Acres')).toHaveClass('bg-amber-50');

    // The saved 80 may be stale (field changed) or a partial treatment: the new line is left for the rep.
    fireEvent.click(screen.getByRole('button', { name: 'Add product' }));
    await waitFor(() => expect(acres()).toEqual(['80', '']));
    expect(screen.queryByText(/^(Filled from field|Copied from line above)/)).not.toBeInTheDocument();
  });

  it('starts the next line empty when the line above has 0 acres typed, even with a field (Luna, #2445)', { timeout: 20000 }, async () => {
    renderNewQuote();
    await pickCustomer();
    const fieldBox = await screen.findByRole('combobox', { name: 'Field for Section 1' });
    fireEvent.change(fieldBox, { target: { value: 'Ho' } });
    fireEvent.click(await screen.findByRole('option', { name: /Home Quarter/ }));
    await waitFor(() => expect(fieldBox).toHaveValue('Home Quarter'));
    fireEvent.click(await screen.findByRole('button', { name: 'Add one' }));
    await waitFor(() => expect(acres()).toEqual(['80']));
    await pickProductOnLastLine();
    fireEvent.change(screen.getByLabelText('Acres'), { target: { value: '0' } });

    fireEvent.click(screen.getByRole('button', { name: 'Add product' }));
    await waitFor(() => expect(acres()).toEqual(['0', '']));
    expect(screen.queryByText(/^(Filled from field|Copied from line above)/)).not.toBeInTheDocument();
  });

  it('a field picked afterwards never rewrites acres: the typed line and its copy keep 40, both flagged (Mason, #2713)', { timeout: 20000 }, async () => {
    renderNewQuote();
    await pickCustomer();
    fireEvent.click(await screen.findByRole('button', { name: 'Add one' }));
    await pickProductOnLastLine();
    fireEvent.change(screen.getByLabelText('Acres'), { target: { value: '40' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add product' }));
    await waitFor(() => expect(acres()).toEqual(['40', '40']));

    const fieldBox = await screen.findByRole('combobox', { name: 'Field for Section 1' });
    fireEvent.change(fieldBox, { target: { value: 'Ho' } });
    fireEvent.click(await screen.findByRole('option', { name: /Home Quarter/ }));
    await waitFor(() => expect(fieldBox).toHaveValue('Home Quarter'));
    expect(acres()).toEqual(['40', '40']);
    expect(screen.getByText(/^Field changed: check/)).toBeInTheDocument();
    expect(screen.getByText(/^Copied from line above: check/)).toBeInTheDocument();
  });

  it('acres confirmed by a save are flagged again by a later field change, never rewritten (Sol, Mason, #2713)', { timeout: 20000 }, async () => {
    mockFrom.mockImplementation((table: string) => rowChain(
      table === 'quotes' ? savedQuote : table === 'quote_sections' ? [savedSection] : table === 'quote_items' ? [savedItem]
        : table === 'customers' ? [customer] : table === 'products' ? [product] : table === 'fields' ? [field, fieldB] : [],
    ));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
      ? { data: { status: 'saved', quote_id: 'quote-1', row_version: 4, item_ids: {} }, error: null }
      : { data: name === 'get_quote_versions' ? [] : null, error: null }));
    const router = createMemoryRouter(
      [{ path: '/quotes/:id/edit', element: <QuoteBuilder /> }],
      { initialEntries: ['/quotes/quote-1/edit'] },
    );
    render(<RouterProvider router={router} />);
    await waitFor(() => expect(acres()).toEqual(['80']));

    // Typed 40 on line A; line B copies it; the save confirms the copy.
    fireEvent.change(screen.getByLabelText('Acres'), { target: { value: '40' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add product' }));
    await pickProductOnLastLine();
    await waitFor(() => expect(acres()).toEqual(['40', '40']));
    fireEvent.click(screen.getByText('Save draft'));
    fireEvent.click(await screen.findByRole('button', { name: "Yes, they're right" }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
    await waitFor(() => expect(screen.getAllByLabelText('Acres')[1]).not.toHaveClass('bg-amber-50'));

    // A new 120-acre field: both lines keep 40 and are highlighted again, so the next save asks.
    const fieldBox = await screen.findByRole('combobox', { name: 'Field for Section 1' });
    fireEvent.change(fieldBox, { target: { value: 'West' } });
    fireEvent.click(await screen.findByRole('option', { name: /West Half/ }));
    await waitFor(() => expect(fieldBox).toHaveValue('West Half'));
    expect(acres()).toEqual(['40', '40']);
    for (const box of screen.getAllByLabelText('Acres')) expect(box).toHaveClass('bg-amber-50');
    fireEvent.click(screen.getByText('Save draft'));
    expect(await screen.findByText(/^2 lines have acres filled in automatically/)).toBeInTheDocument();
  });

  it("changing a saved line's product keeps its acres but flags them, so the next save asks (Sol round 8, #2713)", { timeout: 20000 }, async () => {
    const productB = { ...product, id: 'product-2', product_name: 'Beta Chem', rate_per_acre: 1 };
    mockFrom.mockImplementation((table: string) => rowChain(
      table === 'quotes' ? savedQuote : table === 'quote_sections' ? [savedSection] : table === 'quote_items' ? [savedItem]
        : table === 'customers' ? [customer] : table === 'products' ? [product, productB] : table === 'fields' ? [field] : [],
    ));
    mockRpc.mockImplementation((name: string) => Promise.resolve({ data: name === 'get_quote_versions' ? [] : null, error: null }));
    const router = createMemoryRouter(
      [{ path: '/quotes/:id/edit', element: <QuoteBuilder /> }],
      { initialEntries: ['/quotes/quote-1/edit'] },
    );
    render(<RouterProvider router={router} />);
    await waitFor(() => expect(acres()).toEqual(['80']));
    expect(screen.getByLabelText('Acres')).not.toHaveClass('bg-amber-50');

    fireEvent.click(screen.getAllByRole('button', { name: /Actions for line 1/ })[0]);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change product' }));
    const picker = await screen.findByPlaceholderText('Search by name, SKU, category, or vendor...');
    fireEvent.click(within(picker.closest('[role="dialog"]') as HTMLElement).getByText('Beta Chem'));
    await waitFor(() => expect(screen.getByText(/^Product changed: check/)).toBeInTheDocument());
    expect(assignQuoteProduct).toHaveBeenCalledWith(expect.objectContaining({ id: savedItem.id, product_id: product.id }), expect.objectContaining(productB), 1);
    expect(acres()).toEqual(['80']);
    expect(screen.getByLabelText('Acres')).toHaveClass('bg-amber-50');
    fireEvent.click(screen.getByText('Save draft'));
    expect(await screen.findByText(/^1 line has acres filled in automatically/)).toBeInTheDocument();
  });

  it("a customer change flags a fieldless saved line's acres, and the question names each line and its acres (Sol round 9, #2713)", { timeout: 20000 }, async () => {
    const customerB = { ...customer, id: 'customer-2', farm_name: 'South Farm' };
    mockFrom.mockImplementation((table: string) => rowChain(
      table === 'quotes' ? savedQuote : table === 'quote_sections' ? [{ ...savedSection, field_id: null }]
        : table === 'quote_items' ? [savedItem]
          : table === 'customers' ? [customer, customerB] : table === 'products' ? [product] : table === 'fields' ? [] : [],
    ));
    mockRpc.mockImplementation((name: string) => Promise.resolve({ data: name === 'get_quote_versions' ? [] : null, error: null }));
    const router = createMemoryRouter(
      [{ path: '/quotes/:id/edit', element: <QuoteBuilder /> }],
      { initialEntries: ['/quotes/quote-1/edit'] },
    );
    render(<RouterProvider router={router} />);
    await waitFor(() => expect(acres()).toEqual(['80']));
    expect(screen.getByLabelText('Acres')).not.toHaveClass('bg-amber-50');

    const customerBox = await screen.findByRole('combobox', { name: 'Customer' });
    fireEvent.change(customerBox, { target: { value: 'South' } });
    fireEvent.click(await screen.findByRole('option', { name: /South Farm/ }));
    await waitFor(() => expect(screen.getByText(/^Customer changed: check/)).toBeInTheDocument());
    expect(acres()).toEqual(['80']);
    expect(screen.getByLabelText('Acres')).toHaveClass('bg-amber-50');
    expect(mockToast).toHaveBeenCalledWith('warning', 'The customer changed. Check the acres highlighted in yellow.');
    fireEvent.click(screen.getByText('Save draft'));
    expect(await screen.findByText(/^1 line has acres filled in automatically \(highlighted in yellow\): Alpha Chem: 80 ac\. /)).toBeInTheDocument();
  });

  it('clearing the customer, then picking another, still flags the acres (Sol round 10, #2713)', { timeout: 20000 }, async () => {
    const customerB = { ...customer, id: 'customer-2', farm_name: 'South Farm' };
    mockFrom.mockImplementation((table: string) => rowChain(
      table === 'quotes' ? savedQuote : table === 'quote_sections' ? [{ ...savedSection, field_id: null }]
        : table === 'quote_items' ? [savedItem]
          : table === 'customers' ? [customer, customerB] : table === 'products' ? [product] : table === 'fields' ? [] : [],
    ));
    mockRpc.mockImplementation((name: string) => Promise.resolve({ data: name === 'get_quote_versions' ? [] : null, error: null }));
    const router = createMemoryRouter(
      [{ path: '/quotes/:id/edit', element: <QuoteBuilder /> }],
      { initialEntries: ['/quotes/quote-1/edit'] },
    );
    render(<RouterProvider router={router} />);
    await waitFor(() => expect(acres()).toEqual(['80']));

    fireEvent.click(await screen.findByRole('button', { name: /^Clear customer/ }));
    const customerBox = await screen.findByRole('combobox', { name: 'Customer' });
    fireEvent.change(customerBox, { target: { value: 'South' } });
    fireEvent.click(await screen.findByRole('option', { name: /South Farm/ }));
    await waitFor(() => expect(screen.getByText(/^Customer changed: check/)).toBeInTheDocument());
    expect(acres()).toEqual(['80']);
    fireEvent.click(screen.getByText('Save draft'));
    expect(await screen.findByText(/^1 line has acres filled in automatically/)).toBeInTheDocument();
  });

  it('Download PDF refuses a rate line with no acres, which would print at $0 (Sol, #2713)', { timeout: 20000 }, async () => {
    renderNewQuote();
    await pickCustomer();
    fireEvent.click(await screen.findByRole('button', { name: 'Add one' }));
    await pickProductOnLastLine();
    expect(acres()).toEqual(['']);

    const { downloadQuotePdf } = await import('../lib/quotePdf');
    fireEvent.click(screen.getAllByRole('button', { name: 'More actions' })[0]);
    fireEvent.click(await screen.findByRole('menuitem', { name: /Download PDF/ }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('has a rate but no acres')));
    expect(downloadQuotePdf).not.toHaveBeenCalled();
  });

  it('saves and prices the filled acres exactly as typed acres', { timeout: 20000 }, async () => {
    renderNewQuote();
    await pickCustomer();
    fireEvent.click(await screen.findByRole('button', { name: 'Add one' }));
    await pickProductOnLastLine();
    fireEvent.change(screen.getByLabelText('Acres'), { target: { value: '40' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add product' }));
    await pickProductOnLastLine();

    // The auto-filled acres are checked before saving: "Let me check" saves nothing.
    expect(screen.getAllByLabelText('Acres')[1]).toHaveClass('bg-amber-50');
    fireEvent.click(screen.getByText('Save draft'));
    expect(await screen.findByText(/^1 line has acres filled in automatically/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Let me check' }));
    await waitFor(() => expect(screen.queryByText(/acres filled in automatically/)).not.toBeInTheDocument());
    expect(mockRpc).not.toHaveBeenCalledWith('save_quote', expect.anything());

    fireEvent.click(screen.getByText('Save draft'));
    fireEvent.click(await screen.findByRole('button', { name: "Yes, they're right" }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
    const args = mockRpc.mock.calls.find(([name]) => name === 'save_quote')?.[1] as {
      p_sections: { items: { acres: number | null; total_units_needed: number | null; total_price: number }[] }[];
    };
    const [typed, filled] = args.p_sections[0].items;
    expect(filled.acres).toBe(40);
    // Same product, rate and acres: the filled line is priced exactly like the typed one.
    expect(filled.total_units_needed).toBe(typed.total_units_needed);
    expect(filled.total_price).toBe(typed.total_price);
    expect(filled.total_price).toBeGreaterThan(0);
  });

  it('a failed save keeps the auto-filled acres highlighted, and a PDF download requires saving (Sol, #2445)', { timeout: 20000 }, async () => {
    renderNewQuote();
    await pickCustomer();
    fireEvent.click(await screen.findByRole('button', { name: 'Add one' }));
    await pickProductOnLastLine();
    fireEvent.change(screen.getByLabelText('Acres'), { target: { value: '40' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add product' }));
    await pickProductOnLastLine();

    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
      ? { data: null, error: { message: 'save refused' } }
      : name === 'generate_quote_number' ? { data: 'Q-2026-0001', error: null } : { data: null, error: null }));
    fireEvent.click(screen.getByText('Save draft'));
    fireEvent.click(await screen.findByRole('button', { name: "Yes, they're right" }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
    await waitFor(() => expect(screen.queryByText(/acres filled in automatically/)).not.toBeInTheDocument());
    expect(screen.getAllByLabelText('Acres')[1]).toHaveClass('bg-amber-50');

    const { downloadQuotePdf } = await import('../lib/quotePdf');
    fireEvent.click(screen.getAllByRole('button', { name: 'More actions' })[0]);
    fireEvent.click(await screen.findByRole('menuitem', { name: /Download PDF/ }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'warning', 'You have unsaved changes. Save the quote before downloading the PDF.',
    ));
    expect(screen.queryByText(/acres filled in automatically/)).not.toBeInTheDocument();
    expect(downloadQuotePdf).not.toHaveBeenCalled();
  });

  it('still drops a filled line the rep closes the product picker on, untouched', { timeout: 20000 }, async () => {
    renderNewQuote();
    await pickCustomer();
    fireEvent.click(await screen.findByRole('button', { name: 'Add one' }));
    await pickProductOnLastLine();
    fireEvent.change(screen.getByLabelText('Acres'), { target: { value: '40' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add product' }));
    await waitFor(() => expect(acres()).toEqual(['40', '40']));

    fireEvent.click(screen.getByRole('button', { name: /Select product/ }));
    const picker = await screen.findByPlaceholderText('Search by name, SKU, category, or vendor...');
    fireEvent.keyDown(picker, { key: 'Escape' });
    await waitFor(() => expect(acres()).toEqual(['40']));
  });
});

// Quote Page Upgrades PR 7 (E1): "Acres for this section" fills the section's blank or 0 lines.
describe('QuoteBuilder — section acres fill (PR 7)', () => {
  const lines = [
    { ...savedItem, id: 'item-blank', sort_order: 1, acres: null, total_units_needed: null, total_price: 0, profit: 0 },
    { ...savedItem, id: 'item-zero', sort_order: 2, acres: 0, total_units_needed: 0, total_price: 0, profit: 0 },
    { ...savedItem, id: 'item-80', sort_order: 3 },
    { ...savedItem, id: 'item-qty', sort_order: 4, calc_mode: 'units_direct', acres: null, total_units_needed: 7, total_price: 70, profit: 28 },
  ];
  const quantities = () => screen.getAllByRole('spinbutton', { name: 'Quantity' }).map((el) => (el as HTMLInputElement).value);

  beforeEach(() => {
    vi.clearAllMocks();
    mockFrom.mockImplementation((table: string) => rowChain(
      table === 'quotes' ? savedQuote : table === 'quote_sections' ? [{ ...savedSection, field_id: null }] : table === 'quote_items' ? lines
        : table === 'customers' ? [customer] : table === 'products' ? [product] : [],
    ));
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'save_quote'
      ? { data: { status: 'saved', quote_id: 'quote-1', row_version: 4, item_ids: {} }, error: null }
      : { data: name === 'get_quote_versions' ? [] : null, error: null }));
    render(<RouterProvider router={createMemoryRouter([{ path: '/quotes/:id/edit', element: <QuoteBuilder /> }], { initialEntries: ['/quotes/quote-1/edit'] })} />);
  });

  it('fills blank and 0 lines, keeps typed acres and a typed quantity, refills its own fill, and never asks to check them', { timeout: 20000 }, async () => {
    await waitFor(() => expect(acres()).toEqual(['', '0', '80', '']));
    const box = screen.getByLabelText('Acres for this section');
    const fill = screen.getByRole('button', { name: 'Fill blank lines' });
    // The hint counts from the current lines with Fill's own rule.
    expect(screen.getByText('3 lines with blank or 0 acres can be filled. Acres only on 1 typed-quantity line: the quantity stays. 1 line stays unchanged.')).toBeInTheDocument();
    // Invalid input changes nothing.
    for (const bad of ['0', '-5']) {
      fireEvent.change(box, { target: { value: bad } });
      expect(fill).toBeDisabled();
      fireEvent.keyDown(box, { key: 'Enter' });
      expect(acres()).toEqual(['', '0', '80', '']);
    }
    // A typo (1200 for 120), fixed by filling again: the box's own lines refill, the typed 80 never.
    fireEvent.change(box, { target: { value: '1200' } });
    fireEvent.click(fill);
    await waitFor(() => expect(acres()).toEqual(['1200', '1200', '80', '1200']));
    expect(mockToast).toHaveBeenCalledWith('success', 'Filled 3 lines');
    expect(box).toHaveValue(null);
    expect(screen.getByText('3 previously filled lines can be updated. Acres only on 1 typed-quantity line: the quantity stays. 1 line stays unchanged.')).toBeInTheDocument();
    fireEvent.change(box, { target: { value: '120' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(acres()).toEqual(['120', '120', '80', '120']));
    expect(mockToast).toHaveBeenCalledWith('success', 'Corrected 3 lines');
    // The typed-quantity line keeps its quantity; the rate lines are repriced at 120 ac x 2 gal.
    expect(quantities()).toEqual(['240', '240', '160', '7']);
    expect(screen.queryByText(/: check$/)).not.toBeInTheDocument();
    // Enter never saved; Save does not ask about the filled acres.
    expect(mockRpc).not.toHaveBeenCalledWith('save_quote', expect.anything());
    fireEvent.click(screen.getByText('Save draft'));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
    expect(screen.queryByText(/acres filled in automatically/)).not.toBeInTheDocument();
    const args = mockRpc.mock.calls.find(([name]) => name === 'save_quote')?.[1] as {
      p_sections: { items: { acres: number | null; total_units_needed: number | null; calc_mode: string }[] }[];
    };
    expect(args.p_sections[0].items.map((i) => [i.acres, i.total_units_needed, i.calc_mode])).toEqual([
      [120, 240, 'rate_acres'], [120, 240, 'rate_acres'], [80, 160, 'rate_acres'], [120, 7, 'units_direct'],
    ]);
  });

  it('a save makes the filled acres the rep\'s own: the box no longer refills them', { timeout: 20000 }, async () => {
    await waitFor(() => expect(acres()).toEqual(['', '0', '80', '']));
    const box = screen.getByLabelText('Acres for this section');
    fireEvent.change(box, { target: { value: '120' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fill blank lines' }));
    await waitFor(() => expect(acres()).toEqual(['120', '120', '80', '120']));
    fireEvent.click(screen.getByText('Save draft'));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
    await waitFor(() => expect(screen.getByLabelText('Acres for this section')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Acres for this section'), { target: { value: '100' } });
    fireEvent.keyDown(screen.getByLabelText('Acres for this section'), { key: 'Enter' });
    expect(mockToast).toHaveBeenCalledWith('info', 'No eligible lines to fill');
    expect(acres()).toEqual(['120', '120', '80', '120']);
    // Invalid input says what is needed and changes nothing.
    fireEvent.change(screen.getByLabelText('Acres for this section'), { target: { value: '0' } });
    fireEvent.keyDown(screen.getByLabelText('Acres for this section'), { key: 'Enter' });
    expect(mockToast).toHaveBeenCalledWith('info', 'Type acres above 0.');
  });

  it('never refills a line the rep typed in after a fill, and says so when no line is blank', { timeout: 20000 }, async () => {
    await waitFor(() => expect(acres()).toEqual(['', '0', '80', '']));
    const box = screen.getByLabelText('Acres for this section');
    fireEvent.change(box, { target: { value: '50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fill blank lines' }));
    await waitFor(() => expect(acres()).toEqual(['50', '50', '80', '50']));
    // A line the rep types in after a fill is the rep's own again, even retyping the same figure.
    fireEvent.change(screen.getAllByLabelText('Acres')[0], { target: { value: '50.0' } });
    expect(screen.getByText('2 previously filled lines can be updated. Acres only on 1 typed-quantity line: the quantity stays. 2 lines stay unchanged.')).toBeInTheDocument();
    fireEvent.change(screen.getAllByLabelText('Acres')[0], { target: { value: '55' } });
    fireEvent.change(box, { target: { value: '60' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fill blank lines' }));
    await waitFor(() => expect(acres()).toEqual(['55', '60', '80', '60']));
    fireEvent.change(screen.getAllByLabelText('Acres')[1], { target: { value: '61' } });
    fireEvent.change(screen.getAllByLabelText('Acres')[3], { target: { value: '62' } });
    fireEvent.change(box, { target: { value: '70' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fill blank lines' }));
    expect(mockToast).toHaveBeenCalledWith('info', 'No eligible lines to fill');
    expect(acres()).toEqual(['55', '61', '80', '62']);
  });
});

// PR 8 (B7, Mason 2026-12-08): switching a line's product loads the new product's default rate,
// never the old typed one, and tells the rep what happened to the rate.
describe('QuoteBuilder — rate after a product switch', () => {
  const pint = { ...product, id: 'product-2', product_name: 'Beta Chem', rate_per_acre: 1, rate_unit: 'pt' };
  const noRate = { ...product, id: 'product-3', product_name: 'Gamma Chem', rate_per_acre: null, rate_unit: null };

  function renderSaved(item: Record<string, unknown> = savedItem) {
    vi.clearAllMocks();
    mockFrom.mockImplementation((table: string) => rowChain(
      table === 'quotes' ? savedQuote : table === 'quote_sections' ? [savedSection] : table === 'quote_items' ? [item]
        : table === 'customers' ? [customer] : table === 'products' ? [product, pint, noRate] : table === 'fields' ? [field] : [],
    ));
    mockRpc.mockImplementation((name: string) => Promise.resolve({ data: name === 'get_quote_versions' ? [] : null, error: null }));
    const router = createMemoryRouter(
      [{ path: '/quotes/:id/edit', element: <QuoteBuilder /> }],
      { initialEntries: ['/quotes/quote-1/edit'] },
    );
    render(<RouterProvider router={router} />);
  }

  async function switchTo(name: string) {
    fireEvent.click(screen.getAllByRole('button', { name: /Actions for line 1/ })[0]);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change product' }));
    const picker = await screen.findByPlaceholderText('Search by name, SKU, category, or vendor...');
    fireEvent.click(within(picker.closest('[role="dialog"]') as HTMLElement).getByText(name));
    await waitFor(() => expect(screen.queryByPlaceholderText('Search by name, SKU, category, or vendor...')).not.toBeInTheDocument());
  }

  const rateBox = () => screen.getAllByLabelText('Actual rate')[0] as HTMLInputElement;

  it('loads the new default rate and says what changed; hidden in Customer view', { timeout: 20000 }, async () => {
    renderSaved();
    await waitFor(() => expect(rateBox().value).toBe('2'));
    expect(screen.queryByText(/^Rate changed/)).not.toBeInTheDocument();
    await switchTo('Beta Chem');
    expect(rateBox().value).toBe('1');
    expect(screen.getAllByText('Rate changed from 2 gal to 1 pt')[0]).toHaveAttribute('role', 'status');

    fireEvent.click(screen.getAllByRole('button', { name: 'More actions' })[0]);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Customer view (hide costs)' }));
    await waitFor(() => expect(screen.queryByText('Rate changed from 2 gal to 1 pt')).not.toBeInTheDocument());
  });

  it('leaves the rate blank when the new product has none, clears the note on typing, and Save refuses a blank rate', { timeout: 20000 }, async () => {
    renderSaved();
    await waitFor(() => expect(rateBox().value).toBe('2'));
    await switchTo('Gamma Chem');
    expect(rateBox().value).toBe('');
    expect(screen.getAllByText('Enter a rate for this product').length).toBeGreaterThan(0);

    fireEvent.click(screen.getByText('Save draft'));
    const confirm = await screen.findByRole('button', { name: "Yes, they're right" }).catch(() => null);
    if (confirm) fireEvent.click(confirm);
    await waitFor(() => expect(screen.getByRole('region', { name: 'Problems to fix before saving', hidden: true })).toHaveTextContent('"Gamma Chem" in "Section 1" has acres but no rate. Both are required.'));
    expect(mockRpc).not.toHaveBeenCalledWith('save_quote', expect.anything());

    fireEvent.change(rateBox(), { target: { value: '3' } });
    await waitFor(() => expect(screen.queryByText('Enter a rate for this product')).not.toBeInTheDocument());
  });

  it('re-picking the same product keeps a typed rate; the note describes the rate box; a quantity edit clears it', { timeout: 20000 }, async () => {
    renderSaved();
    await waitFor(() => expect(rateBox().value).toBe('2'));
    fireEvent.change(rateBox(), { target: { value: '3' } });
    await switchTo('Alpha Chem');
    expect(rateBox().value).toBe('3');
    expect(screen.queryByText(/^Rate changed/)).not.toBeInTheDocument();

    // Back to the saved rate, then away and back: the quote matches what was saved again.
    fireEvent.change(rateBox(), { target: { value: '2' } });
    await switchTo('Beta Chem');
    expect(rateBox()).toHaveAttribute('aria-describedby', screen.getAllByText('Rate changed from 2 gal to 1 pt')[0].id);
    await switchTo('Alpha Chem');
    expect(screen.getAllByText('Rate changed from 1 pt to 2 gal').length).toBeGreaterThan(0);

    fireEvent.change(screen.getAllByLabelText('Quantity')[0], { target: { value: '150' } });
    await waitFor(() => expect(screen.queryByText(/^Rate changed/)).not.toBeInTheDocument());
  });

  it.each(['NaN', 'Infinity', '-Infinity', Infinity, 8])('saves a typed quantity with a finite rate or null for %s', async (rate) => {
    renderSaved({ ...savedItem, calc_mode: 'units_direct', actual_rate: rate, total_units_needed: 150 });
    await waitFor(() => expect(acres()).toEqual(['80']));
    fireEvent.change(screen.getAllByLabelText('Quantity')[0], { target: { value: '160' } });
    fireEvent.click(screen.getByText('Save draft'));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_quote', expect.anything()));
    const args = mockRpc.mock.calls.find(([name]) => name === 'save_quote')?.[1];
    expect(args).toMatchObject({ p_sections: [{ items: [{ actual_rate: rate === 8 ? 8 : null, total_units_needed: 160 }] }] });
  });

  it('keeps a direct quantity on a repeat pick; a switch clears it and asks for a rate (#3563)', { timeout: 20000 }, async () => {
    renderSaved({ ...savedItem, calc_mode: 'units_direct', total_units_needed: 77, price_per_unit: 8, price_override: 8, notes: 'Custom note' });
    await waitFor(() => expect(acres()).toEqual(['80']));
    await switchTo('Alpha Chem');
    expect(screen.getAllByLabelText('Quantity')[0]).toHaveValue(77);
    expect(screen.getAllByLabelText('Price per unit')[0]).toHaveValue(8);
    expect(screen.getAllByText('Note: Custom note').length).toBeGreaterThan(0);
    await switchTo('Gamma Chem');
    expect(screen.getAllByText('Typed quantity cleared. Enter a rate for this product').length).toBeGreaterThan(0);
    expect(screen.queryByText('Entered by hand')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Save draft'));
    const confirm = await screen.findByRole('button', { name: "Yes, they're right" }).catch(() => null);
    if (confirm) fireEvent.click(confirm);
    await waitFor(() => expect(screen.getByRole('region', { name: 'Problems to fix before saving', hidden: true })).toHaveTextContent('"Gamma Chem" in "Section 1" has acres but no rate. Both are required.'));
    expect(mockRpc).not.toHaveBeenCalledWith('save_quote', expect.anything());
  });

  it('a replacement with a default rate works a typed quantity out from rate and acres (#3563)', { timeout: 20000 }, async () => {
    renderSaved({ ...savedItem, calc_mode: 'units_direct', total_units_needed: 10 });
    await waitFor(() => expect(acres()).toEqual(['80']));
    await switchTo('Beta Chem');
    expect(screen.getAllByText('Typed quantity cleared. Quantity now uses 1 pt per acre').length).toBeGreaterThan(0);
    expect(rateBox().value).toBe('1');
    expect(screen.getAllByLabelText('Quantity')[0]).not.toHaveValue(10);
    expect(screen.queryByText('Entered by hand')).not.toBeInTheDocument();
  });
});
