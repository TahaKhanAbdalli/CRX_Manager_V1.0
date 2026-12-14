import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { TeamNote } from '../types';
import TeamBoard from './TeamBoard';

const db = vi.hoisted(() => ({ auth: { profile: { id: 'office' } as Record<string, unknown>, role: 'admin' }, from: vi.fn(), rpc: vi.fn(), toast: vi.fn(), realtime: vi.fn<(refresh: () => void) => void>() }));

vi.mock('../lib/db', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/db')>(),
  supabase: { from: db.from, rpc: db.rpc },
}));
vi.mock('../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));
vi.mock('../components/ui/Toast', () => ({ useToast: () => ({ toast: db.toast }) }));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => db.auth }));
vi.mock('../hooks/useUnsavedChanges', () => ({ useUnsavedChanges: () => ({ state: 'unblocked' }) }));
vi.mock('../hooks/useRealtimeSubscription', () => ({ useRealtimeNotes: db.realtime, useRealtimeComments: () => undefined }));
vi.mock('../components/team/TodaysDeliveries', () => ({ default: () => null }));
vi.mock('../components/team/YesterdayRecap', () => ({ default: () => null }));

function task(title: string, overrides: Partial<TeamNote> = {}) {
  return {
    id: title, title, note_type: 'todo', priority: 'low', is_completed: false,
    created_at: '2026-10-18T15:00:00Z', created_by: 'office', assigned_to: 'office',
    ...overrides,
  };
}

function mockQueries(rows: ReturnType<typeof task>[], initialError = false) {
  const readNotes = vi.fn().mockResolvedValue({ data: rows, error: null });
  const insert = vi.fn().mockResolvedValue({ data: null, error: null });
  const prior = vi.fn().mockResolvedValue({ data: null, error: null });
  if (initialError) readNotes.mockResolvedValueOnce({ data: null, error: new Error('Offline') });
  db.from.mockImplementation((table: string) => {
    const chain = {
      select: vi.fn(() => chain), eq: vi.fn(() => chain), is: vi.fn(() => chain), neq: vi.fn(() => chain),
      order: vi.fn(() => chain), in: vi.fn(() => chain), range: vi.fn(() => chain),
      insert, maybeSingle: prior,
      then: (resolve: (reply: unknown) => void) =>
        (table === 'team_notes' ? readNotes().then((r: { data: unknown[] | null }) => ({ count: r.data?.length, ...r })) : Promise.resolve({ data: [], error: null, count: 0 })).then(resolve),
    };
    return chain;
  });
  return { insert, prior, readNotes };
}

const mount = () => render(<MemoryRouter><TeamBoard /></MemoryRouter>);
const button = (name: string | RegExp) => screen.getByRole('button', { name });

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-21T01:30:00Z')); // October 20 in Chicago
});
afterEach(() => { cleanup(); vi.useRealTimers(); db.auth = { profile: { id: 'office' }, role: 'admin' }; });

describe('Team Board callback outcome button', () => {
  it.each([
    ['office', [], {}, true],
    ['office', ['customers'], {}, true], // Office always keeps Customers (Mason, 2026-12-10)
    ['office', [], { assigned_to: 'other' }, true], // creator only
    ['office', [], { created_by: 'other' }, true], // assignee only
    ['office', [], { created_by: 'other', assigned_to: 'other' }, false],
    ['sales_rep', [], {}, true],
    ['sales_rep', ['customers'], {}, false],
    ['driver', [], {}, false],
  ])('%s with %j denied and task %j sees it: %s', async (role, denied_pages, ownership, shown) => {
    db.auth = { profile: { id: 'office', full_name: 'Test Person', is_active: true, denied_pages }, role };
    mockQueries([task('Call the farm', { linked_entity_type: 'customer', linked_entity_id: 'c1', ...ownership })]);
    mount();
    fireEvent.click((await screen.findAllByRole('heading', { level: 4, name: 'Call the farm' }))[0]);
    await screen.findByRole('dialog');
    expect(!!screen.queryByRole('button', { name: 'Log callback outcome' })).toBe(shown);
  });
});

