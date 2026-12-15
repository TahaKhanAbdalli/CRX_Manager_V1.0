import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ReportPdfOptions } from '../lib/reportPdf';
import PurchaseOrders from './PurchaseOrders';

const mocks = vi.hoisted(() => ({
  role: 'admin',
  from: vi.fn(),
  rpc: vi.fn(),
  in: vi.fn(),
  csv: vi.fn(),
  pdf: vi.fn<(options: ReportPdfOptions) => Promise<void>>(),
  toast: vi.fn(),
}));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ role: mocks.role, profile: { id: 'operator' } }),
}));
vi.mock('../components/ui/Toast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('../lib/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/db')>(),
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: { user: { id: 'operator' } } } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }),
    },
    from: mocks.from,
    rpc: mocks.rpc,
  },
}));
vi.mock('../lib/csvExport', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/csvExport')>(),
  exportToCSV: mocks.csv,
}));
vi.mock('../lib/reportPdf', () => ({ downloadReportPdf: mocks.pdf }));

const basePO = { po_number: 'PO-ALPHA', vendor: 'Farm Supply', status: 'submitted', expected_delivery_date: '2026-12-12' };
const alpha = {
  id: 'alpha-line', purchase_order_id: 'alpha-po', product_id: 'alpha-product',
  product_name: 'Alpha', product: null, quantity_ordered: 10, quantity_received: 0,
  unit_size: 'Gal', purchase_orders: basePO,
};
const beta = {
  ...alpha, id: 'beta-line', product_name: 'Beta', quantity_received: 4, unit_size: 'Ea',
  purchase_orders: { ...basePO, po_number: 'PO-BETA', vendor: 'Other Vendor', status: 'partially_received', expected_delivery_date: '2026-12-11' },
};
const undated = {
  ...alpha, id: 'undated-line', product_name: 'Undated', quantity_ordered: 1,
  purchase_orders: { ...basePO, po_number: 'PO-UNDATED', vendor: 'Other Vendor', expected_delivery_date: null },
};
const purchaseOrderItems = [
  { ...alpha, unit_size: 'case', product: { product_name: 'Alpha', inventory_unit: 'Gal', unit_size: 'case' } }, beta, undated,
  { ...alpha, id: 'no-product', product_id: null, product_name: 'Unlinked Alpha' },
  { ...alpha, id: 'draft-line', product_name: 'Draft Alpha', quantity_ordered: 8, purchase_orders: { ...basePO, status: 'draft' } },
  { ...alpha, id: 'filled-line', product_name: 'Filled Alpha', quantity_received: 10 },
  { ...alpha, id: 'overreceived-line', product_name: 'Overreceived Alpha', quantity_received: 11 },
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.role = 'admin';
  vi.stubEnv('TZ', 'America/Chicago');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-13T03:30:00Z'));
  mocks.pdf.mockResolvedValue(undefined);
  mocks.from.mockImplementation((table: string) => {
    let items: typeof purchaseOrderItems = [];
    const query = {
      select: (fields: string) => {
        if (table === 'purchase_order_items' && fields.includes('expected_delivery_date')) items = purchaseOrderItems;
        return query;
      },
      in: (column: string, statuses: string[]) => {
        mocks.in(column, statuses);
        items = items.filter((item) => statuses.includes(item.purchase_orders.status));
        return query;
      },
      eq: () => query,
      neq: () => query,
      order: () => query,
      range: () => {
        const data = table === 'purchase_orders' ? [{
          ...basePO, id: 'alpha-po', submitted_date: '2026-12-10', created_at: '2026-12-10T16:00:00Z',
        }] : items;
        return Promise.resolve({ data, error: null, count: data.length });
      },
    };
    return query;
  });
  mocks.rpc.mockResolvedValue({
    data: { 'alpha-line': { unit_cost: 12.5 }, 'beta-line': { unit_cost: 3 } },
    error: null,
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const card = (label: string) => within(screen.getByText(label).parentElement!.parentElement!);

async function openOutstanding() {
  render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Outstanding Items' }));
  await screen.findByText('Alpha');
}

describe('Outstanding purchase order items', () => {
  it('lists open balances, uses the Chicago due day, and exports only the searched rows', async () => {
    await openOutstanding();

    expect(mocks.in).toHaveBeenCalledWith('purchase_orders.status', ['submitted', 'partially_received']);
    expect(screen.queryByText(/Unlinked Alpha|Draft Alpha|Filled Alpha|Overreceived Alpha/)).not.toBeInTheDocument();
    expect(screen.getByText('10 case')).toBeInTheDocument();
    expect(screen.getByText(/PO unit.*case.*stock unit.*Gal.*without conversion/i)).toBeInTheDocument();
    expect(screen.getByText('6 Ea')).toBeInTheDocument();
    expect(screen.getByText('Undated')).toBeInTheDocument();
    expect(card('Total Qty').getByText('By line')).toBeInTheDocument();
    expect(card('Overdue').getByText('1')).toBeInTheDocument();
    expect(screen.getByText('12/12/2026')).not.toHaveClass('text-red-600');
    expect(screen.getByText('12/11/2026')).toHaveClass('text-red-600');

    fireEvent.change(screen.getByRole('textbox', { name: 'Search by product, vendor, or PO#...' }), { target: { value: ' ALPHA ' } });
    expect(screen.queryByText('Beta')).not.toBeInTheDocument();
    expect(screen.queryByText('Undated')).not.toBeInTheDocument();
    expect(card('Line Items').getByText('1')).toBeInTheDocument();
    expect(card('Total Qty').getByText('10 case')).toBeInTheDocument();
    expect(card('Outstanding Value').getByText('$125.00')).toBeInTheDocument();
    expect(card('Overdue').getByText('0')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    expect(mocks.csv).toHaveBeenCalledWith([expect.objectContaining({ id: 'alpha-line', unit_size: 'case' })], expect.any(Array), 'outstanding_po_items_filtered');
    const columns = mocks.csv.mock.calls[0][1] as { header: string; format?: () => string }[];
    expect(columns.find(column => column.header === 'Report Filters')?.format?.()).toBe('Search: ALPHA');

    fireEvent.click(screen.getByRole('button', { name: 'Download PDF' }));
    const report = mocks.pdf.mock.calls[0][0];
    expect(report.subtitle).toBe('Search: ALPHA');
    expect(report.data).toEqual([expect.objectContaining({ id: 'alpha-line', unit_size: 'case' })]);
    expect(report.columns).toContainEqual({ header: 'Unit', key: 'unit_size' });
    expect(report.columns).toContainEqual({ header: 'Unit Warning', key: 'unit_warning' });
    const remaining = report.columns.find((column) => column.key === 'quantity_remaining')?.format;
    expect(remaining?.(0.3 - 0.1)).toBe('0.2');
    expect(remaining?.(0.00001)).toBe('0.00001');
    expect(report.columns.find((column) => column.key === 'expected_delivery_date')?.format?.(basePO.expected_delivery_date)).toBe('12/12/2026');
    expect(report.columns.find((column) => column.key === 'expected_delivery_date')?.format?.(null)).toBe('-');
    await screen.findByRole('button', { name: 'Download PDF' });

    fireEvent.change(screen.getByRole('combobox', { name: 'Filter by vendor' }), { target: { value: 'Other Vendor' } });
    expect(card('Total Qty').getByText('0')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Download PDF' })).toBeDisabled();
  });

  it('preserves submitted and expected dates in the All POs PDF', async () => {
    render(<MemoryRouter><PurchaseOrders /></MemoryRouter>);
    expect(await screen.findByText('PO-ALPHA')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
    fireEvent.click(screen.getByRole('button', { name: 'Download PDF' }));

    const report = mocks.pdf.mock.calls[0][0];
    expect(report.data).toHaveLength(1);
    expect(report.columns.find((column) => column.key === 'submitted_date')?.format?.('2026-12-10')).toBe('12/10/2026');
    expect(report.columns.find((column) => column.key === 'submitted_date')?.format?.('2026-12-11T00:05:00Z')).toBe('12/10/2026');
    expect(report.columns.find((column) => column.key === 'expected_delivery_date')?.format?.('2026-12-12')).toBe('12/12/2026');
    await screen.findByRole('button', { name: 'Download PDF' });
  });

  it('keeps a tenth of a gallon exact before summing and valuing it', async () => {
    const prior = { ...purchaseOrderItems[0] };
    try {
      Object.assign(purchaseOrderItems[0], { unit_size: 'Gal', quantity_ordered: 1.2, quantity_received: 1.1 });
      mocks.rpc.mockResolvedValue({ data: { 'alpha-line': { unit_cost: 10.05 } }, error: null });
      await openOutstanding();
      fireEvent.change(screen.getByRole('textbox', { name: 'Search by product, vendor, or PO#...' }), { target: { value: 'Alpha' } });
      expect(card('Total Qty').getByText('0.1 Gal')).toBeInTheDocument();
      expect(card('Outstanding Value').getByText('$1.01')).toBeInTheDocument();
    } finally {
      Object.assign(purchaseOrderItems[0], prior);
    }
  });

  it('keeps cost out of the screen and exports for a sales rep', async () => {
    mocks.role = 'sales_rep';
    await openOutstanding();

    expect(screen.queryByText('Outstanding Value')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sort by Value' })).not.toBeInTheDocument();
    expect(mocks.rpc).not.toHaveBeenCalledWith('get_admin_cost_fields', expect.anything());

    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    expect(mocks.csv.mock.calls[0][2]).toBe('outstanding_po_items');
    const keys = mocks.csv.mock.calls[0][1].map((column: { key: string }) => column.key);
    expect(keys).not.toContain('filters');
    expect(keys).not.toContain('unit_cost');
    fireEvent.click(screen.getByRole('button', { name: 'Download PDF' }));
    expect(mocks.pdf.mock.calls[0][0].columns.map((column) => column.key)).not.toContain('outstanding_value');
    await screen.findByRole('button', { name: 'Download PDF' });
  });
});
