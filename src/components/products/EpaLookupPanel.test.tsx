import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ fetchState: vi.fn(), start: vi.fn(), record: vi.fn(), toast: vi.fn(), recorded: vi.fn() }));
vi.mock('../ui/Toast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('../../lib/epaLookupClient', () => ({ runRecordedEpaLookup: mocks.record }));
vi.mock('../../lib/epaProposals', async () => {
  const actual = await vi.importActual<typeof import('../../lib/epaProposals')>('../../lib/epaProposals');
  return { ...actual, fetchParentEpaState: mocks.fetchState, startEpaLookup: mocks.start };
});

import EpaLookupPanel from './EpaLookupPanel';

const empty = { numbers: ['100-1', '100-1-200'], lookups: [], proposals: [], failures: [] };
const panel = (epaRefusal: string | null = 'CHEMISTRY_FROM_EPA_ONLY: x') => render(
  <MemoryRouter>
    <EpaLookupPanel parentId="par1" profileId="u1" reloadKey="k" epaRefusal={epaRefusal} locked={false} onCommitted={vi.fn()} onLookupRecorded={mocks.recorded} />
  </MemoryRouter>,
);

describe('EpaLookupPanel', () => {
  beforeEach(() => {
    Object.values(mocks).forEach((mock) => mock.mockReset());
    mocks.fetchState.mockResolvedValue(empty);
  });

  it('lists each EPA number on the parent with its own lookup button', async () => {
    panel();
    expect(await screen.findByText('EPA 100-1')).toBeInTheDocument();
    expect(screen.getByText('EPA 100-1-200')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Run lookup' })).toHaveLength(2);
    expect(screen.queryByText(/chemistry can be typed/)).toBeNull();
  });

  it('starts a lookup, lets the server record it, then re-reads the rows', async () => {
    mocks.start.mockResolvedValueOnce({ lookup_id: 'l1', epa_registration: '100-1' });
    mocks.record.mockResolvedValueOnce({ lookup_id: 'l1', outcome: 'proposal', proposal_id: 'p1' });
    panel();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Run lookup' }))[0]);
    await waitFor(() => expect(mocks.record).toHaveBeenCalledWith('l1', expect.any(Function)));
    expect(mocks.start).toHaveBeenCalledWith('par1', '100-1', expect.any(String));
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('success', 'EPA answered for 100-1. Review the proposal.'));
    await waitFor(() => expect(mocks.fetchState.mock.calls.length).toBeGreaterThanOrEqual(2));
    // The chemistry card re-reads its typed-chemistry gate once the lookup is recorded.
    await waitFor(() => expect(mocks.recorded).toHaveBeenCalledTimes(1));
  });

  it('shows a missing registration on its own row without exposing the server code', async () => {
    mocks.start.mockRejectedValueOnce({ code: 'P0001', message: 'EPA_REGISTRATION_MISSING: server detail' });
    panel();
    const [lookup] = await screen.findAllByRole('button', { name: 'Run lookup' });
    fireEvent.click(lookup);
    const failure = await screen.findByRole('alert');
    expect(failure.closest('li')).toHaveTextContent('EPA 100-1');
    expect(failure.closest('li')).not.toHaveTextContent('EPA 100-1-200');
    expect(failure).toHaveTextContent('This EPA registration has not been added. Add it on the registration screen, then try again.');
    expect(failure).not.toHaveTextContent(/EPA_REGISTRATION_MISSING|server detail/);
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it('retries a start whose reply was lost with the same key', async () => {
    mocks.start.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce({ lookup_id: 'l1' });
    mocks.record.mockResolvedValueOnce({ lookup_id: 'l1', outcome: 'failure', reason: 'not_found' });
    panel();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Run lookup' }))[0]);
    expect(await screen.findByRole('alert')).toHaveTextContent('The EPA lookup failed. Try again.');
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Run lookup' })[0]).not.toBeDisabled());
    fireEvent.click(screen.getAllByRole('button', { name: 'Run lookup' })[0]);
    await waitFor(() => expect(mocks.start).toHaveBeenCalledTimes(2));
    expect(mocks.start.mock.calls[1][2]).toBe(mocks.start.mock.calls[0][2]);
    await waitFor(() => expect(mocks.toast).toHaveBeenLastCalledWith('warning', expect.stringContaining('100-1:')));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('trusts the saved proposal when only the lookup reply was lost', async () => {
    mocks.start.mockResolvedValueOnce({ lookup_id: 'l1' });
    mocks.record.mockImplementationOnce(async () => {
      mocks.fetchState.mockResolvedValue({
        ...empty,
        lookups: [{ id: 'l1', epa_registration: '100-1', status: 'recorded' }],
        proposals: [{
          id: 'p1', lookup_id: 'l1', epa_registration: '100-1', status: 'proposed',
          created_at: '2026-01-01T12:00:00Z', items: [],
        }],
      });
      throw new TypeError('Lost lookup reply');
    });
    panel();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Run lookup' }))[0]);

    expect(await screen.findByText(/Proposal waiting/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review proposal' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the refusal beside the EPA number after a newer read removes it', async () => {
    mocks.start.mockImplementationOnce(async () => {
      mocks.fetchState.mockResolvedValue({ ...empty, numbers: ['100-1-200'] });
      throw { code: 'P0001', message: 'EPA_NUMBER_NOT_ON_PARENT: server detail' };
    });
    panel();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Run lookup' }))[0]);

    const unlinked = await screen.findByText('No longer on this product');
    expect(unlinked.closest('li')).toHaveTextContent('EPA 100-1');
    expect(screen.getByRole('alert')).toHaveTextContent('This product or its EPA number changed.');
    expect(screen.getAllByRole('button', { name: 'Run lookup' })).toHaveLength(1);
  });

  it('shows the saved failure after a lookup reply and its number are both gone', async () => {
    mocks.start.mockResolvedValueOnce({ lookup_id: 'l1' });
    mocks.record.mockImplementationOnce(async () => {
      mocks.fetchState.mockResolvedValue({
        ...empty,
        numbers: ['100-1-200'],
        lookups: [{ id: 'l1', epa_registration: '100-1', status: 'recorded' }],
        failures: [{ id: 'f1', lookup_id: 'l1', reason: 'not_found', created_at: '2026-01-01T12:00:00Z' }],
      });
      throw new TypeError('Lost lookup reply');
    });
    panel();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Run lookup' }))[0]);

    const outcome = await screen.findByText(/EPA has no record of this number/);
    expect(outcome.closest('li')).toHaveTextContent('EPA 100-1');
    expect(outcome.closest('li')).toHaveTextContent('No longer on this product');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps a held proposal for a number taken off the product reachable, with Reject but no new lookup', async () => {
    const held = { id: 'p9', lookup_id: 'l9', parent_id: 'par1', epa_registration: '999-9', status: 'held', proposal_version: 2, hold_reason: 'chemistry_changed',
      epa_summary: { productname: 'OLD', manufacturer: 'X', isCancelled: false, base_label_note: false }, items: [] };
    mocks.fetchState.mockResolvedValue({ ...empty, proposals: [held] });
    panel();
    expect(await screen.findByText('EPA 999-9')).toBeInTheDocument();
    expect(screen.getByText('No longer on this product')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Run lookup' })).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Review (on hold)' }));
    expect(await screen.findByRole('button', { name: 'Reject' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Run lookup again' })).toBeNull();
  });

  const pending = { id: 'l1', epa_registration: '100-1', requested_by: 'u1', requested_at: new Date().toISOString(), status: 'pending' };
  const saved = {
    ...empty, lookups: [{ ...pending, status: 'recorded' }],
    failures: [{ lookup_id: 'l1', epa_registration: '100-1', reason: 'upstream_error', created_at: pending.requested_at }],
  };

  it('checks a lost reply and continues only the same pending ID', async () => {
    mocks.start.mockResolvedValue({ lookup_id: 'l1' });
    mocks.record.mockImplementationOnce(() => {
      mocks.fetchState.mockResolvedValue({ ...empty, lookups: [pending] });
      throw new Error('lost');
    }).mockImplementationOnce(() => {
      mocks.fetchState.mockResolvedValue(saved);
      return { lookup_id: 'l1', outcome: 'failure', reason: 'upstream_error' };
    });
    panel();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Run lookup' }))[0]);
    const resume = await screen.findByRole('button', { name: 'Continue lookup' });
    fireEvent.click(resume);
    expect(await screen.findByText(/EPA could not be reached/)).toBeVisible();
    expect(mocks.start).toHaveBeenCalledTimes(1);
    expect(mocks.record).toHaveBeenLastCalledWith('l1', expect.any(Function));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('never replaces a pending lookup from another admin, including in Look up all', async () => {
    mocks.fetchState.mockResolvedValue({ ...empty, lookups: [{ ...pending, requested_by: 'u2' }] });
    panel();
    fireEvent.click(await screen.findByRole('button', { name: 'Look up all' }));
    await waitFor(() => expect(mocks.start).toHaveBeenCalledWith('par1', '100-1-200', expect.any(String)));
    expect(mocks.start).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Continue lookup' })).toBeNull();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it('keeps a refusal over an old result until a newer outcome for that number is visible', async () => {
    mocks.fetchState.mockResolvedValue(saved);
    mocks.start.mockRejectedValue({ code: 'P0001', message: 'EPA_REGISTRATION_MISSING' });
    panel();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Run lookup' }))[0]);
    expect(await screen.findByRole('alert')).toHaveTextContent(/has not been added/);
    const newer = { ...pending, id: 'l2', requested_at: new Date(Date.now() + 1000).toISOString() };
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check status' })).toBeEnabled());
    mocks.fetchState.mockResolvedValue({ ...saved, lookups: [newer, ...saved.lookups] });
    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    await screen.findByRole('button', { name: 'Continue lookup' });
    expect(screen.getByRole('alert')).toHaveTextContent(/has not been added/);
    mocks.fetchState.mockResolvedValue({
      ...saved, lookups: [{ ...newer, status: 'recorded' }, ...saved.lookups],
      failures: [{ ...saved.failures[0], lookup_id: 'l2', reason: 'not_found' }, ...saved.failures],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    await screen.findByText(/EPA has no record of this number/);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(mocks.start).toHaveBeenCalledTimes(1);
  });

  it('keeps the refusal through another start and lost reply until that request has an answer', async () => {
    mocks.start.mockRejectedValueOnce({ code: 'P0001', message: 'EPA_REGISTRATION_MISSING' })
      .mockImplementationOnce(() => {
        mocks.fetchState.mockResolvedValue({ ...empty, lookups: [pending] });
        return { lookup_id: pending.id };
      });
    let loseReply!: () => void;
    mocks.record.mockReturnValueOnce(new Promise((_, reject) => { loseReply = () => reject(new Error('lost')); }));
    panel();
    const [run] = await screen.findAllByRole('button', { name: 'Run lookup' });
    fireEvent.click(run);
    await screen.findByRole('alert');
    await waitFor(() => expect(run).toBeEnabled());
    fireEvent.click(run);
    await waitFor(() => expect(mocks.record).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('alert')).toHaveTextContent(/has not been added/);
    loseReply();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue lookup' })).toBeEnabled());
    expect(screen.getByRole('alert')).toHaveTextContent(/has not been added/);
    mocks.fetchState.mockResolvedValue(saved);
    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    await screen.findByText(/EPA could not be reached/);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('stops a stale Run click when another admin has just started the same number', async () => {
    panel();
    const [run] = await screen.findAllByRole('button', { name: 'Run lookup' });
    mocks.fetchState.mockResolvedValue({ ...empty, lookups: [{ ...pending, requested_by: 'u2' }] });
    fireEvent.click(run);
    expect(await screen.findByText(/Another admin/)).toBeVisible();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it('does not replay a lost start key when explicitly replacing the discovered expired lookup', async () => {
    mocks.start.mockImplementationOnce(() => {
      mocks.fetchState.mockResolvedValue({ ...empty, lookups: [{ ...pending, requested_at: '2020-01-01T00:00:00Z' }] });
      throw new Error('lost');
    }).mockResolvedValueOnce({ lookup_id: 'l2' });
    panel();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Run lookup' }))[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'Replace expired lookup' }));
    await waitFor(() => expect(mocks.record).toHaveBeenCalledWith('l2', expect.any(Function)));
    expect(mocks.start.mock.calls[0][2]).not.toBe(mocks.start.mock.calls[1][2]);
  });

  it('starts nothing when the status check fails', async () => {
    panel();
    const [run] = await screen.findAllByRole('button', { name: 'Run lookup' });
    mocks.fetchState.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(run);
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringMatching(/No lookup started/)));
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it('says chemistry can be typed only when the database gate allows it', async () => {
    panel(null);
    expect(await screen.findByText('EPA has no record of these numbers, so chemistry can be typed.')).toBeInTheDocument();
  });
});
