import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

// M14 (Mason, #51 Q9): get_customer_prep_card returns open_ar_cents null when a rep is not on the customer's
// commission split. The card leaves the AR badge out rather than showing "AR $0.00"; prepay stays (29 Nov rule).
const { rpcSpy } = vi.hoisted(() => ({ rpcSpy: vi.fn() }));
vi.mock('../ui/Toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('../../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));
vi.mock('../../lib/db', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../lib/db')>()), supabase: { rpc: rpcSpy } }));

import CustomerPrepCard from './CustomerPrepCard';

const card = (openAr: number | null) => ({
  farm_name: 'Cedar Bend', contacts: [], balance_credit: { credit_limit_cents: 0, prepay_balance_cents: 15000, open_ar_cents: openAr },
  last_invoice: null, last_interaction: null, open_follow_ups_count: 0, open_workflow_counts: { quotes: 0, orders: 0, deliveries: 0 },
  top_verified_facts: [], top_products_by_quantity: [], acres_tier: { total_acres: null, corn_acres: null, soybean_acres: null, other_acres: null, assigned_tier: null },
});
function renderWith(openAr: number | null) {
  rpcSpy.mockImplementation((name: string) => Promise.resolve(name === 'get_customer_prep_card' ? { data: card(openAr), error: null } : { data: {}, error: null }));
  return render(<CustomerPrepCard customerId="c1" />);
}

describe('CustomerPrepCard amount owed', () => {
  it('shows AR when the server sends it', async () => {
    renderWith(80000);
    expect(await screen.findByText('AR $800.00')).toBeInTheDocument();
    expect(screen.getByText('Prepay $150.00')).toBeInTheDocument();
  });
  it("leaves AR out (never $0.00) on another rep's customer; prepay stays", async () => {
    renderWith(null);
    expect(await screen.findByText('Prepay $150.00')).toBeInTheDocument();
    expect(screen.queryByText(/^AR /)).not.toBeInTheDocument();
  });
});
