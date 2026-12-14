import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { buildInMemoryQuery, SERVER_ROW_CAP } from '../test-utils/inMemoryQuery';

const {
  mockFrom,
  mockRpc,
  mockToast,
  mockResetIdempotencyKey,
  customerIdempotencyState,
  dirtyStates,
  mockProfile,
} = vi.hoisted(() => {
  // Generations are PER SCOPE, mirroring the real hook's per-scope Map. One shared
  // counter would let a reset on customer B change the key later handed back for
  // customer A, which the real hook never does — an A → B → A test written against
  // that stub would assert a property of the mock, not of the page.
  const customerIdempotencyState = {
    generations: new Map<string, number>(),
    generationFor(scope: string) { return this.generations.get(scope) ?? 0; },
    bump(scope: string) { this.generations.set(scope, this.generationFor(scope) + 1); },
    reset() { this.generations.clear(); },
  };
  return {
    mockFrom: vi.fn(),
    mockRpc: vi.fn(),
    mockToast: vi.fn(),
    mockResetIdempotencyKey: vi.fn((scope: string = '') => { customerIdempotencyState.bump(scope); }),
    customerIdempotencyState,
    dirtyStates: [] as boolean[],
    mockProfile: { current: { id: 'admin-1', role: 'admin', full_name: 'Admin' } },
  };
});

type QueryResult = { data: unknown; error: unknown };

function query(result: QueryResult): Record<string, unknown> {
  const chain: Record<string, unknown> = {};
  const self = (..._args: unknown[]) => chain;
  for (const name of ['eq', 'neq', 'is', 'in', 'gt', 'order', 'limit', 'single', 'maybeSingle', 'insert', 'update', 'delete', 'select']) {
    chain[name] = self;
  }
  const promise = Promise.resolve(result);
  chain.then = promise.then.bind(promise);
  chain.catch = promise.catch.bind(promise);
  chain.finally = promise.finally.bind(promise);
  return chain;
}

function customerQuery(nextCustomer: () => typeof original | typeof newer): Record<string, unknown> {
  const chain: Record<string, unknown> = {};
  let result: QueryResult = { data: [], error: null };
  let mutation = false;
  const self = (..._args: unknown[]) => chain;
  for (const name of ['eq', 'neq', 'is', 'in', 'order', 'limit', 'single', 'maybeSingle', 'insert', 'delete']) chain[name] = self;
  chain.update = (..._args: unknown[]) => {
    mutation = true;
    return chain;
  };
  chain.select = (columns: unknown) => {
    if (columns === '*' || columns === 'row_version') {
      const current = nextCustomer();
      result = columns === '*'
        ? { data: mutation ? [current] : current, error: null }
        : { data: { row_version: current.row_version }, error: null };
    } else {
      result = { data: [{ id: 'customer-1', farm_name: 'Original Farm' }], error: null };
    }
    return chain;
  };
  chain.then = (resolve: (value: QueryResult) => unknown, reject?: (reason: unknown) => unknown) => Promise.resolve(result).then(resolve, reject);
  chain.catch = (reject: (reason: unknown) => unknown) => Promise.resolve(result).catch(reject);
  chain.finally = (callback: () => void) => Promise.resolve(result).finally(callback);
  return chain;
}

// Live hides the sales tax and standing discount controls until commission ships (billingM4Enabled).
const billingM4 = vi.hoisted(() => ({ on: true }));
vi.mock('../lib/billingFeatures', () => ({ billingM4Enabled: () => billingM4.on }));
vi.mock('../lib/db', async () => ({
  supabase: { from: mockFrom, rpc: mockRpc },
  // The REAL assertRpcResult, not a passthrough stub. `vi.fn((value) => value)` never
  // throws, which DELETES the ambiguous-reply path — an empty payload with no error —
  // from every test in this file. That path is exactly what the F1 reset ordering
  // exists to handle, so under the stub a screen that retires its idempotency key
  // before checking the reply stays green (aliased-reset sweep, 2026-09-05).
  assertRpcResult: (await vi.importActual<typeof import('../lib/db')>('../lib/db')).assertRpcResult,
  checkMutationResult: vi.fn(),
  // The REAL hasRpcCode, for the same reason as assertRpcResult above. The old stub
  // matched a code appearing ANYWHERE in the message, which is more permissive than
  // production: a message that merely mentions IDEMPOTENCY_PAYLOAD_CONFLICT in prose
  // would take the conflict-recovery path here and not on a live screen.
  hasRpcCode: (await vi.importActual<typeof import('../lib/db')>('../lib/db')).hasRpcCode,
  RpcErrorCodes: { CUSTOMER_STALE_WRITE: 'CUSTOMER_STALE_WRITE', QUOTE_STALE_WRITE: 'QUOTE_STALE_WRITE', COMMISSION_SPLIT_CONFLICT: 'COMMISSION_SPLIT_CONFLICT', IDEMPOTENCY_PAYLOAD_CONFLICT: 'IDEMPOTENCY_PAYLOAD_CONFLICT' },
}));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ profile: mockProfile.current }) }));
vi.mock('../components/ui/Toast', () => ({ useToast: () => ({ toast: mockToast }) }));
vi.mock('../hooks/useIdempotencyKey', () => ({
  useIdempotencyKey: (_operation: string, _userId: string, intentScope = '') => ({
    // The mock MUST honour intentScope. A scope-blind stub returns one key for every
    // customer, so a regression test for "customer B must not inherit A's key" would
    // pass against a completely unscoped hook — it would assert a property of the mock
    // rather than of the page (aliased-reset sweep, 2026-09-05).
    getKey: () => `customer-stale-key-${intentScope}-${customerIdempotencyState.generationFor(intentScope)}`,
    resetKey: () => mockResetIdempotencyKey(intentScope),
    // Retires a NAMED scope rather than the rendered one, as the real hook does.
    // Without this the page could not retire the key of a customer it has left.
    resetKeyFor: (scopeValue: string) => mockResetIdempotencyKey(scopeValue),
  }),
}));
vi.mock('../hooks/useUnsavedChanges', () => ({ useUnsavedChanges: (dirty: boolean) => { dirtyStates.push(dirty); return { state: 'unblocked', reset: vi.fn(), proceed: vi.fn() }; } }));
vi.mock('../lib/activityLogger', () => ({ logActivity: vi.fn(async () => true) }));
// KI-77's duplicate check: finds nothing unless a test holds it open.
const duplicateCheck = vi.hoisted(() => ({ find: vi.fn(async (..._args: unknown[]) => [] as unknown[]) }));
vi.mock('../lib/customerDuplicates', () => ({ findLikelyDuplicateCustomers: (...args: unknown[]) => duplicateCheck.find(...args) }));
vi.mock('../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));
// Controlled, like the real editor: the create form seeds one split row with an
// empty recipient, and saving is blocked until it is filled. A `<div />` mock
// hides that, so the create-route tests below need a way to fill it in.
vi.mock('../components/ui/CommissionSplitEditor', () => ({
  default: ({ value, onChange, disabled }: { value?: { splits?: { recipient: string; percentage: number }[] }; onChange: (v: { splits: { recipient: string; percentage: number }[] }) => void; disabled?: boolean }) => (
    <input
      // The real editor's recipient Dropdown ignores the disabled fieldset, so the page must pass `disabled`.
      data-locked={disabled ? 'true' : 'false'}
      aria-label="commission recipient"
      value={value?.splits?.[0]?.recipient ?? ''}
      onChange={(e) => onChange({ splits: [{ recipient: e.target.value, percentage: 100 }] })}
    />
  ),
}));
vi.mock('../components/field-app/ApplicationServicePicker', () => ({ default: () => <div /> }));
vi.mock('../components/customers/CustomerSummaryBar', () => ({ default: () => <div /> }));
vi.mock('../components/customers/CustomerContacts', () => ({ default: () => <div />, CustomerInteractionsHistory: () => <div /> }));
vi.mock('../components/customers/CustomerFacts', () => ({ default: () => <div /> }));
vi.mock('../components/customers/CustomerPrepCard', () => ({ default: () => <div /> }));
vi.mock('../components/customers/CustomerDocuments', () => ({ default: () => <div /> }));
vi.mock('../components/team/QuickTaskModal', () => ({ default: () => null }));
vi.mock('../components/team/RelatedNotes', () => ({ default: () => null }));
vi.mock('../components/ui/UnsavedChangesModal', () => ({ default: () => null }));
// The real modal, plus a record of the `onLogged` each customer's render handed it,
// so a test can fire one captured before a route change (the page's backstop guard).
const loggedCallbacks = vi.hoisted(() => new Map<string, (() => void) | undefined>());
vi.mock('../components/customers/LogInteractionModal', async () => {
  const actual = await vi.importActual<typeof import('../components/customers/LogInteractionModal')>('../components/customers/LogInteractionModal');
  const Real = actual.default;
  return {
    ...actual,
    default: (props: Parameters<typeof Real>[0]) => {
      loggedCallbacks.set(props.customerId, props.onLogged);
      return <Real {...props} />;
    },
  };
});

import CustomerDetail from './CustomerDetail';

const original = {
  id: 'customer-1', farm_name: 'Original Farm', contact_name: 'Original Contact', assigned_tier: 1,
  assigned_sales_rep: 'admin-1', is_active: true, default_commission_split: { splits: [] }, crops: [], row_version: 4,
};
const newer = { ...original, farm_name: 'Newer Farm', contact_name: 'Newer Contact', row_version: 5 };

function renderDetail() {
  return render(<MemoryRouter initialEntries={['/customers/customer-1']}><Routes><Route path="/customers/:id" element={<CustomerDetail />} /></Routes></MemoryRouter>);
}

/**
 * Jump to another customer WITHOUT unmounting CustomerDetail — exactly what the
 * command palette does from an open customer profile. The route element has no
 * key, so React Router keeps the same instance mounted across the :id change and
 * every per-customer cache inside it has to invalidate itself.
 */
function SwitchCustomerButton() {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate('/customers/customer-2')}>Jump to customer 2</button>;
}

function renderDetailWithCustomerSwitch() {
  return render(
    <MemoryRouter initialEntries={['/customers/customer-1']}>
      <SwitchCustomerButton />
      <Routes><Route path="/customers/:id" element={<CustomerDetail />} /></Routes>
    </MemoryRouter>,
  );
}

/** Same reused-instance jump, but to the CREATE route (`:id` === 'new'). */
function NewCustomerButton() {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate('/customers/new')}>New customer</button>;
}

function renderDetailWithNewCustomerJump() {
  return render(
    <MemoryRouter initialEntries={['/customers/customer-1']}>
      <NewCustomerButton />
      <Routes><Route path="/customers/:id" element={<CustomerDetail />} /></Routes>
    </MemoryRouter>,
  );
}

