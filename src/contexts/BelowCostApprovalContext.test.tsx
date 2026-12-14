import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui/Toast';
import { BelowCostApprovalProvider, useBelowCostApproval } from './BelowCostApprovalContext';
import { withBelowCostReason } from '../lib/belowCostApproval';

const rpc = vi.fn();

function Harness() {
  const { runWithBelowCostApproval } = useBelowCostApproval();
  const [result, setResult] = useState('idle');
  return (
    <>
      <button
        onClick={async () => {
          try {
            const response = await runWithBelowCostApproval<{
              data: { quote_id: string } | null;
              error: unknown;
            }>((reason) => rpc(withBelowCostReason(
              'duplicate_quote',
              { p_source_quote_id: 'quote-1' },
              reason,
            )));
            if (!response.error) setResult('saved');
          } catch {
            setResult('handled');
          }
        }}
      >
        Save
      </button>
      <span>{result}</span>
    </>
  );
}

// Sol final r1 HIGH 4: a save's screen can leave (another invoice opened); `current` says whether it still owns it.
let current = true;
function CurrentHarness({ signal }: { signal?: AbortSignal }) {
  const { runWithBelowCostApproval } = useBelowCostApproval();
  const [result, setResult] = useState('idle');
  return (
    <>
      <button
        onClick={async () => {
          try {
            const response = await runWithBelowCostApproval<{ data: unknown; error: unknown }>(
              (reason) => rpc(withBelowCostReason('save_invoice', { p_invoice: { id: 'inv-a' } }, reason)),
              { isCurrent: () => current, signal },
            );
            if (!response.error) setResult('saved');
          } catch {
            setResult('handled');
          }
        }}
      >
        Save A
      </button>
      <span>{result}</span>
    </>
  );
}

function renderHarness() {
  return render(
    <ToastProvider>
      <BelowCostApprovalProvider>
        <Harness />
      </BelowCostApprovalProvider>
    </ToastProvider>,
  );
}

const reasonError = {
  code: 'P0001',
  message: `BELOW_COST_REASON_REQUIRED:${JSON.stringify({
    operation: 'duplicate_quote',
    product_name: 'Atrazine 4L',
    unit_price_cents: 1050,
    locked_unit_cost_cents: 1225,
  })}`,
};

