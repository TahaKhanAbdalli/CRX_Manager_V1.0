import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const { mockFrom, mockRpc, mockToast, sourceReadiness } = vi.hoisted(() => ({
  mockFrom: vi.fn(),
  mockRpc: vi.fn(),
  mockToast: vi.fn(),
  sourceReadiness: {
    chemicalSources: { available: true, sourcesByChemicalId: { 'jc-1': 'vendor-1' } as Record<string, string | null> },
    stockPath: { available: true, path: 'batch' } as { available: boolean; path: string | null },
    vendorNamesAvailable: true,
  },
}));

function chain(result: { data: unknown; error: unknown }): Record<string, unknown> {
  const self: Record<string, unknown> = {};
  const method = (..._args: unknown[]) => self;
  for (const name of ['select', 'insert', 'update', 'upsert', 'delete', 'eq', 'neq', 'gt', 'gte', 'lt', 'lte',
    'like', 'ilike', 'is', 'in', 'contains', 'containedBy', 'range', 'filter', 'not', 'or', 'and', 'match',
    'order', 'limit', 'offset', 'single', 'maybeSingle', 'csv', 'rollback', 'returns', 'textSearch',
    'overlaps', 'abortSignal']) self[name] = method;
  const promise = Promise.resolve({ ...result, count: Array.isArray(result.data) ? result.data.length : null });
  self.then = promise.then.bind(promise);
  self.catch = promise.catch.bind(promise);
  self.finally = promise.finally.bind(promise);
  return self;
}

