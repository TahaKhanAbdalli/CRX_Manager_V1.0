import { beforeEach, describe, expect, it, vi } from 'vitest';

// Settings company details (Company Info) the PDF letterhead and footer print.
const companyInfo = vi.hoisted(() => ({
  load: vi.fn(async () => ({ name: 'Prairie Ag Co', phone: '555-0100', email: '', address: '12 Main St Annapolis, IL 62413' })),
}));
vi.mock('./companyInfoForPdf', () => ({ loadCompanyInfoForPdf: companyInfo.load }));
import type { ApplicatorSheetData } from './applicatorSheetData';

let pageCount = 1;

const mockDoc = {
  internal: { pageSize: { getWidth: () => 612, getHeight: () => 792 } },
  setFillColor: vi.fn(),
  rect: vi.fn(),
  setFont: vi.fn(),
  setFontSize: vi.fn(),
  setTextColor: vi.fn(),
  text: vi.fn(),
  textWithLink: vi.fn(),
  setDrawColor: vi.fn(),
  line: vi.fn(),
  splitTextToSize: vi.fn((text: string) => [text]),
  getTextWidth: vi.fn((_text: string) => 50),
  getImageProperties: vi.fn(() => ({ width: 1000, height: 700 })),
  addImage: vi.fn(),
  addPage: vi.fn(() => { pageCount += 1; }),
  deletePage: vi.fn(() => { pageCount -= 1; }),
  setPage: vi.fn(),
  getNumberOfPages: vi.fn(() => pageCount),
  save: vi.fn(),
  lastAutoTable: { finalY: 300 },
};

vi.mock('jspdf', () => {
  function JsPDFMock() { return mockDoc; }
  return { default: JsPDFMock };
});

vi.mock('jspdf-autotable', () => ({
  default: vi.fn((doc: Record<string, unknown>, opts: Record<string, unknown>) => {
    (doc as typeof mockDoc).lastAutoTable = { finalY: ((opts.startY as number) || 0) + 50 };
  }),
}));

import { generateApplicatorSheetPdf, NO_MAP_PAGES_MESSAGE } from './applicatorSheetPdf';

function makeSheetData(overrides: Partial<ApplicatorSheetData> = {}): ApplicatorSheetData {
  return {
    job_number: 'JOB-2026-001',
    customers: [{ customer_name: 'Smith Farm', account_number: '1001' }],
    scheduled_date: '2026-07-11',
    scheduled_time: null,
    applicator_name: 'Avery Applicator',
    vehicle_name: 'Sprayer 1',
    fields: [{ stop: 1, field_name: 'North 40', county: 'Crawford', state: 'IL', acres: 40, crop: null, pest: null }],
    products: [],
    total_acres: 40,
    loader_comment: null,
    ...overrides,
  };
}

