import { describe, it, expect, vi, beforeEach } from 'vitest';

// Settings company details (Company Info) the PDF letterhead and footer print.
const companyInfo = vi.hoisted(() => ({
  load: vi.fn(async () => ({ name: 'Prairie Ag Co', phone: '555-0100', email: '', address: '12 Main St Annapolis, IL 62413' })),
}));
const tableCapture = vi.hoisted(() => ({ options: null as { head?: string[][]; body?: string[][] } | null }));
vi.mock('./companyInfoForPdf', () => ({ loadCompanyInfoForPdf: companyInfo.load }));

const mockDoc = {
  internal: { pageSize: { getWidth: () => 612, getHeight: () => 792 } },
  setFillColor: vi.fn(),
  rect: vi.fn(),
  setFont: vi.fn(),
  setFontSize: vi.fn(),
  setTextColor: vi.fn(),
  text: vi.fn(),
  setDrawColor: vi.fn(),
  line: vi.fn(),
  roundedRect: vi.fn(),
  splitTextToSize: vi.fn((text: string) => [text]),
  getTextWidth: vi.fn(() => 50),
  setLineDashPattern: vi.fn(),
  addPage: vi.fn(),
  getNumberOfPages: vi.fn((): number => mockDoc.addPage.mock.calls.length + 1),
  setPage: vi.fn(),
  save: vi.fn(),
  lastAutoTable: { finalY: 300 },
};

vi.mock('jspdf', () => {
  function JsPDFMock() {
    return mockDoc;
  }
  return { default: JsPDFMock };
});

vi.mock('jspdf-autotable', () => ({
  default: vi.fn((doc, opts) => {
    tableCapture.options = opts;
    if (opts.body.length > 30) doc.addPage();
    doc.lastAutoTable = { finalY: opts.body.length > 30 ? 720 : (opts.startY || 0) + 100 };
  }),
}));

import { generateReceivingPdf, downloadReceivingPdf } from './receivingPdf';
import type { PdfReceivingData, PdfReceivingItem } from './receivingPdf';

function makeReceivingItem(overrides: Partial<PdfReceivingItem> = {}): PdfReceivingItem {
  return {
    product_name: 'Atrazine 4L',
    quantity_received: 50,
    condition: 'good',
    lot_number: 'LOT-2026-001',
    unit_size: 'gal',
    notes: '',
    ...overrides,
  };
}

function makeReceivingData(overrides: Partial<PdfReceivingData> = {}): PdfReceivingData {
  return {
    po_number: 'PO-2026-0001',
    vendor: 'Syngenta',
    received_at: '2026-03-01T10:30:00',
    received_by_name: 'Mason Wells',
    storage_location: 'Main Warehouse',
    items: [makeReceivingItem()],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  tableCapture.options = null;
  mockDoc.lastAutoTable.finalY = 300;
});