vi.mock('../lib/db', async (importOriginal) => {
  const actual = await (importOriginal() as Promise<Record<string, unknown>>);
  return {
    ...actual,
    supabase: { from: mockFrom, rpc: mockRpc, storage: { from: vi.fn() } },
  };
});
vi.mock('../lib/jobSourcedFrom', async (importOriginal) => {
  const actual = await (importOriginal() as Promise<Record<string, unknown>>);
  return {
    ...actual,
    get FIELD_SOURCED_FROM_DB_READY() { return true; },
    loadJobStockPath: async () => sourceReadiness.stockPath,
    loadNewJobStockPath: async () => ({ available: true, path: 'batch' }),
    loadJobChemicalSources: async () => sourceReadiness.chemicalSources,
    loadActiveJobSourceVendors: async () => ({
      available: true,
      vendors: [{ id: 'vendor-1', name: 'Field Supplier', archived: false, isCustomerSource: false }],
    }),
    loadJobVendorDisplayData: async (args: {
      sourceVendorIds: readonly (string | null | undefined)[];
      includeSourceVendors: boolean;
      outsideVendorId: unknown;
      includeOutsideVendor: boolean;
    }) => {
      const sourceVendorIds = args.includeSourceVendors
        ? [...new Set(args.sourceVendorIds.filter((id): id is string => typeof id === 'string' && id.length > 0))]
        : [];
      return {
        available: sourceReadiness.vendorNamesAvailable,
        sourceVendorIds,
        sourceVendors: sourceVendorIds.includes('vendor-1')
          ? [{ id: 'vendor-1', name: 'Field Supplier', archived: false }]
          : [],
        outsideVendorId: args.includeOutsideVendor && typeof args.outsideVendorId === 'string' ? args.outsideVendorId : null,
        outsideCompanyName: null,
      };
    },
  };
});
vi.mock('../lib/costFields', async (importOriginal) => {
  const actual = await (importOriginal() as Promise<Record<string, unknown>>);
  return {
    ...actual,
    withAdminCost: async (_table: string, row: unknown) => row,
    withAdminCosts: async (_table: string, rows: readonly unknown[]) => [...rows],
  };
});
vi.mock('../lib/jobStaleEdit', async (importOriginal) => ({
  ...(await (importOriginal() as Promise<Record<string, unknown>>)),
  readJobEditVersion: async () => ({ core: 'v', dispatches: [], rev: 'r' }),
}));
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ profile: { id: 'user-1', role: 'admin', full_name: 'Test Admin' }, role: 'admin' }),
}));
vi.mock('../components/ui/Toast', () => ({ useToast: () => ({ toast: mockToast }) }));
vi.mock('../hooks/useIdempotencyKey', () => ({
  useIdempotencyKey: () => ({ getKey: () => 'test-idem-key', resetKey: vi.fn(), getKeyFor: () => 'test-idem-key', resetKeyFor: vi.fn() }),
}));
vi.mock('../hooks/usePageMeta', () => ({ usePageMeta: () => {} }));
vi.mock('../hooks/useUnsavedChanges', () => ({ useUnsavedChanges: () => ({ state: 'unblocked', reset: vi.fn(), proceed: vi.fn() }) }));
vi.mock('../components/team/RelatedNotes', () => ({ default: () => null }));
vi.mock('../components/jobs/JobAttachments', () => ({ default: () => null }));
vi.mock('../components/jobs/JobFieldMap', () => ({ default: () => null }));
vi.mock('../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));
vi.mock('../lib/activityLogger', () => ({ logActivity: vi.fn() }));
vi.mock('../lib/criticalAction', () => ({
  runCriticalAction: async ({ action, setLoading }: { action: () => Promise<void>; setLoading?: (value: boolean) => void }) => {
    setLoading?.(true);
    try { await action(); } finally { setLoading?.(false); }
  },
}));
vi.mock('../lib/dateUtils', async (importOriginal) => ({
  ...(await (importOriginal() as Promise<Record<string, unknown>>)),
  todayInBusinessTz: () => '2026-08-19',
}));

import JobDetail from './JobDetail';

const PRODUCT = {
  id: 'product-1',
  product_name: 'Liquid Carrier Product',
  product_form: 'liquid',
  unit_size: 'Gal',
  inventory_unit: 'Gal',
  rate_unit: 'Gal/ac',
  current_cost: 0,
  tier1_price: 20,
  tier2_price: 18,
  tier3_price: 16,
  is_active: true,
  max_label_rate: null,
  max_label_rate_unit: null,
  rei_hours: null,
  phi_days: null,
  epa_registration: null,
  product_family: null,
};

const CHEMICAL = {
  id: 'jc-1',
  product_id: PRODUCT.id,
  product: { product_name: PRODUCT.product_name },
  quantity: 100,
  unit: 'Gal',
  rate_per_acre: 1,
  rate_unit: 'Gal/ac',
  cost_per_unit_cents: 0,
  price_per_unit_cents: 0,
  diluent_rate: null,
  rei_hours: null,
  phi_days: null,
  warehouse: null,
  vendor: null,
  customer_supplied: true,
  sort_order: 0,
};

const JOB = {
  id: 'job-1',
  job_number: 'J-1001',
  job_date: '2026-08-19',
  customer_id: 'cust-1',
  applicator_id: null,
  status: 'scheduled',
  customer: { farm_name: 'Farm Alpha' },
  vehicle: null,
  quote: null,
  quote_section: null,
  job_fields: [{ id: 'jf-1', field_id: 'field-1', acres_to_treat: 100, sort_order: 0, field: { field_name: 'Field One' } }],
  job_chemicals: [CHEMICAL],
  job_field_shares: [],
  applied_info: null,
};

async function mountJob(job = JOB) {
  mockFrom.mockImplementation((table: string) => {
    if (table === 'jobs') return chain({ data: job, error: null });
    if (table === 'customers') return chain({ data: [{ id: 'cust-1', farm_name: 'Farm Alpha', assigned_tier: 1, is_active: true }], error: null });
    if (table === 'products') return chain({ data: [PRODUCT], error: null });
    if (table === 'unit_conversions') return chain({ data: [{ id: 'gal', unit: 'Gal', factor_oz: 128, unit_type: 'liquid' }], error: null });
    return chain({ data: [], error: null });
  });
  // Save can appear enabled before the mocked label-policy and sourcing reads finish.
  await act(async () => {
    render(
      <MemoryRouter initialEntries={['/jobs/job-1?tab=chemicals']}>
        <Routes><Route path="/jobs/:id" element={<JobDetail />} /></Routes>
      </MemoryRouter>,
    );
  });
}

async function clickSave() {
  const button = screen.getByRole('button', { name: 'Save Changes' });
  expect(button).toBeEnabled();
  await act(async () => { fireEvent.click(button); });
}

async function saveJob() {
  await clickSave();
  const saves = mockRpc.mock.calls.filter(([name]) => name === 'save_job');
  expect(saves).toHaveLength(1);
  return saves[0][1] as {
    p_chemicals: Array<Record<string, unknown>>;
    p_job_payload: Record<string, unknown>;
  };
}

describe('JobDetail office job sourcing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sourceReadiness.chemicalSources = { available: true, sourcesByChemicalId: { 'jc-1': 'vendor-1' } };
    sourceReadiness.stockPath = { available: true, path: 'batch' };
    sourceReadiness.vendorNamesAvailable = true;
    mockRpc.mockImplementation(async (name: string) => ({
      data: name === 'save_job' ? { success: true, job_id: 'job-1', is_new: false } : null,
      error: null,
    }));
  });

  it('fills a $20/gal catalog price when a vendor line switches to CRX stock and saves 2000 cents', async () => {
    await mountJob();
    fireEvent.change(await screen.findByLabelText('Sourced from'), { target: { value: '' } });

    await waitFor(() => expect(screen.getByDisplayValue('2000')).toBeTruthy());
    const args = await saveJob();
    expect(args.p_chemicals[0]).toMatchObject({ price_per_unit_cents: 2000, customer_supplied: false, source_vendor_id: null });
  });

  it('keeps a non-zero hand-entered price when switching a vendor line to CRX stock', async () => {
    const handPricedJob = {
      ...JOB,
      job_chemicals: [{ ...CHEMICAL, price_per_unit_cents: 2500 }],
    };
    await mountJob(handPricedJob);
    fireEvent.change(await screen.findByLabelText('Sourced from'), { target: { value: '' } });

    await waitFor(() => expect(screen.getByDisplayValue('2500')).toBeTruthy());
    const args = await saveJob();
    expect(args.p_chemicals[0].price_per_unit_cents).toBe(2500);
  });

  it('bills a non-Customer vendor normally and shows no vendor-required message', async () => {
    await mountJob();
    const suppliedCheckbox = await screen.findByRole('checkbox', { name: /Customer supplied/i }) as HTMLInputElement;
    // The box turns disabled and unticked only once the line sources finish loading (#3087).
    await waitFor(() => {
      expect(suppliedCheckbox.disabled).toBe(true);
      expect(suppliedCheckbox.checked).toBe(false);
    });
    expect(screen.queryByText('Choose a vendor for this customer-supplied line on a batch job.')).toBeNull();
    const args = await saveJob();
    expect(args.p_chemicals[0]).toMatchObject({ customer_supplied: false, source_vendor_id: 'vendor-1' });
  });

  it('treats a source-less batch line as CRX stock without the old vendor-required message', async () => {
    sourceReadiness.chemicalSources = { available: true, sourcesByChemicalId: { 'jc-1': null } };
    await mountJob({
      ...JOB,
      job_chemicals: [{ ...CHEMICAL, customer_supplied: true, price_per_unit_cents: 2000 }],
    });
    const suppliedCheckbox = await screen.findByRole('checkbox', { name: /Customer supplied/i }) as HTMLInputElement;
    // The box turns disabled and unticked only once the line sources finish loading (#3087).
    await waitFor(() => {
      expect(suppliedCheckbox.disabled).toBe(true);
      expect(suppliedCheckbox.checked).toBe(false);
    });
    expect(screen.queryByText('Choose a vendor for this customer-supplied line on a batch job.')).toBeNull();
    const args = await saveJob();
    expect(args.p_chemicals[0]).toMatchObject({ customer_supplied: false, source_vendor_id: null });
  });

  it('marks a batch save source-aware and sends the supplier on every line', async () => {
    await mountJob();
    const args = await saveJob();
    expect(args.p_job_payload.chemicals_source_aware).toBe(true);
    // The wire form: one line, its saved supplier as a real value (undefined would vanish in JSON).
    const wire = JSON.parse(JSON.stringify(args.p_chemicals)) as Array<Record<string, unknown>>;
    expect(wire).toHaveLength(1);
    expect(wire[0]).toMatchObject({ id: 'jc-1', product_id: CHEMICAL.product_id, source_vendor_id: 'vendor-1' });
  });

  it('sends the ordinary line ID and customer-supplied tick without batch supplier fields', async () => {
    sourceReadiness.stockPath = { available: true, path: 'at_completion' };
    sourceReadiness.chemicalSources = { available: true, sourcesByChemicalId: { 'jc-1': null } };
    await mountJob({ ...JOB, job_chemicals: [{ ...CHEMICAL, customer_supplied: true }] });
    const args = await saveJob();
    expect(Object.prototype.hasOwnProperty.call(args.p_job_payload, 'chemicals_source_aware')).toBe(false);
    expect(args.p_chemicals).toHaveLength(1);
    expect(Object.prototype.hasOwnProperty.call(args.p_chemicals[0], 'source_vendor_id')).toBe(false);
    expect(args.p_chemicals[0]).toMatchObject({ id: 'jc-1', product_id: CHEMICAL.product_id, customer_supplied: true });
  });

  it('locks the legacy Customer supplied tick until the stock path is known, then frees it on an at-completion job (lane A Sol MED)', async () => {
    sourceReadiness.stockPath = { available: false, path: null };
    sourceReadiness.chemicalSources = { available: true, sourcesByChemicalId: { 'jc-1': null } };
    await mountJob();
    const locked = await screen.findByRole('checkbox', { name: /Customer supplied/i }) as HTMLInputElement;
    expect(locked).toBeDisabled();
    cleanup();
    sourceReadiness.stockPath = { available: true, path: 'at_completion' };
    await mountJob();
    const free = await screen.findByRole('checkbox', { name: /Customer supplied/i }) as HTMLInputElement;
    await waitFor(() => expect(free).toBeEnabled());
  });

  async function expectSaveBlocked() {
    await clickSave();
    expect(mockToast).toHaveBeenCalledWith('error', expect.stringMatching(/sourcing details could not be loaded/));
    expect(mockRpc.mock.calls.some(([name]) => name === 'save_job')).toBe(false);
  }

  it('blocks an all-CRX job whose stock path could not be read (lane A R1)', async () => {
    sourceReadiness.stockPath = { available: false, path: null };
    sourceReadiness.chemicalSources = { available: true, sourcesByChemicalId: { 'jc-1': null } };
    await mountJob();
    await expectSaveBlocked();
  });

  it('blocks a batch job when the source read returns a line the job read did not (lane A R2)', async () => {
    sourceReadiness.chemicalSources = { available: true, sourcesByChemicalId: { 'jc-1': 'vendor-1', 'jc-extra': null } };
    await mountJob();
    await expectSaveBlocked();
  });

  it('blocks a batch job when its saved suppliers could not be named (lane A R3)', async () => {
    sourceReadiness.vendorNamesAvailable = false;
    await mountJob();
    await expectSaveBlocked();
  });
});
