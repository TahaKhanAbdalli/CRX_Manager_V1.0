# Quote to Delivery Pipeline

Complete reference for the business pipeline from quoting a customer through delivery and payment.

---

## Pipeline Overview

```
Quote (draft) -> Send -> [Accept, optional] -> Convert to Order -> Create Delivery -> Confirm -> Complete -> Invoice -> Payment
```

A separate Accept step is optional: `convert_quote_to_order()` converts a `sent`, `revised` or `accepted` quote and marks it `accepted` itself.

There is also a **Quick Delivery** shortcut that creates an order + delivery + draft invoice in one atomic step (skips the quote entirely).

---

## Stage 1: Quote

### Tables involved
- `quotes` — header (quote_number, customer_id, status, tier, totals, is_planned, expires_at)
- `quote_sections` — sections within a quote (section_name, sort_order)
- `quote_items` — line items (product_id, section_id, pricing, rates, acres, totals)
- `quote_versions` — frozen snapshots of sent quotes (version_number, snapshot_data jsonb)

### Source files
- `src/pages/Quotes.tsx` — quote list with status filters
- `src/pages/QuoteBuilder.tsx` — multi-line quote editor (both `/quotes/new` and `/quotes/:id`)

### Status transitions
Allowed values: `draft`, `sent`, `revised`, `accepted`, `declined`, `expired`, `cancelled`, `closed_by_application`, `closed_short`.

The database trigger `_enforce_quote_status_transition()` is authoritative. Without an explicit admin override, anything not listed raises `Invalid quote status transition`:

| From | To |
| --- | --- |
| `draft` | `sent`, `cancelled` |
| `sent` | `revised`, `accepted`, `declined`, `expired`, `cancelled`, `closed_by_application`, `closed_short` |
| `revised` | `sent`, `accepted`, `declined`, `expired`, `cancelled`, `closed_by_application`, `closed_short` |
| `accepted` | `sent` |
| `declined`, `expired`, `cancelled`, `closed_by_application`, `closed_short` | terminal — no outgoing edge |

Qualifications, all enforced in that same trigger:

- A new quote inserted by a signed-in user (`anon` or `authenticated`) must start as `draft` (`QUOTE_SEND_REQUIRED`); `save_quote` already refuses a new non-draft quote. A quote inserted past draft by any other caller must have a `quote_versions` row by commit (deferred constraint trigger `enforce_quote_insert_version`).
- A no-op update (`OLD.status = NEW.status`) is always allowed.
- A quote moves to `sent` or `revised`, from any status, only when a `quote_versions` row exists for it (`QUOTE_SEND_REQUIRED`). This is checked before the admin override, so the admin Reopen cannot mark a never-sent quote sent. The send records its version before it sets the status (20261105160000).
- `_is_admin_override()` returns before both the edge table and the `closed_short` active-job condition, so an explicit admin override bypasses both.
- `closed_short` has an additional safety condition: it is refused with `BOOKING_HAS_ACTIVE_JOBS` while any non-deleted job on the quote is `scheduled` or `in_progress`.

The current `save_quote()` wrapper delegates to `_save_quote_below_cost_impl_20260810`, which carries a
deliberate strict *subset* of the trigger's transition map (`draft→sent`;
`sent→revised/accepted/declined/expired`; `revised→sent/accepted/declined/expired`). An invalid edge
therefore fails earlier and with a clearer error, while the trigger remains authoritative. Migration
`20260812115236_quote_items_cost_at_quote_snapshot.sql` defines that implementation, and
`20260812115237_enforce_below_cost_admin_approval.sql` renames it and creates the current wrapper.

- **draft**: Initial state. Can be edited freely.
- **sent**: Quote was sent to the customer. A `quote_versions` snapshot is created.
- **closed_by_application**: Terminal planned quote fulfilled through application jobs rather than converted to a chemical-sale order.
- **closed_short**: Terminal partially drawn booking closed without fulfilling the remaining quantity.
- **revised**: Edits were made after sending. New version snapshot created on next send.
- **accepted**: Customer accepted, or the quote was converted to an order (conversion sets this status). Entering `accepted` releases any inventory holds the quote had.
- **declined**: Customer said no.
- **expired**: Past the `expires_at` date.
- **cancelled**: Quote was cancelled before fulfillment. It is terminal and reachable from `draft`, `sent`, and `revised`.

