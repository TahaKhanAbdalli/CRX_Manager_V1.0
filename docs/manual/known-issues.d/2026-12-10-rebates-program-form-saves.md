## 2026-12-10 — Rebate program form: lost-reply duplicate, late reply, fractional cents

**Severity:** MED. **Area:** Rebates. **Status:** OPEN. **Owner:** unassigned.

Found by the Sol review of the program-delete change (not caused by it). Three gaps on the Rebates screen's program and claim forms:

- A new program that saved but whose reply was lost can be created a second time by pressing Create Program again.
- Cancelling a pending program or claim save and opening another form lets the first reply close the newer form and discard its draft.
- A per-unit rebate such as $0.015 is saved as $0.02 with no warning, because the form accepts fractions of a cent.

The claim-save version of the lost-reply duplicate is already logged in `2026-12-03-rebates-claim-retry.md`.

**Added 2026-12-10 (Sol review of PR #3515):** double-clicking a claim status change (for example, marking a claim paid) can write the same Activity entry twice. The claim itself changes once.
