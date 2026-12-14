## 2026-12-08 — A draft rolled over while the B7 close is rolled back is checked only for need dates if sent before the re-apply

**Severity:** HIGH (Sol round 3 H4; earlier Sol r1 M14, r2 L17), accepted by Taha 2026-12-08. **Area:** Bookings / stock holds. **Status:** OPEN, accepted, rollback only. **Owner:** Taha. **Tracked:** B7 (`20270420170000_rollover_close_prompt`).

The rollback (`scripts/smoke/rollover-close-prompt-reverse.sql`) restores 20270420160000's rollover body, which records no copied Firm quantity. The Send check stays in place, but a booking rolled over and sent inside that window has no copy to compare, so only its need dates are checked. Re-applying B7 backfills the copy for drafts of open sources that were not sent yet.

**Workaround:** a rollback is operator-run and short. If one is needed, re-apply B7 before reps roll over again, or check any booking rolled over and sent in between against its old booking's remaining Firm.