describe('generateApplicatorSheetPdf map pages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pageCount = 1;
    mockDoc.lastAutoTable = { finalY: 300 };
  });

  it('keeps the existing page count when maps are absent', async () => {
    await generateApplicatorSheetPdf(makeSheetData(), 'original', null);

    expect(pageCount).toBe(1);
    expect(mockDoc.addImage).not.toHaveBeenCalled();
  });

  it('appends one overview and one page for each successfully fetched field map', async () => {
    await generateApplicatorSheetPdf(makeSheetData({
      maps: {
        overview: 'data:image/png;base64,b3ZlcnZpZXc=',
        perField: [
          {
            fieldId: 'field-1',
            sprayNumber: 1,
            fieldName: 'North 40',
            customerName: 'Smith Farm',
            acres: 40,
            centroidLat: 39.15,
            centroidLng: -89.05,
            dataUrl: 'data:image/png;base64,ZmllbGQtMQ==',
          },
          {
            fieldId: 'field-2',
            fieldName: 'South 80',
            customerName: null,
            acres: 80,
            centroidLat: null,
            centroidLng: null,
            dataUrl: 'data:image/png;base64,ZmllbGQtMg==',
          },
        ],
      },
    }), 'enhanced', null);

    expect(pageCount).toBe(4);
    expect(mockDoc.addImage).toHaveBeenCalledTimes(3);
    const renderedText = mockDoc.text.mock.calls.flat(Infinity).filter((value: unknown): value is string => typeof value === 'string');
    expect(renderedText).toContain('Job Field Map — Overview');
    expect(renderedText).toContain('Job Field Map — Stop 1');
    expect(renderedText).toContain('Job Field Map');
    expect(renderedText).toContain('Planned acres · Job JOB-2026-001 · Smith Farm');
    expect(renderedText.some((value) => value.includes('40 planned acres · North 40 · Smith Farm · Lat: 39.150000, Lng: -89.050000'))).toBe(true);
    expect(renderedText).toContain('80 planned acres · South 80');
    expect(renderedText.some((value) => value.includes('South 80 · Smith Farm'))).toBe(false);
  });

  it('expands the map header before placing the image and caps overview details at three lines', async () => {
    mockDoc.splitTextToSize.mockImplementation((text: string) => {
      if (text.startsWith('Planned acres')) return ['Planned acres · Job JOB-2026-001', 'Smith Farm', 'Jones Farm', 'unused fourth line'];
      if (text.includes('Long Header Field')) return ['40 planned acres · Long Header Field', 'Smith Farm', 'Lat: 39.150000, Lng: -89.050000'];
      return [text];
    });
    try {
      await generateApplicatorSheetPdf(makeSheetData({
        maps: {
          overview: 'data:image/png;base64,b3ZlcnZpZXc=',
          perField: [{
            fieldId: 'field-1',
            fieldName: 'Long Header Field',
            customerName: 'Smith Farm',
            acres: 40,
            centroidLat: 39.15,
            centroidLng: -89.05,
            dataUrl: 'data:image/png;base64,ZmllbGQtMQ==',
          }],
        },
      }), 'original', null);

      expect(mockDoc.rect.mock.calls.filter((call) => call[3] === 78.5)).toHaveLength(2);
      expect(mockDoc.rect.mock.calls).toContainEqual([0, 0, 612, 78.5, 'F']);
      expect(mockDoc.addImage.mock.calls.map((call) => call[3])).toEqual([98.5, 98.5]);
      const detailArrays = mockDoc.text.mock.calls.map((call) => call[0]).filter(Array.isArray);
      expect(detailArrays).toContainEqual(['Planned acres · Job JOB-2026-001', 'Smith Farm', 'Jones Farm…']);
      expect(detailArrays).toContainEqual(['40 planned acres · Long Header Field', 'Smith Farm', 'Lat: 39.150000, Lng: -89.050000']);
    } finally {
      mockDoc.splitTextToSize.mockImplementation((text: string) => [text]);
    }
  });

  it('keeps planned acres, full coordinates and each name when very long names overflow', async () => {
    const fieldName = `North Quarter ${'F'.repeat(300)}`;
    const customerName = `Smith Holdings ${'C'.repeat(300)}`;
    mockDoc.splitTextToSize.mockImplementation((text: string) => text.includes('FFFF')
      ? ['line 1', 'line 2', 'line 3', 'line 4']
      : [text]);
    mockDoc.getTextWidth.mockImplementation((text: string) => (text.includes('FFF') || text.includes('CCC') ? text.length * 5 : 50));
    try {
      await generateApplicatorSheetPdf(makeSheetData({
        maps: {
          overview: null,
          perField: [
            {
              fieldId: 'field-1',
              sprayNumber: 1,
              fieldName,
              customerName,
              acres: 40,
              centroidLat: 39.15,
              centroidLng: -89.05,
              dataUrl: 'data:image/png;base64,ZmllbGQtMQ==',
            },
            {
              fieldId: 'field-2',
              sprayNumber: 2,
              fieldName,
              customerName: null,
              acres: 80,
              centroidLat: 39.15,
              centroidLng: -89.05,
              dataUrl: 'data:image/png;base64,ZmllbGQtMg==',
            },
          ],
        },
      }), 'original', null);

      const detailCalls = mockDoc.text.mock.calls.map((call) => call[0])
        .filter((value: unknown): value is string[] => Array.isArray(value) && String(value[0]).includes('planned acres'));
      expect(detailCalls).toHaveLength(2);
      const [withCustomer, withoutCustomer] = detailCalls;
      expect(withCustomer).toHaveLength(3);
      expect(withCustomer[0]).toBe('40 planned acres · Lat: 39.150000, Lng: -89.050000');
      expect(withCustomer[1].startsWith('North Quarter FFF')).toBe(true);
      expect(withCustomer[2].startsWith('Smith Holdings CCC')).toBe(true);
      for (const line of withCustomer.slice(1)) {
        expect(line.endsWith('…')).toBe(true);
        expect(line.length * 5).toBeLessThanOrEqual(532);
      }
      expect(withoutCustomer).toEqual(['80 planned acres · Lat: 39.150000, Lng: -89.050000', expect.stringMatching(/^North Quarter F+…$/)]);
      expect(mockDoc.rect.mock.calls).toContainEqual([0, 0, 612, 78.5, 'F']);
      expect(mockDoc.rect.mock.calls).toContainEqual([0, 0, 612, 68, 'F']);
      expect(mockDoc.addImage.mock.calls.map((call) => call[3])).toEqual([98.5, 88]);
    } finally {
      mockDoc.splitTextToSize.mockImplementation((text: string) => [text]);
      mockDoc.getTextWidth.mockImplementation((_text: string) => 50);
    }
  });

  it('falls back to the Settings company details when Custom leaves them blank', async () => {
    await generateApplicatorSheetPdf(makeSheetData(), 'custom', null);
    const renderedText = mockDoc.text.mock.calls.flat(Infinity).filter((value: unknown): value is string => typeof value === 'string');
    expect(renderedText).toEqual(expect.arrayContaining([
      'Prairie Ag Co',
      '12 Main St Annapolis, IL 62413',
      'Prairie Ag Co  •  12 Main St Annapolis, IL 62413  •  Internal Use Only',
    ]));
  });

  it('renders enabled billing, history, and extra hand-fill sections', async () => {
    await generateApplicatorSheetPdf(makeSheetData({
      billingSplits: [{ customerName: 'Smith Farm', acres: 40, percentOfJob: 100, phone: '555-0100' }],
      previousApplications: [{
        fieldId: 'field-1',
        fieldName: 'North 40',
        records: [{ date: '2026-07-01', summary: 'Atrazine (1 qt/ac)', applicator: 'Casey Crew' }],
      }],
    }), 'enhanced', null, {
      includeBillingSplits: true,
      includePreviousApplications: true,
      blankSections: 2,
      showBanner: true,
    });

    const renderedText = mockDoc.text.mock.calls.flat(Infinity).filter((value: unknown): value is string => typeof value === 'string');
    expect(renderedText).toContain('Billing Splits');
    expect(renderedText).toContain('Previous applications — North 40');
    expect(renderedText).toContain('Additional Application Record 1');
    expect(renderedText).toContain('Additional Application Record 2');
    expect(mockDoc.rect).toHaveBeenCalledWith(0, 0, 612, 56, 'F');
  });

  it('omits disabled optional sections and the company header band', async () => {
    await generateApplicatorSheetPdf(makeSheetData({
      billingSplits: [{ customerName: 'Smith Farm', acres: 40, percentOfJob: 100, phone: '555-0100' }],
      previousApplications: [{
        fieldId: 'field-1',
        fieldName: 'North 40',
        records: [{ date: '2026-07-01', summary: 'Atrazine (1 qt/ac)', applicator: 'Casey Crew' }],
      }],
    }), 'original', null, {
      includeBillingSplits: false,
      includePreviousApplications: false,
      blankSections: 0,
      showBanner: false,
    });

    const renderedText = mockDoc.text.mock.calls.flat(Infinity).filter((value: unknown): value is string => typeof value === 'string');
    expect(renderedText).not.toContain('Billing Splits');
    // Crews still need payer names and account numbers with the split table off (Mason 2026-11-25).
    expect(renderedText.some((t) => t.includes('Smith Farm (1001)'))).toBe(true);
    expect(renderedText).not.toContain('Previous applications — North 40');
    expect(renderedText).not.toContain('Additional Application Record 1');
    expect(renderedText).toContain('Job JOB-2026-001 — Original Applicator Report');
    expect(mockDoc.rect).not.toHaveBeenCalled();
  });
});

