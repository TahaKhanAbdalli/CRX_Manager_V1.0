#!/usr/bin/env node
// Self-test for pr-readiness's pure helpers with fixture PR views.
// Run: node scripts/pr-readiness.test.mjs
import assert from "node:assert/strict";
import { badCheckLinks, checkCounts, codexReviewedHead, formatBlock, headRuns, mainCiLine, openThreads, ownerHoldLine, rerunLine, solListLine, tahaApprovalLine, teammateLines } from "./pr-readiness.mjs";

const HEAD = "282ae54fa945a6a5f9a7030c7f643cf784ec69a8";
const OLD = "ad4718cbd6d8d8833aeb486a55ade591ab8b8169";
const stateComment = (sha) => ({ author: { login: "chatgpt-codex-connector" },
  body: `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${sha}","has_any_findings":false,"status":"completed"}} -->` });
const review = (sha, login = "chatgpt-codex-connector") => ({ author: { login }, commit: { oid: sha }, state: "COMMENTED" });

// The state comment on the head counts; one on an older commit does not.
assert.equal(codexReviewedHead({ headRefOid: HEAD, comments: [stateComment(HEAD)] }), true);
assert.equal(codexReviewedHead({ headRefOid: HEAD, comments: [stateComment(OLD)] }), false);
// A formal review on the exact head counts with no matching comment (the gap this script fixes).
assert.equal(codexReviewedHead({ headRefOid: HEAD, comments: [stateComment(OLD)], reviews: [review(HEAD)] }), true);
assert.equal(codexReviewedHead({ headRefOid: HEAD, reviews: [review(OLD)] }), false);
assert.equal(codexReviewedHead({ headRefOid: HEAD, reviews: [review(HEAD, "taha")] }), false);
assert.equal(codexReviewedHead({ headRefOid: HEAD, reviews: [{ ...review(HEAD), state: "PENDING" }] }), false);
// An unknown head never matches an unknown review commit.
assert.equal(codexReviewedHead({ headRefOid: "", reviews: [{ author: { login: "chatgpt-codex-connector" }, commit: { oid: "" } }] }), false);

