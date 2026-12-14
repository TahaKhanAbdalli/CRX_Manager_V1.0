import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { MemoryRouter } from 'react-router-dom';
import type { Product } from '../../types';
import AddCropProgramDialog from './AddCropProgramDialog';

let clock: number;
beforeEach(() => {
  clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const product: Product = {
  id: 'spray', product_name: 'Current product', is_active: true,
  sku: null, category: null, use_timings: [], vendor: null, manufacturer: null,
  container_size: null, container_unit: null, container_type: null,
  epa_registration: null, is_rup: false, signal_word: null, rei_hours: null, phi_days: null,
  product_form: 'liquid', inventory_unit: 'Gal', unit_size: '2.5 Gal',
  current_cost: 2.33, tier1_price: 7.25, tier2_price: 10, tier3_price: null, pricing_version: 1,
  tier1_price_per_acre: null, tier2_price_per_acre: null, tier3_price_per_acre: null,
  suggested_rate: null, rate_per_acre: 16, rate_unit: 'fl oz',
  max_label_rate: null, max_label_rate_unit: null,
  notes: null, quoting_notes: 'Quote note', internal_notes: null, created_at: '', updated_at: '',
};
const row = { product_id: product.id, product_name: 'Old product', rate: 32, rate_unit: 'fl oz', section_name: 'Pre-Emerge', notes: 'Staff note here' };
const program = {
  id: 'same-id', name: 'Corn program', crop_type: 'Corn', season: '2027', is_active: true, items: [row],
};
type Props = ComponentProps<typeof AddCropProgramDialog>;
const base: Omit<Props, 'onConfirm' | 'onClose'> = {
  open: true, quoteId: 'new-quote-instance', canEdit: true, customerId: 'grower', tier: 1, tierApplied: true,
  customerLoadError: null,
  products: [product], conversions: [
    { id: 'gal', unit: 'Gal', factor_oz: 128, unit_type: 'liquid', notes: null },
    { id: 'fl-oz', unit: 'fl oz', factor_oz: 1, unit_type: 'liquid', notes: null },
  ],
  productsLoadFailed: false, referenceDataReady: true, saving: false, currentSections: [],
  programsRead: { status: 'loaded', settingValue: JSON.stringify([program]) },
};

function openDialog(overrides?: Partial<Props>) {
  const onConfirm = vi.fn<Props['onConfirm']>(() => true);
  const onClose = vi.fn();
  const props = { ...base, onConfirm, onClose, ...overrides };
  const { rerender } = render(<AddCropProgramDialog {...props} />);
  return {
    update: (overrides: Partial<Props>) => rerender(<AddCropProgramDialog {...props} {...overrides} />),
    onConfirm,
    onClose,
  };
}

const confirmButton = () => screen.getByRole('button', { name: /^Add (?:to quote|\d+ products?)$/ });
const acresBox = () => screen.getByRole('textbox', { name: 'Acres (optional)' });
const programChoice = () => screen.getByRole('button', { name: /Crop program/ });
const clickAfterReview = () => {
  clock += 400;
  fireEvent.click(confirmButton());
};
const pick = (name = 'Corn program') => {
  fireEvent.click(programChoice());
  fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: new RegExp(name) }));
};

