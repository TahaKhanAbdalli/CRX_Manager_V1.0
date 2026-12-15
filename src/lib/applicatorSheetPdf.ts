/**
 * applicatorSheetPdf — the three ChemMan applicator field-sheet PDF layouts
 * (Original / Custom / Enhanced) — field-app parity #9.
 *
 * The applicator field sheet is the paper the crew physically carries to the
 * field. All three formats read the SAME shared `ApplicatorSheetData` (built by
 * applicatorSheetData.ts) so every chemical, rate, acre figure and total matches
 * the job's saved data exactly and the formats never disagree.
 *
 *   • Original  — compact single-job sheet: job #, customer(s)+ID(s), each
 *                 field/location with acres + crop + pest (route order), and the
 *                 chemical list with rate/acre + unit.
 *   • Enhanced  — adds total applied per product with the gallon/lb-equivalent
 *                 conversion, applicator, vehicle, scheduled date, and per-product
 *                 REI (re-entry hours) and PHI (pre-harvest days).
 *   • Custom    — identical data to Enhanced but uses the admin-configured header
 *                 (company name/address/logo), footer text and optional-column
 *                 toggles from app_settings 'applicator_sheet_custom'. Falls back
 *                 to the standard CRX header when nothing is configured.
 *
 * EVERY format ends with blank field-fillable areas for the crew to hand-write
 * as-applied acres and start/end weather (wind dir, wind mph, temp, humidity).
 * No aerial content (no Flights/Starts/airport strips). No pricing/billing — this
 * is a layout-only field document.
 *
 * Follows the dynamic-import + pdfTheme pattern of wpsNoticePdf.ts / reportPdf.ts.
 */
import { CRX_GREEN, CHARCOAL, GRAY, ALT_ROW_BG, type JsPDFWithAutoTable } from './pdfTheme';
import { companyFooterInternal, type CompanyInfo } from './companyInfo';
import { loadCompanyInfoForPdf } from './companyInfoForPdf';
import {
  type ApplicatorSheetData,
  type ApplicatorSheetFormat,
  type ApplicatorSheetCustomConfig,
  type ApplicatorSheetColumns,
  type ApplicatorSheetSafety,
  DEFAULT_SHEET_COLUMNS,
  SHEET_FORMAT_LABELS,
  fieldDirectionsUrl,
  fmtAppliedAmount,
  fmtNum,
} from './applicatorSheetData';
import { formatRatePerAcre } from './chemicalApplicationReportData';

/** Format a YYYY-MM-DD as a local date string (no timezone shift). */
function fmtDate(d: string): string {
  if (!d) return '—';
  return new Date(d + 'T00:00:00').toLocaleDateString();
}

/** Footer rule + company / format line on every page, plus optional custom footer. */
function drawFooter(doc: JsPDFWithAutoTable, margin: number, customFooter: string | null, company: CompanyInfo) {
  const pageW = doc.internal.pageSize.getWidth();
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7);
  doc.setTextColor(160, 160, 160);
  const companyLines = doc.splitTextToSize(companyFooterInternal(company), pageW - margin * 2).slice(0, 2);
  const hasCustom = Boolean(customFooter && customFooter.trim());
  // A wrapped company line plus the custom footer needs one more line of room above the page edge.
  const footerY = doc.internal.pageSize.getHeight() - 30 - (hasCustom && companyLines.length > 1 ? 10 : 0);
  doc.setDrawColor(200, 200, 200);
  doc.line(margin, footerY, pageW - margin, footerY);
  doc.text(companyLines, pageW / 2, footerY + 12, { align: 'center' });
  if (customFooter && hasCustom) {
    doc.text(customFooter.trim(), pageW / 2, footerY + 12 + companyLines.length * 10, { align: 'center' });
  }
}

/** Page-break guard: add a page when the next block won't fit. Returns new y. */
function ensureRoom(doc: JsPDFWithAutoTable, y: number, needed: number, margin: number): number {
  if (y + needed > doc.internal.pageSize.getHeight() - 60) {
    doc.addPage();
    return margin;
  }
  return y;
}

