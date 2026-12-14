/**
 * AuthContext.test.tsx — Tests for AuthProvider + useAuth
 *
 * Mocks Supabase auth methods (getSession, signInWithPassword, signOut,
 * onAuthStateChange) and the profiles query to test the full auth lifecycle.
 */

import { AuthRetryableFetchError, type Session } from '@supabase/supabase-js';
import { IDBFactory } from 'fake-indexeddb';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, renderHook, act, fireEvent, screen, waitFor } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';

// ── Mock Supabase (vi.hoisted to avoid hoisting issues) ──────────────────

const {
  mockGetSession,
  mockSignIn,
  mockSignOut,
  mockOnAuthStateChange,
  mockUnsubscribe,
  mockMaybeSingle: _mockMaybeSingle,
  mockFrom,
  triggerAuthChange,
} = vi.hoisted(() => {
  const mockUnsubscribe = vi.fn();
  let authChangeCallback: ((event: string, session: unknown) => void) | undefined;

  const mockGetSession = vi.fn().mockResolvedValue({
    data: { session: null },
    error: null,
  });
  const mockSignIn = vi.fn().mockResolvedValue({ data: {}, error: null });
  const mockSignOut = vi.fn().mockResolvedValue({ error: null });
  const mockOnAuthStateChange = vi.fn((cb: (event: string, session: unknown) => void) => {
    authChangeCallback = cb;
    return { data: { subscription: { unsubscribe: mockUnsubscribe } } };
  });

  const mockMaybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
  const mockEq = vi.fn().mockReturnValue({ abortSignal: () => ({ maybeSingle: mockMaybeSingle }) });
  const mockSelect = vi.fn().mockReturnValue({ eq: mockEq });
  const mockFrom = vi.fn().mockReturnValue({ select: mockSelect });

  return {
    mockGetSession,
    mockSignIn,
    mockSignOut,
    mockOnAuthStateChange,
    mockUnsubscribe,
    mockMaybeSingle,
    mockFrom,
    triggerAuthChange: (event: string, session: unknown) => {
      authChangeCallback?.(event, session);
    },
  };
});

vi.mock('../lib/db', () => ({
  supabase: {
    auth: {
      getSession: mockGetSession,
      signInWithPassword: mockSignIn,
      signOut: mockSignOut,
      onAuthStateChange: mockOnAuthStateChange,
    },
    from: mockFrom,
  },
}));

import type { MarkerPlacement } from '../lib/fieldMarkerData';
import { readPendingMarker, reservePendingMarker, syncPendingMarkerSession } from '../lib/fieldMarkerPending';
import { AuthProvider, useAuth } from './AuthContext';
import ProtectedRoute from '../components/auth/ProtectedRoute';

// ── Helpers ──────────────────────────────────────────────────────────────

const makeProfile = (overrides: Record<string, unknown> = {}) => ({
  id: 'user-123',
  email: 'test@example.com',
  full_name: 'Test User',
  role: 'admin',
  phone: null,
  is_active: true,
  denied_pages: [],
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  ...overrides,
});

const makeSession = (overrides: Record<string, unknown> = {}) => ({
  user: { id: 'user-123', email: 'test@example.com' },
  access_token: 'token-abc',
  ...overrides,
});

function wrapper({ children }: { children: ReactNode }) {
  return <AuthProvider>{children}</AuthProvider>;
}

function StatefulForm() {
  const [value, setValue] = useState('');
  return (
    <input
      aria-label="Unsaved form field"
      value={value}
      onChange={(event) => setValue(event.target.value)}
    />
  );
}

function AuthStatusProbe() {
  const { loading, profile } = useAuth();
  return <div data-testid="auth-status">{`${loading}:${profile?.is_active ?? 'none'}`}</div>;
}

