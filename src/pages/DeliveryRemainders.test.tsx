import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildInMemoryQuery } from '../test-utils/inMemoryQuery';
import DeliveryRemainders from './DeliveryRemainders';

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  navigate: vi.fn(),
  rpc: vi.fn(),
  from: vi.fn(),
  deniedPages: [] as string[],
  rows: [] as Record<string, unknown>[],
}));

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return {
    ...actual,
    useNavigate: () => mocks.navigate,
  };
});
vi.mock('../components/ui/Toast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ profile: { id: 'sales-user', role: 'sales_rep' }, deniedPages: mocks.deniedPages }),
}));
vi.mock('../lib/db', () => ({
  supabase: { from: mocks.from, rpc: mocks.rpc },
  sanitizeError: (error: unknown) => String(error),
  assertRpcResult: (data: unknown) => data,
}));

const remainder = (status = 'pending', followupDeliveryId: string | null = null) => ({
  id: 'remainder-1',
  original_delivery_id: 'delivery-1',
  order_id: 'order-1',
  customer_id: 'customer-1',
  product_id: 'product-1',
  quantity_remaining: 2,
  unit_size: 'Gal',
  status,
  followup_delivery_id: followupDeliveryId,
  created_at: '2026-11-26T16:00:00.000Z',
  customer: { farm_name: 'Test Farm' },
  product: { product_name: 'Test Product' },
  original_delivery: { delivery_number: 'DEL-801' },
  order: { order_number: 'ORD-129' },
});

function renderPage() {
  return render(<MemoryRouter><DeliveryRemainders /></MemoryRouter>);
}

describe('Delivery Remainders list', () => {
  beforeEach(() => {
    mocks.toast.mockReset();
    mocks.navigate.mockReset();
    mocks.rpc.mockReset();
    mocks.deniedPages = [];
    mocks.rows = [remainder()];
    window.history.replaceState(null, '', '/delivery-remainders');
    mocks.from.mockImplementation(() => buildInMemoryQuery(mocks.rows));
  });

  afterEach(() => vi.clearAllMocks());

  it('waits for the read before showing summary counts', async () => {
    renderPage();
    expect(screen.queryByText('Pending Items')).not.toBeInTheDocument();
    expect(await screen.findByText('Pending Items')).toBeInTheDocument();
  });

  it('finds an item by order number and explains when a status filter excludes it', async () => {
    renderPage();
    expect(await screen.findByText('ORD-129')).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('Search remainders...'), { target: { value: 'ORD-129' } });
    expect(screen.getByText('Test Product')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Filter by status'), { target: { value: 'scheduled' } });
    expect(screen.getByText('No remainders match these filters')).toBeInTheDocument();
    expect(screen.queryByText('Test Product')).not.toBeInTheDocument();
  });

  it('keeps the current follow-up navigation for users who can open Deliveries', async () => {
    mocks.rpc.mockResolvedValue({ data: { delivery_id: 'followup-1', delivery_number: 'DEL-802', item_count: 1 }, error: null });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Follow-up' }));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/deliveries/followup-1'));
    expect(mocks.toast).toHaveBeenCalledWith('success', expect.stringContaining('DEL-802'));
  });

  it('refreshes the list and confirms success for a Remainders-only rep', async () => {
    mocks.deniedPages = ['deliveries'];
    mocks.rpc.mockImplementation(async () => {
      mocks.rows = [remainder('scheduled', 'followup-1')];
      return { data: { delivery_id: 'followup-1', delivery_number: 'DEL-802', item_count: 1 }, error: null };
    });
    renderPage();
    fireEvent.change(screen.getByLabelText('Filter by status'), { target: { value: '' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Follow-up' }));
    expect(await screen.findByText('scheduled')).toBeInTheDocument();
    expect(mocks.from).toHaveBeenCalledTimes(2);
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith('success', expect.stringContaining('DEL-802'));
    expect(screen.queryByRole('button', { name: 'View Follow-up' })).not.toBeInTheDocument();
    expect(screen.getByText('DEL-801').tagName).not.toBe('BUTTON');
  });

  it('keeps other follow-up buttons disabled until the current operation finishes', async () => {
    mocks.deniedPages = ['deliveries'];
    mocks.rows.push({ ...remainder(), id: 'remainder-2', original_delivery_id: 'delivery-2' });
    let finish!: (result: unknown) => void;
    mocks.rpc.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    renderPage();
    const [first, second] = await screen.findAllByRole('button', { name: 'Follow-up' });
    fireEvent.click(first);
    expect(second).toBeDisabled();
    fireEvent.click(second);
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    finish({ data: { delivery_id: 'followup-1', delivery_number: 'DEL-802', item_count: 1 }, error: null });
    await waitFor(() => expect(second).toBeEnabled());
  });

  it.each(['address-change', 'unmount'] as const)('does not navigate after a late save (%s)', async (exit) => {
    let resolveRpc!: (value: unknown) => void;
    mocks.rpc.mockReturnValue(new Promise((resolve) => { resolveRpc = resolve; }));
    const page = renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Follow-up' }));
    if (exit === 'unmount') page.unmount();
    else window.history.replaceState(null, '', '/orders');
    resolveRpc({ data: { delivery_id: 'followup-1', delivery_number: 'DEL-802', item_count: 1 }, error: null });
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('success', expect.stringContaining('DEL-802')));
    expect(mocks.navigate).not.toHaveBeenCalled();
  });
});