interface SheetTheme {
  /** Header band title line. */
  title: string;
  /** Company name shown in the header. */
  companyName: string;
  /** Company location/address shown under the title. */
  companyAddress: string;
  /** Optional logo data: URL drawn in the header. */
  logoDataUrl: string | null;
  /** Optional footer line. */
  footerText: string | null;
  /** Which OPTIONAL columns to render (Custom only restricts these). */
  columns: ApplicatorSheetColumns;
  /** Enhanced/Custom show totals, conversions, REI/PHI, applicator/vehicle. */
  enhanced: boolean;
  /** Whether to draw the standard or custom company header band. */
  showBanner: boolean;
}

/** Packet-level options selected in the shared print-options dialog. */
export interface ApplicatorSheetPdfOptions {
  includeBillingSplits?: boolean;
  blankSections?: number;
  includePreviousApplications?: boolean;
  showBanner?: boolean;
  /**
   * Print only the map pages (an extra maps print for the crew); no job order.
   * Tank contents always print on the full sheet; there is no option to hide them (Mason, 2026-11-24).
   */
  mapsOnly?: boolean;
}

/** Thrown when a map-only print has no map page to print. */
export const NO_MAP_PAGES_MESSAGE = 'This job has no field maps to print. Draw or import field boundaries first.';

/**
 * Draw one applicator sheet with the given theme. Shared by all three formats so
 * the body layout is identical and only the header/columns differ.
 */
