#!/usr/bin/env node
// Usage: npm run pr-readiness -- <pr-number> [<pr-number> ...]
// One read-only block per PR for the merge captain: merge state, checks, whether
// the Codex GitHub App reviewed the exact head, open review threads, and whether
// the PR is on the Sol list. It never pushes, comments or merges; the merge gates still
// decide (`.claude/commands/ship.md` Step 8). There is deliberately no overall
// READY line: this script does not check everything the gates do (Sol, 2026-11-08).
// Exit 0 means every PR was read, not that any is ready.
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { isGuardFile, isTahaGateWiring, prFilesOnGitHub, tahaApprovedOnGitHub, tahaLaneGate, tahaLaneProblem } from "../.claude/hooks/taha-lane-lib.mjs";
import { firstAcceptedProof, headContainsBaseOnGitHub, mergeBaseOnGitHub, proofSearchDirs, proofValidForMerge } from "../.claude/hooks/codex-push-lib.mjs";
import { ownerAcceptedForPr, trackedNamesIn, usesCarriedSkip } from "../.claude/hooks/sol-accept-lib.mjs";
import { solRiskOnGitHub } from "../.claude/hooks/sol-risk-lib.mjs";
import { fileURLToPath } from "node:url";
import { isCodexBotLogin } from "../.claude/hooks/codex-bot-review-lib.mjs";
import { readTeammateComments } from "../.claude/hooks/teammate-comments-lib.mjs";
import { ownerHoldProblem } from "../.claude/hooks/pr-owner-hold-lib.mjs";
import { TAHA_LOGIN } from "../.claude/hooks/migration-landing-gate-lib.mjs";
import { finalOpusReviewCheck } from "../.claude/hooks/final-opus-review-lib.mjs";
import { preStagingLine } from "./lib/pre-staging-review.mjs";
import { hasReviewReceipt, receiptDirFor } from "../.claude/hooks/review-receipt-lib.mjs";

const REPO = "croprxsolutions/CRX_Manager_V1.0";
const THREADS_QUERY = `query($n:Int!,$after:String){repository(owner:"croprxsolutions",name:"CRX_Manager_V1.0"){pullRequest(number:$n){
reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{isResolved isOutdated comments(first:1){nodes{author{login} path}}}}}}}`;

// The App leaves either a codex-review-state comment naming the head or a formal review on it.
export function codexReviewedHead(view) {
  const head = String(view.headRefOid || "").toLowerCase();
  if (!head) return false;
  const byComment = (view.comments || []).some((c) => isCodexBotLogin(c.author?.login)
    && new RegExp(`"commit_sha":"${head}"[^}]*"status":"completed"`).test(c.body || ""));
  const byReview = (view.reviews || []).some((r) => isCodexBotLogin(r.author?.login) && r.state !== "PENDING"
    && String(r.commit?.oid || "").toLowerCase() === head);
  return byComment || byReview;
}

