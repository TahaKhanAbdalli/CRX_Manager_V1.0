import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

type RpcResponse = { data: unknown; error: { message: string } | null };
type RpcHandler = (name: string, args: Record<string, unknown>) => Promise<RpcResponse>;

const H = vi.hoisted(() => ({
  rpc: [] as Array<{ name: string; args: Record<string, unknown> }>,
  rpcOrders: [] as Array<{ name: string; column: string }>,
  toast: vi.fn(),
  auth: {
    role: 'admin' as 'admin' | 'sales_rep',
    profile: { id: 'admin-1', role: 'admin' as 'admin' | 'sales_rep' },
    deniedPages: [] as string[],
  },
  rpcHandler: null as RpcHandler | null,
  selects: [] as Array<{ table: string; columns: string }>,
  filters: [] as Array<{ table: string; column: string; value: unknown }>,
  tableHandler: null as ((table: string, columns: string) => Promise<unknown> | null) | null,
}));

type QueryBuilder = {
  select: (columns?: string) => QueryBuilder;
  eq: (...args: unknown[]) => QueryBuilder;
  order: (...args: unknown[]) => QueryBuilder;
  limit: (...args: unknown[]) => QueryBuilder;
  is: (...args: unknown[]) => QueryBuilder;
  in: (...args: unknown[]) => QueryBuilder;
  gte: (...args: unknown[]) => QueryBuilder;
  lte: (...args: unknown[]) => QueryBuilder;
  not: (...args: unknown[]) => QueryBuilder;
  range: (...args: unknown[]) => QueryBuilder;
  then: (resolve: (value: unknown) => unknown) => unknown;
};

vi.mock('../lib/db', () => ({
  supabase: {
    from: (table: string) => {
      let selected = '*';
      const builder: QueryBuilder = {
        select: (columns = '*') => { selected = columns; H.selects.push({ table, columns }); return builder; },
        eq: (column: unknown, value: unknown) => { H.filters.push({ table, column: String(column), value }); return builder; },
        order: () => builder,
        limit: () => builder,
        is: () => builder,
        in: () => builder,
        gte: () => builder,
        lte: () => builder,
        not: () => builder,
        range: () => builder,
        then: (resolve) => {
          const custom = H.tableHandler?.(table, selected);
          return custom ? custom.then(resolve) : resolve({ data: [], error: null });
        },
      };
      return builder;
    },
    rpc: (name: string, args: Record<string, unknown>) => {
      H.rpc.push({ name, args });
      // A list function can also be paged with `.range()`, like PostgREST: that slice (never
      // more than 1,000 rows) with the exact count of every row.
      const pageable = (response: Promise<RpcResponse>) => {
        const paged = Object.assign(response, {
          order: (column: string) => { H.rpcOrders.push({ name, column }); return paged; },
          range: (from: number, to: number) => response.then((r) => (Array.isArray(r.data)
            ? { ...r, data: r.data.slice(from, to + 1).slice(0, 1000), count: r.data.length }
            : r)),
        });
        return paged;
      };
      if (H.rpcHandler) return pageable(H.rpcHandler(name, args));
      return pageable(Promise.resolve({
        data: {
          as_of_date: String(args.p_as_of_date),
          balance_rows: [{
            recipient_id: 'recipient-1',
            recipient_name: 'Alex Farmer',
            total_earned: 1500,
            total_paid: 1234.56,
            outstanding_balance: 265.44,
            pending_count: 1,
            paid_count: 1,
          }],
          payment_detail_rows: [{
            commission_id: 'commission-1',
            commission_order_date: '2026-08-14',
            customer_name: 'Prairie View Farms',
            payment_date: '2026-08-20',
            payment_id: 'payment-1',
            payment_number: 'CP-2026-0042',
            recipient_id: 'recipient-1',
            recipient_name: 'Alex Farmer',
            settled_amount: 1234.56,
            source_number: 'INV-1042',
            source_type: 'Invoice',
          }],
        },
        error: null,
      }));
    },
  },
  assertRpcResult: <T,>(data: T) => {
    if (data == null) throw new Error('RPC returned no data');
    return data;
  },
  sanitizeError: (error: unknown) => String(error),
}));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => H.auth,
}));

