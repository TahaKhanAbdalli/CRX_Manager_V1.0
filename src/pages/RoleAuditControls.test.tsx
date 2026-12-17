import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ReceivingLogPanel from '../components/receiving/ReceivingLogPanel';
import CropPrograms from './CropPrograms';

const mocks = vi.hoisted(() => ({
  role: 'admin',
  toast: vi.fn(),
  from: vi.fn(),
  rpc: vi.fn(),
  logActivity: vi.fn(),
}));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ role: mocks.role, profile: { id: 'fixture-user' } }),
}));
vi.mock('../components/ui/Toast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('../lib/activityLogger', () => ({ logActivity: mocks.logActivity }));
vi.mock('../lib/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/db')>(),
  supabase: { from: mocks.from, rpc: mocks.rpc },
}));

// These tests render the page without a data router; CropPrograms.test.tsx covers the unsaved-changes prompt.
vi.mock('../hooks/useUnsavedChanges', () => ({ useUnsavedChanges: () => ({ state: 'unblocked' }) }));

const cropProgram = {
  id: 'fixture-program',
  name: 'Invented Corn Program',
  crop_type: 'Corn',
  season: '2026',
  is_active: true,
  updated_at: '2026-01-01T00:00:00Z',
  items: [{ product_id: 'fixture-product', product_name: 'Invented Product', rate: 1, rate_unit: 'gal', section_name: 'Pre-Emerge', notes: '' }],
};