// A cancelled run is not counted bad when the same check of the same workflow passed on this head in
// a run that started later (a re-run of a superseded run); it is still listed as "cancelled, passed
// later" so nothing disappears (start times and workflow names cannot prove which attempt won; the
// merge gates decide). A cancel newer than every pass, or with no start time, counts as bad.
// A FAILED check joins that list only when its own workflow run ended cancelled and the same check passed
// (or was skipped/neutral, as readiness reads it) in a newer run on this head that itself ended success: `gh pr ready` cancels a run and its "bind prerequisite results"
// jobs then fail (#3303 run 47964773086, 2026-12-07). `runs` maps run id -> { conclusion, created_at, run_started_at, workflow_id } from
// the Actions API for this head (headRuns); a run missing from it keeps the failure bad.
// A CANCELLED check is excused the same way when the newer run skipped it (#3310: E2E Smoke Tests on #3242).
export function checkCounts(rollup = [], runs = {}) {
  const { badChecks, ...counts } = classifyChecks(rollup, runs);
  return counts;
}
const OK_CONCLUSIONS = ["SUCCESS", "SKIPPED", "NEUTRAL"];
const runIdOf = (c) => /\/actions\/runs\/(\d+)/.exec(c.detailsUrl || "")?.[1];
function classifyChecks(rollup = [], runs = {}) {
  const bad = [];
  const badChecks = [];
  const cancelledPassed = [];
  let pending = 0;
  const key = (c) => `${c.workflowName ?? ""}/${c.name}`;
  const runOf = (c) => runs[runIdOf(c)];
  const laterStart = (c, p) => Boolean(c.startedAt) && Boolean(p.startedAt) && Date.parse(p.startedAt) > Date.parse(c.startedAt);
  // The pass's run finished `success` (so a skip in it was by design, Terra r2), is the same workflow file,
  // and was created after the failed run's LATEST attempt started (a re-run keeps created_at; run_started_at
  // moves). Missing times compare false: stays bad.
  const newerRun = (c, p) => Boolean(runOf(c) && runOf(p)) && runOf(p).conclusion === "success"
    && runOf(p).workflow_id === runOf(c).workflow_id
    && Date.parse(runOf(p).created_at) > Date.parse(runOf(c).run_started_at);
  const passedLater = (c, passes, later) => rollup.some((p) => p !== c && key(p) === key(c)
    && p.status === "COMPLETED" && passes.includes(p.conclusion) && later(c, p));
  for (const c of rollup) {
    const name = c.name || c.context || "?";
    if (c.status === "COMPLETED" && ((c.conclusion === "CANCELLED" && (passedLater(c, ["SUCCESS"], laterStart) || passedLater(c, OK_CONCLUSIONS, newerRun)))
      || (c.conclusion === "FAILURE" && runOf(c)?.conclusion === "cancelled" && passedLater(c, OK_CONCLUSIONS, newerRun)))) { cancelledPassed.push(name); continue; }
    if (c.__typename === "StatusContext") {
      if (c.state === "PENDING" || c.state === "EXPECTED") pending++;
      else if (c.state !== "SUCCESS") { bad.push(name); badChecks.push(c); }
    } else if (c.status !== "COMPLETED") pending++;
    else if (!OK_CONCLUSIONS.includes(c.conclusion)) { bad.push(name); badChecks.push(c); }
  }
  return { total: rollup.length, pending, bad, badChecks, cancelledPassed };
}

// A cancel newer than a pass of the same check still counts bad above (GitHub reads the newest run), but it
// is no failure: a body edit or `gh pr ready` started a run that was cancelled (#3029, #2802, 12-03).
// Name the runs to re-run so nobody has to dig.
export function rerunLine(rollup = []) {
  const key = (c) => `${c.workflowName ?? ""}/${c.name}`;
  const at = (c) => Date.parse(c.startedAt ?? "");
  const runs = new Set();
  let unknown = false;
  for (const c of rollup) {
    if (c.status !== "COMPLETED" || c.conclusion !== "CANCELLED" || !Number.isFinite(at(c))) continue;
    const same = rollup.filter((p) => p !== c && key(p) === key(c) && p.status === "COMPLETED" && Number.isFinite(at(p)));
    // A pass that started later: already excused by checkCounts. Otherwise the newest earlier
    // non-cancelled result must be a pass (a failure in between is a real failure).
    if (same.some((p) => p.conclusion === "SUCCESS" && at(p) > at(c))) continue;
    const prior = same.filter((p) => p.conclusion !== "CANCELLED" && at(p) < at(c)).sort((a, b) => at(b) - at(a))[0];
    if (prior?.conclusion !== "SUCCESS") continue;
    const m = /github\.com\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)/.exec(c.detailsUrl || "");
    if (m) runs.add(` gh run rerun ${m[2]} -R ${m[1]};`); else unknown = true;
  }
  if (!runs.size && !unknown) return null;
  return "  cancelled after an earlier pass (not a failure; re-run to clear):"
    + [...runs].join("")
    + (unknown ? " (a run id is unknown: re-run the cancelled run from the PR's Checks tab)" : "");
}

