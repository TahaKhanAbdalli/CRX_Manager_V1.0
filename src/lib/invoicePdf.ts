/**
 * invoicePdf.ts — CRX-branded Invoice PDFs for the app: Print, Old Print, batch print.
 * Uses jsPDF + jspdf-autotable (dynamically imported to keep out of the main bundle).
 *
 * The data reads and the current layout live in the Edge Functions' shared folder
 * (supabase/functions/_shared/pdf/invoicePdf.ts), so send-email draws an emailed
 * invoice with the same code (KNOWN_ISSUES KI-98). This file adds the browser parts:
 * the app's Supabase client, the "Old Print" layout, downloads and batch printing.
 *
 * Sprint 12: Invoice & Statement PDF Redesign
 */

import { supabase } from './db';
import { Sentry } from './sentry';
import { COMPANY_LEGAL_NAME, companyTaglineHeader, DEFAULT_COMPANY_INFO, fitCompanyNameFont } from './companyInfo';
import { loadCompanyInfoForPdf } from './companyInfoForPdf';
import { formatCents as fmt } from './money';
import type jsPDF from 'jspdf';
import { generatedDateLabel, type JsPDFWithAutoTable } from '../../supabase/functions/_shared/pdf/theme.ts';
import {
  buildDiluentLine,
  buildInvoicePdfDataFromRow as buildSharedInvoicePdfDataFromRow,
  centsPerAcre,
  deriveFieldAppAppliedAcres as deriveSharedFieldAppAppliedAcres,
  discountOffered,
  drawInvoicePdf,
  drawRemittanceStub,
  dueLabel,
  fmtDate,
  fmtNum,
  InvoiceLinesUnavailableError,
  isFuelSurchargeLine,
  loadEarlyPayForPdf as loadSharedEarlyPayForPdf,
  loadInvoicePdfData as loadSharedInvoicePdfData,
  readablePayerPages as readableSharedPayerPages,
  owesNow,
  paidInFullOn,
  productCellText,
  STUB_HEIGHT,
  type BillSplitPayer,
  type InvoicePdfData,
  type InvoicePrintOptions,
  type InvoiceRowForPdf,
} from '../../supabase/functions/_shared/pdf/invoicePdf.ts';
import { invoiceActivityLog, loadInvoiceActivity as loadSharedInvoiceActivity } from '../../supabase/functions/_shared/pdf/invoiceActivity.ts';
import { invoiceLineEpaText } from '../../supabase/functions/_shared/brandNotes.ts';

export {
  assertInvoiceLinesLoaded,
  groupReturnCreditDisplayItems,
  InvoiceDetailsUnavailableError,
  isBillSplitInvoice,
  readsBillSplitPayers,
  loadBillSplitPayers,
  InvoiceLinesUnavailableError,
  isFuelSurchargeLine,
  mapInvoicePdfItem,
  type BillSplitPayer,
  type InvoicePdfData,
  type InvoicePdfItem,
  type InvoicePdfShare,
} from '../../supabase/functions/_shared/pdf/invoicePdf.ts';

/** M10: the ledger rows behind an invoice's payment totals, for its Activity Log (see the shared module). */
export function loadInvoiceActivity(invoiceId: string, invoiceType: string | null | undefined) {
  return loadSharedInvoiceActivity(supabase, invoiceId, invoiceType);
}

/** M5's early-pay row and note for a list print, as email reads them (see the shared module). */
export function loadEarlyPayForPdf(inv: Parameters<typeof loadSharedEarlyPayForPdf>[1], offerCents: number) {
  return loadSharedEarlyPayForPdf(supabase, inv, offerCents);
}

/** M10 pick 3: the payers whose invoice this user may open, each a page of a one-page-per-payer print. */
export function readablePayerPages(payers: BillSplitPayer[]): Promise<BillSplitPayer[]> {
  return readableSharedPayerPages(supabase, payers);
}

/** Applied acres for a field-application invoice's diluent total (see the shared module). */
export function deriveFieldAppAppliedAcres(
  invoiceId: string,
  invoiceGroupId: string | null | undefined,
): Promise<number | null> {
  return deriveSharedFieldAppAppliedAcres(supabase, invoiceId, invoiceGroupId);
}

