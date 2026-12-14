# QA Testing Methodology

## Role-Based Testing Matrix

Test every feature as each role. Page access follows each page's `roles` in the shared page list `src/appPages.tsx`
(which `src/App.tsx` builds its routes from; `src/routeBaseline.json` records the result for every route and role; re-checked 2026-09-27; Sales Rep, Dashboard and Purchase Orders rows re-checked against the code 2026-10-14): "No page access" means the route rejects that role, although related rows
may still appear inside pages the role can open, as RLS allows.

| Feature | Admin | Sales Rep | Driver | Applicator |
|---------|-------|-----------|--------|------------|
| Dashboard KPIs | Full view | Full view | No page access (lands on My Route) | No page access (lands on Field View) |
| Products CRUD | Full | Read only | No page access | No page access |
| Customers CRUD | Full | Read/edit any customer; create only self-assigned; no delete (only an admin reassigns; only an admin or the assigned rep changes the default commission split; a customer with a posted or overdue invoice cannot be deactivated, `CUSTOMER_HAS_OPEN_INVOICES`) | Via delivery only | No page access |
| Quotes CRUD | Full | Read all; edit own | No access | No access |
| Orders CRUD | Full | Create/Read/Edit lines | No access | No access |
| Inventory | Full | Read + holds | No page access | No access |
| Deliveries | Full | Create/Edit/Cancel | Own + confirm/complete/photos/issues/quick delivery | No access |
| Purchase Orders | Full | Create/Edit/Submit/Cancel/Receive (no delete, no reversing a receipt, no over-receiving) | No access | No access |
| Blend Tickets | Full | Upload/review | No access | No access |
| Jobs | Full | Create/Edit | No access | Own assigned + record applied info |
| Vehicles | Full | No page access | No access | No page access |
| Application Records | Full | Read | No access | Read |
| Invoices | Full | Read/Create | No access | No access |
| Payments | Full | Read/Create | No access | No access |
| Month-End Close | Full | No access | No access | No access |
| Commission Payments | Full | No access | No access | No access |
| Fields | Full | Any customer (no delete) | No access | No page access |
| Reports | Full | Limited | No access | No access |
| Team Board | Full (own notes) | Full (own notes) | Full (own notes) | Full (own notes) |
| Settings | Full | No access | No access | No access |

## Workflow End-to-End Tests

