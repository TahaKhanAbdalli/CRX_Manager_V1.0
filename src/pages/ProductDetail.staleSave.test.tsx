import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ProductParent } from '../lib/productParents';
import type { CropOption, Product, UseTimingOption } from '../types';

const state = vi.hoisted(() => ({
  product: {} as Record<string, unknown>,
  updatePayloads: [] as Array<Record<string, unknown>>,
  updateFilters: [] as Array<Array<[string, string, unknown]>>,
  nextUpdateResult: null as Array<Record<string, unknown>> | null,
  productReads: 0,
  failNextProductRead: false,
  parent: null as ProductParent | null,
  timingOptions: [] as UseTimingOption[],
  cropOptions: [] as CropOption[],
  dirtyStates: [] as boolean[],
  toast: vi.fn(),
  logActivity: vi.fn(),
  checkMutationResult: vi.fn(),
  from: vi.fn(),
}));

vi.mock('../lib/db', async () => {
  const actual = await vi.importActual<typeof import('../lib/db')>('../lib/db');
  return {
    supabase: { from: state.from, rpc: vi.fn(async () => ({ data: [], error: null })) },
    supabaseUntyped: { from: state.from, rpc: vi.fn(async () => ({ data: [], error: null })) },
    checkMutationResult: state.checkMutationResult,
    assertRpcResult: actual.assertRpcResult,
    sanitizeError: actual.sanitizeError,
    hasRpcCode: actual.hasRpcCode,
    RpcErrorCodes: actual.RpcErrorCodes,
  };
});

vi.mock('../components/ui/Toast', () => ({ useToast: () => ({ toast: state.toast }) }));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ role: 'admin', profile: { id: 'admin-1', full_name: 'Test Admin' } }) }));
vi.mock('../hooks/useUnsavedChanges', () => ({ useUnsavedChanges: (dirty: boolean) => {
  state.dirtyStates.push(dirty);
  return { state: 'unblocked', reset: vi.fn(), proceed: vi.fn() };
} }));
vi.mock('../lib/activityLogger', () => ({ logActivity: state.logActivity }));
vi.mock('../lib/costFields', async () => ({
  PRODUCT_COLUMNS: 'id, product_name',
  withAdminCost: async (_table: string, row: unknown) => row,
}));
vi.mock('../lib/productParents', async (original) => ({
  ...(await original<typeof import('../lib/productParents')>()),
  getParentOfProduct: async () => state.parent,
}));
vi.mock('react-router-dom', () => ({
  Navigate: () => null,
  useParams: () => ({ id: 'product-1' }),
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: '/products/product-1', state: null }),
}));

vi.mock('../components/products/ProductVendorsSection', () => ({ default: () => null }));
vi.mock('../components/products/ProductPriceHistory', () => ({ default: () => null }));
vi.mock('../components/products/ProductSellPriceHistory', () => ({ default: () => null }));
vi.mock('../components/products/ProductChangeHistory', () => ({ default: () => null }));
vi.mock('../components/products/ProductBrandsSection', () => ({ default: () => null }));
vi.mock('../components/products/CancelledRegistrationBanner', () => ({ default: () => null }));
vi.mock('../components/products/EpaLabelLink', () => ({ default: () => null }));
vi.mock('../components/products/LabelAdjuvants', () => ({ default: () => null }));
vi.mock('../components/products/ProductMarginFloorCard', () => ({ default: () => null }));
vi.mock('../components/products/ProductStockCard', () => ({ default: () => null }));
vi.mock('../components/products/ProductRateCorrectionModal', () => ({ default: () => null }));
vi.mock('../components/products/ProductParentPanel', () => ({ default: () => null }));
vi.mock('../components/products/ProductWeightCard', () => ({ default: () => null }));
vi.mock('../components/products/ProductChemistrySection', () => ({ default: () => null }));
vi.mock('../components/inventory/ToteFillCard', () => ({ default: () => null }));
vi.mock('../components/products/PricingChangePreviewModal', () => ({ default: () => null }));

import ProductDetail from './ProductDetail';

