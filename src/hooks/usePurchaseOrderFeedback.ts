import { useEffect, useLayoutEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import { useToast } from '../components/ui/Toast';
import { supabase } from '../lib/db';

const pendingRecoveryUsers = new Map<string, (() => void) | null>();
const recoveryListeners = new Set<() => void>();
export const PURCHASE_ORDERS_CHANGED = 'purchase-orders-changed';
const RECOVERY_MESSAGE = 'A purchase order update may have completed. Check the order list before retrying.';
const withoutOrderNumbers = (message: string) => message.replace(/\bPO-[A-Z0-9-]+\b/gi, 'purchase order');

function takeRecovery(userId: string) {
  pendingRecoveryUsers.get(userId)?.();
  return pendingRecoveryUsers.delete(userId);
}

function queueRecovery(userId: string, onVerified?: () => void) {
  if (!pendingRecoveryUsers.has(userId)) pendingRecoveryUsers.set(userId, null);
  // A result can arrive on a page without a purchasing listener. Wait for a
  // verified session there too, without showing another account the result.
  if (onVerified && !pendingRecoveryUsers.get(userId)) {
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      if (session?.user.id === userId && takeRecovery(userId)) onVerified();
    });
    pendingRecoveryUsers.set(userId, () => subscription.unsubscribe());
  }
  for (const listener of recoveryListeners) listener();
}

// Router paths are case-insensitive and tolerate trailing slashes.
function sameRoute(left: string, right: string) {
  return left.replace(/\/+$/, '').toLowerCase() === right.replace(/\/+$/, '').toLowerCase();
}

// A late PO reply still belongs to its sender, even after another page opens.
export function usePurchaseOrderFeedback(userId: string | undefined) {
  const { toast } = useToast();
  const location = useLocation();
  const current = useRef<typeof location | null>(null);
  const owner = useRef(userId);
  useLayoutEffect(() => {
    owner.current = userId;
    current.current = location;
    return () => { current.current = null; };
  }, [location, userId]);

  useEffect(() => {
    if (!userId) return;
    let active = true;
    const checkRecovery = () => {
      if (!pendingRecoveryUsers.has(userId)) return;
      void supabase.auth.getSession().then(({ data, error }) => {
        if (active && !error && data.session?.user.id === userId && takeRecovery(userId)) {
          toast('warning', RECOVERY_MESSAGE);
        }
      }).catch(() => undefined);
    };
    recoveryListeners.add(checkRecovery);
    const { data: { subscription } } = supabase.auth.onAuthStateChange(checkRecovery);
    checkRecovery();
    return () => {
      active = false;
      recoveryListeners.delete(checkRecovery);
      subscription.unsubscribe();
    };
  }, [toast, userId]);

  const showRecoveryIfOwned = () => {
    if (!userId) return;
    if (current.current && owner.current === userId) {
      toast('warning', RECOVERY_MESSAGE);
      return;
    }
    queueRecovery(userId, () => toast('warning', RECOVERY_MESSAGE));
  };
  // The sender may have moved outside purchasing, where no recovery listener is mounted.
  const readSenderSession = async () => {
    try {
      const result = await supabase.auth.getSession();
      if (!result.error || current.current) return result;
    } catch (error) {
      if (current.current) throw error;
    }
    return supabase.auth.getSession();
  };
  const notify = (variant: Parameters<typeof toast>[0], message: string, awayMessage = RECOVERY_MESSAGE) => {
    if (!userId) return;
    const senderLocation = location;
    void readSenderSession().then(({ data, error }) => {
      if (error) {
        showRecoveryIfOwned();
        return;
      }
      if (data.session?.user.id === userId) {
        const stayedOnSender = !!senderLocation && current.current === senderLocation && owner.current === userId;
        toast(variant, stayedOnSender || variant === 'success' ? withoutOrderNumbers(message) : awayMessage);
      } else {
        queueRecovery(userId);
      }
    }).catch(showRecoveryIfOwned);
  };
  const isCurrentAtLocation = (pathname: string, search: string) =>
    current.current?.pathname === pathname
    && current.current.search === search
    && owner.current === userId;
  const isCurrentAtPath = (pathname: string) =>
    !!current.current && sameRoute(current.current.pathname, pathname) && owner.current === userId;

  return { isCurrentAtLocation, isCurrentAtPath, notify };
}
