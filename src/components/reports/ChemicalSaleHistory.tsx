// M15: Reports › Operational › Chemical History, Sales view. What was billed: posted, overdue and paid chemical-sale invoice lines,
// one row per payer (get_chemical_sale_history, 20270422180000). Cost and margin are admin-only; the database
// already returns them empty for a sales rep, and the columns are not drawn either.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { Link } from 'react-router-dom';
import { Download, Printer, SlidersHorizontal, X } from 'lucide-react';
import Card from '../ui/Card';
import Button from '../ui/Button';
import Modal from '../ui/Modal';
import Dropdown from '../ui/Dropdown';
import DatePicker from '../ui/DatePicker';
import DataTable, { type Column } from '../ui/DataTable';
import EmptyState, { LoadFailedState } from '../ui/EmptyState';
import ProductSearchPicker from '../products/ProductSearchPicker';
import CustomerSearchPicker from '../customers/CustomerSearchPicker';
import { supabase, assertRpcResult } from '../../lib/db';
import { fetchAllRows } from '../../lib/pagedRead';
import { listProductCategories } from '../../lib/productSetup';
import { exportToCSV } from '../../lib/csvExport';
import { formatCents } from '../../lib/money';
import { parseLocalDate } from '../../lib/dateUtils';
import { applyTableSearchSort, type SortDir } from '../../lib/tableSearchSort';
import { useIsPhone, useIsBelowXl, useIsBelowLg } from '../../hooks/useIsPhone';
import {
  DATE_PRESETS, NO_SALE_FILTERS, activeFilterCount, fmtQuantity, isNoCharge, saleHistoryArgs, saleHistoryCsvColumns, saleTotals,
  splitLabel, totalsNote, type ChemicalSaleFilters, type SaleTotals,
} from '../../lib/chemicalSaleHistory';
import type { ChemicalSaleHistoryRow } from '../../types';


interface Props {
  isAdmin: boolean;
  startDate: string;
  endDate: string;
  onDates: (start: string, end: string) => void;
  onPreset: (key: string) => void;
  activePreset: string | null;
  /** The preset's dates, for the phone sheet's draft (applied only on Apply filters). */
  presetDates: (key: string) => { start: string; end: string };
}

const inputClass = 'w-full px-3 py-2 text-sm border border-gray-200 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green';
const label = 'block text-xs font-medium text-secondary mb-1';
const fmtDate = (d: string) => parseLocalDate(d).toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' });
const at = (cents: number | null, unit: string | null) => (cents == null ? '' : `@ ${formatCents(cents)}/${unit || 'unit'}`);
const NO_ROWS: ChemicalSaleHistoryRow[] = [];

function Tag({ children, tone = 'gray' }: { children: ReactNode; tone?: 'gray' | 'red' | 'blue' }) {
  const tones = { gray: 'bg-gray-100 text-gray-700', red: 'bg-red-50 text-red-700', blue: 'bg-blue-50 text-blue-700' };
  return <span className={`inline-block rounded px-1.5 py-0.5 text-[11px] font-semibold leading-none ${tones[tone]}`}>{children}</span>;
}
const Rup = () => <Tag tone="red"><abbr title="Restricted-use pesticide">RUP</abbr></Tag>;
const rowTags = (r: ChemicalSaleHistoryRow) => (
  <>
    {splitLabel(r) && <Tag tone="blue">{splitLabel(r)}</Tag>}
    {isNoCharge(r) && <Tag>No charge</Tag>}
  </>
);
const chemicalMeta = (r: ChemicalSaleHistoryRow) => [r.manufacturer, r.epa_registration ? `EPA ${r.epa_registration}` : 'no EPA reg'].filter(Boolean).join(' · ');
const invoiceLink = (r: ChemicalSaleHistoryRow) => (
  <Link to={`/invoices/${r.invoice_id}`} className="inline-flex min-h-11 items-center font-mono text-xs text-crx-green underline hover:text-crx-green-hover md:min-h-0">{r.invoice_number}</Link>
);
const qty = (r: ChemicalSaleHistoryRow) => `${fmtQuantity(Number(r.quantity))} ${r.unit ?? ''}`.trim();
const marginText = (v: number | null) => (v == null ? '—' : `${Number(v).toFixed(1)}%`);

