import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

const H = vi.hoisted(() => ({ rpc: vi.fn(), auth: vi.fn(), toast: vi.fn(), session: vi.fn() }));
vi.mock('../lib/db', async (original) => ({
  ...(await original<typeof import('../lib/db')>()), supabaseUntyped: { rpc: H.rpc }, supabase: { auth: { onAuthStateChange: H.session } },
}));
vi.mock('../contexts/AuthContext', () => ({ useAuth: H.auth }));
vi.mock('../components/ui/Toast', () => ({ useToast: () => ({ toast: H.toast }) }));
import BrandVsGeneric from './BrandVsGeneric';
import type { CmpComparison } from '../types';

const admin = { reloadProfile: async () => true, profile: { id: 'user', is_active: true }, role: 'admin', deniedPages: [],
  session: { user: { id: 'user', last_sign_in_at: 'a' }, expires_at: 1 } };
const categories = ['Examples'];
const chemicals = [{ id: 'acid', name: 'Example chemical' }];
const groups = ['HRAC 4'];
const size = { product_id: 'generic', product_name: 'Example generic', parent_id: 'generic-parent', parent_name: 'Example generic', unit: 'Gal', container_size: null, container_unit: null };
const brand = { parent_id: 'parent', parent_name: 'Alpha', category: 'Examples', groups, chemicals, can_build: true };
const picker = { data: {
  brands: [{ ...brand, sizes: [{ product_id: 's1' }, { product_id: 's2' }] }], categories, groups, chemicals,
  generics: [{ acid_ingredient_id: 'acid', product: size }],
} };
const ratio = (n: number) => ({ numerator: String(n), denominator: '1' });
function comparison(cents = 1301, unit = 'pt', is_admin = true): { data: CmpComparison } {
  const rows = ['s1', 's2', 's3'].map((id, i) => ({
    ...brand, parent_id: i < 2 ? brand.parent_id : 'other', product_id: id, product_name: 'Package ' + id,
    approved_rate: { value: '4', unit, basis: 'per_acre' }, problems: [], warnings: [],
    components: [{ acid_name: 'Example chemical', acid_ingredient_id: 'acid', forms: ['Example acid'], product: size }],
    brand: { price_per_acre: ratio(cents + i), ...(is_admin ? { cost_per_acre: ratio(456) } : {}) },
    copy_candidates: [], copy_status: 'none', copy_problem: null, build: null, copy: null,
  }));
  return { data: { rows, is_admin, unknown_parent_ids: [], duplicate_parent_ids: [], unknown_category: null, dropped_rate_parent_ids: [] } as unknown as CmpComparison };
}
const compareCalls = () => H.rpc.mock.calls.filter(([op]) => op === 'get_brand_vs_generic');
const chooseControl = (control: HTMLElement, value: string) => {
  fireEvent.click(control);
  const item = document.querySelector(`[data-key="${CSS.escape(value)}"]`) ?? screen.queryByRole('option', { name: value || 'All groups' });
  if (!item) throw new Error(`Dropdown option not found for ${value}`);
  fireEvent.click(item);
};
const choose = (label: string, value: string) => {
  const control = screen.getAllByLabelText(label)[0];
  if (control.tagName === 'BUTTON') {
    chooseControl(control, value);
  } else fireEvent.change(control, { target: { value } });
};
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const prices = () => screen.queryAllByText(/selling price\/acre/);
const rate = () => screen.getAllByLabelText(/rate \(pt\/acre\)/i)[0];
async function load() {
  const view = render(<BrandVsGeneric />);
  await waitFor(() => expect(screen.getByLabelText('Or compare a category')).toBeInTheDocument());
  choose('Or compare a category', 'Examples');
  await screen.findByText(/\$13\.01/);
  return view;
}

beforeEach(() => {
  vi.resetAllMocks();
  H.auth.mockReturnValue(admin);
  H.session.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } });
  H.rpc.mockImplementation(async name => name === 'list_cmp_options' ? picker : comparison());
});

it('ignores late tiers, reports a failed comparison, and retries without displaying the previous result', async () => {
  await load();
  const slow = Promise.withResolvers<unknown>();
  H.rpc.mockReturnValueOnce(slow.promise);
  choose('Selling tier', '2');
  expect(prices()).toHaveLength(0);
  await waitFor(() => expect(compareCalls()).toHaveLength(2));
  H.rpc.mockResolvedValueOnce(comparison(1901));
  choose('Selling tier', '3');
  await screen.findByText(/\$19\.01/);
  await act(async () => slow.resolve(comparison(1601)));
  expect(screen.queryByText(/\$16\.01/)).toBeNull();
  H.rpc.mockRejectedValueOnce(new Error('Network error'));
  choose('Selling tier', '1');
  expect(prices()).toHaveLength(0);
  await screen.findByText(/Comparison unavailable/);
  expect(prices()).toHaveLength(0);
  click('Try again');
  await screen.findByText(/\$13\.01/);
});

it('keeps invalid drafts local to all sizes of one parent and sends only valid edits on refresh', async () => {
  await load();
  fireEvent.change(rate(), { target: { value: '1.' } });
  expect(screen.getAllByText(/Comparison rate required/)).toHaveLength(2);
  expect(screen.queryByText(/\$13\.01/)).toBeNull();
  expect(screen.getByText(/\$13\.03/)).toBeInTheDocument();
  expect(compareCalls()).toHaveLength(1);
  fireEvent.change(rate(), { target: { value: '6.50' } });
  const swap = screen.getAllByLabelText('Example chemical · try a generic')[1];
  chooseControl(swap, 'generic');
  await screen.findByText(/\$13\.01/);
  click('Refresh');
  expect(prices()).toHaveLength(0);
  await screen.findByText(/\$13\.01/);
  expect(rate()).toHaveValue('6.50');
  expect(compareCalls().at(-1)?.[1]).toEqual({
    p_parent_ids: [], p_category: 'Examples', p_tier: 1, p_rates: [{ parent_id: 'parent', unit: 'pt', rate: '6.50' }],
    p_swaps: [{ brand_product_id: 's2', acid_ingredient_id: 'acid', product_id: 'generic' }],
  });
  expect(H.rpc.mock.calls.every(([name]) => ['list_cmp_options', 'get_brand_vs_generic'].includes(name))).toBe(true);
  H.rpc.mockImplementation(async name => name === 'list_cmp_options' ? picker : comparison(1701, 'gal'));
  choose('Selling tier', '3');
  await screen.findByText(/\$17\.01/);
  expect(H.toast).toHaveBeenCalledWith('warning', expect.stringContaining('reset'));
  expect(screen.getAllByLabelText('Rate (gal/acre)')[0]).toHaveValue('4');
  expect(compareCalls().at(-1)?.[1].p_rates).toEqual([]);
});

