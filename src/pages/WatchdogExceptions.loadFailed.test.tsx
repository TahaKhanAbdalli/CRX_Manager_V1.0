import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const H = vi.hoisted(() => ({ reply: vi.fn(), flagReply: vi.fn(), calls: 0 }));

vi.mock('../lib/db', async () => {
  const actual = await vi.importActual<typeof import('../lib/db')>('../lib/db');
  return {
    ...actual,
    supabaseUntyped: {
      // The read is paged (rpc → order → range): resolve the mocked reply with a count.
      rpc: (name: string, params: { p_include_dismissed?: boolean }) => {
        if (name === 'get_watchdog_flags') H.calls += 1;
        const q: Record<string, unknown> = {
          eq: (column: string, value: string) => H.flagReply(name, params, column, value),
          order: () => q,
          range: () => q,
          then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
            Promise.resolve(H.reply(name, params)).then((x: { data: unknown }) => resolve({ ...x, count: Array.isArray(x.data) ? x.data.length : null }), reject),
        };
        return q;
      },
    },
  };
});
vi.mock('../lib/sentry', () => ({ Sentry: { captureException: vi.fn(), captureMessage: vi.fn() } }));
vi.mock('../lib/activityLogger', () => ({ logActivity: vi.fn() }));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ profile: { id: 'user-1', role: 'admin' } }) }));

import WatchdogExceptions from './WatchdogExceptions';
import { logActivity } from '../lib/activityLogger';

beforeEach(() => {
  cleanup();
  H.calls = 0;
  H.reply.mockReset();
  H.flagReply.mockReset();
  vi.mocked(logActivity).mockClear();
});

const activeFlag = {
  id: 'flag-1', flag_type: 'acre_divergence', message: 'Acreage mismatch',
  created_at: '2026-12-01T12:00:00Z', is_dismissed: false,
};
const otherFlag = { ...activeFlag, id: 'flag-2', message: 'Another acreage mismatch' };
const dismissedFlag = { ...activeFlag, is_dismissed: true, dismissed_by: 'user-1', resolution: 'looks_fine' };

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise(resolvePromise => { resolve = resolvePromise; });
  return { promise, resolve };
}

async function openDismissal(flag = activeFlag) {
  const message = await screen.findByText(flag.message);
  const row = message.parentElement!.parentElement!;
  fireEvent.click(within(row).getByRole('button', { name: 'Dismiss' }));
  return within(row);
}

