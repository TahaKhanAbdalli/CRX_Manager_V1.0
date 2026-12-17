## 2026-12-17 — The release no longer needs its own Sol review before its live applies

**Decision (Mason, 2026-12-17):** "Also, my PRs already get a Sol review before they're pushed, so the release doesn't need to run Sol over them again. Feel free to take Sol out of the release gate, or change the harness setup however makes the most sense, so we're not paying for the same review twice." (Slack DM to Taha, 17 Dec, 17:04 Dubai / 7:04 AM Central.)

**Why:** every Sol-list PR is reviewed before it merges to staging, and the release guard proves `release/next` holds only staging plus main. The release run reviewed the same code a second time.

**What this forbids/implies:** the live apply gate asks for no Sol proof on the release PR's head. Everything else still applies to a release: the release guard, staging's tip inside the head, green checks, Taha's `Ready to merge`, and both apply reviewers with their Sol half for every migration. A hotfix still needs Sol on its exact head.