function drawSheet(
  doc: JsPDFWithAutoTable,
  autoTable: typeof import('jspdf-autotable').default,
  data: ApplicatorSheetData,
  theme: SheetTheme,
  options: Required<ApplicatorSheetPdfOptions>,
): void {
  const pageW = doc.internal.pageSize.getWidth();
  const margin = 40;
  let y = margin;

  // ── Header band ────────────────────────────────────────────────────────────
  if (theme.showBanner) {
    doc.setFillColor(...CRX_GREEN);
    doc.rect(0, 0, pageW, 56, 'F');
    let titleX = margin;
    if (theme.logoDataUrl) {
      // Best-effort: a bad/oversized data URL must never break the sheet.
      try {
        doc.addImage(theme.logoDataUrl, 'PNG', margin, 10, 36, 36);
        titleX = margin + 46;
      } catch { /* skip logo, keep generating */ }
    }
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(15);
    doc.setTextColor(255, 255, 255);
    doc.text(theme.title, titleX, 26);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.text(theme.companyName, titleX, 40);
    if (theme.companyAddress) doc.text(theme.companyAddress, titleX, 50);
    doc.setFontSize(9);
    doc.text(`Job ${data.job_number}`, pageW - margin, 26, { align: 'right' });
    doc.text(`Scheduled: ${fmtDate(data.scheduled_date)}${data.scheduled_time ? ` ${data.scheduled_time}` : ''}`, pageW - margin, 40, { align: 'right' });
    y = 74;
  } else {
    // Without the banner, retain the job-specific identifier so same-day crew
    // sheets remain distinguishable at a glance.
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(...CHARCOAL);
    doc.text(`Job ${data.job_number} — ${theme.title}`, margin, y);
    doc.text(fmtDate(data.scheduled_date), pageW - margin, y, { align: 'right' });
    y += 16;
  }

  // ── Job / applicator info line ──────────────────────────────────────────────
  doc.setTextColor(...CHARCOAL);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  const custLine = data.customers.length > 0
    ? data.customers.map((c) => c.account_number ? `${c.customer_name} (${c.account_number})` : c.customer_name).join(',  ')
    : 'Customer';
  const custLines = doc.splitTextToSize(`Customer(s): ${custLine}`, pageW - margin * 2);
  doc.text(custLines, margin, y);
  y += custLines.length * 13 + 4;

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9.5);
  doc.setTextColor(...GRAY);
  const infoParts: string[] = [`Total acres: ${fmtNum(data.total_acres) || '0'}`];
  if (theme.enhanced) {
    infoParts.push(`Applicator: ${data.applicator_name || '________________'}`);
    infoParts.push(`Vehicle: ${data.vehicle_name || '________________'}`);
  }
  doc.text(infoParts.join('     ·     '), margin, y);
  y += 18;

  // ── Fields / locations IN ROUTE ORDER ───────────────────────────────────────
  y = ensureRoom(doc, y, 70, margin);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(...CHARCOAL);
  doc.text('Fields / Locations (route order)', margin, y);
  y += 6;

  const fieldHead: string[] = ['Stop', 'Field / Location', 'County', 'State'];
  if (theme.columns.crop) fieldHead.push('Crop');
  if (theme.columns.pest) fieldHead.push('Pest');
  fieldHead.push('Acres');
  // Blank hand-fill column for the crew to write actual applied acres in the field.
  fieldHead.push('As-Applied');

  autoTable(doc, {
    startY: y,
    margin: { left: margin, right: margin },
    head: [fieldHead],
    body: data.fields.map((f) => {
      const row: string[] = [String(f.stop), f.field_name, f.county || '—', f.state || '—'];
      if (theme.columns.crop) row.push(f.crop || '—');
      if (theme.columns.pest) row.push(f.pest || '—');
      row.push(fmtNum(f.acres) || '—');
      row.push(''); // blank as-applied hand-fill
      return row;
    }),
    styles: { fontSize: 9, cellPadding: 4 },
    headStyles: { fillColor: CRX_GREEN, textColor: 255, fontStyle: 'bold' },
    alternateRowStyles: { fillColor: ALT_ROW_BG },
  });
  y = doc.lastAutoTable.finalY + 18;
  y = drawDirections(doc, data, y);
  y = drawFieldHazards(doc, autoTable, data, y);

  // ── Billing splits ─────────────────────────────────────────────────────────
  if (options.includeBillingSplits && data.billingSplits && data.billingSplits.length > 0) {
    y = ensureRoom(doc, y, 70, margin);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11);
    doc.setTextColor(...CHARCOAL);
    doc.text('Billing Splits', margin, y);
    y += 6;
    autoTable(doc, {
      startY: y,
      margin: { left: margin, right: margin },
      head: [['Customer', 'Acres', '% of Job', 'Phone']],
      body: data.billingSplits.map((split) => [
        split.customerName,
        split.acres != null ? fmtNum(split.acres) : '—',
        split.percentOfJob != null ? `${fmtNum(split.percentOfJob)}%` : '—',
        split.phone || '—',
      ]),
      styles: { fontSize: 9, cellPadding: 4 },
      headStyles: { fillColor: CRX_GREEN, textColor: 255, fontStyle: 'bold' },
      alternateRowStyles: { fillColor: ALT_ROW_BG },
    });
    y = doc.lastAutoTable.finalY + 16;
  }

  // ── Tank mix / chemical list ────────────────────────────────────────────────
  y = ensureRoom(doc, y, 70, margin);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(...CHARCOAL);
  doc.text('Tank Mix / Chemicals', margin, y);
  y += 6;

  // KI-195: the EPA number the job kept (regulatory, so always printed).
  const chemHead: string[] = ['Product', 'EPA Reg. No.', 'Rate / Acre'];
  const showApplied = Boolean(data.filedPasses) || (theme.enhanced && theme.columns.total_applied);
  if (showApplied) chemHead.push('Total Applied');
  if (theme.enhanced && theme.columns.gl_lb) chemHead.push('gal/lb Equiv.');
  if (theme.enhanced && theme.columns.rei) chemHead.push('REI');
  if (theme.enhanced && theme.columns.phi) chemHead.push('PHI');

  autoTable(doc, {
    startY: y,
    margin: { left: margin, right: margin },
    head: [chemHead],
    body: data.products.map((p) => {
      const rate = p.rate_per_acre != null ? formatRatePerAcre(p.rate_per_acre, p.rate_unit) : '—';
      const row: string[] = [p.product_name, p.epa_registration?.trim() || '—', rate];
      if (showApplied) {
        // Label the Total Applied magnitude with its OWN measure unit (total_unit),
        // not the per-acre rate_unit — matches the in-page preview / loader worksheet.
        row.push(p.total_applied != null ? `${fmtAppliedAmount(p.total_applied)} ${p.total_unit || ''}`.trim() : '—');
      }
      if (theme.enhanced && theme.columns.gl_lb) row.push(p.total_gl_lb || '—');
      if (theme.enhanced && theme.columns.rei) row.push(p.rei_hours != null ? `${p.rei_hours} hr` : data.filedPasses ? 'See label' : '—');
      if (theme.enhanced && theme.columns.phi) row.push(p.phi_days != null ? `${p.phi_days} d` : data.filedPasses ? 'See label' : '—');
      return row;
    }),
    styles: { fontSize: 9, cellPadding: 4 },
    headStyles: { fillColor: CRX_GREEN, textColor: 255, fontStyle: 'bold' },
    alternateRowStyles: { fillColor: ALT_ROW_BG },
  });
  y = doc.lastAutoTable.finalY + 16;

  // ── Previous applications by field ─────────────────────────────────────────
  if (options.includePreviousApplications && data.previousApplications) {
    data.previousApplications.forEach((fieldHistory) => {
      if (fieldHistory.records.length === 0) return;
      y = ensureRoom(doc, y, Math.min(300, 42 + 30 + fieldHistory.records.length * 24), margin);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(10);
      doc.setTextColor(...CHARCOAL);
      doc.text(`Previous applications — ${fieldHistory.fieldName}`, margin, y);
      y += 6;
      autoTable(doc, {
        startY: y,
        margin: { left: margin, right: margin },
        head: [['Date', 'Products + rates', 'Applicator']],
        body: fieldHistory.records.map((record) => [
          fmtDate(record.date),
          record.summary,
          record.applicator || '—',
        ]),
        styles: { fontSize: 8.5, cellPadding: 4 },
        headStyles: { fillColor: CRX_GREEN, textColor: 255, fontStyle: 'bold' },
        alternateRowStyles: { fillColor: ALT_ROW_BG },
      });
      y = doc.lastAutoTable.finalY + 14;
    });
  }

  // ── Loader comment ──────────────────────────────────────────────────────────
  if (data.loader_comment && data.loader_comment.trim()) {
    y = ensureRoom(doc, y, 44, margin);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(...CHARCOAL);
    doc.text('Loader Comment', margin, y);
    y += 13;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.setTextColor(...GRAY);
    const lines = doc.splitTextToSize(data.loader_comment.trim(), pageW - margin * 2);
    doc.text(lines, margin, y);
    y += lines.length * 11 + 12;
  }

  // ── Blank as-applied / start-end weather hand-fill area (EVERY format) ───────
  const sectionCount = 1 + Math.min(5, Math.max(0, Math.round(options.blankSections)));
  for (let section = 0; section < sectionCount; section += 1) {
    y = ensureRoom(doc, y, 180, margin);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11);
    doc.setTextColor(...CHARCOAL);
    doc.text(section === 0 ? 'Record As-Applied (fill in the field)' : `Additional Application Record ${section}`, margin, y);
    y += 6;

    // A blank weather grid: START and END rows × wind dir / wind mph / temp / humidity.
    autoTable(doc, {
      startY: y,
      margin: { left: margin, right: margin },
      head: [['', 'Wind Dir.', 'Wind (mph)', 'Temp (F)', 'Humidity (%)', 'Time']],
      body: [
        ['Start', '', '', '', '', ''],
        ['End', '', '', '', '', ''],
      ],
      styles: { fontSize: 9, cellPadding: 6, minCellHeight: 22 },
      headStyles: { fillColor: CRX_GREEN, textColor: 255, fontStyle: 'bold' },
      columnStyles: { 0: { fontStyle: 'bold' } },
    });
    y = doc.lastAutoTable.finalY + 14;

    // Signature + actual-acres lines accompany every extra hand-fill block.
    y = ensureRoom(doc, y, 50, margin);
    doc.setDrawColor(160, 160, 160);
    doc.setFontSize(9);
    doc.setTextColor(...GRAY);
    doc.setFont('helvetica', 'normal');
    const half = (pageW - margin * 2 - 20) / 2;
    doc.line(margin, y + 16, margin + half, y + 16);
    doc.text('Total acres actually applied', margin, y + 26);
    doc.line(margin + half + 20, y + 16, pageW - margin, y + 16);
    doc.text('Applicator signature / date', margin + half + 20, y + 26);
    y += 42;
  }
}

