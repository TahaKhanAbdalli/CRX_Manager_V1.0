# Behavior contract: supplier quote 40% jump check uses the approved package quantity (#2561)

Read at `origin/staging` 0cb805edc9.

## 1. Outcome and authority

- Outcome: on Supplier Pricing › a pending import's review, the "Check this price" warning (Mason 2026-11-25: warn, never block, when a quote is more than 40% above or below the link's current approved price per unit) compares exactly, even when the new quote's package size differs from the approved one and the price per unit is only a few cents.
- Fact: `get_supplier_market_evidence` (newest body 20260720230000:1034) returns, per active link, the current approved observation's `quoted_package_cost_cents` and the rounded `normalized_cost_cents = round(cost_cents / package_quantity / inventory_units_per_supplier_unit)`, but not `package_quantity`. The screen (`priceJumpText`, `src/pages/SupplierPricing.tsx:172`) infers the package size from the rounded per-unit price (shortcut comment pointing at #2561).
- Change: the function adds one output field per supplier, `quoted_package_quantity` (the same observation's `package_quantity`, as exact text). Same observation, same link, so the same supplier unit and conversion: per-unit cost ratio = `(row_cost / row_qty) / (approved_cost / approved_qty)`. The screen warns when `row_cost × approved_qty × 10 > approved_cost × row_qty × 14` (more than 40% above) or `< … × 6` (more than 40% below), in exact integers (both quantities read as scale-8 integers by the existing `supplierUnitCostCents` parser). When the field is missing or unreadable (old database, or a quantity of 10^7 or more), the current inference stays as the fallback.
- Authority unchanged: `SECURITY DEFINER`, `AUTH_REQUIRED`, `ADMIN_REQUIRED`, grants re-asserted as today. No screen value reaches the server for this; it is read-only.
- Other readers: `get_product_price_history` (20270418100000:209) and the cost-basis phase 2 function (20260722015019:1561) pass `->0` through as JSON; one added key is harmless. `normalizeEvidence` (`src/lib/supplierPricing.ts:283`) spreads unknown keys through.
- Function already live and only gains an output field: one PR (DB-first exception, PR #1643).

Files: new migration (re-emit of `get_supplier_market_evidence` with the one extra key) + `docs/changelog.d/` + migration record, `src/lib/supplierPricing.ts` (type), `src/lib/supplierUnitCost.ts` (export the exact quantity reader), `src/pages/SupplierPricing.tsx`, tests.

## 2. State and failure

- Existing rows: every observation has `package_quantity numeric(20,8) NOT NULL DEFAULT 1 CHECK (> 0)` (20260718225511:258), so the field is never null for a returned supplier.
- Rollout: the deployed screen ignores the new key; the new screen against the old database falls back to today's inference.
- Warning only; approval is never blocked; nothing is written. No timing, undo or history effects.

## 3. Delivery

One PR into `staging`. Live apply needs Mason's yes; staging frozen until v0.3.0 ships.

## 4. Proof cases

1. When the approved quote is $40.00 for 2000 lb (2 cents/lb) and the new quote is $30.00 for 1000 lb (3 cents/lb, +50%), the warning shows "more than 40% above". And a new $1.45 / 100 lb vs an approved $2.00 / 200 lb (1.45¢ vs 1.00¢ per lb, +45%) warns; today it is missed, because both per-unit prices round to 1¢ and the inferred package check fails on the different size. Unit test.
2. When the approved is $40.00 / 2000 lb and the new is $27.00 / 1000 lb (2.7 cents/lb, +35%), no warning, even though the rounded per-unit cents (3¢ vs 2¢, +50%) would warn today. Unit test.
3. Exactly 40% above ($28.00 / 1000 lb vs $40.00 / 2000 lb) does not warn (strictly more than 40%). Unit test.
4. When `quoted_package_quantity` is absent, the current behavior and its existing tests are unchanged. Unit test.
5. The migrated function returns `quoted_package_quantity` equal to the observation's `package_quantity` text for an admin, and still refuses a non-admin with `ADMIN_REQUIRED`. Proof: SQL against the local migrated database.

## Open business decisions

None (the 40% rule and warn-not-block are Mason's 2026-11-25 decisions).

## Luna round 1 (2026-12-09)

- MED fixed: an approved observation may be in a different unit from the pending row (the old import accepted a supplied unit), so the function also returns `quoted_price_unit` and the exact comparison runs only when the two units match (trimmed, case-insensitive); otherwise the previous inference stays. Test row 7.

## Challenge (Astra `gpt-6.2-astra` high, 2026-12-09, 20 findings) and settlement

- Fixed: #4 when the package prices are what show the swing, each is named with its own size ("$1.45 for 100 lb vs $2.00 for 200 lb"); #5 the exact comparison is final (no fallback to rounded cents once both sizes are known); #16 tests cover both directions, exactly 40% each way, and the case where rounded cents would wrongly warn.
- Unchanged behavior, kept: #6 which rows get a warning; #9-#12 when "current approved" is read and loading/failure handling (the evidence query and workspace path are untouched).
- Live read 2026-12-09: 10 current approved observations, all `package_quantity` 1.00000000 as scale-8 text; none at or above 10^7.
- Named limits (follow-ups, not regressions): #1-#3 package sizes or conversion factors of 10^7 or more fall back to the current inference or no warning (the existing parser's range); #7 the observation's own `price_unit` is not compared with the pending row's; #8 legacy observations that defaulted to quantity 1; #13 bigint cents above JavaScript's safe-integer range.
- Declined: #20 a server-computed direction per review row (a second copy of the current-observation query).