it('keeps the rate draft editable while ordinary tier repricing is pending', async () => {
  await load();
  const lateTier = Promise.withResolvers<unknown>();
  H.rpc.mockReturnValueOnce(lateTier.promise);
  choose('Selling tier', '2');
  await waitFor(() => expect(compareCalls()).toHaveLength(2));
  const editor = rate();
  fireEvent.change(editor, { target: { value: '5.5' } });
  expect(editor).toHaveValue('5.5');
  await screen.findByText(/\$13\.01/);
  expect(compareCalls().at(-1)?.[1]).toMatchObject({ p_tier: 2, p_rates: [{ parent_id: 'parent', unit: 'pt', rate: '5.5' }] });
  await act(async () => lateTier.resolve(comparison(1901)));
  expect(editor).toHaveValue('5.5');
  expect(screen.queryByText(/\$19\.01/)).toBeNull();
});

it('clears admin figures and scenarios across sign-out, a same-user login and a switch to sales rep', async () => {
  const view = await load();
  expect(screen.getAllByText(/catalog cost/)).toHaveLength(3);
  fireEvent.change(rate(), { target: { value: '7' } });
  H.auth.mockReturnValue({ ...admin, session: null });
  view.rerender(<BrandVsGeneric />);
  expect(screen.queryByRole('article')).toBeNull();
  H.auth.mockReturnValue({ ...admin, session: { user: { id: 'user', last_sign_in_at: 'b' } } });
  view.rerender(<BrandVsGeneric />);
  expect(await screen.findByLabelText('Or compare a category')).toHaveTextContent('Choose a category');
  expect(screen.queryByText(/Unsaved what-ifs/)).toBeNull();
  H.auth.mockReturnValue({ ...admin, role: 'sales_rep' });
  H.rpc.mockImplementation(async name => name === 'list_cmp_options' ? picker : comparison(1301, 'pt', false));
  view.rerender(<BrandVsGeneric />);
  await screen.findByLabelText('Or compare a category');
  choose('Or compare a category', 'Examples');
  await screen.findByText(/\$13\.01/);
  expect(screen.queryByText(/cost|profit|margin|Reference generics/i)).toBeNull();
  H.auth.mockReturnValue({ ...admin, deniedPages: ['brand-vs-generic'] });
  view.rerender(<BrandVsGeneric />);
  expect(prices()).toHaveLength(0);
});

it('never displays internal tier price dates to sales reps', async () => {
  H.auth.mockReturnValue({ ...admin, role: 'sales_rep' });
  const data = comparison(1301, 'pt', false).data as unknown as CmpComparison;
  const row = data.rows[0];
  row.components[0].price_date = '2026-12-12';
  row.copy = { product: size, price_per_acre: ratio(900), price_per_equivalent_unit: null, price_reason: null,
    price_date: '2026-12-12', savings: ratio(401), savings_percent: ratio(30) };
  H.rpc.mockImplementation(async name => name === 'list_cmp_options' ? picker : { data });
  await load();
  expect(screen.queryByText(/Tier price/)).toBeNull();
  expect(screen.queryByText('2026-12-12')).toBeNull();
});

it('shows stable IDs for similar valid product and chemical names without rewriting warning text', async () => {
  const data = comparison().data as unknown as CmpComparison;
  const sameName = { ...size, parent_name: 'Field Mix', product_name: 'Prime X', container_size: 1, container_unit: 'gal' };
  const other = { ...sameName, product_id: 'other-size', product_name: 'Prime  X' };
  data.rows[0].copy_status = 'ambiguous';
  data.rows[0].copy_candidates = [sameName, other];
  data.rows[0].warnings = ['Example chemical needs a label review'];
  const duplicateOptions = { ...picker.data, chemicals: [...chemicals, { id: 'acid-2', name: 'Example  chemical' }] };
  H.rpc.mockImplementation(async name => name === 'list_cmp_options' ? { data: duplicateOptions } : { data });
  await load();
  expect(screen.getByText(/Product ID generic · Family ID generic-parent · 1 gal · Field Mix · Prime X/)).toBeInTheDocument();
  expect(screen.getByText(/Product ID other-size · Family ID generic-parent · 1 gal · Field Mix · Prime X/)).toBeInTheDocument();
  expect(screen.getByText(/Chemical identities in this row · ID acid · Example chemical/)).toBeInTheDocument();
  expect(screen.getByText('Example chemical needs a label review')).toBeInTheDocument();
});

it('hides the previous comparison warning while a new generic is being priced', async () => {
  const initial = comparison().data as unknown as CmpComparison;
  initial.rows[0].warnings = ['Form differs: previous generic'];
  const next = comparison().data as unknown as CmpComparison;
  H.rpc.mockResolvedValueOnce(picker).mockResolvedValueOnce({ data: initial });
  await load();
  expect(screen.getByText(/Form differs: previous generic/)).toBeInTheDocument();
  const pending = Promise.withResolvers<unknown>();
  H.rpc.mockReturnValueOnce(pending.promise);
  chooseControl(screen.getAllByLabelText('Example chemical · try a generic')[0], 'generic');
  await waitFor(() => expect(compareCalls()).toHaveLength(2));
  expect(screen.queryByText(/Form differs: previous generic/)).toBeNull();
  expect(screen.getAllByText('Previous label warnings are being rechecked.')).toHaveLength(3);
  await act(async () => pending.resolve({ data: next }));
  expect(screen.queryByText(/Form differs: previous generic/)).toBeNull();
});

it('ranks the whole selection before paging and combines local filters without fetching', async () => {
  const many = comparison();
  const seed = many.data.rows[0];
  many.data.rows = Array.from({ length: 12 }, (_, i) => ({
    ...seed, product_name: 'Package ' + i, product_id: String(i), groups: i % 2 ? groups : [],
    brand: { ...seed.brand, price_per_acre: ratio(1500 - i) },
  }));
  H.rpc.mockImplementation(async name => name === 'list_cmp_options' ? picker : many);
  render(<BrandVsGeneric />);
  await screen.findByLabelText('Or compare a category');
  choose('Or compare a category', 'Examples');
  await screen.findByText(/10 shown · 12 matching/);
  choose('Sort by', 'brand_price');
  choose('Per page', '5');
  expect(within(screen.getAllByRole('article')[0]).getByText('Product ID 11 · Package 11')).toBeInTheDocument();
  choose('Mode of action', 'HRAC 4');
  choose('Filter results', 'chemical');
  expect(screen.getByText(/5 shown · 6 matching · 12 total/)).toBeInTheDocument();
  click('Next');
  expect(screen.getByText(/1 shown · 6 matching/)).toBeInTheDocument();
  expect(compareCalls()).toHaveLength(1);
  click('Clear selection');
  expect(screen.queryByRole('article')).toBeNull();
});

