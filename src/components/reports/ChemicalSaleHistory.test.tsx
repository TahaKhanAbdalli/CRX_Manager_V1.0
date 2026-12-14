import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildInMemoryQuery, pagedRpcReply } from '../../test-utils/inMemoryQuery';
import ChemicalSaleHistory from './ChemicalSaleHistory';

const { rpc, exportToCSV, phone } = vi.hoisted(() => ({ rpc: vi.fn(), exportToCSV: vi.fn(), phone: { on: false } }));

vi.mock('../../lib/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/db')>(),
  supabase: { from: () => buildInMemoryQuery([{ id: 'v1', name: 'CHS', deleted_at: null }, { id: 'v2', name: 'Nutrien Ag', deleted_at: null }]), rpc },
}));
vi.mock('../../lib/productSetup', () => ({ listProductCategories: () => Promise.resolve([{ name: 'Herbicide', is_active: true, sort_order: 1 }]) }));
vi.mock('../../lib/csvExport', () => ({ exportToCSV }));
// The kit DatePicker's typed segments do not take keystrokes in jsdom; a plain field stands in so these cases can
// type any day. Its own wiring to the report is proved with the real picker in ChemicalSaleHistory.controls.test.tsx.
vi.mock('../ui/DatePicker', () => ({
  default: ({ 'aria-label': name, value, onChange }: { 'aria-label': string; value: string | null; onChange: (v: string | null) => void }) => (
    <input aria-label={name} value={value ?? ''} onChange={(e) => onChange(e.target.value || null)} />
  ),
}));
vi.mock('../../hooks/useIsPhone', () => ({ useIsPhone: () => phone.on, useIsBelowLg: () => phone.on, useIsBelowXl: () => phone.on }));

const ROWS = [
  { invoice_date: '2026-11-12', invoice_id: 'inv-a', invoice_number: 'INV-0101', invoice_item_id: 'l1', line_order: 0, customer_id: 'farmer', customer_name: 'Hollow Creek LLC',
    account_number: '10051', product_id: 'gly', product_name: 'Glyphosate 4 Plus', epa_registration: '34704-890', manufacturer: 'Loveland', vendor: 'Nutrien Ag', category: 'Herbicide',
    is_rup: false, crop: null, acres: null, quantity: 1.25, unit: 'gal', unit_price_cents: 1800, total_cents: 2250, unit_cost_cents: 1240, total_cost_cents: 1550, margin_pct: 31.1,
    split_group_id: 'g1', split_pct: 50 },
  { invoice_date: '2026-12-09', invoice_id: 'inv-b', invoice_number: 'INV-0121', invoice_item_id: 'l2', line_order: 0, customer_id: 'sutter', customer_name: 'Sutter Bros Farms',
    account_number: '10070', product_id: 'head', product_name: 'Headline AMP', epa_registration: '7969-289', manufacturer: 'BASF', vendor: 'CHS', category: 'Fungicide',
    is_rup: true, crop: null, acres: null, quantity: 2.5, unit: 'gal', unit_price_cents: 0, total_cents: 0, unit_cost_cents: 8800, total_cost_cents: 22000, margin_pct: null,
    split_group_id: null, split_pct: null },
];
const repRows = ROWS.map((r) => ({ ...r, unit_cost_cents: null, total_cost_cents: null, margin_pct: null }));

const props = { startDate: '2026-11-01', endDate: '2026-12-14', onDates: vi.fn(), onPreset: vi.fn(), activePreset: 'this_season', presetDates: () => ({ start: '2026-10-01', end: '2027-09-30' }) };
// Opens a kit Dropdown (the closed trigger, not the table's sort header) and clicks the option, as a person does; the list fills in once vendors and categories load.
async function pick(scope: HTMLElement, name: RegExp, option: string) {
  fireEvent.click(within(scope).getByRole('button', { name, expanded: false }));
  fireEvent.click(await screen.findByRole('option', { name: option }));
}
const show = (isAdmin: boolean, over: Partial<typeof props> = {}) => render(<MemoryRouter><ChemicalSaleHistory isAdmin={isAdmin} {...props} {...over} /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  phone.on = false;
  rpc.mockImplementation(() => pagedRpcReply({ data: ROWS, error: null }));
});
afterEach(() => { vi.restoreAllMocks(); });

