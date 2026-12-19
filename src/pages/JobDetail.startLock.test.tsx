/**
 * JobDetail: editing pauses while Start saves and reloads the job (#3804). Harness copied from
 * JobDetail.deletedJob.test.tsx.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const { mockFrom, mockRpc, mockToast, mockNavigate, dirty } = vi.hoisted(() => ({
  dirty: { value: false },
  mockFrom: vi.fn(),
  mockRpc: vi.fn(),
  mockToast: vi.fn(),
  mockNavigate: vi.fn(),
}));

const CHAIN_METHODS = ['select', 'insert', 'update', 'upsert', 'delete', 'eq', 'neq',
  'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'is', 'in', 'contains',
  'containedBy', 'range', 'filter', 'not', 'or', 'and', 'match',
  'order', 'limit', 'offset', 'single', 'maybeSingle', 'csv',
  'rollback', 'returns', 'textSearch', 'overlaps', 'abortSignal'];

function chainShell(): Record<string, unknown> {
  const self: Record<string, unknown> = {};
  const method = (..._args: unknown[]) => self;
  for (const m of CHAIN_METHODS) self[m] = method;
  return self;
}

function buildChain(result: { data: unknown; error: unknown }): Record<string, unknown> {
  const self = chainShell();
  const promise = Promise.resolve(result);
  self.then = promise.then.bind(promise);
  self.catch = promise.catch.bind(promise);
  self.finally = promise.finally.bind(promise);
  return self;
}

// The page reads the job's edit version before Save (save_job checks it).
// An ordinary (at-completion) job: these cases predate field sourcing, so its reads stay off here.
vi.mock('../lib/jobSourcedFrom', async (orig) => ({
  ...(await (orig() as Promise<Record<string, unknown>>)),
  FIELD_SOURCED_FROM_DB_READY: false,
}));
vi.mock('../lib/jobStaleEdit', async (orig) => ({
  ...(await (orig() as Promise<Record<string, unknown>>)),
  readJobEditVersion: async () => ({ core: 'v', dispatches: [], rev: 'r' }),
}));
vi.mock('../lib/db', async (orig) => {
  const actual = await (orig() as Promise<Record<string, unknown>>);
  return {
    ...actual,
    supabase: { from: mockFrom, rpc: mockRpc, storage: { from: vi.fn() } },
    supabaseUntyped: { from: mockFrom, rpc: mockRpc },
    checkMutationResult: vi.fn(),
    assertRpcResult: vi.fn((d) => d),
    sanitizeError: vi.fn((e: unknown) => (e as Error)?.message || 'Error'),
  };
});
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ profile: { id: 'user-1', role: 'admin', full_name: 'Test Admin' }, role: 'admin' }),
}));
vi.mock('../components/ui/Toast', () => ({ useToast: () => ({ toast: mockToast }) }));
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return { ...actual, useNavigate: () => mockNavigate };
});
vi.mock('../hooks/useIdempotencyKey', () => ({
  useIdempotencyKey: () => ({ getKey: () => 'test-idem-key', resetKey: vi.fn(), getKeyFor: () => 'test-idem-key', resetKeyFor: vi.fn() }),
}));
vi.mock('../hooks/usePageMeta', () => ({ usePageMeta: () => {} }));
vi.mock('../hooks/useUnsavedChanges', () => ({
  useUnsavedChanges: (isDirty: boolean) => { dirty.value = isDirty; return { state: 'unblocked', reset: vi.fn(), proceed: vi.fn() }; },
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
import JobDetail from './JobDetail';


function makeJob(overrides: Record<string, unknown>) {
  return {
    id: 'job-x',
    job_number: 'J-0001',
    job_date: '2026-08-19',
    customer_id: 'cust-1',
    applicator_id: null,
    status: 'scheduled',
    deleted_at: null,
    notes: 'saved notes',
    loader_tank_capacity: 500,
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

function mountAt(path: string) {
  const router = createMemoryRouter([{ path: '/jobs/:id', element: <JobDetail /> }], { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
}

// jobsCalls counts page loads. The later job is served from the second load on.
let jobsCalls = 0;
function serveJob(job: Record<string, unknown>, later: Record<string, unknown> = job) {
  jobsCalls = 0;
  mockFrom.mockImplementation((table: string) => {
    if (table === 'jobs') {
      jobsCalls += 1;
      return buildChain({ data: jobsCalls === 1 ? job : later, error: null });
    }
    if (table === 'ground_crews') return buildChain({ data: [{ id: 'crew-1', name: 'Crew One' }], error: null });
    return buildChain({ data: [], error: null });
  });
}


beforeEach(() => {
  vi.clearAllMocks();
  mockRpc.mockResolvedValue({ data: null, error: null });
});

describe('JobDetail — editing while Start saves (#3804)', () => {
  it('pauses editing until the started job has reloaded, then lets it resume', async () => {
    serveJob(makeJob({}), makeJob({ status: 'in_progress', notes: 'server notes' }));
    let replyToStart: (v: { data: unknown; error: unknown }) => void = () => {};
    mockRpc.mockImplementation((fn: string) => (fn === 'start_job'
      ? new Promise((resolve) => { replyToStart = resolve; })
      : Promise.resolve({ data: null, error: null })));
    mountAt('/jobs/job-x');
    await screen.findByRole('heading', { name: 'J-0001' });
    const notes = () => screen.getByPlaceholderText('Job notes...') as HTMLTextAreaElement;
    expect(notes().disabled).toBe(false);
    // An open loader worksheet editor keeps its own draft, saved separately from the job.
    fireEvent.click(await screen.findByRole('button', { name: /Save as worksheet/ }));
    const worksheetTank = () => screen.getByLabelText('Tank capacity (gal)') as HTMLInputElement;
    fireEvent.change(worksheetTank(), { target: { value: '777' } });

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Start Job/ })); });
    expect(mockRpc).toHaveBeenCalledWith('start_job', expect.objectContaining({ p_job_id: 'job-x' }));
    // Start is still saving: nothing on the form can be changed, so nothing can be lost.
    expect(notes().disabled).toBe(true);
    expect((screen.getByLabelText('Ground crew') as HTMLSelectElement).disabled).toBe(true);
    // Complete Job waits too: its dialog's weather and notes would be replaced by Start's reload.
    expect((screen.getByRole('button', { name: /Complete Job/ }) as HTMLButtonElement).disabled).toBe(true);
    // ...and the worksheet editor keeps its draft.
    expect(worksheetTank().value).toBe('777');

    await act(async () => { replyToStart({ data: { success: true }, error: null }); });
    await waitFor(() => expect(notes().value).toBe('server notes'));
    expect(mockToast).toHaveBeenCalledWith('success', 'Job started');
    await waitFor(() => expect(notes().disabled).toBe(false));
    expect((screen.getByRole('button', { name: /Complete Job/ }) as HTMLButtonElement).disabled).toBe(false);
    expect(worksheetTank().value).toBe('777');
    fireEvent.change(notes(), { target: { value: 'typed after start' } });
    expect(notes().value).toBe('typed after start');
    expect(dirty.value).toBe(true);
  });

  it('a refused Start unlocks the form', async () => {
    serveJob(makeJob({}));
    mockRpc.mockImplementation((fn: string) => Promise.resolve(fn === 'start_job'
      ? { data: null, error: { code: 'P0001', message: 'Job is not scheduled', details: null, hint: null } }
      : { data: null, error: null }));
    mountAt('/jobs/job-x');
    await screen.findByRole('heading', { name: 'J-0001' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Start Job/ })); });
    expect(mockToast).toHaveBeenCalledWith('error', 'Job is not scheduled');
    const notes = screen.getByPlaceholderText('Job notes...') as HTMLTextAreaElement;
    expect(notes.disabled).toBe(false);
    expect(notes.value).toBe('saved notes');
  });
});