it('keeps the rate editor mounted across a page boundary until blur', async () => {
  const initial = comparison().data.rows[0];
  const rows = Array.from({ length: 6 }, (_, i) => ({
    ...initial, product_id: 'size' + i, parent_id: 'parent' + i, product_name: 'Size ' + i,
    build: { savings: ratio(600 - i * 100) },
  }));
  const choices = { data: { ...picker.data, brands: rows.map(r => ({ ...r, sizes: [r] })) } };
  H.rpc.mockImplementation(async (name, args) => name === 'list_cmp_options' ? choices : {
    data: { ...comparison().data, rows: rows.map((r, i) => i === 0 && args.p_rates.length ? { ...r, build: { savings: ratio(1) } } : r) },
  });
  render(<BrandVsGeneric />);
  await screen.findByLabelText('Or compare a category');
  choose('Or compare a category', 'Examples');
  await screen.findByText('Product ID size0 · Size 0');
  choose('Per page', '5');
  choose('Sort by', 'price_savings');
  const first = rate();
  act(() => first.focus());
  for (const value of ['', '1', '1.', '1.2']) {
    fireEvent.change(first, { target: { value } });
    expect(first).toHaveFocus();
    expect(first).toHaveValue(value);
  }
  await screen.findByText(/Build saves \$0\.01/);
  expect(first).toHaveFocus();
  expect(screen.getAllByRole('article')[0]).toHaveTextContent('Size 1');
  expect(screen.getByText('Product ID size5 · Size 5')).toBeVisible();
  expect(screen.getByText(/Editing outside this page/)).toBeVisible();
  const reset = within(screen.getByRole('region', { name: 'Editing outside this page' })).getByRole('button', { name: 'Reset' });
  act(() => reset.focus());
  expect(reset).toHaveFocus();
  fireEvent.click(reset);
  expect(first).toHaveValue('4');
  act(() => first.focus());
  fireEvent.change(first, { target: { value: '1.5' } });
  await screen.findByText(/Build saves \$0\.01/);
  act(() => first.blur());
  expect(screen.queryByText('Product ID size0 · Size 0')).toBeNull();
  expect(screen.getByText('Product ID size5 · Size 5')).toBeVisible();
});

const management = { data: { references: [], copies: [], generic_parents: [] } };

it.each([true, false])('discards admin figures when management is denied, even during a pending read (%s)', async pending => {
  await load();
  const slow = Promise.withResolvers<unknown>();
  if (pending) {
    H.rpc.mockReturnValueOnce(slow.promise);
    choose('Selling tier', '2');
    await waitFor(() => expect(compareCalls()).toHaveLength(2));
  }
  H.rpc.mockResolvedValueOnce({ error: { code: '42501', message: 'CMP_ACCESS_DENIED' } });
  click('Reference generics');
  await screen.findByRole('alert');
  if (pending) await act(async () => slow.resolve(comparison()));
  expect(screen.queryAllByText(/catalog cost/)).toHaveLength(0);
  H.rpc.mockImplementation(async name => name === 'list_cmp_options' ? picker : name === 'list_cmp_reference_generics' ? management : comparison());
  click('Retry reference choices');
  await screen.findByLabelText('Reviewed generics');
  click('Reference generics');
  await screen.findByText(/\$13\.01/);
  click('Reference generics');
  await screen.findByLabelText('Reviewed generics');
  expect(screen.queryByRole('article')).toBeNull();
});

it('invalidates old shared choices on a comparison failure', async () => {
  await load();
  H.rpc.mockResolvedValueOnce(management);
  click('Reference generics');
  await screen.findByLabelText('Reviewed generics');
  expect(screen.queryByRole('article')).toBeNull();
  H.rpc.mockResolvedValueOnce(picker).mockResolvedValueOnce({ error: { code: '42501' } });
  click('Reference generics');
  await screen.findByText(/Comparison unavailable/);
  expect(screen.queryByLabelText('Reviewed generics')).toBeNull();
});

it('keeps management drafts mounted and retries the management read after renewal fails', async () => {
  await load();
  const pick = { acid_ingredient_id: 'acid', acid_name: 'Example chemical', row_version: 1, product: size,
    picked_parent_id: 'generic-parent', current_parent_id: 'generic-parent', problem: null,
    candidates: [size, { ...size, product_id: 'generic-2', product_name: 'Example generic 2' }] };
  const managementChoices = { data: { references: [pick], copies: [], generic_parents: [] } };
  H.rpc.mockImplementation(async name => name === 'list_cmp_options' ? picker : name === 'list_cmp_reference_generics' ? managementChoices : comparison());
  click('Reference generics');
  await screen.findByLabelText('Chemical');
  choose('Chemical', 'acid');
  choose('Reference size', 'generic-2');
  H.rpc.mockRejectedValueOnce(new Error('temporary management read failure'));
  emit('SIGNED_IN');
  await screen.findByText(/Your selections are kept/);
  expect(screen.queryByText(/Comparison unavailable/)).toBeNull();
  H.rpc.mockImplementation(async name => name === 'list_cmp_reference_generics' ? managementChoices : name === 'list_cmp_options' ? picker : comparison());
  click('Retry reference choices');
  expect(await screen.findByLabelText('Chemical')).toHaveTextContent('Example chemical');
  expect(screen.getByText(/Product ID generic-2 · Gal · Example generic · Example generic 2 · Picked family ID generic-parent/)).toBeInTheDocument();
  click('Review reference');
  expect(screen.getByRole('alertdialog')).toHaveTextContent('New choice · Product ID generic-2');
  expect(screen.getByRole('alertdialog')).toHaveTextContent('Picked family ID generic-parent');
});

it('keeps management selections through a refresh and a same-login access refusal', async () => {
  await load();
  const choices = { ...referenceChoices(1).data, generic_parents: [{ parent_id: 'generic-parent', parent_name: 'Example generic', enabled: false,
    is_active: true, row_version: 1, impact: { references: [], copies: [] } }] };
  let managementReads = 0;
  H.rpc.mockImplementation(async name => {
    if (name === 'list_cmp_options') return picker;
    if (name === 'list_cmp_reference_generics') {
      managementReads += 1;
      return managementReads === 2 ? { error: { code: '42501', message: 'Access denied' } } : { data: choices };
    }
    return comparison();
  });
  click('Reference generics');
  await screen.findByLabelText('Chemical');
  choose('Chemical', 'acid');
  choose('Reference size', 'generic');
  expect(screen.getByText(/Product ID generic · .*Picked family ID generic-parent/)).toBeInTheDocument();

  emit('SIGNED_IN');
  await screen.findByText(/Reference generics are unavailable\. Your selections are kept/);
  expect(screen.queryByText(/Product ID generic · .*Picked family ID generic-parent/)).toBeNull();
  click('Retry reference choices');
  await screen.findByLabelText('Reference size');
  expect(screen.getByLabelText('Chemical')).toHaveTextContent('Chemical');
  expect(screen.getByText(/Product ID generic · .*Picked family ID generic-parent/)).toBeInTheDocument();

  click('Refresh');
  await waitFor(() => expect(managementReads).toBe(4));
  expect(screen.getByLabelText('Chemical')).toHaveTextContent('Chemical');
  expect(screen.getByText(/Product ID generic · .*Picked family ID generic-parent/)).toBeInTheDocument();
  expect(screen.getByLabelText('Reviewed generics')).toBeInTheDocument();
});

