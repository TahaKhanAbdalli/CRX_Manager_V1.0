/**
 * Compliance.tsx — Applicator License, RUP Product & RUP Sales Tracking
 *
 * Manages applicator licenses for customers (expiry tracking, alerts),
 * provides a view of RUP products, and a RUP Sales Register for
 * state regulatory compliance (FIFRA).
 */
import { useEffect, useState, useCallback, useRef } from 'react';
import { Plus, AlertTriangle, Award, Package, FileText, Download, MapPin } from 'lucide-react';
import Card from '../components/ui/Card';
import Button from '../components/ui/Button';
import Badge, { type BadgeVariant } from '../components/ui/Badge';
import Input from '../components/ui/Input';
import Modal from '../components/ui/Modal';
import DataTable, { type Column } from '../components/ui/DataTable';
import { LoadFailedState } from '../components/ui/EmptyState';
import PageHeader from '../components/ui/PageHeader';
import { useToast } from '../components/ui/Toast';
import { useAuth } from '../contexts/AuthContext';
import { supabase, checkMutationResult, assertRpcResult } from '../lib/db';
import { runCriticalAction } from '../lib/criticalAction';
import { Sentry } from '../lib/sentry';
import { logActivity } from '../lib/activityLogger';
import { exportToCSV, fmtCSV } from '../lib/csvExport';
import { fetchAllRows, pageWithList } from '../lib/pagedRead';
import { normalizeEpaRegistration } from '../lib/epaRegistrationStatus';
import CustomerSearchPicker from '../components/customers/CustomerSearchPicker';
import RupIncompleteNotice, { RUP_FLAGS_KNOWN_INCOMPLETE } from '../components/compliance/RupIncompleteNotice';
import DeliveriesMissingBrands from '../components/deliveries/DeliveriesMissingBrands';
import { localToday, localDatePlusDays, parseLocalDate, todayInBusinessTz } from '../lib/dateUtils';
import { computeSeason, seasonStartDate } from '../utils/season';
import { formatCents as fmtCurrency } from '../lib/money';
import type { ApplicatorLicense, RUPSalesRecord } from '../types';

type TabKey = 'licenses' | 'rup_products' | 'rup_sales' | 'field_listing';

interface LicenseWithCustomer extends ApplicatorLicense {
  [k: string]: unknown;
  farm_name: string;
}

interface RUPProduct {
  [k: string]: unknown;
  id: string;
  product_name: string;
  sku: string | null;
  vendor: string | null;
  manufacturer: string | null;
  epa_registration: string | null;
  signal_word: string | null;
  is_active: boolean;
}

