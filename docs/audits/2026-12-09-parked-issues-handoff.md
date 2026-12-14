# Parked issue handoff — 2026-12-09

This is a historical record, not an approved implementation. Check current staging, open pull requests, issue status, and `AGENTS.md` before resuming. The issue links below remain the trackers; this handoff does not close them.

**Owner:** The next agent session owns technical rechecks and fixes; Mason owns any business decision. Taha owns his own lane and PRs.

## Work with local-only changes

| Issue | Parked state | Next step |
| --- | --- | --- |
| #2928 | Two local commits propose changing delivery confirmations. Sol found a HIGH customer-facing correctness issue; the candidate is not approved. | Decide the correct confirmation behavior and resolve the review findings before a new review. |
| #2969 | One local commit proposes a distinct order count. Review found a failing existing call-site test, overlapping work, and concerns with the separate reads. | Recheck overlap and assess a safe approach; a server-side count may require a migration. |
| #3225 | An uncommitted field-marker smoke-test draft explores a possible visibility mismatch. The later fixture was not fully rerun. | Reproduce with synthetic data on the current schema before drawing conclusions. |
| #2916 | A draft blend-ticket contract was reviewed and parked; no fix was implemented. | Address the review's stale-state findings, including the separately loaded field-list save, and check the excluded invoice and quote boundaries. See the [draft](2026-12-09-issue-2916-parked-draft.md). |
| #3139 | A draft recipe-editor contract was reviewed and parked; no fix was implemented. | Resolve failed-load safety, retired-ingredient and concurrent-edit decisions. See the [draft](2026-12-09-issue-3139-parked-draft.md). |

The proposed #2928 and #2969 code and the #3225 test draft are **not included in this PR**: they have unresolved review or verification gaps. On Mason's computer, copies of their patches and review findings were saved under `C:\Codex\crx-parked-2026-12-09`; original worktrees are under `C:\Users\mason\.codex\worktrees\issue-<number>\CRX_Manager`. These are local-only copies, not off-device backups. Consult the local reviews privately and verify current status before disclosure.

## Other parked or skipped work

- #3136: parked because uncertain saves and competing drafts were churning; no implementation.
- #3222 overlapped #3342; #3220 needed a business decision about fallback recipients. #2488 involved excluded billing and booking chains, with no separate failing chain established.
- #3057 overlapped #3305 in shared client code and needed further design. #2948 needed a business decision. #2972 overlapped Taha's #3146.
- #3356, #3357 and #3359 overlapped #3362. #3360 overlapped #3362 and #3365. Recheck all overlaps; these were observations on 2026-12-09.
- #3221 is only partially addressed by #3346; remaining references stay with the issue.

## Related pull requests and proof

As of 2026-12-09, #3343, #3345, #3346, #3347, #3348, #3362 and #3365 were open and ready for review. #3345 includes #3343's commit and depends on #3343 landing first. Check current review, CI and merge state rather than assuming those observations remain current.

#3358 was covered by focused tests and a headless browser using a local mock, with no real email sent. Its Windows full-suite result and the four known baseline line-ending failures are documented in #3365. #3364 tracks the separately identified corrected-address usability gap.

No live migration, merge, production deployment, or live-data write was performed for this handoff. Prior verification does not replace fresh checks. A future task must obtain any approvals required for its actual actions; this record grants none.
