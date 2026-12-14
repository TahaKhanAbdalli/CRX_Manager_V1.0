# Split stock follow-ups (#2998): behavior contract

Read at `origin/staging` 0cb805edc9. Builds on `docs/plans/2026-12-01-split-stock-real-products-CONTRACT.md`
(unchanged: who may split, locks, replay by key, strict reversal block).

## Facts

- `20270416060000_product_stock_split.sql` and `20270416120000_product_stock_split_products_page.sql` are on
  `staging` and in release PR #3314; neither is applied live (read-only `schema_migrations` query, 2026-12-09).
  Both are applied on staging, so they are not edited; changes go in a new migration.
- `_product_stock_split_preview` (newest body: 20270416060000) returns admin-only `source_cost_cents`,
  `target_cost_cents`, `value_change_cents` as JSON numbers; `value_change_cents = round(qty * (t_cost - s_cost) * 100)`.
- Inventory Value (`src/lib/inventoryValue.ts`, `InventoryPage.tsx:1238`) values each stock row as
  `round(quantity * current_cost * 100)` only when quantity > 0 and cost > 0; below-zero rows and rows with no cost are left out.
- `product_stock_splits_select` allows any admin or Office; the split RPCs also refuse a non-admin whose Products page
  is off (`20270416120000`). `caller_page_allowed(p_page)` (20270417091500) is the shared Page Access check for policies,
  but only knows `reports`, `sales-reports`, `inventory`, `customers`; an unknown key fails closed.
- Inventory page roles: admin, sales_rep (`src/appPages.tsx:296`). Office sees the Product stock card
  (`ProductStockCard.tsx`), whose "Open in Inventory" link leads to a page Office cannot open.
- The screen keeps an unanswered split in `useUncertainMutationIntent` (scope = source product id). The record's key is
  the split's `product_stock_splits.idempotency_key` (UNIQUE, append-only), so a found row proves that exact attempt committed.

## Outcome and authority