it('drops only removed targets on refresh and retains unavailable candidates for the server', async () => {
  await load();
  const swaps = screen.getAllByLabelText('Example chemical · try a generic');
  for (const swap of swaps.slice(0, 2)) chooseControl(swap, 'generic');
  fireEvent.change(rate(), { target: { value: '2' } });
  await screen.findByText(/\$13\.01/);
  const changed = { data: { ...picker.data, brands: [{ ...brand, sizes: [{ product_id: 's1' }] }], generics: [] } };
  H.rpc.mockResolvedValueOnce(changed);
  click('Refresh');
  await screen.findByText(/\$13\.01/);
  expect(compareCalls().at(-1)?.[1]).toMatchObject({
    p_rates: [{ parent_id: 'parent', unit: 'pt', rate: '2' }],
    p_swaps: [{ brand_product_id: 's1', acid_ingredient_id: 'acid', product_id: 'generic' }],
  });
  expect(H.toast).toHaveBeenCalledWith('warning', expect.stringContaining('removed'));
  H.rpc.mockResolvedValueOnce({ data: { ...picker.data, brands: [{ ...picker.data.brands[0], can_build: false }] } });
  click('Refresh');
  await screen.findByText(/\$13\.01/);
  expect(compareCalls().at(-1)?.[1]).toMatchObject({
    p_rates: [{ parent_id: 'parent', unit: 'pt', rate: '2' }],
    p_swaps: [],
  });
});

it('names a missing category and flags unavailable and duplicate brand selections', async () => {
  const missing = { ...comparison().data, unknown_category: 'Examples', unknown_parent_ids: ['parent'], duplicate_parent_ids: ['parent'] };
  H.rpc.mockImplementation(async name => name === 'list_cmp_options' ? picker : { data: missing });
  const { container } = await load();
  expect(container).toHaveTextContent('Unknown category · Examples');
  expect(container).toHaveTextContent('Unavailable brand · ID parent · Alpha');
  expect(container).toHaveTextContent('Duplicate brand · ID parent · Alpha');
});

it.each([
  [700, -20, -220, /No cost saving.*\$0\.20/],
  [720, 0, -200, /No cost saving.*\$0\.00/],
  [0, -720, -920, /Cost percentage unavailable/],
] as const)('shows separate customer, catalog and profit differences at brand cost %s', async (cost, gap, profitGap, costMessage) => {
  const r = comparison().data.rows[0];
  const seller = {
    ...r, brand: { price_per_acre: ratio(1000), cost_per_acre: ratio(cost), margin: ratio((1000 - cost) / 10), profit_per_acre: ratio(1000 - cost) },
    build: { price_per_acre: ratio(800), cost_per_acre: ratio(720), profit_per_acre: ratio(80), margin: ratio(10),
      savings: ratio(200), savings_percent: ratio(20), cost_savings: ratio(gap), cost_savings_percent: cost ? ratio(-3) : null,
      profit_difference: ratio(profitGap), margin_gap: ratio(-20) },
  };
  H.rpc.mockImplementation(async name => name === 'list_cmp_options' ? picker : { data: { ...comparison().data, rows: [seller] } });
  render(<BrandVsGeneric />);
  await screen.findByLabelText('Or compare a category');
  choose('Or compare a category', 'Examples');
  const article = await screen.findByRole('article');
  expect(article).toHaveTextContent('Build saves $2.00/acre (20% off the brand price)');
  expect(article).toHaveTextContent('Cost difference');
  expect(article).toHaveTextContent('Selling price difference');
  expect(article).toHaveTextContent('Profit difference');
  expect(article).toHaveTextContent(costMessage);
  if (cost === 700) {
    expect(article).toHaveTextContent('$3.00 profit/acre · 30% margin');
    expect(article).toHaveTextContent('$0.80 profit/acre · 10% margin');
    expect(article).toHaveTextContent('-$2.20/acre');
    expect(article).toHaveTextContent('-20 margin points');
  }
  expect(screen.getByText(/commissions.*application expenses/)).toBeVisible();
  choose('Compare by', 'cost');
  expect(article).toHaveTextContent(/Cost difference .*Not a saving to build/);
  expect(screen.getByText(/Cost difference/)).toHaveClass('font-semibold', 'text-red-700');
  expect(screen.getByText(/Selling price difference/)).not.toHaveClass('font-semibold');
  choose('Sort by', 'margin');
});

it('shows an unavailable selling percentage on a real zero denominator', async () => {
  const r = { ...comparison().data.rows[0], brand: { price_per_acre: ratio(0) }, build: { price_per_acre: ratio(200), savings: ratio(-200), savings_percent: null } };
  H.rpc.mockImplementation(async name => name === 'list_cmp_options' ? picker : { data: { ...comparison().data, rows: [r] } });
  render(<BrandVsGeneric />);
  await waitFor(() => expect(screen.getByLabelText('Or compare a category')).toBeInTheDocument());
  choose('Or compare a category', 'Examples');
  expect(await screen.findByRole('article')).toHaveTextContent(/Not a saving to build.*\$2\.00.*Percentage unavailable/);
});

function emit(event: 'SIGNED_IN' | 'TOKEN_REFRESHED') {
  const [dispatch] = H.session.mock.calls.at(-1) ?? [];
  expect(dispatch).toBeTypeOf('function');
  act(() => dispatch(event, admin.session));
}

it.each(['full refresh', 'permission renewal'])('holds comparison controls until %s has fresh pricing', async trigger => {
  await load();
  fireEvent.change(rate(), { target: { value: '5.5' } });
  await screen.findByText(/\$13\.01/);
  const freshPicker = Promise.withResolvers<unknown>();
  const freshComparison = Promise.withResolvers<unknown>();
  let pickerReads = 0;
  let comparisonReads = 0;
  H.rpc.mockImplementation(async name => {
    if (name === 'list_cmp_options') {
      pickerReads += 1;
      return freshPicker.promise;
    }
    comparisonReads += 1;
    return comparisonReads === 1 ? freshComparison.promise : comparison();
  });
  if (trigger === 'full refresh') click('Refresh');
  else emit('TOKEN_REFRESHED');

  await waitFor(() => expect(pickerReads).toBe(1));
  const hidden = () => {
    for (const label of ['Add a brand', 'Or compare a category', 'Selling tier', 'Filter results']) {
      expect(screen.queryByLabelText(label)).toBeNull();
    }
    expect(screen.queryByText(/Unsaved what-ifs/)).toBeNull();
    expect(prices()).toHaveLength(0);
  };
  hidden();
  await act(async () => freshPicker.resolve(picker));
  await waitFor(() => expect(comparisonReads).toBe(1));
  hidden();
  await act(async () => freshComparison.resolve({ error: { code: '42501', message: 'Temporary refusal' } }));
  await screen.findByText(/Comparison unavailable/);
  hidden();

  H.rpc.mockImplementation(async name => name === 'list_cmp_options' ? picker : comparison());
  click('Try again');
  await screen.findByText(/\$13\.01/);
  expect(screen.getByLabelText('Add a brand')).toBeInTheDocument();
  expect(screen.getByText(/1 rate edits/)).toBeInTheDocument();
  expect(rate()).toHaveValue('5.5');
});

