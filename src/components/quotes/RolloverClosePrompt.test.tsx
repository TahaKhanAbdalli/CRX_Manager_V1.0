/**
 * B7 close prompt (20270420170000): after a rolled-over booking is sent, the dialog offers to close the rest of the
 * booking it came from; a reminder stays until it closes; open work blocks it and is named; the old booking says
 * what replaced it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const H = vi.hoisted(() => ({
  rpc: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('../../lib/db', async () => {
  const actual = await vi.importActual<typeof import('../../lib/db')>('../../lib/db');
  return { ...actual, supabaseUntyped: { rpc: H.rpc } };
});
vi.mock('../../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));
vi.mock('../ui/Toast', () => ({ useToast: () => ({ toast: H.toast }) }));

import RolloverClosePrompt, { type RolloverCloseState } from './RolloverClosePrompt';
import { Sentry } from '../../lib/sentry';

const SOURCE = { id: 'src-1', quote_number: 'Q-2026-0118', season: 2026, status: 'sent', farm_name: 'Cedar Bend Farms' };
const LINES = [
  { product_id: 'p1', product_name: 'Atrazine 4L', unit: 'Gal', booked: 400, drawn: 250, held: 150 },
  { product_id: 'p2', product_name: 'AMS 34%', unit: 'Lb', booked: 2000, drawn: 1200, held: 800 },
  { product_id: 'p3', product_name: 'Roundup PowerMAX 3', unit: 'Gal', booked: 100, drawn: 100, held: 0 },
];
const READY: RolloverCloseState = { role: 'successor', state: 'ready', source: SOURCE, open_since: '2027-03-02T15:00:00Z', lines: LINES, blockers: [] };
const BLOCKED: RolloverCloseState = { ...READY, state: 'blocked', blockers: [
  { kind: 'job', id: 'j1', number: 'JOB-2026-0087', status: 'scheduled', date: '2027-03-14' },
  { kind: 'order', id: 'o1', number: 'ORD-2026-0311', status: 'confirmed' },
] };
const NONE: RolloverCloseState = { role: 'successor', state: 'none' };

// The close reports what it released (here less than the dialog read: a draw landed in between).
const CLOSED = { status: 'closed_short', released_lines: [{ product_id: 'p1', released_qty: 120 }, { product_id: 'p2', released_qty: 800 }] };
function server(states: RolloverCloseState[], close: () => { data: unknown; error: unknown } = () => ({ data: CLOSED, error: null })) {
  let n = 0;
  H.rpc.mockImplementation(async (name: string) => {
    if (name === 'get_rollover_close_state') return { data: states[Math.min(n++, states.length - 1)], error: null };
    if (name === 'close_rolled_over_source') return close();
    throw new Error(`unexpected rpc ${name}`);
  });
}
function view(status: string) {
  return render(<MemoryRouter><RolloverClosePrompt quoteId="new-1" quoteNumber="Q-2027-0042" status={status} userId="u1" /></MemoryRouter>);
}

beforeEach(() => { vi.clearAllMocks(); });
afterEach(cleanup);

describe('RolloverClosePrompt', () => {
  it('opens the close dialog when this screen sends the booking, and closes the rest', async () => {
    server([READY, NONE]);
    const { rerender } = view('draft');
    expect(H.rpc).not.toHaveBeenCalled();
    rerender(<MemoryRouter><RolloverClosePrompt quoteId="new-1" quoteNumber="Q-2027-0042" status="sent" userId="u1" /></MemoryRouter>);
    const dialog = await screen.findByRole('alertdialog', { name: 'Close the rest of last season’s booking?' });
    expect(within(dialog).getByText(/Q-2026-0118 \(Cedar Bend Farms, 2026\) is still open and still holds stock/)).toBeTruthy();
    expect(within(dialog).getAllByText('150 gal').length).toBeGreaterThan(0);
    expect(within(dialog).getAllByText('Nothing left').length).toBeGreaterThan(0);
    expect(within(dialog).getByText('This can’t be undone.')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close the rest' }));
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('success', 'Q-2026-0118 closed. 120 gal and 800 lb released.'));
    const call = H.rpc.mock.calls.find(([n]) => n === 'close_rolled_over_source');
    expect(call?.[1]).toMatchObject({ p_new_quote_id: 'new-1', p_performed_by: 'u1' });
    expect(typeof call?.[1].p_idempotency_key).toBe('string');
    await waitFor(() => expect(screen.queryByTestId('rollover-banner')).toBeNull());
  });

  it('keeps a reminder after Not now, and does not reopen on its own when the booking was already sent', async () => {
    server([READY]);
    view('sent');
    const banner = await screen.findByTestId('rollover-banner');
    expect(banner.textContent).toContain('Q-2026-0118 is still open.');
    expect(banner.textContent).toContain('It holds up to 150 gal and 800 lb from last season until you close the rest.');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    fireEvent.click(within(banner).getByRole('button', { name: 'Close the rest of Q-2026-0118…' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Not now' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByTestId('rollover-banner')).toBeTruthy();
    expect(H.rpc.mock.calls.some(([n]) => n === 'close_rolled_over_source')).toBe(false);
  });

  it('names open work and links to it when the old booking cannot close yet', async () => {
    server([BLOCKED]);
    view('sent');
    const banner = await screen.findByTestId('rollover-banner');
    expect(banner.textContent).toContain('Q-2026-0118 is waiting on 1 order and 1 job.');
    fireEvent.click(within(banner).getByRole('button', { name: 'View open work on Q-2026-0118' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Last season’s booking can’t close yet' });
    expect(within(dialog).getByRole('link', { name: 'View order ORD-2026-0311' }).getAttribute('href')).toBe('/orders/o1');
    expect(within(dialog).getByRole('link', { name: 'View job JOB-2026-0087' }).getAttribute('href')).toBe('/jobs/j1');
    expect(within(dialog).queryByRole('button', { name: 'Close the rest' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Got it' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('switches to the blocked view when new work appears as the rep closes', async () => {
    // Load, then the re-read on open: both ready; the reload after the refused close finds the new work.
    server([READY, READY, BLOCKED], () => ({ data: null, error: { message: 'ROLLOVER_SOURCE_HAS_OPEN_WORK: Q-2026-0118 still has open work: ORD-2026-0311 (order, confirmed). Finish or cancel it, then close the rest.' } }));
    view('sent');
    fireEvent.click(await screen.findByRole('button', { name: 'Close the rest of Q-2026-0118…' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Close the rest' }));
    expect(await screen.findByRole('alertdialog', { name: 'Last season’s booking can’t close yet' })).toBeTruthy();
    expect(H.toast).not.toHaveBeenCalled();
  });

  it('shows only the booking on screen when an older read answers last', async () => {
    let releaseA: (v: unknown) => void = () => undefined;
    const OTHER: RolloverCloseState = { ...READY, source: { ...SOURCE, id: 'src-b', quote_number: 'Q-2026-0999' } };
    H.rpc.mockImplementation((name: string, args: { p_quote_id: string }) => {
      if (name !== 'get_rollover_close_state') throw new Error(`unexpected rpc ${name}`);
      if (args.p_quote_id === 'new-1') return new Promise((r) => { releaseA = r; });
      return Promise.resolve({ data: OTHER, error: null });
    });
    const { rerender } = view('sent');
    rerender(<MemoryRouter><RolloverClosePrompt quoteId="new-2" quoteNumber="Q-2027-0043" status="sent" userId="u1" /></MemoryRouter>);
    expect((await screen.findByTestId('rollover-banner')).textContent).toContain('Q-2026-0999 is still open.');
    releaseA({ data: READY, error: null });
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByTestId('rollover-banner').textContent).toContain('Q-2026-0999 is still open.');
    expect(screen.getByTestId('rollover-banner').textContent).not.toContain('Q-2026-0118');
  });

  it('does not reload the reminder when a close lands after the booking went back to draft', async () => {
    let finishClose: (v: unknown) => void = () => undefined;
    H.rpc.mockImplementation((name: string) => {
      if (name === 'close_rolled_over_source') return new Promise((r) => { finishClose = r; });
      return Promise.resolve({ data: READY, error: null });
    });
    const { rerender } = view('accepted');
    fireEvent.click(await screen.findByRole('button', { name: 'Close the rest of Q-2026-0118…' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Close the rest' }));
    rerender(<MemoryRouter><RolloverClosePrompt quoteId="new-1" quoteNumber="Q-2027-0042" status="draft" userId="u1" /></MemoryRouter>);
    const reads = H.rpc.mock.calls.filter(([n]) => n === 'get_rollover_close_state').length;
    finishClose({ data: { status: 'closed_short' }, error: null });
    await new Promise((r) => setTimeout(r, 0));
    expect(H.rpc.mock.calls.filter(([n]) => n === 'get_rollover_close_state').length).toBe(reads);
    expect(screen.queryByTestId('rollover-banner')).toBeNull();
  });

  it('does not claim the old booking holds stock when nothing is held', async () => {
    server([{ ...READY, lines: LINES.map((l) => ({ ...l, held: 0 })) }]);
    view('sent');
    fireEvent.click(await screen.findByRole('button', { name: 'Close the rest of Q-2026-0118…' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('Q-2026-0118 (Cedar Bend Farms, 2026) is still open.');
    expect(dialog.textContent).not.toMatch(/holds? stock|holding stock/);
  });

  it('does not open the dialog by itself when a booking drawn on in full goes back to sent', async () => {
    server([READY]);
    const { rerender } = view('accepted');
    await screen.findByTestId('rollover-banner');
    rerender(<MemoryRouter><RolloverClosePrompt quoteId="new-1" quoteNumber="Q-2027-0042" status="sent" userId="u1" /></MemoryRouter>);
    await waitFor(() => expect(H.rpc.mock.calls.filter(([n]) => n === 'get_rollover_close_state').length).toBe(2));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('drops an open dialog when the booking goes back to draft, so it does not come back with the next read', async () => {
    server([READY]);
    const { rerender } = view('sent');
    fireEvent.click(await screen.findByRole('button', { name: 'Close the rest of Q-2026-0118…' }));
    await screen.findByRole('alertdialog');
    rerender(<MemoryRouter><RolloverClosePrompt quoteId="new-1" quoteNumber="Q-2027-0042" status="draft" userId="u1" /></MemoryRouter>);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    rerender(<MemoryRouter><RolloverClosePrompt quoteId="new-1" quoteNumber="Q-2027-0042" status="accepted" userId="u1" /></MemoryRouter>);
    expect((await screen.findByTestId('rollover-banner')).textContent).toContain('Q-2026-0118 is still open.');
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('does not open the dialog by itself when the screen moves from a draft to another, sent booking', async () => {
    server([READY]);
    const { rerender } = view('draft');
    rerender(<MemoryRouter><RolloverClosePrompt quoteId="new-2" quoteNumber="Q-2027-0043" status="sent" userId="u1" /></MemoryRouter>);
    expect((await screen.findByTestId('rollover-banner')).textContent).toContain('Q-2026-0118 is still open.');
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('drops the open dialog and a late close reload when the screen moves to another booking', async () => {
    const OTHER: RolloverCloseState = { ...READY, source: { ...SOURCE, id: 'src-b', quote_number: 'Q-2026-0999' } };
    let finishClose: (v: unknown) => void = () => undefined;
    H.rpc.mockImplementation((name: string, args: { p_quote_id?: string }) => {
      if (name === 'close_rolled_over_source') return new Promise((r) => { finishClose = r; });
      return Promise.resolve({ data: args.p_quote_id === 'new-1' ? READY : OTHER, error: null });
    });
    const { rerender } = view('sent');
    fireEvent.click(await screen.findByRole('button', { name: 'Close the rest of Q-2026-0118…' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Close the rest' }));
    rerender(<MemoryRouter><RolloverClosePrompt quoteId="new-2" quoteNumber="Q-2027-0043" status="sent" userId="u1" /></MemoryRouter>);
    expect((await screen.findByTestId('rollover-banner')).textContent).toContain('Q-2026-0999 is still open.');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    const reads = H.rpc.mock.calls.filter(([n]) => n === 'get_rollover_close_state').length;
    finishClose({ data: { status: 'closed_short' }, error: null });
    await new Promise((r) => setTimeout(r, 0));
    // The old booking's close finished: no reload and no toast for it, and the banner still shows the booking on screen.
    expect(H.rpc.mock.calls.filter(([n]) => n === 'get_rollover_close_state').length).toBe(reads);
    expect(H.toast).not.toHaveBeenCalled();
    expect(screen.getByTestId('rollover-banner').textContent).toContain('Q-2026-0999 is still open.');
  });

  it('keeps the reminder on a new booking drawn on in full, without opening the dialog by itself', async () => {
    server([READY]);
    view('accepted');
    expect((await screen.findByTestId('rollover-banner')).textContent).toContain('Q-2026-0118 is still open.');
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('shows nothing until the signed-in user is known', async () => {
    server([READY]);
    render(<MemoryRouter><RolloverClosePrompt quoteId="new-1" quoteNumber="Q-2027-0042" status="sent" userId="" /></MemoryRouter>);
    await new Promise((r) => setTimeout(r, 0));
    expect(H.rpc).not.toHaveBeenCalled();
    expect(screen.queryByTestId('rollover-banner')).toBeNull();
  });

  it('re-reads when the banner is opened, so work finished elsewhere shows the close', async () => {
    server([BLOCKED, READY]);
    view('sent');
    fireEvent.click(await screen.findByRole('button', { name: 'View open work on Q-2026-0118' }));
    expect(await screen.findByRole('alertdialog', { name: 'Close the rest of last season’s booking?' })).toBeTruthy();
  });

  it('replays the close once with the same key when its reply is lost (Sol B7 r2 MED 10)', async () => {
    let calls = 0;
    const keys: string[] = [];
    H.rpc.mockImplementation(async (name: string, args: { p_idempotency_key?: string }) => {
      if (name === 'get_rollover_close_state') return { data: calls ? NONE : READY, error: null };
      calls += 1;
      keys.push(args.p_idempotency_key ?? '');
      return calls === 1 ? { data: null, error: { message: 'TypeError: Failed to fetch', code: '' } } : { data: CLOSED, error: null };
    });
    view('sent');
    fireEvent.click(await screen.findByRole('button', { name: 'Close the rest of Q-2026-0118…' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Close the rest' }));
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('success', 'Q-2026-0118 closed. 120 gal and 800 lb released.'));
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('a dismissed opening\'s late read does not release Close the rest in a newer one (Sol B7 r2 MED 11)', async () => {
    const reads: ((v: unknown) => void)[] = [];
    let n = 0;
    H.rpc.mockImplementation(() => {
      n += 1;
      return n === 1 ? Promise.resolve({ data: READY, error: null }) : new Promise((r) => { reads.push(r); });
    });
    view('sent');
    const banner = await screen.findByRole('button', { name: 'Close the rest of Q-2026-0118…' });
    fireEvent.click(banner);
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Not now' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    fireEvent.click(banner);
    const dialog = await screen.findByRole('alertdialog');
    reads[0]({ data: READY, error: null });
    await new Promise((r) => setTimeout(r, 20));
    expect((within(dialog).getByRole('button', { name: 'Close the rest' }) as HTMLButtonElement).disabled).toBe(true);
    reads[1]({ data: READY, error: null });
    await waitFor(() => expect((within(dialog).getByRole('button', { name: 'Close the rest' }) as HTMLButtonElement).disabled).toBe(false));
  });

  it('a failed re-read on open drops the dialog, and a later read does not bring it back (Sol B7 r2 MED 12)', async () => {
    let n = 0;
    H.rpc.mockImplementation(async () => {
      n += 1;
      return n === 2 ? { data: null, error: { message: 'boom', code: 'XX000' } } : { data: READY, error: null };
    });
    const r = view('sent');
    fireEvent.click(await screen.findByRole('button', { name: 'Close the rest of Q-2026-0118…' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    r.rerender(<MemoryRouter><RolloverClosePrompt quoteId="new-1" quoteNumber="Q-2027-0042" status="revised" userId="u1" /></MemoryRouter>);
    await screen.findByRole('button', { name: 'Close the rest of Q-2026-0118…' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('no toast from a close that lands after the booking went back to draft (Sol B7 r2 MED 13)', async () => {
    let finish: (v: unknown) => void = () => undefined;
    H.rpc.mockImplementation((name: string) => name === 'close_rolled_over_source'
      ? new Promise((r) => { finish = r; }) : Promise.resolve({ data: READY, error: null }));
    const r = view('sent');
    fireEvent.click(await screen.findByRole('button', { name: 'Close the rest of Q-2026-0118…' }));
    const dialog = await screen.findByRole('alertdialog');
    await waitFor(() => expect((within(dialog).getByRole('button', { name: 'Close the rest' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close the rest' }));
    r.rerender(<MemoryRouter><RolloverClosePrompt quoteId="new-1" quoteNumber="Q-2027-0042" status="draft" userId="u1" /></MemoryRouter>);
    finish({ data: CLOSED, error: null });
    await new Promise((res) => setTimeout(res, 20));
    expect(H.toast).not.toHaveBeenCalled();
  });

  it('holds Close the rest until the re-read on open answers', async () => {
    let finishRead: (v: unknown) => void = () => undefined;
    let n = 0;
    H.rpc.mockImplementation(() => {
      n += 1;
      return n === 1 ? Promise.resolve({ data: READY, error: null }) : new Promise((r) => { finishRead = r; });
    });
    view('sent');
    fireEvent.click(await screen.findByRole('button', { name: 'Close the rest of Q-2026-0118…' }));
    const dialog = await screen.findByRole('alertdialog');
    expect((within(dialog).getByRole('button', { name: 'Close the rest' }) as HTMLButtonElement).disabled).toBe(true);
    finishRead({ data: READY, error: null });
    await waitFor(() => expect((within(dialog).getByRole('button', { name: 'Close the rest' }) as HTMLButtonElement).disabled).toBe(false));
  });

  it('keeps the controls busy until the refresh after a close lands', async () => {
    let finishRead: (v: unknown) => void = () => undefined;
    let n = 0;
    H.rpc.mockImplementation((name: string) => {
      if (name === 'close_rolled_over_source') return Promise.resolve({ data: CLOSED, error: null });
      n += 1;
      // The load and the re-read on open answer ready; the refresh after the close waits.
      return n <= 2 ? Promise.resolve({ data: READY, error: null }) : new Promise((r) => { finishRead = r; });
    });
    view('sent');
    fireEvent.click(await screen.findByRole('button', { name: 'Close the rest of Q-2026-0118…' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Close the rest' }));
    await waitFor(() => expect(H.toast).toHaveBeenCalled());
    expect((screen.getByRole('button', { name: 'Close the rest of Q-2026-0118…' }) as HTMLButtonElement).disabled).toBe(true);
    finishRead({ data: NONE, error: null });
    await waitFor(() => expect(screen.queryByTestId('rollover-banner')).toBeNull());
  });

  it('on a booking in the middle of a chain, shows both what replaced it and the close for the one before', async () => {
    server([{ ...READY, replaced_by: { id: 'new-9', quote_number: 'Q-2028-0007' } }]);
    view('sent');
    expect(await screen.findByTestId('rollover-banner')).toBeTruthy();
    expect(within(screen.getByTestId('rollover-replaced')).getByRole('link', { name: 'Q-2028-0007' }).getAttribute('href')).toBe('/quotes/new-9');
  });

  it('shows a job date as its calendar day', async () => {
    server([{ ...BLOCKED, blockers: [{ kind: 'job', id: 'j1', number: 'JOB-1', status: 'scheduled', date: '2027-03-14' }] }]);
    view('sent');
    fireEvent.click(await screen.findByRole('button', { name: 'View open work on Q-2026-0118' }));
    expect((await screen.findByRole('alertdialog')).textContent).toContain('Mar 14');
  });

  it('shows the old booking what replaced it', async () => {
    server([{ role: 'source', state: 'replaced', successor: { id: 'new-9', quote_number: 'Q-2027-0042' } }]);
    view('sent');
    const line = await screen.findByTestId('rollover-replaced');
    expect(within(line).getByRole('link', { name: 'Q-2027-0042' }).getAttribute('href')).toBe('/quotes/new-9');
  });

  it('reads nothing for a draft and shows nothing when the read fails', async () => {
    view('draft');
    expect(H.rpc).not.toHaveBeenCalled();
    cleanup();
    H.rpc.mockResolvedValue({ data: null, error: { message: 'boom' } });
    view('sent');
    await waitFor(() => expect(H.rpc).toHaveBeenCalled());
    expect(screen.queryByTestId('rollover-banner')).toBeNull();
    // An empty reply (no error, no data) is caught too, not left as an unhandled rejection.
    cleanup();
    H.rpc.mockClear();
    vi.mocked(Sentry.captureException).mockClear();
    H.rpc.mockResolvedValue({ data: null, error: null });
    view('sent');
    await waitFor(() => expect(H.rpc).toHaveBeenCalled());
    await waitFor(() => expect(Sentry.captureException).toHaveBeenCalled());
    expect(screen.queryByTestId('rollover-banner')).toBeNull();
  });
});
