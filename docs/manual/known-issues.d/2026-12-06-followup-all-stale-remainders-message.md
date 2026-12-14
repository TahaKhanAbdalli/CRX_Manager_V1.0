## 2026-12-06 — Delivery Remainders: scheduling when every row is stale shows a raw error

**Severity:** LOW. **Area:** deliveries. **Status:** OPEN.
**Owner:** unassigned. **Tracked:** #2179/#2273 follow-up (PR for `20270419200200_restore_followup_delivery_remainders.sql`).

The raw-code message is fixed (2026-12-10: `NO_PENDING_REMAINDERS` now shows a clear message). The refusal still rolls back the stale-row cleanup, so those rows stay pending; committing that cleanup would need a migration and is left open.

Related, accepted with Mason's 2026-12-06 "keep them listed" decision: a row can stay pending while its order line owes nothing (for example after Cancel Remaining and then a void); scheduling skips it and it keeps its 7/14-day badges. A "dismiss" action on Delivery Remainders would let staff clear such rows.

Also open from Sol round 1 on the same PR (MED):
- Fix Delivery's preview can offer to fix a completed trip that has a live follow-up; the save then refuses with `FOLLOWUP_STILL_OPEN` and rolls back. The preview should show the refusal up front.
- The service-role maintenance restore of a cancelled delivery can bring back a cancelled follow-up without its remainder link, so newest-first cannot see it. Service-role only; no screen calls it.

Skipped by Mason on 2026-12-07 (Sol round 5 HIGH, "skip both and log as follow ups"; decision `2026-12-07-pr3239-sol-skip-5c0db0f84aa5.md`):
- When a follow-up is cancelled or voided, its items go back on Delivery Remainders under the earlier trip, so that trip's driver can see products and quantities that were only on the later trip (including lines Edit Delivery added). Same customer order; no stock or money moves. Fix: keep a reopened row's driver visibility tied to the trip that carried it.
- Scheduling a follow-up from Delivery Remainders copies the earlier trip's address and driver. If staff had corrected the address or driver on a follow-up and then cancelled it, the rescheduled load goes back to the earlier trip's address and driver. It starts as scheduled, so dispatch can still edit it. Fix: copy the address and driver from the newest trip in the chain.

Also open from Sol round 5 (MED/LOW): rollback can merge a void's kept rows into a total above what the line owes, or delete a row reopened mid-rollback; retained rows can still send 7/14-day reminders after the order is filled; the first-trip void warning can count a product another load already delivered.
