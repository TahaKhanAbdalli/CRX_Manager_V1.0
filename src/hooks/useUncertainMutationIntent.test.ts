import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';

// KI-27: the server check the clear makes before it removes anything.
const { clearCheck } = vi.hoisted(() => ({
  clearCheck: vi.fn(async (_name: string, _args: Record<string, unknown>) => ({
    data: { safe: true, reason: 'recorded', checked_at: '2026-08-27T11:00:00+00:00' } as unknown,
    error: null as unknown,
  })),
}));
vi.mock('../lib/db', () => ({
  supabase: { rpc: clearCheck },
  assertRpcResult: (data: unknown, name: string) => {
    if (data === null || data === undefined) throw new Error(`${name} returned no data`);
    return data;
  },
}));

import { UncertainClearNotYetError, useUncertainMutationIntent } from './useUncertainMutationIntent';

describe('useUncertainMutationIntent', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    globalThis.indexedDB = new IDBFactory();
    clearCheck.mockClear();
  });

  it('keeps the first payload frozen until an exact retry succeeds', async () => {
    const { result } = renderHook(() => useUncertainMutationIntent<{ amount: number }>());

    let first!: { amount: number };
    await act(async () => {
      first = await result.current.beginIntent({ amount: 100 });
    });
    expect(first).toEqual({ amount: 100 });
    expect(result.current.isIntentLocked).toBe(true);

    let retry!: { amount: number };
    await act(async () => {
      retry = await result.current.beginIntent({ amount: 200 });
    });
    expect(retry).toEqual({ amount: 100 });

    await act(async () => result.current.resolveIntent());
    expect(result.current.isIntentLocked).toBe(false);
  });

  it('unlocks only when the server proves the request was rejected', async () => {
    const { result } = renderHook(() => useUncertainMutationIntent<{ amount: number }>());
    await act(async () => result.current.beginIntent({ amount: 100 }));

    await act(async () => {
      expect(await result.current.classifyFailure({ code: '23514', message: 'validation failed' }))
        .toBe('definitive');
    });
    expect(result.current.isIntentLocked).toBe(false);
  });

  it('keeps transport failures locked because commit status is unknown', async () => {
    const { result } = renderHook(() => useUncertainMutationIntent<{ amount: number }>());
    await act(async () => result.current.beginIntent({ amount: 100 }));

    await act(async () => {
      expect(await result.current.classifyFailure({ code: 'ETIMEDOUT', message: 'socket timeout' }))
        .toBe('uncertain');
    });
    expect(result.current.unresolvedIntent).toEqual({ amount: 100 });
  });

  it('keeps transport failures locked when durable reconciliation storage fails', async () => {
    const { result } = renderHook(() => useUncertainMutationIntent<{ amount: number }>({
      operation: 'record_vendor_payment',
      userId: 'admin-classify-read-failure',
      surface: 'vendor-bill-detail',
      scope: 'bill-classify-read-failure',
    }));
    await act(async () => result.current.beginIntent({ amount: 100 }));
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      writable: true,
      value: undefined,
    });

    await act(async () => {
      expect(await result.current.classifyFailure({ code: 'ETIMEDOUT', message: 'socket timeout' }))
        .toBe('uncertain');
    });
    expect(result.current.unresolvedIntent).toEqual({ amount: 100 });
    expect(result.current.isIntentLocked).toBe(true);
  });

  it('does not unlock a definitive rejection when durable claim release fails', async () => {
    const { result } = renderHook(() => useUncertainMutationIntent<{ amount: number }>({
      operation: 'record_vendor_payment',
      userId: 'admin-classify-delete-failure',
      surface: 'vendor-bill-detail',
      scope: 'bill-classify-delete-failure',
    }));
    await act(async () => result.current.beginIntent({ amount: 100 }));
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      writable: true,
      value: undefined,
    });

    await act(async () => {
      expect(await result.current.classifyFailure({ code: '23514', message: 'validation failed' }))
        .toBe('uncertain');
    });
    expect(result.current.unresolvedIntent).toEqual({ amount: 100 });
    expect(result.current.isIntentLocked).toBe(true);
  });

  it('reports a retained intent to the handler that is still running, not just to the next render', async () => {
    // Models NewVendorBill's PO-overage branch: one handler calls beginIntent(),
    // gets a definitive rejection, calls classifyFailure(), and must then decide
    // whether the pending record survived — all before React re-renders. Reading
    // the unresolvedIntent STATE field there returns the render-time value (null),
    // so the survivor is invisible and the confirmation retry silently drops its
    // p_confirm_po_overage fields. getUnresolvedIntent() reads the ref instead.
    const { result } = renderHook(() => useUncertainMutationIntent<{ amount: number }>({
      operation: 'create_vendor_bill',
      userId: 'admin-same-tick-read',
      surface: 'new-vendor-bill',
      scope: 'bill-same-tick-read',
    }));

    // Captured at the render that STARTS the save, exactly like a component closure.
    const handler = result.current;
    expect(handler.unresolvedIntent).toBeNull();

    let staleStateRead: { amount: number } | null = null;
    let currentRefRead: { amount: number } | null = null;
    await act(async () => {
      await handler.beginIntent({ amount: 100 });
      // Break durable claim release so classifyFailure RETAINS the record, which
      // is the "another claimant still holds it" case the branch must detect.
      Object.defineProperty(globalThis, 'indexedDB', {
        configurable: true,
        writable: true,
        value: undefined,
      });
      await handler.classifyFailure({ code: '23514', message: 'validation failed' });
      staleStateRead = handler.unresolvedIntent;
      currentRefRead = handler.getUnresolvedIntent();
    });

    // The state field is stale inside the handler — this is the trap, asserted so
    // nobody "simplifies" the call site back to it.
    expect(staleStateRead).toBeNull();
    // The accessor sees the survivor immediately.
    expect(currentRefRead).toEqual({ amount: 100 });
  });

  // Why NewVendorBill must NOT offer a reason prompt while a claim survives.
  // This is the vendor-bill shape at the layer that owns the behavior: once a
  // pending record exists, beginIntent() returns it VERBATIM and ignores the
  // intent it was handed. So the confirmed retry re-sends the ORIGINAL payload —
  // p_confirm_po_overage stays false and p_po_overage_reason never appears — and
  // the server repeats the identical refusal. A reason prompt there can only loop.
  it('drops the overage confirmation from a retry while a pending record survives', async () => {
    type BillArgs = { p_bill_number: string; p_confirm_po_overage: boolean; p_po_overage_reason?: string };
    const { result } = renderHook(() => useUncertainMutationIntent<BillArgs>({
      operation: 'create_vendor_bill',
      userId: 'admin-overage-retry',
      surface: 'new-vendor-bill',
      scope: 'bill-overage-retry',
    }));

    // First attempt: no confirmation, as the page sends it before the server refuses.
    await act(async () => {
      await result.current.beginIntent({ p_bill_number: 'VB-1', p_confirm_po_overage: false });
    });

    // The pending record is still there — which is exactly the state the page is in
    // when classifyFailure() cannot delete it because a peer tab holds a live claim.
    // The cause of survival does not matter here; its consequence does.
    expect(result.current.getUnresolvedIntent()).not.toBeNull();

    // The confirmed retry, exactly as the page performs it. handleSave(true, reason)
    // builds confirmed args, but the call site is
    //   unresolvedIntent ? beginIntent(unresolvedIntent) : beginIntent({ ...fresh })
    // and on the retry render unresolvedIntent IS set — so the confirmed args are
    // computed and then discarded before the hook ever sees them.
    // Build the CONFIRMED args the page computes on the retry, then apply the
    // page's own selection expression to them. This test previously passed the
    // already-unconfirmed survivor straight to beginIntent() and asserted it came
    // back unconfirmed — tautological, and green even if the page stopped
    // building confirmed args altogether. The defect is that the selection
    // discards them, so the selection is what has to be exercised.
    const confirmedArgs: BillArgs = {
      p_bill_number: 'VB-1',
      p_confirm_po_overage: true,
      p_po_overage_reason: 'Freight surcharge approved by the owner',
    };
    const survivor = result.current.getUnresolvedIntent() as BillArgs | null;
    // Verbatim shape of the call site: a surviving intent wins over fresh args.
    const sentToHook = survivor ?? confirmedArgs;
    // The confirmation the operator just supplied never reaches the hook at all.
    expect(sentToHook).not.toBe(confirmedArgs);

    let retried!: BillArgs;
    await act(async () => {
      retried = await result.current.beginIntent(sentToHook);
    });

    // The confirmation is gone: this retry is byte-identical to the refused one.
    expect(retried.p_confirm_po_overage).toBe(false);
    expect(retried.p_po_overage_reason).toBeUndefined();
    expect(retried).toEqual({ p_bill_number: 'VB-1', p_confirm_po_overage: false });
  });

  it('keeps an intent mismatch locked until the caller reconciles the receipt', async () => {
    const { result } = renderHook(() => useUncertainMutationIntent<{ amount: number }>());
    await act(async () => result.current.beginIntent({ amount: 100 }));

    await act(async () => {
      expect(await result.current.classifyFailure({ code: '22023', message: 'IDEMPOTENCY_INTENT_MISMATCH' }))
        .toBe('uncertain');
    });
    expect(result.current.unresolvedIntent).toEqual({ amount: 100 });
  });

  it('does not depend on Error instances for Supabase failures', async () => {
    const errorSpy = vi.fn();
    const plainObject = { code: '08007', message: 'transaction resolution unknown' };
    const { result } = renderHook(() => useUncertainMutationIntent<{ id: string }>());
    await act(async () => result.current.beginIntent({ id: 'one' }));
    await act(async () => errorSpy(await result.current.classifyFailure(plainObject)));
    expect(errorSpy).toHaveBeenCalledWith('uncertain');
    expect(result.current.isIntentLocked).toBe(true);
  });

  it('restores the exact payload and matching key after unmount or reload', async () => {
    const options = {
      operation: 'record_vendor_payment',
      userId: 'admin-1',
      surface: 'vendor-bill-detail',
      scope: 'bill-7',
    };
    const first = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));

    await act(async () => {
      await first.result.current.beginIntent({ amount: 12345 });
    });
    const originalKey = first.result.current.getIdempotencyKey();
    first.unmount();

    const restored = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    expect(restored.result.current.isIntentLocked).toBe(true);
    expect(restored.result.current.unresolvedIntent).toEqual({ amount: 12345 });
    expect(restored.result.current.getIdempotencyKey()).toBe(originalKey);

    await act(async () => restored.result.current.resolveIntent());
    restored.unmount();

    const cleared = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    expect(cleared.result.current.isIntentLocked).toBe(false);
  });

  it('retires the persisted payload and key after a definitive rejection', async () => {
    const options = {
      operation: 'create_vendor_bill',
      userId: 'admin-2',
      surface: 'new-vendor-bill',
    };
    const first = renderHook(() => useUncertainMutationIntent<{ bill: string }>(options));
    await act(async () => first.result.current.beginIntent({ bill: 'VB-9' }));

    await act(async () => {
      expect(await first.result.current.classifyFailure({ code: '23514', message: 'invalid bill' }))
        .toBe('definitive');
    });
    first.unmount();

    const restored = renderHook(() => useUncertainMutationIntent<{ bill: string }>(options));
    expect(restored.result.current.isIntentLocked).toBe(false);
  });

  it('fails closed before the caller can mutate when durable storage is unavailable', async () => {
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'storage-test-tab');
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('quota exceeded', 'QuotaExceededError');
    });
    const { result } = renderHook(() => useUncertainMutationIntent<{ amount: number }>({
      operation: 'record_vendor_payment',
      userId: 'admin-3',
      surface: 'vendor-bill-detail',
      scope: 'bill-8',
    }));

    await expect(act(async () => result.current.beginIntent({ amount: 5000 })))
      .rejects.toThrow('DURABLE_MUTATION_INTENT_STORAGE_UNAVAILABLE');
    expect(result.current.isIntentLocked).toBe(false);
    setItem.mockRestore();
  });

  it.each([
    ['mirror', (s: Storage, key: string) => s === window.localStorage && key.startsWith('crx:uncertain-mutation:v4:')],
    ['acknowledgment', (s: Storage, key: string) => s === window.sessionStorage && key.startsWith('crx:uncertain-mutation-ack:v1:')],
  ])('a failed %s write leaves no hidden record to block the next, different request (Sol MED)', async (_label, fails) => {
    const options = { operation: 'apply_product_setup', userId: `hidden-${_label}`, surface: 'bulk-product-import' };
    const originalSetItem = Storage.prototype.setItem;
    const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (fails(this, key)) throw new DOMException('quota exceeded', 'QuotaExceededError');
      return originalSetItem.call(this, key, value);
    });
    const first = renderHook(() => useUncertainMutationIntent<{ file: string }>(options));
    try {
      await expect(act(async () => first.result.current.beginIntent({ file: 'a.csv' })))
        .rejects.toThrow('DURABLE_MUTATION_INTENT_STORAGE_UNAVAILABLE');
    } finally {
      writes.mockRestore();
    }
    first.unmount();
    expect(window.localStorage.getItem(`crx:uncertain-mutation:v4:${JSON.stringify([options.operation, options.userId])}`)).toBeNull();

    const next = renderHook(() => useUncertainMutationIntent<{ file: string }>(options));
    expect(next.result.current.isIntentLocked).toBe(false);
    await act(async () => {
      expect(await next.result.current.beginIntent({ file: 'b.csv' })).toEqual({ file: 'b.csv' });
    });
  });

  it('shows the record as a lock when it cannot be removed after a failed mirror write (Luna LOW)', async () => {
    const options = { operation: 'apply_product_setup', userId: 'cleanup-fails', surface: 'bulk-product-import' };
    const originalSetItem = Storage.prototype.setItem;
    const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (this === window.localStorage && key.startsWith('crx:uncertain-mutation:v4:')) throw new DOMException('full', 'QuotaExceededError');
      return originalSetItem.call(this, key, value);
    });
    const realDelete = IDBObjectStore.prototype.delete;
    const deletes = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore) {
      this.transaction.abort();
      return realDelete.call(this, '__none__');
    });
    const { result } = renderHook(() => useUncertainMutationIntent<{ file: string }>(options));
    try {
      await expect(act(async () => result.current.beginIntent({ file: 'a.csv' })))
        .rejects.toThrow('DURABLE_MUTATION_INTENT_STORAGE_UNAVAILABLE');
    } finally {
      writes.mockRestore();
      deletes.mockRestore();
    }
    await act(async () => {});
    expect(result.current.isIntentLocked).toBe(true);
    expect(result.current.unresolvedIntent).toEqual({ file: 'a.csv' });
  });

  it('keeps a record another tab joined, even after that tab closed, when this tab’s acknowledgment write fails (Sol HIGH)', async () => {
    const options = { operation: 'record_vendor_payment', userId: 'joined-peer', surface: 'vendor-bill-detail', scope: 'bill-1' };
    const originalSetItem = Storage.prototype.setItem;
    let ackFailed = false;
    const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (this === window.sessionStorage && key.startsWith('crx:uncertain-mutation-ack:v1:')) {
        ackFailed = true;
        throw new DOMException('full', 'QuotaExceededError');
      }
      return originalSetItem.call(this, key, value);
    });
    // Once the acknowledgment has failed, the cleanup reads a record that a peer tab joined and has since closed.
    const realGet = IDBObjectStore.prototype.get;
    const gets = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, key) {
      const request = realGet.call(this, key);
      if (ackFailed) {
        request.addEventListener('success', () => {
          const stored = request.result as { record?: { claimTabIds: string[] } } | undefined;
          stored?.record?.claimTabIds.push('closed-peer-tab');
        });
      }
      return request;
    });
    const tabA = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    try {
      await expect(act(async () => tabA.result.current.beginIntent({ amount: 10000 })))
        .rejects.toThrow('DURABLE_MUTATION_INTENT_STORAGE_UNAVAILABLE');
    } finally {
      writes.mockRestore();
      gets.mockRestore();
    }
    await act(async () => {});
    expect(tabA.result.current.isIntentLocked).toBe(true);
    tabA.unmount();
    // After a reload the request is still shown, and a different payment cannot start under a new key.
    const reloaded = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    expect(reloaded.result.current.isIntentLocked).toBe(true);
    await expect(act(async () => reloaded.result.current.beginIntent({ amount: 5000 })))
      .rejects.toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
  });

  it('keeps the local copy when the cleanup itself fails, so a reload still shows the lock (Sol MED)', async () => {
    const options = { operation: 'apply_product_setup', userId: 'cleanup-fails-reload', surface: 'bulk-product-import' };
    const originalSetItem = Storage.prototype.setItem;
    const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (this === window.sessionStorage && key.startsWith('crx:uncertain-mutation-ack:v1:')) throw new DOMException('full', 'QuotaExceededError');
      return originalSetItem.call(this, key, value);
    });
    const realDelete = IDBObjectStore.prototype.delete;
    const deletes = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore) {
      this.transaction.abort();
      return realDelete.call(this, '__none__');
    });
    const first = renderHook(() => useUncertainMutationIntent<{ file: string }>(options));
    try {
      await expect(act(async () => first.result.current.beginIntent({ file: 'a.csv' }))).rejects.toThrow();
    } finally {
      writes.mockRestore();
      deletes.mockRestore();
    }
    first.unmount();
    const reloaded = renderHook(() => useUncertainMutationIntent<{ file: string }>(options));
    expect(reloaded.result.current.isIntentLocked).toBe(true);
    expect(reloaded.result.current.unresolvedIntent).toEqual({ file: 'a.csv' });
  });

  it('a double click cannot let the first prepare’s cleanup delete the record the second one handed out (Sol HIGH r2)', async () => {
    const options = { operation: 'apply_product_setup', userId: 'double-click', surface: 'bulk-product-import' };
    const originalSetItem = Storage.prototype.setItem;
    let ackFailures = 1;
    const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (this === window.sessionStorage && key.startsWith('crx:uncertain-mutation-ack:v1:') && ackFailures-- > 0) {
        throw new DOMException('full', 'QuotaExceededError');
      }
      return originalSetItem.call(this, key, value);
    });
    const page = renderHook(() => useUncertainMutationIntent<{ file: string }>(options));
    let outcomes: PromiseSettledResult<{ file: string }>[] = [];
    try {
      await act(async () => {
        outcomes = await Promise.allSettled([
          page.result.current.beginIntent({ file: 'a.csv' }),
          page.result.current.beginIntent({ file: 'a.csv' }),
        ]);
      });
    } finally {
      writes.mockRestore();
    }
    expect(outcomes.map((o) => o.status)).toEqual(['rejected', 'fulfilled']);
    const sentKey = page.result.current.getIdempotencyKey();
    expect(sentKey).toBeTruthy();
    page.unmount();
    // A real second tab has none of this tab's session notes and no local copy to go by: only IndexedDB.
    window.sessionStorage.clear();
    window.localStorage.clear();
    const otherTab = renderHook(() => useUncertainMutationIntent<{ file: string }>(options));
    await expect(act(async () => otherTab.result.current.beginIntent({ file: 'b.csv' })))
      .rejects.toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
    await act(async () => {
      await otherTab.result.current.beginIntent({ file: 'a.csv' });
    });
    expect(otherTab.result.current.getIdempotencyKey()).toBe(sentKey);
  });

  it('a failed mirror write never removes an earlier request that may have committed', async () => {
    const options = { operation: 'apply_product_setup', userId: 'kept-earlier', surface: 'bulk-product-import' };
    const first = renderHook(() => useUncertainMutationIntent<{ file: string }>(options));
    await act(async () => first.result.current.beginIntent({ file: 'a.csv' }));
    const earlierKey = first.result.current.getIdempotencyKey();
    first.unmount();
    const originalSetItem = Storage.prototype.setItem;
    const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (this === window.localStorage && key.startsWith('crx:uncertain-mutation:v4:')) throw new DOMException('full', 'QuotaExceededError');
      return originalSetItem.call(this, key, value);
    });
    const retry = renderHook(() => useUncertainMutationIntent<{ file: string }>(options));
    try {
      await expect(act(async () => retry.result.current.beginIntent({ file: 'a.csv' }))).rejects.toThrow();
    } finally {
      writes.mockRestore();
    }
    retry.unmount();
    const after = renderHook(() => useUncertainMutationIntent<{ file: string }>(options));
    await expect(act(async () => after.result.current.beginIntent({ file: 'b.csv' })))
      .rejects.toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
    expect(after.result.current.unresolvedIntent).toEqual({ file: 'a.csv' });
    await act(async () => {
      expect(await after.result.current.beginIntent({ file: 'a.csv' })).toEqual({ file: 'a.csv' });
    });
    expect(after.result.current.getIdempotencyKey()).toBe(earlierKey);
  });

  it('fails closed before mutation when transactional browser storage is unavailable', async () => {
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    const { result } = renderHook(() => useUncertainMutationIntent<{ amount: number }>({
      operation: 'record_vendor_payment',
      userId: 'admin-no-idb',
      surface: 'vendor-bill-detail',
      scope: 'bill-no-idb',
    }));

    await expect(act(async () => result.current.beginIntent({ amount: 5000 })))
      .rejects.toThrow('DURABLE_MUTATION_INTENT_STORAGE_UNAVAILABLE');
    expect(result.current.isIntentLocked).toBe(false);
    expect(window.localStorage.length).toBe(0);
  });

  it('preserves a saved receipt through inline-options rerenders when later acknowledgment writes fail', async () => {
    const options = { operation: 'record_vendor_payment', userId: 'ack-rerender-admin',
      surface: 'vendor-bill-detail', scope: 'ack-rerender-bill' };
    const { result, rerender } = renderHook(() =>
      useUncertainMutationIntent<{ amount: number }>({ ...options }));
    await act(async () => result.current.beginIntent({ amount: 10000 }));
    const originalKey = result.current.getIdempotencyKey();
    const originalSetItem = Storage.prototype.setItem;
    const ackWrites = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (this === window.sessionStorage && key.startsWith('crx:uncertain-mutation-ack:v1:')) {
        throw new DOMException('later acknowledgment write failed', 'QuotaExceededError');
      }
      return originalSetItem.call(this, key, value);
    });
    try {
      act(() => rerender());
      act(() => rerender());
      expect(ackWrites.mock.calls.filter(([key]) => key.startsWith('crx:uncertain-mutation-ack:v1:'))).toHaveLength(0);
      expect(result.current.isForeignIntentLocked).toBe(false);
      expect(result.current.unresolvedIntent).toEqual({ amount: 10000 });
      expect(result.current.getIdempotencyKey()).toBe(originalKey);
    } finally {
      ackWrites.mockRestore();
    }
    await act(async () => {
      expect(await result.current.beginIntent({ amount: 10000 })).toEqual({ amount: 10000 });
    });
    expect(result.current.getIdempotencyKey()).toBe(originalKey);
  });

  it('still requires acknowledgment persistence when switching back to a saved route identity', async () => {
    const { result, rerender } = renderHook(({ scope }: { scope: string }) =>
      useUncertainMutationIntent<{ amount: number }>({ operation: 'record_vendor_payment',
        userId: 'ack-route-admin', surface: 'vendor-bill-detail', scope }),
    { initialProps: { scope: 'bill-a' } });
    await act(async () => result.current.beginIntent({ amount: 10000 }));
    act(() => rerender({ scope: 'bill-b' }));
    const originalSetItem = Storage.prototype.setItem;
    const ackWrites = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (this === window.sessionStorage && key.startsWith('crx:uncertain-mutation-ack:v1:')) {
        throw new DOMException('new identity acknowledgment unavailable', 'QuotaExceededError');
      }
      return originalSetItem.call(this, key, value);
    });
    try {
      act(() => rerender({ scope: 'bill-a' }));
      expect(ackWrites.mock.calls.some(([key]) => key.startsWith('crx:uncertain-mutation-ack:v1:'))).toBe(true);
      expect(result.current.isIntentLocked).toBe(true);
      expect(result.current.isForeignIntentLocked).toBe(true);
      expect(() => result.current.getIdempotencyKey()).toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
    } finally {
      ackWrites.mockRestore();
    }
  });

  it('switches route scope without deleting the unresolved record owned by the prior route', async () => {
    const { result, rerender } = renderHook(
      ({ scope }: { scope: string }) => useUncertainMutationIntent<{ billId: string }>({
        operation: 'record_vendor_payment',
        userId: 'admin-4',
        surface: 'vendor-bill-detail',
        scope,
      }),
      { initialProps: { scope: 'bill-a' } },
    );

    await act(async () => result.current.beginIntent({ billId: 'bill-a' }));
    const billAKey = result.current.getIdempotencyKey();

    act(() => rerender({ scope: 'bill-b' }));
    expect(result.current.unresolvedIntent).toBeNull();
    expect(() => result.current.getIdempotencyKey()).toThrow('DURABLE_MUTATION_INTENT_CONFLICT');

    act(() => rerender({ scope: 'bill-a' }));
    expect(result.current.unresolvedIntent).toEqual({ billId: 'bill-a' });
    expect(result.current.getIdempotencyKey()).toBe(billAKey);
  });

  it('keeps an expired request locked and refuses to return a mutating key', async () => {
    let nowMs = Date.parse('2026-08-26T12:00:00Z');
    const now = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const options = {
      operation: 'record_vendor_payment',
      userId: 'admin-5',
      surface: 'vendor-bill-detail',
      scope: 'bill-expired',
    };
    const first = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    await act(async () => first.result.current.beginIntent({ amount: 9000 }));
    const originalKey = first.result.current.getIdempotencyKey();
    first.unmount();

    nowMs += 23 * 60 * 60 * 1000;
    const restored = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    expect(restored.result.current.isIntentLocked).toBe(true);
    expect(restored.result.current.isRetryExpired).toBe(true);
    expect(await restored.result.current.beginIntent({ amount: 1 })).toEqual({ amount: 9000 });
    expect(() => restored.result.current.getIdempotencyKey())
      .toThrow('DURABLE_MUTATION_INTENT_RETRY_EXPIRED');
    expect(await restored.result.current.classifyFailure(new Error('DURABLE_MUTATION_INTENT_RETRY_EXPIRED')))
      .toBe('uncertain');
    expect(window.localStorage.getItem(
      `crx:uncertain-mutation:v4:${JSON.stringify([
        options.operation,
        options.userId,
      ])}`,
    )).toContain(originalKey);
    restored.unmount();
    now.mockRestore();
  });

  it('refuses to clear a retryable request and clears it only after the window expires (KI-27)', async () => {
    let nowMs = Date.parse('2026-08-26T12:00:00Z');
    const now = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const options = {
      operation: 'record_vendor_payment',
      userId: 'admin-ki27',
      surface: 'vendor-bill-detail',
      scope: 'bill-ki27',
    };
    const storageKey = `crx:uncertain-mutation:v4:${JSON.stringify([options.operation, options.userId])}`;
    const first = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    await act(async () => first.result.current.beginIntent({ amount: 9000 }));
    const originalKey = first.result.current.getIdempotencyKey();

    expect(first.result.current.clearableExpiredRequest).toBeNull();
    await expect(first.result.current.clearExpiredIntent(originalKey)).rejects.toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
    expect(first.result.current.isIntentLocked).toBe(true);
    expect(first.result.current.getIdempotencyKey()).toBe(originalKey);

    // The local mirror alone must not decide: IndexedDB still holds a retryable request.
    window.localStorage.removeItem(storageKey);
    window.sessionStorage.clear();
    first.unmount();
    const mirrorless = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    await expect(mirrorless.result.current.clearExpiredIntent(originalKey)).rejects.toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
    expect(await mirrorless.result.current.beginIntent({ amount: 9000 })).toEqual({ amount: 9000 });
    expect(mirrorless.result.current.getIdempotencyKey()).toBe(originalKey);
    mirrorless.unmount();

    nowMs += 23 * 60 * 60 * 1000;
    // Another screen sees the lock but cannot clear it: only the saving screen shows the saved values.
    const foreign = renderHook(() => useUncertainMutationIntent<{ amount: number }>({ ...options, scope: 'bill-other' }));
    expect(foreign.result.current.isIntentLocked).toBe(true);
    expect(foreign.result.current.clearableExpiredRequest).toBeNull();
    await expect(foreign.result.current.clearExpiredIntent(originalKey)).rejects.toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
    foreign.unmount();
    const expired = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    expect(expired.result.current.isRetryExpired).toBe(true);
    expect(expired.result.current.clearableExpiredRequest).toMatchObject({
      surface: 'vendor-bill-detail',
      scope: 'bill-ki27',
      idempotencyKey: originalKey,
    });
    // A different request than the one reviewed is refused, even though it expired.
    await expect(expired.result.current.clearExpiredIntent('record_vendor_payment:admin-ki27:other'))
      .rejects.toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
    expect(expired.result.current.isIntentLocked).toBe(true);
    await act(async () => expired.result.current.clearExpiredIntent(originalKey));
    expect(expired.result.current.isIntentLocked).toBe(false);
    expect(expired.result.current.isRetryExpired).toBe(false);
    expect(window.localStorage.getItem(storageKey)).toBeNull();

    await act(async () => expired.result.current.beginIntent({ amount: 4200 }));
    expect(expired.result.current.unresolvedIntent).toEqual({ amount: 4200 });
    expect(expired.result.current.getIdempotencyKey()).not.toBe(originalKey);
    expired.unmount();
    now.mockRestore();
  });

  it('refuses to clear while the server says the request could still save, whatever this clock says (KI-27)', async () => {
    let nowMs = Date.parse('2026-08-26T12:00:00Z');
    const now = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const options = {
      operation: 'record_vendor_payment',
      userId: 'admin-ki27-server',
      surface: 'vendor-bill-detail',
      scope: 'bill-ki27-server',
    };
    const storageKey = `crx:uncertain-mutation:v4:${JSON.stringify([options.operation, options.userId])}`;
    const checkKey = (key: string) => `crx:uncertain-mutation-clear-check:v2:${key}`;
    const first = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    await act(async () => first.result.current.beginIntent({ amount: 9000 }));
    const originalKey = first.result.current.getIdempotencyKey();
    first.unmount();

    // The device clock jumps a week ahead seconds after the request: it looks expired here.
    nowMs += 7 * 24 * 60 * 60 * 1000;
    const expired = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    expect(expired.result.current.clearableExpiredRequest?.idempotencyKey).toBe(originalKey);

    // Still saving on the server: refused, nothing stored, nothing cleared.
    clearCheck.mockResolvedValueOnce({ data: { safe: false, reason: 'in_progress', checked_at: '2026-08-26T12:00:05+00:00' }, error: null });
    const inProgress = expired.result.current.clearExpiredIntent(originalKey);
    await expect(inProgress).rejects.toBeInstanceOf(UncertainClearNotYetError);
    await expect(inProgress).rejects.toMatchObject({ reason: 'in_progress', waitUntil: null });
    expect(window.localStorage.getItem(checkKey(originalKey))).toBeNull();
    expect(clearCheck).toHaveBeenLastCalledWith('retire_uncertain_request', { p_request_key: originalKey, p_idempotency_key: originalKey });

    // Not recorded: the server starts its own 15-minute wait and the clear keeps the server's signed token.
    clearCheck.mockResolvedValueOnce({
      data: { safe: false, reason: 'first_check', checked_at: '2026-08-26T12:00:10+00:00', wait_until: '2026-08-26T12:15:10+00:00', first_check_token: '1787745610000000.signed' },
      error: null,
    });
    await expect(expired.result.current.clearExpiredIntent(originalKey))
      .rejects.toMatchObject({ reason: 'first_check', waitUntil: '2026-08-26T12:15:10+00:00' });
    expect(window.localStorage.getItem(checkKey(originalKey))).toBe('1787745610000000.signed');

    // Asked again too soon by server time: the stored token is sent, the device clock is not.
    clearCheck.mockResolvedValueOnce({
      data: { safe: false, reason: 'waiting', checked_at: '2026-08-26T12:05:00+00:00', wait_until: '2026-08-26T12:15:10+00:00' },
      error: null,
    });
    await expect(expired.result.current.clearExpiredIntent(originalKey)).rejects.toMatchObject({ reason: 'waiting' });
    expect(clearCheck).toHaveBeenLastCalledWith('retire_uncertain_request', {
      p_request_key: originalKey,
      p_idempotency_key: originalKey,
      p_first_check_token: '1787745610000000.signed',
    });
    expect(window.localStorage.getItem(checkKey(originalKey))).toBe('1787745610000000.signed');

    // A failed server call never clears.
    clearCheck.mockResolvedValueOnce({ data: null, error: new Error('network down') });
    await expect(expired.result.current.clearExpiredIntent(originalKey)).rejects.toThrow('network down');
    expect(expired.result.current.isIntentLocked).toBe(true);
    expect(window.localStorage.getItem(storageKey)).toContain(originalKey);
    expect(expired.result.current.getUnresolvedIntent()).toEqual({ amount: 9000 });

    // The server says it is safe: cleared, and the stored check time goes with it.
    clearCheck.mockResolvedValueOnce({ data: { safe: true, reason: 'not_recorded_after_wait', checked_at: '2026-08-26T12:16:00+00:00' }, error: null });
    await act(async () => expired.result.current.clearExpiredIntent(originalKey));
    expect(expired.result.current.isIntentLocked).toBe(false);
    expect(window.localStorage.getItem(storageKey)).toBeNull();
    expect(window.localStorage.getItem(checkKey(originalKey))).toBeNull();
    expired.unmount();
    now.mockRestore();
  });

  it('keeps the server token in memory when this browser refuses to store it (KI-27)', async () => {
    let nowMs = Date.parse('2026-08-26T12:00:00Z');
    const now = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const options = { operation: 'adjust_inventory', userId: 'admin-ki27-full', surface: 'inventory', scope: 'inv-ki27-full' };
    const first = renderHook(() => useUncertainMutationIntent<{ delta: number }>(options));
    await act(async () => first.result.current.beginIntent({ delta: 1 }));
    const key = first.result.current.getIdempotencyKey();
    first.unmount();
    nowMs += 24 * 60 * 60 * 1000;
    const expired = renderHook(() => useUncertainMutationIntent<{ delta: number }>(options));
    const realSet = Storage.prototype.setItem;
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith('crx:uncertain-mutation-clear-check:')) throw new Error('QuotaExceededError');
      return realSet.call(this, k, v);
    });
    clearCheck.mockResolvedValueOnce({
      data: { safe: false, reason: 'first_check', checked_at: '2026-08-26T12:00:10+00:00', first_check_token: '1.mem' },
      error: null,
    });
    await expect(expired.result.current.clearExpiredIntent(key)).rejects.toMatchObject({ reason: 'first_check' });
    clearCheck.mockResolvedValueOnce({ data: { safe: true, reason: 'not_recorded_after_wait', checked_at: '2026-08-26T12:16:00+00:00' }, error: null });
    await act(async () => expired.result.current.clearExpiredIntent(key));
    expect(clearCheck).toHaveBeenLastCalledWith('retire_uncertain_request', { p_request_key: key, p_idempotency_key: key, p_first_check_token: '1.mem' });
    setItem.mockRestore();
    expired.unmount();
    now.mockRestore();
  });

  it('sends only the batch key; the server finds and retires the rows under it (KI-27)', async () => {
    let nowMs = Date.parse('2026-08-26T12:00:00Z');
    const now = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const options = {
      operation: 'adjust_inventory_batch',
      userId: 'admin-ki27-batch',
      surface: 'inventory-batch-adjust',
    };
    const first = renderHook(() => useUncertainMutationIntent<{ rows: string[] }>(options));
    await act(async () => first.result.current.beginIntent({ rows: ['row-a', 'row-b'] }));
    const key = first.result.current.getIdempotencyKey();
    first.unmount();
    nowMs += 24 * 60 * 60 * 1000;
    const expired = renderHook(() => useUncertainMutationIntent<{ rows: string[] }>(options));
    clearCheck.mockResolvedValueOnce({ data: { safe: true, reason: 'recorded', checked_at: '2026-08-27T12:00:00+00:00' }, error: null });
    await act(async () => expired.result.current.clearExpiredIntent(key));
    expect(clearCheck).toHaveBeenLastCalledWith('retire_uncertain_request', {
      p_request_key: key,
      p_idempotency_key: key,
    });
    expect(expired.result.current.isIntentLocked).toBe(false);
    expired.unmount();
    now.mockRestore();
  });

  it('refuses to clear when IndexedDB holds a damaged record behind an expired mirror (KI-27)', async () => {
    let nowMs = Date.parse('2026-08-26T12:00:00Z');
    const now = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const options = {
      operation: 'record_vendor_payment',
      userId: 'admin-ki27-damaged',
      surface: 'vendor-bill-detail',
      scope: 'bill-ki27-damaged',
    };
    const storageKey = `crx:uncertain-mutation:v4:${JSON.stringify([options.operation, options.userId])}`;
    const first = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    await act(async () => first.result.current.beginIntent({ amount: 9000 }));
    const originalKey = first.result.current.getIdempotencyKey();
    first.unmount();
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open('crx_durable_mutation_intents', 1);
      open.onsuccess = () => {
        const tx = open.result.transaction('intents', 'readwrite');
        tx.objectStore('intents').put({ storageKey, record: { version: 4, status: 'pending' } });
        tx.oncomplete = () => { open.result.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      open.onerror = () => reject(open.error);
    });

    nowMs += 23 * 60 * 60 * 1000;
    const expired = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    expect(expired.result.current.isRetryExpired).toBe(true);
    await expect(expired.result.current.clearExpiredIntent(originalKey)).rejects.toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
    expect(expired.result.current.isIntentLocked).toBe(true);
    expect(window.localStorage.getItem(storageKey)).not.toBeNull();
    expired.unmount();
    now.mockRestore();
  });

  it('fails closed for a legacy durable record that has no retry deadline', async () => {
    const options = {
      operation: 'receive_po_items',
      userId: 'admin-6',
      surface: 'quick-receive',
    };
    const storageKey = `crx:uncertain-mutation:v1:${JSON.stringify([
      options.operation,
      options.userId,
      options.surface,
      '',
    ])}`;
    window.sessionStorage.setItem(storageKey, JSON.stringify({
      version: 1,
      operation: options.operation,
      userId: options.userId,
      surface: options.surface,
      scope: '',
      idempotencyKey: 'receive_po_items:admin-6:legacy',
      intent: { item: 'frozen' },
    }));

    const restored = renderHook(() => useUncertainMutationIntent<{ item: string }>(options));
    expect(restored.result.current.unresolvedIntent).toEqual({ item: 'frozen' });
    expect(restored.result.current.isRetryExpired).toBe(true);
    expect(() => restored.result.current.getIdempotencyKey())
      .toThrow('DURABLE_MUTATION_INTENT_RETRY_EXPIRED');
    // KI-27: an unknown deadline is never clearable; only manual reconciliation unlocks it.
    expect(restored.result.current.clearableExpiredRequest).toBeNull();
    await expect(restored.result.current.clearExpiredIntent('receive_po_items:admin-6:legacy')).rejects.toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
    expect(restored.result.current.isIntentLocked).toBe(true);
    expect(window.sessionStorage.getItem(storageKey)).toBeNull();
    expect(window.localStorage.getItem(
      `crx:uncertain-mutation:v4:${JSON.stringify([
        options.operation,
        options.userId,
      ])}`,
    )).toContain('legacy');
  });

  it('survives tab or PWA closure because the unresolved record is in localStorage', async () => {
    const options = {
      operation: 'record_vendor_payment',
      userId: 'admin-pwa',
      surface: 'vendor-bill-detail',
      scope: 'bill-pwa',
      getIntentIdentity: (intent: { args: { bill: string; amount: number } }) => intent.args,
    };
    const first = renderHook(() => useUncertainMutationIntent(options));
    await act(async () => first.result.current.beginIntent({ args: { bill: 'bill-pwa', amount: 12_500 } }));
    const originalKey = first.result.current.getIdempotencyKey();

    window.sessionStorage.clear();
    first.unmount();

    const reopened = renderHook(() => useUncertainMutationIntent(options));
    expect(reopened.result.current.unresolvedIntent)
      .toEqual({ args: { bill: 'bill-pwa', amount: 12_500 } });
    expect(reopened.result.current.getIdempotencyKey()).toBe(originalKey);
  });

  it('recovers the original key from IndexedDB if the local UI mirror is missing', async () => {
    const options = {
      operation: 'record_vendor_payment',
      userId: 'admin-idb-recovery',
      surface: 'vendor-bill-detail',
      scope: 'bill-idb-recovery',
      getIntentIdentity: (intent: { amount: number }) => intent,
    };
    const first = renderHook(() => useUncertainMutationIntent(options));
    await act(async () => first.result.current.beginIntent({ amount: 17_500 }));
    const originalKey = first.result.current.getIdempotencyKey();
    first.unmount();
    window.localStorage.clear();
    // Exercise IndexedDB-only recovery, without the newly durable per-tab
    // acknowledgment record providing an earlier safe recovery path.
    window.sessionStorage.clear();

    const reopened = renderHook(() => useUncertainMutationIntent(options));
    expect(reopened.result.current.isIntentLocked).toBe(false);
    await act(async () => reopened.result.current.beginIntent({ amount: 17_500 }));
    expect(reopened.result.current.isIntentLocked).toBe(true);
    expect(reopened.result.current.getIdempotencyKey()).toBe(originalKey);
  });

  it('synchronizes an already-open second tab when localStorage changes', async () => {
    const options = {
      operation: 'create_vendor_bill',
      userId: 'admin-tabs',
      surface: 'new-vendor-bill',
      getIntentIdentity: (intent: { bill: string }) => intent,
    };
    const firstTab = renderHook(() => useUncertainMutationIntent(options));
    const secondTab = renderHook(() => useUncertainMutationIntent(options));
    expect(secondTab.result.current.isIntentLocked).toBe(false);

    await act(async () => firstTab.result.current.beginIntent({ bill: 'VB-TABS' }));
    const storageKey = `crx:uncertain-mutation:v4:${JSON.stringify([
      options.operation,
      options.userId,
    ])}`;
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: storageKey,
        newValue: window.localStorage.getItem(storageKey),
        storageArea: window.localStorage,
      }));
    });

    expect(secondTab.result.current.isIntentLocked).toBe(true);
    expect(secondTab.result.current.unresolvedIntent).toEqual({ bill: 'VB-TABS' });
    await act(async () => secondTab.result.current.beginIntent({ bill: 'VB-TABS' }));
    expect(secondTab.result.current.getIdempotencyKey())
      .toBe(firstTab.result.current.getIdempotencyKey());
  });

  describe('retrying one specific pending request (requireIdempotencyKey)', () => {
    const options = {
      operation: 'adjust_inventory_batch',
      userId: 'admin-required-key',
      surface: 'inventory-batch-adjust',
      getIntentIdentity: (intent: { batch: string }) => intent,
    };
    const storageKey = `crx:uncertain-mutation:v4:${JSON.stringify([options.operation, options.userId])}`;
    const deliverStorageEvent = () => act(() => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: storageKey,
        newValue: window.localStorage.getItem(storageKey),
        storageArea: window.localStorage,
      }));
    });

    function renderTwoTabs() {
      window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'required-key-tab-a');
      const firstTab = renderHook(() => useUncertainMutationIntent(options));
      window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'required-key-tab-b');
      const secondTab = renderHook(() => useUncertainMutationIntent(options));
      return { firstTab, secondTab };
    }

    it('accepts two consecutive receipts on the same screen with distinct keys', async () => {
      const { result } = renderHook(() => useUncertainMutationIntent({
        ...options, operation: 'receive_po_items', surface: 'quick-receive',
      }));
      const receipt = { batch: 'same delivery size' };
      await act(async () => result.current.beginIntent(receipt, result.current.reviewedRequest));
      const firstKey = result.current.getIdempotencyKey();
      await act(async () => result.current.resolveIntent());
      await act(async () => result.current.beginIntent(receipt, result.current.reviewedRequest));
      expect(result.current.getPendingIdempotencyKey()).toBeTruthy();
      expect(result.current.getIdempotencyKey()).not.toBe(firstKey);
      await act(async () => result.current.resolveIntent());
      expect(result.current.getPendingIdempotencyKey()).toBeNull();
    });

    it('refuses a fresh confirmation when another tab finished during a balance read', async () => {
      const { firstTab, secondTab } = renderTwoTabs();
      const review = secondTab.result.current.reviewedRequest;
      await act(async () => firstTab.result.current.beginIntent({ batch: 'B-1' }));
      await act(async () => firstTab.result.current.resolveIntent());
      const saved = window.localStorage.getItem(storageKey);
      await act(async () => {
        await expect(secondTab.result.current.beginIntent({ batch: 'B-1' }, review))
          .rejects.toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
      });
      expect(window.localStorage.getItem(storageKey)).toBe(saved);
      expect(secondTab.result.current.getPendingIdempotencyKey()).toBeNull();
      await act(async () => secondTab.result.current.beginIntent({ batch: 'B-2' }, secondTab.result.current.reviewedRequest));
      expect(secondTab.result.current.getPendingIdempotencyKey()).toBeTruthy();
    });

    it('retries under the required key while that request is still pending', async () => {
      const { firstTab, secondTab } = renderTwoTabs();
      await act(async () => firstTab.result.current.beginIntent({ batch: 'B-1' }));
      const originalKey = firstTab.result.current.getIdempotencyKey();
      deliverStorageEvent();
      expect(secondTab.result.current.getPendingIdempotencyKey()).toBe(originalKey);

      await act(async () => secondTab.result.current.beginIntent(
        { batch: 'B-1' },
        { requireIdempotencyKey: originalKey },
      ));
      expect(secondTab.result.current.getIdempotencyKey()).toBe(originalKey);
    });

    it('fails closed without minting a new key when a peer resolved the request first', async () => {
      const { firstTab, secondTab } = renderTwoTabs();
      await act(async () => firstTab.result.current.beginIntent({ batch: 'B-1' }));
      const originalKey = firstTab.result.current.getIdempotencyKey();
      deliverStorageEvent();
      const shownKey = secondTab.result.current.getPendingIdempotencyKey()!;
      expect(secondTab.result.current.reviewedRequest).toEqual({ requireIdempotencyKey: shownKey });

      // The peer finishes the request; this tab has not heard about it yet.
      await act(async () => firstTab.result.current.resolveIntent());
      expect(secondTab.result.current.getUnresolvedIntent()).toEqual({ batch: 'B-1' });

      await act(async () => {
        await expect(secondTab.result.current.beginIntent(
          { batch: 'B-1' },
          { requireIdempotencyKey: shownKey },
        )).rejects.toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
      });
      const stored = JSON.parse(window.localStorage.getItem(storageKey)!);
      expect(stored.status).toBe('resolved');
      expect(stored.idempotencyKey).toBe(originalKey);
      expect(secondTab.result.current.unresolvedIntent).toBeNull();
      expect(() => secondTab.result.current.getIdempotencyKey()).toThrow();
    });

    it('fails closed inside the durable transaction when only the local mirror is stale', async () => {
      const { firstTab, secondTab } = renderTwoTabs();
      await act(async () => firstTab.result.current.beginIntent({ batch: 'B-1' }));
      const originalKey = firstTab.result.current.getIdempotencyKey();
      const pendingMirror = window.localStorage.getItem(storageKey)!;
      await act(async () => firstTab.result.current.resolveIntent());
      // IndexedDB holds the resolved record; localStorage still says pending.
      window.localStorage.setItem(storageKey, pendingMirror);

      await act(async () => {
        await expect(secondTab.result.current.beginIntent(
          { batch: 'B-1' },
          { requireIdempotencyKey: originalKey },
        )).rejects.toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
      });
      const stored = JSON.parse(window.localStorage.getItem(storageKey)!);
      expect(stored.status).toBe('resolved');
      expect(stored.idempotencyKey).toBe(originalKey);
      expect(secondTab.result.current.unresolvedIntent).toBeNull();
    });

    it('fails closed inside the durable transaction when a stale mirror hides a newer pending request', async () => {
      const { firstTab, secondTab } = renderTwoTabs();
      await act(async () => firstTab.result.current.beginIntent({ batch: 'B-1' }));
      const originalKey = firstTab.result.current.getIdempotencyKey();
      const originalMirror = window.localStorage.getItem(storageKey)!;
      await act(async () => firstTab.result.current.resolveIntent());
      await act(async () => firstTab.result.current.beginIntent({ batch: 'B-1' }));
      const newerKey = firstTab.result.current.getIdempotencyKey();
      // IndexedDB holds the newer pending request; localStorage still shows the
      // original one, so only the in-transaction check can see the replacement.
      window.localStorage.setItem(storageKey, originalMirror);

      await act(async () => {
        await expect(secondTab.result.current.beginIntent(
          { batch: 'B-1' },
          { requireIdempotencyKey: originalKey },
        )).rejects.toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
      });
      const stored = JSON.parse(window.localStorage.getItem(storageKey)!);
      expect(stored.idempotencyKey).toBe(newerKey);
      expect(stored.claimTabIds.some((claim: string) => claim.startsWith('required-key-tab-b:'))).toBe(false);
    });

    it('fails closed when the request was replaced by a newer pending one', async () => {
      const { firstTab, secondTab } = renderTwoTabs();
      await act(async () => firstTab.result.current.beginIntent({ batch: 'B-1' }));
      const originalKey = firstTab.result.current.getIdempotencyKey();
      await act(async () => firstTab.result.current.resolveIntent());
      await act(async () => firstTab.result.current.beginIntent({ batch: 'B-1' }));
      const newerKey = firstTab.result.current.getIdempotencyKey();
      expect(newerKey).not.toBe(originalKey);

      await act(async () => {
        await expect(secondTab.result.current.beginIntent(
          { batch: 'B-1' },
          { requireIdempotencyKey: originalKey },
        )).rejects.toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
      });
      expect(JSON.parse(window.localStorage.getItem(storageKey)!).idempotencyKey).toBe(newerKey);
    });
  });

  it('rejects a different concurrent request from the same surface instead of reporting the winner as its result', async () => {
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'tab-a');
    const firstTab = renderHook(() => useUncertainMutationIntent<{ bill: string }>({
      operation: 'create_vendor_bill',
      userId: 'admin-race',
      surface: 'new-vendor-bill',
    }));
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'tab-b');
    const secondTab = renderHook(() => useUncertainMutationIntent<{ bill: string }>({
      operation: 'create_vendor_bill',
      userId: 'admin-race',
      surface: 'new-vendor-bill',
    }));

    let outcomes!: PromiseSettledResult<{ bill: string }>[];
    await act(async () => {
      outcomes = await Promise.allSettled([
        firstTab.result.current.beginIntent({ bill: 'VB-A' }),
        secondTab.result.current.beginIntent({ bill: 'VB-B' }),
      ]);
    });

    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    const rejection = outcomes.find((outcome) => outcome.status === 'rejected');
    expect(rejection).toMatchObject({
      status: 'rejected',
      reason: expect.objectContaining({ message: 'DURABLE_MUTATION_INTENT_CONFLICT' }),
    });
    const stored = JSON.parse(window.localStorage.getItem(
      `crx:uncertain-mutation:v4:${JSON.stringify(['create_vendor_bill', 'admin-race'])}`,
    )!);
    expect(stored.claimTabIds).toHaveLength(1);
    expect([{ bill: 'VB-A' }, { bill: 'VB-B' }]).toContainEqual(stored.intent);
  });

  it('coordinates identical concurrent same-surface requests under one request version and key', async () => {
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'same-tab-a');
    const firstTab = renderHook(() => useUncertainMutationIntent<{ bill: string }>({
      operation: 'create_vendor_bill',
      userId: 'admin-same-race',
      surface: 'new-vendor-bill',
    }));
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'same-tab-b');
    const secondTab = renderHook(() => useUncertainMutationIntent<{ bill: string }>({
      operation: 'create_vendor_bill',
      userId: 'admin-same-race',
      surface: 'new-vendor-bill',
    }));

    await act(async () => {
      const values = await Promise.all([
        firstTab.result.current.beginIntent({ bill: 'VB-SAME' }),
        secondTab.result.current.beginIntent({ bill: 'VB-SAME' }),
      ]);
      expect(values).toEqual([{ bill: 'VB-SAME' }, { bill: 'VB-SAME' }]);
    });

    expect(secondTab.result.current.getIdempotencyKey())
      .toBe(firstTab.result.current.getIdempotencyKey());
    const stored = JSON.parse(window.localStorage.getItem(
      `crx:uncertain-mutation:v4:${JSON.stringify(['create_vendor_bill', 'admin-same-race'])}`,
    )!);
    expect(stored.claimTabIds.some((claim: string) => claim.startsWith('same-tab-a:'))).toBe(true);
    expect(stored.claimTabIds.some((claim: string) => claim.startsWith('same-tab-b:'))).toBe(true);
  });

  it('re-sends a peer-completed attempt under its original key instead of minting a second one', async () => {
    const options = {
      operation: 'adjust_inventory',
      userId: 'admin-peer-resolved',
      surface: 'inventory-page',
    };
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'stale-tab');
    const staleTab = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'peer-tab');
    const peerTab = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));

    // The stale tab's reply is lost, so its attempt stays pending.
    await act(async () => staleTab.result.current.beginIntent({ quantity: 5 }));
    const originalKey = staleTab.result.current.getIdempotencyKey();
    await act(async () => {
      expect(await staleTab.result.current.classifyFailure({ code: 'ETIMEDOUT', message: 'socket timeout' }))
        .toBe('uncertain');
    });

    // A peer tab retries the same request under the same key, and it commits.
    await act(async () => peerTab.result.current.beginIntent({ quantity: 5 }));
    expect(peerTab.result.current.getIdempotencyKey()).toBe(originalKey);
    await act(async () => peerTab.result.current.resolveIntent());

    // No storage event reaches the stale tab before its operator retries. The
    // retry must reuse the committed key so the server replays its receipt;
    // adjust_inventory replays by key alone, so a fresh key applies it twice.
    await act(async () => staleTab.result.current.beginIntent({ quantity: 5 }));
    expect(staleTab.result.current.getIdempotencyKey()).toBe(originalKey);
  });

  it('keeps the original key when the peer completion arrives by storage event first', async () => {
    const options = {
      operation: 'adjust_inventory',
      userId: 'admin-peer-resolved-event',
      surface: 'inventory-page',
    };
    const storageKey = `crx:uncertain-mutation:v4:${JSON.stringify([options.operation, options.userId])}`;
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'stale-tab-event');
    const staleTab = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'peer-tab-event');
    const peerTab = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));

    await act(async () => staleTab.result.current.beginIntent({ quantity: 5 }));
    const originalKey = staleTab.result.current.getIdempotencyKey();
    await act(async () => {
      await staleTab.result.current.classifyFailure({ code: 'ETIMEDOUT', message: 'socket timeout' });
    });
    await act(async () => peerTab.result.current.beginIntent({ quantity: 5 }));
    await act(async () => peerTab.result.current.resolveIntent());
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: storageKey,
        newValue: window.localStorage.getItem(storageKey),
        storageArea: window.localStorage,
      }));
    });

    // The completed receipt remains an explicit retry, not an unlocked form
    // that could misrepresent a new identical adjustment as applied.
    expect(staleTab.result.current.isIntentLocked).toBe(true);
    expect(staleTab.result.current.unresolvedIntent).toEqual({ quantity: 5 });
    await act(async () => staleTab.result.current.beginIntent({ quantity: 5 }));
    expect(staleTab.result.current.getIdempotencyKey()).toBe(originalKey);
    await act(async () => staleTab.result.current.resolveIntent());
    expect(staleTab.result.current.isIntentLocked).toBe(false);
    await act(async () => staleTab.result.current.beginIntent({ quantity: 5 }));
    expect(staleTab.result.current.getIdempotencyKey()).not.toBe(originalKey);
  });

  it('retains a peer-completed exact retry through reload until this tab acknowledges it', async () => {
    const options = {
      operation: 'adjust_inventory', userId: 'admin-peer-reload', surface: 'inventory-page',
    };
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'reload-original');
    const original = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));
    await act(async () => original.result.current.beginIntent({ quantity: 5 }));
    const committedKey = original.result.current.getIdempotencyKey();
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'reload-peer');
    const peer = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));
    await act(async () => peer.result.current.beginIntent({ quantity: 5 }));
    await act(async () => peer.result.current.resolveIntent());
    original.unmount();

    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'reload-original');
    const reopened = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));
    expect(reopened.result.current.isIntentLocked).toBe(true);
    expect(reopened.result.current.unresolvedIntent).toEqual({ quantity: 5 });
    await act(async () => reopened.result.current.beginIntent({ quantity: 5 }));
    expect(reopened.result.current.getIdempotencyKey()).toBe(committedKey);
    await act(async () => reopened.result.current.resolveIntent());
    reopened.unmount();
    const acknowledged = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));
    expect(acknowledged.result.current.isIntentLocked).toBe(false);
    await act(async () => acknowledged.result.current.beginIntent({ quantity: 5 }));
    expect(acknowledged.result.current.getIdempotencyKey()).not.toBe(committedKey);
  });

  it('keeps an older unacknowledged request locked if a peer completes newer work before reload', async () => {
    const options = {
      operation: 'adjust_inventory', userId: 'admin-older-ack-reload', surface: 'inventory-page',
    };
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'older-original');
    const original = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));
    await act(async () => original.result.current.beginIntent({ quantity: 5 }));
    const originalKey = original.result.current.getIdempotencyKey();
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'older-peer');
    const peer = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));
    await act(async () => peer.result.current.beginIntent({ quantity: 5 }));
    await act(async () => peer.result.current.resolveIntent());
    await act(async () => peer.result.current.beginIntent({ quantity: 10 }));
    const newerKey = peer.result.current.getIdempotencyKey();
    expect(newerKey).not.toBe(originalKey);
    await act(async () => peer.result.current.resolveIntent());
    original.unmount();

    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'older-original');
    const reopened = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));
    expect(reopened.result.current.isIntentLocked).toBe(true);
    expect(reopened.result.current.unresolvedIntent).toEqual({ quantity: 5 });
    await act(async () => {
      await expect(reopened.result.current.beginIntent({ quantity: 5 }))
        .rejects.toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
    });
    expect(() => reopened.result.current.getIdempotencyKey())
      .toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
    expect(reopened.result.current.isIntentLocked).toBe(true);
    const durable = JSON.parse(Object.entries(window.localStorage)
      .find(([key]) => key.startsWith('crx:uncertain-mutation:v4:'))![1]);
    expect(durable.idempotencyKey).toBe(newerKey);
    expect(durable.status).toBe('resolved');
  });

  it('lets both unacknowledged tabs retry the same peer-completed receipt', async () => {
    const options = {
      operation: 'adjust_inventory', userId: 'admin-two-peer-retries', surface: 'inventory-page',
    };
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'retry-first');
    const first = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));
    await act(async () => first.result.current.beginIntent({ quantity: 5 }));
    const receiptKey = first.result.current.getIdempotencyKey();
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'retry-second');
    const second = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));
    await act(async () => second.result.current.beginIntent({ quantity: 5 }));
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'retry-completer');
    const completer = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));
    await act(async () => completer.result.current.beginIntent({ quantity: 5 }));
    await act(async () => completer.result.current.resolveIntent());
    await act(async () => first.result.current.beginIntent({ quantity: 5 }));
    await act(async () => second.result.current.beginIntent({ quantity: 5 }));
    expect(first.result.current.getIdempotencyKey()).toBe(receiptKey);
    expect(second.result.current.getIdempotencyKey()).toBe(receiptKey);
    await act(async () => first.result.current.resolveIntent());
    await act(async () => second.result.current.resolveIntent());
    expect(first.result.current.isIntentLocked).toBe(false);
    expect(second.result.current.isIntentLocked).toBe(false);
  });

  it('gives an identical follow-up a fresh key once this tab completed its own request', async () => {
    const options = {
      operation: 'adjust_inventory',
      userId: 'admin-own-follow-up',
      surface: 'inventory-page',
    };
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'own-tab');
    const { result } = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));

    await act(async () => result.current.beginIntent({ quantity: 5 }));
    const firstKey = result.current.getIdempotencyKey();
    await act(async () => result.current.resolveIntent());

    // A second +5 is new work. Reusing the committed key would make the server
    // replay the first receipt and silently skip this adjustment.
    await act(async () => result.current.beginIntent({ quantity: 5 }));
    expect(result.current.getIdempotencyKey()).not.toBe(firstKey);
  });

  it('lets a different request start fresh after a peer completed the stale attempt', async () => {
    const options = {
      operation: 'adjust_inventory',
      userId: 'admin-peer-resolved-new',
      surface: 'inventory-page',
    };
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'stale-tab-new');
    const staleTab = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'peer-tab-new');
    const peerTab = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));

    await act(async () => staleTab.result.current.beginIntent({ quantity: 5 }));
    const originalKey = staleTab.result.current.getIdempotencyKey();
    await act(async () => {
      await staleTab.result.current.classifyFailure({ code: 'ETIMEDOUT', message: 'socket timeout' });
    });
    await act(async () => peerTab.result.current.beginIntent({ quantity: 5 }));
    await act(async () => peerTab.result.current.resolveIntent());

    // A different payload cannot be a duplicate of the committed request.
    await act(async () => staleTab.result.current.beginIntent({ quantity: 6 }));
    expect(staleTab.result.current.getIdempotencyKey()).not.toBe(originalKey);
  });

  it.each(['storage-event', 'reload'] as const)('retains the rejected tab receipt through peer completion and %s', async (recovery) => {
    const options = {
      operation: 'record_vendor_payment',
      userId: 'admin-definitive-race',
      surface: 'vendor-bill-detail',
      scope: 'bill-definitive-race',
    };
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'reject-tab');
    const rejectTab = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'commit-tab');
    const commitTab = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));

    await act(async () => rejectTab.result.current.beginIntent({ amount: 10_000 }));
    await act(async () => commitTab.result.current.beginIntent({ amount: 10_000 }));
    const originalKey = commitTab.result.current.getIdempotencyKey();

    await act(async () => {
      expect(await rejectTab.result.current.classifyFailure({
        code: '23514',
        message: 'request rejected in this tab',
      })).toBe('definitive');
    });
    expect(rejectTab.result.current.isIntentLocked).toBe(true);
    const pending = JSON.parse(window.localStorage.getItem(
      `crx:uncertain-mutation:v4:${JSON.stringify([options.operation, options.userId])}`,
    )!);
    expect(pending.status).toBe('pending');
    expect(pending.claimTabIds).toHaveLength(1);
    expect(pending.claimTabIds[0]).toMatch(/^commit-tab:/);

    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'blocked-tab');
    const blockedTab = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    await expect(blockedTab.result.current.beginIntent({ amount: 20_000 }))
      .rejects.toThrow('DURABLE_MUTATION_INTENT_CONFLICT');

    await act(async () => commitTab.result.current.resolveIntent());
    const resolved = JSON.parse(window.localStorage.getItem(
      `crx:uncertain-mutation:v4:${JSON.stringify([options.operation, options.userId])}`,
    )!);
    expect(resolved.status).toBe('resolved');
    expect(resolved.idempotencyKey).toBe(originalKey);
    let reconcilingTab = rejectTab;
    if (recovery === 'storage-event') {
      act(() => {
        const storageKey = `crx:uncertain-mutation:v4:${JSON.stringify([options.operation, options.userId])}`;
        window.dispatchEvent(new StorageEvent('storage', {
          key: storageKey,
          newValue: window.localStorage.getItem(storageKey),
          storageArea: window.localStorage,
        }));
      });
    } else {
      rejectTab.unmount();
      window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'reject-tab');
      reconcilingTab = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    }
    expect(reconcilingTab.result.current.isIntentLocked).toBe(true);
    expect(reconcilingTab.result.current.unresolvedIntent).toEqual({ amount: 10_000 });
    await act(async () => reconcilingTab.result.current.beginIntent({ amount: 10_000 }));
    expect(reconcilingTab.result.current.getIdempotencyKey()).toBe(originalKey);
    await act(async () => reconcilingTab.result.current.resolveIntent());
    expect(reconcilingTab.result.current.isIntentLocked).toBe(false);
    await act(async () => reconcilingTab.result.current.beginIntent({ amount: 10_000 }));
    expect(reconcilingTab.result.current.getIdempotencyKey()).not.toBe(originalKey);
  });

  it('drops an unmounted claimant so a remounted definitive rejection clears the lock', async () => {
    const options = {
      operation: 'record_vendor_payment',
      userId: 'admin-remounted-rejection',
      surface: 'vendor-bill-detail',
      scope: 'bill-remounted-rejection',
    };
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'first-mount');
    const firstMount = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    await act(async () => firstMount.result.current.beginIntent({ amount: 11_000 }));
    const originalKey = firstMount.result.current.getIdempotencyKey();
    firstMount.unmount();

    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'second-mount');
    const secondMount = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    await act(async () => secondMount.result.current.beginIntent({ amount: 11_000 }));
    expect(secondMount.result.current.getIdempotencyKey()).toBe(originalKey);

    await act(async () => {
      expect(await secondMount.result.current.classifyFailure({
        code: '23514',
        message: 'request rejected after remount',
      })).toBe('definitive');
    });

    expect(secondMount.result.current.isIntentLocked).toBe(false);
    expect(window.localStorage.getItem(
      `crx:uncertain-mutation:v4:${JSON.stringify([options.operation, options.userId])}`,
    )).toBeNull();
  });

  it('cannot erase a peer completion when the definitive rejection arrives second', async () => {
    const options = {
      operation: 'record_vendor_payment',
      userId: 'admin-resolve-before-reject',
      surface: 'vendor-bill-detail',
      scope: 'bill-resolve-before-reject',
    };
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'resolve-first-tab');
    const resolveTab = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'reject-second-tab');
    const rejectTab = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));

    await act(async () => resolveTab.result.current.beginIntent({ amount: 12_500 }));
    await act(async () => rejectTab.result.current.beginIntent({ amount: 12_500 }));
    const completedKey = resolveTab.result.current.getIdempotencyKey();
    await act(async () => resolveTab.result.current.resolveIntent());
    await act(async () => {
      expect(await rejectTab.result.current.classifyFailure({
        code: '23514',
        message: 'late definitive rejection',
      })).toBe('resolved');
    });

    const resolved = JSON.parse(window.localStorage.getItem(
      `crx:uncertain-mutation:v4:${JSON.stringify([options.operation, options.userId])}`,
    )!);
    expect(resolved.status).toBe('resolved');
    expect(resolved.idempotencyKey).toBe(completedKey);
    expect(resolved.claimTabIds).toHaveLength(2);
    expect(resolved.claimTabIds.some((claim: string) => claim.startsWith('resolve-first-tab:'))).toBe(true);
    expect(resolved.claimTabIds.some((claim: string) => claim.startsWith('reject-second-tab:'))).toBe(true);

    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'after-resolve-tab');
    const afterResolve = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    await act(async () => afterResolve.result.current.beginIntent({ amount: 2_500 }));
    expect(afterResolve.result.current.getIdempotencyKey()).not.toBe(completedKey);
  });

  it('uses a fresh payload and key when IndexedDB resolved the record before a stale local mirror', async () => {
    const options = {
      operation: 'adjust_inventory',
      userId: 'admin-stale-mirror-race',
      surface: 'inventory-page',
      scope: 'manual-adjustment',
    };
    const storageKey = `crx:uncertain-mutation:v4:${JSON.stringify([
      options.operation,
      options.userId,
    ])}`;

    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'completed-tab');
    const completedTab = renderHook(() => useUncertainMutationIntent<{ inventoryId: string; delta: number }>(options));
    await act(async () => completedTab.result.current.beginIntent({ inventoryId: 'inventory-a', delta: -10 }));
    const completedKey = completedTab.result.current.getIdempotencyKey();
    const stalePendingMirror = window.localStorage.getItem(storageKey)!;

    await act(async () => completedTab.result.current.resolveIntent());
    // The coordinator is authoritative. Model the narrow window where Tab A
    // committed its resolved IndexedDB tombstone but a stale pending mirror
    // remained visible to Tab B.
    window.localStorage.setItem(storageKey, stalePendingMirror);

    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'fresh-tab');
    const freshTab = renderHook(() => useUncertainMutationIntent<{ inventoryId: string; delta: number }>(options));
    let freshRequest!: { inventoryId: string; delta: number };
    await act(async () => {
      freshRequest = await freshTab.result.current.beginIntent({ inventoryId: 'inventory-b', delta: 25 });
    });

    expect(freshRequest).toEqual({ inventoryId: 'inventory-b', delta: 25 });
    expect(freshTab.result.current.getIdempotencyKey()).not.toBe(completedKey);
  });

  it('restores the original receipt from the tab acknowledgment when both shared stores were evicted', async () => {
    const options = { operation: 'adjust_inventory', userId: 'admin-ack-only', surface: 'inventory-page', scope: '' };
    const original = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));
    await act(async () => original.result.current.beginIntent({ quantity: 5 }));
    const originalKey = original.result.current.getIdempotencyKey();
    const storageKey = `crx:uncertain-mutation:v4:${JSON.stringify([options.operation, options.userId])}`;
    const originalVersion = JSON.parse(window.localStorage.getItem(storageKey)!).requestVersion;
    original.unmount();
    window.localStorage.clear();
    globalThis.indexedDB = new IDBFactory();

    const reopened = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));
    expect(reopened.result.current.isIntentLocked).toBe(true);
    await expect(act(async () => reopened.result.current.beginIntent({ quantity: 6 })))
      .rejects.toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
    let retried!: { quantity: number };
    await act(async () => { retried = await reopened.result.current.beginIntent({ quantity: 5 }); });
    expect(retried).toEqual({ quantity: 5 });
    expect(reopened.result.current.getIdempotencyKey()).toBe(originalKey);
    expect(JSON.parse(window.localStorage.getItem(storageKey)!)).toMatchObject({
      requestVersion: originalVersion, idempotencyKey: originalKey, intent: { quantity: 5 },
    });
  });

  it('keeps a pending local mirror frozen when IndexedDB lost the record', async () => {
    // localStorage and IndexedDB are separate stores. If the coordinator row is
    // gone (evicted or cleared) while the mirror still says a request is pending,
    // that request may already have committed. A fresh key here would let an
    // edited retry run the mutation a second time, so the mirror is decided
    // exactly like an authoritative pending record.
    const options = {
      operation: 'create_inventory_hold',
      userId: 'admin-idb-evicted',
      surface: 'inventory-page',
      scope: 'hold-evicted',
    };
    const first = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));
    await act(async () => first.result.current.beginIntent({ quantity: 5 }));
    const originalKey = first.result.current.getIdempotencyKey();
    first.unmount();
    globalThis.indexedDB = new IDBFactory();

    const reopened = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));
    await expect(act(async () => reopened.result.current.beginIntent({ quantity: 6 })))
      .rejects.toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
    expect(reopened.result.current.isIntentLocked).toBe(true);
    expect(reopened.result.current.unresolvedIntent).toEqual({ quantity: 5 });

    let retried!: { quantity: number };
    await act(async () => {
      retried = await reopened.result.current.beginIntent({ quantity: 5 });
    });
    expect(retried).toEqual({ quantity: 5 });
    expect(reopened.result.current.getIdempotencyKey()).toBe(originalKey);
  });

  it('keeps the committed key when a peer resolved the attempt and IndexedDB then lost the record', async () => {
    // With no coordinator row left, the resolved local mirror is the only
    // evidence of which key committed. Dropping it would mint a fresh key, and
    // adjust_inventory replays by key alone, so the retry would apply twice.
    const options = {
      operation: 'adjust_inventory',
      userId: 'admin-peer-resolved-evicted',
      surface: 'inventory-page',
    };
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'stale-tab-evicted');
    const staleTab = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'peer-tab-evicted');
    const peerTab = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));

    await act(async () => staleTab.result.current.beginIntent({ quantity: 5 }));
    const originalKey = staleTab.result.current.getIdempotencyKey();
    await act(async () => {
      await staleTab.result.current.classifyFailure({ code: 'ETIMEDOUT', message: 'socket timeout' });
    });
    await act(async () => peerTab.result.current.beginIntent({ quantity: 5 }));
    expect(peerTab.result.current.getIdempotencyKey()).toBe(originalKey);
    await act(async () => peerTab.result.current.resolveIntent());
    globalThis.indexedDB = new IDBFactory();

    await act(async () => staleTab.result.current.beginIntent({ quantity: 5 }));
    expect(staleTab.result.current.getIdempotencyKey()).toBe(originalKey);
  });

  it('retires the local mirror when a success resolves after IndexedDB lost the record', async () => {
    // The pending-mirror fallback must not outlive a request known to have
    // committed: a success retires the mirror even with no coordinator row left.
    const options = {
      operation: 'create_inventory_hold',
      userId: 'admin-idb-evicted-resolve',
      surface: 'inventory-page',
      scope: 'hold-evicted-resolve',
    };
    const first = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));
    await act(async () => first.result.current.beginIntent({ quantity: 5 }));
    const originalKey = first.result.current.getIdempotencyKey();
    globalThis.indexedDB = new IDBFactory();
    await act(async () => first.result.current.resolveIntent());
    expect(first.result.current.isIntentLocked).toBe(false);
    first.unmount();

    const next = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));
    expect(next.result.current.isIntentLocked).toBe(false);
    let fresh!: { quantity: number };
    await act(async () => {
      fresh = await next.result.current.beginIntent({ quantity: 6 });
    });
    expect(fresh).toEqual({ quantity: 6 });
    expect(next.result.current.getIdempotencyKey()).not.toBe(originalKey);
  });

  it.each(['unreadable', 'malformed'] as const)('rejects cleanup for an %s acknowledgment and preserves the exact confirmed retry', async (fault) => {
    const options = { operation: 'record_vendor_payment', userId: `ack-cleanup-${fault}`,
      surface: 'vendor-bill-detail', scope: 'bill-cleanup' };
    const { result } = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    await act(async () => result.current.beginIntent({ amount: 10000 }));
    const originalKey = result.current.getIdempotencyKey();
    const acknowledgmentKey = Array.from({ length: window.sessionStorage.length }, (_, index) => window.sessionStorage.key(index))
      .find((key) => key?.startsWith('crx:uncertain-mutation-ack:v1:'))!;
    const saved = window.sessionStorage.getItem(acknowledgmentKey)!;
    const originalGetItem = Storage.prototype.getItem;
    const readSpy = fault === 'unreadable'
      ? vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
        if (this === window.sessionStorage && key === acknowledgmentKey) throw new Error('acknowledgment read failed');
        return originalGetItem.call(this, key);
      }) : null;
    if (fault === 'malformed') window.sessionStorage.setItem(acknowledgmentKey, '{not-json');
    try {
      await expect(act(async () => result.current.resolveIntent()))
        .rejects.toThrow('DURABLE_MUTATION_INTENT_STORAGE_UNAVAILABLE');
      expect(result.current.isIntentLocked).toBe(true);
      expect(result.current.unresolvedIntent).toEqual({ amount: 10000 });
    } finally {
      readSpy?.mockRestore();
      window.sessionStorage.setItem(acknowledgmentKey, saved);
    }
    // The coordinator is already resolved; preparation must reconcile that
    // receipt before the key can be read again, without minting fresh work.
    expect(() => result.current.getIdempotencyKey()).toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
    await act(async () => {
      expect(await result.current.beginIntent({ amount: 10000 })).toEqual({ amount: 10000 });
    });
    expect(result.current.getIdempotencyKey()).toBe(originalKey);
    await act(async () => result.current.resolveIntent());
    expect(result.current.isIntentLocked).toBe(false);
    expect(window.sessionStorage.getItem(acknowledgmentKey)).toBeNull();
  });

  it('leaves a valid acknowledgment for a genuinely different request version untouched', async () => {
    const options = { operation: 'record_vendor_payment', userId: 'ack-newer-valid',
      surface: 'vendor-bill-detail', scope: 'bill-cleanup' };
    const { result } = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    await act(async () => result.current.beginIntent({ amount: 10000 }));
    const acknowledgmentKey = Array.from({ length: window.sessionStorage.length }, (_, index) => window.sessionStorage.key(index))
      .find((key) => key?.startsWith('crx:uncertain-mutation-ack:v1:'))!;
    const newer = { ...JSON.parse(window.sessionStorage.getItem(acknowledgmentKey)!), requestVersion: 'valid-newer-request',
      idempotencyKey: `${options.operation}:${options.userId}:valid-newer`, intent: { amount: 20000 },
      intentIdentity: JSON.stringify({ amount: 20000 }) };
    window.sessionStorage.setItem(acknowledgmentKey, JSON.stringify(newer));
    await act(async () => result.current.resolveIntent());
    expect(JSON.parse(window.sessionStorage.getItem(acknowledgmentKey)!)).toEqual(newer);
    expect(result.current.isIntentLocked).toBe(false);
  });

  it('clears only the completed acknowledgement when a newer mirror survives coordinator eviction', async () => {
    const options = { operation: 'create_inventory_hold', userId: 'admin-newer-mirror-resolve', surface: 'inventory-page' };
    const original = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));
    await act(async () => original.result.current.beginIntent({ quantity: 5 }));
    const key = `crx:uncertain-mutation:v4:${JSON.stringify([options.operation, options.userId])}`;
    const newer = { ...JSON.parse(window.localStorage.getItem(key)!), requestVersion: 'newer-request', idempotencyKey: `${options.operation}:${options.userId}:newer-receipt`, intent: { quantity: 6 }, intentIdentity: JSON.stringify({ quantity: 6 }), claimTabIds: ['newer-tab:claim'] };
    window.localStorage.setItem(key, JSON.stringify(newer));
    globalThis.indexedDB = new IDBFactory();
    await act(async () => original.result.current.resolveIntent());
    expect(JSON.parse(window.localStorage.getItem(key)!)).toEqual(newer);
    original.unmount();
    const acknowledgementKeys = Array.from({ length: window.sessionStorage.length }, (_, index) => window.sessionStorage.key(index))
      .filter((entry) => entry?.startsWith('crx:uncertain-mutation-ack:') && entry.includes(options.userId));
    expect(acknowledgementKeys).toEqual([]);
    const reloaded = renderHook(() => useUncertainMutationIntent<{ quantity: number }>(options));
    expect(reloaded.result.current.unresolvedIntent).toEqual({ quantity: 6 });
    expect(reloaded.result.current.getIdempotencyKey()).toBe(newer.idempotencyKey);
    expect(reloaded.result.current.isForeignIntentLocked).toBe(false);
    expect(reloaded.result.current.isIntentLocked).toBe(true);
  });

  it('keeps duplicated tabs distinct and never erases a peer resolved tombstone', async () => {
    const options = {
      operation: 'record_vendor_payment',
      userId: 'admin-cloned-tab-race',
      surface: 'vendor-bill-detail',
      scope: 'bill-cloned-tab-race',
    };
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'copied-tab-id');
    const resolveTab = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'copied-tab-id');
    const rejectTab = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));

    await act(async () => resolveTab.result.current.beginIntent({ amount: 15_000 }));
    await act(async () => rejectTab.result.current.beginIntent({ amount: 15_000 }));
    const pending = JSON.parse(window.localStorage.getItem(
      `crx:uncertain-mutation:v4:${JSON.stringify([options.operation, options.userId])}`,
    )!);
    expect(pending.claimTabIds).toHaveLength(2);
    expect(new Set(pending.claimTabIds).size).toBe(2);
    expect(pending.claimTabIds.every((claim: string) => claim.startsWith('copied-tab-id:'))).toBe(true);

    const completedKey = resolveTab.result.current.getIdempotencyKey();
    await act(async () => resolveTab.result.current.resolveIntent());
    await act(async () => {
      expect(await rejectTab.result.current.classifyFailure({
        code: '23514',
        message: 'late rejection from duplicated tab',
      })).toBe('resolved');
    });

    const resolved = JSON.parse(window.localStorage.getItem(
      `crx:uncertain-mutation:v4:${JSON.stringify([options.operation, options.userId])}`,
    )!);
    expect(resolved.status).toBe('resolved');
    expect(resolved.idempotencyKey).toBe(completedKey);
    expect(resolved.claimTabIds).toHaveLength(2);
  });

  it('distinguishes a peer-tab completion from a stale failure after a newer request starts', async () => {
    const options = {
      operation: 'record_vendor_payment',
      userId: 'admin-success-race',
      surface: 'vendor-bill-detail',
      scope: 'bill-race',
    };
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'success-tab');
    const successTab = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'lost-tab');
    const lostTab = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'stale-tab');
    const staleTab = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));

    await act(async () => successTab.result.current.beginIntent({ amount: 10_000 }));
    await act(async () => lostTab.result.current.beginIntent({ amount: 10_000 }));
    await act(async () => staleTab.result.current.beginIntent({ amount: 10_000 }));
    const completedKey = successTab.result.current.getIdempotencyKey();
    await act(async () => successTab.result.current.resolveIntent());

    let completedDisposition!: string;
    await act(async () => {
      completedDisposition = await lostTab.result.current.classifyFailure({
        code: 'ETIMEDOUT',
        message: 'response lost after peer commit',
      });
    });
    expect(completedDisposition).toBe('resolved');
    expect(lostTab.result.current.isIntentLocked).toBe(false);

    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'new-tab');
    const newTab = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    await act(async () => newTab.result.current.beginIntent({ amount: 2_500 }));
    const newerKey = newTab.result.current.getIdempotencyKey();
    expect(newerKey).not.toBe(completedKey);

    let disposition!: string;
    await act(async () => {
      disposition = await staleTab.result.current.classifyFailure({
        code: 'ETIMEDOUT',
        message: 'response lost after commit',
      });
    });
    expect(disposition).toBe('uncertain');
    expect(staleTab.result.current.isIntentLocked).toBe(true);
    expect(staleTab.result.current.unresolvedIntent).toEqual({ amount: 10_000 });
    expect(() => staleTab.result.current.getIdempotencyKey())
      .toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
    expect(newTab.result.current.getIdempotencyKey()).toBe(newerKey);
  });

  it('coordinates the same receiving payload across surfaces under the original key', async () => {
    type ReceivingIntent = {
      items: Array<{ po_item_id: string; quantity: number }>;
      performedBy: string;
      display: string;
    };
    const getIntentIdentity = (intent: ReceivingIntent) => ({
      p_items: intent.items,
      p_performed_by: intent.performedBy,
      p_allow_over_receive: false,
    });
    const inventory = renderHook(() => useUncertainMutationIntent<ReceivingIntent>({
      operation: 'receive_po_items',
      userId: 'admin-receiving',
      surface: 'inventory-page',
      getIntentIdentity,
    }));
    await act(async () => inventory.result.current.beginIntent({
      items: [{ po_item_id: 'poi-1', quantity: 12 }],
      performedBy: 'admin-receiving',
      display: 'Inventory context',
    }));
    const originalKey = inventory.result.current.getIdempotencyKey();

    const hub = renderHook(() => useUncertainMutationIntent<ReceivingIntent>({
      operation: 'receive_po_items',
      userId: 'admin-receiving',
      surface: 'receiving-hub',
      getIntentIdentity,
    }));
    expect(hub.result.current.isForeignIntentLocked).toBe(true);
    expect(hub.result.current.unresolvedIntent).toBeNull();

    await act(async () => hub.result.current.beginIntent({
      items: [{ po_item_id: 'poi-1', quantity: 12 }],
      performedBy: 'admin-receiving',
      display: 'Hub context',
    }));
    expect(hub.result.current.isForeignIntentLocked).toBe(false);
    expect(hub.result.current.getIdempotencyKey()).toBe(originalKey);
    expect(hub.result.current.unresolvedIntent?.display).toBe('Hub context');
  });

  it('blocks a different receiving payload from another surface before any RPC key exists', async () => {
    type ReceivingIntent = { items: Array<{ po_item_id: string; quantity: number }>; performedBy: string };
    const getIntentIdentity = (intent: ReceivingIntent) => ({
      p_items: intent.items,
      p_performed_by: intent.performedBy,
      p_allow_over_receive: false,
    });
    const first = renderHook(() => useUncertainMutationIntent<ReceivingIntent>({
      operation: 'receive_po_items',
      userId: 'admin-conflict',
      surface: 'quick-receive',
      getIntentIdentity,
    }));
    await act(async () => first.result.current.beginIntent({
      items: [{ po_item_id: 'poi-1', quantity: 12 }],
      performedBy: 'admin-conflict',
    }));

    const second = renderHook(() => useUncertainMutationIntent<ReceivingIntent>({
      operation: 'receive_po_items',
      userId: 'admin-conflict',
      surface: 'receiving-hub',
      getIntentIdentity,
    }));
    await expect(act(async () => second.result.current.beginIntent({
        items: [{ po_item_id: 'poi-1', quantity: 13 }],
        performedBy: 'admin-conflict',
      }))).rejects.toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
    expect(second.result.current.isForeignIntentLocked).toBe(true);
    expect(() => second.result.current.getIdempotencyKey())
      .toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
  });

  it('keeps malformed durable state locked for manual reconciliation', async () => {
    const options = {
      operation: 'record_vendor_payment',
      userId: 'admin-corrupt',
      surface: 'vendor-bill-detail',
      scope: 'bill-corrupt',
    };
    const storageKey = `crx:uncertain-mutation:v4:${JSON.stringify([
      options.operation,
      options.userId,
    ])}`;
    window.localStorage.setItem(storageKey, '{not-valid-json');

    const { result } = renderHook(() => useUncertainMutationIntent(options));
    expect(result.current.isIntentLocked).toBe(true);
    expect(result.current.isForeignIntentLocked).toBe(true);
    expect(result.current.isRetryExpired).toBe(true);
    await expect(act(async () => result.current.beginIntent({ amount: 1 })))
      .rejects.toThrow('DURABLE_MUTATION_INTENT_CONFLICT');
    expect(window.localStorage.getItem(storageKey)).toContain('admin-corrupt:blocked');
  });

  // A live claim is a renewable lease, not a permanent marker. Release only runs
  // from `pagehide` and effect cleanup, and neither survives a crash or a force
  // kill. These three cases pin the whole contract: an abandoned lease must age
  // out, a mounted one must not, and an unreadable one must fail closed.
  const LIVE_CLAIM_PREFIX = 'crx:durable-mutation:live-claim:';

  it('expires an abandoned live claim so a crashed tab cannot lock the operation forever', async () => {
    const options = {
      operation: 'record_vendor_payment',
      userId: 'admin-abandoned-claim',
      surface: 'vendor-bill-detail',
      scope: 'bill-abandoned-claim',
    };
    const storageKey = `crx:uncertain-mutation:v4:${JSON.stringify([
      options.operation,
      options.userId,
    ])}`;
    const realNow = Date.now.bind(Date);
    let offsetMs = 0;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offsetMs);
    try {
      window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'crashed-tab');
      const crashedTab = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
      window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'surviving-tab');
      const survivingTab = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));

      await act(async () => crashedTab.result.current.beginIntent({ amount: 42_000 }));
      await act(async () => survivingTab.result.current.beginIntent({ amount: 42_000 }));
      const pending = JSON.parse(window.localStorage.getItem(storageKey)!);
      expect(pending.claimTabIds).toHaveLength(2);
      expect(pending.claimTabIds.some((claim: string) => claim.startsWith('crashed-tab:'))).toBe(true);

      // The crashed tab is deliberately never unmounted and never fires
      // `pagehide`, so its lease is left behind exactly as a force kill leaves
      // it. Only the TTL can retire it. 16 minutes is past the 15-minute lease
      // TTL and far inside the 23-hour safe-retry window, so nothing else in the
      // record has expired.
      offsetMs = 16 * 60 * 1000;

      await act(async () => {
        expect(await survivingTab.result.current.classifyFailure({
          code: '23514',
          message: 'server rejected the payment',
        })).toBe('definitive');
      });

      expect(survivingTab.result.current.isIntentLocked).toBe(false);
      expect(window.localStorage.getItem(storageKey)).toBeNull();
    } finally {
      now.mockRestore();
    }
  });

  it('keeps a mounted claimant live past the lease TTL because its heartbeat renews it', async () => {
    const options = {
      operation: 'record_vendor_payment',
      userId: 'admin-renewed-claim',
      surface: 'vendor-bill-detail',
      scope: 'bill-renewed-claim',
    };
    const storageKey = `crx:uncertain-mutation:v4:${JSON.stringify([
      options.operation,
      options.userId,
    ])}`;
    const realNow = Date.now.bind(Date);
    let offsetMs = 0;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offsetMs);
    // Only the interval is faked. React's scheduler and fake-indexeddb both rely
    // on setTimeout/microtasks and must keep running for real.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'live-peer-tab');
      const livePeerTab = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
      window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'rejecting-tab');
      const rejectingTab = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));

      await act(async () => livePeerTab.result.current.beginIntent({ amount: 51_000 }));
      await act(async () => rejectingTab.result.current.beginIntent({ amount: 51_000 }));
      const lockedKey = rejectingTab.result.current.getIdempotencyKey();

      offsetMs = 16 * 60 * 1000;
      // The peer is still mounted, so its heartbeat re-stamps the lease at the
      // advanced clock. Without that renewal the lease would already be stale.
      act(() => { vi.advanceTimersByTime(60 * 1000); });

      await act(async () => {
        expect(await rejectingTab.result.current.classifyFailure({
          code: '23514',
          message: 'server rejected this tab',
        })).toBe('definitive');
      });

      // A live peer means the record survives the definitive rejection.
      expect(window.localStorage.getItem(storageKey)).not.toBeNull();
      const stillPending = JSON.parse(window.localStorage.getItem(storageKey)!);
      expect(stillPending.status).toBe('pending');
      expect(stillPending.idempotencyKey).toBe(lockedKey);
      expect(stillPending.claimTabIds).toHaveLength(1);
      expect(stillPending.claimTabIds[0]).toMatch(/^live-peer-tab:/);
      expect(rejectingTab.result.current.isIntentLocked).toBe(true);
    } finally {
      vi.useRealTimers();
      now.mockRestore();
    }
  });

  it('treats an unreadable live-claim lease as live so a storage fault cannot free a locked key', async () => {
    const options = {
      operation: 'record_vendor_payment',
      userId: 'admin-unreadable-claim',
      surface: 'vendor-bill-detail',
      scope: 'bill-unreadable-claim',
    };
    const storageKey = `crx:uncertain-mutation:v4:${JSON.stringify([
      options.operation,
      options.userId,
    ])}`;
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'peer-tab');
    const peerTab = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));
    window.sessionStorage.setItem('crx:durable-mutation:tab-id', 'faulting-tab');
    const faultingTab = renderHook(() => useUncertainMutationIntent<{ amount: number }>(options));

    await act(async () => peerTab.result.current.beginIntent({ amount: 33_000 }));
    await act(async () => faultingTab.result.current.beginIntent({ amount: 33_000 }));
    const lockedKey = faultingTab.result.current.getIdempotencyKey();

    // Delete every lease first, so a lease that could be READ would report the
    // peer as gone. Then make lease reads throw. Only a fail-closed read keeps
    // the peer's claim, and with it the frozen idempotency key.
    for (let index = window.localStorage.length - 1; index >= 0; index -= 1) {
      const key = window.localStorage.key(index);
      if (key?.startsWith(LIVE_CLAIM_PREFIX)) window.localStorage.removeItem(key);
    }
    const realGetItem = Storage.prototype.getItem;
    const getItem = vi.spyOn(Storage.prototype, 'getItem')
      .mockImplementation(function mockGetItem(this: Storage, key: string) {
        if (key.startsWith(LIVE_CLAIM_PREFIX)) {
          throw new DOMException('storage read blocked', 'SecurityError');
        }
        return realGetItem.call(this, key);
      });
    try {
      await act(async () => {
        expect(await faultingTab.result.current.classifyFailure({
          code: '23514',
          message: 'server rejected this tab',
        })).toBe('definitive');
      });
    } finally {
      getItem.mockRestore();
    }

    // An unreadable lease must not be read as "the peer is gone".
    expect(window.localStorage.getItem(storageKey)).not.toBeNull();
    const stillPending = JSON.parse(window.localStorage.getItem(storageKey)!);
    expect(stillPending.status).toBe('pending');
    expect(stillPending.idempotencyKey).toBe(lockedKey);
    expect(stillPending.claimTabIds).toHaveLength(1);
    expect(stillPending.claimTabIds[0]).toMatch(/^peer-tab:/);
    expect(faultingTab.result.current.isIntentLocked).toBe(true);
  });
});
