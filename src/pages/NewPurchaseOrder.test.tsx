import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const { mockNavigate, mockRpc, mockToast, mockGenerateIdempotencyKey, mockAuth, mockCatalog } = vi.hoisted(() => ({
  mockNavigate: vi.fn(),
  mockRpc: vi.fn(),
  mockToast: vi.fn(),
  mockGenerateIdempotencyKey: vi.fn(),
  mockAuth: { role: 'sales_rep', profileId: 'user-1', blocked: false },
  // How many upcoming catalog reads fail.
  mockCatalog: {
    failuresLeft: 0,
    inventoryUnit: null as string | null,
    unitSize: 'Gallon',
    products: [] as Array<{ id: string; product_name: string; sku: string; vendor: string; current_cost: number; unit_size: string }>,
  },
}));

const product = {
  id: 'product-1',
  product_name: 'Test Herbicide',
  sku: 'TEST-1',
  vendor: 'Test Vendor',
  current_cost: 12.5,
  unit_size: 'Gallon',
};
const secondProduct = {
  id: 'product-2',
  product_name: 'Second Herbicide',
  sku: 'TEST-2',
  vendor: 'Second Vendor',
  current_cost: 20,
  unit_size: 'Quart',
};

function buildProductsQuery() {
  const failed = mockCatalog.failuresLeft > 0;
  if (failed) mockCatalog.failuresLeft -= 1;
  const result = Promise.resolve(failed
    ? { data: null, error: new Error('catalog read failed'), count: null }
    : {
      data: (mockCatalog.products.length ? mockCatalog.products : [product])
        .map((entry) => ({
          ...entry,
          inventory_unit: mockCatalog.inventoryUnit,
          unit_size: mockCatalog.products.length ? entry.unit_size : mockCatalog.unitSize,
        })),
      error: null,
      count: mockCatalog.products.length || 1,
    });
  const chain: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'order', 'range']) {
    chain[method] = vi.fn(() => chain);
  }
  chain.then = result.then.bind(result);
  chain.catch = result.catch.bind(result);
  chain.finally = result.finally.bind(result);
  return chain;
}

const mockSearch = vi.hoisted(() => ({
  value: '',
  location: { key: 'start', pathname: '/purchase-orders/new', search: '' },
}));
vi.mock('react-router-dom', () => ({
  useLocation: () => mockSearch.location,
  useNavigate: () => mockNavigate,
  useSearchParams: () => [new URLSearchParams(mockSearch.value), vi.fn()],
}));

vi.mock('../lib/db', () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: { user: { id: mockAuth.profileId } } } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }),
    },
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
  useAuth: () => ({ profile: { id: mockAuth.profileId, role: mockAuth.role, full_name: 'Sales User' } }),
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
  useUnsavedChanges: () => ({ state: mockAuth.blocked ? 'blocked' : 'unblocked', reset: () => { mockAuth.blocked = false; } }),
}));

vi.mock('../lib/sentry', () => ({
  Sentry: { captureException: vi.fn() },
}));

import NewPurchaseOrder from './NewPurchaseOrder';

async function fillValidPurchaseOrder() {
  const view = render(<NewPurchaseOrder />);

  fireEvent.click(await screen.findByRole('button', { name: 'Select Product' }));
  fireEvent.click(screen.getByRole('button', { name: /Test Herbicide/ }));
  fireEvent.change(screen.getByPlaceholderText('Enter or select vendor...'), {
    target: { value: 'Test Vendor' },
  });

  const [quantity] = screen.getAllByRole('spinbutton');
  fireEvent.change(quantity, { target: { value: '5' } });
  await waitFor(() => expect(screen.getByDisplayValue('Test Vendor')).toBeInTheDocument());
  return view;
}

