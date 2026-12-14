import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ProductStockSplit from './ProductStockSplit';
import { splitErrorMessage } from './productStockSplitMessages';

const rpc = vi.hoisted(() => vi.fn());
// The "was it recorded?" read: from('product_stock_splits').select(...).eq(key).eq(actor).maybeSingle().
const lookup = vi.hoisted(() => ({ reply: vi.fn(), eqs: [] as unknown[][] }));
const from = vi.hoisted(() => vi.fn(() => {
  const chain = {
    select: () => chain,
    eq: (...args: unknown[]) => { lookup.eqs.push(args); return chain; },
    maybeSingle: () => lookup.reply(),
  };
  return chain;
}));
vi.mock('../../lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/db')>()),
  assertRpcResult: (data: unknown) => data,
  supabaseUntyped: { rpc, from },
}));
vi.mock('../../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ role: 'office', profile: { id: 'u1' } }) }));

const preview = {
  preview_hash: 'h1', source_name: 'Gen Blazer 2.5 gal', target_name: 'Player 2.5 gal', stock_unit: 'gal',
  container_size: 2.5, container_unit: 'gal', container_type: 'Jug', containers: 2, quantity: 5,
  source_before: 20, source_after: 15, source_prebooked: 0, source_held: 0, source_free_before: 20, target_before: 0, target_after: 5,
};
const receipt = { quantity: 5, stock_unit: 'gal', source_after: 15, target_after: 5, replayed: false };
const record = { source_product_id: 's1', target_product_id: 't1', containers: 2, quantity: 5, stock_unit: 'gal', source_after: 15, target_after: 5 };

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  globalThis.indexedDB = new IDBFactory();
});
afterEach(() => { rpc.mockReset(); lookup.reply.mockReset(); lookup.eqs.length = 0; from.mockClear(); });

// The alert shows before the saved retry finishes; the buttons unlock once it has.
const ready = () => waitFor(() => expect(screen.getByRole('button', { name: 'Confirm split' })).toBeEnabled());

async function fillAndPreview() {
  rpc.mockResolvedValueOnce({ data: { targets: [{ product_id: 't1', product_name: 'Player 2.5 gal' }] }, error: null });
  const onStockChanged = vi.fn();
  render(<ProductStockSplit productId="s1" productName="Gen Blazer 2.5 gal" profileId="u1" disabled={false} onStockChanged={onStockChanged} />);
  fireEvent.click(screen.getByRole('button', { name: 'Split stock…' }));
  fireEvent.change(await screen.findByLabelText('Move stock to'), { target: { value: 't1' } });
  fireEvent.change(screen.getByLabelText('Containers to move'), { target: { value: '2' } });
  fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'Player stock' } });
  rpc.mockResolvedValueOnce({ data: preview, error: null });
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  await screen.findByTestId('split-preview');
  return onStockChanged;
}

