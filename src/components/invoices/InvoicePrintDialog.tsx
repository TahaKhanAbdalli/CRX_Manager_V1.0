import { useId, useState } from 'react';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import { Printer } from 'lucide-react';
import type { InvoicePrintOptions } from '../../types';

interface InvoicePrintDialogProps {
  open: boolean;
  onClose: () => void;
  /** Invoice numbers being printed: one for a single print, the selection for a batch. Each becomes a file name. */
  invoiceNumbers?: string[];
  invoiceType: string;
  hasShares: boolean;
  /** A Bill Split invoice prints its payer table unless someone unticks it. */
  sharesOnByDefault?: boolean;
  /**
   * M10: a Bill Split's payers this user may open (two or more offer "One page per customer on split sales").
   * Each prints its own saved invoice as a page of one file.
   */
  payerPages?: Array<{ customer_name: string; invoice_number?: string | null; split_percentage: number }>;
  onPrint: (options: InvoicePrintOptions) => void;
  loading?: boolean;
}

export default function InvoicePrintDialog({ open, onClose, invoiceNumbers = [], loading = false, ...form }: InvoicePrintDialogProps) {
  const count = invoiceNumbers.length;
  const title = count > 1 ? `Print ${count} invoices` : count === 1 ? `Print ${invoiceNumbers[0]}` : 'Print invoice';
  // Nothing closes the dialog while a download runs, so a PDF never arrives after it was dismissed.
  // The choices live in PrintOptions, which Modal unmounts on close, so each opening starts from the defaults.
  return (
    <Modal open={open} onClose={onClose} closeDisabled={loading} title={title}>
      <PrintOptions {...form} invoiceNumbers={invoiceNumbers} loading={loading} onClose={onClose} />
    </Modal>
  );
}

