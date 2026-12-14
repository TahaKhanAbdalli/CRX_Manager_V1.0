// The UI rulebook's kit controls on M15's filters, driven for real (the main test file stands in a plain field for
// DatePicker so it can type any day): a day picked in the calendar reaches the report's dates, and the Vendor
// dropdown works from the keyboard and sends its choice.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { buildInMemoryQuery, pagedRpcReply } from '../../test-utils/inMemoryQuery';
import ChemicalSaleHistory from './ChemicalSaleHistory';

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));

vi.mock('../../lib/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/db')>(),
  supabase: { from: () => buildInMemoryQuery([{ id: 'v1', name: 'CHS', deleted_at: null }, { id: 'v2', name: 'Nutrien Ag', deleted_at: null }]), rpc },
}));
vi.mock('../../lib/productSetup', () => ({ listProductCategories: () => Promise.resolve([{ name: 'Herbicide', is_active: true, sort_order: 1 }]) }));
vi.mock('../../lib/csvExport', () => ({ exportToCSV: vi.fn() }));
vi.mock('../../hooks/useIsPhone', () => ({ useIsPhone: () => false, useIsBelowLg: () => false, useIsBelowXl: () => false }));

const onDates = vi.fn();
const show = () => render(
  <MemoryRouter>
    <ChemicalSaleHistory isAdmin startDate="2026-11-01" endDate="2026-12-14" onDates={onDates} onPreset={vi.fn()}
      activePreset={null} presetDates={() => ({ start: '2026-10-01', end: '2027-09-30' })} />
  </MemoryRouter>,
);

beforeEach(() => {
  vi.clearAllMocks();
  rpc.mockImplementation(() => pagedRpcReply({ data: [], error: null }));
});

it('a day picked in the Start Date calendar becomes the report start, the end kept', async () => {
  show();
  const start = screen.getByRole('group', { name: 'Start Date' });
  fireEvent.click(within(start).getByRole('button', { name: /calendar/i }));
  fireEvent.click(within(screen.getByRole('grid')).getByText('15'));
  expect(onDates).toHaveBeenLastCalledWith('2026-11-15', '2026-12-14');
});

it('the Vendor dropdown opens and picks from the keyboard and filters the report', async () => {
  show();
  await waitFor(() => expect(rpc).toHaveBeenCalled());
  const trigger = screen.getByRole('button', { name: /Vendor/, expanded: false });
  expect(trigger).toHaveTextContent('All vendors');
  trigger.focus();
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  await screen.findByRole('option', { name: 'CHS' });
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
  fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
  fireEvent.keyUp(document.activeElement!, { key: 'Enter' });
  await waitFor(() => expect(rpc).toHaveBeenLastCalledWith('get_chemical_sale_history', expect.objectContaining({ p_vendor: 'CHS' }), { count: 'exact' }));
});
