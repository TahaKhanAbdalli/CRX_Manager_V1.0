/**
 * statementPdf.ts — generates CRX-branded Customer Statement PDFs
 *
 * Two modes:
 *   1. Summary — compact transaction list with aging (one line per invoice)
 *   2. Detailed — full product tables, shares, finance charges per invoice (Chem-Man style)
 *
 * Both modes include a tear-off remittance stub on the final page.
 *
 * Sprint 12: Invoice & Statement PDF Redesign
 */

import type {
  DetailedStatementData,
  DetailedStatementTransaction,
  StatementOptions,
  InvoiceShare,
} from '../types';
import { CRX_GREEN, CHARCOAL, GRAY, LIGHT_BG, RED, TABLE_HEADER_BG, ALT_ROW_BG, type JsPDFWithAutoTable } from './pdfTheme';
import type { autoTable as autoTableFn } from 'jspdf-autotable';
import {
  companyTaglineHeader,
  COMPANY_REMIT_ADDRESS,
  COMPANY_LEGAL_NAME,
  COMPANY_PHONE,
  COMPANY_WEBSITE,
  fitCompanyNameFont,
} from './companyInfo';
import { loadCompanyInfoForPdf } from './companyInfoForPdf';
import { formatCents as fmt, formatExactCents } from './money';

// Prepayment and amount due are formatted from exact integer cents (no floating-point division).
const exactMoney = (cents: number): string => formatExactCents(BigInt(cents));
import { getStatementAccountPosition } from './statementBalance';
import { AR_AGING_LABELS } from './arAging';



// ── Helpers ──────────────────────────────────────────────────────────────


