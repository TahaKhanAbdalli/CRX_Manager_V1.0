/**
 * Reports.paging.test.tsx — Goal 4: report lists read every row.
 *
 * Commissions, posted applications and the report functions (customer balance here)
 * used to be one request, which the server silently cuts off at 1,000 rows (posted
 * applications at 500). The fake server below behaves like PostgREST: no reply holds
 * more than 1,000 rows, `.range()` returns that slice, and `{ count: 'exact' }` gets
 * the count of every matching row. Tables and report functions are paged the same way.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

type Row = Record<string, unknown>;

const H = vi.hoisted(() => ({
  auth: {
    role: 'admin' as 'admin' | 'sales_rep',
    profile: { id: 'admin-1', role: 'admin' as 'admin' | 'sales_rep' },
    deniedPages: [] as string[],
  },
  tables: {} as Record<string, Row[]>,
  functions: {} as Record<string, Row[]>,
  // get_admin_cost_fields' reply: cost fields keyed by row id.
  costFields: {} as Record<string, Row>,
  // A table or function whose pages from this offset on fail, like a dropped connection.
  failPage: null as { source: string; from: number } | null,
  reads: [] as string[],
  // The columns each read sorted on, by table or function.
  orders: {} as Record<string, string[]>,
  toast: vi.fn(),
  exportToCSV: vi.fn(),
  // Every report-function call's name and arguments, in order.
  rpcCalls: [] as { name: string; args: Record<string, unknown> | undefined }[],
  // A source whose reads wait until the gate opens, like a slow request.
  hold: null as { source: string; gate: Promise<void> } | null,
}));

const SERVER_ROW_CAP = 1000;

function serverRead(source: string, all: () => Row[]): Record<string, unknown> {
  let rows = all();
  let countRequested = false;
  let range: [number, number] | null = null;
  const b: Record<string, unknown> = {};
  const self = () => b;
  for (const m of ['eq', 'neq', 'limit', 'not', 'is', 'gte', 'lte', 'abortSignal']) b[m] = self;
  const sorted: string[] = [];
  H.orders[source] = sorted;
  b.order = (column: string) => { sorted.push(column); return b; };
  b.select = (_columns: string, options?: { count?: string }) => { countRequested = Boolean(options?.count); return b; };
  b.in = (column: string, values: unknown[]) => {
    if (column !== 'status') rows = rows.filter((r) => values.includes(r[column]));
    return b;
  };
  b.range = (from: number, to: number) => { range = [from, to]; H.reads.push(source); return b; };
  const settle = () => {
    if (H.failPage?.source === source && range && range[0] >= H.failPage.from) {
      return { data: null, error: { message: 'connection reset' }, count: null };
    }
    // A source set to null answers with no list and no error (To-Do 10.5).
    if (rows === null) return { data: null, error: null, count: null };
    const [from, to] = range ?? [0, Infinity];
    return { data: rows.slice(from, to + 1).slice(0, SERVER_ROW_CAP), error: null, count: countRequested ? rows.length : null };
  };
  b.then = (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
    Promise.resolve(H.hold?.source === source ? H.hold.gate : undefined).then(settle).then(onFulfilled, onRejected);
  return b;
}

vi.mock('../lib/db', () => ({
  supabase: {
    from: (table: string) => serverRead(table, () => (table in H.tables ? H.tables[table] : [])),
    rpc: (name: string, args: Record<string, unknown> | undefined, options?: { count?: string }) => {
      // Cost fields come back as one object keyed by id, not as rows.
      if (name === 'get_admin_cost_fields') return Promise.resolve({ data: H.costFields, error: null });
      H.rpcCalls.push({ name, args });
      // The profitability report answers per grouping: H.functions['get_profitability_report:customer'].
      const source = name === 'get_profitability_report' ? `${name}:${String(args?.p_group_by)}` : name;
      const read = serverRead(source, () => (source in H.functions ? H.functions[source] : []));
      return (read.select as (c: string, o?: { count?: string }) => unknown)('*', options);
    },
  },
  assertRpcResult: <T,>(data: T) => {
    if (data == null) throw new Error('RPC returned no data');
    return data;
  },
  sanitizeError: (error: unknown) => String(error),
}));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => H.auth }));
vi.mock('../components/ui/Toast', () => ({ useToast: () => ({ toast: H.toast }) }));
vi.mock('../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));
vi.mock('../lib/activityLogger', () => ({ logActivity: vi.fn() }));
// M15's kit DatePicker takes no typed keystrokes in jsdom; a plain field stands in (real-picker wiring:
// src/components/reports/ChemicalSaleHistory.controls.test.tsx).
vi.mock('../components/ui/DatePicker', () => ({
  default: ({ 'aria-label': name, value, onChange }: { 'aria-label': string; value: string | null; onChange: (v: string | null) => void }) => (
    <input aria-label={name} value={value ?? ''} onChange={(e) => onChange(e.target.value || null)} />
  ),
}));
vi.mock('../lib/csvExport', () => ({
  exportToCSV: H.exportToCSV,
  fmtCSV: vi.fn(),
  fmtDateCSV: vi.fn(),
}));
vi.mock('../lib/yearEndSummaryPdf', () => ({ downloadYearEndSummaryPdf: vi.fn(), downloadBatchYearEndSummaries: vi.fn() }));
vi.mock('../components/reports/LogbookReport', () => ({ default: () => <div>Logbook</div> }));
vi.mock('../components/reports/YearEndSummaryDialog', () => ({ default: () => null }));
// M15: the Purchases view's product picker picks one product on click.
vi.mock('../components/products/ProductSearchPicker', () => ({
  default: ({ onSelect }: { onSelect: (p: { id: string; product_name: string }) => void }) => (
    <button type="button" onClick={() => onSelect({ id: 'gly', product_name: 'Glyphosate' })}>pick product</button>),
}))
;
// Drawing thousands of real table rows is slow; each table only reports the rows it was given.
vi.mock('../components/ui/DataTable', () => ({
  default: ({ data, emptyTitle }: { data: unknown[]; emptyTitle?: string }) => (
    <p data-testid={`rows:${emptyTitle}`} data-last={JSON.stringify(data[data.length - 1] ?? null)}>{data.length}</p>
  ),
}));

import Reports from './Reports';

const TOTAL = 1500;
const many = (make: (i: number) => Row): Row[] => Array.from({ length: TOTAL }, (_, i) => make(i));

const openTab = async (category: string, tab: string) => {
  render(<MemoryRouter><Reports /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: category }));
  fireEvent.click(await screen.findByRole('button', { name: tab }));
};

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  H.auth.role = 'admin';
  H.auth.profile = { id: 'admin-1', role: 'admin' };
  H.failPage = null;
  H.hold = null;
  H.reads = [];
  H.orders = {};
  H.tables = {};
  H.functions = {};
  H.costFields = {};
  H.rpcCalls = [];
});
afterEach(() => { cleanup(); });

describe('Reports past the 1,000-row server cap', () => {
  it('sums the unpaid commission total over all 1,500 commissions, not the first 1,000', async () => {
    H.tables.commissions = many((i) => ({
      id: `commission-${String(i).padStart(4, '0')}`,
      status: 'pending',
      commission_amount: '1.00',
      order_date: '2026-09-01',
      recipient: 'Alex',
      customer_name: 'Big Farm',
    }));
    await openTab('Profitability', 'Commissions');

    await waitFor(() => expect(screen.getByTestId('rows:No commissions')).toHaveTextContent(String(TOTAL)));
    expect(screen.getByText(/Unpaid commissions:/).parentElement).toHaveTextContent('$1,500');
  });

  it('lists every customer balance row the report function returns', async () => {
    H.functions.get_customer_balance_listing = many((i) => ({
      customer_id: `customer-${i}`,
      farm_name: `Farm ${i}`,
      total_invoiced: 100,
      total_paid: 0,
      prepay_applied: 0,
      outstanding_balance: 100,
      open_credit: 0,
      invoice_count: 1,
      oldest_unpaid_date: '2026-09-01',
      unavailable_reason: null,
    }));
    await openTab('Financial', 'Customer Balance');

    await waitFor(() => expect(screen.getByTestId('rows:No outstanding balances')).toHaveTextContent(String(TOTAL)));
    // Pages are separate calls: the function's order, then its unique customer id.
    expect(H.orders.get_customer_balance_listing).toEqual(['outstanding_balance', 'customer_id']);
    fireEvent.click(screen.getByRole('button', { name: /Export CSV/ }));
    expect(H.exportToCSV).toHaveBeenCalledTimes(1);
    const exported = H.exportToCSV.mock.calls[0][0] as Row[];
    expect(exported).toHaveLength(TOTAL);
    expect(new Set(exported.map((r) => r.customer_id)).size).toBe(TOTAL);
  });

  it('lists every posted application (this list used to stop at 500), with applicator names', async () => {
    H.tables.application_records = many((i) => ({
      id: `app-${String(i).padStart(4, '0')}`,
      record_number: `APP-${i}`,
      application_date: '2026-09-01',
      customer: { farm_name: 'Big Farm' },
      field: { field_name: 'North 40' },
      applicator_id: i === TOTAL - 1 ? 'applicator-1' : null,
      applicator_name: null,
      invoice_id: `invoice-${i}`,
    }));
    H.tables.profile_public_view = [{ id: 'applicator-1', full_name: 'Pat Sprayer' }];
    await openTab('Operational', 'Posted Applications');

    const table = screen.getByTestId('rows:No posted applications');
    await waitFor(() => expect(table).toHaveTextContent(String(TOTAL)));
    // The last record, only on the second page, carries its applicator's name.
    const last = JSON.parse(table.getAttribute('data-last') ?? 'null') as Row;
    expect(last).toMatchObject({ record_number: `APP-${TOTAL - 1}`, applicator_name: 'Pat Sprayer' });
  });

  it('lists every active product whose cost is stale or undated, across pages (To-Do 0.7)', async () => {
    const fresh = new Date().toISOString();
    H.tables.products = many((i) => ({
      id: `product-${String(i).padStart(4, '0')}`,
      product_name: `Product ${String(i).padStart(4, '0')}`,
      sku: null, category: null, vendor: 'Wells', is_active: true,
    }));
    // Even products changed cost today; odd ones (750, half on the second page) have no date.
    for (let i = 0; i < TOTAL; i += 2) {
      H.costFields[`product-${String(i).padStart(4, '0')}`] = { current_cost: 10, cost_updated_date: fresh };
    }
    H.costFields['product-0000'] = { current_cost: 10, cost_updated_date: '2025-01-15T15:00:00Z' };
    await openTab('Operational', 'Stale Costs');

    const table = screen.getByTestId('rows:No stale costs');
    await waitFor(() => expect(table).toHaveTextContent(String(TOTAL / 2 + 1)));
    expect(H.orders.products).toEqual(['product_name', 'id']);
    // Undated first, the dated old one last.
    expect(JSON.parse(table.getAttribute('data-last') ?? 'null')).toMatchObject({ id: 'product-0000', cost_as_of: '2025-01-15' });
    fireEvent.click(screen.getByRole('button', { name: /Export CSV/ }));
    const exported = H.exportToCSV.mock.calls[0][0] as Row[];
    expect(exported).toHaveLength(TOTAL / 2 + 1);
    expect(H.exportToCSV.mock.calls[0][2]).toBe('stale_costs_over_90_days');
  });

  it('treats a product page with no list as a failure, not "no stale costs"', async () => {
    H.tables.products = null as unknown as Row[];
    await openTab('Operational', 'Stale Costs');

    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded completely');
    expect(screen.queryByTestId('rows:No stale costs')).not.toBeInTheDocument();
    expect(H.toast).toHaveBeenCalledWith('error', 'Failed to load stale costs.');
  });

  it('lists every active product priced at or below a 1% margin, across pages (#2599)', async () => {
    H.tables.products = many((i) => ({
      id: `product-${String(i).padStart(4, '0')}`,
      product_name: `Product ${String(i).padStart(4, '0')}`,
      sku: null, category: null, vendor: 'Wells', is_active: true,
      // Every 100th product has tier 1 at $10.10 on a $10.00 cost (0.99%); the rest are at $11.00.
      tier1_price: i % 100 === 0 ? 10.1 : 11, tier2_price: 11, tier3_price: 11,
    }));
    for (let i = 0; i < TOTAL; i++) H.costFields[`product-${String(i).padStart(4, '0')}`] = { current_cost: 10 };
    // The last one is below cost on tier 3, and on the second page.
    H.tables.products[TOTAL - 1].tier3_price = 9;
    await openTab('Operational', 'Near-Cost Prices');

    const table = screen.getByTestId('rows:No near-cost prices');
    await waitFor(() => expect(table).toHaveTextContent(String(TOTAL / 100 + 1)));
    fireEvent.click(screen.getByRole('button', { name: /Export CSV/ }));
    const exported = H.exportToCSV.mock.calls[0][0] as Row[];
    expect(exported).toHaveLength(TOTAL / 100 + 1);
    // Worst first.
    expect(exported[0]).toMatchObject({ id: `product-${TOTAL - 1}`, near_cost_tiers: '3', lowest_margin_bp: -1111 });
    expect(H.exportToCSV.mock.calls[0][2]).toBe('near_cost_prices');
  });

  it('fails the near-cost report when the cost read misses a product', async () => {
    H.tables.products = [{ id: 'p-1', product_name: 'P', is_active: true, tier1_price: 1, tier2_price: 1, tier3_price: 1 }];
    await openTab('Operational', 'Near-Cost Prices');

    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded completely');
    expect(screen.queryByTestId('rows:No near-cost prices')).not.toBeInTheDocument();
    expect(H.toast).toHaveBeenCalledWith('error', 'Failed to load near-cost prices.');
  });

  it('keeps the stale-cost tab from a sales rep', async () => {
    H.auth.role = 'sales_rep';
    H.auth.profile = { id: 'rep-1', role: 'sales_rep' };
    render(<MemoryRouter><Reports /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Operational' }));
    await screen.findByRole('button', { name: 'Chemical History' });
    expect(screen.queryByRole('button', { name: 'Stale Costs' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Near-Cost Prices' })).not.toBeInTheDocument();
    expect(H.reads).not.toContain('products');
  });

  it('reads profit by customer, product and month from the server report (To-Do 0.6), every group', async () => {
    const group = (key: string, revenue: number) => ({
      group_key: key, total_revenue: revenue, total_cost: revenue / 2, total_profit: revenue / 2,
      margin_pct: 50, order_count: 2, units_sold: 10,
    });
    H.functions['get_profitability_report:customer'] = many((i) => group(`Farm ${String(i).padStart(4, '0')}`, i + 1));
    H.functions['get_profitability_report:product'] = [group('Product A', 900), group('Product B', 1200)];
    H.functions['get_profitability_report:month'] = [group('2026-08', 2100), group('2026-09', 900)];
    render(<MemoryRouter><Reports /></MemoryRouter>);

    // By Customer opens first: every one of the 1,500 groups, highest revenue first.
    const customers = await screen.findByTestId('rows:No customer data');
    await waitFor(() => expect(customers).toHaveTextContent(String(TOTAL)));
    expect(JSON.parse(customers.getAttribute('data-last') ?? 'null')).toMatchObject({ farm_name: 'Farm 0000', total_revenue: 1, total_profit: 0.5, margin_pct: 50, order_count: 2 });
    expect(H.orders['get_profitability_report:customer']).toEqual(['group_key']);
    expect(H.rpcCalls.filter((c) => c.name === 'get_profitability_report').map((c) => c.args)).toContainEqual(
      { p_group_by: 'customer', p_start_date: undefined, p_end_date: undefined });
    // No order or order-line table is added up in the browser any more.
    expect(H.reads).not.toContain('orders');
    expect(H.reads).not.toContain('order_items');

    fireEvent.change(screen.getByText('Start Date').parentElement!.querySelector('input')!, { target: { value: '2026-08-01' } });
    await waitFor(() => expect(H.rpcCalls.map((c) => c.args)).toContainEqual(
      { p_group_by: 'customer', p_start_date: '2026-08-01', p_end_date: undefined }));

    fireEvent.click(screen.getByRole('button', { name: 'By Product' }));
    const products = await screen.findByTestId('rows:No product data');
    await waitFor(() => expect(products).toHaveTextContent('2'));
    expect(JSON.parse(products.getAttribute('data-last') ?? 'null')).toMatchObject({ product_name: 'Product A', units_sold: 10 });

    fireEvent.click(screen.getByRole('button', { name: 'Booked Sales Summary' }));
    const months = await screen.findByTestId('rows:No revenue data');
    await waitFor(() => expect(months).toHaveTextContent('2'));
    // Newest month first: the last row is August.
    expect(JSON.parse(months.getAttribute('data-last') ?? 'null')).toEqual({ month: '2026-08', revenue: 2100, profit: 1050, orders: 2 });
    expect(H.rpcCalls.map((c) => c.args?.p_group_by)).toEqual(expect.arrayContaining(['customer', 'product', 'month']));
  });

  it('shows an error, not part of the profit report, when a later page of it fails', async () => {
    H.functions['get_profitability_report:customer'] = many((i) => ({ group_key: `Farm ${i}`, total_revenue: 1 }));
    H.failPage = { source: 'get_profitability_report:customer', from: 1 };
    render(<MemoryRouter><Reports /></MemoryRouter>);

    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded completely');
    expect(screen.queryByTestId('rows:No customer data')).not.toBeInTheDocument();
    expect(H.toast).toHaveBeenCalledWith('error', 'Failed to load customer profitability.');
    expect(screen.getByRole('button', { name: /Export CSV/ })).toBeDisabled();
  });

  it('treats a page of the profit report that answers with no list as a failure, not an empty report', async () => {
    H.functions['get_profitability_report:customer'] = null as unknown as Row[];
    render(<MemoryRouter><Reports /></MemoryRouter>);

    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded completely');
    expect(screen.queryByTestId('rows:No customer data')).not.toBeInTheDocument();
  });

  it('shows an error and blocks export, not the first 1,000 rows, when a later page fails', async () => {
    H.functions.get_customer_balance_listing = many((i) => ({ customer_id: `customer-${i}`, farm_name: `Farm ${i}` }));
    H.failPage = { source: 'get_customer_balance_listing', from: 1 };
    await openTab('Financial', 'Customer Balance');

    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded completely');
    expect(screen.queryByTestId('rows:No outstanding balances')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Export CSV/ })).toBeDisabled();
  });

  it('reads the Year-End customer list once, even when there are no active customers', async () => {
    H.tables.customers = [];
    render(<MemoryRouter><Reports /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Year-End Summaries' }));

    await waitFor(() => expect(H.reads.filter((s) => s === 'customers')).toHaveLength(1));
    // An empty result leaves the list length at 0, so the effect has nothing new to run on.
    await new Promise((r) => setTimeout(r, 200));
    expect(H.reads.filter((s) => s === 'customers')).toHaveLength(1);
  });

  it('shows a dash, not $0, for unpaid commissions when the commission list fails', async () => {
    H.tables.commissions = many((i) => ({ id: `commission-${i}`, status: 'pending', commission_amount: '1.00', order_date: '2026-09-01' }));
    H.failPage = { source: 'commissions', from: 1 };
    await openTab('Profitability', 'Commissions');

    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded completely');
    expect(screen.getByText(/Unpaid commissions:/).parentElement).toHaveTextContent('—');
    expect(screen.queryByTestId('rows:No commissions')).not.toBeInTheDocument();
  });
});

// KI-95: a customer whose balance get_customer_balance_listing cannot rebuild as of the date comes
// back flagged with no amounts. It is listed in a warning, kept out of the table, never shown as $0.
describe('Customer Balance with a customer that cannot be shown as of the date', () => {
  const flagged = (id: string, farm: string, reason: string): Row => ({
    customer_id: id, farm_name: farm, total_invoiced: null, total_paid: null, prepay_applied: null,
    outstanding_balance: null, open_credit: null, invoice_count: null, oldest_unpaid_date: null,
    unavailable_reason: reason,
  });

  it('lists the flagged customer in a warning with its reason, keeps it out of the table, and exports it with blank amounts', async () => {
    H.functions.get_customer_balance_listing = [
      {
        customer_id: 'c1', farm_name: 'Big Farm', total_invoiced: 100, total_paid: 0, prepay_applied: 0,
        outstanding_balance: 100, open_credit: 0, invoice_count: 1, oldest_unpaid_date: '2026-09-01', unavailable_reason: null,
      },
      flagged('c2', 'Twin Stamp Farm', 'HISTORICAL_POSTING_RECONSTRUCTION_UNAVAILABLE'),
    ];
    await openTab('Financial', 'Customer Balance');

    await waitFor(() => expect(screen.getByTestId('rows:No balances can be shown for this date')).toHaveTextContent('1'));
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('1 customer cannot be shown as of this date');
    expect(alert).toHaveTextContent("Twin Stamp Farm — an invoice's posting history has two changes recorded at the same moment");
    expect(screen.getByTestId('rows:No balances can be shown for this date').dataset.last).toContain('Big Farm');

    fireEvent.click(screen.getByRole('button', { name: /Export CSV/ }));
    const [exported, columns] = H.exportToCSV.mock.calls[0] as [Row[], { key: string; format?: (v: unknown) => string }[]];
    expect(exported.map((r) => r.customer_id)).toEqual(['c1', 'c2']);
    const column = (key: string) => columns.find((c) => c.key === key)!;
    // A flagged row's money cells are blank, not $0.00.
    expect(column('outstanding_balance').format!(null)).toBe('');
    expect(column('total_invoiced').format!(null)).toBe('');
    expect(column('unavailable_reason').format!('HISTORICAL_BALANCE_RECONSTRUCTION_UNAVAILABLE'))
      .toBe('Cannot be shown as of this date: a payment, prepay or write-off was entered after this date');
    expect(column('unavailable_reason').format!(null)).toBe('');
  });

  it('says no balances can be shown, rather than none are owed, when every customer is flagged', async () => {
    H.functions.get_customer_balance_listing = [
      flagged('c1', 'Late Payer Farm', 'HISTORICAL_BALANCE_RECONSTRUCTION_UNAVAILABLE'),
      flagged('c2', 'Voided Farm', 'HISTORICAL_VOID_RECONSTRUCTION_UNAVAILABLE'),
    ];
    await openTab('Financial', 'Customer Balance');

    expect(await screen.findByRole('alert')).toHaveTextContent('2 customers cannot be shown as of this date');
    expect(screen.getByTestId('rows:No balances can be shown for this date')).toHaveTextContent('0');
    expect(screen.queryByTestId('rows:No outstanding balances')).not.toBeInTheDocument();
  });

  // M15: Chemical History opens on Sales (the billed report); Purchases is today's report, purchase rows only.
  it('starts the Sales report over, with no earlier rows, when a different user signs in on the same screen', async () => {
    H.auth.role = 'sales_rep';
    H.auth.profile = { id: 'rep-1', role: 'sales_rep' };
    H.functions.get_chemical_sale_history = [
      { invoice_date: '2026-11-12', invoice_id: 'inv-a', invoice_number: 'INV-0101', invoice_item_id: 'l1', line_order: 0, customer_id: 'c1', customer_name: 'Rep One Farm',
        account_number: '1', product_id: 'gly', product_name: 'Glyphosate', epa_registration: null, manufacturer: null, vendor: null, category: null, is_rup: false, crop: null,
        acres: null, quantity: 1, unit: 'gal', unit_price_cents: 100, total_cents: 100, unit_cost_cents: null, total_cost_cents: null, margin_pct: null, split_group_id: null, split_pct: null },
    ];
    const view = render(<MemoryRouter><Reports /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Operational' }));
    await screen.findByRole('button', { name: 'Sales', pressed: true });
    fireEvent.change(screen.getByLabelText('Start Date'), { target: { value: '2026-11-01' } });
    fireEvent.change(screen.getByLabelText('End Date'), { target: { value: '2026-11-30' } });
    const calls = () => H.rpcCalls.filter((c) => c.name === 'get_chemical_sale_history').length;
    const shownRows = () => screen.getByTestId('rows:No billed chemical sales match these filters');
    await waitFor(() => expect(shownRows()).toHaveTextContent('1'));
    expect(JSON.parse(shownRows().getAttribute('data-last') ?? 'null')).toMatchObject({ customer_name: 'Rep One Farm' });
    const before = calls();
    let open = () => {};
    H.hold = { source: 'get_chemical_sale_history', gate: new Promise<void>((r) => { open = r; }) };
    H.functions.get_chemical_sale_history = [{ ...H.functions.get_chemical_sale_history[0], invoice_item_id: 'l2', customer_name: 'Rep Two Farm' }];
    H.auth.profile = { id: 'rep-2', role: 'sales_rep' };
    view.rerender(<MemoryRouter><Reports /></MemoryRouter>);
    await waitFor(() => expect(calls()).toBe(before + 1));
    // While the second rep's read is pending, nothing of the first rep's stays on screen.
    expect(shownRows()).toHaveTextContent('0');
    open();
    await waitFor(() => expect(JSON.parse(shownRows().getAttribute('data-last') ?? 'null')).toMatchObject({ customer_name: 'Rep Two Farm' }));
  });

  it('opens the Sales report on This Season, not an empty "Pick a start and end date", when both dates are blank', async () => {
    H.auth.role = 'sales_rep';
    H.auth.profile = { id: 'rep-1', role: 'sales_rep' };
    H.functions.get_chemical_sale_history = [];
    render(<MemoryRouter><Reports /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Operational' }));
    await screen.findByRole('button', { name: 'Sales', pressed: true });
    await waitFor(() => expect(screen.getByLabelText('Start Date')).not.toHaveValue(''));
    const start = (screen.getByLabelText('Start Date') as HTMLInputElement).value;
    const end = (screen.getByLabelText('End Date') as HTMLInputElement).value;
    expect(end).not.toBe('');
    await waitFor(() => expect(H.rpcCalls.filter((c) => c.name === 'get_chemical_sale_history').map((c) => [c.args?.p_start_date, c.args?.p_end_date])).toContainEqual([start, end]));
    expect(screen.queryByText('Pick a start and end date')).toBeNull();
  });

  it('keeps Purchases Export off while a new range loads, so it never exports the last range', async () => {
    H.auth.role = 'sales_rep';
    H.auth.profile = { id: 'rep-1', role: 'sales_rep' };
    H.functions.get_chemical_history = [
      { transaction_date: '2026-11-05', transaction_type: 'Purchase', reference_number: 'PO-1', customer_name: 'Nutrien Ag', quantity: 120, unit: 'gal', unit_price: null, total_amount: null, notes: null },
    ];
    render(<MemoryRouter><Reports /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Operational' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Purchases', pressed: false }));
    fireEvent.change(screen.getByLabelText('Start Date'), { target: { value: '2026-11-01' } });
    fireEvent.change(screen.getByLabelText('End Date'), { target: { value: '2026-11-30' } });
    fireEvent.click(screen.getByRole('button', { name: 'pick product' }));
    await waitFor(() => expect(screen.getByTestId('rows:No purchases in this range')).toHaveTextContent('1'));
    const exportButton = () => screen.getByRole('button', { name: /Export CSV/ });
    await waitFor(() => expect(exportButton()).toBeEnabled());

    let open = () => {};
    H.hold = { source: 'get_chemical_history', gate: new Promise<void>((r) => { open = r; }) };
    fireEvent.change(screen.getByLabelText('End Date'), { target: { value: '2026-12-31' } });
    await waitFor(() => expect(H.rpcCalls.filter((c) => c.name === 'get_chemical_history').at(-1)?.args).toMatchObject({ p_end_date: '2026-12-31' }));
    expect(exportButton()).toBeDisabled();
    open();
    H.hold = null;
    await waitFor(() => expect(exportButton()).toBeEnabled());
  });

  it('opens Chemical History on Sales and shows only purchase rows under Purchases', async () => {
    H.auth.role = 'sales_rep';
    H.auth.profile = { id: 'rep-1', role: 'sales_rep' };
    H.functions.get_chemical_history = [
      { transaction_date: '2026-11-05', transaction_type: 'Purchase', reference_number: 'PO-1', customer_name: 'Nutrien Ag', quantity: 120, unit: 'gal', unit_price: null, total_amount: null, notes: null },
      { transaction_date: '2026-11-06', transaction_type: 'Sale', reference_number: 'ORD-1', customer_name: 'Farm', quantity: 2, unit: 'gal', unit_price: 20, total_amount: 40, notes: null },
    ];
    render(<MemoryRouter><Reports /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Operational' }));
    // A two-button switch (aria-pressed), not a tablist: no arrow-key tab semantics to promise.
    expect(await screen.findByRole('button', { name: 'Sales', pressed: true })).toBeInTheDocument();
    expect(screen.getByText(/from billed \(posted, overdue or paid\) chemical-sale invoices by invoice date/)).toBeInTheDocument();
    expect(H.rpcCalls.map((c) => c.name)).not.toContain('get_chemical_history');

    fireEvent.click(screen.getByRole('button', { name: 'Purchases', pressed: false }));
    expect(await screen.findByTestId('rows:Pick a product to see its purchases')).toHaveTextContent('0');
    fireEvent.change(screen.getByLabelText('Start Date'), { target: { value: '2026-11-01' } });
    fireEvent.change(screen.getByLabelText('End Date'), { target: { value: '2026-11-30' } });
    fireEvent.click(screen.getByRole('button', { name: 'pick product' }));
    const rows = await screen.findByTestId('rows:No purchases in this range');
    await waitFor(() => expect(rows).toHaveTextContent('1'));
    expect(JSON.parse(rows.getAttribute('data-last') ?? 'null')).toMatchObject({ transaction_type: 'Purchase', reference_number: 'PO-1' });
    expect(H.rpcCalls.find((c) => c.name === 'get_chemical_history')?.args).toMatchObject({ p_product_id: 'gly' });
  });
});