### Quote to Delivery
1. Create customer with tier assignment
2. Create quote with product sections
3. Send quote (status -> sent)
4. Accept quote (status -> accepted)
5. Convert to order (creates order + order_items + commissions)
6. Create delivery from order
7. Assign driver
8. Confirm/start delivery (scheduled -> in_progress; no stock check here — a short delivery shows the shortage badge on the Deliveries page, and completion warns rather than blocks)
9. Complete delivery (updates inventory, order fulfillment, creates remainders for partial)
10. Record payment (updates the invoice's `paid_amount_cents`, so its generated `balance_cents` falls — orders carry no balance)

### Quick Delivery (ad-hoc)
1. Open Quick Delivery modal (from Deliveries page or driver dashboard)
2. Search/select customer
3. Add products with quantities
4. Optionally assign driver, set date, add notes
5. Submit -> creates order + delivery + draft invoice atomically
6. Sales rep reviews and posts the draft invoice

### Purchase Order to Inventory
1. Create PO with product items
2. Submit PO (status -> submitted)
3. Receive partial shipment (updates PO item and inventory; receiving does not change Product pricing)
4. Receive remaining (PO -> fully_received)
5. Verify inventory levels updated
6. Verify Product cost/tier pricing and cost_history remain unchanged by receiving

### Product Pricing Phase 1a (frontend, hardening, strict cutover, and Edge OCR retirement live)
1. Export a pricing `.xlsx` from Products and confirm identity/token columns are protected while cost/margin/price cells are numeric and sortable.
2. Edit 3+ Products across margin-driven and price-driven modes, upload, and confirm the preview shows named Products with old → new cost, margins, tier prices, and per-acre effects.
3. Create a version conflict and an identity edit after preview; both must block apply with no partial pricing/history change.
4. Apply a valid batch and a ProductDetail quick cost change; confirm stored values exactly equal preview and exactly one `cost_history` row exists per changed Product.
5. Retry the same apply key after clearing the finite idempotency cache and require the original result; use a new key and require rejection.
6. In the browser proof, attempt margin-driven zero cost through both a real `.xlsx` and ProductDetail quick edit; each must stop before the preview RPC. In the disposable proof, compile the exact live zero-cost guard and forward correction, prove the same input rejects server-side while preserving legacy mode, then compile the promoted cutover and require direct Product pricing/history denial. Confirm live direct writes fail with `PRODUCT_PRICING_GOVERNED_PATH_REQUIRED`, while Product-page and worksheet edits still succeed through preview/apply. Confirm Bulk Product Import rejects pricing headers and production `process-document` rejects supplier price-list/product-list requests before OCR with JWT verification enabled.

## Edge Case Testing
- Negative inventory (receive more than expected)
- Expired quotes (auto-expire logic)
- Zero-quantity orders
- Commission splits that don't sum to 100% — `save_customer()` now rejects server-side
- Concurrent hold creation exceeding available inventory
- Bulk imports with invalid data
- PDF generation with very long product names
- Delivery for cancelled order
- Quick delivery when inventory is insufficient — since `20260706130000` (warn-not-block) `create_quick_delivery()` proceeds, allows negative stock, flags the ledger row `requires_review = true`, and notifies admins; test the warning and flag, not a refusal. **Run this only against a disposable
  database or inside a rolled-back transaction — never against production**, where it leaves real
  negative stock and sends real admin alerts
- Invoice posting in closed accounting period — `post_invoice()` calls `check_period_open()`, raises error
- Quote acceptance releases inventory holds (deactivates without restoring qty)
- Quote decline/expiry releases inventory holds (deactivates them; `quantity_available` is unchanged, because holds never deducted it)
- Silent RLS failures — `checkMutationResult()` catches 0-row mutations that Supabase doesn't flag as errors
- Offline sync conflict detection — stale `snapshotAt` vs server `updated_at` returns conflict warnings
- Reconciliation checks — cross-entity data integrity (order totals, inventory ledger, invoice payments, balance formula, commission splits)

## Reconciliation Checks (Sprint 5b)

Cross-entity data integrity tests via `src/lib/reconciliation.ts`:

| Check | What it verifies | Tolerance |
|-------|-----------------|-----------|
| Order Totals | `order.total_amount == SUM(qty × price)` across line items | ±1 cent |
| Inventory Ledger | `quantity_available == SUM(received) - SUM(delivered) + SUM(returned) ± adjustments` | ±0.01 |
| Invoice Payments | `paid_amount_cents == SUM(invoice_line_allocations.amount_cents)` | ±1 cent |
| Invoice Balance | `balance_cents == total - paid - prepay - write_off ± credit_applied` (+ for a credit memo, − otherwise; GENERATED ALWAYS sanity) | ±1 cent |
| Commission Splits | Split percentages sum to exactly 100% per order | ±0.01% |
| Quote Hold Parity, Delivery-Invoice Quantity Parity, Prebooked Inventory, Return Credit Linkage, Customer AR Consistency | Newer checks — read `src/lib/reconciliation.ts` for each rule | per check |

**Test pattern:** Pure functions take typed arrays and return `Discrepancy[]` — testable without DB mocks. DB wrapper `runReconciliationChecks()` is thin: fetch + delegate.

## Operational Metrics Testing (Sprint 5a)

- `src/lib/metrics.test.ts` — 10 tests for Sentry wrapper functions
- Uses `vi.mock('@sentry/react')` with individual `mockReset()` in `beforeEach`
- Important: `vi.clearAllMocks()` only clears call history, NOT mock implementations — must use `.mockReset()` on each mock individually

## Inventory & Delivery Improvements Tests

- `src/components/inventory/TransactionLedgerModal.test.ts` — 4 tests: unknown future transaction type, authoritative inventory rows for the selected product, zeroes when no inventory row exists, and rendering of authoritative stock totals plus review-required transactions
- `src/components/inventory/BatchAdjustModal.test.ts` — 4 tests: RPC call creation per item, zero-delta filtering, reason inclusion, per-row idempotency key
- jsPDF mock pattern: must use `function JsPDFMock() { return mockDoc; }` (not arrow functions — arrow functions can't be `new`'d)

---

## E2E Testing Guidelines (added Mar 2026 audit)

### Current State
- The current E2E suite is the set of Playwright `*.spec.ts` files under `tests/e2e/`; derive the count from the checkout instead of copying a volatile number from an agent instruction file.
- Framework: Playwright with serial test suites for workflow specs
- Auth: shared admin account by default; role tests need dedicated accounts (see below)

### Rules to Prevent Test Redundancy

1. **One spec per feature depth** — When you write a detailed interaction spec (e.g., `invoice-detail-interactions.spec.ts`), DELETE the basic "page loads" spec (e.g., `invoices.spec.ts`). Basic specs become dead weight once detailed specs exist.
2. **Never write "page loads and shows heading" tests** — These add zero value. If a page doesn't load, the detailed spec will catch it.
3. **Check for existing specs before creating new ones** — Run `ls tests/e2e/*feature*` first. If a spec already covers the feature, extend it instead of creating a new file.
4. **Mega-workflow covers the happy path** — `mega-workflow.spec.ts` covers the full quote→order→deliver→invoice→pay→return cycle. Don't duplicate these steps in other specs.
5. **Quote Builder V2 E2E** — `quote-builder-v2.spec.ts` covers all 12 V2 sprints (versioning, templates, notes pipeline, forecasting, rollover, quick quote). Uses `safeRpc()`/`safeRest()` wrappers for migration resilience. 20 serial steps with full cleanup.

### DataTable Conditional Rendering (common failure cause)

`src/components/ui/DataTable.tsx` renders `<table>` ONLY when data rows exist. When empty, it renders `<EmptyState>` instead. This means:

- `page.locator('table')` will timeout on pages with no data
- **Always use the skip guard pattern** for tests that depend on table data:

```typescript
const table = page.locator('table').first();
const hasTable = await table.isVisible({ timeout: 10000 }).catch(() => false);
if (!hasTable) {
  test.skip(true, 'No data rows available — skipping');
  return;
}
```

- For helper functions that navigate to a specific row, return `null` when no table exists and have callers skip:

```typescript
async function goToFirstRow(page: Page): Promise<boolean> {
  const table = page.locator('table').first();
  const hasTable = await table.isVisible({ timeout: 10000 }).catch(() => false);
  if (!hasTable) return false;
  await table.locator('tbody tr').first().click();
  return true;
}

// In test:
const found = await goToFirstRow(page);
if (!found) { test.skip(true, 'No rows available'); return; }
```

### Route Rename Checklist

When ANY route changes (e.g., `/payment-allocation` → `/payments`):

1. **Grep all E2E files:** search `tests/e2e/` for the old route string
2. **Check role test arrays:** `allowedRoutes` and `blockedRoutes` in `role-*.spec.ts`
3. **Check workflow specs:** any `page.goto()` or `page.waitForURL()` calls
4. **Check navigation specs:** sidebar/nav link text expectations

Route renames silently break tests because Supabase auth redirects unknown routes to Dashboard — tests appear to "pass" but are testing the wrong page.

### Role-Based Test Accounts

Role tests (`role-sales-rep.spec.ts`, `role-applicator.spec.ts`, `role-security.spec.ts`) require **dedicated Supabase accounts** with the correct role assignment:

| Env Variable | Required Role | Notes |
|---|---|---|
| `E2E_SALESREP_EMAIL` / `E2E_SALESREP_PASSWORD` | `sales_rep` | Must NOT be admin |
| `E2E_APPLICATOR_EMAIL` / `E2E_APPLICATOR_PASSWORD` | `applicator` | Must NOT be admin |
| `E2E_DRIVER_EMAIL` / `E2E_DRIVER_PASSWORD` | `driver` | Must NOT be admin |

Without these, the specs fall back to fixed test-account emails written in the spec files, and they skip the role-specific assertions (blocked pages, sidebar visibility) when the account email contains "admin" (applicator and driver specs also skip when it equals `E2E_TEST_EMAIL`). To create accounts:

1. Use the `create-user` Edge Function or Supabase dashboard
2. Assign the correct role in `profiles.role`
3. Add credentials to `.env` and CI secrets

### Signing In As Each Role (agents, Mason's PC)

Every role has a ready login for agents, both locally and on staging (set up 2026-12-13). Never type, read or print a password; never click **Sign Out** (it signs that session out everywhere).

**Local Docker app** (`scripts/local-app`): the lane's git-ignored settings file holds one login per role. Main app (`app.mjs`, `http://127.0.0.1:5199`): `scripts/local-app/.state/local.env`. Screen walkthrough (`walkthrough.mjs`): `scripts/local-app/.state/screen-walk/local.env` in the feature checkout, at the URL `walkthrough.mjs status` prints (its own port, not 5199). Keys: `LOCAL_TEST_*` (admin), `LOCAL_REP_*`, `LOCAL_APPLICATOR_*`, `LOCAL_DRIVER_*`, `LOCAL_OFFICE_*` (`_EMAIL` / `_PASSWORD`). `rebuild` and `seed` create them, and `seed` repairs one whose password drifted. Sign in from a script or Playwright spec that reads the file (see `scripts/local-app/README.md`), never by pasting the password. The sales-gauntlet lane has the admin plus two sales-rep logins (`LOCAL_REP_*`, `LOCAL_OTHER_REP_*`); the doc-bytes lane has only the admin login.

**Staging** (`https://staging.croprxsolutions.app`, test data only): one Chrome profile per role, each signed in once by Mason with the Claude in Chrome extension connected:

| Role | Staging account | Lands on |
|---|---|---|
| Admin | Mason's main Chrome | Dashboard |
| Sales rep | QA Reusable Sales Rep | `/office-cockpit` |
| Applicator | QA Reusable Applicator | `/field` |
| Driver | QA Reusable Driver | `/my-route` |
| Office | QA Reusable Office | `/invoices` |

- **Claude:** `list_connected_browsers`, `select_browser` the one you need, open staging and confirm the name beside Sign Out before acting. Connection names are generic ("Browser 1"–"Browser 5"), so check by that name, not by number.
- **Codex:** use these windows only through desktop control Mason has allowed; otherwise hand the staging screen check to Claude.
- A role window works only while it is open. If one shows the Vercel sign-in or the app's sign-in page, stop and ask Mason to sign that window in again; never sign in yourself.

### Sidebar Navigation Test Expectations

The sidebar uses grouped sections (not a flat list). Role tests checking sidebar text must match the current structure:
- Admin and sales rep share the office tree (`officeNavigation`): Today, To-Ship, then groups such as Sell & Deliver, Spray Fields, Customers & Fields, Inventory & Buying, Money, Compliance & Records, Insights, Setup & Admin, and Team Board. Links to admin-only pages (`roles: ['admin']` in `src/appPages.tsx`) are hidden from sales reps.
- Driver sees (`driverNavigation`): My Route, Deliveries, Team Board, Help
- Applicator sees (`applicatorNavigation`): My Day, My Jobs, Record Book, Team Board, Help

`src/components/layout/Sidebar.tsx` is the source of truth for order and wording, and `src/routeBaseline.json` records every role's sidebar exactly; read them rather than this summary.

When the sidebar structure changes, grep `tests/e2e/role-*.spec.ts` for sidebar text assertions.

### Serial vs Parallel Test Suites

- **Serial** (`test.describe.serial`): Use for workflow tests where steps depend on prior state (e.g., create order → then deliver it)
- **Parallel** (default): Use for independent feature tests
- Serial tests are fragile — if step N fails, steps N+1..end all fail. Use `test.skip()` guards for steps that depend on optional data.

### Dialog Handling in Serial Suites

The app no longer uses browser-native `confirm()` / `alert()` / `prompt()` dialogs (they are forbidden by `docs/workflows/SAFE_DEVELOPMENT_RULES.md`); confirmations are in-app `ConfirmModal` / `ReasonModal` components. Use standard Playwright button clicks:

```typescript
await page.click('button:has-text("Confirm")');
```

Common confirmation triggers in the app:
- **Convert Quote to Order** — ConfirmModal for duplicate order warning
- **Post Invoice** — ConfirmModal before posting
- **Complete Delivery** — ConfirmModal with item summary
- **Delete/Void actions** — ConfirmModal for destructive actions

### Modal Close Button Exclusion

When clicking product selection buttons inside modals, exclude the modal's close button:

```typescript
// BAD — matches the modal's X close button too
await page.locator('button').first().click();

// GOOD — excludes close button by aria-label
await page.locator('button:not([aria-label="Close"]):not([disabled])').click();
```

### URL Assertion Patterns

Avoid overly broad URL patterns that match intermediate routes:

```typescript
// BAD — /quotes/.+/ matches /quotes/new (false positive)
await expect(page).toHaveURL(/\/quotes\/.+/);

// GOOD — UUID pattern ensures we're on an actual record
await expect(page).toHaveURL(/\/quotes\/[0-9a-f]{8}-/);
```

### Team Board V2 Test Coverage

**Test file:** `tests/e2e/team-board-v2.spec.ts` (26 tests, serial workflow)

| Test ID | What It Tests |
|---------|--------------|
| TBV2-01 | Setup — profile ID retrieval |
| TBV2-02–05 | Today's Deliveries section rendering, card content, click navigation, tomorrow preview |
| TBV2-06 | Yesterday's Recap section (visible or hidden based on data) |
| TBV2-07 | Create note with all fields (title, content, type, priority, due date) |
| TBV2-08 | Note card priority badge display |
| TBV2-09 | Detail modal with Comments/Activity tabs |
| TBV2-10 | Add comment in Comments tab |
| TBV2-11 | Activity tab shows creation log entry |
| TBV2-12 | Pin/unpin note |
| TBV2-13–14 | Complete note → verify on Completed tab → reopen via DB |
| TBV2-15 | Edit note (change title + priority) |
| TBV2-16–18 | My Tasks, Completed, and Activity tab views with filters |
| TBV2-19–20 | Search filtering + priority filter panel |
| TBV2-21 | Stats bar metric cards |
| TBV2-22–24 | QuickTaskModal + RelatedNotes on Order and Delivery detail pages |
| TBV2-25 | Delete note with confirmation modal |
| TBV2-26 | Cleanup test artifacts from DB |

**Key patterns:**
- Delivery tests (TBV2-03/04/05) skip gracefully when no deliveries are scheduled today
- Note lifecycle uses shared state (`S` object) across serial tests
- Completed tab notes render as plain `div` (not `NoteCard`) — no inline checkboxes
- Cleanup uses soft-delete (`deleted_at`) since RLS blocks hard DELETE on `team_notes`

### E2E Test Data Protocol (MANDATORY)

**Problem:** Before this protocol, every E2E run created random entities (`TierCust-1-PE-mmrwld6k`) that were never cleaned up. This polluted the production database with hundreds of fake records that had to be manually deleted.

**Solution:** ALL test-created entities must use the `[E2E]` prefix, and Playwright's `globalTeardown` automatically deletes everything with that prefix after each run.

#### The Rules

1. **ALL test entities MUST use `[E2E]` prefix** — customers, products, vendors, team notes, everything
2. **Reuse shared fixtures** — don't create new customers/products when the shared ones work
3. **If you need unique entities** (concurrency tests, etc.), use: `${E2E_PREFIX} DescriptiveName-${runId()}`
4. **Import from `tests/e2e/fixtures/e2e-constants.ts`** — never hardcode test names
5. **NEVER create test data without the prefix** — it won't get cleaned up

#### Shared Fixtures (created by `globalSetup`, reused by all tests)

| Entity | Name | Details |
|--------|------|---------|
| Customer A | `[E2E] Farm Alpha` | Tier 1, standard workflows |
| Customer B | `[E2E] Farm Beta` | Tier 3, tier-specific tests |
| Product 1 | `[E2E] Herbicide Alpha` | $50 cost, 30% margin |
| Product 2 | `[E2E] Adjuvant Beta` | $80 cost, 25% margin |
| Product 3 | `[E2E] Fertilizer Gamma` | $30 cost, 40% margin |
| Vendor | `[E2E] Test Vendor` | Default test vendor |

Each product starts with 500 units of inventory at "Main Warehouse".

#### Usage Example

```typescript
import { E2E_PREFIX, TEST_CUSTOMER_A, runId } from '../fixtures/e2e-constants';

// ✅ GOOD — reuse shared fixture
const customers = await supabaseRest(page, 'GET',
  `customers?farm_name=eq.${encodeURIComponent(TEST_CUSTOMER_A.farm_name)}&select=id`);
const custId = customers[0].id;

// ✅ GOOD — unique entity with prefix (will be auto-cleaned)
const RUN = runId();
await supabaseRest(page, 'POST', 'customers', {
  farm_name: `${E2E_PREFIX} ConcurrencyCust-${RUN}`,
  ...
});

// ❌ BAD — no prefix, won't get cleaned up!
await supabaseRest(page, 'POST', 'customers', {
  farm_name: `RaceCust-CO-${RUN}`,
  ...
});
```

#### How Cleanup Works

1. `globalSetup` (`tests/e2e/fixtures/setup-fixtures.ts`):
   - Runs before the test suite
   - Creates shared fixtures if they don't exist (idempotent)
   - Seeds inventory for test products

2. `globalTeardown` (`tests/e2e/fixtures/teardown-fixtures.ts`):
   - Runs after the test suite completes (even on failure)
   - Deletes ALL rows where name starts with `[E2E]`
   - Respects FK constraints — deletes children before parents
   - Handles team_notes via soft-delete (RLS blocks hard DELETE)

#### File Structure

```
tests/e2e/fixtures/
├── e2e-constants.ts      # Prefix, shared entity definitions, runId()
├── setup-fixtures.ts     # globalSetup — creates shared fixtures
└── teardown-fixtures.ts  # globalTeardown — deletes ALL [E2E] data
```

---

### Inventory-Aware Test Data

Workflow tests that create deliveries must account for available inventory:
- Check inventory baselines before scheduling quantities
- Use smaller delivery quantities (e.g., 1-2 units) to avoid exceeding available stock
- The `complete_delivery` RPC does not refuse on low stock (warn-not-block since `20260706130000`): it proceeds, allows negative stock, flags `requires_review`, and notifies admins — so an oversized test delivery leaves real negative stock behind

---

## SQL Migration Validation

### Pre-commit (automatic)
The pre-commit hook runs `scripts/validate-sql.sh` on all staged SQL files. It blocks commits containing:
- Wrong `idempotency_keys` column references (`key` instead of `idempotency_key`, etc.)
- Missing `SET search_path` on `SECURITY DEFINER` functions
- Known-bad patterns from previous audit findings

### Full Audit (manual)
Run `bash scripts/validate-sql-migrations.sh` to scan ALL migration files. Use `--idempotency-only` for focused idempotency checks.

### Hard rules in CI (automatic, added 2026-09-03)
The required **SQL Migration Validation** check also runs `scripts/check-migration-hard-rules.mjs` against the PR's merge-base. It fails the PR when:
- a migration that already exists on `main` and is not newer than the applied high-water mark in the **base** tree's `.claude/schema-registry.json` is modified, deleted, or renamed (corrections ship as new files);
- an added migration creates a non-temporary table without `ALTER TABLE … ENABLE ROW LEVEL SECURITY` **and** at least one `CREATE POLICY … ON <table>` in the same file.

A migration newer than the high-water mark is in the pending band and may still be revised (a notice is printed). An unreadable registry closes the band. The RLS rule honors the same `-- rls-check: exempt` comment marker as the local `rls-on-new-tables` hook, and prints a warning naming the file so reviewers confirm the written reason. Run `npm run check:migration-hard-rules` to audit every migration on disk for the RLS rule, and `npm run test:migration-hard-rules` for the checker's own tests.

### Edge Functions (automatic, added 2026-09-03)
When a PR changes anything under `supabase/functions/`, the main CI job installs Deno and runs `deno check --node-modules-dir=none supabase/functions/*/index.ts` and `deno test --no-prompt --allow-env=SUPABASE_URL,SUPABASE_SERVICE_ROLE_KEY,SUPABASE_ANON_KEY,ALLOWED_ORIGIN,RESEND_API_KEY,FROM_EMAIL,SENTRY_DSN,SENTRY_ENVIRONMENT,SENTRY_RELEASE --node-modules-dir=none supabase/functions` (the send-email tests set dummy values for the settings they need, and reach no network). The same two commands work locally with Deno 2.x installed. When no function changed the steps are skipped, not passed.

### Known Dead RPCs
These RPCs are defined in migrations but have NO frontend callers (test stubs only in `rpcContracts.test.ts`):
- `restore_cancelled_delivery`
- `restore_cancelled_order`
- `reverse_blend_ticket_approval`
- `unapply_credit_memo`

(`revert_quote_status` is no longer dead: `src/pages/QuoteBuilder.tsx` calls it for the admin-only quote reopen.)

---

## Field Application Phase 1 — Test Stack (added 2026-04-30)

The Phase 1 RPCs (`save_field_app_invoice`, `create_invoice_from_blend_ticket`, `post_invoice_group`, `preview_field_app_invoice_split`, `derive_customer_shares_from_fields`) are tested in three tiers:

1. **Type-contract safety net** — `src/tests/field-app-phase1-types.test.ts`
   - Compile-time `Pick<>` assertions that catch field deletion / rename drift
   - Mirrors the `workflow-gaps-safety.test.ts` pattern

2. **Frontend mock tests** — call-shape verification with `vi.mock('../../lib/db', ...)`
   - `src/components/field-app/CustomerSharesTable.test.tsx` — preview vs legacy table branching
   - `src/components/field-app/ApplicationServicePicker.test.tsx` — supabase chain + onChange contract
   - `src/components/field-app/FieldAppChemicalEntry.test.tsx` — `manual_override` flag flip on price edit
   - `src/pages/FieldApplicationInvoice.test.tsx` — Save 7-arg shape, Post-vs-Post-Group routing, sibling banner, group-aware edit lock
   - `src/pages/BlendTicketDetail.test.tsx` — page mounts, `application_services` queried
   - `src/pages/InvoiceDetail.test.tsx` — Phase 1 Post routing additions

3. **E2E real-RPC behavior** — `tests/e2e/workflow-field-app-multi-customer.spec.ts`
   - REST-driven setup of `[E2E]`-prefixed split field + application service
   - `derive_customer_shares_from_fields` returns true 60/40 split with both customers
   - `save_field_app_invoice` creates 2 invoices with shared `invoice_group_id`; locations live at group level
   - Idempotency replay returns identical `{ invoice_ids, invoice_group_id }`
   - `post_invoice_group` posts every member atomically
   - Edit attempt on posted-group member is rejected
   - UI smoke for `/invoices/field-app/new` Phase 1 wiring

### Mocking pattern: pages with `Promise.all` loaders
For pages like `BlendTicketDetail` and `InvoiceDetail` that fan out to 8+ supabase queries on mount, the `buildChain` helper (in `InvoiceDetail.test.tsx` and `BlendTicketDetail.test.tsx`) makes every supabase method return `self` and resolves to a configurable `{ data, error }` payload. Cleaner than per-method mock chains for big pages.

### Mocking gotcha: `useUnsavedChanges`
The hook returns `{ state, reset, proceed }`. Pages render an `<UnsavedChangesModal>` whose props call `blocker.reset?.()` / `blocker.proceed?.()` — mocking the hook to return `null` lets the component render but throws when the modal handlers fire. Mock as `() => ({ state: 'unblocked', reset: vi.fn(), proceed: vi.fn() })`.
