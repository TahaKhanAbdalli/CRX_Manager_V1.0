import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

const H = vi.hoisted(() => ({ rpc: vi.fn(), auth: vi.fn(), toast: vi.fn() }));
vi.mock('../../lib/db', async (original) => ({
  ...(await original<typeof import('../../lib/db')>()), supabaseUntyped: { rpc: H.rpc },
}));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: H.auth }));
vi.mock('../ui/Toast', () => ({ useToast: () => ({ toast: H.toast }) }));
import ReferencePanel from './ReferencePanel';

const admin = { role: 'admin', profile: { id: 'admin', is_active: true }, deniedPages: [] };
const size = { parent_id: 'g1', product_id: 's1', parent_name: 'Example generic', product_name: 'Example jug', container_size: 2, container_unit: 'gal' };
const candidates = [size, { ...size, product_id: 's2', container_size: 5 }];
const impact = {
  references: [{ acid_ingredient_id: 'acid', product_id: 's1', picked_parent_id: 'g1', current_parent_id: 'g1', row_version: 4, eligible: true, problem: null }],
  copies: [{ brand_parent_id: 'brand', product_id: 's1', picked_parent_id: 'g1', current_parent_id: 'g1', row_version: 2, eligible: false, problem: 'Strength changed' }],
};
const data = {
  generic_parents: [{ parent_id: 'g1', parent_name: 'Example generic', row_version: 5, enabled: true, is_active: true, impact }],
  references: [{ acid_ingredient_id: 'acid', acid_name: 'Example acid', row_version: 4, product: size, picked_parent_id: 'g1', current_parent_id: 'g1', candidates }],
  copies: [{ brand_parent_id: 'brand', parent_name: 'Example brand', row_version: 2, product: size, picked_parent_id: 'g1', current_parent_id: 'g1', mode: 'selected', is_active: true, candidates }],
};
const choose = (name: string, value: string) => {
  const control = screen.getAllByLabelText(name)[0];
  if (control.tagName === 'BUTTON') {
    fireEvent.click(control);
    const item = document.querySelector(`[data-key="${CSS.escape(value)}"]`) ?? screen.queryByRole('option', { name: value });
    if (!item) throw new Error(`Dropdown option not found for ${value}`);
    fireEvent.click(item);
  }
  else fireEvent.change(control, { target: { value } });
};
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const reads = () => H.rpc.mock.calls.filter(([op]) => op === 'list_cmp_reference_generics');
const writes = () => H.rpc.mock.calls.filter(([op]) => op.startsWith('set_cmp_'));
const saved = { data: { success: true }, error: null };

beforeEach(() => {
  vi.resetAllMocks();
  H.auth.mockReturnValue(admin);
  H.rpc.mockImplementation(async op => op === 'list_cmp_reference_generics' ? { data, error: null } : saved);
});

it.each([true, false])('previews and binds affected picks for generic status %s', async enabled => {
  H.rpc.mockResolvedValueOnce({ data: { ...data, generic_parents: [{ ...data.generic_parents[0], enabled }] } });
  const refresh = vi.fn();
  render(<ReferencePanel onSaved={refresh} />);
  await screen.findByLabelText('Reviewed generics');
  choose('Reviewed generics', 'g1');
  click(enabled ? 'Review withdrawal' : 'Review confirmation');
  expect(screen.getByText(enabled ? /Will be unavailable/ : /Will be available/)).toHaveTextContent('Example acid');
  expect(screen.getByText(/Strength changed/)).toHaveTextContent('Example brand');
  expect(writes()).toHaveLength(0);
  click('Save for everyone');
  await waitFor(() => expect(reads()).toHaveLength(2));
  expect(refresh).toHaveBeenCalledOnce();
  expect(writes()).toEqual([['set_cmp_generic_parent', {
    p_parent_id: 'g1', p_enabled: !enabled, p_expected_row_version: 5, p_expected_impact: impact, p_idempotency_key: expect.any(String),
  }]]);
});

it.each(['s2', 'clear', 'automatic', 'suppressed', 'selected'])('sends only the reviewed size and mode for %s', async value => {
  const copy = value !== 's2' && value !== 'clear';
  render(<ReferencePanel onSaved={vi.fn()} />);
  await screen.findByLabelText('Chemical');
  choose(copy ? 'Brand' : 'Chemical', copy ? 'brand' : 'acid');
  choose(copy ? 'Generic copy' : 'Reference size', value === 'selected' ? 's2' : value);
  click(copy ? 'Review copy' : 'Review reference');
  click('Save for everyone');
  await waitFor(() => expect(reads()).toHaveLength(2));
  const selected = value === 'selected' || value === 's2';
  expect(writes()).toEqual([[copy ? 'set_cmp_copy' : 'set_cmp_reference_generic', {
    ...(copy ? { p_brand_parent_id: 'brand', p_mode: value } : { p_acid_ingredient_id: 'acid' }),
    p_product_id: selected ? 's2' : null, p_expected_parent_id: selected ? 'g1' : null,
    p_expected_row_version: copy ? 2 : 4, p_idempotency_key: expect.any(String),
  }]]);
});