/**
 * Build a complete InvoicePdfData from a list row by fetching the line items,
 * shares, and customer billing fields (see the shared module).
 */
export function buildInvoicePdfDataFromRow(
  inv: InvoiceRowForPdf,
  options?: InvoicePrintOptions,
): Promise<InvoicePdfData> {
  return buildSharedInvoicePdfDataFromRow(supabase, inv, options);
}

/** `into`: a document already holding other invoices (one page per payer, M10); this one starts on a new page. */
export async function generateInvoicePdf(data: InvoicePdfData, into?: JsPDFWithAutoTable): Promise<JsPDFWithAutoTable> {
  if (!data.company) data = { ...data, company: await loadCompanyInfoForPdf() };
  // Printed two-sided, an invoice added to a file must start on a sheet front, never on the back of another payer's
  // page (Sol r2 HIGH): after an odd page count, a blank back first.
  if (into && into.getNumberOfPages() % 2 === 1) into.addPage();
  // Field-app parity #30: route to the legacy ("Old Print") layout when asked.
  // Both formats consume the SAME InvoicePdfData, so the money lines are
  // identical — no recompute, Total/Payments/Prepay/Total due reconcile.
  if (data.options?.format === 'legacy') {
    return generateLegacyInvoicePdf(data, into);
  }
  const { default: jsPDF } = await import('jspdf');
  const { default: autoTable } = await import('jspdf-autotable');
  return drawInvoicePdf({ jsPDF, autoTable }, data, into);
}

/**
 * M10: every payer's own invoice of a Bill Split in one file, each starting on its own page, for printing and
 * mailing (Taha, pick 5: email still sends one payer's own invoice). The pages are the payers' saved invoices, each
 * with its own quantities and money (pick 1); the caller passes only the payers this user may open (pick 3).
 */
export async function downloadInvoicePdfPages(list: InvoicePdfData[]): Promise<void> {
  if (list.length === 0) throw new Error('No invoices to print');
  // One Settings read for the pages that lack it, so one file never mixes letterheads (Sol r2 LOW).
  const company = list.every((d) => d.company) ? undefined : await loadCompanyInfoForPdf();
  let doc: JsPDFWithAutoTable | undefined;
  for (const data of list) doc = await generateInvoicePdf({ ...data, company: data.company ?? company }, doc);
  doc!.save(list.length === 1 ? `${list[0].invoice_number}.pdf` : `${list[0].invoice_number} (${list.length} invoices).pdf`);
}

/** The emailed invoice's data for any invoice by id (shared loadInvoicePdfData), for the other payers' pages. */
export function loadInvoicePdfDataById(invoiceId: string): Promise<InvoicePdfData> {
  return loadSharedInvoicePdfData(supabase, invoiceId);
}

const BATCH_PDF_CONCURRENCY = 5;

/**
 * Build PDF data for a batch print. An invoice whose lines could not be read is skipped,
 * reported to Sentry and named in `skipped`, so the rest still print. Any other error
 * fails the whole batch, and so does a batch where every invoice was skipped.
 */
export async function buildBatchInvoicePdfData<R extends { invoice_number: string }>(
  rows: R[],
  build: (row: R) => Promise<InvoicePdfData>,
): Promise<{ list: InvoicePdfData[]; skipped: string[] }> {
  const buildOrSkip = async (row: R): Promise<InvoicePdfData | null> => {
    try {
      return await build(row);
    } catch (err) {
      if (!(err instanceof InvoiceLinesUnavailableError)) throw err;
      Sentry.captureException(err, { level: 'warning', extra: { invoice_number: row.invoice_number, context: 'batch_invoice_pdf_skip' } });
      return null;
    }
  };
  // A few invoices at a time, so a large selection does not fire every read at once.
  const results: Array<InvoicePdfData | null> = [];
  for (let i = 0; i < rows.length; i += BATCH_PDF_CONCURRENCY) {
    results.push(...await Promise.all(rows.slice(i, i + BATCH_PDF_CONCURRENCY).map(buildOrSkip)));
  }
  const list = results.filter((d): d is InvoicePdfData => d !== null);
  const skipped = rows.filter((_, i) => results[i] === null).map((r) => r.invoice_number);
  if (list.length === 0 && skipped.length > 0) {
    throw new Error(`Could not load the invoice lines for ${listInvoiceNumbers(skipped)}, so no PDF was made. Please try again.`);
  }
  return { list, skipped };
}

