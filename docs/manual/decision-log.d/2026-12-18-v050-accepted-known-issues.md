## 2026-12-18 — v0.5.0: release apply reviews report Mason's accepted known issues as tracked MEDs

**Decision (Mason, Slack DM to Taha).** 2026-12-15: "I accept them as known issues ... Skip them, or anything else rare that's holding the release ... Use your judgment, including the documented accept-a-reviewed-risk route you suggested." 2026-12-16: the permissions and who-can-see-what items "don't let those edge cases hold up the release. Log them as known issues." Taha (2026-12-15) asked that this be a documented route sent as a PR, not a loosened gate.

**Why:** the combined v0.5.0 apply review found new rare HIGHs in every round (rounds 1–3 on 2026-12-18: 4, 1, 3), mostly who-can-see-what timing and refusal-message cases, and the apply gate had no way to accept one.

**What this implies:** the two apply reviewer charters list each accepted defect by object for the current release only; a matching finding is MED tagged KNOWN-ISSUE and tracked in `docs/manual/known-issues.d/` (the v0.5.0 file is added by #4134). The rule applies only to reviews of the v0.5.0 release migrations (stamps 20270427160600 to 20270429140000); hotfixes and later releases are unchanged. Anything else keeps its severity, and a finding that can write or keep a wrong money, stock, quantity or acreage figure is never covered. The list is emptied when the release ships.
