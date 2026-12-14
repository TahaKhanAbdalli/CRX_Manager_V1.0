import { describe, expect, it } from 'vitest';
import { recognizePurchaseOrderLine as line } from './purchaseOrderRecognition';

describe('supplier order product columns', () => {
  it('keeps the pack in the description and reads the quantity before the price', () => {
    expect(line('Sample Pack 4 EA  12 CASE  $10.00  $120.00  Ship here')).toMatchObject({
      product_name: 'Sample Pack 4 EA', quantity: 12, unit_size: 'CASE',
      unit_cost_text: '10.00', hasTotal: true,
    });
    expect(line('Zinc - 2.5 GAL  90 Gal  $508.56  $45,770.40  12037 E 1700th Ave')).toMatchObject({
      product_name: 'Zinc - 2.5 GAL', quantity: 90, unit_size: 'Gal',
    });
  });

  it('rejects a possible pack and numeric quantity even when they multiply to the amount', () => {
    expect(line('Sample 2 GAL 18.00 $36.00')).toBeNull();
    expect(line('Sample 2 GAL 18.00 36.00')).toBeNull();
  });

  it('preserves dated grades and distinguishes street numbers from line totals', () => {
    expect(line('01/04/2026 Blend 10-34 2 GL $4.00 GL $8.00')?.product_name).toBe('Blend 10-34');
    expect(line('01/04/2026 Blend 10-34-0 2 GL $4.00 GL $8.00')?.product_name).toBe('Blend 10-34-0');
    for (const address of ['123 Box Rd', '12037 E 1700th Ave']) {
      expect(line('Zinc 2 EA $10.00 ' + address)).toMatchObject({ quantity: 2, hasTotal: false });
    }
    expect(line('Zinc 2 PKG $10 123 Oak Road, Anytown IA 50000')).toMatchObject({ quantity: 2, hasTotal: false });
    expect(line('01/04/2026 Copper 2 GL 10.123 GL 20.25')).toMatchObject({ unit_cost_text: '10.123' });
    expect(line('Zinc Package of 4 EA 12 CASE $10.00 $120.00')).toMatchObject({ quantity: 12 });
  });

  it('preserves whole supplier tokens and exact zero', () => {
    expect(line('Example Bulk 12 CASE $10.1234 Ship here')).toMatchObject({
      quantity: 12, unit_cost_text: '10.1234', hasTotal: false,
    });
    expect(line('Zinc 1,200 LB $0.00 $0.00')).toMatchObject({ quantity: 1200, unit_cost_text: '0.00' });
    expect(line('Zinc  2 BX  $1,000.50  $2,001.00')).toMatchObject({ quantity: 2, unit_cost_text: '1000.50' });
    expect(line('01/01/2026 Zinc 123-45 2 GL $10.00 GL $20.00')).toMatchObject({
      product_name: 'Zinc 123-45', quantity: 2, unit_size: 'GL',
    });
  });

  it('carries the supplier total to review when the unit price needs correction', () => {
    expect(line('Zinc 2 EA $10.123 $20.25')).toMatchObject({ extended_total_text: '20.25', unit_cost_text: '10.123' });
    expect(line('01/01/2026 Zinc 2 gl 1.00 gl 2.00')).toMatchObject({ quantity: 2 });
  });

  it('preserves whole counts with leading zeros and a decimal suffix', () => {
    expect(line('Zinc 2 EA $10 $20 Ship to: 123 Main St')).toMatchObject({ quantity: 2 });
    expect(line('Zinc 007 EA $10 $70')).toMatchObject({ quantity: 7 });
    expect(line('Zinc 2.0 EA $10 $20')).toMatchObject({ quantity: 2 });
    expect(line('Zinc 12 CASE $120.00')).toMatchObject({ quantity: 12, hasTotal: false });
  });

  it.each([
    'Zinc 1, 200 EA $10 $2000', 'Zinc 1 200 EA $10 $2000', 'Zinc − 2 EA $10 $20',
    'Zinc – 2 EA $10 $20', 'Zinc 20 EA $1 20.00', 'Copper 2 0.50 1.00 Zinc 2 EA $10.00 $20.00',
    'Total: 2 EA $10 $20', 'Zinc 2 GAL 18.00', 'Zinc 2 LB 18.00', 'Freight Charge 1 EA $10.00', 'Fuel Surcharge 1 EA $5 $5',
    'Delivery Fee 1 EA $4 $4', 'Handling 1 EA $10 $10', 'Environmental Fee 1 EA $5 $5',
    '01/04/2026 Zinc 2GL 4 GL 8.00', 'Copper 250 EA $2 500.0', 'Zinc 2 EA $10 19 123 Main St',
    'Copper 2 EA $10 $20 123 Main St Zinc 2 PKG 5 456 Box Rd', 'Discount 2 EA $10 $20',
    'Shipping Charges 2 EA $10 $20', 'Copper 2,5 GAL 12 CASE $10 $120', 'Copper 2.5GAL 12 CASE $10 $120',
    'Zinc Package of 4 EA $10.00', 'Copper 250 EA $2 500.00', 'Copper 250 EA $ 2 500.00',
    '01/04/2026 Copper 123-45 2 GL $4.00 GL', '01/04/2026 Copper 01/04/2026 Zinc 2 GL $10 GL $20',
    'Zinc 2 GL --- PAGE BREAK --- 2 GL $10', 'Sales Tax 1 EA $1.00 $1.00', 'Total Due 1 EA $5 $5',
    'Zinc 2 EA $10.00 $20.00 123 Box Rd Copper 2 EA 5', 'Zinc 2 EA $10.00 Ship here Copper 3 GL 5',
    'Zinc 2 EA $10.123 $500.00', 'Copper 2 GAL 5 $10.00', 'Total 12 GAL $10.00', 'Zinc 0,500 GAL $10.00', 'Zinc 5 LB $0,100.00',
    'Roundup PowerMax 2.5 GAL 40', 'Roundup PowerMax 2.5 GAL $40.00', 'Zinc 2 EA 10',
    'Zinc  5 2 $10.00', 'Zinc 2 EA $2.00 $4.00 4 Copper', 'Zinc 2.5 GAL 40 GAL $45.00 $1,800.00',
    'Zinc 12 CASE 4 EA $10.00', 'Zinc Pack 4 EA $10.00', 'Zinc Pack 4 EA 12 CASE',
    'Zinc -2 EA $1.00', 'Zinc 1,2,0 EA $1.00', 'Zinc 12 EA $1,23.45',
    'Zinc 2 EA $10.00 $19.00', 'Zinc 2 EA $10.00 Copper 5 EA $20.00',
    'Zinc 2 EA $10.00abc', 'Zinc 2 EA $10.00 4 EA $20.00',
  ])('does not guess on %s', (row) => {
    expect(line(row)).toBeNull();
  });
});
