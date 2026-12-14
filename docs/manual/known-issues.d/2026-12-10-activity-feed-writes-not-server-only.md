## 2026-12-10 — Activity feed lines can be written by any signed-in user

**Severity:** MED. **Area:** Activity feed, Dashboard. **Status:** OPEN. **Owner:** unassigned.

Found by Sol on the Split stock feed line. The feed's write rule only checks that the line names the signed-in user, so a
feed line is not proof the app did what it says (it is shown on the Dashboard like a real event). Follow-up: feed lines
should come only from the server or trusted database functions, and the app's direct feed writes should move to such a
function. Needs its own plan (many writers across the app), so it was not part of the Split stock fix.

Tracked in issue #3512.