const fmtNum = (n: number, decimals = 4) =>
  new Intl.NumberFormat('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals }).format(n);

const fmtDate = (d: string) =>
  new Date(d + 'T00:00:00').toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' });

const ACCOUNT_POSITION_BLOCK_HEIGHT = 64;
const PREPAY_LINE_HEIGHT = 14;
const FOOTER_SAFE_BOTTOM_OFFSET = 32;

function reserveAccountPositionSpace(
  doc: JsPDFWithAutoTable,
  currentY: number,
  margin: number,
  pageH: number,
  hasPrepay: boolean,
): number {
  const blockHeight = ACCOUNT_POSITION_BLOCK_HEIGHT + (hasPrepay ? PREPAY_LINE_HEIGHT : 0);
  if (currentY + blockHeight <= pageH - FOOTER_SAFE_BOTTOM_OFFSET) {
    return currentY;
  }

  doc.addPage();
  return margin;
}

// ── Main Generator ──────────────────────────────────────────────────────

/** Wrapped customer lines and the grey box height. The farm name takes at most 3 lines; the billing address keeps every
 *  wrapped line and the box grows to hold it, so nothing is cut. */
function customerBlockLayout(doc: JsPDFWithAutoTable, c: DetailedStatementData['customer'], minBoxH: number) {
  const allFarmLines = doc.splitTextToSize(c.farm_name.toUpperCase(), 300) as string[];
  const farmLines = allFarmLines.slice(0, 3);
  // A longer name is cut visibly, never silently (the remittance stub still prints it whole).
  if (allFarmLines.length > 3) farmLines[2] = `${farmLines[2].replace(/\s*\S{0,3}$/, '')}...`;
  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  const addrLines = c.billing_address ? (doc.splitTextToSize(c.billing_address, 300) as string[]) : [];
  const cityLine = [c.city, c.state, c.zip].filter(Boolean).join(', ');
  const leftBottom = 46 + (farmLines.length - 1) * 14 + (c.contact_name ? 12 : 0) + 12 * addrLines.length + (cityLine ? 12 : 0) + 6;
  return { farmLines, addrLines, cityLine, boxH: Math.max(minBoxH, leftBottom) };
}

export async function generateStatementPdf(
  data: DetailedStatementData,
  options?: StatementOptions,
) {
  const { default: jsPDF } = await import('jspdf');
  const { default: autoTable } = await import('jspdf-autotable');
  const company = await loadCompanyInfoForPdf();

  const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'letter' }) as unknown as JsPDFWithAutoTable;
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const margin = 40;
  const mode = options?.mode ?? data.mode ?? 'summary';
  const showShares = options?.show_shares ?? true;
  const asOfDate = options?.as_of_date ?? data.as_of_date;
  const { grossOpenInvoiceCents, openCreditCents, availablePrepayCents, netAccountPositionCents } =
    getStatementAccountPosition(data);

  let y = 0;

  // ── Page footer callback ───────────────────────────────────────────
  const drawPageFooter = () => {
    try {
      const pageNum = doc.getCurrentPageInfo().pageNumber;
      const footerY = pageH - 20;
      doc.setDrawColor(200, 200, 200);
      doc.line(margin, footerY - 6, pageW - margin, footerY - 6);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7);
      doc.setTextColor(160, 160, 160);
      doc.text(
        `${COMPANY_LEGAL_NAME}  •  Statement generated ${new Date().toLocaleDateString()}  •  Page ${pageNum}`,
        pageW / 2,
        footerY,
        { align: 'center' },
      );
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('statementPdf: drawPageFooter failed', e);
    }
  };

  // ── Header Bar ─────────────────────────────────────────────────────
  const drawHeader = () => {
    doc.setFillColor(...CRX_GREEN);
    doc.rect(0, 0, pageW, 70, 'F');
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(255, 255, 255);
    fitCompanyNameFont(doc, company.name.toUpperCase(), pageW - margin * 2 - 200, 22);
    doc.text(company.name.toUpperCase(), margin, 35);
    doc.setFontSize(10);
    doc.setFont('helvetica', 'normal');
    // Two lines fill the 70pt green bar; more would spill into the page body.
    doc.text(doc.splitTextToSize(companyTaglineHeader(company), pageW - margin * 2 - 170).slice(0, 2), margin, 53);

    // Statement label (right)
    doc.setFontSize(14);
    doc.setFont('helvetica', 'bold');
    const label = mode === 'detailed' ? 'DETAILED STATEMENT' : 'STATEMENT OF ACCOUNT';
    doc.text(label, pageW - margin, 28, { align: 'right' });
    doc.setFontSize(10);
    doc.setFont('helvetica', 'normal');
    doc.text(`As of ${fmtDate(asOfDate)}`, pageW - margin, 48, { align: 'right' });
  };

  drawHeader();
  y = 90;

  // ── Customer Info + Balance Box ────────────────────────────────────
  const c = data.customer;
  const { farmLines, addrLines, cityLine, boxH } = customerBlockLayout(doc, c, availablePrepayCents > 0 ? 127 : 112);
  doc.setFillColor(...LIGHT_BG);
  doc.roundedRect(margin, y, pageW - margin * 2, boxH, 4, 4, 'F');

  // Left: Customer address
  doc.setFontSize(8);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(...GRAY);
  doc.text('CUSTOMER', margin + 12, y + 16);
  doc.setFontSize(12);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(...CHARCOAL);
  doc.text(farmLines, margin + 12, y + 33);
  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(...GRAY);

  let addrY = y + 46 + (farmLines.length - 1) * 14;
  if (c.contact_name) {
    doc.text(`Attn: ${c.contact_name}`, margin + 12, addrY);
    addrY += 12;
  }
  if (addrLines.length) {
    doc.text(addrLines, margin + 12, addrY);
    addrY += 12 * addrLines.length;
  }
  if (cityLine) {
    doc.text(cityLine, margin + 12, addrY);
  }

  // Right side: Account info + Balance
  const rightX = pageW - margin - 12;
  doc.setFontSize(8);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(...GRAY);
  if (c.account_number) {
    doc.text(`ACCT #: ${c.account_number}`, rightX, y + 16, { align: 'right' });
  }
  if (c.payment_terms) {
    doc.text(`TERMS: ${c.payment_terms}`, rightX, y + 28, { align: 'right' });
  }

  // Gross invoices and separate credit position (gross AR stays intact by design).
  doc.setFontSize(8);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(...GRAY);
  doc.text('GROSS OPEN INVOICES', rightX, y + 42, { align: 'right' });
  doc.setFontSize(18);
  doc.setFont('helvetica', 'bold');
  const balColor = grossOpenInvoiceCents > 0 ? RED : CRX_GREEN;
  doc.setTextColor(...balColor);
  doc.text(fmt(grossOpenInvoiceCents), rightX, y + 60, { align: 'right' });
  doc.setFontSize(8);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(...GRAY);
  doc.text(`${data.transactions.length} open invoice(s)`, rightX, y + 74, { align: 'right' });
  doc.text(`Unapplied credits: ${fmt(openCreditCents)}`, rightX, y + 89, { align: 'right' });
  let netLineY = y + 104;
  if (availablePrepayCents > 0) {
    doc.text(`Available prepayment: ${exactMoney(availablePrepayCents)}`, rightX, netLineY, { align: 'right' });
    netLineY += 15;
  }
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(...CHARCOAL);
  doc.text(`Net account position: ${exactMoney(netAccountPositionCents)}`, rightX, netLineY, { align: 'right' });

  y += boxH + 15;

  // ── Aging Summary Bar ──────────────────────────────────────────────
  const aging = data.aging;
  const agingW = (pageW - margin * 2) / 5;
  const agingH = 36;

  doc.setFillColor(...TABLE_HEADER_BG);
  doc.rect(margin, y, pageW - margin * 2, agingH, 'F');

  const agingBuckets = [
    { label: AR_AGING_LABELS.current, cents: aging.current_cents },
    { label: AR_AGING_LABELS.days30, cents: aging.days_30_cents },
    { label: AR_AGING_LABELS.days60, cents: aging.days_60_cents },
    { label: AR_AGING_LABELS.days90, cents: aging.days_90_cents },
    { label: AR_AGING_LABELS.over120, cents: aging.over_120_cents },
  ];

  agingBuckets.forEach((bucket, i) => {
    const cx = margin + agingW * i + agingW / 2;
    doc.setFontSize(7);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(...GRAY);
    doc.text(bucket.label, cx, y + 13, { align: 'center' });
    doc.setFontSize(10);
    doc.setFont('helvetica', 'bold');
    const bucketColor = bucket.cents > 0 ? CHARCOAL : GRAY;
    doc.setTextColor(...bucketColor);
    doc.text(fmt(bucket.cents), cx, y + 27, { align: 'center' });

    // Vertical separator (except last)
    if (i < agingBuckets.length - 1) {
      doc.setDrawColor(210, 210, 210);
      doc.line(margin + agingW * (i + 1), y + 6, margin + agingW * (i + 1), y + agingH - 6);
    }
  });

  y += agingH + 15;

  // ── Transaction Section ────────────────────────────────────────────
  if (mode === 'summary') {
    y = drawSummaryTransactions(doc, data, y, margin, pageW, pageH, autoTable);
  } else {
    y = drawDetailedTransactions(doc, data, y, margin, pageW, pageH, showShares, autoTable);
  }

  // ── Remittance Stub (on last page) ─────────────────────────────────
  drawRemittanceStub(doc, data, margin, pageW, pageH, asOfDate, y);

  // One footer per page, drawn once every page exists. Drawing it per table
  // chunk as well stacked duplicate footers (to-do 9.7).
  for (let page = 1; page <= doc.getNumberOfPages(); page++) {
    doc.setPage(page);
    drawPageFooter();
  }

  return doc;
}