function makeProduct(): Product {
  return {
    id: 'product-1', product_name: 'Existing Product', sku: 'OLD-1', category: 'Adjuvant', use_timings: [],
    vendor: 'Vendor A', manufacturer: 'Maker A', container_size: 1, unit_size: '1 gal', epa_registration: null,
    is_rup: false, signal_word: null, rei_hours: null, phi_days: null, rei_not_applicable: false,
    phi_not_applicable: false, product_form: 'liquid', product_family_id: null, return_policy: 'unknown',
    packaging_variant: null, is_full_tote_only: false, inventory_unit: 'Gal', container_unit: 'Gal',
    container_type: 'Jug', current_cost: 10, cost_updated_date: null,
    tier1_price: 12, tier1_margin: null, tier1_gross_margin: null, tier2_price: 11, tier2_margin: null,
    tier2_gross_margin: null, tier3_price: 10, tier3_margin: null, tier3_gross_margin: null,
    tier1_price_per_acre: null, tier2_price_per_acre: null, tier3_price_per_acre: null, pricing_version: 3,
    suggested_rate: null, rate_per_acre: null, rate_unit: null, max_label_rate: null, max_label_rate_unit: null,
    notes: null, internal_notes: null, quoting_notes: null, is_active: true,
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
  };
}

function queryBuilder(table: string) {
  let updating = false;
  let payload: Record<string, unknown> = {};
  let filters: Array<[string, string, unknown]> = [];
  const builder: Record<string, (...args: never[]) => unknown> = {};
  const chain = () => builder;
  builder.select = vi.fn(chain);
  builder.insert = vi.fn(chain);
  builder.upsert = vi.fn(chain);
  builder.delete = vi.fn(chain);
  builder.update = vi.fn((next: Record<string, unknown>) => {
    updating = true;
    payload = next;
    filters = [];
    state.updatePayloads.push(next);
    state.updateFilters.push(filters);
    return builder;
  }) as unknown as (...args: never[]) => unknown;
  for (const method of ['eq', 'is', 'contains', 'containedBy'] as const) {
    builder[method] = vi.fn((column: string, value: unknown) => {
      if (updating) filters.push([method, column, value]);
      return builder;
    }) as unknown as (...args: never[]) => unknown;
  }
  for (const method of ['neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'in', 'or', 'not', 'match', 'order', 'limit', 'range'] as const) {
    builder[method] = vi.fn(chain);
  }
  builder.maybeSingle = vi.fn(async () => {
    if (table === 'products') {
      state.productReads += 1;
      if (state.failNextProductRead && state.productReads > 1) {
        state.failNextProductRead = false;
        return { data: null, error: { message: 'Product read failed' } };
      }
      return { data: { ...state.product }, error: null };
    }
    return { data: null, error: null };
  }) as unknown as (...args: never[]) => unknown;
  builder.single = vi.fn(async () => ({ data: { is_locked: false, changed_by_name: null, changed_at: '', reason: null }, error: null })) as unknown as (...args: never[]) => unknown;
  builder.then = ((resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => {
    const result = updating
      ? (() => {
        const data = state.nextUpdateResult ?? [{ id: state.product.id }];
        if (data.length > 0) state.product = { ...state.product, ...payload };
        return { data, error: null };
      })()
      : table === 'product_use_timing_options'
        ? { data: state.timingOptions, error: null, count: state.timingOptions.length }
        : table === 'product_crop_options'
          ? { data: state.cropOptions, error: null, count: state.cropOptions.length }
          : { data: [], error: null, count: 0 };
    return Promise.resolve(result).then(resolve, reject);
  }) as unknown as (...args: never[]) => unknown;
  return builder;
}

describe('ProductDetail stale-safe saves', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.product = makeProduct() as unknown as Record<string, unknown>;
    state.updatePayloads = [];
    state.updateFilters = [];
    state.nextUpdateResult = null;
    state.productReads = 0;
    state.failNextProductRead = false;
    state.parent = null;
    state.timingOptions = [];
    state.cropOptions = [];
    state.dirtyStates = [];
    state.from.mockImplementation((table: string) => queryBuilder(table));
  });

  it('sends only a changed field, pins its loaded value and pricing version, then reloads', async () => {
    render(<ProductDetail />);
    const sku = await screen.findByLabelText('SKU');
    fireEvent.change(sku, { target: { value: 'NEW-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(state.checkMutationResult).toHaveBeenCalledOnce());
    expect(state.updatePayloads).toHaveLength(1);
    expect(state.updatePayloads[0]).toMatchObject({ sku: 'NEW-1' });
    expect(state.updatePayloads[0]).toHaveProperty('updated_at');
    expect(state.updatePayloads[0]).not.toHaveProperty('manufacturer');
    expect(state.updateFilters[0]).toEqual(expect.arrayContaining([
      ['eq', 'id', 'product-1'], ['eq', 'pricing_version', 3], ['eq', 'sku', 'OLD-1'],
    ]));
    expect(state.updateFilters[0]).not.toContainEqual(['eq', 'manufacturer', 'Maker A']);
    expect(state.productReads).toBeGreaterThanOrEqual(2);
    expect(state.logActivity).toHaveBeenCalledWith(expect.objectContaining({ event: 'product_updated' }));
  });

  it('uses the value from the fresh re-read on a second save in the same tab', async () => {
    render(<ProductDetail />);
    fireEvent.change(await screen.findByLabelText('SKU'), { target: { value: 'NEW-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(state.toast).toHaveBeenCalledWith('success', 'Product updated'));

    fireEvent.change(screen.getByLabelText('SKU'), { target: { value: 'NEW-2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(state.updatePayloads).toHaveLength(2));
    expect(state.updateFilters[1]).toContainEqual(['eq', 'sku', 'NEW-1']);
    expect(state.updatePayloads[1]).toMatchObject({ sku: 'NEW-2' });
  });

  it('keeps the existing reload message when a stale query returns zero rows', async () => {
    state.nextUpdateResult = [];
    render(<ProductDetail />);
    fireEvent.change(await screen.findByLabelText('SKU'), { target: { value: 'NEW-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(state.toast).toHaveBeenCalledWith(
      'error', 'Product details changed after this page loaded. Reload before saving.',
    ));
    expect(state.checkMutationResult).not.toHaveBeenCalled();
    expect(state.logActivity).not.toHaveBeenCalled();
  });

  it('matches edited REI and signal word against their loaded values and EPA exactly once', async () => {
    state.product = { ...makeProduct(), epa_registration: '524-475', signal_word: 'Caution', rei_hours: 12, phi_days: 0 } as unknown as Record<string, unknown>;
    render(<ProductDetail />);
    fireEvent.change(await screen.findByLabelText('Signal Word'), { target: { value: 'Warning' } });
    fireEvent.change(screen.getByLabelText('REI (hours)'), { target: { value: '24' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(state.checkMutationResult).toHaveBeenCalledOnce());
    expect(state.updatePayloads[0]).toMatchObject({ signal_word: 'Warning', rei_hours: 24 });
    expect(state.updateFilters[0]).toEqual(expect.arrayContaining([
      ['eq', 'signal_word', 'Caution'], ['eq', 'rei_hours', 12],
      ['eq', 'rei_not_applicable', false], ['eq', 'epa_registration', '524-475'],
    ]));
    expect(state.updateFilters[0].filter(([, column]) => column === 'epa_registration')).toHaveLength(1);
  });

  it('refuses an EPA-only edit when the loaded EPA no longer matches', async () => {
    state.product = { ...makeProduct(), epa_registration: '524-475' } as unknown as Record<string, unknown>;
    state.nextUpdateResult = [];
    render(<ProductDetail />);
    fireEvent.change(await screen.findByLabelText('EPA Registration'), { target: { value: '524-476' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(state.toast).toHaveBeenCalledWith(
      'error', 'Product details changed after this page loaded. Reload before saving.',
    ));
    expect(state.updateFilters[0].filter(([, column]) => column === 'epa_registration'))
      .toEqual([['eq', 'epa_registration', '524-475']]);
  });

  it('saves an EPA edit while the stored EPA still matches the loaded value', async () => {
    state.product = { ...makeProduct(), epa_registration: '524-475' } as unknown as Record<string, unknown>;
    render(<ProductDetail />);
    fireEvent.change(await screen.findByLabelText('EPA Registration'), { target: { value: '524-476' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(state.checkMutationResult).toHaveBeenCalledOnce());
    expect(state.updateFilters[0].filter(([, column]) => column === 'epa_registration'))
      .toEqual([['eq', 'epa_registration', '524-475']]);
  });

  it('drops both not-applicable ticks when an EPA number changes', async () => {
    state.product = {
      ...makeProduct(), epa_registration: '524-475', rei_not_applicable: false, phi_not_applicable: false,
    } as unknown as Record<string, unknown>;
    render(<ProductDetail />);
    fireEvent.click(await screen.findByLabelText('Label gives no REI'));
    fireEvent.click(screen.getByLabelText('Label gives no PHI'));
    fireEvent.change(screen.getByLabelText('EPA Registration'), { target: { value: '524-476' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(state.checkMutationResult).toHaveBeenCalledOnce());
    expect(state.updatePayloads[0]).toMatchObject({ epa_registration: '524-476' });
    expect(state.updatePayloads[0]).not.toHaveProperty('rei_not_applicable');
    expect(state.updatePayloads[0]).not.toHaveProperty('phi_not_applicable');
  });

  it('does not issue an empty update and resets a whitespace-only draft', async () => {
    state.product = { ...makeProduct(), sku: null } as unknown as Record<string, unknown>;
    render(<ProductDetail />);
    const sku = await screen.findByLabelText('SKU');
    fireEvent.change(sku, { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(state.toast).toHaveBeenCalledWith('info', 'No changes to save.'));
    expect(state.updatePayloads).toEqual([]);
    expect(state.checkMutationResult).not.toHaveBeenCalled();
    expect(state.logActivity).not.toHaveBeenCalled();
    expect(screen.getByLabelText('SKU')).toHaveValue('');
    expect(state.toast).not.toHaveBeenCalledWith('success', expect.any(String));
    expect(state.dirtyStates.at(-1)).toBe(false);
  });

  it('does not report a complete update when the post-save re-read fails', async () => {
    state.failNextProductRead = true;
    render(<ProductDetail />);
    fireEvent.change(await screen.findByLabelText('SKU'), { target: { value: 'SAVED-SKU' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(state.toast).toHaveBeenCalledWith(
      'info', 'Saved. Reload this Product before making another change.',
    ));
    expect(state.toast).not.toHaveBeenCalledWith('success', 'Product updated');
    expect(state.logActivity).toHaveBeenCalledWith(expect.objectContaining({ event: 'product_updated' }));
  });

  it('saves a grouped size without parent-owned fields', async () => {
    state.parent = {
      id: 'parent-1', name: 'Test Parent', nickname: null, product_form: 'liquid', formulation_type: null,
      safener: null, generic_epa_registration: '524-475', category: 'Herbicide', use_timings: ['pre_emerge_corn'],
      rate_per_acre: null, rate_unit: null, suggested_rate: null, parent_version: 1, is_active: true, sizes: [],
    };
    render(<ProductDetail />);
    await waitFor(() => expect(screen.getByTestId('product-rates-parent')).toHaveTextContent('Set on parent Test Parent'));
    fireEvent.change(await screen.findByLabelText('SKU'), { target: { value: 'SIZE-SKU' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(state.checkMutationResult).toHaveBeenCalledOnce());
    expect(state.updatePayloads[0]).toMatchObject({ sku: 'SIZE-SKU' });
    for (const field of ['category', 'use_timings', 'epa_registration']) {
      expect(state.updatePayloads[0]).not.toHaveProperty(field);
    }
  });

  it('saves changed use timings from the page', async () => {
    state.product = { ...makeProduct(), category: 'Herbicide' } as unknown as Record<string, unknown>;
    state.timingOptions = [{
      code: 'post_emergence', label: 'Post Emergence', timing_code: 'post_emergence', crop: null,
      category: 'Herbicide', sort_order: 1, is_active: true, option_version: 1,
    }];
    render(<ProductDetail />);
    const timing = await screen.findByLabelText('Post Emergence');
    await waitFor(() => expect(timing).toBeEnabled());
    fireEvent.click(timing);
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(state.checkMutationResult).toHaveBeenCalledOnce());
    expect(state.updatePayloads[0]).toMatchObject({ use_timings: ['post_emergence'] });
    expect(state.updateFilters[0]).toContainEqual(['contains', 'use_timings', []]);
    expect(state.updateFilters[0]).toContainEqual(['containedBy', 'use_timings', []]);
  });
});
