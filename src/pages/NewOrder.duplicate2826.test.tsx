// Acceptance tests for #2826 (contract: docs/plans/2026-12-13-new-order-one-sale-per-draft-CONTRACT.md).
// Each test describes what must hold AFTER the fix; the ones marked "fails today" fail on current staging because
// New Order derives its retry key from the editable form and keeps it only in memory.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { IDBFactory } from 'fake-indexeddb';
import NewOrder from './NewOrder';
import { BelowCostApprovalHandledError } from '../lib/belowCostApproval';
import { markDraftFinished } from '../lib/newOrderIntent';

type RpcCall = { name: string; args: Record<string, unknown> };
type RpcReply = { data: unknown; error: unknown };

const H = vi.hoisted(() => {
  const customer = { id: 'cust-1', name: 'Test Farm', farm_name: 'Test Farm', assigned_tier: 1, assigned_sales_rep: 'rep-1' };
  const reps = [{ id: 'rep-1', full_name: 'Test Rep One' }, { id: 'rep-2', full_name: 'Test Rep Two' }];
  function builder(rows: unknown[]): unknown {
    const result = { data: rows, error: null, count: rows.length };
    const proxy: unknown = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === 'then') return (resolve: (v: unknown) => unknown) => resolve(result);
        if (prop === 'single' || prop === 'maybeSingle') return () => Promise.resolve({ data: null, error: null });
        return () => proxy;
      },
      apply: () => proxy,
    });
    return proxy;
  }
  return {
    customer,
    reps,
    builder,
    calls: [] as Array<{ name: string; args: Record<string, unknown> }>,
    // What the next create_* call answers; a function may return a pending promise to hold the reply.
    createReplies: [] as Array<() => Promise<{ data: unknown; error: unknown }>>,
    creditCheck: vi.fn(),
    toast: { toast: vi.fn() },
    navigate: vi.fn(),
    isPhone: { value: false },
    // Runs the send like the real below-cost prompt does: first with no reason; a test swaps it to back out.
    approval: vi.fn(),
    // Simulates the page dying between 4.2 step 1 (draft) and step 2 (resolve the saved request).
    crashAfterDraft: { armed: false, reads: 0 },
    // The Direct over-limit follow-up after a save; a test may hold it to type during the post-save work.
    creditNotice: vi.fn(() => Promise.resolve()),
  };
});

vi.mock('../lib/db', async (importOriginal) => {
  const supabase = {
    from: (table: string) => H.builder(table === 'customers' ? [H.customer] : table === 'profile_public_view' ? H.reps : []),
    rpc: (name: string, args: Record<string, unknown> = {}) => {
      H.calls.push({ name, args });
      if (name.startsWith('create_')) {
        const reply = H.createReplies.shift();
        return reply ? reply() : Promise.resolve({ data: { order_id: 'order-default', order_number: 'SO-1' }, error: null });
      }
      return H.builder([]);
    },
  };
  return { ...(await importOriginal<Record<string, unknown>>()), supabase, supabaseUntyped: supabase, assertRpcResult: (d: unknown) => d };
});
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ profile: { id: 'u1', role: 'admin', full_name: 'Test Rep One' } }) }));
vi.mock('../components/ui/Toast', () => ({ useToast: () => H.toast }));
vi.mock('../lib/sentry', () => ({ Sentry: { captureException: vi.fn(), addBreadcrumb: vi.fn() } }));
vi.mock('../hooks/useGuardrails', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useCreditLimitCheck: () => ({ warning: null, check: H.creditCheck, dismiss: () => {} }),
}));
vi.mock('../lib/creditLimit', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  warnIfSavedDirectOrderOverCreditLimit: () => H.creditNotice(),
}));
vi.mock('../hooks/useIsPhone', () => ({ useIsPhone: () => H.isPhone.value }));
vi.mock('../contexts/BelowCostApprovalContext', () => ({ useBelowCostApproval: () => ({ runWithBelowCostApproval: H.approval }) }));
vi.mock('../lib/newOrderIntent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/newOrderIntent')>();
  return {
    ...actual,
    readStoredDraftId: () => {
      // The first read after a create cleared the saved draft: the check right after the clear (the screen also reads on render).
      if (H.crashAfterDraft.armed && H.calls.some((call) => call.name.startsWith('create_'))
        && window.localStorage.getItem('crx_form_draft_new-order') === null) {
        H.crashAfterDraft.armed = false;
        H.crashAfterDraft.reads += 1;
        throw new Error('page died');
      }
      return actual.readStoredDraftId();
    },
  };
});
vi.mock('../lib/openBookings', () => ({ fetchOpenBookings: () => Promise.resolve([]) }));
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useNavigate: () => H.navigate,
}));

