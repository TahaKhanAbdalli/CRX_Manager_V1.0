import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockRpc, mockAssertRpcResult } = vi.hoisted(() => ({
  mockRpc: vi.fn(),
  mockAssertRpcResult: vi.fn((data: unknown, name: string) => {
    if (data == null) throw new Error(`${name} returned no data`);
    return data;
  }),
}));

vi.mock('./db', () => ({
  supabase: { rpc: mockRpc },
  supabaseUntyped: { rpc: mockRpc },
  assertRpcResult: mockAssertRpcResult,
}));

import {
  applyProductPricingChangeSet,
  approvePricingChangeSet,
  assertPricingPreviewRowsSafe,
  assertWorkbookLeavesRatesAlone,
  createPricingWorkbookExport,
  defaultPricingMode,
  formatPricingMarginPercent,
  getPricingWorkbookExportRefusalReason,
  REFUSAL_REASON_TIMEOUT_MS,
  pricingDollarInputToCents,
  pricingMarginTextIsValid,
  previewProductPricingChanges,
  sha256Hex,
} from './productPricing';
import { nearCostProducts } from './nearCostPricing';

describe('defaultPricingMode', () => {
  const prices = { tier1_price: 100, tier2_price: 90, tier3_price: 80 };
  const margins = { tier1_margin: 0.2, tier2_margin: 0.15, tier3_margin: 0.1 };

  it('prefers complete saved prices even when all margins are saved', () => {
    expect(defaultPricingMode({ ...prices, ...margins })).toBe('price_driven');
    expect(defaultPricingMode(prices)).toBe('price_driven');
  });

  it('uses complete margins only when no prices are saved', () => {
    expect(defaultPricingMode(margins)).toBe('margin_driven');
    expect(defaultPricingMode({ ...margins, tier1_price: 100 })).toBe('');
    expect(defaultPricingMode({ ...margins, tier1_price: 100, tier2_price: 90 })).toBe('');
  });

  it('leaves incomplete pricing without a mode', () => {
    expect(defaultPricingMode({})).toBe('');
    expect(defaultPricingMode({ tier1_price: 100, tier1_margin: 0.2 })).toBe('');
  });

  it('counts zero as a saved price or margin', () => {
    expect(defaultPricingMode({ ...prices, tier1_price: 0 })).toBe('price_driven');
    expect(defaultPricingMode({ ...margins, tier1_margin: 0 })).toBe('margin_driven');
  });
});