/** One directions line per job field in stop order, independent of map images. */
function drawDirections(doc: JsPDFWithAutoTable, data: ApplicatorSheetData, startY: number): number {
  const margin = 40;
  if (data.fields.length === 0) return startY;
  let y = ensureRoom(doc, startY, 30, margin);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  doc.setTextColor(...CHARCOAL);
  doc.text('Directions to each field (tap on a phone or tablet)', margin, y);
  y += 13;
  doc.setFontSize(8.5);
  data.fields.forEach((field) => {
    const location = field.location;
    y = ensureRoom(doc, y, 12, margin);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(...GRAY);
    const coordinates = location ? ` · ${location.lat.toFixed(6)}, ${location.lng.toFixed(6)}` : '';
    const action = location ? 'Open field location in Google Maps' : 'Directions unavailable';
    const room = doc.internal.pageSize.getWidth() - margin * 2 - doc.getTextWidth(`Stop ${field.stop} · ${coordinates}  ${action}`);
    let name = field.field_name;
    while (name.length > 1 && doc.getTextWidth(name) > room) name = `${name.slice(0, -2)}…`;
    const label = `Stop ${field.stop} · ${name}${coordinates}  `;
    if (location) {
      doc.text(label, margin, y);
      doc.setTextColor(...CRX_GREEN);
      doc.textWithLink(action, margin + doc.getTextWidth(label), y, { url: fieldDirectionsUrl(location) });
    } else {
      doc.text(`${label}${action}`, margin, y);
    }
    y += 12;
  });
  return y + 6;
}

