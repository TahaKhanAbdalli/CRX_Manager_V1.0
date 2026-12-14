## 2026-12-08 — Close the rest: a linked job or order going live during the close (disputed)

**Severity:** HIGH (Sol B7 round 3, H3; also Sol r1 H5, r2 MED 5), disputed and accepted by Taha 2026-12-08. **Area:** Bookings / stock holds. **Status:** OPEN, disputed. **Owner:** Taha. **Tracked:** B7 follow-up.

`close_rolled_over_source` reads the old booking's open orders and jobs, then closes it short. Sol's concern: a writer that turns a linked job or order live between the two. For jobs, trigger `jobs_live_on_open_booking` (BEFORE INSERT/UPDATE OF quote_id, quote_section_id, customer_id, status, deleted_at) locks the booking FOR SHARE when a job is reopened or newly linked, so it waits for the close, then refuses because the booking is closed. Orders going back to confirmed were not traced.

**Check:** trace every path that sets an order on a booking back to confirmed or partially fulfilled; if one skips the booking lock, add the same refusal.
