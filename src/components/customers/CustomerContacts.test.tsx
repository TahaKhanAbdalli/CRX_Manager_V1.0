import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CustomerContacts from './CustomerContacts';

const mocks = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  insertQueue: [] as Array<{ commit?: boolean; result?: unknown; wait?: Promise<unknown> }>,
  duplicateConstraint: 'customer_contacts_pkey',
  recoveryReadError: null as unknown,
  updateError: null as unknown,
  listReadCount: 0,
  hangListReads: false,
  recoveryReads: [] as Array<Array<[string, unknown]>>,
  updateFilters: [] as Array<Array<[string, unknown]>>,
  insert: vi.fn(),
  update: vi.fn(),
  rpc: vi.fn(),
  toast: vi.fn(),
  logActivity: vi.fn(),
}));

vi.mock('../../lib/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/db')>(),
  supabase: {
    from: (table: string) => makeContactsQuery(table),
    rpc: mocks.rpc,
  },
}));
vi.mock('../../lib/activityLogger', () => ({ logActivity: mocks.logActivity }));
vi.mock('../../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));
vi.mock('../ui/Toast', () => ({ useToast: () => ({ toast: mocks.toast }) }));

type QueryResult = { data: unknown; error: unknown; status?: number };
type Filter = [string, unknown];

function contactRow(payload: Record<string, unknown>): Record<string, unknown> {
  return {
    ...payload,
    is_active: true,
    notes: null,
    created_at: '2026-12-04T00:00:00Z',
    updated_at: '2026-12-04T00:00:00Z',
  };
}

function rowsMatching(filters: Filter[]): Array<Record<string, unknown>> {
  return mocks.rows.filter((row) => filters.every(([field, value]) => row[field] === value));
}

function makeContactsQuery(table: string) {
  let action: 'select' | 'insert' | 'update' = 'select';
  let payload: Record<string, unknown> = {};
  let maybeSingle = false;
  const filters: Filter[] = [];
  const query: Record<string, unknown> = {};
  const execute = async (): Promise<QueryResult> => {
    if (table !== 'customer_contacts') return { data: [], error: null };
    if (action === 'insert') {
      mocks.insert(payload);
      const scripted = mocks.insertQueue.shift();
      if (scripted?.wait) {
        const result = await scripted.wait as QueryResult;
        if (scripted.commit) mocks.rows.push(contactRow(payload));
        return result;
      }
      if (scripted?.commit) mocks.rows.push(contactRow(payload));
      if (scripted && 'result' in scripted) return scripted.result as QueryResult;
      if (mocks.rows.some((row) => row.id === payload.id)) {
        return {
          data: null,
          error: {
            code: '23505',
            message: `duplicate key value violates unique constraint "${mocks.duplicateConstraint}"`,
            details: null,
            hint: null,
          },
        };
      }
      const row = contactRow(payload);
      mocks.rows.push(row);
      return { data: [row], error: null };
    }
    if (action === 'update') {
      mocks.updateFilters.push([...filters]);
      if (mocks.updateError) {
        const error = mocks.updateError;
        mocks.updateError = null;
        return { data: null, error };
      }
      const matched = rowsMatching(filters);
      matched.forEach((row) => Object.assign(row, payload));
      return { data: matched, error: null };
    }
    const isRecoveryRead = filters.some(([field]) => field === 'id');
    if (isRecoveryRead) {
      mocks.recoveryReads.push([...filters]);
      if (mocks.recoveryReadError) {
        const error = mocks.recoveryReadError;
        mocks.recoveryReadError = null;
        return { data: null, error };
      }
    } else {
      mocks.listReadCount += 1;
      if (mocks.hangListReads) return new Promise<QueryResult>(() => {});
    }
    const matched = rowsMatching(filters);
    return { data: maybeSingle ? matched[0] ?? null : matched, error: null };
  };

  query.select = () => query;
  query.insert = (value: Record<string, unknown>) => { action = 'insert'; payload = value; return query; };
  query.update = (value: Record<string, unknown>) => { action = 'update'; payload = value; mocks.update(value); return query; };
  query.eq = (field: string, value: unknown) => { filters.push([field, value]); return query; };
  query.order = () => query;
  query.maybeSingle = () => { maybeSingle = true; return execute(); };
  query.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => execute().then(resolve, reject);
  return query;
}

const CUSTOMER_ID = 'customer-1';
const CONTACT_NAME = 'Pat Contact';
const PROMOTION_SUCCESS = { data: { success: true, contact_id: 'contact-1' }, error: null };
const LOST_REPLY = {
  data: null,
  error: { code: '', message: 'TypeError: Failed to fetch', details: '', hint: '' },
  status: 0,
};

async function openAddContact(options: { name?: string; phone?: string; primary?: boolean } = {}) {
  render(<CustomerContacts customerId={CUSTOMER_ID} performedBy="user-1" />);
  await waitFor(() => expect(mocks.listReadCount).toBeGreaterThan(0));
  fireEvent.click(screen.getByRole('button', { name: 'Add Contact' }));
  const dialog = within(screen.getByRole('dialog', { name: /^Add\s*Contact$/ }));
  fireEvent.change(dialog.getByRole('textbox', { name: 'Name' }), { target: { value: options.name ?? CONTACT_NAME } });
  if (options.phone) fireEvent.change(dialog.getByRole('textbox', { name: 'Phone' }), { target: { value: options.phone } });
  if (options.primary) fireEvent.click(dialog.getByRole('checkbox', { name: 'Primary contact' }));
}

function saveContact() {
  fireEvent.click(screen.getByRole('button', { name: 'Save Contact' }));
}

async function waitForSaveEnabled() {
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save Contact' })).toBeEnabled());
}

describe('CustomerContacts Add retry protection', () => {
  beforeEach(() => {
    mocks.rows.length = 0;
    mocks.insertQueue.length = 0;
    mocks.duplicateConstraint = 'customer_contacts_pkey';
    mocks.recoveryReadError = null;
    mocks.updateError = null;
    mocks.listReadCount = 0;
    mocks.hangListReads = false;
    mocks.recoveryReads.length = 0;
    mocks.updateFilters.length = 0;
    mocks.insert.mockReset();
    mocks.update.mockReset();
    mocks.rpc.mockReset().mockResolvedValue(PROMOTION_SUCCESS);
    mocks.toast.mockReset();
    mocks.logActivity.mockReset().mockResolvedValue(undefined);
  });

  afterEach(cleanup);

  it('sends a client id, reuses it when the first insert did not land, and creates a fresh id after Cancel', async () => {
    mocks.insertQueue.push({ result: { data: null, error: { code: '', message: 'Network unavailable', details: '', hint: '' }, status: 0 } });
    await openAddContact();
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', 'Network unavailable'));
    await waitForSaveEnabled();
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('success', 'Contact added'));
    const firstId = mocks.insert.mock.calls[0][0].id;
    expect(firstId).toEqual(expect.any(String));
    expect(mocks.insert.mock.calls.map(([payload]) => payload.id)).toEqual([firstId, firstId]);
    expect(mocks.rows.filter((row) => row.customer_id === CUSTOMER_ID && row.id === firstId)).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Add Contact' }));
    const newAddInsertIndex = mocks.insert.mock.calls.length;
    fireEvent.change(within(screen.getByRole('dialog', { name: /^Add\s*Contact$/ })).getByRole('textbox', { name: 'Name' }), { target: { value: 'Cancel First' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add Contact' }));
    const secondDialog = within(screen.getByRole('dialog', { name: /^Add\s*Contact$/ }));
    fireEvent.change(secondDialog.getByRole('textbox', { name: 'Name' }), { target: { value: 'Cancel Second' } });
    saveContact();
    await waitFor(() => expect(mocks.insert).toHaveBeenCalledTimes(newAddInsertIndex + 1));
    expect(mocks.insert.mock.calls[newAddInsertIndex][0].id).not.toBe(firstId);
  });

  it('uses a new id when Add is reopened after Cancel following a lost insert reply', async () => {
    mocks.insertQueue.push({ commit: true, result: LOST_REPLY });
    await openAddContact();
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', 'TypeError: Failed to fetch'));
    await waitForSaveEnabled();
    const failedFormId = mocks.insert.mock.calls[0][0].id;

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add Contact' }));
    const newDialog = within(screen.getByRole('dialog', { name: /^Add\s*Contact$/ }));
    fireEvent.change(newDialog.getByRole('textbox', { name: 'Name' }), { target: { value: 'A New Contact' } });
    saveContact();

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('success', 'Contact added'));
    const newFormId = mocks.insert.mock.calls[1][0].id;
    expect(newFormId).not.toBe(failedFormId);
  });

  it.each(['customer_contacts_pkey', 'customer_contacts_customer_id_id_key'])('recovers a lost insert reply for %s without writing again', async (constraint) => {
    mocks.duplicateConstraint = constraint;
    mocks.insertQueue.push({ commit: true, result: LOST_REPLY });
    await openAddContact({ phone: '555-0001' });
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', 'TypeError: Failed to fetch'));
    await waitForSaveEnabled();
    const pendingId = mocks.insert.mock.calls[0][0].id;
    const savedRow = mocks.rows.find((row) => row.id === pendingId && row.customer_id === CUSTOMER_ID);
    expect(savedRow).toBeDefined();
    mocks.rows.push({ ...savedRow, id: 'other-contact', customer_id: CUSTOMER_ID, name: 'Customer decoy' });
    mocks.rows.push({ ...savedRow, customer_id: 'customer-2', name: 'Same-id customer decoy' });

    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('success', 'Contact added'));
    expect(mocks.insert.mock.calls.map(([payload]) => payload.id)).toEqual([pendingId, pendingId]);
    expect(mocks.recoveryReads).toEqual([[['id', pendingId], ['customer_id', CUSTOMER_ID]]]);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.rows.filter((row) => row.id === pendingId && row.customer_id === CUSTOMER_ID)).toHaveLength(1);
    expect(mocks.logActivity).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      event: 'contact_added', entityId: pendingId, entityType: 'customer_contact',
    }));
  });

  it('switches to Edit when the rep changed a field after the lost reply, then saves one scoped update', async () => {
    mocks.insertQueue.push({ commit: true, result: LOST_REPLY });
    await openAddContact({ phone: '555-0001' });
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', 'TypeError: Failed to fetch'));
    await waitForSaveEnabled();
    const pendingId = mocks.insert.mock.calls[0][0].id;
    const dialog = within(screen.getByRole('dialog', { name: /^Add\s*Contact$/ }));
    fireEvent.change(dialog.getByRole('textbox', { name: 'Role' }), { target: { value: 'Manager' } });
    saveContact();

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('info', expect.stringContaining('Role is saved as blank')));
    expect(screen.getByRole('dialog', { name: /^Edit\s*Contact$/ })).toBeInTheDocument();
    expect(within(screen.getByRole('dialog')).getByRole('textbox', { name: 'Role' })).toHaveValue('Manager');
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.logActivity).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'contact_added', entityId: pendingId }));
    await waitForSaveEnabled();
    saveContact();

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('success', 'Contact updated'));
    expect(mocks.insert).toHaveBeenCalledTimes(2);
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ role: 'Manager' }));
    expect(mocks.updateFilters).toEqual([[['id', pendingId], ['customer_id', CUSTOMER_ID], ['is_primary', false]]]);
    expect(mocks.logActivity.mock.calls.map(([entry]) => entry.event)).toEqual(['contact_added', 'contact_updated']);
  });

  it.each([
    { field: 'phone_display', savedChanges: { phone_display: '555-0202', phone_e164: '+15550202' }, savedText: 'Phone is saved as 555-0202' },
    { field: 'phone_e164', savedChanges: { phone_e164: '+442071838750' }, savedText: 'Phone is saved with a different dialing number (+442071838750)' },
    { field: 'email', savedChanges: { email: 'saved@example.com' }, savedText: 'Email is saved as saved@example.com' },
    { field: 'preferred_contact_method', savedChanges: { preferred_contact_method: 'email' }, savedText: 'Preferred contact method is saved as email' },
    { field: 'can_place_orders', savedChanges: { can_place_orders: true }, savedText: 'Can place orders is saved as Yes' },
    { field: 'is_decision_maker', savedChanges: { is_decision_maker: true }, savedText: 'Decision maker is saved as Yes' },
    { field: 'is_billing_contact', savedChanges: { is_billing_contact: true }, savedText: 'Billing contact is saved as Yes' },
  ])('switches to Edit with the saved $field value after a lost reply', async ({ field, savedChanges, savedText }) => {
    mocks.insertQueue.push({ commit: true, result: LOST_REPLY });
    await openAddContact({ phone: '555-0001' });
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', 'TypeError: Failed to fetch'));
    await waitForSaveEnabled();
    const pendingId = mocks.insert.mock.calls[0][0].id;
    const savedRow = mocks.rows.find((row) => row.id === pendingId && row.customer_id === CUSTOMER_ID);
    expect(savedRow).toBeDefined();
    Object.assign(savedRow!, savedChanges);

    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('info', expect.stringContaining(savedText)));
    expect(screen.getByRole('dialog', { name: /^Edit\s*Contact$/ })).toBeInTheDocument();
    const recoveryMessage = mocks.toast.mock.calls.at(-1)?.[1] as string;
    if (field.startsWith('phone_')) expect(recoveryMessage.match(/Phone/g)).toHaveLength(1);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.logActivity).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'contact_added', entityId: pendingId }));
  });

  it('uses the already-saved heading when the recovered row differs only by Primary', async () => {
    mocks.insertQueue.push({ commit: true, result: LOST_REPLY });
    await openAddContact();
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', 'TypeError: Failed to fetch'));
    await waitForSaveEnabled();
    const pendingId = mocks.insert.mock.calls[0][0].id;
    const savedRow = mocks.rows.find((row) => row.id === pendingId);
    expect(savedRow).toBeDefined();
    savedRow!.is_primary = true;

    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('info', expect.stringContaining('This contact was already saved.')));
    const message = mocks.toast.mock.calls.at(-1)?.[1] as string;
    expect(message).not.toContain('different details');
    expect(message).toContain('They are the primary contact: keep Primary checked to save other details');
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.logActivity).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'contact_added', entityId: pendingId }));
  });

  it('does not reactivate a row that became inactive before retry recovery', async () => {
    mocks.insertQueue.push({ commit: true, result: LOST_REPLY });
    await openAddContact({ phone: '555-0001' });
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', 'TypeError: Failed to fetch'));
    await waitForSaveEnabled();
    const pendingId = mocks.insert.mock.calls[0][0].id;
    const savedRow = mocks.rows.find((row) => row.id === pendingId);
    expect(savedRow).toBeDefined();
    savedRow!.is_active = false;
    saveContact();

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('info', expect.stringContaining('This contact is inactive; saving will not reactivate it')));
    expect(mocks.update).not.toHaveBeenCalled();
    await waitForSaveEnabled();
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('success', 'Contact updated'));
    expect(mocks.update).toHaveBeenCalledTimes(1);
    expect(mocks.update.mock.calls[0][0]).not.toHaveProperty('is_active');
    expect(mocks.rows.find((row) => row.id === pendingId)?.is_active).toBe(false);
  });

  it('switches to Edit when another user made the recovered row primary and the form is unchecked', async () => {
    mocks.insertQueue.push({ commit: true, result: LOST_REPLY });
    await openAddContact({ phone: '555-0001' });
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', 'TypeError: Failed to fetch'));
    await waitForSaveEnabled();
    const pendingId = mocks.insert.mock.calls[0][0].id;
    const savedRow = mocks.rows.find((row) => row.id === pendingId);
    expect(savedRow).toBeDefined();
    savedRow!.is_primary = true;
    saveContact();

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('info', expect.stringContaining('keep Primary checked to save other details')));
    expect(screen.getByRole('dialog', { name: /^Edit\s*Contact$/ })).toBeInTheDocument();
    expect(mocks.update).not.toHaveBeenCalled();
    await waitForSaveEnabled();
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringContaining('promote another contact')));
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.logActivity).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'contact_added', entityId: pendingId }));
  });

  it('treats a matching recovered row that is already primary as added without calling promotion', async () => {
    mocks.insertQueue.push({ commit: true, result: LOST_REPLY });
    await openAddContact({ phone: '555-0001', primary: true });
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', 'TypeError: Failed to fetch'));
    await waitForSaveEnabled();
    const pendingId = mocks.insert.mock.calls[0][0].id;
    const savedRow = mocks.rows.find((row) => row.id === pendingId);
    expect(savedRow).toBeDefined();
    savedRow!.is_primary = true;
    saveContact();

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('success', 'Contact added'));
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.logActivity).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'contact_added', entityId: pendingId }));
  });

  it('keeps Primary promotion outstanding after recovery and retries only the RPC after a failed promotion', async () => {
    mocks.insertQueue.push({ commit: true, result: LOST_REPLY });
    await openAddContact({ phone: '555-0001', primary: true });
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', 'TypeError: Failed to fetch'));
    await waitForSaveEnabled();
    const pendingId = mocks.insert.mock.calls[0][0].id;
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('info', 'This contact is already saved as a regular contact, but making them primary has not gone through yet. Press Save to try again, or Cancel to keep them as a regular contact.'));
    await waitForSaveEnabled();
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.logActivity).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'contact_added', entityId: pendingId }));

    mocks.rpc.mockResolvedValueOnce({
      data: null,
      error: {
        code: '23505',
        message: 'duplicate key value violates unique constraint "customer_contacts_one_primary_per_customer_idx"',
        details: null,
        hint: '',
      },
    });
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringContaining('Contact saved, but making them primary failed: Only one active primary contact is allowed.')));
    await waitForSaveEnabled();
    expect(mocks.insert).toHaveBeenCalledTimes(2);
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith('set_primary_customer_contact', { p_customer_id: CUSTOMER_ID, p_contact_id: pendingId });
    expect(mocks.update).not.toHaveBeenCalled();

    mocks.rpc.mockResolvedValueOnce({ data: { success: true, contact_id: pendingId }, error: null });
    saveContact();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mocks.insert).toHaveBeenCalledTimes(2);
    expect(mocks.rpc).toHaveBeenCalledTimes(2);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.logActivity).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'contact_added', entityId: pendingId }));
  });

  it('logs the Add even when promotion fails and the rep cancels', async () => {
    mocks.rpc.mockRejectedValueOnce(new Error('Response lost'));
    await openAddContact({ primary: true });
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringContaining('Contact saved, but making them primary failed')));
    await waitForSaveEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mocks.logActivity).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'contact_added', entityId: mocks.rows[0].id }));
  });

  it('promotes a new primary contact even when the contact_added log write never finishes', async () => {
    mocks.logActivity.mockImplementationOnce(() => new Promise(() => {}));
    mocks.rpc.mockResolvedValueOnce({ data: { success: true, contact_id: 'x' }, error: null });
    await openAddContact({ primary: true });
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('success', 'Contact added'));
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith('set_primary_customer_contact', { p_customer_id: CUSTOMER_ID, p_contact_id: mocks.rows[0].id });
    expect(mocks.logActivity).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'contact_added' }));
  });

  it('preserves #2973 promotion retry on a returned insert row without another insert or update', async () => {
    mocks.rpc.mockRejectedValueOnce(new Error('Response lost'));
    await openAddContact({ primary: true });
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringContaining('Contact saved, but making them primary failed: Response lost')));
    await waitForSaveEnabled();
    const savedContact = mocks.rows[0];
    expect(await screen.findByText(CONTACT_NAME)).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /^Edit\s*Contact$/ })).toBeInTheDocument();
    expect(within(screen.getByRole('dialog')).getByRole('checkbox', { name: 'Primary contact' })).toBeChecked();
    saveContact();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    expect(mocks.insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ customer_id: CUSTOMER_ID, is_primary: false }));
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.rpc.mock.calls).toEqual([
      ['set_primary_customer_contact', { p_customer_id: CUSTOMER_ID, p_contact_id: savedContact.id }],
      ['set_primary_customer_contact', { p_customer_id: CUSTOMER_ID, p_contact_id: savedContact.id }],
    ]);
    expect(mocks.logActivity).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'contact_added', entityId: savedContact.id }));
  });

  it('keeps the current non-primary update guard if promotion succeeded despite a lost reply', async () => {
    mocks.rpc.mockRejectedValueOnce(new Error('Response lost'));
    await openAddContact({ primary: true });
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringContaining('Contact saved, but making them primary failed: Response lost')));
    await waitForSaveEnabled();
    const savedContact = mocks.rows[0];
    savedContact.is_primary = true;
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('checkbox', { name: 'Primary contact' }));
    saveContact();

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringContaining('no rows were affected')));
    expect(mocks.insert).toHaveBeenCalledTimes(1);
    expect(mocks.updateFilters).toEqual([[['id', savedContact.id], ['customer_id', CUSTOMER_ID], ['is_primary', false]]]);
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith('set_primary_customer_contact', { p_customer_id: CUSTOMER_ID, p_contact_id: savedContact.id });
    expect(screen.getByRole('dialog', { name: /^Edit\s*Contact$/ })).toBeInTheDocument();
  });

  it('keeps a failed primary Add in Add mode and retries with the same id', async () => {
    mocks.insertQueue.push({ result: { data: null, error: { code: '', message: 'Insert failed', details: '', hint: '' }, status: 0 } });
    await openAddContact({ primary: true });
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', 'Insert failed'));
    expect(screen.getByRole('dialog', { name: /^Add\s*Contact$/ })).toBeInTheDocument();
    expect(mocks.rpc).not.toHaveBeenCalled();
    await waitForSaveEnabled();
    saveContact();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mocks.insert).toHaveBeenCalledTimes(2);
    expect(mocks.insert.mock.calls[0][0].id).toBe(mocks.insert.mock.calls[1][0].id);
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith('set_primary_customer_contact', { p_customer_id: CUSTOMER_ID, p_contact_id: mocks.rows[0].id });
  });

  it('refreshes the list when the insert committed but its reply was lost', async () => {
    mocks.insertQueue.push({ commit: true, result: LOST_REPLY });
    await openAddContact();
    const readsBeforeSave = mocks.listReadCount;
    saveContact();
    await waitFor(() => expect(screen.getByText(CONTACT_NAME)).toBeInTheDocument());
    expect(mocks.listReadCount).toBeGreaterThan(readsBeforeSave);
    expect(mocks.rows).toHaveLength(1);
    expect(mocks.toast).toHaveBeenCalledWith('error', 'TypeError: Failed to fetch');
  });

  it('lets the rep Cancel after a lost reply when the list refresh never resolves', async () => {
    mocks.insertQueue.push({ result: LOST_REPLY });
    await openAddContact();
    mocks.hangListReads = true;
    saveContact();

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', 'TypeError: Failed to fetch'));
    await waitForSaveEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('lets the next Add save after a successful save whose list refresh never resolves', async () => {
    mocks.insertQueue.push({ commit: true });
    await openAddContact();
    mocks.hangListReads = true;
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('success', 'Contact added'));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    mocks.insertQueue.push({ commit: true });
    fireEvent.click(screen.getByRole('button', { name: 'Add Contact' }));
    const dialog = within(screen.getByRole('dialog', { name: /^Add\s*Contact$/ }));
    fireEvent.change(dialog.getByRole('textbox', { name: 'Name' }), { target: { value: 'Second Contact' } });
    saveContact();
    await waitFor(() => expect(mocks.insert).toHaveBeenCalledTimes(2));
  });

  it('shows a denied insert without running recovery or claiming the contact was added', async () => {
    mocks.insertQueue.push({ result: {
      data: null,
      error: { code: '42501', message: 'permission denied for table customer_contacts', details: null, hint: null },
      status: 403,
    } });
    await openAddContact();
    saveContact();

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', 'You do not have permission to perform this action'));
    expect(mocks.recoveryReads).toHaveLength(0);
    expect(mocks.toast).not.toHaveBeenCalledWith('success', 'Contact added');
  });

  it('shows a plain-object primary conflict from an Edit update without recovery', async () => {
    mocks.rows.push(contactRow({
      id: 'contact-edit-conflict', customer_id: CUSTOMER_ID, name: CONTACT_NAME, role: null,
      phone_display: null, phone_e164: null, email: null, preferred_contact_method: null,
      is_primary: false, can_place_orders: false, is_decision_maker: false, is_billing_contact: false,
    }));
    render(<CustomerContacts customerId={CUSTOMER_ID} performedBy="user-1" />);
    await waitFor(() => expect(screen.getByText(CONTACT_NAME)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(within(screen.getByRole('dialog', { name: /^Edit\s*Contact$/ })).getByRole('textbox', { name: 'Role' }), { target: { value: 'Manager' } });
    mocks.updateError = {
      code: '23505',
      message: 'duplicate key value violates unique constraint "customer_contacts_one_primary_per_customer_idx"',
      details: null,
      hint: null,
    };
    saveContact();

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', 'Only one active primary contact is allowed.'));
    expect(mocks.recoveryReads).toHaveLength(0);
  });

  it('does not run Add recovery for a plain-object non-primary 23505 from Edit update', async () => {
    mocks.rows.push(contactRow({
      id: 'contact-edit-unique', customer_id: CUSTOMER_ID, name: CONTACT_NAME, role: null,
      phone_display: null, phone_e164: null, email: null, preferred_contact_method: null,
      is_primary: false, can_place_orders: false, is_decision_maker: false, is_billing_contact: false,
    }));
    render(<CustomerContacts customerId={CUSTOMER_ID} performedBy="user-1" />);
    await waitFor(() => expect(screen.getByText(CONTACT_NAME)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(within(screen.getByRole('dialog', { name: /^Edit\s*Contact$/ })).getByRole('textbox', { name: 'Role' }), { target: { value: 'Manager' } });
    mocks.updateError = {
      code: '23505',
      message: 'duplicate key value violates unique constraint "customer_contacts_some_other_unique_idx"',
      details: null,
      hint: null,
    };
    saveContact();

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.any(String)));
    expect(mocks.recoveryReads).toHaveLength(0);
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.logActivity).not.toHaveBeenCalled();
  });

  it('shows an expired-form error when an Add has no pending id', async () => {
    const uuid = vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce(null as never);
    try {
      await openAddContact();
    } finally {
      uuid.mockRestore();
    }
    saveContact();

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringContaining('This Add Contact form has expired')));
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it('releases the Save guard after validation fails so a corrected Save proceeds', async () => {
    await openAddContact();
    fireEvent.change(within(screen.getByRole('dialog', { name: /^Add\s*Contact$/ })).getByRole('textbox', { name: 'Name' }), { target: { value: '' } });
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', 'Add a name, phone number, or email address'));

    fireEvent.change(within(screen.getByRole('dialog', { name: /^Add\s*Contact$/ })).getByRole('textbox', { name: 'Name' }), { target: { value: CONTACT_NAME } });
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('success', 'Contact added'));
    expect(mocks.insert).toHaveBeenCalledTimes(1);
  });

  it('shows a failed recovery read and never writes or logs', async () => {
    mocks.insertQueue.push({ commit: true, result: LOST_REPLY });
    await openAddContact();
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', 'TypeError: Failed to fetch'));
    await waitForSaveEnabled();
    mocks.recoveryReadError = { code: '42501', message: 'Recovery read denied', details: null, hint: '' };
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', 'Recovery read denied'));
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.logActivity).not.toHaveBeenCalled();
  });

  it('shows the original duplicate error when the scoped recovery read finds no row', async () => {
    const duplicate = { code: '23505', message: 'duplicate key value violates unique constraint "customer_contacts_customer_id_id_key"', details: null, hint: null };
    mocks.insertQueue.push({ result: { data: null, error: duplicate, status: 409 } });
    await openAddContact();
    saveContact();
    await waitFor(() => expect(mocks.recoveryReads).toHaveLength(1));
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', 'A record with this information already exists'));
    expect(mocks.rows).toHaveLength(0);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.logActivity).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'primary key name in message', error: { code: '23505', message: 'duplicate key violates customer_contacts_pkey', details: null, hint: null }, reads: 1, primary: false },
    { label: 'customer id key name in message', error: { code: '23505', message: 'duplicate key violates customer_contacts_customer_id_id_key', details: null, hint: null }, reads: 1, primary: false },
    { label: 'unnamed unique violation with null details and hint', error: { code: '23505', message: 'duplicate key value violates unique constraint', details: null, hint: null }, reads: 1, primary: false },
    { label: 'primary index in message', error: { code: '23505', message: 'duplicate key violates customer_contacts_one_primary_per_customer_idx', details: null, hint: '' }, reads: 0, primary: true },
    { label: 'primary index only in details', error: { code: '23505', message: 'duplicate key value violates unique constraint', details: 'customer_contacts_one_primary_per_customer_idx', hint: '' }, reads: 0, primary: true },
    { label: 'legacy primary fallback without a code', error: { code: '', message: 'customer_contacts_customer_id_is_primary', details: null, hint: null }, reads: 0, primary: true },
    { label: 'id key only in details', error: { code: '23505', message: 'duplicate key value violates unique constraint', details: 'customer_contacts_pkey', hint: null }, reads: 1, primary: false },
  ])('classifies $label and performs $reads eligible recovery lookup(s)', async ({ error, reads, primary }) => {
    mocks.insertQueue.push({ result: { data: null, error, status: 409 } });
    await openAddContact();
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.any(String)));
    expect(mocks.recoveryReads).toHaveLength(reads);
    if (reads) expect(mocks.recoveryReads[0]).toEqual(expect.arrayContaining([['id', expect.any(String)], ['customer_id', CUSTOMER_ID]]));
    if (primary) expect(mocks.toast).toHaveBeenCalledWith('error', 'Only one active primary contact is allowed.');
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.logActivity).not.toHaveBeenCalled();
  });

  it('keeps two rapid Save entries to one insert while releasing the ref guard after failure', async () => {
    let releaseInsert: (result: QueryResult) => void = () => undefined;
    const waitingInsert = new Promise<unknown>((resolve) => { releaseInsert = resolve; });
    mocks.insertQueue.push({ wait: waitingInsert });
    await openAddContact();
    const saveButton = screen.getByRole('button', { name: 'Save Contact' });
    act(() => {
      saveButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      saveButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await waitFor(() => expect(mocks.insert).toHaveBeenCalledTimes(1));
    const pendingId = mocks.insert.mock.calls[0][0].id;
    releaseInsert({ data: null, error: { code: '', message: 'Temporary offline', details: '', hint: '' }, status: 0 });
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', 'Temporary offline'));
    await waitForSaveEnabled();
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('success', 'Contact added'));
    expect(mocks.insert).toHaveBeenCalledTimes(2);
    expect(mocks.insert.mock.calls.map(([payload]) => payload.id)).toEqual([pendingId, pendingId]);
  });

  it('disables Save and Cancel and ignores Escape while saving', async () => {
    let releaseInsert: (result: QueryResult) => void = () => undefined;
    const waitingInsert = new Promise<QueryResult>((resolve) => { releaseInsert = resolve; });
    mocks.insertQueue.push({ wait: waitingInsert });
    await openAddContact();
    saveContact();
    await waitFor(() => expect(mocks.insert).toHaveBeenCalledTimes(1));

    expect(screen.getByRole('button', { name: /save contact/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: /^Add\s*Contact$/ })).toBeInTheDocument();

    releaseInsert({ data: null, error: { code: '', message: 'Temporary offline', details: '', hint: '' }, status: 0 });
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', 'Temporary offline'));
    await waitForSaveEnabled();
  });

  it('preserves the existing #2973 promotion retry and updates details only once', async () => {
    mocks.rpc.mockRejectedValueOnce(new Error('First promotion failed'));
    mocks.rpc.mockRejectedValueOnce(new Error('Second promotion failed'));
    await openAddContact({ primary: true });
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringContaining('First promotion failed')));
    await waitForSaveEnabled();
    const savedContact = mocks.rows[0];
    fireEvent.change(within(screen.getByRole('dialog', { name: /^Edit\s*Contact$/ })).getByRole('textbox', { name: 'Role' }), { target: { value: 'Manager' } });
    saveContact();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringContaining('Second promotion failed')));
    await waitForSaveEnabled();
    saveContact();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    expect(mocks.insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ customer_id: CUSTOMER_ID, is_primary: false }));
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ role: 'Manager' }));
    expect(mocks.update.mock.calls[0][0]).not.toHaveProperty('is_primary');
    expect(mocks.updateFilters).toEqual([[['id', savedContact.id], ['customer_id', CUSTOMER_ID]]]);
    expect(mocks.rpc.mock.calls).toEqual([
      ['set_primary_customer_contact', { p_customer_id: CUSTOMER_ID, p_contact_id: savedContact.id }],
      ['set_primary_customer_contact', { p_customer_id: CUSTOMER_ID, p_contact_id: savedContact.id }],
      ['set_primary_customer_contact', { p_customer_id: CUSTOMER_ID, p_contact_id: savedContact.id }],
    ]);
    expect(mocks.logActivity.mock.calls.map(([entry]) => [entry.event, entry.entityId])).toEqual([['contact_added', savedContact.id], ['contact_updated', savedContact.id]]);
  });
});
