# Behavior contract: add a crop program to a quote (Quote Page Upgrades PR 2, F1)

Source of scope: [master list v3](2026-12-07-quote-page-master-list.md) › PR 2, and [action plan](2026-12-07-quote-builder-action-plan.md) › PR C2. Facts read on `origin/staging` at `4027407cd2` (2026-12-10) and live read-only. **v2:** Astra `gpt-6.2-astra` high cold challenge, 63 findings, settled below (see "Challenge log").

## Facts

- Crop programs are JSON in `app_settings` (`setting_key = 'crop_programs'`), written by `src/pages/CropPrograms.tsx`. Item shape: `product_id, product_name, rate, rate_unit, section_name, notes`.
- Read access (`20270311020000_scope_app_settings_browser_reads.sql`, `settings_select`): active admins and active sales reps may read `crop_programs`. Other roles get no rows (no error).
- Live, read-only 2026-12-10: 1 program (active), 5 items, units `oz` ×4 and `Dry oz` ×1, all rates numeric, **all 5 product IDs no longer exist in `products`**. Today's only program imports nothing until an admin re-links its products on the Crop Programs page.
- `unit_conversions` live: `Dry oz` (dry, 1), `Ea`/`Unit` (both, 1), `fl oz`/`oz`/`Oz` (liquid, 1), `g` (dry, 0.03527396), `MG` (dry), `Lb`/`LB` (dry, 16), `Gal` (liquid, 128), `Pt` (liquid, 16), `qt`/`Qt` (liquid, 32). Case variants carry equal factors. `getConversionFactor` silently returns **1** for an unknown unit (`src/lib/quoteCalc.ts`).
- The Jobs loader `programItemToChemRowSeed` runs `reconcileChemAutofillUnits`, which re-expresses unit and price in the rate's unit; quote lines convert rate → stock unit inside `recalcItem`. Feeding a Jobs seed into a quote line converts twice (16× to 128× off). **Forbidden here.**
- Hand path: `assignProduct` (`QuoteBuilder.tsx` ~2226) maps product → line fields, then `recalcItem`; the rep types rate, unit and acres through `updateItem` → `recalcItem`. It also serves product swaps, the "keep picker open" flow and acre-review flags.
- Rate-unit picker: `rateUnitOptionsForProduct(conversions, product_form, inventory_unit)` (`src/lib/units.ts`). A product with no form gets every unit.
- The page loads **active** products only; `referenceDataReady` gates repricing.
- Editing: `canEdit` (status `draft`/`revised`, not draft-locked); "Add a section" shows when not `readOnly`.
- New sections save through the existing `save_quote`; nothing new on the server.

## 1. Outcome and authority

