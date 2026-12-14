/**
 * JobDetailRoute — the route element for `jobs/:id`.
 *
 * These tests cover the two defects that the in-component guards cannot reach, because both
 * happen with no race at all: the page was REUSED across records, so whatever it held outside
 * the fields it explicitly resets survived the change of record.
 *
 *   1. CRX-ENTITY-001 — a fully loaded job's values survived onto the blank `/jobs/new` form,
 *      where `save_job` INSERTs. Load a job, click New Job, Save: a brand-new job carrying
 *      another customer's data.
 *   2. CRX-ENTITY-002 — a Complete/Cancel/Transfer confirmation opened on job A stayed open
 *      across a job change, and its onConfirm ran the CURRENT render's handler, so confirming
 *      it acted on job B.
 *
 * They are exercised through JobDetailRoute — the component the router actually renders —
 * rather than through a key a test file added for itself. The last test pins App.tsx's wiring,
 * because the key is now the only thing standing between these two defects and production.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const {
  mockFrom,
  mockRpc,
  mockToast,
  mockNavigate,
  transferIdemState,
  mockTransferResetKey,
} = vi.hoisted(() => {
  const state = { generation: 0 };
  return {
    mockFrom: vi.fn(),
    mockRpc: vi.fn(),
    mockToast: vi.fn(),
    mockNavigate: vi.fn(),
    transferIdemState: state,
    mockTransferResetKey: vi.fn(() => { state.generation += 1; }),
  };
});

const CHAIN_METHODS = ['select', 'insert', 'update', 'upsert', 'delete', 'eq', 'neq',
  'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'is', 'in', 'contains',
  'containedBy', 'range', 'filter', 'not', 'or', 'and', 'match',
  'order', 'limit', 'offset', 'single', 'maybeSingle', 'csv',
  'rollback', 'returns', 'textSearch', 'overlaps', 'abortSignal'];

function buildChainFromPromise(
  promise: Promise<{ data: unknown; error: unknown }>,
): Record<string, unknown> {
  const self: Record<string, unknown> = {};
  const method = (..._args: unknown[]) => self;
  for (const m of CHAIN_METHODS) self[m] = method;
  self.then = promise.then.bind(promise);
  self.catch = promise.catch.bind(promise);
  self.finally = promise.finally.bind(promise);
  return self;
}

function buildChain(result: { data: unknown; error: unknown }): Record<string, unknown> {
  return buildChainFromPromise(Promise.resolve(result));
}

// An ordinary (at-completion) job: these cases predate field sourcing, so its reads stay off here.
vi.mock('../lib/jobSourcedFrom', async (orig) => ({
  ...(await (orig() as Promise<Record<string, unknown>>)),
  FIELD_SOURCED_FROM_DB_READY: false,
}));
vi.mock('../lib/db', async (orig) => {
  const actual = await (orig() as Promise<Record<string, unknown>>);
  return {
    ...actual,
    supabase: { from: mockFrom, rpc: mockRpc, storage: { from: vi.fn() } },
    checkMutationResult: vi.fn(),
    assertRpcResult: vi.fn((d) => d),
    sanitizeError: vi.fn((e: unknown) => (e as Error)?.message || 'Error'),
  };
});
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ profile: { id: 'user-1', role: 'admin', full_name: 'Test Admin' }, role: 'admin' }),
}));
vi.mock('./ui/Toast', () => ({ useToast: () => ({ toast: mockToast }) }));
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return { ...actual, useNavigate: () => mockNavigate };
});
vi.mock('../hooks/useIdempotencyKey', () => ({
  useIdempotencyKey: (operation: string) => (operation === 'transfer_job_to_invoice'
    ? {
        getKey: () => `transfer-key-${transferIdemState.generation}`,
        resetKey: mockTransferResetKey,
      }
    : { getKey: () => 'test-idem-key', resetKey: vi.fn() }),
}));
vi.mock('../hooks/usePageMeta', () => ({ usePageMeta: () => {} }));
vi.mock('../hooks/useUnsavedChanges', () => ({
  useUnsavedChanges: () => ({ state: 'unblocked', reset: vi.fn(), proceed: vi.fn() }),
}));
vi.mock('../lib/sentry', () => ({ Sentry: { captureException: vi.fn(), addBreadcrumb: vi.fn() } }));
vi.mock('../lib/activityLogger', () => ({ logActivity: vi.fn() }));
vi.mock('../lib/criticalAction', () => ({
  runCriticalAction: async ({ action, setLoading }: {
    action: () => Promise<void>; setLoading?: (v: boolean) => void;
  }) => { setLoading?.(true); try { await action(); } finally { setLoading?.(false); } },
}));
vi.mock('../lib/dateUtils', async (orig) => {
  const actual = await (orig() as Promise<Record<string, unknown>>);
  return { ...actual, todayInBusinessTz: () => '2026-08-19' };
});

import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import JobDetailRoute from './JobDetailRoute';
import { Sentry } from '../lib/sentry';

function makeJob(overrides: Record<string, unknown>) {
  return {
    id: 'job-x',
    job_number: 'J-UNSET',
    job_date: '2026-08-19',
    customer_id: 'cust-1',
    applicator_id: null,
    status: 'scheduled',
    customer: { farm_name: 'Farm Alpha' },
    vehicle: null,
    quote: null,
    quote_section: null,
    job_fields: [],
    job_chemicals: [],
    job_field_shares: [],
    applied_info: null,
    ...overrides,
  };
}

const JOB_A = makeJob({
  id: 'job-a',
  job_number: 'J-AAAA-1001',
  job_date: '2026-03-01',
  notes: 'A notes',
  job_fields: [{
    field_id: 'field-1',
    field: { field_name: 'North 40' },
    acres_to_treat: 10,
    planted_acres: 10,
    crop: 'corn',
    strip: '',
    pests: '',
    sort_order: 0,
  }],
});
const JOB_B = makeJob({ id: 'job-b', job_number: 'J-BBBB-2002', job_date: '2026-07-15', notes: 'B notes' });

/** Mounts the ROUTE element, so the key under test is the one the router supplies. */
function mountAt(path: string) {
  const router = createMemoryRouter(
    [{ path: '/jobs/:id', element: <JobDetailRoute /> }],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  return router;
}

beforeEach(() => {
  vi.clearAllMocks();
  transferIdemState.generation = 0;
  mockRpc.mockResolvedValue({ data: null, error: null });
});

describe('JobDetailRoute remounts per record', () => {
  it('does not carry a fully loaded job onto the blank /jobs/new form', async () => {
    // No race: job A is allowed to load COMPLETELY, exactly as it would for an operator
    // reading it, before New Job is opened. The in-component ordering guard cannot help here
    // — nothing was abandoned mid-flight, the install was legitimate and already finished.
    mockFrom.mockImplementation((table: string) => (table === 'jobs'
      ? buildChain({ data: JOB_A, error: null })
      : buildChain({ data: [], error: null })));

    const router = mountAt('/jobs/job-a');
    await screen.findByRole('heading', { name: 'J-AAAA-1001' });
    // Positive control: job A's own date is really installed on the form, so there IS record
    // state here to leak. Without it the assertion below could pass on an empty page.
    await waitFor(() => {
      expect((screen.getByLabelText(/Job Date/) as HTMLInputElement).value).toBe('2026-03-01');
    });

    await act(async () => { await router.navigate('/jobs/new'); });

    await waitFor(() => {
      const jobDate = screen.getByLabelText(/Job Date/) as HTMLInputElement;
      expect(jobDate.value).toBe('2026-08-19');
    });
    expect((screen.getByLabelText(/Job Date/) as HTMLInputElement).value).not.toBe('2026-03-01');
  });

  it('does not leave a Complete confirmation standing over the next job', async () => {
    // The dialog's onConfirm calls handleComplete() from the CURRENT render, which reads the
    // CURRENT id — so a prompt opened on job A and confirmed on job B completes B, deducting
    // inventory and writing an application record against a job nobody asked to complete.
    let jobsCalls = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'jobs') {
        jobsCalls += 1;
        return jobsCalls === 1
          ? buildChain({ data: JOB_A, error: null })
          : buildChain({ data: JOB_B, error: null });
      }
      return buildChain({ data: [], error: null });
    });

    const router = mountAt('/jobs/job-a');
    await screen.findByRole('heading', { name: 'J-AAAA-1001' });

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Complete Job' })); });
    await screen.findByRole('dialog', { name: 'Complete Job' });

    await act(async () => { await router.navigate('/jobs/job-b'); });
    await screen.findByRole('heading', { name: 'J-BBBB-2002' });

    expect(screen.queryByRole('dialog', { name: 'Complete Job' })).toBeNull();
    expect(mockRpc).not.toHaveBeenCalledWith('complete_job', expect.anything());
  });

  it('is the element the router routes jobs/:id through', () => {
    // The key inside JobDetailRoute is now the only thing standing between the two defects
    // above and production. The tests above would keep passing if the route were quietly pointed
    // back at JobDetail, so pin the wiring itself rather than trusting a comment. The route lives
    // in the shared page list, src/appPages.tsx (App.tsx builds the router from it); this reads
    // the source rather than importing it, as before.
    const pages = readFileSync(join(process.cwd(), 'src', 'appPages.tsx'), 'utf8');
    const routeLine = pages.split(/\r?\n/).find((l) => l.includes("path: 'jobs/:id'"));
    expect(routeLine, "src/appPages.tsx has no `jobs/:id` route line").toBeTruthy();
    expect(routeLine).toContain('<JobDetailRoute />');
    expect(routeLine).not.toContain('<JobDetail />');
  });
});

