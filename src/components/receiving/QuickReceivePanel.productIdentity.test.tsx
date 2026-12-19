import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import QuickReceivePanel from './QuickReceivePanel';
import { Sentry } from '../../lib/sentry';
import { downloadReceivingPdf } from '../../lib/receivingPdf';
import { notifyDamagedReceiving } from '../../lib/notificationTriggers';

const mocks = vi.hoisted(() => ({
  balance: vi.fn(),
  rpc: vi.fn(),
  toast: vi.fn(),
}));

const siblings = [
  {
    id: 'product-a',
    product_name: 'Same Name',
    sku: 'SKU-A',
    vendor: 'Vendor A',
    is_active: true,
    product_family: { name: 'Family A' },
    packaging_variant: 'Jug',
    container_size: 2.5,
    container_unit: 'GL',
    inventory_unit: 'GAL',
    return_policy: 'returnable',
  },
  {
    id: 'product-b',
    product_name: 'Same Name',
    sku: 'SKU-B',
    vendor: 'Vendor B',
    is_active: true,
    product_family: { name: 'Family B' },
    packaging_variant: 'Drum',
    container_size: 30,
    container_unit: 'GL',
    inventory_unit: 'GAL',
    return_policy: 'non_returnable',
  },
];

function productQuery(rows: unknown[] = siblings) {
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'in', 'order', 'range']) builder[method] = vi.fn(() => builder);
  builder.then = (resolve: (value: unknown) => void) =>
    Promise.resolve({ data: rows, error: null }).then(resolve);
  return builder;
}

async function seedPendingIntent(storageKey: string, record: unknown): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('crx_durable_mutation_intents', 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains('intents')) {
        request.result.createObjectStore('intents', { keyPath: 'storageKey' });
      }
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const transaction = db.transaction('intents', 'readwrite');
      transaction.objectStore('intents').put({ storageKey, record });
      transaction.oncomplete = () => {
        db.close();
        resolve();
      };
      transaction.onerror = () => {
        db.close();
        reject(transaction.error);
      };
      transaction.onabort = () => {
        db.close();
        reject(transaction.error);
      };
    };
  });
}

vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ profile: { id: 'user-1', full_name: 'Receiver' } }),
}));

vi.mock('../ui/Toast', () => ({
  useToast: () => ({ toast: mocks.toast }),
}));

vi.mock('../../lib/db', async () => {
  const actual = await vi.importActual<typeof import('../../lib/db')>('../../lib/db');
  return { ...actual, supabase: {
    // Only Main Warehouse is an active warehouse (KI-85).
    from: vi.fn((table: string) => {
      if (table === 'purchase_order_items') return mocks.balance();
      return productQuery(table === 'warehouses' ? [{ name: 'Main Warehouse' }] : siblings);
    }),
    rpc: mocks.rpc,
  } };
});

