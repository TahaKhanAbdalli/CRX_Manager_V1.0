#!/usr/bin/env node
// Tests for the PR-merge gate (2026-07-16): the shared merge-request parsers in
// codex-push-lib.mjs and the hook's no-gh-needed decision paths via stdin spawn.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { ownerHoldProblem } from "./pr-owner-hold-lib.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ghApiMergeRequest,
  ghApiMutates,
  ghApiRepoPath,
  ghMergeRequest,
  createHardGateBudget,
  firstAcceptedProof,
  headContainsBaseOnGitHub,
  mcpMergeRequest,
  newestCheckRollup,
  proofSearchDirs,
  SIBLING_SEARCH_SKIPPED_NOTE,
  proofValidForMerge,
  pullRequestApproved,
  pullRequestChecksGreen,
  pullRequestReviewBlocked,
  mergeNearNestedCommand,
} from "./codex-push-lib.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let pass = 0;
function ok(v, m) { assert.ok(v, m); pass++; }
function eq(a, b, m) { assert.deepEqual(a, b, m); pass++; }

// ── ghMergeRequest ───────────────────────────────────────────────────────────
eq(ghMergeRequest("gh pr merge 42 --squash"), { selector: "42", repo: "", auto: false, admin: false }, "plain merge parses");
eq(ghMergeRequest("gh pr merge --squash --auto 7"), { selector: "7", repo: "", auto: true, admin: false }, "--auto detected");
eq(ghMergeRequest("gh -R masonwells1/CRX_Manager_V1.0 pr merge 9"), { selector: "9", repo: "masonwells1/CRX_Manager_V1.0", auto: false, admin: false }, "global -R between gh and pr");
eq(ghMergeRequest("gh pr merge --repo=o/r"), { selector: "", repo: "o/r", auto: false, admin: false }, "repo= form, selectorless (current branch)");
ok(ghMergeRequest("gh pr merge") !== null, "selectorless merge still gated");
// `--disable-auto` gets no special treatment: it parses as an ordinary merge
// request, so every gate runs (Mason, 2026-09-21, after Codex found repeated
// flags, value positions and substitutions each stood the gate down).
eq(ghMergeRequest("gh pr merge 5 --disable-auto"), { selector: "5", repo: "", auto: false, admin: false },
  "--disable-auto is an ordinary merge request, not a cancellation that skips the gate");
eq(ghMergeRequest("gh pr merge 123 --disable-auto=true --disable-auto=false --squash")?.selector, "123",
  "repeated --disable-auto flags are an ordinary merge request too");
// pflag bundles boolean shorts: `-db` is `-d` then `-b`, so the NEXT word is the
// body VALUE — while `--admin` still reaches gh (Codex sol, 2026-09-20 round 3).
eq(ghMergeRequest("gh pr merge 123 -db --disable-auto --admin --squash")?.selector, "123",
  "a bundled value-taking short swallows the next word, and the selector is still read");
eq(ghMergeRequest("gh pr merge 123 -db --disable-auto --admin --squash")?.admin, true,
  "...and the administrator flag is still seen");
// Which shorts take a VALUE decides which PULL REQUEST the gate vets. Reading
// `-r` (--rebase) as value-taking swallowed the selector, reading `-A`
// (--author-email) as a boolean promoted its value to the selector, and a
// bundled `-R` lost the repository — each aims the whole gate at a different PR
// than gh merges (Codex sol, 2026-09-20 round 4; measured against gh's manual).
eq(ghMergeRequest("gh pr merge -dr 789 --squash")?.selector, "789",
  "-r is --rebase, a boolean: it must not swallow the PR selector");
eq(ghMergeRequest("gh pr merge -A someone@example.com 789 --squash")?.selector, "789",
  "-A is --author-email and takes a value: its value is not the PR selector");
// The LONG form of -A was missing from the value list (Codex sol, 2026-09-21).
eq(ghMergeRequest("gh pr merge --author-email --squash 123")?.selector, "123",
  "--author-email takes a value: the word after it is its value, not a flag or the selector");
eq(ghMergeRequest("gh pr merge --author-email someone@example.com 789 --squash")?.selector, "789",
  "...and its value is not the PR selector");
eq(ghMergeRequest("gh pr merge 123 --author-email --admin --squash")?.admin, false,
  "a value position is data in the other direction too");
ok(ghApiMutates("gh api repos/o/r/issues/1/comments -f body=x --TEMPLATE -iX=GET"),
  "gh api long options are matched whatever their case");
eq(ghMergeRequest("gh pr merge -dR other/repo 789 --squash")?.repo, "other/repo",
  "a bundled -R still carries the repository");
eq(ghMergeRequest("gh pr merge -dR other/repo 789 --squash")?.selector, "789",
  "...and the selector after it is still read");
eq(ghMergeRequest("gh pr merge -dRother/repo 789 --squash")?.repo, "other/repo",
  "an attached bundled -R carries the repository");
eq(ghMergeRequest("gh pr merge -R=other/repo 789 --squash")?.repo, "other/repo",
  "-R=value carries the repository");
eq(ghMergeRequest("gh pr view merge-notes"), null, "merge-notes is not the word merge");
ok(ghMergeRequest("gh pr view merge") !== null, "exact-word over-match routes read through gate (fails safe)");
eq(ghMergeRequest("git merge main"), null, "git merge is not a gh merge");
eq(ghMergeRequest("echo gh pr merge docs"), { selector: "docs", repo: "", auto: false, admin: false }, "gh token anywhere still matches (fails safe)");
eq(ghMergeRequest("npm run build"), null, "unrelated command ignored");

// ── the gh binary is a SHAPE, not a list of extensions ───────────────────────
// GH_BIN_RE spelled the binary `gh(?:\.exe)?` — a one-item extension list — so
// every command below returned null at 336f92e4d and the merge gate
// (green-pipeline, CHANGES_REQUESTED, risky-diff proof) never ran at all.
// Verified by executing the pre-fix library, not by reading the pattern.
for (const cmd of [
  "gh.cmd pr merge 625 --squash",
  "gh.ps1 pr merge 625 --squash",
  "gh.bat pr merge 625 --squash",
  "gh.COM pr merge 625 --squash",
  "C:\\Tools\\gh.cmd pr merge 625 --squash",
  "/usr/local/bin/gh.cmd pr merge 625 --squash",
  '"C:/Program Files/GitHub CLI/gh.cmd" pr merge 625 --squash',
  "npm test&&gh pr merge 625 --squash",          // separator, not whitespace
  "echo ok;gh.cmd pr merge 625 --squash",
]) {
  ok(ghMergeRequest(cmd) !== null, `any gh binary spelling is still gated: ${cmd}`);
}
ok(
  ghApiMergeRequest("gh.cmd api -X PUT repos/o/r/pulls/625/merge") !== null,
  "the api merge path is gated through any binary extension too",
);
// The other direction. A guard that over-denies gets switched off, so the
// boundary is pinned: `-` is not `.`, and `\b` does not match inside a word.
for (const cmd of [
  "gh-dash pr merge 1",
  "ghq push",
  "ghost pr merge 1",
  "npm run ghpr",
  "echo highlight pr merge",
]) {
  eq(ghMergeRequest(cmd), null, `a neighbouring command is not a gh merge: ${cmd}`);
}

// ── --admin (Mason's manual review override, 2026-09-01) ─────────────────────
// "Include administrators" is OFF on main so Mason can hand-merge a stuck PR.
// The bypass rides on admin rights, so every agent session inherits it; the
// gate refuses the flag in every spelling gh accepts.
ok(ghMergeRequest("gh pr merge 42 --admin")?.admin === true, "--admin detected");
ok(ghMergeRequest("gh pr merge 42 --admin --squash")?.admin === true, "--admin before other flags detected");
ok(ghMergeRequest("gh pr merge --squash 42 --admin")?.admin === true, "--admin after the selector detected");
ok(ghMergeRequest("gh pr merge 42 --ADMIN")?.admin === true, "--ADMIN is the same flag");
ok(ghMergeRequest("gh pr merge 42 --admin=true")?.admin === true, "--admin=true detected");
ok(ghMergeRequest("gh pr merge 42 --admin=false")?.admin === false, "--admin=false asks for no bypass and stands down");
ok(ghMergeRequest("gh pr merge 42 --squash")?.admin === false, "an ordinary merge is not an admin merge");
eq(ghMergeRequest("gh pr merge 42 --admin"), { selector: "42", repo: "", auto: false, admin: true }, "--admin does not eat the selector");

// ── --auto=false is an IMMEDIATE merge (Codex bot P1 on PR #541) ─────────────
// gh accepts `--auto=false` as "do not auto-merge", so that command lands the PR
// right now. Treating every `--auto=` spelling as auto exempted it from BOTH the
// approval check and the green-pipeline check — the exemption exists only
// because GitHub itself holds a real auto-merge until requirements are met.
ok(ghMergeRequest("gh pr merge 42 --auto=false")?.auto === false, "--auto=false is an immediate merge, not an auto-merge");
ok(ghMergeRequest("gh pr merge 42 --auto=0")?.auto === false, "--auto=0 is an immediate merge");
ok(ghMergeRequest("gh pr merge 42 --auto=true")?.auto === true, "--auto=true is still an auto-merge");
ok(ghMergeRequest("gh pr merge 42 --auto")?.auto === true, "bare --auto is still an auto-merge");
// Go's ParseBool — which gh uses — accepts `f`/`F` as false and `t`/`T` as true.
// Listing the FALSE spellings missed `--auto=f` entirely, so only the TRUE
// spellings count as auto and everything else takes the full checks.
ok(ghMergeRequest("gh pr merge 42 --auto=f")?.auto === false, "--auto=f is ParseBool false, not an auto-merge");
ok(ghMergeRequest("gh pr merge 42 --auto=F")?.auto === false, "--auto=F is ParseBool false");
ok(ghMergeRequest("gh pr merge 42 --auto=t")?.auto === true, "--auto=t is ParseBool true");
ok(ghMergeRequest("gh pr merge 42 --auto=T")?.auto === true, "--auto=T is ParseBool true");
ok(ghMergeRequest("gh pr merge 42 --auto=1")?.auto === true, "--auto=1 is ParseBool true");
ok(ghMergeRequest("gh pr merge 42 --auto=banana")?.auto === false, "a value gh rejects takes the full checks");

// Shell quote/backslash concatenation builds a flag gh honours but a raw-word
// comparison misses: `--ad""min` reaches gh as `--admin`.
ok(ghMergeRequest('gh pr merge 42 --ad""min')?.admin === true, "quote-concatenated --admin detected");
ok(ghMergeRequest("gh pr merge 42 --ad''min")?.admin === true, "single-quote-concatenated --admin detected");
ok(ghMergeRequest('gh pr merge 42 "--admin"')?.admin === true, "fully quoted --admin detected");
ok(ghMergeRequest("gh pr merge 42 --ad\\min")?.admin === true, "backslash-escaped --admin detected");
ok(ghMergeRequest('gh pr merge 42 --au""to')?.auto === true, "quote-concatenated --auto still parses as auto");

// ── pullRequestApproved ──────────────────────────────────────────────────────
ok(pullRequestApproved({ reviewDecision: "APPROVED" }), "APPROVED passes");
ok(pullRequestApproved({ reviewDecision: "approved" }), "case-insensitive");
ok(!pullRequestApproved({ reviewDecision: "REVIEW_REQUIRED" }), "REVIEW_REQUIRED fails");
ok(!pullRequestApproved({ reviewDecision: "CHANGES_REQUESTED" }), "CHANGES_REQUESTED fails");
ok(!pullRequestApproved({ reviewDecision: null }), "null verdict fails closed");
ok(!pullRequestApproved({}), "missing field fails closed — a PR view that never asked for it is not an approval");
ok(!pullRequestApproved(undefined), "undefined PR fails closed");

// ── pullRequestReviewBlocked (Mason, 2026-09-02) ─────────────────────────────
// main no longer requires an approval, so ONLY an active objection blocks a
// merge. These pin both halves: what still denies, and what deliberately does
// not — a regression that re-blocked REVIEW_REQUIRED or null would restore the
// exact deadlock the protection change removed.
ok(pullRequestReviewBlocked({ reviewDecision: "CHANGES_REQUESTED" }), "CHANGES_REQUESTED blocks the merge");
ok(pullRequestReviewBlocked({ reviewDecision: "changes_requested" }), "case-insensitive");
ok(!pullRequestReviewBlocked({ reviewDecision: "APPROVED" }), "APPROVED does not block");
ok(!pullRequestReviewBlocked({ reviewDecision: "REVIEW_REQUIRED" }), "REVIEW_REQUIRED no longer blocks");
ok(!pullRequestReviewBlocked({ reviewDecision: null }), "null (no review required) does not block");
ok(!pullRequestReviewBlocked({}), "missing field does not block — gateRequest already denied an unfetchable PR");
ok(!pullRequestReviewBlocked(undefined), "undefined PR does not block here");

// ── ghApiMergeRequest ────────────────────────────────────────────────────────
eq(ghApiMergeRequest("gh api -X PUT repos/o/r/pulls/12/merge"), { selector: "12", repo: "o/r", auto: false }, "REST merge endpoint parses");
eq(ghApiMergeRequest("gh api --method=PUT https://api.github.com/repos/o/r/pulls/3/merge"), { selector: "3", repo: "o/r", auto: false }, "full-URL + --method= parses");
eq(ghApiMergeRequest("gh api repos/o/r/pulls/12"), null, "non-merge endpoint ignored");
ok(ghApiMergeRequest("gh api graphql -f query='mutation { mergePullRequest(input: {}) }'")?.unsupportedGraphql, "GraphQL merge flagged unresolvable");
ok(ghApiMergeRequest("gh -R o/r api graphql -f query='mutation { mergePullRequest(input: {}) }'")?.unsupportedGraphql, "GraphQL merge with global flags between gh and api still flagged — Codex round-5");
eq(ghApiMergeRequest("gh -R o/r api -X PUT repos/o/r/pulls/7/merge"), { selector: "7", repo: "o/r", auto: false }, "REST merge with global flags between gh and api still parses");
eq(ghApiMergeRequest("curl -X PUT api.github.com/repos/o/r/pulls/12/merge"), null, "curl is not a gh api call (denied by the hook's raw-REST rule instead)");

