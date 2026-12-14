import { customerSuppliedFromSourceVendor, type JobSourceVendor } from './jobSourcedFrom';
import { centsTimesQuantity, quantityTimesDollarsCents } from './money';
import { priceTextInLineUnit } from './chemCalculator';

export interface JobChemicalPayloadSource {
  product_id: string;
  quantity: string;
  unit: string;
  rate_per_acre: string;
  rate_unit: string;
  cost_per_unit_cents: string;
  catalog_cost_per_line_unit_dollars?: string | null;
  cost_manually_entered?: boolean;
  cost_from_catalog?: boolean;
  price_per_unit_cents: string;
  diluent_rate: string;
  rei_hours: string;
  phi_days: string;
  warehouse: string;
  vendor: string;
  customer_supplied: boolean;
  /** The saved job_chemicals id; a batch save sends it so the line keeps its id (lane A). */
  id?: string;
  source_vendor_id?: string | null;
  /** F06: which field the operator typed ('rate' | 'qty'); undefined = unknown. */
  driver?: 'rate' | 'qty';
}

export function jobChemicalCostFromRecord(line: {
  cost_per_unit_cents?: number | null;
  catalog_cost_per_line_unit_dollars?: string | null;
}): Pick<JobChemicalPayloadSource, 'cost_per_unit_cents' | 'catalog_cost_per_line_unit_dollars'> {
  return {
    cost_per_unit_cents: line.cost_per_unit_cents?.toString() || '0',
    catalog_cost_per_line_unit_dollars: line.catalog_cost_per_line_unit_dollars,
  };
}

/**
 * On a batch job (vendor sourcing on) "customer supplied" is not the checkbox: it is whether the
 * line's vendor is "Customer" (Mason, 2026-12-02). Every reader of customer_supplied (totals,
 * line checks, payload, the shown tick) uses these rows, so the screen bills what save_job will.
 * Like batch save_job, a Customer line carries $0 cost and price; the typed amounts stay in the
 * editor's own rows, so switching back before Save restores them. Pass vendorSourcingOn = false
 * until the line sources are read: the saved tick (set from the vendor by the database) stands.
 */
export function withVendorDecidedSupply<T extends JobChemicalPayloadSource>(
  rows: T[],
  vendorSourcingOn: boolean,
  vendors: JobSourceVendor[],
): T[] {
  if (!vendorSourcingOn) return rows;
  return rows.map((row) => {
    const supplied = customerSuppliedFromSourceVendor(row.source_vendor_id, vendors);
    // A vendor the screen cannot classify: send the row as typed; save_job decides and never underbills it.
    if (supplied === null) return row;
    if (supplied) return { ...row, customer_supplied: true, cost_per_unit_cents: '0', price_per_unit_cents: '0' };
    return row.customer_supplied ? { ...row, customer_supplied: false } : row;
  });
}

/**
 * The cost of a batch line moved off "Customer" whose cost is $0 or blank: the catalog cost in the
 * line's unit. If the catalog cost is absent or cannot be filled in that unit, the admin must
 * enter the cost. A rep cannot see the cost and save_job sets it, so that row keeps what it had.
 */
export function costTextWhenBillableAgain(
  rawCost: string,
  stockUnit: string | null | undefined,
  lineUnit: string | null | undefined,
  currentCostDollars: number | null | undefined,
  costIsTyped: boolean,
): string {
  const catalogCents = currentCostDollars == null ? null : quantityTimesDollarsCents(1, currentCostDollars);
  return priceTextInLineUnit(stockUnit, lineUnit, catalogCents)
    || (costIsTyped ? '' : rawCost);
}

// Only a customer-supplied line is $0. A line from any other vendor bills normally (Mason, 2026-11-30).
// On a batch job pass the rows through withVendorDecidedSupply first.
export function calculateJobChemicalTotals(
  rows: JobChemicalPayloadSource[],
): { totalCostCents: number; totalPriceCents: number } {
  return rows.reduce((totals, row) => {
    const isNonBillable = row.customer_supplied;
    return {
      totalCostCents: totals.totalCostCents + (isNonBillable
        ? 0
        : row.catalog_cost_per_line_unit_dollars == null || row.cost_from_catalog
          ? centsTimesQuantity(parseInt(row.cost_per_unit_cents) || 0, row.quantity)
          : quantityTimesDollarsCents(row.quantity, row.catalog_cost_per_line_unit_dollars)),
      totalPriceCents: totals.totalPriceCents + (isNonBillable
        ? 0
        : centsTimesQuantity(parseInt(row.price_per_unit_cents) || 0, row.quantity)),
    };
  }, { totalCostCents: 0, totalPriceCents: 0 });
}

// A source-aware batch save sends each line's supplier, and its saved id so the line keeps it (lane A).
function jobChemicalIdentityFields(
  row: JobChemicalPayloadSource, includeSourceVendor: boolean,
): { id?: string; source_vendor_id?: string | null } {
  const supplier = includeSourceVendor ? { source_vendor_id: row.source_vendor_id || null } : {};
  return row.id ? { ...supplier, id: row.id } : supplier;
}

function jobChemicalCostIntent(row: JobChemicalPayloadSource) {
  if (row.cost_manually_entered) return { cost_manually_entered: true };
  if (row.cost_from_catalog) return { cost_from_catalog: true };
  return {};
}

export function buildJobChemicalsPayload(
  rows: JobChemicalPayloadSource[],
  // Opt-in: only a source-aware batch save sends line suppliers (the caller decides; lane A).
  includeSourceVendor = false,
) {
  return rows.map((row, index) => {
    const parsedRatePerAcre = Number.parseFloat(row.rate_per_acre);
    return {
    product_id: row.product_id,
    quantity: parseFloat(row.quantity) || 0,
    unit: row.unit || null,
    rate_per_acre: Number.isFinite(parsedRatePerAcre) ? parsedRatePerAcre : null,
    rate_unit: row.rate_unit || null,
    cost_per_unit_cents: parseInt(row.cost_per_unit_cents) || 0,
    ...jobChemicalCostIntent(row),
    price_per_unit_cents: parseInt(row.price_per_unit_cents) || 0,
    diluent_rate: row.diluent_rate || null,
    rei_hours: row.rei_hours === '' ? null : row.rei_hours ?? null,
    phi_days: row.phi_days === '' ? null : row.phi_days ?? null,
    warehouse: row.warehouse || null,
    vendor: row.vendor || null,
    customer_supplied: row.customer_supplied || false,
    sort_order: index,
    // F06 (2026-09-03): persisted to job_chemicals.driver so a RELOADED line knows which
    // side to hold when the acreage changes. Only the two values the calculator produces
    // are sent; anything else is null (unknown), which the server stores as NULL and the
    // client leaves exactly as saved. save_job refuses any other string
    // (CHEM_DRIVER_INVALID), so this narrowing is what keeps a stale tab from being refused.
    driver: row.driver === 'rate' || row.driver === 'qty' ? row.driver : null,
    ...jobChemicalIdentityFields(row, includeSourceVendor),
    };
  });
}
