## 2026-12-08 — A rollover chain made before B7 can let a second branch send

**Severity:** HIGH (Sol B7 round 3, H2), accepted by Taha 2026-12-08. **Area:** Bookings / stock holds. **Status:** OPEN, legacy data only. **Owner:** Taha. **Tracked:** B7 follow-up.

Before B7 (rollover links are recorded from 3 Dec, `20270323130000`), a booking could be rolled over again after its new booking was deleted. If A was rolled to B, B to C, C was drawn on by a job, B was deleted untouched and A rolled again to D, B7's Send check on D looks only at B (never sent or drawn on) and lets D send, so D and C can hold the same remainder. B7 rolls a booking over once, so new data can't form this shape.

**Check:** a read-only count of links whose source has two successors made between 3 Dec and B7's apply shows whether any exist.
