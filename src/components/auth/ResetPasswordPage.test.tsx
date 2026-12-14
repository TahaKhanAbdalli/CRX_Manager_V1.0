import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router-dom';
import ResetPasswordPage from './ResetPasswordPage';

const recovery = vi.hoisted(() => ({
  snapshot: { state: 'none' } as { state: string; sent?: boolean },
  update: vi.fn(),
  listeners: new Set<() => void>(),
}));
vi.mock('../../lib/passwordRecovery', () => ({
  subscribe: (listener: () => void) => {
    recovery.listeners.add(listener);
    return () => recovery.listeners.delete(listener);
  },
  getSnapshot: () => recovery.snapshot,
  markRecoveryPageMounted: () => () => {},
  updateRecoveryPassword: recovery.update,
}));

const auth = vi.hoisted(() => ({ email: null as string | null, loading: false, signOut: vi.fn(async () => {}) }));
vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ session: auth.email ? { user: { email: auth.email } } : null, loading: auth.loading, signOut: auth.signOut }),
}));

beforeEach(() => {
  recovery.snapshot = { state: 'ready' };
  recovery.update.mockReset();
  auth.email = null;
  auth.loading = false;
  auth.signOut.mockReset().mockResolvedValue(undefined);
});

function publish(state: string) {
  recovery.snapshot = { state, sent: true };
  recovery.listeners.forEach((listener) => listener());
}

function show(loadNewLink?: () => Promise<null>) {
  const router = createMemoryRouter([
    { path: '/reset-password', element: <ResetPasswordPage /> },
    { path: '/forgot-password', loader: loadNewLink, element: <label>Email Address<input name="email" /></label> },
    { path: '/login', element: <h1>Sign In</h1> },
    { path: '/', element: <h1>Home</h1> },
  ], { initialEntries: ['/reset-password'] });
  return render(<RouterProvider router={router} />);
}
function fill() {
  fireEvent.change(screen.getByLabelText('New Password'), { target: { value: 'password1' } });
  fireEvent.change(screen.getByLabelText('Confirm Password'), { target: { value: 'password1' } });
}