/** The filters form, shared by the desktop card and the phone sheet. */
function FilterFields({ f, set, vendors, categories, mfg, setMfg }: {
  f: ChemicalSaleFilters;
  set: (patch: Partial<ChemicalSaleFilters>) => void;
  vendors: string[];
  categories: string[];
  mfg: string;
  setMfg: (v: string) => void;
}) {
  return (
    <>
      <div>
        <label className={label}>Product</label>
        <ProductSearchPicker value={f.productId} selectedLabel={f.productName} ariaLabel="Product"
          onSelect={(p) => set({ productId: p?.id ?? '', productName: p?.product_name ?? '' })} className="w-full" />
      </div>
      <div>
        <label className={label}>Customer (payer)</label>
        <CustomerSearchPicker value={f.customerId} selectedLabel={f.customerName} ariaLabel="Customer (payer)" activeOnly={false}
          placeholder="All customers" onSelect={(c) => set({ customerId: c?.id ?? '', customerName: c?.farm_name ?? '' })} className="w-full" />
      </div>
      <div>
        <span className={label}>Vendor</span>
        <Dropdown aria-label="Vendor" noHelperRow value={f.vendor} onChange={(v) => set({ vendor: v })}
          options={[{ value: '', label: 'All vendors' }, ...vendors.map((v) => ({ value: v, label: v }))]} />
      </div>
      <div>
        <label className={label} htmlFor="csh-mfg">Manufacturer contains</label>
        <input id="csh-mfg" type="text" value={mfg} onChange={(e) => setMfg(e.target.value)} placeholder="e.g. Bayer" className={inputClass} />
      </div>
      <div>
        <span className={label}>Category</span>
        <Dropdown aria-label="Category" noHelperRow value={f.category} onChange={(c) => set({ category: c })}
          options={[{ value: '', label: 'All categories' }, ...categories.map((c) => ({ value: c, label: c }))]} />
      </div>
    </>
  );
}

function DateFields({ start, end, onStart, onEnd, preset, onPreset }: {
  start: string; end: string; onStart: (v: string) => void; onEnd: (v: string) => void;
  preset: string | null; onPreset: (key: string) => void;
}) {
  return (
    <>
      <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 sm:flex sm:gap-3">
        <div className="sm:w-48">
          <span className={label}>Start Date</span>
          <DatePicker aria-label="Start Date" value={start || null} onChange={(v) => onStart(v ?? '')} />
        </div>
        <div className="sm:w-48">
          <span className={label}>End Date</span>
          <DatePicker aria-label="End Date" value={end || null} onChange={(v) => onEnd(v ?? '')} />
        </div>
      </div>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Date range">
        {DATE_PRESETS.filter((p) => p.key !== 'all').map((p) => (
          <button key={p.key} type="button" aria-pressed={preset === p.key} onClick={() => onPreset(p.key)}
            className={`min-h-11 px-3 py-2 text-xs font-medium rounded-lg border transition-colors md:min-h-0 ${preset === p.key ? 'border-crx-green bg-crx-green-tint text-crx-green' : 'border-gray-200 hover:bg-crx-green-tint hover:border-crx-green hover:text-crx-green'}`}>
            {p.label}
          </button>
        ))}
      </div>
    </>
  );
}

function TotalsBar({ t, isAdmin, phone }: { t: SaleTotals; isAdmin: boolean; phone: boolean }) {
  return (
    <div className="sticky bottom-[calc(3.5rem+env(safe-area-inset-bottom))] md:bottom-0 z-10 rounded-b-xl border-t border-gray-200 bg-gray-50 px-5 py-3 text-sm print:static" aria-label="Totals">
      <div className="flex flex-wrap gap-x-5 gap-y-1">
        <span><span className="font-semibold">{t.rows}</span> {t.rows === 1 ? 'row' : 'rows'}</span>
        {t.quantity && <span className="font-semibold">{t.quantity}</span>}
        <span>Total <span className="font-mono font-semibold">{formatCents(t.totalCents)}</span></span>
        {isAdmin && <>
          <span>Cost <span className="font-mono font-semibold">{t.costCents === null ? '—' : formatCents(t.costCents)}</span></span>
          <span>Margin <span className="font-semibold">{marginText(t.marginPct)}</span></span>
        </>}
      </div>
      {!phone && <p className="mt-1 text-xs text-secondary">{totalsNote(t)}</p>}
    </div>
  );
}