describe('WatchdogExceptions dismissal recovery', () => {
  it('shows a server rejection on the affected row without reloading it', async () => {
    H.reply.mockImplementation((name) => name === 'dismiss_watchdog_flag'
      ? { data: null, error: { code: 'P0001', message: 'WATCHDOG_ACCESS_DENIED' } }
      : { data: [activeFlag, otherFlag], error: null });
    render(<WatchdogExceptions />);
    const row = await openDismissal();
    fireEvent.click(row.getByRole('button', { name: 'Looks fine' }));

    expect(await row.findByRole('alert')).toHaveTextContent('Could not dismiss this flag. Try again.');
    expect(row.getByRole('button', { name: 'Looks fine' })).toBeEnabled();
    expect(H.flagReply).not.toHaveBeenCalled();
  });

  it('reloads the affected flag and keeps one key per flag across retries', async () => {
    H.reply.mockImplementation((name) => name === 'dismiss_watchdog_flag'
      ? { data: null, error: { code: 'ETIMEDOUT', message: 'Timed out' } }
      : { data: [activeFlag, otherFlag], error: null });
    H.flagReply.mockImplementation((_name, _params, _column, flagId) => ({
      data: [flagId === activeFlag.id ? activeFlag : otherFlag], error: null,
    }));
    render(<WatchdogExceptions />);
    const row = await openDismissal();

    for (const choice of ['Looks fine', 'Needs fix', 'Looks fine']) {
      fireEvent.click(row.getByRole('button', { name: choice }));
      await row.findByText('Could not confirm the dismissal. Try again.');
      expect(row.getByRole('button', { name: choice })).toBeEnabled();
    }
    const otherRow = await openDismissal(otherFlag);
    fireEvent.click(otherRow.getByRole('button', { name: 'Looks fine' }));
    await otherRow.findByText('Could not confirm the dismissal. Try again.');

    expect(H.flagReply.mock.calls.map(([, , , id]) => id)).toEqual([activeFlag.id, activeFlag.id, activeFlag.id, otherFlag.id]);
    expect(H.calls).toBe(5); // One list load and four reads by flag ID.

    const attempts = H.reply.mock.calls.filter(([name]) => name === 'dismiss_watchdog_flag').map(([, params]) => params);
    expect(attempts.map(params => params.p_resolution)).toEqual(['looks_fine', 'needs_fix', 'looks_fine', 'looks_fine']);
    expect(attempts[0].p_idempotency_key).toBeTruthy();
    expect(attempts[1].p_idempotency_key).toBe(attempts[0].p_idempotency_key);
    expect(attempts[2].p_idempotency_key).toBe(attempts[0].p_idempotency_key);
    expect(attempts[3].p_idempotency_key).not.toBe(attempts[0].p_idempotency_key);
  });

  it.each([false, true])('reconciles a saved dismissal when the response is lost (show dismissed: %s)', async (showDismissed) => {
    H.reply.mockImplementation((name) => name === 'dismiss_watchdog_flag'
      ? Promise.reject(new TypeError('Failed to fetch'))
      : { data: [activeFlag, otherFlag], error: null });
    H.flagReply.mockResolvedValue({ data: [dismissedFlag], error: null });
    render(<WatchdogExceptions />);
    if (showDismissed) fireEvent.click(screen.getByRole('checkbox', { name: 'Show dismissed' }));
    const row = await openDismissal();
    fireEvent.click(row.getByRole('button', { name: 'Looks fine' }));

    await waitFor(() => expect(row.queryByRole('button', { name: 'Looks fine' })).not.toBeInTheDocument());
    expect(H.flagReply).toHaveBeenCalledWith('get_watchdog_flags', expect.objectContaining({ p_include_dismissed: true }), 'id', activeFlag.id);
    if (showDismissed) {
      expect(row.getByText('Looks fine', { ignore: 'button, button *' })).toBeInTheDocument();
    } else {
      expect(screen.queryByText(activeFlag.message)).not.toBeInTheDocument();
    }
    expect(screen.getByText(otherFlag.message)).toBeInTheDocument();
    expect(logActivity).toHaveBeenCalledExactlyOnceWith({
      event: 'watchdog_flag_dismissed',
      description: 'Watchdog flag dismissed as "looks_fine": Acreage mismatch',
      performedBy: 'user-1',
      entityType: 'watchdog_flag',
      entityId: activeFlag.id,
    });
  });

  it('keeps the key when the recheck fails and reloads on a different-choice refusal', async () => {
    const recheck = deferred();
    const reload = deferred();
    H.reply
      .mockResolvedValueOnce({ data: [activeFlag], error: null })
      .mockResolvedValueOnce({ data: null, error: { code: '', message: 'Failed to fetch' } })
      .mockResolvedValueOnce({ data: null, error: { code: '22023', message: 'IDEMPOTENCY_INTENT_MISMATCH' } })
      .mockReturnValueOnce(reload.promise);
    H.flagReply.mockReturnValueOnce(recheck.promise);
    render(<WatchdogExceptions />);
    const row = await openDismissal();
    fireEvent.click(row.getByRole('button', { name: 'Looks fine' }));

    expect(await row.findByRole('status')).toHaveTextContent('Checking whether the dismissal was saved…');
    expect(row.queryByRole('alert')).not.toBeInTheDocument();
    recheck.resolve({ data: null, error: { message: 'Failed to fetch' } });
    expect(await row.findByText('Could not check whether the dismissal was saved. Check your connection and try again.')).toBeInTheDocument();
    fireEvent.click(row.getByRole('button', { name: 'Needs fix' }));

    expect(await row.findByRole('alert')).toHaveTextContent('Your first choice may already be saved. Reloading…');
    const attempts = H.reply.mock.calls.filter(([name]) => name === 'dismiss_watchdog_flag').map(([, params]) => params);
    expect(attempts.map(params => params.p_resolution)).toEqual(['looks_fine', 'needs_fix']);
    expect(attempts[0].p_idempotency_key).toBeTruthy();
    expect(attempts[1].p_idempotency_key).toBe(attempts[0].p_idempotency_key);
    expect(H.reply.mock.calls.filter(([name]) => name === 'get_watchdog_flags')).toHaveLength(2);
    expect(H.flagReply).toHaveBeenCalledOnce();
    expect(logActivity).not.toHaveBeenCalled();

    reload.resolve({ data: [otherFlag], error: null });
    expect(await screen.findByText(otherFlag.message)).toBeInTheDocument();
    expect(screen.queryByText(activeFlag.message)).not.toBeInTheDocument();
  });

  it.each(['rejection', 'recheck'])('reloads the list and explains a missing flag found by %s', async (source) => {
    H.reply
      .mockResolvedValueOnce({ data: [activeFlag], error: null })
      .mockResolvedValueOnce({
        data: null,
        error: source === 'rejection'
          ? { code: 'P0001', message: 'WATCHDOG_FLAG_NOT_FOUND: flag flag-1 does not exist' }
          : { code: 'ETIMEDOUT', message: 'Timed out' },
      })
      .mockResolvedValueOnce({ data: [otherFlag], error: null });
    H.flagReply.mockResolvedValueOnce({ data: [], error: null });
    render(<WatchdogExceptions />);
    const row = await openDismissal();
    fireEvent.click(row.getByRole('button', { name: 'Looks fine' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('This list changed (a sweep may have re-created the flag). Review it again.');
    expect(await screen.findByText(otherFlag.message)).toBeInTheDocument();
    expect(screen.queryByText(activeFlag.message)).not.toBeInTheDocument();
    expect(H.flagReply).toHaveBeenCalledTimes(source === 'recheck' ? 1 : 0);
  });

  it('reloads the list after a recheck and ignores a late list read from before confirmation', async () => {
    const recheck = deferred();
    const staleList = deferred();
    H.reply
      .mockResolvedValueOnce({ data: [activeFlag], error: null })
      .mockResolvedValueOnce({ data: null, error: { code: 'ETIMEDOUT', message: 'Timed out' } })
      .mockReturnValueOnce(staleList.promise)
      .mockResolvedValueOnce({ data: [dismissedFlag], error: null });
    H.flagReply.mockReturnValueOnce(recheck.promise);
    render(<WatchdogExceptions />);
    const row = await openDismissal();
    fireEvent.click(row.getByRole('button', { name: 'Looks fine' }));
    await row.findByRole('status');

    fireEvent.click(screen.getByRole('checkbox', { name: 'Show dismissed' }));
    const historyArgs = expect.objectContaining({ p_include_dismissed: true });
    await waitFor(() => expect(H.reply).toHaveBeenNthCalledWith(3, 'get_watchdog_flags', historyArgs));
    recheck.resolve({ data: [dismissedFlag], error: null });
    expect(await screen.findByText('Looks fine', { ignore: 'button, button *' })).toBeInTheDocument();
    expect(H.reply).toHaveBeenNthCalledWith(4, 'get_watchdog_flags', historyArgs);

    await act(async () => {
      staleList.resolve({ data: [activeFlag], error: null });
      await staleList.promise;
    });
    expect(screen.getByText('Looks fine', { ignore: 'button, button *' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
  });
});

describe('WatchdogExceptions load failure', () => {
  it('a failed get_watchdog_flags read says so, not "No active watchdog flags.", and Try again re-reads', async () => {
    H.reply.mockResolvedValue({ data: null, error: { message: 'connection reset' } });
    render(<WatchdogExceptions />);

    expect(await screen.findByRole('alert')).toHaveTextContent('The watchdog flags could not be loaded');
    expect(screen.queryByText('No active watchdog flags.')).not.toBeInTheDocument();

    const callsBefore = H.calls;
    H.reply.mockResolvedValue({ data: [], error: null });
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }));

    expect(await screen.findByText('No active watchdog flags.')).toBeInTheDocument();
    expect(H.calls).toBeGreaterThan(callsBefore);
    expect(screen.queryByText('The watchdog flags could not be loaded')).not.toBeInTheDocument();
  });

  it('keeps the current flag list when a superseded history read finishes last', async () => {
    const history = deferred();
    H.reply.mockImplementation((_name, params) => params.p_include_dismissed ? history.promise : { data: [], error: null });
    render(<WatchdogExceptions />);
    await screen.findByText('No active watchdog flags.');

    const filter = screen.getByRole('checkbox', { name: /Show dismissed/ });
    fireEvent.click(filter);
    await waitFor(() => expect(H.reply).toHaveBeenCalledWith('get_watchdog_flags', expect.objectContaining({ p_include_dismissed: true })));
    fireEvent.click(filter);
    await screen.findByText('No active watchdog flags.');

    await act(async () => {
      history.resolve({ data: [{ id: 'old', flag_type: 'acre_divergence', message: 'Old dismissed flag', is_dismissed: true }], error: null });
      await history.promise;
    });
    expect(screen.queryByText('Old dismissed flag')).not.toBeInTheDocument();
  });

  it('says when a manual sweep fails instead of silently leaving the old flags', async () => {
    H.reply.mockImplementation((name) => name === 'refresh_watchdog_flags'
      ? { data: null, error: { message: 'connection reset' } }
      : { data: [], error: null });
    render(<WatchdogExceptions />);
    await screen.findByText('No active watchdog flags.');
    fireEvent.click(screen.getByRole('button', { name: 'Run sweep' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The watchdog sweep could not be completed');
    expect(screen.getByRole('button', { name: 'Run sweep' })).toBeEnabled();
  });
});
