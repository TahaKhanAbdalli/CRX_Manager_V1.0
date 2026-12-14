import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const { mockNavigate, mockRpc, mockToast, mockGenerateIdempotencyKey, mockAuth, mockCatalog } = vi.hoisted(() => ({
  mockNavigate: vi.fn(),
  mockRpc: vi.fn(),
  mockToast: vi.fn(),
  mockGenerateIdempotencyKey: vi.fn(),
  mockAuth: { role: 'sales_rep' },
  // How many upcoming catalog reads fail.
  mockCatalog: { failuresLeft: 0, inventoryUnit: null as string | null, unitSize: 'Gallon' },
}));

const product = {
  id: 'product-1',
  product_name: 'Test Herbicide',
  sku: 'TEST-1',
  vendor: 'Test Vendor',
  current_cost: 12.5,
  unit_size: 'Gallon',
};

function buildProductsQuery() {
  const failed = mockCatalog.failuresLeft > 0;
  if (failed) mockCatalog.failuresLeft -= 1;
  const result = Promise.resolve(failed
    ? { data: null, error: new Error('catalog read failed'), count: null }
    : { data: [{ ...product, inventory_unit: mockCatalog.inventoryUnit, unit_size: mockCatalog.unitSize }], error: null, count: 1 });
  const chain: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'order', 'range']) {
    chain[method] = vi.fn(() => chain);
  }
  chain.then = result.then.bind(result);
  chain.catch = result.catch.bind(result);
  chain.finally = result.finally.bind(result);
  return chain;
}

const mockSearch = vi.hoisted(() => ({ value: '' }));
vi.mock('react-router-dom', () => ({
  useNavigate: () => mockNavigate,
  useSearchParams: () => [new URLSearchParams(mockSearch.value), vi.fn()],
}));

vi.mock('../lib/db', () => ({
  supabase: {
    from: vi.fn(() => buildProductsQuery()),
    rpc: mockRpc,
  },
  assertRpcResult: <T,>(data: T) => data,
}));

vi.mock('../lib/idempotency', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/idempotency')>(),
  generateIdempotencyKey: mockGenerateIdempotencyKey,
}));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ profile: { id: 'user-1', role: mockAuth.role, full_name: 'Sales User' } }),
}));

// A non-admin's catalog carries no cost; an admin's carries the real one.
vi.mock('../lib/costFields', () => ({
  PRODUCT_COLUMNS: 'id',
  withAdminCosts: async (_table: string, rows: Array<Record<string, unknown>>, isAdmin: boolean) =>
    rows.map((row) => (isAdmin ? row : { ...row, current_cost: undefined })),
}));

vi.mock('../components/ui/Toast', () => ({
  useToast: () => ({ toast: mockToast }),
}));

vi.mock('../hooks/useUnsavedChanges', () => ({
  useUnsavedChanges: () => ({ state: 'unblocked' }),
}));

vi.mock('../lib/sentry', () => ({
  Sentry: { captureException: vi.fn() },
}));

import NewPurchaseOrder from './NewPurchaseOrder';

async function fillValidPurchaseOrder() {
  render(<NewPurchaseOrder />);

  fireEvent.click(await screen.findByRole('button', { name: 'Select Product' }));
  fireEvent.click(screen.getByRole('button', { name: /Test Herbicide/ }));
  fireEvent.change(screen.getByPlaceholderText('Enter or select vendor...'), {
    target: { value: 'Test Vendor' },
  });

  const [quantity] = screen.getAllByRole('spinbutton');
  fireEvent.change(quantity, { target: { value: '5' } });
  await waitFor(() => expect(screen.getByDisplayValue('Test Vendor')).toBeInTheDocument());
}