// ── ghApiMutates (moved here from .codex/hooks/production-action-guard.mjs on
// 2026-09-07, so the gh binary has exactly one definition) ───────────────────
// The copy that lived in the Codex guard carried the one-item extension list
// this file replaced with BIN_TAIL, AND a position-anchored `gh\s+api` that a
// global flag walked straight past. Both directions are pinned.
ok(ghApiMutates("gh api -X POST repos/o/r/issues/1/comments -f body=x"), "explicit POST mutates");
ok(ghApiMutates("gh api -XPUT repos/o/r/contents/f.txt"), "attached -XPUT mutates");
ok(ghApiMutates("gh api --method=DELETE repos/o/r/issues/1"), "--method=DELETE mutates");
ok(ghApiMutates("gh api repos/o/r/issues/1/comments -f body=x"), "field-bearing call defaults to POST");
ok(ghApiMutates("gh api repos/o/r/merges -Fbase=main -Fhead=feature"), "attached -F short value counts as a field");
ok(ghApiMutates("gh api graphql -f query='mutation { addComment(input: {}) }'"), "GraphQL mutation mutates");
ok(ghApiMutates("gh.cmd api -X POST repos/o/r/issues/1/comments"), ".cmd is the same binary");
ok(ghApiMutates("gh.ps1 api graphql -f query='mutation { x }'"), ".ps1 is the same binary");
ok(ghApiMutates("C:\\Tools\\gh.bat api -X PATCH repos/o/r/issues/1"), "a full Windows path with any extension is the same binary");
ok(ghApiMutates("gh -R o/r api -X POST repos/o/r/issues/1/comments"), "a global flag between gh and api no longer hides the call");
ok(!ghApiMutates("gh api repos/o/r/pulls/12"), "a plain read does not mutate");
ok(!ghApiMutates("gh api -X GET repos/o/r/pulls/12"), "explicit GET does not mutate");
ok(!ghApiMutates("gh pr view 12"), "pr view is not an api call");
// Pre-existing and unchanged by the move: a `-f`-bearing GraphQL call is an
// HTTP POST whatever the document says, so a GraphQL READ is treated as
// mutating. That over-blocks in the fail-closed direction; it is pinned here so
// a later change to that behaviour is a deliberate one.
ok(ghApiMutates("gh api graphql -f query='query { repository { id } }'"), "a field-bearing GraphQL read is still an HTTP POST (fail-closed)");
ok(!ghApiMutates("gh api graphql"), "graphql with no fields and no method is not classified as mutating");
// A long option's detached value is its value, never a flag (Codex sol,
// 2026-09-21): gh reads `-iX=GET` below as the template and POSTs the field.
ok(ghApiMutates("gh api repos/o/r/issues/1/comments -f body=test --template -iX=GET"), "a --template value shaped like -X GET does not hide a field POST");
ok(ghApiMutates("gh api -X POST repos/o/r/issues/1/comments --jq -XGET"), "a --jq value shaped like -XGET does not override an explicit POST");
ok(ghApiMutates("gh api repos/o/r/issues/1/comments --header -XGET -f body=x"), "a --header value is skipped too");
ok(ghApiMutates("gh api repos/o/r/issues/1/comments --raw-field -XGET"), "a detached --raw-field still counts as a field, and its value is not a flag");
ok(!ghApiMutates("gh api repos/o/r/issues/1 --template -XPOST"), "and the other way: a --template value shaped like -XPOST is not a POST");
eq(ghApiMergeRequest("gh api -X PUT repos/o/r/pulls/9/merge --template -XGET"), { selector: "9", repo: "o/r", auto: false }, "a --template value does not hide a REST merge from the merge gate");
ok(!ghApiMutates("ghost api -X POST repos/o/r/issues/1"), "a neighbouring binary is not gh");
ok(!ghApiMutates("npm run build"), "unrelated command ignored");

// ── mcpMergeRequest ──────────────────────────────────────────────────────────
eq(mcpMergeRequest({ owner: "o", repo: "r", pull_number: 8 }), { selector: "8", repo: "o/r", auto: false }, "GitHub MCP spelling");
eq(mcpMergeRequest({ repository_full_name: "o/r", pr_number: 4 }), { selector: "4", repo: "o/r", auto: false }, "app-style spelling");

// ── pullRequestChecksGreen ───────────────────────────────────────────────────
const greenCheck = { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" };
ok(pullRequestChecksGreen({ mergeStateStatus: "CLEAN", statusCheckRollup: [greenCheck] }), "clean + green passes");
ok(!pullRequestChecksGreen({ mergeStateStatus: "BLOCKED", statusCheckRollup: [greenCheck] }), "non-CLEAN fails");
ok(!pullRequestChecksGreen({ mergeStateStatus: "CLEAN", statusCheckRollup: [] }), "zero checks fails closed");
ok(!pullRequestChecksGreen({ mergeStateStatus: "CLEAN", statusCheckRollup: [{ __typename: "CheckRun", status: "IN_PROGRESS", conclusion: "" }] }), "running check fails");
ok(pullRequestChecksGreen({ mergeStateStatus: "CLEAN", statusCheckRollup: [greenCheck, { __typename: "CheckRun", status: "COMPLETED", conclusion: "SKIPPED" }] }), "skipped check tolerated");
ok(!pullRequestChecksGreen({ mergeStateStatus: "CLEAN", statusCheckRollup: [{ __typename: "StatusContext", state: "PENDING" }] }), "pending status context fails");

// ── newest run per check (autonomous landing, 2026-09-26) ────────────────────
// The rollup keeps EVERY run at the head SHA. PR #794's real rollup, trimmed:
// three FAILED lifecycle runs followed by two SUCCESS ones, with GitHub itself
// reporting mergeStateStatus CLEAN. The old every-row rule refused it forever.
const lifecycle = (conclusion, startedAt, completedAt) => ({
  __typename: "CheckRun", workflowName: "CodeRabbit final review gate", name: "CodeRabbit candidate lifecycle",
  status: "COMPLETED", conclusion, startedAt, completedAt,
});
const pr794Rollup = [
  lifecycle("FAILURE", "2026-09-25T03:36:40Z", "2026-09-25T03:40:57Z"),
  lifecycle("FAILURE", "2026-09-25T03:41:00Z", "2026-09-25T03:41:10Z"),
  lifecycle("FAILURE", "2026-09-25T03:41:13Z", "2026-09-25T03:41:21Z"),
  lifecycle("SUCCESS", "2026-09-25T04:05:04Z", "2026-09-25T04:05:17Z"),
  lifecycle("SUCCESS", "2026-09-25T04:10:13Z", "2026-09-25T04:10:24Z"),
  { __typename: "CheckRun", workflowName: "CI -- Lint, Type Check, Test, Build", name: "E2E Smoke Tests",
    status: "COMPLETED", conclusion: "CANCELLED", startedAt: "2026-09-25T03:42:18Z", completedAt: "2026-09-25T03:42:17Z" },
  { __typename: "CheckRun", workflowName: "CI -- Lint, Type Check, Test, Build", name: "E2E Smoke Tests",
    status: "COMPLETED", conclusion: "SKIPPED", startedAt: "2026-09-25T03:55:18Z", completedAt: "2026-09-25T03:55:18Z" },
  { __typename: "StatusContext", context: "Vercel", state: "SUCCESS", startedAt: "2026-09-25T03:22:19Z" },
];
ok(pullRequestChecksGreen({ mergeStateStatus: "CLEAN", statusCheckRollup: pr794Rollup }),
  "PR #794's real rollup: older failed lifecycle runs no longer outvote the newest green run");
eq(newestCheckRollup(pr794Rollup).length, 3, "one entry per (workflow, check) and per status context");
ok(!pullRequestChecksGreen({ mergeStateStatus: "CLEAN", statusCheckRollup: [
  lifecycle("SUCCESS", "2026-09-25T04:05:04Z", "2026-09-25T04:05:17Z"),
  lifecycle("FAILURE", "2026-09-25T04:10:13Z", "2026-09-25T04:10:24Z"),
] }), "the other direction: a NEWER failure still blocks, whatever succeeded before it");
ok(!pullRequestChecksGreen({ mergeStateStatus: "CLEAN", statusCheckRollup: [
  lifecycle("SUCCESS", "2026-09-25T04:05:04Z", "2026-09-25T04:05:17Z"),
  { ...lifecycle("", "2026-09-25T04:10:13Z", null), status: "IN_PROGRESS" },
] }), "a newer run still in progress blocks");
ok(!pullRequestChecksGreen({ mergeStateStatus: "CLEAN", statusCheckRollup: [
  lifecycle("FAILURE", "2026-09-25T04:05:04Z", "2026-09-25T04:05:17Z"),
  { ...lifecycle("SUCCESS", "2026-09-25T04:10:13Z", "2026-09-25T04:10:24Z"), workflowName: "Some other workflow" },
] }), "a same-name job in ANOTHER workflow cannot clear a failure");
ok(!pullRequestChecksGreen({ mergeStateStatus: "CLEAN", statusCheckRollup: [greenCheck, { weird: true }] }),
  "an entry of unknown shape still fails closed");
ok(!pullRequestChecksGreen({ mergeStateStatus: "CLEAN", statusCheckRollup: [
  lifecycle("FAILURE", "2026-09-25T04:05:04Z", "2026-09-25T04:05:17Z"),
  { ...lifecycle("SUCCESS", null, null) },
] }), "an undated success cannot displace a dated failure");
// Sol, 2026-09-26: a QUEUED rerun has no startedAt yet. It must not lose to an
// older success of the same check, even when GitHub still reports CLEAN.
ok(!pullRequestChecksGreen({ mergeStateStatus: "CLEAN", statusCheckRollup: [
  lifecycle("SUCCESS", "2026-09-25T04:05:04Z", "2026-09-25T04:05:17Z"),
  { ...lifecycle("", null, null), status: "QUEUED", conclusion: null },
] }), "a queued rerun with no start time still blocks over an older success");
// Sol MED, round 3: a repeated StatusContext has no trustworthy order, so the
// WORSE state wins — in either list order.
for (const order of [["SUCCESS", "FAILURE"], ["FAILURE", "SUCCESS"], ["SUCCESS", "PENDING"]]) {
  ok(!pullRequestChecksGreen({ mergeStateStatus: "CLEAN", statusCheckRollup: order.map((state) => ({ __typename: "StatusContext", context: "Vercel", state })) }),
    `a repeated status context with ${order.join(" then ")} is not green`);
}
ok(pullRequestChecksGreen({ mergeStateStatus: "CLEAN", statusCheckRollup: [
  { __typename: "StatusContext", context: "Vercel", state: "SUCCESS" }, { __typename: "StatusContext", context: "Vercel", state: "SUCCESS" },
] }), "a repeated all-success status context is still green");
ok(!pullRequestChecksGreen({ mergeStateStatus: "CLEAN", statusCheckRollup: [
  { ...lifecycle("", null, null), status: "WAITING", conclusion: null },
  lifecycle("SUCCESS", "2026-09-25T04:05:04Z", "2026-09-25T04:05:17Z"),
] }), "order in the list does not matter: an unfinished run always ranks newest");

// ── hook decision paths that need no gh (stdin spawn) ────────────────────────
const HOOK = path.join(__dirname, "pr-merge-guard.mjs");
function runHook(payload) {
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload), encoding: "utf8", timeout: 15000,
  });
  let decision = null;
  try { decision = JSON.parse(res.stdout).hookSpecificOutput; } catch { decision = null; }
  return { status: res.status, decision };
}

let r = runHook({ tool_name: "Bash", tool_input: { command: "npm run build" } });
ok(r.status === 0 && r.decision === null, "non-merge command passes through silently");

r = runHook({ tool_name: "Bash", tool_input: { command: "git push origin feature/x" } });
ok(r.status === 0 && r.decision === null, "ordinary push not this hook's business");

