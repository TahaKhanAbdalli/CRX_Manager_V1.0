import { beforeEach, describe, expect, it, vi } from 'vitest';

const query = vi.hoisted(() => ({ result: {} as { data: unknown; error: unknown; count: number | null } }));
vi.mock('./db', () => ({ supabase: { from: () => ({ select: () => ({ eq: () => Promise.resolve(query.result) }) }) } }));
import { assertManualTripCurrent, readManualConfirmation } from './manualDeliveryConfirmation';

const trip = { id: 'd1', status: 'completed', completed_at: '2026-12-09T10:00:00Z', updated_at: '2026-12-09T10:00:00Z', customer_id: 'c1', delivery_number: 'D1', signed_by: null, completion_evidence: 'signature' };
const line = { id: 'l1', quantity: 4, quantity_delivered: 2, product: { product_name: 'Example' }, delivery: trip };

describe('readManualConfirmation', () => {
  beforeEach(() => { query.result = { data: [{ ...line }], error: null, count: 1 }; });
  it('reads a partial trip', async () => { expect((await readManualConfirmation('d1', 'c1')).isPartial).toBe(true); });
  it('warns that an earlier held receipt may still need office attention', async () => {
    query.result = { data: null, error: new Error('failed'), count: null };
    await expect(readManualConfirmation('d1', 'c1')).rejects.toThrow(/receipt was held earlier.*server may not send it/);
  });
  it.each([
    ['database error', { data: null, error: new Error('failed'), count: null }],
    ['missing quantity', { data: [{ ...line, quantity_delivered: null }], error: null, count: 1 }],
    ['over-planned quantity', { data: [{ ...line, quantity_delivered: 5 }], error: null, count: 1 }],
    ['different customer', { data: [{ ...line, delivery: { ...trip, customer_id: 'other' } }], error: null, count: 1 }],
    ['different delivery', { data: [{ ...line, delivery: { ...trip, id: 'other' } }], error: null, count: 1 }],
    ['not completed', { data: [{ ...line, delivery: { ...trip, status: 'cancelled' } }], error: null, count: 1 }],
  ])('stops for %s', async (_case, result) => {
    query.result = result;
    await expect(readManualConfirmation('d1', 'c1')).rejects.toThrow(/history could not be established/);
  });
});

describe('assertManualTripCurrent', () => {
  beforeEach(() => { query.result = { data: [{ ...line }], error: null, count: 1 }; });
  it('passes when the trip and its lines are unchanged', async () => {
    await expect(assertManualTripCurrent(await readManualConfirmation('d1', 'c1'), 'c1')).resolves.toBeUndefined();
  });
  // deliveries.updated_at is not maintained by a trigger, so a line edit alone must be caught.
  it.each([
    ['a line quantity changed', { data: [{ ...line, quantity_delivered: 3 }], error: null, count: 1 }],
    ['a line was added', { data: [{ ...line }, { ...line, id: 'l2' }], error: null, count: 2 }],
    ['the re-read failed', { data: null, error: new Error('failed'), count: null }],
  ])('stops when %s', async (_case, result) => {
    const prepared = await readManualConfirmation('d1', 'c1');
    query.result = result;
    await expect(assertManualTripCurrent(prepared, 'c1')).rejects.toThrow(/Delivery changed/);
  });
});