// ── Summary Mode ─────────────────────────────────────────────────────────

function drawSummaryTransactions(
  doc: JsPDFWithAutoTable,
  data: DetailedStatementData,
  startY: number,
  margin: number,
  pageW: number,
  pageH: number,
  autoTable: typeof autoTableFn,
): number {
  let y = startY;

  doc.setFontSize(9);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(...CHARCOAL);
  doc.text('TRANSACTION SUMMARY', margin, y);
  y += 12;

  const rows = data.transactions.map((tx) => {
    // Short description: "Corn - 91.90 ac - Pole Field"
    const desc = buildShortDescription(tx);
    return [
      tx.invoice_number,
      fmtDate(tx.invoice_date),
      desc,
      `${tx.days_aged}`,
      fmt(tx.balance_cents),
    ];
  });

  autoTable(doc, {
    startY: y,
    margin: { left: margin, right: margin },
    head: [['Transaction #', 'Date', 'Description', 'Days', 'Amount']],
    body: rows,
    theme: 'plain',
    styles: { fontSize: 8.5, cellPadding: 5, textColor: CHARCOAL },
    headStyles: {
      fillColor: TABLE_HEADER_BG,
      textColor: CHARCOAL,
      fontStyle: 'bold',
      fontSize: 8,
    },
    columnStyles: {
      0: { cellWidth: 85, fontStyle: 'bold' },
      1: { cellWidth: 70 },
      2: { cellWidth: 'auto' },
      3: { halign: 'center', cellWidth: 40 },
      4: { halign: 'right', fontStyle: 'bold', cellWidth: 80 },
    },
    alternateRowStyles: { fillColor: ALT_ROW_BG },
  });

  y = doc.lastAutoTable.finalY + 10;

  // Keep the complete account-position block above the footer. autoTable can
  // finish close enough to the page bottom that drawing these rows in place
  // would overlap the footer or put the net position off-page.
  // Account position summary: gross invoices remain separate from credits.
  const { grossOpenInvoiceCents, openCreditCents, availablePrepayCents, netAccountPositionCents } =
    getStatementAccountPosition(data);
  y = reserveAccountPositionSpace(doc, y, margin, pageH, availablePrepayCents > 0);
  doc.setDrawColor(200, 200, 200);
  doc.line(pageW - margin - 200, y, pageW - margin, y);
  y += 14;
  doc.setFontSize(9);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(...CHARCOAL);
  doc.text('Gross Open Invoices:', pageW - margin - 200, y);
  doc.text(fmt(grossOpenInvoiceCents), pageW - margin, y, { align: 'right' });
  y += 14;
  doc.setFont('helvetica', 'normal');
  doc.text('Unapplied Credits:', pageW - margin - 200, y);
  doc.text(fmt(openCreditCents), pageW - margin, y, { align: 'right' });
  if (availablePrepayCents > 0) {
    y += 14;
    doc.text('Available Prepayment:', pageW - margin - 200, y);
    doc.text(exactMoney(availablePrepayCents), pageW - margin, y, { align: 'right' });
  }
  y += 16;
  doc.setFontSize(11);
  doc.setFont('helvetica', 'bold');
  doc.text('Net Account Position:', pageW - margin - 200, y);
  doc.text(exactMoney(netAccountPositionCents), pageW - margin, y, { align: 'right' });

  return y + 20;
}

