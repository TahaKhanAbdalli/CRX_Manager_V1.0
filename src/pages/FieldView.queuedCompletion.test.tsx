/**
 * FieldView.queuedCompletion.test.tsx — a job completion saved on the phone while offline
 * cannot be sent twice.
 *
 * A second tap on Complete Job used to queue a second completion for the same job. While a
 * completion for the job waits in the offline queue, the card shows "Completion saved on this
 * phone — will send when signal returns" instead of Complete Job, and no confirm can queue
 * another one. Once the queue no longer holds it (sent, needs attention, or discarded), the
 * card goes back to normal.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const H = vi.hoisted(() => ({
  toast: vi.fn(),
  online: false,
  queued: new Set<string>(),
  queueAction: vi.fn(),
  completeJob: vi.fn(),
  startJob: vi.fn(),
  jobStatus: 'in_progress',
  plannedAcres: 40 as number | null,
  showSecondJob: false,
  listLoads: 0,
}));

const SAVED_TEXT = 'Completion saved on this phone — will send when signal returns';
const JOB_VERSION = '2026-12-10T16:00:00.123456+00:00';

const DISPATCHED = [{
  dispatch_id: 'd1', job_field_id: 'jf1', job_id: 'job-1', job_number: 'J-100', job_status: 'in_progress',
  job_date: null, field_id: 'f1', dispatch_status: 'dispatched', assignee_kind: 'applicator', applicator_id: 'user-1',
  crew_id: null, assignee_name: 'Applicator', field_name: 'North 40', customer_name: 'Big Farm',
  location_acres: 40, job_applied_acres: 0, job_total_acres: 40,
  job_updated_at: JOB_VERSION,
}];

// Every query chain answers with its rows (none unless given).
const reply = (rows: unknown[] = []) => {
  const chain: object = new Proxy({}, {
    get: (_target, prop) => (prop === 'then'
      ? (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve({ data: rows, error: null, count: rows.length }).then(resolve, reject)
      : () => chain),
  });
  return chain;
};

vi.mock('../lib/db', async () => {
  const actual = await vi.importActual<typeof import('../lib/db')>('../lib/db');
  return {
    ...actual,
    supabase: {
      from: () => reply(),
      rpc: (name: string, params: unknown) => {
        if (name === 'complete_job') return H.completeJob(params);
        if (name === 'start_job') return H.startJob(params);
        if (name === 'get_dispatched_list') {
          H.listLoads += 1;
          const rows = DISPATCHED.map((row) => ({ ...row, location_acres: H.plannedAcres, job_status: H.jobStatus }));
          if (H.showSecondJob) {
            rows.push({ ...rows[0], dispatch_id: 'd2', job_field_id: 'jf2', job_id: 'job-2', job_number: 'J-101', field_id: 'f2' });
          }
          return reply(rows);
        }
        return reply();
      },
    },
  };
});
vi.mock('../lib/offlineQueue', async () => {
  const actual = await vi.importActual<typeof import('../lib/offlineQueue')>('../lib/offlineQueue');
  return {
    ...actual,
    queueAction: H.queueAction,
    getQueuedJobCompletionIds: async () => new Set(H.queued),
  };
});
vi.mock('../hooks/useOnlineStatus', () => ({ useOnlineStatus: () => H.online }));
vi.mock('../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));
vi.mock('../hooks/usePageMeta', () => ({ usePageMeta: vi.fn() }));
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ profile: { id: 'user-1', role: 'applicator', full_name: 'Applicator' }, role: 'applicator', deniedPages: [] }),
}));
vi.mock('../components/ui/Toast', () => ({ useToast: () => ({ toast: H.toast }) }));
vi.mock('../components/map/CRXMap', () => ({ default: () => <div /> }));
vi.mock('../components/map/FieldBoundaryLayer', () => ({ default: () => <div /> }));

import FieldView from './FieldView';

beforeEach(() => {
  vi.clearAllMocks();
  H.online = false;
  H.queued = new Set();
  H.plannedAcres = 40;
  H.showSecondJob = false;
  H.jobStatus = 'in_progress';
  H.startJob.mockReset().mockResolvedValue({ data: { success: true }, error: null });
  H.completeJob.mockReset().mockResolvedValue({ data: { record_number: 'AR-100' }, error: null, status: 200 });
  H.queueAction.mockImplementation(async () => {
    H.queued.add('job-1');
    return 1;
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function renderFieldView() {
  render(<MemoryRouter><FieldView /></MemoryRouter>);
  await screen.findByText('J-100');
}

/** Open the Complete form from the card and press its Complete Job button, which opens the confirm. */
async function openCompleteConfirm(appliedAcres?: string, jobNumber = 'J-100') {
  const header = screen.getByRole('button', { name: new RegExp(jobNumber) });
  const card = within(header.parentElement!);
  fireEvent.click(card.getAllByRole('button', { name: 'Complete Job' })[0]);
  await screen.findByRole('heading', { name: 'Complete Job' });
  if (appliedAcres !== undefined) {
    fireEvent.change(card.getByRole('spinbutton', { name: 'North 40' }), { target: { value: appliedAcres } });
  }
  const buttons = card.getAllByRole('button', { name: 'Complete Job' });
  fireEvent.click(buttons[buttons.length - 1]);
  return screen.findByRole('alertdialog', { name: 'Complete this job?' });
}