function drawFieldHazards(
  doc: JsPDFWithAutoTable,
  autoTable: typeof import('jspdf-autotable').default,
  data: ApplicatorSheetData,
  startY: number,
): number {
  const imagesByField = new Map(data.maps?.perField.map((image) => [image.fieldId, image] as const));
  const tooDetailedFields = new Set(data.maps?.tooDetailedFields);
  const rows = data.fields.flatMap(({ stop, field_name, field_id, hazards }) => {
    const markers = hazards?.markers ?? [];
    const image = field_id ? imagesByField.get(field_id) : undefined;
    const pinLabels = new Map(image?.hazardPins?.map(({ identity, label }) => [identity, label] as const));
    const details = markers.map(({ name, note, pinIdentity, coordinates }) => {
      const label = pinIdentity ? pinLabels.get(pinIdentity) : null;
      const pinNotice = pinIdentity ? (image && !label ? 'No pin on this map' : null) : 'Pin could not be placed';
      const location = coordinates ? `Lat: ${coordinates.lat.toFixed(6)}, Lng: ${coordinates.lng.toFixed(6)}` : 'Coordinates unavailable';
      return [label ? `Pin ${label}` : null, name, note, pinNotice, label ? null : location]
        .filter(Boolean).join(' · ');
    });
    if (!hazards?.complete) details.push('Obstacles could not be checked — confirm on site');
    if (details.length === 0) details.push('None recorded');
    if (data.fieldMapPagesRequested && !image) {
      details.push(field_id && tooDetailedFields.has(field_id)
        ? 'No picture: field too detailed'
        : 'Map picture unavailable for this stop');
    }
    return details.map((text) => [String(stop), field_name, text]);
  });
  if (rows.length === 0) return startY;
  const margin = 40;
  const overviewMissing = data.overviewMapRequested && !data.maps?.overview;
  let y = ensureRoom(doc, startY, overviewMissing ? 56 : 42, margin);
  if (overviewMissing) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.setTextColor(...GRAY);
    const overviewNotice = data.maps?.overviewTooDetailed
      ? 'No overview picture: field boundaries too detailed'
      : data.maps?.perField.length
      ? 'Overview map picture unavailable'
      : 'Overview map picture unavailable. Retry or check field boundaries.';
    doc.text(overviewNotice, margin, y);
    y += 14;
  }
  autoTable(doc, {
    startY: y,
    margin: { left: margin, right: margin, top: margin, bottom: 60 },
    head: [['Stop', 'Field', 'Field hazards']],
    body: rows,
    styles: { fontSize: 9, cellPadding: 4 },
    headStyles: { fillColor: CRX_GREEN, textColor: 255, fontStyle: 'bold' },
    alternateRowStyles: { fillColor: ALT_ROW_BG },
    rowPageBreak: 'avoid',
  });
  return doc.lastAutoTable.finalY + 16;
}