function SaleCard({ r, isAdmin }: { r: ChemicalSaleHistoryRow; isAdmin: boolean }) {
  return (
    <li className="rounded-xl border border-gray-200 bg-white p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-semibold text-nav-dark break-words">{r.product_name} {r.is_rup && <Rup />}</p>
          <p className="text-sm text-secondary break-words">{r.customer_name}</p>
        </div>
        <div className="shrink-0 text-right">
          <p className="font-mono font-semibold">{formatCents(Number(r.total_cents))}</p>
          <p className="text-xs text-secondary">{at(r.unit_price_cents, r.unit)}</p>
        </div>
      </div>
      <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
        <div><dt className="inline text-secondary">Acct </dt><dd className="inline">{r.account_number ?? '—'}</dd></div>
        <div><dt className="inline text-secondary">Qty </dt><dd className="inline">{qty(r)}</dd></div>
        <div><dt className="inline text-secondary">Vendor </dt><dd className="inline">{r.vendor ?? '—'}</dd></div>
        <div><dt className="inline text-secondary">Mfg </dt><dd className="inline">{r.manufacturer ?? '—'}</dd></div>
        <div className="col-span-2"><dt className="inline text-secondary">EPA reg </dt><dd className="inline">{r.epa_registration ?? '—'}</dd></div>
        {(r.crop || r.acres != null) && <div className="col-span-2"><dt className="inline text-secondary">Crop </dt><dd className="inline">{[r.crop, r.acres != null ? `${r.acres} ac` : null].filter(Boolean).join(' · ')}</dd></div>}
      </dl>
      <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
        {invoiceLink(r)} <span className="text-secondary">{fmtDate(r.invoice_date)}</span> {rowTags(r)}
      </div>
      {isAdmin && (
        <p className="mt-2 border-t border-gray-100 pt-2 text-xs text-secondary">
          Cost <span className="font-mono text-nav-dark">{r.total_cost_cents == null ? '—' : formatCents(Number(r.total_cost_cents))}</span>
          {' '}{at(r.unit_cost_cents, r.unit)} · Margin <span className="font-semibold text-nav-dark">{marginText(r.margin_pct)}</span>
        </p>
      )}
    </li>
  );
}

/** Print copy (board F): only the report, landscape, header row repeated, role-correct columns. */
function PrintReport({ rows, t, isAdmin, filterLine }: { rows: ChemicalSaleHistoryRow[]; t: SaleTotals; isAdmin: boolean; filterLine: string }) {
  return createPortal(
    <div className="crx-print-report hidden print:block text-[10px] text-black">
      <div className="mb-2 flex justify-between border-b border-black pb-1">
        <strong className="text-sm">Chemical history · Sales (billed)</strong>
        <span>Crop Rx Solutions · printed {new Date().toLocaleDateString('en-US')}</span>
      </div>
      <p className="mb-2">{filterLine}</p>
      <table className="w-full border-collapse">
        <thead>
          <tr className="border-b border-black text-left">
            <th>Date</th><th>Invoice</th><th>Customer</th><th>Chemical</th><th>EPA Reg</th><th>Mfg</th><th>Vendor</th><th>Crop / Acres</th>
            <th className="text-right">Qty</th><th className="text-right">Unit price</th><th className="text-right">Total</th>
            {isAdmin && <><th className="text-right">Unit cost</th><th className="text-right">Cost</th><th className="text-right">Margin</th></>}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.invoice_item_id} className="border-b border-gray-300 align-top">
              <td>{fmtDate(r.invoice_date)}</td>
              <td>{r.invoice_number}{splitLabel(r) ? ` (${splitLabel(r)})` : ''}</td>
              <td>{r.customer_name}{r.account_number ? ` (${r.account_number})` : ''}</td>
              <td>{r.product_name}{r.is_rup ? ' · RUP' : ''}</td>
              <td>{r.epa_registration}</td><td>{r.manufacturer}</td><td>{r.vendor}</td><td>{cropAcres(r)}</td>
              <td className="text-right">{qty(r)}</td>
              <td className="text-right">{formatCents(Number(r.unit_price_cents))}</td>
              <td className="text-right">{formatCents(Number(r.total_cents))}</td>
              {isAdmin && <><td className="text-right">{r.unit_cost_cents == null ? '' : formatCents(Number(r.unit_cost_cents))}</td><td className="text-right">{r.total_cost_cents == null ? '' : formatCents(Number(r.total_cost_cents))}</td><td className="text-right">{marginText(r.margin_pct)}</td></>}
            </tr>
          ))}
        </tbody>
        <tbody>{/* grand total once, at the end: a tfoot can repeat on every printed page */}
          <tr className="border-t border-black font-semibold">
            <td colSpan={8}>{t.rows} rows</td><td className="text-right">{t.quantity}</td><td />
            <td className="text-right">{formatCents(t.totalCents)}</td>
            {isAdmin && <><td /><td className="text-right">{t.costCents == null ? '' : formatCents(t.costCents)}</td><td className="text-right">{marginText(t.marginPct)}</td></>}
          </tr>
        </tbody>
      </table>
      <p className="mt-2">{totalsNote(t)}</p>
    </div>,
    document.body,
  );
}

