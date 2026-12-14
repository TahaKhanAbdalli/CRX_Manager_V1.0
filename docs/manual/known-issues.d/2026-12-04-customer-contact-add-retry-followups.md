## 2026-12-04 — Customer contact Add retry recovery ends with the form

**Severity:** LOW. **Area:** Customer contacts. **Status:** OPEN. **Owner:** unassigned. **Tracked:** #2973 and #2994.

Retry recovery after a lost Add reply is promised only while the original Add form remains open. After Cancel, reload or remount, the retry id is gone, so the rep checks the contact list before starting another Add. Fixing this would need the retry id stored across reloads; it was left as designed. (The activity-history gaps and the retry wording from the earlier version of this entry are fixed.)

**Added 2026-12-10 (from PR #3467):** when promoting a contact succeeds but the reply is lost, the screen says the change failed. A reload shows the true result.
