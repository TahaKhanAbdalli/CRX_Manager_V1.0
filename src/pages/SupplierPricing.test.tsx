import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockToast,
  mockGetWorkspace,
  mockGetImport,
  mockGetBasisWorkspace,
  mockPreviewPricing,
  mockResetIdempotencyKey,
  mockSentryCaptureException,
  mockStageSupplierPriceImport,
  mockStageVendorAlias,
  mockUploadSupplierSourcePdf,
  mockUpsertProductSupplierLink,
  mockParseSupplierQuoteWorkbook,
} = vi.hoisted(() => ({
  mockToast: vi.fn(),
  mockGetWorkspace: vi.fn(),
  mockGetImport: vi.fn(),
  mockGetBasisWorkspace: vi.fn(),
  mockPreviewPricing: vi.fn(),
  mockResetIdempotencyKey: vi.fn(),
  mockSentryCaptureException: vi.fn(),
  mockStageSupplierPriceImport: vi.fn(),
  mockStageVendorAlias: vi.fn(),
  mockUploadSupplierSourcePdf: vi.fn(),
  mockUpsertProductSupplierLink: vi.fn(),
  mockParseSupplierQuoteWorkbook: vi.fn(),
}));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ profile: { id: 'actor-1' }, role: 'admin' }),
}));

vi.mock('../components/ui/Toast', () => ({
  useToast: () => ({ toast: mockToast }),
}));

vi.mock('../hooks/useIdempotencyKey', () => ({
  useIdempotencyKey: () => ({ getKey: () => 'idempotency-key', resetKey: mockResetIdempotencyKey }),
}));

vi.mock('../lib/supplierPricing', async () => {
  const actual = await vi.importActual<typeof import('../lib/supplierPricing')>('../lib/supplierPricing');
  return {
    ...actual,
    getSupplierPricingWorkspace: mockGetWorkspace,
    getSupplierPriceImport: mockGetImport,
    getSupplierQuoteSheet: vi.fn(),
    approveSupplierPriceImport: vi.fn(),
    reviewVendorAlias: vi.fn(),
    stageSupplierPriceImport: mockStageSupplierPriceImport,
    stageVendorAlias: mockStageVendorAlias,
    uploadSupplierSourcePdf: mockUploadSupplierSourcePdf,
    upsertProductSupplierLink: mockUpsertProductSupplierLink,
  };
});

vi.mock('../lib/productCostBasis', async () => {
  const actual = await vi.importActual<typeof import('../lib/productCostBasis')>('../lib/productCostBasis');
  return { ...actual, getProductCostBasisWorkspace: mockGetBasisWorkspace };
});

vi.mock('../lib/productPricing', async () => {
  const actual = await vi.importActual<typeof import('../lib/productPricing')>('../lib/productPricing');
  return {
    ...actual,
    previewProductPricingChanges: mockPreviewPricing,
    applyProductPricingChangeSet: vi.fn(),
  };
});

vi.mock('../lib/supplierPricingWorkbook', async () => {
  const actual = await vi.importActual<typeof import('../lib/supplierPricingWorkbook')>('../lib/supplierPricingWorkbook');
  return { ...actual, parseSupplierQuoteWorkbook: mockParseSupplierQuoteWorkbook };
});

vi.mock('../lib/sentry', () => ({
  Sentry: { captureException: mockSentryCaptureException },
}));

import SupplierPricing from './SupplierPricing';

function renderSupplierPricing() {
  return render(
    <MemoryRouter>
      <SupplierPricing />
    </MemoryRouter>,
  );
}

// The Linked Product select is on screen, empty, before the supplier workspace
// loads. Under CI load a test that picks a link as soon as the select appears
// picks from an empty list and then clicks a still-disabled Stage button, so the
// staging under test never starts (CI, PR #927). Pick only once the link's
// option exists and loading has finished, and prove the pick took.
async function chooseQuickQuoteLink(linkId: string) {
  const linkedProduct = await screen.findByLabelText('Linked Product');
  await waitFor(() => {
    expect(linkedProduct.querySelector(`option[value="${linkId}"]`)).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Stage quick quote' })).toBeEnabled();
  });
  fireEvent.change(linkedProduct, { target: { value: linkId } });
  expect(linkedProduct).toHaveValue(linkId);
  return linkedProduct;
}

function makeImportSummary(
  id: string,
  vendorName: string,
  status: 'needs_review' | 'approved' = 'needs_review',
) {
  return {
    id,
    vendor_id: `vendor-${id}`,
    vendor_name: vendorName,
    document_date: '2026-07-18',
    ingestion_method: 'quote_sheet' as const,
    status,
    row_count: 1,
    eligible_row_count: status === 'needs_review' ? 1 : 0,
    approved_observation_count: status === 'approved' ? 1 : 0,
    source_document_name: `${id}.pdf`,
    created_at: '2026-07-18T12:00:00Z',
  };
}

function makeImportDetail(
  id: string,
  vendorName: string,
  productName: string,
  status: 'needs_review' | 'approved' = 'needs_review',
) {
  return {
    ...makeImportSummary(id, vendorName, status),
    format_version: 'crx-supplier-quote-phase1b-v1',
    rows: [{
      id: `row-${id}`,
      row_number: 1,
      product_id: `product-${id}`,
      product_name: productName,
      product_supplier_link_id: `link-${id}`,
      supplier_sku: `SKU-${id}`,
      supplier_product_name: productName,
      cost_cents: 12_500n,
      price_unit: 'case',
      package_quantity: 1,
      effective_from: '2026-07-18',
      effective_to: null,
      price_kind: 'quote',
      row_status: status === 'approved' ? 'approved' as const : 'new' as const,
      validation_errors: [],
      observation_id: status === 'approved' ? `observation-${id}` : null,
    }],
  };
}