describe('generateApplicatorSheetPdf EPA column (KI-195)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pageCount = 1;
    mockDoc.lastAutoTable = { finalY: 300 };
  });

  it('prints the EPA Reg. No. the sheet data carries in every format, and a dash when there is none', async () => {
    const product = (name: string, epa: string | null) => ({
      product_name: name, rate_per_acre: 1, rate_unit: 'pt', total_applied: 40, total_unit: 'pt', total_gl_lb: '5 gal',
      product_form: null, rei_hours: 12, phi_days: 30, epa_registration: epa,
    });
    const autoTable = (await import('jspdf-autotable')).default as unknown as ReturnType<typeof vi.fn>;
    for (const format of ['original', 'enhanced', 'custom'] as const) {
      autoTable.mockClear();
      await generateApplicatorSheetPdf(makeSheetData({ products: [
        product('Kept', '100-1'), product('NoNumber', '—'), product('Old', 'Not recorded'), product('Blank', null),
      ] }), format, null);
      const chem = autoTable.mock.calls
        .map((c) => c[1] as { head: string[][]; body: string[][] })
        .find((o) => o.head?.[0]?.includes('Rate / Acre'));
      expect(chem).toBeDefined();
      expect(chem!.head[0].slice(0, 3)).toEqual(['Product', 'EPA Reg. No.', 'Rate / Acre']);
      expect(chem!.body.map((r) => r[1])).toEqual(['100-1', '—', 'Not recorded', '—']);
      expect(chem!.body.every((r) => r.length === chem!.head[0].length)).toBe(true);
    }
  });
});

