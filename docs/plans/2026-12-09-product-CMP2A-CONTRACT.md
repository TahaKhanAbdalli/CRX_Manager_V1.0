# CMP-2 package A: behavior contract (Brand vs Generic, price mode)

Written 2026-12-09 against `origin/staging` (`d417112a90`) and the live database, read-only. This contract is for package A of `docs/plans/2026-11-18-product-CMP2-BUILD-SHEET.md`. The grand plan's CMP-2 section (`docs/plans/2026-10-29-product-GRAND-PLAN.md`, Stage 5) still wins on Mason's settled decisions and acceptance.

## Facts (live, read-only, 2026-12-09)

| Fact | Value | Source |
|---|---|---|
| `active_ingredients` | 145; **0** with `canonical_ingredient_id`, **0** with `canonical_fraction` | live count |
| Parents / parents with active ingredient rows | 578 / 280 (478 `product_parent_ingredients` rows) | live count |
| Strength units in use | all 478 are `pct_ww` / `active_ingredient`; `lb_per_gal` is allowed for liquids (`chemistryFormHelpers.ts:20`) but unused | live count |
| Mode-of-action rows | 131 in `active_ingredient_modes_of_action` (ingredient level); `product_parent_modes_of_action` is empty | live count |
| Parents with a density row | 268 (`product_parent_density_values`; approved value via `_approved_parent_lb_per_gal`) | live count; `20261209100000_product_chemistry.sql:392` |
| RT-4 | `product_parents.rate_source` exists live; all 578 parents are still `legacy` | live count |
| Halex GT | approved quoting default 64 fl oz/acre (= 4 pt); actives glyphosate 20.5 %, S-metolachlor 20.5 %, mesotrione 2.05 % w/w; density 10.1814 lb/gal | live read |
| Salt and ester forms with no acid link | 31 (for example glyphosate isopropylamine salt, 2,4-D choline salt, dicamba DGA salt, triclopyr BEE) | live read |
| Acid conversion | exists: `_chemistry_convert` returns acid-equivalent amounts or `FRACTION_UNKNOWN` | `20261209100000_product_chemistry.sql:485-510` |
| Prices | `products.tier1_price`..`tier3_price` per selling unit, `current_cost`; sizes link to parents through `product_parent_members` | live columns |
| Cost visibility today | admins only, through `get_admin_cost_fields` / `withAdminCosts`; the role check pattern is `is_admin() IS NOT TRUE` → refuse | `src/lib/costFields`, `20270117130000_standing_discount_in_order_profit.sql:126` |
| Old page | `src/pages/BrandVsGeneric.tsx` reads `ingredient_map` (0 rows); route `brand-vs-generic`, roles `admin`, `sales_rep` | `src/appPages.tsx:312` |

