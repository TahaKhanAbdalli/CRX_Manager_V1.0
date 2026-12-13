## 2026-12-13 — Later edits may be lost while a batch of supplier POs saves

**Severity** HIGH. **Area** Supplier purchase orders and receiving. **Status** OPEN. **Owner** Unassigned.

In a local two-document test, an edit to the second order changed 12 to 27 on screen while the first order saved. The browser sent 12 and the database stored 12. Both orders appeared successful. Keep the confirmed batch consistent with what staff see. The test used simulated recognition and an isolated local database.

Found during review of #3613. The behavior predates that change.
