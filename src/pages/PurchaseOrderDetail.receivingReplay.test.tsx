/**
 * PurchaseOrderDetail.receivingReplay.test.tsx
 *
 * Drives the REAL receiving flow through the rendered page for the two
 * post-commit cases the suite could not previously reach, both raised by
 * gpt-5.6-sol on 862cd144d:
 *
 *  1. The local durable-intent cleanup REJECTS after the receipt committed. The
 *     warning toast tells the operator the form "stays open showing this same
 *     receipt" — and it must actually stay open. The reopen the earlier wording
 *     promised never happened: the recovery effect is edge-triggered on the
 *     identity of `unresolvedIntent`, and a failed resolve leaves the very same
 *     object in place, so nothing re-ran it and the next line closed the form.
 *
 *  2. A REPLAY (`completedElsewhere`) must not regenerate the receiving slip.
 *     The PDF is stamped with `new Date()` and the CURRENT operator, but a
 *     replay answers for a receipt that committed earlier, possibly by someone
 *     else — so it produced a receiving document stating the wrong time and the
 *     wrong receiver.
 *
 * The page is rendered and clicked, not inspected as source: these are claims
 * about what an operator sees after a specific server answer.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PurchaseOrderDetail from './PurchaseOrderDetail';

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  rpc: vi.fn(),
  toast: vi.fn(),
  resetKey: vi.fn(),
  resolveIntent: vi.fn(),
  classifyFailure: vi.fn(),
  downloadReceivingPdf: vi.fn(),
  captureException: vi.fn(),
  // Mutable durable-intent state. The first version of this file hard-coded
  // `unresolvedIntent: null` and `isIntentLocked: false`, which mocked away the
  // exact production state the tests claimed to exercise — after a real failed
  // resolveIntent() the hook stays LOCKED and the button reads "Retry Exact
  // Receiving", not "Confirm & Receive". (gpt-5.6-sol on 2ff8bdafc.)
  intent: {
    unresolvedIntent: null as unknown,
    isIntentLocked: false,
    isRetryExpired: false,
    isForeignIntentLocked: false,
  },
  // When the durable store is genuinely broken, preparation rejects too — not just
  // the post-commit cleanup. That is the retry case the preparation catch must
  // describe honestly.
  beginIntentError: '',
  onPrepare: vi.fn(),
}));

const po = {
  id: 'po-1',
  po_number: 'PO-1',
  vendor: 'Vendor',
  // `Receive Items` renders only for a submitted or partially received PO.
  status: 'submitted',
  submitted_date: '2026-07-01',
  expected_delivery_date: null,
  notes: null,
  created_at: '2026-07-01T00:00:00Z',
  updated_at: '2026-07-01T00:00:00Z',
};

const poItems = [
  {
    id: 'po-item-1',
    purchase_order_id: 'po-1',
    product_id: 'product-a',
    quantity_ordered: 10,
    quantity_received: 0,
    unit_cost_cents: 1000,
    unit_size: '2.5 GL',
    product: {
      id: 'product-a',
      product_name: 'Test Product',
      sku: 'SKU-A',
      unit_size: '2.5 GL',
      product_family: { name: 'Family A' },
    },
  },
];

function query(data: unknown) {
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'is', 'order', 'in', 'ilike', 'limit', 'range']) {
    builder[method] = vi.fn(() => builder);
  }
  builder.maybeSingle = vi.fn(() => Promise.resolve({ data, error: null }));
  builder.then = (resolve: (value: unknown) => void) =>
    Promise.resolve({ data, error: null, count: Array.isArray(data) ? data.length : null }).then(resolve);
  return builder;
}

vi.mock('../lib/db', async () => ({
  ...await vi.importActual<typeof import('../lib/db')>('../lib/db'),
  supabase: { from: mocks.from, rpc: mocks.rpc },
  sanitizeError: (await vi.importActual<typeof import('../lib/errorSanitizer')>(
    '../lib/errorSanitizer',
  )).sanitizeError,
  // The REAL assertRpcResult, never a passthrough stub. A stub that never throws
  // deletes the "returned no data" path from every test in the file, which is how
  // two live defects stayed hidden in other suites tonight. Here it changes no
  // outcome — the success paths return an object — and that is exactly why it is
  // safe to use the real one, so a future test that DOES depend on the throw
  // inherits a harness that can still fail.
  assertRpcResult: (await vi.importActual<typeof import('../lib/db')>('../lib/db')).assertRpcResult,
}));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ role: 'admin', profile: { id: 'admin-1', full_name: 'Admin' } }),
}));

vi.mock('../components/ui/Toast', () => ({ useToast: () => ({ toast: mocks.toast }) }));

vi.mock('../lib/sentry', () => ({
  Sentry: new Proxy({} as Record<string, unknown>, {
    get: (_target, prop) => (prop === 'captureException' ? mocks.captureException : () => undefined),
  }),
}));

vi.mock('../hooks/useIdempotencyKey', () => ({
  useIdempotencyKey: () => ({
    getKey: () => 'idem-1',
    resetKey: mocks.resetKey,
    getKeyFor: (scope: string) => `idem-1:${scope}`,
    resetKeyFor: mocks.resetKey,
  }),
}));

// The durable intent is the subject of both tests, so it is driven directly
// rather than through IndexedDB: `resolveIntent` is what must be made to reject.
// `beginIntent` echoes the intent back the way the real hook does.
vi.mock('../hooks/useUncertainMutationIntent', () => ({
  UNCERTAIN_MUTATION_INTENT_CONFLICT: 'DURABLE_MUTATION_INTENT_CONFLICT',
  UNCERTAIN_MUTATION_OTHER_SURFACE_MESSAGE: 'other surface',
  UNCERTAIN_MUTATION_RECONCILIATION_MESSAGE: 'reconciliation',
  useUncertainMutationIntent: () => ({
    get isForeignIntentLocked() { return mocks.intent.isForeignIntentLocked; },
    get isRetryExpired() { return mocks.intent.isRetryExpired; },
    get isIntentLocked() { return mocks.intent.isIntentLocked; },
    get unresolvedIntent() { return mocks.intent.unresolvedIntent; },
    beginIntent: async (intent: unknown) => {
      if (mocks.beginIntentError) throw new Error(mocks.beginIntentError);
      mocks.onPrepare();
      return intent;
    },
    getIdempotencyKey: () => 'idem-1',
    resolveIntent: mocks.resolveIntent,
    classifyFailure: mocks.classifyFailure,
  }),
}));

// A frozen request exactly as the durable hook would hand one back after a lost
// response: same shape the page builds, already committed-or-not on the server.
const LOCKED_REQUEST = {
  performedBy: 'admin-1',
  itemsPayload: [{
    po_item_id: 'po-item-1',
    quantity: 4,
    condition: 'good',
    lot_number: null,
    notes: null,
    storage_location: 'Main Warehouse',
  }],
  finalPayload: [{
    po_item_id: 'po-item-1',
    quantity: 4,
    condition: 'good',
    lot_number: null,
    notes: null,
    storage_location: 'Main Warehouse',
  }],
  allowOverReceive: false,
  storageLocation: 'Main Warehouse',
};

vi.mock('../lib/criticalAction', () => ({
  runCriticalAction: async (options: {
    action: () => Promise<unknown>;
    onSuccess?: (result: unknown) => void;
  }) => {
    const result = await options.action();
    options.onSuccess?.(result);
  },
}));

vi.mock('../lib/activityLogger', () => ({ logActivity: vi.fn() }));
vi.mock('../lib/notificationTriggers', () => ({
  notifyDamagedReceiving: vi.fn(),
}));
vi.mock('../lib/receivingPdf', () => ({
  downloadReceivingPdf: mocks.downloadReceivingPdf,
  generateReceivingPdf: vi.fn(),
}));

// What receive_po_items answers. Set per test; every other rpc stays benign.
let receiveResponse: unknown = { data: { receiving_record_ids: ['rr-1'] }, error: null };

async function openReceiveAndSubmit() {
  await waitFor(() => expect(screen.getByRole('button', { name: /Receive Items/i })).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: /Receive Items/i }));

  const qty = await screen.findByPlaceholderText('0');
  fireEvent.change(qty, { target: { value: '4' } });

  fireEvent.click(await screen.findByRole('button', { name: /Review \(1 item\)/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Confirm & Receive/i }));
}

describe('PurchaseOrderDetail receiving — post-commit corridor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.captureException.mockReset();
    mocks.from.mockImplementation((table: string) => {
      if (table === 'purchase_orders') return query(po);
      if (table === 'purchase_order_items') return query(poItems);
      if (table === 'receiving_records') return query([]);
      return query([]);
    });
    mocks.resolveIntent.mockResolvedValue(undefined);
    // Answer receive_po_items with whatever the test sets, and every OTHER rpc with
    // a benign empty result. A blanket mockResolvedValue handed the receiving
    // payload to every caller on the page — including RelatedNotes'
    // get_notes_for_entity — which the real assertRpcResult turns into an unhandled
    // rejection. The passthrough stub this file used to carry hid that entirely.
    receiveResponse = { data: { receiving_record_ids: ['rr-1'] }, error: null };
    mocks.rpc.mockImplementation((name: string) => (
      name === 'receive_po_items_with_excess_notice'
        ? Promise.resolve(receiveResponse)
        : Promise.resolve({ data: [], error: null })
    ));
    mocks.intent.unresolvedIntent = null;
    mocks.intent.isIntentLocked = false;
    mocks.intent.isRetryExpired = false;
    mocks.intent.isForeignIntentLocked = false;
    mocks.beginIntentError = '';
  });

  it.each(['Ea', 'Gal'])('checks fractional %s at Review before a receipt can be posted', async (unit) => {
    const originalFrom = mocks.from.getMockImplementation()!;
    const line = { ...poItems[0], product: { ...poItems[0].product, inventory_unit: unit } };
    mocks.from.mockImplementation((table: string) => table === 'purchase_order_items' ? query([line]) : originalFrom(table));
    render(
      <MemoryRouter initialEntries={['/purchase-orders/po-1']}>
        <Routes><Route path="/purchase-orders/:id" element={<PurchaseOrderDetail />} /></Routes>
      </MemoryRouter>
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Receive Items' }));
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.change(dialog.getByRole('spinbutton', { name: 'Quantity for Test Product' }), { target: { value: '1.5' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Review (1 item)' }));
    const confirm = dialog.queryByRole('button', { name: 'Confirm & Receive' });
    if (unit === 'Ea') {
      expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringContaining('Enter a whole number'));
      expect(confirm).toBeNull();
    } else {
      expect(confirm).toBeInTheDocument();
      expect(dialog.getByText('1.5 (2.5 GL)')).toBeInTheDocument();
      expect(dialog.getByText(/PO unit.*2.5 GL.*stock unit.*Gal.*without conversion/i)).toBeInTheDocument();
    }
    expect(mocks.rpc).not.toHaveBeenCalledWith('receive_po_items_with_excess_notice', expect.anything());
  });

  it.each([[1.1, 0.2, '0.9'], [0.3, 0.1, '0.2']] as const)('requires Good at the exact decimal balance of %s after %s', async (ordered, received, quantity) => {
    const originalFrom = mocks.from.getMockImplementation()!;
    mocks.from.mockImplementation((table: string) => table === 'purchase_order_items'
      ? query([{ ...poItems[0], quantity_ordered: ordered, quantity_received: received }])
      : originalFrom(table));
    render(
      <MemoryRouter initialEntries={['/purchase-orders/po-1']}>
        <Routes><Route path="/purchase-orders/:id" element={<PurchaseOrderDetail />} /></Routes>
      </MemoryRouter>
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Receive Items' }));
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.change(dialog.getByRole('spinbutton'), { target: { value: quantity } });
    fireEvent.change(dialog.getByLabelText('Condition'), { target: { value: 'short' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Review (1 item)' }));
    expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringMatching(/choose Good.*balance/i));
    expect(dialog.queryByRole('button', { name: 'Confirm & Receive' })).toBeNull();
    fireEvent.change(dialog.getByLabelText('Condition'), { target: { value: 'good' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Review (1 item)' }));
    expect(dialog.getByRole('button', { name: 'Confirm & Receive' })).toBeEnabled();
    expect(dialog.queryByText(/⚠ over/)).toBeNull();
  });

  it('prints the original order unit reviewed for an imported PO line', async () => {
    const line = { ...poItems[0], unit_size: 'case', product: { ...poItems[0].product, inventory_unit: 'GAL' } };
    const originalFrom = mocks.from.getMockImplementation()!;
    mocks.from.mockImplementation((table: string) => table === 'purchase_order_items' ? query([line]) : originalFrom(table));
    render(<MemoryRouter initialEntries={['/purchase-orders/po-1']}><Routes><Route path="/purchase-orders/:id" element={<PurchaseOrderDetail />} /></Routes></MemoryRouter>);
    await openReceiveAndSubmit();
    await waitFor(() => expect(mocks.downloadReceivingPdf).toHaveBeenCalledWith(expect.objectContaining({
      items: [expect.objectContaining({ quantity_received: 4, unit_size: 'case' })],
    })));
  });

  it.each(['changed', 'left', 'preparing'])('checks a new Short before sending when the balance changed or the page closed (%s)', async (scenario) => {
    const originalFrom = mocks.from.getMockImplementation()!;
    const line = { ...poItems[0], quantity_ordered: 6 };
    mocks.from.mockImplementation((table: string) => table === 'purchase_order_items' ? query([line]) : originalFrom(table));
    const { unmount } = render(
      <MemoryRouter initialEntries={['/purchase-orders/po-1']}>
        <Routes><Route path="/purchase-orders/:id" element={<PurchaseOrderDetail />} /></Routes>
      </MemoryRouter>
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Receive Items' }));
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.change(dialog.getByRole('spinbutton'), { target: { value: '3' } });
    fireEvent.change(dialog.getByLabelText('Condition'), { target: { value: 'short' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Review (1 item)' }));
    if (scenario === 'preparing') {
      mocks.onPrepare.mockImplementationOnce(unmount);
      fireEvent.click(dialog.getByRole('button', { name: 'Confirm & Receive' }));
      await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('warning', expect.stringMatching(/closed during receipt preparation/i)));
      expect(mocks.rpc.mock.calls.some(([name]) => name.startsWith('receive_po_items'))).toBe(false);
      return;
    }
    if (scenario === 'left') {
      fireEvent.click(dialog.getByRole('button', { name: 'Confirm & Receive' }));
      unmount();
      await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('warning', expect.stringMatching(/closed before.*sent/i)));
      expect(mocks.rpc.mock.calls.some(([name]) => name.startsWith('receive_po_items'))).toBe(false);
      return;
    }
    // A separate receipt changed the database while the loaded line stayed at zero.
    mocks.from.mockImplementation((table: string) => table === 'purchase_order_items'
      ? query([{ ...line, quantity_received: 3 }]) : originalFrom(table));
    fireEvent.click(dialog.getByRole('button', { name: 'Confirm & Receive' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent(/balance changed/i);
    expect(dialog.getByRole('button', { name: 'Confirm & Receive' })).toBeDisabled();
    expect(dialog.getByRole('button', { name: 'Reload order' })).toBeEnabled();
    fireEvent.click(dialog.getByRole('button', { name: 'Back' }));
    fireEvent.click(dialog.getByRole('button', { name: 'Review (1 item)' }));
    expect(dialog.getByRole('alert')).toHaveTextContent(/balance changed/i);
    expect(dialog.getByRole('button', { name: 'Confirm & Receive' })).toBeDisabled();
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Receive Items' }));
    const reopened = within(await screen.findByRole('dialog'));
    fireEvent.change(reopened.getByRole('spinbutton'), { target: { value: '3' } });
    fireEvent.click(reopened.getByRole('button', { name: 'Review (1 item)' }));
    expect(reopened.getByRole('alert')).toHaveTextContent(/balance changed/i);
    expect(reopened.getByRole('button', { name: 'Confirm & Receive' })).toBeDisabled();
    expect(line.quantity_received).toBe(0);
    expect(mocks.rpc.mock.calls.some(([name]) => name.startsWith('receive_po_items'))).toBe(false);
  });

  it('keeps a negative line or a zero line with a lot from being skipped beside a positive line', async () => {
    const originalFrom = mocks.from.getMockImplementation()!;
    const extraLine = { ...poItems[0], id: 'po-item-2', product: { ...poItems[0].product, product_name: 'Other Product' } };
    mocks.from.mockImplementation((table: string) => table === 'purchase_order_items'
      ? query([...poItems, extraLine])
      : originalFrom(table));
    render(
      <MemoryRouter initialEntries={['/purchase-orders/po-1']}>
        <Routes>
          <Route path="/purchase-orders/:id" element={<PurchaseOrderDetail />} />
        </Routes>
      </MemoryRouter>
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Receive Items' }));
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.change(dialog.getByRole('spinbutton', { name: 'Quantity for Test Product' }), { target: { value: '2' } });
    const otherQuantity = dialog.getByRole('spinbutton', { name: 'Quantity for Other Product' });
    fireEvent.change(otherQuantity, { target: { value: '-1' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Review (1 item)' }));
    expect(mocks.toast).toHaveBeenCalledWith('error', 'Enter zero or a positive quantity for "Other Product".');

    fireEvent.change(otherQuantity, { target: { value: '1' } });
    const condition = dialog.getAllByLabelText('Condition')[1];
    expect(within(condition).getAllByRole('option').map((option) => option.textContent)).toEqual(['Good', 'Short']);
    fireEvent.change(dialog.getAllByPlaceholderText('Optional')[1], { target: { value: 'LOT-2' } });
    fireEvent.change(otherQuantity, { target: { value: '0' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Review (1 item)' }));

    expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringContaining('remove its receipt details to skip it'));
    expect(dialog.getByDisplayValue('LOT-2')).toBeInTheDocument();
    expect(dialog.queryByRole('button', { name: 'Confirm & Receive' })).toBeNull();
    expect(mocks.rpc).not.toHaveBeenCalledWith('receive_po_items_with_excess_notice', expect.anything());
  });

  it('shows and keeps a frozen exception without replaying it', async () => {
    const finalPayload = LOCKED_REQUEST.finalPayload.map((item) => ({ ...item, condition: 'mixed' }));
    mocks.intent.unresolvedIntent = { ...LOCKED_REQUEST, finalPayload, itemsPayload: finalPayload };
    mocks.intent.isIntentLocked = true;
    render(
      <MemoryRouter initialEntries={['/purchase-orders/po-1']}>
        <Routes>
          <Route path="/purchase-orders/:id" element={<PurchaseOrderDetail />} />
        </Routes>
      </MemoryRouter>
    );

    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText('Mixed')).toBeInTheDocument();
    expect(dialog.getByRole('button', { name: 'Retry Exact Receiving' })).toBeDisabled();
    fireEvent.click(dialog.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Review Saved Receipt' }));
    expect(within(screen.getByRole('dialog')).getByText(/check receiving history with an admin/i)).toBeInTheDocument();
    expect(mocks.rpc).not.toHaveBeenCalledWith('receive_po_items_with_excess_notice', expect.anything());
    expect(mocks.resolveIntent).not.toHaveBeenCalled();
  });

  it('keeps the receiving form open when the local cleanup fails after the receipt committed', async () => {
    receiveResponse = { data: { receiving_record_ids: ['rr-1'] }, error: null };
    // The receipt COMMITTED; only the local record could not be cleared.
    mocks.resolveIntent.mockRejectedValue(new Error('QuotaExceededError'));

    render(
      <MemoryRouter initialEntries={['/purchase-orders/po-1']}>
        <Routes>
          <Route path="/purchase-orders/:id" element={<PurchaseOrderDetail />} />
        </Routes>
      </MemoryRouter>
    );

    await openReceiveAndSubmit();

    // Positive sentinel: the cleanup-failure branch ran to completion.
    await waitFor(() => {
      expect(mocks.toast).toHaveBeenCalledWith(
        'warning',
        expect.stringContaining('These goods WERE received and recorded'),
      );
    });

    // The toast says the form stays open showing this same receipt. It must.
    expect(screen.getByRole('button', { name: /Confirm & Receive/i })).toBeTruthy();
    // And the message must not have been narrowed back to a bare promise of a retry.
    expect(mocks.toast).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('stays open'),
    );
  });

  it('closes the receiving form on the ordinary path where cleanup succeeds', async () => {
    receiveResponse = { data: { receiving_record_ids: ['rr-1'] }, error: null };

    render(
      <MemoryRouter initialEntries={['/purchase-orders/po-1']}>
        <Routes>
          <Route path="/purchase-orders/:id" element={<PurchaseOrderDetail />} />
        </Routes>
      </MemoryRouter>
    );

    await openReceiveAndSubmit();

    // The counterpart to the test above: without it, "keeps the form open" would
    // also pass against a page that never closes the form at all.
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /Confirm & Receive/i })).toBeNull();
    });
    expect(mocks.downloadReceivingPdf).toHaveBeenCalledTimes(1);
  });

  it('does not regenerate the receiving slip when the receipt already committed elsewhere', async () => {
    // The server refuses the replay and hands back the committed receipt.
    receiveResponse = {
      data: null,
      error: {
        code: 'P0001',
        message: 'IDEMPOTENCY_INTENT_MISMATCH',
        details: JSON.stringify({
          operation: 'receive_po_items',
          result: { receiving_record_ids: ['rr-1'] },
        }),
      },
    };

    render(
      <MemoryRouter initialEntries={['/purchase-orders/po-1']}>
        <Routes>
          <Route path="/purchase-orders/:id" element={<PurchaseOrderDetail />} />
        </Routes>
      </MemoryRouter>
    );

    await openReceiveAndSubmit();

    // Positive sentinel: the replay branch ran to completion.
    await waitFor(() => {
      expect(mocks.toast).toHaveBeenCalledWith(
        'warning',
        expect.stringContaining('already completed'),
      );
    });

    // A slip printed here would carry THIS moment and THIS operator for a receipt
    // that committed earlier. Receiving history reprints it correctly instead.
    expect(mocks.downloadReceivingPdf).not.toHaveBeenCalled();
  });

  // THE CASE THE FIRST FIX MISSED ENTIRELY (gpt-5.6-sol on 2ff8bdafc).
  //
  // An ordinary retry of an IDENTICAL request is not an error. `check_idempotency_intent`
  // matches the fingerprint and `receive_po_items` does `RETURN v_replay -> 'result'`
  // — a normal success, no error, no replay marker
  // (20260831233000_bind_section9_replays_to_intent.sql). Every assignment of
  // `completedElsewhere = true` lives in the RPC error branch, so the previous gate
  // could never close on this path, and the test written for it passed against the
  // MISMATCH path instead. This is the common replay: it needs the frozen-request
  // flag, not the error flag.
  it('does not regenerate the receiving slip on an ordinary same-payload retry', async () => {
    // A receipt was submitted, the response was lost, and the intent stayed locked.
    mocks.intent.unresolvedIntent = LOCKED_REQUEST;
    mocks.intent.isIntentLocked = true;

    mocks.resolveIntent.mockImplementationOnce(async () => {
      mocks.intent.unresolvedIntent = null;
      mocks.intent.isIntentLocked = false;
    });
    // The server recognises the key and returns the STORED result as plain success.
    receiveResponse = { data: { receiving_record_ids: ['rr-1'] }, error: null };

    render(
      <MemoryRouter initialEntries={['/purchase-orders/po-1']}>
        <Routes>
          <Route path="/purchase-orders/:id" element={<PurchaseOrderDetail />} />
        </Routes>
      </MemoryRouter>
    );

    // The recovery effect restores the frozen request and opens the form at review.
    // The button says "Retry Exact Receiving" — the real locked-state label, which
    // the earlier all-defaults mock could never have produced.
    const retry = await screen.findByRole('button', { name: /Retry Exact Receiving/i });
    expect(screen.getByText(/this saved receiving request needs reconciliation/i)).toBeInTheDocument();
    fireEvent.click(retry);

    // Positive sentinel: the submission completed.
    await waitFor(() => {
      expect(mocks.rpc).toHaveBeenCalledWith('receive_po_items_with_excess_notice', expect.anything());
    });
    await waitFor(() => {
      expect(mocks.toast).toHaveBeenCalledWith('success', expect.stringContaining('Receiving reconciled'));
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Receive Items' }));
    const reopened = within(await screen.findByRole('dialog'));
    expect(reopened.getByRole('spinbutton')).toHaveValue(0);
    expect(reopened.queryByText(/no longer pending/i)).not.toBeInTheDocument();

    // No second slip stamped with this moment and this operator.
    expect(mocks.downloadReceivingPdf).not.toHaveBeenCalled();
    // And nothing claims THIS attempt performed the receipt.
    expect(mocks.toast).not.toHaveBeenCalledWith('success', 'Items received and inventory updated');
  });

  it('keeps the confirmed cleanup warning visible and isolates a reporting failure', async () => {
    mocks.intent.unresolvedIntent = LOCKED_REQUEST;
    mocks.intent.isIntentLocked = true;
    mocks.resolveIntent.mockRejectedValue(new Error('Acknowledgment cleanup blocked'));
    mocks.captureException.mockImplementation(() => { throw new Error('Telemetry unavailable'); });
    render(<MemoryRouter initialEntries={['/purchase-orders/po-1']}><Routes><Route path="/purchase-orders/:id" element={<PurchaseOrderDetail />} /></Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /Retry Exact Receiving/i }));
    await screen.findByText(/these goods were recorded once/i);
    expect(mocks.captureException).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ tags: { source: 'durable-intent-resolve', page: 'purchase-order-detail', operation: 'receive_po_items' } }));
    const dialog = screen.getByRole('dialog', { name: /receive.*items/i });
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Close' })).toBeDisabled();
    expect(mocks.toast.mock.calls.filter(([kind]) => kind === 'success' || kind === 'error')).toEqual([]);
  });

  it.each(['Cancel', 'Close'])('allows %s on a foreign receiving lock without retiring the request', async (control) => {
    mocks.intent.isIntentLocked = true;
    mocks.intent.isForeignIntentLocked = true;
    render(<MemoryRouter initialEntries={['/purchase-orders/po-1']}><Routes><Route path="/purchase-orders/:id" element={<PurchaseOrderDetail />} /></Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /Receive Items/i }));
    const dialog = screen.getByRole('dialog', { name: /receive.*items/i });
    expect(within(dialog).getByRole('button', { name: /Retry Exact Receiving/i })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole('button', { name: control }));
    expect(screen.queryByRole('dialog', { name: /receive.*items/i })).not.toBeInTheDocument();
    expect(mocks.resolveIntent).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalledWith('receive_po_items_with_excess_notice', expect.anything());
  });

  // gpt-5.6-sol on 2ff8bdafc: the retry after a failed cleanup is the MOST likely
  // way to reach the preparation catch, because the same broken store that failed
  // the cleanup also fails preparation. Telling that operator "Nothing was received"
  // contradicts the warning they just read and sends them to another device, where
  // no local pending intent exists, a fresh key is minted, and the goods can be
  // received twice.
  it.each(['QuotaExceededError', 'DURABLE_MUTATION_INTENT_CONFLICT'])('warns a retrying operator when preparation fails with %s', async (problem) => {
    mocks.intent.unresolvedIntent = LOCKED_REQUEST;
    mocks.intent.isIntentLocked = true;
    receiveResponse = { data: { receiving_record_ids: ['rr-1'] }, error: null };

    render(
      <MemoryRouter initialEntries={['/purchase-orders/po-1']}>
        <Routes>
          <Route path="/purchase-orders/:id" element={<PurchaseOrderDetail />} />
        </Routes>
      </MemoryRouter>
    );

    const retry = await screen.findByRole('button', { name: /Retry Exact Receiving/i });

    mocks.beginIntentError = problem;
    fireEvent.click(retry);

    await waitFor(() => {
      expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringContaining('do NOT receive these goods again'));
    });
    expect(mocks.toast).not.toHaveBeenCalledWith(
      'error',
      'Receiving could not be safely prepared. Nothing was received; refresh and try again.',
    );
    expect(mocks.captureException).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      tags: { source: 'durable-intent', page: 'purchase-order-detail' },
    }));
    // Nothing was sent to the server on this attempt.
    expect(mocks.rpc).not.toHaveBeenCalledWith('receive_po_items_with_excess_notice', expect.anything());
  });
});
