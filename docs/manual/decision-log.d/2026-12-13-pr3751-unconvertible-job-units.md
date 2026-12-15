## 2026-12-13 — Booking jobs refuse units that cannot convert (#3751) Sol round 6

**Decision (Mason, 2026-12-13):** Option A for #3751: block the edit. A job scheduled from a booking may not save a product line in a unit that cannot convert to the product's stock unit (for example grams on a pound product). Mason then said "ok finish the work", approving further Sol rounds on #3751.

**Why:** Sol rated both ways of counting such a line against the booking HIGH (round 4: the booking could drop to 60 pounds on a 40 gram job; round 5: 140 pounds reserved and a false Purchasing shortage). No count is right, so the line is refused, the same way scheduling already refuses mixed units.

**What this forbids/implies:** `save_job` and every other writer of `job_chemicals` refuse such a line with `JOB_UNIT_UNCONVERTIBLE` for jobs linked to a booking. Lines saved before the refusal stay until their job is next saved. A completed legacy job's draw counts once against the booking, as Purchasing counts it.