Halex GT at 4 pt, computed from today's stored numbers: S-metolachlor matches the sheet (1.09 pt). Mesotrione gives 3.36 oz against the sheet's 3.34 oz (40 % × 9.931 lb/gal = 3.97, not the label's 4.0 lb/gal). Glyphosate cannot be computed (no acid link).

## Mason's decisions (2026-12-09, this session)

- **CMP2-1 (main vs staging):** wait for today's staging → main release. After it, the normal staging-first path applies; nothing merges into staging while the release freeze is on.
- **CMP2-2 "fill first":** link the 31 salt and ester forms to their acid, with the acid share, as a separate data job before CMP-2 code relies on it. It uses the existing admin ingredient review screen (`IngredientReviewModal.tsx`); no code needed. Entering live values needs Mason's yes on the worksheet first.
- **CMP2-3 "label":** each reference generic's strength is entered as the label's lb/gal, so the Halex GT case matches the sheet exactly.
- **CMP2-4 "pick once":** an admin picks one reference generic per chemical, once; it is saved and every comparison, for every user, builds from it. Rows show which product was used.

Earlier decisions still in force: the generic build is always the yardstick; red "Not a saving to build" when G ≥ B (2026-11-17). The rate per acre is the only editable number, as an unsaved what-if (2026-11-17). Cost, profit and margin are admin-only, server-side (2026-10-30). No silent cheapest substitution (2026-10-30).

## 1. Outcome and authority

**Result.** Choose one premix, several, or a whole category. Each row shows:
- the brand price per acre at the chosen tier (Tier 1 by default);
- the cost of rebuilding the same acid-equivalent amounts from the saved reference generics;
- "Build saves $X/acre (Y% off the brand price)", or red "Not a saving to build" with $(G − B).

Search by ingredient through its acid; filter by mode-of-action group.

**Smallest change, reusing existing paths:**

1. **New table `cmp_reference_generics`:**
   - columns: `acid_ingredient_id` (PK, references `active_ingredients`, must be an acid/parent form or an ingredient with no salt link), `product_id` (the sellable size), `row_version`, `set_by`, `set_at`;
   - RLS on, with `SELECT` for `admin` and `sales_rep` and no direct write policy;
   - why a new table: no existing row holds "the reference generic for a chemical". `product_parent_cost_reference` maps a parent to its own cost size, not a chemical to a generic.
2. **New write RPC `set_cmp_reference_generic(p_acid_ingredient_id, p_product_id, p_expected_row_version, p_idempotency_key text DEFAULT NULL)`:**
   - admin only, `SECURITY DEFINER`, `search_path = public, pg_temp`;
   - clearing a reference is the same RPC with `p_product_id` NULL;
   - each change is logged to the existing activity log.
3. **New read RPC `get_brand_vs_generic(p_parent_ids uuid[], p_category text, p_tier int)`:**
   - `SECURITY DEFINER`, granted to `authenticated`; refuses unless the caller is `admin` or `sales_rep`;
   - returns per premix: the approved quoting-default rate and unit; each active with its acid-equivalent lb/gal, computed by `_chemistry_convert` and `_approved_parent_lb_per_gal` (or the stored `lb_per_gal` strength); the reference generic per acid with its size, strength and tier price; and the brand's tier price;
   - returns exact numerics; the screen rounds to whole cents only for display.
4. **Cost fields** (cost/acre on both sides, plus the `current_cost` of each component) are added to the result **only when `is_admin()` is true**, decided inside the RPC. A sales rep's result has no cost keys at all.
5. **New page** replacing `BrandVsGeneric.tsx` at the same route and menu entry.
   - It makes no write except the admin "set reference" control.
   - It touches no quote screen and no `components/ui` file.

**Files expected:**
- `supabase/migrations/<stamp>_cmp2_reference_generics_and_read.sql`, with a `docs/changelog.d/` record;
- `src/pages/BrandVsGeneric.tsx`, rewritten, plus a small `src/components/brandVsGeneric/` folder;
- `src/lib/brandVsGeneric.ts` for the pure arithmetic, with tests;
- `src/types/index.ts`.

All are Sol-listed (database, money display).

**Who may act:**

| Action | admin | sales_rep | others |
|---|---|---|---|
| Read a comparison (prices) | yes | yes | refused by the RPC |
| See cost, profit, margin | yes | no (keys absent) | — |
| Set or clear a reference generic | yes | refused | refused |
| Edit the rate (what-if) | screen only, never sent | screen only | — |

**Locators vs server-derived values.**
- `p_parent_ids`, `p_category` and `p_tier` are locators only. The server derives every strength, density, price, rate and reference itself. `p_tier` must be 1, 2 or 3.
- For the write: the server checks that `p_product_id` is an active sellable; that its parent has exactly one active ingredient; that this ingredient is the acid itself or one of its salt or ester forms; and that the parent has a usable strength. Otherwise it refuses, naming the reason. The actor always comes from `auth.uid()`.

## 2. State and failure

**No automatic record changes.** The page never changes a price, rate or catalog value. The only write is the admin's explicit reference pick.

**Rules that always hold:**
- **One reference per acid.** Enforced by the primary key.
- **Equivalence warnings:** a premix ingredient whose form differs from the reference's form (salt vs ester vs acid) shows a warning and is never silent. Formulation, safener and built-in surfactant, premium quality (D-O), adjuvants excluded (D-P) and RUP-never-verified are shown as fixed warnings.
- **Incomplete rows.** A row is incomplete if any of these is missing: an active, a strength, a density (when the strength is `pct_ww`), an acid share (when the forms differ), a reference generic, a tier price, or a positive rate.
  - An incomplete row shows what is missing and is left out of complete-deal ranking.
  - One bad row never hides the others.
- **Deactivated reference.** A deactivated reference product keeps its identity and makes the comparisons that use it incomplete until replaced. Zero stock alone does not.

**Existing rows.**
- `cmp_reference_generics` is new and starts empty. Every comparison reads "No reference generic chosen for <acid>" until an admin picks.
- The data job (CMP2-2 and CMP2-3) is what fills the acid links and label strengths. Read-only proof before the build relies on it:
  - `select count(*) from active_ingredients where status='active' and name ~* '(salt|ester)' and canonical_fraction is null` returns 0 for the forms on the worksheet;
  - Halex GT's three references are saved with `lb_per_gal` strengths.
- **Rollout.** The deployed app never calls the new RPCs. The old page keeps reading `ingredient_map` (empty) until the page PR lands. `ingredient_map` is untouched; CLN-2 drops it later, with Mason's yes.

**Readers of changed reference values.** The new table is read only by `get_brand_vs_generic`. Nothing past-work (invoices, quotes, reports) reads it, and no snapshot is needed.

**Timing.**
- **Double click or retry on "set reference":** same idempotency key → same result, one row, one log entry.
- **Two admins pick different references for one acid:** `p_expected_row_version` makes the later save refuse with "changed by someone else, reload". Nothing is lost silently.
- **Stale read after a reference change:** the next refresh shows the new reference. The screen never caches a cost across a refresh.
- **Late response after switching tier:** the screen ignores responses for a tier or selection that is no longer current.

**Undo and history.** Changing a reference back is another pick. The activity log records the actor, the old and new product, and the time. There are no receipts.

## 3. Delivery

1. **Data job:** a worksheet of acid links and shares, plus label lb/gal for the chosen references.
   - Mason's yes comes first; the values are then entered through the existing admin screens, not by SQL.
   - Read-only proof afterwards.
2. **PR 1, database only:** the table, the write RPC, the read RPC, grants and the changelog. It works with the deployed app, which calls none of it.
   - Recovery: drop the two functions and the empty table in a follow-up migration.
   - Gates: Luna, Sol, `/security-review` and the migration-apply gate. It is applied live before the page PR merges.
3. **PR 2, page:** merges only after PR 1 is live. Gates: Luna, Sol, `/security-review` and browser proof.

All PRs target `staging` after today's release is out, and nothing merges into staging during the freeze.

## 4. Proof cases

The expected results come from the label, the sheet and Mason's rules.

| # | When … | Then … | Proof, where |
|---|---|---|---|
| P1 | Halex GT at its 4 pt default, with references generic Roundup 5.4 (label 4 lb ae/gal), generic Callisto (4 lb/gal) and generic Dual S Moc | 33.44 oz, 3.34 oz and 1.09 pt | RPC call + browser, local DB with the same values |
| P2 | brand $10/acre, build $8/acre | "Build saves $2.00/acre (20% off the brand price)"; $16 per equivalent premix gallon at 2 qt/acre and $20/gal | `brandVsGeneric.ts` test + browser |
| P3 | brand $8 vs build $10, and brand $10 vs build $10 | red "Not a saving to build", $2.00 and $0.00, no percent | same |
| P4 | brand price 0 | dollar difference shown, percent "unavailable" | test |
| P5 | Resicore REV missing one ingredient, or a premix with no reference for one acid | row incomplete, names the gap, excluded from ranking; other rows still show | RPC + browser |
| P6 | rate edited to 0, negative or blank | "Comparison rate required"; no benchmark; reset restores the default; nothing is written (no network write) | browser + network log |
| P7 | sales rep calls `get_brand_vs_generic` directly | no cost, profit or margin keys anywhere in the JSON | SQL as `sales_rep` + browser network tab |
| P8 | sales rep or other role calls `set_cmp_reference_generic`; a role with no access calls the read RPC | refused | SQL as each role |
| P9 | admin sets a reference to a premix, an inactive product, or a product of another chemical | refused with the reason | SQL as admin |
| P10 | same idempotency key twice; two admins with a stale `row_version` | one change; second refused | SQL |
| P11 | switch Tier 1 → 2 | price columns change; cost columns (admin) do not | browser |
| P12 | ester premix vs amine reference; safened vs unsafened pair | warning shown | browser |
| P13 | whole category selected, sorted by savings | the same best complete deal at any page size; total/visible counts shown | browser |
| P14 | reference product deactivated | dependent rows incomplete, identity still shown; a zero-stock active reference still works | SQL + browser |

## Open business decisions

None after CMP2-1 to CMP2-4. Mason picks the reference generics themselves, once, from a pre-filled list, after PR 1 is live. That is data entry, not a design choice.

## Challenge round 1 (Astra, high, 2026-12-09): 43 findings, settled

The full output is kept outside the repo. Each finding is either settled below by a contract change or evidence, or sent to Mason as CMP2-5 to CMP2-7.

**Contract changes (they replace the matching text above):**

1. **Package A carries no cost data at all (#26, #27, #29, #31-33).**
   - A is the price-mode page only. Cost, profit and margin arrive in package B, as the build sheet already splits them.
   - This removes the new cost-read route and the role-switch leak from A.
   - The reference table gets **no** direct `SELECT` policy. It is read only inside the RPCs.
2. **Halex GT check inputs (#1, #2).**
   - The sheet's 33.44 / 3.34 / 1.09 figures follow from label lb/gal on the **premix** too: Halex GT 2.09 lb/gal glyphosate ae, 2.09 S-metolachlor and 0.209 mesotrione. 0.5 gal × 2.09 ÷ 4 × 128 = 33.44 oz, and 0.5 × 0.209 ÷ 4 × 128 = 3.34 oz.
   - So the CMP2-3 "label" entry covers the premixes being compared, not only the references.
   - P1's inputs are those label values, each confirmed on the label before entry.
3. **The conversion has distinct outcomes (#3, #9).** The RPC classifies each active as one of:
   - `ae_known` (stored acid equivalent, the acid itself, or a linked salt with its share);
   - `no_acid_link`;
   - `share_unknown`;
   - `no_density` (only when a `pct_ww` liquid needs one).
   Each non-`ae_known` outcome is a named gap. Dry products (weight per acre, `pct_ww`) compare by weight with no density.
4. **Prices and units (#7, #8).**
   - Every price is turned into price per gallon (liquids) or per pound (dry) of the **named size**, using that size's container size and unit.
   - The row shows the size used. The brand size follows CMP2-5.
5. **Inspectable rows (#10).** Each component shows:
   - target lb ae/acre;
   - reference product and size;
   - strength and basis;
   - quantity and unit per acre;
   - price per acre.
6. **Exact math on screen (#11, #12).**
   - The screen keeps decimal strings and does its arithmetic in exact decimal; component totals are not summed from rounded cents.
   - Display distinguishes "$0.00 saving" from "unavailable"; the red test uses the exact values, not the rounded ones.
7. **Price provenance (#13).** Each price shows its source date where one exists (`cost_updated_date` is not a price date). Otherwise "date unknown".
8. **Missing actives (#5).**
   - A premix is "chemistry complete" only when its active count matches the EPA registration's actives (DM-4 data) where that exists.
   - Otherwise the row says "ingredient list not confirmed" and stays out of complete-deal ranking. **MISSING-EVIDENCE → proof case P15** (Resicore REV) before the build relies on it.
9. **The reference must be a generic (#6).** The setter refuses a product whose parent is not marked generic. Proof case P16 checks that the catalog has such a mark; if none exists, a reviewed list of allowed reference parents is used instead.
10. **Invalid references beyond deactivation (#34).** Every read re-validates the pick:
    - active;
    - one active ingredient of that acid;
    - a usable strength;
    - a usable density when needed.
    A failure shows "reference no longer valid: <reason>".
11. **Writes (#35-38).**
    - The table keeps one row per acid forever. Clearing sets the product to NULL, and `row_version` only grows.
    - The idempotency key is stored with the result: a replayed key returns the original result before any version check.
    - The log records the acid, old product, new product, revision and actor.
    - The control sits on a separate admin "Reference generics" panel, labelled as applying to every comparison, not on a premix row.
12. **Screen state (#21-25, #28, #30).**
    - The page has a search and category picker backed by one read RPC that lists eligible premixes and acids.
    - Category means "every active parent in that category with at least one active ingredient".
    - IDs and category are mutually exclusive; duplicates and unknown IDs are ignored and the result reports them.
    - The RPC returns the whole matching set in one response, with a server cap that refuses rather than truncates.
    - Every request carries a sequence number; only the latest response is shown.
    - A failed read shows an error, never "incomplete".
    - A rate edit is keyed to parent and unit, survives tier changes, and is dropped with a notice if the default unit changes.
    - Warnings come from the product's own data where it exists (form, safener field). Otherwise they are stated as "not checked".
13. **Order and rollback (#39-42).**
    - P1 runs on the local database with test picks. Live picks are made after the page ships, through the admin panel.
    - Rollback: hide the page and revoke the RPCs. Never drop the table once a pick exists; dropping it needs Mason's yes as a deletion.
    - Before PR 1: re-verify the release (main = staging) and Taha's open work.
    - Final proof: an admin picks a reference on staging; a separate sales-rep login then sees the same comparison and no admin panel.
14. **Data checks (#15-20).**
    - Density counts only approved rows (`review_state='approved'`, through `_approved_parent_lb_per_gal`).
    - The data-job proof is an explicit list of ingredient IDs with expected acid and share, not a name pattern.
    - Mode-of-action groups are looked up through the acid, so a salt uses its acid's groups (P17).
    - Each worksheet entry lists the products it affects, shown in the admin screen preview, before Mason's yes.

**Suggestion #43:** adopted in part (one private mapping per acid, smaller A).

## Mason's decisions after challenge round 1 (2026-12-09)

- **CMP2-5 "cheapest":** on both sides, each product's price is its active size with the lowest price per gallon (liquid) or per pound (dry) at the selected tier. The admin picks the reference generic **product (parent)**, and its cheapest active size is used automatically. Every row shows the size used. A size with a missing or zero price, or no container size, is skipped. If no size qualifies, the row is incomplete ("no priced size"). Ties go to the lowest product id, so the choice is stable. The reference table therefore keys acid → parent, not acid → SKU (this replaces "product_id (the sellable size)" above). Validity checks run on the parent; the size is chosen at read time.
- **CMP2-6 "approved", and it follows future rate changes:** the page saves no rate. Every read takes the current approved quoting default (`product_rates`, `status='approved'`, `is_quoting_default`). A rate adjusted later shows on the next load. The row is labelled "approved rate". RT-4's cutover needs no change here. Proof case P18: change an approved default on the local database and reload; the row uses the new rate.
- **CMP2-7 "one per chemical":** one pick per acid. A premix form that differs from the reference's form (for example 2,4-D amine against an ester reference) is still compared on equal acid amounts and shows the warning "Form differs: premix uses <form>, build uses <form>. Not a like-for-like swap."

## Targeted re-check (Astra, high, 2026-12-09): 20 findings, settled

This is the single re-check `plan-contract` allows. There is no further loop.

- **#1 → Mason, as CMP2-8:** whether label lb/gal replaces the stored % on live **premix** records as well.
- **#2:** "chemistry complete" means the set of acids on the EPA registration equals the set of acids on the parent, not just the count. P15 adds an equal-count, wrong-ingredient case.
- **#3 premixes:** a premix is any active parent with **two or more** active ingredients, or any parent in the chosen category with **zero** ingredients. The zero case is shown as "no chemistry entered" and never ranked. Single-ingredient parents are never rows.
- **#4 no cap:** the RPC returns the whole category. The largest category is in the hundreds, and the rows are small. The picker uses a separate light list call.
- **#5 admin panel:** a read RPC `list_cmp_reference_generics()` (admin only) returns, for every acid, the current pick (or none), the `row_version`, and the eligible parents.
- **#6:** the generic/allowlist check is re-run on every read, like the other validity checks.
- **#7, #8 prices:**
  - A size is skipped when its price is missing or ≤ 0, its container size is missing or ≤ 0, or its unit does not convert.
  - The denominator is the size's total quantity per selling unit (container size × units per case where recorded). P19 checks this against the live catalog before the build relies on it.
- **#9 exact comparison:** comparisons are made by cross-multiplying exact decimals (a/b < c/d ⇔ a·d < c·b). Nothing is rounded before the final display. Ties are broken by the lowest product id.
- **#10 rate edits:**
  - An edited rate is labelled "what-if rate (approved: X)", never "approved rate".
  - Reset restores the newest approved default.
  - A refresh keeps the edit and shows the new approved value beside it.
- **#11:** P18 adds a check that every compared parent has exactly one approved quoting default (the unique index `uq_product_rates_one_default` already guarantees at most one). With none, the row reads "no approved rate".
- **#12 idempotency:** the key is stored with the actor and a hash of the request. Replaying the same actor and request returns the original result; any other reuse is refused.
- **#13 rows exist up front:** the migration creates one row per acid in advance (product NULL, `row_version` 1). New acids are added by the RPC on first use, inside a lock (`INSERT … ON CONFLICT DO NOTHING`, then `SELECT … FOR UPDATE`). So the first-pick race is an ordinary version conflict.
- **#14:** a fifth outcome, `no_strength`.
- **#15 mode of action:** the filter matches a product if the salt **or** its acid carries the group.
- **#16 dry products:** compared per pound of premix ("benchmark per equivalent premix lb"). P2b covers a dry fixture.
- **#17 proof table corrected:**
  - P4 becomes a unit test only.
  - P11 becomes "tier switch changes prices".
  - P14 becomes: "picked parent deactivated → incomplete; one size deactivated → falls to the next cheapest size".
  - P7 adds: an **admin** price-mode response has no cost keys.
- **#18 two expectations:** P1 checks the raw amounts (33.44 oz exact, 3.344 oz, and Dual from its label lb/gal, once read) and, separately, the displayed values (33.44 oz, 3.34 oz, 1.09 pt).
- **#19 release check:** before PR 1, confirm that the named release PR merged to main and deployed, not that main equals staging.
- **#20 earlier findings #4 and #14:**
  - #4 was settled by Mason as CMP2-7.
  - #14 by CMP2-6 plus P18 (#11 above).

## Mason's decision CMP2-8 (2026-12-09): "label everywhere"

- Every product compared on this page, premixes and references alike, carries its label lb/gal per active wherever the label states one, entered from that label. Halex GT comes first: glyphosate 2.09 lb **acid**/gal, S-metolachlor 2.09, mesotrione 0.209.
- Where a label states no lb/gal, the page uses % × the approved density and marks that figure "calculated".
- These are edits to shared chemistry records. They go through the existing admin chemistry screens, with the affected-products preview checked before each save, as part of the worksheet.
- P1 uses these label values.

The contract is now settled. The build waits for: the release (named release PR merged and deployed), the worksheet entries (Mason's "worksheet yes"), and then PR 1.

## Mason's decisions CMP2-9 / CMP2-10 (2026-12-09)

The live `_edit_active_ingredient` refuses acid-field edits on any ingredient an EPA-numbered product uses (D-Z), and all 280 products with chemistry are EPA-numbered. So the worksheet cannot go through the screens.
- **CMP2-9 "one-time update":** acid links, acid shares, new acid records and the Glufosinate rename ship as one reviewed, ingredient-only data migration. No product row changes.
- **CMP2-10 "label corrections":** a new admin-only "correct from label" action for EPA products (label link required as evidence, logged; a later EPA refresh shows the difference for review instead of overwriting). It gets its own `plan-contract` in a fresh session. Part B and the label lb/gal ("label everywhere") are entered through it once it is live.
