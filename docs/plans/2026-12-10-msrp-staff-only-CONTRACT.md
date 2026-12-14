# MSRP staff-only — behavior contract

Read at `origin/staging` f77ca89814 (2026-12-10). Production checked read-only the same day.

## 1. Outcome and authority

**Business result (Mason, 2026-12-10, answering Taha's 12-09 audit):** MSRP is staff-only. Drivers must not be able to read it from the database.

**Staff** = an active `admin`, `sales_rep` or `office` profile: the existing `require_admin_sales_rep_or_office()` gate (`20270405130000_m8_office_role.sql`). Drivers, applicators, inactive profiles and anon are not staff. Editing MSRP stays admin-only (`products_update` row rule = `is_admin()`, which checks `is_active`).

**Facts**
- MSRP is `public.products.msrp_cents` (`20270417100000_product_msrp.sql`), column-granted `SELECT`, `REFERENCES`, `UPDATE` to `authenticated`; `authenticated` has no table-wide `SELECT` on `products` (removed by `20261022101000`; only `DELETE` is table-wide) and no `INSERT (msrp_cents)`. `metabase_ro` (internal reporting role) also has `SELECT`.
- Every signed-in user is the same database role (`authenticated`), so a column grant cannot tell a driver from a rep.
- `PRODUCT_COLUMNS` (`src/lib/costFields.ts:35`) includes `msrp_cents`; about 20 screens use it for every role (drivers too). A column `REVOKE` alone breaks every product read in the deployed app, staff included.
- Product Detail saves MSRP inside its one direct `UPDATE`, whose stale guard filters `msrp_cents = <loaded value>` (`src/lib/productSetup.ts` `matchReadProductSetup`). A filter on a column needs `SELECT` on it, so that guard stops working once the column is revoked. Every such update also matches the loaded `pricing_version`.
- `product_change_history` stores MSRP before/after values (`write_product_change_history`, field name `msrp_cents`, the only writer; the column is newer than any alias), readable by any active profile (`20261102100000`).
- Sweep of a fully migrated local database (2026-12-10): no view reads `msrp_cents`; the only functions mentioning it are the trigger above, `_product_setup_fingerprint` and `_apply_product_setup_update` (not callable by app users) and `get_product_setup_workbook` (admin only); no app-callable `SECURITY DEFINER` function returns whole product rows; no Realtime publication includes `products` or the history table.
- Production (read-only, 2026-12-10): 0 products have an MSRP and 0 MSRP history rows exist; the history rule, the pricing-version guard body (md5 `80233910…`) and the staff gate match what this file expects.
- Screens: Quote Builder shows MSRP to admin and rep (not in customer view; Taha's lane until 2026-12-15); Products price-workbook export adds an MSRP column for admin; Product Detail MSRP input is admin-only; Product change history shows MSRP rows to whoever opens a product.

**Design (three steps, the cost-column pattern):**
1. **Database, step 1 (this PR; compatible with the deployed app):**
   - `get_product_msrp(p_product_ids uuid[])` → `{product_id: {msrp_cents, inventory_unit, pricing_version}}`, `SECURITY DEFINER`, staff only, 1 to 5000 ids, read-only. MSRP, its unit and the version come from one read.
   - An MSRP change moves `pricing_version` (new trigger `trigger_z_version_product_msrp`, runs right after the existing version guard and only when that guard left the version unchanged). So Product Detail keeps its single all-or-nothing save and its existing `pricing_version` guard covers MSRP without reading it.
   - `product_change_history` read rule: MSRP rows only for staff; every other row unchanged.
2. **Screens (next PR, after step 1 is live):** drop `msrp_cents` from `PRODUCT_COLUMNS` and from the Product Detail identity guard (`pricing_version` covers it); staff screens read MSRP through `get_product_msrp` in batches of at most 5000, with a visible failure state (a failed read is never shown as a blank MSRP, and the MSRP input stays disabled until its value is loaded); Product Detail still writes `msrp_cents` in its one update, enables the MSRP input only when the getter's `pricing_version` equals the version of the product it loaded (else it reloads), keeps the explicit `inventory_unit` match for MSRP edits using the unit shown beside the price, and refreshes the loaded version after every save. Role-by-screen access does not change: Quote Builder admin + rep, workbook and edit admin, history staff. The column-list drift test learns MSRP is staff-only. Touches `QuoteBuilder.tsx` (Taha's lane until 2026-12-15).
3. **Database, step 3 (a later release than step 2):** `REVOKE SELECT (msrp_cents), REFERENCES (msrp_cents) ON public.products FROM authenticated, anon` (column revoke; there is no table-wide grant to remove), keeping `UPDATE (msrp_cents)` for the admin-only save, with a `has_column_privilege` postflight. This is the step that makes "a driver gets no MSRP from the database" true.

## 2. State and failure
- **Existing rows:** no data changes. MSRP values and history rows are untouched; only who can read them changes. An MSRP change now also moves `pricing_version`, like the notes and use timing already do: an admin pricing page or price workbook opened before another admin's MSRP edit is told to reload (the same as for a notes edit). Quotes do not read `pricing_version`.
- **Timing:** two admins saving one product: the second save matches 0 rows on `pricing_version` and the page says to reload (existing behavior, now also for MSRP-only edits). Double click / retry: unchanged (the existing guard).
- **Rollout:** step 1 changes nothing the deployed app reads except MSRP history rows for drivers and applicators (they see fewer rows; the panel already handles a short or empty list). Step 3 must not ride the same release as step 2: the release migration is applied before the new frontend deploys, and installed apps keep the old bundle until they reload. Step 3's PR proves an old bundle's product read fails only on the one revoked column and the new bundle works for driver, applicator, rep, office and admin.
- **Already-downloaded data:** revoking cannot take back an MSRP already loaded into a browser before step 3. Production has no MSRP values yet, so nothing has been exposed so far.
- **Undo:** step 1: `scripts/smoke/msrp-staff-only-step1-reverse.sql` (drops the function and trigger, restores the old history rule; drivers would see MSRP history again). Safe only before step 2 ships, since step 2 screens call `get_product_msrp`. Step 3's undo is a forward fix, never re-granting the column.

## 3. Delivery
DB first (this PR, to `staging`), then screens, then the revoke in the following release. The feature stays open until step 3 is live and verified.

## 4. Proof cases (step 1; `scripts/smoke/prove-msrp-staff-only-step1-real-schema.mjs`, real migrated schema, each user signed in as `authenticated` with their JWT; anon as the `anon` role)
1. When a driver, applicator, inactive rep or anon calls `get_product_msrp`, then it is refused.
2. When an admin, rep or office user calls it, then it returns each product's MSRP (blank as null, 0 as 0) with its unit; 0 or 5001 ids are refused.
3. When a driver or applicator reads `product_change_history`, then no MSRP row comes back and every other row (including `created` rows) still does; staff see all rows; before the change everyone saw MSRP rows.
4. When an admin changes MSRP (Product Detail's direct update or the Setup workbook), then `pricing_version` moves exactly once (also with another watched field in the same save); an unchanged MSRP or an unwatched field alone does not move it; a save guarded on the old version matches 0 rows; rep, office, driver and applicator update 0 rows; out-of-range and client-set versions are refused.
5. When the file runs twice, the second run is refused; the reverse restores the old rule and drops the function and trigger.
6. (Step 3, its own PR) When a driver selects or filters on `products.msrp_cents`, then permission is denied; `PRODUCT_COLUMNS` reads and the admin MSRP save still work for every role that had them.

## Cold challenge (Astra `gpt-6.2-astra` high, 2026-12-10): 29 findings, settled
- **Fixed by redesign:** the first draft added an admin `set_product_msrp` function called after the details update. Astra showed it split one Save into two commits (#9, #12), dropped the `pricing_version` guard (#10), skipped parent-owned field handling (#11), raced on retries (#13, #14) and stored MSRP in idempotency records (#2). Replaced by the version trigger above; Product Detail keeps one save. Getter returns MSRP with its unit (#16). Table-wide revoke removed from step 3, exact grants stated (#7). Reverse script name and when it is safe (#27).
- **Disproved with evidence:** #3 (products read rule is "any active profile", so the getter shows staff nothing new); #4 (`is_admin()` checks `is_active = true`; returns a boolean from `EXISTS`); #5 (update rule is admin-only; no `INSERT (msrp_cents)` grant; prover case 4); #6 (local-database sweep above); #8 (one writer, one field name; created rows proven visible); #25 (anon tested as the `anon` role); #26 (production prerequisites checked read-only and match).
- **Carried to step 2 / step 3 requirements above:** #15, #17, #18, #19, #20, #21 (no screen access changes), #23, #24, #28.
- **Not business decisions:** #12 removed by the redesign; #21 answered by "no screen access changes"; #22 is a fact (nothing exposed in production so far). #1 (window until step 3) is the delivery order the deployed app forces; owner and timing are in the PR's Follow-ups.

## Targeted re-check of the redesign (Astra high, 2026-12-10): 10 findings, settled
- **Fixed:** getter also returns `pricing_version` (#1); preflight comment on trigger order corrected (#7).
- **Step 2 requirements (above):** version match before the MSRP input enables (#1), keep the unit match for MSRP edits (#2), refresh the version after each save (#4), keep the column out of the identity guard before step 3, and reverse step 1 only before step 2 ships (#9).
- **Disproved:** #6 — `write_product_pricing_history` writes only for cost, price, margin and rate changes; prover case 4 shows MSRP changes add no pricing-history row. #8 — no trigger function other than the history writer reads or writes `msrp_cents` (local sweep), so nothing else changes MSRP behind the `UPDATE OF msrp_cents` trigger.
- **Accepted as existing behavior, not new decisions:** #3, #5 — an MSRP edit makes another admin's open page or prepared pricing preview/workbook for that product reload, exactly as an internal-notes or quoting-notes edit already does; two admins on one product at once is rare. #10 — a driver can see the version counter move but never the MSRP; the rule is that drivers must not read MSRP.

## Open business decisions
None. "Staff" = admin, sales rep and office is the existing staff gate; editing MSRP stays admin-only as today.
