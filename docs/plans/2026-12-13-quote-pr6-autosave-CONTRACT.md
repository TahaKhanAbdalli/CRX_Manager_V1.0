# Quote Page Upgrades PR 6: auto-save quote drafts (#3285, plus #3672) — behavior contract

Sources: `docs/plans/2026-12-07-quote-page-master-list.md` › PR 6; issue #3285 (Mason 2026-12-07: auto-save every 30 seconds); follow-up #3672. Read at `origin/staging` 1164381c4d (after PR 5 #3740).

## 1. Outcome and authority

- A saved quote **draft** with unsaved edits saves itself every 30 seconds, so a big quote is not lost when the rep forgets Save draft. A small line beside the quote's title (desktop and phone) says what happened: "Auto-saving…", "Auto-saved 12:04 PM", "Not saved: fix 2 items.", "Auto-save stopped: press Save draft." or "Auto-save is off: a job was scheduled from this quote."
- Smallest change: an interval in `src/pages/QuoteBuilder.tsx` that calls the existing `saveQuote('draft')` (same `save_quote` RPC, same idempotency key, same row-version check, same payload) with a quiet flag. The form problems come from PR 5's shared `findQuoteSaveProblems` / `notSavedMessage` (`src/lib/quoteSaveCheck.ts`); no second copy of those rules. Files: `src/pages/QuoteBuilder.tsx`, `scripts/local-app/e2e/quote-autosave.spec.ts`, docs. The logic lives in the page's state and timing, so the browser test is the proof; existing unit tests of the page still run.
- No database, RPC, RLS or `src/components/ui/` change. Who may save is unchanged: auto-save only runs where Save draft is enabled for this user (`canEdit`, not `draftEditLocked`), and `save_quote` enforces the same authority it does for Save draft.
- The timer is new because nothing in the page saves without a click; it is a plain `setInterval`, cleared on unmount.

Facts (newest bodies):
- `save_quote` (`20270407100000_booking_confidence_switch_on.sql`): a draft save writes the quote and its lines, keeps section ids, and ends with `_sync_quote_job_reservations` → `_sync_planned_holds`. A **draft holds no stock** ("A draft holds nothing until it is sent"), but a draft section's **scheduled spray job** has its product reservation re-synced on every save. `sent_at` is only set when the payload says `status: 'sent'`; versions are only made by Send / Mark presented (`create_quote_version`), never by `save_quote`.
- `handleSaveDraft` also calls `create_planned_holds` for a Planned quote after the save. Auto-save never calls it.
- Save locks the form (`formLocked` disables the fieldset). Auto-save must not, or the box being typed in loses focus every 30 s.

## 2. Behavior

**When it runs.** A fixed 30-second timer (so a change is saved within about 30 s; a background tab may run it later). Each tick starts an auto-save only if ALL hold:
1. The quote is already saved (`/quotes/:id`, loaded: `quoteId === id === installedQuoteId`, not loading) and its loaded status is exactly `draft` (not the `status || 'draft'` fallback). Never a new quote (it never creates the first copy), never sent / revised / accepted or closed quotes (a save there would change a live booking).
2. It has unsaved edits (`isDirty`), the user can edit it (`canEdit`), and no reload is required (`quoteVersionRecoveryRequiredRef`).
3. Nothing else is running or asking: no Save / Mark presented / convert / draw / book-as-order / template draft (`formLocked`), no Revise, no job being scheduled, no email being sent, and **no pop-up open** (any `[aria-modal="true"]` on the page: Preview & send, Book, Schedule, the acres check, below-cost approval, unsaved-changes, stale-save). So it never runs during Send, Book or Schedule.
4. Not in Customer View. Products, fields, customer and quote number have loaded (otherwise it just waits for the next tick).
5. No section has a live scheduled job (`hasLiveJob`): saving would re-sync that job's reservation, and auto-save never touches holds or orders. That draft keeps Save draft only, with the line "Auto-save is off: a job was scheduled from this quote."
6. Auto-save is not paused (below).
7. Right before sending, it reads the `jobs` table for any job on this quote (made elsewhere since the page loaded, or from a section since removed); any job, or a failed read, pauses it. Also right before sending, it checks that nothing was typed and no pop-up opened since the tick; if so it waits for the next tick.