it('distinguishes duplicate family, chemical, and size labels in choices and confirmation', async () => {
  const duplicateSize = { ...size, product_id: 's2', product_name: 'Example  jug' };
  const duplicateData = { data: {
    generic_parents: [...data.generic_parents, { ...data.generic_parents[0], parent_id: 'g2', parent_name: 'Example  generic' }],
    references: [...data.references, { ...data.references[0], acid_ingredient_id: 'acid-2', acid_name: 'Example  acid', candidates: [size, duplicateSize] }],
    copies: [...data.copies, { ...data.copies[0], brand_parent_id: 'brand-2', parent_name: 'Example  brand' }],
  } };
  H.rpc.mockResolvedValueOnce(duplicateData);
  render(<ReferencePanel onSaved={vi.fn()} />);
  await screen.findByLabelText('Reviewed generics');
  choose('Reviewed generics', 'g2');
  expect(screen.getAllByText(/Family ID g2 · Example/).length).toBeGreaterThan(0);
  choose('Chemical', 'acid-2');
  expect(screen.getAllByText(/Product ID s1.*Picked family ID g1/).length).toBeGreaterThan(0);
  choose('Reference size', 's2');
  click('Review reference');
  expect(screen.getByRole('alertdialog')).toHaveTextContent('Change the reference for ID acid-2 · Example acid?');
  expect(screen.getByRole('alertdialog')).toHaveTextContent('Current choice · Product ID s1');
  expect(screen.getByRole('alertdialog')).toHaveTextContent('Picked family ID g1 · Example generic');
  expect(screen.getByRole('alertdialog')).toHaveTextContent('New choice · Product ID s2');
  expect(screen.getByRole('alertdialog')).toHaveTextContent('Picked family ID g1 · Example generic');
});

it('shows full family, chemical, and product IDs in wrapping option descriptions', async () => {
  const familyId = '11111111-1111-4111-8111-111111111111';
  const acidId = '22222222-2222-4222-8222-222222222222';
  const productId = '33333333-3333-4333-8333-333333333333';
  const longSize = { ...size, parent_id: familyId, parent_name: 'Long family', product_id: productId, product_name: 'Long product' };
  const longData = { data: {
    generic_parents: [{ ...data.generic_parents[0], parent_id: familyId, parent_name: 'Long family' }],
    references: [{ ...data.references[0], acid_ingredient_id: acidId, acid_name: 'Long chemical', product: longSize,
      picked_parent_id: familyId, current_parent_id: familyId, candidates: [longSize] }],
    copies: [],
  } };
  H.rpc.mockResolvedValueOnce(longData);
  render(<ReferencePanel onSaved={vi.fn()} />);
  await screen.findByLabelText('Reviewed generics');

  fireEvent.click(screen.getAllByLabelText('Reviewed generics')[0]);
  expect(screen.getByText(`Family ID ${familyId} · Long family`)).toBeVisible();
  choose('Reviewed generics', familyId);
  expect(screen.getByText(`Family ID ${familyId} · Long family · active`)).toHaveClass('break-all');

  fireEvent.click(screen.getByLabelText('Chemical'));
  expect(screen.getByText(`Chemical ID ${acidId} · Long chemical`)).toBeVisible();
  choose('Chemical', acidId);
  fireEvent.click(screen.getByLabelText('Reference size'));
  expect(screen.getByText(`Product ID ${productId} · Family ID ${familyId} · Long family`)).toBeVisible();
  choose('Reference size', productId);
  expect(screen.getAllByText(new RegExp(`Product ID ${productId}.*Current family ID ${familyId}`))
    .some(element => element.classList.contains('break-all'))).toBe(true);
});

it('shows moved product family identity in the reference confirmation', async () => {
  const moved = { ...size, parent_id: 'g2', parent_name: 'Example generic' };
  const movedChoices = { data: {
    ...data,
    generic_parents: [...data.generic_parents, { ...data.generic_parents[0], parent_id: 'g2' }],
    references: [{ ...data.references[0], current_parent_id: 'g2', candidates: [moved] }],
  } };
  H.rpc.mockResolvedValueOnce(movedChoices);
  render(<ReferencePanel onSaved={vi.fn()} />);
  await screen.findByLabelText('Chemical');
  choose('Chemical', 'acid');
  choose('Reference size', 's1');
  click('Review reference');
  expect(screen.getByRole('alertdialog')).toHaveTextContent('Current choice · Product ID s1');
  expect(screen.getByRole('alertdialog')).toHaveTextContent('Current family ID g2 · Example generic');
  expect(screen.getByRole('alertdialog')).toHaveTextContent('New choice · Product ID s1');
  expect(screen.getByRole('alertdialog')).toHaveTextContent('Picked family ID g2 · Example generic');
  expect(screen.getByRole('alertdialog')).toHaveTextContent('Family changes · Saved family ID g1 · Current family ID g2 → Proposed family ID g2');
});

