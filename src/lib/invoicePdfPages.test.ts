/**
 * The invoice PDF with the real jsPDF and jspdf-autotable (no mocks): where things land when a table runs over a page.
 */
import { describe, expect, it } from 'vitest';
import { jsPDF } from 'jspdf';
import { autoTable } from 'jspdf-autotable';
import { drawInvoicePdf, type InvoicePdfData } from '../../supabase/functions/_shared/pdf/invoicePdf.ts';
import { generateInvoicePdf } from './invoicePdf';

type Drawn = { text: string; page: number; x: number; y: number; width: number };

/** A real jsPDF that records each text call with the page it lands on. */
function recordingPdf(log: Drawn[]): typeof jsPDF {
  function RecordingPdf(this: unknown, ...args: ConstructorParameters<typeof jsPDF>) {
    const doc = new jsPDF(...args);
    const text = doc.text.bind(doc);
    doc.text = ((value: string | string[], x: number, y: number, ...rest: unknown[]) => {
      // Each line of a multiline draw at its own baseline, so a clipped second line fails a bounds check (Sol r2 LOW).
      [value].flat().forEach((line, i) => log.push({ text: line, page: doc.getCurrentPageInfo().pageNumber, x, y: y + i * doc.getLineHeight(), width: doc.getTextWidth(line) }));
      return (text as (...a: unknown[]) => jsPDF)(value, x, y, ...rest);
    }) as typeof doc.text;
    return doc;
  }
  return RecordingPdf as unknown as typeof jsPDF;
}

describe('invoice PDF page breaks (real jsPDF)', () => {
  it('keeps the totals on the page where Who pays starts when many payers with long names run onto the next page', () => {
    const payers = Array.from({ length: 30 }, (_, i) => ({
      customer_name: `Maple Hollow Farms and Cedar Ridge Ag Landholding Partnership number ${i + 1}`,
      split_percentage: i < 10 ? 3.34 : 3.33,
      acres: null,
      amount_cents: 1000 + i,
      invoice_id: `inv-${i}`,
      invoice_number: `CS-2026-0005-${i + 1}`,
    }));
    const data: InvoicePdfData = {
      invoice_number: 'CS-2026-0005-1', invoice_date: '2026-11-06', due_date: '2026-12-06', invoice_type: 'chemical_sale', bill_split_on_load: true, status: 'posted', // posted: a draft prints no pay note
      customer_name: 'Maple Hollow Farms', items: [
        { description: 'Atrazine 4L', product_name: 'Atrazine 4L', quantity: 2, unit_size: 'GL', unit_price_cents: 500, extended_cents: 1000 },
      ],
      shares: payers, total_amount_cents: 1000, total_cost_cents: 0, paid_amount_cents: 0, prepay_applied_cents: 0, balance_cents: 1000,
      options: { show_shares: true, show_price_per_acre: true, show_epa_registration: true },
    };
    const log: Drawn[] = [];
    const doc = drawInvoicePdf({ jsPDF: recordingPdf(log), autoTable }, data);
    const at = (text: string) => log.find((d) => d.text === text)!;
    const whoPays = at('WHO PAYS FOR THIS DELIVERY');
    const lastPage = doc.getNumberOfPages();
    expect(lastPage).toBeGreaterThan(whoPays.page); // the payer table did run over
    const pageBottom = doc.internal.pageSize.getHeight() - 66;
    const payerTableRight = doc.internal.pageSize.getWidth() - 42 - 210 - 24;
    for (const label of ['Products', 'Invoice total', 'Total due']) {
      expect(at(label).page).toBe(whoPays.page);
      expect(at(label).y).toBeGreaterThan(whoPays.y);
      expect(at(label).y).toBeLessThan(pageBottom);
      expect(at(label).x).toBeGreaterThan(payerTableRight); // beside the payer table, never over it
    }
    // The pay note follows the payer table on the last page, below it (M10: the activity log follows the note).
    const note = at('Please pay by 12/06/2026.');
    expect(note.page).toBe(lastPage);
    expect(at('Delivery total').page).toBe(lastPage);
    expect(note.y).toBeGreaterThan(at('Delivery total').y);
    expect(at('INVOICE ACTIVITY LOG').y).toBeGreaterThan(note.y);
    expect(at(`CS-2026-0005-1 · Page ${lastPage} of ${lastPage}`).page).toBe(lastPage);
  });
});

