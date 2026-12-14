/**
 * InvoicePrintDialog.test.tsx — Tests for invoice print options dialog
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import InvoicePrintDialog from './InvoicePrintDialog';

describe('InvoicePrintDialog', () => {
  const defaultProps = {
    open: true,
    onClose: vi.fn(),
    invoiceNumbers: ['CS-1001'],
    invoiceType: 'field_application',
    hasShares: true,
    onPrint: vi.fn(),
    loading: false,
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders when open=true', () => {
    render(<InvoicePrintDialog {...defaultProps} />);
    expect(screen.getByText('Print CS-1001')).toBeInTheDocument();
  });

  it('does not render when open=false', () => {
    render(<InvoicePrintDialog {...defaultProps} open={false} />);
    expect(screen.queryByText('Print CS-1001')).not.toBeInTheDocument();
  });

  it('shows EPA checkbox always', () => {
    render(<InvoicePrintDialog {...defaultProps} invoiceType="standard" hasShares={false} />);
    expect(screen.getByText('Show EPA registration numbers')).toBeInTheDocument();
  });

  it('shows grower shares checkbox when hasShares=true', () => {
    render(<InvoicePrintDialog {...defaultProps} hasShares={true} />);
    expect(screen.getByText('Show grower shares')).toBeInTheDocument();
  });

  it('prints a Bill Split invoice with its shares unless someone unticks them', () => {
    const onPrint = vi.fn();
    render(<InvoicePrintDialog {...defaultProps} invoiceType="chemical_sale" hasShares sharesOnByDefault onPrint={onPrint} />);
    fireEvent.click(screen.getByRole('button', { name: /download pdf/i }));
    expect(onPrint).toHaveBeenCalledWith(expect.objectContaining({ show_shares: true }));
  });

  it('calls a Bill Split table payer shares, since a landlord payer is not a grower', () => {
    render(<InvoicePrintDialog {...defaultProps} invoiceType="chemical_sale" hasShares sharesOnByDefault />);
    expect(screen.getByText('Show who pays')).toBeInTheDocument();
    expect(screen.getByText('Each payer, their share and amount')).toBeInTheDocument();
    expect(screen.queryByText('Show grower shares')).not.toBeInTheDocument();
  });

  it("a payer's misc charge invoice offers the payer table and prints it by default, like the chemical sale", () => {
    const onPrint = vi.fn();
    render(<InvoicePrintDialog {...defaultProps} invoiceType="misc_charge" hasShares sharesOnByDefault onPrint={onPrint} />);
    expect(screen.getByText('Show who pays')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /download pdf/i }));
    expect(onPrint).toHaveBeenCalledWith(expect.objectContaining({ show_shares: true }));
  });

  it('hides grower shares checkbox when hasShares=false', () => {
    render(<InvoicePrintDialog {...defaultProps} hasShares={false} />);
    expect(screen.queryByText('Show grower shares')).not.toBeInTheDocument();
  });

  it('shows price per acre checkbox for field_application type', () => {
    render(<InvoicePrintDialog {...defaultProps} invoiceType="field_application" />);
    expect(screen.getByText('Show price per acre')).toBeInTheDocument();
  });

  it('hides price per acre checkbox for non-field_application type', () => {
    render(<InvoicePrintDialog {...defaultProps} invoiceType="standard" />);
    expect(screen.queryByText('Show price per acre')).not.toBeInTheDocument();
  });

  it('calls onPrint with all options (current format by default) when Download PDF clicked', () => {
    render(<InvoicePrintDialog {...defaultProps} />);
    fireEvent.click(screen.getByRole('button', { name: /download pdf/i }));
    expect(defaultProps.onPrint).toHaveBeenCalledWith({
      show_shares: true,
      show_price_per_acre: true,
      show_epa_registration: true,
      format: 'current',
    });
  });

  it('passes format: legacy when Old Print is selected (#30)', () => {
    render(<InvoicePrintDialog {...defaultProps} />);
    fireEvent.click(screen.getByRole('radio', { name: /old print/i }));
    fireEvent.click(screen.getByRole('button', { name: /download pdf/i }));
    expect(defaultProps.onPrint).toHaveBeenCalledWith(
      expect.objectContaining({ format: 'legacy' }),
    );
  });

  it('toggling checkboxes changes the options passed to onPrint', () => {
    render(<InvoicePrintDialog {...defaultProps} />);
    // Uncheck EPA checkbox
    const checkboxes = screen.getAllByRole('checkbox');
    const epaCheckbox = checkboxes[checkboxes.length - 1]; // Last one is EPA
    fireEvent.click(epaCheckbox);
    fireEvent.click(screen.getByRole('button', { name: /download pdf/i }));
    expect(defaultProps.onPrint).toHaveBeenCalledWith(
      expect.objectContaining({ show_epa_registration: false }),
    );
  });

  it('calls onClose when Cancel clicked', () => {
    render(<InvoicePrintDialog {...defaultProps} />);
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(defaultProps.onClose).toHaveBeenCalledTimes(1);
  });

  it('Download PDF and Cancel reach 44px below md', () => {
    render(<InvoicePrintDialog {...defaultProps} />);
    expect(screen.getByRole('button', { name: /download pdf/i })).toHaveClass('min-h-11', 'md:min-h-0');
    expect(screen.getByRole('button', { name: /^cancel$/i })).toHaveClass('min-h-11', 'md:min-h-0');
  });

  it('disables Download PDF button when loading', () => {
    render(<InvoicePrintDialog {...defaultProps} loading={true} />);
    expect(screen.getByRole('button', { name: /download pdf/i })).toBeDisabled();
  });

  it('locks the layout and include choices while a download runs', () => {
    const { rerender } = render(<InvoicePrintDialog {...defaultProps} invoiceType="field_application" hasShares loading />);
    const choices = [...screen.getAllByRole('radio'), ...screen.getAllByRole('checkbox')];
    expect(choices).toHaveLength(5);
    for (const c of choices) expect(c).toBeDisabled();
    rerender(<InvoicePrintDialog {...defaultProps} invoiceType="field_application" hasShares loading={false} />);
    for (const c of choices) expect(c).toBeEnabled();
  });

  // Review #1873 MED 5: a download can't be dismissed and then land anyway.
  it('Cancel, the close button and Escape do nothing while a download runs', () => {
    const onClose = vi.fn();
    render(<InvoicePrintDialog {...defaultProps} onClose={onClose} loading />);
    expect(screen.getByRole('button', { name: /^cancel$/i })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('starts from the default choices each time it opens', () => {
    const onPrint = vi.fn();
    const { rerender } = render(<InvoicePrintDialog {...defaultProps} onPrint={onPrint} />);
    fireEvent.click(screen.getByRole('radio', { name: /old print/i }));
    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[checkboxes.length - 1]);
    rerender(<InvoicePrintDialog {...defaultProps} onPrint={onPrint} open={false} />);
    rerender(<InvoicePrintDialog {...defaultProps} onPrint={onPrint} open />);
    fireEvent.click(screen.getByRole('button', { name: /download pdf/i }));
    expect(onPrint).toHaveBeenCalledWith({ show_shares: true, show_price_per_acre: true, show_epa_registration: true, format: 'current' });
  });

  it('names the layouts as two radio cards in one radio group, Current first and selected', () => {
    render(<InvoicePrintDialog {...defaultProps} />);
    expect(screen.getByRole('radiogroup', { name: 'Layout' })).toBeInTheDocument();
    const current = screen.getByRole('radio', { name: /current/i });
    expect(current).toBeChecked();
    expect(screen.getByText('The CRX invoice, same style as quotes')).toBeInTheDocument();
    expect(screen.getByText('Plain black and white, for growers who expect it')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /old print/i })).not.toBeChecked();
  });

  it('says a single print downloads a PDF', () => {
    render(<InvoicePrintDialog {...defaultProps} />);
    expect(screen.getByText('Downloads a PDF you can print or send.')).toBeInTheDocument();
    expect(screen.queryByText(/you will get/i)).not.toBeInTheDocument();
  });

  describe('batch', () => {
    const batch = (n: number) => Array.from({ length: n }, (_, i) => `CS-${i + 1}`);

    it('titles the dialog with the count and puts the count on the button', () => {
      render(<InvoicePrintDialog {...defaultProps} invoiceNumbers={batch(3)} />);
      expect(screen.getByText('Print 3 invoices')).toBeInTheDocument();
      expect(screen.getByText('Downloads one PDF for each invoice.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Download 3 PDFs' })).toBeInTheDocument();
    });

    it('lists both file names for two invoices', () => {
      render(<InvoicePrintDialog {...defaultProps} invoiceNumbers={batch(2)} />);
      expect(screen.getByText('You will get up to 2 files: CS-1.pdf and CS-2.pdf.')).toBeInTheDocument();
    });

    it('lists the first two and counts the rest for more than two', () => {
      render(<InvoicePrintDialog {...defaultProps} invoiceNumbers={batch(5)} />);
      expect(screen.getByText('You will get up to 5 files: CS-1.pdf, CS-2.pdf and 3 more.')).toBeInTheDocument();
    });

    it('passes the same option values as a single print', () => {
      const onPrint = vi.fn();
      render(<InvoicePrintDialog {...defaultProps} invoiceNumbers={batch(3)} onPrint={onPrint} />);
      fireEvent.click(screen.getByRole('button', { name: 'Download 3 PDFs' }));
      expect(onPrint).toHaveBeenCalledWith({
        show_shares: true,
        show_price_per_acre: true,
        show_epa_registration: true,
        format: 'current',
      });
    });
  });

  describe('M10: one page per customer on split sales', () => {
    const payerPages = [
      { customer_name: 'Maple Hollow Farms', invoice_number: 'CS-2026-0012-1', split_percentage: 60 },
      { customer_name: 'Cedar Ridge Ag', invoice_number: 'CS-2026-0012-2', split_percentage: 40 },
    ];
    const bill = { ...defaultProps, invoiceType: 'chemical_sale', hasShares: true, sharesOnByDefault: true, payerPages };

    it('is on by default for a chemical sale, names each page, and locks Show who pays on', () => {
      const onPrint = vi.fn();
      render(<InvoicePrintDialog {...bill} onPrint={onPrint} />);
      expect(screen.getByRole('checkbox', { name: /one page per customer on split sales/i })).toBeChecked();
      // Sol HIGH: an invoice can run over a sheet, so the dialog names invoices, never sheet numbers.
      const help = screen.getByText(/Maple Hollow Farms, CS-2026-0012-1 \(60%\); Cedar Ridge Ag, CS-2026-0012-2 \(40%\)\./);
      expect(help.textContent).not.toMatch(/Page \d/);
      expect(help.textContent).toMatch(/footer names its invoice/);
      // Sol r2: a file holding other payers' invoices is for printing, never for emailing to one payer.
      expect(screen.queryByText(/print or send/)).not.toBeInTheDocument();
      expect(screen.getByText(/Do not email this file/)).toBeInTheDocument();
      const whoPays = screen.getByRole('checkbox', { name: /show who pays/i });
      expect(whoPays).toBeChecked();
      expect(whoPays).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: 'Download PDF (2 invoices)' }));
      expect(onPrint).toHaveBeenCalledWith(expect.objectContaining({ one_page_per_payer: true, show_shares: true }));
    });

    it('turned off, prints this payer only, with the Download PDF button', () => {
      const onPrint = vi.fn();
      render(<InvoicePrintDialog {...bill} onPrint={onPrint} />);
      fireEvent.click(screen.getByRole('checkbox', { name: /one page per customer on split sales/i }));
      expect(screen.getByRole('checkbox', { name: /show who pays/i })).toBeEnabled();
      // Sol LOW: no mailing directions for a file that holds one invoice.
      expect(screen.queryByText(/Maple Hollow Farms, CS-2026-0012-1/)).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Download PDF' }));
      expect(onPrint.mock.calls[0][0]).not.toHaveProperty('one_page_per_payer');
    });

    it("is offered but off for a payer's misc charge draft (default on is for chemical sales)", () => {
      render(<InvoicePrintDialog {...bill} invoiceType="misc_charge" />);
      expect(screen.getByRole('checkbox', { name: /one page per customer on split sales/i })).not.toBeChecked();
    });

    it('is not offered when this user can open only one payer (a rep, pick 3), nor in a batch', () => {
      const { unmount } = render(<InvoicePrintDialog {...bill} payerPages={payerPages.slice(0, 1)} />);
      expect(screen.queryByText('One page per customer on split sales')).not.toBeInTheDocument();
      unmount();
      render(<InvoicePrintDialog {...bill} invoiceNumbers={['CS-2026-0012-1', 'CS-2026-0012-2']} />);
      expect(screen.queryByText('One page per customer on split sales')).not.toBeInTheDocument();
    });
  });
});
