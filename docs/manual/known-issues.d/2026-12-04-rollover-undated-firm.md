## 2026-12-04 — An undated Firm section rolls over undated

**Severity:** HIGH (Sol). **Area:** Bookings / stock holds. **Status:** FIXED by `20270420170000_rollover_close_prompt` (B7, Taha 2026-12-06; not applied when written). **Owner:** Taha. **Tracked:** #2770 item 4 follow-up.

Roll over (20270420160000) moves each section's need date into the target season. An older Firm section with no need date stays undated. Some were set at the switch-on, before a date was required. Once the new booking is sent, that section's hold has no need date to expire from, and it shows on the "Firm, needs a date" list.

**Workaround:** give every Firm section a need date before sending a rolled-over booking.

**Fix (B7):** a rolled-over booking can't be sent while a Firm section has no need date (`ROLLOVER_FIRM_NEEDS_DATE`, naming the section).