describe('JobDetail transfer intent recovery', () => {
  const completedJob = makeJob({
    id: 'job-transfer',
    job_number: 'J-TRANSFER-3003',
    status: 'completed',
  });

  const confirmTransfer = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Transfer to Invoice' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Transfer to Invoice' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Transfer to Invoice' }));
  };

  it('allows the cutover refusal to retry immediately with the same request key', async () => {
    let jobReads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table !== 'jobs') return buildChain({ data: [], error: null });
      jobReads += 1;
      return buildChain({ data: completedJob, error: null });
    });
    mockRpc.mockImplementation((name: string) => Promise.resolve(
      name === 'transfer_job_to_invoice'
        ? { data: null, error: { code: 'P0001', message: 'TRANSFER_INVOICE_INTENT_CUTOVER_RETRY', details: null, hint: null } }
        : { data: null, error: null },
    ));

    mountAt('/jobs/job-transfer');
    await screen.findByRole('heading', { name: 'J-TRANSFER-3003' });

    await confirmTransfer();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(
      'error',
      'The invoice safety update finished during this transfer. Try Transfer to Invoice again — the app will safely reuse the same request.',
    ));
    expect(mockTransferResetKey).not.toHaveBeenCalled();
    expect(jobReads).toBe(1);

    await confirmTransfer();
    await waitFor(() => {
      const transferCalls = mockRpc.mock.calls.filter(([name]) => name === 'transfer_job_to_invoice');
      expect(transferCalls).toHaveLength(2);
      const firstKey = (transferCalls[0][1] as { p_idempotency_key: string }).p_idempotency_key;
      const secondKey = (transferCalls[1][1] as { p_idempotency_key: string }).p_idempotency_key;
      expect(firstKey).toBeTruthy();
      expect(secondKey).toBe(firstKey);
    });
    expect(mockTransferResetKey).not.toHaveBeenCalled();
  });

  it.each([
    'TRANSFER_INVOICE_RESULT_INVALID',
    'IDEMPOTENCY_RESULT_INVALID',
    'IDEMPOTENCY_RECEIPT_MISSING',
  ])('reconciles the job before allowing a new confirmed request for %s', async (token) => {
    let resolveReconciliation!: (result: { data: unknown; error: unknown }) => void;
    const reconciliation = new Promise<{ data: unknown; error: unknown }>((resolve) => {
      resolveReconciliation = resolve;
    });
    let jobReads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table !== 'jobs') return buildChain({ data: [], error: null });
      jobReads += 1;
      return jobReads === 1
        ? buildChain({ data: completedJob, error: null })
        : buildChainFromPromise(reconciliation);
    });
    let transferAttempts = 0;
    mockRpc.mockImplementation((name: string) => {
      if (name !== 'transfer_job_to_invoice') return Promise.resolve({ data: null, error: null });
      transferAttempts += 1;
      return Promise.resolve(transferAttempts === 1
        ? { data: null, error: { code: 'P0001', message: token, details: null, hint: null } }
        : { data: { job_id: 'job-transfer', invoice_id: 'b1b2c3d4-0000-4000-8000-000000000001', invoice_number: 'INV-1' }, error: null });
    });

    mountAt('/jobs/job-transfer');
    await screen.findByRole('heading', { name: 'J-TRANSFER-3003' });
    await confirmTransfer();

    const recoveryMessage = 'The server could not verify the invoice result. Refresh this job and confirm whether an invoice was created before trying again.';
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', recoveryMessage));
    await waitFor(() => expect(jobReads).toBe(2));
    expect(mockRpc.mock.calls.filter(([name]) => name === 'transfer_job_to_invoice')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Transfer to Invoice' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Transfer to Invoice' }));
    expect(screen.queryByRole('alertdialog', { name: 'Transfer to Invoice' })).toBeNull();
    expect(mockRpc.mock.calls.filter(([name]) => name === 'transfer_job_to_invoice')).toHaveLength(1);

    resolveReconciliation({ data: completedJob, error: null });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Transfer to Invoice' })).not.toBeDisabled());
    expect(mockTransferResetKey).toHaveBeenCalledTimes(1);

    await confirmTransfer();
    await waitFor(() => {
      const transferCalls = mockRpc.mock.calls.filter(([name]) => name === 'transfer_job_to_invoice');
      expect(transferCalls).toHaveLength(2);
      const firstKey = (transferCalls[0][1] as { p_idempotency_key: string }).p_idempotency_key;
      const secondKey = (transferCalls[1][1] as { p_idempotency_key: string }).p_idempotency_key;
      expect(firstKey).toBeTruthy();
      expect(secondKey).not.toBe(firstKey);
    });
    expect(mockTransferResetKey).toHaveBeenCalledTimes(2);
  });

  // Sol, PR #638: a legacy receipt replay is not bound to a job. A successful
  // response for another job (or none) must not navigate or retire the key.
  it.each([
    ['another job', { job_id: 'job-other', invoice_id: 'b1b2c3d4-0000-4000-8000-0000000000ff', invoice_number: 'INV-OTHER' }],
    ['no job', { invoice_id: 'b1b2c3d4-0000-4000-8000-0000000000ff', invoice_number: 'INV-OTHER' }],
    ['this job with no invoice id', { job_id: 'job-transfer', invoice_number: 'INV-1' }],
    ['no data at all', null],
  ])('does not trust a transfer result for %s and reconciles before a new key', async (_label, wrongResult) => {
    let resolveReconciliation!: (result: { data: unknown; error: unknown }) => void;
    const reconciliation = new Promise<{ data: unknown; error: unknown }>((resolve) => {
      resolveReconciliation = resolve;
    });
    let jobReads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table !== 'jobs') return buildChain({ data: [], error: null });
      jobReads += 1;
      return jobReads === 1
        ? buildChain({ data: completedJob, error: null })
        : buildChainFromPromise(reconciliation);
    });
    let transferAttempts = 0;
    mockRpc.mockImplementation((name: string) => {
      if (name !== 'transfer_job_to_invoice') return Promise.resolve({ data: null, error: null });
      transferAttempts += 1;
      return Promise.resolve(transferAttempts === 1
        ? { data: wrongResult, error: null }
        : { data: { job_id: 'job-transfer', invoice_id: 'b1b2c3d4-0000-4000-8000-000000000001', invoice_number: 'INV-1' }, error: null });
    });

    mountAt('/jobs/job-transfer');
    await screen.findByRole('heading', { name: 'J-TRANSFER-3003' });
    await confirmTransfer();

    const recoveryMessage = 'The server could not verify the invoice result. Refresh this job and confirm whether an invoice was created before trying again.';
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', recoveryMessage));
    await waitFor(() => expect(jobReads).toBe(2));
    expect(mockNavigate).not.toHaveBeenCalledWith('/field-invoices/b1b2c3d4-0000-4000-8000-0000000000ff');
    expect(mockNavigate).not.toHaveBeenCalledWith('/field-invoices/undefined');
    expect(mockTransferResetKey).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Transfer to Invoice' })).toBeDisabled();

    resolveReconciliation({ data: completedJob, error: null });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Transfer to Invoice' })).not.toBeDisabled());
    expect(mockTransferResetKey).toHaveBeenCalledTimes(1);

    await confirmTransfer();
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/field-invoices/b1b2c3d4-0000-4000-8000-000000000001'));
    const transferCalls = mockRpc.mock.calls.filter(([name]) => name === 'transfer_job_to_invoice');
    expect(transferCalls).toHaveLength(2);
    const firstKey = (transferCalls[0][1] as { p_idempotency_key: string }).p_idempotency_key;
    const secondKey = (transferCalls[1][1] as { p_idempotency_key: string }).p_idempotency_key;
    expect(secondKey).not.toBe(firstKey);
    expect(mockTransferResetKey).toHaveBeenCalledTimes(2);
  });

  // CodeRabbit, PR #697: an unverifiable transfer result that lands after the operator moved to
  // another job must not raise this job's reconciliation toast over the job now on screen.
  it('stays silent when an unverifiable transfer result lands after navigating away', async () => {
    let resolveTransfer!: (result: { data: unknown; error: unknown }) => void;
    const transfer = new Promise<{ data: unknown; error: unknown }>((resolve) => {
      resolveTransfer = resolve;
    });
    const jobBReads: string[] = [];
    let jobReads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table !== 'jobs') return buildChain({ data: [], error: null });
      jobReads += 1;
      if (jobReads === 1) return buildChain({ data: completedJob, error: null });
      jobBReads.push('jobs');
      return buildChain({ data: JOB_B, error: null });
    });
    mockRpc.mockImplementation((name: string) => (name === 'transfer_job_to_invoice'
      ? transfer
      : Promise.resolve({ data: null, error: null })));

    const router = mountAt('/jobs/job-transfer');
    await screen.findByRole('heading', { name: 'J-TRANSFER-3003' });
    await confirmTransfer();
    await waitFor(() => expect(mockRpc.mock.calls.filter(([name]) => name === 'transfer_job_to_invoice')).toHaveLength(1));

    await act(async () => { await router.navigate('/jobs/job-b'); });
    await screen.findByRole('heading', { name: 'J-BBBB-2002' });
    const jobBReadsBeforeResult = jobBReads.length;

    await act(async () => {
      resolveTransfer({ data: null, error: { code: 'P0001', message: 'TRANSFER_INVOICE_RESULT_INVALID', details: null, hint: null } });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Positive control: the stale handler really reached its catch block.
    await waitFor(() => expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.anything(),
      { extra: { context: 'transfer_job_to_invoice' } },
    ));
    const recoveryMessage = 'The server could not verify the invoice result. Refresh this job and confirm whether an invoice was created before trying again.';
    expect(mockToast).not.toHaveBeenCalledWith('error', recoveryMessage);
    expect(jobBReads.length).toBe(jobBReadsBeforeResult);
    expect(mockTransferResetKey).not.toHaveBeenCalled();
  });

  it('removes the transfer action when reconciliation shows the first attempt already invoiced the job', async () => {
    let resolveReconciliation!: (result: { data: unknown; error: unknown }) => void;
    const reconciliation = new Promise<{ data: unknown; error: unknown }>((resolve) => {
      resolveReconciliation = resolve;
    });
    let jobReads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table !== 'jobs') return buildChain({ data: [], error: null });
      jobReads += 1;
      return jobReads === 1
        ? buildChain({ data: completedJob, error: null })
        : buildChainFromPromise(reconciliation);
    });
    mockRpc.mockImplementation((name: string) => Promise.resolve(
      name === 'transfer_job_to_invoice'
        ? { data: null, error: { code: 'P0001', message: 'TRANSFER_INVOICE_RESULT_INVALID', details: null, hint: null } }
        : { data: null, error: null },
    ));

    mountAt('/jobs/job-transfer');
    await screen.findByRole('heading', { name: 'J-TRANSFER-3003' });
    await confirmTransfer();

    await waitFor(() => expect(jobReads).toBe(2));
    expect(mockTransferResetKey).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Transfer to Invoice' })).toBeDisabled();

    resolveReconciliation({ data: { ...completedJob, status: 'invoiced' }, error: null });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Transfer to Invoice' })).toBeNull());
    expect(mockTransferResetKey).toHaveBeenCalledTimes(1);
    expect(mockRpc.mock.calls.filter(([name]) => name === 'transfer_job_to_invoice')).toHaveLength(1);
  });

  it('keeps transfer blocked when the authoritative reconciliation read fails', async () => {
    let jobReads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table !== 'jobs') return buildChain({ data: [], error: null });
      jobReads += 1;
      return jobReads === 1
        ? buildChain({ data: completedJob, error: null })
        : buildChain({ data: null, error: { code: 'PGRST500', message: 'refresh failed' } });
    });
    mockRpc.mockImplementation((name: string) => Promise.resolve(
      name === 'transfer_job_to_invoice'
        ? { data: null, error: { code: 'P0001', message: 'IDEMPOTENCY_RESULT_INVALID', details: null, hint: null } }
        : { data: null, error: null },
    ));

    mountAt('/jobs/job-transfer');
    await screen.findByRole('heading', { name: 'J-TRANSFER-3003' });
    await confirmTransfer();

    await waitFor(() => expect(jobReads).toBe(2));
    expect(mockNavigate).toHaveBeenCalledWith('/jobs');
    expect(screen.getByRole('button', { name: 'Transfer to Invoice' })).toBeDisabled();
    expect(mockRpc.mock.calls.filter(([name]) => name === 'transfer_job_to_invoice')).toHaveLength(1);
    expect(mockTransferResetKey).not.toHaveBeenCalled();
  });
});