describe('FieldView: completion submission', () => {
  it.each([
    { online: true, plannedAcres: 40, typedAcres: '' },
    { online: false, plannedAcres: null, typedAcres: undefined },
  ])('refuses blank applied acres (online: $online)', async ({ online, plannedAcres, typedAcres }) => {
    H.online = online;
    H.plannedAcres = plannedAcres;
    await renderFieldView();
    const confirm = await openCompleteConfirm(typedAcres);
    await act(async () => { fireEvent.click(within(confirm).getByRole('button', { name: 'Complete' })); });

    expect(H.completeJob).not.toHaveBeenCalled();
    expect(H.queueAction).not.toHaveBeenCalled();
    expect(H.toast).toHaveBeenCalledWith('error', 'Enter applied acres for North 40.');
    expect(screen.getByRole('spinbutton', { name: 'North 40' })).toHaveValue(null);
  });

  it.each([true, false])('refuses negative applied acres (online: %s)', async (online) => {
    H.online = online;
    await renderFieldView();
    const confirm = await openCompleteConfirm('-0.5');
    await act(async () => { fireEvent.click(within(confirm).getByRole('button', { name: 'Complete' })); });

    expect(H.toast).toHaveBeenCalledWith('error', 'Enter applied acres for North 40.');
    expect(H.completeJob).not.toHaveBeenCalled();
    expect(H.queueAction).not.toHaveBeenCalled();
  });

  it('locks only the submitting Complete form until its delayed reply arrives', async () => {
    H.online = true;
    let reply: (value: unknown) => void = () => {};
    H.completeJob.mockImplementationOnce(() => new Promise((resolve) => { reply = resolve; }));
    await renderFieldView();
    const confirm = await openCompleteConfirm('12');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Complete' }));

    await waitFor(() => expect(H.completeJob).toHaveBeenCalledTimes(1));
    const card = within(screen.getByRole('button', { name: /J-100/ }).parentElement!);
    expect(card.getByRole('spinbutton', { name: 'North 40' })).toBeDisabled();
    expect(card.getByRole('textbox', { name: 'Notes' })).toBeDisabled();
    expect(card.getByRole('button', { name: 'Cancel' })).toBeEnabled();

    await act(async () => { reply({ data: null, error: { code: 'P0001', message: 'Approval timed out' }, status: 0 }); });

    await waitFor(() => expect(card.getByRole('spinbutton', { name: 'North 40' })).toBeEnabled());
    expect(card.getByRole('textbox', { name: 'Notes' })).toBeEnabled();
    expect(card.getByRole('spinbutton', { name: 'North 40' })).toHaveValue(12);
    expect(H.toast).toHaveBeenCalledWith('error', 'Approval timed out');
    expect(H.queueAction).not.toHaveBeenCalled();
  });

  it('refuses whitespace-only applied acres with the blank-acres prompt', async () => {
    await renderFieldView();
    const confirm = await openCompleteConfirm('   ');
    await act(async () => { fireEvent.click(within(confirm).getByRole('button', { name: 'Complete' })); });

    expect(H.toast).toHaveBeenCalledWith('error', 'Enter applied acres for North 40.');
    expect(H.queueAction).not.toHaveBeenCalled();
  });

  it.each(['no HTTP reply', 'non-JSON reply', 'rejected fetch'])('queues the same completion after a lost signal (%s)', async (failure) => {
    H.online = true;
    if (failure === 'no HTTP reply') {
      H.completeJob.mockResolvedValueOnce({ data: null, error: { code: '', message: 'TypeError: Failed to fetch' }, status: 0 });
    } else if (failure === 'non-JSON reply') {
      H.completeJob.mockResolvedValueOnce({ data: null, error: { code: '', message: 'SyntaxError: Unexpected token < in JSON' }, status: 0 });
    } else {
      H.completeJob.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    }
    await renderFieldView();
    const confirm = await openCompleteConfirm('39.5');
    await act(async () => { fireEvent.click(within(confirm).getByRole('button', { name: 'Complete' })); });

    expect(H.queueAction).toHaveBeenCalledTimes(1);
    expect(H.completeJob).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      p_idempotency_key: expect.any(String),
      p_applied_info: expect.objectContaining({
        field_acres: [{ field_id: 'f1', acres_applied: 39.5 }],
        expected_job_updated_at: JOB_VERSION,
      }),
    }));
    const { p_applied_info: onlineInfo, ...request } = H.completeJob.mock.calls[0][0];
    const { expected_job_updated_at: sentVersion, ...queuedInfo } = onlineInfo;
    expect(H.queueAction).toHaveBeenCalledWith(expect.objectContaining({
      operation: 'complete_job', ownerUserId: 'user-1', entityId: 'job-1', status: 'pending',
      params: { ...request, p_applied_info: queuedInfo },
      snapshotAt: sentVersion,
    }));
    expect(await screen.findByRole('status')).toHaveTextContent(SAVED_TEXT);
  });

  it.each([{ status: 504, code: '' }, { status: 0, code: 'P0001' }])('keeps a server refusal out of the queue even when its message mentions a timeout (status: $status)', async ({ status, code }) => {
    H.online = true;
    H.completeJob.mockResolvedValueOnce({ data: null, error: { code, message: 'Approval timed out' }, status });
    await renderFieldView();
    const confirm = await openCompleteConfirm('0');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Complete' }));

    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('error', 'Approval timed out'));
    expect(H.queueAction).not.toHaveBeenCalled();
    expect(H.completeJob).toHaveBeenCalledWith(expect.objectContaining({
      p_applied_info: expect.objectContaining({ field_acres: [{ field_id: 'f1', acres_applied: 0 }] }),
    }));
    expect(screen.getByRole('spinbutton', { name: 'North 40' })).toHaveValue(0);
  });

  it('retains the retry key for its own job after HTTP errors', async () => {
    H.online = true;
    H.showSecondJob = true;
    const refusal = { data: null, error: { code: '', message: 'Approval timed out' }, status: 504 };
    H.completeJob.mockResolvedValueOnce(refusal).mockResolvedValueOnce(refusal);
    await renderFieldView();

    for (const jobNumber of ['J-100', 'J-101', 'J-100']) {
      const confirm = await openCompleteConfirm(undefined, jobNumber);
      await act(async () => { fireEvent.click(within(confirm).getByRole('button', { name: 'Complete' })); });
    }

    expect(H.completeJob.mock.calls.map(([params]) => params.p_job_id)).toEqual(['job-1', 'job-2', 'job-1']);
    const [first, second, retry] = H.completeJob.mock.calls.map(([params]) => params.p_idempotency_key);
    expect(first).toEqual(expect.any(String));
    expect(second).not.toBe(first);
    expect(retry).toBe(first);
  });
  it.each(['succeeds', 'is queued after a lost signal'])('a reply for one job keeps the draft typed into another job (reply %s)', async (outcome) => {
    H.online = true;
    H.showSecondJob = true;
    let answer!: (value: unknown) => void;
    H.completeJob.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    await renderFieldView();
    const confirm = await openCompleteConfirm('39.5');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Complete' }));

    const otherCard = within(screen.getByRole('button', { name: /J-101/ }).parentElement!);
    fireEvent.click(otherCard.getAllByRole('button', { name: 'Complete Job' })[0]);
    fireEvent.change(await otherCard.findByRole('spinbutton', { name: 'North 40' }), { target: { value: '12.5' } });
    await act(async () => {
      answer(outcome === 'succeeds'
        ? { data: { record_number: 'AR-100' }, error: null, status: 200 }
        : { data: null, error: { code: '', message: 'TypeError: Failed to fetch' }, status: 0 });
    });

    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('success', expect.stringContaining('J-100')));
    const reloadedCard = within(screen.getByRole('button', { name: /J-101/ }).parentElement!);
    expect(reloadedCard.getByRole('spinbutton', { name: 'North 40' })).toHaveValue(12.5);
  });
});

