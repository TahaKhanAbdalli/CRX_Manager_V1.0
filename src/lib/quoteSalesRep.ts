import { useCallback, useEffect, useState } from 'react';
import { hasRpcCode, RpcErrorCodes, supabaseUntyped } from './db';

/**
 * The quote's "Sales rep" box (Quote Page Upgrades PR 3b; contract docs/plans/2026-12-13-quote-sales-rep-CONTRACT.md).
 * save_quote (20270426170000) enforces who may set it; this only decides what the screen offers and prints.
 */

/** A person in the staff directory (profile_public_view): inactive people too, so a saved rep who left keeps a name. */
export interface StaffMember { id: string; full_name: string; role: string; is_active: boolean }

export type StaffLoad = 'loading' | 'ready' | 'failed';

/** The whole staff directory, by name. Its own read, so the order screens' rep list (sales reps only) is unchanged. */
export function useStaffDirectory(enabled: boolean): { staff: StaffMember[]; load: StaffLoad; retry: () => void } {
  const [staff, setStaff] = useState<StaffMember[]>([]);
  const [load, setLoad] = useState<StaffLoad>('loading');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setLoad('loading');
    void Promise.resolve(supabaseUntyped.from('profile_public_view').select('id, full_name, role, is_active').order('full_name'))
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error || !Array.isArray(data)) { setLoad('failed'); return; }
        setStaff(data.filter((p) => p.id && p.full_name) as StaffMember[]);
        setLoad('ready');
      })
      .catch(() => { if (!cancelled) setLoad('failed'); });
    return () => { cancelled = true; };
  }, [enabled, attempt]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { staff, load, retry };
}

/** Who may be named on a quote: an active sales rep or admin (the server's _assert_quote_rep_eligible_20270426). */
export function isEligibleRep(person: StaffMember | undefined): boolean {
  return !!person && person.is_active && (person.role === 'sales_rep' || person.role === 'admin');
}

/** The customer's assigned rep when eligible, else nobody (the server's admin default, _quote_new_rep_20270426). */
export function customerRepDefault(assignedRepId: string | null | undefined, staff: StaffMember[]): string | null {
  if (!assignedRepId) return null;
  return isEligibleRep(staff.find((p) => p.id === assignedRepId)) ? assignedRepId : null;
}

export const NO_REP = 'none';

/**
 * The box's choices. An admin: nobody, every eligible person, and the current and saved reps even if no longer eligible
 * (named, marked inactive, never silently blanked, and a pick can go back to them). A rep: nobody, themself, and the
 * quote's current rep, marked inactive the same way.
 */
export function repOptions(opts: { staff: StaffMember[]; currentIds: (string | null)[]; isAdmin: boolean; self: { id: string; name: string } | null }) {
  const { staff, isAdmin, self } = opts;
  const kept = new Set(opts.currentIds.filter((id): id is string => !!id));
  const label = (p: StaffMember) => (isEligibleRep(p) ? p.full_name : `${p.full_name} (inactive)`);
  const people = isAdmin
    ? staff.filter((p) => isEligibleRep(p) || kept.has(p.id)).map((p) => ({ value: p.id, label: label(p) }))
    : [
      ...(self ? [{ value: self.id, label: self.name }] : []),
      ...staff.filter((p) => kept.has(p.id) && p.id !== self?.id).map((p) => ({ value: p.id, label: label(p) })),
    ];
  return [{ value: NO_REP, label: 'No sales rep' }, ...people];
}

/** The PDF's "Prepared by": the quote's rep, else its creator, else nothing (Mason 2026-12-10). */
export function preparedByName(repId: string | null, creatorId: string | null, staff: StaffMember[], self: { id: string; name: string } | null): string | undefined {
  const nameOf = (id: string | null) => (id ? (staff.find((p) => p.id === id)?.full_name ?? (self?.id === id ? self.name : undefined)) : undefined);
  return (repId ? nameOf(repId) : nameOf(creatorId))?.trim() || undefined;
}

/** A save refused for its rep, in plain words; null when the error is something else. */
export function quoteRepErrorMessage(error: unknown): string | null {
  if (hasRpcCode(error, RpcErrorCodes.QUOTE_REP_NOT_ALLOWED)) {
    return 'You can only put your own name on your own quote, only when it has no sales rep, and not on a rolled-over booking. Ask an admin to change the sales rep.';
  }
  if (hasRpcCode(error, RpcErrorCodes.QUOTE_REP_NOT_ELIGIBLE)) {
    return 'That person is no longer an active sales rep or admin. Pick another sales rep and save again.';
  }
  if (hasRpcCode(error, RpcErrorCodes.QUOTE_REP_INVALID)) {
    return 'The sales rep could not be read. Reload the quote, pick the sales rep again and save.';
  }
  return null;
}
