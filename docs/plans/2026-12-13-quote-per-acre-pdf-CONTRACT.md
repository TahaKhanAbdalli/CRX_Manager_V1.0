# Quote Page Upgrades PR 10: per-acre PDF (F2-PDF, F7): behavior contract

**Settled December 13, 2026.** Read at staging `7ac90f6a77`. Master list: `docs/plans/2026-12-07-quote-page-master-list.md` › PR 10. The pass $/acre rule comes from PR 7's contract (`docs/plans/2026-12-11-quote-building-passes-CONTRACT.md`, F2), shipped in #3592.

## 1. Outcome and authority

**Result:** the grower's quote PDF can show each pass's (section's) selling price per acre, which is the same figure staff see on the screen, and a new **Per Acre** layout puts the per-acre columns together.

**Smallest change:** the change is screen and PDF only. It needs no database change, no new table row and no change to what Save sends.
- The new layout is defined in code and listed after the saved layouts in the preview's "PDF layout" picker. The app reads `quote_pdf_templates` but never writes the chosen layout to the quote. `pdf_template_id` and `pdf_columns_override` are only read: nothing in `src/` or in `save_quote` writes them (grep, `7ac90f6a77`). So a code layout id is never stored, and no layout row has to be added to the live database.
- **One source for the figure:** the screen's `passPerAcre(...)` call with its incomplete-line check (`QuoteBuilder.tsx` ~5633) becomes one function in the page. It feeds both the screen and the PDF data. The PDF never recomputes the figure.
- The email PDF stops building its own copy of the data and uses the same builder as preview and download, overriding only the issue date and the stored expiry it uses today.
- **Expected files:** `src/lib/quotePdf.ts`, `src/lib/quotePdf.test.ts`, `src/pages/QuoteBuilder.tsx`, maybe one small pure helper in `src/lib/quoteSectionPasses.ts` with its test, a browser spec under `scripts/local-app/e2e/`, this contract, and the help text in `src/pages/GettingStarted.tsx`. The ledger is updated in its own docs PR. `src/components/ui/` is not touched.

**Who may act:** anyone who can open the preview, download or email today. PR 10 changes only what the PDF prints, never who may print or send it. The email keeps every existing check (saved, not dirty, version recovery, customer email on file, signed in).

**Customer-facing money:** the PDF shows selling price only, never cost. The figure is the pass total from `computeQuoteTotals` (exact cents), divided once by the pass's common acres with `exactRound2`.

## 2. Behavior

### F7: Per Acre layout (Mason, 2026-12-13)
- The layout is named **Per Acre**, with columns **Product, Rate, Acres, $/Acre, Total** (`product, actual_rate, acres, price_per_acre, total_price`). These are existing PDF columns with their existing line values.
- It is not the default. Program Detail stays the default.
- It stays picked when a new quote is saved from the preview, and it is offered even when the saved layouts fail to load.
- Picking it clears custom columns, as picking any layout does today. The column chips still edit it afterwards.
- Preview, Download and Email all use the layout and columns the rep picked, as today.

### F2-PDF: pass $/acre on the PDF (Mason, 2026-12-13: option 3, plus "any layout that has the $/Acre column")

> **Superseded 2026-12-15 (Mason):** the mixed-acres rule below is replaced. A pass's $/acre is now the sum of each line's exact price × rate, shown whatever the acres; see `docs/manual/decision-log.d/2026-12-15-quote-pass-per-acre-ignores-acres.md`. The proof cases further down that omit the figure for mixed acres, or divide a section total by its acres, are superseded with it.
- **When it prints:** the active columns include `$/Acre` (`price_per_acre`) **and** the pass's F2 result is a per-acre figure, meaning every product line has the same acres > 0 and no line is incomplete or missing its tier price. This covers Per Acre, Program Detail (the default) and Simple Pricing as stored today, plus any custom column set that includes $/Acre.
- **Where it prints:**
  1. On the section total line: `Section total: $1,234.56 · $12.35 per acre`.
  2. In the totals box at the end, after the pass name: `Burndown ($12.35/acre)` with the pass total on the right. A long name wraps as it does today.
- **Mixed acres, an incomplete line, blank or 0 acres, or no product lines:** nothing extra prints. The section total and the totals row print as today. "Mixed acres" never appears on the PDF (Mason chose the option 1 and 3 mockups, which show nothing).
- **Layouts without the $/Acre column** (Summary, or custom columns without it): the PDF is unchanged.
- **Kept unchanged:** the section totals, the quote total (`totals.totalPrice`), the header and bottom notes, the footer disclaimer and page numbers.
- **Line $/Acre on the PDF:** a line with no acres prints `-`. A typed-quantity line otherwise kept its last $/acre after its acres were cleared (Astra #5).
- **No cost reaches the PDF:** the PDF data carries only the selling quote total. Cost, profit and margin are removed from the data, not just left unprinted (Astra #7).
- **Section total source:** the PDF's section total, today a floating-point sum of line totals (`quotePdf.ts` `sectionTotal`), becomes a sum in whole cents over the same product lines by the same rule as the screen's `passTotal`. That is the dividend of the per-acre figure, so the PDF and the screen show the same pass total and $/acre. Stored line totals are whole cents (production, 2026-12-13: no `quote_items.total_price` off the cent), so the printed value does not change. The $/acre is rounded once: $/acre × acres may differ from the total by a few cents, and line $/acre figures, each rounded separately, need not add up to the pass figure. The total is authoritative and is never adjusted.

### Screen
- The staff screen is unchanged. Its pass $/acre still hides in Customer view (PR 7 rule). Only the computation moves into the shared function.

## 3. State, timing, rollout
- Nothing is stored, so there are no old rows to migrate. Quotes already emailed keep the PDF they were sent with. A PDF made after the release follows the new rule.
- The preview rebuild key already covers column changes and reloads. The per-acre figure comes from the same data, so it rebuilds with it.
- No idempotency change. The email keeps its existing send key and dedupe.
- Delivery: a single screen PR into `staging`. No database PR.

## 4. Proof cases
| # | When … | then … | Proof |
|---|---|---|---|
| 1 | A pass totals $1,234.56 over 100 common acres | it prints $12.35 per acre | unit (helper and PDF text) |
| 2 | A pass totals $1.00 over 8 acres | it prints $0.13 per acre | unit |
| 3 | A pass has lines at 100 and 80 acres (mixed) | the section line and totals row show only the total | unit and browser |
| 4 | A line misses its tier price, or is incomplete, at common acres | no per-acre figure prints | unit |
| 5 | The layout is Summary, or $/Acre is unticked | no per-acre figure prints anywhere | unit and browser |
| 6 | The layout is Program Detail (default) or Per Acre | the per-acre figure prints on the section line and in the totals box | unit and browser |
| 7 | Per Acre is picked | the table head reads Product, Rate, Acres, $/Acre, Total | browser |
| 8 | Preview, Download and Email are each used on the same quote | the per-acre text is identical in all three PDFs, and the screen header shows the same $/acre | browser (email to a test address, local stack only) |
| 9 | The quote has 0.1 + 0.2 style line totals | the section total prints the exact cent sum | unit |
| 10 | The quote total, notes and footer disclaimer | they still print | unit |
| 11 | Cost or margin | never appears on any layout | unit (text scan) |

All tests run locally (vitest and the local Docker walkthrough with seeded test data). Nothing runs against production data.

## Open business decisions
None. Mason answered on 2026-12-13: the name and columns, where the figure prints (option 3), every layout with $/Acre, and mixed passes print nothing extra.

## Challenge record
Astra (`gpt-6.3-astra`, high), 2026-12-13, raised 35 findings. The full output is kept off the repository.
- **Fixed in the contract and build:**
  - #1, #2 and #26: Per Acre is kept on save from the preview, resolved through one layout list, and offered without the saved layouts.
  - #5: a line with no acres prints no line $/acre.
  - #7: cost, profit and margin are removed from the PDF data.
  - #14: a test for $0.29 over 2 acres = $0.15.
  - #15 and #16: the rounding wording above.
  - #29: the email passes its dates explicitly.
  - #34: `generateQuotePdf` has one caller, `QuoteBuilder.tsx`, checked by grep.
- **Disproved:**
  - #22: no production line total is off the cent (read-only query).
  - #32: the built-in id `per-acre` cannot match a saved layout's uuid.
- **Existing behavior, not changed by PR 10:**
  - #3, #4 and #12: preview, retry and stale-preview timing. Email and Download build their own PDF, as today.
  - #6: an unknown unit uses the fallback factor 1 in the line math (pre-PR 7).
  - #8, #9, #10 and #13: freeze, product identity, acres confirmation and productless rows.
  - #18: a $0 line shows `-`.
  - #21: free-text notes.
  - #24: exact acres equality (PR 7 rule).
  - #25: no column chips ticked.
  - #28: layout carry-over between quotes.
  - #11: a pick made before the layouts finish loading can be reset (milliseconds after the page opens).
  - These stay as they are. None changes how PR 10 prices the per-acre figure.
- **Decisions:** #19 (Customer view on screen versus the PDF) and #20 (new PDFs only) were settled above. #17 (Per Acre shows "Manual quantity" in Rate with no Quantity column) is shown to Mason with the PR, recommending no change because the rep can tick the Quantity chip.
- **Browser proof:** #30 and #33 (page layout and the email attachment) are covered by the browser spec and by looking at the rendered pages.