/** Vendor and category choices for the filters; a failed read leaves just "All". */
function useFilterOptions() {
  const [vendors, setVendors] = useState<string[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    fetchAllRows<{ name: string }>((from, to) => supabase.from('vendors').select('name', { count: 'exact' })
      .is('deleted_at', null).order('name').order('id').range(from, to))
      .then(({ data }) => { if (live) setVendors([...new Set((data ?? []).map((v) => v.name.trim()).filter(Boolean))]); }, () => {});
    listProductCategories().then((c) => { if (live) setCategories(c.filter((x) => x.is_active).map((x) => x.name)); }, () => {});
    return () => { live = false; };
  }, []);
  return { vendors, categories };
}

/** The report's rows for the dates and filters; only the newest request may set them. */
function useSaleRows(startDate: string, endDate: string, filters: ChemicalSaleFilters, isAdmin: boolean) {
  const [retry, setRetry] = useState(0);
  // Rows belong to the exact request that read them: on the render where the dates or filters change, the
  // old rows are already not "these" rows, so they never show or export under the new filters.
  const key = JSON.stringify([startDate, endDate, filters, isAdmin, retry]);
  // A fresh token per change of request, even back to an earlier range, so an old read of it never shows.
  const token = useMemo(() => ({ key }), [key]);
  const [done, setDone] = useState<{ token: object; rows: ChemicalSaleHistoryRow[]; failed: boolean } | null>(null);
  const seq = useRef(0);
  const datesReady = Boolean(startDate && endDate && startDate <= endDate);
  useEffect(() => {
    const mine = ++seq.current;
    if (!datesReady) return;
    const args = saleHistoryArgs(startDate, endDate, filters);
    const finish = (rows: ChemicalSaleHistoryRow[], failed: boolean) => { if (mine === seq.current) setDone({ token, rows, failed }); };
    // A read the screen has left is cancelled, so it stops paging instead of running on in the background.
    const stop = new AbortController();
    (async () => {
      const { data, error } = await fetchAllRows<ChemicalSaleHistoryRow>((from, to) => supabase.rpc('get_chemical_sale_history', args, { count: 'exact' })
        .order('invoice_date').order('invoice_number').order('line_order').order('invoice_item_id')
        .range(from, to).abortSignal(stop.signal));
      if (error) finish(NO_ROWS, true);
      else finish(assertRpcResult<ChemicalSaleHistoryRow[]>(data, 'get_chemical_sale_history'), false);
    })().catch(() => finish(NO_ROWS, true));
    return () => stop.abort();
  }, [token, startDate, endDate, filters, datesReady]);
  const mine = done?.token === token ? done : null;
  return { rows: mine?.rows ?? NO_ROWS, loading: datesReady && !mine, failed: Boolean(mine?.failed), datesReady, retry: () => setRetry((n) => n + 1) };
}