// ── Detailed Mode ────────────────────────────────────────────────────────

function drawDetailedTransactions(
  doc: JsPDFWithAutoTable,
  data: DetailedStatementData,
  startY: number,
  margin: number,
  pageW: number,
  pageH: number,
  showShares: boolean,
  autoTable: typeof autoTableFn,
): number {
  let y = startY;
  // Lines drawn after a product table can otherwise land on the page footer.
  const ensureRoomAboveFooter = (height: number) => {
    if (height > 0 && y + height > pageH - FOOTER_SAFE_BOTTOM_OFFSET) {
      doc.addPage();
      y = margin;
    }
  };

  doc.setFontSize(9);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(...CHARCOAL);
  doc.text('DETAILED TRANSACTIONS', margin, y);
  y += 14;

  for (let i = 0; i < data.transactions.length; i++) {
    const tx = data.transactions[i];

    // Check page space — need at least ~180pt for a transaction header + small table
    if (y + 180 > pageH - 100) {
      doc.addPage();
      y = margin;
    }

    // ── Transaction header row ────────────────────────────────────
    doc.setFillColor(...TABLE_HEADER_BG);
    doc.rect(margin, y, pageW - margin * 2, 20, 'F');

    doc.setFontSize(9);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(...CHARCOAL);
    doc.text(tx.invoice_number, margin + 6, y + 14);
    doc.setFont('helvetica', 'normal');
    doc.text(fmtDate(tx.invoice_date), margin + 100, y + 14);

    // Description
    const desc = buildShortDescription(tx);
    doc.text(desc, margin + 180, y + 14);

    // Days aged + amount (right side)
    doc.setFont('helvetica', 'normal');
    doc.text(`${tx.days_aged} days`, pageW - margin - 100, y + 14, { align: 'right' });
    doc.setFont('helvetica', 'bold');
    doc.text(fmt(tx.balance_cents), pageW - margin - 6, y + 14, { align: 'right' });

    y += 26;

    // ── Grower line ───────────────────────────────────────────────
    if (tx.grower_names && tx.grower_names.length > 0) {
      doc.setFontSize(8);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(...GRAY);
      const growerLine = tx.grower_names.map(n => `Grower: ${n}`).join('    ');
      doc.text(growerLine, margin + 10, y);
      y += 12;
    }

    // ── Product detail table (based on invoice type) ─────────────
    if (tx.items && tx.items.length > 0) {
      if (tx.invoice_type === 'field_application') {
        y = drawFieldApplicationItems(doc, tx, y, margin, pageW, autoTable);
      } else if (tx.invoice_type === 'chemical_sale') {
        y = drawChemicalSaleItems(doc, tx, y, margin, pageW, autoTable);
      } else {
        y = drawMiscItems(doc, tx, y, margin, pageW, autoTable);
      }
    }

    // ── Price per acre ────────────────────────────────────────────
    if (tx.price_per_acre && tx.price_per_acre > 0 && tx.invoice_type === 'field_application') {
      ensureRoomAboveFooter(12);
      doc.setFontSize(8);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(...GRAY);
      doc.text(`Price per acre: $${fmtNum(tx.price_per_acre, 2)}`, margin + 10, y);
      y += 12;
    }

    // ── Shares table ──────────────────────────────────────────────
    if (showShares && tx.shares && tx.shares.length > 1) {
      if (y + 60 > pageH - 100) {
        doc.addPage();
        y = margin;
      }

      const hasPerAcrePricing = tx.shares.some((s: InvoiceShare) => s.price_per_acre_cents != null);
      autoTable(doc, {
        startY: y,
        margin: { left: margin + (hasPerAcrePricing ? 120 : 180), right: margin },
        head: [hasPerAcrePricing
          ? ['', '$/Acre', 'Shares', 'Acres', 'Total']
          : ['', 'Shares', 'Acres', 'Total']],
        body: tx.shares.map((s: InvoiceShare) => {
          const name = s.pricing_note
            ? `${s.customer_name}\n${s.pricing_note}`
            : s.customer_name;
          return hasPerAcrePricing
            ? [
                name,
                s.price_per_acre_cents != null ? fmt(s.price_per_acre_cents) : '',
                `${fmtNum(s.split_percentage, 2)}%`,
                s.acres != null ? fmtNum(s.acres, 2) : '',
                fmt(s.amount_cents),
              ]
            : [
                name,
                `${fmtNum(s.split_percentage, 2)}%`,
                s.acres != null ? fmtNum(s.acres, 2) : '',
                fmt(s.amount_cents),
              ];
        }),
        theme: 'plain',
        styles: { fontSize: 7.5, cellPadding: 2, textColor: CHARCOAL },
        headStyles: { fillColor: [248, 248, 248], textColor: GRAY, fontStyle: 'bold', fontSize: 7 },
        columnStyles: hasPerAcrePricing
          ? {
              0: { cellWidth: 'auto' },
              1: { halign: 'right', cellWidth: 40 },
              2: { halign: 'right', cellWidth: 40 },
              3: { halign: 'right', cellWidth: 40 },
              4: { halign: 'right', fontStyle: 'bold', cellWidth: 55 },
            }
          : {
              0: { cellWidth: 'auto' },
              1: { halign: 'right', cellWidth: 50 },
              2: { halign: 'right', cellWidth: 50 },
              3: { halign: 'right', fontStyle: 'bold', cellWidth: 60 },
            },
      });
      y = doc.lastAutoTable.finalY + 4;
    }

    // ── Finance charges ───────────────────────────────────────────
    const showNetDue = tx.net_due_cents > 0 && (tx.finance_charge_cents > 0 || (tx.shares && tx.shares.length > 1));
    // Keep Finance Charges and Net Due together on one page.
    ensureRoomAboveFooter((tx.finance_charge_cents > 0 ? 12 : 0) + (showNetDue ? 14 : 0));
    if (tx.finance_charge_cents > 0) {
      doc.setFontSize(8);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(...CHARCOAL);
      doc.text('FIN', margin + 10, y);
      doc.text('Finance Charges', margin + 50, y);
      doc.text(fmt(tx.finance_charge_cents), pageW - margin - 10, y, { align: 'right' });
      y += 12;
    }

    // ── Net Due line ──────────────────────────────────────────────
    if (showNetDue) {
      doc.setFontSize(8.5);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(...CHARCOAL);
      doc.text(`Net Due (${tx.invoice_number}):`, margin + 50, y);
      doc.text(fmt(tx.net_due_cents), pageW - margin - 10, y, { align: 'right' });
      y += 14;
    }

    // ── Separator between transactions ────────────────────────────
    if (i < data.transactions.length - 1) {
      y += 4;
      doc.setDrawColor(220, 220, 220);
      doc.setLineDashPattern([3, 2], 0);
      doc.line(margin, y, pageW - margin, y);
      doc.setLineDashPattern([], 0);
      y += 10;
    }
  }

  // ── Account Position ───────────────────────────────────────────
  const { grossOpenInvoiceCents, openCreditCents, availablePrepayCents, netAccountPositionCents } =
    getStatementAccountPosition(data);
  y += 10;
  y = reserveAccountPositionSpace(doc, y, margin, pageH, availablePrepayCents > 0);
  doc.setDrawColor(200, 200, 200);
  doc.line(pageW - margin - 220, y, pageW - margin, y);
  y += 14;
  doc.setFontSize(9);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(...CHARCOAL);
  doc.text('Gross Open Invoices:', pageW - margin - 220, y);
  doc.text(fmt(grossOpenInvoiceCents), pageW - margin, y, { align: 'right' });
  y += 14;
  doc.setFont('helvetica', 'normal');
  doc.text('Unapplied Credits:', pageW - margin - 220, y);
  doc.text(fmt(openCreditCents), pageW - margin, y, { align: 'right' });
  if (availablePrepayCents > 0) {
    y += 14;
    doc.text('Available Prepayment:', pageW - margin - 220, y);
    doc.text(exactMoney(availablePrepayCents), pageW - margin, y, { align: 'right' });
  }
  y += 16;
  doc.setFontSize(12);
  doc.setFont('helvetica', 'bold');
  doc.text('Net Account Position:', pageW - margin - 220, y);
  const totalColor = netAccountPositionCents > 0 ? RED : CRX_GREEN;
  doc.setTextColor(...totalColor);
  doc.text(exactMoney(netAccountPositionCents), pageW - margin, y, { align: 'right' });

  return y + 20;
}