// Review #1873 LOW: long values wrap inside the page instead of running off its right edge.
describe('invoice PDF long values (real jsPDF)', () => {
  const long = 'North Bottom Ground by the Creek Crossing West of the Grain Bins Section Fourteen';
  const data: InvoicePdfData = {
    invoice_number: 'INV-2026-0042', invoice_date: '2026-11-06', invoice_type: 'field_application', bill_split_on_load: false, status: 'posted',
    customer_name: 'Test Farm', customer_address: `RR 2 Box 14, ${long}`, customer_city: 'Testville', customer_state: 'IL', customer_zip: '62000',
    crop_type: 'Corn', total_acres: 91.9, field_names: [long, `${long} Two`],
    items: [{ description: 'Atrazine 4L', product_name: 'Atrazine 4L', quantity: 2, unit_size: 'GL', unit_price_cents: 500, extended_cents: 1000 }],
    shares: [
      { customer_name: `Test Grower Partnership ${long}`, split_percentage: 50, acres: 45.95, amount_cents: 500 },
      { customer_name: `Second Test Grower ${long}`, split_percentage: 50, acres: 45.95, amount_cents: 500 },
    ],
    total_amount_cents: 1000, total_cost_cents: 0, paid_amount_cents: 0, prepay_applied_cents: 0, balance_cents: 1000,
    company: { name: 'Test Ag Co', phone: `555-0199 office, 555-0100 shop, 555-0111 after hours, ask for ${long}`, email: '', address: '' },
    options: { show_shares: true, show_price_per_acre: false, show_epa_registration: true },
  };

  it('wraps the bill-to street, the crop and fields line, the growers line and the company phone', () => {
    const log: Drawn[] = [];
    const doc = drawInvoicePdf({ jsPDF: recordingPdf(log), autoTable }, data);
    const right = doc.internal.pageSize.getWidth() - 42;
    const drawn = log.filter((d) => d.page === 1 && d.y < 300 && d.text.includes('Creek'));
    expect(drawn.length).toBeGreaterThan(5); // street, fields, growers and phone each took more than one line
    for (const d of drawn) expect(d.x + d.width).toBeLessThanOrEqual(right + 0.5);
    // The company block keeps to its column, left of the logo.
    const companyColumn = (doc.internal.pageSize.getWidth() - 84 - 32) / 3;
    const companyLines = log.filter((d) => d.page === 1 && d.x === 42 && d.y < 110);
    expect(companyLines.some((d) => d.text.includes('Creek'))).toBe(true);
    for (const d of companyLines) expect(d.width).toBeLessThanOrEqual(companyColumn + 0.5);
  });
});

// Sol on #1873 (MED 5): a huge value can't push the page off its bottom edge.
describe('invoice PDF very long values (real jsPDF)', () => {
  const huge = Array.from({ length: 40 }, (_, i) => `Lot ${i + 1} on the long gravel road past the test elevator`).join(', ');
  const base: InvoicePdfData = {
    invoice_number: 'INV-2026-0043', invoice_date: '2026-11-06', invoice_type: 'field_application', bill_split_on_load: false, status: 'draft',
    customer_name: 'Test Farm', customer_address: huge, crop_type: 'Corn', total_acres: 10,
    field_names: Array.from({ length: 600 }, (_, i) => `Test Field Number ${i + 1}`),
    items: [{ description: 'Atrazine 4L', product_name: 'Atrazine 4L', quantity: 2, unit_size: 'GL', unit_price_cents: 500, extended_cents: 1000 }],
    total_amount_cents: 1000, total_cost_cents: 0, paid_amount_cents: 0, prepay_applied_cents: 0, balance_cents: 1000,
    options: { show_shares: false, show_price_per_acre: false, show_epa_registration: true },
  };

  it('caps an absurd bill-to street at six lines, the last ending "..."', () => {
    const log: Drawn[] = [];
    drawInvoicePdf({ jsPDF: recordingPdf(log), autoTable }, base);
    const street = log.filter((d) => d.x === 69 && d.text.includes('Lot'));
    expect(street).toHaveLength(6);
    expect(street[5].text.endsWith('...')).toBe(true);
  });

  it('prints a four-line street in full', () => {
    const log: Drawn[] = [];
    const street = 'Lot 12, Suite 4B, North Gravel Road past the test elevator and the grain bins, County Road 18, Rural Route 2';
    drawInvoicePdf({ jsPDF: recordingPdf(log), autoTable }, { ...base, customer_address: street });
    const lines = log.filter((d) => d.x === 69 && /Lot 12|Suite|Road|Route|elevator|bins/.test(d.text));
    expect(lines.map((l) => l.text).join(' ').replace(/\s+/g, ' ')).toContain('Rural Route 2');
    expect(lines.some((l) => l.text.endsWith('...'))).toBe(false);
  });

  it('moves the rest of a long fields line to the next page instead of past the footer', () => {
    const log: Drawn[] = [];
    const doc = drawInvoicePdf({ jsPDF: recordingPdf(log), autoTable }, base);
    const fields = log.filter((d) => d.text.includes('Test Field Number'));
    expect(fields.some((d) => d.text.includes('Test Field Number 600'))).toBe(true); // nothing is dropped
    expect(new Set(fields.map((d) => d.page)).size).toBeGreaterThan(1);
    for (const d of fields) expect(d.y).toBeLessThanOrEqual(doc.internal.pageSize.getHeight() - 66);
  });
});

