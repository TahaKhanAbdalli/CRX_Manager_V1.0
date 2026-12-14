import type { UsableReceivingCondition } from '../types';
import { Sentry } from './sentry';
import { toSentryError } from './sentryError';
import { exactDecimalSum } from './chemCalculator';
import { supabase } from './db';

export function receivingUnit(
  product?: { inventory_unit?: string | null; unit_size?: string | null } | null,
  lineUnit?: string | null,
) {
  const stock = product?.inventory_unit?.trim();
  const line = lineUnit?.trim();
  return line && line.toLowerCase() !== stock?.toLowerCase() ? line : stock || product?.unit_size?.trim() || '';
}

export function receiptUnitWarning(poUnit?: string | null, stockUnit?: string | null) {
  const po = poUnit?.trim();
  const stock = stockUnit?.trim();
  if (!po || !stock || po.toLowerCase() === stock.toLowerCase()) return null;
  return `PO unit: ${po}. Stock unit: ${stock}. Check the quantity in stock units. CRX validates the labels without conversion.`;
}

export function sumReceiptQuantities(values: number[]) {
  const total = exactDecimalSum(values);
  return total ? Number(`${total.coefficient}e-${total.scale}`) : NaN;
}

// Fresh submissions only. A committed retry already reduced these balances.
export async function checkShortBalances(
  items: { po_item_id: string; condition: string; quantity: number }[],
  filledBySplit: string[] = [],
) {
  const shorts = items.filter(item => item.condition === 'short' || filledBySplit.includes(item.po_item_id));
  if (!shorts.length) return null;
  const unavailable = 'Could not verify the PO balance.';
  let data;
  try {
    const result = await supabase.from('purchase_order_items')
      .select('id, quantity_ordered, quantity_received')
      .in('id', shorts.map(item => item.po_item_id));
    if (result.error) throw result.error;
    data = result.data;
  } catch (error) {
    Sentry.captureException(toSentryError(error), { tags: { source: 'fetch', action: 'check_short_balances' } });
    return unavailable;
  }
  for (const item of shorts) {
    const line = data?.find(row => row.id === item.po_item_id);
    const balance = line && exactDecimalSum([line.quantity_ordered, -line.quantity_received, -item.quantity]);
    if (!balance) return unavailable;
    if (item.condition === 'good' && balance.coefficient !== 0n) return 'The PO balance changed on a filled line. Match this shipment again.';
    if (item.condition === 'short' && balance.coefficient <= 0n) return 'The PO balance changed. Review the order and choose Good if no balance will remain.';
  }
  return null;
}

export const CHANGED_RECEIPT_HELP = 'Receiving activity changed in another tab. Check receiving history before entering these goods again.';
export const ENDED_RECEIPT_HELP = 'This saved request is no longer pending. Reload and check receiving history before entering another shipment.';

export const USABLE_RECEIVING_CONDITIONS: { value: UsableReceivingCondition; label: string }[] = [
  { value: 'good', label: 'Good' },
  { value: 'short', label: 'Short' },
];

export function isUsableReceivingCondition(condition: string): condition is UsableReceivingCondition {
  return USABLE_RECEIVING_CONDITIONS.some((option) => option.value === condition);
}

export const USABLE_RECEIVING_HELP = 'Enter only usable goods. Use Good for planned partial shipments. Choose Short when fewer usable goods arrived than expected and a balance remains. Filled lines are Good. Set aside damaged goods, wrong products, and mixed goods. Report them using Create Task on the purchase order.';

const BLOCKED_RECEIPT_HELP = 'Check receiving history with an admin before recording these goods again. Use the clear option here once the retry window ends.';

export function blockedRetryMessage(
  items: { condition: string }[] = [],
  sourceItems: { product_id: string }[] = [],
) {
  const retired = items.filter(item => !isUsableReceivingCondition(item.condition))
    .map(item => item.condition?.replace(/_/g, ' ') || 'unknown');
  if (retired.length) {
    return `This saved receipt includes a condition that is no longer accepted (${[...new Set(retired)].join(', ')}). ${BLOCKED_RECEIPT_HELP}`;
  }
  if (new Set(sourceItems.map((item) => item.product_id)).size !== sourceItems.length) {
    return `This saved receipt contains repeated products with potentially incorrect lot details. ${BLOCKED_RECEIPT_HELP}`;
  }
  return null;
}
