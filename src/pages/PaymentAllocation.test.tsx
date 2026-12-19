/**
 * PaymentAllocation.test.tsx — Tests for the unified payment entry page
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

import PaymentAllocation, { autoAllocate } from './PaymentAllocation';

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

describe('PaymentAllocation page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFrom.mockImplementation(() => buildChain({ data: [], error: null }));
  });

  it('renders the Payments heading', async () => {
    renderPayments();
    await waitFor(() => {
      expect(screen.getByText('Payments')).toBeInTheDocument();
    });
  });

  it('renders customer search input', async () => {
    renderPayments();
    await waitFor(() => {
      expect(screen.getByPlaceholderText(/search by name/i)).toBeInTheDocument();
    });
  });

  it('shows payment method selector', async () => {
    renderPayments();
    await waitFor(() => {
      expect(screen.getByText('Method')).toBeInTheDocument();
    });
  });

  it('names a refused check amount right under the field while the actions stay disabled', async () => {
    mockFrom.mockImplementation((table: string) => (table === 'customers'
      ? buildChain({ data: [{ id: 'cust-1', farm_name: 'Acme Farm', account_number: 'A-1', prepay_balance_cents: 0 }], error: null })
      : buildChain({ data: [], error: null })));
    renderPayments();
    fireEvent.change(await screen.findByPlaceholderText(/search by name/i), { target: { value: 'Ac' } });
    fireEvent.click(await screen.findByRole('option', { name: /Acme Farm/ }));

    const amount = await screen.findByPlaceholderText('0.00');
    fireEvent.change(amount, { target: { value: '12.345' } });
    // Before the fix the refusal was invisible: null became 0, both action buttons were
    // disabled, and the handler toasts could never fire (CodeRabbit on PR #588).
    expect(screen.getByText('Enter an amount with no more than two decimal places.')).toBeInTheDocument();
    expect(amount).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: /Auto-Allocate/ })).toBeDisabled();
    expect(mockToast).not.toHaveBeenCalled();

    fireEvent.change(amount, { target: { value: '12.34' } });
    expect(screen.queryByText('Enter an amount with no more than two decimal places.')).not.toBeInTheDocument();
    expect(amount).toHaveAttribute('aria-invalid', 'false');
  });
});

describe('PaymentAllocation duplicate and retry warnings', () => {
  const customer = { id: 'cust-1', farm_name: 'Big Farm', account_number: null, prepay_balance_cents: 0 };
  // What the database sends when this customer already has the check: a refusal whose DETAIL names the earlier receipts.
  const match = { kind: 'payment', payment_date: '2026-10-05', total_cents: 50000, matched_number: '1234', shown_number: '1234', shown_differs: false };
  const duplicateRefusal = (details: string = JSON.stringify({ kind: 'payment', payment_date: '2026-10-05', match_count: 1, matches: [match], match_token: 'tok-1' })) => ({
    data: null,
    error: { code: 'P0001', message: 'DUPLICATE_CHECK_RECEIPT: this customer already has a receipt with the same check number and amount', details },
  });
  const saved = { data: { total_allocated_cents: 0, prepay_created_cents: 50000, invoices_paid: 0 }, error: null };
  // Refuses the first send; a send carrying the token saves.
  function refuseUntilToken(refusal = duplicateRefusal()) {
    mockRpc.mockImplementation((_name: string, args: Record<string, unknown>) => Promise.resolve(args.p_confirm_duplicate_token ? saved : refusal));
  }
  const rpcCalls = () => mockRpc.mock.calls.filter(([name]) => name === 'allocate_payment');

  function tables() {
    mockFrom.mockImplementation((table: string) => buildChain(
      table === 'customers' ? { data: [customer], error: null } : { data: [], error: null, count: 0 } as { data: unknown; error: unknown },
    ));
  }

  async function fillPayment(reference: string, method = 'check') {
    renderPayments();
    fireEvent.change(screen.getByPlaceholderText('Search by name or account #...'), { target: { value: 'Big' } });
    fireEvent.click(await screen.findByRole('option', { name: /Big Farm/ }));
    fireEvent.change(await screen.findByPlaceholderText('0.00'), { target: { value: '500.00' } });
    if (method !== 'check') fireEvent.change(screen.getByLabelText('Method'), { target: { value: method } });
    fireEvent.change(screen.getByLabelText(method === 'check' ? 'Check #' : 'Reference #'), { target: { value: reference } });
    await screen.findByText('No open invoices for this customer');
    fireEvent.click(await screen.findByRole('button', { name: /Apply Payment/ }));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockRpc.mockImplementation(() => Promise.resolve({ data: { total_allocated_cents: 0, prepay_created_cents: 50000, invoices_paid: 0 }, error: null }));
  });

  it('confirms an ACH using the payment day bound by the database, separate from the earlier receipt', async () => {
    tables();
    refuseUntilToken(duplicateRefusal(JSON.stringify({
      matches: [match], match_count: 1, match_token: 'ach-token', payment_date: '2026-10-05', effective_payment_date: '2026-10-06',
    })));
    await fillPayment('1234', 'ach');
    fireEvent.click(await screen.findByRole('button', { name: /^Continue/ }));

    await screen.findByText('Possible Duplicate Payment');
    expect(screen.getByText(/You entered reference number 1234/)).toHaveTextContent(/different payment/);
    expect(rpcCalls()[0][1].p_payment_date).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: 'Record Anyway' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm Record Anyway' }));
    await waitFor(() => expect(rpcCalls()).toHaveLength(2));
    expect(rpcCalls()[1][1]).toEqual({
      ...rpcCalls()[0][1], p_payment_method: 'ach', p_reference_number: '1234',
      p_confirm_duplicate_token: 'ach-token', p_payment_date: '2026-10-06',
    });
  });

  it('the database refuses a matching check; Record Anyway resends the same key with the token and the first attempt day (P20)', async () => {
    tables();
    refuseUntilToken();
    // A check with no open invoices goes 100% to prepay: that warning comes first, then the database's.
    await fillPayment('#1234');
    fireEvent.click(await screen.findByRole('button', { name: /^Continue/ }));

    expect(await screen.findByText('Possible Duplicate Payment')).toBeInTheDocument();
    expect(screen.getByText(/already has a receipt with this check number and amount/)).toBeInTheDocument();
    expect(screen.getByText(/You entered check number #1234\./)).toBeInTheDocument();
    expect(screen.getByText(/1\. A \$500\.00 payment dated 10\/5\/2026\./)).toBeInTheDocument();
    expect(rpcCalls()).toHaveLength(1);
    expect(rpcCalls()[0][1].p_confirm_duplicate_token).toBeUndefined();
    expect(rpcCalls()[0][1].p_payment_date).toBeUndefined();
    expect(mockToast).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Record Anyway/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Confirm Record Anyway/ }));
    await waitFor(() => expect(rpcCalls()).toHaveLength(2));
    expect(rpcCalls()[1][1]).toMatchObject({ p_customer_id: 'cust-1', p_total_cents: 50000, p_check_number: '#1234', p_payment_method: 'check', p_confirm_duplicate_token: 'tok-1' });
    expect(rpcCalls()[1][1].p_idempotency_key).toBe(rpcCalls()[0][1].p_idempotency_key);
    expect(rpcCalls()[1][1].p_payment_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(rpcCalls()[1][1].p_expected_open_invoices).toEqual([]);
    expect(rpcCalls()[1][1].p_reference_number).toBeUndefined();
  });

  it('a duplicate refusal names a different number Payment History shows, and shows no more than the matches sent', async () => {
    tables();
    const matches = [{ ...match, shown_number: 'A-1234', shown_differs: true }];
    refuseUntilToken(duplicateRefusal(JSON.stringify({ kind: 'payment', payment_date: '2026-10-05', match_count: 7, matches, match_token: 'tok-1' })));
    await fillPayment('1234');
    fireEvent.click(await screen.findByRole('button', { name: /^Continue/ }));
    expect(await screen.findByText(/Payment History shows its number as A-1234\./)).toBeInTheDocument();
    expect(screen.getByText(/And 6 more\./)).toBeInTheDocument();
  });

  it('a second refusal after Record Anyway (the match changed) shows the warning again; the next Record Anyway keeps the key and the first day', async () => {
    tables();
    mockRpc.mockImplementation((_name: string, args: Record<string, unknown>) => Promise.resolve(
      args.p_confirm_duplicate_token === 'tok-2' ? saved
        : duplicateRefusal(JSON.stringify({ kind: 'payment', payment_date: '2026-10-05', match_count: 1, matches: [match], match_token: args.p_confirm_duplicate_token ? 'tok-2' : 'tok-1' }))));
    await fillPayment('#1234');
    fireEvent.click(await screen.findByRole('button', { name: /^Continue/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Record Anyway/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Confirm Record Anyway/ }));
    await waitFor(() => expect(rpcCalls()).toHaveLength(2));
    expect(rpcCalls()[1][1].p_confirm_duplicate_token).toBe('tok-1');
    // The warning is back for the new token, enabled again.
    await waitFor(() => expect(screen.getByRole('button', { name: /Record Anyway/ })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /Record Anyway/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Confirm Record Anyway/ }));
    await waitFor(() => expect(rpcCalls()).toHaveLength(3));
    expect(rpcCalls()[2][1].p_confirm_duplicate_token).toBe('tok-2');
    expect(rpcCalls()[2][1].p_idempotency_key).toBe(rpcCalls()[0][1].p_idempotency_key);
    expect(rpcCalls()[2][1].p_payment_date).toBe(rpcCalls()[1][1].p_payment_date);
    await waitFor(() => expect(screen.queryByText('Possible Duplicate Payment')).not.toBeInTheDocument());
  });

  it('a retry after Record Anyway lost its reply resends the same key and day, so the database can return the saved receipt', async () => {
    tables();
    let sends = 0;
    mockRpc.mockImplementation((name: string) => {
      if (name !== 'allocate_payment') return Promise.resolve({ data: [], error: null });
      sends += 1;
      if (sends === 1) return Promise.resolve(duplicateRefusal());
      if (sends === 2) return Promise.resolve({ data: null, error: { message: 'Failed to fetch' } });
      return Promise.resolve(saved);
    });
    await fillPayment('#1234');
    fireEvent.click(await screen.findByRole('button', { name: /^Continue/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Record Anyway/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Confirm Record Anyway/ }));
    await waitFor(() => expect(rpcCalls()).toHaveLength(2));
    await waitFor(() => expect(screen.queryByText('Possible Duplicate Payment')).not.toBeInTheDocument());

    fireEvent.click(await screen.findByRole('button', { name: /Apply Payment/ }));
    fireEvent.click(await screen.findByRole('button', { name: /^Continue/ }));
    await waitFor(() => expect(rpcCalls()).toHaveLength(3));
    expect(rpcCalls()[2][1].p_idempotency_key).toBe(rpcCalls()[0][1].p_idempotency_key);
    expect(rpcCalls()[2][1].p_payment_date).toBe(rpcCalls()[1][1].p_payment_date);
    expect(rpcCalls()[2][1].p_payment_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('one tap on Record Anyway (a double tap on Continue landing on it) records nothing; only a second, separate tap sends it', async () => {
    tables();
    refuseUntilToken();
    await fillPayment('#1234');
    fireEvent.click(await screen.findByRole('button', { name: /^Continue/ }));
    fireEvent.click(await screen.findByRole('button', { name: /^Record Anyway$/ }));
    expect(await screen.findByRole('button', { name: /^Confirm Record Anyway$/ })).toBeInTheDocument();
    expect(rpcCalls()).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /^Confirm Record Anyway$/ }));
    await waitFor(() => expect(rpcCalls()).toHaveLength(2));
    expect(rpcCalls()[1][1].p_confirm_duplicate_token).toBe('tok-1');
  });

  it('a Record Anyway the database refused outright (nothing saved) no longer fixes the day of the next try', async () => {
    tables();
    let sends = 0;
    mockRpc.mockImplementation((name: string) => {
      if (name !== 'allocate_payment') return Promise.resolve({ data: [], error: null });
      sends += 1;
      if (sends === 1) return Promise.resolve(duplicateRefusal());
      if (sends === 2) return Promise.resolve({ data: null, error: { code: 'P0001', message: "STALE_INVOICE_LIST: this customer's open invoices changed after the payment was allocated; nothing was saved" } });
      return Promise.resolve(saved);
    });
    await fillPayment('#1234');
    fireEvent.click(await screen.findByRole('button', { name: /^Continue/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Record Anyway/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Confirm Record Anyway/ }));
    await waitFor(() => expect(rpcCalls()).toHaveLength(2));
    expect(rpcCalls()[1][1].p_payment_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    await waitFor(() => expect(screen.queryByText('Possible Duplicate Payment')).not.toBeInTheDocument());

    fireEvent.click(await screen.findByRole('button', { name: /Apply Payment/ }));
    fireEvent.click(await screen.findByRole('button', { name: /^Continue/ }));
    await waitFor(() => expect(rpcCalls()).toHaveLength(3));
    expect(rpcCalls()[2][1].p_payment_date).toBeUndefined();
  });

  it('Record Anyway keeps the day the first attempt was made on when the clock passes midnight in between', async () => {
    tables();
    refuseUntilToken();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-10-06T04:30:00Z')); // 11:30 pm on Oct 5 in Chicago
      await fillPayment('#1234');
      fireEvent.click(await screen.findByRole('button', { name: /^Continue/ }));
      await screen.findByText('Possible Duplicate Payment');
      vi.setSystemTime(new Date('2026-10-06T06:00:00Z')); // after midnight
      fireEvent.click(screen.getByRole('button', { name: /Record Anyway/ }));
      fireEvent.click(await screen.findByRole('button', { name: /Confirm Record Anyway/ }));
      await waitFor(() => expect(rpcCalls()).toHaveLength(2));
      expect(rpcCalls()[1][1].p_payment_date).toBe('2026-10-05');
    } finally {
      vi.useRealTimers();
    }
  });

  it('Cancel on the duplicate warning leaves the payment unsaved and the key unused', async () => {
    tables();
    refuseUntilToken();
    await fillPayment('1234');
    fireEvent.click(await screen.findByRole('button', { name: /^Continue/ }));
    await screen.findByText('Possible Duplicate Payment');
    fireEvent.click(screen.getByRole('button', { name: /^Cancel/ }));
    await waitFor(() => expect(screen.queryByText('Possible Duplicate Payment')).not.toBeInTheDocument());
    expect(rpcCalls()).toHaveLength(1);
  });

  it('no earlier receipt goes straight through the usual flow', async () => {
    tables();
    await fillPayment('1234');
    fireEvent.click(await screen.findByRole('button', { name: /^Continue/ }));
    await waitFor(() => expect(rpcCalls()).toHaveLength(1));
    expect(screen.queryByText('Possible Duplicate Payment')).not.toBeInTheDocument();
  });

  it('a refusal with a missing or malformed detail shows a plain message and no Record Anyway (P32)', async () => {
    tables();
    refuseUntilToken(duplicateRefusal('{"matches": []}'));
    await fillPayment('1234');
    fireEvent.click(await screen.findByRole('button', { name: /^Continue/ }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('already has a receipt with this check number and amount')));
    expect(screen.queryByText('Possible Duplicate Payment')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Record Anyway/ })).not.toBeInTheDocument();
    expect(rpcCalls()).toHaveLength(1);
  });

  it('a refused edited retry stays on screen and points the user at Payment History', async () => {
    tables();
    mockRpc.mockImplementation(() => Promise.resolve({ data: null, error: { message: 'IDEMPOTENCY_ARGUMENT_MISMATCH: key k was already used for different allocate_payment arguments' } }));
    await fillPayment('1234');
    fireEvent.click(await screen.findByRole('button', { name: /^Continue/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Check Payment History, or ask an admin to check it');
    expect(mockToast).not.toHaveBeenCalled();
  });

  it('a forged-actor refusal shows the friendly sign-in message, not the raw token', async () => {
    tables();
    mockRpc.mockImplementation(() => Promise.resolve({ data: null, error: { message: 'ACTOR_MISMATCH: p_performed_by does not match authenticated user' } }));
    await fillPayment('1234');
    fireEvent.click(await screen.findByRole('button', { name: /^Continue/ }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Your sign-in could not be verified.'));
  });
});

describe('Record Payments: faster entry', () => {
  const customer = { id: 'cust-1', farm_name: 'Big Farm', account_number: 'A-9', city: null, state: null, is_active: true, prepay_balance_cents: 2500 };
  const invoice = (id: string, number: string, date: string, balanceCents: number) => ({
    id, invoice_number: number, invoice_date: date, due_date: null, invoice_type: 'chemical_sale',
    total_amount_cents: balanceCents, balance_cents: balanceCents,
  });
  const openInvoices = [invoice('i1', 'INV-OLD', '2026-08-01', 5000), invoice('i2', 'INV-NEW', '2026-09-01', 3000)];

  beforeEach(() => {
    vi.clearAllMocks();
    mockFrom.mockImplementation((table: string) => buildChain(
      table === 'customers' ? { data: [customer], error: null }
        : table === 'invoices' ? { data: openInvoices, error: null, count: openInvoices.length } as { data: unknown; error: unknown }
          : { data: [], error: null },
    ));
  });

  // Chooses Big Farm from the keyboard only: type, arrow down, Enter.
  async function chooseByKeyboard() {
    const box = screen.getByRole('combobox', { name: 'Customer' });
    box.focus();
    fireEvent.change(box, { target: { value: 'Big' } });
    await screen.findByRole('option', { name: /Big Farm/ });
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    fireEvent.keyDown(box, { key: 'Enter' });
    await screen.findByText('INV-OLD');
  }

  it('a customer chosen with the keyboard moves the cursor to the check amount', async () => {
    renderPayments();
    await chooseByKeyboard();
    expect(screen.getByRole('combobox', { name: 'Customer' })).toHaveValue('Big Farm');
    await waitFor(() => expect(screen.getByLabelText('Check Amount')).toHaveFocus());
  });

  it('puts the check amount before Notes, in the page and in tab order', async () => {
    renderPayments();
    const amount = screen.getByLabelText('Check Amount');
    const notes = screen.getByLabelText('Notes');
    expect(amount.compareDocumentPosition(notes) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(amount).not.toHaveAttribute('tabindex');
    expect(notes).not.toHaveAttribute('tabindex');
  });

  it('Pay full balance fills every open invoice with its balance from a typed check, saving nothing', async () => {
    renderPayments();
    await chooseByKeyboard();
    fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '80.00' } });
    fireEvent.click(screen.getByRole('button', { name: /Pay full balance/ }));

    expect(screen.getByLabelText('Check Amount')).toHaveValue('80.00');
    expect(screen.getAllByPlaceholderText('0.00').slice(1).map((el) => (el as HTMLInputElement).value)).toEqual(['50.00', '30.00']);
    expect(screen.getByText('Allocated:').parentElement!).toHaveTextContent('$80.00');
    expect(screen.getByText('Remaining:').parentElement!).toHaveTextContent('$0.00');
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it('Pay full balance keeps a larger typed check and leaves the rest to prepay, as before', async () => {
    renderPayments();
    await chooseByKeyboard();
    fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '100.00' } });
    fireEvent.click(screen.getByRole('button', { name: /Pay full balance/ }));

    expect(screen.getByLabelText('Check Amount')).toHaveValue('100.00');
    expect(screen.getByText('Allocated:').parentElement!).toHaveTextContent('$80.00');
    expect(screen.getByText('$20.00 will become a prepay credit')).toBeInTheDocument();
  });

  it('Pay full balance refuses a typed check smaller than the balance and changes nothing', async () => {
    renderPayments();
    await chooseByKeyboard();
    fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '60.00' } });
    fireEvent.click(screen.getByRole('button', { name: /Pay full balance/ }));

    expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('$20.00 short of the full balance of $80.00'));
    expect(screen.getByLabelText('Check Amount')).toHaveValue('60.00');
    expect(screen.getByText('Allocated:').parentElement!).toHaveTextContent('$0.00');
  });

  it('keeps the totals bar pinned on screen while the invoice list scrolls', async () => {
    renderPayments();
    await chooseByKeyboard();
    fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '80.00' } });
    const totals = screen.getByRole('region', { name: 'Payment totals' });
    expect(totals).toHaveClass('sticky', 'md:bottom-0');
    expect(totals).toHaveTextContent('Check Total: $80.00');
  });

  it('shows the prepay balance with a link to where prepay is applied', async () => {
    renderPayments();
    await chooseByKeyboard();
    expect(screen.getByText('$25.00')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Apply prepay to invoices' })).toHaveAttribute('href', '/prepay?tab=workspace&customer=cust-1');
  });

  it('asks before leaving with a typed amount, and Keep editing stays', async () => {
    const { router } = renderPayments();
    await chooseByKeyboard();
    fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '80.00' } });

    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);

    await act(async () => { await router.navigate('/elsewhere'); });
    expect(await screen.findByText('Leave without saving?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    await waitFor(() => expect(screen.queryByText('Leave without saving?')).not.toBeInTheDocument());
    expect(screen.getByLabelText('Check Amount')).toHaveValue('80.00');
    expect(screen.queryByText('Somewhere else')).not.toBeInTheDocument();
  });

  it('a stray keystroke keeps the customer and the typed allocations; Apply waits until the name is back', async () => {
    renderPayments();
    await chooseByKeyboard();
    fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '80.00' } });
    fireEvent.click(screen.getByRole('button', { name: /Pay full balance/ }));
    expect(screen.getByText('Allocated:').parentElement!).toHaveTextContent('$80.00');

    const box = screen.getByRole('combobox', { name: 'Customer' });
    fireEvent.change(box, { target: { value: 'Small' } });
    // While the box shows other text, nothing can post or refill allocations.
    expect(screen.getByRole('button', { name: /Apply Payment/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Pay full balance/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Auto-Allocate/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /Apply Payment/ }));
    expect(mockRpc).not.toHaveBeenCalled();

    fireEvent.keyDown(box, { key: 'Escape' });
    expect(box).toHaveValue('Big Farm');
    expect(screen.getByText('INV-OLD')).toBeInTheDocument();
    expect(screen.getByText('Allocated:').parentElement!).toHaveTextContent('$80.00');
    expect(screen.getByRole('button', { name: /Apply Payment/ })).toBeEnabled();
    expect(screen.getByLabelText('Check Amount')).toHaveValue('80.00');
  });

  it('shows the picked customer account number, so same-named farms can be told apart', async () => {
    renderPayments();
    await chooseByKeyboard();
    expect(screen.getByText('Account #A-9')).toBeInTheDocument();
  });

  it('leaving the box mid-search keeps posting blocked until a pick or "keep"', async () => {
    renderPayments();
    await chooseByKeyboard();
    fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '80.00' } });
    fireEvent.click(screen.getByRole('button', { name: /Pay full balance/ }));
    const box = screen.getByRole('combobox', { name: 'Customer' });
    fireEvent.change(box, { target: { value: 'Small' } });
    fireEvent.blur(box);
    // The box shows the old name again, but the unfinished search still blocks posting.
    expect(box).toHaveValue('Big Farm');
    expect(screen.getByText('INV-OLD')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Apply Payment/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Auto-Allocate/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /Apply Payment/ }));
    expect(mockRpc).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'keep Big Farm' }));
    expect(screen.getByRole('button', { name: /Apply Payment/ })).toBeEnabled();
    expect(screen.getByText('Allocated:').parentElement!).toHaveTextContent('$80.00');
  });

  it('emptying the customer box and clicking away keeps the typed check and allocations', async () => {
    renderPayments();
    await chooseByKeyboard();
    fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '80.00' } });
    fireEvent.change(screen.getByLabelText('Check #'), { target: { value: '301' } });
    fireEvent.click(screen.getByRole('button', { name: /Pay full balance/ }));
    const box = screen.getByRole('combobox', { name: 'Customer' });
    fireEvent.change(box, { target: { value: '' } });
    fireEvent.blur(box);

    expect(box).toHaveValue('Big Farm');
    expect(screen.getByLabelText('Check Amount')).toHaveValue('80.00');
    expect(screen.getByLabelText('Check #')).toHaveValue('301');
    expect(screen.getByText('INV-OLD')).toBeInTheDocument();
    // Posting waits until the user picks a customer or keeps this one.
    expect(screen.getByRole('button', { name: /Apply Payment/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'keep Big Farm' }));
    expect(screen.getByRole('button', { name: /Apply Payment/ })).toBeEnabled();
    expect(screen.getByText('Allocated:').parentElement!).toHaveTextContent('$80.00');
  });

  it('emptying the box with nothing typed still clears the customer', async () => {
    renderPayments();
    await chooseByKeyboard();
    const box = screen.getByRole('combobox', { name: 'Customer' });
    fireEvent.change(box, { target: { value: '' } });
    fireEvent.blur(box);
    await waitFor(() => expect(screen.queryByText('INV-OLD')).not.toBeInTheDocument());
    expect(box).toHaveValue('');
  });

  it('the X still clears the customer and the typed check (only an emptied box left by blur keeps them)', async () => {
    renderPayments();
    await chooseByKeyboard();
    fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '80.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clear customer' }));
    const box = screen.getByRole('combobox', { name: 'Customer' });
    await waitFor(() => expect(screen.queryByText('INV-OLD')).not.toBeInTheDocument());
    expect(box).toHaveValue('');
    expect(screen.getByLabelText('Check Amount')).toHaveValue('');
  });

  it('"keep" with nothing typed keeps the customer: pressing it does not blur the emptied box first', async () => {
    renderPayments();
    await chooseByKeyboard();
    const box = screen.getByRole('combobox', { name: 'Customer' });
    box.focus();
    fireEvent.change(box, { target: { value: '' } });
    const keep = screen.getByRole('button', { name: 'keep Big Farm' });
    // A browser blurs the focused box on mousedown unless the button prevents it.
    expect(fireEvent.mouseDown(keep)).toBe(false);
    fireEvent.click(keep);
    expect(box).toHaveValue('Big Farm');
    fireEvent.blur(box);
    expect(box).toHaveValue('Big Farm');
    expect(screen.getByText('INV-OLD')).toBeInTheDocument();
    expect(screen.queryByText(/You started a new customer search/)).not.toBeInTheDocument();
  });

  it('re-picking the customer reloads its invoices; a changed list clears the amounts and says so', async () => {
    renderPayments();
    await chooseByKeyboard();
    fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '80.00' } });
    fireEvent.click(screen.getByRole('button', { name: /Pay full balance/ }));
    expect(screen.getByText('Allocated:').parentElement!).toHaveTextContent('$80.00');
    const invoiceReads = mockFrom.mock.calls.filter(([t]) => t === 'invoices').length;
    // Someone posts an older invoice for this farm while the page is open.
    const posted = [invoice('i0', 'INV-POSTED', '2026-07-01', 1000), ...openInvoices];
    mockFrom.mockImplementation((table: string) => buildChain(
      table === 'customers' ? { data: [customer], error: null }
        : table === 'invoices' ? { data: posted, error: null, count: posted.length } as { data: unknown; error: unknown }
          : { data: [], error: null },
    ));

    const box = screen.getByRole('combobox', { name: 'Customer' });
    fireEvent.change(box, { target: { value: 'Big' } });
    fireEvent.click(await screen.findByRole('option', { name: /Big Farm/ }));

    expect(box).toHaveValue('Big Farm');
    // A fresh read, so an invoice posted since shows up (Sol, 2026-11-27).
    expect(mockFrom.mock.calls.filter(([t]) => t === 'invoices')).toHaveLength(invoiceReads + 1);
    await screen.findByText('INV-POSTED');
    // The older invoice posted since: the old amounts would skip it, so they clear (Mason, 2026-11-27).
    expect(screen.getByText('Allocated:').parentElement!).toHaveTextContent('$0.00');
    expect(mockToast).toHaveBeenCalledWith('warning', expect.stringMatching(/open invoices changed since you allocated/));
    expect(screen.getByLabelText('Check Amount')).toHaveValue('80.00');
  });

  it('while the re-pick reload runs the allocation buttons are locked; the amounts come back when it lands', async () => {
    renderPayments();
    await chooseByKeyboard();
    fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '80.00' } });
    fireEvent.click(screen.getByRole('button', { name: /Pay full balance/ }));
    const allocated = () => screen.getByText('Allocated:').parentElement!;
    expect(allocated()).toHaveTextContent('$80.00');
    let release!: () => void;
    const held = new Promise<{ data: unknown; error: unknown; count: number }>((resolve) => {
      release = () => resolve({ data: openInvoices, error: null, count: openInvoices.length });
    });
    mockFrom.mockImplementation((table: string) => {
      if (table !== 'invoices') return buildChain(table === 'customers' ? { data: [customer], error: null } : { data: [], error: null });
      const chain = buildChain({ data: null, error: null });
      chain.then = held.then.bind(held);
      return chain;
    });

    const box = screen.getByRole('combobox', { name: 'Customer' });
    fireEvent.change(box, { target: { value: 'Big' } });
    fireEvent.click(await screen.findByRole('option', { name: /Big Farm/ }));
    // The old list must not be allocated against while the fresh one loads (Sol, 2026-11-27).
    expect(screen.getByRole('button', { name: /Auto-Allocate/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Pay full balance/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Clear' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Apply Payment/ })).toBeDisabled();
    release();
    await waitFor(() => expect(screen.getByRole('button', { name: /Apply Payment/ })).toBeEnabled());
    expect(screen.getByRole('button', { name: /Auto-Allocate/ })).toBeEnabled();
    expect(allocated()).toHaveTextContent('$80.00');
  });

  it('a failed re-pick reload keeps the allocations, and Retry keeps them too', async () => {
    renderPayments();
    await chooseByKeyboard();
    fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '80.00' } });
    fireEvent.click(screen.getByRole('button', { name: /Pay full balance/ }));
    const allocated = () => screen.getByText('Allocated:').parentElement!;
    let failRead = true;
    mockFrom.mockImplementation((table: string) => buildChain(
      table === 'customers' ? { data: [customer], error: null }
        : table === 'invoices'
          ? (failRead ? { data: null, error: { message: 'network' } } : { data: openInvoices, error: null, count: openInvoices.length }) as { data: unknown; error: unknown }
          : { data: [], error: null },
    ));

    const box = screen.getByRole('combobox', { name: 'Customer' });
    fireEvent.change(box, { target: { value: 'Big' } });
    fireEvent.click(await screen.findByRole('option', { name: /Big Farm/ }));
    const retry = await screen.findByRole('button', { name: /Try again/ });
    expect(allocated()).toHaveTextContent('$80.00');
    failRead = false;
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByRole('button', { name: /Apply Payment/ })).toBeEnabled());
    expect(allocated()).toHaveTextContent('$80.00');
  });

  it('Pay full balance is admin-only: a sales rep sees only their own invoices, so the total could be short', async () => {
    mockAuth.role = 'sales_rep';
    try {
      renderPayments();
      await chooseByKeyboard();
      expect(screen.queryByRole('button', { name: /Pay full balance/ })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Auto-Allocate/ })).toBeInTheDocument();
    } finally {
      mockAuth.role = 'admin';
    }
  });

  it('Pay full balance never fills in the check amount: it waits for the amount on the paper check', async () => {
    // A filled-in balance could re-book a check already posted for a different amount (Sol, #2438).
    renderPayments();
    await chooseByKeyboard();
    const payFull = screen.getByRole('button', { name: /Pay full balance/ });
    expect(payFull).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '1e2' } });
    expect(payFull).toBeDisabled();
    fireEvent.click(payFull);

    expect(screen.getByLabelText('Check Amount')).toHaveValue('1e2');
    expect(screen.getAllByPlaceholderText('0.00').slice(1).map((el) => (el as HTMLInputElement).value)).not.toContain('50.00');
    fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '' } });
    expect((screen.getByLabelText('Check Amount') as HTMLInputElement).value).toBe('');
  });

  it('hides the Apply prepay link from a user without the Prepay Credits page (admin-only)', async () => {
    mockAuth.role = 'sales_rep';
    try {
      renderPayments();
      await chooseByKeyboard();
      expect(screen.getByText('$25.00')).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Apply prepay to invoices' })).not.toBeInTheDocument();
    } finally {
      mockAuth.role = 'admin';
    }
  });

  describe('switching to a second customer', () => {
    const small = { ...customer, id: 'cust-2', farm_name: 'Small Farm', account_number: 'A-2', prepay_balance_cents: 900 };
    let finishPrepayRead: (result: { data: unknown; error: unknown }) => void;

    beforeEach(() => {
      const held = new Promise<{ data: unknown; error: unknown }>((resolve) => { finishPrepayRead = resolve; });
      mockRpc.mockImplementation(() => Promise.resolve({ data: { total_allocated_cents: 8000, prepay_created_cents: 0, invoices_paid: 2 }, error: null }));
      mockFrom.mockImplementation((table: string) => {
        if (table !== 'customers') {
          return buildChain(table === 'invoices'
            ? { data: openInvoices, error: null, count: openInvoices.length } as { data: unknown; error: unknown }
            : { data: [], error: null });
        }
        const chain = buildChain({ data: [customer, small], error: null });
        // The balance re-read after a save waits until the test lets it finish.
        chain.select = (columns: string) => {
          if (columns !== 'prepay_balance_cents') return chain;
          const read = buildChain({ data: null, error: null });
          read.then = held.then.bind(held);
          return read;
        };
        return chain;
      });
    });

    async function switchToSmallFarm() {
      const box = screen.getByRole('combobox', { name: 'Customer' });
      fireEvent.change(box, { target: { value: 'Small' } });
      fireEvent.click(await screen.findByRole('option', { name: /Small Farm/ }));
      await waitFor(() => expect(box).toHaveValue('Small Farm'));
      await screen.findByText('INV-OLD');
    }

    it('switching customers starts a fresh check: the first farm’s amount and check # never post to the second', async () => {
      renderPayments();
      // Pick Big Farm by name (the keyboard helper's ArrowDown lands on the second farm in this list).
      const box = screen.getByRole('combobox', { name: 'Customer' });
      fireEvent.change(box, { target: { value: 'Big' } });
      fireEvent.click(await screen.findByRole('option', { name: /Big Farm/ }));
      await screen.findByText('INV-OLD');
      fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '80.00' } });
      fireEvent.change(screen.getByLabelText('Check #'), { target: { value: '301' } });
      fireEvent.click(screen.getByRole('button', { name: /Pay full balance/ }));
      expect(screen.getByText('Allocated:').parentElement!).toHaveTextContent('$80.00');

      await switchToSmallFarm();
      expect((screen.getByLabelText('Check Amount') as HTMLInputElement).value).toBe('');
      expect((screen.getByLabelText('Check #') as HTMLInputElement).value).toBe('');

      // Small Farm's own check posts to Small Farm only.
      fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '80.00' } });
      expect(screen.getByText('Allocated:').parentElement!).toHaveTextContent('$0.00');
      fireEvent.click(screen.getByRole('button', { name: /Apply Payment/ }));
      fireEvent.click(await screen.findByRole('button', { name: /^Continue/ }));

      const calls = () => mockRpc.mock.calls.filter(([name]) => name === 'allocate_payment');
      await waitFor(() => expect(calls()).toHaveLength(1));
      expect(calls()[0][1]).toMatchObject({ p_customer_id: 'cust-2', p_total_cents: 8000 });
      expect(calls()[0][1].p_allocations).toEqual([]);
    });

    it('ignores a late prepay balance for the first customer once the second is chosen', async () => {
      renderPayments();
      // Pick Big Farm by name (the keyboard helper's ArrowDown lands on Small Farm in this list).
      const box = screen.getByRole('combobox', { name: 'Customer' });
      fireEvent.change(box, { target: { value: 'Big' } });
      fireEvent.click(await screen.findByRole('option', { name: /Big Farm/ }));
      await screen.findByText('INV-OLD');
      fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '80.00' } });
      fireEvent.click(screen.getByRole('button', { name: /Pay full balance/ }));
      fireEvent.click(screen.getByRole('button', { name: /Apply Payment/ }));
      fireEvent.click(await screen.findByRole('button', { name: /Next Check/ }));

      await switchToSmallFarm();
      expect(screen.getByText('$9.00')).toBeInTheDocument();
      await act(async () => { finishPrepayRead({ data: { prepay_balance_cents: 7777 }, error: null }); });
      expect(screen.getByText('$9.00')).toBeInTheDocument();
      expect(screen.queryByText('$77.77')).not.toBeInTheDocument();
    });
  });

  it('leaves without asking when nothing is typed', async () => {
    const { router } = renderPayments();
    await chooseByKeyboard();
    await act(async () => { await router.navigate('/elsewhere'); });
    expect(await screen.findByText('Somewhere else')).toBeInTheDocument();
    expect(screen.queryByText('Leave without saving?')).not.toBeInTheDocument();
  });
});

describe('Record Payments: payment date and check number', () => {
  const customer = { id: 'cust-1', farm_name: 'Big Farm', account_number: null, prepay_balance_cents: 0 };
  const openInvoice = {
    id: 'i1', invoice_number: 'INV-1', invoice_date: '2026-09-01', due_date: null, invoice_type: 'chemical_sale',
    total_amount_cents: 50000, balance_cents: 50000,
  };
  const rpcCalls = () => mockRpc.mock.calls.filter(([name]) => name === 'allocate_payment');
  const saved = { data: { total_allocated_cents: 50000, prepay_created_cents: 0, invoices_paid: 1 }, error: null };
  let closedPeriods: unknown[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    // 9:30 PM on Nov 24 in Chicago is already Nov 25 in UTC: the payment is still dated the 24th.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-25T03:30:00Z'));
    closedPeriods = [];
    mockFrom.mockImplementation((table: string) => buildChain(
      table === 'customers' ? { data: [customer], error: null }
        : table === 'invoices' ? { data: [openInvoice], error: null, count: 1 } as { data: unknown; error: unknown }
          : table === 'accounting_periods' ? { data: closedPeriods, error: null }
            : { data: [], error: null },
    ));
    mockRpc.mockImplementation(() => Promise.resolve(saved));
  });
  afterEach(() => { vi.useRealTimers(); });

  const dateField = () => screen.getByRole('group', { name: 'Payment date' });
  const segment = (type: 'month' | 'day' | 'year') =>
    within(dateField()).getAllByRole('spinbutton').find((el) => el.getAttribute('data-type') === type)!;
  const shownDate = () => ['month', 'day', 'year'].map((t) => segment(t as 'month').textContent).join('/');
  // Steps one part of the date with the arrow keys, as a person does in the field.
  const stepDate = (type: 'month' | 'day', key: 'ArrowUp' | 'ArrowDown', times = 1) => {
    for (let i = 0; i < times; i += 1) fireEvent.keyDown(segment(type), { key });
  };

  async function fillPayment(number = '1234') {
    const view = renderPayments();
    fireEvent.change(screen.getByPlaceholderText('Search by name or account #...'), { target: { value: 'Big' } });
    fireEvent.click(await screen.findByRole('option', { name: /Big Farm/ }));
    await screen.findByText('INV-1');
    fireEvent.change(screen.getByLabelText('Check Amount'), { target: { value: '500.00' } });
    fireEvent.click(screen.getByRole('button', { name: /Auto-Allocate/ }));
    if (number) fireEvent.change(screen.getByLabelText('Check #'), { target: { value: number } });
    return view;
  }
  const apply = () => fireEvent.click(screen.getByRole('button', { name: /Apply Payment/ }));

  it("shows today's date in Chicago and leaves an untouched date to the database's own clock", async () => {
    await fillPayment('1234');
    expect(shownDate()).toBe('11/24/2026');
    // Past midnight with no redraw, and a device clock that may be wrong: the database dates it.
    vi.setSystemTime(new Date('2026-11-25T06:30:00Z'));
    apply();
    await waitFor(() => expect(rpcCalls()).toHaveLength(1));
    expect(rpcCalls()[0][1]).toMatchObject({ p_check_number: '1234', p_payment_method: 'check' });
    expect(rpcCalls()[0][1].p_payment_date).toBeUndefined();
    expect(rpcCalls()[0][1].p_reference_number).toBeUndefined();
  });

  it('sends the date picked, so a check from an earlier day lands on that day', async () => {
    await fillPayment();
    stepDate('day', 'ArrowDown', 3);
    expect(shownDate()).toBe('11/21/2026');
    apply();
    await waitFor(() => expect(rpcCalls()).toHaveLength(1));
    expect(rpcCalls()[0][1]).toMatchObject({ p_payment_date: '2026-11-21' });
  });

  it('keeps the form locked while the save is in flight, so no edit can be made that the save would drop', async () => {
    let finishSave!: (result: typeof saved) => void;
    mockRpc.mockImplementation(() => new Promise((resolve) => { finishSave = resolve; }));
    await fillPayment('1234');
    apply();
    await waitFor(() => expect(rpcCalls()).toHaveLength(1));
    expect(screen.getByLabelText('Check Amount')).toBeDisabled();
    expect(screen.getByLabelText('Check #')).toBeDisabled();
    expect(screen.getByLabelText('Method')).toBeDisabled();
    stepDate('day', 'ArrowDown');
    expect(shownDate()).toBe('11/24/2026');
    await act(async () => { finishSave(saved); });
    expect(rpcCalls()[0][1]).toMatchObject({ p_total_cents: 50000 });
    expect(rpcCalls()[0][1].p_payment_date).toBeUndefined();
  });

  it('another method sends a reference number, not a check number', async () => {
    await fillPayment('');
    fireEvent.change(screen.getByLabelText('Method'), { target: { value: 'ach' } });
    fireEvent.change(screen.getByLabelText('Reference #'), { target: { value: 'ACH-77' } });
    expect(screen.queryByLabelText('Check #')).not.toBeInTheDocument();
    apply();
    await waitFor(() => expect(rpcCalls()).toHaveLength(1));
    expect(rpcCalls()[0][1]).toMatchObject({ p_payment_method: 'ach', p_reference_number: 'ACH-77' });
    expect(rpcCalls()[0][1].p_check_number).toBeUndefined();
  });

  it('a date after today is blocked with a message and nothing is saved', async () => {
    await fillPayment();
    stepDate('day', 'ArrowUp');
    expect(shownDate()).toBe('11/25/2026');
    expect(screen.getByText('A payment cannot be dated after today (11/24/2026)')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Apply Payment/ })).toBeDisabled();
    apply();
    expect(rpcCalls()).toHaveLength(0);
  });

  it('asks before saving a date more than 31 days back', async () => {
    await fillPayment();
    stepDate('month', 'ArrowDown', 2);
    expect(shownDate()).toBe('9/24/2026');
    apply();
    expect(await screen.findByText('Record a payment dated 61 days ago?')).toBeInTheDocument();
    expect(screen.getByText(/dated 9\/24\/2026, 61 days ago/)).toBeInTheDocument();
    expect(rpcCalls()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Record payment' }));
    await waitFor(() => expect(rpcCalls()).toHaveLength(1));
    expect(rpcCalls()[0][1]).toMatchObject({ p_payment_date: '2026-09-24' });
  });

  it('a date 31 days back saves without asking', async () => {
    await fillPayment();
    stepDate('month', 'ArrowDown');
    apply();
    await waitFor(() => expect(rpcCalls()).toHaveLength(1));
    expect(rpcCalls()[0][1]).toMatchObject({ p_payment_date: '2026-10-24' });
  });

  it('a date in a closed month says so plainly and saves nothing', async () => {
    closedPeriods = [{ period_start: '2026-10-01', period_end: '2026-10-31' }];
    await fillPayment();
    stepDate('month', 'ArrowDown');
    apply();
    const message = '10/24/2026 is in a closed month (10/1/2026 to 10/31/2026). Nothing was saved. '
      + 'Keep the day it was received: ask an admin to reopen that month in Month-End Close, then save again.';
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(mockToast).toHaveBeenCalledWith('error', message);
    expect(rpcCalls()).toHaveLength(0);
    // A new date clears it.
    stepDate('month', 'ArrowUp');
    expect(screen.queryByText(message)).not.toBeInTheDocument();
  });

  it("the database's closed-month refusal is put in plain words (a rep cannot read closed months first)", async () => {
    mockAuth.role = 'sales_rep';
    try {
      // A rep reads no closed months (RLS), so only the database's refusal can name it.
      closedPeriods = [];
      mockRpc.mockImplementation(() => Promise.resolve({ data: null, error: { code: 'P0001', message: 'Date 2026-10-24 falls in closed accounting period (2026-10-01 to 2026-10-31)' } }));
      await fillPayment();
      stepDate('month', 'ArrowDown');
      apply();
      expect(await screen.findByText(/10\/24\/2026 is in a closed month \(10\/1\/2026 to 10\/31\/2026\)\. Nothing was saved\./)).toBeInTheDocument();
      expect(rpcCalls()).toHaveLength(1);
    } finally {
      mockAuth.role = 'admin';
    }
  });

  it('a retry with a changed date is not taken as the same payment', async () => {
    // The server's retry check: one key, one set of arguments (allocate_payment's request fingerprint).
    const firstArgs = new Map<string, unknown>();
    let replyLost = true;
    mockRpc.mockImplementation((_name: string, args: Record<string, unknown>) => {
      const { p_idempotency_key: key, ...request } = args;
      const known = firstArgs.get(String(key));
      if (known && JSON.stringify(known) !== JSON.stringify(request)) {
        return Promise.resolve({ data: null, error: { message: 'IDEMPOTENCY_ARGUMENT_MISMATCH: key was already used for different allocate_payment arguments' } });
      }
      firstArgs.set(String(key), request);
      if (replyLost) { replyLost = false; return Promise.reject(new Error('Failed to fetch')); }
      return Promise.resolve(saved);
    });
    await fillPayment();
    apply();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Failed to fetch'));

    stepDate('day', 'ArrowDown');
    apply();
    await waitFor(() => expect(rpcCalls()).toHaveLength(2));
    const [first, second] = rpcCalls().map(([, args]) => args);
    expect(second.p_idempotency_key).toBe(first.p_idempotency_key);
    expect([first.p_payment_date, second.p_payment_date]).toEqual([undefined, '2026-11-23']);
    expect(await screen.findByRole('alert')).toHaveTextContent('Check Payment History, or ask an admin to check it');
    expect(screen.queryByText('Payment Applied Successfully')).not.toBeInTheDocument();
  });

  it('an unchanged retry after a lost reply past midnight sends the same request, and replays the save', async () => {
    // The server's retry check: one key, one set of arguments (allocate_payment's request fingerprint).
    const firstArgs = new Map<string, unknown>();
    let replyLost = true;
    mockRpc.mockImplementation((_name: string, args: Record<string, unknown>) => {
      const { p_idempotency_key: key, ...request } = args;
      const known = firstArgs.get(String(key));
      if (known && JSON.stringify(known) !== JSON.stringify(request)) {
        return Promise.resolve({ data: null, error: { message: 'IDEMPOTENCY_ARGUMENT_MISMATCH: key was already used for different allocate_payment arguments' } });
      }
      firstArgs.set(String(key), request);
      if (replyLost) { replyLost = false; return Promise.reject(new Error('Failed to fetch')); }
      return Promise.resolve(saved);
    });
    await fillPayment();
    apply();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Failed to fetch'));

    // 12:30 AM on Nov 25 in Chicago. Typing and clearing a note re-renders the page on the new day
    // and leaves the request as it was.
    vi.setSystemTime(new Date('2026-11-25T06:30:00Z'));
    fireEvent.change(screen.getByLabelText('Notes'), { target: { value: 'x' } });
    fireEvent.change(screen.getByLabelText('Notes'), { target: { value: '' } });
    apply();
    await waitFor(() => expect(rpcCalls()).toHaveLength(2));
    const [first, second] = rpcCalls().map(([, args]) => args);
    expect(second).toEqual(first);
    expect(await screen.findByText('Payment Applied Successfully')).toBeInTheDocument();
  });

  it('a database error on a retry keeps the earlier unanswered save open: the next retry still reaches it', async () => {
    const replies = [
      () => Promise.reject(new Error('Failed to fetch')),
      () => Promise.resolve({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }),
      () => Promise.resolve(saved),
    ];
    mockRpc.mockImplementation(() => replies.shift()!());
    await fillPayment();
    apply();
    await waitFor(() => expect(rpcCalls()).toHaveLength(1));
    apply();
    await waitFor(() => expect(rpcCalls()).toHaveLength(2));
    closedPeriods = [{ period_start: '2026-11-01', period_end: '2026-11-30' }];
    apply();
    await waitFor(() => expect(rpcCalls()).toHaveLength(3));
    expect(new Set(rpcCalls().map(([, args]) => args.p_idempotency_key)).size).toBe(1);
    expect(screen.queryByText(/is in a closed month/)).not.toBeInTheDocument();
  });

  it('switching farms before saving drops a picked date like the amount', async () => {
    const smallFarm = { id: 'cust-2', farm_name: 'Small Farm', account_number: null, prepay_balance_cents: 0 };
    mockFrom.mockImplementation((table: string) => buildChain(
      table === 'customers' ? { data: [customer, smallFarm], error: null }
        : table === 'invoices' ? { data: [openInvoice], error: null, count: 1 } as { data: unknown; error: unknown }
          : { data: [], error: null },
    ));
    await fillPayment();
    stepDate('day', 'ArrowDown', 3);
    expect(shownDate()).toBe('11/21/2026');
    const box = screen.getByPlaceholderText('Search by name or account #...');
    fireEvent.change(box, { target: { value: 'Small' } });
    fireEvent.click(await screen.findByRole('option', { name: /Small Farm/ }));
    await waitFor(() => expect(shownDate()).toBe('11/24/2026'));
  });

  it('clearing the customer before saving drops a picked date too', async () => {
    await fillPayment();
    stepDate('day', 'ArrowDown', 3);
    expect(shownDate()).toBe('11/21/2026');
    fireEvent.click(screen.getByRole('button', { name: 'Clear customer' }));
    await waitFor(() => expect(shownDate()).toBe('11/24/2026'));
  });

  it('a save the database refused is not treated as maybe saved: the closed-month check still runs', async () => {
    mockRpc.mockImplementation(() => Promise.resolve({ data: null, error: { code: 'P0001', message: 'Invoice balance changed' } }));
    await fillPayment();
    apply();
    await waitFor(() => expect(rpcCalls()).toHaveLength(1));
    closedPeriods = [{ period_start: '2026-11-01', period_end: '2026-11-30' }];
    apply();
    expect(await screen.findAllByText(/11\/24\/2026 is in a closed month/)).not.toHaveLength(0);
    expect(rpcCalls()).toHaveLength(1);
  });

  it('a connection dropped mid-save is treated as maybe saved: the retry still reaches it', async () => {
    const replies = [
      () => Promise.resolve({ data: null, error: { code: '08006', message: 'connection failure' } }),
      () => Promise.resolve(saved),
    ];
    mockRpc.mockImplementation(() => replies.shift()!());
    await fillPayment();
    apply();
    await waitFor(() => expect(rpcCalls()).toHaveLength(1));
    closedPeriods = [{ period_start: '2026-11-01', period_end: '2026-11-30' }];
    apply();
    await waitFor(() => expect(rpcCalls()).toHaveLength(2));
    expect(rpcCalls()[1][1].p_idempotency_key).toBe(rpcCalls()[0][1].p_idempotency_key);
  });

  it('asks before paying an invoice dated after the payment', async () => {
    mockFrom.mockImplementation((table: string) => buildChain(
      table === 'customers' ? { data: [customer], error: null }
        : table === 'invoices' ? { data: [{ ...openInvoice, invoice_date: '2026-11-24' }], error: null, count: 1 } as { data: unknown; error: unknown }
          : { data: [], error: null },
    ));
    await fillPayment();
    stepDate('day', 'ArrowDown');
    apply();
    expect(await screen.findByText(/INV-1 is dated after this payment \(11\/23\/2026\)\. Check the payment date before saving\./)).toBeInTheDocument();
    expect(rpcCalls()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: /^Record payment/ }));
    await waitFor(() => expect(rpcCalls()).toHaveLength(1));
    expect(rpcCalls()[0][1]).toMatchObject({ p_payment_date: '2026-11-23' });
    // The list captured at Apply is what the confirmed save sends.
    expect(rpcCalls()[0][1].p_expected_open_invoices).toEqual([{ invoice_id: 'i1', balance_cents: 50000 }]);
  });

  it('a retry after a lost reply still reaches the save when the month has since been closed', async () => {
    let replyLost = true;
    mockRpc.mockImplementation(() => {
      if (replyLost) { replyLost = false; return Promise.reject(new Error('Failed to fetch')); }
      return Promise.resolve(saved);
    });
    await fillPayment();
    apply();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Failed to fetch'));

    closedPeriods = [{ period_start: '2026-11-01', period_end: '2026-11-30' }];
    apply();
    await waitFor(() => expect(rpcCalls()).toHaveLength(2));
    const [first, second] = rpcCalls().map(([, args]) => args);
    expect(second.p_idempotency_key).toBe(first.p_idempotency_key);
    expect(screen.queryByText(/is in a closed month/)).not.toBeInTheDocument();
  });

  it('asks before leaving when only the payment date was changed', async () => {
    const { router } = renderPayments();
    stepDate('day', 'ArrowDown');
    await act(async () => { await router.navigate('/elsewhere'); });
    expect(await screen.findByText('Leave without saving?')).toBeInTheDocument();
  });

  it('keeps the picked date for the next check, without counting it as unsaved', async () => {
    const { router } = await fillPayment();
    stepDate('day', 'ArrowDown', 3);
    apply();
    fireEvent.click(await screen.findByRole('button', { name: /Next Check/ }));
    expect(shownDate()).toBe('11/21/2026');
    // Said plainly, so a carried date is not missed on the next customer's check.
    expect(screen.getByText(/Kept from the last check: 3 days before today/)).toBeInTheDocument();
    await act(async () => { await router.navigate('/elsewhere'); });
    expect(await screen.findByText('Somewhere else')).toBeInTheDocument();
  });

  it('sends the open invoices the check was allocated against', async () => {
    await fillPayment();
    apply();
    await waitFor(() => expect(rpcCalls()).toHaveLength(1));
    expect(rpcCalls()[0][1].p_expected_open_invoices).toEqual([{ invoice_id: 'i1', balance_cents: 50000 }]);
  });

  it('a list that changed since allocating: nothing saved, a plain warning, amounts cleared, check kept, fresh list', async () => {
    mockRpc.mockImplementation(() => Promise.resolve({ data: null, error: { code: 'P0001', message: "STALE_INVOICE_LIST: this customer's open invoices changed after the payment was allocated; nothing was saved" } }));
    await fillPayment('777');
    expect(screen.getByText('Allocated:').parentElement!).toHaveTextContent('$500.00');
    // Someone else paid part of INV-1 meanwhile: the reload shows the new balance.
    mockFrom.mockImplementation((table: string) => buildChain(
      table === 'customers' ? { data: [customer], error: null }
        : table === 'invoices' ? { data: [{ ...openInvoice, balance_cents: 20000 }], error: null, count: 1 } as { data: unknown; error: unknown }
          : { data: [], error: null },
    ));
    apply();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning', expect.stringMatching(/open invoices changed since you allocated/)));
    await waitFor(() => expect(screen.getByText('Allocated:').parentElement!).toHaveTextContent('$0.00'));
    expect(await screen.findByText('$200.00')).toBeInTheDocument();
    expect((screen.getByLabelText('Check Amount') as HTMLInputElement).value).toBe('500.00');
    expect((screen.getByLabelText('Check #') as HTMLInputElement).value).toBe('777');
    expect(mockToast).not.toHaveBeenCalledWith('error', expect.anything());

    // Allocating again sends the fresh list.
    mockRpc.mockImplementation(() => Promise.resolve(saved));
    fireEvent.click(screen.getByRole('button', { name: /Auto-Allocate/ }));
    apply();
    await waitFor(() => expect(rpcCalls()).toHaveLength(2));
    expect(rpcCalls()[1][1].p_expected_open_invoices).toEqual([{ invoice_id: 'i1', balance_cents: 20000 }]);
  });
});

describe('autoAllocate', () => {
  it('allocates full amount to single invoice', () => {
    const result = autoAllocate(10000, [{ id: 'inv-1', balance_cents: 10000 }]);
    expect(result.get('inv-1')).toBe(10000);
  });

  it('allocates across multiple invoices oldest first', () => {
    const invoices = [
      { id: 'inv-1', balance_cents: 5000 },
      { id: 'inv-2', balance_cents: 3000 },
      { id: 'inv-3', balance_cents: 4000 },
    ];
    const result = autoAllocate(7000, invoices);
    expect(result.get('inv-1')).toBe(5000);
    expect(result.get('inv-2')).toBe(2000);
    expect(result.has('inv-3')).toBe(false);
  });

  it('returns empty map for zero amount', () => {
    const result = autoAllocate(0, [{ id: 'inv-1', balance_cents: 5000 }]);
    expect(result.size).toBe(0);
  });

  it('returns empty map for negative amount', () => {
    const result = autoAllocate(-100, [{ id: 'inv-1', balance_cents: 5000 }]);
    expect(result.size).toBe(0);
  });

  it('skips invoices with zero balance', () => {
    const invoices = [
      { id: 'inv-1', balance_cents: 0 },
      { id: 'inv-2', balance_cents: 3000 },
    ];
    const result = autoAllocate(5000, invoices);
    expect(result.has('inv-1')).toBe(false);
    expect(result.get('inv-2')).toBe(3000);
  });

  it('handles NaN/Infinity gracefully', () => {
    expect(autoAllocate(NaN, [{ id: 'inv-1', balance_cents: 5000 }]).size).toBe(0);
    expect(autoAllocate(Infinity, [{ id: 'inv-1', balance_cents: 5000 }]).size).toBe(0);
  });
});
