/**
 * M5 early-pay discount on the invoice page (approved mockup, 1 Dec): the block in Amount due (offer, taken, ended),
 * the discount row that replaces part of "Written off", and admin's Change… dialog (preview, rules, the RPC call).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const { mockRpc, mockToast } = vi.hoisted(() => ({ mockRpc: vi.fn(), mockToast: vi.fn() }));
vi.mock('../../lib/db', () => ({
  supabase: { rpc: mockRpc },
  assertRpcResult: <T,>(data: unknown): T => data as T,
  sanitizeError: (err: unknown) => (err instanceof Error ? err.message : String((err as { message?: string })?.message ?? err)),
}));
vi.mock('../ui/Toast', () => ({ useToast: () => ({ toast: mockToast }) }));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ profile: { id: 'admin-1', role: 'admin' } }) }));
vi.mock('../../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));
vi.mock('../../hooks/useIdempotencyKey', () => ({
  useIdempotencyKey: () => ({ getKeyFor: (s: string) => `key-${s}`, resetKeyFor: vi.fn() }),
}));

import InvoiceAmountDue from './InvoiceAmountDue';
import EarlyPayDiscountDialog from './EarlyPayDiscountDialog';

const breakdown = { productsCents: 123700, charges: [], discount: null, tax: null, totalCents: 123700 };
const base = { breakdown, totalCents: 123700, prepayCents: 0, admin: null };
const offer = { offerCents: 2474, discountDate: '2026-12-11', baseCents: 123700, ratePct: 2, takenCents: 0, takenOn: null, today: '2026-12-09' };

describe('Amount due: early-pay discount block', () => {
  it('shows the offer under the balance, with what to pay', () => {
    render(<InvoiceAmountDue {...base} paidCents={0} balanceCents={123700} earlyPay={offer} />);
    const block = screen.getByRole('region', { name: 'Early-pay discount' });
    expect(block).toHaveTextContent('$24.74 off if paid in full by Dec 11, 2026');
    expect(block).toHaveTextContent('2% of $1,237.00, the total less sales tax. Pay $1,212.26 by that date to take it.');
  });

  it('shows the discount taken as its own row, not as written off', () => {
    render(<InvoiceAmountDue {...base} paidCents={121226} balanceCents={0} writtenOffCents={2474}
      earlyPay={{ ...offer, takenCents: 2474, takenOn: '2026-12-09' }} />);
    const card = screen.getByRole('region', { name: 'Amount due' });
    expect(within(card).getByText('Early-pay discount', { selector: 'span' }).parentElement).toHaveTextContent('$24.74');
    expect(within(card).queryByText('Written off')).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Early-pay discount' })).toHaveTextContent('Taken: paid in full on Dec 9, 2026, by Dec 11, 2026.');
  });

  it('keeps a real write-off on its own row beside the discount', () => {
    render(<InvoiceAmountDue {...base} paidCents={100000} balanceCents={0} writtenOffCents={23700}
      earlyPay={{ ...offer, takenCents: 2474, takenOn: '2026-12-09' }} />);
    expect(screen.getByText('Written off').parentElement).toHaveTextContent('$212.26');
  });

  it('says an untaken offer ended once the date has passed', () => {
    render(<InvoiceAmountDue {...base} paidCents={0} balanceCents={123700} earlyPay={{ ...offer, today: '2026-12-12' }} />);
    expect(screen.getByRole('region', { name: 'Early-pay discount' })).toHaveTextContent('Ended Dec 11, 2026: not paid in full by then.');
  });

  it('says an offer is not taken on an invoice paid at full price, and why one can no longer be taken', () => {
    const { rerender } = render(<InvoiceAmountDue {...base} paidCents={123700} balanceCents={0} earlyPay={offer} />);
    expect(screen.getByRole('region', { name: 'Early-pay discount' })).toHaveTextContent('Not taken: paid without the discount.');
    rerender(<InvoiceAmountDue {...base} paidCents={2474} balanceCents={121226} earlyPay={{ ...offer, blocked: 'late' }} />);
    expect(screen.getByRole('region', { name: 'Early-pay discount' })).toHaveTextContent('can no longer be taken: an earlier payment on this invoice was dated after Dec 11, 2026.');
  });

  it('shows the action only when given (admin)', () => {
    const { rerender } = render(<InvoiceAmountDue {...base} paidCents={0} balanceCents={123700} earlyPay={offer} />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    rerender(<InvoiceAmountDue {...base} paidCents={0} balanceCents={123700} earlyPay={offer} earlyPayAction={<button type="button">Change…</button>} />);
    expect(screen.getByRole('button', { name: 'Change…' })).toBeInTheDocument();
  });
});

describe('Early-pay discount dialog (admin)', () => {
  const props = {
    open: true, onClose: vi.fn(), invoiceId: 'inv-37', invoiceNumber: 'CS-2026-0037', customerName: 'Hartley Farms',
    invoiceDate: '2026-12-01', balanceCents: 123700, baseCents: 123700,
    current: { offerCents: 0, discountDate: null, ratePct: null }, onSaved: vi.fn(),
  };
  beforeEach(() => { vi.clearAllMocks(); });

  it('previews the amount, then saves the rate and date with a key', async () => {
    mockRpc.mockResolvedValue({ data: { offer_cents: 2474, taken_cents: 0 }, error: null });
    render(<EarlyPayDiscountDialog {...props} current={{ offerCents: 2474, discountDate: '2026-12-11', ratePct: 2 }} />);
    expect(screen.getByLabelText('Discount')).toHaveValue('2');
    expect(screen.getByRole('status')).toHaveTextContent('Discount $24.74 · grower pays $1,212.26 by Dec 11, 2026');
    fireEvent.change(screen.getByLabelText('Discount'), { target: { value: '2.5' } });
    expect(screen.getByRole('status')).toHaveTextContent('Discount $30.93');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('set_invoice_early_pay_discount', {
      p_invoice_id: 'inv-37', p_rate_pct: 2.5, p_discount_date: '2026-12-11', p_idempotency_key: 'key-inv-37:250:2026-12-11',
    }));
    await waitFor(() => expect(props.onSaved).toHaveBeenCalled());
  });

  it('refuses a rate of 100 or more, too many decimals, or above the balance, before saving', () => {
    render(<EarlyPayDiscountDialog {...props} balanceCents={2000} current={{ offerCents: 0, discountDate: null, ratePct: null }} />);
    fireEvent.change(screen.getByLabelText('Discount'), { target: { value: '100' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a rate above 0 and below 100');
    fireEvent.change(screen.getByLabelText('Discount'), { target: { value: '2.005' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a rate above 0 and below 100');
    fireEvent.change(screen.getByLabelText('Discount'), { target: { value: '2' } });
    expect(screen.getByRole('alert')).toHaveTextContent('The discount ($24.74) is more than the balance still owed ($20.00).');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('lets an offer equal to the rest owed be saved: taken now if every payment was dated by then (Taha 2026-12-01)', async () => {
    mockRpc.mockResolvedValue({ data: { offer_cents: 2474, taken_cents: 2474 }, error: null });
    render(<EarlyPayDiscountDialog {...props} balanceCents={2474} current={{ offerCents: 1237, discountDate: '2026-12-11', ratePct: 1 }} />);
    fireEvent.change(screen.getByLabelText('Discount'), { target: { value: '2' } });
    expect(screen.queryByRole('alert')).toBeNull();
    // Sol r3 MED: the server may still refuse (a write-off, money it cannot date), so no promise.
    expect(screen.getByRole('status')).toHaveTextContent('The rest owed is the discount ($24.74). If every payment was dated by Dec 11, 2026, saving takes it now; if not, nothing is saved and the reason is shown.');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('set_invoice_early_pay_discount', expect.objectContaining({ p_rate_pct: 2 })));
    // Sol r3 LOW: the save finishes: the dialog closes, says what was taken and reloads the invoice.
    await waitFor(() => expect(props.onSaved).toHaveBeenCalledWith('inv-37'));
    expect(props.onClose).toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledWith('success', 'Early-pay discount $24.74 taken: CS-2026-0037 was already paid in full by that date');
    expect(screen.getByRole('button', { name: 'Save' })).not.toBeDisabled();
  });

  it('a refused settle-now save keeps the dialog open and shows the reason', async () => {
    mockRpc.mockResolvedValue({ data: null, error: new Error('EARLY_PAY_NOT_EARNED: the balance still owed ($24.74) is this discount, but it cannot be taken: part of it was written off') });
    render(<EarlyPayDiscountDialog {...props} balanceCents={2474} current={{ offerCents: 1237, discountDate: '2026-12-11', ratePct: 1 }} />);
    fireEvent.change(screen.getByLabelText('Discount'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('error', expect.stringContaining('part of it was written off')));
    expect(props.onClose).not.toHaveBeenCalled();
    expect(props.onSaved).not.toHaveBeenCalled();
  });

  it('never promises settle-now on amounts past exact whole-number range (Sol r3 LOW)', () => {
    render(<EarlyPayDiscountDialog {...props} baseCents={2 ** 54} balanceCents={2 ** 53} current={{ offerCents: 1, discountDate: '2026-12-11', ratePct: 1 }} />);
    fireEvent.change(screen.getByLabelText('Discount'), { target: { value: '50' } });
    expect(screen.queryByText(/The rest owed is the discount/)).toBeNull();
  });

  it('removes an offer with rate 0', async () => {
    mockRpc.mockResolvedValue({ data: { offer_cents: 0, taken_cents: 0 }, error: null });
    render(<EarlyPayDiscountDialog {...props} current={{ offerCents: 2474, discountDate: '2026-12-11', ratePct: 2 }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove offer' }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith('set_invoice_early_pay_discount', expect.objectContaining({ p_rate_pct: 0, p_discount_date: null })));
  });
});