export default function Compliance() {
  const { profile } = useAuth();
  // The RUP sales register is admin-only: get_rup_sales_register refuses every
  // other caller in the database (20261014220000_rup_register_admin_only).
  const canViewRupRegister = profile?.role === 'admin' && profile.is_active;
  const { toast } = useToast();
  const [selectedTab, setTab] = useState<TabKey>('licenses');
  // Derived so a profile refreshed in place (an admin demoted while the page is
  // open) falls back to Licenses instead of an empty register panel.
  const tab: TabKey = selectedTab === 'rup_sales' && !canViewRupRegister ? 'licenses' : selectedTab;
  const [loading, setLoading] = useState(true);

  // Licenses
  const [licenses, setLicenses] = useState<LicenseWithCustomer[]>([]);
  const [licenseFilter, setLicenseFilter] = useState<'all' | 'active' | 'expiring' | 'expired'>('all');

  // RUP Products
  const [rupProducts, setRUPProducts] = useState<RUPProduct[]>([]);
  // The last RUP products load failed: show "could not be loaded", never "No RUP products" (To-Do 10.5).
  const [rupProductsFailed, setRupProductsFailed] = useState(false);
  const rupProductsLoadSeq = useRef(0);

  // RUP Sales Register
  const [rupSales, setRUPSales] = useState<RUPSalesRecord[]>([]);
  // The last register load failed: an error shows instead of an empty register.
  const [rupFailed, setRupFailed] = useState(false);
  // A register load is in flight (its own flag: the page-wide one can be cleared by an older load).
  const [rupLoading, setRupLoading] = useState(false);
  // Only the newest register load may set state.
  const rupLoadSeq = useRef(0);
  // The last license load failed: an error shows instead of zero counts.
  const [licensesFailed, setLicensesFailed] = useState(false);
  const licenseLoadSeq = useRef(0);
  // Default: the current season so far, by the Chicago date (KI-18).
  const [rupStartDate, setRUPStartDate] = useState(() => seasonStartDate(computeSeason()));
  const [rupEndDate, setRUPEndDate] = useState(todayInBusinessTz);
  const [rupComplianceFilter, setRUPComplianceFilter] = useState('');

  // Field listing with FSA numbers (B8)
  interface FieldWithFSA {
    [k: string]: unknown;
    id: string;
    field_name: string;
    customer_name: string;
    county: string | null;
    state: string;
    total_acres: number | null;
    crop_type: string | null;
    fsa_farm_number: string | null;
    fsa_tract_number: string | null;
    fsa_field_number: string | null;
  }
  const [fieldListings, setFieldListings] = useState<FieldWithFSA[]>([]);
  const [fieldsFailed, setFieldsFailed] = useState(false);

  // The license modal's customer picker searches every customer; this is the chosen one's name.
  const [customerLabel, setCustomerLabel] = useState('');
  // Staff for staff-held licenses (B5 license gates)
  const [staff, setStaff] = useState<{ id: string; full_name: string; role: string }[]>([]);

  // Add/Edit license modal
  const [modalOpen, setModalOpen] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [form, setForm] = useState({
    holder_type: 'customer' as 'customer' | 'staff',
    customer_id: '',
    profile_id: '',
    license_number: '',
    license_type: 'private' as 'private' | 'commercial' | 'public',
    holder_name: '',
    state: 'IL',
    issued_date: '',
    expiry_date: '',
    certification_categories: '',
    notes: '',
  });
  const [saving, setSaving] = useState(false);

  const fetchLicenses = useCallback(async () => {
    // Only the newest load may set state: the refresh after adding a license can
    // overlap an earlier load, which must not put back the older list.
    const seq = ++licenseLoadSeq.current;
    const [licRes, staffRes] = await Promise.all([
      // Every license, page by page: the expired / expiring counts come from this list.
      fetchAllRows((from, to) => supabase
        .from('applicator_licenses')
        .select('*, customer:customers(farm_name)', { count: 'exact' })
        .order('expiry_date', { ascending: true })
        .order('id')
        .range(from, to)),
      // Staff names for staff-held licenses (and the modal dropdown) — PII-safe view
      supabase
        .from('profile_public_view')
        .select('id, full_name, role')
        .eq('is_active', true)
        .order('full_name'),
    ]);
    if (seq !== licenseLoadSeq.current) return;

    if (licRes.error) {
      toast('error', 'Failed to load licenses');
      Sentry.captureException(licRes.error);
      setLicenses([]);
      setLicensesFailed(true);
      return;
    }
    setLicensesFailed(false);

    const staffRows = (staffRes.data || []) as { id: string; full_name: string; role: string }[];
    setStaff(staffRows);
    const staffNameById: Record<string, string> = {};
    staffRows.forEach((s) => { staffNameById[s.id] = s.full_name; });

    const mapped = ((licRes.data || []) as Array<Record<string, unknown> & { customer?: { farm_name?: string } }>).map((l) => ({
      ...l,
      farm_name: l.profile_id
        ? `Staff — ${staffNameById[l.profile_id as string] || 'Unknown'}`
        : l.customer?.farm_name || 'Unknown',
    })) as unknown as LicenseWithCustomer[];
    setLicenses(mapped);
  }, [toast]);

  const fetchRUPProducts = useCallback(async () => {
    const seq = ++rupProductsLoadSeq.current;
    const [products, registrations] = await Promise.all([
      fetchAllRows((from, to) => pageWithList(supabase
        .from('products')
        .select('id, product_name, sku, vendor, manufacturer, epa_registration, signal_word, is_active, is_rup', { count: 'exact' })
        // A product with no EPA number can only be RUP by its own tick.
        .or('is_rup.eq.true,epa_registration.not.is.null')
        .order('product_name')
        .order('id')
        .range(from, to))),
      fetchAllRows((from, to) => pageWithList(supabase
        .from('epa_registrations')
        .select('epa_registration', { count: 'exact' })
        .eq('rup_status', 'yes')
        .order('epa_registration')
        .range(from, to))),
    ]);
    if (seq !== rupProductsLoadSeq.current) return;

    const error = products.error ?? registrations.error;
    if (error) {
      toast('error', 'Failed to load RUP products');
      Sentry.captureException(error);
      setRUPProducts([]);
      setRupProductsFailed(true);
      return;
    }

    // Match the database rule against the product's normalized registration number.
    const restrictedNumbers = new Set((registrations.data ?? []).map((row) => row.epa_registration));
    setRUPProducts((products.data ?? []).filter((product) => {
      const number = normalizeEpaRegistration(product.epa_registration);
      return product.is_rup === true || (number !== null && restrictedNumbers.has(number));
    }));
    setRupProductsFailed(false);
  }, [toast]);

  const fetchRUPSales = useCallback(async () => {
    const seq = ++rupLoadSeq.current;
    // The previous dates' rows must not stay up (or export) as if they were this range's.
    setRUPSales([]);
    setRupFailed(false);
    setRupLoading(true);
    // Read every page: the server cuts a function's rows off at 1,000.
    // A thrown read (a dropped connection) is handled like an error reply, so Refresh and
    // Try again clear the spinner and show the failure instead of leaving it spinning.
    const { data, error } = await fetchAllRows((from, to) => supabase
      .rpc('get_rup_sales_register', {
        p_start_date: rupStartDate,
        p_end_date: rupEndDate,
        p_compliance_status: rupComplianceFilter || undefined,
      }, { count: 'exact' })
      // The function's own order (newest sale, then buyer), then the unique record id.
      .order('sale_date', { ascending: false })
      .order('buyer_name')
      .order('id')
      .range(from, to)).catch((err: unknown) => ({ data: null, error: err }));
    // Newer dates or a newer filter were picked while this one loaded.
    if (seq !== rupLoadSeq.current) return;
    setRupLoading(false);

    if (error) {
      toast('error', 'Failed to load RUP sales register');
      Sentry.captureException(error);
      // No register rather than the previous dates' rows or a partial one.
      setRUPSales([]);
      setRupFailed(true);
      return;
    }
    setRUPSales(assertRpcResult<RUPSalesRecord[]>(data, 'get_rup_sales_register'));
    setRupFailed(false);
  }, [rupStartDate, rupEndDate, rupComplianceFilter, toast]);

  const fieldListingSeqRef = useRef(0);
  const fetchFieldListings = useCallback(async () => {
    const seq = ++fieldListingSeqRef.current;
    // Every field, page by page: the counts and the Total Acres card add up this
    // list, and one read stops silently at the server's 1,000-row cap.
    const { data, error } = await fetchAllRows((from, to) => supabase
      .from('fields')
      .select('id, field_name, county, state, total_acres, crop_type, fsa_farm_number, fsa_tract_number, fsa_field_number, customer:customers(farm_name)', { count: 'exact' })
      .eq('is_active', true)
      .order('field_name')
      .order('id')
      .range(from, to));
    // A slower read from an earlier visit must not overwrite this one.
    if (seq !== fieldListingSeqRef.current) return;

    if (error) {
      toast('error', 'Failed to load fields');
      Sentry.captureException(error);
      // Never leave an earlier (or partial) list's counts and acre total up.
      setFieldListings([]);
      setFieldsFailed(true);
      return;
    }
    setFieldsFailed(false);

    const mapped = ((data || []) as Array<Record<string, unknown> & { customer?: { farm_name?: string } }>).map((f) => ({
      ...f,
      customer_name: f.customer?.farm_name || 'Unknown',
    })) as unknown as FieldWithFSA[];
    setFieldListings(mapped);
  }, [toast]);

  const fetchData = useCallback(async () => {
    const loads = {
      licenses: [fetchLicenses, licenseLoadSeq],
      rup_products: [fetchRUPProducts, rupProductsLoadSeq],
      rup_sales: [fetchRUPSales, rupLoadSeq],
      field_listing: [fetchFieldListings, fieldListingSeqRef],
    } as const;
    const [load, loadSeq] = loads[tab];
    setLoading(true);
    // Each loader takes its request number before its first await, so this is that read's number.
    const pending = load();
    const seq = loadSeq.current;
    try {
      await pending;
    } catch (err) {
      // A newer read of this tab (new dates, filter or a retry) has started; its result stands.
      if (seq !== loadSeq.current) return;
      // A read that throws (for example a register reply in an unexpected shape) shows the tab's
      // Try again state, never a spinner that never clears or an empty list that looks complete.
      Sentry.captureException(err);
      toast('error', 'Failed to load this tab. Try again.');
      if (tab === 'licenses') setLicensesFailed(true);
      else if (tab === 'rup_products') setRupProductsFailed(true);
      else if (tab === 'rup_sales') { setRupLoading(false); setRupFailed(true); }
      else if (tab === 'field_listing') setFieldsFailed(true);
    } finally {
      setLoading(false);
    }
  }, [tab, fetchLicenses, fetchRUPProducts, fetchRUPSales, fetchFieldListings, toast]);

  useEffect(() => {
    fetchData();
  }, [tab, fetchData]);

  const today = localToday();
  const thirtyDaysOut = localDatePlusDays(30);

  const getExpiryStatus = (date: string) => {
    if (date < today) return 'expired';
    if (date <= thirtyDaysOut) return 'expiring';
    return 'valid';
  };

  const filteredLicenses = licenses.filter((l) => {
    if (licenseFilter === 'all') return true;
    if (licenseFilter === 'active') return l.is_active && getExpiryStatus(l.expiry_date) === 'valid';
    if (licenseFilter === 'expiring') return getExpiryStatus(l.expiry_date) === 'expiring';
    if (licenseFilter === 'expired') return getExpiryStatus(l.expiry_date) === 'expired';
    return true;
  });

  const expiredCount = licenses.filter((l) => getExpiryStatus(l.expiry_date) === 'expired').length;
  const expiringCount = licenses.filter((l) => getExpiryStatus(l.expiry_date) === 'expiring').length;

  const openAdd = () => {
    setEditId(null);
    setForm({
      holder_type: 'customer',
      customer_id: '',
      profile_id: '',
      license_number: '',
      license_type: 'private',
      holder_name: '',
      state: 'IL',
      issued_date: '',
      expiry_date: '',
      certification_categories: '',
      notes: '',
    });
    setCustomerLabel('');
    setModalOpen(true);
  };

  const openEdit = (lic: LicenseWithCustomer) => {
    setEditId(lic.id);
    // The license read already joined its customer's name.
    setCustomerLabel(lic.profile_id ? '' : (lic.customer as { farm_name?: string } | null | undefined)?.farm_name ?? '');
    setForm({
      holder_type: lic.profile_id ? 'staff' : 'customer',
      customer_id: lic.customer_id || '',
      profile_id: lic.profile_id || '',
      license_number: lic.license_number,
      license_type: lic.license_type as 'private' | 'commercial' | 'public',
      holder_name: lic.holder_name,
      state: lic.state,
      issued_date: lic.issued_date || '',
      expiry_date: lic.expiry_date,
      certification_categories: (lic.certification_categories || []).join(', '),
      notes: lic.notes || '',
    });
    setModalOpen(true);
  };

  const handleSave = async () => {
    const holderMissing = form.holder_type === 'customer' ? !form.customer_id : !form.profile_id;
    if (holderMissing || !form.license_number || !form.holder_name || !form.expiry_date) {
      toast('error', 'Fill in all required fields');
      return;
    }

    const cats = form.certification_categories
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const payload = {
      customer_id: form.holder_type === 'customer' ? form.customer_id : null,
      profile_id: form.holder_type === 'staff' ? form.profile_id : null,
      license_number: form.license_number,
      license_type: form.license_type,
      holder_name: form.holder_name,
      state: form.state,
      issued_date: form.issued_date || null,
      expiry_date: form.expiry_date,
      certification_categories: cats.length > 0 ? cats : null,
      notes: form.notes || null,
    };

    await runCriticalAction({
      action: async () => {
        if (editId) {
          const result = await supabase
            .from('applicator_licenses')
            .update(payload)
            .eq('id', editId)
            .select();
          checkMutationResult(result, 'Update license');
        } else {
          const result = await supabase
            .from('applicator_licenses')
            .insert(payload)
            .select();
          checkMutationResult(result, 'Create license');
          if (profile) logActivity({ event: 'license_created', description: `Applicator license added for ${form.holder_name}`, performedBy: profile.id });
        }
      },
      toast,
      setLoading: setSaving,
      successMessage: editId ? 'License updated' : 'License added',
      sentryTag: editId ? 'update_license' : 'create_license',
      onSuccess: () => {
        setModalOpen(false);
        fetchLicenses();
      },
    });
  };

  const licenseColumns: Column<LicenseWithCustomer>[] = [
    {
      key: 'holder_name',
      header: 'Holder',
      sortable: true,
      render: (r) => (
        <button onClick={() => openEdit(r)} className="font-medium text-crx-green hover:underline text-left">
          {r.holder_name}
        </button>
      ),
    },
    { key: 'farm_name', header: 'Customer / Staff', sortable: true },
    { key: 'license_number', header: 'License #', sortable: true },
    {
      key: 'license_type',
      header: 'Type',
      render: (r) => <Badge variant="default">{r.license_type}</Badge>,
    },
    { key: 'state', header: 'State' },
    {
      key: 'expiry_date',
      header: 'Expires',
      sortable: true,
      render: (r) => {
        const status = getExpiryStatus(r.expiry_date);
        return (
          <span
            className={`inline-flex items-center gap-1 font-medium ${
              status === 'expired'
                ? 'text-red-600'
                : status === 'expiring'
                  ? 'text-yellow-600'
                  : 'text-crx-green'
            }`}
          >
            {parseLocalDate(r.expiry_date).toLocaleDateString()}
            {status === 'expired' && <><AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />EXPIRED</>}
            {status === 'expiring' && <><AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />Expiring Soon</>}
          </span>
        );
      },
    },
    {
      key: 'certification_categories',
      header: 'Certifications',
      render: (r) =>
        r.certification_categories && r.certification_categories.length > 0
          ? r.certification_categories.join(', ')
          : '-',
    },
  ];

  const rupColumns: Column<RUPProduct>[] = [
    {
      key: 'product_name',
      header: 'Product',
      sortable: true,
      render: (r) => <span className="font-medium text-nav-dark">{r.product_name}</span>,
    },
    { key: 'sku', header: 'SKU', render: (r) => r.sku || '-' },
    { key: 'manufacturer', header: 'Manufacturer', render: (r) => r.manufacturer || r.vendor || '-' },
    { key: 'epa_registration', header: 'EPA Reg #', render: (r) => r.epa_registration || '-' },
    {
      key: 'signal_word',
      header: 'Signal Word',
      render: (r) =>
        r.signal_word ? (
          <Badge
            variant={
              r.signal_word === 'Danger' ? 'error' : r.signal_word === 'Warning' ? 'warning' : 'default'
            }
          >
            {r.signal_word}
          </Badge>
        ) : (
          '-'
        ),
    },
    {
      key: 'is_active',
      header: 'Status',
      render: (r) => <Badge variant={r.is_active ? 'success' : 'default'}>{r.is_active ? 'Active' : 'Inactive'}</Badge>,
    },
  ];

  const complianceVariant: Record<string, BadgeVariant> = {
    compliant: 'success',
    warning: 'warning',
    non_compliant: 'error',
  };

  const rupSalesColumns: Column<RUPSalesRecord>[] = [
    {
      key: 'sale_date',
      header: 'Date',
      sortable: true,
      render: (r) => parseLocalDate(r.sale_date).toLocaleDateString(),
    },
    {
      key: 'buyer_name',
      header: 'Buyer',
      sortable: true,
      render: (r) => <span className="font-medium text-nav-dark">{r.buyer_name}</span>,
    },
    {
      key: 'product_name',
      header: 'Product',
      sortable: true,
      render: (r) => (r.brand_name ? `${r.product_name} (${r.brand_name})` : r.product_name),
    },
    {
      key: 'epa_registration',
      header: 'EPA Reg #',
      render: (r) => r.epa_registration || '-',
    },
    {
      key: 'quantity',
      header: 'Qty',
      render: (r) => <span className="font-mono">{r.quantity} {r.unit}</span>,
    },
    {
      key: 'total_cents',
      header: 'Total',
      sortable: true,
      render: (r) => <span className="font-mono text-sm">{fmtCurrency(r.total_cents ?? 0)}</span>,
    },
    {
      key: 'buyer_certification_number',
      header: 'Cert #',
      render: (r) => r.buyer_certification_number || <span className="text-red-500 text-xs">Missing</span>,
    },
    {
      key: 'buyer_certification_expiry',
      header: 'Cert Expiry',
      render: (r) =>
        r.buyer_certification_expiry
          ? parseLocalDate(r.buyer_certification_expiry).toLocaleDateString()
          : '-',
    },
    {
      key: 'signal_word',
      header: 'Signal',
      render: (r) =>
        r.signal_word ? (
          <Badge variant={r.signal_word === 'Danger' ? 'error' : r.signal_word === 'Warning' ? 'warning' : 'default'}>
            {r.signal_word}
          </Badge>
        ) : '-',
    },
    {
      key: 'compliance_status',
      header: 'Compliance',
      sortable: true,
      render: (r) => (
        <Badge variant={complianceVariant[r.compliance_status] || 'default'}>
          {r.compliance_status.replace(/_/g, ' ')}
        </Badge>
      ),
    },
  ];

  return (
    <div className="space-y-4">
      <PageHeader
        title="Compliance"
        actions={tab === 'licenses' ? (
          <Button icon={<Plus className="w-4 h-4" />} onClick={openAdd}>
            Add License
          </Button>
        ) : undefined}
      />

      {canViewRupRegister && <DeliveriesMissingBrands />}

      {/* Tabs */}
      <div className="flex gap-1 bg-gray-100 p-1 rounded-lg w-fit">
        <button
          onClick={() => setTab('licenses')}
          className={`px-4 py-2 text-sm font-medium rounded-md transition-colors flex items-center gap-2 ${
            tab === 'licenses' ? 'bg-white text-nav-dark shadow-sm' : 'text-secondary hover:text-nav-dark'
          }`}
        >
          <Award className="w-4 h-4" /> Applicator Licenses
        </button>
        <button
          onClick={() => setTab('rup_products')}
          className={`px-4 py-2 text-sm font-medium rounded-md transition-colors flex items-center gap-2 ${
            tab === 'rup_products' ? 'bg-white text-nav-dark shadow-sm' : 'text-secondary hover:text-nav-dark'
          }`}
        >
          <Package className="w-4 h-4" /> RUP Products
        </button>
        {canViewRupRegister && (
          <button
            onClick={() => setTab('rup_sales')}
            className={`px-4 py-2 text-sm font-medium rounded-md transition-colors flex items-center gap-2 ${
              tab === 'rup_sales' ? 'bg-white text-nav-dark shadow-sm' : 'text-secondary hover:text-nav-dark'
            }`}
          >
            <FileText className="w-4 h-4" /> RUP Sales Register
          </button>
        )}
        <button
          onClick={() => setTab('field_listing')}
          className={`px-4 py-2 text-sm font-medium rounded-md transition-colors flex items-center gap-2 ${
            tab === 'field_listing' ? 'bg-white text-nav-dark shadow-sm' : 'text-secondary hover:text-nav-dark'
          }`}
        >
          <MapPin className="w-4 h-4" /> Field Listing / FSA
        </button>
      </div>

      {/* ========== LICENSES TAB ========== */}
      {/* A failed load shows no counts or list: "0 expired" would look like good news. */}
      {tab === 'licenses' && licensesFailed && (
        <Card>
          <LoadFailedState title="Licenses could not be loaded" onRetry={() => void fetchData()} />
        </Card>
      )}
      {tab === 'licenses' && !licensesFailed && (
        <>
          {/* Alert Cards */}
          {(expiredCount > 0 || expiringCount > 0) && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {expiredCount > 0 && (
                <Card>
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-lg bg-red-50 flex items-center justify-center">
                      <AlertTriangle className="w-5 h-5 text-red-600" />
                    </div>
                    <div>
                      <p className="text-sm font-medium text-red-600">
                        {expiredCount} Expired License{expiredCount !== 1 ? 's' : ''}
                      </p>
                      <p className="text-xs text-secondary">Immediate attention required</p>
                    </div>
                    <Button size="sm" variant="secondary" className="ml-auto" onClick={() => setLicenseFilter('expired')}>
                      View
                    </Button>
                  </div>
                </Card>
              )}
              {expiringCount > 0 && (
                <Card>
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-lg bg-yellow-50 flex items-center justify-center">
                      <AlertTriangle className="w-5 h-5 text-yellow-600" />
                    </div>
                    <div>
                      <p className="text-sm font-medium text-yellow-600">
                        {expiringCount} License{expiringCount !== 1 ? 's' : ''} Expiring Within 30 Days
                      </p>
                      <p className="text-xs text-secondary">Renewal reminder needed</p>
                    </div>
                    <Button size="sm" variant="secondary" className="ml-auto" onClick={() => setLicenseFilter('expiring')}>
                      View
                    </Button>
                  </div>
                </Card>
              )}
            </div>
          )}

          {/* Filter */}
          <div className="flex gap-2 flex-wrap">
            {(['all', 'active', 'expiring', 'expired'] as const).map((f) => {
              const label = f === 'all' ? 'All' : f === 'active' ? 'Valid' : f === 'expiring' ? 'Expiring Soon' : 'Overdue';
              const count = f === 'expired' ? expiredCount : f === 'expiring' ? expiringCount : undefined;
              return (
                <button
                  key={f}
                  onClick={() => setLicenseFilter(f)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors flex items-center gap-1.5 ${
                    licenseFilter === f
                      ? 'bg-crx-green text-white border-crx-green'
                      : f === 'expired' && expiredCount > 0
                        ? 'border-red-200 text-red-600 hover:border-red-400 bg-red-50'
                        : 'border-gray-200 text-secondary hover:border-crx-green hover:text-crx-green'
                  }`}
                >
                  {label}
                  {count !== undefined && count > 0 && (
                    <span className={`inline-flex items-center justify-center min-w-[1.25rem] h-5 px-1 rounded-full text-[10px] font-bold ${
                      licenseFilter === f ? 'bg-white/20 text-white' : f === 'expired' ? 'bg-red-100 text-red-700' : 'bg-yellow-100 text-yellow-700'
                    }`}>
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <Card padding={false}>
            <div className="p-5">
              <DataTable<LicenseWithCustomer>
                columns={licenseColumns}
                data={filteredLicenses}
                loading={loading}
                searchable
                searchPlaceholder="Search licenses..."
                searchKeys={['holder_name', 'farm_name', 'license_number']}
                emptyTitle="No licenses found"
                emptyDescription={
                  licenseFilter !== 'all'
                    ? 'No licenses match this filter.'
                    : 'Add applicator licenses to track compliance.'
                }
              />
            </div>
          </Card>
        </>
      )}

      {/* ========== RUP PRODUCTS TAB ========== */}
      {tab === 'rup_products' && (
        <div className="space-y-4">
          <RupIncompleteNotice />
          <Card padding={false}>
            <div className="p-5">
              <DataTable<RUPProduct>
                columns={rupColumns}
                data={rupProducts}
                loading={loading}
                loadError={rupProductsFailed}
                onRetry={() => void fetchRUPProducts()}
                searchable
                searchPlaceholder="Search RUP products..."
                searchKeys={['product_name', 'sku', 'manufacturer', 'epa_registration']}
                emptyTitle="No RUP products"
                emptyDescription="Products appear here when marked as restricted use on the product or its EPA registration."
              />
            </div>
          </Card>
        </div>
      )}

      {/* ========== RUP SALES REGISTER TAB ========== */}
      {tab === 'rup_sales' && (
        <>
          <RupIncompleteNotice />
          {/* Filters */}
          <Card>
            <div className="flex items-end gap-4 flex-wrap">
              <div>
                <label className="block text-xs font-medium text-secondary mb-1">Start Date</label>
                <input
                  type="date"
                  value={rupStartDate}
                  onChange={(e) => setRUPStartDate(e.target.value)}
                  className="px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-secondary mb-1">End Date</label>
                <input
                  type="date"
                  value={rupEndDate}
                  onChange={(e) => setRUPEndDate(e.target.value)}
                  className="px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-secondary mb-1">Compliance</label>
                <select
                  value={rupComplianceFilter}
                  onChange={(e) => setRUPComplianceFilter(e.target.value)}
                  className="px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
                >
                  <option value="">All</option>
                  <option value="compliant">Compliant</option>
                  <option value="warning">Warning</option>
                  <option value="non_compliant">Non-Compliant</option>
                </select>
              </div>
              <Button variant="secondary" size="sm" onClick={fetchRUPSales}>
                Refresh
              </Button>
              <div className="ml-auto">
                {rupSales.length > 0 && (
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<Download className="w-4 h-4" />}
                    onClick={() =>
                      exportToCSV(
                        rupSales as unknown as Record<string, unknown>[],
                        [
                          { key: 'sale_date', header: 'Sale Date' },
                          { key: 'buyer_name', header: 'Buyer Name' },
                          { key: 'product_name', header: 'Product' },
                          { key: 'brand_name', header: 'Brand' },
                          { key: 'epa_registration', header: 'EPA Reg #' },
                          { key: 'quantity', header: 'Quantity' },
                          { key: 'unit', header: 'Unit' },
                          { key: 'total_cents', header: 'Total ($)', format: (v) => fmtCSV((v as number) / 100) },
                          { key: 'signal_word', header: 'Signal Word' },
                          { key: 'buyer_certification_number', header: 'Cert #' },
                          { key: 'buyer_certification_type', header: 'Cert Type' },
                          { key: 'buyer_certification_expiry', header: 'Cert Expiry' },
                          { key: 'compliance_status', header: 'Compliance' },
                          { key: 'compliance_notes', header: 'Notes' },
                        ],
                        RUP_FLAGS_KNOWN_INCOMPLETE ? 'rup_sales_register_known_incomplete' : 'rup_sales_register'
                      )
                    }
                  >
                    Export CSV
                  </Button>
                )}
              </div>
            </div>
          </Card>

          {rupFailed && (
            <Card>
              <LoadFailedState title="The RUP sales register could not be loaded" onRetry={() => void fetchRUPSales()} />
            </Card>
          )}

          {/* Summary */}
          {!rupFailed && rupSales.length > 0 && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
              <Card>
                <p className="text-xs text-secondary mb-1">Total Records</p>
                <p className="text-2xl font-semibold font-heading text-nav-dark">{rupSales.length}</p>
              </Card>
              <Card>
                <p className="text-xs text-secondary mb-1">Compliant</p>
                <p className="text-2xl font-semibold font-heading text-crx-green">
                  {rupSales.filter((r) => r.compliance_status === 'compliant').length}
                </p>
              </Card>
              <Card>
                <p className="text-xs text-secondary mb-1">Warnings</p>
                <p className="text-2xl font-semibold font-heading text-yellow-600">
                  {rupSales.filter((r) => r.compliance_status === 'warning').length}
                </p>
              </Card>
              <Card>
                <p className="text-xs text-secondary mb-1">Non-Compliant</p>
                <p className="text-2xl font-semibold font-heading text-red-600">
                  {rupSales.filter((r) => r.compliance_status === 'non_compliant').length}
                </p>
              </Card>
            </div>
          )}

          {/* Data Table */}
          {!rupFailed && (
          <Card padding={false}>
            <div className="p-5">
              <DataTable<RUPSalesRecord>
                columns={rupSalesColumns}
                data={rupSales}
                loading={loading || rupLoading}
                searchable
                searchPlaceholder="Search RUP sales..."
                searchKeys={['buyer_name', 'product_name', 'brand_name', 'epa_registration', 'buyer_certification_number']}
                emptyTitle="No RUP sales records"
                emptyDescription="RUP sales records are auto-generated when invoices with RUP products are posted."
              />
            </div>
          </Card>
          )}
        </>
      )}

      {/* ========== FIELD LISTING / FSA TAB ========== */}
      {/* A failed load shows no counts or list: "0 acres" or "No fields found" would be wrong. */}
      {tab === 'field_listing' && fieldsFailed && (
        <Card>
          <LoadFailedState title="Fields could not be loaded" onRetry={() => void fetchData()} />
        </Card>
      )}
      {tab === 'field_listing' && !fieldsFailed && (
        <>
          {/* Summary */}
          {fieldListings.length > 0 && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
              <Card>
                <p className="text-xs text-secondary mb-1">Total Fields</p>
                <p className="text-2xl font-semibold font-heading text-nav-dark">{fieldListings.length}</p>
              </Card>
              <Card>
                <p className="text-xs text-secondary mb-1">With FSA Numbers</p>
                <p className="text-2xl font-semibold font-heading text-crx-green">
                  {fieldListings.filter((f) => f.fsa_farm_number || f.fsa_tract_number || f.fsa_field_number).length}
                </p>
              </Card>
              <Card>
                <p className="text-xs text-secondary mb-1">Missing FSA</p>
                <p className="text-2xl font-semibold font-heading text-yellow-600">
                  {fieldListings.filter((f) => !f.fsa_farm_number && !f.fsa_tract_number && !f.fsa_field_number).length}
                </p>
              </Card>
              <Card>
                <p className="text-xs text-secondary mb-1">Total Acres</p>
                <p className="text-2xl font-semibold font-heading text-nav-dark">
                  {fieldListings.reduce((sum, f) => sum + (f.total_acres || 0), 0).toLocaleString()}
                </p>
              </Card>
            </div>
          )}

          {/* Export button */}
          {fieldListings.length > 0 && (
            <div className="flex justify-end">
              <Button
                variant="secondary"
                size="sm"
                icon={<Download className="w-4 h-4" />}
                onClick={() =>
                  exportToCSV(
                    fieldListings as unknown as Record<string, unknown>[],
                    [
                      { key: 'field_name', header: 'Field Name' },
                      { key: 'customer_name', header: 'Customer' },
                      { key: 'county', header: 'County' },
                      { key: 'state', header: 'State' },
                      { key: 'total_acres', header: 'Acres' },
                      { key: 'crop_type', header: 'Crop' },
                      { key: 'fsa_farm_number', header: 'FSA Farm #' },
                      { key: 'fsa_tract_number', header: 'FSA Tract #' },
                      { key: 'fsa_field_number', header: 'FSA Field #' },
                    ],
                    'field_listing_fsa'
                  )
                }
              >
                Export CSV
              </Button>
            </div>
          )}

          <Card padding={false}>
            <div className="p-5">
              <DataTable<FieldWithFSA>
                columns={[
                  {
                    key: 'field_name',
                    header: 'Field Name',
                    sortable: true,
                    render: (r) => <span className="font-medium text-nav-dark">{r.field_name}</span>,
                  },
                  { key: 'customer_name', header: 'Customer', sortable: true },
                  { key: 'county', header: 'County', render: (r) => r.county || '-' },
                  { key: 'total_acres', header: 'Acres', sortable: true, render: (r) => r.total_acres?.toLocaleString() || '-' },
                  { key: 'crop_type', header: 'Crop', render: (r) => r.crop_type || '-' },
                  {
                    key: 'fsa_farm_number',
                    header: 'FSA Farm #',
                    render: (r) => r.fsa_farm_number || <span className="text-gray-300">—</span>,
                  },
                  {
                    key: 'fsa_tract_number',
                    header: 'FSA Tract #',
                    render: (r) => r.fsa_tract_number || <span className="text-gray-300">—</span>,
                  },
                  {
                    key: 'fsa_field_number',
                    header: 'FSA Field #',
                    render: (r) => r.fsa_field_number || <span className="text-gray-300">—</span>,
                  },
                ]}
                data={fieldListings}
                loading={loading}
                searchable
                searchPlaceholder="Search fields..."
                searchKeys={['field_name', 'customer_name', 'county', 'fsa_farm_number', 'fsa_tract_number', 'fsa_field_number']}
                emptyTitle="No fields found"
                emptyDescription="Fields with FSA numbers will appear here."
              />
            </div>
          </Card>
        </>
      )}

      {/* ========== ADD/EDIT LICENSE MODAL ========== */}
      <Modal open={modalOpen} onClose={() => setModalOpen(false)} title={editId ? 'Edit License' : 'Add Applicator License'}>
        <div className="space-y-4">
          <div>
            <label className="text-sm font-medium text-nav-dark">License belongs to</label>
            <div className="mt-1 flex gap-2">
              <button
                type="button"
                onClick={() => setForm({ ...form, holder_type: 'customer', profile_id: '' })}
                className={`px-3 py-1.5 text-sm rounded-lg border transition-colors ${form.holder_type === 'customer' ? 'bg-crx-green text-white border-crx-green' : 'bg-white text-nav-dark border-gray-200 hover:border-crx-green/40'}`}
              >
                Customer
              </button>
              <button
                type="button"
                onClick={() => { setForm({ ...form, holder_type: 'staff', customer_id: '' }); setCustomerLabel(''); }}
                className={`px-3 py-1.5 text-sm rounded-lg border transition-colors ${form.holder_type === 'staff' ? 'bg-crx-green text-white border-crx-green' : 'bg-white text-nav-dark border-gray-200 hover:border-crx-green/40'}`}
              >
                Staff member
              </button>
            </div>
          </div>

          {form.holder_type === 'customer' ? (
            <div>
              <label htmlFor="license-customer" className="text-sm font-medium text-nav-dark">Customer *</label>
              <CustomerSearchPicker
                id="license-customer"
                value={form.customer_id}
                selectedLabel={customerLabel}
                onSelect={(customer) => {
                  setForm((prev) => ({ ...prev, customer_id: customer?.id ?? '' }));
                  setCustomerLabel(customer?.farm_name ?? '');
                }}
                activeOnly={false}
                placeholder="Select customer..."
                ariaLabel="License customer"
                className="mt-1 w-full"
              />
            </div>
          ) : (
            <div>
              <label className="text-sm font-medium text-nav-dark">Staff member *</label>
              <select
                value={form.profile_id}
                onChange={(e) => {
                  const selected = staff.find((s) => s.id === e.target.value);
                  setForm({
                    ...form,
                    profile_id: e.target.value,
                    // Prefill the printed holder name from the SELECTED profile (still
                    // editable). Must overwrite, not `form.holder_name || …` — keeping a
                    // prior staff member's name would file a license under the wrong holder
                    // when the user switches staff (Codex 2026-06-13 finding 3).
                    holder_name: selected?.full_name || '',
                  });
                }}
                className="mt-1 w-full px-3 py-2 text-sm bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
              >
                <option value="">Select staff member...</option>
                {staff.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.full_name} ({s.role})
                  </option>
                ))}
              </select>
              <p className="mt-1 text-xs text-gray-500">
                Staff-held licenses gate job assignment: an applicator whose licenses have ALL expired cannot be assigned to a job (admin can override).
              </p>
            </div>
          )}

          <Input
            label="License Holder Name *"
            value={form.holder_name}
            onChange={(e) => setForm({ ...form, holder_name: e.target.value })}
          />

          <div className="grid grid-cols-2 gap-4">
            <Input
              label="License Number *"
              value={form.license_number}
              onChange={(e) => setForm({ ...form, license_number: e.target.value })}
            />
            <div>
              <label className="text-sm font-medium text-nav-dark">License Type</label>
              <select
                value={form.license_type}
                onChange={(e) => setForm({ ...form, license_type: e.target.value as 'private' | 'commercial' | 'public' })}
                className="mt-1 w-full px-3 py-2 text-sm bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green"
              >
                <option value="private">Private</option>
                <option value="commercial">Commercial</option>
                <option value="public">Public</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-4">
            <Input
              label="State"
              value={form.state}
              onChange={(e) => setForm({ ...form, state: e.target.value })}
            />
            <Input
              label="Issued Date"
              type="date"
              value={form.issued_date}
              onChange={(e) => setForm({ ...form, issued_date: e.target.value })}
            />
            <Input
              label="Expiry Date *"
              type="date"
              value={form.expiry_date}
              onChange={(e) => setForm({ ...form, expiry_date: e.target.value })}
            />
          </div>

          <Input
            label="Certification Categories (comma-separated)"
            value={form.certification_categories}
            onChange={(e) => setForm({ ...form, certification_categories: e.target.value })}
            placeholder="e.g. General Standards, Field Crop, Fruit Crop"
          />

          <Input
            label="Notes"
            value={form.notes}
            onChange={(e) => setForm({ ...form, notes: e.target.value })}
          />

          <div className="flex justify-end gap-3 pt-2">
            <Button variant="ghost" onClick={() => setModalOpen(false)}>
              Cancel
            </Button>
            <Button onClick={handleSave} loading={saving}>
              {editId ? 'Save Changes' : 'Add License'}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
