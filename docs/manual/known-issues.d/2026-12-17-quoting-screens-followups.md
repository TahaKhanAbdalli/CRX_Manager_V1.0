## 2026-12-17 — Quoting screens hotfix: small items left for later (#4118, #4121, #4127)

**Severity:** LOW. **Area:** Quotes, crop programs. **Status:** OPEN.
**Owner:** Taha. **Tracked:** #4127.

- **LOW: a cleared Quantity box on a quote line shows "0"** (retest of #4123 by Mason's agents, 2026-12-17).
- **LOW: the quote PDF's "Prepared by" can print "Pending user <id>"** for a user whose profile has no name yet (same retest).
- **Fixed in this hotfix from #4127:** Enter after erasing a customer's name no longer picks the first customer listed; a crop program row with a rate or staff note but no product now stops the save instead of being dropped.
- **The rest of #4127 stays open there.** First of them: a section's price per acre is figured on the product's current stock unit, not the unit saved on the line, so it is wrong if the stock unit changed after the quote.
- **MED (Sol round 11 on #4115): a lost reply just after a quote's first version is stored** makes the next Email ask for a page reload. Nothing is sent twice; after the reload it works.
- **LOW (same review): the KI-193 note in `KNOWN_ISSUES.md`** says a direct save could still send a quote. The status trigger already refuses that; correct the note in the next docs change.
- **LOW (same review): `scripts/smoke/prove-first-send-check-real-schema.mjs`** leaves its invented rows in a container that is reused. It only runs on local Docker.
- **LOW, already in the live app (source-confirmed, not reproduced): a section with both a live and a cancelled job can look unlocked.** The quote screen keeps one job per section, the last row it reads, in no set order. If that is the cancelled one, the section and its products can be moved and its acres changed.
