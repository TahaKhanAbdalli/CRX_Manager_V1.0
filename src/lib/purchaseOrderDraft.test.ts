import { describe, expect, it } from 'vitest';
import { purchaseOrderDraftIdentity, reviewPurchaseOrderCosts, validatePurchaseOrderItems } from './purchaseOrderDraft';

const blank = { key: '1', product_id: '', quantity_ordered: '', unit_cost: '', unit_size: '' };
const line = { ...blank, key: '2', product_id: 'p', quantity_ordered: '2', unit_cost: '1.23', costFromAdmin: true };

describe('purchase order drafts', () => {
  it('keeps a retry for the same draft and distinguishes real line and header changes', () => {
    const key = purchaseOrderDraftIdentity('Supplier', '', '', null, [line]);
    expect(purchaseOrderDraftIdentity('Supplier', '', '', null, [blank, { ...line, quantity_ordered: '2.0' }])).toBe(key);
    expect(purchaseOrderDraftIdentity('Supplier', '', '', null, [{ ...line, unit_cost: '1.24' }])).not.toBe(key);
    expect(purchaseOrderDraftIdentity('Supplier', '', 'New', null, [line])).not.toBe(key);
    expect(purchaseOrderDraftIdentity('Supplier', '', '', 'existing', [line])).not.toBe(key);
  });

  it('skips untouched rows only and reports the original line number', () => {
    expect(validatePurchaseOrderItems([blank, line], [], undefined)).toEqual({ validItems: [line] });
    for (const details of [{ quantity_ordered: '1' }, { unit_cost: '0' }, { unit_size: 'Gal' }]) {
      expect(validatePurchaseOrderItems([line, { ...blank, ...details }], [], undefined))
        .toEqual({ error: 'Choose a product for line 2.' });
    }
    expect(validatePurchaseOrderItems([blank, { ...line, quantity_ordered: '0' }], [], undefined))
      .toEqual({ error: expect.stringMatching(/greater than zero for line 2/) });
  });

  it('distinguishes pending costs, invalid precision, missing costs and explicit zero', () => {
    const check = (unit_cost: string, costFromAdmin = true) => {
      const item = { ...line, unit_cost, costFromAdmin };
      return reviewPurchaseOrderCosts([item], [blank, item], []);
    };
    expect(check('0', false).error).toMatch(/loading/i);
    expect(check('1.234').error).toMatch(/check the unit cost for line 2/i);
    expect(check('').error).toMatch(/enter a unit cost for line 2/i);
    expect(check('0').warning).toMatch(/intentional/i);
    expect(check('1.23')).toEqual({});
  });
});
