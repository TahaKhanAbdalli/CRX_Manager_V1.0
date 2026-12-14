import { useRef, useState } from 'react';
import {
  UNCERTAIN_MUTATION_INTENT_CONFLICT,
  UNCERTAIN_MUTATION_RECONCILIATION_MESSAGE,
  UNCERTAIN_MUTATION_RETRY_EXPIRED,
  useUncertainMutationIntent,
} from '../../hooks/useUncertainMutationIntent';
import { assertRpcResult, supabaseUntyped } from '../../lib/db';
import { formatExactCents, formatExactCentsMinus } from '../../lib/money';
import { Sentry } from '../../lib/sentry';
import ClearExpiredIntentButton from '../ClearExpiredIntentButton';
import Button from '../ui/Button';
import Input from '../ui/Input';
import Modal from '../ui/Modal';
import Select from '../ui/Select';
import { ReasonField } from './ProductParentPanel';
import { isKnownSplitRefusal, splitErrorMessage } from './productStockSplitMessages';
import { savedSplitDiffers, splitLockState, useSplitRecordCheck } from './productStockSplitRecovery';

interface SplitTarget { product_id: string; product_name: string }

interface SplitPreview {
  preview_hash: string;
  source_name: string;
  target_name: string;
  stock_unit: string;
  container_size: number;
  container_unit: string;
  container_type: string;
  containers: number;
  quantity: number;
  source_before: number;
  source_after: number;
  source_prebooked: number;
  source_held: number;
  source_free_before: number;
  target_before: number;
  target_after: number;
  /** Admins only (catalog cost, never changed by a split); whole cents as text (20270422210000), a number before it. */
  source_cost_cents?: Cents;
  target_cost_cents?: Cents;
  /** The change in the Inventory Value total; null only from the database before 20270422210000 (a product had no cost). */
  value_change_cents?: Cents;
}

type Cents = string | number | null;

/** The exact split sent, saved in this browser until the database answers (it survives a reload). */
interface SplitIntent { target: string; containers: string; lot: string; reason: string; preview: SplitPreview }

interface SplitReceipt { quantity: number; stock_unit: string; source_after: number; target_after: number; replayed: boolean }

function SplitPreviewDetails({ preview }: { preview: SplitPreview }) {
  return (
    <dl className="grid grid-cols-2 gap-2 rounded-lg border border-gray-200 p-3" data-testid="split-preview">
      <dt className="text-secondary">Moving</dt>
      <dd className="font-medium">
        {preview.containers} × {preview.container_size} {preview.container_unit} {preview.container_type} = {preview.quantity} {preview.stock_unit}
      </dd>
      <dt className="text-secondary">{preview.source_name}</dt>
      <dd>{preview.source_before} → {preview.source_after} {preview.stock_unit}</dd>
      <dt className="text-secondary">Free before the split</dt>
      <dd>{preview.source_free_before} {preview.stock_unit} ({preview.source_prebooked} booked, {preview.source_held} held)</dd>
      <dt className="text-secondary">{preview.target_name}</dt>
      <dd>{preview.target_before} → {preview.target_after} {preview.stock_unit}</dd>
      {'source_cost_cents' in preview && <SplitCostRows preview={preview} />}
    </dl>
  );
}

// The browser's saved retry never keeps admin-only catalog costs (the account may be Office when it is reopened).
const withoutCosts = ({ source_cost_cents: _s, target_cost_cents: _t, value_change_cents: _v, ...rest }: SplitPreview): SplitPreview => rest;

// Refusals split_product_stock raises only after its replay-by-key lookup.
const refusedAfterReplay = (code: string | null) => code !== null && code.startsWith('STOCK_SPLIT_')
  && code !== 'STOCK_SPLIT_ROLE_REQUIRED' && code !== 'STOCK_SPLIT_PRODUCTS_PAGE_OFF';

// Exact whole cents: BigInt never rounds the text the database sends.
const cost = (cents: Cents | undefined) => (cents == null ? 'none' : formatExactCents(BigInt(cents)));
const hasCost = (cents: Cents | undefined) => cents != null && BigInt(cents) > 0n;

function SplitCostRows({ preview }: { preview: SplitPreview }) {
  const costMissing = !hasCost(preview.source_cost_cents) || !hasCost(preview.target_cost_cents);
  return (
    <>
      <dt className="text-secondary">Catalog cost per {preview.stock_unit} (not changed)</dt>
      <dd>{cost(preview.source_cost_cents)} → {cost(preview.target_cost_cents)}</dd>
      <dt className="text-secondary">Inventory Value change at catalog cost (estimate)</dt>
      <dd>
        {preview.value_change_cents == null ? 'Not known (a product has no cost)' : formatExactCentsMinus(BigInt(preview.value_change_cents))}
        <span className="block text-xs text-secondary">
          As on Inventory, stock below zero{costMissing ? ' and a product with no cost (or a zero cost) are' : ' is'} not counted.
        </span>
      </dd>
    </>
  );
}

