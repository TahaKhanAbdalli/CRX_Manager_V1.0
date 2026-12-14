import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MSRP_INPUT_ERROR } from '../lib/productMsrp';

const {
  mockApplyPricing,
  mockApprovePricing,
  mockPreviewPricing,
  mockProductUpdate,
  mockProductEq,
  mockToast,
  mockGetCostBasisWorkspace,
  mockGetProductPriceHistory,
  mockNavigate,
} = vi.hoisted(() => ({
  mockNavigate: vi.fn(),
  mockApplyPricing: vi.fn(),
  mockApprovePricing: vi.fn(),
  mockPreviewPricing: vi.fn(),
  mockProductUpdate: vi.fn(),
  mockProductEq: vi.fn(),
  mockToast: vi.fn(),
  mockGetCostBasisWorkspace: vi.fn(),
  mockGetProductPriceHistory: vi.fn(),
}));

const product = {
  id: '11111111-1111-4111-8111-111111111111',
  product_name: 'Test Product',
  sku: '000123',
  category: 'Herbicide',
  vendor: 'Test Supplier',
  manufacturer: 'Test Manufacturer',
  container_size: 2.5,
  unit_size: 'gal',
  inventory_unit: 'gal',
  container_unit: 'jug',
  container_type: 'Jug',
  epa_registration: null,
  is_rup: false,
  signal_word: null,
  rei_hours: null,
  phi_days: null,
  product_form: 'liquid',
  current_cost: 50,
  msrp_cents: 1234 as number | null,
  cost_updated_date: null,
  tier1_price: 62.5,
  tier1_margin: 0.2,
  tier1_gross_margin: 0.25,
  tier2_price: 58.82,
  tier2_margin: 0.15,
  tier2_gross_margin: 0.1765,
  tier3_price: 55.56,
  tier3_margin: 0.1,
  tier3_gross_margin: 0.1111,
  tier1_price_per_acre: null,
  tier2_price_per_acre: null,
  tier3_price_per_acre: null,
  rate_per_acre: null,
  rate_unit: null,
  suggested_rate: null,
  notes: null,
  internal_notes: null,
  quoting_notes: 'Default quote guidance',
  is_active: true,
  pricing_version: 7,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

let routeProductId = product.id;
let routeState: unknown = null;
let detailRole = 'admin';

// The Product page is large; on a busy CI runner its first render can take over the default 1 s wait.
const PAGE_LOAD = { timeout: 5000 };
let productLoadResults: Array<{ data: typeof product | null; error: unknown }> = [];
let costHistoryLoadResult: { data: unknown[] | null; error: unknown } = { data: [], error: null };
let productMutationResult: { data: Array<typeof product>; error: unknown } = {
  data: [product],
  error: null,
};

function chainable(resolveWith: unknown, table?: string) {
  const builder: Record<string, unknown> = {};
  let resolved = resolveWith;
  const self = () => builder;
  for (const method of [
    'select', 'insert', 'upsert', 'delete', 'neq', 'gt', 'gte', 'lt', 'lte',
    'like', 'ilike', 'is', 'in', 'or', 'not', 'match', 'order', 'limit', 'range',
    'single', 'csv', 'explain',
  ]) {
    builder[method] = vi.fn(self);
  }
  builder.eq = vi.fn((...args: unknown[]) => {
    mockProductEq(...args);
    return builder;
  });
  builder.update = vi.fn((...args: unknown[]) => {
    mockProductUpdate(...args);
    resolved = productMutationResult;
    return builder;
  });
  builder.maybeSingle = vi.fn(() => {
    // Only a products read takes a queued product load; other single-row reads (the margin floor) could
    // otherwise take a reload a test had queued if they landed late.
    resolved = (table === 'products' ? productLoadResults.shift() : undefined) ?? { data: product, error: null };
    return builder;
  });
  builder.then = vi.fn((resolve: (value: unknown) => void) => {
    Promise.resolve(resolved).then(resolve);
  });
  return builder;
}

// The Vendors section has its own tests; these page tests only keep its callbacks (KI-170).
type VendorSectionProps = { onVendorChanged: () => void; onVendorSaving: (saving: boolean) => void; lockedReason: string | null };
const vendorSection = vi.hoisted(() => ({ props: null as null | VendorSectionProps }));
vi.mock('../components/products/ProductVendorsSection', () => ({
  default: (props: VendorSectionProps) => { vendorSection.props = props; return null; },
}));
vi.mock('../lib/db', async () => {
  // Use the REAL sanitizeError. Stubbing it as `e instanceof Error ? e.message : …`
  // would re-implement the very defect these screens were just fixed for: a
  // non-throwing postgrest call resolves its error as a PLAIN OBJECT, so an
  // `instanceof Error` stub silently reproduces the swallowed-message bug and the
  // test would pass against a regressed product.
  const { sanitizeError } = await vi.importActual<typeof import('../lib/errorSanitizer')>(
    '../lib/errorSanitizer',
  );
  const actual = await vi.importActual<typeof import('../lib/db')>('../lib/db');
  const supabase = {
    from: vi.fn((table: string) => chainable(
      table === 'products'
        ? { data: [product], error: null }
        : table === 'cost_history'
          ? costHistoryLoadResult
        : table === 'unit_conversions'
          ? { data: [{ id: 'u-gal', unit: 'gal', factor_oz: 128, unit_type: 'volume', notes: null }], error: null }
        : { data: [], error: null },
      table,
    )),
    rpc: vi.fn(() => chainable({ data: {}, error: null })),
    functions: { invoke: vi.fn() },
  };
  return {
    supabase,
    supabaseUntyped: supabase,
    assertRpcResult: vi.fn((value: unknown) => value),
    // Faithful to the real helper: it RE-THROWS result.error, and that error is
    // a plain PostgREST object. A `vi.fn()` no-op here silently deletes the
    // error path, so any test aiming at a catch block would assert against a
    // save that quietly "succeeded" — the same class of problem as stubbing
    // sanitizeError.
    checkMutationResult: vi.fn((result: { error: unknown; data: unknown }) => {
      if (result.error) throw result.error;
    }),
    sanitizeError,
    // The real token matchers: the page reads a rate-lock refusal through them.
    hasRpcCode: actual.hasRpcCode,
    RpcErrorCodes: actual.RpcErrorCodes,
  };
});

// PAR-1: the page asks for the product's parent; these products have none.
vi.mock('../lib/productParents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/productParents')>()),
  getParentOfProduct: async () => null,
}));

vi.mock('../lib/productPricing', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/productPricing')>();
  return {
    ...actual,
    previewProductPricingChanges: mockPreviewPricing,
    approvePricingChangeSet: mockApprovePricing,
    applyProductPricingChangeSet: mockApplyPricing,
  };
});

vi.mock('../lib/productUseTimings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/productUseTimings')>()),
  listProductUseTimingOptions: async () => [
    { code: 'pre_emerge_corn', label: 'Pre-Emerge Corn', timing_code: 'pre_emergence', crop: 'corn', category: 'Herbicide', sort_order: 20, is_active: true },
  ],
}));

vi.mock('../components/ui/Toast', () => ({
  useToast: () => ({ toast: mockToast }),
}));

vi.mock('../lib/productCostBasis', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/productCostBasis')>();
  return { ...actual, getProductCostBasisWorkspace: mockGetCostBasisWorkspace };
});

vi.mock('../lib/supplierPricing', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/supplierPricing')>();
  return { ...actual, getProductPriceHistory: mockGetProductPriceHistory };
});

vi.mock('../components/products/ProductPriceHistory', () => ({
  default: ({ costBasisWorkspace, costBasisBusy, onSelectSupplierBasis, onSelectPurchaseBasis }: {
    costBasisBusy?: boolean;
    costBasisWorkspace?: {
      supplier_candidates: Array<{ supplier_price_observation_id: string }>;
      purchase_candidates: Array<{ purchase_order_item_id: string }>;
    } | null;
    onSelectSupplierBasis?: (candidate: unknown) => void;
    onSelectPurchaseBasis?: (candidate: unknown) => void;
  }) => (
    <div data-testid="price-history" data-busy={String(Boolean(costBasisBusy))}>
      {costBasisWorkspace?.supplier_candidates.map((candidate) => (
        <button key={candidate.supplier_price_observation_id} type="button" onClick={() => onSelectSupplierBasis?.(candidate)}>
          Select supplier evidence
        </button>
      ))}
      {costBasisWorkspace?.purchase_candidates.map((candidate) => (
        <button key={candidate.purchase_order_item_id} type="button" onClick={() => onSelectPurchaseBasis?.(candidate)}>
          Select received PO evidence
        </button>
      ))}
    </div>
  ),
}));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({
    role: detailRole,
    profile: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', full_name: 'Test Admin' },
  }),
}));

