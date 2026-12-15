/**
 * KI-182: the Purchase Orders bulk Cancel sends a random retry code (not one built from the user and PO, which
 * anyone could work out and use first), and a retry after a failed cancel sends the same code again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';

const H = vi.hoisted(() => ({
  cancelKeys: [] as string[],
  cancelledIds: [] as string[],
  orders: [] as Array<Record<string, unknown>>,
  outstanding: [] as Array<Record<string, unknown>>,
  showOutstanding: false,
  cancelReplies: [] as Array<{ data: unknown; error: unknown } | Promise<{ data: unknown; error: unknown }>>,
  toast: vi.fn(),
  sessionUser: 'user-1' as string | null,
  sessionError: false,
  sessionResolvedError: false,
  sessionReads: 0,
  sessionFailureReads: [] as number[],
  failNoticeSessionReads: false,
  authListener: null as null | ((event: string, session: { user: { id: string } } | null) => void),
  profileUser: 'user-1',
  deferPOFetch: false,
  releasePOFetch: null as null | (() => void),
}));

function rows(data: unknown, deferred = false) {
  const q: Record<string, unknown> = new Proxy({}, {
    get(_t, prop) {
      if (prop === 'then') return (resolve: (v: unknown) => unknown) => (deferred
        ? new Promise<{ data: unknown; error: null; count: null }>((done) => { H.releasePOFetch = () => done({ data, error: null, count: null }); })
        : Promise.resolve({ data, error: null, count: null })).then(resolve);
      return () => q;
    },
  });
  return q;
}

const PO = { id: 'po1', po_number: 'PO-1001', vendor: 'Acme Chem', status: 'submitted', created_at: '2026-10-01T12:00:00Z', expected_delivery_date: null, total_cost: 50 };

vi.mock('../lib/db', async () => {
  const actual = await vi.importActual<typeof import('../lib/db')>('../lib/db');
  const client = {
    auth: { getSession: async () => {
      H.sessionReads++;
      if (H.sessionFailureReads.includes(H.sessionReads)) {
        return { data: { session: null }, error: new Error('temporary session lookup failure') };
      }
      if (H.sessionResolvedError) {
        H.sessionResolvedError = false;
        return { data: { session: null }, error: new Error('temporary session lookup failure') };
      }
      if (H.sessionError) {
        H.sessionError = false;
        throw new Error('temporary session lookup failure');
      }
      return { data: { session: H.sessionUser ? { user: { id: H.sessionUser } } : null } };
    }, onAuthStateChange: (callback: typeof H.authListener) => {
      H.authListener = callback;
      return { data: { subscription: { unsubscribe: () => { H.authListener = null; } } } };
    } },
    from: (table: string) => rows(
      table === 'purchase_orders' ? H.orders
        : table === 'purchase_order_items' ? (H.showOutstanding ? H.outstanding : []).filter((item) =>
          ['submitted', 'partially_received'].includes(String(H.orders.find((order) => order.id === item.purchase_order_id)?.status)),
        ).map((item) => ({
          ...item,
          purchase_orders: {
            ...(item.purchase_orders as Record<string, unknown>),
            status: H.orders.find((order) => order.id === item.purchase_order_id)?.status ?? 'cancelled',
          },
        }))
        : [],
      table === 'purchase_orders' && H.deferPOFetch,
    ),
    rpc: async (name: string, args: { p_po_id?: string; p_idempotency_key?: string }) => {
      if (name !== 'cancel_purchase_order') return { data: {}, error: null };
      if (H.failNoticeSessionReads) H.sessionFailureReads = Array.from({ length: 10 }, (_, index) => H.sessionReads + index + 1);
      H.cancelKeys.push(args.p_idempotency_key ?? '');
      H.cancelledIds.push(args.p_po_id ?? '');
      const reply = H.cancelReplies.shift() ?? { data: { status: 'cancelled', po_id: args.p_po_id }, error: null };
      return Promise.resolve(reply).then((result) => {
        const confirmed = result.data as { status?: string; po_id?: string } | null;
        if (!result.error && confirmed?.po_id === args.p_po_id && confirmed?.status === 'cancelled') {
          H.orders = H.orders.map((order) => order.id === args.p_po_id ? { ...order, status: 'cancelled' } : order);
        }
        return result;
      });
    },
  };
  return { ...actual, supabase: client, supabaseUntyped: client };
});
vi.mock('../lib/sentry', () => ({ Sentry: { captureException: vi.fn(), captureMessage: vi.fn() } }));
vi.mock('../lib/activityLogger', () => ({ logActivity: vi.fn() }));
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ profile: { id: H.profileUser, role: 'admin', full_name: 'Admin' }, role: 'admin', deniedPages: [] }),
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
  H.outstanding = [{
    id: 'poi1', purchase_order_id: 'po1', product_id: 'product1', product_name: 'Test Chem',
    quantity_ordered: 10, quantity_received: 0, unit_size: 'Gal', unit_cost: 5,
    product: { product_name: 'Test Chem', inventory_unit: 'Gal', unit_size: null },
    purchase_orders: { po_number: 'PO-1001', vendor: 'Acme Chem', status: 'submitted', expected_delivery_date: null },
  }];
  H.showOutstanding = false;
  H.cancelKeys = [];
  H.cancelledIds = [];
  H.cancelReplies = [];
  H.sessionUser = 'user-1';
  H.sessionError = false;
  H.sessionResolvedError = false;
  H.sessionReads = 0;
  H.sessionFailureReads = [];
  H.failNoticeSessionReads = false;
  H.authListener = null;
  H.deferPOFetch = false;
  H.releasePOFetch = null;
  H.profileUser = 'user-1';
  H.toast.mockClear();
});
afterEach(() => {
  const dismiss = screen.queryByRole('button', { name: 'Show all orders' });
  if (dismiss) fireEvent.click(dismiss);
  cleanup();
});

async function cancelSelected(count = 1) {
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel POs' }));
  fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: new RegExp(`Cancel ${count} purchase order`) }));
}

function PurchaseOrdersRouteSwitch() {
  const [showOrders, setShowOrders] = useState(true);
  return <>
    <button onClick={() => setShowOrders((visible) => !visible)}>{showOrders ? 'Leave PO list' : 'Return to PO list'}</button>
    {showOrders && <PurchaseOrders />}
  </>;
}

function CurrentPath() {
  const location = useLocation();
  return <output data-testid="current-path">{location.pathname}</output>;
}

describe('Purchase Orders bulk cancel retry code (KI-182)', () => {
  it('refreshes the list after a late New PO result', async () => {
    render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    await screen.findByText('PO-1001');
    H.orders = [{ ...PO, po_number: 'PO-NEW' }];
    fireEvent(window, new Event('purchase-orders-changed'));
    expect(await screen.findByText('PO-NEW')).toBeVisible();
  });

  it('withholds old rows while the post-cancellation read is pending', async () => {
    render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Select All' }));
    expect(screen.getByRole('button', { name: /Awaiting Receipt/ })).toBeVisible();
    H.deferPOFetch = true;
    H.cancelReplies.push({ data: { status: 'cancelled', po_id: 'po1' }, error: null });
    await cancelSelected();
    await waitFor(() => expect(H.releasePOFetch).toBeTruthy());
    expect(screen.queryByRole('button', { name: /Awaiting Receipt/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Select All' })).not.toBeInTheDocument();
    H.deferPOFetch = false;
    H.releasePOFetch?.();
    expect(await screen.findByText('PO-1001')).toBeVisible();
    expect(screen.getAllByText(/Cancelled/i).length).toBeGreaterThan(0);
  });

  it('keeps the confirmed batch going when the session lookup temporarily fails', async () => {
    render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    await screen.findByText('PO-1001');
    H.sessionError = true;
    fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
    await cancelSelected();
    await waitFor(() => expect(H.cancelledIds).toEqual(['po1']));
    expect(H.toast).toHaveBeenCalledWith('success', 'Cancelled 1 purchase order(s)');
  });

  it('keeps the confirmed batch going when getSession resolves with an error', async () => {
    render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    await screen.findByText('PO-1001');
    H.sessionResolvedError = true;
    fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
    await cancelSelected();
    await waitFor(() => expect(H.cancelledIds).toEqual(['po1']));
    expect(H.toast).toHaveBeenCalledWith('success', 'Cancelled 1 purchase order(s)');
    expect(H.toast).not.toHaveBeenCalledWith('warning', expect.stringContaining('sign-in change'));
  });

  it('shows a generic order-status warning when the cancellation account check fails', async () => {
    H.profileUser = 'warning-user';
    H.sessionUser = 'warning-user';
    H.cancelReplies.push({ data: null, error: { message: 'connection reset' } });
    render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    await screen.findByText('PO-1001');
    H.failNoticeSessionReads = true;
    fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
    await cancelSelected();
    await waitFor(() => expect(H.cancelledIds).toEqual(['po1']));
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith(
      'warning', 'We could not confirm your account during cancellation. Review order statuses before retrying.',
    ));
  });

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

  it('reuses the unresolved retry code after leaving and reopening the PO list', async () => {
    H.cancelReplies.push({ data: null, error: { message: 'connection reset' } });
    const firstVisit = render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    expect(await screen.findByText('PO-1001')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Select All' }));
    await cancelSelected();
    await waitFor(() => expect(H.cancelKeys).toHaveLength(1));
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('error', expect.stringContaining('Failed to cancel PO PO-1001')));
    const firstRetryKey = H.cancelKeys[0];

    firstVisit.unmount();
    render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    expect(await screen.findByText('PO-1001')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Select All' }));
    await cancelSelected();
    await waitFor(() => expect(H.cancelKeys).toHaveLength(2));

    expect(H.cancelKeys[1]).toBe(firstRetryKey);
  });

  it('names each pending order without offering to dismiss the batch and reports mixed results', async () => {
    H.orders.push({ ...PO, id: 'po2', po_number: 'PO-1002' });
    type Reply = { data: unknown; error: unknown };
    let finishFirst!: (value: Reply) => void;
    let finishSecond!: (value: Reply) => void;
    H.cancelReplies.push(new Promise<Reply>(resolve => { finishFirst = resolve; }),
      new Promise<Reply>(resolve => { finishSecond = resolve; }));
    render(<MemoryRouter><CurrentPath /><PurchaseOrdersRouteSwitch /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Select All' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel POs' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /Cancel 2 purchase orders/ }));
    expect(await screen.findByText('Cancelling PO-1001 (1 of 2)')).toBeVisible();
    const progressWarning = screen.getByText(/Moving to another page in the app/).textContent;
    fireEvent.click(screen.getByText('PO-1001'));
    expect(screen.getByTestId('current-path')).toHaveTextContent('/');
    const unloadDuringBatch = new Event('beforeunload', { cancelable: true });
    fireEvent(window, unloadDuringBatch);
    expect(unloadDuringBatch.defaultPrevented).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByText('Cancelling PO-1001 (1 of 2)')).toBeVisible();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel POs' })).not.toBeInTheDocument();
    expect(H.cancelledIds).toEqual(['po1']);
    fireEvent.click(screen.getByRole('button', { name: 'Leave PO list' }));
    const offPageUnload = new Event('beforeunload', { cancelable: true });
    fireEvent(window, offPageUnload);
    expect(offPageUnload.defaultPrevented).toBe(true);
    H.deferPOFetch = true;
    fireEvent.click(screen.getByRole('button', { name: 'Return to PO list' }));
    expect(await screen.findByText('Cancelling PO-1001 (1 of 2)')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Select All' })).not.toBeInTheDocument();
    H.deferPOFetch = false;
    H.releasePOFetch?.();
    await screen.findByRole('button', { name: /Outstanding Items/ });
    H.showOutstanding = true;
    fireEvent.click(screen.getByRole('button', { name: /Outstanding Items/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Download PDF' })).toBeDisabled();
    expect(await screen.findByText(/Outstanding items will refresh/)).toBeVisible();
    const totalsWhileBusy = screen.queryByText('Total Qty');
    finishFirst({ data: { po_id: 'po1', status: 'cancelled' }, error: null });
    await waitFor(() => expect(H.cancelledIds).toEqual(['po1', 'po2']));
    expect(await screen.findByText('Cancelling PO-1002 (2 of 2)')).toBeVisible();
    finishSecond({ data: null, error: { message: 'refused' } });
    await waitFor(() => expect(screen.queryByText(/Cancelling PO/)).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'All POs' }));
    await waitFor(() => expect(within(screen.getByText('PO-1001').closest('tr')!).getByText('cancelled')).toBeInTheDocument());
    const unloadAfterBatch = new Event('beforeunload', { cancelable: true });
    fireEvent(window, unloadAfterBatch);
    expect(unloadAfterBatch.defaultPrevented).toBe(false);
    expect(totalsWhileBusy).toBeNull();
    expect(progressWarning).toMatch(/requests already sent may still complete/i);
    expect(H.cancelledIds).toEqual(['po1', 'po2']);
    expect(H.toast).toHaveBeenCalledWith('success', 'Cancelled 1 purchase order(s)');
    expect(H.toast).toHaveBeenCalledWith('error', expect.stringContaining('PO-1002'));
  });

  it('reports the confirmed and unsent counts if two checks fail between cancellations', async () => {
    H.orders.push({ ...PO, id: 'po2', po_number: 'PO-1002' });
    render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Select All' }));
    H.sessionFailureReads = [H.sessionReads + 2, H.sessionReads + 3];
    await cancelSelected(2);
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('warning', expect.stringContaining('1 confirmed, 0 unconfirmed, 1 not attempted')));
    expect(H.cancelledIds).toEqual(['po1']);
  });

  it('stops before sending if a second lookup cannot confirm the account', async () => {
    render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Select All' }));
    H.sessionError = true;
    H.sessionResolvedError = true;
    await cancelSelected();
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('warning', expect.stringContaining('could not confirm')));
    expect(H.cancelledIds).toEqual([]);
  });

  it('retains interrupted counts when showing them requires another session check', async () => {
    H.orders.push({ ...PO, id: 'po2', po_number: 'PO-1002' });
    const list = render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Select All' }));
    H.sessionFailureReads = [2, 3, 4].map(n => n + H.sessionReads);
    await cancelSelected(2);
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('warning', expect.stringContaining('could not confirm')));
    list.unmount();
    render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('warning', expect.stringContaining('1 confirmed, 0 unconfirmed, 1 not attempted')));
    expect(H.cancelledIds).toEqual(['po1']);
  });

  it('uses the final account check to deliver the result without another account lookup', async () => {
    let finish!: (reply: { data: unknown; error: unknown }) => void;
    H.cancelReplies.push(new Promise((resolve) => { finish = resolve; }));
    render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Select All' }));
    await cancelSelected();
    await waitFor(() => expect(H.cancelledIds).toEqual(['po1']));
    const before = H.sessionReads;
    finish({ data: { status: 'cancelled', po_id: 'po1' }, error: null });
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('success', 'Cancelled 1 purchase order(s)'));
    expect(H.sessionReads - before).toBe(1);
  });

  it('keeps a notice for the sender when the final account check stays unavailable', async () => {
    let finish!: (reply: { data: unknown; error: unknown }) => void;
    H.cancelReplies.push(new Promise((resolve) => { finish = resolve; }));
    const view = render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Select All' }));
    await cancelSelected();
    await waitFor(() => expect(H.cancelledIds).toEqual(['po1']));
    view.unmount();
    H.sessionError = true;
    H.sessionResolvedError = true;
    finish({ data: { status: 'cancelled', po_id: 'po1' }, error: null });
    await waitFor(() => expect(H.sessionError).toBe(false));
    expect(H.toast).not.toHaveBeenCalledWith('success', expect.any(String));
    render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('warning', expect.stringContaining('could not confirm')));
    expect(H.cancelledIds).toEqual(['po1']);
  });

  it('stops the remaining batch after the signed-in account changes', async () => {
    H.orders.push({ ...PO, id: 'po2', po_number: 'PO-1002' });
    let finish!: (reply: { data: unknown; error: unknown }) => void;
    H.cancelReplies.push(new Promise((resolve) => { finish = resolve; }));
    const view = render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Select All' }));
    await cancelSelected(2);
    await waitFor(() => expect(H.cancelledIds).toEqual(['po1']));
    expect(await screen.findByText('Cancelling PO-1001 (1 of 2)')).toBeVisible();
    H.sessionUser = 'user-2';
    H.profileUser = 'user-2';
    finish({ data: { status: 'cancelled', po_id: 'po1' }, error: null });
    await waitFor(() => expect(screen.queryByText(/(?:Preparing cancellation|Cancelling PO)/)).not.toBeInTheDocument());
    await waitFor(() => expect(H.cancelledIds).toEqual(['po1']));
    expect(H.cancelledIds).toEqual(['po1']);
    expect(H.toast).not.toHaveBeenCalledWith('warning', expect.any(String));
    view.unmount();
    H.sessionUser = 'user-1';
    H.profileUser = 'user-1';
    render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('warning', expect.stringContaining('Your account changed while purchase orders were being cancelled')));
    expect(H.cancelledIds).toEqual(['po1']);
  });

  it('shows the original account a generic notice when the account changes during the final cancellation', async () => {
    let finish!: (reply: { data: unknown; error: unknown }) => void;
    H.cancelReplies.push(new Promise((resolve) => { finish = resolve; }));
    const view = render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Select All' }));
    await cancelSelected();
    await waitFor(() => expect(H.cancelledIds).toEqual(['po1']));

    H.sessionUser = 'user-2';
    H.profileUser = 'user-2';
    view.rerender(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    finish({ data: { status: 'cancelled', po_id: 'po1' }, error: null });
    await waitFor(() => expect(screen.queryByText(/Cancelling PO/)).not.toBeInTheDocument());
    expect(H.toast).not.toHaveBeenCalledWith('success', 'Cancelled 1 purchase order(s)');

    H.sessionUser = 'user-1';
    H.profileUser = 'user-1';
    view.rerender(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith(
      'warning', 'Your account changed while purchase orders were being cancelled. 1 confirmed, 0 unconfirmed, 0 not attempted. Review order statuses before retrying.',
    ));
    expect(H.toast).not.toHaveBeenCalledWith('warning', expect.stringContaining('PO-1001'));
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
    expect(screen.getByRole('button', { name: /^Draft \d+$/i })).toBeDisabled();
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
    expect(screen.getByRole('button', { name: /^Draft \d+$/i })).toBeEnabled();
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
