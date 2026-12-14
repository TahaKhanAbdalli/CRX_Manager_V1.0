import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildInMemoryQuery, pagedRpcReply } from '../../test-utils/inMemoryQuery';
import LogbookReport from './LogbookReport';

const { rpc, toast, downloadReportPdf } = vi.hoisted(() => ({
  rpc: vi.fn(), toast: vi.fn(), downloadReportPdf: vi.fn(),
}));

vi.mock('../../lib/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/db')>(),
  supabase: {
    from: () => buildInMemoryQuery([{ id: 'farm-a', farm_name: 'Farm A' }, { id: 'farm-b', farm_name: 'Farm B' }]),
    rpc,
  },
}));
vi.mock('../../lib/reportPdf', () => ({ downloadReportPdf }));
vi.mock('../ui/Toast', () => ({ useToast: () => ({ toast }) }));
vi.mock('../../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));

const row = (record_number: string) => ({ record_id: record_number, record_number, application_date: '2026-11-02' });
const changeDate = (side: 'start' | 'end', value: string) => fireEvent.change(screen.getByLabelText(`Report ${side} date`), { target: { value } });
const changeCustomer = (value: string) => fireEvent.change(screen.getByLabelText('Select customer'), { target: { value } });

function expectExportsUnavailable() {
  expect(screen.queryByRole('button', { name: 'CSV' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'PDF' })).not.toBeInTheDocument();
}

beforeEach(() => {
  vi.clearAllMocks();
  rpc.mockReset();
  rpc.mockImplementation(() => pagedRpcReply({ data: [row('Record A')], error: null }));
});

afterEach(() => { vi.restoreAllMocks(); });

it.each(['customer', 'faa'] as const)('requires both dates and labels both %s exports with the loaded range', async (tab) => {
  render(<LogbookReport />);
  expect(screen.queryByRole('button', { name: 'All Time' })).not.toBeInTheDocument();
  if (tab === 'faa') {
    fireEvent.click(screen.getByRole('button', { name: 'FAA Aerial' }));
  } else {
    await screen.findByRole('option', { name: 'Farm A' });
    changeCustomer('farm-a');
  }
  changeDate('start', '2026-11-01');
  expect(rpc).not.toHaveBeenCalled();
  expectExportsUnavailable();

  changeDate('end', '2026-11-30');
  await screen.findByText('Record A');
  expect(rpc).toHaveBeenCalledWith(
    tab === 'faa' ? 'get_logbook_faa' : 'get_logbook_by_customer',
    expect.objectContaining({ p_start_date: '2026-11-01', p_end_date: '2026-11-30' }),
    { count: 'exact' },
  );
  const createUrl = vi.spyOn(URL, 'createObjectURL');
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  fireEvent.click(screen.getByRole('button', { name: 'CSV' }));
  const file = createUrl.mock.lastCall?.[0];
  if (!(file instanceof Blob)) throw new Error('Expected a CSV file');
  const csv = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
  const [header, record] = csv.split('\n');
  expect(header).toContain('"Date (report period 2026-11-01 to 2026-11-30)"');
  expect(record).toContain('"Record A"');
  await act(() => { fireEvent.click(screen.getByRole('button', { name: 'PDF' })); });
  expect(downloadReportPdf).toHaveBeenCalledWith(expect.objectContaining({
    dateRange: { start: '2026-11-01', end: '2026-11-30' },
    data: [row('Record A')],
  }));

  changeDate('start', '');
  expectExportsUnavailable();
  expect(screen.queryByText('Record A')).not.toBeInTheDocument();
  expect(rpc).toHaveBeenCalledTimes(1);
});

it('discards an older customer response and keeps exports unavailable after a newer range fails', async () => {
  render(<LogbookReport />);
  await screen.findByRole('option', { name: 'Farm A' });
  changeCustomer('farm-a');
  changeDate('start', '2026-11-01');
  changeDate('end', '2026-11-30');
  await screen.findByText('Record A');

  let finishOld!: (value: { data: ReturnType<typeof row>[]; error: null }) => void;
  const pending = new Promise<{ data: ReturnType<typeof row>[]; error: null }>((resolve) => { finishOld = resolve; });
  rpc.mockReturnValueOnce(pagedRpcReply(pending));
  changeDate('end', '2026-11-29');
  expectExportsUnavailable();
  expect(screen.queryByText('Record A')).not.toBeInTheDocument();

  rpc.mockReturnValueOnce(pagedRpcReply({ data: null, error: { message: 'Read failed' } }));
  changeCustomer('farm-b');
  expect(await screen.findByRole('alert')).toHaveTextContent('This list could not be loaded');
  await act(() => { finishOld({ data: [row('Late record')], error: null }); });

  expectExportsUnavailable();
  expect(screen.queryByText('Late record')).not.toBeInTheDocument();
  expect(screen.getByRole('alert')).toHaveTextContent('This list could not be loaded');
});

it('shows a toast as well as Try again when the logbook read throws (#3022)', async () => {
  render(<LogbookReport />);
  await screen.findByRole('option', { name: 'Farm A' });
  changeCustomer('farm-a');
  rpc.mockImplementation(() => { throw new Error('socket hang up'); });
  changeDate('start', '2026-11-01');
  changeDate('end', '2026-11-30');

  expect(await screen.findByRole('alert')).toHaveTextContent('This list could not be loaded');
  expect(toast).toHaveBeenCalledWith('error', 'Failed to load logbook. Try again.');
  expectExportsUnavailable();
});

it('shows a recorded zero gallons as 0, and only a missing volume as a dash (#3438)', async () => {
  rpc.mockImplementation(() => pagedRpcReply({ data: [
    { ...row('Zero volume'), total_volume: 0, total_volume_unit: 'gal' },
    { ...row('No volume'), total_volume: null, total_volume_unit: null },
  ], error: null }));
  render(<LogbookReport />);
  await screen.findByRole('option', { name: 'Farm A' });
  changeCustomer('farm-a');
  changeDate('start', '2026-11-01');
  changeDate('end', '2026-11-30');
  const zero = (await screen.findByText('Zero volume')).closest('tr');
  const none = screen.getByText('No volume').closest('tr');
  if (!zero || !none) throw new Error('Expected report rows');
  // The Volume column itself, not a dash from another column (Luna).
  const column = screen.getAllByRole('columnheader').findIndex((h) => h.textContent?.trim() === 'Volume');
  expect(column).toBeGreaterThanOrEqual(0);
  const volume = (tr: Element) => tr.querySelectorAll('td')[column]?.textContent?.trim();
  expect(volume(zero)).toBe('0 gal');
  expect(volume(none)).toBe('-');
});
