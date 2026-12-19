import { describe, expect, it, vi } from 'vitest';

const { mockFrom, mockRpc } = vi.hoisted(() => ({ mockFrom: vi.fn(), mockRpc: vi.fn() }));
vi.mock('./db', () => ({
  supabaseUntyped: { from: mockFrom, rpc: mockRpc },
  assertRpcResult: <T>(data: unknown): T => {
    if (data === null || data === undefined) throw new Error('RPC returned no data');
    return data as T;
  },
}));

import {
  legacyCustomerSuppliedLocked,
  BATCH_APP_RECORD_LOAD_UNKNOWN_WARNING,
  BATCH_APP_RECORD_NO_LOAD_WARNING,
  batchAppRecordLoadWarning,
  FIELD_SOURCED_FROM_DB_READY,
  TODO_CONFIRM_BATCH_CHEMICAL_SOURCE_INVALID_PREFIX,
  BATCH_JOB_MUST_BE_BORN_OPEN_PREFIX,
  FIELD_BATCH_STOCK_SETTING_KEY,
  FIELD_PLAN_FIELD_HAS_WORK_PREFIX,
  jobSaveErrorMessage,
  jobSourceVendorLabel,
  customerSuppliedFromSourceVendor,
  loadActiveJobSourceVendors,
  jobStockPathForSourcing,
  jobSupportsVendorSourcing,
  loadFieldVendorNames,
  loadNewJobStockPath,
  loadJobChemicalSources,
  loadCrewJobStockPath,
  loadJobStockPath,
  sourceReadBlocksJobSave,
} from './jobSourcedFrom';

function resultChain(result: { data: unknown; error: unknown }) {
  const chain: Record<string, unknown> = {};
  const method = () => chain;
  for (const name of ['select', 'eq', 'in', 'limit', 'maybeSingle']) chain[name] = method;
  const promise = Promise.resolve(result);
  chain.then = promise.then.bind(promise);
  chain.catch = promise.catch.bind(promise);
  return chain;
}