- **Outcome:** on a quote being edited, the rep picks a saved crop program, sees a preview, confirms, and the program's passes land as new **Just quoting** sections, priced exactly as if the rep had added each line by hand, unsaved until Save.
- **Design (one preview result, one append):**
  - `src/lib/quoteProgramImport.ts` (+ test, pure): a **strict** program parser (its own; `parseCropPrograms` is left unchanged for Jobs), the row check, pass grouping, and one ordered result: passes, accepted line drafts, skipped rows with reasons.
  - `src/lib/quoteProductLine.ts` (+ test, pure): the field mapping `assignProduct` does today, moved out unchanged so both the hand path and the import use it. Picker open/close and the swap-only flags (acre review on product change) stay in `assignProduct`.
  - `src/components/quotes/AddCropProgramDialog.tsx` (+ test): program list, preview, acres box, Confirm.
  - `QuoteBuilder.tsx` (**last, after #3447, #3403 and #3409 land or are rebased on**): an "Add a crop program" button beside "Add a section" under the same condition; `assignProduct` uses the shared mapping; the append is one functional `setSections` update.
  - Help text: `src/pages/GettingStarted.tsx` "Use crop programs" (it says quotes cannot load a program) and any Crop Programs page wording; says programs load on jobs and quotes, and that a skipped product is fixed by an admin re-linking it in Crop Programs.
  - No quote file imports anything from `cropProgramHelpers.ts`, `chemCalculator.ts` or `recipeHelpers.ts`.
- **Who:** anyone who may edit this quote today (`canEdit` and not `readOnly`) and can read `crop_programs` (active admin, active sales rep). `save_quote` enforces quote edit rights as today. Program data is a template; price never comes from it.
- **Values the screen sends:** the same fields a hand-added line sends. `price_override` null, no saved IDs, no price confirmation, no quote-time cost.

## 2. State and failure

### Program list states
- Loading shows skeletons and announces "Loading saved programs…" without flashing the empty state.
- A failed read shows "Saved programs could not be loaded." with a "Try again" button.
- Unreadable stored data shows "Saved programs could not be read. Ask an admin to check Crop Programs."
- An empty list shows "No saved crop programs." Admins see "Build one under Crop Programs." and the "Open Crop Programs" link. Other users see "Ask an admin to build one under Crop Programs."
- Each active program (`is_active === true`) shows its name, crop and season. A program missing an id, or with a duplicate id, is chosen by its position in the list, never by "first match".
- Malformed programs are skipped. The list or empty state shows "1 saved program could not be read. Ask an admin to check Crop Programs." or "N saved programs could not be read. Ask an admin to check Crop Programs."

### Row check (first failing check wins, in this order)

Each skip appears under its pass as `Item N · <saved name> · <reason>.` The saved name is omitted when unavailable.

Unit lookups in checks 4 and 7 use **the calculator's own matching** (`getConversionFactor`: case-insensitive, untrimmed) but must find an actual `unit_conversions` row; the unknown-unit default of 1 never counts as found. Product form is compared exactly as the calculator compares it (no trimming or lowercasing).

| # | Check | Skip reason (names the field to fix) |
|---|---|---|
| 1 | Row shape valid: object, string `product_id`, `rate_unit` a string or absent | "Could not be read." |
| 2 | Product id among the page's active products (never matched by name) | "Product no longer active or not found." |
| 3 | Product form exactly `liquid`, `dry`, `seed` or `each` | "Product's form is not set or not supported; fix it on the product page." |
| 4 | Product's stock unit (what `recalcItem` uses: inventory unit, falling back to unit size for liquid/dry) is found as a row, with a finite factor > 0, whose type matches the form: liquid stock is a `liquid` unit, dry stock a `dry` unit (never `Ea`/`Unit`), seed/each stock in that form's allowed list | "Product's stock unit can't be used for rates; fix it on the product page." |
| 5 | Rate present | "No rate in the program." |
| 6 | Rate a finite number > 0 (no string conversion) | "Program rate is not a positive number." |
| 7 | Rate unit: for seed/each, a blank unit or one matching the stock unit (case-insensitive) is stored as the product's `inventory_unit` exactly as typed, as the hand path does; for liquid/dry it is in `rateUnitOptionsForProduct`, matched case-insensitively and stored as that option's spelling, found as a row with a finite factor > 0; `Dry oz` stays distinct from `oz`; liquid/dry rows in `Ea` or `Unit` are refused; gram stock (also by fallback) never takes `MG` | "No rate unit in the program.", "Count units must be entered by hand.", or `Program unit '<unit>' doesn't fit this product.` |
| 8 | Tier price stated for this customer (`isTierPriceMissing` false; a stated $0 is a price, a missing tier 2/3 falls back to tier 1) | "No price for this customer's tier." |
| 9 | Any selection guard the hand product picker applies (builder finds and lists them in the PR, for example a cancelled EPA registration) | The picker's own reason |
| 10 | With the typed acres, quantity, price and total are finite numbers | "Amount too large; check the rate and acres." |

### Preview
- Per pass: pass name. Per accepted row: the **current** product name and package, rate and unit, price per stock unit labelled with that unit (e.g. "$7.25/Gal"), and the line total once acres are given. With blank acres it says "Total needs acres". Program row notes show in the preview only, marked "(staff note, not printed)". No cost or margin anywhere in the dialog.
- Passes: rows grouped by trimmed, case-insensitive `section_name` in first-appearance order, row order kept inside a pass; blank name → "Program pass". Each pass becomes a **new** section; never merged into an existing quote section of the same name. A pass whose rows are all skipped adds no section.
- **Acres box:** optional, one value for every imported line, same parsing and limits as the line's Acres box; typed acres are marked `acres_source: 'typed'`. Blank leaves `acres`, `acres_source` and `acres_prefill` unset.

### Confirm
- Enabled only when the quote's customer is chosen and its tier applied (the same readiness the hand path needs), `referenceDataReady`, no save is in progress, the Acres box is blank or valid, and at least one row is accepted.
- Readiness messages are "Choose the customer first.", "This quote's customer could not be loaded. Refresh the page.", "Loading this customer's prices…", "Products could not be loaded. Reload the page.", "Products are still loading.", "No active products to add.", and "Wait for the save to finish." The Acres error is "Enter acres as a number of 0 or more."
- A program without rows shows "This program has no products." When every row is skipped, the preview keeps each row's reason and shows "Nothing in this program can be added yet. See the reasons above." An empty product list is never reported as every product missing.
- The button says "Add 1 product" or "Add N products" when rows are accepted, and "Add to quote" when none are accepted. The summary reads "Adds S sections (P products). K skipped. Save the quote to keep them." It uses "section" or "product" for a count of one.
- Every rendered preview carries a version number. A Confirm acts on the version the rep saw; the result is rebuilt from the **same program snapshot** against the page's current quote, customer, tier, products and conversions, and compared with that version on the underlying values (customer id, product ids, units, cents, accepted/skipped rows), not the display text. If anything differs, the new preview is shown with "Prices or products changed. Check and confirm again." and nothing is added; only a new Confirm on the new version can add it (a click queued from the same keypress cannot).
- Changing the customer while the dialog is open clears the Acres box.
- The dialog and any pending Confirm are bound to the opening and to the quote instance (quote id, or the page's new-draft instance id) they started on: on close, route or quote change, or lost edit rights they add nothing. The append itself re-checks `canEdit` and not `readOnly`.
- One append per opening: the guard is set only by a successful append; a refused Confirm leaves a later fresh Confirm possible. Reopening allows a deliberate second import.
- A refused append shows "This quote can't be changed right now. Close this window and reload the quote." An early confirmation of a refreshed preview shows "Check the preview, then confirm."
- Prices follow the hand path: the screen shows the loaded tier price, and Save prices on the server exactly as for a hand-added line (no extra re-agreement step).

### Append
- One functional `setSections` update against the current sections: unrelated edits made while the dialog was open survive.
- New sections: a fresh unique `_key` each, `confidence` null (Just quoting), no timing, field, needed-by date, notes, switch-on tag or review flag, no `id`; `sort_order` continues after the last section. New lines: start from a fresh empty line (the `makeEmptyItem` shape, never an existing or selected line), fresh `_key`, `sort_order` 1..n inside the section, `calc_mode: 'rate_acres'`, built by the shared mapping, then the program rate and unit and the acres, then `recalcItem` (no basis). Blank acres give quantity 0 and total $0 in the draft, with "Total needs acres" in the preview.
- **Starter section:** replaced only when, inside the append's state update, the quote's **only** section is the starter the page created when this draft opened (same `_key`, recorded at load) and it is still at its defaults (no `id`, no lines, name "Section 1", no notes, header notes, field, date, timing, and confidence absent or null). Then the first **accepted** pass takes its place and the rest follow. In every other case passes are appended after the existing sections. A cancelled, all-skipped or changed-at-confirm import leaves the starter as it was.
- The append makes the quote dirty; opening, choosing, cancelling, and a refused Confirm leave a clean quote clean.
- The success toast reads `Added S sections from <program name>. Save the quote to keep them.` It uses "section" when one section is added.

### Rules that always hold
- For identical explicit inputs (product, rate, unit, acres), an imported line equals the same line added by hand: quantity, price per unit, total, cost, margin, notes, unit fields.
- Existing sections, lines, levels, holds, jobs, prices, acres and their saved IDs are unchanged by the import itself.
- Nothing is stored until Save; Save, failure, lost-reply retry and two-editor behavior are the existing `save_quote` behavior, proved below.

### Undo
Before Save, the rep removes imported sections like any section, under today's rule (the last remaining section is not removable; its lines are). After Save, the sections follow the quote's normal lifecycle (editable while draft/revised; sent, booked, job-linked or invoiced work follows the existing correction paths). Imported lines carry no import marker; they are ordinary lines.

## 3. Delivery

No database change. One screen PR into `staging`. New files first; the `QuoteBuilder.tsx` edit after #3447, #3403 and #3409 land or are rebased on. After rebasing, re-run every proof case on the integrated commit, then a fresh Sol. The help text ships in the same PR as the button.

## 4. Proof cases (private local test copy, invented data; never production)

Unit tests (pure helpers):
1. **Independent amounts.** 32 fl oz/acre × 80 acres on a Gal product = 20 Gal; 4 Dry oz/acre × 80 acres on a Lb product = 20 Lb; at $7.25/stock unit each line = $145.00. A seed line at its stock unit. One fractional-quantity case at a cent rounding boundary, expected value worked by hand.
2. **Tier prices.** Tier 2 null with tier 1 $10 → $10; tier 2 stated $0 → $0; both null → skipped.
3. **Every skip reason** in the table, including unknown stock unit, no form, `Ea` on liquid, gram fallback with `MG`, seed stocked in an unlisted unit, a string rate, a malformed row, malformed JSON, a non-array value, a duplicate program id.
4. **Hand mapping unchanged.** The shared mapping returns exactly what `assignProduct` set before the move (snapshot of current behavior), for a new line and a product swap on a saved line.
5. **No Jobs path.** No quote file imports from `cropProgramHelpers.ts`, `chemCalculator.ts` or `recipeHelpers.ts`.

Browser checks on the local copy, with stored rows read before and after:
6. **Parity through Save.** A program with liquid, dry and seed rows, acres 80: after Save and reopen, each stored line's quantity, price, total and units equal a hand-added copy on a second quote and the hand-worked amounts in case 1; as admin, cost and margin match too. The preview, download PDF and reopened screen show the same lines, units, section totals and quote total; program notes appear nowhere on the PDF.
7. **Just quoting stored.** New sections store null confidence and timing, no field or date, no tags; purchasing Maybe totals and Firm holds unchanged.
8. **Revised quote with a sent Firm booking and a job-linked section.** Import, Save: compared with a control copy that got the same Save without the import, every pre-existing section and line keeps its ID, order, price, cost, quantity, level, holds, job link and invoice values; only the new sections differ.
9. **Legacy mixed quote.** A quote with a manual price, a sent-price lock, a direct-units line and an old unit spelling: import, Save, reopen; the old lines keep their IDs and values.
10. **Confirm guards.** Customer changed after preview → new preview, nothing added until confirmed again, acres cleared; a product made inactive mid-preview → same; Enter + click → one append; dialog closes without adding on navigation to another quote.
11. **Starter.** New quote: the starter is replaced by the first accepted pass; first pass all skipped → replaced by the second; cancel → starter unchanged; a saved empty section is never replaced; delete the starter, add a new empty section, import → the new section stays and passes append; starter plus another section → passes append.
12. **Dirty state.** Open/cancel leaves a clean quote clean; after import, leaving warns; a failed Save keeps the import and any earlier unrelated edit on screen.
13. **Failed save.** Forced server error: nothing stored (row counts unchanged); fix and Save stores each section once.
14. **Lost reply.** New quote and existing quote: reply dropped after the server stored it, rep retries: one quote, one copy of each section and line.
15. **Two editors.** Two sessions on one revised quote; one imports and saves, the other edits and saves: the existing stale-editor behavior holds (state which wins and what the other sees); no duplicate or lost rows.
16. **Who.** Active admin and owner rep can import. A non-owner rep on a draft cannot edit and does not see the button. A role that cannot read programs sees "No saved crop programs." A sent quote that has not been revised shows no button.
17. **Unchanged without the feature.** Opening and saving an existing quote, and a normal hand-add and product swap, behave as before.
18. **The live program's shape.** A fixture copying today's live program (five missing product IDs): the preview lists five named skips and Confirm stays disabled.

## Challenge log (Astra, 63 findings)

Adopted into the contract: 1, 2, 4–14, 17–31, 33, 34, 36, 37, 39–49, 51–60, 62, 63 (stale confirm, customer/tier readiness, specific messages, acres cleared on customer change, quote binding, stock-side and form checks, count units, labelled price, strict parser and list states, passes and current names, starter limited to the never-saved starter, one functional append, one-shot guard, proof additions).
- **3** (three prices over time): not a new decision. A hand-added line has the same timing: the screen shows the loaded tier price and `save_quote` prices on the server. The parity rule keeps them identical (case 6 checks the stored amount).
- **15** (count units): settled as a skip (check 7); the rep can still add such a line by hand.
- **16** (case variants): disproved by the live read: every case pair has the same factor.
- **32** (stale rates in a template): the preview's purpose is the rep checking rate and unit; template data quality stays with the Crop Programs page.
- **35** (role lost mid-dialog): declined. Program content is readable by every rep, and a user whose rights end cannot save (`save_quote` checks).
- **38** (pass names on the PDF): to Mason with decision 1.
- **50** (undo after downstream work): covered by "Undo"; no new promise.
- **61** (rollback marker): declined. A marker needs a schema change; imported lines are priced and stored exactly like hand lines, so the risk equals hand entry, and the gates above prove parity before release.

### Targeted re-check (Astra, 30 findings)

Adopted: 3–8, 10, 11, 13–26, 28 (preview versions and value comparison, guard set only on success, binding to the opening and draft instance, no Confirm during a save, specific messages, acres validated at Confirm, starter by recorded key and only-section, fresh keys and lines, blank-acres state, exact form and calculator-matching unit lookups, stock unit type must match the form, count units refused on both sides, finite amounts, reasons naming the field; case 6 includes a product whose stock unit comes from unit size).
- **1:** the re-check uses the page's current data, which is what a hand-added line uses; Save prices and checks on the server as for a hand line. Case 10 changes the page's product list.
- **2:** same as finding 3 above: identical to the hand path; no new re-agreement step.
- **9:** as 35.
- **12:** "currently at defaults" chosen: a rep who restores a section to its defaults loses nothing when it is replaced.
- **27:** the saved spelling is the picker option's, exactly as a hand pick; case 6 saves a case-variant unit (`LB`) and checks the reopened line.
- **29, 30:** the import adds no calculation: lines go through the same mapping and `recalcItem` as hand lines, and the server prices them. A calculation fault would hit hand lines equally; recovery is the existing per-quote correction. No marker.

## Open business decisions

1. **What the grower sees from a program.** (a) Each line prints the product's own note, exactly as a hand-added line, and the program's row notes stay staff-only; each pass name becomes the section heading on the PDF, which the rep can rename. (b) Program row notes also print. **Recommendation: (a)**, since program notes were written for staff. **Mason 2026-12-10: (a)** ("the regular notes should print to grower, internal notes stay staff only"). He also wants to be able to turn the notes on or off; the quote preview's existing "Columns on the PDF" list already has a Notes checkbox (`QuoteBuilder.tsx` `AVAILABLE_PDF_COLUMNS`). Mason 2026-12-10: "Checkbox is enough." No change.
