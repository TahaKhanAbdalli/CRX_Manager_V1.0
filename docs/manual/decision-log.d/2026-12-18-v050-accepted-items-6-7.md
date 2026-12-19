## 2026-12-18 — v0.5.0: accepted known issues 6 and 7 (receipt existence, job feed lines)

**Decision (Mason, Slack DM to Taha, 2026-12-15 and 2026-12-16; Taha 2026-12-18).** Under the same acceptance as `2026-12-18-v050-accepted-known-issues.md`, Taha added two who-can-see-what and audit-feed findings from release apply review round 5 to the v0.5.0 accepted list.

**Why:** both are rare and change no money, stock, quantity, acreage or legal-record figure. Closing item 7 means reserving the two event types for the database writers, which already log the real Start and Complete; the browser's extra feed line would then be refused. That is a policy change to review after the release, not during it. The three figure-changing round-5 findings (legacy blank-acres receipts, non-finite application time, invalid quote acres) are fixed in #4134, not accepted.

**What this implies:** the two apply reviewer charters list items 6 and 7 with items 1 to 5, under the same scope (v0.5.0 release migrations only) and the same rule (a matching finding is MED tagged KNOWN-ISSUE; the list is emptied when the release ships). Both are tracked in the v0.5.0 known-issues file added by #4134.