1. **Open in Inventory** shows only when `hasPageAccess(role, deniedPages, 'inventory')`. Screen only.
2. **Value estimate** (admin only, unchanged authority) becomes the exact change in the Inventory Value total:
   `v(q, c) = round(q * c * 100)` when q > 0 and c > 0, else 0 (one rounding per stock row, half away from zero, as
   `quantityTimesCostCents`); change = `v(s_after, s_cost) - v(s_before, s_cost) + v(t_after, t_cost) - v(t_before, t_cost)`.
   A product with no cost counts 0, as Inventory Value leaves it out (challenge #22/#23); the screen says so when a cost is
   missing. Label says stock below zero and products with no cost are not counted, as on Inventory.
3. **Cents as text**: `source_cost_cents` / `target_cost_cents` are the rounded cost in whole cents as a decimal string,
   or JSON null when the product has no cost ("0" for a zero cost); `value_change_cents` is always a decimal string for
   admins. The screen formats them with exact bigint formatting and also accepts the old number form.
   `preview_hash` still covers the whole result, so the writer's check is unchanged.
4. **Split history read** policy: `is_admin() OR (is_office() AND caller_page_allowed('products'))`.
   `caller_page_allowed` gains the `products` key (adding a key changes no existing caller).
5. **"Was it recorded?" lookup**: one read-only action bound to this screen's own retained attempt (the key is read
   once, from the hook's new `getAttemptIdempotencyKey()`, which returns this tab's pending attempt even after a peer
   resolved the shared record). It reads `product_stock_splits` by that key and the caller's own `performed_by`
   (RLS as the caller). Found AND the row matches the saved split (source = this product, target, containers) →
   show the receipt ("already recorded", target name from the saved preview), refresh stock, and resolve the attempt
   only if the hook still holds that same key (#8). A row that does not match → error, nothing resolved (#12).
   Not found → never a conclusion that it failed: window open → "no split found under this attempt yet; confirm to
   retry it (a retry posts it at most once)"; expired → "no split found under this attempt; if the stock and its
   history show no move, use 'I checked the records — clear this' (the server checks again before clearing)".
   A read error keeps everything and shows the usual "could not reach CRX" text (#11). No write, no new RPC.
   Shown as a button whenever the form is locked on this product's own saved split, outside the form (so it works even
   if the target list fails to load, #15).
6. **Second tab**: (a) a confirm refused with `UNCERTAIN_MUTATION_INTENT_CONFLICT` while this tab still holds its
   attempt runs the same lookup; found → receipt; not found → the existing message. (b) Opening the dialog when this
   tab still holds an attempt whose shared record a peer already resolved runs the lookup too (#6), so the receipt is
   shown rather than a blank form.
7. **Retry message on another product**: when the saved split belongs to product A and the dialog is on product B,
   the lock text and the confirm refusal name A (from the saved preview; the generic text when it has no name). No link:
   the issue asks only to name it, and the dialog is not always inside the router in tests (#20 partly declined). The
   hook exposes the foreign record's scope and saved intent, read-only, same user and browser only.
7b. The "earlier unanswered split is shown again" comparison also compares lot and reason (#17).
8. **E2E**: `split-stock.spec.ts` also checks both stock cards' on-hand text after reload.
9. **Rollback note**: both reverse scripts state the order: new migration's reverse, then
   `product-stock-split-products-page-reverse.sql`, then `product-stock-split-reverse.sql`, in one transaction.

## State and failure

- No stock, ledger, split record, cost or receipt is written by anything here. The preview change alters only
  the admin estimate and the field types; quantities, refusals and the hash inputs' meaning are unchanged.
- In-flight saved split across the migration: retry replays by key first; if not recorded, an admin's hash differs
  → `STOCK_SPLIT_PREVIEW_CHANGED` → nothing moves, the screen shows the new preview (existing path). An Office preview
  has no cost fields, so its hash is unchanged and the retry proceeds: correct, since what Office saw is unchanged (#32).
- Lookup timing: a not-found answer inside the retry window never unlocks anything; only a found row resolves.
- Rollout: both base migrations and this one reach production in the same release, and the screen and migration
  are in one PR, so new screen + old DB exists only between merge and staging apply (#33, #44). Old screen + new DB:
  `formatCents(cents)` is `usdFormatter.format(cents / 100)`, which coerces a decimal string exactly for any real
  amount (display only, admin only; #28). New screen + old DB: number accepted. Office never sees cost fields.
- Inventory Value really is per stock row at product cost: `InventoryPage.tsx:357-385` builds one row per
  `get_inventory_position` row with `current_cost`, and `:1238` passes no `rowValue` (#24).
- `caller_page_allowed('products')` had no callers (it returned false for the unknown key); grep of `supabase/` and
  `src/` finds none besides this migration (#38). Both it and `is_office()` require an active profile (#37).

## Delivery

One PR into `staging`: the screen does not depend on the migration (accepts both shapes; lookup reads existing
columns; the policy change is server-only). The migration has its own reverse script and changelog record.

## Proof cases

1. When source 100 Gal and target −10 Gal both cost $10.00 and 40 Gal moves, the estimate is −$100.00 (source loses
   $400 of value, target gains only $300 because 10 Gal fills the hole), not the old $0.00; with no target row → $0.00;
   target staying below zero (−10 → −7.5) → −$25.00; landing on zero → −$100.00; half cents round per row (+1 cent,
   where rounding the sum once gives 0; costs are whole cents by constraint, so only quantities make half cents). SQL smoke as admin.
2. When the target has a zero or missing cost, it counts 0 (−$400.00 for 40 Gal out of A at $10); its cost field is
   "0" or null. SQL smoke.
3. Cost fields are JSON strings for admin; absent for Office. SQL smoke.
4. When Office has Products turned off → `SELECT` on `product_stock_splits` returns 0 rows; turned on → sees rows; admin always sees rows. SQL smoke as the real caller.
5. `caller_page_allowed('inventory')` etc. unchanged for an existing key. SQL smoke.
6. Office on Product Detail: no "Open in Inventory" link; admin and sales rep: link. Vitest render + browser check.
7. Saved split found by lookup → receipt shown, lock gone; a row that does not match the saved split → error, still
   locked; not found in window → stays locked with retry text; expired not found → clear text; read error → still
   locked. Vitest (mocked reply) + the same select run against the real migrated schema (prover).
8. Two tabs: tab A resolves, tab B confirm → receipt shown, not locked. Vitest with two hook instances on one shared
   storage (limit: not two real browser tabs; the hook's own multi-tab tests cover storage events).
9. Saved split on A, dialog on B → message names A. Vitest.
10. Real-schema prover applies the new migration, runs the earlier Split stock smoke on top, and proves the reverse
    restores both old bodies and the old policy and refuses a second run.
11. E2E (`split-stock.spec.ts`): after the lost-reply retry and a reload, both stock cards show the moved stock and
    Office sees no Inventory link; a rep does.

## Deferred (named follow-ups, not built)

- Return-cancel / count-reversal: the split guard runs after the stock-sufficiency check, so the first refusal can be
  "insufficient stock". Fails safe (nothing saved); fixing it means re-emitting `cancel_return` and
  `reverse_completed_cycle_count`, which is disproportionate here. Stays on #2998.
- Lock-order clashes with `receive_po_items` and `_lock_inventory_stock_keys` are added to the known-issue file; the
  lock-order change itself stays open there.

## Challenge (Astra, gpt-6.2-astra high, 2026-12-09): 56 findings, settled

Adopted: #5–#8, #11–#13, #15, #17, #22–#26, #30, #32, #42–#43, #53 (above). Refuted with evidence: #24 (per-row
values, no `rowValue`), #28 (`formatCents` coerces), #38 (no `products` callers), #27/#29/#31 (display-only precision
and bigint range: costs under $1M times stock under 1e9 stay far below 2^63; quantities unchanged by this work), #33/#44
(one PR, one release). Existing behavior, out of this scope, unchanged: #3/#4/#9/#10/#19/#21 (the KI-27 clear flow
already re-checks on the server before clearing), #14 (resolve failure is reported as on the normal path), #18 (limit
named in case 8), #35/#39/#40/#41 (who may read stock and split history is the settled #2835 rule; this only narrows
it), #45–#52 (base #2835 contract). #1/#2 (an empty read may be an in-flight or hidden split): the screen never calls
an empty read a failure, and clearing keeps its own server check. #50 stays a named deferral.

## Open business decisions

None. Item 2 follows the existing Inventory Value rule (KI-135); item 4 follows Mason's Page Access rule for splits (20270416120000).