// GitHub can drop a PR's events (Actions outage, 2026-12-02 #2881): then only Vercel's checks show and
// "0 bad" reads as green. The main CI suite must have reported on this head.
export const MAIN_CI_WORKFLOW = "CI -- Lint, Type Check, Test, Build";
export function mainCiLine(n, rollup = []) {
  if (rollup.some((c) => c.workflowName === MAIN_CI_WORKFLOW && c.name === "Lint, Type Check, Test, Build")) return "  main CI run on head: yes";
  return `  main CI run on head: NO - NOT READY: "${MAIN_CI_WORKFLOW}" has not run on this head.`
    + ` Right after a push it may still be starting; if it is still missing after ~10 min, GitHub dropped the event:`
    + ` retrigger with gh pr close ${n} && gh pr reopen ${n} (reopen at once; check auto-merge afterwards)`;
}

// Outdated threads are left out: they never hold a merge (AGENTS.md, review threads).
export function openThreads(threadsNode) {
  return (threadsNode?.nodes || [])
    .filter((t) => !t.isResolved && !t.isOutdated)
    .map((t) => `${t.comments?.nodes?.[0]?.author?.login || "?"} ${t.comments?.nodes?.[0]?.path || "?"}`);
}

// Issue-level PR comments are invisible to "open threads"; #1650's apply missed one
// (2026-11-08). `teammates` is readTeammateComments' result: null = unreadable.
export function teammateLines(n, teammates) {
  const label = "  unanswered teammate comments";
  if (!teammates) return `${label}: UNREADABLE - NOT READY: read them by hand (gh pr view ${n} --comments)`;
  const { comments, truncated } = teammates;
  const list = comments.map(({ login, url }) => `\n    - @${login} ${url}`).join("");
  if (truncated) return `${label}: ${comments.length} seen, list TRUNCATED - NOT READY: read them by hand (gh pr view ${n} --comments)${list}`;
  if (!comments.length) return `${label}: 0`;
  return `${label}: ${comments.length} - NOT READY: answer each on the PR with its link (gh pr comment ${n} --body "<link> <answer>")${list}`;
}

// `ready-for-taha` (Mason, 2026-11-24): waits for Taha's Approve on the CURRENT head.
// His latest approve/changes-requested/dismissed review on the head decides, as on GitHub.
export function tahaApprovalLine(n, view) {
  if (!(view.labels || []).some((l) => l.name === "ready-for-taha")) return null;
  const head = String(view.headRefOid || "").toLowerCase();
  const verdict = (view.reviews || []).filter((r) => String(r.author?.login || "").toLowerCase() === TAHA_LOGIN
    && head && String(r.commit?.oid || "").toLowerCase() === head && r.state !== "COMMENTED" && r.state !== "PENDING").at(-1);
  if (verdict?.state === "APPROVED") return "  ready-for-taha: Taha APPROVED the head";
  return `  ready-for-taha: waiting on Taha - NOT READY: needs his Approve review on head ${head.slice(0, 12) || "?"}`
    + ` (after any push: gh pr edit ${n} --add-reviewer TahaKhanAbdalli)`;
}

// [HOLD FOR MASON] in the title (the merge gate's rule): not ready while the marker stays in the title.
// The lander removes it only after Mason's recorded yes covers the current head (ship.md Step 8).
export function ownerHoldLine(view) {
  const problem = ownerHoldProblem(view);
  return problem ? `  owner hold: NOT READY - ${problem}` : null;
}

// sol-needed says "SOL NEEDED" for a PR on the Sol list, which reads as "Sol is missing".
// Here it only means the list: whether a clean Sol proof exists is the merge gate's call.
export function solListLine(sol) {
  return String(sol).replace(/^NO SOL NEEDED: /, "SOL LIST: no: ").replace(/^SOL NEEDED: /, "SOL LIST: yes: ");
}