/** Invoice numbers for a toast: the first five, then a count, so a large batch stays readable. */
function listInvoiceNumbers(numbers: string[]): string {
  if (numbers.length <= 5) return numbers.join(', ');
  return `${numbers.slice(0, 5).join(', ')} and ${numbers.length - 5} more`;
}

/**
 * The toast for a finished batch print: success, or a warning naming the invoices that were
 * skipped (lines not loaded) or whose PDF failed to build. `printed` counts only real downloads.
 */
export function batchInvoicePrintToast(
  printed: number,
  skipped: string[],
  failed: string[] = [],
): { type: 'success' | 'warning'; message: string } {
  if (skipped.length === 0 && failed.length === 0) return { type: 'success', message: `Printed ${printed} invoice(s)` };
  const parts = [`Printed ${printed} invoice(s).`];
  if (skipped.length > 0) parts.push(`Skipped ${listInvoiceNumbers(skipped)}: the invoice lines could not be loaded.`);
  if (failed.length > 0) parts.push(`Could not make the PDF for ${listInvoiceNumbers(failed)}.`);
  parts.push('Please print those again.');
  return { type: 'warning', message: parts.join(' ') };
}

// ── Legacy "Old Print" generator (field-app parity #30) ──────────────────────
// ChemMan offers a second print layout ("Old Print" / "Old Print All") that
// some growers still expect: a denser, monochrome, typewriter-style sheet with
// a plain text header (no green band), a compact line table, a grower-share
// block, and the same money totals. It is deliberately PLAIN — no brand colors,
// no rounded info boxes — so it photocopies / faxes cleanly like the old system.
//
// Money discipline: this consumes the SAME InvoicePdfData as the current format.
// It NEVER recomputes a total; the printed Total, line extended, Payments,
// Prepay, and Balance Due all come straight from the data object, so a legacy
// print of a posted invoice WITH a payment reconciles exactly (Total − Payments
// − Prepay = Balance Due), and a split's per-customer rows sum to the whole.
async function generateLegacyInvoicePdf(data: InvoicePdfData, into?: JsPDFWithAutoTable): Promise<JsPDFWithAutoTable> {
  const { default: jsPDF } = await import('jspdf');
  const { default: autoTable } = await import('jspdf-autotable');
  const { deriveSplitRef } = await import('../components/field-app/customerSplit');

  const doc = into ?? new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'letter' }) as JsPDFWithAutoTable;
  if (into) into.addPage();
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const margin = 48;
  const opts = data.options ?? { show_shares: true, show_price_per_acre: true, show_epa_registration: true };
  const company = data.company ?? DEFAULT_COMPANY_INFO;
  const isFieldApp = data.invoice_type === 'field_application';

  const black: [number, number, number] = [0, 0, 0];

  const drawLegacyFooter = () => {
    try {
      const footerY = pageH - 24;
      doc.setFontSize(7);
      doc.setFont('courier', 'normal');
      doc.setTextColor(120, 120, 120);
      doc.text(
        // The invoice number on every sheet, so a sheet of a combined file goes to the right payer (M10 Sol HIGH).
        [data.invoice_number, COMPANY_LEGAL_NAME, company.email, '(Old Print format)', `Generated ${generatedDateLabel()}`].filter(Boolean).join('   '),
        pageW / 2,
        footerY,
        { align: 'center' },
      );
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('invoicePdf: drawLegacyFooter failed', e);
    }
  };

  let y = margin;

  // ── Plain text header (no color band) ──────────────────────────────
  doc.setFont('courier', 'bold');
  doc.setTextColor(...black);
  fitCompanyNameFont(doc, company.name.toUpperCase(), pageW - margin * 2 - 110, 13);
  doc.text(company.name.toUpperCase(), margin, y);
  doc.setFont('courier', 'normal');
  doc.setFontSize(8);
  // A long Settings address wraps instead of running under the invoice number.
  doc.text(doc.splitTextToSize(companyTaglineHeader(company), pageW - margin * 2 - 100), margin, y + 13);

  doc.setFont('courier', 'bold');
  doc.setFontSize(11);
  doc.text('INVOICE', pageW - margin, y, { align: 'right' });
  doc.setFont('courier', 'normal');
  doc.setFontSize(9);
  doc.text(`No. ${data.invoice_number}`, pageW - margin, y + 13, { align: 'right' });
  doc.text(`Date: ${fmtDate(data.invoice_date)}`, pageW - margin, y + 25, { align: 'right' });
  if (data.status) {
    doc.text(`Status: ${data.status.toUpperCase()}`, pageW - margin, y + 37, { align: 'right' });
  }

  y += 30;
  // Rule under the header
  doc.setDrawColor(...black);
  doc.setLineWidth(0.8);
  doc.line(margin, y, pageW - margin, y);
  y += 16;

  // ── Bill-to + meta (two columns, plain text) ───────────────────────
  doc.setFont('courier', 'bold');
  doc.setFontSize(8);
  doc.text('BILL TO:', margin, y);
  doc.setFont('courier', 'normal');
  doc.setFontSize(9);
  let billY = y + 12;
  doc.text(data.customer_name.toUpperCase(), margin, billY);
  billY += 11;
  if (data.customer_address) { doc.text(data.customer_address, margin, billY); billY += 11; }
  const cityLine = [data.customer_city, data.customer_state, data.customer_zip].filter(Boolean).join(', ');
  if (cityLine) { doc.text(cityLine, margin, billY); billY += 11; }

  // Right meta column
  const metaX = pageW - margin - 170;
  let metaY = y;
  doc.setFontSize(8);
  const metaLine = (label: string, value: string) => {
    doc.setFont('courier', 'bold');
    doc.text(label, metaX, metaY);
    doc.setFont('courier', 'normal');
    doc.text(value, metaX + 70, metaY);
    metaY += 11;
  };
  if (data.account_number) metaLine('Account:', data.account_number);
  if (data.salesman_name) metaLine('Salesman:', data.salesman_name);
  if (data.purchase_order_ref) metaLine('PO Ref:', data.purchase_order_ref);
  metaLine('Due Date:', data.due_date ? fmtDate(data.due_date) : 'On receipt');
  if (data.payment_terms) metaLine('Terms:', data.payment_terms);

  y = Math.max(billY, metaY) + 8;

  // ── Field-application context line ─────────────────────────────────
  if (isFieldApp && (data.crop_type || data.total_acres || data.field_names?.length)) {
    doc.setFont('courier', 'normal');
    doc.setFontSize(9);
    doc.setTextColor(...black);
    const descParts = [
      data.crop_type,
      data.total_acres ? `${fmtNum(data.total_acres, 2)} ac` : null,
      data.field_names?.join(', '),
    ].filter(Boolean);
    const descLines = doc.splitTextToSize(descParts.join(' - '), pageW - margin * 2);
    doc.text(descLines, margin, y);
    y += descLines.length * 11 + 2;
  }

  // ── Diluent / carrier-water line (#2) ──────────────────────────────
  // Rate per acre + computed total (rate x applied acres). Omitted entirely when
  // no rate is recorded — never a phantom 0. A QUANTITY (gallons), never money.
  if (isFieldApp && data.diluent_gpa != null) {
    const diluentLine = buildDiluentLine(data.diluent_gpa, data.total_acres);
    if (diluentLine) {
      doc.setFont('courier', 'normal');
      doc.setFontSize(9);
      doc.setTextColor(...black);
      doc.text(diluentLine, margin, y);
      y += 11 + 2;
    }
  }

  // Header notes: Chem Man's Comment (M10)
  if (data.header_notes) {
    doc.setFont('courier', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(80, 80, 80);
    const noteLines = doc.splitTextToSize(`Comment: ${data.header_notes}`, pageW - margin * 2);
    doc.text(noteLines, margin, y);
    y += noteLines.length * 10 + 4;
  }

  // ── Line-item table (compact monochrome grid) ──────────────────────
  const showEpa = opts.show_epa_registration;
  let head: string[][];
  let body: string[][];

  if (isFieldApp) {
    head = showEpa
      ? [['Product', 'EPA Reg', 'Rate/Ac', 'Total Applied', 'Unit Price', 'Amount']]
      : [['Product', 'Rate/Ac', 'Total Applied', 'Unit Price', 'Amount']];
    body = data.items.map((item) => {
      const isFuel = isFuelSurchargeLine(item);
      const rateStr = isFuel
        ? ''
        : item.rate_per_acre != null
          ? `${fmtNum(item.rate_per_acre, 4)} ${item.rate_unit || item.unit_size || ''}`.trim()
          : '';
      const totalApplied = isFuel
        ? ''
        : item.total_applied != null
          ? `${fmtNum(item.total_applied, item.total_applied === Math.round(item.total_applied) ? 2 : 4)} ${item.total_applied_unit || ''}`.trim()
          : item.is_application_fee
            ? `${fmtNum(item.quantity, 2)} AC`
            : '';
      const unitPrice = isFuel
        ? fmtNum(item.unit_price_cents / 100, 2)
        : item.is_application_fee
          ? `${fmtNum(item.unit_price_cents / 100, 2)}/AC`
          : `${fmtNum(item.unit_price_cents / 100, 2)} ${item.unit_size || item.gl_lb_unit || ''}`.trim(); // the price is per the line's own (sold) unit
      const product = productCellText(item, data);
      return showEpa
        ? [product, invoiceLineEpaText(item.brand_lines, item.epa_registration), rateStr, totalApplied, unitPrice, fmt(item.extended_cents)]
        : [product, rateStr, totalApplied, unitPrice, fmt(item.extended_cents)];
    });
  } else {
    // Chemical-sale / misc legacy: Qty | Description | Unit | Amount
    head = [['Qty', 'Description', 'Unit Price', 'Amount']];
    body = data.items.map((item) => [
      fmtNum(item.quantity, 2),
      productCellText(item, data),
      fmt(item.unit_price_cents),
      fmt(item.extended_cents),
    ]);
  }

  autoTable(doc, {
    startY: y,
    margin: { left: margin, right: margin },
    head,
    body,
    theme: 'grid',
    styles: { font: 'courier', fontSize: 8, cellPadding: 3, textColor: black, lineColor: [120, 120, 120], lineWidth: 0.4 },
    headStyles: { fillColor: [255, 255, 255], textColor: black, fontStyle: 'bold', fontSize: 8, lineColor: black, lineWidth: 0.6 },
    columnStyles: isFieldApp
      ? (showEpa
        ? { 0: { cellWidth: 'auto' }, 1: { cellWidth: 56 }, 2: { halign: 'right', cellWidth: 58 }, 3: { halign: 'right', cellWidth: 78 }, 4: { halign: 'right', cellWidth: 62 }, 5: { halign: 'right', cellWidth: 62, fontStyle: 'bold' } }
        : { 0: { cellWidth: 'auto' }, 1: { halign: 'right', cellWidth: 64 }, 2: { halign: 'right', cellWidth: 84 }, 3: { halign: 'right', cellWidth: 66 }, 4: { halign: 'right', cellWidth: 66, fontStyle: 'bold' } })
      : { 0: { cellWidth: 50, halign: 'right' }, 1: { cellWidth: 'auto' }, 2: { halign: 'right', cellWidth: 80 }, 3: { halign: 'right', cellWidth: 80, fontStyle: 'bold' } },
    didDrawPage: drawLegacyFooter,
  });

  y = doc.lastAutoTable.finalY + 8;

  // ── Price per acre (field-app, plain) ──────────────────────────────
  if (isFieldApp && opts.show_price_per_acre && data.total_acres && data.total_acres > 0) {
    const pricePerAcreCents = centsPerAcre(data.total_amount_cents, data.total_acres);
    doc.setFont('courier', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(...black);
    if (pricePerAcreCents !== null) doc.text(`Price per acre: ${fmt(pricePerAcreCents)}`, margin, y);
    y += 14;
  }

  // ── Grower shares block (uses deriveSplitRef for the <base>-NNN label) ──
  if (opts.show_shares && data.shares && data.shares.length > 1) {
    const base = data.job_number || data.invoice_number;
    const hasPerAcre = data.shares.some((s) => s.price_per_acre_cents != null);
    // With no acres anywhere, drop the empty column and say Customer (Chem Man's word), which fits a Bill Split
    // payer (a landlord isn't a grower) and a legacy grower split alike.
    const hasAcres = data.shares.some((s) => s.acres != null);
    const shareHead = hasPerAcre
      ? [['Ref', 'Grower', '$/Acre', 'Share', 'Acres', 'Amount']]
      : hasAcres ? [['Ref', 'Grower', 'Share', 'Acres', 'Amount']] : [['Ref', 'Customer', 'Share', 'Amount']];
    const shareBody = data.shares.map((s, idx) => {
      const ref = s.invoice_number || deriveSplitRef(base, idx, true);
      const name = s.pricing_note ? `${s.customer_name} (${s.pricing_note})` : s.customer_name;
      return hasPerAcre
        ? [ref, name, s.price_per_acre_cents != null ? fmt(s.price_per_acre_cents) : '', `${fmtNum(s.split_percentage, 2)}%`, s.acres != null ? fmtNum(s.acres, 2) : '', fmt(s.amount_cents)]
        : hasAcres
          ? [ref, name, `${fmtNum(s.split_percentage, 2)}%`, s.acres != null ? fmtNum(s.acres, 2) : '', fmt(s.amount_cents)]
          : [ref, name, `${fmtNum(s.split_percentage, 2)}%`, fmt(s.amount_cents)];
    });
    autoTable(doc, {
      startY: y,
      margin: { left: margin, right: margin },
      head: shareHead,
      body: shareBody,
      theme: 'grid',
      styles: { font: 'courier', fontSize: 7.5, cellPadding: 2.5, textColor: black, lineColor: [150, 150, 150], lineWidth: 0.4 },
      headStyles: { fillColor: [255, 255, 255], textColor: black, fontStyle: 'bold', fontSize: 7.5, lineColor: black, lineWidth: 0.6 },
      columnStyles: hasPerAcre
        ? { 0: { cellWidth: 62 }, 1: { cellWidth: 'auto' }, 2: { halign: 'right', cellWidth: 52 }, 3: { halign: 'right', cellWidth: 46 }, 4: { halign: 'right', cellWidth: 46 }, 5: { halign: 'right', cellWidth: 60, fontStyle: 'bold' } }
        : hasAcres
          ? { 0: { cellWidth: 62 }, 1: { cellWidth: 'auto' }, 2: { halign: 'right', cellWidth: 52 }, 3: { halign: 'right', cellWidth: 52 }, 4: { halign: 'right', cellWidth: 62, fontStyle: 'bold' } }
          : { 0: { cellWidth: 62 }, 1: { cellWidth: 'auto' }, 2: { halign: 'right', cellWidth: 52 }, 3: { halign: 'right', cellWidth: 62, fontStyle: 'bold' } },
      didDrawPage: drawLegacyFooter,
    });
    y = doc.lastAutoTable.finalY + 8;
  }

  // ── Totals block (right-aligned, plain) ────────────────────────────
  if (y + 90 > pageH - 48) { doc.addPage(); y = margin; }

  const labelX = pageW - margin - 150;
  const valX = pageW - margin;
  doc.setFont('courier', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(...black);

  const totalRow = (label: string, value: string, bold = false) => {
    doc.setFont('courier', bold ? 'bold' : 'normal');
    doc.text(label, labelX, y);
    doc.text(value, valX, y, { align: 'right' });
    y += 13;
  };

  totalRow('Subtotal:', fmt(data.total_amount_cents));
  if (data.paid_amount_cents > 0) totalRow('Payments:', `-${fmt(data.paid_amount_cents)}`);
  if (data.prepay_applied_cents > 0) totalRow('Prepay Applied:', `-${fmt(data.prepay_applied_cents)}`);
  // Review #1873: the rows add up to BALANCE DUE as invoices.balance_cents does (a credit memo's credit used is +).
  const credit = data.credit_applied_cents ?? 0;
  if (credit > 0) totalRow('Credits Applied:', fmt(data.invoice_type === 'credit_memo' ? credit : -credit));
  // M5: the early-pay discount taken is part of write_off_cents; it prints as its own row.
  const earlyPayCents = data.early_pay_row?.cents ?? 0;
  if (earlyPayCents > 0) totalRow(`${data.early_pay_row?.label}:`, `-${fmt(earlyPayCents)}`);
  if ((data.write_off_cents ?? 0) - earlyPayCents > 0) totalRow('Write-off:', `-${fmt((data.write_off_cents ?? 0) - earlyPayCents)}`);

  doc.setDrawColor(...black);
  doc.setLineWidth(0.6);
  doc.line(labelX, y - 4, valX, y - 4);
  y += 4;
  const dueText = `${dueLabel(data).toUpperCase()}:`;
  totalRow(dueText, fmt(data.balance_cents), true);
  // M5 (chemical sales): the early-pay offer, or that it ended, under BALANCE DUE.
  if (data.early_pay_note) {
    doc.setFont('courier', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(90, 90, 90);
    for (const line of doc.splitTextToSize(data.early_pay_note, valX - labelX) as string[]) {
      doc.text(line, labelX, y);
      y += 11;
    }
    doc.setTextColor(...black);
    doc.setFontSize(9);
  }
  // #33: informational Discount Earned line — recorded/printed, NOT deducted from the
  // balance (so Total due still reconciles to total − payments − prepay − write-off).
  if (discountOffered(data)) {
    doc.setFont('courier', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(90, 90, 90);
    totalRow('Discount Earned (if paid early):', fmt(data.discount_earned_cents ?? 0));
    doc.setTextColor(...black);
    doc.setFontSize(9);
  }
  // ── Invoice Activity Log (M10): the same rows as the current layout, ending at the total due ──
  const activity = invoiceActivityLog(data);
  if (activity.length > 0) {
    y += 8;
    if (y + 60 > pageH - 48) { doc.addPage(); y = margin; }
    doc.setFont('courier', 'bold');
    doc.setFontSize(8);
    doc.setTextColor(...black);
    doc.text('INVOICE ACTIVITY LOG', margin, y);
    y += 4;
    const logBody: Array<Array<string | { content: string; styles: { fontStyle: 'bold' } }>> = activity
      .map((r) => [r.transaction, r.date ? fmtDate(r.date) : '', r.description, fmt(r.amountCents), fmt(r.balanceCents)]);
    logBody.push([dueText.slice(0, -1), '', '', '', fmt(data.balance_cents)].map((content) => ({ content, styles: { fontStyle: 'bold' as const } })));
    autoTable(doc, {
      startY: y,
      margin: { left: margin, right: margin },
      head: [['Transaction', 'Date', 'Description', 'Amount', 'Balance']],
      body: logBody,
      theme: 'grid',
      styles: { font: 'courier', fontSize: 7.5, cellPadding: 2.5, textColor: black, lineColor: [150, 150, 150], lineWidth: 0.4 },
      headStyles: { fillColor: [255, 255, 255], textColor: black, fontStyle: 'bold', fontSize: 7.5, lineColor: black, lineWidth: 0.6 },
      columnStyles: { 0: { cellWidth: 96 }, 1: { cellWidth: 62 }, 2: { cellWidth: 'auto' }, 3: { halign: 'right', cellWidth: 70 }, 4: { halign: 'right', cellWidth: 70, fontStyle: 'bold' } },
      didDrawPage: drawLegacyFooter,
    });
    y = doc.lastAutoTable.finalY + 12;
    const paidOn = paidInFullOn(data);
    if (paidOn) {
      if (y > pageH - 48) { drawLegacyFooter(); doc.addPage(); y = margin; }
      doc.setFont('courier', 'normal');
      doc.setFontSize(8);
      doc.setTextColor(...black);
      doc.text(`PAID IN FULL ON ${fmtDate(paidOn)}. Thank you.`, margin, y);
      y += 12;
    }
  }

  // ── Pay-by line (M10): only while a posted or overdue invoice is owed ──
  if (owesNow(data)) {
    doc.setFont('courier', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(...black);
    const payBy = `${data.due_date ? `PLEASE PAY BY ${fmtDate(data.due_date)}.` : 'PAYMENT IS DUE ON RECEIPT.'} Make checks payable to ${COMPANY_LEGAL_NAME} and write the invoice number on the check.`;
    const payLines = doc.splitTextToSize(payBy, pageW - margin * 2);
    // Never over the footer: a long activity log can end near the foot of the page (Luna r1 L3).
    if (y + (payLines.length - 1) * 10 > pageH - 48) { drawLegacyFooter(); doc.addPage(); y = margin; }
    doc.text(payLines, margin, y);
    y += payLines.length * 10 + 4;
  }

  // ── Footer notes ───────────────────────────────────────────────────
  if (data.footer_notes) {
    y += 6;
    doc.setFont('courier', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(80, 80, 80);
    const lines = doc.splitTextToSize(data.footer_notes, pageW - margin * 2);
    // Never over the footer: the activity log and pay-by line can end near the foot of the page (Sol MED).
    if (y + (lines.length - 1) * 10 > pageH - 48) { drawLegacyFooter(); doc.addPage(); y = margin; }
    doc.text(lines, margin, y);
    y += lines.length * 10;
  }

  // ── Tear-off remittance stub (M10): foot of the last page, only while owed ──
  if (owesNow(data)) {
    const stubTop = pageH - 48 - STUB_HEIGHT;
    if (y + 8 > stubTop) { drawLegacyFooter(); doc.addPage(); }
    drawRemittanceStub(doc, data, 'courier', margin, stubTop);
  }

  drawLegacyFooter();
  return doc;
}

// ── Layout 1: Field Application ──────────────────────────────────────────


export async function downloadInvoicePdf(data: InvoicePdfData) {
  const doc = await generateInvoicePdf(data);
  doc.save(`${data.invoice_number}.pdf`);
}

// ── Batch PDF Generator ──────────────────────────────────────────────────
// Generates each invoice as a separate PDF and downloads them sequentially.
// jsPDF doesn't support page-level merging between documents, so each
// invoice becomes its own file (same approach as batch statements).

// Returns the last document and the invoice numbers whose PDF failed to build, so the
// caller's toast counts only the PDFs that actually downloaded.
export async function generateBatchInvoicePdf(dataList: InvoicePdfData[]): Promise<{ doc: jsPDF; failures: string[] }> {
  if (dataList.length === 0) {
    throw new Error('No invoices to generate');
  }

  // A single invoice still downloads (a batch can drop to one after skipped invoices).
  if (dataList.length === 1) {
    const doc = await generateInvoicePdf(dataList[0]);
    doc.save(`${dataList[0].invoice_number}.pdf`);
    return { doc, failures: [] };
  }

  // Generate each invoice as a separate Blob, then combine into a single
  // download link using a zip-like concatenation of individual PDF saves.
  // Since each invoice can span multiple pages (autoTable paginates), we
  // can't simply addPage() across invoices. Instead, download sequentially
  // but only trigger ONE browser download using the first doc, and append
  // remaining as individual saves with requestAnimationFrame to avoid
  // popup blockers.
  // Use allSettled so one bad invoice doesn't crash the entire batch
  const company = await loadCompanyInfoForPdf();
  const results = await Promise.allSettled(dataList.map((d) => generateInvoicePdf({ ...d, company })));

  const docs: { doc: jsPDF; name: string }[] = [];
  const failures: string[] = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      docs.push({ doc: r.value, name: dataList[i].invoice_number });
    } else {
      failures.push(dataList[i].invoice_number);
    }
  });

  if (docs.length === 0) {
    throw new Error(`All ${failures.length} invoice PDFs failed to generate`);
  }

  // Save first immediately (always allowed by browser)
  docs[0].doc.save(`${docs[0].name}.pdf`);

  // Queue remaining downloads spaced out via rAF to avoid popup blockers.
  // Most browsers allow sequential downloads from user-initiated actions.
  for (let i = 1; i < docs.length; i++) {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        docs[i].doc.save(`${docs[i].name}.pdf`);
        resolve();
      });
    });
  }

  if (failures.length > 0) {
    console.warn(`Batch PDF: ${failures.length} invoice(s) failed:`, failures);
  }

  return { doc: docs[docs.length - 1].doc, failures };
}

