/**
 * SalesReports.paging.test.tsx — Goal 4: the sales report reads every line.
 *
 * get_sales_detail_report returns one row per order line, and the server silently cuts
 * a function's rows off at 1,000, so the report's totals used to stop there. The fake
 * server below behaves like PostgREST: no reply holds more than 1,000 rows, `.range()`
 * returns that slice, and `{ count: 'exact' }` gets the count of every row.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

type Row = Record<string, unknown>;

const H = vi.hoisted(() => ({
  auth: { role: 'sales_rep' as 'admin' | 'sales_rep' },
  tables: {} as Record<string, Row[]>,
  functions: {} as Record<string, Row[]>,
  // JSON replies (not paged), by function name.
  replies: {} as Record<string, unknown>,
  // Arguments each JSON reply was asked for.
  replyArgs: [] as unknown[],
  failPage: null as { source: string; from: number } | null,
  // While set, report-function reads wait for it, like a slow network.
  hold: null as Promise<void> | null,
  // The columns each read sorted on, by table or function.
  orders: {} as Record<string, string[]>,
  toast: vi.fn(),
  // A read whose reply has no list, no error and no count (#3487), by source.
  noList: null as string | null,
  // A detail read that throws instead of answering (#3518).
  detailThrow: null as Error | null,
  pdf: vi.fn(),
  sentry: vi.fn(),
  // Detail report calls made, to see whether a cancelled read keeps paging.
  detailCalls: 0,
}));

const SERVER_ROW_CAP = 1000;

function serverRead(source: string, all: Row[]): Record<string, unknown> {
  let countRequested = false;
  let range: [number, number] | null = null;
  const b: Record<string, unknown> = {};
  const self = () => b;
  for (const m of ['eq', 'limit', 'not', 'in']) b[m] = self;
  const sorted: string[] = [];
  H.orders[source] = sorted;
  b.order = (column: string) => { sorted.push(column); return b; };
  b.select = (_columns: string, options?: { count?: string }) => { countRequested = Boolean(options?.count); return b; };
  b.range = (from: number, to: number) => { range = [from, to]; return b; };
  let signal: AbortSignal | null = null;
  b.abortSignal = (s: AbortSignal) => { signal = s; return b; };
  const settle = () => {
    // Like supabase-js: a cancelled request answers with an error.
    if (signal?.aborted) return { data: null, error: { message: 'AbortError' }, count: null };
    if (H.noList === source) return { data: null, error: null, count: null };
    if (H.failPage?.source === source && range && range[0] >= H.failPage.from) {
      return { data: null, error: { message: 'connection reset' }, count: null };
    }
    const [from, to] = range ?? [0, Infinity];
    return { data: all.slice(from, to + 1).slice(0, SERVER_ROW_CAP), error: null, count: countRequested ? all.length : null };
  };
  b.then = (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
    (source.startsWith('get_') && H.hold ? H.hold : Promise.resolve()).then(settle).then(onFulfilled, onRejected);
  return b;
}

vi.mock('../lib/db', () => ({
  supabase: {
    from: (table: string) => serverRead(table, H.tables[table] ?? []),
    rpc: (name: string, args: unknown, options?: { count?: string }) => {
      if (name === 'get_sales_detail_report') H.detailCalls += 1;
      if (name === 'get_sales_detail_report' && H.detailThrow) throw H.detailThrow;
      if (name in H.replies) {
        H.replyArgs.push(args);
        const reply = H.replies[name];
        if (typeof reply === 'function') return reply(args);
        return reply instanceof Error ? Promise.reject(reply) : Promise.resolve({ data: reply, error: null });
      }
      const read = serverRead(name, H.functions[name] ?? []);
      return (read.select as (c: string, o?: { count?: string }) => unknown)('*', options);
    },
  },
  assertRpcResult: <T,>(data: T) => data,
}));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => H.auth }));
vi.mock('../lib/sentry', () => ({ Sentry: { captureException: H.sentry } }));
vi.mock('../components/ui/Toast', () => ({ useToast: () => ({ toast: H.toast }) }));
vi.mock('../components/products/ProductSearchPicker', () => ({ default: () => null }));
vi.mock('../lib/csvExport', () => ({ exportToCSV: vi.fn(), fmtCSV: vi.fn(), fmtDateCSV: vi.fn() }));
vi.mock('../lib/reportPdf', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/reportPdf')>()),
  downloadReportPdf: H.pdf,
}));
// Drawing 1,500 real table rows is slow; the table only reports the rows it was given.
vi.mock('../components/ui/DataTable', () => ({
  default: ({ data }: { data: unknown[] }) => <p data-testid="table-rows">{data.length}</p>,
}));

import SalesReports from './SalesReports';
import { exportToCSV } from '../lib/csvExport';

const TOTAL = 1500;

const line = (i: number): Row => ({
  order_date: '2026-10-01', order_number: `ORD-${i}`, customer_name: 'Big Farm', customer_id: 'c1',
  product_name: 'Roundup', product_id: 'p1', sku: 'R1', category: 'Herbicide', quantity: 1, unit: 'GL',
  unit_price: 10, total_price: 10, cost: null, profit: null, margin_pct: null, sales_rep_name: 'Rep', invoice_number: null, season: 2027,
});

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  H.pdf.mockReset();
  H.failPage = null;
  H.noList = null;
  H.detailThrow = null;
  H.hold = null;
  H.detailCalls = 0;
  H.auth.role = 'sales_rep';
  H.orders = {};
  H.tables = {
    // 1,500 active customers: the customer filter used to list only the first 1,000.
    customers: Array.from({ length: TOTAL }, (_, i) => ({ id: `c${i}`, farm_name: `Farm ${String(i).padStart(4, '0')}` })),
    profile_public_view: [],
    products: [{ id: 'p1', category: 'Herbicide' }],
  };
  H.functions = { get_sales_detail_report: Array.from({ length: TOTAL }, (_, i) => line(i)) };
  H.replies = {};
  H.replyArgs = [];
});
afterEach(() => { cleanup(); });

const card = (label: string) => screen.getByText(label).parentElement!;

describe('Sales Reports past the 1,000-row server cap', () => {
  it('totals all 1,500 order lines, not the first 1,000', async () => {
    render(<MemoryRouter><SalesReports /></MemoryRouter>);

    await waitFor(() => expect(screen.getByTestId('table-rows')).toHaveTextContent(String(TOTAL)));
    // 1,500 lines at $10.00: a read stopped at 1,000 would show $10,000.00 and 1,000 orders.
    expect(card('Total Revenue')).toHaveTextContent('$15,000');
    expect(card('Orders')).toHaveTextContent('1,500');
  });

  it('sorts the paged report on every column it returns, so pages cannot shift between calls', async () => {
    render(<MemoryRouter><SalesReports /></MemoryRouter>);
    await waitFor(() => expect(screen.getByTestId('table-rows')).toHaveTextContent(String(TOTAL)));

    const sortedOn = H.orders.get_sales_detail_report;
    expect(sortedOn.slice(0, 3)).toEqual(['order_date', 'customer_name', 'product_name']);
    expect([...sortedOn].sort()).toEqual(Object.keys(line(0)).sort());
  });

  it('cannot export while a report is still loading', async () => {
    let release = () => {};
    H.hold = new Promise<void>((r) => { release = r; });
    render(<MemoryRouter><SalesReports /></MemoryRouter>);

    await waitFor(() => expect(screen.getByRole('button', { name: 'CSV' })).toBeDisabled());
    expect(screen.getByRole('button', { name: 'PDF' })).toBeDisabled();
    release();
    await waitFor(() => expect(screen.getByRole('button', { name: 'CSV' })).toBeEnabled());
    expect(screen.getByTestId('table-rows')).toHaveTextContent(String(TOTAL));
  });

  it('shows an error and no totals, not the first 1,000 lines, when a later page fails', async () => {
    H.failPage = { source: 'get_sales_detail_report', from: 1 };
    render(<MemoryRouter><SalesReports /></MemoryRouter>);

    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded completely');
    expect(screen.queryByText('Total Revenue')).not.toBeInTheDocument();
    expect(screen.queryByTestId('table-rows')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'CSV' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'PDF' })).toBeDisabled();
  });
});

// #2969: one order with two products is one order on the grouped tabs too.
describe('Sales Reports grouped Orders card', () => {
  const group = (key: string, id: string) => ({
    group_key: key, group_id: id, total_quantity: 1, total_revenue: 10,
    total_cost: null, total_profit: null, margin_pct: null, order_count: 1, line_count: 1,
  });

  it('shows the distinct order total, not the sum of the groups', async () => {
    H.replies.get_sales_report_with_total = { order_total: 1, groups: [group('Roundup', 'p1'), group('Atrazine', 'p2')] };
    render(<MemoryRouter initialEntries={['/?tab=by_product']}><SalesReports /></MemoryRouter>);

    await waitFor(() => expect(screen.getByTestId('table-rows')).toHaveTextContent('2'));
    expect(card('Orders')).toHaveTextContent(/^Orders1$/);
    expect(card('Total Revenue')).toHaveTextContent('$20');
  });

  it.each([
    ['by_product', 'product', 'Roundup', 'p1'], ['by_customer', 'customer', 'Big Farm', 'c1'],
    ['by_month', 'month', '2026-10', null], ['by_sales_rep', 'sales_rep', 'Rep', 'r1'],
  ])('asks for the %s tab grouped by %s', async (tab, by, key, id) => {
    H.replies.get_sales_report_with_total = { order_total: 1, groups: [{ ...group(key, 'x'), group_id: id }] };
    render(<MemoryRouter initialEntries={[`/?tab=${tab}`]}><SalesReports /></MemoryRouter>);

    await waitFor(() => expect(screen.getByTestId('table-rows')).toHaveTextContent('1'));
    expect(H.replyArgs.at(-1)).toMatchObject({ p_group_by: by });
  });

  it.each([
    ['a malformed reply', { order_total: 3, groups: [group('Roundup', 'p1')] }],
    ['a thrown failure', new Error('socket closed')],
  ])('shows an error and no totals for %s', async (_label, reply) => {
    H.replies.get_sales_report_with_total = reply;
    render(<MemoryRouter initialEntries={['/?tab=by_product']}><SalesReports /></MemoryRouter>);

    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded completely');
    expect(screen.queryByText('Orders')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'CSV' })).toBeDisabled();
  });
});

describe('Sales Reports screen fixes', () => {
  const group = (revenue: number) => ({
    group_key: 'Roundup', group_id: 'p1', total_quantity: 1, total_revenue: revenue,
    total_cost: null, total_profit: null, margin_pct: null, order_count: 1, line_count: 1,
  });
  const reply = (revenue: number) => ({ data: { order_total: 1, groups: [group(revenue)] }, error: null });
  const seasonValues = () => Array.from((screen.getByLabelText('Season') as HTMLSelectElement).options)
    .map((o) => o.value).filter(Boolean);
  const originalTz = process.env.TZ;
  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it('#3484/#3517: hides the old totals while a new filter loads, and a late older reply never replaces a newer one', async () => {
    const pending: Array<(v: unknown) => void> = [];
    let calls = 0;
    H.replies.get_sales_report_with_total = () => {
      calls += 1;
      if (calls === 1) return Promise.resolve(reply(10));
      if (calls === 2) return new Promise((resolve) => { pending.push(resolve); });
      return Promise.resolve(reply(30));
    };
    render(<MemoryRouter initialEntries={['/?tab=by_product']}><SalesReports /></MemoryRouter>);
    await waitFor(() => expect(card('Total Revenue')).toHaveTextContent('$10'));

    const [first, second] = seasonValues();
    fireEvent.change(screen.getByLabelText('Season'), { target: { value: first } });
    await waitFor(() => expect(calls).toBe(2));
    // The $10 belongs to the old filter: it is not shown while the new report loads.
    expect(card('Total Revenue')).toHaveTextContent(/^Total Revenue—$/);
    expect(card('Orders')).toHaveTextContent(/^Orders—$/);
    expect(screen.getByRole('button', { name: 'CSV' })).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Season'), { target: { value: second } });
    await waitFor(() => expect(card('Total Revenue')).toHaveTextContent('$30'));
    // The older request answers last; its figures must not replace the newer report.
    pending[0](reply(99));
    await new Promise((r) => setTimeout(r, 0));
    expect(card('Total Revenue')).toHaveTextContent('$30');
  });

  it('#3826: refuses a Sales Detail total with a fraction of a cent', async () => {
    H.functions.get_sales_detail_report = [line(1), { ...line(2), total_price: 10.001 }];
    render(<MemoryRouter><SalesReports /></MemoryRouter>);

    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded completely');
    expect(H.toast).toHaveBeenCalledWith('error', 'Failed to load: a line amount is not in whole cents');
    expect(screen.queryByText('Total Revenue')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'CSV' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'PDF' })).toBeDisabled();
  });

  const costed = (i: number, over: Row = {}): Row => ({ ...line(i), cost: 6, profit: 4, margin_pct: 40, ...over });

  it.each([
    ['a fraction-of-a-cent cost', { cost: 6.001, profit: 3.999 }],
    ['profit that is not revenue minus cost', { profit: 5 }],
    ['a margin that does not match', { margin_pct: 99 }],
  ])('refuses an admin Sales Detail line with %s', async (_label, over) => {
    H.auth.role = 'admin';
    H.functions.get_sales_detail_report = [costed(1), costed(2, over)];
    render(<MemoryRouter><SalesReports /></MemoryRouter>);

    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded completely');
    expect(H.toast).toHaveBeenCalledWith('error', 'Failed to load: a line has cost figures that do not add up');
    expect(screen.queryByText('Total Revenue')).not.toBeInTheDocument();
  });

  it.each([
    ['every line has cost figures', [costed(1), costed(2)], true],
    ['the server masked a line (role changed)', [costed(1), line(2)], false],
  ])('admin Sales Detail when %s', async (_label, rows, showsProfit) => {
    H.auth.role = 'admin';
    H.functions.get_sales_detail_report = rows;
    render(<MemoryRouter><SalesReports /></MemoryRouter>);

    await waitFor(() => expect(screen.getByTestId('table-rows')).toHaveTextContent('2'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(card('Total Revenue')).toHaveTextContent('$20.00');
    expect(screen.queryByText('Total Profit') !== null).toBe(showsProfit);
  });

  it('stops reading Sales Detail pages after leaving the screen', async () => {
    let release = () => {};
    H.hold = new Promise<void>((r) => { release = r; });
    const view = render(<MemoryRouter><SalesReports /></MemoryRouter>);
    await waitFor(() => expect(H.detailCalls).toBe(1));
    view.unmount();
    release();
    await H.hold;
    await new Promise((r) => setTimeout(r, 0));
    // 1,500 lines take two pages; a read that kept going would ask for the second.
    expect(H.detailCalls).toBe(1);
  });

  it('#3486: adds ten $0.05 lines and displays the exact cents', async () => {
    H.functions.get_sales_detail_report = Array.from({ length: 10 }, (_, i) => ({ ...line(i), unit_price: 0.05, total_price: 0.05 }));
    render(<MemoryRouter><SalesReports /></MemoryRouter>);
    await waitFor(() => expect(screen.getByTestId('table-rows')).toHaveTextContent('10'));
    expect(card('Total Revenue')).toHaveTextContent(/^Total Revenue\$0\.50$/);
  });

  it('#3487: a detail reply with no list, no error and no count shows the load error, not an empty report', async () => {
    H.noList = 'get_sales_detail_report';
    render(<MemoryRouter><SalesReports /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded completely');
    expect(screen.queryByText('Total Revenue')).not.toBeInTheDocument();
  });

  it('#3518: a detail read that throws shows the load error and stops loading', async () => {
    H.detailThrow = new Error('network down');
    render(<MemoryRouter><SalesReports /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded completely');
    expect(H.toast).toHaveBeenCalledWith('error', 'Failed to load: network down');
  });

  it('#3521: exporting an empty report says there is nothing to export, not success', async () => {
    H.functions.get_sales_detail_report = [];
    render(<MemoryRouter><SalesReports /></MemoryRouter>);
    await waitFor(() => expect(screen.getByRole('button', { name: 'CSV' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'CSV' }));
    expect(exportToCSV).not.toHaveBeenCalled();
    expect(H.toast).toHaveBeenCalledWith('info', 'Nothing to export: this report has no rows.');
    expect(H.toast).not.toHaveBeenCalledWith('success', 'CSV exported');
  });

  it.each(['detail', 'by_product'])('#3680: passes an end date alone to the %s PDF', async (tab) => {
    H.replies.get_sales_report_with_total = () => Promise.resolve(reply(10));
    render(<MemoryRouter initialEntries={['/?tab=' + tab]}><SalesReports /></MemoryRouter>);
    fireEvent.change(screen.getByLabelText('End Date'), { target: { value: '2026-10-31' } });
    const pdf = screen.getByRole('button', { name: 'PDF' });
    await waitFor(() => expect(pdf).toBeEnabled());
    fireEvent.click(pdf);
    expect(H.pdf.mock.calls[0][0].dateRange).toEqual({ start: '', end: '2026-10-31' });
  });

  it('#3681: reports a PDF load failure without claiming a download', async () => {
    H.pdf.mockRejectedValueOnce(new Error('chunk unavailable'));
    render(<MemoryRouter><SalesReports /></MemoryRouter>);
    const pdf = screen.getByRole('button', { name: 'PDF' });
    await waitFor(() => expect(pdf).toBeEnabled());
    fireEvent.click(pdf);
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('error', expect.stringMatching(/PDF/)));
    expect(H.toast).not.toHaveBeenCalledWith('success', 'PDF downloaded');
    expect(H.sentry).toHaveBeenCalledWith(expect.objectContaining({ message: 'chunk unavailable' }));
  });

  it('#3818: a double-click makes one PDF, and PDF works again after a download and after a failure', async () => {
    const pending: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
    H.pdf.mockImplementation(() => new Promise<void>((resolve, reject) => { pending.push({ resolve, reject }); }));
    render(<MemoryRouter><SalesReports /></MemoryRouter>);
    const pdf = screen.getByRole('button', { name: 'PDF' });
    await waitFor(() => expect(pdf).toBeEnabled());

    // Both clicks land before React re-renders the button disabled, so only the in-flight guard can stop the second.
    act(() => { pdf.click(); pdf.click(); });
    expect(H.pdf).toHaveBeenCalledTimes(1);
    expect(pdf).toBeDisabled();

    pending[0].resolve();
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('success', 'PDF downloaded'));
    await waitFor(() => expect(pdf).toBeEnabled());
    fireEvent.click(pdf);
    expect(H.pdf).toHaveBeenCalledTimes(2);

    pending[1].reject(new Error('chunk unavailable'));
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('error', expect.stringMatching(/PDF/)));
    await waitFor(() => expect(pdf).toBeEnabled());
    fireEvent.click(pdf);
    expect(H.pdf).toHaveBeenCalledTimes(3);
    pending[2].resolve();
    await waitFor(() => expect(H.toast).toHaveBeenCalledTimes(3));
  });

  it('#3682: ignores a grouped failure after leaving Sales Reports', async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    H.replies.get_sales_report_with_total = () => pending;
    const view = render(<MemoryRouter initialEntries={['/?tab=by_product']}><SalesReports /></MemoryRouter>);
    expect(H.replyArgs).toHaveLength(1);
    view.unmount();
    finish({ data: null, error: { message: 'late failure' } });
    await pending;
    expect(H.toast).not.toHaveBeenCalled();
  });

  it('#3520: an end date alone shows the Clear button', async () => {
    render(<MemoryRouter><SalesReports /></MemoryRouter>);
    fireEvent.change(screen.getByLabelText('End Date'), { target: { value: '2026-10-31' } });
    fireEvent.click(await screen.findByRole('button', { name: /Clear \(1\)/ }));
    expect(screen.getByLabelText('End Date')).toHaveValue('');
  });

  it('#3519: the PDF prints an order dated 2026-10-01 as October 1 in a Central Time browser', async () => {
    process.env.TZ = 'America/Chicago';
    H.functions.get_sales_detail_report = [line(1)];
    render(<MemoryRouter><SalesReports /></MemoryRouter>);
    await waitFor(() => expect(screen.getByRole('button', { name: 'PDF' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'PDF' }));
    await waitFor(() => expect(H.pdf).toHaveBeenCalled());
    const dateColumn = H.pdf.mock.calls[0][0].columns[0];
    expect(dateColumn.format('2026-10-01')).toBe(new Date(2026, 9, 1).toLocaleDateString());
  });

  it('#3522: Customer View on a rep-tab link shows Sales Detail, never the rep groups', async () => {
    H.replies.get_sales_report_with_total = { order_total: 1, groups: [{ ...group(10), group_key: 'Rep Name', group_id: 'r1' }] };
    render(<MemoryRouter initialEntries={['/?tab=by_sales_rep']}><SalesReports /></MemoryRouter>);
    await waitFor(() => expect(screen.getByTestId('table-rows')).toHaveTextContent('1'));

    fireEvent.click(screen.getByRole('button', { name: /Customer View/ }));
    await waitFor(() => expect(screen.getByTestId('table-rows')).toHaveTextContent(String(TOTAL)));
    expect(screen.queryByRole('button', { name: 'By Sales Rep' })).not.toBeInTheDocument();
    expect(H.replyArgs).toHaveLength(1);
  });
});
