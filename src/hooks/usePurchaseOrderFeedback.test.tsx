import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

const state = vi.hoisted(() => ({
  location: { key: 'first', pathname: '/purchase-orders/new', search: '' },
  toast: vi.fn(),
  sessionUser: 'user-1' as string | null,
  sessionError: false,
  sessionResolvedError: false,
  emitSession: null as null | ((event: string, session: { user: {id: string} }) => void),
}));

vi.mock('react-router-dom', () => ({ useLocation: () => state.location }));
vi.mock('../components/ui/Toast', () => ({ useToast: () => ({ toast: state.toast }) }));
vi.mock('../lib/db', () => ({
  supabase: { auth: { onAuthStateChange: (callback: typeof state.emitSession) => {
    state.emitSession = callback;
    return { data: { subscription: { unsubscribe: () => { if (state.emitSession === callback) state.emitSession = null; } } } };
  }, getSession: async () => {
    if (state.sessionResolvedError) {
      state.sessionResolvedError = false;
      return { data: { session: null }, error: new Error('temporary session lookup failure') };
    }
    if (state.sessionError) {
      state.sessionError = false;
      throw new Error('temporary session lookup failure');
    }
    return { data: { session: state.sessionUser ? { user: { id: state.sessionUser } } : null } };
  } } },
}));

import { usePurchaseOrderFeedback } from './usePurchaseOrderFeedback';

beforeEach(() => {
  state.location = { key: 'first', pathname: '/purchase-orders/new', search: '' };
  state.sessionUser = 'user-1';
  state.sessionError = false;
  state.sessionResolvedError = false;
  state.toast.mockReset();
});