describe('Split stock', () => {
  it('shows the split-back rule, previews, then splits with the preview hash', async () => {
    const onStockChanged = await fillAndPreview();
    expect(screen.getByText(/even if you split it back/)).toBeVisible();
    rpc.mockResolvedValueOnce({ data: receipt, error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm split' }));
    expect(await screen.findByText(/Split complete: 5 gal moved to Player 2.5 gal/)).toBeVisible();
    expect(rpc).toHaveBeenLastCalledWith('split_product_stock', expect.objectContaining({
      p_source_product_id: 's1', p_target_product_id: 't1', p_containers: 2, p_lot_number: null,
      p_reason: 'Player stock', p_expected: { preview_hash: 'h1' }, p_idempotency_key: expect.any(String),
    }));
    expect(onStockChanged).toHaveBeenCalledOnce();
  });

  it('retries a lost reply with the same key', async () => {
    await fillAndPreview();
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'Failed to fetch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm split' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('the same split is never moved twice');
    await ready();
    rpc.mockResolvedValueOnce({ data: { ...receipt, replayed: true }, error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm split' }));
    expect(await screen.findByText(/Split already recorded/)).toBeVisible();
    const keys = rpc.mock.calls.filter(([name]) => name === 'split_product_stock').map(([, args]) => args.p_idempotency_key);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('keeps the choice and the key when the dialog is closed and reopened after a lost reply', async () => {
    await fillAndPreview();
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'Failed to fetch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm split' }));
    await screen.findByRole('alert');
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    rpc.mockResolvedValueOnce({ data: { targets: [{ product_id: 't1', product_name: 'Player 2.5 gal' }] }, error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Split stock…' }));
    expect(await screen.findByLabelText('Containers to move')).toHaveValue('2');
    expect(screen.getByLabelText(/Reason/)).toHaveValue('Player stock');
    expect(screen.getByLabelText(/Reason/)).toBeDisabled();
    expect(screen.getByLabelText('Containers to move')).toBeDisabled();
    // No new preview: once the first split used the stock, a fresh one could fail and hide the saved receipt.
    expect(screen.getByTestId('split-preview')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    rpc.mockResolvedValueOnce({ data: { ...receipt, replayed: true }, error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm split' }));
    expect(await screen.findByText(/Split already recorded/)).toBeVisible();
    const keys = rpc.mock.calls.filter(([name]) => name === 'split_product_stock').map(([, args]) => args.p_idempotency_key);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('keeps the lost split and its key across a page reload, and replays it', async () => {
    await fillAndPreview();
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'Failed to fetch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm split' }));
    await screen.findByRole('alert');
    await ready();
    cleanup(); // the reload: everything in memory is gone
    rpc.mockResolvedValueOnce({ data: { targets: [{ product_id: 't1', product_name: 'Player 2.5 gal' }] }, error: null });
    render(<ProductStockSplit productId="s1" productName="Gen Blazer 2.5 gal" profileId="u1" disabled={false} onStockChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Split stock…' }));
    expect(await screen.findByLabelText('Containers to move')).toHaveValue('2');
    expect(screen.getByLabelText('Containers to move')).toBeDisabled();
    expect(screen.getByTestId('split-preview')).toBeVisible();
    await ready();
    rpc.mockResolvedValueOnce({ data: { ...receipt, replayed: true }, error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm split' }));
    expect(await screen.findByText(/Split already recorded/)).toBeVisible();
    const calls = rpc.mock.calls.filter(([name]) => name === 'split_product_stock').map(([, args]) => args);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
  });

  it('offers Office the clear once a lost split is past its retry window', async () => {
    await fillAndPreview();
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'Failed to fetch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm split' }));
    await screen.findByRole('alert');
    await ready();
    expect(screen.queryByText(/clear this/)).toBeNull();
    cleanup();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 24 * 60 * 60 * 1000);
    try {
      rpc.mockResolvedValueOnce({ data: { targets: [{ product_id: 't1', product_name: 'Player 2.5 gal' }] }, error: null });
      render(<ProductStockSplit productId="s1" productName="Gen Blazer 2.5 gal" profileId="u1" disabled={false} onStockChanged={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: 'Split stock…' }));
      expect(await screen.findByText(/clear this/)).toBeVisible();
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps the saved split and its key when a retry is refused before the key is looked up', async () => {
    await fillAndPreview();
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'Failed to fetch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm split' }));
    await screen.findByRole('alert');
    await ready();
    rpc.mockResolvedValueOnce({ data: null, error: { code: 'PGRST301', message: 'JWT expired' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm split' }));
    await ready();
    expect(screen.getByLabelText('Containers to move')).toBeDisabled();
    rpc.mockResolvedValueOnce({ data: { ...receipt, replayed: true }, error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm split' }));
    expect(await screen.findByText(/Split already recorded/)).toBeVisible();
    const keys = rpc.mock.calls.filter(([name]) => name === 'split_product_stock').map(([, args]) => args.p_idempotency_key);
    expect(new Set(keys).size).toBe(1);
  });

  it('shows the unanswered split instead of confirming a different preview', async () => {
    await fillAndPreview();
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'Failed to fetch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm split' }));
    await screen.findByRole('alert');
    await ready();
    // The reply was lost; the user changes the amount and previews again on the same page.
    fireEvent.change(screen.getByLabelText('Containers to move'), { target: { value: '4' } });
    rpc.mockResolvedValueOnce({ data: { ...preview, preview_hash: 'other' }, error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await waitFor(() => expect(rpc.mock.calls.filter(([name]) => name === 'preview_product_stock_split')).toHaveLength(3));
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm split' }));
    expect(await screen.findByText(/earlier split that got no answer is shown again/)).toBeVisible();
    expect(screen.getByLabelText('Containers to move')).toHaveValue('2');
    expect(rpc.mock.calls.filter(([name]) => name === 'split_product_stock')).toHaveLength(1);
  });

  it('never saves catalog costs in the browser', async () => {
    rpc.mockResolvedValueOnce({ data: { targets: [{ product_id: 't1', product_name: 'Player 2.5 gal' }] }, error: null });
    render(<ProductStockSplit productId="s1" productName="Gen Blazer 2.5 gal" profileId="u1" disabled={false} onStockChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Split stock…' }));
    fireEvent.change(await screen.findByLabelText('Move stock to'), { target: { value: 't1' } });
    fireEvent.change(screen.getByLabelText('Containers to move'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'Player stock' } });
    rpc.mockResolvedValueOnce({ data: { ...preview, source_cost_cents: 1234, target_cost_cents: 1234, value_change_cents: 0 }, error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByText(/Catalog cost per gal/)).toBeVisible();
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'Failed to fetch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm split' }));
    await screen.findByRole('alert');
    await ready();
    cleanup();
    rpc.mockResolvedValueOnce({ data: { targets: [{ product_id: 't1', product_name: 'Player 2.5 gal' }] }, error: null });
    render(<ProductStockSplit productId="s1" productName="Gen Blazer 2.5 gal" profileId="u1" disabled={false} onStockChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Split stock…' }));
    expect(await screen.findByTestId('split-preview')).toBeVisible();
    expect(screen.queryByText(/Catalog cost per gal/)).toBeNull();
    expect(JSON.stringify({ ...window.localStorage })).not.toContain('cost_cents');
  });

  it('clears the saved split when the database refuses it', async () => {
    await fillAndPreview();
    rpc.mockResolvedValueOnce({ data: null, error: { code: 'P0001', message: 'STOCK_SPLIT_NOT_FREE: only 1 gal is free' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm split' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not enough free stock');
    await waitFor(() => expect(screen.getByLabelText('Containers to move')).not.toBeDisabled());
  });

  it('shows an admin the catalog costs from the preview, and Office none', async () => {
    rpc.mockResolvedValueOnce({ data: { targets: [{ product_id: 't1', product_name: 'Player 2.5 gal' }] }, error: null });
    render(<ProductStockSplit productId="s1" productName="Gen Blazer 2.5 gal" profileId="u1" disabled={false} onStockChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Split stock…' }));
    fireEvent.change(await screen.findByLabelText('Move stock to'), { target: { value: 't1' } });
    fireEvent.change(screen.getByLabelText('Containers to move'), { target: { value: '2' } });
    rpc.mockResolvedValueOnce({ data: { ...preview, source_cost_cents: 1000, target_cost_cents: 1250, value_change_cents: 1250 }, error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByText('$10.00 → $12.50')).toBeVisible();
    expect(screen.getByText('$12.50')).toBeVisible();
  });

  it('hides costs when the preview has none (Office)', async () => {
    await fillAndPreview();
    expect(screen.queryByText(/Catalog cost/)).toBeNull();
  });

  it('starts clean when reopened after a cancel', async () => {
    await fillAndPreview();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    rpc.mockResolvedValueOnce({ data: { targets: [{ product_id: 't1', product_name: 'Player 2.5 gal' }] }, error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Split stock…' }));
    expect(await screen.findByLabelText('Containers to move')).toHaveValue('');
    expect(screen.getByLabelText(/Reason/)).toHaveValue('');
  });

  it('re-previews when the stock changed, keeping the key', async () => {
    await fillAndPreview();
    rpc.mockResolvedValueOnce({ data: null, error: { code: 'P0001', message: 'STOCK_SPLIT_PREVIEW_CHANGED: stock changed' } });
    rpc.mockResolvedValueOnce({ data: { ...preview, preview_hash: 'h2', source_before: 18, source_after: 13 }, error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm split' }));
    await waitFor(() => expect(screen.getByText('18 → 13 gal')).toBeVisible());
    expect(screen.getByRole('alert')).toHaveTextContent('changed since your preview');
  });

  it('checks whether a lost split was recorded, by its own key, and shows the receipt', async () => {
    const onStockChanged = await fillAndPreview();
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'Failed to fetch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm split' }));
    await screen.findByRole('alert');
    await ready();
    const key = rpc.mock.calls.find(([name]) => name === 'split_product_stock')?.[1].p_idempotency_key;
    // Not found yet: still locked, told to retry.
    lookup.reply.mockResolvedValueOnce({ data: null, error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Check whether it was recorded' }));
    expect(await screen.findByText(/No split was found under this attempt yet/)).toBeVisible();
    expect(screen.getByLabelText('Containers to move')).toBeDisabled();
    // A read error keeps everything.
    lookup.reply.mockResolvedValueOnce({ data: null, error: { message: 'Failed to fetch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check whether it was recorded' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Could not reach CRX'));
    expect(screen.getByLabelText('Containers to move')).toBeDisabled();
    // A record that does not match the saved split is never shown as its receipt.
    lookup.reply.mockResolvedValueOnce({ data: { ...record, containers: 3 }, error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Check whether it was recorded' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Could not reach CRX'));
    expect(screen.queryByText(/Split already recorded/)).toBeNull();
    // Found: the receipt, the stock refresh, and the lock is gone.
    lookup.reply.mockResolvedValueOnce({ data: record, error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Check whether it was recorded' }));
    expect(await screen.findByText('Split already recorded: 5 gal moved to Player 2.5 gal.')).toBeVisible();
    expect(onStockChanged).toHaveBeenCalled();
    expect(from).toHaveBeenCalledWith('product_stock_splits');
    expect(lookup.eqs.at(-2)).toEqual(['idempotency_key', key]);
    expect(lookup.eqs.at(-1)).toEqual(['performed_by', 'u1']);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Done' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    rpc.mockResolvedValueOnce({ data: { targets: [{ product_id: 't1', product_name: 'Player 2.5 gal' }] }, error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Split stock…' }));
    expect(await screen.findByLabelText('Containers to move')).toHaveValue('');
    expect(screen.getByLabelText('Containers to move')).not.toBeDisabled();
  });

  it('past the retry window, a split not found points to the checked clear', async () => {
    await fillAndPreview();
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'Failed to fetch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm split' }));
    await screen.findByRole('alert');
    await ready();
    cleanup();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 24 * 60 * 60 * 1000);
    try {
      rpc.mockResolvedValueOnce({ data: { targets: [{ product_id: 't1', product_name: 'Player 2.5 gal' }] }, error: null });
      render(<ProductStockSplit productId="s1" productName="Gen Blazer 2.5 gal" profileId="u1" disabled={false} onStockChanged={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: 'Split stock…' }));
      expect(await screen.findByText(/safe retry window has passed/)).toBeVisible();
      lookup.reply.mockResolvedValueOnce({ data: null, error: null });
      fireEvent.click(screen.getByRole('button', { name: 'Check whether it was recorded' }));
      expect(await screen.findByText(/CRX checks again before it clears anything/)).toBeVisible();
      expect(screen.getByText(/clear this/, { selector: 'button' })).toBeVisible();
    } finally {
      clock.mockRestore();
    }
  });

  it('shows the receipt in a second tab after another tab resolved the same lost split', async () => {
    await fillAndPreview();
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'Failed to fetch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm split' }));
    await screen.findByRole('alert');
    await ready();
    // A second copy of the screen retries the same split and gets the receipt; the first copy is not told.
    rpc.mockResolvedValueOnce({ data: { targets: [{ product_id: 't1', product_name: 'Player 2.5 gal' }] }, error: null });
    const second = render(<ProductStockSplit productId="s1" productName="Gen Blazer 2.5 gal" profileId="u1" disabled={false} onStockChanged={vi.fn()} />);
    fireEvent.click(second.getAllByRole('button', { name: 'Split stock…' }).at(-1)!);
    const secondConfirm = await waitFor(() => {
      const button = screen.getAllByRole('button', { name: 'Confirm split' }).at(-1)!;
      expect(button).toBeEnabled();
      return button;
    });
    rpc.mockResolvedValueOnce({ data: { ...receipt, replayed: true }, error: null });
    fireEvent.click(secondConfirm);
    await waitFor(() => expect(screen.getAllByText(/Split already recorded/)).toHaveLength(1));
    // The first copy's retry is refused locally (no longer pending) and looks the split up instead of staying locked.
    lookup.reply.mockResolvedValueOnce({ data: record, error: null });
    fireEvent.click(screen.getAllByRole('button', { name: 'Confirm split' })[0]);
    await waitFor(() => expect(screen.getAllByText(/Split already recorded/)).toHaveLength(2));
    expect(rpc.mock.calls.filter(([name]) => name === 'split_product_stock')).toHaveLength(2);
  });

  // Several dialog openings in a row: allow for a loaded CI runner.
  const SLOW = { timeout: 5000 };
  it('reopened after another tab settled its split, it stays locked and can check again if the first check fails', async () => {
    await fillAndPreview();
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'Failed to fetch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm split' }));
    await screen.findByRole('alert', {}, SLOW);
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    // Another copy of the screen retries the same split and gets the receipt.
    rpc.mockResolvedValueOnce({ data: { targets: [{ product_id: 't1', product_name: 'Player 2.5 gal' }] }, error: null });
    const second = render(<ProductStockSplit productId="s1" productName="Gen Blazer 2.5 gal" profileId="u1" disabled={false} onStockChanged={vi.fn()} />);
    fireEvent.click(second.getAllByRole('button', { name: 'Split stock…' }).at(-1)!);
    const secondConfirm = await waitFor(() => {
      const button = screen.getAllByRole('button', { name: 'Confirm split' }).at(-1)!;
      expect(button).toBeEnabled();
      return button;
    }, SLOW);
    rpc.mockResolvedValueOnce({ data: { ...receipt, replayed: true }, error: null });
    fireEvent.click(secondConfirm);
    await screen.findByText(/Split already recorded/, {}, SLOW);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    second.unmount();
    // The first copy hears about it as another tab would (a storage event), then reopens; its first check fails.
    // The settled record is written asynchronously: signal only once it has landed.
    await waitFor(() => expect(Object.values(window.localStorage).some((v) => v.includes('"status":"resolved"'))).toBe(true), SLOW);
    for (const key of Object.keys(window.localStorage).filter((k) => k.startsWith('crx:uncertain-mutation:'))) {
      window.dispatchEvent(new StorageEvent('storage', { key, storageArea: window.localStorage }));
    }
    lookup.reply.mockResolvedValueOnce({ data: null, error: { message: 'Failed to fetch' } });
    rpc.mockResolvedValueOnce({ data: { targets: [{ product_id: 't1', product_name: 'Player 2.5 gal' }] }, error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Split stock…' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Could not reach CRX'), SLOW);
    await waitFor(() => expect(screen.getByLabelText('Containers to move')).toHaveValue('2'), SLOW);
    expect(screen.getByLabelText('Containers to move')).toBeDisabled();
    lookup.reply.mockResolvedValueOnce({ data: record, error: null });
    fireEvent.click(await screen.findByRole('button', { name: 'Check whether it was recorded' }, SLOW));
    expect(await screen.findByText(/Split already recorded/, {}, SLOW)).toBeVisible();
    expect(rpc.mock.calls.filter(([name]) => name === 'split_product_stock')).toHaveLength(2);
  }, 20000);

  it('a copy open before another tab sent its split can check that split and clear its lock', async () => {
    // This copy is already open (dialog closed) when another copy sends its split.
    const open = render(<ProductStockSplit productId="s1" productName="Gen Blazer 2.5 gal" profileId="u1" disabled={false} onStockChanged={vi.fn()} />);
    rpc.mockResolvedValueOnce({ data: { targets: [{ product_id: 't1', product_name: 'Player 2.5 gal' }] }, error: null });
    const sender = render(<ProductStockSplit productId="s1" productName="Gen Blazer 2.5 gal" profileId="u1" disabled={false} onStockChanged={vi.fn()} />);
    fireEvent.click(screen.getAllByRole('button', { name: 'Split stock…' }).at(-1)!);
    fireEvent.change(await screen.findByLabelText('Move stock to'), { target: { value: 't1' } });
    fireEvent.change(screen.getByLabelText('Containers to move'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'Player stock' } });
    rpc.mockResolvedValueOnce({ data: preview, error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await screen.findByTestId('split-preview');
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'Failed to fetch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm split' }));
    await screen.findByRole('alert', {}, SLOW);
    const key = rpc.mock.calls.find(([name]) => name === 'split_product_stock')?.[1].p_idempotency_key;
    sender.unmount();
    // The open copy hears about the saved split as another tab would (a storage event).
    for (const k of Object.keys(window.localStorage).filter((x) => x.startsWith('crx:uncertain-mutation:'))) {
      window.dispatchEvent(new StorageEvent('storage', { key: k, storageArea: window.localStorage }));
    }
    rpc.mockResolvedValueOnce({ data: { targets: [{ product_id: 't1', product_name: 'Player 2.5 gal' }] }, error: null });
    fireEvent.click(open.getByRole('button', { name: 'Split stock…' }));
    lookup.reply.mockResolvedValueOnce({ data: record, error: null });
    fireEvent.click(await screen.findByRole('button', { name: 'Check whether it was recorded' }, SLOW));
    expect(await screen.findByText(/Split already recorded/, {}, SLOW)).toBeVisible();
    expect(lookup.eqs.at(-2)).toEqual(['idempotency_key', key]);
    // The lock is gone: reopening starts clean.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Done' })).toBeEnabled(), SLOW);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    rpc.mockResolvedValueOnce({ data: { targets: [{ product_id: 't1', product_name: 'Player 2.5 gal' }] }, error: null });
    fireEvent.click(open.getByRole('button', { name: 'Split stock…' }));
    await waitFor(() => expect(screen.getByLabelText('Containers to move')).not.toBeDisabled(), SLOW);
    expect(screen.getByLabelText('Containers to move')).toHaveValue('');
    expect(rpc.mock.calls.filter(([name]) => name === 'split_product_stock')).toHaveLength(1);
  }, 20000);

  it('names the product a saved split belongs to when this dialog is on another product', async () => {
    await fillAndPreview();
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'Failed to fetch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm split' }));
    await screen.findByRole('alert');
    await ready();
    cleanup();
    rpc.mockResolvedValueOnce({ data: { targets: [{ product_id: 't1', product_name: 'Player 2.5 gal' }] }, error: null });
    render(<ProductStockSplit productId="s2" productName="Other 2.5 gal" profileId="u1" disabled={false} onStockChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Split stock…' }));
    expect(await screen.findByText(/A split from Gen Blazer 2\.5 gal got no answer and is saved\. Open Gen Blazer 2\.5 gal/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Check whether it was recorded' })).toBeNull();
  });

  it('shows exact cents sent as text, and says what Inventory Value leaves out', async () => {
    rpc.mockResolvedValueOnce({ data: { targets: [{ product_id: 't1', product_name: 'Player 2.5 gal' }] }, error: null });
    render(<ProductStockSplit productId="s1" productName="Gen Blazer 2.5 gal" profileId="u1" disabled={false} onStockChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Split stock…' }));
    fireEvent.change(await screen.findByLabelText('Move stock to'), { target: { value: 't1' } });
    fireEvent.change(screen.getByLabelText('Containers to move'), { target: { value: '2' } });
    rpc.mockResolvedValueOnce({ data: { ...preview, source_cost_cents: '1000', target_cost_cents: null, value_change_cents: '-9007199254740993' }, error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByText('$10.00 → none')).toBeVisible();
    expect(screen.getByText(/90,071,992,547,409\.93/)).toBeVisible();
    expect(screen.getByText('As on Inventory, stock below zero and a product with no cost (or a zero cost) are not counted.')).toBeVisible();
  });
});

describe('splitErrorMessage', () => {
  it('never tells the user to count a history mismatch', () => {
    const { message } = splitErrorMessage({ message: 'STOCK_SPLIT_HISTORY_MISMATCH: "X"\'s stock (5) does not match its history (4); count it first' });
    expect(message).toContain('Ask an admin to check the stock history');
    expect(message).not.toMatch(/count/i);
  });

  it('passes the free, booked and held amounts through', () => {
    expect(splitErrorMessage({ message: 'STOCK_SPLIT_NOT_FREE: only 4 gal of "X" is free (on hand 9 less 5 booked and 0 held)' }).message)
      .toBe('Not enough free stock: only 4 gal of "X" is free (on hand 9 less 5 booked and 0 held).');
  });

  it('words the brand refusal plainly', () => {
    expect(splitErrorMessage({ message: 'STOCK_SPLIT_BRANDS_DIFFER: x' }).message).toMatch(/brands don't match/);
  });

  it('says plainly when Products is turned off in Page Access', () => {
    expect(splitErrorMessage({ message: 'STOCK_SPLIT_PRODUCTS_PAGE_OFF: x' }).message).toMatch(/Products page is turned off/);
  });
});
