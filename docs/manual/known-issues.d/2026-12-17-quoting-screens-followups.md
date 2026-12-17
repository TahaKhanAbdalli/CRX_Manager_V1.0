## 2026-12-17 — Quoting screens hotfix: small items left for later (#4118, #4121, #4127)

**Severity:** LOW. **Area:** Quotes, crop programs. **Status:** OPEN.
**Owner:** Taha. **Tracked:** #4127.

- **LOW: a cleared Quantity box on a quote line shows "0"** (retest of #4123 by Mason's agents, 2026-12-17).
- **LOW: the quote PDF's "Prepared by" can print "Pending user <id>"** for a user whose profile has no name yet (same retest).
- **Fixed in this hotfix from #4127:** Enter after erasing a customer's name no longer picks the first customer listed; a crop program row with a rate or staff note but no product now stops the save instead of being dropped.
- **The rest of #4127 stays open there.** A price saved per an older stock unit now leaves the section's price per acre blank instead of wrong (2026-12-17 follow-ups); the line's own price per acre still uses today's unit.
- **MED (Sol round 11 on #4115): a lost reply just after a quote's first version is stored** makes the next Email ask for a page reload. Nothing is sent twice; after the reload it works.
- **LOW (same review): the KI-193 note in `KNOWN_ISSUES.md`** says a direct save could still send a quote. The status trigger already refuses that; correct the note in the next docs change.
- **LOW (same review): `scripts/smoke/prove-first-send-check-real-schema.mjs`** leaves its invented rows in a container that is reused. It only runs on local Docker.

**From Sol's reviews of #4130 (not reproduced), all in the new crop program editor:**

- **MED: editing the products of an old program groups its mixed-up sections,** which can change their order on a job. A save that leaves the products alone no longer does (2026-12-17 follow-ups).
- **MED: a product added after another admin changed its default rate** starts with the rate from when the editor was opened.
- **MED: a product can't be moved to another section.** It has to be removed and added again, with its rate and note retyped.
- **MED: the bin on a section with products removes them all at once,** with no question or undo. Cancel still discards it before a save.
- **MED: if the product list is slow to load, Add products stays off** with no loading message or retry.
- **LOW: a unit chosen on a row with no product** is dropped on save without a message.
- **LOW: a named section with no products** is dropped on save.

**Already in the live app (same review):**

- **MED: a direct API call can save a different product order on a revised quote.** The screen locks it; the database does not check it.
- **MED: a number box left on an unfinished exponent (`12e`)** saves the last valid number.
- **LOW: the product picker shows the tier 1 price** for a product whose price in the quote's tier is zero.
- **LOW: the product picker's "show 50 more" button** says 50 when fewer are left, and moves the keyboard to the last new row.
- **LOW: clearing a quantity typed by hand and leaving the box** shows 0 again.
- **LOW: a section's price per acre is rounded once, after adding the lines.** Two lines of half a cent each show $0.01 and $0.01, and the section $0.01.
