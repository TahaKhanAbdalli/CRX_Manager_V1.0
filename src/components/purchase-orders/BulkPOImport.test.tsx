/**
 * BulkPOImport.test.tsx — Basic render + behavior tests
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  rpc: vi.fn(),
  abortSignal: vi.fn(),
  processDocumentWithOCR: vi.fn(),
  toast: vi.fn(),
  role: 'admin',
}));

// Fully chainable Supabase query-builder mock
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
  builder.then = vi.fn((resolve: (v: unknown) => void) => {
    Promise.resolve(resolveWith).then(resolve);
    return builder;
  });
  return builder;
}

// Mimics PostgREST's 1,000-row cap: an unranged read gets only the first 1,000 rows.
function serverCapped(rows: Array<Record<string, unknown>>) {
  let from: number | null = null;
  let to: number | null = null;
  const builder = chainable();
  builder.range = vi.fn((f: number, t: number) => { from = f; to = t; return builder; });
  builder.then = vi.fn((resolve: (v: unknown) => void) => {
    const page = from === null ? rows.slice(0, 1000) : rows.slice(from, (to ?? from) + 1);
    Promise.resolve({ data: page, error: null, count: rows.length }).then(resolve);
    return builder;
  });
  return builder;
}

// Fixtures already carry cost; the admin cost read (get_admin_cost_fields) passes rows through.
vi.mock('../../lib/costFields', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/costFields')>()),
  withAdminCost: async (_table: string, row: unknown) => row,
  withAdminCosts: async (_table: string, rows: readonly unknown[]) => [...rows],
  withAdminNestedCosts: async (_table: string, rows: readonly unknown[]) => [...rows],
}));

vi.mock('../../lib/db', () => ({
  supabase: { from: mocks.from, rpc: (...args: unknown[]) => ({ abortSignal: (signal: AbortSignal) => {
    mocks.abortSignal(signal);
    return mocks.rpc(...args);
  } }) },
  assertRpcResult: (value: unknown) => value,
}));

vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({
    profile: { id: 'user-1', full_name: 'Test User', role: mocks.role },
  }),
}));

vi.mock('../../lib/documentOCR', () => ({
  processDocumentWithOCR: mocks.processDocumentWithOCR,
  isOCRSupported: vi.fn(() => true),
}));

vi.mock('../../lib/activityLogger', () => ({
  logActivity: vi.fn(),
}));

vi.mock('../ui/Toast', () => ({
  useToast: () => ({ toast: mocks.toast }),
}));

import BulkPOImport from './BulkPOImport';
import {
  buildBulkPOIntentKey,
  ensurePendingBulkPOIntent,
  markBulkPOIntentImported,
  savePendingBulkPOIntents,
} from '../../lib/bulkPOImportRetry';

describe('BulkPOImport', () => {
  const defaultProps = { open: true, onClose: vi.fn(), onSuccess: vi.fn() };
  const product = {
    id: 'product-1',
    product_name: 'Atrazine 4L',
    sku: 'ATR-4L',
    vendor: 'Vendor A',
    unit_size: 'GAL',
    current_cost: 10,
    is_active: true,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rpc.mockReset();
    mocks.role = 'admin';
    localStorage.clear();
    mocks.from.mockReturnValue(chainable({ data: [product], error: null }));
    mocks.processDocumentWithOCR.mockImplementation(async (file: File) => ({
      success: true,
      raw_text: 'parsed',
      document_type: 'purchase_order',
      parsed_data: {
        vendor_name: 'Vendor A',
        invoice_number: file.name,
        invoice_date: '2026-07-16',
        items: [{ product_name: product.product_name, quantity: 2, unit_cost_text: '10', extended_total_text: '20.00', hasTotal: true, unit_size: 'GAL' }],
      },
      confidence: 1,
      processing_time_ms: 1,
    }));
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === 'save_purchase_order') {
        return { data: { po_id: 'po-1', status: 'saved', po_number: 'PO-1001' }, error: null };
      }
      return { data: null, error: new Error(`Unexpected RPC: ${name}`) };
    });
  });

  it('CRX-3774 selects invented PDF and image files through the file chooser', async () => {
    const { container } = render(<BulkPOImport {...defaultProps} />);
    const input = container.querySelector('input[type=file]') as HTMLInputElement;
    expect(input).toBeInTheDocument();
    expect(input.multiple).toBe(true);
    expect(input.accept).toBe('.pdf,.jpg,.jpeg,.png,.webp,image/*');

    const instruction = await screen.findByText(/click to upload/i);
    const label = instruction.closest('label');
    expect(label).toBeVisible();
    expect(label?.htmlFor).toBe(input.id);
    expect(screen.getByText('PDF or image files (max 10MB each)')).toBeVisible();
    const clickInstruction = instruction.childNodes[0].textContent?.trim();

    fireEvent.click(label!);
    fireEvent.change(input, {
      target: { files: [new File(['invented PDF'], 'invented-invoice.pdf', { type: 'application/pdf' })] },
    });
    expect(await screen.findByText(/1 file selected: invented-invoice\.pdf/i)).toBeVisible();
    expect(screen.getByRole('button', { name: /process 1 file with vision ocr/i })).toBeEnabled();

    fireEvent.click(label!);
    fireEvent.change(input, {
      target: { files: [new File(['invented image'], 'invented-invoice.png', { type: 'image/png' })] },
    });
    expect(await screen.findByText(/1 file selected: invented-invoice\.png/i)).toBeVisible();
    expect(screen.getByRole('button', { name: /process 1 file with vision ocr/i })).toBeEnabled();
    expect(mocks.processDocumentWithOCR).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_purchase_order', expect.anything());
    expect(clickInstruction, 'CRX-3774').toBe('Click to upload');
  });

  it('CRX-3784 Enter/Space on Remove this PO removes only that document without toggling its header', async () => {
    const { container } = render(<BulkPOImport {...defaultProps} />);
    const names = ['CRX3784-ALPHA.pdf', 'CRX3784-BRAVO.pdf', 'CRX3784-CHARLIE.pdf'];
    fireEvent.change(container.querySelector('input[type=file]')!, {
      target: { files: names.map((name) => new File([name], name, { type: 'application/pdf' })) },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 3 file/i }));
    await vi.waitFor(() => expect(screen.getAllByRole('button', { name: 'Remove this PO' })).toHaveLength(3));

    const removeButtons = () => screen.getAllByRole('button', { name: 'Remove this PO' });
    const headers = () => removeButtons().map((button) => button.closest('[role="button"]') as HTMLElement);
    const filenames = () => headers().map((header) => header.querySelector('p')?.textContent);
    const refLabelCount = () => screen.queryAllByText('Invoice / PO Ref').length;
    const pressRemove = (button: HTMLElement, key: string) => {
      const notCancelled = fireEvent.keyDown(button, { key });
      // Emulate the browser's native button activation only when keydown was not cancelled.
      if (notCancelled) fireEvent.click(button);
      return notCancelled;
    };

    expect(filenames()).toEqual(names);
    expect(refLabelCount()).toBe(3);

    // Positive control: Enter and Space on the header itself still toggle that row.
    expect(fireEvent.keyDown(headers()[1], { key: 'Enter' })).toBe(false);
    expect(refLabelCount()).toBe(2);
    expect(fireEvent.keyDown(headers()[1], { key: ' ' })).toBe(false);
    expect(refLabelCount()).toBe(3);
    expect(filenames()).toEqual(names);

    const enterNotCancelled = pressRemove(removeButtons()[1], 'Enter');
    expect(filenames(), 'CRX-3784').toEqual([names[0], names[2]]);
    expect(enterNotCancelled).toBe(true);
    expect(removeButtons()).toHaveLength(2);
    expect(refLabelCount()).toBe(2);

    const spaceNotCancelled = pressRemove(removeButtons()[1], ' ');
    expect(spaceNotCancelled).toBe(true);
    expect(filenames()).toEqual([names[0]]);
    expect(removeButtons()).toHaveLength(1);
    expect(refLabelCount()).toBe(1);
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_purchase_order', expect.anything());
  });

  it('renders when open', () => {
    render(<BulkPOImport {...defaultProps} />);
    expect(screen.getByText(/import pos/i)).toBeInTheDocument();
  });

  it('does not render when closed', () => {
    render(<BulkPOImport {...defaultProps} open={false} />);
    expect(screen.queryByText(/import pos/i)).not.toBeInTheDocument();
  });

  it('fails closed when OCR returns an ambiguous same-name Product', async () => {
    mocks.from.mockReturnValue(chainable({
      data: [
        product,
        { ...product, id: 'product-sibling', sku: 'ATR-4L-SIBLING' },
      ],
      error: null,
    }));

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'AMBIGUOUS.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));

    const importButton = await screen.findByRole('button', { name: /import 0 pos/i });
    expect(importButton).toBeDisabled();
    expect(screen.getByRole('button', { name: /select product/i })).toBeInTheDocument();
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_purchase_order', expect.anything());
  });

  it('rejects a whole PO when any positive-quantity row is unresolved', async () => {
    mocks.processDocumentWithOCR.mockResolvedValue({
      success: true,
      raw_text: 'parsed',
      document_type: 'purchase_order',
      parsed_data: {
        vendor_name: 'Vendor A',
        invoice_number: 'NO-PARTIAL',
        invoice_date: '2026-07-16',
        items: [
          { product_name: product.sku, quantity: 2, unit_cost_text: '10', extended_total_text: '20.00', hasTotal: true, unit_size: 'GAL' },
          { product_name: 'Unknown Product', quantity: 1, unit_cost_text: '20', extended_total_text: '20.00', hasTotal: true, unit_size: 'GAL' },
        ],
      },
      confidence: 1,
      processing_time_ms: 1,
    });

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'NO-PARTIAL.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));

    expect(await screen.findByRole('button', { name: /import 0 pos/i })).toBeDisabled();
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_purchase_order', expect.anything());
  });

  it('keeps a PO with a cleared line in review while importing another complete PO', async () => {
    mocks.processDocumentWithOCR.mockImplementation(async (file: File) => ({
      success: true,
      raw_text: 'parsed',
      document_type: 'purchase_order',
      parsed_data: {
        vendor_name: 'Vendor A',
        invoice_number: file.name,
        invoice_date: '2026-07-16',
        items: file.name === 'INCOMPLETE.pdf'
          ? [
            { product_name: product.product_name, quantity: 2, unit_cost_text: '10', extended_total_text: '20.00', hasTotal: true, unit_size: 'GAL' },
            { product_name: product.sku, quantity: 5, unit_cost_text: '10', extended_total_text: '50.00', hasTotal: true, unit_size: 'GAL' },
          ]
          : [{ product_name: product.product_name, quantity: 3, unit_cost_text: '10', extended_total_text: '30.00', hasTotal: true, unit_size: 'GAL' }],
      },
      confidence: 1,
      processing_time_ms: 1,
    }));

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: {
        files: [
          new File(['one'], 'INCOMPLETE.pdf', { type: 'application/pdf' }),
          new File(['two'], 'COMPLETE.pdf', { type: 'application/pdf' }),
        ],
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 2 files/i }));

    const clearedQuantity = await screen.findByRole('spinbutton', { name: 'Quantity for ATR-4L, PO 1, line 2' });
    fireEvent.change(clearedQuantity, { target: { value: '' } });
    expect(screen.getByText('Complete every product line or remove unwanted lines to use this upload.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /import 1 po/i }));

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(defaultProps.onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled();
    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledTimes(1));
    expect(mocks.rpc).toHaveBeenCalledWith('save_purchase_order', expect.objectContaining({
      p_po_payload: expect.objectContaining({ notes: expect.stringContaining('COMPLETE.pdf') }),
      p_items: [expect.objectContaining({ quantity_ordered: 3 })],
    }));
    expect(screen.getByText('INCOMPLETE.pdf')).toBeInTheDocument();
    expect(screen.getByText('Complete every product line or remove unwanted lines to use this upload.')).toBeInTheDocument();
    expect(screen.queryByText(/successfully imported:/i)).not.toBeInTheDocument();
    expect(defaultProps.onSuccess).not.toHaveBeenCalled();
    const close = screen.getByRole('button', { name: 'Close' });
    await waitFor(() => expect(close).toBeEnabled());
    const savedRef = screen.getByDisplayValue('COMPLETE.pdf');
    expect(savedRef).toBeDisabled();
    fireEvent.change(savedRef, { target: { value: 'CHANGED.pdf' } });
    expect(savedRef).toHaveValue('COMPLETE.pdf');
    fireEvent.change(clearedQuantity, { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: /import 1 po/i }));
    await screen.findByText(/successfully imported: 2 purchase orders/i);
    expect(mocks.rpc).toHaveBeenCalledTimes(2);
    expect(mocks.rpc.mock.calls[1][1].p_po_payload.bulk_import_vendor_reference).toBe('INCOMPLETE.pdf');
    fireEvent.click(screen.getByText('Close'));
    expect(defaultProps.onSuccess).toHaveBeenCalledTimes(1);
  });

  it('does not silently omit a PO when every row quantity is cleared', async () => {
    mocks.processDocumentWithOCR.mockImplementation(async (file: File) => ({
      success: true,
      raw_text: 'parsed',
      document_type: 'purchase_order',
      parsed_data: {
        vendor_name: 'Vendor A',
        invoice_number: file.name,
        invoice_date: '2026-07-16',
        items: file.name === 'ALL-CLEARED.pdf'
          ? [
            { product_name: product.product_name, quantity: 2, unit_cost_text: '10', extended_total_text: '20.00', hasTotal: true, unit_size: 'GAL' },
            { product_name: product.sku, quantity: 2, unit_cost_text: '10', extended_total_text: '20.00', hasTotal: true, unit_size: 'GAL' },
          ]
          : [{ product_name: product.product_name, quantity: 3, unit_cost_text: '10', extended_total_text: '30.00', hasTotal: true, unit_size: 'GAL' }],
      },
      confidence: 1,
      processing_time_ms: 1,
    }));

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: {
        files: [
          new File(['one'], 'ALL-CLEARED.pdf', { type: 'application/pdf' }),
          new File(['two'], 'COMPLETE-PO.pdf', { type: 'application/pdf' }),
        ],
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 2 files/i }));
    await screen.findByRole('spinbutton', { name: 'Quantity for Atrazine 4L, PO 1, line 1' });

    for (const field of screen.getAllByRole('spinbutton', { name: /Quantity for .*, PO 1, line/ })) {
      fireEvent.change(field, { target: { value: '' } });
    }
    expect(screen.getAllByText('Enter a quantity greater than zero or remove this line.')).toHaveLength(2);
    expect(screen.getByText('Complete every product line or remove unwanted lines to use this upload.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /import 1 po/i }));
    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledTimes(1));
    expect(mocks.rpc).toHaveBeenCalledWith('save_purchase_order', expect.objectContaining({
      p_po_payload: expect.objectContaining({ notes: expect.stringContaining('COMPLETE-PO.pdf') }),
      p_items: [expect.objectContaining({ quantity_ordered: 3 })],
    }));
    expect(screen.getByText('ALL-CLEARED.pdf')).toBeInTheDocument();
    expect(mocks.toast).toHaveBeenCalledWith('error', 'Some purchase orders remain in review. Complete each line or follow the guidance shown on the order.');
    expect(defaultProps.onSuccess).not.toHaveBeenCalled();
  });

  it('imports a cleared line after staff restores its positive quantity', async () => {
    mocks.processDocumentWithOCR.mockResolvedValue({
      success: true,
      raw_text: 'parsed',
      document_type: 'purchase_order',
      parsed_data: {
        vendor_name: 'Vendor A',
        invoice_number: 'RESTORED-QTY',
        invoice_date: '2026-07-16',
        items: [
          { product_name: product.product_name, quantity: 2, unit_cost_text: '10', extended_total_text: '20.00', hasTotal: true, unit_size: 'GAL' },
          { product_name: product.sku, quantity: 5, unit_cost_text: '10', extended_total_text: '50.00', hasTotal: true, unit_size: 'GAL' },
        ],
      },
      confidence: 1,
      processing_time_ms: 1,
    });

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'RESTORED-QTY.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    const quantity = await screen.findByRole('spinbutton', { name: 'Quantity for ATR-4L, PO 1, line 2' });
    fireEvent.change(quantity, { target: { value: '' } });
    expect(screen.getByRole('button', { name: /import 0 pos/i })).toBeDisabled();

    fireEvent.change(quantity, { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: /import 1 po/i }));

    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith('save_purchase_order', expect.objectContaining({
      p_items: expect.arrayContaining([
        expect.objectContaining({ quantity_ordered: 2 }),
        expect.objectContaining({ quantity_ordered: 5 }),
      ]),
    })));
  });

  it('rejects negative and non-finite quantities without preventing another complete PO from saving', async () => {
    mocks.processDocumentWithOCR.mockImplementation(async (file: File) => ({
      success: true,
      raw_text: 'parsed',
      document_type: 'purchase_order',
      parsed_data: {
        vendor_name: 'Vendor A',
        invoice_number: file.name,
        invoice_date: '2026-07-16',
        items: [{
          product_name: product.product_name,
          quantity: file.name === 'NEGATIVE.pdf' ? -1 : file.name === 'INFINITE.pdf' ? Number.POSITIVE_INFINITY : 3,
          unit_cost_text: '10', extended_total_text: '30.00', hasTotal: true,
          unit_size: 'GAL',
        }],
      },
      confidence: 1,
      processing_time_ms: 1,
    }));

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: {
        files: [
          new File(['one'], 'NEGATIVE.pdf', { type: 'application/pdf' }),
          new File(['infinite'], 'INFINITE.pdf', { type: 'application/pdf' }),
          new File(['two'], 'VALID-NEGATIVE-TEST.pdf', { type: 'application/pdf' }),
        ],
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 3 files/i }));
    await screen.findByRole('spinbutton', { name: 'Quantity for Atrazine 4L, PO 1, line 1' });

    expect(screen.getByRole('button', { name: /import 1 po/i })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: /import 1 po/i }));
    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledTimes(1));
    expect(mocks.rpc).toHaveBeenCalledWith('save_purchase_order', expect.objectContaining({
      p_po_payload: expect.objectContaining({ notes: expect.stringContaining('VALID-NEGATIVE-TEST.pdf') }),
      p_items: [expect.objectContaining({ quantity_ordered: 3 })],
    }));
    expect(screen.getByText('NEGATIVE.pdf')).toBeInTheDocument();
  });

  it('keeps an unreadable PO visible while importing another complete PO', async () => {
    mocks.processDocumentWithOCR.mockImplementation(async (file: File) => file.name === 'UNREADABLE.pdf'
      ? { success: false, error: 'Manual entry required', raw_text: '' }
      : {
        success: true,
        raw_text: 'parsed',
        document_type: 'purchase_order',
        parsed_data: {
          vendor_name: 'Vendor A',
          invoice_number: file.name,
          invoice_date: '2026-07-16',
          items: [{ product_name: product.product_name, quantity: 3, unit_cost_text: '10', extended_total_text: '30.00', hasTotal: true, unit_size: 'GAL' }],
        },
        confidence: 1,
        processing_time_ms: 1,
      });

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: {
        files: [
          new File(['bad'], 'UNREADABLE.pdf', { type: 'application/pdf' }),
          new File(['good'], 'READABLE.pdf', { type: 'application/pdf' }),
        ],
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 2 files/i }));
    await screen.findByRole('button', { name: /import 1 po/i });

    expect(screen.getByText('No product lines remain. Remove this PO or reprocess the document.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /import 1 po/i }));
    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledTimes(1));

    expect(mocks.rpc).toHaveBeenCalledWith('save_purchase_order', expect.objectContaining({
      p_po_payload: expect.objectContaining({ notes: expect.stringContaining('READABLE.pdf') }),
    }));
    expect(screen.getByText('UNREADABLE.pdf')).toBeInTheDocument();
    expect(screen.queryByText(/successfully imported:/i)).not.toBeInTheDocument();
    expect(defaultProps.onSuccess).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith('error', 'Some purchase orders remain in review. Complete each line or follow the guidance shown on the order.');
  });

  it('imports the remaining row after staff removes a cleared line', async () => {
    mocks.processDocumentWithOCR.mockResolvedValue({
      success: true,
      raw_text: 'parsed',
      document_type: 'purchase_order',
      parsed_data: {
        vendor_name: 'Vendor A',
        invoice_number: 'REMOVE-ONE',
        invoice_date: '2026-07-16',
        items: [
          { product_name: product.product_name, quantity: 0, unit_cost_text: '10', extended_total_text: '00.00', hasTotal: true, unit_size: 'GAL' },
          { product_name: product.sku, quantity: 5, unit_cost_text: '10', extended_total_text: '50.00', hasTotal: true, unit_size: 'GAL' },
        ],
      },
      confidence: 1,
      processing_time_ms: 1,
    });

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'REMOVE-ONE.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    const incompleteQuantity = await screen.findByRole('spinbutton', { name: 'Quantity for Atrazine 4L, PO 1, line 1' });
    const blocked = screen.getByRole('button', { name: /import 0 pos/i });
    expect(blocked).toBeDisabled();
    fireEvent.click(blocked);
    expect(mocks.rpc).not.toHaveBeenCalled();
    fireEvent.click(incompleteQuantity.closest('tr')!.querySelector('button[aria-label="Remove item"]')!);
    fireEvent.click(screen.getByRole('button', { name: /import 1 po/i }));

    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith('save_purchase_order', expect.objectContaining({
      p_items: [expect.objectContaining({ quantity_ordered: 5 })],
    })));
  });

  it('keeps an empty PO in review after staff removes its last row', async () => {
    mocks.processDocumentWithOCR.mockResolvedValue({
      success: true,
      raw_text: 'parsed',
      document_type: 'purchase_order',
      parsed_data: {
        vendor_name: 'Vendor A',
        invoice_number: 'REMOVE-LAST',
        invoice_date: '2026-07-16',
        items: [{ product_name: product.product_name, quantity: 2, unit_cost_text: '10', extended_total_text: '20.00', hasTotal: true, unit_size: 'GAL' }],
      },
      confidence: 1,
      processing_time_ms: 1,
    });

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'REMOVE-LAST.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove item' }));

    expect(screen.getByText('No product lines remain. Remove this PO or reprocess the document.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /import 0 pos/i })).toBeDisabled();
    const header = screen.getByRole('button', { name: /REMOVE-LAST.pdf/i });
    fireEvent.click(header);
    expect(header).toHaveTextContent('Needs review');
    expect(header).not.toHaveTextContent('$0.00');
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_purchase_order', expect.anything());
  });

  it('reports a server duplicate as skipped instead of newly imported', async () => {
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === 'save_purchase_order') {
        return {
          data: { po_id: 'po-existing', status: 'already_imported', po_number: 'PO-EXISTING' },
          error: null,
        };
      }
      return { data: null, error: new Error(`Unexpected RPC: ${name}`) };
    });

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'INV-100.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    fireEvent.click(await screen.findByRole('button', { name: /import 1 po/i }));

    expect(await screen.findByText(/successfully imported: 0 purchase orders/i)).toBeInTheDocument();
    expect(screen.getByText(/already imported and skipped: 1/i)).toBeInTheDocument();
    // The import fingerprint ignores cost, so an admin is told a re-import never changes costs.
    expect(mocks.toast).toHaveBeenCalledWith(
      'info',
      'This batch includes 0 purchase orders and 1 already imported document. Re-importing never changes saved PO lines or costs. Check skipped purchase order costs in Supplier POs.',
    );
    expect(defaultProps.onSuccess).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalledWith('next_po_number');

    fireEvent.click(screen.getByText('Close'));
    expect(defaultProps.onSuccess).toHaveBeenCalledTimes(1);
    expect(defaultProps.onClose).not.toHaveBeenCalled();
  });

  it('does not tell a sales rep about costs when a document was already imported', async () => {
    mocks.role = 'sales_rep';
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === 'save_purchase_order') {
        return {
          data: { po_id: 'po-existing', status: 'already_imported', po_number: 'PO-EXISTING' },
          error: null,
        };
      }
      return { data: null, error: new Error(`Unexpected RPC: ${name}`) };
    });

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'INV-101.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    fireEvent.click(await screen.findByRole('button', { name: /import 1 po/i }));

    expect(await screen.findByText(/already imported and skipped: 1/i)).toBeInTheDocument();
    expect(mocks.toast).toHaveBeenCalledWith(
      'info',
      'This batch includes 0 purchase orders and 1 already imported document. Re-importing never changes saved PO lines.',
    );
  });

  it('asks the server again when a browser marker points to a PO that may have been deleted', async () => {
    const intentKey = buildBulkPOIntentKey({
      vendorName: 'Vendor A',
      invoiceNumber: 'INV-REIMPORT.pdf',
      invoiceDate: '2026-07-16',
      items: [{
        productId: product.id,
        quantityOrdered: 2,
        unitCostCents: 1_000,
        unitSize: 'GAL',
        notes: '',
      }],
    });
    expect(intentKey).not.toBeNull();
    const pending = {};
    ensurePendingBulkPOIntent(pending, intentKey!, () => 'save_purchase_order:user-1:bulk:test');
    markBulkPOIntentImported(pending, intentKey!, 'po-deleted', Date.now(), 'PO-DELETED');
    savePendingBulkPOIntents(localStorage, 'user-1', pending);

    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === 'save_purchase_order') {
        return { data: { po_id: 'po-reimported', status: 'saved', po_number: 'PO-NEW' }, error: null };
      }
      return { data: null, error: new Error(`Unexpected RPC: ${name}`) };
    });

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'INV-REIMPORT.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    expect(await screen.findByText('Previously imported')).toBeInTheDocument();
    const qty = screen.getByRole('spinbutton', { name: /Quantity for/ });
    fireEvent.change(qty, { target: { value: '' } });
    expect(screen.getByText('Needs review')).toBeInTheDocument();
    expect(screen.queryByText(/Import will verify/)).not.toBeInTheDocument();
    expect(screen.getByText(/Check the previous import under PO-DELETED/)).toBeInTheDocument();
    const reference = screen.getByPlaceholderText('Reference #...');
    fireEvent.change(reference, { target: { value: '' } });
    expect(screen.queryByText(/PO-DELETED/)).not.toBeInTheDocument();
    expect(screen.getByText(/Enter the vendor invoice number/)).toBeInTheDocument();
    fireEvent.change(qty, { target: { value: '2' } });
    expect(screen.getByText('Needs review')).toBeInTheDocument();
    fireEvent.change(reference, { target: { value: 'INV-REIMPORT.pdf' } });
    expect(screen.getByText('Previously imported')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: /import 1 po/i }));

    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith(
      'save_purchase_order',
      expect.objectContaining({ p_po_id: null }),
    ));
    expect(defaultProps.onSuccess).toHaveBeenCalledTimes(1);
  });

  it('counts an exact same-PO replay as skipped even when the RPC status is saved', async () => {
    const intentKey = buildBulkPOIntentKey({
      vendorName: 'Vendor A',
      invoiceNumber: 'INV-REPLAY.pdf',
      invoiceDate: '2026-07-16',
      items: [{
        productId: product.id,
        quantityOrdered: 2,
        unitCostCents: 1_000,
        unitSize: 'GAL',
        notes: '',
      }],
    });
    expect(intentKey).not.toBeNull();
    const pending = {};
    ensurePendingBulkPOIntent(pending, intentKey!, () => 'save_purchase_order:user-1:bulk:replay');
    markBulkPOIntentImported(pending, intentKey!, 'po-existing', Date.now(), 'PO-EXISTING');
    savePendingBulkPOIntents(localStorage, 'user-1', pending);

    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === 'save_purchase_order') {
        return { data: { po_id: 'po-existing', status: 'saved', po_number: 'PO-EXISTING' }, error: null };
      }
      return { data: null, error: new Error(`Unexpected RPC: ${name}`) };
    });

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'INV-REPLAY.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    fireEvent.click(await screen.findByRole('button', { name: /import 1 po/i }));

    expect(await screen.findByText(/successfully imported: 0 purchase orders/i)).toBeInTheDocument();
    expect(screen.getByText(/already imported and skipped: 1/i)).toBeInTheDocument();
    expect(defaultProps.onSuccess).not.toHaveBeenCalled();
  });

  it('refreshes the parent when a partially successful batch is closed', async () => {
    let saveCalls = 0;
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === 'save_purchase_order') {
        saveCalls++;
        if (saveCalls === 1) {
          return { data: { po_id: 'po-new', status: 'saved', po_number: 'PO-1001' }, error: null };
        }
        return { data: null, status: 400, error: { code: '23514', message: 'Invalid order' } };
      }
      return { data: null, error: new Error(`Unexpected RPC: ${name}`) };
    });

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: {
        files: [
          new File(['one'], 'INV-101.pdf', { type: 'application/pdf' }),
          new File(['two'], 'INV-102.pdf', { type: 'application/pdf' }),
        ],
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 2 files/i }));
    fireEvent.click(await screen.findByRole('button', { name: /import 2 pos/i }));

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringMatching(/1 purchase order failed/i)));
    expect(defaultProps.onSuccess).not.toHaveBeenCalled();
    expect(screen.getByText('INV-102.pdf')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(defaultProps.onSuccess).toHaveBeenCalledTimes(1);
    expect(defaultProps.onClose).not.toHaveBeenCalled();
  });

  it('marks only the PO that just imported during a partial batch', async () => {
    let saveCalls = 0;
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === 'save_purchase_order') {
        saveCalls++;
        if (saveCalls === 1) {
          return { data: { po_id: 'po-new', status: 'saved', po_number: 'PO-1001' }, error: null };
        }
        return { data: null, status: 400, error: { code: '23514', message: 'Invalid order' } };
      }
      return { data: null, error: new Error(`Unexpected RPC: ${name}`) };
    });

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: {
        files: [
          new File(['one'], 'INV-201.pdf', { type: 'application/pdf' }),
          new File(['two'], 'INV-202.pdf', { type: 'application/pdf' }),
        ],
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 2 files/i }));
    expect(screen.queryByText('Previously imported')).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: /import 2 pos/i }));

    // The session badge is driven by render state published after the import, not by
    // re-reading the mutable marker ref (React 19 follow-up, 2026-10-14).
    await waitFor(() => expect(screen.getAllByText('Save confirmed')).toHaveLength(1));
  });

  it('retains duplicate skips and distinguishes a prior PO from a new PO after retry', async () => {
    let saveCalls = 0;
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name !== 'save_purchase_order') throw new Error(`Unexpected RPC: ${name}`);
      saveCalls++;
      if (saveCalls === 1) {
        return { data: { po_id: 'po-existing', status: 'already_imported', po_number: 'PO-9001' }, error: null };
      }
      if (saveCalls === 2) return { data: null, status: 400, error: { code: '23514', message: 'Invalid order' } };
      return { data: { po_id: 'po-new', status: 'saved', po_number: 'PO-9002' }, error: null };
    });

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: {
        files: [
          new File(['one'], 'INV-301.pdf', { type: 'application/pdf' }),
          new File(['two'], 'INV-302.pdf', { type: 'application/pdf' }),
        ],
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 2 files/i }));
    fireEvent.click(await screen.findByRole('button', { name: /import 2 pos/i }));

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      'error',
      expect.stringMatching(/1 purchase order failed/i),
    ));
    await waitFor(() => expect(screen.getAllByText('Previously imported')).toHaveLength(1));
    expect(screen.queryByText('Save confirmed')).not.toBeInTheDocument();
    expect(screen.getByDisplayValue('INV-301.pdf')).toBeDisabled();
    expect(screen.getByDisplayValue('INV-302.pdf')).toBeEnabled();
    expect(screen.getByText(/To re-import it after deletion, choose the files again\./)).toBeInTheDocument();

    fireEvent.click(await screen.findByRole('button', { name: /import 1 po/i }));
    await waitFor(() => expect(screen.getByText('Import Complete')).toBeInTheDocument());
    expect(screen.getByText('Successfully imported: 1 purchase order')).toBeInTheDocument();
    expect(screen.getByText('Already imported and skipped: 1')).toBeInTheDocument();
    expect(mocks.toast).toHaveBeenCalledWith(
      'success',
      'Imported 1 purchase order. 1 document was already imported and skipped. Re-importing never changes saved PO lines or costs. Check skipped purchase order costs in Supplier POs.',
    );
    expect(defaultProps.onSuccess).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Close'));
    expect(defaultProps.onSuccess).toHaveBeenCalledTimes(1);
    const calls = mocks.rpc.mock.calls.filter(([rpc]) => rpc === 'save_purchase_order');
    expect(calls).toHaveLength(3);
    expect((calls[2][1] as { p_po_payload: { bulk_import_vendor_reference: string } })
      .p_po_payload.bulk_import_vendor_reference).toBe('INV-302.pdf');
  });

  it('ignores a late recognition result after selecting different files', async () => {
    let finish!: (result: unknown) => void;
    mocks.processDocumentWithOCR.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    render(<BulkPOImport {...defaultProps} />);
    const upload = (name: string) => fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['test'], name, { type: 'application/pdf' })] },
    });
    upload('EARLIER.pdf');
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    upload('CURRENT.pdf');
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    expect(await screen.findByDisplayValue('CURRENT.pdf')).toBeInTheDocument();
    await act(async () => { finish({ success: false, error: 'old result' }); });
    expect(screen.getByDisplayValue('CURRENT.pdf')).toBeInTheDocument();
    expect(screen.queryByText('EARLIER.pdf')).not.toBeInTheDocument();
  });

  it.each(['timeout', 'gateway timeout', 'rate limit', 'incomplete receipt'])('retries the same document after %s', async problem => {
    if (problem === 'timeout') {
      mocks.rpc.mockImplementationOnce(() => new Promise(resolve => {
        const signal = mocks.abortSignal.mock.calls[0][0] as AbortSignal;
        signal.addEventListener('abort', () => resolve({ status: 0, error: { message: 'Timed out' }, data: null }));
      }));
    } else {
      mocks.rpc.mockResolvedValueOnce(problem === 'gateway timeout' || problem === 'rate limit'
        ? { status: problem === 'rate limit' ? 429 : 504, error: { message: 'Gateway timeout' }, data: null }
        : { data: { po_number: 'PO-1001' }, error: null });
    }
    // Let the catalog resolve before matching these files.
    await act(async () => { render(<BulkPOImport {...defaultProps} />); });
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'RETRY.pdf', { type: 'application/pdf' }), new File(['next'], 'NEXT.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 2 files/i }));
    const submit = await screen.findByRole('button', { name: /import 2 pos/i });
    const timer = vi.spyOn(globalThis, 'setTimeout');
    fireEvent.click(submit);
    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledTimes(1));
    const deadline = timer.mock.calls.find(([, ms]) => ms === 60_000);
    timer.mockRestore();
    if (problem === 'timeout') {
      expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled();
      await act(async () => { (deadline![0] as () => void)(); });
    }
    expect(await screen.findByRole('alert')).toHaveTextContent('Retry this order unchanged or close to search Supplier POs for each unconfirmed vendor reference.');
    expect(mocks.abortSignal).toHaveBeenCalledWith(expect.any(AbortSignal));
    const ref = screen.getByDisplayValue('RETRY.pdf');
    expect(ref).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Choose Different Files' })).toBeDisabled();
    expect(screen.getByDisplayValue('NEXT.pdf')).toBeEnabled();
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    fireEvent.change(ref, { target: { value: 'REKEYED' } });
    expect(ref).toHaveValue('RETRY.pdf');
    expect(screen.queryByText('Save confirmed')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /import 2 pos/i }));
    expect(await screen.findByText('Import Complete')).toBeInTheDocument();
    expect(defaultProps.onSuccess).not.toHaveBeenCalled();
    expect(mocks.rpc).toHaveBeenCalledTimes(3);
    expect(mocks.rpc.mock.calls[0][1]).toEqual(mocks.rpc.mock.calls[1][1]);
  });

  it('asks the list to find the unconfirmed reference on close', async () => {
    mocks.rpc.mockResolvedValueOnce({ data: null, status: 429, error: { message: 'Rate limited' } });
    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'LOST.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    fireEvent.click(await screen.findByRole('button', { name: /import 1 po/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('ask an admin');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(mocks.rpc).toHaveBeenCalledWith('save_purchase_order', expect.objectContaining({
      p_po_payload: expect.objectContaining({ notes: expect.stringContaining('\nVendor ref: LOST.pdf') }),
    }));
    expect(defaultProps.onSuccess).toHaveBeenCalledWith([{ vendor: 'Vendor A', reference: 'LOST.pdf' }]);
  });

  it('keeps both uncertain references after an earlier order loses its reply on retry', async () => {
    const timeout = { data: null, status: 504, error: { message: 'Timeout' } };
    mocks.rpc.mockResolvedValueOnce({ data: null, status: 400, error: { code: '23514', message: 'Invalid line' } })
      .mockResolvedValueOnce(timeout).mockResolvedValueOnce(timeout);
    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: ['A.pdf', 'B.pdf'].map(name => new File(['order'], name, { type: 'application/pdf' })) },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 2 files/i }));
    fireEvent.click(await screen.findByRole('button', { name: /import 2 pos/i }));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: /import 2 pos/i }));
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(defaultProps.onSuccess).toHaveBeenCalledWith([
      { vendor: 'Vendor A', reference: 'A.pdf' }, { vendor: 'Vendor A', reference: 'B.pdf' },
    ]);
  });

  it('blocks retry with different cost permissions after a lost reply', async () => {
    mocks.role = 'sales_rep';
    mocks.rpc.mockResolvedValueOnce({ data: null, status: 504, error: { message: 'Timeout' } });
    const view = render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'UNCERTAIN.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    fireEvent.click(await screen.findByRole('button', { name: /import 1 po/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Save unconfirmed');
    mocks.role = 'admin';
    view.rerender(<BulkPOImport {...defaultProps} />);
    expect(await screen.findByText(/access changed/i)).toHaveTextContent('Close and ask an admin to check Supplier POs for each unconfirmed vendor reference.');
    expect(screen.getByRole('button', { name: /^Import 1 PO/i })).toBeDisabled();
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(defaultProps.onSuccess).toHaveBeenCalledWith([{ vendor: 'Vendor A', reference: 'UNCERTAIN.pdf' }]);
  });

  it.each([[403, '42501'], [404, 'PGRST202']])('keeps a first refusal %i editable and refreshes after closing', async (status, code) => {
    mocks.rpc.mockResolvedValueOnce({ data: null, status, error: { code, message: 'Not allowed' } });
    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'DENIED.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    fireEvent.click(await screen.findByRole('button', { name: /import 1 po/i }));
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringMatching(/failed/i)));
    expect(screen.getByDisplayValue('DENIED.pdf')).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(defaultProps.onSuccess).toHaveBeenCalledWith([]);
  });

  it('offers to correct the unit after a lost reply followed by a definite unit refusal', async () => {
    mocks.rpc.mockResolvedValueOnce({ data: null, status: 400, error: { message: 'No confirmation' } })
      .mockResolvedValueOnce({ data: null, status: 400, error: { code: '23514', message: 'LINE_UNIT_NOT_STOCK_UNIT: Enter the quantity in cases.' } });
    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'CASE.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    fireEvent.click(await screen.findByRole('button', { name: /import 1 po/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Save unconfirmed');
    expect(screen.getByDisplayValue('GAL')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /import 1 po/i }));
    await waitFor(() => expect(screen.getByDisplayValue('GAL')).toBeEnabled());
    expect(mocks.toast).toHaveBeenCalledWith('error', 'CASE.pdf: Nothing was saved. Enter the quantity in cases.');
    expect(mocks.rpc.mock.calls[0][1]).toEqual(mocks.rpc.mock.calls[1][1]);
  });

  it('shows cumulative counts when a failed row becomes a duplicate on retry', async () => {
    let saveCalls = 0;
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name !== 'save_purchase_order') throw new Error(`Unexpected RPC: ${name}`);
      saveCalls++;
      if (saveCalls === 1) return { data: { po_id: 'po-401', status: 'saved', po_number: 'PO-1001' }, error: null };
      if (saveCalls === 2) return { data: null, status: 400, error: { code: '23514', message: 'Invalid order' } };
      return { data: { po_id: 'po-existing', status: 'already_imported', po_number: 'PO-1002' }, error: null };
    });

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: {
        files: [
          new File(['one'], 'INV-401.pdf', { type: 'application/pdf' }),
          new File(['two'], 'INV-402.pdf', { type: 'application/pdf' }),
        ],
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 2 files/i }));
    fireEvent.click(await screen.findByRole('button', { name: /import 2 pos/i }));
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      'error',
      expect.stringMatching(/1 purchase order failed/i),
    ));

    fireEvent.click(await screen.findByRole('button', { name: /import 1 po/i }));
    await waitFor(() => expect(screen.getByText('Import Complete')).toBeInTheDocument());
    expect(screen.getByText('Successfully imported: 1 purchase order')).toBeInTheDocument();
    expect(screen.getByText('Already imported and skipped: 1')).toBeInTheDocument();
    expect(mocks.toast).toHaveBeenCalledWith(
      'info',
      'This batch includes 1 purchase order and 1 already imported document. Re-importing never changes saved PO lines or costs. Check skipped purchase order costs in Supplier POs.',
    );
    expect(defaultProps.onSuccess).not.toHaveBeenCalled();
  });

  it('keeps submitted rows unchanged while saving and locks only rows confirmed in this session', async () => {
    let resolveFirstSave!: (result: {
      data: { po_id: string; status: 'saved'; po_number: string };
      error: null;
    }) => void;
    let saveCalls = 0;
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name !== 'save_purchase_order') throw new Error(`Unexpected RPC: ${name}`);
      saveCalls++;
      if (saveCalls === 1) {
        return new Promise((resolve) => { resolveFirstSave = resolve; });
      }
      if (saveCalls === 2) return { data: null, status: 400, error: { code: '23514', message: 'Invalid order' } };
      return { data: { po_id: 'po-202', status: 'saved', po_number: 'PO-1002' }, error: null };
    });

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: {
        files: [
          new File(['one'], 'INV-201.pdf', { type: 'application/pdf' }),
          new File(['two'], 'INV-202.pdf', { type: 'application/pdf' }),
        ],
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 2 files/i }));
    const importButton = await screen.findByRole('button', { name: /import 2 pos/i });
    act(() => {
      fireEvent.click(importButton);
      fireEvent.click(importButton);
    });

    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledTimes(1));
    expect(saveCalls).toBe(1);
    const quantities = screen.getAllByRole('spinbutton')
      .filter((input) => (input as HTMLInputElement).value === '2');
    expect(quantities).toHaveLength(2);
    expect(quantities[1]).toBeDisabled();
    fireEvent.change(quantities[1], { target: { value: '27' } });
    const close = screen.getByRole('button', { name: 'Close' });
    expect(close).toBeDisabled();
    fireEvent.click(close);
    fireEvent.click(screen.getByRole('dialog').querySelector(':scope > [aria-hidden="true"]')!);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(defaultProps.onClose).not.toHaveBeenCalled();
    expect((screen.getAllByRole('spinbutton').filter(
      (input) => (input as HTMLInputElement).value === '2',
    )[1] as HTMLInputElement).value).toBe('2');
    const firstCall = mocks.rpc.mock.calls.find(([rpc]) => rpc === 'save_purchase_order')!;
    const firstArgs = firstCall[1] as { p_items: Array<{ quantity_ordered: number }> };
    expect(firstArgs.p_items[0].quantity_ordered).toBe(2);

    await act(async () => {
      resolveFirstSave({
        data: { po_id: 'po-201', status: 'saved', po_number: 'PO-1001' },
        error: null,
      });
    });
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      'error',
      expect.stringMatching(/1 purchase order failed/i),
    ));

    await waitFor(() => expect(screen.getByDisplayValue('INV-201.pdf')).toBeDisabled());
    await waitFor(() => expect(screen.getByDisplayValue('INV-202.pdf')).toBeEnabled());
    expect(screen.getByText('Save confirmed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /import 1 po .*1 item/i })).toBeEnabled();
    const saveArgs = mocks.rpc.mock.calls
      .filter(([rpc]) => rpc === 'save_purchase_order')
      .map(([, args]) => args as { p_items: Array<{ quantity_ordered: number }> });
    expect(saveArgs).toHaveLength(2);
    expect(saveArgs[1].p_items[0].quantity_ordered).toBe(2);
    const refs = screen.getAllByPlaceholderText('Reference #...');
    fireEvent.change(refs[1], { target: { value: 'INV-201.pdf' } });
    expect(screen.getAllByDisplayValue('INV-201.pdf')).toHaveLength(2);
    fireEvent.change(refs[1], { target: { value: 'INV-202.pdf' } });
    const retryQuantity = screen.getAllByRole('spinbutton')
      .filter((input) => (input as HTMLInputElement).value === '2')[1];
    fireEvent.change(retryQuantity, { target: { value: '5' } });
    fireEvent.change(screen.getAllByDisplayValue('10').find(input => !(input as HTMLInputElement).closest('fieldset')?.disabled)!, { target: { value: '4' } });
    fireEvent.click(screen.getByRole('button', { name: /import 1 po/i }));
    await waitFor(() => expect(screen.getByText('Import Complete')).toBeInTheDocument());
    expect(screen.getByText('Successfully imported: 2 purchase orders')).toBeInTheDocument();
    expect(saveCalls).toBe(3);
    const retryArgs = mocks.rpc.mock.calls.filter(([rpc]) => rpc === 'save_purchase_order')
      .map(([, args]) => args as { p_po_payload: { bulk_import_vendor_reference: string }; p_items: Array<{ quantity_ordered: number }> });
    expect(retryArgs[2].p_po_payload.bulk_import_vendor_reference).toBe('INV-202.pdf');
    expect(retryArgs[2].p_items[0].quantity_ordered).toBe(5);
    expect(screen.queryByText(/Already imported and skipped:/)).not.toBeInTheDocument();
    expect(mocks.toast).not.toHaveBeenCalledWith('info', expect.stringContaining('check them in Supplier POs'));
  });

  it('explains a changed-content conflict instead of showing only a generic failure', async () => {
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === 'save_purchase_order') {
        return {
          data: null,
          error: { message: 'BULK_PO_DOCUMENT_CONTENT_CONFLICT' },
        };
      }
      return { data: null, error: new Error(`Unexpected RPC: ${name}`) };
    });

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'INV-CHANGED.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    fireEvent.click(await screen.findByRole('button', { name: /import 1 po/i }));

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      'error',
      expect.stringMatching(/INV-CHANGED\.pdf:.*already imported.*edit it instead/i),
    ));
    expect(mocks.toast).not.toHaveBeenCalledWith(
      'error',
      expect.stringMatching(/review and retry/i),
    );
  });

  it('refuses an OCR unit cost with more than two decimals until the admin fixes it', async () => {
    mocks.processDocumentWithOCR.mockResolvedValue({
      success: true,
      raw_text: 'parsed',
      document_type: 'purchase_order',
      parsed_data: {
        vendor_name: 'Vendor A',
        invoice_number: 'INV-FRACTIONAL',
        invoice_date: '2026-07-16',
        items: [{
          product_name: product.product_name,
          quantity: 2,
          unit_cost_text: '3.334', extended_total_text: '6.66', hasTotal: true,
          unit_size: 'GAL',
        }],
      },
      confidence: 1,
      processing_time_ms: 1,
    });

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'INV-FRACTIONAL.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));

    // Refused, never rounded: the PO is not importable until the admin fixes the cost.
    expect(await screen.findByRole('button', { name: /import 0 pos/i })).toBeDisabled();
    const costInput = screen.getByRole('spinbutton', { name: /unit cost for/i });
    expect(costInput).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText(/no more than two decimal places/i)).toBeInTheDocument();
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_purchase_order', expect.anything());
    // The footer total dashes too: an invalid cost is never shown as a rounded aggregate.
    expect(screen.getByText('PO Total').closest('tr')).toHaveTextContent('—');
    expect(screen.getByText('PO Total').closest('tr')).not.toHaveTextContent('$');

    fireEvent.change(costInput, { target: { value: '3.32' } });
    expect(screen.getByText(/do not match the supplier line total/i)).toBeInTheDocument();
    fireEvent.change(costInput, { target: { value: '3.33' } });
    expect(screen.getByText('PO Total').closest('tr')).toHaveTextContent('$6.66');
    fireEvent.click(await screen.findByRole('button', { name: /import 1 po/i }));

    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith(
      'save_purchase_order',
      expect.objectContaining({
        p_items: [expect.objectContaining({
          unit_cost: 3.33,
          unit_cost_cents: 333,
        })],
      }),
    ));
  });

  it('a sales rep can still import a document whose OCR cost has more than two decimals (no cost is sent)', async () => {
    mocks.role = 'sales_rep';
    mocks.processDocumentWithOCR.mockResolvedValue({
      success: true,
      raw_text: 'parsed',
      document_type: 'purchase_order',
      parsed_data: {
        vendor_name: 'Vendor A',
        invoice_number: 'INV-REP-FRACTIONAL',
        invoice_date: '2026-07-16',
        items: [{ product_name: product.product_name, quantity: 2, unit_cost_text: '3.334', extended_total_text: '6.67', hasTotal: true, unit_size: 'GAL' }],
      },
      confidence: 1,
      processing_time_ms: 1,
    });

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'INV-REP-FRACTIONAL.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    fireEvent.click(await screen.findByRole('button', { name: /import 1 po/i }));

    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith('save_purchase_order', expect.anything()));
    const call = mocks.rpc.mock.calls.find(([name]) => name === 'save_purchase_order')!;
    const items = (call[1] as { p_items: Array<Record<string, unknown>> }).p_items;
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      expect(item).not.toHaveProperty('unit_cost');
      expect(item).not.toHaveProperty('unit_cost_cents');
    }
  });

  it('treats a cleared cost box as missing, not $0, until the admin types a cost', async () => {
    mocks.processDocumentWithOCR.mockResolvedValue({
      success: true,
      raw_text: 'parsed',
      document_type: 'purchase_order',
      parsed_data: {
        vendor_name: 'Vendor A',
        invoice_number: 'INV-CLEARED',
        invoice_date: '2026-07-16',
        items: [{ product_name: product.product_name, quantity: 2, unit_cost_text: '0.000', extended_total_text: '0.00', hasTotal: true, unit_size: 'GAL' }],
      },
      confidence: 1,
      processing_time_ms: 1,
    });

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'INV-CLEARED.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    await screen.findByRole('button', { name: /import 0 pos/i });

    const costInput = screen.getByRole('spinbutton', { name: /unit cost for/i });
    fireEvent.change(costInput, { target: { value: '' } });

    expect(await screen.findByRole('button', { name: /import 0 pos/i })).toBeDisabled();
    expect(costInput).toHaveAccessibleDescription(/enter a unit cost/i);

    // An explicit 0 is the admin's choice and imports.
    fireEvent.change(costInput, { target: { value: '0' } });
    fireEvent.click(await screen.findByRole('button', { name: /import 1 po/i }));
    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith(
      'save_purchase_order',
      expect.objectContaining({
        p_items: [expect.objectContaining({ unit_cost: 0, unit_cost_cents: 0 })],
      }),
    ));
  });

  it('checks a whole-cent supplier line total before saving and after edits', async () => {
    const row = { product_name: product.product_name, quantity: 2, unit_cost_text: '10.00', hasTotal: true, extended_total_text: '12.00', unit_size: 'GAL' };
    mocks.processDocumentWithOCR.mockResolvedValue({
      success: true, parsed_data: { vendor_name: 'Test', invoice_number: 'PAIR', items: [row] },
    });
    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'PAIR.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    const cost = await screen.findByRole('spinbutton', { name: /unit cost for/i });
    expect(cost).toHaveAccessibleDescription(/do not match the supplier line total/i);
    expect(screen.getByRole('button', { name: /import 0 pos/i })).toBeDisabled();
    fireEvent.change(cost, { target: { value: '6.00' } });
    expect(screen.getByRole('button', { name: /import 1 po/i })).toBeEnabled();
    fireEvent.change(cost, { target: { value: '6.01' } });
    expect(screen.getByRole('button', { name: /import 0 pos/i })).toBeDisabled();
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_purchase_order', expect.anything());
  });

  it('explains why a removed line no longer agrees with the original supplier subtotal', async () => {
    const row = { product_name: product.product_name, quantity: 2, unit_cost_text: '10.00', hasTotal: true, extended_total_text: '20.00', unit_size: 'GAL' };
    mocks.processDocumentWithOCR.mockResolvedValue({
      success: true, parsed_data: { vendor_name: 'Test', invoice_number: 'SUMMARY', expectedCents: '4000', items: [row, row] },
    });
    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'SUMMARY.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    fireEvent.click((await screen.findAllByRole('button', { name: 'Remove item' }))[0]);
    expect(screen.getByText(/after removing a line/i)).toHaveTextContent(/manually/i);
    expect(screen.getByRole('button', { name: /import 0 pos/i })).toBeDisabled();
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_purchase_order', expect.anything());
  });

  it.each(['120.00', '10.1234', '45.5', '34.21', '16.91'])('requires verified unit cost for a lone supplier amount %s', async (amount) => {
    mocks.processDocumentWithOCR.mockResolvedValue({
      success: true,
      parsed_data: { vendor_name: 'A', invoice_number: 'LONE', expectedCents: '12000', items: [{
        product_name: product.product_name, quantity: 12, unit_cost: Number(amount),
        ...(amount === '45.5' ? {} : { unit_cost_text: amount, hasTotal: ['34.21', '16.91'].includes(amount), extended_total_text: amount === '16.91' ? 'N/C' : undefined }), unit_size: 'CASE',
      }] },
    });
    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'LONE.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    expect(await screen.findByRole('button', { name: /import 0 pos/i })).toBeDisabled();
    expect(screen.queryByText('Ready')).toBeNull();
    expect(screen.getByText('Needs review')).toBeInTheDocument();
    expect(screen.getByText(/supplier amount/i)).toHaveTextContent(amount);
    expect(screen.getByText(/enter the verified unit cost/i)).toBeInTheDocument();
    const cost = screen.getByRole('spinbutton', { name: /unit cost for/i });
    expect(cost).toHaveValue(null);
    fireEvent.change(cost, { target: { value: '120.00' } });
    expect(screen.getByRole('alert')).toHaveTextContent(/supplier subtotal/i);
    expect(screen.getByRole('button', { name: /import 0 pos/i })).toBeDisabled();
    fireEvent.change(cost, { target: { value: '10.00' } });
    fireEvent.click(await screen.findByRole('button', { name: /import 1 po/i }));
    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith('save_purchase_order',
      expect.objectContaining({ p_items: [expect.objectContaining({ quantity_ordered: 12, unit_cost_cents: 1000 })] })));
  });

  it('keeps an explicit OCR zero when the admin then picks the product (no catalog cost fallback)', async () => {
    mocks.processDocumentWithOCR.mockResolvedValue({
      success: true,
      raw_text: 'parsed',
      document_type: 'purchase_order',
      parsed_data: {
        vendor_name: 'Vendor A',
        invoice_number: 'INV-PICK',
        invoice_date: '2026-07-16',
        items: [{ product_name: 'Unknown Product', quantity: 2, unit_cost: 0, unit_cost_text: '0.00', extended_total_text: '0.00', hasTotal: true, unit_size: 'GAL' }],
      },
      confidence: 1,
      processing_time_ms: 1,
    });

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'INV-PICK.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    await screen.findByRole('button', { name: /import 0 pos/i });

    expect(screen.getByRole('spinbutton', { name: /unit cost for/i })).toHaveValue(0);
    fireEvent.click(screen.getByRole('button', { name: /select product/i }));

    fireEvent.change(await screen.findByPlaceholderText(/search by name/i), { target: { value: 'atrazine' } });
    const pickerRows = await screen.findAllByRole('button', { name: /atrazine 4l/i });
    fireEvent.click(pickerRows[pickerRows.length - 1]);
    fireEvent.click(await screen.findByRole('button', { name: /import 1 po/i }));

    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith(
      'save_purchase_order',
      expect.objectContaining({
        p_items: [expect.objectContaining({ unit_cost: 0, unit_cost_cents: 0 })],
      }),
    ));
  });

  it('keeps an explicit typed 0 when the admin then picks the product (no catalog cost fallback)', async () => {
    mocks.processDocumentWithOCR.mockResolvedValue({
      success: true,
      raw_text: 'parsed',
      document_type: 'purchase_order',
      parsed_data: {
        vendor_name: 'Vendor A',
        invoice_number: 'INV-PICK',
        invoice_date: '2026-07-16',
        items: [{ product_name: 'Unknown Product', quantity: 2, unit_cost_text: '5', hasTotal: false, unit_size: 'GAL' }],
      },
      confidence: 1,
      processing_time_ms: 1,
    });

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'INV-PICK.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    await screen.findByRole('button', { name: /import 0 pos/i });

    fireEvent.change(screen.getByRole('spinbutton', { name: /unit cost for/i }), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: /select product/i }));

    fireEvent.change(await screen.findByPlaceholderText(/search by name/i), { target: { value: 'atrazine' } });
    const pickerRows = await screen.findAllByRole('button', { name: /atrazine 4l/i });
    fireEvent.click(pickerRows[pickerRows.length - 1]);
    fireEvent.click(await screen.findByRole('button', { name: /import 1 po/i }));

    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith(
      'save_purchase_order',
      expect.objectContaining({
        p_items: [expect.objectContaining({ unit_cost: 0, unit_cost_cents: 0 })],
      }),
    ));
  });

  it('refuses a typed cost whose dollar number cannot carry its exact cents, and saves agreeing dollars and cents otherwise', async () => {
    const row = { product_name: product.product_name, quantity: 2, unit_cost_text: '1234567.89', hasTotal: true, extended_total_text: '2469135.78', unit_size: 'GAL' };
    mocks.processDocumentWithOCR.mockResolvedValue({
      success: true, parsed_data: { vendor_name: 'Test', invoice_number: 'LARGEST', items: [row] },
    });
    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'INV-LARGEST.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    await screen.findByRole('button', { name: /import 1 po/i });

    // 90071992547409.91 has exact cents (9007199254740991), but as a JSON number its dollars read
    // 90071992547409.9, so save_purchase_order would refuse the pair (PO_UNIT_COST_CENTS_MISMATCH).
    // It is refused here instead, before anything is sent.
    const costInput = screen.getByRole('spinbutton', { name: /unit cost for/i });
    fireEvent.change(costInput, { target: { value: '90071992547409.91' } });
    expect(await screen.findByRole('button', { name: /import 0 pos/i })).toBeDisabled();
    expect(costInput).toHaveAttribute('aria-invalid', 'true');
    expect(costInput).toHaveAccessibleDescription(/too large to save exactly/i);
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_purchase_order', expect.anything());

    // A large but real cost: the dollars and the cents sent agree exactly.
    fireEvent.change(costInput, { target: { value: '1234567.89' } });
    fireEvent.click(await screen.findByRole('button', { name: /import 1 po/i }));
    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith(
      'save_purchase_order',
      expect.objectContaining({ p_items: [expect.objectContaining({ unit_cost: 1234567.89, unit_cost_cents: 123456789 })] }),
    ));
  });

  it('refuses a typed cost too precise for a number instead of shortening it', async () => {
    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'INV-TYPED.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    await screen.findByRole('button', { name: /import 1 po/i });

    // parseFloat('10.0000000000000001') is exactly 10; the typed text must still be refused.
    const costInput = screen.getByRole('spinbutton', { name: /unit cost for/i });
    fireEvent.change(costInput, { target: { value: '10.0000000000000001' } });

    expect(await screen.findByRole('button', { name: /import 0 pos/i })).toBeDisabled();
    expect(costInput).toHaveAttribute('aria-invalid', 'true');
    expect(costInput).toHaveAccessibleDescription(/no more than two decimal places/i);
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_purchase_order', expect.anything());
  });

  it('lets a rep review a lone amount without including cost in the saved PO', async () => {
    mocks.role = 'sales_rep';
    mocks.processDocumentWithOCR.mockResolvedValue({
      success: true,
      parsed_data: { vendor_name: 'A', invoice_number: 'REP-LONE', items: [{
        product_name: product.product_name, quantity: 12, unit_size: 'CASE', unit_cost_text: '120.00', hasTotal: false,
      }] },
    });
    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'REP-LONE.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    expect(await screen.findByText(/package size can look like a quantity/i)).toBeInTheDocument();
    expect(screen.queryByText(/supplier amount/i)).toBeNull();
    expect(screen.queryByText('Ready')).toBeNull();
    expect(screen.getByText('Needs review')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: /import 1 po/i }));
    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith('save_purchase_order', expect.anything()));
    const call = mocks.rpc.mock.calls.find(([name]) => name === 'save_purchase_order')!;
    const { p_items } = call[1] as { p_items: Array<Record<string, unknown>> };
    expect(p_items).toHaveLength(1);
    expect(p_items[0]).toMatchObject({ quantity_ordered: 12 });
    expect(p_items[0]).not.toHaveProperty('unit_cost');
    expect(p_items[0]).not.toHaveProperty('unit_cost_cents');
  });

  it('a sales rep import sends no cost and shows no cost columns (purchase cost is admin-only)', async () => {
    mocks.role = 'sales_rep';
    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'INV-REP.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    // Wait for the review table before checking that it has no cost column.
    const importButton = await screen.findByRole('button', { name: /import 1 po/i });
    expect(screen.queryByText('Unit Cost')).not.toBeInTheDocument();
    fireEvent.click(importButton);

    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith('save_purchase_order', expect.anything()));
    const call = mocks.rpc.mock.calls.find(([name]) => name === 'save_purchase_order')!;
    const items = (call[1] as { p_items: Array<Record<string, unknown>> }).p_items;
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      expect(item).not.toHaveProperty('unit_cost');
      expect(item).not.toHaveProperty('unit_cost_cents');
    }
  });

  it('canonicalizes identity boundary whitespace before saving', async () => {
    const vendorName = '\u00a0Vendor A\t';
    const invoiceNumber = '\tINV-NBSP\u00a0';
    mocks.processDocumentWithOCR.mockResolvedValue({
      success: true,
      raw_text: 'parsed with non-ASCII boundary whitespace',
      document_type: 'purchase_order',
      parsed_data: {
        vendor_name: vendorName,
        invoice_number: invoiceNumber,
        invoice_date: '2026-07-16',
        items: [{
          product_name: product.product_name,
          quantity: 2,
          unit_cost_text: '10', extended_total_text: '20.00', hasTotal: true,
          unit_size: 'GAL',
        }],
      },
      confidence: 1,
      processing_time_ms: 1,
    });

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'INV-NBSP.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    fireEvent.click(await screen.findByRole('button', { name: /import 1 po/i }));

    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith(
      'save_purchase_order',
      expect.objectContaining({
        p_po_payload: expect.objectContaining({
          vendor: 'Vendor A',
          bulk_import_vendor_reference: 'INV-NBSP',
        }),
      }),
    ));
  });

  it('rejects an invisible whitespace-only vendor before creating a duplicate claim', async () => {
    mocks.processDocumentWithOCR.mockResolvedValue({
      success: true,
      raw_text: 'parsed without vendor',
      document_type: 'purchase_order',
      parsed_data: {
        vendor_name: '\u00a0\t',
        invoice_number: 'INV-NO-VENDOR',
        invoice_date: '2026-07-16',
        items: [{
          product_name: product.product_name,
          quantity: 2,
          unit_cost_text: '10', extended_total_text: '20.00', hasTotal: true,
          unit_size: 'GAL',
        }],
      },
      confidence: 1,
      processing_time_ms: 1,
    });

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'INV-NO-VENDOR.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));

    const importButton = await screen.findByRole('button', { name: /import 0 pos/i });
    expect(importButton).toBeDisabled();
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_purchase_order', expect.anything());

    fireEvent.change(screen.getByPlaceholderText('Vendor name...'), {
      target: { value: 'Vendor B' },
    });
    expect(await screen.findByRole('button', { name: /import 1 po/i })).toBeEnabled();
  });

  it('matches a product that sits past the first 1,000 active products', async () => {
    const filler = Array.from({ length: 1000 }, (_, i) => ({
      ...product, id: `filler-${i}`, product_name: `Filler ${String(i).padStart(4, '0')}`, sku: `F-${i}`,
    }));
    const late = { ...product, id: 'product-late', product_name: 'Zinc Late 2.5', sku: 'ZN-LATE' };
    mocks.from.mockImplementation(() => serverCapped([...filler, late]));
    mocks.processDocumentWithOCR.mockImplementation(async (file: File) => ({
      success: true,
      raw_text: 'parsed',
      document_type: 'purchase_order',
      parsed_data: {
        vendor_name: 'Vendor A',
        invoice_number: file.name,
        invoice_date: '2026-07-16',
        items: [{ product_name: late.product_name, quantity: 2, unit_cost_text: '10', extended_total_text: '20.00', hasTotal: true, unit_size: 'GAL' }],
      },
      confidence: 1,
      processing_time_ms: 1,
    }));

    render(<BulkPOImport {...defaultProps} />);
    fireEvent.change(document.querySelector('#po-pdf-upload')!, {
      target: { files: [new File(['one'], 'INV-LATE.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /process 1 file/i }));
    fireEvent.click(await screen.findByRole('button', { name: /import 1 po/i }));

    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith(
      'save_purchase_order',
      expect.objectContaining({ p_items: [expect.objectContaining({ product_id: 'product-late' })] }),
    ));
  });
});
