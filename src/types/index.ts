import type { Database, Json } from './supabase';

// Canonical generated row shape for the append-only financial audit ledger.
export type FinancialAuditLog = Database['public']['Tables']['financial_audit_log']['Row'];

// office: billing staff (M8). Bills and takes payments for every customer; never sees cost or margin.
export type UserRole = 'admin' | 'sales_rep' | 'driver' | 'applicator' | 'office';
export type ProductForm = 'liquid' | 'dry' | 'seed' | 'each';
export type SalesSheetFormat = 'pdf' | 'csv';
export type ContainerType = 'Jug' | 'Drum' | 'Pallet' | 'Mini-Bulk' | 'Shuttle' | 'Bag' | 'Tote' | 'Ea' | 'Jar';
export type UnitType = 'liquid' | 'dry' | 'both';

export interface Profile {
  id: string;
  email: string;
  full_name: string;
  role: UserRole;
  phone: string | null;
  is_active: boolean;
  denied_pages: string[];
  applicator_license_number: string | null;
  faa_certificate_number: string | null;
  created_at: string;
  updated_at: string;
}

// Non-PII shape from `public.profile_public_view` (PR-07, 2026-05-10).
// Use for assignment dropdowns, joined display names, and any read that
// doesn't need email/phone/license/certificate.
//
// As of migration 20260729125227 the view is `security_invoker = true` and reads
// `public.profile_public_directory` -- a non-sensitive mirror of profiles kept in
// sync by trigger -- NOT `public.profiles` directly. Any active signed-in user can
// read it by policy, which is why the non-admin pickers still work even though
// SELECT on `profiles` itself remains admin/self.
//
// Before that migration the view was `security_invoker = off`, so it ran as its
// owner `postgres` (BYPASSRLS) and was a full RLS bypass onto `profiles`. See
// docs/manual/KNOWN_ISSUES.md section 0d.
export interface ProfilePublic {
  id: string;
  full_name: string;
  role: UserRole;
  is_active: boolean;
}

/** One row from the active-product search picker (ProductSearchPicker): identity details plus Crop Program defaults. */
export type ProductSearchResult = Pick<Product,
  'id' | 'product_name' | 'sku' | 'unit_size' | 'packaging_variant' | 'container_size' | 'container_unit'
  | 'inventory_unit' | 'return_policy' | 'is_full_tote_only' | 'rate_unit' | 'rate_per_acre'
> & { product_family?: { name?: string | null } | null };

export interface ProductCategory {
  name: string;
  is_active: boolean;
  sort_order: number;
}

export interface UseTimingOption {
  code: string;
  label: string;
  timing_code: string;
  crop: string | null;
  category: 'Herbicide' | 'Foliar Fertilizer';
  sort_order: number;
  is_active: boolean;
  /** Moves on every turn-off or turn-on; sent back so a late click cannot undo a later one (USE-1). */
  option_version?: number;
}

/** A crop a use-timing option can name (`product_crop_options`, USE-1). */
export interface CropOption {
  code: string;
  label: string;
  sort_order: number;
  is_active: boolean;
}

