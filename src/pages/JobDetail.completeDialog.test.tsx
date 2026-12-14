/**
 * JobDetail: the office Complete Job dialog across a lost or slow reply (#3439). Harness copied from
 * JobDetail.deletedJob.test.tsx.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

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

// The job row as the database holds it now; a committed completion moves it on even when its reply is lost.
let dbStatus = 'scheduled';
// An assigned applicator's read of the jobs row returns no row (office-only policy).
let rowHidden = false;
function serveJob(job: Record<string, unknown>) {
  mockFrom.mockImplementation((table: string) => {
    if (table === 'jobs') return buildChain({ data: rowHidden ? null : { ...job, status: dbStatus }, error: null });
    return buildChain({ data: [], error: null });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  dbStatus = 'scheduled';
  rowHidden = false;
  mockRpc.mockResolvedValue({ data: null, error: null });
});

async function openDialog() {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Complete Job/ })); });
  return screen.findByRole('dialog', { name: 'Complete Job' });
}
async function submitAndConfirm(dialog: HTMLElement) {
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: /Complete Job/ })); });
  const confirm = await screen.findByRole('alertdialog');
  await act(async () => { fireEvent.click(within(confirm).getByRole('button', { name: /Complete Job/ })); });
}
const calls = (fn: string) => mockRpc.mock.calls.filter((c) => c[0] === fn);

describe('JobDetail — office Complete Job (#3439)', () => {
  it('after a lost reply, a retry asks the database first and does not run Start again', async () => {
    serveJob(makeJob({ status: 'scheduled' }));
    mockRpc.mockImplementation((fn: string) => {
      if (fn === 'start_job') {
        if (dbStatus !== 'scheduled') return Promise.resolve({ data: null, error: { message: 'Job must be scheduled to start' } });
        dbStatus = 'in_progress';
        return Promise.resolve({ data: { success: true }, error: null });
      }
      if (fn === 'complete_job') {
        // The first completion commits but its reply is lost; the retry replays the saved result.
        const first = dbStatus !== 'completed';
        dbStatus = 'completed';
        return Promise.resolve(first ? { data: null, error: { message: 'Failed to fetch' } } : { data: { record_number: 'AR-7' }, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    });
    mountAt('/jobs/job-x');
    await screen.findByRole('heading', { name: 'J-0001' });
    const dialog = await openDialog();
    await submitAndConfirm(dialog);
    await waitFor(() => expect(calls('complete_job')).toHaveLength(1));
    await submitAndConfirm(await screen.findByRole('dialog', { name: 'Complete Job' }));
    await waitFor(() => expect(calls('complete_job')).toHaveLength(2));
    expect(calls('start_job')).toHaveLength(1);
    expect(mockToast).toHaveBeenCalledWith('success', expect.stringContaining('AR-7'));
  });

  it('when the jobs row cannot be read, a scheduled job still starts before completing (Sol r1)', async () => {
    serveJob(makeJob({ status: 'scheduled' }));
    mockRpc.mockImplementation((fn: string) => Promise.resolve(fn === 'complete_job' ? { data: { record_number: 'AR-8' }, error: null }
      : fn === 'start_job' ? { data: { success: true }, error: null } : { data: null, error: null }));
    mountAt('/jobs/job-x');
    await screen.findByRole('heading', { name: 'J-0001' });
    const dialog = await openDialog();
    rowHidden = true;
    await submitAndConfirm(dialog);
    await waitFor(() => expect(calls('complete_job')).toHaveLength(1));
    expect(calls('start_job')).toHaveLength(1);
  });

  it('while Complete is saving, the form is locked and cannot be closed', async () => {
    dbStatus = 'in_progress';
    serveJob(makeJob({ status: 'in_progress' }));
    let reply!: (value: unknown) => void;
    mockRpc.mockImplementation((fn: string) => (fn === 'complete_job'
      ? new Promise((resolve) => { reply = resolve; })
      : Promise.resolve({ data: null, error: null })));
    mountAt('/jobs/job-x');
    await screen.findByRole('heading', { name: 'J-0001' });
    const dialog = await openDialog();
    await submitAndConfirm(dialog);
    await waitFor(() => expect(calls('complete_job')).toHaveLength(1));
    expect(within(dialog).getByLabelText('Wind Speed (mph)')).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'Complete Job' })).toBeInTheDocument();
    await act(async () => { reply({ data: { record_number: 'AR-8' }, error: null }); });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Complete Job' })).toBeNull());
  });

  it('Cancel keeps the entries, and reopening says so and offers to clear them', async () => {
    dbStatus = 'in_progress';
    serveJob(makeJob({ status: 'in_progress' }));
    mountAt('/jobs/job-x');
    await screen.findByRole('heading', { name: 'J-0001' });
    let dialog = await openDialog();
    expect(within(dialog).queryByText(/entries from your last try/)).toBeNull();
    fireEvent.change(within(dialog).getByLabelText('Wind Speed (mph)'), { target: { value: '7' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    dialog = await openDialog();
    expect(within(dialog).getByText(/entries from your last try/)).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Wind Speed (mph)')).toHaveValue(7);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear entries' }));
    expect(within(dialog).getByLabelText('Wind Speed (mph)')).toHaveValue(null);
    expect(within(dialog).queryByText(/entries from your last try/)).toBeNull();
  });
});