vi.mock('../../lib/notificationTriggers', () => ({
  notifyDamagedReceiving: vi.fn(),
}));
vi.mock('../../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));
vi.mock('../../lib/receivingPdf', () => ({ downloadReceivingPdf: vi.fn() }));

describe('QuickReceivePanel Product identity', () => {
  afterEach(() => vi.restoreAllMocks());
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.balance.mockReturnValue(productQuery([{ id: 'first', quantity_ordered: 10, quantity_received: 0 }, { id: 'second', quantity_ordered: 15, quantity_received: 0 }]));
    vi.mocked(Sentry.captureException).mockReset();
    window.sessionStorage.clear();
    window.localStorage.clear();
    globalThis.indexedDB = new IDBFactory();
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === 'match_quick_receive_items') {
        return {
          data: [{
            product_id: 'product-b',
            product_name: 'Same Name',
            quantity_requested: 3,
            quantity_unmatched: 0,
            has_multiple_costs: false,
            allocations: [{
              po_item_id: 'po-item-for-b',
              purchase_order_id: 'po-b',
              po_number: 'PO-B',
              unit_size: 'Case',
              quantity_allocated: 3,
              unit_cost: 25,
            }],
          }],
          error: null,
        };
      }
      if (name === 'receive_po_items') {
        return { data: { receiving_record_ids: ['receiving-b'] }, error: null };
      }
      return { data: null, error: new Error(`Unexpected RPC ${name}`) };
    });
  });

  it('does not replace an edit screen with a receipt finishing its PDF', async () => {
    let finishPdf!: () => void;
    vi.mocked(downloadReceivingPdf).mockImplementationOnce(() => new Promise<void>((resolve) => { finishPdf = resolve; }));
    render(<MemoryRouter><QuickReceivePanel /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Add Product' }));
    fireEvent.click(await screen.findByRole('button', { name: /select product/i }));
    fireEvent.click(await screen.findByRole('button', { name: /SKU-B.*Family B/i }));
    fireEvent.change(screen.getByRole('spinbutton', { name: /quantity received/i }), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: /review & match/i }));
    fireEvent.click(await screen.findByRole('button', { name: /confirm & receive/i }));
    await waitFor(() => expect(downloadReceivingPdf).toHaveBeenCalledTimes(1));

    const back = screen.getByRole('button', { name: /back to edit/i });
    expect(back).toBeDisabled();
    fireEvent.click(back);
    expect(back).toBeDisabled();
    await act(async () => { finishPdf(); });

    expect(await screen.findByText(/successfully received 1 item allocation/i)).toBeInTheDocument();
    expect(mocks.toast.mock.calls.filter(([type]) => type === 'success')).toHaveLength(1);
    expect(mocks.rpc.mock.calls.filter(([name]) => name === 'receive_po_items')).toHaveLength(1);
  });

  it.each(['split', 'reversed', 'server', 'override', 'filled', 'stale', 'missing', 'leave'])('sends Short only on partial allocations for %s', async (scenario) => {
    const split = scenario === 'split' || scenario === 'reversed';
    mocks.rpc.mockResolvedValueOnce({ data: [{
      product_id: 'product-b', product_name: 'Same Name', quantity_requested: 13, quantity_unmatched: 0,
      has_multiple_costs: !split, allocations: [
        { po_item_id: 'first', po_number: 'PO-A', unit_size: 'case', po_remaining_before: 10, quantity_allocated: 10, unit_cost: 10 },
        { po_item_id: 'second', po_number: 'PO-B', po_remaining_before: split ? 6 : scenario === 'filled' ? 13 : 15,
          quantity_allocated: 3, unit_cost: split ? 10 : 20 },
      ],
    }], error: null });
    const { unmount } = render(<MemoryRouter><QuickReceivePanel /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Add Product' }));
    fireEvent.click(await screen.findByRole('button', { name: /select product/i }));
    fireEvent.click(await screen.findByRole('button', { name: /SKU-B.*Family B/i }));
    fireEvent.change(screen.getByRole('spinbutton', { name: /quantity received/i }), { target: { value: '13' } });
    fireEvent.click(screen.getByRole('button', { name: /expand details/i }));
    fireEvent.change(screen.getByRole('option', { name: 'Short' }).parentElement!, { target: { value: 'short' } });
    fireEvent.click(screen.getByRole('button', { name: /review & match/i }));
    if (!split) fireEvent.click(await screen.findByRole('radio', { name: /PO-B/ }));
    const confirm = await screen.findByRole('button', { name: /confirm & receive/i });
    expect(screen.getByText(/13 total received/i)).toBeInTheDocument();
    if (split) expect(screen.getByText(/PO unit.*case.*stock unit.*GAL.*without conversion/i)).toBeInTheDocument();
    if (scenario === 'reversed') {
      mocks.balance.mockReturnValue(productQuery([
        { id: 'first', quantity_ordered: 12, quantity_received: 0 },
        { id: 'second', quantity_ordered: 6, quantity_received: 0 },
      ]));
      fireEvent.click(confirm);
      expect(await screen.findByRole('alert')).toHaveTextContent(/balance changed/i);
      expect(confirm).toBeDisabled();
      expect(mocks.rpc).not.toHaveBeenCalledWith('receive_po_items', expect.anything());
      return;
    }
    if (scenario === 'server') {
      mocks.rpc.mockResolvedValueOnce({ data: null, error: { code: 'P0001', message: 'RECEIVING_SHORT_FILLS_LINE: stale' } });
      fireEvent.click(confirm);
      expect(await screen.findByRole('alert')).toHaveTextContent(/check the current PO balance/i);
      expect(confirm).toBeDisabled();
      return;
    }
    if (scenario === 'filled') {
      expect(screen.getByRole('alert')).toHaveTextContent(/choose Good.*balance/i);
      expect(confirm).toBeDisabled();
      return;
    }
    if (scenario === 'leave') {
      fireEvent.click(confirm);
      unmount();
      await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('warning', expect.stringMatching(/closed before.*sent/i)));
      expect(mocks.rpc).not.toHaveBeenCalledWith('receive_po_items', expect.anything());
      return;
    }
    if (scenario === 'stale' || scenario === 'missing') {
      mocks.balance.mockReturnValue(productQuery(scenario === 'missing' ? [] : [
        { id: 'second', quantity_ordered: 15, quantity_received: 2 },
      ]));
      fireEvent.click(confirm);
      expect(await screen.findByRole('alert')).toHaveTextContent(scenario === 'missing' ? /could not verify/i : /balance changed/i);
      expect(confirm).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: /back to edit/i }));
      fireEvent.change(screen.getByRole('option', { name: 'Good' }).parentElement!, { target: { value: 'good' } });
      fireEvent.click(screen.getByRole('button', { name: /review & match/i }));
      expect(await screen.findByRole('button', { name: /confirm & receive/i })).toBeEnabled();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(mocks.rpc).not.toHaveBeenCalledWith('receive_po_items', expect.anything());
      return;
    }
    fireEvent.click(confirm);
    await screen.findByRole('button', { name: 'Receive Another Shipment' });
    const payload = mocks.rpc.mock.calls.find(([name]) => name === 'receive_po_items')?.[1].p_items;
    expect(payload).toMatchObject(scenario === 'split' ? [
      { po_item_id: 'first', quantity: 10, condition: 'good' },
      { po_item_id: 'second', quantity: 3, condition: 'short' },
    ] : [{ po_item_id: 'second', quantity: 13, condition: 'short' }]);
  });

  it.each([false, true])('distinguishes siblings and receives only the returned PO allocation, cleanup blocked=%s', async (cleanupBlocked) => {
    let cleanupSpy: ReturnType<typeof vi.spyOn> | undefined;
    if (cleanupBlocked) {
      // beforeEach explicitly resets this module-factory mock before every test.
      vi.mocked(Sentry.captureException).mockImplementation((_error, context) => {
        if (context && typeof context === 'object' && 'tags' in context && context.tags?.source === 'durable-intent-resolve') throw new Error('Reporting transport failed');
        return 'captured';
      });
      const removeItem = Storage.prototype.removeItem;
      cleanupSpy = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, key: string) {
        if (this === window.sessionStorage && key.startsWith('crx:uncertain-mutation-ack:v1:')) {
          throw new Error('Acknowledgment cleanup blocked');
        }
        return removeItem.call(this, key);
      });
    }
    render(
      <MemoryRouter>
        <QuickReceivePanel />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Add Product' }));
    fireEvent.click(await screen.findByRole('button', { name: /select product/i }));

    const siblingA = await screen.findByRole('button', { name: /SKU-A.*Family A/i });
    const siblingB = screen.getByRole('button', { name: /SKU-B.*Family B/i });
    expect(siblingA).toBeInTheDocument();
    fireEvent.click(siblingB);
    fireEvent.change(screen.getByRole('spinbutton', { name: /quantity received/i }), {
      target: { value: '3' },
    });
    fireEvent.click(screen.getByRole('button', { name: /review & match \(1 item\)/i }));

    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith(
      'match_quick_receive_items',
      expect.objectContaining({
        p_items: [{ product_id: 'product-b', quantity: 3, lot_number: null }],
      }),
    ));
    fireEvent.click(await screen.findByRole('button', { name: /confirm & receive/i }));

    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith(
      'receive_po_items',
      expect.objectContaining({
        p_items: [expect.objectContaining({
          po_item_id: 'po-item-for-b',
          quantity: 3,
        })],
      }),
    ));
    if (cleanupBlocked) {
      await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('warning', expect.stringContaining('receipt was saved once')));
      expect(screen.getByText(/these goods were recorded once/i)).toBeInTheDocument();
      expect(screen.queryByText(/shipment received!/i)).toBeNull();
      expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ tags: expect.objectContaining({ source: 'durable-intent-resolve', operation: 'receive_po_items' }) }));
      expect(screen.queryByRole('button', { name: 'Receive Another Shipment' })).toBeNull();
      expect(screen.getByRole('button', { name: /back to edit/i })).toBeDisabled();
      expect(mocks.toast.mock.calls.filter(([kind]) => kind === 'success')).toEqual([]);
      expect(mocks.toast.mock.calls.filter(([kind]) => kind === 'error')).toEqual([]);
      await waitFor(() => expect(downloadReceivingPdf).toHaveBeenCalledTimes(1));
      expect(downloadReceivingPdf).toHaveBeenCalledWith(expect.objectContaining({
        items: [expect.objectContaining({ unit_size: 'Case', stock_unit: 'GAL', quantity_received: 3 })],
      }));
      const receivingCalls = mocks.rpc.mock.calls.filter(([name]) => name === 'receive_po_items');
      expect(receivingCalls).toHaveLength(1);
      const args = receivingCalls[0][1] as { p_idempotency_key: string };
      const acknowledgmentKey = Object.keys(window.sessionStorage).find((key) => key.startsWith('crx:uncertain-mutation-ack:v1:'));
      expect(acknowledgmentKey).toBeDefined();
      expect(window.sessionStorage.getItem(acknowledgmentKey!)).toContain(args.p_idempotency_key);
      const setItem = Storage.prototype.setItem;
      const preparationSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
        if (this === window.localStorage && key.startsWith('crx:uncertain-mutation:v4:') && key.includes('receive_po_items')) throw new Error('Retry preparation storage unavailable');
        return setItem.call(this, key, value);
      });
      fireEvent.click(screen.getByRole('button', { name: /retry exact receiving/i }));
      await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringContaining('These goods were already recorded once.')));
      expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringContaining('Do not receive these goods again on another device.'));
      expect(mocks.rpc.mock.calls.filter(([name]) => name === 'receive_po_items')).toHaveLength(1);
      expect(screen.getByText(/these goods were recorded once/i)).toBeInTheDocument();
      expect(window.sessionStorage.getItem(acknowledgmentKey!)).toContain(args.p_idempotency_key);
      preparationSpy.mockRestore();
      cleanupSpy?.mockRestore();
      fireEvent.click(screen.getByRole('button', { name: /retry exact receiving/i }));
      expect(await screen.findByText(/successfully received 1 item allocation/i)).toBeInTheDocument();
      const replayCalls = mocks.rpc.mock.calls.filter(([name]) => name === 'receive_po_items');
      expect(replayCalls).toHaveLength(2);
      expect(replayCalls[1][1]).toEqual(args);
      expect(downloadReceivingPdf).toHaveBeenCalledTimes(1);

      // Only after A's cleanup succeeds may B become a new receipt, with B's
      // allocation and a new key instead of a hidden replay of A.
      mocks.rpc.mockImplementation(async (name: string) => name === 'match_quick_receive_items'
        ? { data: [{
          product_id: 'product-a', product_name: 'Same Name', quantity_requested: 2,
          quantity_unmatched: 0, has_multiple_costs: false,
          allocations: [{ po_item_id: 'po-item-for-a', purchase_order_id: 'po-a', po_number: 'PO-A', quantity_allocated: 2, unit_cost: 25 }],
        }], error: null }
        : { data: { receiving_record_ids: [] }, error: null });
      fireEvent.click(screen.getByRole('button', { name: 'Receive Another Shipment' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Add Product' }));
      fireEvent.click(await screen.findByRole('button', { name: /select product/i }));
      fireEvent.click(await screen.findByRole('button', { name: /SKU-A.*Family A/i }));
      fireEvent.change(screen.getByRole('spinbutton', { name: /quantity received/i }), { target: { value: '2' } });
      fireEvent.click(screen.getByRole('button', { name: /review & match \(1 item\)/i }));
      fireEvent.click(await screen.findByRole('button', { name: /confirm & receive/i }));
      expect(await screen.findByText(/successfully received 1 item allocation/i)).toBeInTheDocument();
      const finalCalls = mocks.rpc.mock.calls.filter(([name]) => name === 'receive_po_items');
      expect(finalCalls).toHaveLength(3);
      const nextArgs = finalCalls[2][1] as { p_items: Array<{ po_item_id: string; quantity: number }>; p_idempotency_key: string };
      expect(nextArgs.p_items).toEqual([expect.objectContaining({ po_item_id: 'po-item-for-a', quantity: 2 })]);
      expect(nextArgs.p_idempotency_key).not.toBe(args.p_idempotency_key);
    } else {
      expect(await screen.findByText(/successfully received 1 item allocation/i)).toBeInTheDocument();
    }
  });

  it.each([
    { skippedFirst: false, condition: 'short', duplicate: false },
    { skippedFirst: true, condition: 'short', duplicate: false },
    { skippedFirst: false, condition: 'damaged', duplicate: false },
    { skippedFirst: false, condition: 'good', duplicate: true },
  ])('reconciles saved receipts with condition $condition, duplicate=$duplicate, skip=$skippedFirst', async ({ skippedFirst, condition, duplicate }) => {
    const sourceItem = {
      key: 'frozen-line',
      product_id: 'product-b',
      product_name: 'Same Name',
      sku: 'SKU-B',
      quantity: 3,
      condition,
      lot_number: '',
      notes: '',
    };
    const frozenMatch = {
      product_id: 'product-b',
      product_name: 'Same Name',
      quantity_requested: 3,
      quantity_unmatched: 0,
      has_multiple_costs: true,
      allocations: [{
        po_item_id: 'po-other', purchase_order_id: 'other', po_number: 'PO-OTHER', po_vendor: 'Vendor B',
        quantity_allocated: 1, unit_cost: 20, po_remaining_before: 1, po_remaining_after: 0,
      }, {
        po_item_id: 'po-item-frozen',
        purchase_order_id: 'po-frozen',
        po_number: 'PO-FROZEN',
        po_vendor: 'Vendor B',
        quantity_allocated: 2,
        unit_cost: 25,
        po_remaining_before: 5,
        po_remaining_after: 3,
      }],
    };
    const frozenPayload = [{
      po_item_id: 'po-item-frozen',
      quantity: 3,
      condition,
      lot_number: null,
      notes: null,
      storage_location: 'Main Warehouse',
    }];
    const storageKey = `crx:uncertain-mutation:v4:${JSON.stringify([
      'receive_po_items',
      'user-1',
    ])}`;
    const frozenRecord = {
      version: 4,
      status: 'pending',
      requestVersion: 'frozen-version',
      claimTabIds: ['frozen-tab'],
      resolvedAtMs: null,
      operation: 'receive_po_items',
      userId: 'user-1',
      surface: 'quick-receive',
      scope: '',
      idempotencyKey: 'receive_po_items:user-1:frozen-key',
      intentIdentity: JSON.stringify({
        p_allow_over_receive: false,
        p_items: [{
          condition,
          lot_number: null,
          notes: null,
          po_item_id: 'po-item-frozen',
          quantity: 3,
          storage_location: 'Main Warehouse',
        }],
        p_performed_by: 'user-1',
      }),
      createdAtMs: Date.now(),
      retryNotAfterMs: Date.now() + (23 * 60 * 60 * 1000),
      intent: {
        itemsPayload: frozenPayload,
        performedBy: 'user-1',
        receivedByName: 'Receiver',
        vendor: 'Vendor B',
        storageLocation: 'Main Warehouse',
        matchResults: skippedFirst
          ? [{ ...frozenMatch, product_id: 'skipped-product', quantity_unmatched: 3, allocations: [] }, frozenMatch]
          : [frozenMatch],
        sourceItems: duplicate ? [sourceItem, { ...sourceItem, key: 'duplicate-line', lot_number: 'Other lot' }] : [sourceItem],
      },
    };
    // A real reload retains both durable stores. localStorage renders the
    // recovery UI, while IndexedDB is the coordinator that authorizes this
    // exact pending retry rather than a stale mirror replay.
    window.localStorage.setItem(storageKey, JSON.stringify(frozenRecord));
    await seedPendingIntent(storageKey, frozenRecord);

    render(
      <MemoryRouter>
        <QuickReceivePanel />
      </MemoryRouter>,
    );

    const retry = await screen.findByRole('button', { name: /retry exact receiving/i });
    if (condition === 'damaged' || duplicate) {
      expect(retry).toBeDisabled();
      if (condition === 'damaged') expect(screen.getByText(/no longer accepted \(damaged\)/i)).toBeInTheDocument();
      expect(screen.getByText(/check receiving history with an admin/i)).toBeInTheDocument();
      fireEvent.click(retry);
      expect(mocks.rpc).not.toHaveBeenCalledWith('receive_po_items', expect.anything());
      expect(window.localStorage.getItem(storageKey)).toContain('"status":"pending"');
      return;
    }
    expect(screen.getByRole('radio', { name: /PO-FROZEN.*Short/i })).toBeChecked();
    expect(screen.getByRole('radio', { name: /PO-OTHER/ })).not.toBeChecked();
    expect(screen.queryByText(/remaining · Good/i)).not.toBeInTheDocument();
    fireEvent.click(retry);

    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith(
      'receive_po_items',
      expect.objectContaining({
        p_items: frozenPayload,
        p_performed_by: 'user-1',
        p_idempotency_key: 'receive_po_items:user-1:frozen-key',
      }),
    ));
    expect(await screen.findByText(/successfully received 1 item allocation/i)).toBeInTheDocument();
    await waitFor(() => expect(window.localStorage.getItem(storageKey)).toContain('"status":"resolved"'));
    expect(downloadReceivingPdf).not.toHaveBeenCalled();
    expect(mocks.balance).not.toHaveBeenCalled();
    expect(notifyDamagedReceiving).toHaveBeenCalledWith('PO-FROZEN', [expect.objectContaining({ condition: 'short', quantity: 3 })], 'po-frozen', ['receiving-b']);
  });

  it.each(['Ea', 'Gal'])('checks fractional %s before matching', async (unit) => {
    const originalUnit = siblings[1].inventory_unit;
    siblings[1].inventory_unit = unit;
    try {
      render(<MemoryRouter><QuickReceivePanel /></MemoryRouter>);
      fireEvent.click(await screen.findByRole('button', { name: 'Add Product' }));
      fireEvent.click(await screen.findByRole('button', { name: /select product/i }));
      fireEvent.click(await screen.findByRole('button', { name: /SKU-B.*Family B/i }));
      fireEvent.change(screen.getByRole('spinbutton', { name: 'Quantity received' }), { target: { value: '1.5' } });
      fireEvent.click(screen.getByRole('button', { name: /Review & Match/ }));
      if (unit === 'Ea') {
        expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringContaining('Enter a whole number'));
        expect(mocks.rpc).not.toHaveBeenCalledWith('match_quick_receive_items', expect.anything());
      } else {
        await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith('match_quick_receive_items',
          expect.objectContaining({ p_items: [expect.objectContaining({ product_id: 'product-b', quantity: 1.5 })] })));
      }
    } finally {
      siblings[1].inventory_unit = originalUnit;
    }
  });

  it('holds unfinished or repeated product rows before requesting a match', async () => {
    render(<MemoryRouter><QuickReceivePanel /></MemoryRouter>);
    const add = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Add Product' }));
      fireEvent.click(await screen.findByRole('button', { name: /select product/i }));
      fireEvent.click((await screen.findAllByRole('button', { name: /SKU-B.*Family B/i })).at(-1)!);
    };

    await add();
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Quantity received' }), { target: { value: '3' } });
    await add();
    const review = screen.getByRole('button', { name: 'Review & Match (2 items)' });
    fireEvent.click(review);
    expect(mocks.toast).toHaveBeenCalledWith('error', 'Enter a quantity greater than zero for "Same Name".');
    const quantities = screen.getAllByRole('spinbutton', { name: 'Quantity received' });
    fireEvent.change(quantities[1], { target: { value: '4' } });
    fireEvent.click(review);
    expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringContaining('receive separate lots one at a time'));
    expect(quantities.map((input) => (input as HTMLInputElement).value)).toEqual(['3', '4']);
    expect(mocks.rpc).not.toHaveBeenCalledWith('match_quick_receive_items', expect.anything());
  });

  it('locks quantity, vendor and product changes while the match is pending', async () => {
    mocks.rpc.mockImplementationOnce(() => new Promise(() => {}));
    render(<MemoryRouter><QuickReceivePanel /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Add Product' }));
    fireEvent.click(await screen.findByRole('button', { name: /select product/i }));
    fireEvent.click(await screen.findByRole('button', { name: /SKU-B.*Family B/i }));
    const quantity = screen.getByRole('spinbutton', { name: 'Quantity received' });
    fireEvent.change(quantity, { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review & Match (1 item)' }));

    expect(quantity).toBeDisabled();
    expect(screen.getByPlaceholderText('Enter or select vendor...')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add Product' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove line item' })).toBeDisabled();
  });

  it.each(['foreign', 'corrupt'])('allows Back to Edit under a %s saved-request lock without receiving or clearing it', async (kind) => {
    const storageKey = `crx:uncertain-mutation:v4:${JSON.stringify(['receive_po_items', 'user-1'])}`;
    window.localStorage.setItem(storageKey, kind === 'corrupt' ? '{truncated' : JSON.stringify({
      version: 4, status: 'pending', requestVersion: 'foreign-version', claimTabIds: ['another-tab'], resolvedAtMs: null,
      operation: 'receive_po_items', userId: 'user-1', surface: 'receiving-hub', scope: '',
      idempotencyKey: 'receive_po_items:user-1:foreign-key', intentIdentity: 'foreign-intent',
      createdAtMs: Date.now(), retryNotAfterMs: Date.now() + 60_000, intent: {},
    }));
    render(<MemoryRouter><QuickReceivePanel /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Add Product' }));
    fireEvent.click(await screen.findByRole('button', { name: /select product/i }));
    fireEvent.click(await screen.findByRole('button', { name: /SKU-B.*Family B/i }));
    fireEvent.change(screen.getByRole('spinbutton', { name: /quantity received/i }), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: /review & match \(1 item\)/i }));
    expect(await screen.findByText(/a saved request for this operation needs reconciliation/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /retry exact receiving/i })).toBeDisabled();
    const savedBefore = window.localStorage.getItem(storageKey);
    expect(savedBefore).not.toBeNull();
    const back = screen.getByRole('button', { name: /back to edit/i });
    expect(back).toBeEnabled();
    fireEvent.click(back);
    expect(screen.getByRole('spinbutton', { name: /quantity received/i })).toHaveValue(3);
    expect(window.localStorage.getItem(storageKey)).toBe(savedBefore);
    fireEvent.click(screen.getByRole('button', { name: /review & match \(1 item\)/i }));
    expect(await screen.findByRole('button', { name: /retry exact receiving/i })).toBeDisabled();
    expect(mocks.rpc).not.toHaveBeenCalledWith('receive_po_items', expect.anything());
    expect(window.localStorage.getItem(storageKey)).toBe(savedBefore);
  });

  it('keeps an expired request locked and never calls the receiving RPC', async () => {
    const storageKey = `crx:uncertain-mutation:v4:${JSON.stringify([
      'receive_po_items',
      'user-1',
    ])}`;
    window.localStorage.setItem(storageKey, JSON.stringify({
      version: 4,
      status: 'pending',
      requestVersion: 'expired-version',
      claimTabIds: ['expired-tab'],
      resolvedAtMs: null,
      operation: 'receive_po_items',
      userId: 'user-1',
      surface: 'quick-receive',
      scope: '',
      idempotencyKey: 'receive_po_items:user-1:expired-key',
      intentIdentity: 'expired-identity',
      createdAtMs: Date.now() - (24 * 60 * 60 * 1000),
      retryNotAfterMs: Date.now() - (60 * 60 * 1000),
      intent: {
        itemsPayload: [{
          po_item_id: 'po-item-expired',
          quantity: 3,
          condition: 'good',
          lot_number: null,
          notes: null,
          storage_location: 'Main Warehouse',
        }],
        performedBy: 'user-1',
        receivedByName: 'Receiver',
        vendor: 'Vendor B',
        storageLocation: 'Main Warehouse',
        matchResults: [{
          product_id: 'product-b',
          product_name: 'Same Name',
          quantity_requested: 3,
          quantity_unmatched: 0,
          has_multiple_costs: false,
          allocations: [{
            po_item_id: 'po-item-expired',
            purchase_order_id: 'po-expired',
            po_number: 'PO-EXPIRED',
            po_vendor: 'Vendor B',
            quantity_allocated: 3,
            unit_cost: 25,
            po_remaining_before: 3,
            po_remaining_after: 0,
          }],
        }],
        sourceItems: [{
          key: 'expired-line',
          product_id: 'product-b',
          product_name: 'Same Name',
          sku: 'SKU-B',
          quantity: 3,
          condition: 'good',
          lot_number: '',
          notes: '',
        }],
      },
    }));

    render(
      <MemoryRouter>
        <QuickReceivePanel />
      </MemoryRouter>,
    );

    const retry = await screen.findByRole('button', { name: /retry exact receiving/i });
    expect(retry).toBeDisabled();
    expect(screen.getByText(/safe automatic retry window expired/i)).toBeInTheDocument();
    fireEvent.click(retry);
    await Promise.resolve();
    expect(mocks.rpc).not.toHaveBeenCalledWith('receive_po_items', expect.anything());
    expect(window.localStorage.getItem(storageKey)).toContain('expired-key');
  });

  it('caps a price-variance PO choice at what that line has left instead of over-receiving (KI-85)', async () => {
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === 'match_quick_receive_items') {
        return { data: [{
          product_id: 'product-b', product_name: 'Same Name', quantity_requested: 3, quantity_unmatched: 0, has_multiple_costs: true,
          allocations: [
            { po_item_id: 'po-item-low', purchase_order_id: 'po-low', po_number: 'PO-LOW', quantity_allocated: 2, unit_cost: 20, po_remaining_before: 2, po_remaining_after: 0 },
            { po_item_id: 'po-item-high', purchase_order_id: 'po-high', po_number: 'PO-HIGH', quantity_allocated: 1, unit_cost: 25, po_remaining_before: 5, po_remaining_after: 4 },
          ],
        }], error: null };
      }
      if (name === 'receive_po_items') return { data: { receiving_record_ids: ['r-low'] }, error: null };
      return { data: null, error: new Error(`Unexpected RPC ${name}`) };
    });
    render(<MemoryRouter><QuickReceivePanel /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Add Product' }));
    fireEvent.click(await screen.findByRole('button', { name: /select product/i }));
    fireEvent.click(await screen.findByRole('button', { name: /SKU-B.*Family B/i }));
    fireEvent.change(screen.getByRole('spinbutton', { name: /quantity received/i }), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: /review & match \(1 item\)/i }));
    fireEvent.click(await screen.findByRole('radio', { name: /PO-LOW/ }));
    expect(screen.getByText(/receives 2 GAL; skips 1 GAL/)).toBeInTheDocument();
    expect(screen.getByText(/1 GAL exceed what the picked PO line has left/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /confirm & receive/i })).toBeDisabled();
    fireEvent.click(screen.getByRole('radio', { name: /skip the extra units/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirm & receive/i }));

    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith('receive_po_items', expect.objectContaining({
      p_items: [expect.objectContaining({ po_item_id: 'po-item-low', quantity: 2 })],
      p_allow_over_receive: false,
    })));
    // Wait out the post-receipt cleanup: left running, it writes this receipt's
    // resolved record over the next test's saved request and hides its Retry.
    expect(await screen.findByText(/successfully received 1 item allocation/i)).toBeInTheDocument();
  });

  it('offers only active warehouses as the storage location (KI-85)', async () => {
    render(<MemoryRouter><QuickReceivePanel /></MemoryRouter>);
    const picker = await screen.findByRole('combobox', { name: /storage location/i });
    await waitFor(() => expect(
      Array.from((picker as HTMLSelectElement).options).map((option) => option.value),
    ).toEqual(['Main Warehouse']));
  });

  it('shows the refusal and claims no receipt when the server refuses an unknown location (KI-85)', async () => {
    const frozenPayload = [{
      po_item_id: 'po-item-old', quantity: 3, condition: 'good', lot_number: null, notes: null,
      storage_location: 'Cold Storage',
    }];
    const storageKey = `crx:uncertain-mutation:v4:${JSON.stringify(['receive_po_items', 'user-1'])}`;
    const record = {
      version: 4, status: 'pending', requestVersion: 'old-version', claimTabIds: ['old-tab'], resolvedAtMs: null,
      operation: 'receive_po_items', userId: 'user-1', surface: 'quick-receive', scope: '',
      idempotencyKey: 'receive_po_items:user-1:old-key',
      intentIdentity: JSON.stringify({
        p_allow_over_receive: false,
        p_items: [{ condition: 'good', lot_number: null, notes: null, po_item_id: 'po-item-old', quantity: 3, storage_location: 'Cold Storage' }],
        p_performed_by: 'user-1',
      }),
      createdAtMs: Date.now(), retryNotAfterMs: Date.now() + (23 * 60 * 60 * 1000),
      intent: {
        itemsPayload: frozenPayload, performedBy: 'user-1', receivedByName: 'Receiver', vendor: 'Vendor B',
        storageLocation: 'Cold Storage',
        matchResults: [{
          product_id: 'product-b', product_name: 'Same Name', quantity_requested: 3, quantity_unmatched: 0, has_multiple_costs: false,
          allocations: [{ po_item_id: 'po-item-old', purchase_order_id: 'po-old', po_number: 'PO-OLD', quantity_allocated: 3, unit_cost: 25 }],
        }],
        sourceItems: [{ key: 'old-line', product_id: 'product-b', product_name: 'Same Name', sku: 'SKU-B', quantity: 3, condition: 'good', lot_number: '', notes: '' }],
      },
    };
    window.localStorage.setItem(storageKey, JSON.stringify(record));
    await seedPendingIntent(storageKey, record);
    mocks.rpc.mockImplementation(async (name: string) => (name === 'receive_po_items'
      ? { data: null, error: { code: 'P0001', message: 'UNKNOWN_STORAGE_LOCATION: stock can be received only into Main Warehouse until stock transfers between warehouses exist' } }
      : { data: null, error: new Error(`Unexpected RPC ${name}`) }));

    render(<MemoryRouter><QuickReceivePanel /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /retry exact receiving/i }));

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringContaining('only into Main Warehouse')));
    expect(mocks.rpc).toHaveBeenCalledWith('receive_po_items', expect.objectContaining({ p_items: frozenPayload }));
    expect(screen.queryByText(/successfully received/i)).toBeNull();
    expect(mocks.toast.mock.calls.filter(([kind]) => kind === 'success')).toEqual([]);
    expect(downloadReceivingPdf).not.toHaveBeenCalled();
  });
});
