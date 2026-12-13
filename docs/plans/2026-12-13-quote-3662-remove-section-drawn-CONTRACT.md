# #3662: Remove section on a partly drawn booking, plus PR 1 polish — behavior contract

Follow-up to Quote Page Upgrades PR 1 (#3657, contract `2026-12-13-quote-pr1-lose-work-CONTRACT.md`). Mason's answers: issue #3662 comment, 2026-12-13. Read at `origin/staging` 793b32ccd0.

## 1. Outcome and authority

- On a booked quote, Remove section is greyed out up front when removing it would leave less of a product booked than was already drawn, with the product and the drawn amount named. Save's `BOOKING_OVERDRAWN` refusal stays as the backstop; no put-back-on-refusal.
- Polish: the menu reads "Remove section…" when it will ask; the booked warning says "lets go of the stock held for it" only when stock is held for that section now; a page test proves focus moves to the neighbouring section after a removal.
- Screen only: `src/pages/QuoteBuilder.tsx`, `src/lib/quoteBuilderView.ts` (pure helpers) and their tests, plus the two browser specs' selectors. No database, RPC, RLS or `src/components/ui/` change. Who may act is unchanged: the screen only offers less.

Facts:
- `save_quote` (newest body `20270407100000_booking_confidence_switch_on.sql`, no later re-emit) refuses when, for any product, `SUM(quote_items.total_units_needed)` across the whole quote falls below order draws + job draws (`quote_product_draws` + `job_product_draws`). It compares per product across all sections, so another section with the same product can cover the drawn amount.
- The screen already loads drawn amounts on page open for a saved sent or revised quote: `get_booking_settlement` (`QuoteBuilder.tsx` settlement effect, re-run on status change and Try again). Its `lines[].drawn_qty` is order + job draws per product (`20260702180000_layer2_rollover_settlement_job_aware.sql`), the same figure Save checks. No new read is needed.
- Holds: `_sync_planned_holds` makes one active `crop_program` hold per Firm line with booked minus drawn left, tagged only with the quote and product, not the section. The screen already reads them (`activePlannedHolds`) and shows "Held for this booking" on a saved Firm section for each of its products that has an active hold.

## 2. Behavior

1. **Drawn rule.** When the quote is booked (editing a saved quote with status sent or revised) and the booking balance has loaded: for each product the section books (a line with that product and units above 0), add up that product's units on every *other* section as they stand on screen now (unsaved edits included, because that is what Save sends). If that total (lines hold whole hundredths) is below the drawn amount, compared exactly as Save does, Remove section is greyed out with "`<drawn> <unit>` of `<product>` was already drawn from this booking, so this section stays." (no unit when the product has none). With several such products, the one furthest short is named, as Save does. This applies to any section on the booked quote, saved or new, since Save refuses either way.
2. Order of reasons: section locks (`passLockReason`) first, then a job, then the drawn rule. `removeSectionBlockedReason` holds all three, so the menu, the handler and the dialog's confirm all use it. A confirm that finds the section blocked keeps it and shows the reason as a warning (PR 1 behavior).
3. **Balance not known.** While the balance is loading, or if it failed to load (the balance card already says so), the drawn rule does not block; the dialog's "If some was already drawn, Save may refuse and say why." stays, and Save's refusal is the backstop. A draw made elsewhere after the page loaded is also caught only by Save.
4. **"Remove section…"** shows the trailing dots exactly when clicking it opens the question: the removal is allowed and `sectionNeedsRemoveConfirm` (the handler's own check) asks. A greyed-out item reads "Remove section".
5. **Held now.** The booked warning adds "and lets go of the stock held for it" only when the section's saved level is Firm *and* the screen's active-holds read has a hold for at least one of the section's products (the same per-product match "Held for this booking" uses). Holds are not tagged by section, so a product another Firm section also holds counts; the wording stays true of the booking. A failed holds read, or one still loading, shows no clause; the clause follows the section's products as they are on screen. It is wording only: Save rebuilds the holds either way.
6. Removing still only filters the list; focus moves to the next (or previous) section card.

Timing: all checks read the current render's state; nothing is sent to the server until Save. No new idempotency or race surface.

## 3. Delivery

One screen PR into `staging`. No database PR.

## 4. Proof cases

| When | Then | Proof |
|---|---|---|
| Booked quote, product drawn 12, only this section books it | Remove greyed out naming 12 Gal of the product | helper unit test + page test + browser spec |
| Same, but another section books 12 or more of it | Remove allowed, the question opens | helper unit test + page test + browser spec |
| Other section edited on screen to below the drawn amount | Remove greyed out (screen totals count) | helper unit test |
| Balance still loading or failed | Remove allowed; dialog keeps the "Save may refuse" sentence | page test |
| Draft quote with draws data absent | Rule never applies | helper unit test |
| Saved Firm section, active hold for its product | Warning includes the held-stock clause | page test + browser spec |
| Saved Firm section, no active hold | No held-stock clause | page test |
| Section that will ask / will not ask | Menu shows "Remove section…" / "Remove section" | page test + browser specs |
| Remove a section by keyboard | Focus lands on the neighbouring section card | page test |

## Open business decisions

None. Settled by Mason on 2026-12-13 (issue #3662): grey out up front with product and amount; Save stays the backstop; all three polish items. Technical choices made here: reuse the settlement read; allow while the balance is unknown (Save backstop); apply the rule to new sections too; held-now means an active hold for one of the section's products.

Cold challenge: skipped (screen-only, no server or data change, reuses an existing read and Save's own rule); Luna and Sol still review.