describe('AddCropProgramDialog', () => {
  it('keeps its loading status mounted and focuses the loading region then the program after retry', () => {
    const retry = vi.fn();
    const { update } = openDialog({ programsRead: { status: 'loading' } });
    const loading = screen.getByText('Loading saved programs…');
    expect(loading).toHaveAttribute('role', 'status');
    expect(screen.queryByText('No saved crop programs.')).not.toBeInTheDocument();
    update({ programsRead: { status: 'failed', retry } });
    expect(screen.getByRole('alert')).toHaveTextContent('Saved programs could not be loaded');
    expect(loading).toBeInTheDocument();
    expect(loading).toBeEmptyDOMElement();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(retry).toHaveBeenCalledOnce();
    update({ programsRead: { status: 'loading' } });
    expect(screen.getByRole('group', { name: 'Saved crop programs' })).toHaveFocus();
    update({ programsRead: base.programsRead });
    expect(programChoice()).toHaveFocus();
  });

  it('distinguishes unreadable data and no saved programs from a read failure', () => {
    const { update } = openDialog();
    update({ programsRead: { status: 'loaded', settingValue: 'broken' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Saved programs could not be read. Ask an admin to check Crop Programs.');
    update({ programsRead: { status: 'loaded', settingValue: null } });
    expect(screen.getByText('No saved crop programs.')).toBeVisible();
    expect(screen.getByText('Ask an admin to build one under Crop Programs.')).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Open Crop Programs' })).not.toBeInTheDocument();
    expect(confirmButton()).toBeDisabled();
  });

  it('links admins to Crop Programs when the list is empty', () => {
    render(<MemoryRouter><AddCropProgramDialog {...base} isAdmin programsRead={{ status: 'loaded', settingValue: null }}
      onConfirm={() => false} onClose={() => {}} /></MemoryRouter>);
    expect(screen.getByRole('link', { name: 'Open Crop Programs' })).toHaveAttribute('href', '/crop-programs');
  });

  it('focuses the crop program choice when the modal opens and returns focus to the opener', async () => {
    const opener = render(<button>Open crop programs</button>).getByRole('button');
    opener.focus();
    const { update } = openDialog();
    await waitFor(() => expect(programChoice()).toHaveFocus());
    update({ open: false });
    expect(opener).toHaveFocus();
  });

  it('disarms the program focus listener even when opening focus skips the group', async () => {
    openDialog();
    const group = screen.getByRole('group', { name: 'Saved crop programs' });
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    // Keep the one-time listener armed by sending the modal's opening focus elsewhere.
    group.removeAttribute('data-autofocus');
    cancel.setAttribute('data-autofocus', '');
    await act(async () => {
      await Promise.resolve();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    expect(cancel).toHaveFocus();
    act(() => group.focus());
    expect(group).toHaveFocus();
  });

  it.each(['loading', 'failed', 'empty'] as const)('focuses a named group when opening with %s programs', async (status) => {
    const reads = {
      loading: { status: 'loading' },
      failed: { status: 'failed', retry: vi.fn() },
      empty: { status: 'loaded', settingValue: null },
    } as const;
    openDialog({ programsRead: reads[status] });
    await waitFor(() => expect(screen.getByRole('group', { name: 'Saved crop programs' })).toHaveFocus());
  });

  it('hides staff notes in Customer view', () => {
    openDialog({ customerView: true, programsRead: { status: 'loaded', settingValue: JSON.stringify([program]) } });
    fireEvent.click(screen.getByRole('button', { name: /Crop program/ }));
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /Corn program/ }));
    expect(screen.getByRole('heading', { name: 'Pre-Emerge' })).toBeVisible();
    expect(screen.queryByText('(staff note, not printed)')).not.toBeInTheDocument();
  });

  it('selects the second of two identical names and IDs and shows the staff preview', () => {
    openDialog({ programsRead: { status: 'loaded', settingValue: JSON.stringify([
      program,
      null,
      { ...program, items: [{ ...row, rate: 64 }] },
      { ...program, name: 'Inactive program', is_active: false },
    ]) } });
    expect(screen.getByText('1 saved program could not be read. Ask an admin to check Crop Programs.')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /Crop program/ }));
    const list = within(screen.getByRole('listbox'));
    expect(list.getAllByText('Corn · 2027')).toHaveLength(2);
    expect(list.queryByText('Inactive program')).not.toBeInTheDocument();
    fireEvent.click(list.getAllByRole('option', { name: /Corn program/ })[1]);
    expect(screen.getByRole('heading', { name: 'Pre-Emerge' })).toBeVisible();
    expect(screen.getByText('Current product')).toBeVisible();
    expect(screen.getByText('2.5 Gal')).toBeVisible();
    expect(screen.getByText('64 fl oz/acre · $7.25/Gal')).toBeVisible();
    expect(screen.getByText('Total needs acres')).toBeVisible();
    expect(screen.getByText('(staff note, not printed)')).toBeVisible();
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/\$0\.00|\$2\.33|profit|margin|cost|Old product/i);
    fireEvent.change(acresBox(), { target: { value: '80' } });
    expect(screen.getByText('$290.00')).toBeVisible();
    expect(screen.getByText('Total:')).toBeInTheDocument();
  });

  it('formats very small rates as decimals', () => {
    openDialog({ programsRead: { status: 'loaded', settingValue: JSON.stringify([{ ...program, items: [{ ...row, rate: 1e-7 }] }]) } });
    pick();
    expect(screen.getByText('0.0000001 fl oz/acre · $7.25/Gal')).toBeVisible();
  });

  it.each([['seed', 'Unit'], ['each', 'Ea']] as const)('warns about fractional %s totals and still adds the line', (form, unit) => {
    const wholeItem = { ...product, product_name: 'Whole-item product', product_form: form, inventory_unit: unit, unit_size: unit };
    const { onConfirm, onClose } = openDialog({
      products: [wholeItem], conversions: [{ id: unit, unit, factor_oz: 1, unit_type: 'both', notes: null }],
      programsRead: { status: 'loaded', settingValue: JSON.stringify([{ ...program, items: [{ ...row, rate: 0.25, rate_unit: unit }] }]) },
    });
    const warning = "Whole-item product is sold by the whole item, so 0.25 can't be saved. Change the acres or rate after adding.";
    const summary = '1 product needs a whole number before Save.';
    pick();
    fireEvent.change(acresBox(), { target: { value: '1' } });
    expect(within(screen.getByRole('listitem')).getByText(warning)).toBeVisible();
    expect(confirmButton()).toHaveAccessibleDescription(expect.stringContaining(summary));
    expect(confirmButton()).toBeEnabled();

    fireEvent.change(acresBox(), { target: { value: '4' } });
    expect(screen.queryByText(/sold by the whole item/)).not.toBeInTheDocument();
    expect(screen.queryByText(summary)).not.toBeInTheDocument();

    fireEvent.change(acresBox(), { target: { value: '1' } });
    clickAfterReview();
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sections: [expect.objectContaining({ items: [expect.objectContaining({ total_units_needed: 0.25, acres: 1 })] })],
    }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it.each([
    [{ customerId: null }, 'Choose the customer first.'],
    [{ customerId: '' }, 'Choose the customer first.'],
    [{ tierApplied: false }, "Loading this customer's prices…"],
    [{ referenceDataReady: false, products: [] }, 'Products are still loading.'],
    [{ productsLoadFailed: true, products: [] }, 'Products could not be loaded. Reload the page.'],
    [{ products: [] }, 'No active products to add.'],
    [{ saving: true }, 'Wait for the save to finish.'],
  ] satisfies [Partial<Props>, string][])('guards Confirm with %j', (overrides, message) => {
    const { onConfirm } = openDialog(overrides);
    pick();
    expect(screen.getByText(message)).toBeVisible();
    expect(confirmButton()).toBeDisabled();
    expect(screen.queryByText(/Product no longer active or not found/)).not.toBeInTheDocument();
    fireEvent.keyDown(acresBox(), { key: 'Enter' });
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('blocks visible incomplete acres, describes the error, and clears it on blank', () => {
    const { onConfirm } = openDialog();
    pick();
    const acresStatus = document.getElementById(`${acresBox().id}-help`);
    expect(acresStatus).toHaveAttribute('role', 'status');
    expect(acresStatus).toHaveTextContent('Used for every product. You can change acres per line after adding.');
    for (const text of ['-', 'e', '5e', '-1']) {
      fireEvent.change(acresBox(), { target: { value: text } });
      expect(acresBox()).toHaveValue(text);
      expect(acresBox()).toHaveAttribute('aria-invalid', 'true');
      expect(acresBox()).toHaveAccessibleDescription('Enter acres as a number of 0 or more.');
      expect(acresBox()).toHaveClass('border-red-500');
      expect(acresBox()).not.toHaveClass('border-gray-300');
      expect(acresStatus).toHaveTextContent('Enter acres as a number of 0 or more.');
      expect(screen.queryByText(/Amount too large/)).not.toBeInTheDocument();
      expect(confirmButton()).toBeDisabled();
      clock += 400;
      fireEvent.keyDown(acresBox(), { key: 'Enter' });
    }
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.change(acresBox(), { target: { value: '' } });
    expect(acresBox()).toHaveAccessibleDescription('Used for every product. You can change acres per line after adding.');
    expect(acresBox()).not.toHaveClass('border-red-500');
    expect(acresStatus).toBeInTheDocument();
    expect(acresStatus).toHaveTextContent('Used for every product. You can change acres per line after adding.');
    clickAfterReview();
    const [result] = onConfirm.mock.calls[0];
    expect(result.quoteId).toBe(base.quoteId);
    const [line] = result.sections[0].items;
    expect(line).toMatchObject({ acres: null, total_units_needed: 0, total_price: 0 });
    expect(line).not.toHaveProperty('acres_source');
  });

  it('blocks a rounded-up acreage until the rep enters the intended amount', () => {
    const { onConfirm } = openDialog();
    pick();
    fireEvent.change(acresBox(), { target: { value: '0.0199999999999999999' } });
    expect(acresBox()).toHaveAccessibleDescription('Enter acres with fewer significant digits.');
    expect(confirmButton()).toBeDisabled();
    fireEvent.keyDown(acresBox(), { key: 'Enter' });
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.change(acresBox(), { target: { value: '0.02' } });
    fireEvent.click(confirmButton());
    expect(onConfirm.mock.calls[0][0].sections[0].items[0]).toMatchObject({ acres: 0.02, total_units_needed: 0.01 });
  });

  it('requires fresh confirmation when only the price per acre changes with blank acres', () => {
    const { update, onConfirm } = openDialog();
    pick();
    expect(screen.getByText('$1.81/acre')).toBeVisible();
    update({ conversions: [{ ...base.conversions[0], factor_oz: 64 }, base.conversions[1]] });
    fireEvent.click(confirmButton());
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByText('Prices or products changed. Check and confirm again.')).toBeVisible();
    clickAfterReview();
    expect(screen.getByText('$3.63/acre')).toBeVisible();
    expect(onConfirm.mock.calls[0][0].sections[0].items[0]).toMatchObject({ acres: null, price_per_acre: 3.63 });
  });

  it('accepts a trailing dot and confirms immediately after an acres edit', () => {
    const { onConfirm } = openDialog();
    pick();
    fireEvent.change(acresBox(), { target: { value: '0.' } });
    expect(acresBox()).toHaveAttribute('aria-invalid', 'false');
    expect(confirmButton()).toBeEnabled();
    fireEvent.change(acresBox(), { target: { value: '0.5' } });
    fireEvent.keyDown(acresBox(), { key: 'Enter' });
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onConfirm.mock.calls[0][0].sections[0].items[0]).toMatchObject({ acres: 0.5 });
  });

  it('keeps focus on acres when the typed amount is too large and then corrected', () => {
    openDialog();
    pick();
    const input = acresBox();
    act(() => input.focus());
    fireEvent.change(input, { target: { value: '1e2' } });
    expect(input).toHaveFocus();
    expect(confirmButton()).toBeEnabled();
    fireEvent.change(input, { target: { value: '1e20' } });
    expect(screen.getByText(/Amount too large/)).toBeVisible();
    expect(input).toHaveFocus();
    expect(confirmButton()).toBeDisabled();
    fireEvent.change(input, { target: { value: '1e2' } });
    expect(input).toHaveFocus();
    expect(confirmButton()).toBeEnabled();
  });

  it('lets a rep start with a decimal point without showing an error or allowing Confirm', () => {
    const { onConfirm } = openDialog();
    pick();
    const input = acresBox();
    input.focus();
    fireEvent.change(input, { target: { value: '.' } });
    expect(input).toHaveValue('.');
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute('aria-invalid', 'false');
    expect(input).toHaveAccessibleDescription('Used for every product. You can change acres per line after adding.');
    expect(confirmButton()).toBeDisabled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '.5' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onConfirm.mock.calls[0][0].sections[0].items[0]).toMatchObject({ acres: 0.5 });
  });

  it('confirms immediately after a program choice, even when a pricing block cleared', () => {
    const { update, onConfirm } = openDialog();
    pick();
    update({ referenceDataReady: false });
    update({ referenceDataReady: true });
    fireEvent.click(confirmButton());
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it('lists every skip and never confirms an all-skipped program', () => {
    const { onConfirm } = openDialog({
      programsRead: { status: 'loaded', settingValue: JSON.stringify([{ ...program, items: [
        ...Array.from({ length: 4 }, (_, index) => ({ ...row, product_id: `missing-${index}`, product_name: `Old product ${index}`, rate_unit: 'oz' })),
        { ...row, product_id: 'missing-4', product_name: 'Old product 4', rate_unit: 'Dry oz' },
      ] }]) },
    });
    pick();
    expect(screen.getAllByText(/Old product.*Product no longer active or not found/)).toHaveLength(5);
    expect(screen.getByText('Nothing in this program can be added yet. See the reasons above.')).toBeVisible();
    expect(screen.getAllByRole('listitem')[0]).toHaveClass('bg-amber-50', 'border-l-4', 'border-amber-500');
    expect(confirmButton()).toBeDisabled();
    fireEvent.click(confirmButton());
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('explains an empty program', () => {
    openDialog({ programsRead: { status: 'loaded', settingValue: JSON.stringify([{ ...program, items: [] }]) } });
    pick();
    expect(screen.getByText('This program has no products.')).toBeVisible();
    expect(confirmButton()).toBeDisabled();
  });

  it('rechecks on Enter, refuses a click on the replacement during review, and accepts one later click', () => {
    const { update, onConfirm } = openDialog();
    pick();
    fireEvent.change(acresBox(), { target: { value: '80' } });
    expect(screen.getByText('$145.00')).toBeVisible();
    const oldVersion = screen.getByText('$145.00').closest('[data-preview-version]')?.getAttribute('data-preview-version');
    update({ products: [{ ...product, tier1_price: 8 }] });
    expect(screen.getByText('$145.00')).toBeVisible();
    const oldButton = confirmButton();
    fireEvent.keyDown(acresBox(), { key: 'Enter' });
    expect(oldButton).not.toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByText('Prices or products changed. Check and confirm again.')).toBeVisible();
    expect(screen.getByText('$160.00').closest('[data-preview-version]')).not.toHaveAttribute('data-preview-version', oldVersion);
    clock += 399;
    fireEvent.click(confirmButton());
    expect(onConfirm).not.toHaveBeenCalled();
    const hint = screen.getByText('Check the preview, then confirm.');
    expect(hint.closest('[role="status"]')).toBe(screen.getByText('Prices or products changed. Check and confirm again.'));
    clock += 1;
    fireEvent.click(confirmButton(), { detail: 2 });
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onConfirm.mock.calls[0][0].sections[0].items[0]).toMatchObject({ total_price: 160, acres_source: 'typed' });
  });

  it('requires review when typing acres picks up a background price change', () => {
    const { update, onConfirm } = openDialog();
    pick();
    expect(screen.getByText('32 fl oz/acre · $7.25/Gal')).toBeVisible();
    update({ products: [{ ...product, tier1_price: 8 }] });
    expect(screen.getByText('32 fl oz/acre · $7.25/Gal')).toBeVisible();
    const input = acresBox();
    fireEvent.change(input, { target: { value: '8' } });
    fireEvent.change(input, { target: { value: '80' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByText('Prices or products changed. Check and confirm again.')).toBeVisible();
    expect(screen.getByText('$160.00')).toBeVisible();
    clickAfterReview();
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onConfirm.mock.calls[0][0].sections[0].items[0]).toMatchObject({ acres: 80, price_per_unit: 8, total_price: 160 });
  });

  it('restarts the required review when a block hides and then re-shows the preview', () => {
    const { update, onConfirm } = openDialog();
    pick();
    update({ products: [{ ...product, tier1_price: 8 }] });
    fireEvent.click(confirmButton());
    expect(screen.getByText('32 fl oz/acre · $8.00/Gal')).toBeVisible();
    clock += 300;
    update({ products: [], productsLoadFailed: true });
    expect(screen.queryByText('32 fl oz/acre · $8.00/Gal')).not.toBeInTheDocument();
    clock += 1000;
    update({ products: [{ ...product, tier1_price: 8 }] });
    expect(screen.getByText('32 fl oz/acre · $8.00/Gal')).toBeVisible();
    clock += 399;
    fireEvent.click(confirmButton());
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByText('Check the preview, then confirm.')).toBeVisible();
    clock += 1;
    fireEvent.click(confirmButton());
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it('clears visible acres on a tier-changing customer switch and clears a seen notice on edit', () => {
    const { update, onConfirm } = openDialog();
    pick();
    fireEvent.change(acresBox(), { target: { value: '5e' } });
    update({ customerId: 'other', tier: 2 });
    expect(acresBox()).toHaveValue('');
    expect(acresBox()).toHaveAccessibleDescription('Used for every product. You can change acres per line after adding.');
    expect(screen.getByText('32 fl oz/acre · $10.00/Gal')).toBeVisible();
    expect(screen.getByText('Prices or products changed. Check and confirm again.')).toBeVisible();
    expect(onConfirm).not.toHaveBeenCalled();
    clock += 400;
    fireEvent.change(acresBox(), { target: { value: '10' } });
    expect(screen.queryByText(/Prices or products changed/)).not.toBeInTheDocument();
    fireEvent.keyDown(acresBox(), { key: 'Enter' });
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onConfirm.mock.calls[0][0].sections[0].items[0]).toMatchObject({ acres: 10, total_price: 25 });
  });

  it('waits to count review time until addable rows return after a price change', () => {
    const { update, onConfirm } = openDialog();
    pick();
    const input = acresBox();
    fireEvent.change(input, { target: { value: '4.75e13' } });
    expect(confirmButton()).toBeEnabled();
    update({ products: [{ ...product, tier1_price: 8 }] });
    fireEvent.click(confirmButton());
    expect(screen.getByText(/Amount too large/)).toBeVisible();
    expect(screen.getByText(/Prices or products changed/)).toBeVisible();
    expect(confirmButton()).toBeDisabled();
    clock += 400;
    fireEvent.change(input, { target: { value: '80' } });
    expect(screen.getByText('$160.00')).toBeVisible();
    expect(screen.getByText(/Prices or products changed/)).toBeVisible();
    expect(confirmButton()).toBeEnabled();
    clock += 399;
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByText('Check the preview, then confirm.')).toBeVisible();
    clock += 1;
    fireEvent.click(confirmButton());
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onConfirm.mock.calls[0][0].sections[0].items[0]).toMatchObject({ acres: 80, total_price: 160 });
  });

  it('clears acres and requires fresh review when switching to a different customer at the same price', () => {
    const { update, onConfirm } = openDialog();
    pick();
    fireEvent.change(acresBox(), { target: { value: '80' } });
    expect(screen.getByText('$145.00')).toBeVisible();
    update({ customerId: 'other' });
    expect(acresBox()).toHaveValue('');
    expect(screen.getByText('32 fl oz/acre · $7.25/Gal')).toBeVisible();
    expect(screen.queryByText(/Prices or products changed/)).not.toBeInTheDocument();
    fireEvent.keyDown(acresBox(), { key: 'Enter' });
    expect(onConfirm).not.toHaveBeenCalled();
    clickAfterReview();
    expect(onConfirm.mock.calls[0][0].sections[0].items[0]).toMatchObject({ acres: null, price_per_unit: 7.25 });
  });

  it.each([true, false])('explains cleared acres for identical prices (tier ready immediately: %s)', (tierApplied) => {
    const { update } = openDialog();
    pick();
    fireEvent.change(acresBox(), { target: { value: '80' } });
    update({ customerId: 'other', tierApplied });
    if (!tierApplied) update({ customerId: 'other', tierApplied: true });
    const notice = 'Customer changed. Acres cleared. Check and confirm again.';
    expect(screen.getByText(notice)).toBeVisible();
    expect(screen.queryByText(/Prices or products changed/)).not.toBeInTheDocument();
    fireEvent.change(acresBox(), { target: { value: '40' } });
    expect(screen.queryByText(notice)).not.toBeInTheDocument();
  });

  it.each(['second', null])('keeps the reset notice across an intermediate customer %s', (customerId) => {
    const { update } = openDialog();
    pick();
    fireEvent.change(acresBox(), { target: { value: '80' } });
    update({ customerId, tierApplied: false });
    update({ customerId: 'third' });
    expect(acresBox()).toHaveValue('');
    expect(screen.getByText(/Acres cleared/)).toBeVisible();
    fireEvent.change(acresBox(), { target: { value: '30' } });
    expect(screen.queryByText(/Acres cleared/)).not.toBeInTheDocument();
  });

  it('removes the reset notice when a changed program list clears the selection', () => {
    const { update } = openDialog();
    pick();
    fireEvent.change(acresBox(), { target: { value: '80' } });
    update({ customerId: 'second' });
    expect(screen.getByText(/Acres cleared/)).toBeVisible();
    update({ customerId: 'second', programsRead: {
      status: 'loaded', settingValue: JSON.stringify([{ ...program, name: 'Replacement' }]),
    } });
    expect(screen.queryByText(/Acres cleared/)).not.toBeInTheDocument();
  });

  it('does not report a reset for blank acres', () => {
    const { update } = openDialog();
    pick();
    update({ customerId: 'other' });
    expect(screen.queryByText(/Acres cleared/)).not.toBeInTheDocument();
  });

  it('does not report a reset after the rep has reentered acres while prices load', () => {
    const { update } = openDialog();
    pick();
    fireEvent.change(acresBox(), { target: { value: '80' } });
    update({ customerId: 'other', tierApplied: false });
    fireEvent.change(acresBox(), { target: { value: '20' } });
    update({ customerId: 'other' });
    expect(acresBox()).toHaveValue('20');
    expect(screen.queryByText(/Acres cleared/)).not.toBeInTheDocument();
  });

  it('waits for the new customer’s applied tier before rebuilding the preview and accepting a new Confirm', () => {
    const { update, onConfirm } = openDialog();
    pick();
    fireEvent.change(acresBox(), { target: { value: '80' } });
    update({ customerId: 'other', tierApplied: false });
    expect(acresBox()).toHaveValue('');
    expect(screen.getByText("Loading this customer's prices…")).toBeVisible();
    expect(screen.queryByText('32 fl oz/acre · $7.25/Gal')).not.toBeInTheDocument();
    expect(confirmButton()).toBeDisabled();
    fireEvent.keyDown(acresBox(), { key: 'Enter' });
    expect(onConfirm).not.toHaveBeenCalled();
    update({ customerId: 'other', tierApplied: true, tier: 2 });
    expect(screen.getByText(/Acres cleared/)).toBeVisible();
    expect(screen.getByText('32 fl oz/acre · $10.00/Gal')).toBeVisible();
    expect(screen.getByText('Prices or products changed. Check and confirm again.')).toBeVisible();
    fireEvent.click(confirmButton());
    expect(onConfirm).not.toHaveBeenCalled();
    clickAfterReview();
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onConfirm.mock.calls[0][0].sections[0].items[0]).toMatchObject({ acres: null, price_per_unit: 10 });
  });

  it('restores Confirm focus on a customer change with prices ready', () => {
    const { update } = openDialog();
    pick();
    const before = confirmButton();
    before.focus();
    update({ customerId: 'other', tier: 2 });
    expect(before).not.toBeInTheDocument();
    expect(confirmButton()).toHaveFocus();
  });

  it('keeps the price notice clear when a customer switch returns to the same preview', () => {
    const { update } = openDialog();
    pick();
    update({ customerId: 'other', tierApplied: false });
    update({ customerId: base.customerId, tierApplied: true });
    expect(screen.getByText('32 fl oz/acre · $7.25/Gal')).toBeVisible();
    expect(screen.queryByText(/Prices or products changed/)).not.toBeInTheDocument();
  });

  it('keeps focus in the modal and announces the refreshed inactive-product skip', () => {
    const { update, onConfirm } = openDialog();
    pick();
    update({ products: [{ ...product, is_active: false }, { ...product, id: 'still-active' }] });
    confirmButton().focus();
    clickAfterReview();
    expect(screen.getByText(/Item 1 · Old product · Product no longer active or not found/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(screen.getByText(/Prices or products changed/)).toHaveAttribute('role', 'status');
    expect(confirmButton()).toBeDisabled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('moves focus to the replacement Confirm when the refreshed version can still be added', () => {
    const { update } = openDialog();
    pick();
    const before = confirmButton();
    const statuses = screen.getAllByRole('status');
    before.focus();
    update({ products: [{ ...product, tier1_price: 8 }] });
    clickAfterReview();
    expect(before).not.toBeInTheDocument();
    expect(confirmButton()).toHaveFocus();
    expect(statuses).toContain(screen.getByText(/Prices or products changed/));
  });

  it.each([
    ['Confirm', { saving: true }],
    ['acres', { saving: true }],
    ['Confirm', { programsRead: { status: 'loading' } }],
    ['acres', { programsRead: { status: 'loading' } }],
  ] satisfies [string, Partial<Props>][])('moves focus from %s to Cancel when blocked by %j', (focused, change) => {
    const { update } = openDialog();
    pick();
    const active = focused === 'Confirm' ? confirmButton() : acresBox();
    active.focus();
    expect(active).toHaveFocus();
    const oldConfirm = confirmButton();
    update(change);
    expect(oldConfirm).not.toBeInTheDocument();
    expect(confirmButton()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  });

  it('refreshes an all-skipped preview when reference data becomes ready', () => {
    const { update } = openDialog({ referenceDataReady: false });
    pick();
    expect(screen.getByText('Products are still loading.')).toBeVisible();
    update({ referenceDataReady: true, products: [{ ...product, inventory_unit: 'Unknown' }] });
    expect(screen.getByText(/Product's stock unit can't be used/)).toBeVisible();
    expect(confirmButton()).toBeDisabled();
    update({ referenceDataReady: false });
    update({ referenceDataReady: true });
    expect(screen.getByText('Current product')).toBeVisible();
    expect(confirmButton()).toBeEnabled();
  });

  it('suppresses the price notice while blocked and clears it when the rep changes programs', () => {
    const programsRead = { status: 'loaded', settingValue: JSON.stringify([program, { ...program, name: 'Other' }]) } as const;
    const { update } = openDialog({ programsRead });
    pick();
    update({ customerId: 'new', tier: 2, saving: true });
    expect(screen.getByText('Wait for the save to finish.')).toBeVisible();
    expect(screen.queryByText(/Prices or products changed/)).not.toBeInTheDocument();
    update({ customerId: 'new', tier: 2, saving: false });
    expect(screen.getByText(/Prices or products changed/)).toBeVisible();
    pick('Other');
    expect(screen.queryByText(/Prices or products changed/)).not.toBeInTheDocument();
  });

  it('does not show a price notice on customer change if the old preview had no accepted rows', () => {
    const { update } = openDialog({ products: [{ ...product, id: 'other' }] });
    pick();
    expect(confirmButton()).toBeDisabled();
    update({ customerId: 'new' });
    expect(screen.queryByText(/Prices or products changed/)).not.toBeInTheDocument();
  });

  it('clears the selected program when the saved settings content changes', () => {
    const { update, onConfirm } = openDialog();
    pick();
    const oldButton = confirmButton();
    oldButton.focus();
    update({ programsRead: { status: 'loaded', settingValue: JSON.stringify([{ ...program, items: [{ ...row, rate: 64 }] }]) } });
    expect(screen.queryByRole('heading', { name: 'Pre-Emerge' })).not.toBeInTheDocument();
    expect(programChoice()).toHaveTextContent('Choose a program…');
    expect(confirmButton()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(onConfirm).not.toHaveBeenCalled();
    pick();
    expect(screen.getByText('64 fl oz/acre · $7.25/Gal')).toBeVisible();
  });

  it('retains the selection, acres, and preview through a failed read and same-content retry', () => {
    const retry = vi.fn();
    const { update, onConfirm } = openDialog();
    pick();
    fireEvent.change(acresBox(), { target: { value: '80' } });
    update({ programsRead: { status: 'loading' } });
    update({ programsRead: { status: 'failed', retry } });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(retry).toHaveBeenCalledOnce();
    update({ programsRead: { status: 'loading' } });
    update({ programsRead: { status: 'loaded', settingValue: JSON.stringify([program]) } });
    expect(programChoice()).toHaveTextContent('Corn program');
    expect(programChoice()).toHaveFocus();
    expect(acresBox()).toHaveValue('80');
    expect(screen.getByText('$145.00')).toBeVisible();
    fireEvent.click(confirmButton());
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByText('Check the preview, then confirm.')).toBeVisible();
    clickAfterReview();
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it('allows retry after a refused append and only one successful append per opening', () => {
    const { update, onConfirm, onClose } = openDialog();
    onConfirm.mockReturnValueOnce(false);
    pick();
    clickAfterReview();
    expect(screen.getByText("This quote can't be changed right now. Close this window and reload the quote.")).toBeVisible();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(confirmButton());
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(screen.getByText('Check the preview, then confirm.').closest('[role="status"]'))
      .toBe(screen.getByText("This quote can't be changed right now. Close this window and reload the quote."));
    clickAfterReview();
    clickAfterReview();
    expect(onConfirm).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledOnce();
    update({ open: false });
    update({ open: true });
    pick();
    clickAfterReview();
    expect(onConfirm).toHaveBeenCalledTimes(3);
  });

  it('keeps the refused Confirm notice through acres edits and clears it on reopening', () => {
    const { update, onConfirm, onClose } = openDialog();
    const notice = "This quote can't be changed right now. Close this window and reload the quote.";
    onConfirm.mockReturnValueOnce(false);
    pick();
    fireEvent.click(confirmButton());
    expect(screen.getByText(notice)).toBeVisible();

    clock += 400;
    fireEvent.change(acresBox(), { target: { value: '80' } });
    expect(screen.getByText('$145.00')).toBeVisible();
    expect(screen.getByText(notice)).toBeVisible();
    fireEvent.change(acresBox(), { target: { value: 'abc' } });
    expect(acresBox()).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText(notice)).toBeVisible();
    expect(onConfirm).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledOnce();
    update({ open: false });
    update({ open: true });
    pick();
    expect(screen.queryByText(notice)).not.toBeInTheDocument();
  });

  it('ignores repeat Enter on both the Acres box and the Confirm button', () => {
    const { onConfirm } = openDialog();
    pick();
    clock += 400;
    expect(fireEvent.keyDown(acresBox(), { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(confirmButton(), { key: 'Enter', repeat: true })).toBe(false);
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.keyDown(acresBox(), { key: 'Enter' });
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it('blocks queued Confirm after Cancel while still mounted and requests close only once', () => {
    const { onConfirm, onClose, update } = openDialog();
    pick();
    const queued = confirmButton();
    clock += 400;
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(queued).toBeInTheDocument();
    expect(queued).toBeEnabled();
    fireEvent.click(queued);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    update({ canEdit: false });
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('creates draft keys without a secure-context randomUUID', () => {
    const randomUUID = vi.spyOn(crypto, 'randomUUID').mockImplementation(() => { throw new Error('Unavailable on HTTP'); });
    const { onConfirm } = openDialog();
    pick();
    clickAfterReview();
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onConfirm.mock.calls[0][0].sections[0]._key).toMatch(/^crop-program-\d+-\d+$/);
    expect(randomUUID).not.toHaveBeenCalled();
  });

  it.each([{ quoteId: 'another-quote' }, { canEdit: false }])('closes and invalidates queued Confirm on %j', (change) => {
    const { update, onConfirm, onClose } = openDialog();
    pick();
    const oldButton = confirmButton();
    update(change);
    fireEvent.click(oldButton);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    update({});
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