it.each(['SIGNED_IN', 'TOKEN_REFRESHED'] as const)('fails closed on a silent %s and keeps same-session edits on retry', async event => {
  await load();
  fireEvent.change(rate(), { target: { value: '6' } });
  await screen.findByText(/\$13\.01/);
  choose('Sort by', 'profit');
  const reading = Promise.withResolvers<unknown>();
  H.rpc.mockReturnValueOnce(reading.promise);
  emit(event);
  expect(screen.queryByRole('article')).toBeNull();
  expect(screen.queryByLabelText('Sort by')).toBeNull();
  await act(async () => reading.resolve({ error: { code: '42501' } }));
  await screen.findByText(/Comparison unavailable/);
  expect(screen.queryByRole('article')).toBeNull();
  click('Try again');
  await screen.findByText(/\$13\.01/);
  expect(rate()).toHaveValue('6');
  expect(screen.getByLabelText('Sort by')).toHaveTextContent('Highest generic profit per acre');
});

it('ignores a late authorized answer when a newer session recheck is refused', async () => {
  await load();
  const stale = Promise.withResolvers<unknown>();
  H.rpc.mockReturnValueOnce(picker).mockReturnValueOnce(stale.promise);
  emit('SIGNED_IN');
  await waitFor(() => expect(compareCalls()).toHaveLength(2));
  expect(screen.queryByRole('article')).toBeNull();
  H.rpc.mockReturnValueOnce(picker).mockResolvedValueOnce({ error: { code: '42501' } });
  emit('SIGNED_IN');
  await screen.findByText(/Comparison unavailable/);
  await act(async () => stale.resolve(comparison()));
  expect(screen.queryByRole('article')).toBeNull();
});

it('re-reads after a renewal without losing filters, swaps or rates', async () => {
  const view = await load();
  choose('Filter results', 's1');
  fireEvent.change(rate(), { target: { value: '5' } });
  choose('Example chemical · try a generic', 'generic');
  await screen.findByText(/\$13\.01/);
  H.auth.mockReturnValue({ ...admin, session: { ...admin.session, expires_at: 2 }, profile: { ...admin.profile, updated_at: 'today' } });
  view.rerender(<BrandVsGeneric />);
  expect(screen.queryByRole('article')).toBeNull();
  await screen.findByText(/\$13\.01/);
  expect(screen.getByLabelText('Filter results')).toHaveValue('s1');
  expect(screen.getByLabelText('Example chemical · try a generic')).toHaveTextContent('Example generic');
  expect(rate()).toHaveValue('5');
});

it('withdraws the previous economic order while a new tier is pending', async () => {
  const first = comparison();
  first.data.rows.reverse();
  first.data.rows[0].brand.price_per_acre = ratio(100);
  H.rpc.mockResolvedValueOnce(picker).mockResolvedValueOnce(first);
  await load();
  choose('Sort by', 'brand_price');
  expect(screen.getAllByRole('article')[0]).toHaveTextContent('Package s3');
  const slow = Promise.withResolvers<unknown>();
  H.rpc.mockReturnValueOnce(slow.promise);
  choose('Selling tier', '2');
  expect(prices()).toHaveLength(0);
  expect(screen.getAllByRole('article')[0]).toHaveTextContent('Package s1');
  await act(async () => slow.resolve(comparison(1550)));
  await screen.findByText(/\$15\.50/);
});

it('accepts swaps and rates for a new family in a refreshed category even before a picker refresh', async () => {
  await load();
  choose('Selling tier', '2');
  await screen.findByText(/\$13\.01/);
  const fresh = screen.getAllByRole('article')[2];
  fireEvent.change(within(fresh).getByLabelText('Rate (pt/acre)'), { target: { value: '6' } });
  chooseControl(within(fresh).getByLabelText('Example chemical · try a generic'), 'generic');
  await waitFor(() => expect(compareCalls().at(-1)?.[1]).toMatchObject({
    p_rates: [{ parent_id: 'other', unit: 'pt', rate: '6' }],
    p_swaps: [{ brand_product_id: 's3', acid_ingredient_id: 'acid', product_id: 'generic' }],
  }));
});

it('shows the removed group as unavailable so it can be cleared', async () => {
  await load();
  choose('Mode of action', 'HRAC 4');
  H.rpc.mockResolvedValueOnce({ data: { ...picker.data, groups: [] } });
  click('Refresh');
  await screen.findByText(/\$13\.01/);
  fireEvent.click(screen.getByLabelText('Mode of action'));
  expect(screen.getByRole('option', { name: 'HRAC 4 (unavailable)' })).toBeInTheDocument();
  choose('Mode of action', '');
  expect(screen.getByLabelText('Mode of action')).toHaveTextContent('All groups');
});

it('keeps the parent distinction on the reference, swap and copy', async () => {
  const entry = { ...size, parent_name: 'Higher Quality' };
  const data = comparison().data;
  const rows = [{ ...data.rows[0], components: [{ ...data.rows[0].components[0], product: entry }], copy: { product: entry } }];
  H.rpc.mockResolvedValueOnce({ data: { ...picker.data, generics: [{ acid_ingredient_id: 'acid', product: entry }] } })
    .mockResolvedValueOnce({ data: { ...data, rows } });
  await load();
  expect(screen.getAllByText(/Higher Quality.*Example generic/)).toHaveLength(2);
  fireEvent.click(screen.getByLabelText('Example chemical · try a generic'));
  const candidate = screen.getByRole('option', { name: 'Gal · Example generic' });
  expect(candidate).toHaveAccessibleDescription('Product ID generic · Family ID generic-parent · Higher Quality');
});