/** Build the per-format theme. */
function themeFor(format: ApplicatorSheetFormat, custom: ApplicatorSheetCustomConfig | null, company: CompanyInfo): SheetTheme {
  const title = SHEET_FORMAT_LABELS[format];
  if (format === 'custom') {
    const cfg = custom;
    return {
      title,
      companyName: (cfg?.company_name?.trim()) || company.name,
      companyAddress: (cfg?.company_address?.trim()) || company.address,
      logoDataUrl: (cfg?.logo_data_url?.trim()) || null,
      footerText: (cfg?.footer_text?.trim()) || null,
      columns: cfg?.columns || { ...DEFAULT_SHEET_COLUMNS },
      enhanced: true, // Custom carries the SAME data as Enhanced
      showBanner: true,
    };
  }
  return {
    title,
    companyName: company.name,
    companyAddress: company.address,
    logoDataUrl: null,
    footerText: null,
    columns: { ...DEFAULT_SHEET_COLUMNS },
    enhanced: format === 'enhanced',
    showBanner: true,
  };
}

function customerLine(data: ApplicatorSheetData): string {
  return data.customers.length > 0
    ? data.customers.map((customer) => customer.customer_name).join(', ')
    : 'Customer';
}

function formatCoordinate(value: number | null): string | null {
  return value != null && Number.isFinite(value) ? value.toFixed(6) : null;
}

/** Add a single satellite-map page. Invalid image data leaves no blank PDF page. */
function appendMapPage(
  doc: JsPDFWithAutoTable,
  data: ApplicatorSheetData,
  page: {
    title: string;
    details: string;
    dataUrl: string;
    // Used only when details overflow three lines: lead line, then one clipped line per name.
    fallback?: { lead: string; names: string[] };
  },
): void {
  const { title, details, dataUrl, fallback } = page;
  const existingPageCount = doc.getNumberOfPages();
  try {
    doc.addPage();
    const pageW = doc.internal.pageSize.getWidth();
    const pageH = doc.internal.pageSize.getHeight();
    const margin = 40;
    const detailLineHeight = 10.5;
    const detailWidth = pageW - margin * 2;
    // Measure with the same font the details are drawn in.
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    const allDetailLines = doc.splitTextToSize(details, detailWidth) as string[];
    // One measured line per name, clipped with an ellipsis only when it cannot fit.
    const fitLine = (text: string): string => {
      if (doc.getTextWidth(text) <= detailWidth) return text;
      const chars = Array.from(text);
      let end = chars.length;
      while (end > 0 && doc.getTextWidth(`${chars.slice(0, end).join('').trimEnd()}…`) > detailWidth) end -= 1;
      return `${chars.slice(0, end).join('').trimEnd()}…`;
    };
    const detailLines = allDetailLines.length <= 3
      ? allDetailLines
      : fallback
        ? [fallback.lead, ...fallback.names.map(fitLine)]
        : [...allDetailLines.slice(0, 2), `${allDetailLines[2].trim().replace(/…+$/, '')}…`];
    // One or two header-detail lines retain the original 68pt band/88pt image
    // position. Each allowed extra line grows the band before its text is drawn.
    const bandHeight = 68 + Math.max(0, detailLines.length - 2) * detailLineHeight;
    const imageY = bandHeight + 20;

    doc.setFillColor(...CRX_GREEN);
    doc.rect(0, 0, pageW, bandHeight, 'F');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(15);
    doc.setTextColor(255, 255, 255);
    doc.text(title, margin, 27);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.text(`Job ${data.job_number}`, pageW - margin, 27, { align: 'right' });
    doc.text(detailLines, margin, 47);

    let imageWidth = pageW - margin * 2;
    let imageHeight = imageWidth * 0.7;
    const properties = doc.getImageProperties(dataUrl);
    if (properties.width > 0 && properties.height > 0) {
      imageHeight = imageWidth * (properties.height / properties.width);
    }
    const maxImageHeight = pageH - imageY - 70;
    if (imageHeight > maxImageHeight) {
      imageHeight = maxImageHeight;
      imageWidth = imageHeight * (properties.width / properties.height);
    }
    doc.addImage(dataUrl, 'PNG', (pageW - imageWidth) / 2, imageY, imageWidth, imageHeight);
  } catch {
    // Map images are strictly optional. Remove the just-added page so a malformed
    // response cannot leave a blank page in an otherwise usable field sheet.
    doc.deletePage(existingPageCount + 1);
  }
}

