# Quote Page Upgrades PR 1: stop reps losing work (B3, B4) — behavior contract

Sources: `docs/plans/2026-12-07-quote-page-master-list.md` › PR 1; `docs/plans/2026-12-07-quote-builder-action-plan.md` (B3, B4, both confirmed in the 12-07 live headless test). Read at `origin/staging` 7ac90f6a77 (after PR 7, 8 and 9).

## 1. Outcome and authority

- **B3:** Remove section asks first, like Remove line. **B4:** Save as template and Roll over refuse while the quote has unsaved edits or a save is in flight.
- Screen only: `src/pages/QuoteBuilder.tsx`, `src/lib/quoteBuilderView.ts` (two pure helpers) and their tests. No database, RPC, RLS or `src/components/ui/` change. Reuses `ConfirmModal` exactly as "Remove this line?" does, and the `ActionMenu` `disabled` + `disabledReason` pattern already used by Duplicate and Move.
- Who may act is unchanged: the screen only offers less.

Facts:
- `removeSection` only filters (PR 7: survivors keep their positions). Unchanged.
- `save_quote` refuses removing a section that has ANY job, cancelled or deleted too (`SECTION_HAS_JOB`, newest body `20270407100000_booking_confidence_switch_on.sql`), and refuses a booking whose booked total drops below what was drawn (`BOOKING_OVERDRAWN`). `_sync_planned_holds` rebuilds holds from booked minus drawn for Firm sections on save.
- `save_quote_template` and `rollover_quote_to_season` take only `p_quote_id` and copy the **saved** rows, so unsaved edits are silently left out (the 12-07 test: template stored rate 2, screen showed 5).

## 2. Behavior

**B3, Remove section** (Mason, 2026-12-13, all three recommended answers):
1. Remove section first follows the section locks Duplicate and Move use (`passLockReason`: read-only, another rep's quote, a save or job scheduling in flight). Then a section with any job the screen knows of (cancelled too; the job read already leaves out deleted ones, which the server still refuses on Save): greyed out with "Job J-123 was scheduled from this section, so it stays on this quote." The handler and the dialog's confirm re-check both; a confirm that finds it blocked keeps the section and says why. After a removal, keyboard focus moves to the next (or previous) section card.
2. Otherwise it asks, unless the section is new and untouched (no saved row, default `Section N` name, no line that would itself ask, no note, field, needed-by date, timing or level): that one goes at once, as a blank line does.
3. The question: title "Remove this section?", message `Remove section "<name>" and its N lines?` (N counts product lines; singular for 1, no count for 0, "Untitled section" for a blank name). Buttons "Remove section" / "Keep section". Keep changes nothing.
4. A **saved** section of a booked quote (status sent or revised) adds: "This quote is booked. Saving takes these lines (this section, when it has none) off the grower's booking[ and lets go of the stock held for it — only when its saved level is Firm]. If some was already drawn, Save may refuse and say why."
5. Removing still only filters the list; nothing reaches the server until Save.

**B4, Save as template and Roll over:**
1. While a save is in flight (Save, Mark presented, Revise, convert, book-and-draw, create from template: `formLocked || revising`): both menu items greyed out, "Wait for the save to finish."
2. With unsaved edits: greyed out, "Save first. Your unsaved changes would be left out."
3. The same check runs when the action runs (`handleSaveTemplate`, `handleRollover`, i.e. the dialogs' confirm buttons): it closes the dialog, refuses with that message as a warning toast and calls no RPC. This covers an edit or a save that starts after the dialog opened.
4. After Save they work as before.

Timing: the check reads the render's `isDirty` and `saving`, the same state the Save button and the PDF/email guards use. Double click and retries keep today's per-quote idempotency keys; nothing new.

## 3. Delivery

One screen PR into `staging`. No database PR.

## 4. Proof cases

| When | Then | Proof |
|---|---|---|
| Remove section on a section with lines | Dialog names it and its line count; Keep keeps every line | page test + browser spec |
| Remove section on a new, untouched section | Goes at once, no dialog | page test + browser spec |
| Section with a job (live or cancelled) | Remove greyed out with the job named | page test + browser spec |
| A save starts after the question opened, then Remove section | Warning, section kept | page test |
| Saved Firm section on a revised quote | Booked + held-stock warning; Maybe section has no stock clause | page test + browser spec |
| Unsaved edit | Template and Roll over greyed out with "Save first…" | page test + browser spec |
| Edit after the dialog opened, then confirm | Warning toast, no RPC | page test |
| Save in flight | Greyed out "Wait for the save to finish."; confirm refuses | page test + browser spec (save held by a route) |
| After Save | Template stores the on-screen rate (read with SQL); Roll over makes a quote with it | browser spec |

## Open business decisions

None. Settled by Mason on 2026-12-13: job sections greyed out; booked warning; empty untouched section skips the question. Review rounds (Opus UI, timing, tests; compliance) widened the job rule to match the server and the save-in-flight check to every save-like action; the business answers are unchanged.

Cold challenge: skipped (screen-only, no server or data change, two guards on existing paths); Luna and Sol still review.
