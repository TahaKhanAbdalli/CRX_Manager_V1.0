/**
 * FieldApplicationInvoice.test.tsx — Phase 1 (2026-04-29)
 *
 * Tests the contract between this page and the Phase 1 RPCs. Mock-only;
 * matrix-style behavioral tests (60/40 splits, Mode A vs B arithmetic) live
 * in the Playwright E2E spec.
 *
 * Key contracts pinned here:
 *   - save_field_app_invoice is called with the 7-arg jsonb shape (the migration
 *     added p_application_service_id between p_performed_by and p_idempotency_key).
 *   - Post button routes to post_invoice_group when invoice_group_id is set,
 *     and to post_invoice otherwise (this is the "atomic group post" wiring).
 *   - When the loaded invoice belongs to a 2+ sibling group, the blue banner
 *     listing the sibling invoices renders.
 *   - Edit is locked across the whole group when ANY sibling is in a status
 *     other than draft/unposted (the migration's group-aware lock surface).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent, waitFor, within } from '@testing-library/react';
import FieldApplicationInvoice from './FieldApplicationInvoice';
import FieldApplicationInvoiceRoute from '../components/FieldApplicationInvoiceRoute';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ── Hoisted shared mocks ────────────────────────────────────────────────────
const {
  mockFrom,
  mockRpc,
  mockToast,
  mockNavigate,
  mockUseParams,
  mockUseUnsavedChanges,
  mockBlockerReset,
  mockBlockerProceed,
} = vi.hoisted(() => {
  const mockRpc = vi.fn();
  const mockFrom = vi.fn();
  const mockToast = vi.fn();
  const mockNavigate = vi.fn();
  const mockUseParams = vi.fn();
  const mockUseUnsavedChanges = vi.fn();
  const mockBlockerReset = vi.fn();
  const mockBlockerProceed = vi.fn();
  return { mockFrom, mockRpc, mockToast, mockNavigate, mockUseParams, mockUseUnsavedChanges, mockBlockerReset, mockBlockerProceed };
});

// Fixtures already carry cost; the admin cost read (get_admin_cost_fields) passes rows through.
vi.mock('../lib/costFields', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/costFields')>()),
  withAdminCost: async (_table: string, row: unknown) => row,
  withAdminCosts: async (_table: string, rows: readonly unknown[]) => [...rows],
  withAdminNestedCosts: async (_table: string, rows: readonly unknown[]) => [...rows],
}));

vi.mock('../lib/db', () => ({
  // The version-bearing reads use the invoices_postable view (20261022090000): same rows as invoices here.
  supabase: { from: (table: string) => mockFrom(table === 'invoices_postable' ? 'invoices' : table), rpc: mockRpc },
  assertRpcResult: <T,>(data: T) => data,
  checkMutationResult: () => {},
  sanitizeError: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  RpcErrorCodes: {
    ZERO_APPLIED_ACRES: 'ZERO_APPLIED_ACRES',
    ACTOR_MISMATCH: 'ACTOR_MISMATCH',
    INVOICE_SEASON_DATE_CHANGE_NOT_ALLOWED: 'INVOICE_SEASON_DATE_CHANGE_NOT_ALLOWED',
    INVOICE_FILED_SEASON_CHANGE_NOT_ALLOWED: 'INVOICE_FILED_SEASON_CHANGE_NOT_ALLOWED',
    FIELD_APP_PAYER_CHANGED: 'FIELD_APP_PAYER_CHANGED',
    FIELD_APP_DRAFT_CHANGED: 'FIELD_APP_DRAFT_CHANGED',
  },
  rpcCodeDetail: (err: unknown, code: string) => {
    const m = err instanceof Error ? err.message : String((err as { message?: string } | null)?.message ?? err ?? '');
    return m === code ? '' : m.startsWith(`${code}:`) ? m.slice(code.length + 1).trim() : null;
  },
  hasRpcCode: (err: unknown, code: string) => {
    const m = err instanceof Error ? err.message : String((err as { message?: string } | null)?.message ?? err ?? '');
    return m === code || m.startsWith(`${code}:`) || m.startsWith(`${code} `);
  },
}));

vi.mock('../lib/sentry', () => ({
  Sentry: { captureException: vi.fn() },
}));

vi.mock('../lib/activityLogger', () => ({
  logActivity: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ profile: { id: 'user-1', role: 'admin' }, role: 'admin' }),
}));

vi.mock('../components/ui/Toast', () => ({
  useToast: () => ({ toast: mockToast }),
}));

vi.mock('../hooks/useIdempotencyKey', () => ({
  useIdempotencyKey: () => ({ getKey: () => 'test-idem-key', resetKey: vi.fn() }),
}));

vi.mock('../hooks/useUnsavedChanges', () => ({
  useUnsavedChanges: mockUseUnsavedChanges,
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => mockNavigate,
  useParams: () => mockUseParams(),
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
  useNavigationType: () => 'POP',
  useLocation: () => ({ key: 'default', pathname: '/', search: '', hash: '', state: null }),
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string } & Record<string, unknown>) => (
    <a href={to} {...rest}>{children}</a>
  ),
}));

// SelectLocationsModal is rendered. Most tests don't drive it; the #33 discount
// test does, so the mock exposes a button that fires onSelect with a single field
// (a real Field shape) when the modal is open. Backward compatible — tests that
// never open the modal never see the button.
vi.mock('../components/field-app/SelectLocationsModal', () => {
  const field = {
    id: 'field-1',
    field_name: 'North 80',
    crop_type: 'corn',
    total_acres: 40,
    measured_acres: 40,
    override_acres: null,
    customer_name: 'Farm A',
  };
  function MockSelectLocations({ isOpen, onSelect }: { isOpen: boolean; onSelect: (fields: unknown[]) => void }) {
    return isOpen ? (
      <>
        <button
          type="button"
          data-testid="mock-select-one-field"
          onClick={() => onSelect([field])}
        >
          pick field
        </button>
        <button
          type="button"
          data-testid="mock-select-two-fields"
          onClick={() => onSelect([field, {
            ...field, id: 'field-2', field_name: 'South 20', total_acres: 20, measured_acres: 20,
          }])}
        >
          pick both fields
        </button>
        {/* Clearing every location is a real operator action and its own code path:
            deriveShares returns early on an empty list, so it is the case where a
            success-only preview invalidation would have left stale prices on screen. */}
        <button
          type="button"
          data-testid="mock-select-no-fields"
          onClick={() => onSelect([])}
        >
          clear fields
        </button>
      </>
    ) : null;
  }
  return { default: MockSelectLocations };
});

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * Build a chainable `from('table')` mock where every terminal call resolves
 * to { data, error }. The page calls .single() (for the invoice fetch),
 * .order() (twice — sort_order + sort_order), and .eq() (multiple), so we
 * make the chain return itself everywhere and let the leaf return the data
 * provided.
 */