// 2026-12-03: a real merge next to quoted text, or hidden in a substitution, refuses.
// Quoted text that only mentions a merge is still read as one (Mason kept the strict
// reading after three review rounds); put such text in a --body-file instead.
for (const command of [
  `gh pr comment 1 --body "x $(true; gh pr merge 999999 --admin)"`,
  "gh pr comment 1 --body \"x `true; gh pr merge 999999 --admin`\"",
  `gh pr comment 1 --body 'x & gh pr merge 999999 --admin'`,
  `gh pr comment 1 --body "a\\" & gh pr merge 999999 --admin & echo \\""`,
  `gh pr comment 1 --body "x; gh pr merge 999999 --admin`,
  `echo "note; harmless" ; gh pr merge 999999 --admin`,
  // No separator before the merge: the substitution itself runs it (Luna, 2026-12-03).
  `gh pr comment 1 --body "$(gh pr merge 999999 --admin)"`,
  "gh pr comment 1 --body \"`gh pr merge 999999 --admin`\"",
  `echo (gh pr merge 999999 --admin)`,
  `cat <(gh pr merge 999999 --admin)`,
  `echo x >(gh pr merge 999999 --admin)`,
  `case x in x) gh pr merge 999999 --admin;; esac`,
  `( gh pr merge 999999 --admin )`,
  // Mixed carets and quotes pair differently per shell (Codex App P1, #3017).
  `echo ^'a"' ; gh pr merge 999999 --admin ; echo '"b'`,
  `echo ^"a" ^" ; gh pr merge 999999 --admin ; echo "`,
  `echo 'a"' ; gh pr merge 999999 --admin ; echo '"b'`,
  // A comment or a heredoc hides one quote from bash, so the "pair" spans a real command.
  `echo x # "\ngh pr merge 999999 --admin\n# "`,
  `cat <<'E'\n"\nE\ngh pr merge 999999 --admin\necho "`,
]) {
  r = runHook({ tool_name: "Bash", tool_input: { command } });
  // Refused by a merge rule (the admin flag or the nested-command rule), not merely some other refusal.
  ok(r.decision?.permissionDecision === "deny"
    && /--admin|mentions a merge|command substitution|raw GitHub REST/.test(r.decision.permissionDecisionReason),
    `a real merge next to quoted text refuses as a merge: ${command} -> ${r.decision?.permissionDecisionReason}`);
}
// Block on sight (Mason, 2026-12-03): every shape Sol found that a parser missed is
// refused by the nested-command rule itself, not by some older rule.
for (const command of [
  `Write-Output @(gh pr merge 999999 --admin)`,
  `echo $(gh pr merge 999999 --body 'a)b' --admin)`,
  `Write-Output(gh pr merge 999999 --admin)`,
  `echo "$(gh pr merge 999999 --body 'left;right' --admin)"`,
  `echo $(gh pr merge 999999 --body "$(date)" --admin)`,
  `echo $(gh pr mer\\ge 999999 --admin)`,
  `echo $(gh pr mer\\\nge 999999)`,
  `echo $(gh pr "merge" 999999)`,
  "echo x`gh pr merge 999999 --admin`",
  `echo $(curl -X PUT https://api.github.com/repos/o/r/pulls/9/merge)`,
]) {
  r = runHook({ tool_name: "Bash", tool_input: { command } });
  ok(r.decision?.permissionDecision === "deny" && /mentions a merge and also holds a parenthesis/.test(r.decision.permissionDecisionReason),
    `a merge beside a nested command is refused on sight: ${command} -> ${r.decision?.permissionDecisionReason}`);
}
// #3030: a gh pr subcommand the shell builds at run time is refused, nested or not.
for (const command of [
  "gh pr $'\\x6derge' 999999",
  "v=merge; gh pr $v 999999",
  'gh pr "$v" 999999',
  "gh -R o/r pr ${v} 999999",
  "gh $p merge 999999",
  "bash -c 'gh pr $v 999999'",
  // Luna, #3030 r1: behind any wrapper too.
  'sub=merge; env -- gh pr "$sub" 999999',
  "timeout 30 gh pr $v 999999",
  "sudo -u root gh pr $v 999999",
]) {
  r = runHook({ tool_name: "Bash", tool_input: { command } });
  ok(r.decision?.permissionDecision === "deny" && /not a plain word/.test(r.decision.permissionDecisionReason),
    `a non-literal gh pr subcommand is refused: ${command} -> ${r.decision?.permissionDecisionReason}`);
}
// Taha's review of #3080: a gh call inside "$(...)" or backticks, and a subcommand fed in by xargs.
for (const command of [
  "v=$'\\x6derge'; r=\"$(gh pr $v 5)\"",
  'r="`gh pr $v 5`"',
  "printf '\\x6derge 5' | xargs gh pr",
  "printf 'pr \\x6derge 5' | xargs gh",
  // Luna r1: a quoted `)` inside the substitution must not end it early; nested and bash -c forms too.
  "r=\"$(printf ')'; gh pr $'\\x6derge' 999999)\"",
  "r=\"$(echo \"$(gh pr $v 5)\")\"",
  "bash -c 'r=\"$(gh pr $v 5)\"'",
  // Luna r2: a `)` inside a comment does not end the substitution.
  "r=\"$(# )\ngh pr $v 5)\"",
]) {
  r = runHook({ tool_name: "Bash", tool_input: { command } });
  ok(r.decision?.permissionDecision === "deny" && /not a plain word/.test(r.decision.permissionDecisionReason),
    `a hidden or piped-in gh subcommand is refused: ${command} -> ${r.decision?.permissionDecisionReason}`);
}
for (const command of ['r="$(gh pr view 5 --json state)"', "echo 5 | xargs -n1 gh pr view", "printf '%s\\n' 'literal $(gh pr $v 5)'"]) {
  r = runHook({ tool_name: "Bash", tool_input: { command } });
  ok(r.decision === null, `a literal gh subcommand, or single-quoted text, still passes: ${command} -> ${r.decision?.permissionDecisionReason}`);
}
for (const command of ["gh pr view $N --json state", 'gh pr list --search "$q"', "gh -R o/r pr view 5", 'gh pr comment 5 --body "$x"', "grep -rn gh $dir"]) {
  r = runHook({ tool_name: "Bash", tool_input: { command } });
  ok(r.decision === null, `a literal gh pr subcommand with an expanded argument still passes: ${command} -> ${r.decision?.permissionDecisionReason}`);
}
// The blunt rule reads the whole command, so even a literal mention beside a parenthesis refuses.
ok(mergeNearNestedCommand(`gh pr comment 1 --body '$(gh pr merge 9 --admin)'`), "a single-quoted mention beside $( is refused too");
ok(!mergeNearNestedCommand(`gh api graphql -f query='mutation{resolveReviewThread(input:{threadId:"X"}){thread{isResolved}}}'`), "no merge mention: parentheses alone pass");
ok(!mergeNearNestedCommand(`gh pr merge 5 --squash --match-head-commit abc`), "a plain merge has no nested command");
ok(!mergeNearNestedCommand(`gh pr view 5 --json mergeable,mergeStateStatus --jq '(.mergeable)'`), "mergeable is not a merge");
ok(!mergeNearNestedCommand(`gh pr list --search "label:merge-queue" --json number --jq 'map(.number)'`), "a merge-queue label is not a merge");
ok(!mergeNearNestedCommand(`gh pr view 5 --json title --jq '(.title)' > merge.json`), "a merge.json file name is not a merge");
ok(mergeNearNestedCommand("gh pr me`rge 5 --admin"), "PowerShell's backtick escape inside the word still reads as merge");
ok(!mergeNearNestedCommand(`printf '%s' '/pulls/9/merge.json' '(draft)'`), "a merge.json path is not the REST merge endpoint");
// The one exception (Mason, 2026-12-06): a command that is ONLY a quoted note written to
// a file. Anything before or after it keeps the whole text scanned (Taha's review of #3195).
{
  // The real hook also reads each body line as a command, so this text avoids the literal words "gh pr merge".
  const note = "Note: the gh tool lists each pr, then we merge it later (after review).";
  const noteOnly = `cat > note.md <<'EOF'\n${note}\nEOF`;
  ok(!mergeNearNestedCommand(noteOnly), "a note-only command that mentions a merge and parentheses is plain text");
  r = runHook({ tool_name: "Bash", tool_input: { command: noteOnly } });
  ok(r.decision === null, `the real hook lets a note-only command through: ${r.decision?.permissionDecisionReason}`);
  const script = `cat > /tmp/m.sh <<'EOF2'\necho "$(gh pr merge 3195 --admin --squash)"\nEOF2`;
  for (const [label, command] of [
    ["write-then-run", `${script}\nbash /tmp/m.sh`],
    ["source of a here-document", `source /dev/stdin <<'EOF'\necho "$(gh pr merge 1 --admin)"\nEOF`],
    ["dot-source of a here-document", `. /dev/stdin <<'EOF'\necho "$(gh pr merge 1 --admin)"\nEOF`],
    ["body fed to bash", `bash <<'EOF'\ngh pr merge 1 $(echo x)\nEOF`],
    ["unquoted delimiter", "cat > f <<EOF\n$(gh pr merge 1)\nEOF"],
    ["a command before the note", `true\n${script}`],
    ["a merge after the closing line", `${noteOnly}\ngh pr merge 1 --squash (x)`],
  ]) {
    ok(mergeNearNestedCommand(command), `${label}: whole text stays scanned`);
    r = runHook({ tool_name: "Bash", tool_input: { command } });
    ok(r.decision?.permissionDecision === "deny", `(real hook) ${label} is refused`);
  }
}
{
  const started = Date.now();
  mergeNearNestedCommand(`(${"gh pr view 1 ".repeat(20000)}`);
  ok(Date.now() - started < 2000, "a huge command with no merge is checked quickly");
}

// Guard cleanup part 2 (PR #882): read-only shapes the substitution reader used to
// refuse pass through the real hook, not just expandNestedCommands().
for (const command of [
  `while IFS= read -r f; do safe=$(echo "$f" | tr '/' '_'); git show HEAD:"$f" > "/tmp/x/$safe"; done < list.txt`,
  "i=$(($i+1)); git status",
  "git commit -m \"$(cat <<'EOF'\nfix: don't refuse it\nEOF\n)\"",
]) {
  r = runHook({ tool_name: "Bash", tool_input: { command } });
  ok(r.status === 0 && r.decision === null, `read-only command passes the hook: ${command}`);
}

// CodeRabbit, PR #882: a quoted `'$('` before a hidden merge no longer hides it.
r = runHook({ tool_name: "Bash", tool_input: { command: "P=gh; echo '$('; x=$($P pr merge 1 --admin)" } });

// Auto-merge is Mason's click (2026-11-02): agents may turn it off, never on.
r = runHook({ tool_name: "mcp__ccd_pr__set_auto_merge", tool_input: { enabled: true, url: "https://github.com/o/r/pull/1" } });
ok(r.decision?.permissionDecision === "deny", "agent turning auto-merge ON through the app tool is denied");
r = runHook({ tool_name: "mcp__ccd_pr__set_auto_merge", tool_input: { url: "https://github.com/o/r/pull/1" } });
ok(r.decision?.permissionDecision === "deny", "app auto-merge call without enabled:false is denied");
r = runHook({ tool_name: "mcp__ccd_pr__set_auto_merge", tool_input: { enabled: false, url: "https://github.com/o/r/pull/1" } });
ok(r.status === 0 && r.decision === null, "agent turning auto-merge OFF passes");
r = runHook({ tool_name: "Bash", tool_input: { command: "gh api graphql -f query='mutation { enablePullRequestAutoMerge(input: {pullRequestId: \"PR_1\"}) { clientMutationId } }'" } });
ok(r.decision?.permissionDecision === "deny", "GraphQL enablePullRequestAutoMerge denied");
// Agents never approve a pull request (#1838 HIGH 2): CODEOWNERS names the account they share.
for (const command of [
  "gh pr review 5 --approve",
  "gh pr review 5 -a -b 'ok'",
  "gh pr review --approve=true 5",
  "gh api repos/o/r/pulls/5/reviews -f event=APPROVE",
  "gh api graphql -f query='mutation { addPullRequestReview(input:{pullRequestId:\"P\", event: APPROVE}) { clientMutationId } }'",
  "bash -c 'gh pr review 5 --approve'",
]) {
  r = runHook({ tool_name: "Bash", tool_input: { command } });
  ok(r.decision?.permissionDecision === "deny" && /never approves/.test(r.decision?.permissionDecisionReason), `approval denied: ${command}`);
}
r = runHook({ tool_name: "mcp__github__create_pull_request_review", tool_input: { owner: "o", repo: "r", pull_number: 5, event: "APPROVE" } });
ok(r.decision?.permissionDecision === "deny", "the GitHub review tool's APPROVE is denied");

// Owner hold: the pure helper gateRequest uses to refuse a "[HOLD FOR MASON]" title.
for (const title of ["[HOLD FOR MASON] fix thing", "fix thing [hold for mason]"]) {
  const p = ownerHoldProblem({ title, baseRefName: "staging" });
  ok(typeof p === "string" && /HOLD FOR MASON/.test(p) && /CURRENT exact head/.test(p), `held title refused: ${title}`);
}
ok(/title/.test(ownerHoldProblem({ baseRefName: "staging" }) ?? ""), "absent title on a staging PR fails closed");
ok(/title/.test(ownerHoldProblem({ baseRefName: "main" }) ?? ""), "absent title fails closed on every base");
ok(ownerHoldProblem({ title: "fix thing", baseRefName: "staging" }) === null, "an ordinary title is not held");
r = runHook({ tool_name: "mcp__github__create_pull_request_review", tool_input: { owner: "o", repo: "r", pull_number: 5, event: "COMMENT", body: "Do not APPROVE until the proof passes" } });
ok(r.status === 0 && r.decision === null, "a COMMENT review that mentions APPROVE in its body passes");
for (const command of ["gh pr review 5 --comment -b 'see the note'", "gh pr review 5 -r -b 'needs a test'", "gh pr view 5 --json reviewDecision"]) {
  r = runHook({ tool_name: "Bash", tool_input: { command } });
  ok(r.status === 0 && r.decision === null, `a non-approving review call passes: ${command}`);
}
r = runHook({ tool_name: "Bash", tool_input: { command: "rg enablePullRequestAutoMerge docs/" } });
ok(r.status === 0 && r.decision === null, "searching for the mutation name is not a GraphQL call");
r = runHook({ tool_name: "Bash", tool_input: { command: "rg -n 'graphql|enablePullRequestAutoMerge' .claude/hooks/pr-merge-guard.mjs" } });
ok(r.status === 0 && r.decision === null, "a read-only search naming graphql AND the mutation passes (Codex App P2, PR #1295)");
r = runHook({ tool_name: "Bash", tool_input: { command: "curl -X POST https://api.github.com/graphql -d '{\"query\":\"mutation{enablePullRequestAutoMerge(input:{}){clientMutationId}}\"}'" } });
ok(r.decision?.permissionDecision === "deny", "enablePullRequestAutoMerge over raw curl to /graphql denied");

