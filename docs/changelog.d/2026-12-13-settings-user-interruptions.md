## 2026-12-13 — Settings user edits and interrupted password recovery

- Settings hides stale user rows during refresh. If the refresh fails, Try again reloads the list without saving a second time (#3513).
- Escape on Confirm User Changes keeps the draft open and returns focus to Save Changes (#3514).
- Password recovery says when a sign-in change prevented sending the new password. If the request went out, the screen keeps the warning that the password may have changed (#3434).

Regression tests reproduced all three issues before the fixes. In local Docker, an administrator kept the draft, retried a failed refresh and reopened the saved phone number. Simulated recovery interruptions showed both messages and kept the links to request another email or leave. No recovery email was delivered and no real password was changed.
