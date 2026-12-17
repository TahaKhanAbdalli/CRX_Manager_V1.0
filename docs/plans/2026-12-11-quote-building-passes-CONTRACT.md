# Quote Page Upgrades PR 7 — Building passes fast (E3, E2, E1, F2)

**Plan revision · December 12, 2026.** The original contract was settled after one Astra challenge (73 findings). The revision below is a build and verification brief. It does not certify a code change, review or merge.

## December 12 revision for the PR 7 builder

**Scope.** Finish the pass controls in PR 7. Keep product selection in PR 8 (#3567) and the picker and note editors in PR 9 (#3568). Integrate in that order on staging. Test the combined work in a separate local copy. A dependency check below belongs to the PR that introduces the behavior and does not require merging later branches into PR 7.

**Evidence.** Compared the PR 7 implementation at `e6912ac4b2` with staging `62b43d2cd1`. The earlier local walkthrough combined #3567 at `7b89152367` and #3568 at `1ee8bc9703` on that staging revision. It did **not** include PR 7. Use the examples below as regression cases, not proof that PR 7 passed or caused them. The December 11 challenge record below applies to the original contract only.

### What to finish in PR 7

1. **Make a collapsed pass easy to identify.** Keep the existing collapse control, name, job indicator, selling total and menu. Add a compact product-line count that excludes empty rows and counts repeated products separately. Show common acres once only when **every** product line, including a typed-quantity line, has the same positive acreage. Never borrow acres from another line. For mixed or missing acres follow F2. Keep the confidence badge and per-acre summary staff-only. At phone width let secondary details wrap without hiding the total or menu.
2. **Explain a copy before the rep saves.** Name the copied pass, say “Just quoting”, and report the number of product lines copied. If any selling prices changed, give the count compared with the corresponding source lines in cents. Report omitted **lines** separately from price changes. Two lines for one turned-off product count as two omitted lines. Dropping a manual price equal to today’s price is not a price change. If all products were omitted, explain that the new pass needs a product before Save. Leave the original untouched. Do not promise unchanged total holds on a partly drawn booking (case 3).
3. **Show what Fill will touch.** Use the same eligibility check for the hint and the action. Count blank or zero lines separately from lines eligible for correction after a previous fill. Example after the first fill in case 8 — “3 previously filled lines can be updated. 1 line stays unchanged.” Typing positive acres in a line takes precedence, even if the rep retypes the same value. Say “Acres only” for lines with a typed quantity. Keep that quantity and its total unchanged on Fill at a stable price. Derive the counts from the same current line data used by Fill. Avoid reading mutable refs during render. Keep any refill marker out of copied lines, saved data and dirty comparisons. Keep Enter, result messages, focus and existing locks.
4. **Keep the pass price credible.** Replace the header’s raw sum of all rows (QB at `e6912ac4b2`, line 5514) with `computeQuoteTotals` on product lines, matching F2. Divide once by common acres, never by the sum of line acres. Include manual price overrides and intentionally entered quantities at their selling value. With common positive acres, suppress the numeric figure for an incomplete line. Show “Incomplete line” in its place. A direct-quantity line needs a positive quantity. A rate-based line needs a positive rate and a known stock and rate unit. Use the same stock unit as `quoteCalc.ts`. For seed and each only, a blank rate unit means the product’s inventory unit. Compare units without regard to case. For weight or volume, verify the units against the conversion list and require valid positive factors when converting. Missing or unknown units cannot use the fallback factor of 1. Leave existing saved math alone. A valid, explicitly priced $0 line still counts. Never infer or replace a product rate to make the summary work.
5. **Keep notes attached to their pass.** Carry above-products text (`section_header_notes`), below-products text (`section_notes`) and line notes through Duplicate and Move, including intentional blanks. An empty value saves as no note. Clear keeps the editor open while typing, Remove closes it, and either leaves the note absent after save and reload. Never restore a catalog note on copy or move. The copy is independent. Keep transient staff messages and open editors off the copy and out of saved content. Editing a copied note must leave the source alone. Test stored footer text in PR 7 using a prefilled fixture. PR 9 supplies the new editor actions.

### Where the rules differ

| Rep action | Rate, acres and quantity | Prices and notes |
|---|---|---|
| Duplicate a pass (PR 7) | Keep each eligible line's rate and unit together, its acres and confirmation state, calculation mode and typed quantity. Recalculate rate-based lines. | Copy at today's applicable tier prices. Drop overrides on the copy only. Keep both section notes and line notes. |
| Fill blank lines (PR 7) | Change only eligible acres. Recalculate rate-based quantities. A manual quantity stays manual. | Preserve overrides and notes. Recalculate totals only on affected lines. |
| Move a pass (PR 7) | Keep the pass and lines together. Enforce the job and sent-price restrictions below. | No repricing by Move. Carry notes with the pass. Ordinary server save rules still apply. |
| Pick the same product (PR 8, #3564) | Leave the line alone, including an explicitly cleared unit. Save still requires the missing unit for a rate-based line. | Preserve the negotiated price and custom or deliberately blank note. |
| Replace a product (PR 8, #3563) | **Mason, December 12.** Discard the old manual quantity even when the stock unit matches. Use the new product's default rate and unit with the line's existing acres. If the rate, unit or acres is missing, require fresh input. Never silently reuse the old quantity. | Use the replacement's normal pricing and note defaults. Keep the existing acres check on a product change. |

**PR 9 decision from Mason, December 12.** Offer “Add note above products” and “Add note below products” independently on new and existing editable sections. Put each editor where its text prints. Support edit, clear, remove and re-add. Preserve the current permission restrictions. Keep line notes separate from both section notes. Make it clear when the PDF layout omits the Notes column.

**Keep these refinements outside PR 7.** PR 8 should make rate changes and acres checks readable together and distinguish a typed quantity from a calculated one. Check incomplete previews before showing a customer a $0 or unitless line. PR 9 should use available phone height, prioritize name, pack and pricing while retaining distinguishing identifiers and warnings, give multi-add a larger target and count, show “50 of 55” and “Show 5 more”, focus the first new result, and offer a way to search all categories without losing the query. Label staff cost and profit figures on phones. These are recommendations, separate from Mason's two decisions.

## Baseline and references

Original facts read at `485e9f2ab2` (PR 2 branch with staging `42380ccd1b` merged). Fact sheet: `C:\Claude\quote-upgrades\pr7-facts-2026-12-11.md` (outside the repo). QB = `src/pages/QuoteBuilder.tsx`; SQ = `supabase/migrations/20270407100000_booking_confidence_switch_on.sql` (newest `save_quote`, `_booking_line_remaining`, `_sync_planned_holds`; no later migration redefines them).

Sources of the decisions: master list v3 PR 7 and action plan v2 PR C1 (`docs/plans/2026-12-07-*`; E2 = "a clean copy at Just quoting, with no booking, job or approval carried over, and priced at today's prices (the rep sees any change)"); Mason 2026-12-07 (section-name list; a copied section starts as Just quoting); Mason 2026-12-11 (order: PR 2, then 7, 8, 9, 10); booking confidence rules 2026-11-20 (rule 9: draws that name no line come off blank and Maybe lines first, then Firm).

## 1. Outcome and authority

**Result:** a rep builds a multi-pass quote faster: picks a pass name from a list, copies a pass, reorders passes, fills a pass's blank acres in one go, and sees each pass's $/acre while building.

**Smallest change:** screen only, no database change. Everything rides on the existing `save_quote` full-replace save (sections re-inserted under named ids, `sort_order` taken from the payload, SQ:767-806). Duplicate uses the existing section and line fields. The server receives no new payload fields. Expected files: `src/pages/QuoteBuilder.tsx`, one small pure helper file in `src/lib/` (section copy, move, acres fill, pass $/acre) with its test, `src/pages/QuoteBuilder.test.tsx`, `src/pages/QuoteBuilder.acresPrefill.test.tsx`, a browser spec under `scripts/local-app/e2e/`, help text where sections are described. `src/components/ui/` is not edited (hands-off).

**Who may act.** The quote’s rep or an admin can edit a draft or revised quote. Use the shared `passLockReason` for names, Add, Duplicate, Move and Fill. Respect read-only mode, ownership, loading, revision, program context, saving and job scheduling. Duplicate and Fill also require ready product data. Fill respects the live-job lock. Show the applicable reason and recheck at the action. Server checks stay in place. F2 is display only.

**What the server derives:** prices of new lines (`COALESCE(price_override, carried, tier)`, SQ:1012-1016), line identity (including its one-per-product fallback, SQ:860-936), holds (`_sync_planned_holds`), job locks. The screen sends nothing new.

## 2. Behavior

### E3 section-name pick list
- The name box keeps free typing and offers these suggestions (native suggestion list): Burndown, Pre-emerge corn, Post-emerge corn, Pre-emerge soybean, Post-emerge soybean, Fungicide corn, Fungicide soybean, Side dress, Seed treatment.
- Picking a suggestion only sets the name. Old and custom names stay as they are and stay editable.
- Locked like the other controls (today only `readOnly`; the server already refuses another rep's rename).
- The Crop Programs page's own preset list is not changed.

### E2 Duplicate section
- In the section menu. Disabled until reference data is ready (`referenceDataReady`, as `addItem` and `updateItem` require, QB:2209, 2389).
- The copy is a new section: fresh `_key` for it and each line, no `id`, `confidence` null (Just quoting), no switch-on tag, not reviewed, no job. It **adds** a pass: the quote total grows by the copy's total, as with "Add a section".
- Copied as entered: name + " (copy)" (blank name -> "Untitled section (copy)"), timing, needed-by date (and its auto-filled marker, re-keyed to the copy, so a later timing change moves it as it would the original's), field, section notes and header notes. Each eligible line keeps its active product, rate, rate unit, suggested rate, unit size, calc mode, typed quantity (`units_direct`), line notes, order, and its acres **with their acres state unchanged** (`acres_source`, `acres_prefill`, `acres_confirmed`), so a line that still needs an acres check needs it on the copy too, and old saved acres stay "source unknown". The price unit resets to the product's own unit, as on a newly picked line: a hand-picked unit label on today's catalog price would print the wrong unit on the PDF (Sol, PR 7 round 2).
- Not copied: line `id`, `price_override`, `use_todays_price`, `grower_confirmed_cents`, `quoted_cost`, lines with no product (they are never saved, QB:2777).
- Priced like a newly picked line: each copied line runs through `recalcItem` with no saved-line key, so it takes today's tier price and today's cost (QB:1975-2008). The baseline for the change message is the source line's price on screen at the moment of copying; if any differ (compared in cents as `applyTodaysPricesToAllLines` does), one message says how many lines changed. A copied line of a product with no tier price shows the existing "No tier N price. Type one." warning and is refused at Save by the existing `QUOTE_PRICE_MISSING` check, exactly as the source line would be. Once the active product list is ready, omit lines whose product is missing from it and report the omission. Do not remove those lines from the source. Exclude empty placeholders from all counts.
- Placement: always appended at the end (as "Add a section" does), then scrolled to with its name focused. The end is always legal next to live-job sections (no live-job section gains or loses a section above it, SQ:705-713, 1168-1195). The rep uses Move to place it. Existing passes keep their `sort_order`; the copy (and a new section from "Add a section") takes the highest position + 1, so saved position ties are never split (Sol, December 12).
- Nothing is stored until Save. Save writes the copy through the normal path.
- Holds follow rule 9 as updated by Mason on December 13 (#3503). A Just quoting copy leaves the existing Firm hold and expiry unchanged. Orders count against Firm first regardless of billed tier.
- Line identity (existing server rule, SQ:860-936): if a saved line of the same product is removed, or has its product changed, in the same unsaved session, the server's one-per-product fallback may give the copy that freed line's row id and recorded cost (by design: an unnamed line can never lower a recorded cost), or refuse with `QUOTE_ITEM_AMBIGUOUS_COST`; on a sent quote a resulting price rise is refused with `QUOTE_PRICE_RAISE_NEEDS_GROWER_CONFIRMATION`. Same as removing a line and adding the product again by hand today. PR 7 proves the message shows and the edits are kept; the screen-side fix is a follow-up.

### E2 Move up / Move down
- In the section menu, on a quote never sent: swaps the section with its neighbor by exchanging only their two `sort_order` values; other passes keep theirs, and a swap touching a shared position renumbers 1..n so the saved order matches the screen. **Mason, December 12: on a sent or revised quote no pass moves** ("Passes on a sent quote keep their order."): unnamed draws take a product from passes in section order, so any reorder there could change which sent price the next partial order uses (Sol rounds 1, 3 and 4).
- Always shown; disabled with a reason on the first/last section, and when it would move a section with a live job or move any section past one (`SECTION_HAS_JOB_LOCKED`). "Live job" = a job in `sectionJobs` not cancelled (the page reads only non-deleted jobs; one non-deleted job per section, `create_job_from_quote_section`).
- Preserve the sent price order. When `priceLocked` is true (a saved version exists, or the status is sent or revised), disable a swap of neighboring passes with any product in common. Explain that passes sharing a product keep their order on a sent quote. A draw that names no line could otherwise use a different price. Recheck when applying the move. Move keyboard focus and the view to the moved pass.
- **Older sent quotes with tied positions.** Before renumbering, check the whole price-locked quote for passes at the same `sort_order` sharing a product. If any exist, disable moves that would split those ties, even a move of two unrelated passes. Explain that reordering could change the price on the next order. Sorting the screen by section ID does not settle the draw order within a tie. Duplicate must preserve the existing positions as above.
- Evidence for the order restriction is `supabase/migrations/20261029110000_booking_over_draw.sql`, `_draw_down_quote_below_cost_impl_20260810` lines 909, 937–938, 1167 and 1333. It allocates a product draw using section order, then line order and line ID, with the price of each allocated line. This is separate from hold calculation in SQ.
- The section read is ordered by `sort_order, id` (today `sort_order` only, QB:1520), so the screen's order matches the server's "above" order on old quotes with tied sort values.

### Section menu
- Shows on every section, including a one-section quote (today only when 2+). Remove stays hidden on the last remaining section and is otherwise unchanged by PR 7.

### E1 Acres for this section
- A box in the section header plus "Fill blank lines" (label says "blank or 0"). It sets acres only on product lines whose acres are blank or 0 (the same rule as the field fill, QB:2367), with `acres_source: 'typed'` and no prefill marker. Except for the correction below, it leaves all other acres alone. It never changes a `units_direct` line's typed quantity (quoteCalc.ts:178-202), and never marks acres "from field".
- A second fill before Save or reload can correct a typo only on lines this box filled and whose acres still match that fill. Intervening product or rate edits follow Mason's second-Fill decision at the end. A manual acreage edit ends that eligibility, even if the rep retypes the same positive value. Blank or zero still qualifies as blank. A copy has fresh keys and never inherits the original’s refill history.
- Every changed line goes through `recalcItem`; disabled until reference data is ready, by the locks above, and on a live-job section (its acres are frozen, SQ:1168-1195).
- Accepts a number > 0 with the same parsing as a line's Acres box; anything else does nothing. Enter in the box runs Fill, never Save. After Fill report how many lines were filled and how many corrected. If neither applies, say “No eligible lines to fill”.
- The box value belongs to its section (by `_key`), is cleared after Fill and on reload, does not mark the quote unsaved, and is never saved.

### F2 Pass $/acre (staff, while building)

> **Superseded 2026-12-15 (Mason):** the mixed-acres rule below is replaced. A pass's $/acre is now the sum of each line's exact price × rate, shown whatever the acres; see `docs/manual/decision-log.d/2026-12-15-quote-pass-per-acre-ignores-acres.md`.
- Lines that count = lines with a product (the same set Save sends, QB:2777). Section total = `computeQuoteTotals(lines).totalPrice`, a **dollars number** already exact to the cent (summed internally in bigint cents, quoteCalc.ts:260-280). $/acre = `exactRound2([total], [acres])` (exact decimal division, one rounding half away from zero, quoteCalc.ts:120-136). Shown as "$X.XX / acre".
- With no product lines or any missing or nonpositive acreage, leave the summary blank. If all acres are positive but different, show “Mixed acres”. For common positive acres show a numeric figure only when every counted line is complete as described in the December 12 revision, with no missing-tier-price warning. Otherwise show “Incomplete line” for common positive acres and keep the underlying warning visible. A legitimately priced $0 line counts.
- Selling price only, never cost. Shown wherever the section header shows on the building screen (draft, revised, frozen) except Customer view. Not on preview, print or PDF (PR 10).

## 3. Rules that always hold
- No change to saved prices, costs, holds, versions, invoices or orders except through the existing save of what the rep built, under the existing server rules (tier pricing, the one-per-product identity fallback, rule-9 draw order).
- Duplicate starts with a blank level (Just quoting), no job, price override, grower tick or recorded cost. A later deliberate change follows the normal save rules.
- Nothing a rep can do with **the four new controls** is refused by the server in normal use: the ones the server would refuse are disabled with a reason. Other controls keep today's behavior; the server stays the backstop.

## 4. Timing
- Double click on Duplicate makes two copies (distinct keys), each appended and removable before Save.
- All four act on local state only, through pure updaters keyed by `_key` (never array index), with keys and messages created outside the updater. Save's existing idempotency, retry and stale-editor handling (`row_version_expected`) are unchanged. Controls are disabled while saving (`formLocked`). An unsaved copy cannot schedule a job (QB:3990).

## 5. Delivery
- One screen PR into `staging`, no migration. The December 12 branch already contains PR 2 through staging. Refresh the affected evidence if staging changes. Re-run local proof and the required independent reviews on the final change. Taha’s approval is required before merge. Reverting the screen leaves existing saved sections readable under the unchanged schema.

## 6. Proof cases (local test database, test data; browser unless noted)
1. Pick "Pre-emerge corn"; type a custom name; reload a quote with an old name: kept and editable. Another rep's revised quote: name box, Duplicate, Move, acres fill and "Add a section" disabled with a reason.
2. Duplicate a 3-line section (typed rate, typed-quantity line, price override, one line flagged "check acres") on a draft: copy appended at the end, named "… (copy)", Just quoting, no job badge; override gone; prices = today's tier prices; typed quantity kept; flagged line still flagged. Save, reopen: both sections saved; original's quote_items ids, prices and costs unchanged; copy has new ids and today's cost (SQL).
3. On a revised booking (Revise first, then record the baseline) with a Firm 10-unit pass and 4 units drawn by an order: duplicate the pass, Save. SQL: `_booking_line_remaining` by item and section, and active `crop_program` holds summed by product and expiry, equal the rule-9 result (Firm 6 held while the copy is blank; 16 held after the copy is set Firm; back to 6 after the copy is removed). Hold rows are compared by quantity per product and expiry, not by row id (every save rebuilds them, SQ:249-284).
4. Tier price changed since the original was quoted: copy shows today's price and the "N prices changed" message.
5. A later section has a live job: Duplicate appends after it and Save succeeds. Moving the live-job section, or any section past it, is disabled with a reason. Unit cases: duplicate the live-job section itself; move two unlocked sections on the same side; move past a cancelled job.
6. Move a section up and down on a draft with a stable catalog, Save, reopen: order kept; every other section and line field unchanged (SQL); no new `quote_versions` row and no confidence-change row; the quote's row version does move.
7. Identity, each its own fixture: (a) Duplicate keeping the original: copy gets new ids, today's cost. (b) Duplicate then remove the original on a draft: copy takes the removed row's id and recorded cost (existing fallback) and saves. (c) Same on a revised quote where today's price is higher: readable "grower agreed" refusal, every edit kept, page usable. (d) Two copies with no freed row: both save.
8. Start with three rate lines at blank, 0 and 80 acres, plus a direct-quantity line with 7 units and blank acres. Fill 1,200, then correct to 120 before saving. Three lines change both times. Expect acres [120, 120, 80, 120] and quantities [240, 240, 160, 7] at 2 Gal/acre for the rate lines. The direct line stays manual. Invalid input changes nothing. Save, reload and verify the stored values without an automatic acres prompt for the filled lines.
9. Pass $/acre: two lines at 100 acres totalling $1,234.56 shows "$12.35 / acre"; a half-cent case (total $1.00 over 8 acres shows $0.13); one line at 90 acres shows "Mixed acres"; a blank-acres line shows nothing; hidden in Customer view; never shows cost.
10. One-section quote: menu shows Duplicate and Move (both shown, Move disabled), not Remove.
11. Unit tests for the helper: copy fields kept/dropped (including switch-on tag and reviewed flag dropped, acres state kept), append placement, move renumbering and tied-order input, acres fill never touching typed acres or quantities, pass $/acre exact cents and mixed detection.

### Additional PR 7 proof cases 12–14

12. **Three passes and two note positions.** Use an invented draft with a rate line, a manual quantity, a negotiated price, a blank line note and distinct notes above and below. Copy one pass, change the copy's header note, move it, collapse and reopen, then save and reload. Check source and copy identities, note placement, prices, quantities, level and job links in the stored rows. The original remains unchanged under a stable catalog. Check feedback with one turned-off product, then with all products omitted. Check the message names the copy, says “Just quoting” and reports copied, changed-price and omitted line counts separately. Test two omitted lines of the same product and an equal-price override. If none survive, expect zero copied and a prompt to add a product before saving.
13. **Movement and pricing.** On a sent or revised quote **every** pass keeps its order (Mason, 2026-12-12): Move up and Move down are disabled with "Passes on a sent quote keep their order.", whatever the products or prices. Removing a pass or a line never renumbers the survivors, and a new line or pass goes after the highest position. With 10 undrawn units at $10 followed by 10 at $20, confirm a fresh draw of 10 without a named line produces $100 after the blocked move. Compare a second independent local fixture with the starting positions reversed. The identical draw must bill $200 there. Check stored order and order line prices in both fixtures. For a third fixture give both passes position 1, place the $20 line before the $10 line by line position, and include two unrelated passes. Duplicate an unrelated pass, save and reload. Both original positions must still be 1. Then duplicate a pass and remove that unsaved copy: there must be nothing to save. Repeat with a real edit (a note), save and reload: both original positions must still be 1. The first 10-unit draw must still bill $200 in each case (Codex combined review, 2026-12-12, found Remove renumbering). Draft movement must still obey live-job locks.
14. **Fill and summary.** Repeat case 8 after editing one filled line by hand and after saving and reopening. Check the eligible counts against the affected rows. Confirm a duplicate cannot inherit the original's refill eligibility. Check case 9 with a valid $0, a manual price, a direct quantity, an incomplete rate, an unknown stock unit and a missing liquid rate unit. Expect “Incomplete line” for the last three. Test matching units with different capitalization and seed and each with valid stock units and blank rate units. Those complete lines still contribute their normal selling values. With $0.10, $0.20 and $0.70 selling lines all at 8 acres, expect a $1.00 total and $0.13/acre. Exclude empty placeholders. With a typed-quantity line missing acres, show no per-acre figure even if all other lines have 160 acres. Compare collapsed and expanded totals at 360, 390, 768, 1024 and 1366 px. Verify Customer view, preview and the downloaded PDF omit the staff pass figure.
    - **Lost save reply.** Repeat case 3. Drop the reply after the copy commits locally, then retry the identical request with the same key and user. Expect the original result and IDs from the stored receipt (SQ 452–453), no second version increment, exactly one copy and one set of copied lines. Verify 6 held after retry, 16 after marking the copy Firm and 6 after removing it.
    - **Separate stale edit.** Submit a different save with a fresh key and an obsolete row version. Expect a stale-version refusal, preserved edits and no additional write. Verify the committed state in a separate view.

### Combined checks when PRs 8 and 9 are available

Run on current staging plus the relevant heads in an isolated Docker copy with invented data. Record revisions, role, expected and observed values, stored rows and customer paperwork. Use local capture for the email attachment. Send no mail.

- **PR 8.** With a 1 Gal default, enter 32 fl oz on 80 acres at $7.25/Gal. Clear the unit and pick the same product. Save must still ask for a unit. Restore fl oz, save and reload. Expect 20 Gal and $145, never 2,560 Gal and $18,560. Repeat with a $6 override and custom then blank line notes. Reselect keeps $120 and the note. Duplicate uses today's price.
- **PR 8.** Replace 77 manually entered gallons with a dry product at 4 dry oz per acre on 80 acres. Expect 20 lb at $12.34/lb and $246.80, never 77 lb and $950.18. Repeat with like units and with a missing rate or acres. Confirm incomplete lines cannot save. Check preview separately because a blocked download alone did not prevent the earlier misleading preview.
- **PR 9.** Add, edit, clear, remove and re-add both notes on a new section. Copy and move it. Save and reopen. Verify placement in preview, download and locally captured email PDF, with the line Notes column both on and off. Check another rep's editing restrictions. Mark a complete quote presented, draw the whole booking and reconcile the resulting order quantities and prices to the saved quote. Check holds under case 3's rule, without changing the booking or invoicing rules. The 10 → 16 → 6 expectations assume SQ's draw order. Recheck `_booking_line_remaining` at the tested revision if #3546 changes it and reconcile the independently expected quantities before relying on case 3.

## Challenge round 1 settlement (Astra, 2026-12-11, 73 findings)
Historical record only. Finding 2 covered hold totals, not the price on a later draw. The sent-price restriction in E2 supersedes that conclusion for moves. Findings 15 and 17 are superseded by the active-product filter in Duplicate. The revised case 8 supersedes the example discussed in findings 45–49.

Labels: FIX = contract changed; REFUTED = wrong, evidence given; PRE-EXISTING = reachable today without PR 7 (follow-up); RARE = real, not normal daily work (follow-up); DECISION = for Mason.

1 FIX: real (rule-9 order, SQ:191-195 orders `firm` false first), but it is the settled rule and identical via Add section (QB:2280); contract no longer promises unchanged holds; case 3 seeds a draw and expects the rule-9 result. Superseded on December 13 by #3503. Case 3 now creates a real order and checks 6 held before and after copying.
2 REFUTED: a Move only breaks ties between same product, same level, same needed-by lines; their hold rows carry the same product and expiry (SQ:262-282), so held stock is identical.
3 REFUTED: more acres booking more product (and Firm holds) is the intended effect, same as typing acres per line (`updateItem`, QB:2203).
4 FIX: case 3 compares held quantity by product and expiry; rows are rebuilt by every save (SQ:249-284).
5 FIX: case 3 checks `_booking_line_remaining` by item and section plus holds by product and expiry.
6 FIX: case 6 names the rows that must not appear (version, confidence change); normal save activity still logs.
7 FIX: contract states a copy adds a pass and grows the total, like Add section.
8 REFUTED: a copy has no saved id, so no job or job draw can reference it (job draws join by `quote_section_id`, SQ:166-171).
9 PRE-EXISTING: confirmed (SQ:915-936); same via remove line + re-add product; contract text corrected; case 7b.
10 PRE-EXISTING: same fallback for any unnamed same-product line (SQ:879-925).
11 PRE-EXISTING: confirmed, no tick for a fresh key (QB:5643-5657, SQ:1117); same via Add section; case 7c proves readable refusal.
12 RARE: needs two freed rows of one product at equal cost and different prices.
13 FIX: case 7 split into four fixtures with exact expectations.
14 FIX: Duplicate gated on `referenceDataReady`.
15 REFUTED: the embedded product is read with the quote at load (QB:1523), today's catalog; an unresolved product is covered by the line-30 rule.
16 REFUTED: tier fallback and $0 are settled rules (QB:1968-1972, SQ:1014-1018); missing price is refused by `QUOTE_PRICE_MISSING`; copy uses the same path.
17 FIX: "RESOLVE IN BUILD" replaced by a concrete rule (copy as entered, server prices at Save, existing warning).
18 PRE-EXISTING: any new line priced at Save; existing receipt handling (QB:2990-3015).
19 REFUTED: the count is a message only; the server compares the same rounded cents (SQ:1113-1114).
20 FIX: baseline named (source line's on-screen price at copy time).
21 PRE-EXISTING: the trusted cost stamp applies to every new line.
22 FIX: case 6 uses a stable catalog; repricing untouched lines is every save's existing behavior.
23 REFUTED as a decision: master list E2 settles "clean copy, Just quoting, today's prices"; copying to other fields is parked (F4), so the copy keeps the field.
24 FIX: copy keeps acres state, so an unresolved check carries over.
25 FIX: same; "source unknown" acres stay unknown on the copy.
26 FIX: auto-filled needed-by marker re-keyed to the copy.
27 REFUTED: field load and lock state are keyed by field id (QB:2028-2060), so the copy shows and locks as its source does.
28 FIX: units and defaults copied from the line, listed explicitly.
29 RARE: legacy null `calc_mode` with a stored quantity; any edit of that line recalculates today too.
30 FIX: copy and Fill ignore lines with no product.
31 PRE-EXISTING: every save reconstructs from sections (QB:1581-1596).
32 REFUTED: a section without an id can never get the switch-on tag (SQ:791-795); unit case covers dropped fields.
33 FIX: Add a section aligned to the same lock.
34 PRE-EXISTING: Remove's lock and job refusal are unchanged by PR 7.
35 FIX: rule 3 scoped to the four new controls; other inputs are pre-existing.
36 FIX: case 3 revises first, then records the baseline.
37 REFUTED: no new server call; authority is the unchanged `save_quote` checks.
38 RARE: jobs read failure; server refuses on Save with a readable message.
39 RARE: partial jobs visibility; server backstop.
40 REFUTED: one non-deleted job per section (`create_job_from_quote_section`, 20261204100000:3408) and the page reads non-deleted jobs only (QB:1699-1703).
41 PRE-EXISTING: job changes after load affect every edit today; server refuses readably.
42 FIX: section read ordered by `sort_order, id`.
43 FIX: allowed-side cases added to case 5.
44 PRE-EXISTING: other-rep compare on legacy rows, unchanged.
45 FIX: zero counts as blank (matches the field fill, QB:2367); label says so.
46 REFUTED: the server stores `ROUND(client_units, 2)` too (SQ:1048), so nothing saved differs.
47 FIX: case 8 wording conditional on unit conversion.
48 REFUTED: same parsing as the line Acres box; invalid input is a no-op (case 8).
49 FIX: box state rules written.
50 FIX: dollars-number vs cents stated; `exactRound2` for the division.
51 FIX: display rules made exhaustive; never a partial sum.
52 FIX: one counted set (lines with a product).
53 REFUTED: line totals are whole cents (SQ:984, quoteCalc), so the header's sum shows the same cents.
54 REFUTED: F2 was asked as one pass price per acre; unequal areas show "Mixed acres".
55 FIX: audience and surfaces stated.
56 FIX: loading/revising/context conditions added.
57 REFUTED: scheduling an unsaved section is refused (QB:3990-3993).
58 FIX: copy appended, scrolled to and focused; each removable.
59 FIX: updater rule written.
60 FIX: Enter runs Fill only.
61 PRE-EXISTING: retry semantics are the existing save's.
62 PRE-EXISTING: old-receipt handling unchanged.
63 PRE-EXISTING: stale-editor recovery unchanged.
64 FIX: refill corrects lines the box filled since the last save.
65 PRE-EXISTING: a section with a job can never be dropped, for any section.
66 FIX: case 6 separates version history from the row version.
67 RARE: name length or copy-of-copy names; blank name handled.
68 FIX: Move always shown, disabled with a reason.
69 FIX: dependency on PR 1 removed; proof re-run on merged staging.
70 REFUTED: copies and new order are ordinary sections any current bundle reads and saves.
71 REFUTED: not a correctness gap; the browser cases walk the flow.
72 FIX (accepted in part): append at the end, native suggestions; Fill stays in the header.
73 PRE-EXISTING: the identity warning is a follow-up for Add section too; restricting copies on drawn bookings is declined (rule 9 is the settled outcome).

## Follow-ups (not PR 7 scope)
- Screen predicts the server's one-per-product fallback: warn, or show the "Grower agreed" tick, when an unnamed line will take a removed same-product line's id (findings 9-12, 73). Affects Add section today.
- Rule 9 with a blank copy of a drawn Firm pass keeps the full Firm hold until the copy is set or removed (finding 1). Rule 9 was decided by Claude on 2026-11-20; confirm with Mason when purchasing is next reviewed.
- Remove section: lock to the quote's rep and disable on sections with any job (34).
- Legacy rows: null `calc_mode` with a stored quantity (29); unsectioned items (31); other-rep compare on old rows (44).
- Jobs read failure or partial visibility leaves job locks unknown on screen (38, 39, 41).
- Save receipts and stale-editor recovery (18, 21, 61-63); undoing a saved copy after a job (65); name length (67).

## Open decisions for Mason
**Second Fill (decided by Mason, 2026-12-12).** The rep fills 120 acres, edits a product or its rate, then corrects the pass to 100. A line whose only change was its rate follows the correction to 100. A line whose product changed stays at 120 and keeps the acreage warning.

Mason settled the replacement quantity and note positions on December 12. The common-acre requirement covers all product lines under the original F2 rule, including manual quantities. The existing booking draw order remains unchanged in PR 7.