it('reads the billed report for the dates and shows one row per payer with tags, cost and totals for an admin', async () => {
  show(true);
  expect(await screen.findByText('Hollow Creek LLC')).toBeInTheDocument();
  expect(rpc).toHaveBeenCalledWith('get_chemical_sale_history', expect.objectContaining({ p_start_date: '2026-11-01', p_end_date: '2026-12-14' }), { count: 'exact' });
  expect(screen.getByText('Split · 50%')).toBeInTheDocument();
  expect(screen.getByText('No charge')).toBeInTheDocument();
  // The screen table carries cost and margin for an admin (the print copy too: below, once printing).
  expect(screen.getAllByRole('columnheader', { name: /Cost/ })).toHaveLength(1);
  expect(screen.getAllByRole('columnheader', { name: /Margin/ })).toHaveLength(1);
  const totals = screen.getByLabelText('Totals');
  expect(totals).toHaveTextContent('2 rows');
  expect(totals).toHaveTextContent('3.75 gal');
  expect(totals).toHaveTextContent('Total $22.50');
  expect(totals).toHaveTextContent('Cost $235.50');
  expect(totals).toHaveTextContent('Margin includes $220.00 cost on 1 no-charge line (31.1% without it)');
  expect(screen.getByRole('link', { name: 'INV-0101' })).toHaveAttribute('href', '/invoices/inv-a');
  expect(screen.queryByText(/warehouse/i)).not.toBeInTheDocument();
  act(() => { window.dispatchEvent(new Event('beforeprint')); });
  // The print copy carries EPA reg and crop / acres like the screen table.
  expect(screen.getByRole('columnheader', { name: 'EPA Reg' })).toBeInTheDocument();
  expect(screen.getByRole('columnheader', { name: 'Crop / Acres' })).toBeInTheDocument();
  expect(screen.getByRole('columnheader', { name: 'Unit cost' })).toBeInTheDocument();
  expect(screen.getAllByRole('columnheader', { name: /^Cost$/ })).toHaveLength(2);
});

it('says the range is reversed when the start date is after the end date', async () => {
  show(true, { startDate: '2026-12-14', endDate: '2026-11-01', activePreset: null as unknown as string });
  expect(await screen.findByText('The start date is after the end date')).toBeInTheDocument();
  expect(rpc).not.toHaveBeenCalled();
});

it('draws no cost or margin for a rep, on screen, in print or in the CSV', async () => {
  rpc.mockImplementation(() => pagedRpcReply({ data: repRows, error: null }));
  show(false);
  await screen.findByText('Hollow Creek LLC');
  expect(screen.queryByRole('columnheader', { name: /Cost|Margin/ })).not.toBeInTheDocument();
  expect(screen.getByLabelText('Totals')).not.toHaveTextContent(/Cost|Margin/);
  act(() => { window.dispatchEvent(new Event('beforeprint')); });
  expect(screen.getByRole('columnheader', { name: 'EPA Reg' })).toBeInTheDocument();
  expect(screen.queryByRole('columnheader', { name: /Cost|Margin/ })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
  const headers = (exportToCSV.mock.lastCall?.[1] as { header: string }[]).map((c) => c.header);
  expect(headers.some((h) => /cost|margin/i.test(h))).toBe(false);
});

it('sends each filter to the report', async () => {
  show(true);
  await screen.findByText('Hollow Creek LLC');
  await pick(document.body, /Vendor/, 'Nutrien Ag');
  await waitFor(() => expect(rpc).toHaveBeenLastCalledWith('get_chemical_sale_history', expect.objectContaining({ p_vendor: 'Nutrien Ag' }), { count: 'exact' }));
  await pick(document.body, /Category/, 'Herbicide');
  await waitFor(() => expect(rpc).toHaveBeenLastCalledWith('get_chemical_sale_history', expect.objectContaining({ p_vendor: 'Nutrien Ag', p_category: 'Herbicide' }), { count: 'exact' }));
  fireEvent.change(screen.getByLabelText('Manufacturer contains'), { target: { value: 'love' } });
  await waitFor(() => expect(rpc).toHaveBeenLastCalledWith('get_chemical_sale_history', expect.objectContaining({ p_manufacturer: 'love' }), { count: 'exact' }));
  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
  await waitFor(() => expect(rpc).toHaveBeenLastCalledWith('get_chemical_sale_history', expect.objectContaining({ p_vendor: undefined, p_category: undefined, p_manufacturer: undefined }), { count: 'exact' }));
});

it('asks for dates instead of calling the report without them', async () => {
  show(true, { startDate: '', endDate: '', activePreset: 'all' });
  expect(await screen.findByText('Pick a start and end date')).toBeInTheDocument();
  expect(rpc).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled();
});

it('keeps Export and Print off while a typed manufacturer waits to reach the report', async () => {
  show(true);
  await screen.findByText('Hollow Creek LLC');
  expect(screen.getByRole('button', { name: 'Export CSV' })).toBeEnabled();
  fireEvent.change(screen.getByLabelText('Manufacturer contains'), { target: { value: 'Bay' } });
  expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Print' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Clear filters' })).toBeEnabled();
});

