import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const rpc = vi.fn();
vi.mock('../../lib/db', () => ({
  supabase: {},
  supabaseUntyped: { rpc: (...args: unknown[]) => rpc(...args) },
  assertRpcResult: <T,>(data: T) => data,
}));

import MixerRecipe from './MixerRecipe';
import { loadRecipe, type MixableJob, type RecipeLine } from './mixerTabletApi';

const job = (patch: Partial<MixableJob> = {}): MixableJob => ({
  job_id: 'job-1', job_number: 'J-100', customer_name: 'Acme Farms', field_names: ['North'], rig_id: null, rig_name: null,
  planned_acres: 80, acres_sprayed_to_date: 40, acres_left: 40, latest_mix: [], rig_last_load: null, carried_leftover_gallons: null, ...patch,
});
const line = (patch: Partial<RecipeLine> = {}): RecipeLine => ({
  id: 'line-1', job_id: 'job-1', product_id: 'p-1', product_name: 'Herbicide', rate_per_acre: 32, rate_unit: 'fl oz/ac', unit: null,
  warehouse: 'East Shed', source_label: null, customer_supplied: false, saved_at: null, ...patch,
});

describe('loadRecipe', () => {
  it('reads each job through get_mixable_job_recipe and keeps the line id the load confirms against', async () => {
    rpc.mockReset().mockResolvedValue({ data: [{
      job_chemical_id: 'line-9', job_id: 'job-1', product_id: 'p-1', product_name: null, rate_per_acre: 2, rate_unit: 'pt/ac',
      unit: 'pt', diluent_rate: 15, sort_order: 0, warehouse: 'Main Warehouse', source_vendor_id: null, source_label: null, customer_supplied: null,
    }], error: null });
    const lines = await loadRecipe(['job-1', 'job-1']);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('get_mixable_job_recipe', { p_job_id: 'job-1' });
    expect(lines).toEqual([expect.objectContaining({ id: 'line-9', product_name: 'Product', customer_supplied: false })]);
    expect(lines[0]).not.toHaveProperty('diluent_rate');
  });

  it('passes on a refusal so the tablet can say it plainly', async () => {
    rpc.mockReset().mockResolvedValue({ data: null, error: { message: 'JOB_NOT_MIXABLE: This job is not an open batch job.' } });
    await expect(loadRecipe(['job-1'])).rejects.toMatchObject({ message: expect.stringContaining('JOB_NOT_MIXABLE') });
  });
});

describe('MixerRecipe', () => {
  it('shows rate, total for the acres left and source per planned product, and no water rate (Sol r1 HIGH)', () => {
    render(<MixerRecipe jobs={[job()]} recipe={[line(), line({ id: 'line-2', product_name: 'Their Fungicide', customer_supplied: true, source_label: '(customer)' })]} />);
    expect(screen.getByRole('heading', { name: 'J-100 · Acme Farms' })).toBeInTheDocument();
    expect(screen.getByText('40 ac left')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/water/i);
    expect(screen.getAllByText(/1280 fl oz for 40 ac/)).toHaveLength(2);
    expect(screen.getByText('CRX stock · East Shed')).toBeInTheDocument();
    expect(screen.getByText('Customer supplies it')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/\$|price|cost/i);
  });

  it('never shows a rate without its unit', () => {
    render(<MixerRecipe jobs={[job()]} recipe={[line({ rate_per_acre: 100, rate_unit: null })]} />);
    expect(screen.getByText('100 (unit not set: ask the office)')).toBeInTheDocument();
  });

  it('labels a bare office unit as per acre (Sol r1 LOW)', () => {
    render(<MixerRecipe jobs={[job()]} recipe={[line({ rate_per_acre: 0.25, rate_unit: 'Gal' })]} />);
    expect(screen.getByText(/0\.25 Gal\/ac/)).toBeInTheDocument();
    expect(screen.getByText(/10 Gal for 40 ac/)).toBeInTheDocument();
  });

  it('says the recipe could not load and where the rows came from', () => {
    render(<MixerRecipe jobs={[job()]} recipe={null} />);
    expect(screen.getByRole('status')).toHaveTextContent('The job recipe could not be loaded. The products below come from the last tank.');
  });

  it('says the rows follow the last tank when the job has one', () => {
    const last = { load_id: 'l', revisions: [] } as unknown as MixableJob['rig_last_load'];
    render(<MixerRecipe jobs={[job({ rig_last_load: last })]} recipe={[line()]} />);
    expect(screen.getByText(/the products below start from the last tank, which may use a substitute/)).toBeInTheDocument();
  });

  it('says so when a ticked job has no planned products', () => {
    render(<MixerRecipe jobs={[job()]} recipe={[]} />);
    expect(screen.getByText(/No products planned on this job/)).toBeInTheDocument();
  });
});
