/**
 * Dispatched List: a slower, older load never replaces the current assignee's rows (#3542),
 * and a reassign whose reply was lost can be finished after a reload with the same key (#3543).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import DispatchBoard from './DispatchBoard';

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ profile: { id: 'admin-1', full_name: 'Test Admin', role: 'admin' }, session: { user: { id: 'admin-1' } } }),
}));
vi.mock('../hooks/usePageMeta', () => ({ usePageMeta: vi.fn() }));
const { stableToast } = vi.hoisted(() => ({ stableToast: { toast: vi.fn() } }));
vi.mock('../components/ui/Toast', () => ({ useToast: () => stableToast }));
vi.mock('../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));
vi.mock('../components/map/CRXMap', () => ({ default: () => <div /> }));
vi.mock('../components/map/FieldBoundaryLayer', () => ({ default: () => <div /> }));

const h = vi.hoisted(() => {
  const row = (id: string, field: string, applicatorId: string, name: string) => ({
    dispatch_id: `d-${id}`, job_field_id: `jf-${id}`, job_id: `job-${id}`, job_number: `JOB-${id}`,
    job_status: 'scheduled', job_date: '2026-12-13', field_id: `f-${id}`, dispatch_status: 'dispatched',
    assignee_kind: 'applicator', applicator_id: applicatorId, crew_id: null, assignee_name: name,
    field_name: field, customer_name: 'Invented Farm', location_acres: 10, job_applied_acres: 0, job_total_acres: 10,
  });
  return {
    row,
    APPLICATORS: [
      { id: 'app-bob', full_name: 'Bob Applicator', role: 'applicator', is_active: true },
      { id: 'app-amy', full_name: 'Amy Applicator', role: 'applicator', is_active: true },
    ],
    // get_dispatched_list handler, swapped per test. Returns a promise of { data, error }.
    listHandler: { fn: (_args: Record<string, unknown>) => Promise.resolve({ data: [] as unknown[], error: null }) },
    boardHandler: { fn: (_args: Record<string, unknown>) => Promise.resolve({ data: [] as unknown[], error: null }) },
    dispatchCalls: [] as Record<string, unknown>[],
    dispatchHandler: { fn: (_args: Record<string, unknown>) => Promise.resolve({ data: { dispatched: 1 } as unknown, error: null as unknown }) },
  };
});

vi.mock('../lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/db')>();
  const makeChain = (data: unknown[]) => {
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'is', 'eq', 'in', 'gte', 'lte', 'or', 'order', 'limit']) chain[m] = () => chain;
    chain.range = (from: number) => Promise.resolve({ data: from === 0 ? data : [], error: null });
    chain.then = (resolve: (v: unknown) => unknown) => resolve({ data, error: null, count: null });
    return chain;
  };
  const rpc = (name: string, args: Record<string, unknown>) => {
    if (name === 'get_dispatched_list') {
      return { range: (from: number) => (from === 0 ? h.listHandler.fn(args) : Promise.resolve({ data: [], error: null })) };
    }
    if (name === 'get_dispatch_board_jobs') return h.boardHandler.fn(args);
    if (name === 'dispatch_location_with_notices') {
      h.dispatchCalls.push(args);
      return h.dispatchHandler.fn(args);
    }
    return Promise.resolve({ data: [], error: null });
  };
  return {
    ...actual,
    supabase: { from: (t: string) => makeChain(t === 'profile_public_view' ? h.APPLICATORS : t === 'ground_crews' ? [{ id: 'crew-1', name: 'Crew One' }] : []), rpc },
    supabaseUntyped: { rpc: () => Promise.resolve({ data: [], error: null }) },
    assertRpcResult: (data: unknown) => data,
  };
});

function renderList() {
  const utils = render(<MemoryRouter initialEntries={['/dispatch']}><DispatchBoard /></MemoryRouter>);
  fireEvent.click(screen.getByText('View Dispatched List'));
  return utils;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('Dispatched List', () => {
  beforeEach(() => {
    sessionStorage.clear();
    h.dispatchCalls.length = 0;
    stableToast.toast.mockClear();
    h.dispatchHandler.fn = () => Promise.resolve({ data: { dispatched: 1 }, error: null });
  });

  it('keeps the newer applicator jobs when an older, slower load finishes last (#3542)', async () => {
    const job = (n: string, applicatorId: string) => ({
      id: `job-${n}`, job_number: n, status: 'scheduled', total_acres: 10, applied_acres: 0,
      applicator_id: applicatorId, recipe_id: null, job_date: '2026-12-13', customer: { farm_name: 'Invented Farm' },
      job_fields: [], _dispatches: [], _total_count: 1,
    });
    const bobSlow = deferred<{ data: unknown[]; error: null }>();
    h.boardHandler.fn = (args) => (args.p_applicator_id === 'app-bob'
      ? bobSlow.promise
      : Promise.resolve({ data: [job('AMY-JOB', 'app-amy')], error: null }));
    render(<MemoryRouter initialEntries={['/dispatch']}><DispatchBoard /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Open dispatch filters' }));
    const dialog = screen.getByRole('dialog', { name: 'More search options' });
    const applicator = await within(dialog).findByRole('combobox', { name: /Applicator/ });
    await within(applicator).findByRole('option', { name: 'Amy Applicator' });
    fireEvent.change(applicator, { target: { value: 'app-bob' } });
    fireEvent.change(applicator, { target: { value: 'app-amy' } });
    expect(await screen.findAllByText('AMY-JOB')).not.toHaveLength(0);
    // Bob's older request now finishes: it must not replace Amy's jobs or the loading state.
    bobSlow.resolve({ data: [job('BOB-JOB', 'app-bob')], error: null });
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getAllByText('AMY-JOB')).not.toHaveLength(0);
    expect(screen.queryByText('BOB-JOB')).not.toBeInTheDocument();
  });

  async function loseReplyOnReassign(card: () => HTMLElement) {
    fireEvent.click(await screen.findByRole('button', { name: /Reassign/ }));
    fireEvent.change(within(card()).getAllByRole('combobox').at(-1)!, { target: { value: 'applicator:app-amy' } });
    fireEvent.click(within(card()).getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(h.dispatchCalls).toHaveLength(1));
  }
  const northCard = () => screen.getByText('North 80').closest('div.rounded-xl') as HTMLElement;

  it('after a reload, a lost-reply reassign the list already shows is reported saved, not re-sent (#3543)', async () => {
    let committed = false;
    h.listHandler.fn = () => Promise.resolve({
      data: [committed ? h.row('1', 'North 80', 'app-amy', 'Amy Applicator') : h.row('1', 'North 80', 'app-bob', 'Bob Applicator')],
      error: null,
    });
    h.dispatchHandler.fn = () => { committed = true; return Promise.reject(new TypeError('Failed to fetch')); };
    const first = renderList();
    await loseReplyOnReassign(northCard);
    expect(await screen.findByText(/may not have finished/)).toBeInTheDocument();
    first.unmount();
    renderList();
    await waitFor(() => expect(stableToast.toast).toHaveBeenCalledWith('info', 'Your earlier reassignment was saved.'));
    expect(screen.queryByText(/may not have finished/)).not.toBeInTheDocument();
    expect(h.dispatchCalls).toHaveLength(1);
    expect(sessionStorage.length).toBe(0);
  });

  it('after a reload, an unconfirmed lost-reply reassign is finished with the same key, once (#3543)', async () => {
    h.listHandler.fn = () => Promise.resolve({ data: [h.row('1', 'North 80', 'app-bob', 'Bob Applicator')], error: null });
    h.dispatchHandler.fn = () => Promise.reject(new TypeError('Failed to fetch'));
    const first = renderList();
    await loseReplyOnReassign(northCard);
    const firstKey = h.dispatchCalls[0].p_idempotency_key;
    first.unmount();
    renderList();
    expect(await screen.findByText(/reassignment of North 80 to Amy Applicator may not have finished/)).toBeInTheDocument();
    h.dispatchHandler.fn = () => Promise.resolve({ data: { dispatched: 1 }, error: null });
    fireEvent.click(screen.getByRole('button', { name: /Finish it/ }));
    await waitFor(() => expect(h.dispatchCalls).toHaveLength(2));
    expect(h.dispatchCalls[1].p_idempotency_key).toBe(firstKey);
    expect(h.dispatchCalls[1].p_assignments).toEqual(h.dispatchCalls[0].p_assignments);
    await waitFor(() => expect(screen.queryByText(/may not have finished/)).not.toBeInTheDocument());
    expect(sessionStorage.length).toBe(0);
  });

  it('finishing a kept reassign after someone else changed the location says so, not "Reassigned" (#3543)', async () => {
    const crewRow = { ...h.row('1', 'North 80', 'app-bob', 'Crew One'), applicator_id: null, crew_id: 'crew-1', assignee_kind: 'crew' };
    let changedByOther = false;
    h.listHandler.fn = () => Promise.resolve({
      data: [changedByOther ? crewRow : h.row('1', 'North 80', 'app-bob', 'Bob Applicator')], error: null,
    });
    h.dispatchHandler.fn = () => Promise.reject(new TypeError('Failed to fetch'));
    const first = renderList();
    await loseReplyOnReassign(northCard);
    first.unmount();
    changedByOther = true; // another dispatcher moved North 80 to the crew
    renderList();
    expect(await screen.findByText(/reassignment of North 80 to Amy Applicator may not have finished/)).toBeInTheDocument();
    h.dispatchHandler.fn = () => Promise.resolve({ data: { dispatched: 1 }, error: null }); // the saved receipt replays
    fireEvent.click(screen.getByRole('button', { name: /Finish it/ }));
    await waitFor(() => expect(stableToast.toast).toHaveBeenCalledWith('info', expect.stringMatching(/North 80 was saved earlier, but it has been changed since/)));
    expect(stableToast.toast).not.toHaveBeenCalledWith('success', expect.stringMatching(/Reassigned/));
  });

  it('an unfinished reassign on one location blocks a new one elsewhere until finished or dismissed (#3543)', async () => {
    h.listHandler.fn = () => Promise.resolve({
      data: [h.row('1', 'North 80', 'app-bob', 'Bob Applicator'), h.row('2', 'South 40', 'app-bob', 'Bob Applicator')],
      error: null,
    });
    h.dispatchHandler.fn = () => Promise.reject(new TypeError('Failed to fetch'));
    renderList();
    fireEvent.click((await screen.findAllByRole('button', { name: /Reassign/ }))[0]);
    fireEvent.change(within(northCard()).getAllByRole('combobox').at(-1)!, { target: { value: 'applicator:app-amy' } });
    fireEvent.click(within(northCard()).getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(h.dispatchCalls).toHaveLength(1));
    const south = () => screen.getByText('South 40').closest('div.rounded-xl') as HTMLElement;
    fireEvent.click(within(south()).getByRole('button', { name: /Reassign/ }));
    fireEvent.change(within(south()).getAllByRole('combobox').at(-1)!, { target: { value: 'applicator:app-amy' } });
    fireEvent.click(within(south()).getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(stableToast.toast).toHaveBeenCalledWith('error', 'Finish or dismiss the unfinished reassignment of North 80 first.'));
    expect(h.dispatchCalls).toHaveLength(1);
    expect(screen.getByText(/North 80 to Amy Applicator may not have finished/)).toBeInTheDocument();
  });

  it('a different assignee for the same location waits until the lost one is dismissed, then gets its own key (#3689)', async () => {
    h.listHandler.fn = () => Promise.resolve({ data: [h.row('1', 'North 80', 'app-bob', 'Bob Applicator')], error: null });
    h.dispatchHandler.fn = () => Promise.reject(new TypeError('Failed to fetch'));
    renderList();
    fireEvent.click(await screen.findByRole('button', { name: /Reassign/ }));
    const card = screen.getByText('North 80').closest('div.rounded-xl') as HTMLElement;
    const pick = within(card).getAllByRole('combobox').at(-1)!;
    fireEvent.change(pick, { target: { value: 'applicator:app-amy' } });
    fireEvent.click(within(card).getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(h.dispatchCalls).toHaveLength(1));
    expect(await screen.findByText(/may not have finished/)).toBeInTheDocument();
    // The office deliberately sends the location to a crew instead.
    h.dispatchHandler.fn = () => Promise.resolve({ data: { dispatched: 1 }, error: null });
    fireEvent.change(pick, { target: { value: 'crew:crew-1' } });
    fireEvent.click(within(card).getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(stableToast.toast).toHaveBeenCalledWith('error', 'Finish or dismiss the unfinished reassignment of North 80 first.'));
    expect(h.dispatchCalls).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /Dismiss/ }));
    fireEvent.click(within(card).getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(h.dispatchCalls).toHaveLength(2));
    expect(h.dispatchCalls[1].p_idempotency_key).not.toBe(h.dispatchCalls[0].p_idempotency_key);
    await waitFor(() => expect(screen.queryByText(/may not have finished/)).not.toBeInTheDocument());
    expect(sessionStorage.length).toBe(0);
  });

  it('replacing a kept reassign too old to finish says so (#3689)', async () => {
    sessionStorage.setItem('crx:pending-retry:dispatch-reassign:admin-1', JSON.stringify({
      key: 'old-key', sentAt: Date.now() - 25 * 60 * 60 * 1000,
      request: { actorId: 'admin-1', jobFieldId: 'jf-2', fieldName: 'South 40', choice: 'applicator:app-amy', licenseOverride: false },
    }));
    h.listHandler.fn = () => Promise.resolve({ data: [h.row('1', 'North 80', 'app-bob', 'Bob Applicator')], error: null });
    renderList();
    expect(await screen.findByText(/too long ago to finish safely/)).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: /Reassign/ }));
    fireEvent.change(within(northCard()).getAllByRole('combobox').at(-1)!, { target: { value: 'applicator:app-amy' } });
    fireEvent.click(within(northCard()).getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(h.dispatchCalls).toHaveLength(1));
    expect(stableToast.toast).toHaveBeenCalledWith('info', expect.stringMatching(/older unfinished reassignment of South 40 was too old to finish/));
    expect(h.dispatchCalls[0].p_idempotency_key).not.toBe('old-key');
  });

  it('a refused reassign keeps nothing to finish (#3543)', async () => {
    h.listHandler.fn = () => Promise.resolve({ data: [h.row('1', 'North 80', 'app-bob', 'Bob Applicator')], error: null });
    h.dispatchHandler.fn = () => Promise.resolve({ data: null, error: { code: 'P0001', message: 'INVALID_APPLICATOR: not active' } });
    renderList();
    fireEvent.click(await screen.findByRole('button', { name: /Reassign/ }));
    const card = screen.getByText('North 80').closest('div.rounded-xl') as HTMLElement;
    fireEvent.change(within(card).getAllByRole('combobox').at(-1)!, { target: { value: 'applicator:app-amy' } });
    fireEvent.click(within(card).getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(h.dispatchCalls).toHaveLength(1));
    await waitFor(() => expect(stableToast.toast).toHaveBeenCalledWith('error', expect.any(String)));
    expect(screen.queryByText(/may not have finished/)).not.toBeInTheDocument();
    expect(sessionStorage.length).toBe(0);
  });
});
