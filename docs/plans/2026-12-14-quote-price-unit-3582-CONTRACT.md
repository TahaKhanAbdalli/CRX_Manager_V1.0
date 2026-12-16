# Quote line price unit follows the line math (#3582) — behavior contract

Read at `origin/staging` d372c5e869 (2026-12-14).

## Facts (with sources)

- The Quote Builder line has a "Price unit" dropdown (`src/pages/QuoteBuilder.tsx`, `linePrice`) that sets only `price_unit`.
- The line math ignores `price_unit`: `recalcItem` in `src/lib/quoteCalc.ts` prices `price_per_unit × quantity`, the quantity counted in the product's stock unit (`stockUnitOf`: `inventory_unit`, `unit_size` fallback for liquid/dry). `save_quote` (`20270426170000_quote_sales_rep.sql`) stores the line's price, quantity and total and stores `price_unit` as given; nothing on the server reads it for money.
- Example (issue #3582, Sol 2026-12-14): 10 gal at $10 with "/ Qt" picked saves $100 while the PDF says "$10.00/Qt" (customer reads 40 qt × $10 = $400).
- Readers of `quote_items.price_unit`: the quote PDF (`src/lib/quotePdf.ts`, label only), quote versions (`_create_quote_version_owner_impl`, copied), rollover/template copies (copied), and Schedule job (`_create_job_from_quote_section_replay_impl_20261015`, `20270428130000`): copies `COALESCE(price_unit, unit_size)` into `job_chemicals.unit` next to a quantity counted in the stock unit. A wrong label therefore also mislabels the job's billing unit.
- Live read-only check (production, 2026-12-14): 47 quote lines, all on drafts, 0 whose `price_unit` differs from the stock unit. All 820 active products have an `inventory_unit`.
- New lines and Duplicate already default `price_unit` to `inventory_unit` (`src/lib/quoteProductLine.ts`, PR 7).

## Outcome

A quote line's price is always per the unit its quantity and total are figured in. The rep can no longer pick a different price unit; the line shows that unit as fixed text. The PDF, the saved line and the job made from it all carry that same unit. No price is converted, no total changes, no database change.

Smallest change, one shared place: `recalcItem` sets `price_unit = stockUnitOf(product)` on every line it prices, including a line saved with none. New lines (`assignQuoteProduct`) start from the same helper; Duplicate keeps staging's own line (the copy names the stock unit, since it is repriced at today's catalog price). QuoteBuilder replaces the dropdown with the fixed label. A saved line loads with the unit its saved quantity was counted in: its own `unit_size` snapshot (set from the stock unit when the product was picked), else today's stock unit; a line saved with no unit gets it too (Mason, 2026-12-14). The PDF prints the quantity and the price in that one unit. Files: `src/lib/quoteCalc.ts`, `src/lib/quoteProductLine.ts`, `src/lib/quotePdf.ts`, `src/lib/quoteProgramImport.ts` (type only), `src/pages/QuoteBuilder.tsx`, tests.

Authority: unchanged (who may edit or save a quote is not touched).

## State and failure

- Rule that always holds after this change on every screen path: `price_unit` printed and saved = the unit `total_units_needed` is counted in.
- Existing rows: none mismatched live (query above; also all 47 lines' `unit_size` equals the product's stock unit and none has a blank price unit). A saved line that ever did differ shows and prints its quantity unit on next load; its price and total are untouched (they were already per that unit). The database row keeps its old label until the next save, so Schedule job could still copy it before then (follow-up below; 0 such rows live).
- Rollout: an already-open old tab can still send a picked unit until reloaded. The server does not check it (see Follow-up). Exposure is small: 0 mismatched lines exist and old tabs refresh on deploy.
- No timing, undo or automatic record changes.

## Delivery

Screen-only PR into `staging`. No migration.

## Proof cases

1. When a line for a 10-gal product is priced at $10 with `price_unit` "qt", then after `recalcItem` the total equals price × quantity counted in the printed `price_unit` (unit test; fails before the fix: $100 vs 40 qt × $10).
2. When the rep opens a line on the Quote Builder, then there is no price-unit control, and the label reads the product's stock unit (browser test).
3. When a saved line carries a different `price_unit` (seeded) and the quote is opened, saved and the PDF made, then the saved row and the PDF both print the stock unit and the total is unchanged (browser test, local DB).