describe('CustomerDetail stale whole-record save', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    customerIdempotencyState.reset();
    dirtyStates.length = 0;
    let customerReads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') {
        return customerQuery(() => {
          customerReads += 1;
          return customerReads <= 2 ? original : newer;
        });
      }
      return query({ data: [], error: null });
    });
    mockRpc.mockResolvedValue({ data: null, error: { message: 'CUSTOMER_STALE_WRITE' } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps unsaved input until an explicit Reload Customer installs the newer row and clears dirty navigation state', async () => {
    renderDetail();
    const farmName = await screen.findByDisplayValue('Original Farm');
    fireEvent.change(farmName, { target: { value: 'Unsaved Farm Edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await screen.findByRole('button', { name: 'Reload Customer' });
    expect(mockRpc).toHaveBeenCalledWith('save_customer', expect.objectContaining({
      p_customer_payload: expect.objectContaining({ row_version_expected: 4, farm_name: 'Unsaved Farm Edit' }),
    }));
    const readsBeforeKeepEditing = mockFrom.mock.calls.filter(([table]) => table === 'customers').length;
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reload Customer' })).not.toBeInTheDocument());
    expect((screen.getByDisplayValue('Unsaved Farm Edit') as HTMLInputElement).value).toBe('Unsaved Farm Edit');
    expect(mockFrom.mock.calls.filter(([table]) => table === 'customers')).toHaveLength(readsBeforeKeepEditing);

    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await screen.findByRole('button', { name: 'Reload Customer' });
    fireEvent.click(screen.getByRole('button', { name: 'Reload Customer' }));
    await waitFor(() => expect((screen.getByDisplayValue('Newer Farm') as HTMLInputElement).value).toBe('Newer Farm'));
    expect(screen.queryByRole('button', { name: 'Reload Customer' })).not.toBeInTheDocument();
    await waitFor(() => expect(dirtyStates[dirtyStates.length - 1]).toBe(false));
  });

  it('reloads a pre-migration Customer after a commission-split conflict without requiring a row-version token', async () => {
    const legacyOriginal = { ...original, row_version: undefined } as unknown as typeof original;
    const legacyNewer = { ...newer, row_version: undefined } as unknown as typeof original;
    let customerReads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') {
        return customerQuery(() => {
          customerReads += 1;
          return customerReads <= 2 ? legacyOriginal : legacyNewer;
        });
      }
      return query({ data: [], error: null });
    });
    mockRpc.mockResolvedValue({ data: null, error: { message: 'COMMISSION_SPLIT_CONFLICT: changed elsewhere' } });

    renderDetail();
    fireEvent.change(await screen.findByDisplayValue('Original Farm'), { target: { value: 'Unsaved legacy edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Reload Customer' }));

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reload Customer' })).not.toBeInTheDocument());
    expect(screen.getByDisplayValue('Newer Farm')).toBeInTheDocument();
    expect(mockToast).not.toHaveBeenCalledWith('error', expect.stringContaining('stable saved customer'));
  });

  it('recovers a legacy cached save after the migration boundary and releases its unusable key', async () => {
    let saveAttempts = 0;
    mockRpc.mockImplementation(() => {
      saveAttempts += 1;
      return Promise.resolve(saveAttempts === 1
        ? { data: null, error: { message: 'IDEMPOTENCY_PAYLOAD_CONFLICT' } }
        : { data: { customer_id: original.id, row_version: 6 }, error: null });
    });

    renderDetail();
    fireEvent.click(await screen.findByRole('button', { name: 'Save Changes' }));

    expect(await screen.findByRole('button', { name: 'Reload Customer' })).toBeInTheDocument();
    expect(mockRpc).toHaveBeenLastCalledWith('save_customer', expect.objectContaining({
      p_idempotency_key: 'customer-stale-key-customer-1-0',
    }));
    expect(mockResetIdempotencyKey).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Reload Customer' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reload Customer' })).not.toBeInTheDocument());
    expect(mockResetIdempotencyKey).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(mockRpc).toHaveBeenLastCalledWith('save_customer', expect.objectContaining({
      p_idempotency_key: 'customer-stale-key-customer-1-1',
    })));
  });

  it('keeps the conflict dialog and local customer/address state when Reload cannot read addresses', async () => {
    let customerReads = 0;
    let addressReads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') {
        return customerQuery(() => {
          customerReads += 1;
          return customerReads <= 2 ? original : newer;
        });
      }
      if (table === 'customer_addresses') {
        addressReads += 1;
        return query(addressReads === 1
          ? { data: [], error: null }
          : { data: null, error: { message: 'addresses unavailable' } });
      }
      return query({ data: [], error: null });
    });
    mockRpc.mockResolvedValue({ data: null, error: { message: 'CUSTOMER_STALE_WRITE' } });

    renderDetail();
    const farmName = await screen.findByDisplayValue('Original Farm');
    fireEvent.change(farmName, { target: { value: 'Keep this customer edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await screen.findByRole('button', { name: 'Reload Customer' });
    fireEvent.click(screen.getByRole('button', { name: 'Reload Customer' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('current edits were kept')));
    expect(screen.getByRole('button', { name: 'Reload Customer' })).toBeInTheDocument();
    expect(screen.getByDisplayValue('Keep this customer edit')).toBeInTheDocument();
  });

  it('keeps the conflict dialog and local customer when the header version changes during Reload', async () => {
    let customerReads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') {
        return customerQuery(() => {
          customerReads += 1;
          if (customerReads <= 2) return original;
          if (customerReads === 3) return newer;
          return { ...newer, row_version: 6 };
        });
      }
      return query({ data: [], error: null });
    });
    mockRpc.mockResolvedValue({ data: null, error: { message: 'CUSTOMER_STALE_WRITE' } });
    renderDetail();
    const farmName = await screen.findByDisplayValue('Original Farm');
    fireEvent.change(farmName, { target: { value: 'Keep this customer edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await screen.findByRole('button', { name: 'Reload Customer' });
    fireEvent.click(screen.getByRole('button', { name: 'Reload Customer' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('stable saved customer')));
    expect(screen.getByRole('button', { name: 'Reload Customer' })).toBeInTheDocument();
    expect(screen.getByDisplayValue('Keep this customer edit')).toBeInTheDocument();
  });

  it('releases dirty suppression even when animation frames do not run', async () => {
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
    renderDetail();
    fireEvent.change(await screen.findByDisplayValue('Original Farm'), { target: { value: 'Unsaved Farm Edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Reload Customer' }));
    await screen.findByDisplayValue('Newer Farm');

    await new Promise((resolve) => window.setTimeout(resolve, 300));
    fireEvent.change(screen.getByDisplayValue('Newer Farm'), { target: { value: 'Edit after reload settled' } });
    await waitFor(() => expect(dirtyStates[dirtyStates.length - 1]).toBe(true));
  });

  it('rejects a jumped token returned by save_customer and fails the next save closed', async () => {
    mockRpc
      .mockResolvedValueOnce({ data: { customer_id: original.id, row_version: 6 }, error: null })
      .mockResolvedValueOnce({ data: null, error: { message: 'CUSTOMER_STALE_WRITE' } });

    renderDetail();
    fireEvent.change(await screen.findByDisplayValue('Original Farm'), { target: { value: 'First saved edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    expect(await screen.findByRole('button', { name: 'Reload Customer' })).toBeInTheDocument();
    expect(mockToast).toHaveBeenCalledWith('warning', expect.stringContaining('version could not be confirmed'));
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    fireEvent.change(screen.getByDisplayValue('First saved edit'), { target: { value: 'Second edit after uncertain save' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(mockRpc).toHaveBeenLastCalledWith('save_customer', expect.objectContaining({
      p_customer_payload: expect.objectContaining({
        row_version_expected: null,
        farm_name: 'Second edit after uncertain save',
      }),
    })));
  });

  /**
   * F1, ALIASED-RESET CLASS — driven through the real save handler.
   *
   * `save_customer` answering `{ data: null, error: null }` is the AMBIGUOUS reply:
   * nothing failed, but the payload is empty, so this tab cannot tell whether the
   * customer committed. Retiring the key before assertRpcResult has accepted the reply
   * — which is what main did, through a destructured rename the literal `resetKey()`
   * sweep could not see — sends the retry under a BRAND-NEW key that the server has
   * never seen and therefore cannot replay, writing the customer twice.
   */
  it('keeps the save_customer key when the reply is empty, so the retry replays instead of double-writing', async () => {
    mockRpc.mockResolvedValue({ data: null, error: null });

    renderDetail();
    fireEvent.change(await screen.findByDisplayValue('Original Farm'), { target: { value: 'Edited farm' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_customer', expect.objectContaining({
      p_idempotency_key: 'customer-stale-key-customer-1-0',
    })));
    expect(
      mockResetIdempotencyKey,
      'an empty save_customer reply is ambiguous — the key must survive it so a retry can replay',
    ).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => {
      const saves = mockRpc.mock.calls.filter(([name]) => name === 'save_customer');
      expect(saves.length).toBeGreaterThan(1);
    });
    const saveKeys = mockRpc.mock.calls
      .filter(([name]) => name === 'save_customer')
      .map(([, args]) => (args as { p_idempotency_key: string }).p_idempotency_key);
    expect(
      new Set(saveKeys),
      'every retry of an unresolved save must carry the SAME key, or the server writes the customer twice',
    ).toEqual(new Set(['customer-stale-key-customer-1-0']));
  });

  it('keeps the save_customer key when the reply is an empty OBJECT, not just when it is missing', async () => {
    // The test above proves `data: null`, which assertRpcResult REJECTS by throwing —
    // so it never reached the line that retires the key. `{}` is the reply that
    // actually gets through: assertRpcResult only rejects a MISSING reply, so an
    // empty object arrives at the caller looking like a success with no id in it.
    // That is the ambiguous answer — the customer may already be committed — and the
    // retained key is the only thing that can still redeem the server's copy of it.
    mockRpc.mockResolvedValue({ data: {}, error: null });

    renderDetail();
    fireEvent.change(await screen.findByDisplayValue('Original Farm'), { target: { value: 'Edited farm' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_customer', expect.objectContaining({
      p_idempotency_key: 'customer-stale-key-customer-1-0',
    })));
    expect(
      mockResetIdempotencyKey,
      'an empty save_customer object is ambiguous — retiring the key here sends the retry under a key the server cannot replay, creating a second customer',
    ).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => {
      const saves = mockRpc.mock.calls.filter(([name]) => name === 'save_customer');
      expect(saves.length).toBeGreaterThan(1);
    });
    const saveKeys = mockRpc.mock.calls
      .filter(([name]) => name === 'save_customer')
      .map(([, args]) => (args as { p_idempotency_key: string }).p_idempotency_key);
    expect(new Set(saveKeys)).toEqual(new Set(['customer-stale-key-customer-1-0']));
  });

  it('does not let a crop-originated recovery reload release the save_customer key', async () => {
    // Crop buttons stay enabled while a save_customer is in flight, and a crop toggle
    // opens the SAME recovery dialog a save conflict does. Recording the save scope
    // there made the dialog lie about where it came from, so its reload retired a
    // save_customer key whose own reply had never been validated. A crop write is a
    // direct table update with no idempotency key of its own — there is nothing for
    // its reload to retire.
    let customerReads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') {
        return customerQuery(() => {
          customerReads += 1;
          return customerReads <= 2
            ? original
            : ({ ...original, crops: ['corn'], row_version: 6 } as unknown as typeof original);
        });
      }
      return query({ data: [], error: null });
    });
    mockRpc.mockResolvedValue({ data: null, error: { message: 'CUSTOMER_STALE_WRITE' } });

    renderDetail();
    await screen.findByDisplayValue('Original Farm');
    fireEvent.click(screen.getByRole('button', { name: 'Corn' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Reload Customer' }));

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reload Customer' })).not.toBeInTheDocument());
    expect(
      mockResetIdempotencyKey,
      'the crop write owns no save_customer key, so its recovery reload must retire none',
    ).not.toHaveBeenCalled();

    // Prove the key genuinely survived rather than merely not being reset in a
    // no-op: the next save must still carry generation 0 for this customer.
    fireEvent.change(await screen.findByDisplayValue('Original Farm'), { target: { value: 'Edited after crop reload' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_customer', expect.objectContaining({
      p_idempotency_key: 'customer-stale-key-customer-1-0',
    })));
  });

  it('totals purchase history over every order line, past the 1,000-row server cap (Goal 4 H23)', async () => {
    // The fake server caps every reply at 1,000 rows like the real one. 1,010 orders,
    // one $10.00 line each: one unpaged read of either table stopped at 1,000.
    const total = SERVER_ROW_CAP + 10;
    // Orders now open on page load, so each row carries what the Orders list shows.
    const orders = Array.from({ length: total }, (_, i) => ({
      id: `order-${String(i).padStart(4, '0')}`, customer_id: 'customer-1', deleted_at: null,
      order_number: `ORD-${i}`, status: 'confirmed', total_price: 10, order_date: '2026-03-01',
    }));
    const lines = orders.map((o, i) => ({
      id: `line-${String(i).padStart(4, '0')}`, order_id: o.id, product_name: 'Roundup', price_per_unit: 10,
      total_units_needed: 1, total_price: 10, quantity_delivered: 1, section_name: null,
    }));
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') return customerQuery(() => original);
      if (table === 'orders') return buildInMemoryQuery(orders);
      if (table === 'order_items') return buildInMemoryQuery(lines);
      return query({ data: [], error: null });
    });

    renderDetail();
    await screen.findByDisplayValue('Original Farm');
    fireEvent.click(screen.getByRole('button', { name: 'History', expanded: false }));

    const row = (await screen.findByText('Roundup')).closest('tr')!;
    expect(row).toHaveTextContent(String(total));
    expect(row).toHaveTextContent('$10,100.00');
  });

  it("shows Outstanding as not available, never $0, when today's balance can't be rebuilt (KI-95)", async () => {
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') return customerQuery(() => original);
      return query({ data: [], error: null });
    });
    mockRpc.mockImplementation((name: string) => {
      if (name === 'get_ar_aging') {
        const rows = [{
          customer_id: 'customer-1', farm_name: 'Original Farm', current_amount: null, days_30: null, days_60: null,
          days_90: null, over_90: null, total_outstanding: null, unavailable_reason: 'HISTORICAL_BALANCE_RECONSTRUCTION_UNAVAILABLE',
        }];
        return { eq: () => Promise.resolve({ data: rows, error: null }) };
      }
      return Promise.resolve({ data: [], error: null });
    });

    renderDetail();
    await screen.findByDisplayValue('Original Farm');
    fireEvent.click(screen.getByRole('button', { name: 'Financials', expanded: false }));
    expect(await screen.findByText('Not available')).toBeInTheDocument();
    expect(screen.queryByText('Credit Utilization')).not.toBeInTheDocument();
    expect(screen.getByText('Outstanding').parentElement?.textContent).not.toContain('$');
  });

  it('says the financials could not be loaded instead of showing $0 when the aging read fails', async () => {
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') return customerQuery(() => original);
      return query({ data: [], error: null });
    });
    mockRpc.mockImplementation((name: string) => {
      if (name === 'get_ar_aging') return { eq: () => Promise.resolve({ data: null, error: { message: 'boom' } }) };
      return Promise.resolve({ data: [], error: null });
    });

    renderDetail();
    await screen.findByDisplayValue('Original Farm');
    fireEvent.click(screen.getByRole('button', { name: 'Financials', expanded: false }));
    expect(await screen.findByText('Financials could not be loaded. Reload the page to try again.')).toBeInTheDocument();
    expect(screen.queryByText('Outstanding')).not.toBeInTheDocument();
  });

  it('offers Opening balance… to an admin only (M14: record_opening_balance is admin only)', async () => {
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') return customerQuery(() => original);
      return query({ data: [], error: null });
    });
    mockRpc.mockImplementation((name: string) => {
      if (name === 'get_ar_aging') return { eq: () => Promise.resolve({ data: [], error: null }) };
      if (name === 'get_customer_ar_aging') return Promise.resolve({ data: [], error: null });
      return Promise.resolve({ data: [], error: null });
    });
    renderDetail();
    await screen.findByDisplayValue('Original Farm');
    fireEvent.click(screen.getByRole('button', { name: 'Financials', expanded: false }));
    expect(await screen.findByRole('button', { name: 'Opening balance…' })).toBeInTheDocument();
    cleanup();
    for (const role of ['sales_rep', 'office']) {
      mockProfile.current = { id: `${role}-1`, role, full_name: role };
      renderDetail();
      await screen.findByDisplayValue('Original Farm');
      fireEvent.click(screen.getByRole('button', { name: 'Financials', expanded: false }));
      expect(await screen.findByText('Outstanding')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Opening balance…' })).not.toBeInTheDocument();
      cleanup();
    }
    mockProfile.current = { id: 'admin-1', role: 'admin', full_name: 'Admin' };
  });

  describe('a sales rep (X8: own customers by commission split)', () => {
    afterEach(() => { mockProfile.current = { id: 'admin-1', role: 'admin', full_name: 'Admin' }; });

    function repFinancials(reply: { data: unknown; error: unknown }) {
      mockProfile.current = { id: 'rep-1', role: 'sales_rep', full_name: 'Rep One' };
      mockFrom.mockImplementation((table: string) => {
        if (table === 'customers') return customerQuery(() => original);
        return query({ data: [], error: null });
      });
      mockRpc.mockImplementation((name: string) => {
        if (name === 'get_customer_ar_aging') return Promise.resolve(reply);
        if (name === 'get_ar_aging') return { eq: () => Promise.resolve({ data: null, error: { message: 'Permission denied: requires admin role' } }) };
        return Promise.resolve({ data: [], error: null });
      });
    }

    it("sees an own customer's balance and aging, not the load error", async () => {
      repFinancials({ data: [{ customer_id: 'customer-1', farm_name: 'Original Farm', current_amount: 1000, days_30: 250, days_60: 0, days_90: 0, over_90: 0, total_outstanding: 1250, prepay_balance_cents: 0, open_credit_cents: 0, unavailable_reason: null }], error: null });

      renderDetail();
      await screen.findByDisplayValue('Original Farm');
      fireEvent.click(screen.getByRole('button', { name: 'Financials', expanded: false }));
      expect(await screen.findByText('$1,250.00')).toBeInTheDocument();
      expect(screen.getByText('Aging')).toBeInTheDocument();
      expect(screen.queryByText('Financials could not be loaded. Reload the page to try again.')).not.toBeInTheDocument();
      expect(mockRpc).toHaveBeenCalledWith('get_customer_ar_aging', { p_customer_id: 'customer-1' });
      expect(mockRpc).not.toHaveBeenCalledWith('get_ar_aging', expect.anything());
    });

    it("on another rep's customer says the balance is not shown, not the load error and not $0", async () => {
      repFinancials({ data: null, error: { message: 'CUSTOMER_SCOPE_DENIED', code: 'P0001' } });

      renderDetail();
      await screen.findByDisplayValue('Original Farm');
      fireEvent.click(screen.getByRole('button', { name: 'Financials', expanded: false }));
      expect(await screen.findByText('Not shown')).toBeInTheDocument();
      expect(screen.getByText("Shown to the reps on this customer's commission split and to admins")).toBeInTheDocument();
      expect(screen.queryByText('Financials could not be loaded. Reload the page to try again.')).not.toBeInTheDocument();
      expect(screen.getByText('Outstanding').parentElement?.textContent).not.toContain('$');
      expect(screen.queryByText('Credit Utilization')).not.toBeInTheDocument();
    });

    // Mason, #3146, 8 Dec: a rep sees a customer's statement and running balance only for an own customer.
    // A $250.00 prepay credit on file: prepay stays open to every rep (29 Nov rule).
    function withPrepayCredit() {
      mockFrom.mockImplementation((table: string) => {
        if (table === 'customers') return customerQuery(() => original);
        const q = query({ data: [], error: null });
        if (table === 'prepay_credits') {
          q.range = () => Promise.resolve({ data: [{ id: 'pc-1', bucket_label: 'Spring', original_amount_cents: 25000, balance_cents: 25000, source_reference: null, source_type: 'check', reference_number: null, created_at: '2026-12-01T12:00:00Z' }], error: null, count: 1 });
        }
        return q;
      });
    }

    it("on another rep's customer hides Recent Transactions and does not read the statement; prepay still shows", async () => {
      repFinancials({ data: null, error: { message: 'CUSTOMER_SCOPE_DENIED', code: 'P0001' } });
      withPrepayCredit();

      renderDetail();
      await screen.findByDisplayValue('Original Farm');
      fireEvent.click(screen.getByRole('button', { name: 'Financials', expanded: false }));
      expect(await screen.findByText('Not shown')).toBeInTheDocument();
      expect((await screen.findByText('Prepay Balance')).parentElement?.textContent).toContain('$250.00');
      expect(screen.queryByText(/^Last 90 days/)).not.toBeInTheDocument();
      expect(screen.queryByText('No transactions in the last 90 days.')).not.toBeInTheDocument();
      expect(mockRpc).not.toHaveBeenCalledWith('get_customer_statement', expect.anything(), expect.anything());
      expect(mockRpc).not.toHaveBeenCalledWith('get_customer_statement', expect.anything());
    });

    it('a statement refused after the aging read (split changed) hides it like an off-split customer; prepay still loads', async () => {
      repFinancials({ data: [{ customer_id: 'customer-1', farm_name: 'Original Farm', current_amount: 1000, days_30: 250, days_60: 0, days_90: 0, over_90: 0, total_outstanding: 1250, prepay_balance_cents: 0, open_credit_cents: 0, unavailable_reason: null }], error: null });
      withPrepayCredit();
      const base = mockRpc.getMockImplementation()!;
      mockRpc.mockImplementation((name: string, ...rest: unknown[]) => (name === 'get_customer_statement'
        ? { range: () => Promise.resolve({ data: null, error: { message: 'CUSTOMER_SCOPE_DENIED', code: 'P0001' }, count: null }) }
        : base(name, ...rest)));

      renderDetail();
      await screen.findByDisplayValue('Original Farm');
      fireEvent.click(screen.getByRole('button', { name: 'Financials', expanded: false }));
      expect(await screen.findByText('Not shown')).toBeInTheDocument();
      expect((await screen.findByText('Prepay Balance')).parentElement?.textContent).toContain('$250.00');
      expect(screen.queryByText(/^Last 90 days/)).not.toBeInTheDocument();
      expect(screen.queryByText('$1,250.00')).not.toBeInTheDocument();
      expect(screen.queryByText('Financials could not be loaded. Reload the page to try again.')).not.toBeInTheDocument();
    });

    it("on an own customer reads the statement and shows Recent Transactions", async () => {
      repFinancials({ data: [{ customer_id: 'customer-1', farm_name: 'Original Farm', current_amount: 1000, days_30: 250, days_60: 0, days_90: 0, over_90: 0, total_outstanding: 1250, prepay_balance_cents: 0, open_credit_cents: 0, unavailable_reason: null }], error: null });
      const base = mockRpc.getMockImplementation()!;
      mockRpc.mockImplementation((name: string, ...rest: unknown[]) => (name === 'get_customer_statement'
        ? { range: () => Promise.resolve({ data: [], error: null, count: 0 }) }
        : base(name, ...rest)));

      renderDetail();
      await screen.findByDisplayValue('Original Farm');
      fireEvent.click(screen.getByRole('button', { name: 'Financials', expanded: false }));
      expect(await screen.findByText('No transactions in the last 90 days.')).toBeInTheDocument();
      expect(mockRpc).toHaveBeenCalledWith('get_customer_statement', expect.objectContaining({ p_customer_id: 'customer-1' }), expect.anything());
    });

    it('still says the financials could not be loaded when the read fails for another reason', async () => {
      repFinancials({ data: null, error: { message: 'boom' } });

      renderDetail();
      await screen.findByDisplayValue('Original Farm');
      fireEvent.click(screen.getByRole('button', { name: 'Financials', expanded: false }));
      expect(await screen.findByText('Financials could not be loaded. Reload the page to try again.')).toBeInTheDocument();
    });
  });

  it('reloads the financials tab when the route switches customers without remounting the page', async () => {
    // The financials tab caches its fetch in a ref. CustomerDetail is not
    // remounted when only :id changes, so before this guard existed the tab
    // short-circuited on the cached flag and rendered the PREVIOUS customer's
    // AR aging, statement and prepay credits under the new customer's name.
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') return customerQuery(() => original);
      return query({ data: [], error: null });
    });
    mockRpc.mockImplementation((name: string) => {
      if (name === 'get_ar_aging') {
        const rows: Record<string, unknown>[] = [
          { customer_id: 'customer-1', farm_name: 'Original Farm', current_amount: 1234, days_30: 0, days_60: 0, days_90: 0, over_90: 0, total_outstanding: 1234 },
          { customer_id: 'customer-2', farm_name: 'Second Farm', current_amount: 5678, days_30: 0, days_60: 0, days_90: 0, over_90: 0, total_outstanding: 5678 },
        ];
        // The tab asks the server for this customer's row only (Goal 4 N1), so the
        // reply is filtered like PostgREST filters a function's rows.
        return { eq: (column: string, value: unknown) => Promise.resolve({ data: rows.filter((r) => r[column] === value), error: null }) };
      }
      if (name === 'get_customer_statement') return Promise.resolve({ data: [], error: null });
      return Promise.resolve({ data: null, error: null });
    });

    renderDetailWithCustomerSwitch();
    await screen.findByDisplayValue('Original Farm');
    fireEvent.click(screen.getByRole('button', { name: 'Financials', expanded: false }));
    expect(await screen.findByText('$1,234.00')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Jump to customer 2' }));

    expect(await screen.findByText('$5,678.00')).toBeInTheDocument();
    expect(screen.queryByText('$1,234.00')).not.toBeInTheDocument();
  });

  /**
   * The cost of F1 retention, paid for by scoping — raised by the gpt-5.6-sol review of
   * this change (LOW) and fixed here rather than deferred.
   *
   * Keeping the key across an ambiguous reply is the whole point of F1. But this page
   * does NOT remount when only `:id` changes, so an UNSCOPED retained key would be
   * handed to the next customer: B's save would travel under A's unresolved key, the
   * server would fingerprint a different payload against it and answer
   * IDEMPOTENCY_PAYLOAD_CONFLICT. It fails closed — no cross-customer write — but B
   * gets a conflict dialog it did nothing to earn.
   *
   * The key is now scoped by route id, which is sound HERE because the RPC targets the
   * route record (`p_customer_id: (isNew ? null : id)`).
   */
  it('does not hand customer B the unresolved key minted for customer A', async () => {
    // A's save comes back ambiguous — no error, empty payload — so A's key is RETAINED.
    mockRpc.mockResolvedValue({ data: null, error: null });

    const record = (customerId: string) => (customerId === 'customer-2'
      ? { id: 'customer-2', farm_name: 'Second Farm', row_version: 3, crops: [], default_commission_split: null }
      : { id: 'customer-1', farm_name: 'Original Farm', row_version: 1, crops: [], default_commission_split: null });
    mockFrom.mockImplementation((table: string) => {
      if (table !== 'customers') return query({ data: [], error: null });
      const chain: Record<string, unknown> = {};
      let requested = 'customer-1';
      const self = (..._args: unknown[]) => chain;
      for (const name of ['neq', 'is', 'in', 'order', 'limit', 'single', 'insert', 'update', 'delete', 'select']) chain[name] = self;
      chain.eq = (_column: unknown, value: unknown) => { requested = String(value); return chain; };
      const settle = async (): Promise<QueryResult> => ({ data: record(requested), error: null });
      chain.maybeSingle = () => settle();
      chain.then = (resolve: (value: QueryResult) => unknown, reject?: (reason: unknown) => unknown) => settle().then(resolve, reject);
      chain.catch = (reject: (reason: unknown) => unknown) => settle().catch(reject);
      chain.finally = (callback: () => void) => settle().finally(callback);
      return chain;
    });

    renderDetailWithCustomerSwitch();
    fireEvent.change(await screen.findByDisplayValue('Original Farm'), { target: { value: 'Edited A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_customer', expect.objectContaining({
      p_idempotency_key: 'customer-stale-key-customer-1-0',
    })));
    expect(mockResetIdempotencyKey, "A's key must survive its ambiguous reply").not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('Jump to customer 2'));
    await waitFor(() => expect(screen.queryByDisplayValue('Edited A')).not.toBeInTheDocument());

    fireEvent.change(await screen.findByDisplayValue('Second Farm'), { target: { value: 'Edited B' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => {
      const saves = mockRpc.mock.calls.filter(([name]) => name === 'save_customer');
      expect(saves.length).toBeGreaterThan(1);
    });
    const lastSave = [...mockRpc.mock.calls].reverse().find(([name]) => name === 'save_customer');
    expect(
      (lastSave?.[1] as { p_idempotency_key: string }).p_idempotency_key,
      "customer B must mint its OWN key — inheriting A's unresolved key earns B a conflict dialog it did not cause",
    ).toBe('customer-stale-key-customer-2-0');
  });

  /**
   * The SECOND-ORDER cost of that scoping, and the mirror of a defect already fixed in
   * QuoteBuilder. Flagged by the Codex GitHub App at head 0cd47568 — the same reviewer
   * that named the quote instance, on the file where the scoping was introduced FIRST.
   *
   * `reloadAfterStaleSave` releases the CURRENT render's scope. While one page-wide key
   * existed that was always the right one. Once scoped, an operator whose save on
   * customer A is rejected, who navigates to B with the dialog still open and clicks
   * Reload, retires B's key and strands A's rejected one — so returning to A replays
   * the rejected key and re-opens the same conflict.
   */
  it('retires neither customer\'s key when A\'s conflict dialog is recovered after a route change', async () => {
    // A's save is REJECTED, so A's dialog opens and A's key is permanently unusable.
    mockRpc.mockResolvedValue({ data: null, error: { message: 'IDEMPOTENCY_PAYLOAD_CONFLICT' } });

    const record = (customerId: string) => (customerId === 'customer-2'
      ? { id: 'customer-2', farm_name: 'Second Farm', row_version: 3, crops: [], default_commission_split: null }
      : { id: 'customer-1', farm_name: 'Original Farm', row_version: 1, crops: [], default_commission_split: null });
    mockFrom.mockImplementation((table: string) => {
      if (table !== 'customers') return query({ data: [], error: null });
      const chain: Record<string, unknown> = {};
      let requested = 'customer-1';
      const self = (..._args: unknown[]) => chain;
      for (const name of ['neq', 'is', 'in', 'order', 'limit', 'single', 'insert', 'update', 'delete', 'select']) chain[name] = self;
      chain.eq = (_column: unknown, value: unknown) => { requested = String(value); return chain; };
      const settle = async (): Promise<QueryResult> => ({ data: record(requested), error: null });
      chain.maybeSingle = () => settle();
      chain.then = (resolve: (value: QueryResult) => unknown, reject?: (reason: unknown) => unknown) => settle().then(resolve, reject);
      chain.catch = (reject: (reason: unknown) => unknown) => settle().catch(reject);
      chain.finally = (callback: () => void) => settle().finally(callback);
      return chain;
    });

    renderDetailWithCustomerSwitch();
    fireEvent.change(await screen.findByDisplayValue('Original Farm'), { target: { value: 'Edited A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    // A's recovery dialog opens.
    expect(await screen.findByText('Reload Customer')).toBeInTheDocument();

    // The operator navigates to B with that dialog still open, then recovers it.
    fireEvent.click(screen.getByText('Jump to customer 2'));
    await screen.findByDisplayValue('Second Farm');
    fireEvent.click(screen.getByText('Reload Customer'));
    await waitFor(() => expect(screen.queryByText('Reload Customer')).not.toBeInTheDocument());

    expect(
      mockResetIdempotencyKey,
      "recovering A's conflict must not retire customer B's key — B never had an unresolved save",
    ).not.toHaveBeenCalledWith('customer-2');
    // And it must not retire A's key either, even though A's dialog is what closed.
    //
    // An earlier revision did retire it, on the reasoning that a payload-rejected key
    // can only ever be rejected again. That was a duplicate-write hazard: the key
    // rejects the CHANGED payload, but replaying the ORIGINAL one returns the server's
    // cached receipt, which on a create is the only way to learn the id of a row that
    // may already have committed. Retiring it lets a later retry insert twice.
    //
    // Retaining costs one unearned conflict dialog on returning to A, which self-heals
    // on A's own reload. That is the cheaper side of the trade, so this asserts the
    // key survives.
    expect(
      mockResetIdempotencyKey,
      "A's key is the receipt handle for a create that may have committed — recovery on another customer must not retire it",
    ).not.toHaveBeenCalledWith('customer-1');
  });

  it('ignores a slow snapshot for the previous customer that lands after the route moved on', async () => {
    // The tab loader was sequence-guarded, but the PRIMARY record was not. Customer
    // 1's reads are held open here until customer 2 is already on screen, which is
    // what a slow connection does on its own. Without the guard, customer 1's
    // record, addresses and row version install over customer 2 — and the next save
    // writes customer 1's fields to customer 2's id under customer 1's row version.
    let releaseFirstCustomer!: () => void;
    const firstCustomerGate = new Promise<void>((resolve) => { releaseFirstCustomer = resolve; });
    const record = (customerId: string) => (customerId === 'customer-2'
      ? { id: 'customer-2', farm_name: 'Second Farm', row_version: 3, crops: [], default_commission_split: null }
      : { id: 'customer-1', farm_name: 'Original Farm', row_version: 1, crops: [], default_commission_split: null });

    mockFrom.mockImplementation((table: string) => {
      if (table !== 'customers') return query({ data: [], error: null });
      const chain: Record<string, unknown> = {};
      let requested = 'customer-1';
      const self = (..._args: unknown[]) => chain;
      for (const name of ['neq', 'is', 'in', 'order', 'limit', 'single', 'insert', 'update', 'delete', 'select']) chain[name] = self;
      chain.eq = (_column: unknown, value: unknown) => { requested = String(value); return chain; };
      const settle = async (): Promise<QueryResult> => {
        if (requested === 'customer-1') await firstCustomerGate;
        return { data: record(requested), error: null };
      };
      chain.maybeSingle = () => settle();
      chain.then = (resolve: (value: QueryResult) => unknown, reject?: (reason: unknown) => unknown) => settle().then(resolve, reject);
      chain.catch = (reject: (reason: unknown) => unknown) => settle().catch(reject);
      chain.finally = (callback: () => void) => settle().finally(callback);
      return chain;
    });

    renderDetailWithCustomerSwitch();
    // Customer 1 is still in flight — jump away before it can land.
    fireEvent.click(screen.getByRole('button', { name: 'Jump to customer 2' }));
    expect(await screen.findByDisplayValue('Second Farm')).toBeInTheDocument();

    releaseFirstCustomer();
    await waitFor(() => expect(screen.getByDisplayValue('Second Farm')).toBeInTheDocument());
    expect(screen.queryByDisplayValue('Original Farm')).not.toBeInTheDocument();
  });

  it('does not land a save for the previous customer on the one now open', async () => {
    // Saving customer 1 and navigating to customer 2 before the RPC answers. Every
    // post-save step belongs to customer 1 — its row version, its success toast,
    // its address reload — so none of it may apply to customer 2's session.
    let releaseSave!: (value: { data: unknown; error: unknown }) => void;
    const savePending = new Promise<{ data: unknown; error: unknown }>((resolve) => { releaseSave = resolve; });
    const record = (customerId: string) => (customerId === 'customer-2'
      ? { id: 'customer-2', farm_name: 'Second Farm', row_version: 3, crops: [], default_commission_split: null }
      : { ...original, id: 'customer-1' });

    mockFrom.mockImplementation((table: string) => {
      if (table !== 'customers') return query({ data: [], error: null });
      const chain: Record<string, unknown> = {};
      let requested = 'customer-1';
      const self = (..._args: unknown[]) => chain;
      for (const name of ['neq', 'is', 'in', 'order', 'limit', 'single', 'insert', 'update', 'delete', 'select']) chain[name] = self;
      chain.eq = (_column: unknown, value: unknown) => { requested = String(value); return chain; };
      const result = () => Promise.resolve({ data: record(requested), error: null });
      chain.maybeSingle = () => result();
      chain.then = (resolve: (value: QueryResult) => unknown, reject?: (reason: unknown) => unknown) => result().then(resolve, reject);
      chain.catch = (reject: (reason: unknown) => unknown) => result().catch(reject);
      chain.finally = (callback: () => void) => result().finally(callback);
      return chain;
    });
    mockRpc.mockImplementation(() => savePending);

    renderDetailWithCustomerSwitch();
    const farmName = await screen.findByDisplayValue('Original Farm');
    fireEvent.change(farmName, { target: { value: 'Edited While Leaving' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    fireEvent.click(screen.getByRole('button', { name: 'Jump to customer 2' }));
    expect(await screen.findByDisplayValue('Second Farm')).toBeInTheDocument();

    releaseSave({ data: { customer_id: 'customer-1', row_version: 5 }, error: null });

    await waitFor(() => expect(screen.getByDisplayValue('Second Farm')).toBeInTheDocument());
    // The strongest signal: customer 1's row version is gone with its session, so
    // ungated post-save handling resolves the returned token against nothing,
    // decides it cannot prove ownership, and raises customer 1's stale-save
    // conflict dialog over customer 2 — demanding a Reload of a record that was
    // never touched. Neither that dialog nor its warning belongs here.
    expect(screen.queryByRole('button', { name: 'Reload Customer' })).not.toBeInTheDocument();
    expect(mockToast).not.toHaveBeenCalledWith('success', 'Customer updated');
    expect(mockToast).not.toHaveBeenCalledWith(
      'warning',
      'Customer saved, but its save-protection version could not be confirmed. Reload before editing or saving it again.',
    );
    expect(screen.queryByDisplayValue('Edited While Leaving')).not.toBeInTheDocument();
    // Save must be usable again on customer 2 rather than stuck from customer 1's run.
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeEnabled();
  });

  it('does not install the previous customer\'s addresses after navigating away', async () => {
    // The save guard runs when the RPC answers, but the post-save address reload
    // it starts outlives it. Customer 1's save completes, its address read is
    // still in flight when the route moves to customer 2, and those rows would
    // land in customer 2's address editor — a leak the save guard cannot catch
    // because it has already passed by then.
    let releaseAddresses!: () => void;
    const addressGate = new Promise<void>((resolve) => { releaseAddresses = resolve; });
    let customerOneAddressReads = 0;
    const addressRow = (customerId: string) => ({
      id: `${customerId}-addr`, customer_id: customerId, label: 'Main',
      address_line: customerId === 'customer-2' ? 'Second Street' : 'Original Street',
      city: 'Town', state: 'IA', zip: '50000', delivery_notes: '', is_default: true,
    });
    const record = (customerId: string) => (customerId === 'customer-2'
      ? { id: 'customer-2', farm_name: 'Second Farm', row_version: 9, crops: [], default_commission_split: { splits: [] } }
      : original);

    mockFrom.mockImplementation((table: string) => {
      const chain: Record<string, unknown> = {};
      let requested = 'customer-1';
      const self = (..._args: unknown[]) => chain;
      for (const name of ['neq', 'is', 'in', 'order', 'limit', 'single', 'insert', 'update', 'delete', 'select']) chain[name] = self;
      chain.eq = (_column: unknown, value: unknown) => { requested = String(value); return chain; };

      const settle = async (): Promise<QueryResult> => {
        if (table === 'customer_addresses') {
          // Customer 1's FIRST read is its initial snapshot and must land; the
          // second is the post-save reload, and that is the one held open.
          if (requested === 'customer-1') {
            customerOneAddressReads += 1;
            if (customerOneAddressReads > 1) await addressGate;
          }
          return { data: [addressRow(requested)], error: null };
        }
        if (table === 'customers') return { data: record(requested), error: null };
        return { data: [], error: null };
      };
      chain.maybeSingle = () => settle();
      chain.then = (resolve: (value: QueryResult) => unknown, reject?: (reason: unknown) => unknown) => settle().then(resolve, reject);
      chain.catch = (reject: (reason: unknown) => unknown) => settle().catch(reject);
      chain.finally = (callback: () => void) => settle().finally(callback);
      return chain;
    });
    mockRpc.mockResolvedValue({ data: { customer_id: 'customer-1', row_version: 5 }, error: null });

    renderDetailWithCustomerSwitch();
    expect(await screen.findByDisplayValue('Original Street')).toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue('Original Farm'), { target: { value: 'Edited Farm' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_customer', expect.anything()));

    fireEvent.click(screen.getByRole('button', { name: 'Jump to customer 2' }));
    expect(await screen.findByDisplayValue('Second Street')).toBeInTheDocument();

    releaseAddresses();
    await waitFor(() => expect(screen.getByDisplayValue('Second Street')).toBeInTheDocument());
    expect(screen.queryByDisplayValue('Original Street')).not.toBeInTheDocument();
  });

  it('clears the open customer when the route jumps to the create form', async () => {
    // `/customers/new` reuses this component, so a jump to it from an open
    // customer does not remount. The route-change effect used to return early
    // when `isNew` — "a blank form needs no invalidation" — which is only true
    // when the create form is opened fresh. Coming FROM a customer it left that
    // customer's name, fields, addresses and row version on screen behind a
    // "Create Customer" button, and saving sent the stale payload with
    // `p_customer_id: null`, duplicating the old record. (Codex, PR #313.)
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') return customerQuery(() => original);
      return query({ data: [], error: null });
    });
    mockRpc.mockResolvedValue({ data: { customer_id: 'created-1', row_version: 1 }, error: null });

    renderDetailWithNewCustomerJump();
    await screen.findByDisplayValue('Original Farm');

    fireEvent.click(screen.getByRole('button', { name: 'New customer' }));

    // The create form is on screen AND the previous customer is gone from it.
    expect(await screen.findByRole('button', { name: 'Create Customer' })).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Original Farm')).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue('Original Contact')).not.toBeInTheDocument();

    // And the create it sends carries none of the old record either — the half
    // that actually wrote a duplicate customer. The farm name has to be typed
    // in: the cleared form fails the required-field check, which is itself the
    // proof that nothing carried over.
    mockRpc.mockClear();
    fireEvent.change(screen.getByLabelText(/farm name/i), { target: { value: 'Brand New Farm' } });
    fireEvent.change(screen.getByLabelText('commission recipient'), { target: { value: 'Admin' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Customer' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_customer', expect.anything()));
    const payload = mockRpc.mock.calls.find(([name]) => name === 'save_customer')?.[1] as Record<string, unknown>;
    expect(payload.p_customer_id).toBeNull();
    expect(JSON.stringify(payload)).not.toContain('Original Farm');
  });

  it('a sales rep creating a customer gets no split editor and sends no split (only an admin sets it, Mason 2026-10-27)', async () => {
    mockProfile.current = { id: 'rep-1', role: 'sales_rep', full_name: 'Rep One' };
    try {
      mockFrom.mockImplementation((table: string) => {
        if (table === 'customers') return customerQuery(() => original);
        return query({ data: [], error: null });
      });
      mockRpc.mockResolvedValue({ data: { customer_id: 'created-1', row_version: 1 }, error: null });

      renderDetailWithNewCustomerJump();
      await screen.findByDisplayValue('Original Farm');
      fireEvent.click(screen.getByRole('button', { name: 'New customer' }));
      await screen.findByRole('button', { name: 'Create Customer' });

      expect(screen.queryByLabelText('commission recipient')).not.toBeInTheDocument();
      expect(screen.getByText(/an admin sets this customer.s commission split/i)).toBeInTheDocument();

      mockRpc.mockClear();
      fireEvent.change(screen.getByLabelText(/farm name/i), { target: { value: 'Rep Farm' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create Customer' }));
      await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_customer', expect.anything()));
      const payload = mockRpc.mock.calls.find(([name]) => name === 'save_customer')?.[1] as { p_customer_payload: Record<string, unknown> };
      expect(payload.p_customer_payload).not.toHaveProperty('default_commission_split');
    } finally {
      mockProfile.current = { id: 'admin-1', role: 'admin', full_name: 'Admin' };
    }
  });

  it('a sales rep sees the price tier and credit limit read-only; an admin can change them (Mason 2026-11-01)', async () => {
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') return customerQuery(() => original);
      return query({ data: [], error: null });
    });
    mockProfile.current = { id: 'rep-1', role: 'sales_rep', full_name: 'Rep One' };
    try {
      const { unmount } = renderDetail();
      await screen.findByDisplayValue('Original Farm');
      expect(screen.getByLabelText('Price tier')).toBeDisabled();
      expect(screen.getByLabelText('Credit limit')).toBeDisabled();
      expect(screen.getByText(/only an admin can change the price tier, credit limit and standing discount/i)).toBeInTheDocument();
      unmount();
    } finally {
      mockProfile.current = { id: 'admin-1', role: 'admin', full_name: 'Admin' };
    }
    renderDetail();
    await screen.findByDisplayValue('Original Farm');
    expect(screen.getByLabelText('Price tier')).toBeEnabled();
    expect(screen.getByLabelText('Credit limit')).toBeEnabled();
    expect(screen.queryByText(/only an admin can change the price tier, credit limit and standing discount/i)).not.toBeInTheDocument();
  });

  it('an admin reactivates an inactive customer from the page; a later Save keeps it active; a rep sees the button, a driver does not (#2197)', async () => {
    const inactive = { ...original, is_active: false } as unknown as typeof original;
    let customerReads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') {
        return customerQuery(() => {
          customerReads += 1;
          return customerReads <= 2 ? inactive : ({ ...original, is_active: true, row_version: 5 } as unknown as typeof original);
        });
      }
      return query({ data: [], error: null });
    });
    try {
      mockProfile.current = { id: 'driver-1', role: 'driver', full_name: 'Driver One' };
      const driverView = renderDetail();
      await screen.findByDisplayValue('Original Farm');
      expect(screen.getByText('Inactive')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Reactivate' })).not.toBeInTheDocument();
      driverView.unmount();
      customerReads = 0;
      mockProfile.current = { id: 'rep-1', role: 'sales_rep', full_name: 'Rep One' };
      const repView = renderDetail();
      await screen.findByDisplayValue('Original Farm');
      expect(screen.getByRole('button', { name: 'Reactivate' })).toBeInTheDocument();
      repView.unmount();
    } finally {
      mockProfile.current = { id: 'admin-1', role: 'admin', full_name: 'Admin' };
    }
    customerReads = 0;
    mockRpc.mockResolvedValue({ data: { customer_id: 'customer-1', row_version: 6 }, error: null });
    renderDetail();
    await screen.findByDisplayValue('Original Farm');
    fireEvent.click(screen.getByRole('button', { name: 'Reactivate' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Reactivate' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', 'Original Farm is active again.'));
    expect(screen.queryByText('Inactive')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reactivate' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue('Original Farm'), { target: { value: 'Edited after reactivate' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_customer', expect.objectContaining({
      p_customer_payload: expect.objectContaining({ is_active: true, row_version_expected: 5 }),
    })));
  });

  it('an open Timeline re-reads after a reactivation is logged (#2227)', async () => {
    const inactive = { ...original, is_active: false } as unknown as typeof original;
    let customerReads = 0;
    let timelineReads = 0;
    const entry = (id: string, description: string) => ({ id, description, created_at: '2026-11-20T12:00:00Z', performed_by: null, event_type: 'note' });
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') {
        return customerQuery(() => {
          customerReads += 1;
          return customerReads <= 2 ? inactive : ({ ...original, is_active: true, row_version: 5 } as unknown as typeof original);
        });
      }
      if (table === 'activity_feed') {
        timelineReads += 1;
        return query({ data: [entry('a2', 'Customer reactivated'), entry('a1', 'Older entry')], error: null });
      }
      return query({ data: [], error: null });
    });
    renderDetail();
    await screen.findByDisplayValue('Original Farm');
    fireEvent.click(screen.getByRole('button', { name: 'Timeline', expanded: false }));
    await waitFor(() => expect(timelineReads).toBe(1));
    fireEvent.click(screen.getByRole('button', { name: 'Reactivate' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Reactivate' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', 'Original Farm is active again.'));
    await waitFor(() => expect(timelineReads).toBe(2));
    expect(await screen.findByText('Customer reactivated')).toBeInTheDocument();
  });

  it('a failed Timeline refresh keeps the shown entries and clears Loading (#2227, Sol r2 MED)', async () => {
    const inactive = { ...original, is_active: false } as unknown as typeof original;
    let customerReads = 0;
    let timelineReads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') {
        return customerQuery(() => {
          customerReads += 1;
          return customerReads <= 2 ? inactive : ({ ...original, is_active: true, row_version: 5 } as unknown as typeof original);
        });
      }
      if (table === 'activity_feed') {
        timelineReads += 1;
        return timelineReads === 1
          ? query({ data: [{ id: 'a1', description: 'Older entry', created_at: '2026-11-20T12:00:00Z', performed_by: null, event_type: 'note' }], error: null })
          : query({ data: null, error: { message: 'boom' } });
      }
      return query({ data: [], error: null });
    });
    renderDetail();
    await screen.findByDisplayValue('Original Farm');
    fireEvent.click(screen.getByRole('button', { name: 'Timeline', expanded: false }));
    expect(await screen.findByText('Older entry')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reactivate' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Reactivate' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Failed to load timeline'));
    await waitFor(() => expect(screen.queryByText('Loading timeline...')).not.toBeInTheDocument());
    expect(screen.getByText('Older entry')).toBeInTheDocument();
  });

  it('a stale Reactivate confirmation changes nothing and says so (#2197, Sol HIGH)', async () => {
    const inactive = { ...original, is_active: false } as unknown as typeof original;
    let updatePayload: unknown;
    const eqCalls: unknown[][] = [];
    mockFrom.mockImplementation((table: string) => {
      if (table !== 'customers') return query({ data: [], error: null });
      const chain = customerQuery(() => inactive);
      const baseEq = chain.eq as (...args: unknown[]) => unknown;
      chain.eq = (...args: unknown[]) => { eqCalls.push(args); return baseEq(...args); };
      chain.update = (payload: unknown) => {
        updatePayload = payload;
        chain.select = () => chain;
        chain.then = (resolve: (value: QueryResult) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve);
        return chain;
      };
      return chain;
    });
    renderDetail();
    await screen.findByDisplayValue('Original Farm');
    eqCalls.length = 0; // only the update's filters from here (Sol MED)
    fireEvent.click(screen.getByRole('button', { name: 'Reactivate' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Reactivate' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning', expect.stringContaining('Reload the page to check')));
    expect(updatePayload).toEqual({ is_active: true });
    expect(eqCalls).toContainEqual(['row_version', inactive.row_version]);
    // The update names this customer, not every inactive customer at that version (#2227).
    expect(eqCalls).toContainEqual(['id', inactive.id]);
    expect(screen.getByText('Inactive')).toBeInTheDocument();
    expect(mockToast).not.toHaveBeenCalledWith('success', expect.anything());
  });

  it('a Reactivate confirmation keeps the version it opened on across a reload (#2197, Sol HIGH round 3)', async () => {
    const inactive = { ...original, is_active: false } as unknown as typeof original;
    const newerInactive = { ...newer, is_active: false } as unknown as typeof original;
    expect(newerInactive.row_version).not.toBe(inactive.row_version);
    let customerReads = 0;
    const eqCalls: unknown[][] = [];
    mockFrom.mockImplementation((table: string) => {
      if (table !== 'customers') return query({ data: [], error: null });
      const chain = customerQuery(() => { customerReads += 1; return customerReads <= 2 ? inactive : newerInactive; });
      const baseEq = chain.eq as (...args: unknown[]) => unknown;
      chain.eq = (...args: unknown[]) => { eqCalls.push(args); return baseEq(...args); };
      chain.update = () => {
        chain.select = () => chain;
        chain.then = (resolve: (value: QueryResult) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve);
        return chain;
      };
      return chain;
    });
    mockRpc.mockResolvedValue({ data: null, error: { message: 'COMMISSION_SPLIT_CONFLICT: changed elsewhere' } });
    renderDetail();
    fireEvent.change(await screen.findByDisplayValue('Original Farm'), { target: { value: 'Edited Farm' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    const reload = await screen.findByRole('button', { name: 'Reload Customer' });
    // Open Reactivate on the version shown now, then let a reload install a newer one.
    fireEvent.click(screen.getByRole('button', { name: 'Reactivate' }));
    const dialog = await screen.findByRole('alertdialog', { name: /Reactivate customer/ });
    fireEvent.click(reload);
    await screen.findByDisplayValue('Newer Farm');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reactivate' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning', expect.stringContaining('Reload the page to check')));
    expect(eqCalls).toContainEqual(['row_version', inactive.row_version]);
    expect(eqCalls).not.toContainEqual(['row_version', newerInactive.row_version]);
  });

  it('locks the commission split editor while a save runs', async () => {
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') return customerQuery(() => original);
      return query({ data: [], error: null });
    });
    let releaseSave!: (value: { data: unknown; error: unknown }) => void;
    mockRpc.mockImplementation(() => new Promise((resolve) => { releaseSave = resolve; }));
    renderDetail();
    fireEvent.change(await screen.findByDisplayValue('Original Farm'), { target: { value: 'Edited Farm' } });
    expect(screen.getByLabelText('commission recipient')).toHaveAttribute('data-locked', 'false');

    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_customer', expect.anything()));
    expect(screen.getByLabelText('commission recipient')).toHaveAttribute('data-locked', 'true');

    await act(async () => { releaseSave({ data: { customer_id: 'customer-1', row_version: 5 }, error: null }); });
    await waitFor(() => expect(screen.getByLabelText('commission recipient')).toHaveAttribute('data-locked', 'false'));
  });

  it('restores the create-form defaults on that jump, not an empty form', async () => {
    // The clear above went too far in its first revision: it reset to `{}`, which
    // drops the defaults `useState` seeds a fresh /customers/new with. The form
    // LOOKS right — those fields are not typed in — but the create payload then
    // omits `assigned_sales_rep`, and `save_customer` requires a rep to
    // self-assign, so creating from the normal route fails for reps and silently
    // produces unassigned, untiered customers for admins. (Codex, PR #313.)
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') return customerQuery(() => original);
      return query({ data: [], error: null });
    });
    mockRpc.mockResolvedValue({ data: { customer_id: 'created-1', row_version: 1 }, error: null });

    renderDetailWithNewCustomerJump();
    await screen.findByDisplayValue('Original Farm');
    fireEvent.click(screen.getByRole('button', { name: 'New customer' }));
    await screen.findByRole('button', { name: 'Create Customer' });

    mockRpc.mockClear();
    fireEvent.change(screen.getByLabelText(/farm name/i), { target: { value: 'Brand New Farm' } });
    // The one create field that IS seeded blank by design; everything asserted
    // below is a default the reset has to put back on its own.
    fireEvent.change(screen.getByLabelText('commission recipient'), { target: { value: 'Admin' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Customer' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_customer', expect.anything()));

    const payload = mockRpc.mock.calls.find(([name]) => name === 'save_customer')?.[1] as Record<string, unknown>;
    expect(payload.p_customer_id).toBeNull();
    expect(payload.p_customer_payload).toEqual(expect.objectContaining({
      farm_name: 'Brand New Farm',
      assigned_sales_rep: 'admin-1',
      assigned_tier: 1,
      is_active: true,
    }));
  });

  it('keeps the committed crop but clears a jumped 4-to-6 token and requires recovery before a whole-record save', async () => {
    let customerReads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') {
        return customerQuery(() => {
          customerReads += 1;
          return customerReads <= 2
            ? original
            : ({ ...original, crops: ['corn'], row_version: 6 } as unknown as typeof original);
        });
      }
      return query({ data: [], error: null });
    });
    mockRpc.mockResolvedValue({ data: null, error: { message: 'CUSTOMER_STALE_WRITE' } });

    renderDetail();
    await screen.findByDisplayValue('Original Farm');
    fireEvent.click(screen.getByRole('button', { name: 'Corn' }));

    expect(await screen.findByRole('button', { name: 'Reload Customer' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Corn' })).toHaveAttribute('aria-pressed', 'true');
    expect(mockToast).toHaveBeenCalledWith('warning', expect.stringContaining('Crops were updated'));

    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    fireEvent.change(screen.getByDisplayValue('Original Farm'), { target: { value: 'Local edit after crop update' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_customer', expect.objectContaining({
      p_customer_payload: expect.objectContaining({ row_version_expected: null, farm_name: 'Local edit after crop update' }),
    })));
  });
});