const DRAFT_KEY = 'crx_form_draft_new-order';
const ORIGINAL_NOTES = 'The order that was sent';
const EDITED_NOTES = 'Newer draft after the order was sent';
// The reply a dropped connection gives: no Postgres code, so the outcome is unknown.
const lostReply = (): Promise<RpcReply> => Promise.resolve({ data: null, error: { message: 'TypeError: Failed to fetch', details: '', hint: '', code: '' } });
const savedReply = (orderId: string) => () => Promise.resolve({ data: { order_id: orderId, order_number: 'SO-1' }, error: null });

const createCalls = (): RpcCall[] => H.calls.filter((call) => call.name.startsWith('create_'));
const savedNotes = (): string | null => {
  const raw = window.localStorage.getItem(DRAFT_KEY);
  return raw ? (JSON.parse(raw) as { data: { notes?: string } }).data.notes ?? null : null;
};

function seedDraft(notes = ORIGINAL_NOTES) {
  window.localStorage.setItem(DRAFT_KEY, JSON.stringify({
    savedAt: Date.now(),
    data: {
      customerId: 'cust-1', orderName: '', orderDate: '2026-12-13', customerPoNumber: '', notes, priceLater: false,
      items: [{
        _key: 'k1', product_id: 'prod-1', product_name: 'Invented Product', quantity: 2, price_per_unit: 10, unit_cost: 5,
        unit_size: null, notes: null, profit: 10, net_margin: 50, total_price: 20, price_override: null,
      }],
    },
  }));
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/orders/new']}>
      <NewOrder />
    </MemoryRouter>,
  );
}

async function openFilledForm() {
  const view = renderPage();
  // The rep fills from the customer after the draft restores; Create is refused until then.
  await screen.findByText("From Test Farm's assigned rep.", undefined, { timeout: 8000 });
  return view;
}

const press = () => fireEvent.click(screen.getByRole('button', { name: 'Create Order' }));
const finish = () => fireEvent.click(screen.getByRole('button', { name: 'Finish previous order' }));
// After an unconfirmed create the screen offers Finish previous order and switches Create off (Mason D1 = B).
const waitForFinishButton = async () => {
  await waitFor(() => expect(screen.getByRole('button', { name: 'Finish previous order' })).toBeEnabled());
  expect(screen.getByRole('button', { name: 'Create Order' })).toBeDisabled();
};
const savedDraft = (): Record<string, unknown> | null => {
  const raw = window.localStorage.getItem(DRAFT_KEY);
  return raw ? (JSON.parse(raw) as { data: Record<string, unknown> }).data : null;
};
const notesField = () => screen.getByPlaceholderText('Additional notes...');

