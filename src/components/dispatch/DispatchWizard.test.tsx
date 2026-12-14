import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import DispatchWizard from './DispatchWizard';

const rpc = vi.fn();
const read = vi.fn();
const toast = vi.fn();
vi.mock('../../lib/db', async (original) => ({
  ...await original<typeof import('../../lib/db')>(),
  supabase: {
    rpc: (...args: unknown[]) => rpc(...args),
    from: () => ({ select: () => ({ eq: () => ({ in: () => ({ abortSignal: read }) }) }) }),
  },
}));
vi.mock('../ui/Toast', () => ({ useToast: () => ({ toast }) }));
vi.mock('../../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));

const locations = ['North', 'South'].map((fieldName) => ({
  jobFieldId: fieldName, fieldName, jobId: 'j', jobNumber: '1', customerName: 'Farm', acres: 10,
}));
function finish(order: string[]) {
  for (const name of order) fireEvent.click(screen.getByRole('checkbox', { name: new RegExp(name) }));
  fireEvent.click(screen.getByText('Next: Assign'));
  fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: 'crew:c' } });
  fireEvent.click(screen.getByText('Apply to all'));
  fireEvent.click(screen.getByText('Next: Finish'));
  fireEvent.click(screen.getByRole('button', { name: 'Finish Dispatching' }));
}

const onClose = vi.fn();
const onDispatched = vi.fn();
const wizard = (open: boolean, choices = locations, filtered = false) => <DispatchWizard open={open} locations={choices} filtered={filtered} onClose={onClose}
  onDispatched={onDispatched} applicators={[]} crews={[{ id: 'c', name: 'Crew' }]} performedBy="admin" isAdmin />;
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks(); });

it('lets a slow dispatch finish even after the dispatcher can leave', async () => {
  vi.useFakeTimers();
  let reply!: (result: unknown) => void;
  rpc.mockReset().mockReturnValueOnce(new Promise((resolve) => { reply = resolve; }));
  render(wizard(true));
  finish(['North']);
  act(() => vi.advanceTimersByTime(31_000));
  expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Finish Dispatching' })).toBeDisabled();
  await act(async () => reply({ data: { dispatched: 1 } }));
  expect(onDispatched).toHaveBeenCalledOnce();
});

it('reports a confirmed slow save to the parent while still closed', async () => {
  vi.useFakeTimers();
  let reply!: (result: unknown) => void;
  rpc.mockReset().mockReturnValueOnce(new Promise((resolve) => { reply = resolve; }));
  const view = render(wizard(true));
  finish(['North']);
  act(() => vi.advanceTimersByTime(31_000));
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  view.rerender(wizard(false));
  await act(async () => reply({ data: { dispatched: 1 } }));
  expect(onDispatched).toHaveBeenCalledWith(rpc.mock.calls[0][1].p_assignments);
  expect(onClose).toHaveBeenCalledOnce();
  view.rerender(wizard(true));
  rpc.mockReturnValueOnce(new Promise((resolve) => { reply = resolve; }));
  finish(['North', 'South']);
  expect(rpc).toHaveBeenCalledTimes(2);
  await act(async () => reply({ data: { dispatched: 2 } }));
});

it('reports a slow failure and refreshes while the wizard remains closed', async () => {
  vi.useFakeTimers();
  let reply!: (result: unknown) => void;
  rpc.mockReset().mockReturnValueOnce(new Promise((resolve) => { reply = resolve; }));
  const view = render(wizard(true));
  finish(['North']);
  act(() => vi.advanceTimersByTime(31_000));
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  view.rerender(wizard(false));
  await act(async () => reply({ error: { message: 'LICENSE_EXPIRED' } }));
  expect(toast).toHaveBeenCalledWith('error', expect.stringContaining('license'));
  expect(onDispatched).toHaveBeenCalledWith([]);
  expect(onClose).toHaveBeenCalledOnce();
});

