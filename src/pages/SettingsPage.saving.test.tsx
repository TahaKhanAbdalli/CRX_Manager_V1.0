/**
 * SettingsPage.saving.test.tsx — each sub-part's Save, and the Edit User confirm (style D rebuild, 2026-11-02).
 *
 * Save stays off until a value in its sub-part changes, stays on after a failed save, and turns off
 * after a successful one. The customer-notices save writes only the template that changed. A role
 * change is confirmed before admin_update_profile is called. Uses the REAL data router and blocker.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RouterProvider, createMemoryRouter } from 'react-router';

// Same module copy for the page's useNavigate and the hook's useBlocker.
vi.mock('react-router-dom', async () => vi.importActual('react-router'));

const { mockFrom, mockRpc, mockUpsert, mockUpdate, mockInsert, mockEq, mockToast, mockCheck, mockGetSession } = vi.hoisted(() => ({
  mockGetSession: vi.fn(),
  mockFrom: vi.fn(),
  mockRpc: vi.fn(),
  mockUpsert: vi.fn(),
  mockUpdate: vi.fn(),
  mockInsert: vi.fn(),
  mockEq: vi.fn(),
  mockToast: vi.fn(),
  mockCheck: vi.fn(),
}));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ profile: { id: 'admin-1', role: 'admin' }, role: 'admin' }),
}));
vi.mock('../components/ui/Toast', () => ({ useToast: () => ({ toast: mockToast }) }));
vi.mock('../lib/db', () => ({
  supabase: { from: mockFrom, rpc: mockRpc, auth: { getSession: mockGetSession } },
  assertRpcResult: <T,>(data: unknown): T => data as T,
  checkMutationResult: mockCheck,
  sanitizeError: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}));
vi.mock('../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));
vi.mock('../lib/activityLogger', () => ({ logActivity: vi.fn() }));

// Live hides the sales tax and standing discount controls until commission ships (billingM4Enabled).
const billingM4 = vi.hoisted(() => ({ on: true }));
vi.mock('../lib/billingFeatures', () => ({ billingM4Enabled: () => billingM4.on }));
import SettingsPage from './SettingsPage';

const USERS = [
  { id: 'rep-1', full_name: 'Sam Rep', email: 'sam@example.test', role: 'sales_rep', phone: '555-0100', is_active: true, denied_pages: [], updated_at: '2026-12-02T10:00:00Z' },
  { id: 'rep-2', full_name: 'Jo Rep', email: 'jo@example.test', role: 'sales_rep', phone: '555-0101', is_active: true, denied_pages: [], updated_at: '2026-12-02T10:00:00Z' },
];

function chain(data: unknown) {
  const self: Record<string, unknown> = {};
  for (const m of ['select', 'neq', 'order']) self[m] = () => self;
  self.eq = (column: string, value: unknown) =>
    chain(Array.isArray(data) ? data.filter((row: Record<string, unknown>) => row[column] === value) : data);
  self.update = (row: { setting_value: string; updated_at: string }) => {
    const mutation: Record<string, unknown> = {};
    let settingKey = '';
    mutation.eq = (column: string, value: string) => {
      mockEq(column, value);
      if (column === 'setting_key') settingKey = value;
      return mutation;
    };
    mutation.select = () => Promise.resolve(mockUpdate(row, settingKey));
    return mutation;
  };
  self.insert = (row: { setting_key: string; setting_value: string; updated_at: string }) => {
    const result = mockInsert(row) as { data: unknown; error: unknown };
    return { select: () => Promise.resolve(result) };
  };
  self.upsert = (row: { setting_key: string }) => {
    mockUpsert(row);
    return { select: () => Promise.resolve({ data: [row], error: null, key: row.setting_key }) };
  };
  const promise = Promise.resolve({ data, error: null });
  self.then = promise.then.bind(promise);
  return self;
}

async function renderPage() {
  const router = createMemoryRouter([{ path: '/settings', element: <SettingsPage /> }], { initialEntries: ['/settings'] });
  render(<RouterProvider router={router} />);
  await screen.findByRole('heading', { name: /Billing/ });
}

// The section's own Save comes first; a phone-only pinned copy of it follows at the end of the page.
const saveButton = (name: string) => screen.getAllByRole('button', { name })[0];
const pinnedSave = () => document.querySelector<HTMLButtonElement>('[data-pinned-action] button');

describe('SettingsPage — per-part Save', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheck.mockReset();
    mockFrom.mockImplementation((table: string) => chain(table === 'profiles' ? USERS : []));
    mockRpc.mockResolvedValue({ data: {}, error: null });
    mockUpdate.mockImplementation((row: { setting_value: string }, settingKey: string) => ({
      data: [{ ...row, setting_key: settingKey }],
      error: null,
    }));
    mockInsert.mockImplementation((row: { setting_key: string }) => ({ data: [row], error: null }));
  });

  it('turns Save on after an edit and off after a successful save', async () => {
    await renderPage();
    expect(saveButton('Save defaults')).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Remind when unpaid after'), { target: { value: '45' } });
    expect(saveButton('Save defaults')).toBeEnabled();
    expect(saveButton('Save fuel surcharge')).toBeDisabled();

    fireEvent.click(saveButton('Save defaults'));
    await waitFor(() => expect(saveButton('Save defaults')).toBeDisabled());
    expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ setting_key: 'ar_reminder_days', setting_value: '45' }));
  });

  it('keeps Save on when the save fails', async () => {
    mockCheck.mockImplementation((result: { key?: string }) => {
      if (result.key === 'ar_reminder_days') throw new Error('forced failure');
    });
    await renderPage();
    fireEvent.change(screen.getByLabelText('Remind when unpaid after'), { target: { value: '45' } });
    fireEvent.click(saveButton('Save defaults'));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'forced failure'));
    expect(saveButton('Save defaults')).toBeEnabled();
  });

  it('writes only the notice template that changed', async () => {
    await renderPage();
    fireEvent.change(screen.getByLabelText('After spraying'), { target: { value: 'Done on your fields' } });
    fireEvent.click(saveButton('Save notices'));
    await waitFor(() => expect(saveButton('Save notices')).toBeDisabled());
    expect(mockUpsert).toHaveBeenCalledTimes(1);
    expect(mockUpsert.mock.calls[0][0].setting_key).toBe('post_application_notice_template');
  });

  it('updates only the changed company field and matches the loaded value', async () => {
    mockFrom.mockImplementation((table: string) => chain(table === 'profiles' ? USERS : [
      { setting_key: 'company_phone', setting_value: '555-0100' },
    ]));
    await renderPage();

    fireEvent.change(screen.getByLabelText('Company phone'), { target: { value: '555-0111' } });
    fireEvent.click(saveButton('Save company details'));

    await waitFor(() => expect(saveButton('Save company details')).toBeDisabled());
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ setting_value: '555-0111' }), 'company_phone');
    expect(mockUpdate.mock.calls[0][0]).not.toHaveProperty('setting_key');
    expect(mockEq.mock.calls).toEqual([
      ['setting_key', 'company_phone'],
      ['setting_value', '555-0100'],
    ]);
    expect(mockInsert).not.toHaveBeenCalled();
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it('keeps a conflicting company field dirty and marks other saved fields clean', async () => {
    const rows = [
      { setting_key: 'company_phone', setting_value: '555-0100' },
      { setting_key: 'company_email', setting_value: 'office@example.test' },
    ];
    mockFrom.mockImplementation((table: string) => chain(table === 'profiles' ? USERS : rows));
    mockUpdate.mockImplementation((row: { setting_value: string }, settingKey: string) => ({
      data: settingKey === 'company_phone' ? [] : [{ ...row, setting_key: settingKey }],
      error: null,
    }));
    await renderPage();
    // Another admin changed the phone after this screen loaded.
    rows[0] = { setting_key: 'company_phone', setting_value: '555-0199' };

    fireEvent.change(screen.getByLabelText('Company phone'), { target: { value: '555-0111' } });
    fireEvent.change(screen.getByLabelText('Company email'), { target: { value: 'new@example.test' } });
    fireEvent.click(saveButton('Save company details'));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error',
      'Someone else changed the company details since you opened Settings. Reload the page to see their change, then make yours again. Saved: email.',
    ));
    expect(screen.getByLabelText('Company phone')).toHaveValue('555-0111');
    expect(screen.getByLabelText('Company email')).toHaveValue('new@example.test');
    expect(saveButton('Save company details')).toBeEnabled();

    fireEvent.change(screen.getByLabelText('Company phone'), { target: { value: '555-0100' } });
    await waitFor(() => expect(saveButton('Save company details')).toBeDisabled());
    expect(mockToast).toHaveBeenCalledTimes(1);
  });

  it('shows both the conflict and a later write error', async () => {
    const rows = [
      { setting_key: 'company_phone', setting_value: '555-0100' },
      { setting_key: 'company_email', setting_value: 'office@example.test' },
    ];
    mockFrom.mockImplementation((table: string) => chain(table === 'profiles' ? USERS : rows));
    mockUpdate.mockImplementation((row: { setting_value: string }, settingKey: string) => (
      settingKey === 'company_phone' ? { data: [], error: null } : { data: null, error: new Error('Network down') }
    ));
    mockCheck.mockImplementation((result: { error: unknown }) => {
      if (result.error) throw result.error;
    });
    await renderPage();
    rows[0] = { setting_key: 'company_phone', setting_value: '555-0199' };

    fireEvent.change(screen.getByLabelText('Company phone'), { target: { value: '555-0111' } });
    fireEvent.change(screen.getByLabelText('Company email'), { target: { value: 'new@example.test' } });
    fireEvent.click(saveButton('Save company details'));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error',
      'Network down Someone else changed the company details since you opened Settings. Reload the page to see their change, then make yours again.',
    ));
    expect(saveButton('Save company details')).toBeEnabled();
  });

  it('reports a refused update (row unchanged) as an error, not a conflict', async () => {
    mockFrom.mockImplementation((table: string) => chain(table === 'profiles' ? USERS : [
      { setting_key: 'company_phone', setting_value: '555-0100' },
    ]));
    mockUpdate.mockImplementation(() => ({ data: [], error: null }));
    mockCheck.mockImplementation((result: { data: unknown }, operation: string) => {
      if (Array.isArray(result.data) && result.data.length === 0) throw new Error(`${operation} failed: no rows were affected. You may not have permission.`);
    });
    await renderPage();

    fireEvent.change(screen.getByLabelText('Company phone'), { target: { value: '555-0111' } });
    fireEvent.click(saveButton('Save company details'));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error',
      'Save setting: company_phone failed: no rows were affected. You may not have permission.',
    ));
    expect(saveButton('Save company details')).toBeEnabled();
  });

  it('treats an insert that hits an existing key as a conflict', async () => {
    mockInsert.mockImplementation(() => ({ data: null, error: { code: '23505', message: 'duplicate key' } }));
    mockCheck.mockImplementation((result: { error: unknown }) => {
      if (result.error) throw result.error;
    });
    await renderPage();

    fireEvent.change(screen.getByLabelText('Address'), { target: { value: '42 Farm Road' } });
    fireEvent.click(saveButton('Save company details'));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error',
      'Someone else changed the company details since you opened Settings. Reload the page to see their change, then make yours again.',
    ));
    expect(saveButton('Save company details')).toBeEnabled();
  });

  it('inserts a company setting that was absent when loaded', async () => {
    await renderPage();

    fireEvent.change(screen.getByLabelText('Address'), { target: { value: '42 Farm Road' } });
    fireEvent.click(saveButton('Save company details'));

    await waitFor(() => expect(saveButton('Save company details')).toBeDisabled());
    expect(mockInsert).toHaveBeenCalledTimes(1);
    expect(mockInsert).toHaveBeenCalledWith(expect.objectContaining({
      setting_key: 'company_address',
      setting_value: '42 Farm Road',
    }));
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('matches the new value after saving again in the same visit', async () => {
    await renderPage();

    fireEvent.change(screen.getByLabelText('Company phone'), { target: { value: '555-0111' } });
    fireEvent.click(saveButton('Save company details'));
    await waitFor(() => expect(mockInsert).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(saveButton('Save company details')).toBeDisabled());

    fireEvent.change(screen.getByLabelText('Company phone'), { target: { value: '555-0122' } });
    fireEvent.click(saveButton('Save company details'));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(1));
    expect(mockInsert).toHaveBeenCalledTimes(1);

    expect(mockEq.mock.calls).toEqual([
      ['setting_key', 'company_phone'],
      ['setting_value', '555-0111'],
    ]);
  });
});

describe('SettingsPage — phone controls', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheck.mockReset(); // an earlier test makes the reminder save fail
    mockFrom.mockImplementation((table: string) => chain(table === 'profiles' ? USERS : []));
    mockRpc.mockResolvedValue({ data: {}, error: null });
  });

  it("shows the pinned Save only while a section has changes, and it runs the section's own Save", async () => {
    await renderPage();
    expect(pinnedSave()).toBeNull();

    fireEvent.change(screen.getByLabelText('Header company name'), { target: { value: 'North Farm' } });
    fireEvent.change(screen.getByLabelText('Remind when unpaid after'), { target: { value: '45' } });
    // Page order: Reminders and quote defaults comes before the field sheet.
    expect(pinnedSave()).toHaveTextContent('Save defaults');

    fireEvent.click(pinnedSave()!);
    await waitFor(() => expect(pinnedSave()).toHaveTextContent('Save field sheet'));
    expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ setting_key: 'ar_reminder_days', setting_value: '45' }));
    expect(mockUpsert).not.toHaveBeenCalledWith(expect.objectContaining({ setting_key: 'applicator_sheet_custom' }));
  });

  it('steps the day boxes by one and never below 1 or above 3650', async () => {
    await renderPage();
    const reminder = screen.getByLabelText('Remind when unpaid after');
    fireEvent.click(screen.getByRole('button', { name: 'More reminder days' }));
    expect(reminder).toHaveValue(31);
    fireEvent.change(reminder, { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fewer reminder days' }));
    expect(reminder).toHaveValue(1);
    fireEvent.change(reminder, { target: { value: '1e3' } });
    fireEvent.click(screen.getByRole('button', { name: 'More reminder days' }));
    expect(reminder).toHaveValue(1001);
    fireEvent.change(reminder, { target: { value: '3650' } });
    fireEvent.click(screen.getByRole('button', { name: 'More reminder days' }));
    expect(reminder).toHaveValue(3650);

    const valid = screen.getByLabelText('Quotes valid for');
    fireEvent.click(screen.getByRole('button', { name: 'Fewer days quotes are valid' }));
    expect(valid).toHaveValue(29);
    fireEvent.change(valid, { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fewer days quotes are valid' }));
    expect(valid).toHaveValue(1);
    expect(saveButton('Save defaults')).toBeEnabled();
  });
});

describe('SettingsPage — Edit User', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFrom.mockImplementation((table: string) => chain(table === 'profiles' ? USERS : []));
    mockRpc.mockResolvedValue({ data: {}, error: null });
  });

  it('confirms a role change before calling admin_update_profile', async () => {
    await renderPage();
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit Sam Rep' })[0]);
    const dialog = screen.getByRole('dialog', { name: /Edit\s*User/ });
    expect(within(dialog).getByRole('button', { name: 'Save Changes' })).toBeDisabled();

    fireEvent.change(within(dialog).getByLabelText('Role'), { target: { value: 'driver' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));
    const confirm = await screen.findByRole('alertdialog', { name: /Confirm User Changes/ });
    expect(confirm).toHaveTextContent('from Sales rep to Driver');
    expect(mockRpc).not.toHaveBeenCalled();

    fireEvent.click(within(confirm).getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('admin_update_profile', expect.objectContaining({
      target_user_id: 'rep-1',
      new_role: 'driver',
    })));
  });
});

describe('SettingsPage — sales tax rate (billing plan M4a)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFrom.mockImplementation((table: string) => chain(
      table === 'profiles' ? USERS : table === 'app_settings' ? [{ setting_key: 'sales_tax_rate', setting_value: '6.25' }] : [],
    ));
    mockRpc.mockResolvedValue({ data: {}, error: null });
  });

  it('on live (billing M4 off) there is no sales tax rate to change', async () => {
    billingM4.on = false;
    try {
      await renderPage();
      expect(screen.queryByLabelText('Sales tax rate')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Save sales tax' })).not.toBeInTheDocument();
      // The rest of Billing stays.
      expect(screen.getByRole('button', { name: 'Save invoice drafts' })).toBeInTheDocument();
    } finally {
      billingM4.on = true;
    }
  });

  it('shows the saved rate and saves a new one', async () => {
    await renderPage();
    const input = screen.getByLabelText('Sales tax rate');
    expect(input).toHaveValue('6.25');
    expect(saveButton('Save sales tax')).toBeDisabled();
    fireEvent.change(input, { target: { value: '7.5' } });
    fireEvent.click(saveButton('Save sales tax'));
    await waitFor(() => expect(saveButton('Save sales tax')).toBeDisabled());
    expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ setting_key: 'sales_tax_rate', setting_value: '7.5' }));
  });

  it('locks the rate while it saves, so a newer edit is never overwritten', async () => {
    await renderPage();
    const input = screen.getByLabelText('Sales tax rate');
    fireEvent.change(input, { target: { value: '7.5' } });
    fireEvent.click(saveButton('Save sales tax'));
    expect(input).toBeDisabled();
    await waitFor(() => expect(input).toBeEnabled());
  });

  it('comes first in Billing, with a % on the field and a live example that hides while the rate is invalid', async () => {
    await renderPage();
    const billing = document.getElementById('settings-billing') as HTMLElement;
    const parts = within(billing).getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(parts).toEqual(['Sales tax', 'Automatic invoice drafts', 'Fuel surcharge', 'Reminders and quote defaults']);

    const input = screen.getByLabelText('Sales tax rate');
    expect(input.parentElement).toHaveTextContent('%');
    const example = (text: string) => screen.queryByText((_, el) => el?.tagName === 'P' && el.textContent === `Example: a $100.00 taxed sale adds ${text}`);
    expect(example('$6.25')).toBeInTheDocument();
    fireEvent.change(input, { target: { value: '7.5' } });
    expect(example('$7.50')).toBeInTheDocument();
    fireEvent.change(input, { target: { value: '6.125' } });
    expect(example('$6.13')).toBeInTheDocument();
    for (const bad of ['6.25%', '', '100', '6.1234']) {
      fireEvent.change(input, { target: { value: bad } });
      expect(screen.queryByText(/^Example: a \$100\.00 taxed sale/)).not.toBeInTheDocument();
    }
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it('refuses a rate that is not a plain percentage before saving', async () => {
    await renderPage();
    fireEvent.change(screen.getByLabelText('Sales tax rate'), { target: { value: '6.25%' } });
    fireEvent.click(saveButton('Save sales tax'));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('0 to 99.999')));
    expect(mockUpsert).not.toHaveBeenCalled();
  });
});

function openUser(name: string) {
  fireEvent.click(screen.getAllByRole('button', { name: `Edit ${name}` })[0]);
  return within(screen.getByRole('dialog', { name: /Edit\s*User/ }));
}

function changePhone(dialog: ReturnType<typeof within>, value: string) {
  fireEvent.change(dialog.getByLabelText('Phone'), { target: { value } });
  fireEvent.click(dialog.getByRole('button', { name: 'Save Changes' }));
}

describe('SettingsPage — concurrent edits and retries', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheck.mockReset();
    mockFrom.mockImplementation((table: string) => chain(table === 'profiles' ? USERS : []));
    mockRpc.mockResolvedValue({ data: { success: true }, error: null });
  });

  it('hides stale edits until a delayed refresh succeeds, including after a retry', async () => {
    await renderPage();
    const refresh = Promise.withResolvers<{ data: null; error: Error }>();
    mockFrom.mockImplementationOnce(() => Object.assign(chain([]), { order: () => refresh.promise }));
    changePhone(openUser('Sam Rep'), '555-0200');
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', 'User updated successfully'));
    expect(screen.queryAllByRole('button', { name: 'Edit Sam Rep' })).toHaveLength(0);

    refresh.resolve({ data: null, error: new Error('offline') });
    const retry = await screen.findByRole('button', { name: /try again/i });
    expect(screen.queryAllByRole('button', { name: 'Edit Sam Rep' })).toHaveLength(0);
    mockFrom.mockImplementationOnce(() => chain([{ ...USERS[0], phone: '555-0200' }]));
    fireEvent.click(retry);
    await screen.findAllByRole('button', { name: 'Edit Sam Rep' });
    expect(openUser('Sam Rep').getByLabelText('Phone')).toHaveValue('555-0200');
    expect(mockRpc).toHaveBeenCalledTimes(1);
  });

  it('Escape closes only the confirmation and returns focus to the draft save button', async () => {
    await renderPage();
    const draft = openUser('Sam Rep');
    fireEvent.click(draft.getByLabelText('Active (can sign in)'));
    const save = draft.getByRole('button', { name: 'Save Changes' });
    save.focus();
    fireEvent.click(save);
    const confirmation = screen.getByRole('alertdialog');
    await waitFor(() => expect(confirmation).toContainElement(document.activeElement as HTMLElement));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(save).toHaveFocus();
    expect(draft.getByLabelText('Active (can sign in)')).not.toBeChecked();
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it('keeps the stale user draft, reloads the list, and uses the new version after reopening', async () => {
    const latest = { ...USERS[0], is_active: false, updated_at: '2026-12-02T11:00:00Z' };
    const profiles = vi.fn().mockReturnValueOnce(USERS).mockReturnValue([latest, USERS[1]]);
    mockFrom.mockImplementation((table: string) => chain(table === 'profiles' ? profiles() : []));
    mockRpc.mockResolvedValueOnce({
      data: { code: 'PROFILE_CHANGED_SINCE_LOADED', error: 'This user was changed after you opened the form. Close it and open the user again to see the latest details.' }, error: null,
    });

    await renderPage();
    const dialog = openUser('Sam Rep');
    changePhone(dialog, '555-0200');
    expect(await dialog.findByRole('alert')).toHaveTextContent('This user was changed after you opened the form. Close it and open the user again to see the latest details.');
    expect(dialog.getByLabelText('Phone')).toHaveValue('555-0200');
    expect(dialog.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
    expect(profiles).toHaveBeenCalledTimes(2);
    expect(mockRpc).toHaveBeenNthCalledWith(1, 'admin_update_profile', {
      target_user_id: 'rep-1', p_expected_updated_at: USERS[0].updated_at,
      new_phone: '555-0200', p_idempotency_key: expect.any(String),
    });

    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    const reopened = openUser('Sam Rep');
    expect(reopened.getByLabelText('Active (can sign in)')).not.toBeChecked();
    changePhone(reopened, '555-0200');
    await waitFor(() => expect(mockRpc).toHaveBeenNthCalledWith(2, 'admin_update_profile', {
      target_user_id: 'rep-1', p_expected_updated_at: latest.updated_at,
      new_phone: '555-0200', p_idempotency_key: expect.any(String),
    }));
  });

  it('disables saving if the loaded profile has no version', async () => {
    mockFrom.mockImplementation((table: string) => chain(table === 'profiles' ? [{ ...USERS[0], updated_at: null }] : []));
    await renderPage();
    const dialog = openUser('Sam Rep');
    fireEvent.change(dialog.getByLabelText('Phone'), { target: { value: '555-0200' } });
    expect(dialog.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it('trims a changed phone and sends no unchanged fields', async () => {
    await renderPage();
    changePhone(openUser('Sam Rep'), '  555-0200  ');
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('admin_update_profile', {
      target_user_id: 'rep-1', p_expected_updated_at: USERS[0].updated_at,
      new_phone: '555-0200', p_idempotency_key: expect.any(String),
    }));
  });

  it('does not resend a stored phone that only differs by padding', async () => {
    mockFrom.mockImplementation((table: string) => chain(table === 'profiles' ? [{ ...USERS[0], phone: ' 555-0100 ' }] : []));
    await renderPage();
    const dialog = openUser('Sam Rep');
    fireEvent.change(dialog.getByLabelText('Full Name'), { target: { value: 'Sam Rep Two' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('admin_update_profile', {
      target_user_id: 'rep-1', p_expected_updated_at: USERS[0].updated_at,
      new_full_name: 'Sam Rep Two', p_idempotency_key: expect.any(String),
    }));
  });

  it('refuses a blank or spaces-only full name before saving (#3064)', async () => {
    await renderPage();
    const dialog = openUser('Sam Rep');
    const name = dialog.getByLabelText('Full Name');
    fireEvent.change(name, { target: { value: '   ' } });
    expect(name).toHaveAttribute('aria-invalid', 'true');
    expect(dialog.getByText('Enter a full name.')).toBeInTheDocument();
    expect(dialog.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
    fireEvent.click(dialog.getByRole('button', { name: 'Save Changes' }));
    expect(mockRpc).not.toHaveBeenCalled();

    fireEvent.change(name, { target: { value: 'Sam Reed' } });
    expect(name).toHaveAttribute('aria-invalid', 'false');
    expect(dialog.queryByText('Enter a full name.')).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('admin_update_profile', expect.objectContaining({ new_full_name: 'Sam Reed' })));
  });

  it('sends only the active flag when deactivating', async () => {
    await renderPage();
    const dialog = openUser('Sam Rep');
    fireEvent.click(dialog.getByLabelText('Active (can sign in)'));
    fireEvent.click(dialog.getByRole('button', { name: 'Save Changes' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Deactivate' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('admin_update_profile', {
      target_user_id: 'rep-1', p_expected_updated_at: USERS[0].updated_at,
      new_is_active: false, p_idempotency_key: expect.any(String),
    }));
  });

  it('sends the resulting page list with a role change, empty for admin, and cannot close while saving', async () => {
    let finish: (v: unknown) => void = () => {};
    mockRpc.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    mockFrom.mockImplementation((table: string) => chain(table === 'profiles' ? [{ ...USERS[0], denied_pages: ['reports'] }] : []));
    await renderPage();
    const dialog = openUser('Sam Rep');
    fireEvent.change(dialog.getByLabelText('Role'), { target: { value: 'admin' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Save Changes' }));
    const confirm = await screen.findAllByRole('button', { name: 'Save Changes' });
    fireEvent.click(confirm[confirm.length - 1]);
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('admin_update_profile', {
      target_user_id: 'rep-1', p_expected_updated_at: USERS[0].updated_at,
      new_role: 'admin', new_denied_pages: [], p_idempotency_key: expect.any(String),
    }));
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('dialog', { name: /Edit\s*User/ })).toBeInTheDocument();
    finish({ data: { success: true }, error: null });
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', 'User updated successfully'));
  });

  it('shows no Customers switch for Office and clears a stored Customers denial on Save (Mason, 2026-12-10)', async () => {
    mockFrom.mockImplementation((table: string) => chain(table === 'profiles'
      ? [{ ...USERS[0], role: 'office', denied_pages: ['customers', 'ar-aging'] }] : []));
    await renderPage();
    const dialog = openUser('Sam Rep');
    expect(dialog.queryByRole('checkbox', { name: 'Customers' })).toBeNull();
    expect(dialog.getByRole('checkbox', { name: 'Aging & Statements' })).not.toBeChecked();
    expect(dialog.getByText('Always on for this role: Customers.')).toBeInTheDocument();
    fireEvent.click(dialog.getByRole('button', { name: 'Save Changes' }));
    const confirm = await screen.findAllByRole('button', { name: 'Save Changes' });
    fireEvent.click(confirm[confirm.length - 1]);
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('admin_update_profile', {
      target_user_id: 'rep-1', p_expected_updated_at: USERS[0].updated_at,
      new_denied_pages: ['ar-aging'], p_idempotency_key: expect.any(String),
    }));
  });

  it('keeps a sales rep\'s Customers denial through Office and Disable All and back', async () => {
    mockFrom.mockImplementation((table: string) => chain(table === 'profiles' ? [{ ...USERS[0], denied_pages: ['customers'] }] : []));
    await renderPage();
    const dialog = openUser('Sam Rep');
    fireEvent.change(dialog.getByLabelText('Role'), { target: { value: 'office' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Disable All' }));
    fireEvent.change(dialog.getByLabelText('Role'), { target: { value: 'sales_rep' } });
    expect(dialog.getByRole('checkbox', { name: 'Customers' })).not.toBeChecked();
    fireEvent.click(dialog.getByRole('button', { name: 'Enable All' }));
    fireEvent.click(dialog.getByRole('checkbox', { name: 'Customers' }));
    expect(dialog.getByRole('checkbox', { name: 'Customers' })).not.toBeChecked();
  });

  it('Enable All still clears an old page-key alias such as receiving-hub', async () => {
    mockFrom.mockImplementation((table: string) => chain(table === 'profiles' ? [{ ...USERS[0], denied_pages: ['receiving-hub'] }] : []));
    await renderPage();
    const dialog = openUser('Sam Rep');
    fireEvent.click(dialog.getByRole('button', { name: 'Enable All' }));
    fireEvent.click(dialog.getByRole('button', { name: 'Save Changes' }));
    const confirm = await screen.findAllByRole('button', { name: 'Save Changes' });
    fireEvent.click(confirm[confirm.length - 1]);
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('admin_update_profile', {
      target_user_id: 'rep-1', p_expected_updated_at: USERS[0].updated_at,
      new_denied_pages: [], p_idempotency_key: expect.any(String),
    }));
  });

  it('keeps a stored Customers denial when an Office user becomes a sales rep', async () => {
    mockFrom.mockImplementation((table: string) => chain(table === 'profiles'
      ? [{ ...USERS[0], role: 'office', denied_pages: ['customers'] }] : []));
    await renderPage();
    const dialog = openUser('Sam Rep');
    fireEvent.change(dialog.getByLabelText('Role'), { target: { value: 'sales_rep' } });
    expect(dialog.getByRole('checkbox', { name: 'Customers' })).not.toBeChecked();
    fireEvent.click(dialog.getByRole('button', { name: 'Save Changes' }));
    const confirm = await screen.findAllByRole('button', { name: 'Save Changes' });
    fireEvent.click(confirm[confirm.length - 1]);
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('admin_update_profile', {
      target_user_id: 'rep-1', p_expected_updated_at: USERS[0].updated_at,
      new_role: 'sales_rep', new_denied_pages: ['customers'], p_idempotency_key: expect.any(String),
    }));
  });

  it('keeps the form open when the reply does not confirm success', async () => {
    mockRpc.mockResolvedValueOnce({ data: {}, error: null });
    await renderPage();
    const dialog = openUser('Sam Rep');
    changePhone(dialog, '555-0200');
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Failed to update user'));
    expect(mockToast).not.toHaveBeenCalledWith('success', 'User updated successfully');
    expect(screen.getByRole('dialog', { name: /Edit\s*User/ })).toBeInTheDocument();
  });

  it('sends a blank phone and preserves the original key across changed payloads and users', async () => {
    mockRpc.mockRejectedValueOnce(new Error('Lost reply'))
      .mockRejectedValueOnce(new Error('Lost second reply'))
      .mockRejectedValueOnce(new Error('Lost other reply'));
    await renderPage();
    const sam = openUser('Sam Rep');
    changePhone(sam, '');
    await waitFor(() => expect(sam.getByRole('button', { name: 'Save Changes' })).toBeEnabled());
    expect(mockRpc.mock.calls[0][1]).toMatchObject({ target_user_id: 'rep-1', new_phone: '' });
    changePhone(sam, '555-0200');
    await waitFor(() => expect(sam.getByRole('button', { name: 'Save Changes' })).toBeEnabled());
    fireEvent.click(sam.getByRole('button', { name: 'Cancel' }));

    const jo = openUser('Jo Rep');
    changePhone(jo, '');
    await waitFor(() => expect(jo.getByRole('button', { name: 'Save Changes' })).toBeEnabled());
    fireEvent.click(jo.getByRole('button', { name: 'Cancel' }));

    changePhone(openUser('Sam Rep'), '');
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', 'User updated successfully'));
    const keys = mockRpc.mock.calls.map(([, args]) => args.p_idempotency_key);
    expect(new Set(keys.slice(0, 3)).size).toBe(3);
    expect(keys[3]).toBe(keys[0]);
  });

});

describe('SettingsPage — Add User draft after dismissal (#3794)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFrom.mockImplementation((table: string) => chain(table === 'profiles' ? USERS : []));
    mockRpc.mockResolvedValue({ data: {}, error: null });
  });
  afterEach(() => vi.restoreAllMocks());

  const addUserDialog = () => screen.getByRole('dialog', { name: /Add/ });
  const openAddUser = () => {
    fireEvent.click(screen.getAllByRole('button', { name: 'Add User' })[0]);
    return within(addUserDialog());
  };
  const fillDraft = (form: ReturnType<typeof within>) => {
    fireEvent.change(form.getByLabelText('Full Name'), { target: { value: 'Invented Person' } });
    fireEvent.change(form.getByLabelText('Email'), { target: { value: 'invented@example.test' } });
    fireEvent.change(form.getByLabelText('Password'), { target: { value: 'not-a-real-pass' } });
    fireEvent.change(form.getByLabelText('Role'), { target: { value: 'admin' } });
    fireEvent.change(form.getByLabelText('Phone'), { target: { value: '555-0199' } });
  };
  const closed = () => waitFor(() => expect(screen.queryByRole('dialog', { name: /Add/ })).toBeNull());

  const dismissals: [string, () => void][] = [
    ['Cancel', () => fireEvent.click(within(addUserDialog()).getByRole('button', { name: 'Cancel' }))],
    ['the Close button', () => fireEvent.click(within(addUserDialog()).getByRole('button', { name: 'Close' }))],
    ['Escape', () => fireEvent.keyDown(document, { key: 'Escape' })],
    ['the backdrop', () => fireEvent.click(addUserDialog().firstElementChild as HTMLElement)],
  ];

  it.each(dismissals)('starts a fresh draft after dismissing with %s', async (_name, dismiss) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected fetch'));
    await renderPage();
    fillDraft(openAddUser());

    dismiss();
    await closed();

    const form = openAddUser();
    expect(form.getByLabelText('Full Name')).toHaveValue('');
    expect(form.getByLabelText('Email')).toHaveValue('');
    expect(form.getByLabelText('Password')).toHaveValue('');
    expect(form.getByLabelText('Role')).toHaveValue('sales_rep');
    expect(form.getByLabelText('Phone')).toHaveValue('');
    expect(mockGetSession).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it('keeps a submitted draft that is dismissed mid-request, so a failed create can be retried', async () => {
    let finishSession!: (value: unknown) => void;
    mockGetSession.mockReturnValue(new Promise((resolve) => { finishSession = resolve; }));
    await renderPage();
    const form = openAddUser();
    fillDraft(form);
    fireEvent.click(form.getByRole('button', { name: 'Create User' }));
    await waitFor(() => expect(mockGetSession).toHaveBeenCalled());

    fireEvent.click(within(addUserDialog()).getByRole('button', { name: 'Cancel' }));
    await closed();
    finishSession({ data: { session: null } });
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'You are not logged in. Please sign in again.'));

    const reopened = openAddUser();
    expect(reopened.getByLabelText('Full Name')).toHaveValue('Invented Person');
    expect(reopened.getByLabelText('Email')).toHaveValue('invented@example.test');
    expect(reopened.getByLabelText('Role')).toHaveValue('admin');
  });
});
