import { Link } from 'react-router-dom';
import Card, { CardHeader } from '../ui/Card';
import { LoadFailedState } from '../ui/EmptyState';
import { useAuth } from '../../contexts/AuthContext';
import { assertRpcResult, supabase } from '../../lib/db';
import { exactDecimalSum, type ExactDecimal } from '../../lib/chemCalculator';
import { useLoad } from '../../hooks/useLoad';
import { hasPageAccess } from '../../lib/pagePermissions';
import { validateInventoryPositionShape } from '../../lib/inventoryPositionValidator';
import type { InventoryPositionRow } from '../../types';

function formatExactQuantity(value: ExactDecimal): string {
  const negative = value.coefficient < 0n;
  const absolute = negative ? -value.coefficient : value.coefficient;
  const divisor = 10n ** BigInt(value.scale);
  const whole = (absolute / divisor).toString();
  const fraction = value.scale > 0
    ? (absolute % divisor).toString().padStart(value.scale, '0').replace(/0+$/, '')
    : '';
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

function inventoryUnit(row: InventoryPositionRow): string {
  return row.inventory_unit || row.unit_size || '—';
}

interface ProductStockCardProps {
  productId: string;
  isActive: boolean;
}

export default function ProductStockCard({ productId, isActive }: ProductStockCardProps) {
  const { deniedPages } = useAuth();

  if (deniedPages?.includes('inventory')) return null;

  return <ProductStockCardContent productId={productId} isActive={isActive} />;
}

// Office can open Product Detail but not the Inventory page (appPages: admin and sales_rep).
function OpenInInventoryLink({ productId }: { productId: string }) {
  const { role, deniedPages } = useAuth();
  if (!hasPageAccess(role, deniedPages ?? [], 'inventory')) return null;
  return (
    <Link to={`/inventory?product=${productId}`} className="inline-flex min-h-11 items-center text-sm font-medium text-crx-green underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-crx-green">
      Open in Inventory
    </Link>
  );
}

async function readProductStock(productId: string) {
  const { data, error } = await supabase.rpc('get_inventory_position');
  const asOf = new Date();
  if (error) throw error;
  const positions = assertRpcResult<InventoryPositionRow[]>(data, 'get_inventory_position');
  validateInventoryPositionShape(positions);
  const rows = positions
    .filter((row) => row.product_id === productId)
    .sort((left, right) =>
      (left.location?.trim() || '').localeCompare(right.location?.trim() || ''),
    );
  return { rows, asOf };
}

function ProductStockCardContent({ productId }: ProductStockCardProps) {
  const stock = useLoad(productId, () => readProductStock(productId), {
    report: { tags: { source: 'fetch', page: 'product-stock-card' } },
  });
  // A failed or running refresh never shows the old counts as current.
  const failed = stock.status === 'failed' || (stock.status === 'loaded' && stock.stale && !stock.refreshing);
  const shown = stock.status === 'loaded' && !stock.stale && !stock.refreshing ? stock.data : null;
  const rows = shown?.rows ?? [];
  const asOf = shown?.asOf ?? null;

  const canShowTotal = rows.length >= 2 && rows.every((row) =>
    (row.inventory_unit || row.unit_size) === (rows[0].inventory_unit || rows[0].unit_size)
    && row.unit_size === rows[0].unit_size,
  );
  const total = canShowTotal
    ? exactDecimalSum(rows.map((row) => row.quantity_available))
    : null;

  return (
    <Card>
      <CardHeader title="Stock" accent="& Reorder" />
      {failed ? (
        <LoadFailedState title="Stock could not be loaded" onRetry={() => { void stock.reload(); }} />
      ) : !shown ? (
        <p className="text-sm text-secondary" role="status">Loading stock…</p>
      ) : (
        <div className="space-y-4">
          {rows.length === 0 ? (
            <p className="text-sm text-secondary">
              No stock recorded for this product.
            </p>
          ) : (
            <>
              <div className="space-y-3">
                {rows.map((row, index) => (
                  <div key={`${row.inventory_id ?? 'on-order'}-${index}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-gray-100 pb-3 text-sm">
                    <span className="font-medium text-nav-dark">
                      <span>{row.location?.trim() || 'No location'}</span>
                    </span>
                    {row.inventory_id === null ? (
                      <>
                        <span className="text-secondary">No stock on hand.</span>
                        <span className="text-secondary">
                          On order: <span className="font-medium tabular-nums text-nav-dark">{row.quantity_on_order} {inventoryUnit(row)}</span>
                        </span>
                      </>
                    ) : (
                      <span className="text-secondary">
                        On hand: <span className="font-medium tabular-nums text-nav-dark">{row.quantity_available} {inventoryUnit(row)}</span>
                      </span>
                    )}
                    <span className="text-secondary">
                      Reorder point: <span className="font-medium tabular-nums text-nav-dark">{row.reorder_point === 0 ? 'Not set' : row.reorder_point}</span>
                    </span>
                    {row.is_low_stock && (
                      <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs font-semibold text-red-700">
                        Needs Reorder
                      </span>
                    )}
                  </div>
                ))}
              </div>
              {total !== null && (
                <p className="text-sm font-semibold tabular-nums text-nav-dark">
                  Total on hand: {formatExactQuantity(total)} {inventoryUnit(rows[0])}
                </p>
              )}
            </>
          )}
          {asOf && (
            <p className="text-xs text-secondary">
              As of {new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(asOf)}
            </p>
          )}
          <OpenInInventoryLink productId={productId} />
        </div>
      )}
    </Card>
  );
}