describe('FieldView: a completion saved offline', () => {
  it('shows the saved status instead of Complete Job while the completion waits to send', async () => {
    H.queued = new Set(['job-1']);
    await renderFieldView();

    expect(await screen.findByRole('status')).toHaveTextContent(SAVED_TEXT);
    expect(screen.queryByRole('button', { name: 'Complete Job' })).toBeNull();
  });

  it('after saving one offline, Complete Job is gone and no second completion can be queued', async () => {
    await renderFieldView();
    const confirm = await openCompleteConfirm();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Complete' }));

    await waitFor(() => expect(H.queueAction).toHaveBeenCalledTimes(1));
    expect(H.queueAction.mock.calls[0][0]).toMatchObject({ operation: 'complete_job', entityId: 'job-1' });
    expect(await screen.findByRole('status')).toHaveTextContent(SAVED_TEXT);
    // Neither the card's button nor the form's is left to tap again.
    expect(screen.queryByRole('button', { name: 'Complete Job' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Complete Job' })).toBeNull();
    expect(H.queueAction).toHaveBeenCalledTimes(1);
  });

  it('queues once when Complete is tapped twice before React rerenders', async () => {
    await renderFieldView();
    const confirm = await openCompleteConfirm();
    const button = within(confirm).getByRole('button', { name: 'Complete' });
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
    });

    expect(H.queueAction).toHaveBeenCalledTimes(1);
  });

  it('a confirm still open when the queue reports the job saved does not queue it again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await renderFieldView();
    const confirm = await openCompleteConfirm();

    // The same job's completion was saved meanwhile (another tab of the app): the next queue check sees it.
    H.queued = new Set(['job-1']);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(await screen.findByRole('status')).toHaveTextContent(SAVED_TEXT);

    fireEvent.click(within(confirm).getByRole('button', { name: 'Complete' }));
    await act(async () => { await Promise.resolve(); });
    expect(H.queueAction).not.toHaveBeenCalled();
  });

  it('goes back to Complete Job once the queue no longer holds the completion', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    H.queued = new Set(['job-1']);
    await renderFieldView();
    expect(await screen.findByRole('status')).toHaveTextContent(SAVED_TEXT);

    // Sent, needs attention, or discarded: the next queue check no longer lists it.
    H.queued = new Set();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(await screen.findByRole('button', { name: 'Complete Job' })).toBeTruthy();
    expect(screen.queryByText(SAVED_TEXT)).toBeNull();
  });

  it('waits for signal before reloading the list after a saved completion leaves the queue', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    H.queued = new Set(['job-1']);
    await renderFieldView();
    const loadsAtStart = H.listLoads;

    // Sent during a brief reconnect, then signal dropped again: no reload that would fail and blank the list.
    H.queued = new Set();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(H.listLoads).toBe(loadsAtStart);
    expect(screen.getByText('J-100')).toBeTruthy();
  });

  it('reloads the list after a saved completion leaves the queue while online', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    H.online = true;
    H.queued = new Set(['job-1']);
    await renderFieldView();
    const loadsAtStart = H.listLoads;

    H.queued = new Set();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    await waitFor(() => expect(H.listLoads).toBeGreaterThan(loadsAtStart));
  });
});

