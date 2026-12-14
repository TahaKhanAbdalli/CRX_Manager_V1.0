import { supabase } from './db';
import { Sentry } from './sentry';

type ReadyRecovery = { state: 'ready'; userId: string; accessToken: string };
type RecoverySnapshot =
  | { state: 'waiting' | 'none' }
  | { state: 'interrupted'; sent: boolean }
  | ReadyRecovery
  | { state: 'complete' | 'unconfirmed'; userId: string };
type RecoveryResult = { kind: 'ok' | 'expired' | 'unknown' | 'busy' } | { kind: 'rejected'; message: string };

const hash = new URLSearchParams(window.location.hash.slice(1));
let hashToken = window.location.pathname.replace(/\/+$/, '') === '/reset-password' && hash.get('type') === 'recovery' ? hash.get('access_token') : null;
let snapshot: RecoverySnapshot = { state: hashToken ? 'waiting' : 'none' };
let inFlight: false | 'checking' | 'sending' = false;
let pageMounts = 0;
const listeners = new Set<() => void>();

function setSnapshot(next: RecoverySnapshot) {
  snapshot = next;
  listeners.forEach((listener) => listener());
}

export function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getSnapshot() { return snapshot; }
export function endRecoveryAttempt() { hashToken = null; if (snapshot.state !== 'none') setSnapshot({ state: 'none' }); }
export function markRecoveryPageMounted() {
  pageMounts++;
  return () => { pageMounts--; setTimeout(() => { if (pageMounts === 0) endRecoveryAttempt(); }, 0); };
}

// Only a load that arrived from a reset link can ever reach 'ready', so only it listens.
if (snapshot.state === 'waiting') {
  supabase.auth.onAuthStateChange((event, session) => {
    if (event === 'SIGNED_OUT' || ('userId' in snapshot && session?.user && session.user.id !== snapshot.userId)) {
      if (snapshot.state === 'complete' || snapshot.state === 'unconfirmed' || (snapshot.state === 'ready' && inFlight)) {
        setSnapshot({ state: 'interrupted', sent: inFlight !== 'checking' });
      } else if (snapshot.state !== 'interrupted') {
        endRecoveryAttempt();
      }
    } else if (snapshot.state === 'waiting' && event === 'PASSWORD_RECOVERY' && session?.user && session.access_token === hashToken) {
      hashToken = null;
      setSnapshot({ state: 'ready', userId: session.user.id, accessToken: session.access_token });
    }
  });
  setTimeout(() => { if (snapshot.state === 'waiting') endRecoveryAttempt(); }, 15000);
  void supabase.auth.getSession().then(() => {
    setTimeout(() => { if (snapshot.state === 'waiting') endRecoveryAttempt(); }, 0);
  }).catch(endRecoveryAttempt);
}

async function handleRecoveryResponse(response: Response, attempt: ReadyRecovery): Promise<RecoveryResult | null> {
  if (snapshot !== attempt) return { kind: 'expired' };
  if (response.ok) {
    // Keep the account identity through the redirect and discard the recovery token.
    setSnapshot({ state: 'complete', userId: attempt.userId });
    return { kind: 'ok' };
  }
  if (response.status === 401 || response.status === 403) {
    endRecoveryAttempt();
    return { kind: 'expired' };
  }
  if (response.status >= 400 && response.status < 500) {
    const body: { msg?: string; error_description?: string; message?: string } = await response.json().catch(() => ({}));
    if (snapshot !== attempt) return { kind: 'expired' };
    return { kind: 'rejected', message: body.msg || body.error_description || body.message || 'Could not update your password.' };
  }
  return null;
}

export async function updateRecoveryPassword(password: string): Promise<RecoveryResult> {
  if (inFlight) return { kind: 'busy' };
  if (snapshot.state !== 'ready') return { kind: 'expired' };
  const attempt = snapshot;
  inFlight = 'checking';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    let sessionUserId: string | undefined;
    try {
      const { data, error } = await Promise.race([
        supabase.auth.getSession(),
        new Promise<never>((_, reject) => { setTimeout(() => reject(new Error('session check timed out')), 5000); }),
      ]);
      if (error) throw error;
      sessionUserId = data.session?.user.id;
    } catch {
      // Nothing was sent, so the link is still usable.
      if (snapshot !== attempt) return { kind: 'expired' };
      return { kind: 'rejected', message: 'Could not check your sign-in. Try again.' };
    }
    if (snapshot !== attempt) return { kind: 'expired' };
    if (sessionUserId !== attempt.userId) {
      setSnapshot({ state: 'interrupted', sent: false });
      return { kind: 'expired' };
    }
    const controller = new AbortController();
    timer = setTimeout(() => controller.abort(), 20000);
    // Bind the write to the recovery token, not the shared client's potentially switched session.
    inFlight = 'sending';
    const response = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/auth/v1/user`, {
      method: 'PUT',
      headers: { apikey: import.meta.env.VITE_SUPABASE_ANON_KEY, Authorization: `Bearer ${attempt.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
      signal: controller.signal,
    });
    const result = await handleRecoveryResponse(response, attempt);
    if (result) return result;
  } catch (error) {
    // The server may have accepted the update before the connection failed.
    Sentry.captureException(error, { tags: { action: 'recovery_password_update' } });
  } finally {
    clearTimeout(timer);
    inFlight = false;
  }
  if (snapshot !== attempt) return { kind: 'expired' };
  setSnapshot({ state: 'unconfirmed', userId: attempt.userId });
  return { kind: 'unknown' };
}
