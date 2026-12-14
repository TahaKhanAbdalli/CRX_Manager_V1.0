import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { buildDeliveryReceiptHtml, type DeliveryReceiptInput } from './deliveryReceiptEmail';

const base: DeliveryReceiptInput = {
  variant: 'completed',
  deliveryNumber: 'DEL-1001',
  contactName: 'Pat',
  dateText: '10/23/2026',
  lines: [{ name: '2,4-D Amine', qty: 5 }],
  signedBy: 'Pat Smith',
  isPartial: false,
};

describe('buildDeliveryReceiptHtml', () => {
  it.each([
    [false, false, '47b98d0c818c98c00de96e20a3a548b5a4dce469716f0f751708fbc8bf765378'],
    [false, true, '7ff4d372935f5b0a9ae3f89b6ef1ed376674afba441aee49232dacf89ecb64d6'],
    [true, false, 'd8acd3b0ed4f6949471e50ea90ddb93806a753f50cf544a1936b7402dc0cf4dd'],
    [true, true, '787c698406de6a9504f6f597c9eafd0a3261fc7a9e1689154c61035a1352349c'],
  ])('keeps staging automatic receipt bytes for partial=%s branded=%s', (isPartial, branded, expected) => {
    // Baseline hashes were captured from origin/staging before the manual-only wording change.
    const line = { name: 'Example', qty: 2, ...(branded ? { brands: [{ name: 'Brand', epa_registration: '123-4', quantity: 2 }] } : {}) };
    const html = buildDeliveryReceiptHtml({ variant: 'completed', deliveryNumber: 'SYN-1', contactName: 'Example', dateText: '2026-12-09', lines: [line], signedBy: 'Example', isPartial });
    expect(createHash('sha256').update(html).digest('hex')).toBe(expected);
  });
  it('escapes typed product, contact and signer names', () => {
    const html = buildDeliveryReceiptHtml({
      ...base,
      contactName: 'Tom & <b>Jerry</b>',
      lines: [{ name: 'Weed <script>x</script> "Killer"', qty: 2 }],
      signedBy: '<img src=x onerror=alert(1)>',
    });
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<b>Jerry</b>');
    expect(html).toContain('Weed &lt;script&gt;x&lt;/script&gt; &quot;Killer&quot;');
    expect(html).toContain('Signed by: <strong>&lt;img src=x onerror=alert(1)&gt;</strong>');
    expect(html).toContain('Hi Tom &amp; &lt;b&gt;Jerry&lt;/b&gt;,');
  });

  it('completion receipt carries its heading, date label and partial note', () => {
    const html = buildDeliveryReceiptHtml({ ...base, isPartial: true });
    expect(html).toContain('Delivery Completed');
    expect(html).toContain('Your delivery <strong>DEL-1001</strong> has been completed.');
    expect(html).toContain('>Date</td>');
    expect(html).toContain('This was a partial delivery.');
    expect(html).toContain('2,4-D Amine');
  });

  it('resend confirmation carries its own heading and omits a missing signer', () => {
    const html = buildDeliveryReceiptHtml({ ...base, variant: 'confirmation', signedBy: null });
    expect(html).toContain('Delivery Confirmation');
    expect(html).toContain('Here is your delivery confirmation for <strong>DEL-1001</strong>.');
    expect(html).toContain('>Completed</td>');
    expect(html).not.toContain('Signed by');
    expect(html).not.toContain('partial delivery');
  });
});
