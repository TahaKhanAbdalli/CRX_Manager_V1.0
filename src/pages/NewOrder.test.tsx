import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { IDBFactory } from 'fake-indexeddb';
import NewOrder from './NewOrder';

const H = vi.hoisted(() => {
  const customer = { id: 'cust-1', name: 'Test Farm', farm_name: 'Test Farm', assigned_tier: 1, assigned_sales_rep: 'rep-1' };
  const reps = [{ id: 'rep-1', full_name: 'Test Rep One' }, { id: 'rep-2', full_name: 'Test Rep Two' }];
  const calls: Array<{ name: string; args?: unknown }> = [];
  // Chainable, awaitable query stub: customers reads return the link's customer, everything else is empty.
  function builder(rows: unknown[]): unknown {
    const result = { data: rows, error: null, count: rows.length };
    const proxy: unknown = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === 'then') return (resolve: (v: unknown) => unknown) => resolve(result);
        if (prop === 'single' || prop === 'maybeSingle') return () => Promise.resolve({ data: null, error: null });
        return () => proxy;
      },
      apply: () => proxy,
    });
    return proxy;
  }
  return {
    supabase: {
      from: (table: string) => builder(table === 'customers' ? [customer] : table === 'profile_public_view' ? reps : []),
      rpc: (name: string, args?: unknown) => { calls.push({ name, args }); return builder([]); },
    },
    calls,
    beforeFill: null as null | (() => void),
    toast: { toast: vi.fn() },
    navigate: vi.fn(),
    role: 'admin',
    isPhone: false,
  };
});

vi.mock('../lib/db', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  supabase: H.supabase,
  supabaseUntyped: H.supabase,
  assertRpcResult: (d: unknown) => d,
}));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ profile: { id: 'u1', role: H.role, full_name: 'Test Rep One' } }) }));
vi.mock('../components/ui/Toast', () => ({ useToast: () => H.toast }));
vi.mock('../lib/sentry', () => ({ Sentry: { captureException: vi.fn(), addBreadcrumb: vi.fn() } }));
vi.mock('../hooks/useGuardrails', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useCreditLimitCheck: () => ({ warning: null, check: () => Promise.resolve(true), dismiss: () => {} }),
}));
vi.mock('../lib/orderSalesRep', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/orderSalesRep')>();
  return {
    ...actual,
    useOrderSalesRep: (reps: Parameters<typeof actual.useOrderSalesRep>[0]) => {
      const rep = actual.useOrderSalesRep(reps);
      return { ...rep, applyCustomer: (c: Parameters<typeof rep.applyCustomer>[0]) => { H.beforeFill?.(); rep.applyCustomer(c); } };
    },
  };
});
vi.mock('../hooks/useIsPhone', () => ({ useIsPhone: () => H.isPhone }));
vi.mock('../lib/openBookings', () => ({
  fetchOpenBookings: () => Promise.resolve([{ id: 'booking-9', quote_number: 'Q-9', status: 'sent' }]),
}));
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useNavigate: () => H.navigate,
}));

function renderPage(url = '/orders/new?customer_id=cust-1') {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <NewOrder />
    </MemoryRouter>,
  );
}

