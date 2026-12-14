## 2026-12-10 - Agent tooling: the Taha ready bot asks Taha about launcher/settings-only PRs (#3322)

The Taha ready bot and the after-Sol hook now request Taha's review when a PR changes only the lane block's launchers or settings. The bot sends its usual ping for that commit and one reminder after 24 hours when review is still outstanding.

The [December 8 guard-file decision](../manual/decision-log.d/2026-12-08-guard-files-wait-for-taha.md) requires Taha's approval on the exact commit. The lane block's own files require a human merge.

The request, ping, reminder, and after-Sol regression cases failed before the fix and pass with it.