describe('NewPurchaseOrder save and submit workflow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.role = 'sales_rep';
    mockCatalog.failuresLeft = 0;
    mockCatalog.inventoryUnit = null;
    mockCatalog.unitSize = 'Gallon';
    const counts = new Map<string, number>();
    mockGenerateIdempotencyKey.mockImplementation((operation: string) => {
      const count = (counts.get(operation) ?? 0) + 1;
      counts.set(operation, count);
      return `${operation}-key-${count}`;
    });
  });

  it.each(['Save as Draft', 'Submit PO'])('keeps an incomplete product when staff click %s', async (action) => {
    await fillValidPurchaseOrder();
    fireEvent.click(screen.getByRole('button', { name: 'Add Item' }));
    fireEvent.click(screen.getByRole('button', { name: 'Select Product' }));
    fireEvent.click(screen.getAllByRole('button', { name: /Test Herbicide/ }).at(-1)!);
    fireEvent.click(screen.getByRole('button', { name: action }));

    expect(mockToast).toHaveBeenCalledWith('error', 'Enter a quantity greater than zero for "Test Herbicide".');
    expect(screen.getAllByRole('spinbutton').map((input) => (input as HTMLInputElement).value)).toEqual(['5', '']);
    expect(mockRpc).not.toHaveBeenCalledWith('save_purchase_order', expect.anything());
  });

  it('starts in the stock unit and warns on a package label without changing the quantity', async () => {
    mockCatalog.inventoryUnit = 'Gal';
    mockCatalog.unitSize = 'case';
    await fillValidPurchaseOrder();
    const unit = screen.getByDisplayValue('Gal');
    fireEvent.change(unit, { target: { value: 'case' } });
    expect(screen.getByText(/PO unit.*case.*stock unit.*Gal.*without conversion/i)).toBeInTheDocument();
    expect(screen.getByRole('spinbutton')).toHaveValue(5);
    expect(screen.getByRole('button', { name: 'Submit PO' })).toBeEnabled();
  });

  it('refuses fractional eaches using the catalog fallback unit before sending a draft', async () => {
    mockCatalog.inventoryUnit = ' ';
    mockCatalog.unitSize = ' Ea ';
    await fillValidPurchaseOrder();
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '1.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save as Draft' }));

    expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('Enter a whole number.'));
    expect(screen.getByRole('spinbutton')).toHaveValue(1.5);
    expect(mockRpc).not.toHaveBeenCalledWith('save_purchase_order', expect.anything());
  });

  it('saves a draft before submit and retries a lost submit response without resaving', async () => {
    let submitAttempts = 0;
    const calls: string[] = [];
    mockRpc.mockImplementation(async (name: string, args?: Record<string, unknown>) => {
      calls.push(name);
      if (name === 'save_purchase_order') {
        expect(args?.p_po_payload).toEqual(expect.objectContaining({ status: 'draft' }));
        expect(args?.p_items).toEqual([
          { product_id: 'product-1', product_name: 'Test Herbicide', quantity_ordered: 5, unit_size: 'Gallon', quantity_received: 0 },
        ]);
        return { data: { po_id: 'po-1', po_number: 'PO-TEST-1' }, error: null };
      }
      if (name === 'submit_purchase_order') {
        submitAttempts += 1;
        return submitAttempts === 1
          ? { data: null, error: new Error('Submit response lost') }
          : { data: { po_id: 'po-1', status: 'submitted' }, error: null };
      }
      throw new Error(`Unexpected RPC ${name}`);
    });

    await fillValidPurchaseOrder();
    fireEvent.click(screen.getByRole('button', { name: 'Submit PO' }));

    await waitFor(() => expect(submitAttempts).toBe(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Submit PO' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Submit PO' }));

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/purchase-orders/po-1', { replace: true }));
    expect(calls).toEqual([
      'save_purchase_order',
      'submit_purchase_order',
      'submit_purchase_order',
    ]);
    const submitCalls = mockRpc.mock.calls.filter(([name]) => name === 'submit_purchase_order');
    expect(submitCalls).toHaveLength(2);
    expect(submitCalls[0][1].p_idempotency_key).toBe(submitCalls[1][1].p_idempotency_key);
  });

  it('reuses the PO number and save key when the save response is lost and an unused row is added', async () => {
    let saveAttempts = 0;
    mockRpc.mockImplementation(async (name: string) => {
      if (name === 'save_purchase_order') {
        saveAttempts += 1;
        return saveAttempts === 1
          ? { data: null, error: new Error('Save response lost') }
          : { data: { po_id: 'po-2', po_number: 'PO-TEST-2' }, error: null };
      }
      if (name === 'submit_purchase_order') {
        return { data: { po_id: 'po-2', status: 'submitted' }, error: null };
      }
      throw new Error(`Unexpected RPC ${name}`);
    });

    await fillValidPurchaseOrder();
    fireEvent.click(screen.getByRole('button', { name: 'Submit PO' }));

    await waitFor(() => expect(saveAttempts).toBe(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Submit PO' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Add Item' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit PO' }));

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/purchase-orders/po-2', { replace: true }));
    const saveCalls = mockRpc.mock.calls.filter(([name]) => name === 'save_purchase_order');
    expect(saveCalls).toHaveLength(2);
    expect(saveCalls[0][1].p_po_payload.po_number).toBeNull();
    expect(saveCalls[1][1].p_po_payload.po_number).toBeNull();
    expect(saveCalls[0][1].p_idempotency_key).toBe(saveCalls[1][1].p_idempotency_key);
  });

  it('a rep promoted to admin mid-draft saves the catalog cost, never the hidden placeholder $0 (Codex)', async () => {
    mockRpc.mockImplementation(async (name: string) => {
      if (name === 'save_purchase_order') return { data: { po_id: 'po-3', po_number: 'PO-TEST-3' }, error: null };
      throw new Error(`Unexpected RPC ${name}`);
    });

    await fillValidPurchaseOrder();
    mockAuth.role = 'admin';
    // Promotion in place: the next render reloads the costed catalog.
    fireEvent.change(screen.getByPlaceholderText('Enter or select vendor...'), { target: { value: 'Test Vendor 2' } });
    await waitFor(() => expect(screen.getByDisplayValue('12.5')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Save as Draft' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_purchase_order', expect.anything()));
    const [, args] = mockRpc.mock.calls.find(([name]) => name === 'save_purchase_order')!;
    expect(args.p_items).toEqual([expect.objectContaining({ unit_cost_cents: 1250, unit_cost: 12.5 })]);
  });

  it.each(['', '12oops', '-1', '1.005', '1e2', '1e308'])('refuses the admin cost %j and names the product', async (cost) => {
    mockAuth.role = 'admin';
    mockRpc.mockResolvedValue({ data: [], error: null });
    await fillValidPurchaseOrder();

    const costInput = screen.getByRole('textbox', { name: 'Unit cost for Test Herbicide' });
    fireEvent.change(costInput, { target: { value: cost } });
    expect(costInput).toHaveValue(cost);
    fireEvent.click(screen.getByRole('button', { name: 'Save as Draft' }));

    expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('unit cost for "Test Herbicide"'));
    expect(mockRpc).not.toHaveBeenCalledWith('save_purchase_order', expect.anything());
  });

  it('saves an explicitly entered zero with the free goods warning', async () => {
    mockAuth.role = 'admin';
    mockRpc.mockImplementation(async (name: string) => name === 'save_purchase_order'
      ? { data: { po_id: 'po-free', po_number: 'PO-FREE' }, error: null }
      : { data: [], error: null });
    await fillValidPurchaseOrder();

    const costInput = screen.getByRole('textbox', { name: 'Unit cost for Test Herbicide' });
    fireEvent.change(costInput, { target: { value: '0' } });
    expect(costInput).toHaveValue('0');
    fireEvent.click(screen.getByRole('button', { name: 'Save as Draft' }));

    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_purchase_order', expect.objectContaining({
      p_items: [expect.objectContaining({ unit_cost: 0, unit_cost_cents: 0 })],
    })));
    expect(mockToast).toHaveBeenCalledWith('warning', expect.stringContaining('has $0 unit cost'));
  });

  it('suggests the preferred vendor cost on the Reorder deep link too', async () => {
    mockAuth.role = 'admin';
    mockSearch.value = 'product=product-1';
    mockRpc.mockImplementation(async (name: string) => {
      if (name === 'get_product_vendors') return { data: [{ vendor_name: 'Test Vendor', is_preferred: true, last_cost_cents: 980 }], error: null };
      throw new Error(`Unexpected RPC ${name}`);
    });
    try {
      render(<NewPurchaseOrder />);
      await waitFor(() => expect(screen.getByDisplayValue('9.8')).toBeInTheDocument());
    } finally {
      mockSearch.value = '';
    }
  });

  it('suggests the preferred vendor and, for an admin, its last cost per unit (WP-PM-15b)', async () => {
    mockAuth.role = 'admin';
    mockRpc.mockImplementation(async (name: string, args?: Record<string, unknown>) => {
      if (name === 'get_product_vendors') {
        expect(args).toEqual({ p_product_id: 'product-1' });
        return { data: [{ vendor_name: 'Test Vendor', is_preferred: true, last_cost_cents: 980 }], error: null };
      }
      if (name === 'save_purchase_order') return { data: { po_id: 'po-5', po_number: 'PO-TEST-5' }, error: null };
      throw new Error(`Unexpected RPC ${name}`);
    });
    render(<NewPurchaseOrder />);
    fireEvent.click(await screen.findByRole('button', { name: 'Select Product' }));
    fireEvent.click(screen.getByRole('button', { name: /Test Herbicide/ }));
    expect(screen.getByPlaceholderText('Enter or select vendor...')).toHaveValue('Test Vendor');
    await waitFor(() => expect(screen.getByDisplayValue('9.8')).toBeInTheDocument());
    fireEvent.change(screen.getAllByRole('spinbutton')[0], { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save as Draft' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_purchase_order', expect.anything()));
    const [, args] = mockRpc.mock.calls.find(([name]) => name === 'save_purchase_order')!;
    expect(args.p_items).toEqual([expect.objectContaining({ unit_cost_cents: 980 })]);
  });

  it('keeps the catalog cost when the PO is for another vendor', async () => {
    mockAuth.role = 'admin';
    mockRpc.mockImplementation(async (name: string) => {
      if (name === 'get_product_vendors') {
        return { data: [{ vendor_name: 'Test Vendor', is_preferred: true, last_cost_cents: 980 }], error: null };
      }
      throw new Error(`Unexpected RPC ${name}`);
    });
    render(<NewPurchaseOrder />);
    const selectProduct = await screen.findByRole('button', { name: 'Select Product' });
    fireEvent.change(screen.getByPlaceholderText('Enter or select vendor...'), { target: { value: 'Other Vendor' } });
    fireEvent.click(selectProduct);
    fireEvent.click(screen.getByRole('button', { name: /Test Herbicide/ }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('get_product_vendors', expect.anything()));
    await waitFor(() => expect(screen.getByDisplayValue('12.5')).toBeInTheDocument());
    expect(screen.queryByDisplayValue('9.8')).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText('Enter or select vendor...')).toHaveValue('Other Vendor');
  });

  it('goes back to the catalog cost when the PO vendor changes after the suggestion', async () => {
    mockAuth.role = 'admin';
    mockRpc.mockImplementation(async (name: string) => {
      if (name === 'get_product_vendors') {
        return { data: [{ vendor_name: 'Test Vendor', is_preferred: true, last_cost_cents: 980 }], error: null };
      }
      throw new Error(`Unexpected RPC ${name}`);
    });
    render(<NewPurchaseOrder />);
    fireEvent.click(await screen.findByRole('button', { name: 'Select Product' }));
    fireEvent.click(screen.getByRole('button', { name: /Test Herbicide/ }));
    await waitFor(() => expect(screen.getByDisplayValue('9.8')).toBeInTheDocument());
    fireEvent.change(screen.getByPlaceholderText('Enter or select vendor...'), { target: { value: 'Other Vendor' } });
    expect(screen.getByDisplayValue('12.5')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('9.8')).not.toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('Enter or select vendor...'), { target: { value: 'Test Vendor' } });
    expect(screen.getByDisplayValue('9.8')).toBeInTheDocument();
  });

  it('keeps the catalog cost when the PO vendor changes while the lookup is pending', async () => {
    mockAuth.role = 'admin';
    let answer: (value: unknown) => void = () => {};
    mockRpc.mockImplementation((name: string) => {
      if (name === 'get_product_vendors') return new Promise((resolve) => { answer = resolve; });
      throw new Error(`Unexpected RPC ${name}`);
    });
    render(<NewPurchaseOrder />);
    fireEvent.click(await screen.findByRole('button', { name: 'Select Product' }));
    fireEvent.click(screen.getByRole('button', { name: /Test Herbicide/ }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('get_product_vendors', expect.anything()));
    fireEvent.change(screen.getByPlaceholderText('Enter or select vendor...'), { target: { value: 'Other Vendor' } });
    answer({ data: [{ vendor_name: 'Test Vendor', is_preferred: true, last_cost_cents: 980 }], error: null });
    await waitFor(() => expect(screen.getByDisplayValue('12.5')).toBeInTheDocument());
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByDisplayValue('9.8')).not.toBeInTheDocument();
  });

  it('a rep gets the preferred vendor name but no cost lookup', async () => {
    render(<NewPurchaseOrder />);
    fireEvent.click(await screen.findByRole('button', { name: 'Select Product' }));
    fireEvent.click(screen.getByRole('button', { name: /Test Herbicide/ }));
    expect(screen.getByPlaceholderText('Enter or select vendor...')).toHaveValue('Test Vendor');
    expect(mockRpc).not.toHaveBeenCalledWith('get_product_vendors', expect.anything());
  });

  it('a failed product load blocks save and submit and Retry loads the catalog (CodeRabbit)', async () => {
    mockCatalog.failuresLeft = 1;
    render(<NewPurchaseOrder />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Products could not be loaded');
    expect(screen.getByRole('button', { name: 'Save as Draft' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Submit PO' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Save as Draft' })).not.toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Select Product' }));
    expect(screen.getByRole('button', { name: /Test Herbicide/ })).toBeInTheDocument();
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it('marks a blank or bad unit cost invalid and shows "—" for the totals until it is fixed (#2683)', async () => {
    mockAuth.role = 'admin';
    mockRpc.mockResolvedValue({ data: [], error: null });
    await fillValidPurchaseOrder();

    const costInput = screen.getByRole('textbox', { name: 'Unit cost for Test Herbicide' });
    expect(costInput).toHaveAttribute('aria-invalid', 'false');
    expect(screen.getAllByText('$62.50')).toHaveLength(2);

    fireEvent.change(costInput, { target: { value: '' } });
    expect(costInput).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getAllByText('—')).toHaveLength(2);

    fireEvent.change(costInput, { target: { value: '12.5x' } });
    expect(costInput).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getAllByText('—')).toHaveLength(2);

    fireEvent.change(costInput, { target: { value: '10' } });
    expect(costInput).toHaveAttribute('aria-invalid', 'false');
    expect(screen.getAllByText('$50.00')).toHaveLength(2);
  });
});
