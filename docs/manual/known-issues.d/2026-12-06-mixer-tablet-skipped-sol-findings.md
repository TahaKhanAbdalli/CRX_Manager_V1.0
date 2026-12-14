## 2026-12-06 — Mixer tablet: two Sol findings Mason skipped, kept as follow-ups

**Severity:** MED. **Area:** Field app mixer tablet (`/mixer`). **Status:** ACCEPTED 2026-12-10 (Mason, "Leave both as is": sales reps keep the same load-correction rights as office and applicators; no office review flag for a missing leftover). **Owner:** Mason. **Tracked:** PR #3169 (skip record `docs/manual/decision-log.d/2026-12-06-pr3169-sol-skip-de4dd9e8748a.md`).

Mason skipped both remaining Sol HIGH findings on #3169 and asked for them to be recorded as follow-ups. Field loading stays switched off until the second one is done.

- **Who may correct a load (mt-a).** Office users (admin, and sales reps with Jobs) and applicators can correct any load until work links to it; after that, admin only. That is the approved contract (`docs/plans/field-application/CONTRACT-batch-stock.md`, Who may act), which `correct_field_load` enforces. Sol wants a sales rep limited to loads they confirmed. If Mason wants that, it is a small database change to `correct_field_load`. The screen adds no rule of its own.
- **A missed leftover before the next tank (mt-d).** If a mixer skips the leftover step, the rig's next tank saves with no carry-in, so the carried chemicals do not show on the new load. The screen cannot see the rig's last load for an applicator. Next: a small database PR that flags the next tank for office review whenever the rig's previous tank has no leftover recorded.