describe('price sheet approval (To-Do 0.1)', () => {
  beforeEach(() => {
    mockRpc.mockReset();
    mockAssertRpcResult.mockClear();
  });

  it('sends the acknowledgements with trimmed reasons, the file and the key, and checks the result', async () => {
    mockRpc.mockResolvedValue({ data: { status: 'approved' }, error: null });
    await approvePricingChangeSet({
      changeSetId: 'change-1',
      requestFingerprint: 'fp-1',
      acknowledgements: [{ product_id: 'p1', warning_codes: ['PRICE_BELOW_COST'], reason: '  clearance  ' }],
      sourceFile: { name: 'prices.xlsx', sha256: 'a'.repeat(64) },
      performedBy: 'actor-1',
      idempotencyKey: 'approve-key',
    });
    expect(mockRpc).toHaveBeenCalledWith('approve_pricing_change_set', {
      p_change_set_id: 'change-1',
      p_request_fingerprint: 'fp-1',
      p_acknowledgements: [{ product_id: 'p1', warning_codes: ['PRICE_BELOW_COST'], reason: 'clearance' }],
      p_source_file: { name: 'prices.xlsx', sha256: 'a'.repeat(64) },
      p_performed_by: 'actor-1',
      p_idempotency_key: 'approve-key',
    });
    expect(mockAssertRpcResult).toHaveBeenCalledWith({ status: 'approved' }, 'approve_pricing_change_set');
  });

  it('sends no file for a product-page approval and throws the database refusal', async () => {
    const refusal = new Error('PRICING_WARNINGS_UNACKNOWLEDGED: every warning must be acknowledged with a reason');
    mockRpc.mockResolvedValue({ data: null, error: refusal });
    await expect(approvePricingChangeSet({
      changeSetId: 'change-1',
      requestFingerprint: 'fp-1',
      acknowledgements: [],
      sourceFile: null,
      performedBy: 'actor-1',
      idempotencyKey: 'approve-key',
    })).rejects.toBe(refusal);
    expect(mockRpc.mock.calls[0][1].p_source_file).toBeUndefined();
  });

  it('reads preview warnings with exact bigint cents and numeric margins', async () => {
    mockRpc.mockResolvedValue({
      data: {
        change_set_id: 'change-1',
        rows: [],
        warnings: [{
          product_id: 'p1',
          warning_codes: ['COST_MOVE_OVER_10_PERCENT', 'MARGIN_UNDER_FLOOR'],
          details: {
            cost_before_cents: 2250,
            cost_after_cents: '9007199254740993',
            margin_floor: '0.15',
            tiers: [{ tier: 1, before_cents: 3000, after_cents: null, margin: '0.1' }],
            open_quote_count: 0,
            open_quote_numbers: [],
          },
        }],
      },
      error: null,
    });
    const preview = await previewProductPricingChanges({
      source: 'product_page', rows: [], performedBy: 'actor-1', idempotencyKey: 'k',
    });
    expect(preview.warnings[0].details).toEqual({
      cost_before_cents: 2250n,
      cost_after_cents: 9007199254740993n,
      margin_floor: 0.15,
      tiers: [{ tier: 1, before_cents: 3000n, after_cents: null, margin: 0.1 }],
      open_quote_count: 0,
      open_quote_numbers: [],
    });
  });

  it('normalizes tier-order pair cents from text without losing precision', async () => {
    mockRpc.mockResolvedValue({ data: {
      change_set_id: 'change-2', rows: [], warnings: [{
        product_id: 'p1', warning_codes: ['TIER_ORDER'], details: {
          cost_before_cents: '2000', cost_after_cents: '2000', margin_floor: null,
          tiers: [], open_quote_count: 0, open_quote_numbers: [],
          tier_order: [{ lower_tier: 1, higher_tier: 2,
            lower_cents: '9007199254740993', higher_cents: '9007199254740992' }],
        },
      }],
    }, error: null });
    const preview = await previewProductPricingChanges({
      source: 'product_page', rows: [], performedBy: 'actor-1', idempotencyKey: 'tier-order',
    });
    expect(preview.warnings[0].details.tier_order).toEqual([{
      lower_tier: 1, higher_tier: 2,
      lower_cents: 9007199254740993n, higher_cents: 9007199254740992n,
    }]);
  });

  it('fingerprints a file as lower-case hex SHA-256', async () => {
    await expect(sha256Hex(new Blob(['abc']))).resolves.toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});

describe('pricingDollarInputToCents', () => {
  it('preserves cents beyond JavaScript safe-integer precision', () => {
    expect(pricingDollarInputToCents('90071992547409.93')).toBe(9_007_199_254_740_993n);
  });

  it.each(['-1.00', '1.001', '1e2', '92233720368547758.08'])(
    'rejects a value the PostgreSQL dollar parser will reject: %s',
    (value) => expect(pricingDollarInputToCents(value)).toBeNull(),
  );
});

describe('formatPricingMarginPercent', () => {
  it('serializes stored ratios without binary floating-point artifacts', () => {
    expect(formatPricingMarginPercent(0.29)).toBe('29');
    expect(formatPricingMarginPercent(0.07)).toBe('7');
    expect(formatPricingMarginPercent(0.1555555555)).toBe('15.55555555');
  });

  it('rejects non-finite values before they reach the pricing RPC', () => {
    expect(() => formatPricingMarginPercent(Number.NaN)).toThrow('finite number');
  });
});

describe('pricingMarginTextIsValid', () => {
  it.each(['25', '22.5', '0', '99.99'])('accepts %s', (text) => {
    expect(pricingMarginTextIsValid(text)).toBe(true);
  });

  it.each(['.5', '100', '1e1', ''])('rejects %s', (text) => {
    expect(pricingMarginTextIsValid(text)).toBe(false);
  });
});

describe('assertWorkbookLeavesRatesAlone', () => {
  const preview = (changes: Record<string, { before: unknown; after: unknown }> | undefined) => ({
    rows: [{ sequence: 1, product_id: 'p1', submitted_row: {}, row_status: 'ready', error_code: null,
      effect: { product_id: 'p1', product_name: 'Alpha', product_info_changes: changes } }],
  }) as unknown as Parameters<typeof assertWorkbookLeavesRatesAlone>[0];

  it('refuses an upload that changed a rate cell, naming the product', () => {
    expect(() => assertWorkbookLeavesRatesAlone(preview({ rate_per_acre: { before: 13, after: 16 } })))
      .toThrow(/Rates are read-only in the price workbook.*Alpha/);
    expect(() => assertWorkbookLeavesRatesAlone(preview({ suggested_rate: { before: null, after: 'x' } }))).toThrow();
  });

  it('lets other product details through', () => {
    expect(() => assertWorkbookLeavesRatesAlone(preview({ quoting_notes: { before: '', after: 'x' } }))).not.toThrow();
    expect(() => assertWorkbookLeavesRatesAlone(preview(undefined))).not.toThrow();
  });
});

describe('assertPricingPreviewRowsSafe', () => {
  it.each(['0', '0.00', '-0', '0e0'])(
    'rejects margin-driven zero cost before preview for %s',
    (newCost) => {
      expect(() => assertPricingPreviewRowsSafe([{
        pricing_mode: 'margin_driven',
        new_cost: newCost,
        product_name: 'Safety Product',
      }])).toThrow('cost greater than $0 for Safety Product');
    },
  );

  it('preserves zero cost for price-driven review', () => {
    expect(() => assertPricingPreviewRowsSafe([{
      pricing_mode: 'price_driven',
      new_cost: '0.00',
      product_name: 'Price-driven Product',
    }])).not.toThrow();
  });
});

describe('getPricingWorkbookExportRefusalReason', () => {
  const answers = (response: Promise<unknown>) => {
    const abortSignal = vi.fn(() => response);
    mockRpc.mockReturnValueOnce({ abortSignal });
    return abortSignal;
  };
  beforeEach(() => mockRpc.mockReset());

  it('asks for one export by id, with a time limit, and returns the code', async () => {
    const abortSignal = answers(Promise.resolve({ data: 'ALREADY_APPLIED', error: null }));
    await expect(getPricingWorkbookExportRefusalReason('export-1')).resolves.toBe('ALREADY_APPLIED');
    expect(mockRpc).toHaveBeenCalledWith('get_pricing_workbook_export_refusal_reason', { p_export_id: 'export-1' });
    expect(abortSignal).toHaveBeenCalledWith(expect.any(AbortSignal));
  });

  it('throws on an error or on no data (a silent denial)', async () => {
    answers(Promise.resolve({ data: null, error: { message: 'ADMIN_REQUIRED' } }));
    await expect(getPricingWorkbookExportRefusalReason('export-1')).rejects.toMatchObject({ message: 'ADMIN_REQUIRED' });
    answers(Promise.resolve({ data: null, error: null }));
    await expect(getPricingWorkbookExportRefusalReason('export-1')).rejects.toThrow(/returned no data/);
  });

  it('arms no timer when the request cannot even be built', async () => {
    vi.useFakeTimers();
    try {
      mockRpc.mockImplementationOnce(() => { throw new Error('client not ready'); });
      await expect(getPricingWorkbookExportRefusalReason('export-1')).rejects.toThrow('client not ready');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up when the database never answers, so the screen keeps the general message', async () => {
    vi.useFakeTimers();
    try {
      const abortSignal = answers(new Promise(() => undefined));
      const lookup = expect(getPricingWorkbookExportRefusalReason('export-1')).rejects.toMatchObject({ name: 'TimeoutError' });
      const signal = (abortSignal.mock.calls[0] as unknown as [AbortSignal])[0];
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(REFUSAL_REASON_TIMEOUT_MS + 1);
      await lookup;
      // The stalled request itself is cancelled, not just abandoned.
      expect(signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('nearCostProducts', () => {
  const row = (
    productId: string, cost: bigint, t1: bigint, t1Margin: number | null = null,
    pricingMode: 'margin_driven' | 'price_driven' = 'price_driven',
  ) => ({
    sequence: 1, product_id: productId, row_status: 'ready', submitted_row: { product_name: productId },
    effect: { product_name: productId, cost_cents: cost, pricing_changed: true,
      tier1_price_cents: t1, tier2_price_cents: cost * 2n, tier3_price_cents: cost * 2n,
      pricing_mode: pricingMode,
      tier1_margin: t1Margin, tier1_margin_percent: t1Margin == null ? null : String(Number((t1Margin * 100).toFixed(6))) },
  }) as unknown as Parameters<typeof nearCostProducts>[0][number];

  it('flags a margin under 1% as a likely typo (Mason Q2)', () => {
    // As the database prices it: round(0.01 / (1 - 0.005), 2) = 0.01, so 1 cent at 0.5% stays 1 cent.
    expect(nearCostProducts([row('A', 1n, 1n, 0.005, 'margin_driven')])[0].tiers[0].fraction_margin_percent).toBe('0.5');
    expect(nearCostProducts([row('A', 640n, 642n, 0.0035, 'margin_driven')])[0].tiers[0].fraction_margin_percent).toBe('0.35');
    const [priceDriven] = nearCostProducts([row('A', 640n, 642n, 0.0035, 'price_driven')]);
    expect(priceDriven.tiers[0]).toMatchObject({ fraction_margin_percent: '0.35', margin_driven: false });
    expect(nearCostProducts([row('A', 640n, 985n, 0.35)])).toEqual([]);
  });

  it('flags a price exactly 2% over cost and not one cent more', () => {
    expect(nearCostProducts([row('A', 500n, 510n)])).toEqual([
      { product_id: 'A', product_name: 'A', tiers: [{
        tier: 1, price_cents: 510n, cost_cents: 500n, margin_driven: false, fraction_margin_percent: null,
      }] },
    ]);
    expect(nearCostProducts([row('A', 500n, 511n)])).toEqual([]);
    expect(nearCostProducts([row('A', 500n, 499n)])).toEqual([]);
  });

  it('lists a product once even if a sheet repeats it', () => {
    const found = nearCostProducts([row('A', 500n, 505n), row('A', 500n, 510n)]);
    expect(found).toHaveLength(1);
    expect(found[0].tiers).toHaveLength(2);
  });
});

describe('product pricing RPC wrappers', () => {
  beforeEach(() => {
    mockRpc.mockReset();
    mockAssertRpcResult.mockClear();
  });

  it('creates a workbook export with the exact parked-RPC arguments', async () => {
    const response = { export_id: 'export-1', rows: [] };
    mockRpc.mockResolvedValue({ data: response, error: null });

    await expect(createPricingWorkbookExport({
      productIds: ['product-1'],
      performedBy: 'actor-1',
      idempotencyKey: 'export-key',
    })).resolves.toEqual(response);

    expect(mockRpc).toHaveBeenCalledWith('create_pricing_workbook_export', {
      p_product_ids: ['product-1'],
      p_performed_by: 'actor-1',
      p_idempotency_key: 'export-key',
    });
    expect(mockAssertRpcResult).toHaveBeenCalledWith(response, 'create_pricing_workbook_export');
  });

  it('previews direct pricing without an export id or client-side conversions', async () => {
    const response = { change_set_id: 'change-1', apply_allowed: true, rows: [] };
    const rows = [{
      product_id: 'product-1',
      row_version: 7,
      pricing_mode: 'margin_driven' as const,
      new_cost: '125.40',
      tier1_margin_percent: '20',
      tier2_margin_percent: '15.5',
      tier3_margin_percent: '10',
      change_reason: 'Monthly update',
    }];
    mockRpc.mockResolvedValue({ data: response, error: null });

    await expect(previewProductPricingChanges({
      source: 'product_page',
      rows,
      performedBy: 'actor-1',
      idempotencyKey: 'preview-key',
    })).resolves.toEqual({ ...response, warnings: [] });

    expect(mockRpc).toHaveBeenCalledWith('preview_product_cost_basis_changes', {
      p_source: 'product_page',
      p_export_id: undefined,
      p_rows: [{
        ...rows[0],
        basis_type: 'manual_override',
        basis_reason: 'Monthly update',
        basis_source: 'product_page',
        basis_selection: false,
      }],
      p_performed_by: 'actor-1',
      p_idempotency_key: 'preview-key',
    });
  });

  it('normalizes RPC money to exact bigint cents beyond the safe-integer boundary', async () => {
    const exactDollars = '90071992547409.93';
    const response = {
      change_set_id: 'change-unsafe',
      request_fingerprint: 'fingerprint-unsafe',
      source: 'product_page',
      status: 'previewed',
      expires_at: '2026-07-17T23:00:00Z',
      submitted_row_count: 1,
      ready_count: 1,
      unchanged_count: 0,
      conflict_count: 0,
      invalid_count: 0,
      apply_allowed: true,
      rows: [{
        sequence: 1,
        product_id: 'product-1',
        submitted_row: {},
        row_status: 'ready',
        error_code: null,
        effect: {
          product_id: 'product-1',
          cost: exactDollars,
          cost_cents: Number('9007199254740993'),
          tier1_margin_percent: '0',
          tier1_margin: 0,
          tier1_price: exactDollars,
          tier1_price_cents: Number('9007199254740993'),
          tier2_margin_percent: '0',
          tier2_margin: 0,
          tier2_price: exactDollars,
          tier2_price_cents: Number('9007199254740993'),
          tier3_margin_percent: '0',
          tier3_margin: 0,
          tier3_price: exactDollars,
          tier3_price_cents: Number('9007199254740993'),
          tier1_price_per_acre_cents: '9007199254740993',
          tier2_price_per_acre_cents: null,
          tier3_price_per_acre_cents: null,
        },
      }],
    };
    mockRpc.mockResolvedValue({ data: response, error: null });

    const result = await previewProductPricingChanges({
      source: 'product_page',
      rows: [{
        product_id: 'product-1',
        row_version: 7,
        pricing_mode: 'price_driven',
        new_cost: exactDollars,
        tier1_price: exactDollars,
        tier2_price: exactDollars,
        tier3_price: exactDollars,
      }],
      performedBy: 'actor-1',
      idempotencyKey: 'preview-unsafe-key',
    });

    expect(result.rows[0].effect).toMatchObject({
      cost_cents: 9_007_199_254_740_993n,
      tier1_price_cents: 9_007_199_254_740_993n,
      tier1_price_per_acre_cents: 9_007_199_254_740_993n,
    });

    (response.rows[0].effect as Record<string, unknown>).tier1_price_per_acre_cents =
      Number('9007199254740993');
    mockRpc.mockResolvedValue({ data: response, error: null });
    await expect(previewProductPricingChanges({
      source: 'product_page',
      rows: [{
        product_id: 'product-1',
        row_version: 7,
        pricing_mode: 'price_driven',
        new_cost: exactDollars,
        tier1_price: exactDollars,
        tier2_price: exactDollars,
        tier3_price: exactDollars,
      }],
      performedBy: 'actor-1',
      idempotencyKey: 'preview-unsafe-number-key',
    })).rejects.toThrow('unsafe tier 1 per-acre cents');
  });

  it('never calls the preview RPC for margin-driven zero cost', async () => {
    await expect(previewProductPricingChanges({
      source: 'product_page',
      rows: [{
        product_id: 'product-1',
        product_name: 'Safety Product',
        row_version: 7,
        pricing_mode: 'margin_driven',
        new_cost: '0.00',
        tier1_margin_percent: '20',
        tier2_margin_percent: '15',
        tier3_margin_percent: '10',
        change_reason: 'Should be blocked',
      }],
      performedBy: 'actor-1',
      idempotencyKey: 'preview-zero-key',
    })).rejects.toThrow('cost greater than $0 for Safety Product');

    expect(mockRpc).not.toHaveBeenCalled();
  });

  it('passes a worksheet export id and adds manual cost-basis provenance', async () => {
    const response = { change_set_id: 'change-1', status: 'no_changes', rows: [] };
    const rows = [{
      product_id: 'product-1',
      sku: '000123',
      product_name: 'Product A',
      category: 'Herbicide',
      container_size: '2.5',
      unit_size: 'gal',
      inventory_unit: 'gallon',
      identity_fingerprint: 'identity',
      row_token: 'token',
      row_version: '7',
      current_cost: '125.40',
      current_tier1_margin_percent: '20',
      current_tier1_price: '156.75',
      current_tier2_margin_percent: '15',
      current_tier2_price: '147.53',
      current_tier3_margin_percent: '10',
      current_tier3_price: '139.33',
      pricing_mode: '' as const,
      new_cost: '125.40',
      tier1_margin_percent: '20',
      tier1_price: '156.75',
      tier2_margin_percent: '15',
      tier2_price: '147.53',
      tier3_margin_percent: '10',
      tier3_price: '139.33',
      change_reason: '',
      price_source: '',
      has_formula: false,
      formula_cells: [],
    }];
    mockRpc.mockResolvedValue({ data: response, error: null });

    await previewProductPricingChanges({
      source: 'pricing_worksheet',
      exportId: 'export-1',
      rows,
      performedBy: 'actor-1',
      idempotencyKey: 'preview-key',
    });

    expect(mockRpc).toHaveBeenCalledWith('preview_product_cost_basis_changes', {
      p_source: 'pricing_worksheet',
      p_export_id: 'export-1',
      p_rows: [{
        ...rows[0],
        basis_type: 'manual_override',
        basis_reason: 'Pricing worksheet update',
        basis_source: 'pricing_worksheet',
        basis_selection: false,
      }],
      p_performed_by: 'actor-1',
      p_idempotency_key: 'preview-key',
    });
  });

  it('preserves an unchanged null-cost worksheet row for server manifest validation', async () => {
    const response = {
      change_set_id: 'change-null-cost',
      status: 'previewed',
      submitted_row_count: 2,
      ready_count: 1,
      unchanged_count: 1,
      rows: [],
    };
    const changedRow = {
      product_id: 'product-priced',
      sku: 'PRICED',
      product_name: 'Priced Product',
      category: 'Herbicide',
      container_size: '2.5',
      unit_size: 'gal',
      inventory_unit: 'gallon',
      identity_fingerprint: 'priced-identity',
      row_token: 'priced-token',
      row_version: '7',
      current_cost: '100.00',
      current_tier1_margin_percent: '20',
      current_tier1_price: '125.00',
      current_tier2_margin_percent: '15',
      current_tier2_price: '117.65',
      current_tier3_margin_percent: '10',
      current_tier3_price: '111.11',
      pricing_mode: 'margin_driven' as const,
      new_cost: '110.00',
      tier1_margin_percent: '20',
      tier1_price: '',
      tier2_margin_percent: '15',
      tier2_price: '',
      tier3_margin_percent: '10',
      tier3_price: '',
      change_reason: 'Monthly update',
      price_source: 'Helena list Oct 2026',
      has_formula: false,
      formula_cells: [],
    };
    const inertNullCostRow = {
      ...changedRow,
      product_id: 'product-null-cost',
      sku: 'NULL-COST',
      product_name: 'Pricing-free Product',
      identity_fingerprint: 'null-cost-identity',
      row_token: 'null-cost-token',
      row_version: '1',
      current_cost: '',
      current_tier1_margin_percent: '',
      current_tier1_price: '',
      current_tier2_margin_percent: '',
      current_tier2_price: '',
      current_tier3_margin_percent: '',
      current_tier3_price: '',
      pricing_mode: '' as const,
      new_cost: '',
      tier1_margin_percent: '',
      tier1_price: '',
      tier2_margin_percent: '',
      tier2_price: '',
      tier3_margin_percent: '',
      tier3_price: '',
      change_reason: '',
      price_source: '',
    };
    mockRpc.mockResolvedValue({ data: response, error: null });

    await previewProductPricingChanges({
      source: 'pricing_worksheet',
      exportId: 'export-null-cost',
      rows: [changedRow, inertNullCostRow],
      performedBy: 'actor-1',
      idempotencyKey: 'preview-null-cost-key',
    });

    const rpcArgs = mockRpc.mock.calls[0][1];
    expect(rpcArgs.p_rows).toHaveLength(2);
    expect(rpcArgs.p_rows[1]).toMatchObject({
      product_id: 'product-null-cost',
      pricing_mode: '',
      current_cost: '',
      new_cost: '',
      basis_type: 'manual_override',
      basis_source: 'pricing_worksheet',
      basis_selection: false,
    });
  });

  it('applies the approved change set with its exact request fingerprint', async () => {
    const response = {
      change_set_id: 'change-1',
      status: 'applied',
      applied_count: 1,
      rows: [],
      cost_basis_rows: [{
        id: 'basis-1',
        product_id: 'product-1',
        basis_type: 'manual_override',
        cost_cents: '9007199254740993',
        supplier_price_observation_id: null,
        purchase_order_item_id: null,
        selection_source: 'product_page',
        reason: 'Approved cost update',
        selected_at: '2026-07-22T07:00:00Z',
      }],
    };
    mockRpc.mockResolvedValue({ data: response, error: null });

    const result = await applyProductPricingChangeSet({
      changeSetId: 'change-1',
      requestFingerprint: 'request-fingerprint',
      performedBy: 'actor-1',
      idempotencyKey: 'apply-key',
    });
    expect(result).toEqual({
      ...response,
      cost_basis_rows: [{ ...response.cost_basis_rows[0], cost_cents: 9_007_199_254_740_993n }],
    });

    expect(mockRpc).toHaveBeenCalledWith('apply_product_cost_basis_change_set', {
      p_change_set_id: 'change-1',
      p_request_fingerprint: 'request-fingerprint',
      p_performed_by: 'actor-1',
      p_idempotency_key: 'apply-key',
    });
    expect(mockAssertRpcResult).toHaveBeenCalledWith(response, 'apply_product_cost_basis_change_set');
  });

  it('rejects an applied cost-basis row with missing cents', async () => {
    mockRpc.mockResolvedValue({
      data: {
        change_set_id: 'change-1',
        status: 'applied',
        applied_count: 1,
        rows: [],
        cost_basis_rows: [{
          id: 'basis-1',
          product_id: 'product-1',
          basis_type: 'manual_override',
          cost_cents: null,
          supplier_price_observation_id: null,
          purchase_order_item_id: null,
          selection_source: 'product_page',
          reason: 'Approved cost update',
          selected_at: '2026-07-22T07:00:00Z',
        }],
      },
      error: null,
    });

    await expect(applyProductPricingChangeSet({
      changeSetId: 'change-1',
      requestFingerprint: 'request-fingerprint',
      performedBy: 'actor-1',
      idempotencyKey: 'apply-key',
    })).rejects.toThrow('Pricing RPC returned a missing cost basis cents value.');
  });

  it('throws the Supabase error before asserting a result', async () => {
    const error = { code: 'P0001', message: 'ADMIN_REQUIRED' };
    mockRpc.mockResolvedValue({ data: null, error });

    await expect(createPricingWorkbookExport({
      performedBy: 'actor-1',
      idempotencyKey: 'export-key',
    })).rejects.toBe(error);
    expect(mockAssertRpcResult).not.toHaveBeenCalled();
  });

  it('uses assertRpcResult to reject a silent null response', async () => {
    mockRpc.mockResolvedValue({ data: null, error: null });

    await expect(applyProductPricingChangeSet({
      changeSetId: 'change-1',
      requestFingerprint: 'request-fingerprint',
      performedBy: 'actor-1',
      idempotencyKey: 'apply-key',
    })).rejects.toThrow('apply_product_cost_basis_change_set returned no data');
  });
});
