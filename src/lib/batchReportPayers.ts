import type { ApplicatorSheetBillingSplit, ApplicatorSheetCustomer } from './applicatorSheetData';
import { fetchJobBilledCustomerRows } from './billedCustomersResolver';
import { todayInBusinessTz } from './dateUtils';
import { assertRpcResult, supabase } from './db';
import { SprayReportUnavailableError, type SprayedFigures } from './sprayRecordFigures';

type BatchPass = NonNullable<SprayedFigures['batch']>['fieldPayerAcres'][number];
type PayerShare = { id: string; microPct: number };
type SavedShare = { field_id: string; customer_id: string; split_pct: number };
type DatedSplits = { field_id: string; has_split: boolean; version_id: string | null; history_known: boolean | null; payers: unknown };

interface BatchPayers {
  customers: ApplicatorSheetCustomer[];
  splits?: ApplicatorSheetBillingSplit[];
}

function payerUnavailable() {
  return new SprayReportUnavailableError('Ask the office to confirm the batch payers before printing the official report.');
}

function requireCustomerId(pass: BatchPass): string {
  if (!pass.customerId) throw payerUnavailable();
  return pass.customerId;
}

function groupSavedShares(rows: SavedShare[]) {
  const byField = new Map<string, PayerShare[]>();
  for (const row of rows) {
    const shares = byField.get(row.field_id) ?? [];
    shares.push({ id: row.customer_id, microPct: Math.round(row.split_pct * 1_000_000) });
    byField.set(row.field_id, shares);
  }
  return byField;
}

function matchesInvoiceFallback(payers: unknown, current: PayerShare[]): boolean {
  if (!Array.isArray(payers) || payers.length === 0) throw payerUnavailable();
  const billed = payers.filter((value: unknown): value is Record<string, unknown> => {
    if (!value || typeof value !== 'object') throw payerUnavailable();
    const row = value as Record<string, unknown>;
    return row.product_share_micro_pct !== 0 || row.application_share_micro_pct !== 0;
  });
  return billed.length === current.length && current.every((share) => billed.some((row) =>
    row.customer_id === share.id && row.product_share_micro_pct === share.microPct && row.application_share_micro_pct === share.microPct));
}

async function verifyImportedHistory(records: DatedSplits[], date: string) {
  const imported = records.filter((row) => row.has_split && row.history_known !== true);
  if (imported.length === 0) return;
  const ids = [...new Set(imported.flatMap((row) => row.version_id ?? []))];
  if (imported.some((row) => !row.version_id)) throw payerUnavailable();
  const { data, error } = await supabase.from('field_billing_split_versions').select('id, created_at').in('id', ids);
  if (error || data?.length !== ids.length) throw payerUnavailable();
  // Imported splits reflect the split on the day of import. Earlier or same-day spray dates cannot prove it.
  if (data.some((row) => date <= todayInBusinessTz(new Date(row.created_at)))) {
    throw new SprayReportUnavailableError('The spray date is on or before the start of verified payer history. Ask the office to confirm the batch payers before printing.');
  }
}

async function addVerifiedInvoiceFallbacks(passes: BatchPass[], sharesByField: Map<string, PayerShare[]>) {
  const byDate = new Map<string, Set<string>>();
  for (const pass of passes) {
    if (pass.filedExtra || sharesByField.has(pass.fieldId)) continue;
    const fields = byDate.get(pass.date) ?? new Set<string>();
    fields.add(pass.fieldId);
    byDate.set(pass.date, fields);
  }
  if (byDate.size === 0) return;
  // Billing uses Field Setup only when the job has no saved split.
  const fallbackFields = [...new Set([...byDate.values()].flatMap((fields) => [...fields]))];
  const { data: defaults, count, error: defaultsError } = await supabase.from('field_billing_defaults')
    .select('field_id, customer_id, split_pct', { count: 'exact' }).in('field_id', fallbackFields);
  if (defaultsError || !defaults || defaults.length !== count) throw payerUnavailable();
  const current = groupSavedShares(defaults);
  for (const [date, fields] of byDate) {
    const { data, error } = await supabase.rpc('field_split_as_of', { p_field_ids: [...fields], p_on_date: date });
    if (error || !data) throw payerUnavailable();
    const records = assertRpcResult<DatedSplits[]>(data, 'field_split_as_of');
    await verifyImportedHistory(records, date);
    const dated = new Map(records.map((row) => [row.field_id, row]));
    for (const fieldId of fields) {
      const row = dated.get(fieldId);
      const split = current.get(fieldId);
      if (!row?.has_split || !split || !matchesInvoiceFallback(row.payers, split)) throw payerUnavailable();
      sharesByField.set(fieldId, split);
    }
  }
}