it.each(['saved', 'uncertain', 'remounted'])('waits for the shared write after an interrupted read (%s)', async outcome => {
  const view = await load();
  const overlapping = Promise.withResolvers<unknown>();
  const pending = Promise.withResolvers<unknown>();
  const choices = { data: { ...management.data, generic_parents: [{
    parent_id: 'g1', parent_name: 'Generic', enabled: false, is_active: true, row_version: 1, impact: { copies: [], references: [] },
  }] } };
  let settled = false;
  H.rpc.mockImplementation(async name => {
    if (name === 'list_cmp_options') return picker;
    if (name === 'list_cmp_reference_generics') return choices;
    if (name === 'set_cmp_generic_parent') return pending.promise;
    return settled ? comparison(1777) : overlapping.promise;
  });
  choose('Selling tier', '2');
  await waitFor(() => expect(compareCalls()).toHaveLength(2));
  click('Reference generics');
  await screen.findByLabelText('Reviewed generics');
  choose('Reviewed generics', 'g1');
  click('Review confirmation');
  click('Save for everyone');
  await act(async () => overlapping.resolve({ error: { code: '42501' } }));
  expect(screen.queryByRole('article')).toBeNull();
  if (outcome === 'remounted') {
    view.unmount();
    render(<BrandVsGeneric />);
  } else click('Reference generics');
  expect(screen.queryByLabelText('Reviewed generics')).toBeNull();
  await screen.findByText(/Saving shared choice/);
  settled = true;
  await act(async () => pending.resolve(outcome === 'saved' ? { data: { success: true } } : { error: { message: 'Network lost' } }));
  if (outcome === 'remounted') {
    choose('Or compare a category', 'Examples');
  } else {
    if (outcome === 'uncertain') {
      await screen.findByText(/save could not be confirmed/);
      click('Reload choices');
    } else expect(H.toast).toHaveBeenCalledWith('success', expect.stringContaining('saved'));
    await screen.findByLabelText('Reviewed generics');
    click('Reference generics');
  }
  await screen.findByText(/\$17\.77/);
  click('Reference generics');
  await screen.findByLabelText('Reviewed generics');
  expect(H.rpc.mock.calls.filter(([op]) => op === 'set_cmp_generic_parent')).toHaveLength(1);
});

it('revokes displayed admin figures if management is closed before its access refusal', async () => {
  await load();
  expect(screen.queryAllByText(/catalog cost/).length).toBeGreaterThan(0);
  const delayed = Promise.withResolvers<unknown>();
  H.rpc.mockReturnValueOnce(delayed.promise);
  click('Reference generics');
  expect(H.rpc.mock.calls.at(-1)?.[0]).toBe('list_cmp_reference_generics');
  click('Reference generics');
  expect(screen.getByRole('button', {name: 'Reference generics'})).toHaveAttribute('aria-expanded', 'false');
  await act(async () => delayed.resolve({error: {code:'42501', message:'CMP_ACCESS_DENIED'}}));
  expect(screen.queryAllByText(/catalog cost/)).toHaveLength(0);
});
it('does not restore tier 1 while the return to tier 1 is pending', async () => {
  await load();
  H.rpc.mockReturnValueOnce(new Promise(() => {}));
  choose('Selling tier', '2');
  await waitFor(() => expect(compareCalls()).toHaveLength(2));
  expect(prices()).toHaveLength(0);
  H.rpc.mockReturnValueOnce(new Promise(() => {}));
  choose('Selling tier', '1');
  await waitFor(() => expect(compareCalls()).toHaveLength(3));
  expect(prices()).toHaveLength(0);
});


it('waits for the panel decision after closing and requires a new check on refusal', async () => {
  await load();
  fireEvent.change(rate(), { target: { value: '7' } });
  await screen.findByText(/\$13\.01/);
  const delayed = Promise.withResolvers<unknown>();
  H.rpc.mockReturnValueOnce(delayed.promise);
  click('Reference generics');
  expect(screen.queryByRole('article')).toBeNull();
  click('Reference generics');
  expect(screen.queryByRole('article')).toBeNull();
  await act(async () => delayed.resolve({ error: { code: '42501' } }));
  await screen.findByText(/Comparison unavailable/);
  expect(compareCalls()).toHaveLength(2);
  click('Try again');
  await screen.findByText(/\$13\.01/);
  expect(rate()).toHaveValue('7');
});

it('keeps warnings and unrelated results, with no request for an invalid draft', async () => {
  const result = comparison();
  const rows = result.data.rows.map(r => ({ ...r, warnings: ['Form differs', 'Excluded adjuvant', 'Safener differs'] }));
  H.rpc.mockResolvedValueOnce(picker).mockResolvedValueOnce({ data: { ...result.data, rows } });
  await load();
  choose('Sort by', 'brand_price');
  const article = screen.getAllByRole('article')[0];
  const editor = rate();
  act(() => editor.focus());
  fireEvent.change(editor, { target: { value: '1.' } });
  expect(article).toHaveTextContent('Excluded adjuvant');
  expect(article).toHaveTextContent('Safener differs');
  expect(article).toHaveTextContent('Form differs');
  expect(screen.getByText(/\$13\.03/)).toBeVisible();
  await act(async () => new Promise(resolve => setTimeout(resolve, 350)));
  expect(compareCalls()).toHaveLength(1);
});

it('shows provisional manual-strength warnings with full context once for admins and reps', async () => {
  for (const view of ['admin', 'sales_rep'] as const) {
    vi.resetAllMocks();
    H.auth.mockReturnValue({ ...admin, role: view });
    H.session.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } });
    const result = comparison(1301, 'pt', view === 'admin');
    const warning = 'Manual strength differs from EPA · Brand · Package s1 (Product ID s1). Provisional; check label before relying.';
    result.data.rows[0].warnings = [warning, warning];
    H.rpc.mockImplementation(async name => name === 'list_cmp_options' ? picker : result);
    await load();
    const banner = screen.getByRole('alert', { name: 'Manual strength warnings' });
    expect(banner).toHaveTextContent('Provisional manual strength differs from EPA');
    expect(banner).toHaveTextContent('Check the product label before relying on these calculations.');
    expect(banner).toHaveTextContent(warning);
    expect(within(banner).getAllByText(warning)).toHaveLength(1);
    expect(banner.compareDocumentPosition(screen.getAllByText(/selling price\/acre/)[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryAllByText(warning)).toHaveLength(1);
  }
});

it('hides old manual-strength warnings while refreshing and replaces them with the returned scenario warning', async () => {
  const initial = comparison();
  initial.data.rows[0].warnings = ['Manual strength differs from EPA · Brand · Package s1 (Product ID s1)'];
  H.rpc.mockImplementation(async name => name === 'list_cmp_options' ? picker : initial);
  await load();
  expect(screen.getByRole('alert', { name: 'Manual strength warnings' })).toHaveTextContent('Package s1');
  const delayed = Promise.withResolvers<unknown>();
  H.rpc.mockReturnValueOnce(delayed.promise);
  choose('Selling tier', '2');
  expect(screen.queryByRole('alert', { name: 'Manual strength warnings' })).toBeNull();
  const latest = comparison(1450);
  latest.data.rows[0].warnings = ['Manual strength differs from EPA · Copy · Package s1 (Product ID s1)'];
  await act(async () => delayed.resolve(latest));
  expect(await screen.findByRole('alert', { name: 'Manual strength warnings' })).toHaveTextContent('Copy · Package s1');
  expect(screen.queryByText('Manual strength differs from EPA · Brand · Package s1 (Product ID s1)')).toBeNull();
});