// A link per bad check, so nobody chains `gh pr checks` → `gh run view` by hand (2026-12-06 usage
// review: ~140 sessions did). Links only, never log text: a CI log can carry private data or
// instructions into the transcript (Sol, 2026-12-06). Same bad set as checkCounts.
export function badCheckLinks(rollup = [], runs = {}) {
  const links = new Set();
  for (const c of classifyChecks(rollup, runs).badChecks) {
    const url = c.detailsUrl || c.targetUrl;
    if (url) links.add(`\n    - ${c.name || c.context || "?"}: ${url}`);
  }
  return links.size ? `  bad check links:${[...links].join("")}` : null;
}

export function formatBlock(n, view, threadsNode, sol, teammates, runs = {}) {
  const { total, pending, bad, cancelledPassed } = checkCounts(view.statusCheckRollup, runs);
  const threads = openThreads(threadsNode);
  return [
    `#${n} ${view.title}`,
    `  state=${view.state} head=${view.headRefOid} author=${view.author?.login} draft=${view.isDraft} mergeState=${view.mergeStateStatus}`,
    teammateLines(n, teammates),
    ...[ownerHoldLine(view)].filter(Boolean),
    ...[tahaApprovalLine(n, view)].filter(Boolean),
    `  checks: ${total} total, ${pending} pending, ${bad.length} bad${bad.length ? ` (${bad.join("; ")})` : ""}`
      + (cancelledPassed.length ? `; ${cancelledPassed.length} cancelled, passed later (${cancelledPassed.join("; ")})` : ""),
    ...[rerunLine(view.statusCheckRollup)].filter(Boolean),
    ...[badCheckLinks(view.statusCheckRollup, runs)].filter(Boolean),
    mainCiLine(n, view.statusCheckRollup),
    `  codex App on head: ${codexReviewedHead(view) ? "yes" : "NO"}`,
    `  open threads: ${threads.length}${threads.map((t) => `\n    - ${t}`).join("")}`,
    `  ${solListLine(sol)}`,
  ].join("\n");
}

// Taha's lane: the staging merge gate's own check (tahaLaneGate), run with no state folder so it issues no
// override code and posts nothing. Mason's `taha override` is therefore not read here; the gate still decides.
export function tahaLaneLine(n, { files, tahaApproved }) {
  let approved = false;
  const refusal = tahaLaneGate({ prefix: "pr-readiness", pullRequest: Number(n), headSha: "", files, dirs: [], tahaApproved, notice: () => { approved = true; } });
  if (!refusal) return approved ? "  TAHA LANE: Taha APPROVED this head" : "  TAHA LANE: no";
  const problem = tahaLaneProblem({ files });
  // Where the gate ignores his Approve, asking him for one does not help.
  const unreadable = !Array.isArray(files) || files.some((e) => e && "sql" in e && e.sql === null) || !problem?.files.length;
  const guard = !problem?.files.length || problem.files.some(isGuardFile);
  if (guard && (unreadable || problem.files.some(isTahaGateWiring))) {
    return `  TAHA LANE: no agent merge and no override; Taha or Mason merges by hand after Taha's Approve - NOT READY: ${problem?.reason || "the merge gate refuses it"}`;
  }
  if (unreadable) {
    return `  TAHA LANE: needs Mason's \`taha override\` code (Taha's Approve is not enough here) - NOT READY: ${problem.reason}`;
  }
  return `  TAHA LANE: needs Taha's GitHub Approve - NOT READY: ${problem.reason} (gh pr edit ${n} --add-reviewer TahaKhanAbdalli)`;
}