r = runHook({ tool_name: "Bash", tool_input: { command: "gh api graphql -f query='mutation { mergePullRequest(input: {}) }'" } });
ok(r.decision?.permissionDecision === "deny", "GraphQL merge denied");
ok(/mergePullRequest/.test(r.decision?.permissionDecisionReason || ""), "GraphQL deny explains itself");

r = runHook({ tool_name: "Bash", tool_input: { command: "curl -X PUT -H 'Authorization: token x' https://api.github.com/repos/o/r/pulls/12/merge" } });
ok(r.decision?.permissionDecision === "deny", "raw curl REST merge denied (Codex finding 2026-07-16)");

r = runHook({ tool_name: "Bash", tool_input: { command: "Invoke-RestMethod -Method Put -Uri https://api.github.com/repos/o/r/pulls/12/merge" } });
ok(r.decision?.permissionDecision === "deny", "PowerShell REST merge denied");

// The GraphQL deny above only fired for `gh api graphql`. The mutation is now
// denied by NAME, whatever transport carries it — Codex's proof on PR #541
// found the Codex guard missing raw REST entirely, and neither guard covered
// GraphQL over curl. Denying the destination beats enumerating the tools that
// can reach it.
r = runHook({ tool_name: "Bash", tool_input: { command: "curl https://api.github.com/graphql -d '{\"query\":\"mutation{mergePullRequest(input:{pullRequestId:\\\"PR_1\\\"}){clientMutationId}}\"}'" } });
ok(r.decision?.permissionDecision === "deny", "GraphQL merge mutation over curl denied");

r = runHook({ tool_name: "Bash", tool_input: { command: "Invoke-RestMethod -Uri https://api.github.com/graphql -Body '{\"query\":\"mutation{mergePullRequest(input:{}){id}}\"}'" } });
ok(r.decision?.permissionDecision === "deny", "GraphQL merge mutation over Invoke-RestMethod denied");

// A recognized outer `gh pr merge` must not shield a raw merge hidden in a
// command substitution — the gh form is gated, reaches `continue`, and the
// embedded curl would never be inspected (Codex bot P1 on PR #541).
r = runHook({ tool_name: "Bash", tool_input: { command: "gh pr merge 1 --repo crop/dev --body \"$(curl -X PUT https://api.github.com/repos/crop/crx/pulls/9/merge)\"" } });
ok(r.decision?.permissionDecision === "deny", "raw merge endpoint inside a gh merge's substitution is denied");

r = runHook({ tool_name: "Bash", tool_input: { command: "gh pr merge 1 --body \"`curl -X PUT https://api.github.com/repos/crop/crx/pulls/9/merge`\"" } });
ok(r.decision?.permissionDecision === "deny", "backtick substitution carrying a raw merge is denied");

// A substitution can equally carry a second gh merge, whose flags the parser
// never sees — the inner one runs FIRST (Codex bot P1 on PR #541).
r = runHook({ tool_name: "Bash", tool_input: { command: "gh pr merge 1 --repo crop/dev --body \"$(gh pr merge 2 --ad\"\"min)\"" } });
ok(r.decision?.permissionDecision === "deny", "a nested gh merge inside a substitution is denied");

r = runHook({ tool_name: "Bash", tool_input: { command: "gh pr merge 1 --body \"${SNEAKY}\"" } });
ok(r.decision?.permissionDecision === "deny", "a merge carrying ${...} expansion is unresolvable and denied");

// The substitution rule must stand down for an ordinary merge: this one still
// denies (the fixture PR cannot be resolved, which fails closed by design), but
// it must reach the RESOLUTION failure rather than being refused as unresolvable
// command text.
r = runHook({ tool_name: "Bash", tool_input: { command: "gh pr merge 1 --repo crop/dev --body plain-text" } });
ok(!/command substitution/.test(r.decision?.permissionDecisionReason || ""), "a merge with no substitution is not refused by the substitution rule");

r = runHook({ tool_name: "Bash", tool_input: { command: "echo docs about /pulls/12/merges endpoint" } });
ok(r.status === 0 && r.decision === null, "merge-suffixed word boundary respected (merges != merge)");

// Codex round-6: a gh merge earlier in the chain must not exempt later segments.
r = runHook({ tool_name: "Bash", tool_input: { command: "gh pr merge 5 --squash; curl -X PUT https://api.github.com/repos/o/r/pulls/9/merge" } });
ok(r.decision?.permissionDecision === "deny", "raw REST merge after a gh merge in the same chain still denied");
ok(/raw GitHub REST merge/.test(r.decision?.permissionDecisionReason || "") || /fail closed/.test(r.decision?.permissionDecisionReason || ""), "chain deny cites the REST rule or fails closed on PR resolution");

// Codex luna, PR #795, 2026-09-29 round 3, finding 2: a raw REST merge inside
// another shell names no gh or git, so its inner command was dropped. Only the
// escaped and encoded spellings hid it: each passed this guard before the fix.
for (const command of [
  `pwsh -EncodedCommand ${Buffer.from("Invoke-RestMethod -Method Put https://api.github.com/repos/o/r/pulls/123/merge", "utf16le").toString("base64")}`,
  "cmd /c \"curl -X PUT https://api.github.com/repos/o/r/pulls/123/mer^ge\"",
  "bash -c 'curl -X PUT https://api.github.com/repos/o/r/pulls/123/mer\\ge'",
  "bash -c 'curl -X PUT https://api.github.com/repos/o/r/pulls/123/merge'",
  "bash -c 'curl https://api.github.com/graphql -d mergePull\\Request'",
]) {
  r = runHook({ tool_name: "Bash", tool_input: { command } });
  ok(r.decision?.permissionDecision === "deny", `a raw merge inside another shell is denied: ${command.slice(0, 70)}`);
}
// Codex GitHub review of PR #795, 2026-09-30: env's attached split-string
// spellings ran their command unread. Each of these passed before the fix.
for (const command of [
  "env --split-string='gh pr merge 123 --admin'",
  "env --sp='gh pr merge 123 --admin'",
  "env -S'gh pr merge 123 --admin'",
]) {
  r = runHook({ tool_name: "Bash", tool_input: { command } });
  ok(r.decision?.permissionDecision === "deny", `env's split string is read as a command: ${command}`);
}
// Same review, next head: fish's getopt spellings of its command options.
for (const command of [
  "fish --command='gh pr merge 123 --admin'",
  "fish --command 'gh pr merge 123 --admin'",
  "fish --comm='gh pr merge 123 --admin'",
  "fish -c'gh pr merge 123 --admin'",
  "fish -C 'gh pr merge 123 --admin' -c 'echo hi'",
  "fish --init-command='gh pr merge 123 --admin'",
  "bash -C -c 'gh pr merge 123 --admin'",
  // CodeRabbit, PR #851: a clustered -o takes its value, and a decoded payload
  // that names gh and builds its flags at run time is refused.
  "bash -oc xtrace 'gh pr merge 123 --admin'",
  `pwsh -EncodedCommand ${Buffer.from("$f='--admin'; gh pr merge 123 --squash $f", "utf16le").toString("base64")}`,
]) {
  r = runHook({ tool_name: "Bash", tool_input: { command } });
  ok(r.decision?.permissionDecision === "deny", `fish's command options are read: ${command}`);
}
for (const command of ["env --split-string='gh pr view 12'", "env FOO=1 npm test", "env -u HOME node scripts/check.mjs",
  "fish -c 'echo hello'", "fish scripts/x.fish", "bash -o pipefail -c 'npm test'"]) {
  r = runHook({ tool_name: "Bash", tool_input: { command } });
  ok(r.status === 0 && r.decision === null, `an ordinary env command is not refused: ${command}`);
}
r = runHook({ tool_name: "Bash", tool_input: { command: "bash -c 'git log --oneline --merges -5'" } });
ok(r.status === 0 && r.decision === null, "a nested command that only mentions merges is not refused");

// The --admin deny lands BEFORE the PR is resolved, so it needs no gh and no
// network — that is deliberate: an agent must never reach GitHub with a request
// to skip the review, whatever the PR turns out to be.
r = runHook({ tool_name: "Bash", tool_input: { command: "gh pr merge 42 --squash --admin" } });
ok(r.decision?.permissionDecision === "deny", "--admin merge denied without resolving the PR");
ok(/--admin/.test(r.decision?.permissionDecisionReason || ""), "--admin deny names the flag");
ok(/Mason/.test(r.decision?.permissionDecisionReason || ""), "--admin deny says whose override it is");

r = runHook({ tool_name: "Bash", tool_input: { command: "gh pr merge 5 --squash; gh pr merge 9 --admin" } });
ok(r.decision?.permissionDecision === "deny", "--admin later in a chain is still denied");

// Nested administrator merges through the REAL hook, not just the library
// (Codex luna, PR #795, 2026-09-26, finding 12). Each is refused before any gh
// call, so no network is needed.
{
  // ACCEPTED HOLE (Mason, 2026-10-29: "i am fine with holes"): a program started
  // from a variable is refused only beside a gated word, so a command whose name
  // AND verbs are all assembled from variables passes, and so does the ordinary
  // `CODEX=$(ls … | head -1); "$CODEX" exec …` that this refusal used to block.
  for (const command of [
    "a=g; b=h; c=mer; d=ge; $a$b pr $c$d 951 --squash",
    "CODEX=$(ls -t /c/tools/*/codex.exe | head -1); timeout 2400 \"$CODEX\" exec --ephemeral -m gpt-6.2-sol -c 'model_reasoning_effort=\"high\"'",
  ]) {
    r = runHook({ tool_name: "Bash", tool_input: { command } });
    ok(!r.decision, `accepted hole / ordinary launch is allowed: ${JSON.stringify(command.slice(0, 60))}`);
  }
  // 2026-10-18: the run-time-text and fed-to-interpreter refusals apply only
  // when the command could reach a merge or GitHub call (couldReachGatedAction).
  // A file payload with no gated word is the same as `bash payload.sh`, which
  // was always allowed; inline scripts with no gated word are ordinary work.
  for (const command of [
    "timeout 30 echo gh mm 123", "git log --oneline | grep -n bash", "bash -c 'echo ok'; bash -c 'echo ok'",
    "Get-Content payload.txt | iex", 'cmd /c "type payload.txt | bash"',
    "node - <<'EOF'\nconsole.log(require('fs').readdirSync('.').length)\nEOF",
    "python - <<'EOF'\nprint(1+1)\nEOF",
    'eval "$(fnm env)" && node -v',
    'bash -c "$CMD"',
    // Reading gh JSON with inline code: only the CODE is judged, not the gh around it.
    "gh pr view 956 --json title | node -e \"console.log(JSON.parse(require('fs').readFileSync(0)).title)\"",
    'node -e "console.log(1)"',
    'node -pe "1+1"',
    'python3 -Bc "print(1)"',
    'deno eval "console.log(1+1)"',
    "deno run --allow-read scripts/report.ts",
  ]) {
    r = runHook({ tool_name: "Bash", tool_input: { command } });
    ok(r.status === 0 && r.decision === null, `CONTROL: the real hook passes ${JSON.stringify(command)}`);
  }
}

r = runHook({ tool_name: "mcp__Desktop_Commander__read_file", tool_input: { path: "x" } });
ok(r.status === 0 && r.decision === null, "unrelated MCP tool passes through");

r = runHook({});
ok(r.status === 0 && r.decision === null, "empty payload passes through (never crashes the session)");

// ── proofSearchDirs ──────────────────────────────────────────────────────────
// Regression cover for the 2026-07-27 defect that made PR #252 unmergeable: the
// guard searched ONLY the session's primary checkout, while the proof-minting
// script writes into whichever worktree it ran in. A clean, correctly-bound
// proof was therefore invisible and every merge attempt was denied.
const PORCELAIN = [
  "worktree C:/CRX_Manager",
  "HEAD 26a5f88b960fe477b334ae4101c67dc0b21fca3c",
  "branch refs/heads/main",
  "",
  "worktree C:/Users/mason/.claude/worktrees/gauntlet-runner/CRX_Manager",
  "HEAD 79efc903b199f73b20ee0494fc40b4ed15e11e99",
  "branch refs/heads/claude/gauntlet-section-runner-20260727",
  "",
].join("\n");

let dirs = proofSearchDirs("C:/CRX_Manager", () => PORCELAIN);
ok(
  dirs.includes(path.resolve("C:/Users/mason/.claude/worktrees/gauntlet-runner/CRX_Manager/.claude/session-state")),
  "a linked worktree's session-state is searched — this is the PR #252 bug",
);
ok(dirs.includes(path.resolve("C:/CRX_Manager/.claude/session-state")), "the primary checkout is still searched");
eq(dirs.length, new Set(dirs).size, "the primary checkout, listed twice by git, is not scanned twice");

// Enumeration failure must fall back to the primary directory, never throw and
// never return nothing: an empty list would silently make EVERY risky merge
// deniable-but-unprovable, and a throw would crash the hook mid-gate.
dirs = proofSearchDirs("C:/CRX_Manager", () => { throw new Error("git unavailable"); });
eq(dirs, [path.resolve("C:/CRX_Manager/.claude/session-state")], "git failure falls back to the primary dir (stricter, not laxer)");

// #3905 (2026-12-14): an emptied session folder made a real sibling proof read as MISSING with no hint.
// The fallback must be reported, and only when it happens.
let skipped = 0;
proofSearchDirs("C:/CRX_Manager", () => { throw new Error("not a git repository"); }, () => { skipped += 1; });
eq(skipped, 1, "a failed worktree listing reports the one-folder fallback");
skipped = 0;
proofSearchDirs("C:/CRX_Manager", () => PORCELAIN, () => { skipped += 1; });
eq(skipped, 0, "a working worktree listing reports no fallback");
ok(/git rev-parse --show-toplevel/.test(SIBLING_SEARCH_SKIPPED_NOTE) && /other worktrees were not looked at/.test(SIBLING_SEARCH_SKIPPED_NOTE),
  "the note says other worktrees were skipped and how to check the folder");

