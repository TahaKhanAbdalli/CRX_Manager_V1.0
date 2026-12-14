## 2026-12-08 — A job on an unsent rolled-over draft holds stock while the old booking still holds it

**Severity:** HIGH (Sol B7 round 3, H1), accepted by Taha 2026-12-08. **Area:** Bookings / stock holds. **Status:** OPEN, pre-existing. **Owner:** Taha. **Tracked:** B7 follow-up.

Planned drafts can have spray jobs scheduled before they are sent. On a rolled-over draft (or a draft rolled over from it), such a job reserves stock from the copied quantities while last season's booking still holds its Firm remainder, and before the Send check has compared the copy. B7's Send check and close prompt run at Send, so they don't cover work done on the draft before it.

**Workaround:** send a rolled-over booking (and close the rest of last season's) before scheduling jobs on it.

**Fix idea:** refuse jobs on an unsent rolled-over draft, or run the Send check when the first job is scheduled.