// Sol proof: the merge gate's own search and acceptance rules (pr-merge-guard.mjs, "require the fresh, bound Sol
// proof"); keep the two in step. Only this computer's worktrees are searched, so a proof made elsewhere is not seen.
export function findSolProof({ view, dirs, gh, now = Date.now() }) {
  const headSha = view.headRefOid;
  const found = [];
  for (const stateDir of dirs) {
    let names = [];
    try { names = readdirSync(stateDir); } catch { continue; }
    for (const f of names.filter((name) => /^codex-review-[A-Za-z0-9_.-]+\.json$/.test(name))) {
      try { found.push({ data: JSON.parse(readFileSync(path.join(stateDir, f), "utf8")), stateDir, f }); } catch {}
    }
  }
  const proofs = found.map(({ data }) => data);
  const rootProofs = proofs.some(usesCarriedSkip) ? found.filter(({ stateDir, f }) => {
    const tracked = trackedNamesIn(stateDir);
    return tracked !== null && !tracked.has(f);
  }).map(({ data }) => data) : [];
  const orNull = (read) => { try { return read(); } catch { return null; } };
  const isAncestor = (ancestor, descendant) => orNull(() => headContainsBaseOnGitHub({ baseSha: ancestor, headSha: descendant, repo: REPO, gh }));
  const mergeBase = (a, b) => orNull(() => mergeBaseOnGitHub({ baseSha: b, headSha: a, repo: REPO, gh }));
  const prCommits = new Set((view.commits || []).map((c) => String(c?.oid || "").toLowerCase()));
  return firstAcceptedProof(proofs, headSha, (data, exactHead) =>
    proofValidForMerge({ data, headSha, nowMs: now, baseSha: String(view.baseRefOid || "").trim(), isAncestor, mergeBase, prCommits, baseRef: String(view.baseRefName || "").trim().toLowerCase() })
    && ownerAcceptedForPr(data, { number: view.number, url: view.url, exactHead, proofs: rootProofs })
    && (exactHead || !solRiskOnGitHub({ baseSha: data.head_sha, headSha, repo: REPO, gh }).risky));
}

// Final Opus review record (ship.md › Final Opus review), for a staging PR: a warning, never a READY signal.
// Commit messages and the local receipt are readiness-only hints; the merge gates read neither.
export function finalOpusLine({ view, files, cleanReceipt }) {
  // A back-merge (head `main`) carries released work; releases and hotfixes are outside the pilot.
  if (view.headRefName === "main") return "  final Opus review: not needed (back-merge from main)";
  const { status, problems } = finalOpusReviewCheck({ body: view.body, headSha: view.headRefOid, headRefName: view.headRefName, author: view.author?.login, files, commits: view.commits, cleanReceipt });
  const said = { taha: "not needed (Taha's own PR)", "not-mason": "not needed (not Mason's PR; the pilot covers his)","docs-only": "not needed (docs only)", "claude-only": "not needed (Builder says Claude only)", recorded: "recorded for this head (self-reported; not proof)" }[status];
  return `  final Opus review: ${said ?? `${status === "verify" ? "CHECK BY HAND" : "WARNING"} - ${problems.join("; ")}`}`;
}

// Printed under the SOL LIST line, only for a PR on the list.
export function solProofLine(sol, proof, view = {}) {
  if (!/^SOL NEEDED: /.test(String(sol))) return null;
  if (view.headRefName === "release/next" && view.baseRefName === "main") return "  Sol proof: not needed on the release head (Mason, 2026-12-17)";
  if (proof) return `  Sol proof: found (Sol reviewed ${String(proof.head_sha).slice(0, 12)})`;
  return "  Sol proof: NONE on this computer - NOT READY: the merge gate needs a clean Sol review (one made on another computer is not seen here)";
}

// Workflow runs on the head (every page), read only when a failed or cancelled check has a pass (or skip) of the
// same name to be excused by. Unreadable -> {} so every such check stays bad.
export function headRuns(view, gh) {
  const rollup = view.statusCheckRollup || [];
  const excusable = rollup.some((c) => ["FAILURE", "CANCELLED"].includes(c.conclusion) && runIdOf(c) && rollup.some((p) => OK_CONCLUSIONS.includes(p.conclusion)
    && p.name === c.name && (p.workflowName ?? "") === (c.workflowName ?? "")));
  if (!excusable || !/^[0-9a-f]{40}$/i.test(String(view.headRefOid || ""))) return {};
  try {
    const list = gh(["api", "--paginate", `repos/${REPO}/actions/runs?head_sha=${view.headRefOid}&per_page=100`,
      "--jq", ".workflow_runs[] | {id, head_sha, conclusion, created_at, run_started_at, workflow_id}"])
      .split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    return Object.fromEntries(list.filter((r) => r.head_sha === view.headRefOid).map((r) => [String(r.id), { conclusion: r.conclusion, created_at: r.created_at, run_started_at: r.run_started_at, workflow_id: r.workflow_id }]));
  } catch { return {}; }
}

