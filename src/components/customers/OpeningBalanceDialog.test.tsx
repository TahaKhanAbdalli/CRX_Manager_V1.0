import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

// M14 dialog (Mason's #3146 review, MED 1/4/5): a signed amount never reaches the database; a lost reply resends with
// the same retry key; "already recorded" is said aloud and moves focus to the tick.
const { rpcSpy, toastSpy, auth } = vi.hoisted(() => ({ rpcSpy: vi.fn(), toastSpy: vi.fn(), auth: { profile: { id: 'admin-1', role: 'admin' } } }));
vi.mock('../ui/Toast', () => ({ useToast: () => ({ toast: toastSpy }) }));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('../../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));
vi.mock('../../lib/m9Reversals', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/m9Reversals')>()),
  loadClosedPeriods: () => Promise.resolve([]),
}));
vi.mock('../../lib/db', async (importOriginal) => {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'or', 'not', 'gt', 'in', 'is', 'order', 'limit']) chain[m] = () => chain;
  chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve);
  return { ...(await importOriginal<typeof import('../../lib/db')>()), supabase: { rpc: rpcSpy, from: () => chain } };
});

import OpeningBalanceDialog from './OpeningBalanceDialog';
import { todayInBusinessTz } from '../../lib/dateUtils';

type Existing = Parameters<typeof OpeningBalanceDialog>[0]['existing'];
type ExistingState = Parameters<typeof OpeningBalanceDialog>[0]['existingState'];
function renderDialog(existing: Existing = [], firstState: ExistingState = 'ready') {
  const onRecorded = vi.fn();
  const onClose = vi.fn();
  const ui = (existingState: ExistingState) => (
    <MemoryRouter>
      <OpeningBalanceDialog open onClose={onClose} onRecorded={onRecorded} customerId="c1" farmName="Cedar Bend" existing={existing} existingState={existingState} />
    </MemoryRouter>
  );
  const { rerender } = render(ui(firstState));
  return { onRecorded, onClose, rerender: (state: ExistingState = 'ready') => rerender(ui(state)) };
}
const saved = (invoice_number: string, amount_cents: number) => ({ kind: 'owed', customer_id: 'c1', amount_cents, as_of: todayInBusinessTz(), invoice_id: 'i-1', invoice_number });
const amount = () => screen.getByLabelText(/Amount owed/);
const recordButton = () => screen.getByRole('button', { name: /Record/ });

