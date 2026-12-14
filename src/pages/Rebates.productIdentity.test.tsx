import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Rebates from './Rebates';

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  rpc: vi.fn(),
  toast: vi.fn(),
  insertedProgram: null as Record<string, unknown> | null,
  ranges: [] as Array<[number, number]>,
  role: 'admin',
}));

const siblings = [
  {
    id: 'product-a',
    product_name: 'Same Name',
    sku: 'SKU-A',
    vendor: 'Vendor A',
    manufacturer: 'Maker',
    unit_size: '2.5 GL',
    packaging_variant: 'Jug',
    container_size: 2.5,
    container_unit: 'GL',
    inventory_unit: 'GAL',
    return_policy: 'returnable',
    is_full_tote_only: false,
    product_family: { name: 'Family A' },
  },
  {
    id: 'product-b',
    product_name: 'Same Name',
    sku: 'SKU-B',
    vendor: 'Vendor B',
    manufacturer: 'Maker',
    unit_size: '30 GL',
    packaging_variant: 'Drum',
    container_size: 30,
    container_unit: 'GL',
    inventory_unit: 'GAL',
    return_policy: 'non_returnable',
    is_full_tote_only: false,
    product_family: { name: 'Family B' },
  },
];

function query(data: unknown, error: { message: string } | null = null) {
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'is', 'order', 'limit', 'delete']) {
    builder[method] = vi.fn(() => builder);
  }
  builder.insert = vi.fn((payload: Record<string, unknown>) => {
    mocks.insertedProgram = payload;
    return builder;
  });
  builder.update = vi.fn((payload: Record<string, unknown>) => {
    mocks.insertedProgram = payload;
    return builder;
  });
  // Paged reads ask for one slice at a time and stop at an empty page.
  builder.range = vi.fn((from: number, to: number) => {
    mocks.ranges.push([from, to]);
    return query(Array.isArray(data) ? data.slice(from, to + 1) : data, error);
  });
  builder.then = (resolve: (value: unknown) => void) =>
    Promise.resolve({ data, error }).then(resolve);
  return builder;
}

vi.mock('../lib/db', () => ({
  supabase: { from: mocks.from, rpc: mocks.rpc },
  checkMutationResult: vi.fn(),
  sanitizeError: (error: { message?: string }) => error.message ?? 'error',
  assertRpcResult: (value: unknown) => value,
  hasRpcCode: () => false,
  RpcErrorCodes: {},
}));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ profile: { id: 'fixture-user' }, role: mocks.role }),
}));

vi.mock('../components/ui/Toast', () => ({
  useToast: () => ({ toast: mocks.toast }),
}));

vi.mock('../hooks/useIdempotencyKey', () => ({
  useIdempotencyKey: () => ({ getKey: () => 'idem-1', resetKey: vi.fn(), getKeyFor: (scope: string) => `idem-${scope}`, resetKeyFor: vi.fn() }),
}));

vi.mock('../lib/criticalAction', () => ({
  runCriticalAction: async (options: {
    action: () => Promise<unknown>;
    onSuccess?: (result: unknown) => void;
  }) => {
    const result = await options.action();
    options.onSuccess?.(result);
  },
}));

vi.mock('../lib/activityLogger', () => ({ logActivity: vi.fn() }));