const cropAcres = (r: ChemicalSaleHistoryRow) => [r.crop, r.acres != null ? `${r.acres} ac` : null].filter(Boolean).join(' · ') || '—';

/** Table columns. From 1024 to 1279 px an admin's date sits under the invoice, vendor under the chemical, margin under cost. */
function saleColumns(isAdmin: boolean, stacked: boolean, showCropAcres: boolean): Column<ChemicalSaleHistoryRow>[] {
  const stack = stacked && isAdmin;
  const cols: (Column<ChemicalSaleHistoryRow> | false)[] = [
    !stack && { key: 'invoice_date', header: 'Date', sortable: true, render: (r) => fmtDate(r.invoice_date) },
    { key: 'invoice_number', header: 'Invoice', render: (r) => (
      <div className="space-y-1">{invoiceLink(r)}{stack && <div className="text-xs text-secondary">{fmtDate(r.invoice_date)}</div>}<div className="flex flex-wrap gap-1">{rowTags(r)}</div></div>) },
    { key: 'customer_name', header: 'Customer', sortable: true, render: (r) => (
      <div><div className="font-medium text-nav-dark">{r.customer_name}</div>{r.account_number && <div className="text-xs text-secondary">Acct {r.account_number}</div>}</div>) },
    { key: 'product_name', header: 'Chemical', sortable: true, render: (r) => (
      <div><div className="font-medium text-nav-dark">{r.product_name} {r.is_rup && <Rup />}</div>
        <div className="text-xs text-secondary">{chemicalMeta(r)}</div>
        {stack && r.vendor && <div className="text-xs text-secondary">Vendor {r.vendor}</div>}</div>) },
    !stack && { key: 'vendor', header: 'Vendor', sortable: true, render: (r) => r.vendor ?? '—' },
    showCropAcres && { key: 'crop', header: 'Crop / Acres', render: cropAcres },
    { key: 'quantity', header: 'Qty', className: 'text-right', render: (r) => <span className="whitespace-nowrap">{qty(r)}</span> },
    { key: 'total_cents', header: 'Total', sortable: true, className: 'text-right', render: (r) => (
      <div className="text-right"><div className="font-mono font-semibold">{formatCents(Number(r.total_cents))}</div><div className="text-xs text-secondary whitespace-nowrap">{at(r.unit_price_cents, r.unit)}</div></div>) },
    isAdmin && { key: 'total_cost_cents', header: 'Cost', className: 'text-right', render: (r) => (
      <div className="text-right"><div className="font-mono">{r.total_cost_cents == null ? '—' : formatCents(Number(r.total_cost_cents))}</div>
        <div className="text-xs text-secondary whitespace-nowrap">{at(r.unit_cost_cents, r.unit)}</div>
        {stacked && <div className="text-xs font-semibold">{marginText(r.margin_pct)}</div>}</div>) },
    isAdmin && !stacked && { key: 'margin_pct', header: 'Margin', sortable: true, className: 'text-right', render: (r) => <span className="font-semibold">{marginText(r.margin_pct)}</span> },
  ];
  return cols.filter((c): c is Column<ChemicalSaleHistoryRow> => Boolean(c));
}

function describeFilters(startDate: string, endDate: string, datesReady: boolean, f: ChemicalSaleFilters): string {
  return [
    datesReady ? `${fmtDate(startDate)} – ${fmtDate(endDate)}` : '',
    f.productName || 'all products', f.customerName || 'all customers', f.vendor || 'all vendors',
    f.manufacturer ? `manufacturer contains "${f.manufacturer}"` : '', f.category || 'all categories',
    'before standing discount and sales tax',
  ].filter(Boolean).join(' · ');
}