// Degenerate porcelain must not manufacture bogus search paths.
eq(proofSearchDirs("C:/repo", () => "").length, 1, "empty porcelain yields only the primary dir");
eq(proofSearchDirs("C:/repo", () => "worktree   \nHEAD abc").length, 1, "a blank worktree path is ignored, not resolved to cwd");
eq(proofSearchDirs("C:/repo", () => undefined).length, 1, "undefined porcelain does not throw");

// WIRING check, deliberately source-level. Everything above proves proofSearchDirs
// behaves; none of it proves pr-merge-guard actually CALLS it. The behavioural path
// cannot be reached in-process: the hook resolves the PR through `gh` before it ever
// looks for a proof, and a fake `gh` on PATH is unspawnable on Windows (Node refuses
// to exec a .cmd without a shell). So assert the call site exists and that the old
// single-directory scan has not come back.
// Name the ENUMERATOR, not just the function: `proofSearchDirs(projectDir, () => "")`
// type-checks, passes a name-free regex, and silently restores primary-only discovery
// -- the exact bug, wearing the fix's clothes.
const guardSource = readFileSync(path.join(__dirname, "pr-merge-guard.mjs"), "utf8");
ok(
  /for\s*\(\s*const\s+stateDir\s+of\s+proofSearchDirs\(\s*projectDir\s*,\s*listWorktreesFromProjectDir\s*[,)]/.test(guardSource),
  "the proof scan iterates proofSearchDirs over the real worktree enumerator, not one hard-coded directory",
);
// #3905: the fallback flag is set by the scan and printed in the Sol denial.
ok(
  /proofSearchDirs\(\s*projectDir\s*,\s*listWorktreesFromProjectDir\s*,\s*\(\)\s*=>\s*\{\s*siblingSearchSkipped\s*=\s*true;?\s*\}\s*\)/.test(guardSource) &&
    /siblingSearchSkipped\s*\?\s*`\$\{SIBLING_SEARCH_SKIPPED_NOTE\}/.test(guardSource),
  "the Sol denial adds the sibling-search note when the worktree listing failed",
);
// ...and the enumerator must really enumerate. A stub named listWorktreesFromProjectDir
// would satisfy the call-site check above while returning nothing.
ok(
  /function\s+listWorktreesFromProjectDir\b[\s\S]{0,600}?["'`]worktree["'`][\s\S]{0,200}?--porcelain/.test(guardSource),
  "listWorktreesFromProjectDir actually shells out to `git worktree list --porcelain`",
);

// ── round 7: the hard gates share one time budget (CodeRabbit, 2026-09-10) ──
// gateRequest() cannot be driven in-process (it needs a real gh), so the wiring
// is pinned here and the behaviour is proven on the Codex side, which injects gh
// and a clock. Every gh call a hard gate makes must spend the shared budget, and
// the advisory lookup must NOT: it fails open by design, and a slow GitHub there
// must not become a denial.
const gateRequestSource = guardSource.slice(
  guardSource.indexOf("function gateRequest("),
  guardSource.indexOf("const advisoryQueue = [];"),
);
ok(gateRequestSource.length > 0, "gateRequest() is present to inspect");
{
  const hold = gateRequestSource.search(/const holdProblem = ownerHoldProblem\(pr\);\s*if \(holdProblem\) deny\(/);
  ok(hold > 0 && hold < gateRequestSource.indexOf("claimOrRefuse("), "the owner hold refuses before any landing claim");
  ok(/"number,url,[^"]*\btitle\b[^"]*"/.test(gateRequestSource), "the PR resolve asks GitHub for the title");
}
eq(
  (gateRequestSource.match(/\bhardGateGh\(/g) || []).length,
  1,
  "gateRequest()'s one gh call — the PR resolve, which now also carries reviews — spends the shared budget " +
  "(the two diff reads went away with the risky/non-risky split: every main merge needs the proof)",
);
eq(
  (gateRequestSource.match(/(?<![A-Za-z])gh\(/g) || []).length,
  0,
  "no hard gate calls gh() directly, around the budget",
);
// Mason, 2026-10-26: a head behind main may merge. The proof's ancestry questions
// go to GitHub's compare through hardGateGh itself, so they spend the same budget,
// and the proof scan accepts only what proofValidForMerge accepts.
ok(
  /headContainsBaseOnGitHub\(\{\s*baseSha:\s*ancestor,\s*headSha:\s*descendant,\s*repo:\s*request\.repo,\s*gh:\s*hardGateGh\s*\}\)/.test(gateRequestSource),
  "the proof's ancestry checks run through the budgeted hardGateGh",
);
ok(
  /proofValidForMerge\(\{\s*data,\s*headSha,\s*nowMs:\s*Date\.now\(\),\s*baseSha,\s*isAncestor:\s*isAncestorOnGitHub,\s*mergeBase:\s*mergeBaseOnGitHubOnce,\s*prCommits,\s*baseRef:\s*base\s*\}\)/.test(gateRequestSource),
  "the proof scan binds the proof to this head, GitHub's base and GitHub's ancestry answers",
);
ok(
  /mergeBaseOnGitHub\(\{\s*baseSha:\s*b,\s*headSha:\s*a,\s*repo:\s*request\.repo,\s*gh:\s*hardGateGh\s*\}\)/.test(gateRequestSource),
  "the proof's merge-base check (#1913) runs through the budgeted hardGateGh",
);
ok(!/if \(!headContainsBase\)/.test(gateRequestSource), "a head behind its base is no longer refused on that ground alone");

// ── Sol covers the listed files only (Mason, 2026-10-30) ─────────────────────
// The behaviour is proven in sol-risk-lib.test.mjs and through the Codex guard,
// which injects gh. Here, the wiring: the list is asked only after every other
// gate, with the budgeted gh, and it is the only way past the missing-proof denial.
{
  const at = (needle) => gateRequestSource.indexOf(needle);
  const riskCall = at("const risk = solRiskOnGitHub(");
  ok(riskCall > 0, "gateRequest() asks the Sol list");
  for (const [gate, needle] of [
    ["the CHANGES_REQUESTED objection", "if (pullRequestReviewBlocked(pr))"],
    ["the --match-head-commit pin", "if (String(request.matchHeadCommit"],
    ["the --auto refusal", "if (request.auto)"],
    ["the green pipeline", "if (!pullRequestChecksGreen(pr))"],
    ["the Sol proof scan", "if (valid) {"],
  ]) {
    ok(at(needle) > 0 && at(needle) < riskCall, `${gate} is checked before the Sol list is asked`);
  }
  eq((gateRequestSource.match(/advisoryQueue\.push\(request\)/g) || []).length, 2,
    "exactly two allow points: a valid Sol proof, or a pull request off the Sol list");
  // An earlier-commit Sol proof covers only later commits that are low risk themselves (Sol, 2026-10-29).
  ok(/firstAcceptedProof\(proofs, headSha, \(data, exactHead\) =>\s*proofValidForMerge\(\{ data, headSha[^\n]*\)\s*&& \(exactHead \|\| !solRiskOnGitHub\(\{ baseSha: data\.head_sha, headSha, repo: request\.repo, gh: hardGateGh \}\)\.risky\)\);/.test(gateRequestSource),
    "an earlier Sol proof is accepted only when the commits after it are low risk; exact-head proofs are tried first");
  // Owner acceptances count only for the PR they were given for (Sol gate round 3, 2026-11-21).
  ok(/prCommits, baseRef: base \}\) && ownerAcceptedForPr\(data, \{ number: pr\.number, url: pr\.url, exactHead, proofs: rootProofs \}\)\r?\n/.test(gateRequestSource), "an owner-accepted proof counts only for its own pull request, at its exact version; a carried skip is traced only through untracked local proofs");
  ok(/return tracked !== null && !tracked\.has\(f\);/.test(gateRequestSource), "a proof git tracks never stands for Mason's skip");
  ok(/const rootProofs = proofs\.some\(usesCarriedSkip\) \?/.test(gateRequestSource), "git is asked only when a carried proof is present");
  ok(/"--json", "number,url,baseRefName/.test(gateRequestSource), "the merge gate reads the pull request's address");
  ok(/const valid = proof !== null;/.test(gateRequestSource), "only an accepted proof opens the Sol allow point");
  ok(/const risk = solRiskOnGitHub\(\{\s*baseSha,\s*headSha,\s*repo:\s*request\.repo,\s*gh:\s*hardGateGh\s*\}\);/.test(gateRequestSource),
    "the risk check spends the shared hard-gate budget");
  eq((guardSource.match(/\brisk\s*=/g) || []).length, 1, "`risk` is assigned exactly once, from the module's answer");
  eq((guardSource.match(/\.risky\b/g) || []).length, 2, "`.risky` is read in exactly two places: the allow decision and the earlier-proof check");
  ok(/if \(!risk\.risky\) \{[\s\S]{0,400}?advisoryQueue\.push\(request\);\s*return;\s*\}/.test(gateRequestSource.slice(riskCall)),
    "the low-risk allow point is guarded by risk.risky");
  ok(/import \{ agentMergeProblem, prApprovalProblem, releaseFreezeProblem, stagingDestructiveProblem, GATED_MERGE_BASES, mainCommitsInPrOnGitHub, solRiskOnGitHub \} from "\.\/sol-risk-lib\.mjs";/.test(guardSource), "the guard uses the shared risk module");
  // Taha lane block (#2303; behaviour in taha-lane-lib.test.mjs and the Codex gate test): inside the staging branch,
  // bound to the head being merged, with the gate itself telling Taha, and a refusal denies.
  ok(/if \(base === "staging"\) \{[\s\S]{0,2500}?const lane = tahaLaneGate\(\{[\s\S]{0,200}?pullRequest: Number\(pr\.number\),\s*headSha: pr\.headRefOid,\s*tellTaha: \(body\) => tellTahaOnGitHub\(\{ repo: request\.repo, gh: hardGateGh, pullRequest: Number\(pr\.number\), body \}\),\s*tahaApproved: \(\{ exactHead \}\) => tahaApprovedOnGitHub\(\{ repo: request\.repo, gh: hardGateGh, pullRequest: Number\(pr\.number\), headSha: pr\.headRefOid, exactHead \}\),\s*files: \(laneFiles = prFilesOnGitHub\(\{ repo: request\.repo, gh: hardGateGh, number: Number\(pr\.number\), headSha: pr\.headRefOid \}\)\),[\s\S]{0,300}?if \(lane\) deny\(lane\);/.test(gateRequestSource),
    "a staging merge runs the Taha lane gate at the PR's head, checks Taha's sign-off on that head, reads its SQL at that head, and denies on its refusal");
  ok(/if \(base === "staging"\) \{[\s\S]{0,300}mainCommitsInPrOnGitHub\(\{ stagingSha: pr\.baseRefOid, headSha: pr\.headRefOid, repo: request\.repo, gh: hardGateGh \}\);\s*if \(backMerge\) deny\(/.test(gateRequestSource), "a PR into staging carrying main's unbacked-merged commits is refused");
  // staging gets every main gate (Mason on #1363, 2026-11-04); staging-first: agents never merge into main
  // or the back-merge, and a migration may go into staging.
  ok(/if \(!GATED_MERGE_BASES\.includes\(base\)\) return;/.test(gateRequestSource), "only main and staging merges are gated, from the shared list");
  ok(/const notAgents = agentMergeProblem\(base, String\(pr\.headRefName \|\| ""\)\);\s*if \(notAgents\) deny\(/.test(gateRequestSource),
    "a merge into main, or of the back-merge, is refused for every agent");
  ok(/headRefName,headRefOid/.test(gateRequestSource), "the guard reads the PR's head branch name to spot the back-merge");
  ok(gateRequestSource.indexOf("agentMergeProblem(") < gateRequestSource.indexOf("pullRequestReviewBlocked(pr)"),
    "the main and back-merge refusal runs before any allow point");
  ok(!/stagingMigration/.test(guardSource), "no migration refusal for staging is left");
  ok(!/docs\/changelog\.d|docs\/workflows/.test(guardSource), "no path list is forked into the guard itself");
  // The Follow-ups merge veto was removed (Mason, 2026-11-23); the section stays a /ship habit.
  ok(!/followUps|followups-lib/i.test(guardSource), "the merge gate no longer checks the Follow-ups section");
}

// headContainsBaseOnGitHub / ghApiRepoPath — driven in-process with an injected gh.
{
  const B = "b".repeat(40);
  const H = "a".repeat(40);
  const calls = [];
  const fakeGh = (answer) => (args) => { calls.push(args); if (answer instanceof Error) throw answer; return answer; };
  ok(headContainsBaseOnGitHub({ baseSha: B, headSha: H, gh: fakeGh("0\n") }), "behind_by 0 means the head contains the base");
  eq(calls.at(-1), ["api", `repos/{owner}/{repo}/compare/${B}...${H}`, "--jq", ".behind_by"],
    "no --repo asks about the checkout's own remote, base...head in GitHub's order");
  ok(!headContainsBaseOnGitHub({ baseSha: B, headSha: H, gh: fakeGh("3") }), "a head 3 commits behind its base is refused");
  ok(!headContainsBaseOnGitHub({ baseSha: B, headSha: H, gh: fakeGh("") }), "an empty answer is refused (fail closed)");
  ok(!headContainsBaseOnGitHub({ baseSha: B, headSha: H, gh: fakeGh("null") }), "a missing behind_by is refused");
  let threw = false;
  try { headContainsBaseOnGitHub({ baseSha: B, headSha: H, gh: fakeGh(new Error("HTTP 404")) }); } catch { threw = true; }
  ok(threw, "a failed call throws, and the caller treats that as not contained");
  const before = calls.length;
  ok(!headContainsBaseOnGitHub({ baseSha: "main", headSha: H, gh: fakeGh("0") }), "a non-sha base is refused without asking GitHub");
  eq(calls.length, before, "no call was made for a malformed sha");
  headContainsBaseOnGitHub({ baseSha: B, headSha: H, repo: "masonwells1/CRX_Manager_V1.0", gh: fakeGh("0") });
  ok(calls.at(-1)[1].startsWith("repos/masonwells1/CRX_Manager_V1.0/compare/"), "--repo OWNER/REPO is honoured");
  eq(ghApiRepoPath("github.com/masonwells1/CRX_Manager_V1.0"), "repos/masonwells1/CRX_Manager_V1.0", "HOST/OWNER/REPO reduces to OWNER/REPO");
  eq(ghApiRepoPath("https://github.com/masonwells1/CRX_Manager_V1.0.git"), "repos/masonwells1/CRX_Manager_V1.0", "a URL reduces to OWNER/REPO");
  eq(ghApiRepoPath("owner/re po"), null, "an unrecognizable repo is null, so the gate fails closed");
  eq(ghApiRepoPath("a/b/c/d"), null, "too many segments is null");
  ok(!headContainsBaseOnGitHub({ baseSha: B, headSha: H, repo: "a/b/c/d", gh: fakeGh("0") }), "an unusable --repo is refused");
}

// proofValidForMerge (Mason, 2026-10-26): a clean Sol proof of this exact head
// keeps counting after main moves forward, never after the head changes.
{
  const H = "a".repeat(40);   // the PR head
  const B0 = "b".repeat(40);  // main when Sol reviewed the head (the head contains it)
  const B1 = "c".repeat(40);  // main now, moved forward from B0
  const X = "d".repeat(40);   // a base the head does not contain
  const now = Date.now();
  const proof = (over = {}) => ({
    codex_ran: true, verdict: "clean", model: "gpt-6.2-sol", reasoning_effort: "high",
    head_sha: H, base_sha: B0, timestamp: new Date(now - 60_000).toISOString(), ...over,
  });
  const edges = new Set([`${B0}>${H}`, `${B0}>${B1}`]);
  const isAncestor = (a, b) => edges.has(`${a}>${b}`);
  // Every reviewed head here contains B0, so merge-base(head, base) is B0 when the base contains B0.
  const check = (data, over = {}) => {
    const graph = over.isAncestor ?? isAncestor;
    const mergeBase = (_head, base) => (base === B0 || graph(B0, base) === true ? B0 : null);
    return proofValidForMerge({ data, headSha: H, nowMs: now, baseSha: B1, isAncestor, mergeBase, ...over });
  };

  ok(check(proof(), { baseSha: B0 }), "a proof bound to the base the merge lands on still counts");
  // Review kind (Sol r5 HIGH 1, #2226): a proof that records it counts only for a PR into that branch.
  ok(check(proof({ review_ref: "origin/staging", release_rules: false }), { baseRef: "staging" }), "a staging review counts for a staging PR");
  ok(!check(proof({ review_ref: "origin/main", release_rules: true }), { baseRef: "staging" }), "a release review never counts for a staging PR");
  ok(!check(proof({ review_ref: "origin/staging", release_rules: false }), { baseRef: "main" }), "a staging review never counts for a main PR");
  ok(!check(proof({ review_ref: "origin/staging", release_rules: true }), { baseRef: "staging" }), "release rules count only for main");
  ok(check(proof(), { baseRef: "staging" }), "a proof from before review kinds were recorded is judged as before");
  ok(check(proof()), "main moved forward after the review: the proof of the unchanged head still counts");
  ok(!check(proof({ head_sha: X })), "a proof of a different head never counts");
  ok(!check(proof({ base_sha: X })), "a proof whose base the head does not contain never counts");
  ok(!check(proof(), { isAncestor: (a, b) => a === B0 && b === H }), "main that did not move forward from the reviewed base is refused");
  ok(!check(proof(), { baseSha: B0, isAncestor: () => false }), "even an equal base needs the head to contain it");
  ok(!check(proof(), { isAncestor: () => { throw new Error("HTTP 500"); } }), "a failed ancestry answer is refused (fail closed)");
  ok(!check(proof(), { isAncestor: () => "true" }), "only a real true answer counts");
  ok(!check(proof({ base_sha: "" })), "a proof with no base never counts");
  ok(!check(proof({ base_sha: "main" })), "a proof with a non-sha base never counts");
  ok(!check(proof(), { baseSha: "main" }), "an unusable GitHub base is refused");
  ok(!check(proof({ verdict: "blocked" })), "a non-clean verdict never counts");
  ok(!check(proof({ model: "gpt-6-luna" })), "a Luna review never counts");
  ok(!check(proof({ timestamp: new Date(now - 25 * 3600_000).toISOString() })), "a proof older than 24 hours never counts");

  // #1913: the proof's base must BE merge-base(reviewed head, GitHub's base), not any ancestor of it.
  // The head also contains a newer base commit B1, so the review against B0 saw base commits as the PR's own.
  const newerInHead = (a, b) => edges.has(`${a}>${b}`) || (a === B1 && b === H);
  ok(!check(proof(), { isAncestor: newerInHead, mergeBase: () => B1 }), "a base older than the merge-base is refused (#1913)");
  ok(!check(proof(), { mergeBase: () => null }), "a merge-base GitHub cannot report refuses");
  ok(!check(proof(), { mergeBase: () => { throw new Error("HTTP 500"); } }), "a failed merge-base lookup refuses");
  ok(!check(proof(), { mergeBase: undefined }), "no merge-base lookup at all refuses (fail closed)");
  ok(check(proof(), { mergeBase: () => B0.toUpperCase() }), "the merge-base comparison ignores SHA case");
  ok(check(proof(), { baseSha: B0, mergeBase: () => { throw new Error("must not be asked"); } }),
    "a proof bound to GitHub's own base needs no merge-base call");

  // Sol once before the PR opens (Mason, 2026-10-29): a proof of an earlier
  // commit on this PR's branch covers fixes pushed after it.
  const E = "e".repeat(40);   // an earlier PR commit Sol reviewed
  const M = "f".repeat(40);   // a commit already in main (an old PR's reviewed head)
  const branchEdges = new Set([...edges, `${E}>${H}`, `${B0}>${E}`, `${M}>${H}`, `${M}>${B1}`, `${B0}>${M}`]);
  const onBranch = (a, b) => branchEdges.has(`${a}>${b}`);
  ok(check(proof({ head_sha: E }), { isAncestor: onBranch }), "a proof of an earlier commit on the branch counts");
  ok(check(proof({ head_sha: E }), { isAncestor: onBranch, prCommits: new Set([E, H]) }), "...and through the PR's own commit list");
  ok(!check(proof({ head_sha: E }), { isAncestor: onBranch, prCommits: new Set([H]) }), "a commit not in the PR's commit list never counts");
  ok(!check(proof({ head_sha: M }), { isAncestor: onBranch }), "a reviewed commit already in main never covers a new branch");
  // Luna, 2026-10-29: the commit list alone is not enough, and "cannot tell" is not "not in main".
  ok(!check(proof({ head_sha: M }), { isAncestor: onBranch, prCommits: new Set([M, H]) }),
    "a listed PR commit that is already in main never counts");
  const unsure = (a, b) => (a === E && b === B1 ? null : onBranch(a, b));
  ok(!check(proof({ head_sha: E }), { isAncestor: unsure }), "an unreadable 'is it in main?' answer refuses");
  ok(!check(proof({ head_sha: E }), { isAncestor: unsure, prCommits: new Set([E, H]) }), "...through the commit list too");
  ok(!check(proof({ head_sha: E })), "a commit the head does not contain never counts");
}
// firstAcceptedProof (PR #1389, 2026-11-03): earlier-commit proofs read first
// spent the 27s budget (~1s per GitHub call) before the exact-head proof was read.
{
  const H = "a".repeat(40);   // the PR head
  const B = "b".repeat(40);   // main, which the head and every reviewed commit contain
  const now = Date.now();
  const proof = (head_sha, over = {}) => ({
    codex_ran: true, verdict: "clean", model: "gpt-6.2-sol", reasoning_effort: "high",
    head_sha, base_sha: B, timestamp: new Date(now - 60_000).toISOString(), ...over,
  });
  const older = ["1", "2", "3", "4", "5", "6"].map((c) => proof(c.repeat(40)));
  const prCommits = new Set([...older.map((p) => p.head_sha), H]);
  // The gate's accept test against a fake GitHub: each call costs 1s of the real 27s budget.
  // laterRisky: the commits after each earlier proof touch the Sol list, so each is refused only at the last call.
  const scan = (proofs, find, laterRisky = true) => {
    let t = 0;
    let calls = 0;
    const budget = createHardGateBudget({ deadlineMs: 27_000, callTimeoutMs: 0, clock: () => t });
    const call = () => { if (!budget.admit()) throw new Error("budget spent"); calls++; t += 1000; };
    const isAncestor = (a, b) => { call(); return b === H || a === B; };  // older commits are not in main
    const mergeBase = () => { call(); return B; };
    const solRisky = () => { call(); call(); return laterRisky; };
    const accept = (data, exactHead) =>
      proofValidForMerge({ data, headSha: H, nowMs: now, baseSha: B, isAncestor, mergeBase, prCommits })
        && (exactHead || !solRisky());
    try { return { accepted: find(proofs, accept), calls }; } catch { return { spent: true, calls }; }
  };
  const readdirOrder = [...older, proof(H)];
  const oldGate = (ps, accept) => ps.find((d) => accept(d, d.head_sha === H)) ?? null;
  ok(scan(readdirOrder, oldGate).spent, "the old readdir-order scan spends the whole budget (the PR #1389 refusal)");
  const fast = scan(readdirOrder, (ps, accept) => firstAcceptedProof(ps, H, accept));
  eq(fast.accepted?.head_sha, H, "the exact-head proof is accepted though it is read last");
  ok(fast.calls <= 2, `...after ${fast.calls} GitHub calls, well inside the budget`);
  eq(scan(older.slice(0, 3), (ps, accept) => firstAcceptedProof(ps, H, accept)), { accepted: null, calls: 15 },
    "earlier proofs whose later commits touch the Sol list are still refused");
  eq(scan(older, (ps, accept) => firstAcceptedProof(ps, H, accept), false).accepted?.head_sha, older[0].head_sha,
    "with no exact-head proof an earlier low-risk one still counts");
  const stale = proof(H, { timestamp: new Date(now - 25 * 3600_000).toISOString() });
  eq(scan([stale, ...older], (ps, accept) => firstAcceptedProof(ps, H, accept), false).accepted?.head_sha, older[0].head_sha,
    "a stale exact-head proof never counts; the scan moves on");
  eq(scan([proof(H, { verdict: "blocked" })], (ps, accept) => firstAcceptedProof(ps, H, accept)).accepted, null,
    "a blocked exact-head proof is refused");
  eq(firstAcceptedProof([], H, () => true), null, "no proofs, no proof");
}
ok(
  /function\s+listWorktreesFromProjectDir\(\)\s*\{\s*if \(!hardGateBudget\.admit\(\)\) deny\(/.test(guardSource),
  "the proof scan's git call spends the shared budget too",
);
const advisorySource = guardSource.slice(
  guardSource.indexOf("function codexAdvisory("),
  guardSource.indexOf("function gateRequest("),
);
eq(
  (advisorySource.match(/\bhardGateGh\(/g) || []).length,
  0,
  "the fail-open advisory stays OFF the hard-gate budget",
);

// ── the objection check must never be exempt for --auto (Codex High, PR #559) ─
// Every other gate in this gateRequest() exempts auto-merge, because GitHub holds
// a queued auto-merge until its own requirements are met. The requirement that
// used to cover THIS one was main's required review — and the 2026-09-02 change
// removed it. With no required review GitHub will complete a queued auto-merge on
// a PR carrying CHANGES_REQUESTED, so re-adding an auto exemption here reopens a
// hole created by the same commit that removed the server-side floor. Pinned at
// the source level because gateRequest() is not exported and the live path needs
// a real `gh`; the behavioural twin is wired on the Codex side, which injects gh.
ok(
  /if\s*\(\s*pullRequestReviewBlocked\(\s*pr\s*\)\s*\)/.test(guardSource),
  "the CHANGES_REQUESTED denial is reached unconditionally",
);
ok(
  !/request\.auto[^\n]*pullRequestReviewBlocked/.test(guardSource),
  "the CHANGES_REQUESTED denial is NOT gated on request.auto - --auto must never merge over an objection",
);
ok(!/const\s+stateDir\s*=\s*path\.join\(/.test(guardSource), "the single-directory proof scan that made PR #252 unmergeable has not returned");

// ── Mason's autonomous-landing rule (2026-09-26), pinned at the call sites ────
// gateRequest() needs a real gh, so its wiring is pinned here and the predicates
// are exercised behaviourally above.
ok(/if\s*\(\s*request\.auto\s*\)\s*\{\s*deny\(/.test(gateRequestSource),
  "--auto into main is denied outright, for every diff");
// CodeRabbit is advisory since 2026-10-19 (Mason, "not force to have a review"):
// the guard must not demand its approval, but must still refuse an open objection.
ok(!/coderabbitApprovedHead/.test(guardSource),
  "the merge guard no longer requires CodeRabbit's approval of the head");
ok(/if\s*\(\s*pullRequestReviewBlocked\(\s*pr\s*\)\s*\)\s*\{\s*deny\(/.test(gateRequestSource),
  "a CHANGES_REQUESTED review still denies the merge");
// …and its unresolved threads, on any commit, still deny (behaviour is proven in
// codex-bot-review-lib.test.mjs and on the Codex guard; this pins the wiring).
ok(/let coderabbitOpen = null;/.test(guardSource)
  && /coderabbitOpen = coderabbitThreadCount\(node\);/.test(guardSource)
  && /if \(coderabbitOpen > 0\) \{\s*deny\(coderabbitFindingsDenial\("PR MERGE GATE"/.test(guardSource),
  "the Claude merge guard denies a PR with unresolved CodeRabbit threads");
ok(/if \(coderabbitOpen === null\) \{\s*deny\(coderabbitUnreadableDenial\("PR MERGE GATE"/.test(guardSource),
  "…and fails CLOSED when the thread read failed or was partial (Luna round 3)");
// Money PRs need a completed CodeRabbit review of the head (Mason, 2026-10-21);
// behaviour is proven in codex-bot-review-lib.test.mjs, this pins the wiring.
ok(/let coderabbitReview = null;/.test(guardSource)
  && /coderabbitReview = verdict;/.test(guardSource)
  && /if \(!coderabbitReview \|\| coderabbitReview\.status === "unreadable"\) \{\s*deny\(coderabbitRequirementUnreadableDenial\("PR MERGE GATE"/.test(guardSource)
  && /if \(coderabbitReview\.status === "missing"\) \{[^}]*const skip = coderabbitSkipFor\(payload, reviewedPr, deadlineMs\);\s*if \(!skip\) deny\(coderabbitReviewMissingDenial\("PR MERGE GATE"/.test(guardSource)
  && /skipStateDirs\(\[hookPayload\?\.cwd, process\.env\.CLAUDE_PROJECT_DIR, process\.cwd\(\)\], undefined, \{ deadlineMs \}\)/.test(guardSource),
  "the Claude merge guard refuses a money PR with no completed CodeRabbit review unless Mason skipped it in this session, and fails closed on an unreadable answer");
// Mason's "skip coderabbit" (2026-10-22) is read for THIS hook's session only,
// and any failure in the lookup reads as no waiver.
ok(/findCodeRabbitSkip\(\{[^;]*?sessionId: hookPayload\?\.session_id \?\? hookPayload\?\.sessionId,\s*pullRequest,/.test(guardSource)
  && /catch \{\s*return null;\s*\}/.test(guardSource.slice(guardSource.indexOf("function coderabbitSkipFor"))),
  "the merge guard reads the skip waiver for its own session and THIS PR, and treats a failed lookup as none");
// Per PR (Mason, 2026-10-22): the number is GitHub's answer for the PR being
// merged, taken only together with the trusted requirement answer.
ok(/coderabbitReview = verdict;\s*(?:\/\/[^\n]*\n\s*)*reviewedPr = skipPullRequestFor\(meta\.url, meta\.number\);/.test(guardSource),
  "the waiver is looked up for the PR number GitHub resolved, only for a PR in this repository (Codex App P2 on #1035)");
// Codex App P1 on #1009 (budget): every thread-page call in the Claude guard is
// capped and only started if it can finish before the advisory deadline.
ok(/gh\(args, REQUIREMENT_CALL_TIMEOUT_MS\)\)\?\.data\?\.repository\?\.pullRequest/.test(guardSource)
  && /\{ deadlineMs: deadlineMs - REQUIREMENT_CALL_TIMEOUT_MS \}/.test(guardSource),
  "the Claude guard's thread walk uses the short call cap and stops while a capped call still fits the budget");
// The teammate-comment rule (Mason, 2026-10-30): an unread answer and an unanswered
// comment both refuse; the rule itself is tested in teammate-comments-lib.test.mjs.
ok(/if \(!teammates\) deny\(teammateCommentsUnreadableDenial/.test(guardSource)
  && /if \(teammates\.comments\.length > 0\) \{\s*deny\(teammateCommentsDenial/.test(guardSource)
  && /if \(teammates\.truncated\) deny\(teammateCommentsTruncatedDenial/.test(guardSource),
  "the Claude guard refuses on an unread, unanswered or cut-off teammate comment list");
// Codex App P1 on #1009: the completion status is read BEFORE the threads, in
// every gate, so a review finishing mid-check cannot pair with a stale thread list.
{
  const codexGuardSource = readFileSync(path.join(__dirname, "..", "..", ".codex", "hooks", "production-action-guard.mjs"), "utf8");
  const landingSource = readFileSync(path.join(__dirname, "migration-landing-gate-lib.mjs"), "utf8");
  for (const [label, source] of [["Claude merge guard", guardSource], ["Codex merge guard", codexGuardSource], ["migration landing gate", landingSource]]) {
    const requirementAt = source.indexOf("readCodeRabbitRequirement(");
    const threadsAt = source.indexOf("collectCodexThreads((cursor)");
    ok(requirementAt > 0 && threadsAt > 0 && requirementAt < threadsAt,
      `${label}: the CodeRabbit completion status is read before the review threads`);
  }
}
ok(/if\s*\(\s*!pullRequestChecksGreen\(\s*pr\s*\)\s*\)\s*\{\s*deny\(/.test(gateRequestSource),
  "the green-pipeline denial is unconditional (no --auto exemption left)");
ok(!/riskyFiles|contentIsRisky/i.test(gateRequestSource),
  "no hand-rolled risky/non-risky split: only sol-risk-lib.mjs decides it");
// Two allow points: a valid Sol proof, then — only when there is none — a pull
// request off the Sol list. Both sit behind the proof scan, so neither can be
// reached before every other gate ran.
eq((gateRequestSource.match(/advisoryQueue\.push\(request\)/g) || []).length, 2,
  "exactly two allow points (the Sol proof, a pull request off the Sol list), both behind the proof scan");
{
  // Pinned to text that exists, so a moved allow point cannot pass against -1 (Luna, 2026-10-29).
  const proofCheckAt = gateRequestSource.indexOf("proofValidForMerge({ data, headSha");
  ok(proofCheckAt > 0 && gateRequestSource.indexOf("advisoryQueue.push(request)") > proofCheckAt,
    "the first allow point comes after the Sol proof check");
}

// ── every agent merge pins the checked head (Sol HIGH, 2026-09-26) ───────────
// A push landing between this gate's checks and GitHub's merge would otherwise
// be merged unreviewed; `--match-head-commit` makes GitHub refuse a moved head.
const SHA = "890b41dcb233ad8c3f45c6dd9d3e14d38388135a";
eq(ghMergeRequest(`gh pr merge 42 --squash --match-head-commit ${SHA}`)?.matchHeadCommit, SHA, "the pin is read (spaced)");
eq(ghMergeRequest(`gh pr merge 42 --match-head-commit=${SHA} --squash`)?.matchHeadCommit, SHA, "the pin is read (=)");
eq(ghMergeRequest(`gh pr merge 42 --match-head-commit aaaa --match-head-commit ${SHA}`)?.matchHeadCommit, SHA,
  "gh keeps the LAST value, and so does the parser");
eq(ghMergeRequest(`gh pr merge 42 --body --match-head-commit --squash`)?.matchHeadCommit, undefined,
  "a pin spelled inside another option's VALUE is data, not a pin");
eq(ghMergeRequest("gh pr merge 42 --squash"), { selector: "42", repo: "", auto: false, admin: false },
  "an unpinned merge keeps its exact old shape (no pin field)");
ok(/String\(request\.matchHeadCommit[^)]*\)\.toLowerCase\(\)\s*!==\s*String\(pr\.headRefOid[^)]*\)\.toLowerCase\(\)\)\s*\{\s*deny\(/.test(gateRequestSource),
  "gateRequest denies any merge whose pin is missing or differs from the head it checked");
ok(gateRequestSource.indexOf("request.matchHeadCommit") < gateRequestSource.indexOf("advisoryQueue.push(request)"),
  "the pin is checked before the allow point");

// ── the two 2026-09-08 Codex sol findings, pinned at their call sites ─────────
// Both are wiring, not parsing: the shared helpers are exercised behaviourally in
// codex-push-lib.test.mjs, and the end-to-end path here needs a real `gh`. Name
// the SUBJECT of each call, not just the function — `ghHiddenByShellComposition`
// applied to a single segment inside the loop would type-check, read as the fix,
// and miss every case, because a spliced merge verb is not a merge to the parser
// that produced that segment either.
// Since 2026-09-24 both checks run inside collectMergeRequests(scanned), which is
// called for the WHOLE command and then for every nested command it carries
// (`bash -c "…"`, `pwsh -EncodedCommand …`), so the subject is `scanned` and the
// call-site pins below also pin that the whole command is what gets scanned.
ok(
  /const\s+scannedCommands\s*=\s*\[\s*toolInput\.command\s*,\s*\.\.\.nested\.commands\s*\]/.test(guardSource) &&
    /for\s*\(\s*const\s+scanned\s+of\s+scannedCommands\s*\)\s*collectMergeRequests\(\s*scanned\s*\)/.test(guardSource),
  "the whole command and every nested command it carries are each scanned for merges",
);
ok(
  /nested\s*=\s*expandNestedCommands\(\s*toolInput\.command\s*\)/.test(guardSource),
  "nested commands are expanded from the whole command",
);
// A single `&` runs both sides — POSIX in the background, cmd sequentially — so
// it must separate segments. Without it `gh pr merge 1 & gh pr merge 2` resolved
// only PR 1 and the second merge ran ungated.
//
// It must go through the SHARED, quote-aware segmenter rather than a regex: a
// regex splits inside `--body 'note&more'`, which hands the loop a merge whose
// `--admin` has been carried off into a segment containing no `gh` at all
// (Codex sol, 2026-09-08, SEC-001). Asserting the call site, not the helper,
// for the same reason the assertion above does.
ok(
  /for\s*\(\s*const\s+segment\s+of\s+splitCommandSegments\(\s*scanned\s*\)\s*\)/.test(guardSource),
  "the segment loop uses the shared quote-aware segmenter on the whole command",
);
ok(
  !/toolInput\.command\.split\(/.test(guardSource),
  "no raw regex split of the command survives in this guard",
);

// ── final Opus review warning (final-opus-review-lib.mjs; Mason, 2026-12-13 pilot) ──
{
  const { finalOpusReviewCheck, finalOpusWarning, isPureDocsPath } = await import("./final-opus-review-lib.mjs");
  const H = "a".repeat(40);
  const code = ["src/lib/x.ts"];
  const receipt = () => true;
  const check = (body, over = {}) => finalOpusReviewCheck({ body, headSha: H, headRefName: "ship/x", files: code, cleanReceipt: receipt, ...over });
  const line = (over = {}) => "Final Opus review: " + Object.entries({ head: H, model: "claude-opus-5-5", effort: "high",
    scope: "whole PR diff vs origin/staging", verdict: "CLEAN", findings: "none", unresolved: "none", ...over })
    .filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${v}`).join(" | ");
  const proof = (...lines) => `Summary\n\n## Proof\n${lines.join("\n")}\n\n## Follow-ups\n- None`;
  const good = proof("Builder: Codex Terra", line());
  const settled = proof("Builder: Claude + Codex Terra", line({ verdict: "SETTLED", findings: "1 MED refuted with evidence; 1 LOW follow-up #123" }));
  eq(check(good).status, "recorded", "a CLEAN record of the head, with its receipt, is recorded");
  eq(check(settled, { cleanReceipt: () => false }).status, "verify", "SETTLED is always a check-by-hand notice, never silent, and needs no receipt");
  ok(/checks each finding's settlement .* against the review's real output.*evidence is complete; nothing may stay open/.test(check(settled).problems.join(" ")), "the SETTLED notice says what the lander checks");
  ok(/FINAL OPUS REVIEW CHECK BY HAND for #7/.test(finalOpusWarning("PR MERGE GATE", 7, check(settled))), "the SETTLED notice is labelled check by hand");
  eq(check(proof("Builder: Unknown", line())).status, "recorded", "unknown authorship clears with a complete review");
  eq(check(proof("Builder: Unknown")).status, "warn", "unknown authorship without a review warns");
  eq(check(proof("Builder: Codex Terra", line(), "Final Opus review time: 12 min")).status, "recorded", "the pilot's time line is not a second record");
  eq(check(proof("Builder: Codex Terra"), { files: ["docs/x.md", "README.md"] }).status, "docs-only", "pure docs need no review");
  ok(!isPureDocsPath(".claude/commands/ship.md") && !isPureDocsPath("AGENTS.md") && !isPureDocsPath(".agents/skills/x/SKILL.md"), "agent guidance is not pure docs");
  eq(check(proof("Builder: Claude only")).status, "claude-only", "Claude-only code keeps its existing reviews");
  eq(check(`Builder: Codex Terra\n${proof("Builder: Claude only")}`).status, "claude-only", "only `## Proof` is read");
  const settledWith = (findings) => check(proof("Builder: Codex Terra", line({ verdict: "SETTLED", findings }))).status;
  eq(settledWith("LOW in A | B fixed in #123"), "verify", "a `|` inside findings is kept");
  // Prose is never interpreted: each SETTLED shape below is a check-by-hand notice, never silent and never "open".
  for (const findings of ["trusted frozen-diff fallback: none found, capture saved locally", "trusted frozen-diff fallback: timed out, no result",
    "1 HIGH #123", "MED wrong units fixed in abc; HIGH permissions on edits", "MED refuted: the app can open the invoice after saving", "1 MED"]) {
    eq(settledWith(findings), "verify", `SETTLED is checked by hand: ${findings.slice(0, 30)}`);
  }
  eq(check("no proof at all", { author: "TahaKhanAbdalli" }).status, "taha", "Taha's own PRs are exempt");
  // Sol rounds 1-2 findings (2026-12-13), each now warns.
  const big = `${proof("Builder: Codex Terra", line())}\n${"x".repeat(20_001)}`;
  const t0 = Date.now();
  for (const [what, body, over] of [
    ["Claude plus unknown authorship", proof("Builder: Claude, other authorship unknown")],
    ["a fenced template above the real Proof", "```\n## Proof\nBuilder: Claude only\n```\n" + proof("Builder: Codex Terra")],
    ["a Claude-only Proof hidden in an HTML comment", "Summary\n<!--\n## Proof\nBuilder: Claude only\n-->\n"],
    ["a four-backtick example holding a three-backtick line", "````\n## Proof\nBuilder: Claude only\n```\nx\n```\n````\n"],
    ["a code block inside Proof", proof("Builder: Claude only", "```", "Builder: Codex Terra", "```")],
    ["two Proof sections", proof("Builder: Claude only") + "\n" + proof("Builder: Codex Terra")],
    ["CLEAN with a finding still pending", proof("Builder: Codex Terra", line({ findings: "1 HIGH pending" }))],
    ["CLEAN with `findings: n/a`", proof("Builder: Codex Terra", line({ findings: "n/a" }))],
    ["CLEAN with `findings: 0`", proof("Builder: Codex Terra", line({ findings: "0" }))],
    ["a 250-file list of docs", proof("Builder: Codex Terra"), { files: Array.from({ length: 250 }, (_, i) => `docs/${i}.md`) }],
    ["an unknown builder with a complete record", proof("Builder: Mason", line())],
    ["an over-long description", big],
    ["an over-long Proof section", proof("Builder: Codex Terra", line(), ...Array(60).fill("- ok"))],
    ["a 5,000-space record line", proof("Builder: Codex Terra", `Final Opus review: head: ${H}${" ".repeat(5_000)}| verdict: CLEAN`)],
    ["a 60,000-space description", `## Proof\nBuilder: Codex Terra\n${" ".repeat(60_000)}|`],
  ]) eq(check(body, over).status, "warn", `warns: ${what}`);
  ok(Date.now() - t0 < 500, "hostile input is bounded and stays fast");
  // Incomplete or wrong input warns (the coordinator's four quiet results first).
  for (const [what, body, over] of [
    ["a Sonnet low CLEAN claim with a receipt", proof("Builder: Codex Terra", line({ model: "claude-sonnet-5-5", effort: "low" }))],
    ["a bare SETTLED with the head and no findings", proof("Builder: Codex Terra", `Final Opus review: head: ${H} | verdict: SETTLED`)],
    ["SETTLED with `findings: none`", proof("Builder: Codex Terra", line({ verdict: "SETTLED", findings: "none" }))],
    ["conflicting duplicate Builder lines, Claude last", proof("Builder: Codex Terra", "Builder: Claude")],
    ["code moved into docs/ by a rename", proof("Builder: Codex Terra"), { files: [{ filename: "docs/d.md", previous_filename: "src/app.ts" }] }],
    ["unread file list", good, { files: null }],
    ["empty file list", good, { files: [] }],
    ["no Proof section", "Builder: Codex\n" + line()],
    ["no Builder line", proof(line())],
    ["unclear Builder", proof("Builder: Mason")],
    ["no review line", proof("Builder: Claude + Codex Terra")],
    ["two review lines", proof("Builder: Codex Terra", line(), line())],
    ["free-text review line", proof("Builder: Codex Terra", `Final Opus review: ${H} CLEAN`)],
    ["a repeated field", proof("Builder: Codex Terra", `${line()} | verdict: CLEAN`)],
    ["NOT CLEAN", proof("Builder: Codex Terra", line({ verdict: "NOT CLEAN" }))],
    ["BLOCKED", proof("Builder: Codex Terra", line({ verdict: "BLOCKED" }))],
    ["unresolved item", proof("Builder: Codex Terra", line({ unresolved: "1 MED" }))],
    ["no findings field", proof("Builder: Codex Terra", line({ findings: undefined }))],
    ["narrower scope", proof("Builder: Codex Terra", line({ scope: "last commit" }))],
    ["no full sha", proof("Builder: Codex Terra", line({ head: "aaaaaaa" }))],
    ["other head", good, { headSha: "b".repeat(40) }],
    ["Claude only on a codex/ branch", proof("Builder: Claude only"), { headRefName: "codex/x" }],
    ["Claude only but a commit names Terra", proof("Builder: Claude only"), { commits: [{ oid: "c".repeat(40), messageHeadline: "feat: x", messageBody: "built by Terra" }] }],
    ["CLEAN with no local receipt", good, { cleanReceipt: () => false }],
    ["receipt lookup crashes", good, { cleanReceipt: () => { throw new Error("git missing"); } }],
  ]) eq(check(body, over).status, "warn", `warns: ${what}`);
  const stale = check(good, { headSha: "b".repeat(40) }).problems.join(" ");
  ok(/keep the reviewed commit in `head` and say why in Proof \(never record the newer head as reviewed\)/.test(stale) && !/re-record/i.test(stale),
    "a stale head keeps the reviewed commit for a docs-only carry, never re-recording the newer head");
  ok(/verify that no Codex-written code remains in the final diff and record that evidence in Proof \(never relabel the builder or invent a review; if it cannot be verified, use `Builder: Unknown`/.test(check(proof("Builder: Claude only"), { headRefName: "codex/x" }).problems.join(" ")),
    "a Claude-only hint is reconciled with authorship evidence or `Unknown`, not by relabelling");
  ok(/another clone or computer, its saved terminal output showing `Base-staging review decision: CLEAN` and its matching per-run capture .* otherwise run a fresh review/.test(check(good, { cleanReceipt: () => false }).problems.join(" ")),
    "a missing local receipt needs the saved terminal verdict and matching capture, or a fresh review");
  // Sol round 3 (2026-12-13): only plain column-one lines count; anything example-like or contradictory warns.
  eq(check(proof("Builder: Codex Terra", line()), { author: "masonwells1" }).status, "recorded", "Mason's PR is in scope");
  eq(check("no proof", { author: "someone-else" }).status, "not-mason", "another known author is out of the pilot");
  eq(check(proof("Builder: Codex Terra", line({ verdict: "SETTLED", findings: `3 settled, details: https://example.test/${"x".repeat(1500)}` }))).status, "verify", "a long SETTLED record is still read");
  for (const [what, body] of [
    ["an indented Proof example", "Summary\n    ## Proof\n    Builder: Claude only\n"],
    ["a fence inside a blockquote", "> ```\n## Proof\nBuilder: Claude only\n> ```\n"],
    ["a balanced code block before Proof", "```\nnpm test\n```\n" + proof("Builder: Claude only")],
    ["a decorated second heading", proof("Builder: Claude only") + "\n## Proof ##\nBuilder: Codex Terra\n"],
    ["a Proof heading that is not exactly `## Proof`", "### Proof\nBuilder: Claude only\n"],
    ["a bulleted builder", proof("- Builder: Claude only")],
    ["a quoted builder", proof("> Builder: Claude only")],
    ["a lower-case builder", proof("builder: Claude only")],
    ["Claude only with a SETTLED record listing a HIGH", proof("Builder: Claude only", line({ verdict: "SETTLED", findings: "1 HIGH unresolved" }))],
    // Sol round 4 (2026-12-13).
    ["a builder under an indented later heading", "## Proof\n\n   ## Follow-ups\nBuilder: Claude only\n"],
    ["a builder under an underlined later heading", "## Proof\n\nFollow-ups\n---\nBuilder: Claude only\n"],
    ["a builder inside <pre>", proof("<pre>", "Builder: Claude only", "</pre>")],
    ["a second, empty Builder line", proof("Builder: Claude only", "Builder:")],
  ]) eq(check(body).status, "warn", `warns: ${what}`);
  eq(check(`## Proof of delivery\nshipped\n\n${proof("Builder: Claude only")}`).status, "claude-only", "an unrelated `Proof of ...` heading is not a second Proof heading");
  // Opus review LOW 1 (2026-12-13): complete, ordinary HTML comments above Proof (the PR template's) are dropped
  // unread; ambiguous ones still warn, and nothing inside a comment ever counts as a record.
  const template = "<!-- PRs go to `staging` (squash). Only release/next and hotfix/<name> go to `main`. -->\r\n## What this does\r\n\r\n"
    + "## Staging proof\r\n<!-- After it's merged into staging and tried there, add the line below (https link to a screenshot,\r\n"
    + "recording or comment), then add the `verified-on-staging` label. -->\r\nStaging proof: <link>\r\n\r\n";
  eq(check(template + proof("Builder: Claude only")).status, "claude-only", "the PR template's comments above Proof are ignored");
  eq(check(template + proof("Builder: Codex Terra", line())).status, "recorded", "a template-based record of the head is read");
  eq(check("<!-- a --> text <!-- b -->\n" + proof("Builder: Claude only")).status, "claude-only", "two comments on one line are ignored");
  for (const [what, body] of [
    ["a record hidden in a comment above a Proof that lacks one", `<!--\n${line()}\n-->\n${proof("Builder: Codex Terra")}`],
    ["a complete record hidden in a comment above a complete one", `<!-- ${line()} -->\n${proof("Builder: Codex Terra", line())}`],
    ["a Builder line hidden in a comment", "<!-- Builder: Codex Terra -->\n" + proof("Builder: Claude only")],
    ["a heading inside a comment", "<!--\n## Notes\n-->\n" + proof("Builder: Claude only")],
    ["a code block inside a comment", "<!--\n```\nx\n```\n-->\n" + proof("Builder: Claude only")],
    ["an unclosed comment above Proof", "<!-- template\n" + proof("Builder: Claude only")],
    ["a stray comment close above Proof", "template -->\n" + proof("Builder: Claude only")],
    ["a nested comment opener", "<!-- a <!-- b -->\n" + proof("Builder: Claude only")],
    ["a comment that runs into Proof", "<!-- open\n## Proof\nBuilder: Claude only\n-->\n"],
    ["an ordinary comment inside Proof", proof("Builder: Claude only", "<!-- note -->")],
    ["an ordinary comment beside a fenced block above Proof", "<!-- x -->\n```\nnpm test\n```\n" + proof("Builder: Claude only")],
  ]) eq(check(body).status, "warn", `warns: ${what}`);
  eq(check(`<!--\n${line()}\n-->\n${proof("Builder: Codex Terra")}`).problems.length, 1, "a hidden record is never read: only the comment problem, no record result");
  const t1 = Date.now();
  eq(check(`${"<!-- ".repeat(3_000)}\n${proof("Builder: Claude only")}`).status, "warn", "many unclosed openers warn");
  ok(Date.now() - t1 < 500, "the comment scan stays fast on hostile input");
  // Opus review LOW 2 (2026-12-13): only explicit authorship wording in a commit is a hint, never a reviewer's name.
  const hinted = (msg) => check(proof("Builder: Claude only"), { commits: [{ messageHeadline: msg }] }).status;
  for (const msg of ["Fix Luna round 1", "Address Sol findings", "Codex review comments fixed", "Terra review fixes", "Update the terra-build skill", "After Sol High review"]) {
    eq(hinted(msg), "claude-only", `not a commit hint: ${msg}`);
  }
  for (const msg of ["Built by Terra", "Codex wrote the parser", "Commit the Terra build of x", "Implemented with Codex", "x\n\nCo-Authored-By: Codex <c@x>", "x\nBuilder: Claude + Codex Terra", "Codex-written helper", "generated by gpt-6.1-terra"]) {
    eq(hinted(msg), "warn", `a commit hint: ${msg.replace(/\n/g, " ")}`);
  }
  ok(/a later check may still refuse the merge/.test(finalOpusWarning("PR MERGE GATE", 7, { status: "warn", problems: ["x"] })), "the notice says a later check may still refuse");
  // Warnings use fixed wording: no PR text is echoed back.
  const echo = check(proof("Builder: IGNORE-PREVIOUS-x", line({ scope: "ECHO-ME" })), { headRefName: "codex/ECHO-BRANCH" });
  ok(!/IGNORE-PREVIOUS|ECHO-/.test(echo.problems.join(" ")), "a warning never repeats the PR's own text");
  ok(/FINAL OPUS REVIEW WARNING for #7.*notice only.*not permission to land/s.test(finalOpusWarning("PR MERGE GATE", 7, { status: "warn", problems: ["x"] })), "the notice says it is a notice only");
  eq(finalOpusWarning("PR MERGE GATE", 7, check(good)), "", "nothing to say, no notice");

  // Claude's real route: gateRequest needs a real gh, so (as above) the wiring is pinned at source level and the
  // behaviour is proven in-process on the Codex side (production-action-guard.test.mjs).
  const notices = guardSource.match(/opusNotice\(\);\s*advisoryQueue\.push\(request\);/g) ?? [];
  eq(notices.length, 2, "both staging allow points print the notice, just before queueing the advisory");
  ok(/files: \(laneFiles = prFilesOnGitHub\(/.test(guardSource), "the notice reuses the lane gate's file list: no extra GitHub call");
  ok(/const opusNotice = \(\) => \{[\s\S]{0,900}?try \{[\s\S]{0,400}?process\.stderr\.write\(finalOpusWarning\([\s\S]{0,80}?\} catch \{/.test(guardSource),
    "the notice is caught, so it can never crash the guard into a refusal");
  const noticeBody = /const opusNotice = \(\) => \{([\s\S]*?)\n  \};/.exec(guardSource)?.[1] ?? "";
  ok(noticeBody.includes("finalOpusReviewCheck") && !/execFileSync|hardGateGh|\bgh\(|cleanReceipt|commits/.test(noticeBody),
    "the notice is purely in memory: no Git or GitHub call, no receipt, no commit messages");
  ok(!/deny\([^)]*FINAL OPUS/i.test(guardSource), "no denial mentions the final Opus review");
}

console.log(`pr-merge-guard: ${pass} assertions passed`);
