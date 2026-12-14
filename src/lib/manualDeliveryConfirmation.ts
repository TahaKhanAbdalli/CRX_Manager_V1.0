import { supabase } from './db';

const unavailable = 'This confirmation cannot be prepared because the delivery history could not be established. Contact an administrator. If a receipt was held earlier, it may remain on "Customer receipts to check" and the server may not send it.';

type Trip = { id: string; status: string; completed_at: string | null; updated_at: string; customer_id: string; delivery_number: string; signed_by: string | null; completion_evidence: string | null };
type Line = { id: string; quantity: number; quantity_delivered: number | null; product: { product_name: string } | null; delivery: Trip };

export function manualReceiptSigner(trip: Trip) {
  return trip.signed_by && trip.completion_evidence !== 'no_proof' ? trip.signed_by : null;
}

// Parent and lines come from one server statement; an exact count catches a limited response.
export async function readManualConfirmation(deliveryId: string, customerId: string) {
  const { data, error, count } = await supabase.from('delivery_items')
    .select('id, quantity, quantity_delivered, product:products(product_name), delivery:deliveries!inner(id, status, completed_at, updated_at, customer_id, delivery_number, signed_by, completion_evidence)', { count: 'exact' })
    .eq('delivery_id', deliveryId);
  const lines = data as unknown as Line[] | null;
  if (error || !lines?.length || count !== lines.length) throw new Error(unavailable);
  const trip = lines[0].delivery;
  if (!trip || trip.id !== deliveryId || trip.customer_id !== customerId || trip.status !== 'completed' || !trip.completed_at || !trip.updated_at || lines.some((line) =>
    !line.delivery || line.delivery.id !== trip.id || line.delivery.completed_at !== trip.completed_at || line.delivery.updated_at !== trip.updated_at ||
    typeof line.quantity !== 'number' || !Number.isFinite(line.quantity) || line.quantity <= 0 ||
    typeof line.quantity_delivered !== 'number' || !Number.isFinite(line.quantity_delivered) ||
    line.quantity_delivered < 0 || line.quantity_delivered > line.quantity
  ) || lines.every((line) => line.quantity_delivered === 0)) throw new Error(unavailable);
  return { trip, lines, isPartial: lines.some((line) => line.quantity_delivered! < line.quantity) };
}

type Prepared = Awaited<ReturnType<typeof readManualConfirmation>>;
// deliveries.updated_at has no touch trigger, so compare the trip and every line, not one timestamp.
const tripFingerprint = ({ trip, lines }: Prepared) => JSON.stringify([
  trip.status, trip.completed_at, trip.updated_at, trip.delivery_number, trip.signed_by, trip.completion_evidence,
  lines.map((line) => JSON.stringify([line.id, line.quantity, line.quantity_delivered, line.product?.product_name ?? null])).sort(),
]);

export async function assertManualTripCurrent(prepared: Prepared, customerId: string) {
  const again = await readManualConfirmation(prepared.trip.id, customerId).catch(() => null);
  if (!again || tripFingerprint(again) !== tripFingerprint(prepared)) {
    throw new Error('Delivery changed or could not be checked. Reload before sending a confirmation.');
  }
}