On screen (Mason, 2026-11-24): a `sent` quote is an open booking and every status display reads **Booked** (`quoteStatusLabel`); the stored value stays `sent`. Every way to make an order from a booking is worded **Draw from booking**: the quote's green button opens "Whole booking" (`convert_quote_to_order`) and "Choose amounts…" (`draw_down_quote`, the draw window titled "Draw from booking"); the Quotes list row action is "Draw whole booking"; New Order's open-booking notice offers "Draw from booking Q-…"; a clean draft's one-step "Book and draw all" sends it and draws the whole booking.

### Key RPC
- `save_quote()` — atomic save of header + sections + items in one transaction
- `duplicate_quote()` — clones a quote for reuse

Quote sections and quote items are RPC-owned: browser roles may read them but must not write them directly. `save_quote()` locks the parent quote and replaces its child collection in the same transaction, so its row-version check covers both header and line edits.

### Rules
- Reselecting the current product leaves its line as entered, including a cleared rate unit, manual price and blank note. On rate-based lines with a positive rate, Quote Builder requires a unit before saving. A different product starts from its own catalog rate and unit. A hand-typed quantity does not carry over to a different product: the line works its quantity out from the new rate and its acres, and Save asks for any missing rate, unit or acres (Mason, 2026-12-12; #3563).
- Tier pricing: customers have assigned tier (1-3). Quote inherits the customer's tier but can be overridden per item. A tier or customer change re-prices tier-priced lines and keeps manual prices.
- **Sent-price lock (migration `20261027040000`; Mason, 2026-10-13/14).** A draft that was never sent follows today's tier price on every save. Once a quote has a sent version (`quote_versions`), `save_quote` keeps the price of each line the save names by its saved id (same product); only a manual price (`price_override`) or the line's `use_todays_price` flag changes it, and a new line (or one matched only by product) takes today's price. The save reply's `item_prices` tells the screen the stored price. The version last sent is the price authority: `_assert_quote_prices_as_sent` refuses Convert, Partial Order (`draw_down_quote`), Schedule Job (`create_job_from_quote_section`) and the change of status into `accepted` with `QUOTE_RESEND_REQUIRED` when the customer changed or a line is not a sent line (same id and product) at its sent price. A quantity-, rate-, acre- or note-only revision converts at the sent prices without a re-send. From `20261029120000` (Mason, 2026-10-27), a changed price on a line the customer was sent also needs no re-send: `save_quote` records each change in `quote_price_changes` (old and new price in cents, who and when) and a higher price needs the line's `grower_confirmed` flag (the screen's "Grower agreed" tick), otherwise `QUOTE_PRICE_RAISE_NEEDS_GROWER_CONFIRMATION`; the price check accepts a line at its latest price recorded since the last send (`20261101100000`), and a price above the sent price only with a "Grower agreed" tick since that send, at that price or higher. From `20261104130000` (Mason, 2026-10-30), any active sales rep may make these price changes on another rep's sent or revised booking (Revise Quote, then change prices on existing lines), under the same rules; the record names the rep who saved. Anything else that rep's save would change is refused with `QUOTE_PRICE_ONLY_FOR_OTHER_REPS`, and another rep's draft or closed quote stays `NOT_QUOTE_OWNER`. Rewind (`restore_quote_version`) restores the chosen version's customer, tier and lines (under their own ids, with their manual prices), and each section's field when it still belongs to that customer. Convert skips the check only where it returns an existing order (an accepted quote with an order, or a drawn booking); a quote reopened after its order was cancelled is checked again. Editing a sent quote keeps its expiry; every send sets it to the Chicago business date plus `valid_days` (from `20261029100000`, once applied: to the date the rep picked in Expires, else Sept 30 of the season the send falls in (Expires defaults to season end; "Pick a date" starts at today plus the Settings "Quotes valid for" days, never past season end); a part-drawn booking past its date stays open and alerts its rep once). An expired quote is renewed with Duplicate (a new draft at today's prices). If cost rises above a locked price, Convert keeps the price and the `order_items` below-cost trigger requires an admin's approval with a reason. The blend-ticket and field-application invoice paths still read the current quote price (KNOWN_ISSUES KI-81).
- `is_planned` flag: when true, inventory holds reserve stock while the quote is `draft`, `sent` or `revised`. They are released when the quote is accepted (including by conversion), declined, expired, cancelled or closed, or when `is_planned` is switched off.
- Commission splits stored as JSONB: `{ splits: [{ recipient, recipient_user_id, percentage }] }` — the immutable `recipient_user_id` (profile UUID), not the display name, routes the money (since `20260722174029`).
- Always call `logActivity()` after send/accept/decline events.
- **Last charged** (To-Do 0.3, `20261027060000`): the quote screen's "Last Charged" card shows admins and sales reps the last price charged to this customer for each product on the quote, with tier and date, from `get_last_charged_prices`. A charge is a posted, paid or overdue invoice line, or a priced confirmed or delivered order line not yet on such an invoice; quotes never count, and neither do invoices made from a spray job (they store each chemical's line total, not a per-unit price). Reference only: it never changes a quote price, and it is hidden in Customer View and absent from the PDF. Every new order and invoice line records the tier it was sold at (`price_tier_at_sale`); older lines show "Tier unknown".