describe('generateApplicatorSheetPdf rate column (#2920)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pageCount = 1;
    mockDoc.lastAutoTable = { finalY: 300 };
  });

  it('adds "/ac" only when the rate unit does not already carry it', async () => {
    const product = (name: string, unit: string | null) => ({
      product_name: name, rate_per_acre: 2, rate_unit: unit, total_applied: 40, total_unit: 'pt', total_gl_lb: '5 gal',
      product_form: null, rei_hours: 12, phi_days: 30, epa_registration: null,
    });
    const autoTable = (await import('jspdf-autotable')).default as unknown as ReturnType<typeof vi.fn>;
    autoTable.mockClear();
    await generateApplicatorSheetPdf(makeSheetData({ products: [
      product('Bare', 'pt'), product('Suffixed', 'pt/ac'), product('NoUnit', null),
    ] }), 'original', null);
    const chem = autoTable.mock.calls
      .map((c) => c[1] as { head: string[][]; body: string[][] })
      .find((o) => o.head?.[0]?.includes('Rate / Acre'));
    expect(chem!.body.map((r) => r[2])).toEqual(['2 pt/ac', '2 pt/ac', '2/ac']);
  });
});

describe('generateApplicatorSheetPdf safety sheet (Mason, 2026-11-24)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pageCount = 1;
    mockDoc.lastAutoTable = { finalY: 300 };
  });
  const product = (n: number, rei: number | null) => ({
    product_name: `TEST Product ${n}`, rate_per_acre: 1, rate_unit: 'pt', total_applied: 40, total_unit: 'pt', total_gl_lb: '5 gal',
    product_form: null, rei_hours: rei, phi_days: 30, epa_registration: null,
  });
  const safetyTable = async () => {
    const autoTable = (await import('jspdf-autotable')).default as unknown as ReturnType<typeof vi.fn>;
    return autoTable.mock.calls
      .map((c) => c[1] as { head: string[][]; body: string[][] })
      .find((o) => o.head?.[0]?.[3] === 'Signal Word');
  };

  it('prints no safety sheet unless it was chosen', async () => {
    await generateApplicatorSheetPdf(makeSheetData({ products: [product(1, 12)] }), 'enhanced', null);
    expect(await safetyTable()).toBeUndefined();
    expect(pageCount).toBe(1);
  });

  it('prints every product of a 40-product mix on its own sheet, "See label" where a value is not on file', async () => {
    const products = Array.from({ length: 40 }, (_, i) => product(i + 1, i === 0 ? null : 12));
    await generateApplicatorSheetPdf(makeSheetData({
      products,
      safety: products.map((p, i) => ({ product_name: p.product_name, epa_registration: i === 1 ? '100-1' : null, signal_word: i === 1 ? 'warning' : null,
        rei_hours: p.rei_hours, phi_days: p.phi_days })),
    }), 'original', null);
    const table = await safetyTable();
    expect(table!.head[0]).toEqual(['#', 'Product', 'EPA Reg. No.', 'Signal Word', 'REI', 'PHI']);
    expect(table!.body).toHaveLength(40);
    expect(table!.body[0]).toEqual(['1', 'TEST Product 1', 'See label', 'See label', 'See label', '30 d']);
    expect(table!.body[1]).toEqual(['2', 'TEST Product 2', '100-1', 'WARNING', '12 hr', '30 d']);
    expect(mockDoc.addPage).toHaveBeenCalledTimes(1); // its own sheet; autotable flows any overflow onto more pages
  });

  it('says safety could not be loaded when the read failed, instead of an empty table', async () => {
    await generateApplicatorSheetPdf(makeSheetData({ products: [product(1, 12)], safety: null }), 'original', null);
    expect(await safetyTable()).toBeUndefined();
    expect(mockDoc.addPage).toHaveBeenCalledTimes(1);
    expect(mockDoc.text.mock.calls.some((c) => String(c[0]).startsWith('Safety could not be loaded'))).toBe(true);
    expect(mockDoc.splitTextToSize.mock.calls.some((c) => String(c[0]).includes('From product records'))).toBe(false);
  });

  it('still prints REI and PHI on the safety sheet when a saved Custom layout hides those columns', async () => {
    const custom = { header: { company_name: '', phone: '', address: '', email: '' }, footer: '',
      columns: { crop: false, pest: false, rei: false, phi: false, total_applied: false, gl_lb: false } };
    const p = product(1, 12);
    await generateApplicatorSheetPdf(makeSheetData({ products: [p],
      safety: [{ product_name: p.product_name, epa_registration: null, signal_word: 'caution', rei_hours: 12, phi_days: 30 }] }),
    'custom', custom as never);
    expect((await safetyTable())!.body[0]).toEqual(['1', 'TEST Product 1', 'See label', 'CAUTION', '12 hr', '30 d']);
  });

  it('says the values come from product records on the print date, and a negative value is not on file', async () => {
    await generateApplicatorSheetPdf(makeSheetData({ products: [product(1, 12)], safety: [
      { product_name: 'TEST B', epa_registration: null, signal_word: null, rei_hours: -1, phi_days: 14 },
    ] }), 'original', null);
    expect((await safetyTable())!.body[0]).toEqual(['1', 'TEST B', 'See label', 'See label', 'See label', '14 d']);
    expect(mockDoc.splitTextToSize.mock.calls.some((c) => String(c[0]).includes(`From product records on ${new Date().toLocaleDateString()}`))).toBe(true);
  });
});

