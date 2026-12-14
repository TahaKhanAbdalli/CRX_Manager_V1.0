/** M14: the customer's opening balances for Customer › Financials (get_customer_opening_balances: names for admins only). */
import { useCallback, useEffect, useState } from 'react';
import { Sentry } from '../../lib/sentry';
import { toSentryError } from '../../lib/sentryError';
import { loadOpeningBalances, type OpeningBalance } from '../../lib/openingBalances';
import { useAuth } from '../../contexts/AuthContext';

const EXPECTED_REFUSAL = /^(CUSTOMER_SCOPE_DENIED|PAGE_ACCESS_DENIED)\b/;

export function useOpeningBalances(customerId: string | undefined, active: boolean) {
  const { profile } = useAuth();
  // Kept with the customer, the viewer and the reload it answers (Sol r8): another customer's lines, names read while an
  // admin, or the snapshot before a reload never show as this one's.
  const owner = `${customerId}|${profile?.id}|${profile?.role}`;
  const [tick, setTick] = useState(0);
  const [loaded, setLoaded] = useState<{ owner: string; tick: number; items: OpeningBalance[]; failed?: boolean } | null>(null);
  useEffect(() => {
    if (!customerId || !active) return;
    let live = true;
    // A failed read (or a rep not on the customer's split) only leaves the lines out; the balance comes from aging.
    loadOpeningBalances(customerId).then((items) => { if (live) setLoaded({ owner, tick, items }); })
      .catch((err) => {
        // A rep not on the split, or a role with Customers hidden, is refused as expected: no lines, no report.
        const expected = EXPECTED_REFUSAL.test(String((err as { message?: unknown } | null)?.message ?? ''));
        if (!expected) Sentry.captureException(toSentryError(err), { extra: { context: 'm14_opening_balances' } });
        if (live) setLoaded({ owner, tick, items: [], failed: !expected });
      });
    return () => { live = false; };
  }, [customerId, active, tick, owner]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  const ready = !!loaded && loaded.owner === owner && loaded.tick === tick;
  // ready: this customer's list has been read or has failed (the dialog's Record waits for it; a failure is said there).
  return { items: ready ? loaded.items : [], ready, failed: ready && !!loaded.failed, reload };
}
