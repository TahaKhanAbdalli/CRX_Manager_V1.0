# Database Schema Reference (161 tables + 2 views)

> Count as of 2026-10-14: 161 tables in `.claude/schema-registry.json` (regenerated from live 2026-10-14 17:28 UTC by PR #921, `migrations_high_water` `20261014150257`) and in `src/types/supabase.ts`, plus 2 views (`profile_public_view`, `view_unmigrated_products`); no migration on disk after that refresh creates or drops a table. The one table added since the previous count (160, 2026-09-26) is `delivery_external_billings` (`20261007150000_record_deliveries_billed_outside_crx`); the 4 added before that (156, 2026-08-09) are `below_cost_approvals`, `commission_history_cutover`, `commission_earned_state_ledger`, and `commission_settlement_events`. The per-table sections below are a curated tour, not an exhaustive enumeration of all 161 tables; **`.claude/schema-registry.json`** is the machine-readable source of truth for current columns, constraints, and enum values — prefer it over this prose doc when a fact is load-bearing.

## Brand vs Generic (pending 20270429040000)

The four comparison tables are private to database functions. `cmp_generic_parents` holds the admin-reviewed generic list, `cmp_reference_generics` the size chosen per chemical, and `cmp_copy_overrides` the automatic, selected or suppressed direct copy per brand. Clearing retains the revision. The private `cmp_choice_history` records one before/after event per revision with the actor and time. `product_parent_ingredients.label_decimal_places` records verified printed precision and is null when unknown. Unequal strengths need verified precision and the administrator’s label link.

The same ingredient row stores `label_precision_registration`, `label_precision_registration_version`, `label_precision_date` and `label_precision_url`. The separate registration date and PDF link can both be absent. The editor and comparison check the recorded values and registration history. Adding, changing or removing either field requires a fresh check for close matches even if later reversed. Unrelated registration edits leave precision valid. A change to the underlying strength, basis, identity or source clears the previous verification.

The timestamp `product_parent_members.cmp_verify_after` records when a size joins a family or its package or family registration number changes. For older moves and registration corrections the exact order of events is unknown, so the check window starts when the migration runs. A move blocks the incoming size until a new EPA check of that size or the receiving family confirms it. Unchanged siblings keep their existing verification. Registration edits on ungrouped products have no membership to update. The trigger checks normalized numbers privately without granting the editor any additional access.

## Core Business
- `profiles` - Users (id refs auth.users, email, full_name, role, phone, is_active, applicator_license_number, faa_certificate_number)
- `customers` - Farms (farm_name, assigned_sales_rep, assigned_tier 1-3, credit_limit_cents, finance_charge_rate, prepay_balance_cents, `row_version bigint`). Pending migration `20270417190000`: base-table SELECT becomes admin/office/sales rep only and `customers_select_location_dispatchee` is dropped; applicators and dispatched crew read the view `customers_crew` (id, farm_name, account_number, phone, contact_name, shipping_address, is_active; rows = the earlier crew read rules). Existing-customer whole-record saves fail closed when the loaded version is stale. Applied live 2026-07-30 as ledger version `20260730235031` (history row 847, submitted as `20260730201230_quote_customer_row_version_guard`); the "LOCAL ONLY pending apply" marker that stood here was stale from that date.
- `customer_financing_accounts` - One record per customer (`customer_id`, optional lender account numbers for CFA, John Deere Financial and DLL, `created_at`, `updated_at`, `row_version`). Active Admin and Office staff can read and edit these account references for every customer; sales reps with Customers enabled only for customers whose commission split names them.
- `customer_addresses` - Multiple addresses per customer (label, address_line, city, state, zip, delivery_notes, is_default, latitude, longitude). Pending migration `20270417180000`: reads become admin/office/sales rep, plus any active user for the address of a delivery assigned to them (drivers keep past and overdue stops; applicators read none)
- `products` - Product master (product_name, sku, category, vendor, tier1-3 pricing, EPA reg, RUP status, signal_word, rei_hours [WPS restricted-entry interval], phi_days [pre-harvest interval], product_form, notes [grower description], internal_notes [internal only]). The local `20261103210000_product_use_timings.sql` candidate adds `use_timings text[]` as the authoritative option-code list and retains `use_timing` as joined labels for older readers; `trg_sync_product_use_timings` keeps both forms synchronized. Only Herbicide and Foliar Fertilizer may have timings. Its `product_use_timing_options` table is readable by active authenticated profiles and changes only by migration. Workbook preview does not check timing labels or category; use exact labels, since invalid timing text cancels the whole upload at apply. This candidate is Mason-gated for existing-table column grants and is not applied live. `current_cost` and `tier1_price`..`tier3_price` are numeric dollars. `current_cost` is held to whole cents by `products_current_cost_cent_scale_chk` (`20260812115237`; NULL, or finite and equal to `round(x, 2)`). The tier prices carry the same CHECK as `products_tier1_price_whole_cents_chk`, `products_tier2_price_whole_cents_chk` and `products_tier3_price_whole_cents_chk` (`20261014150000`, applied live 2026-10-14; `.claude/schema-registry.json` is authoritative for what is live). Every product-pricing write also passes the `>= 0` checks and the `PRODUCT_PRICING_CENT_SCALE_INVALID` pricing trigger
- `cost_history` - Cost change audit log (product_id, old/new costs, margins and prices, source/reason, change-set identity, old/new pricing versions, change_note). Supplier Pricing Phase 1a is live through its strict enforcement cutover: app roles cannot insert history directly, and the governed pricing trigger is the single writer. **`20261026140000_product_price_history_starting_snapshot.sql` (NOT APPLIED yet, To-Do 0.4):** one `change_source = 'starting_snapshot'` row per product that had no history, dated at the apply, recording its cost, tier prices, margins and pricing version as old = new (578 of 604 products had no row; the other 26 start at their first change); `changed_by` is nullable, but `cost_history_changed_by_required` lets only a starting_snapshot row leave it empty; `cost_history_product_id_fkey` no longer cascades, so deleting a product with history is refused instead of erasing it. The product page's admin-only "Sell Price History" card reads these rows directly (`src/lib/sellPriceHistory.ts`).
  - Local candidate `20270311130000_pricing_history_append_only.sql` refuses updates, deletes and truncation with `COST_HISTORY_APPEND_ONLY`. Deleting a referenced pricing change set is also refused because its foreign key would try to clear `cost_history.change_set_id`.
- `product_rate_lock` / `product_rate_events` - **`20261107060000_product_rate_lock.sql` (applied live 2026-11-04, ledger `20261105023812`; WP-PM-11a-1).** One `product_rate_lock` row says whether live product rates (`rate_per_acre`, `rate_unit`, `suggested_rate`) are locked, with who switched it, when and why; it starts unlocked and changes only through `set_product_rate_lock`. `product_rate_events` is the append-only log of every switch and every locked-state correction (reason required; before and after rates and tier 1-3 per-acre prices for a correction). Both are readable by active profiles and have no write grants. While locked, `trigger_zzz_guard_product_rate_lock` (the last BEFORE trigger on `products`) refuses any rate change or rated insert from any writer with `PRODUCT_RATES_LOCKED`, except one product inside `correct_product_rates`. Blank and spaces count as the same rate text, and a seed/each product's `rate_unit` copied from its stock unit is not a rate, so new seed/each products still save. `max_label_rate` stays editable. The same file adds `products_tier1/2/3_price_per_acre_whole_cents_chk` (whole cents, 0 or more, finite) and a trigger on `product_info_change_set_rows` that refuses any rate change from the price workbook (`PRODUCT_RATES_READ_ONLY_IN_PRICE_WORKBOOK`).
- `fields` - Farm fields (customer_id, field_name, county, acres, FSA numbers, Mapbox polygon geometry)
- `field_obstacles` - Point markers pinned to fields (kind, optional label, GeoJSON Point, author, dates). Migration `20270305130000` is pending. It adds the optional entrance number and lets applicators add pins on fields in their marker read scope and edit or remove the pins they created. Admins and sales reps retain office access.
- `field_entrance_counters` (pending migration `20270305130000`) - Internal per-field entrance sequence (field_id, last_number, created_at, updated_at), written by the marker trigger. The sequence advances when a pin becomes an entrance and does not reuse retired numbers.
- `field_marker_create_receipts` (pending migration `20270307060000`) - One create receipt per marker ID (id, field_id, created_by, created_at, updated_at). The receipt keeps the ID reserved after a pin is deleted and follows the field-delete cascade. The original author can read it only while authorized for the field. The receipt holds no note or location.
- `job_loader_worksheets` - Saved loader/tank scenarios per job (capacity, balancing mode, per-load acres, loads-done, one selected per job). Reads follow job visibility; office-only writes.
- `field_billing_defaults` - Per-field billing splits (field_id, customer_id, split_pct). Pending migration `20270314160000`: base-table SELECT becomes admin/sales rep only; applicators read `field_billing_defaults_crew`.
- `field_polygons` - Multi-polygon support per field (field_id, polygon_geojson jsonb, label, acres, sort_order). Sibling to `fields.parent_field_id` grouping; migration 20260334900000 (Field Management V3)
- `vehicles` - Ground/air application equipment (vehicle_name, vehicle_type: ground/air, category, capacity_gallons, capacity_unit, registration, status: active/inactive/maintenance)
- `application_services` - Named application services with per-acre pricing (name, vehicle_id, default_rate_per_acre_cents, cost_per_acre_cents, is_active). Services like "Hagie Y-Drop Nitrogen" or "Rogator Application". **`cost_per_acre_cents` is admin-only at the column-grant level** (migration `20260729015706`): `authenticated` holds SELECT/INSERT/UPDATE on the other nine columns only, so an ordinary table read never returns cost and `select('*')` on this table fails outright. Admins read it through `admin_get_application_service_costs` and save the whole row — name, rate, cost, vehicle, sort order, active flag — through `admin_save_application_service` (migration `20260729035923`), which writes everything in one transaction so a create can never commit the row without its cost. The old `admin_set_application_service_cost` is retired by migration `20261103090000`. RLS is untouched — every active profile still reads the row, because drivers need the service name and customer-facing rate. Adding a column to this table means adding it to that grant, or `authenticated` will not see it.
- `customer_application_rates` - Per-customer rate overrides for application services (~5% of customers). UNIQUE(customer_id, application_service_id, season)

## Quotes & Orders
- `quotes` - Quote headers (quote_number, customer_id, status, tier, totals, is_planned, expires_at, `row_version bigint`). The trigger increments the stored version on every quote update; clients use the value returned by `save_quote`, never calculate an increment. Applied live 2026-07-30 alongside the `customers` half above — same migration, same ledger version `20260730235031`.
- `quote_sections` - Sections within a quote (section_name, sort_order, field_id)
- `quote_items` - Line items (product_id, section_id, pricing, rates, acres, totals)
- `quote_versions` - Frozen snapshots of sent quotes (version_number, snapshot_data jsonb). Client-writable no longer: `20260813080000_lock_quote_versions_writes_to_rpc` (**CRX-SEC-1**) applied live as ledger version `20260816174353` and dropped the `qversions_insert` policy, leaving `qversions_select` as the only policy and `create_quote_version` as the only **browser-reachable** writer. `service_role` and `postgres` retain direct INSERT/UPDATE/DELETE grants and bypass RLS, so an edge function or the table owner can still write directly — verified live 2026-08-19 against `information_schema.role_table_grants`. Re-read live 2026-08-18: `has_table_privilege('authenticated', …, 'INSERT'/'UPDATE'/'DELETE')` all false. The "LOCAL ONLY pending apply" marker that stood on the RLS matrix row below was stale from that apply. **Applied live 2026-08-27 (`20260826220000`, PR #401, ledger version `20260827113443`):** adds nullable `restore_trusted_at timestamptz`, a server-issued marker stamped by `create_quote_version` on its own first successful insert and by no other **browser-reachable** writer. The migration adds no trigger or column-level restriction, so the same `service_role`/`postgres` RLS bypass noted above can set `restore_trusted_at` directly — the marker constrains the browser path, not the privileged one. `restore_quote_version` then refuses an unmarked version with `QUOTE_VERSION_LEGACY_UNTRUSTED` before any quote or money row is rebuilt. Existing rows are deliberately NOT backfilled, so pre-boundary snapshots stay readable but non-restorable.
- `quote_price_changes` - One row per changed price on a sent quote (old and new price in whole cents, who and when, who ticked "grower agreed" for a raise, and `sent_version`, the last send it followed, from `20261101100000`). Admins and sales reps read it; only `save_quote` writes it. `_assert_quote_prices_as_sent` trusts a row only while its `sent_version` is still the last send.
  - Local candidate `20270311130000_pricing_history_append_only.sql` refuses updates, deletes and truncation with `QUOTE_PRICE_HISTORY_APPEND_ONLY`. The quote foreign key cascades, so hard-deleting a quote with price history is refused. The Quotes screen removes a quote by setting `deleted_at`.
- `quote_product_draws` - Per-(quote, product) booking draw-down ledger (quantity_drawn, UNIQUE(quote_id, product_id)). Survives quote edits (save_quote recreates quote_items); written only by `draw_down_quote`/`convert_quote_to_order` SECDEF RPCs. Added `20260610145253`
- `quote_pdf_templates` - Saved column presets for quote PDF generation (template_name, columns jsonb)
- `quote_templates` - Reusable quote structures (template_name, description, created_by)
- `orders` - Confirmed orders (order_number, status, totals, order_date, customer_po_number, is_planned, season, program_notes). Note: `total_paid`/`balance_due` columns were DROPPED — AR is tracked via `invoices.balance_cents`.
- `order_items` - Order line items (quantity_delivered, quantity_remaining, notes, **cost_at_time_cents** bigint — snapshot of `products.current_cost` at insert time, populated by `trg_snapshot_order_item_cost` BEFORE INSERT trigger; migration 20260513050000, audit #32)
- **`price_tier_at_sale`** on `order_items` and `invoice_items` (smallint 1-3, nullable; `20261027060000_last_charged_prices.sql`, NOT APPLIED yet, To-Do 0.3): the tier in effect when the line was written, stamped by the trigger `trg_stamp_price_tier_at_sale` on every new product line, whichever function writes it (BEFORE INSERT on both tables; on `invoice_items` also on UPDATE OF `order_item_id`, because the invoice editor's save re-inserts lines without their order link and then restores it, and the restored link re-takes the order line's tier). The column is left out of `_split_invoice_content_claim`, so stored split-invoice claims are unchanged. An order line takes its quote line's quote tier, else the order customer's `assigned_tier` at that moment (a product added to a quote's order later is priced at the customer's tier); an invoice line billed from an order line takes that line's stamped tier, else (an order line written before the column) its quote's tier, else stays unknown (never today's customer tier); an invoice line with no order line takes the invoice customer's `assigned_tier`. A value a writer sends is replaced (the database always decides); return credits and lines with no product stay NULL; older rows are NULL ("unknown", not backfilled). Column grants as for the tables' other non-cost columns: SELECT and REFERENCES to authenticated, SELECT to anon (row-level security still applies), no write grant. The app reads it through `get_last_charged_prices`.
- `payments` - Legacy payment records (DEPRECATED — use allocation_sets + invoice_line_allocations instead)
- `commissions` - Per-order OR per-job per-recipient (split_percentage, commission_amount numeric dollars, status CHECK: pending/paid/cancelled, paid_date). **APPLIED LIVE 2026-09-03 (`20260903150100`, ledger `20260903202611`):** nullable `cancelled_at` plus `cancelled_amount_cents bigint` preserve the cancellation time and exact pre-zero amount; a BEFORE trigger stamps cancellation and an AFTER trigger appends every report-relevant state to `commission_earned_state_ledger`. The two legacy zero-dollar cancellations remain NULL-stamped and are represented as excluded states in the real cutover observation. **U8 (migration `20260707060000`, APPLIED LIVE 2026-07-06):** `order_id` is now nullable; new nullable `job_id`/`invoice_id` FKs give application-channel (job) commissions the same lineage orders always had — `chk_commission_source` CHECK requires at least one of order_id/job_id. `invoice_id` is generation-precise: it's the exact field_application invoice that minted a job commission, so reversal/payout-liveness checks key on it (not job-level liveness, which can't tell an old generation from a fresh one across a void→re-invoice cycle). Partial indexes on both new columns. **M4 (migration `20270308140000_commission_settles_on_posting`, pending):** nullable `discount_settled_at timestamptz` (no default, legacy rows stay NULL) is stamped when posting, unposting or voiding a chemical-sale invoice puts a pending row on its sale's profit after the posted standing discount, and cleared when the row goes back to the plain profit; readable like the row's other non-cost columns, written only by `_settle_order_commission_20270306`.

## Inventory
- `inventory` - Stock per product per location (quantity_available, quantity_prebooked, quantity_on_order, reorder_point, min_stock_level, manufactured_at_delivery — P4-7 phantom-row flag, default false)
- `inventory_transactions` - Audit trail (transaction_type CHECK includes `field_load`; load ledger rows carry `field_load_id` + `field_load_revision_id`; positive quantity with `from_location` draws stock and `to_location` credits it back)
- `inventory_holds` - Reserved inventory (quantity, hold_type: manual/crop_program/job, expires_at, is_active, source_id — links to quote for auto-release on accept/decline/expire)
- `purchase_orders` - Supplier POs (po_number, vendor, status, exact dollar `total_cost`, generated bigint `total_cost_cents`). Local candidate `20270413210000` refuses new POs or a vendor change to the protected Customer source; an existing Customer-text PO can still be received or have its status updated. The seed preflight stops if one is linked to another vendor or has a live bill.
- `purchase_order_items` - PO line items (quantity_ordered, quantity_received, exact dollar `unit_cost`, generated bigint `unit_cost_cents`)
- `purchase_order_import_intents` - RPC-owned global vendor-document claim for bulk PO imports (intent_key, purchase_order_id, first actor provenance). RLS is enabled with no authenticated direct table access; the claim cascades only when the admin-only PO delete workflow removes its PO.

## Deliveries
- `deliveries` - Delivery headers (delivery_number, order_id, assigned_driver, scheduled_date, status, signature_url, completion_evidence (signature | paper_ticket | left_at_site | no_proof) and completion_evidence_ref (signature object path, delivery_photos id, or the no-proof reason), plus completion_no_proof_by / completion_no_proof_by_name / completion_no_proof_at (no_proof only, CHECK-enforced both ways), set only by complete_delivery and frozen once recorded (20261022075000), priority, delivery_window_start/end, cancelled_at/by, cancel_reason, issue_type, issue_notes, is_quick_delivery)
- `delivery_items` - Items on delivery (order_item_id, product_id, quantity, quantity_delivered, unit_size, notes, tote_number). There is no `is_non_returnable` column here; that flag is on `receiving_records`.
- `delivery_photos` - Driver-uploaded delivery photos (delivery_id, storage_path, image_url, uploaded_by)
- `delivery_remainders` - Partial delivery remainder items (original_delivery_id, order_id, order_item_id, customer_id, product_id, quantity_remaining, followup_delivery_id, status: pending/scheduled/fulfilled/cancelled)
- `delivery_external_billings` - Completed deliveries billed outside CRX, e.g. in Chem Man before CRX invoicing (delivery_id PK, reason, recorded_by, created_at, updated_at). Written only by reviewed migrations; readable by admins and sales reps. A recording guard accepts only a completed, not-yet-invoiced order delivery, and `zz_guard_invoice_delivery_billed_outside_crx` on `invoices` refuses an invoice for a recorded delivery or a whole-order invoice on its order (`DELIVERY_BILLED_OUTSIDE_CRX`); `guard_billed_outside_delivery_order_locked` on `deliveries` refuses moving a recorded delivery to another order (`BILLED_OUTSIDE_DELIVERY_ORDER_LOCKED`). Excluded from the integrity report's delivery-invoice check, Integrity Cleanup, the dashboard and Office Cockpit "Delivered, not invoiced" lists (`20261007150000`).
- `delivery_billing_remainders` *(view, local candidate `20270311010000`, not applied)* - A4: per completed delivery, order line and product, `delivered_qty`, `billed_qty` (product lines on active non-credit invoices, as the invoice caps count them, attributed in order: the delivery's own lines naming the order line, its editor-added lines by product, then whole-order lines naming the order line, then whole-order editor lines by product, these two in completion order), `unbilled_qty`, `line_billed_qty` (units billed on the order line) and `unbilled_cents` (the order line's allocation for the units after `line_billed_qty`). `security_invoker`, SELECT for `authenticated` and `service_role`. Read by the dashboard, Office Cockpit, Integrity Cleanup and Delivery Detail, and by `create_invoice_for_unbilled_delivery` to draft exactly the rest.

## Receiving
- `receiving_records` - Per-event receiving records (purchase_order_id, po_item_id, product_id, quantity_received, condition, lot_number, notes, storage_location, received_by, is_non_returnable)
- `receiving_photos` - Photos attached to receiving events (receiving_record_id, storage_path, image_url)

## Job Scheduling
- `jobs` - Job headers (status: scheduled/in_progress/completed/cancelled/invoiced, customer, applicator, vehicle, recipe, priority, estimated_hours, quote_id, quote_section_id). Pending migration `20270314160000`: base-table SELECT becomes admin/sales rep only (also `job_field_shares`); crew read `jobs_crew` / `job_field_shares_crew`. **Field loads (migration `20270413210000`):** immutable `stock_path` (`at_completion` or `batch`) is chosen at insert from the `field_batch_stock_enabled` setting; the setting stays false until a later reviewed release step. Batch jobs take stock when a load is confirmed and do not take stock at completion. **`commission_split` jsonb (U8, migration `20260707060000`, APPLIED LIVE 2026-07-06):** commission-split snapshot locked at job creation via `BEFORE INSERT` trigger `trg_jobs_snapshot_commission_split` — quote-born jobs copy the quote's split, direct jobs copy the customer default. NULL means a pre-U8 job ONLY (resolved once via fallback at first invoicing, then persisted); the empty sentinel `{"splits":[]}` is a deliberately locked "no commission" result, distinct from NULL.
- `job_fields` - Fields assigned to a job (many-to-many with sort order)
- `job_chemicals` - Chemicals/products for a job with rates and pricing. Pending migration `20270314160000`: base-table SELECT becomes admin/sales rep only; crew read `job_chemicals_crew`. Migration `20270413210000` adds `source_vendor_id`; on batch jobs NULL means CRX stock, Customer means grower-supplied, and any other vendor is only a label for where CRX got the product. Batch `customer_supplied` is true only for Customer. Customer lines save at zero cost and price and take no CRX stock; all other vendor lines use normal CRX-sale cost/price, `CHEM_PRICE_REQUIRED`, header totals and CRX stock. The existing price-guard body is unchanged and exempts Customer through `customer_supplied`. The existing `save_job` writes source and line together; each batch chemical object must carry the `source_vendor_id` key (null means CRX), plus `chemicals_source_aware: true` and an edit version.
- `field_loads`, `field_load_jobs`, `field_load_revisions`, `field_load_inputs` *(migration `20270413210000`)* - RPC-written load headers, linked jobs, full immutable revision snapshots and product rows. Inputs snapshot source vendor id/name and whether the source is the protected Customer vendor. Office reads use direct SELECT plus office-only RLS; applicator/mixer reads use safe SECURITY DEFINER readers with `source_label` (Customer or confirmation-time vendor-name snapshot). Planned chemical crew reads use the current vendor name. Confirm/add/correct create location-directed inventory rows linked to the load and revision. Corrections never edit the original ledger rows. Once a batch job is linked to any load, cancel and soft-delete are refused even if the current contents are corrected to zero.
- `job_applied_records`, `job_applied_record_fields`, `job_applied_record_crew` *(extended by local candidate `20270417120000`)* - batch work passes retain the existing JAR/JARF/crew anchors and gain server-timed spray windows, source/version/review fields, optional field-or-note association, extra-field provenance, reported acres left, and RUP answers. New `job_applied_record_segments` link each pass field to one or more sprayed load revisions; a deferred constraint requires exactly one JARF per batch pass and segment acres to equal pass acres. `job_applied_record_reviews` is append-only history. Direct writes are refused for batch jobs; crew uses the scoped field-work reader. Office close snapshots crew names onto the corresponding `application_records` legal row.
- `field_job_acre_closures`, `field_job_price_snapshots`, `field_job_service_rate_snapshots`, `restricted_use_state_prompts` *(local candidate `20270417120000`)* - office-only acre closure history; first-spray product tier and application-service price snapshots; load-add substitute snapshots; and per-state restricted-use prompts. RLS is enabled, authenticated users have SELECT only through office/admin policies, and writes are RPC/trigger-owned.
- `field_work_pass_receipts` *(local candidate `20270417120000`)* - the permanent save key, operation, fingerprint and result of each pass save, mark done, review, note link and remaining-acres closure, so a late phone retry replays the first answer. RLS is enabled, SELECT for admin only; writes are RPC-owned.
- `job_applied_info` - Recorded data when completed: actual times, weather, gallons applied
- `job_location_dispatches` *(field-app #36 — migration `20260626120000`)* — per-LOCATION dispatch: one CURRENT dispatch per `job_field` (`UNIQUE (job_field_id)`; re-dispatch upserts) to an applicator OR a crew (`(applicator_id IS NOT NULL) <> (crew_id IS NOT NULL)` XOR CHECK), with `dispatched_at`, `dispatch_status` (`dispatched`/`completed`/`cancelled`), `dispatched_by`, denormalized `job_id` + index. RLS: SELECT for job viewers (admin/sales_rep/whole-job applicator) plus the applicator a location was dispatched to **and members of the dispatched crew**; **writes are RPC-only** (no client INSERT/UPDATE/DELETE policy — direct PostgREST writes are RLS-denied for every role, mirroring `application_record_lots`). The `dispatch_job_locations` RPC (SECURITY DEFINER) is the sole write path and enforces the dispatchable-lifecycle + active-assignee + XOR + applicator-license guards a policy can't; anon denied. Additive `jobs` + `job_fields` + `customers` `_select_location_dispatchee` policies (all via the SECURITY DEFINER `_is_dispatched_to_me()` helper, which breaks the jobs↔dispatches policy recursion and excludes cancelled rows) let a per-location-only assignee read the parent job, its location rows, AND the job's customer (all three are embedded by the board). Pending migration `20270314160000` drops the `jobs` (and `job_chemicals`) dispatchee policies: the assignee then reads the parent job through `jobs_crew` (chemicals through `job_chemicals_crew`), and a direct `jobs` select returns zero rows. The RPC also requires the parent job to be LIVE (`deleted_at IS NULL`) since it bypasses RLS. The `_is_dispatched_to_me()` helper + the dispatch-row SELECT policy re-check `profiles.is_active`, so a deactivated assignee loses visibility immediately (mirrors `is_applicator()`). Assignee FKs (`applicator_id`/`crew_id`) are `ON DELETE CASCADE` (not SET NULL — SET NULL would violate the XOR check when the sole assignee is deleted).
- `job_dispatch_preservation` *(U13 assignment-unification — migration `20260707020000`, APPLIED LIVE 2026-07-06)* — internal stash table, not a client-facing feature: `save_job` unconditionally deletes+re-inserts `job_fields` on every save, and `job_location_dispatches.job_field_id` is `ON DELETE CASCADE`, so any unrelated JobDetail edit was silently wiping a dispatcher's per-location assignment. Three new trigger functions preserve the dispatch row into this table on the field delete, then restore/re-sync it onto the freshly re-inserted `job_fields` row (matched by location, since the id is regenerated); a fourth trigger closes dispatch rows when the job reaches a terminal status. RLS on, no client INSERT/UPDATE/DELETE/SELECT grants — it's written and read only by the trigger functions (SECURITY DEFINER, anon EXECUTE revoked on all four).

- `job_payer_program_links` records one report-only plan selection per job, field and paying farm. It stores the selected quote and section plus creation and update timestamps. The section is checked at read time because quote saves replace section rows. Browser roles use only the guarded RPCs.
- `job_payer_program_link_events` records the actor, field, paying farm, and previous and selected plans for each link change. It is a private database audit table. Its snapshots remain available to database support if a link, plan or job is removed.

## Application Records
- `application_records` - Single source of truth for "what was applied, where, when, by whom." Fed from completed jobs AND approved blend tickets. JSONB for products and weather. Migration `20270413210000` adds `stock_deducted` so a batch-path blend-ticket record reverses exactly the stock it took (zero).
- `application_record_fields` - Per-field rows linked to an application_record (application_record_id, field_id, acres, sort_order) — normalizes the fields covered by a single application event
- ✅ `application_record_lots` *(B1 — migration `20260622170000` applied 2026-06-23; counted above)* — one row per (application record, product, lot); **multiple lots per product allowed**. Cols: `application_record_id`→application_records (ON DELETE CASCADE), `product_id`→products, `lot_number` (NOT NULL, non-blank CHECK), `source_receiving_record_id`→receiving_records (ON DELETE SET NULL; set when chosen from a received lot), `quantity_from_lot numeric` (non-negative CHECK; informational, no inventory math), `unit`, `notes`, `created_at`, `created_by`. **No `updated_at`** (rows are replaced, not edited). UNIQUE (application_record_id, product_id, lower(btrim(lot_number))). RLS: SELECT admin/sales or applicator-on-own-record; **writes are RPC-only** (no client write policy — direct PostgREST writes are RLS-denied). Source of truth for the lot recall/compliance trace.

## OCR / Blend Tickets
- `blend_tickets` - OCR ticket records (ticket_number, status, review_status, ocr_confidence_score, raw_ocr_text, job_id, application_service_id)
- `blend_ticket_products` - Extracted products (product_name, quantity, confidence_score, manually_corrected, unit_cost_cents, unit_price_cents)
- `blend_ticket_images` - Uploaded images (storage_path, image_url, file_size)
- `blend_ticket_fields` - Per-field application tracking (field_id, customer_id, planned_acres, actual_acres, applied_at)
- `ocr_processing_queue` - Background queue (status, priority, retry_count)

## Collaboration
- `team_notes` - Notes/todos/announcements (note_type, priority, assigned_to, is_completed, is_pinned, deleted_at, linked_entity_type, linked_entity_id)
- `team_note_comments` - Comments (note_id, content, deleted_at)
- `team_note_attachments` - Photo attachments for notes (note_id, file_url, file_name, file_type, file_size_bytes, uploaded_by). Storage bucket: `team-note-attachments`
- `note_tags` - Tag definitions for team notes (name UNIQUE, color, created_by)
- `team_note_tags` - Junction table linking notes to tags (note_id, tag_id — composite PK)
- `note_activity_log` - Audit trail for note changes (note_id, user_id, action_type, changes jsonb)
- `activity_feed` - Auto-generated event log (event_type, description, related_entity_type/id)
- `notifications` - Per-user notifications (user_id, title, message, notification_type, is_read)

## Billing / Invoices
- `invoices` - Invoice headers (invoice_number, order_id, customer_id, delivery_id [auto-set by complete_delivery, NULL for non-delivery invoices], status: draft/unposted/posted/paid/overdue/voided/cancelled, balance_cents bigint [GENERATED, CHECK >= 0 added 2026-05-13 audit #19], due_date, invoice_group_id, application_service_id [Phase 1: persists service for fee calculation]; CHECK `invoices_field_application_has_no_order` [2026-10-06, CRX-LIFE-001]: a `field_application` invoice never carries an `order_id`)
- `invoice_items` - Invoice line items (invoice_id, order_item_id, product_id, quantity, unit_price_cents, extended_cents, cost_cents, quoted_price_cents, price_source, charge_type). `charge_type` (`freight`, `application_fee`, `service`, `other`) marks a charge line: no product, no order line, a non-blank description, quantity 1, cost 0, a positive amount (`invoice_items_charge_line_shape_chk`). A `misc_charge` or `chemical_sale` invoice with no order and no delivery that is not deleted, cancelled or voided cannot hold a product line on any write path or at posting, and every line on it is a typed charge line (a product-less untyped line from another writer, such as a finance charge, is typed `other` on insert) (`FROM_SCRATCH_INVOICE_PRODUCT_LINE_REFUSED`, triggers `trg_refuse_from_scratch_invoice_product_lines` and `..._header`, `20261021050000`; Goal 3). On an active delivery invoice (`invoices.delivery_id` set, `invoice_type` not `credit_memo`, `deleted_at` NULL, and status not `voided` or `cancelled`), lines can bill only the products and quantities that delivery allows (completed: `quantity_delivered`; scheduled/in progress: `GREATEST(quantity, quantity_delivered)`; cancelled, voided, or deleted: zero), summed over every active invoice for the delivery, with no product-less, null-quantity, or negative lines. Posting is refused for a non-deleted scheduled or in-progress delivery until it is completed. `zz_cap_delivery_invoice_items` lets through a non-negative quantity decrease with unchanged invoice, product and order-line linkage, or a draft linked-line trim to exactly the completed delivery's quantity; `zz_cap_delivery_invoice_header` checks re-pointing, restoring, un-voiding, and moves from draft or unposted to posted, paid or overdue. Both refuse with `DELIVERY_INVOICE_EXCEEDS_DELIVERED`; `zz_refuse_overlapping_order_delivery_invoices` on `invoices` keeps an order billed either per delivery or whole-order, never both (`ORDER_INVOICE_OVERLAPS_DELIVERY_INVOICE`) (`20261010120000`)
- `allocation_sets` - Payment-to-invoice allocation groups (entity_type: order/invoice/payment, entity_id, version, is_active, created_by, customer_id, total_payment_cents, total_allocated_cents, payment_method, reference_number, check_number, payment_date, season)
- `order_line_allocations` - Payment portions applied to order items
- `invoice_line_allocations` - Payment portions applied to invoice items
- `prepay_credits` - Prepayment credits (customer_id, season, original_amount_cents, balance_cents, payment_method, reference_number, bucket_label, source_type, source_reference, quote_id, allocation_set_id)
- `prepay_applications` - Prepay credit applications to invoices (prepay_credit_id, invoice_id, applied_amount_cents, applied_by, applied_at)
- `financial_audit_log` - Immutable audit trail (operation_type, entity_type, entity_id, actor_user_id, actor_role, old_values/new_values jsonb, total_impact_cents, description)

## Accounts Payable
- `vendors` - Vendor master (name UNIQUE, `is_customer_source` marks the single protected active `Customer` field-source vendor, contact_name, phone, email, address, default_payment_terms, default_payment_terms_days, notes, deleted_at). The migration refuses a normalized active or archived name collision; the marker, name, active state, and row deletion are protected. Customer is refused on purchase orders and AP bills.
- `vendor_bills` - AP bills (vendor_id, purchase_order_id nullable, bill_number, bill_date, due_date, payment_terms, subtotal_cents, adjustment_cents, total_cents, paid_cents, balance_cents, status: unpaid/partially_paid/paid/voided, notes, created_by, deleted_at)
- `vendor_payments` - Payments against vendor bills (vendor_bill_id, payment_date, amount_cents, payment_method: check/ach/cash/credit_card/wire/other, reference_number, notes, created_by, voided_at, voided_by, void_reason)
- `rup_sales_records` - RUP compliance records auto-generated from invoices (invoice_id, order_id, customer_id, product_id, sale_date, product_name, epa_registration, quantity, unit, unit_price_cents, total_cents, buyer_name, buyer_certification_number/type/expiry, signal_word, compliance_status: compliant/warning/non_compliant, compliance_notes, season, voided_at, voided_by, void_reason)

## Financial
- `accounting_periods` - Month-end close tracking (status: open/closed)
- `commission_payments` - Commission payment headers (status: unposted/posted/voided). **APPLIED LIVE 2026-09-03 (`20260903150100`):** `voided_at timestamptz` and `voided_by uuid` are stamped by the existing void lifecycle so historical reports can keep a payment before its later void and exclude it afterward.
- `commission_history_cutover` - **APPLIED LIVE 2026-09-03 (`20260903150100`):** one immutable row records cutover `2026-09-03T20:26:11.402245Z`, first complete reportable Chicago day `2026-09-04`, and a count/digest of the opening commission population. UPDATE/DELETE/TRUNCATE are refused; earlier dates fail closed.
- `commission_earned_state_ledger` - **APPLIED LIVE 2026-09-03 (`20260903150100`):** append-only bigint-cent snapshots of each commission's report-relevant state, with opening rows at the real cutover and later revisions at actual wall-clock transition time, stable recipient/source/customer labels, RLS, RESTRICT lineage, and mutation/truncate refusal triggers.
- `commission_settlement_events` - **APPLIED LIVE 2026-09-03 (`20260903150100`):** append-only signed bigint-cent events; posting writes positive frozen payment-item snapshots and voiding writes matched negative reversals. Historical paid totals and detail read this ledger independently from current earned state.
- `commission_payment_items` - Individual commissions included in a payment
- `write_offs` - Invoice write-off records with reason and approval
- `finance_charges` - Interest charges on overdue invoices

## Blend Recipes
- `blend_recipes` - Saved blend recipe templates (name, description, recipe_type: crop_specific/generic, crop_type, timing, is_active, created_by, deleted_at)
- `blend_recipe_items` - Recipe ingredients (recipe_id, product_id, quantity, unit, sort_order)
- `blend_ticket_to_order_items` - Links blend tickets to order items (blend_ticket_id, blend_ticket_product_id, order_id, order_item_id, quantity_applied, notes, created_by)

## Warehouses & Cycle Counts
- `warehouses` - Storage locations (name, code, address, city, state, is_active, is_default)
- `cycle_counts` - Count sessions (count_number, warehouse [text], status: in_progress/completed/cancelled, initiated_by, completed_by, started_at, completed_at, item_revision)
- `cycle_count_items` - Individual count lines (cycle_count_id, product_id, inventory_id, expected_qty, counted_qty, variance, variance_pct, is_counted, counted_by, counted_at). `inventory_id` is nullable, `ON DELETE SET NULL` since #2954: retiring a stock row keeps closed count history and clears only this link

## Returns
- `returns` - Return/RMA headers (return_number, order_id, customer_id, status: requested/approved/received/credited/rejected/cancelled, reason, reason_notes, total_credit_cents, credit_invoice_id, cancelled_at, cancelled_by, cancellation_reason, credited_by)
- `return_items` - Return line items (return_id, order_item_id, product_id, quantity, unit_price_cents, extended_cents, condition, restock, restocked, restocked_quantity, sort_order)

## Compliance
- `applicator_licenses` - Applicator license tracking; held by a customer OR a staff profile (customer_id uuid NULL, profile_id uuid NULL REFERENCES profiles — CHECK `applicator_licenses_holder_check` requires one holder; license_number, license_type: private/commercial/public, holder_name, state, expiry_date, certification_categories text[], is_active). Staff-held licenses gate job assignment via the `enforce_applicator_license` trigger on `jobs` (migration 20260610185714).

## Rebates
- `rebate_programs` - Manufacturer rebate programs (program_name, manufacturer, season, product_id, rebate_type, rebate_amount, start_date, end_date, status)
- `rebate_claims` - Rebate claims (program_id, claim_number UNIQUE, quantity, claim_amount_cents, paid_amount_cents, status: pending/submitted/approved/paid/rejected). UNIQUE on `claim_number` added by migration 20260513000000 (audit #33).
- `rebate_claim_counters` - Per-year atomic counter for `RC-YYYY-NNNN` claim numbers (year PK, next_value). System table — RLS on, no policies; written only by `create_rebate_claim()` RPC. Migration 20260513000000 (audit #33).

## Money tables added since the tour was written
Columns below are from `.claude/schema-registry.json`; read the named migrations before relying on behavior.
- `below_cost_approvals` - Admin approval record for a line priced below cost (operation, entity_type: order/invoice/quote, entity_id, line_id, product_id, actor_user_id, reason, unit_price_cents, locked_unit_cost_cents, quantity, total_shortfall_cents). Added by `20260812115237_enforce_below_cost_admin_approval`.
- `credit_memo_applications` - A credit memo amount applied to a target invoice (credit_memo_id, target_invoice_id, amount_cents, applied_by, applied_at, reversed_at, reversed_by, reversal_reason)
- `field_app_billing_sets` / `field_app_billing_lines` - Per-line split-billing source lines for a field-application invoice group (set: invoice_group_id, source_job_id; line: billing_set_id, line_kind: chemical/service/fuel_surcharge/flat_fee, product_id, application_service_id, source_quantity, source_acres, source_unit_price_cents, source_line_cents)
- `invoice_line_shares` - Each customer's share of a billing line (billing_line_id, invoice_item_id, customer_id, split_mode, split_micro_pct, allocated_quantity, allocated_acres, unit_price_cents, amount_cents, override reasons, calculation/vector hashes); `invoice_line_share_snapshots` freezes those shares at post
- `split_invoice_provenance`, `split_invoice_creation_claims`, `split_invoice_mutation_claims` - Provenance and transaction-scoped claims for split invoices created from an order (mutation claims cover save_invoice/delete_invoices/void_invoice/cancel_order)
- `return_credit_customer_claims` - Transaction-scoped claim `issue_return_credit` opens around every order-linked return credit (since `20261021155000`, pending apply when written); the invoice guards admit a return credit memo on a split order, or for a field owner who is not the order's customer, only inside it. RLS deny-all, no Data API grant, empty outside that transaction
- `job_product_draws` - Per-(job, product) booking draw-down against a quote (job_id, quote_id, product_id, quantity_drawn)

## Email & Notifications
- `email_log` - Email audit trail with idempotency (email_type, recipient_email, subject, status: pending/sent/failed/bounced, idempotency_key)
- `ar_reminder_tracking` - AR reminder deduplication (customer_id, reminder_level: 30/60/90, sent_date, email_log_id)
- `failed_notifications` - Failed notification retry queue (notification_type, entity_type, entity_id, error_message, attempts, max_attempts, resolved_at)

## Billing Shares
- `invoice_shares` - Split-bill invoice shares (invoice_id, customer_id, customer_name, split_percentage, acres, amount_cents, is_primary, sort_order)
- `order_shares` - Split-bill order shares (order_id, customer_id, customer_name, split_percentage, amount_cents, is_primary, sort_order)

## Crop History
- `field_crop_history` - Tracks multi-year crop rotation per field per season (id, field_id, season, crop_type, variety, planting_date, harvest_date, yield_per_acre, yield_unit, notes, created_at). Auto-populated via `snapshot_field_crop_history()` trigger on field crop_type changes. RLS enabled for authenticated users.

## System / Infrastructure
- `idempotency_keys` - Idempotent operation cache (idempotency_key UNIQUE, operation, result jsonb, expires_at — auto-cleanup after 24h). **LIVE** via ledger version `20260803010917` (`bind_idempotency_to_mutation_intent`): optional server-derived `request_fingerprint` + `request_actor_id` bindings.
- `offline_action_receipts` — **LIVE** (`20260714171331`, `20260714171800`, `20260714172135`, `20260714203709`): permanent server acknowledgement for approved offline `complete_delivery` / `complete_job` actions. Immutable client action UUID + permanent idempotency key + optional queued entity `updated_at` snapshot, statuses `received` / `succeeded` / `needs_review`, sanitized target/payload-drift failures, audited `already_completed` / `abandoned` office-resolution metadata, and target-row locking from the final snapshot check through canonical completion. Office resolution never changes the receipt to `succeeded`, never reruns the business action, and never deletes the receipt. Direct authenticated table access remains denied; clients use sanitized RPCs.

### Supplier Pricing Phase 1a — additive bootstrap and enforcement cutover LIVE

`supabase/migrations/20260717042803_supplier_pricing_phase1a.sql` is the applied-live additive bootstrap: a dedicated `products.pricing_version`, private/RLS-enabled `pricing_workbook_exports` + export rows, `pricing_change_sets` + approved rows + preview rows, three admin-only pricing RPCs, collision-safe fingerprints, durable apply idempotency, and trigger-owned history for governed writes. Supabase ledger version/name: `20260717042803` / `20260717120000_supplier_pricing_phase1a`; the cent-scale hardening is also live as ledger version/name `20260718154131` / `20260718124517_harden_supplier_pricing_cent_scale_and_trigger`. The strict cutover is live as `supabase/migrations/20260718190000_supplier_pricing_phase1a_cutover.sql`: direct Product pricing and `cost_history` writes are denied to app roles, while Product-page, Products-list, and worksheet edits continue through the governed preview/apply RPCs. The Phase 1a frontend and OCR pricing-path retirement are also merged and live. `scripts/.staging-migrations/SUPERSEDED-20260717121000_supplier_pricing_phase1a_cutover.sql` is the historical pre-promotion artifact and must not be applied.

### Product brands (`20261022086500_product_brands.sql`, applied live 2026-10-23 as ledger `20261023193816`)

`product_brands`: the real brands that may fill a (usually generic) product, one row per brand. Columns: `product_id` (RESTRICT), `brand_name` (trimmed, ≤200, unique per product ignoring case), `epa_registration` (nullable; `524-475` / `100-1234-5905` shape), `manufacturer`, `is_currently_sourced`, `is_rup` (nullable = not yet confirmed; restricted use belongs to the registration, so brands of one generic can differ), `signal_word` (`Danger`/`Warning`/`Caution`/NULL), `row_version`, `created_by`/`updated_by` (profiles, RESTRICT), `created_at`/`updated_at` (trigger). `UNIQUE (product_id, id)` lets a later table bind a brand to its own product. RLS: SELECT for active profiles only; no API role can write (writes go through `upsert_product_brand`, admin only); service_role and metabase_ro have no access. Rows are retired, never deleted. Quotes, prices and cost stay on the product; delivery capture comes in PR B (`docs/plans/2026-10-22-product-brands-step1-PLAN.md`).

### Brand documents (`20270306170000_brand_document_links.sql`, local candidate)

`brand_document_links` belongs to one standalone or parent brand. It stores the document kind, HTTPS address, optional state and expiry for supplemental links, version, hidden date, report and timestamps. Active staff can read visible links for current brands. Active admins can also read past records and report metadata. Only the database workflows write links and reports.

`brand_document_link_events` stores the link, action, actor, reason, before and after values and timestamps. Admins can read the history. Application users have no direct write grants.

### Product change history (`20261102100000_product_change_history.sql`, applied live 2026-11-02)

`product_change_history` stores one `created` row per new product and one `updated` row per changed setup field. The products AFTER trigger writes the session actor, a snapshot of the profile name, and the time in the same transaction. Ordinary fields store old and final values; `notes`, `internal_notes`, `quoting_notes`, and `product_family_id` store only the field name, with both values NULL. Numeric fields use canonical scale, and blank text equals NULL, so formatting-only saves create no row. Its explicit field list excludes cost, margins, tier and per-acre prices, pricing version, and timestamps; future columns need an explicit addition. Every active authenticated staff profile, including drivers and applicators, can read the newest rows. No API role can write, and UPDATE, DELETE and TRUNCATE are refused by append-only triggers. Every product created after apply has a history row; the product reference uses `ON DELETE RESTRICT`, so it must be retired instead of hard-deleted. Cost history remains admin-only in `cost_history`.

### Product setup checks (`20261102102000_product_setup_checks.sql`, local candidate; not applied)

`product_categories` contains the 11 existing categories plus Seed, with an active flag and sort order. Active signed-in profiles read it; admins write through `upsert_product_category`. Names are unique without regard to case, inner whitespace is collapsed, and names are capped at 100 characters. Categories are retired by setting `is_active=false`, never deleted. `products.category` has a validated foreign key to the list, and a later trigger refuses new assignments to retired categories after the existing alias normalizer runs. Existing retired assignments remain valid. A field-change trigger checks product name, SKU, rate per acre (including NaN), EPA format, REI and PHI on insert or when that field changes, leaving unrelated writes to legacy bad rows available. Saved non-null product form, inventory unit and container unit values cannot change until WP-PM-6a; NULL to a first value is allowed. The migration preflight reports counts and product IDs by invalid field. Prices are outside this migration.

### Product margin floors (`20261025210000_product_margin_floors.sql`, applied live 2026-10-26)

`product_margin_floors`: one row per product that has a net-margin floor (To-Do 0.2; Mason, 2026-10-14: per product, no company-wide default; no row = no floor). Columns: `product_id` (PK, FK products ON DELETE CASCADE), `margin_floor` (a ratio like `products.tier1_margin`: 0 to under 1, at most four decimals, so two decimals of percent), `set_by`, `set_reason` (≤500), `created_at`/`updated_at` (trigger). A tier is under its floor when `tierN_margin < margin_floor` (net margin, (price − cost) ÷ price). `product_margin_floor_changes`: append-only history (`product_id` with no FK so it outlives the product, `old_margin_floor`, `new_margin_floor` (NULL = cleared), `reason`, `changed_by`, `created_at` clock time); a trigger refuses UPDATE, DELETE and TRUNCATE. RLS on both: SELECT for admins only (margin is admin-only); no API role may write either; writes go only through `set_product_margin_floors`. The price sheet's low-margin warning (To-Do 0.1) reads these.

### Price sheet warnings and approval (`20261027050000_price_sheet_warnings_and_approval.sql`, NOT APPLIED yet)

`pricing_change_set_warnings`: the warnings a pricing preview showed, one row per warned product (PK `change_set_id` + `product_id`; `warning_codes text[]`, non-empty: `COST_MOVE_OVER_10_PERCENT`, `PRICE_MOVE_OVER_10_PERCENT`, `PRICE_BELOW_COST`, `MARGIN_UNDER_FLOOR`, `OPEN_SENT_QUOTE`; `details jsonb` with before/after cost cents, per-tier before/after cents and margin, the floor, and up to ten open quote numbers). Written once by `preview_product_cost_basis_changes`; no `updated_at` because rows never change. `pricing_change_set_approvals`: one approval receipt per change set (PK `change_set_id`; `approved_by`, `approved_at`, `request_fingerprint`, `warning_codes jsonb` `{product_id: [codes]}`, `acknowledgements jsonb` `[{product_id, warning_codes, reason}]`, workbook `source_file_name` ≤255 and `source_file_sha256` 64 hex, `updated_at` trigger; re-approving an unapplied preview replaces it). Both RPC-only: RLS policy `USING (false)` and no API role has any privilege. New nullable columns: `cost_history.price_source`, `old_rate_per_acre`, `new_rate_per_acre`, `old_rate_unit`, `new_rate_unit` (a per-acre rate change now writes history); `pricing_change_set_rows.price_source`; `product_info_change_set_rows.change_reason`, `price_source`.

### Supplier Pricing Phase 1b — supplier evidence (database LIVE; admin-only)

`20260718225511_supplier_price_evidence_phase1b.sql` is live. It defines `vendor_aliases`, `legacy_vendor_resolution`, `product_supplier_links`, `supplier_price_imports`, `supplier_price_import_rows`, and append-only `supplier_price_observations`. The evidence workflow is manual only: a protected per-supplier `.xlsx` template is transcribed by a person, staged, reviewed, and approved into integer-cent observations. An optional source PDF is private audit evidence and is never parsed. Supplier comparisons use the human-approved directional `inventory_units_per_supplier_unit`; missing or non-equivalent conversions display `cannot compare` instead of a false best price. Since `20261105090000` a link may be vendor-only: `supplier_product_name` NULL means item details not yet known, and then SKU, unit, pack and conversion are NULL too (`product_supplier_links_vendor_only_shape`); one active confirmed vendor-only link per product and vendor.

The same live migration adds nullable Gate-0 provenance fields to `purchase_order_items`: `product_supplier_link_id`, `supplier_price_observation_id`, `inventory_units_per_supplier_unit_snapshot`, `cost_provenance`, and `cost_snapshot_at`. These are future costing-engine inputs only; Phase 1b does not populate them automatically or change the selected product cost/sell price. Live migration `20260718235717_stage_supplier_vendor_aliases_phase1b.sql` is the separate non-destructive data step mapping the approved `Van Deist` / `Van Diest` spellings to the active `Van Diest Supply` canonical vendor record, alongside the approved `The Andersons` aliases. It records reviewed aliases/resolutions without rewriting vendor, product, or purchase-order data.

### Supplier Pricing Phase 2 — governed Product cost basis (database LIVE; rollout flag off)

Live migration `20260722015019_supplier_cost_basis_phase2.sql` adds two RPC-only, RLS-enabled tables. `product_cost_basis` is the append-only selected-cost ledger with one active row per Product and explicit supplier-observation, received-PO-item, or manual provenance. `product_cost_basis_change_rows` binds that provenance plus the expected Product pricing version and active-basis identity to an existing Phase 1a preview, preventing both pricing drift and same-dollar concurrent-selection overwrite. The migration fills the PO conversion snapshot with `1` and persists the effective Product inventory-unit identity only when a PO line matches the Product inventory unit. Insert and first-receipt triggers derive only that safe same-unit fact; mismatched supplier/package units remain unresolved. Preview, apply, workspace, and history normalization reject stale unit evidence. Money remains bigint cents.

The live feature flag `app_settings.supplier_cost_basis_enabled` remains `false`. The migration baseline copied governed Product costs into history without changing Product cost, tier prices, or `cost_history`. While the global flag remains off, Phase 1a Product edits stay compatible and atomically append matching manual basis rows. The schema and RPCs are live through ledger high-water `20260722064814`; supplier/actual-purchase selection is enabled only for the exact ten Wells canary Products through the private allowlist.

Live migration `20260722064814_wells_cost_basis_rollout_gate.sql` (submitted as `20260722060644_wells_cost_basis_rollout_gate`) enables a Product-scoped canary without turning on the global flag. Its private `product_cost_basis_rollout` table contains only the ten reviewed Wells pilot Products and has RLS plus a deny-all policy with no direct browser-role grants. Supplier/actual-purchase selection is enabled for those ten Products through the allowlist; non-pilot Products retain Phase 1a quick edits. A later global flag enable remains a separate full-rollout decision. Live postflight confirmed the exact 10-row allowlist and helper answers, with Product money unchanged.

Release order is fail-closed: the migration requires the global flag to be exactly `false`, then enables only the ten locked and revalidated Wells Products through the private allowlist. Global enablement remains a separate owner-approved full-rollout action.

Live migration `20260722091359_supplier_pricing_workbook_v2_product_info.sql` completes the Phase 2 workbook fast-follow. `products.quoting_notes` supplies customer-facing quote-line/PDF guidance, `pricing_workbook_exports.format_version = 'crx-product-pricing-phase2-v2'` identifies the new fixed workbook contract, and each export row snapshots the six editable fields: suggested rate, per-acre rate/unit, use timing, internal notes, and quoting notes. Product name/category/SKU/package identity remain protected manifest fields. Private `product_info_change_set_rows` records approved before/after metadata beside the existing pricing change set without granting browser roles direct table access. Format-v1 exports are expired and rejected. Product information and pricing apply atomically through the governed RPC; information-only changes create no cost-history or cost-basis record.

### Supplier Pricing Phase 3 Stage A — return-policy foundation (database LIVE; dormant)

Submitted migration `20260722222743_product_families_return_policy_foundation` is live under Supabase ledger version `20260723193312`; the reconciled disk file is `20260723193312_product_families_return_policy_foundation.sql`. It adds the RLS-enabled, authenticated-select-only `product_families` table and four dormant Product metadata columns: `product_family_id`, `return_policy`, `packaging_variant`, and `is_full_tote_only`. All Products retain the compatibility defaults (`product_family_id NULL`, `return_policy='unknown'`, `packaging_variant NULL`, `is_full_tote_only=false`), so returns continue as before until a separately approved classification stage. The governed metadata setter, return-policy checks, and return lifecycle lock/validation triggers are live, but app roles cannot mutate Phase 3 metadata and the setter is not executable by `anon`, `authenticated`, or `service_role`. Postflight confirmed 604 Products unchanged, zero classifications and family rows, enabled Phase 3 triggers, and helper functions pinned to `search_path=public, pg_temp`; `supplier_cost_basis_enabled` remains `false`. **The "zero classifications" statement above is a Stage A postflight fact, not a standing one — see Stage C immediately below.**

### Supplier Pricing Phase 3 Stage C — owner-approved classification (APPLIED LIVE 2026-07-29)

Migration `20260729213733_supplier_pricing_phase3c_return_policy_classification.sql` is **applied live** (authored `20260729195901`, B7-renamed to the server-assigned ledger version; rename only, body unchanged). It is data-only — no DDL, no CHECK change, no function or grant change — and supplies the classification data that activates the already-live Stage B guard `assert_phase3_return_policy()`. Of 604 Products: 21 move to `return_policy='no_return'` (each states NO RETURN in its own product name and carries a supplier SKU ending in `NR`), 10 of those 21 also get `is_full_tote_only=true`, 2 move to `return_policy='returnable'` as explicit owner overrides, and the remaining 581 stay at `'unknown'` and are not touched. Rows are addressed by primary key rather than SKU because one supplier SKU is duplicated across two rows that receive opposite policies, and because keying on id keeps catalog names and SKUs out of version control. `product_family_id` and `packaging_variant` are deliberately left untouched — family grouping is parked.

The migration cannot call `set_product_phase3_metadata()` (that RPC requires `auth.uid()` plus a mandatory idempotency key, and a migration has no authenticated actor), so it reproduces the RPC's protocol step for step against the same helpers and in the same order: `lock_phase3_product_policy_products()` → verify expected prior state → `assert_phase3_product_metadata_change_safe()` → authorize → UPDATE → de-authorize. It is fail-closed and re-runnable: `PHASE3C_TARGET_DRIFT` if the reviewed 23 rows are not all present, `PHASE3C_UNEXPECTED_PRIOR_STATE` if any target was already classified by another path, and four `PHASE3C_POSTCHECK_FAILED` assertions on the end state including a catalog-wide check that no unreviewed product ends up `no_return`. Note that `is_full_tote_only` has no enforcement anywhere in the schema — it drives only a UI badge in `src/components/products/ProductOptionPresentation.tsx`.

Live postflight: catalog 604 Products → `no_return`=21, `returnable`=2, `unknown`=581, `not_applicable`=0, and `is_full_tote_only`=10 with all ten inside the `no_return` set. The Stage B guard is no longer dormant — `assert_phase3_return_policy()` raises `P0001 RETURN_POLICY_NO_RETURN` for a classified Product and returns cleanly for both `returnable` overrides and an untouched `unknown` Product.
- `rate_limit_log` - Rate limiting tracker (user_id, operation, created_at — accessed only by SECURITY DEFINER functions)
- `rate_limits` - Per-user sliding-window counter (user_id, action_name, window_start, request_count — accessed only by SECURITY DEFINER functions)

## Config
- `app_settings` - Key-value settings (setting_key, setting_value)
- `ingredient_map` - Brand to generic product mapping
- `unit_conversions` - Unit conversion factors (unit, factor_oz)

---

## RLS Policy Matrix

> ⚠️ **Hand-kept snapshot — `pg_policies` on live is the source of truth.** If you
> are debugging a silent RLS denial, believe live, not this table, and never
> "fix" reality to match a row here (re-adding a revoked permissive policy
> re-opens a closed hole).
>
> **Last full reconcile: 2026-08-19 UTC** (
> UTC runs one calendar day ahead here). All 79 rows were compared against
> live `pg_policies` (read-only), per command — 75 of them mechanically, and
> the 4 deny-all tables by reading their policy bodies instead, for the reason
> given below. 29 rows disagreed with live and were corrected from the live
> policy expressions: 12 shared with the matrix in
> `docs/workflows/RLS_SECURITY_GUIDE.md` (`cost_history`, `quote_items`,
> `quote_versions`, `inventory_holds`, `receiving_records`, `delivery_photos`,
> `commissions`, `payments`, `team_note_comments`, `notifications`, `returns`,
> `return_items`) and 17 appearing only here (`receiving_photos`,
> `team_note_attachments`, `blend_tickets`, `allocation_sets`,
> `order_line_allocations`, `invoice_line_allocations`, `prepay_credits`,
> `prepay_applications`, `blend_ticket_to_order_items`, `vendors`,
> `vendor_payments`, `ar_reminder_tracking`, `failed_notifications`,
> `invoice_shares`, `order_shares`, `rate_limit_log`, `field_crop_history`).
>
> Three further rows changed here for **notation only, with no change in
> access**: `idempotency_keys`, `product_cost_basis` and
> `product_cost_basis_change_rows` were each stating their deny-all shape one
> way in some commands and another way in the rest, and now state it
> consistently across all four. That is 32 rows from the presence pass — 29
> corrections plus 3 notation fixes. The role-wording pass described below
> then changed 12 rows, 7 of them *further* rows (the other 5 were already
> among the 32), and the hand-triage after it changed 31 rows, 22 of them new
> again. Re-measured by keying both matrices on table name and comparing all
> four command cells, this file's matrix carries **62 changed rows against
> `main` overall**, out of 79. Two earlier revisions of this banner were
> wrong: **39** counted only the presence and role-wording passes and stopped
> before the hand-triage, and **61** came from summing the per-pass figures
> 32 + 7 + 22 rather than re-running the comparison. That sum is one short of
> the measured total, so one changed row is not attributable to a named pass.
> **The 62 is the measurement and is what to trust**; the per-pass split is
> approximate bookkeeping. No row was *added or removed* by any pass:
> `main` and this revision carry the same 79 table rows, every one of them
> rewritten in place or left alone. One caveat, because an earlier revision of
> this banner rejected a review finding too broadly: on `main` a **blank line**
> sat between `field_crop_history` and `field_app_locations`, and a blank line
> terminates a Markdown table — so `main` *rendered* 77 rows and showed the last
> two as loose text. This revision removed it, so all 79 render. The reviewer who
> reported "77 → 79" was reading the rendered table and was right about that; the
> claim that two rows were newly *added* is what does not hold. It is the same
> defect this PR fixes in the guide's roles table.
>
> Two shapes to read carefully. A cell reading `-` **or** `RPC only` means the
> same thing: **no direct browser-role path**. That is true both when no
> policy exists and when a deny-all policy (`USING (false)` / `WITH CHECK
> (false)`) exists. `idempotency_keys` and the three `product_cost_basis*`
> tables are the deny-all kind — one `ALL` policy is present, and it grants
> nothing — so a mechanical presence-diff would have "corrected" them into
> appearing to grant access. They were excluded from the mechanical pass and
> checked by reading their policy bodies against live instead.
>
> **The same trap has a second form, and the presence-diff fell into it.** A
> policy row in `pg_policies` carries a `permissive` column, and a
> **RESTRICTIVE** policy never grants anything — it only subtracts from what
> permissive policies already allow. `rate_limit_log` carries exactly one
> permissive policy (`SELECT`, admin) plus one restrictive `FOR ALL`
> (`rate_limit_log_restrictive_admin_only`). A diff keyed on `cmd` alone
> read that restrictive row as four granted commands and "corrected" the row
> to `Admin` across all four; in fact no browser role can insert, update or
> delete. That is fixed above, and it is the only row affected: a live read on
> 2026-08-19 UTC confirms this is the **only** restrictive policy in the whole
> `public` schema.
>
> **Role wording — mechanically re-derived, then hand-verified.** Policy
> *presence* per command is what the original sweep compared. The role wording
> inside each cell was transcribed by hand. A later mechanical pass re-derived
> each cell's role set from live `USING`/`WITH CHECK` expressions and corrected
> every cell in both matrices that claimed **"All authenticated"** where live
> is role-gated, plus the `rate_limit_log` row above and the `blend_recipes`
> INSERT/UPDATE cells, where live is `is_admin() OR created_by = auth.uid()` —
> narrower than the `Admin / Sales Rep` those two cells had claimed. Every flag
> that pass left standing has since been read against live `pg_policies` by
> hand and either corrected or confirmed, so as of **2026-08-19 UTC** both the
> presence shape *and* the named roles are verified.
>
> **What the classifier cannot see, and how those were found.** It compares
> role *names*, so a cell that names the right roles but omits a condition
> live *also* enforces raises no flag at all — the roles match. Those were
> found by reading live expressions directly rather than from the flag list:
> `field_obstacles` INSERT (live also requires `created_by = auth.uid()`, so
> an admin cannot insert a row attributed to someone else), `vendors` and
> `vendor_bills` SELECT (live also requires `deleted_at IS NULL`, with a
> second policy handing admin the soft-deleted `vendors` rows),
> `invoice_shares` and `order_shares` SELECT (the parent invoice or order must
> also be un-deleted), and `team_notes` INSERT (live requires an active
> profile as well as ownership). All six are corrected in the matrix above.
> Only three of them — `field_obstacles` INSERT, `vendors` SELECT,
> `vendor_bills` SELECT — were *bare* role lists, which is all an automated
> bare-cell sweep can match on. The other three already named a qualifier
> alongside the roles, so no sweep flagged them; they were found by reading the
> neighbouring policies while fixing the first three.
>
> The classifier's flag count across both matrices, measured at each revision:
> **162** on `origin/main`, **89** measured at `7d5d5d80` (the presence pass
> itself is `a4b4e9ce`; nothing between them touched a role word), **61**
> after the role-wording pass (`21f29c4a`), **33** now. Read that as a *proxy*,
> not a defect count: correcting `rup_sales_records` SELECT from `Admin` to
> `Admin / Sales Rep` — live was `role = ANY (ARRAY['admin','sales_rep'])` then (admin only,
> `USING ((SELECT public.is_admin()))`, since `20261014220000`), so the fix was real — *raised* it by one, because the classifier matches
> helper-function names (`is_admin()`, `is_sales_rep()`, `is_applicator()`,
> `is_driver()`) and that policy inlines its role test as a scalar subquery.
>
> All **33** surviving flags are false positives of three kinds. (1) A policy
> that inlines a `profiles.role` test rather than calling `is_admin()` or
> `is_sales_rep()` reads as "no role named". The inlined form is
> `= 'admin'` on `ar_reminder_tracking`, `email_log`, `failed_notifications`,
> `team_note_attachments`, `vendor_bills`, `vendor_payments` and the
> soft-deleted-rows policy on `vendors`; it is
> `= ANY (ARRAY['admin','sales_rep'])` on `rup_sales_records` (until `20261014220000` made it
> `is_admin()`), `offline_action_receipts` and the main `vendors` SELECT policy. (2) A cell
> that names a role by *how the row is reached* rather than by a role check —
> the `Driver` cells on `deliveries`, `delivery_items`, `delivery_photos` and
> `delivery_remainders`, where live is `assigned_driver = auth.uid()`. (3) A
> cell that defers to another table's RLS — `invoice_items`, whose `EXISTS`
> carries exactly the `invoices_select` predicate and no auth test of its own.
> That third family has exactly one member: an earlier revision of this banner
> also listed `offline_action_receipts` there, but its `EXISTS` is over
> `profiles` with the role test inlined, which makes it family 1. The per-cell
> working is in the now-CLOSED entry in `docs/manual/KNOWN_ISSUES.md`.
>
> **"All authenticated"** in these matrices is shorthand for live
> `is_active_profile()`: any signed-in user whose `profiles.is_active` is true.
> A deactivated profile is authenticated but denied, so "all authenticated" is
> the looser of the two readings. **One** cell here newly reads it:
> `inventory_holds` SELECT, which read `Admin / Sales Rep` on `origin/main`.
> `team_note_attachments` and `team_note_comments` SELECT already read
> `All authenticated` there, so the term is not new to them.
>
> An earlier revision of this banner named all three and said they "used to
> render that identical live expression as *Any active profile*". **Both halves
> are withdrawn** — the second and third cells did not change at all, and the
> provenance is not this file's history: `git log -S"Any active profile" origin/main`
> returns nothing: the phrase never appeared in any committed version of either
> matrix. It existed only in banner prose on an intermediate commit of this
> branch (`76e755d2`), never in a matrix cell. On `origin/main` those three
> cells read `Admin / Sales Rep`, `All authenticated` and `All
> authenticated`. In a banner whose whole purpose is auditable provenance,
> presenting an intra-branch scratch state as file history was the wrong error
> to make.
>
> Counting the defined term itself: **17** cells in this file's matrix use it, of which 8 also
> appear in the `RLS_SECURITY_GUIDE.md` matrix — 25 cell instances across the
> two matrices, covering the same 17 table/command pairs. Every one was
> re-read on 2026-08-19 UTC and is governed by exactly one policy whose
> `USING` is `( SELECT is_active_profile() )`. That does not depend on the
> classifier and can be re-checked directly:
>
> ```sql
> select tablename, policyname, cmd, qual from pg_policies
>  where schemaname = 'public' and cmd = 'SELECT'
>    and qual like '%is_active_profile%';
> ```
>
> That query returns **27** rows live (read 2026-08-19 UTC), not 17. It finds
> every SELECT policy in `public` built on `is_active_profile()`; the 17 cells
> counted above are the subset whose tables this matrix carries. All 17 are in
> the result — the extra 10 are on tables the matrix does not list.

| Table | SELECT | INSERT | UPDATE | DELETE |
|-------|--------|--------|--------|--------|
| profiles | Own/Admin | Own/Admin | Own/Admin | - |
| products | All authenticated | Admin | Admin | Admin |
| cost_history | Admin | - (no INSERT policy) | - | - |
| product_cost_basis *(Phase 2 live)* | RPC only | RPC only | RPC only (close active row) | RPC only |
| product_cost_basis_change_rows *(Phase 2 live)* | RPC only | RPC only | RPC only | RPC only |
| product_cost_basis_rollout *(live Wells canary)* | RPC only | RPC only | RPC only | RPC only |
| customers | Admin / Sales Rep / Driver (recent delivery) / Applicator (recent job) / dispatched to a job location | Admin / Sales Rep (assigned to themselves) | Admin / Sales Rep (any customer). For a sales rep only (admins skip these checks), `customers_guard_rep_edit_20261013` refuses reassignment, a default commission split change unless they are the assigned rep, deactivating a customer with a posted or overdue invoice (`CUSTOMER_HAS_OPEN_INVOICES`), and a direct `prepay_balance_cents` change (`PREPAY_BALANCE_SERVER_ONLY`) | Admin |
| customer_addresses | All authenticated (pending `20270417180000`: Admin / Office / Sales Rep, plus, for an active account, the address of a non-deleted delivery assigned to it) | Admin / Sales Rep by policy, but `authenticated` holds no INSERT grant (`save_customer` writes addresses) | Admin / Sales Rep by policy, but no UPDATE grant either | Admin |
| quotes | Admin / Sales Rep | Admin / Sales Rep (own) | Admin / Sales Rep (own) | Admin |
| quote_sections | All authenticated | Admin / Sales Rep (quote owner) | Admin / Sales Rep (quote owner) | Admin / Sales Rep (quote owner) |
| quote_product_draws | Admin / Sales Rep | - (SECDEF RPCs only) | - (SECDEF RPCs only) | - (SECDEF RPCs only) |
| quote_items | Admin / Sales Rep | - (RPC only, since `20260812115236` dropped `qitems_insert`/`qitems_update`/`qitems_delete`) | - (RPC only) | - (RPC only) |
| quote_versions | Admin / Sales Rep | - for browser roles (`create_quote_version` RPC only, since `20260813080000`, ledger version `20260816174353`; `service_role` and `postgres` retain direct write grants and bypass RLS) | - (same scope) | - (same scope) |
| orders | Admin / Sales Rep | Admin / Sales Rep | Admin | Admin |
| order_items | Admin / Sales Rep | Admin / Sales Rep | Admin (sales reps edit order lines only through `update_order_items()`, never by direct UPDATE) | Admin |
| inventory | Admin / Sales Rep / Driver | Admin | Admin | Admin |
| inventory_transactions | Admin / Sales Rep | Admin / Sales Rep | - | - |
| inventory_holds | All authenticated | - (no write policy; SECDEF RPCs only) | - (no write policy) | - (no write policy) |
| purchase_orders | Admin / Sales Rep | Admin | Admin | Admin |
| purchase_order_items | Admin / Sales Rep | Admin | Admin | Admin |
| receiving_records | Admin / Sales Rep | Admin / Sales Rep | Admin | Admin |
| receiving_photos | Admin / Sales Rep | Admin / Sales Rep | Admin | Admin |
| deliveries | Admin / Sales Rep / Driver (assigned) | Admin / Sales Rep | Admin / Sales Rep / Driver (assigned, while in_progress or completed) | Admin |
| delivery_items | Admin / Sales Rep / Driver (assigned) | Admin / Sales Rep | Admin | Admin / Sales Rep |
| delivery_photos | Admin / Sales Rep / active Driver (assigned) | Admin / Sales Rep / active Driver (assigned) | Admin | Admin |
| delivery_remainders | Admin / Office / Sales Rep / Driver (assigned to the original delivery) | Admin (direct; since `20270426130000`, #3636, sales reps add and change remainders only through the delivery and follow-up functions) | Admin (direct; same) | Admin |
| delivery_external_billings | Admin / Sales Rep | - (migrations only) | - (migrations only) | - (migrations only) |
| commissions | Admin / Sales Rep (own recipient) | Admin | Admin | Admin |
| payments | Admin / Sales Rep | - (RPC only, since `20260714223000`) | - (RPC only) | - (RPC only) |
| team_notes | All authenticated | Own created_by (active profile) | Own created_by / Admin | Admin |
| team_note_attachments | All authenticated | Own uploaded_by | - (no UPDATE policy) | Own uploaded_by / Admin |
| team_note_comments | All authenticated | Own created_by | Own created_by / Admin | Own created_by / Admin |
| activity_feed | All authenticated | Own performed_by | - | - |
| notifications | Own user_id | Admin / Sales Rep / own user_id. Receiving damage notices use the receipt workflow. | Own user_id, `is_read` only | Admin |
| app_settings | All authenticated | Admin | Admin | - |
| blend_tickets | Admin / Sales Rep | - (no INSERT policy) | Admin / Sales Rep | - |
| ingredient_map | All authenticated | Admin | Admin | Admin |
| unit_conversions | All authenticated | Admin | Admin | - |
| invoices | Admin / Own created_by / Assigned salesman | Admin / Sales Rep | Admin | Admin |
| invoice_items | Any visible invoice (inherits `invoices` RLS) | Admin / Sales Rep | Admin | Admin |
| allocation_sets | Admin / Sales Rep | - (RPC-only; no API write grant, `20261022040000`) | - (RPC-only) | - (RPC-only) |
| order_line_allocations | Admin / Sales Rep | - (RPC-only; no API write grant, `20261022040000`) | - (RPC-only) | - (RPC-only) |
| invoice_line_allocations | Admin / Sales Rep | - (RPC-only; no API write grant, `20261022040000`) | - (RPC-only) | - (RPC-only) |
| prepay_credits | Admin / Sales Rep | Admin | Admin | Admin |
| prepay_applications | Admin / Sales Rep | Admin | - | - (no DELETE policy) |
| financial_audit_log | Admin | Admin / own actor_user_id | - | - |
| blend_recipes | Admin / Sales Rep / Applicator | Admin / own created_by | Admin / own created_by | Admin |
| blend_recipe_items | All authenticated | Admin / Recipe creator | Admin / Recipe creator | Admin / Recipe creator |
| blend_ticket_to_order_items | Admin / Sales Rep | - (no INSERT policy) | - | - (no DELETE policy) |
| blend_ticket_fields | Admin / Sales Rep | Admin / Sales Rep | Admin / Sales Rep | Admin / Sales Rep |
| warehouses | All authenticated | Admin | Admin | Admin |
| cycle_counts | Admin / Sales Rep | Admin | Admin | Admin |
| cycle_count_items | Admin / Sales Rep | Admin (count in progress) | Admin (count in progress) | Admin (count in progress) |
| fields | Admin / Sales Rep / Applicator | Admin / Sales Rep | Admin / Sales Rep | Admin |
| field_obstacles | Admin / Sales Rep / Applicator | Admin / Sales Rep (own created_by) | Admin / Sales Rep | Admin / Sales Rep |
| job_loader_worksheets | Job-visible (Admin / Sales Rep / assigned Applicator / dispatched) | Admin / Sales Rep (own created_by) | Admin / Sales Rep | Admin / Sales Rep |
| field_billing_defaults | Admin / Sales Rep / Applicator (`field_billing_defaults_crew` only after pending `20270314160000`) | Admin / Sales Rep | Admin / Sales Rep | Admin / Sales Rep |
| returns | Admin / Sales Rep / requester | - (RPC only, since `20260715203911`) | Admin / requester | Admin |
| return_items | Admin / Sales Rep / return requester | - (RPC only, since `20260715203911`) | - (RPC only) | - (RPC only) |
| applicator_licenses | All authenticated | Admin / Sales Rep | Admin / Sales Rep | Admin |
| rebate_programs | Admin / Sales Rep | Admin | Admin | Admin |
| rebate_claims | Admin / Sales Rep | RPC only (Admin / Sales Rep) | RPC only (Admin) | Admin |
| vendors | Admin / Sales Rep (not soft-deleted) / Admin (soft-deleted) | - (no write policy) | - (no write policy) | - (no write policy) |
| vendor_bills | Admin (not soft-deleted) | Admin | Admin | Admin |
| vendor_payments | Admin | Admin | - | Admin |
| rup_sales_records | Admin | Admin | - | - |
| email_log | Admin / Own created_by | Admin | - | - |
| ar_reminder_tracking | Admin | Admin | - | - |
| failed_notifications | Admin | Admin | Admin | Admin |
| invoice_shares | Admin / invoice creator / salesman (invoice not soft-deleted) | Admin / Sales Rep | Admin | Admin |
| order_shares | Admin / order salesman (order not soft-deleted) | Admin / Sales Rep | Admin / Sales Rep | Admin / Sales Rep |
| idempotency_keys | - (policy exists but is `USING (false)`; SECURITY DEFINER only) | - (same) | - (same) | - (same) |
| offline_action_receipts | Owner / Admin / Sales Rep (app reads via a sanitized RPC) | - (SECURITY DEFINER RPC only) | - (SECURITY DEFINER RPC only) | - |
| rate_limit_log | Admin | - (restrictive only) | - (restrictive only) | - (restrictive only) |
| note_tags | All authenticated | Own created_by | Own created_by | Own created_by |
| team_note_tags | Any visible team note (inherits `team_notes` RLS) | Note creator / Admin | - | Note creator / Admin |
| note_activity_log | All authenticated | Own user_id | - | - |
| field_crop_history | Admin / Sales Rep / Applicator | Admin / Sales Rep | Admin / Sales Rep | Admin |
| field_app_locations | Admin / Sales Rep / Applicator | Admin / Sales Rep | Admin / Sales Rep | Admin / Sales Rep |
| field_app_location_shares | Admin / Sales Rep / Applicator | Admin / Sales Rep | Admin / Sales Rep | Admin / Sales Rep |

## Field Application Workflow V2 / Phase 1 (2026-04-29)
- `field_app_locations` - Links fields to invoices or jobs (id uuid PK, invoice_id, job_id, **invoice_group_id**, field_id, map_number, total_acres, planted_acres, applied_acres, crop_type, wind_direction, sort_order). **Phase 1:** added `invoice_group_id` and updated CHECK to allow `invoice_id IS NOT NULL OR job_id IS NOT NULL OR invoice_group_id IS NOT NULL`. For multi-customer grouped invoices, locations live at the group level; single-customer invoices keep `invoice_id`. RLS: SELECT admin / sales rep / applicator; INSERT, UPDATE and DELETE admin / sales rep — see the matrix above.
- `field_app_location_shares` - Per-location customer billing splits (id uuid PK, location_id FK, customer_id FK, split_pct numeric, acres numeric, amount_cents bigint). **Phase 1:** carries the TRUE per-customer split for each field — even for grouped invoices, each field has one row per customer with their actual `split_pct`. Canonical audit source for "what fields contributed to which customer's invoice." RLS: SELECT admin / sales rep / applicator; INSERT, UPDATE and DELETE admin / sales rep — see the matrix above.

> **Note (Phase 1):** `invoice_shares` is still populated for every invoice (one 100% row per child invoice with `price_per_acre_cents`/`pricing_note` propagated when grower-share mode applies) for PDF/statement compatibility, but it is NOT the AR keying surface — AR is keyed off `invoices.customer_id` directly. For per-field per-customer audit, use `field_app_location_shares`.