vi.mock('../components/ui/Toast', () => ({
  useToast: () => ({ toast: H.toast }),
}));

vi.mock('../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));
vi.mock('../lib/activityLogger', () => ({ logActivity: vi.fn() }));
vi.mock('../lib/csvExport', () => ({
  exportToCSV: vi.fn(),
  fmtCSV: vi.fn(),
  fmtDateCSV: vi.fn(),
}));
vi.mock('../lib/yearEndSummaryPdf', () => ({ downloadYearEndSummaryPdf: vi.fn(), downloadBatchYearEndSummaries: vi.fn() }));
vi.mock('../components/reports/LogbookReport', () => ({ default: () => <div>Logbook</div> }));
vi.mock('../components/reports/YearEndSummaryDialog', () => ({ default: () => null }));

import Reports from './Reports';
import * as dateUtils from '../lib/dateUtils';
import { todayInBusinessTz } from '../lib/dateUtils';
import { exportToCSV } from '../lib/csvExport';
import { COMMISSION_COLUMNS } from '../lib/costFields';

const renderReports = () => render(<MemoryRouter><Reports /></MemoryRouter>);

beforeEach(() => {
  cleanup();
  H.rpc = [];
  H.rpcOrders = [];
  H.selects = [];
  H.filters = [];
  H.toast.mockReset();
  H.rpcHandler = null;
  H.tableHandler = null;
  H.auth.role = 'admin';
  H.auth.profile = { id: 'admin-1', role: 'admin' };
  vi.mocked(exportToCSV).mockClear();
});

afterEach(() => {
  cleanup();
});

describe('Reports commission history', () => {
  it('does not expose or fetch the admin-only commission ledger for a sales rep', async () => {
    H.auth.role = 'sales_rep';
    H.auth.profile = { id: 'sales-rep-1', role: 'sales_rep' };
    // A rep lands on Customer Balance, which reads a list.
    H.rpcHandler = () => Promise.resolve({ data: [], error: null });
    renderReports();

    fireEvent.click(screen.getByRole('button', { name: 'Financial' }));

    expect(screen.queryByRole('button', { name: 'Commission Balance' })).not.toBeInTheDocument();
    await waitFor(() => {
      expect(H.rpc.some(({ name }) => name === 'get_commission_history_report')).toBe(false);
    });
  });

  it('shows a sales rep no cost or margin report and never calls one (cost is admin-only)', async () => {
    H.auth.role = 'sales_rep';
    H.auth.profile = { id: 'sales-rep-1', role: 'sales_rep' };
    H.rpcHandler = () => Promise.resolve({ data: [], error: null });
    renderReports();

    // Profitability: only the rep's own Commissions, without the Order Profit column.
    expect(screen.queryByRole('button', { name: 'By Customer' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'By Product' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Booked Sales Summary' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Commissions' })).toBeInTheDocument();
    expect(screen.queryByText('Order Profit')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Financial' }));
    expect(screen.queryByRole('button', { name: 'P&L' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Gross Sales' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Customer Balance' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Operational' }));
    expect(screen.queryByRole('button', { name: 'Inventory Cost' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Chemical History' })).toBeInTheDocument();

    await waitFor(() => {
      const called = H.rpc.map(({ name }) => name);
      expect(called).not.toContain('get_bottom_line_pnl');
      expect(called).not.toContain('get_gross_sales_report');
      expect(called).not.toContain('get_inventory_cost_report');
    });
  });

  it('never asks for product cost or order profit on a sales rep\'s Price List or Commissions', async () => {
    H.auth.role = 'sales_rep';
    H.auth.profile = { id: 'sales-rep-1', role: 'sales_rep' };
    H.rpcHandler = () => Promise.resolve({ data: [], error: null });
    renderReports();

    fireEvent.click(screen.getByRole('button', { name: 'Operational' }));
    fireEvent.click(screen.getByRole('button', { name: 'Price List' }));

    await waitFor(() => {
      expect(H.selects.some(({ table }) => table === 'products')).toBe(true);
      expect(H.selects.some(({ table }) => table === 'commissions')).toBe(true);
    });
    for (const { table, columns } of H.selects) {
      if (table === 'products') expect(columns).not.toMatch(/current_cost|\*/);
      if (table === 'commissions') expect(columns).not.toMatch(/order_profit|\*/);
    }
    // A rep's commissions are filtered to the rep's own rows.
    expect(H.filters).toContainEqual({ table: 'commissions', column: 'recipient_user_id', value: 'sales-rep-1' });
  });

  it('never shows a rep commission rows from an admin load that finishes after the role change', async () => {
    H.rpcHandler = () => Promise.resolve({ data: [], error: null });
    let finishAdminLoad: (value: unknown) => void = () => {};
    const row = (id: string, recipient: string) => ({
      id, recipient, order_id: null, job_id: null, commission_amount: 10, split_percentage: 100,
      order_date: '2026-10-01', status: 'pending', paid_date: null, order_profit: 500,
    });
    H.tableHandler = (table, columns) => {
      if (table !== 'commissions') return null;
      if (columns === COMMISSION_COLUMNS) return new Promise((resolve) => { finishAdminLoad = resolve; });
      return Promise.resolve({ data: [row('c-own', 'Own Rep Row')], error: null });
    };
    const view = renderReports();
    fireEvent.click(screen.getByRole('button', { name: 'Commissions' }));
    await waitFor(() => expect(H.selects.some(({ table, columns }) => table === 'commissions' && columns === COMMISSION_COLUMNS)).toBe(true));

    // The session drops to sales rep while the admin's full commission load is still in flight.
    H.auth.role = 'sales_rep';
    H.auth.profile = { id: 'sales-rep-1', role: 'sales_rep' };
    view.rerender(<MemoryRouter><Reports /></MemoryRouter>);
    expect(await screen.findByText('Own Rep Row')).toBeInTheDocument();

    finishAdminLoad({ data: [row('c-other', 'Other Recipient Row')], error: null });
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText('Other Recipient Row')).not.toBeInTheDocument();
    expect(screen.getByText('Own Rep Row')).toBeInTheDocument();
  });

  it('still asks for cost on an admin\'s Price List, through get_admin_cost_fields and never from the table', async () => {
    H.rpcHandler = (name) => Promise.resolve({ data: name === 'get_admin_cost_fields' ? { 'p-1': { current_cost: 12.5 } } : [], error: null });
    H.tableHandler = (table) => (table === 'products'
      ? Promise.resolve({ data: [{ id: 'p-1', product_name: 'Atrazine 4L' }], error: null })
      : null);
    renderReports();

    fireEvent.click(screen.getByRole('button', { name: 'Operational' }));
    fireEvent.click(screen.getByRole('button', { name: 'Price List' }));

    await waitFor(() => {
      expect(H.rpc.some(({ name, args }) => name === 'get_admin_cost_fields' && args.p_table === 'products')).toBe(true);
    });
    expect(H.selects.some(({ table, columns }) => table === 'products' && columns.includes('current_cost'))).toBe(false);
  });

  it('still shows an admin the P&L, Gross Sales and Inventory Cost reports', () => {
    H.rpcHandler = () => Promise.resolve({ data: [], error: null });
    renderReports();

    expect(screen.getByRole('button', { name: 'By Customer' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Booked Sales Summary' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Financial' }));
    expect(screen.getByRole('button', { name: 'P&L' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Gross Sales' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Operational' }));
    expect(screen.getByRole('button', { name: 'Inventory Cost' })).toBeInTheDocument();
  });

  it('Inventory Cost names each barn, counts products once and shows no date range', async () => {
    const row = (product_id: string, product_name: string, location: string | null, qty: number, below: boolean) => ({
      product_id, product_name, sku: null, category: null, vendor: null, location,
      quantity_available: qty, quantity_prebooked: 0, net_available: qty, unit_cost: null,
      total_cost_value: null, reorder_point: 0, below_reorder: below,
    });
    H.rpcHandler = (name) => Promise.resolve({
      data: name === 'get_inventory_cost_report'
        ? [row('p-1', 'Test Stocked', 'North Barn', 12.5, true), row('p-1', 'Test Stocked', 'South Barn', 0.25, true),
          row('p-2', 'Test Herbicide', null, 0, false)]
        : [],
      error: null,
    });
    const { container } = renderReports();
    fireEvent.click(screen.getByRole('button', { name: 'Operational' }));
    fireEvent.click(screen.getByRole('button', { name: 'Inventory Cost' }));

    expect(await screen.findByText('North Barn')).toBeInTheDocument();
    expect(screen.getByText('South Barn')).toBeInTheDocument();
    expect(screen.getByText('No stock record')).toBeInTheDocument();
    expect(screen.getByText('Products:').parentElement?.textContent).toMatch(/Products:\s*2\s*\(2 stock rows\)/);
    expect(screen.getByText('Below Reorder:').parentElement?.textContent).toMatch(/Below Reorder:\s*1\s*\(2 stock rows\)/);
    expect(screen.getByText(/Stock as of when this report loaded/)).toBeInTheDocument();
    expect(container.querySelectorAll('input[type="date"]')).toHaveLength(0);
    expect(H.rpcOrders.filter((o) => o.name === 'get_inventory_cost_report').map((o) => o.column))
      .toEqual(expect.arrayContaining(['product_name', 'product_id', 'location']));

    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    const [csvRows, csvCols] = vi.mocked(exportToCSV).mock.calls[0] as unknown as [Array<Record<string, unknown>>, Array<{ key: string; header: string }>];
    expect(csvCols).toEqual(expect.arrayContaining([{ key: 'location', header: 'Location' }]));
    expect(csvRows.map((r) => r.location)).toEqual(['North Barn', 'South Barn', null]);

    fireEvent.click(screen.getByRole('button', { name: 'Chemical History' }));
    // Chemical History opens on Sales (M15), whose dates are the kit DatePicker, not native date inputs.
    expect(screen.getByRole('group', { name: 'Start Date' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'End Date' })).toBeInTheDocument();
  });

  it('Inventory Cost hides the value strip and blocks CSV while a reload runs', async () => {
    const row = { product_id: 'p-1', product_name: 'Test Stocked', sku: null, category: null, vendor: null, location: 'North Barn',
      quantity_available: 100, quantity_prebooked: 0, net_available: 100, unit_cost: null, total_cost_value: null,
      reorder_point: 0, below_reorder: false };
    let release: (v: { data: unknown; error: null }) => void = () => {};
    let calls = 0;
    H.rpcHandler = (name) => {
      if (name !== 'get_inventory_cost_report') return Promise.resolve({ data: [], error: null });
      calls += 1;
      return calls === 1 ? Promise.resolve({ data: [row], error: null }) : new Promise((res) => { release = res; });
    };
    renderReports();
    fireEvent.click(screen.getByRole('button', { name: 'Operational' }));
    fireEvent.click(screen.getByRole('button', { name: 'Inventory Cost' }));
    expect(await screen.findByText('Products:')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Chemical History' }));
    fireEvent.click(screen.getByRole('button', { name: 'Inventory Cost' }));
    await waitFor(() => expect(calls).toBe(2));
    expect(screen.queryByText('Products:')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled();

    release({ data: [{ ...row, quantity_available: 60, net_available: 60 }], error: null });
    expect(await screen.findByText('Products:')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeEnabled();
  });

  it('calls one snapshot RPC and renders both balance and payment-detail fields', async () => {
    renderReports();

    fireEvent.click(screen.getByRole('button', { name: 'Financial' }));
    fireEvent.click(screen.getByRole('button', { name: 'Commission Balance' }));

    await waitFor(() => {
      expect(H.rpc.filter(({ name }) => name === 'get_commission_history_report')).toHaveLength(1);
      expect(H.rpc.some(({ name }) => name === 'get_commission_balance_report')).toBe(false);
      expect(H.rpc.some(({ name }) => name === 'get_commission_payment_detail_report')).toBe(false);
      expect(screen.getByText('CP-2026-0042')).toBeInTheDocument();
    });

    expect(screen.getByText(/8\/20\/2026/)).toBeInTheDocument();
    expect(screen.getAllByText('Alex Farmer').length).toBeGreaterThan(0);
    expect(screen.getByText('Invoice: INV-1042')).toBeInTheDocument();
    expect(screen.getByText('Prairie View Farms')).toBeInTheDocument();
    expect(screen.getByText(/8\/14\/2026/)).toBeInTheDocument();
    expect(screen.getAllByText('$1,234.56').length).toBeGreaterThan(0);
  });

  it('clamps a future This Season end to Chicago today for the snapshot RPC', async () => {
    const businessToday = todayInBusinessTz();
    renderReports();
    fireEvent.click(screen.getByRole('button', { name: 'Financial' }));
    fireEvent.click(screen.getByRole('button', { name: 'Commission Balance' }));

    await waitFor(() => expect(H.rpc.some(({ name }) => name === 'get_commission_history_report')).toBe(true));
    H.rpc = [];

    fireEvent.click(screen.getByRole('button', { name: 'This Season' }));

    await waitFor(() => {
      const snapshot = H.rpc.find(({ name }) => name === 'get_commission_history_report');
      expect(snapshot?.args.p_as_of_date).toBe(businessToday);
    });
  });

  it('derives every date preset from the Chicago business day, not the viewer clock', async () => {
    // 2026-10-01T02:00:00Z is 2026-09-30 21:00 in Chicago — the final evening of
    // season 2026. A viewer whose OWN clock has already rolled into October 1
    // (UTC, or anywhere east of Central) must still get September 30 and season
    // 2026. Otherwise "This Season" silently opens on the season that just
    // closed, and YTD/30d/90d drop the last selling day of the year.
    //
    // Pinned as an absolute instant, never a local-midnight Date: a local-time
    // pin changes meaning with the host timezone and would go green on a Central
    // box while red on a UTC CI runner.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-10-01T02:00:00Z'));
    try {
      renderReports();
      fireEvent.click(screen.getByRole('button', { name: 'Financial' }));
      fireEvent.click(screen.getByRole('button', { name: 'Commission Balance' }));

      const dates = () => document.querySelectorAll<HTMLInputElement>('input[type="date"]');

      fireEvent.click(screen.getByRole('button', { name: 'This Season' }));
      expect(dates()[0].value).toBe('2025-10-01');
      expect(dates()[1].value).toBe('2026-09-30');

      fireEvent.click(screen.getByRole('button', { name: 'Last Season' }));
      expect(dates()[0].value).toBe('2024-10-01');
      expect(dates()[1].value).toBe('2025-09-30');

      fireEvent.click(screen.getByRole('button', { name: 'YTD' }));
      expect(dates()[0].value).toBe('2025-10-01');
      expect(dates()[1].value).toBe('2026-09-30');

      fireEvent.click(screen.getByRole('button', { name: 'Last 30d' }));
      expect(dates()[0].value).toBe('2026-08-31');
      expect(dates()[1].value).toBe('2026-09-30');

      fireEvent.click(screen.getByRole('button', { name: 'Last 90d' }));
      expect(dates()[0].value).toBe('2026-07-02');
      expect(dates()[1].value).toBe('2026-09-30');
    } finally {
      vi.useRealTimers();
    }
  });

  it('samples the Chicago business day once when deriving rolling presets', async () => {
    renderReports();
    fireEvent.click(screen.getByRole('button', { name: 'Financial' }));
    fireEvent.click(screen.getByRole('button', { name: 'Commission Balance' }));
    // Let the initial commission request settle first. Its rerender would otherwise consume the
    // mockReturnValueOnce below, leaving the preset to derive from 2026-10-01.
    await screen.findByText('CP-2026-0042');

    const businessToday = vi.spyOn(dateUtils, 'todayInBusinessTz')
      .mockReturnValueOnce('2026-09-30')
      .mockReturnValue('2026-10-01');

    try {
      fireEvent.click(screen.getByRole('button', { name: 'Last 30d' }));
      const dates = document.querySelectorAll<HTMLInputElement>('input[type="date"]');
      expect(dates[0].value).toBe('2026-08-31');
      expect(dates[1].value).toBe('2026-09-30');
    } finally {
      businessToday.mockRestore();
    }
  });

  it('keeps the last successful report and labels a failed refresh as unconfirmed', async () => {
    renderReports();
    fireEvent.click(screen.getByRole('button', { name: 'Financial' }));
    fireEvent.click(screen.getByRole('button', { name: 'Commission Balance' }));
    await screen.findByText('CP-2026-0042');
    const successfulBanner = screen.getByText(/Balance and payout detail shown through/).textContent;

    H.rpcHandler = () => Promise.resolve({
      data: null,
      error: { message: 'network unavailable' },
    });

    const endDateInput = document.querySelectorAll<HTMLInputElement>('input[type="date"]')[1];
    expect(endDateInput).toBeDefined();
    fireEvent.change(endDateInput, { target: { value: '2026-08-20' } });

    await screen.findByRole('alert');
    expect(screen.getByRole('alert')).toHaveTextContent('empty tables are not a confirmed zero');
    expect(screen.getByText(/Balance and payout detail shown through/)).toHaveTextContent(successfulBanner || '');
    expect(screen.getByText('CP-2026-0042')).toBeInTheDocument();
    expect(screen.getAllByText('Alex Farmer').length).toBeGreaterThan(0);
    expect(screen.queryByText(/Balance and payout detail shown through 8\/20\/2026/)).not.toBeInTheDocument();
  });

  it('treats a silent-null RPC response as a visible failure instead of a zero report', async () => {
    H.rpcHandler = () => Promise.resolve({ data: null, error: null });

    renderReports();
    fireEvent.click(screen.getByRole('button', { name: 'Financial' }));
    fireEvent.click(screen.getByRole('button', { name: 'Commission Balance' }));

    await screen.findByRole('alert');
    expect(screen.getByRole('alert')).toHaveTextContent('empty tables are not a confirmed zero');
    expect(screen.queryByText(/Balance and payout detail shown through/)).not.toBeInTheDocument();
    expect(await screen.findByText('No commission data')).toBeInTheDocument();
    expect(H.toast).toHaveBeenCalledWith('error', expect.stringContaining('RPC returned no data'));
  });

  it('rejects a partial snapshot payload instead of publishing mismatched sections', async () => {
    H.rpcHandler = (_name, args) => Promise.resolve({
      data: {
        as_of_date: args.p_as_of_date,
        balance_rows: [],
      },
      error: null,
    });

    renderReports();
    fireEvent.click(screen.getByRole('button', { name: 'Financial' }));
    fireEvent.click(screen.getByRole('button', { name: 'Commission Balance' }));

    await screen.findByRole('alert');
    expect(screen.getByRole('alert')).toHaveTextContent('empty tables are not a confirmed zero');
    expect(screen.queryByText(/Balance and payout detail shown through/)).not.toBeInTheDocument();
    expect(H.toast).toHaveBeenCalledWith('error', expect.stringContaining('invalid payload'));
  });

  it('ignores an older response that finishes after a newer cutoff', async () => {
    renderReports();
    fireEvent.click(screen.getByRole('button', { name: 'Financial' }));
    fireEvent.click(screen.getByRole('button', { name: 'Commission Balance' }));
    await screen.findByText('CP-2026-0042');

    let resolveOlder!: (value: RpcResponse) => void;
    let resolveNewer!: (value: RpcResponse) => void;
    const older = new Promise<RpcResponse>((resolve) => { resolveOlder = resolve; });
    const newer = new Promise<RpcResponse>((resolve) => { resolveNewer = resolve; });

    H.rpc = [];
    H.rpcHandler = (name, args) => {
      const asOf = args.p_as_of_date;
      if (name === 'get_commission_history_report' && asOf === '2026-08-20') return older;
      if (name === 'get_commission_history_report' && asOf === '2026-08-21') return newer;
      return Promise.resolve({ data: null, error: { message: `Unexpected RPC ${name}` } });
    };

    const endDateInput = document.querySelectorAll<HTMLInputElement>('input[type="date"]')[1];
    expect(endDateInput).toBeDefined();
    fireEvent.change(endDateInput, { target: { value: '2026-08-20' } });
    await waitFor(() => expect(H.rpc.some(({ name, args }) => name === 'get_commission_history_report' && args.p_as_of_date === '2026-08-20')).toBe(true));

    fireEvent.change(endDateInput, { target: { value: '2026-08-21' } });
    await waitFor(() => expect(H.rpc.some(({ name, args }) => name === 'get_commission_history_report' && args.p_as_of_date === '2026-08-21')).toBe(true));

    await act(async () => {
      resolveNewer({
        data: {
          as_of_date: '2026-08-21',
          balance_rows: [{
            recipient_id: 'recipient-new',
            recipient_name: 'Newer Recipient',
            total_earned: 21.25,
            total_paid: 21.25,
            outstanding_balance: 0,
            pending_count: 0,
            paid_count: 1,
          }],
          payment_detail_rows: [{
            commission_id: 'commission-new',
            commission_order_date: '2026-08-18',
            customer_name: 'Newer Customer',
            payment_date: '2026-08-21',
            payment_id: 'payment-new',
            payment_number: 'CP-NEWER',
            recipient_id: 'recipient-new',
            recipient_name: 'Newer Recipient',
            settled_amount: 21.25,
            source_number: 'ORDER-NEW',
            source_type: 'Order',
          }],
        },
        error: null,
      });
    });
    await screen.findByText('CP-NEWER');

    await act(async () => {
      resolveOlder({
        data: {
          as_of_date: '2026-08-20',
          balance_rows: [{
            recipient_id: 'recipient-old',
            recipient_name: 'Older Recipient',
            total_earned: 20,
            total_paid: 0,
            outstanding_balance: 20,
            pending_count: 1,
            paid_count: 0,
          }],
          payment_detail_rows: [],
        },
        error: null,
      });
    });

    expect(screen.getAllByText('Newer Recipient').length).toBeGreaterThan(0);
    expect(screen.queryByText('Older Recipient')).not.toBeInTheDocument();
    expect(screen.getByText(/Balance and payout detail shown through 8\/21\/2026/)).toBeInTheDocument();
  });

  it('keeps exports disabled when an older same-cutoff refresh finishes before the latest one', async () => {
    renderReports();
    fireEvent.click(screen.getByRole('button', { name: 'Financial' }));
    fireEvent.click(screen.getByRole('button', { name: 'Commission Balance' }));
    await screen.findByText('CP-2026-0042');

    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Export Payment Detail' })).toBeEnabled();
    vi.mocked(exportToCSV).mockClear();

    const pending: Array<{
      asOf: string;
      resolve: (value: RpcResponse) => void;
    }> = [];
    H.rpcHandler = (name, args) => {
      if (name !== 'get_commission_history_report') {
        return Promise.resolve({ data: null, error: { message: `Unexpected RPC ${name}` } });
      }
      return new Promise<RpcResponse>((resolve) => {
        pending.push({ asOf: String(args.p_as_of_date), resolve });
      });
    };

    // Both future dates clamp to Chicago-today. The old rows therefore have the
    // same cutoff as both in-flight requests, which is the race that a shared
    // page-level loading flag cannot distinguish.
    const endDateInput = document.querySelectorAll<HTMLInputElement>('input[type="date"]')[1];
    fireEvent.change(endDateInput, { target: { value: '2099-12-30' } });
    await waitFor(() => expect(pending).toHaveLength(1));
    fireEvent.change(endDateInput, { target: { value: '2099-12-31' } });
    await waitFor(() => expect(pending).toHaveLength(2));

    const makeReport = (asOf: string, paymentNumber: string): RpcResponse => ({
      data: {
        as_of_date: asOf,
        balance_rows: [{
          recipient_id: 'recipient-race',
          recipient_name: 'Race Proof Recipient',
          total_earned: 25,
          total_paid: 25,
          outstanding_balance: 0,
          pending_count: 0,
          paid_count: 1,
        }],
        payment_detail_rows: [{
          commission_id: 'commission-race',
          commission_order_date: asOf,
          customer_name: 'Race Proof Farm',
          payment_date: asOf,
          payment_id: 'payment-race',
          payment_number: paymentNumber,
          recipient_id: 'recipient-race',
          recipient_name: 'Race Proof Recipient',
          settled_amount: 25,
          source_number: 'ORDER-RACE',
          source_type: 'Order',
        }],
      },
      error: null,
    });

    await act(async () => {
      pending[0].resolve(makeReport(pending[0].asOf, 'CP-STALE-RACE'));
    });

    // The older fetchFinancial invocation has now cleared the shared `loading`
    // flag. Both commission tables and export integrity must still follow the
    // latest commission request.
    expect(document.querySelectorAll('.animate-pulse')).toHaveLength(10);
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Export Payment Detail' })).toBeDisabled();
    expect(exportToCSV).not.toHaveBeenCalled();

    await act(async () => {
      pending[1].resolve(makeReport(pending[1].asOf, 'CP-LATEST-RACE'));
    });
    await screen.findByText('CP-LATEST-RACE');
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Export CSV' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Export Payment Detail' })).toBeEnabled();
    });
  });

  it('stamps both commission exports with the as-of date that was actually loaded', async () => {
    renderReports();
    fireEvent.click(screen.getByRole('button', { name: 'Financial' }));
    fireEvent.click(screen.getByRole('button', { name: 'Commission Balance' }));
    await screen.findByText('CP-2026-0042');

    const businessToday = todayInBusinessTz();
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    fireEvent.click(screen.getByRole('button', { name: 'Export Payment Detail' }));

    expect(exportToCSV).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      `commission_balance_as_of_${businessToday}`,
    );
    expect(exportToCSV).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      `commission_payment_detail_as_of_${businessToday}`,
    );

    const balanceExport = vi.mocked(exportToCSV).mock.calls.find((call) => (
      call[2] === `commission_balance_as_of_${businessToday}`
    ));
    const paymentExport = vi.mocked(exportToCSV).mock.calls.find((call) => (
      call[2] === `commission_payment_detail_as_of_${businessToday}`
    ));
    const earnedFormatter = balanceExport?.[1].find((column) => column.key === 'total_earned')?.format;
    const settledFormatter = paymentExport?.[1].find((column) => column.key === 'settled_amount')?.format;

    expect(earnedFormatter?.(1.01, {})).toBe('$1.01');
    expect(settledFormatter?.(2.05, {})).toBe('$2.05');
    expect(settledFormatter?.(-12.34, {})).toBe('-$12.34');
    expect(settledFormatter?.(1.005, {})).toBe('Invalid amount');
    expect(settledFormatter?.(JSON.parse('90071992547409.93'), {})).toBe('Invalid amount');
  });

  it('refuses to export the previous cutoff after a failed refresh', async () => {
    renderReports();
    fireEvent.click(screen.getByRole('button', { name: 'Financial' }));
    fireEvent.click(screen.getByRole('button', { name: 'Commission Balance' }));
    await screen.findByText('CP-2026-0042');

    // The first load succeeded, so exporting is legitimate at this point.
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Export Payment Detail' })).toBeEnabled();
    vi.mocked(exportToCSV).mockClear();

    H.rpcHandler = () => Promise.resolve({ data: null, error: { message: 'network unavailable' } });
    const endDateInput = document.querySelectorAll<HTMLInputElement>('input[type="date"]')[1];
    fireEvent.change(endDateInput, { target: { value: '2026-08-20' } });
    await screen.findByRole('alert');

    // The stale rows are still on screen behind the warning banner, but a CSV
    // would carry neither the banner nor the cutoff they belong to.
    expect(screen.getByText('CP-2026-0042')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Export Payment Detail' })).toBeDisabled();
    expect(exportToCSV).not.toHaveBeenCalled();
  });

  it('refuses to export a cutoff whose report has not loaded yet', async () => {
    renderReports();
    fireEvent.click(screen.getByRole('button', { name: 'Financial' }));
    fireEvent.click(screen.getByRole('button', { name: 'Commission Balance' }));
    await screen.findByText('CP-2026-0042');
    vi.mocked(exportToCSV).mockClear();

    // Hold the next refresh open so the component stays mid-load.
    let releaseRefresh: (() => void) | null = null;
    H.rpcHandler = () => new Promise<{ data: unknown; error: { message: string } | null }>((resolve) => {
      releaseRefresh = () => resolve({ data: null, error: { message: 'cancelled' } });
    });

    const endDateInput = document.querySelectorAll<HTMLInputElement>('input[type="date"]')[1];
    fireEvent.change(endDateInput, { target: { value: '2026-08-20' } });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled();
    });
    expect(screen.getByRole('button', { name: 'Export Payment Detail' })).toBeDisabled();
    expect(exportToCSV).not.toHaveBeenCalled();

    await act(async () => { releaseRefresh?.(); });
  });
});
