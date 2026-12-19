import { useState } from 'react';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import { ProductSearchResultRow } from '../products/ProductSearchResultRow';
import type { ProductOptionPresentationModel } from '../products/ProductOptionPresentation';
import { formatUSD as fmt } from '../../lib/money';
import type { Product } from '../../types';

export type PickerProduct = Product & ProductOptionPresentationModel;

interface NewPurchaseOrderProductPickerProps {
  open: boolean;
  products: PickerProduct[];
  isAdmin: boolean;
  productsLoadFailed: boolean;
  onSelect: (product: PickerProduct) => void;
  onClose: () => void;
}

export default function NewPurchaseOrderProductPicker({
  open,
  products,
  isAdmin,
  productsLoadFailed,
  onSelect,
  onClose,
}: NewPurchaseOrderProductPickerProps) {
  const [query, setQuery] = useState('');
  const normalizedQuery = query.trim().toLowerCase();
  const filteredProducts = products.filter((product) => !normalizedQuery
    || product.product_name.toLowerCase().includes(normalizedQuery)
    || !!product.sku?.toLowerCase().includes(normalizedQuery)
    || !!product.vendor?.toLowerCase().includes(normalizedQuery));

  return (
    <Modal open={open} title="Select Product" onClose={onClose}
      footer={<Button variant="secondary" onClick={onClose}>Cancel</Button>}>
      <input
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green mb-3"
        placeholder="Search by name, SKU, or vendor..."
        data-autofocus
        aria-label="Search products"
      />
      <div className="max-h-64 overflow-y-auto divide-y divide-gray-50">
        {filteredProducts.length === 0 ? (
          <p className="text-sm text-secondary py-4 text-center">
            {productsLoadFailed ? 'Products could not be loaded. Close this and use Retry.' : 'No products found'}
          </p>
        ) : filteredProducts.map((product) => (
          <ProductSearchResultRow
            key={product.id}
            product={product}
            onClick={() => onSelect(product)}
            trailing={isAdmin ? fmt(product.current_cost || 0) : undefined}
          />
        ))}
      </div>
    </Modal>
  );
}