function gh(args) {
  const run = spawnSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) throw new Error((run.stderr || "gh failed").trim());
  return run.stdout;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const prs = process.argv.slice(2);
  if (!prs.length || !prs.every((n) => /^\d+$/.test(n))) {
    console.error("usage: npm run pr-readiness -- <pr-number> [<pr-number> ...]");
    process.exit(2);
  }
  let failed = false;
  for (const n of prs) {
    try {
      const view = JSON.parse(gh(["pr", "view", n, "--repo", REPO, "--json",
        "title,state,author,headRefOid,headRefName,mergeStateStatus,isDraft,statusCheckRollup,comments,reviews,labels,number,url,baseRefName,baseRefOid,commits,body"]));
      const threads = { nodes: [] };
      for (let after = null, page; !page || page.pageInfo.hasNextPage; after = page.pageInfo.endCursor) {
        page = JSON.parse(gh(["api", "graphql", "-F", `n=${n}`, "-f", `query=${THREADS_QUERY}`, ...(after ? ["-f", `after=${after}`] : [])]))
          .data.repository.pullRequest.reviewThreads;
        threads.nodes.push(...page.nodes);
      }
      // sol-needed exits 1 for SOL NEEDED, so read its output, not its exit code.
      const solRun = spawnSync(process.execPath, [fileURLToPath(new URL("./sol-needed.mjs", import.meta.url)), n], { encoding: "utf8" });
      const sol = String(solRun.stdout || "").trim();
      // sol-needed also exits 1 when it cannot read the PR, printing its reason to stderr only.
      if (![0, 1].includes(solRun.status) || !/^(NO )?SOL NEEDED: /.test(sol)) {
        throw new Error(`sol-needed gave no verdict: ${(solRun.stderr || solRun.error?.message || "no output").trim()}`);
      }
      let teammates = null;
      try {
        teammates = readTeammateComments(gh, { owner: "croprxsolutions", name: "CRX_Manager_V1.0", number: Number(n) });
      } catch {} // stays null: printed as UNREADABLE, never as 0
      const files = view.baseRefName === "staging" ? prFilesOnGitHub({ repo: REPO, gh, number: Number(n), headSha: view.headRefOid }) : null;
      const lane = view.baseRefName === "staging" ? tahaLaneLine(n, {
        files,
        tahaApproved: ({ exactHead }) => tahaApprovedOnGitHub({ repo: REPO, gh, pullRequest: Number(n), headSha: view.headRefOid, exactHead }),
      }) : null;
      const root = fileURLToPath(new URL("..", import.meta.url));
      const opus = view.baseRefName === "staging" ? finalOpusLine({ view, files, cleanReceipt: (sha) => hasReviewReceipt({ head: sha, kind: "opus", verdict: "clean",
        dir: receiptDirFor(path.resolve(root, execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: root, encoding: "utf8" }).trim())) }) }) : null;
      const dirs = proofSearchDirs(root, () => execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: root, encoding: "utf8" }));
      const proof = /^SOL NEEDED: /.test(sol) ? findSolProof({ view, gh, dirs }) : null;
      // A feature PR's money migration needs the release's apply reviewers CLEAN first (ship.md Step 5a). A warning, not a gate.
      const preStaging = view.baseRefName === "staging"
        ? (files ? preStagingLine(files, dirs) : "  pre-staging apply review: UNREADABLE (PR file list) - NOT READY: check by hand (ship.md Step 5a)") : null;
      console.log([formatBlock(n, view, threads, sol, teammates, headRuns(view, gh)), lane, solProofLine(sol, proof, view), preStaging, opus].filter(Boolean).join("\n") + "\n");
    } catch (error) {
      failed = true;
      console.log(`#${n} UNREADABLE: ${String(error.message).split(/\r?\n/)[0]}\n`);
    }
  }
  process.exit(failed ? 1 : 0);
}
