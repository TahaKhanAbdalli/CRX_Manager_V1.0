/**
 * BlendTicketDetail.test.tsx — Phase 1 (2026-04-29)
 *
 * Phase 1 changed the return shape of create_invoice_from_blend_ticket from
 * a bare uuid to a jsonb object: { invoice_ids: string[], invoice_group_id: string | null }.
 * The page in src/pages/BlendTicketDetail.tsx now destructures the result and
 * navigates to invoice_ids[0]. These tests pin that contract.
 *
 * The page is large (1688 lines) and loads via a Promise.all of 8 supabase
 * queries on mount, so we use the same buildChain helper as InvoiceDetail.test.tsx
 * to make every table query resolve generically. The full E2E spec covers the
 * actual create-invoice → navigate flow with real data.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter, Route, RouterProvider, Routes, createMemoryRouter } from 'react-router-dom';

const { mockFrom, mockRpc, mockToast, mockNavigate, mockStorageFrom, mockCreateSignedUrl, mockInvoke, mockResetKey, mockResetKeyFor } = vi.hoisted(() => ({
  mockResetKey: vi.fn(),
  mockResetKeyFor: vi.fn(),
  mockFrom: vi.fn(),
  mockRpc: vi.fn().mockResolvedValue({ data: null, error: null }),
  mockToast: vi.fn(),
  mockNavigate: vi.fn(),
  mockCreateSignedUrl: vi.fn(),
  mockStorageFrom: vi.fn(),
  mockInvoke: vi.fn(),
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

vi.mock('../lib/db', async () => {
  const actual = await vi.importActual<typeof import('../lib/db')>('../lib/db');
  return {
    supabase: { from: mockFrom, rpc: mockRpc, storage: { from: mockStorageFrom }, functions: { invoke: mockInvoke } },
    checkMutationResult: vi.fn(),
    assertRpcResult: vi.fn((d) => d),
    sanitizeError: vi.fn((e: unknown) => (e as Error)?.message || 'Error'),
    // The real token matchers: the page and lib/blendTicketPricing read refusals through them.
    hasRpcCode: actual.hasRpcCode,
    rpcCodeDetail: actual.rpcCodeDetail,
    RpcErrorCodes: actual.RpcErrorCodes,
  };
});

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ profile: { id: 'user-1', role: 'admin', full_name: 'Test Admin' }, role: 'admin' }),
}));

vi.mock('../components/ui/Toast', () => ({
  useToast: () => ({ toast: mockToast }),
}));

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return { ...actual, useNavigate: () => mockNavigate };
});

vi.mock('../hooks/useIdempotencyKey', () => ({
  useIdempotencyKey: () => ({
    getKey: () => 'test-idem-key',
    getKeyFor: (scope: string) => `test-idem-key:${scope}`,
    resetKeyFor: mockResetKeyFor,
    resetKey: mockResetKey,
  }),
}));

vi.mock('../hooks/usePageMeta', () => ({ usePageMeta: () => {} }));
vi.mock('../hooks/useUnsavedChanges', () => ({
  useUnsavedChanges: () => ({ state: 'unblocked', reset: vi.fn(), proceed: vi.fn() }),
}));
vi.mock('../hooks/useOCRThresholds', () => ({ useOCRThresholds: () => ({}) }));
vi.mock('../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));
vi.mock('../lib/activityLogger', () => ({ logActivity: vi.fn() }));
vi.mock('../lib/criticalAction', () => {
  class CriticalActionHandledError extends Error {}
  return {
    CriticalActionHandledError,
    // Mirrors the real helper's outcome reporting: success toast, handled errors silent,
    // anything else an error toast.
    runCriticalAction: async ({ action, setLoading, toast, successMessage, onSuccess }: {
      action: () => Promise<void>;
      setLoading?: (v: boolean) => void;
      toast?: (type: string, message: string) => void;
      successMessage?: string;
      onSuccess?: () => void;
    }) => {
      setLoading?.(true);
      try {
        await action();
        if (successMessage) toast?.('success', successMessage);
        onSuccess?.();
      } catch (err) {
        if (err instanceof CriticalActionHandledError || (err instanceof Error && err.name === 'BelowCostApprovalHandledError')) return;
        toast?.('error', (err as Error)?.message || 'Error');
      } finally { setLoading?.(false); }
    },
  };
});
vi.mock('../lib/blendMathValidator', () => ({ validateBlendMath: () => [] }));
vi.mock('../lib/dateUtils', () => ({ localToday: () => '2026-04-29' }));

import { BlendTicketDetail } from './BlendTicketDetail';
import { BelowCostApprovalProvider } from '../contexts/BelowCostApprovalContext';

function renderTicket(id = 'tk-1') {
  return render(
    <MemoryRouter initialEntries={[`/blend-tickets/${id}`]}>
      <Routes>
        <Route path="/blend-tickets/:id" element={<BlendTicketDetail />} />
      </Routes>
    </MemoryRouter>,
  );
}

// The page starts counting edits as unsaved one animation frame after a load finishes. An edit made
// before that frame is treated as part of the load, so the unsaved lock never engages. On a busy
// machine the frame lands late and the edit slips in first. Frames run in order, so waiting for one
// of our own guarantees the page's frame has already run.
async function waitForEditTracking() {
  await act(async () => { await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))); });
}

const baseTicket = {
  id: 'tk-1',
  ticket_number: 'BT-2001',
  ticket_date: '2026-04-29',
  customer_id: 'cust-1',
  application_service_id: 'svc-1',
  status: 'completed',
  review_status: 'approved',
  payment_status: 'unbilled',
  order_link_status: 'unlinked',
  job_id: null,
  total_acres: 50,
  field_id: null,
  notes: '',
  updated_at: '2026-04-29T12:00:00.000Z',
  uploader: { id: 'u', full_name: 'Op' },
  reviewer: null,
  customer: { id: 'cust-1', farm_name: 'Farm Alpha' },
  field: null,
  salesman: null,
};

const baseProduct = {
  id: '11111111-1111-4111-8111-111111111111',
  blend_ticket_id: 'tk-1',
  product_id: null,
  product_name: 'Existing product',
  quantity: 1,
  unit: 'gal',
  lot_number: null,
  sequence_order: 1,
  confidence_score: 100,
  manually_corrected: true,
  rate_per_acre: 1,
  rate_per_acre_unit: 'gal/ac',
  unit_cost_cents: null,
  unit_price_cents: null,
  created_at: '2026-04-29T12:00:00.000Z',
};

const unitConversions = [
  { id: 'u-oz', unit: 'oz', factor_oz: 1, unit_type: 'liquid', notes: null },
  { id: 'u-gal', unit: 'Gal', factor_oz: 128, unit_type: 'liquid', notes: null },
  { id: 'u-lb', unit: 'Lb', factor_oz: 16, unit_type: 'dry', notes: null },
  { id: 'u-ea', unit: 'Ea', factor_oz: 1, unit_type: 'both', notes: null },
];

describe('BlendTicketDetail — Phase 1 contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRpc.mockResolvedValue({ data: null, error: null });
    mockCreateSignedUrl.mockResolvedValue({ data: { signedUrl: 'http://test/signed' }, error: null });
    mockStorageFrom.mockReturnValue({ createSignedUrl: mockCreateSignedUrl });
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') {
        return buildChain({ data: baseTicket, error: null });
      }
      // Live `unit_conversions` is never empty, and the save guard now treats an
      // empty list as "the picker could not offer a unit". Returning [] here made
      // the default harness look like a failed fetch to every save test.
      if (table === 'unit_conversions') return buildChain({ data: unitConversions, error: null });
      return buildChain({ data: [], error: null });
    });
  });

  it('keeps a saved service distinct from None and retries without replacing a note', async () => {
    const defaults = mockFrom.getMockImplementation()!;
    let serviceReads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table !== 'application_services') return defaults(table);
      serviceReads += 1;
      return buildChain(serviceReads === 1
        ? { data: null, error: { message: 'service read failed' } }
        : { data: [{ id: 'svc-1', name: 'Ground application', vehicle_id: null }], error: null });
    });
    renderTicket();

    expect(await screen.findByText('Application services could not be loaded.')).toBeInTheDocument();
    const service = screen.getByRole('combobox', { name: 'Application Service' });
    expect(service).toBeDisabled();
    expect(service).toHaveValue('svc-1');
    await waitForEditTracking();
    const notes = screen.getByPlaceholderText('Add notes...');
    fireEvent.change(notes, { target: { value: 'Draft stays during retry' } });

    fireEvent.click(screen.getByRole('button', { name: 'Retry application services' }));
    await waitFor(() => expect(service).toBeEnabled());
    expect(service).toHaveValue('svc-1');
    expect(service).toHaveTextContent('Ground application');
    expect(notes).toHaveValue('Draft stays during retry');
    expect(serviceReads).toBe(2);
  });

  it('keeps the complete displayed ticket when a later field read fails on refresh', async () => {
    let refreshing = false;
    mockInvoke.mockImplementation(async () => {
      refreshing = true;
      return { data: { success: true }, error: null };
    });
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({
        data: { ...baseTicket, source: 'ocr', review_status: 'unreviewed', notes: refreshing ? 'Server refresh' : 'Prior note' },
        error: null,
      });
      if (table === 'blend_ticket_images') return buildChain({ data: [{ id: 'image-1' }], error: null });
      if (table === 'blend_ticket_products') return buildChain({ data: [{ ...baseProduct, quantity: refreshing ? 39 : 17 }], error: null });
      if (table === 'blend_ticket_fields') return buildChain(refreshing
        ? { data: null, error: { message: 'field read failed' } }
        : { data: [{ field_id: 'field-1', customer_id: 'cust-1', planned_acres: 21 }], error: null });
      if (table === 'unit_conversions') return buildChain({ data: unitConversions, error: null });
      return buildChain({ data: [], error: null });
    });
    renderTicket();
    expect(await screen.findByDisplayValue('17')).toBeInTheDocument();
    expect(screen.getByDisplayValue('21')).toBeInTheDocument();
    const approve = screen.getByRole('button', { name: 'Approve' });
    expect(approve).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: /Re-process OCR/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Re-process' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Failed to load blend ticket. Please try again.'));

    expect(screen.getByDisplayValue('17')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('39')).not.toBeInTheDocument();
    expect(screen.getByDisplayValue('21')).toBeInTheDocument();
    const notes = screen.getByPlaceholderText('Add notes...');
    expect(notes).toHaveValue('Prior note');
    expect(notes).toBeDisabled();
    expect(approve).toBeDisabled();

    refreshing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry ticket refresh' }));
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.change(notes, { target: { value: 'Edited after retry' } });
    expect(approve).toBeDisabled();
  });

  it('renders without crashing and loads the ticket on mount', async () => {
    renderTicket();
    await waitFor(() => {
      expect(mockFrom).toHaveBeenCalledWith('blend_tickets');
    });
  });

  it('queries blend_ticket_products to populate the form and names the customer from the ticket, not a customer list', async () => {
    renderTicket();
    // Goal 4: the customer picker searches as you type; the saved customer's
    // name comes from the ticket's own customer join.
    expect(await screen.findByRole('combobox', { name: 'Customer' })).toHaveValue('Farm Alpha');
    const tablesQueried = mockFrom.mock.calls.map((c) => c[0] as string);
    expect(tablesQueried).toContain('blend_ticket_products');
    expect(tablesQueried).not.toContain('customers');
  });

  it('blocks saving and billing when the saved customer row did not load', async () => {
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: { ...baseTicket, customer: null }, error: null });
      if (table === 'unit_conversions') return buildChain({ data: unitConversions, error: null });
      return buildChain({ data: [], error: null });
    });
    renderTicket();
    expect(await screen.findByText(/saved customer could not be loaded/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
  });

  it('the missing-customer warning stays after the customer box is cleared', async () => {
    // The ticket names a customer, but that customer's row did not come back with it.
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: { ...baseTicket, customer_id: 'cust-1', customer: null }, error: null });
      if (table === 'unit_conversions') return buildChain({ data: unitConversions, error: null });
      return buildChain({ data: [], error: null });
    });
    renderTicket();
    expect(await screen.findByText(/saved customer could not be loaded/)).toBeInTheDocument();

    // Clearing the box does not choose a customer, so the warning and the save block stay.
    fireEvent.click(screen.getByRole('button', { name: /^Clear customer/i }));
    expect(screen.getByRole('combobox', { name: 'Customer' })).toHaveValue('');
    expect(screen.getByText(/saved customer could not be loaded/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
  });

  it('a failed catalog re-read after a successful one clears the catalog and blocks products and saving', async () => {
    const catalogProduct = { id: 'p-cat', product_name: 'Catalog Gamma', is_active: true, product_form: 'liquid' };
    let catalogFails = false;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: baseTicket, error: null });
      if (table === 'unit_conversions') return buildChain({ data: unitConversions, error: null });
      if (table === 'blend_ticket_products') {
        return buildChain({ data: [{ ...baseProduct, product_id: 'p-cat', product_name: 'Catalog Gamma' }], error: null });
      }
      if (table === 'products') {
        return catalogFails
          ? buildChain({ data: null, error: { message: 'catalog read failed' } })
          : buildChain({ data: [catalogProduct], error: null });
      }
      return buildChain({ data: [], error: null });
    });
    renderTicket();
    expect(await screen.findByDisplayValue(/Product ID: p-cat/)).toBeInTheDocument();

    // Saving re-reads the ticket; this time the catalog read fails.
    catalogFails = true;
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    expect(await screen.findByText(/Product catalog could not be loaded, so products cannot be added/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByDisplayValue(/Product ID: p-cat/)).toBeNull());
    expect(screen.getByRole('button', { name: 'Add Product' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
  });

  it('queries the application_services table on load (Phase 1 picker source)', async () => {
    renderTicket();
    await waitFor(() => {
      const tablesQueried = mockFrom.mock.calls.map((c) => c[0] as string);
      expect(tablesQueried).toContain('application_services');
    });
  });

  it('uses the current catalog form, grandfathers saved odd units, and updates the row', async () => {
    const savedProduct = {
      ...baseProduct,
      product_id: 'p1',
      product_name: 'Roundup PowerMax',
      unit: 'Legacy jug',
      rate_per_acre_unit: 'Legacy dose/ac',
      product: { id: 'p1', product_form: 'dry', is_active: true },
    };
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: baseTicket, error: null });
      if (table === 'blend_ticket_products') return buildChain({ data: [savedProduct], error: null });
      if (table === 'products') {
        return buildChain({
          data: [{
            id: 'p1',
            product_name: 'Roundup PowerMax',
            product_form: 'liquid',
            rate_unit: 'oz',
            is_active: true,
          }],
          error: null,
        });
      }
      if (table === 'unit_conversions') return buildChain({ data: unitConversions, error: null });
      return buildChain({ data: [], error: null });
    });

    renderTicket();
    const quantityUnit = await screen.findByRole('combobox', {
      name: 'Quantity unit for Roundup PowerMax',
    }) as HTMLSelectElement;
    const rateUnit = screen.getByRole('combobox', {
      name: 'Rate unit per acre for Roundup PowerMax',
    }) as HTMLSelectElement;

    expect(quantityUnit).toHaveValue('Legacy jug');
    expect(rateUnit).toHaveValue('Legacy dose/ac');
    expect(Array.from(quantityUnit.options, (option) => option.value)).toEqual([
      '', 'Legacy jug', 'oz', 'Gal', 'Ea',
    ]);
    expect(Array.from(quantityUnit.options, (option) => option.value)).not.toContain('Lb');

    fireEvent.change(rateUnit, { target: { value: 'oz' } });
    expect(rateUnit).toHaveValue('oz');
  });

  it('offers a seed/each row the stock unit from the current catalog, not the joined row', async () => {
    // A row added or switched in the editor has no joined product (or a stale one).
    const savedProduct = {
      ...baseProduct,
      product_id: 'p1',
      product_name: 'Corn Seed',
      unit: '',
      rate_per_acre_unit: '',
      product: { id: 'p1', product_form: 'liquid', is_active: true },
    };
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: baseTicket, error: null });
      if (table === 'blend_ticket_products') return buildChain({ data: [savedProduct], error: null });
      if (table === 'products') {
        return buildChain({
          data: [{ id: 'p1', product_name: 'Corn Seed', product_form: 'each', inventory_unit: 'Ea', rate_unit: 'Ea', is_active: true }],
          error: null,
        });
      }
      if (table === 'unit_conversions') return buildChain({ data: unitConversions, error: null });
      return buildChain({ data: [], error: null });
    });

    renderTicket();
    const quantityUnit = await screen.findByRole('combobox', { name: 'Quantity unit for Corn Seed' }) as HTMLSelectElement;
    const rateUnit = screen.getByRole('combobox', { name: 'Rate unit per acre for Corn Seed' }) as HTMLSelectElement;
    expect(Array.from(quantityUnit.options, (option) => option.value)).toEqual(['', 'Ea']);
    expect(Array.from(rateUnit.options, (option) => option.value)).toEqual(['', 'Ea']);
  });

  // Switching the unit fields from free text to a picker made a failed unit load
  // unrecoverable: the list is empty, so the only option is the disabled '--' and
  // the operator cannot type a unit the way they used to. The failure has to be
  // visible, and it must not be able to ride through into a saved ticket.
  it('toasts a failed unit_conversions load and blocks a save that left a unit blank', async () => {
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: baseTicket, error: null });
      if (table === 'unit_conversions') {
        return buildChain({ data: null, error: { message: 'connection lost' } });
      }
      return buildChain({ data: [], error: null });
    });

    renderTicket();
    await waitFor(() => {
      expect(mockToast).toHaveBeenCalledWith('error', expect.stringMatching(/Unit list could not be loaded/i));
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Add Product' }));
    fireEvent.change(await screen.findByPlaceholderText('Lot #'), {
      target: { value: 'LOT-NO-UNITS' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => {
      expect(mockToast).toHaveBeenCalledWith('error', expect.stringMatching(/a unit is still blank/i));
    });
    expect(mockRpc.mock.calls.find(([name]) => name === 'save_blend_ticket')).toBeUndefined();
  });

  it('does not surface a load error when the ticket payload is well-formed', async () => {
    renderTicket();
    await waitFor(() => {
      expect(mockFrom).toHaveBeenCalledWith('blend_tickets');
    });
    // Give async effects a chance to settle
    await new Promise((r) => setTimeout(r, 50));
    expect(mockToast).not.toHaveBeenCalledWith('error', expect.stringMatching(/failed to load/i));
  });

  it('toasts an error and does not crash when the ticket fetch fails', async () => {
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) =>
      table === 'blend_tickets'
        ? buildChain({ data: null, error: { message: 'boom' } })
        : buildChain({ data: [], error: null }),
    );
    renderTicket();
    await waitFor(() => {
      expect(mockToast).toHaveBeenCalledWith('error', expect.stringMatching(/failed to load/i));
    });
  });

  it('keeps a newly added product local and sends it in the versioned Save snapshot', async () => {
    renderTicket();
    fireEvent.click(await screen.findByRole('button', { name: 'Add Product' }));
    fireEvent.change(await screen.findByPlaceholderText('Lot #'), {
      target: { value: 'LOT-LOCAL-1' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => {
      const saveCall = mockRpc.mock.calls.find(([name]) => name === 'save_blend_ticket');
      expect(saveCall).toBeDefined();
      expect(saveCall?.[1]).toMatchObject({
        p_ticket_id: 'tk-1',
        p_ticket_payload: { _expected_updated_at: '2026-04-29T12:00:00.000Z' },
        p_products: [expect.objectContaining({
          id: expect.any(String),
          lot_number: 'LOT-LOCAL-1',
          sequence_order: 1,
        })],
      });
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Create App Record' })).toBeEnabled();
    });
  });

  it('keeps a removal local and omits the row from the versioned Save snapshot', async () => {
    let ticketLoads = 0;
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') {
        ticketLoads += 1;
        return buildChain({ data: baseTicket, error: null });
      }
      if (table === 'blend_ticket_products') {
        return buildChain({ data: ticketLoads <= 1 ? [baseProduct] : [], error: null });
      }
      return buildChain({ data: [], error: null });
    });

    renderTicket();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove product' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => {
      const saveCall = mockRpc.mock.calls.find(([name]) => name === 'save_blend_ticket');
      expect(saveCall).toBeDefined();
      expect(saveCall?.[1]).toMatchObject({
        p_ticket_id: 'tk-1',
        p_ticket_payload: { _expected_updated_at: '2026-04-29T12:00:00.000Z' },
        p_products: [],
      });
    });
  });

  it('blocks approval after a local product removal until the snapshot is saved', async () => {
    const unreviewedTicket = { ...baseTicket, review_status: 'unreviewed' };
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: unreviewedTicket, error: null });
      if (table === 'blend_ticket_products') return buildChain({ data: [baseProduct], error: null });
      return buildChain({ data: [], error: null });
    });

    renderTicket();
    const removeProduct = await screen.findByRole('button', { name: 'Remove product' });
    await waitForEditTracking();
    fireEvent.click(removeProduct);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    });
    expect(mockRpc.mock.calls.some(([name]) => name === 'batch_approve_blend_tickets')).toBe(false);
  });

  it('blocks application-record creation while a local product edit is unsaved', async () => {
    renderTicket();
    const addProduct = await screen.findByRole('button', { name: 'Add Product' });
    await waitForEditTracking();
    fireEvent.click(addProduct);
    fireEvent.change(await screen.findByPlaceholderText('Lot #'), {
      target: { value: 'UNSAVED-LEGAL-SNAPSHOT' },
    });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Create App Record' })).toBeDisabled();
    });
    expect(mockRpc.mock.calls.some(([name]) => name === 'create_application_record_from_blend_ticket')).toBe(false);
  });

  it('persists removal of the final application field and blocks approval until saved', async () => {
    const unreviewedTicket = { ...baseTicket, review_status: 'unreviewed' };
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: unreviewedTicket, error: null });
      if (table === 'blend_ticket_products') return buildChain({ data: [baseProduct], error: null });
      if (table === 'blend_ticket_fields') {
        return buildChain({
          data: [{ field_id: 'field-1', customer_id: 'cust-1', planned_acres: 50, sort_order: 1 }],
          error: null,
        });
      }
      if (table === 'fields') {
        return buildChain({ data: [{ id: 'field-1', field_name: 'North 50', customer_id: 'cust-1' }], error: null });
      }
      return buildChain({ data: [], error: null });
    });

    renderTicket();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove application field' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save Fields' }));

    await waitFor(() => {
      const fieldSave = mockRpc.mock.calls.find(([name]) => name === 'save_blend_ticket_fields');
      expect(fieldSave?.[1]).toMatchObject({
        p_blend_ticket_id: 'tk-1',
        p_fields: [],
      });
      expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
    });
  });

  it.each(['loads', 'fails'] as const)('blocks Save from the duplicate link while the destination %s its fields', async (outcome) => {
    const source = { ...baseTicket, notes: 'Original ticket notes' };
    const destination = {
      ...baseTicket, id: 'tk-2', ticket_number: 'BT-2002', ticket_date: '2026-04-30',
      total_acres: 83, notes: 'Duplicate ticket notes', customer_id: 'cust-2', review_status: 'unreviewed',
      customer: { id: 'cust-2', farm_name: 'Farm Beta' },
    };
    const destinationProduct = {
      ...baseProduct, id: '22222222-2222-4222-8222-222222222222',
      blend_ticket_id: destination.id, product_name: 'Duplicate ticket product',
    };
    let finishFields!: (result: { data: []; error: { message: string } | null }) => void;
    const destinationFields = new Promise((resolve) => { finishFields = resolve; });
    let destinationFieldsRequested = false;
    const router = createMemoryRouter([{ path: '/blend-tickets/:id', element: <BlendTicketDetail /> }], {
      initialEntries: [`/blend-tickets/${source.id}`],
    });
    mockNavigate.mockImplementationOnce((path: string) => router.navigate(path));
    mockFrom.mockImplementation((table: string) => {
      const onDestination = router.state.location.pathname.endsWith(`/${destination.id}`);
      if (table === 'blend_tickets') return buildChain({ data: onDestination ? destination : source, error: null });
      if (table === 'blend_ticket_products') return buildChain({ data: [onDestination ? destinationProduct : baseProduct], error: null });
      if (table === 'unit_conversions') return buildChain({ data: unitConversions, error: null });
      const chain = buildChain({ data: [], error: null });
      if (table === 'blend_ticket_fields' && onDestination && !destinationFieldsRequested) {
        destinationFieldsRequested = true;
        chain.then = destinationFields.then.bind(destinationFields);
      }
      return chain;
    });
    mockRpc.mockImplementation(async (name: string, args: { p_ticket_number?: string }) => {
      if (name === 'check_duplicate_blend_ticket' && args.p_ticket_number === source.ticket_number) {
        return { data: [destination], error: null };
      }
      return { data: name === 'save_blend_ticket' ? { success: true } : [], error: null };
    });
    const saves = () => mockRpc.mock.calls.filter(([name]) => name === 'save_blend_ticket');

    render(<RouterProvider router={router} />);
    const viewDuplicate = await screen.findByRole('button', { name: `View ${destination.ticket_number}` });
    await act(async () => { fireEvent.click(viewDuplicate); });
    await waitFor(() => expect(destinationFieldsRequested).toBe(true));
    const save = screen.getByRole('button', { name: 'Save Changes' });
    await act(async () => { fireEvent.click(save); });
    expect(saves()).toEqual([]);
    expect(save).toBeDisabled();
    expect(screen.queryByRole('combobox', { name: 'Customer' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add Field' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save Fields' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create App Record' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create Invoice' })).not.toBeInTheDocument();

    await act(async () => {
      finishFields({ data: [], error: outcome === 'fails' ? { message: 'Fields failed to load' } : null });
    });
    if (outcome === 'fails') {
      expect(mockToast).toHaveBeenCalledWith('error', expect.stringMatching(/failed to load blend ticket/i));
      expect(screen.queryByRole('button', { name: 'Save Changes' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Back to Tickets' })).toBeInTheDocument();
      expect(saves()).toEqual([]);
      await act(async () => { await router.navigate(`/blend-tickets/${source.id}`); });
      await act(async () => { await router.navigate(`/blend-tickets/${destination.id}`); });
    }

    expect(await screen.findByRole('combobox', { name: 'Customer' })).toHaveValue('Farm Beta');
    const readySave = screen.getByRole('button', { name: 'Save Changes' });
    expect(readySave).toBeEnabled();
    await act(async () => { fireEvent.click(readySave); });
    expect(saves()).toEqual([['save_blend_ticket', expect.objectContaining({
      p_ticket_id: destination.id,
      p_ticket_payload: expect.objectContaining({
        customer_id: destination.customer_id,
        ticket_date: destination.ticket_date,
        total_acres: destination.total_acres,
        notes: destination.notes,
      }),
      p_products: [expect.objectContaining({ id: destinationProduct.id, product_name: destinationProduct.product_name })],
    })]]);
  });

  it('keeps a loaded ticket editable while duplicate detection is pending or fails', async () => {
    let finishDuplicateLookup!: (result: { data: null; error: { message: string } }) => void;
    mockRpc.mockReturnValue(new Promise((resolve) => { finishDuplicateLookup = resolve; }));
    renderTicket();
    expect(await screen.findByRole('combobox', { name: 'Customer' })).toHaveValue('Farm Alpha');
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Create App Record' })).toBeEnabled();
    fireEvent.change(screen.getByPlaceholderText('Enter driver name'), { target: { value: 'Edited during duplicate lookup' } });
    expect(screen.getByRole('button', { name: 'Create App Record' })).toBeDisabled();

    await act(async () => {
      finishDuplicateLookup({ data: null, error: { message: 'Duplicate lookup failed' } });
    });
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Create App Record' })).toBeDisabled();
    expect(mockToast).not.toHaveBeenCalledWith('error', expect.stringMatching(/failed to load blend ticket/i));
  });

  it('disables every editor control while Save and its hydration are in flight', async () => {
    let resolveSave!: (value: { data: unknown; error: null }) => void;
    const pendingSave = new Promise<{ data: unknown; error: null }>((resolve) => {
      resolveSave = resolve;
    });
    mockRpc.mockImplementation((name: string) => name === 'save_blend_ticket'
      ? pendingSave
      : Promise.resolve({ data: null, error: null }));

    renderTicket();
    fireEvent.click(await screen.findByRole('button', { name: 'Add Product' }));
    const lotInput = await screen.findByPlaceholderText('Lot #');
    fireEvent.change(lotInput, { target: { value: 'BEFORE-SAVE' } });
    const saveButton = screen.getByRole('button', { name: 'Save Changes' });
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(lotInput).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Add Product' })).toBeDisabled();
      expect(saveButton).toBeDisabled();
    });

    resolveSave({ data: { success: true }, error: null });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Create App Record' })).toBeEnabled();
    });
  });

  it('disables application-field edits while Save Fields is in flight', async () => {
    const unreviewedTicket = { ...baseTicket, review_status: 'unreviewed' };
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: unreviewedTicket, error: null });
      if (table === 'blend_ticket_products') return buildChain({ data: [baseProduct], error: null });
      if (table === 'blend_ticket_fields') {
        return buildChain({
          data: [{ field_id: 'field-1', customer_id: 'cust-1', planned_acres: 50, sort_order: 1 }],
          error: null,
        });
      }
      if (table === 'fields') {
        return buildChain({ data: [{ id: 'field-1', field_name: 'North 50', customer_id: 'cust-1' }], error: null });
      }
      return buildChain({ data: [], error: null });
    });
    let resolveFieldSave!: (value: { data: unknown; error: null }) => void;
    const pendingFieldSave = new Promise<{ data: unknown; error: null }>((resolve) => {
      resolveFieldSave = resolve;
    });
    mockRpc.mockImplementation((name: string) => name === 'save_blend_ticket_fields'
      ? pendingFieldSave
      : Promise.resolve({ data: null, error: null }));

    renderTicket();
    const acresInputs = await screen.findAllByDisplayValue('50');
    const acresInput = acresInputs[acresInputs.length - 1];
    fireEvent.change(acresInput, { target: { value: '55' } });
    const fieldSaveButton = await screen.findByRole('button', { name: 'Save Fields' });
    fireEvent.click(fieldSaveButton);

    await waitFor(() => {
      expect(acresInput).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Add Field' })).toBeDisabled();
      expect(fieldSaveButton).toBeDisabled();
    });

    resolveFieldSave({ data: { success: true }, error: null });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
    });
  });

  it('preserves the prior field snapshot when a post-Save field refetch fails', async () => {
    let fieldLoads = 0;
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: baseTicket, error: null });
      if (table === 'blend_ticket_fields') {
        fieldLoads += 1;
        return fieldLoads === 1
          ? buildChain({ data: [{ field_id: 'field-1', customer_id: 'cust-1', planned_acres: 50, sort_order: 1 }], error: null })
          : buildChain({ data: null, error: { message: 'field hydration failed' } });
      }
      if (table === 'fields') {
        return buildChain({ data: [{ id: 'field-1', field_name: 'North 50', customer_id: 'cust-1' }], error: null });
      }
      if (table === 'unit_conversions') return buildChain({ data: unitConversions, error: null });
      return buildChain({ data: [], error: null });
    });

    renderTicket();
    expect(await screen.findByText(/Total planned: 50 acres/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add Product' }));
    const saveButton = screen.getByRole('button', { name: 'Save Changes' });
    await waitFor(() => expect(saveButton).toBeEnabled());
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(mockToast).toHaveBeenCalledWith('error', expect.stringMatching(/failed to load blend ticket/i));
      expect(screen.getByText(/Total planned: 50 acres/)).toBeInTheDocument();
      expect(screen.getByDisplayValue('North 50')).toBeDisabled();
    });
  });

  it('does not resubmit a stale no-change snapshot when post-Save hydration fails', async () => {
    let ticketLoads = 0;
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') {
        ticketLoads += 1;
        return ticketLoads === 1
          ? buildChain({ data: baseTicket, error: null })
          : buildChain({ data: null, error: { message: 'ticket hydration failed' } });
      }
      return buildChain({ data: [], error: null });
    });
    mockRpc.mockImplementation((name: string) => name === 'save_blend_ticket'
      ? Promise.resolve({ data: { success: true }, error: null })
      : Promise.resolve({ data: null, error: null }));

    renderTicket();
    const driverInput = await screen.findByPlaceholderText('Enter driver name');
    fireEvent.change(driverInput, { target: { value: 'Saved Driver' } });
    const saveButton = screen.getByRole('button', { name: 'Save Changes' });
    await waitFor(() => expect(saveButton).toBeEnabled());
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(mockToast).toHaveBeenCalledWith('error', expect.stringMatching(/failed to load blend ticket/i));
      expect(saveButton).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Create App Record' })).toBeDisabled();
    });
    expect(mockRpc.mock.calls.filter(([name]) => name === 'save_blend_ticket')).toHaveLength(1);

    fireEvent.click(saveButton);
    fireEvent.click(screen.getByRole('button', { name: 'Create App Record' }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockRpc.mock.calls.filter(([name]) => name === 'save_blend_ticket')).toHaveLength(1);
    expect(mockRpc.mock.calls.some(([name]) => name === 'create_application_record_from_blend_ticket')).toBe(false);
  });

  it('locks header and product editing after an application record exists', async () => {
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: baseTicket, error: null });
      if (table === 'blend_ticket_products') return buildChain({ data: [baseProduct], error: null });
      if (table === 'application_records') return buildChain({ data: [{ id: 'app-record-1' }], error: null });
      return buildChain({ data: [], error: null });
    });

    renderTicket();

    expect(await screen.findByPlaceholderText('Enter driver name')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add Product' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove product' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
    expect(mockFrom).toHaveBeenCalledWith('application_records');
    expect(mockRpc.mock.calls.some(([name]) => name === 'save_blend_ticket')).toBe(false);
  });

  it('locks header, product, fields, and Save for an unbilled unlinked ticket with an active invoice', async () => {
    const unreviewedTicket = { ...baseTicket, review_status: 'unreviewed' };
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: unreviewedTicket, error: null });
      if (table === 'invoices') return buildChain({ data: [{ id: 'invoice-1' }], error: null });
      if (table === 'blend_ticket_products') return buildChain({ data: [baseProduct], error: null });
      if (table === 'blend_ticket_fields') {
        return buildChain({
          data: [{ field_id: 'field-1', customer_id: 'cust-1', planned_acres: 50, sort_order: 1 }],
          error: null,
        });
      }
      if (table === 'fields') {
        return buildChain({ data: [{ id: 'field-1', field_name: 'North 50', customer_id: 'cust-1' }], error: null });
      }
      return buildChain({ data: [], error: null });
    });

    renderTicket();

    const acresInputs = await screen.findAllByDisplayValue('50');
    const fieldAcresInput = acresInputs[acresInputs.length - 1];
    expect(screen.getByPlaceholderText('Enter driver name')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add Product' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove product' })).toBeDisabled();
    expect(screen.getByDisplayValue('North 50')).toBeDisabled();
    expect(fieldAcresInput).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add Field' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove application field' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeDisabled();

    fireEvent.change(fieldAcresInput, { target: { value: '55' } });
    expect(screen.queryByRole('button', { name: 'Save Fields' })).not.toBeInTheDocument();
    expect(mockRpc.mock.calls.some(([name]) => name === 'save_blend_ticket_fields')).toBe(false);
  });

  it('lets an admin undo a filed ticket through the smart-undo reversal', async () => {
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: baseTicket, error: null });
      if (table === 'application_records') return buildChain({ data: [{ id: 'app-record-1' }], error: null });
      return buildChain({ data: [], error: null });
    });
    mockRpc.mockImplementation((name: string) => name === 'reverse_application_record'
      ? Promise.resolve({ data: { success: true, status: 'reversed', kept_on_job_lines: 1, over_taken_lines: 0 }, error: null })
      : Promise.resolve({ data: null, error: null }));

    renderTicket();

    fireEvent.click(await screen.findByRole('button', { name: 'Undo Filing' }));
    expect(mockRpc.mock.calls.some(([name]) => name === 'reverse_application_record')).toBe(false);
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Undo Filing' })).toHaveLength(2));
    fireEvent.click(screen.getAllByRole('button', { name: 'Undo Filing' })[1]);

    await waitFor(() => {
      const call = mockRpc.mock.calls.find(([name]) => name === 'reverse_application_record');
      expect(call?.[1]).toMatchObject({ p_application_record_id: 'app-record-1' });
      expect(mockToast).toHaveBeenCalledWith('success', expect.stringContaining('stays with the linked job'));
    });
  });

  it('does not claim stock came back when the filing was already undone elsewhere', async () => {
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: baseTicket, error: null });
      if (table === 'application_records') return buildChain({ data: [{ id: 'app-record-1' }], error: null });
      return buildChain({ data: [], error: null });
    });
    mockRpc.mockImplementation((name: string) => name === 'reverse_application_record'
      ? Promise.resolve({ data: { success: true, status: 'not_found' }, error: null })
      : Promise.resolve({ data: null, error: null }));

    renderTicket();

    fireEvent.click(await screen.findByRole('button', { name: 'Undo Filing' }));
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Undo Filing' })).toHaveLength(2));
    fireEvent.click(screen.getAllByRole('button', { name: 'Undo Filing' })[1]);

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('info', expect.stringContaining('no stock changed')));
    expect(mockToast).not.toHaveBeenCalledWith('success', expect.anything());
  });

  it('refuses Undo Filing on a ticket with an active invoice (void it first)', async () => {
    for (const [ticketRow, invoices] of [
      [{ ...baseTicket, payment_status: 'billed' }, []],
      [baseTicket, [{ id: 'invoice-1' }]],
    ] as const) {
      mockFrom.mockReset();
      mockFrom.mockImplementation((table: string) => {
        if (table === 'blend_tickets') return buildChain({ data: ticketRow, error: null });
        if (table === 'application_records') return buildChain({ data: [{ id: 'app-record-1' }], error: null });
        if (table === 'invoices') return buildChain({ data: invoices, error: null });
        return buildChain({ data: [], error: null });
      });
      const { unmount } = renderTicket();
      expect(await screen.findByRole('button', { name: 'Undo Filing' })).toBeDisabled();
      unmount();
    }
  });

  it('says when undo returned extra stock other tickets had taken', async () => {
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: baseTicket, error: null });
      if (table === 'application_records') return buildChain({ data: [{ id: 'app-record-1' }], error: null });
      return buildChain({ data: [], error: null });
    });
    mockRpc.mockImplementation((name: string) => name === 'reverse_application_record'
      ? Promise.resolve({ data: { success: true, status: 'reversed', kept_on_job_lines: 0, over_taken_lines: 1 }, error: null })
      : Promise.resolve({ data: null, error: null }));

    renderTicket();

    fireEvent.click(await screen.findByRole('button', { name: 'Undo Filing' }));
    expect(screen.getByText(/corrected in Application Records will be lost/)).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Undo Filing' })[1]);
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', expect.stringContaining('other tickets for the job had taken is back')));
  });

  it('says the job is already invoiced when the database refuses Undo Filing (Sol r10)', async () => {
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: baseTicket, error: null });
      if (table === 'application_records') return buildChain({ data: [{ id: 'app-record-1' }], error: null });
      return buildChain({ data: [], error: null });
    });
    mockRpc.mockImplementation((name: string) => name === 'reverse_application_record'
      ? Promise.resolve({ data: null, error: { message: "APPLICATION_RECORD_JOB_INVOICED: this blend ticket's job is already invoiced." } })
      : Promise.resolve({ data: null, error: null }));

    renderTicket();

    fireEvent.click(await screen.findByRole('button', { name: 'Undo Filing' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Undo Filing' })[1]);
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error',
      expect.stringMatching(/^Blend ticket .+: Nothing was undone\. This ticket’s job is already invoiced, so it must be corrected through billing/)));
    expect(mockToast).not.toHaveBeenCalledWith('error', expect.stringContaining('APPLICATION_RECORD_JOB_INVOICED'));
  });

  it('retires a kept filing key when Undo Filing succeeds (lost filing reply)', async () => {
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: baseTicket, error: null });
      if (table === 'application_records') return buildChain({ data: [{ id: 'app-record-1' }], error: null });
      return buildChain({ data: [], error: null });
    });
    mockRpc.mockImplementation((name: string) => {
      // The filing reply is lost (it may have committed), so its key is kept for a retry.
      if (name === 'create_application_record_from_blend_ticket') {
        return Promise.resolve({ data: null, error: { message: 'Failed to fetch' } });
      }
      if (name === 'reverse_application_record') {
        return Promise.resolve({ data: { success: true, status: 'reversed', kept_on_job_lines: 0, over_taken_lines: 0 }, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    });
    const createKeys = () => mockRpc.mock.calls
      .filter(([name]) => name === 'create_application_record_from_blend_ticket')
      .map(([, args]) => (args as { p_idempotency_key: string }).p_idempotency_key);

    renderTicket();

    fireEvent.click(await screen.findByRole('button', { name: 'Create App Record' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Create Record' }));
    await waitFor(() => expect(createKeys()).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create App Record' })).toBeEnabled());
    expect(mockResetKey).not.toHaveBeenCalled();  // the lost reply keeps the filing key

    fireEvent.click(screen.getByRole('button', { name: 'Undo Filing' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Undo Filing' })[1]);
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', expect.stringContaining('Filing undone')));
    // The undo retires that filing key, so the next Create App Record files again instead of replaying the deleted record.
    expect(mockResetKey).toHaveBeenCalledTimes(1);
  });

  it('drops a kept filing key when a load finds no filing (undo reply lost too; Luna r12 pre-Sol HIGH)', async () => {
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: baseTicket, error: null });
      if (table === 'application_records') return buildChain({ data: [], error: null });
      return buildChain({ data: [], error: null });
    });
    renderTicket();
    await screen.findByRole('button', { name: 'Create App Record' });
    // The server shows no filing, so a kept key could only replay an undone record.
    await waitFor(() => expect(mockResetKey).toHaveBeenCalled());
  });

  it('keeps the filing key when a load finds the filing', async () => {
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: baseTicket, error: null });
      if (table === 'application_records') return buildChain({ data: [{ id: 'app-record-1' }], error: null });
      return buildChain({ data: [], error: null });
    });
    renderTicket();
    await screen.findByRole('button', { name: 'Undo Filing' });
    expect(mockResetKey).not.toHaveBeenCalled();
  });

  it('drops a filing key the server refuses as another ticket\'s (intent mismatch; Luna r13 MED)', async () => {
    mockRpc.mockImplementation((name: string) => name === 'create_application_record_from_blend_ticket'
      ? Promise.resolve({ data: null, error: { message: 'IDEMPOTENCY_INTENT_MISMATCH' } })
      : Promise.resolve({ data: null, error: null }));
    renderTicket();
    await screen.findByRole('button', { name: 'Create App Record' });
    await waitFor(() => expect(mockResetKey).toHaveBeenCalledTimes(1)); // the load found no filing
    fireEvent.click(screen.getByRole('button', { name: 'Create App Record' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Create Record' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.anything()));
    // A's key on B is refused before anything is written, so the next click files with a fresh key.
    expect(mockResetKey).toHaveBeenCalledTimes(2);
  });

  it('does not reload the old ticket onto another ticket opened while Undo Filing was running', async () => {
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: { ...baseTicket, id: router.state.location.pathname.split('/').pop() }, error: null });
      if (table === 'application_records') return buildChain({ data: [{ id: 'app-record-1' }], error: null });
      return buildChain({ data: [], error: null });
    });
    let finishUndo: (value: unknown) => void = () => {};
    mockRpc.mockImplementation((name: string) => name === 'reverse_application_record'
      ? new Promise((resolve) => { finishUndo = resolve; })
      : Promise.resolve({ data: null, error: null }));
    const router = createMemoryRouter([{ path: '/blend-tickets/:id', element: <BlendTicketDetail /> }], {
      initialEntries: ['/blend-tickets/tk-1'],
    });
    render(<RouterProvider router={router} />);
    const ticketLoads = () => mockFrom.mock.calls.filter(([table]) => table === 'blend_tickets').length;

    fireEvent.click(await screen.findByRole('button', { name: 'Undo Filing' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Undo Filing' })[1]);
    await waitFor(() => expect(mockRpc.mock.calls.some(([name]) => name === 'reverse_application_record')).toBe(true));

    await act(async () => { await router.navigate('/blend-tickets/tk-2'); });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Undo Filing' })).toBeInTheDocument());
    const loadsAfterMove = ticketLoads();
    await act(async () => {
      finishUndo({ data: { success: true, status: 'reversed', kept_on_job_lines: 0, over_taken_lines: 0 }, error: null });
    });

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', expect.stringContaining('Filing undone')));
    expect(ticketLoads()).toBe(loadsAfterMove);
    // The other ticket's filing key is left alone (Luna r8).
    expect(mockResetKey).not.toHaveBeenCalled();
  });

  it("never offers Undo Filing on the previous ticket's record while another ticket is loading (Sol r8 HIGH)", async () => {
    mockFrom.mockReset();
    let onSecond = false;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: onSecond ? { ...baseTicket, id: 'tk-2', ticket_number: 'BT-2002' } : baseTicket, error: null });
      if (table === 'application_records') return buildChain({ data: [{ id: onSecond ? 'app-record-2' : 'app-record-1' }], error: null });
      if (table === 'blend_ticket_images') return buildChain({ data: onSecond ? [{ id: 'image-2', storage_path: 'tk-2/1.jpg', image_url: 'legacy', upload_order: 1 }] : [], error: null });
      return buildChain({ data: [], error: null });
    });
    let finishSigning: (value: unknown) => void = () => {};
    mockCreateSignedUrl.mockImplementation(() => new Promise((resolve) => { finishSigning = resolve; }));
    mockRpc.mockResolvedValue({ data: { success: true, status: 'reversed', kept_on_job_lines: 0, over_taken_lines: 0 }, error: null });
    const router = createMemoryRouter([{ path: '/blend-tickets/:id', element: <BlendTicketDetail /> }], {
      initialEntries: ['/blend-tickets/tk-1'],
    });
    render(<RouterProvider router={router} />);
    await screen.findByRole('button', { name: 'Undo Filing' });

    onSecond = true;
    await act(async () => { await router.navigate('/blend-tickets/tk-2'); });
    // The new editor is still waiting for its images to sign.
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Undo Filing' })).not.toBeInTheDocument();
    expect(mockRpc).not.toHaveBeenCalledWith('reverse_application_record', expect.objectContaining({ p_application_record_id: 'app-record-1' }));

    await act(async () => { finishSigning({ data: { signedUrl: 'http://test/signed-2' }, error: null }); });
    fireEvent.click(await screen.findByRole('button', { name: 'Undo Filing' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Undo Filing' })[1]);
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('reverse_application_record', expect.objectContaining({ p_application_record_id: 'app-record-2', p_expected_source_id: 'tk-2' })));
    expect(mockRpc).not.toHaveBeenCalledWith('reverse_application_record', expect.objectContaining({ p_application_record_id: 'app-record-1' }));
  });

  it('removes the previous ticket’s filing action as soon as navigation starts (Sol r9 HIGH)', async () => {
    mockFrom.mockReset();
    let onSecond = false;
    let releaseSecond: () => void = () => {};
    const secondLoaded = new Promise<void>((resolve) => { releaseSecond = resolve; });
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets' && onSecond) {
        const chain = buildChain({ data: { ...baseTicket, id: 'tk-2', ticket_number: 'BT-2002' }, error: null });
        const late = secondLoaded.then(() => ({ data: { ...baseTicket, id: 'tk-2', ticket_number: 'BT-2002' }, error: null }));
        chain.then = late.then.bind(late);
        return chain;
      }
      if (table === 'blend_tickets') return buildChain({ data: baseTicket, error: null });
      return buildChain({ data: [], error: null });
    });
    mockRpc.mockResolvedValue({ data: ['app-record-1'], error: null });
    const router = createMemoryRouter([{ path: '/blend-tickets/:id', element: <BlendTicketDetail /> }], {
      initialEntries: ['/blend-tickets/tk-1'],
    });
    render(<RouterProvider router={router} />);
    await screen.findByRole('button', { name: 'Create App Record' });

    onSecond = true;
    await act(async () => { await router.navigate('/blend-tickets/tk-2'); });
    expect(screen.queryByRole('heading', { name: 'BT-2001' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create App Record' })).not.toBeInTheDocument();
    expect(mockRpc).not.toHaveBeenCalledWith('create_application_record_from_blend_ticket', expect.anything());

    await act(async () => { releaseSecond(); });
    await screen.findByRole('heading', { name: 'BT-2002' });
    expect(screen.queryByRole('button', { name: 'Undo Filing' })).not.toBeInTheDocument();
  });

  it('closes a Create App Record confirmation when another ticket opens (Luna r11 HIGH)', async () => {
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: { ...baseTicket, id: router.state.location.pathname.split('/').pop() }, error: null });
      return buildChain({ data: [], error: null });
    });
    const router = createMemoryRouter([{ path: '/blend-tickets/:id', element: <BlendTicketDetail /> }], {
      initialEntries: ['/blend-tickets/tk-1'],
    });
    render(<RouterProvider router={router} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Create App Record' }));
    expect(await screen.findByRole('button', { name: 'Create Record' })).toBeInTheDocument();

    await act(async () => { await router.navigate('/blend-tickets/tk-2'); });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Create Record' })).not.toBeInTheDocument());
    expect(mockRpc).not.toHaveBeenCalledWith('create_application_record_from_blend_ticket', expect.anything());
  });

  it('does not give a late filing reply to another ticket opened meanwhile', async () => {
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: baseTicket, error: null });
      return buildChain({ data: [], error: null });
    });
    let finishCreate: (value: unknown) => void = () => {};
    mockRpc.mockImplementation((name: string) => name === 'create_application_record_from_blend_ticket'
      ? new Promise((resolve) => { finishCreate = resolve; })
      : Promise.resolve({ data: null, error: null }));
    const router = createMemoryRouter([{ path: '/blend-tickets/:id', element: <BlendTicketDetail /> }], {
      initialEntries: ['/blend-tickets/tk-1'],
    });
    render(<RouterProvider router={router} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Create App Record' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Create Record' }));
    await waitFor(() => expect(mockRpc.mock.calls.some(([name]) => name === 'create_application_record_from_blend_ticket')).toBe(true));

    await act(async () => { await router.navigate('/blend-tickets/tk-2'); });
    await act(async () => { finishCreate({ data: ['app-record-1'], error: null }); });

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', 'Application record created for blend ticket BT-2001'));
    // The other ticket has no filing: no Undo Filing for the first ticket's record.
    expect(screen.queryByRole('button', { name: 'Undo Filing' })).not.toBeInTheDocument();
  });

  it('says no stock changed when the undone ticket had taken none', async () => {
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: baseTicket, error: null });
      if (table === 'application_records') return buildChain({ data: [{ id: 'app-record-1' }], error: null });
      return buildChain({ data: [], error: null });
    });
    mockRpc.mockImplementation((name: string) => name === 'reverse_application_record'
      ? Promise.resolve({ data: { success: true, status: 'reversed', inventory_transactions_reversed: 0, kept_on_job_lines: 0, over_taken_lines: 0 }, error: null })
      : Promise.resolve({ data: null, error: null }));

    renderTicket();

    fireEvent.click(await screen.findByRole('button', { name: 'Undo Filing' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Undo Filing' })[1]);
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', expect.stringContaining('No stock changed')));
    // baseTicket has no linked job, so the message must not invent one (Sol r8 LOW).
    expect(mockToast).not.toHaveBeenCalledWith('success', expect.stringContaining('linked job'));
  });

  it('locks application-field controls when an application record exists', async () => {
    const unreviewedTicket = { ...baseTicket, review_status: 'unreviewed' };
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: unreviewedTicket, error: null });
      if (table === 'application_records') return buildChain({ data: [{ id: 'app-record-1' }], error: null });
      if (table === 'blend_ticket_fields') {
        return buildChain({
          data: [{ field_id: 'field-1', customer_id: 'cust-1', planned_acres: 50, sort_order: 1 }],
          error: null,
        });
      }
      if (table === 'fields') {
        return buildChain({ data: [{ id: 'field-1', field_name: 'North 50', customer_id: 'cust-1' }], error: null });
      }
      return buildChain({ data: [], error: null });
    });

    renderTicket();

    expect(await screen.findByDisplayValue('North 50')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add Field' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove application field' })).toBeDisabled();
  });

  it('locks existing application fields immediately after creating an application record', async () => {
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: baseTicket, error: null });
      if (table === 'blend_ticket_fields') {
        return buildChain({
          data: [{ field_id: 'field-1', customer_id: 'cust-1', planned_acres: 50, sort_order: 1 }],
          error: null,
        });
      }
      if (table === 'fields') {
        return buildChain({ data: [{ id: 'field-1', field_name: 'North 50', customer_id: 'cust-1' }], error: null });
      }
      return buildChain({ data: [], error: null });
    });
    mockRpc.mockImplementation((name: string) => name === 'create_application_record_from_blend_ticket'
      ? Promise.resolve({ data: ['app-record-new'], error: null })
      : Promise.resolve({ data: null, error: null }));

    renderTicket();

    const fieldSelect = await screen.findByDisplayValue('North 50');
    expect(fieldSelect).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Create App Record' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Create Record' }));

    await waitFor(() => {
      expect(fieldSelect).toBeDisabled();
      expect(mockRpc.mock.calls.some(([name]) => name === 'create_application_record_from_blend_ticket')).toBe(true);
    });
    fireEvent.change(fieldSelect, { target: { value: '' } });
    expect(screen.queryByRole('button', { name: 'Save Fields' })).not.toBeInTheDocument();
    // The new record's id comes back as uuid[], so Undo Filing is offered without a reload.
    expect(screen.getByRole('button', { name: 'Undo Filing' })).toBeInTheDocument();
  });

  it('keeps application fields editable for a linked-only ticket with no downstream record', async () => {
    const linkedOnlyTicket = {
      ...baseTicket,
      review_status: 'unreviewed',
      order_link_status: 'linked',
      payment_status: 'unbilled',
    };
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: linkedOnlyTicket, error: null });
      if (table === 'blend_ticket_fields') {
        return buildChain({
          data: [{ field_id: 'field-1', customer_id: 'cust-1', planned_acres: 50, sort_order: 1 }],
          error: null,
        });
      }
      if (table === 'fields') {
        return buildChain({ data: [{ id: 'field-1', field_name: 'North 50', customer_id: 'cust-1' }], error: null });
      }
      return buildChain({ data: [], error: null });
    });

    renderTicket();

    const acresInputs = await screen.findAllByDisplayValue('50');
    const fieldAcresInput = acresInputs[acresInputs.length - 1];
    expect(screen.getByDisplayValue('North 50')).toBeEnabled();
    expect(fieldAcresInput).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Add Field' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Remove application field' })).toBeEnabled();

    fireEvent.change(fieldAcresInput, { target: { value: '55' } });
    const saveFieldsButton = await screen.findByRole('button', { name: 'Save Fields' });
    expect(saveFieldsButton).toBeEnabled();
    fireEvent.click(saveFieldsButton);

    await waitFor(() => {
      expect(mockRpc.mock.calls.some(([name]) => name === 'save_blend_ticket_fields')).toBe(true);
    });
  });

  // KI-93 (owner decision 2026-11-04): tickets are recorded through application records and billed
  // with a direct invoice. The ticket-to-order functions refuse, so no screen path may offer them.
  it('offers no order linkage: no Link, Create Order or Unlink control, even on a legacy linked ticket', async () => {
    const matchedProduct = { ...baseProduct, product_id: 'prod-1', product: { id: 'prod-1', is_active: true } };
    for (const ticket of [baseTicket, { ...baseTicket, order_link_status: 'linked' }]) {
      mockFrom.mockReset();
      mockFrom.mockImplementation((table: string) => {
        if (table === 'blend_tickets') return buildChain({ data: ticket, error: null });
        if (table === 'blend_ticket_products') return buildChain({ data: [matchedProduct], error: null });
        return buildChain({ data: [], error: null });
      });
      const { unmount } = renderTicket();
      await screen.findByRole('heading', { name: 'BT-2001' });
      expect(screen.queryByText('Order Linkage')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /link to existing order|create order|unlink from order/i })).not.toBeInTheDocument();
      expect(mockFrom.mock.calls.some(([table]) => table === 'blend_ticket_to_order_items')).toBe(false);
      expect(mockRpc.mock.calls.some(([name]) => /^(create_order_from|link|unlink)_blend_ticket/.test(String(name)))).toBe(false);
      unmount();
    }
  });

  it('shows the payment status in the ticket header', async () => {
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: { ...baseTicket, payment_status: 'no_charge' }, error: null });
      return buildChain({ data: [], error: null });
    });
    renderTicket();
    await screen.findByRole('heading', { name: 'BT-2001' });
    expect(screen.getByText('no charge')).toBeInTheDocument();
  });

  it('keeps the ticket usable when one image cannot be signed', async () => {
    const images = [
      { id: 'image-1', storage_path: 'tk-1/1.jpg', image_url: 'legacy-1', upload_order: 1 },
      { id: 'image-2', storage_path: 'tk-1/2.jpg', image_url: 'legacy-2', upload_order: 2 },
    ];
    mockCreateSignedUrl
      .mockResolvedValueOnce({ data: null, error: { message: 'temporary storage error' } })
      .mockResolvedValueOnce({ data: { signedUrl: 'http://test/signed-2' }, error: null });
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: baseTicket, error: null });
      if (table === 'blend_ticket_images') return buildChain({ data: images, error: null });
      return buildChain({ data: [], error: null });
    });

    renderTicket();

    expect(await screen.findByText('Image temporarily unavailable. Reload to try again.'))
      .toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'BT-2001' })).toBeInTheDocument();
    expect(mockToast).toHaveBeenCalledWith(
      'warning',
      '1 ticket image could not be loaded. The rest of the ticket is still available.',
    );
    expect(screen.getByAltText('Ticket 2')).toHaveAttribute('src', 'http://test/signed-2');
  });

  it('blocks direct invoice creation for a linked unbilled ticket', async () => {
    const linkedTicket = { ...baseTicket, order_link_status: 'linked', payment_status: 'unbilled' };
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: linkedTicket, error: null });
      if (table === 'blend_ticket_products') return buildChain({ data: [baseProduct], error: null });
      return buildChain({ data: [], error: null });
    });

    renderTicket();

    expect(await screen.findByText('This blend ticket is still marked as linked to a sales order from before order linking was switched off. Ask an admin to clear it before creating an invoice.')).toBeInTheDocument();
    const createInvoiceButton = screen.getByRole('button', { name: 'Create Invoice' });
    expect(createInvoiceButton).toBeDisabled();
    fireEvent.click(createInvoiceButton);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockRpc.mock.calls.some(([name]) => name === 'create_invoice_from_blend_ticket')).toBe(false);
  });

  it('blocks duplicate direct invoice creation when payment status is stale unbilled', async () => {
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: baseTicket, error: null });
      if (table === 'blend_ticket_products') return buildChain({ data: [baseProduct], error: null });
      if (table === 'invoices') return buildChain({ data: [{ id: 'invoice-1' }], error: null });
      return buildChain({ data: [], error: null });
    });

    renderTicket();

    expect(await screen.findByText('This blend ticket already has an active invoice. Void or cancel it before creating another invoice.')).toBeInTheDocument();
    const createInvoiceButton = screen.getByRole('button', { name: 'Create Invoice' });
    expect(createInvoiceButton).toBeDisabled();
    fireEvent.click(createInvoiceButton);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockRpc.mock.calls.some(([name]) => name === 'create_invoice_from_blend_ticket')).toBe(false);
  });

  // Goal 3 pricing (20261020210000): the job's quote lists a product twice at different prices,
  // so the invoice RPC stops with the choices; staff pick one and the screen saves it.
  const LINE_ID = '22222222-2222-4222-8222-222222222222';
  const QI_700 = '33333333-3333-4333-8333-333333333333';
  const QI_750 = '44444444-4444-4444-8444-444444444444';
  async function createInvoiceWith(invoiceError: { message: string; details?: string }) {
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: baseTicket, error: null });
      if (table === 'blend_ticket_products') return buildChain({ data: [baseProduct], error: null });
      if (table === 'unit_conversions') return buildChain({ data: unitConversions, error: null });
      return buildChain({ data: [], error: null });
    });
    mockRpc.mockImplementation((name: string) => {
      if (name === 'create_invoice_from_blend_ticket') return Promise.resolve({ data: null, error: invoiceError });
      if (name === 'set_blend_ticket_product_quote_price') {
        return Promise.resolve({ data: { success: true, unit_price_cents: 750 }, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    });
    renderTicket();
    const createInvoice = await screen.findByRole('button', { name: 'Create Invoice' });
    await waitFor(() => expect(createInvoice).toBeEnabled());
    fireEvent.click(createInvoice);
    const confirm = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirm).getByRole('button', { name: /create invoice/i }));
    await waitFor(() => {
      expect(mockRpc.mock.calls.some(([name]) => name === 'create_invoice_from_blend_ticket')).toBe(true);
    });
  }

  it('asks staff to pick the quoted price when the quote lists the product twice, then saves the pick', async () => {
    await createInvoiceWith({
      message: 'BLEND_TICKET_QUOTE_PRICE_CHOICE_REQUIRED: the quote lists a product more than once at different prices; pick the price to bill',
      details: JSON.stringify({
        products: [{
          blend_ticket_product_id: LINE_ID,
          product_id: 'prod-1',
          product_name: 'Atrazine 4L',
          options: [{ quote_item_id: QI_700, price_cents: 700 }, { quote_item_id: QI_750, price_cents: 750 }],
        }],
      }),
    });

    const picker = await screen.findByRole('dialog', { name: 'Pick the quoted price' });
    expect(within(picker).getByText('Atrazine 4L')).toBeInTheDocument();
    expect(mockToast).not.toHaveBeenCalledWith('error', expect.anything());
    expect(mockNavigate).not.toHaveBeenCalled();
    const save = within(picker).getByRole('button', { name: 'Save price' });
    expect(save).toBeDisabled();

    fireEvent.click(within(picker).getByLabelText(/\$7\.50 per unit/));
    expect(save).toBeEnabled();
    fireEvent.click(save);

    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('set_blend_ticket_product_quote_price', {
      p_blend_ticket_product_id: LINE_ID,
      p_quote_item_id: QI_750,
      p_performed_by: 'user-1',
      p_idempotency_key: `test-idem-key:${LINE_ID}:${QI_750}`,
    }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', 'Price saved. Click Create Invoice again to bill this ticket.'));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Pick the quoted price' })).not.toBeInTheDocument());
    expect(mockResetKeyFor).toHaveBeenCalledWith(`${LINE_ID}:${QI_750}`);
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('asks an admin to approve a $0 quoted line with a reason, then bills with that reason', async () => {
    const detail = {
      operation: 'create_invoice_from_blend_ticket', entity_type: 'blend_ticket', entity_id: 'tk-1',
      line_id: LINE_ID, product_id: 'prod-1', product_name: 'Atrazine 4L',
      unit_price_cents: 0, locked_unit_cost_cents: 500,
      zero_lines: [
        { line_id: LINE_ID, product_id: 'prod-1', product_name: 'Atrazine 4L', kind: 'quoted_zero', cost_cents: 500, basis: 'b1' },
        { line_id: 'line-2', product_id: 'prod-2', product_name: 'Roundup PowerMax', kind: 'quoted_zero', cost_cents: 700, basis: 'b2' },
      ],
    };
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: baseTicket, error: null });
      if (table === 'blend_ticket_products') return buildChain({ data: [baseProduct], error: null });
      if (table === 'unit_conversions') return buildChain({ data: unitConversions, error: null });
      return buildChain({ data: [], error: null });
    });
    mockRpc.mockImplementation((name: string, args: Record<string, unknown>) => {
      if (name !== 'create_invoice_from_blend_ticket') return Promise.resolve({ data: null, error: null });
      return Promise.resolve(args.p_below_cost_reason
        ? { data: { invoice_ids: ['inv-9'], invoice_group_id: null }, error: null }
        : { data: null, error: { message: `BELOW_COST_REASON_REQUIRED:${JSON.stringify(detail)}` } });
    });
    render(
      <BelowCostApprovalProvider>
        <MemoryRouter initialEntries={['/blend-tickets/tk-1']}>
          <Routes>
            <Route path="/blend-tickets/:id" element={<BlendTicketDetail />} />
          </Routes>
        </MemoryRouter>
      </BelowCostApprovalProvider>,
    );
    const createInvoice = await screen.findByRole('button', { name: 'Create Invoice' });
    await waitFor(() => expect(createInvoice).toBeEnabled());
    fireEvent.click(createInvoice);
    const confirm = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirm).getByRole('button', { name: /create invoice/i }));

    const approval = await screen.findByRole('dialog', { name: 'Approve a below-cost price?' });
    expect(within(approval).getByText(/billed free of charge/)).toBeInTheDocument();
    // Every $0 product the one reason approves is listed (Mason, 2026-10-20).
    expect(within(approval).getByText(/covers every product below/)).toBeInTheDocument();
    const listed = within(approval).getAllByRole('listitem').map((item) => item.textContent);
    expect(listed).toEqual(['Atrazine 4L — cost $5.00 per unit', 'Roundup PowerMax — cost $7.00 per unit']);
    expect(mockNavigate).not.toHaveBeenCalled();
    // The window clears its reason box in an effect that runs just after it appears. On a busy CI
    // runner that effect can land after the reason is typed and wipe it, so Approve stays disabled,
    // the click does nothing, and the test sits until its 5 s limit. The window moves focus inside
    // itself only after that effect has run, so type once it has (same race and fix as
    // approveBelowCost in QuoteBuilder.test.tsx, PR #930).
    await waitFor(() => expect(approval).toContainElement(document.activeElement as HTMLElement | null));
    fireEvent.change(within(approval).getByLabelText(/Approval reason/), { target: { value: 'free sample' } });
    const approve = within(approval).getByRole('button', { name: 'Approve and Retry' });
    expect(approve).toBeEnabled();
    fireEvent.click(approve);

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/invoices/inv-9'), { timeout: 5000 });
    const calls = mockRpc.mock.calls.filter(([name]) => name === 'create_invoice_from_blend_ticket');
    expect(calls).toHaveLength(2);
    expect(calls[0][1]).toEqual({ p_blend_ticket_id: 'tk-1', p_created_by: 'user-1', p_idempotency_key: 'test-idem-key' });
    // The approval names exactly the $0 lines the window showed, with why each is $0 and its
    // cost (20261021070000).
    expect(calls[1][1]).toEqual({
      p_blend_ticket_id: 'tk-1', p_created_by: 'user-1', p_idempotency_key: 'test-idem-key',
      p_below_cost_reason: 'free sample',
      p_approved_zero_lines: [
        { line_id: LINE_ID, product_id: 'prod-1', kind: 'quoted_zero', cost_cents: 500, basis: 'b1' },
        { line_id: 'line-2', product_id: 'prod-2', kind: 'quoted_zero', cost_cents: 700, basis: 'b2' },
      ],
    });
  });

  it('keeps the window and the retry key when the first pick fails', async () => {
    await createInvoiceWith({
      message: 'BLEND_TICKET_QUOTE_PRICE_CHOICE_REQUIRED: pick the price to bill',
      details: JSON.stringify({
        products: [{ blend_ticket_product_id: LINE_ID, product_name: 'Atrazine 4L',
          options: [{ quote_item_id: QI_700, price_cents: 700 }, { quote_item_id: QI_750, price_cents: 750 }] }],
      }),
    });
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'set_blend_ticket_product_quote_price'
      ? { data: null, error: { message: 'BLEND_TICKET_QUOTE_PRICE_LOCKED: only an unbilled blend ticket that is not linked to an order can take a picked price' } }
      : { data: null, error: null }));
    const picker = await screen.findByRole('dialog', { name: 'Pick the quoted price' });
    fireEvent.click(within(picker).getByLabelText(/\$7\.00 per unit/));
    fireEvent.click(within(picker).getByRole('button', { name: 'Save price' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error',
      'This ticket has already been billed, so its prices can no longer be picked.',
    ));
    expect(screen.getByRole('dialog', { name: 'Pick the quoted price' })).toBeInTheDocument();
    expect(mockResetKeyFor).not.toHaveBeenCalled();
  });

  it('says which picks saved when a later one fails, and keeps only the unsaved line open', async () => {
    const LINE_2 = '55555555-5555-4555-8555-555555555555';
    const QI_B1 = '66666666-6666-4666-8666-666666666666';
    const QI_B2 = '77777777-7777-4777-8777-777777777777';
    await createInvoiceWith({
      message: 'BLEND_TICKET_QUOTE_PRICE_CHOICE_REQUIRED: pick the price to bill',
      details: JSON.stringify({
        products: [
          { blend_ticket_product_id: LINE_ID, product_name: 'Atrazine 4L',
            options: [{ quote_item_id: QI_700, price_cents: 700 }, { quote_item_id: QI_750, price_cents: 750 }] },
          { blend_ticket_product_id: LINE_2, product_name: 'Glyphosate',
            options: [{ quote_item_id: QI_B1, price_cents: 500 }, { quote_item_id: QI_B2, price_cents: 550 }] },
        ],
      }),
    });
    mockRpc.mockImplementation((name: string, args: { p_blend_ticket_product_id?: string }) => {
      if (name === 'set_blend_ticket_product_quote_price') {
        return Promise.resolve(args.p_blend_ticket_product_id === LINE_ID
          ? { data: { success: true, unit_price_cents: 750 }, error: null }
          : { data: null, error: { message: 'BLEND_TICKET_QUOTE_PRICE_INVALID_CHOICE: that price is not on this ticket\'s quote for this product' } });
      }
      return Promise.resolve({ data: null, error: null });
    });

    const picker = await screen.findByRole('dialog', { name: 'Pick the quoted price' });
    fireEvent.click(within(picker).getByLabelText(/\$7\.50 per unit/));
    fireEvent.click(within(picker).getByLabelText(/\$5\.50 per unit/));
    fireEvent.click(within(picker).getByRole('button', { name: 'Save prices' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error',
      'Saved the price for Atrazine 4L, but not for Glyphosate: That price is no longer on this ticket\'s quote for this product. Reload the ticket and try again.',
    ));
    const stillOpen = await screen.findByRole('dialog', { name: 'Pick the quoted price' });
    await waitFor(() => expect(within(stillOpen).queryByText('Atrazine 4L')).not.toBeInTheDocument());
    expect(within(stillOpen).getByText('Glyphosate')).toBeInTheDocument();
    expect(mockResetKeyFor).toHaveBeenCalledWith(`${LINE_ID}:${QI_750}`);
    expect(mockResetKeyFor).not.toHaveBeenCalledWith(`${LINE_2}:${QI_B2}`);
  });

  it('shows a plain-English reason when a product has no price on the price list', async () => {
    await createInvoiceWith({ message: 'BLEND_TICKET_PRICE_MISSING: product(s) have no price on the price list: Mystery Mix' });
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error',
      'These products have no price on the Price List, so nothing was created: Mystery Mix. Add a price for them, then try again.',
    ));
    expect(screen.queryByRole('dialog', { name: 'Pick the quoted price' })).not.toBeInTheDocument();
    expect(mockRpc.mock.calls.some(([name]) => name === 'set_blend_ticket_product_quote_price')).toBe(false);
  });

  it.each([
    ['BELOW_COST_APPROVAL_STALE:{"operation":"create_invoice_from_blend_ticket"}',
      'The $0 lines on this ticket changed while the approval was open, so nothing was invoiced. Create the invoice again to see and approve the current lines.'],
    ['BLEND_TICKET_PRODUCT_UNMATCHED: 1 line(s) are not matched to a product; match them before invoicing',
      'A line on this ticket is not matched to a product, so nothing was invoiced. Match every line to a product, then try again.'],
    ['COST_BASIS_REQUIRED:99999999-9999-4999-8999-999999999999',
      'A product on this ticket has no cost entered, so nothing was invoiced. Enter its cost on the Price List, then try again.'],
  ])('shows a plain-English reason for %s (20261021070000)', async (message, expected) => {
    await createInvoiceWith({ message });
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expected));
  });

  it('locks header, product, and application-field editing for a billed ticket when invoice SELECT is RLS-empty', async () => {
    const billedUnlinkedTicket = {
      ...baseTicket,
      payment_status: 'billed',
      order_link_status: 'unlinked',
    };
    mockFrom.mockReset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: billedUnlinkedTicket, error: null });
      if (table === 'blend_ticket_products') return buildChain({ data: [baseProduct], error: null });
      if (table === 'blend_ticket_fields') {
        return buildChain({
          data: [{ field_id: 'field-1', customer_id: 'cust-1', planned_acres: 50, sort_order: 1 }],
          error: null,
        });
      }
      if (table === 'fields') {
        return buildChain({ data: [{ id: 'field-1', field_name: 'North 50', customer_id: 'cust-1' }], error: null });
      }
      // Models a sales rep whose invoice SELECT is filtered by RLS even though
      // the server-maintained ticket payment status is already billed.
      if (table === 'invoices') return buildChain({ data: [], error: null });
      return buildChain({ data: [], error: null });
    });

    renderTicket();

    expect(await screen.findByPlaceholderText('Enter driver name')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add Product' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove product' })).toBeDisabled();
    expect(screen.getByDisplayValue('North 50')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeDisabled();

    // The content lock is deliberately scoped: sanctioned non-editor actions
    // remain available instead of disabling the entire page.
    expect(screen.getByRole('button', { name: 'Create App Record' })).toBeEnabled();
    expect(mockRpc.mock.calls.some(([name]) => name === 'save_blend_ticket')).toBe(false);
  });

  it('keeps tracking edits when the reload after an OCR re-process fails', async () => {
    const ocrTicket = { ...baseTicket, source: 'ocr', review_status: 'unreviewed' };
    let ticketReads = 0;
    let imageReads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') {
        ticketReads += 1;
        return buildChain(ticketReads === 2
          ? { data: null, error: { message: 'reload failed' } }
          : { data: ocrTicket, error: null });
      }
      if (table === 'blend_ticket_images') {
        imageReads += 1;
        return buildChain({ data: imageReads === 1 ? [] : [{ id: 'img-1' }], error: null });
      }
      if (table === 'unit_conversions') return buildChain({ data: unitConversions, error: null });
      return buildChain({ data: [], error: null });
    });
    mockInvoke.mockResolvedValue({ data: { success: true }, error: null });

    renderTicket();
    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    await waitForEditTracking();

    fireEvent.click(screen.getByRole('button', { name: /Re-process OCR/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Re-process' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Failed to load blend ticket. Please try again.'));
    expect(mockInvoke).toHaveBeenCalledWith('process-blend-ticket', expect.anything());
    await waitForEditTracking();

    // A required read has to recover before the ticket can be edited again.
    expect(screen.getByPlaceholderText('Add notes...')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry ticket refresh' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled());
    fireEvent.change(screen.getByPlaceholderText('Add notes...'), { target: { value: 'edited after a successful retry' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled());
  });

  it('says scanned-ticket OCR is turned off when re-process is refused with 410', async () => {
    const ocrTicket = { ...baseTicket, source: 'ocr', review_status: 'unreviewed' };
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') return buildChain({ data: ocrTicket, error: null });
      if (table === 'blend_ticket_images') return buildChain({ data: [{ id: 'img-1' }], error: null });
      if (table === 'unit_conversions') return buildChain({ data: unitConversions, error: null });
      return buildChain({ data: [], error: null });
    });
    mockInvoke.mockResolvedValue({ data: null, error: { message: 'non-2xx', context: { status: 410 } } });

    renderTicket();
    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    await waitForEditTracking();

    fireEvent.click(screen.getByRole('button', { name: /Re-process OCR/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Re-process' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Scanned-ticket OCR is turned off. Fix the fields on this ticket directly; do not create a second ticket for the same application.'));
  });
});

describe('BlendTicketDetail — stale load guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRpc.mockResolvedValue({ data: null, error: null });
    mockStorageFrom.mockReturnValue({ createSignedUrl: mockCreateSignedUrl });
  });

  it.each([
    ['Approve', 'batch_approve_blend_tickets', { approved_count: 1 }],
    ['Reject', 'batch_reject_blend_tickets', { rejected_count: 1 }],
  ] as const)('keeps a late %s response from navigating away from B', async (action, rpc, data) => {
    const held = Promise.withResolvers<{ data: typeof data; error: null }>();
    mockRpc.mockImplementation((name: string) => name === rpc ? held.promise : Promise.resolve({ data: null, error: null }));
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') {
        let id = '';
        const chain = buildChain({ data: null, error: null });
        chain.eq = (_column: string, value: string) => { id = value; return chain; };
        chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve({
          data: { ...baseTicket, id, ticket_number: id.toUpperCase(), review_status: 'unreviewed' }, error: null,
        }).then(resolve);
        return chain;
      }
      if (table === 'unit_conversions') return buildChain({ data: unitConversions, error: null });
      return buildChain({ data: [], error: null });
    });
    render(
      <MemoryRouter initialEntries={['/blend-tickets/tk-a']}>
        <Link to="/blend-tickets/tk-b">Open ticket B</Link>
        <Routes><Route path="/blend-tickets/:id" element={<BlendTicketDetail />} /></Routes>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: action }));
    const confirm = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirm).getByRole('button', { name: action }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith(rpc, expect.objectContaining({ p_ticket_ids: ['tk-a'] })));
    fireEvent.click(screen.getByRole('link', { name: 'Open ticket B' }));
    expect(await screen.findByRole('heading', { name: 'TK-B' })).toBeInTheDocument();

    await act(async () => { held.resolve({ data, error: null }); });
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'TK-B' })).toBeInTheDocument();
    expect(mockToast).toHaveBeenCalledWith('success', expect.stringContaining('TK-A'));
  });

  it.each(['late refusal', 'open approval', 'late success'] as const)('keeps invoice follow-up on its originating ticket with %s', async (scenario) => {
    const held = Promise.withResolvers<{ data: unknown; error: unknown }>();
    mockRpc.mockImplementation((name: string) => name === 'create_invoice_from_blend_ticket'
      ? held.promise
      : Promise.resolve({ data: null, error: null }));
    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') {
        let id = '';
        const chain = buildChain({ data: null, error: null });
        chain.eq = (_column: string, value: string) => { id = value; return chain; };
        chain.then = (resolve: (value: unknown) => unknown) => Promise.resolve({
          data: { ...baseTicket, id, ticket_number: id.toUpperCase() }, error: null,
        }).then(resolve);
        return chain;
      }
      if (table === 'blend_ticket_products') return buildChain({ data: [baseProduct], error: null });
      if (table === 'unit_conversions') return buildChain({ data: unitConversions, error: null });
      return buildChain({ data: [], error: null });
    });
    const belowCost = {
      data: null,
      error: { message: 'BELOW_COST_REASON_REQUIRED:{"product_name":"Invented Line","unit_price_cents":300,"locked_unit_cost_cents":500}' },
    };
    render(
      <BelowCostApprovalProvider>
        <MemoryRouter initialEntries={['/blend-tickets/tk-a']}>
          <Link to="/blend-tickets/tk-b">Open ticket B</Link>
          <Routes><Route path="/blend-tickets/:id" element={<BlendTicketDetail />} /></Routes>
        </MemoryRouter>
      </BelowCostApprovalProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Create Invoice' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Create Invoice' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('create_invoice_from_blend_ticket', expect.objectContaining({
      p_blend_ticket_id: 'tk-a',
    })));
    if (scenario === 'open approval') {
      await act(async () => { held.resolve(belowCost); });
      expect(await screen.findByRole('dialog', { name: 'Approve a below-cost price?' })).toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole('link', { name: 'Open ticket B' }));
    expect(await screen.findByRole('heading', { name: 'TK-B' })).toBeInTheDocument();
    await act(async () => {
      if (scenario === 'late refusal') held.resolve(belowCost);
      if (scenario === 'late success') held.resolve({ data: { invoice_ids: ['invoice-a'] }, error: null });
    });

    expect(screen.queryByRole('dialog', { name: 'Approve a below-cost price?' })).not.toBeInTheDocument();
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(mockRpc.mock.calls.filter(([name]) => name === 'create_invoice_from_blend_ticket')).toHaveLength(1);
    if (scenario === 'late success') {
      expect(mockToast).toHaveBeenCalledWith('success', expect.stringContaining('TK-A'));
    }
  });

  it('a slower load of the previous ticket never replaces the ticket the route now shows', async () => {
    const ticketA = { ...baseTicket, id: 'tk-A', ticket_number: 'BT-AAAA', customer_id: 'cust-A', customer: { id: 'cust-A', farm_name: 'Farm Alpha A' } };
    const ticketB = { ...baseTicket, id: 'tk-B', ticket_number: 'BT-BBBB', customer_id: 'cust-B', customer: { id: 'cust-B', farm_name: 'Farm Bravo B' } };
    let releaseTicketA: (() => void) | undefined;
    const ticketAHeld = new Promise<{ data: unknown; error: unknown }>((resolve) => {
      releaseTicketA = () => resolve({ data: ticketA, error: null });
    });

    mockFrom.mockImplementation((table: string) => {
      if (table === 'blend_tickets') {
        // The read is answered by the id it was asked for: A waits, B answers at once.
        let requestedId = '';
        const chain = buildChain({ data: null, error: null });
        chain.eq = (column: string, value: string) => {
          if (column === 'id') requestedId = value;
          return chain;
        };
        const answer = () => (requestedId === 'tk-A' ? ticketAHeld : Promise.resolve({ data: ticketB, error: null }));
        chain.then = (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) => answer().then(onFulfilled, onRejected);
        return chain;
      }
      if (table === 'unit_conversions') return buildChain({ data: unitConversions, error: null });
      return buildChain({ data: [], error: null });
    });

    render(
      <MemoryRouter initialEntries={['/blend-tickets/tk-A']}>
        <Link to="/blend-tickets/tk-B">Open ticket B</Link>
        <Routes>
          <Route path="/blend-tickets/:id" element={<BlendTicketDetail />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(mockFrom).toHaveBeenCalledWith('blend_tickets'));

    // The route moves to ticket B while A's read is still outstanding; B loads and shows.
    fireEvent.click(screen.getByRole('link', { name: 'Open ticket B' }));
    expect(await screen.findByRole('heading', { name: 'BT-BBBB' })).toBeInTheDocument();
    expect(await screen.findByRole('combobox', { name: 'Customer' })).toHaveValue('Farm Bravo B');

    // Now A's slower read finishes. It must not overwrite B.
    await act(async () => {
      releaseTicketA!();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(screen.getByRole('heading', { name: 'BT-BBBB' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'BT-AAAA' })).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Customer' })).toHaveValue('Farm Bravo B');
  });
});