const movedIneligible = {
  generic_parents: [
    { ...data.generic_parents[0], enabled: true, impact: { ...impact,
      references: [{ ...impact.references[0], current_parent_id: 'g2', eligible: false, problem: 'Current product is not eligible' }],
      copies: [{ ...impact.copies[0], current_parent_id: 'g2', eligible: false, problem: 'Current copy is not eligible' }],
    } },
    { ...data.generic_parents[0], parent_id: 'g2', parent_name: 'Current generic' },
  ],
  references: [{ ...data.references[0], picked_parent_id: 'g1', current_parent_id: 'g2', problem: 'Current product is not eligible', candidates: [] }],
  copies: [{ ...data.copies[0], picked_parent_id: 'g1', current_parent_id: 'g2', candidates: [] }],
};

it('shows picked and current family IDs in a withdrawal impact for a moved ineligible product', async () => {
  H.rpc.mockResolvedValueOnce({ data: movedIneligible });
  render(<ReferencePanel onSaved={vi.fn()} />);
  await screen.findByLabelText('Reviewed generics');
  choose('Reviewed generics', 'g1');
  click('Review withdrawal');
  const dialog = screen.getByRole('alertdialog');
  expect(dialog).toHaveTextContent('Product ID s1');
  expect(dialog).toHaveTextContent('Picked family ID g1 · Example generic');
  expect(dialog).toHaveTextContent('Current family ID g2 · Current generic');
  expect(dialog).toHaveTextContent('Current product is not eligible');
  expect(dialog).toHaveTextContent('Copy for ID brand · Example brand');
  expect(dialog).toHaveTextContent('Current copy is not eligible');
});

it('shows the saved and current family IDs when clearing a moved ineligible reference', async () => {
  H.rpc.mockResolvedValueOnce({ data: movedIneligible });
  render(<ReferencePanel onSaved={vi.fn()} />);
  await screen.findByLabelText('Chemical');
  choose('Chemical', 'acid');
  choose('Reference size', 'clear');
  click('Review reference');
  const dialog = screen.getByRole('alertdialog');
  expect(dialog).toHaveTextContent('Current choice · Product ID s1');
  expect(dialog).toHaveTextContent('Picked family ID g1 · Example generic');
  expect(dialog).toHaveTextContent('Current family ID g2 · Current generic');
  expect(dialog).toHaveTextContent('Family changes · Saved family ID g1 · Current family ID g2 → Proposed family ID none');
});

it('shows moved copy family history when clearing an ineligible selected copy', async () => {
  H.rpc.mockResolvedValueOnce({ data: movedIneligible });
  render(<ReferencePanel onSaved={vi.fn()} />);
  await screen.findByLabelText('Brand');
  choose('Brand', 'brand');
  choose('Generic copy', 'automatic');
  click('Review copy');
  const dialog = screen.getByRole('alertdialog');
  expect(dialog).toHaveTextContent('Current choice · Product ID s1');
  expect(dialog).toHaveTextContent('Picked family ID g1 · Example generic');
  expect(dialog).toHaveTextContent('Current family ID g2 · Current generic');
  expect(dialog).toHaveTextContent('New choice · Automatic matching');
  expect(dialog).toHaveTextContent('Family changes · Saved family ID g1 · Current family ID g2 → Proposed family ID none');
});

it('keeps withdrawal available but suppresses confirmation for an inactive family', async () => {
  const inactive = { data: { ...data, generic_parents: [{ ...data.generic_parents[0], enabled: true, is_active: false }] } };
  H.rpc.mockResolvedValueOnce(inactive);
  render(<ReferencePanel onSaved={vi.fn()} />);
  await screen.findByLabelText('Reviewed generics');
  choose('Reviewed generics', 'g1');
  expect(screen.getByLabelText('Reviewed generics')).toHaveTextContent('Example generic · Confirmed · Inactive');
  expect(screen.getByText('Family ID g1 · Example generic · inactive')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Review withdrawal' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Review confirmation' })).toBeNull();
});

