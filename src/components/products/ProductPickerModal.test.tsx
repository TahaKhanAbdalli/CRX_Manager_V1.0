import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import ProductPickerModal from './ProductPickerModal';
import type { Product } from '../../types';

vi.mock('../../lib/productParents', () => ({ useProductParents: () => ({ index: new Map() }) }));
vi.mock('./CostAgeDot', () => ({ CostAgeDot: () => null }));
vi.mock('../../lib/productUseTimings', () => ({
  listProductUseTimingOptions: vi.fn(async () => [
    { code: 'pre_emerge_soybean', label: 'Pre-Emerge Soybean', is_active: true },
    { code: 'post_emerge_corn', label: 'Post-Emerge Corn', is_active: true },
    { code: 'volunteer_corn', label: 'Volunteer Corn', is_active: true },
  ]),
}));

const product = (id: string, category: string, use_timings: string[]) =>
  ({ id, product_name: id, sku: null, category, vendor: null, use_timings }) as unknown as Product;
const products = [
  product('Soy Pre', 'Herbicide', ['pre_emerge_soybean']),
  product('Corn Post', 'Herbicide', ['post_emerge_corn']),
  product('Fungi', 'Fungicide', []),
];

describe('ProductPickerModal', () => {
  it('narrows by a product timing tag, offering only timings some product carries (Mason 2026-12-15)', async () => {
    const onPick = vi.fn();
    render(<ProductPickerModal open onClose={vi.fn()} products={products} onPick={onPick} keepOpen={false} onKeepOpenChange={vi.fn()} />);
    const timing = await screen.findByRole('group', { name: 'Product timing' });
    expect(within(timing).getAllByRole('button').map((b) => b.textContent)).toEqual(['Any', 'Pre-Emerge Soybean', 'Post-Emerge Corn']);
    fireEvent.click(within(timing).getByRole('button', { name: 'Pre-Emerge Soybean' }));
    expect(screen.queryByText('Corn Post')).not.toBeInTheDocument();
    expect(screen.queryByText('Fungi')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Soy Pre'));
    expect(onPick).toHaveBeenCalledWith(products[0]);
  });

  it('combines category and timing and says what narrowed an empty list', async () => {
    render(<ProductPickerModal open onClose={vi.fn()} products={products} onPick={vi.fn()} keepOpen={false} onKeepOpenChange={vi.fn()} />);
    fireEvent.click(within(await screen.findByRole('group', { name: 'Product timing' })).getByRole('button', { name: 'Post-Emerge Corn' }));
    fireEvent.click(within(screen.getByRole('group', { name: 'Product category' })).getByRole('button', { name: 'Fungicide' }));
    expect(screen.getByText('No products found in Fungicide · Post-Emerge Corn. Try All and Any timing.')).toBeInTheDocument();
  });
});
