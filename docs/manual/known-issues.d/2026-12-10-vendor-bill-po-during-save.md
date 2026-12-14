## 2026-12-10 — The vendor bill PO picker may stay open while a save is prepared

**Severity** MED. **Area** Vendor bills. **Status** UNVERIFIED in the browser. **Owner** Taha.

Source review found that a save takes a copy of the selected purchase order before the durable request is ready. The picker waits for the durable request to lock, so a late selection may differ from the one used by the save. Verify with slow browser storage in a disposable environment. Found while reviewing #3415. The vendor bill save is outside that fix.