async function officeBatchPayers(jobId: string, passes: BatchPass[], totalAcres: number): Promise<BatchPayers> {
  const { data: saved, count, error } = await supabase.from('job_field_shares')
    .select('field_id, customer_id, split_pct', { count: 'exact' }).eq('job_id', jobId);
  if (error || !saved || saved.length !== count) throw payerUnavailable();
  const sharesByField = groupSavedShares(saved);
  await addVerifiedInvoiceFallbacks(passes, sharesByField);
  const acresByPayer = new Map<string, number>();
  for (const pass of passes) {
    // The filed extra payer wins even when that field has since joined the plan.
    const shares = pass.filedExtra ? [{ id: requireCustomerId(pass), microPct: 100_000_000 }] : sharesByField.get(pass.fieldId);
    if (!shares) throw payerUnavailable();
    for (const payer of shares) {
      acresByPayer.set(payer.id, (acresByPayer.get(payer.id) ?? 0) + pass.acres * payer.microPct / 100_000_000);
    }
  }
  if (acresByPayer.size === 0) throw payerUnavailable();
  const { data: people, error: peopleError } = await supabase.from('customers')
    .select('id, farm_name, account_number, phone').in('id', [...acresByPayer.keys()]);
  if (peopleError || !people || people.length !== acresByPayer.size || people.some((row) => !row.farm_name?.trim())) throw payerUnavailable();
  return {
    customers: people.map((row) => ({ customer_name: row.farm_name!.trim(), account_number: row.account_number })),
    splits: people.map((row) => {
      const acres = acresByPayer.get(row.id) ?? 0;
      return { customerName: row.farm_name!.trim(), acres: Math.round(acres * 10000) / 10000,
        percentOfJob: Math.round((acres / totalAcres) * 10000) / 100, phone: row.phone };
    }),
  };
}

async function crewBatchPayers(jobId: string, passes: BatchPass[]): Promise<BatchPayers> {
  const { data: saved, count, error } = await supabase.from('job_field_shares_crew')
    .select('field_id, customer_id', { count: 'exact' }).eq('job_id', jobId);
  if (error || !saved || saved.length !== count) throw payerUnavailable();
  const savedFields = new Set(saved.map((share) => share.field_id));
  // Historical field splits are office-only. The crew can prove a planned pass from saved job shares.
  const plannedIds = new Set(passes.filter((pass) => !pass.filedExtra).map((pass) => pass.fieldId));
  if ([...plannedIds].some((fieldId) => !savedFields.has(fieldId))) throw payerUnavailable();
  const needed = new Set(saved.filter((row) => plannedIds.has(row.field_id)).map((row) => row.customer_id));
  const people = new Map<string, ApplicatorSheetCustomer>();
  for (const row of await fetchJobBilledCustomerRows(jobId)) {
    const name = row.farm_name?.trim();
    if (name && needed.has(row.customer_id)) people.set(row.customer_id, { customer_name: name, account_number: row.account_number });
  }
  if (people.size !== needed.size) throw payerUnavailable();
  const extras = new Set(passes.filter((pass) => pass.filedExtra).map(requireCustomerId));
  const missing = [...extras].filter((id) => !people.has(id));
  if (missing.length > 0) {
    const { data, error: extraError } = await supabase.from('customers_crew')
      .select('id, farm_name, account_number').in('id', missing);
    if (extraError || !data || data.length !== missing.length) throw payerUnavailable();
    for (const row of data) {
      const name = row.farm_name?.trim();
      if (!name) throw payerUnavailable();
      people.set(row.id, { customer_name: name, account_number: row.account_number });
    }
  }
  return { customers: [...people.values()] };
}

export async function readBatchReportPayers(
  jobId: string,
  figures: SprayedFigures | null,
  { office, required }: { office: boolean; required: boolean },
): Promise<BatchPayers | null> {
  if (!figures?.batch?.fieldPayerAcres.length) return null;
  const passes = figures.batch.fieldPayerAcres;
  try {
    return await (office ? officeBatchPayers(jobId, passes, figures.sprayedAcres) : crewBatchPayers(jobId, passes));
  } catch (error) {
    if (required) throw error;
    return { customers: [{ customer_name: 'Payer not verified. Ask the office.', account_number: null }], splits: [] };
  }
}
