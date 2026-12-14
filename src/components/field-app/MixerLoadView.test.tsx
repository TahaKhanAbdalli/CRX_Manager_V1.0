import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FieldLoad, MixInput, RecipeLine } from './mixerTabletApi';

const loadRecipe = vi.fn();
vi.mock('./mixerTabletApi', async (importOriginal) => ({ ...(await importOriginal<object>()), loadRecipe: (...args: unknown[]) => loadRecipe(...args) }));
vi.mock('../../lib/db', () => ({ supabase: {}, supabaseUntyped: {}, assertRpcResult: <T,>(data: T) => data }));

import MixerLoadView from './MixerLoadView';

const input: MixInput = {
  product_id: 'p-2', product_name: 'Swapped', rate_per_acre: 1, rate_unit: 'pt/ac', amount: 3, unit: 'pt', source_label: null,
  customer_supplied: false, warehouse: 'Main Warehouse', warehouse_id: 'w-main', originating_job_id: 'job-1', originating_job_chemical_id: 'line-1', substitute_for: 'line-1',
};
const load = {
  load_id: 'abcdef12-0000-0000-0000-000000000000', vehicle_name: 'Rig 1', mixed_by_name: 'Sam', confirmed_at: '2026-12-05T10:00:00Z',
  finished_gallons: 100, water_gallons: 90, carried_in_gallons: 0, leftover_gallons: null, leftover_disposition: 'none', current_revision_id: 'r1',
  requires_review: false, review_flags: [], carried_in_mix: [], vehicle_id: 'v1',
  jobs: [{ job_id: 'job-1', job_number: 'J-1', customer_name: 'Acme', field_names: ['North'] }],
  revisions: [{ revision_id: 'r1', revision_number: 1, kind: 'confirm', reason: null, created_at: '', inputs: [input] }],
} as FieldLoad;
const planLine: RecipeLine = {
  id: 'line-1', job_id: 'job-1', product_id: 'p-1', product_name: 'Herbicide', rate_per_acre: 1, rate_unit: 'pt/ac', unit: 'pt',
  warehouse: 'Main Warehouse', source_label: null, customer_supplied: false, saved_at: null,
};

function open() {
  render(<MixerLoadView load={load} products={[]} warehouses={[{ id: 'w-main', name: 'Main Warehouse' }]} saving={false} onBack={() => {}} onCorrect={() => {}} onLeftover={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: /correct load/i }));
}

describe('MixerLoadView correction plan read', () => {
  beforeEach(() => { loadRecipe.mockReset(); });

  it('keeps Save correction off when the plan read fails with a substitute row, until a retry works (mr-c)', async () => {
    loadRecipe.mockRejectedValueOnce(new Error('timeout')).mockResolvedValue([planLine]);
    open();
    await screen.findByText(/job plan could not be read/i);
    expect(screen.getByRole('button', { name: /save correction/i })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    await waitFor(() => expect(screen.queryByText(/job plan could not be read/i)).toBeNull());
    expect(screen.getByRole('button', { name: /save correction/i })).toBeEnabled();
  });

  it('ignores a plan read from an earlier opening of the correction (mr-b)', async () => {
    const resolvers: ((lines: RecipeLine[]) => void)[] = [];
    loadRecipe.mockImplementation(() => new Promise<RecipeLine[]>((resolve) => { resolvers.push(resolve); }));
    open();
    fireEvent.click(screen.getByRole('button', { name: /cancel correction/i }));
    fireEvent.click(screen.getByRole('button', { name: /correct load/i }));
    expect(resolvers).toHaveLength(2);
    await act(async () => { resolvers[0]([planLine]); });
    // Only the second opening's own read may unlock the rows.
    expect(screen.getByRole('button', { name: /save correction/i })).toBeDisabled();
    await act(async () => { resolvers[1]([planLine]); });
    expect(screen.getByRole('button', { name: /save correction/i })).toBeEnabled();
  });
});
