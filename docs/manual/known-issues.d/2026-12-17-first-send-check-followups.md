## 2026-12-17 — First-send check: small items left from its final reviews (#4115)

**Severity:** MED–LOW. **Area:** Quotes (first send, rollover). **Status:** OPEN.
**Owner:** Taha. **Tracked:** #4115 (review by Mason's agents 2026-12-16; Sol round 14, clean, 2026-12-17).

- **MED: the rolled-over Firm limit covers only products copied as Firm.** A product copied as Maybe, then moved to a Firm section and raised before the first send, is not compared with what last season has left.
- **MED: a price set by hand is accepted without comparing it with the saved unit price.** If an old line's `price_override` and `price_per_unit` differ, the saved unit price goes out. The screen writes both together.
- **MED: a rate line whose stored quantity is zero or blank passes the check.** Emailing a rolled-over draft does not save first, so nothing fills it in.
- **MED: a rate unit with stray spaces is refused as unknown**, and saving does not cure it. Pick the unit again.
- **MED: a catalog price cleared after a rollover counts as an explicit $0**, so a free line can go out.
- **MED: the Roll over dialog stays open when the rep moves to another quote** and then acts on that quote.
- **MED: the check's behaviour is proved by `npm run proof:quote-first-send-check` (Docker), not in CI.** CI checks its text and pins only.
- **MED: after `quoting-release-reverse.sql`, the new per-acre figures stay stored** until each quote is saved again.
- **LOW: Mark as presented shows the general failure for `ROLLOVER_ALREADY_ROLLED`**, not the database's message.
- **LOW: `quote_is_rollover_draft` checks the role, not Quotes page access.** It returns yes or no only.
- **Already live, rated HIGH by Sol: a finished job from a Maybe section comes off Firm when the booking is rolled over.** With 10 Firm and 6 used by a Maybe job, 4 Firm are copied. Firm first is the rule decided on 2026-12-06 (`decision-log.d/2026-12-06-rollover-close-prompt-b7.md`), made because order draws are recorded per product. Job draws do know their section, so they could come off it first. Needs a decision before any change.