describe('NewOrder: one sale per draft when the reply is lost (#2826)', () => {
  beforeEach(() => {
    H.calls.length = 0;
    H.createReplies.length = 0;
    H.navigate.mockReset();
    H.toast.toast.mockReset();
    H.creditCheck.mockReset();
    H.creditCheck.mockResolvedValue(true);
    H.isPhone.value = false;
    H.approval.mockReset();
    H.approval.mockImplementation((attempt: (reason: string | null, detail: null) => Promise<unknown>) => attempt(null, null));
    H.crashAfterDraft.armed = false;
    H.crashAfterDraft.reads = 0;
    H.creditNotice.mockReset();
    H.creditNotice.mockImplementation(() => Promise.resolve());
    window.localStorage.clear();
    window.sessionStorage.clear();
    globalThis.indexedDB = new IDBFactory();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    cleanup();
    // Let the closed page's last storage writes land now, so they cannot leak into the next test.
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  // Fails today: the retry key is minted from the edited form, so an edit gives a new key and a second sale.
  it('retries with the first key and the first request after the notes are edited', async () => {
    seedDraft();
    H.createReplies.push(lostReply, savedReply('order-1'));
    await openFilledForm();
    press();
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    await waitForFinishButton();

    fireEvent.change(notesField(), { target: { value: EDITED_NOTES } });
    finish();
    await waitFor(() => expect(createCalls()).toHaveLength(2));

    const [first, second] = createCalls();
    expect(second.args.p_idempotency_key).toBe(first.args.p_idempotency_key);
    expect(second.args.p_notes).toBe(ORIGINAL_NOTES);
    // The edited notes are not in the order that was sent: they stay as a draft, the page stays put, a link says where the order is.
    await waitFor(() => expect(savedNotes()).toBe(EDITED_NOTES));
    await waitFor(() => expect(H.toast.toast).toHaveBeenCalledWith('warning', expect.stringMatching(/newer changes stay/i)));
    expect(H.navigate).not.toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: 'Open the order' })).toBeTruthy();
  });

  // Luna MED1: two tabs racing Direct against Rush with no lock API: only one create is ever sent.
  it('sends only one create when Direct and Rush race in two tabs without the lock API', async () => {
    seedDraft();
    Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true });
    H.createReplies.push(lostReply, lostReply);
    let releaseA!: (ok: boolean) => void;
    const tabA = await openFilledForm();
    // Tab A (Direct) is held in its credit check; tab B (Rush) goes through meanwhile.
    H.creditCheck.mockImplementationOnce(() => new Promise<boolean>((resolve) => { releaseA = resolve; }));
    fireEvent.click(within(tabA.container).getByRole('button', { name: 'Create Order' }));
    await waitFor(() => expect(H.creditCheck).toHaveBeenCalledTimes(1));
    const tabB = renderPage();
    await within(tabB.container).findByText("From Test Farm's assigned rep.", undefined, { timeout: 8000 });
    fireEvent.click(within(tabB.container).getByRole('checkbox', { name: /Ship now, price later/ }));
    fireEvent.click(within(tabB.container).getByRole('button', { name: 'Create Order' }));
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    await act(async () => { releaseA(true); });
    await waitFor(() => expect(H.toast.toast).toHaveBeenCalledWith('error', expect.stringMatching(/already waiting|nothing was sent/i)));
    expect(createCalls().map((call) => call.name)).toEqual(['create_rush_order']);
    Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true });
  });

  // Luna MED2: a marker older than the old 48 hour limit still refuses a second sale from a tab left open.
  it('a draft turned into an order days ago still refuses a Create', async () => {
    seedDraft();
    await openFilledForm();
    await waitFor(() => expect(savedDraft()?.draftId).toBeTruthy());
    const draftId = String(savedDraft()?.draftId);
    window.localStorage.setItem('crx_new_order_finished', JSON.stringify({ [draftId]: { orderId: 'order-7', atMs: Date.now() - 5 * 24 * 60 * 60 * 1000 } }));
    press();
    await waitFor(() => expect(H.toast.toast).toHaveBeenCalledWith('warning', expect.stringMatching(/already created/i)));
    expect(createCalls()).toHaveLength(0);
  });

  // Fails today: the key lives in a useRef Map, so a reload (remount) forgets it.
  it('retries with the first key after a reload (remount), without a fresh credit check', async () => {
    seedDraft();
    H.createReplies.push(lostReply, savedReply('order-1'));
    const first = await openFilledForm();
    press();
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    first.unmount();
    H.creditCheck.mockClear();

    await openFilledForm();
    await waitForFinishButton();
    finish();
    await waitFor(() => expect(createCalls()).toHaveLength(2));
    const [sent, retried] = createCalls();
    expect(retried.args.p_idempotency_key).toBe(sent.args.p_idempotency_key);
    expect(retried.args).toEqual(sent.args);
    // Finishing an order that may already exist must not be blocked or repriced by a new over-limit check.
    expect(H.creditCheck).not.toHaveBeenCalled();
    await waitFor(() => expect(H.navigate).toHaveBeenCalledWith('/orders/order-1'));
  });

  // Fails today: flipping to "Ship now, price later" sends the key's retry to create_rush_order, a second sale.
  it('after a lost Direct create, switching to Rush retries the Direct request only', async () => {
    seedDraft();
    H.createReplies.push(lostReply, savedReply('order-1'));
    await openFilledForm();
    press();
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    await waitForFinishButton();

    fireEvent.change(screen.getByLabelText(/Requested delivery/), { target: { value: '2026-12-29' } });
    fireEvent.change(screen.getByPlaceholderText('e.g., PO-12345'), { target: { value: 'PO-NEW' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /Ship now, price later/ }));
    finish();
    await waitFor(() => expect(createCalls()).toHaveLength(2));

    // Mode, PO and delivery date changed after the send; the retry is still the first request, byte for byte.
    expect(createCalls()[1].args).toEqual(createCalls()[0].args);
    expect(createCalls().map((call) => call.name)).toEqual([
      'create_direct_order_with_credit_notice',
      'create_direct_order_with_credit_notice',
    ]);
    expect(createCalls()[1].args.p_idempotency_key).toBe(createCalls()[0].args.p_idempotency_key);
    // The form was edited after the send, so the page stays and says so (MED3).
    await waitFor(() => expect(H.toast.toast).toHaveBeenCalledWith('warning', expect.stringMatching(/newer changes stay/i)));
    expect(H.navigate).not.toHaveBeenCalled();
  });

  // Fails today: handleSave awaits the credit check before it marks the screen as saving, so a second click starts a
  // second save (and a second credit check).
  it('ignores a second Create press while the credit check is still running', async () => {
    seedDraft();
    let finishCheck!: (ok: boolean) => void;
    H.creditCheck.mockImplementation(() => new Promise<boolean>((resolve) => { finishCheck = resolve; }));
    H.createReplies.push(savedReply('order-1'));
    await openFilledForm();

    // Both clicks land before React redraws the button as disabled, as a fast double click does.
    const createButton = screen.getByRole('button', { name: 'Create Order' });
    act(() => { createButton.click(); createButton.click(); });
    // The check starts after the saved-request read, a few ticks after the click.
    await waitFor(() => expect(H.creditCheck).toHaveBeenCalled());
    await act(async () => { finishCheck(true); });
    await waitFor(() => expect(createCalls().length).toBeGreaterThan(0));

    expect(H.creditCheck).toHaveBeenCalledTimes(1);
    expect(createCalls()).toHaveLength(1);
    await waitFor(() => expect(H.navigate).toHaveBeenCalledWith('/orders/order-1'));
  });

  // Fails today: a delayed success clears the newer draft and navigates away from the form being edited.
  it('a late reply does not clear a newer draft or navigate away from it', async () => {
    seedDraft();
    let deliverReply!: () => void;
    H.createReplies.push(() => new Promise<RpcReply>((resolve) => {
      deliverReply = () => resolve({ data: { order_id: 'order-1', order_number: 'SO-1' }, error: null });
    }));
    await openFilledForm();
    press();
    await waitFor(() => expect(createCalls()).toHaveLength(1));

    fireEvent.change(notesField(), { target: { value: EDITED_NOTES } });
    await waitFor(() => expect(savedNotes()).toBe(EDITED_NOTES));
    await act(async () => { deliverReply(); });

    await waitFor(() => expect(screen.getByRole('button', { name: 'Create Order' })).toBeEnabled());
    expect(savedNotes()).toBe(EDITED_NOTES);
    expect(H.navigate).not.toHaveBeenCalledWith('/orders/order-1');
    // The person is told where the order is instead.
    expect(H.toast.toast).toHaveBeenCalledWith(expect.stringMatching(/warning|info|success/), expect.stringMatching(/SO-1|order-1|earlier/i));
  });

  // Fails today: after 23 hours the request is no longer safe to resend, but today's screen resends it anyway.
  it('stops after the safe retry window and says to check Orders', async () => {
    seedDraft();
    H.createReplies.push(lostReply);
    await openFilledForm();
    press();
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    await waitForFinishButton();

    const realNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(realNow + 24 * 60 * 60 * 1000);
    await act(async () => { finish(); });

    await waitFor(() => expect(screen.getAllByText(/check Orders/i).length).toBeGreaterThan(0));
    expect(createCalls()).toHaveLength(1);
  });

  // Passes today and must keep passing: a refusal that provably saved nothing starts fresh with the corrected form.
  it('after a definitive refusal, the corrected form is sent under a new key', async () => {
    seedDraft();
    H.createReplies.push(
      () => Promise.resolve({ data: null, error: { message: 'new row violates check constraint', details: '', hint: '', code: '23514' } }),
      savedReply('order-2'),
    );
    await openFilledForm();
    press();
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create Order' })).toBeEnabled());

    fireEvent.change(notesField(), { target: { value: EDITED_NOTES } });
    press();
    await waitFor(() => expect(createCalls()).toHaveLength(2));
    const [refused, corrected] = createCalls();
    expect(corrected.args.p_idempotency_key).not.toBe(refused.args.p_idempotency_key);
    expect(corrected.args.p_notes).toBe(EDITED_NOTES);
    await waitFor(() => expect(H.navigate).toHaveBeenCalledWith('/orders/order-2'));
  });

  // P7/P8/P11: the key belongs to the RPC it is sent to (the server's stuck-request clear looks the receipt up by it).
  it('names the key after the Direct RPC', async () => {
    seedDraft();
    H.createReplies.push(savedReply('order-1'));
    await openFilledForm();
    press();
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    expect(String(createCalls()[0].args.p_idempotency_key)).toMatch(/^create_direct_order:u1:/);
  });

  it('names the key after the Rush RPC when price-later is on', async () => {
    seedDraft();
    H.createReplies.push(savedReply('order-2'));
    await openFilledForm();
    fireEvent.click(screen.getByRole('checkbox', { name: /Ship now, price later/ }));
    press();
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    expect(createCalls()[0].name).toBe('create_rush_order');
    expect(String(createCalls()[0].args.p_idempotency_key)).toMatch(/^create_rush_order:u1:/);
  });

  // P9: backing out of the below-cost prompt sent nothing, so nothing stays locked and the next press is a new sale.
  it('backing out of the below-cost prompt leaves nothing saved, and the next press uses a new key', async () => {
    seedDraft();
    H.createReplies.push(savedReply('order-1'));
    H.approval.mockRejectedValueOnce(new BelowCostApprovalHandledError());
    await openFilledForm();
    press();
    await waitFor(() => expect(H.approval).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create Order' })).toBeEnabled());
    expect(screen.queryByRole('button', { name: 'Finish previous order' })).toBeNull();
    expect(createCalls()).toHaveLength(0);

    press();
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    await waitFor(() => expect(H.navigate).toHaveBeenCalledWith('/orders/order-1'));
  });

  // P10: the server already holds this key with an order; the screen opens that order and settles the saved request.
  it('opens the already-saved order when the server reports the key was used (mismatch with an order id)', async () => {
    seedDraft();
    H.createReplies.push(
      lostReply,
      () => Promise.resolve({ data: null, error: { message: 'IDEMPOTENCY_INTENT_MISMATCH', details: JSON.stringify({ operation: 'create_direct_order', result: { order_id: 'order-9' } }), hint: '', code: 'P0001' } }),
    );
    await openFilledForm();
    press();
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    await waitForFinishButton();
    finish();
    await waitFor(() => expect(H.navigate).toHaveBeenCalledWith('/orders/order-9'));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Finish previous order' })).toBeNull());
  });

  // P19: a refusal on a RETRY does not prove the first send failed, so the saved request stays and keeps its key.
  it('keeps the saved request and its key after a refusal on a retry', async () => {
    seedDraft();
    H.createReplies.push(
      lostReply,
      () => Promise.resolve({ data: null, error: { message: 'permission denied', details: '', hint: '', code: '42501' } }),
      savedReply('order-1'),
    );
    await openFilledForm();
    press();
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    await waitForFinishButton();
    finish();
    await waitFor(() => expect(createCalls()).toHaveLength(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Finish previous order' })).toBeEnabled());
    finish();
    await waitFor(() => expect(createCalls()).toHaveLength(3));
    const keys = createCalls().map((call) => call.args.p_idempotency_key);
    expect(new Set(keys).size).toBe(1);
    await waitFor(() => expect(H.navigate).toHaveBeenCalledWith('/orders/order-1'));
  });

  // P18: the page dies after the new draft is saved but before the saved request is settled; Finish still resends the
  // same request under the same key, so the server answers with the order it already holds.
  it('after a crash between saving the draft and settling the request, Finish resends the same request', async () => {
    seedDraft();
    H.createReplies.push(savedReply('order-1'), savedReply('order-1'));
    H.crashAfterDraft.armed = true;
    const first = await openFilledForm();
    press();
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    await waitFor(() => expect(H.toast.toast).toHaveBeenCalledWith('warning', expect.stringMatching(/could not finish updating/)), { timeout: 3000 });
    first.unmount();
    H.crashAfterDraft.armed = false;

    // The draft was already cleared, so the reloaded page is empty; Finish still has the saved request.
    renderPage();
    await screen.findByRole('button', { name: 'Finish previous order' });
    await waitForFinishButton();
    finish();
    await waitFor(() => expect(createCalls()).toHaveLength(2));
    expect(createCalls()[1].args).toEqual(createCalls()[0].args);
  });

  // P20: edits made while the first reply is still on its way (date, name, a half-filled line, price-later) all stay.
  it('keeps every edit made while the reply was on its way, and does not navigate', async () => {
    seedDraft();
    let deliverReply!: () => void;
    H.createReplies.push(() => new Promise<RpcReply>((resolve) => {
      deliverReply = () => resolve({ data: { order_id: 'order-1', order_number: 'SO-1' }, error: null });
    }));
    await openFilledForm();
    press();
    await waitFor(() => expect(createCalls()).toHaveLength(1));

    fireEvent.change(screen.getByPlaceholderText('e.g., Corn Burndown'), { target: { value: 'Newer name' } });
    fireEvent.change(screen.getByLabelText(/Requested delivery/), { target: { value: '2026-12-20' } });
    fireEvent.click(screen.getByRole('button', { name: /Add Item/ }));
    await waitFor(() => expect(savedDraft()?.requestedDeliveryDate).toBe('2026-12-20'));
    await act(async () => { deliverReply(); });

    await waitFor(() => expect(screen.getByRole('button', { name: 'Create Order' })).toBeEnabled());
    expect(H.navigate).not.toHaveBeenCalledWith('/orders/order-1');
    expect(savedDraft()?.orderName).toBe('Newer name');
    expect(savedDraft()?.requestedDeliveryDate).toBe('2026-12-20');
    expect(screen.getByPlaceholderText('e.g., Corn Burndown')).toHaveValue('Newer name');
  });

  // P17: another tab already finished this draft; this stale tab sends nothing and says so.
  it('a stale tab whose draft was already finished sends nothing and says the order exists', async () => {
    seedDraft();
    await openFilledForm();
    await waitFor(() => expect(savedDraft()?.draftId).toBeTruthy());
    markDraftFinished(String(savedDraft()?.draftId), 'order-5');
    press();
    await waitFor(() => expect(H.toast.toast).toHaveBeenCalledWith('warning', expect.stringMatching(/already created/i)));
    expect(createCalls()).toHaveLength(0);
  });

  // MED-1: an edit made while the credit check is held belongs to a newer draft: it survives and the page stays put.
  it('keeps an edit made while the credit check is held, and does not navigate', async () => {
    seedDraft();
    let finishCheck!: (ok: boolean) => void;
    H.creditCheck.mockImplementation(() => new Promise<boolean>((resolve) => { finishCheck = resolve; }));
    H.createReplies.push(savedReply('order-1'));
    await openFilledForm();
    press();
    await waitFor(() => expect(H.creditCheck).toHaveBeenCalled());
    fireEvent.change(notesField(), { target: { value: EDITED_NOTES } });
    await waitFor(() => expect(savedNotes()).toBe(EDITED_NOTES));
    await act(async () => { finishCheck(true); });
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    expect(createCalls()[0].args.p_notes).toBe(ORIGINAL_NOTES);
    await waitFor(() => expect(H.toast.toast).toHaveBeenCalledWith('warning', expect.stringMatching(/newer changes stay/i)));
    expect(H.navigate).not.toHaveBeenCalled();
    expect(savedNotes()).toBe(EDITED_NOTES);
    expect(notesField()).toHaveValue(EDITED_NOTES);
  });

  // MED-6: with no readable browser storage nothing may be sent (fail closed, like Quick Receive).
  it('sends nothing when this browser cannot save the request first', async () => {
    seedDraft();
    await openFilledForm();
    globalThis.indexedDB = undefined as unknown as IDBFactory;
    press();
    await waitFor(() => expect(H.toast.toast).toHaveBeenCalledWith('error', expect.stringMatching(/nothing was sent/i)));
    expect(createCalls()).toHaveLength(0);
  });

  // MED-5: a reply that lands after the person left New Order never pulls them back.
  it('a late success after leaving the page does not navigate', async () => {
    seedDraft();
    let deliverReply!: () => void;
    H.createReplies.push(() => new Promise<RpcReply>((resolve) => {
      deliverReply = () => resolve({ data: { order_id: 'order-1', order_number: 'SO-1' }, error: null });
    }));
    const view = await openFilledForm();
    press();
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    view.unmount();
    await act(async () => { deliverReply(); });
    await waitFor(() => expect(H.toast.toast).toHaveBeenCalledWith('success', expect.stringMatching(/was created/i), { sticky: true }));
    expect(H.navigate).not.toHaveBeenCalled();
  });

  // MED-3: Start a new order gives a blank form, never a copy of the order just made.
  it('Start a new order clears the form and uses a new draft id', async () => {
    seedDraft();
    await openFilledForm();
    await waitFor(() => expect(savedDraft()?.draftId).toBeTruthy());
    const oldId = String(savedDraft()?.draftId);
    markDraftFinished(oldId, 'order-5');
    press();
    fireEvent.click(await screen.findByRole('button', { name: 'Start a new order' }));
    await waitFor(() => expect(notesField()).toHaveValue(''));
    await waitFor(() => expect(savedDraft()?.draftId === undefined || savedDraft()?.draftId !== oldId).toBe(true));
    expect(screen.queryByText('Invented Product')).toBeNull();
    // The last sale's rep is not carried into the new one (Sol r2 MED).
    expect(screen.getByRole('button', { name: /Sales rep/ })).not.toHaveTextContent('Test Rep One');
  });

  // Sol r2 HIGH: another tab finished the order and cleared the shared draft; this tab's unchanged form must not come
  // back under a NEW draft id, where the finished check cannot see it and the next Create would make a second sale.
  it('finishing an order another tab already cleared does not save the sold form as a new draft', async () => {
    seedDraft();
    H.createReplies.push(lostReply, savedReply('order-1'));
    const first = await openFilledForm();
    await waitFor(() => expect(savedDraft()?.draftId).toBeTruthy());
    const oldId = String(savedDraft()?.draftId);
    press();
    await waitForFinishButton();
    window.localStorage.removeItem(DRAFT_KEY);
    finish();
    await waitFor(() => expect(H.navigate).toHaveBeenCalledWith('/orders/order-1'));
    first.unmount();
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(savedDraft()?.draftId ?? oldId).toBe(oldId);

    if (savedDraft()) {
      await openFilledForm();
      press();
      await waitFor(() => expect(H.toast.toast).toHaveBeenCalledWith('warning', 'This order was already created. Nothing was sent.'));
    }
    expect(createCalls()).toHaveLength(2);
  });

  // Sol r3: an edit typed while the post-save work (the Direct credit follow-up) runs is kept, not lost to navigation.
  it('keeps an edit typed during the post-save work, and does not navigate', async () => {
    seedDraft();
    let releaseNotice!: () => void;
    H.creditNotice.mockImplementation(() => new Promise<void>((resolve) => { releaseNotice = resolve; }));
    H.createReplies.push(savedReply('order-1'));
    await openFilledForm();
    press();
    await waitFor(() => expect(H.creditNotice).toHaveBeenCalled());
    fireEvent.change(notesField(), { target: { value: EDITED_NOTES } });
    await act(async () => { releaseNotice(); });
    await waitFor(() => expect(H.toast.toast).toHaveBeenCalledWith('warning', expect.stringMatching(/newer changes stay on this page/)));
    expect(H.navigate).not.toHaveBeenCalled();
    await waitFor(() => expect(savedNotes()).toBe(EDITED_NOTES));
    expect(createCalls()).toHaveLength(1);
  });

  // Sol r3: another tab saved edits under this sale's id; finishing from a tab still showing the sold form keeps them.
  it('finishing keeps edits another tab saved under the same sale, as a new draft', async () => {
    seedDraft();
    H.createReplies.push(lostReply, savedReply('order-1'));
    await openFilledForm();
    await waitFor(() => expect(savedDraft()?.draftId).toBeTruthy());
    const oldId = String(savedDraft()?.draftId);
    press();
    await waitForFinishButton();
    const stored = JSON.parse(String(window.localStorage.getItem(DRAFT_KEY))) as { savedAt: number; data: Record<string, unknown> };
    window.localStorage.setItem(DRAFT_KEY, JSON.stringify({ ...stored, data: { ...stored.data, notes: EDITED_NOTES } }));
    finish();
    await waitFor(() => expect(H.navigate).toHaveBeenCalledWith('/orders/order-1'));
    expect(savedNotes()).toBe(EDITED_NOTES);
    expect(savedDraft()?.draftId).not.toBe(oldId);
  });

  // Sol r3: Start a new order in a stale tab never deletes or overwrites another tab's unsent draft.
  it('Start a new order leaves another tab\'s draft alone', async () => {
    seedDraft();
    await openFilledForm();
    await waitFor(() => expect(savedDraft()?.draftId).toBeTruthy());
    const oldId = String(savedDraft()?.draftId);
    markDraftFinished(oldId, 'order-5');
    press();
    const other = { savedAt: Date.now(), data: { ...savedDraft(), draftId: 'other-tab-draft', notes: EDITED_NOTES } };
    window.localStorage.setItem(DRAFT_KEY, JSON.stringify(other));
    fireEvent.click(await screen.findByRole('button', { name: 'Start a new order' }));
    await waitFor(() => expect(notesField()).toHaveValue(''));
    fireEvent.change(notesField(), { target: { value: 'typed in the stale tab' } });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(savedDraft()?.draftId).toBe('other-tab-draft');
    expect(savedNotes()).toBe(EDITED_NOTES);
  });

  // Phone: the same Finish control sits on the bottom bar.
  it('shows Finish previous order on the phone bottom bar too', async () => {
    H.isPhone.value = true;
    seedDraft();
    H.createReplies.push(lostReply);
    await openFilledForm();
    fireEvent.click(screen.getAllByRole('button', { name: 'Create Order' })[0]);
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Finish previous order' }).length).toBeGreaterThan(0));
    for (const create of screen.getAllByRole('button', { name: 'Create Order' })) expect(create).toBeDisabled();
  });
});
