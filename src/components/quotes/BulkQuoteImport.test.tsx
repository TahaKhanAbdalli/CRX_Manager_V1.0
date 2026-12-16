/**
 * BulkQuoteImport.test.tsx — Basic render + behavior tests
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const mocks = vi.hoisted(() => {
  function chainable(resolveWith: unknown = { data: [], error: null }) {
    const builder: Record<string, unknown> = {};
    const self = () => builder;
    const methods = [
      'select','insert','update','upsert','delete',
      'eq','neq','gt','gte','lt','lte','like','ilike','is','in','or','not','match',
      'order','limit','range','single','maybeSingle',
      'csv','explain',
    ];
    for (const m of methods) builder[m] = vi.fn(self);
    // A list answers with its exact count, as the server does for a `{ count: 'exact' }` read, so a
    // paged read (fetchAllRows) stops after one page instead of asking for an empty second one.
    const withCount = (value: unknown) => {
      const v = value as { data?: unknown; count?: unknown } | null;
      return v && Array.isArray(v.data) && v.count === undefined ? { ...v, count: v.data.length } : value;
    };
    builder.then = vi.fn((resolve: (v: unknown) => void) => {
      Promise.resolve(withCount(resolveWith)).then(resolve);
      return builder;
    });
    return builder;
  }

  return {
    chainable,
    from: vi.fn((table: string) => {
      const dataByTable: Record<string, unknown[]> = {
        customers: [{ id: 'customer-1', farm_name: 'North Farm' }],
        products: [{ id: 'product-1', product_name: 'Roundup', sku: 'RU-1', current_cost: 10, inventory_unit: 'Gallon', unit_size: null }],
        unit_conversions: [{ unit: 'oz', factor_oz: 1 }, { unit: 'Gallon', factor_oz: 128 }],
      };
      return chainable({ data: dataByTable[table] ?? [], error: null });
    }),
    rpc: vi.fn((_name: string, _args: Record<string, unknown>) => Promise.resolve({ data: { quote_id: 'quote-1' }, error: null })),
    toast: vi.fn(),
    assertRpcResult: vi.fn((data: unknown) => data),
    logActivity: vi.fn(() => Promise.resolve()),
  };
});

vi.mock('../../lib/db', () => ({
  supabase: { from: mocks.from, rpc: mocks.rpc },
  assertRpcResult: mocks.assertRpcResult,
}));

vi.mock('../../lib/sentry', () => ({
  Sentry: { captureException: vi.fn() },
}));

vi.mock('../../lib/activityLogger', () => ({
  logActivity: mocks.logActivity,
}));

vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({
    profile: { id: 'user-1', full_name: 'Test User' },
  }),
}));

vi.mock('../../lib/documentOCR', () => ({
  processDocumentWithOCR: vi.fn(),
  isCSVFile: vi.fn(() => true),
  isOCRSupported: vi.fn(() => false),
}));

vi.mock('../ui/Toast', () => ({
  useToast: () => ({ toast: mocks.toast }),
}));

// A list as the server returns it: a read without .range() stops at the 1,000-row cap; a ranged
// read returns that page and the exact count (S12b).
function serverCapped(rows: Array<Record<string, unknown>>) {
  let from: number | null = null;
  let to: number | null = null;
  const builder = mocks.chainable() as Record<string, unknown>;
  builder.range = vi.fn((f: number, t: number) => { from = f; to = t; return builder; });
  builder.then = vi.fn((resolve: (v: unknown) => void) => {
    const page = from === null ? rows.slice(0, 1000) : rows.slice(from, (to ?? from) + 1);
    Promise.resolve({ data: page, error: null, count: rows.length }).then(resolve);
    return builder;
  });
  return builder;
}

async function importQuoteCsv(container: HTMLElement, csv: string, quoteNumber: RegExp) {
  const file = new File([csv], 'page.csv', { type: 'text/csv' });
  Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
  fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [file] } });
  await screen.findByText(/page\.csv/i);
  fireEvent.click(screen.getByRole('button', { name: /check file/i }));
  await screen.findByText(quoteNumber);
  fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));
}

async function checkCsv(container: HTMLElement, csv: string) {
  const file = new File([csv], 'review.csv', { type: 'text/csv' });
  Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
  fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [file] } });
  fireEvent.click(screen.getByRole('button', { name: /check file/i }));
  await screen.findByText(/ready to import/);
}

import BulkQuoteImport from './BulkQuoteImport';

describe('BulkQuoteImport', () => {
  const defaultProps = { open: true, onClose: vi.fn(), onSuccess: vi.fn() };
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.from.mockImplementation((table: string) => {
      const dataByTable: Record<string, unknown[]> = {
        customers: [{ id: 'customer-1', farm_name: 'North Farm' }],
        products: [{ id: 'product-1', product_name: 'Roundup', sku: 'RU-1', current_cost: 10, inventory_unit: 'Gallon', unit_size: null }],
        unit_conversions: [{ unit: 'oz', factor_oz: 1 }, { unit: 'Gallon', factor_oz: 128 }],
      };
      return mocks.chainable({ data: dataByTable[table] ?? [], error: null });
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it('renders when open', () => {
    render(<BulkQuoteImport {...defaultProps} />);
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Import quotes');
  });

  it('imports quoted customer, product and section names with mapped numeric cells intact', async () => {
    mocks.from.mockImplementation((table: string) => {
      const dataByTable: Record<string, unknown[]> = {
        customers: [{ id: 'customer-quoted', farm_name: 'Wells, "Family" Farms' }],
        products: [{ id: 'product-quoted', product_name: 'Mix, "A"', sku: 'MIX-A', inventory_unit: 'Gallon', is_active: true }],
        unit_conversions: [{ unit: 'oz', factor_oz: 1 }, { unit: 'Gallon', factor_oz: 128 }],
      };
      return mocks.chainable({ data: dataByTable[table] ?? [], error: null });
    });
    const { container } = render(<BulkQuoteImport {...defaultProps} />);
    const csv = '\uFEFF"Quote",Farm,Group,Item,Acreage,Unit Price,oz/acre,Notes\r\nQ-QUOTED,"Wells, ""Family"" Farms","Spring, East","Mix, ""A""",10,12.50,32,"Line one\r\nLine two"\r\n';
    const file = new File([csv], 'quoted.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));
    await screen.findByText(/Q-QUOTED/);
    expect(screen.getByText(/Wells, "Family" Farms/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));
    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
      p_quote_payload: expect.objectContaining({ customer_id: 'customer-quoted' }),
      p_sections: [expect.objectContaining({
        section_name: 'Spring, East',
        items: [expect.objectContaining({ product_id: 'product-quoted', acres: 10, price_per_unit: 12.5, actual_rate: 32, notes: 'Line one\r\nLine two', price_unit: 'Gallon' })],
      })],
    })));
  });

  it.each([
    ['unit_price_uom', 'Qt', /"unit_price_uom" is not a column the import reads/],
    ['Price-UOM', 'Qt', /"Price-UOM" is not a column the import reads/],
    ['PriceUnit', 'Qt', /"PriceUnit" is not a column the import reads/],
    ['Sold Per', 'Qt', /"Sold Per" is not a column the import reads/],
    ['Description', 'Quart jug', /"Description" is not a column the import reads/],
    ['Unit', 'Qt', /"Unit" is not a column the import reads/],
    ['', 'Qt', /Column 7 \(no header\) is not a column the import reads/],
    ['price_uom,price_unit', 'Qt,Gallon', /"price_unit" repeats price_unit/],
  ])('refuses a file whose unit columns cannot be trusted: %s', async (cols, vals, message) => {
    const { container } = render(<BulkQuoteImport {...defaultProps} />);
    const csv = `quote_number,customer_farm_name,product_name,acres,oz_per_acre,price_per_unit,${cols}\nQ-UOM,North Farm,Roundup,10,32,40,${vals}`;
    const file = new File([csv], 'uom.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringMatching(message)));
    expect(screen.queryByText(/Q-UOM/)).not.toBeInTheDocument();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  // Sol, v0.5.0 release review: a price stated per another unit is refused, never relabelled as the stock unit.
  it.each([['Qt', false], ['gallon', true]])('imports a CSV price unit %s only when it is the stock unit', async (unit, ok) => {
    mocks.from.mockImplementation((table: string) => {
      const dataByTable: Record<string, unknown[]> = {
        customers: [{ id: 'customer-1', farm_name: 'North Farm' }],
        products: [{ id: 'product-1', product_name: 'Roundup', sku: 'RU', inventory_unit: 'Gallon', is_active: true }],
        unit_conversions: [{ unit: 'oz', factor_oz: 1 }, { unit: 'Gallon', factor_oz: 128 }],
      };
      return mocks.chainable({ data: dataByTable[table] ?? [], error: null });
    });
    const { container } = render(<BulkQuoteImport {...defaultProps} />);
    const csv = `quote_number,customer_farm_name,product_name,acres,oz_per_acre,price_per_unit,price_unit\nQ-UNIT,North Farm,Roundup,10,32,10,${unit}`;
    const file = new File([csv], 'unit.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));
    await screen.findByText(/Q-UNIT/);
    fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));
    if (ok) {
      await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
        p_sections: [expect.objectContaining({ items: [expect.objectContaining({ price_per_unit: 10, price_unit: 'Gallon' })] })],
      })));
    } else {
      await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', 'Failed to import 1 quote(s)'));
      expect(await screen.findByText(/Price unit "Qt" for product Roundup must be its stock unit "Gallon"/)).toBeInTheDocument();
      expect(mocks.rpc).not.toHaveBeenCalledWith('save_quote', expect.anything());
    }
  });

  it.each(['Q-BAD,"Unclosed,Roundup', 'Q-BAD,Wells,Farm,Roundup'])('blocks malformed CSV before import: %s', async (row) => {
    const { container } = render(<BulkQuoteImport {...defaultProps} />);
    const csv = `quote_number,customer_farm_name,product_name\n${row}`;
    const file = new File([csv], 'bad.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringMatching(/CSV line 2:.*Correct the file/)));
    expect(screen.queryByRole('button', { name: /import \d+ quote/i })).not.toBeInTheDocument();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each([
    ['price_per_unit', '1,200.00'],
    ['price_per_unit', '20 dollars'],
    ['acres', '1,200'],
    ['actual_rate', '32oz'],
    ['tier', '1,000'],
    ['valid_days', '15 days'],
    ['price_per_unit', '0x10'],
    ['tier', '0x2'],
    ['valid_days', '0xF'],
    ['price_per_unit', '0b10'],
    ['price_per_unit', '0o10'],
    ['price_per_unit', '1e-999'],
    ['price_per_unit', '1.0000000000000001'],
    ['acres', '9007199254740993'],
    ['actual_rate', '-1'],
    ['price_per_unit', '-20'],
    ['price_per_unit', '1e308'],
    ['valid_days', '100000001'],
    ['valid_days', '3000000'], ['valid_days', '0'], ['valid_days', '1.5'],
    ['tier', '0'], ['tier', '1.5'],
  ])('rejects partial numeric conversion for %s=%s', async (field, value) => {
    const { container } = render(<BulkQuoteImport {...defaultProps} />);
    const csv = `quote_number,customer_farm_name,product_name,${field}\nQ-NUMBER,North Farm,Roundup,"${value}"`;
    const file = new File([csv], 'numeric.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));
    expect(await screen.findByText(/Invalid numeric fields:/)).toHaveTextContent(field);
    expect(screen.getByText(/Use plain numbers without thousands separators/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /import 0 quote/i })).toBeDisabled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each(['1.005', '0.145', '0.105'])('rejects sub-cent quote price %s before import', async (price) => {
    const { container } = render(<BulkQuoteImport {...defaultProps} />);
    const csv = `quote_number,customer_farm_name,product_name,acres,oz_per_acre,price_per_unit\nQ-CENTS,North Farm,Roundup,1,128,${price}`;
    const file = new File([csv], 'cents.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));
    expect(await screen.findByText(/prices must have no more than two decimal places/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /import 0 quote/i })).toBeDisabled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each([['.145', '128', '1', .15], ['.7', '384', '3.35', 7.04]])('rounds exact derived quantity for %s acres', async (acres, rate, price, expected) => {
    const { container } = render(<BulkQuoteImport {...defaultProps} />);
    const csv = `quote_number,customer_farm_name,product_name,acres,oz_per_acre,price_per_unit\nQ-FRACTION,North Farm,Roundup,${acres},${rate},${price}`;
    const file = new File([csv], 'fraction.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));
    await screen.findByText(/Q-FRACTION/);
    fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));
    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
      p_quote_payload: expect.objectContaining({ total_price: expected }),
    })));
  });

  it('blocks unsafe quote money before save_quote', async () => {
    const { container } = render(<BulkQuoteImport {...defaultProps} />);
    const csv = 'quote_number,customer_farm_name,product_name,acres,oz_per_acre,price_per_unit\nQ-RANGE,North Farm,Roundup,1e4,128,1e12';
    const file = new File([csv], 'range.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));
    await screen.findByText(/Q-RANGE/);
    fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));
    expect(await screen.findByText(/Imported money exceeds/)).toBeInTheDocument();
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_quote', expect.anything());
  });

  it('blocks sibling rows of a quote when one numeric price is invalid, including column aliases', async () => {
    const csv = 'Quote,Farm,Item,Unit Price\nQ-PARTIAL,North Farm,Roundup,20\nQ-PARTIAL,North Farm,Roundup,1.005';
    const { container } = render(<BulkQuoteImport {...defaultProps} />);
    const file = new File([csv], 'group-numeric.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));
    expect(await screen.findByText(/has another invalid row/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /import 0 quote/i })).toBeDisabled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('does not render when closed', () => {
    render(<BulkQuoteImport {...defaultProps} open={false} />);
    expect(screen.queryByRole('heading', { level: 2 })).not.toBeInTheDocument();
  });

  it('shows file upload instructions', () => {
    render(<BulkQuoteImport {...defaultProps} />);
    expect(screen.getByText('Drop a file here, or')).toBeInTheDocument();
    expect(screen.getByText('CSV')).toBeInTheDocument();
    expect(screen.getByText('What the file needs')).toBeInTheDocument();
    expect(screen.getByText(/If any row of a quote has a problem, that whole quote is left out/)).toBeInTheDocument();
  });

  it('routes uploaded quotes through save_quote instead of direct lifecycle table inserts', async () => {
    const onSuccess = vi.fn();
    const { container } = render(<BulkQuoteImport {...defaultProps} onSuccess={onSuccess} />);
    const csv = [
      'quote_number,customer_farm_name,section_name,product_name,acres,price_per_unit,oz_per_acre,rate_unit,status',
      'Q-100,North Farm,Spring,Roundup,10,20,32,Pint,draft',
    ].join('\n');
    const file = new File([csv], 'quotes.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });

    const input = container.querySelector('input[type="file"]');
    expect(input).toBeTruthy();
    fireEvent.change(input as HTMLInputElement, { target: { files: [file] } });
    await screen.findByText(/quotes\.csv/i);
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));

    await screen.findByText(/Q-100/);
    fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));

    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith('save_quote', expect.objectContaining({
      p_quote_id: null,
      p_performed_by: 'user-1',
      p_idempotency_key: expect.stringContaining('save_quote_bulk_import'),
    })));
    const saveQuoteArgs = mocks.rpc.mock.calls.find(([rpcName]) => rpcName === 'save_quote')?.[1] as {
      p_quote_payload: { quote_number: string; status: string };
      p_sections: Array<{ items: Array<Record<string, unknown>> }>;
    };
    expect(saveQuoteArgs.p_quote_payload).toEqual(expect.objectContaining({
      quote_number: 'Q-100',
      status: 'draft',
    }));
    expect(saveQuoteArgs.p_sections[0].items[0]).toEqual(expect.objectContaining({
      actual_rate: 32,
      rate_unit: 'oz',
      price_per_unit: 20,
      price_override: 20,
    }));
    expect(mocks.assertRpcResult).toHaveBeenCalledWith({ quote_id: 'quote-1' }, 'save_quote');
    expect(mocks.logActivity).toHaveBeenCalledWith(expect.objectContaining({
      event: 'quote_bulk_imported',
      performedBy: 'user-1',
      entityType: 'quote',
      entityId: 'quote-1',
      customerId: 'customer-1',
    }));
    expect(mocks.from).not.toHaveBeenCalledWith('quote_sections');
    expect(mocks.from).not.toHaveBeenCalledWith('quote_items');
    expect(onSuccess).toHaveBeenCalled();
  });

  it('rejects an ambiguous same-name Product before save_quote', async () => {
    mocks.from.mockImplementation((table: string) => {
      const dataByTable: Record<string, unknown[]> = {
        customers: [{ id: 'customer-1', farm_name: 'North Farm' }],
        products: [
          { id: 'product-a', product_name: 'Same Name', sku: 'SKU-A', is_active: true, inventory_unit: 'Gallon' },
          { id: 'product-b', product_name: 'Same Name', sku: 'SKU-B', is_active: true, inventory_unit: 'Gallon' },
        ],
        unit_conversions: [{ unit: 'oz', factor_oz: 1 }, { unit: 'Gallon', factor_oz: 128 }],
      };
      return mocks.chainable({ data: dataByTable[table] ?? [], error: null });
    });
    const { container } = render(<BulkQuoteImport {...defaultProps} />);
    const csv = [
      'quote_number,customer_farm_name,section_name,product_name,acres,price_per_unit,oz_per_acre,status',
      'Q-AMB,North Farm,Spring,Same Name,10,20,32,draft',
    ].join('\n');
    const file = new File([csv], 'ambiguous.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [file] },
    });
    await screen.findByText(/ambiguous\.csv/i);
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));
    await screen.findByText(/Q-AMB/);
    fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));

    await waitFor(() => expect(mocks.rpc).not.toHaveBeenCalledWith('save_quote', expect.anything()));
    expect(await screen.findByText(/Product\(s\) ambiguous - Same Name/)).toBeInTheDocument();
  });

  it('imports a line for a product past the first 1,000 in the catalog (S12b)', async () => {
    const catalog: Array<Record<string, unknown>> = Array.from({ length: 1000 }, (_, i) => ({
      id: `product-${i}`, product_name: `Filler ${i}`, sku: `FILL-${i}`, is_active: true, inventory_unit: 'Gallon',
    }));
    catalog.push({ id: 'product-late', product_name: 'Late Product', sku: 'SKU-LATE', is_active: true, inventory_unit: 'Gallon' });
    mocks.from.mockImplementation((table: string) => table === 'products'
      ? serverCapped(catalog)
      : mocks.chainable({ data: table === 'customers' ? [{ id: 'customer-1', farm_name: 'North Farm' }]
        : table === 'unit_conversions' ? [{ unit: 'oz', factor_oz: 1 }, { unit: 'Gallon', factor_oz: 128 }] : [], error: null }));
    const { container } = render(<BulkQuoteImport {...defaultProps} />);
    await importQuoteCsv(container, [
      'quote_number,customer_farm_name,section_name,product_name,acres,price_per_unit,oz_per_acre,status',
      'Q-LATE,North Farm,Spring,SKU-LATE,10,20,32,draft',
    ].join('\n'), /Q-LATE/);
    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith('save_quote', expect.anything()));
    const call = mocks.rpc.mock.calls.find(([name]) => name === 'save_quote');
    expect(JSON.stringify(call)).toContain('product-late');
  });

  it('refuses a quote whose customer name is shared by two customers, instead of picking one', async () => {
    mocks.from.mockImplementation((table: string) => {
      const dataByTable: Record<string, unknown[]> = {
        customers: [{ id: 'customer-1', farm_name: 'North Farm' }, { id: 'customer-2', farm_name: 'north farm ' }],
        products: [{ id: 'product-1', product_name: 'Roundup', sku: 'RU-1', inventory_unit: 'Gallon', unit_size: null }],
        unit_conversions: [{ unit: 'oz', factor_oz: 1 }, { unit: 'Gallon', factor_oz: 128 }],
      };
      return mocks.chainable({ data: dataByTable[table] ?? [], error: null });
    });
    const { container } = render(<BulkQuoteImport {...defaultProps} />);
    await importQuoteCsv(container, [
      'quote_number,customer_farm_name,section_name,product_name,acres,price_per_unit,oz_per_acre,status',
      'Q-TWIN,North Farm,Spring,Roundup,10,20,32,draft',
    ].join('\n'), /Q-TWIN/);
    expect(await screen.findByText(/More than one customer is named "North Farm"/)).toBeInTheDocument();
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_quote', expect.anything());
  });

  it('rejects a cross-field name/SKU collision before save_quote', async () => {
    mocks.from.mockImplementation((table: string) => {
      const dataByTable: Record<string, unknown[]> = {
        customers: [{ id: 'customer-1', farm_name: 'North Farm' }],
        products: [
          { id: 'product-name-x', product_name: 'Cross Identity', sku: 'NAME-X', is_active: true, inventory_unit: 'Gallon' },
          { id: 'product-sku-x', product_name: 'Other Product', sku: 'Cross Identity', is_active: true, inventory_unit: 'Gallon' },
        ],
        unit_conversions: [{ unit: 'oz', factor_oz: 1 }, { unit: 'Gallon', factor_oz: 128 }],
      };
      return mocks.chainable({ data: dataByTable[table] ?? [], error: null });
    });
    const { container } = render(<BulkQuoteImport {...defaultProps} />);
    const csv = [
      'quote_number,customer_farm_name,section_name,product_name,acres,price_per_unit,oz_per_acre,status',
      'Q-CROSS,North Farm,Spring,Cross Identity,10,20,32,draft',
    ].join('\n');
    const file = new File([csv], 'cross-field.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [file] },
    });
    await screen.findByText(/cross-field\.csv/i);
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));
    await screen.findByText(/Q-CROSS/);
    fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));

    expect(await screen.findByText(/ambiguous/i)).toBeInTheDocument();
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_quote', expect.anything());
  });

  it('uses a unique SKU to preserve the exact sibling UUID', async () => {
    mocks.from.mockImplementation((table: string) => {
      const dataByTable: Record<string, unknown[]> = {
        customers: [{ id: 'customer-1', farm_name: 'North Farm' }],
        products: [
          { id: 'product-a', product_name: 'Same Name', sku: 'SKU-A', is_active: true, inventory_unit: 'Gallon' },
          { id: 'product-b', product_name: 'Same Name', sku: 'SKU-B', is_active: true, inventory_unit: 'Gallon' },
        ],
        unit_conversions: [{ unit: 'oz', factor_oz: 1 }, { unit: 'Gallon', factor_oz: 128 }],
      };
      return mocks.chainable({ data: dataByTable[table] ?? [], error: null });
    });
    const { container } = render(<BulkQuoteImport {...defaultProps} />);
    const csv = [
      'quote_number,customer_farm_name,section_name,product_name,acres,price_per_unit,oz_per_acre,status',
      'Q-SKU,North Farm,Spring,SKU-B,10,20,32,draft',
    ].join('\n');
    const file = new File([csv], 'sku.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [file] },
    });
    await screen.findByText(/sku\.csv/i);
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));
    await screen.findByText(/Q-SKU/);
    fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));

    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith('save_quote', expect.anything()));
    const args = mocks.rpc.mock.calls.find(([name]) => name === 'save_quote')?.[1] as {
      p_sections: Array<{ items: Array<{ product_id: string }> }>;
    };
    expect(args.p_sections[0].items[0].product_id).toBe('product-b');
  });

  it('uses one canonical quote identity for casing and spacing variants', async () => {
    const { container } = render(<BulkQuoteImport {...defaultProps} />);
    const csv = [
      'quote_number,customer_farm_name,section_name,product_name,acres,price_per_unit,oz_per_acre,status',
      ' q-500 ,North Farm,Spring,Roundup,10,20,32,draft',
      'Q-500,North Farm,Spring,Roundup,5,20,32,draft',
    ].join('\n');
    const file = new File([csv], 'quotes.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });

    const input = container.querySelector('input[type="file"]');
    expect(input).toBeTruthy();
    fireEvent.change(input as HTMLInputElement, { target: { files: [file] } });
    await screen.findByText(/quotes\.csv/i);
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));

    await screen.findAllByText(/Q-500/);
    fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));

    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith('save_quote', expect.anything()));
    const saveQuoteArgs = mocks.rpc.mock.calls.find(([rpcName]) => rpcName === 'save_quote')?.[1] as {
      p_idempotency_key: string;
      p_quote_payload: { quote_number: string };
      p_sections: Array<{ items: Array<Record<string, unknown>> }>;
    };
    expect(saveQuoteArgs.p_quote_payload.quote_number).toBe('Q-500');
    expect(saveQuoteArgs.p_idempotency_key).toContain('Q-500');
    expect(saveQuoteArgs.p_sections[0].items).toHaveLength(2);
  });

  it('rejects normalized quote groups that reference multiple customers', async () => {
    mocks.from
      .mockImplementationOnce(() => mocks.chainable({
        data: [
          { id: 'customer-1', farm_name: 'North Farm' },
          { id: 'customer-2', farm_name: 'South Farm' },
        ],
        error: null,
      }))
      .mockImplementationOnce(() => mocks.chainable({
        data: [{ id: 'product-1', product_name: 'Roundup', sku: 'RU-1', current_cost: 10, inventory_unit: 'Gallon', unit_size: null }],
        error: null,
      }))
      .mockImplementationOnce(() => mocks.chainable({
        data: [{ unit: 'oz', factor_oz: 1 }, { unit: 'Gallon', factor_oz: 128 }],
        error: null,
      }));
    const onSuccess = vi.fn();
    const { container } = render(<BulkQuoteImport {...defaultProps} onSuccess={onSuccess} />);
    const csv = [
      'quote_number,customer_farm_name,section_name,product_name,acres,price_per_unit,oz_per_acre,status',
      ' q-525 ,North Farm,Spring,Roundup,10,20,32,draft',
      'Q-525,South Farm,Spring,Roundup,5,20,32,draft',
    ].join('\n');
    const file = new File([csv], 'quotes.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });

    const input = container.querySelector('input[type="file"]');
    expect(input).toBeTruthy();
    fireEvent.change(input as HTMLInputElement, { target: { files: [file] } });
    await screen.findByText(/quotes\.csv/i);
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));

    await screen.findAllByText(/Q-525/);
    fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));

    await screen.findByText(/Rows reference multiple customers - North Farm, South Farm/);
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_quote', expect.anything());
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('uses product unit_size when inventory_unit is blank', async () => {
    mocks.from
      .mockImplementationOnce(() => mocks.chainable({
        data: [{ id: 'customer-1', farm_name: 'North Farm' }],
        error: null,
      }))
      .mockImplementationOnce(() => mocks.chainable({
        data: [{ id: 'product-1', product_name: 'Roundup', sku: 'RU-1', current_cost: 10, inventory_unit: null, unit_size: 'Gallon' }],
        error: null,
      }))
      .mockImplementationOnce(() => mocks.chainable({
        data: [{ unit: 'oz', factor_oz: 1 }, { unit: 'Gallon', factor_oz: 128 }],
        error: null,
      }));
    const { container } = render(<BulkQuoteImport {...defaultProps} />);
    const csv = [
      'quote_number,customer_farm_name,product_name,acres,price_per_unit,oz_per_acre,status',
      'Q-550,North Farm,Roundup,10,20,32,draft',
    ].join('\n');
    const file = new File([csv], 'quotes.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });

    const input = container.querySelector('input[type="file"]');
    expect(input).toBeTruthy();
    fireEvent.change(input as HTMLInputElement, { target: { files: [file] } });
    await screen.findByText(/quotes\.csv/i);
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));

    await screen.findByText(/Q-550/);
    fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));

    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith('save_quote', expect.anything()));
    expect(screen.queryByText(/Unsupported inventory unit/i)).not.toBeInTheDocument();
  });

  it('uses a different retry key when the same quote number has changed payload content', async () => {
    mocks.rpc
      .mockResolvedValueOnce({ data: null, error: { message: 'dropped response' } } as never)
      .mockResolvedValueOnce({ data: { quote_id: 'quote-1' }, error: null });
    const { container } = render(<BulkQuoteImport {...defaultProps} />);
    const firstNote = '\u{1F601}';
    const secondNote = '\u{1F602}';
    const firstCsv = [
      'quote_number,customer_farm_name,product_name,acres,price_per_unit,oz_per_acre,status,notes',
      `Q-800,North Farm,Roundup,10,20,32,draft,${firstNote}`,
    ].join('\n');
    const secondCsv = [
      'quote_number,customer_farm_name,product_name,acres,price_per_unit,oz_per_acre,status,notes',
      `Q-800,North Farm,Roundup,10,20,32,draft,${secondNote}`,
    ].join('\n');
    const input = container.querySelector('input[type="file"]');
    expect(input).toBeTruthy();

    const firstFile = new File([firstCsv], 'quotes.csv', { type: 'text/csv' });
    Object.defineProperty(firstFile, 'text', { value: () => Promise.resolve(firstCsv) });
    fireEvent.change(input as HTMLInputElement, { target: { files: [firstFile] } });
    await screen.findByText(/quotes\.csv/i);
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));
    await screen.findByText(/Q-800/);
    fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));
    await screen.findByText(/dropped response/);

    const firstSaveQuoteArgs = mocks.rpc.mock.calls.find(([rpcName]) => rpcName === 'save_quote')?.[1] as {
      p_idempotency_key: string;
    };

    const closeButtons = screen.getAllByRole('button', { name: /close/i });
    fireEvent.click(closeButtons[closeButtons.length - 1]);
    const retryInput = container.querySelector('input[type="file"]');
    expect(retryInput).toBeTruthy();
    const secondFile = new File([secondCsv], 'quotes.csv', { type: 'text/csv' });
    Object.defineProperty(secondFile, 'text', { value: () => Promise.resolve(secondCsv) });
    fireEvent.change(retryInput as HTMLInputElement, { target: { files: [secondFile] } });
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));
    await screen.findByText(/Q-800/);
    fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));

    await waitFor(() => expect(mocks.rpc.mock.calls.filter(([rpcName]) => rpcName === 'save_quote')).toHaveLength(2));
    const saveQuoteCalls = mocks.rpc.mock.calls.filter(([rpcName]) => rpcName === 'save_quote');
    const secondSaveQuoteArgs = saveQuoteCalls[1][1] as { p_idempotency_key: string };
    expect(firstSaveQuoteArgs.p_idempotency_key).toContain('Q-800');
    expect(secondSaveQuoteArgs.p_idempotency_key).toContain('Q-800');
    expect(secondSaveQuoteArgs.p_idempotency_key).not.toBe(firstSaveQuoteArgs.p_idempotency_key);
  });

  it('reuses the retry key when the same failed import is reselected later', async () => {
    vi.spyOn(Date, 'now')
      .mockReturnValueOnce(new Date('2026-01-01T00:00:00.000Z').getTime())
      .mockReturnValueOnce(new Date('2026-01-02T00:00:00.000Z').getTime());
    mocks.from
      .mockImplementationOnce(() => mocks.chainable({
        data: [{ id: 'customer-1', farm_name: 'North Farm' }],
        error: null,
      }))
      .mockImplementationOnce(() => mocks.chainable({
        data: [{ id: 'product-1', product_name: 'Roundup', sku: 'RU-1', current_cost: 10, inventory_unit: 'Gallon', unit_size: null }],
        error: null,
      }))
      .mockImplementationOnce(() => mocks.chainable({
        data: [{ unit: 'oz', factor_oz: 1 }, { unit: 'Gallon', factor_oz: 128 }],
        error: null,
      }))
      .mockImplementationOnce(() => mocks.chainable({
        data: [],
        error: null,
      }))
      .mockImplementationOnce(() => mocks.chainable({
        data: [{ id: 'customer-1', farm_name: 'North Farm' }],
        error: null,
      }))
      .mockImplementationOnce(() => mocks.chainable({
        data: [{ id: 'product-1', product_name: 'Roundup', sku: 'RU-1', current_cost: 11, inventory_unit: 'Gallon', unit_size: null }],
        error: null,
      }))
      .mockImplementationOnce(() => mocks.chainable({
        data: [{ unit: 'oz', factor_oz: 1 }, { unit: 'Gallon', factor_oz: 128 }],
        error: null,
      }));
    mocks.rpc
      .mockResolvedValueOnce({ data: null, error: { message: 'dropped response' } } as never)
      .mockResolvedValueOnce({ data: { quote_id: 'quote-1' }, error: null });
    const { container } = render(<BulkQuoteImport {...defaultProps} />);
    const csv = [
      'quote_number,customer_farm_name,product_name,acres,price_per_unit,oz_per_acre,status',
      'Q-825,North Farm,Roundup,10,20,32,draft',
    ].join('\n');
    const input = container.querySelector('input[type="file"]');
    expect(input).toBeTruthy();

    const firstFile = new File([csv], 'quotes.csv', { type: 'text/csv' });
    Object.defineProperty(firstFile, 'text', { value: () => Promise.resolve(csv) });
    fireEvent.change(input as HTMLInputElement, { target: { files: [firstFile] } });
    await screen.findByText(/quotes\.csv/i);
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));
    await screen.findByText(/Q-825/);
    fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));
    await screen.findByText(/dropped response/);

    const firstSaveQuoteArgs = mocks.rpc.mock.calls.find(([rpcName]) => rpcName === 'save_quote')?.[1] as {
      p_idempotency_key: string;
    };

    const closeButtons = screen.getAllByRole('button', { name: /close/i });
    fireEvent.click(closeButtons[closeButtons.length - 1]);
    const retryInput = container.querySelector('input[type="file"]');
    expect(retryInput).toBeTruthy();
    const secondFile = new File([csv], 'quotes.csv', { type: 'text/csv' });
    Object.defineProperty(secondFile, 'text', { value: () => Promise.resolve(csv) });
    fireEvent.change(retryInput as HTMLInputElement, { target: { files: [secondFile] } });
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));
    await screen.findByText(/Q-825/);
    fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));

    await waitFor(() => expect(mocks.rpc.mock.calls.filter(([rpcName]) => rpcName === 'save_quote')).toHaveLength(2));
    const saveQuoteCalls = mocks.rpc.mock.calls.filter(([rpcName]) => rpcName === 'save_quote');
    const secondSaveQuoteArgs = saveQuoteCalls[1][1] as { p_idempotency_key: string };
    expect(firstSaveQuoteArgs.p_idempotency_key).toContain('Q-825');
    expect(secondSaveQuoteArgs.p_idempotency_key).toBe(firstSaveQuoteArgs.p_idempotency_key);
  });

  it('rejects a new import when a case-only quote number variant already exists', async () => {
    mocks.from
      .mockImplementationOnce(() => mocks.chainable({
        data: [{ id: 'customer-1', farm_name: 'North Farm' }],
        error: null,
      }))
      .mockImplementationOnce(() => mocks.chainable({
        data: [{ id: 'product-1', product_name: 'Roundup', sku: 'RU-1', current_cost: 10, inventory_unit: 'Gallon', unit_size: null }],
        error: null,
      }))
      .mockImplementationOnce(() => mocks.chainable({
        data: [{ unit: 'oz', factor_oz: 1 }, { unit: 'Gallon', factor_oz: 128 }],
        error: null,
      }))
      .mockImplementationOnce(() => mocks.chainable({
        data: [{ quote_number: 'q-850' }],
        error: null,
      }));
    const onSuccess = vi.fn();
    const { container } = render(<BulkQuoteImport {...defaultProps} onSuccess={onSuccess} />);
    const csv = [
      'quote_number,customer_farm_name,product_name,acres,price_per_unit,oz_per_acre,status',
      'q-850,North Farm,Roundup,10,20,32,draft',
    ].join('\n');
    const file = new File([csv], 'quotes.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });

    const input = container.querySelector('input[type="file"]');
    expect(input).toBeTruthy();
    fireEvent.change(input as HTMLInputElement, { target: { files: [file] } });
    await screen.findByText(/quotes\.csv/i);
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));

    await screen.findByText(/Q-850/);
    fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));

    await screen.findByText(/Quote number already exists\. Existing case variant\(s\): q-850/);
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_quote', expect.anything());
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('escapes wildcard characters when checking existing quote numbers', async () => {
    const quotesBuilder = mocks.chainable({
      data: [],
      error: null,
    });
    mocks.from
      .mockImplementationOnce(() => mocks.chainable({
        data: [{ id: 'customer-1', farm_name: 'North Farm' }],
        error: null,
      }))
      .mockImplementationOnce(() => mocks.chainable({
        data: [{ id: 'product-1', product_name: 'Roundup', sku: 'RU-1', current_cost: 10, inventory_unit: 'Gallon', unit_size: null }],
        error: null,
      }))
      .mockImplementationOnce(() => mocks.chainable({
        data: [{ unit: 'oz', factor_oz: 1 }, { unit: 'Gallon', factor_oz: 128 }],
        error: null,
      }))
      .mockImplementationOnce(() => quotesBuilder);

    const { container } = render(<BulkQuoteImport {...defaultProps} />);
    const csv = [
      'quote_number,customer_farm_name,product_name,acres,price_per_unit,oz_per_acre,status',
      'q_8%50,North Farm,Roundup,10,20,32,draft',
    ].join('\n');
    const file = new File([csv], 'quotes.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });

    const input = container.querySelector('input[type="file"]');
    expect(input).toBeTruthy();
    fireEvent.change(input as HTMLInputElement, { target: { files: [file] } });
    await screen.findByText(/quotes\.csv/i);
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));

    await screen.findByText(/Q_8%50/);
    fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));

    await waitFor(() => expect(quotesBuilder.ilike).toHaveBeenCalledWith('quote_number', 'Q\\_8\\%50'));
    expect(mocks.rpc).toHaveBeenCalledWith('save_quote', expect.anything());
  });

  it('does not fail an acknowledged import when activity logging fails', async () => {
    mocks.logActivity.mockRejectedValueOnce(new Error('activity down'));
    const onSuccess = vi.fn();
    const { container } = render(<BulkQuoteImport {...defaultProps} onSuccess={onSuccess} />);
    const csv = [
      'quote_number,customer_farm_name,product_name,acres,price_per_unit,oz_per_acre,status',
      'Q-600,North Farm,Roundup,10,20,32,draft',
    ].join('\n');
    const file = new File([csv], 'quotes.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });

    const input = container.querySelector('input[type="file"]');
    expect(input).toBeTruthy();
    fireEvent.change(input as HTMLInputElement, { target: { files: [file] } });
    await screen.findByText(/quotes\.csv/i);
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));

    await screen.findByText(/Q-600/);
    fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));

    await screen.findByText(/1 quote imported/);
    expect(screen.getByText(/Quote Q-600: Created with 1 items/)).toBeInTheDocument();
    expect(onSuccess).toHaveBeenCalled();
  });

  it('rejects a quote when any grouped product is unknown', async () => {
    const onSuccess = vi.fn();
    const { container } = render(<BulkQuoteImport {...defaultProps} onSuccess={onSuccess} />);
    const csv = [
      'quote_number,customer_farm_name,product_name,acres,price_per_unit,oz_per_acre,status',
      'Q-300,North Farm,Roundup,10,20,32,draft',
      'Q-300,North Farm,Missing Product,10,20,32,draft',
    ].join('\n');
    const file = new File([csv], 'quotes.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });

    const input = container.querySelector('input[type="file"]');
    expect(input).toBeTruthy();
    fireEvent.change(input as HTMLInputElement, { target: { files: [file] } });
    await screen.findByText(/quotes\.csv/i);
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));

    await screen.findAllByText(/Q-300/);
    fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));

    await screen.findByText(/Product\(s\) not found - Missing Product/);
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_quote', expect.anything());
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('rejects unsupported unit conversions before calling save_quote', async () => {
    const onSuccess = vi.fn();
    const { container } = render(<BulkQuoteImport {...defaultProps} onSuccess={onSuccess} />);
    const csv = [
      'quote_number,customer_farm_name,product_name,acres,price_per_unit,actual_rate,rate_unit,status',
      'Q-700,North Farm,Roundup,10,20,2,Jug,draft',
    ].join('\n');
    const file = new File([csv], 'quotes.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });

    const input = container.querySelector('input[type="file"]');
    expect(input).toBeTruthy();
    fireEvent.change(input as HTMLInputElement, { target: { files: [file] } });
    await screen.findByText(/quotes\.csv/i);
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));

    await screen.findByText(/Q-700/);
    fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));

    await screen.findByText(/Unsupported rate unit "Jug"/);
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_quote', expect.anything());
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('rejects actual_rate rows that omit rate_unit before calling save_quote', async () => {
    const onSuccess = vi.fn();
    const { container } = render(<BulkQuoteImport {...defaultProps} onSuccess={onSuccess} />);
    const csv = [
      'quote_number,customer_farm_name,product_name,acres,price_per_unit,actual_rate,status',
      'Q-710,North Farm,Roundup,10,20,2,draft',
    ].join('\n');
    const file = new File([csv], 'quotes.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });

    const input = container.querySelector('input[type="file"]');
    expect(input).toBeTruthy();
    fireEvent.change(input as HTMLInputElement, { target: { files: [file] } });
    await screen.findByText(/quotes\.csv/i);
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));

    await screen.findByText(/Q-710/);
    fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));

    await screen.findByText(/Rate unit is required when actual_rate is supplied/);
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_quote', expect.anything());
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('rejects non-draft quote status during parse', async () => {
    const { container } = render(<BulkQuoteImport {...defaultProps} />);
    const csv = [
      'quote_number,customer_farm_name,product_name,status',
      'Q-200,North Farm,Roundup,sent',
    ].join('\n');
    const file = new File([csv], 'quotes.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });

    const input = container.querySelector('input[type="file"]');
    expect(input).toBeTruthy();
    fireEvent.change(input as HTMLInputElement, { target: { files: [file] } });
    await screen.findByText(/quotes\.csv/i);
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));

    await screen.findByText(/unsupported status/i);
    expect(screen.getByText(/draft quotes/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /import 0 quote/i })).toBeDisabled();
  });

  it('rejects the whole quote when one grouped row is invalid', async () => {
    const { container } = render(<BulkQuoteImport {...defaultProps} />);
    const csv = [
      'quote_number,customer_farm_name,product_name,acres,status',
      'Q-400,North Farm,Roundup,10,draft',
      'Q-400,North Farm,Roundup,10,accepted',
    ].join('\n');
    const file = new File([csv], 'quotes.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });

    const input = container.querySelector('input[type="file"]');
    expect(input).toBeTruthy();
    fireEvent.change(input as HTMLInputElement, { target: { files: [file] } });
    await screen.findByText(/quotes\.csv/i);
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));

    await screen.findByText(/unsupported status/i);
    expect(screen.getByText(/another invalid row/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /import 0 quote/i })).toBeDisabled();
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_quote', expect.anything());
  });

  it('drops a late check of the old file after a new file is chosen, so Import saves only the new file', async () => {
    const { container } = render(<BulkQuoteImport {...defaultProps} />);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const header = 'quote_number,customer_farm_name,product_name,acres';
    const csvA = `${header}\nQ-OLD-A,North Farm,Roundup,10`;
    const csvB = `${header}\nQ-NEW-B,North Farm,Roundup,10`;
    let finishA: (text: string) => void = () => {};
    const fileA = new File([csvA], 'first.csv', { type: 'text/csv' });
    Object.defineProperty(fileA, 'text', { value: () => new Promise<string>((done) => { finishA = done; }) });
    const fileB = new File([csvB], 'second.csv', { type: 'text/csv' });
    Object.defineProperty(fileB, 'text', { value: () => Promise.resolve(csvB) });

    fireEvent.change(input, { target: { files: [fileA] } });
    await screen.findByText(/first\.csv/i);
    fireEvent.click(screen.getByRole('button', { name: /check file/i }));
    fireEvent.change(input, { target: { files: [fileB] } });
    await screen.findByText(/second\.csv/i);

    finishA(csvA);
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText(/Q-OLD-A/)).not.toBeInTheDocument();
    const check = screen.getByRole('button', { name: /check file/i });
    expect(check).toBeEnabled();

    fireEvent.click(check);
    await screen.findByText(/Q-NEW-B/);
    expect(screen.queryByText(/Q-OLD-A/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /import 1 quote/i }));
    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith('save_quote', expect.anything()));
    const saved = mocks.rpc.mock.calls
      .filter(([name]) => name === 'save_quote')
      .map(([, args]) => (args as { p_quote_payload: { quote_number: string } }).p_quote_payload.quote_number);
    expect(saved).toEqual(['Q-NEW-B']);
  });

  describe('three-step layout', () => {
    it('downloads a sample CSV whose every column parses, failing only on unknown customers', async () => {
      let sample: Blob | undefined;
      vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => { sample = blob as Blob; return 'blob:sample'; });
      const clicked: string[] = [];
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { clicked.push(this.download); });
      const { container } = render(<BulkQuoteImport {...defaultProps} />);
      fireEvent.click(screen.getByRole('button', { name: 'Download sample CSV' }));
      expect(clicked).toEqual(['crx-quote-import-sample.csv']);
      const csv = await sample!.text();
      const header = csv.split('\n')[0].split(',');
      expect(header.slice(0, 3)).toEqual(['quote_number', 'customer_farm_name', 'product_name']);
      expect([...header].sort()).toEqual([
        'acres', 'actual_rate', 'customer_farm_name', 'footer_notes', 'header_notes', 'notes', 'oz_per_acre',
        'price_per_unit', 'price_unit', 'product_name', 'quote_number', 'rate_unit', 'section_name', 'status', 'tier', 'valid_days',
      ]);

      await checkCsv(container, csv);
      expect(screen.getByText('2 quotes ready to import')).toBeInTheDocument();
      expect(screen.queryByText(/need fixing/)).not.toBeInTheDocument();
      expect(mocks.toast).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Import 2 quotes' }));
      expect(await screen.findAllByText(/Customer\(s\) not found - Sample/)).toHaveLength(2);
      expect(mocks.rpc).not.toHaveBeenCalledWith('save_quote', expect.anything());
    });

    it('groups ready rows into one card per quote', async () => {
      const { container } = render(<BulkQuoteImport {...defaultProps} />);
      await checkCsv(container, [
        'quote_number,customer_farm_name,section_name,product_name,acres,price_per_unit',
        'Q-1,North Farm,Corn,Sample A,120,12.4',
        'Q-2,South Farm,,Sample C,80,',
        'Q-1,North Farm,Corn,Sample B,120,38',
      ].join('\n'));
      const first = screen.getByText('Q-1').closest('details') as HTMLElement;
      const second = screen.getByText('Q-2').closest('details') as HTMLElement;
      expect(first).toHaveAttribute('open');
      expect(second).not.toHaveAttribute('open');
      expect(within(first).getByText('North Farm')).toBeInTheDocument();
      expect(within(first).getByText('2 products')).toBeInTheDocument();
      expect(within(first).getByText('Sample A')).toBeInTheDocument();
      expect(within(first).getByText('Sample B')).toBeInTheDocument();
      expect(within(second).getByText('1 product')).toBeInTheDocument();
      expect(within(second).getByText('Sample C')).toBeInTheDocument();
      expect(within(second).getAllByText(/Price list/).length).toBeGreaterThan(0);
      expect(screen.getByRole('button', { name: /^Ready/ })).toHaveAttribute('aria-pressed', 'true');
    });

    it('lists rows that need fixing by row number with the unchanged error', async () => {
      const { container } = render(<BulkQuoteImport {...defaultProps} />);
      await checkCsv(container, [
        'quote_number,customer_farm_name,product_name,status',
        'Q-1,North Farm,Roundup,draft',
        'Q-9,North Farm,Roundup,sent',
        ',North Farm,Roundup,draft',
      ].join('\n'));
      expect(screen.getByText('2 rows need fixing')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /^Needs fixing/ }));
      expect(screen.getByRole('button', { name: /^Needs fixing/ })).toHaveAttribute('aria-pressed', 'true');
      const rowThree = screen.getByText('Row 3').closest('li') as HTMLElement;
      expect(within(rowThree).getByText('Q-9')).toBeInTheDocument();
      expect(within(rowThree).getByText('Unsupported status. Bulk quote imports may only create draft quotes.')).toBeInTheDocument();
      const rowFour = screen.getByText('Row 4').closest('li') as HTMLElement;
      expect(within(rowFour).getByText('no quote number')).toBeInTheDocument();
      expect(within(rowFour).getByText('Missing required fields (quote_number, customer_farm_name, or product_name)')).toBeInTheDocument();
    });

    it('opens on Needs fixing when every row is invalid', async () => {
      const { container } = render(<BulkQuoteImport {...defaultProps} />);
      await checkCsv(container, 'quote_number,customer_farm_name,product_name,status\nQ-9,North Farm,Roundup,sent');
      expect(screen.getByRole('button', { name: /^Needs fixing/ })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByText('Row 2')).toBeInTheDocument();
    });

    it('labels the import button with the number of unique valid quotes', async () => {
      const { container } = render(<BulkQuoteImport {...defaultProps} />);
      await checkCsv(container, [
        'quote_number,customer_farm_name,product_name',
        'Q-1,North Farm,Roundup',
        'q-1 ,North Farm,Roundup',
        'Q-2,North Farm,Roundup',
      ].join('\n'));
      expect(screen.getByText('2 quotes ready to import')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Import 2 quotes' })).toBeEnabled();
    });

    it('uses no blue or indigo classes', () => {
      const source = readFileSync(resolve(process.cwd(), 'src/components/quotes/BulkQuoteImport.tsx'), 'utf8');
      expect(source).not.toMatch(/\b(?:bg|text|border|ring|from|to|via|fill|stroke)-(?:blue|indigo|sky)-/);
    });
  });
});