function SplitDone({ done, productName, targetName }: { done: SplitReceipt; productName: string; targetName?: string }) {
  return (
    <div role="status" className="space-y-1">
      <p className="font-medium">
        Split {done.replayed ? 'already recorded' : 'complete'}: {done.quantity} {done.stock_unit} moved to {targetName}.
      </p>
      <p>
        After {done.replayed ? 'that split' : 'the split'}, {productName} had {done.source_after} {done.stock_unit} and {targetName} had {done.target_after} {done.stock_unit}.
      </p>
    </div>
  );
}

// The way out of an unanswered split: check its record, and past the retry window, the checked clear (shown only then).
function SavedSplitActions({ intent, ownSaved, checking, disabled, onCheck }: {
  intent: Parameters<typeof ClearExpiredIntentButton>[0]['intent']; ownSaved: boolean; checking: boolean; disabled: boolean; onCheck: () => void;
}) {
  return (
    <>
      {ownSaved && (
        <Button type="button" size="sm" variant="secondary" showChevron={false} loading={checking} disabled={disabled} onClick={onCheck}>
          Check whether it was recorded
        </Button>
      )}
      <ClearExpiredIntentButton intent={intent} operation="split_product_stock" />
    </>
  );
}

const MAX_CONTAINERS = 2147483647;
const isWhole = (value: string) => /^[1-9][0-9]*$/.test(value) && Number(value) <= MAX_CONTAINERS;

function SplitChoice({ targets, loading, locked, lockNote, target, containers, lot, reason, onTarget, onContainers, onLot, onReason }: {
  targets: SplitTarget[] | null; loading: boolean; locked: boolean; lockNote: string; target: string; containers: string; lot: string; reason: string;
  onTarget: (value: string) => void; onContainers: (value: string) => void; onLot: (value: string) => void; onReason: (value: string) => void;
}) {
  if (targets === null) return loading ? <p role="status" className="text-secondary">Loading matching products…</p> : null;
  if (targets.length === 0) return <p className="text-secondary">No other active product has matching brands, form and container, so this stock cannot be split.</p>;
  return (
    <fieldset disabled={locked} className="space-y-3">
      {locked && <p className="text-secondary">{lockNote}</p>}
      <Select id="split-target" label="Move stock to" value={target} placeholder="Choose a product"
        options={targets.map((option) => ({ value: option.product_id, label: option.product_name }))}
        onChange={(event) => onTarget(event.target.value)} />
      <Input id="split-containers" label="Containers to move" inputMode="numeric" value={containers}
        error={containers !== '' && !isWhole(containers) ? 'Enter a whole number, 1 or more' : undefined}
        onChange={(event) => onContainers(event.target.value.trim())} />
      <Input id="split-lot" label="Lot number (optional)" maxLength={100} value={lot} onChange={(event) => onLot(event.target.value)} />
      <ReasonField id="split-reason" label="Reason" value={reason} onChange={onReason} />
    </fieldset>
  );
}

/**
 * Split stock (#2835): moves whole containers at Main Warehouse from this size to a size whose brands
 * (name and EPA number) match. The database previews, checks the preview again under its locks, and posts
 * both ledger rows; this screen only collects the choice and shows the result.
 */