it('explains that an inactive unconfirmed family cannot be confirmed', async () => {
  const inactive = { data: { ...data, generic_parents: [{ ...data.generic_parents[0], enabled: false, is_active: false }] } };
  H.rpc.mockResolvedValueOnce(inactive);
  render(<ReferencePanel onSaved={vi.fn()} />);
  await screen.findByLabelText('Reviewed generics');
  choose('Reviewed generics', 'g1');
  await screen.findByText('This family is inactive and cannot be confirmed as a generic.');
  expect(screen.queryByRole('button', { name: 'Review confirmation' })).toBeNull();
});

it('allows restoring automatic matching but not suppressing an inactive brand copy', async () => {
  const inactiveBrand = { data: { ...data, copies: [{ ...data.copies[0], product: null, picked_parent_id: null,
    current_parent_id: null, candidates: [], is_active: false, mode: 'suppressed' as const }] } };
  H.rpc.mockResolvedValueOnce(inactiveBrand);
  render(<ReferencePanel onSaved={vi.fn()} />);
  await screen.findByLabelText('Brand');
  choose('Brand', 'brand');
  expect(screen.getAllByText(/Brand family ID brand · Example brand · inactive/).length).toBeGreaterThan(0);
  fireEvent.click(screen.getByLabelText('Generic copy'));
  const automatic = screen.getByRole('option', { name: 'Automatic matching' });
  expect(automatic).toBeInTheDocument();
  expect(screen.queryByRole('option', { name: 'Show no copy' })).toBeNull();
  fireEvent.click(automatic);
  click('Review copy');
  expect(screen.getByRole('alertdialog')).toHaveTextContent('Change the copy for ID brand · Example brand?');
  expect(screen.getByRole('alertdialog')).toHaveTextContent('New choice · Automatic matching');
});

it('locks the intent across double-click and a lost reply, retries the same key and reloads', async () => {
  render(<ReferencePanel onSaved={vi.fn()} />);
  await screen.findByLabelText('Chemical');
  choose('Chemical', 'acid');
  choose('Reference size', 's2');
  click('Review reference');
  const pending = Promise.withResolvers<unknown>();
  H.rpc.mockReturnValueOnce(pending.promise);
  const save = screen.getByRole('button', { name: 'Save for everyone' });
  fireEvent.click(save);
  fireEvent.click(save);
  expect(writes()).toHaveLength(1);
  await act(async () => pending.resolve({ data: null, error: { message: 'Network lost' } }));
  click('Retry same save');
  await waitFor(() => expect(reads()).toHaveLength(2));
  expect(writes()).toHaveLength(2);
  expect(writes()[0]).toEqual(writes()[1]);
});

it('discards stale impact and reloads before allowing another save', async () => {
  render(<ReferencePanel onSaved={vi.fn()} />);
  await screen.findByLabelText('Reviewed generics');
  choose('Reviewed generics', 'g1');
  click('Review withdrawal');
  H.rpc.mockResolvedValueOnce({ error: { code: 'P0001', message: 'CMP_IMPACT_CHANGED: Reload' } });
  click('Save for everyone');
  await waitFor(() => expect(reads()).toHaveLength(2));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(H.toast).toHaveBeenCalledWith('error', expect.stringContaining('Review the latest'));
});

it('does not classify a different error sharing a stale-code prefix as stale', async () => {
  render(<ReferencePanel onSaved={vi.fn()} />);
  await screen.findByLabelText('Chemical');
  choose('Chemical', 'acid');
  choose('Reference size', 's2');
  click('Review reference');
  H.rpc.mockResolvedValueOnce({ error: { code: 'P0001', message: 'CMP_STALEISH: unrelated refusal' } });
  click('Save for everyone');
  await waitFor(() => expect(H.toast).toHaveBeenCalledWith('error', 'The change was refused. Check access and the latest eligible sizes.'));
});

it('allows read retries and ignores a late save after the role changes', async () => {
  H.rpc.mockResolvedValueOnce({ data: null });
  const refresh = vi.fn();
  const { rerender } = render(<ReferencePanel onSaved={refresh} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Retry reference choices' }));
  await screen.findByLabelText('Reviewed generics');
  refresh.mockClear();
  choose('Reviewed generics', 'g1');
  click('Review withdrawal');
  const pending = Promise.withResolvers<unknown>();
  H.rpc.mockReturnValueOnce(pending.promise);
  click('Save for everyone');
  H.auth.mockReturnValue({ ...admin, role: 'sales_rep' });
  rerender(<ReferencePanel onSaved={refresh} />);
  await act(async () => pending.resolve(saved));
  expect(screen.queryByLabelText('Reviewed generics')).toBeNull();
  expect(refresh).not.toHaveBeenCalled();
  expect(H.toast).not.toHaveBeenCalled();
  expect(reads()).toHaveLength(2);
});