/** Phone: one Filters button with a count, Print and CSV, then a date chip and a chip per filter with × to clear it. */
function PhoneFilterBar({ count, filters, dateText, actions, onOpen, onClear }: {
  count: number; filters: ChemicalSaleFilters; dateText: string; actions: ReactNode; onOpen: () => void;
  onClear: (patch: Partial<ChemicalSaleFilters>) => void;
}) {
  const chips: [string, string, Partial<ChemicalSaleFilters>][] = [
    ['product', filters.productName, { productId: '', productName: '' }],
    ['customer', filters.customerName, { customerId: '', customerName: '' }],
    ['vendor', filters.vendor, { vendor: '' }],
    ['manufacturer', filters.manufacturer && `Mfg: ${filters.manufacturer}`, { manufacturer: '' }],
    ['category', filters.category, { category: '' }],
  ];
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" size="sm" showChevron={false} icon={<SlidersHorizontal className="w-4 h-4" />} onClick={onOpen}>
          {count ? `Filters (${count})` : 'Filters'}
        </Button>
        <div className="ml-auto flex gap-2">{actions}</div>
      </div>
      <div className="flex flex-wrap gap-1.5 text-xs">
        <span className="rounded-full bg-gray-100 px-2.5 py-1">{dateText}</span>
        {chips.filter(([, text]) => text).map(([key, text, clear]) => (
          <span key={key} className="inline-flex items-center gap-1 rounded-full bg-crx-green-tint px-2.5 py-1 text-crx-green">
            {text}
            <button type="button" aria-label={`Clear ${text}`} className="inline-flex min-h-11 min-w-11 items-center justify-center md:min-h-6 md:min-w-6" onClick={() => onClear(clear)}><X className="w-3.5 h-3.5" /></button>
          </span>
        ))}
      </div>
    </div>
  );
}

interface SheetDraft { f: ChemicalSaleFilters; start: string; end: string; preset: string | null }

/** Phone: the full-screen Filters sheet edits a draft; Apply filters commits it in one report call. */
function FilterSheet({ draft, setDraft, presetDates, vendors, categories, error, onApply, onClose }: {
  draft: SheetDraft; setDraft: (d: SheetDraft) => void; presetDates: Props['presetDates'];
  vendors: string[]; categories: string[]; error: string; onApply: () => void; onClose: () => void;
}) {
  return (
    <Modal open onClose={onClose} title="Filters" subtitle="Billed chemical sales" size="fullscreen"
      footer={<div className="flex w-full flex-col gap-2">
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        <Button size="lg" showChevron={false} onClick={onApply}>Apply filters</Button>
        <Button variant="ghost" showChevron={false} onClick={() => setDraft({ ...draft, f: NO_SALE_FILTERS })}>Clear all</Button>
      </div>}>
      <div className="space-y-3">
        <DateFields start={draft.start} end={draft.end} preset={draft.preset}
          onStart={(v) => setDraft({ ...draft, start: v, preset: null })} onEnd={(v) => setDraft({ ...draft, end: v, preset: null })}
          onPreset={(key) => { const d = presetDates(key); setDraft({ ...draft, start: d.start, end: d.end, preset: key }); }} />
        <FilterFields f={draft.f} set={(patch) => setDraft({ ...draft, f: { ...draft.f, ...patch } })} vendors={vendors} categories={categories}
          mfg={draft.f.manufacturer} setMfg={(v) => setDraft({ ...draft, f: { ...draft.f, manufacturer: v } })} />
      </div>
    </Modal>
  );
}

function ResultsCard({ cards, loading, shown, isAdmin, columns, sort, setSort, empty, emptyText, totalsBar }: {
  cards: boolean; loading: boolean; shown: ChemicalSaleHistoryRow[]; isAdmin: boolean; columns: Column<ChemicalSaleHistoryRow>[];
  sort: { key: string | null; dir: SortDir }; setSort: (s: { key: string | null; dir: SortDir }) => void;
  empty: { title: string; description: string; action?: ReactNode }; emptyText: ReactNode; totalsBar: ReactNode;
}) {
  const list = loading ? <p className="py-8 text-center text-sm text-secondary">Loading…</p>
    : shown.length === 0 ? emptyText
      : <ul className="grid grid-cols-1 gap-3 md:grid-cols-2">{shown.map((r) => <SaleCard key={r.invoice_item_id} r={r} isAdmin={isAdmin} />)}</ul>;
  return (
    <Card padding={false}>
      <div className="flex flex-wrap items-baseline justify-between gap-2 px-5 pt-4">
        <h3 className="text-sm font-semibold text-nav-dark">Billed chemical <span className="text-crx-green">sales</span></h3>
        <span className="text-xs text-secondary">One row per invoice line; each payer of a split has their own{cards ? '' : ' · sort by a column header'}</span>
      </div>
      <div className="p-5 pt-3">
        {cards ? list : (
          <DataTable data={shown} columns={columns as unknown as Column<Record<string, unknown>>[]} loading={loading}
            sortState={sort} onSortChange={setSort} emptyTitle={empty.title} emptyDescription={empty.description} emptyAction={empty.action} />
        )}
      </div>
      {totalsBar}
    </Card>
  );
}