/** Helper to mock the full Supabase from().select().eq().maybeSingle() chain */
function mockProfileQuery(result: { data: unknown; error: unknown }) {
  const mockMaybeSingleLocal = vi.fn().mockResolvedValue(result);
  const mockEqLocal = vi.fn().mockReturnValue({ abortSignal: () => ({ maybeSingle: mockMaybeSingleLocal }) });
  const mockSelectLocal = vi.fn().mockReturnValue({ eq: mockEqLocal });
  mockFrom.mockReturnValue({ select: mockSelectLocal });
  return { mockMaybeSingle: mockMaybeSingleLocal };
}

// ── Tests ────────────────────────────────────────────────────────────────

describe('AuthContext', () => {
  it.each([true, false])('keeps the newest successful profile when newer read succeeds: %s', async (newerSucceeds) => {
    const session = makeSession();
    mockGetSession.mockResolvedValue({ data: { session }, error: null });
    mockProfileQuery({ data: makeProfile(), error: null });
    const { result } = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));
    let resolveOlder!: (value: { data: unknown; error: null }) => void;
    const older = new Promise<{ data: unknown; error: null }>((resolve) => { resolveOlder = resolve; });
    const query = vi.fn().mockReturnValueOnce(older).mockResolvedValueOnce(newerSucceeds
      ? { data: makeProfile({ full_name: 'Newer' }), error: null }
      : { data: null, error: { message: 'offline' } });
    mockFrom.mockReturnValue({ select: () => ({ eq: () => ({ abortSignal: () => ({ maybeSingle: query }) }) }) });
    act(() => triggerAuthChange('SIGNED_IN', session));
    await act(async () => triggerAuthChange('SIGNED_IN', session));
    await act(async () => resolveOlder({ data: makeProfile({ full_name: 'Older' }), error: null }));
    expect(result.current.profile?.full_name).toBe(newerSucceeds ? 'Newer' : 'Older');
  });
  it('Try again reports failure without changing the screen, then applies a later success', async () => {
    const session = makeSession();
    mockGetSession.mockResolvedValue({ data: { session }, error: null });
    mockProfileQuery({ data: makeProfile({ is_active: false }), error: null });
    const { result } = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(result.current.profile?.is_active).toBe(false));
    vi.useFakeTimers();
    mockProfileQuery({ data: null, error: { message: 'offline' } });
    let ok: boolean | undefined;
    await act(async () => {
      const pending = result.current.reloadProfile().then((value) => { ok = value; });
      await vi.advanceTimersByTimeAsync(3000);
      await pending;
    });
    vi.useRealTimers();
    expect(ok).toBe(false);
    expect(result.current.profile?.is_active).toBe(false);
    mockProfileQuery({ data: makeProfile(), error: null });
    await act(async () => { ok = await result.current.reloadProfile(); });
    expect(ok).toBe(true);
    expect(result.current.profile?.is_active).toBe(true);
  });
  it('Try again reports failure when the profile row is missing', async () => {
    mockGetSession.mockResolvedValue({ data: { session: makeSession() }, error: null });
    mockProfileQuery({ data: null, error: null });
    const { result } = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));
    let ok: boolean | undefined;
    await act(async () => { ok = await result.current.reloadProfile(); });
    expect(ok).toBe(false);
  });
  it('treats a thrown profile query as a failed read and still ends the loader', async () => {
    mockGetSession.mockResolvedValue({ data: { session: makeSession() }, error: null });
    const thrown = vi.fn().mockRejectedValue(new Error('boom'));
    mockFrom.mockReturnValue({ select: () => ({ eq: () => ({ abortSignal: () => ({ maybeSingle: thrown }) }) }) });
    vi.useFakeTimers();
    const { result } = renderHook(() => useAuth(), { wrapper });
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    vi.useRealTimers();
    expect(thrown).toHaveBeenCalledTimes(3);
    expect(result.current.profile).toBeNull();
    expect(result.current.loading).toBe(false);
  });
  it('falls back to local sign out when remote sign out throws', async () => {
    mockSignOut.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ error: null });
    const { result } = renderHook(() => useAuth(), { wrapper });
    await act(async () => { await result.current.signOut(); });
    expect(mockSignOut).toHaveBeenNthCalledWith(2, { scope: 'local' });
  });
  it('falls back to local sign out when remote sign out reports an error', async () => {
    mockSignOut.mockResolvedValueOnce({ error: { message: 'offline' } }).mockResolvedValueOnce({ error: null });
    const { result } = renderHook(() => useAuth(), { wrapper });
    await act(async () => { await result.current.signOut(); });
    expect(mockSignOut).toHaveBeenNthCalledWith(2, { scope: 'local' });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockSignOut.mockReset().mockResolvedValue({ error: null });
    // Default: no session, no profile
    mockGetSession.mockResolvedValue({ data: { session: null }, error: null });
    mockProfileQuery({ data: null, error: null });
  });

  // ── Initial State ────────────────────────────────────────────────────

  describe('initial state', () => {
    it('starts with loading=true, session=null, profile=null', async () => {
      // Suppress act warnings — we intentionally read synchronous initial state
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { result } = renderHook(() => useAuth(), { wrapper });
      expect(result.current.loading).toBe(true);
      expect(result.current.session).toBeNull();
      expect(result.current.profile).toBeNull();
      expect(result.current.role).toBeNull();
      expect(result.current.deniedPages).toEqual([]);
      consoleSpy.mockRestore();
      // Flush pending promises
      await act(async () => {});
    });
  });

  // ── Session Loading ──────────────────────────────────────────────────

  describe('session loading', () => {
    it('calls getSession on mount', async () => {
      renderHook(() => useAuth(), { wrapper });
      await act(async () => {});
      expect(mockGetSession).toHaveBeenCalledTimes(1);
    });

    it('sets loading=false when no session exists', async () => {
      mockGetSession.mockResolvedValue({ data: { session: null }, error: null });
      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});
      await act(async () => {});
      expect(result.current.loading).toBe(false);
      expect(result.current.session).toBeNull();
    });

    it('loads profile when session exists', async () => {
      const session = makeSession();
      const profile = makeProfile();
      mockGetSession.mockResolvedValue({ data: { session }, error: null });
      mockProfileQuery({ data: profile, error: null });

      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});
      await act(async () => {});
      await act(async () => {});

      expect(result.current.session).toBeTruthy();
      expect(result.current.profile?.full_name).toBe('Test User');
      expect(result.current.loading).toBe(false);
    });

    it('sets role from profile', async () => {
      const session = makeSession();
      const profile = makeProfile({ role: 'driver' });
      mockGetSession.mockResolvedValue({ data: { session }, error: null });
      mockProfileQuery({ data: profile, error: null });

      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});
      await act(async () => {});
      await act(async () => {});

      expect(result.current.role).toBe('driver');
    });

    it('sets deniedPages from profile', async () => {
      const session = makeSession();
      const profile = makeProfile({ denied_pages: ['/reports', '/settings'] });
      mockGetSession.mockResolvedValue({ data: { session }, error: null });
      mockProfileQuery({ data: profile, error: null });

      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});
      await act(async () => {});
      await act(async () => {});

      expect(result.current.deniedPages).toEqual(['/reports', '/settings']);
    });

    it('handles getSession network error gracefully', async () => {
      mockGetSession.mockRejectedValue(new Error('Network error'));
      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});
      await act(async () => {});

      expect(result.current.loading).toBe(false);
      expect(result.current.session).toBeNull();
    });

    it('handles null profile (profile not found)', async () => {
      const session = makeSession();
      mockGetSession.mockResolvedValue({ data: { session }, error: null });
      mockProfileQuery({ data: null, error: null });

      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});
      await act(async () => {});
      await act(async () => {});

      expect(result.current.profile).toBeNull();
      expect(result.current.role).toBeNull();
      expect(result.current.loading).toBe(false);
    });
  });

  // ── Auth State Change ────────────────────────────────────────────────

  describe('onAuthStateChange', () => {
    it('subscribes to auth state changes on mount', async () => {
      renderHook(() => useAuth(), { wrapper });
      await act(async () => {});
      expect(mockOnAuthStateChange).toHaveBeenCalledTimes(1);
    });

    it('unsubscribes on unmount', async () => {
      const { unmount } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});
      unmount();
      expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
    });

    it('sets session on SIGNED_IN event', async () => {
      const session = makeSession();
      const profile = makeProfile();
      mockProfileQuery({ data: profile, error: null });

      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});
      await act(async () => {});

      await act(async () => {
        triggerAuthChange('SIGNED_IN', session);
      });
      await act(async () => {});
      await act(async () => {});

      expect(result.current.session).toBeTruthy();
      expect(result.current.profile?.full_name).toBe('Test User');
    });

    it('clears session on SIGNED_OUT event', async () => {
      // Start with a session
      const session = makeSession();
      const profile = makeProfile();
      mockGetSession.mockResolvedValue({ data: { session }, error: null });
      mockProfileQuery({ data: profile, error: null });

      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});
      await act(async () => {});
      await act(async () => {});

      // Now trigger sign out
      await act(async () => {
        triggerAuthChange('SIGNED_OUT', null);
      });
      await act(async () => {});

      expect(result.current.session).toBeNull();
      expect(result.current.profile).toBeNull();
      expect(result.current.loading).toBe(false);
    });

    it('updates session silently on TOKEN_REFRESHED (no loading flash)', async () => {
      // Start with a real session so we can verify loading stays false
      const session = makeSession();
      const profile = makeProfile();
      mockGetSession.mockResolvedValue({ data: { session }, error: null });
      mockProfileQuery({ data: profile, error: null });

      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});
      await act(async () => {});
      await act(async () => {});

      expect(result.current.loading).toBe(false);

      // Simulate a token refresh with a new access token
      const refreshedSession = makeSession({ access_token: 'new-token-xyz' });
      await act(async () => {
        triggerAuthChange('TOKEN_REFRESHED', refreshedSession);
      });

      // Session should update BUT loading should never have been set to true
      expect(result.current.session?.access_token).toBe('new-token-xyz');
      expect(result.current.loading).toBe(false);
      // Profile stays the same — no re-fetch needed for a token refresh
      expect(result.current.profile?.full_name).toBe('Test User');
    });

    it('preserves an open form when SIGNED_IN repeats for the same user', async () => {
      const session = makeSession();
      const profile = makeProfile();
      mockGetSession.mockResolvedValue({ data: { session }, error: null });
      mockProfileQuery({ data: profile, error: null });

      render(
        <AuthProvider>
          <MemoryRouter initialEntries={['/orders/new']}>
            <ProtectedRoute allowedRoles={['admin', 'sales_rep']}>
              <StatefulForm />
            </ProtectedRoute>
          </MemoryRouter>
        </AuthProvider>,
      );

      const input = await screen.findByLabelText('Unsaved form field');
      fireEvent.change(input, { target: { value: 'Keep this unsaved entry' } });

      const profileFetchCount = mockFrom.mock.calls.length;
      const neverResolvingProfile = new Promise(() => {});
      const mockMaybeSinglePending = vi.fn().mockReturnValue(neverResolvingProfile);
      const mockEqPending = vi.fn().mockReturnValue({ abortSignal: () => ({ maybeSingle: mockMaybeSinglePending }) });
      const mockSelectPending = vi.fn().mockReturnValue({ eq: mockEqPending });
      mockFrom.mockReturnValue({ select: mockSelectPending });

      act(() => {
        triggerAuthChange('SIGNED_IN', makeSession({ access_token: 'reconfirmed-token' }));
      });

      await waitFor(() => {
        expect(screen.getByLabelText('Unsaved form field')).toHaveValue('Keep this unsaved entry');
      });
      expect(mockFrom).toHaveBeenCalledTimes(profileFetchCount + 1);
    });

    it('keeps the existing profile object when a silent refresh is unchanged', async () => {
      const session = makeSession();
      const profile = makeProfile();
      mockGetSession.mockResolvedValue({ data: { session }, error: null });
      mockProfileQuery({ data: profile, error: null });

      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});
      await act(async () => {});
      await act(async () => {});

      const originalProfile = result.current.profile;
      mockProfileQuery({ data: { ...profile }, error: null });

      await act(async () => {
        triggerAuthChange('SIGNED_IN', makeSession({ access_token: 'reconfirmed-token' }));
      });
      await act(async () => {});

      expect(result.current.profile).toBe(originalProfile);
    });

    it('enforces deactivation from a silent same-user refresh without loading first', async () => {
      const session = makeSession();
      const profile = makeProfile();
      mockGetSession.mockResolvedValue({ data: { session }, error: null });
      mockProfileQuery({ data: profile, error: null });

      render(
        <AuthProvider>
          <AuthStatusProbe />
          <MemoryRouter initialEntries={['/orders/new']}>
            <ProtectedRoute allowedRoles={['admin', 'sales_rep']}>
              <StatefulForm />
            </ProtectedRoute>
          </MemoryRouter>
        </AuthProvider>,
      );

      await screen.findByLabelText('Unsaved form field');
      mockProfileQuery({ data: makeProfile({ is_active: false }), error: null });

      act(() => {
        triggerAuthChange('SIGNED_IN', makeSession({ access_token: 'reconfirmed-token' }));
      });

      await waitFor(() => {
        expect(screen.getByTestId('auth-status')).toHaveTextContent('false:false');
        expect(screen.queryByLabelText('Unsaved form field')).not.toBeInTheDocument();
      });
    });

    it('reloads permissions when SIGNED_IN changes to a different user', async () => {
      const firstSession = makeSession();
      mockGetSession.mockResolvedValue({ data: { session: firstSession }, error: null });
      mockProfileQuery({ data: makeProfile(), error: null });

      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});
      await act(async () => {});
      await act(async () => {});

      expect(result.current.role).toBe('admin');

      let resolveSecondProfile!: (value: { data: unknown; error: null }) => void;
      const secondProfilePromise = new Promise<{ data: unknown; error: null }>((resolve) => {
        resolveSecondProfile = resolve;
      });
      const mockMaybeSingleSecond = vi.fn().mockReturnValue(secondProfilePromise);
      const mockEqSecond = vi.fn().mockReturnValue({ abortSignal: () => ({ maybeSingle: mockMaybeSingleSecond }) });
      const mockSelectSecond = vi.fn().mockReturnValue({ eq: mockEqSecond });
      mockFrom.mockReturnValue({ select: mockSelectSecond });

      act(() => {
        triggerAuthChange('SIGNED_IN', makeSession({
          user: { id: 'user-456', email: 'driver@example.com' },
          access_token: 'driver-token',
        }));
      });

      expect(result.current.loading).toBe(true);

      await act(async () => {
        resolveSecondProfile({
          data: makeProfile({ id: 'user-456', role: 'driver', denied_pages: ['/reports'] }),
          error: null,
        });
        await secondProfilePromise;
      });

      expect(result.current.loading).toBe(false);
      expect(result.current.session?.user.id).toBe('user-456');
      expect(result.current.role).toBe('driver');
      expect(result.current.deniedPages).toEqual(['/reports']);
    });

    it('skips INITIAL_SESSION (handled by getSession)', async () => {
      const session = makeSession();
      mockProfileQuery({ data: makeProfile(), error: null });

      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});
      await act(async () => {});

      // Trigger INITIAL_SESSION — should be a no-op
      await act(async () => {
        triggerAuthChange('INITIAL_SESSION', session);
      });
      await act(async () => {});

      // Loading should still be false (not flipped to true)
      expect(result.current.loading).toBe(false);
    });
  });

  // ── signIn ───────────────────────────────────────────────────────────

  describe('signIn', () => {
    it('calls signInWithPassword with email and password', async () => {
      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});

      await act(async () => {
        await result.current.signIn('test@example.com', 'password123');
      });

      expect(mockSignIn).toHaveBeenCalledWith({
        email: 'test@example.com',
        password: 'password123',
      });
    });

    it('returns error:null on success', async () => {
      mockSignIn.mockResolvedValue({ data: {}, error: null });
      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});

      let signInResult: { error: string | null } | undefined;
      await act(async () => {
        signInResult = await result.current.signIn('test@example.com', 'pass');
      });

      expect(signInResult?.error).toBeNull();
    });

    it('returns error message on failure', async () => {
      mockSignIn.mockResolvedValue({
        data: {},
        error: { message: 'Invalid login credentials' },
      });
      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});

      let signInResult: { error: string | null } | undefined;
      await act(async () => {
        signInResult = await result.current.signIn('bad@email.com', 'wrong');
      });

      expect(signInResult?.error).toBe('Invalid login credentials');
    });
  });

  // ── signOut ──────────────────────────────────────────────────────────

  describe('signOut', () => {
    it('calls supabase.auth.signOut', async () => {
      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});

      await act(async () => {
        await result.current.signOut();
      });

      expect(mockSignOut).toHaveBeenCalledTimes(1);
    });

    it('asks the user to retry signing in until the previous sign-out finishes', async () => {
      let finishGlobalSignOut!: (result: { error: Error }) => void;
      mockSignOut.mockImplementationOnce(
        () => new Promise((resolve) => { finishGlobalSignOut = resolve; }),
      );
      mockSignIn.mockResolvedValue({ data: {}, error: null });
      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});

      let signOut!: Promise<void>;
      let secondSignOut!: Promise<void>;
      await act(async () => {
        signOut = result.current.signOut();
        secondSignOut = result.current.signOut();
        await expect(result.current.signIn('new@example.test', 'invented-password')).resolves.toEqual({
          error: 'Sign-out is still finishing. Please try again.',
        });
      });
      expect(mockSignOut).toHaveBeenCalledTimes(1);
      expect(mockSignIn).not.toHaveBeenCalled();

      await act(async () => {
        finishGlobalSignOut({ error: new Error('Request timed out') });
        await Promise.all([signOut, secondSignOut]);
        await expect(result.current.signIn('new@example.test', 'invented-password')).resolves.toEqual({ error: null });
      });

      expect(mockSignOut).toHaveBeenNthCalledWith(2, { scope: 'local' });
      expect(mockSignIn).toHaveBeenCalledTimes(1);
    });

    it('clears profile and session immediately', async () => {
      // Start with a session
      const session = makeSession();
      const profile = makeProfile();
      mockGetSession.mockResolvedValue({ data: { session }, error: null });
      mockProfileQuery({ data: profile, error: null });

      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});
      await act(async () => {});
      await act(async () => {});
      expect(result.current.session).toBeTruthy();

      await act(async () => {
        await result.current.signOut();
      });

      expect(result.current.session).toBeNull();
      expect(result.current.profile).toBeNull();
    });

    it('handles signOut network error gracefully (still clears state)', async () => {
      mockSignOut.mockRejectedValue(new Error('Network error'));

      // Start with a session
      const session = makeSession();
      const profile = makeProfile();
      mockGetSession.mockResolvedValue({ data: { session }, error: null });
      mockProfileQuery({ data: profile, error: null });

      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});
      await act(async () => {});
      await act(async () => {});

      await act(async () => {
        await result.current.signOut();
      });

      // State should be cleared even though signOut threw
      expect(result.current.session).toBeNull();
      expect(result.current.profile).toBeNull();
    });

    it('keeps a pending marker across an offline startup and the same session refreshing', async () => {
      vi.stubGlobal('indexedDB', new IDBFactory());
      const claims = btoa(JSON.stringify({ session_id: '44444444-4444-4444-8444-444444444444' }));
      const session = makeSession({ access_token: `header.${claims}.signature` }) as Session;
      const placement: MarkerPlacement = {
        id: '11111111-1111-4111-8111-111111111111', field_id: 'field-a', kind: 'gate', label: 'Use the gate',
        point_geojson: { type: 'Point', coordinates: [-89, 40] },
      };
      try {
        await syncPendingMarkerSession(session);
        await reservePendingMarker('user-123', placement);
        mockGetSession.mockResolvedValue({ data: { session: null }, error: new AuthRetryableFetchError('Offline', 0) });
        const { result } = renderHook(() => useAuth(), { wrapper });
        await waitFor(() => expect(result.current.loading).toBe(false));
        await act(async () => triggerAuthChange('INITIAL_SESSION', null));
        await act(async () => triggerAuthChange('TOKEN_REFRESHED', session));
        expect(await readPendingMarker('user-123', placement.field_id)).toEqual(placement);
      } finally {
        await syncPendingMarkerSession(null);
        vi.unstubAllGlobals();
      }
    });

    it('does not let an older startup answer erase the pending marker for a newer sign-in', async () => {
      vi.stubGlobal('indexedDB', new IDBFactory());
      const token = (id: string) => `header.${btoa(JSON.stringify({ session_id: id }))}.signature`;
      const recent = makeSession({ access_token: token('44444444-4444-4444-8444-444444444444') });
      const old = makeSession({
        user: { id: 'older-actor' }, access_token: token('33333333-3333-4333-8333-333333333333'),
      });
      const placement: MarkerPlacement = {
        id: '11111111-1111-4111-8111-111111111111', field_id: 'field-a', kind: 'gate', label: 'Use the gate',
        point_geojson: { type: 'Point', coordinates: [-89, 40] },
      };
      let finishStartup = () => {};
      mockGetSession.mockImplementationOnce(() => new Promise((resolve) => {
        finishStartup = () => resolve({ data: { session: old }, error: null });
      }));
      try {
        const { result } = renderHook(() => useAuth(), { wrapper });
        await act(async () => triggerAuthChange('SIGNED_IN', recent));
        await reservePendingMarker('user-123', placement);
        await act(async () => finishStartup());

        expect(result.current.session?.user.id).toBe('user-123');
        expect(await readPendingMarker('user-123', placement.field_id)).toEqual(placement);
      } finally {
        await syncPendingMarkerSession(null);
        vi.unstubAllGlobals();
      }
    });

    it('clears pending marker data from the device even if remote sign-out fails', async () => {
      const device = new IDBFactory();
      vi.stubGlobal('indexedDB', device);
      const pendingCount = () => new Promise<number>((resolve, reject) => {
        const open = device.open('crx_field_marker_pending');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const count = db.transaction('creations').objectStore('creations').count();
          count.onerror = () => { db.close(); reject(count.error); };
          count.onsuccess = () => { db.close(); resolve(count.result); };
        };
      });
      try {
        const claims = btoa(JSON.stringify({ session_id: '33333333-3333-4333-8333-333333333333' }));
        mockGetSession.mockResolvedValue({ data: { session: makeSession({ access_token: `header.${claims}.signature` }) }, error: null });
        mockSignOut.mockRejectedValue(new Error('Offline'));
        const { result } = renderHook(() => useAuth(), { wrapper });
        await waitFor(() => expect(result.current.session?.user.id).toBe('user-123'));
        await reservePendingMarker('user-123', {
          id: '11111111-1111-4111-8111-111111111111', field_id: 'field-a', kind: 'gate', label: null,
          point_geojson: { type: 'Point', coordinates: [-89, 40] },
        });
        expect(await pendingCount()).toBe(2);
        await act(async () => { await result.current.signOut(); });
        expect(result.current.session).toBeNull();
        expect(await pendingCount()).toBe(0);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('does not restore a session after a network-failed signOut', async () => {
      mockSignOut.mockRejectedValue(new Error('Network error'));
      const session = makeSession();
      mockGetSession.mockResolvedValue({ data: { session }, error: null });
      mockProfileQuery({ data: makeProfile(), error: null });

      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});
      await act(async () => {});
      await act(async () => {});

      await act(async () => {
        await result.current.signOut();
      });

      const profileFetchCount = mockFrom.mock.calls.length;
      act(() => {
        triggerAuthChange('SIGNED_IN', makeSession({ access_token: 'stale-refreshed-token' }));
      });

      expect(result.current.session).toBeNull();
      expect(result.current.profile).toBeNull();
      expect(result.current.loading).toBe(false);
      expect(mockFrom).toHaveBeenCalledTimes(profileFetchCount);
    });
  });

  // ── fetchProfile retry logic ─────────────────────────────────────────

  describe('fetchProfile retry logic', () => {
    it('retries on profile fetch failure', async () => {
      const session = makeSession();
      mockGetSession.mockResolvedValue({ data: { session }, error: null });

      // First two calls fail, third succeeds
      let callCount = 0;
      const mockMaybeSingleRetry = vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount <= 2) {
          return Promise.resolve({ data: null, error: { message: 'DB error' } });
        }
        return Promise.resolve({ data: makeProfile(), error: null });
      });
      const mockEqRetry = vi.fn().mockReturnValue({ abortSignal: () => ({ maybeSingle: mockMaybeSingleRetry }) });
      const mockSelectRetry = vi.fn().mockReturnValue({ eq: mockEqRetry });
      mockFrom.mockReturnValue({ select: mockSelectRetry });

      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.useFakeTimers();
      const { result } = renderHook(() => useAuth(), { wrapper });

      // Flush getSession promise
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      // First attempt fails, waits 1s
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      // Second attempt fails, waits 2s
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      // Third attempt succeeds
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      expect(mockMaybeSingleRetry).toHaveBeenCalledTimes(3);
      expect(result.current.profile?.full_name).toBe('Test User');

      consoleSpy.mockRestore();
      vi.useRealTimers();
    });

    it('sets profile=null after all retries exhausted', async () => {
      const session = makeSession();
      mockGetSession.mockResolvedValue({ data: { session }, error: null });

      const mockMaybeSingleFail = vi.fn().mockResolvedValue({
        data: null,
        error: { message: 'DB error' },
      });
      const mockEqFail = vi.fn().mockReturnValue({ abortSignal: () => ({ maybeSingle: mockMaybeSingleFail }) });
      const mockSelectFail = vi.fn().mockReturnValue({ eq: mockEqFail });
      mockFrom.mockReturnValue({ select: mockSelectFail });

      vi.useFakeTimers();
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      // 3 attempts (initial + 2 retries)
      expect(mockMaybeSingleFail).toHaveBeenCalledTimes(3);
      expect(result.current.profile).toBeNull();
      expect(result.current.loading).toBe(false);

      consoleSpy.mockRestore();
      vi.useRealTimers();
    });
  });

  // ── Role derivation ──────────────────────────────────────────────────

  describe('role derivation', () => {
    it('derives role from profile.role', async () => {
      const session = makeSession();
      const profile = makeProfile({ role: 'sales_rep' });
      mockGetSession.mockResolvedValue({ data: { session }, error: null });
      mockProfileQuery({ data: profile, error: null });

      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});
      await act(async () => {});
      await act(async () => {});

      expect(result.current.role).toBe('sales_rep');
    });

    it('role is null when profile is null', async () => {
      mockGetSession.mockResolvedValue({ data: { session: null }, error: null });
      const { result } = renderHook(() => useAuth(), { wrapper });
      await act(async () => {});
      await act(async () => {});

      expect(result.current.role).toBeNull();
    });
  });
});