describe('job sourced-from readiness', () => {
  it('is on now that the 2.1 database (20270413210000) is in staging', () => {
    expect(FIELD_SOURCED_FROM_DB_READY).toBe(true);
  });

  it('keeps batch, at-completion, and unknown paths distinct', () => {
    const unavailable = { available: false, path: null } as const;
    const batchPath = { available: true, path: 'batch' } as const;
    const atCompletionPath = { available: true, path: 'at_completion' } as const;
    expect(jobStockPathForSourcing(null, unavailable, batchPath)).toBe(batchPath);
    expect(jobStockPathForSourcing(null, unavailable, atCompletionPath)).toBe(atCompletionPath);
    expect(jobStockPathForSourcing(null, unavailable, unavailable)).toBe(unavailable);
    expect(jobStockPathForSourcing('job-1', unavailable, batchPath)).toBe(unavailable);
    expect(TODO_CONFIRM_BATCH_CHEMICAL_SOURCE_INVALID_PREFIX).toBe('BATCH_CHEMICAL_SOURCE_INVALID');
    expect(BATCH_JOB_MUST_BE_BORN_OPEN_PREFIX).toBe('BATCH_JOB_MUST_BE_BORN_OPEN');
    expect(FIELD_BATCH_STOCK_SETTING_KEY).toBe('field_batch_stock_enabled');

    const newJobPath = jobStockPathForSourcing(null, unavailable, batchPath);
    expect(jobSupportsVendorSourcing(true, true, newJobPath)).toBe(true);
    expect(jobSupportsVendorSourcing(false, true, newJobPath)).toBe(false);
  });

  it('the vendor picked decides customer supplied: only "Customer" is (Mason, 2026-12-02)', () => {
    const vendors = [
      { id: 'customer', name: 'Customer', isCustomerSource: true },
      { id: 'partner', name: 'Spray Partner', isCustomerSource: false },
      { id: 'legacy', name: 'No flag read' },
    ];
    expect(customerSuppliedFromSourceVendor('customer', vendors)).toBe(true);
    expect(customerSuppliedFromSourceVendor('partner', vendors)).toBe(false);
    expect(customerSuppliedFromSourceVendor('legacy', vendors)).toBeNull();
    expect(customerSuppliedFromSourceVendor(null, vendors)).toBe(false);
    expect(customerSuppliedFromSourceVendor(undefined, vendors)).toBe(false);
    expect(customerSuppliedFromSourceVendor('unknown', vendors)).toBeNull();
  });

  it('reads the Customer marker with the vendor lists', async () => {
    mockFrom.mockImplementation(() => {
      const chain = resultChain({ data: [
        { id: 'customer', name: 'Customer', is_customer_source: true },
        { id: 'partner', name: 'Spray Partner', is_customer_source: false },
      ], error: null, count: 2 } as never);
      chain.is = () => chain;
      chain.order = () => chain;
      chain.range = () => chain;
      return chain;
    });
    const read = await loadActiveJobSourceVendors();
    expect(read.available).toBe(true);
    expect(read.vendors).toEqual([
      { id: 'customer', name: 'Customer', isCustomerSource: true },
      { id: 'partner', name: 'Spray Partner', isCustomerSource: false },
    ]);
  });

  it('supports vendor sourcing only for an office batch job with a known stock path', () => {
    expect(jobSupportsVendorSourcing(true, true, { available: true, path: 'batch' })).toBe(true);
    expect(jobSupportsVendorSourcing(true, true, { available: true, path: 'at_completion' })).toBe(false);
    expect(jobSupportsVendorSourcing(true, true, { available: false, path: null })).toBe(false);
    expect(jobSupportsVendorSourcing(false, true, { available: true, path: 'batch' })).toBe(false);
    expect(jobSupportsVendorSourcing(true, false, { available: true, path: 'batch' })).toBe(false);
  });

  it('blocks an existing job with vendor lines when its stock path could not be read', () => {
    expect(sourceReadBlocksJobSave(true, true, {
      isNew: false,
      chemicalSourcesAvailable: true,
      stockPath: { available: false, path: null },
      vendorListAvailable: true,
      hasSourceVendorLine: true,
    })).toBe(true);
  });

  it('lets a batch job without vendor lines save when only the vendor list failed', () => {
    expect(sourceReadBlocksJobSave(true, true, {
      isNew: false,
      chemicalSourcesAvailable: true,
      stockPath: { available: true, path: 'batch' },
      vendorListAvailable: false,
      hasSourceVendorLine: false,
    })).toBe(false);
  });

  it('blocks save when office source data could not be read, but leaves disabled/crew paths alone', () => {
    expect(sourceReadBlocksJobSave(true, true, {
      isNew: false,
      chemicalSourcesAvailable: false,
      stockPath: { available: true, path: 'batch' },
      vendorListAvailable: false,
      hasSourceVendorLine: true,
    })).toBe(true);
    expect(sourceReadBlocksJobSave(true, true, {
      isNew: false,
      chemicalSourcesAvailable: true,
      stockPath: { available: true, path: 'batch' },
      vendorListAvailable: true,
      hasSourceVendorLine: true,
    })).toBe(false);
    expect(sourceReadBlocksJobSave(true, true, {
      isNew: false,
      chemicalSourcesAvailable: true,
      stockPath: { available: true, path: 'batch' },
      vendorListAvailable: false,
      hasSourceVendorLine: true,
    })).toBe(true);
    expect(sourceReadBlocksJobSave(true, true, {
      isNew: false,
      chemicalSourcesAvailable: false,
      stockPath: { available: true, path: 'at_completion' },
      vendorListAvailable: false,
      hasSourceVendorLine: true,
    })).toBe(false);
    // Existing job, path unknown, saved sources unread: saving would send null vendors.
    expect(sourceReadBlocksJobSave(true, true, {
      isNew: false,
      chemicalSourcesAvailable: false,
      stockPath: { available: false, path: null },
      vendorListAvailable: false,
      hasSourceVendorLine: true,
    })).toBe(true);
    // Lane A R1: an all-CRX existing job with an unknown path is blocked too (it may be a batch job).
    expect(sourceReadBlocksJobSave(true, true, {
      isNew: false,
      chemicalSourcesAvailable: true,
      stockPath: { available: false, path: null },
      vendorListAvailable: true,
      hasSourceVendorLine: false,
    })).toBe(true);
    expect(sourceReadBlocksJobSave(true, true, {
      isNew: true,
      chemicalSourcesAvailable: false,
      stockPath: { available: false, path: null },
      vendorListAvailable: false,
      hasSourceVendorLine: true,
    })).toBe(true);
    expect(sourceReadBlocksJobSave(false, true, {
      isNew: true,
      chemicalSourcesAvailable: false,
      stockPath: { available: false, path: null },
      vendorListAvailable: false,
      hasSourceVendorLine: true,
    })).toBe(false);
    expect(sourceReadBlocksJobSave(true, false, {
      isNew: true,
      chemicalSourcesAvailable: false,
      stockPath: { available: false, path: null },
      vendorListAvailable: false,
      hasSourceVendorLine: true,
    })).toBe(false);
  });

  it('reports an unavailable stock path when the column read fails', async () => {
    mockFrom.mockReturnValue(resultChain({ data: null, error: { message: 'column stock_path does not exist' } }));
    await expect(loadJobStockPath('job-1')).resolves.toEqual({ available: false, path: null });
  });

  // 20270429110000 (Sol on 7d327107f): crew cannot read jobs.stock_path; get_field_job_work's access check tells the paths apart.
  it('reads a crew member\'s stock path from get_field_job_work and leaves any other answer unknown', async () => {
    mockRpc.mockResolvedValueOnce({ data: { job_id: 'job-1' }, error: null });
    await expect(loadCrewJobStockPath('job-1')).resolves.toEqual({ available: true, path: 'batch' });
    expect(mockRpc).toHaveBeenLastCalledWith('get_field_job_work', { p_job_id: 'job-1' });
    mockRpc.mockResolvedValueOnce({ data: null, error: { message: 'FIELD_WORK_BATCH_ONLY: Work entries are only available for batch jobs.' } });
    await expect(loadCrewJobStockPath('job-1')).resolves.toEqual({ available: true, path: 'at_completion' });
    mockRpc.mockResolvedValueOnce({ data: null, error: { message: 'FIELD_WORK_SCOPE: You do not have access to this job.' } });
    await expect(loadCrewJobStockPath('job-1')).resolves.toEqual({ available: true, path: 'batch' });
    mockRpc.mockResolvedValueOnce({ data: null, error: { message: 'FIELD_WORK_JOB_NOT_FOUND: This job is unavailable.' } });
    await expect(loadCrewJobStockPath('job-1')).resolves.toEqual({ available: false, path: null });
    mockRpc.mockRejectedValueOnce(new Error('network'));
    await expect(loadCrewJobStockPath('job-1')).resolves.toEqual({ available: false, path: null });
  });

  it('loads a new job stock path through the no-argument reader and rejects unknown results', async () => {
    mockRpc.mockResolvedValueOnce({ data: 'batch', error: null });
    await expect(loadNewJobStockPath()).resolves.toEqual({ available: true, path: 'batch' });
    expect(mockRpc).toHaveBeenLastCalledWith('get_new_job_stock_path');

    mockRpc.mockResolvedValueOnce({ data: 'at_completion', error: null });
    await expect(loadNewJobStockPath()).resolves.toEqual({ available: true, path: 'at_completion' });

    mockRpc.mockResolvedValueOnce({ data: 'unknown', error: null });
    await expect(loadNewJobStockPath()).resolves.toEqual({ available: false, path: null });
    mockRpc.mockResolvedValueOnce({ data: null, error: null });
    await expect(loadNewJobStockPath()).resolves.toEqual({ available: false, path: null });
    mockRpc.mockResolvedValueOnce({ data: null, error: { message: 'read failed' } });
    await expect(loadNewJobStockPath()).resolves.toEqual({ available: false, path: null });
  });

  it('reports chemical source data unavailable when the new column is missing', async () => {
    mockFrom.mockReturnValue(resultChain({ data: null, error: { message: 'column source_vendor_id does not exist' } }));
    await expect(loadJobChemicalSources('job-1')).resolves.toEqual({ available: false, sourcesByChemicalId: {} });
  });

  it('loads source IDs for existing lines and keeps null distinct from an unavailable read', async () => {
    mockFrom.mockReturnValue(resultChain({
      data: [
        { id: 'chemical-1', source_vendor_id: 'vendor-1' },
        { id: 'chemical-2', source_vendor_id: null },
      ],
      error: null,
    }));
    await expect(loadJobChemicalSources('job-1')).resolves.toEqual({
      available: true,
      sourcesByChemicalId: { 'chemical-1': 'vendor-1', 'chemical-2': null },
    });
  });

  it('resolves saved and archived vendor names in one deduped RPC read', async () => {
    mockRpc.mockResolvedValue({ data: [
      { id: 'vendor-1', name: 'Old Supplier', archived: true },
      { id: 'vendor-2', name: 'Current Supplier', archived: false },
    ], error: null });
    const read = await loadFieldVendorNames(['vendor-1', 'vendor-2', 'vendor-1', null]);
    expect(read).toEqual({ available: true, vendors: [
      { id: 'vendor-1', name: 'Old Supplier', archived: true },
      { id: 'vendor-2', name: 'Current Supplier', archived: false },
    ] });
    expect(mockRpc).toHaveBeenLastCalledWith('get_field_vendor_names', { p_vendor_ids: ['vendor-1', 'vendor-2'] });
    expect(jobSourceVendorLabel(read.vendors[0])).toBe('Old Supplier (archived)');
  });

  it('treats a failed vendor-name lookup as unavailable for the label', async () => {
    mockRpc.mockResolvedValue({ data: null, error: { message: 'RPC denied' } });
    await expect(loadFieldVendorNames(['vendor-1'])).resolves.toEqual({ available: false, vendors: [] });
  });

  it('treats a successful RPC that omits a linked vendor as unavailable', async () => {
    mockRpc.mockResolvedValue({ data: [], error: null });
    await expect(loadFieldVendorNames(['vendor-1'])).resolves.toEqual({ available: false, vendors: [] });
  });

  it('maps the DB 2.2 recorded-work save refusal to the field-plan message', () => {
    expect(FIELD_PLAN_FIELD_HAS_WORK_PREFIX).toBe('FIELD_PLAN_FIELD_HAS_WORK');
    expect(jobSaveErrorMessage({ message: 'FIELD_PLAN_FIELD_HAS_WORK: plan field has recorded spraying' }))
      .toBe("Spraying is already recorded on this field, so it can't be taken off the job yet. Remove that pass in field review first.");
    expect(jobSaveErrorMessage({ message: 'OTHER_SAVE_ERROR: keep the normal error' })).toBeNull();
    expect(jobSaveErrorMessage({ message: 'CHEM_COST_SUPPLIER_CONFLICT: an admin must enter the cost', details: 'Test product (gal)' }))
      .toContain('Check Test product (gal). An admin must enter the cost');
    expect(jobSaveErrorMessage({ message: 'JOB_UNIT_UNCONVERTIBLE', details: 'Dry herbicide' }))
      .toContain('converts to the product’s stock unit. Check Dry herbicide. Change the line');
  });
});

