/**
 * receivingPdf.ts — generates professional Crop RX receiving receipt PDFs
 * Sprint 19: Receiving System Enhancement
 */
// jsPDF and autoTable are dynamically imported inside each function
// to keep them out of the main bundle (~500KB each)
import { CRX_GREEN, CHARCOAL, GRAY, RED, AMBER, type JsPDFWithAutoTable } from './pdfTheme';
import type { autoTable as autoTableFn } from 'jspdf-autotable';
import type { CellHookData } from 'jspdf-autotable';
import { companyFooterThanks, fitCompanyNameFont, type CompanyInfo } from './companyInfo';
import { loadCompanyInfoForPdf } from './companyInfoForPdf';
import { exactDecimalSum } from './chemCalculator';



export interface PdfReceivingItem {
  product_name: string;
  quantity_received: number;
  condition: string;
  lot_number?: string;
  /** Unit stored on the PO line. Kept exactly as entered. */
  unit_size?: string;
  stock_unit?: string;
  legacy_unit_label?: string;
  notes?: string;
}

export interface PdfReceivingData {
  po_number: string;
  vendor: string;
  received_at: string;
  received_by_name: string;
  storage_location: string;
  items: PdfReceivingItem[];
}

const fmt = (n: number) => Number.isFinite(n) ? n.toLocaleString(undefined, { maximumFractionDigits: 20 }) : 'Check quantities';

const conditionLabel = (c: string) =>
  c.replace(/_/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());

const conditionColor = (c: string): [number, number, number] => {
  if (c === 'good') return CRX_GREEN;
  if (c === 'damaged' || c === 'wrong_product') return RED;
  return AMBER;
};

function receiptUnits(item: PdfReceivingItem) {
  return [
    item.unit_size?.trim() ? `PO: ${item.unit_size.trim()}` : 'PO: (missing)',
    item.stock_unit?.trim() ? `Stock: ${item.stock_unit.trim()}`
      : item.legacy_unit_label?.trim() ? `Stock unit unverified (legacy label: ${item.legacy_unit_label.trim()})`
        : 'Stock unit unavailable',
    !item.unit_size?.trim() ? 'PO unit missing; check supplier document'
      : item.stock_unit?.trim() && item.unit_size.trim().toLowerCase() !== item.stock_unit.trim().toLowerCase()
        ? 'Check units; no conversion applied'
        : !item.stock_unit?.trim() && item.legacy_unit_label?.trim() ? 'No conversion applied'
          : null,
  ].filter(Boolean).join('\n');
}

function receiptSummary(items: PdfReceivingItem[]) {
  // Condition summary
  const conditionCounts: Record<string, number> = {};
  for (const item of items) {
    conditionCounts[item.condition] = (conditionCounts[item.condition] || 0) + 1;
  }
  const totalsByUnit = new Map<string, { label: string; product: string; quantity: number }>();
  let unverifiedUnitLines = 0;
  for (const item of items) {
    const poUnit = item.unit_size?.trim();
    const stockUnit = item.stock_unit?.trim();
    const label = poUnit || stockUnit;
    if (!label) {
      unverifiedUnitLines++;
      continue;
    }
    const keyUnit = stockUnit && poUnit?.toLowerCase() === stockUnit.toLowerCase() ? stockUnit : label;
    const key = poUnit
      ? `po:${poUnit.toLowerCase()}:${item.product_name.toLowerCase()}`
      : `stock:${stockUnit?.toLowerCase()}:${item.product_name.toLowerCase()}`;
    const total = totalsByUnit.get(key);
    if (total) {
      const sum = exactDecimalSum([total.quantity, item.quantity_received]);
      total.quantity = sum ? Number(`${sum.coefficient}e-${sum.scale}`) : NaN;
    }
    else totalsByUnit.set(key, { label: poUnit ? keyUnit : `Stock ${keyUnit}`, product: item.product_name, quantity: item.quantity_received });
  }

  return { conditionCounts, totalsByUnit, unverifiedUnitLines };
}

