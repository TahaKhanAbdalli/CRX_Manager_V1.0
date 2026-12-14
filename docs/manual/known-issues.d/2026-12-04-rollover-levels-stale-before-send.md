## 2026-12-04 — A rolled-over booking's copied levels can go stale before it is sent

**Severity:** HIGH (Sol). **Area:** Bookings / stock holds. **Status:** FIXED by `20270420170000_rollover_close_prompt` (B7, Taha 2026-12-06; not applied when written). **Owner:** Taha. **Tracked:** #2770 item 4 follow-up.

Roll over (20270420160000) copies each open section's level and its undrawn quantities when the new draft is made. If the old booking changes before the new one is sent, the copy is not refreshed. For example, the old booking's remainder may be delivered, or the old booking may finish. A Firm section copied from it can then still hold its full copied quantity once sent.

**Workaround:** if the old booking changes before you send the new one, re-set the new booking's levels and quantities first.

B7 will add a per-product Send check: Send is refused while a product the old booking drew more of since the copy is still at its copied Firm quantity. Its design inputs are the two gaps Sol found in a first version (round 4):
- A section re-created under a new id escaped the check.
- During a rollback, the check is absent until the re-apply.

**Fix (B7):** Send is refused per product while a Firm quantity is still exactly what was copied and the old booking has since been drawn below it (`ROLLOVER_SOURCE_CHANGED`, naming the product and what is left). It is compared across all Firm sections, so re-making a section does not get around it.