/**
 * The tab loader's race, which is NOT the one the primary record has.
 *
 * Every tab load started by the route/tab effect is ordered by `tabRequestSeq`,
 * and the route-change effect bumps that sequence — so a load already in flight
 * for the previous customer stops installing on its own. What a sequence cannot
 * order is a load started AFTER the route moved, from a closure that outlived it.
 * Such a closure would still name the previous customer while minting the NEWEST
 * sequence, so a sequence-only guard does not miss the stale write — it certifies
 * it. LogInteractionModal now remounts per customer and drops a late save's
 * `onLogged`, so the page's door check is a backstop; the last test here fires a
 * captured callback directly to keep that backstop covered.
 *
 * These drive the real modal rather than a stand-in, so the closure under test is
 * the one production actually creates.
 */
describe('CustomerDetail tab loads bind to a customer, not only to call order', () => {
  const records: Record<string, Record<string, unknown>> = {
    'customer-1': { id: 'customer-1', farm_name: 'Original Farm', row_version: 1, crops: [], default_commission_split: null },
    'customer-2': { id: 'customer-2', farm_name: 'Second Farm', row_version: 2, crops: [], default_commission_split: null },
  };
  const loggedInteraction = { success: true, interaction_id: 'interaction-1', follow_up_requested: false, follow_up_note_id: null, follow_up_error: null };

  function openGate() {
    let open!: () => void;
    const reached = new Promise<void>((resolve) => { open = resolve; });
    return { reached, open };
  }

  function timelineRow(label: string) {
    return [{ id: `activity-${label}`, description: label, created_at: '2026-09-01T12:00:00.000Z', performed_by: null, event_type: 'call_logged' }];
  }

  /**
   * Settles only when awaited, so every `.eq()` in the chain has been applied by
   * the time `settle` reads them — that is how each read reports which customer it
   * was actually started for, rather than which one the route is on.
   */
  function lazyChain(settle: (filters: Record<string, unknown>) => Promise<QueryResult>): Record<string, unknown> {
    const filters: Record<string, unknown> = {};
    const chain: Record<string, unknown> = {};
    const self = (..._args: unknown[]) => chain;
    for (const name of ['neq', 'is', 'in', 'gt', 'order', 'limit', 'select', 'insert', 'update', 'delete']) chain[name] = self;
    chain.eq = (column: unknown, value: unknown) => { filters[String(column)] = value; return chain; };
    chain.maybeSingle = () => settle(filters);
    chain.single = () => settle(filters);
    chain.then = (resolve: (value: QueryResult) => unknown, reject?: (reason: unknown) => unknown) => settle(filters).then(resolve, reject);
    chain.catch = (reject: (reason: unknown) => unknown) => settle(filters).catch(reject);
    chain.finally = (callback: () => void) => settle(filters).finally(callback);
    return chain;
  }

  /**
   * `activityFeed` receives the customer each timeline read names and that read's
   * 1-based ordinal for that customer, so a test can hold one open or vary its
   * rows without having to guess at call ordering across the other tables.
   */
  function installTables(activityFeed: (customerId: string, nth: number) => Promise<QueryResult>) {
    const timelineReads: Record<string, number> = {};
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') {
        return lazyChain(async (filters) => (
          // Only the snapshot read filters on `id`; the parent-selector list does not.
          filters.id === undefined ? { data: [], error: null } : { data: records[String(filters.id)] ?? null, error: null }
        ));
      }
      if (table === 'activity_feed') {
        return lazyChain(async (filters) => {
          const wanted = String(filters.customer_id);
          timelineReads[wanted] = (timelineReads[wanted] ?? 0) + 1;
          return activityFeed(wanted, timelineReads[wanted]);
        });
      }
      return query({ data: [], error: null });
    });
  }

  /**
   * Fill in and submit the real modal. The page's trigger reads "Log call" and the
   * modal's own submit "Log Call"; the submit is taken from the dialog.
   */
  async function logAnInteraction() {
    fireEvent.click(screen.getByRole('button', { name: 'Log call' }));
    const dialog = await screen.findByRole('dialog');
    const summary = dialog.querySelector('textarea');
    if (!summary) throw new Error('the interaction modal rendered without a summary field');
    fireEvent.change(summary, { target: { value: 'Talked through the spring program' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Log Call' }));
  }

  async function waitForPreviousCustomerSave() {
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', 'Interaction logged for Original Farm'));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    // #616 wrote `generation = 0` against the single-counter stub this branch
    // replaced with a per-scope Map. Same intent, current shape: clear every
    // scope's counter. Git merged both sides cleanly and TypeScript caught it.
    customerIdempotencyState.reset();
    dirtyStates.length = 0;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps the current timeline when a save for the previous customer completes', async () => {
    // A detached save can confirm the original call. Its old timeline must
    // never be installed under the customer the rep opened afterward.
    const savedInteraction = openGate();
    installTables(async (customerId) => ({
      data: timelineRow(customerId === 'customer-1' ? 'Original Farm timeline entry' : 'Second Farm timeline entry'),
      error: null,
    }));
    mockRpc.mockImplementation(async (name: string) => {
      if (name !== 'log_customer_interaction') return { data: null, error: null };
      await savedInteraction.reached;
      return { data: loggedInteraction, error: null };
    });

    renderDetailWithCustomerSwitch();
    await screen.findByDisplayValue('Original Farm');
    fireEvent.click(screen.getByRole('button', { name: 'Timeline', expanded: false }));
    expect(await screen.findByText('Original Farm timeline entry')).toBeInTheDocument();

    await logAnInteraction();
    // Leave for customer 2 while that interaction save is still in flight.
    fireEvent.click(screen.getByRole('button', { name: 'Jump to customer 2' }));
    expect(await screen.findByText('Second Farm timeline entry')).toBeInTheDocument();

    savedInteraction.open();
    await waitForPreviousCustomerSave();
    await waitFor(() => expect(screen.getByText('Second Farm timeline entry')).toBeInTheDocument());
    expect(screen.queryByText('Original Farm timeline entry')).not.toBeInTheDocument();
  });

  it('keeps the newer timeline load for the SAME customer when the older one lands last', async () => {
    // No route change here, so the record binding cannot separate these two loads
    // — only call order can. Without the sequence half the slow first read lands
    // last and reverts the timeline to before the call just logged.
    const slowFirstRead = openGate();
    installTables(async (customerId, nth) => {
      if (nth === 1) await slowFirstRead.reached;
      return { data: timelineRow(nth === 1 ? `${customerId} timeline before the call` : `${customerId} timeline including the call`), error: null };
    });
    mockRpc.mockResolvedValue({ data: loggedInteraction, error: null });

    renderDetail();
    await screen.findByDisplayValue('Original Farm');
    fireEvent.click(screen.getByRole('button', { name: 'Timeline', expanded: false }));

    // That first read is still open; log a call, whose refresh answers immediately.
    await logAnInteraction();
    expect(await screen.findByText('customer-1 timeline including the call')).toBeInTheDocument();

    slowFirstRead.open();
    await waitFor(() => expect(screen.getByText('customer-1 timeline including the call')).toBeInTheDocument());
    expect(screen.queryByText('customer-1 timeline before the call')).not.toBeInTheDocument();
  });

  it('lets two open sections load side by side without one cancelling the other', async () => {
    // One page, several sections: opening Deliveries while the timeline read is still
    // out must not count as a newer load of the timeline and strand it on a spinner.
    const slowTimeline = openGate();
    installTables(async (customerId) => {
      await slowTimeline.reached;
      return { data: timelineRow(`${customerId} timeline entry`), error: null };
    });

    renderDetail();
    await screen.findByDisplayValue('Original Farm');
    fireEvent.click(screen.getByRole('button', { name: 'Timeline', expanded: false }));
    await screen.findByText('Loading timeline...');
    fireEvent.click(screen.getByRole('button', { name: 'Deliveries', expanded: false }));
    expect(screen.getByRole('button', { name: 'Timeline', expanded: true })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Deliveries', expanded: true })).toBeInTheDocument();

    slowTimeline.open();
    expect(await screen.findByText('customer-1 timeline entry')).toBeInTheDocument();
    expect(screen.queryByText('Loading timeline...')).not.toBeInTheDocument();
  });

  it('keeps the open customer timeline loading when the previous customer save finishes first', async () => {
    // Completing the old save must not invalidate the already-started read
    // for the customer now on screen.
    const savedInteraction = openGate();
    const secondCustomerTimeline = openGate();
    installTables(async (customerId) => {
      if (customerId === 'customer-2') await secondCustomerTimeline.reached;
      return { data: timelineRow(customerId === 'customer-1' ? 'Original Farm timeline entry' : 'Second Farm timeline entry'), error: null };
    });
    mockRpc.mockImplementation(async (name: string) => {
      if (name !== 'log_customer_interaction') return { data: null, error: null };
      await savedInteraction.reached;
      return { data: loggedInteraction, error: null };
    });

    renderDetailWithCustomerSwitch();
    await screen.findByDisplayValue('Original Farm');
    fireEvent.click(screen.getByRole('button', { name: 'Timeline', expanded: false }));
    expect(await screen.findByText('Original Farm timeline entry')).toBeInTheDocument();

    await logAnInteraction();
    fireEvent.click(screen.getByRole('button', { name: 'Jump to customer 2' }));
    await screen.findByText('Loading timeline...');

    // The save for customer 1 returns while customer 2's read is still pending.
    savedInteraction.open();
    await waitForPreviousCustomerSave();
    secondCustomerTimeline.open();

    expect(await screen.findByText('Second Farm timeline entry')).toBeInTheDocument();
    expect(screen.queryByText('Loading timeline...')).not.toBeInTheDocument();
  });

  it('refuses an onLogged captured for the previous customer, so the open customer is not stranded loading', async () => {
    // The modal now remounts per customer, so a late save no longer calls the old
    // `onLogged`. The page's door check stays as a backstop for any closure that
    // outlives a route change; this fires such a closure directly.
    const secondCustomerTimeline = openGate();
    installTables(async (customerId) => {
      if (customerId === 'customer-2') await secondCustomerTimeline.reached;
      return { data: timelineRow(customerId === 'customer-1' ? 'Original Farm timeline entry' : 'Second Farm timeline entry'), error: null };
    });

    renderDetailWithCustomerSwitch();
    await screen.findByDisplayValue('Original Farm');
    fireEvent.click(screen.getByRole('button', { name: 'Timeline', expanded: false }));
    expect(await screen.findByText('Original Farm timeline entry')).toBeInTheDocument();
    const previousCustomerOnLogged = loggedCallbacks.get('customer-1');
    if (!previousCustomerOnLogged) throw new Error('the page rendered the interaction modal without onLogged');

    fireEvent.click(screen.getByRole('button', { name: 'Jump to customer 2' }));
    await screen.findByText('Loading timeline...');
    act(() => previousCustomerOnLogged());
    secondCustomerTimeline.open();

    expect(await screen.findByText('Second Farm timeline entry')).toBeInTheDocument();
    expect(screen.queryByText('Loading timeline...')).not.toBeInTheDocument();
  });
});

/**
 * The Financials tab asks for this customer's aging on Chicago's date, as the Accounts
 * Receivable pages and the customer card do. It used to ask for the browser's own date, so a
 * computer outside Central time could show a different balance than those screens. The clock is
 * pinned to 8:30pm Central with the computer set to UTC, where the browser's date is tomorrow.
 */
describe("CustomerDetail Financials tab uses Chicago's date for the aging", () => {
  const originalTz = process.env.TZ;

  beforeEach(() => {
    vi.clearAllMocks();
    customerIdempotencyState.reset();
    dirtyStates.length = 0;
    process.env.TZ = 'UTC';
    vi.useFakeTimers({ toFake: ['Date'] });
    // 8:30pm Central (CDT, UTC-5) on Tuesday 2026-10-20 is 01:30 UTC on Wednesday 2026-10-21.
    vi.setSystemTime(new Date('2026-10-21T01:30:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    // Assigning undefined would set the string "undefined", not unset it.
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it("asks get_ar_aging for Chicago's date in the evening, not the computer's tomorrow", async () => {
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') return customerQuery(() => original);
      return query({ data: [], error: null });
    });
    const agingDates: string[] = [];
    mockRpc.mockImplementation((name: string, args: { p_as_of_date?: string }) => {
      if (name === 'get_ar_aging') {
        agingDates.push(args.p_as_of_date ?? '');
        const rows = [{ customer_id: 'customer-1', farm_name: 'Original Farm', current_amount: 1234, days_30: 0, days_60: 0, days_90: 0, over_90: 0, total_outstanding: 1234 }];
        return { eq: () => Promise.resolve({ data: rows, error: null }) };
      }
      return Promise.resolve({ data: [], error: null });
    });

    renderDetail();
    await screen.findByDisplayValue('Original Farm');
    fireEvent.click(screen.getByRole('button', { name: 'Financials', expanded: false }));
    expect(await screen.findByText('$1,234.00')).toBeInTheDocument();
    expect(agingDates).toEqual(['2026-10-20']);
  });
});

describe('CustomerDetail save paused on the duplicate check (KI-77)', () => {
  function RouteButtons() {
    const navigate = useNavigate();
    return (
      <>
        <button type="button" onClick={() => navigate('/customers/customer-2')}>Jump to customer 2</button>
        <button type="button" onClick={() => navigate('/customers/customer-1')}>Back to customer 1</button>
      </>
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    customerIdempotencyState.reset();
    const record = (customerId: string) => (customerId === 'customer-2'
      ? { id: 'customer-2', farm_name: 'Second Farm', row_version: 3, crops: [], default_commission_split: null }
      : { id: 'customer-1', farm_name: 'Original Farm', row_version: 1, crops: [], default_commission_split: null });
    mockFrom.mockImplementation((table: string) => {
      if (table !== 'customers') return query({ data: [], error: null });
      const chain: Record<string, unknown> = {};
      let requested = 'customer-1';
      const self = (..._args: unknown[]) => chain;
      for (const name of ['neq', 'is', 'in', 'order', 'limit', 'single', 'insert', 'update', 'delete', 'select']) chain[name] = self;
      chain.eq = (_column: unknown, value: unknown) => { requested = String(value); return chain; };
      const settle = async (): Promise<QueryResult> => ({ data: record(requested), error: null });
      chain.maybeSingle = () => settle();
      chain.then = (resolve: (value: QueryResult) => unknown, reject?: (reason: unknown) => unknown) => settle().then(resolve, reject);
      chain.catch = (reject: (reason: unknown) => unknown) => settle().catch(reject);
      chain.finally = (callback: () => void) => settle().finally(callback);
      return chain;
    });
    mockRpc.mockResolvedValue({ data: { customer_id: 'customer-1' }, error: null });
  });

  it('does not resume a save the user left, even after coming back to the same customer', async () => {
    let finishCheck: (matches: unknown[]) => void = () => {};
    duplicateCheck.find.mockImplementationOnce(() => new Promise<unknown[]>((resolve) => { finishCheck = resolve; }));

    render(
      <MemoryRouter initialEntries={['/customers/customer-1']}>
        <RouteButtons />
        <Routes><Route path="/customers/:id" element={<CustomerDetail />} /></Routes>
      </MemoryRouter>,
    );
    fireEvent.change(await screen.findByDisplayValue('Original Farm'), { target: { value: 'Abandoned edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(duplicateCheck.find).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByText('Jump to customer 2'));
    expect(await screen.findByDisplayValue('Second Farm')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Back to customer 1'));
    expect(await screen.findByDisplayValue('Original Farm')).toBeInTheDocument();

    await act(async () => { finishCheck([]); });
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 50); }); });
    expect(mockRpc.mock.calls.filter(([name]) => name === 'save_customer'), 'the abandoned edit must never be written').toEqual([]);
    expect(screen.getByRole('button', { name: 'Save Changes' })).not.toBeDisabled();
  });
});

describe('CustomerDetail standing discount (billing plan M4b)', () => {
  const updates: unknown[] = [];
  beforeEach(() => {
    vi.clearAllMocks();
    customerIdempotencyState.reset();
    updates.length = 0;
    let saved = { ...original, standing_discount_pct: 3 };
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') {
        const q = customerQuery(() => saved as unknown as typeof original);
        const update = q.update as (...args: unknown[]) => unknown;
        q.update = (...args: unknown[]) => {
          updates.push(args[0]);
          saved = { ...saved, ...(args[0] as object), row_version: saved.row_version + 1 };
          return update(...args);
        };
        return q;
      }
      return query({ data: [], error: null });
    });
    mockRpc.mockResolvedValue({ data: null, error: null });
  });
  afterEach(() => { mockProfile.current = { id: 'admin-1', role: 'admin', full_name: 'Admin' }; });

  it('on live (billing M4 off) the customer has no standing discount box', async () => {
    billingM4.on = false;
    try {
      renderDetail();
      expect(await screen.findByLabelText('Finance charge rate')).toBeInTheDocument();
      expect(screen.queryByLabelText('Standing discount')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Save discount' })).not.toBeInTheDocument();
    } finally {
      billingM4.on = true;
    }
  });

  it('an admin changes the customer\'s rate with its own Save', async () => {
    renderDetail();
    const input = await screen.findByLabelText('Standing discount');
    expect(input).toHaveValue(3);
    expect(input).toHaveAccessibleDescription('%');
    expect(screen.getByRole('button', { name: 'Save discount' })).toBeDisabled();
    fireEvent.change(input, { target: { value: '2.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save discount' }));
    await waitFor(() => expect(updates).toEqual([{ standing_discount_pct: 2.5 }]));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', expect.stringContaining('2.5%')));
    expect(mockRpc).not.toHaveBeenCalledWith('save_customer', expect.anything());
    // The rate is saved: leaving the page must not warn about unsaved changes (staging walkthrough, 11 Nov).
    expect(dirtyStates[dirtyStates.length - 1]).toBe(false);
  });

  it('stays clean after the save under React StrictMode too', async () => {
    render(<StrictMode><MemoryRouter initialEntries={['/customers/customer-1']}><Routes><Route path="/customers/:id" element={<CustomerDetail />} /></Routes></MemoryRouter></StrictMode>);
    fireEvent.change(await screen.findByLabelText('Standing discount'), { target: { value: '2.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save discount' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', expect.stringContaining('2.5%')));
    expect(dirtyStates[dirtyStates.length - 1]).toBe(false);
  });

  it('refuses more than two decimals or over 100 before writing', async () => {
    renderDetail();
    const input = await screen.findByLabelText('Standing discount');
    fireEvent.change(input, { target: { value: '101' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save discount' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('0 to 100')));
    expect(updates).toEqual([]);
  });

  it('a save that finishes after the page moved to another customer leaves that customer alone', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    mockFrom.mockImplementation((table: string) => {
      if (table !== 'customers') return query({ data: [], error: null });
      let current: unknown = null;
      const q = customerQuery(() => (current ?? { ...original, standing_discount_pct: 3 }) as unknown as typeof original);
      const update = q.update as (...args: unknown[]) => unknown;
      q.update = (...args: unknown[]) => {
        updates.push(args[0]);
        current = { ...original, standing_discount_pct: 2.5, row_version: 5 };
        update(...args);
        const then = q.then as (...a: unknown[]) => unknown;
        q.then = (...a: unknown[]) => gate.then(() => then(...a));
        return q;
      };
      return q;
    });
    renderDetailWithCustomerSwitch();
    fireEvent.change(await screen.findByLabelText('Standing discount'), { target: { value: '2.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save discount' }));
    await waitFor(() => expect(updates).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Jump to customer 2' }));
    await act(async () => { release(); await gate; });
    expect(mockToast).not.toHaveBeenCalledWith('success', expect.stringContaining('Standing discount set'));
  });

  it('a non-admin sees the rate but cannot change it', async () => {
    mockProfile.current = { id: 'rep-1', role: 'sales_rep', full_name: 'Rep' };
    renderDetail();
    expect(await screen.findByLabelText('Standing discount')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save discount' })).not.toBeInTheDocument();
  });
});

describe('CustomerDetail Billing card (billing UI redesign)', () => {
  const billingCustomer = {
    ...original, payment_terms: 'Net 30', credit_limit_cents: 2500000, standing_discount_pct: 3,
    finance_charge_rate: 18, finance_charge_enabled: true, finance_charge_grace_days: 10,
  };
  const REP_NOTE = 'Only an admin can change the price tier, credit limit and standing discount.';

  beforeEach(() => {
    vi.clearAllMocks();
    customerIdempotencyState.reset();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') return customerQuery(() => billingCustomer as unknown as typeof original);
      return query({ data: [], error: null });
    });
    mockRpc.mockResolvedValue({ data: { customer_id: 'customer-1', row_version: 5 }, error: null });
  });
  afterEach(() => { mockProfile.current = { id: 'admin-1', role: 'admin', full_name: 'Admin' }; });

  async function billingCard() {
    renderDetail();
    await screen.findByDisplayValue('Original Farm');
    const card = document.getElementById('customer-billing');
    if (!card) throw new Error('no Billing card');
    return card;
  }

  const savedPayload = () => (mockRpc.mock.calls.find(([name]) => name === 'save_customer')?.[1] as { p_customer_payload: Record<string, unknown> }).p_customer_payload;

  it('sits right after Contact, is in the jump bar, and holds every billing field', async () => {
    const card = await billingCard();
    expect(document.getElementById('customer-contact')?.nextElementSibling).toBe(card);
    expect(within(card).getByRole('heading', { name: 'Billing' })).toBeInTheDocument();
    const jump = screen.getByRole('navigation', { name: 'Jump to section' });
    expect(within(jump).getAllByRole('link').map((a) => a.textContent).slice(0, 2)).toEqual(['Contact', 'Billing']);

    for (const label of ['Price tier', 'Credit limit', 'Payment terms', 'Parent customer', 'Standing discount', 'Finance charge rate', 'Grace period']) {
      expect(within(card).getByLabelText(label)).toBeInTheDocument();
    }
    expect(within(card).getByRole('switch', { name: /charge finance charges/i })).toBeChecked();
    // Moved out of Contact, not copied.
    const contact = document.getElementById('customer-contact') as HTMLElement;
    expect(within(contact).queryByLabelText(/tier|credit|discount|finance|grace|terms|parent/i)).not.toBeInTheDocument();

    const discount = within(card).getByLabelText('Standing discount');
    expect(discount).toHaveValue(3);
    expect(discount.parentElement).toHaveTextContent('%');
    expect(within(card).getByText('Saves on its own, right away. Save changes below does not include it.')).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Save discount' })).toBeDisabled();
    expect(within(card).queryByText(REP_NOTE)).not.toBeInTheDocument();
  });

  it('an admin edits every billing field; Save Changes carries all but the discount', async () => {
    const card = await billingCard();
    for (const label of ['Price tier', 'Credit limit', 'Payment terms', 'Standing discount', 'Finance charge rate', 'Grace period']) {
      expect(within(card).getByLabelText(label)).toBeEnabled();
    }
    fireEvent.change(within(card).getByLabelText('Price tier'), { target: { value: '2' } });
    fireEvent.change(within(card).getByLabelText('Credit limit'), { target: { value: '500' } });
    fireEvent.change(within(card).getByLabelText('Payment terms'), { target: { value: 'Net 15' } });
    fireEvent.change(within(card).getByLabelText('Standing discount'), { target: { value: '4' } });
    fireEvent.change(within(card).getByLabelText('Finance charge rate'), { target: { value: '12' } });
    fireEvent.change(within(card).getByLabelText('Grace period'), { target: { value: '5' } });
    fireEvent.click(within(card).getByRole('switch', { name: /charge finance charges/i }));

    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_customer', expect.anything()));
    expect(savedPayload()).toMatchObject({
      assigned_tier: 2, credit_limit_cents: 50000, payment_terms: 'Net 15',
      finance_charge_rate: 12, finance_charge_grace_days: 5, finance_charge_enabled: false,
    });
    expect(savedPayload()).not.toHaveProperty('standing_discount_pct');
  });

  it('a sales rep sees the admin note first and the same locked fields as before', async () => {
    mockProfile.current = { id: 'rep-1', role: 'sales_rep', full_name: 'Rep One' };
    const card = await billingCard();
    const note = within(card).getByText(REP_NOTE);
    const firstField = within(card).getByLabelText('Price tier');
    expect(note.compareDocumentPosition(firstField) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    for (const label of ['Price tier', 'Credit limit', 'Standing discount']) {
      expect(within(card).getByLabelText(label)).toBeDisabled();
    }
    for (const label of ['Payment terms', 'Parent customer', 'Finance charge rate', 'Grace period']) {
      expect(within(card).getByLabelText(label)).toBeEnabled();
    }
    expect(within(card).getByRole('switch', { name: /charge finance charges/i })).toBeEnabled();
    expect(within(card).queryByRole('button', { name: 'Save discount' })).not.toBeInTheDocument();
    expect(within(card).queryByText(/saves on its own/i)).not.toBeInTheDocument();

    // Finance charge fields stay editable by anyone who can edit the form, as today.
    fireEvent.change(within(card).getByLabelText('Finance charge rate'), { target: { value: '12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('save_customer', expect.anything()));
    expect(savedPayload()).toMatchObject({ finance_charge_rate: 12, assigned_tier: 1, credit_limit_cents: 2500000 });
  });

  it('keeps the standing discount off the New Customer form', async () => {
    render(<MemoryRouter initialEntries={['/customers/new']}><Routes><Route path="/customers/:id" element={<CustomerDetail />} /></Routes></MemoryRouter>);
    await screen.findByRole('button', { name: 'Create Customer' });
    const card = document.getElementById('customer-billing') as HTMLElement;
    expect(within(card).getByLabelText('Price tier')).toBeEnabled();
    expect(within(card).queryByLabelText('Standing discount')).not.toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: 'Save discount' })).not.toBeInTheDocument();
  });
});

describe('CustomerDetail removing an address a delivery uses (#3099)', () => {
  const eastFarm = { id: 'addr-1', customer_id: 'customer-1', label: 'East Farm', address_line: '1 Road', city: '', state: '', zip: '', delivery_notes: '', is_default: false };
  const northFarm = { id: 'addr-9', customer_id: 'customer-2', label: 'North Farm', address_line: '9 Road', city: '', state: '', zip: '', delivery_notes: '', is_default: false };
  const westFarm = { id: 'addr-2', customer_id: 'customer-1', label: 'West Farm', address_line: '2 Road', city: '', state: '', zip: '', delivery_notes: '', is_default: false };

  function setup(addressesAfterSave: unknown[] | null, afterSaveError: unknown = null) {
    vi.clearAllMocks();
    customerIdempotencyState.reset();
    let addressReads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') return customerQuery(() => original);
      if (table === 'customer_addresses') {
        addressReads += 1;
        return query(addressReads === 1 ? { data: [eastFarm, westFarm], error: null } : { data: addressesAfterSave, error: afterSaveError });
      }
      return query({ data: [], error: null });
    });
    mockRpc.mockResolvedValue({ data: { customer_id: 'customer-1', row_version: 5 }, error: null });
  }

  it('says the address was kept instead of a bare "Customer updated"', async () => {
    setup([eastFarm, westFarm]);
    renderDetail();
    await screen.findByDisplayValue('East Farm');
    fireEvent.click(screen.getByRole('button', { name: 'Remove address 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning',
      'Customer updated, but the address "East Farm" was kept because a delivery uses it.'));
    expect(mockToast).not.toHaveBeenCalledWith('success', 'Customer updated');
    expect(await screen.findByDisplayValue('East Farm')).toBeInTheDocument();
  });

  it('still says "Customer updated" when the removed address is really gone', async () => {
    setup([westFarm]);
    renderDetail();
    await screen.findByDisplayValue('East Farm');
    fireEvent.click(screen.getByRole('button', { name: 'Remove address 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('success', 'Customer updated'));
    expect(mockToast).not.toHaveBeenCalledWith('warning', expect.stringContaining('was kept'));
  });

  it('does not say a plain "Customer updated" when the addresses cannot be re-read', async () => {
    setup(null, { message: 'network down' });
    renderDetail();
    await screen.findByDisplayValue('East Farm');
    fireEvent.click(screen.getByRole('button', { name: 'Remove address 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('warning', expect.stringContaining('could not be reloaded')));
    expect(mockToast).not.toHaveBeenCalledWith('success', 'Customer updated');
  });

  it('says nothing over customer 2 when the page moved there during the re-read', async () => {
    setup([eastFarm, westFarm]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    mockFrom.mockImplementation((table: string) => {
      if (table === 'customers') return customerQuery(() => original);
      if (table !== 'customer_addresses') return query({ data: [], error: null });
      reads += 1;
      // Read 1 loads customer 1; read 2 is its held post-save re-read; later reads load customer 2.
      const q = query({ data: reads > 2 ? [northFarm] : [eastFarm, westFarm], error: null });
      if (reads === 2) {
        const held = gate.then(() => ({ data: [eastFarm, westFarm], error: null }));
        q.then = held.then.bind(held);
      }
      return q;
    });
    renderDetailWithCustomerSwitch();
    await screen.findByDisplayValue('East Farm');
    fireEvent.click(screen.getByRole('button', { name: 'Remove address 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(reads).toBe(2));

    fireEvent.click(screen.getByRole('button', { name: 'Jump to customer 2' }));
    await screen.findByDisplayValue('North Farm');
    release();
    await act(async () => { await gate; });

    // Customer 1's late re-read must not land in customer 2's form.
    expect(screen.getByDisplayValue('North Farm')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('East Farm')).not.toBeInTheDocument();

    expect(mockToast).not.toHaveBeenCalledWith('warning', expect.stringContaining('could not be reloaded'));
    expect(mockToast).not.toHaveBeenCalledWith('warning', expect.stringContaining('was kept'));
  });
});