describe('OpeningBalanceDialog', () => {
  beforeEach(() => { rpcSpy.mockReset(); toastSpy.mockReset(); auth.profile = { id: 'admin-1', role: 'admin' }; });

  it('refuses a pasted minus sign or brackets on the field and sends nothing', async () => {
    renderDialog();
    for (const typed of ['-1,250.00', '(1,250.00)']) {
      fireEvent.change(amount(), { target: { value: typed } });
      fireEvent.click(recordButton());
      expect(await screen.findByText(/without a minus sign or brackets/)).toBeInTheDocument();
    }
    fireEvent.change(amount(), { target: { value: '1e5' } });
    expect(await screen.findByText('Enter a plain dollar amount, such as 1,250.00.')).toBeInTheDocument();
    expect(rpcSpy).not.toHaveBeenCalled();
  });

  it('a lost reply locks the form; Record again resends the same retry key', async () => {
    rpcSpy.mockResolvedValueOnce({ data: null, error: { message: 'connection reset' } })
      .mockResolvedValueOnce({ data: saved('INV-9', 125000), error: null });
    const { onRecorded } = renderDialog();
    fireEvent.change(amount(), { target: { value: '1,250.00' } });
    fireEvent.click(recordButton());
    expect(await screen.findByText(/may or may not have saved/)).toBeInTheDocument();
    expect(amount()).toBeDisabled();
    fireEvent.click(recordButton());
    await waitFor(() => expect(onRecorded).toHaveBeenCalled());
    expect(rpcSpy).toHaveBeenCalledTimes(2);
    const [first, second] = rpcSpy.mock.calls.map((c) => c[1]);
    expect(first.p_amount_cents).toBe(125000);
    expect(second.p_idempotency_key).toBe(first.p_idempotency_key);
  });

  it('says "already recorded" in a live region, moves focus to the tick, and a ticked second one gets a new key', async () => {
    rpcSpy.mockResolvedValueOnce({ data: null, error: { message: 'OPENING_BALANCE_DUPLICATE: same balance' } })
      .mockResolvedValueOnce({ data: saved('INV-10', 80000), error: null });
    renderDialog();
    fireEvent.change(amount(), { target: { value: '800' } });
    fireEvent.click(recordButton());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Nothing was saved. The same opening balance is already recorded.');
    const tick = screen.getByRole('checkbox');
    await waitFor(() => expect(tick).toHaveFocus());
    expect(recordButton()).toBeDisabled();
    fireEvent.click(tick);
    fireEvent.click(recordButton());
    await waitFor(() => expect(rpcSpy).toHaveBeenCalledTimes(2));
    const [first, second] = rpcSpy.mock.calls.map((c) => c[1]);
    expect(second.p_allow_duplicate).toBe(true);
    expect(second.p_idempotency_key).not.toBe(first.p_idempotency_key);
  });

  it('a sign-in refusal on the retry keeps an unknown save locked: it says nothing about the first press (Sol r8 H1)', async () => {
    rpcSpy.mockResolvedValueOnce({ data: null, error: { message: 'connection reset' } })
      .mockResolvedValueOnce({ data: null, error: { message: 'AUTH_REQUIRED' } });
    renderDialog();
    fireEvent.change(amount(), { target: { value: '800' } });
    fireEvent.click(recordButton());
    expect(await screen.findByText(/may or may not have saved/)).toBeInTheDocument();
    fireEvent.click(recordButton());
    expect(await screen.findByText(/Your earlier press may have saved/)).toBeInTheDocument();
    expect(amount()).toBeDisabled();
    expect(rpcSpy.mock.calls[1][1].p_idempotency_key).toBe(rpcSpy.mock.calls[0][1].p_idempotency_key);
  });

  it('a reply that does not name the saved entry is not taken as saved (Sol r8 MED)', async () => {
    rpcSpy.mockResolvedValueOnce({ data: { invoice_number: 'INV-1' }, error: null });
    const { onRecorded } = renderDialog();
    fireEvent.change(amount(), { target: { value: '800' } });
    fireEvent.click(recordButton());
    expect(await screen.findByText(/may or may not have saved/)).toBeInTheDocument();
    expect(onRecorded).not.toHaveBeenCalled();
    expect(amount()).toBeDisabled();
  });

  it('the earlier entry: its invoice is a link except while a save owns the dialog; a credit is fixed in Prepayment Manager (Sol r8)', async () => {
    const owed = { kind: 'owed' as const, cents: 80000, day: '2026-12-01', enteredBy: null, invoiceId: 'i-0', invoiceNumber: 'INV-0', active: true };
    let finish: (v: unknown) => void = () => {};
    rpcSpy.mockReturnValueOnce(new Promise((res) => { finish = res; }));
    renderDialog([owed]);
    expect(screen.getByRole('link', { name: 'INV-0' })).toBeInTheDocument();
    expect(screen.getByText(/A wrong one is fixed on its invoice/)).toBeInTheDocument();
    fireEvent.change(amount(), { target: { value: '50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add another opening balance' }));
    await waitFor(() => expect(screen.queryByRole('link', { name: 'INV-0' })).toBeNull());
    expect(screen.getByText('INV-0')).toBeInTheDocument();
    finish({ data: saved('INV-1', 5000), error: null });
  });

  it('while the earlier balances load, Record says it is checking; once read it is a plain, enabled Record (Test 1, M14)', () => {
    const { rerender } = renderDialog([], 'loading');
    const waiting = screen.getByRole('button', { name: /Checking earlier balances/ });
    expect(waiting).toBeDisabled();
    expect(waiting.querySelector('.animate-spin')).not.toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Checking earlier opening balances. Record opens when done.');
    rerender('ready');
    const record = screen.getByRole('button', { name: 'Record opening balance' });
    expect(record).toBeEnabled();
    expect(record.querySelector('.animate-spin')).toBeNull();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('an earlier credit points to Prepayment Manager', () => {
    renderDialog([{ kind: 'credit', cents: 15000, day: '2026-12-01', enteredBy: null, creditId: 'p-0', active: true }]);
    expect(screen.getByText(/A wrong one is fixed in Prepayment Manager/)).toBeInTheDocument();
  });

  it('another admin signing in starts the dialog afresh; the first admin\'s late reply never acts on it (Sol r9 H1)', async () => {
    rpcSpy.mockResolvedValueOnce({ data: null, error: { message: 'connection reset' } });
    let late: (v: unknown) => void = () => {};
    rpcSpy.mockReturnValueOnce(new Promise((res) => { late = res; }));
    const { onRecorded, onClose, rerender } = renderDialog();
    fireEvent.change(amount(), { target: { value: '800' } });
    fireEvent.click(recordButton());
    expect(await screen.findByText(/may or may not have saved/)).toBeInTheDocument();
    fireEvent.click(recordButton()); // A's retry, still out when B signs in
    auth.profile = { id: 'admin-2', role: 'admin' };
    rerender();
    expect(screen.queryByText(/may or may not have saved/)).toBeNull();
    expect(amount()).toBeEnabled();
    expect(amount()).toHaveValue('');
    late({ data: saved('INV-1', 80000), error: null });
    await new Promise((r) => setTimeout(r, 20));
    expect(onRecorded).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('"already recorded" names the matching entry, not just the latest one (Sol r9 MED)', async () => {
    const today = todayInBusinessTz();
    const match = { kind: 'owed' as const, cents: 80000, day: today, enteredBy: null, invoiceId: 'i-8', invoiceNumber: 'INV-8', active: true };
    const newer = { kind: 'owed' as const, cents: 30000, day: today, enteredBy: null, invoiceId: 'i-3', invoiceNumber: 'INV-3', active: true };
    rpcSpy.mockResolvedValueOnce({ data: null, error: { message: 'OPENING_BALANCE_DUPLICATE: same balance' } });
    renderDialog([newer, match]);
    expect(screen.getByRole('link', { name: 'INV-3' })).toBeInTheDocument();
    fireEvent.change(amount(), { target: { value: '800' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add another opening balance' }));
    expect(await screen.findByRole('link', { name: 'INV-8' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'INV-3' })).toBeNull();
  });
});
