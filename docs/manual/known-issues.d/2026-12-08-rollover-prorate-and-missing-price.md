## 2026-12-08 — Roll over rounds prorated acres to 2 places and copies a missing catalog price as $0

**Severity:** MED (Sol B7 round 2, M9 and M16). **Area:** Bookings / rollover. **Status:** FIXED by #4115 (`20270427160400`) once applied: the copied quantity survives a save exactly, and a line with no catalog price is refused at first send. Was pre-existing (in the rollover body since `20260610184534`; B7 re-emits it unchanged). **Owner:** Taha. **Tracked:** B7 follow-up.

1. A rate-based line that is partly drawn gets its acres prorated and rounded to 2 places while its rate is kept, so a very small remainder (0.5 gal at 100 gal/acre) saves 0.01 acre, which recalculates to 1 gal.
2. A product with no tier price for the booking's tier is copied at $0. Whether the below-cost wall on quote lines (KI-156) stops that line on a rollover was not checked.

**Workaround:** check prorated acres and any $0 price on a rolled-over draft before sending it.