describe('generateReceivingPdf', () => {
  it('keeps PO and stock unit labels distinct and totals mixed units separately', async () => {
    await generateReceivingPdf(makeReceivingData({
      items: [
        makeReceivingItem({ unit_size: 'Cases', stock_unit: 'Gal', quantity_received: 2 }),
        makeReceivingItem({ unit_size: 'gAL', stock_unit: 'Gal', quantity_received: 5 }),
        makeReceivingItem({ unit_size: 'Cases', stock_unit: 'Gal', quantity_received: 3 }),
        makeReceivingItem({ unit_size: 'Cases', stock_unit: 'Gal', quantity_received: 0.1 }),
        makeReceivingItem({ unit_size: 'Cases', stock_unit: 'Gal', quantity_received: 0.2 }),
      ],
    }));
    expect(tableCapture.options?.body?.[0]?.[4]).toContain('PO: Cases');
    expect(tableCapture.options?.body?.[0]?.[4]).toContain('Stock: Gal');
    expect(tableCapture.options?.body?.[0]?.[4]).toContain('no conversion applied');
    expect(tableCapture.options?.body?.[1]?.[4]).toContain('PO: gAL');
    expect(tableCapture.options?.body?.[1]?.[4]).not.toContain('no conversion applied');
    const printed = mockDoc.text.mock.calls.flatMap((call) => Array.isArray(call[0]) ? call[0] : [call[0]]);
    expect(printed).toContain('Total Quantity (Cases, Atrazine 4L): 5.3');
    expect(printed).toContain('Total Quantity (Gal, Atrazine 4L): 5');
  });

  it('identifies legacy labels without claiming they are stock units', async () => {
    await generateReceivingPdf(makeReceivingData({
      items: [makeReceivingItem({ unit_size: 'Case', legacy_unit_label: '4 x 1 gal' })],
    }));
    expect(tableCapture.options?.body?.[0]?.[4]).toContain('Stock unit unverified (legacy label: 4 x 1 gal)');
  });

  it('keeps missing PO units separate by verified stock unit and excludes unknown quantities from totals', async () => {
    await generateReceivingPdf(makeReceivingData({ items: [
      makeReceivingItem({ product_name: 'A', unit_size: '', stock_unit: 'Gal', quantity_received: 100 }),
      makeReceivingItem({ product_name: 'B', unit_size: ' ', stock_unit: 'Lb', quantity_received: 50 }),
      makeReceivingItem({ product_name: 'C', unit_size: '', stock_unit: '', legacy_unit_label: 'Case', quantity_received: 7 }),
    ] }));
    expect(tableCapture.options?.body?.[0]?.[4]).toContain('PO: (missing)');
    expect(tableCapture.options?.body?.[1]?.[4]).toContain('PO unit missing; check supplier document');
    const printed = mockDoc.text.mock.calls.flatMap((call) => Array.isArray(call[0]) ? call[0] : [call[0]]);
    expect(printed).toContain('Total Quantity (Stock Gal, A): 100');
    expect(printed).toContain('Total Quantity (Stock Lb, B): 50');
    expect(printed).toContain('Quantities not totalled for 1 line with unverified units');
    expect(printed).not.toContain('Total Quantity (units): 150');
  });

  it('starts another page when many unit totals approach the footer', async () => {
    await generateReceivingPdf(makeReceivingData({
      items: Array.from({ length: 40 }, (_, i) => makeReceivingItem({
        product_name: `Product ${i}`,
        unit_size: `Unit ${i}`,
        quantity_received: 1,
      })),
    }));
    expect(mockDoc.addPage).toHaveBeenCalled();
    expect(mockDoc.text).toHaveBeenCalledWith(expect.stringContaining('PO-2026-0001 · Page 2 of'), 40, 26);
    expect(mockDoc.text).toHaveBeenCalledWith(new Date('2026-03-01T10:30:00').toLocaleString(), 40, 39);
    expect(mockDoc.text.mock.calls.filter(([text]) => String(text).includes('Thank you for your business')))
      .toHaveLength(mockDoc.getNumberOfPages());
  });

  it('keeps long notes above the footer on every page', async () => {
    await generateReceivingPdf(makeReceivingData({
      items: Array.from({ length: 55 }, () => makeReceivingItem({ notes: 'Keep dry' })),
    }));
    const notes = mockDoc.text.mock.calls.filter(([line]) => line === 'Keep dry');
    expect(notes).toHaveLength(55);
    expect(notes.every(([, , y]) => y <= 737 && y >= 55)).toBe(true);
    expect(mockDoc.addPage.mock.calls.length).toBeGreaterThan(1);
  });

  it('returns a jsPDF document', async () => {
    const doc = await generateReceivingPdf(makeReceivingData());
    expect(doc).toBeDefined();
    expect(doc.text).toBeDefined();
    expect(doc.save).toBeDefined();
  });

  it('renders Settings company name in the header', async () => {
    await generateReceivingPdf(makeReceivingData());
    const textCalls = mockDoc.text.mock.calls;
    const headerCall = textCalls.find(
      (call) => typeof call[0] === 'string' && call[0] === 'PRAIRIE AG CO'
    );
    expect(headerCall).toBeDefined();
  });

  it('prints the Settings name and address in the footer', async () => {
    await generateReceivingPdf(makeReceivingData());
    const footer = mockDoc.text.mock.calls.find((call) => String(call[0]).includes('Thank you for your business'));
    expect(String(footer?.[0])).toContain('Prairie Ag Co  •  12 Main St Annapolis, IL 62413');
  });

  it('renders PO number', async () => {
    await generateReceivingPdf(makeReceivingData({ po_number: 'PO-2026-0042' }));
    const textCalls = mockDoc.text.mock.calls;
    const poCall = textCalls.find(
      (call) => typeof call[0] === 'string' && call[0] === 'PO-2026-0042'
    );
    expect(poCall).toBeDefined();
  });

  it('renders vendor name', async () => {
    await generateReceivingPdf(makeReceivingData({ vendor: 'BASF' }));
    const textCalls = mockDoc.text.mock.calls;
    const vendorCall = textCalls.find(
      (call) => typeof call[0] === 'string' && call[0].includes('BASF')
    );
    expect(vendorCall).toBeDefined();
  });

  it('handles empty items array', async () => {
    const doc = await generateReceivingPdf(makeReceivingData({ items: [] }));
    expect(doc).toBeDefined();
    const textCalls = mockDoc.text.mock.calls;
    const summaryCall = textCalls.find(
      (call) => typeof call[0] === 'string' && call[0] === 'SUMMARY'
    );
    expect(summaryCall).toBeDefined();
    expect(textCalls).toContainEqual(['Total Quantity: 0', expect.any(Number), expect.any(Number)]);
  });

  it('handles item with good condition', async () => {
    const data = makeReceivingData({
      items: [makeReceivingItem({ condition: 'good' })],
    });
    const doc = await generateReceivingPdf(data);
    expect(doc).toBeDefined();
    const textCalls = mockDoc.text.mock.calls;
    const goodCall = textCalls.find(
      (call) => typeof call[0] === 'string' && call[0].includes('Good')
    );
    expect(goodCall).toBeDefined();
  });

  it('handles item with damaged condition', async () => {
    const data = makeReceivingData({
      items: [makeReceivingItem({ condition: 'damaged' })],
    });
    await generateReceivingPdf(data);
    const textCalls = mockDoc.text.mock.calls;
    const damagedCall = textCalls.find(
      (call) => typeof call[0] === 'string' && call[0].includes('Damaged')
    );
    expect(damagedCall).toBeDefined();
    // Damaged uses RED color [220, 38, 38]
    const redColorCalls = mockDoc.setTextColor.mock.calls.filter(
      (call) => call[0] === 220 && call[1] === 38 && call[2] === 38
    );
    expect(redColorCalls.length).toBeGreaterThan(0);
  });

  it('handles item with wrong_product condition', async () => {
    const data = makeReceivingData({
      items: [makeReceivingItem({ condition: 'wrong_product' })],
    });
    await generateReceivingPdf(data);
    const textCalls = mockDoc.text.mock.calls;
    const wrongCall = textCalls.find(
      (call) => typeof call[0] === 'string' && call[0].includes('Wrong Product')
    );
    expect(wrongCall).toBeDefined();
    // wrong_product uses RED color [220, 38, 38]
    const redColorCalls = mockDoc.setTextColor.mock.calls.filter(
      (call) => call[0] === 220 && call[1] === 38 && call[2] === 38
    );
    expect(redColorCalls.length).toBeGreaterThan(0);
  });

  it('handles item with short condition (amber/default)', async () => {
    const data = makeReceivingData({
      items: [makeReceivingItem({ condition: 'short' })],
    });
    await generateReceivingPdf(data);
    const textCalls = mockDoc.text.mock.calls;
    const shortCall = textCalls.find(
      (call) => typeof call[0] === 'string' && call[0].includes('Short')
    );
    expect(shortCall).toBeDefined();
    // Short uses AMBER color [217, 119, 6]
    const amberColorCalls = mockDoc.setTextColor.mock.calls.filter(
      (call) => call[0] === 217 && call[1] === 119 && call[2] === 6
    );
    expect(amberColorCalls.length).toBeGreaterThan(0);
  });

  it('handles items with notes', async () => {
    const data = makeReceivingData({
      items: [
        makeReceivingItem({
          notes: 'Container was dented on arrival',
        }),
      ],
    });
    await generateReceivingPdf(data);
    const textCalls = mockDoc.text.mock.calls;
    const notesHeaderCall = textCalls.find(
      (call) => typeof call[0] === 'string' && call[0] === 'ITEM NOTES'
    );
    expect(notesHeaderCall).toBeDefined();
    expect(mockDoc.splitTextToSize).toHaveBeenCalledWith(
      'Container was dented on arrival',
      expect.any(Number)
    );
  });

  it('handles items without lot_number (undefined)', async () => {
    const data = makeReceivingData({
      items: [makeReceivingItem({ lot_number: undefined })],
    });
    const doc = await generateReceivingPdf(data);
    expect(doc).toBeDefined();
    // The autoTable body row should have '-' for missing lot_number
  });

  it('handles multiple items with mixed conditions', async () => {
    const data = makeReceivingData({
      items: [
        makeReceivingItem({ product_name: 'Atrazine 4L', condition: 'good' }),
        makeReceivingItem({ product_name: 'Roundup PowerMax', condition: 'damaged' }),
        makeReceivingItem({ product_name: 'Dicamba DGA', condition: 'short' }),
      ],
    });
    await generateReceivingPdf(data);
    const textCalls = mockDoc.text.mock.calls;
    const totalItemsCall = textCalls.find(
      (call) => typeof call[0] === 'string' && call[0] === 'Total Items: 3'
    );
    expect(totalItemsCall).toBeDefined();

    // Should have green (good), red (damaged), and amber (short) color calls
    const greenCalls = mockDoc.setTextColor.mock.calls.filter(
      (call) => call[0] === 26 && call[1] === 122 && call[2] === 80
    );
    const redCalls = mockDoc.setTextColor.mock.calls.filter(
      (call) => call[0] === 220 && call[1] === 38 && call[2] === 38
    );
    const amberCalls = mockDoc.setTextColor.mock.calls.filter(
      (call) => call[0] === 217 && call[1] === 119 && call[2] === 6
    );
    expect(greenCalls.length).toBeGreaterThan(0);
    expect(redCalls.length).toBeGreaterThan(0);
    expect(amberCalls.length).toBeGreaterThan(0);
  });
});

describe('downloadReceivingPdf', () => {
  it('calls doc.save', async () => {
    await downloadReceivingPdf(makeReceivingData({ po_number: 'PO-2026-0099' }));
    expect(mockDoc.save).toHaveBeenCalledWith('PO-2026-0099_receiving_receipt.pdf');
  });
});
