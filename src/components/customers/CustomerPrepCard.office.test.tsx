import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import CustomerPrepCard from './CustomerPrepCard';

// Office opens the Call Prep card (Mason, 8 Dec 2026). The card has no role test of its own and renders here with no
// auth provider at all: whether a signed-in Office user gets the card is decided by the two reads, which
// 20270423233000_office_reads_customer_prep_card.sql opens to Office (proved on the real schema by
// scripts/smoke/prove-office-prep-card-real-schema.mjs).
const mocks = vi.hoisted(() => ({ rpc: vi.fn(), toast: vi.fn(), capture: vi.fn() }));
vi.mock('../../lib/db', async (importOriginal) => ({ ...await importOriginal<typeof import('../../lib/db')>(), supabase: { rpc: mocks.rpc } }));
vi.mock('../ui/Toast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('../../lib/sentry', () => ({ Sentry: { captureException: mocks.capture } }));

const card = {
  farm_name: 'Invented Farm',
  contacts: [{ id: 'c1', name: 'Invented Contact', role: 'Owner', phone_display: '(555) 010-0000', phone_e164: '+15550100000', preferred_contact_method: 'phone' }],
  balance_credit: { open_ar_cents: 0, credit_limit_cents: 500000, prepay_balance_cents: 0 },
  last_invoice: null, last_interaction: null,
  open_workflow_counts: { quotes: 1, orders: 2, deliveries: 3 }, open_follow_ups_count: 0,
  top_verified_facts: [{ category: 'communication', fact_key: 'prefers_text', value_text: 'Prefers texts', value_json: null }], acres_tier: { assigned_tier: null, total_acres: null }, top_products_by_quantity: [],
};

describe('CustomerPrepCard for an Office user', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows the card when both reads answer', async () => {
    mocks.rpc.mockImplementation(async (name: string) => ({ error: null, data: name === 'get_customer_prep_card' ? card : { top_products: [] } }));
    render(<CustomerPrepCard customerId="cust-1" />);
    expect(await screen.findByText('Invented Contact · Owner')).toBeInTheDocument();
    expect(screen.getByText('AR $0.00')).toBeInTheDocument();
    expect(screen.getByText('Credit $5,000.00')).toBeInTheDocument();
    expect(screen.getByText('2 open orders')).toBeInTheDocument();
    // Office gets a fact's text with value_json null (the database withholds the structured value).
    expect(screen.getByText('Prefers texts')).toBeInTheDocument();
    expect(mocks.rpc).toHaveBeenCalledWith('get_customer_prep_card', { p_customer_id: 'cust-1' });
    expect(mocks.rpc).toHaveBeenCalledWith('get_customer_purchase_summary', { p_customer_id: 'cust-1' });
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('shows no open-quote badge when the count is null (Office cannot read quotes; Taha, 10 Dec)', async () => {
    mocks.rpc.mockImplementation(async (name: string) => ({ error: null, data: name === 'get_customer_prep_card'
      ? { ...card, open_workflow_counts: { quotes: null, orders: 2, deliveries: 3 } } : { top_products: [] } }));
    render(<CustomerPrepCard customerId="cust-1" />);
    expect(await screen.findByText('2 open orders')).toBeInTheDocument();
    expect(screen.getByText('3 open deliveries')).toBeInTheDocument();
    expect(screen.queryByText(/open quotes/)).not.toBeInTheDocument();
  });

  it('still shows the open-quote count when the read returns one (admin and sales rep)', async () => {
    mocks.rpc.mockImplementation(async (name: string) => ({ error: null, data: name === 'get_customer_prep_card' ? card : { top_products: [] } }));
    render(<CustomerPrepCard customerId="cust-1" />);
    expect(await screen.findByText('1 open quotes')).toBeInTheDocument();
  });

  it('shows the retry state, not customer data, while the read still refuses the role', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { message: 'PURCHASE_INTELLIGENCE_ACCESS_DENIED' } });
    render(<CustomerPrepCard customerId="cust-1" />);
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', 'PURCHASE_INTELLIGENCE_ACCESS_DENIED'));
    expect(await screen.findByText("Couldn't load call prep.")).toBeInTheDocument();
    expect(screen.queryByText('Invented Contact · Owner')).not.toBeInTheDocument();
  });
});
