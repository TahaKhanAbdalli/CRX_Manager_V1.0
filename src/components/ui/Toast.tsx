import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CheckCircle2, AlertCircle, AlertTriangle, Info, X } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';

type ToastType = 'success' | 'error' | 'info' | 'warning';

interface Toast {
  id: number;
  type: ToastType;
  message: string;
  sticky?: boolean;
}

/** sticky: stays until the user dismisses it (for a note they must act on later, not a passing confirmation). */
type ToastOptions = { sticky?: boolean };

interface ToastContextValue {
  toast: (type: ToastType, message: string, options?: ToastOptions) => void;
}

const ToastContext = createContext<ToastContextValue>({ toast: () => {} });

// eslint-disable-next-line react-refresh/only-export-components
export function useToast() {
  return useContext(ToastContext);
}

const icons: Record<ToastType, ReactNode> = {
  success: <CheckCircle2 className="w-5 h-5" />,
  error: <AlertCircle className="w-5 h-5" />,
  info: <Info className="w-5 h-5" />,
  warning: <AlertTriangle className="w-5 h-5" />,
};

const iconCircle: Record<ToastType, string> = {
  success: 'bg-emerald-50 text-emerald-700',
  error: 'bg-red-50 text-red-700',
  info: 'bg-sky-50 text-sky-800',
  warning: 'bg-amber-50 text-amber-800',
};

// A coloured left edge so the type reads at a glance, even before the icon.
const accent: Record<ToastType, string> = {
  success: 'border-l-emerald-600',
  error: 'border-l-red-600',
  info: 'border-l-sky-600',
  warning: 'border-l-amber-500',
};

let nextId = 0;

// The mounted provider's toast, for library code that runs outside React (PDF generators).
let providerToast: ToastContextValue['toast'] | null = null;

// eslint-disable-next-line react-refresh/only-export-components
export function toastOutsideReact(type: ToastType, message: string) {
  providerToast?.(type, message);
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  // Hide timers are cleared on unmount so none fires after the provider (or a test's DOM) is gone.
  const hideTimers = useRef(new Set<ReturnType<typeof setTimeout>>());

  const addToast = useCallback((type: ToastType, message: string, options?: ToastOptions) => {
    const id = nextId++;
    setToasts((prev) => [...prev, { id, type, message, sticky: options?.sticky }]);
    if (options?.sticky) return;
    const timer = setTimeout(() => {
      hideTimers.current.delete(timer);
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4000);
    hideTimers.current.add(timer);
  }, []);

  // A sticky note belongs to whoever was signed in: drop it on sign-out or a user switch.
  const userId = useAuth()?.session?.user?.id ?? null;
  useEffect(() => {
    setToasts((prev) => (prev.some((t) => t.sticky) ? prev.filter((t) => !t.sticky) : prev));
  }, [userId]);

  useEffect(() => {
    const timers = hideTimers.current;
    return () => { timers.forEach(clearTimeout); timers.clear(); };
  }, []);

  const removeToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  // Memoized so consumers don't re-render on every toast (the wrapping object
  // used to be rebuilt each render even though addToast itself was stable).
  // The destructured `toast` function consumers put in effect deps was already
  // stable — an identity-UNSTABLE stub in tests is what produces the
  // load-fail→toast→reload infinite loop; Toast.loopguard.test.tsx pins the
  // real-provider behavior.
  const contextValue = useMemo(() => ({ toast: addToast }), [addToast]);

  useEffect(() => {
    providerToast = addToast;
    return () => { if (providerToast === addToast) providerToast = null; };
  }, [addToast]);

  return (
    <ToastContext.Provider value={contextValue}>
      {children}
      {/* Where they always were (phone: above the bottom nav; md+: bottom right), so they never cover a
          page's header buttons. While a dialog is open (any Modal marks its panel data-modal-panel) a
          dialog's footer buttons sit at the bottom, so toasts move to the top: inset from the right on
          phone (clear of the X), top centre below the app header from md up. */}
      <div
        data-toast-viewport
        className="fixed inset-x-3 bottom-[calc(4.5rem+env(safe-area-inset-bottom)+0.75rem)] z-[100] flex flex-col gap-2 md:inset-x-auto md:bottom-4 md:right-4 [body:has([data-modal-panel])_&]:bottom-auto [body:has([data-modal-panel])_&]:top-[calc(env(safe-area-inset-top)+0.75rem)] [body:has([data-modal-panel])_&]:max-md:right-[4.5rem] [body:has([data-modal-panel])_&]:md:top-[4.75rem] [body:has([data-modal-panel])_&]:md:right-1/2 [body:has([data-modal-panel])_&]:md:translate-x-1/2"
        role="status"
        aria-live="polite"
      >
        {toasts.map((t) => (
          <div
            key={t.id}
            role={t.type === 'error' ? 'alert' : 'status'}
            aria-live={t.type === 'error' ? 'assertive' : 'polite'}
            className={`
              flex min-w-0 w-full items-center gap-3 rounded-xl border border-l-4 border-gray-200 ${accent[t.type]} bg-white py-2 pl-3 pr-1.5 shadow-lg md:w-auto md:max-w-sm md:py-3 md:pr-3
              motion-safe:transition-[translate,opacity] motion-safe:duration-200 starting:opacity-0 max-md:starting:-translate-y-2 md:starting:translate-x-4
            `}
          >
            <span aria-hidden="true" className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${iconCircle[t.type]}`}>{icons[t.type]}</span>
            <p className="min-w-0 break-words text-[15px] font-medium leading-snug text-nav-dark md:text-sm">{t.message}</p>
            <button
              onClick={() => removeToast(t.id)}
              aria-label="Dismiss notification"
              className="ml-auto inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-gray-400 hover:text-gray-600 md:h-8 md:w-8 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-crx-green focus-visible:ring-offset-2"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