export interface Product {
  id: string;
  product_name: string;
  sku: string | null;
  category: string | null;
  use_timing?: string | null;
  use_timings: string[];
  vendor: string | null;
  manufacturer: string | null;
  container_size: number | null;
  unit_size: string | null;
  epa_registration: string | null;
  is_rup: boolean;
  signal_word: 'Danger' | 'Warning' | 'Caution' | null;
  /** WPS restricted-entry interval in hours, from the product label (NULL = not entered) */
  rei_hours: number | null;
  /** Pre-harvest interval in days, from the product label (NULL = not entered) */
  phi_days: number | null;
  /** The label gives no REI / no PHI; only while the interval is blank. Never stored as 0. */
  rei_not_applicable?: boolean;
  phi_not_applicable?: boolean;
  product_form: ProductForm | null;
  product_family_id?: string | null;
  return_policy?: 'returnable' | 'no_return' | 'not_applicable' | 'unknown';
  packaging_variant?: string | null;
  is_full_tote_only?: boolean;
  inventory_unit: string | null;
  container_unit: string | null;
  container_type: ContainerType | null;
  current_cost?: number | null;
  cost_updated_date?: string | null;
  /** Supplier MSRP in whole cents per inventory unit. Some projections omit it. */
  msrp_cents?: number | null;
  tier1_price: number | null;
  tier1_margin?: number | null;
  tier1_gross_margin?: number | null;
  tier2_price: number | null;
  tier2_margin?: number | null;
  tier2_gross_margin?: number | null;
  tier3_price: number | null;
  tier3_margin?: number | null;
  tier3_gross_margin?: number | null;
  tier1_price_per_acre: number | null;
  tier2_price_per_acre: number | null;
  tier3_price_per_acre: number | null;
  /** Optimistic concurrency token for governed pricing preview/apply flows. */
  pricing_version: number;
  suggested_rate: string | null;
  rate_per_acre: number | null;
  rate_unit: string | null;
  /** Maximum application rate from the product label (e.g. 2.5) */
  max_label_rate: number | null;
  /** Unit for max_label_rate (e.g. 'oz/acre', 'pt/acre', 'lb/acre') */
  max_label_rate_unit: string | null;
  notes: string | null;
  internal_notes: string | null;
  /** Customer-facing guidance preferred when adding this Product to a quote. */
  quoting_notes: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export type MobileProduct = Pick<
  Product,
  | 'id'
  | 'product_name'
  | 'sku'
  | 'category'
  | 'vendor'
  | 'manufacturer'
  | 'epa_registration'
  | 'tier1_price'
  | 'tier2_price'
  | 'tier3_price'
  | 'is_active'
  | 'product_form'
  | 'inventory_unit'
  | 'container_size'
  | 'container_unit'
  | 'signal_word'
  | 'rei_hours'
  | 'phi_days'
  | 'rei_not_applicable'
  | 'phi_not_applicable'
>;

// ─── EPA PPLS Lookup ────────────────────────────────────────────────────────
// Keep this shape in sync with supabase/functions/epa-lookup/logic.ts.

export type EpaRegistrationType = 'section3' | 'distributor';
export type EpaSignalWordCanonical = 'Danger' | 'Warning' | 'Caution';

export interface EpaActiveIngredient {
  name: string;
  percent: number | null;
  pcCode: string | null;
  casNumber: string | null;
}

export interface EpaLabelPdf {
  fileName: string;
  acceptedDate: string | null;
  url: string;
}

export interface EpaLookupResult {
  found: boolean;
  regType: EpaRegistrationType;
  eparegno: string | null;
  productname: string | null;
  signalWordCanonical: EpaSignalWordCanonical | null;
  needsManual: boolean;
  manufacturer: string | null;
  rupYn: 'Yes' | 'No' | null;
  productStatus: string | null;
  isCancelled: boolean;
  activeIngredients: EpaActiveIngredient[];
  latestLabelPdfUrl: string | null;
  labelPdfs: EpaLabelPdf[];
  /** Set when EPA moved the requested number; the result is then found:false and describes the new registration. */
  transferredTo?: string | null;
}

// ─── Label Drafts (§1 AI Label-Data Backfill) ───────────────────────────────

export type LabelDraftConfidence = 'high' | 'medium' | 'low';
export type LabelDraftStatus = 'pending' | 'accepted' | 'edited' | 'rejected' | 'needs_manual';

export interface ProductLabelDraft {
  id: string;
  product_id: string;
  signal_word: string | null;
  rei_hours: number | null;
  phi_days: number | null;
  epa_registration: string | null;
  max_label_rate: number | null;
  max_label_rate_unit: string | null;
  source_note: string;
  confidence: LabelDraftConfidence;
  status: LabelDraftStatus;
  created_by: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
  run_idempotency_key: string | null;
  created_at: string;
  updated_at: string;
  // Joined from products query
  product?: Pick<Product, 'id' | 'product_name' | 'sku' | 'vendor' | 'signal_word' | 'rei_hours' | 'phi_days' | 'epa_registration' | 'max_label_rate' | 'max_label_rate_unit'>;
}

export interface LabelCoverageReport {
  total_active_products: number;
  signal_word: number;
  rei_hours: number;
  phi_days: number;
  epa_registration: number;
  max_label_rate: number;
  pending_drafts: number;
  accepted_drafts: number;
  rejected_drafts: number;
  needs_manual: number;
}

export interface CommitLabelDraftResult {
  draft_id: string;
  product_id: string;
  decision: 'accepted' | 'edited' | 'rejected';
  applied: string[];
  skipped: string[];
}

export interface CostHistory {
  id: string;
  product_id: string;
  /** NULL only on the starting snapshot (20261026140000): no person made that row. */
  changed_by: string | null;
  change_source: 'legacy_frontend' | 'pricing_worksheet' | 'product_page' | 'products_inline' | 'starting_snapshot';
  change_reason: string | null;
  change_set_id: string | null;
  old_cost: number | null;
  new_cost: number | null;
  old_tier1_margin: number | null;
  old_tier1_price: number | null;
  new_tier1_margin: number | null;
  new_tier1_price: number | null;
  old_tier2_margin: number | null;
  old_tier2_price: number | null;
  new_tier2_margin: number | null;
  new_tier2_price: number | null;
  old_tier3_margin: number | null;
  old_tier3_price: number | null;
  new_tier3_margin: number | null;
  new_tier3_price: number | null;
  old_pricing_version: number | null;
  new_pricing_version: number | null;
  change_note: string | null;
  changed_at: string;
  // 20261027050000 (To-Do 0.1); NULL on rows written before it.
  price_source?: string | null;
  old_rate_per_acre?: number | null;
  new_rate_per_acre?: number | null;
  old_rate_unit?: string | null;
  new_rate_unit?: string | null;
}

// ── Pricing worksheet persistence (Phase 1a) ────────────────────

export type PricingWorkbookExportStatus = 'active' | 'consumed' | 'expired';
export type PricingChangeSetSource = 'pricing_worksheet' | 'product_page' | 'products_inline';
export type PricingChangeSetStatus = 'previewed' | 'invalid' | 'no_changes' | 'applied' | 'expired';
export type PricingMode = 'margin_driven' | 'price_driven';
export type PricingPreviewRowStatus = 'ready' | 'conflict' | 'invalid' | 'unchanged';

/** Database row from pricing_workbook_exports. */
export interface PricingWorkbookExportRecord {
  id: string;
  created_by: string;
  request_fingerprint: string;
  manifest_fingerprint: string;
  idempotency_key: string;
  row_count: number;
  status: PricingWorkbookExportStatus;
  format_version: string;
  created_at: string;
  expires_at: string;
}

/** Database row from pricing_workbook_export_rows. Money fields are integer cents. */
export interface PricingWorkbookExportRowRecord {
  export_id: string;
  product_id: string;
  sku_snapshot: string | null;
  product_name_snapshot: string;
  category_snapshot: string | null;
  container_size_snapshot: string | null;
  unit_size_snapshot: string | null;
  inventory_unit_snapshot: string | null;
  identity_fingerprint: string;
  row_token: string;
  row_version: number;
  current_cost_cents: bigint | null;
  current_tier1_margin: number | null;
  current_tier1_price_cents: bigint | null;
  current_tier2_margin: number | null;
  current_tier2_price_cents: bigint | null;
  current_tier3_margin: number | null;
  current_tier3_price_cents: bigint | null;
  suggested_rate_snapshot: string | null;
  rate_per_acre_snapshot: number | null;
  rate_unit_snapshot: string | null;
  use_timing_snapshot: string | null;
  internal_notes_snapshot: string | null;
  quoting_notes_snapshot: string | null;
}

/** Database row from pricing_change_sets. */
export interface PricingChangeSetRecord {
  id: string;
  export_id: string | null;
  created_by: string;
  source: PricingChangeSetSource;
  request_fingerprint: string;
  preview_idempotency_key: string;
  submitted_row_count: number;
  row_count: number;
  status: PricingChangeSetStatus;
  created_at: string;
  expires_at: string;
  applied_by: string | null;
  applied_at: string | null;
  apply_idempotency_key: string | null;
  apply_result: Record<string, unknown> | null;
}

/** Database row from pricing_change_set_rows. Money fields are integer cents. */
export interface PricingChangeSetRowRecord {
  change_set_id: string;
  product_id: string;
  identity_fingerprint: string;
  expected_version: number;
  pricing_mode: PricingMode;
  change_reason: string | null;
  input_cost_cents: bigint;
  input_tier1_margin: number | null;
  input_tier2_margin: number | null;
  input_tier3_margin: number | null;
  input_tier1_price_cents: bigint | null;
  input_tier2_price_cents: bigint | null;
  input_tier3_price_cents: bigint | null;
  output_cost_cents: bigint;
  output_tier1_margin: number;
  output_tier2_margin: number;
  output_tier3_margin: number;
  output_tier1_price_cents: bigint;
  output_tier2_price_cents: bigint;
  output_tier3_price_cents: bigint;
  output_tier1_gross_margin: number | null;
  output_tier2_gross_margin: number | null;
  output_tier3_gross_margin: number | null;
  output_tier1_price_per_acre_cents: bigint | null;
  output_tier2_price_per_acre_cents: bigint | null;
  output_tier3_price_per_acre_cents: bigint | null;
  output_fingerprint: string;
}

/** Database row from pricing_change_set_preview_rows. */
export interface PricingChangeSetPreviewRowRecord {
  change_set_id: string;
  sequence: number;
  product_id: string | null;
  submitted_row: Record<string, unknown>;
  row_status: PricingPreviewRowStatus;
  error_code: string | null;
  effect: Record<string, unknown> | null;
}

// ── Supplier price evidence (Phase 1b) ──────────────────────────

export type SupplierReviewStatus = 'pending' | 'approved' | 'rejected';
export type SupplierComparisonStatus = 'pending' | 'comparable' | 'not_comparable';
export type SupplierLinkStatus = 'pending' | 'confirmed' | 'rejected';
export type SupplierPriceKind = 'list' | 'quote' | 'contract' | 'promo' | 'manual';
export type SupplierPriceImportMethod = 'quote_sheet' | 'quick_quote';
export type SupplierPriceImportStatus =
  | 'draft'
  | 'needs_review'
  | 'approved'
  | 'rejected'
  | 'partially_approved';
export type SupplierPriceImportRowStatus =
  | 'new'
  | 'changed'
  | 'cannot_compare'
  | 'invalid'
  | 'unchanged'
  | 'duplicate'
  | 'approved'
  | 'rejected';

export interface VendorAlias {
  id: string;
  vendor_id: string | null;
  proposed_vendor_id: string | null;
  alias_raw: string;
  alias_normalized: string;
  alias_display: string;
  source: 'legacy_product' | 'legacy_po' | 'import' | 'manual';
  review_status: SupplierReviewStatus;
  review_note: string | null;
  created_by: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  // Durable idempotent-replay receipt (migration 20260720230000). Server-internal:
  // stage_vendor_alias strips both from its RPC response, so they are only seen
  // by direct table reads.
  idempotency_key?: string | null;
  request_fingerprint?: string | null;
  created_at: string;
  updated_at: string;
}

export interface LegacyVendorResolution {
  id: string;
  original_text: string;
  normalized_text: string;
  vendor_id: string | null;
  confidence: number;
  review_status: SupplierReviewStatus;
  source_table: 'products' | 'purchase_orders';
  review_note: string | null;
  created_by: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  created_at: string;
  updated_at: string;
}

export type BrandSignalWord = EpaSignalWordCanonical;

/** An acceptable real brand of a (usually generic) product, with its own EPA registration. */
export interface ProductBrand {
  id: string;
  product_id: string;
  brand_name: string;
  epa_registration: string | null;
  manufacturer: string | null;
  is_currently_sourced: boolean;
  /** null = restricted-use status not yet confirmed. */
  is_rup: boolean | null;
  signal_word: BrandSignalWord | null;
  row_version: number;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

export type BrandDocumentKind = 'specimen' | 'sds' | 'supplemental';

export interface BrandDocumentLink {
  id: string;
  legacy_brand_id: string | null;
  parent_brand_id: string | null;
  document_kind: BrandDocumentKind;
  url: string;
  state_code: string | null;
  expires_on: string | null;
  row_version: number;
  hidden_at: string | null;
  reported_at: string | null;
}

/** One row of get_product_vendors (20261105180000): a vendor linked to a product. */
export interface ProductVendor {
  link_id: string;
  vendor_id: string;
  vendor_name: string;
  is_preferred: boolean;
  /** false = a vendor-only link: the vendor is known, its item name, number, unit and pack are not yet. */
  item_details_known: boolean;
  supplier_sku: string | null;
  supplier_product_name: string | null;
  supplier_uom: string | null;
  supplier_pack_description: string | null;
  /** Admins only (null for everyone else): newest current price per inventory unit, in cents. */
  last_cost_cents: number | null;
  last_quoted_package_cost_cents: number | null;
  last_cost_as_of: string | null;
}

export interface ProductChangeHistoryEntry {
  id: number;
  product_id: string;
  /** parent_copy: a field a parent write copied onto this size (PAR-1); parent_event_id names the write. */
  change_type: 'created' | 'updated' | 'parent_copy';
  parent_event_id?: number | null;
  field_name: string | null;
  old_value: string | null;
  new_value: string | null;
  changed_by: string | null;
  changed_by_name: string | null;
  changed_at: string;
}

export interface ProductSupplierLink {
  id: string;
  product_id: string;
  vendor_id: string;
  supplier_sku: string | null;
  /** NULL on a vendor-only link: item details not yet known. */
  supplier_product_name: string | null;
  supplier_uom: string | null;
  supplier_pack_description: string | null;
  inventory_units_per_supplier_unit: number | null;
  /** Generated compatibility alias; use inventory_units_per_supplier_unit for direction. */
  conversion_factor: number | null;
  conversion_unit: string | null;
  comparison_status: SupplierComparisonStatus;
  comparison_note: string | null;
  link_status: SupplierLinkStatus;
  is_reusable: boolean;
  is_active: boolean;
  is_preferred: boolean;
  match_confidence: number | null;
  confirmed_by: string | null;
  confirmed_at: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface SupplierPriceImport {
  id: string;
  vendor_id: string;
  document_date: string;
  ingestion_method: SupplierPriceImportMethod;
  format_version: string;
  status: SupplierPriceImportStatus;
  source_document_path: string | null;
  source_document_name: string | null;
  source_document_mime: 'application/pdf' | null;
  request_fingerprint: string;
  idempotency_key: string;
  // Durable idempotent-replay receipts (migration 20260720230000). Server-internal:
  // approve/reject RPC responses strip these, so they are only seen by direct table reads.
  approve_idempotency_key?: string | null;
  approve_request_fingerprint?: string | null;
  reject_idempotency_key?: string | null;
  reject_request_fingerprint?: string | null;
  row_count: number;
  eligible_row_count: number;
  approved_observation_count: number;
  created_by: string;
  approved_by: string | null;
  approved_at: string | null;
  rejected_by: string | null;
  rejected_at: string | null;
  rejection_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface SupplierPriceImportRow {
  id: string;
  import_id: string;
  row_number: number;
  submitted_row: Record<string, unknown>;
  product_id: string | null;
  vendor_id: string | null;
  product_supplier_link_id: string | null;
  supplier_sku: string | null;
  supplier_product_name: string | null;
  cost_cents: bigint | null;
  price_unit: string | null;
  package_quantity: number | null;
  effective_from: string | null;
  effective_to: string | null;
  price_kind: SupplierPriceKind | null;
  row_status: SupplierPriceImportRowStatus;
  validation_errors: string[];
  reviewer_note: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  observation_id: string | null;
  created_at: string;
  updated_at: string;
}

/** Append-only supplier_price_observations row. Money is integer cents. */
export interface SupplierPriceObservation {
  id: string;
  product_id: string;
  vendor_id: string;
  product_supplier_link_id: string;
  import_id: string;
  import_row_id: string;
  price_kind: SupplierPriceKind;
  cost_cents: bigint;
  price_unit: string;
  package_quantity: number;
  effective_from: string;
  effective_to: string | null;
  observed_at: string;
  supersedes_observation_id: string | null;
  created_by: string;
  created_at: string;
}

// ── Governed Product cost basis (Supplier Pricing Phase 2) ─────

export type ProductCostBasisType =
  | 'selected_supplier_price'
  | 'actual_purchase'
  | 'manual_override';
export type ProductCostBasisSelectionSource =
  | 'migration_baseline'
  | 'pricing_worksheet'
  | 'product_page'
  | 'products_inline'
  | 'supplier_pricing'
  | 'product_detail';

/** Server-owned Product cost-basis history. Money is integer cents. */
export interface ProductCostBasis {
  id: string;
  product_id: string;
  basis_type: ProductCostBasisType;
  cost_cents: bigint;
  supplier_price_observation_id: string | null;
  purchase_order_item_id: string | null;
  pricing_change_set_id: string | null;
  selection_source: ProductCostBasisSelectionSource;
  reason: string;
  selected_by: string | null;
  selected_at: string;
  effective_from: string;
  effective_to: string | null;
  created_at: string;
}

/** Durable provenance attached to an existing Phase 1a pricing preview. */
export interface ProductCostBasisChangeRow {
  pricing_change_set_id: string;
  product_id: string;
  expected_version: number;
  expected_active_basis_id: string | null;
  basis_type: ProductCostBasisType;
  cost_cents: bigint;
  supplier_price_observation_id: string | null;
  purchase_order_item_id: string | null;
  selection_source: Exclude<ProductCostBasisSelectionSource, 'migration_baseline'>;
  reason: string;
  force_selection: boolean;
  created_at: string;
}

export interface CommissionSplit {
  /** recipient is the display name; recipient_user_id (profile UUID, stamped
   *  by the DB on write since migration 20260722170000) is authoritative for
   *  routing. Optional because pre-migration rows and drafts may lack it. */
  splits: Array<{ recipient: string; recipient_user_id?: string | null; percentage: number }>;
}

export interface Customer {
  /** Standing grower discount, % off product lines on chemical sales (billing plan M4b). Admin only. */
  standing_discount_pct?: number;
  id: string;
  farm_name: string;
  /** Controlled list, enforced by customers_crops_allowed_check (see src/lib/crops.ts). */
  crops: string[];
  contact_name: string | null;
  phone: string | null;
  email: string | null;
  billing_address: string | null;
  shipping_address: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  account_number: string | null;
  assigned_tier: number;
  assigned_sales_rep: string | null;
  parent_customer_id: string | null;
  total_acres: number | null;
  corn_acres: number | null;
  soybean_acres: number | null;
  other_acres: number | null;
  payment_terms: string | null;
  default_commission_split: CommissionSplit | null;
  default_application_service_id?: string | null;
  credit_limit_cents: number | null;
  finance_charge_rate: number | null;
  finance_charge_enabled: boolean;
  finance_charge_grace_days: number;
  prepay_balance_cents: number;
  notes: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
  parent_customer?: Customer;
}

export type CustomerFinancingAccounts = Pick<
  Database['public']['Tables']['customer_financing_accounts']['Row'],
  'cfa_account_number' | 'john_deere_financial_account_number' | 'dll_account_number'
>;

/**
 * customer_credit_exposure(p_customer_id) result (migration 20261027030000). exposure_cents is the
 * sum of every rep's draft, unposted, posted and overdue invoice balances (negatives as 0), in
 * whole cents; credit_limit_cents is null when the customer has no limit (the function also maps a
 * stored 0 or negative limit, which means "no limit", to null), otherwise a positive whole-cent limit.
 */
export interface CustomerCreditExposure {
  customer_id: string;
  credit_limit_cents: number | null;
  exposure_cents: number;
}

export interface CustomerAddress {
  id: string;
  customer_id: string;
  label: string;
  address_line: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  delivery_notes: string | null;
  is_default: boolean;
  latitude: number | null;
  longitude: number | null;
  created_at: string;
}

export type PreferredContactMethod = 'phone' | 'text' | 'email';

export interface CustomerContact {
  id: string;
  customer_id: string;
  name: string | null;
  role: string | null;
  phone_display: string | null;
  phone_e164: string | null;
  email: string | null;
  preferred_contact_method: PreferredContactMethod | null;
  is_primary: boolean;
  can_place_orders: boolean;
  is_decision_maker: boolean;
  is_billing_contact: boolean;
  is_active: boolean;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface ExternalIdentity {
  id: string;
  customer_id: string;
  contact_id: string | null;
  provider: string;
  external_id: string;
  verified_at: string | null;
  verified_by: string | null;
  created_at: string;
  updated_at: string;
}

export type InteractionType = 'call' | 'visit' | 'meeting' | 'text' | 'email' | 'voicemail';
export type InteractionDirection = 'inbound' | 'outbound';
export type InteractionSource = 'rep' | 'ai_receptionist' | 'system' | 'web_store';
export type InteractionOutcome = 'connected' | 'left_voicemail' | 'no_answer' | 'busy' | 'follow_up_needed' | 'order_placed' | 'resolved' | 'other';
export type RecordingConsentStatus = 'granted' | 'announced' | 'declined' | 'not_applicable';

export interface CustomerInteraction {
  id: string;
  callback_note_id: string | null;
  customer_id: string;
  contact_id: string | null;
  interaction_type: InteractionType;
  direction: InteractionDirection | null;
  source: InteractionSource;
  occurred_at: string;
  duration_seconds: number | null;
  outcome: InteractionOutcome | null;
  summary: string | null;
  owner_user_id: string | null;
  created_by: string | null;
  provider: string | null;
  external_call_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface InteractionTranscript {
  id: string;
  interaction_id: string;
  transcript: string | null;
  ai_summary: string | null;
  extraction: Record<string, unknown> | null;
  recording_path: string | null;
  recording_consent_status: RecordingConsentStatus | null;
  recording_consent_at: string | null;
  recording_consent_method: string | null;
  recording_disclosed_at: string | null;
  ai_disclosed_at: string | null;
  disclosure_version: string | null;
  retention_expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export type QuoteStatus = 'draft' | 'sent' | 'revised' | 'accepted' | 'declined' | 'expired' | 'cancelled' | 'closed_by_application' | 'closed_short';

export interface Quote {
  id: string;
  row_version?: number;
  quote_number: string;
  customer_id: string;
  created_by: string;
  tier: number;
  status: QuoteStatus;
  is_planned: boolean;
  commission_split: CommissionSplit | null;
  total_price: number;
  total_cost?: number | null;
  total_profit?: number | null;
  total_margin_pct?: number | null;
  valid_days: number;
  expires_at: string | null;
  /** Expiry date the rep picked; null = season end. Applied at each send. */
  chosen_expiry_date?: string | null;
  header_notes: string | null;
  footer_notes: string | null;
  season: number | null;
  salesman_id: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  sent_at: string | null;
  pdf_template_id: string | null;
  pdf_columns_override: Record<string, unknown> | null;
  customer?: Customer;
}

export interface QuoteSection {
  id: string;
  quote_id: string;
  section_name: string;
  sort_order: number;
  section_notes: string | null;
  section_header_notes: string | null;
  needed_by_date: string | null;
  field_id: string | null;
  /** 20270127110000; absent before that migration. */
  timing?: BookingTiming | null;
  confidence?: BookingConfidence | null;
  /** True while the level is the one the one-time switch-on set (until a rep changes or reviews it). */
  confidence_set_at_switch_on?: boolean;
}

/** A booking section's timing and confidence picks (quote_sections CHECKs, 20270127110000). */
export type BookingTiming = 'pre_plant' | 'in_season' | 'late_summer';
/** NULL = Just quoting (counts nothing). Firm buys and holds once sent; Maybe is a planning total only. */
export type BookingConfidence = 'firm' | 'maybe';

/** The last price charged to a customer for one product (get_last_charged_prices, To-Do 0.3). */
export interface LastChargedPrice {
  product_id: string;
  unit_price_cents: number;
  /** NULL = sold before the tier at sale was recorded (20261027060000). */
  price_tier: 1 | 2 | 3 | null;
  /** The unit size that charged line was sold in (the price is per this unit). */
  unit_size: string | null;
  /** Calendar date (YYYY-MM-DD): the invoice date, or the order date for an order not yet invoiced. */
  charged_on: string;
  source: 'invoice' | 'order';
}

export interface QuoteItem {
  id: string;
  quote_id: string;
  section_id: string;
  product_id: string;
  sort_order: number;
  notes: string | null;
  price_per_unit: number;
  price_override: number | null;
  current_cost?: number | null;
  // Immutable as-of-quote cost snapshot (20260812115236), mirroring
  // order_items.cost_at_time_cents. Trigger-stamped on insert and never
  // written by the browser. NULL only on a legacy row whose product carried
  // a NULL current_cost at backfill time. Optional because partial projections
  // may omit it; the column is server-managed and the browser never writes it.
  cost_at_quote_cents?: number | null;
  suggested_rate: string | null;
  actual_rate: number | null;
  rate_unit: string | null;
  oz_per_acre: number | null;
  price_per_acre: number | null;
  acres: number | null;
  total_units_needed: number | null;
  unit_size: string | null;
  profit?: number | null;
  total_price: number;
  net_margin?: number | null;
  calc_mode: string | null;
  price_unit: string | null;
  product?: Product;
}

// Per-(quote, product) booking draw-down ledger (sell-side roadmap #1).
// Lives in its own table — NOT on quote_items — because save_quote recreates
// all quote_items on every edit, which would wipe item-level draw history.
export interface QuoteProductDraw {
  id: string;
  quote_id: string;
  product_id: string;
  quantity_drawn: number;
  created_at: string;
  updated_at: string;
}

// Layer 2: per-(job, product) draw-down of a parent planned quote's booking by
// a scheduled job. Mirrors QuoteProductDraw; lives in its own table because the
// job_chemicals writers recreate all chemical lines on every edit.
export interface JobProductDraw {
  id: string;
  job_id: string;
  quote_id: string;
  product_id: string;
  quantity_drawn: number;
  created_at: string;
  updated_at: string;
}

export interface QuoteVersion {
  id: string;
  quote_id: string;
  version_number: number;
  sent_by: string;
  sent_at: string;
  sent_method: string | null;
  snapshot_data: {
    quote: {
      quote_number: string;
      customer_id: string;
      tier: number;
      status: string;
      total_price: number;
      total_cost?: number | null;
      total_profit?: number | null;
      total_margin_pct?: number | null;
      valid_days: number;
      expires_at: string | null;
      header_notes: string | null;
      footer_notes: string | null;
      is_planned: boolean;
      commission_split: CommissionSplit | null;
    };
    sections: Array<{
      section_name: string;
      sort_order: number;
      section_notes: string | null;
      section_header_notes: string | null;
      needed_by_date: string | null;
      // Recorded since 20261027040000; absent on older versions.
      field_id?: string | null;
      items: Array<{
        // Recorded since 20261027040000; absent on older versions.
        quote_item_id?: string | null;
        price_override?: number | null;
        product_id: string;
        product_name: string;
        sku: string | null;
        sort_order: number;
        notes: string | null;
        price_per_unit: number;
        current_cost?: number | null;
        suggested_rate: string | null;
        actual_rate: number | null;
        rate_unit: string | null;
        oz_per_acre: number | null;
        price_per_acre: number | null;
        acres: number | null;
        total_units_needed: number | null;
        unit_size: string | null;
        profit?: number | null;
        total_price: number;
        net_margin?: number | null;
        calc_mode: string | null;
        price_unit: string | null;
      }>;
    }>;
  };
  pdf_url: string | null;
  notes: string | null;
}

export interface QuoteTemplate {
  id: string;
  template_name: string;
  description: string | null;
  sections: Array<{
    section_name: string;
    sort_order: number;
    section_notes: string | null;
    section_header_notes: string | null;
    items: Array<{
      product_id: string;
      product_name: string;
      sku: string | null;
      sort_order: number;
      notes: string | null;
      suggested_rate: string | null;
      actual_rate: number | null;
      rate_unit: string | null;
      calc_mode: string | null;
    }>;
  }>;
  created_by: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface QuotePdfTemplate {
  id: string;
  template_name: string;
  columns: string[];
  is_default: boolean;
  is_system: boolean;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export type OrderStatus = 'confirmed' | 'partially_fulfilled' | 'fulfilled' | 'cancelled' | 'voided';

export interface Order {
  id: string;
  /** Database version for the header and lines; missing versions cannot be edited. */
  row_version?: number;
  order_number: string;
  order_name: string | null;
  quote_id: string | null;
  /** true when the order was created by draw_down_quote (a booking draw) —
   * voiding/cancelling a draw order returns its quantity to the booking. */
  booking_draw?: boolean;
  customer_id: string;
  status: OrderStatus;
  commission_split: CommissionSplit | null;
  total_price: number;
  total_cost?: number | null;
  total_profit?: number | null;
  total_margin_pct?: number | null;
  order_date: string;
  season: number | null;
  salesman_id: string | null;
  deleted_at: string | null;
  customer_po_number: string | null;
  is_planned: boolean;
  /** Ship-now/price-later (sell-side #2): 'needs_pricing' = rush order shipped
   * before pricing was finalized; its invoices cannot POST until price_order
   * runs. Defaults to 'priced' for every normal order. */
  pricing_status: 'priced' | 'needs_pricing';
  /** Ship-now/price-later (#2 v3): check_unpriced_orders cron dedupe stamps —
   * when the 48h reminder / 7d escalation notification was last sent. Internal. */
  pricing_reminder_sent_at: string | null;
  pricing_escalation_sent_at: string | null;
  notes: string | null;
  program_notes: string | null;
  /** U7 SAFE-SCOPE: set true by complete_delivery when a delivered order has
   * field/acre allocations — the mono-bill auto-draft is skipped and the order
   * is queued for a manual "Create Split Invoices" pass. Cleared back to false
   * once create_split_invoices_from_order successfully bills it. */
  needs_split_billing?: boolean | null;
  /** The sale's sales tax box (billing plan M4a); changed only through set_order_sales_tax. */
  sales_tax?: boolean;
  created_at: string;
  updated_at: string;
  customer?: Customer;
}

// ── Order Shares (bill-split between multiple customers) ─────────────────
export interface OrderShare {
  id: string;
  order_id: string;
  customer_id: string;
  customer_name: string;
  split_percentage: number;
  amount_cents: number;
  is_primary: boolean;
  sort_order: number;
  created_at: string;
}

/**
 * Per-LINE field/acre attribution for multi-field split invoices (nightly-debug #1).
 * A single order line can be "spread across" several fields by acres; at invoice time
 * create_split_invoices_from_order splits the line's total across these fields by acres,
 * then each field's portion among that field's owners (field_billing_defaults) by split_pct.
 * Entered on the order (not the quote). See migration 20260617200000.
 */
export interface OrderItemFieldAllocation {
  id: string;
  order_item_id: string;
  field_id: string;
  acres: number;
  created_at: string;
}

export interface OrderItem {
  id: string;
  order_id: string;
  product_id: string;
  quote_item_id: string | null;
  section_name: string | null;
  product_name: string;
  price_per_unit: number;
  cost_per_unit?: number | null;
  /**
   * Snapshot of `products.current_cost` (cents, rounded) at row insert time.
   * Distinct from `cost_per_unit` (caller-supplied — may be a stale quote cost
   * or manual override). Populated by trg_snapshot_order_item_cost trigger.
   * See migration 20260513050000 (audit #32).
   */
  cost_at_time_cents?: number | null;
  /** Tier (1-3) in effect when the line was written; NULL = unknown (older lines). Stamped by a
   * trigger (20261027060000); never written by the app. Optional until the screens select it. */
  price_tier_at_sale?: 1 | 2 | 3 | null;
  /** Vendor for this sale line (20261118110000); a trigger fills it from the product's preferred vendor. */
  vendor?: string | null;
  actual_rate: number | null;
  rate_unit: string | null;
  acres: number | null;
  total_units_needed: number;
  unit_size: string | null;
  total_price: number;
  profit?: number | null;
  net_margin?: number | null;
  quantity_delivered: number;
  quantity_remaining: number;
  sort_order: number;
  notes: string | null;
  /** Ship-now/price-later (sell-side #2): true = line awaiting its final price
   * (rush order shipped before pricing). Cleared by price_order. */
  pricing_pending: boolean;
  /** Ship-now/price-later (sell-side #2): tier price snapshot captured by
   * create_rush_order at ship time (per customer.assigned_tier); the v2 pricing
   * screen's default suggestion. NULL on normally-priced lines. */
  suggested_price: number | null;
}

export interface Inventory {
  id: string;
  product_id: string;
  location: string;
  quantity_available: number;
  quantity_prebooked: number;
  quantity_on_order: number;
  unit_size: string | null;
  reorder_point: number;
  min_stock_level: number;
  last_counted_at: string | null;
  // P4-7: true when this inventory row was created by a delivery completion
  // that found no prior record for the product. Cleared by the
  // mark_inventory_row_verified RPC after admin physical-stock confirmation.
  manufactured_at_delivery: boolean;
  updated_at: string;
  product?: Product;
}

export type InventoryHoldType = 'manual' | 'crop_program' | 'job';

export interface InventoryHold {
  id: string;
  product_id: string;
  customer_id: string | null;
  quantity: number;
  hold_type: InventoryHoldType;
  source_id: string | null;
  notes: string | null;
  created_by: string;
  expires_at: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
  product?: Product;
  customer?: Customer;
  creator?: Profile;
}

// Wave B.3 — return shape of the get_inventory_position() RPC.
// One row per (product, location). net_position = quantity_available - quantity_prebooked + quantity_on_order.
// holds_qty and planned_qty are reported separately; they are NOT subtracted from net_position.
// Layer 2 (B2): holds_qty still sums ALL active holds; job_holds_qty is the job-type
// SUBSET of holds_qty (a breakout, not additive to totals). planned_qty is now the
// quantity-aware unreserved remainder per line (no longer all-or-nothing dedup).
export interface InventoryPositionRow {
  inventory_id: string | null;
  product_id: string;
  product_name: string;
  inventory_unit: string | null;
  container_size: number | null;
  container_type: string | null;
  vendor: string | null;
  current_cost: number | null;
  location: string | null;
  unit_size: string | null;
  quantity_available: number;
  quantity_prebooked: number;
  quantity_on_order: number;
  holds_qty: number;
  job_holds_qty: number;
  planned_qty: number;
  delivered_ytd: number;
  net_position: number;
  reorder_point: number;
  min_stock_level: number;
  is_low_stock: boolean;
}

// Layer 2 (B3) — return shape of get_dispatch_stock_status(uuid[]). One row per
// (job, product) the schedulable job needs. free_excluding_own_hold subtracts every
// active hold EXCEPT this job's own job-hold, so the dispatch light never warns a job
// against its own reservation. demand_qty is already converted to the product's
// inventory unit server-side. has_inventory=false means no stock record → treat as short.
export interface DispatchStockRow {
  job_id: string;
  product_id: string;
  demand_qty: number;
  has_inventory: boolean;
  free_excluding_own_hold: number;
  reorder_point: number;
}

export type DeliveryStatus = 'scheduled' | 'in_progress' | 'completed' | 'cancelled' | 'voided';
export type DeliveryPriority = 'low' | 'normal' | 'high' | 'urgent';
// How the customer confirmed a completion (migration 20261022075000); checked by complete_delivery.
// completion_evidence_ref holds the signature path (signature), the delivery_photos id (paper_ticket,
// left_at_site), or the admin's written reason with whitespace collapsed (no_proof, admin only).
export type DeliveryCompletionEvidence = 'signature' | 'paper_ticket' | 'left_at_site' | 'no_proof';
/** A saved ticket or drop-location photo sent as completion evidence (its id is p_evidence_ref). */
export interface DeliveryEvidencePhoto {
  id: string;
  storage_path: string;
  image_url: string;
  caption: string | null;
  uploaded_at?: string | null;
  // The lines the screen showed when a signed-ticket photo was taken (20270309170000).
  lines_seen?: { order_item_id: string; product_id: string; quantity: number; delivered: number }[] | null;
}
/** A delivery's receipt address, read through get_delivery_receipt_recipient. App-shaped: fetchReceiptRecipient maps the RPC's snake_case keys; never cast the raw result to this. */
export interface ReceiptRecipient {
  email: string | null;
  contactName: string | null;
  farmName: string | null;
}
/** preview_fix_delivery's plan (20261106150000): what Fix delivery will undo, or why it refuses. */
export interface FixDeliveryPlan {
  delivery_id: string;
  delivery_number: string;
  order_id: string | null;
  order_number: string | null;
  customer_id: string;
  can_fix: boolean;
  refusals: Array<{ code: string; message: string }>;
  invoices: Array<{ id: string; invoice_number: string; status: InvoiceStatus; total_cents: number; paid_cents: number; prepay_applied_cents: number; write_off_cents: number; credit_applied_cents: number; action: 'cancel' | 'void' }>;
  other_draft_invoices: Array<{ id: string; invoice_number: string; total_cents: number }>;
  items: Array<{ id: string; order_item_id: string | null; product_id: string | null; product_name: string | null; quantity: number; unit: string | null }>;
  /** Fingerprint of what the preview showed; fix_delivery refuses when it no longer matches. */
  plan_token: string;
}
/** fix_delivery's result: the order and customer to re-enter the corrected delivery for. */
export interface FixDeliveryResult {
  success: boolean;
  delivery_id: string;
  delivery_number: string;
  order_id: string;
  customer_id: string;
  invoices: FixDeliveryPlan['invoices'];
  commissions_restored: number;
}
export type DeliveryIssueType = 'none' | 'customer_not_home' | 'gate_locked' | 'road_blocked' | 'wrong_address' | 'refused' | 'weather' | 'other';

export interface Delivery {
  id: string;
  delivery_number: string;
  order_id: string;
  customer_id: string;
  delivery_address_id: string | null;
  assigned_driver: string | null;
  scheduled_date: string;
  scheduled_time: string | null;
  status: DeliveryStatus;
  delivery_notes: string | null;
  priority: DeliveryPriority;
  delivery_window_start: string | null;
  delivery_window_end: string | null;
  completed_at: string | null;
  completion_evidence?: DeliveryCompletionEvidence | null;
  completion_evidence_ref?: string | null;
  // Set only for completion_evidence = 'no_proof': the admin, their name at that moment, and when.
  completion_no_proof_by?: string | null;
  completion_no_proof_by_name?: string | null;
  completion_no_proof_at?: string | null;
  signature_url: string | null;
  signed_by: string | null;
  receipt_pdf_url: string | null;
  cancelled_at: string | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  issue_type: DeliveryIssueType | null;
  issue_notes: string | null;
  last_edited_by: string | null;
  last_edited_at: string | null;
  season: number | null;
  deleted_at: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  is_quick_delivery?: boolean;
  customer?: Customer;
  order?: Order;
  driver?: Profile;
  address?: CustomerAddress;
}

export interface DeliveryItem {
  id: string;
  delivery_id: string;
  order_item_id: string;
  product_id: string;
  quantity: number;
  quantity_delivered: number;
  unit_size: string | null;
  notes: string | null;
  tote_number: string | null;
  product?: Product;
}

/** One brand recorded on a delivery line (delivery_item_brands, 20270104120000). Current when superseded_at is null. */
export interface DeliveryItemBrand {
  id: string;
  delivery_item_id: string;
  delivery_id: string;
  product_id: string;
  /** parent = a parent product's brand, size = a size's own (legacy) brand, typed = typed from the jug. */
  source: 'parent' | 'size' | 'typed';
  parent_id: string | null;
  parent_brand_id: string | null;
  legacy_brand_id: string | null;
  brand_name: string;
  epa_registration: string | null;
  manufacturer: string | null;
  signal_word: BrandSignalWord | null;
  quantity: number;
  /** Typed picks only: waiting for an admin, linked to a listed brand, or dismissed. */
  review_state: 'pending' | 'added' | 'dismissed' | null;
  review_note: 'number_differs_from_list' | null;
  review_brand_ref: string | null;
  review_reason: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  entered_by: string | null;
  entered_at: string;
  updated_at: string;
  superseded_at: string | null;
  superseded_by: string | null;
  supersede_reason: string | null;
  superseded_by_event_seq: number | null;
}

export interface DeliveryPhoto {
  id: string;
  delivery_id: string;
  storage_path: string;
  image_url: string;
  caption: string | null;
  uploaded_by: string;
  uploaded_at: string;
  file_size: number | null;
  sort_order: number;
  // The lines the screen showed when a signed-ticket photo was taken (20270309170000); never changes after save.
  lines_seen?: { order_item_id: string; product_id: string; quantity: number; delivered: number }[] | null;
  uploader?: Profile;
}

export type DeliveryRemainderStatus = 'pending' | 'scheduled' | 'fulfilled' | 'cancelled';

export interface DeliveryRemainder {
  id: string;
  original_delivery_id: string;
  order_id: string;
  order_item_id: string;
  customer_id: string;
  product_id: string;
  quantity_remaining: number;
  unit_size: string | null;
  status: DeliveryRemainderStatus;
  followup_delivery_id: string | null;
  notes: string | null;
  reminder_sent_at: string | null;
  escalation_sent_at: string | null;
  created_at: string;
  updated_at: string;
  // Joined fields from RPC
  customer_name?: string;
  product_name?: string;
  original_delivery_number?: string;
  original_delivery_date?: string;
  order_number?: string;
}

// Stage 1B-1A durable acknowledgement for delivery/job work captured offline.
// Browser code reads the sanitized RPC result, never the table directly.
export type OfflineActionOperation = 'complete_delivery' | 'complete_job';
export type OfflineActionReceiptStatus = 'received' | 'succeeded' | 'needs_review';
export type OfflineActionReviewResolution = 'already_completed' | 'abandoned';
export type OfflineActionFailureCode =
  | 'ACTOR_MISMATCH'
  | 'IDEMPOTENCY_KEY_REUSE'
  | 'LEGACY_OUTCOME_UNKNOWN'
  | 'NOT_AUTHORIZED'
  | 'PAYLOAD_INVALID'
  | 'PAYLOAD_TOO_LARGE'
  | 'RESULT_INVALID'
  | 'RETRY_LIMIT'
  | 'TARGET_NOT_FOUND'
  | 'TARGET_STATE_CONFLICT'
  | 'UNEXPECTED_SERVER_ERROR'
  | 'UNSUPPORTED_OPERATION'
  | 'UNSUPPORTED_SCHEMA_VERSION';

export type OfflineActionRpcErrorCode =
  | OfflineActionFailureCode
  | 'AUTH_REQUIRED'
  | 'OFFLINE_ACTION_ID_REUSE'
  | 'OFFLINE_ACTION_NEEDS_REVIEW'
  | 'OFFLINE_STAGE_CONFLICT'
  | 'OFFLINE_STAGE_RATE_LIMIT'
  | 'OFFLINE_STAGE_DAILY_CAP'
  | 'OFFLINE_STAGE_REVIEW_BACKLOG'
  | 'OFFLINE_RESOLUTION_INVALID'
  | 'OFFLINE_ACTION_NOT_REVIEWABLE'
  | 'OFFLINE_ACTION_ALREADY_RESOLVED'
  | 'REASON_REQUIRED'
  | 'IDEMPOTENCY_ARGUMENT_MISMATCH';

// The database keeps DEFAULT NULL to satisfy CRX's one-overload mutator rule,
// but every app caller must supply a real key. These stricter app-layer types
// prevent the generated optional parameter from leaking into browser code.
export interface StageOfflineActionArgs {
  p_client_action_id: string;
  p_operation: OfflineActionOperation;
  p_entity_id: string;
  p_schema_version: number;
  p_client_created_at: string;
  p_payload: { [key: string]: Json | undefined };
  p_idempotency_key: string;
  p_entity_snapshot_at?: string;
}

export interface ProcessOfflineActionArgs {
  p_client_action_id: string;
  p_idempotency_key: string;
}

/** Shape shared by stage/process responses. Individual states omit fields that do not apply. */
export interface OfflineActionReceiptResult {
  client_action_id: string;
  operation: OfflineActionOperation;
  entity_id: string;
  client_created_at?: string;
  status: OfflineActionReceiptStatus;
  result?: Record<string, unknown> | null;
  failure_code?: OfflineActionFailureCode | null;
  failure_summary?: string | null;
  attempt_count?: number;
  received_at?: string;
  review_resolution?: OfflineActionReviewResolution | null;
  review_note?: string | null;
  resolved_at?: string | null;
  resolved_by?: string | null;
  updated_at?: string;
}

/** Full sanitized lookup returned by get_offline_action_status. */
export interface OfflineActionStatusResult extends OfflineActionReceiptResult {
  actor_id: string;
  schema_version: number;
  result: Record<string, unknown> | null;
  failure_code: OfflineActionFailureCode | null;
  failure_summary: string | null;
  attempt_count: number;
  last_attempt_at?: string | null;
  received_at: string;
  succeeded_at?: string | null;
  needs_review_at?: string | null;
  updated_at: string;
}

export interface OfflineActionReviewQueueItem {
  client_action_id: string;
  actor_id: string;
  actor_name: string;
  operation: OfflineActionOperation;
  entity_id: string;
  failure_code: OfflineActionFailureCode;
  failure_summary: string;
  attempt_count: number;
  client_created_at: string;
  received_at: string;
  needs_review_at: string;
  updated_at: string;
  review_resolution: OfflineActionReviewResolution | null;
  review_note: string | null;
  resolved_at: string | null;
  resolved_by: string | null;
  resolver_name: string | null;
}

export interface OfflineActionReviewQueueResult {
  items: OfflineActionReviewQueueItem[];
  total: number;
  limit: number;
  offset: number;
}

export interface ResolveOfflineActionArgs {
  p_client_action_id: string;
  p_resolution: OfflineActionReviewResolution;
  p_note: string;
  p_idempotency_key: string;
}

export interface ResolveOfflineActionResult {
  client_action_id: string;
  operation: OfflineActionOperation;
  entity_id: string;
  status: 'needs_review';
  review_resolution: OfflineActionReviewResolution;
  review_note: string;
  resolved_at: string;
  resolved_by: string;
  updated_at: string;
}

export type POStatus = 'draft' | 'submitted' | 'partially_received' | 'fully_received' | 'cancelled' | 'closed';

export interface PurchaseOrder {
  id: string;
  po_number: string;
  vendor: string;
  status: POStatus;
  submitted_date: string | null;
  expected_delivery_date: string | null;
  total_cost?: number | null;
  total_cost_cents?: number | null;
  notes: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  cancelled_at?: string | null;
  cancelled_by?: string | null;
  cancel_reason?: string | null;
  closed_at?: string | null;
  closed_by?: string | null;
  close_reason?: string | null;
  /** KI-144: the vendor the PO's text named when written; kept across vendor renames. */
  vendor_id?: string | null;
}

export interface CostSuggestion { vendor: string; cents: number }

export interface POItemDraft {
  key: string;
  product_id: string;
  quantity_ordered: string;
  unit_cost: string;
  unit_size: string;
  /** True once unit_cost came from an admin's costed catalog or an admin's typing. */
  costFromAdmin?: boolean;
  /** The user typed this line's unit cost, so no suggestion replaces it. */
  costEdited?: boolean;
  // The preferred vendor's last cost, applied while the PO is for that vendor.
  suggestion?: CostSuggestion;
}

export interface PurchaseOrderItem {
  id: string;
  purchase_order_id: string;
  product_id: string;
  product_name?: string;
  quantity_ordered: number;
  unit_cost?: number | null;
  unit_cost_cents?: number | null;
  quantity_received: number;
  unit_size: string | null;
  notes: string | null;
  product_supplier_link_id?: string | null;
  supplier_price_observation_id?: string | null;
  inventory_units_per_supplier_unit_snapshot?: number | null;
  cost_provenance?: 'manual' | 'supplier_observation' | 'legacy' | null;
  cost_snapshot_at?: string | null;
  /** A non-admin's line: its cost is the catalog cost until an admin confirms or changes it. */
  cost_needs_review?: boolean;
  product?: Product;
}

/** A product's net-margin floor (ratio, like Product.tier1_margin). No row = no floor. Admin-only. */
export interface ProductMarginFloor {
  product_id: string;
  margin_floor: number;
  set_by: string | null;
  set_reason: string | null;
  created_at: string;
  updated_at: string;
}

/** Append-only history of a product's margin floor; new_margin_floor null = cleared. Admin-only. */
export interface ProductMarginFloorChange {
  id: string;
  product_id: string;
  old_margin_floor: number | null;
  new_margin_floor: number | null;
  reason: string | null;
  changed_by: string | null;
  created_at: string;
}

/** The one "Lock rates" record (20261107060000). While locked, product rates change only by correction. */
export interface ProductRateLock {
  is_locked: boolean;
  changed_by_name: string | null;
  changed_at: string;
  reason: string | null;
}

/** A product's rates and per-acre prices (legacy dollars, rounded to the cent by the database). */
export interface ProductRateValues {
  rate_per_acre: number | null;
  rate_unit: string | null;
  suggested_rate: string | null;
  tier1_price_per_acre: number | null;
  tier2_price_per_acre: number | null;
  tier3_price_per_acre: number | null;
}

export interface ProductRateWriteResult {
  product_id: string;
  product_name: string;
  pricing_version: number;
  before: ProductRateValues;
  after: ProductRateValues;
}

/** The tier 1-3 per-acre prices a rate correction would save, before it is confirmed. */
export type ProductRatePerAcre = Pick<ProductRateValues, 'tier1_price_per_acre' | 'tier2_price_per_acre' | 'tier3_price_per_acre'>;
export interface ProductRatePreview {
  before: ProductRatePerAcre;
  after: ProductRatePerAcre;
}

/** One row of the admin-only, append-only purchase-order cost history (20261021140000). */
export type PurchaseOrderCostChangeSource = 'entered' | 'edited' | 'catalog_default' | 'set_by_admin' | 'confirmed';

export interface PurchaseOrderItemCostChange {
  id: string;
  purchase_order_id: string;
  purchase_order_item_id: string;
  product_id: string | null;
  old_unit_cost_cents: number | null;
  new_unit_cost_cents: number;
  quantity_received_at_change: number;
  source: PurchaseOrderCostChangeSource;
  reason: string | null;
  changed_by: string | null;
  created_at: string;
}

// ── Receiving ─────────────────────────────────────────────────

export type ReceivingCondition = 'good' | 'damaged' | 'short' | 'wrong_product' | 'mixed';
export type UsableReceivingCondition = Extract<ReceivingCondition, 'good' | 'short'>;

export interface ReceivingRecord {
  id: string;
  purchase_order_id: string;
  po_item_id: string;
  product_id: string;
  quantity_received: number;
  received_by: string;
  received_at: string;
  notes: string | null;
  condition: ReceivingCondition;
  lot_number: string | null;
  storage_location: string;
  unit_size: string | null;
  created_at: string;
  is_non_returnable?: boolean;
  // Joined fields from RPC
  po_number?: string;
  vendor?: string;
  product_name?: string;
  received_by_name?: string;
  photo_count?: number;
}

export interface ReceivingPhoto {
  id: string;
  receiving_record_id: string;
  storage_path: string;
  image_url: string;
  caption: string | null;
  uploaded_by: string;
  uploaded_at: string;
  file_size: number | null;
  sort_order: number;
}

export interface ReceivingSummary {
  expected_today: number;
  pending_receipt: number;
  received_this_week: number;
  items_received_ytd: number;
  damaged_this_week: number;
}

export interface Commission {
  id: string;
  /** Source order (chemical-sale channel). NULL on job-sourced rows (U8). */
  order_id: string | null;
  /** Source job (application channel, U8). NULL on order-sourced rows. */
  job_id: string | null;
  /** The field_application invoice that minted a job commission (U8) — reversal
   *  and payout-void liveness are generation-precise on this. NULL on order rows. */
  invoice_id: string | null;
  customer_id: string;
  recipient: string;
  recipient_user_id: string | null;
  split_percentage: number;
  commission_amount: number;
  order_profit?: number | null;
  order_date: string;
  order_number: string;
  customer_name: string;
  season: number | null;
  status: 'pending' | 'paid' | 'cancelled';
  paid_date: string | null;
  paid_note: string | null;
  deleted_at: string | null;
  cancelled_at: string | null;
  cancelled_amount_cents: number | null;
  /** The cancelled commission this row re-creates (set only by fix_delivery). */
  replaces_commission_id?: string | null;
  created_at: string;
}

export type NotePriority = 'low' | 'medium' | 'high' | 'urgent';
export type NoteType = 'note' | 'todo' | 'announcement';

export type LinkedEntityType = 'delivery' | 'order' | 'customer' | 'job' | 'purchase_order' | 'quote' | 'invoice' | 'product';

export interface TeamNote {
  id: string;
  title: string;
  content: string | null;
  note_type: NoteType;
  priority: NotePriority;
  is_completed: boolean;
  completed_by: string | null;
  completed_at: string | null;
  due_date: string | null;
  created_by: string;
  assigned_to: string | null;
  is_pinned: boolean;
  deleted_at: string | null;
  deleted_by: string | null;
  last_escalated_at: string | null;
  linked_entity_type: string | null;
  linked_entity_id: string | null;
  created_at: string;
  updated_at: string;
  creator?: Profile;
  assignee?: Profile;
}

export interface ExtendedTeamNote extends TeamNote {
  tags?: Array<{ id: string; name: string; color: string }>;
  comment_count?: number;
  completer?: { full_name: string } | null;
}

export interface TeamNoteAttachment {
  id: string;
  note_id: string;
  file_url: string;
  file_name: string;
  file_type: string;
  file_size_bytes: number;
  uploaded_by: string;
  created_at: string;
}

export interface TeamBoardDelivery {
  id: string;
  delivery_number: string;
  status: string;
  priority: string;
  scheduled_date: string;
  scheduled_time: string | null;
  delivery_address: string | null;
  delivery_notes: string | null;
  customer_name: string;
  driver_name: string | null;
  assigned_driver: string | null;
  item_count: number;
}

export interface TeamBoardDeliveryData {
  today: TeamBoardDelivery[];
  tomorrow: TeamBoardDelivery[];
  unassigned_count: number;
  today_total: number;
}

export interface YesterdayRecapData {
  completed: Array<{
    id: string;
    delivery_number: string;
    customer_name: string;
    driver_name: string | null;
    completed_at: string;
    item_count: number;
    has_issues: boolean;
  }>;
  issues: Array<{
    id: string;
    delivery_number: string;
    customer_name: string;
    driver_name: string | null;
    issue_type: string;
    issue_description: string | null;
  }>;
  summary: {
    total_completed: number;
    total_with_issues: number;
    total_cancelled: number;
  };
}

export interface TeamNoteComment {
  id: string;
  note_id: string;
  content: string;
  created_by: string;
  deleted_at: string | null;
  deleted_by: string | null;
  parent_id: string | null;
  mentions: string[];
  created_at: string;
  updated_at: string;
  creator?: Profile;
}

export interface ActivityFeedItem {
  id: string;
  event_type: string;
  description: string;
  performed_by: string;
  related_entity_type: string | null;
  related_entity_id: string | null;
  customer_id: string | null;
  created_at: string;
  performer?: Profile;
}

export interface Notification {
  id: string;
  user_id: string;
  title: string;
  message: string;
  notification_type: string;
  is_read: boolean;
  related_entity_type: string | null;
  related_entity_id: string | null;
  created_at: string;
  /** Who sent it (stamped by the DB to the signed-in sender); null = a system notice. */
  created_by: string | null;
  /** Sender's display name, resolved client-side by withSenderNames when another person sent it. */
  sender_name?: string;
}

/**
 * A retry key and the answer it was first given (`idempotency_keys`): database functions record one per
 * request, so a repeated request returns the first result instead of acting twice. Written only by
 * those functions; screens read it to check a retry (KI-83).
 */
export interface IdempotencyKey {
  id: string;
  idempotency_key: string;
  operation: string;
  result: Json | null;
  created_at: string | null;
  expires_at: string | null;
  request_fingerprint: string | null;
  request_actor_id: string | null;
}

export interface AppSetting {
  id: string;
  setting_key: string;
  setting_value: string;
  description: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface IngredientMap {
  id: string;
  branded_ingredient: string;
  generic_product_id: string | null;
  generic_has_bulk: boolean;
  fallback_branded_product: string | null;
  notes: string | null;
  generic_product?: Product;
}

export interface UnitConversion {
  id: string;
  unit: string;
  factor_oz: number;
  unit_type: UnitType;
  notes: string | null;
}

// DM-2 (20261207100000_product_weights): approved weight per gallon (liquid parent) and net weight per
// pack (dry size stocked in Ea/Unit), read through get_product_weights and kept on saved tickets/worksheets.
export type ProductWeightSource = 'measured' | 'sds' | 'label' | 'supplier';
export type ProductWeightReviewState = 'draft' | 'approved' | 'superseded';
export type ProductWeightKind = 'density' | 'net_weight' | 'unit_weight' | 'none';
export type ProductWeightNoneReason = 'no_parent' | 'no_approved_weight' | 'seed_or_each' | 'unit_not_convertible' | 'unknown_form';
export type ProductWeightEventType = 'draft_saved' | 'draft_replaced' | 'approved' | 'corrected' | 'returned_to_draft' | 'draft_rejected';

export interface LiquidDensityBrand {
  brand_id: string;
  brand_name: string;
  epa_registration: string | null;
  manufacturer: string | null;
  sds_link_id: string | null;
  sds_url: string | null;
}

export interface LiquidDensityReview {
  review_open: boolean;
  brands: LiquidDensityBrand[];
}

/** lower(trim(unit)) -> pounds (weight), gallons (volume) or count per unit; names that collide are listed in `ambiguous`. */
export interface WeightUnitFactors {
  factors: Record<string, { kind: 'weight' | 'volume' | 'count'; factor: number }>;
  ambiguous: string[];
}

/** One size's current weight (`_product_weight`): `products[id].weight` in get_product_weights. */
export interface ProductWeight {
  kind: ProductWeightKind;
  /** Present (false) only when the product row does not exist. */
  found?: false;
  none_reason?: ProductWeightNoneReason;
  product_form?: 'liquid' | 'dry' | 'seed' | 'each';
  parent_id?: string;
  lb_per_unit?: number;
  per_unit?: string;
  value_id?: string;
  source?: ProductWeightSource | 'unit';
  value_basis?: Record<string, unknown>;
  reviewed_at?: string;
  reviewed_by?: string;
  reviewed_by_name?: string | null;
  pack_generation?: number;
  member_generation?: number;
  identity_generation?: number;
}

export interface ProductParentDensityValue {
  id: string;
  parent_id: string;
  lb_per_gal: number;
  entered_value: number;
  entered_unit: 'lb_per_gal' | 'specific_gravity';
  source: ProductWeightSource;
  source_note: string | null;
  basis: Record<string, unknown>;
  review_state: ProductWeightReviewState;
  reason: string | null;
  evidence: string | null;
  created_by: string | null;
  created_at: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
  superseded_at: string | null;
}

export interface ProductSizeNetWeightValue {
  id: string;
  product_id: string;
  net_lb: number;
  entered_value: number;
  source: ProductWeightSource;
  source_note: string | null;
  basis: Record<string, unknown>;
  review_state: ProductWeightReviewState;
  reason: string | null;
  evidence: string | null;
  created_by: string | null;
  created_at: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
  superseded_at: string | null;
}

export interface ProductParentDensityState {
  parent_id: string;
  density_version: number;
  identity_generation: number;
}

export interface ProductSizeNetWeightState {
  product_id: string;
  net_weight_version: number;
  pack_generation: number;
  member_generation: number;
}

export interface ProductWeightEvent {
  id: number;
  subject_kind: 'parent_density' | 'size_net_weight';
  parent_id: string | null;
  product_id: string | null;
  event_type: ProductWeightEventType;
  value_id: string | null;
  before_value: unknown[] | null;
  after_value: unknown[] | null;
  reason: string | null;
  evidence: string | null;
  actor_kind: 'user' | 'system';
  changed_by: string | null;
  changed_by_name: string | null;
  changed_at: string;
}

/** The weight a saved blend ticket first used for a product (never changed). */
export interface BlendTicketProductWeight {
  blend_ticket_id: string;
  product_id: string;
  product_name: string;
  product_form: 'liquid' | 'dry' | 'seed' | 'each' | null;
  weight_kind: ProductWeightKind;
  value_id: string | null;
  value_reviewed_at: string | null;
  value_reviewed_by: string | null;
  lb_per_unit: number | null;
  per_unit: string | null;
  unit_factors: WeightUnitFactors;
  source: ProductWeightSource | 'unit' | null;
  value_basis: Record<string, unknown> | null;
  none_reason: ProductWeightNoneReason | null;
  captured_how: 'at_save' | 'backfill_at_apply';
  captured_at: string;
}

export interface BlendTicketWeightBasis {
  blend_ticket_id: string;
  unit_factors: WeightUnitFactors;
  captured_at: string;
}

/** A saved loader worksheet's weight for one product; used only while worksheet_weight_is_valid. */
export interface JobLoaderWorksheetWeight {
  worksheet_id: string;
  product_id: string;
  job_id: string;
  product_name: string;
  product_form: 'liquid' | 'dry' | 'seed' | 'each' | null;
  weight_kind: ProductWeightKind;
  value_id: string | null;
  value_reviewed_at: string | null;
  value_reviewed_by: string | null;
  lb_per_unit: number | null;
  per_unit: string | null;
  unit_factors: WeightUnitFactors;
  source: ProductWeightSource | 'unit' | null;
  value_basis: Record<string, unknown> | null;
  none_reason: ProductWeightNoneReason | null;
  pack_generation: number | null;
  member_generation: number | null;
  identity_generation: number | null;
  captured_at: string;
}

/** get_blend_ticket_weights' per-line weight: the saved row with its name as `captured_name`, or a placeholder. */
export type BlendTicketWeightSnapshot = Omit<BlendTicketProductWeight, 'product_name'> & { captured_name: string };
export type BlendTicketLineWeight =
  | BlendTicketWeightSnapshot
  | { weight_kind: 'none'; none_reason: 'unlinked' | 'not_recorded' };

// DM-1 (20261209100000_product_chemistry): active ingredients on a product parent (Product Stage 2),
// read through get_parent_chemistry; cost per lb of active through get_parent_active_costs (admin).
export type ChemistryRowStatus = 'active' | 'retired';
export type ChemistryStrengthUnit = 'pct_ww' | 'lb_per_gal';
export type ChemistryStrengthBasis = 'active_ingredient' | 'acid_equivalent';
export type ChemistrySource = 'label' | 'sds' | 'supplier' | 'other' | 'epa_lookup';
export type ModeOfActionScheme = 'HRAC' | 'FRAC' | 'IRAC';
export type FertilizerNutrient = 'N' | 'P' | 'K' | 'S' | 'Ca' | 'Mg' | 'B' | 'Cl' | 'Co' | 'Cu' | 'Fe' | 'Mn' | 'Mo' | 'Ni' | 'Zn';
export type FertilizerBasis = 'elemental' | 'oxide';
export type ActiveIngredientEventType = 'created' | 'updated' | 'retired' | 'reactivated';
export type ProductChemistryEventType = 'set' | 'corrected';

export interface ActiveIngredient {
  id: string;
  name: string;
  name_key: string; // generated
  cas: string | null;
  canonical_ingredient_id: string | null;
  canonical_fraction: number | null;
  fraction_basis: 'acid_equivalent' | null;
  is_parent_form: boolean;
  status: ChemistryRowStatus;
  retire_reason: string | null;
  row_version: number;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

export type ProductChemistryEvent = Database['public']['Tables']['product_chemistry_events']['Row'] & {
  event_type: ProductChemistryEventType;
};

export type ProductParentMember = Database['public']['Tables']['product_parent_members']['Row'] & {
  size_role: 'package' | 'bulk' | 'fixed_tote';
  cmp_verify_after: string | null;
};

export interface ProductParentIngredient {
  id: string;
  parent_id: string;
  ingredient_id: string;
  strength_value: number | null;
  label_decimal_places: number | null;
  label_precision_registration: string | null;
  label_precision_date: string | null;
  label_precision_url: string | null;
  label_precision_registration_version: number | null;
  strength_unknown: boolean;
  strength_unit: ChemistryStrengthUnit;
  strength_basis: ChemistryStrengthBasis;
  source: ChemistrySource;
  source_note: string | null;
  status: ChemistryRowStatus;
  /** CMP2-10: on a retired row, the row a label form move replaced it with. */
  replaced_by_row_id: string | null;
  row_version: number;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

/** DM-1b (20270103160000): one Ingredients-tab upload for one parent, waiting for review. Admin read only. */
export type ChemistryChangeProposalStatus = 'proposed' | 'applied' | 'rejected';
export type ChemistryProposalDecision = 'apply' | 'apply_delete' | 'reject';
export interface ChemistryChangeProposal {
  id: string;
  parent_id: string;
  /** The change list in _apply_parent_chemistry's shape (ingredient add / change / retire). */
  items: Array<Record<string, unknown>>;
  has_delete: boolean;
  base_chemistry_version: number;
  proposal_version: number;
  status: ChemistryChangeProposalStatus;
  applied_chemistry_version: number | null;
  created_by: string;
  created_at: string;
  decided_by: string | null;
  decided_at: string | null;
  updated_at: string;
}

/** DM-4 (20270105110000): EPA auto-fill. Admin read only; written only by the four EPA lookup functions. */
export type EpaLinkKind = 'parent' | 'size' | 'parent_brand' | 'legacy_brand';
export type EpaLookupStatus = 'pending' | 'recorded' | 'abandoned';
export type EpaLookupFailureReason = 'not_found' | 'transferred' | 'upstream_error' | 'invalid_result';
export type EpaChemistryProposalStatus = 'proposed' | 'held' | 'committed' | 'rejected' | 'superseded';
export type EpaProposalHoldReason = 'relinked' | 'chemistry_changed' | 'registration_changed';
/** Writable: add, add_name_only, fill, confirm, rup_upgrade. Every other class is shown, never written. */
export type EpaProposalItemClass =
  | 'add' | 'add_name_only' | 'fill' | 'confirm' | 'rup_upgrade'
  | 'differs' | 'differs_typed' | 'differs_epa' | 'differs_identity' | 'epa_conflict' | 'ingredient_retired'
  | 'matches' | 'missing_from_epa';
export type EpaCommitItemResult = 'written' | 'confirmed' | 'skipped' | 'kept_difference';
export interface EpaProposalItem {
  /** 'ing:cas:<cas>', 'ing:name:<name>', 'missing:<ingredient_id>' or 'label:<fact>'. */
  item_id: string;
  kind: 'ingredient' | 'label';
  class: EpaProposalItemClass;
  epa: unknown;
  current: unknown;
  accept_default: boolean;
  note?: string | null;
  change?: Record<string, unknown> | null;
}
export interface EpaLookup {
  id: string;
  parent_id: string;
  epa_registration: string;
  link_kind: EpaLinkKind;
  link_id: string;
  registration_version: number;
  chemistry_version: number;
  status: EpaLookupStatus;
  requested_by: string;
  requested_at: string;
  recorded_at: string | null;
  updated_at: string;
}
export interface EpaLookupFailure {
  id: string;
  lookup_id: string;
  parent_id: string;
  epa_registration: string;
  link_kind: EpaLinkKind;
  link_id: string;
  registration_version: number;
  reason: EpaLookupFailureReason;
  transferred_to: string | null;
  detail: string | null;
  created_by: string;
  created_at: string;
}
export interface EpaChemistryProposal {
  id: string;
  lookup_id: string;
  parent_id: string;
  epa_registration: string;
  link_kind: EpaLinkKind;
  link_id: string;
  registration_version: number;
  chemistry_version: number;
  status: EpaChemistryProposalStatus;
  proposal_version: number;
  hold_reason: EpaProposalHoldReason | null;
  epa_input: Record<string, unknown>;
  items: EpaProposalItem[];
  epa_summary: Record<string, unknown>;
  decided_by: string | null;
  decided_at: string | null;
  decision_reason: string | null;
  commit_result: Record<string, EpaCommitItemResult> | null;
  superseded_by_lookup_id: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface ProductParentModeOfAction {
  id: string;
  parent_id: string;
  ingredient_id: string;
  scheme: ModeOfActionScheme;
  group_code: string;
  /** 'epa_lookup' once the EPA lookup has confirmed it (20261211100000); only the EPA writer removes those. */
  source: 'typed' | 'epa_lookup';
  status: ChemistryRowStatus;
  row_version: number;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

/** MOA-1 (20270108100000): one reviewed resistance group of one active ingredient. Written only by set_active_ingredient_modes. */
export interface IngredientModeOfAction {
  id: string;
  ingredient_id: string;
  scheme: ModeOfActionScheme;
  group_code: string;
  source_note: string;
  status: ChemistryRowStatus;
  row_version: number;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

/** One entry of an ingredient's list, as get_ingredient_mode_users returns it and set_active_ingredient_modes takes it. */
export interface IngredientModeEntry {
  scheme: ModeOfActionScheme;
  group_code: string;
  source_note: string;
}

/** get_parent_mode_groups: a parent's groups, worked out when read (sheet 3.3). */
export interface ParentModeGroups {
  parent_id: string;
  /** Not bumped by an ingredient-list edit: never use it as the cache key for these groups. */
  chemistry_version: number;
  ingredients: {
    ingredient_id: string;
    name: string;
    derived_from: 'from_ingredient' | 'from_acid' | null;
    acid_name: string | null;
    schemes: {
      scheme: ModeOfActionScheme;
      live: string[];
      derived: string[];
      typed: { row_id: string; group_code: string; source: 'typed' | 'epa_lookup' }[];
      status: 'derived' | 'typed' | 'matches' | 'differs';
    }[];
    not_recorded: boolean;
  }[];
  summary: { scheme: ModeOfActionScheme; group_code: string; differs: boolean }[];
  not_recorded_count: number;
}

export interface ProductParentFertilizerAnalysis {
  id: string;
  parent_id: string;
  nutrient: FertilizerNutrient;
  basis: FertilizerBasis;
  percent: number | null;
  percent_unknown: boolean;
  source: ChemistrySource;
  source_note: string | null;
  status: ChemistryRowStatus;
  row_version: number;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

/** One cost-per-lb figure: exact whole cents as a string, or a named refusal (never a number guessed). */
// A figure carries exactly one of cents (exact whole cents as a string) or reason; the other key is absent.
export type ActiveCostFigure =
  | { basis: ChemistryStrengthBasis | FertilizerBasis; cents: string }
  | { basis: ChemistryStrengthBasis | FertilizerBasis; reason: string };

// Payload shapes returned by the chemistry RPCs (not the table rows).
export interface ActiveIngredientSummary {
  id: string;
  name: string;
  cas: string | null;
  canonical_ingredient_id: string | null;
  canonical_name: string | null;
  canonical_fraction: number | null;
  fraction_basis: 'acid_equivalent' | null;
  is_parent_form: boolean;
  provisional: boolean;
  status: ChemistryRowStatus;
  retire_reason: string | null;
  row_version: number;
}

export interface ParentChemistryIngredientRow {
  row_id: string;
  ingredient_id: string;
  name: string;
  cas: string | null;
  provisional: boolean;
  is_parent_form: boolean;
  canonical_ingredient_id: string | null;
  canonical_name: string | null;
  canonical_fraction: number | null;
  strength_value: number | null;
  /** Older chemistry event snapshots predate printed precision. */
  label_decimal_places?: number | null;
  label_precision_registration?: string | null;
  label_precision_date?: string | null;
  label_precision_url?: string | null;
  label_precision_registration_version?: number | null;
  label_precision_current?: boolean;
  strength_unknown: boolean;
  strength_unit: ChemistryStrengthUnit;
  strength_basis: ChemistryStrengthBasis;
  source: ChemistrySource;
  source_note: string | null;
  row_version: number;
}

export interface ParentChemistryModeRow {
  row_id: string;
  ingredient_id: string;
  name: string;
  scheme: ModeOfActionScheme;
  group_code: string;
  source: 'typed' | 'epa_lookup';
  row_version: number;
}

export interface ParentChemistryFertilizerRow {
  row_id: string;
  nutrient: FertilizerNutrient;
  basis: FertilizerBasis;
  percent: number | null;
  percent_unknown: boolean;
  source: ChemistrySource;
  source_note: string | null;
  row_version: number;
}

export interface ParentChemistryValues {
  ingredients: ParentChemistryIngredientRow[];
  modes_of_action: ParentChemistryModeRow[];
  fertilizer: ParentChemistryFertilizerRow[];
}

export interface ChemistryParentSize {
  product_id: string;
  product_name: string;
  size_role: string;
  is_active: boolean;
}

/** get_parent_chemistry (active users). `epa_refusal` is the D-Z gate's message, or null when typed chemistry is allowed. */
export interface ParentChemistry {
  parent_id: string;
  parent_name: string;
  product_form: string;
  is_active: boolean;
  chemistry_version: number;
  chemistry: ParentChemistryValues;
  epa_refusal: string | null;
  sizes: ChemistryParentSize[];
}

/** preview_parent_chemistry_correction (admin). A refused preview has `refusal` and no fingerprint. */
export interface ParentChemistryPreview {
  parent_id: string;
  parent_name: string;
  is_active: boolean;
  chemistry_version: number;
  preview_fingerprint: string | null;
  epa_refusal: string | null;
  before: ParentChemistryValues;
  after: ParentChemistryValues | null;
  changed: boolean;
  refusal: string | null;
  sizes: ChemistryParentSize[];
}

/** preview_parent_label_correction (admin, CMP2-10). A refused preview has `refusal` and no fingerprint. */
export interface LabelCorrectionPreview {
  parent_id: string;
  parent_name: string;
  is_active: boolean;
  chemistry_version: number;
  preview_fingerprint: string | null;
  before: ParentChemistryValues;
  after: ParentChemistryValues | null;
  refusal: string | null;
  sizes: Array<ChemistryParentSize & { epa_registration: string | null }>;
}

export interface ActiveCostRow {
  kind: 'ingredient' | 'fertilizer';
  row_id: string;
  ingredient_id: string | null;
  name: string;
  nutrient: FertilizerNutrient | null;
  strength_value: number | null;
  strength_unit: ChemistryStrengthUnit;
  figure: ActiveCostFigure;
  converted: ActiveCostFigure | null;
  weight_row_id: string | null;
  label: string;
}

export interface ActiveCostSize {
  product_id: string;
  product_name: string;
  is_active: boolean;
  size_role: string;
  product_form: string;
  priced_unit: string | null;
  cost_per_base: { base: 'gal' | 'lb'; cents: string } | null;
  cost_reason: string | null;
  figures: ActiveCostRow[];
}

/** get_parent_active_costs (admin only). Cents are exact whole-number strings. */
export interface ParentActiveCosts {
  parent_id: string;
  parent_name: string;
  chemistry_version: number;
  label: string;
  density: { lb_per_gal: number; weight_row_id: string } | { reason: string };
  reference: { product_id: string | null; source: 'bulk' | 'picked' | null; reason: string | null };
  parent_figures: ActiveCostRow[] | null;
  sizes: ActiveCostSize[];
}

export interface IngredientUsers {
  parents: Array<{ parent_id: string; name: string; is_active: boolean }>;
  forms: Array<{ ingredient_id: string; name: string }>;
}
export type ActiveIngredientWithUsers = ActiveIngredientSummary & IngredientUsers;

/** get_active_ingredient_worklist (admin). */
export interface IngredientWorklist {
  needs_cas: ActiveIngredientWithUsers[];
  possible_duplicates: Array<{ provisional: ActiveIngredientWithUsers; other: ActiveIngredientWithUsers }>;
  retired: ActiveIngredientSummary[];
}

/** preview_active_ingredient_change (admin). */
export interface IngredientChangePreview {
  ingredient: ActiveIngredientSummary;
  usage_fingerprint: string;
  users: IngredientUsers;
  affected_parents: Array<{ parent_id: string; name: string; is_active: boolean; epa_refusal: string | null; sizes: string[] }>;
  after: ActiveIngredientSummary | null;
  changed_fields: string[] | null;
  needs_reason: boolean | null;
  refusal: string | null;
}

// RT-1 draft rates (20261229110000_product_rates_draft.sql). Read by nothing in the app until RT-4.
export type ProductRateBasis = 'per_acre' | 'per_100_gal' | 'per_unit' | 'per_cwt_seed' | 'per_seed_unit';
export type ProductRateSource = 'label' | 'house_standard';
export type ProductRateUnitCode = 'fl_oz' | 'pt' | 'qt' | 'gal' | 'dry_oz' | 'lb' | 'g' | 'mg' | 'each';
export type ProductRateUnitKind = 'volume' | 'weight' | 'each';
export type ProductRateStatus = 'draft' | 'approved';
export type ProductRateOrigin = 'derived_house' | 'derived_text' | 'manual';
export type ProductRateNoteCode =
  | 'no_rate' | 'unit_unknown' | 'unit_not_for_form' | 'basis_suspect' | 'basis_from_text' | 'text_unparsed'
  | 'sizes_disagree' | 'stock_units_differ' | 'above_label' | 'value_invalid';

/** product_rate_units: factor is fluid ounces (volume), milligrams (weight) or 1 (each). */
export interface ProductRateUnit {
  code: ProductRateUnitCode;
  kind: ProductRateUnitKind;
  factor: number;
  label: string;
  legacy_spellings: string[];
}

/** product_rates row (admins only). Rates are below 1e9 with at most 6 decimals (15 significant digits), so the JSON number reads back as the same 6-decimal value; for arithmetic or comparisons convert to exact integer micro-units first, never compute on the raw float. */
export interface ProductRate {
  id: string;
  parent_id: string;
  basis: ProductRateBasis;
  source: ProductRateSource;
  low: number | null;
  recommended: number | null;
  high: number | null;
  unit: ProductRateUnitCode;
  is_quoting_default: boolean;
  status: ProductRateStatus;
  approved_by: string | null;
  approved_at: string | null;
  origin: ProductRateOrigin;
  basis_confirmed: boolean;
  source_text: string | null;
  over_label_reason: string | null;
  row_version: number;
  created_by: string;
  created_at: string;
  updated_by: string;
  updated_at: string;
}

interface ProductRateLabelLimit {
  why?: 'registration_missing' | 'no_label_max' | 'max_basis_differs' | 'max_unit_not_comparable';
  max_label_rate?: number;
  max_label_rate_unit?: string;
}
/** One linked registration, or one active product size's saved maximum (#2428), that a label check could not
 *  compare, or whose maximum the rate exceeds. */
export type ProductRateLabelEntry =
  | (ProductRateLabelLimit & { epa_registration: string })
  | (ProductRateLabelLimit & { product_id: string; product_name: string });

/** The label-maximum check (house rows only; warns, never blocks once a reason is saved). */
export type ProductRateLabelCheck =
  | { status: 'not_applicable' }
  | { status: 'within' }
  | { status: 'not_checked'; why: 'basis_has_no_label_max' | 'basis_unconfirmed' | 'no_registration' | 'registrations_not_seeded' }
  | { status: 'not_checked'; why: 'max_not_comparable'; not_checked: ProductRateLabelEntry[] }
  | { status: 'above'; above: ProductRateLabelEntry[]; not_checked: ProductRateLabelEntry[]; reason_missing: boolean };

/** save_draft_product_rate */
export interface SaveDraftProductRateResult {
  rate_id: string;
  row_version: number;
  label_check: ProductRateLabelCheck;
}

/** delete_draft_product_rate */
export interface DeleteDraftProductRateResult {
  rate_id: string;
  deleted: true;
}

export interface ProductRateDeriveNote {
  note_code: ProductRateNoteCode;
  rate_id: string | null;
  text: string | null;
  detail: unknown;
}

export interface ProductRateDerivedRow {
  rate_id: string;
  source: ProductRateSource;
  basis: ProductRateBasis;
  unit: ProductRateUnitCode;
  low: number | null;
  recommended: number | null;
  high: number | null;
  is_quoting_default: boolean;
  basis_confirmed: boolean;
}

/** derive_draft_product_rates: one entry per parent, in ID order, plus totals. */
export interface DeriveDraftProductRatesResult {
  parents: {
    parent_id: string;
    outcome: 'derived' | 'skipped_has_rows' | 'skipped_sizes_disagree' | 'nothing_to_derive';
    rows: ProductRateDerivedRow[];
    notes: ProductRateDeriveNote[];
  }[];
  totals: {
    parents: number;
    derived: number;
    skipped_has_rows: number;
    skipped_sizes_disagree: number;
    nothing_to_derive: number;
    rows: number;
    notes: number;
  };
}

/** get_parent_draft_rates (admin). */
export interface ParentDraftRates {
  parent_id: string;
  rates: (ProductRate & { unit_label: string; unit_kind: ProductRateUnitKind; label_check: ProductRateLabelCheck })[];
  notes: (ProductRateDeriveNote & { event_id: number; changed_at: string })[];
}

/** RT-3 (20270104110000): one rate review decision per parent; NULL outcome = undecided. Admin read only. */
export type ProductRateOutcome = 'approved_default' | 'no_per_acre_default' | 'needs_label_data';
export interface ProductParentRateOutcome {
  parent_id: string;
  outcome: ProductRateOutcome | null;
  note: string | null;
  /** Moves on every decision and on every change to the parent's rate rows; an absent row is version 0. */
  outcome_version: number;
  decided_by: string | null;
  decided_at: string | null;
  updated_at: string;
}

/** get_rate_review_workbook (admin). Rate values are decimal strings, as stored. */
export interface RateReviewWorkbook {
  parents: {
    parent_id: string;
    parent_name: string;
    /** Current parent activity for the history-only rate review. */
    is_active: boolean;
    product_form: string;
    sizes: string[];
    outcome: ProductRateOutcome | null;
    outcome_note: string | null;
    outcome_version: number;
    /** The decider's full name, not a profile id. */
    outcome_decided_by: string | null;
    outcome_decided_at: string | null;
    /** Set when a recorded approved_default / no_per_acre_default no longer holds (form or label maximum changed since). */
    outcome_problem: string | null;
    rates: {
      rate_id: string;
      basis: ProductRateBasis;
      source: ProductRateSource;
      low: string | null;
      recommended: string | null;
      high: string | null;
      unit: ProductRateUnitCode;
      unit_label: string;
      is_quoting_default: boolean;
      status: ProductRateStatus;
      origin: ProductRateOrigin;
      basis_confirmed: boolean;
      source_text: string | null;
      over_label_reason: string | null;
      row_version: number;
      /** The approver's full name, not a profile id. */
      approved_by: string | null;
      approved_at: string | null;
      label_check: ProductRateLabelCheck;
    }[];
    /** after_values of the latest derivation's notes for this parent. */
    notes: Record<string, unknown>[];
  }[];
  units: { code: ProductRateUnitCode; label: string; kind: ProductRateUnitKind }[];
  totals: {
    rates: number; drafts: number; approved: number; per_100_gal: number; per_100_gal_approved: number;
    parents: number; parents_undecided: number; approved_default: number; no_per_acre_default: number; needs_label_data: number;
    outcomes_no_longer_valid: number;
    /** Inactive parents and retained rate/outcome history; excluded from active readiness counts. */
    inactive_parents: number; inactive_rates: number; inactive_approved: number; inactive_outcomes: number;
  };
}

/** One Draft Rates upload row. Values are decimal strings; rate_id null = a new row. */
export interface RateReviewRateRow {
  rate_id: string | null;
  parent_id: string;
  expected_row_version: number | null;
  basis: string | null;
  source: string | null;
  low: string | null;
  recommended: string | null;
  high: string | null;
  unit: string | null;
  is_quoting_default: boolean;
  over_label_reason: string | null;
  decision: 'approve' | 'reopen' | 'delete' | null;
  reason: string | null;
}

/** One Rate Outcomes upload row (only rows the admin edited are sent). */
export interface RateReviewOutcomeRow {
  parent_id: string;
  expected_outcome_version: number;
  outcome: ProductRateOutcome | null;
  note: string | null;
}

/** was = the parent value the draft was derived from; now = the parent's value today (null when cleared). */
export interface RateReviewParentChanged { was: string; now: string | null }
export type RateReviewRowStatus = 'unchanged' | 'change' | 'stale' | 'invalid' | 'not_found';
/** preview_rate_review; commit_rate_review returns the same rows plus counts. */
export interface RateReviewResult {
  rates: {
    /** rate_id / parent_id are absent when the row could not be read at all. */
    index: number; rate_id?: string | null; parent_id?: string | null; name?: string; status: RateReviewRowStatus;
    decision?: 'approve' | 'reopen' | 'delete' | null; problem?: string;
    actions?: ('save' | 'approve' | 'reopen' | 'delete')[] | null; label_check?: ProductRateLabelCheck;
    /** Approving a derived draft whose parent rate moved since it was derived (#1722: warns, never blocks). */
    parent_changed?: RateReviewParentChanged;
  }[];
  outcomes: {
    index: number; parent_id: string | null; name: string | null; outcome?: ProductRateOutcome | null; note?: string | null;
    status: RateReviewRowStatus; problem?: string;
  }[];
}
export interface CommitRateReviewResult extends RateReviewResult {
  rates_changed: number;
  outcomes_changed: number;
}

export type BlendTicketStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'needs_review';
export type BlendTicketReviewStatus = 'unreviewed' | 'approved' | 'rejected';
export type BlendTicketOrderLinkStatus = 'unlinked' | 'linked';
export type BlendTicketPaymentStatus = 'unbilled' | 'billed' | 'prepaid' | 'no_charge';
export type BlendTicketSource = 'ocr' | 'manual' | 'digital';

export interface BlendTicket {
  id: string;
  ticket_number: string;
  uploaded_by: string;
  customer_id: string | null;
  upload_date: string;
  ticket_date: string | null;
  status: BlendTicketStatus;
  review_status: BlendTicketReviewStatus;
  reviewed_by: string | null;
  reviewed_at: string | null;
  ocr_confidence_score: number;
  raw_ocr_text: string | null;
  driver_name: string | null;
  tank_number: string | null;
  applicator_name: string | null;
  signature_detected: boolean;
  notes: string | null;
  job_number: string | null;
  invoice_number: string | null;
  ticket_time: string | null;
  vehicle_info: string | null;
  mixer_name: string | null;
  field_names: string | null;
  total_acres: number | null;
  application_rate: string | null;
  total_volume: number | null;
  total_volume_unit: string | null;
  season: number | null;
  deleted_at: string | null;
  // Phase 1: Entity FKs (alongside text fields for OCR compat)
  applicator_id: string | null;
  vehicle_id: string | null;
  source: BlendTicketSource;
  // Phase 3: Order linkage
  field_id: string | null;
  salesman_id: string | null;
  order_link_status: BlendTicketOrderLinkStatus;
  payment_status: BlendTicketPaymentStatus;
  job_id: string | null;
  application_service_id: string | null;
  manually_corrected_fields: string[];
  created_at: string;
  updated_at: string;
  uploader?: Pick<Profile, 'id' | 'full_name'> | null;
  reviewer?: Pick<Profile, 'id' | 'full_name'> | null;
  customer?: Pick<Customer, 'id' | 'farm_name'> | null;
  field?: Pick<Field, 'id' | 'field_name'> | null;
  job?: Job;
  salesman?: Pick<Profile, 'id' | 'full_name'> | null;
  applicator?: Profile;
  vehicle?: Vehicle;
  application_service?: ApplicationService;
  images?: BlendTicketImage[];
  products?: BlendTicketProduct[];
  blend_ticket_fields?: BlendTicketField[];
}

export interface BlendTicketProduct {
  id: string;
  blend_ticket_id: string;
  product_id: string | null;
  product_name: string;
  quantity: number;
  unit: string | null;
  lot_number: string | null;
  sequence_order: number;
  confidence_score: number;
  manually_corrected: boolean;
  rate_per_acre: number | null;
  rate_per_acre_unit: string | null;
  unit_cost_cents?: number | null;
  unit_price_cents: number | null;
  created_at: string;
  product?: Product;
}

export interface BlendTicketImage {
  id: string;
  blend_ticket_id: string;
  storage_path: string;
  image_url: string;
  file_size: number;
  mime_type: string;
  upload_order: number;
  width: number | null;
  height: number | null;
  created_at: string;
}

// Phase 3: Blend Ticket ↔ Order Linkage
export interface BlendTicketToOrderItem {
  id: string;
  blend_ticket_id: string;
  blend_ticket_product_id: string;
  order_item_id: string;
  order_id: string;
  quantity_applied: number | null;
  notes: string | null;
  created_at: string;
  created_by: string;
  // Joined relations
  order?: Order;
  order_item?: OrderItem;
}

// Phase 1: Per-field tracking for blend tickets
export interface BlendTicketField {
  id: string;
  blend_ticket_id: string;
  field_id: string;
  customer_id: string | null;
  planned_acres: number | null;
  actual_acres: number | null;
  applied_at: string | null;
  applied_by: string | null;
  notes: string | null;
  sort_order: number;
  created_at: string;
  // Joined
  field?: Field;
  customer?: Customer;
  applied_by_profile?: Profile;
}

// Phase 4A: Saved Blend Recipes
export type RecipeType = 'crop_specific' | 'generic';

export interface BlendRecipe {
  id: string;
  name: string;
  description: string | null;
  recipe_type: RecipeType;
  crop_type: string | null;
  timing: string | null;
  created_by: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  // Joined
  creator?: Profile;
  items?: BlendRecipeItem[];
}

export interface BlendRecipeItem {
  id: string;
  recipe_id: string;
  product_id: string;
  product_name: string;
  quantity: number;
  unit: string;
  rate_per_acre: number | null;
  sort_order: number;
  notes: string | null;
  // Optional per-unit price (bigint cents) seeded into job_chemicals.price_per_unit_cents
  // by load_recipe_into_job (Phase 4 / migration 20260618230000 — recipe pricing).
  // Defaults 0; only populated once the recipe-editor price UI lands.
  price_per_unit_cents?: number;
  created_at: string;
  // Joined
  product?: Product;
}

// Phase 2: Billing / Invoices

export type InvoiceType = 'chemical_sale' | 'field_application' | 'misc_charge' | 'credit_memo' | 'opening_balance';
/** invoice_items.charge_type (CHECK invoice_items_charge_type_check, mig 20261021050000). */
// 'standing_discount' (billing plan M4b) and 'sales_tax' (M4a) are written only by the database; never offered as types to pick.
export type InvoiceChargeType = 'freight' | 'application_fee' | 'service' | 'other' | 'standing_discount' | 'sales_tax';
export type InvoiceStatus = 'draft' | 'unposted' | 'posted' | 'paid' | 'overdue' | 'voided' | 'cancelled';

export interface Invoice {
  id: string;
  invoice_number: string;
  order_id: string | null;
  blend_ticket_id: string | null;
  customer_id: string;
  invoice_type: InvoiceType;
  status: InvoiceStatus;
  season: number;
  salesman_id: string | null;
  created_by: string;
  /**
   * Computed field `invoice_post_version` (migrations 20261022022000, 20261022090000), present only
   * when a query selects it: `invoice_postable_version` on the `invoices_postable` view
   * (INVOICES_POSTABLE), aliased to this name by INVOICE_POST_VERSION_COLUMNS.
   * Posting sends it back; the server refuses if the saved invoice changed since.
   */
  invoice_post_version?: string | null;

  // Financial (stored in cents)
  total_amount_cents: number;
  paid_amount_cents: number;
  prepay_applied_cents: number;
  /** Credit-memo application lever (mig 20260711020000). Non-negative on both row types;
   * on a credit_memo it is credit applied OUT, on a real invoice it is credit received IN.
   * Written only by apply_credit_memo_to_invoice / reverse_credit_memo_application. */
  credit_applied_cents: number;
  balance_cents: number; // generated column (5 levers, type-aware: credit adds on memos, subtracts on invoices)

  // Posting workflow
  posted_by: string | null;
  posted_at: string | null;
  voided_by: string | null;
  voided_at: string | null;
  void_reason: string | null;
  /** Ship-now/price-later (sell-side #2): true = invoice for a still-unpriced
   * rush order. CREATION is allowed; post_invoice / post_invoice_group raise
   * PRICING_INCOMPLETE until price_order finalizes and clears this. */
  pricing_pending: boolean;

  // Metadata
  invoice_date: string;
  due_date: string | null;
  // KI-14: true when due_date was typed by hand; false when it follows payment_terms.
  due_date_is_custom: boolean;
  purchase_order_ref: string | null;
  header_notes: string | null;
  footer_notes: string | null;
  // Field-app parity #33: invoice-level payment terms (free text, printed; distinct
  // from customers.payment_terms — an invoice override) + an internal memo that is
  // saved but NOT printed on the customer copy.
  payment_terms: string | null;
  internal_notes: string | null;
  // #33: owner-entered early-pay "Discount Earned" (bigint cents, default 0/off) and
  // its date. INFORMATIONAL/displayed only — it does NOT reduce the GENERATED
  // balance_cents (the real reduction flows through payments/write-off). Never a formula.
  discount_earned_cents: number;
  discount_date: string | null;
  parent_invoice_id: string | null;

  // Field application context (snapshot from job)
  crop_type: string | null;
  field_names: string[] | null;
  total_acres: number | null;
  applicator_name: string | null;
  // Wave B.1 / P2-1: invoice-level "Applied Info" fields. Free-form text;
  // nullable per Mason's Q9 answer (business-internal, not legally required).
  // temperature_text is named explicitly to disambiguate from the numeric
  // temperature fields on BlendTicket / FieldAppLocation / JobAppliedInfo
  // (Wave B audit B-3 / migration 20260507120000).
  wind_direction: string | null;
  temperature_text: string | null;
  // ChemMan Gap-Closeout #1: structured START/END weather captured on the
  // field-application invoice (mirrors job_applied_records' shape exactly). All
  // nullable — weather auto-fill (Open-Meteo) is a convenience and never gates a
  // save; the legacy wind_direction/temperature_text free-text fields above are
  // preserved alongside these for back-compat. source = 'auto' (fetched) |
  // 'manual' (hand-entered/edited). weather_manual_override flags that the user
  // overrode an auto-filled value (compliance audit — modeled, not measured).
  // Optional (?) because not every invoice query selects them; they are present
  // (nullable) on the field-application invoice editor's `select('*')` load.
  start_temp_f?: number | null;
  start_wind_mph?: number | null;
  start_wind_direction?: string | null;
  start_humidity_pct?: number | null;
  start_weather_time?: string | null; // 'HH:MM' / 'HH:MM:SS'
  start_weather_source?: 'auto' | 'manual' | null;
  end_temp_f?: number | null;
  end_wind_mph?: number | null;
  end_wind_direction?: string | null;
  end_humidity_pct?: number | null;
  end_weather_time?: string | null;
  end_weather_source?: 'auto' | 'manual' | null;
  weather_manual_override?: boolean | null;
  // ChemMan Gap-Closeout #2: diluent / carrier-water RATE per acre (gallons/acre),
  // mirroring the job-side jobs.carrier_rate_gpa. Nullable — optional. The TOTAL
  // diluent (rate x applied acres) is computed for display/PDF, NOT stored, because
  // invoices.total_acres is not reliably written on save. A QUANTITY, never money/cents.
  diluent_rate_gpa?: number | null;
  vehicle_name: string | null;
  application_date: string | null;
  job_id: string | null;
  total_cost_cents?: number | null;

  is_quick_delivery?: boolean;
  write_off_cents: number;
  invoice_group_id: string | null;
  application_service_id: string | null;
  delivery_id: string | null;
  // Per-line split billing (mig 20260720213000, flag-gated/additive). Server-computed
  // suppression flag for a fully-$0 split child: 'suppressed_zero_total' means "record it,
  // show it in the account summary, but do NOT email it" (a paid-in-full invoice at $0 stays
  // 'normal' and emailable). Back-link to the field_app_billing_sets row that produced this
  // child invoice. Both default-neutral until the split feature ships. Optional (?)
  // because the migration is not applied yet and no invoice query selects them today
  // (same convention as the additive weather fields above); the DB column is NOT NULL
  // with default 'normal' once live.
  send_disposition?: 'normal' | 'suppressed_zero_total';
  field_app_billing_set_id?: string | null;

  deleted_at: string | null;
  created_at: string;
  updated_at: string;

  // Relations
  customer?: Customer;
  order?: Order;
  salesman?: Profile;
  items?: InvoiceItem[];
  shares?: InvoiceShare[];
}

/** One application of a credit memo to an open invoice (mig 20260711030000).
 * Immutable/append-only: a reversal stamps reversed_at/by/reason, never deletes.
 * Written only by apply_credit_memo_to_invoice / reverse_credit_memo_application. */
export interface CreditMemoApplication {
  id: string;
  credit_memo_id: string;
  target_invoice_id: string;
  amount_cents: number;
  applied_by: string;
  applied_at: string;
  reversed_at: string | null;
  reversed_by: string | null;
  reversal_reason: string | null;
}

export interface InvoiceItem {
  id: string;
  invoice_id: string;
  order_item_id: string | null;
  product_id: string | null;
  description: string;
  quantity: number;
  unit_price_cents: number;
  extended_cents: number;
  cost_cents?: number | null;
  sort_order: number;
  rate_per_acre: number | null;
  acres: number | null;
  unit_size: string | null;
  rate_unit: string | null;
  total_applied: number | null;
  total_applied_unit: string | null;
  total_applied_gl_lb: number | null;
  gl_lb_unit: string | null;
  epa_registration: string | null;
  product_form: string | null;
  // Field-app parity #25: ChemMan per-line Warehouse (free text) + Vendor
  // (defaults from products.vendor, editable). Informational; never priced.
  warehouse: string | null;
  vendor: string | null;
  is_application_fee: boolean;
  quoted_price_cents: number | null;
  price_source: 'quoted' | 'tier' | 'manual' | null;
  tote_number: string | null;
  notes: string | null;
  // Per-line split billing (mig 20260720213000, additive). When set, this item was
  // produced by a split billing line and its qty/price MUST be read-only in the
  // InvoiceDetail editor (extended_cents is the server-allocated residual — never
  // recompute qty x price for a split line). Optional (?) — additive column, not
  // selected by today's queries; nullable in the DB once live.
  billing_line_id?: string | null;
  // Forward PR #361 ledger fields. Optional until the reviewed migration is
  // applied live and the generated schema artifacts are refreshed.
  return_credit_cogs_cents?: number | null;
  return_credit_source_item_id?: string | null;
  /** Tier (1-3) in effect when the line was written; NULL = unknown (older lines) or not a product
   * line. Stamped by a trigger (20261027060000); never written by the app. Optional until the
   * screens select it. */
  price_tier_at_sale?: 1 | 2 | 3 | null;
  // Goal 3 charge line (mig 20261021050000): set only on a line with no product, quantity 1 and
  // no cost. Every line of an invoice made from scratch carries one.
  charge_type?: InvoiceChargeType | null;
  created_at: string;
  updated_at: string;
  product?: Product;
}

// ── Invoice Shares (grower splits for PDF display) ──────────────────────

export interface InvoiceShare {
  id: string;
  invoice_id: string;
  customer_id: string;
  customer_name: string;
  split_percentage: number;
  acres: number | null;
  amount_cents: number;
  is_primary: boolean;
  sort_order: number;
  price_per_acre_cents: number | null;
  pricing_note: string | null;
  created_at: string;
  customer?: Customer;
}

// ── Per-line split billing (migs 20260720213000 / 020000 / 030000) ──────────
// Flag-gated, additive. A "billing set" is one durable field-application billing
// event; it has one server-created "billing line" per chemical/service/flat fee;
// each billing line is allocated across customers into per-line "shares" bound 1:1
// to the invoice_item they produced. Money is bigint cents; split_micro_pct is
// integer micro-percent (100000000 = 100%). Frozen while the parent invoice is
// posted; an append-only snapshot preserves post history across unpost/edit/repost.

export interface FieldAppBillingSet {
  id: string;
  invoice_group_id: string | null;
  source_job_id: string | null;
  created_by: string | null;
  created_at: string;
}

export type FieldAppBillingLineKind = 'chemical' | 'service' | 'fuel_surcharge' | 'flat_fee';

export interface FieldAppBillingLine {
  id: string;
  billing_set_id: string;
  line_kind: FieldAppBillingLineKind;
  product_id: string | null;
  application_service_id: string | null;
  description: string | null;
  source_quantity: number | null;
  source_acres: number | null;
  source_unit_price_cents: number | null;
  source_line_cents: number | null;
  sort_order: number;
  created_at: string;
}

export type SplitBasePriceSource =
  | 'manual' | 'quoted' | 'tier' | 'service_rate' | 'service_default' | 'grower_share' | 'flat';

export interface InvoiceLineShare {
  id: string;
  billing_line_id: string;
  invoice_item_id: string;
  customer_id: string;
  split_mode: 'field_default' | 'custom';
  split_micro_pct: number; // micro-percent, 0..100000000
  allocated_quantity: number | null;
  allocated_acres: number | null;
  base_unit_price_cents: number;
  base_price_source: SplitBasePriceSource;
  price_mode: 'default' | 'override';
  unit_price_cents: number;
  amount_cents: number; // == the child invoice_item.extended_cents (authoritative)
  split_override_reason: string | null;
  price_override_reason: string | null;
  calculation_hash: string;
  vector_hash: string;
  created_by: string;
  created_at: string;
}

export interface InvoiceLineShareSnapshot {
  id: string;
  invoice_id: string;
  billing_line_id: string | null;
  customer_id: string;
  posted_at: string;
  split_micro_pct: number;
  allocated_quantity: number | null;
  allocated_acres: number | null;
  unit_price_cents: number;
  amount_cents: number;
  // Self-contained line identity (Codex round-4) — survives the source rows being deleted on re-save.
  line_kind?: string | null;
  product_id?: string | null;
  application_service_id?: string | null;
  line_description?: string | null;
  // Override/pricing provenance (Codex round-7 P2) — nullable; pre-fix snapshot rows have none.
  base_unit_price_cents?: number | null;
  base_price_source?: string | null;
  split_mode?: string | null;
  price_mode?: string | null;
  split_override_reason?: string | null;
  price_override_reason?: string | null;
  calculation_hash?: string | null;
  vector_hash?: string | null;
  snapshot_reason: string;
  created_at: string;
}

// ── Invoice & Statement PDF Data Types ──────────────────────────────────

// Shared with send-email, which draws emailed invoices itself (KNOWN_ISSUES KI-98).
export type { InvoicePrintOptions } from '../../supabase/functions/_shared/pdf/invoicePdf.ts';

export interface StatementOptions {
  mode: 'summary' | 'detailed';
  show_shares: boolean;
  as_of_date: string;
}

export interface DetailedStatementData {
  customer: {
    id: string;
    farm_name: string;
    contact_name: string | null;
    account_number: string | null;
    email: string | null;
    phone: string | null;
    billing_address: string | null;
    city: string | null;
    state: string | null;
    zip: string | null;
    payment_terms: string | null;
  };
  transactions: DetailedStatementTransaction[];
  aging: {
    current_cents: number;
    days_30_cents: number;
    days_60_cents: number;
    days_90_cents: number;
    over_120_cents: number;
  };
  outstanding_balance_cents: number;
  /** Gross positive invoice balance; open credit memos remain separate by design. */
  open_credit_cents: number;
  /** Gross open invoices less unapplied credit memos, BEFORE prepayment; show amountDue via getStatementAccountPosition. May be negative. */
  net_account_position_cents: number;
  /** Today's unapplied prepayment (sum of prepay_credits.balance_cents, verified equal to customers.prepay_balance_cents); a past-dated call refuses if prepay changed after the cutoff. */
  prepay_available_cents: number;
  /** Gross open invoices less unapplied credit memos less available prepayment; may be negative. */
  amount_due_cents: number;
  as_of_date: string;
  mode: 'summary' | 'detailed';
}

export interface DetailedStatementTransaction {
  invoice_number: string;
  invoice_date: string;
  due_date: string | null;
  invoice_type: string;
  status: string;
  days_aged: number;
  description: string;
  crop_type: string | null;
  field_names: string[] | null;
  total_acres: number | null;
  grower_names: string[] | null;
  total_amount_cents: number;
  paid_amount_cents: number;
  prepay_applied_cents: number;
  balance_cents: number;
  items: DetailedStatementItem[];
  shares: InvoiceShare[];
  finance_charge_cents: number;
  net_due_cents: number;
  price_per_acre: number | null;
}

export interface DetailedStatementItem {
  product_name: string;
  epa_registration: string | null;
  rate_per_acre: number | null;
  rate_unit: string | null;
  total_applied: number | null;
  total_applied_unit: string | null;
  total_applied_gl_lb: number | null;
  gl_lb_unit: string | null;
  unit_price_cents: number;
  total_cost_cents: number;
  is_application_fee: boolean;
  quantity: number;
  unit_size: string | null;
  product_form: string | null;
}

// ── Allocation Sets ─────────────────────────────────────────────────────

export interface AllocationSet {
  id: string;
  entity_type: 'order' | 'invoice' | 'payment';
  entity_id: string;
  version: number;
  created_by: string | null;
  is_active: boolean;
  notes: string | null;
  customer_id: string | null;
  total_payment_cents: number | null;
  total_allocated_cents: number | null;
  payment_method: string | null;
  reference_number: string | null;
  check_number: string | null;
  payment_date: string | null;
  season: number | null;
  created_at: string;
  updated_at: string | null;
}

export type InvoiceLineAllocation = Database['public']['Tables']['invoice_line_allocations']['Row'];

export interface PrepayCredit {
  id: string;
  customer_id: string;
  season: number;
  original_amount_cents: number;
  balance_cents: number;
  payment_method: string | null;
  reference_number: string | null;
  notes: string | null;
  source_type: string | null;
  source_reference: string | null;
  bucket_label: string | null;
  quote_id: string | null; // roadmap #6: earmark a prepay credit to a booking (quote)
  allocation_set_id: string | null; // the payment whose overpayment minted this credit (null for manual credits)
  created_by: string | null;
  created_at: string;
  updated_at: string;
  customer?: Customer;
}

// Roadmap #6(a): per-booking settlement read shape (get_booking_settlement RPC).
// All *_cents are bigint cents (divide by 100 to display). Qty fields are product
// units; locked_price is numeric dollars per unit (the booked weighted-average).
export interface BookingSettlementLine {
  product_id: string;
  product_name: string | null;
  booked_qty: number;
  drawn_qty: number;
  remaining_qty: number;
  locked_price: number;
  current_price?: number;
  booked_cents: number;
  drawn_cents: number;
  remaining_cents: number;
}

export interface BookingSettlement {
  success: boolean;
  found: boolean;
  quote_id: string;
  quote_number?: string;
  customer_id?: string;
  status?: string;
  season?: number | null;
  is_planned?: boolean;
  lines?: BookingSettlementLine[];
  booked_cents?: number;
  drawn_cents?: number;
  remaining_cents?: number;
  prepay_earmarked_cents?: number;
  prepay_applied_cents?: number;
  prepay_remaining_cents?: number;
}

// Roadmap #6(d): one summary row per open booking (get_open_booking_rollover RPC).
// All *_cents are bigint cents (÷100 to display).
export interface BookingRolloverRow {
  quote_id: string;
  quote_number: string;
  customer_id: string;
  customer_name: string | null;
  status: string;
  season: number | null;
  booked_cents: number;
  drawn_cents: number;
  remaining_cents: number;
  prepay_earmarked_cents: number;
  prepay_remaining_cents: number;
  prepay_applied_cents: number;
}

export interface PrepayApplication {
  id: string;
  prepay_credit_id: string;
  invoice_id: string;
  applied_amount_cents: number;
  applied_by: string | null;
  applied_at: string;
}

// Phase 1: Fields

export interface Field {
  id: string;
  customer_id: string;
  field_name: string;
  legal_description: string | null;
  county: string | null;
  state: string | null;
  total_acres: number | null;
  // Two-acre model (migration 20260623120000): measured = server-computed from the
  // boundary; override = human-typed billable acres (survives a redraw). Billable acres =
  // override_acres ?? measured_acres ?? total_acres. acres_source is GENERATED (never written).
  measured_acres?: number | null;
  override_acres?: number | null;
  acres_source?: 'measured' | 'override' | 'legacy';
  fsa_farm_number: string | null;
  fsa_tract_number: string | null;
  fsa_field_number: string | null;
  crop_type: string | null;
  soil_type: string | null;
  irrigation: boolean;
  notes: string | null;
  is_active: boolean;
  centroid_geojson?: string | null;
  boundary_geojson?: string | null;
  parent_field_id?: string | null;
  created_at: string;
  updated_at: string;
  customer?: Customer;
  billing_defaults?: FieldBillingDefault[];
}

export type FieldObstacleKind =
  | 'oil_well'
  | 'windmill'
  | 'tower'
  | 'tree_line'
  | 'power_line'
  | 'waterway'
  | 'other'
  | 'field_entrance'
  | 'washout'
  | 'pole'
  | 'garden'
  | 'well'
  | 'pivot'
  | 'sensitive_crop'
  | 'gate';

export interface FieldObstacle {
  id: string;
  field_id: string;
  kind: FieldObstacleKind;
  label: string | null;
  point_geojson: { type: 'Point'; coordinates: [number, number] };
  created_by: string | null;
  created_at: string;
  updated_at: string;
  entrance_number: number | null;
}

export interface FieldMarkerState {
  checking?: boolean;
  status: 'loading' | 'complete' | 'incomplete' | 'unavailable' | 'stale';
  markers: FieldObstacle[];
  authors: Map<string, string>;
  authorsUnavailable?: boolean;
  accessDenied?: true;
  checkedAt?: number;
}

// Result shapes for the two-acre RPCs (migration 20260623130000)
export interface SetFieldBoundaryResult {
  field_id: string;
  measured_acres: number;
  billable_acres: number;
  acres_source: 'measured' | 'override';
}

export interface SetFieldOverrideAcresResult {
  field_id: string;
  override_acres: number | null;
  billable_acres: number | null;
  acres_source: 'measured' | 'override' | 'legacy';
}

export interface OverlappingField {
  field_id: string;
  field_name: string | null;
  customer_id: string | null;
  measured_acres: number | null;
  overlap_pct: number;
}

export interface FieldBillingDefault {
  id: string;
  field_id: string;
  customer_id: string;
  split_pct: number;
  is_primary: boolean;
  notes: string | null;
  price_override_cents: number | null;
  pricing_note: string | null;
  /** FP-1: the split version this read-only copy row came from. */
  source_split_version_id: string | null;
  created_at: string;
  updated_at: string;
  customer?: Customer;
}

// Field Dashboard (from get_field_dashboard RPC)
export interface FieldDashboardBillingDefault extends FieldBillingDefault {
  customer_name: string;
}

export interface FieldDashboardField extends Omit<Field, 'billing_defaults'> {
  customer_name: string;
  billing_defaults: FieldDashboardBillingDefault[];
}

export interface FieldDashboardResponse {
  field: FieldDashboardField;
  season_summary: FieldSeasonSummary;
  application_records: FieldApplicationRecord[];
  recent_activity: FieldActivityEntry[];
}

export interface FieldSeasonSummary {
  total_applications: number;
  total_acres_treated: number;
  distinct_products: number;
  season: number;
}

export interface FieldApplicationRecord {
  id: string;
  record_number: string;
  application_date: string;
  application_time: string | null;
  total_acres: number | null;
  total_volume: number | null;
  total_volume_unit: string | null;
  product_data: Array<{
    product_name?: string;
    product_id?: string;
    rate?: number;
    rate_unit?: string;
    quantity?: number;
    unit?: string;
  }>;
  weather_conditions: {
    wind_speed?: number;
    wind_direction?: string;
    temperature?: number;
    humidity?: number;
  } | null;
  notes: string | null;
  source_type: 'job' | 'blend_ticket';
  source_id: string;
  applicator_name: string;
  vehicle_name: string | null;
}

export interface FieldActivityEntry {
  id: string;
  event_type: string;
  description: string;
  performed_by_name: string;
  created_at: string;
}

// Field Import
export interface ParsedImportField {
  index: number;
  field_name: string;
  customer_id: string | null;
  legal_description: string | null;
  county: string | null;
  state: string | null;
  total_acres: number | null;
  crop_type: string | null;
  fsa_farm_number: string | null;
  fsa_tract_number: string | null;
  fsa_field_number: string | null;
  soil_type: string | null;
  irrigation: boolean;
  notes: string | null;
  boundary_geojson: object;
  // Full original geometry (multi-part preserved) sent to set_field_boundary on save;
  // boundary_geojson above is the largest-ring display polygon. (migration 20260623130000)
  full_boundary_geojson: object;
  full_acres: number;   // geodesic acres of the FULL geometry — pre-checked against the band on import
  // The acreage the FILE itself reported (the mapped "Acres" attribute), if any. On import this
  // becomes the field's billable override (owner choice 2026-06-23) so the bill matches the
  // grower's own records; measured map acres (full_acres) are kept underneath for the divergence
  // check. null when the file carried no acreage column → the field bills on the measured acres.
  stated_acres: number | null;
  centroid_geojson: object;
  calculated_acres: number;
  raw_properties: Record<string, unknown>;
  errors: string[];
  isValid: boolean;
}

// Phase 5: Inventory Enhancements

export interface Warehouse {
  id: string;
  name: string;
  code: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  is_active: boolean;
  is_default: boolean;
  created_at: string;
  updated_at: string;
}

export type CycleCountStatus = 'in_progress' | 'completed' | 'cancelled';

export interface CycleCount {
  id: string;
  count_number: string;
  warehouse: string;
  status: CycleCountStatus;
  /** Required after migration 20260831212415 is applied. */
  item_revision?: number;
  initiated_by: string;
  completed_by: string | null;
  notes: string | null;
  started_at: string;
  completed_at: string | null;
  created_at: string;
  // Joined
  initiator?: Profile;
  completer?: Profile;
  items?: CycleCountItem[];
}

export interface CycleCountItem {
  id: string;
  cycle_count_id: string;
  product_id: string;
  inventory_id: string | null;
  expected_qty: number;
  counted_qty: number | null;
  variance: number | null;
  variance_pct: number | null;
  is_counted: boolean;
  counted_by: string | null;
  counted_at: string | null;
  notes: string | null;
  created_at: string;
  // Joined
  product?: Product;
}

// Phase 6: Returns / RMA

export type ReturnStatus = 'requested' | 'approved' | 'received' | 'credited' | 'rejected' | 'cancelled';
export type ReturnReason = 'defective' | 'damaged' | 'wrong_product' | 'overstock' | 'expired' | 'other';
export type ReturnItemCondition = 'unopened' | 'opened' | 'damaged' | 'expired';

export interface Return {
  id: string;
  return_number: string;
  order_id: string | null;
  customer_id: string;
  status: ReturnStatus;
  reason: ReturnReason;
  reason_notes: string | null;
  requested_by: string;
  approved_by: string | null;
  received_by: string | null;
  total_credit_cents: number;
  credit_invoice_id: string | null;
  credited_by: string | null;
  requested_at: string;
  approved_at: string | null;
  received_at: string | null;
  credited_at: string | null;
  // Wave B.2 / P4-4: cancellation triplet, mirrors approved/received/credited.
  cancelled_at: string | null;
  cancelled_by: string | null;
  cancellation_reason: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  // Joined
  customer?: Customer;
  order?: Order;
  requester?: Profile;
  items?: ReturnItem[];
}

export interface ReturnItem {
  id: string;
  return_id: string;
  order_item_id: string | null;
  product_id: string;
  product_name: string;
  quantity: number;
  unit: string;
  unit_price_cents: number;
  extended_cents: number;
  condition: ReturnItemCondition;
  restock: boolean;
  restocked: boolean;
  sort_order: number;
  notes: string | null;
  created_at: string;
  // Joined
  product?: Product;
}

// Phase 7: Compliance, Rebates, AR Aging

export type LicenseType = 'private' | 'commercial' | 'public';

export interface ApplicatorLicense {
  id: string;
  /** Customer-held license (RUP buyer). NULL when staff-held. */
  customer_id: string | null;
  /** Staff-held license (internal applicator profile). NULL when customer-held. */
  profile_id: string | null;
  license_number: string;
  license_type: LicenseType;
  holder_name: string;
  state: string;
  issued_date: string | null;
  expiry_date: string;
  certification_categories: string[] | null;
  is_active: boolean;
  notes: string | null;
  created_at: string;
  updated_at: string;
  // Joined
  customer?: Customer;
}

export type RebateType = 'per_unit' | 'percentage' | 'volume_tier' | 'flat';
export type RebateProgramStatus = 'active' | 'expired' | 'closed';
export type RebateClaimStatus = 'pending' | 'submitted' | 'approved' | 'paid' | 'rejected';

export interface RebateProgram {
  id: string;
  program_name: string;
  manufacturer: string;
  season: number;
  product_id: string | null;
  rebate_type: RebateType;
  rebate_amount: number;
  rebate_pct: number | null;
  min_volume: number | null;
  max_volume: number | null;
  start_date: string;
  end_date: string;
  status: RebateProgramStatus;
  notes: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  // Joined
  product?: Product;
}

export interface RebateClaim {
  id: string;
  program_id: string;
  order_id: string | null;
  customer_id: string | null;
  product_id: string | null;
  claim_number: string;
  quantity: number;
  claim_amount_cents: number;
  status: RebateClaimStatus;
  submitted_date: string | null;
  approved_date: string | null;
  paid_date: string | null;
  paid_amount_cents: number | null;
  manufacturer_ref: string | null;
  notes: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  // Joined
  program?: RebateProgram;
  order?: Order;
  customer?: Customer;
  product?: Product;
}

/** A get_ar_aging row whose balance could be rebuilt as of the date. */
export interface ARAgingPricedRow {
  customer_id: string;
  farm_name: string;
  current_amount: number;
  days_30: number;
  days_60: number;
  days_90: number;
  over_90: number;
  total_outstanding: number;
  prepay_balance_cents: number;
  open_credit_cents: number;
  unavailable_reason: null;
}

/** KI-95: a customer whose balance cannot be rebuilt as of the date. Every amount is null; never read one as $0. */
export interface ARAgingUnavailableRow {
  customer_id: string;
  farm_name: string;
  current_amount: null;
  days_30: null;
  days_60: null;
  days_90: null;
  over_90: null;
  total_outstanding: null;
  prepay_balance_cents: null;
  open_credit_cents: null;
  unavailable_reason: string;
}

/** What get_ar_aging(date) returns: narrow with isPricedAgingRow before summing or formatting an amount. */
export type ARAgingRow = ARAgingPricedRow | ARAgingUnavailableRow;

export interface CustomerStatementRow {
  transaction_date: string;
  transaction_type: string;
  reference_number: string;
  description: string;
  amount_cents: number;
  running_balance: number;
}

export interface SeasonComparisonRow {
  metric: string;
  season_a_val: number;
  season_b_val: number;
  change_pct: number | null;
}

// Sprint 7: Vehicles

export type VehicleType = 'ground' | 'air';
export type VehicleStatus = 'active' | 'inactive' | 'maintenance';

export interface Vehicle {
  id: string;
  vehicle_name: string;
  vehicle_type: VehicleType;
  category: string | null;
  capacity_gallons: number | null;
  capacity_unit: string | null;
  registration: string | null;
  status: VehicleStatus;
  notes: string | null;
  /** The rig's normal finished gallons per acre; prefills a new job's carrier_rate_gpa (20270419180000). */
  default_carrier_gpa?: number | null; // admin_vehicle_register does not return it
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

// Equipment fields used by Job Detail and its worksheets.
export type JobVehicle = Pick<Database['public']['Tables']['vehicles']['Row'],
  'id' | 'vehicle_name' | 'vehicle_type' | 'category' | 'capacity_gallons' | 'capacity_unit' | 'status'>;

// Application Services (custom application pricing per vehicle/service)

// cost_per_acre_cents is NOT on this interface. Migration 20260729015706 revoked
// that column from the `authenticated` DB role, so it never arrives on an ordinary
// table read or on an embedded `application_service` relation — only admins can
// reach it, and only through admin_get_application_service_costs. A type that
// promised the field would be lying to every one of those call sites.
export interface ApplicationService {
  id: string;
  name: string;
  vehicle_id: string | null;
  default_rate_per_acre_cents: number;
  is_active: boolean;
  sort_order: number;
  /** Whether CRX bills the customer for this service; written only by admin_save_application_service. */
  bills_customer: boolean;
  /** Outside company (vendor) for a custom applicator service. */
  outside_vendor_id: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  vehicle?: Vehicle;
}

// The admin-only shape: a service row with the internal cost merged back in from
// admin_get_application_service_costs. Use this ONLY where that RPC was called.
//
// `null` means "the cost could not be read" — the table read and the cost RPC are
// two separate calls and the second can fail on its own (a non-admin, or a build
// deployed before the migration that creates the RPC). That is NOT the same fact
// as a cost of zero, and the difference is expensive: rendering or exporting an
// unread cost as $0.00 puts a fabricated 100%-margin number in an admin's CSV or
// PDF, and on the detail page it would be written back over the real cost on the
// next unrelated save. Render it as "-", never as a figure.
export interface ApplicationServiceWithCost extends ApplicationService {
  cost_per_acre_cents: bigint | null;
}

export interface CustomerApplicationRate {
  id: string;
  customer_id: string;
  application_service_id: string;
  rate_per_acre_cents: number;
  season: number;
  notes: string | null;
  created_by: string | null;
  created_at: string;
  customer?: Customer;
  application_service?: ApplicationService;
}

// Sprint 7: Application Records

export interface ApplicationProduct {
  product_id: string;
  product_name: string;
  quantity: number;
  unit: string;
  rate_per_acre: number | null;
  rate_unit: string | null;
  epa_registration: string | null;
  is_rup: boolean;
}

export interface WeatherConditions {
  wind_speed: number | null;
  wind_direction: string | null;
  temperature: number | null;
  humidity: number | null;
}

export interface ApplicationRecord {
  id: string;
  record_number: string;
  source_type: 'job' | 'blend_ticket';
  source_id: string;
  customer_id: string;
  applicator_id: string | null;
  /** U10 (#106b, 2026-07-06) — as-of-application snapshots; profiles rows mutate but the legal record must not. */
  applicator_name: string | null;
  applicator_license_number: string | null;
  /** DEPRECATED — single-field anchor. Phase 2 (2026-04-30): multi-field detail lives in application_record_fields. */
  field_id: string | null;
  application_date: string;
  application_time: string | null;
  product_data: ApplicationProduct[];
  total_acres: number | null;
  total_volume: number | null;
  total_volume_unit: string | null;
  vehicle_id: string | null;
  weather_conditions: WeatherConditions | null;
  /** Crew snapshots captured when a batch work pass is closed into this legal record. */
  crew_members: Json | null;
  notes: string | null;
  season: number | null;
  invoice_id: string | null;
  /** Whether the source operation actually deducted inventory (20270413210000). */
  stock_deducted: boolean;
  /** One-to-one link from the batch work pass closed into this legal record. */
  job_applied_record_id?: string | null;
  start_at?: string | null;
  end_at?: string | null;
  rup_values?: Json;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  // Joined
  customer?: Customer;
  applicator?: Profile;
  field?: Field;
  vehicle?: Vehicle;
  /** Phase 2 (2026-04-30) — per-field rows for multi-field jobs. */
  application_record_fields?: ApplicationRecordField[];
}

// Phase 2 (2026-04-30): per-field rows for multi-field application records.
// One application_records row + N application_record_fields rows; field_id on
// the parent is the legacy single-field anchor (first field of the job).
export interface ApplicationRecordField {
  id: string;
  application_record_id: string;
  field_id: string;
  acres: number;
  sort_order: number;
  created_at: string;
  // Joined
  field?: Field;
}

// B1 Lot Capture & Trace (2026-06-22): one row per (application record, product, lot).
// Multiple lots per product allowed. Written ONLY via set_application_record_lots /
// create_application_record_from_blend_ticket (RPC-only — direct writes are RLS-denied).
// Table application_record_lots (migration 20260622170000); no updated_at (rows are replaced).
export interface ApplicationRecordLot {
  id: string;
  application_record_id: string;
  product_id: string;
  lot_number: string;
  /** Set when the lot was chosen from a received lot; null if free-typed. */
  source_receiving_record_id: string | null;
  /** Informational "how much from this lot" — NOT inventory math. >= 0 or null. */
  quantity_from_lot: number | null;
  unit: string | null;
  notes: string | null;
  created_at: string;
  created_by: string | null;
}

// Input entry for set_application_record_lots(p_lots jsonb). The RPC validates each
// product_id is on the record, any source_receiving_record_id matches the product+lot,
// rejects blank lots and duplicate (product, normalized-lot) pairs.
export interface ApplicationRecordLotInput {
  product_id: string;
  lot_number: string;
  source_receiving_record_id?: string | null;
  quantity_from_lot?: number | null;
  unit?: string | null;
  notes?: string | null;
}

// set_application_record_lots return shape.
export interface SetApplicationRecordLotsResult {
  success: boolean;
  count: number;
}

// get_recent_lots_for_product return row — the application-time suggestion dropdown.
// receiving_record_id lets the editor save source_receiving_record_id so the receipt link
// (and the RPC's provenance validation) is preserved when a suggested lot is chosen.
export interface RecentLotForProduct {
  lot_number: string;
  last_received_at: string;
  receiving_record_id: string;
  source: string;
}

// get_lot_application_trace return row — the recall / compliance lookup (one row per
// application×lot). field_names falls back to the legacy application_records.field_id.
export interface LotApplicationTraceRow {
  application_record_id: string;
  record_number: string;
  product_id: string;
  product_name: string | null;
  lot_number: string;
  quantity_from_lot: number | null;
  unit: string | null;
  application_date: string;
  customer_id: string | null;
  customer_name: string | null;
  applicator_id: string | null;
  applicator_name: string | null;
  field_names: string | null;
  invoice_id: string | null;
  source_receiving_record_id: string | null;
}

// Phase 2 (2026-04-30): start_job RPC return shape.
export interface StartJobResult {
  job_id: string;
  status: 'in_progress';
  started_at: string | null;
  already_started: boolean;
}

// Phase 2/3 (2026-04-30): complete_job RPC return shape.
//   - Phase 2 added field_count (per-field application_record_fields rows)
//   - Phase 3 added short_stock_count (chemicals where inventory went negative
//     and the inventory_transactions row was tagged requires_review = true)
export interface CompleteJobResult {
  success: boolean;
  job_id: string;
  application_record_id: string;
  record_number: string;
  field_count: number;
  short_stock_count: number;
}

// Sprint 8: Job Scheduling

export type JobStatus = 'scheduled' | 'in_progress' | 'completed' | 'cancelled' | 'invoiced';
export type JobStockPath = 'at_completion' | 'batch';

/** Scalar result returned by get_new_job_stock_path(). */
export type GetNewJobStockPathResult = JobStockPath;

/** Safe row returned by get_field_vendor_names(); no pricing or contact fields. */
export interface FieldVendorNameRow {
  id: string;
  name: string;
  archived: boolean;
}

export interface GetFieldVendorNamesParams {
  p_vendor_ids: string[];
}

export type GetFieldVendorNamesResult = FieldVendorNameRow[];

export interface Job {
  id: string;
  job_number: string;
  customer_id: string;
  status: JobStatus;
  /** Immutable stock treatment chosen by the database when the job is created. */
  stock_path: JobStockPath;
  job_date: string;
  /** KI-73 part C: server-stamped when the job first reaches completed/invoiced; never written by the app. */
  completed_at?: string | null;
  /** Set when an applicator or office marks the batch work ready for review. */
  field_work_done_at?: string | null;
  field_work_done_by?: string | null;
  /** Central date on which first-spray product/service prices were captured. */
  field_price_captured_on?: string | null;
  field_ended_unsprayed_at?: string | null;
  field_ended_unsprayed_by?: string | null;
  field_ended_unsprayed_reason?: string | null;
  scheduled_time: string | null;
  applicator_id: string | null;
  vehicle_id: string | null;
  recipe_id: string | null;
  notes: string | null;
  tags: string[] | null;
  batch_id: string | null;
  season: number | null;
  total_acres: number | null;
  total_cost_cents?: number | null;
  total_price_cents: number;
  priority: 'low' | 'normal' | 'high' | 'urgent';
  estimated_hours: number | null;
  invoice_id: string | null;
  quote_id: string | null;
  quote_section_id: string | null;
  /** U8 (#99, 2026-07-06): commission split snapshot copied from the quote at
   *  scheduling — read by transfer_job_to_invoice to mint application-channel
   *  commissions (chemical-line profit only). */
  commission_split: CommissionSplit | null;
  /** Phase 4 (2026-04-30): drives per-acre service fee on transfer_job_to_invoice. */
  application_service_id: string | null;
  /** Copied from the service when it was picked (20270419180000); NULL with no service. */
  application_service_bills_customer: boolean | null;
  application_service_vendor_id: string | null;
  // Field-app parity #1 (2026-06-24): ChemMan scheduling + memo fields.
  call_date: string | null;
  date_proposed: string | null;
  time_proposed: string | null;
  schedule_date: string | null;
  date_expires: string | null;
  consultant_id: string | null;
  loader_comment: string | null;
  additional_info: string | null;
  /** Internal Job/Invoice memo — NEVER printed on customer-facing docs. */
  internal_memo: string | null;
  /** Field-app parity #10: carrier (water/spray) gallons per acre. Spray volume =
   *  total_acres × carrier_rate_gpa drives the loader-worksheet loads count. Not money. */
  carrier_rate_gpa: number | null;
  /** Field-app parity #10: optional per-job loader tank-capacity override (gallons).
   *  When set, wins over the assigned vehicle's capacity_gallons. Not money. */
  loader_tank_capacity: number | null;
  /** Acres treated so far (0 until the as-applied sections land). */
  applied_acres: number;
  /** GENERATED = GREATEST(total_acres - applied_acres, 0). Read-only. */
  remaining_acres: number | null;
  /** Set by save_job to the editing actor (ChemMan "Updated By" column). */
  updated_by: string | null;
  /** Stamped when the WPS notice / applicator printout is generated. */
  printed_at: string | null;
  /** Field-app parity #9: profile who generated the most recent printout
   *  (resolve the name via profile_public_view). Companion to printed_at. */
  last_printed_by: string | null;
  /** Field-app parity #6: nullable FK to a ground crew (filterable job attribute). */
  ground_crew_id: string | null;
  /** Field-app parity #3: nullable FK to a named job batch. The OLD free-text
   *  batch_id label is separate and unchanged. */
  batch_ref: string | null;
  created_by: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  // Joined
  customer?: Customer;
  applicator?: Profile;
  vehicle?: Vehicle;
  recipe?: BlendRecipe;
  job_fields?: JobField[];
  job_chemicals?: JobChemical[];
  job_field_shares?: JobFieldShare[];
  applied_info?: JobAppliedInfo;
  /** Field-app parity #4: colored tags assigned to this job (via job_tag_assignments). */
  job_tags?: JobTag[];
}

// Field-app parity #4 (2026-06-24): color-coded job tags.
// A reusable tag definition (name + hex color). Distinct from team-note tags
// (note_tags) — these are for the Job Schedule list. The dead jobs.tags text[]
// column is NOT used.
export interface JobTag {
  id: string;
  name: string;
  /** Hex color, e.g. '#3b82f6'. DB-constrained to ^#[0-9A-Fa-f]{6}$. */
  color: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

/** Many-to-many link row between a job and a tag. */
export interface JobTagAssignment {
  job_id: string;
  tag_id: string;
  created_at: string;
}

// Field-app parity #3 (2026-06-24): job batches.
// A NAMED batch groups a set of jobs so the office can process/print them as
// one unit. A job belongs to at most one batch via jobs.batch_ref (a separate
// column from the OLD free-text jobs.batch_id label, which is unchanged).
export interface JobBatch {
  id: string;
  name: string;
  description: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

// Field-app parity #8 (2026-06-24): per-user, per-list saved view config.
// One row per (user_id, list_key). `settings` is an opaque jsonb blob whose
// shape the frontend owns (e.g. visible-column ids + show-completed flag).
// RLS-scoped to the owner (auth.uid() = user_id) — a user reads/writes only
// their own rows.
export interface UserListSettings {
  id: string;
  user_id: string;
  list_key: string;
  settings: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

// Field-app parity #6 (2026-06-24): Ground crews.
// A managed crew (the extra hands on the ground for a job). Surfaced first as a
// FILTERABLE job attribute (ChemMan's "Ground Crews" filter); the Applied-Info
// section (#13) attaches crew/members per application later.
export interface GroundCrew {
  id: string;
  name: string;
  is_active: boolean;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

/** A person belonging to a ground crew (crew has-many members). */
export interface GroundCrewMember {
  id: string;
  crew_id: string;
  name: string;
  /** Optional link to a system user; null for a typed-name seasonal hand. */
  profile_id: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

// Phase 4 (2026-04-30): compute_application_service_fee RPC result.
// Single source of truth for fee math: customer override → service default → 0.
export interface ComputeApplicationServiceFeeResult {
  rate_per_acre_cents: number;
  total_fee_cents: number;
  cost_per_acre_cents: number;
  total_cost_cents: number;
  source: 'customer_override' | 'service_default' | 'inactive' | 'none';
  service_name: string | null;
}

export interface JobField {
  id: string;
  job_id: string;
  field_id: string;
  acres_to_treat: number | null;
  // Field-app parity #1 (2026-06-24): per-field agronomy.
  planted_acres: number | null;
  crop: string | null;
  strip: string | null;
  pests: string | null;
  sort_order: number;
  // Joined
  field?: Field;
}

/**
 * Field-app parity #1 (2026-06-24): per-job, per-field customer share %.
 * Defaults from field_billing_defaults; section #26 splits a job's cost by these.
 */
export interface JobFieldShare {
  id: string;
  job_id: string;
  field_id: string;
  customer_id: string;
  split_pct: number;
  is_primary: boolean;
  created_at: string;
  // Joined
  customer?: Customer;
}

/**
 * Field-app parity #16 (2026-06-25): a log file / proof document attached to a
 * field job. Bytes live in the PRIVATE `job-attachments` storage bucket at
 * `<job_id>/<uuid>_<filename>`; this row is the catalog. Job-scoped RLS mirrors
 * jobs_select (admin / sales_rep / the assigned applicator). Downloads use signed
 * URLs (the bucket is private).
 */
export interface JobAttachment {
  id: string;
  job_id: string;
  storage_path: string;
  file_name: string;
  file_size: number | null;
  content_type: string | null;
  uploaded_by: string | null;
  uploaded_at: string;
}

/** One saved vehicle/tank loader worksheet scenario for a field job. */
export interface JobLoaderWorksheet {
  id: string;
  job_id: string;
  vehicle_id: string | null;
  capacity_gal: number;
  carrier_rate_gpa: number | null;
  load_balance_mode: 'proportional' | 'full_loads_remainder';
  /** Null means the load acres are auto-computed. */
  per_load_acres: number[] | null;
  /** Zero-based indexes of loads marked complete. */
  loads_done: number[];
  comment: string | null;
  is_selected: boolean;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Field-app parity #36 (2026-06-26): a per-LOCATION dispatch record. One current
 * dispatch per job_field (location); a location is dispatched to an applicator OR
 * a crew (never both/neither). Written by the dispatch_job_locations RPC (the
 * 3-step wizard's commit). A job split between two applicators has two rows here
 * with different applicator_ids, so the dispatch board aggregates BOTH assignees.
 */
export interface JobLocationDispatch {
  id: string;
  job_field_id: string;
  job_id: string;
  applicator_id: string | null;
  crew_id: string | null;
  dispatched_at: string;
  dispatch_status: 'dispatched' | 'completed' | 'cancelled';
  dispatched_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface JobChemical {
  id: string;
  job_id: string;
  product_id: string;
  quantity: number;
  unit: string | null;
  rate_per_acre: number | null;
  rate_unit: string | null;
  cost_per_unit_cents?: number | null;
  /** Exact catalog rate for admin previews, returned by the admin cost lookup as decimal dollars. */
  catalog_cost_per_line_unit_dollars?: string | null;
  price_per_unit_cents: number;
  // Field-app parity #1 (2026-06-24): ChemMan chemical extras.
  diluent_rate: number | null;
  rei_hours: number | null;
  phi_days: number | null;
  warehouse: string | null;
  vendor: string | null;
  // On at_completion jobs this remains the grower-supplied free tick. On batch jobs
  // the database derives it true only from the protected Customer vendor; other
  // vendor lines stay false and use normal CRX-sale pricing and stock.
  customer_supplied: boolean;
  /** Supplier for a batch-path job line; null means CRX stock. */
  source_vendor_id: string | null;
  /** Current vendor name or the Customer display label from job_chemicals_crew. */
  source_label?: string | null;
  sort_order: number;
  // F06 (2026-09-03): which field the operator TYPED on this line — 'rate' (quantity was
  // derived as rate × acres) or 'qty' (the total was typed and the rate back-solved).
  // null = unknown (rows saved before the column existed, and rows written by the
  // close-quote and recipe paths). The grid re-derives the OTHER side on an acreage change
  // only when this is set; a null row is left exactly as saved. Column added by migration
  // 20260903150000; optional here so a build against the pre-apply schema still types.
  driver?: 'rate' | 'qty' | null;
  // Joined
  product?: Product;
}

export type FieldLoadStatus = 'confirmed' | 'closed';
export type FieldLoadRevisionKind = 'confirm' | 'add' | 'correct';
export type FieldLoadLeftoverDisposition = 'ran_dry' | 'carried' | 'to_tote' | 'none';

/** Header for a tank load; corrections are append-only revisions and ledger rows. */
export interface FieldLoad {
  id: string;
  vehicle_id: string;
  mixed_by_name: string;
  mixed_by_profile_id: string | null;
  confirmed_by: string;
  confirmed_at: string;
  finished_gallons: number;
  water_gallons: number;
  carried_in_from_load_id: string | null;
  carried_in_gallons: number;
  carried_in_taken_by_load_id: string | null;
  leftover_gallons: number | null;
  leftover_disposition: FieldLoadLeftoverDisposition | null;
  /** Revision used for the most recent leftover entry; blocks fresh same-revision writes. */
  leftover_recorded_revision_id: string | null;
  current_revision_id: string | null;
  status: FieldLoadStatus;
  requires_review: boolean;
  review_flags: string[];
  confirmation_fingerprint: string;
  /** Set once a work segment has referenced this load; never cleared. */
  work_ever_linked_at?: string | null;
  created_at: string;
  updated_at: string;
}

/** Job served by a confirmed load; links remain after a correction to zero. */
export interface FieldLoadJob {
  load_id: string;
  job_id: string;
  linked_at: string;
}

/** Immutable full load contents after confirmation, an addition, or a correction. */
export interface FieldLoadRevision {
  id: string;
  load_id: string;
  revision_number: number;
  kind: FieldLoadRevisionKind;
  corrects_revision_id: string | null;
  reason: string | null;
  performed_by: string;
  created_at: string;
}

/** Product row in a revision, with frozen source, unit, location and origin IDs. */
export interface FieldLoadInput {
  id: string;
  load_id: string;
  revision_id: string;
  product_id: string;
  product_name: string;
  input_amount: number;
  input_unit: string;
  stock_amount: number | null;
  stock_unit: string | null;
  rate_per_acre: number | null;
  rate_unit: string | null;
  originating_job_id: string | null;
  originating_job_chemical_id: string | null;
  source_customer_supplied: boolean;
  source_vendor_id: string | null;
  source_vendor_name: string | null;
  /** Reader projection: '(customer)' for Customer, otherwise the snapshotted vendor name. */
  source_label?: string | null;
  warehouse_id: string | null;
  stock_location: string | null;
  substitute_for: string | null;
  is_carried_in: boolean;
  conversion_missing: boolean;
  review_flags: string[];
  created_at: string;
}

/** Signed inventory delta created by a field-load revision. */
export interface FieldLoadLedgerTransaction {
  id: string;
  product_id: string;
  transaction_type: 'field_load';
  quantity: number;
  from_location: string | null;
  to_location: string | null;
  job_id: string | null;
  performed_by: string;
  notes: string | null;
  requires_review: boolean;
  field_load_id: string;
  field_load_revision_id: string;
  created_at: string;
}

export interface JobAppliedRecordSegment {
  id: string;
  record_field_id: string;
  load_id: string;
  sprayed_revision_id: string;
  applied_acres: number;
  created_at: string;
  updated_at: string;
}

/** Segment shape returned by get_field_job_work (the reader uses segment_id, not the table's id). */
export interface FieldWorkPassSegmentView {
  segment_id: string;
  load_id: string;
  sprayed_revision_id: string;
  applied_acres: number;
  current_revision_id: string;
  changed: boolean;
}

export interface FieldWorkCrewMemberSnapshot {
  member_id: string | null;
  member_name: string;
  crew_id: string | null;
  crew_name: string | null;
}

export type FieldWorkReviewDecision = 'removed' | 'kept' | 'clear';

export interface JobAppliedRecordReview {
  id: string;
  application_record_id: string;
  decision: FieldWorkReviewDecision;
  reason: string | null;
  review_by: string;
  review_at: string;
  created_at: string;
  updated_at: string;
}

export interface FieldJobAcreClosure {
  id: string;
  job_id: string;
  field_id: string;
  acres_closed: number;
  reason: string;
  closed_by: string;
  closed_at: string;
  created_at: string;
  updated_at: string;
}

export interface FieldJobPriceSnapshot {
  id: string;
  job_id: string;
  product_id: string;
  tier1_price_cents: number | null;
  tier2_price_cents: number | null;
  tier3_price_cents: number | null;
  customer_tier: 1 | 2 | 3;
  unit_price_cents: number | null;
  captured_on: string;
  source: 'first_spray' | 'load_add';
  created_at: string;
  updated_at: string;
}

export interface FieldJobServiceRateSnapshot {
  id: string;
  job_id: string;
  service_id: string;
  rate_per_acre_cents: number;
  basis: 'customer_season' | 'service_default';
  captured_on: string;
  created_at: string;
  updated_at: string;
}

export interface RestrictedUseStatePrompt {
  id: string;
  state: string;
  field_key: string;
  label: string;
  sort_order: number;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface FieldWorkPassSegmentInput {
  load_id: string;
  sprayed_revision_id: string;
  observed_revision_id: string;
  applied_acres: number;
}

export interface FieldWorkPassInput {
  applicator_id: string;
  vehicle_id?: string | null;
  /** Gallons per acre actually sprayed; omit to keep the saved rate or use the job's. */
  carrier_rate_gpa?: number | null;
  start_at: string;
  end_at?: string | null;
  field_id?: string | null;
  extra_field_note?: string | null;
  applied_acres: number;
  acres_left?: number | null;
  resume_note?: string | null;
  rup_values?: Json;
  notes?: string | null;
  crew_member_ids?: string[];
  segments?: FieldWorkPassSegmentInput[];
  start_weather?: Json;
  end_weather?: Json;
  beginning_tach?: number | null;
  end_tach?: number | null;
}

export interface FieldWorkPassSaveResult {
  success: true;
  job_id: string;
  record_id: string;
  entry_version: number;
  applied_acres: number;
  spray_date: string;
  duplicate: boolean;
}

export interface FieldWorkMutationResult {
  success: true;
  job_id: string;
  record_id?: string;
  entry_version?: number;
  field_work_done_at?: string | null;
  field_id?: string;
  closure_id?: string;
  acres_closed?: number;
  status?: JobStatus;
  unsprayed?: boolean;
  application_record_ids?: string[];
}

export interface FieldWorkJobFieldSummary {
  field_id: string;
  field_name: string;
  planned_acres: number;
  sprayed_acres: number;
  closed_acres: number;
  acres_left: number;
  reported_acres_left: number;
  /** The field's state and its active restricted-use questions, so a first pass can answer them. */
  state: string | null;
  rup_prompts: Array<{ prompt_id: string; field_key: string; label: string }>;
}

export interface FieldWorkJobPassSummary {
  record_id: string;
  applicator_id: string | null;
  vehicle_id: string | null;
  application_date: string;
  spray_date: string;
  start_at: string | null;
  end_at: string | null;
  entry_source: 'phone' | 'office';
  entry_version: number;
  review_decision: 'removed' | 'kept' | null;
  review_reason: string | null;
  notes: string | null;
  created_by: string | null;
  applied_acres: number | null;
  /** Gallons per acre this pass was sprayed at; drives the filed dose. */
  carrier_rate_gpa: number | null;
  /** Same shapes save_field_work_pass takes; send them back on edit, because a save replaces them. */
  start_weather: Json;
  end_weather: Json;
  beginning_tach: number | null;
  end_tach: number | null;
  crew_member_ids: string[];
  duplicate: boolean;
  field: FieldWorkPassFieldSummary;
  segments: FieldWorkPassSegmentView[];
}

export interface FieldWorkPassFieldSummary {
  field_id: string | null;
  extra_field: boolean;
  extra_field_note: string | null;
  extra_added_under_customer_id: string | null;
  acres_left: number | null;
  resume_note: string | null;
  rup_values: Json;
  field_name: string | null;
  rup_prompts: Array<{ prompt_id: string; field_key: string; label: string }>;
}

export interface FieldWorkJobView {
  job_id: string;
  job_number: string;
  status: JobStatus;
  ready_for_review: boolean;
  field_work_done_at: string | null;
  planned_acres: number;
  applied_acres: number;
  fields: FieldWorkJobFieldSummary[];
  passes: FieldWorkJobPassSummary[];
  close_blockers: string[];
}

export interface FieldExtraFieldChoice {
  field_id: string;
  field_name: string;
  acres: number;
  /** The field's state and its active restricted-use questions, so a first pass can answer them. */
  state: string | null;
  rup_prompts: Array<{ prompt_id: string; field_key: string; label: string }>;
}

export interface FieldSprayRecord {
  application_record_id?: string;
  record_id?: string;
  record_number?: string;
  field_id: string;
  application_date: string;
  start_at: string | null;
  end_at: string | null;
  applicator_id: string | null;
  vehicle_id: string | null;
  total_acres?: number;
  acres?: number;
  /** Gallons sprayed: acres x the pass carrier rate. */
  total_volume?: number | null;
  total_volume_unit?: string | null;
  product_data: Json;
  weather_conditions: Json | null;
  crew_members: FieldWorkCrewMemberSnapshot[] | null;
  rup_values: Json;
}

// Field-app parity #40: a per-job customer-facing notification log entry. 'pre'
// is the before-application courtesy notice (this section); 'post' is reserved
// for #41 (after-application). One row per recipient (a split-billed job has many
// share customers). A recipient with no email on file is recorded status='failed'
// — surfaced in the log, never silently dropped. Channel is email-only by design.
export type JobNotificationType = 'pre' | 'post';
export type JobNotificationStatus = 'sent' | 'failed';

export interface JobNotification {
  id: string;
  job_id: string;
  notification_type: JobNotificationType;
  customer_id: string | null;
  recipient_email: string | null;
  channel: 'email';
  subject: string | null;
  message: string | null;
  status: JobNotificationStatus;
  /** NULL until the row is confirmed 'sent' (a failed/pending row has no send time). */
  sent_at: string | null;
  sent_by: string | null;
  idempotency_key: string | null;
  created_at: string;
  // Joined (optional)
  customer?: { farm_name: string } | null;
}

export interface JobAppliedInfo {
  id: string;
  job_id: string;
  actual_start_time: string | null;
  actual_end_time: string | null;
  wind_speed: number | null;
  wind_direction: string | null;
  temperature: number | null;
  humidity: number | null;
  actual_gallons_applied: number | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

// Field-app parity #17: a single as-applied entry on a job. A job can have MANY
// of these — one per pass / day / applicator+vehicle. Applicator and vehicle are
// REAL references (profiles / vehicles), not free text. This row is the anchor
// that Phase-2 sections extend: #18 per-location applied acres (drives
// applied_acres -> jobs.applied_acres), #19 start/end weather, #20 tach hours,
// #21 ground crew. New fields hang off `id`; do not collapse this back to 1:1.
export interface JobAppliedRecord {
  id: string;
  job_id: string;
  applicator_id: string | null;
  vehicle_id: string | null;
  application_date: string; // 'YYYY-MM-DD'
  applied_acres: number | null;
  notes: string | null;
  start_at?: string | null;
  end_at?: string | null;
  spray_date?: string | null;
  entry_source?: 'phone' | 'office' | null;
  entry_version?: number;
  review_decision?: 'removed' | 'kept' | null;
  review_by?: string | null;
  review_at?: string | null;
  review_reason?: string | null;
  // Field-app parity #19: START + END weather pair (the spray window). Each set
  // has Time (HH:MM, field-local — date is application_date), Temp (F), Wind
  // Direction (cardinal/free text), Wind mph, Humidity %, and a source flag
  // ('auto' = Open-Meteo pull, 'manual' = hand-entered/edited). All nullable —
  // weather is a convenience capture and never gates a save.
  start_weather_time: string | null; // 'HH:MM' / 'HH:MM:SS'
  start_temp_f: number | null;
  start_wind_direction: string | null;
  start_wind_mph: number | null;
  start_humidity_pct: number | null;
  start_weather_source: 'auto' | 'manual' | null;
  end_weather_time: string | null;
  end_temp_f: number | null;
  end_wind_direction: string | null;
  end_wind_mph: number | null;
  end_humidity_pct: number | null;
  end_weather_source: 'auto' | 'manual' | null;
  // Field-app parity #20: tach (engine-hour meter) readings for the pass.
  // beginning_tach / end_tach are optional numeric readings; net_tach is a
  // GENERATED column = GREATEST(end_tach - beginning_tach, 0) (NULL when either
  // reading is missing) — read-only, never written by the client.
  beginning_tach: number | null;
  end_tach: number | null;
  net_tach: number | null;
  created_by: string | null;
  // Insert-once dedup token for the CREATE path (save_job_applied_record). Set only
  // on a new record; a retried create replays the same key and a partial UNIQUE index
  // collapses it to the first row (no duplicate applied-record). NULL on legacy rows
  // and never set on edit. Not surfaced in the UI.
  idempotency_key: string | null;
  // md5 fingerprint of the create request stamped alongside idempotency_key on a keyed
  // create. On a retried create the server compares it: identical -> replay (dedup);
  // different -> raises APPLIED_RECORD_ALREADY_SAVED_DIFFERENT so a corrected retry
  // surfaces a conflict instead of silently dropping the correction. Internal; not in UI.
  idempotency_request_hash: string | null;
  created_at: string;
  updated_at: string;
}

// Field-app parity #18: per-location applied acres for one as-applied entry.
// Child of job_applied_records. The SUM of these across ALL of a job's entries
// is rolled (by a DB trigger) into jobs.applied_acres, which feeds the GENERATED
// jobs.remaining_acres = GREATEST(total_acres - applied_acres, 0). One row per
// (entry, field). NEVER write jobs.remaining_acres directly.
export interface JobAppliedRecordField {
  id: string;
  application_record_id: string;
  field_id: string | null;
  applied_acres: number;
  extra_field?: boolean;
  extra_field_note?: string | null;
  extra_added_under_customer_id?: string | null;
  acres_left?: number | null;
  resume_note?: string | null;
  rup_values?: Json;
  created_at: string;
  updated_at: string;
}

// Field-app parity #21: a ground-crew MEMBER attached to one as-applied entry.
// Link table between job_applied_records (#17) and the ground_crew_members
// catalog (#6). member_id is a live FK (ON DELETE SET NULL) so a member later
// removed from the catalog never erases the legal record of who was on the crew
// that day — member_name_snapshot (NOT NULL) + crew_*_snapshot are captured at
// attach time and persist even after member_id goes NULL. Show the live member
// name when present (handles renames), the snapshot once the member is deleted.
export interface JobAppliedRecordCrew {
  id: string;
  application_record_id: string;
  /** Live FK to the catalog member; NULL once that member is deleted (record survives via the snapshot). */
  member_id: string | null;
  /** Durable name captured at attach time — the legal record of who was present. */
  member_name_snapshot: string;
  crew_id_snapshot: string | null;
  crew_name_snapshot: string | null;
  created_at: string;
  // Joined: the live catalog member (null when deleted) — lets the UI show a
  // renamed member's current name while it still exists.
  member?: { name: string | null; is_active: boolean } | null;
}

// Joined display shape used by the Applied Info tab (record + resolved names +
// its per-location applied-acres detail rows + its ground-crew members).
export interface JobAppliedRecordRow extends JobAppliedRecord {
  applicator?: { full_name: string | null } | null;
  vehicle?: { vehicle_name: string | null; vehicle_type: string | null } | null;
  job_applied_record_fields?: JobAppliedRecordField[];
  // #21: the ground-crew members attached to this entry.
  job_applied_record_crew?: JobAppliedRecordCrew[];
}

// Sprint 9: Report Row Types

export interface LogbookRow {
  [k: string]: unknown;
  record_id: string;
  record_number: string;
  application_date: string;
  application_time: string | null;
  customer_name: string;
  applicator_name: string | null;
  field_name: string | null;
  field_legal_description: string | null;
  total_acres: number | null;
  total_volume: number | null;
  total_volume_unit: string | null;
  vehicle_name: string | null;
  vehicle_type: string | null;
  vehicle_registration: string | null;
  weather_conditions: WeatherConditions | null;
  product_data: ApplicationProduct[];
  invoice_number: string | null;
  season: number | null;
  source_type: string;
  created_at: string;
}

export interface FAALogbookRow extends LogbookRow {
  applicator_license: string | null;
  faa_certificate: string | null;
  field_county: string | null;
  field_state: string | null;
  vehicle_category: string | null;
}

export interface PnLRow {
  [k: string]: unknown;
  line_item: string;
  amount: number;
  pct_of_revenue: number;
}

export interface FieldProfitabilityRow {
  [k: string]: unknown;
  // NULL for the "(unassigned field)" bucket row.
  field_id: string | null;
  field_name: string;
  customer_id: string;
  // LEFT-joined; can be null for the unassigned bucket.
  customer_name: string | null;
  season: string;
  total_acres_applied: number;
  revenue_cents: number;
  cost_cents: number;
  margin_cents: number;
  margin_per_acre_cents: number;
}

export interface GrossSalesRow {
  [k: string]: unknown;
  group_name: string;
  total_revenue: number;
  total_cost: number;
  gross_profit: number;
  margin_pct: number;
  units_sold: number;
  order_count: number;
}

/** A customer whose balance can be reconstructed for the selected date. */
export interface CustomerBalanceRow {
  [k: string]: unknown;
  customer_id: string;
  farm_name: string;
  total_invoiced: number;
  total_paid: number;
  prepay_applied: number;
  outstanding_balance: number;
  open_credit: number;
  invoice_count: number;
  oldest_unpaid_date: string | null;
  unavailable_reason: null;
}

/** KI-95: a customer whose balance cannot be rebuilt; all balance values are null, never $0. */
export interface CustomerBalanceUnavailableRow {
  [k: string]: unknown;
  customer_id: string;
  farm_name: string;
  total_invoiced: null;
  total_paid: null;
  prepay_applied: null;
  outstanding_balance: null;
  open_credit: null;
  invoice_count: null;
  oldest_unpaid_date: null;
  unavailable_reason: string;
}

export interface ChemicalHistoryRow {
  [k: string]: unknown;
  transaction_date: string;
  transaction_type: string;
  reference_number: string;
  customer_name: string | null;
  quantity: number;
  unit: string | null;
  // NULL on Purchase rows for non-admins: purchase cost is admin-only (20261019230000).
  unit_price: number | null;
  total_amount: number | null;
  notes: string | null;
}

/** M15 (20270422180000): one billed chemical-sale product line per payer, from get_chemical_sale_history. */
export interface ChemicalSaleHistoryRow {
  [k: string]: unknown;
  invoice_date: string;
  invoice_id: string;
  invoice_number: string;
  invoice_item_id: string;
  line_order: number;
  customer_id: string;
  customer_name: string;
  account_number: string | null;
  product_id: string;
  product_name: string;
  epa_registration: string | null;
  manufacturer: string | null;
  vendor: string | null;
  category: string | null;
  is_rup: boolean;
  crop: string | null;
  acres: number | null;
  quantity: number;
  unit: string | null;
  unit_price_cents: number;
  total_cents: number;
  // NULL for sales reps: cost and margin are admin-only.
  unit_cost_cents: number | null;
  total_cost_cents: number | null;
  margin_pct: number | null;
  split_group_id: string | null;
  split_pct: number | null;
}

export interface SalesDetailRow {
  [k: string]: unknown;
  order_date: string;
  order_number: string;
  customer_name: string;
  customer_id: string;
  product_name: string;
  product_id: string;
  sku: string;
  category: string;
  quantity: number;
  unit: string;
  unit_price: number;
  total_price: number;
  cost: number | null; // NULL for non-admins: cost is admin-only (20261019010000)
  profit: number | null;
  margin_pct: number | null;
  sales_rep_name: string;
  invoice_number: string | null;
  season: number;
}

export interface SalesSummaryRow {
  [k: string]: unknown;
  group_key: string;
  group_id: string | null;
  total_quantity: number;
  total_revenue: number;
  total_cost: number | null; // NULL for non-admins: cost is admin-only (20261019010000)
  total_profit: number | null;
  margin_pct: number | null;
  order_count: number;
  line_count: number;
}

export interface FarmGroupMember {
  id: string;
  farm_name: string;
  is_parent: boolean;
}

export interface CommissionBalanceRow {
  [k: string]: unknown;
  recipient_id: string | null;
  recipient_name: string;
  total_earned: number;
  total_paid: number;
  outstanding_balance: number;
  pending_count: number;
  paid_count: number;
}

export interface CommissionPaymentDetailRow {
  [k: string]: unknown;
  payment_id: string;
  payment_number: string;
  payment_date: string;
  recipient_id: string | null;
  recipient_name: string;
  commission_id: string;
  source_type: string;
  source_number: string;
  customer_name: string;
  commission_order_date: string;
  settled_amount: number;
}

export interface CommissionHistoryReportPayload {
  as_of_date: string;
  balance_rows: CommissionBalanceRow[];
  payment_detail_rows: CommissionPaymentDetailRow[];
}

export interface InventoryCostRow {
  [k: string]: unknown;
  product_id: string;
  product_name: string;
  sku: string | null;
  category: string | null;
  vendor: string | null;
  /** Stock location of this row; null for an active product with no stock record. */
  location: string | null;
  quantity_available: number;
  quantity_prebooked: number;
  net_available: number;
  unit_cost: number;
  total_cost_value: number;
  reorder_point: number;
  below_reorder: boolean;
}

// Sprint 10: Accounting & Commission Payment Types

export interface AccountingPeriod {
  id: string;
  period_start: string;
  period_end: string;
  status: 'open' | 'closed';
  closed_by: string | null;
  closed_at: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface CommissionPayment {
  id: string;
  payment_number: string;
  recipient_id: string;
  total_amount: number;
  status: 'unposted' | 'posted' | 'voided';
  payment_method: string | null;
  reference_number: string | null;
  payment_date: string;
  posted_by: string | null;
  posted_at: string | null;
  voided_by: string | null;
  voided_at: string | null;
  notes: string | null;
  season: number | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface CommissionPaymentItem {
  id: string;
  commission_payment_id: string;
  commission_id: string;
  amount: number;
  created_at: string;
}

// Sprint 11: Financial Workflow Types

export interface WriteOff {
  id: string;
  invoice_id: string;
  customer_id: string;
  amount_cents: number;
  reason: string;
  approved_by: string | null;
  created_by: string | null;
  reversed_at: string | null;
  reversed_by: string | null;
  reversed_reason: string | null;
  created_at: string;
}

export interface FinanceCharge {
  id: string;
  customer_id: string;
  invoice_id: string | null;
  amount_cents: number;
  charge_rate: number;
  base_amount_cents: number;
  period_start: string;
  period_end: string;
  created_by: string | null;
  created_at: string;
}

export interface CustomerTransactionRow {
  [k: string]: unknown;
  transaction_date: string;
  transaction_type: string;
  reference_number: string | null;
  description: string | null;
  debit_cents: number;
  credit_cents: number;
  running_balance_cents: number;
}

// Sprint 16: Payment Allocation

export interface PaymentAllocationEntry {
  invoice_id: string;
  invoice_number: string;
  invoice_date: string;
  due_date: string | null;
  invoice_type: InvoiceType;
  total_amount_cents: number;
  balance_cents: number;
  days_aged: number;
  allocated_cents: number; // user-editable
  /** M5: the early-pay offer printed on the invoice (invoices.discount_earned_cents) and its date. */
  discount_earned_cents?: number;
  discount_date?: string | null;
  /** M5: get_invoice_early_pay's reason the offer can no longer be earned, and a discount already taken. */
  early_pay_blocked?: string | null;
  early_pay_taken_cents?: number;
}

export interface PaymentAllocationResult {
  success: boolean;
  allocation_set_id: string;
  total_allocated_cents: number;
  prepay_created_cents: number;
  invoices_paid: number;
}

// Sprint 13: Finance Charge Intelligence

export interface FinanceChargePreview {
  customer_id: string;
  customer_name: string;
  account_number: string | null;
  overdue_balance_cents: number;
  charge_rate: number;
  grace_days: number;
  days_overdue: number;
  charge_amount_cents: number;
  finance_charge_enabled: boolean;
  open_credit_cents: number;
}

// Sprint 17: Year-End Customer Summary

export interface YearEndSummaryData {
  customer: {
    id: string;
    farm_name: string;
    contact_name: string | null;
    account_number: string | null;
    email: string | null;
    phone: string | null;
    billing_address: string | null;
    city: string | null;
    state: string | null;
    zip: string | null;
    assigned_tier: number;
    payment_terms: string | null;
  };
  season: number;
  season_start: string;
  season_end: string;
  financial: {
    /** Sales only (M14): an opening balance is opening_balance_cents. */
    total_invoiced_cents: number;
    /** M14: opening balances carried over from Chem Man this season (absent before M14). */
    opening_balance_cents?: number;
    total_paid_cents: number;
    prepay_applied_cents: number;
    outstanding_balance_cents: number;
    invoice_count: number;
  };
  product_usage: YearEndProductUsage[];
  acreage: {
    total_acres: number;
    by_crop: Array<{ crop_type: string; acres: number }>;
  };
  invoices: YearEndInvoiceRow[];
  shares: YearEndShareRow[];
  prior_season: {
    total_invoiced_cents: number;
    /** M14: carried over from Chem Man in that season (not in invoiced or the count; its payments are in paid). */
    opening_balance_cents?: number;
    total_paid_cents: number;
    invoice_count: number;
    total_acres: number;
  } | null;
}

export interface YearEndProductUsage {
  category: string;
  product_name: string;
  epa_registration: string | null;
  total_quantity: number;
  unit_size: string | null;
  avg_rate_per_acre: number | null;
  rate_unit: string | null;
  total_acres_treated: number;
  total_cost_cents: number;
  total_applied: number;
  total_applied_unit: string | null;
  total_applied_gl_lb: number;
  gl_lb_unit: string | null;
  is_application_fee: boolean;
}

export interface YearEndInvoiceRow {
  invoice_number: string;
  invoice_date: string;
  invoice_type: string;
  field_names: string[] | null;
  total_acres: number | null;
  crop_type: string | null;
  total_amount_cents: number;
  balance_cents: number;
  status: string;
}

export interface YearEndShareRow {
  invoice_number: string;
  field_names: string[] | null;
  share_customer_name: string;
  split_percentage: number;
  acres: number | null;
  amount_cents: number;
  price_per_acre_cents: number | null;
  pricing_note: string | null;
}

// ── Accounts Payable ──────────────────────────────────────────────

export interface Vendor {
  id: string;
  name: string;
  is_customer_source: boolean;
  contact_name: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  default_payment_terms: string | null;
  default_payment_terms_days: number | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export type VendorBillStatus = 'unpaid' | 'partially_paid' | 'paid' | 'voided';

export interface VendorBill {
  id: string;
  vendor_id: string;
  purchase_order_id: string | null;
  bill_number: string;
  bill_date: string;
  due_date: string;
  payment_terms: string | null;
  subtotal_cents: number;
  adjustment_cents: number;
  total_cents: number;
  paid_cents: number;
  balance_cents: number; // GENERATED ALWAYS as (total_cents - paid_cents) — read-only
  status: VendorBillStatus;
  notes: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  voided_at: string | null;
  voided_by: string | null;
  void_reason: string | null;
  // Joined
  vendor?: Vendor;
  purchase_order?: PurchaseOrder;
}

export interface VendorPayment {
  id: string;
  vendor_bill_id: string;
  payment_date: string;
  amount_cents: number;
  payment_method: string | null;
  reference_number: string | null;
  notes: string | null;
  created_by: string | null;
  created_at: string;
  voided_at: string | null;
  voided_by: string | null;
  void_reason: string | null;
  // Joined
  creator?: Profile;
}

export interface APAgingRow {
  [k: string]: unknown;
  vendor_id: string;
  vendor_name: string;
  current_amount: number;
  days_1_30: number;
  days_31_60: number;
  days_61_90: number;
  over_90: number;
  total_outstanding: number;
  bill_count: number;
}

export interface APDashboardSummary {
  total_owed_cents: number;
  due_this_week_cents: number;
  due_this_week_count: number;
  due_this_month_cents: number;
  overdue_cents: number;
  overdue_count: number;
  unpaid_count: number;
  total_bills: number;
  paid_this_month_cents: number;
}

export interface RUPSalesRecord {
  [k: string]: unknown;
  id: string;
  invoice_id: string;
  invoice_item_id: string | null;
  order_id: string | null;
  customer_id: string;
  product_id: string;
  sale_date: string;
  product_name: string;
  epa_registration: string | null;
  quantity: number;
  unit: string;
  unit_price_cents: number | null;
  total_cents: number | null;
  buyer_name: string;
  buyer_certification_number: string | null;
  buyer_certification_type: string | null;
  buyer_certification_expiry: string | null;
  signal_word: string | null;
  compliance_status: 'compliant' | 'warning' | 'non_compliant';
  compliance_notes: string | null;
  season: number | null;
  /** Brand PR B-1b: the brand this record is for; null on a whole-line record. */
  brand_name?: string | null;
  invoice_number?: string;
  created_at: string;
}

// ── Quick Receive ─────────────────────────────────────────────────

export interface QuickReceiveItem {
  key: string;
  product_id: string;
  product_name: string;
  sku: string | null;
  quantity: number;
  condition: ReceivingCondition;
  lot_number: string;
  notes: string;
}

export interface QuickReceiveAllocation {
  po_item_id: string;
  purchase_order_id: string;
  po_number: string;
  po_vendor: string;
  /** Admins only (purchase cost is admin-only, Mason 2026-10-18). */
  unit_cost?: number | null;
  /** Cheaper than the product's dearest open PO line: the NO-RETURN badge (20261019230000). */
  is_no_return?: boolean;
  quantity_allocated: number;
  po_remaining_before: number;
  po_remaining_after: number;
  unit_size: string | null;
}

export interface QuickReceiveMatchResult {
  product_id: string;
  product_name: string;
  quantity_requested: number;
  quantity_allocated: number;
  quantity_unmatched: number;
  has_multiple_costs: boolean;
  lot_number: string | null;
  allocations: QuickReceiveAllocation[];
}

// ── Email Infrastructure ─────────────────────────────────────────────

export type EmailType =
  | 'invoice'
  | 'statement'
  | 'order_confirmed'
  | 'delivery_completed'
  | 'quote'
  | 'ar_reminder'
  | 'low_stock_alert'
  | 'month_end_close'
  // Field-app parity #40: pre-application customer notice (matches the DB
  // email_type enum value; the send-email edge allow-list entry is prepared,
  // its deploy gated for Mason).
  | 'pre_application_notice'
  | 'post_application_notice'
  // To-Do 0.15: a purchase order emailed to its vendor (admin-only).
  | 'purchase_order';

export interface EmailLog {
  id: string;
  customer_id: string | null;
  recipient_email: string;
  email_type: EmailType;
  subject: string;
  html_body: string | null;
  attachment_name: string | null;
  resend_message_id: string | null;
  status: 'pending' | 'sent' | 'failed' | 'bounced';
  error_message: string | null;
  idempotency_key: string | null;
  /** Which email this row sends; at most one pending row per value (20261110110000). */
  send_lock_key: string | null;
  created_by: string | null;
  created_at: string;
}

// ── Financial Dashboard Margin Alerts ────────────────────────────────

export interface BottomProduct {
  product_name: string;
  total_revenue: number;
  total_cost: number;
  margin_pct: number;
  units_sold: number;
}

export interface BottomCustomer {
  farm_name: string;
  total_revenue: number;
  total_cost: number;
  margin_pct: number;
  order_count: number;
}

export interface MonthlyMargin {
  month: string;
  revenue: number;
  cost: number;
  margin_pct: number;
}

// ── Global Search ───────────────────────────────────────────────────

export interface CustomerSummary {
  /** null for a sales rep on a customer whose commission split doesn't name them (Mason, #51 Q9). */
  ar_balance_cents: number | null;
  order_count: number;
  delivery_count: number;
  credit_tier: number;
  last_activity: string | null;
}

export interface ActionQueueCategory {
  items: ActionQueueItem[];
  label: string;
  path: string;
}

export interface ActionQueueItem {
  id: string;
  primary_text: string;
  secondary_text: string;
  days_overdue?: number;
  days_until_expiry?: number;
  amount_cents?: number;
  current_qty?: number;
  reorder_point?: number;
  invoice_number?: string;
  scheduled_date?: string;
}

// Field Application Workflow V2

export interface FieldAppLocation {
  id: string;
  invoice_id: string | null;
  job_id: string | null;
  invoice_group_id: string | null;
  field_id: string;
  map_number: number | null;
  total_acres: number | null;
  planted_acres: number | null;
  applied_acres: number | null;
  crop_type: string | null;
  wind_direction: string | null;
  sort_order: number;
  created_at: string;
  // Joined
  field?: Field;
}

export interface FieldAppLocationShare {
  id: string;
  location_id: string;
  customer_id: string;
  split_pct: number;
  acres: number | null;
  amount_cents: number;
  created_at: string;
  // Joined
  customer?: Customer;
}

export interface CustomerShareResult {
  customer_id: string;
  customer_name: string;
  is_primary: boolean;
  total_acres: number;
  split_pct: number;
}

// ── Phase 1 (2026-04-29): per-field per-customer detail returned by
//    derive_customer_shares_from_fields(uuid[], jsonb)
//    See: supabase/migrations/20260429140635_field_app_workflow_phase1.sql

export interface DeriveCustomerSharesRow {
  field_id: string;
  field_name: string;
  customer_id: string;
  customer_name: string;
  is_primary: boolean;
  split_pct: number;
  share_acres: number;
  price_override_cents: number | null;
  pricing_note: string | null;
  tier: number | null;
  field_total_acres: number | null;
  field_applied_acres: number;
  used_fallback: boolean;
}

export interface DeriveCustomerSharesCustomer {
  customer_id: string;
  customer_name: string;
  is_primary: boolean;
  total_share_acres: number;
  overall_split_pct: number;
  tier: number | null;
  has_override: boolean;
}

export interface DeriveCustomerSharesResult {
  rows: DeriveCustomerSharesRow[];
  customers: DeriveCustomerSharesCustomer[];
  total_applied_acres: number;
  field_count: number;
  fallback_used_field_ids: string[];
}

// ── Phase 1: save_field_app_invoice and create_invoice_from_blend_ticket
//    return shape standardized to { invoice_ids, invoice_group_id }.
export interface FieldAppInvoiceResult {
  invoice_ids: string[];
  invoice_group_id: string | null;
}

// ── Phase 1: post_invoice_group return shape
export interface PostInvoiceGroupResult {
  posted_invoice_ids: string[];
  invoice_group_id: string;
  total_posted_cents: number;
  member_count: number;
}

// ── Phase 1: preview_field_app_invoice_split return shape
export interface PreviewFieldAppSplitLine {
  // #32: 'fuel_surcharge' = the owner-configured fuel surcharge line (only present
  // when the admin enabled it AND set a rate; absent at the OFF/blank default).
  kind: 'grower_share' | 'chemical' | 'service_fee' | 'fuel_surcharge';
  description: string;
  quantity: number;
  unit_price_cents: number;
  extended_cents: number;
}

export interface PreviewFieldAppSplitCustomer {
  customer_id: string;
  customer_name: string;
  is_primary: boolean;
  tier: number;
  total_cents: number;
  lines: PreviewFieldAppSplitLine[];
}

export interface PreviewFieldAppSplitResult {
  per_customer: PreviewFieldAppSplitCustomer[];
  grand_total_cents: number;
  customer_count: number;
  shares_detail: DeriveCustomerSharesResult;
}

export type SearchEntityType = 'customer' | 'order' | 'invoice' | 'delivery' | 'product';

export interface GlobalSearchResult {
  entity_type: SearchEntityType;
  id: string;
  primary_text: string;
  secondary_text: string;
}

// ── §2 Watchdog Flags ────────────────────────────────────────────────────────

export type WatchdogFlagType =
  | 'acre_divergence'
  | 'rate_over_label'
  | 'double_bill'
  | 'rei_not_cleared';

export type WatchdogSeverity = 'warning' | 'info';
export type WatchdogEntityType = 'job' | 'invoice' | 'job_chemical';
export type WatchdogResolution = 'looks_fine' | 'needs_fix';

export interface WatchdogFlag {
  id: string;
  flag_type: WatchdogFlagType;
  severity: WatchdogSeverity;
  entity_type: WatchdogEntityType;
  entity_id: string;
  job_id: string | null;
  invoice_id: string | null;
  product_id: string | null;
  field_id: string | null;
  customer_id: string | null;
  message: string;
  detail: Record<string, unknown> | null;
  created_at: string;
  // joined from get_watchdog_flags RPC
  is_dismissed: boolean;
  dismissed_at: string | null;
  dismissed_by: string | null;
  resolution: WatchdogResolution | null;
  dismiss_note: string | null;
}

export interface WatchdogFlagDismissal {
  id: string;
  flag_id: string;
  dismissed_by: string;
  resolution: WatchdogResolution;
  note: string | null;
  dismissed_at: string;
}

export interface DismissWatchdogFlagResult {
  dismissal_id: string;
  flag_id: string;
  resolution: WatchdogResolution;
  dismissed_at: string;
}

export interface RefreshWatchdogFlagsResult {
  flags_total: number;
  flags_deleted: number;
  scope: string;
}

// Data-integrity sentinel (20260704120000): one row per NEW integrity break
// found by the daily run_data_integrity_sweep() cron. Admin-only read/resolve;
// rows are inserted only by the SECURITY DEFINER sweep, never by the client.
export type IntegrityAlertType =
  | 'negative_inventory'
  | 'negative_invoice_balance'
  | 'stale_quote_hold'
  | 'booking_overdraw'
  | 'stuck_job_hold'
  | 'orphan_quote_hold';

export interface IntegrityAlert {
  id: string;
  alert_type: IntegrityAlertType;
  entity_table: string;
  entity_id: string;
  details: Record<string, unknown>;
  detected_at: string;
  resolved_at: string | null;
}

// Weekly automated in-DB backup store (admin-read-only; written by the
// run_weekly_db_backup pg_cron routine). Ops-only — no UI consumes it today.
export interface BackupSnapshot {
  id: number;
  taken_at: string;
  table_name: string;
  row_count: number;
  data: unknown[];
}

// One row per weekly backup run (admin-read-only). `succeeded` is false if any
// table failed; retention pruning is skipped on a failed run. Ops-only.
export interface BackupRun {
  id: number;
  ran_at: string;
  tables_backed_up: number;
  rows_backed_up: number;
  failed: string[];
  succeeded: boolean;
}

export interface BelowCostApprovalDetail {
  operation: string | null;
  entity_type: string | null;
  entity_id: string | null;
  line_id: string | null;
  product_id: string | null;
  product_name: string | null;
  unit_price_cents: number | null;
  locked_unit_cost_cents: number | null;
  /** Every $0 line one approval covers (blend-ticket invoice, Goal 3); empty when not sent. */
  zero_line_product_names: string[];
  /**
   * The same $0 lines as line and product ids, kind and cost. create_invoice_from_blend_ticket
   * takes them back with the reason, so an approval covers exactly the lines it showed
   * (20261021070000).
   */
  zero_lines: BelowCostZeroLine[];
  /**
   * Every below-cost line the database found in this save (pricing audit fix 1); empty when the
   * database did not send a list (before that migration), and then the prompt names only the first line.
   */
  lines: BelowCostLine[];
  /** Lines found beyond those listed. The database lists every line, so it sends 0; kept for a future cap. */
  more_count: number;
  /** The whole save's shortfall in cents, listed lines and the rest; null when not sent. */
  total_shortfall_cents: number | null;
  /**
   * Fingerprint (32 lowercase hex) of the below-cost list this refusal showed (#2617); null when
   * not sent (an older database, or blend's $0-line prompt). The approved retry sends it back.
   */
  shown: string | null;
}

export interface BelowCostLine {
  product_name: string | null;
  unit_price_cents: number;
  locked_unit_cost_cents: number;
  quantity: number;
  line_shortfall_cents: number;
  /** 'unit': price and cost are per unit; 'line': a non-product invoice line, price and cost are the line's totals. */
  per: 'unit' | 'line';
}

export interface BelowCostZeroLine {
  line_id: string;
  product_id: string;
  product_name: string | null;
  /** 'quoted_zero', 'grower_share' or 'quoted_zero_and_grower_share'; null when not sent. */
  kind: string | null;
  /** The line's cost per unit in cents (admins only; null when not sent). Sent back as shown. */
  cost_cents: number | null;
  /** Opaque fingerprint of the line's rate and the fields' acres and per-acre prices; sent back as shown. */
  basis: string | null;
}

export interface BelowCostApprovalError {
  kind: 'context' | 'admin' | 'reason';
  detail: BelowCostApprovalDetail | null;
}

// Brand vs Generic RPC and scenario shapes shared by the calculation library and page.
export interface CmpRatio { numerator: string; denominator: string }
export interface CmpSize {
  parent_id: string | null; parent_name: string | null; product_id: string; product_name: string;
  unit: string | null; container_size: number | null; container_unit: string | null;
}
export interface CmpProgram {
  product: CmpSize | null; price_per_acre: CmpRatio | null; price_per_equivalent_unit: CmpRatio | null;
  price_reason: string | null; price_date?: string | null; savings: CmpRatio | null; savings_percent: CmpRatio | null;
  cost_per_acre?: CmpRatio | null; cost_per_equivalent_unit?: CmpRatio | null; cost_reason?: string | null;
  cost_savings?: CmpRatio | null; cost_savings_percent?: CmpRatio | null; profit_per_acre?: CmpRatio | null;
  profit_difference?: CmpRatio | null; margin?: CmpRatio | null; margin_gap?: CmpRatio | null;
}
export type CmpBasis = 'acid_equivalent' | 'active_ingredient';
export interface CmpComponent {
  acid_ingredient_id: string; acid_name: string; product: CmpSize | null; target: CmpRatio | null; target_basis: CmpBasis;
  target_calculated: boolean; strength: CmpRatio | null; strength_basis: CmpBasis | null; strength_calculated: boolean | null;
  strength_unit: 'lb_per_gal' | 'lb_per_lb' | null; quantity: CmpRatio | null; quantity_unit: 'gal' | 'qt' | 'pt' | 'fl_oz' | 'lb' | null;
  swapped: boolean; problem: string | null; forms: string[]; reference_form: string | null; reference_formulation: string | null;
  reference_safener: string | null; price_per_acre: CmpRatio | null; price_date?: string | null; price_reason: string | null;
  cost_per_acre?: CmpRatio | null; cost_reason?: string | null;
}
export interface CmpChemical { id: string; name: string }
export type CmpProgramName = 'brand' | 'build' | 'copy';
export type CmpCopyStatus = 'none' | 'automatic' | 'ambiguous' | 'selected' | 'suppressed' | 'invalid';
export interface CmpRow {
  parent_id: string; parent_name: string; product_id: string; product_name: string; category: string | null;
  chemicals: CmpChemical[]; groups: string[]; warnings: string[]; problems: string[]; base_unit: 'gal' | 'lb' | null;
  approved_rate: { value: string; unit: string; basis: 'per_acre' } | null;
  rate: { value: string; unit: string; what_if: boolean } | null; brand: CmpProgram; build: CmpProgram | null; copy: CmpProgram | null;
  copy_status: CmpCopyStatus; copy_problem: string | null; copy_candidates: CmpSize[]; components: CmpComponent[];
  profit_winners?: CmpProgramName[]; profit_missing?: CmpProgramName[];
}
export interface CmpComparison {
  is_admin: boolean; rows: CmpRow[]; unknown_parent_ids: string[]; duplicate_parent_ids: string[];
  unknown_category: string | null; dropped_rate_parent_ids: string[];
}
export interface CmpBrandOption {
  can_build: boolean; parent_id: string; parent_name: string; category: string | null;
  chemicals: CmpChemical[]; groups: string[]; sizes: CmpSize[];
}
export interface CmpOptions {
  brands: CmpBrandOption[]; categories: string[]; chemicals: CmpChemical[]; groups: string[];
  generics: { acid_ingredient_id: string; product: CmpSize }[];
}
export type CmpCopyMode = 'automatic' | 'selected' | 'suppressed';
export interface CmpPick {
  product: CmpSize | null; picked_parent_id: string | null; current_parent_id: string | null;
  row_version: number; problem: string | null; candidates: CmpSize[];
}
export interface CmpDependency {
  product_id: string; picked_parent_id: string | null; current_parent_id: string | null;
  row_version: number; eligible: boolean; problem: string | null;
}
export interface CmpImpact {
  references: (CmpDependency & { acid_ingredient_id: string })[];
  copies: (CmpDependency & { brand_parent_id: string })[];
}
export interface CmpManagement {
  references: (CmpPick & { acid_ingredient_id: string; acid_name: string })[];
  generic_parents: { parent_id: string; parent_name: string; enabled: boolean; is_active: boolean; row_version: number; impact: CmpImpact }[];
  copies: (CmpPick & { brand_parent_id: string; parent_name: string; mode: CmpCopyMode; is_active: boolean })[];
}
export interface CmpSwap { brand_product_id: string; acid_ingredient_id: string; product_id: string }
export interface CmpRateEdit { parent_id: string; unit: string; rate: string }
export type CmpMode = 'price' | 'cost';
export type CmpSort = 'name' | 'price_savings' | 'cost_savings' | 'profit_difference' | 'brand_price' | 'brand_cost'
  | 'benchmark_price' | 'benchmark_cost' | 'price_percent' | 'cost_percent' | 'price_complete' | 'cost_complete'
  | 'profit' | 'margin' | 'brand_profit' | 'brand_margin';
