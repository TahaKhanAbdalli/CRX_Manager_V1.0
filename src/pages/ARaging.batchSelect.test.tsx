/**
 * ARaging.batchSelect.test.tsx — batch statements act only on the customers the table shows.
 *
 * Select All used to pick every customer on the list even when the search box hid most of
 * them, so Email Statements reached customers nobody could see. Now Select All picks the rows
 * the search leaves on screen. A ticked customer the search hides keeps the tick but is never
 * printed, emailed or counted while hidden, and the send button and confirm say how many
 * statements will go. The Last emailed column reads the
 * email log's sent statements.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

type Row = Record<string, unknown>;

const H = vi.hoisted(() => ({
  toast: vi.fn(),
  emailLog: [] as Row[],
  emailLogFails: false,
  rpcCalls: [] as Array<{ name: string; args: Record<string, unknown> }>,
  emailLogFilters: [] as unknown[][],
  sendEmail: vi.fn(),
  statementOverride: {} as Record<string, Record<string, unknown>>,
  statementError: {} as Record<string, string>,
  agingFails: false,
  agingPrepay: {} as Record<string, number>,
  reminderCandidates: [] as Row[],
}));

const reply = (rows: unknown[] = [], error: { message: string } | null = null, eqCalls?: unknown[][]) => {
  const chain: object = new Proxy({}, {
    get: (_target, prop) => (prop === 'then'
      ? (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve(error ? { data: null, error, count: null } : { data: rows, error: null, count: rows.length })
          .then(resolve, reject)
      : (...args: unknown[]) => {
        if (prop === 'eq') eqCalls?.push(args);
        return chain;
      }),
  });
  return chain;
};

const noRow = (): object => new Proxy({}, {
  get: (_t, prop) => (prop === 'then'
    ? (resolve: (v: unknown) => unknown) => resolve({ data: null, error: null })
    : () => noRow()),
});

const amounts = (n: number) => ({
  current_amount: n, days_30: 0, days_60: 0, days_90: 0, over_90: 0, total_outstanding: n,
  prepay_balance_cents: 0, open_credit_cents: 0, unavailable_reason: null,
});
const AGING = [
  { customer_id: 'c1', farm_name: 'Big Farm', ...amounts(300) },
  { customer_id: 'c2', farm_name: 'Bigger Acres', ...amounts(200) },
  { customer_id: 'c3', farm_name: 'Small Farm', ...amounts(100) },
];

vi.mock('../lib/db', async () => {
  const actual = await vi.importActual<typeof import('../lib/db')>('../lib/db');
  return {
    ...actual,
    supabase: {
      from: (table: string) => (table === 'ar_reminder_tracking'
        // Nothing sent today: maybeSingle() resolves to no row.
        ? noRow()
        : table === 'email_log'
        ? reply(H.emailLog, H.emailLogFails ? { message: 'denied' } : null, H.emailLogFilters)
        : reply()),
      rpc: (name: string, args: Record<string, unknown>) => {
        H.rpcCalls.push({ name, args });
        if (name === 'get_ar_aging') {
          return H.agingFails ? reply([], { message: 'down' }) : reply(AGING.map((r) => ({ ...r, prepay_balance_cents: H.agingPrepay[r.customer_id] ?? 0 })));
        }
        if (name === 'get_ar_reminder_candidates') return reply(H.reminderCandidates);
        // Each customer's statement carries that customer's own email and one transaction.
        if (name === 'get_detailed_statement_data') {
          const id = String(args.p_customer_id);
          if (H.statementError[id]) return reply([], { message: H.statementError[id] });
          return reply({
            customer: { id, farm_name: `Farm ${id}`, email: `${id}@example.com` },
            transactions: [{ id: `t-${id}` }],
            as_of_date: String(args.p_as_of_date), mode: String(args.p_mode),
            outstanding_balance_cents: 100, open_credit_cents: 0, prepay_available_cents: 0,
            amount_due_cents: 100, net_account_position_cents: 100,
            ...(H.statementOverride[id] ?? {}),
          } as unknown as unknown[]);
        }
        return reply();
      },
    },
  };
});
vi.mock('../lib/statementPdf', () => ({
  generateStatementPdf: vi.fn(async () => ({})),
  downloadStatementPdf: vi.fn(),
  downloadBatchStatements: vi.fn(async () => undefined),
}));
vi.mock('../lib/emailService', async () => {
  const actual = await vi.importActual<typeof import('../lib/emailService')>('../lib/emailService');
  return { ...actual, sendEmail: H.sendEmail, pdfToBase64: () => 'pdf', buildEmailHtml: () => '<p></p>' };
});
vi.mock('../lib/sentry', () => ({ Sentry: { captureException: vi.fn(), captureMessage: vi.fn() } }));
vi.mock('../lib/activityLogger', () => ({ logActivity: vi.fn() }));
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ profile: { id: 'user-1', role: 'admin', full_name: 'Admin' }, role: 'admin', deniedPages: [] }),
}));
vi.mock('../components/ui/Toast', () => ({ useToast: () => ({ toast: H.toast }) }));

import ARaging from './ARaging';

beforeEach(() => {
  vi.clearAllMocks();
  H.emailLog = [];
  H.emailLogFails = false;
  H.rpcCalls = [];
  H.statementOverride = {};
  H.statementError = {};
  H.agingFails = false;
  H.agingPrepay = {};
  H.reminderCandidates = [];
  H.emailLogFilters = [];
  H.sendEmail.mockResolvedValue({ success: true });
});
afterEach(() => cleanup());

const box = (farm: string) => screen.getByRole('checkbox', { name: `Select ${farm}` }) as HTMLInputElement;
const search = (text: string) => fireEvent.change(screen.getByRole('textbox', { name: 'Search customers...' }), { target: { value: text } });

async function renderAging() {
  render(<MemoryRouter><ARaging /></MemoryRouter>);
  await screen.findByRole('checkbox', { name: 'Select Small Farm' });
}

describe('AR Aging batch statements: Select All with a search', () => {
  it('selects only the customers the search shows', async () => {
    await renderAging();
    search('Big');
    expect(screen.queryByRole('checkbox', { name: 'Select Small Farm' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Select All 2 Shown' }));
    expect(box('Big Farm').checked).toBe(true);
    expect(box('Bigger Acres').checked).toBe(true);
    expect(screen.getByRole('button', { name: /Email 2 statements/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Batch Print \(2\)/ })).toBeTruthy();

    // Clearing the search shows the hidden customer was never selected.
    search('');
    expect(box('Small Farm').checked).toBe(false);
    expect(screen.getByRole('button', { name: /Email 2 statements/ })).toBeTruthy();
  });

  it('keeps a tick the search hides, but counts and sends only the shown customers', async () => {
    await renderAging();
    fireEvent.click(box('Big Farm'));
    fireEvent.click(box('Bigger Acres'));

    search('Bigger');
    expect(screen.getByRole('button', { name: /Email 1 statement$/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Batch Print \(1\)/ })).toBeTruthy();
    expect(screen.getByText('1 more ticked, hidden by your search')).toBeTruthy();

    search('');
    expect(box('Big Farm').checked).toBe(true);
    expect(box('Bigger Acres').checked).toBe(true);
    expect(screen.queryByText(/hidden by your search/)).toBeNull();
  });

  it('Select All with a search adds the shown customers and keeps hidden ticks', async () => {
    await renderAging();
    fireEvent.click(box('Small Farm'));
    search('Big');
    fireEvent.click(screen.getByRole('button', { name: 'Select All 2 Shown' }));
    search('');
    expect(box('Small Farm').checked).toBe(true);
    expect(box('Big Farm').checked).toBe(true);
    expect(box('Bigger Acres').checked).toBe(true);
  });

  it('Deselect All with a search clears only the shown customers', async () => {
    await renderAging();
    fireEvent.click(box('Big Farm'));
    search('Small');
    fireEvent.click(screen.getByRole('button', { name: 'Select All 1 Shown' }));
    fireEvent.click(screen.getByRole('button', { name: 'Deselect 1 Shown' }));
    search('');
    expect(box('Big Farm').checked).toBe(true);
    expect(box('Small Farm').checked).toBe(false);
  });

  it('the confirm names the count and only the shown, selected customers are emailed', async () => {
    await renderAging();
    search('Big');
    fireEvent.click(screen.getByRole('button', { name: 'Select All 2 Shown' }));
    fireEvent.click(screen.getByRole('button', { name: /Email 2 statements/ }));

    const dialog = await screen.findByRole('alertdialog', { name: 'Email Statements' });
    expect(dialog.textContent).toContain('each of the 2 selected customers');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Email 2 statements' }));

    await waitFor(() => expect(H.rpcCalls.filter((c) => c.name === 'get_detailed_statement_data')).toHaveLength(2));
    const asked = H.rpcCalls.filter((c) => c.name === 'get_detailed_statement_data').map((c) => c.args.p_customer_id);
    expect(asked.sort()).toEqual(['c1', 'c2']);
    // Each email goes to that customer's own address, logged against that customer.
    await waitFor(() => expect(H.sendEmail).toHaveBeenCalledTimes(2));
    const sent = H.sendEmail.mock.calls.map(([arg]) => [arg.to, arg.customer_id]);
    expect(sent.sort()).toEqual([['c1@example.com', 'c1'], ['c2@example.com', 'c2']]);
  });

  it('a ticked customer the search hides is never emailed or printed', async () => {
    await renderAging();
    fireEvent.click(box('Small Farm'));
    search('Big');
    fireEvent.click(screen.getByRole('button', { name: 'Select All 2 Shown' }));
    const statementCalls = () => H.rpcCalls.filter((c) => c.name === 'get_detailed_statement_data').map((c) => c.args.p_customer_id);

    fireEvent.click(screen.getByRole('button', { name: /Email 2 statements/ }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Email Statements' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Email 2 statements' }));
    await waitFor(() => expect(H.sendEmail).toHaveBeenCalledTimes(2));
    expect(H.sendEmail.mock.calls.map(([arg]) => arg.customer_id).sort()).toEqual(['c1', 'c2']);
    expect(statementCalls().sort()).toEqual(['c1', 'c2']);

    H.rpcCalls = [];
    fireEvent.click(screen.getByRole('button', { name: /Batch Print \(2\)/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Generate .* Statement/ }));
    await waitFor(() => expect(statementCalls()).toHaveLength(2));
    expect(statementCalls().sort()).toEqual(['c1', 'c2']);
  });

  it('Deselect All clears the selection when every shown customer is selected', async () => {
    await renderAging();
    search('Small');
    fireEvent.click(screen.getByRole('button', { name: 'Select All 1 Shown' }));
    fireEvent.click(screen.getByRole('button', { name: 'Deselect 1 Shown' }));
    expect(box('Small Farm').checked).toBe(false);
    expect(screen.queryByRole('button', { name: /Email \d+ statement/ })).toBeNull();
  });
});

describe('AR Aging Last emailed column', () => {
  it('shows each customer\'s newest sent statement, and none on record for the rest', async () => {
    H.emailLog = [
      { id: 'e1', customer_id: 'c1', created_at: '2026-10-01T15:00:00Z' },
      { id: 'e2', customer_id: 'c1', created_at: '2026-11-03T15:00:00Z' },
      { id: 'e3', customer_id: 'c2', created_at: '2026-09-15T15:00:00Z' },
    ];
    await renderAging();
    const rowOf = (farm: string) => box(farm).closest('tr')!;
    await waitFor(() => expect(rowOf('Big Farm').textContent).toContain('Nov 3, 2026'));
    expect(rowOf('Bigger Acres').textContent).toContain('Sep 15, 2026');
    expect(rowOf('Small Farm').textContent).toContain('None on record');
    // Only statements that actually went out count.
    expect(H.emailLogFilters).toEqual(expect.arrayContaining([['email_type', 'statement'], ['status', 'sent']]));
  });

  it('says the dates could not be loaded instead of showing never emailed', async () => {
    H.emailLogFails = true;
    await renderAging();
    await waitFor(() => expect(screen.getAllByText('Could not load')).toHaveLength(3));
    expect(screen.queryByText('None on record')).toBeNull();
  });
});

describe('AR Aging statement emails with prepayment (#3629)', () => {
  const emailAll = async () => {
    await renderAging();
    fireEvent.click(box('Big Farm'));
    fireEvent.click(box('Bigger Acres'));
    return screen;
  };

  it('uses the v2 key, and a customer with no open invoice gets no email', async () => {
    await emailAll();
    H.statementOverride.c2 = { transactions: [], outstanding_balance_cents: 0, net_account_position_cents: 0, prepay_available_cents: 5000, amount_due_cents: -5000 };
    fireEvent.click(screen.getByRole('button', { name: /Email 2 statements/ }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Email Statements' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Email 2 statements' }));
    await waitFor(() => expect(H.sendEmail).toHaveBeenCalledTimes(1));
    const arg = H.sendEmail.mock.calls[0][0];
    expect(arg.customer_id).toBe('c1');
    expect(arg.idempotency_key).toMatch(/^statement-email-c1-\d{4}-\d{2}-\d{2}-v2$/);
  });

  it('sends nothing, and names the customer, when one statement cannot be trusted', async () => {
    await emailAll();
    H.statementOverride.c2 = { amount_due_cents: 1 };
    fireEvent.click(screen.getByRole('button', { name: /Email 2 statements/ }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Email Statements' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Email 2 statements' }));
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('error', expect.stringContaining('Bigger Acres')));
    expect(H.sendEmail).not.toHaveBeenCalled();
  });

  it('Send again uses a new random id per press; the same press keeps its id', async () => {
    await emailAll();
    const press = async () => {
      fireEvent.click(screen.getByRole('button', { name: /Send again \(2\)/ }));
      const dialog = await screen.findByRole('alertdialog', { name: 'Send Statements Again' });
      fireEvent.click(within(dialog).getByRole('button', { name: /Send again/ }));
      await waitFor(() => expect(H.sendEmail).toHaveBeenCalledTimes(H.sendEmail.mock.calls.length));
    };
    await press();
    await waitFor(() => expect(H.sendEmail).toHaveBeenCalledTimes(2));
    await press();
    await waitFor(() => expect(H.sendEmail).toHaveBeenCalledTimes(4));
    const keys = H.sendEmail.mock.calls.map(([a]) => a.idempotency_key as string);
    expect(keys[0]).toMatch(/-v2-r[0-9a-f-]+$/);
    // c1 key of press 1 differs from c1 key of press 2; both customers share one id within a press.
    expect(keys[0]).not.toBe(keys[2]);
    expect(keys[0].split('-r')[1]).toBe(keys[1].split('-r')[1]);
  });

  it('names the customer when the statement cannot even be loaded, and sends nothing', async () => {
    await emailAll();
    H.statementError.c2 = 'PREPAY_BALANCE_DRIFT: out of step';
    fireEvent.click(screen.getByRole('button', { name: /Email 2 statements/ }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Email Statements' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Email 2 statements' }));
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('error', expect.stringMatching(/Bigger Acres.*stored prepayment balance doesn't match/)));
    expect(H.sendEmail).not.toHaveBeenCalled();
  });

  it('a retry after a partial failure reuses the same Send again id, so sent customers are not sent twice', async () => {
    await emailAll();
    H.sendEmail.mockImplementation(async (a: { customer_id: string }) => {
      if (a.customer_id === 'c2' && H.sendEmail.mock.calls.length <= 2) throw new Error('network');
      return { success: true };
    });
    const press = async (label: RegExp) => {
      fireEvent.click(screen.getByRole('button', { name: label }));
      const dialog = await screen.findByRole('alertdialog', { name: 'Send Statements Again' });
      fireEvent.click(within(dialog).getByRole('button', { name: /Send again/ }));
    };
    await press(/Send again \(2\)/);
    await waitFor(() => expect(H.sendEmail).toHaveBeenCalledTimes(2));
    // c1 was delivered, so only c2 is retried, under c2's same key.
    await press(/Retry the same send \(1\)/);
    await waitFor(() => expect(H.sendEmail).toHaveBeenCalledTimes(3));
    const calls = H.sendEmail.mock.calls.map(([a]) => a as { customer_id: string; idempotency_key: string });
    expect(calls[2].customer_id).toBe('c2');
    expect(calls[2].idempotency_key).toBe(calls[1].idempotency_key);
    // A clean run ends the retry: the next press is a fresh Send again with a new id.
    await waitFor(() => expect(screen.getByRole('button', { name: /Send again \(2\)/ })).toBeTruthy());
  });

  it('a retry goes to the frozen recipients even after the search filter hides one', async () => {
    await emailAll();
    H.sendEmail.mockImplementation(async (a: { customer_id: string }) => {
      if (a.customer_id === 'c2' && H.sendEmail.mock.calls.length <= 2) throw new Error('network');
      return { success: true };
    });
    fireEvent.click(screen.getByRole('button', { name: /Send again \(2\)/ }));
    fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Send Statements Again' })).getByRole('button', { name: /Send again/ }));
    await waitFor(() => expect(H.sendEmail).toHaveBeenCalledTimes(2));
    search('Big Farm'); // only c1 is shown now
    fireEvent.click(await screen.findByRole('button', { name: /Retry the same send \(1\)/ }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Send Statements Again' });
    // The confirm names the frozen customer and date, not "visible customers".
    expect(dialog.textContent).toContain('Bigger Acres');
    expect(dialog.textContent).toMatch(/statement date stays \d/);
    expect(dialog.textContent).not.toContain('Only customers shown in the list');
    fireEvent.click(within(dialog).getByRole('button', { name: /Send again/ }));
    await waitFor(() => expect(H.sendEmail).toHaveBeenCalledTimes(3));
    const calls = H.sendEmail.mock.calls.map(([x]) => x as { customer_id: string; idempotency_key: string });
    expect(calls[2].customer_id).toBe('c2');
    expect(calls[2].idempotency_key).toBe(calls[1].idempotency_key);
  });

  it('an empty statement for the wrong customer, or no statement at all, stops the batch and names the customer', async () => {
    await emailAll();
    H.statementOverride.c2 = { transactions: [], customer: { id: 'someone-else', farm_name: 'X', email: 'x@example.com' } };
    fireEvent.click(screen.getByRole('button', { name: /Email 2 statements/ }));
    fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Email Statements' })).getByRole('button', { name: 'Email 2 statements' }));
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('error', expect.stringMatching(/Bigger Acres/)));
    expect(H.sendEmail).not.toHaveBeenCalled();
  });

  it('changing the date and back after a partial send still retries with the same id', async () => {
    await emailAll();
    H.sendEmail.mockImplementation(async (a: { customer_id: string }) => {
      if (a.customer_id === 'c2' && H.sendEmail.mock.calls.length <= 2) throw new Error('network');
      return { success: true };
    });
    const press = async (label: RegExp) => {
      fireEvent.click(screen.getByRole('button', { name: label }));
      const dialog = await screen.findByRole('alertdialog', { name: 'Send Statements Again' });
      fireEvent.click(within(dialog).getByRole('button', { name: /Send again/ }));
    };
    await press(/Send again \(2\)/);
    await waitFor(() => expect(H.sendEmail).toHaveBeenCalledTimes(2));
    const date = document.querySelector('input[type="date"]') as HTMLInputElement;
    const original = date.value;
    fireEvent.change(date, { target: { value: '2026-01-01' } });
    await waitFor(() => expect(document.querySelector('input[type="date"]')).toBeTruthy());
    fireEvent.change(document.querySelector('input[type="date"]') as HTMLInputElement, { target: { value: original } });
    await screen.findByRole('checkbox', { name: 'Select Small Farm' });
    await press(/Retry the same send \(1\)/);
    await waitFor(() => expect(H.sendEmail).toHaveBeenCalledTimes(3));
    const keys = H.sendEmail.mock.calls.map(([a]) => a.idempotency_key as string);
    expect(keys[2]).toBe(keys[1]);
  });

  const partialResend = async () => {
    await emailAll();
    H.sendEmail.mockImplementation(async (a: { customer_id: string }) => {
      if (a.customer_id === 'c2' && H.sendEmail.mock.calls.length <= 2) throw new Error('network');
      return { success: true };
    });
    fireEvent.click(screen.getByRole('button', { name: /Send again \(2\)/ }));
    fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Send Statements Again' })).getByRole('button', { name: /Send again/ }));
    await waitFor(() => expect(H.sendEmail).toHaveBeenCalledTimes(2));
    await screen.findByRole('button', { name: /Retry the same send \(1\)/ });
  };

  it('opening and cancelling the plain Email dialog keeps a pending retry and its id', async () => {
    await partialResend();
    fireEvent.click(screen.getByRole('button', { name: /Email 2 statements/ }));
    const plain = await screen.findByRole('alertdialog', { name: 'Email Statements' });
    fireEvent.click(within(plain).getByRole('button', { name: /Cancel/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Retry the same send \(1\)/ }));
    fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Send Statements Again' })).getByRole('button', { name: /Send again/ }));
    await waitFor(() => expect(H.sendEmail).toHaveBeenCalledTimes(3));
    const keys = H.sendEmail.mock.calls.map(([a]) => a.idempotency_key as string);
    expect(keys[2]).toBe(keys[1]);
  });

  it('a pending retry stays reachable when the search hides every selected customer', async () => {
    await partialResend();
    search('no such farm');
    fireEvent.click(await screen.findByRole('button', { name: /Retry the same send \(1\)/ }));
    fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Send Statements Again' })).getByRole('button', { name: /Send again/ }));
    await waitFor(() => expect(H.sendEmail).toHaveBeenCalledTimes(3));
    expect(H.sendEmail.mock.calls[2][0].customer_id).toBe('c2');
  });

  it('a retry never rebuilds an already-delivered statement, so it cannot block the undelivered one', async () => {
    await partialResend();
    H.statementError.c1 = 'HISTORICAL_BALANCE_RECONSTRUCTION_UNAVAILABLE: paid after the cutoff';
    H.rpcCalls = [];
    fireEvent.click(screen.getByRole('button', { name: /Retry the same send \(1\)/ }));
    fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Send Statements Again' })).getByRole('button', { name: /Send again/ }));
    await waitFor(() => expect(H.sendEmail).toHaveBeenCalledTimes(3));
    expect(H.rpcCalls.filter((c) => c.name === 'get_detailed_statement_data').map((c) => c.args.p_customer_id)).toEqual(['c2']);
  });

  it('a retried customer now skipped (no email) keeps the retry open and says to check the email log', async () => {
    await partialResend();
    H.statementOverride.c2 = { customer: { id: 'c2', farm_name: 'Farm c2', email: null } };
    fireEvent.click(screen.getByRole('button', { name: /Retry the same send \(1\)/ }));
    fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Send Statements Again' })).getByRole('button', { name: /Send again/ }));
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('error', expect.stringMatching(/earlier email may have reached them: check the email log/)));
    expect(H.sendEmail).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: /Retry the same send \(1\)/ })).toBeTruthy();
  });

  it('a statement that cannot be built is named on screen but never in what goes to Sentry', async () => {
    const { Sentry } = await import('../lib/sentry');
    await emailAll();
    H.statementError.c2 = 'PREPAY_BALANCE_DRIFT: out of step';
    fireEvent.click(screen.getByRole('button', { name: /Email 2 statements/ }));
    fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Email Statements' })).getByRole('button', { name: 'Email 2 statements' }));
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('error', expect.stringContaining('Bigger Acres')));
    const reported = JSON.stringify([
      ...vi.mocked(Sentry.captureException).mock.calls.map(([e, ctx]) => [e instanceof Error ? e.message : e, ctx]),
      ...vi.mocked(Sentry.captureMessage).mock.calls,
    ]);
    expect(reported).not.toContain('Bigger Acres');
    expect(reported).toContain('c2');
  });

  it('batch print stops on an empty statement for the wrong customer instead of skipping it', async () => {
    const { downloadBatchStatements } = await import('../lib/statementPdf');
    await emailAll();
    H.statementOverride.c2 = { transactions: [], customer: { id: 'someone-else', farm_name: 'X', email: 'x@example.com' } };
    fireEvent.click(screen.getByRole('button', { name: /Batch Print \(2\)/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Generate .* Statement/ }));
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('error', expect.any(String)));
    expect(downloadBatchStatements).not.toHaveBeenCalled();
  });
});

describe('AR Aging reminders with prepayment (#3629)', () => {
  const remind = async () => {
    fireEvent.click(screen.getByRole('button', { name: /Send AR Reminders/ }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getAllByRole('button').slice(-1)[0]);
  };
  const candidate = (id: string, cents: number, prepay = 0) => ({
    customer_id: id, farm_name: `Farm ${id}`, email: `${id}@example.com`, total_balance: cents / 100,
    max_days_past_due: 40, open_credit_cents: 0, prepay_balance_cents: prepay, invoices: [{ invoice_number: `INV-${id}`, balance_cents: cents, days_past_due: 40 }],
  });

  it('holds a customer whose prepayment covers the overdue total, and still reminds one it only partly covers', async () => {
    H.reminderCandidates = [candidate('c1', 300, 300), candidate('c2', 200, 50)];
    await renderAging();
    await remind();
    await waitFor(() => expect(H.sendEmail).toHaveBeenCalledTimes(1));
    expect(H.sendEmail.mock.calls[0][0].customer_id).toBe('c2');
  });

  it('uses the reminder RPC prepayment, not the page load: aging says 0, the RPC says prepay covers it', async () => {
    H.agingPrepay = { c1: 0 };
    H.reminderCandidates = [candidate('c1', 300, 300)];
    await renderAging();
    await remind();
    await waitFor(() => expect(H.rpcCalls.some((c) => c.name === 'get_ar_reminder_candidates')).toBe(true));
    await waitFor(() => expect(H.toast).toHaveBeenCalled());
    expect(H.sendEmail).not.toHaveBeenCalled();
  });

  it('pauses reminders when the As of Date is not today, because the prepayment hold reads that date', async () => {
    H.reminderCandidates = [candidate('c1', 300)];
    await renderAging();
    fireEvent.change(document.querySelector('input[type="date"]') as HTMLInputElement, { target: { value: '2026-01-01' } });
    const button = await waitFor(() => {
      const b = screen.getByRole('button', { name: /Send AR Reminders/ }) as HTMLButtonElement;
      expect(b.disabled).toBe(true);
      return b;
    });
    expect(button.title).toMatch(/set the As of Date to today/i);
    expect(H.rpcCalls.some((c) => c.name === 'get_ar_reminder_candidates')).toBe(false);
  });

  it('refuses to send reminders when the aging list failed to load', async () => {
    H.agingFails = true;
    H.reminderCandidates = [candidate('c1', 300)];
    render(<MemoryRouter><ARaging /></MemoryRouter>);
    await waitFor(() => expect(H.toast).toHaveBeenCalledWith('error', 'Failed to load AR aging data'));
    const button = screen.getByRole('button', { name: /Send AR Reminders/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(H.sendEmail).not.toHaveBeenCalled();
    expect(H.rpcCalls.some((c) => c.name === 'get_ar_reminder_candidates')).toBe(false);
  });
});
