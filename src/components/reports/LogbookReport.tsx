/**
 * LogbookReport — 4 sub-tabs: by Customer / Applicator / Field / FAA
 * Entity selector + date range + DataTable
 *
 * Sprint 9: Reporting Engine
 */
import { useEffect, useState, useCallback, useRef } from 'react';
import Card from '../ui/Card';
import DataTable, { type Column } from '../ui/DataTable';
import Badge from '../ui/Badge';
import ReportShell from './ReportShell';
import { supabase, assertRpcResult } from '../../lib/db';
import { useToast } from '../ui/Toast';
import { exportToCSV, fmtDateCSV } from '../../lib/csvExport';
import { fetchAllRows } from '../../lib/pagedRead';
import { Sentry } from '../../lib/sentry';
import { downloadReportPdf, type ReportPdfColumn } from '../../lib/reportPdf';
import type { LogbookRow, FAALogbookRow, ApplicationProduct } from '../../types';

type LogbookTab = 'customer' | 'applicator' | 'field' | 'faa';
type LogbookLoad = { selectionKey: string } & ({ rows: LogbookRow[] | FAALogbookRow[] } | { failed: true });

interface EntityOption {
  id: string;
  label: string;
}

function formatProducts(products: ApplicationProduct[]): string {
  if (!products || !Array.isArray(products)) return '';
  return products.map((p) => `${p.product_name} (${p.quantity} ${p.unit})`).join(', ');
}

function formatWeather(w: LogbookRow['weather_conditions']): string {
  if (!w) return '';
  const parts: string[] = [];
  if (w.wind_speed != null) parts.push(`Wind: ${w.wind_speed} mph ${w.wind_direction || ''}`);
  if (w.temperature != null) parts.push(`${w.temperature}°F`);
  if (w.humidity != null) parts.push(`${w.humidity}% RH`);
  return parts.join(', ');
}