// ── Embedded Product Tables for Detailed Mode ────────────────────────────

function drawFieldApplicationItems(
  doc: JsPDFWithAutoTable,
  tx: DetailedStatementTransaction,
  startY: number,
  margin: number,
  pageW: number,
  autoTable: typeof autoTableFn,
): number {
  const indent = margin + 10;

  const head = [['Product', 'EPA Reg', 'Rate/Acre', 'Total Applied', 'GL/LB', 'Unit Price', 'Total']];

  const rows = tx.items.map((item) => {
    const rateStr = item.rate_per_acre != null
      ? `${fmtNum(item.rate_per_acre, 4)} ${item.rate_unit || ''}`
      : '';

    const totalApplied = item.total_applied != null
      ? `${fmtNum(item.total_applied, item.total_applied === Math.round(item.total_applied) ? 2 : 4)} ${item.total_applied_unit || ''}`
      : item.is_application_fee
        ? `${fmtNum(item.quantity, 2)} AC`
        : '';

    const glLb = item.total_applied_gl_lb != null
      ? `${fmtNum(item.total_applied_gl_lb, 4)} ${item.gl_lb_unit || ''}`
      : '';

    const unitPrice = item.is_application_fee
      ? `${fmtNum(item.unit_price_cents / 100, 2)} /AC`
      : `${fmtNum(item.unit_price_cents / 100, 2)} /${item.unit_size || item.gl_lb_unit || ''}`; // per the line's own (sold) unit

    return [
      item.product_name,
      item.epa_registration || '',
      rateStr,
      totalApplied,
      glLb,
      unitPrice,
      fmt(item.total_cost_cents),
    ];
  });

  autoTable(doc, {
    startY: startY,
    margin: { left: indent, right: margin },
    head,
    body: rows,
    theme: 'plain',
    styles: { fontSize: 7.5, cellPadding: 3, textColor: CHARCOAL },
    headStyles: {
      fillColor: [248, 248, 248],
      textColor: GRAY,
      fontStyle: 'bold',
      fontSize: 7,
    },
    columnStyles: {
      0: { cellWidth: 'auto' },
      1: { cellWidth: 50, fontSize: 7 },
      2: { halign: 'right', cellWidth: 60 },
      3: { halign: 'right', cellWidth: 62 },
      4: { halign: 'right', cellWidth: 58 },
      5: { halign: 'right', cellWidth: 55 },
      6: { halign: 'right', fontStyle: 'bold', cellWidth: 55 },
    },
    alternateRowStyles: { fillColor: ALT_ROW_BG },
  });

  return doc.lastAutoTable.finalY + 4;
}