function renderReceivingPage(
  doc: JsPDFWithAutoTable,
  company: CompanyInfo,
  data: PdfReceivingData,
  autoTable: typeof autoTableFn
) {
  const pageW = doc.internal.pageSize.getWidth();
  const margin = 40;
  let y = 40;

  // Header
  doc.setFillColor(...CRX_GREEN);
  doc.rect(0, 0, pageW, 65, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(20);
  doc.setTextColor(255, 255, 255);
  fitCompanyNameFont(doc, company.name.toUpperCase(), pageW - margin * 2 - 200, 20);
  doc.text(company.name.toUpperCase(), margin, 32);
  doc.setFontSize(10);
  doc.setFont('helvetica', 'normal');
  doc.text('RECEIVING RECEIPT', margin, 50);
  doc.setFontSize(14);
  doc.setFont('helvetica', 'bold');
  doc.text(data.po_number, pageW - margin, 35, { align: 'right' });
  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  doc.text(`Vendor: ${data.vendor}`, pageW - margin, 50, { align: 'right' });

  y = 85;

  // Info grid
  const colW = (pageW - margin * 2) / 2;
  const infoLeft = [
    ['Vendor', data.vendor],
    ['Received By', data.received_by_name],
    ['Storage Location', data.storage_location],
  ];
  const received = new Date(data.received_at + (data.received_at.includes('T') ? '' : 'T00:00:00'));
  const infoRight = [
    ['PO Number', data.po_number],
    ['Date Received', received.toLocaleDateString()],
    ['Time', received.toLocaleTimeString()],
  ];

  doc.setFontSize(9);
  for (let i = 0; i < infoLeft.length; i++) {
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(...CHARCOAL);
    doc.text(infoLeft[i][0].toUpperCase(), margin, y);
    doc.text(infoRight[i][0].toUpperCase(), margin + colW, y);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(...GRAY);
    doc.text(infoLeft[i][1], margin, y + 14);
    doc.text(infoRight[i][1], margin + colW, y + 14);
    y += 30;
  }

  y += 10;

  // Items table
  const head = [['Product', 'Qty Received', 'Condition', 'Lot #', 'Units']];
  const rows = data.items.map((item) => [
    item.product_name,
    fmt(item.quantity_received),
    conditionLabel(item.condition),
    item.lot_number || '-',
    receiptUnits(item),
  ]);

  autoTable(doc, {
    startY: y,
    margin: { left: margin, right: margin, top: 55, bottom: 55 },
    head,
    body: rows,
    theme: 'plain',
    styles: { fontSize: 10, cellPadding: 6, textColor: CHARCOAL },
    headStyles: { fillColor: [240, 240, 240], textColor: CHARCOAL, fontStyle: 'bold' },
    didParseCell: (hookData: CellHookData) => {
      try {
        // Color the condition column
        if (hookData.section === 'body' && hookData.column.index === 2) {
          const condition = data.items[hookData.row.index]?.condition ?? 'good';
          hookData.cell.styles.textColor = conditionColor(condition);
          hookData.cell.styles.fontStyle = 'bold';
        }
      } catch (e) {
        // eslint-disable-next-line no-console
        console.error('receivingPdf: didParseCell failed', e);
      }
    },
  });

  y = doc.lastAutoTable.finalY + 20;
  const ensurePageSpace = (height: number) => {
    if (y + height > doc.internal.pageSize.getHeight() - 55) {
      doc.addPage();
      y = 60;
    }
  };

  // Item notes section
  const itemsWithNotes = data.items.filter((item) => item.notes);
  if (itemsWithNotes.length > 0) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);
    doc.setTextColor(...CHARCOAL);
    ensurePageSpace(38);
    doc.text('ITEM NOTES', margin, y);
    y += 14;

    doc.setFont('helvetica', 'normal');
    doc.setTextColor(...GRAY);
    for (const item of itemsWithNotes) {
      doc.setFont('helvetica', 'bold');
      for (const label of doc.splitTextToSize(`${item.product_name}:`, pageW - margin * 2)) {
        ensurePageSpace(24);
        doc.text(label, margin, y);
        y += 12;
      }
      doc.setFont('helvetica', 'normal');
      for (const line of doc.splitTextToSize(item.notes!, pageW - margin * 2 - 10)) {
        ensurePageSpace(12);
        doc.text(line, margin + 10, y);
        y += 12;
      }
      y += 6;
    }
    y += 10;
  }

  const { conditionCounts, totalsByUnit, unverifiedUnitLines } = receiptSummary(data.items);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.setTextColor(...CHARCOAL);
  ensurePageSpace(42);
  doc.text('SUMMARY', margin, y);
  y += 16;

  doc.setFont('helvetica', 'normal');
  doc.setTextColor(...GRAY);
  ensurePageSpace(14);
  doc.text(`Total Items: ${data.items.length}`, margin, y);
  for (const { label, product, quantity } of totalsByUnit.values()) {
    const lines = doc.splitTextToSize(
      `Total Quantity (${label}${product ? `, ${product}` : ''}): ${fmt(quantity)}`,
      pageW - margin * 2 - 150,
    ) as string[];
    ensurePageSpace(lines.length * 12);
    doc.text(lines, margin + 150, y);
    y += lines.length * 12;
  }
  if (unverifiedUnitLines) {
    const lines = doc.splitTextToSize(
      `Quantities not totalled for ${unverifiedUnitLines} line${unverifiedUnitLines === 1 ? '' : 's'} with unverified units`,
      pageW - margin * 2 - 150,
    ) as string[];
    ensurePageSpace(lines.length * 12);
    doc.text(lines, margin + 150, y);
    y += lines.length * 12;
  }
  if (!totalsByUnit.size && !unverifiedUnitLines) {
    ensurePageSpace(14);
    doc.text('Total Quantity: 0', margin + 150, y);
    y += 14;
  }

  for (const [cond, count] of Object.entries(conditionCounts)) {
    ensurePageSpace(12);
    doc.setTextColor(...conditionColor(cond));
    doc.text(`${conditionLabel(cond)}: ${count} item${count !== 1 ? 's' : ''}`, margin, y);
    y += 12;
  }

  // Signature line
  y += 30;
  ensurePageSpace(45);
  doc.setDrawColor(180, 180, 180);
  doc.line(margin, y, margin + 250, y);
  doc.setFontSize(8);
  doc.setTextColor(160, 160, 160);
  doc.text('Received By Signature', margin, y + 14);

  doc.line(pageW - margin - 150, y, pageW - margin, y);
  doc.text('Date', pageW - margin - 150, y + 14);

  const footerY = doc.internal.pageSize.getHeight() - 30;
  const pages = doc.getNumberOfPages();
  for (let page = 1; page <= pages; page++) {
    doc.setPage(page);
    if (page > 1) {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(10);
      doc.setTextColor(...CHARCOAL);
      doc.text(`Receiving receipt · ${data.po_number} · Page ${page} of ${pages}`, margin, 26);
      doc.setFontSize(8);
      doc.setFont('helvetica', 'normal');
      doc.text(received.toLocaleString(), margin, 39);
    }
    doc.setFont('helvetica', 'normal');
    doc.setDrawColor(200, 200, 200);
    doc.line(margin, footerY - 10, pageW - margin, footerY - 10);
    doc.setFontSize(7);
    doc.setTextColor(160, 160, 160);
    doc.text(
      doc.splitTextToSize(companyFooterThanks(company), pageW - margin * 2).slice(0, 2),
      pageW / 2,
      footerY,
      { align: 'center' },
    );
  }
}

export async function generateReceivingPdf(data: PdfReceivingData) {
  const { default: jsPDF } = await import('jspdf');
  const { default: autoTable } = await import('jspdf-autotable');
  const company = await loadCompanyInfoForPdf();

  const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'letter' }) as unknown as JsPDFWithAutoTable;
  renderReceivingPage(doc, company, data, autoTable);
  return doc;
}

export async function downloadReceivingPdf(data: PdfReceivingData) {
  const doc = await generateReceivingPdf(data);
  doc.save(`${data.po_number}_receiving_receipt.pdf`);
}