const counts = checkCounts([
  { __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS" },
  { __typename: "CheckRun", name: "skip", status: "COMPLETED", conclusion: "SKIPPED" },
  { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "FAILURE" },
  { __typename: "CheckRun", name: "e2e", status: "IN_PROGRESS", conclusion: "" },
  { __typename: "StatusContext", context: "Vercel", state: "PENDING" },
  { __typename: "StatusContext", context: "CodeRabbit", state: "ERROR" },
]);
assert.deepEqual(counts, { total: 6, pending: 2, bad: ["lint", "CodeRabbit"], cancelledPassed: [] });

// A cancelled run does not count as bad when the same check passed on the head; alone, it does.
const run = (name, conclusion, workflowName = "CI", startedAt = conclusion === "CANCELLED" ? "2026-12-01T10:00:00Z" : "2026-12-01T11:00:00Z") =>
  ({ __typename: "CheckRun", name, workflowName, startedAt, status: "COMPLETED", conclusion });
assert.deepEqual(checkCounts([run("build", "CANCELLED"), run("build", "SUCCESS")]), { total: 2, pending: 0, bad: [], cancelledPassed: ["build"] });
assert.deepEqual(checkCounts([run("build", "CANCELLED"), run("lint", "SUCCESS")]), { total: 2, pending: 0, bad: ["build"], cancelledPassed: [] });
assert.deepEqual(checkCounts([run("build", "FAILURE"), run("build", "SUCCESS")]), { total: 2, pending: 0, bad: ["build"], cancelledPassed: [] });
// A cancel newer than the pass, or without a start time, still counts (Terra r2 HIGH).
assert.deepEqual(checkCounts([run("build", "SUCCESS", "CI", "2026-12-01T10:00:00Z"), run("build", "CANCELLED", "CI", "2026-12-01T11:00:00Z")]), { total: 2, pending: 0, bad: ["build"], cancelledPassed: [] });
assert.deepEqual(checkCounts([run("build", "CANCELLED", "CI", null), run("build", "SUCCESS")]), { total: 2, pending: 0, bad: ["build"], cancelledPassed: [] });
// Same check name in another workflow does not excuse it (Terra r1 MED).
assert.deepEqual(checkCounts([run("build", "CANCELLED", "B"), run("build", "SUCCESS", "A")]), { total: 2, pending: 0, bad: ["build"], cancelledPassed: [] });

// The cancelled-then-passed check stays visible in the block.
assert.match(formatBlock(7, { title: "t", statusCheckRollup: [run("build", "CANCELLED"), run("build", "SUCCESS")] }, { nodes: [] }, "NO SOL NEEDED: x", null),
  /checks: 2 total, 0 pending, 0 bad; 1 cancelled, passed later \(build\)/);

// A cancel newer than a pass (#3029 run 47197982003) still counts bad, but the block names the re-run.
const url = (id) => `https://github.com/croprxsolutions/CRX_Manager_V1.0/actions/runs/${id}/job/1`;
const lateCancel = [{ ...run("build", "SUCCESS", "CI", "2026-12-01T10:00:00Z"), detailsUrl: url(111) },
  { ...run("build", "CANCELLED", "CI", "2026-12-01T11:00:00Z"), detailsUrl: url(222) },
  { ...run("lint", "SUCCESS", "CI", "2026-12-01T10:00:00Z"), detailsUrl: url(111) },
  { ...run("lint", "CANCELLED", "CI", "2026-12-01T11:00:00Z"), detailsUrl: url(222) }];
assert.equal(checkCounts(lateCancel).bad.length, 2);
assert.match(formatBlock(7, { title: "t", statusCheckRollup: lateCancel }, { nodes: [] }, "NO SOL NEEDED: x", null),
  /checks: 4 total, 0 pending, 2 bad \(build; lint\)\n {2}cancelled after an earlier pass \(not a failure; re-run to clear\): gh run rerun 222 -R croprxsolutions\/CRX_Manager_V1\.0;\n/);
// A cancel with no pass anywhere, a real failure, or one already excused gets no re-run hint.
for (const rollup of [[{ ...run("build", "CANCELLED"), detailsUrl: url(222) }],
  [{ ...run("build", "FAILURE"), detailsUrl: url(222) }, run("build", "SUCCESS")],
  [{ ...run("build", "CANCELLED"), detailsUrl: url(222) }, run("build", "SUCCESS")],
  // Terra r1: a failure between the pass and the cancel; unknown or equal start times.
  [run("build", "SUCCESS", "CI", "2026-12-01T10:00:00Z"), run("build", "FAILURE", "CI", "2026-12-01T11:00:00Z"),
    { ...run("build", "CANCELLED", "CI", "2026-12-01T12:00:00Z"), detailsUrl: url(222) }],
  [run("build", "SUCCESS", "CI", null), { ...run("build", "CANCELLED", "CI", null), detailsUrl: url(222) }],
  [run("build", "SUCCESS", "CI", "2026-12-01T10:00:00Z"), { ...run("build", "CANCELLED", "CI", "2026-12-01T10:00:00Z"), detailsUrl: url(222) }]]) {
  assert.doesNotMatch(formatBlock(7, { title: "t", statusCheckRollup: rollup }, { nodes: [] }, "NO SOL NEEDED: x", null), /re-run to clear/);
}
// #3303 shape (2026-12-07): `gh pr ready` cancelled run 47964773086; its bind jobs FAILED because their
// prerequisites were cancelled, and run 47964913937 on the same head passed the same checks.
const OLD_RUN = "47964773086";
const NEW_RUN = "47964913937";
const job = (name, conclusion, runId, startedAt) => ({ ...run(name, conclusion, "CI -- Lint, Type Check, Test, Build", startedAt),
  detailsUrl: `https://github.com/croprxsolutions/CRX_Manager_V1.0/actions/runs/${runId}/job/1` });
const bindNames = ["Classify CI scope", "SQL Migration Validation", "Lint, Type Check, Test, Build", "E2E Smoke Tests"];
const pr3303 = [...bindNames.map((n) => job(n, "FAILURE", OLD_RUN, "2026-12-08T01:44:00Z")),
  // The newer run SKIPPED E2E Smoke Tests (live rows); readiness reads a skip as fine.
  ...bindNames.map((n) => job(n, n === "E2E Smoke Tests" ? "SKIPPED" : "SUCCESS", NEW_RUN, "2026-12-08T01:45:45Z"))];
const runs3303 = { [OLD_RUN]: { conclusion: "cancelled", created_at: "2026-12-08T01:42:14Z", run_started_at: "2026-12-08T01:42:14Z", workflow_id: 9 },
  [NEW_RUN]: { conclusion: "success", created_at: "2026-12-08T01:43:13Z", run_started_at: "2026-12-08T01:43:13Z", workflow_id: 9 } };
assert.deepEqual(checkCounts(pr3303, runs3303), { total: 8, pending: 0, bad: [], cancelledPassed: bindNames });
assert.match(formatBlock(3303, { title: "t", statusCheckRollup: pr3303 }, { nodes: [] }, "NO SOL NEEDED: x", null, runs3303),
  /checks: 8 total, 0 pending, 0 bad; 4 cancelled, passed later \(Classify CI scope; SQL Migration Validation; Lint, Type Check, Test, Build; E2E Smoke Tests\)/);
assert.equal(badCheckLinks(pr3303, runs3303), null);
// Still bad: run not cancelled; run conclusion unknown; no newer pass; the pass is in an OLDER run;
// pass in another workflow; and the same rows with no run data at all.
const noRuns = pr3303.filter((c) => c.conclusion === "FAILURE");
for (const [rollup, runs] of [
  [pr3303, { ...runs3303, [OLD_RUN]: { ...runs3303[OLD_RUN], conclusion: "failure" } }],
  [pr3303, { [NEW_RUN]: runs3303[NEW_RUN] }],
  [noRuns, runs3303],
  [pr3303, { [OLD_RUN]: { ...runs3303[OLD_RUN], created_at: "2026-12-08T02:00:00Z", run_started_at: "2026-12-08T02:00:00Z" }, [NEW_RUN]: runs3303[NEW_RUN] }],
  // Terra r1 HIGH: the old run was RE-RUN after the pass (created_at unchanged, run_started_at moved) and failed again.
  [pr3303, { ...runs3303, [OLD_RUN]: { ...runs3303[OLD_RUN], run_started_at: "2026-12-08T04:47:00Z" } }],
  [pr3303, { ...runs3303, [OLD_RUN]: { ...runs3303[OLD_RUN], run_started_at: undefined } }],
  // Terra r1 MED: a different workflow file that shares the display name.
  [pr3303, { ...runs3303, [NEW_RUN]: { ...runs3303[NEW_RUN], workflow_id: 10 } }],
  [[...noRuns, ...bindNames.map((n) => ({ ...job(n, "SUCCESS", NEW_RUN), workflowName: "Other" }))], runs3303],
  [pr3303, {}],
  // The newer run was itself cancelled, failed (Terra r2: its skip proves nothing), or is unfinished.
  [pr3303, { ...runs3303, [NEW_RUN]: { ...runs3303[NEW_RUN], conclusion: "cancelled" } }],
  [pr3303, { ...runs3303, [NEW_RUN]: { ...runs3303[NEW_RUN], conclusion: "failure" } }],
  [pr3303, { ...runs3303, [NEW_RUN]: { ...runs3303[NEW_RUN], conclusion: null } }],
]) assert.deepEqual(checkCounts(rollup, runs).bad, bindNames);
// Without run data, a CANCELLED check is still excused only by a later SUCCESS, not a skip.
assert.deepEqual(checkCounts([run("build", "CANCELLED"), run("build", "SKIPPED")]).bad, ["build"]);
// #3310 (#3242 shape): a CANCELLED check whose newer, successful run of the same workflow SKIPPED it.
const cancelE2e = [job("E2E Smoke Tests", "CANCELLED", OLD_RUN, "2026-12-08T01:44:00Z"), job("E2E Smoke Tests", "SKIPPED", NEW_RUN, "2026-12-08T01:53:10Z")];
assert.deepEqual(checkCounts(cancelE2e, runs3303), { total: 2, pending: 0, bad: [], cancelledPassed: ["E2E Smoke Tests"] });
// It holds on a cancelled check's own run too, which need not have ended cancelled; the same guards apply.
for (const runs of [
  {},
  { ...runs3303, [NEW_RUN]: { ...runs3303[NEW_RUN], conclusion: "failure" } },
  { ...runs3303, [NEW_RUN]: { ...runs3303[NEW_RUN], workflow_id: 10 } },
  { ...runs3303, [OLD_RUN]: { ...runs3303[OLD_RUN], run_started_at: "2026-12-08T04:47:00Z" } },
]) assert.deepEqual(checkCounts(cancelE2e, runs).bad, ["E2E Smoke Tests"]);
// A cancelled run's TIMED_OUT or CANCELLED-run StatusContext failure is not excused this way.
assert.deepEqual(checkCounts([job("x", "TIMED_OUT", OLD_RUN), job("x", "SUCCESS", NEW_RUN)], runs3303).bad, ["x"]);
// headRuns reads the API only when a failure has a same-named pass, and keeps only this head's runs.
const SHA = "ef95fe568100706e051c2c9125cb16aba826a5bb";
let calls = 0;
// The real call pages with --paginate and --jq, printing one run per line.
let args = null;
const fakeGh = (a) => { calls++; args = a; return [
  { id: 47964773086, head_sha: SHA, conclusion: "cancelled", created_at: "c1", run_started_at: "s1", workflow_id: 9 }, { id: 1, head_sha: "f".repeat(40), conclusion: "success", created_at: "c2" }]
  .map((r) => JSON.stringify(r)).join("\r\n") + "\n"; };
assert.deepEqual(headRuns({ headRefOid: SHA, statusCheckRollup: pr3303 }, fakeGh), { [OLD_RUN]: { conclusion: "cancelled", created_at: "c1", run_started_at: "s1", workflow_id: 9 } });
assert.equal(calls, 1);
assert.ok(args.includes("--paginate"));
assert.deepEqual(headRuns({ headRefOid: SHA, statusCheckRollup: noRuns }, fakeGh), {});
assert.equal(calls, 1);
// A cancelled check with a same-named skip also reads the runs (#3310).
assert.deepEqual(Object.keys(headRuns({ headRefOid: SHA, statusCheckRollup: cancelE2e }, fakeGh)), [OLD_RUN]);
assert.equal(calls, 2);
assert.deepEqual(headRuns({ headRefOid: SHA, statusCheckRollup: pr3303 }, () => { throw new Error("offline"); }), {});

// The re-run targets the repository in the run's own URL (Terra r1).
assert.match(rerunLine([run("build", "SUCCESS", "CI", "2026-12-01T10:00:00Z"),
  { ...run("build", "CANCELLED", "CI", "2026-12-01T11:00:00Z"), detailsUrl: "https://github.com/other/repo/actions/runs/333/job/1" }]),
/gh run rerun 333 -R other\/repo;/);
// A missing run id still says what to do.
assert.match(formatBlock(7, { title: "t", statusCheckRollup: [run("build", "SUCCESS", "CI", "2026-12-01T10:00:00Z"), run("build", "CANCELLED", "CI", "2026-12-01T11:00:00Z")] }, { nodes: [] }, "NO SOL NEEDED: x", null),
  /re-run to clear\): \(a run id is unknown/);

// The Sol line names the list, never "SOL NEEDED".
assert.equal(solListLine("SOL NEEDED: PR #7 at abc: touches x"), "SOL LIST: yes: PR #7 at abc: touches x");
assert.equal(solListLine("NO SOL NEEDED: PR #7 at abc: none"), "SOL LIST: no: PR #7 at abc: none");
assert.match(formatBlock(7, { title: "t", statusCheckRollup: [] }, { nodes: [] }, "SOL NEEDED: x", null), /\n  SOL LIST: yes: x$/);

// TAHA LANE: the merge gate's check (#2842 read READY but the gate refused, 2026-12-01).
const { findSolProof, solProofLine, tahaLaneLine } = await import("./pr-readiness.mjs");
const yes = () => true, no = () => false;
const migration = { filename: "supabase/migrations/20270413190000_x.sql", sql: "update invoices set note = 'x';" };
assert.equal(tahaLaneLine(7, { files: [{ filename: "docs/a.md" }], tahaApproved: yes }), "  TAHA LANE: no");
assert.match(tahaLaneLine(7, { files: [migration], tahaApproved: no }), /^  TAHA LANE: needs Taha's GitHub Approve - NOT READY: it changes Taha's areas \(supabase\/migrations\/20270413190000_x\.sql\).*--add-reviewer TahaKhanAbdalli/);
assert.match(tahaLaneLine(7, { files: [{ filename: "src/pages/Quotes.tsx" }], tahaApproved: no }), /NOT READY/);
assert.equal(tahaLaneLine(7, { files: [migration], tahaApproved: yes }), "  TAHA LANE: Taha APPROVED this head");
// Unreadable SQL: his Approve is not enough; the line names Mason's override code, not a review request (Terra r1 MED).
// Unreadable files or the block's own files: no override either, a hand merge (Mason, 2026-12-08).
for (const [files, expected] of [
  [null, /^  TAHA LANE: no agent merge and no override.* - NOT READY: /],
  [[{ ...migration, sql: null }], /^  TAHA LANE: needs Mason's `taha override` code .* - NOT READY: /],
  [[{ filename: ".claude/hooks/pr-merge-guard.mjs" }], /^  TAHA LANE: no agent merge and no override.* - NOT READY: /],
]) {
  const line = tahaLaneLine(7, { files, tahaApproved: yes });
  assert.match(line, expected);
  assert.doesNotMatch(line, /add-reviewer/);
}

// Sol proof: printed only for a Sol-list PR; a found proof never reads as missing.
assert.equal(solProofLine("NO SOL NEEDED: x", null), null);
assert.equal(solProofLine("SOL NEEDED: x", { head_sha: HEAD }), "  Sol proof: found (Sol reviewed 282ae54fa945)");
assert.match(solProofLine("SOL NEEDED: x", null), /^  Sol proof: NONE on this computer - NOT READY/);
assert.match(solProofLine("SOL NEEDED: x", null, { headRefName: "release/next", baseRefName: "main" }), /not needed on the release head/);
assert.match(solProofLine("SOL NEEDED: x", null, { headRefName: "hotfix/a", baseRefName: "main" }), /NOT READY/);
// No readable proof folder finds nothing (a real proof is proven by running it on a PR).
assert.equal(findSolProof({ view: { headRefOid: HEAD, baseRefOid: OLD, baseRefName: "staging" }, dirs: ["C:/no/such/dir"], gh: () => { throw new Error("no gh"); } }), null);

const thread = (isResolved, isOutdated, login, path) => ({ isResolved, isOutdated, comments: { nodes: [{ author: { login }, path }] } });
assert.deepEqual(openThreads({ nodes: [
  thread(false, false, "chatgpt-codex-connector", "src/a.ts"),
  thread(true, false, "coderabbitai", "src/b.ts"),
  thread(false, true, "taha", "src/c.ts"),
] }), ["chatgpt-codex-connector src/a.ts"]);

// Teammate comments: shown early, never a silent 0 when the read failed or was cut off.
const URL1 = "https://github.com/croprxsolutions/CRX_Manager_V1.0/pull/1650#issuecomment-6728662906";
assert.equal(teammateLines(7, { comments: [], truncated: false }), "  unanswered teammate comments: 0");
const one = teammateLines(7, { comments: [{ login: "tahakhanabdalli", url: URL1 }], truncated: false });
assert.match(one, /: 1 - NOT READY: /);
assert.match(one, /\n    - @tahakhanabdalli https:\/\/github\.com\/.*#issuecomment-6728662906$/);
assert.match(teammateLines(7, null), /: UNREADABLE - NOT READY: .*gh pr view 7 --comments/);
const cut = teammateLines(7, { comments: [], truncated: true });
assert.match(cut, /: 0 seen, list TRUNCATED - NOT READY/);
assert.doesNotMatch(cut, /^  unanswered teammate comments: 0$/);
// The line sits right after the head line, before checks and threads.
const block = formatBlock(7, { title: "t", statusCheckRollup: [] }, { nodes: [] }, "NO SOL NEEDED: x", null).split("\n");
assert.match(block[2], /^  unanswered teammate comments: UNREADABLE/);
assert.doesNotMatch(block.join("\n"), /READY: yes/);

// ready-for-taha: only Taha's latest decisive review on the exact head counts.
const labelled = { headRefOid: HEAD, labels: [{ name: "ready-for-taha" }] };
const taha = (state, sha = HEAD) => ({ author: { login: "TahaKhanAbdalli" }, commit: { oid: sha }, state });
assert.equal(tahaApprovalLine(7, { headRefOid: HEAD, reviews: [taha("APPROVED")] }), null);
assert.match(tahaApprovalLine(7, labelled), /waiting on Taha - NOT READY: .*282ae54fa945/);
assert.match(tahaApprovalLine(7, { ...labelled, reviews: [taha("APPROVED", OLD)] }), /NOT READY/);
assert.match(tahaApprovalLine(7, { ...labelled, reviews: [{ ...taha("APPROVED"), author: { login: "mason" } }] }), /NOT READY/);
assert.match(tahaApprovalLine(7, { ...labelled, reviews: [taha("APPROVED"), taha("CHANGES_REQUESTED")] }), /NOT READY/);
assert.equal(tahaApprovalLine(7, { ...labelled, reviews: [taha("APPROVED"), taha("COMMENTED")] }), "  ready-for-taha: Taha APPROVED the head");
assert.equal(formatBlock(7, { ...labelled, title: "t", statusCheckRollup: [] }, { nodes: [] }, "NO SOL NEEDED: x", null).split("\n")[3].startsWith("  ready-for-taha: waiting"), true);

// [HOLD FOR MASON] in the title is never ready; no title is unreadable, so also not ready.
assert.match(ownerHoldLine({ title: "feat: x [hold for mason]" }), /^  owner hold: NOT READY - .*HOLD FOR MASON/);
assert.match(ownerHoldLine({}), /NOT READY/);
assert.equal(ownerHoldLine({ title: "feat: x" }), null);
assert.match(formatBlock(7, { title: "x [HOLD FOR MASON]", statusCheckRollup: [] }, { nodes: [] }, "NO SOL NEEDED: x", null), /\n {2}owner hold: NOT READY/);

// Main CI suite: a head with only Vercel's checks (GitHub dropped the PR event, #2881 on 2026-12-02) is NOT READY.
const vercelOnly = [
  { __typename: "StatusContext", context: "Vercel Preview Comments", state: "SUCCESS" },
  { __typename: "CheckRun", name: "Vercel – crx-manager-v1-0", status: "COMPLETED", conclusion: "SUCCESS" },
];
assert.match(mainCiLine(7, vercelOnly), /^  main CI run on head: NO - NOT READY: .*gh pr close 7 && gh pr reopen 7/);
assert.match(mainCiLine(7, []), /NOT READY/);
// Another workflow's job with the same name does not count.
assert.match(mainCiLine(7, [{ __typename: "CheckRun", workflowName: "Other", name: "Lint, Type Check, Test, Build", status: "COMPLETED", conclusion: "SUCCESS" }]), /NOT READY/);
const withCi = [...vercelOnly, { __typename: "CheckRun", workflowName: "CI -- Lint, Type Check, Test, Build", name: "Lint, Type Check, Test, Build", status: "COMPLETED", conclusion: "SUCCESS" }];
assert.equal(mainCiLine(7, withCi), "  main CI run on head: yes");
const ciBlock = formatBlock(7, { title: "t", statusCheckRollup: vercelOnly }, { nodes: [] }, "NO SOL NEEDED: x", null);
assert.match(ciBlock, /\n  checks: 2 total, 0 pending, 0 bad\n  main CI run on head: NO - NOT READY/);
// Bad checks get their run link (links only, never log text); passing ones do not.
const failRun = { __typename: "CheckRun", workflowName: "CI", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/o/r/actions/runs/9/job/1" };
const failStatus = { __typename: "StatusContext", context: "Vercel", state: "FAILURE", targetUrl: "https://vercel.com/x" };
const okRun = { __typename: "CheckRun", workflowName: "CI", name: "lint", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://github.com/o/r/actions/runs/8" };
assert.equal(badCheckLinks([okRun]), null);
assert.equal(badCheckLinks([failRun, failStatus, okRun]),
  "  bad check links:\n    - test: https://github.com/o/r/actions/runs/9/job/1\n    - Vercel: https://vercel.com/x");
assert.match(formatBlock(7, { title: "t", statusCheckRollup: [failRun] }, { nodes: [] }, "NO SOL NEEDED: x", null),
  /1 bad \(test\)\n  bad check links:\n    - test: https:\/\/github\.com/);
// Final Opus review line (ship.md › Final Opus review): shared logic, a warning, never a READY signal.
{
  const { finalOpusLine } = await import("./pr-readiness.mjs");
  const H = "d".repeat(40);
  const rec = `Final Opus review: head: ${H} | model: claude-opus-5-5 | effort: high | scope: whole PR diff vs origin/staging | verdict: CLEAN | findings: none | unresolved: none`;
  const view = (proof, over = {}) => ({ body: `## Proof\n${proof}\n`, headRefOid: H, headRefName: "ship/x", commits: [], ...over });
  const line = (proof, over = {}, files = ["src/x.ts"], cleanReceipt = () => true) => finalOpusLine({ view: view(proof, over), files, cleanReceipt });
  assert.equal(line(`Builder: Codex Terra\n${rec}`), "  final Opus review: recorded for this head (self-reported; not proof)");
  assert.equal(line("Builder: Claude only"), "  final Opus review: not needed (Builder says Claude only)");
  assert.equal(line("", { author: { login: "TahaKhanAbdalli" } }), "  final Opus review: not needed (Taha's own PR)");
  assert.match(line("Builder: Claude only", { commits: [{ oid: H, messageHeadline: "x", messageBody: "built by Terra" }] }), /WARNING - .*a commit message says a Codex model built or wrote code/, "readiness-only commit hint");
  // Opus review LOW 2 (2026-12-13): naming a reviewer in a commit is not authorship.
  assert.equal(line("Builder: Claude only", { commits: [{ oid: H, messageHeadline: "Fix Luna round 1 and Sol findings", messageBody: "Codex review comments addressed" }] }),
    "  final Opus review: not needed (Builder says Claude only)", "a reviewer name alone is not a commit hint");
  // Opus review LOW 6 (2026-12-13): the main back-merge is outside the pilot, so no misleading "no Builder line".
  assert.equal(line("", { headRefName: "main" }), "  final Opus review: not needed (back-merge from main)");
  // Opus review LOW 1 (2026-12-13): the PR template's ordinary comments above Proof no longer warn.
  assert.equal(finalOpusLine({ view: view(`Builder: Codex Terra\n${rec}`, { body: `<!-- PRs go to \`staging\` (squash). -->\n## What this does\n\n## Staging proof\n<!-- After it's merged,\nadd the line below. -->\nStaging proof: <link>\n\n## Proof\nBuilder: Codex Terra\n${rec}\n` }), files: ["src/x.ts"], cleanReceipt: () => true }),
    "  final Opus review: recorded for this head (self-reported; not proof)");
  assert.match(line(`Builder: Codex Terra\n${rec}\n\n## Proof\nBuilder: Claude only`), /WARNING - the description has more than one Proof heading/);
  assert.equal(line("", { author: { login: "someone-else" } }), "  final Opus review: not needed (not Mason's PR; the pilot covers his)");
  assert.equal(line("Builder: Codex Terra", {}, ["docs/a.md"]), "  final Opus review: not needed (docs only)");
  // The coordinator's four quiet results now warn through readiness too.
  assert.match(line(`Builder: Codex Terra\n${rec.replace("claude-opus-5-5", "claude-sonnet-5-5").replace("high", "low")}`), /WARNING - .*`model` is not `claude-opus-5-5`.*`effort` is not `high`/);
  assert.match(line(`Builder: Codex Terra\nFinal Opus review: head: ${H} | verdict: SETTLED`), /WARNING - .*no `findings` field/);
  assert.match(line(`Builder: Codex Terra\nBuilder: Claude\n${rec}`), /WARNING - `## Proof` has more than one `Builder:` line/);
  assert.match(line("Builder: Codex Terra", {}, [{ filename: "docs/d.md", previous_filename: "src/app.ts" }]), /WARNING - .*no column-one `Final Opus review:` line/);
  assert.match(line(`Builder: Codex Terra\n${rec}`, {}, null), /WARNING - the PR's file list was not read/);
  assert.match(line(`Builder: Codex Terra\n${rec}`, {}, ["src/x.ts"], () => false), /WARNING - no clean Opus receipt/);
  assert.match(line(`Builder: Codex Terra\n${rec.replace("CLEAN", "SETTLED").replace("findings: none", "findings: 1 LOW fixed")}`), /CHECK BY HAND - .*real output/, "SETTLED is a check-by-hand line, never recorded");
}

console.log("pr-readiness.test: all assertions passed");
