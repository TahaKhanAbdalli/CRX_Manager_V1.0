/**
 * buildInvoicePdfDataFromRow.test.ts — #33 (money-lens MED #2)
 *
 * The list pages (Field-app Unposted / Posted / combined) print/email invoices via
 * buildInvoicePdfDataFromRow with a lightweight list row that does NOT carry the
 * invoice's billing fields (Discount Earned, payment terms, PO ref, due date,
 * header/footer notes). Before the fix those arrived undefined → 0 → the PDF's
 * Discount Earned block and the Terms line were silently skipped when printing a
 * field invoice FROM THE LIST.
 *
 * The fix re-fetches those columns by invoice id inside the builder, so every caller
 * is covered in one place — BUT a caller that DID supply a field (the in-editor print
 * of live, unsaved form values) keeps full control. These tests pin both directions.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Hoisted supabase mock ───────────────────────────────────────────────────
const { mockFrom, mockRpc } = vi.hoisted(() => ({ mockFrom: vi.fn(), mockRpc: vi.fn() }));

vi.mock('./db', () => ({
  supabase: { from: mockFrom, rpc: mockRpc },
}));

const { mockCapture } = vi.hoisted(() => ({ mockCapture: vi.fn() }));
vi.mock('./sentry', () => ({ Sentry: { captureException: mockCapture } }));

import {
  buildInvoicePdfDataFromRow,
  buildBatchInvoicePdfData,
  batchInvoicePrintToast,
  InvoiceLinesUnavailableError,
  InvoiceDetailsUnavailableError,
  type InvoicePdfData,
} from './invoicePdf';

// One saved line, so the line-read guard sees a normal invoice.
const ONE_LINE = { description: 'Herbicide', quantity: 1, unit_price_cents: 100000, extended_cents: 100000 };

// The DB rows each table returns for the invoice under test.
interface PerTable {
  customers?: Record<string, unknown> | null;
  invoice_items?: Array<Record<string, unknown>> | null;
  invoice_items_error?: { message: string } | null;
  invoice_shares?: Array<Record<string, unknown>>;
  invoices?: Record<string, unknown> | null; // the #33 billing re-fetch
  field_app_locations?: Array<Record<string, unknown>>;
  // Tables whose read fails, and how (To-Do 10.5 follow-up).
  fail?: Partial<Record<string, FailMode>>;
}

type FailMode = 'error' | 'nodata' | 'notlist' | 'throws';

function failedRead(mode: FailMode): Promise<{ data: unknown; error: unknown }> {
  if (mode === 'throws') return Promise.reject(new Error('Failed to fetch'));
  if (mode === 'error') return Promise.resolve({ data: null, error: { message: 'connection reset' } });
  if (mode === 'nodata') return Promise.resolve({ data: null, error: null });
  return Promise.resolve({ data: 'not a list', error: null });
}

function installFromMock(per: PerTable) {
  mockFrom.mockImplementation((table: string) => {
    const chain: Record<string, unknown> = {};
    chain.select = vi.fn().mockReturnValue(chain);
    chain.eq = vi.fn().mockReturnValue(chain);
    const mode = per.fail?.[table];
    // customers + invoices terminate on .maybeSingle(); items/shares on .order()/await.
    // Both rows exist unless a test says otherwise.
    const single = () => mode ? failedRead(mode) : Promise.resolve({
      data: table === 'customers' ? ('customers' in per ? per.customers : {})
        : table === 'invoices' ? ('invoices' in per ? per.invoices : {})
        : null,
      error: null,
    });
    chain.maybeSingle = vi.fn(single);
    const arrayData =
      table === 'invoice_items' ? (per.invoice_items === undefined ? [] : per.invoice_items)
      : table === 'invoice_shares' ? per.invoice_shares ?? []
      : table === 'field_app_locations' ? per.field_app_locations ?? []
      : [];
    const list = () => mode ? failedRead(mode) : Promise.resolve({
      data: arrayData,
      error: table === 'invoice_items' ? per.invoice_items_error ?? null : null,
    });
    chain.order = vi.fn(list);
    // invoice_shares is awaited directly after .eq(...) (no .order()); make the chain
    // thenable so `await supabase.from('invoice_shares').select(...).eq(...)` resolves.
    chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => list().then(resolve, reject);
    return chain;
  });
}

// A minimal list row exactly like toPdfRow() produces — note it carries NO
// discount/terms/PO/due/notes fields (the list never had them).
function listRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'inv-1',
    invoice_number: 'INV-1001',
    invoice_date: '2026-06-01',
    invoice_type: 'field_application',
    status: 'posted',
    customer_id: 'cust-1',
    customer_name: 'Farm A',
    total_amount_cents: 100000,
    total_cost_cents: 60000,
    paid_amount_cents: 0,
    prepay_applied_cents: 0,
    write_off_cents: 0,
    balance_cents: 100000,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('buildInvoicePdfDataFromRow — #33 list-print re-fetch', () => {
  it('marks a stored delivery Bill Split for load-labelled brands even when its payer table is not used', async () => {
    installFromMock({
      invoice_items: [ONE_LINE],
      invoice_shares: [{ split_percentage: 100, acres: null, amount_cents: 100000 }],
      invoices: { invoice_group_id: 'group-1', delivery_id: 'delivery-1' },
    });
    expect((await buildInvoicePdfDataFromRow(listRow({ invoice_type: 'chemical_sale' }))).bill_split_on_load).toBe(true);
  });

  it('re-fetches Discount Earned + Terms (+ PO/due/notes) when the list row omits them', async () => {
    // The invoice HAS a saved discount + terms + PO + due + notes in the DB; the list
    // row (which never carries these) leaves them undefined. The builder must surface
    // the DB values so the PDF prints the discount line + Terms.
    installFromMock({
      customers: { billing_address: '1 Rd', city: 'Town', state: 'IL', zip: '60000', account_number: 'A1', payment_terms: 'Customer default terms' },
      invoice_items: [ONE_LINE],
      invoice_shares: [],
      invoices: {
        discount_earned_cents: 2500,
        discount_date: '2026-06-10',
        payment_terms: 'Net 15',
        purchase_order_ref: 'PO-555',
        header_notes: 'Header from DB',
        footer_notes: 'Footer from DB',
        due_date: '2026-06-30',
      },
    });

    const data = await buildInvoicePdfDataFromRow(listRow());

    expect(data.discount_earned_cents).toBe(2500);     // would have been 0 before the fix
    expect(data.payment_terms).toBe('Net 15');         // invoice override wins over customer default
    expect(data.purchase_order_ref).toBe('PO-555');
    expect(data.due_date).toBe('2026-06-30');
    expect(data.header_notes).toBe('Header from DB');
    expect(data.footer_notes).toBe('Footer from DB');
  });

  it('falls back to the customer default Terms when the invoice has no payment_terms', async () => {
    installFromMock({
      customers: { payment_terms: 'Customer default terms' },
      invoice_items: [ONE_LINE],
      invoice_shares: [],
      invoices: { discount_earned_cents: 0, payment_terms: null, purchase_order_ref: null, due_date: null, header_notes: null, footer_notes: null },
    });

    const data = await buildInvoicePdfDataFromRow(listRow());
    expect(data.payment_terms).toBe('Customer default terms');
    expect(data.discount_earned_cents).toBe(0); // no line printed
  });

  it('KI-14: only a field-application invoice with no stored due date prints its terms date', async () => {
    const billing = { discount_earned_cents: 0, payment_terms: 'Net 15', purchase_order_ref: null, due_date: null, header_notes: null, footer_notes: null };
    installFromMock({ customers: {}, invoice_items: [ONE_LINE], invoice_shares: [], invoices: billing });
    expect((await buildInvoicePdfDataFromRow(listRow({ status: 'unposted' }))).due_date).toBe('2026-06-16');
    installFromMock({ customers: {}, invoice_items: [ONE_LINE], invoice_shares: [], invoices: billing });
    expect((await buildInvoicePdfDataFromRow(listRow({ status: 'unposted', invoice_type: 'chemical_sale' }))).due_date).toBeUndefined();
    // A closed field invoice the database never filled (live has a cancelled one) keeps "On receipt" (CodeRabbit, PR #1556).
    installFromMock({ customers: {}, invoice_items: [ONE_LINE], invoice_shares: [], invoices: billing });
    expect((await buildInvoicePdfDataFromRow(listRow({ status: 'cancelled' }))).due_date).toBeUndefined();
    // Blank invoice and customer terms: the derived +30 date prints with the 'Net 30' the database saves (Sol).
    installFromMock({ customers: {}, invoice_items: [ONE_LINE], invoice_shares: [], invoices: { ...billing, payment_terms: null } });
    const blank = await buildInvoicePdfDataFromRow(listRow({ status: 'draft' }));
    expect([blank.due_date, blank.payment_terms]).toEqual(['2026-07-01', 'Net 30']);
  });

  it('a caller-supplied value WINS over the DB re-fetch (in-editor live-form print)', async () => {
    // The editor passes LIVE form values (even a freshly-typed discount not yet saved).
    // Those must win over whatever is currently persisted.
    installFromMock({
      customers: { payment_terms: 'Customer default terms' },
      invoice_items: [ONE_LINE],
      invoice_shares: [],
      invoices: {
        discount_earned_cents: 2500, // stale persisted value
        payment_terms: 'Net 15',
        purchase_order_ref: 'PO-OLD',
        due_date: '2026-06-30',
        header_notes: 'old header',
        footer_notes: 'old footer',
      },
    });

    const data = await buildInvoicePdfDataFromRow(
      listRow({
        discount_earned_cents: 9900, // live form value
        payment_terms: 'Net 45',
        purchase_order_ref: 'PO-NEW',
        due_date: '2026-07-15',
        header_notes: 'new header',
        footer_notes: 'new footer',
      }),
    );

    expect(data.discount_earned_cents).toBe(9900);
    expect(data.payment_terms).toBe('Net 45');
    expect(data.purchase_order_ref).toBe('PO-NEW');
    expect(data.due_date).toBe('2026-07-15');
    expect(data.header_notes).toBe('new header');
    expect(data.footer_notes).toBe('new footer');
  });

  it('a caller that explicitly clears a field (null) keeps it cleared (does not resurface the DB value)', async () => {
    // The editor passes `poRef || null`; an intentional clear must NOT be undone by
    // the re-fetch (null is "provided", only undefined triggers the fallback).
    installFromMock({
      customers: { payment_terms: null },
      invoice_items: [ONE_LINE],
      invoice_shares: [],
      invoices: { discount_earned_cents: 2500, payment_terms: 'Net 15', purchase_order_ref: 'PO-OLD' },
    });

    const data = await buildInvoicePdfDataFromRow(
      listRow({ discount_earned_cents: 0, payment_terms: null, purchase_order_ref: null }),
    );

    expect(data.discount_earned_cents).toBe(0);
    expect(data.payment_terms).toBeUndefined(); // cleared, no customer default either
    expect(data.purchase_order_ref).toBeUndefined();
  });
});

describe('buildInvoicePdfDataFromRow — B3 line-read guard', () => {
  it('refuses the PDF when the invoice_items read fails', async () => {
    installFromMock({ invoice_items: null, invoice_items_error: { message: 'network' } });
    await expect(buildInvoicePdfDataFromRow(listRow())).rejects.toBeInstanceOf(InvoiceLinesUnavailableError);
  });

  it('refuses the PDF when the read returns no lines under a non-zero total', async () => {
    installFromMock({ invoice_items: [] });
    await expect(buildInvoicePdfDataFromRow(listRow())).rejects.toThrow('Could not load the invoice lines');
  });

  it('refuses a credit (negative total) with no lines too', async () => {
    installFromMock({ invoice_items: [] });
    await expect(buildInvoicePdfDataFromRow(listRow({ total_amount_cents: -5000 }))).rejects.toBeInstanceOf(InvoiceLinesUnavailableError);
  });

  it('still prints a $0 invoice that has no lines', async () => {
    installFromMock({ invoice_items: [] });
    const data = await buildInvoicePdfDataFromRow(listRow({ total_amount_cents: 0, balance_cents: 0 }));
    expect(data.items).toEqual([]);
  });

  it('prints a normal invoice with its lines', async () => {
    installFromMock({ invoice_items: [ONE_LINE] });
    const data = await buildInvoicePdfDataFromRow(listRow());
    expect(data.items).toHaveLength(1);
  });
});

// To-Do 10.5 follow-up: the customer, shares and billing reads ignored their errors, so a
// failed read printed a PDF with the address, split shares, terms or notes silently blank.
describe('buildInvoicePdfDataFromRow — customer / shares / billing / acres read guard', () => {
  const MODES: FailMode[] = ['error', 'nodata', 'notlist', 'throws'];

  for (const table of ['customers', 'invoice_shares', 'invoices']) {
    for (const mode of MODES) {
      // A single-row read answering a non-list object is a normal row, not a failure.
      if (mode === 'notlist' && table !== 'invoice_shares') continue;
      it(`refuses the PDF when the ${table} read ${mode === 'nodata' ? 'returns nothing' : mode}`, async () => {
        installFromMock({ invoice_items: [ONE_LINE], fail: { [table]: mode } });
        const built = buildInvoicePdfDataFromRow(listRow());
        await expect(built).rejects.toBeInstanceOf(InvoiceDetailsUnavailableError);
      });
    }
  }

  for (const mode of ['error', 'nodata', 'notlist', 'throws'] as const) {
    it(`refuses the PDF when the applied-acres read ${mode === 'nodata' ? 'returns nothing' : mode}`, async () => {
      installFromMock({ invoice_items: [ONE_LINE], invoices: { diluent_rate_gpa: 15, total_acres: null }, fail: { field_app_locations: mode } });
      await expect(buildInvoicePdfDataFromRow(listRow())).rejects.toBeInstanceOf(InvoiceDetailsUnavailableError);
    });
  }

  it('the message says to try again', async () => {
    installFromMock({ invoice_items: [ONE_LINE], fail: { customers: 'error' } });
    await expect(buildInvoicePdfDataFromRow(listRow())).rejects.toThrow('so no PDF was made. Please try again.');
  });

  it('a customer or invoice row that is missing is refused, not printed blank', async () => {
    installFromMock({ invoice_items: [ONE_LINE], customers: null });
    await expect(buildInvoicePdfDataFromRow(listRow())).rejects.toBeInstanceOf(InvoiceDetailsUnavailableError);
    installFromMock({ invoice_items: [ONE_LINE], invoices: null });
    await expect(buildInvoicePdfDataFromRow(listRow())).rejects.toBeInstanceOf(InvoiceDetailsUnavailableError);
  });

  it('still prints when the acres come from the locations', async () => {
    installFromMock({ invoice_items: [ONE_LINE], invoices: { diluent_rate_gpa: 15, total_acres: null }, field_app_locations: [{ applied_acres: 40 }] });
    const data = await buildInvoicePdfDataFromRow(listRow());
    expect(data.total_acres).toBe(40);
  });
});

describe('buildBatchInvoicePdfData — skip and name a bad invoice', () => {
  const ok = (n: string) => ({ invoice_number: n } as InvoicePdfData);

  it('skips the invoice whose lines failed, names it, and keeps the others in order', async () => {
    const rows = [{ invoice_number: 'INV-1' }, { invoice_number: 'INV-2' }, { invoice_number: 'INV-3' }];
    const { list, skipped } = await buildBatchInvoicePdfData(rows, async (r) => {
      if (r.invoice_number === 'INV-2') throw new InvoiceLinesUnavailableError();
      return ok(r.invoice_number);
    });
    expect(list.map((d) => d.invoice_number)).toEqual(['INV-1', 'INV-3']);
    expect(skipped).toEqual(['INV-2']);
    expect(mockCapture).toHaveBeenCalledTimes(1);
  });

  it('fails the batch, naming every invoice, when all of them were skipped', async () => {
    const rows = [{ invoice_number: 'INV-1' }, { invoice_number: 'INV-2' }];
    await expect(buildBatchInvoicePdfData(rows, async () => { throw new InvoiceLinesUnavailableError(); }))
      .rejects.toThrow('INV-1, INV-2');
  });

  it('builds at most 5 invoices at a time and keeps the selection order', async () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ invoice_number: `INV-${i}` }));
    let running = 0;
    let peak = 0;
    const { list } = await buildBatchInvoicePdfData(rows, async (r) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((res) => setTimeout(res, 1));
      running -= 1;
      return ok(r.invoice_number);
    });
    expect(peak).toBeLessThanOrEqual(5);
    expect(list.map((d) => d.invoice_number)).toEqual(rows.map((r) => r.invoice_number));
  });

  it('any other error still fails the whole batch', async () => {
    await expect(buildBatchInvoicePdfData([{ invoice_number: 'INV-1' }], async () => { throw new Error('boom'); }))
      .rejects.toThrow('boom');
    expect(mockCapture).not.toHaveBeenCalled();
  });

  it('the finished-batch toast names the skipped invoices', () => {
    expect(batchInvoicePrintToast(2, [])).toEqual({ type: 'success', message: 'Printed 2 invoice(s)' });
    const warn = batchInvoicePrintToast(1, ['INV-2']);
    expect(warn.type).toBe('warning');
    expect(warn.message).toContain('Skipped INV-2');
  });

  it('the toast names PDFs that failed to build and shortens a long list', () => {
    const failed = batchInvoicePrintToast(3, [], ['INV-9']);
    expect(failed.type).toBe('warning');
    expect(failed.message).toContain('Printed 3 invoice(s).');
    expect(failed.message).toContain('Could not make the PDF for INV-9');
    const many = Array.from({ length: 8 }, (_, i) => `INV-${i}`);
    expect(batchInvoicePrintToast(0, many).message).toContain('INV-0, INV-1, INV-2, INV-3, INV-4 and 3 more');
  });
});

// Review #1873 MED 2: the PDF prints a Credits applied row, so every print path must carry the amount.
describe('buildInvoicePdfDataFromRow: credits applied', () => {
  it('reads the credit applied from the invoice when the list row omits it', async () => {
    installFromMock({ invoice_items: [ONE_LINE], invoices: { credit_applied_cents: 20000 } });
    const data = await buildInvoicePdfDataFromRow(listRow({ balance_cents: 80000 }));
    expect(data.credit_applied_cents).toBe(20000);
  });

  it("the caller's amount wins over the re-fetch", async () => {
    installFromMock({ invoice_items: [ONE_LINE], invoices: { credit_applied_cents: 20000 } });
    const data = await buildInvoicePdfDataFromRow(listRow({ credit_applied_cents: 5000 }));
    expect(data.credit_applied_cents).toBe(5000);
  });
});

// The PDF labels untyped no-product lines as charges on the invoices the invoice page does (InvoiceDetail takesCharges).
describe('buildInvoicePdfDataFromRow: which invoices take charge lines', () => {
  it.each([
    ['a from-scratch misc charge', { invoice_type: 'misc_charge' }, {}, true],
    ['a from-scratch chemical sale', { invoice_type: 'chemical_sale' }, {}, true],
    ['a chemical sale with a delivery', { invoice_type: 'chemical_sale' }, { delivery_id: 'del-1' }, true],
    ['a chemical sale with a blend ticket', { invoice_type: 'chemical_sale' }, { order_id: 'ord-1', blend_ticket_id: 'bt-1' }, false],
    ["a payer's misc charge on a delivery", { invoice_type: 'misc_charge' }, { delivery_id: 'del-1' }, false],
    ['a field application', { invoice_type: 'field_application' }, {}, false],
  ])('%s', async (_name, row, billing, takes) => {
    installFromMock({ invoice_items: [ONE_LINE], invoices: billing });
    expect((await buildInvoicePdfDataFromRow(listRow(row))).takes_charge_lines).toBe(takes);
  });
});

describe('buildInvoicePdfDataFromRow — M5 early-pay discount', () => {
  const chem = { invoice_type: 'chemical_sale', total_amount_cents: 123700, balance_cents: 123700 };

  it('prints the offer from get_invoice_early_pay, the same for every role, and no old "Discount earned" line', async () => {
    installFromMock({ invoice_items: [ONE_LINE], invoices: { discount_earned_cents: 2474, discount_date: '2099-12-11' } });
    mockRpc.mockResolvedValue({ data: [{ offer_cents: 2474, discount_date: '2099-12-11', taken_cents: 0, taken_on: null }], error: null });
    const data = await buildInvoicePdfDataFromRow(listRow(chem));
    expect(mockRpc).toHaveBeenCalledWith('get_invoice_early_pay', { p_invoice_ids: ['inv-1'] });
    expect(data.early_pay_note).toBe('Early-pay discount: $24.74 if paid in full by 12/11/2099 (pay $1,212.26).');
    expect(data.discount_earned_cents).toBe(0);
  });

  it('prints no offer the database has ruled out, and reads one passed on the row itself (Sol H6, LOW 28)', async () => {
    installFromMock({ invoice_items: [ONE_LINE], invoices: {} });
    mockRpc.mockResolvedValue({ data: [{ offer_cents: 2474, discount_date: '2099-12-11', taken_cents: 0, taken_on: null, blocked: 'write_off' }], error: null });
    const data = await buildInvoicePdfDataFromRow(listRow({ ...chem, discount_earned_cents: 2474 }));
    expect(mockRpc).toHaveBeenCalledWith('get_invoice_early_pay', { p_invoice_ids: ['inv-1'] });
    expect(data.early_pay_note).toBeNull();
  });

  it('prints the discount taken as its own row', async () => {
    installFromMock({ invoice_items: [ONE_LINE], invoices: { discount_earned_cents: 2474, discount_date: '2026-12-11' } });
    mockRpc.mockResolvedValue({ data: [{ offer_cents: 2474, discount_date: '2026-12-11', taken_cents: 2474, taken_on: '2026-12-09' }], error: null });
    const data = await buildInvoicePdfDataFromRow(listRow({ ...chem, paid_amount_cents: 121226, write_off_cents: 2474, balance_cents: 0 }));
    expect(data.early_pay_row).toEqual({ label: 'Early-pay discount (paid 12/9, by 12/11)', cents: 2474 });
    expect(data.early_pay_note).toBeNull();
  });

  it('refuses to print on a failed read, prints no line before the migration, and skips the read with no offer or write-off', async () => {
    installFromMock({ invoice_items: [ONE_LINE], invoices: { discount_earned_cents: 2474, discount_date: '2026-12-11' } });
    mockRpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'boom' } });
    await expect(buildInvoicePdfDataFromRow(listRow(chem))).rejects.toBeInstanceOf(InvoiceDetailsUnavailableError);
    mockRpc.mockResolvedValue({ data: null, error: { code: 'PGRST202', message: 'not found' } });
    const missing = await buildInvoicePdfDataFromRow(listRow(chem));
    expect(missing.early_pay_note).toBeNull();
    // Without the M5 read (not applied or rolled back) the stored offer prints its pre-M5 line (Sol MED 13).
    expect(missing.discount_earned_cents).toBe(2474);
    mockRpc.mockClear();
    installFromMock({ invoice_items: [ONE_LINE], invoices: {} });
    await buildInvoicePdfDataFromRow(listRow(chem));
    expect(mockRpc).not.toHaveBeenCalled();
  });
});
