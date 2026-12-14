## 2026-12-08 — B7 close prompt: Sol round 3 MED and LOW follow-ups

**Severity:** MED/LOW (Sol B7 round 3 on `8857f8728`). **Area:** Bookings / rollover / close prompt. **Status:** OPEN, deferred (Taha 2026-12-08, ship B7 Tue). **Owner:** Taha. **Tracked:** B7 follow-up.

Data and locking:
- M5: a deleted, never-sent successor closed by application blocks a pre-B7 sibling with the "sent or drawn on" wording.
- M6: on pre-B7 sibling data, one key used through two successors can replay the first's close receipt.
- M7: a close racing the successor's first Send can answer "send first" though the Send just committed (retry works).
- M8: after a rollback and re-apply, a blank copy of a finished booking can't be told from a missing one.
- M9: at REPEATABLE READ, two concurrent rollovers of one booking can both create drafts (the app runs READ COMMITTED).
- M10: the season check refuses only a NULL, not a same or earlier season.
- M11, M12: the pre-existing prorate and $0-price items (`2026-12-08-rollover-prorate-and-missing-price.md`) can also weaken the stale-copy check.
- M13: a legacy line with no section is not copied.
- M14: the release preview lists products from current lines only (holds are rebuilt from lines, so this needs legacy data).
- M15: a draft source with a scheduled job shows no reminder on its successor.
- M16: a sent successor that later expires drops the reminder while the old booking is open.
- M21: the migration locks the link table before installing the quotes triggers; apply in a quiet window.

Screen:
- M17, M18: rare read races (a stale opening read; a close reply after the booking left and came back).
- M19: the same-key retry covers only a lost reply with no error code.
- M20: an open-work refusal relies on the follow-up read to show the blocker.
- L22: a Roll over refusal can toast on the next booking if the user moves on first. L23: a booking moved back to draft and re-sent can reopen the dialog. L24: "Open since" for pre-B7 bookings comes from `sent_at`. L25: the once-only refusal suggests changing a successor that was deleted. L27: 0.004 shows as 0.

Proof:
- L26: the provers hard-code the candidate file names; update them in the same change as the merge restamp. L28: the gap checks count any refusal, not the expected code.

Luna round 10 (on `a48805f1a`, after the rolled-over money fix): its 4 HIGHs are Sol round 3's H1–H4, already accepted; 14 of its 15 MED/LOW are the items above. One is new:
- N1: a sales rep may roll over another rep's booking, but only the old booking's own rep or an admin is offered the close or may run it, so the rep who rolled it over must ask them (the old hold stays until then).

Sol round 5 (on `73a42fb03`, after the money fix): H1, H2, H4 and H8 are round 3's H1–H4, already accepted. H5 (rolled-over drafts made before the fix still email $0.00) is fixed: the migration stores their money once (step 5). Accepted and logged (Taha 2026-12-08):
- H3: send A, send B, dismiss the close, then roll B into C and send C. A, B and C all hold the same remainder until A and B are closed; B's reminder still shows A is open. Same as the accepted "dismiss keeps the old hold" design, one level deeper.
- H6: extends N1. If another rep rolls a booking over by mistake and deletes the draft, the booking can't roll over again (rolled over once, ever), and a signed-in user can't restore the deleted draft. An admin restores it or the owner re-creates the booking.
- H7: raised from MED to HIGH. The prorate item in `2026-12-08-rollover-prorate-and-missing-price.md`: saving a 0.01-acre copy without editing it turns 0.5 gal into 1 gal and doubles that line's total.
- New MEDs. M10: line profit uses the line's cost snapshot and the booking's cost uses current cost, as save_quote does. M11: the money writer trusts the price columns to hold finite, whole-cent values (no constraint checked). M16: the already-closed reply comes before the successor's Send check. M23: the preflight doesn't look for overloads of the private helpers. M28: draws on the old booking after the successor's Send leave the successor's copied quantity unchanged at close.

Sol round 6 (on `cbb92ae9a`, after the $0.00-draft fix): no blocker. H2, H3, H5–H9 and H11 repeat items accepted above. Accepted and logged (Taha 2026-12-08):
- H1: a line with a price but no stored quantity (legacy data only) still totals $0.00, on a new rollover and in the one-time fix, because the copy keeps quantities as they are. Before B7 the same email showed $0.00 too.
- H4: was M15 above. Roll an ordinary draft A into B and send B first: A has no close prompt, so sending A later holds the remainder a second time.
- H10: during a rollback window the restored rollover body stores $0.00 again. A re-apply fixes the unsent drafts (step 5); one sent during the window keeps the $0.00 version it froze.
- MED/LOW: mostly the items above. New: a missing unit conversion makes $ per acre wrong (as save_quote does); the preflight doesn't check the rollover link trigger's function; prices are read per line, so a price change mid-rollover can split one SKU. L45 (the header still said a deleted draft can be redone) is fixed.

Mason's review (Claude Opus, on `d60578174`): no BLOCKER/HIGH. MED 2 (a rollover of a cancelled, never-sent rollover could never be sent) is fixed: the parent check now blocks only while the parent is a draft or was deleted. MED 1 is Sol r6 H4 above. LOWs deferred:
- L1: in the close RPC, `IF v_src.status <> 'closed_short'` is always true; the open-work check could read as unconditional.
- L2: the postflight pins the rollover body only, not the send guard, restore guard, close or state functions (body, SECURITY DEFINER, search_path).
- L3: during a rollback window every open of a sent, accepted or closed booking logs a "function does not exist" error to Sentry (the dialog's state read). Harmless to users.
- L4: the first-Send backfill lists sent, revised, accepted and closed_short; declined, expired and closed_by_application count only through a quote version (every Send since 20261105 has one).

Sol round 7 (on `55026a497`, after Mason's MED 2 fix): no blocker, and nothing about the changed parent check. Its 11 HIGHs all repeat accepted items: draft source sent after its successor (r6 H4), job on an unsent rollover (r3 H1), legacy descendants (r3 H2), three holds after a dismissed close (r5 H3), draws after Send (r5 H5), another rep's deleted mistake (r5 H6/N1), prorate (r5 H7), a priced legacy line with no quantity (r6 H1), the rollback-window stale copy (r3 H4) and $0.00 (r6 H10). One was raised from MED: a missing catalog price copied as $0 (`2026-12-08-rollover-prorate-and-missing-price.md`, pre-existing since June). New MED: the one-time money fix skips an unsent draft whose lines are all free but carry cost (its total stays $0.00, which is right for a free quote). The rest repeats rounds 3, 5 and 6.

Sol final round (on `89f557a7b`, the merged and restamped head): no blocker, and nothing wrong with the merge or the restamp. 12 of its 14 HIGHs repeat accepted items (rounds 3, 5, 6, 7). Two variants accepted and logged (Taha 2026-12-08):
- H3: from Mason's MED 2 fix. Sent A holds 100 gal; roll A into B, cancel B, roll B into C (copied blank), type Firm 100 into C and send it: A and C both hold 100. It needs the rep to enter the quantity by hand on a blank copy, and A can still be closed with Close short; before the fix, C could not be sent at all. Narrowing the check would block a blank child of a cancelled parent while the grandparent still holds.
- H8: a variant of the "first Send only" decision. After a booking is re-sent, the need-date check is skipped, so a rep can clear a Firm section's need date and re-send; the hold is then undated.
- L50: the preflight error and some comments in `20270420170000_rollover_close_prompt.sql` still name the old stamps (`20270417160000`, `20270417170000`). The body is kept as Sol reviewed it; changing the text means another Sol run.
