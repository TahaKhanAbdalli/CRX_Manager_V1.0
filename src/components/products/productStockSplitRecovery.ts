import { useState } from 'react';
import { UNCERTAIN_MUTATION_OTHER_SURFACE_MESSAGE } from '../../hooks/useUncertainMutationIntent';
import { supabaseUntyped } from '../../lib/db';
import { Sentry } from '../../lib/sentry';

// "Was it recorded?" and lock wording for an unanswered Split stock confirm (#2998).

/** The split's own database record (RLS: admins, and Office whose Products page is on). */
export interface SplitRecord {
  source_product_id: string; target_product_id: string; containers: number;
  quantity: number; stock_unit: string; source_after: number; target_after: number;
}

/** What the screen saved for a retry (ProductStockSplit's SplitIntent). */
export interface SavedSplit { target: string; containers: string; lot: string; reason: string; preview: { preview_hash: string } }

const NOT_FOUND_YET = 'No split was found under this attempt yet. Confirm to retry it; it is posted at most once.';
const NOT_FOUND_EXPIRED = "No split was found under this attempt. If this product's stock history shows no such move, "
  + 'use "I checked the records — clear this" below; CRX checks again before it clears anything.';

/** The caller's own split saved under this key, or null; throws on a read error (which proves nothing either way). */
async function readSplitRecord(key: string, profileId: string): Promise<SplitRecord | null> {
  const reply = await supabaseUntyped.from('product_stock_splits')
    .select('source_product_id, target_product_id, containers, quantity, stock_unit, source_after, target_after')
    .eq('idempotency_key', key).eq('performed_by', profileId).maybeSingle();
  if (reply.error) throw reply.error;
  const row = reply.data as SplitRecord | null;
  return row;
}

/** A record is this saved split's receipt only if it moved the same stock (a damaged browser record must not borrow one). */
const recordMatches = (row: SplitRecord, productId: string, saved: SavedSplit) =>
  row.source_product_id === productId && row.target_product_id === saved.target && String(row.containers) === saved.containers;

/** True when what is on screen is not the saved unanswered split, so confirming would send something else. */
export const savedSplitDiffers = (saved: SavedSplit, form: { hash: string; target: string; containers: string; lot: string; reason: string }) =>
  saved.preview.preview_hash !== form.hash || saved.target !== form.target || saved.containers !== form.containers
  || saved.lot !== form.lot.trim() || saved.reason !== form.reason.trim();

/** A split saved on another product can only be retried there: name it when the saved preview has its name. */
const foreignSplitMessage = (sourceName: string | undefined) => (sourceName
  ? `A split from ${sourceName} got no answer and is saved. Open ${sourceName} and retry or check it there; stock is never moved twice.`
  : UNCERTAIN_MUTATION_OTHER_SURFACE_MESSAGE);

/** What the locked form says, and the refusal for a split saved on another product. */
export function splitLockState(intent: {
  isForeignIntentLocked: boolean; isRetryExpired: boolean; foreignRequest: { intent: { preview?: { source_name?: string } } } | null;
}): { foreignMessage: string; lockNote: string } {
  const foreignMessage = foreignSplitMessage(intent.foreignRequest?.intent.preview?.source_name);
  if (intent.isForeignIntentLocked) return { foreignMessage, lockNote: foreignMessage };
  return {
    foreignMessage,
    lockNote: intent.isRetryExpired
      ? 'The last confirm got no answer and its safe retry window has passed. Check whether it was recorded.'
      : 'The last confirm got no answer, so it may have gone through. Confirm the same split again, or check whether it was recorded; the choices stay locked until then.',
  };
}

/** The parts of useUncertainMutationIntent the check reads. */
interface AttemptAccess<T> {
  getAttemptIdempotencyKey: () => string | null;
  getUnresolvedIntent: () => T | null;
  resolveIntent: () => Promise<void>;
  isRetryExpired: boolean;
}

/**
 * "Was it recorded?": reads this screen's own unanswered attempt by its key. Found and matching the saved split, it
 * reports the receipt and resolves the attempt. Not found never means it failed (it may still be saving, or be hidden).
 */
export function useSplitRecordCheck<T extends SavedSplit>({ intent, productId, profileId, onFound, onMessage, onError }: {
  intent: AttemptAccess<T>; productId: string; profileId: string;
  onFound: (saved: T, row: SplitRecord) => void; onMessage: (message: string) => void; onError: (err: unknown) => void;
}) {
  const [checking, setChecking] = useState(false);
  /** 'found' (receipt shown, attempt resolved), 'missing' (no record yet), or 'error' (already reported). */
  async function check(reportMissing: boolean): Promise<'found' | 'missing' | 'error'> {
    const key = intent.getAttemptIdempotencyKey();
    const saved = intent.getUnresolvedIntent();
    if (!key || !saved) return 'missing';
    setChecking(true);
    if (reportMissing) onMessage('');
    try {
      const row = await readSplitRecord(key, profileId);
      if (!row) {
        if (reportMissing) onMessage(intent.isRetryExpired ? NOT_FOUND_EXPIRED : NOT_FOUND_YET);
        return 'missing';
      }
      if (!recordMatches(row, productId, saved)) throw new Error('STOCK_SPLIT_RECORD_MISMATCH: the saved split does not match its database record');
      onFound(saved, row);
      // Only the attempt this read was for (another tab may have saved a new one meanwhile).
      if (intent.getAttemptIdempotencyKey() === key) {
        await intent.resolveIntent().catch((err) => Sentry.captureException(err, { extra: { context: 'product_stock_split_lookup_resolve' } }));
      }
      return 'found';
    } catch (err) {
      onError(err);
      return 'error';
    } finally {
      setChecking(false);
    }
  }
  return { checking, check };
}