describe('NewPurchaseOrder save and submit workflow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSearch.location = { key: 'start', pathname: '/purchase-orders/new', search: '' };
    mockSearch.value = '';
    mockAuth.role = 'sales_rep';
    mockAuth.profileId = 'user-1';
    mockAuth.blocked = false;
    mockCatalog.failuresLeft = 0;
    mockCatalog.inventoryUnit = null;
    mockCatalog.unitSize = 'Gallon';
    mockCatalog.products = [];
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

  it('keeps the product catalog visible when the search contains only spaces', async () => {
    await fillValidPurchaseOrder();
    fireEvent.click(screen.getByRole('button', { name: /Test Herbicide/ }));
    fireEvent.change(screen.getByPlaceholderText('Search by name, SKU, or vendor...'), { target: { value: '   ' } });
    expect(screen.getAllByRole('button', { name: /Test Herbicide/ })).toHaveLength(2);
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

  it.each(['reopened', 'new URL'])('reports a late submission and keeps same-route recovery with its order (%s)', async (mode) => {
    let finish!: (result: unknown) => void;
    mockRpc.mockImplementation((name: string) => name === 'submit_purchase_order'
      ? new Promise(resolve => { finish = resolve; })
      : Promise.resolve({ data: { po_id: 'po-1', po_number: 'PO-1' }, error: null }));
    const first = await fillValidPurchaseOrder();
    fireEvent.click(screen.getByRole('button', { name: 'Submit PO' }));
    await waitFor(() => expect(finish).toBeDefined());
    if (mode === 'reopened') {
      first.unmount();
      render(<NewPurchaseOrder />);
    } else {
      mockSearch.location = { key: 'second', pathname: '/purchase-orders/new', search: '' };
      first.rerender(<NewPurchaseOrder />);
    }
    expect(await screen.findByPlaceholderText('Enter or select vendor...')).toHaveValue(mode === 'new URL' ? 'Test Vendor' : '');
    await act(async () => {
      finish({ data: { po_id: 'po-1', status: 'submitted' }, error: null });
      await Promise.resolve();
    });
    if (mode === 'new URL') {
      expect(mockNavigate).not.toHaveBeenCalled();
      expect(await screen.findByRole('status')).toHaveTextContent('PO-1 was submitted while you opened another reorder.');
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
        'success', 'Purchase order submitted',
      ));
    } else {
      expect(mockNavigate).not.toHaveBeenCalled();
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
        'success', 'Purchase order submitted',
      ));
    }
  });

  it.each(['/purchase-orders', '/purchase-orders/new'])('keeps the new history entry at %s before the router commits', async (destination) => {
    const priorUrl = window.location.href;
    const priorState = window.history.state;
    try {
      window.history.replaceState({ key: 'first' }, '', '/purchase-orders/new');
      let finish!: (result: unknown) => void;
      mockRpc.mockImplementation((name: string) => name === 'submit_purchase_order'
        ? new Promise(resolve => { finish = resolve; })
        : Promise.resolve({ data: { po_id: 'po-1', po_number: 'PO-1' }, error: null }));
      const form = await fillValidPurchaseOrder();
      fireEvent.click(screen.getByRole('button', { name: 'Submit PO' }));
      await waitFor(() => expect(finish).toBeDefined());
      window.history.replaceState({ key: 'second' }, '', destination);
      await act(async () => finish({ data: { po_id: 'po-1', status: 'submitted' }, error: null }));
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', 'Purchase order submitted'));
      expect(mockNavigate).not.toHaveBeenCalled();
      if (destination === '/purchase-orders/new') {
        mockSearch.location = { key: 'second', pathname: destination, search: '' };
        form.rerender(<NewPurchaseOrder />);
        expect(screen.getByRole('link', { name: 'View this order' })).toHaveAttribute('href', '/purchase-orders/po-1');
      }
    } finally {
      window.history.replaceState(priorState, '', priorUrl);
    }
  });

  it.each(['/purchase-orders/new', '/purchase-orders/new/'])('separates the earlier draft from the new entry at %s', async (pathname) => {
    let finish!: (result: unknown) => void;
    mockRpc.mockImplementation((name: string) => name === 'save_purchase_order'
      ? new Promise(resolve => { finish = resolve; })
      : Promise.resolve({ data: {}, error: null }));
    const form = await fillValidPurchaseOrder();
    fireEvent.click(screen.getByRole('button', { name: 'Save as Draft' }));
    await waitFor(() => expect(finish).toBeDefined());

    mockSearch.location = { key: 'second', pathname, search: '' };
    form.rerender(<NewPurchaseOrder />);
    expect(screen.getByPlaceholderText('Enter or select vendor...')).toHaveValue('Test Vendor');
    expect(screen.getByRole('button', { name: 'Save as Draft' })).toBeDisabled();

    await act(async () => {
      finish({ data: { po_id: 'po-delayed', po_number: 'PO-DELAYED' }, error: null });
      await Promise.resolve();
    });
    expect(await screen.findByRole('status')).toHaveTextContent('PO-DELAYED was saved as a draft while you opened another reorder.');
    expect(screen.getByRole('link', { name: 'View this order' })).toHaveAttribute('href', '/purchase-orders/po-delayed');
    expect(screen.getByPlaceholderText('Enter or select vendor...')).toHaveValue('');
    expect(screen.getByRole('button', {name: 'Save as Draft'})).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Select Product' }));
    fireEvent.click(screen.getByRole('button', { name: /Test Herbicide/ }));
    fireEvent.change(screen.getAllByRole('spinbutton')[0], { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', {name: 'Save as Draft'}));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledTimes(2));
    expect(mockRpc.mock.calls[1][1].p_po_id).toBeNull();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('locks the original details and keeps the same action available after an uncertain reply', async () => {
    mockRpc.mockImplementation(async (name: string) => name === 'save_purchase_order'
      ? { data: null, error: new Error('Save response lost') }
      : { data: {}, error: null });
    await fillValidPurchaseOrder();
    fireEvent.click(screen.getByRole('button', { name: 'Save as Draft' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/details are locked/i);
    expect(screen.getByPlaceholderText('Enter or select vendor...')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save as Draft' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Submit PO' })).toBeDisabled();
  });

  it('does not redirect or show a pending submit result after the signed-in user changes', async () => {
    let finish!: (result: unknown) => void;
    mockRpc.mockImplementation((name: string) => name === 'submit_purchase_order'
      ? new Promise(resolve => { finish = resolve; })
      : Promise.resolve({ data: { po_id: 'po-1', po_number: 'PO-1' }, error: null }));
    const form = await fillValidPurchaseOrder();
    fireEvent.click(screen.getByRole('button', { name: 'Submit PO' }));
    await waitFor(() => expect(finish).toBeDefined());

    mockAuth.profileId = 'user-2';
    form.rerender(<NewPurchaseOrder />);
    expect(await screen.findByPlaceholderText('Enter or select vendor...')).toHaveValue('');
    mockToast.mockClear();
    mockNavigate.mockClear();
    await act(async () => {
      finish({ data: { po_id: 'po-1', status: 'submitted' }, error: null });
      await Promise.resolve();
    });

    expect(mockNavigate).not.toHaveBeenCalled();
    expect(mockToast).not.toHaveBeenCalled();
  });

  it('preserves the picker search when Escape dismisses the unsaved changes prompt', async () => {
    const form = render(<NewPurchaseOrder />);
    fireEvent.click(await screen.findByRole('button', {name: 'Select Product'}));
    fireEvent.change(screen.getByLabelText('Search products'), {target:{value:'Herb'}});
    mockAuth.blocked = true;
    form.rerender(<NewPurchaseOrder />);
    expect(screen.getByRole('alertdialog')).toBeVisible();
    fireEvent.keyDown(document, {key:'Escape'});
    form.rerender(<NewPurchaseOrder />);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Search products')).toHaveValue('Herb');
  });

  it('keeps the picker keyboard focus inside the dialog and closes with Escape', async () => {
    render(<NewPurchaseOrder />);
    fireEvent.click(await screen.findByRole('button', { name: 'Select Product' }));
    const dialog = screen.getByRole('dialog', { name: /Select Product/ });
    const buttons = dialog.querySelectorAll('button');
    buttons[buttons.length - 1].focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(buttons[0]).toHaveFocus();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(dialog).not.toBeInTheDocument();
  });

  it('keeps unconfirmed rep costs hidden and prevents saving as admin even after a catalog retry', async () => {
    mockRpc.mockResolvedValue({ data: null, error: new Error('Lost') });
    const form = await fillValidPurchaseOrder();
    fireEvent.click(screen.getByRole('button', { name: 'Save as Draft' }));
    await screen.findByRole('alert');
    mockCatalog.failuresLeft = 1;
    mockAuth.role = 'admin';
    form.rerender(<NewPurchaseOrder />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(retry).toBeEnabled();
    fireEvent.click(retry);
    expect(await screen.findByText(/role changed/i)).toBeVisible();
    expect(screen.queryByDisplayValue('12.5')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save as Draft' })).toBeDisabled();
    expect(mockRpc).toHaveBeenCalledTimes(1);
  });

  it('allows corrections when the first submission is refused after recovering the draft', async () => {
    const draft = { data: { po_id: 'po-1', po_number: 'PO-1' }, error: null };
    mockRpc.mockResolvedValueOnce({ data: null, error: new Error('Save response lost') })
      .mockResolvedValueOnce(draft)
      .mockResolvedValueOnce({ data: null, error: { code: 'P0001', message: 'Submit refused' } });
    await fillValidPurchaseOrder();
    const submit = () => screen.getByRole('button', { name: 'Submit PO' });
    fireEvent.click(submit());
    await screen.findByRole('alert');
    fireEvent.click(submit());
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('Submission was refused.')));
    expect(mockRpc.mock.calls[1][1].p_idempotency_key).toBe(mockRpc.mock.calls[0][1].p_idempotency_key);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save Draft' })).toBeEnabled();
    expect(submit()).toBeEnabled();

    mockRpc.mockResolvedValueOnce(draft)
      .mockResolvedValueOnce({ data: { po_id: 'po-1', status: 'submitted' }, error: null });
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '3' } });
    fireEvent.click(submit());
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/purchase-orders/po-1', { replace: true }));
    expect(mockRpc.mock.calls[3]).toEqual(['save_purchase_order', expect.objectContaining({ p_po_id: 'po-1' })]);
    expect(mockRpc.mock.calls[4]).toEqual(['submit_purchase_order', expect.objectContaining({ p_po_id: 'po-1' })]);
  });

  it('requires the right submitted receipt and points to the order after a refused retry', async () => {
    mockRpc.mockResolvedValueOnce({ data: { po_id: 'po-1', po_number: 'PO-1' }, error: null })
      .mockResolvedValueOnce({ data: { po_id: 'other', status: 'submitted' }, error: null })
      .mockResolvedValueOnce({ data: null, error: { code: 'P0001', message: 'Order cancelled' } });
    await fillValidPurchaseOrder();
    fireEvent.click(screen.getByRole('button', { name: 'Submit PO' }));
    await screen.findByRole('alert');
    expect(mockNavigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Submit PO' }));
    const check = await screen.findByRole('link', { name: /Check order status/ });
    expect(check).toHaveAttribute('href', '/purchase-orders/po-1');
    expect(fireEvent.click(check)).toBe(false);
    expect(mockNavigate).toHaveBeenCalledWith('/purchase-orders/po-1');
    expect(screen.getByRole('button', { name: 'Submit PO' })).toBeDisabled();
    expect(screen.getByRole('alert')).not.toHaveTextContent(/retry the same/i);
    expect(mockRpc).toHaveBeenCalledTimes(3);
  });

  it.each(['closed', 'leaving'])('reports a refused first draft while the form is %s', async (stage) => {
    let finish!: (result: unknown) => void;
    mockRpc.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const form = await fillValidPurchaseOrder();
    fireEvent.click(screen.getByRole('button', { name: 'Submit PO' }));
    await waitFor(() => expect(finish).toBeDefined());
    const priorUrl = window.location.href;
    const priorState = window.history.state;
    try {
      if (stage === 'closed') form.unmount();
      else window.history.replaceState({ key: 'left' }, '', '/purchase-orders');
      await act(async () => finish({ data: null, error: { code: '42501', message: 'Draft denied' } }));
    } finally {
      window.history.replaceState(priorState, '', priorUrl);
    }
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'The draft was refused. No order was created.'));
    expect(mockRpc).toHaveBeenCalledTimes(1);
  });

  it('reports a late definitive submission refusal after the form closes', async () => {
    let finish!: (result: unknown) => void;
    mockRpc.mockImplementation((name: string) => name === 'submit_purchase_order'
      ? new Promise(resolve => { finish = resolve; })
      : Promise.resolve({ data: { po_id: 'po-1', po_number: 'PO-1' }, error: null }));
    const first = await fillValidPurchaseOrder();
    fireEvent.click(screen.getByRole('button', { name: 'Submit PO' }));
    await waitFor(() => expect(finish).toBeDefined());
    first.unmount();
    render(<NewPurchaseOrder />);
    finish({ data: null, error: { code: '42501', message: 'Submit denied' } });
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error', 'Submission was refused. Check the saved order.',
    ));
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('reports a late unconfirmed draft update after the form closes', async () => {
    let saveAttempts = 0;
    let finish!: (result: unknown) => void;
    mockRpc.mockImplementation((name: string) => {
      if (name !== 'save_purchase_order') return Promise.resolve({ data: {}, error: null });
      saveAttempts += 1;
      if (saveAttempts === 2) return new Promise(resolve => { finish = resolve; });
      return Promise.resolve({ data: { po_id: 'po-1', po_number: 'PO-1' }, error: null });
    });
    const first = await fillValidPurchaseOrder();
    fireEvent.click(screen.getByRole('button', { name: 'Save as Draft' }));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/purchase-orders/po-1', { replace: true }));
    mockNavigate.mockClear();
    fireEvent.change(screen.getByLabelText('Notes printed on the PO (optional)'), { target: { value: 'updated notes' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit PO' }));
    await waitFor(() => expect(finish).toBeDefined());
    first.unmount();
    render(<NewPurchaseOrder />);
    await act(async () => {
      finish({ data: null, error: new Error('Save response lost') });
      await Promise.resolve();
    });
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error', 'A purchase order update may have completed. Check the order list before retrying.',
    ));
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('keeps the product picker closed and the original retry key after an uncertain save', async () => {
    let finish!: (result: unknown) => void;
    const keys: string[] = [];
    mockGenerateIdempotencyKey.mockImplementation((operation: string) => {
      const key = `${operation}-fixed-retry-key`;
      keys.push(key);
      return key;
    });
    let saveAttempts = 0;
    mockRpc.mockImplementation((name: string) => {
      if (name !== 'save_purchase_order') return Promise.resolve({ data: {}, error: null });
      saveAttempts++;
      return saveAttempts === 1
        ? new Promise(resolve => { finish = resolve; })
        : Promise.resolve({ data: null, error: new Error('Retry response lost') });
    });
    await fillValidPurchaseOrder();
    fireEvent.click(screen.getByRole('button', { name: /Test Herbicide/ }));
    expect(screen.getByPlaceholderText('Search by name, SKU, or vendor...')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Save as Draft' }));
    await waitFor(() => expect(finish).toBeDefined());
    await act(async () => {
      finish({ data: null, error: new Error('Save response lost') });
      await Promise.resolve();
    });

    expect(screen.queryByPlaceholderText('Search by name, SKU, or vendor...')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Quantity for Test Herbicide')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save as Draft' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save as Draft' }));
    await waitFor(() => expect(saveAttempts).toBe(2));
    const saveCalls = mockRpc.mock.calls.filter(([name]) => name === 'save_purchase_order');
    expect(saveCalls).toHaveLength(2);
    expect(saveCalls[1][1].p_idempotency_key).toBe(saveCalls[0][1].p_idempotency_key);
  });

  it('keeps a delayed save with its first reorder and links the saved PO when a different reorder opens', async () => {
    let finish!: (result: unknown) => void;
    mockAuth.role = 'admin';
    mockCatalog.products = [product, secondProduct];
    mockSearch.value = '';
    mockSearch.location = { key: 'reorder-one', pathname: '/purchase-orders/new', search: '' };
    mockRpc.mockImplementation((name: string, args?: Record<string, unknown>) => {
      if (name === 'save_purchase_order') return new Promise(resolve => { finish = resolve; });
      if (name === 'get_product_vendors') {
        return Promise.resolve({
          data: [{ vendor_name: args?.p_product_id === 'product-2' ? 'Second Vendor' : 'Test Vendor', is_preferred: true, last_cost_cents: 1450 }],
          error: null,
        });
      }
      return Promise.resolve({ data: {}, error: null });
    });
    const form = await fillValidPurchaseOrder();
    fireEvent.click(screen.getByRole('button', { name: 'Save as Draft' }));
    await waitFor(() => expect(finish).toBeDefined());

    mockSearch.value = 'product=product-2';
    mockSearch.location = { key: 'reorder-two', pathname: '/purchase-orders/new', search: '?product=product-2' };
    form.rerender(<NewPurchaseOrder />);
    expect(screen.getByPlaceholderText('Enter or select vendor...')).toHaveValue('Test Vendor');
    expect(screen.getByRole('button', { name: 'Save as Draft' })).toBeDisabled();

    await act(async () => {
      finish({ data: { po_id: 'po-original', po_number: 'PO-ORIGINAL' }, error: null });
      await Promise.resolve();
    });
    expect(await screen.findByRole('status')).toHaveTextContent('PO-ORIGINAL was saved as a draft while you opened another reorder.');
    expect(await screen.findByRole('button', { name: /Second Herbicide/ })).toBeVisible();
    expect(screen.getByPlaceholderText('Enter or select vendor...')).toHaveValue('Second Vendor');
    await waitFor(() => expect(screen.getByDisplayValue('14.5')).toBeInTheDocument());
    expect(screen.getByRole('link', { name: 'View this order' })).toHaveAttribute('href', '/purchase-orders/po-original');
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it.each([
    { data: null, error: new Error('Save response lost') },
    { data: { po_id: 'po-retried' }, error: null },
  ])('keeps the newer reorder visible on retry after a lost or incomplete save %#', async (reply) => {
    let finishFirst!: (reply: unknown) => void;
    let attempts = 0;
    mockCatalog.products = [product, secondProduct];
    mockRpc.mockImplementation((name: string) => {
      if (name !== 'save_purchase_order') return Promise.resolve({ data: {}, error: null });
      attempts++;
      return attempts === 1
        ? new Promise(resolve => { finishFirst = resolve; })
        : Promise.resolve({ data: { po_id: 'po-retried', po_number: 'PO-RETRIED' }, error: null });
    });
    const form = await fillValidPurchaseOrder();
    const initialVendor = screen.getByPlaceholderText('Enter or select vendor...').getAttribute('value');
    fireEvent.click(screen.getByRole('button', { name: 'Save as Draft' }));
    await waitFor(() => expect(finishFirst).toBeDefined());
    await act(async () => { finishFirst(reply); });
    expect(await screen.findByRole('alert')).toHaveTextContent(/details are locked/i);

    mockSearch.value = 'product=product-2';
    mockSearch.location = { key: 'reorder-after-lost-save', pathname: '/purchase-orders/new', search: '?product=product-2' };
    form.rerender(<NewPurchaseOrder />);
    fireEvent.click(screen.getByRole('button', { name: 'Save as Draft' }));

    expect(await screen.findByRole('status')).toHaveTextContent('PO-RETRIED was saved as a draft while you opened another reorder.');
    expect(await screen.findByRole('button', { name: /Second Herbicide/ })).toBeVisible();
    expect(screen.getByPlaceholderText('Enter or select vendor...')).toHaveValue('Second Vendor');
    expect(screen.getByPlaceholderText('Enter or select vendor...')).not.toHaveValue(initialVendor);
    expect(mockRpc.mock.calls.filter(([name]) => name === 'save_purchase_order').map(([, args]) => args.p_idempotency_key))
      .toEqual([expect.any(String), expect.any(String)]);
    const saveCalls = mockRpc.mock.calls.filter(([name]) => name === 'save_purchase_order');
    expect(saveCalls[1][1].p_idempotency_key).toBe(saveCalls[0][1].p_idempotency_key);
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('keeps an uncertain create key after a retry is refused while a newer reorder is open', async () => {
    let saveAttempts = 0;
    const keys: string[] = [];
    mockGenerateIdempotencyKey.mockImplementation((operation: string) => {
      const key = `${operation}-retry-${keys.length + 1}`;
      keys.push(key);
      return key;
    });
    mockCatalog.products = [product, secondProduct];
    mockRpc.mockImplementation((name: string) => {
      if (name !== 'save_purchase_order') return Promise.resolve({ data: {}, error: null });
      saveAttempts++;
      return Promise.resolve(saveAttempts === 1
        ? { data: null, error: new Error('Save response lost') }
        : { data: null, error: { code: '42501', message: 'Retry authorization refused' } });
    });
    const form = await fillValidPurchaseOrder();
    fireEvent.click(screen.getByRole('button', { name: 'Save as Draft' }));
    await screen.findByRole('alert');
    mockSearch.value = 'product=product-2';
    mockSearch.location = { key: 'newer-reorder', pathname: '/purchase-orders/new', search: '?product=product-2' };
    form.rerender(<NewPurchaseOrder />);
    fireEvent.click(screen.getByRole('button', { name: 'Save as Draft' }));
    await waitFor(() => expect(saveAttempts).toBe(2));
    expect(mockRpc.mock.calls.filter(([name]) => name === 'save_purchase_order').map(([, args]) => args.p_idempotency_key))
      .toEqual([keys[0], keys[0]]);
    const saveCalls = mockRpc.mock.calls.filter(([name]) => name === 'save_purchase_order');
    expect(saveCalls[1][1].p_items).toEqual(saveCalls[0][1].p_items);
    expect(screen.getByPlaceholderText('Enter or select vendor...')).toHaveValue('Test Vendor');
    expect(screen.queryByRole('button', { name: /Second Herbicide/ })).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/details are locked/i);
    expect(screen.getByRole('button', { name: 'Submit PO' })).toBeDisabled();
  });

  it('describes a refused draft edit without claiming that the changes were saved', async () => {
    let finish!: (reply: unknown) => void;
    mockRpc.mockResolvedValueOnce({ data: { po_id: 'po-1', po_number: 'PO-1' }, error: null })
      .mockResolvedValueOnce({ data: null, error: { code: 'P0001', message: 'Submit refused' } })
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const form = await fillValidPurchaseOrder();
    fireEvent.click(screen.getByRole('button', {name:'Submit PO'}));
    await waitFor(() => expect(screen.getByRole('button', {name:'Save Draft'})).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Notes printed on the PO (optional)'), {target: {value:'Edited'}});
    fireEvent.click(screen.getByRole('button', {name:'Save Draft'}));
    await waitFor(() => expect(finish).toBeDefined());
    mockSearch.location = { key: 'another', pathname: '/purchase-orders/new', search: '' };
    form.rerender(<NewPurchaseOrder />);
    await act(async () => finish({ data: null, error: { code: 'P0001', message: 'Save refused' } }));
    expect(screen.getByRole('status')).toHaveTextContent('Changes to PO-1 were refused');
    expect(screen.getByRole('link', {name:'View this order'})).toHaveAttribute('href','/purchase-orders/po-1');
  });

  it('directs a refused retry to reconciliation without unlocking the original save', async () => {
    mockRpc.mockResolvedValueOnce({ data:null, error:new Error('No reply') })
      .mockResolvedValueOnce({ data:null, error:{ code:'P0001', message:'Incompatible unit' } });
    await fillValidPurchaseOrder();
    fireEvent.click(screen.getByRole('button',{name:'Save as Draft'}));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button',{name:'Save as Draft'}));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/ask an admin/i));
    expect(screen.getByRole('button',{name:'Save as Draft'})).toBeDisabled();
    expect(screen.getByRole('link',{name:'Check order list'})).toHaveAttribute('href','/purchase-orders');
  });

  it('links a saved draft and keeps the newer reorder after submission is refused', async () => {
    let finishSubmit!: (reply: unknown) => void;
    mockCatalog.products = [product, secondProduct];
    mockRpc.mockImplementation((name: string) => {
      if (name === 'save_purchase_order') return Promise.resolve({ data: { po_id: 'po-saved', po_number: 'PO-SAVED' }, error: null });
      if (name === 'submit_purchase_order') return new Promise(resolve => { finishSubmit = resolve; });
      return Promise.resolve({ data: {}, error: null });
    });
    const form = await fillValidPurchaseOrder();
    fireEvent.click(screen.getByRole('button', { name: 'Submit PO' }));
    await waitFor(() => expect(finishSubmit).toBeDefined());
    mockSearch.value = 'product=product-2';
    mockSearch.location = { key: 'newer-reorder-submit', pathname: '/purchase-orders/new', search: '?product=product-2' };
    form.rerender(<NewPurchaseOrder />);
    await act(async () => {
      finishSubmit({ data: null, error: { code: '42501', message: 'Submission refused' } });
      await Promise.resolve();
    });
    expect(await screen.findByRole('status')).toHaveTextContent('PO-SAVED was saved as a draft while you opened another reorder.');
    expect(screen.getByRole('link', { name: 'View this order' })).toHaveAttribute('href', '/purchase-orders/po-saved');
    expect(await screen.findByRole('button', { name: /Second Herbicide/ })).toBeVisible();
    expect(screen.getByPlaceholderText('Enter or select vendor...')).toHaveValue('Second Vendor');
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('loads the new reorder after a definitive refusal of the previous entry', async () => {
    let finish!: (result: unknown) => void;
    mockCatalog.products = [product, secondProduct];
    mockSearch.location = { key: 'first-entry', pathname: '/purchase-orders/new', search: '' };
    mockRpc.mockImplementation((name: string) => name === 'save_purchase_order'
      ? new Promise(resolve => { finish = resolve; })
      : Promise.resolve({ data: {}, error: null }));
    const form = await fillValidPurchaseOrder();
    fireEvent.click(screen.getByRole('button', { name: 'Save as Draft' }));
    await waitFor(() => expect(finish).toBeDefined());

    mockSearch.value = 'product=product-2';
    mockSearch.location = { key: 'second-entry', pathname: '/purchase-orders/new', search: '?product=product-2' };
    form.rerender(<NewPurchaseOrder />);
    expect(screen.getByRole('button', { name: 'Save as Draft' })).toBeDisabled();

    await act(async () => {
      finish({ data: null, error: { code: '42501', message: 'Save refused' } });
      await Promise.resolve();
    });

    expect(await screen.findByRole('button', { name: /Second Herbicide/ })).toBeVisible();
    expect(screen.getByPlaceholderText('Enter or select vendor...')).toHaveValue('Second Vendor');
    expect(screen.getByRole('button', { name: 'Save as Draft' })).toBeEnabled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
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
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error', expect.stringContaining('The submission result was not confirmed; it may already be submitted.'),
    ));
    expect(mockToast).not.toHaveBeenCalledWith('error', expect.stringContaining('has a saved draft'));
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

  it('keeps the draft controls locked and reuses the same key after a lost save reply', async () => {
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
    expect(screen.getByRole('button', { name: 'Add Item' })).toBeDisabled();
    expect(screen.getAllByRole('spinbutton')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Submit PO' }));

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/purchase-orders/po-2', { replace: true }));
    const saveCalls = mockRpc.mock.calls.filter(([name]) => name === 'save_purchase_order');
    expect(saveCalls).toHaveLength(2);
    expect(saveCalls[0][1].p_po_payload.po_number).toBeNull();
    expect(saveCalls[1][1].p_po_payload.po_number).toBeNull();
    expect(saveCalls[0][1].p_idempotency_key).toBe(saveCalls[1][1].p_idempotency_key);
  });

  it('loads the promoted admin cost after a pending rep save is definitively refused', async () => {
    let finish!: (result: unknown) => void;
    mockRpc.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ data: { po_id: 'po-1', po_number: 'PO-1' }, error: null });
    const form = await fillValidPurchaseOrder();
    fireEvent.click(screen.getByRole('button', { name: 'Save as Draft' }));
    await waitFor(() => expect(finish).toBeDefined());
    mockAuth.role = 'admin';
    await act(async () => form.rerender(<NewPurchaseOrder />));
    expect(screen.queryByDisplayValue('12.5')).not.toBeInTheDocument();
    await act(async () => finish({ data: null, error: { code: '42501', message: 'Save refused' } }));
    expect(await screen.findByDisplayValue('12.5')).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save as Draft' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledTimes(2));
    expect(mockRpc.mock.calls[1][1].p_items[0].unit_cost_cents).toBe(1250);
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

  it('reapplies a reorder lookup to the new line after browser Back and ignores the old reply', async () => {
    mockAuth.role = 'admin';
    mockSearch.value = 'product=product-1';
    mockSearch.location = { key: 'reorder-entry', pathname: '/purchase-orders/new', search: '?product=product-1' };
    let lookupCount = 0;
    let finishFirstLookup!: (result: unknown) => void;
    mockRpc.mockImplementation((name: string) => {
      if (name !== 'get_product_vendors') return Promise.resolve({ data: {}, error: null });
      lookupCount++;
      if (lookupCount === 1) return new Promise(resolve => { finishFirstLookup = resolve; });
      return Promise.resolve({ data: [{ vendor_name: 'Test Vendor', is_preferred: true, last_cost_cents: 980 }], error: null });
    });
    const form = render(<NewPurchaseOrder />);
    await waitFor(() => expect(finishFirstLookup).toBeDefined());

    mockSearch.value = '';
    mockSearch.location = { key: 'blank-entry', pathname: '/purchase-orders/new', search: '' };
    form.rerender(<NewPurchaseOrder />);
    await waitFor(() => expect(screen.getByPlaceholderText('Enter or select vendor...')).toHaveValue(''));

    mockSearch.value = 'product=product-1';
    mockSearch.location = { key: 'reorder-entry', pathname: '/purchase-orders/new', search: '?product=product-1' };
    form.rerender(<NewPurchaseOrder />);
    await waitFor(() => expect(lookupCount).toBe(2));
    await waitFor(() => expect(screen.getByDisplayValue('9.8')).toBeInTheDocument());

    await act(async () => {
      finishFirstLookup({ data: [{ vendor_name: 'Test Vendor', is_preferred: true, last_cost_cents: 1560 }], error: null });
      await Promise.resolve();
    });
    expect(screen.getByDisplayValue('9.8')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('15.6')).not.toBeInTheDocument();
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
