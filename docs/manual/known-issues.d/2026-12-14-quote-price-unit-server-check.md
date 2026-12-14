## 2026-12-14 — The server does not check a quote line's price unit

**Severity:** MED. **Area:** Quotes (`save_quote`, Schedule job). **Status:** OPEN.
**Owner:** unassigned (save_quote is in Taha's lane). **Tracked:** #3582.

#3582 removed the Quote Builder's price-unit choice: every line now prices, saves and prints per the unit
its quantity is counted in. The database still stores whatever price unit it is sent, and Schedule job
copies that unit (or the product's container size when it is blank) onto the job, where stock
reservation reads it: a job saying 10 Qt beside a 10 Gal quantity would reserve 2.5 Gal. Only a browser tab
opened before the fix, or a direct call, could still save a different unit. A live read-only check on
2026-12-14 found no quote line whose price unit differs from its quantity unit.

A later `save_quote` change could store the line's own quantity unit instead, and Schedule job could read
the line's saved unit rather than the product's container size.