describe('BelowCostApprovalProvider', () => {
  beforeEach(() => { rpc.mockReset(); current = true; });

  const renderCurrent = () => render(
    <ToastProvider>
      <BelowCostApprovalProvider>
        <CurrentHarness />
      </BelowCostApprovalProvider>
    </ToastProvider>,
  );

  it('a late answer for a save no longer on screen opens no prompt and never retries (Sol HIGH 4)', async () => {
    let answer: (value: unknown) => void = () => undefined;
    rpc.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    renderCurrent();
    fireEvent.click(screen.getByText('Save A'));
    current = false; // invoice B is opened before invoice A's answer lands
    answer({ data: null, error: reasonError });
    await waitFor(() => expect(screen.getByText('handled')).toBeInTheDocument());
    expect(screen.queryByText('Approve a below-cost price?')).not.toBeInTheDocument();
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("an approval confirmed after its save's screen left never retries that save (Sol HIGH 4)", async () => {
    rpc.mockResolvedValueOnce({ data: null, error: reasonError });
    renderCurrent();
    fireEvent.click(screen.getByText('Save A'));
    expect(await screen.findByText('Approve a below-cost price?')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement));
    fireEvent.change(screen.getByLabelText('Approval reason (required)'), { target: { value: 'approved' } });
    current = false;
    fireEvent.click(screen.getByText('Approve and Retry').closest('button')!);
    await waitFor(() => expect(screen.getByText('handled')).toBeInTheDocument());
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('prompts for a reason and retries the same RPC once with that reason', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: reasonError });
    rpc.mockResolvedValueOnce({ data: { quote_id: 'quote-2' }, error: null });
    renderHarness();

    fireEvent.click(screen.getByText('Save'));
    expect(await screen.findByText('Approve a below-cost price?')).toBeInTheDocument();
    expect(screen.getByText(/Price \$10\.50 · Cost \$12\.25 · Shortfall \$1\.75/)).toBeInTheDocument();

    const confirm = screen.getByText('Approve and Retry').closest('button')!;
    expect(confirm).toBeDisabled();
    // The dialog clears its reason in an effect on open that React 19 may still
    // have queued here; it moves focus inside itself only after that effect, so
    // a reason typed before then could be wiped (see QuoteBuilder.test.tsx).
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement));
    fireEvent.change(screen.getByLabelText('Approval reason (required)'), {
      target: { value: '  approved competitor match  ' },
    });
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);

    await waitFor(() => expect(screen.getByText('saved')).toBeInTheDocument());
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(rpc.mock.calls[1][0]).toEqual({
      p_source_quote_id: 'quote-1',
      p_below_cost_reason: 'approved competitor match',
    });
  });

  it('shows every line the database listed before the admin types a reason', async () => {
    rpc.mockResolvedValueOnce({
      data: null,
      error: {
        code: 'P0001',
        message: `BELOW_COST_REASON_REQUIRED:${JSON.stringify({
          operation: 'duplicate_quote',
          product_name: 'Atrazine 4L',
          unit_price_cents: 1050,
          locked_unit_cost_cents: 1225,
          lines: [
            { product_name: 'Atrazine 4L', unit_price_cents: 1050, locked_unit_cost_cents: 1225, quantity: 2, line_shortfall_cents: 350, per: 'unit' },
            { product_name: 'Roundup', unit_price_cents: 900, locked_unit_cost_cents: 1000, quantity: 3, line_shortfall_cents: 300, per: 'unit' },
          ],
          line_count: 2,
          more_count: 0,
          total_shortfall_cents: 650,
        })}`,
      },
    });
    renderHarness();

    fireEvent.click(screen.getByText('Save'));
    expect(await screen.findByText(/2 lines in this save are priced below/)).toBeInTheDocument();
    expect(screen.getByText('Roundup')).toBeInTheDocument();
    expect(screen.getByText('Total shortfall for this save: $6.50')).toBeInTheDocument();
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('closes only the prompt owned by an aborted visit', async () => {
    const visit = new AbortController();
    rpc.mockResolvedValue({ data: null, error: reasonError });
    render(
      <ToastProvider>
        <BelowCostApprovalProvider>
          <CurrentHarness signal={visit.signal} />
          <Harness />
        </BelowCostApprovalProvider>
      </ToastProvider>,
    );

    fireEvent.click(screen.getByText('Save A'));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
    await act(async () => visit.abort());
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('cancels an open prompt when its visit ends without retrying', async () => {
    const visit = new AbortController();
    rpc.mockResolvedValue({ data: null, error: reasonError });
    render(
      <ToastProvider>
        <BelowCostApprovalProvider>
          <CurrentHarness signal={visit.signal} />
        </BelowCostApprovalProvider>
      </ToastProvider>,
    );

    fireEvent.click(screen.getByText('Save A'));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    await act(async () => visit.abort());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText('handled')).toBeInTheDocument();
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('never carries a reason typed for one save into the next save\'s prompt', async () => {
    rpc.mockResolvedValue({ data: null, error: reasonError });
    renderHarness();

    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement));
    fireEvent.change(screen.getByLabelText('Approval reason (required)'), { target: { value: 'reason for save A' } });

    // A second save is refused while the first prompt is still open.
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByLabelText('Approval reason (required)')).toHaveValue(''));
    expect(screen.getByText('Approve and Retry').closest('button')).toBeDisabled();
  });

  const SHOWN_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const SHOWN_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const listError = (shown: string, names: string[]) => ({
    code: 'P0001',
    message: `BELOW_COST_REASON_REQUIRED:${JSON.stringify({
      operation: 'duplicate_quote',
      product_name: names[0],
      unit_price_cents: 900,
      locked_unit_cost_cents: 1000,
      lines: names.map((product_name) => ({ product_name, unit_price_cents: 900, locked_unit_cost_cents: 1000, quantity: 1, line_shortfall_cents: 100, per: 'unit' })),
      more_count: 0,
      total_shortfall_cents: 100 * names.length,
      shown,
    })}`,
  });
  async function approve(text: string) {
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement));
    fireEvent.change(screen.getByLabelText('Approval reason (required)'), { target: { value: text } });
    fireEvent.click(screen.getByText('Approve and Retry').closest('button')!);
  }

  it('binds the approved retry to the list shown with a [shown:] marker (#2617)', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: listError(SHOWN_A, ['Roundup']) });
    rpc.mockResolvedValueOnce({ data: { quote_id: 'quote-2' }, error: null });
    renderHarness();

    fireEvent.click(screen.getByText('Save'));
    await approve('competitor match');
    await waitFor(() => expect(screen.getByText('saved')).toBeInTheDocument());
    expect(rpc.mock.calls[1][0].p_below_cost_reason).toBe(`competitor match [shown:${SHOWN_A}]`);
  });

  it('shows the new list again when the approved retry is refused because the list changed (#2617)', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: listError(SHOWN_A, ['Roundup']) });
    rpc.mockResolvedValueOnce({ data: null, error: listError(SHOWN_B, ['Roundup', 'Atrazine 4L']) });
    rpc.mockResolvedValueOnce({ data: { quote_id: 'quote-2' }, error: null });
    renderHarness();

    fireEvent.click(screen.getByText('Save'));
    await approve('first look');
    expect(await screen.findByText(/changed since you approved/)).toBeInTheDocument();
    expect(await screen.findByText('Atrazine 4L')).toBeInTheDocument();
    expect(screen.getByLabelText('Approval reason (required)')).toHaveValue('');
    expect(screen.getByText('idle')).toBeInTheDocument();
    await approve('second look');

    await waitFor(() => expect(screen.getByText('saved')).toBeInTheDocument());
    expect(rpc).toHaveBeenCalledTimes(3);
    expect(rpc.mock.calls[1][0].p_below_cost_reason).toBe(`first look [shown:${SHOWN_A}]`);
    expect(rpc.mock.calls[2][0].p_below_cost_reason).toBe(`second look [shown:${SHOWN_B}]`);
  });

  it('sends nothing more when the admin goes back from the re-shown list', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: listError(SHOWN_A, ['Roundup']) });
    rpc.mockResolvedValueOnce({ data: null, error: listError(SHOWN_B, ['Roundup', 'Atrazine 4L']) });
    renderHarness();

    fireEvent.click(screen.getByText('Save'));
    await approve('first look');
    expect(await screen.findByText('Atrazine 4L')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Go back'));
    await waitFor(() => expect(screen.getByText('handled')).toBeInTheDocument());
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['the same fingerprint', SHOWN_A],
    ['no fingerprint', null],
  ])('stops with an error, not a second prompt, when the approved retry is refused with %s', async (_label, again) => {
    rpc.mockResolvedValueOnce({ data: null, error: listError(SHOWN_A, ['Roundup']) });
    rpc.mockResolvedValueOnce({ data: null, error: again ? listError(again, ['Roundup']) : reasonError });
    renderHarness();

    fireEvent.click(screen.getByText('Save'));
    await approve('first look');
    await waitFor(() => expect(screen.getByText('handled')).toBeInTheDocument());
    expect(screen.getByText(/was not accepted for Roundup|was not accepted for Atrazine 4L/)).toBeInTheDocument();
    expect(screen.queryByText(/changed since you approved/)).not.toBeInTheDocument();
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('shows the admin-required toast and never retries', async () => {
    rpc.mockResolvedValue({
      data: null,
      error: {
        code: 'P0001',
        message: `BELOW_COST_ADMIN_REQUIRED:${JSON.stringify({ product_name: 'Atrazine 4L' })}`,
      },
    });
    renderHarness();

    fireEvent.click(screen.getByText('Save'));
    expect(await screen.findByText(/Below-cost price requires an admin/)).toBeInTheDocument();
    expect(screen.queryByText('Approve a below-cost price?')).not.toBeInTheDocument();
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});