// The print copy is built only while printing (Print or the browser's own print), not for every result.
function usePrinting() {
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    const before = () => flushSync(() => setPrinting(true));
    const after = () => setPrinting(false);
    window.addEventListener('beforeprint', before);
    window.addEventListener('afterprint', after);
    return () => { window.removeEventListener('beforeprint', before); window.removeEventListener('afterprint', after); };
  }, []);
  return printing;
}

function useFilterSheet(isPhone: boolean, apply: (d: SheetDraft) => void) {
  const [sheet, setSheet] = useState<SheetDraft | null>(null);
  const [sheetError, setSheetError] = useState('');
  // Past phone width the sheet and its unapplied draft are gone, so narrowing again never reopens it.
  const closeSheet = () => { setSheet(null); setSheetError(''); };
  if (sheet && !isPhone) closeSheet();
  const applySheet = (d: SheetDraft) => {
    if (!d.start || !d.end) { setSheetError('Pick a start and end date'); return; }
    if (d.start > d.end) { setSheetError('The start date is after the end date'); return; }
    apply(d); closeSheet();
  };
  // A changed draft is a new attempt: the last Apply's error goes.
  const editSheet = (d: SheetDraft) => { setSheet(d); setSheetError(''); };
  return { sheet, setSheet: editSheet, sheetError, applySheet, closeSheet };
}

function emptyFor(datesReady: boolean, bothDates: boolean, action: ReactNode) {
  if (datesReady) return { title: 'No billed chemical sales match these filters', description: 'Only billed (posted, overdue or paid) chemical-sale invoices count. Try a wider date range or clear a filter.', action };
  if (bothDates) return { title: 'The start date is after the end date', description: 'Swap the dates or pick a preset.' };
  return { title: 'Pick a start and end date', description: 'Billed chemical sales are listed for a date range.' };
}