## Follow-up (not in this PR)

- Server check: `save_quote` could refuse or overwrite a `price_unit` different from the product's stock unit, so a stale tab or direct API call cannot mislabel. Needs a `save_quote` re-emit (Taha's lane); logged as a known-issue follow-up.

## Business decisions

- **Lines saved with no price unit (bulk import, templates) — Mason, 2026-12-14: A, fill in the stock unit.** The line's total is already figured per the stock unit, so this makes the label match the money and gives Schedule job the right unit. Option B (leave blank and refuse Save/Schedule until the product is re-picked) was declined. Bulk import ignoring a CSV price-unit column is fixed separately (#3931).

Other than that, none. The issue allows either converting or limiting; limiting changes no money and matches every downstream reader. Converting would need `save_quote`, Schedule job and invoices to learn unit conversion, which is a larger money change.

## Challenge (Astra gpt-6.3-astra high, 2026-12-14, 70 findings) — how each group was settled

- Catalog unit changed after quoting (2, 3, 37): corrected — load uses the line's saved `unit_size` snapshot, not today's product. Live: all 47 lines' snapshot equals the stock unit.
- PDF quantity and price from different sources (9): corrected — both print the line's price unit.
- `assignQuoteProduct` and Duplicate set the unit their own way (10, 11): corrected — both use `stockUnitOf` / `recalcItem`.
- Program import typing (12, 63): corrected — its line type allows a string unit; its test now expects the dry product's "Lb".
- Server enforcement, stale tabs, concurrent saves, Schedule job fallback, versions/rollover copies of old labels (1, 24–26, 39, 41, 44–47): not in this screen PR; recorded as `docs/manual/known-issues.d/2026-12-14-quote-price-unit-server-check.md`. Refuted as a live risk by the read-only queries: 0 mismatched or blank units, all lines drafts.
- Confirmation tied to cents only (31, 32): needs a unit change on a confirmed line; impossible from the screen after this change and 0 such rows live.
- Job cent rounding of sub-cent prices (33): pre-existing and unrelated; the save check already refuses prices with more than two decimals (`quoteSaveCheck.ts`).
- Proof gaps (54, 57, 61, 62): unit test asserts the exact unit, quantity and total ($100) and fails before the fix; a rate-figured case keeps the 3.68 gal × $139.50 = $513.36 total; the browser test reads the real downloaded PDF.
- Seed/each with no inventory unit, blank units, unit_size fallback (13, 16, 17, 36): live has no active product without an inventory unit; the helper is the one the money math already uses, so label and math cannot disagree.
- Undo, rollback, RLS, rep vs admin data (28–30, 50, 52): no authority, undo or stored-data change; rollback is a code revert.
- DECISION 70 (screen-only vs full server fix): technical scope, not a business choice — the issue asks for either "converts" or "limited to units the calculation uses"; this delivers the latter and names the server check as a follow-up.
- Bulk import (Luna round 1 LOW, then Sol round 1 HIGH): stamping the stock unit on imported lines was tried and taken out. The importer ignores a CSV price-unit column, so a stamped unit would certify a per-quart CSV price as per gallon for field invoicing; with no unit saved, field invoicing refuses that price. Bulk import stays as on staging; its problems are a follow-up issue.
- Catalog stock unit changed after a quote is saved (Luna round 2 MED): pre-existing money error on staging (the math already counts the new unit against the kept price); this change only makes the label match. Follow-up #3926.
- Lines saved with no price unit (Sol round 2 HIGH): the first build named the stock unit on load and on recalculation for every line, which would vouch for an unchecked bulk-imported price. Now only a stated unit is corrected; a line with none keeps none, as on staging (unit test plus a screen test).
- Duplicate of a line saved with no unit (Sol round 3 HIGH): the first build dropped Duplicate's own unit line and relied on `recalcItem`, so a copy of a blank-unit line stayed blank and Schedule job fell back to the container size. Duplicate's line is restored as on staging; a screen test covers it. Rounds 1–3 all concerned when a line names its unit; each fix moved the change back toward staging behavior.
- Sol round 4 HIGH (removing the picker left blank template/import lines with no way to name their unit, so Schedule job fell back to the container size): rounds 2 and 4 pulled opposite ways on the same question, so the stop rule sent it to Mason. His answer (A, 2026-12-14) fills the stock unit in on load and on recalculation.
