## 2026-12-03 — Refresh access for an already-open Rebates page

**Severity:** LOW. **Area:** Page Access. **Status:** OPEN (narrowed 2026-12-10). **Owner:** unassigned.

Once the profile refreshes, an open Rebates page already closes: `ProtectedRoute` redirects and the page unmounts, dropping its data (regression test: `src/__tests__/rebatesPageAccessRefresh.test.tsx`). The database enforces Page Access on every later request. What remains: the app re-reads the profile only on a same-user sign-in event (tab regaining focus), and a failed silent refresh keeps the old profile, so a tab left open and focused can keep showing already-loaded rebate data until the next refresh. Fixing it means a new timed or push-based profile refresh in `src/contexts/AuthContext.tsx` (login/permission code, Sol list).