describe('batch application-record load warning (Mason 2026-11-30, Sol r4)', () => {
  function byTable(jobs: { data: unknown; error: unknown }, loads?: { data: unknown; error: unknown }) {
    mockFrom.mockImplementation((table: string) => resultChain(table === 'jobs' ? jobs : loads ?? { data: [], error: null }));
  }

  it('warns when a batch job has no confirmed load yet', async () => {
    byTable({ data: { stock_path: 'batch' }, error: null }, { data: [], error: null });
    await expect(batchAppRecordLoadWarning('job-1')).resolves.toBe(BATCH_APP_RECORD_NO_LOAD_WARNING);
  });

  it('says nothing once a load exists, for at-completion jobs, or with no linked job', async () => {
    byTable({ data: { stock_path: 'batch' }, error: null }, { data: [{ load_id: 'load-1' }], error: null });
    await expect(batchAppRecordLoadWarning('job-1')).resolves.toBeNull();
    byTable({ data: { stock_path: 'at_completion' }, error: null });
    await expect(batchAppRecordLoadWarning('job-1')).resolves.toBeNull();
    await expect(batchAppRecordLoadWarning(null)).resolves.toBeNull();
  });

  it('warns softly when the stock path or the load read fails', async () => {
    byTable({ data: null, error: { message: 'timeout' } });
    await expect(batchAppRecordLoadWarning('job-1')).resolves.toBe(BATCH_APP_RECORD_LOAD_UNKNOWN_WARNING);
    byTable({ data: { stock_path: 'batch' }, error: null }, { data: null, error: { message: 'boom' } });
    await expect(batchAppRecordLoadWarning('job-1')).resolves.toBe(BATCH_APP_RECORD_LOAD_UNKNOWN_WARNING);
  });
});

describe('legacyCustomerSuppliedLocked (lane A Sol MED)', () => {
  it('locks the tick on an unknown or batch office path and frees it on at_completion, for crews, or with the feature off', () => {
    expect(legacyCustomerSuppliedLocked(true, true, { available: false, path: null })).toBe(true);
    expect(legacyCustomerSuppliedLocked(true, true, { available: true, path: 'batch' })).toBe(true);
    expect(legacyCustomerSuppliedLocked(true, true, { available: true, path: 'at_completion' })).toBe(false);
    expect(legacyCustomerSuppliedLocked(true, false, { available: false, path: null })).toBe(false);
    expect(legacyCustomerSuppliedLocked(false, true, { available: false, path: null })).toBe(false);
  });
});
