import { useState, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type FormEvent } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext';
import { ArrowLeft, CheckCircle, Loader2 } from 'lucide-react';
import { subscribe, getSnapshot, markRecoveryPageMounted, updateRecoveryPassword } from '../../lib/passwordRecovery';
import logoWhite from '../../assets/logo_3-01_(3).png';
import logoDark from '../../assets/logo_3-02_(2).png';

export default function ResetPasswordPage() {
  const navigate = useNavigate();
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [keepCheckOpen, setKeepCheckOpen] = useState(false);
  const recovery = useSyncExternalStore(subscribe, getSnapshot);
  const submitting = useRef(false);
  const mounted = useRef(true);

  useLayoutEffect(() => {
    mounted.current = true;
    const unmountRecovery = markRecoveryPageMounted();
    return () => {
      unmountRecovery();
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (recovery.state !== 'complete') return;
    const timer = setTimeout(() => {
      if (mounted.current && getSnapshot() === recovery) navigate('/', { replace: true });
    }, 2000);
    return () => clearTimeout(timer);
  }, [navigate, recovery]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting.current) return;
    setError('');

    if (password.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }

    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }

    submitting.current = true;
    setLoading(true);
    const result = await updateRecoveryPassword(password);
    if (!mounted.current) return;
    setLoading(false);
    submitting.current = false;
    if (result.kind === 'rejected' && getSnapshot().state === 'ready') setError(result.message);
  };

  if (recovery.state === 'interrupted') return <RecoveryExpired interrupted={recovery.sent ? 'sent' : 'unsent'} />;
  if (keepCheckOpen || recovery.state === 'unconfirmed') {
    return <RecoveryUnknown onSignOutStarting={() => setKeepCheckOpen(true)} />;
  }
  if (recovery.state === 'waiting') return <RecoveryWaiting />;
  if (recovery.state === 'none') return <RecoveryExpired />;

  return (
    <div className="min-h-screen bg-cream flex">
      <div className="hidden lg:flex lg:flex-1 bg-nav-dark relative overflow-hidden items-center justify-center">
        <div className="relative z-10 px-16">
          <img src={logoWhite} alt="Crop RX Solutions" className="h-14 w-auto mb-8" />
          <h2 className="text-3xl font-heading font-semibold text-white leading-tight mb-4">
            New
            <br />
            <span className="text-crx-green-on-dark">Password</span>
          </h2>
          <p className="text-gray-400 max-w-sm leading-relaxed">
            Choose a strong password for your account.
          </p>
        </div>
        <div className="absolute inset-0 opacity-5">
          <div className="absolute top-20 -left-10 w-64 h-64 rounded-full border-2 border-crx-green-on-dark" />
          <div className="absolute bottom-20 right-10 w-96 h-96 rounded-full border border-crx-green-on-dark" />
          <div className="absolute top-1/2 left-1/3 w-48 h-48 rounded-full border border-crx-green-on-dark" />
        </div>
      </div>

      <div className="flex-1 flex items-center justify-center px-6">
        <div className="w-full max-w-sm">
          <img src={logoDark} alt="Crop RX Solutions" className="h-12 w-auto mb-8 lg:hidden" />

          {recovery.state === 'complete' ? (
            <div className="text-center">
              <div className="mx-auto w-12 h-12 rounded-full bg-crx-green/10 flex items-center justify-center mb-4">
                <CheckCircle className="w-6 h-6 text-crx-green" />
              </div>
              <h2 className="text-2xl font-semibold font-heading text-nav-dark mb-2">
                Password Updated
              </h2>
              <p className="text-secondary text-sm">
                Redirecting you to the app...
              </p>
            </div>
          ) : (
            <>
              <h2 className="text-2xl font-semibold font-heading text-nav-dark mb-1">
                Set New <span className="split-heading-accent">Password</span>
              </h2>
              <p className="text-secondary text-sm mb-8">
                Enter your new password below
              </p>

              <form onSubmit={handleSubmit} className="space-y-4">
                {error && (
                  <div role="alert" className="px-4 py-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-600">
                    {error}
                  </div>
                )}

                <div>
                  <label htmlFor="new-password" className="block text-sm font-medium text-secondary mb-1">
                    New Password
                  </label>
                  <input
                    id="new-password"
                    type="password"
                    required
                    disabled={loading}
                    minLength={8}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="w-full px-3 py-2.5 text-sm border border-gray-200 rounded-lg
                      focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green
                      transition-colors"
                    placeholder="At least 8 characters"
                  />
                </div>

                <div>
                  <label htmlFor="confirm-password" className="block text-sm font-medium text-secondary mb-1">
                    Confirm Password
                  </label>
                  <input
                    id="confirm-password"
                    type="password"
                    required
                    disabled={loading}
                    minLength={8}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    className="w-full px-3 py-2.5 text-sm border border-gray-200 rounded-lg
                      focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green
                      transition-colors"
                    placeholder="Re-enter your password"
                  />
                </div>

                <button
                  type="submit"
                  disabled={loading}
                  className="w-full flex items-center justify-center gap-2 px-4 py-2.5
                    bg-crx-green text-white font-medium rounded-lg
                    hover:bg-crx-green-hover active:bg-crx-green-hover
                    disabled:opacity-50 transition-all duration-150 shadow-sm"
                >
                  {loading ? (
                    <Loader2 className="w-5 h-5 animate-spin" />
                  ) : (
                    'Update Password'
                  )}
                </button>
              </form>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function RecoveryWaiting() {
  return (
    <div role="status" aria-label="Checking your reset link" className="min-h-screen bg-cream flex items-center justify-center">
      <Loader2 className="w-8 h-8 text-crx-green animate-spin" />
    </div>
  );
}

function RecoveryExpired({ interrupted }: { interrupted?: 'sent' | 'unsent' }) {
  const { session } = useAuth();
  return (
    <div className="min-h-screen bg-cream flex items-center justify-center px-6">
      <div className="w-full max-w-sm text-center">
        <img src={logoDark} alt="Crop RX Solutions" className="h-12 w-auto mb-8 mx-auto" />
        <h2 className="text-2xl font-semibold font-heading text-nav-dark mb-2">
          {interrupted ? 'Your sign-in changed' : 'Link Expired'}
        </h2>
        <p className="text-secondary text-sm mb-6">
          {interrupted === 'unsent'
            ? 'Your new password was not sent. Request a new link to try again.'
            : interrupted === 'sent'
              ? 'Your new password may have been saved for the account you were resetting.'
              : 'This password reset link is invalid or has expired. Please request a new one.'}
        </p>
        <Link
          to="/forgot-password"
          className="inline-flex items-center justify-center gap-2 px-4 py-2.5
            bg-crx-green text-white font-medium rounded-lg
            hover:bg-crx-green-hover transition-all duration-150 shadow-sm"
        >
          Request New Link
        </Link>
        <p className="mt-4">
          <Link
            to={session ? '/' : '/login'}
            className="inline-flex items-center gap-2 text-sm text-crx-green hover:text-crx-green-hover font-medium"
          >
            <ArrowLeft className="w-4 h-4" />
            {session ? 'Back to Home' : 'Back to Sign In'}
          </Link>
        </p>
      </div>
    </div>
  );
}

function RecoveryUnknown({ onSignOutStarting }: { onSignOutStarting: () => void }) {
  const { session, signOut } = useAuth();
  const navigate = useNavigate();
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState(false);
  const signOutPending = useRef(false);
  const mounted = useRef(true);
  const requestedNewLink = useRef(false);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // Sign out acts on whoever is signed in on this device now, which another tab can change, so name them (#3060).
  const signedInEmail = session?.user?.email;
  const signOutAndCheck = async () => {
    if (signOutPending.current || getSnapshot().state === 'interrupted') return;
    signOutPending.current = true;
    onSignOutStarting();
    setSigningOut(true);
    setSignOutError(false);
    try {
      await signOut();
      if (mounted.current && !requestedNewLink.current) navigate('/login', { replace: true });
    } catch {
      if (mounted.current) setSignOutError(true);
    } finally {
      signOutPending.current = false;
      if (mounted.current) setSigningOut(false);
    }
  };
  return (
    <div className="min-h-screen bg-cream flex items-center justify-center px-6">
      <div className="w-full max-w-sm text-center">
        <img src={logoDark} alt="Crop RX Solutions" className="h-12 w-auto mb-8 mx-auto" />
        <h2 className="text-2xl font-semibold font-heading text-nav-dark mb-2">Check your new password</h2>
        <p className="text-secondary text-sm mb-6">We couldn't confirm whether your password changed. Sign out and sign in with your new password to check. If that fails, request a new link.</p>
        {signedInEmail && (
          <p className="text-sm text-nav-dark mb-4">Signed in on this device as <span className="font-medium break-all">{signedInEmail}</span>.</p>
        )}
        <button
          type="button"
          disabled={signingOut}
          onClick={() => void signOutAndCheck()}
          className="inline-flex items-center justify-center gap-2 px-4 py-2.5
            bg-crx-green text-white font-medium rounded-lg
            hover:bg-crx-green-hover disabled:opacity-50 transition-all duration-150 shadow-sm"
          aria-label={!signingOut && signedInEmail ? `Sign out ${signedInEmail}` : undefined}
        >
          {signingOut ? 'Signing out…' : 'Sign out'}
        </button>
        {signOutError && <p role="alert" className="mt-4 text-sm text-red-600">Could not sign out. Try again.</p>}
        <p className="mt-4">
          <Link
            to="/forgot-password"
            onClick={(event) => {
              if (event.button === 0 && !event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey) {
                requestedNewLink.current = true;
              }
            }}
            className="text-sm text-crx-green hover:text-crx-green-hover font-medium"
          >
            Request New Link
          </Link>
        </p>
      </div>
    </div>
  );
}