// M10: the Chem Man additions, drawn with the real libraries.
describe('invoice PDF M10 Chem Man additions (real jsPDF)', () => {
  const page1: InvoicePdfData = {
    invoice_number: 'CS-2026-0012-1', invoice_date: '2026-11-03', due_date: '2026-12-03', invoice_type: 'chemical_sale', bill_split_on_load: true, status: 'posted',
    customer_name: 'Maple Hollow Farms', account_number: 'C-1042', header_notes: 'Glyphosate @ 32 oz/acre',
    items: [{ description: 'Glyphosate 54 (2.5 gal)', product_name: 'Glyphosate 54 (2.5 gal)', quantity: 159, unit_size: 'GL', unit_price_cents: 1766, extended_cents: 280794 }],
    shares: [
      { customer_name: 'Maple Hollow Farms', split_percentage: 60, acres: null, amount_cents: 280794, invoice_number: 'CS-2026-0012-1' },
      { customer_name: 'Cedar Ridge Ag', split_percentage: 40, acres: null, amount_cents: 187196, invoice_number: 'CS-2026-0012-2' },
    ],
    total_amount_cents: 280794, total_cost_cents: 0, paid_amount_cents: 150000, prepay_applied_cents: 0, credit_applied_cents: 10596, balance_cents: 120198,
    activity: [
      { kind: 'PAY', date: '2026-11-20', cents: 150000, description: 'Payment, check #1043' },
      { kind: 'CREDIT', date: '2026-11-25', cents: 10596, description: 'Credit memo CM-2026-0003 applied' },
    ],
    options: { show_shares: true, show_price_per_acre: false, show_epa_registration: true },
  };
  const page2: InvoicePdfData = {
    ...page1, invoice_number: 'CS-2026-0012-2', customer_name: 'Cedar Ridge Ag', account_number: 'C-1077',
    items: [{ description: 'Glyphosate 54 (2.5 gal)', product_name: 'Glyphosate 54 (2.5 gal)', quantity: 106, unit_size: 'GL', unit_price_cents: 1766, extended_cents: 187196 }],
    total_amount_cents: 187196, paid_amount_cents: 183452, credit_applied_cents: 0, write_off_cents: 3744, discount_earned_cents: 0, balance_cents: 0, status: 'paid',
    // M5's discount taken (get_invoice_early_pay), as InvoiceDetail and the loaders pass it.
    early_pay_row: { label: 'Early-pay discount (paid 11/10, by 11/20)', cents: 3744 }, early_pay_on: '2026-11-10',
    activity: [
      { kind: 'PAY', date: '2026-11-10', cents: 183452, description: 'Payment, check #2210' },
    ],
  };
  const draw = (data: InvoicePdfData) => {
    const log: Drawn[] = [];
    const doc = drawInvoicePdf({ jsPDF: recordingPdf(log), autoTable }, data);
    return { doc, log, texts: log.map((d) => d.text), at: (t: string) => log.find((d) => d.text === t) };
  };

  it('labels Total due, prints the Comment, and an activity log ending at the total due', () => {
    const { texts } = draw(page1);
    expect(texts).toContain('Total due');
    expect(texts).not.toContain('Balance due');
    expect(texts).toContain('Comment:');
    expect(texts).toContain('INVOICE ACTIVITY LOG');
    // The log's rows, each followed by its balance; the last row is the total due.
    const i = texts.indexOf('Payment, check #1043');
    expect(texts.slice(i, i + 3)).toEqual(['Payment, check #1043', '-$1,500.00', '$1,307.94']);
    const j = texts.lastIndexOf('Total due');
    expect(texts[j + 1]).toBe('$1,201.98');
  });

  it('prints the tear-off stub at the foot of the last page while money is owed', () => {
    const { doc, at, texts } = draw(page1);
    const stub = at('Detach and return this part with your payment')!;
    expect(stub.page).toBe(doc.getNumberOfPages());
    expect(stub.y).toBeGreaterThan(doc.internal.pageSize.getHeight() - 66 - 128);
    expect(texts).toContain('Amount enclosed');
    expect(texts).toContain('Write CS-2026-0012-1 on your check.');
    expect(texts[texts.indexOf('Account #', texts.indexOf('PLEASE MAIL WITH PAYMENT TO')) + 1]).toBe('C-1042');
  });

  it('a paid invoice: no stub, no pay note, the taken discount reads Early-pay discount, and Paid in full', () => {
    const { texts } = draw(page2);
    expect(texts).not.toContain('Detach and return this part with your payment');
    expect(texts.some((t) => t.startsWith('Please pay by'))).toBe(false);
    expect(texts).toContain('Early-pay discount');
    expect(texts).not.toContain('Write-off');
    expect(texts).not.toContain('Discount earned (if paid early)');
    expect(texts).toContain('Paid in full on 11/10/2026. Thank you.');
  });

  it('a balance a write-off closed is not "paid in full" (gate F1)', () => {
    const writtenOff: InvoicePdfData = {
      ...page2, paid_amount_cents: 100000, write_off_cents: 87196, discount_earned_cents: 0, early_pay_row: null, early_pay_on: null,
      activity: [
        { kind: 'PAY', date: '2026-11-10', cents: 100000, description: 'Payment, check #2210' },
        { kind: 'WRITE-OFF', date: '2026-11-30', cents: 87196, description: 'Write-off' },
      ],
    };
    const { texts } = draw(writtenOff);
    expect(texts).toContain('Write-off');
    expect(texts.some((t) => t.startsWith('Paid in full'))).toBe(false);
  });

  // Gate F2 + Sol MED: the stub sends checks where the statement does, whatever Settings' Address holds.
  for (const address of ['', 'West York, IL', '210 Main St, West York, IL 62478']) {
    it(`the stub's remit-to is the statement's check mailing address (Settings address "${address}")`, () => {
      const { texts } = draw({ ...page1, company: { name: 'Crop RX', phone: '', email: '', address } });
      const from = texts.indexOf('PLEASE MAIL WITH PAYMENT TO');
      const remit = texts.slice(from, from + 5).join(' | ');
      expect(remit).toContain('9100 E 2000th Ave');
      expect(remit).toContain('Annapolis, IL 62413');
      expect(remit).not.toContain('West York');
    });
  }

  it('Old Print keeps the pay-by line above the footer however long the activity log runs (Luna r1 L3)', async () => {
    for (let n = 20; n <= 90; n += 1) {
      const log: Drawn[] = [];
      const into = new (recordingPdf(log))({ orientation: 'portrait', unit: 'pt', format: 'letter' });
      const data: InvoicePdfData = {
        ...page1, paid_amount_cents: n * 1000, credit_applied_cents: 0, balance_cents: 280794 - n * 1000,
        activity: Array.from({ length: n }, (_, i) => ({ kind: 'PAY' as const, date: '2026-11-20', cents: 1000, description: `Payment, check #${i}` })),
        company: { name: 'Crop RX', phone: '', email: '', address: '' },
        options: { ...page1.options!, format: 'legacy' },
      };
      await generateInvoicePdf(data, into as never);
      const limit = into.internal.pageSize.getHeight() - 48;
      for (const d of log.filter((t) => t.text.startsWith('PLEASE PAY BY') || t.text.includes('write the invoice number'))) {
        expect(d.y, `${n} payments`).toBeLessThanOrEqual(limit);
      }
    }
  });

  it('a rep (no read on write_offs) still sees the early-pay discount and Paid in full on the payment day (runtime MED)', () => {
    // The rep's ledger read: the payment row only; the write-off is the stored total alone.
    const { texts } = draw({ ...page2, activity: [{ kind: 'PAY', date: '2026-11-10', cents: 183452, description: 'Payment, check #2210' }] });
    expect(texts).toContain('Early-pay discount');
    expect(texts).not.toContain('Write-off');
    expect(texts).toContain('Paid in full on 11/10/2026. Thank you.');
  });

  // Taha (M10, 10 Dec): "use M5 kind". A write-off equal to the offer is not a discount unless M5 booked it as one.
  it('a dispute write-off equal to the offer prints Write-off, and no Paid in full without a payment settling it', () => {
    const dispute: InvoicePdfData = {
      ...page2, paid_amount_cents: 183452, discount_earned_cents: 3744, early_pay_row: null, early_pay_on: null,
      activity: [
        { kind: 'PAY', date: '2026-11-10', cents: 183452, description: 'Payment, check #2210' },
        { kind: 'WRITE-OFF', date: '2026-11-30', cents: 3744, description: 'Write-off' },
      ],
    };
    for (const data of [dispute, { ...dispute, activity: [dispute.activity![0]] }]) {
      const { texts } = draw(data);
      expect(texts).toContain('Write-off');
      expect(texts.some((t) => t.startsWith('Early-pay discount'))).toBe(false);
      expect(texts.some((t) => t.startsWith('Paid in full'))).toBe(false);
    }
  });

  it('the pre-M5 offer line hides once M5 records the discount taken', () => {
    const { texts } = draw({ ...page2, discount_earned_cents: 3744 });
    expect(texts.some((t) => /Discount earned/i.test(t))).toBe(false);
  });

  it("a credit memo's log ends on one line reading Credit remaining (runtime LOW)", () => {
    const memo: InvoicePdfData = {
      ...page1, invoice_number: 'CM-2026-0003', invoice_type: 'credit_memo', status: 'posted', shares: undefined,
      items: [{ description: 'Return credit', product_name: 'Return credit', quantity: 1, unit_size: 'EA', unit_price_cents: -10596, extended_cents: -10596 }],
      total_amount_cents: -10596, paid_amount_cents: 0, credit_applied_cents: 5000, balance_cents: -5596,
      activity: [{ kind: 'CREDIT', date: '2026-11-25', cents: 5000, description: 'Applied to invoice CS-2026-0012-1' }],
    };
    const { log } = draw(memo);
    const title = log.find((d) => d.text === 'INVOICE ACTIVITY LOG')!;
    const after = log.filter((d) => d.page === title.page && d.y > title.y);
    expect(after.map((d) => d.text)).toContain('Credit remaining');
    expect(after.map((d) => d.text)).not.toContain('Credit');
  });

  it('a balance a credit memo alone settled is not "paid in full" (Luna r2 LOW)', () => {
    const credited: InvoicePdfData = {
      ...page2, paid_amount_cents: 0, write_off_cents: 0, discount_earned_cents: 0, credit_applied_cents: 187196, early_pay_row: null, early_pay_on: null,
      activity: [{ kind: 'CREDIT', date: '2026-11-25', cents: 187196, description: 'Credit memo CM-2026-0003 applied' }],
    };
    expect(draw(credited).texts.some((t) => t.startsWith('Paid in full'))).toBe(false);
  });

  it('every sheet of a combined file names its invoice, a continuation sheet too (Sol HIGH)', () => {
    const many = { ...page1, items: Array.from({ length: 60 }, (_, i) => ({ ...page1.items[0], description: `Line ${i}`, product_name: `Line ${i}`, extended_cents: i === 0 ? 280794 : 0 })) };
    const first = draw(many);
    drawInvoicePdf({ jsPDF: recordingPdf([]), autoTable }, page2, first.doc);
    const sheets = first.doc.getNumberOfPages();
    expect(sheets).toBeGreaterThan(2); // payer A ran over a sheet
    const labels = first.log.filter((d) => d.text.includes('Page ')).map((d) => [d.page, d.text]);
    expect(labels).toHaveLength(sheets);
    expect(labels.slice(0, -1).every(([, t]) => String(t).startsWith('CS-2026-0012-1 · '))).toBe(true);
    expect(labels[labels.length - 1]).toEqual([sheets, 'CS-2026-0012-2 · Page 1 of 1']);
  });

  it('Old Print names the invoice in every footer (Sol HIGH)', async () => {
    const log: Drawn[] = [];
    const into = new (recordingPdf(log))({ orientation: 'portrait', unit: 'pt', format: 'letter' });
    await generateInvoicePdf({ ...page1, company: { name: 'Crop RX', phone: '', email: '', address: '' }, options: { ...page1.options!, format: 'legacy' } }, into as never);
    const footers = log.filter((d) => d.text.includes('(Old Print format)'));
    // Every sheet this invoice drew on, from its first to the file's last, has a footer naming it.
    const first = Math.min(...log.map((d) => d.page));
    const sheets = Array.from({ length: into.getNumberOfPages() - first + 1 }, (_, i) => i + first);
    expect(sheets.every((page) => footers.some((d) => d.page === page))).toBe(true);
    expect(footers.every((d) => d.text.includes('CS-2026-0012-1'))).toBe(true);
  });

  it('Old Print keeps a two-line footer note above the footer however long the activity log runs (Sol MED)', async () => {
    const note = 'Thank you for your business. Questions about this invoice: call the office before the due date please.';
    for (let n = 20; n <= 90; n += 1) {
      const log: Drawn[] = [];
      const into = new (recordingPdf(log))({ orientation: 'portrait', unit: 'pt', format: 'letter' });
      await generateInvoicePdf({
        ...page1, paid_amount_cents: n * 1000, credit_applied_cents: 0, balance_cents: 280794 - n * 1000, footer_notes: `${note} ${note}`,
        activity: Array.from({ length: n }, (_, i) => ({ kind: 'PAY' as const, date: '2026-11-20', cents: 1000, description: `Payment, check #${i}` })),
        company: { name: 'Crop RX', phone: '', email: '', address: '' }, options: { ...page1.options!, format: 'legacy' },
      }, into as never);
      const limit = into.internal.pageSize.getHeight() - 48;
      for (const d of log.filter((t) => t.text.includes('Questions about this invoice') || t.text.includes('the due date please'))) {
        expect(d.y, `${n} payments`).toBeLessThanOrEqual(limit);
      }
    }
  });

  // Sol r2 HIGH: printed two-sided, each invoice starts on a sheet front, never on the back of another payer's page.
  it('an invoice added to a file starts on an odd page, with a blank back after an odd-length one', async () => {
    const company = { name: 'Crop RX', phone: '', email: '', address: '' };
    const log: Drawn[] = [];
    const doc = await generateInvoicePdf({ ...page1, company });
    expect(doc.getNumberOfPages()).toBe(1);
    const into = doc as unknown as InstanceType<typeof jsPDF>;
    const text = into.text.bind(into);
    into.text = ((value: string | string[], x: number, y: number, ...rest: unknown[]) => {
      [value].flat().forEach((line) => log.push({ text: line, page: into.getCurrentPageInfo().pageNumber, x, y, width: 0 }));
      return (text as (...a: unknown[]) => jsPDF)(value, x, y, ...rest);
    }) as typeof into.text;
    await generateInvoicePdf({ ...page2, company }, doc);
    await generateInvoicePdf({ ...page2, invoice_number: 'CS-2026-0012-3', company, options: { ...page1.options!, format: 'legacy' } }, doc);
    expect(doc.getNumberOfPages()).toBe(5);
    expect(log.some((d) => d.page === 2)).toBe(false); // the blank back of invoice 1
    expect(log.find((d) => d.text === 'CS-2026-0012-2 · Page 1 of 1')!.page).toBe(3);
    expect(log.some((d) => d.page === 4)).toBe(false);
    expect(log.find((d) => d.text.includes('CS-2026-0012-3'))!.page).toBe(5);
  });

  it('a draft that owes prints no stub (not yet billed)', () => {
    expect(draw({ ...page1, status: 'draft' }).texts).not.toContain('Detach and return this part with your payment');
  });

  it('one file, one invoice per page set: each numbers its own pages and keeps its own quantities', () => {
    const first = draw(page1);
    // The second invoice draws into the first's document, so its text lands in the first's record.
    expect(drawInvoicePdf({ jsPDF: recordingPdf([]), autoTable }, page2, first.doc)).toBe(first.doc);
    expect(first.doc.getNumberOfPages()).toBe(2);
    expect(first.log.filter((d) => d.text.includes('Page ')).map((d) => [d.text, d.page])).toEqual([['CS-2026-0012-1 · Page 1 of 1', 1], ['CS-2026-0012-2 · Page 1 of 1', 2]]);
    expect(first.at('159.00 GL')!.page).toBe(1);
    expect(first.at('106.00 GL')!.page).toBe(2);
    expect(first.log.filter((d) => d.text === 'Write CS-2026-0012-2 on your check.')).toEqual([]); // paid: no stub on page 2
  });
});