**Draft problems.** Before sending anything it runs PR 5's `findQuoteSaveProblems`. Any problem: no request, no toast, no jump, no problem list; just the line `notSavedMessage(n)` ("Not saved: fix 2 items."). It checks again on the next tick, so fixing them lets it save.

**Quiet refusals pause it.** Anything else that stops the save — acres that need the "are these right?" check, a booked-price rise needing "Grower agreed", a tier choice, a below-cost line needing an admin's approval, a stale-write / payload conflict, a lost reply, a missing receipt, an error — shows no pop-up and no toast; the line says "Auto-save stopped: press Save draft." (not "not saved": a lost reply may have saved) and auto-save pauses. Pressing Save draft (or Ctrl+S) runs today's full Save with all its questions, dialogs and messages; a successful Save draft un-pauses auto-save. Opening another quote or reloading clears the pause. The below-cost case sends `save_quote` directly without a reason and without `runWithBelowCostApproval`, so the approval box and its toasts are never reached. A conflict is not latched either: Save draft sends the same request, meets the same refusal and opens today's dialog. One exception keeps today's warning: if the save **committed** but the database priced a line at a changed catalog price, the existing "reload to see the saved prices" dialog and toast show, because the rep must know the stored prices differ from the screen.

**Edits typed during an auto-save.** The form stays editable. The page records the form (minus the page's own bookkeeping: saved section ids and booking-level baselines) when the request goes out. The quote turns clean only at the moment React commits "clean", and only if the form then still equals what was sent; otherwise it stays "unsaved" (Save draft on, leave-page warning on), even if it was typed back to the older saved form (the database now holds the sent one). The reply marks as saved only what it carried: the commission split's "changed" flag is cleared only if the split was not touched again (an edit counter), a section's level baseline only if its level was not changed again (new sections keep theirs), the section-acres fill marks only for lines that were sent, and "Use Tier N" undo only if no new choice was made. Lines added during the save get their ids on the next save, as today (`switchedLineKeysRef` covers a product switched mid-save).

**Manual actions during an auto-save.** While one is in flight (usually under a second) Save draft and Ctrl+S are off and show the spinner; anything that reaches `saveQuote` (Save, Mark presented, Revise), Schedule job and Cancel quote refuse with "An auto-save is finishing. Try again in a moment." They do not wait and resume, because a waiting handler would resume with the form as it was when clicked. So two saves never race on the one retry key or row version. Template and Roll over already refuse unsaved quotes. A request that never answers blocks these the same way a stuck manual Save locks the form today.

**What it never does.** Never calls `create_planned_holds`, never sends `status` other than `draft`, never sets `sent_at`, never creates a version, never runs on a quote with a job, never converts or books.

**#3672 (edit lost right after a new quote's first Save).** Cause: after the first save, the page moves to `/quotes/<id>` and reloads the quote; for a moment the unlocked form shows before the reload's skeleton, and anything typed there is replaced by the reloaded copy. Fix: a create's Save draft keeps the page showing the loading skeleton from the moment the save commits until the saved quote has loaded, so there is no window to type into. The reload itself is unchanged.

## 2b. Timing

| Case | Server | Screen |
|---|---|---|
| Auto-save and Save draft pressed together | One request at a time | Save draft is off and spinning while the auto-save runs; a press that gets through is refused with "An auto-save is finishing"; edits typed meanwhile stay unsaved for the next save |
| Auto-save reply lost | Key retained (existing rule) | Paused, "Auto-save stopped: press Save draft."; Save draft replays, or if edited since, meets today's payload-conflict reload dialog (same as a manual retry after a lost reply today) |
| Two tabs edit one draft | Row-version check refuses the older one | Auto-save pauses quietly; Save draft opens today's reload dialog |
| Edit during auto-save | Request holds the earlier form | Form stays "unsaved"; next tick saves the edit |
| Rep leaves the quote mid auto-save | Save may commit | Nothing shown on the next quote: auto mode shows no toasts, and the reply is dropped by the session and mounted checks |
| Timer tick while Save draft was just clicked | Click's state commits before any timer task (React flushes discrete events synchronously); the tick sees the lock | Only Save runs |

## 3. Delivery

One screen PR into `staging`; no database change.

## 4. Proof cases

| When | Then | Proof |
|---|---|---|
| A saved draft is edited and left alone for 30 s | One `save_quote` with `status: draft`; the database has the edit; the line says "Auto-saved"; Save draft says "No changes to save" | e2e |
| A brand-new quote is edited for 30 s | No `save_quote` request | e2e |
| A saved draft's line is set to quantity 0 | No request; the line says "Not saved: fix 1 item."; no toast, no problem list | e2e |
| Fixing it | The next tick saves | e2e |
| A field is typed while an auto-save is in flight (slowed request) | After it commits the quote is still "unsaved"; the next save stores the typed value | e2e (route delay) |
| Preview & send is open for over 30 s on a dirty draft | No `save_quote` | e2e |
| A sent quote is edited (Revise) for 30 s | No auto-save | e2e |
| A job is made from the draft after it loaded | No save; "Auto-save stopped"; after reload "Auto-save is off…" | e2e |
| An edit typed back to the old saved value during a save | Stays unsaved; next save stores it | e2e (route delay) |
| A below-cost line | No approval box, no toast; line says press Save draft; Save draft then behaves as today | code path (direct `send(null)`), not run in the browser |
| #3672: new quote, Save draft, type a rate at once | The typed rate is on screen after the load and Save draft is on (the edit is kept as unsaved) | e2e, 5 runs |
| No holds/versions/sent date | `inventory_holds`, `quote_versions` and `sent_at` for the draft unchanged after auto-saves (a regression guard: a non-Planned draft holds nothing either way) | e2e SQL |
| Another tab saved first (stale) | "Auto-save stopped", no dialog; Save draft then opens today's reload question | e2e |

Everything runs against the local Docker database with invented data.

## Challenge (Astra gpt-6.3-astra high, 2026-12-13): 78 findings, settled

Corrected in this contract: skipping a draft whose job the page does not know of (2-4: fresh jobs read before each save), exact `draft` status (7), edit-and-revert and late-batched keystrokes (11-12: checked when "clean" commits), commission flag, level baselines, new sections, tier undo, acres fill (13-17), preflight drift (19, 31: re-check before sending), second tick (24: in-flight ref), waiting handlers resuming stale (25-27: refuse instead of wait), Cancel during a save (28), quiet below-cost and conflict paths (38, 41, 33), transient loading not pausing (50), wording for unknown outcomes (51), the line's states (59), Customer View (61: skipped).

Disproved with evidence: 1 (live read-only query 2026-12-13: 0 active booking holds on drafts, 0 drafts with jobs; `_sync_planned_holds` holds nothing for a draft, and Save draft runs the same writer), 9 (payload is byte-for-byte Save draft's), 18 (in auto mode the quote is already dirty, so the one-shot skip cannot mark it clean), 25 (a click's state commits before a timer task runs), 34 (the runner re-checks the session after `saveQuote`), 46 (`saveQuoteIntentScope` scopes the key per quote), 54 (a failed reload shows `LoadFailedState` with Retry).

Same as Save draft today, unchanged and not widened in kind (only in frequency): 20 (a line with no product is not saved), 37 (a request that never answers), 42-45, 47-48 (lost replies, legacy receipts, a committed save whose follow-up read fails). Declined: 70-71, 74 (a server-side auto mode or kill switch needs a database change; auto-save writes exactly what Save draft would, on the rep's own drafts only), 62 (PR 5's shared wording is reused on purpose), 68 (performance: one save per 30 s at most, measured in PR 11's timing work). Proof cases trimmed to the ones that would catch a plausible mistake (63-67).

## Open business decisions (asked 2026-12-13; built with the recommended answers, all reversible)

1. **Activity feed** (Astra 60): `save_quote` adds a "Quote Q-… saved" activity line on every save, so a rep editing for 20 minutes adds up to about 40 lines. Recommend: accept for now, and a later small database change marks auto-saves so the feed can fold them. Alternative: hold PR 6 until that database change.
2. **No discarding by leaving** (Astra 57-58): today a rep can try prices, then leave without saving and nothing is kept. With auto-save, a draft keeps whatever was on screen 30 s ago. Recommend: accept (it is what auto-save means; Revert/versions are not affected because drafts have none).
3. **Drafts with a scheduled spray job** (Astra 10): auto-save is off for them, because saving re-syncs the job's stock and the spec says auto-save never touches holds or orders. Recommend: keep off; Save draft still works.

## Targeted re-check (Astra, same day): 30 findings, settled

Fixed: a refused or lost auto-save now leaves the quote unsaved even if typed back (1); the in-flight form is recorded only once the request is really sent (2); the runner checks the form on screen before marking clean (4); an auto-save running for one quote no longer blocks another quote's buttons (6, 7); "stopped" shows only while there are unsaved edits (8); the commission baseline uses the "changed" flag the request carried (9); a level changed during a save keeps the sent level as its saved baseline (10); a review tick counts as an edit (11); acres fill marks are cleared only if unchanged since the request (12, 13); a tier or customer change during the check waits for the next tick (17); the pre-send checks, and now the jobs read, run before the retry key is used (19, 22: the job window is only the save's own trip); the re-check requires the page still mounted (21); a cancelled job does not stop auto-save, and a job stops it with the "off" wording (24); Save draft refuses before locking the form (26).

Disproved: 23 (`jobs_select` lets every admin and sales rep read every job; only they can save quotes), 16 (`switchedLineKeysRef` skips a switched line's reply). Accepted with reason: 3 and 11's side effect (an extra identical save), 14-15 (tier undo after a mid-save tier choice; rare, undo only), 18 (fixing acres mid-check needs one Save press), 20 (`canEdit` covers the edit lock), 25 and 27-28 (a click's state commits before any timer task; the unsaved edit stays visible), 29-30 (same as Save draft today; quiet in auto mode).

## Luna round 1 (gpt-6-luna xhigh, head bfce4a32fa): 0 BLOCKER, 0 HIGH, 1 MED, 2 LOW

Fixed: a Mark reviewed tick no longer leaves the quote unsaved and saves it twice (the save's own reset of the tick is not an edit; browser case 8, which failed before the fix); the preview's Save quote button shows Saving… during an auto-save.

Accepted as a known limit (MED): "a cancelled job does not stop auto-save" holds for jobs cancelled before the quote opened. If someone else cancels the job while the draft is open, auto-save stays off until the quote is reloaded; Save draft and the leave-page prompt still protect the edits. Rare, and the safe direction (no save rather than a wrong one).

## Sol round 1 (gpt-6.2-sol high, head 5420f0d387): 1 HIGH, 7 MED, 2 LOW, 1 pre-existing LOW

Fixed (HIGH): a line with no product yet is left out of every save, so auto-save marked its typed quantity or note saved. Auto-save now waits while any line has no product and the line says "Auto-save waits: pick a product for the new line." (browser case 9).

Not fixed here, each rare or display-only, named as follow-ups: an admin's cost and margin column is not refreshed after an auto-save (Save draft refreshes it; the database saves the right cost); withdrawing the Keep Tier tick during the sub-second job read; a product switch during a save that the catalog repriced loses its reload warning; a reprice toast after leaving the page mid-save; a stalled request on one quote blocks auto-save on the next until it settles (already the hung-request follow-up); a job cancelled elsewhere (Luna round 1, accepted above); a level tag shown again after two level changes mid-save; the retry test does not cover a lost reply. Refuted: scheduling copies the saved quantity another person saved, the same as a manual Save from another tab today (no new path). Pre-existing: the shared Save-check reports a negative acres only after a negative rate on the same line is fixed.