function drawChemicalSaleItems(
  doc: JsPDFWithAutoTable,
  tx: DetailedStatementTransaction,
  startY: number,
  margin: number,
  pageW: number,
  autoTable: typeof autoTableFn,
): number {
  const indent = margin + 10;

  const head = [['Chemical', 'EPA Reg', 'Quantity', 'Cost', 'Total']];

  const rows = tx.items.map((item) => {
    const qtyStr = `${fmtNum(item.quantity, 2)} ${item.unit_size || item.rate_unit || ''}`;
    const costStr = fmt(item.unit_price_cents);

    return [
      item.product_name,
      item.epa_registration || '',
      qtyStr,
      costStr,
      fmt(item.total_cost_cents),
    ];
  });

  autoTable(doc, {
    startY: startY,
    margin: { left: indent, right: margin },
    head,
    body: rows,
    theme: 'plain',
    styles: { fontSize: 7.5, cellPadding: 3, textColor: CHARCOAL },
    headStyles: {
      fillColor: [248, 248, 248],
      textColor: GRAY,
      fontStyle: 'bold',
      fontSize: 7,
    },
    columnStyles: {
      0: { cellWidth: 'auto' },
      1: { cellWidth: 55, fontSize: 7 },
      2: { halign: 'right', cellWidth: 70 },
      3: { halign: 'right', cellWidth: 70 },
      4: { halign: 'right', fontStyle: 'bold', cellWidth: 65 },
    },
    alternateRowStyles: { fillColor: ALT_ROW_BG },
  });

  return doc.lastAutoTable.finalY + 4;
}

