/**
 * KI-182: the Purchase Orders bulk Cancel sends a random retry code (not one built from the user and PO, which
 * anyone could work out and use first), and a retry after a failed cancel sends the same code again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const H = vi.hoisted(() => ({
  cancelKeys: [] as string[],
  cancelledIds: [] as string[],
  orders: [] as Array<Record<string, unknown>>,
  cancelReplies: [] as { data: unknown; error: unknown }[],
  toast: vi.fn(),
}));

function rows(data: unknown) {
  const q: Record<string, unknown> = new Proxy({}, {
    get(_t, prop) {
      if (prop === 'then') return (resolve: (v: unknown) => unknown) => Promise.resolve({ data, error: null, count: null }).then(resolve);
      return () => q;
    },
  });
  return q;
}

const PO = { id: 'po1', po_number: 'PO-1001', vendor: 'Acme Chem', status: 'submitted', created_at: '2026-10-01T12:00:00Z', expected_delivery_date: null, total_cost: 50 };

vi.mock('../lib/db', async () => {
  const actual = await vi.importActual<typeof import('../lib/db')>('../lib/db');
  const client = {
    from: (table: string) => rows(table === 'purchase_orders' ? H.orders : []),
    rpc: async (name: string, args: { p_po_id?: string; p_idempotency_key?: string }) => {
      if (name !== 'cancel_purchase_order') return { data: {}, error: null };
      H.cancelKeys.push(args.p_idempotency_key ?? '');
      H.cancelledIds.push(args.p_po_id ?? '');
      return H.cancelReplies.shift() ?? { data: { status: 'cancelled', po_id: args.p_po_id }, error: null };
    },
  };
  return { ...actual, supabase: client, supabaseUntyped: client };
});
vi.mock('../lib/sentry', () => ({ Sentry: { captureException: vi.fn(), captureMessage: vi.fn() } }));
vi.mock('../lib/activityLogger', () => ({ logActivity: vi.fn() }));
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ profile: { id: 'user-1', role: 'admin', full_name: 'Admin' }, role: 'admin', deniedPages: [] }),
}));
vi.mock('../components/ui/Toast', () => ({ useToast: () => ({ toast: H.toast }) }));

vi.mock('../components/purchase-orders/BulkPOImport', () => ({
  default: ({ open, onSuccess }: { open: boolean; onSuccess: (refs: { vendor: string; reference: string }[]) => void }) =>
    open ? <><button onClick={() => onSuccess([
      { vendor: 'Acme Chem', reference: 'INV.503-B' },
      { vendor: 'Acme Chem', reference: 'ABC-42' },
      { vendor: 'Acme Chem', reference: 'AB. 123' },
    ])}>Close after lost replies</button><button onClick={() => onSuccess([])}>Close successful batch</button></> : null,
}));

import PurchaseOrders from './PurchaseOrders';

beforeEach(() => {
  H.orders = [PO];
  H.cancelKeys = [];
  H.cancelledIds = [];
  H.cancelReplies = [];
  H.toast.mockClear();
});
afterEach(() => {
  const dismiss = screen.queryByRole('button', { name: 'Show all orders' });
  if (dismiss) fireEvent.click(dismiss);
  cleanup();
});

async function cancelSelected() {
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel POs' }));
  fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /Cancel 1 purchase order/ }));
}

describe('Purchase Orders bulk cancel retry code (KI-182)', () => {
  it.each([null, { status: 'cancelled', po_id: 'another' }, { status: 'submitted', po_id: 'po1' }])('allows a retry with the same key after an unexpected reply %j', async (data) => {
    H.cancelReplies.push({ data, error: null });
    render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    await screen.findByText('PO-1001');
    fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
    await cancelSelected();
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('error', expect.stringContaining('Failed to cancel PO PO-1001')));
    fireEvent.click(await screen.findByRole('button', { name: 'Select All' }));
    await cancelSelected();
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('success', 'Cancelled 1 purchase order(s)'));
    expect(H.cancelKeys[1]).toBe(H.cancelKeys[0]);
  });

  it('is random, not built from the user and PO, and a retry after a failure reuses it', async () => {
    H.cancelReplies.push({ data: null, error: { message: 'connection reset' } });
    render(<MemoryRouter initialEntries={['/purchase-orders']}><PurchaseOrders /></MemoryRouter>);
    expect(await screen.findByText('PO-1001')).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('checkbox').at(-1)!);
    await cancelSelected();
    await waitFor(() => expect(H.cancelKeys).toHaveLength(1));
    expect(H.toast).toHaveBeenCalledWith('error', expect.stringContaining('Failed to cancel PO PO-1001'));

    fireEvent.click(screen.getAllByRole('checkbox').at(-1)!);
    await cancelSelected();
    await waitFor(() => expect(H.cancelKeys).toHaveLength(2));

    const [first, retry] = H.cancelKeys;
    expect(first).not.toBe('cancel_purchase_order:user-1:po1');
    expect(first).toMatch(/^cancel_purchase_order:user-1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(retry).toBe(first);
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('success', 'Cancelled 1 purchase order(s)'));
  });

  it('finds an imported draft by supplier reference without matching unrelated notes', async () => {
    H.orders = [
      { ...PO, status: 'draft', notes: 'Imported from PDF: first.pdf. Vendor ref: INV.503-B. Vendor date: 2026-12-01' },
      { ...PO, id: 'po2', po_number: 'PO-1002', notes: 'Compare to INV.503-B' },
      { ...PO, id: 'po3', po_number: 'PO-1003', notes: 'Imported from PDF: INV.503-B.pdf. Vendor ref: ABC-42' },
    ];
    render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    await screen.findByText('PO-1003');
    const search = screen.getByRole('textbox', { name: 'Search purchase orders...' });
    fireEvent.change(search, { target: { value: 'inv.503-b' } });
    expect(screen.getByText('PO-1001')).toBeInTheDocument();
    expect(screen.getByText('Vendor ref: INV.503-B')).toBeInTheDocument();
    expect(screen.queryByText('PO-1002')).not.toBeInTheDocument();
    expect(screen.queryByText('PO-1003')).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: 'ABC-42' } });
    expect(screen.getByText('PO-1003')).toBeInTheDocument();
  });

  it('checks exact vendor and reference pairs on refreshed rows and retains the admin warning', async () => {
    render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    await screen.findByText('PO-1001');
    H.orders = [
      { ...PO, id: 'legacy', po_number: 'PO-legacy', notes: 'Imported from PDF: a.pdf. Vendor ref: AB. 123. Vendor date: 2026-12-01\nVendor ref: ABC-42' },
      { ...PO, id: 'extra', po_number: 'PO-extra', notes: 'Imported from PDF: a.pdf. Vendor ref: Other. Vendor ref: ABC-42' },
      { ...PO, id: 'wide', po_number: 'PO-wide', notes: 'Imported from PDF: a.pdf\nVendor ref: ＡＢＣ-42' },
      { ...PO, id: 'dotted', po_number: 'PO-dotted', notes: 'Imported from PDF: test.pdf\nVendor ref: AB. 123\nVendor date: 2026-12-01\nDelivery at noon' },
      { ...PO, id: 'fresh', po_number: 'PO-fresh', notes: 'Imported from PDF: first.pdf. Vendor ref: INV.503-B\nDelivery at noon' },
      { ...PO, id: 'other', po_number: 'PO-other', vendor: 'Other', notes: 'Imported from PDF: second.pdf. Vendor ref: ABC-42' },
      { ...PO, id: 'longer', po_number: 'PO-longer', notes: 'Imported from PDF: third.pdf. Vendor ref: ABC-420' },
      { ...PO, id: 'similar', po_number: 'ABC-42', notes: 'Different document' },
    ];
    fireEvent.click(screen.getByRole('button', { name: 'Import from PDF' }));
    fireEvent.click(screen.getByText('Close after lost replies'));
    expect(screen.queryByText('PO-1001')).not.toBeInTheDocument();
    expect(await screen.findByText('PO-fresh')).toBeInTheDocument();
    expect(screen.getAllByText('Vendor ref: AB. 123')).toHaveLength(2);
    expect(screen.getByText('PO-wide')).toBeInTheDocument();
    expect(screen.queryByText('PO-extra')).not.toBeInTheDocument();
    expect(screen.getByText('Vendor ref: INV.503-B')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('ask an admin');
    expect(screen.getByRole('alert')).toHaveTextContent('Acme Chem · ABC-42');
    expect(screen.queryByText('PO-other')).not.toBeInTheDocument();
    expect(screen.queryByText('PO-longer')).not.toBeInTheDocument();
    expect(screen.queryByText('ABC-42')).not.toBeInTheDocument();
    cleanup();
    render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Acme Chem · ABC-42');
    fireEvent.click(screen.getByRole('button', { name: 'Import from PDF' }));
    fireEvent.click(screen.getByText('Close successful batch'));
    await screen.findByText('PO-fresh');
    expect(screen.getByRole('alert')).toHaveTextContent('ask an admin');
    fireEvent.click(screen.getByRole('button', { name: 'Show all orders' }));
    expect(screen.getByText('PO-other')).toBeInTheDocument();
  });

  it('drops hidden selections and cancels only the rows matched by search', async () => {
    H.orders.push({ ...PO, id: 'po2', po_number: 'PO-1002', vendor: 'Second Vendor' });
    render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    expect(await screen.findByText('PO-1002')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
    expect(screen.getByText('2 selected')).toBeInTheDocument();

    const search = screen.getByRole('textbox', { name: 'Search purchase orders...' });
    fireEvent.change(search, { target: { value: 'no match' } });
    expect(screen.getByText(/ask an admin to check before importing again/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Select All' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel POs' })).not.toBeInTheDocument();

    fireEvent.change(search, { target: { value: 'Second Vendor' } });
    fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    expect(screen.queryByText('PO-1001')).not.toBeInTheDocument();
    await cancelSelected();
    await waitFor(() => expect(H.cancelledIds).toEqual(['po2']));
  });
});