it.each(['success', 'license error'])('ignores a late %s after an external close and reopen (#3719)', async (outcome) => {
  let reply!: (result: unknown) => void;
  rpc.mockReset().mockReturnValueOnce(new Promise((resolve) => { reply = resolve; }))
    .mockResolvedValueOnce({ data: { dispatched: 2 }, error: null });
  const view = render(wizard(true));
  finish(['North', 'South']);
  expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Close dispatch wizard' })).toBeDisabled();
  view.rerender(wizard(false));
  view.rerender(wizard(true));
  const north = screen.getByRole('checkbox', { name: /North/ });
  fireEvent.click(north);
  await act(async () => reply(outcome === 'success'
    ? { data: { dispatched: 2 }, error: null } : { error: { message: 'LICENSE_EXPIRED' } }));
  expect(onClose).not.toHaveBeenCalled();
  expect(onDispatched).not.toHaveBeenCalled();
  expect(screen.queryByText('Applicator License Expired')).not.toBeInTheDocument();
  expect(north).toBeChecked();
  if (outcome === 'success') {
    read.mockResolvedValueOnce({ data: rpc.mock.calls[0][1].p_assignments, error: null });
    fireEvent.click(north);
    finish(['South', 'North']);
    await screen.findByRole('checkbox', { name: /North/ });
    expect(rpc.mock.calls[1]).toEqual(rpc.mock.calls[0]);
    expect(onDispatched).toHaveBeenCalledOnce();
  } else {
    fireEvent.click(north);
    finish(['North']);
    await waitFor(() => expect(onDispatched).toHaveBeenCalledOnce());
    expect(rpc).toHaveBeenCalledTimes(2);
  }
});

it.each(['changed', 'unreadable'])('refreshes without claiming a replayed assignment that is %s', async (state) => {
  rpc.mockReset().mockRejectedValueOnce(new TypeError('lost reply')).mockResolvedValueOnce({ data: { dispatched: 1 } });
  read.mockResolvedValueOnce({ data: [], error: state === 'changed' ? null : new Error('offline') });
  render(wizard(true));
  finish(['North']);
  const retry = screen.getByRole('button', { name: 'Finish Dispatching' });
  await waitFor(() => expect(retry).toBeEnabled());
  fireEvent.click(retry);
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(toast).toHaveBeenCalledWith('info', expect.stringContaining(state === 'changed' ? 'assignments have changed' : 'could not be checked'));
  expect(onDispatched).toHaveBeenCalledWith(state === 'changed' ? [] : rpc.mock.calls[0][1].p_assignments);
});

it('holds a changed dispatch that overlaps a lost reply but allows unrelated locations', async () => {
  rpc.mockReset().mockRejectedValueOnce(new TypeError('lost reply')).mockResolvedValueOnce({ data: { dispatched: 1 } });
  const view = render(wizard(true));
  finish(['North']);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled());
  view.rerender(wizard(false));
  view.rerender(wizard(true));
  finish(['North', 'South']);
  expect(rpc).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Restore assignments' }));
  expect(screen.getByText('1 location selected')).toBeVisible();
  expect(rpc).toHaveBeenCalledTimes(1);
  view.rerender(wizard(false));
  view.rerender(wizard(true));
  finish(['South']);
  await waitFor(() => expect(onDispatched).toHaveBeenCalledOnce());
  expect(rpc.mock.calls[1][1].p_idempotency_key).not.toBe(rpc.mock.calls[0][1].p_idempotency_key);
});