function PrintOptions({
  onClose,
  invoiceNumbers,
  invoiceType,
  hasShares,
  sharesOnByDefault = false,
  payerPages = [],
  onPrint,
  loading,
}: Omit<InvoicePrintDialogProps, 'open' | 'invoiceNumbers' | 'loading'> & { invoiceNumbers: string[]; loading: boolean }) {
  const layoutName = `print-layout-${useId()}`;
  const count = invoiceNumbers.length;
  const isBatch = count > 1;
  const files = invoiceNumbers.map((n) => `${n}.pdf`);
  // "Up to": an invoice whose lines can't be read is skipped and named in the toast.
  const batchNote = isBatch
    ? `You will get up to ${count} files: ${count === 2 ? `${files[0]} and ${files[1]}` : `${files[0]}, ${files[1]} and ${count - 2} more`}.`
    : null;
  const isFieldApp = invoiceType === 'field_application';

  const [showShares, setShowShares] = useState(sharesOnByDefault || (isFieldApp && hasShares));
  const [showPricePerAcre, setShowPricePerAcre] = useState(isFieldApp);
  const [showEpa, setShowEpa] = useState(true);
  // Field-app parity #30: ChemMan "Print" (current) vs "Old Print" (legacy).
  const [format, setFormat] = useState<'current' | 'legacy'>('current');
  // M10: Chem Man prints a page per payer of a split sale, so it starts on for a chemical sale (Taha, "M10 A A").
  const offersPages = !isBatch && payerPages.length > 1;
  const [pagePerPayer, setPagePerPayer] = useState(offersPages && invoiceType === 'chemical_sale');
  const onePerPayer = offersPages && pagePerPayer;

  const handlePrint = () => {
    onPrint({
      // Each page shows who pays, so its payer sees the whole sale (M10).
      show_shares: showShares || onePerPayer,
      show_price_per_acre: showPricePerAcre,
      show_epa_registration: showEpa,
      format,
      ...(onePerPayer ? { one_page_per_payer: true } : {}),
    });
  };

  return (
    <div className="space-y-4">
      <p className="text-sm text-secondary">
        {isBatch ? 'Downloads one PDF for each invoice.' : onePerPayer ? 'Downloads one PDF to print and mail.' : 'Downloads a PDF you can print or send.'}
      </p>

      {/* Layout: current vs legacy "Old print" (field-app parity #30) */}
      {/* Locked while a download runs, so the choices shown are the ones it uses. */}
      <fieldset disabled={loading}>
        <legend className="text-xs font-medium text-secondary mb-1.5">Layout</legend>
        <div role="radiogroup" aria-label="Layout" className="grid gap-2 sm:grid-cols-2">
          {([
            ['current', 'Current', 'The CRX invoice, same style as quotes'],
            ['legacy', 'Old print', 'Plain black and white, for growers who expect it'],
          ] as const).map(([value, label, hint]) => (
            <label
              key={value}
              className="flex min-h-11 md:min-h-0 cursor-pointer items-start gap-3 rounded-lg border border-gray-200 p-3 transition hover:bg-gray-50 has-[:checked]:border-crx-green has-[:checked]:bg-crx-green-tint has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-crx-green"
            >
              <input
                type="radio"
                name={layoutName}
                value={value}
                checked={format === value}
                onChange={() => setFormat(value)}
                className="mt-0.5 h-4 w-4 border-gray-300 text-crx-green focus:ring-crx-green"
              />
              <span>
                <span className="block text-sm font-medium text-nav-dark">{label}</span>
                <span className="block text-xs text-secondary">{hint}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      {offersPages && <SplitSaleOption payerPages={payerPages} checked={pagePerPayer} onChange={setPagePerPayer} disabled={loading} />}

      <fieldset disabled={loading} className="space-y-3">
        <legend className="text-xs font-medium text-secondary mb-1.5">Include</legend>
        {hasShares && <SharesOption billSplit={sharesOnByDefault} checked={showShares} locked={onePerPayer} onChange={setShowShares} />}

        {isFieldApp && (
          <label className="flex min-h-11 md:min-h-0 items-center gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={showPricePerAcre}
              onChange={(e) => setShowPricePerAcre(e.target.checked)}
              className="w-4 h-4 rounded border-gray-300 text-crx-green focus:ring-crx-green"
            />
            <div>
              <div className="text-sm font-medium text-nav-dark">Show price per acre</div>
              <div className="text-xs text-secondary">The total cost divided by acres treated</div>
            </div>
          </label>
        )}

        <label className="flex min-h-11 md:min-h-0 items-center gap-3 cursor-pointer">
          <input
            type="checkbox"
            checked={showEpa}
            onChange={(e) => setShowEpa(e.target.checked)}
            className="w-4 h-4 rounded border-gray-300 text-crx-green focus:ring-crx-green"
          />
          <div>
            <div className="text-sm font-medium text-nav-dark">Show EPA registration numbers</div>
            <div className="text-xs text-secondary">A column in the product table</div>
          </div>
        </label>
      </fieldset>

      {batchNote && <p className="text-sm text-secondary">{batchNote}</p>}

      <div className="flex flex-col-reverse gap-2 pt-2 md:flex-row md:justify-end md:gap-3">
        <Button variant="ghost" className="min-h-11 md:min-h-0" onClick={onClose} disabled={loading}>Cancel</Button>
        <Button
          className="min-h-11 md:min-h-0"
          icon={<Printer className="w-4 h-4" />}
          onClick={handlePrint}
          loading={loading}
        >
          {downloadLabel(count, onePerPayer ? payerPages.length : 0)}
        </Button>
      </div>
    </div>
  );
}

function downloadLabel(count: number, pages: number): string {
  if (count > 1) return `Download ${count} PDFs`;
  return pages > 1 ? `Download PDF (${pages} invoices)` : 'Download PDF';
}

/** M10: "One page per customer on split sales", naming each page's payer, invoice and share. */
function SplitSaleOption({ payerPages, checked, onChange, disabled }: {
  payerPages: NonNullable<InvoicePrintDialogProps['payerPages']>;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled: boolean;
}) {
  const pct = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 });
  // Invoices, not sheet numbers: one can run over a sheet (Sol HIGH); each sheet's footer names its invoice.
  const invoices = payerPages
    .map((p) => `${p.customer_name}${p.invoice_number ? `, ${p.invoice_number}` : ''} (${pct.format(p.split_percentage)}%)`)
    .join('; ');
  return (
    <fieldset disabled={disabled}>
      <legend className="text-xs font-medium text-secondary mb-1.5">Split sale</legend>
      <label className="flex min-h-11 md:min-h-0 items-start gap-3 cursor-pointer">
        <input
          type="checkbox"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
          className="mt-0.5 w-4 h-4 rounded border-gray-300 text-crx-green focus:ring-crx-green"
        />
        <div>
          <div className="text-sm font-medium text-nav-dark">One page per customer on split sales</div>
          <div className="text-xs text-secondary">
            {checked
              ? `One file holds all ${payerPages.length} invoices, each starting on a new sheet: ${invoices}. Every page's footer names its invoice; mail each invoice's pages to its payer. Do not email this file: it holds every payer's invoice.`
              : 'Prints this payer\'s invoice only, for emailing or mailing to them.'}
          </div>
        </div>
      </label>
    </fieldset>
  );
}

/** Show who pays (a Bill Split) or grower shares; locked on while each payer gets a page (M10). */
function SharesOption({ billSplit, checked, locked, onChange }: { billSplit: boolean; checked: boolean; locked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className={`flex min-h-11 md:min-h-0 items-center gap-3 ${locked ? 'cursor-not-allowed' : 'cursor-pointer'}`}>
      <input
        type="checkbox"
        checked={checked || locked}
        disabled={locked}
        onChange={(e) => onChange(e.target.checked)}
        className="w-4 h-4 rounded border-gray-300 text-crx-green focus:ring-crx-green"
      />
      <div>
        {/* Only a Bill Split prints its shares by default; its payers may be landlords, not growers. */}
        <div className="text-sm font-medium text-nav-dark">{billSplit ? 'Show who pays' : 'Show grower shares'}</div>
        <div className="text-xs text-secondary">
          {billSplit ? 'Each payer, their share and amount' : 'Split percentages, acres, and amounts per grower'}
          {locked && '. Stays on for one page per customer.'}
        </div>
      </div>
    </label>
  );
}
