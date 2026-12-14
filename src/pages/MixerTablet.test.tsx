import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MixableJob, RecipeLine } from '../components/field-app/mixerTabletApi';

const api = vi.hoisted(() => ({
  loadMixableJobs: vi.fn(), loadRecipe: vi.fn(), loadFieldLoad: vi.fn(),
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock('../components/field-app/mixerTabletApi', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadMixableJobs: api.loadMixableJobs,
  loadRecipe: api.loadRecipe,
  loadFieldLoad: api.loadFieldLoad,
  loadRigs: async () => [{ id: 'r1', name: 'Rig 1' }],
  loadWarehouses: async () => [{ id: 'w-main', name: 'Main Warehouse' }],
  loadProducts: async () => [],
  loadMixerNames: async () => ['Sam'],
}));
vi.mock('../components/ui/Toast', () => ({ useToast: () => ({ toast }) }));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ profile: { id: 'u1' } }) }));
vi.mock('../lib/db', () => ({ supabase: {}, supabaseUntyped: {}, assertRpcResult: <T,>(data: T) => data }));

import MixerTablet from './MixerTablet';

const job = (id: string, acres: number): MixableJob => ({
  job_id: id, job_number: id.toUpperCase(), customer_name: 'Acme', field_names: ['North'], rig_id: null, rig_name: null,
  planned_acres: 80, acres_sprayed_to_date: 0, acres_left: acres, latest_mix: [], rig_last_load: null, carried_leftover_gallons: null,
});
const line = (jobId: string): RecipeLine => ({
  id: `line-${jobId}`, job_id: jobId, product_id: 'p-1', product_name: 'Herbicide', rate_per_acre: 1, rate_unit: 'gal/ac', unit: 'gal',
  warehouse: 'Main Warehouse', source_label: null, customer_supplied: false, saved_at: null,
});

async function pickAndMix(ids: string[]) {
  render(<MixerTablet />);
  for (const id of ids) fireEvent.click(await screen.findByLabelText(`Mix for ${id.toUpperCase()}`));
  fireEvent.click(screen.getByRole('button', { name: /mix a load/i }));
}

describe('MixerTablet start of a tank', () => {
  it('a closed job ends the wait even when another job never answers (Luna MED)', async () => {
    api.loadMixableJobs.mockResolvedValue([job('j-1', 40), job('j-2', 40)]);
    api.loadRecipe.mockImplementation(([id]: string[]) => (id === 'j-1' ? new Promise(() => {}) : Promise.reject(new Error('JOB_NOT_MIXABLE: closed'))));
    await pickAndMix(['j-1', 'j-2']);
    await waitFor(() => expect(toast).toHaveBeenCalledWith('error', expect.any(String)));
  });

  beforeEach(() => {
    localStorage.clear();
    toast.mockReset();
    Object.values(api).forEach((fn) => fn.mockReset());
  });

  it('uses the acres read when the tank starts, not the list from earlier (mr-a)', async () => {
    api.loadMixableJobs.mockResolvedValueOnce([job('j-1', 40)]).mockResolvedValue([job('j-1', 25)]);
    api.loadRecipe.mockResolvedValue([line('j-1')]);
    await pickAndMix(['j-1']);
    expect(await screen.findByText(/Plan: 1 gal\/ac × 25 ac = 25 gal/)).toBeTruthy();
  });

  it('stops when a ticked job has closed since the list loaded (mr-a)', async () => {
    api.loadMixableJobs.mockResolvedValueOnce([job('j-1', 40)]).mockResolvedValue([]);
    await pickAndMix(['j-1']);
    await waitFor(() => expect(toast).toHaveBeenCalledWith('error', expect.stringMatching(/no longer open to mix/)));
    expect(api.loadRecipe).not.toHaveBeenCalled();
  });

  it('names a closed job even when another job\'s read failed first (mr-g)', async () => {
    api.loadMixableJobs.mockResolvedValue([job('j-1', 40), job('j-2', 40)]);
    api.loadRecipe.mockImplementation(async ([id]: string[]) => {
      if (id === 'j-1') throw new Error('timeout');
      throw new Error('JOB_NOT_MIXABLE: This job is not an open batch job.');
    });
    await pickAndMix(['j-1', 'j-2']);
    await waitFor(() => expect(toast).toHaveBeenCalledWith('error', expect.any(String)));
    // The closed answer wins, so the list is refreshed (a third read of the list after the mount and the start read).
    await waitFor(() => expect(api.loadMixableJobs.mock.calls.length).toBeGreaterThanOrEqual(3));
  });
});