it.each([
  { code: 'PGRST301', message: 'expired' },
  { code: 'P0001', message: 'INSUFFICIENT_ROLE' },
  { code: 'P0001', message: 'IDEMPOTENCY_CONCURRENT_REPLAY_RETRY' },
])('preserves a lost request through $message and board filters', async (error) => {
  rpc.mockReset().mockRejectedValueOnce(new TypeError('lost reply'))
    .mockResolvedValueOnce({ error });
  const view = render(wizard(true));
  finish(['North', 'South']);
  const retry = screen.getByRole('button', { name: 'Finish Dispatching' });
  await waitFor(() => expect(retry).toBeEnabled());
  fireEvent.click(retry);
  await waitFor(() => expect(retry).toBeEnabled());
  view.rerender(wizard(false));
  view.rerender(wizard(true, locations.slice(0, 1), true));
  finish(['North']);
  expect(rpc).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('button', { name: 'Clear attempt' })).not.toBeInTheDocument();
  expect(toast).toHaveBeenCalledWith('error', expect.stringContaining('filters'));
});

it('can retire a lost request when a location is gone without sending another notice', async () => {
  rpc.mockReset().mockRejectedValueOnce(new TypeError('lost reply')).mockResolvedValueOnce({ data: { dispatched: 1 } });
  const view = render(wizard(true));
  finish(['North', 'South']);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled());
  view.rerender(wizard(false));
  view.rerender(wizard(true, locations.slice(0, 1)));
  finish(['North']);
  fireEvent.click(screen.getByRole('button', { name: 'Clear attempt' }));
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(onDispatched).toHaveBeenCalledWith([]);
  view.rerender(wizard(false));
  view.rerender(wizard(true));
  finish(['North']);
  await waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
});

it('releases the location after the server rejects the original crew on retry', async () => {
  rpc.mockReset().mockRejectedValueOnce(new TypeError('lost reply'))
    .mockResolvedValueOnce({ error: { code: 'P0001', message: 'INVALID_CREW: inactive' } })
    .mockResolvedValueOnce({ data: { dispatched: 2 } });
  const view = render(wizard(true));
  finish(['North']);
  const retry = screen.getByRole('button', { name: 'Finish Dispatching' });
  await waitFor(() => expect(retry).toBeEnabled());
  expect(toast).toHaveBeenLastCalledWith('error', expect.stringContaining('could not be confirmed'));
  fireEvent.click(retry);
  await waitFor(() => expect(retry).toBeEnabled());
  expect(toast).toHaveBeenLastCalledWith('error', expect.stringContaining('Dispatch failed. Check'));
  view.rerender(wizard(false));
  view.rerender(wizard(true));
  finish(['North', 'South']);
  await waitFor(() => expect(rpc).toHaveBeenCalledTimes(3));
});

it.each(['wall', 'elapsed'])('requires confirmation again for a lost override and checks %s time for expiry', async (clock) => {
  rpc.mockReset().mockResolvedValueOnce({ error: { message: 'LICENSE_EXPIRED' } })
    .mockRejectedValue(new TypeError('lost reply'));
  const view = render(wizard(true));
  finish(['North']);
  const confirm = async () => fireEvent.click(await screen.findByRole('button', { name: 'Dispatch Anyway' }));
  await confirm();
  const retry = screen.getByRole('button', { name: 'Finish Dispatching' });
  await waitFor(() => expect(retry).toBeEnabled());
  fireEvent.click(retry);
  await confirm();
  await waitFor(() => expect(retry).toBeEnabled());
  expect(rpc.mock.calls[2]).toEqual(rpc.mock.calls[1]);
  expect(rpc.mock.calls[1][1].p_license_override).toBe(true);
  expect(rpc.mock.calls[1][1].p_idempotency_key).not.toBe(rpc.mock.calls[0][1].p_idempotency_key);
  if (clock === 'wall') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86_340_000);
  else vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 86_400_000);
  fireEvent.click(retry);
  fireEvent.click(await screen.findByRole('button', { name: 'Clear attempt' }));
  expect(rpc).toHaveBeenCalledTimes(3);
  view.rerender(wizard(false));
  view.rerender(wizard(true));
  finish(['North']);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled());
  expect(rpc.mock.calls[3][1].p_license_override).toBe(false);
  expect(rpc.mock.calls[3][1].p_idempotency_key).not.toBe(rpc.mock.calls[2][1].p_idempotency_key);
});