describe('role audit controls', () => {
  beforeEach(() => {
    mocks.role = 'admin';
    mocks.toast.mockReset();
    mocks.from.mockReset();
    mocks.rpc.mockReset();
    mocks.logActivity.mockReset();
  });

  it('keeps crop templates readable and clears admin dialogs when access is lost', async () => {
    const result = { data: { setting_value: JSON.stringify([cropProgram]) }, error: null };
    mocks.from.mockImplementation(() => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => result }), order: async () => ({ data: [], error: null }) }),
    }));
    const view = render(<CropPrograms />);
    await screen.findByRole('heading', { name: cropProgram.name });
    fireEvent.click(screen.getByRole('button', { name: 'Expand program' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.getByRole('dialog', { name: 'Delete Program?' })).toBeInTheDocument();

    mocks.role = 'sales_rep';
    view.rerender(<CropPrograms />);
    expect(screen.getByText('Invented Product')).toBeInTheDocument();
    for (const name of ['New Program', 'Edit', 'Duplicate', 'Delete', 'Deactivate Program']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(screen.queryByRole('dialog')).toBeNull();

    mocks.role = 'admin';
    view.rerender(<CropPrograms />);
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps receiving exports available and clears the admin confirmation when access is lost', async () => {
    mocks.from.mockReturnValue({
      select: () => ({ in: () => ({ eq: () => ({ order: async () => ({ data: [], error: null }) }) }) }),
    });
    mocks.rpc.mockImplementation(async (name: string) => ({
      data: name === 'get_receiving_log'
        ? [{ id: 'fixture-receipt', po_number: 'PO-FIXTURE', product_name: 'Invented Product', vendor: 'Invented Vendor',
            received_at: '2026-11-25T12:00:00Z', quantity_received: 1, condition: 'good' }]
        : { total_receipts: 1, this_week: 1, this_month: 1, damaged_count: 0 },
      error: null,
    }));
    const panel = () => <MemoryRouter><ReceivingLogPanel /></MemoryRouter>;
    const view = render(panel());
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Invented Product' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reverse Receipts' }));
    const confirmation = { name: 'Reverse 1 receiving record?' };
    expect(screen.getByRole('heading', confirmation)).toBeInTheDocument();

    mocks.role = 'sales_rep';
    view.rerender(panel());
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download PDF' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reverse Receipts' })).toBeNull();
    expect(screen.queryByRole('heading', confirmation)).toBeNull();

    mocks.role = 'admin';
    view.rerender(panel());
    expect(screen.getByRole('button', { name: 'Reverse Receipts' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', confirmation)).toBeNull();
    expect(mocks.rpc).not.toHaveBeenCalledWith('reverse_receiving_record', expect.anything());
  });

  it('shares receiving log search and selection across desktop and phone', async () => {
    mocks.from.mockReturnValue({
      select: () => ({ in: () => ({ eq: () => ({ order: async () => ({ data: [], error: null }) }) }) }),
    });
    const receipt = {
      vendor: 'Invented Vendor', received_at: '2026-11-25T12:00:00Z', quantity_received: 1, condition: 'good',
    };
    mocks.rpc.mockImplementation(async (name: string) => ({
      data: name === 'get_receiving_log' ? [
        { ...receipt, id: 'first', po_number: 'PO-FIRST', product_name: 'First Product', lot_number: 'LOT-1' },
        { ...receipt, id: 'second', po_number: 'PO-SECOND', product_name: 'Second Product', lot_number: 'LOT-2' },
      ] : { items_received_today: 0, items_received_this_week: 0, items_received_this_month: 0, items_received_ytd: 0 },
      error: null,
    }));

    render(<MemoryRouter><ReceivingLogPanel /></MemoryRouter>);
    const desktop = within(screen.getByTestId('receiving-log-desktop-table'));
    const desktopSearch = desktop.getByRole('textbox', { name: /Search by PO/ });
    const phoneSearch = screen.getByRole('searchbox', { name: 'Search receiving log' });
    await desktop.findByText('First Product');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select First Product' }));
    expect(screen.getByText('1 selected')).toBeInTheDocument();

    fireEvent.change(desktopSearch, { target: { value: 'no match' } });
    expect(phoneSearch).toHaveValue('no match');
    expect(screen.queryByRole('button', { name: 'Select All' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reverse Receipts' })).not.toBeInTheDocument();

    fireEvent.change(phoneSearch, { target: { value: 'LOT-2' } });
    expect(desktopSearch).toHaveValue('LOT-2');
    expect(desktop.queryByText('First Product')).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Select First Product' })).not.toBeInTheDocument();
    fireEvent.click(desktop.getByRole('button', { name: 'Select All' }));
    expect(screen.getByRole('checkbox', { name: 'Select Second Product' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Reverse Receipts' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Reverse 1 receiving record?' });
    expect(within(dialog).getByText(/earlier reversals stay applied/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reverse Receipt' }));
    await waitFor(() => expect(mocks.rpc.mock.calls.filter(([name]) => name === 'reverse_receiving_record')).toEqual([
      ['reverse_receiving_record', expect.objectContaining({ p_record_id: 'second' })],
    ]));
  });

  it('keeps the crop editor busy until its audit write finishes', async () => {
    let finishAudit = () => {};
    mocks.logActivity.mockReturnValue(new Promise<void>((resolve) => { finishAudit = resolve; }));
    const update = vi.fn(() => ({ eq: () => ({ eq: () => ({ select: async () => ({ data: [{ id: 'setting' }], error: null }) }) }) }));
    const result = { data: { id: 'setting', updated_at: '2026-01-01T00:00:00.000Z', setting_value: JSON.stringify([cropProgram]) }, error: null };
    mocks.from.mockReturnValue({
      update,
      select: () => ({ eq: () => ({ maybeSingle: async () => result }), order: async () => ({ data: [], error: null }) }),
    });
    render(<CropPrograms />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const save = screen.getByRole('button', { name: 'Save Changes' });
    fireEvent.click(save);
    await waitFor(() => expect(mocks.logActivity).toHaveBeenCalledTimes(1));
    expect(save).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(screen.getByRole('textbox', { name: 'Program Name' })).toBeDisabled();
    fireEvent.click(save);
    expect(update).toHaveBeenCalledTimes(1);
    finishAudit();
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Program Name' })).toBeNull());
  });

  // Mason's QA, 2026-12-17: the rate box wiped a typed 0, so 0.09 typed one key at a time was saved as 9.
  it('saves a rate under 0.1 as it was typed, one key at a time', async () => {
    const result = { data: { id: 'setting', updated_at: '2026-01-01T00:00:00.000Z', setting_value: JSON.stringify([cropProgram]) }, error: null };
    const update = vi.fn((_row: { setting_value: string }) => ({ eq: () => ({ eq: () => ({ select: async () => ({ data: [{ id: 'setting' }], error: null }) }) }) }));
    mocks.from.mockReturnValue({
      update,
      select: () => ({ eq: () => ({ maybeSingle: async () => result }), order: async () => ({ data: [], error: null }) }),
    });
    render(<CropPrograms />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const rate = screen.getByRole<HTMLInputElement>('spinbutton', { name: /^Rate for item 1/ });
    fireEvent.change(rate, { target: { value: '' } });
    // Each key lands on what the box shows; a browser reports "0." as 0.
    fireEvent.change(rate, { target: { value: `${rate.value}0` } });
    fireEvent.change(rate, { target: { value: `${rate.value}.0` } });
    fireEvent.change(rate, { target: { value: `${rate.value}9` } });
    expect(rate.value).toBe('0.09');
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(JSON.parse(update.mock.calls[0][0].setting_value)[0].items[0].rate).toBe(0.09);
  });

  it('refuses to save over a list another admin changed, and keeps the editor open', async () => {
    const update = vi.fn(() => ({ eq: () => ({ eq: () => ({ select: async () => ({ data: [], error: null }) }) }) }));
    const result = { data: { id: 'setting', updated_at: '2026-01-01T00:00:00.000Z', setting_value: JSON.stringify([cropProgram]) }, error: null };
    mocks.from.mockReturnValue({
      update,
      select: () => ({ eq: () => ({ maybeSingle: async () => result }), order: async () => ({ data: [], error: null }) }),
    });
    render(<CropPrograms />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringContaining('changed by someone else')));
    expect(screen.getByRole('textbox', { name: 'Program Name' })).toBeInTheDocument();
    expect(mocks.logActivity).not.toHaveBeenCalled();
  });

  it('does not save a cancelled rate edit with a later duplicate', async () => {
    let saved = '';
    const update = vi.fn((row: { setting_value: string }) => {
      saved = row.setting_value;
      return { eq: () => ({ eq: () => ({ select: async () => ({ data: [{ id: 'setting', updated_at: '2026-01-01T00:00:01.000Z' }], error: null }) }) }) };
    });
    const result = { data: { id: 'setting', updated_at: '2026-01-01T00:00:00.000Z', setting_value: JSON.stringify([cropProgram]) }, error: null };
    mocks.from.mockReturnValue({
      update,
      select: () => ({ eq: () => ({ maybeSingle: async () => result }), order: async () => ({ data: [], error: null }) }),
    });
    render(<CropPrograms />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getAllByRole('spinbutton')[0], { target: { value: '9' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Expand program' }));
    fireEvent.click(screen.getByRole('button', { name: 'Duplicate' }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(JSON.parse(saved).map((p: { items: { rate: number }[] }) => p.items[0].rate)).toEqual([1, 1]);
  });
});
