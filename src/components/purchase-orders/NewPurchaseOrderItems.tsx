import { Plus, Trash2 } from 'lucide-react';
import Card, { CardHeader } from '../ui/Card';
import Button from '../ui/Button';
import { ProductOptionDetails, type ProductOptionPresentationModel } from '../products/ProductOptionPresentation';
import type { POItemDraft, Product } from '../../types';
import { parsePurchaseOrderUnitCostDollars, purchaseOrderCentsToDollars, purchaseOrderLineTotalCents } from '../../lib/purchaseOrderMoney';
import { formatUSD as fmt } from '../../lib/money';
import { receiptUnitWarning } from '../../lib/usableReceiving';

type PickerProduct = Product & ProductOptionPresentationModel;

interface NewPurchaseOrderItemsProps {
  items: POItemDraft[];
  products: PickerProduct[];
  isAdmin: boolean;
  totalCost: number;
  addItem: () => void;
  removeItem: (key: string) => void;
  updateItem: (key: string, field: keyof POItemDraft, value: string | number) => void;
  selectProduct: (key: string) => void;
}

export default function NewPurchaseOrderItems({
  items, products, isAdmin, totalCost,
  addItem, removeItem, updateItem, selectProduct,
}: NewPurchaseOrderItemsProps) {
  return (
    <Card padding={false}>
      <div className="p-5">
        <div className="flex items-center justify-between mb-4">
          <CardHeader title="Line" accent="Items" />
          <Button variant="ghost" size="sm" icon={<Plus className="w-3 h-3" />} showChevron={false} onClick={addItem}>
            Add Item
          </Button>
        </div>

        {items.length === 0 ? (
          <p className="text-sm text-secondary text-center py-6">
            No items added.{' '}
            <button onClick={addItem} className="text-crx-green hover:underline font-medium">
              Add one
            </button>
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100 text-left text-xs text-secondary uppercase tracking-wide">
                  <th className="px-4 py-3 font-medium min-w-[220px]">Product</th>
                  <th className="px-4 py-3 font-medium w-28">Qty</th>
                  {isAdmin && <th className="px-4 py-3 font-medium w-32">Unit Cost</th>}
                  <th className="px-4 py-3 font-medium w-24">Unit</th>
                  {isAdmin && <th className="px-4 py-3 font-medium w-32">Line Total</th>}
                  <th className="px-4 py-3 font-medium w-10" />
                </tr>
              </thead>
              <tbody>
                {items.map((item) => {
                  const product = products.find((candidate) => candidate.id === item.product_id);
                  const unitCost = parsePurchaseOrderUnitCostDollars(item.unit_cost);
                  return (
                    <tr key={item.key} className="border-b border-gray-50 hover:bg-crx-green-tint transition-colors">
                      <td className="px-4 py-3">
                        {product ? (
                          <button onClick={() => selectProduct(item.key)} className="text-left">
                            <p className="font-medium text-nav-dark">{product.product_name}</p>
                            <ProductOptionDetails product={product} />
                            <span className="block text-xs text-amber-800">{receiptUnitWarning(item.unit_size, product.inventory_unit)}</span>
                          </button>
                        ) : (
                          <button onClick={() => selectProduct(item.key)} className="text-crx-green hover:underline font-medium text-sm">
                            Select Product
                          </button>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <input type="number" aria-label={`Quantity for ${product?.product_name || 'line'}`}
                          value={item.quantity_ordered} onChange={(event) => updateItem(item.key, 'quantity_ordered', event.target.value)}
                          min="0" step="any" className="w-full px-2 py-1.5 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-crx-green/30 focus:border-crx-green" />
                      </td>
                      {isAdmin && (
                        <td className="px-4 py-3">
                          <input type="text" inputMode="decimal" aria-label={`Unit cost for ${product?.product_name || 'line'}`}
                            aria-invalid={!!item.product_id && unitCost === null} value={item.unit_cost}
                            onChange={(event) => updateItem(item.key, 'unit_cost', event.target.value)}
                            className={`w-full px-2 py-1.5 text-sm border rounded-lg focus:outline-none focus:ring-1 focus:ring-crx-green/30 focus:border-crx-green ${item.product_id && unitCost === null ? 'border-red-400' : 'border-gray-200'}`} />
                        </td>
                      )}
                      <td className="px-4 py-3">
                        <input type="text" value={item.unit_size} onChange={(event) => updateItem(item.key, 'unit_size', event.target.value)}
                          className="w-full px-2 py-1.5 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-crx-green/30 focus:border-crx-green"
                          placeholder="Gal" />
                      </td>
                      {isAdmin && (
                        <td className="px-4 py-3 font-mono text-nav-dark">
                          {unitCost === null ? '—' : fmt(purchaseOrderCentsToDollars(
                            purchaseOrderLineTotalCents(Number(item.quantity_ordered), unitCost)))}
                        </td>
                      )}
                      <td className="px-4 py-3">
                        {items.length > 1 && (
                          <button onClick={() => removeItem(item.key)} className="p-1 rounded text-gray-400 hover:text-red-500 hover:bg-red-50 transition-colors"
                            aria-label="Remove line item">
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              {isAdmin && (
                <tfoot>
                  <tr className="border-t border-gray-200">
                    <td colSpan={4} className="px-4 py-3 text-right font-medium text-secondary">Total</td>
                    <td className="px-4 py-3 font-mono font-semibold text-nav-dark">
                      {items.some((item) => item.product_id && parsePurchaseOrderUnitCostDollars(item.unit_cost) === null) ? '—' : fmt(totalCost)}
                    </td>
                    <td />
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        )}
      </div>
    </Card>
  );
}
