## 2026-12-04 — A rolled-over booking's old season keeps its hold after the new one is sent

**Severity:** HIGH (Sol). **Area:** Bookings / stock holds. **Status:** FIXED by `20270420170000_rollover_close_prompt` (B7, Taha 2026-12-06; not applied when written). **Owner:** Taha. **Tracked:** #2770 item 4 follow-up.

Since roll over keeps each section's level (20270420160000), a rolled-over open Firm booking holds its remainder once the new one is sent. The old booking keeps its own Firm hold at last season's need dates, as rule 9 says ("the old booking stays open and counted until the new one is sent"). Phase B B7 says the rep then confirms closing the old remainder, but that prompt is not built yet. Until it is, both bookings can count toward holds and purchasing until the old hold expires (14 days after last season's need date) or someone closes it. Nothing is billed twice.

**Workaround:** after rolling over an open Firm booking and sending the new one, close the old booking's remainder by hand (Close short on the old booking).

A finished booking (accepted, closed, expired) rolls over blank, so it is not affected.

**Fix (B7):** when the new booking is sent, a prompt offers to close the rest of the old one (same close as Close short), and a reminder stays on the new booking until it closes. It is refused while the old booking has an open order or job, and each one is named.
