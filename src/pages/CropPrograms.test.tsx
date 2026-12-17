import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, Link, RouterProvider } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import CropPrograms from './CropPrograms';

const mocks = vi.hoisted(() => ({ toast: vi.fn(), from: vi.fn(), update: vi.fn() }));

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ role: 'admin', profile: { id: 'fixture-user' } }) }));
vi.mock('../components/ui/Toast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('../lib/activityLogger', () => ({ logActivity: vi.fn() }));
vi.mock('../lib/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/db')>(),
  supabase: { from: mocks.from },
}));

const item = (id: string, section_name: string) => ({ product_id: id, product_name: id, rate: 1, rate_unit: 'gal', section_name, notes: '' });
// Saved by the old editor: sections mixed together, and one name in two spellings.
const oldItems = [item('A', 'Burndown'), item('B', 'Pre-emerge'), item('C', 'Burndown'), item('D', 'burndown ')];
const program = { id: 'p1', name: 'Old Corn', description: '', crop_type: 'Corn', season: '2027', is_active: true, updated_at: '2026-01-01T00:00:00Z', items: oldItems };

async function openEditor() {
  const router = createMemoryRouter([
    { path: '/', element: <><Link to="/products">Products</Link><CropPrograms /></> },
    { path: '/products', element: <p>Products page</p> },
  ]);
  render(<RouterProvider router={router} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
}

describe('crop program editor', () => {
  beforeEach(() => {
    mocks.toast.mockReset();
    mocks.update.mockReset().mockReturnValue({ eq: () => ({ eq: () => ({ select: async () => ({ data: [{ id: 'setting' }], error: null }) }) }) });
    const result = { data: { id: 'setting', updated_at: '2026-01-01T00:00:00.000Z', setting_value: JSON.stringify([program]) }, error: null };
    mocks.from.mockReturnValue({
      update: mocks.update,
      select: () => ({ eq: () => ({ maybeSingle: async () => result }), order: async () => ({ data: [], error: null }) }),
    });
  });

  it('a description-only save keeps an older program\'s products exactly as stored', async () => {
    await openEditor();
    fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), { target: { value: 'North farms' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    const [saved] = JSON.parse(mocks.update.mock.calls[0][0].setting_value);
    expect(saved.description).toBe('North farms');
    expect(saved.items).toEqual(oldItems);
  });

  it('still asks for separate section names once the products are edited', async () => {
    await openEditor();
    fireEvent.change(screen.getAllByRole('textbox', { name: /^Staff note for/ })[0], { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringContaining('Two sections are named'));
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('asks before leaving with unsaved edits', async () => {
    await openEditor();
    fireEvent.change(screen.getAllByRole('textbox', { name: /^Staff note for/ })[0], { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('link', { name: 'Products' }));
    expect(await screen.findByText('Leave without saving?')).toBeInTheDocument();
    expect(screen.queryByText('Products page')).toBeNull();
  });

  it('leaves without asking when nothing changed', async () => {
    await openEditor();
    fireEvent.click(screen.getByRole('link', { name: 'Products' }));
    expect(await screen.findByText('Products page')).toBeInTheDocument();
  });
});