it('keeps a newly discovered family draft until a fresh picker verifies removal', async () => {
  await load();
  const fresh = screen.getAllByRole('article')[2];
  H.rpc.mockRejectedValueOnce(new Error('unavailable'));
  fireEvent.change(within(fresh).getByLabelText('Rate (pt/acre)'), { target: { value: '6' } });
  chooseControl(within(fresh).getByLabelText('Example chemical · try a generic'), 'generic');
  await screen.findByText(/Comparison unavailable/);
  expect(H.toast).not.toHaveBeenCalledWith('warning', expect.stringContaining('removed'));
  H.rpc.mockResolvedValueOnce({ data: { ...picker.data, brands: [...picker.data.brands, { ...brand, parent_id: 'other', sizes: [{ product_id: 's3' }] }] } });
  click('Try again');
  await screen.findByText(/\$13\.01/);
  expect(compareCalls().at(-1)?.[1]).toMatchObject({
    p_rates: [{ parent_id: 'other', unit: 'pt', rate: '6' }],
    p_swaps: [{ brand_product_id: 's3', acid_ingredient_id: 'acid', product_id: 'generic' }],
  });
});

it('refreshes the profile on a server role mismatch and rechecks the selection with the new role', async () => {
  const reloadProfile = vi.fn().mockResolvedValue(true);
  H.auth.mockReturnValue({ ...admin, reloadProfile });
  const view = await load();
  fireEvent.change(rate(), { target: { value: '6' } });
  await screen.findByText(/\$13\.01/);
  choose('Compare by', 'cost');
  H.rpc.mockImplementation(async name => name === 'list_cmp_options' ? picker : comparison(1777, 'pt', false));
  choose('Selling tier', '2');
  await screen.findByText(/Comparison unavailable/);
  click('Try again');
  await waitFor(() => expect(reloadProfile).toHaveBeenCalled());
  expect(screen.queryByText(/catalog cost/)).toBeNull();
  H.auth.mockReturnValue({ ...admin, reloadProfile, role: 'sales_rep' });
  view.rerender(<BrandVsGeneric />);
  await screen.findByText(/\$17\.77/);
  expect(screen.queryByText(/catalog cost|profit|Reference generics/)).toBeNull();
  expect(rate()).toHaveValue('6');
  expect(screen.getByLabelText('Sort by')).toHaveTextContent('Brand A-Z');
});

it.each([0, -1])('shows the primary selling price non-saving in red (%s)', async gap => {
  const r = { ...comparison().data.rows[0], build: { savings: ratio(gap), savings_percent: ratio(gap) } };
  H.rpc.mockResolvedValueOnce(picker).mockResolvedValueOnce({ data: { ...comparison().data, rows: [r] } });
  await load();
  expect(screen.getByText(/Not a saving to build/)).toHaveClass('text-red-700');
});

it('waits for an explicit profile refresh after returning to the tab and fails closed if it cannot complete', async () => {
  const permission = Promise.withResolvers<boolean>();
  const reloadProfile = vi.fn().mockReturnValueOnce(permission.promise).mockResolvedValue(true);
  H.auth.mockReturnValue({ ...admin, reloadProfile });
  await load();
  emit('SIGNED_IN');
  expect(screen.queryByRole('article')).toBeNull();
  await waitFor(() => expect(reloadProfile).toHaveBeenCalledOnce());
  expect(H.rpc.mock.calls.filter(([op]) => op === 'list_cmp_options')).toHaveLength(1);
  await act(async () => permission.resolve(false));
  await screen.findByText(/Comparison unavailable/);
  expect(prices()).toHaveLength(0);
  click('Refresh');
  await screen.findByText(/\$13\.01/);
  expect(reloadProfile).toHaveBeenCalledTimes(2);
});

it('ordinary refresh waits for a pending management refusal, then makes a real retry', async () => {
  await load();
  const permission = Promise.withResolvers<unknown>();
  H.rpc.mockReturnValueOnce(permission.promise);
  click('Reference generics');
  click('Reference generics');
  click('Refresh');
  expect(prices()).toHaveLength(0);
  expect(H.rpc.mock.calls.filter(([op]) => op === 'list_cmp_options')).toHaveLength(1);
  await act(async () => permission.resolve({ error: { code: '42501' } }));
  await screen.findByText(/Comparison unavailable/);
  click('Refresh');
  await screen.findByText(/\$13\.01/);
  expect(H.rpc.mock.calls.filter(([op]) => op === 'list_cmp_options')).toHaveLength(2);
});

function referenceChoices(version: number) {
  return { data: { ...management.data, references: [{
    acid_ingredient_id: 'acid', acid_name: 'Chemical', row_version: version, product: null, picked_parent_id: null,
    current_parent_id: null, candidates: [size],
  }] } };
}

async function reviewReference() {
  H.rpc.mockResolvedValueOnce(referenceChoices(1));
  click('Reference generics');
  await screen.findByLabelText('Chemical');
  choose('Chemical', 'acid');
  choose('Reference size', 'generic');
  click('Review reference');
}

it('keeps the selected chemical and size through renewal and requires re-preview on current data', async () => {
  await load();
  await reviewReference();
  H.rpc.mockResolvedValueOnce(referenceChoices(2));
  emit('SIGNED_IN');
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(await screen.findByLabelText('Chemical')).toHaveTextContent('Chemical');
  expect(screen.getByLabelText('Reference size')).toHaveTextContent('Gal · Example generic');
  expect(screen.queryByRole('alertdialog')).toBeNull();
  click('Review reference');
  H.rpc.mockResolvedValueOnce({ data: { success: true } }).mockResolvedValueOnce(referenceChoices(3));
  click('Save for everyone');
  await screen.findByLabelText('Chemical');
  expect(H.rpc).toHaveBeenCalledWith('set_cmp_reference_generic', expect.objectContaining({ p_expected_row_version: 2 }));
});

it('protects a pending save through renewal and re-opening, then checks the committed state', async () => {
  await load();
  await reviewReference();
  const write = Promise.withResolvers<unknown>();
  H.rpc.mockReturnValueOnce(write.promise).mockResolvedValueOnce(referenceChoices(2));
  click('Save for everyone');
  emit('TOKEN_REFRESHED');
  await screen.findByText(/Saving shared choice/);
  expect(screen.queryByLabelText('Chemical')).toBeNull();
  click('Reference generics');
  const toggle = screen.getByRole('button', { name: 'Reference generics' });
  const locked = toggle.hasAttribute('disabled');
  if (locked) fireEvent.click(toggle);
  const readCount = H.rpc.mock.calls.filter(([op]) => op === 'list_cmp_reference_generics').length;
  await act(async () => write.resolve({ data: { success: true } }));
  expect(locked).toBe(true);
  expect(readCount).toBe(1);
  await screen.findByLabelText('Chemical');
  expect(H.toast).toHaveBeenCalledWith('success', expect.stringContaining('saved'));
  click('Reference generics');
  await screen.findByText(/\$13\.01/);
  expect(H.rpc.mock.calls.filter(([op]) => op === 'set_cmp_reference_generic')).toHaveLength(1);
});