describe('generateApplicatorSheetPdf directions links', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pageCount = 1;
    mockDoc.lastAutoTable = { finalY: 300 };
    mockDoc.splitTextToSize.mockImplementation((text: string) => [text]);
  });

  it.each([
    { mapsOnly: false, hasHazards: true },
    { mapsOnly: true, hasHazards: true },
    { mapsOnly: true, hasHazards: false },
  ])('prints saved directions even without images ($mapsOnly, $hasHazards)', async ({ mapsOnly, hasHazards }) => {
    await generateApplicatorSheetPdf(makeSheetData({
      fields: [
        { stop: 1, field_name: 'North 40', county: null, state: null, acres: 40, crop: null, pest: null, location: { lat: 39.15, lng: -89.05 } },
        { stop: 2, field_name: 'No Pin', county: null, state: null, acres: 10, crop: null, pest: null, location: null },
        { stop: 3, field_name: 'South 80', county: null, state: null, acres: 80, crop: null, pest: null, location: { lat: 39.2, lng: -89.1 } },
      ].map((field) => hasHazards ? { ...field, hazards: { complete: true, markers: [] } } : field),
    }), 'original', null, { mapsOnly });
    expect(mockDoc.textWithLink.mock.calls.map((call) => (call[3] as { url: string }).url)).toEqual([
      'https://www.google.com/maps/dir/?api=1&destination=39.150000,-89.050000',
      'https://www.google.com/maps/dir/?api=1&destination=39.200000,-89.100000',
    ]);
    expect(mockDoc.textWithLink.mock.calls.every((call) => call[0] === 'Open field location in Google Maps')).toBe(true);
    const text = mockDoc.text.mock.calls.map((call) => call[0]).filter((value): value is string => typeof value === 'string');
    expect(text.filter((value) => value.startsWith('Stop '))).toEqual([
      'Stop 1 · North 40 · 39.150000, -89.050000  ',
      'Stop 2 · No Pin  Directions unavailable',
      'Stop 3 · South 80 · 39.200000, -89.100000  ',
    ]);
    expect(mockDoc.save).toHaveBeenCalledOnce();
  });

  it('shortens a long field name so the link stays on the page', async () => {
    mockDoc.getTextWidth.mockImplementation((text: string) => text.length * 5);
    const longName = 'A'.repeat(200);
    await generateApplicatorSheetPdf(makeSheetData({
      fields: [{ stop: 1, field_name: longName, county: null, state: null, acres: 1, crop: null, pest: null, location: { lat: 1, lng: 2 } }],
    }), 'original', null);
    const [label, linkX] = mockDoc.textWithLink.mock.calls[0] as [string, number];
    expect(linkX + label.length * 5).toBeLessThanOrEqual(612 - 40);
    mockDoc.getTextWidth.mockImplementation(() => 50);
  });

  it('does not invent a directions link when no field has a saved location', async () => {
    await generateApplicatorSheetPdf(makeSheetData(), 'original', null);
    expect(mockDoc.textWithLink).not.toHaveBeenCalled();
  });
});

