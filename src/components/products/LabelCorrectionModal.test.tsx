import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());
vi.mock('../../lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/db')>()),
  supabaseUntyped: { rpc },
}));
vi.mock('../ui/Toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
import LabelCorrectionModal from './LabelCorrectionModal';

it.each([true, false])('binds trailing zeros to preview and save with matching eligibility %s', async current => {
  rpc.mockReset();
  const onFinished = vi.fn();
  const row = {
    row_id: 'row', ingredient_id: 'active', name: 'Example active', cas: null, canonical_name: null, is_parent_form: true,
    strength_value: 2.1, strength_unit: 'lb_per_gal', strength_basis: 'active_ingredient', source: 'label', label_decimal_places: null,
  };
  const before = { ingredients: [row], modes_of_action: [], fertilizer: [] };
  const after = { ...before, ingredients: [{ ...row, label_decimal_places: 2, label_precision_current: current }] };
  rpc.mockResolvedValueOnce({ data: {
    parent_id: 'parent', parent_name: 'Example', product_form: 'liquid', chemistry: before, chemistry_version: 1,
    epa_refusal: 'CHEMISTRY_FROM_EPA_ONLY: this product has EPA number(s) 99999-42; its chemistry comes from EPA',
  }, error: null }).mockResolvedValueOnce({
    data: { before, after, refusal: null, preview_fingerprint: 'verified', chemistry_version: 1, sizes: [] }, error: null,
  }).mockResolvedValueOnce({ data: { changed: true }, error: null });

  render(<LabelCorrectionModal parentId="parent" profileId="user" onClose={vi.fn()} onFinished={onFinished} />);
  fireEvent.click(await screen.findByRole('checkbox', { name: /Example active/ }));
  const amount = screen.getByLabelText('Strength on the label');
  expect(amount).toHaveValue('');
  fireEvent.change(screen.getByLabelText(/Label link/), { target: { value: 'https://example.invalid/label' } });
  fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'Rechecked label' } });
  const preview = screen.getByRole('button', { name: 'Preview' });
  const save = screen.getByRole('button', { name: 'Save correction' });
  for (const value of ['', '2.', '2.10000000000']) {
    fireEvent.change(amount, { target: { value } });
    expect(preview).toBeDisabled();
  }
  fireEvent.change(amount, { target: { value: '2.10' } });
  fireEvent.click(preview);
  expect(await screen.findByText(/2\.10 lb\/gal/)).toBeInTheDocument();
  expect(screen.getByText(/2\.10 lb\/gal/)).toHaveTextContent(current ? 'Printed precision verified' : 'Printed precision requires a current label recheck');
  expect(screen.getByText(/^2\.1 lb\/gal/)).toHaveTextContent('Printed precision unverified');
  const corrections = [{ row_id: 'row', ingredient_id: 'active', strength_value: 2.1, printed_strength: '2.10',
    strength_unit: 'lb_per_gal', strength_basis: 'active_ingredient' }];
  expect(rpc).toHaveBeenCalledWith('preview_parent_label_correction', expect.objectContaining({ p_corrections: corrections }));
  expect(save).toBeEnabled();
  fireEvent.change(amount, { target: { value: '2.1' } });
  expect(save).toBeDisabled();
  expect(screen.queryByText(/2\.10 lb\/gal/)).toBeNull();
  fireEvent.change(amount, { target: { value: '2.10' } });
  if (!current) {
    rpc.mockReset().mockRejectedValueOnce(new Error('Cannot verify'));
    fireEvent.click(preview);
    await waitFor(() => expect(preview).toBeEnabled());
    expect(save).toBeDisabled();
    expect(screen.queryByText(/2\.10 lb\/gal/)).toBeNull();
    rpc.mockResolvedValueOnce({
      data: { before, after, refusal: null, preview_fingerprint: 'verified', chemistry_version: 1, sizes: [] }, error: null,
    }).mockResolvedValueOnce({ data: { changed: true }, error: null });
    fireEvent.click(preview);
    await waitFor(() => expect(save).toBeEnabled());
  }
  fireEvent.click(save);
  await waitFor(() => expect(onFinished).toHaveBeenCalledWith('saved'));
  expect(rpc).toHaveBeenCalledWith('correct_parent_chemistry_from_label', expect.objectContaining({
    p_corrections: corrections, p_expected_preview_fingerprint: 'verified', p_idempotency_key: expect.any(String),
  }));
});

it('drops the draft and confirmed preview immediately when the product changes', async () => {
  const row = {
    row_id: 'row', ingredient_id: 'active', name: 'Example active', cas: null, canonical_name: null, is_parent_form: true,
    strength_value: 2.1, strength_unit: 'lb_per_gal', strength_basis: 'active_ingredient', source: 'label',
  };
  const chemistry = { ingredients: [row], modes_of_action: [], fertilizer: [] };
  const product = (id: string) => ({ data: {
    parent_id: id, parent_name: id, product_form: 'liquid', chemistry, chemistry_version: 1,
    epa_refusal: 'CHEMISTRY_FROM_EPA_ONLY: this product has EPA number(s) 99999-42; its chemistry comes from EPA',
  }, error: null });
  const second = Promise.withResolvers<unknown>();
  rpc.mockReset().mockResolvedValueOnce(product('First')).mockResolvedValueOnce({ data: {
    before: chemistry, after: chemistry, refusal: null, preview_fingerprint: 'first', chemistry_version: 1, sizes: [],
  }, error: null }).mockReturnValueOnce(second.promise);
  const form = (id: string) => <LabelCorrectionModal parentId={id} profileId="user" onClose={vi.fn()} onFinished={vi.fn()} />;
  const { rerender } = render(form('First'));
  fireEvent.click(await screen.findByRole('checkbox', { name: /Example active/ }));
  fireEvent.change(screen.getByLabelText('Strength on the label'), { target: { value: '2.10' } });
  fireEvent.change(screen.getByLabelText(/Label link/), { target: { value: 'https://example.invalid/first' } });
  fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'First label' } });
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save correction' })).toBeEnabled());
  rerender(form('Second'));
  expect(screen.queryByRole('button', { name: 'Save correction' })).toBeNull();
  expect(screen.queryByDisplayValue('2.10')).toBeNull();
  second.resolve(product('Second'));
  expect(await screen.findByRole('checkbox', { name: /Example active/ })).not.toBeChecked();
  expect(screen.getByLabelText(/Label link/)).toHaveValue('');
  expect(screen.getByLabelText(/Reason/)).toHaveValue('');
  expect(screen.getByRole('button', { name: 'Save correction' })).toBeDisabled();
  expect(rpc.mock.calls.map(([operation]) => operation)).toEqual([
    'get_parent_chemistry', 'preview_parent_label_correction', 'get_parent_chemistry',
  ]);
});

it('shows the original printed digits and requests rechecking when label evidence has expired', async () => {
  const row = { row_id: 'row', ingredient_id: 'active', name: 'Example active', strength_value: 2.1, strength_unit: 'lb_per_gal',
    strength_basis: 'active_ingredient', source: 'label', label_decimal_places: 2, label_precision_current: false };
  rpc.mockReset().mockResolvedValueOnce({ data: {
    parent_id: 'parent', parent_name: 'Example', product_form: 'liquid', chemistry: { ingredients: [row] }, chemistry_version: 1, epa_refusal: null,
  }, error: null });
  render(<LabelCorrectionModal parentId="parent" profileId="user" onClose={vi.fn()} onFinished={vi.fn()} />);
  expect(await screen.findByText(/2\.10 lb\/gal/)).toHaveTextContent('Recheck the current label');
});