vi.mock('react-router-dom', () => ({
  Navigate: () => null,
  useParams: () => ({ id: routeProductId }),
  useNavigate: () => mockNavigate,
  useLocation: () => ({ pathname: `/products/${product.id}`, state: routeState }),
}));

const unsavedPrompt = vi.hoisted(() => ({ state: 'unblocked' as 'unblocked' | 'blocked' }));
vi.mock('../hooks/useUnsavedChanges', () => ({
  useUnsavedChanges: () => ({ state: unsavedPrompt.state, reset: vi.fn(), proceed: vi.fn() }),
}));

vi.mock('../lib/activityLogger', () => ({ logActivity: vi.fn() }));

const { mockLoadRateLock } = vi.hoisted(() => ({ mockLoadRateLock: vi.fn() }));
vi.mock('../lib/productRateLock', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/productRateLock')>()),
  loadProductRateLock: mockLoadRateLock,
}));
const ratesOpen = { is_locked: false, changed_by_name: null, changed_at: '2026-11-03T00:00:00Z', reason: null };
// The correction window has its own tests; here it only reports a saved correction.
vi.mock('../components/products/ProductRateCorrectionModal', () => ({
  default: ({ open, onCorrected }: { open: boolean; onCorrected: () => void }) =>
    open ? <button type="button" onClick={onCorrected}>Finish correction</button> : null,
}));

import ProductDetail from './ProductDetail';

/** Answers the source-and-reason prompt a product-page price change opens before its preview. */
async function giveSourceAndReason(source: string, reason?: string) {
  fireEvent.change(await screen.findByLabelText('Source'), { target: { value: 'Other' } });
  fireEvent.change(screen.getByLabelText(/Source detail/), { target: { value: source } });
  if (reason !== undefined) {
    fireEvent.change(screen.getByLabelText('Reason for the change'), { target: { value: reason } });
  }
  fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));
}

