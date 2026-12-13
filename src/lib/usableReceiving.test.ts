import { beforeEach, describe, expect, it, vi } from 'vitest';
import { receiptUnitWarning, receivingUnit, blockedRetryMessage, checkShortBalances, isUsableReceivingCondition, sumReceiptQuantities } from './usableReceiving';

const { read, capture } = vi.hoisted(() => ({ read: vi.fn(), capture: vi.fn() }));
vi.mock('./db', () => ({ supabase: { from: () => ({ select: () => ({ in: read }) }) } }));
vi.mock('./sentry', () => ({ Sentry: { captureException: capture } }));

const short = { po_item_id: 'line', condition: 'short', quantity: 0.2 };

describe('usable receipts', () => {
  beforeEach(() => vi.resetAllMocks());

  it('preserves the PO unit, explains a mismatch and ignores case and whitespace', () => {
    const product = { inventory_unit: 'Gal', unit_size: '4 x 1' };
    expect(receivingUnit(product, ' case ')).toBe('case');
    expect(receivingUnit(product, '')).toBe('Gal');
    expect(receiptUnitWarning('case', 'Gal')).toMatch(/case.*Gal.*without conversion/);
    expect(receiptUnitWarning(' gal ', 'Gal')).toBeNull();
    expect(receiptUnitWarning(null, 'Gal')).toBeNull();
    expect(receiptUnitWarning('Unit', 'Ea')).toMatch(/Unit.*Ea.*validates the labels without conversion/);
  });

  it('only checks Short lines and requires a positive remainder', async () => {
    expect(await checkShortBalances([{ ...short, condition: 'good' }])).toBeNull();
    expect(read).not.toHaveBeenCalled();
    for (const received of [0, 0.1, 0.2]) {
      read.mockResolvedValue({ data: [{ id: 'line', quantity_ordered: 0.3, quantity_received: received }] });
      const message = await checkShortBalances([short]);
      if (received === 0) expect(message).toBeNull();
      else expect(message).toMatch(/balance changed/i);
    }
    expect(sumReceiptQuantities([0.1, 0.2])).toBe(0.3);
  });

  it('refuses missing lines and reports both returned and thrown read failures', async () => {
    read.mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ error: { message: 'read failed' } })
      .mockRejectedValueOnce(new Error('offline'));
    for (let i = 0; i < 3; i++) expect(await checkShortBalances([short])).toMatch(/could not verify/i);
    expect(capture).toHaveBeenCalledTimes(2);
    expect(capture).toHaveBeenCalledWith(expect.any(Error), expect.anything());
  });

  it('names retired conditions and blocks ambiguous repeated products on saved requests', () => {
    expect(blockedRetryMessage([short, { condition: 'good' }])).toBeNull();
    for (const condition of ['wrong_product', 'mixed', 'damaged']) {
      expect(isUsableReceivingCondition(condition)).toBe(false);
      expect(blockedRetryMessage([{ condition }])).toContain(condition.replace('_', ' '));
    }
    expect(blockedRetryMessage([short], [{ product_id: 'a' }, { product_id: 'a' }])).toMatch(/repeated products/i);
  });
});