describe('FieldView: late replies and lost replies', () => {
  it('a late completion reply does not clear the same job\'s form reopened meanwhile (#3529)', async () => {
    H.online = true;
    let reply!: (value: unknown) => void;
    H.completeJob.mockReturnValueOnce(new Promise((resolve) => { reply = resolve; }));
    await renderFieldView();
    const confirm = await openCompleteConfirm('40');
    await act(async () => { fireEvent.click(within(confirm).getByRole('button', { name: 'Complete' })); });
    // The crew cancels and reopens the form while the first reply is still out, and types a new value.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    const card = within(screen.getByRole('button', { name: /J-100/ }).parentElement!);
    fireEvent.click(card.getAllByRole('button', { name: 'Complete Job' })[0]);
    fireEvent.change(await card.findByRole('spinbutton', { name: 'North 40' }), { target: { value: '33' } });
    await act(async () => { reply({ data: { record_number: 'AR-100' }, error: null, status: 200 }); });
    expect(H.toast).toHaveBeenCalledWith('success', expect.stringContaining('J-100 completed'));
    expect(screen.getByRole('spinbutton', { name: 'North 40' })).toHaveValue(33);
  });

  it('a lost Start reply keeps its key for that job only; another job starts with its own key (#3530)', async () => {
    H.online = true;
    H.jobStatus = 'scheduled';
    H.showSecondJob = true;
    H.startJob.mockResolvedValueOnce({ data: null, error: { message: 'Failed to fetch' } });
    await renderFieldView();
    const start = async (jobNumber: string) => {
      const card = within(screen.getByRole('button', { name: new RegExp(jobNumber) }).parentElement!);
      fireEvent.click(card.getByRole('button', { name: /Start Job/ }));
      const dialog = await screen.findByRole('alertdialog');
      await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Start Job' })); });
      // A failed Start leaves its confirmation open; the crew backs out of it.
      const still = screen.queryByRole('alertdialog');
      if (still) fireEvent.click(within(still).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    };
    await start('J-100');
    const firstKey = H.startJob.mock.calls[0][0].p_idempotency_key;
    await start('J-101');
    expect(H.startJob.mock.calls[1][0]).toMatchObject({ p_job_id: 'job-2' });
    expect(H.startJob.mock.calls[1][0].p_idempotency_key).not.toBe(firstKey);
    await start('J-100');
    expect(H.startJob.mock.calls[2][0]).toMatchObject({ p_job_id: 'job-1', p_idempotency_key: firstKey });
  });
});