/**
 * The optional safety sheet: every product's signal word, REI and PHI on its own
 * page(s), never cut short (Mason, 2026-11-24: off by default, all of it on its own sheet).
 */
/** One safety interval cell; a blank or negative value is not a real interval. */
function safetyInterval(value: number | null, unit: string): string {
  return value != null && Number.isFinite(value) && value >= 0 ? `${fmtNum(value)} ${unit}` : 'See label';
}

function appendSafetySheet(doc: JsPDFWithAutoTable, autoTable: typeof import('jspdf-autotable').default, data: ApplicatorSheetData): void {
  if (data.safety === undefined) return;
  const items: ApplicatorSheetSafety[] = data.safety ?? [];
  const margin = 40;
  const width = doc.internal.pageSize.getWidth() - 2 * margin;
  const heading = `Job ${data.job_number} · ${customerLine(data)}`;
  doc.addPage();
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.setTextColor(...CHARCOAL);
  doc.text('Safety — Signal Word, REI, PHI', margin, margin + 10);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(...GRAY);
  const printed = new Date().toLocaleDateString();
  // Name the source only when the records were actually read.
  const source = data.safety === null ? '' : ` · From product records on ${printed}`;
  const intro = doc.splitTextToSize(`${heading}${source} · Always read and follow the product label.`, width) as string[];
  doc.text(intro, margin, margin + 26);
  const startY = margin + 30 + intro.length * 11;
  if (items.length === 0) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11);
    doc.setTextColor(...CHARCOAL);
    doc.text(data.safety === null
      ? 'Safety could not be loaded from the product records. Read each product label before entering a treated field.'
      : 'No products on this job.', margin, startY + 14, { maxWidth: width });
    return;
  }
  const firstPage = doc.getNumberOfPages();
  autoTable(doc, {
    startY,
    margin: { left: margin, right: margin, top: margin + 20, bottom: 60 },
    // "#" is the line's place on the job order: it tells same-named lines apart.
    head: [['#', 'Product', 'EPA Reg. No.', 'Signal Word', 'REI', 'PHI']],
    body: items.map((item, index) => [
      String(index + 1),
      item.product_name,
      // A blank number is not on file, not "unregistered" (that needs a registered flag, KI-206).
      item.epa_registration || 'See label',
      item.signal_word ? item.signal_word.toUpperCase() : 'See label',
      safetyInterval(item.rei_hours, 'hr'),
      safetyInterval(item.phi_days, 'd'),
    ]),
    styles: { fontSize: 10, cellPadding: 5 },
    headStyles: { fillColor: CRX_GREEN, textColor: 255, fontStyle: 'bold' },
    alternateRowStyles: { fillColor: ALT_ROW_BG },
    // A loose continuation page still names its job.
    didDrawPage: () => {
      if (doc.getNumberOfPages() === firstPage) return;
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9);
      doc.setTextColor(...GRAY);
      // One line only, so it never runs into the repeated table header.
      doc.text((doc.splitTextToSize(`Safety (continued) · ${heading}`, width) as string[])[0], margin, margin + 6);
    },
  });
}