describe('NewOrder', () => {
  beforeEach(() => {
    H.navigate.mockReset();
    H.role = 'admin';
    H.isPhone = false;
    localStorage.clear();
    // Create now saves the request in the browser's durable store before sending (#2826).
    globalThis.indexedDB = new IDBFactory();
    H.calls.length = 0;
    H.beforeFill = null;
  });

  it('the open-booking button opens that booking at /quotes/:id?draw=1', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Draw from booking Q-9/ }));
    expect(H.navigate).toHaveBeenCalledWith('/quotes/booking-9?draw=1');
  });

  it.each([true, false])('shows exactly one Create Order button (phone: %s)', async (isPhone) => {
    H.isPhone = isPhone;
    renderPage();
    expect(await screen.findAllByRole('button', { name: 'Create Order' })).toHaveLength(1);
    expect(screen.queryByTestId('order-bottom-bar') !== null).toBe(isPhone);
    expect(screen.getAllByText('Order total')).toHaveLength(1);
  });

  it('shows no order total to field staff', async () => {
    H.role = 'driver';
    renderPage();
    await screen.findByRole('button', { name: 'Create Order' });
    expect(screen.queryByText('Order total')).not.toBeInTheDocument();
  });

  // Week 4 item 5 screens (design approved 18 Nov).
  it("an admin's Sales rep starts with the customer's assigned rep and says where it came from", async () => {
    renderPage();
    expect(await screen.findByRole('button', { name: /Sales rep/ })).toHaveTextContent('Test Rep One');
    expect(await screen.findByText("From Test Farm's assigned rep.")).toBeInTheDocument();
  });

  it('a sales rep sees themselves, locked', async () => {
    H.role = 'sales_rep';
    renderPage();
    expect(await screen.findByRole('group', { name: 'Sales rep' })).toHaveTextContent('You · Test Rep One');
    expect(screen.queryByRole('button', { name: /Sales rep/ })).not.toBeInTheDocument();
  });

  it("Office's Sales rep starts with the customer's rep too (M8 Q5)", async () => {
    H.role = 'office';
    renderPage();
    expect(await screen.findByRole('button', { name: /Sales rep/ })).toHaveTextContent('Test Rep One');
    expect(await screen.findByText("From Test Farm's assigned rep.")).toBeInTheDocument();
  });

  // Sol screens r2 HIGH 1: a draft saved before the rep list loaded recorded no fill, so the customer's rep still fills.
  it("a draft saved before the rep list loaded still fills the customer's rep", async () => {
    localStorage.setItem('crx_form_draft_new-order', JSON.stringify({ savedAt: Date.now(), data: {
      customerId: 'cust-1', orderName: '', orderDate: '2026-12-01', customerPoNumber: '', notes: '', items: [], priceLater: false,
      salesRepId: null, salesRepFilled: null, salesRepFor: null,
    } }));
    renderPage('/orders/new');
    expect(await screen.findByText("From Test Farm's assigned rep.")).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Sales rep/ })).toHaveTextContent('Test Rep One');
  });

  // Sol screens r1 HIGH 1, on the page: a restored filled rep is kept when the customer now has another rep.
  it('a restored filled rep is kept; the customer\'s new rep is only offered', async () => {
    localStorage.setItem('crx_form_draft_new-order', JSON.stringify({ savedAt: Date.now(), data: {
      customerId: 'cust-1', orderName: '', orderDate: '2026-12-01', customerPoNumber: '', notes: '', items: [], priceLater: false,
      salesRepId: 'rep-2', salesRepFilled: 'rep-2', salesRepFor: 'cust-1',
    } }));
    renderPage('/orders/new');
    expect(await screen.findByText("Use the customer's rep, Test Rep One?")).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Sales rep/ })).toHaveTextContent('Test Rep Two');
  });

  it('a driver gets no Sales rep field', async () => {
    H.role = 'driver';
    renderPage();
    await screen.findByRole('button', { name: 'Create Order' });
    expect(screen.queryByText('Sales rep')).not.toBeInTheDocument();
  });

  // Sol HIGH 2 (#2838 rebuild, 4 Dec): a submit-ready draft with a customer and no saved rep. The restore and the fill
  // from the customer commit separately; a Create pressed on the restored form before the fill must not send no rep.
  it("Create pressed before the customer's rep is filled sends no create without the rep", async () => {
    localStorage.setItem('crx_form_draft_new-order', JSON.stringify({ savedAt: Date.now(), data: {
      customerId: 'cust-1', orderName: '', orderDate: '2026-12-01', customerPoNumber: '', notes: '', priceLater: false,
      items: [{ _key: 'k1', product_id: 'prod-1', product_name: 'Prod', quantity: 2, price_per_unit: 10, unit_cost: 5,
        unit_size: null, notes: null, profit: 10, net_margin: 50, total_price: 20, price_override: null }],
    } }));
    // The fill runs after the restored form is on screen: press Create on that form, just before the fill.
    H.beforeFill = () => {
      H.beforeFill = null;
      (screen.getByRole('button', { name: 'Create Order' }) as HTMLButtonElement).click();
    };
    renderPage('/orders/new');
    await screen.findByText("From Test Farm's assigned rep.");
    await waitFor(() => expect(H.beforeFill).toBeNull());
    expect(H.toast.toast).toHaveBeenCalledWith('error', 'The sales rep is still being filled from the customer. Try again in a moment.');
    expect(H.calls.filter((c) => c.name.startsWith('create_'))).toHaveLength(0);
    // Once filled, Create sends the customer's rep. The refused press settles after an await now, so wait for the button.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create Order' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Create Order' }));
    await waitFor(() => expect(H.calls.filter((c) => c.name.startsWith('create_'))).toHaveLength(1));
    expect(H.calls.find((c) => c.name.startsWith('create_'))?.args).toMatchObject({ p_salesman_id: 'rep-1' });
  });
});
