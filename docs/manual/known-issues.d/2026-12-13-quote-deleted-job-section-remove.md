## 2026-12-13 — Quote screen offers Remove section for a section whose job was deleted

**Severity:** LOW. **Area:** Quote builder. **Status:** OPEN.
**Owner:** unassigned. **Tracked:** Quote Page Upgrades PR 1 (Luna round 1, pre-existing).

The quote screen reads only jobs that are not deleted, so a section whose job was deleted still
offers Remove section. Saving then refuses, because the server keeps any section a job was ever
scheduled from. Nothing is lost; the rep sees the refusal at Save instead of a greyed-out item.
Live and cancelled jobs already grey the item out (PR 1).