describe('ResetPasswordPage', () => {
  it('shows expired without an attempt', () => { recovery.snapshot = { state: 'none' }; show(); expect(screen.getByText('Link Expired')).toBeInTheDocument(); });
  it.each([
    [null, 'Back to Sign In', '/login'],
    ['pat@example.com', 'Back to Home', '/'],
  ])('links an expired reset to the destination for the current session', (email, label, path) => {
    auth.email = email;
    recovery.snapshot = { state: 'none' };
    show();
    expect(screen.getByRole('link', { name: label })).toHaveAttribute('href', path);
  });
  it.each([
    [null, 'Back to Sign In', '/login'],
    ['pat@example.com', 'Back to Home', '/'],
  ])('updates the return link when session loading finishes with %s', (email, label, path) => {
    auth.loading = true;
    recovery.snapshot = { state: 'none' };
    const { rerender } = render(<MemoryRouter><ResetPasswordPage /></MemoryRouter>);
    expect(screen.getByRole('link', { name: 'Back to Sign In' })).toHaveAttribute('href', '/login');
    auth.loading = false;
    auth.email = email;
    rerender(<MemoryRouter><ResetPasswordPage /></MemoryRouter>);
    expect(screen.getByRole('link', { name: label })).toHaveAttribute('href', path);
  });
  it('shows the home link while a signed-in profile is loading', () => {
    auth.email = 'pat@example.com';
    auth.loading = true;
    recovery.snapshot = { state: 'none' };
    show();
    expect(screen.getByRole('link', { name: 'Back to Home' })).toHaveAttribute('href', '/');
  });
  it('shows the form for a ready attempt', () => { show(); expect(screen.getByLabelText('New Password')).toBeInTheDocument(); });
  it('sends only one request on double submit', () => {
    recovery.update.mockReturnValue(new Promise(() => {}));
    show(); fill();
    const form = screen.getByRole('button', { name: 'Update Password' }).closest('form')!;
    fireEvent.submit(form); fireEvent.submit(form);
    expect(recovery.update).toHaveBeenCalledTimes(1);
  });
  it('locks both password fields while the submitted password is pending and unlocks them on rejection', async () => {
    const pending = Promise.withResolvers<{ kind: string; message: string }>();
    recovery.update.mockReturnValue(pending.promise);
    show(); fill();
    fireEvent.click(screen.getByRole('button', { name: 'Update Password' }));
    expect(recovery.update).toHaveBeenCalledWith('password1');
    const password = screen.getByLabelText('New Password');
    const confirmation = screen.getByLabelText('Confirm Password');
    expect(password).toBeDisabled();
    expect(confirmation).toBeDisabled();

    await act(async () => pending.resolve({ kind: 'rejected', message: 'Choose a stronger password' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Choose a stronger password');
    expect(password).toBeEnabled();
    expect(confirmation).toBeEnabled();
  });
  it('ignores a busy result', async () => {
    recovery.update.mockResolvedValue({ kind: 'busy' });
    show(); fill(); fireEvent.submit(screen.getByRole('button', { name: 'Update Password' }).closest('form')!);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Update Password' })).toBeEnabled());
    expect(screen.queryByText('Password Updated')).not.toBeInTheDocument();
  });
  it('says an interrupted save was never sent and keeps both exits', () => {
    recovery.snapshot = { state: 'interrupted', sent: false };
    show();
    expect(screen.getByText(/your new password was not sent/i)).toBeInTheDocument();
    expect(screen.queryByText(/may have been saved/i)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Request New Link' })).toHaveAttribute('href', '/forgot-password');
    expect(screen.getByRole('link', { name: 'Back to Sign In' })).toHaveAttribute('href', '/login');
  });

  it.each(['ok', 'unknown', 'rejected'])('keeps the interrupted screen after a late %s result', async (kind) => {
    const pending = Promise.withResolvers<{ kind: string; message?: string }>();
    recovery.update.mockReturnValue(pending.promise);
    show(); fill(); fireEvent.click(screen.getByRole('button', { name: 'Update Password' }));
    auth.email = 'another@example.com';
    act(() => publish('interrupted'));
    await act(async () => pending.resolve({ kind, message: 'Old request error' }));
    expect(screen.getByRole('heading', { name: 'Your sign-in changed' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to Home' })).toHaveAttribute('href', '/');
    expect(screen.queryByText('Password Updated')).not.toBeInTheDocument();
    expect(screen.queryByText('Check your new password')).not.toBeInTheDocument();
    expect(screen.getByText(/may have been saved/i)).toBeInTheDocument();
    expect(screen.queryByText('Old request error')).not.toBeInTheDocument();
  });

  it.each([false, true])('redirects after success only if sign-in stays current (interrupted: %s)', async (interrupted) => {
    vi.useFakeTimers();
    try {
      recovery.update.mockImplementation(async () => {
        publish('complete');
        return { kind: 'ok' };
      });
      show(); fill();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Update Password' })));
      expect(screen.getByRole('heading', { name: 'Password Updated' })).toBeInTheDocument();
      if (interrupted) act(() => publish('interrupted'));
      await act(async () => vi.advanceTimersByTimeAsync(2000));
      expect(screen.getByRole('heading', {
        name: interrupted ? 'Your sign-in changed' : 'Home',
      })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  async function showUnknown(loadNewLink?: () => Promise<null>) {
    auth.email = 'pat@example.com';
    recovery.update.mockImplementation(async () => {
      publish('unconfirmed');
      return { kind: 'unknown' };
    });
    show(loadNewLink); fill(); fireEvent.click(screen.getByRole('button', { name: 'Update Password' }));
    return screen.findByRole('button', { name: 'Sign out pat@example.com' });
  }

  it('names the account that Sign out will sign out on the check screen (#3060)', async () => {
    const button = await showUnknown();
    expect(await screen.findByText('pat@example.com')).toBeInTheDocument();
    expect(screen.getByText(/Signed in on this device as/)).toBeInTheDocument();
    fireEvent.click(button);
    expect(await screen.findByRole('heading', { name: 'Sign In' })).toBeInTheDocument();
    expect(auth.signOut).toHaveBeenCalledTimes(1);
  });

  it('shows the check screen when a remount still has an unconfirmed attempt', async () => {
    recovery.snapshot = { state: 'unconfirmed' };
    show();
    expect(screen.getByRole('heading', { name: 'Check your new password' })).toBeInTheDocument();
    expect(screen.queryByLabelText('New Password')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('heading', { name: 'Sign In' })).toBeInTheDocument();
  });

  it('retires the check screen if another account takes over after an unconfirmed save', async () => {
    const signOut = await showUnknown();
    auth.email = 'another@example.com';
    act(() => {
      publish('interrupted');
      signOut.click();
    });
    expect(screen.getByRole('heading', { name: 'Your sign-in changed' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /sign out/i })).not.toBeInTheDocument();
    expect(auth.signOut).not.toHaveBeenCalled();
  });

  it('prevents overlapping sign-outs and keeps the newer form and its typed email', async () => {
    const signOut = await showUnknown();
    const pending = Promise.withResolvers<void>();
    auth.signOut.mockImplementation(() => {
      auth.email = null;
      publish('none');
      return pending.promise;
    });
    act(() => {
      signOut.click();
      signOut.click();
    });
    expect(auth.signOut).toHaveBeenCalledTimes(1);
    expect(signOut).toBeDisabled();
    fireEvent.click(screen.getByRole('link', { name: 'Request New Link' }));
    fireEvent.change(screen.getByLabelText('Email Address'), { target: { value: 'keep@example.com' } });
    await act(async () => pending.resolve());
    expect(screen.getByLabelText('Email Address')).toHaveValue('keep@example.com');
  });

  it('keeps Request New Link when sign-out finishes before the new route renders', async () => {
    const newLink = Promise.withResolvers<null>();
    const signOut = await showUnknown(() => newLink.promise);
    const pending = Promise.withResolvers<void>();
    auth.signOut.mockImplementation(() => {
      publish('none');
      return pending.promise;
    });
    fireEvent.click(signOut);
    fireEvent.click(screen.getByRole('link', { name: 'Request New Link' }));
    expect(screen.queryByLabelText('Email Address')).not.toBeInTheDocument();
    await act(async () => pending.resolve());
    expect(screen.queryByRole('heading', { name: 'Sign In' })).not.toBeInTheDocument();
    await act(async () => newLink.resolve(null));
    expect(screen.getByLabelText('Email Address')).toBeInTheDocument();
  });
});
