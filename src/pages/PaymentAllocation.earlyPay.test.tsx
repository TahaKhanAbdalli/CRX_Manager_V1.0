/**
 * PaymentAllocation.earlyPay.test.tsx — M5: the early-pay discount line on Record Payment (approved mockup, 1 Dec):
 * the offer with Fill, the filled line with Undo, a near miss, an offer ended by the payment date, the check-matches
 * hint, the discount in the totals bar and in the success card (read back from get_invoice_early_pay).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
// One router package for the page and the test, as useUnsavedChanges' useBlocker comes from
// 'react-router' (the same setup as QuoteBuilder.saveNavigation.test.tsx).
import { createMemoryRouter, RouterProvider } from 'react-router';
vi.mock('react-router-dom', async () => vi.importActual('react-router'));

const { mockFrom, mockRpc, mockToast, mockAuth, idemKeyGeneration } = vi.hoisted(() => ({
  mockAuth: { role: 'admin', deniedPages: [] as string[] },
  idemKeyGeneration: { n: 0 },
  mockFrom: vi.fn(),
  mockRpc: vi.fn().mockImplementation(() => Promise.resolve({ data: null, error: null })),
  mockToast: vi.fn(),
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

vi.mock('../lib/db', () => ({
  supabase: { from: mockFrom, rpc: mockRpc },
  checkMutationResult: vi.fn(),
  assertRpcResult: vi.fn((d) => d),
  sanitizeError: vi.fn((e: unknown) => (e as Error)?.message || 'Error'),
  hasRpcCode: (e: unknown, code: string) => String((e as { message?: unknown } | null)?.message ?? '').startsWith(code),
  rpcAuthErrorMessage: (e: unknown) => (String((e as { message?: unknown } | null)?.message ?? '').startsWith('ACTOR_MISMATCH') ? 'Your sign-in could not be verified.' : null),
  RpcErrorCodes: new Proxy({}, { get: (_target, name) => name }),
}));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ profile: { id: 'user-1', role: mockAuth.role, full_name: 'Test User' }, role: mockAuth.role, deniedPages: mockAuth.deniedPages }),
}));

vi.mock('../components/ui/Toast', () => ({
  useToast: () => ({ toast: mockToast }),
}));

vi.mock('../hooks/useIdempotencyKey', () => ({
  // A reset hands out a new key, so a test that expects one key across retries fails if one is reset.
  useIdempotencyKey: () => ({
    getKey: () => `test-idem-key-${idemKeyGeneration.n}`,
    resetKey: () => { idemKeyGeneration.n += 1; },
    getKeyFor: () => 'test-idem-key',
    resetKeyFor: vi.fn(),
  }),
}));

// parseCents is deliberately NOT mocked: the real parser refuses more than two
// decimals (null) and a rounding stand-in would let this page's refusal branches
// pass whether or not they work (2026-09-03).

import PaymentAllocation from './PaymentAllocation';

// A data router, as in the app, so the unsaved-changes guard (useBlocker) runs for real.
function renderPayments() {
  const router = createMemoryRouter(
    [
      { path: '/payments', element: <PaymentAllocation /> },
      { path: '/elsewhere', element: <p>Somewhere else</p> },
    ],
    { initialEntries: ['/payments'] },
  );
  return { router, ...render(<RouterProvider router={router} />) };
}

const customer = { id: 'cust-1', farm_name: 'Hartley Farms', account_number: '1042', prepay_balance_cents: 0 };
const inv = (id: string, number: string, balance: number, offer: number, date: string | null, invoiceDate = '2026-11-20') => ({
  id, invoice_number: number, invoice_date: invoiceDate, due_date: null, invoice_type: 'chemical_sale',
  total_amount_cents: balance, balance_cents: balance, discount_earned_cents: offer, discount_date: date,
});

// The invoices on screen, so the early-pay read answers with each one's offer and date unless a test says otherwise.
let listed: Array<{ id: string; discount_earned_cents: number; discount_date: string | null }> = [];
function tables(invoices: unknown[]) {
  listed = invoices as typeof listed;
  mockFrom.mockImplementation((table: string) => buildChain(
    table === 'customers' ? { data: [customer], error: null }
      : table === 'invoices' ? { data: invoices, error: null, count: invoices.length } as { data: unknown; error: unknown }
        : { data: [], error: null, count: 0 } as { data: unknown; error: unknown },
  ));
}

async function pickCustomer() {
  renderPayments();
  fireEvent.change(screen.getByPlaceholderText('Search by name or account #...'), { target: { value: 'Hart' } });
  fireEvent.click(await screen.findByRole('option', { name: /Hartley Farms/ }));
}

// get_invoice_early_pay as the database answers it on load: offers still open unless a test says otherwise.
function earlyPayRead(overrides: Record<string, { blocked?: string | null; taken_cents?: number; offer_cents?: number; discount_date?: string | null }> = {}) {
  return (ids: string[]) => ({ data: ids.map((id) => {
    const row = listed.find((i) => i.id === id);
    return { invoice_id: id, offer_cents: row?.discount_earned_cents ?? 0, discount_date: row?.discount_date ?? null, blocked: null, taken_cents: 0, ...(overrides[id] ?? {}) };
  }), error: null });
}

describe('Record Payment: early-pay discount (M5)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const read = earlyPayRead();
    mockRpc.mockImplementation((name: string, args?: { p_invoice_ids?: string[] }) => Promise.resolve(name === 'get_invoice_early_pay'
      ? read(args?.p_invoice_ids ?? []) : { data: null, error: null }));
  });
  afterEach(() => cleanup());

  it('offers the discount, fills the discounted amount, shows it in the totals and moves focus to Undo', async () => {
    tables([inv('i-37', 'CS-2026-0037', 123700, 2474, '2099-12-11')]);
    await pickCustomer();
    expect(await screen.findByText(/Early-pay discount/)).toBeInTheDocument();
    expect(screen.getByText('$24.74')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '1212.26' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fill $1,212.26 on CS-2026-0037 to take the $24.74 discount' }));
    expect(screen.getByLabelText('Allocate to CS-2026-0037')).toHaveValue('1212.26');
    expect(screen.getByText(/\$1,212\.26 filled: pays in full with the early-pay discount\./)).toBeInTheDocument();
    const undo = screen.getByRole('button', { name: 'Undo the fill on CS-2026-0037' });
    await waitFor(() => expect(undo).toHaveFocus());
    const totals = screen.getByRole('region', { name: 'Payment totals' });
    expect(within(totals).getByText('$24.74')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('CS-2026-0037: early-pay discount $24.74 will be taken.');
    fireEvent.click(undo);
    expect(screen.getByLabelText('Allocate to CS-2026-0037')).toHaveValue('');
  });

  it('Undo puts back what Fill replaced', async () => {
    tables([inv('i-37', 'CS-2026-0037', 123700, 2474, '2099-12-11')]);
    await pickCustomer();
    await screen.findByText(/Early-pay discount/);
    fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '1230' } });
    fireEvent.change(screen.getByLabelText('Allocate to CS-2026-0037'), { target: { value: '1230' } });
    fireEvent.click(screen.getByRole('button', { name: /^Fill \$1,212\.26/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Undo the fill on CS-2026-0037' }));
    expect(screen.getByLabelText('Allocate to CS-2026-0037')).toHaveValue('1230.00');
  });

  it('uses the offer and date from the database read, not the list (Sol H4)', async () => {
    tables([inv('i-37', 'CS-2026-0037', 123700, 2474, '2099-12-11')]);
    const read = earlyPayRead({ 'i-37': { offer_cents: 1000, discount_date: '2099-12-20' } });
    mockRpc.mockImplementation((name: string, args?: { p_invoice_ids?: string[] }) => Promise.resolve(name === 'get_invoice_early_pay'
      ? read(args?.p_invoice_ids ?? []) : { data: null, error: null }));
    await pickCustomer();
    expect(await screen.findByText('$10.00')).toBeInTheDocument();
    expect(screen.getByText('Dec 20, 2099')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Fill \$1,227\.00 on CS-2026-0037/ })).toBeInTheDocument();
  });

  it('Undo on one invoice puts back only what its own Fill changed (Sol H5)', async () => {
    tables([inv('i-37', 'CS-2026-0037', 123700, 2474, '2099-12-11'), inv('i-41', 'CS-2026-0041', 85620, 1712, '2099-12-11')]);
    await pickCustomer();
    await screen.findAllByText(/Early-pay discount/);
    fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '5000' } });
    fireEvent.click(screen.getByRole('button', { name: /^Fill \$1,212\.26 on CS-2026-0037/ }));
    fireEvent.click(screen.getByRole('button', { name: /^Fill \$839\.08 on CS-2026-0041/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Undo the fill on CS-2026-0037' }));
    expect(screen.getByLabelText('Allocate to CS-2026-0037')).toHaveValue('');
    expect(screen.getByLabelText('Allocate to CS-2026-0041')).toHaveValue('839.08');
  });

  it('never offers a discount the database has ruled out or already took (Sol r1)', async () => {
    tables([inv('i-37', 'CS-2026-0037', 71226, 2474, '2099-12-11'), inv('i-38', 'CS-2026-0038', 121226, 2474, '2099-12-11')]);
    const read = earlyPayRead({ 'i-37': { blocked: 'late' }, 'i-38': { taken_cents: 2474 } });
    mockRpc.mockImplementation((name: string, args?: { p_invoice_ids?: string[] }) => Promise.resolve(name === 'get_invoice_early_pay'
      ? read(args?.p_invoice_ids ?? []) : { data: null, error: null }));
    await pickCustomer();
    expect(await screen.findByText(/No early-pay discount: an earlier payment on this invoice was dated after Dec 11, 2099\./)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Fill/ })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Allocate to CS-2026-0038')).not.toHaveAttribute('aria-describedby');
  });

  it('shows no early-pay line when the read is missing (before the migration)', async () => {
    tables([inv('i-37', 'CS-2026-0037', 123700, 2474, '2099-12-11')]);
    mockRpc.mockImplementation(() => Promise.resolve({ data: null, error: { code: 'PGRST202', message: 'not found' } }));
    await pickCustomer();
    expect(await screen.findByLabelText('Allocate to CS-2026-0037')).not.toHaveAttribute('aria-describedby');
    expect(screen.queryByText(/Early-pay discount/)).not.toBeInTheDocument();
  });

  it('turns Fill off when the check is used up, and warns on a near miss with the discounted amount', async () => {
    tables([inv('i-37', 'CS-2026-0037', 123700, 2474, '2099-12-11')]);
    await pickCustomer();
    await screen.findByText(/Early-pay discount/);
    expect(screen.getByRole('button', { name: /^Fill \$1,212\.26 on CS-2026-0037/ })).toBeDisabled();
    expect(screen.getByText('Not enough left of this check')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '1230' } });
    fireEvent.change(screen.getByLabelText('Allocate to CS-2026-0037'), { target: { value: '1230' } });
    expect(screen.getByText('Leaves $7.00 owing, so no early-pay discount.')).toBeInTheDocument();
    expect(screen.getByText(/\(\$17\.74 of the check goes to prepay\)/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Allocate to CS-2026-0037'), { target: { value: '500' } });
    expect(screen.getByText(/Part payment: no discount yet\. It is taken if the rest \(\$712\.26\)/)).toBeInTheDocument();
  });

  it('says an offer ended when the payment date is past it, and shows nothing without an offer', async () => {
    tables([inv('i-29', 'CS-2026-0029', 64000, 1280, '2020-11-20'), inv('i-40', 'CS-2026-0040', 50000, 0, null)]);
    await pickCustomer();
    expect(await screen.findByText(/Early-pay discount ended Nov 20, 2020/)).toBeInTheDocument();
    expect(screen.getAllByText(/Early-pay discount/)).toHaveLength(1);
    expect(screen.getByLabelText('Allocate to CS-2026-0029')).toHaveAttribute('aria-describedby', 'early-pay-i-29');
    expect(screen.getByLabelText('Allocate to CS-2026-0040')).not.toHaveAttribute('aria-describedby');
  });

  it('names the invoice a check matches with its discount and fills only that one', async () => {
    tables([inv('i-29', 'CS-2026-0029', 64000, 0, null, '2026-11-10'), inv('i-37', 'CS-2026-0037', 123700, 2474, '2099-12-11')]);
    await pickCustomer();
    await screen.findByText(/Early-pay discount/);
    fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '1212.26' } });
    fireEvent.click(screen.getByRole('button', { name: /Auto-Allocate/ }));
    expect(screen.getByText(/This check matches/)).toHaveTextContent('This check matches CS-2026-0037 with its early-pay discount. It is allocated to other invoices now.');
    fireEvent.click(screen.getByRole('button', { name: 'Fill CS-2026-0037' }));
    expect(screen.getByLabelText('Allocate to CS-2026-0029')).toHaveValue('');
    expect(screen.getByLabelText('Allocate to CS-2026-0037')).toHaveValue('1212.26');
    expect(screen.queryByText(/This check matches/)).not.toBeInTheDocument();
  });

  it('names the discount taken in the success card, read back from the database', async () => {
    tables([inv('i-37', 'CS-2026-0037', 123700, 2474, '2099-12-11')]);
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'allocate_payment'
      ? { data: { success: true, allocation_set_id: 'set-1', total_allocated_cents: 121226, prepay_created_cents: 0, invoices_paid: 1 }, error: null }
      : name === 'get_invoice_early_pay' ? { data: [{ invoice_id: 'i-37', offer_cents: 2474, discount_date: '2099-12-11', taken_cents: mockRpc.mock.calls.some(([n]) => n === 'allocate_payment') ? 2474 : 0, blocked: null }], error: null }
        : { data: null, error: null }));
    await pickCustomer();
    await screen.findByText(/Early-pay discount/);
    fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '1212.26' } });
    fireEvent.change(screen.getByLabelText('Check #'), { target: { value: '4471' } });
    fireEvent.click(screen.getByRole('button', { name: /^Fill \$1,212\.26/ }));
    fireEvent.click(screen.getByRole('button', { name: /Apply Payment/ }));
    expect(await screen.findByText(/early-pay discount \$24\.74 taken on CS-2026-0037/)).toBeInTheDocument();
    expect(mockRpc).toHaveBeenCalledWith('get_invoice_early_pay', { p_invoice_ids: ['i-37'] });
  });

  it('says the offer was withdrawn and what is still owed when the save took no discount (S4, Taha 8 Dec)', async () => {
    tables([inv('i-37', 'CS-2026-0037', 123700, 2474, '2099-12-11')]);
    mockRpc.mockImplementation((name: string) => Promise.resolve(name === 'allocate_payment'
      ? { data: { success: true, allocation_set_id: 'set-1', total_allocated_cents: 121226, prepay_created_cents: 0, invoices_paid: 0 }, error: null }
      : name === 'get_invoice_early_pay' ? { data: [{ invoice_id: 'i-37', offer_cents: mockRpc.mock.calls.some(([n]) => n === 'allocate_payment') ? 0 : 2474, discount_date: '2099-12-11', taken_cents: 0, blocked: null }], error: null }
        : { data: null, error: null }));
    await pickCustomer();
    await screen.findByText(/Early-pay discount/);
    fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '1212.26' } });
    fireEvent.change(screen.getByLabelText('Check #'), { target: { value: '4472' } });
    fireEvent.click(screen.getByRole('button', { name: /^Fill \$1,212\.26/ }));
    fireEvent.click(screen.getByRole('button', { name: /Apply Payment/ }));
    expect(await screen.findByText('CS-2026-0037: Offer withdrawn; $24.74 still owed')).toBeInTheDocument();
  });
});