function drawMiscItems(
  doc: JsPDFWithAutoTable,
  tx: DetailedStatementTransaction,
  startY: number,
  margin: number,
  pageW: number,
  autoTable: typeof autoTableFn,
): number {
  const indent = margin + 10;

  autoTable(doc, {
    startY: startY,
    margin: { left: indent, right: margin },
    head: [['Description', 'Amount']],
    body: tx.items.map(item => [
      item.product_name,
      fmt(item.total_cost_cents),
    ]),
    theme: 'plain',
    styles: { fontSize: 8, cellPadding: 3, textColor: CHARCOAL },
    headStyles: { fillColor: [248, 248, 248], textColor: GRAY, fontStyle: 'bold', fontSize: 7 },
    columnStyles: {
      0: { cellWidth: 'auto' },
      1: { halign: 'right', fontStyle: 'bold', cellWidth: 80 },
    },
  });

  return doc.lastAutoTable.finalY + 4;
}

// ── Remittance Stub ──────────────────────────────────────────────────────

function drawRemittanceStub(
  doc: JsPDFWithAutoTable,
  data: DetailedStatementData,
  margin: number,
  pageW: number,
  pageH: number,
  asOfDate: string,
  currentY: number,
) {
  // No try/catch: a failure printing the stub's prepayment or net figure must abort the PDF, never print a partial stub.
  const c = data.customer;
  const aging = data.aging;
  const { grossOpenInvoiceCents, openCreditCents, availablePrepayCents, netAccountPositionCents } =
    getStatementAccountPosition(data);
  doc.setFontSize(8);
  doc.setFont('helvetica', 'bold');
  const accountNameLines = doc.splitTextToSize(c.farm_name, 190) as string[];
  const accountNameExtraHeight = Math.max(0, accountNameLines.length - 1) * 10;
  const stubH = 160 + accountNameExtraHeight;
  let stubY = pageH - stubH - 15;

  // Check if we need space — the stub needs a 160pt base plus any wrapped
  // account-name height. If the transaction content would reach that zone, push the
  // stub onto a fresh page so the tear-off block never overprints the last
  // rows. stubY recomputes to the same bottom-of-page position on the new
  // (empty) page. (Audit M2 + P2-B/C, 2026-05-30.)
  if (currentY > stubY - 15) {
    doc.addPage();
    stubY = pageH - stubH - 15;
  }

  // Dotted tear-off line
  doc.setDrawColor(150, 150, 150);
  doc.setLineDashPattern([4, 3], 0);
  doc.line(margin, stubY, pageW - margin, stubY);
  doc.setLineDashPattern([], 0);

  // ASCII cut marker renders reliably in the built-in PDF font.
  doc.setFontSize(6);
  doc.setTextColor(150, 150, 150);
  doc.text('CUT HERE', margin, stubY - 3);

  const sy = stubY + 16;

  // Left: Remit-to address
  doc.setFontSize(8);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(...GRAY);
  doc.text(
    netAccountPositionCents > 0
      ? 'PLEASE MAIL WITH PAYMENT TO:'
      : 'CONTACT CROP RX BEFORE PAYMENT:',
    margin,
    sy,
  );
  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(...CHARCOAL);
  const contactLines =
    netAccountPositionCents > 0
      ? COMPANY_REMIT_ADDRESS.split('\n')
      : [`Phone: ${COMPANY_PHONE}`, `Website: ${COMPANY_WEBSITE}`];
  contactLines.forEach((line, i) => {
    doc.text(line, margin, sy + 14 + i * 12);
  });

  // Center: Aging boxes
  const agingStartX = margin + 200;
  const boxW = 68;
  const boxH2 = 40;

  doc.setFontSize(7);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(...GRAY);
  doc.text('AGING SUMMARY', agingStartX, sy);

  const agingItems = [
    { label: AR_AGING_LABELS.days30, cents: aging.days_30_cents },
    { label: AR_AGING_LABELS.days60, cents: aging.days_60_cents },
    { label: AR_AGING_LABELS.days90, cents: aging.days_90_cents },
    { label: AR_AGING_LABELS.over120, cents: aging.over_120_cents },
  ];

  agingItems.forEach((item, i) => {
    const bx = agingStartX + i * (boxW + 4);
    doc.setDrawColor(200, 200, 200);
    doc.rect(bx, sy + 8, boxW, boxH2);

    doc.setFontSize(7);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(...GRAY);
    doc.text(item.label, bx + boxW / 2, sy + 20, { align: 'center' });

    doc.setFontSize(9);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(...CHARCOAL);
    doc.text(fmt(item.cents), bx + boxW / 2, sy + 35, { align: 'center' });
  });

  // Lower rows: account and balance details. Keep these below the aging boxes
  // (which end at sy + 48) so none of the customer/remittance text overlaps
  // their borders or amounts.
  const accountY = sy + 66;

  doc.setFontSize(8);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(...GRAY);
  doc.text('Acct Name:', margin, accountY);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(...CHARCOAL);
  const accountNameText = accountNameLines.length > 1 ? accountNameLines : accountNameLines[0] || '';
  doc.text(accountNameText, margin + 60, accountY);

  doc.setFont('helvetica', 'normal');
  doc.setTextColor(...GRAY);
  doc.text('Acct Nbr:', margin + 275, accountY);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(...CHARCOAL);
  const accountNumber = doc.splitTextToSize(c.account_number || '', 70)[0] || '';
  doc.text(accountNumber, margin + 325, accountY);

  doc.setFont('helvetica', 'normal');
  doc.setTextColor(...GRAY);
  doc.text('Stmt Date:', margin + 405, accountY);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(...CHARCOAL);
  doc.text(fmtDate(asOfDate), margin + 455, accountY);

  const balanceY = accountY + 18 + accountNameExtraHeight;
  const hasPrepay = availablePrepayCents > 0;
  const money = [fmt(grossOpenInvoiceCents), fmt(openCreditCents), exactMoney(availablePrepayCents), exactMoney(netAccountPositionCents)];
  // Four figures share one row only while every value is short; a long value moves the prepayment
  // and net position to a second row so nothing overprints.
  const twoRows = hasPrepay && money.some((m) => m.length > 9);
  const label = (text: string, x: number, yy: number) => {
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(...GRAY);
    doc.text(text, x, yy);
  };
  const figure = (text: string, x: number, yy: number, color: readonly [number, number, number] = CHARCOAL) => {
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(...color);
    doc.text(text, x, yy);
  };
  const grossColor = grossOpenInvoiceCents > 0 ? RED : CRX_GREEN;
  let lastRowY = balanceY;
  label('Gross open:', margin, balanceY);
  figure(money[0], margin + 65, balanceY, grossColor);
  label('Credits:', margin + (hasPrepay && !twoRows ? 108 : 180), balanceY);
  figure(money[1], margin + (hasPrepay && !twoRows ? 146 : 225), balanceY);
  if (!hasPrepay) {
    label('Net account position:', margin + 320, balanceY);
    figure(money[3], margin + 415, balanceY);
  } else if (!twoRows) {
    label('Available prepayment:', margin + 198, balanceY);
    figure(money[2], margin + 290, balanceY);
    label('Net account position:', margin + 342, balanceY);
    figure(money[3], margin + 434, balanceY);
  } else {
    lastRowY = balanceY + 12;
    label('Available prepayment:', margin, lastRowY);
    figure(money[2], margin + 92, lastRowY);
    label('Net account position:', margin + 250, lastRowY);
    figure(money[3], margin + 342, lastRowY);
  }

  // Payment line, or a credit-covered-account instruction that cannot be
  // mistaken for a remittance request. Placed below the last balance row.
  const payY = Math.max(sy + 108 + accountNameExtraHeight, lastRowY + 16);
  doc.setFontSize(10);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(...CHARCOAL);
  if (netAccountPositionCents > 0) {
    doc.text('Amount Paid  $', margin, payY);
    doc.setDrawColor(...CHARCOAL);
    doc.line(margin + 80, payY, pageW - margin, payY);
  } else {
    doc.setFontSize(8);
    doc.text(hasPrepay ? 'Credits and prepayment cover open invoices.' : 'Credits cover open invoices.', margin, payY);
    doc.setFont('helvetica', 'normal');
    doc.text('Call before sending payment.', margin, payY + 12);
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────

function buildShortDescription(tx: DetailedStatementTransaction): string {
  if (tx.invoice_type === 'field_application') {
    const parts = [
      tx.crop_type,
      tx.total_acres ? `${fmtNum(tx.total_acres, 2)} ac` : null,
      tx.field_names?.join(', '),
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(' - ') : tx.description || '';
  }
  if (tx.invoice_type === 'chemical_sale') {
    return tx.description || 'Chemical Sale';
  }
  if (tx.invoice_type === 'opening_balance') return tx.description || 'Opening balance';
  return tx.description || 'Misc Charge';
}

// ── Download ─────────────────────────────────────────────────────────────

export async function downloadStatementPdf(
  data: DetailedStatementData,
  options?: StatementOptions,
) {
  const doc = await generateStatementPdf(data, options);
  const filename = `statement_${data.customer.farm_name.replace(/[^a-zA-Z0-9]/g, '_')}_${data.as_of_date}.pdf`;
  doc.save(filename);
}

// ── Batch Statements ─────────────────────────────────────────────────────

export async function downloadBatchStatements(
  statements: DetailedStatementData[],
  options?: StatementOptions,
) {
  // Generate each statement as a separate PDF download
  for (const stmt of statements) {
    await downloadStatementPdf(stmt, options);
    // Small delay between downloads to prevent browser blocking
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}