describe('Rebates Product identity writers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.insertedProgram = null;
    mocks.ranges = [];
    mocks.role = 'admin';
    mocks.rpc.mockImplementation(async (name: string) => name === '_activity_row_hidden_from_caller' ? {
      data: false,
      error: null,
    } : {
      data: { claim_id: 'claim-1', claim_number: 'RC-1' },
      error: null,
    });
    mocks.from.mockImplementation((table: string) => {
      if (table === 'products') return query(siblings);
      if (table === 'customers') return query([]);
      if (table === 'orders') return query([]);
      if (table === 'rebate_claims' && mocks.role === 'sales_rep') {
        return query([
          { id: 'fixture-claim', claim_number: 'RC-ROLE', quantity: 1, status: 'pending', claim_amount_cents: 7200 },
          { id: 'fixture-paid', claim_number: 'RC-PAID', quantity: 1, status: 'paid', claim_amount_cents: 1234, paid_amount_cents: 0 },
        ]);
      }
      if (table === 'rebate_programs') {
        return query([{
          id: 'program-1',
          program_name: 'Program One',
          manufacturer: 'Maker',
          status: 'active',
          start_date: '2026-01-01',
          end_date: '2026-12-31',
          rebate_type: 'per_unit',
          rebate_amount: 1,
          season: 2026,
        }]);
      }
      return query([]);
    });
  });

  it('shows a sales rep programs and claim amounts without offering admin management', async () => {
    mocks.role = 'sales_rep';
    render(<Rebates />);
    expect(await screen.findByText('Program One', { exact: true })).toBeInTheDocument();
    expect(await screen.findByText('$72.00', { exact: true })).toBeInTheDocument();
    expect(screen.getByText('$0.00', { exact: true })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /add program|program one|edit|delete/i })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /^claims$/i }));
    expect(await screen.findByText('RC-ROLE', { exact: true })).toBeInTheDocument();
    expect(screen.getAllByText('$72.00', { exact: true }).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: /new claim/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(submit|approve|mark paid|delete claim)$/i })).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'Actions' })).toBeNull();
  });

  it.each([
    { data: null, error: { code: 'PGRST202' } },
    { data: true, error: null },
  ])('withholds the sales-rep screen unless the database confirms access (%j)', async (response) => {
    mocks.role = 'sales_rep';
    mocks.rpc.mockResolvedValueOnce(response);
    render(<Rebates />);

    expect(await screen.findByText(/Rebates is unavailable/)).toBeInTheDocument();
    expect(mocks.from).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /new claim/i })).toBeNull();
  });

  it('marks claim totals unavailable when the claim read fails', async () => {
    const defaultFrom = mocks.from.getMockImplementation()!;
    mocks.from.mockImplementation((table: string) => table === 'rebate_claims'
      ? query(null, { message: 'Could not load fixture claims' }) : defaultFrom(table));
    render(<Rebates />);

    expect(await screen.findAllByText('Unavailable', { exact: true })).toHaveLength(2);
    expect(screen.queryByText('$0.00', { exact: true })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^claims$/i }));
    expect(await screen.findByText('Could not load rebate claims')).toBeInTheDocument();
    expect(screen.queryByText('No rebate claims', { exact: true })).toBeNull();
  });

  it('deletes a program and its claims with one database call, then refreshes the pending total', async () => {
    const defaultFrom = mocks.from.getMockImplementation()!;
    const defaultRpc = mocks.rpc.getMockImplementation()!;
    let claims = [{ id: 'pending-claim', status: 'pending', claim_amount_cents: 7200 }];
    const deletes = vi.fn();
    mocks.from.mockImplementation((table: string) => {
      if (table !== 'rebate_claims') return defaultFrom(table);
      const builder = query(claims);
      builder.delete = deletes;
      return builder;
    });
    mocks.rpc.mockImplementation(async (name: string, args: unknown) => {
      if (name !== 'delete_rebate_program') return defaultRpc(name, args);
      claims = [];
      return { data: { program_id: 'program-1', claims_deleted: 1 }, error: null };
    });
    render(<Rebates />);
    expect(await screen.findByText('$72.00', { exact: true })).toBeInTheDocument();
    fireEvent.click(screen.getByTitle('Delete program'));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete Program' }));
    await waitFor(() => expect(screen.queryByText('$72.00', { exact: true })).toBeNull());
    expect(await screen.findAllByText('$0.00', { exact: true })).toHaveLength(2);
    expect(mocks.rpc).toHaveBeenCalledWith('delete_rebate_program', {
      p_program_id: 'program-1',
      p_idempotency_key: 'idem-program-1',
    });
    expect(deletes).not.toHaveBeenCalled();
  });

  it('keeps the claims and tells the admin when the program delete fails', async () => {
    const defaultRpc = mocks.rpc.getMockImplementation()!;
    mocks.rpc.mockImplementation(async (name: string, args: unknown) => name === 'delete_rebate_program'
      ? { data: null, error: { message: 'connection lost' } }
      : defaultRpc(name, args));
    render(<Rebates />);
    fireEvent.click(await screen.findByTitle('Delete program'));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete Program' }));
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.any(String)));
    expect(mocks.toast).not.toHaveBeenCalledWith('success', expect.any(String));
  });

  it('keeps claim totals exact when their sum exceeds the safe number range', async () => {
    const defaultFrom = mocks.from.getMockImplementation()!;
    mocks.from.mockImplementation((table: string) => table === 'rebate_claims' ? query([
      { id: 'large-claim', quantity: 1, status: 'pending', claim_amount_cents: Number.MAX_SAFE_INTEGER },
      { id: 'small-claim', quantity: 1, status: 'pending', claim_amount_cents: 2 },
    ]) : defaultFrom(table));
    render(<Rebates />);

    expect(await screen.findByText('$90,071,992,547,409.93', { exact: true })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^claims$/i }));
    expect(await screen.findByText('$90,071,992,547,409.91', { exact: true })).toBeInTheDocument();
  });

  it('distinguishes same-name siblings and inserts exact Product UUID B for a program', async () => {
    render(<Rebates />);
    fireEvent.click(await screen.findByRole('button', { name: /add program/i }));
    const dialog = screen.getByRole('dialog', { name: /new rebate program/i });
    const productSelect = within(dialog).getAllByRole('combobox')[0];
    const labels = within(productSelect).getAllByRole('option').map((option) => option.textContent);
    expect(labels.some((label) => label?.includes('SKU-A') && label.includes('Family A'))).toBe(true);
    expect(labels.some((label) => label?.includes('SKU-B') && label.includes('Family B'))).toBe(true);

    fireEvent.change(within(dialog).getByLabelText(/program name/i), { target: { value: 'Test Program' } });
    fireEvent.change(within(dialog).getByLabelText(/manufacturer/i), { target: { value: 'Maker' } });
    fireEvent.change(productSelect, { target: { value: 'product-b' } });
    fireEvent.change(within(dialog).getByLabelText(/start date/i), { target: { value: '2026-01-01' } });
    fireEvent.change(within(dialog).getByLabelText(/end date/i), { target: { value: '2026-12-31' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /create program/i }));

    await waitFor(() => expect(mocks.insertedProgram).toEqual(expect.objectContaining({
      product_id: 'product-b',
    })));
  });

  it('lets a sales rep create a claim with the exact Product UUID and retry key', async () => {
    mocks.role = 'sales_rep';
    render(<Rebates />);
    fireEvent.click(await screen.findByRole('button', { name: /^claims$/i }));
    fireEvent.click(await screen.findByRole('button', { name: /new claim/i }));
    const dialog = screen.getByRole('dialog', { name: /new rebate claim/i });
    const selects = within(dialog).getAllByRole('combobox');
    const productSelect = selects[3];
    const labels = within(productSelect).getAllByRole('option').map((option) => option.textContent);
    expect(labels.some((label) => label?.includes('SKU-A') && label.includes('Family A'))).toBe(true);
    expect(labels.some((label) => label?.includes('SKU-B') && label.includes('Family B'))).toBe(true);

    fireEvent.change(selects[0], { target: { value: 'program-1' } });
    fireEvent.change(productSelect, { target: { value: 'product-b' } });
    const quantity = within(dialog).getByLabelText(/quantity/i);
    fireEvent.change(quantity, { target: { value: '2' } });
    const amount = within(dialog).getByLabelText(/claim amount/i);
    const submit = within(dialog).getByRole('button', { name: /create claim/i });
    for (const value of ['-25', '0']) {
      fireEvent.change(amount, { target: { value } });
      fireEvent.click(submit);
      expect(mocks.toast).toHaveBeenLastCalledWith('error', expect.stringContaining('Claim amount must be more than $0.00'));
      expect(mocks.rpc).not.toHaveBeenCalledWith('create_rebate_claim', expect.anything());
    }

    fireEvent.change(amount, { target: { value: '25' } });
    for (const value of ['2.125', '0', '100000000']) {
      fireEvent.change(quantity, { target: { value } });
      fireEvent.click(submit);
      expect(mocks.toast).toHaveBeenLastCalledWith('error', expect.stringContaining('up to two decimal places'));
      expect(mocks.rpc).not.toHaveBeenCalledWith('create_rebate_claim', expect.anything());
    }

    fireEvent.change(quantity, { target: { value: '2.25' } });
    fireEvent.click(submit);

    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith(
      'create_rebate_claim',
      expect.objectContaining({ p_product_id: 'product-b', p_quantity: 2.25, p_claim_amount_cents: 2500, p_idempotency_key: 'idem-1' }),
    ));
  });

  it('offers every order in the claim dialog, past the 1,000-row page size', async () => {
    const manyOrders = Array.from({ length: 1500 }, (_, i) => ({
      id: `order-${i}`,
      order_number: `ORD-${String(i).padStart(4, '0')}`,
      customer_id: null,
    }));
    const base = mocks.from.getMockImplementation()!;
    mocks.from.mockImplementation((table: string) => (table === 'orders' ? query(manyOrders) : base(table)));

    render(<Rebates />);
    fireEvent.click(await screen.findByRole('button', { name: /^claims$/i }));
    fireEvent.click(await screen.findByRole('button', { name: /new claim/i }));
    const dialog = screen.getByRole('dialog', { name: /new rebate claim/i });
    const orderSelect = within(dialog).getAllByRole('combobox')[2];

    // 1,500 orders plus the "Optional..." placeholder, including one only on page two.
    expect(within(orderSelect).getAllByRole('option')).toHaveLength(1501);
    expect(within(orderSelect).getByRole('option', { name: 'ORD-1499' })).toBeInTheDocument();
    expect(mocks.ranges).toEqual(expect.arrayContaining([[0, 999], [950, 1949]]));
  }, 30000);
});