export default function ProductStockSplit({ productId, productName, profileId, disabled, disabledReason, onStockChanged }: {
  productId: string;
  productName: string;
  profileId: string;
  disabled: boolean;
  disabledReason?: string;
  onStockChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [targets, setTargets] = useState<SplitTarget[] | null>(null);
  const [target, setTarget] = useState('');
  const [containers, setContainers] = useState('');
  const [lot, setLot] = useState('');
  const [reason, setReason] = useState('');
  const [preview, setPreview] = useState<SplitPreview | null>(null);
  const [done, setDone] = useState<SplitReceipt | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef(0);
  // A confirm with no answer may have committed. Its exact split and key are saved in this browser (a reload
  // keeps them) and locked until a retry gets an answer; the database replays a split by its key.
  const splitIntent = useUncertainMutationIntent<SplitIntent>({
    operation: 'split_product_stock',
    userId: profileId,
    surface: 'product-stock-split',
    scope: productId,
    getIntentIdentity: (intent) => [productId, intent.target, intent.containers, intent.lot, intent.reason],
  });
  const frozen = splitIntent.isIntentResolved ? null : splitIntent.unresolvedIntent;
  // This tab still holds an unanswered split that another tab already settled: locked until its receipt is read here.
  const [peerSettled, setPeerSettled] = useState(false);
  const ownSaved = frozen !== null || peerSettled;
  const unsure = ownSaved || splitIntent.isForeignIntentLocked;
  const { foreignMessage, lockNote } = splitLockState(splitIntent);

  const fail = (err: unknown, context: string) => {
    const { code, message } = splitErrorMessage(err);
    if (!isKnownSplitRefusal(code)) Sentry.captureException(err, { extra: { context } });
    setError(message);
    return code;
  };

  function showSaved(saved: SplitIntent | null) {
    setTarget(saved?.target ?? '');
    setContainers(saved?.containers ?? '');
    setLot(saved?.lot ?? '');
    setReason(saved?.reason ?? '');
    setPreview(saved?.preview ?? null);
  }

  const { checking, check: lookUpSaved } = useSplitRecordCheck({
    intent: splitIntent, productId, profileId, onMessage: setError,
    onError: (err) => fail(err, 'product_stock_split_lookup'),
    onFound: (saved, row) => {
      setPeerSettled(false);
      showSaved(saved);
      setError('');
      setDone({ quantity: row.quantity, stock_unit: row.stock_unit, source_after: row.source_after, target_after: row.target_after, replayed: true });
      onStockChanged();
    },
  });

  async function openDialog() {
    // Another tab already got the receipt for this tab's unanswered split: show it rather than a blank form.
    const settledElsewhere = splitIntent.getIsIntentResolved() && splitIntent.getAttemptIdempotencyKey() !== null;
    setPeerSettled(settledElsewhere);
    if (settledElsewhere) void lookUpSaved(true);
    const mine = ++request.current;
    setOpen(true);
    setTargets(null);
    // Start clean, except after an unanswered confirm: that split, its preview and its key are retried as they
    // were (a new preview could fail once the first split has used the stock; the database replays by key first).
    showSaved(settledElsewhere ? splitIntent.getUnresolvedIntent() : frozen);
    setDone(null);
    setError('');
    setBusy(true);
    try {
      const reply = await supabaseUntyped.rpc('preview_product_stock_split', { p_source_product_id: productId });
      if (reply.error) throw reply.error;
      const data = assertRpcResult<{ targets: SplitTarget[] }>(reply.data, 'preview_product_stock_split');
      if (mine === request.current) setTargets(data.targets);
    } catch (err) {
      if (mine === request.current) fail(err, 'product_stock_split_targets');
    } finally {
      if (mine === request.current) setBusy(false);
    }
  }

  function close() {
    request.current++;
    setOpen(false);
  }

  async function loadPreview(keepError = false) {
    const mine = ++request.current;
    setBusy(true);
    setPreview(null);
    if (!keepError) setError('');
    try {
      const reply = await supabaseUntyped.rpc('preview_product_stock_split', {
        p_source_product_id: productId, p_target_product_id: target, p_containers: Number(containers),
      });
      if (reply.error) throw reply.error;
      const data = assertRpcResult<SplitPreview>(reply.data, 'preview_product_stock_split');
      if (typeof data.preview_hash !== 'string') throw new Error('Unexpected split preview');
      if (mine === request.current) setPreview(data);
    } catch (err) {
      if (mine === request.current) fail(err, 'product_stock_split_preview');
    } finally {
      if (mine === request.current) setBusy(false);
    }
  }

  async function showIntentError(err: unknown) {
    const message = err instanceof Error ? err.message : '';
    // Refused because the saved split is no longer pending here (another tab may have got its receipt): look it up.
    if (message === UNCERTAIN_MUTATION_INTENT_CONFLICT) { if (await lookUpSaved(false) === 'missing') setError(foreignMessage); }
    else if (message === UNCERTAIN_MUTATION_RETRY_EXPIRED) setError(UNCERTAIN_MUTATION_RECONCILIATION_MESSAGE);
    else fail(err, 'product_stock_split_intent');
  }

  async function confirm() {
    if (!preview || busy) return;
    if (splitIntent.isForeignIntentLocked) { setError(foreignMessage); return; }
    if (splitIntent.isRetryExpired) { setError(UNCERTAIN_MUTATION_RECONCILIATION_MESSAGE); return; }
    const saved = splitIntent.getUnresolvedIntent();
    if (saved && savedSplitDiffers(saved, { hash: preview.preview_hash, target, containers, lot, reason })) {
      // An earlier unanswered split (this page or another tab) is saved: show that one, so what is confirmed is what is on screen.
      showSaved(saved);
      setError('The earlier split that got no answer is shown again. Confirm to retry it; stock is never moved twice.');
      return;
    }
    setBusy(true);
    setError('');
    let sent: SplitIntent;
    let key: string;
    try {
      // A saved split is retried exactly as sent, only under its own key ('' never matches, so it fails closed).
      sent = await splitIntent.beginIntent(saved ?? { target, containers, lot: lot.trim(), reason: reason.trim(), preview: withoutCosts(preview) },
        saved ? { requireIdempotencyKey: splitIntent.getPendingIdempotencyKey() ?? '' } : undefined);
      key = splitIntent.getIdempotencyKey();
    } catch (err) {
      setBusy(false);
      await showIntentError(err);
      return;
    }
    try {
      const reply = await supabaseUntyped.rpc('split_product_stock', {
        p_source_product_id: productId,
        p_target_product_id: sent.target,
        p_containers: Number(sent.containers),
        p_lot_number: sent.lot || null,
        p_reason: sent.reason,
        p_expected: { preview_hash: sent.preview.preview_hash },
        p_idempotency_key: key,
      });
      if (reply.error) throw reply.error;
      const receipt = assertRpcResult<SplitReceipt>(reply.data, 'split_product_stock');
      setDone(receipt);
      onStockChanged();
      // If this fails the split stays saved; retrying it only replays the receipt.
      await splitIntent.resolveIntent().catch((err) => Sentry.captureException(err, { extra: { context: 'product_stock_split_resolve' } }));
    } catch (err) {
      const code = fail(err, 'product_stock_split_confirm');
      // A retry refused before the database looked up its key (signed out, role or Page Access) says nothing about the
      // first try, which may have committed: keep the saved split and its key.
      if (saved && !refusedAfterReplay(code)) { setBusy(false); return; }
      // A database refusal rolled everything back and clears the saved split; anything else may have committed.
      const outcome = await splitIntent.classifyFailure(err);
      setBusy(false);
      // Show the new numbers for a fresh confirm.
      if (outcome !== 'uncertain' && code === 'STOCK_SPLIT_PREVIEW_CHANGED') await loadPreview(true);
      return;
    }
    setBusy(false);
  }

  const choiceReady = target !== '' && isWhole(containers);
  const waiting = busy || checking;
  const canConfirm = preview != null && reason.trim() !== '' && !waiting;
  const changeChoice = (apply: () => void) => { apply(); setPreview(null); setError(''); };

  return (
    <>
      <Button type="button" size="sm" variant="secondary" showChevron={false} disabled={disabled || open} title={disabledReason}
        onClick={() => void openDialog()}>
        Split stock…
      </Button>
      <Modal open={open} onClose={close} closeDisabled={waiting} size="large" title={`Split stock: ${productName}`}
        footer={<>
          <Button type="button" variant="secondary" disabled={waiting} onClick={close}>{done ? 'Done' : 'Cancel'}</Button>
          {!done && (preview
            ? <Button type="button" loading={busy} disabled={!canConfirm} onClick={() => void confirm()}>Confirm split</Button>
            : <Button type="button" variant="secondary" loading={busy} disabled={!choiceReady || busy || !targets?.length} onClick={() => void loadPreview()}>Preview</Button>)}
        </>}
      >
        <div className="space-y-3 text-sm">
          <p className="text-secondary">
            Moves whole containers at Main Warehouse from this product to a product with matching brands (name and EPA number).
            Total stock, cost and receipts stay as they are; both products&apos; stock history shows the move.
          </p>
          <p className="rounded-lg border border-amber-200 bg-amber-50 p-2 text-amber-900">
            Once you split stock out of this product, CRX refuses to reverse its earlier receipts or stock counts that added stock, or cancel its earlier returns, even if you split it back; correct the stock with a stock adjustment instead.
          </p>
          {error && <p role="alert" className="text-red-700 dark:text-red-300">{error}</p>}
          {!done && <SavedSplitActions intent={splitIntent} ownSaved={ownSaved} checking={checking} disabled={waiting}
            onCheck={() => void lookUpSaved(true)} />}
          {done ? (
            <SplitDone done={done} productName={productName} targetName={preview?.target_name} />
          ) : (
            <fieldset disabled={busy} className="space-y-3">
              <SplitChoice targets={targets} loading={busy} locked={unsure} lockNote={lockNote} target={target} containers={containers} lot={lot} reason={reason}
                onTarget={(value) => changeChoice(() => setTarget(value))} onContainers={(value) => changeChoice(() => setContainers(value))}
                onLot={setLot} onReason={setReason} />
              {preview && <SplitPreviewDetails preview={preview} />}
            </fieldset>
          )}
        </div>
      </Modal>
    </>
  );
}