/** Append optional overview and per-field satellite map pages after the crew sheet. */
function appendMapPages(doc: JsPDFWithAutoTable, data: ApplicatorSheetData): void {
  if (!data.maps) return;
  const jobCustomer = customerLine(data);
  if (data.maps.overview) {
    appendMapPage(
      doc,
      data,
      {
        title: 'Job Field Map — Overview',
        details: `Planned acres · Job ${data.job_number} · ${jobCustomer}`,
        dataUrl: data.maps.overview,
      },
    );
  }
  data.maps.perField.forEach((field) => {
    const lat = formatCoordinate(field.centroidLat);
    const lng = formatCoordinate(field.centroidLng);
    const location = lat && lng ? `Lat: ${lat}, Lng: ${lng}` : null;
    // Map images draw job_fields.acres_to_treat, so the label says planned.
    const acres = `${fmtNum(field.acres) || '—'} planned acres`;
    const details = [
      acres,
      field.fieldName,
      field.customerName,
      location,
    ].filter((part): part is string => part !== null).join(' · ');
    const fallback = {
      lead: location ? `${acres} · ${location}` : acres,
      names: [field.fieldName, field.customerName].filter((part): part is string => part !== null),
    };
    // Spray order (job_fields.sort_order) restarts at 1 on every job's maps (Sol 86).
    const title = field.sprayNumber ? `Job Field Map — Stop ${field.sprayNumber}` : 'Job Field Map';
    appendMapPage(doc, data, { title, details, dataUrl: field.dataUrl, fallback });
  });
}

/**
 * Generate and download an applicator field sheet in the requested format.
 *
 * @param data    the shared sheet payload (route order already applied)
 * @param format  'original' | 'custom' | 'enhanced'
 * @param custom  the parsed Custom config (only used for the 'custom' format;
 *                pass null for Original/Enhanced)
 * @param options packet-level inclusion and layout toggles from the print dialog
 */
export async function generateApplicatorSheetPdf(
  data: ApplicatorSheetData,
  format: ApplicatorSheetFormat,
  custom: ApplicatorSheetCustomConfig | null,
  options: ApplicatorSheetPdfOptions = {},
  filename?: string,
): Promise<void> {
  const { default: jsPDF } = await import('jspdf');
  const { default: autoTable } = await import('jspdf-autotable');
  const company = await loadCompanyInfoForPdf();

  const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'letter' }) as unknown as JsPDFWithAutoTable;
  const theme = { ...themeFor(format, custom, company), showBanner: options.showBanner !== false };
  const resolvedOptions: Required<ApplicatorSheetPdfOptions> = {
    includeBillingSplits: options.includeBillingSplits !== false,
    blankSections: options.blankSections ?? 0,
    includePreviousApplications: options.includePreviousApplications !== false,
    showBanner: options.showBanner !== false,
    mapsOnly: options.mapsOnly === true,
  };

  if (resolvedOptions.mapsOnly) {
    const hasHazardTable = data.fields.some((field) => field.hazards);
    const hasStopSummary = hasHazardTable || data.fields.some((field) => field.location);
    let directionsStartY = 40;
    if (hasHazardTable) {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11);
      doc.setTextColor(...CHARCOAL);
      doc.text(`Job ${data.job_number} · Field hazards`, 40, 40);
      directionsStartY = drawFieldHazards(doc, autoTable, data, 67);
    }
    if (hasStopSummary) drawDirections(doc, data, directionsStartY);
    appendMapPages(doc, data);
    if (!hasStopSummary) {
      if (doc.getNumberOfPages() === 1) throw new Error(NO_MAP_PAGES_MESSAGE);
      doc.deletePage(1);
    }
  } else {
    drawSheet(doc, autoTable, data, theme, resolvedOptions);
    // The optional safety sheet goes with the job order, not with a map-pages-only print.
    appendSafetySheet(doc, autoTable, data);
    appendMapPages(doc, data);
  }

  // Footer on every page (drawn last so page count is final).
  const pageCount = doc.getNumberOfPages();
  for (let i = 1; i <= pageCount; i++) {
    doc.setPage(i);
    drawFooter(doc, 40, theme.footerText, company);
  }

  doc.save(filename || (resolvedOptions.mapsOnly ? `field-maps-${data.job_number}.pdf` : `applicator-sheet-${format}-${data.job_number}.pdf`));
}