describe('SupplierPricing page', () => {
  afterEach(() => cleanup());

  beforeEach(() => {
    vi.clearAllMocks();
    mockUploadSupplierSourcePdf.mockResolvedValue('supplier-evidence/source.pdf');
    mockGetBasisWorkspace.mockResolvedValue({
      enabled: false,
      product: {
        id: 'product-1', product_name: 'Atrazine', sku: 'A-1', pricing_version: 7,
        current_cost_cents: 10_000n, tier1_margin_percent: '20',
        tier2_margin_percent: '15', tier3_margin_percent: '10',
      },
      current_basis: null,
      supplier_candidates: [],
      purchase_candidates: [],
    });
  });

  it('shows the manual-only boundary and the zero-sell-price import review gate', async () => {
    mockGetWorkspace.mockResolvedValue({
      vendors: [{ id: 'vendor-1', name: 'The Andersons' }],
      products: [{ id: 'product-1', product_name: 'Atrazine', sku: 'A-1', inventory_unit: 'gallon' }],
      links: [{
        id: 'link-1', product_id: 'product-1', product_name: 'Atrazine',
        vendor_id: 'vendor-1', vendor_name: 'The Andersons', supplier_sku: 'AND-1',
        supplier_product_name: 'Atrazine 4L', supplier_uom: 'case',
        supplier_pack_description: '2 x 2.5 gal', inventory_units_per_supplier_unit: 5,
        conversion_unit: ' Gallon', comparison_status: 'comparable', comparison_note: null,
        link_status: 'confirmed', is_reusable: true, is_preferred: true, is_active: true,
      }, {
        id: 'link-2', product_id: 'product-1', product_name: 'Atrazine',
        vendor_id: 'vendor-1', vendor_name: 'The Andersons', supplier_sku: 'AND-2',
        supplier_product_name: 'Atrazine bulk', supplier_uom: 'tote',
        supplier_pack_description: null, inventory_units_per_supplier_unit: null,
        conversion_unit: null, comparison_status: 'not_comparable', comparison_note: null,
        link_status: 'confirmed', is_reusable: true, is_preferred: false, is_active: true,
      }],
      imports: [{
        id: 'import-1', vendor_id: 'vendor-1', vendor_name: 'The Andersons',
        document_date: '2026-07-18', ingestion_method: 'quote_sheet', status: 'needs_review',
        row_count: 1, eligible_row_count: 1, approved_observation_count: 0,
        source_document_name: 'quote.pdf', created_at: '2026-07-18T12:00:00Z',
      }],
      aliases: [],
      evidence: [],
    });
    mockGetImport.mockResolvedValue({
      id: 'import-1', vendor_id: 'vendor-1', vendor_name: 'The Andersons',
      document_date: '2026-07-18', ingestion_method: 'quote_sheet',
      format_version: 'crx-supplier-quote-phase1b-v1', status: 'needs_review',
      source_document_name: 'quote.pdf', row_count: 1, eligible_row_count: 1,
      approved_observation_count: 0, created_at: '2026-07-18T12:00:00Z',
      rows: [{
        id: 'row-1', row_number: 1, product_id: 'product-1', product_name: 'Atrazine',
        product_supplier_link_id: 'link-1', supplier_sku: 'AND-1',
        supplier_product_name: 'Atrazine 4L', cost_cents: 12_500n, price_unit: 'case',
        package_quantity: 1, effective_from: '2026-07-18', effective_to: null,
        price_kind: 'quote', row_status: 'new', validation_errors: [], observation_id: null,
      }, {
        id: 'row-2', row_number: 2, product_id: 'product-1', product_name: 'Atrazine',
        product_supplier_link_id: 'link-1', supplier_sku: 'AND-1',
        supplier_product_name: 'Atrazine 4L', cost_cents: 900n, price_unit: 'Gal',
        package_quantity: 2, effective_from: '2026-07-18', effective_to: null,
        price_kind: 'quote', row_status: 'invalid', validation_errors: ['PRICE_UNIT_MISMATCH'], observation_id: null,
      }, {
        id: 'row-3', row_number: 3, product_id: 'product-1', product_name: 'Atrazine',
        product_supplier_link_id: 'link-2', supplier_sku: 'AND-2',
        supplier_product_name: 'Atrazine bulk', cost_cents: 50_000n, price_unit: 'tote',
        package_quantity: 1, effective_from: '2026-07-18', effective_to: null,
        price_kind: 'quote', row_status: 'cannot_compare', validation_errors: [], observation_id: null,
      }, {
        id: 'row-4', row_number: 4, product_id: 'product-1', product_name: 'Atrazine',
        product_supplier_link_id: 'link-1', supplier_sku: 'AND-1',
        supplier_product_name: 'Atrazine 4L', cost_cents: 25_001n, price_unit: 'case',
        package_quantity: 2, effective_from: '2026-07-18', effective_to: null,
        price_kind: 'quote', row_status: 'changed', validation_errors: [], observation_id: null,
      }, {
        // An oversized cost is not kept on the row (the server stores NULL), and a tiny package quantity is refused.
        id: 'row-5', row_number: 5, product_id: 'product-1', product_name: 'Atrazine',
        product_supplier_link_id: 'link-1', supplier_sku: 'AND-1',
        supplier_product_name: 'Atrazine 4L', cost_cents: null, price_unit: 'case',
        package_quantity: 0.0001, effective_from: '2026-07-18', effective_to: null,
        price_kind: 'quote', row_status: 'invalid', validation_errors: ['COST_TOO_LARGE', 'PACKAGE_QUANTITY_INVALID'],
        observation_id: null,
      }],
    });

    renderSupplierPricing();

    expect(await screen.findByRole('heading', { name: 'Supplier Pricing' })).toBeInTheDocument();
    expect(screen.getByText(
      'Manual supplier evidence only. Observation approval changes no sell prices; cost-basis changes require a separate preview and approval.',
    )).toBeInTheDocument();
    expect(screen.getByText(/No OCR or AI extraction/)).toBeInTheDocument();
    expect(screen.getByText(/PDFs are retained only as audit evidence/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Download prefilled .xlsx/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /The Andersons/ }));

    await waitFor(() => expect(mockGetImport).toHaveBeenCalledWith('import-1'));
    expect(await screen.findByText(
      'You are adding 3 supplier observations. You are changing ZERO sell prices.',
    )).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve selected observations' })).toBeInTheDocument();
    // Each staged cost names its unit, and a refused row says the rule instead of its code.
    expect(screen.getByText('per case')).toBeInTheDocument();
    // A cost for a 2-unit package is that package's total, never "per" one unit (Sol HIGH).
    expect(screen.getByText('for 2 Gal')).toBeInTheDocument();
    expect(screen.queryByText('per Gal')).not.toBeInTheDocument();
    // Before approval, each cost shows what the server will record per inventory unit:
    // $125.00 / 1 / 5 = $25.00, and $250.01 for 2 cases / 2 / 5 = 25.001 = $25.00 per gallon.
    expect(screen.getAllByText('= $25.00 per gallon')).toHaveLength(2);
    expect(screen.getByText('cannot compare to inventory units')).toBeInTheDocument();
    // A refused row (here its unit is not the link's) gets no conversion: it would mean nothing.
    expect(screen.queryByText('= $0.90 per gallon')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Approve selected observations' }));
    expect(await screen.findByText(
      'You are adding 3 supplier observations. You are changing ZERO sell prices. Atrazine: $125.00 per case = $25.00 per gallon.'
      + ' Atrazine: $500.00 per tote, cannot compare to inventory units. Atrazine: $250.01 for 2 case = $25.00 per gallon.',
    )).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    // A unit mismatch states the rule only: no conversion advice or example amount (Sol HIGH x3).
    expect(screen.getByText(
      "The price unit does not match this product's supplier link, so this row cannot be compared or approved. Check the quote's unit and package size.",
    )).toBeInTheDocument();
    expect(screen.queryByText(/convert|\$150/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/PRICE_UNIT_MISMATCH/)).not.toBeInTheDocument();
    // The unit-floor codes read as rules too, never as the generic "cost too large." fallback.
    expect(screen.getByText(
      'The cost is over $10,000,000 for one line. Check the amount. Package quantity must be a number of at least 0.001.',
    )).toBeInTheDocument();
    expect(screen.queryByText(/cost too large\.|package quantity invalid\./)).not.toBeInTheDocument();

    await waitFor(() => expect(mockGetBasisWorkspace).toHaveBeenCalledWith('product-1'));
    const workspaceLoads = mockGetWorkspace.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(mockGetWorkspace).toHaveBeenCalledTimes(workspaceLoads + 1);
    });
  });

  it('the converted cost exposes each unit mistake Sol found before approval', async () => {
    // Link: 1 case = 5 gal. cost_cents is the total for package_quantity cases.
    const link = {
      id: 'link-1', product_id: 'product-1', product_name: 'Atrazine',
      vendor_id: 'vendor-1', vendor_name: 'The Andersons', supplier_sku: 'AND-1',
      supplier_product_name: 'Atrazine 2x2.5', supplier_uom: 'case',
      supplier_pack_description: '2 x 2.5 gal', inventory_units_per_supplier_unit: 5,
      conversion_unit: 'gal', comparison_status: 'comparable', comparison_note: null,
      link_status: 'confirmed', is_reusable: true, is_preferred: true, is_active: true,
    };
    // The server marks a second row with the same link, cost, effective date and price type duplicate, so each row
    // gets its own effective date.
    const row = (id: string, costCents: bigint, packageQuantity: number, effectiveFrom: string) => ({
      id, row_number: Number(id.slice(-1)), product_id: 'product-1', product_name: 'Atrazine',
      product_supplier_link_id: 'link-1', supplier_sku: 'AND-1', supplier_product_name: 'Atrazine 2x2.5',
      cost_cents: costCents, price_unit: 'case', package_quantity: packageQuantity,
      effective_from: effectiveFrom, effective_to: null, price_kind: 'quote', row_status: 'new',
      validation_errors: [], observation_id: null,
    });
    mockGetWorkspace.mockResolvedValue({
      vendors: [{ id: 'vendor-1', name: 'The Andersons' }],
      products: [{ id: 'product-1', product_name: 'Atrazine', sku: 'A-1', inventory_unit: 'gal' }],
      links: [link],
      imports: [{
        id: 'import-1', vendor_id: 'vendor-1', vendor_name: 'The Andersons',
        document_date: '2026-07-18', ingestion_method: 'quick_quote', status: 'needs_review',
        row_count: 3, eligible_row_count: 3, approved_observation_count: 0,
        source_document_name: null, created_at: '2026-07-18T12:00:00Z',
      }],
      aliases: [],
      evidence: [],
    });
    mockGetImport.mockResolvedValue({
      id: 'import-1', vendor_id: 'vendor-1', vendor_name: 'The Andersons',
      document_date: '2026-07-18', ingestion_method: 'quick_quote',
      format_version: 'crx-supplier-quick-quote-phase1b-v1', status: 'needs_review',
      source_document_name: null, row_count: 3, eligible_row_count: 3,
      approved_observation_count: 0, created_at: '2026-07-18T12:00:00Z',
      rows: [
        // $30 typed for 2 cases: a package total, so $30 / 2 / 5 = $3.00 per gal, not "per case".
        row('row-1', 3_000n, 2, '2026-07-18'),
        // A $30-per-gal quote relabelled as one case: $30 / 1 / 5 = $6.00 per gal, visibly not $30.
        row('row-2', 3_000n, 1, '2026-07-19'),
        // "$150 per case" entered for 2 cases: $150 / 2 / 5 = $15.00 per gal, visibly not $30.
        row('row-3', 15_000n, 2, '2026-07-20'),
      ],
    });

    renderSupplierPricing();
    fireEvent.click(await screen.findByRole('button', { name: /The Andersons/ }));

    expect(await screen.findByText('= $3.00 per gal')).toBeInTheDocument();
    expect(screen.getByText('= $6.00 per gal')).toBeInTheDocument();
    expect(screen.getByText('= $15.00 per gal')).toBeInTheDocument();
    expect(screen.getAllByText('for 2 case')).toHaveLength(2);
    expect(screen.getAllByText('per case')).toHaveLength(1);
    // The rows are selected after the review loads; wait for that before opening the dialog.
    expect(await screen.findByText('You are adding 3 supplier observations. You are changing ZERO sell prices.')).toBeInTheDocument();
    const approve = screen.getByRole('button', { name: 'Approve selected observations' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);
    expect(await screen.findByText(
      'You are adding 3 supplier observations. You are changing ZERO sell prices.'
      + ' Atrazine: $30.00 for 2 case = $3.00 per gal. Atrazine: $30.00 per case = $6.00 per gal.'
      + ' Atrazine: $150.00 for 2 case = $15.00 per gal.',
    )).toBeInTheDocument();
  });

  it('warns, without blocking approval, when a quote is more than 40% from the current approved price per unit for its link', async () => {
    const link = (id: string) => ({
      id, product_id: 'product-1', product_name: 'Atrazine',
      vendor_id: 'vendor-1', vendor_name: 'The Andersons', supplier_sku: id,
      supplier_product_name: 'Atrazine 2x2.5', supplier_uom: 'case',
      supplier_pack_description: '2 x 2.5 gal', inventory_units_per_supplier_unit: 5,
      conversion_unit: 'gal', comparison_status: 'comparable', comparison_note: null,
      link_status: 'confirmed', is_reusable: true, is_preferred: false, is_active: true,
    });
    const supplier = (linkId: string, perGalCents: bigint) => ({
      vendor_id: 'vendor-1', vendor_name: 'The Andersons', product_supplier_link_id: linkId,
      quoted_package_cost_cents: perGalCents * 5n, normalized_cost_cents: perGalCents, effective_from: '2026-07-01',
      comparison_status: 'comparable', is_best_comparable: linkId === 'link-1',
    });
    // Each row is one case (5 gal), so cost_cents / 5 is the cost per gallon.
    const row = (n: number, linkId: string, caseCents: bigint, rowStatus = 'new') => ({
      id: `row-${n}`, row_number: n, product_id: 'product-1', product_name: 'Atrazine',
      product_supplier_link_id: linkId, supplier_sku: linkId, supplier_product_name: 'Atrazine 2x2.5',
      cost_cents: caseCents, price_unit: 'case', package_quantity: 1,
      effective_from: `2026-07-${10 + n}`, effective_to: null, price_kind: 'quote', row_status: rowStatus,
      validation_errors: [], observation_id: null,
    });
    mockGetWorkspace.mockResolvedValue({
      vendors: [{ id: 'vendor-1', name: 'The Andersons' }],
      products: [{ id: 'product-1', product_name: 'Atrazine', sku: 'A-1', inventory_unit: 'gal' }],
      links: [link('link-1'), link('link-2'), link('link-3')],
      imports: [{
        id: 'import-1', vendor_id: 'vendor-1', vendor_name: 'The Andersons',
        document_date: '2026-07-18', ingestion_method: 'quick_quote', status: 'needs_review',
        row_count: 7, eligible_row_count: 7, approved_observation_count: 0,
        source_document_name: null, created_at: '2026-07-18T12:00:00Z',
      }],
      aliases: [],
      // Two links on one product: link-1 is $9.00 per gal, link-2 is $900.00 per gal. link-3 has no approved price.
      evidence: [{
        product_id: 'product-1', supplier_quote_count: 2, comparable_quote_count: 2,
        replacement_cost_cents: 900n, replacement_cost_as_of: '2026-07-01', best_supplier: 'The Andersons',
        last_paid_cents: null, last_paid_as_of: null, recent_po_weighted_average_cents: null,
        recent_po_window: 'trailing_12_months', comparison_status: 'comparable',
        suppliers: [supplier('link-1', 900n), supplier('link-2', 90_000n)],
      }],
    });
    mockGetImport.mockResolvedValue({
      id: 'import-1', vendor_id: 'vendor-1', vendor_name: 'The Andersons',
      document_date: '2026-07-18', ingestion_method: 'quick_quote',
      format_version: 'crx-supplier-quick-quote-phase1b-v1', status: 'needs_review',
      source_document_name: null, row_count: 7, eligible_row_count: 7,
      approved_observation_count: 0, created_at: '2026-07-18T12:00:00Z',
      rows: [
        row(1, 'link-1', 6_300n), // $12.60 per gal: exactly 40% above, no warning.
        row(2, 'link-1', 6_305n, 'changed'), // $12.61 per gal: just over 40% above; a routine price update.
        row(3, 'link-1', 2_700n), // $5.40 per gal: exactly 40% below, no warning.
        row(4, 'link-1', 2_695n), // $5.39 per gal: just over 40% below.
        row(5, 'link-1', 450_000n), // $900.00 per gal: a 100x typo on link-1.
        row(6, 'link-2', 450_000n), // $900.00 per gal is link-2's own price: no warning.
        row(7, 'link-3', 450_000n), // No approved price on link-3: nothing to compare.
      ],
    });

    renderSupplierPricing();
    fireEvent.click(await screen.findByRole('button', { name: /The Andersons/ }));

    const warning = (perGal: string, direction: string) => `Check this price: ${perGal} per gal is ${direction} the current`
      + ' approved $9.00 per gal (effective 2026-07-01). This warning does not block approval.';
    // The first wait covers the click, the review load and the render.
    expect(await screen.findByText(warning('$12.61', 'more than 40% above'), undefined, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByText(warning('$5.39', 'more than 40% below'))).toBeInTheDocument();
    expect(screen.getByText(warning('$900.00', 'more than 40% above'))).toBeInTheDocument();
    expect(screen.getAllByText(/^Check this price/)).toHaveLength(3);
    expect(await screen.findByText('You are adding 7 supplier observations. You are changing ZERO sell prices.')).toBeInTheDocument();
    const approve = screen.getByRole('button', { name: 'Approve selected observations' });
    await waitFor(() => expect(approve).toBeEnabled());
    // A warned row can be deselected; the count follows the selection.
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select row 5' }));
    fireEvent.click(approve);
    const confirmStart = 'You are adding 6 supplier observations. You are changing ZERO sell prices.'
      + ' Check first: 2 selected row(s) are more than 40% away from the current approved price. Atrazine:';
    expect(await screen.findByText((text) => text.startsWith(confirmStart))).toBeInTheDocument();
  });

  it('shows no converted cost for a link in another unit, and says so for an oversized package', async () => {
    const link = (id: string, conversionUnit: string) => ({
      id, product_id: 'product-1', product_name: 'Atrazine',
      vendor_id: 'vendor-1', vendor_name: 'The Andersons', supplier_sku: id,
      supplier_product_name: 'Atrazine', supplier_uom: 'case',
      supplier_pack_description: null, inventory_units_per_supplier_unit: 5,
      conversion_unit: conversionUnit, comparison_status: 'comparable', comparison_note: null,
      link_status: 'confirmed', is_reusable: true, is_preferred: false, is_active: true,
    });
    const row = (id: string, linkId: string, packageQuantity: number) => ({
      id, row_number: Number(id.slice(-1)), product_id: 'product-1', product_name: 'Atrazine',
      product_supplier_link_id: linkId, supplier_sku: linkId, supplier_product_name: 'Atrazine',
      cost_cents: 3_000n, price_unit: 'case', package_quantity: packageQuantity,
      effective_from: '2026-07-18', effective_to: null, price_kind: 'quote', row_status: 'new',
      validation_errors: [], observation_id: null,
    });
    mockGetWorkspace.mockResolvedValue({
      vendors: [{ id: 'vendor-1', name: 'The Andersons' }],
      products: [{ id: 'product-1', product_name: 'Atrazine', sku: 'A-1', inventory_unit: 'gal' }],
      // link-qt converts to quarts, not the product's gallons: cost-basis would not use it.
      links: [link('link-qt', 'qt'), link('link-gal', 'gal')],
      imports: [{
        id: 'import-1', vendor_id: 'vendor-1', vendor_name: 'The Andersons',
        document_date: '2026-07-18', ingestion_method: 'quick_quote', status: 'needs_review',
        row_count: 2, eligible_row_count: 2, approved_observation_count: 0,
        source_document_name: null, created_at: '2026-07-18T12:00:00Z',
      }],
      aliases: [],
      evidence: [],
    });
    mockGetImport.mockResolvedValue({
      id: 'import-1', vendor_id: 'vendor-1', vendor_name: 'The Andersons',
      document_date: '2026-07-18', ingestion_method: 'quick_quote',
      format_version: 'crx-supplier-quick-quote-phase1b-v1', status: 'needs_review',
      source_document_name: null, row_count: 2, eligible_row_count: 2,
      approved_observation_count: 0, created_at: '2026-07-18T12:00:00Z',
      rows: [row('row-1', 'link-qt', 1), row('row-2', 'link-gal', 10_000_000)],
    });

    renderSupplierPricing();
    fireEvent.click(await screen.findByRole('button', { name: /The Andersons/ }));

    expect(await screen.findByText('cannot compare to inventory units')).toBeInTheDocument();
    expect(screen.getByText('converted cost not shown (package size too large)')).toBeInTheDocument();
    expect(screen.queryByText(/^= \$/)).not.toBeInTheDocument();
    expect(screen.queryByText(/This supplier is archived/)).not.toBeInTheDocument();
  });

  it('warns, without blocking approval, when a pending quote belongs to an archived supplier', async () => {
    // The workspace lists only suppliers that are not archived; the import still names its archived supplier.
    mockGetWorkspace.mockResolvedValue({
      vendors: [{ id: 'vendor-2', name: 'Helena' }],
      products: [{ id: 'product-1', product_name: 'Atrazine', sku: 'A-1', inventory_unit: 'gal' }],
      links: [],
      imports: [{
        id: 'import-1', vendor_id: 'vendor-1', vendor_name: 'The Andersons',
        document_date: '2026-07-18', ingestion_method: 'quick_quote', status: 'needs_review',
        row_count: 1, eligible_row_count: 1, approved_observation_count: 0,
        source_document_name: null, created_at: '2026-07-18T12:00:00Z',
      }],
      aliases: [],
      evidence: [],
    });
    mockGetImport.mockResolvedValue({
      id: 'import-1', vendor_id: 'vendor-1', vendor_name: 'The Andersons',
      document_date: '2026-07-18', ingestion_method: 'quick_quote',
      format_version: 'crx-supplier-quick-quote-phase1b-v1', status: 'needs_review',
      source_document_name: null, row_count: 1, eligible_row_count: 1,
      approved_observation_count: 0, created_at: '2026-07-18T12:00:00Z',
      rows: [{
        id: 'row-1', row_number: 1, product_id: 'product-1', product_name: 'Atrazine',
        product_supplier_link_id: 'link-1', supplier_sku: 'AND-1', supplier_product_name: 'Atrazine',
        cost_cents: 3_000n, price_unit: 'case', package_quantity: 1,
        effective_from: '2026-07-18', effective_to: null, price_kind: 'quote', row_status: 'new',
        validation_errors: [], observation_id: null,
      }],
    });

    renderSupplierPricing();
    fireEvent.click(await screen.findByRole('button', { name: /The Andersons/ }));

    expect(await screen.findByText(
      "This supplier is archived. Approving saves the price, but it won't show in supplier evidence or cost basis unless the supplier is restored.",
    )).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve selected observations' })).toBeEnabled());
  });

  it('keeps the workbook supplier selected through its immediate workspace refresh', async () => {
    const vendors = [
      { id: 'vendor-a', name: 'Supplier A' },
      { id: 'vendor-b', name: 'Supplier B' },
    ];
    const stagedImport = {
      ...makeImportDetail('import-b', 'Supplier B', 'Workbook Product'),
      vendor_id: 'vendor-b',
    };
    mockGetWorkspace
      .mockResolvedValueOnce({
        vendors,
        products: [],
        links: [],
        imports: [],
        aliases: [],
        evidence: [],
      })
      .mockResolvedValueOnce({
        vendors,
        products: [],
        links: [],
        imports: [makeImportSummary('import-b', 'Supplier B')],
        aliases: [],
        evidence: [],
      });
    mockParseSupplierQuoteWorkbook.mockResolvedValue({
      vendorId: 'vendor-b',
      formatVersion: 'crx-supplier-quote-phase1b-v1',
      rows: [],
    });
    mockStageSupplierPriceImport.mockResolvedValue(stagedImport);
    mockGetImport.mockResolvedValue(stagedImport);

    const { container } = renderSupplierPricing();
    const supplierSelect = await screen.findByLabelText('Supplier');
    expect(supplierSelect).toHaveValue('vendor-a');
    const workbookInput = container.querySelector<HTMLInputElement>('input[accept^=".xlsx"]');
    expect(workbookInput).not.toBeNull();
    fireEvent.change(workbookInput!, {
      target: {
        files: [new File(['workbook'], 'supplier-b.xlsx', {
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        })],
      },
    });

    await waitFor(() => expect(supplierSelect).toHaveValue('vendor-b'));
    expect(mockStageSupplierPriceImport).toHaveBeenCalledWith(expect.objectContaining({ vendorId: 'vendor-b' }));
  });

  it('keeps only the latest import when two opens start together', async () => {
    const importA = makeImportDetail('import-a', 'Supplier A', 'Product from A');
    const importB = makeImportDetail('import-b', 'Supplier B', 'Product from B');

    mockGetWorkspace.mockResolvedValue({
      vendors: [],
      products: [],
      links: [],
      imports: [
        makeImportSummary('import-a', 'Supplier A'),
        makeImportSummary('import-b', 'Supplier B'),
      ],
      aliases: [],
      evidence: [],
    });
    mockGetImport.mockImplementation(async (id: string) => (id === 'import-a' ? importA : importB));

    renderSupplierPricing();
    const openA = await screen.findByRole('button', { name: /Supplier A/ });
    const openB = screen.getByRole('button', { name: /Supplier B/ });
    act(() => {
      openA.click();
      openB.click();
    });

    // Each open reloads the workspace first; the older open stops there.
    expect(await screen.findAllByText('Product from B')).toHaveLength(2);
    expect(mockGetImport).toHaveBeenCalledTimes(1);
    expect(mockGetImport).toHaveBeenCalledWith('import-b');
    expect(screen.queryAllByText('Product from A')).toHaveLength(0);
  });

  it('reloads approved prices and suppliers when an import is opened, so its warnings are current', async () => {
    const link = {
      id: 'link-1', product_id: 'product-1', product_name: 'Atrazine',
      vendor_id: 'vendor-1', vendor_name: 'The Andersons', supplier_sku: 'AND-1',
      supplier_product_name: 'Atrazine', supplier_uom: 'gal',
      supplier_pack_description: null, inventory_units_per_supplier_unit: 1,
      conversion_unit: 'gal', comparison_status: 'comparable', comparison_note: null,
      link_status: 'confirmed', is_reusable: true, is_preferred: true, is_active: true,
    };
    const workspace = (vendors: { id: string; name: string }[], approvedCents: bigint) => ({
      vendors,
      products: [{ id: 'product-1', product_name: 'Atrazine', sku: 'A-1', inventory_unit: 'gal' }],
      links: [link],
      imports: [makeImportSummary('import-1', 'The Andersons')],
      aliases: [],
      evidence: [{
        product_id: 'product-1', supplier_quote_count: 1, comparable_quote_count: 1,
        replacement_cost_cents: approvedCents, replacement_cost_as_of: '2026-07-01', best_supplier: 'The Andersons',
        last_paid_cents: null, last_paid_as_of: null, recent_po_weighted_average_cents: null,
        recent_po_window: 'trailing_12_months', comparison_status: 'comparable',
        suppliers: [{
          vendor_id: 'vendor-1', vendor_name: 'The Andersons', product_supplier_link_id: 'link-1',
          quoted_package_cost_cents: approvedCents, normalized_cost_cents: approvedCents, effective_from: '2026-07-01',
          comparison_status: 'comparable', is_best_comparable: true,
        }],
      }],
    });
    // Page load: supplier active, $9.00 approved. Before the import is opened, another admin corrects the approved
    // price to $6.00 and archives the supplier.
    mockGetWorkspace
      .mockResolvedValueOnce(workspace([{ id: 'vendor-1', name: 'The Andersons' }], 900n))
      .mockResolvedValue(workspace([], 600n));
    mockGetImport.mockResolvedValue({
      ...makeImportDetail('import-1', 'The Andersons', 'Atrazine'),
      vendor_id: 'vendor-1',
      rows: [{
        id: 'row-1', row_number: 1, product_id: 'product-1', product_name: 'Atrazine',
        product_supplier_link_id: 'link-1', supplier_sku: 'AND-1', supplier_product_name: 'Atrazine',
        cost_cents: 1_200n, price_unit: 'gal', package_quantity: 1,
        effective_from: '2026-07-18', effective_to: null, price_kind: 'quote', row_status: 'new',
        validation_errors: [], observation_id: null,
      }],
    });

    renderSupplierPricing();
    fireEvent.click(await screen.findByRole('button', { name: /The Andersons/ }));

    // $12.00 is 33% above the $9.00 loaded with the page, but 100% above the current $6.00.
    expect(await screen.findByText(
      'Check this price: $12.00 per gal is more than 40% above the current approved $6.00 per gal'
      + ' (effective 2026-07-01). This warning does not block approval.',
    )).toBeInTheDocument();
    expect(screen.getByText(/^This supplier is archived\./)).toBeInTheDocument();
    expect(mockGetWorkspace).toHaveBeenCalledTimes(2);
  });

  it('compares exactly with the approved package size, whatever the two package sizes (#2561)', async () => {
    const link = (id: string) => ({
      id, product_id: 'product-1', product_name: 'Urea',
      vendor_id: 'vendor-1', vendor_name: 'The Andersons', supplier_sku: id,
      supplier_product_name: 'Urea', supplier_uom: 'lb',
      supplier_pack_description: null, inventory_units_per_supplier_unit: 1,
      conversion_unit: 'lb', comparison_status: 'comparable', comparison_note: null,
      link_status: 'confirmed', is_reusable: true, is_preferred: false, is_active: true,
    });
    const approved = (linkId: string, cents: bigint, quantity: string, perLbCents: bigint, unit = 'LB') => ({
      vendor_id: 'vendor-1', vendor_name: 'The Andersons', product_supplier_link_id: linkId,
      quoted_package_cost_cents: cents, quoted_package_quantity: quantity, quoted_price_unit: unit, normalized_cost_cents: perLbCents,
      effective_from: '2026-07-01', comparison_status: 'comparable', is_best_comparable: false,
    });
    const row = (n: number, linkId: string, cents: bigint, quantity: number) => ({
      id: `row-${n}`, row_number: n, product_id: 'product-1', product_name: 'Urea',
      product_supplier_link_id: linkId, supplier_sku: linkId, supplier_product_name: 'Urea',
      cost_cents: cents, price_unit: 'lb', package_quantity: quantity,
      effective_from: `2026-07-${10 + n}`, effective_to: null, price_kind: 'quote', row_status: 'new',
      validation_errors: [], observation_id: null,
    });
    mockGetWorkspace.mockResolvedValue({
      vendors: [{ id: 'vendor-1', name: 'The Andersons' }],
      products: [{ id: 'product-1', product_name: 'Urea', sku: 'U-1', inventory_unit: 'lb' }],
      links: [link('link-1'), link('link-2'), link('link-3')],
      imports: [makeImportSummary('import-1', 'The Andersons')],
      aliases: [],
      evidence: [{
        product_id: 'product-1', supplier_quote_count: 3, comparable_quote_count: 3,
        replacement_cost_cents: 1n, replacement_cost_as_of: '2026-07-01', best_supplier: 'The Andersons',
        last_paid_cents: null, last_paid_as_of: null, recent_po_weighted_average_cents: null,
        recent_po_window: 'trailing_12_months', comparison_status: 'comparable',
        // link-1: $40.00 for 2000 lb = 2 cents/lb. link-2: $2.00 for 200 lb = 1 cent/lb.
        // link-3's approved quote was in another unit, so it is not compared exactly: the rounded cents (3 vs 2) warn.
        suppliers: [approved('link-1', 4_000n, '2000.00000000', 2n), approved('link-2', 200n, '200.00000000', 1n),
          approved('link-3', 4_000n, '1.00000000', 2n, 'ton')],
      }],
    });
    mockGetImport.mockResolvedValue({
      ...makeImportDetail('import-1', 'The Andersons', 'Urea'),
      vendor_id: 'vendor-1',
      rows: [
        row(1, 'link-1', 3_000n, 1000), // 3 cents/lb: 50% above.
        row(2, 'link-1', 2_700n, 1000), // 2.7 cents/lb: 35% above, no warning (rounded 3 vs 2 cents would warn).
        row(3, 'link-2', 145n, 100), // 1.45 cents/lb: 45% above, though both round to 1 cent.
        row(4, 'link-1', 1_200n, 1000), // 1.2 cents/lb: exactly 40% below, no warning (rounded 1 vs 2 would warn).
        row(5, 'link-1', 1_199n, 1000), // 1.199 cents/lb: just over 40% below.
        row(6, 'link-1', 2_800n, 1000), // 2.8 cents/lb: exactly 40% above, no warning.
        row(7, 'link-3', 2_700n, 1000), // As row 2, but the approved unit differs.
      ],
    });

    renderSupplierPricing();
    fireEvent.click(await screen.findByRole('button', { name: /The Andersons/ }));

    expect(await screen.findAllByText(
      'Check this price: $0.03 per lb is more than 40% above the current approved $0.02 per lb'
      + ' (effective 2026-07-01). This warning does not block approval.',
    )).toHaveLength(2);
    expect(screen.getByText(
      'Check this price: $0.01 per lb is more than 40% above the current approved $0.01 per lb'
      + ' ($1.45 for 100 lb vs $2.00 for 200 lb; effective 2026-07-01). This warning does not block approval.',
    )).toBeInTheDocument();
    expect(screen.getByText(
      'Check this price: $0.01 per lb is more than 40% below the current approved $0.02 per lb'
      + ' (effective 2026-07-01). This warning does not block approval.',
    )).toBeInTheDocument();
    expect(screen.getAllByText(/^Check this price/)).toHaveLength(4);
  });

  it('compares a few-cents-per-unit quote exactly, and shows a sub-cent cost as less than $0.01', async () => {
    // 1 ton = 2000 lb, so a quote per ton costs a few cents per lb and rounds to whole cents.
    const link = (id: string) => ({
      id, product_id: 'product-1', product_name: 'Urea',
      vendor_id: 'vendor-1', vendor_name: 'The Andersons', supplier_sku: id,
      supplier_product_name: 'Urea', supplier_uom: 'ton',
      supplier_pack_description: null, inventory_units_per_supplier_unit: 2000,
      conversion_unit: 'lb', comparison_status: 'comparable', comparison_note: null,
      link_status: 'confirmed', is_reusable: true, is_preferred: false, is_active: true,
    });
    const approved = (linkId: string, tonCents: bigint, perLbCents: bigint) => ({
      vendor_id: 'vendor-1', vendor_name: 'The Andersons', product_supplier_link_id: linkId,
      quoted_package_cost_cents: tonCents, normalized_cost_cents: perLbCents, effective_from: '2026-07-01',
      comparison_status: 'comparable', is_best_comparable: false,
    });
    const row = (n: number, linkId: string, tonCents: bigint) => ({
      id: `row-${n}`, row_number: n, product_id: 'product-1', product_name: 'Urea',
      product_supplier_link_id: linkId, supplier_sku: linkId, supplier_product_name: 'Urea',
      cost_cents: tonCents, price_unit: 'ton', package_quantity: 1,
      effective_from: `2026-07-${10 + n}`, effective_to: null, price_kind: 'quote', row_status: 'new',
      validation_errors: [], observation_id: null,
    });
    mockGetWorkspace.mockResolvedValue({
      vendors: [{ id: 'vendor-1', name: 'The Andersons' }],
      products: [{ id: 'product-1', product_name: 'Urea', sku: 'U-1', inventory_unit: 'lb' }],
      links: [link('link-1'), link('link-2'), link('link-3')],
      imports: [makeImportSummary('import-1', 'The Andersons')],
      aliases: [],
      evidence: [{
        product_id: 'product-1', supplier_quote_count: 3, comparable_quote_count: 3,
        replacement_cost_cents: 0n, replacement_cost_as_of: '2026-07-01', best_supplier: 'The Andersons',
        last_paid_cents: null, last_paid_as_of: null, recent_po_weighted_average_cents: null,
        recent_po_window: 'trailing_12_months', comparison_status: 'comparable',
        // link-1: $60.00/ton = 3.0 cents/lb. link-2: $68.00/ton = 3.4 cents/lb, shown as 3. link-3: $8.00/ton =
        // 0.4 cents/lb, shown as 0.
        suppliers: [approved('link-1', 6_000n, 3n), approved('link-2', 6_800n, 3n), approved('link-3', 800n, 0n)],
      }],
    });
    mockGetImport.mockResolvedValue({
      ...makeImportDetail('import-1', 'The Andersons', 'Urea'),
      vendor_id: 'vendor-1',
      rows: [
        row(1, 'link-1', 8_500n), // 4.25 cents/lb, shown as 4: 41.7% above 3.0. Rounded cents (4 vs 3) missed it.
        row(2, 'link-1', 8_300n), // 4.15 cents/lb: 38.3% above, no warning.
        // 4.6 cents/lb, shown as 5: 35.3% above 3.4, but rounded cents (5 vs 3) still warn, because the inferred
        // package size is never trusted to clear a warning.
        row(3, 'link-2', 9_200n),
        row(4, 'link-3', 2_000n), // 1.0 cent/lb: 150% above 0.4 cents. Rounded cents (1 vs 0) could not compare.
        row(5, 'link-1', 800n), // 0.4 cents/lb: not free.
      ],
    });

    renderSupplierPricing();
    fireEvent.click(await screen.findByRole('button', { name: /The Andersons/ }));

    expect(await screen.findByText(
      'Check this price: $0.04 per lb is more than 40% above the current approved $0.03 per lb'
      + ' ($85.00 vs $60.00 per ton; effective 2026-07-01). This warning does not block approval.',
    )).toBeInTheDocument();
    expect(screen.getByText(
      'Check this price: $0.01 per lb is more than 40% above the current approved less than $0.01 per lb'
      + ' ($20.00 vs $8.00 per ton; effective 2026-07-01). This warning does not block approval.',
    )).toBeInTheDocument();
    expect(screen.getByText(
      'Check this price: $0.05 per lb is more than 40% above the current approved $0.03 per lb'
      + ' (effective 2026-07-01). This warning does not block approval.',
    )).toBeInTheDocument();
    // Row 5 (0.4 cents vs 3.0) is far below link-1's price, so it warns too; row 2 does not.
    expect(screen.getByText(
      'Check this price: less than $0.01 per lb is more than 40% below the current approved $0.03 per lb'
      + ' (effective 2026-07-01). This warning does not block approval.',
    )).toBeInTheDocument();
    expect(screen.getAllByText(/^Check this price/)).toHaveLength(4);
    expect(screen.getAllByText('= less than $0.01 per lb')).toHaveLength(1);
    expect(screen.queryByText(/\$0\.00/)).not.toBeInTheDocument();
  });

  it('keeps the open import and the Recent list when a later open fails', async () => {
    const importA = makeImportDetail('import-a', 'Supplier A', 'Product from A');
    const workspace = {
      vendors: [], products: [], links: [], aliases: [], evidence: [],
      imports: [makeImportSummary('import-a', 'Supplier A'), makeImportSummary('import-b', 'Supplier B')],
    };
    mockGetWorkspace.mockResolvedValue(workspace);
    mockGetImport.mockImplementation(async (id: string) => {
      if (id === 'import-a') return importA;
      throw new Error('import B unavailable');
    });

    renderSupplierPricing();
    fireEvent.click(await screen.findByRole('button', { name: /Supplier A/ }));
    expect(await screen.findAllByText('Product from A')).toHaveLength(2);

    // The import fetch fails: A stays open.
    fireEvent.click(screen.getByRole('button', { name: /Supplier B/ }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'import B unavailable'));
    expect(screen.getAllByText('Product from A')).toHaveLength(2);

    // The workspace fetch fails: A and the Recent list stay.
    mockGetWorkspace.mockRejectedValueOnce(new Error('workspace unavailable'));
    await waitFor(() => expect(screen.getByRole('button', { name: /Supplier B/ })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /Supplier B/ }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'workspace unavailable'));
    expect(screen.getAllByText('Product from A')).toHaveLength(2);
    await waitFor(() => expect(screen.getByRole('button', { name: /Supplier B/ })).toBeEnabled());
  });

  it('invalidates a pending import on refresh and reloads a same-ID status change', async () => {
    const importA = makeImportDetail('import-a', 'Supplier A', 'Product from A');
    const importBNeedsReview = makeImportDetail('import-b', 'Supplier B', 'Product from B');
    const importBApproved = makeImportDetail('import-b', 'Supplier B', 'Product from B', 'approved');
    const initialWorkspace = {
      vendors: [],
      products: [],
      links: [],
      imports: [
        makeImportSummary('import-a', 'Supplier A'),
        makeImportSummary('import-b', 'Supplier B'),
      ],
      aliases: [],
      evidence: [],
    };
    const withoutA = {
      ...initialWorkspace,
      imports: [makeImportSummary('import-b', 'Supplier B')],
    };
    const withBApproved = {
      ...initialWorkspace,
      imports: [makeImportSummary('import-b', 'Supplier B', 'approved')],
    };
    let resolveA!: (value: typeof importA) => void;
    const pendingA = new Promise<typeof importA>((resolve) => { resolveA = resolve; });
    let importBLoads = 0;
    // Page load, open A, Refresh, open B, Refresh: each open reloads the workspace too.
    mockGetWorkspace
      .mockResolvedValueOnce(initialWorkspace)
      .mockResolvedValueOnce(initialWorkspace)
      .mockResolvedValueOnce(withoutA)
      .mockResolvedValueOnce(withoutA)
      .mockResolvedValueOnce(withBApproved);
    mockGetImport.mockImplementation((id: string) => {
      if (id === 'import-a') return pendingA;
      importBLoads += 1;
      return Promise.resolve(importBLoads === 1 ? importBNeedsReview : importBApproved);
    });

    renderSupplierPricing();
    fireEvent.click(await screen.findByRole('button', { name: /Supplier A/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /Supplier A/ })).not.toBeInTheDocument());

    await act(async () => {
      resolveA(importA);
      await pendingA;
    });
    expect(screen.queryAllByText('Product from A')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: /Supplier B/ }));
    expect(await screen.findAllByText('Product from B')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Approve selected observations' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Approve selected observations' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Reject import' })).not.toBeInTheDocument();
    });
    expect(importBLoads).toBe(2);
    expect(screen.getAllByText('approved').length).toBeGreaterThan(0);
  });

  it('clears an already-populated workspace when the current refresh fails', async () => {
    const populated = {
      vendors: [{ id: 'vendor-1', name: 'Current vendor' }],
      products: [{ id: '11111111-1111-4111-8111-111111111111', product_name: 'Current Product', sku: 'CUR-1', inventory_unit: 'gallon' }],
      links: [], imports: [], aliases: [], evidence: [],
    };
    mockGetWorkspace.mockResolvedValueOnce(populated).mockRejectedValueOnce(new Error('metadata hydration failed'));

    renderSupplierPricing();
    fireEvent.click(await screen.findByRole('tab', { name: 'Comparison' }));
    const productSelect = screen.getByLabelText('Product');
    await waitFor(() => expect(productSelect).toHaveValue(populated.products[0].id));

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'metadata hydration failed'));
    expect(mockSentryCaptureException).toHaveBeenCalled();
    expect(productSelect).toHaveValue('');
    expect(screen.queryByRole('option', { name: /Current Product/ })).not.toBeInTheDocument();
  });

  it('preserves a refreshed workspace when only the current import review refetch fails', async () => {
    const workspace = {
      vendors: [{ id: 'vendor-1', name: 'Current vendor' }],
      products: [{ id: '11111111-1111-4111-8111-111111111111', product_name: 'Current Product', sku: 'CUR-1', inventory_unit: 'gallon' }],
      links: [],
      imports: [makeImportSummary('import-1', 'Current vendor')],
      aliases: [],
      evidence: [],
    };
    mockGetWorkspace.mockResolvedValue(workspace);
    mockGetImport
      .mockResolvedValueOnce(makeImportDetail('import-1', 'Current vendor', 'Current Product'))
      .mockRejectedValueOnce(new Error('review refetch unavailable'));

    renderSupplierPricing();
    fireEvent.click(await screen.findByRole('button', { name: /Current vendor/ }));
    expect(await screen.findByRole('button', { name: 'Approve selected observations' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'review refetch unavailable'));
    expect(mockSentryCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ extra: { context: 'refresh_supplier_price_import' } }),
    );
    expect(screen.queryByRole('button', { name: 'Approve selected observations' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Current vendor/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Comparison' }));
    const productSelect = screen.getByLabelText('Product');
    await waitFor(() => expect(productSelect).toHaveValue(workspace.products[0].id));
    expect(screen.getByRole('option', { name: /Current Product/ })).toBeInTheDocument();
  });

  it('ignores stale workspace completions after a newer refresh wins', async () => {
    const newest = {
      vendors: [],
      products: [{ id: '22222222-2222-4222-8222-222222222222', product_name: 'Newest Product', sku: 'NEW-1', inventory_unit: 'gallon' }],
      links: [], imports: [], aliases: [], evidence: [],
    };
    let resolveFirst!: (value: typeof newest) => void;
    const first = new Promise<typeof newest>((resolve) => { resolveFirst = resolve; });
    mockGetWorkspace.mockImplementationOnce(() => first).mockResolvedValueOnce(newest);

    renderSupplierPricing();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Comparison' }));
    expect(await screen.findByRole('option', { name: /Newest Product/ })).toBeInTheDocument();

    await act(async () => {
      resolveFirst({
        vendors: [],
        products: [{ id: '33333333-3333-4333-8333-333333333333', product_name: 'Stale Product', sku: 'OLD-1', inventory_unit: 'gallon' }],
        links: [], imports: [], aliases: [], evidence: [],
      });
      await first;
    });
    await waitFor(() => {
      expect(screen.queryByRole('option', { name: /Stale Product/ })).not.toBeInTheDocument();
      expect(screen.getByRole('option', { name: /Newest Product/ })).toBeInTheDocument();
    });
  });

  it('ignores a stale workspace failure after a newer refresh succeeds', async () => {
    let rejectFirst!: (reason?: unknown) => void;
    const first = new Promise<never>((_resolve, reject) => { rejectFirst = reject; });
    const newest = {
      vendors: [],
      products: [{ id: '66666666-6666-4666-8666-666666666666', product_name: 'Newest Product', sku: 'NEW-2', inventory_unit: 'gallon' }],
      links: [], imports: [], aliases: [], evidence: [],
    };
    mockGetWorkspace.mockImplementationOnce(() => first).mockResolvedValueOnce(newest);

    renderSupplierPricing();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Comparison' }));
    expect(await screen.findByRole('option', { name: /Newest Product/ })).toBeInTheDocument();

    await act(async () => {
      rejectFirst(new Error('stale hydration failure'));
      await first.catch(() => undefined);
    });
    await waitFor(() => {
      expect(mockToast).not.toHaveBeenCalledWith('error', 'stale hydration failure');
      expect(mockSentryCaptureException).not.toHaveBeenCalled();
      expect(screen.getByRole('option', { name: /Newest Product/ })).toBeInTheDocument();
    });
  });

  it('replaces selections that no longer belong to a successful refreshed workspace', async () => {
    const initial = {
      vendors: [{ id: 'vendor-old', name: 'Old vendor' }],
      products: [{ id: '44444444-4444-4444-8444-444444444444', product_name: 'Old Product', sku: 'OLD-1', inventory_unit: 'gallon' }],
      links: [], imports: [], aliases: [], evidence: [],
    };
    const refreshed = {
      vendors: [{ id: 'vendor-new', name: 'New vendor' }],
      products: [{ id: '55555555-5555-4555-8555-555555555555', product_name: 'New Product', sku: 'NEW-1', inventory_unit: 'gallon' }],
      links: [], imports: [], aliases: [], evidence: [],
    };
    mockGetWorkspace.mockResolvedValueOnce(initial).mockResolvedValueOnce(refreshed);

    renderSupplierPricing();
    fireEvent.click(await screen.findByRole('tab', { name: 'Comparison' }));
    const productSelect = screen.getByLabelText('Product');
    await waitFor(() => expect(productSelect).toHaveValue(initial.products[0].id));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(productSelect).toHaveValue(refreshed.products[0].id));
  });

  it('loads cost basis exactly once for the final reconciled Product after refresh', async () => {
    const initial = {
      vendors: [],
      products: [{ id: 'basis-old', product_name: 'Old Basis Product', sku: 'BASIS-OLD', inventory_unit: 'gallon' }],
      links: [], imports: [], aliases: [], evidence: [],
    };
    const refreshed = {
      vendors: [],
      products: [{ id: 'basis-new', product_name: 'New Basis Product', sku: 'BASIS-NEW', inventory_unit: 'gallon' }],
      links: [], imports: [], aliases: [], evidence: [],
    };
    mockGetWorkspace.mockResolvedValueOnce(initial).mockResolvedValueOnce(refreshed);

    renderSupplierPricing();
    await waitFor(() => expect(mockGetBasisWorkspace).toHaveBeenCalledWith('basis-old'));
    mockGetBasisWorkspace.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(mockGetBasisWorkspace).toHaveBeenCalledWith('basis-new'));
    expect(mockGetBasisWorkspace).toHaveBeenCalledTimes(1);
    expect(mockGetBasisWorkspace).not.toHaveBeenCalledWith('basis-old');
  });

  it('reconciles every stale vendor/product/link form ID before a refreshed workspace can submit it', async () => {
    const oldWorkspace = {
      vendors: [{ id: 'vendor-old', name: 'Old vendor' }],
      products: [{ id: '77777777-7777-4777-8777-777777777777', product_name: 'Old Product', sku: 'OLD-1', inventory_unit: 'gallon' }],
      links: [{
        id: 'link-old', product_id: '77777777-7777-4777-8777-777777777777', product_name: 'Old Product',
        vendor_id: 'vendor-old', vendor_name: 'Old vendor', supplier_sku: 'OLD-SKU', supplier_product_name: 'Old Product',
        supplier_uom: 'case', supplier_pack_description: null, inventory_units_per_supplier_unit: 1,
        conversion_unit: 'gallon', comparison_status: 'comparable' as const, comparison_note: null,
        link_status: 'confirmed' as const, is_reusable: true, is_preferred: false, is_active: true,
      }],
      imports: [], aliases: [], evidence: [],
    };
    const refreshedWorkspace = {
      vendors: [{ id: 'vendor-new', name: 'New vendor' }],
      products: [{ id: '88888888-8888-4888-8888-888888888888', product_name: 'New Product', sku: 'NEW-1', inventory_unit: 'gallon' }],
      links: [], imports: [], aliases: [], evidence: [],
    };
    mockGetWorkspace.mockResolvedValueOnce(oldWorkspace).mockResolvedValueOnce(refreshedWorkspace);

    renderSupplierPricing();
    await screen.findByRole('option', { name: /Old Product/ });
    fireEvent.change(screen.getByLabelText('Linked Product'), { target: { value: 'link-old' } });
    fireEvent.change(screen.getByLabelText('Quoted cost (dollars)'), { target: { value: '12.50' } });

    fireEvent.click(screen.getByRole('tab', { name: /Product links/ }));
    fireEvent.change(screen.getByLabelText('Product'), { target: { value: oldWorkspace.products[0].id } });
    fireEvent.change(screen.getByLabelText('Supplier'), { target: { value: 'vendor-old' } });
    fireEvent.change(screen.getByLabelText('Supplier SKU'), { target: { value: 'OLD-SKU' } });

    fireEvent.click(screen.getByRole('tab', { name: /Vendor aliases/ }));
    fireEvent.change(screen.getByLabelText('Alias spelling'), { target: { value: 'Old alias' } });
    fireEvent.change(screen.getByLabelText('Proposed canonical vendor'), { target: { value: 'vendor-old' } });

    mockUpsertProductSupplierLink.mockClear();
    mockStageSupplierPriceImport.mockClear();
    mockStageVendorAlias.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.getByLabelText('Proposed canonical vendor')).toHaveValue(''));

    fireEvent.click(screen.getByRole('tab', { name: /Product links/ }));
    expect(screen.getByLabelText('Product')).toHaveValue('');
    expect(screen.getByLabelText('Supplier')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Save confirmed link' }));
    expect(mockUpsertProductSupplierLink).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('tab', { name: 'Quote review' }));
    expect(screen.getByLabelText('Linked Product')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Stage quick quote' }));
    expect(mockStageSupplierPriceImport).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('tab', { name: /Vendor aliases/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Stage for review' }));
    expect(mockStageVendorAlias).not.toHaveBeenCalled();
  });

  it('removes a Quick Quote link when its Product disappears but the link remains', async () => {
    const product = {
      id: '99999999-9999-4999-8999-999999999999',
      product_name: 'Duplicate Name',
      sku: 'EXACT-SKU',
      inventory_unit: 'gallon',
    };
    const link = {
      id: 'link-still-returned',
      product_id: product.id,
      product_name: product.product_name,
      vendor_id: 'vendor-1',
      vendor_name: 'Supplier One',
      supplier_sku: 'SUP-1',
      supplier_product_name: product.product_name,
      supplier_uom: 'case',
      supplier_pack_description: null,
      inventory_units_per_supplier_unit: 1,
      conversion_unit: 'gallon',
      comparison_status: 'comparable' as const,
      comparison_note: null,
      link_status: 'confirmed' as const,
      is_reusable: true,
      is_preferred: false,
      is_active: true,
    };
    const initial = {
      vendors: [{ id: 'vendor-1', name: 'Supplier One' }],
      products: [product],
      links: [link],
      imports: [], aliases: [], evidence: [],
    };
    const refreshed = {
      ...initial,
      products: [],
      links: [link],
    };
    mockGetWorkspace.mockResolvedValueOnce(initial).mockResolvedValueOnce(refreshed);

    renderSupplierPricing();
    const linkedProduct = await chooseQuickQuoteLink(link.id);
    expect(screen.getByRole('option', { name: /SKU: EXACT-SKU.*Supplier SKU: SUP-1/ })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Quoted cost (dollars)'), { target: { value: '12.50' } });

    mockStageSupplierPriceImport.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(linkedProduct).toHaveValue(''));
    expect(screen.queryByRole('option', { name: /EXACT-SKU/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Stage quick quote' }));
    expect(mockStageSupplierPriceImport).not.toHaveBeenCalled();
  });

  it('blocks Quick Quote staging while a refresh that removes its Product is unresolved', async () => {
    const product = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      product_name: 'Refresh Race Product',
      sku: 'RACE-SKU',
      inventory_unit: 'gallon',
    };
    const link = {
      id: 'link-refresh-race',
      product_id: product.id,
      product_name: product.product_name,
      vendor_id: 'vendor-1',
      vendor_name: 'Supplier One',
      supplier_sku: 'RACE-SUP',
      supplier_product_name: product.product_name,
      supplier_uom: 'case',
      supplier_pack_description: null,
      inventory_units_per_supplier_unit: 1,
      conversion_unit: 'gallon',
      comparison_status: 'comparable' as const,
      comparison_note: null,
      link_status: 'confirmed' as const,
      is_reusable: true,
      is_preferred: false,
      is_active: true,
    };
    const initial = {
      vendors: [{ id: 'vendor-1', name: 'Supplier One' }],
      products: [product],
      links: [link],
      imports: [], aliases: [], evidence: [],
    };
    const refreshed = { ...initial, products: [], links: [link] };
    let resolveRefresh: ((workspace: typeof refreshed) => void) | undefined;
    const pendingRefresh = new Promise<typeof refreshed>((resolve) => {
      resolveRefresh = resolve;
    });
    mockGetWorkspace.mockResolvedValueOnce(initial).mockReturnValueOnce(pendingRefresh);

    renderSupplierPricing();
    const linkedProduct = await chooseQuickQuoteLink(link.id);
    fireEvent.change(screen.getByLabelText('Quoted cost (dollars)'), { target: { value: '12.50' } });

    mockStageSupplierPriceImport.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    const stageButton = screen.getByRole('button', { name: 'Stage quick quote' });
    expect(stageButton).toBeDisabled();
    fireEvent.click(stageButton);
    expect(mockStageSupplierPriceImport).not.toHaveBeenCalled();

    await act(async () => {
      resolveRefresh?.(refreshed);
      await pendingRefresh;
    });
    await waitFor(() => expect(linkedProduct).toHaveValue(''));
    expect(stageButton).toBeEnabled();
    expect(mockStageSupplierPriceImport).not.toHaveBeenCalled();
  });

  it('cancels Quick Quote staging when Refresh removes its Product during PDF upload', async () => {
    const product = {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      product_name: 'Upload Race Product',
      sku: 'UPLOAD-RACE',
      inventory_unit: 'gallon',
    };
    const link = {
      id: 'link-upload-race',
      product_id: product.id,
      product_name: product.product_name,
      vendor_id: 'vendor-1',
      vendor_name: 'Supplier One',
      supplier_sku: 'UPLOAD-SUP',
      supplier_product_name: product.product_name,
      supplier_uom: 'case',
      supplier_pack_description: null,
      inventory_units_per_supplier_unit: 1,
      conversion_unit: 'gallon',
      comparison_status: 'comparable' as const,
      comparison_note: null,
      link_status: 'confirmed' as const,
      is_reusable: true,
      is_preferred: false,
      is_active: true,
    };
    const initial = {
      vendors: [{ id: 'vendor-1', name: 'Supplier One' }],
      products: [product],
      links: [link],
      imports: [], aliases: [], evidence: [],
    };
    const refreshed = { ...initial, products: [], links: [link] };
    let resolveUpload!: (path: string) => void;
    const pendingUpload = new Promise<string>((resolve) => { resolveUpload = resolve; });
    mockGetWorkspace.mockResolvedValueOnce(initial).mockResolvedValueOnce(refreshed);
    mockUploadSupplierSourcePdf.mockReturnValueOnce(pendingUpload);

    const { container } = renderSupplierPricing();
    const linkedProduct = await chooseQuickQuoteLink(link.id);
    fireEvent.change(screen.getByLabelText('Quoted cost (dollars)'), { target: { value: '12.50' } });
    const pdfInput = container.querySelector<HTMLInputElement>('input[accept*="application/pdf"]');
    expect(pdfInput).not.toBeNull();
    fireEvent.change(pdfInput!, {
      target: { files: [new File(['pdf'], 'supplier-quote.pdf', { type: 'application/pdf' })] },
    });

    mockStageSupplierPriceImport.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Stage quick quote' }));
    await waitFor(() => expect(mockUploadSupplierSourcePdf).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(linkedProduct).toHaveValue(''));

    await act(async () => {
      resolveUpload('supplier-evidence/upload-race.pdf');
      await pendingUpload;
    });
    expect(mockStageSupplierPriceImport).not.toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledWith(
      'error',
      'Supplier pricing changed while the PDF was uploading. Choose a current link and try again.',
    );
  });

  it('cancels Quick Quote staging when the selected exact Product changes during PDF upload', async () => {
    const firstProduct = {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      product_name: 'Sibling Product',
      sku: 'SIBLING-A',
      inventory_unit: 'gallon',
    };
    const secondProduct = {
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      product_name: 'Sibling Product',
      sku: 'SIBLING-B',
      inventory_unit: 'gallon',
    };
    const makeLink = (id: string, product: typeof firstProduct) => ({
      id,
      product_id: product.id,
      product_name: product.product_name,
      vendor_id: 'vendor-1',
      vendor_name: 'Supplier One',
      supplier_sku: `SUP-${product.sku}`,
      supplier_product_name: product.product_name,
      supplier_uom: 'case',
      supplier_pack_description: null,
      inventory_units_per_supplier_unit: 1,
      conversion_unit: 'gallon',
      comparison_status: 'comparable' as const,
      comparison_note: null,
      link_status: 'confirmed' as const,
      is_reusable: true,
      is_preferred: false,
      is_active: true,
    });
    const firstLink = makeLink('link-sibling-a', firstProduct);
    const secondLink = makeLink('link-sibling-b', secondProduct);
    let resolveUpload!: (path: string) => void;
    const pendingUpload = new Promise<string>((resolve) => { resolveUpload = resolve; });
    mockGetWorkspace.mockResolvedValue({
      vendors: [{ id: 'vendor-1', name: 'Supplier One' }],
      products: [firstProduct, secondProduct],
      links: [firstLink, secondLink],
      imports: [], aliases: [], evidence: [],
    });
    mockUploadSupplierSourcePdf.mockReturnValueOnce(pendingUpload);

    const { container } = renderSupplierPricing();
    const linkedProduct = await chooseQuickQuoteLink(firstLink.id);
    fireEvent.change(screen.getByLabelText('Quoted cost (dollars)'), { target: { value: '12.50' } });
    const pdfInput = container.querySelector<HTMLInputElement>('input[accept*="application/pdf"]');
    expect(pdfInput).not.toBeNull();
    fireEvent.change(pdfInput!, {
      target: { files: [new File(['pdf'], 'supplier-quote.pdf', { type: 'application/pdf' })] },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Stage quick quote' }));
    await waitFor(() => expect(mockUploadSupplierSourcePdf).toHaveBeenCalledTimes(1));
    fireEvent.change(linkedProduct, { target: { value: secondLink.id } });
    expect(linkedProduct).toHaveValue(secondLink.id);

    await act(async () => {
      resolveUpload('supplier-evidence/local-intent-race.pdf');
      await pendingUpload;
    });

    expect(mockStageSupplierPriceImport).not.toHaveBeenCalled();
    expect(linkedProduct).toHaveValue(secondLink.id);
    expect(mockToast).toHaveBeenCalledWith(
      'error',
      'Quick quote details changed while the PDF was uploading. Review the current details and stage again.',
    );
  });

  it('never reuses an older PDF path after the selected PDF changes during upload', async () => {
    const product = {
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      product_name: 'PDF Identity Product',
      sku: 'PDF-IDENTITY',
      inventory_unit: 'gallon',
    };
    const link = {
      id: 'link-pdf-identity',
      product_id: product.id,
      product_name: product.product_name,
      vendor_id: 'vendor-1',
      vendor_name: 'Supplier One',
      supplier_sku: 'PDF-SUP',
      supplier_product_name: product.product_name,
      supplier_uom: 'case',
      supplier_pack_description: null,
      inventory_units_per_supplier_unit: 1,
      conversion_unit: 'gallon',
      comparison_status: 'comparable' as const,
      comparison_note: null,
      link_status: 'confirmed' as const,
      is_reusable: true,
      is_preferred: false,
      is_active: true,
    };
    const workspace = {
      vendors: [{ id: 'vendor-1', name: 'Supplier One' }],
      products: [product],
      links: [link],
      imports: [], aliases: [], evidence: [],
    };
    let resolveFirstUpload!: (path: string) => void;
    const firstUpload = new Promise<string>((resolve) => { resolveFirstUpload = resolve; });
    mockGetWorkspace.mockResolvedValue(workspace);
    mockUploadSupplierSourcePdf
      .mockReturnValueOnce(firstUpload)
      .mockResolvedValueOnce('supplier-evidence/b.pdf');
    mockStageSupplierPriceImport.mockResolvedValue(
      makeImportDetail('pdf-identity', 'Supplier One', product.product_name),
    );

    const { container } = renderSupplierPricing();
    await chooseQuickQuoteLink(link.id);
    fireEvent.change(screen.getByLabelText('Quoted cost (dollars)'), { target: { value: '12.50' } });
    const pdfInput = container.querySelector<HTMLInputElement>('input[accept*="application/pdf"]');
    expect(pdfInput).not.toBeNull();
    const firstPdf = new File(['a'], 'A.pdf', { type: 'application/pdf' });
    const secondPdf = new File(['b'], 'B.pdf', { type: 'application/pdf' });
    fireEvent.change(pdfInput!, { target: { files: [firstPdf] } });

    fireEvent.click(screen.getByRole('button', { name: 'Stage quick quote' }));
    await waitFor(() => expect(mockUploadSupplierSourcePdf).toHaveBeenCalledWith(firstPdf, 'actor-1'));
    fireEvent.change(pdfInput!, { target: { files: [secondPdf] } });

    await act(async () => {
      resolveFirstUpload('supplier-evidence/a.pdf');
      await firstUpload;
    });
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error',
      'The source PDF changed while it was uploading. Stage again with the current PDF.',
    ));
    expect(mockStageSupplierPriceImport).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Stage quick quote' }));
    await waitFor(() => expect(mockStageSupplierPriceImport).toHaveBeenCalledTimes(1));
    expect(mockUploadSupplierSourcePdf).toHaveBeenNthCalledWith(2, secondPdf, 'actor-1');
    expect(mockStageSupplierPriceImport).toHaveBeenCalledWith(expect.objectContaining({
      sourceDocumentPath: 'supplier-evidence/b.pdf',
      sourceDocumentName: 'B.pdf',
      sourceDocumentMime: 'application/pdf',
    }));
  });

  it('routes comparable supplier evidence to the single-Product governed flow', async () => {
    mockGetWorkspace.mockResolvedValue({
      vendors: [{ id: 'vendor-1', name: 'The Andersons' }],
      products: [{ id: 'product-1', product_name: 'Atrazine', sku: 'A-1', inventory_unit: 'gallon' }],
      links: [], imports: [], aliases: [], evidence: [],
    });
    mockGetBasisWorkspace.mockResolvedValue({
      enabled: true,
      product: {
        id: 'product-1', product_name: 'Atrazine', sku: 'A-1', pricing_version: 7,
        current_cost_cents: 10_000n, tier1_margin_percent: '20',
        tier2_margin_percent: '15', tier3_margin_percent: '10',
      },
      current_basis: {
        id: 'basis-1', basis_type: 'manual_override', cost_cents: 10_000n,
        supplier_price_observation_id: null, purchase_order_item_id: null,
        selection_source: 'migration_baseline', reason: 'Baseline',
        selected_at: '2026-07-21T12:00:00Z',
      },
      supplier_candidates: [{
        supplier_price_observation_id: 'observation-1', vendor_id: 'vendor-1',
        vendor_name: 'The Andersons', quoted_package_cost_cents: 60_000n,
        normalized_cost_cents: 12_000n, effective_from: '2026-07-21', price_kind: 'quote',
      }],
      purchase_candidates: [],
    });
    mockPreviewPricing.mockResolvedValue({
      change_set_id: 'change-1', request_fingerprint: 'fingerprint-1',
      source: 'product_page', status: 'previewed', expires_at: '2026-07-21T14:00:00Z',
      submitted_row_count: 1, ready_count: 1, unchanged_count: 0,
      conflict_count: 0, invalid_count: 0, apply_allowed: true, rows: [],
    });

    renderSupplierPricing();
    fireEvent.click(await screen.findByRole('tab', { name: 'Comparison' }));
    expect(await screen.findByText('The Andersons')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Product cost-basis flow' }))
      .toHaveAttribute('href', '/products/product-1');
    expect(screen.queryByRole('button', { name: 'Preview as cost basis' })).not.toBeInTheDocument();
    expect(mockPreviewPricing).not.toHaveBeenCalled();
  });

  it('keeps multiple supplier candidates read-only in the comparison workspace', async () => {
    mockGetWorkspace.mockResolvedValue({
      vendors: [],
      products: [{ id: 'product-1', product_name: 'Atrazine', sku: 'A-1', inventory_unit: 'gallon' }],
      links: [], imports: [], aliases: [], evidence: [],
    });
    mockGetBasisWorkspace.mockResolvedValue({
      enabled: true,
      product: {
        id: 'product-1', product_name: 'Atrazine', sku: 'A-1', pricing_version: 7,
        current_cost_cents: 10_000n, tier1_margin_percent: '20',
        tier2_margin_percent: '15', tier3_margin_percent: '10',
      },
      current_basis: null,
      supplier_candidates: [
        {
          supplier_price_observation_id: 'observation-1', vendor_id: 'vendor-1',
          vendor_name: 'First supplier', quoted_package_cost_cents: 60_000n,
          normalized_cost_cents: 12_000n, effective_from: '2026-07-21', price_kind: 'quote',
        },
        {
          supplier_price_observation_id: 'observation-2', vendor_id: 'vendor-2',
          vendor_name: 'Second supplier', quoted_package_cost_cents: 65_000n,
          normalized_cost_cents: 13_000n, effective_from: '2026-07-21', price_kind: 'quote',
        },
      ],
      purchase_candidates: [],
    });
    mockPreviewPricing
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValueOnce({
        change_set_id: 'change-2', request_fingerprint: 'fingerprint-2',
        source: 'product_page', status: 'previewed', expires_at: '2026-07-21T14:00:00Z',
        submitted_row_count: 1, ready_count: 1, unchanged_count: 0,
        conflict_count: 0, invalid_count: 0, apply_allowed: true, rows: [],
      });

    renderSupplierPricing();
    fireEvent.click(await screen.findByRole('tab', { name: 'Comparison' }));
    expect(await screen.findByText('First supplier')).toBeInTheDocument();
    expect(screen.getByText('Second supplier')).toBeInTheDocument();
    expect(screen.getAllByText('Select from Product Detail')).toHaveLength(2);
    expect(mockPreviewPricing).not.toHaveBeenCalled();
  });

  it('labels a received PO candidate without claiming it was paid or applying from comparison', async () => {
    mockGetWorkspace.mockResolvedValue({
      vendors: [],
      products: [{ id: 'product-1', product_name: 'Atrazine', sku: 'A-1', inventory_unit: 'gallon' }],
      links: [], imports: [], aliases: [], evidence: [],
    });
    mockGetBasisWorkspace.mockResolvedValue({
      enabled: true,
      product: {
        id: 'product-1', product_name: 'Atrazine', sku: 'A-1', pricing_version: 7,
        current_cost_cents: 10_000n, tier1_margin_percent: '20',
        tier2_margin_percent: '15', tier3_margin_percent: '10',
      },
      current_basis: null,
      supplier_candidates: [],
      purchase_candidates: [{
        purchase_order_item_id: 'po-item-1', purchase_order_id: 'po-1',
        po_number: 'PO-10', vendor_name: 'The Andersons',
        normalized_cost_cents: 12_000n, purchased_at: '2026-07-21T12:00:00Z',
      }],
    });
    mockPreviewPricing.mockResolvedValue({
      change_set_id: 'change-po', request_fingerprint: 'fingerprint-po',
      source: 'product_page', status: 'previewed', expires_at: '2026-07-21T14:00:00Z',
      submitted_row_count: 1, ready_count: 1, unchanged_count: 0,
      conflict_count: 0, invalid_count: 0, apply_allowed: true, rows: [],
    });

    renderSupplierPricing();
    fireEvent.click(await screen.findByRole('tab', { name: 'Comparison' }));

    expect(await screen.findByText('Normalized received cost: $120.00')).toBeInTheDocument();
    expect(screen.queryByText(/paid/i)).not.toBeInTheDocument();
    expect(screen.getByText('Select from Product Detail')).toBeInTheDocument();
    expect(mockPreviewPricing).not.toHaveBeenCalled();
  });

  it('discards stale cost-basis loads and clears actions when the Product selection is cleared', async () => {
    mockGetWorkspace.mockResolvedValue({
      vendors: [],
      products: [
        { id: 'product-1', product_name: 'Atrazine', sku: 'A-1', inventory_unit: 'gallon' },
        { id: 'product-2', product_name: 'Glyphosate', sku: 'G-1', inventory_unit: 'gallon' },
      ],
      links: [], imports: [], aliases: [], evidence: [],
    });

    let resolveFirst!: (value: Awaited<ReturnType<typeof mockGetBasisWorkspace>>) => void;
    let resolveSecond!: (value: Awaited<ReturnType<typeof mockGetBasisWorkspace>>) => void;
    const first = new Promise((resolve) => { resolveFirst = resolve; });
    const second = new Promise((resolve) => { resolveSecond = resolve; });
    mockGetBasisWorkspace.mockImplementation((productId: string) => (
      productId === 'product-1' ? first : second
    ));

    const workspaceFor = (productId: string, productName: string, vendorName: string) => ({
      enabled: true,
      product: {
        id: productId, product_name: productName, sku: null, pricing_version: 1,
        current_cost_cents: 10_000n, tier1_margin_percent: '20',
        tier2_margin_percent: '15', tier3_margin_percent: '10',
      },
      current_basis: null,
      supplier_candidates: [{
        supplier_price_observation_id: `observation-${productId}`,
        vendor_id: `vendor-${productId}`, vendor_name: vendorName,
        quoted_package_cost_cents: 12_000n, normalized_cost_cents: 12_000n,
        effective_from: '2026-07-21', price_kind: 'quote',
      }],
      purchase_candidates: [],
    });

    renderSupplierPricing();
    fireEvent.click(await screen.findByRole('tab', { name: 'Comparison' }));
    await waitFor(() => expect(mockGetBasisWorkspace).toHaveBeenCalledWith('product-1'));

    const productSelect = screen.getByLabelText('Product');
    fireEvent.change(productSelect, { target: { value: 'product-2' } });
    await waitFor(() => expect(mockGetBasisWorkspace).toHaveBeenCalledWith('product-2'));

    act(() => {
      resolveSecond(workspaceFor('product-2', 'Glyphosate', 'Current supplier'));
    });
    expect(await screen.findByText('Current supplier')).toBeInTheDocument();

    act(() => {
      resolveFirst(workspaceFor('product-1', 'Atrazine', 'Stale supplier'));
    });
    expect(screen.queryByText('Stale supplier')).not.toBeInTheDocument();
    expect(screen.getByText('Current supplier')).toBeInTheDocument();

    fireEvent.change(productSelect, { target: { value: '' } });
    expect(screen.queryByText('Current supplier')).not.toBeInTheDocument();
    expect(screen.getByText('Choose a Product to load its selected cost basis.')).toBeInTheDocument();
  });

  it('updates the Product-detail destination when the selected Product changes', async () => {
    mockGetWorkspace.mockResolvedValue({
      vendors: [],
      products: [
        { id: 'product-1', product_name: 'Atrazine', sku: 'A-1', inventory_unit: 'gallon' },
        { id: 'product-2', product_name: 'Glyphosate', sku: 'G-1', inventory_unit: 'gallon' },
      ],
      links: [], imports: [], aliases: [], evidence: [],
    });
    mockGetBasisWorkspace.mockImplementation(async (productId: string) => ({
      enabled: true,
      product: {
        id: productId, product_name: productId === 'product-1' ? 'Atrazine' : 'Glyphosate',
        sku: null, pricing_version: 1, current_cost_cents: 10_000n,
        tier1_margin_percent: '20', tier2_margin_percent: '15', tier3_margin_percent: '10',
      },
      current_basis: null,
      supplier_candidates: productId === 'product-1' ? [{
        supplier_price_observation_id: 'observation-1', vendor_id: 'vendor-1',
        vendor_name: 'Pending supplier', quoted_package_cost_cents: 12_000n,
        normalized_cost_cents: 12_000n, effective_from: '2026-07-21', price_kind: 'quote',
      }] : [],
      purchase_candidates: [],
    }));
    renderSupplierPricing();
    fireEvent.click(await screen.findByRole('tab', { name: 'Comparison' }));
    expect(await screen.findByRole('link', { name: 'Open Product cost-basis flow' }))
      .toHaveAttribute('href', '/products/product-1');

    fireEvent.change(screen.getByLabelText('Product'), { target: { value: 'product-2' } });
    await waitFor(() => expect(mockGetBasisWorkspace).toHaveBeenCalledWith('product-2'));
    expect(await screen.findByRole('link', { name: 'Open Product cost-basis flow' }))
      .toHaveAttribute('href', '/products/product-2');
    expect(mockPreviewPricing).not.toHaveBeenCalled();
  });
});