export default function LogbookReport() {
  const { toast } = useToast();
  const [tab, setTab] = useState<LogbookTab>('customer');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [entityId, setEntityId] = useState('');
  const [entities, setEntities] = useState<EntityOption[]>([]);
  const [load, setLoad] = useState<LogbookLoad | null>(null);
  // Only the newest logbook load, and the newest tab's picker list, may set state.
  const logbookLoadSeq = useRef(0);
  const entityLoadSeq = useRef(0);
  // The current tab's picker choices failed to load.
  const [entitiesFailed, setEntitiesFailed] = useState(false);
  const hasDateRange = Boolean(startDate && endDate);
  const canLoad = hasDateRange && (tab === 'faa' || Boolean(entityId));
  const selectionKey = JSON.stringify([tab, entityId, startDate, endDate]);
  const currentLoad = load?.selectionKey === selectionKey ? load : null;
  const currentData = currentLoad && 'rows' in currentLoad ? currentLoad.rows : [];
  const canExport = currentData.length > 0;

  // Load entity options when tab changes
  useEffect(() => {
    setEntities([]);
    setEntitiesFailed(false);
    // Every choice, page by page (customers and fields were capped at 500,
    // applicators at 200). Only the newest tab's list may fill the picker.
    const seq = ++entityLoadSeq.current;
    if (tab === 'faa') return;

    async function loadEntities() {
      if (tab === 'customer') {
        const { data: rows, error } = await fetchAllRows<{ id: string; farm_name: string }>((from, to) => supabase
          .from('customers')
          .select('id, farm_name', { count: 'exact' })
          .order('farm_name')
          .order('id')
          .range(from, to));
        if (seq !== entityLoadSeq.current) return;
        if (error) { toast('error', 'Failed to load customers'); setEntitiesFailed(true); return; }
        setEntities((rows || []).map((r) => ({ id: r.id, label: r.farm_name })));
      } else if (tab === 'applicator') {
        // PR-07 follow-up: profile_public_view exposes only id/full_name/role/is_active.
        const { data: rows, error } = await fetchAllRows<{ id: string | null; full_name: string | null }>((from, to) => supabase
          .from('profile_public_view')
          .select('id, full_name, role', { count: 'exact' })
          .in('role', ['applicator', 'admin', 'sales_rep'])
          .eq('is_active', true)
          .order('full_name')
          .order('id')
          .range(from, to));
        if (seq !== entityLoadSeq.current) return;
        if (error) { toast('error', 'Failed to load applicators'); setEntitiesFailed(true); return; }
        setEntities((rows || []).map((r) => ({ id: r.id ?? '', label: r.full_name ?? '' })));
      } else if (tab === 'field') {
        const { data: rows, error } = await fetchAllRows((from, to) => supabase
          .from('fields')
          .select('id, field_name, customer:customers(farm_name)', { count: 'exact' })
          .eq('is_active', true)
          .order('field_name')
          .order('id')
          .range(from, to));
        if (seq !== entityLoadSeq.current) return;
        if (error) { toast('error', 'Failed to load fields'); setEntitiesFailed(true); return; }
        // Supabase's inferred type for the embedded customer join doesn't narrow
        // cleanly, so assert the exact row shape we selected (no `any`).
        type FieldEntityRow = { id: string; field_name: string; customer: { farm_name: string } | null };
        setEntities(((rows || []) as unknown as FieldEntityRow[]).map((r) => ({ id: r.id, label: `${r.field_name} — ${r.customer?.farm_name || 'Unknown'}` })));
      }
    }
    loadEntities();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  // Each logbook is read page by page (the server cuts a function's rows off at
  // 1,000), sorted on the functions' own order (newest application first) and then
  // the unique record id. Only the newest load may set state, and a failed load
  // shows an error with no rows, never the previous logbook or a partial one.
  const fetchLogbook = useCallback(async () => {
    const seq = ++logbookLoadSeq.current;
    setLoad(null);
    // PR-19 follow-up: per-branch literal rpc names so the assertRpcCoverage
    // regex can match each capture (it only counts string literals, not
    // variable references). Was a single `supabase.rpc(rpcName, ...)` call
    // with a computed name — assert was correctly placed but uncounted.
    const dateParams = { p_start_date: startDate, p_end_date: endDate };
    let result: { rows: LogbookRow[] } | { error: { message: string } };
    if (tab === 'customer') {
      const { data: rows, error } = await fetchAllRows((from, to) => supabase
        .rpc('get_logbook_by_customer', { p_customer_id: entityId, ...dateParams }, { count: 'exact' })
        .order('application_date', { ascending: false })
        .order('application_time', { ascending: false, nullsFirst: false })
        .order('record_id')
        .range(from, to));
      result = error ? { error } : { rows: assertRpcResult<LogbookRow[]>(rows, 'get_logbook_by_customer') };
    } else if (tab === 'applicator') {
      const { data: rows, error } = await fetchAllRows((from, to) => supabase
        .rpc('get_logbook_by_applicator', { p_applicator_id: entityId, ...dateParams }, { count: 'exact' })
        .order('application_date', { ascending: false })
        .order('application_time', { ascending: false, nullsFirst: false })
        .order('record_id')
        .range(from, to));
      result = error ? { error } : { rows: assertRpcResult<LogbookRow[]>(rows, 'get_logbook_by_applicator') };
    } else {
      const { data: rows, error } = await fetchAllRows((from, to) => supabase
        .rpc('get_logbook_by_field', { p_field_id: entityId, ...dateParams }, { count: 'exact' })
        .order('application_date', { ascending: false })
        .order('application_time', { ascending: false, nullsFirst: false })
        .order('record_id')
        .range(from, to));
      result = error ? { error } : { rows: assertRpcResult<LogbookRow[]>(rows, 'get_logbook_by_field') };
    }
    if (seq !== logbookLoadSeq.current) return;
    if ('error' in result) {
      toast('error', `Failed to load logbook: ${result.error.message}`);
      setLoad({ selectionKey, failed: true });
    } else {
      setLoad({ selectionKey, rows: result.rows });
    }
  }, [tab, entityId, startDate, endDate, selectionKey, toast]);

  const fetchFAA = useCallback(async () => {
    const seq = ++logbookLoadSeq.current;
    setLoad(null);
    const { data: rows, error } = await fetchAllRows((from, to) => supabase
      .rpc('get_logbook_faa', { p_start_date: startDate, p_end_date: endDate }, { count: 'exact' })
      .order('application_date', { ascending: false })
      .order('application_time', { ascending: false, nullsFirst: false })
      .order('record_id')
      .range(from, to));
    if (seq !== logbookLoadSeq.current) return;
    if (error) {
      toast('error', `Failed to load FAA logbook: ${error.message}`);
      setLoad({ selectionKey, failed: true });
    } else {
      setLoad({ selectionKey, rows: assertRpcResult<FAALogbookRow[]>(rows, 'get_logbook_faa') });
    }
  }, [startDate, endDate, selectionKey, toast]);

  // The logbook RPCs require both dates. Invalidate the old request even if the
  // new selection is incomplete and does not start another read.
  // A thrown read (not just a returned error) must not leave the table spinning.
  const reloadLogbook = useCallback(() => {
    const seq = logbookLoadSeq.current + 1; // the fetch below takes this number
    (tab === 'faa' ? fetchFAA() : fetchLogbook()).catch((err: unknown) => {
      if (seq !== logbookLoadSeq.current) return;
      // Same as a returned error: a toast and a Sentry report, not only the Try again state (#3022).
      Sentry.captureException(err);
      toast('error', 'Failed to load logbook. Try again.');
      setLoad({ selectionKey, failed: true });
    });
  }, [tab, fetchFAA, fetchLogbook, selectionKey, toast]);

  useEffect(() => {
    if (!canLoad) return;
    reloadLogbook();
    return () => { logbookLoadSeq.current += 1; };
  }, [canLoad, reloadLogbook]);

  const handleDateChange = (s: string, e: string) => {
    setStartDate(s);
    setEndDate(e);
  };

  // CSV export
  const handleCSV = () => {
    if (!canExport) return;
    const rows = currentData as unknown as Record<string, unknown>[];
    const dateColumn = { key: 'application_date', header: `Date (report period ${startDate} to ${endDate})`, format: fmtDateCSV };
    if (tab === 'faa') {
      exportToCSV(rows, [
        dateColumn,
        { key: 'record_number', header: 'Record #' },
        { key: 'customer_name', header: 'Customer' },
        { key: 'applicator_name', header: 'Pilot' },
        { key: 'faa_certificate', header: 'FAA Certificate' },
        { key: 'field_name', header: 'Field' },
        { key: 'field_county', header: 'County' },
        { key: 'total_acres', header: 'Acres' },
        { key: 'vehicle_name', header: 'Aircraft' },
        { key: 'vehicle_registration', header: 'N-Number' },
        { key: 'product_data', header: 'Products', format: (v) => formatProducts(v as ApplicationProduct[]) },
      ], `faa_logbook`);
    } else {
      exportToCSV(rows, [
        dateColumn,
        { key: 'record_number', header: 'Record #' },
        { key: 'customer_name', header: 'Customer' },
        { key: 'applicator_name', header: 'Applicator' },
        { key: 'field_name', header: 'Field' },
        { key: 'total_acres', header: 'Acres' },
        { key: 'total_volume', header: 'Volume' },
        { key: 'vehicle_name', header: 'Vehicle' },
        { key: 'product_data', header: 'Products', format: (v) => formatProducts(v as ApplicationProduct[]) },
        { key: 'weather_conditions', header: 'Weather', format: (v) => formatWeather(v as LogbookRow['weather_conditions']) },
      ], `logbook_by_${tab}`);
    }
    toast('success', 'Logbook exported to CSV');
  };

  // PDF export
  const handlePDF = async () => {
    if (!canExport) return;
    const pdfCols: ReportPdfColumn[] = tab === 'faa'
      ? [
          { header: 'Date', key: 'application_date' },
          { header: 'Record #', key: 'record_number' },
          { header: 'Customer', key: 'customer_name' },
          { header: 'Pilot', key: 'applicator_name' },
          { header: 'FAA Cert', key: 'faa_certificate' },
          { header: 'Field', key: 'field_name' },
          { header: 'Acres', key: 'total_acres', align: 'right' },
          { header: 'Aircraft', key: 'vehicle_name' },
          { header: 'N-Number', key: 'vehicle_registration' },
          { header: 'Products', key: 'product_data', format: (v) => formatProducts(v as ApplicationProduct[]) },
        ]
      : [
          { header: 'Date', key: 'application_date' },
          { header: 'Record #', key: 'record_number' },
          { header: 'Customer', key: 'customer_name' },
          { header: 'Applicator', key: 'applicator_name' },
          { header: 'Field', key: 'field_name' },
          { header: 'Acres', key: 'total_acres', align: 'right' },
          { header: 'Volume', key: 'total_volume', align: 'right' },
          { header: 'Vehicle', key: 'vehicle_name' },
          { header: 'Products', key: 'product_data', format: (v) => formatProducts(v as ApplicationProduct[]) },
          { header: 'Weather', key: 'weather_conditions', format: (v) => formatWeather(v as LogbookRow['weather_conditions']) },
        ];

    const title = tab === 'faa' ? 'FAA Aerial Application Logbook' : `Application Logbook — By ${tab.charAt(0).toUpperCase() + tab.slice(1)}`;

    await downloadReportPdf({
      title,
      subtitle: entityId ? entities.find((e) => e.id === entityId)?.label : undefined,
      dateRange: { start: startDate, end: endDate },
      columns: pdfCols,
      data: currentData as unknown as Record<string, unknown>[],
      orientation: 'landscape',
      footerNote: `${currentData.length} application records`,
    });
    toast('success', 'Logbook PDF generated');
  };

  const tabs: { key: LogbookTab; label: string }[] = [
    { key: 'customer', label: 'By Customer' },
    { key: 'applicator', label: 'By Applicator' },
    { key: 'field', label: 'By Field' },
    { key: 'faa', label: 'FAA Aerial' },
  ];

  // Standard logbook columns
  const logbookCols: Column<LogbookRow>[] = [
    { key: 'application_date', header: 'Date', sortable: true, render: (r) => new Date(r.application_date + 'T00:00:00').toLocaleDateString() },
    { key: 'record_number', header: 'Record #', sortable: true, render: (r) => <span className="font-medium text-nav-dark">{r.record_number}</span> },
    { key: 'customer_name', header: 'Customer', sortable: true },
    { key: 'applicator_name', header: 'Applicator', sortable: true, render: (r) => r.applicator_name || '-' },
    { key: 'field_name', header: 'Field', sortable: true, render: (r) => r.field_name || '-' },
    { key: 'total_acres', header: 'Acres', sortable: true, render: (r) => r.total_acres?.toLocaleString() || '-' },
    { key: 'total_volume', header: 'Volume', render: (r) => r.total_volume != null ? `${r.total_volume} ${r.total_volume_unit || ''}` : '-' },
    { key: 'vehicle_name', header: 'Vehicle', render: (r) => r.vehicle_name || '-' },
    { key: 'product_data', header: 'Products', render: (r) => {
      const prods = r.product_data as ApplicationProduct[];
      if (!prods || prods.length === 0) return '-';
      return (
        <div className="space-y-0.5">
          {prods.slice(0, 3).map((p, i) => (
            <div key={i} className="text-xs">
              {p.product_name}
              {p.is_rup && <Badge variant="error" className="ml-1 text-[10px]">RUP</Badge>}
            </div>
          ))}
          {prods.length > 3 && <div className="text-xs text-secondary">+{prods.length - 3} more</div>}
        </div>
      );
    }},
    { key: 'invoice_number', header: 'Invoice', render: (r) => r.invoice_number || <span className="text-secondary">—</span> },
  ];

  // FAA-specific columns
  const faaCols: Column<FAALogbookRow>[] = [
    { key: 'application_date', header: 'Date', sortable: true, render: (r) => new Date(r.application_date + 'T00:00:00').toLocaleDateString() },
    { key: 'record_number', header: 'Record #', sortable: true, render: (r) => <span className="font-medium text-nav-dark">{r.record_number}</span> },
    { key: 'customer_name', header: 'Customer', sortable: true },
    { key: 'applicator_name', header: 'Pilot', sortable: true },
    { key: 'faa_certificate', header: 'FAA Cert', render: (r) => r.faa_certificate || '-' },
    { key: 'field_name', header: 'Field', sortable: true },
    { key: 'field_county', header: 'County', render: (r) => r.field_county ? `${r.field_county}, ${r.field_state || ''}` : '-' },
    { key: 'total_acres', header: 'Acres', sortable: true, render: (r) => r.total_acres?.toLocaleString() || '-' },
    { key: 'vehicle_name', header: 'Aircraft', render: (r) => r.vehicle_name || '-' },
    { key: 'vehicle_registration', header: 'N-Number', render: (r) => r.vehicle_registration || '-' },
    { key: 'product_data', header: 'Products', render: (r) => {
      const prods = r.product_data as ApplicationProduct[];
      if (!prods || prods.length === 0) return '-';
      return (
        <div className="space-y-0.5">
          {prods.map((p, i) => (
            <div key={i} className="text-xs">
              {p.product_name} — {p.epa_registration || 'No EPA'}
              {p.is_rup && <Badge variant="error" className="ml-1 text-[10px]">RUP</Badge>}
            </div>
          ))}
        </div>
      );
    }},
  ];

  const table = tab === 'faa'
    ? { columns: faaCols, emptyTitle: 'No aerial application records', prompt: 'Select a date range to view FAA aerial logbook' }
    : { columns: logbookCols, emptyTitle: 'No application records', prompt: `Select a ${tab} and date range to view logbook` };

  return (
    <div className="space-y-4">
      {/* Sub-tab bar */}
      <div className="flex gap-1 bg-gray-100 p-1 rounded-lg w-fit">
        {tabs.map((t) => (
          <button
            key={t.key}
            onClick={() => {
              if (t.key === tab) return;
              setEntityId('');
              setTab(t.key);
            }}
            className={`px-4 py-2 text-sm font-medium rounded-md transition-colors ${
              tab === t.key ? 'bg-white text-nav-dark shadow-sm' : 'text-secondary hover:text-nav-dark'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      <ReportShell
        onDateChange={handleDateChange}
        showAllTime={false}
        onExportCSV={canExport ? handleCSV : undefined}
        onExportPDF={canExport ? handlePDF : undefined}
        extraControls={
          tab !== 'faa' ? (
            <div>
              <label className="block text-xs font-medium text-secondary mb-1">
                {tab === 'customer' ? 'Customer' : tab === 'applicator' ? 'Applicator' : 'Field'}
              </label>
              <select
                value={entityId}
                onChange={(e) => setEntityId(e.target.value)}
                aria-label={`Select ${tab}`}
                className="px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green min-w-[200px]"
              >
                <option value="">— Select —</option>
                {entities.map((e) => (
                  <option key={e.id} value={e.id}>{e.label}</option>
                ))}
              </select>
              {/* An empty picker after a failed read must not look like "no choices". */}
              {entitiesFailed && (
                <p role="alert" className="mt-1 text-xs text-red-600">The choices could not be loaded. Reload the page to try again.</p>
              )}
            </div>
          ) : undefined
        }
      >
        <Card padding={false}>
          <div className="p-5">
            {/* Not "no records": a failed read must not look like an empty logbook. */}
            <DataTable
                data={currentData as unknown as Record<string, unknown>[]}
                columns={table.columns as unknown as Column<Record<string, unknown>>[]}
                emptyTitle={table.emptyTitle}
                emptyDescription={canLoad ? undefined : table.prompt}
                loading={canLoad && currentLoad === null}
                loadError={!!currentLoad && 'failed' in currentLoad}
                onRetry={reloadLogbook}
              />
          </div>
        </Card>
      </ReportShell>
    </div>
  );
}