export default function ChemicalSaleHistory({ isAdmin, startDate, endDate, onDates, onPreset, activePreset, presetDates }: Props) {
  const isPhone = useIsPhone();
  const cards = useIsBelowLg();
  const stacked = useIsBelowXl();
  const [filters, setFilters] = useState<ChemicalSaleFilters>(NO_SALE_FILTERS);
  // Manufacturer is typed: it reaches the report after a short pause, not on every key.
  const [mfg, setMfg] = useState('');
  useEffect(() => {
    const id = setTimeout(() => setFilters((f) => (f.manufacturer === mfg ? f : { ...f, manufacturer: mfg })), 350);
    return () => clearTimeout(id);
  }, [mfg]);
  const setFilter = useCallback((patch: Partial<ChemicalSaleFilters>) => {
    // Unchanged filters keep the same object, so applying them again starts no read.
    setFilters((f) => (Object.entries(patch).every(([k, v]) => f[k as keyof ChemicalSaleFilters] === v) ? f : { ...f, ...patch }));
    if (patch.manufacturer !== undefined) setMfg(patch.manufacturer);
  }, []);
  const clearFilters = () => setFilter(NO_SALE_FILTERS);
  const { vendors, categories } = useFilterOptions();
  const { rows, loading, failed, datesReady, retry } = useSaleRows(startDate, endDate, filters, isAdmin);

  const [sort, setSort] = useState<{ key: string | null; dir: SortDir }>({ key: null, dir: 'asc' });
  const shown = useMemo(() => applyTableSearchSort(rows, [], '', sort.key, sort.dir), [rows, sort]);
  const totals = useMemo(() => saleTotals(shown, isAdmin), [shown, isAdmin]);
  // A typed manufacturer still waiting to reach the report: the rows on screen are not for it yet.
  const mfgPending = mfg !== filters.manufacturer;
  const hasRows = datesReady && !loading && !failed && !mfgPending && rows.length > 0;
  const columns = saleColumns(isAdmin, stacked, rows.some((r) => r.crop || r.acres != null));

  const { sheet, setSheet, sheetError, applySheet, closeSheet } = useFilterSheet(isPhone, (d) => { setFilter(d.f); onDates(d.start, d.end); });
  const printing = usePrinting();
  const count = activeFilterCount({ ...filters, manufacturer: mfg });
  const clearButton = datesReady && count > 0 ? <Button variant="secondary" size="sm" showChevron={false} onClick={clearFilters}>Clear filters</Button> : undefined;
  const empty = emptyFor(datesReady, Boolean(startDate && endDate), clearButton);
  const actions = (
    <>
      <Button variant="secondary" size="sm" showChevron={false} icon={<Printer className="w-4 h-4" />} disabled={!hasRows} onClick={() => window.print()}>Print</Button>
      <Button variant="secondary" size="sm" showChevron={false} icon={<Download className="w-4 h-4" />} disabled={!hasRows}
        onClick={() => exportToCSV(shown, saleHistoryCsvColumns(isAdmin), 'chemical_sale_history')}>{isPhone ? 'CSV' : 'Export CSV'}</Button>
    </>
  );
  const totalsBar = hasRows && (
    <>
      <TotalsBar t={totals} isAdmin={isAdmin} phone={isPhone} />
      {isPhone && <p className="px-5 pb-4 text-xs text-secondary">{totalsNote(totals)}</p>}
    </>
  );

  return (
    <div className="space-y-4">
      <p className="text-sm text-secondary"><span className="font-semibold text-nav-dark">What was billed</span>, from billed (posted, overdue or paid) chemical-sale invoices by invoice date.</p>
      {isPhone ? (
        <PhoneFilterBar count={count} filters={filters} actions={actions} onClear={setFilter}
          dateText={datesReady ? `${fmtDate(startDate)} – ${fmtDate(endDate)}` : 'No dates'}
          onOpen={() => setSheet({ f: { ...filters, manufacturer: mfg }, start: startDate, end: endDate, preset: activePreset })} />
      ) : (
        <Card>
          <div className="space-y-3">
            <div className="flex flex-wrap items-end gap-3">
              <DateFields start={startDate} end={endDate} onStart={(v) => onDates(v, endDate)} onEnd={(v) => onDates(startDate, v)} preset={activePreset} onPreset={onPreset} />
            </div>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
              <FilterFields f={filters} set={setFilter} vendors={vendors} categories={categories} mfg={mfg} setMfg={setMfg} />
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="ghost" size="sm" showChevron={false} disabled={count === 0} onClick={clearFilters}>Clear filters</Button>
              {actions}
            </div>
          </div>
        </Card>
      )}

      {failed && !mfgPending ? (
        <Card><LoadFailedState title="Chemical history could not be loaded. Nothing is shown, and Export and Print are off until it loads." onRetry={retry} /></Card>
      ) : (
        <ResultsCard cards={cards} loading={loading || mfgPending} shown={mfgPending ? NO_ROWS : shown} isAdmin={isAdmin} columns={columns} sort={sort} setSort={setSort}
          empty={empty} emptyText={<EmptyState {...empty} />} totalsBar={totalsBar} />
      )}

      {hasRows && printing && <PrintReport rows={shown} t={totals} isAdmin={isAdmin} filterLine={describeFilters(startDate, endDate, datesReady, filters)} />}

      {sheet && <FilterSheet draft={sheet} setDraft={setSheet} presetDates={presetDates} vendors={vendors} categories={categories} error={sheetError}
        onApply={() => applySheet(sheet)} onClose={closeSheet} />}
    </div>
  );
}