describe('ProductDetail governed pricing flow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApprovePricing.mockResolvedValue(undefined);
    mockLoadRateLock.mockResolvedValue(ratesOpen);
    routeProductId = product.id;
    routeState = null;
    detailRole = 'admin';
    productLoadResults = [];
    costHistoryLoadResult = { data: [], error: null };
    mockGetProductPriceHistory.mockResolvedValue({ product_id: product.id, points: [] });
    productMutationResult = { data: [product], error: null };
    mockPreviewPricing.mockResolvedValue({
      change_set_id: '22222222-2222-4222-8222-222222222222',
      request_fingerprint: 'preview-fingerprint',
      source: 'product_page',
      status: 'previewed',
      expires_at: '2026-07-16T23:00:00Z',
      submitted_row_count: 1,
      ready_count: 1,
      unchanged_count: 0,
      conflict_count: 0,
      invalid_count: 0,
      apply_allowed: true,
      rows: [{
        sequence: 1,
        product_id: product.id,
        submitted_row: { product_name: product.product_name, sku: product.sku },
        row_status: 'ready',
        error_code: null,
        effect: {
          product_id: product.id,
          product_name: product.product_name,
          sku: product.sku,
          pricing_mode: 'margin_driven',
          before: {
            cost: '50.00', cost_cents: 5000n,
            tier1_margin_percent: '20', tier1_margin: 0.2, tier1_price: '62.50', tier1_price_cents: 6250n,
            tier2_margin_percent: '15', tier2_margin: 0.15, tier2_price: '58.82', tier2_price_cents: 5882n,
            tier3_margin_percent: '10', tier3_margin: 0.1, tier3_price: '55.56', tier3_price_cents: 5556n,
            tier1_price_per_acre_cents: null,
            tier2_price_per_acre_cents: null,
            tier3_price_per_acre_cents: null,
          },
          cost: '55.00',
          cost_cents: 5500n,
          tier1_margin_percent: '20', tier1_margin: 0.2, tier1_price: '68.75', tier1_price_cents: 6875n,
          tier2_margin_percent: '15', tier2_margin: 0.15, tier2_price: '64.71', tier2_price_cents: 6471n,
          tier3_margin_percent: '10', tier3_margin: 0.1, tier3_price: '61.11', tier3_price_cents: 6111n,
          tier1_price_per_acre_cents: null,
          tier2_price_per_acre_cents: null,
          tier3_price_per_acre_cents: null,
        },
      }],
    });
    mockApplyPricing.mockResolvedValue({
      change_set_id: '22222222-2222-4222-8222-222222222222',
      status: 'applied',
      applied_count: 1,
      rows: [],
    });
    mockGetCostBasisWorkspace.mockResolvedValue({
      enabled: true,
      product: {
        id: product.id,
        product_name: product.product_name,
        sku: product.sku,
        pricing_version: product.pricing_version,
        current_cost_cents: 5_000n,
        tier1_margin_percent: '20',
        tier2_margin_percent: '15',
        tier3_margin_percent: '10',
      },
      current_basis: null,
      supplier_candidates: [{
        supplier_price_observation_id: 'observation-1',
        vendor_id: 'vendor-1',
        vendor_name: 'Test Supplier',
        quoted_package_cost_cents: 5_500n,
        normalized_cost_cents: 5_500n,
        effective_from: '2026-07-21',
        price_kind: 'quote',
      }],
      purchase_candidates: [],
    });
  });

  it('New product opens a new product carrying only the copied fields (WP-PM-6b)', async () => {
    render(<ProductDetail />);
    fireEvent.click(await screen.findByRole('button', { name: 'New product' }));
    expect(mockNavigate).toHaveBeenCalledWith('/products/new', { state: { duplicateFrom: {
      id: product.id, product_name: product.product_name, category: product.category, vendor: product.vendor,
      manufacturer: product.manufacturer, product_form: product.product_form, inventory_unit: product.inventory_unit,
    } } });
  });

  it('prompts for prices on a just-created product that has none, and not once it has them', async () => {
    routeState = { justCreated: true };
    productLoadResults = [{ data: { ...product, tier1_price: null, tier2_price: null, tier3_price: null } as unknown as typeof product, error: null }];
    const { unmount } = render(<ProductDetail />);
    expect(await screen.findByText(/Product created\. Now set its prices/)).toBeInTheDocument();
    unmount();

    render(<ProductDetail />);
    await screen.findByLabelText('Quoting Notes');
    expect(screen.queryByText(/Product created\. Now set its prices/)).not.toBeInTheDocument();
  });

  it('loads and saves customer-facing Quoting Notes with pricing-version conflict protection', async () => {
    render(<ProductDetail />);
    const quotingNotes = await screen.findByLabelText('Quoting Notes');
    expect(quotingNotes).toHaveValue('Default quote guidance');
    expect(screen.getByText(/customer-facing guidance automatically added to the quote line/i))
      .toBeInTheDocument();

    fireEvent.change(quotingNotes, { target: { value: 'Updated quote guidance' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(mockProductUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ quoting_notes: 'Updated quote guidance' }),
    ));
    // RT-4b: the database refuses direct rate writes, so a details save never sends a rate key.
    for (const key of ['rate_per_acre', 'rate_unit', 'suggested_rate']) expect(mockProductUpdate.mock.calls[0][0]).not.toHaveProperty(key);
    expect(mockProductEq).toHaveBeenCalledWith('pricing_version', product.pricing_version);
  });

  it.each([['73.05', 7305], ['', null]])('saves an MSRP draft of %j through details and reloads it', async (value, cents) => {
    render(<ProductDetail />);
    const msrp = await screen.findByLabelText('MSRP per gal', undefined, PAGE_LOAD);
    expect(msrp).toHaveValue('12.34');
    productLoadResults.push({ data: { ...product, msrp_cents: cents }, error: null });
    fireEvent.change(msrp, { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(mockProductUpdate).toHaveBeenCalledWith({ msrp_cents: cents, updated_at: expect.any(String) }), PAGE_LOAD);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save Changes' })).toBeEnabled(), PAGE_LOAD);
    expect(screen.getByLabelText('MSRP per gal')).toHaveValue(value);
    expect(screen.queryByLabelText('Source')).not.toBeInTheDocument();
    expect(mockPreviewPricing).not.toHaveBeenCalled();
    expect(mockApplyPricing).not.toHaveBeenCalled();
  });

  it('omits an untouched MSRP from details saves and refreshes a concurrent MSRP change', async () => {
    render(<ProductDetail />);
    expect(await screen.findByLabelText('MSRP per gal', undefined, PAGE_LOAD)).toHaveValue('12.34');
    productLoadResults.push({ data: { ...product, msrp_cents: 9900 }, error: null });
    fireEvent.change(screen.getByLabelText('Quoting Notes'), { target: { value: 'Updated notes' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(mockProductUpdate).toHaveBeenCalledWith({ quoting_notes: 'Updated notes', updated_at: expect.any(String) }), PAGE_LOAD);
    await waitFor(() => expect(screen.getByLabelText('MSRP per gal')).toHaveValue('99.00'), PAGE_LOAD);
  });

  it('shows an inline error and refuses the ordinary save for an invalid MSRP', async () => {
    render(<ProductDetail />);
    const msrp = await screen.findByLabelText('MSRP per gal', undefined, PAGE_LOAD);
    fireEvent.change(msrp, { target: { value: '12.345' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    expect(screen.getByText(MSRP_INPUT_ERROR)).toBeInTheDocument();
    expect(msrp).toHaveAccessibleDescription(MSRP_INPUT_ERROR);
    expect(mockProductUpdate).not.toHaveBeenCalled();
    expect(mockPreviewPricing).not.toHaveBeenCalled();
  });

  it('gives a sales rep no MSRP input', async () => {
    detailRole = 'sales_rep';
    render(<ProductDetail />);
    await screen.findByLabelText('Quoting Notes', undefined, PAGE_LOAD);
    expect(screen.queryByLabelText(/MSRP per/)).not.toBeInTheDocument();
  });

  it('labels a migration baseline as unverified current provenance when legacy cost history is empty', async () => {
    mockGetCostBasisWorkspace.mockResolvedValueOnce({
      enabled: true,
      product: {
        id: product.id,
        product_name: product.product_name,
        sku: product.sku,
        pricing_version: product.pricing_version,
        current_cost_cents: 5_000n,
        tier1_margin_percent: '20',
        tier2_margin_percent: '15',
        tier3_margin_percent: '10',
      },
      current_basis: {
        id: 'basis-current',
        basis_type: 'migration_baseline',
        cost_cents: 5_000n,
        supplier_price_observation_id: null,
        purchase_order_item_id: null,
        selection_source: 'migration_baseline',
        reason: 'Current cost baseline',
        selected_at: '2026-08-04T12:00:00Z',
      },
      supplier_candidates: [],
      purchase_candidates: [],
    });

    render(<ProductDetail />);

    expect(await screen.findByText('No legacy cost changes recorded.')).toBeInTheDocument();
    expect(screen.getByText(/Current governed cost baseline:/)).toBeInTheDocument();
    const basisCopy = screen.getByText(/Current governed cost baseline:/);
    expect(within(basisCopy).getByText('$50.00')).toBeInTheDocument();
    expect(screen.getByText(/not independently verified against supplier evidence/i)).toBeInTheDocument();
    expect(screen.getByText(/not a backfilled historical price-change event/i)).toBeInTheDocument();
  });

  it('does not present missing history or basis details as facts after a governed-basis load failure', async () => {
    mockGetCostBasisWorkspace.mockRejectedValueOnce(new Error('workspace unavailable'));

    render(<ProductDetail />);

    expect(await screen.findByText(/Current governed cost-basis details could not be loaded/i)).toBeInTheDocument();
    expect(screen.queryByText(/no current governed cost-basis record is available/i)).not.toBeInTheDocument();
  });

  it('does not claim cost history is empty when the legacy-history load fails', async () => {
    costHistoryLoadResult = { data: null, error: new Error('history unavailable') };

    render(<ProductDetail />);

    expect(await screen.findByText(/Cost history could not be loaded/i)).toBeInTheDocument();
    expect(screen.queryByText('No legacy cost changes recorded.')).not.toBeInTheDocument();
  });

  it('renders loaded legacy history while governed cost-basis details are still loading', async () => {
    costHistoryLoadResult = {
      data: [{
        id: 'history-1',
        old_cost: 49,
        new_cost: 50,
        change_note: 'Legacy cost update',
        change_source: 'product_page',
        price_source: 'Vendor price list',
        changer: { full_name: 'Casey Green' },
        changed_at: '2026-08-04T12:00:00Z',
      }],
      error: null,
    };
    mockGetCostBasisWorkspace.mockReturnValueOnce(new Promise(() => {}));

    render(<ProductDetail />);

    expect(await screen.findByText('Legacy cost update')).toBeInTheDocument();
    expect(screen.getByText('Casey Green · Product page · Vendor price list')).toBeInTheDocument();
    expect(screen.queryByText('Loading cost history…')).not.toBeInTheDocument();
  });

  it.each([
    ['vendor-change-set', 'Vendor price list (recorded as manual override)'],
    ['newer-manual-change-set', 'manual override'],
  ])('shows the current basis source from its own change set (%s)', async (changeSetId, label) => {
    const workspace = await mockGetCostBasisWorkspace();
    mockGetCostBasisWorkspace.mockResolvedValue({
      ...workspace,
      current_basis: {
        id: 'current-basis', basis_type: 'manual_override', cost_cents: 5000n, reason: 'Updated cost',
        selection_source: 'product_page', selected_at: '2026-08-05T12:00:00Z',
      },
    });
    mockGetProductPriceHistory.mockResolvedValue({ product_id: product.id, points: [
      { stream: 'selected_cost_basis', source_id: 'current-basis', provenance: { pricing_change_set_id: changeSetId } },
    ] });
    costHistoryLoadResult = { error: null, data: [
      { id: 'vendor-history', change_set_id: 'vendor-change-set', old_cost: 49, new_cost: 50,
        price_source: 'Vendor price list', change_source: 'product_page', changed_at: '2026-08-04T12:00:00Z' },
    ] };

    render(<ProductDetail />);
    const basis = await screen.findByText('Current selected basis');
    expect(await within(basis.parentElement!).findByText(label)).toBeInTheDocument();
  });

  it('Cost History lists only real cost changes, the newest 20, with No cost for a blank side and business-day dates', async () => {
    // Newest first, as the server sorts: price-only rows (cost unchanged) sit among 30 real changes.
    const rows = Array.from({ length: 35 }, (_, i) => (i % 7 === 3
      ? { id: `same-${i}`, old_cost: 50, new_cost: 50, change_note: `Price only ${i}`, changed_at: '2026-08-04T12:00:00Z' }
      : { id: `real-${i}`, old_cost: i === 0 ? null : 49, new_cost: 50, change_note: `Real change ${i}`,
        // 03:00 UTC on Aug 5 is still Aug 4 in the business time zone.
        changed_at: '2026-08-05T03:00:00Z' }));
    costHistoryLoadResult = { data: rows, error: null };
    render(<ProductDetail />);
    const first = await screen.findByText('Real change 0');
    expect(screen.getAllByText(/^Real change \d+$/)).toHaveLength(20);
    expect(screen.queryByText(/^Price only/)).not.toBeInTheDocument();
    expect(screen.getByText('Real change 22')).toBeInTheDocument();
    expect(screen.queryByText('Real change 23')).not.toBeInTheDocument();
    const entry = first.parentElement!;
    expect(within(entry).getByText('No cost')).toBeInTheDocument();
    expect(within(entry).getByText('8/4/2026')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('$undefined');
  });

  it('rejects a direct detail save when the loaded pricing version is stale', async () => {
    productMutationResult = { data: [], error: null };
    render(<ProductDetail />);
    const quotingNotes = await screen.findByLabelText('Quoting Notes');

    fireEvent.change(quotingNotes, { target: { value: 'Stale overwrite attempt' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error',
      'Product details changed after this page loaded. Reload before saving.',
    ));
    expect(mockProductEq).toHaveBeenCalledWith('pricing_version', product.pricing_version);
  });

  // The catches on this page were converted to sanitizeError() in the 2026-09-02
  // sweep. The error they receive is a PLAIN OBJECT (postgrest-js only builds a
  // real PostgrestError under .throwOnError()), so this exercises the actual
  // shape rather than an Error the product never sees — and asserts BOTH halves
  // of the contract: a user-facing refusal survives intact, a raw Postgres
  // identifier does not.
  it('shows a plain-object server refusal verbatim but redacts raw identifiers', async () => {
    const refusal = 'This Product is locked by an open pricing review. No changes were saved.';
    productMutationResult = {
      data: [],
      error: { message: refusal, details: null, hint: null, code: 'P0001' },
    };
    expect(productMutationResult.error instanceof Error).toBe(false);

    render(<ProductDetail />);
    fireEvent.change(await screen.findByLabelText('Quoting Notes'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', refusal));
  });

  it('redacts an unquoted Postgres permission error from a plain-object save failure', async () => {
    productMutationResult = {
      data: [],
      // The UNQUOTED form Postgres actually emits — the form that used to pass
      // through sanitizeError unredacted.
      error: { message: 'permission denied for table products', details: null, hint: null, code: '42501' },
    };

    render(<ProductDetail />);
    fireEvent.change(await screen.findByLabelText('Quoting Notes'), { target: { value: 'y' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error',
      'You do not have permission to perform this action',
    ));
    const shown = mockToast.mock.calls.map((c) => String(c[1])).join(' | ');
    expect(shown).not.toContain('permission denied for table');
  });

  it('defaults supplier evidence selection to keeping sell prices with Product-detail provenance', async () => {
    render(<ProductDetail />);
    await screen.findByText('Select supplier evidence');

    expect(screen.getByLabelText('Pricing behavior')).toHaveValue('keep_sell_prices');
    fireEvent.change(screen.getByLabelText('Cost basis reason'), {
      target: { value: 'Current confirmed supplier quote' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Select supplier evidence' }));

    await waitFor(() => expect(mockPreviewPricing).toHaveBeenCalledWith(expect.objectContaining({
      source: 'product_page',
      rows: [expect.objectContaining({
        pricing_mode: 'price_driven',
        new_cost: '55.00',
        tier1_price: '62.5',
        tier2_price: '58.82',
        tier3_price: '55.56',
        basis_type: 'selected_supplier_price',
        supplier_price_observation_id: 'observation-1',
        basis_source: 'product_detail',
        basis_selection: true,
      })],
    })));
  });

  it('rejects a cost-basis preview when Product and workspace pricing versions differ', async () => {
    const currentWorkspace = await mockGetCostBasisWorkspace(product.id);
    mockGetCostBasisWorkspace.mockClear();
    mockGetCostBasisWorkspace.mockResolvedValue({
      ...currentWorkspace,
      product: {
        ...currentWorkspace.product,
        pricing_version: product.pricing_version + 1,
      },
    });

    render(<ProductDetail />);
    await screen.findByText('Select supplier evidence');
    fireEvent.change(screen.getByLabelText('Cost basis reason'), {
      target: { value: 'Current confirmed supplier quote' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Select supplier evidence' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error',
      'Product pricing changed while this cost-basis workspace loaded. Reload before selecting a cost basis.',
    ));
    expect(mockPreviewPricing).not.toHaveBeenCalled();
  });

  it('uses a fresh preview intent when a failed supplier selection switches to manual cost', async () => {
    mockPreviewPricing
      .mockRejectedValueOnce(new Error('temporary preview failure'))
      .mockResolvedValueOnce({
        change_set_id: 'manual-change', request_fingerprint: 'manual-fingerprint',
        source: 'product_page', status: 'previewed', expires_at: '2026-07-22T12:00:00Z',
        submitted_row_count: 1, ready_count: 1, unchanged_count: 0,
        conflict_count: 0, invalid_count: 0, apply_allowed: true, rows: [],
      });
    render(<ProductDetail />);
    await screen.findByText('Select supplier evidence');
    fireEvent.change(screen.getByLabelText('Cost basis reason'), {
      target: { value: 'Owner reviewed current evidence' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Select supplier evidence' }));
    await waitFor(() => expect(mockPreviewPricing).toHaveBeenCalledTimes(1));
    const failedKey = mockPreviewPricing.mock.calls[0][0].idempotencyKey;

    fireEvent.change(screen.getByLabelText('Manual replacement cost'), {
      target: { value: '54.00' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Preview manual basis' }));
    await waitFor(() => expect(mockPreviewPricing).toHaveBeenCalledTimes(2));
    expect(mockPreviewPricing.mock.calls[1][0].idempotencyKey).not.toBe(failedKey);
    expect(mockPreviewPricing.mock.calls[1][0].rows[0]).toMatchObject({
      basis_type: 'manual_override',
      basis_source: 'product_detail',
      new_cost: '54.00',
    });
  });

  it('discards a stale cost-basis workspace after Product route navigation', async () => {
    let resolveFirst!: (value: unknown) => void;
    let resolveSecond!: (value: unknown) => void;
    const first = new Promise((resolve) => { resolveFirst = resolve; });
    const second = new Promise((resolve) => { resolveSecond = resolve; });
    mockGetCostBasisWorkspace.mockImplementation((productId: string) => (
      productId === product.id ? first : second
    ));
    const { rerender } = render(<ProductDetail />);
    await waitFor(() => expect(mockGetCostBasisWorkspace).toHaveBeenCalledWith(product.id));
    await screen.findByText('Grower Description');

    const secondProductId = '22222222-2222-4222-8222-222222222222';
    productLoadResults.push({ data: { ...product, id: secondProductId, product_name: 'Second Product' }, error: null });
    routeProductId = secondProductId;
    rerender(<ProductDetail />);
    await waitFor(() => expect(mockGetCostBasisWorkspace).toHaveBeenCalledWith(secondProductId));

    resolveSecond({
      enabled: true,
      product: {
        id: secondProductId, product_name: 'Second Product', sku: null, pricing_version: 1,
        current_cost_cents: 6_000n, tier1_margin_percent: '20',
        tier2_margin_percent: '15', tier3_margin_percent: '10',
      },
      current_basis: {
        id: 'basis-2', basis_type: 'manual_override', cost_cents: 6_000n,
        supplier_price_observation_id: null, purchase_order_item_id: null,
        selection_source: 'product_detail', reason: 'Current Product basis',
        selected_at: '2026-07-22T12:00:00Z',
      },
      supplier_candidates: [], purchase_candidates: [],
    });
    expect(await screen.findByText('Current Product basis')).toBeInTheDocument();

    resolveFirst({
      enabled: true,
      product: {
        id: product.id, product_name: product.product_name, sku: product.sku, pricing_version: 7,
        current_cost_cents: 5_000n, tier1_margin_percent: '20',
        tier2_margin_percent: '15', tier3_margin_percent: '10',
      },
      current_basis: {
        id: 'basis-1', basis_type: 'manual_override', cost_cents: 5_000n,
        supplier_price_observation_id: null, purchase_order_item_id: null,
        selection_source: 'product_detail', reason: 'Stale Product basis',
        selected_at: '2026-07-22T11:00:00Z',
      },
      supplier_candidates: [], purchase_candidates: [],
    });
    await waitFor(() => expect(screen.queryByText('Stale Product basis')).not.toBeInTheDocument());
    expect(screen.getByText('Current Product basis')).toBeInTheDocument();
  });

  it('clears an open Product preview when the route changes', async () => {
    const { rerender } = render(<ProductDetail />);
    await screen.findByText('Select supplier evidence');
    fireEvent.change(screen.getByLabelText('Cost basis reason'), {
      target: { value: 'Current confirmed supplier quote' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Select supplier evidence' }));
    expect(await screen.findByText('Ready for approval')).toBeInTheDocument();

    routeProductId = '22222222-2222-4222-8222-222222222222';
    rerender(<ProductDetail />);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('discards an in-flight Product preview when the route changes', async () => {
    let resolvePreview!: (value: unknown) => void;
    mockPreviewPricing.mockImplementationOnce(() => new Promise((resolve) => { resolvePreview = resolve; }));
    const { rerender } = render(<ProductDetail />);
    await screen.findByText('Select supplier evidence');
    fireEvent.change(screen.getByLabelText('Cost basis reason'), {
      target: { value: 'Current confirmed supplier quote' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Select supplier evidence' }));
    await waitFor(() => expect(mockPreviewPricing).toHaveBeenCalledTimes(1));

    routeProductId = '22222222-2222-4222-8222-222222222222';
    rerender(<ProductDetail />);
    act(() => {
      resolvePreview({
        change_set_id: 'stale-change', request_fingerprint: 'stale-fingerprint',
        source: 'product_page', status: 'previewed', expires_at: '2026-07-22T12:00:00Z',
        submitted_row_count: 1, ready_count: 1, unchanged_count: 0,
        conflict_count: 0, invalid_count: 0, apply_allowed: true,
        rows: [{
          sequence: 1, product_id: product.id, submitted_row: {}, row_status: 'ready',
          error_code: null, effect: {},
        }],
      });
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('reports a basis-only apply as a selected cost basis, not zero Products priced', async () => {
    mockApplyPricing.mockResolvedValueOnce({
      change_set_id: 'basis-change',
      status: 'applied',
      applied_count: 0,
      rows: [],
      cost_basis_rows: [{ product_id: product.id }],
    });
    render(<ProductDetail />);
    await screen.findByText('Select supplier evidence');
    fireEvent.change(screen.getByLabelText('Cost basis reason'), {
      target: { value: 'Current confirmed supplier quote' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Select supplier evidence' }));
    await screen.findByText('Ready for approval');
    fireEvent.click(screen.getByRole('button', { name: 'Apply approved changes' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'success',
      'Selected cost basis for 1 Product.',
    ));
    expect(mockToast).not.toHaveBeenCalledWith('success', 'Applied pricing to 0 Product.');
  });

  it('reports both basis selection and sell-price application when both occur', async () => {
    mockApplyPricing.mockResolvedValueOnce({
      change_set_id: 'basis-reprice-change',
      status: 'applied',
      applied_count: 1,
      rows: [],
      cost_basis_rows: [{ product_id: product.id }],
    });
    render(<ProductDetail />);
    await screen.findByText('Select supplier evidence');
    fireEvent.change(screen.getByLabelText('Pricing behavior'), {
      target: { value: 'keep_margins_and_reprice' },
    });
    fireEvent.change(screen.getByLabelText('Cost basis reason'), {
      target: { value: 'Reprice from confirmed supplier quote' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Select supplier evidence' }));
    await screen.findByText('Ready for approval');
    fireEvent.click(screen.getByRole('button', { name: 'Apply approved changes' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'success',
      'Selected cost basis and applied pricing to 1 Product.',
    ));
  });

  it('opens saved prices in price-driven mode and reviews them unchanged', async () => {
    render(<ProductDetail />);
    await screen.findByText('Grower Description');

    expect(screen.getByLabelText('Pricing mode')).toHaveValue('price_driven');
    for (const tier of [1, 2, 3]) {
      expect(screen.getByLabelText(`Tier ${tier} price`)).toBeEnabled();
    }
    expect(screen.getAllByText('Net margin %')).toHaveLength(3);
    expect(screen.getAllByText('Markup %:')).toHaveLength(3);
    expect(screen.getByText('Net margin')).toBeInTheDocument();
    expect(screen.getByText('Markup %')).toBeInTheDocument();
    expect(screen.getByText(/Profit as a % of price/)).toBeInTheDocument();
    expect(screen.getByText(/Profit as a % of cost/)).toBeInTheDocument();
    expect(screen.getByText(/A product with all three prices saved opens price-driven/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Update cost' }));
    fireEvent.change(screen.getByLabelText('New Cost'), { target: { value: '55.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review Cost Change' }));
    await giveSourceAndReason('Supplier quote', 'Cost change');
    await waitFor(() => expect(mockPreviewPricing).toHaveBeenCalledWith(expect.objectContaining({
      rows: [expect.objectContaining({
        pricing_mode: 'price_driven',
        tier1_price: '62.5',
        tier2_price: '58.82',
        tier3_price: '55.56',
      })],
    })));
  });

  it('explains the disabled cost-basis controls without internal release wording', async () => {
    mockGetCostBasisWorkspace.mockResolvedValue({
      enabled: false,
      product: { id: product.id, pricing_version: product.pricing_version },
      current_basis: null,
      supplier_candidates: [],
      purchase_candidates: [],
    });
    render(<ProductDetail />);
    expect(await screen.findByText('Choosing a cost basis is turned off for now. You can review evidence below, but selection controls remain disabled.')).toBeInTheDocument();
    expect(screen.queryByText(/Phase 2 release gate/)).not.toBeInTheDocument();
  });

  it.each(['25', '22.5'])('keeps typed %s margins in all three tiers through preview', async (margin) => {
    render(<ProductDetail />);
    await screen.findByText('Grower Description');
    fireEvent.change(screen.getByLabelText('Pricing mode'), { target: { value: 'margin_driven' } });
    for (const tier of [1, 2, 3]) {
      const input = screen.getByLabelText(`Tier ${tier} net margin percent`);
      fireEvent.change(input, { target: { value: '2' } });
      expect(input).toHaveValue(2);
      fireEvent.change(input, { target: { value: '25' } });
      expect(input).toHaveValue(25);
      if (margin === '22.5') {
        fireEvent.change(input, { target: { value: '22' } });
        fireEvent.change(input, { target: { value: '22.5' } });
        expect(input).toHaveValue(22.5);
      }
    }
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await giveSourceAndReason('Supplier quote', 'Margin change');
    await waitFor(() => expect(mockPreviewPricing).toHaveBeenCalledWith(expect.objectContaining({
      rows: [expect.objectContaining({
        pricing_mode: 'margin_driven',
        tier1_margin_percent: margin,
        tier2_margin_percent: margin,
        tier3_margin_percent: margin,
      })],
    })));
  });

  it('sends untouched stored margins exactly after switching to margin-driven', async () => {
    productLoadResults.push({ data: { ...product, tier1_margin: 0.2255, tier3_margin: 0.2255 }, error: null });
    render(<ProductDetail />);
    await screen.findByText('Grower Description');
    fireEvent.change(screen.getByLabelText('Pricing mode'), { target: { value: 'margin_driven' } });
    expect(screen.getByLabelText('Tier 1 net margin percent')).toHaveValue(22.6);
    fireEvent.change(screen.getByLabelText('Tier 2 net margin percent'), { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await giveSourceAndReason('Supplier quote', 'Tier 2 margin change');
    await waitFor(() => expect(mockPreviewPricing).toHaveBeenCalledWith(expect.objectContaining({
      rows: [expect.objectContaining({
        tier1_margin_percent: '22.55',
        tier2_margin_percent: '25',
        tier3_margin_percent: '22.55',
      })],
    })));
  });

  it('drops unsaved inputs from the other family when either pricing mode select changes', async () => {
    render(<ProductDetail />);
    await screen.findByText('Grower Description');
    fireEvent.change(screen.getByLabelText('Pricing mode'), { target: { value: 'margin_driven' } });
    fireEvent.change(screen.getByLabelText('Tier 1 net margin percent'), { target: { value: '37' } });
    expect(screen.getByLabelText('Current Cost').tagName).toBe('OUTPUT');
    expect(screen.getByLabelText('Current Cost')).toHaveAttribute('aria-live', 'off');
    fireEvent.change(screen.getByLabelText('Pricing mode'), { target: { value: 'price_driven' } });
    expect(screen.getByLabelText('Tier 1 net margin percent')).toHaveValue(20);
    expect(screen.getByLabelText('Tier 1 net margin percent')).toBeDisabled();
    expect(screen.getByLabelText('Current Cost')).toHaveTextContent('$50.00');

    fireEvent.change(screen.getByLabelText('Tier 1 price'), { target: { value: '75' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update cost' }));
    fireEvent.change(screen.getAllByLabelText('Pricing mode')[1], { target: { value: 'margin_driven' } });
    expect(screen.getByLabelText('Tier 1 price')).toHaveValue(62.5);
    expect(screen.getByLabelText('Tier 1 price')).toBeDisabled();
    expect(screen.getByLabelText('Current Cost')).toHaveTextContent('$50.00');
  });

  it.each(['.5', '100'])('refuses invalid margin draft %s before asking for a reason', async (margin) => {
    render(<ProductDetail />);
    await screen.findByText('Grower Description');
    fireEvent.change(screen.getByLabelText('Pricing mode'), { target: { value: 'margin_driven' } });
    fireEvent.change(screen.getByLabelText('Tier 1 net margin percent'), { target: { value: margin } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(mockToast).toHaveBeenCalledWith('error', 'Enter each net margin as a plain number below 100.');
    expect(screen.queryByLabelText('Source')).not.toBeInTheDocument();
    expect(mockPreviewPricing).not.toHaveBeenCalled();
  });

  it('previews and applies a quick cost change without a direct products update', async () => {
    render(<ProductDetail />);
    await screen.findByText('Grower Description');

    fireEvent.change(screen.getByLabelText('Pricing mode'), { target: { value: 'margin_driven' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update cost' }));
    fireEvent.change(screen.getByLabelText('New Cost'), { target: { value: '55.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review Cost Change' }));
    expect(screen.queryByLabelText('Change Note (optional)')).not.toBeInTheDocument();
    expect(await screen.findByLabelText('Reason for the change')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Preview changes' })).toBeDisabled();
    await giveSourceAndReason('Helena list Oct 2026', 'Mid-month supplier increase');

    await waitFor(() => expect(mockPreviewPricing).toHaveBeenCalledWith(expect.objectContaining({
      source: 'product_page',
      performedBy: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      idempotencyKey: expect.any(String),
      rows: [{
        product_id: product.id,
        product_name: product.product_name,
        sku: product.sku,
        row_version: 7,
        pricing_mode: 'margin_driven',
        new_cost: '55.00',
        tier1_margin_percent: '20',
        tier2_margin_percent: '15',
        tier3_margin_percent: '10',
        change_reason: 'Mid-month supplier increase',
        price_source: 'Helena list Oct 2026',
      }],
    })));
    expect(await screen.findByText('Ready for approval')).toBeTruthy();
    expect(screen.getByText('$68.75')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Apply approved changes' }));
    await waitFor(() => expect(mockApprovePricing).toHaveBeenCalledWith(expect.objectContaining({
      changeSetId: '22222222-2222-4222-8222-222222222222',
      requestFingerprint: 'preview-fingerprint',
      acknowledgements: [],
      sourceFile: null,
    })));
    await waitFor(() => expect(mockApplyPricing).toHaveBeenCalledWith(expect.objectContaining({
      changeSetId: '22222222-2222-4222-8222-222222222222',
      requestFingerprint: 'preview-fingerprint',
      performedBy: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      idempotencyKey: expect.any(String),
    })));

    expect(mockProductUpdate).not.toHaveBeenCalled();
  });

  it('blocks a margin-driven zero cost before the preview RPC', async () => {
    render(<ProductDetail />);
    await screen.findByText('Grower Description');

    fireEvent.change(screen.getByLabelText('Pricing mode'), { target: { value: 'margin_driven' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update cost' }));
    fireEvent.change(screen.getByLabelText('New Cost'), { target: { value: '0.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review Cost Change' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error',
      'Margin-driven pricing requires a cost greater than $0. No prices were changed.',
    ));
    expect(mockPreviewPricing).not.toHaveBeenCalled();
    expect(mockProductUpdate).not.toHaveBeenCalled();
  });

  it('locks editing until the authoritative post-apply Product reload succeeds', async () => {
    render(<ProductDetail />);
    await screen.findByText('Grower Description');

    fireEvent.change(screen.getByLabelText('Pricing mode'), { target: { value: 'margin_driven' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update cost' }));
    fireEvent.change(screen.getByLabelText('New Cost'), { target: { value: '55.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review Cost Change' }));
    await giveSourceAndReason('Helena list', 'Cost up');
    await screen.findByText('Ready for approval');

    // Keep the quick-cost modal mounted while apply finishes so its own lock is
    // verified in addition to the main Product fieldset.
    fireEvent.click(screen.getByRole('button', { name: 'Update cost' }));
    productLoadResults.push({ data: null, error: new Error('reload failed') });
    fireEvent.click(screen.getByRole('button', { name: 'Apply approved changes' }));

    expect(await screen.findByText(/Editing is locked until the latest values load/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Current Cost')).toHaveTextContent('$50.00');
    expect(screen.getByLabelText('New Cost')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Reload Product' }));
    await waitFor(() => {
      expect(screen.queryByText(/Editing is locked until the latest values load/i)).not.toBeInTheDocument();
    });
    expect(screen.getByLabelText('Current Cost')).toHaveTextContent('$50.00');
  });

  it('keeps rate fields read-only: open rates point at the Setup Workbook, locked rates offer Correct rates', async () => {
    const { unmount } = render(<ProductDetail />);
    expect(await screen.findByTestId('product-rates-open')).toHaveTextContent("Setup Workbook's Rates tab");
    expect(screen.getByLabelText('Rate Per Acre')).toBeDisabled();
    expect(screen.getByLabelText('Suggested Rate')).toBeDisabled();
    expect(screen.queryByTestId('product-rates-locked')).toBeNull();
    unmount();

    mockLoadRateLock.mockResolvedValue({ ...ratesOpen, is_locked: true, changed_by_name: 'Other Admin', reason: 'season' });
    render(<ProductDetail />);
    const banner = await screen.findByTestId('product-rates-locked');
    expect(banner).toHaveTextContent('Rates are locked.');
    // The button waits for the page to learn the product has no parent.
    expect(await within(banner).findByRole('button', { name: 'Correct rates' })).toBeInTheDocument();
    expect(screen.getByLabelText('Rate Per Acre')).toBeDisabled();
    expect(screen.queryByTestId('product-rates-open')).toBeNull();

    // A correction bumps pricing_version, so the cost-basis workspace reloads with the product.
    await waitFor(() => expect(mockGetCostBasisWorkspace).toHaveBeenCalled());
    const workspaceLoads = mockGetCostBasisWorkspace.mock.calls.length;
    fireEvent.click(within(banner).getByRole('button', { name: 'Correct rates' }));
    fireEvent.click(screen.getByRole('button', { name: 'Finish correction' }));
    await waitFor(() => expect(mockGetCostBasisWorkspace.mock.calls.length).toBeGreaterThan(workspaceLoads));

    // If that reload fails, editing stays locked and Reload Product stays offered.
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Finish correction' })).toBeNull());
    fireEvent.click(within(banner).getByRole('button', { name: 'Correct rates' }));
    productLoadResults.push({ data: null, error: new Error('reload failed') });
    fireEvent.click(screen.getByRole('button', { name: 'Finish correction' }));
    expect(await screen.findByText(/Editing is locked until the latest values load/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reload Product' })).toBeInTheDocument();
  });

  it('#2308: the rate-correction window closes once the Product reloads, even while Cost Basis hangs', async () => {
    mockLoadRateLock.mockResolvedValue({ ...ratesOpen, is_locked: true, changed_by_name: 'Other Admin', reason: 'season' });
    render(<ProductDetail />);
    const banner = await screen.findByTestId('product-rates-locked');
    fireEvent.click(await within(banner).findByRole('button', { name: 'Correct rates' }));
    mockGetCostBasisWorkspace.mockReturnValueOnce(new Promise(() => {}));
    fireEvent.click(screen.getByRole('button', { name: 'Finish correction' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Finish correction' })).toBeNull());
    expect(screen.queryByText(/Editing is locked until the latest values load/i)).toBeNull();
  });

  it('#2308: an older Product read that is superseded does not release Reload Product while the newer read is out', async () => {
    mockLoadRateLock.mockResolvedValue({ ...ratesOpen, is_locked: true, changed_by_name: 'Other Admin', reason: 'season' });
    render(<ProductDetail />);
    const banner = await screen.findByTestId('product-rates-locked');
    // A failed reload after a correction leaves editing locked, with Reload Product offered.
    fireEvent.click(await within(banner).findByRole('button', { name: 'Correct rates' }));
    productLoadResults.push({ data: null, error: new Error('reload failed') });
    fireEvent.click(screen.getByRole('button', { name: 'Finish correction' }));
    expect(await screen.findByRole('button', { name: 'Reload Product' })).toBeEnabled();
    // Two Finish clicks while the first Product read is still out: the second read supersedes the first.
    fireEvent.click(within(banner).getByRole('button', { name: 'Correct rates' }));
    let settleSecond: (value: unknown) => void = () => {};
    productLoadResults.push(new Promise(() => {}) as never);
    productLoadResults.push(new Promise((resolve) => { settleSecond = resolve; }) as never);
    fireEvent.click(screen.getByRole('button', { name: 'Finish correction' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reload Product' })).toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: 'Finish correction' }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByRole('button', { name: 'Reload Product' })).toBeDisabled();
    settleSecond({ data: null, error: new Error('reload failed') });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reload Product' })).toBeEnabled());
  });

  it('#2308: leaving the Product during Reload Product shows no failure toast', async () => {
    const { unmount } = render(<ProductDetail />);
    const quotingNotes = await screen.findByLabelText('Quoting Notes');
    fireEvent.change(quotingNotes, { target: { value: 'New guidance' } });
    productLoadResults.push({ data: null, error: { message: 'products unavailable' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await screen.findByText(/could not be refreshed, so what is shown may be out of date/i);
    mockToast.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Reload Product' }));
    unmount();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mockToast).not.toHaveBeenCalledWith('error', expect.stringContaining('could not be reloaded'));
  });

  it('#2308: a side read that settles after leaving the Product reports nothing', async () => {
    const { unmount } = render(<ProductDetail />);
    const quotingNotes = await screen.findByLabelText('Quoting Notes');
    fireEvent.change(quotingNotes, { target: { value: 'New guidance' } });
    productLoadResults.push({ data: null, error: { message: 'products unavailable' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await screen.findByText(/could not be refreshed, so what is shown may be out of date/i);
    let settleBasis: (value: unknown) => void = () => {};
    mockGetCostBasisWorkspace.mockReturnValueOnce(new Promise((resolve) => { settleBasis = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Reload Product' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reload Product' })).toBeNull());
    mockToast.mockClear();
    unmount();
    settleBasis(await mockGetCostBasisWorkspace.getMockImplementation()?.());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mockToast.mock.calls.filter(([, message]) => String(message).startsWith('Product reloaded'))).toEqual([]);
  });

  it('opens the folded section that holds a refused field', async () => {
    render(<ProductDetail />);
    await screen.findByText('Grower Description');
    const toggle = screen.getByRole('button', { name: 'Product Information' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    fireEvent.change(screen.getByLabelText(/Product Name/), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'true'));
    expect(mockPreviewPricing).not.toHaveBeenCalled();
  });

  it('preserves exact cents from the Product pricing form through preview', async () => {
    render(<ProductDetail />);
    await screen.findByText('Grower Description');

    fireEvent.change(screen.getByLabelText('Pricing mode'), { target: { value: 'price_driven' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update cost' }));
    fireEvent.change(screen.getByLabelText('New Cost'), {
      target: { value: '90071992547409.93' },
    });
    fireEvent.change(screen.getByLabelText('Tier 1 price'), {
      target: { value: '90071992547410.01' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Review Cost Change' }));
    await giveSourceAndReason('Supplier quote 4471', 'New list price');

    await waitFor(() => expect(mockPreviewPricing).toHaveBeenCalledWith(expect.objectContaining({
      rows: [expect.objectContaining({
        pricing_mode: 'price_driven',
        new_cost: '90071992547409.93',
        tier1_price: '90071992547410.01',
      })],
    })));
    expect(mockProductUpdate).not.toHaveBeenCalled();
  });

  it('lets a legacy invalid detail row reach the pricing review', async () => {
    productLoadResults.push({
      data: { ...product, product_name: '  Legacy  ', sku: '' }, error: null,
    });
    render(<ProductDetail />);
    await screen.findByText('Grower Description');
    fireEvent.change(screen.getByLabelText('Pricing mode'), { target: { value: 'price_driven' } });
    fireEvent.change(screen.getByLabelText('Tier 1 price'), { target: { value: '75' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await giveSourceAndReason('Supplier list', 'Price update');
    await waitFor(() => expect(mockPreviewPricing).toHaveBeenCalled());
    expect(mockProductUpdate).not.toHaveBeenCalled();
  });

  it('saves notes without sending unchanged invalid legacy identity fields', async () => {
    productLoadResults.push({ data: { ...product, product_name: '  Legacy  ', sku: '' }, error: null });
    render(<ProductDetail />);
    const notes = await screen.findByLabelText('Quoting Notes');
    fireEvent.change(notes, { target: { value: 'New note' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(mockProductUpdate).toHaveBeenCalledOnce());
    expect(mockProductUpdate.mock.calls[0][0]).toMatchObject({ quoting_notes: 'New note' });
    expect(mockProductUpdate.mock.calls[0][0]).not.toHaveProperty('product_name');
    expect(mockProductUpdate.mock.calls[0][0]).not.toHaveProperty('sku');
  });

  it('keeps unrelated unsaved Product details intact by blocking quick pricing review', async () => {
    render(<ProductDetail />);
    await screen.findByText('Grower Description');

    fireEvent.change(screen.getByLabelText('Grower Description'), {
      target: { value: 'Unsaved grower-facing description' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Update cost' }));
    fireEvent.change(screen.getByLabelText('New Cost'), { target: { value: '55.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review Cost Change' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error',
      'Save or discard the unsaved Product details before reviewing a pricing change.',
    ));
    expect(mockPreviewPricing).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Grower Description')).toHaveValue('Unsaved grower-facing description');
  });

  it('lets pricing review open after ticking and unticking a timing', async () => {
    render(<ProductDetail />);
    const timing = await screen.findByRole('checkbox', { name: 'Pre-Emerge Corn' });
    fireEvent.click(timing);
    fireEvent.click(timing);
    fireEvent.click(screen.getByRole('button', { name: 'Update cost' }));
    fireEvent.change(screen.getByLabelText('New Cost'), { target: { value: '55.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review Cost Change' }));
    expect(await screen.findByLabelText('Source')).toBeInTheDocument();
    expect(mockToast).not.toHaveBeenCalledWith('error', 'Save or discard the unsaved Product details before reviewing a pricing change.');
  });

  // PM Wave 2 piece 6: the product, cost history and cost-basis reads load through useLoad.
  it('a failed first product read offers Try again instead of an empty form, and Try again recovers', async () => {
    productLoadResults.push({ data: null, error: { message: 'products unavailable' } });
    render(<ProductDetail />);
    expect(await screen.findByText('Could not load this product.')).toBeInTheDocument();
    expect(screen.queryByText('Product not found')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save Changes' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByLabelText('Quoting Notes')).toHaveValue('Default quote guidance');
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeEnabled();
  });

  it('says Product not found only when the read succeeds with no product', async () => {
    productLoadResults.push({ data: null, error: null });
    render(<ProductDetail />);
    expect(await screen.findByText('Product not found')).toBeInTheDocument();
    expect(screen.queryByText('Could not load this product.')).not.toBeInTheDocument();
  });

  it('a failed refresh after a save locks editing until the product reloads', async () => {
    render(<ProductDetail />);
    const quotingNotes = await screen.findByLabelText('Quoting Notes');
    fireEvent.change(quotingNotes, { target: { value: 'New guidance' } });
    productLoadResults.push({ data: null, error: { message: 'products unavailable' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(await screen.findByText(/could not be refreshed, so what is shown may be out of date/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
    expect(screen.getByLabelText('Quoting Notes')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Reload Product' }));
    await waitFor(() => expect(screen.queryByText(/could not be refreshed/i)).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeEnabled();
    expect(screen.getByLabelText('Quoting Notes')).toBeEnabled();
  });

  it('#2200: Reload Product answers as soon as the Product read settles, even while a side read hangs', async () => {
    render(<ProductDetail />);
    const quotingNotes = await screen.findByLabelText('Quoting Notes');
    fireEvent.change(quotingNotes, { target: { value: 'New guidance' } });
    productLoadResults.push({ data: null, error: { message: 'products unavailable' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await screen.findByText(/could not be refreshed, so what is shown may be out of date/i);
    productLoadResults.push({ data: null, error: { message: 'products unavailable' } });
    mockGetCostBasisWorkspace.mockReturnValueOnce(new Promise(() => {}));
    fireEvent.click(screen.getByRole('button', { name: 'Reload Product' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error', 'This Product could not be reloaded. Try again before making another change.'));
    expect(screen.getByRole('button', { name: 'Reload Product' })).toBeEnabled();
  });

  it('#2200: two Reload Product clicks report once, even when the first one\'s side read settles last', async () => {
    render(<ProductDetail />);
    const quotingNotes = await screen.findByLabelText('Quoting Notes');
    fireEvent.change(quotingNotes, { target: { value: 'New guidance' } });
    productLoadResults.push({ data: null, error: { message: 'products unavailable' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await screen.findByText(/could not be refreshed, so what is shown may be out of date/i);
    let settleFirstBasis: (value: unknown) => void = () => {};
    mockGetCostBasisWorkspace.mockReturnValueOnce(new Promise((resolve) => { settleFirstBasis = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Reload Product' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reload Product' })).not.toBeInTheDocument());
    // While the first reload's Cost Basis read is still out, a second failed refresh offers Reload Product again.
    fireEvent.change(screen.getByLabelText('Quoting Notes'), { target: { value: 'Newer guidance' } });
    productLoadResults.push({ data: null, error: { message: 'products unavailable' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Reload Product' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', 'Product reloaded.'));
    settleFirstBasis(await mockGetCostBasisWorkspace.getMockImplementation()?.());
    await new Promise((resolve) => setTimeout(resolve, 50));
    const reloadToasts = mockToast.mock.calls.filter(([, message]) => String(message).startsWith('Product reloaded'));
    expect(reloadToasts).toEqual([['success', 'Product reloaded.']]);
  });

  it('#2200: an out-of-date cost-basis read is not shown as the current basis in Cost History', async () => {
    mockGetCostBasisWorkspace.mockResolvedValueOnce({
      enabled: true,
      product: {
        id: product.id, product_name: product.product_name, sku: product.sku, pricing_version: product.pricing_version,
        current_cost_cents: 5_000n, tier1_margin_percent: '20', tier2_margin_percent: '15', tier3_margin_percent: '10',
      },
      current_basis: {
        id: 'basis-current', basis_type: 'migration_baseline', cost_cents: 5_000n, supplier_price_observation_id: null,
        purchase_order_item_id: null, selection_source: 'migration_baseline', reason: 'Current cost baseline',
        selected_at: '2026-08-04T12:00:00Z',
      },
      supplier_candidates: [],
      purchase_candidates: [],
    });
    render(<ProductDetail />);
    expect(await screen.findByText(/Current governed cost baseline:/)).toBeInTheDocument();
    const quotingNotes = screen.getByLabelText('Quoting Notes');
    fireEvent.change(quotingNotes, { target: { value: 'New guidance' } });
    productLoadResults.push({ data: null, error: { message: 'products unavailable' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await screen.findByText(/could not be refreshed, so what is shown may be out of date/i);
    mockGetCostBasisWorkspace.mockRejectedValueOnce(new Error('workspace unavailable'));
    fireEvent.click(screen.getByRole('button', { name: 'Reload Product' }));
    expect(await screen.findByText(/could not be refreshed, so the current basis is not shown/i)).toBeInTheDocument();
    expect(screen.queryByText(/Current governed cost baseline:/)).not.toBeInTheDocument();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'warning', 'Product reloaded, but Cost Basis did not load. Use Try again on that card.'));
  });

  it('#2308: Cost History does not call the cached basis current while Cost Basis is still refreshing', async () => {
    mockGetCostBasisWorkspace.mockResolvedValueOnce({
      enabled: true,
      product: {
        id: product.id, product_name: product.product_name, sku: product.sku, pricing_version: product.pricing_version,
        current_cost_cents: 5_000n, tier1_margin_percent: '20', tier2_margin_percent: '15', tier3_margin_percent: '10',
      },
      current_basis: {
        id: 'basis-current', basis_type: 'migration_baseline', cost_cents: 5_000n, supplier_price_observation_id: null,
        purchase_order_item_id: null, selection_source: 'migration_baseline', reason: 'Current cost baseline',
        selected_at: '2026-08-04T12:00:00Z',
      },
      supplier_candidates: [],
      purchase_candidates: [],
    });
    render(<ProductDetail />);
    expect(await screen.findByText(/Current governed cost baseline:/)).toBeInTheDocument();
    const quotingNotes = screen.getByLabelText('Quoting Notes');
    fireEvent.change(quotingNotes, { target: { value: 'New guidance' } });
    productLoadResults.push({ data: null, error: { message: 'products unavailable' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await screen.findByText(/could not be refreshed, so what is shown may be out of date/i);
    mockGetCostBasisWorkspace.mockReturnValueOnce(new Promise(() => {}));
    fireEvent.click(screen.getByRole('button', { name: 'Reload Product' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reload Product' })).toBeNull());
    expect(await screen.findByText(/details are refreshing, so the current basis is not shown yet/i)).toBeInTheDocument();
    expect(screen.queryByText(/Current governed cost baseline:/)).not.toBeInTheDocument();
  });

  it('#2308: a card that fails and recovers before the Product reloads is not reported', async () => {
    render(<ProductDetail />);
    const quotingNotes = await screen.findByLabelText('Quoting Notes');
    fireEvent.change(quotingNotes, { target: { value: 'New guidance' } });
    productLoadResults.push({ data: null, error: { message: 'products unavailable' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await screen.findByText(/could not be refreshed, so what is shown may be out of date/i);
    let settleProduct: (value: unknown) => void = () => {};
    productLoadResults.push(new Promise((resolve) => { settleProduct = resolve; }) as never);
    costHistoryLoadResult = { data: null, error: { message: 'history unavailable' } };
    mockToast.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Reload Product' }));
    const stale = await screen.findByText('Could not refresh the cost history. It may be out of date.');
    costHistoryLoadResult = { data: [], error: null };
    fireEvent.click(within(stale.parentElement!).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText('Could not refresh the cost history. It may be out of date.')).toBeNull());
    settleProduct({ data: product, error: null });
    await waitFor(() => expect(screen.queryByText(/could not be refreshed, so what is shown may be out of date/i)).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mockToast.mock.calls.filter(([, message]) => String(message).includes('did not load'))).toEqual([]);
  });

  it('#2308: a failed card is reported when it fails, not after another card recovers', async () => {
    render(<ProductDetail />);
    const quotingNotes = await screen.findByLabelText('Quoting Notes');
    fireEvent.change(quotingNotes, { target: { value: 'New guidance' } });
    productLoadResults.push({ data: null, error: { message: 'products unavailable' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await screen.findByText(/could not be refreshed, so what is shown may be out of date/i);
    let settleBasis: (value: unknown) => void = () => {};
    mockGetCostBasisWorkspace.mockReturnValueOnce(new Promise((resolve) => { settleBasis = resolve; }));
    costHistoryLoadResult = { data: null, error: { message: 'history unavailable' } };
    mockToast.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Reload Product' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'warning', 'Product reloaded, but Cost History did not load. Use Try again on that card.'));
    settleBasis(await mockGetCostBasisWorkspace.getMockImplementation()?.());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mockToast.mock.calls.filter(([, message]) => String(message).startsWith('Product reloaded'))).toEqual([
      ['warning', 'Product reloaded, but Cost History did not load. Use Try again on that card.'],
    ]);
  });

  it('a failed cost history read offers Try again, which recovers', async () => {
    costHistoryLoadResult = { data: null, error: { message: 'history unavailable' } };
    render(<ProductDetail />);
    const failure = await screen.findByText('Cost history could not be loaded.');
    costHistoryLoadResult = {
      data: [{ id: 'history-1', old_cost: 49, new_cost: 50, change_note: 'Legacy cost update', changed_at: '2026-08-04T12:00:00Z' }],
      error: null,
    };
    fireEvent.click(within(failure.parentElement!).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Legacy cost update')).toBeInTheDocument();
    expect(screen.queryByText('Cost history could not be loaded.')).not.toBeInTheDocument();
  });

  it('a failed cost-basis read says so, not that options are unavailable, and Try again recovers', async () => {
    mockGetCostBasisWorkspace.mockRejectedValueOnce(new Error('workspace unavailable'));
    render(<ProductDetail />);
    const failure = await screen.findByText('Could not load the governed cost-basis options.');
    expect(screen.queryByText(/options are unavailable for this Product/)).not.toBeInTheDocument();
    fireEvent.click(within(failure.parentElement!).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Select supplier evidence' })).toBeInTheDocument();
    expect(screen.queryByText('Could not load the governed cost-basis options.')).not.toBeInTheDocument();
  });

  it('after a pricing apply the history cards refresh at once and cost-basis selection waits for the new options', async () => {
    render(<ProductDetail />);
    await screen.findByRole('button', { name: 'Select supplier evidence' });
    expect(mockGetProductPriceHistory).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText('Pricing mode'), { target: { value: 'margin_driven' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update cost' }));
    fireEvent.change(screen.getByLabelText('New Cost'), { target: { value: '55.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review Cost Change' }));
    await giveSourceAndReason('Helena list', 'Cost up');
    await screen.findByText('Ready for approval');
    // The cost-basis re-read never answers: the cards must not wait for it (Sol r2 #29).
    mockGetCostBasisWorkspace.mockReturnValueOnce(new Promise(() => {}));
    fireEvent.click(screen.getByRole('button', { name: 'Apply approved changes' }));
    await waitFor(() => expect(mockGetProductPriceHistory).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('price-history')).toHaveAttribute('data-busy', 'true');
    expect(screen.getByText('Refreshing the cost-basis options…')).toBeInTheDocument();
  });

  it('KI-170: a vendor change re-reads the product; Save and the copy actions wait for that read', async () => {
    render(<ProductDetail />);
    await screen.findByLabelText('Quoting Notes');
    await waitFor(() => expect(vendorSection.props).not.toBeNull());
    let answer!: (value: { data: typeof product; error: null }) => void;
    productLoadResults.push(new Promise((resolve) => { answer = resolve; }) as unknown as { data: typeof product; error: null });
    // The section keeps the callback from when the vendor action was clicked; it must still re-read.
    const heldCallback = vendorSection.props!.onVendorChanged;
    act(() => heldCallback());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save Changes' })).toBeDisabled());
    expect(screen.getByText('Loading the latest Product values…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New product' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add a size' })).toBeDisabled();
    expect(vendorSection.props!.lockedReason).toMatch(/finishes saving or loading/);
    // Typing now would be replaced when the read lands, so the form waits too (Luna r5).
    expect(screen.getByLabelText('Quoting Notes')).toBeDisabled();
    await act(async () => { answer({ data: { ...product, vendor: 'New Vendor' }, error: null }); });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save Changes' })).toBeEnabled());
    expect(screen.getByDisplayValue('New Vendor')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New product' })).toBeEnabled();
    expect(vendorSection.props!.lockedReason).toBeNull();
  });

  it('KI-170: the form is locked while a vendor change is still saving (Sol r4)', async () => {
    render(<ProductDetail />);
    await screen.findByLabelText('Quoting Notes');
    await waitFor(() => expect(vendorSection.props).not.toBeNull());
    act(() => vendorSection.props!.onVendorSaving(true));
    expect(screen.getByLabelText('Quoting Notes')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'New product' })).toBeDisabled();
    act(() => vendorSection.props!.onVendorSaving(false));
    expect(screen.getByLabelText('Quoting Notes')).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeEnabled();
  });

  it('KI-170: a failed product re-read after a vendor change keeps Save off until Reload Product', async () => {
    render(<ProductDetail />);
    await screen.findByLabelText('Quoting Notes');
    await waitFor(() => expect(vendorSection.props).not.toBeNull());
    productLoadResults.push({ data: null, error: new Error('products unavailable') });
    act(() => vendorSection.props!.onVendorChanged());
    expect(await screen.findByText(/could not be refreshed, so what is shown may be out of date/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'New product' })).toBeDisabled();
    productLoadResults.push({ data: { ...product, vendor: 'New Vendor' }, error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Reload Product' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save Changes' })).toBeEnabled());
    expect(screen.getByDisplayValue('New Vendor')).toBeInTheDocument();
  });

  it('vendor changes are off while the product has unsaved edits, so a re-read never discards them', async () => {
    render(<ProductDetail />);
    const quotingNotes = await screen.findByLabelText('Quoting Notes');
    await waitFor(() => expect(vendorSection.props?.lockedReason).toBeNull());
    fireEvent.change(quotingNotes, { target: { value: 'Unsaved guidance' } });
    await waitFor(() => expect(vendorSection.props!.lockedReason).toBe('Save or discard your Product changes before changing vendors.'));
  });

  it('a leave blocked by unsaved edits still asks on the load-failure screen (Sol r3)', async () => {
    productLoadResults.push({ data: null, error: { message: 'products unavailable' } });
    unsavedPrompt.state = 'blocked';
    try {
      render(<ProductDetail />);
      expect(await screen.findByText('Could not load this product.')).toBeInTheDocument();
      expect(screen.getByText('Leave without saving?')).toBeInTheDocument();
    } finally {
      unsavedPrompt.state = 'unblocked';
    }
  });
});