describe('Team Board office workflow', () => {
  it('shows only genuinely overdue items from the stats shortcut and can clear it', async () => {
    mockQueries([
      task('Low priority overdue', { due_date: '2026-10-19' }),
      task('Urgent due today', { due_date: '2026-10-20', priority: 'urgent' }),
      task('High priority tomorrow', { due_date: '2026-10-21', priority: 'high' }),
    ]);
    mount();
    await screen.findByRole('textbox', { name: 'Search notes' });
    expect(screen.getAllByText('Due today').length).toBeGreaterThan(0);
    expect(screen.queryByText('Overdue 0d')).not.toBeInTheDocument();
    fireEvent.click(button(/^Overdue 1$/));
    expect(screen.getByRole('heading', { name: 'Low priority overdue' })).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Urgent due today' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'High priority tomorrow' })).not.toBeInTheDocument();
    fireEvent.click(button('Clear all filters'));
    expect(screen.getAllByRole('heading', { name: 'Urgent due today' }).length).toBeGreaterThan(0);
  });

  it('moves an announcement past its last day to History, without counting it as overdue (#2715)', async () => {
    mockQueries([
      task('Ended yesterday', { note_type: 'announcement', due_date: '2026-10-19' }),
      task('Ends today', { note_type: 'announcement', due_date: '2026-10-20', assigned_to: null }),
    ]);
    mount();
    await screen.findByRole('textbox', { name: 'Search notes' });
    expect(screen.queryByRole('heading', { name: 'Ended yesterday' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('heading', { name: 'Ends today' }).length).toBeGreaterThan(0);
    expect(button(/^Overdue 0$/)).toBeVisible();
    fireEvent.click(screen.getAllByRole('button', { name: /^Completed/ }).at(-1)!);
    expect(screen.getByRole('heading', { name: 'Ended yesterday' })).toBeVisible();
    expect(screen.queryByText(/^Overdue \d+d$/)).not.toBeInTheDocument();
    expect(screen.queryByText('Due soon')).not.toBeInTheDocument();
  });

  it('keeps a checked-off announcement off the board after its last day, even with finished items shown (#2715)', async () => {
    mockQueries([
      task('Done and ended', { note_type: 'announcement', due_date: '2026-10-19', is_completed: true, completed_at: '2026-10-19T15:00:00Z' }),
      task('Done to-do', { is_completed: true, completed_at: '2026-10-19T15:00:00Z' }),
    ]);
    mount();
    await screen.findByRole('textbox', { name: 'Search notes' });
    fireEvent.click(button(/^Filters/));
    fireEvent.click(screen.getByRole('checkbox', { name: /show completed/i }));
    expect(screen.getAllByRole('heading', { name: 'Done to-do' }).length).toBeGreaterThan(0);
    expect(screen.queryByRole('heading', { name: 'Done and ended' })).not.toBeInTheDocument();
  });

  it('treats dated or assigned notes as tracked work with a checkbox; plain notes stay informational (#2715)', async () => {
    mockQueries([
      task('Dated note', { note_type: 'note', due_date: '2026-10-19', assigned_to: null }),
      task('Assigned note', { note_type: 'note' }),
      task('Plain note', { note_type: 'note', assigned_to: null }),
    ]);
    mount();
    await screen.findByRole('textbox', { name: 'Search notes' });
    expect(button(/^Overdue 1$/)).toBeVisible();
    expect(screen.getAllByRole('button', { name: 'Complete Dated note' }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: 'Complete Assigned note' }).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Complete Plain note' })).not.toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: /^My Tasks/ }).at(-1)!);
    expect(screen.getAllByRole('heading', { level: 4 }).map(title => title.textContent)).toEqual(['Assigned note']);
  });

  it('orders urgent work first and undated tasks after dated tasks of the same priority', async () => {
    mockQueries([
      task('Undated medium', { priority: 'medium' }),
      task('Dated medium', { due_date: '2026-10-22', priority: 'medium' }),
      task('Urgent first', { priority: 'urgent' }),
    ]);
    mount();
    await screen.findByRole('textbox', { name: 'Search notes' });
    fireEvent.click(screen.getAllByRole('button', { name: /^My Tasks/ }).at(-1)!);
    expect(screen.getAllByRole('heading', { level: 4 }).map(title => title.textContent))
      .toEqual(['Urgent first', 'Dated medium', 'Undated medium']);
  });

  it('filters finished tasks by their Chicago date, including the evening before UTC midnight', async () => {
    mockQueries([
      task('Previous Chicago date', { is_completed: true, completed_at: '2026-10-20T04:59:59.999Z' }),
      task('Evening completion', { is_completed: true, completed_at: '2026-10-21T01:15:00Z' }),
    ]);
    mount();
    await screen.findByRole('textbox', { name: 'Search notes' });
    fireEvent.click(screen.getAllByRole('button', { name: /^Completed/ }).at(-1)!);
    fireEvent.change(screen.getByLabelText('Completed from'), { target: { value: '2026-10-20' } });
    fireEvent.change(screen.getByLabelText('Completed to'), { target: { value: '2026-10-20' } });
    expect(screen.getByRole('heading', { name: 'Evening completion' })).toBeVisible();
    expect(screen.getByText('Oct 20, 2026')).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Previous Chicago date' })).not.toBeInTheDocument();
  });

  it('displays a load failure and retries without presenting an empty board', async () => {
    mockQueries([task('Saved task')], true);
    mount();
    expect(await screen.findByRole('alert')).toHaveTextContent('Team Board could not load');
    expect(screen.queryByText('Your team board is empty')).not.toBeInTheDocument();
    fireEvent.click(button('Try again'));
    expect(await screen.findByRole('textbox', { name: 'Search notes' })).toBeVisible();
    expect(screen.getAllByRole('heading', { name: 'Saved task' }).length).toBeGreaterThan(0);
  });

  it('keeps the open draft and existing notes if a background refresh fails', async () => {
    const { readNotes } = mockQueries([task('Existing task')]);
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Add Task' }));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.change(dialog.getByLabelText('Title'), { target: { value: 'Work in progress' } });
    readNotes.mockResolvedValueOnce({ data: null, error: new Error('Offline') });
    await act(async () => { db.realtime.mock.lastCall?.[0](); });
    expect(screen.getByText('Could not refresh notes. The board may be out of date.')).toBeVisible();
    expect(dialog.getByLabelText('Title')).toHaveValue('Work in progress');
    expect(screen.getAllByRole('heading', { name: 'Existing task', hidden: true })).not.toHaveLength(0);
  });

  it('shows Retry notes as pending while the reload runs (#2715)', async () => {
    const { readNotes } = mockQueries([task('Existing task')]);
    mount();
    await screen.findByRole('textbox', { name: 'Search notes' });
    readNotes.mockResolvedValueOnce({ data: null, error: new Error('Offline') });
    await act(async () => { db.realtime.mock.lastCall?.[0](); });
    let finish: (reply: unknown) => void = () => {};
    readNotes.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    fireEvent.click(button('Retry notes'));
    expect(button('Retry notes')).toBeDisabled();
    await act(async () => { finish({ data: [task('Existing task')], error: null }); });
    expect(screen.queryByText('Could not refresh notes. The board may be out of date.')).not.toBeInTheDocument();
  });

  it('Total and Open shortcuts announce whether they are on (#2715)', async () => {
    mockQueries([task('Open task')]);
    mount();
    await screen.findByRole('textbox', { name: 'Search notes' });
    const total = button(/^Total/);
    const open = button(/^Open \d/);
    expect(open).toHaveAttribute('aria-pressed', 'true');
    expect(total).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(total);
    expect(total).toHaveAttribute('aria-pressed', 'true');
    expect(open).toHaveAttribute('aria-pressed', 'false');
  });

  it('discards an old refresh failure when a newer refresh has loaded', async () => {
    const { readNotes } = mockQueries([task('Original list')]);
    mount();
    await screen.findByRole('textbox', { name: 'Search notes' });

    let failOlderRead: (reply: { data: null; error: Error }) => void = () => {};
    readNotes
      .mockReturnValueOnce(new Promise(resolve => { failOlderRead = resolve; }))
      .mockResolvedValueOnce({ data: [task('Latest list')], error: null });
    await act(async () => {
      const refresh = db.realtime.mock.lastCall?.[0];
      refresh?.();
      refresh?.();
    });
    await act(async () => { failOlderRead({ data: null, error: new Error('Old failure') }); });
    expect(screen.getAllByRole('heading', { name: 'Latest list' }).length).toBeGreaterThan(0);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('locks the submitted fields while saving and keeps the draft if the save fails', async () => {
    const { insert } = mockQueries([]);
    let finishInsert: (reply: { data: null; error: Error }) => void = () => {};
    insert.mockReturnValueOnce(new Promise(resolve => { finishInsert = resolve; }));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Add Task' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByLabelText('Type')).toHaveValue('todo');
    fireEvent.change(dialog.getByLabelText('Title'), { target: { value: 'Keep this draft' } });
    const submit = dialog.getByRole('button', { name: 'Add Task' });
    fireEvent.click(submit);
    expect(dialog.getByLabelText('Title')).toBeDisabled();
    await act(async () => { finishInsert({ data: null, error: new Error('Offline') }); });
    await vi.waitFor(() => expect(db.toast).toHaveBeenCalledWith('error', expect.any(String)));
    expect(dialog.getByLabelText('Title')).toHaveValue('Keep this draft');
    expect(submit).toBeEnabled();
    expect(insert).toHaveBeenCalledOnce();
  });

  it('a retried save after a lost reply reuses the same id and does not add a second task (#2714)', async () => {
    const { insert, prior } = mockQueries([]);
    insert
      .mockResolvedValueOnce({ data: null, error: new Error('Lost save response') })
      .mockResolvedValueOnce({ data: null, error: { code: '23505', message: 'duplicate key' } });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Add Task' }));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.change(dialog.getByLabelText('Title'), { target: { value: 'Call Oak' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Add Task' }));
    await vi.waitFor(() => expect(db.toast).toHaveBeenCalledWith('error', expect.any(String)));
    const [first] = insert.mock.calls[0];
    prior.mockResolvedValueOnce({ data: { ...first, id: undefined, deleted_at: null }, error: null });
    fireEvent.click(dialog.getByRole('button', { name: 'Add Task' }));
    await vi.waitFor(() => expect(db.toast).toHaveBeenCalledWith('success', 'Task added'));
    expect(insert).toHaveBeenCalledTimes(2);
    expect(insert.mock.calls[1][0].id).toBe(first.id);
    expect(first.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('a new form after a save gets a fresh id', async () => {
    const { insert } = mockQueries([]);
    mount();
    for (const title of ['First', 'Second']) {
      fireEvent.click(await screen.findByRole('button', { name: 'Add Task' }));
      const dialog = within(screen.getByRole('dialog'));
      fireEvent.change(dialog.getByLabelText('Title'), { target: { value: title } });
      fireEvent.click(dialog.getByRole('button', { name: 'Add Task' }));
      await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    }
    expect(insert).toHaveBeenCalledTimes(2);
    expect(insert.mock.calls[0][0].id).not.toBe(insert.mock.calls[1][0].id);
  });

  it('reads every note past the 1,000-row server cap so old open tasks stay on My Tasks (#2959)', async () => {
    const all = Array.from({ length: 1005 }, (_, n) => n === 1004
      ? task('T1004', { assigned_to: 'office' })
      // Finished tasks are not drawn on the board, so the test stays fast with 1,000+ rows.
      : task(`T${String(n).padStart(4, '0')}`, { is_completed: true, completed_at: '2026-10-19T15:00:00Z' }));
    db.from.mockImplementation((table: string) => {
      let start = 0;
      const chain = {
        select: vi.fn(() => chain), eq: vi.fn(() => chain), is: vi.fn(() => chain), neq: vi.fn(() => chain),
        order: vi.fn(() => chain), in: vi.fn(() => chain),
        range: vi.fn((from: number) => { start = from; return chain; }),
        then: (resolve: (reply: unknown) => void) => Promise.resolve(
          table === 'team_notes'
            ? { data: all.slice(start, start + 1000), error: null, count: all.length }
            : { data: [], error: null }).then(resolve),
      };
      return chain;
    });
    mount();
    await screen.findByRole('textbox', { name: 'Search notes' });
    fireEvent.click(screen.getAllByRole('button', { name: /^My Tasks/ }).at(-1)!);
    expect(screen.getAllByRole('heading', { level: 4 }).map(title => title.textContent)).toEqual(['T1004']);
  });

  describe('editing a task', () => {
    const opened = task('Fix gate', { updated_at: '2026-10-19T15:00:00.123+00:00', due_date: null, content: null });
    function mockEdit(updateReply: { data: unknown[]; error: null }, current: unknown = opened, readError: Error | null = null) {
      const requests: Array<{ table: string; eqs: unknown[][]; filters: unknown[][]; update: ReturnType<typeof vi.fn>; paged: boolean }> = [];
      db.from.mockImplementation((table: string) => {
        const eqs: unknown[][] = [];
        const filters: unknown[][] = [];
        const update = vi.fn();
        let isUpdate = false;
        const request = { table, eqs, filters, update, paged: false };
        const chain = {
          select: vi.fn(() => chain), is: vi.fn((...args: unknown[]) => { if (isUpdate) filters.push(args); return chain; }), neq: vi.fn(() => chain), order: vi.fn(() => chain),
          in: vi.fn(() => chain), range: vi.fn(() => { request.paged = true; return chain; }),
          eq: vi.fn((...args: unknown[]) => { eqs.push(args); return chain; }),
          update: vi.fn((fields: unknown) => { isUpdate = true; update(fields); return chain; }),
          maybeSingle: vi.fn().mockResolvedValue({ data: current, error: readError }),
          then: (resolve: (reply: unknown) => void) => Promise.resolve(
            table === 'team_notes' && isUpdate ? updateReply
              : table === 'team_notes' ? { data: [opened], error: null, count: 1 } : { data: [], error: null }).then(resolve),
        };
        requests.push(request);
        return chain;
      });
      return { requests };
    }
    async function openEditDialog() {
      mount();
      await screen.findByRole('textbox', { name: 'Search notes' });
      fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0]);
      return within(screen.getByRole('dialog'));
    }
    async function editTitle(change = true) {
      const dialog = await openEditDialog();
      if (change) fireEvent.change(dialog.getByLabelText('Title'), { target: { value: 'Fix the gate' } });
      fireEvent.click(dialog.getByRole('button', { name: /save|update/i }));
    }
    function enterEntityLink(dialog: ReturnType<typeof within>, id: string) {
      fireEvent.change(dialog.getByRole('combobox', { name: /Link to Entity/ }), { target: { value: 'customer' } });
      fireEvent.change(dialog.getByPlaceholderText('Paste entity UUID'), { target: { value: id } });
    }

    it('sends only the changed field and matches the version the form opened with (#2958)', async () => {
      const { requests } = mockEdit({ data: [{ id: 'Fix gate' }], error: null });
      await editTitle();
      await vi.waitFor(() => expect(requests.some(request => request.update.mock.calls.length > 0)).toBe(true));
      const editRequest = requests.find(request => request.update.mock.calls.length > 0)!;
      expect(Object.keys(editRequest.update.mock.calls[0][0]).sort()).toEqual(['title', 'updated_at']);
      expect(editRequest.eqs).toContainEqual(['updated_at', '2026-10-19T15:00:00.123+00:00']);
      expect(editRequest.filters).toContainEqual(['deleted_at', null]);
      await vi.waitFor(() => expect(db.toast).toHaveBeenCalledWith('success', 'Note updated'));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('keeps the form open and saves nothing when the task changed meanwhile (#2958)', async () => {
      mockEdit({ data: [], error: null }, { ...opened, title: 'Other edit', updated_at: '2026-10-20T00:00:00Z' });
      await editTitle();
      await vi.waitFor(() => expect(db.toast).toHaveBeenCalledWith('error', 'This task changed since you opened this form, so this save wrote nothing. Your edits are still here: copy them, close the form, and reopen the task to see the latest.'));
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(within(screen.getByRole('dialog')).getByLabelText('Title')).toHaveValue('Fix the gate');
    });

    it('accepts a matching re-read after a lost reply', async () => {
      mockEdit({ data: [], error: null }, { ...opened, title: 'Fix the gate' });
      await editTitle();
      await vi.waitFor(() => expect(db.toast).toHaveBeenCalledWith('success', 'Note updated'));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it.each([true, false])('keeps the form and draft when the task was deleted, changed form: %s', async change => {
      const { requests } = mockEdit({ data: [], error: null }, { ...opened, deleted_at: '2026-10-21T00:00:00Z' });
      await editTitle(change);
      await vi.waitFor(() => expect(db.toast).toHaveBeenCalledWith('error', 'This task was deleted by someone else. Your edits are still here to copy. You can close this form. Refreshing the board.'));
      const dialog = within(screen.getByRole('dialog'));
      expect(dialog.getByLabelText('Title')).toHaveValue(change ? 'Fix the gate' : 'Fix gate');
      // The board is read again so the deleted task drops off behind the form.
      const saveAt = requests.findIndex(request => request.update.mock.calls.length > 0);
      if (change) await vi.waitFor(() => expect(requests.slice(saveAt + 1).some(r => r.table === 'team_notes' && r.paged)).toBe(true));
    });

    describe('closing the form', () => {
      // The form starts tracking edits one animation frame after it opens.
      const formReady = () => act(async () => { await new Promise(resolve => requestAnimationFrame(() => resolve(null))); });
      const editForm = () => within(screen.getAllByRole('dialog').find(d => within(d).queryByLabelText('Title'))!);

      it.each(['Cancel', 'Escape'] as const)('asks before %s drops typed edits after the task was deleted, and keeps them on Keep editing', async how => {
        mockEdit({ data: [], error: null }, { ...opened, deleted_at: '2026-10-21T00:00:00Z' });
        const dialog = await openEditDialog();
        await formReady();
        fireEvent.change(dialog.getByLabelText('Title'), { target: { value: 'Fix the gate' } });
        fireEvent.click(dialog.getByRole('button', { name: /save|update/i }));
        await vi.waitFor(() => expect(db.toast).toHaveBeenCalledWith('error', expect.stringContaining('deleted by someone else')));
        if (how === 'Cancel') fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
        else fireEvent.keyDown(document, { key: 'Escape' });
        fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
        expect(screen.queryByRole('button', { name: 'Discard' })).not.toBeInTheDocument();
        expect(editForm().getByLabelText('Title')).toHaveValue('Fix the gate');
      });

      it('closes the form only after Discard is pressed', async () => {
        mockEdit({ data: [{ id: 'Fix gate' }], error: null });
        const dialog = await openEditDialog();
        await formReady();
        fireEvent.change(dialog.getByLabelText('Title'), { target: { value: 'Fix the gate' } });
        fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
        expect(editForm().getByLabelText('Title')).toHaveValue('Fix the gate');
        fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
        await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      });

      it('closes an unchanged form straight away', async () => {
        mockEdit({ data: [{ id: 'Fix gate' }], error: null });
        const dialog = await openEditDialog();
        await formReady();
        fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
        await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        expect(screen.queryByRole('button', { name: 'Keep editing' })).not.toBeInTheDocument();
      });

      it('asks before closing a new task with a typed title', async () => {
        mockQueries([]);
        mount();
        fireEvent.click(await screen.findByRole('button', { name: 'Add Task' }));
        await formReady();
        fireEvent.change(editForm().getByLabelText('Title'), { target: { value: 'Call Oak' } });
        fireEvent.click(editForm().getByRole('button', { name: 'Cancel' }));
        expect(await screen.findByText('Discard this draft?')).toBeInTheDocument();
      });
    });

    it.each(['create', 'edit'] as const)('normalizes a pasted UUID when saving a %s', async action => {
      const pasted = '{550E8400E29B41D4A716446655440000}';
      let savedFields: Record<string, unknown> | undefined;
      if (action === 'create') {
        const { insert } = mockQueries([]);
        mount();
        await screen.findByRole('textbox', { name: 'Search notes' });
        fireEvent.click(button('Add Task'));
        const dialog = within(screen.getByRole('dialog'));
        fireEvent.change(dialog.getByLabelText('Title'), { target: { value: 'Call Oak' } });
        enterEntityLink(dialog, pasted);
        fireEvent.click(dialog.getByRole('button', { name: 'Add Task' }));
        await vi.waitFor(() => expect(db.toast).toHaveBeenCalledWith('success', 'Task added'));
        savedFields = insert.mock.calls[0][0] as Record<string, unknown>;
      } else {
        const { requests } = mockEdit({ data: [{ id: 'Fix gate' }], error: null });
        const dialog = await openEditDialog();
        enterEntityLink(dialog, pasted);
        fireEvent.click(dialog.getByRole('button', { name: /save|update/i }));
        await vi.waitFor(() => expect(db.toast).toHaveBeenCalledWith('success', 'Note updated'));
        savedFields = requests.find(request => request.update.mock.calls.length > 0)!.update.mock.calls[0][0] as Record<string, unknown>;
      }
      expect(savedFields?.linked_entity_id).toBe('550e8400-e29b-41d4-a716-446655440000');
    });

    it.each(['create', 'edit'] as const)('refuses an invalid link ID on a %s without a database call', async action => {
      let saveWasCalled = () => false;
      let dialog: ReturnType<typeof within>;
      if (action === 'create') {
        const { insert } = mockQueries([]);
        mount();
        await screen.findByRole('textbox', { name: 'Search notes' });
        fireEvent.click(button('Add Task'));
        dialog = within(screen.getByRole('dialog'));
        fireEvent.change(dialog.getByLabelText('Title'), { target: { value: 'Call Oak' } });
        saveWasCalled = () => insert.mock.calls.length > 0;
      } else {
        const { requests } = mockEdit({ data: [{ id: 'Fix gate' }], error: null });
        dialog = await openEditDialog();
        saveWasCalled = () => requests.some(request => request.update.mock.calls.length > 0);
      }
      enterEntityLink(dialog, 'not a UUID');
      const requestCount = db.from.mock.calls.length;
      fireEvent.click(dialog.getByRole('button', { name: /add task|save|update/i }));
      await vi.waitFor(() => expect(db.toast).toHaveBeenCalledWith('error', 'That Entity ID is not a valid record ID. Paste the full ID and save again.'));
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(dialog.getByPlaceholderText('Paste entity UUID')).toHaveValue('not a UUID');
      expect(db.from).toHaveBeenCalledTimes(requestCount);
      expect(saveWasCalled()).toBe(false);
    });

    it('keeps the draft when the re-read is empty', async () => {
      mockEdit({ data: [], error: null }, null);
      await editTitle();
      await vi.waitFor(() => expect(db.toast).toHaveBeenCalledWith('error', expect.stringContaining('This task is no longer available to you')));
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });

    it('keeps the draft when the re-read fails', async () => {
      mockEdit({ data: [], error: null }, null, new Error('Offline'));
      await editTitle();
      await vi.waitFor(() => expect(db.toast).toHaveBeenCalledWith('error', expect.any(String)));
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });

    it('compares the link id as part of the full draft', async () => {
      mockEdit({ data: [], error: null }, { ...opened, title: 'Fix the gate', linked_entity_id: '550e8400-e29b-41d4-a716-446655440000', updated_at: '2026-10-20T00:00:00Z' });
      await editTitle();
      await vi.waitFor(() => expect(db.toast).toHaveBeenCalledWith('error', expect.stringContaining('This task changed since you opened')));
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });

    it('keeps the draft when the write is refused without a version change', async () => {
      mockEdit({ data: [], error: null });
      await editTitle();
      await vi.waitFor(() => expect(db.toast).toHaveBeenCalledWith('error', expect.stringContaining('You can no longer edit this task')));
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });
  });
});

describe('Team Board activity log (#2715)', () => {
  function mockActivity(notes: ReturnType<typeof task>[], activity: unknown[]) {
    const activityFilters: Array<[string, unknown]> = [];
    db.from.mockImplementation((table: string) => {
      const reply = table === 'team_notes' ? { data: notes, error: null, count: notes.length }
        : table === 'note_activity_log' ? { data: activity, error: null } : { data: [], error: null, count: 0 };
      const chain: Record<string, unknown> = {};
      for (const m of ['select', 'is', 'neq', 'order', 'in', 'range', 'gte', 'lt', 'limit']) chain[m] = vi.fn(() => chain);
      chain.eq = vi.fn((column: string, value: unknown) => { if (table === 'note_activity_log') activityFilters.push([column, value]); return chain; });
      chain.then = (resolve: (r: unknown) => void) => Promise.resolve(reply).then(resolve);
      return chain;
    });
    return activityFilters;
  }
  const entry = (id: string, noteId: string, action: string) => ({
    id, note_id: noteId, user_id: 'office', action_type: action, changes: null, created_at: '2026-10-20T15:00:00Z',
  });

  it('filters on edited and deleted comments', async () => {
    const filters = mockActivity([task('Fix gate')], [entry('a1', 'Fix gate', 'comment_edited')]);
    mount();
    await act(async () => {});
    fireEvent.click(screen.getByText('Full audit log'));
    const actionFilter = await screen.findByDisplayValue('All Actions');
    expect(within(actionFilter).getByRole('option', { name: 'Edited a comment' })).toBeInTheDocument();
    expect(within(actionFilter).getByRole('option', { name: 'Deleted a comment' })).toBeInTheDocument();
    await act(async () => { fireEvent.change(actionFilter, { target: { value: 'comment_deleted' } }); });
    expect(filters).toContainEqual(['action_type', 'comment_deleted']);
  });

  it('shows a row for a task no longer on the board as plain text, not a button', async () => {
    mockActivity([task('Fix gate')], [entry('a1', 'Fix gate', 'updated'), entry('a2', 'gone-note', 'deleted')]);
    mount();
    await act(async () => {});
    fireEvent.click(screen.getByText('Full audit log'));
    expect(await screen.findByText('No longer on the board')).toBeInTheDocument();
    const rows = screen.getAllByText(/^(updated|deleted)$/).map((text) => text.closest('div.px-5'));
    expect(rows[0]).toHaveAttribute('role', 'button');
    expect(rows[1]).not.toHaveAttribute('role');
    expect(rows[1]).not.toHaveAttribute('tabindex');
  });
});
