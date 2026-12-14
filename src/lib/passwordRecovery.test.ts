import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ callback: null as ((event: string, session: { user: { id: string }; access_token: string } | null) => void) | null, getSession: vi.fn() }));
vi.mock('./db', () => ({ supabase: { auth: { onAuthStateChange: (callback: typeof auth.callback) => { auth.callback = callback; }, getSession: auth.getSession } } }));
vi.mock('./sentry', () => ({ Sentry: { captureException: vi.fn() } }));

const session = { user: { id: 'one' }, access_token: 'recovery-token' };
async function load(hash: string) {
  vi.resetModules();
  window.history.replaceState(null, '', `/reset-password${hash}`);
  return import('./passwordRecovery');
}

beforeEach(() => { auth.callback = null; auth.getSession.mockReset().mockResolvedValue({ data: { session } }); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

describe('recovery attempt', () => {
  it('ignores a mismatched token and a recovery link on another path', async () => {
    const recovery = await load('#type=recovery&access_token=recovery-token');
    auth.callback?.('PASSWORD_RECOVERY', { ...session, access_token: 'other' });
    expect(recovery.getSnapshot().state).toBe('waiting');
    window.history.replaceState(null, '', '/login#type=recovery&access_token=recovery-token');
    vi.resetModules();
    const other = await import('./passwordRecovery');
    auth.callback?.('PASSWORD_RECOVERY', session);
    expect(other.getSnapshot().state).toBe('none');
  });
  it('bounds waiting even if startup never completes', async () => {
    vi.useFakeTimers(); auth.getSession.mockReturnValue(new Promise(() => {}));
    const recovery = await load('#type=recovery&access_token=recovery-token');
    await vi.advanceTimersByTimeAsync(15000);
    expect(recovery.getSnapshot().state).toBe('none');
  });
  it('refuses a second pending save', async () => {
    const recovery = await load('#type=recovery&access_token=recovery-token');
    auth.callback?.('PASSWORD_RECOVERY', session);
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})));
    void recovery.updateRecoveryPassword('password1');
    expect(await recovery.updateRecoveryPassword('password1')).toEqual({ kind: 'busy' });
  });
  it('does not send when the session user changed', async () => {
    const recovery = await load('#type=recovery&access_token=recovery-token');
    auth.callback?.('PASSWORD_RECOVERY', session);
    auth.getSession.mockResolvedValue({ data: { session: { user: { id: 'two' } } } });
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    expect(await recovery.updateRecoveryPassword('password1')).toEqual({ kind: 'expired' });
    expect(recovery.getSnapshot()).toEqual({ state: 'interrupted', sent: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('records no send when sign-out interrupts the session check', async () => {
    const recovery = await load('#type=recovery&access_token=recovery-token');
    auth.callback?.('PASSWORD_RECOVERY', session);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const result = recovery.updateRecoveryPassword('password1');
    auth.callback?.('SIGNED_OUT', null);
    expect(await result).toEqual({ kind: 'expired' });
    expect(recovery.getSnapshot()).toEqual({ state: 'interrupted', sent: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('aborts a save after 20 seconds and reports unknown', async () => {
    vi.useFakeTimers();
    const recovery = await load('#type=recovery&access_token=recovery-token');
    auth.callback?.('PASSWORD_RECOVERY', session);
    vi.stubGlobal('fetch', vi.fn((_url, options: RequestInit) => new Promise((_resolve, reject) => options.signal?.addEventListener('abort', () => reject(new Error('aborted'))))));
    const result = recovery.updateRecoveryPassword('password1');
    await vi.advanceTimersByTimeAsync(20000);
    expect(await result).toEqual({ kind: 'unknown' });
  });

  it.each([
    ['SIGNED_IN', { user: { id: 'two' }, access_token: 'other' }, 200],
    ['SIGNED_IN', { user: { id: 'two' }, access_token: 'other' }, 500],
    ['SIGNED_OUT', null, 200],
  ] as const)('keeps a pending save interrupted after %s and response %s %s', async (event, nextSession, status) => {
    const recovery = await load('#type=recovery&access_token=recovery-token');
    auth.callback?.('PASSWORD_RECOVERY', session);
    const pending = Promise.withResolvers<{ ok: boolean; status: number }>();
    const fetchMock = vi.fn(() => pending.promise);
    vi.stubGlobal('fetch', fetchMock);
    const result = recovery.updateRecoveryPassword('password1');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    auth.callback?.(event, nextSession);
    expect(recovery.getSnapshot()).toEqual({ state: 'interrupted', sent: true });
    pending.resolve({ ok: status === 200, status });
    expect(await result).toEqual({ kind: 'expired' });
    expect(recovery.getSnapshot()).toEqual({ state: 'interrupted', sent: true });
  });

  it('keeps an account change while reading a rejected response body', async () => {
    const recovery = await load('#type=recovery&access_token=recovery-token');
    auth.callback?.('PASSWORD_RECOVERY', session);
    const pending = Promise.withResolvers<{ msg: string }>();
    const json = vi.fn(() => pending.promise);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 422, json }));
    const result = recovery.updateRecoveryPassword('password1');
    await vi.waitFor(() => expect(json).toHaveBeenCalledTimes(1));
    auth.callback?.('SIGNED_IN', { user: { id: 'two' }, access_token: 'other' });
    pending.resolve({ msg: 'weak password' });
    expect(await result).toEqual({ kind: 'expired' });
    expect(recovery.getSnapshot()).toEqual({ state: 'interrupted', sent: true });
  });

  it.each([
    ['SIGNED_IN', { user: { id: 'two' }, access_token: 'other' }],
    ['SIGNED_OUT', null],
  ] as const)('retires the completed screen after %s', async (event, nextSession) => {
    const recovery = await load('#type=recovery&access_token=recovery-token');
    auth.callback?.('PASSWORD_RECOVERY', session);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200 }));
    expect(await recovery.updateRecoveryPassword('password1')).toEqual({ kind: 'ok' });
    expect(recovery.getSnapshot()).toEqual({ state: 'complete', userId: 'one' });
    auth.callback?.('TOKEN_REFRESHED', { ...session, access_token: 'refreshed' });
    expect(recovery.getSnapshot()).toEqual({ state: 'complete', userId: 'one' });
    auth.callback?.(event, nextSession);
    expect(recovery.getSnapshot()).toEqual({ state: 'interrupted', sent: true });
  });
  it('ends on leaving but survives an immediate remount', async () => {
    vi.useFakeTimers();
    const recovery = await load('#type=recovery&access_token=recovery-token');
    auth.callback?.('PASSWORD_RECOVERY', session);
    const unmount = recovery.markRecoveryPageMounted(); unmount();
    const unmountAgain = recovery.markRecoveryPageMounted();
    await vi.advanceTimersByTimeAsync(0);
    expect(recovery.getSnapshot().state).toBe('ready');
    unmountAgain(); await vi.advanceTimersByTimeAsync(0);
    expect(recovery.getSnapshot().state).toBe('none');
  });

  it('rejects recovery events when loaded without a link', async () => {
    const recovery = await load('');
    auth.callback?.('PASSWORD_RECOVERY', session);
    expect(recovery.getSnapshot().state).toBe('none');
  });
  it('starts only from a recovery link and never re-arms after another user', async () => {
    const recovery = await load('#type=recovery&access_token=recovery-token');
    auth.callback?.('PASSWORD_RECOVERY', session);
    expect(recovery.getSnapshot()).toEqual({ state: 'ready', userId: 'one', accessToken: 'recovery-token' });
    auth.callback?.('SIGNED_IN', { user: { id: 'two' }, access_token: 'other' });
    auth.callback?.('PASSWORD_RECOVERY', session);
    expect(recovery.getSnapshot().state).toBe('none');
  });
  it.each([
    [200, 'ok'], [422, 'rejected'], [401, 'expired'], [500, 'unknown'],
  ] as const)('binds the token and maps status %s', async (status, kind) => {
    const recovery = await load('#type=recovery&access_token=recovery-token');
    auth.callback?.('PASSWORD_RECOVERY', session);
    const fetchMock = vi.fn().mockResolvedValue({ ok: status === 200, status, json: async () => ({ msg: 'weak password' }) });
    vi.stubGlobal('fetch', fetchMock);
    const result = await recovery.updateRecoveryPassword('password1');
    expect(result.kind).toBe(kind);
    if (kind === 'rejected') expect(result).toEqual({ kind, message: 'weak password' });
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/auth/v1/user'), expect.objectContaining({ method: 'PUT', headers: expect.objectContaining({ Authorization: 'Bearer recovery-token' }), body: JSON.stringify({ password: 'password1' }) }));
    const expectedState = { ok: 'complete', rejected: 'ready', expired: 'none', unknown: 'unconfirmed' };
    expect(recovery.getSnapshot().state).toBe(expectedState[kind]);
  });
  it('ends an attempt on a network failure', async () => {
    const recovery = await load('#type=recovery&access_token=recovery-token');
    auth.callback?.('PASSWORD_RECOVERY', session);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    expect(await recovery.updateRecoveryPassword('password1')).toEqual({ kind: 'unknown' });
    expect(recovery.getSnapshot()).toEqual({ state: 'unconfirmed', userId: 'one' });
  });
  it('expires a link after startup without an event', async () => {
    const recovery = await load('#type=recovery&access_token=recovery-token');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(recovery.getSnapshot().state).toBe('none');
  });
  it('ends on sign-out, maps 403 to expired, and keeps the link when the pre-check fails', async () => {
    let recovery = await load('#type=recovery&access_token=recovery-token');
    auth.callback?.('PASSWORD_RECOVERY', session);
    auth.callback?.('SIGNED_OUT', null);
    expect(recovery.getSnapshot().state).toBe('none');

    recovery = await load('#type=recovery&access_token=recovery-token');
    auth.callback?.('PASSWORD_RECOVERY', session);
    auth.getSession.mockResolvedValueOnce({ data: { session: null }, error: new Error('storage') });
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 403, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
    expect((await recovery.updateRecoveryPassword('password1')).kind).toBe('rejected');
    auth.getSession.mockRejectedValueOnce(new Error('lock'));
    expect((await recovery.updateRecoveryPassword('password1')).kind).toBe('rejected');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(recovery.getSnapshot().state).toBe('ready');
    expect(await recovery.updateRecoveryPassword('password1')).toEqual({ kind: 'expired' });
    expect(recovery.getSnapshot().state).toBe('none');
  });
  it('accepts a trailing slash on the reset path', async () => {
    vi.resetModules();
    window.history.replaceState(null, '', '/reset-password/#type=recovery&access_token=recovery-token');
    const recovery = await import('./passwordRecovery');
    auth.callback?.('PASSWORD_RECOVERY', session);
    expect(recovery.getSnapshot().state).toBe('ready');
  });
  it('gives up on a stalled session check without sending', async () => {
    vi.useFakeTimers();
    const recovery = await load('#type=recovery&access_token=recovery-token');
    auth.callback?.('PASSWORD_RECOVERY', session);
    auth.getSession.mockReturnValueOnce(new Promise(() => {}));
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    const result = recovery.updateRecoveryPassword('password1');
    await vi.advanceTimersByTimeAsync(5000);
    expect((await result).kind).toBe('rejected');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(recovery.getSnapshot().state).toBe('ready');
  });
});
