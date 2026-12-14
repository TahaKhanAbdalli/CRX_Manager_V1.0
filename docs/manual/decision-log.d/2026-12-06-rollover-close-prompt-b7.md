## 2026-12-06 — B7 close prompt: how a rollover closes last season's booking

**Decision (Taha, 2026-12-06):** The B7 close prompt ships together with the rollover keeps-levels fix, as one PR with two migrations (`20270420160000`, `20270420170000`). The design board was approved as drawn.

**Decision (Taha, 2026-12-06):** Closing the rest from a rolled-over booking is refused while the old booking has an open order or a scheduled or in-progress job. This applies only to the new rollover close; ordinary Close short is unchanged.

**Decision (Taha, 2026-12-06):** A booking rolls over again only when every booking made from it, and from those, was deleted and never sent. A draft made by mistake can be deleted and redone. Once a successor was sent, the old booking never rolls over again.

**Decision (Taha, 2026-12-06):** A rolled-over booking can't be sent while a Firm section has no need date, or while a product's copied Firm quantity is more than what is now left on the old booking and the rep hasn't changed it.

- The draw-order gap is closed by taking draws off Firm lines first when rolling over, so the copied Firm remainder is never larger than what is left. Taha approved it on 2026-12-06 ("draw-order: Firm first OK"), in place of a Send refusal. It fits the #2788 rule: draws count for every status, and only an open source carries levels.

**Decision (Taha, 2026-12-08):** The Send check runs only on a rolled-over booking's first Send. A booking that later goes back to sent (accepted, then its order cancelled and the status reverted) is not checked again, because an accepted booking can't be edited and a refused revert would leave it stuck. It may still show the full copied Firm quantity; the close reminder stays on it until the old booking is closed. Alternatives turned down: re-check and refuse (traps the booking), or re-check and warn (new screen text, 3–4h).

**Decision (Taha, 2026-12-08, Sol round 1):** Block rollover chains that skip a Send. A booking rolled over from a booking that is itself an unsent rollover can't be sent until that one is (or, if it was deleted unsent, is redone from the one before it). A deleted draft that was drawn on counts as used, so its source can't roll over again. The first-Send mark is a server-only flag (`quote_rollover_sources.send_checked_at`), not `quotes.sent_at`, which a rep can write. Drafts made before B7 get their copied Firm snapshot backfilled on apply so they are checked too.

**Decision (Taha, 2026-12-08, Sol round 2):** A booking is rolled over once, ever. This replaces the 6 Dec rule that let a never-sent draft be deleted and redone: any booking rolled over from it, deleted or not, refuses a new rollover (`ROLLOVER_ALREADY_ROLLED`), and a mistaken draft is changed instead. Sol round 2 found new HIGHs on the delete-and-redo path for the third round running (the AGENTS.md stop rule); one rollover per booking removes that path. A booking rolled over from an unsent rollover whose parent was then deleted can't be sent; it is deleted.

**Decision (Taha, 2026-12-08, Sol round 3 on `8857f8728`):** Ship B7 with four Sol HIGHs accepted in writing, each logged as a known issue. Sol round 3 was the fourth HIGH round in a row on this design (AGENTS.md stop rule), with B7 due Tue 8 Dec Central.
- H1, a job scheduled on an unsent rolled-over draft holds stock while the old booking still holds it: pre-existing (planned drafts took jobs before B7). `known-issues.d/2026-12-08-rollover-draft-job-holds.md`.
- H2, a chain of rollovers made before B7 (A→B→C with a job on C, B deleted, A→D) lets D send: legacy data only, since rollover links exist from 3 Dec and B7 rolls a booking over once. `known-issues.d/2026-12-08-rollover-legacy-chain-sibling.md`.
- H3, a linked job turned live between the close's open-work check and the close: disputed. Trigger `jobs_live_on_open_booking` locks the booking (FOR SHARE) when a job is reopened or newly linked, waits for the close, then refuses it on a closed booking. Logged in case another path exists. `known-issues.d/2026-12-08-rollover-close-open-work-race.md`.
- H4, a stale copy sent during a rollback window: rollback only. `known-issues.d/2026-12-08-rollover-rollback-window-copy.md`.

**Decision (Taha, 2026-12-08, after the As-built check):** Fix on #3305 before merge: a rolled-over booking stores its line and booking totals when it is made. An unedited copy showed Quote total $0.00, and Email to grower (which does not save first) sent a $0.00 PDF and froze a $0.00 version. The cause is older than B7 (the copy never stored totals; save_quote filled them in at the next save), but B7 copies undrawn quantities, so every copy now looks complete and can be emailed as it is. Turned down: log it as a known issue and ask reps to save before emailing.

**Decision (Taha, 2026-12-08, Sol round 5 on `73a42fb03`):** Fix H5 on #3305: the migration stores the money of every live, never-sent rolled-over draft still at $0.00 (made by the old body, or while B7 was rolled back), through the same helper the rollover now uses. Sent bookings keep what their versions froze. Accept and log H3 (three holds after a dismissed close), H6 (another rep's deleted mistake uses up the rollover) and H7 (prorate, raised to HIGH) in `known-issues.d/2026-12-08-rollover-b7-sol-r3-followups.md`.

**Decision (Taha, 2026-12-08, Sol round 6 on `cbb92ae9a`):** No more code for round 6. Its three new HIGHs (H1 legacy line with no quantity, H4 draft source sent after its successor, H10 rollback-window $0.00) are accepted and logged with the rest in `known-issues.d/2026-12-08-rollover-b7-sol-r3-followups.md`. The $0.00-money area had HIGHs in rounds 5 and 6, so it stops here (AGENTS.md stop rule).

**Decision (Taha, 2026-12-08, Mason's review on `d60578174`):** Fix MED 2 on #3305: a booking rolled over from an unsent rollover is refused only while that parent is still a draft or was deleted. A parent cancelled (or otherwise finished) unsent holds nothing, can't be sent, and was copied blank, so it no longer blocks its rollover. LOWs deferred and logged.

**Sol round 7 (on `55026a497`):** no BLOCKER and no new HIGH; every HIGH repeats an item Taha accepted in writing (r3, r5, r6). One, the missing catalog price copied as $0, is pre-existing since June and now rated HIGH instead of MED; it stays logged in `known-issues.d/2026-12-08-rollover-prorate-and-missing-price.md`.

**Decision (Taha, 2026-12-08, Sol final round on `89f557a7b`):** No blocker and nothing wrong with the merge and restamp. Accept and log H3 (a blank child of a cancelled unsent rollover can hold what the sent grandparent still holds; from Mason's MED 2 fix), H8 (a re-sent booking skips the need-date check; the "first Send only" decision) and L50 (old stamps in a preflight message and comments). Push `89f557a7b` plus this docs commit. The merge stays Taha's; the restamp is redone if staging passes `20270420150000` first.
