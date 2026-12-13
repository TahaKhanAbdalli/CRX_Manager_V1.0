## 2026-12-12 — The quote rate notice can miss or stop early after a product change

**Severity:** LOW. **Area:** Quote Builder product changes. **Status:** OPEN.
**Owner:** unassigned. **Tracked:** #3567 review.

Changing from a product with a blank rate to a product with a catalog rate fills the new rate without a notice. When a replacement has no default rate, choosing a unit dismisses the request to enter a rate even if the rate is still blank. Save still requires a complete rate and unit on rate-based lines. Update the notices to describe the new rate or the remaining input without changing the quote's calculations.
