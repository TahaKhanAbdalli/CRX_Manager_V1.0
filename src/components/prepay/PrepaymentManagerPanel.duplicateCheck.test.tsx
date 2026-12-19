/**
 * PrepaymentManagerPanel.duplicateCheck.test.tsx — #3559 item 1: Prepay Credits shows the database's duplicate-check
 * warning, and Record Anyway resends the same request with the token. A refusal is no success, never retires the key.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { buildInMemoryQuery } from '../../test-utils/inMemoryQuery';

type Row = Record<string, unknown>;

const H = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  toast: vi.fn(),
  rpc: vi.fn(),
  captureException: vi.fn(),
  resetKey: vi.fn(),
  logActivity: vi.fn(),
}));

vi.mock('../../lib/db', async () => {
  const actual = await vi.importActual<typeof import('../../lib/db')>('../../lib/db');
  return {
    ...actual,
    supabase: {
      from: (table: string) => buildInMemoryQuery(H.tables[table] ?? []),
      rpc: H.rpc,
      auth: { getUser: () => Promise.resolve({ data: { user: { id: 'user-1' } } }) },
    },
  };
});
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ role: 'admin', profile: { id: 'user-1', role: 'admin' } }) }));
vi.mock('../ui/Toast', () => ({ useToast: () => ({ toast: H.toast }) }));
vi.mock('../../lib/sentry', () => ({ Sentry: { captureException: H.captureException } }));
vi.mock('../../lib/activityLogger', () => ({ logActivity: H.logActivity }));
vi.mock('../../hooks/useIdempotencyKey', () => ({ useIdempotencyKey: () => ({ getKey: () => 'idem-1', resetKey: H.resetKey }) }));

// The picker's own search is covered elsewhere: here choosing the customer is one click.
vi.mock('../customers/CustomerSearchPicker', () => ({
  default: ({ onSelect }: { onSelect: (c: { id: string; farm_name: string }) => void }) => (
    <button type="button" onClick={() => onSelect({ id: 'c1', farm_name: 'Alpha Farm' })}>Pick Alpha</button>
  ),
}));

import PrepaymentManagerPanel from './PrepaymentManagerPanel';

const match = { kind: 'prepay_check', payment_date: '2026-10-05', total_cents: 30000, matched_number: '4521', shown_number: '4521', shown_differs: false };
const refusal = (details: string = JSON.stringify({ kind: 'prepay_check', payment_date: '2026-10-05', match_count: 1, matches: [match], match_token: 'tok-9' })) => ({
  data: null,
  error: { code: 'P0001', message: 'DUPLICATE_CHECK_RECEIPT: this customer already has a receipt with the same check number and amount', details },
});
const saved = { data: { success: true, credit_ids: ['k1'], total_cents: 30000, split_count: 1 }, error: null };
const splitCalls = () => H.rpc.mock.calls.filter(([name]) => name === 'create_prepay_check_splits');

beforeEach(() => {
  vi.clearAllMocks();
  H.tables = {
    customers: [{ id: 'c1', farm_name: 'Alpha Farm', is_active: true, prepay_balance_cents: 0 }],
    invoices: [],
    prepay_credits: [],
    app_settings: [{ setting_key: 'prepay_bucket_labels', setting_value: JSON.stringify(['Seed']) }],
  };
  H.rpc.mockImplementation((_name: string, args: Record<string, unknown>) => Promise.resolve(args.p_confirm_duplicate_token ? saved : refusal()));
});
afterEach(cleanup);

async function submitCheck() {
  render(<MemoryRouter><PrepaymentManagerPanel /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: /New Check/ }));
  const dialog = await screen.findByRole('dialog', { name: /New Check/ });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Pick Alpha' }));
  fireEvent.change(screen.getByLabelText('Check # *'), { target: { value: '4521' } });
  fireEvent.change(screen.getByLabelText('Total Amount *'), { target: { value: '300.00' } });
  await waitFor(() => expect(screen.getByRole('option', { name: 'Seed' })).toBeInTheDocument());
  fireEvent.change(screen.getByRole('combobox', { name: '' }), { target: { value: 'Seed' } });
  fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '300.00' } });
  fireEvent.click(screen.getByRole('button', { name: /Save/ }));
}

describe('Prepay Credits: the database duplicate-check warning (#3559)', () => {
  it('shows the warning on a refusal with no success text, no close and no key reset; Record Anyway resends the same key with the token (P20)', async () => {
    await submitCheck();
    await screen.findByText('Possible Duplicate Payment');
    expect(screen.getByText(/already has a receipt with this check number and amount/)).toBeInTheDocument();
    expect(splitCalls()).toHaveLength(1);
    expect(H.toast).not.toHaveBeenCalled();
    expect(H.resetKey).not.toHaveBeenCalled();
    expect(H.captureException).not.toHaveBeenCalled();
    expect(H.logActivity).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Record Anyway/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Confirm Record Anyway/ }));
    await waitFor(() => expect(splitCalls()).toHaveLength(2));
    expect(splitCalls()[1][1]).toMatchObject({
      p_customer_id: 'c1', p_reference_number: '4521', p_expected_total_cents: 30000, p_idempotency_key: 'idem-1', p_confirm_duplicate_token: 'tok-9',
    });
    expect(splitCalls()[1][1].p_splits).toEqual(splitCalls()[0][1].p_splits);
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('success', 'Check #4521 split into 1 bucket(s)'));
    expect(H.resetKey).toHaveBeenCalledTimes(1);
  });

  it('editing a refused check asks again and only confirms the new request with its own token', async () => {
    H.rpc.mockImplementation((_name: string, args: Row) => Promise.resolve(
      args.p_confirm_duplicate_token === 'fresh' ? saved
        : refusal(JSON.stringify({ matches: [match], match_count: 1, match_token: args.p_reference_number === '4521' ? 'old' : 'fresh' }))));
    await submitCheck();
    await screen.findByText('Possible Duplicate Payment');
    fireEvent.click(screen.getByRole('button', { name: /^Cancel/ }));
    fireEvent.change(await screen.findByLabelText('Check # *'), { target: { value: '#4521' } });
    fireEvent.click(screen.getByRole('button', { name: /Save/ }));
    await screen.findByText('Possible Duplicate Payment');
    expect(splitCalls()[1][1].p_confirm_duplicate_token).toBeUndefined();
    expect(splitCalls()[1][1].p_reference_number).toBe('#4521');
    fireEvent.click(screen.getByRole('button', { name: /^Record Anyway/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Confirm Record Anyway/ }));
    await waitFor(() => expect(splitCalls()).toHaveLength(3));
    expect(splitCalls()[2][1]).toEqual({ ...splitCalls()[1][1], p_confirm_duplicate_token: 'fresh' });
    await waitFor(() => expect(H.resetKey).toHaveBeenCalledTimes(1));
  });

  it('a refusal with a missing or malformed detail is a plain message with no Record Anyway (P32)', async () => {
    H.rpc.mockImplementation(() => Promise.resolve(refusal('garbage')));
    await submitCheck();
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('error', expect.stringContaining('already has a receipt with this check number and amount')));
    expect(screen.queryByText('Possible Duplicate Payment')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Record Anyway/ })).not.toBeInTheDocument();
    expect(H.resetKey).not.toHaveBeenCalled();
    expect(H.captureException).not.toHaveBeenCalled();
    expect(splitCalls()).toHaveLength(1);
  });

  it('closing the form during the save ends it: a duplicate reply that lands after the form was closed and reopened opens no warning, only a not-saved message', async () => {
    let finish: (value: unknown) => void = () => undefined;
    H.rpc.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await submitCheck();
    await waitFor(() => expect(splitCalls()).toHaveLength(1));
    const dialog = screen.getByRole('dialog', { name: /New Check/ });
    fireEvent.click(within(dialog).getByRole('button', { name: /^Cancel/ }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /New Check/ })).not.toBeInTheDocument());
    fireEvent.click(await screen.findByRole('button', { name: /New Check/ }));
    await screen.findByRole('dialog', { name: /New Check/ });

    await act(async () => { finish(refusal()); await Promise.resolve(); });
    expect(screen.queryByText('Possible Duplicate Payment')).not.toBeInTheDocument();
    expect(splitCalls()).toHaveLength(1);
    expect(H.toast).toHaveBeenCalledWith('error', expect.stringMatching(/^The payment you closed was not saved/));
  });

  it('the fields lock while a save is in flight (Record Anyway resends only what is on screen); Cancel stays usable', async () => {
    let finish: (value: unknown) => void = () => undefined;
    H.rpc.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await submitCheck();
    await waitFor(() => expect(splitCalls()).toHaveLength(1));
    await waitFor(() => expect(screen.getByLabelText('Check # *')).toBeDisabled());
    expect(screen.getByLabelText('Total Amount *')).toBeDisabled();
    expect(screen.getByPlaceholderText('0.00')).toBeDisabled();
    expect(within(screen.getByRole('dialog', { name: /New Check/ })).getByRole('button', { name: /^Cancel/ })).toBeEnabled();
    await act(async () => { finish(refusal()); await Promise.resolve(); });
    await screen.findByText('Possible Duplicate Payment');
  });

  it('Cancel on the warning saves nothing', async () => {
    await submitCheck();
    await screen.findByText('Possible Duplicate Payment');
    fireEvent.click(screen.getByRole('button', { name: /^Cancel/ }));
    await waitFor(() => expect(screen.queryByText('Possible Duplicate Payment')).not.toBeInTheDocument());
    expect(splitCalls()).toHaveLength(1);
    expect(H.toast).not.toHaveBeenCalled();
  });
});