describe('map pages only print', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pageCount = 1;
    mockDoc.lastAutoTable = { finalY: 300 };
    mockDoc.splitTextToSize.mockImplementation((text: string) => [text]);
  });

  it.each([false, true])('prints hidden hazards even without any map image (maps only: %s)', async (mapsOnly) => {
    const { default: autoTable } = await import('jspdf-autotable');
    const data = makeSheetData({
      maps: { overview: null, overviewTooDetailed: true, perField: [], tooDetailedFields: ['detailed-field'] },
      fieldMapPagesRequested: true,
      overviewMapRequested: true,
    });
    const [field] = data.fields;
    data.fields = [
      { ...field, field_id: 'detailed-field', hazards: { complete: false, markers: [
        { name: 'Washout', note: 'Stay west', pinIdentity: null, coordinates: null },
        { name: 'Well', note: 'Check north', pinIdentity: 'well-pin', coordinates: { lat: 39.1, lng: -89.2 } },
      ] } },
      { ...field, stop: 2, field_name: 'South', hazards: { complete: true, markers: [] } },
    ];

    await generateApplicatorSheetPdf(data, 'original', null, { mapsOnly });

    const table = vi.mocked(autoTable).mock.calls.map(([, options]) => options)
      .find((options) => {
        const header = options.head?.[0];
        return Array.isArray(header) && header.some((cell: unknown) => cell === 'Field hazards');
      });
    expect(table?.body).toEqual([
      ['1', 'North 40', 'Washout · Stay west · Pin could not be placed · Coordinates unavailable'],
      ['1', 'North 40', 'Well · Check north · Lat: 39.100000, Lng: -89.200000'],
      ['1', 'North 40', 'Obstacles could not be checked — confirm on site'],
      ['1', 'North 40', 'No picture: field too detailed'],
      ['2', 'South', 'None recorded'],
      ['2', 'South', 'Map picture unavailable for this stop'],
    ]);
    expect(mockDoc.addImage).not.toHaveBeenCalled();
    expect(mockDoc.text).toHaveBeenCalledWith('No overview picture: field boundaries too detailed', 40, expect.any(Number));
    expect(mockDoc.save).toHaveBeenCalledOnce();
  });
  const maps = {
    overview: 'data:image/png;base64,b3ZlcnZpZXc=',
    perField: [{ fieldId: 'field-1', sprayNumber: 1, fieldName: 'North 40', customerName: null, acres: 40,
      centroidLat: null, centroidLng: null, dataUrl: 'data:image/png;base64,ZmllbGQtMQ==' }],
  };

  it.each([false, true])('matches the picture label to its hazard and warns about missing pins (maps only: %s)', async (mapsOnly) => {
    const { default: autoTable } = await import('jspdf-autotable');
    const data = makeSheetData({
      overviewMapRequested: true,
      fieldMapPagesRequested: true,
      maps: { overview: null, perField: [{ ...maps.perField[0], hazardPins: [
        { identity: JSON.stringify(['saved-hazard', -89, 39]), label: 'A' },
        { identity: JSON.stringify(['well', -89.02, 39]), label: 'B' },
      ] }] },
    });
    data.fields[0].field_id = 'field-1';
    data.fields[0].hazards = { complete: true, markers: [
      { name: 'Washout', note: 'Stay west', pinIdentity: JSON.stringify(['saved-hazard', -89.01, 39]), coordinates: { lat: 39, lng: -89.01 } },
      { name: 'Well', note: 'Check north', pinIdentity: JSON.stringify(['well', -89.02, 39]), coordinates: { lat: 39, lng: -89.02 } },
    ] };

    await generateApplicatorSheetPdf(data, 'original', null, { mapsOnly });

    expect(mockDoc.text).toHaveBeenCalledWith('Overview map picture unavailable', 40, expect.any(Number));
    expect(autoTable).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ body: [
      ['1', 'North 40', 'Washout · Stay west · No pin on this map · Lat: 39.000000, Lng: -89.010000'],
      ['1', 'North 40', 'Pin B · Well · Check north'],
    ] }));
    expect(mockDoc.addImage).toHaveBeenCalled();
  });

  it('prints only the map pages, no job order, and drops the blank first page', async () => {
    const { default: autoTable } = await import('jspdf-autotable');
    await generateApplicatorSheetPdf(makeSheetData({ maps }),
      'enhanced', null, { mapsOnly: true });
    expect(autoTable).not.toHaveBeenCalled(); // no sheet tables on a maps-only print
    expect(mockDoc.deletePage).toHaveBeenCalledWith(1);
    expect(pageCount).toBe(2);
    expect(mockDoc.save).toHaveBeenCalledWith(expect.stringMatching(/^field-maps-/));
  });

  it('refuses a maps-only print with no maps instead of saving a blank page', async () => {
    await expect(generateApplicatorSheetPdf(makeSheetData({ maps: null }), 'original', null, { mapsOnly: true }))
      .rejects.toThrow(NO_MAP_PAGES_MESSAGE);
    expect(mockDoc.save).not.toHaveBeenCalled();
  });

  it('keeps the full sheet (tank contents) when maps-only is not asked for', async () => {
    const { default: autoTable } = await import('jspdf-autotable');
    await generateApplicatorSheetPdf(makeSheetData({ maps }), 'enhanced', null, {});
    expect(autoTable).toHaveBeenCalled();
    expect(mockDoc.deletePage).not.toHaveBeenCalled();
    expect(pageCount).toBe(3);
  });
});