it('retains the uncertain receipt and payload over a same-login renewal', async () => {
  await load();
  await reviewReference();
  H.rpc.mockRejectedValueOnce(new Error('Network lost')).mockResolvedValueOnce(referenceChoices(1));
  click('Save for everyone');
  await screen.findByText(/save could not be confirmed/);
  H.rpc.mockResolvedValueOnce(referenceChoices(2));
  emit('SIGNED_IN');
  await screen.findByText(/save could not be confirmed/);
  H.rpc.mockResolvedValueOnce({ data: { success: true } }).mockResolvedValueOnce(referenceChoices(2));
  click('Retry same save');
  await screen.findByLabelText('Chemical');
  const writes = H.rpc.mock.calls.filter(([op]) => op === 'set_cmp_reference_generic');
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
});

it('identifies edited rates separately from swaps while retaining the approved caption', async () => {
  await load();
  fireEvent.change(rate(), { target: { value: '5' } });
  expect(screen.getAllByLabelText('What-if rate (pt/acre)')).toHaveLength(2);
  expect(screen.getAllByText(/Approved comparison default 4 pt/)).toHaveLength(3);
});

it('keeps a confirmed newer size and chemical swap when adding and removing a different brand', async () => {
  const beta = { ...brand, parent_id: 'other', parent_name: 'Beta', sizes: [{ product_id: 's3' }] };
  const choices = { data: { ...picker.data, brands: [{ ...brand, sizes: [{ product_id: 's1' }] }, beta] } };
  const newer = comparison().data;
  H.rpc.mockImplementation(async (name, args) => name === 'list_cmp_options' ? choices : {
    data: { ...newer, rows: newer.rows.filter(row => args.p_parent_ids.includes(row.parent_id)) },
  });
  render(<BrandVsGeneric />);
  const add = async (name: string) => {
    const input = await screen.findByLabelText('Add a brand');
    fireEvent.change(input, { target: { value: name } });
    fireEvent.keyDown(input, { key: 'Enter' });
  };
  await add('Alpha');
  await screen.findByText(/\$13\.02/);
  const swap = { brand_product_id: 's2', acid_ingredient_id: 'acid', product_id: 'generic' };
  chooseControl(screen.getAllByLabelText('Example chemical · try a generic')[1], 'generic');
  await screen.findByText(/\$13\.02/);
  expect(compareCalls().at(-1)?.[1].p_swaps).toEqual([swap]);
  await add('Beta');
  await screen.findByText(/\$13\.03/);
  expect(compareCalls().at(-1)?.[1]).toMatchObject({ p_parent_ids: ['parent', 'other'], p_swaps: [swap] });
  click('Remove ID other · Beta');
  await screen.findByText(/\$13\.02/);
  expect(compareCalls().at(-1)?.[1]).toMatchObject({ p_parent_ids: ['parent'], p_swaps: [swap] });
  expect(screen.getAllByLabelText('Example chemical · try a generic')[1]).toHaveTextContent('Example generic');
  expect(H.toast).not.toHaveBeenCalledWith('warning', expect.stringContaining('removed'));
});

it('refreshes generic choices when a selected swap identity changes in the latest comparison', async () => {
  const moved = { ...size, parent_id: 'family-b', parent_name: 'New family' };
  const reads: unknown[] = [];
  H.rpc.mockImplementation(async name => {
    if (name === 'list_cmp_options') {
      const options = reads.length ? { ...picker.data, generics: [{ acid_ingredient_id: 'acid', product: moved }] } : picker.data;
      reads.push(options);
      return { data: options };
    }
    const result = comparison().data;
    return { data: { ...result, rows: result.rows.map(row => ({ ...row, components: row.components.map(part => ({ ...part, product: moved })) })) } };
  });
  render(<BrandVsGeneric />);
  await screen.findByLabelText('Or compare a category');
  choose('Or compare a category', 'Examples');
  await screen.findByText(/\$13\.01/);
  chooseControl(screen.getAllByLabelText('Example chemical · try a generic')[1], 'generic');
  await screen.findAllByText(/Family ID family-b/);
  await waitFor(() => expect(reads).toHaveLength(2));
  const swap = screen.getAllByLabelText('Example chemical · try a generic')[1];
  expect(swap).toHaveTextContent('Gal · Example generic');
  expect(swap).toHaveAccessibleDescription(/Product ID generic · Family ID family-b · Gal · New family · Example generic/);
});

it('keeps all comparison controls and draft summaries hidden until fresh pricing succeeds after management', async () => {
  await load();
  fireEvent.change(rate(), { target: { value: '5' } });
  await screen.findByText(/\$13\.01/);
  H.rpc.mockResolvedValueOnce(management);
  click('Reference generics');
  await screen.findByLabelText('Reviewed generics');
  const held = Promise.withResolvers<unknown>();
  H.rpc.mockResolvedValueOnce(picker).mockReturnValueOnce(held.promise);
  click('Reference generics');
  await waitFor(() => expect(compareCalls()).toHaveLength(3));
  const hidden = () => {
    for (const label of ['Add a brand', 'Or compare a category', 'Selling tier', 'Compare by', 'Sort by', 'Filter results']) {
      expect(screen.queryByLabelText(label)).toBeNull();
    }
    expect(screen.queryByText(/Unsaved what-ifs/)).toBeNull();
    expect(screen.queryByText('Reset all what-ifs')).toBeNull();
  };
  hidden();
  await act(async () => held.resolve({ error: { code: '42501' } }));
  await screen.findByText(/Comparison unavailable/);
  hidden();
  click('Refresh');
  await screen.findByText(/\$13\.01/);
  expect(rate()).toHaveValue('5');
});

it.each(['refused', 'uncertain'])('holds management open across a renewal so a %s save remains visible', async outcome => {
  await load();
  await reviewReference();
  const held = Promise.withResolvers<unknown>();
  H.rpc.mockReturnValueOnce(held.promise).mockResolvedValueOnce(referenceChoices(2));
  click('Save for everyone');
  emit('TOKEN_REFRESHED');
  await screen.findByText(/Saving shared choice/);
  const toggle = screen.getByRole('button', { name: 'Reference generics' });
  const refresh = screen.getByRole('button', { name: 'Refresh' });
  const locked = toggle.hasAttribute('disabled') && refresh.hasAttribute('disabled');
  fireEvent.click(toggle);
  fireEvent.click(refresh);
  const error = outcome === 'uncertain' ? { message: 'Network lost' } : { code: 'P0001', message: 'CMP_STALE' };
  await act(async () => held.resolve({ error }));
  expect(locked).toBe(true);
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  if (outcome === 'refused') expect(H.toast).toHaveBeenCalledWith('error', expect.stringContaining('Another change'));
  else expect(await screen.findByText(/save could not be confirmed/)).toBeVisible();
});
