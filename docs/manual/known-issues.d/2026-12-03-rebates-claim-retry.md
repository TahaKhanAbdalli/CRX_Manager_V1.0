## 2026-12-03 — Recover an unconfirmed rebate claim save

**Severity:** MED. **Area:** Rebates. **Status:** PARKED 2026-12-10 (Mason, "Park it"). **Owner:** Mason (decision on the redesign).

Keep the outcome of an unconfirmed claim save available when the form closes. Staff should be able to find the original claim before deciding whether to submit a new one.

**Why parked:** PR #3469 tried "retry with the same key", then "drop the key after about 20 hours". Sol found a new duplicate-claim HIGH in each of three rounds: the gap between the screen's cutoff and the database's 24-hour key expiry, plus a filtered claims list, can still let a second claim through.

**Redesign options for later:** (b) block Create after a lost reply and send the rep to the full claims list; (c) make the claim RPC itself reject duplicates.

**Added 2026-12-10 (from PR #3469):** the claim form treats a "success" reply that comes back without a claim number as a success. It should count as a lost reply. Fold this into the redesign.