function makeFromMock(perTable: Record<string, { data: unknown; error?: unknown }>) {
  return vi.fn().mockImplementation((table: string) => {
    const result = perTable[table] ?? { data: [], error: null };
    const chain: Record<string, unknown> = {};
    const term = vi.fn().mockResolvedValue({ data: result.data, error: result.error || null });
    const single = vi.fn().mockResolvedValue({
      data: Array.isArray(result.data) ? result.data[0] ?? null : result.data,
      error: result.error || null,
    });
    chain.select = vi.fn().mockReturnValue(chain);
    chain.eq = vi.fn().mockReturnValue(chain);
    chain.in = vi.fn().mockReturnValue(chain);
    chain.is = vi.fn().mockReturnValue(chain);
    chain.not = vi.fn().mockReturnValue(chain);
    chain.or = vi.fn().mockReturnValue(chain);
    chain.order = vi.fn().mockReturnValue(chain);
    chain.limit = vi.fn().mockReturnValue(chain);
    chain.update = vi.fn().mockReturnValue(chain);
    chain.insert = vi.fn().mockReturnValue(chain);
    chain.delete = vi.fn().mockReturnValue(chain);
    chain.single = single;
    chain.maybeSingle = single;
    // The page awaits chains terminated by .order(...) (returning array data).
    // Make .order() ALSO be thenable so `await query.eq(...).order(...)` resolves.
    // A count read (select with { count: 'exact', head: true }) gets the list's length, as the
    // server answers it.
    const thenable = (resolve: (v: { data: unknown; error: unknown; count: number | null }) => void) =>
      resolve({ data: result.data, error: result.error || null, count: Array.isArray(result.data) ? result.data.length : null });
    chain.then = thenable;
    chain.term = term;
    return chain;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockUseParams.mockReturnValue({ id: undefined });
  mockRpc.mockResolvedValue({ data: null, error: null });
  mockUseUnsavedChanges.mockReturnValue({
    state: 'unblocked',
    reset: mockBlockerReset,
    proceed: mockBlockerProceed,
  });
});

describe('FieldApplicationInvoice — unsaved navigation', () => {
  it('renders the shared Stay/Leave prompt and wires both blocker actions', async () => {
    mockUseUnsavedChanges.mockReturnValue({
      state: 'blocked',
      reset: mockBlockerReset,
      proceed: mockBlockerProceed,
    });
    mockFrom.mockImplementation(makeFromMock({}));

    await renderPage();

    expect(screen.getByRole('alertdialog', { name: 'Leave without saving?' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(mockBlockerReset).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(mockBlockerProceed).toHaveBeenCalledOnce();
  });
});

async function renderPage() {
  let result!: ReturnType<typeof render>;
  await act(async () => {
    result = render(<FieldApplicationInvoice />);
  });
  return result;
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('FieldApplicationInvoice — new invoice (no id)', () => {
  beforeEach(() => {
    mockUseParams.mockReturnValue({ id: undefined });
    mockFrom.mockImplementation(makeFromMock({}));
  });

  it('renders the New Field Application Invoice header and tabs', async () => {
    await renderPage();
    expect(screen.getByText('New Field Application Invoice')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Chemicals\/Charges/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Customers$/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Applied Info/i })).toBeInTheDocument();
  });

  it('shows the Save button (no Post button on a brand-new invoice)', async () => {
    await renderPage();
    expect(screen.getByRole('button', { name: /^Save$/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Post$/i })).not.toBeInTheDocument();
  });

  it('mounts the ApplicationServicePicker dropdown (Phase 1: drives service fee)', async () => {
    await renderPage();
    expect(screen.getByText('Application Service')).toBeInTheDocument();
  });

  it('shows no terms picker until fields name the customers (KI-14: terms are per customer)', async () => {
    await renderPage();
    expect(screen.queryByLabelText(/Payment Terms/)).not.toBeInTheDocument();
    expect(screen.getByText(/Each customer.s terms, once fields are chosen/)).toBeInTheDocument();
  });

  it('refuses a blank transaction date before calling the save RPC', async () => {
    await renderPage();

    const dateLabel = screen.getByText('Transaction Date');
    const dateInput = dateLabel.parentElement?.querySelector('input[type="date"]');
    expect(dateInput).toBeInstanceOf(HTMLInputElement);

    fireEvent.change(dateInput as HTMLInputElement, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    expect(mockToast).toHaveBeenCalledWith('error', 'Choose a transaction date before saving.');
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it('Ctrl+S runs the same Save, including its checks', async () => {
    await renderPage();
    const dateInput = screen.getByText('Transaction Date').parentElement?.querySelector('input[type="date"]');
    fireEvent.change(dateInput as HTMLInputElement, { target: { value: '' } });
    fireEvent.keyDown(document, { key: 's', ctrlKey: true });

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', 'Choose a transaction date before saving.'));
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it('clicking Save calls save_field_app_invoice with the 7-arg Phase 1 shape', async () => {
    mockRpc.mockResolvedValueOnce({
      data: { invoice_ids: ['new-inv-1'], invoice_group_id: null },
      error: null,
    });
    await renderPage();

    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalled());

    const [name, args] = mockRpc.mock.calls[0];
    expect(name).toBe('save_field_app_invoice');
    expect(args).toMatchObject({
      p_invoice_id: null,
      p_performed_by: 'user-1',
      p_application_service_id: null,
      p_idempotency_key: 'test-idem-key',
    });
    expect(args.p_invoice).toBeDefined();
    expect(Array.isArray(args.p_locations)).toBe(true);
    expect(Array.isArray(args.p_chemicals)).toBe(true);
  });

  it.each([
    ['FIELD_APP_UNIT_UNCONVERTIBLE', 'Set the unit for "Dry product" before saving its cost.'],
    ['FIELD_APP_UNIT_AMOUNT_TOO_SMALL', 'The price per unit for "Dry product" rounds to zero cents.'],
    ['FIELD_APP_QUANTITY_TOO_LARGE', 'The quantity for "Dry product" is too large to fit on an invoice line in MG.'],
    ['FIELD_APP_RATE_PRECISION', 'The rate for "Dry product" has more than 4 decimal places. Enter it with at most 4 decimal places, or in a smaller unit.'],
  ])('shows the field invoice save refusal %s in plain English', async (code, detail) => {
    mockRpc.mockResolvedValueOnce({ data: null, error: { code: 'P0001', message: `${code}: ${detail}` } });
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining(`Nothing was saved. ${detail}`)));
  });

  it('disables invoice inputs while Save is in flight', async () => {
    let resolveSave!: (value: { data: { invoice_ids: string[]; invoice_group_id: null }; error: null }) => void;
    mockRpc.mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve; }));
    mockFrom.mockImplementation(makeFromMock({ invoices: { data: [{ id: 'new-inv-1', customer_id: 'cust-A' }] } }));
    await renderPage();

    const notesInput = screen.getByPlaceholderText('Printed at top of invoice');
    fireEvent.change(notesInput, { target: { value: 'Draft notes' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    await waitFor(() => expect(notesInput).toBeDisabled());
    expect(screen.getByRole('button', { name: /^Save$/i })).toBeDisabled();

    await act(async () => {
      resolveSave({ data: { invoice_ids: ['new-inv-1'], invoice_group_id: null }, error: null });
    });
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/invoices/field-app/new-inv-1', { replace: true }));
  });

  it('navigates to the new invoice URL after Save returns invoice_ids', async () => {
    mockRpc.mockResolvedValueOnce({
      data: { invoice_ids: ['new-inv-1'], invoice_group_id: null },
      error: null,
    });
    mockFrom.mockImplementation(makeFromMock({ invoices: { data: [{ id: 'new-inv-1', customer_id: 'cust-A' }] } }));
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/invoices/field-app/new-inv-1', { replace: true });
    });
  });

  it('shows a group-aware success toast when Save returns a non-null invoice_group_id', async () => {
    mockRpc.mockResolvedValueOnce({
      data: { invoice_ids: ['inv-a', 'inv-b'], invoice_group_id: 'grp-1' },
      error: null,
    });
    // The billing step resolves each saved invoice to its customer first.
    mockFrom.mockImplementation(makeFromMock({
      invoices: { data: [{ id: 'inv-a', customer_id: 'cust-A' }, { id: 'inv-b', customer_id: 'cust-B' }] },
    }));
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => {
      expect(mockToast).toHaveBeenCalledWith('success', expect.stringMatching(/group of 2/));
    });
  });
});

// #33 (money-lens MED #1): on a BRAND-NEW invoice the per-customer Discount Earned
// editor must capture keystrokes and carry them into update_field_app_invoice_billing
// at save. Before the fix the editor draft was keyed by invoice id (undefined on a new
// invoice), so every keystroke was silently dropped and the discount persisted as 0.
// This test drives the natural create → pick field → Preview → type discount → Save
// flow and asserts the typed discount reaches the billing RPC as non-zero cents.
describe('FieldApplicationInvoice — #33 discount on a NEW invoice reaches the billing RPC', () => {
  // The date-change tests below move the transaction date to 2026-10-01. The page defaults it
  // to today in Chicago, so on 2026-10-01 itself the "change" was a no-op and the tests failed
  // (they were written on 2026-09-30). Pin only Date -- timers stay real so waitFor still
  // polls -- to noon Chicago on 2026-09-30, the last day of season 2026.
  function pinClockToSeasonEve() {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-30T17:00:00Z'));
  }
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    mockUseParams.mockReturnValue({ id: undefined });
    // After save, the page re-fetches the created invoice to map id -> customer_id.
    mockFrom.mockImplementation(
      makeFromMock({
        invoices: { data: [{ id: 'new-inv-1', customer_id: 'cust-A' }] },
        field_app_locations: { data: [] },
        invoice_items: { data: [] },
        invoice_shares: { data: [] },
      }),
    );
    // Route each RPC by name. derive + preview return one customer (cust-A); save
    // returns the new id; the billing RPC just succeeds.
    mockRpc.mockImplementation((name: string) => {
      if (name === 'derive_customer_shares_from_fields') {
        return Promise.resolve({
          data: {
            rows: [],
            customers: [{ customer_id: 'cust-A', customer_name: 'Farm A', is_primary: true, total_share_acres: 40, overall_split_pct: 100, tier: 1 }],
            total_applied_acres: 40,
            field_count: 1,
            fallback_used_field_ids: [],
          },
          error: null,
        });
      }
      if (name === 'preview_field_app_invoice_split') {
        return Promise.resolve({
          data: {
            per_customer: [{ customer_id: 'cust-A', customer_name: 'Farm A', is_primary: true, tier: 1, total_cents: 100000, lines: [] }],
            grand_total_cents: 100000,
            customer_count: 1,
            shares_detail: { rows: [], customers: [], total_applied_acres: 40, field_count: 1, fallback_used_field_ids: [] },
          },
          error: null,
        });
      }
      if (name === 'save_field_app_invoice') {
        return Promise.resolve({ data: { invoice_ids: ['new-inv-1'], invoice_group_id: null }, error: null });
      }
      // update_field_app_applied_info + update_field_app_invoice_billing
      return Promise.resolve({ data: { success: true }, error: null });
    });
  });

  it('types a discount on the new invoice Preview and it reaches update_field_app_invoice_billing (not dropped)', async () => {
    await renderPage();

    // 1) Open the locations modal and pick a field → derives shares (cust-A).
    fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));
    await waitFor(() =>
      expect(mockRpc.mock.calls.some((c) => c[0] === 'derive_customer_shares_from_fields')).toBe(true),
    );

    // 2) Click Preview → server-computed per-customer table renders the editable
    //    Discount Earned input for cust-A.
    fireEvent.click(screen.getByRole('button', { name: /^Preview$/i }));
    const discountInput = await screen.findByTitle(/Early-pay discount earned/i);

    // 3) Type a $25.00 discount on the brand-new invoice.
    fireEvent.change(discountInput, { target: { value: '25.00' } });

    // 4) Save → the billing RPC must receive cust-A's invoice with 2500 cents.
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    await waitFor(() => {
      const billingCall = mockRpc.mock.calls.find((c) => c[0] === 'update_field_app_invoice_billing');
      expect(billingCall).toBeDefined();
      const discounts = (billingCall![1] as { p_discounts: Record<string, { amount_cents: number; date: string | null }> }).p_discounts;
      // The new invoice id maps to cust-A; the typed $25.00 must arrive as 2500 cents.
      expect(discounts['new-inv-1']).toBeDefined();
      expect(discounts['new-inv-1'].amount_cents).toBe(2500);
    });
  });

  it('KI-14: a new customer defaults to its own terms (never a stamped Net 30); Custom needs a date; the save sends terms per invoice', async () => {
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));
    const terms = await screen.findByLabelText('Payment Terms') as HTMLSelectElement;
    expect(terms.value).toBe('');
    expect(screen.getByRole('option', { name: /^Customer.s terms$/ })).toBeInTheDocument();
    expect(screen.getByText(/From the customer.s terms/)).toBeInTheDocument();

    fireEvent.change(terms, { target: { value: 'Custom date…' } });
    expect(screen.getByLabelText('Due Date')).toBeRequired();
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    expect(mockToast).toHaveBeenCalledWith('error', 'Choose a custom due date before saving.');
    expect(mockRpc.mock.calls.some((c) => c[0] === 'save_field_app_invoice')).toBe(false);

    fireEvent.change(terms, { target: { value: 'Net 15' } });
    expect(screen.queryByLabelText('Due Date')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => {
      const billingCall = mockRpc.mock.calls.find((c) => c[0] === 'update_field_app_invoice_billing');
      expect(billingCall).toBeDefined();
      const args = billingCall![1] as Record<string, unknown>;
      expect(args.p_terms_by_invoice).toEqual({ 'new-inv-1': { payment_terms: 'Net 15', due_date: null } });
      expect(args.p_payment_terms).toBeUndefined();
      expect(args.p_due_date).toBeUndefined();
    });
  });

  it.each([
    ['Net 15', '2026-10-15'],
    [null, '2026-10-30'], // blank customer terms count as Net 30, like the database trigger
  ])('KI-14: "Customer’s terms" shows the date from the customer’s own terms (%s) before the first save; the save still sends blank terms', async (customerTerms, expectedDue) => {
    pinClockToSeasonEve();
    mockFrom.mockImplementation(makeFromMock({
      invoices: { data: [{ id: 'new-inv-1', customer_id: 'cust-A' }] },
      customers: { data: [{ id: 'cust-A', payment_terms: customerTerms }] },
    }));
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));
    expect(((await screen.findByLabelText('Payment Terms')) as HTMLSelectElement).value).toBe('');
    await waitFor(() => expect(screen.getByText('Due Date').nextElementSibling).toHaveTextContent(expectedDue));
    expect(screen.queryByText(/From the customer.s terms/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => {
      const billingCall = mockRpc.mock.calls.find((c) => c[0] === 'update_field_app_invoice_billing');
      expect(billingCall).toBeDefined();
      expect((billingCall![1] as Record<string, unknown>).p_terms_by_invoice)
        .toEqual({ 'new-inv-1': { payment_terms: null, due_date: null } });
    });
  });

  it('KI-14: a saved un-split invoice keys its terms picker to its own billed customer, even when its field names another grower (Taha, PR #1556)', async () => {
    mockUseParams.mockReturnValue({ id: 'inv-saved' });
    mockFrom.mockImplementation(
      makeFromMock({
        invoices: {
          data: [{
            id: 'inv-saved', invoice_number: 'INV-2002', invoice_type: 'field_application', invoice_date: '2026-09-15',
            season: 2026, header_notes: '', status: 'draft', application_service_id: null, invoice_group_id: null,
            customer_id: 'cust-B', payment_terms: 'Net 30', total_amount_cents: 100000, discount_earned_cents: null,
          }],
        },
        field_app_locations: { data: [] },
        invoice_items: { data: [] },
        invoice_shares: { data: [] },
      }),
    );
    const routed = mockRpc.getMockImplementation()!;
    mockRpc.mockImplementation((name: string, args: unknown) =>
      name === 'save_field_app_invoice'
        ? Promise.resolve({ data: { invoice_ids: ['inv-saved'], invoice_group_id: null }, error: null })
        : routed(name, args));
    await renderPage();
    await screen.findByText(/Field Application INV-2002/);
    fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));
    await waitFor(() =>
      expect(mockRpc.mock.calls.some((c) => c[0] === 'derive_customer_shares_from_fields')).toBe(true),
    );
    // One picker (the share names cust-A, the invoice stays billed to cust-B), showing cust-B's Net 30.
    const pickers = screen.getAllByLabelText(/^Payment Terms/) as HTMLSelectElement[];
    expect(pickers).toHaveLength(1);
    expect(pickers[0].value).toBe('Net 30');
    fireEvent.change(pickers[0], { target: { value: 'Net 15' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => {
      const billingCall = mockRpc.mock.calls.find((c) => c[0] === 'update_field_app_invoice_billing');
      expect(billingCall).toBeDefined();
      expect((billingCall![1] as Record<string, unknown>).p_terms_by_invoice)
        .toEqual({ 'inv-saved': { payment_terms: 'Net 15', due_date: null } });
    });
  });

  it.each([
    ['1.005', null],
    ['1e2', null],
    ['1.01', 101],
    ['-5', 0],
  ])('a typed discount of %s is sent in exact cents, or refused before anything is saved', async (typed, cents) => {
    // A binary-float parse turned "$1.005" into 100 cents (Luna, PR #893); more than two
    // decimal places is now refused like every other money input.
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));
    await waitFor(() =>
      expect(mockRpc.mock.calls.some((c) => c[0] === 'derive_customer_shares_from_fields')).toBe(true),
    );
    fireEvent.click(screen.getByRole('button', { name: /^Preview$/i }));
    fireEvent.change(await screen.findByTitle(/Early-pay discount earned/i), { target: { value: typed } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    if (cents === null) {
      expect(mockToast).toHaveBeenCalledWith('error', 'Discount Earned must be a plain dollar amount such as 25.00, with no more than two decimal places.');
      expect(mockRpc.mock.calls.some((c) => c[0] === 'save_field_app_invoice')).toBe(false);
      return;
    }
    await waitFor(() => {
      const billingCall = mockRpc.mock.calls.find((c) => c[0] === 'update_field_app_invoice_billing');
      expect(billingCall).toBeDefined();
      const discounts = (billingCall![1] as { p_discounts: Record<string, { amount_cents: number }> }).p_discounts;
      expect(discounts['new-inv-1'].amount_cents).toBe(cents);
    });
  });

  it.each(['Print', 'Email'])('%s refuses a typed discount that is not a plain dollar amount instead of putting a zero discount on the PDF', async (button) => {
    // Print and Email build the PDF from the form as typed, before any Save; a refused amount
    // must not be printed or sent to the customer as $0 (Codex review, PR #893).
    mockUseParams.mockReturnValue({ id: 'inv-saved' });
    mockFrom.mockImplementation(
      makeFromMock({
        invoices: {
          data: [{
            id: 'inv-saved', invoice_number: 'INV-2001', invoice_type: 'field_application', invoice_date: '2026-09-15',
            season: 2026, header_notes: '', status: 'draft', application_service_id: null, invoice_group_id: null,
            customer_id: 'cust-A', total_amount_cents: 100000, discount_earned_cents: null,
          }],
        },
        field_app_locations: { data: [] },
        invoice_items: { data: [] },
        invoice_shares: { data: [] },
      }),
    );
    await renderPage();
    await screen.findByText(/Field Application INV-2001/);
    fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));
    await waitFor(() =>
      expect(mockRpc.mock.calls.some((c) => c[0] === 'derive_customer_shares_from_fields')).toBe(true),
    );
    fireEvent.click(screen.getByRole('button', { name: /^Preview$/i }));
    fireEvent.change(await screen.findByTitle(/Early-pay discount earned/i), { target: { value: '1e2' } });

    const fromCallsBefore = mockFrom.mock.calls.length;
    const rpcCallsBefore = mockRpc.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${button}$`) }));
    expect(mockToast).toHaveBeenCalledWith('error', 'Discount Earned must be a plain dollar amount such as 25.00, with no more than two decimal places.');
    // Nothing was built or sent: no read of the customer's email, no send, no PDF download.
    await act(async () => { await Promise.resolve(); });
    expect(mockFrom.mock.calls.length).toBe(fromCallsBefore);
    expect(mockRpc.mock.calls.length).toBe(rpcCallsBefore);
    expect(screen.getByRole('button', { name: new RegExp(`^${button}$`) })).not.toBeDisabled();
  });

  it('KI-14: Print refuses a Custom due date left blank instead of printing the terms date', async () => {
    mockUseParams.mockReturnValue({ id: 'inv-saved' });
    mockFrom.mockImplementation(
      makeFromMock({
        invoices: {
          data: [{
            id: 'inv-saved', invoice_number: 'INV-2001', invoice_type: 'field_application', invoice_date: '2026-09-15',
            season: 2026, header_notes: '', status: 'draft', application_service_id: null, invoice_group_id: null,
            customer_id: 'cust-A', total_amount_cents: 100000, discount_earned_cents: null,
          }],
        },
        field_app_locations: { data: [] },
        invoice_items: { data: [] },
        invoice_shares: { data: [] },
      }),
    );
    await renderPage();
    await screen.findByText(/Field Application INV-2001/);
    fireEvent.change(await screen.findByLabelText('Payment Terms'), { target: { value: 'Custom date…' } });
    const fromCallsBefore = mockFrom.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: /^Print$/ }));
    expect(mockToast).toHaveBeenCalledWith('error', 'Choose a custom due date before printing.');
    await act(async () => { await Promise.resolve(); });
    expect(mockFrom.mock.calls.length).toBe(fromCallsBefore);
  });

  // The transaction date decides the SEASON, and the season selects the
  // customer_application_rates row — so it changes the PRICE exactly as much as locations,
  // chemicals and the service selector do, all of which already invalidate the preview.
  // Before this guard, previewing on one side of October 1 and then moving the date across it
  // left the OLD per-acre rate on screen while save charged the new one, so the breakdown the
  // operator approves was not the one billed (Codex push-proof review, 2026-09-04).
  it('sends the transaction date to preview_field_app_invoice_split so it prices the same season Save will', async () => {
    // CRX-SEC-001. The server used to pick the season from its own clock while Save picked it
    // from the invoice date, so the per-acre rate on screen could differ from the rate billed.
    // The server half is fixed in 20260906120000; this asserts the caller actually supplies the
    // date, which is the half that lives here. Without it the RPC falls back to today's
    // business date and the whole fix is inert on a backdated or reopened invoice.
    await renderPage();

    fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));
    await waitFor(() =>
      expect(mockRpc.mock.calls.some((c) => c[0] === 'derive_customer_shares_from_fields')).toBe(true),
    );

    const dateInput = screen.getByText('Transaction Date').parentElement?.querySelector('input[type="date"]');
    expect(dateInput).toBeInstanceOf(HTMLInputElement);
    fireEvent.change(dateInput as HTMLInputElement, { target: { value: '2026-10-01' } });

    fireEvent.click(screen.getByRole('button', { name: /^Preview$/i }));
    await waitFor(() =>
      expect(mockRpc.mock.calls.some((c) => c[0] === 'preview_field_app_invoice_split')).toBe(true),
    );

    const previewCalls = mockRpc.mock.calls.filter((c) => c[0] === 'preview_field_app_invoice_split');
    const previewCall = previewCalls[previewCalls.length - 1];
    expect(previewCall?.[1]).toMatchObject({ p_invoice_date: '2026-10-01' });
    // The date Preview prices at must be the SAME value Save stamps the invoice with; two
    // different dates would put the two sides back on different seasons by another route.
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() =>
      expect(mockRpc.mock.calls.some((c) => c[0] === 'save_field_app_invoice')).toBe(true),
    );
    const saveCalls = mockRpc.mock.calls.filter((c) => c[0] === 'save_field_app_invoice');
    const saveCall = saveCalls[saveCalls.length - 1];
    expect((saveCall?.[1] as { p_invoice: { invoice_date: string } }).p_invoice.invoice_date)
      .toBe(previewCall?.[1].p_invoice_date);
  });

  it('discards a rendered preview when the transaction date changes', async () => {
    pinClockToSeasonEve();
    await renderPage();

    fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));
    await waitFor(() =>
      expect(mockRpc.mock.calls.some((c) => c[0] === 'derive_customer_shares_from_fields')).toBe(true),
    );

    // The discount input only exists while previewData is set, so it is a faithful proxy for
    // "a server-computed preview is on screen".
    fireEvent.click(screen.getByRole('button', { name: /^Preview$/i }));
    expect(await screen.findByTitle(/Early-pay discount earned/i)).toBeInTheDocument();

    const dateInput = screen.getByText('Transaction Date').parentElement?.querySelector('input[type="date"]');
    expect(dateInput).toBeInstanceOf(HTMLInputElement);
    expect(dateInput).toHaveValue('2026-09-30');
    fireEvent.change(dateInput as HTMLInputElement, { target: { value: '2026-10-01' } });

    await waitFor(() => {
      expect(screen.queryByTitle(/Early-pay discount earned/i)).not.toBeInTheDocument();
    });
  });

  it('drops a preview response that arrives after the transaction date changed', async () => {
    // The race the previous test does NOT cover: clearing previewData on a date change does
    // nothing about a Preview RPC that is ALREADY in flight. Without a version guard that
    // request resolves later and unconditionally repaints a breakdown priced for the OLD date
    // — across the Oct 1 season boundary, a different per-acre rate than save will use.
    pinClockToSeasonEve();
    await renderPage();

    fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));
    await waitFor(() =>
      expect(mockRpc.mock.calls.some((c) => c[0] === 'derive_customer_shares_from_fields')).toBe(true),
    );

    // Hold the preview RPC open; every other RPC keeps the shared routing from beforeEach.
    const routeRpc = mockRpc.getMockImplementation()!;
    let resolvePreview!: (value: unknown) => void;
    mockRpc.mockImplementation((name: string, args: unknown) => {
      if (name === 'preview_field_app_invoice_split') {
        return new Promise((resolve) => {
          resolvePreview = resolve;
        });
      }
      return routeRpc(name, args);
    });

    fireEvent.click(screen.getByRole('button', { name: /^Preview$/i }));
    await waitFor(() => expect(typeof resolvePreview).toBe('function'));
    expect(screen.queryByTitle(/Early-pay discount earned/i)).not.toBeInTheDocument();

    // Operator moves the date across the season boundary while the request is still open.
    const dateInput = screen.getByText('Transaction Date').parentElement?.querySelector('input[type="date"]');
    expect(dateInput).toBeInstanceOf(HTMLInputElement);
    expect(dateInput).toHaveValue('2026-09-30');
    fireEvent.change(dateInput as HTMLInputElement, { target: { value: '2026-10-01' } });

    // The old-date answer lands now. It must be discarded, not rendered.
    await act(async () => {
      resolvePreview({
        data: {
          per_customer: [{ customer_id: 'cust-A', customer_name: 'Farm A', is_primary: true, tier: 1, total_cents: 100000, lines: [] }],
          grand_total_cents: 100000,
          customer_count: 1,
          shares_detail: { rows: [], customers: [], total_applied_acres: 40, field_count: 1, fallback_used_field_ids: [] },
        },
        error: null,
      });
    });

    expect(screen.queryByTitle(/Early-pay discount earned/i)).not.toBeInTheDocument();
  });

  it('discards a rendered preview when every location is cleared', async () => {
    // deriveShares returns EARLY on an empty field list. A success-only invalidation never runs
    // on that path, so the breakdown for the removed locations stayed on screen.
    await renderPage();

    fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));
    await waitFor(() =>
      expect(mockRpc.mock.calls.some((c) => c[0] === 'derive_customer_shares_from_fields')).toBe(true),
    );

    fireEvent.click(screen.getByRole('button', { name: /^Preview$/i }));
    expect(await screen.findByTitle(/Early-pay discount earned/i)).toBeInTheDocument();

    // Preview switches to the customers tab, so go back before touching the locations panel.
    fireEvent.click(screen.getByRole('button', { name: /^Locations/i }));
    fireEvent.click(screen.getByRole('button', { name: /Change Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-no-fields'));

    // Assert back on the CUSTOMERS tab. Asserting from the locations tab would pass even with a
    // broken invalidation, because leaving the customers tab unmounts the discount input anyway.
    fireEvent.click(screen.getByRole('button', { name: /^Customers/i }));
    await waitFor(() => {
      expect(screen.queryByTitle(/Early-pay discount earned/i)).not.toBeInTheDocument();
    });
  });

  it('discards a rendered preview when share derivation fails', async () => {
    // The catch branch is the other non-success exit. A failed derivation left the old prices up.
    await renderPage();

    fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));
    await waitFor(() =>
      expect(mockRpc.mock.calls.some((c) => c[0] === 'derive_customer_shares_from_fields')).toBe(true),
    );

    fireEvent.click(screen.getByRole('button', { name: /^Preview$/i }));
    expect(await screen.findByTitle(/Early-pay discount earned/i)).toBeInTheDocument();

    // Next derivation fails; every other RPC keeps the shared routing from beforeEach.
    const routeRpc = mockRpc.getMockImplementation()!;
    mockRpc.mockImplementation((name: string, args: unknown) => {
      if (name === 'derive_customer_shares_from_fields') {
        return Promise.resolve({ data: null, error: { message: 'derive exploded' } });
      }
      return routeRpc(name, args);
    });

    fireEvent.click(screen.getByRole('button', { name: /^Locations/i }));
    fireEvent.click(screen.getByRole('button', { name: /Change Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));

    // Same reason as above: assert from the customers tab, not the locations tab.
    fireEvent.click(screen.getByRole('button', { name: /^Customers/i }));
    await waitFor(() => {
      expect(screen.queryByTitle(/Early-pay discount earned/i)).not.toBeInTheDocument();
    });
  });
});

describe('FieldApplicationInvoice — existing single invoice (no group)', () => {
  beforeEach(() => {
    mockUseParams.mockReturnValue({ id: 'inv-solo' });
    mockFrom.mockImplementation(
      makeFromMock({
        invoices: {
          data: [
            {
              id: 'inv-solo',
              invoice_number: 'INV-1001',
              invoice_type: 'field_application',
              invoice_date: '2026-04-29',
              season: 2026,
              header_notes: '',
              status: 'draft',
              application_service_id: null,
              invoice_group_id: null,
              total_amount_cents: 100000,
              invoice_post_version: 'v1:inv-solo',
            },
          ],
        },
        field_app_locations: { data: [] },
        invoice_items: { data: [] },
        invoice_shares: { data: [] },
      }),
    );
  });

  // #2906: the field-row ids this page loaded are the draft's version.
  it('sends the loaded draft version and keeps the typed values when another tab saved first', async () => {
    const existingFrom = mockFrom.getMockImplementation()!;
    const locationsFrom = makeFromMock({
      field_app_locations: { data: [{ id: 'location-2', field_id: 'field-1', applied_acres: 20 }, { id: 'location-1', field_id: 'field-2', applied_acres: 5 }] },
    });
    mockFrom.mockImplementation((table: string) => table === 'field_app_locations' ? locationsFrom(table) : existingFrom(table));
    mockRpc.mockResolvedValue({
      data: null,
      error: { message: 'FIELD_APP_DRAFT_CHANGED: Nothing was saved. This invoice was changed since you opened it. Reload it and make your changes again.' },
    });
    await renderPage();
    await screen.findByText(/Field Application INV-1001/);
    const notes = screen.getByPlaceholderText('Printed at top of invoice');
    fireEvent.change(notes, { target: { value: 'My unsaved changes' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /^Save$/i })));

    expect(mockRpc).toHaveBeenCalledWith('save_field_app_invoice', expect.objectContaining({
      p_invoice: expect.objectContaining({ expected_location_ids: ['location-1', 'location-2'] }),
    }));
    expect(mockToast).toHaveBeenCalledWith('error', 'Save failed: Nothing was saved. This invoice was changed since you opened it. Reload it and make your changes again.');
    expect(notes).toHaveValue('My unsaved changes');
    expect(mockRpc.mock.calls.some(([name]) => name === 'update_field_app_invoice_billing')).toBe(false);
  });

  // #2907: an untouched placeholder row is not sent; a row with no rate stops the Save before the server.
  it('leaves an untouched chemical row out of the Save', async () => {
    mockRpc.mockImplementation(async (name: string) => ({
      data: name === 'save_field_app_invoice' ? { invoice_ids: ['inv-solo'], invoice_group_id: null, saved_location_ids: [] } : { success: true },
      error: null,
    }));
    await renderPage();
    await screen.findByText(/Field Application INV-1001/);
    fireEvent.click(screen.getByRole('button', { name: /^Chemicals/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Add Chemical' }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /^Save$/i })));

    expect(mockRpc).toHaveBeenCalledWith('save_field_app_invoice', expect.objectContaining({ p_chemicals: [] }));
  });

  it.each([
    { rate: null, productId: null, description: 'Example chemical', message: 'Enter a rate greater than 0 for "Example chemical", or remove it.' },
    { rate: 0, productId: null, description: 'Example chemical', message: 'Enter a rate greater than 0 for "Example chemical", or remove it.' },
    { rate: null, productId: 'product-1', description: '', message: 'Enter a rate greater than 0 for "the unnamed chemical", or remove it.' },
    { rate: 16.00005, productId: null, description: 'Example chemical', message: 'The rate for "Example chemical" has more than 4 decimal places. Enter it with at most 4 decimal places, or in a smaller unit.' },
    // Luna round 1: within a floating-point tolerance of four places, but not exactly four places.
    { rate: 1.00000000005, productId: null, description: 'Example chemical', message: 'The rate for "Example chemical" has more than 4 decimal places. Enter it with at most 4 decimal places, or in a smaller unit.' },
  ])('refuses a chemical with rate $rate before calling the server', async ({ rate, productId, description, message }) => {
    const existingFrom = mockFrom.getMockImplementation()!;
    const linesFrom = makeFromMock({
      invoice_items: { data: [{
        id: 'chem-1', product_id: productId, description, rate_per_acre: rate, rate_unit: 'oz',
        quantity: 0, unit_size: 'oz', unit_price_cents: 100, extended_cents: 0, cost_cents: 0, sort_order: 0,
      }] },
      products: { data: [{ id: 'product-1', inventory_unit: 'oz' }] },
    });
    mockFrom.mockImplementation((table: string) =>
      table === 'invoice_items' || table === 'products' ? linesFrom(table) : existingFrom(table),
    );
    await renderPage();
    await screen.findByText(/Field Application INV-1001/);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /^Save$/i })));

    expect(mockToast).toHaveBeenCalledWith('error', message);
    expect(mockRpc.mock.calls.some(([name]) => name === 'save_field_app_invoice')).toBe(false);
  });

  // Codex review on #3726: 50 cents/Gal is under half a cent per oz; it keeps its unit so Save refuses it, never 0.
  it('keeps a positive typed price that would convert to 0 cents in its old unit', async () => {
    const existingFrom = mockFrom.getMockImplementation()!;
    const linesFrom = makeFromMock({
      invoice_items: { data: [{
        id: 'chem-1', product_id: 'product-1', description: 'Example chemical', rate_per_acre: 16, rate_unit: 'oz',
        quantity: 1, unit_size: 'Gal', unit_price_cents: 50, extended_cents: 50, cost_cents: 0, sort_order: 0,
        price_source: 'manual', product_form: 'liquid',
      }] },
      products: { data: [{ id: 'product-1', inventory_unit: 'oz' }] },
    });
    mockFrom.mockImplementation((table: string) =>
      table === 'invoice_items' || table === 'products' ? linesFrom(table) : existingFrom(table),
    );
    mockRpc.mockImplementation(async (name: string) => ({
      data: name === 'save_field_app_invoice' ? { invoice_ids: ['inv-solo'], invoice_group_id: null, saved_location_ids: [] } : { success: true },
      error: null,
    }));
    await renderPage();
    await screen.findByText(/Field Application INV-1001/);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /^Save$/i })));

    expect(mockRpc).toHaveBeenCalledWith('save_field_app_invoice', expect.objectContaining({
      p_chemicals: [expect.objectContaining({ unit_size: 'Gal', unit_price_cents: 50, manual_override: true })],
    }));
  });

  // #3252 (Mason, 2026-12-13: convert): a price typed per oz on a product now sold per Gal shows, and saves, per Gal.
  // Luna round 1: 990569 cents/mg is 28082160324.4999... cents/oz exactly (floating point says .5 and rounds up).
  it.each([
    { cents: 100, stored: 'oz', sold: 'Gal', form: 'liquid', converted: 12800 },
    { cents: 990569, stored: 'mg', sold: 'oz', form: 'dry', converted: 28082160324 },
  ])('converts a typed price per $stored to per $sold on load and saves it in that unit', async ({ cents, stored, sold, form, converted }) => {
    const existingFrom = mockFrom.getMockImplementation()!;
    const linesFrom = makeFromMock({
      invoice_items: { data: [{
        id: 'chem-1', product_id: 'product-1', description: 'Example chemical', rate_per_acre: 16, rate_unit: 'oz',
        quantity: 1, unit_size: stored, unit_price_cents: cents, extended_cents: cents, cost_cents: 0, sort_order: 0,
        price_source: 'manual', product_form: form,
      }] },
      products: { data: [{ id: 'product-1', inventory_unit: sold }] },
    });
    mockFrom.mockImplementation((table: string) =>
      table === 'invoice_items' || table === 'products' ? linesFrom(table) : existingFrom(table),
    );
    mockRpc.mockImplementation(async (name: string) => ({
      data: name === 'save_field_app_invoice' ? { invoice_ids: ['inv-solo'], invoice_group_id: null, saved_location_ids: [] } : { success: true },
      error: null,
    }));
    await renderPage();
    await screen.findByText(/Field Application INV-1001/);
    expect(mockToast).toHaveBeenCalledWith('info', `The sold unit changed for "Example chemical" from per ${stored} to per ${sold}, so the typed price is shown converted. Check it before you save.`);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /^Save$/i })));

    expect(mockRpc).toHaveBeenCalledWith('save_field_app_invoice', expect.objectContaining({
      p_chemicals: [expect.objectContaining({ unit_size: sold, unit_price_cents: converted, manual_override: true })],
    }));
  });

  it('discards loaded invoice fields and its confirmation when the production route opens a new invoice', async () => {
    const page = render(<FieldApplicationInvoiceRoute />);
    await screen.findByText(/Field Application INV-1001/);
    fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));
    expect(await screen.findByText('North 80')).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('Printed at top of invoice'), { target: { value: 'OLD INVOICE NOTES' } });
    fireEvent.click(screen.getByRole('button', { name: /^Delete$/i }));
    expect(await screen.findByRole('alertdialog', { name: 'Delete Invoice' })).toBeInTheDocument();

    mockUseParams.mockReturnValue({ id: undefined });
    await act(async () => page.rerender(<FieldApplicationInvoiceRoute />));
    expect(screen.getByText('New Field Application Invoice')).toBeInTheDocument();
    expect(screen.queryByText('North 80')).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText('Printed at top of invoice')).toHaveValue('');
    expect(screen.queryByRole('alertdialog', { name: 'Delete Invoice' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Post$/i })).not.toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /^Save$/i })));
    expect(mockRpc).toHaveBeenCalledWith('save_field_app_invoice', expect.objectContaining({
      p_invoice_id: null, p_locations: [], p_chemicals: [],
      p_invoice: expect.objectContaining({ header_notes: null }),
    }));
    expect(mockRpc.mock.calls.some(([name]) => name === 'post_invoice' || name === 'delete_invoices')).toBe(false);
  });

  it('#2058: a save refused because the fields now bill another farm explains why on the page, then clears on the next Save', async () => {
    const why = 'Nothing was saved. These fields bill Beta Farms, which does not match the one farm this invoice bills, and an invoice cannot change which farm it bills. Put back the original fields, or have an admin delete this invoice (void it if it was posted) first, then make a new field application invoice for these fields.';
    const routeRpc = mockRpc.getMockImplementation();
    mockRpc.mockImplementation((name: string, args: unknown) => name === 'save_field_app_invoice'
      ? Promise.resolve({ data: null, error: { message: `FIELD_APP_PAYER_CHANGED: ${why}` } })
      : (routeRpc ? routeRpc(name, args) : Promise.resolve({ data: null, error: null })));
    await renderPage();
    await screen.findByText(/Field Application INV-1001/);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /^Save$/i })));
    expect(await screen.findByRole('alert')).toHaveTextContent(why);
    expect(screen.getByRole('alert')).not.toHaveTextContent('FIELD_APP_PAYER_CHANGED');
    expect(mockToast).toHaveBeenCalledWith('error', "Not saved: these fields no longer bill this invoice's farm. See the note at the top of the invoice.");
    expect(mockNavigate).not.toHaveBeenCalled();

    mockRpc.mockImplementation((name: string, args: unknown) => name === 'save_field_app_invoice'
      ? new Promise(() => {})
      : (routeRpc ? routeRpc(name, args) : Promise.resolve({ data: null, error: null })));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /^Save$/i })));
    expect(screen.queryByText(why)).toBeNull();
  });

  it('pins both production invoice routes to the identity-keyed wrapper without changing access roles', () => {
    const app = readFileSync(join(process.cwd(), 'src', 'App.tsx'), 'utf8');
    for (const path of ['invoices/field-app/new', 'invoices/field-app/:id']) {
      const route = app.split(/\r?\n/).find((line) => line.includes(`path: '${path}'`));
      expect(route).toContain('<FieldApplicationInvoiceRoute />');
      expect(route).toContain("allowedRoles={['admin', 'sales_rep']}");
    }
  });

  it.each(['INVOICE_SEASON_DATE_CHANGE_NOT_ALLOWED', 'INVOICE_FILED_SEASON_CHANGE_NOT_ALLOWED'])(
    'explains a server split-group refusal (%s) even when the date fits this member', async (code) => {
      await renderPage();
      await screen.findByText(/Field Application INV-1001/);
      fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
      fireEvent.click(await screen.findByTestId('mock-select-one-field'));
      const dateInput = screen.getByText('Transaction Date').parentElement?.querySelector('input[type="date"]');
      fireEvent.change(dateInput as HTMLInputElement, { target: { value: '2026-04-30' } });
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      mockRpc.mockResolvedValue({ data: null, error: new Error(code) });
      fireEvent.click(screen.getByRole('button', { name: /^Preview$/i }));
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('another invoice in its split group')));
      expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('original transaction date'));
      expect(mockToast.mock.calls.some(([, message]) => String(message).includes('shown below'))).toBe(false);
    },
  );

  it('renders Post button and routes through post_invoice (NOT post_invoice_group) when no group_id', async () => {
    await renderPage();
    await waitFor(() => expect(screen.getByText(/Field Application INV-1001/)).toBeInTheDocument());

    const postButton = screen.getByRole('button', { name: /^Post$/i });
    expect(postButton).toBeInTheDocument();

    // #28: Post now opens a confirm modal first; confirm to fire the RPC.
    fireEvent.click(postButton);
    const confirmButton = await screen.findByRole('button', { name: /^Post Invoice$/i });
    fireEvent.click(confirmButton);
    await waitFor(() => {
      const calls = mockRpc.mock.calls.map((c) => c[0]);
      expect(calls).toContain('post_invoice');
      expect(calls).not.toContain('post_invoice_group');
    });
    // The post is bound to the version this page loaded.
    const postCall = mockRpc.mock.calls.find((c) => c[0] === 'post_invoice')!;
    expect(postCall[1]).toMatchObject({ p_invoice_id: 'inv-solo', p_expected_version: 'v1:inv-solo' });
  });

  it('does not render the sibling banner on a single (ungrouped) invoice', async () => {
    await renderPage();
    await waitFor(() => expect(screen.getByText(/Field Application INV-1001/)).toBeInTheDocument());
    expect(screen.queryByText(/part of a/i)).not.toBeInTheDocument();
  });

  it('blocks Preview and Save when an existing invoice date crosses its filed-season boundary', async () => {
    await renderPage();
    await waitFor(() => expect(screen.getByText(/Field Application INV-1001/)).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));
    await waitFor(() => expect(screen.getByRole('button', { name: /^Preview$/i })).toBeInTheDocument());

    const dateInput = screen.getByText('Transaction Date').parentElement?.querySelector('input[type="date"]');
    expect(dateInput).toBeInstanceOf(HTMLInputElement);
    fireEvent.change(dateInput as HTMLInputElement, { target: { value: '2026-10-01' } });

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This invoice is filed in season 2026. Choose a date from 2025-10-01 through 2026-09-30.',
    );

    fireEvent.click(screen.getByRole('button', { name: /^Preview$/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    expect(mockToast).toHaveBeenCalledWith(
      'error',
      'This invoice is filed in season 2026. Choose a date from 2025-10-01 through 2026-09-30.',
    );
    expect(mockRpc.mock.calls.some((call) => call[0] === 'preview_field_app_invoice_split')).toBe(false);
    expect(mockRpc.mock.calls.some((call) => call[0] === 'save_field_app_invoice')).toBe(false);
  });

  it('keeps an unchanged divergent stored date usable without permitting another out-of-season date', async () => {
    mockFrom.mockImplementation(makeFromMock({
      invoices: { data: [{ id: 'inv-solo', invoice_number: 'INV-SOURCE',
        invoice_type: 'field_application', invoice_date: '2026-10-05', season: 2026,
        status: 'draft', invoice_group_id: null, application_service_id: null,
        total_amount_cents: 0 }] },
      field_app_locations: { data: [] }, invoice_items: { data: [] }, invoice_shares: { data: [] },
    }));
    await renderPage();
    await screen.findByText(/Field Application INV-SOURCE/);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));
    fireEvent.click(screen.getByRole('button', { name: /^Preview$/i }));
    await waitFor(() => expect(mockRpc.mock.calls.some(([name]) => name === 'preview_field_app_invoice_split')).toBe(true));
    const dateInput = screen.getByText('Transaction Date').parentElement?.querySelector('input[type="date"]');
    fireEvent.change(dateInput as HTMLInputElement, { target: { value: '2026-10-06' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('filed in season 2026');
  });

  it.each([null, ''])('treats a loaded season of %j as unknown, not season 0', async (season) => {
    // Number(null) and Number('') are 0, which used to block every date change with
    // "filed in season 0". (CodeRabbit on #837.)
    mockFrom.mockImplementation(makeFromMock({
      invoices: { data: [{ id: 'inv-solo', invoice_number: 'INV-NOSEASON',
        invoice_type: 'field_application', invoice_date: '2026-04-29', season,
        status: 'draft', invoice_group_id: null, application_service_id: null,
        total_amount_cents: 0 }] },
      field_app_locations: { data: [] }, invoice_items: { data: [] }, invoice_shares: { data: [] },
    }));
    await renderPage();
    await screen.findByText(/Field Application INV-NOSEASON/);
    const dateInput = screen.getByText('Transaction Date').parentElement?.querySelector('input[type="date"]');
    fireEvent.change(dateInput as HTMLInputElement, { target: { value: '2026-10-06' } });
    await waitFor(() => expect((dateInput as HTMLInputElement).value).toBe('2026-10-06'));
    expect(screen.queryByText(/filed in season/)).not.toBeInTheDocument();
  });

  it('keeps the unsaved-changes modal available while the next invoice loads', async () => {
    const pendingHeader = new Promise<{ data: unknown; error: null }>(() => {});
    const fallback = makeFromMock({});
    mockFrom.mockImplementation((table: string) => {
      const chain = fallback(table) as Record<string, unknown>;
      if (table === 'invoices') chain.maybeSingle = vi.fn(() => pendingHeader);
      return chain;
    });
    mockUseUnsavedChanges.mockReturnValue({ state: 'blocked', reset: mockBlockerReset, proceed: mockBlockerProceed });
    await renderPage();
    expect(screen.getByRole('status')).toHaveTextContent('Loading invoice');
    expect(screen.getByRole('alertdialog', { name: 'Leave without saving?' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(mockBlockerReset).toHaveBeenCalled();
  });

  it('rechecks the filed season after an admin opens the over-label-rate override', async () => {
    const existingFrom = mockFrom.getMockImplementation()!;
    const overrideFrom = makeFromMock({
      app_settings: { data: [{ setting_value: 'block' }] },
      invoice_items: { data: [{
        id: 'chem-over-rate', product_id: 'product-over-rate', description: 'Over-rate product',
        rate_per_acre: 2, rate_unit: 'oz', quantity: 80, unit_size: 'oz',
        unit_price_cents: 100, extended_cents: 8000, cost_cents: 50, sort_order: 0,
      }] },
      products: { data: [{
        id: 'product-over-rate', max_label_rate: 1, max_label_rate_unit: 'oz',
        rei_hours: null, phi_days: null,
      }] },
    });
    mockFrom.mockImplementation((table: string) =>
      ['app_settings', 'invoice_items', 'products'].includes(table) ? overrideFrom(table) : existingFrom(table),
    );
    await renderPage();
    await waitFor(() => expect(screen.getByText(/Field Application INV-1001/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));

    const dateInput = screen.getByText('Transaction Date').parentElement?.querySelector('input[type="date"]');
    expect(dateInput).toHaveValue('2026-04-29');
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    expect(await screen.findByRole('dialog', { name: 'Over-label-rate override' })).toBeInTheDocument();
    expect(mockRpc.mock.calls.some((call) => call[0] === 'save_field_app_invoice')).toBe(false);

    fireEvent.change(dateInput as HTMLInputElement, { target: { value: '2026-10-01' } });
    fireEvent.change(screen.getByLabelText(/Reason for the override/), { target: { value: 'Authorized label-rate exception' } });
    fireEvent.click(screen.getByRole('button', { name: 'Override & Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Over-label-rate override' })).not.toBeInTheDocument());

    expect(mockToast).toHaveBeenCalledWith('error',
      'This invoice is filed in season 2026. Choose a date from 2025-10-01 through 2026-09-30.',
    );
    expect(mockRpc.mock.calls.some((call) => call[0] === 'save_field_app_invoice')).toBe(false);
    expect(mockFrom.mock.calls.some((call) => call[0] === 'activity_feed')).toBe(false);
  });

  it('#1983: a product line saved with no sold unit reloads in the product sold unit; a blank rate unit keeps oz (never the recorded or catalog unit)', async () => {
    const existingFrom = mockFrom.getMockImplementation()!;
    const unitFrom = makeFromMock({
      invoice_items: { data: [
        // Neither the recorded unit (Pt) nor the catalog's rate unit (Qt) may replace oz: same rate, other unit = rebill.
        { id: 'chem-recorded', product_id: 'product-gal', description: 'Recorded product', rate_per_acre: 1,
          rate_unit: null, total_applied_unit: 'Pt', quantity: 10, unit_size: null, unit_price_cents: 100, extended_cents: 1000, cost_cents: 50, sort_order: 0 },
        { id: 'chem-bare', product_id: 'product-gal', description: 'Bare product', rate_per_acre: 1,
          rate_unit: null, total_applied_unit: null, quantity: 10, unit_size: null, unit_price_cents: 100, extended_cents: 1000, cost_cents: 50, sort_order: 1 },
        { id: 'chem-manual', product_id: null, description: 'Hand-typed line', rate_per_acre: 1,
          rate_unit: null, quantity: 10, unit_size: null, unit_price_cents: 100, extended_cents: 1000, cost_cents: 50, sort_order: 2 },
      ] },
      products: { data: [{
        id: 'product-gal', max_label_rate: null, max_label_rate_unit: null, rei_hours: null, phi_days: null,
        product_form: 'liquid', rate_unit: 'Qt', inventory_unit: 'Gal',
      }] },
    });
    mockFrom.mockImplementation((table: string) =>
      ['invoice_items', 'products'].includes(table) ? unitFrom(table) : existingFrom(table),
    );
    await renderPage();
    await waitFor(() => expect(screen.getByText(/Field Application INV-1001/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    const save = await waitFor(() => {
      const call = mockRpc.mock.calls.find((c) => c[0] === 'save_field_app_invoice');
      expect(call).toBeDefined();
      return call!;
    });
    // Collect every sent chemical line (objects carrying a rate_unit), in order, and check each one.
    const sent: Array<Record<string, unknown>> = [];
    const walk = (v: unknown) => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') {
        if ('rate_unit' in v && 'description' in v) sent.push(v as Record<string, unknown>);
        else Object.values(v).forEach(walk);
      }
    };
    walk(save[1]);
    const byName = (d: string) => sent.find((l) => l.description === d);
    expect(byName('Recorded product')).toMatchObject({ rate_unit: 'oz', unit_size: 'Gal' });
    expect(byName('Bare product')).toMatchObject({ rate_unit: 'oz', unit_size: 'Gal' });
    expect(byName('Hand-typed line')).toMatchObject({ rate_unit: 'oz', unit_size: 'oz' });
  });

  async function openMetricChemical(unit: string, unitPrice: number, saved: Record<string, unknown> = {}) {
    const existingFrom = mockFrom.getMockImplementation()!;
    const linesFrom = makeFromMock({
      products: { data: [{ id: 'metric-product', inventory_unit: unit }] },
      invoice_items: { data: [{
        id: 'metric-chemical', product_id: 'metric-product', description: 'Dry metric chemical',
        rate_per_acre: 1, rate_unit: 'Dry oz', quantity: 1, unit_size: unit, product_form: 'dry',
        unit_price_cents: unitPrice, extended_cents: 0, cost_cents: 0, sort_order: 0, ...saved,
      }] },
    });
    mockFrom.mockImplementation((table: string) =>
      ['invoice_items', 'products'].includes(table) ? linesFrom(table) : existingFrom(table),
    );
    await renderPage();
    await screen.findByText(/Field Application INV-1001/);
    fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));
    fireEvent.click(screen.getByRole('button', { name: /Chemicals\/Charges/i }));
    return (await screen.findByRole('button', { name: 'Dry metric chemical' })).closest('tr')!;
  }

  it.each([
    ['g', 402, '$113.96'],
    ['MG', 3, '$850.49'],
  ])('estimates an edited dry-ounce rate for a product sold in %s', async (unit, unitPrice, expected) => {
    const row = await openMetricChemical(unit, unitPrice);
    const [rate] = within(row).getAllByRole('spinbutton');
    fireEvent.change(rate, { target: { value: '0.025' } }); // 40 acres at 0.025 dry oz/acre
    expect(within(row).getByText(expected)).toBeInTheDocument();
    fireEvent.change(rate, { target: { value: '0' } });
    expect(within(row).getByText('$0.00')).toBeInTheDocument();
  });

  it('re-estimates a metric line when applied acres or selected locations change', async () => {
    const row = await openMetricChemical('g', 402);
    fireEvent.change(within(row).getAllByRole('spinbutton')[0], { target: { value: '0.025' } });
    expect(within(row).getByText('$113.96')).toBeInTheDocument();

    const openLocations = () => fireEvent.click(screen.getByRole('button', { name: /^Locations/i }));
    const expectEstimate = (expected: string) => {
      fireEvent.click(screen.getByRole('button', { name: /Chemicals\/Charges/i }));
      const currentRow = screen.getByRole('button', { name: 'Dry metric chemical' }).closest('tr')!;
      expect(within(currentRow).getByText(expected)).toBeInTheDocument();
    };

    openLocations();
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '80' } });
    expectEstimate('$227.93');

    openLocations();
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '0' } });
    expectEstimate('$0.00');

    openLocations();
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '80' } });
    expectEstimate('$227.93');

    openLocations();
    fireEvent.click(screen.getByRole('button', { name: /Change Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-two-fields'));
    expectEstimate('$170.95'); // Selecting the fields sets their default acreages to 40 + 20.

    openLocations();
    fireEvent.click(screen.getByRole('button', { name: /Change Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));
    expectEstimate('$113.96');
  });

  it('estimates a metric line from the rate rounded to the four places Save stores (Sol round 1)', async () => {
    const row = await openMetricChemical('MG', 3);
    const [rate] = within(row).getAllByRole('spinbutton');
    fireEvent.change(rate, { target: { value: '0.0253' } });
    const stored = within(row).getByText(/^\$[\d,]+\.\d\d$/).textContent;
    fireEvent.change(rate, { target: { value: '0.02525' } }); // Save refuses this rate; the estimate shows the four-place charge
    expect(within(row).getByText(stored!)).toBeInTheDocument();
    fireEvent.change(rate, { target: { value: '0.02524' } });
    expect(within(row).queryByText(stored!)).not.toBeInTheDocument();
  });

  it('shows a reopened metric line Total Applied in its rate unit, not its gram quantity (Sol round 1)', async () => {
    // Saved at 0.1 dry oz/acre on 40 acres: 4 dry oz applied, billed as 113.3981 g.
    const row = await openMetricChemical('g', 402, {
      rate_per_acre: 0.1, quantity: 113.3981, total_applied: 4, total_applied_unit: 'Dry oz',
    });
    expect(within(row).getByText(/^4\.00/)).toBeInTheDocument();
    expect(within(row).queryByText(/^113\.40/)).not.toBeInTheDocument();
  });

  it('counts unpriced metric lines beside the Preview totals', async () => {
    const existingFrom = mockFrom.getMockImplementation()!;
    const lines = [
      { id: 'grams', unit: 'g', rateUnit: 'oz', qty: 28.3495, price: 402 },
      { id: 'milligrams', unit: 'MG', rateUnit: 'Dry oz', qty: 28349.5247, price: 3 },
      { id: 'pounds', unit: 'Lb', rateUnit: 'Dry oz', qty: 0.0625, price: 1600 },
      { id: 'gram-rate', unit: 'g', rateUnit: 'g', qty: 1, price: 400 },
      { id: 'zero-rate-grams', unit: 'g', rateUnit: 'oz', qty: 0, price: 402, rate: 0 },
      { id: 'pound-rate-grams', unit: 'g', rateUnit: 'lb', qty: 453.5924, price: 402 },
    ];
    const linesFrom = makeFromMock({
      products: { data: lines.map(({ id, unit }) => ({ id, inventory_unit: unit })) },
      invoice_items: { data: lines.map(({ id, unit, rateUnit, qty, price, rate = 0.025 }, index) => ({
        id, product_id: id, description: id, rate_per_acre: rate, rate_unit: rateUnit,
        quantity: qty, unit_size: unit, product_form: 'dry', unit_price_cents: price,
        extended_cents: 0, cost_cents: 0, sort_order: index,
      })) },
    });
    mockFrom.mockImplementation((table: string) =>
      ['invoice_items', 'products'].includes(table) ? linesFrom(table) : existingFrom(table),
    );
    mockRpc.mockImplementation(async (name: string) => name === 'preview_field_app_invoice_split'
      ? {
          data: {
            per_customer: [{ customer_id: 'cust-A', customer_name: 'Farm A', is_primary: true, tier: 1, total_cents: 500, lines: [] }],
            grand_total_cents: 500,
            customer_count: 1,
            shares_detail: { rows: [], customers: [], total_applied_acres: 40, field_count: 1, fallback_used_field_ids: [] },
          },
          error: null,
        }
      : { data: null, error: null });

    await renderPage();
    await screen.findByText(/Field Application INV-1001/);
    fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));
    expect(screen.queryByText(/leaves out \d+ lines? in g\/mg/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^Preview$/i }));
    expect(await screen.findByText(/The Grand Total below leaves out 3 lines in g\/mg and any fuel surcharge on them\. Save prices them, with any surcharge\./)).toBeVisible();
    expect(screen.getByText(/Grand Total:/)).toHaveTextContent('$5.00');

    const dateInput = screen.getByText('Transaction Date').parentElement?.querySelector('input[type="date"]');
    fireEvent.change(dateInput as HTMLInputElement, { target: { value: '2026-04-30' } });
    expect(screen.queryByText(/leaves out \d+ lines? in g\/mg/)).not.toBeInTheDocument();
  });

  it('a reopened draft loads only its chemical lines: the fee and fuel surcharge lines are left for Save to rebuild (Taha, 2026-12-01)', async () => {
    const existingFrom = mockFrom.getMockImplementation()!;
    const linesFrom = makeFromMock({
      invoice_items: { data: [
        { id: 'chem-1', product_id: null, description: 'Hand-typed chemical', rate_per_acre: 2, rate_unit: 'oz',
          quantity: 20, unit_size: 'oz', unit_price_cents: 100, extended_cents: 2000, cost_cents: 0, sort_order: 0,
          is_application_fee: false, price_source: 'manual' },
        // As the save writes them: the fee's rate_per_acre is its price in cents.
        { id: 'fuel-1', product_id: null, description: 'Fuel Surcharge', rate_per_acre: null, rate_unit: null,
          quantity: 1, unit_size: null, unit_price_cents: 500, extended_cents: 500, cost_cents: 0, sort_order: 9998,
          is_application_fee: true, price_source: 'manual' },
        { id: 'fee-1', product_id: null, description: 'Aerial Application', rate_per_acre: 800, rate_unit: 'acre',
          quantity: 10, unit_size: null, unit_price_cents: 800, extended_cents: 8000, cost_cents: 0, sort_order: 9999,
          is_application_fee: true, price_source: 'tier' },
      ] },
    });
    mockFrom.mockImplementation((table: string) =>
      table === 'invoice_items' ? linesFrom(table) : existingFrom(table),
    );
    await renderPage();
    await waitFor(() => expect(screen.getByText(/Field Application INV-1001/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /Chemicals\/Charges/i }));
    expect(await screen.findByDisplayValue('Hand-typed chemical')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Aerial Application')).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue('Fuel Surcharge')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^Locations/i }));
    fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));
    fireEvent.click(screen.getByRole('button', { name: /^Preview$/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    const callArgs = async (rpc: string) => waitFor(() => {
      const call = mockRpc.mock.calls.find((c) => c[0] === rpc);
      expect(call).toBeDefined();
      return call![1] as { p_chemicals: Array<{ description: string }> };
    });
    for (const rpc of ['preview_field_app_invoice_split', 'save_field_app_invoice']) {
      expect((await callArgs(rpc)).p_chemicals.map((c) => c.description)).toEqual(['Hand-typed chemical']);
    }
  });

  it('#3245: changing acres updates Total Applied on a gram line (0.25 dry oz/acre, 40 then 80 acres)', async () => {
    const row = await openMetricChemical('g', 402);
    fireEvent.change(within(row).getAllByRole('spinbutton')[0], { target: { value: '0.25' } });
    expect(within(row).getByText(/^10\.00/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^Locations/i }));
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '80' } });
    fireEvent.click(screen.getByRole('button', { name: /Chemicals\/Charges/i }));
    const current = screen.getByRole('button', { name: 'Dry metric chemical' }).closest('tr')!;
    expect(within(current).getByText(/^20\.00/)).toBeInTheDocument();
    expect(within(current).queryByText(/^10\.00/)).not.toBeInTheDocument();
  });

  it('#3245: changing acres also updates a plain gallon line, which Save bills from rate × acres', async () => {
    const existingFrom = mockFrom.getMockImplementation()!;
    const linesFrom = makeFromMock({
      products: { data: [{ id: 'gal-product', inventory_unit: 'Gal' }] },
      invoice_items: { data: [{
        id: 'gal-line', product_id: 'gal-product', description: 'Liquid chemical', rate_per_acre: 1, rate_unit: 'oz',
        quantity: 40, unit_size: 'Gal', product_form: 'liquid', unit_price_cents: 12800, extended_cents: 4000,
        cost_cents: 0, sort_order: 0,
      }] },
    });
    mockFrom.mockImplementation((table: string) =>
      ['invoice_items', 'products'].includes(table) ? linesFrom(table) : existingFrom(table),
    );
    await renderPage();
    await screen.findByText(/Field Application INV-1001/);
    fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));
    fireEvent.click(screen.getByRole('button', { name: /^Locations/i }));
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '80' } });
    fireEvent.click(screen.getByRole('button', { name: /Chemicals\/Charges/i }));
    const row = screen.getByRole('button', { name: 'Liquid chemical' }).closest('tr')!;
    expect(within(row).getByText(/^80\.00/)).toBeInTheDocument(); // 1 oz/acre × 80 acres
    expect(within(row).getByText('$80.00')).toBeInTheDocument(); // 80 oz = 0.625 gal × $128
  });

  it('#3245: the acreage recompute charges what Save does: four-place quantity, whole cents (Luna round 1)', async () => {
    const existingFrom = mockFrom.getMockImplementation()!;
    const linesFrom = makeFromMock({
      products: { data: [{ id: 'oz-product', inventory_unit: 'oz' }] },
      invoice_items: { data: [{
        id: 'oz-line', product_id: 'oz-product', description: 'Ounce chemical', rate_per_acre: 0.0125, rate_unit: 'oz',
        quantity: 0.5, unit_size: 'oz', product_form: 'liquid', unit_price_cents: 100000, extended_cents: 50000,
        cost_cents: 0, sort_order: 0,
      }, {
        id: 'fine-line', product_id: 'oz-product', description: 'Fine rate chemical', rate_per_acre: 0.1235, rate_unit: 'oz',
        quantity: 4.94, unit_size: 'oz', product_form: 'liquid', unit_price_cents: 1000, extended_cents: 4940,
        cost_cents: 0, sort_order: 1,
      }, {
        id: 'share-line', product_id: null, description: 'North 80 — grower share @ $10.00/ac', rate_per_acre: 1000, rate_unit: 'acre',
        quantity: 40, unit_size: 'acre', unit_price_cents: 1000, extended_cents: 40000, price_source: 'manual',
        cost_cents: 0, sort_order: 2,
      }] },
    });
    mockFrom.mockImplementation((table: string) =>
      ['invoice_items', 'products'].includes(table) ? linesFrom(table) : existingFrom(table),
    );
    await renderPage();
    await screen.findByText(/Field Application INV-1001/);
    fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));
    fireEvent.click(screen.getByRole('button', { name: /^Locations/i }));
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '40.5' } });
    fireEvent.click(screen.getByRole('button', { name: /Chemicals\/Charges/i }));
    const row = screen.getByRole('button', { name: 'Ounce chemical' }).closest('tr')!;
    // 0.0125 oz × 40.5 acres = 0.50625 oz, stored at four places as 0.5063 × $1,000 = $506.30
    // (two-place rounding would bill 0.51 oz = $510.00; no rounding $506.25).
    expect(within(row).getByText('$506.30')).toBeInTheDocument();

    // Save uses the full rate on a non-gram line: 0.12345 oz × 100 acres = 12.345 oz × $10 = $123.45 (Sol round 1).
    fireEvent.click(screen.getByRole('button', { name: /^Locations/i }));
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '100' } });
    fireEvent.click(screen.getByRole('button', { name: /Chemicals\/Charges/i }));
    const fine = () => screen.getByRole('button', { name: 'Fine rate chemical' }).closest('tr')!;
    fireEvent.change(within(fine()).getAllByRole('spinbutton')[0], { target: { value: '0.12345' } });
    fireEvent.click(screen.getByRole('button', { name: /^Locations/i }));
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '100.5' } });
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '100' } });
    fireEvent.click(screen.getByRole('button', { name: /Chemicals\/Charges/i }));
    expect(within(fine()).getByText('$123.45')).toBeInTheDocument();
    // A saved grower-share row (price per acre, in 'acre') is left for Save to rebuild (Sol round 3).
    const share = screen.getByDisplayValue('North 80 — grower share @ $10.00/ac').closest('tr')!;
    expect(within(share).getByText('$400.00')).toBeInTheDocument();
  });

  it('#2910: a reopened line saved as 128 oz applied / 1 gal billed shows 128 oz under Total Applied', async () => {
    const existingFrom = mockFrom.getMockImplementation()!;
    const linesFrom = makeFromMock({
      products: { data: [{ id: 'gal-product', inventory_unit: 'Gal' }] },
      invoice_items: { data: [{
        id: 'gal-line', product_id: 'gal-product', description: 'Liquid chemical', rate_per_acre: 3.2, rate_unit: 'oz',
        quantity: 1, unit_size: 'Gal', total_applied: 128, total_applied_unit: 'oz', product_form: 'liquid',
        unit_price_cents: 12800, extended_cents: 12800, cost_cents: 0, sort_order: 0,
      }] },
    });
    mockFrom.mockImplementation((table: string) =>
      ['invoice_items', 'products'].includes(table) ? linesFrom(table) : existingFrom(table),
    );
    await renderPage();
    await screen.findByText(/Field Application INV-1001/);
    fireEvent.click(screen.getByRole('button', { name: /Chemicals\/Charges/i }));
    const row = (await screen.findByRole('button', { name: 'Liquid chemical' })).closest('tr')!;
    expect(within(row).getByText(/^128\.00/)).toBeInTheDocument();
    expect(within(row).queryByText(/^1\.00/)).not.toBeInTheDocument();
  });

  it('#2913: switching fields quickly keeps the newest fields’ payers when the older lookup answers last', async () => {
    const pending: Array<(value: unknown) => void> = [];
    const routeRpc = mockRpc.getMockImplementation();
    mockRpc.mockImplementation((name: string, args: unknown) => name === 'derive_customer_shares_from_fields'
      ? new Promise((resolve) => { pending.push(resolve); })
      : (routeRpc ? routeRpc(name, args) : Promise.resolve({ data: null, error: null })));
    const answer = (customer: string, tier: number) => ({
      data: { rows: [], customers: [{ customer_id: customer, customer_name: customer, is_primary: true, total_share_acres: 40, overall_split_pct: 100, tier }] },
      error: null,
    });
    await renderPage();
    await screen.findByText(/Field Application INV-1001/);
    fireEvent.click(screen.getByRole('button', { name: /Select Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-one-field'));
    fireEvent.click(screen.getByRole('button', { name: /Change Locations/i }));
    fireEvent.click(await screen.findByTestId('mock-select-two-fields'));
    expect(pending).toHaveLength(2);

    await act(async () => { pending[1](answer('Newest Farms', 2)); });
    await act(async () => { pending[0](answer('Old Owner Farms', 3)); });
    fireEvent.click(screen.getByRole('button', { name: /^Customers/i }));
    expect(screen.getAllByText('Newest Farms').length).toBeGreaterThan(0);
    expect(screen.queryByText('Old Owner Farms')).not.toBeInTheDocument();
  });

  it('#2911: a save whose billing details fail reloads the saved invoice, then puts back the typed PO to retry', async () => {
    const routeRpc = mockRpc.getMockImplementation();
    mockRpc.mockImplementation((name: string, args: unknown) => {
      if (name === 'save_field_app_invoice') return Promise.resolve({ data: { invoice_ids: ['inv-solo'], invoice_group_id: null }, error: null });
      if (name === 'update_field_app_invoice_billing') return Promise.resolve({ data: null, error: { message: 'network blip' } });
      return routeRpc ? routeRpc(name, args) : Promise.resolve({ data: null, error: null });
    });
    const existingFrom = mockFrom.getMockImplementation()!;
    mockFrom.mockImplementation((table: string) => table === 'invoices' && mockRpc.mock.calls.some(([n]) => n === 'save_field_app_invoice')
      ? makeFromMock({ invoices: { data: [{ id: 'inv-solo', customer_id: 'cust-A', invoice_number: 'INV-1001', invoice_type: 'field_application', invoice_date: '2026-04-29', season: 2026, status: 'draft', invoice_group_id: null, invoice_post_version: 'v2:inv-solo' }] } })(table)
      : existingFrom(table));
    await renderPage();
    await screen.findByText(/Field Application INV-1001/);
    fireEvent.change(screen.getByPlaceholderText('Customer PO #'), { target: { value: 'PO-777' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /^Save$/i })));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('billing details (PO / terms / due date / notes / discount) did NOT persist. Your entries are still on the page')));
    await waitFor(() => expect(screen.getByRole('button', { name: /^Save$/i })).not.toBeDisabled());
    // The saved copy was reloaded (Print and totals read it), and the failed part kept what was typed.
    const saveAt = mockRpc.mock.invocationCallOrder[mockRpc.mock.calls.findIndex(([n]) => n === 'save_field_app_invoice')];
    expect(mockFrom.mock.calls.some(([t], i) => t === 'invoice_items' && mockFrom.mock.invocationCallOrder[i] > saveAt)).toBe(true);
    expect(screen.getByPlaceholderText('Customer PO #')).toHaveValue('PO-777');
  });

  it('#2915: the Invoice # box shows the assigned number and cannot be typed in', async () => {
    await renderPage();
    await screen.findByText(/Field Application INV-1001/);
    const box = screen.getByLabelText('Invoice #');
    expect(box).toHaveValue('INV-1001');
    expect(box).toHaveAttribute('readonly');
  });
});

describe('FieldApplicationInvoice — invoice load ownership', () => {
  // #2906: the version is read before the row; a Save moving the invoice into a group in between fails the load.
  it('refuses to open the editor if the split group changes while it loads', async () => {
    const fallback = makeFromMock({});
    mockFrom.mockImplementation((table: string) => {
      const chain = fallback(table) as Record<string, unknown>;
      if (table === 'invoices') {
        const row = { invoice_type: 'field_application', job_id: null, blend_ticket_id: null, invoice_group_id: null };
        chain.maybeSingle = vi.fn().mockResolvedValue({ data: row, error: null });
        chain.single = vi.fn().mockResolvedValue({ data: { ...row, invoice_group_id: 'group-1' }, error: null });
      }
      return chain;
    });
    mockUseParams.mockReturnValue({ id: 'inv-a' });
    await renderPage();
    expect(await screen.findByText('This invoice could not be loaded')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Save$/i })).not.toBeInTheDocument();
  });

  it('reports an unexpected current header rejection as could not be loaded, without installing controls', async () => {
    const fallback = makeFromMock({});
    mockFrom.mockImplementation((table: string) => {
      const chain = fallback(table) as Record<string, unknown>;
      if (table === 'invoices') chain.maybeSingle = vi.fn().mockRejectedValue(new Error('Unexpected transport rejection'));
      return chain;
    });
    mockUseParams.mockReturnValue({ id: 'inv-a' });
    await renderPage();
    expect(await screen.findByText('This invoice could not be loaded')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Try again/ })).toBeInTheDocument();
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /^Save$/i })).not.toBeInTheDocument();
  });

  it('ignores an abandoned header rejection after the production route remounts', async () => {
    let rejectOld!: (reason: Error) => void;
    const pending = new Promise<never>((_resolve, reject) => { rejectOld = reject; });
    const fallback = makeFromMock({});
    mockFrom.mockImplementation((table: string) => {
      const chain = fallback(table) as Record<string, unknown>;
      if (table === 'invoices') chain.maybeSingle = vi.fn(() => pending);
      return chain;
    });
    mockUseParams.mockReturnValue({ id: 'inv-a' });
    const page = render(<FieldApplicationInvoiceRoute />);
    expect(await screen.findByRole('status')).toHaveTextContent('Loading invoice');
    mockUseParams.mockReturnValue({ id: undefined });
    await act(async () => page.rerender(<FieldApplicationInvoiceRoute />));
    await act(async () => rejectOld(new Error('Abandoned rejection')));
    expect(screen.getByText('New Field Application Invoice')).toBeInTheDocument();
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(mockToast).not.toHaveBeenCalled();
  });

  it('keeps previously loaded invoice-A controls hidden when returning before its fresh load completes', async () => {
    const firstRow = {
      id: 'inv-a', invoice_number: 'INV-A-OLD', invoice_type: 'field_application',
      invoice_date: '2026-04-29', season: 2026, status: 'draft', invoice_group_id: null,
    };
    let resolveReturning!: (result: { data: unknown; error: null }) => void;
    const pending = new Promise<{ data: unknown; error: null }>((resolve) => { resolveReturning = resolve; });
    const fallback = makeFromMock({});
    let reads = 0;
    mockFrom.mockImplementation((table: string) => {
      const chain = fallback(table) as Record<string, unknown>;
      if (table === 'invoices') {
        chain.maybeSingle = vi.fn().mockResolvedValue({
          data: { invoice_type: 'field_application', job_id: null, blend_ticket_id: null }, error: null,
        });
        chain.single = vi.fn(() => ++reads === 1
          ? Promise.resolve({ data: firstRow, error: null })
          : pending);
      }
      return chain;
    });
    mockUseParams.mockReturnValue({ id: 'inv-a' });
    const page = await renderPage();
    await screen.findByText('Field Application INV-A-OLD');
    mockUseParams.mockReturnValue({ id: 'inv-b' });
    await act(async () => page.rerender(<FieldApplicationInvoice />));
    expect(screen.getByRole('status')).toHaveTextContent('Loading invoice');
    mockUseParams.mockReturnValue({ id: 'inv-a' });
    await act(async () => page.rerender(<FieldApplicationInvoice />));
    expect(screen.getByRole('status')).toHaveTextContent('Loading invoice');
    expect(screen.queryByText('Field Application INV-A-OLD')).not.toBeInTheDocument();
    await act(async () => resolveReturning({
      data: { ...firstRow, invoice_number: 'INV-A-FRESH', invoice_date: '2027-04-29', season: 2027 }, error: null,
    }));
    await screen.findByText('Field Application INV-A-FRESH');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it.each(['inv-b', 'inv-a'])('ignores a late invoice-A header after navigation to %s', async (finalId) => {
    const row = (id: string, season: number) => ({
      id, invoice_number: `INV-${id}-${season}`, invoice_type: 'field_application',
      invoice_date: `${season}-04-29`, season, status: 'draft', invoice_group_id: null,
    });
    let resolveOld!: (result: { data: unknown; error: null }) => void;
    const oldHeader = new Promise<{ data: unknown; error: null }>((resolve) => { resolveOld = resolve; });
    const headerReads = vi.fn();
    const fallback = makeFromMock({});
    mockFrom.mockImplementation((table: string) => {
      const chain = fallback(table) as Record<string, unknown>;
      if (table !== 'invoices') return chain;
      let invoiceId = '';
      chain.eq = vi.fn((column: string, value: string) => {
        if (column === 'id') invoiceId = value;
        return chain;
      });
      chain.maybeSingle = vi.fn().mockResolvedValue({
        data: { invoice_type: 'field_application', job_id: null, blend_ticket_id: null }, error: null,
      });
      chain.single = vi.fn(() => {
        headerReads(invoiceId);
        return headerReads.mock.calls.length === 1
          ? oldHeader
          : Promise.resolve({ data: row(invoiceId, 2027), error: null });
      });
      return chain;
    });
    mockUseParams.mockReturnValue({ id: 'inv-a' });
    const page = await renderPage();
    await waitFor(() => expect(headerReads).toHaveBeenCalledWith('inv-a'));
    mockUseParams.mockReturnValue({ id: 'inv-b' });
    await act(async () => page.rerender(<FieldApplicationInvoice />));
    await screen.findByText('Field Application INV-inv-b-2027');
    if (finalId === 'inv-a') {
      mockUseParams.mockReturnValue({ id: 'inv-a' });
      await act(async () => page.rerender(<FieldApplicationInvoice />));
      await screen.findByText('Field Application INV-inv-a-2027');
    }
    await act(async () => resolveOld({ data: row('inv-a', 2026), error: null }));
    expect(screen.getByText(`Field Application INV-${finalId}-2027`)).toBeInTheDocument();
    const dateInput = screen.getByText('Transaction Date').parentElement?.querySelector('input[type="date"]');
    fireEvent.change(dateInput as HTMLInputElement, { target: { value: '2027-10-01' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('This invoice is filed in season 2027.');
    expect(mockNavigate).not.toHaveBeenCalled();
  });
});

describe('FieldApplicationInvoice — existing GROUP member invoice', () => {
  function setupGroup(siblingStatuses: string[]) {
    const invoiceRow = {
      id: 'inv-grp-1',
      invoice_number: 'INV-2001',
      invoice_type: 'field_application',
      invoice_date: '2026-04-29',
      header_notes: '',
      status: 'draft',
      application_service_id: 'svc-1',
      invoice_group_id: 'grp-xyz',
      total_amount_cents: 100000,
      invoice_post_version: 'v1:header',
    };
    const siblings = siblingStatuses.map((s, i) => ({
      id: `inv-grp-${i + 1}`,
      invoice_number: `INV-200${i + 1}`,
      customer_id: `cust-${i + 1}`,
      customer: { farm_name: `Farm ${i + 1}` },
      total_amount_cents: 50000,
      status: s,
      invoice_post_version: `v1:sibling-${i + 1}`,
    }));
    mockFrom.mockImplementation(
      makeFromMock({
        invoices: { data: [invoiceRow, ...siblings] },
        field_app_locations: { data: [] },
        invoice_items: { data: [] },
        invoice_shares: { data: [] },
      }),
    );
    mockUseParams.mockReturnValue({ id: 'inv-grp-1' });
  }

  it('KI-14: each owner of the split shows its own terms and due date', async () => {
    mockFrom.mockImplementation(
      makeFromMock({
        invoices: {
          data: [
            {
              id: 'inv-grp-1', invoice_number: 'INV-2001', invoice_type: 'field_application', invoice_date: '2026-04-29',
              header_notes: '', status: 'draft', application_service_id: 'svc-1', invoice_group_id: 'grp-xyz',
              customer_id: 'cust-1', payment_terms: 'Net 15', due_date: '2026-05-14', due_date_is_custom: false,
              total_amount_cents: 100000, invoice_post_version: 'v1:header',
            },
            {
              id: 'inv-grp-1', invoice_number: 'INV-2001', customer_id: 'cust-1', customer: { farm_name: 'Farm 1' },
              total_amount_cents: 50000, status: 'draft', payment_terms: 'Net 15', due_date: '2026-05-14',
              due_date_is_custom: false, invoice_post_version: 'v1:sibling-1',
            },
            {
              id: 'inv-grp-2', invoice_number: 'INV-2002', customer_id: 'cust-2', customer: { farm_name: 'Farm 2' },
              total_amount_cents: 50000, status: 'draft', payment_terms: 'Net 30', due_date: '2026-06-10',
              due_date_is_custom: true, invoice_post_version: 'v1:sibling-2',
            },
          ],
        },
        field_app_locations: { data: [] },
        invoice_items: { data: [] },
        // A saved member's own share list names only its owner; the other owner still gets a picker.
        invoice_shares: { data: [{ customer_id: 'cust-1', customer_name: 'Farm 1', split_percentage: 100, acres: 10, amount_cents: 50000, is_primary: true }] },
      }),
    );
    mockUseParams.mockReturnValue({ id: 'inv-grp-1' });
    await renderPage();
    const farm1 = await screen.findByLabelText('Payment Terms — Farm 1') as HTMLSelectElement;
    expect(farm1.value).toBe('Net 15');
    expect(screen.getByText('Due Date — Farm 1').nextElementSibling).toHaveTextContent('2026-05-14');
    const farm2 = screen.getByLabelText('Payment Terms — Farm 2') as HTMLSelectElement;
    expect(farm2.value).toBe('Custom date…');
    expect(screen.getByLabelText('Due Date — Farm 2')).toHaveValue('2026-06-10');
  });

  it('renders the sibling banner when the group has 2+ members', async () => {
    setupGroup(['draft', 'draft']);
    await renderPage();
    await waitFor(() => expect(screen.getByText(/part of a/i)).toBeInTheDocument());
  });

  it('Post button labels itself "Post Group (...)" and routes through post_invoice_group when group_id is set', async () => {
    setupGroup(['draft', 'draft']);
    await renderPage();
    await waitFor(() => expect(screen.getByText(/part of a/i)).toBeInTheDocument());

    const postButton = screen.getByRole('button', { name: /Post Group/i });
    fireEvent.click(postButton);
    // #28: Post now opens a confirm modal first; confirm to fire the RPC. The confirm
    // button on a group is labeled "Post Group" (the toolbar button is "Post Group (N)").
    const confirmButton = await screen.findByRole('button', { name: /^Post Group$/i });
    fireEvent.click(confirmButton);
    await waitFor(() => {
      const calls = mockRpc.mock.calls.map((c) => c[0]);
      expect(calls).toContain('post_invoice_group');
      expect(calls).not.toContain('post_invoice');
    });

    const groupCall = mockRpc.mock.calls.find((c) => c[0] === 'post_invoice_group')!;
    expect(groupCall[1]).toMatchObject({
      p_invoice_group_id: 'grp-xyz',
      p_performed_by: 'user-1',
      // This invoice keeps the version read with its own row; each sibling sends the one the
      // sibling read returned.
      p_expected_versions: { 'inv-grp-1': 'v1:header', 'inv-grp-2': 'v1:sibling-2' },
      p_idempotency_key: 'test-idem-key',
    });
  });

  it('a failed sibling read shows could not be loaded, with no Save or Post', async () => {
    setupGroup(['draft', 'draft']);
    const base = mockFrom.getMockImplementation()!;
    const failing = makeFromMock({ invoices: { data: null, error: { message: 'sibling read failed' } } });
    // Only the sibling list (the read that joins the customer name) fails; the invoice row loads.
    mockFrom.mockImplementation((table: string) => {
      const chain = base(table);
      if (table !== 'invoices') return chain;
      const select = chain.select;
      chain.select = vi.fn((cols: string) => (cols.includes('customer:customers') ? failing('invoices') : select(cols)));
      return chain;
    });
    await renderPage();
    expect(await screen.findByText('This invoice could not be loaded')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Post Group/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Save$/i })).not.toBeInTheDocument();
    expect(mockRpc.mock.calls.map((c) => c[0])).not.toContain('post_invoice_group');
  });

  it('locks edit (no Save / Post / Delete buttons) when any sibling is posted', async () => {
    setupGroup(['draft', 'posted']);
    await renderPage();
    await waitFor(() => expect(screen.getByText(/part of a/i)).toBeInTheDocument());

    expect(screen.queryByRole('button', { name: /^Save$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Post$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Post Group/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Delete$/i })).not.toBeInTheDocument();
  });
});

// #28: Unpost on the per-acre field-app editor — a posted single invoice exposes an
// Unpost button (NOT Post), and confirming it routes through the unpost_invoice RPC
// with the actor + a per-invoice idempotency key.
describe('FieldApplicationInvoice — #28 Unpost on a posted invoice', () => {
  beforeEach(() => {
    mockUseParams.mockReturnValue({ id: 'inv-posted' });
    mockFrom.mockImplementation(
      makeFromMock({
        invoices: {
          data: [
            {
              id: 'inv-posted',
              invoice_number: 'INV-3001',
              invoice_type: 'field_application',
              invoice_date: '2026-04-29',
              header_notes: '',
              status: 'posted',
              application_service_id: null,
              invoice_group_id: null,
              total_amount_cents: 320000,
            },
          ],
        },
        field_app_locations: { data: [] },
        invoice_items: { data: [] },
        invoice_shares: { data: [] },
      }),
    );
  });

  it('shows Unpost (not Post) on a posted invoice and routes through unpost_invoice after confirm', async () => {
    await renderPage();
    await waitFor(() => expect(screen.getByText(/Field Application INV-3001/)).toBeInTheDocument());

    // Posted => Post button is gone, Unpost is shown.
    expect(screen.queryByRole('button', { name: /^Post$/i })).not.toBeInTheDocument();
    const unpostButton = screen.getByRole('button', { name: /^Unpost$/i });
    expect(unpostButton).toBeInTheDocument();

    mockRpc.mockResolvedValueOnce({ data: { success: true, status: 'unposted' }, error: null });

    fireEvent.click(unpostButton);
    // Confirm modal opens; the confirm button is "Unpost Invoice" (distinct from the
    // toolbar "Unpost" button).
    const confirmButton = await screen.findByRole('button', { name: /^Unpost Invoice$/i });
    fireEvent.click(confirmButton);

    await waitFor(() => {
      const call = mockRpc.mock.calls.find((c) => c[0] === 'unpost_invoice');
      expect(call).toBeDefined();
      expect(call![1]).toMatchObject({
        p_invoice_id: 'inv-posted',
        p_performed_by: 'user-1',
      });
      expect(typeof call![1].p_idempotency_key).toBe('string');
    });
  });
});

// #29: Void on the per-acre field-app editor — Void is admin-only, requires a reason
// (the confirm button is disabled until non-empty), and routes through void_invoice
// with the actor's reason + a per-invoice idempotency key. void_invoice itself routes
// draft/unposted -> cancelled and posted -> voided; the UI is the same either way.
describe('FieldApplicationInvoice — #29 Void on a field-app invoice', () => {
  function setupInvoice(status: string, extra: Record<string, unknown> = {}) {
    mockUseParams.mockReturnValue({ id: 'inv-void' });
    mockFrom.mockImplementation(
      makeFromMock({
        invoices: {
          data: [
            {
              id: 'inv-void',
              invoice_number: 'INV-9001',
              invoice_type: 'field_application',
              job_id: null,
              blend_ticket_id: null,
              invoice_date: '2026-04-29',
              header_notes: '',
              status,
              application_service_id: null,
              invoice_group_id: null,
              total_amount_cents: 100000,
              ...extra,
            },
          ],
        },
        field_app_locations: { data: [] },
        invoice_items: { data: [] },
        invoice_shares: { data: [] },
      }),
    );
  }

  it('shows a Void button on a posted invoice and forces a reason before voiding', async () => {
    setupInvoice('posted');
    await renderPage();
    await waitFor(() => expect(screen.getByText(/Field Application INV-9001/)).toBeInTheDocument());

    const voidButton = screen.getByRole('button', { name: /^Void$/i });
    expect(voidButton).toBeInTheDocument();
    fireEvent.click(voidButton);

    // The modal opens; the confirm "Void Invoice" button is disabled until a reason
    // is entered (acceptance criterion: forced reason).
    const confirmButton = await screen.findByRole('button', { name: /^Void Invoice$/i });
    expect(confirmButton).toBeDisabled();

    const reason = screen.getByPlaceholderText(/Entered in error/i);
    fireEvent.change(reason, { target: { value: 'Duplicate bill' } });
    expect(confirmButton).not.toBeDisabled();

    mockRpc.mockResolvedValueOnce({ data: null, error: null }); // void_invoice RETURNS void
    fireEvent.click(confirmButton);

    await waitFor(() => {
      const call = mockRpc.mock.calls.find((c) => c[0] === 'void_invoice');
      expect(call).toBeDefined();
      expect(call![1]).toMatchObject({
        p_invoice_id: 'inv-void',
        p_void_reason: 'Duplicate bill',
      });
      expect(typeof call![1].p_idempotency_key).toBe('string');
    });
  });

  it('shows Void on a draft invoice (routes to cancelled via the same RPC)', async () => {
    setupInvoice('draft');
    await renderPage();
    await waitFor(() => expect(screen.getByText(/Field Application INV-9001/)).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /^Void$/i })).toBeInTheDocument();
  });

  it('does NOT show Void on an already-voided invoice (terminal)', async () => {
    setupInvoice('voided');
    await renderPage();
    await waitFor(() => expect(screen.getByText(/Field Application INV-9001/)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /^Void$/i })).not.toBeInTheDocument();
  });

  it('does NOT show Void on an already-cancelled invoice (terminal)', async () => {
    setupInvoice('cancelled');
    await renderPage();
    await waitFor(() => expect(screen.getByText(/Field Application INV-9001/)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /^Void$/i })).not.toBeInTheDocument();
  });
});

/**
 * F2 Branch B — make the common auto-fill case visible. applied_acres defaults to the field's
 * system acres, so the >=10% divergence flag never fires on a full-field bill. The Locations tab
 * (the default tab) now shows whether each row still bills the full field (unedited default) or
 * was changed — advisory only.
 */
describe('FieldApplicationInvoice — applied-acres "full field vs edited" display (F2)', () => {
  function setupWithLocation(appliedAcres: number) {
    mockUseParams.mockReturnValue({ id: 'inv-loc' });
    mockFrom.mockImplementation(
      makeFromMock({
        invoices: {
          data: [
            {
              id: 'inv-loc',
              invoice_number: 'INV-3001',
              invoice_type: 'field_application',
              job_id: null,
              blend_ticket_id: null,
              invoice_date: '2026-04-29',
              header_notes: '',
              status: 'draft',
              application_service_id: null,
              invoice_group_id: null,
              total_amount_cents: 100000,
            },
          ],
        },
        field_app_locations: {
          data: [
            {
              field_id: 'f1',
              map_number: 1,
              total_acres: 40,
              planted_acres: null,
              applied_acres: appliedAcres,
              crop_type: 'corn',
              wind_direction: null,
              sort_order: 0,
              // system_acres = billableAcres(override, measured, total) = 40
              field: {
                field_name: 'North 80',
                crop_type: 'corn',
                total_acres: 40,
                measured_acres: 40,
                override_acres: null,
                customer: { farm_name: 'Farm A' },
              },
            },
          ],
        },
        invoice_items: { data: [] },
        invoice_shares: { data: [] },
      }),
    );
  }

  it('shows "Full field — matches acres on file" when applied equals system (the auto-fill)', async () => {
    setupWithLocation(40); // applied == system (40)
    await renderPage();
    await waitFor(() => expect(screen.getByText('North 80')).toBeInTheDocument());
    expect(screen.getByText(/Full field/i)).toBeInTheDocument();
    expect(screen.queryByText(/Edited/i)).not.toBeInTheDocument();
  });

  it('shows "Edited (field is 40.0 ac)" when applied was changed within the divergence threshold', async () => {
    setupWithLocation(38); // 5% under system — not divergent, but edited off the full-field default
    await renderPage();
    await waitFor(() => expect(screen.getByText('North 80')).toBeInTheDocument());
    expect(screen.getByText(/Edited \(field is 40\.0 ac\)/i)).toBeInTheDocument();
    expect(screen.queryByText(/Full field/i)).not.toBeInTheDocument();
  });
});

/**
 * Codex r13 — segregation routing: only an ENGINE-built field invoice (neither job_id
 * nor blend_ticket_id) belongs in this per-acre editor. A blend-ticket-built field
 * invoice (blend_ticket_id set, job_id NULL) has quantity lines and no
 * field_app_locations, so it must be bounced to the generic /field-invoices editor —
 * otherwise this page loads zero locations and its save raises "At least one field".
 */
describe('FieldApplicationInvoice — blend-ticket field invoice is bounced to the generic editor', () => {
  it('redirects a blend_ticket_id field invoice to /field-invoices/:id', async () => {
    mockUseParams.mockReturnValue({ id: 'inv-bt' });
    mockFrom.mockImplementation(
      makeFromMock({
        invoices: { data: { id: 'inv-bt', invoice_type: 'field_application', job_id: null, blend_ticket_id: 'blend-1' } },
      }),
    );
    await renderPage();
    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/field-invoices/inv-bt', { replace: true });
    });
  });
});