it('shows loading, not the last manufacturer\'s rows, while a typed manufacturer waits to reach the report', async () => {
  show(true);
  await screen.findByText('Hollow Creek LLC');
  fireEvent.change(screen.getByLabelText('Manufacturer contains'), { target: { value: 'Bay' } });
  expect(screen.queryByText('Hollow Creek LLC')).not.toBeInTheDocument();
});

it('starts no read and keeps the rows when the phone sheet is applied unchanged', async () => {
  phone.on = true;
  show(true);
  await screen.findByText('Hollow Creek LLC');
  const calls = rpc.mock.calls.length;
  fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
  await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: 'Filters' })).getByRole('button', { name: 'Apply filters' })); });
  expect(rpc.mock.calls.length).toBe(calls);
  expect(screen.getByText('Hollow Creek LLC')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'CSV' })).toBeEnabled();
});

it('drops the sheet\'s date error with the sheet when the screen grows past phone width', async () => {
  phone.on = true;
  const view = show(true);
  await screen.findByText('Hollow Creek LLC');
  fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
  const sheet = screen.getByRole('dialog', { name: 'Filters' });
  fireEvent.change(within(sheet).getByLabelText('Start Date'), { target: { value: '2026-12-31' } });
  fireEvent.change(within(sheet).getByLabelText('End Date'), { target: { value: '2026-12-01' } });
  fireEvent.click(within(sheet).getByRole('button', { name: 'Apply filters' }));
  phone.on = false;
  view.rerender(<MemoryRouter><ChemicalSaleHistory isAdmin {...props} /></MemoryRouter>);
  phone.on = true;
  view.rerender(<MemoryRouter><ChemicalSaleHistory isAdmin {...props} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
  expect(screen.getByRole('dialog', { name: 'Filters' })).not.toHaveTextContent('The start date is after the end date');
});

it('never shows the last range\'s rows or allows Export once the dates change', async () => {
  const view = show(true);
  await screen.findByText('Hollow Creek LLC');
  rpc.mockImplementation(() => new Promise(() => {}));
  view.rerender(<MemoryRouter><ChemicalSaleHistory isAdmin {...props} endDate="2026-12-31" /></MemoryRouter>);
  expect(screen.queryByText('Hollow Creek LLC')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled();
});

it('stops a superseded read instead of letting it page on in the background', async () => {
  const view = show(true);
  await screen.findByText('Hollow Creek LLC');
  const signals: AbortSignal[] = [];
  rpc.mockImplementation(() => {
    const chain = pagedRpcReply(new Promise(() => {})) as { abortSignal: (s: AbortSignal) => unknown };
    const own = chain.abortSignal;
    chain.abortSignal = (s: AbortSignal) => { signals.push(s); return own(s); };
    return chain;
  });
  view.rerender(<MemoryRouter><ChemicalSaleHistory isAdmin {...props} endDate="2026-12-31" /></MemoryRouter>);
  await waitFor(() => expect(signals).toHaveLength(1));
  expect(signals[0].aborted).toBe(false);
  view.rerender(<MemoryRouter><ChemicalSaleHistory isAdmin {...props} endDate="2026-12-30" /></MemoryRouter>);
  await waitFor(() => expect(signals).toHaveLength(2));
  expect(signals[0].aborted).toBe(true);
  expect(signals[1].aborted).toBe(false);
});

it('never shows an earlier read of the same range while a fresh read of it is pending', async () => {
  const view = show(true);
  await screen.findByText('Hollow Creek LLC');
  rpc.mockImplementation(() => new Promise(() => {}));
  view.rerender(<MemoryRouter><ChemicalSaleHistory isAdmin {...props} endDate="2026-12-31" /></MemoryRouter>);
  view.rerender(<MemoryRouter><ChemicalSaleHistory isAdmin {...props} /></MemoryRouter>);
  expect(screen.queryByText('Hollow Creek LLC')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled();
});

it('builds the print copy only when printing', async () => {
  show(true);
  await screen.findByText('Hollow Creek LLC');
  expect(screen.queryByRole('columnheader', { name: 'EPA Reg' })).not.toBeInTheDocument();
  act(() => { window.dispatchEvent(new Event('beforeprint')); });
  expect(screen.getByRole('columnheader', { name: 'EPA Reg' })).toBeInTheDocument();
  act(() => { window.dispatchEvent(new Event('afterprint')); });
  expect(screen.queryByRole('columnheader', { name: 'EPA Reg' })).not.toBeInTheDocument();
});

it('keeps the phone sheet open, with no report call, when its dates are reversed', async () => {
  phone.on = true;
  show(true);
  await screen.findByText('Hollow Creek LLC');
  const calls = rpc.mock.calls.length;
  fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
  const sheet = screen.getByRole('dialog', { name: 'Filters' });
  fireEvent.change(within(sheet).getByLabelText('Start Date'), { target: { value: '2026-12-31' } });
  fireEvent.change(within(sheet).getByLabelText('End Date'), { target: { value: '2026-12-01' } });
  fireEvent.click(within(sheet).getByRole('button', { name: 'Apply filters' }));
  expect(screen.getByRole('dialog', { name: 'Filters' })).toHaveTextContent('The start date is after the end date');
  expect(props.onDates).not.toHaveBeenCalled();
  expect(rpc.mock.calls.length).toBe(calls);
});

it('shows no failure or Retry for the last manufacturer while a newly typed one waits', async () => {
  rpc.mockImplementation(() => pagedRpcReply({ data: null, error: { message: 'boom' } }));
  show(true);
  expect(await screen.findByText(/Chemical history could not be loaded/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Manufacturer contains'), { target: { value: 'BASF' } });
  expect(screen.queryByText(/Chemical history could not be loaded/)).not.toBeInTheDocument();
});

it('drops the phone sheet\'s date error once the draft changes', async () => {
  phone.on = true;
  show(true);
  await screen.findByText('Hollow Creek LLC');
  fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
  const sheet = screen.getByRole('dialog', { name: 'Filters' });
  fireEvent.change(within(sheet).getByLabelText('Start Date'), { target: { value: '2026-12-31' } });
  fireEvent.change(within(sheet).getByLabelText('End Date'), { target: { value: '2026-12-01' } });
  fireEvent.click(within(sheet).getByRole('button', { name: 'Apply filters' }));
  expect(screen.getByRole('dialog', { name: 'Filters' })).toHaveTextContent('The start date is after the end date');
  fireEvent.change(within(screen.getByRole('dialog', { name: 'Filters' })).getByLabelText('End Date'), { target: { value: '2027-01-31' } });
  expect(screen.getByRole('dialog', { name: 'Filters' })).not.toHaveTextContent('The start date is after the end date');
});

it('shows the failure, with Retry, when the read throws instead of answering', async () => {
  rpc.mockImplementation(() => { throw new Error('network down'); });
  show(true);
  expect(await screen.findByText(/Chemical history could not be loaded/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Retry|Try again/ })).toBeInTheDocument();
});

it('offers no All Time preset, since the report needs dates', async () => {
  show(true);
  await screen.findByText('Hollow Creek LLC');
  expect(screen.queryByRole('button', { name: 'All Time' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'This Season' })).toBeInTheDocument();
});

it('closes the phone Filters sheet when the screen grows past phone width', async () => {
  phone.on = true;
  const view = show(true);
  await screen.findByText('Hollow Creek LLC');
  fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
  expect(screen.getByRole('dialog', { name: 'Filters' })).toBeInTheDocument();
  phone.on = false;
  view.rerender(<MemoryRouter><ChemicalSaleHistory isAdmin {...props} /></MemoryRouter>);
  expect(screen.queryByRole('dialog', { name: 'Filters' })).not.toBeInTheDocument();
});

it('says so when the report fails, with Export and Print off', async () => {
  rpc.mockImplementation(() => pagedRpcReply({ data: null, error: { message: 'boom' } }));
  show(true);
  expect(await screen.findByText(/Chemical history could not be loaded/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Print' })).toBeDisabled();
});

it('shows cards and a Filters sheet on a phone; Apply filters makes one report call', async () => {
  phone.on = true;
  show(true);
  const card = (await screen.findByText('Hollow Creek LLC')).closest('li')!;
  expect(within(card).getByText('Glyphosate 4 Plus')).toBeInTheDocument();
  expect(within(card).getByText(/Margin/)).toBeInTheDocument();
  expect(within(card).getByText('34704-890')).toBeInTheDocument();
  // The pinned totals sit above the phone's bottom nav (3.5rem + safe area), not under it.
  expect(screen.getAllByLabelText('Totals')[0].className).toContain('bottom-[calc(3.5rem+env(safe-area-inset-bottom))] md:bottom-0');
  const calls = rpc.mock.calls.length;
  fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
  const sheet = screen.getByRole('dialog', { name: 'Filters' });
  // A real modal: focus moves into the sheet and Escape closes it without a report call.
  await waitFor(() => expect(sheet.contains(document.activeElement)).toBe(true));
  fireEvent.keyDown(document, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Filters' })).not.toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
  const sheet2 = screen.getByRole('dialog', { name: 'Filters' });
  await pick(sheet2, /Vendor/, 'CHS');
  expect(rpc.mock.calls.length).toBe(calls);
  await act(async () => { fireEvent.click(within(sheet2).getByRole('button', { name: 'Apply filters' })); });
  await waitFor(() => expect(rpc).toHaveBeenLastCalledWith('get_chemical_sale_history', expect.objectContaining({ p_vendor: 'CHS' }), { count: 'exact' }));
  expect(rpc.mock.calls.length).toBe(calls + 1);
  expect(screen.getByRole('button', { name: 'Filters (1)' })).toBeInTheDocument();
});
