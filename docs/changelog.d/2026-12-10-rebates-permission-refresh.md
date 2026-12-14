## 2026-12-10 - Rebates page-access refresh: proved the current behavior, narrowed the known issue

The logged follow-up asked that an already-open Rebates page clear its data when Page Access revokes it. Once the profile refreshes (on tab focus), `ProtectedRoute` already redirects away from `/rebates` and the page unmounts, dropping all its data; the database already enforces Rebates access on every request. No app behavior changed. This adds a regression test, `src/__tests__/rebatesPageAccessRefresh.test.tsx`, and narrows the known-issues entry to what is left: the profile is re-read only when the tab regains focus, so a tab left open and focused keeps its data until then (a timed or push refresh in `AuthContext.tsx` is a separate login-code change).

Proof: the new test fails when the route's access check is disabled (checked by temporarily doing so) and passes with the real code. The claim-retry item is parked separately and untouched.