describe('usePurchaseOrderFeedback', () => {
  it('shows feedback while the form is still current and the same user is signed in', async () => {
    const { result } = renderHook(() => usePurchaseOrderFeedback('user-1'));
    act(() => { result.current.notify('success', 'Purchase order saved'); });
    await waitFor(() => expect(state.toast).toHaveBeenCalledWith('success', 'Purchase order saved'));
  });

  it('removes supplier PO numbers from retained toast text', async () => {
    const { result } = renderHook(() => usePurchaseOrderFeedback('user-1'));
    act(() => { result.current.notify('error', 'PO-2026-0042 could not be submitted'); });
    await waitFor(() => expect(state.toast).toHaveBeenCalledWith('error', 'purchase order could not be submitted'));
  });

  it('treats a new history entry at the same route as the active form', () => {
    const { result, rerender } = renderHook(() => usePurchaseOrderFeedback('user-1'));
    const isCurrentAtLocation = result.current.isCurrentAtLocation;
    const isCurrentAtPath = result.current.isCurrentAtPath;
    act(() => { state.location = { key: 'second', pathname: '/purchase-orders/new', search: '' }; });
    rerender();

    expect(isCurrentAtLocation('/purchase-orders/new', '')).toBe(true);
    expect(isCurrentAtLocation('/purchase-orders/new', '?product=next')).toBe(false);
    expect(isCurrentAtPath('/purchase-orders/new')).toBe(true);
    expect(isCurrentAtPath('/purchase-orders')).toBe(false);
  });

  it('does not treat a switched account or unmounted route as current', () => {
    const { result, rerender, unmount } = renderHook(({ userId }) => usePurchaseOrderFeedback(userId), {
      initialProps: { userId: 'user-1' },
    });
    const isCurrentAtLocation = result.current.isCurrentAtLocation;
    act(() => { state.location = { key: 'second', pathname: '/purchase-orders/new', search: '' }; });
    rerender({ userId: 'user-2' });

    expect(isCurrentAtLocation('/purchase-orders/new', '')).toBe(false);
    unmount();
    expect(isCurrentAtLocation('/purchase-orders/new', '')).toBe(false);
  });

  it('does not show a late reply after a different account signs in', async () => {
    const { result, rerender } = renderHook(({ userId }) => usePurchaseOrderFeedback(userId), {
      initialProps: { userId: 'user-1' },
    });
    const lateNotify = result.current.notify;
    act(() => { state.location = { ...state.location, key: 'second' }; });
    rerender({ userId: 'user-1' });
    state.sessionUser = 'user-2';

    await act(async () => { lateNotify('error', 'Earlier purchase order failed'); });
    expect(state.toast).not.toHaveBeenCalled();
    state.sessionUser = 'user-1';
    rerender({ userId: 'user-2' });
    rerender({ userId: 'user-1' });
    await waitFor(() => expect(state.toast).toHaveBeenCalledWith('warning', expect.stringMatching(/Check the order list/)));
    expect(state.toast).toHaveBeenCalledTimes(1);
  });

  it('uses generic feedback after navigation while its original account is still signed in', async () => {
    const { result, rerender } = renderHook(({ userId }) => usePurchaseOrderFeedback(userId), {
      initialProps: { userId: 'user-1' },
    });
    const lateNotify = result.current.notify;
    act(() => { state.location = { ...state.location, key: 'second' }; });
    rerender({ userId: 'user-1' });

    await act(async () => { lateNotify('error', 'Earlier purchase order failed'); });
    await waitFor(() => expect(state.toast).toHaveBeenCalledWith(
      'error', 'A purchase order update may have completed. Check the order list before retrying.',
    ));
  });

  it('keeps the successful outcome after navigation and removes the order number', async () => {
    const { result, rerender } = renderHook(({ userId }) => usePurchaseOrderFeedback(userId), {
      initialProps: { userId: 'user-1' },
    });
    const lateNotify = result.current.notify;
    act(() => { state.location = { ...state.location, key: 'after-submit', pathname: '/purchase-orders' }; });
    rerender({ userId: 'user-1' });
    await act(async () => { lateNotify('success', 'PO-2026-0042 submitted'); });
    await waitFor(() => expect(state.toast).toHaveBeenCalledWith('success', 'purchase order submitted'));
  });

  it('reports a confirmed save on the dashboard after one failed session read', async () => {
    const sender = renderHook(() => usePurchaseOrderFeedback('user-1'));
    const lateNotify = sender.result.current.notify;
    sender.unmount();
    state.sessionResolvedError = true;
    await act(async () => lateNotify('success', 'Draft created'));
    await waitFor(() => expect(state.toast).toHaveBeenCalledWith('success', 'Draft created'));
    expect(state.toast).toHaveBeenCalledTimes(1);
  });

  it('withholds a dashboard result when the second session read finds another user', async () => {
    const sender = renderHook(() => usePurchaseOrderFeedback('original'));
    const lateNotify = sender.result.current.notify;
    sender.unmount();
    state.sessionError = true;
    state.sessionUser = 'different-user';
    await act(async () => lateNotify('success', 'Draft created'));
    expect(state.toast).not.toHaveBeenCalled();
    state.sessionUser = 'original';
    const list = renderHook(() => usePurchaseOrderFeedback('original'));
    await waitFor(() => expect(state.toast).toHaveBeenCalledWith('warning', expect.stringContaining('Check the order list')));
    list.unmount();
  });

  it('delivers a recovery notice off the PO pages when the account is confirmed after both reads fail', async () => {
    const sender = renderHook(() => usePurchaseOrderFeedback('dashboard-user'));
    const lateNotify = sender.result.current.notify;
    sender.unmount();
    state.sessionUser = 'dashboard-user';
    state.sessionError = true;
    state.sessionResolvedError = true;
    await act(async () => lateNotify('success', 'Draft created'));
    expect(state.toast).not.toHaveBeenCalled();
    act(() => state.emitSession?.('TOKEN_REFRESHED', {user: {id: 'dashboard-user'}}));
    expect(state.toast).toHaveBeenCalledWith('warning', expect.stringContaining('Check the order list'));
    expect(state.emitSession).toBeNull();
  });

  it('keeps a failed session-check recovery notice for its account after the form closes', async () => {
    state.sessionError = true;
    state.sessionResolvedError = true;
    const first = renderHook(() => usePurchaseOrderFeedback('user-1'));
    act(() => { first.result.current.notify('error', 'Private order details'); });
    first.unmount();
    await act(async () => { await Promise.resolve(); });
    state.sessionError = false;
    const returned = renderHook(() => usePurchaseOrderFeedback('user-1'));
    await waitFor(() => expect(state.toast).toHaveBeenCalledWith(
      'warning', 'A purchase order update may have completed. Check the order list before retrying.',
    ));
    returned.unmount();
  });

  it('delivers a pending recovery warning to an already-open purchase order list', async () => {
    const list = renderHook(() => usePurchaseOrderFeedback('user-1'));
    const sender = renderHook(() => usePurchaseOrderFeedback('user-1'));
    const lateNotify = sender.result.current.notify;
    sender.unmount();
    state.sessionError = true;
    state.sessionResolvedError = true;
    await act(async () => { lateNotify('error', 'Private order details'); await Promise.resolve(); });
    await waitFor(() => expect(state.toast).toHaveBeenCalledWith(
      'warning', 'A purchase order update may have completed. Check the order list before retrying.',
    ));
    list.unmount();
  });

  it('does not show a late reply after the original account signs out', async () => {
    const { result, rerender } = renderHook(({ userId }) => usePurchaseOrderFeedback(userId), {
      initialProps: { userId: 'user-1' },
    });
    const lateNotify = result.current.notify;
    act(() => { state.location = { ...state.location, key: 'second' }; });
    rerender({ userId: 'user-1' });
    state.sessionUser = null;

    await act(async () => { lateNotify('error', 'Earlier purchase order failed'); });
    await waitFor(() => expect(state.toast).not.toHaveBeenCalled());
  });

  it('shows a pending warning once when a new page opens during the account check', async () => {
    const sender = renderHook(() => usePurchaseOrderFeedback('user-1'));
    const lateNotify = sender.result.current.notify;
    sender.unmount();
    state.sessionUser = null;
    await act(async () => { lateNotify('error', 'Private details'); });
    state.sessionUser = 'user-1';
    const list = renderHook(() => usePurchaseOrderFeedback('user-1'));
    list.unmount();
    const form = renderHook(() => usePurchaseOrderFeedback('user-1'));
    await waitFor(() => expect(state.toast).toHaveBeenCalledWith('warning', expect.stringMatching(/Check the order list/)));
    expect(state.toast).toHaveBeenCalledTimes(1);
    form.unmount();
  });

  it('shows a generic recovery message if a late reply session check fails', async () => {
    state.sessionError = true;
    const { result } = renderHook(() => usePurchaseOrderFeedback('user-1'));
    act(() => { result.current.notify('success', 'Private PO details'); });
    await waitFor(() => expect(state.toast).toHaveBeenCalledWith(
      'warning', 'A purchase order update may have completed. Check the order list before retrying.',
    ));
    expect(state.toast).not.toHaveBeenCalledWith('success', 'Private PO details');
  });

  it('shows generic recovery feedback when a session read resolves with an error', async () => {
    state.sessionResolvedError = true;
    const { result } = renderHook(() => usePurchaseOrderFeedback('user-1'));
    act(() => { result.current.notify('success', 'Private PO details'); });

    await waitFor(() => expect(state.toast).toHaveBeenCalledWith(
      'warning', 'A purchase order update may have completed. Check the order list before retrying.',
    ));
    expect(state.toast).not.toHaveBeenCalledWith('success', 'Private PO details');
  });

  it('does not show a recovery warning to another account when the session check fails', async () => {
    const { result, rerender } = renderHook(({ userId }) => usePurchaseOrderFeedback(userId), {
      initialProps: { userId: 'user-1' },
    });
    const lateNotify = result.current.notify;
    rerender({ userId: 'user-2' });
    state.sessionResolvedError = true;

    await act(async () => { lateNotify('error', 'Previous account order details'); });

    expect(state.toast).not.toHaveBeenCalled();
  });
});