### What can go wrong
- Forgetting to create a `quote_versions` snapshot before sending
- Changing product prices after a quote was sent (the sent version is the price authority; a revision that changes a price must be sent again before it is billed)
- Commission splits that don't add up to 100%

---

## Stage 2: Order

### Tables involved
- `orders` — header (order_number, status, totals, order_date). NOTE: `total_paid` and `balance_due` were DROPPED — accounts receivable is derived from `invoices.balance_cents`, the single source of truth (verified live 2026-07-16).
- `order_items` — line items (quantity_delivered, quantity_remaining)
- `commissions` — per-order per-recipient (split_percentage, commission_amount, status, paid_date)

### Source files
- `src/pages/Orders.tsx` — order list
- `src/pages/OrderDetail.tsx` — order detail with status transitions
- `src/pages/NewOrder.tsx` — direct order creation (bypasses quote)
- Rule (#2826): one New Order draft is one sale. After a create gets no answer, Create Order is disabled and "Finish previous order" resends the same saved request and key; edits go to a new draft, never into a second sale.

### Status values
`confirmed`, `partially_fulfilled`, `fulfilled`, `cancelled`, `voided` — a list of allowed values, not a transition chain.
- **confirmed**: Order is active and ready for delivery.
- **partially_fulfilled**: Some items have been delivered (quantity_remaining > 0 for some items).
- **fulfilled**: All items delivered (quantity_remaining = 0 for all items).
- **cancelled**: Order was cancelled.

### Key RPCs
- `convert_quote_to_order()` — creates order + order_items + commissions from a `sent`, `revised` or `accepted` quote and sets the quote to `accepted`. Any active admin or sales rep can convert any booking, not only the rep who created it (Mason, 2026-10-27, as for Partial Order); the order and its commissions take the booking's commission split, so the commission stays with the booking's rep. Any other status is refused (`BOOKING_CLOSED`), as is a partly drawn booking (`BOOKING_PARTIALLY_DRAWN`) or a line without a positive quote-time cost (`COST_BASIS_REQUIRED`)
- `draw_down_quote()` — Partial Order: draws part of a booking into a new order (`booking_draw`). From `20261029110000` (once applied), a line may go over what is left when it carries `extra_price` (`today` | `booked`; the screen defaults to today): the booking part draws what is left, and the extra is written to its own ordinary order (no `quote_id`, notes name the booking) at that price with today's cost. The booking ledger never exceeds what was booked. Without `extra_price` an over-draw is refused with `BOOKING_OVERDRAWN` as before. From `20261106110000`, a draw quantity has at most 2 decimal places, like the booked quantity it draws from (`BOOKING_QUANTITY_PRECISION`), so what is left is always drawable and the booking can close.
- `create_direct_order()` — creates an order without a quote
- `cancel_order()` — cancels order and releases its prebooked stock (the undelivered remainder, recorded as `released` ledger rows)
- `update_order_items()` — modify order items (admin or sales rep)

### Rules
- Accounts receivable is tracked on `invoices` (`invoices.balance_cents`, GENERATED), NOT on the order. The order header has no `total_paid`/`balance_due` — those columns were dropped.
- Commission records are created automatically during order creation.
- Money must remain exact whole cents — follow "Money Handling" in `docs/workflows/SAFE_DEVELOPMENT_RULES.md`. Parse decimal input exactly instead of multiplying a binary float.
- Always use `checkMutationResult()` after writes.
- Always send the idempotency key from `useIdempotencyKey()` (`src/hooks/useIdempotencyKey.ts`) for order creation to prevent double-submissions. The key is stable across re-renders and retries only while the hook instance is mounted; after an unmount/remount, use durable intent restoration or authoritative reconciliation. ESLint (`local-rules/idempotency-key-from-hook`) rejects a fresh `generateIdempotencyKey()` call at the RPC call site, because a retry would send a different key.

### What can go wrong
- Trying to convert a `draft`, `declined`, `expired`, `cancelled` or closed quote (the RPC refuses it with `BOOKING_CLOSED`; only a `sent`, `revised` or `accepted` quote converts, so a draft must be sent first and a terminal quote cannot be converted)
- Forgetting that order items have `quantity_remaining` which drives delivery fulfillment
- Modifying an order after deliveries have already been made

---

## Stage 3: Delivery

### Tables involved
- `deliveries` — header (delivery_number, order_id, assigned_driver, scheduled_date, status, signature_url, priority, delivery_window_start, delivery_window_end, is_quick_delivery)
- `delivery_items` — items on delivery (order_item_id, product_id, quantity)
- `delivery_photos` — driver-uploaded photos (storage_path, image_url)
- `delivery_remainders` — partial delivery leftovers (quantity_remaining, status)

### Source files
- `src/pages/Deliveries.tsx` — delivery list + driver dashboard + batch actions
- `src/pages/NewDelivery.tsx` — create delivery from an order
- `src/pages/DeliveryDetail.tsx` — full lifecycle: confirm, edit, cancel, photos, issues
- `src/pages/DeliveryRemainders.tsx` — pending remainders across all customers

### Status values
`scheduled`, `in_progress`, `completed`, `cancelled`, `voided` — a list of allowed values, not a transition chain (the real edges are described below).
- **scheduled**: Delivery is planned, driver assigned.
- **in_progress**: Driver has confirmed/started delivery (`confirm_delivery()` RPC).
- **completed**: Delivery finished (`complete_delivery()` RPC). Inventory deducted, order updated.
- **cancelled**: Delivery was cancelled (`cancel_delivery()` or `batch_cancel_deliveries()`).
- **voided**: Completed delivery reversed by admin (`void_delivery()` RPC). Inventory restored.
  - A posted, paid or overdue invoice blocks `void_delivery()`. **Fix Delivery** (`preview_fix_delivery()` then `fix_delivery()`, admin only, one screen with a typed confirmation) voids or cancels the delivery's own unpaid invoice and voids the delivery in one transaction, keeps the order's pending commission (a new pending copy replaces the one the invoice void cancels), then opens New Delivery for the same order. It refuses an applied payment, a split-group or whole-order invoice, a closed month, a return, outside billing, or a commission already in a payout.
  - **Return Product** on a completed delivery opens Returns with the customer and order already picked (`/returns?customer=&order=`).

### Two-step delivery flow (CRITICAL)
1. **`confirm_delivery()`** — transitions scheduled -> in_progress. It does not check stock: the low-stock warning is the shortage badge on the Deliveries page, and `complete_delivery()` warns rather than blocks.
2. **`complete_delivery()`** — transitions in_progress -> completed. This is where the real work happens:
   - Deducts inventory (creates `inventory_transactions` of type 'delivered')
   - Updates `order_items.quantity_delivered` and `quantity_remaining`
   - May update order status to `partially_fulfilled` or `fulfilled`
   - Creates `delivery_remainders` rows for any partial deliveries

You **CANNOT** skip from scheduled directly to completed. The in_progress step is mandatory.

### Key RPCs
- `confirm_delivery()` — scheduled -> in_progress
- `complete_delivery()` — in_progress -> completed (requires in_progress status)
- `edit_delivery()` — logistics (date, driver, notes) always; items editable only when status = 'scheduled'
- `cancel_delivery()`, `batch_cancel_deliveries()` — cancel one or many
- `reassign_delivery()` — change the assigned driver
- `create_followup_delivery()` — create a new delivery for remainder items
- `get_customer_delivery_remainders()` — list pending remainders for a customer
- `create_quick_delivery()` — atomic: creates order + delivery + draft invoice in one transaction

### Rules
- Delivery items are editable while status = 'scheduled' (add, remove, adjust quantities from the parent order).
- Once delivery is in_progress or beyond, items are LOCKED — only logistics (date, driver, notes, priority) can be edited.
- Removed items remain on the order's `quantity_remaining` for future deliveries.
- Drivers can upload up to 10 photos per delivery (compressed client-side).
- Drivers can report issues (issue_type + issue_notes fields).
- Quick deliveries have `is_quick_delivery = true` flag and skip the quote/order flow.
- Always call `logActivity()` on status transitions.
- Always send a `useIdempotencyKey()` key for `complete_delivery()`. The key is stable across re-renders and retries only while the hook instance is mounted; after an unmount/remount, use durable intent restoration or authoritative reconciliation.

### What can go wrong
- Trying to complete a delivery that's still in "scheduled" status
- Editing delivery items after delivery has started (items are locked once in_progress)
- Completing a delivery when inventory is insufficient (the RPC warns but proceeds)
- Forgetting to handle delivery remainders after a partial delivery

---

## Stage 4: Invoice

### Tables involved
- `invoices` — header (invoice_number, order_id, customer_id, status, balance_cents bigint, due_date)
- `invoice_items` — line items (quantity, unit_price_cents, extended_cents). NOTE: the line-total column is `extended_cents`, not `line_total_cents` (verified live 2026-07-16).
- `financial_audit_log` — immutable audit trail for all financial changes

### Source files
- `src/pages/Invoices.tsx` — invoice list (Drafts / Posted / By Customer / All Invoices tabs, as on Field Invoices), tick-and-post, batch print, batch void
- `src/pages/InvoiceDetail.tsx` — post/unpost, print PDF, write-off

### Status values
`draft`, `unposted`, `posted`, `paid`, `overdue`, `voided`, `cancelled` — a list of allowed values, not a transition chain.
- **draft**: Created from order or quick delivery. Can be edited.
- **posted**: Locked. Starts AR aging. Amounts cannot be changed.
- **paid**: Fully paid (balance_cents = 0).
- **overdue**: Past due date and unpaid.
- **voided**: Cancelled. Reverses AR impact.

### Rules
- All money is bigint cents: `balance_cents`, `unit_price_cents`, `extended_cents`.
- Posted invoices are LOCKED — no editing amounts.
- All changes to invoices are logged in `financial_audit_log` (immutable, append-only).
- Quick deliveries auto-create a draft invoice.
- Invoice PDFs: 3 layouts via `src/lib/invoicePdf.ts`.

---

## Stage 5: Payment

### Tables involved
- `payments` — payment records (order_id, amount, payment_method, reference_number)
- `allocation_sets` — payment-to-invoice groupings
- `order_line_allocations` — payment portions applied to order items
- `invoice_line_allocations` — payment portions applied to invoice items
- `prepay_credits` — prepayment credits (original_amount_cents, balance_cents)
- `prepay_applications` — prepay credit applications to invoices

### Source files
- `src/pages/PaymentAllocation.tsx` — unified payment entry (route: `/payments`)

### Rules
- Payments are allocated to invoices via `allocate_payment` RPC. AR is tracked on invoices (single source of truth).
- Payment allocation links specific payment amounts to specific invoice line items.
- Prepay credits are applied one invoice at a time with `apply_prepay_to_invoice`. Bulk auto-apply (`apply_remaining_prepayments`, `batch_apply_all_prepayments`) is disabled and raises `PREPAY_BULK_APPLY_DISABLED` (migration `20260620200000`).
- All payment activity is logged in `financial_audit_log`.
- Use a `useIdempotencyKey()` key for payment creation. The key is stable across re-renders and retries only while the hook instance is mounted; after an unmount/remount, use durable intent restoration or authoritative reconciliation.

---

## Quick Delivery (Shortcut Path)

Skips the entire quote flow. One atomic operation:

1. User opens Quick Delivery modal (from Deliveries page or driver dashboard)
2. Search/select customer
3. Add products with quantities
4. Optionally assign driver, set date, add notes
5. Submit -> `create_quick_delivery()` RPC creates:
   - Order (status: confirmed)
   - Delivery (status: scheduled)
   - Draft invoice
6. Sales rep reviews and posts the draft invoice

### Source: `create_quick_delivery()` RPC

---

## Downstream Impact Map

If you change one stage, check everything downstream:

| Change | Must also check |
|--------|----------------|
| Quote pricing | Order totals, invoice amounts, commission calculations |
| Order items | Delivery items (locked), invoice items, quantity_remaining |
| Delivery completion | Inventory levels, order fulfillment status, delivery remainders |
| Invoice posting | AR aging, payment allocation, finance charges |
| Payment recording | invoice balance_cents (AR — the order has no balance_due), prepay credits |

---

## Safety Checklist for Pipeline Changes

- [ ] Read the RPC source code before modifying any step
- [ ] Use `checkMutationResult()` after every write
- [ ] Use a `useIdempotencyKey()` key (never a fresh `generateIdempotencyKey()` at the call site) for order creation, delivery completion and payment recording; treat it as instance-scoped unless the flow restores it from durable intent storage
- [ ] Call `logActivity()` for status transitions
- [ ] Test with all 4 app roles: admin, sales_rep, driver, applicator
- [ ] Verify inventory levels after delivery completion
- [ ] Verify order status updates after delivery completion
- [ ] Check that delivery remainders are created for partial deliveries

---

## Invoices Made From Scratch (Goal 3, `20261021050000`)

An invoice with no order and no delivery behind it (a `misc_charge` from the New Invoice page, or any `chemical_sale` without an order or delivery) carries **charge lines only**: staff pick a type (freight, application fee, service, other), then add a description and a dollar amount, with no product, cost or tax (Mason, 2026-10-14 decision 6e and 2026-10-15). Product is sold through an order and a delivery; a counter sale uses a quick delivery. A new invoice on the New Invoice page always opens as a locked Misc Charge, because `save_invoice` refuses a new Chemical Sale without an order. PostgreSQL refuses a product line on such an invoice on every write path and at posting (`FROM_SCRATCH_INVOICE_PRODUCT_LINE_REFUSED`). Field-application invoices (below) and return credit memos are not covered and keep their product lines.

## Field Application Workflow (Phase 1, 2026-04-29)

Field application invoices are a parallel branch — they don't go through the quote → order → delivery pipeline. There are three entry points:

1. **Direct field app invoice** — `/invoices/field-app/new` calls `save_field_app_invoice()` (`save_field_app_split_invoice()` for split billing)
2. **Blend ticket** — once approved, `create_invoice_from_blend_ticket()` produces invoice(s)
3. **Job transfer** — `transfer_job_to_invoice()` bills a completed job

None of them sets `order_id`, and the database enforces that: the `invoices_field_application_has_no_order` CHECK refuses an order-backed field invoice from any writer, and `create_invoice_from_order` accepts only `chemical_sale` or `misc_charge` (CRX-LIFE-001, `20261006200000`).

### Multi-customer fields → grouped split invoices

When the selected fields have `field_billing_defaults` rows for multiple customers, both entry-point RPCs produce **one invoice per customer**, all sharing an `invoice_group_id`:

```
2 customers × shared field
  → derive_customer_shares_from_fields() returns per-(field × customer) detail
  → save_field_app_invoice() inserts:
      • invoices.id × N (one per customer, shared invoice_group_id)
      • field_app_locations × M (keyed at group level when N > 1)
      • field_app_location_shares × (M × N) — TRUE per-customer split
      • invoice_shares × N (one 100% row per child invoice — PDF compat)
  → returns { invoice_ids: [...], invoice_group_id }
```

AR is keyed off `invoices.customer_id` directly. Each child invoice has its own `balance_cents`, statement, finance charges, etc. — no AR consumer changes were needed.

### Pricing modes (Mode A vs Mode B)

For each (customer × field) pair, the RPC chooses ONE of:

- **Mode A — Grower share** (when `field_billing_defaults.price_override_cents IS NOT NULL`):
  - One $/ac line per overridden field (`price × share_acres`)
  - Per-product chemical lines at $0 (informational, scaled to that customer's share of acres)
  - **No** application service fee — override is all-inclusive
  - `invoice_items.price_source = 'manual'`

- **Mode B — Line-item billing** (no override):
  - Per-product chemical lines priced at: `manual_override > quoted (quote_sections.field_id linkage) > customer.assigned_tier × product.tierN_price` (an empty tier 2 or tier 3 price falls back to the tier 1 price, and an empty tier 1 price to 0)
  - Application service fee from `customer_application_rates` override → `application_services.default_rate_per_acre_cents`
  - `invoice_items.price_source` ∈ `{'manual', 'quoted', 'tier'}`

A single customer can be in BOTH modes simultaneously if some of their fields have overrides and others don't — the chemical-quantity loop tracks `qty_a` (override fields) and `qty_b` (non-override fields) separately.

### Posted edit/post lock

`save_field_app_invoice` raises if **any** member of the invoice group is not in `draft`/`unposted`. Edits are wipe-and-rebuild for safety. Frontend mirrors this with `canEdit` covering siblings.

### Atomic group posting

`post_invoice_group(p_invoice_group_id, p_performed_by, p_idempotency_key)` posts every invoice in a group in one transaction. Pre-flight checks period-open and status for all siblings; any failure rolls back the whole group. The frontend `InvoiceDetail` Post button auto-routes through this RPC when `invoice.invoice_group_id` is set.

### Pricing preview

`preview_field_app_invoice_split(p_locations, p_chemicals, p_application_service_id)` returns the same per-customer breakdown without writing. Backs the "Preview" button on the field app invoice page so the user can verify amounts before saving.

### Source files
- `src/pages/FieldApplicationInvoice.tsx` — multi-tab editor, sibling banner, Preview/Post buttons
- `src/pages/BlendTicketDetail.tsx` — Create Invoice button, accepts `{invoice_ids, invoice_group_id}` shape
- `src/components/field-app/CustomerSharesTable.tsx` — preview-aware customer breakdown
- `src/components/field-app/FieldAppChemicalEntry.tsx` — tier-aware preview pricing, manual override toggle
- `src/components/field-app/ApplicationServicePicker.tsx` — service dropdown driving fee calculation
- `src/pages/InvoiceDetail.tsx` — group-aware Post button (routes through `post_invoice_group` for grouped invoices)

### Safety checklist for field-app changes
- [ ] `derive_customer_shares_from_fields` falls back to `fields.customer_id` at 100% when no `field_billing_defaults` rows exist
- [ ] Both RPCs return `{ invoice_ids: string[]; invoice_group_id: string | null }` shape
- [ ] `field_app_location_shares` carries the TRUE per-customer split (not 100% to invoice's own customer)
- [ ] `invoice_shares` populated for every invoice (one 100% row per child) — PDF/statement compat
- [ ] Posted-status check covers the whole group, not just the invoice being edited
- [ ] All RPCs verified to have exactly one overload via `DO $$` block at end of migration

### Product retirement (WP-PM-3 local candidate)

An admin previews and confirms turning a product off. Open confirmed or partially fulfilled orders and open purchase orders block it. A fulfilled order blocks it when completed, internally billed delivery quantity for that product exceeds non-voided, non-credit invoice quantity for the same order and product; linked and unlinked invoice lines count together. A historical delivered line without a completed delivery item is treated as unknown and blocks. A Cancel Remaining line with no delivered quantity does not block.

Draft, sent and revised quotes always warn, including partly drawn bookings. An accepted quote warns when it has no live order. Voided or cancelled orders are not live conversions. Quote templates, scheduled jobs, crop programs and stock also warn.

New sales through direct orders, quote conversion, draw-down, rollover, duplicate_quote, create_quote_from_template and restore_quote_version refuse an inactive product. Existing order and PO lines can be edited in place if ordered quantity does not increase. An inactive order line cannot regain positive remaining quantity from zero or NULL, even if its order stays partially fulfilled. A delivery cancel or void that would do so fails as one transaction. Lines already carrying positive remaining quantity can still decrease. Purchase-order receipt reversal remains possible as a stock correction.
