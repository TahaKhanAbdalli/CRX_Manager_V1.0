#!/usr/bin/env node
// Mutation tests for the shared migration-apply rule book.
//
// These are deliberately NOT "does it say yes when everything is fine" tests. A
// guard that has only ever been observed passing has not been tested — the thing
// that matters is that each check REFUSES when the condition it exists to detect
// is present. So every case below starts from a known-good fixture, breaks
// exactly one thing, and asserts the refusal.
//
// The one ALLOW assertion per rule-set is load-bearing too: without it a guard
// that refuses everything unconditionally would pass every deny case and still be
// broken (and would quietly make the second door useless).
//
// Run: node .claude/hooks/migration-apply-lib.test.mjs

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync, rmSync, existsSync, symlinkSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { evaluateMigrationApply, normalizeMigName, ownerApprovalNeeded, resolveMigrationSource, originFetchAgeMs } from "./migration-apply-lib.mjs";
import { checkWrappable } from "./migration-wrappability-lib.mjs";
import { evaluateLandingGate, hotfixStampProblem, readyToMergeProblem, tahaUnavailableLabelled } from "./migration-landing-gate-lib.mjs";
import { cancelCodeRabbitSkip, recordCodeRabbitSkip } from "./coderabbit-skip-lib.mjs";
import { recordTahaLaneOverride } from "./taha-lane-lib.mjs";
import { generateKeyPairSync } from "node:crypto";
import { tempDir } from "../../scripts/lib/test-temp-dir.mjs";
import {
  OWNER_APPROVAL_MAX_AGE_MS,
  OWNER_APPROVAL_VIA,
  OWNER_REQUEST_MAX_AGE_MS,
  buildApprovalPayload,
  parkedCategories,
  replyMark,
} from "./owner-approval-lib.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// .claude/hooks/ → repo root → scripts/
const __scriptsDir = path.resolve(__dirname, "..", "..", "scripts");

let pass = 0;
function ok(c, m) { assert.ok(c, m); pass++; }
function denies(verdict, fragment, m) {
  assert.equal(verdict.decision, "block", `${m} — expected a refusal, got ${verdict.decision}`);
  assert.ok(
    String(verdict.reason || "").includes(fragment),
    `${m} — refusal did not mention ${JSON.stringify(fragment)}; got: ${String(verdict.reason).slice(0, 200)}`);
  pass++;
}
function allows(verdict, m) {
  assert.equal(verdict.decision, "allow", `${m} — expected allow, got block: ${String(verdict.reason).slice(0, 300)}`);
  pass++;
}

const SQL = "CREATE TABLE public.widgets (id bigint primary key);\nALTER TABLE public.widgets ENABLE ROW LEVEL SECURITY;\n";
const HASH = createHash("sha256").update(SQL).digest("hex");
const MIG = "20260816120000_add_widgets";
const SAFE = MIG.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80);

const iso = (msFromNow) => new Date(Date.now() + msFromNow).toISOString();
// `git worktree list` is stubbed to empty so proof lookup stays inside the
// fixture directory and never touches the real repo.
const noWorktrees = () => "";

// The pull-request half of the landing rule (migration-landing-gate-lib.mjs) needs
// a real PR on GitHub, so these rule-book cases stand it in as "the PR is ready";
// the gate itself is exercised in its own block at the end of this file, and a
// refusal from it is asserted to block below.
const landingOk = () => ({ ok: true });
// A valid content-bound Sol proof. Since Mason's autonomous-landing rule
// (2026-09-26) EVERY apply needs one, armed or not, so the known-good fixture
// carries it by default and each case removes or breaks it on purpose.
const goodCodex = { queryHash: HASH, verdict: "clean", model: "gpt-6.2-sol", reasoning_effort: "high", timestamp: iso(0) };
/** Build a fixture project dir. Pass overrides to break exactly one thing. */
function fixture({
  snapshot = { captured_at: iso(0), applied: [{ version: "20260101000000", name: "20260101000000_baseline" }] },
  proof = {
    migration: MIG,
    timestamp: iso(0),
    reviewers: ["rls-security-reviewer", "migration-drift-reviewer"],
    findings: "clean",
    queryHash: HASH,
  },
  // Default: a valid Sol proof bound to the SAME SQL the reviewer proof covers,
  // so a case that applies different SQL stays a test of its own check.
  codexProof = "default",
  autopilot = null,
  // The repository migration file the SQL must come from. Every real apply has
  // one — the source-provenance rule refuses SQL that is not the content of a
  // file under supabase/migrations/ — so the fixture writes it by default.
  // A case that means to break provenance passes `migrationFile: null`; a case
  // that applies DIFFERENT sql passes it here so the deny it asserts is still
  // its own check firing rather than provenance short-circuiting ahead of it.
  migrationFile = SQL,
  migrationName = MIG,
  // Floor for the pending-set scan. The real value from supabase/baselines/manifest.json;
  // pass null to test the missing-manifest refusal.
  baseline = { format_version: 3, migrations_high_water: "20260727174805" },
} = {}) {
  const root = tempDir("crx-applylib-");
  const stateDir = path.join(root, ".claude", "session-state");
  mkdirSync(stateDir, { recursive: true });
  if (migrationFile !== null) {
    mkdirSync(path.join(root, "supabase", "migrations"), { recursive: true });
    writeFileSync(path.join(root, "supabase", "migrations", `${migrationName}.sql`), migrationFile, "utf8");
  }
  // A string snapshot is written VERBATIM so a case can supply genuinely
  // unparseable content; JSON.stringify would have turned "not json" into the
  // perfectly valid JSON document "\"not json\"" and tested the wrong branch.
  if (snapshot !== null) {
    writeFileSync(
      path.join(stateDir, "applied-migrations.json"),
      typeof snapshot === "string" ? snapshot : JSON.stringify(snapshot),
      "utf8");
  }
  if (proof !== null) writeFileSync(path.join(stateDir, `migration-review-${SAFE}.json`), JSON.stringify(proof), "utf8");
  const codexBody = codexProof === "default" ? { ...goodCodex, queryHash: proof?.queryHash || HASH } : codexProof;
  if (codexBody !== null) writeFileSync(path.join(stateDir, `codex-review-mig-${SAFE}.json`), JSON.stringify(codexBody), "utf8");
  if (autopilot !== null) writeFileSync(path.join(stateDir, "AUTOPILOT.on"), autopilot, "utf8");
  if (baseline !== null) {
    const baselineDir = path.join(root, "supabase", "baselines");
    mkdirSync(baselineDir, { recursive: true });
    writeFileSync(
      path.join(baselineDir, "manifest.json"),
      typeof baseline === "string" ? baseline : JSON.stringify(baseline),
      "utf8");
  }
  return root;
}

// The pending-set preflight (2026-08-26) reads origin/main. Stubbed to the
// candidate migration alone so the default fixture has nothing older waiting;
// cases that need a queue override it. Left unstubbed it would shell out to git
// inside a bare temp dir, fail, and fail closed — which is correct behaviour but
// tests nothing.
const onlyThisMigration = () => `supabase/migrations/${MIG}.sql\n`;

// GIT_* must not leak from this process into a fixture repo. An inherited GIT_DIR
// points `git init`/`git commit` at the REAL repository — the failure mode that
// once flipped the shared checkout to core.bare and blocked every commit. Every
// git call below, and every subprocess, gets a scrubbed env.
const GIT_ENV_KEYS = Object.keys(process.env).filter((k) => k.startsWith("GIT_"));
const cleanEnv = (extra = {}) => {
  const env = { ...process.env, ...extra };
  for (const key of GIT_ENV_KEYS) delete env[key];
  return env;
};

// The pending-set preflight (2026-08-26) reads origin/main, and the second door is
// a real subprocess with no injection point: those fixtures need an actual ref.
// Stubbing it out would leave the guard's own second door untested — which is how
// the oversized-migration path became a hole in the first place.
function makeOriginMain(root) {
  const git = (...args) => spawnSync("git", [
    "-c", "user.name=fixture",
    "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=",
    "-C", root, ...args,
  ], { encoding: "utf8", env: cleanEnv() });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");
  const ref = git("update-ref", "refs/remotes/origin/main", "HEAD");
  ok(ref.status === 0, `fixture origin/main is created (git said: ${ref.stderr})`);
  // The freshness gate reads FETCH_HEAD's mtime to answer "when did this checkout
  // last talk to origin?". `git init` never writes one, so without this the
  // fixture looks like a checkout that has never fetched — which the guard
  // correctly refuses. Writing it now stands in for a just-completed fetch.
  writeFileSync(path.join(root, ".git", "FETCH_HEAD"), "fixture\n", "utf8");
}

const evaluate = (root, over = {}) => evaluateMigrationApply({ landingGate: landingOk,
  name: MIG,
  query: SQL,
  projectId: "rhyzpcqhnizqbxphqdkr",
  projectDir: root,
  cwd: root,
  gitWorktreeList: noWorktrees,
  gitTrackedMigrations: onlyThisMigration,
  originFetchAge: () => 0,
  ...over,
});

// ── BASELINE: the fixture must ALLOW, or every deny below proves nothing ─────
allows(evaluate(fixture()), "known-good UNARMED fixture (both reviewers + fresh Sol proof) is allowed — no per-migration ask since 2026-09-26");

// Restamp carry (Mason, 2026-11-04): the reviewed migration got a new timestamp
// with byte-identical SQL. Its proofs name the old stamp, so the guard refuses
// until `write-apply-proofs.mjs --restamp-from` carries them; then it allows.
{
  const RESTAMPED = "20260816130000_add_widgets";
  const root = fixture({ migrationName: RESTAMPED });
  const applyRestamped = () => evaluate(root, {
    name: RESTAMPED,
    gitTrackedMigrations: () => `supabase/migrations/${RESTAMPED}.sql\n`,
  });
  denies(applyRestamped(), MIG, "a restamped migration is refused while its proofs name the old stamp");
  const { carryRestampedApplyProofs } = await import("../../scripts/write-apply-proofs-lib.mjs");
  const carried = carryRestampedApplyProofs({
    stateDir: path.join(root, ".claude", "session-state"),
    migrationsDir: path.join(root, "supabase", "migrations"),
    fromName: MIG,
    toName: RESTAMPED,
    model: "gpt-6.2-sol",
    effort: "high",
  });
  ok(!carried.problem, `the restamp carry succeeds (${carried.problem})`);
  allows(applyRestamped(), "the guard accepts the carried proofs for the restamped name");
  rmSync(root, { recursive: true, force: true });
}

// Mason's "skip coderabbit" waiver counts only in the applying session, so the
// apply must hand the landing gate THIS session's id (Luna round 1).
{
  const seen = [];
  const spy = (args) => { seen.push(args.sessionId); return landingOk(args); };
  allows(evaluate(fixture(), { landingGate: spy, ownerSessionId: "apply-session-0001" }), "an apply with a session id still passes");
  ok(seen.length > 0 && seen.every((id) => id === "apply-session-0001"), "the landing gate receives the applying session's id");
  // Codex App P2 on #1035: a waiver the landing gate used rides on the allow
  // verdict, so the apply reports CodeRabbit SKIPPED, not clean.
  const waived = { pullRequest: 900, said: "skip coderabbit #900", recordedAt: "2026-10-22T15:00:00.000Z", expiresAt: "2026-10-23T15:00:00.000Z" };
  const withSkip = evaluate(fixture(), { landingGate: (args) => ({ ...landingOk(args), coderabbitSkippedBy: waived }) });
  allows(withSkip, "an apply on a waived PR still passes");
  ok(withSkip.coderabbitSkippedBy?.pullRequest === 900, "and its verdict says CodeRabbit was skipped for #900");
  ok(evaluate(fixture()).coderabbitSkippedBy === undefined, "a reviewed PR's verdict carries no skip marker");
}

// ── CHECK 1: ordering preflight ─────────────────────────────────────────────
// Each case asserts the SPECIFIC message for its condition, not just the guard
// banner. Mutation testing earned this: disabling the missing-snapshot check
// still produced a refusal (the read then threw and the catch failed closed), so
// a banner-only assertion stayed green while the check it named was gone.
denies(evaluate(fixture({ snapshot: null })), "no applied-migration snapshot at",
  "missing applied-migration snapshot");
denies(evaluate(fixture({ snapshot: { captured_at: iso(0), applied: [] } })), "contains no rows",
  "empty snapshot (indistinguishable from 'nothing ever applied')");
denies(evaluate(fixture({ snapshot: { captured_at: iso(-48 * 3600 * 1000), applied: [{ version: "20260101000000", name: "20260101000000_baseline" }] } })),
  "h old (captured", "snapshot older than 24h");
denies(evaluate(fixture({ snapshot: { applied: [{ version: "20260101000000", name: "20260101000000_baseline" }] } })),
  "no usable captured_at", "snapshot with no captured_at (freshness unknowable)");
// The apply script re-reads the live ledger before it transmits, so snapshot age
// is not its ordering evidence: an old or undated snapshot passes there.
allows(evaluate(fixture({ snapshot: { captured_at: iso(-1393 * 3600 * 1000), applied: [{ version: "20260101000000", name: "20260101000000_baseline" }] } }),
  { liveOrderingRecheck: true }), "old snapshot passes when the caller re-checks the live ledger");
allows(evaluate(fixture({ snapshot: { applied: [{ version: "20260101000000", name: "20260101000000_baseline" }] } }),
  { liveOrderingRecheck: true }), "undated snapshot passes when the caller re-checks the live ledger");
// ...but the snapshot still answers ordering: an old one that already shows a newer
// applied row refuses there too.
denies(evaluate(fixture({ snapshot: { captured_at: iso(-1393 * 3600 * 1000), applied: [{ version: "20270101000000", name: "20270101000000_much_newer" }] } }),
  { liveOrderingRecheck: true }), "MIGRATION ORDERING GUARD", "old snapshot still refuses a replay it can see");
denies(evaluate(fixture({ snapshot: { captured_at: iso(0), applied: [{ version: "x", name: "no_timestamp_here" }] } })),
  "not one carries a 14-digit migration timestamp", "snapshot carrying no 14-digit timestamp to compare against");
denies(evaluate(fixture({ snapshot: "not json at all" })), "could not read the applied-migration snapshot",
  "unreadable snapshot fails closed");
// The replay case this guard was built for: candidate OLDER than the high-water.
denies(
  evaluate(fixture({
    snapshot: { captured_at: iso(0), applied: [{ version: "20270101000000", name: "20270101000000_much_newer" }] },
  })),
  "MIGRATION ORDERING GUARD", "out-of-order replay behind the applied high-water");
// An untimestamped (caller-controlled) name must not buy a skip.
denies(
  evaluate(fixture({
    migrationName: "add_widgets",
    proof: { migration: "add_widgets", timestamp: iso(0), reviewers: ["rls-security-reviewer", "migration-drift-reviewer"], findings: "clean", queryHash: HASH },
  }), { name: "add_widgets" }),
  "MIGRATION ORDERING GUARD", "untimestamped migration name is refused, not abstained");

// ── CHECK 1b: pending-set preflight (2026-08-26) ────────────────────────────
// The ordering cases above all ask "is something NEWER already applied?". This
// asks the question that was missing: "is something OLDER still WAITING?".
// Reproduces the incident shape end-to-end through the real gate — an older
// tracked-but-unapplied migration, a newer one being applied.
{
  const PENDING = "20260810120000_pending_security_fix";
  const withQueue = () =>
    `supabase/migrations/${PENDING}.sql\nsupabase/migrations/${MIG}.sql\n`;

  denies(evaluate(fixture(), { gitTrackedMigrations: withQueue }),
    "MIGRATION PENDING-SET GUARD",
    "applying over an older tracked-but-unapplied migration is refused");
  denies(evaluate(fixture(), { gitTrackedMigrations: withQueue }),
    PENDING, "the refusal names the migration it would strand");
  denies(evaluate(fixture(), { gitTrackedMigrations: withQueue }),
    "Apply the older migration(s) FIRST", "the refusal says what to do instead");

  // Once that migration IS applied, the newer one goes in clean. Without this the
  // check could be refusing unconditionally and every deny above would be hollow.
  allows(
    evaluate(
      fixture({ snapshot: { captured_at: iso(0), applied: [
        { version: "20260101000000", name: "20260101000000_baseline" },
        { version: "20260810120000", name: PENDING },
      ] } }),
      { gitTrackedMigrations: withQueue }),
    "with the pending migration applied, the newer one passes");

  // A renumbered ledger row keeps the ORIGINAL stamp in its name, so stamps can
  // never agree — the slug is what matches. Measured against the real ledger:
  // without this, 448 applied migrations read as pending and nothing could apply.
  allows(
    evaluate(
      fixture({ snapshot: { captured_at: iso(0), applied: [
        { version: "20260101000000", name: "20260101000000_baseline" },
        { version: "20260810120000", name: "20260808090000_pending_security_fix" },
      ] } }),
      { gitTrackedMigrations: withQueue }),
    "a renumbered-but-applied migration is not reported as pending");

  // The override is a DIFFERENT marker from intentional-replay, and the replay
  // marker must not unlock this guard — the two decisions are not the same.
  // Both marker cases below transmit MODIFIED SQL, so the fixture must hold that
  // exact text as the repository migration file. Source provenance (PR #533) runs
  // ahead of the pending-set check and refuses SQL that is not the content of a file
  // under supabase/migrations/ — so without `migrationFile` these two would be
  // refused by provenance and would assert nothing about markers at all.
  const replaySql = `${SQL}-- ordering-guard: intentional-replay deliberate replay of an older file\n`;
  denies(
    evaluate(
      fixture({
        migrationFile: replaySql,
        proof: { migration: MIG, timestamp: iso(0), reviewers: ["rls-security-reviewer", "migration-drift-reviewer"], findings: "clean", queryHash: createHash("sha256").update(replaySql).digest("hex") },
      }),
      { query: replaySql, gitTrackedMigrations: withQueue }),
    "MIGRATION PENDING-SET GUARD",
    "the intentional-replay marker does NOT unlock the pending-set guard");

  const aheadSql = `${SQL}-- ordering-guard: ahead-of-pending the security fix is parked pending Mason's OK\n`;
  allows(
    evaluate(
      fixture({
        migrationFile: aheadSql,
        proof: { migration: MIG, timestamp: iso(0), reviewers: ["rls-security-reviewer", "migration-drift-reviewer"], findings: "clean", queryHash: createHash("sha256").update(aheadSql).digest("hex") },
      }),
      { query: aheadSql, gitTrackedMigrations: withQueue }),
    "a stated ahead-of-pending reason unlocks the guard");

  // Fail closed on every unknown.
  denies(
    evaluate(fixture(), { gitTrackedMigrations: () => { throw new Error("fatal: not a git repository"); } }),
    "could not list the migrations tracked on origin/main",
    "an unreadable origin/main refuses, it does not skip the check");
  // AN EMPTY GIT LISTING NO LONGER YIELDS AN EMPTY TRACKED SET, and that is a real
  // interaction between two guards that landed the same day rather than a weakened
  // assertion. The pending check unions git's listing with a scan of the checkout's
  // own supabase/migrations directory; source provenance (PR #533) refuses any apply
  // whose migration file is absent from that directory. So for a legitimate apply the
  // union always contains at least the migration being applied, and a truly empty set
  // is unreachable through this path.
  //
  // The fail-closed property the original case protected is preserved elsewhere and
  // by construction: a git listing that ERRORS still refuses (see the case above), and
  // a migration older than the candidate can only be invisible to the union if it
  // exists in neither git nor the working tree — i.e. not in this checkout at all,
  // which is the same conclusion the guard would legitimately draw.
  allows(evaluate(fixture(), { gitTrackedMigrations: () => "" }),
    "an empty git listing still sees the applied migration's own file, so nothing older is pending");
  denies(evaluate(fixture({ baseline: null })),
    "schema-baseline manifest", "a missing baseline manifest refuses");
  denies(evaluate(fixture({ baseline: { format_version: 3 } })),
    "reached no verdict", "a manifest with no high-water refuses");
  denies(evaluate(fixture({ baseline: "{ not json" })),
    "schema-baseline manifest", "an unparseable baseline manifest refuses");

  // ── FRESHNESS OF origin/main (Codex P1, PR #502) ──────────────────────────
  // The ship flow applies at Step 5 and does not fetch until Step 6, so a
  // remote-tracking ref can be arbitrarily behind. A migration merged since the
  // last fetch is invisible, and applying over it strands it — the 2026-08-26
  // shape exactly. Judging the queue from a stale ref must refuse, not proceed.
  denies(evaluate(fixture(), { originFetchAge: () => 31 * 60 * 1000 }),
    "last fetched from origin",
    "a fetch older than the freshness window refuses");
  denies(evaluate(fixture(), { originFetchAge: () => 31 * 60 * 1000 }),
    "git fetch origin", "the stale-fetch refusal says exactly what to run");
  denies(evaluate(fixture(), { originFetchAge: () => null }),
    "cannot establish when this checkout last fetched",
    "an unknowable fetch time refuses — unknown is not a pass");
  // The boundary itself must still pass, or the gate is just 'always refuse'.
  allows(evaluate(fixture(), { originFetchAge: () => 29 * 60 * 1000 }),
    "a fetch inside the freshness window passes");

  // The refusal must name the directory the guard actually MEASURED (CodeRabbit,
  // PR #502). Freshness is read from queueRoot — the session's linked worktree
  // when one resolves — and `git fetch` inside a linked worktree writes THAT
  // worktree's own FETCH_HEAD, which originFetchAgeMs prefers over the common
  // dir. Naming the primary checkout instead sends the operator to fetch in a
  // directory whose FETCH_HEAD this guard never reads: they fetch, retry, and
  // get the identical refusal forever, with nothing in the message to explain
  // why. A guard whose remedy does not work is worse than one that stays quiet.
  // Every other case above has queueRoot === projectDir, which is exactly why
  // this went unnoticed — the two are only distinguishable in a linked worktree.
  {
    const primary = fixture();
    const linked = path.join(primary, "wt-session");
    mkdirSync(linked, { recursive: true });
    const listsLinked = () => `worktree ${primary}\nworktree ${linked}\n`;
    for (const [age, label] of [[31 * 60 * 1000, "stale"], [null, "unknowable"]]) {
      const verdict = evaluate(primary, {
        cwd: linked,
        gitWorktreeList: listsLinked,
        originFetchAge: () => age,
      });
      denies(verdict, linked,
        `the ${label}-fetch refusal names the worktree whose FETCH_HEAD it measured`);
      ok(!String(verdict.reason || "").includes(`in ${primary},`),
        `the ${label}-fetch refusal does not send the operator to the primary checkout`);
    }
  }

  // A FAILED worktree lookup must REFUSE, not fall back (Codex P1, PR #502).
  // resolveSessionWorktree() returns null both when the listing failed and when
  // it succeeded with no match, and only the second makes projectDir correct.
  // `git worktree list` used to be invoked twice — once for the proof dirs, once
  // for the queue root — so the FIRST call could succeed (accepting the reviewer
  // proof from the active worktree) while the SECOND transiently failed, silently
  // scanning the primary checkout for the queue. An older migration living only
  // in the session worktree was then invisible and the apply returned `allow`,
  // stranding it. Codex reproduced that sequence; the comment above the fallback
  // had claimed it "fails closed".
  {
    const root = fixture();
    const boom = () => { throw new Error("git worktree list timed out"); };
    denies(evaluate(root, { cwd: root, gitWorktreeList: boom }),
      "could not determine which checkout holds the migration queue",
      "a failed worktree listing refuses instead of scanning the primary checkout");

    // The listing is now memoised, so the two consumers cannot disagree: the
    // first-succeeds/second-fails sequence is unreachable because there is only
    // ever one call. Counting proves the race is closed structurally rather than
    // patched at one call site.
    let calls = 0;
    const countingList = () => { calls += 1; return ""; };
    evaluate(root, { cwd: root, gitWorktreeList: countingList });
    ok(calls === 1,
      `git worktree list is invoked exactly once per evaluation (was ${calls}) — the two consumers share one result`);
  }

  // ── THE ACTIVE CHECKOUT IS PART OF THE QUEUE (Codex P1, PR #502) ──────────
  // ship.md Step 5 applies a migration while it is still uncommitted and
  // unmerged. An origin/main-only listing cannot see an older SIBLING authored in
  // the same checkout, so the newer one applied clean and stranded it — the
  // defect this guard exists to prevent, in the guard's own normal workflow.
  {
    const root = fixture();
    mkdirSync(path.join(root, "supabase", "migrations"), { recursive: true });
    // Never committed, never merged, invisible to origin/main — and older.
    writeFileSync(
      path.join(root, "supabase", "migrations", "20260810120000_uncommitted_sibling.sql"),
      "select 1;\n", "utf8");
    denies(evaluate(root), "20260810120000_uncommitted_sibling",
      "an UNCOMMITTED older sibling in the working tree is part of the queue");
  }
}

// ── originFetchAgeMs resolves both checkout shapes ──────────────────────────
// A linked worktree's .git is a FILE pointing at .git/worktrees/<name>, and
// FETCH_HEAD lives in the COMMON dir two levels up. Getting this wrong returns
// null, which fails closed — safe, but it would refuse every apply from a
// worktree, and Mason runs dozens of them.
{
  const root = tempDir("crx-fetchage-");

  // Plain checkout: .git is a directory.
  const plain = path.join(root, "plain");
  mkdirSync(path.join(plain, ".git"), { recursive: true });
  writeFileSync(path.join(plain, ".git", "FETCH_HEAD"), "x\n", "utf8");
  const plainAge = originFetchAgeMs(plain, Date.now());
  ok(typeof plainAge === "number" && plainAge >= 0, "a plain checkout resolves FETCH_HEAD");

  // Linked worktree: .git is a file, FETCH_HEAD is in the common dir.
  const common = path.join(root, "common", ".git");
  mkdirSync(path.join(common, "worktrees", "wt"), { recursive: true });
  writeFileSync(path.join(common, "FETCH_HEAD"), "x\n", "utf8");
  const linked = path.join(root, "linked");
  mkdirSync(linked, { recursive: true });
  writeFileSync(path.join(linked, ".git"), `gitdir: ${path.join(common, "worktrees", "wt")}\n`, "utf8");
  const linkedAge = originFetchAgeMs(linked, Date.now());
  ok(typeof linkedAge === "number" && linkedAge >= 0, "a linked worktree resolves the COMMON FETCH_HEAD");

  // Never fetched → null, which the caller turns into a refusal.
  const bare = path.join(root, "never-fetched");
  mkdirSync(path.join(bare, ".git"), { recursive: true });
  ok(originFetchAgeMs(bare, Date.now()) === null, "a checkout that never fetched returns null");
  ok(originFetchAgeMs(path.join(root, "not-a-checkout"), Date.now()) === null,
    "a non-checkout returns null rather than throwing");
}

// ── CHECK 2: autopilot flag state ───────────────────────────────────────────
denies(evaluate(fixture({ autopilot: JSON.stringify({ expires: iso(-60 * 60 * 1000) }) })),
  "LAPSED", "EXPIRED autopilot flag parks ALL applies");
denies(evaluate(fixture({ autopilot: "{ not valid json" })),
  "LAPSED", "malformed autopilot flag parks ALL applies");

// ── CHECK 3: destructive content (every session since 2026-09-26) ───────────
const armed = () => JSON.stringify({ expires: iso(4 * 3600 * 1000) });
const DESTRUCTIVE = "DROP TABLE public.customers;\n";
const destructiveHash = createHash("sha256").update(DESTRUCTIVE).digest("hex");
const destructiveFixture = (autopilot) => fixture({
  autopilot,
  migrationFile: DESTRUCTIVE,
  proof: { migration: MIG, timestamp: iso(0), reviewers: ["rls-security-reviewer", "migration-drift-reviewer"], findings: "clean", queryHash: destructiveHash },
  codexProof: { ...goodCodex, queryHash: destructiveHash },
});
// Mason's autonomous-landing rule: destructive migrations are his. An UNARMED
// session used to let one through on the reviewer proof alone (the "in-chat OK"
// was prose); it is now refused for the agent, perfect proofs or not.
denies(evaluate(destructiveFixture(null), { query: DESTRUCTIVE }),
  "destructive statement", "UNARMED session refuses a destructive migration even with perfect proofs");
// There is NO agent-assertable override (Sol HIGH, 2026-09-26): an approval flag
// the agent can pass itself cannot prove Mason approved this exact migration. Any
// such input is ignored, armed or not.
for (const [label, autopilot] of [["UNARMED", null], ["ARMED", armed()]]) {
  denies(evaluate(destructiveFixture(autopilot), { query: DESTRUCTIVE, masonApprovedDestructive: true }),
    "destructive statement", `${label}: a self-asserted approval input is ignored — destructive SQL stays refused`);
}
// PERMISSIONS used to be Mason's (his 2026-09-26 "widening waits"). Since his
// 2026-11-11 "All but deletions" an access change lands on the normal proofs and
// a ready PR, armed or not, with no approval.
{
  const WIDENING = "GRANT SELECT ON public.customers TO anon;\n";
  const wideningHash = createHash("sha256").update(WIDENING).digest("hex");
  const wideningFixture = (autopilot) => fixture({
    autopilot,
    migrationFile: WIDENING,
    proof: { migration: MIG, timestamp: iso(0), reviewers: ["rls-security-reviewer", "migration-drift-reviewer"], findings: "clean", queryHash: wideningHash },
    codexProof: { ...goodCodex, queryHash: wideningHash },
  });
  for (const [label, autopilot] of [["UNARMED", null], ["ARMED", armed()]]) {
    allows(evaluate(wideningFixture(autopilot), { query: WIDENING, landingGate: () => ({ ok: true }) }),
      `${label}: a GRANT to anon applies with perfect proofs and a ready PR (no approval since 2026-11-11)`);
    denies(evaluate(wideningFixture(autopilot), { query: WIDENING, landingGate: () => ({ ok: false, reason: "MIGRATION LANDING GATE: not merge-ready" }) }),
      "not merge-ready", `${label}: a GRANT to anon still waits for a merge-ready PR`);
  }
  // The routine lock-down on a function the same migration creates passes this
  // check and reaches the next one.
  const ROUTINE_SQL = "CREATE FUNCTION public.f(p uuid) RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;\n" +
    "REVOKE ALL ON FUNCTION public.f(uuid) FROM PUBLIC, anon;\nGRANT EXECUTE ON FUNCTION public.f(uuid) TO authenticated;\n";
  const routineHash = createHash("sha256").update(ROUTINE_SQL).digest("hex");
  allows(evaluate(fixture({
    migrationFile: ROUTINE_SQL,
    proof: { migration: MIG, timestamp: iso(0), reviewers: ["rls-security-reviewer", "migration-drift-reviewer"], findings: "clean", queryHash: routineHash },
    codexProof: { ...goodCodex, queryHash: routineHash },
  }), { query: ROUTINE_SQL, landingGate: () => ({ ok: true }) }),
    "routine lock-down on a new function applies with perfect proofs and a ready PR");

  // Overwriting existing rows waited for Mason from 2026-09-27 ("Data rewrites
  // wait") until his 2026-11-11 "All but deletions": it now lands on the proofs.
  const REWRITE = "UPDATE public.invoices SET total_amount_cents = 0;\n";
  const rewriteHash = createHash("sha256").update(REWRITE).digest("hex");
  allows(evaluate(fixture({
    migrationFile: REWRITE,
    proof: { migration: MIG, timestamp: iso(0), reviewers: ["rls-security-reviewer", "migration-drift-reviewer"], findings: "clean", queryHash: rewriteHash },
    codexProof: { ...goodCodex, queryHash: rewriteHash },
  }), { query: REWRITE, landingGate: () => ({ ok: true }) }),
    "an UPDATE of existing rows applies with perfect proofs and a ready PR (no approval since 2026-11-11)");

  // Sol round 10: the gate reads the migration HISTORY beside the file. An
  // earlier (already applied) migration locked f away from authenticated, so
  // replacing f and granting it to authenticated is refused; the same SQL with no
  // such history is the routine lock-down of a new function.
  const REPLACE_SQL = "CREATE OR REPLACE FUNCTION public.f(p uuid) RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;\n" +
    "REVOKE ALL ON FUNCTION public.f(uuid) FROM PUBLIC, anon;\nGRANT EXECUTE ON FUNCTION public.f(uuid) TO authenticated;\n";
  const replaceHash = createHash("sha256").update(REPLACE_SQL).digest("hex");
  const replaceFixture = (earlier) => {
    const root = fixture({
      migrationFile: REPLACE_SQL,
      proof: { migration: MIG, timestamp: iso(0), reviewers: ["rls-security-reviewer", "migration-drift-reviewer"], findings: "clean", queryHash: replaceHash },
      codexProof: { ...goodCodex, queryHash: replaceHash },
    });
    // Named after the snapshot's applied baseline, so the pending-set check has nothing older waiting.
    if (earlier) writeFileSync(path.join(root, "supabase", "migrations", "20260101000000_baseline.sql"), earlier, "utf8");
    return root;
  };
  allows(evaluate(replaceFixture("CREATE FUNCTION public.f(p uuid) RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;\n" +
    "REVOKE ALL ON FUNCTION public.f(uuid) FROM PUBLIC, anon, authenticated;\n"), { query: REPLACE_SQL, landingGate: () => ({ ok: true }) }),
    "replacing a locked-down function and granting it to authenticated now lands on the proofs (2026-11-11)");
  allows(evaluate(replaceFixture(null), { query: REPLACE_SQL, landingGate: () => ({ ok: true }) }),
    "the same replace with no earlier definition is a new function's routine lock-down");
}
denies(
  evaluate(
    fixture({
      autopilot: armed(),
      migrationFile: DESTRUCTIVE,
      proof: { migration: MIG, timestamp: iso(0), reviewers: ["rls-security-reviewer", "migration-drift-reviewer"], findings: "clean", queryHash: destructiveHash },
      codexProof: { ...goodCodex, queryHash: destructiveHash },
    }),
    { query: DESTRUCTIVE }),
  "destructive statement", "armed run refuses a destructive migration even with a perfect proof");
const ESCAPED_DESTRUCTIVE = "COMMENT ON TABLE public.customers IS E'escaped\\' quote /*'; DELETE FROM public.customers;";
const escapedDestructiveHash = createHash("sha256").update(ESCAPED_DESTRUCTIVE).digest("hex");
denies(
  evaluate(
    fixture({
      autopilot: armed(),
      migrationFile: ESCAPED_DESTRUCTIVE,
      proof: { migration: MIG, timestamp: iso(0), reviewers: ["rls-security-reviewer", "migration-drift-reviewer"], findings: "clean", queryHash: escapedDestructiveHash },
      codexProof: { ...goodCodex, queryHash: escapedDestructiveHash },
    }),
    { query: ESCAPED_DESTRUCTIVE }),
  "destructive statement", "armed run refuses DELETE after an escaped E-string even with perfect proof");
const ESCAPED_DOLLAR_QUOTE_DESTRUCTIVE = "COMMENT ON TABLE public.customers IS E'foo\\' AS $x$ junk'; DELETE FROM public.customers; -- $x$\nSELECT 1;";
const escapedDollarQuoteDestructiveHash = createHash("sha256").update(ESCAPED_DOLLAR_QUOTE_DESTRUCTIVE).digest("hex");
denies(
  evaluate(
    fixture({
      autopilot: armed(),
      migrationFile: ESCAPED_DOLLAR_QUOTE_DESTRUCTIVE,
      proof: { migration: MIG, timestamp: iso(0), reviewers: ["rls-security-reviewer", "migration-drift-reviewer"], findings: "clean", queryHash: escapedDollarQuoteDestructiveHash },
      codexProof: { ...goodCodex, queryHash: escapedDollarQuoteDestructiveHash },
    }),
    { query: ESCAPED_DOLLAR_QUOTE_DESTRUCTIVE }),
  "destructive statement", "armed run refuses DELETE after a dollar-quote marker inside an escaped E-string");

// ── CHECK 4: reviewer proof ─────────────────────────────────────────────────
denies(evaluate(fixture({ proof: null })), "without subagent review proof",
  "no reviewer proof at all");
denies(evaluate(fixture({ proof: { migration: MIG, timestamp: iso(-25 * 60 * 60 * 1000), reviewers: ["rls-security-reviewer", "migration-drift-reviewer"], findings: "clean", queryHash: HASH } })),
  "without subagent review proof", "reviewer proof older than 24 hours");
// The 24-hour window is real, not just a looser refusal (Luna, PR #1196): two-hour-old
// reviewer and Sol proofs, refused under the old 30 minutes, are accepted.
allows(evaluate(fixture({
  proof: { migration: MIG, timestamp: iso(-2 * 60 * 60 * 1000), reviewers: ["rls-security-reviewer", "migration-drift-reviewer"], findings: "clean", queryHash: HASH },
  codexProof: { ...goodCodex, timestamp: iso(-2 * 60 * 60 * 1000) },
})), "two-hour-old reviewer and Sol apply proofs are accepted (Mason, 2026-10-29)");
denies(evaluate(fixture({ proof: { migration: MIG, timestamp: iso(60 * 60 * 1000), reviewers: ["rls-security-reviewer", "migration-drift-reviewer"], findings: "clean", queryHash: HASH } })),
  "without subagent review proof", "FUTURE-dated reviewer proof is not 'fresh forever'");
denies(evaluate(fixture({ proof: { migration: MIG, timestamp: iso(0), reviewers: ["rls-security-reviewer", "migration-drift-reviewer"], findings: "blockers", queryHash: HASH } })),
  "without subagent review proof", "reviewer proof whose findings are not clean/blockers-fixed");
// The edited-after-review case: proof is fresh and clean but bound to other SQL.
// Since 2026-09-26 every session gets the specific "not content-bound" refusal the
// armed path always gave, instead of the generic missing-proof one.
denies(evaluate(fixture({ proof: { migration: MIG, timestamp: iso(0), reviewers: ["rls-security-reviewer", "migration-drift-reviewer"], findings: "clean", queryHash: "0".repeat(64) } })),
  "not content-bound", "reviewer proof bound to DIFFERENT SQL (edited after review)");

// ── CHECK 5: content binding, reviewers, Codex gate ─────────────────────────
// Hands-free only until 2026-09-26; Mason's autonomous-landing rule made them the
// rule in EVERY session. The unarmed half below is the new behaviour; the armed
// cases that follow it are unchanged.
allows(evaluate(fixture({ autopilot: armed(), codexProof: goodCodex })),
  "known-good ARMED fixture is allowed");
for (const [label, autopilot] of [["UNARMED", null], ["ARMED", armed()]]) {
  denies(evaluate(fixture({ autopilot, codexProof: null })),
    "Sol high-effort gate", `${label}: no Codex proof file is refused`);
  denies(evaluate(fixture({ autopilot, codexProof: { ...goodCodex, verdict: "blockers" } })),
    "Sol high-effort gate", `${label}: a non-clean Codex verdict is refused`);
  denies(evaluate(fixture({ autopilot, codexProof: { ...goodCodex, queryHash: "0".repeat(64) } })),
    "Sol high-effort gate", `${label}: a Codex proof bound to different SQL is refused`);
  denies(evaluate(fixture({ autopilot, codexProof: { ...goodCodex, model: "gpt-6-luna" } })),
    "Sol high-effort gate", `${label}: a non-Sol Codex proof is refused`);
  denies(evaluate(fixture({ autopilot, codexProof: { ...goodCodex, reasoning_effort: "medium" } })),
    "Sol high-effort gate", `${label}: the wrong reasoning effort is refused`);
  denies(evaluate(fixture({ autopilot, codexProof: { ...goodCodex, timestamp: iso(-25 * 60 * 60 * 1000) } })),
    "Sol high-effort gate", `${label}: a stale (>24 h) Codex proof is refused`);
  denies(evaluate(fixture({ autopilot, codexProof: { ...goodCodex, timestamp: iso(60 * 60 * 1000) } })),
    "Sol high-effort gate", `${label}: a FUTURE-dated Codex proof is refused`);
  denies(
    evaluate(fixture({
      autopilot,
      proof: { migration: MIG, timestamp: iso(0), reviewers: ["rls-security-reviewer"], findings: "clean", queryHash: HASH },
    })),
    "does not record the required reviewers", `${label}: only one reviewer named is refused`);
  denies(
    evaluate(fixture({
      autopilot,
      proof: { migration: MIG, timestamp: iso(0), reviewers: ["rls-security-reviewer", "migration-drift-reviewer"], findings: "clean", queryHash: "0".repeat(64) },
    })),
    "not content-bound", `${label}: a reviewer proof bound to different SQL is refused`);
}

denies(
  evaluate(fixture({
    autopilot: armed(),
    proof: { migration: MIG, timestamp: iso(0), reviewers: ["rls-security-reviewer", "migration-drift-reviewer"], findings: "clean" },
    codexProof: goodCodex,
  })),
  "not content-bound", "armed run refuses a reviewer proof with no queryHash");

denies(
  evaluate(fixture({
    autopilot: armed(),
    proof: { migration: MIG, timestamp: iso(0), reviewers: ["rls-security-reviewer", "migration-drift-reviewer"], findings: "clean", queryHash: "0".repeat(64) },
    codexProof: goodCodex,
  })),
  "not content-bound", "armed run identifies a reviewer proof bound to different SQL");

denies(
  evaluate(fixture({
    autopilot: armed(),
    proof: { migration: MIG, timestamp: iso(0), reviewers: ["rls-security-reviewer"], findings: "clean", queryHash: HASH },
    codexProof: goodCodex,
  })),
  "does not record the required reviewers", "armed run refuses when only one reviewer is named");

denies(evaluate(fixture({ autopilot: armed(), codexProof: null })),
  "Sol high-effort gate", "armed run refuses with no Codex proof file");
denies(evaluate(fixture({ autopilot: armed(), codexProof: { ...goodCodex, verdict: "blockers" } })),
  "Sol high-effort gate", "armed run refuses a non-clean Codex verdict");
denies(evaluate(fixture({ autopilot: armed(), codexProof: { ...goodCodex, queryHash: "0".repeat(64) } })),
  "Sol high-effort gate", "armed run refuses a Codex proof bound to different SQL");
denies(evaluate(fixture({ autopilot: armed(), codexProof: { ...goodCodex, model: "gpt-6-luna" } })),
  "Sol high-effort gate", "armed run refuses the wrong Codex model");
denies(evaluate(fixture({ autopilot: armed(), codexProof: { ...goodCodex, model: "gpt-6-sol" } })),
  "Sol high-effort gate", "a proof from the retired gpt-6-sol pin no longer counts (moved to gpt-6.2-sol 2026-11-18)");
denies(evaluate(fixture({ autopilot: armed(), codexProof: { ...goodCodex, reasoning_effort: "medium" } })),
  "Sol high-effort gate", "armed run refuses the wrong reasoning effort");
denies(evaluate(fixture({ autopilot: armed(), codexProof: { ...goodCodex, timestamp: iso(-25 * 60 * 60 * 1000) } })),
  "Sol high-effort gate", "armed run refuses a stale Codex proof");
denies(evaluate(fixture({ autopilot: armed(), codexProof: { ...goodCodex, timestamp: iso(60 * 60 * 1000) } })),
  "Sol high-effort gate", "armed run refuses a FUTURE-dated Codex proof");

// ── The second door must not be a weaker door ───────────────────────────────
// Same inputs the PreToolUse hook would pass vs. what apply-migration-file.mjs
// passes: identical verdicts, because it is the same function. Guards against a
// future refactor quietly special-casing one caller.
{
  const root = fixture();
  const viaHookShape = evaluate(root);
  const viaScriptShape = evaluateMigrationApply({ landingGate: landingOk,
    name: MIG, query: SQL, projectId: "rhyzpcqhnizqbxphqdkr",
    projectDir: root, cwd: root, gitWorktreeList: noWorktrees,
    gitTrackedMigrations: onlyThisMigration,
    originFetchAge: () => 0,
  });
  ok(viaHookShape.decision === viaScriptShape.decision, "both doors reach the identical verdict");
}

// ── THE SECOND DOOR ITSELF: scripts/apply-migration-file.mjs ────────────────
// The lib cases above prove the RULES. These prove the file-bytes caller obeys
// them: that it refuses when the gate refuses, and — the branch that actually
// matters — that on a PASSING gate it stops at the edge without transmitting
// unless --confirm was given. A dry run that silently applied would be the worst
// possible bug in this script, so it gets an explicit assertion.
{
  const scriptPath = path.resolve(__scriptsDir, "apply-migration-file.mjs");

  const runScript = (root, args = []) => {
    const migFile = path.join(root, "supabase", "migrations", `${MIG}.sql`);
    return spawnSync(process.execPath, [scriptPath, migFile, ...args], {
      encoding: "utf8",
      env: cleanEnv({ CLAUDE_PROJECT_DIR: root, SUPABASE_ACCESS_TOKEN: "" }),
    });
  };

  // Every LOCAL check passes here, but the fixture has no pull request on GitHub,
  // so since 2026-09-26 the real landing gate (migration-landing-gate-lib.mjs)
  // refuses — the script really runs it, with no injection point. The refusal
  // reason proves everything before it passed; and nothing is transmitted.
  const okRoot = fixture();
  mkdirSync(path.join(okRoot, "supabase", "migrations"), { recursive: true });
  writeFileSync(path.join(okRoot, "supabase", "migrations", `${MIG}.sql`), SQL, "utf8");
  makeOriginMain(okRoot);
  const dry = runScript(okRoot);
  ok(dry.status === 2, `a migration whose PR is not ready is refused even on a dry run (got ${dry.status}: ${dry.stderr})`);
  ok(dry.stderr.includes("MIGRATION LANDING GATE"), "the refusal is the PR landing gate — every local check before it passed");
  ok(!dry.stdout.includes("Transmitting"), "the refused dry run does NOT transmit");
  ok(!dry.stdout.includes("APPLY OK"), "the refused dry run does not report an apply");
  const confirmed = runScript(okRoot, ["--confirm"]);
  ok(confirmed.status === 2 && confirmed.stderr.includes("MIGRATION LANDING GATE"),
    "--confirm cannot override the landing gate");
  ok(!confirmed.stdout.includes("Transmitting"), "--confirm on a not-ready PR never transmits");

  // Gate refuses → the script refuses too, non-zero, and never reaches the network.
  const badRoot = fixture({ proof: null });
  mkdirSync(path.join(badRoot, "supabase", "migrations"), { recursive: true });
  writeFileSync(path.join(badRoot, "supabase", "migrations", `${MIG}.sql`), SQL, "utf8");
  makeOriginMain(badRoot);
  const refused = runScript(badRoot);
  ok(refused.status === 2, `refused apply exits 2 (got ${refused.status})`);
  ok(refused.stderr.includes("APPLY GATE REFUSED"), "refusal is reported as a gate refusal");
  ok(!refused.stdout.includes("Transmitting"), "a refused apply never transmits");

  // Even WITH --confirm, a refused gate must not transmit.
  const refusedConfirm = runScript(badRoot, ["--confirm"]);
  ok(refusedConfirm.status === 2, "--confirm does not override a gate refusal");
  ok(!refusedConfirm.stdout.includes("Transmitting"), "--confirm on a refused gate never transmits");

  // --project is refused outright. The snapshot, the proofs and the autopilot flag
  // are all checkout-wide and assume ONE project; pointing this script at another
  // ref would overwrite the snapshot production ordering is judged against with a
  // foreign ledger, and CRX-local proofs would authorize a target they never
  // reviewed. (Codex P1, PR #460 round 4.)
  const otherProject = runScript(okRoot, ["--project", "someotherprojectref"]);
  ok(otherProject.status === 1, `--project is refused (got ${otherProject.status})`);
  ok(otherProject.stderr.includes("--project is not supported"), "the refusal names the flag");
  ok(!otherProject.stdout.includes("Transmitting"), "--project never reaches transmission");
  const otherProjectConfirm = runScript(okRoot, ["--project", "someotherprojectref", "--confirm"]);
  ok(otherProjectConfirm.status === 1, "--project is refused even with --confirm");

  // --name is refused for the same reason: it was caller-controlled input that TWO
  // checks trusted. An alias like `99999999999999_alias_<oldstamp>_old_migration`
  // still matches the reviewer proof by substring, while the ordering gate reads the
  // FIRST 14-digit stamp and rules the stale SQL newer than everything applied —
  // the out-of-order replay the gate exists to stop. (Codex P1, PR #460 round 5.)
  const aliased = runScript(okRoot, ["--name", `99999999999999_alias_${MIG}`]);
  ok(aliased.status === 1, `--name is refused (got ${aliased.status})`);
  ok(aliased.stderr.includes("--name is not supported"), "the refusal names the flag");
  ok(!aliased.stdout.includes("Transmitting"), "--name never reaches transmission");
  const aliasedConfirm = runScript(okRoot, ["--name", `99999999999999_alias_${MIG}`, "--confirm"]);
  ok(aliasedConfirm.status === 1, "--name is refused even with --confirm");
  // `argv.includes` matched only a standalone token, so the `=` spelling slipped
  // through; and the check ran after file resolution, so a missing file reported a
  // path error instead of the refusal. (CodeRabbit, PR #470.)
  const aliasedEquals = runScript(okRoot, [`--name=99999999999999_alias_${MIG}`]);
  ok(aliasedEquals.status === 1, "--name=alias is refused too");
  ok(aliasedEquals.stderr.includes("--name is not supported"), "the = spelling gets the same refusal");
  const projectEquals = runScript(okRoot, ["--project=someotherref"]);
  ok(projectEquals.status === 1, "--project=ref is refused too");
  const nameNoFile = spawnSync(process.execPath, [
    path.resolve(__scriptsDir, "apply-migration-file.mjs"), "--name", "whatever",
  ], { encoding: "utf8", env: cleanEnv({ CLAUDE_PROJECT_DIR: okRoot, SUPABASE_ACCESS_TOKEN: "" }) });
  ok(nameNoFile.stderr.includes("--name is not supported"),
    "the flag refusal fires BEFORE file resolution, not a path error");

  // REMOVING THE FLAG WAS HALF A FIX. The filename is caller-controlled too: copy an
  // old reviewed migration to `99999999999999_alias_<old-name>.sql` and the proof
  // still matches by substring, the queryHash still matches, and ordering reads the
  // alias's FIRST stamp as newest. Codex reproduced the full replay (P1, PR #470).
  // A canonical name — exactly one 14-digit stamp, at the start — kills it by
  // construction, because an alias needs a second stamp to carry the original name.
  {
    const aliasRoot = fixture();
    mkdirSync(path.join(aliasRoot, "supabase", "migrations"), { recursive: true });
    const aliasName = `99999999999999_alias_${MIG}`;
    writeFileSync(path.join(aliasRoot, "supabase", "migrations", `${aliasName}.sql`), SQL, "utf8");
    const res = spawnSync(process.execPath, [
      path.resolve(__scriptsDir, "apply-migration-file.mjs"),
      path.join(aliasRoot, "supabase", "migrations", `${aliasName}.sql`),
      "--confirm",
    ], { encoding: "utf8", env: cleanEnv({ CLAUDE_PROJECT_DIR: aliasRoot, SUPABASE_ACCESS_TOKEN: "" }) });
    ok(res.status === 1, `an aliased FILENAME is refused (got ${res.status})`);
    ok(res.stderr.includes("not a canonical migration name"), "the refusal names the canonical-name rule");
    ok(!res.stdout.includes("Transmitting"), "an aliased filename never transmits");
    ok(existsSync(path.join(aliasRoot, ".claude", "session-state", "applied-migrations.json")),
      "a refused aliased filename leaves the snapshot intact");
  }
  // A real repository migration name still passes the canonical-name rule: the
  // fixture above got all the way to the LAST gate (the PR landing gate).
  ok(dry.stderr.includes("MIGRATION LANDING GATE") && !dry.stderr.includes("not a canonical migration name"),
    "the canonical-name rule does not reject a real migration filename");

  // ROUND 7: the stamp-count rule closed a SHAPE, not the mechanism. A legacy
  // 8-digit name (`20260210_fix_rls_critical_issues`) aliased to
  // `99999999999999_alias_20260210_fix_rls_critical_issues` has exactly ONE 14-digit
  // stamp, so it passed — while substring proof-matching still handed it the old
  // migration's proof. Codex reproduced APPLY GATE PASSED. Exact proof-name equality
  // is the actual fix.
  {
    const legacy = "20260210_fix_rls_critical_issues";
    const alias = `99999999999999_alias_${legacy}`;
    const legacySql = "ALTER TABLE public.t ENABLE ROW LEVEL SECURITY;\n";
    const legacyHash = createHash("sha256").update(legacySql).digest("hex");
    const root = tempDir("crx-alias8-");
    const stateDir = path.join(root, ".claude", "session-state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path.join(stateDir, "applied-migrations.json"),
      JSON.stringify({ captured_at: iso(0), applied: [{ version: "20270101000000", name: "20270101000000_much_newer" }] }), "utf8");
    mkdirSync(path.join(root, "supabase", "baselines"), { recursive: true });
    writeFileSync(path.join(root, "supabase", "baselines", "manifest.json"),
      JSON.stringify({ format_version: 3, migrations_high_water: "20260727174805" }), "utf8");
    // Nothing older is waiting here; this block is about proof-name matching.
    const aliasTracked = () => `supabase/migrations/${alias}.sql\n`;
    // A genuine, fresh, clean proof for the LEGACY migration — nothing forged.
    writeFileSync(path.join(stateDir, `migration-review-${legacy}.json`),
      JSON.stringify({ migration: legacy, timestamp: iso(0), reviewers: ["rls-security-reviewer", "migration-drift-reviewer"], findings: "clean", queryHash: legacyHash }), "utf8");
    // The alias file is written to the PERMITTED directory on purpose. That is
    // literally what the PR #470 attack did — `cp <reviewed>.sql <alias>.sql` — so
    // source provenance alone does NOT stop it, and these cases must keep proving
    // that exact proof-name matching is the thing doing the work. Without the file
    // here, every assertion below would pass for the wrong reason.
    mkdirSync(path.join(root, "supabase", "migrations"), { recursive: true });
    writeFileSync(path.join(root, "supabase", "migrations", `${alias}.sql`), legacySql, "utf8");
    writeFileSync(path.join(root, "supabase", "migrations", `${legacy}.sql`), legacySql, "utf8");
    // Since 2026-09-26 every apply also needs a Sol proof keyed by the APPLIED name.
    // Supplying one for the alias keeps these cases about reviewer-proof NAME
    // matching; without it the Codex gate would refuse first and they would pass
    // for the wrong reason.
    writeFileSync(path.join(stateDir, `codex-review-mig-${alias.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80)}.json`),
      JSON.stringify({ ...goodCodex, queryHash: legacyHash }), "utf8");

    // FIXED (PR: exact proof-name on the MCP path). requireExactProofName now
    // DEFAULTS to true, so the hook — which passes no such flag — refuses the alias.
    // This assertion used to read "substring matching DOES let the alias inherit the
    // proof (the bug)" and was a characterization test for a known-open hole.
    const byDefault = evaluateMigrationApply({ landingGate: landingOk,
      name: alias, query: legacySql, projectId: "rhyzpcqhnizqbxphqdkr",
      projectDir: root, cwd: root, gitWorktreeList: noWorktrees,
      gitTrackedMigrations: aliasTracked,
      originFetchAge: () => 0,
    });
    denies(byDefault, "without subagent review proof", "the DEFAULT now refuses the aliased legacy name (was the bug)");

    // The lenient mode still behaves the old way when a caller explicitly opts in.
    // Kept deliberately: it documents WHY the default was flipped, and it fails loudly
    // if anyone ever reintroduces substring matching as the default.
    const lenient = evaluateMigrationApply({ landingGate: landingOk,
      name: alias, query: legacySql, projectId: "rhyzpcqhnizqbxphqdkr",
      projectDir: root, cwd: root, gitWorktreeList: noWorktrees,
      gitTrackedMigrations: aliasTracked,
      originFetchAge: () => 0,
      requireExactProofName: false,
    });
    ok(lenient.decision === "allow", "opt-in substring matching is still the vulnerable behaviour (no longer the default)");

    // Exact matching refuses it.
    const strict = evaluateMigrationApply({ landingGate: landingOk,
      name: alias, query: legacySql, projectId: "rhyzpcqhnizqbxphqdkr",
      projectDir: root, cwd: root, gitWorktreeList: noWorktrees,
      gitTrackedMigrations: aliasTracked,
      originFetchAge: () => 0,
      requireExactProofName: true,
    });
    denies(strict, "without subagent review proof", "exact proof-name matching refuses the aliased legacy name");

    // Worth stating plainly, because it sharpens the bug: the legacy name cannot be
    // applied HONESTLY either — the ordering guard refuses any candidate without a
    // 14-digit stamp. So the only thing its proof was ever good for was being
    // inherited by an alias that DID carry one. Exact matching removes that.
    const honest = evaluateMigrationApply({ landingGate: landingOk,
      name: legacy, query: legacySql, projectId: "rhyzpcqhnizqbxphqdkr",
      projectDir: root, cwd: root, gitWorktreeList: noWorktrees,
      gitTrackedMigrations: aliasTracked,
      originFetchAge: () => 0,
      requireExactProofName: true,
    });
    denies(honest, "MIGRATION ORDERING GUARD",
      "the legacy 8-digit name is refused by ordering regardless — its proof was only ever useful to an alias");

    // Exact matching must not break the ordinary case: a canonical name whose proof
    // names it exactly still passes.
    allows(evaluate(fixture(), { requireExactProofName: true }),
      "exact proof-name matching still allows a normal, correctly-named migration");
  }
  // The derived name still works — the removal must not break the normal path.
  ok(dry.stdout.includes(`migration : ${MIG}`), "the ledger name is derived from the filename");

  // AN OUT-OF-TREE COPY WITH IDENTICAL BYTES IS NOT THE APPROVED FILE.
  // (CodeRabbit, PR #533.) Content binding already refuses a copy whose content
  // DIFFERS, so this is hardening rather than a demonstrated bypass — the bytes
  // that would run were identical either way. It is closed anyway so that
  // "apply this file" and "apply the reviewed migration" cannot be two different
  // statements that merely happen to agree.
  {
    const okRoot2 = fixture();
    mkdirSync(path.join(okRoot2, "supabase", "migrations"), { recursive: true });
    writeFileSync(path.join(okRoot2, "supabase", "migrations", `${MIG}.sql`), SQL, "utf8");
    // The merged gate also runs the pending-set preflight, which needs a real
    // origin/main and a FETCH_HEAD in the fixture. Without it the mirror assertion
    // below fails for that reason instead of the identity rule it is testing.
    makeOriginMain(okRoot2);
    const outside = tempDir("crx-copy-");
    const copy = path.join(outside, `${MIG}.sql`);
    writeFileSync(copy, SQL, "utf8");
    const res = spawnSync(process.execPath, [scriptPath, copy, "--confirm"], {
      encoding: "utf8",
      env: cleanEnv({ CLAUDE_PROJECT_DIR: okRoot2, SUPABASE_ACCESS_TOKEN: "" }),
    });
    ok(res.status === 2, `an identical-content copy outside the checkout is refused (got ${res.status})`);
    ok(res.stderr.includes("it is not that file"),
      "the refusal says the passed file is not the approved artifact");
    ok(!res.stdout.includes("Transmitting"), "an out-of-tree copy never transmits");
    // Load-bearing pair: the repository file itself still applies, so the rule is
    // about identity and not about refusing everything.
    const realFile = path.join(okRoot2, "supabase", "migrations", `${MIG}.sql`);
    const viaRepo = spawnSync(process.execPath, [scriptPath, realFile], {
      encoding: "utf8",
      env: cleanEnv({ CLAUDE_PROJECT_DIR: okRoot2, SUPABASE_ACCESS_TOKEN: "" }),
    });
    // With no pull request in the fixture the LAST gate (PR landing) refuses — which
    // is exactly the proof that the identity rule itself passed this file.
    ok(viaRepo.stderr.includes("MIGRATION LANDING GATE") && !viaRepo.stderr.includes("it is not that file"),
      `the repository file itself passes the identity rule and reaches the last gate (got ${viaRepo.status}: ${viaRepo.stderr})`);
  }

  // SOURCE PROVENANCE THROUGH THE FILE-BYTES DOOR. This script takes a PATH, and
  // the canonical-name rule above only constrains what the file is CALLED — so it
  // would read a parked or REJECTED draft out of scripts/.staging-migrations/ as
  // long as the filename looked right. The name is canonical and the proof matches
  // the bytes; only the location is wrong.
  {
    const parkedRoot = fixture({ migrationFile: null });
    const parkedDir = path.join(parkedRoot, "scripts", ".staging-migrations");
    mkdirSync(parkedDir, { recursive: true });
    const parkedFile = path.join(parkedDir, `${MIG}.sql`);
    writeFileSync(parkedFile, SQL, "utf8");
    const res = spawnSync(process.execPath, [scriptPath, parkedFile, "--confirm"], {
      encoding: "utf8",
      env: cleanEnv({ CLAUDE_PROJECT_DIR: parkedRoot, SUPABASE_ACCESS_TOKEN: "" }),
    });
    ok(res.status === 2, `a parked migration file is refused (got ${res.status})`);
    ok(res.stderr.includes("NOT A PERMITTED MIGRATION SOURCE"),
      "the refusal names the source rule, not a proof or ordering problem");
    ok(!res.stdout.includes("Transmitting"), "a parked migration file never transmits");
    ok(!res.stdout.includes("APPLY GATE PASSED"), "a parked file does not reach the gate's pass message");

    // The same bytes under the same name, moved into the permitted directory,
    // apply normally — the rule is about location, and it must not be refusing
    // everything. This is the honest way to ship a parked migration.
    mkdirSync(path.join(parkedRoot, "supabase", "migrations"), { recursive: true });
    const permittedFile = path.join(parkedRoot, "supabase", "migrations", `${MIG}.sql`);
    writeFileSync(permittedFile, SQL, "utf8");
    makeOriginMain(parkedRoot); // merged gate also runs the pending-set preflight
    const moved = spawnSync(process.execPath, [scriptPath, permittedFile], {
      encoding: "utf8",
      env: cleanEnv({ CLAUDE_PROJECT_DIR: parkedRoot, SUPABASE_ACCESS_TOKEN: "" }),
    });
    ok(moved.stderr.includes("MIGRATION LANDING GATE") && !moved.stderr.includes("NOT A PERMITTED MIGRATION SOURCE"),
      `the same migration under supabase/migrations/ passes the source rule and reaches the last gate (got ${moved.status}: ${moved.stderr})`);
  }
}

// ── SOURCE PROVENANCE ───────────────────────────────────────────────────────
// The gap CodeRabbit flagged on PR #525: every other check reasons about
// caller-supplied values, so nothing ever asked whether the SQL is a migration
// this repository actually holds. Parked/rejected SQL submitted under a
// canonical-looking name, with proofs minted against that same text, satisfied
// every binding — because the bindings all agreed with each other and none of
// them was anchored to disk.
//
// Attack cases are seeded from the pinned alias cases above, per the 2026-08-31
// bash-safety lesson: three hand-written parsers each opened a real bypass before
// an allowlist held, and each round's suite was green over the next round's hole.
{
  const PARKED_SQL = "CREATE OR REPLACE FUNCTION public.enforce_global_ledger_order() RETURNS trigger AS $$ BEGIN RETURN NEW; END $$ LANGUAGE plpgsql;\n";
  const parkedHash = createHash("sha256").update(PARKED_SQL).digest("hex");
  // A perfect, self-consistent proof set for the parked body under a canonical
  // name. Nothing here is forged or malformed — that is the whole point.
  const parkedProof = {
    migration: MIG,
    timestamp: iso(0),
    reviewers: ["rls-security-reviewer", "migration-drift-reviewer"],
    findings: "clean",
    queryHash: parkedHash,
  };

  // THE HEADLINE CASE. The body is parked; the name is canonical; the proofs are
  // internally consistent. Before this rule every check passed.
  denies(
    evaluate(fixture({ migrationFile: null, proof: parkedProof }), { query: PARKED_SQL }),
    "MIGRATION SOURCE GUARD",
    "parked SQL under a canonical name with matching proofs is refused — the pre-existing PR #525 gap");
  denies(
    evaluate(fixture({ migrationFile: null, proof: parkedProof }), { query: PARKED_SQL }),
    "no such file exists in the permitted directory",
    "the refusal says the SQL is not a migration this repository holds");

  // Same, ARMED and fully proved — a complete hands-free evidence set must not
  // buy provenance. This is the state an unattended run would actually be in.
  denies(
    evaluate(fixture({
      migrationFile: null,
      autopilot: armed(),
      proof: parkedProof,
      codexProof: { ...goodCodex, queryHash: parkedHash },
    }), { query: PARKED_SQL }),
    "MIGRATION SOURCE GUARD",
    "an armed run with reviewer AND Codex proofs still cannot apply SQL that is not in the repository");

  // NAME/BODY DISAGREEMENT. The file exists under this name, but holds different
  // SQL — the apply is presenting one migration's identity with another's body.
  // Content binding would also refuse this; provenance refuses it earlier and says
  // why, and the two are independent.
  denies(
    evaluate(fixture({ proof: parkedProof }), { query: PARKED_SQL }),
    "its content is not the SQL being transmitted",
    "a real repository filename cannot lend its identity to a different body");

  // THE PARKED DIRECTORY IS NOT A SOURCE. Written where parked migrations really
  // live, under its real name, with a matching proof. scripts/.staging-migrations/
  // is never named by the rule — it fails because it is not the permitted
  // directory, which is what makes this an allowlist rather than a blocklist.
  {
    const parkedName = "20260827223000_enforce_global_migration_ledger_order";
    const root = fixture({
      migrationFile: null,
      proof: { ...parkedProof, migration: parkedName },
    });
    mkdirSync(path.join(root, "scripts", ".staging-migrations"), { recursive: true });
    writeFileSync(path.join(root, "scripts", ".staging-migrations", `${parkedName}.sql`), PARKED_SQL, "utf8");
    denies(
      evaluateMigrationApply({ landingGate: landingOk,
        name: parkedName, query: PARKED_SQL, projectId: "rhyzpcqhnizqbxphqdkr",
        projectDir: root, cwd: root, gitWorktreeList: noWorktrees,
      }),
      "MIGRATION SOURCE GUARD",
      "a migration parked in scripts/.staging-migrations/ cannot be applied from there");

    // And the suffix spellings a blocklist would have had to enumerate one at a
    // time. None of these is special-cased anywhere in the rule.
    for (const suffix of [".REJECTED", ".rejected", ".REJECTED.sql", ".bak", ".sql.REJECTED"]) {
      writeFileSync(path.join(root, "scripts", ".staging-migrations", `${parkedName}.sql${suffix}`), PARKED_SQL, "utf8");
      denies(
        evaluateMigrationApply({ landingGate: landingOk,
          name: `${parkedName}.sql${suffix}`, query: PARKED_SQL, projectId: "rhyzpcqhnizqbxphqdkr",
          projectDir: root, cwd: root, gitWorktreeList: noWorktrees,
        }),
        "MIGRATION SOURCE GUARD",
        `a "${suffix}" draft is refused without the rule ever naming that suffix`);
    }
  }

  // PATH TRAVERSAL through the caller-supplied name. normalizeMigName() reduces to
  // a basename, so the traversal cannot survive; asserted directly because the
  // 2026-08-31 lesson is that path text has unbounded ways to spell one location.
  {
    const root = fixture({ migrationFile: null, proof: parkedProof });
    mkdirSync(path.join(root, "scripts", ".staging-migrations"), { recursive: true });
    writeFileSync(path.join(root, "scripts", ".staging-migrations", "evil.sql"), PARKED_SQL, "utf8");
    for (const name of [
      "../scripts/.staging-migrations/evil",
      "../../scripts/.staging-migrations/evil",
      "..\\scripts\\.staging-migrations\\evil",
      "supabase/migrations/../../scripts/.staging-migrations/evil",
      "/etc/passwd",
      "..",
      ".",
      "",
    ]) {
      denies(
        evaluateMigrationApply({ landingGate: landingOk,
          name, query: PARKED_SQL, projectId: "rhyzpcqhnizqbxphqdkr",
          projectDir: root, cwd: root, gitWorktreeList: noWorktrees,
        }),
        "MIGRATION SOURCE GUARD",
        `a name spelled ${JSON.stringify(name)} cannot reach outside the permitted directory`);
    }
  }

  // A SIBLING WORKTREE IS NOT A SOURCE — same scoping the proof lookup uses. A
  // file sitting in a different concurrent session's checkout is not this
  // session's reviewed work, and Mason runs dozens of worktrees at once.
  {
    const mine = fixture({ migrationFile: null });
    const sibling = tempDir("crx-sibling-");
    mkdirSync(path.join(sibling, "supabase", "migrations"), { recursive: true });
    writeFileSync(path.join(sibling, "supabase", "migrations", `${MIG}.sql`), SQL, "utf8");
    denies(
      evaluateMigrationApply({ landingGate: landingOk,
        name: MIG, query: SQL, projectId: "rhyzpcqhnizqbxphqdkr",
        projectDir: mine, cwd: mine,
        gitWorktreeList: () => `worktree ${mine}\n\nworktree ${sibling}\n`,
      }),
      "MIGRATION SOURCE GUARD",
      "a migration file in a sibling worktree does not satisfy provenance for this session");
  }

  // THE SESSION'S OWN WORKTREE DOES satisfy it. The mirror of the case above, and
  // load-bearing: without it a rule that refused every worktree would pass every
  // deny case here and quietly break the way migrations are actually built.
  {
    const primary = fixture({ migrationFile: null });
    const linked = tempDir("crx-linked-");
    mkdirSync(path.join(linked, "supabase", "migrations"), { recursive: true });
    writeFileSync(path.join(linked, "supabase", "migrations", `${MIG}.sql`), SQL, "utf8");
    // The pending scan reads its floor from the QUEUE root, which for this case is
    // the linked worktree — not the primary the fixture() helper set up.
    mkdirSync(path.join(linked, "supabase", "baselines"), { recursive: true });
    writeFileSync(
      path.join(linked, "supabase", "baselines", "manifest.json"),
      JSON.stringify({ format_version: 3, migrations_high_water: "20260727174805" }), "utf8");
    allows(
      evaluateMigrationApply({ landingGate: landingOk,
        name: MIG, query: SQL, projectId: "rhyzpcqhnizqbxphqdkr",
        projectDir: primary, cwd: linked,
        gitWorktreeList: () => `worktree ${primary}\n\nworktree ${linked}\n`,
        // Same injections evaluate() supplies: these cases are about PROVENANCE, and
        // without them the merged pending-set preflight refuses first on a fixture
        // that has no real origin/main — a denial for the wrong reason.
        gitTrackedMigrations: onlyThisMigration,
        originFetchAge: () => 0,
      }),
      "a migration built in the worktree the session is working in satisfies provenance");
  }

  // CRLF ON DISK must not refuse a legitimate apply. A worktree checked out before
  // the .gitattributes eol=lf pin holds CRLF; write-apply-proofs.mjs and
  // apply-migration-file.mjs both normalize to LF, so the transmitted body is LF.
  allows(
    evaluate(fixture({ migrationFile: SQL.replace(/\n/g, "\r\n") })),
    "a CRLF working copy of the same migration still satisfies provenance");

  // …and normalizing line endings must not become a way to smuggle other changes.
  denies(
    evaluate(fixture({ migrationFile: SQL.replace(/\n/g, "\r\n") + "DROP TABLE public.customers;\n" })),
    "its content is not the SQL being transmitted",
    "CRLF tolerance does not extend to content that differs by more than line endings");

  // SYMLINK ESCAPE. A link planted at the permitted path would import content
  // from outside the permitted directory while looking like it lives inside it.
  // The changelog claimed this case was covered before it was — Codex caught the
  // overclaim on the exact-SHA review of f498c473, which is exactly the kind of
  // unearned confidence a guard's evidence must not carry.
  //
  // Windows needs Developer Mode or elevation to create a symlink, so a failure
  // to create one SKIPS rather than silently passing: a case that cannot run must
  // not be counted as a case that succeeded.
  {
    const root = fixture({ migrationFile: null });
    mkdirSync(path.join(root, "scripts", ".staging-migrations"), { recursive: true });
    const parked = path.join(root, "scripts", ".staging-migrations", `${MIG}.sql`);
    writeFileSync(parked, SQL, "utf8");
    mkdirSync(path.join(root, "supabase", "migrations"), { recursive: true });
    const linkPath = path.join(root, "supabase", "migrations", `${MIG}.sql`);
    let linked = false;
    try { symlinkSync(parked, linkPath, "file"); linked = true; } catch { linked = false; }
    if (linked) {
      denies(evaluate(root), "MIGRATION SOURCE GUARD",
        "a symlink in the permitted directory pointing at parked SQL does not satisfy provenance");
      // Load-bearing pair: the SAME bytes as a REAL file in that directory are
      // allowed, so the refusal above is about the link escaping the directory
      // and not about the content being rejected for some other reason.
      rmSync(linkPath);
      writeFileSync(linkPath, SQL, "utf8");
      allows(evaluate(root), "the same bytes as a real file in the permitted directory are allowed");
    } else {
      console.log("  SKIP symlink-escape case — this platform/account cannot create symlinks");
    }
  }

  // REDIRECTED MIGRATIONS DIRECTORY — the hole Codex found (High, exact-SHA review
  // of 6be98280). The first version resolved the directory AND the file and asked
  // whether the file was inside the directory; make the DIRECTORY itself a
  // junction/symlink to somewhere else and both resolve outside together, so
  // containment holds and parked SQL is admitted. The boundary is now anchored at
  // the checkout ROOT instead.
  //
  // A Windows JUNCTION needs no elevation, unlike a file symlink, so unlike the
  // case above this one really executes on this machine.
  {
    const root = fixture({ migrationFile: null });
    const outside = tempDir("crx-outside-");
    writeFileSync(path.join(outside, `${MIG}.sql`), SQL, "utf8");
    mkdirSync(path.join(root, "supabase"), { recursive: true });
    const dirLink = path.join(root, "supabase", "migrations");
    let linked = false;
    try { symlinkSync(outside, dirLink, "junction"); linked = true; } catch { linked = false; }
    if (linked) {
      denies(evaluate(root), "MIGRATION SOURCE GUARD",
        "a migrations DIRECTORY redirected outside the checkout does not satisfy provenance");
      denies(evaluate(root), "resolves OUTSIDE the permitted directory",
        "the refusal names the redirection, not a missing file");
    } else {
      console.log("  SKIP redirected-directory case — this platform cannot create a junction");
    }
  }

  // THE VALIDATED LIST IS THE AUTHORIZED SET. resolveMigrationSource() must return
  // every file that passed root-anchor + direct-child + content, and NOTHING else —
  // callers must never re-derive candidates from `dirs`.
  //
  // Codex and CodeRabbit each found one direction of this on the same line: too
  // STRICT (the primary's copy shadowed the worktree's own valid file) and too LOOSE
  // (a re-derived candidate list admitted a root the resolver rejects as
  // escapes-dir). Both cases are asserted here, because fixing either direction
  // alone silently reopens the other.
  {
    // Two permitted checkouts, same migration name. The first holds the real file;
    // the second holds a link to an OUTSIDE file with identical bytes — the resolver
    // must return only the first.
    const primary = fixture({ migrationFile: SQL });
    const second = fixture({ migrationFile: null });
    mkdirSync(path.join(second, "supabase", "migrations"), { recursive: true });
    const outside = tempDir("crx-ext-");
    const external = path.join(outside, `${MIG}.sql`);
    writeFileSync(external, SQL, "utf8"); // IDENTICAL content — content binding cannot catch this
    const escapePath = path.join(second, "supabase", "migrations", `${MIG}.sql`);
    let linked = false;
    try { symlinkSync(external, escapePath, "file"); linked = true; } catch { linked = false; }

    const bothRoots = () => `worktree ${primary}\n\nworktree ${second}\n`;
    const res = resolveMigrationSource({
      name: MIG, query: SQL, projectDir: primary, cwd: second, gitWorktreeList: bothRoots,
    });
    ok(res.ok === true, "the real file in a permitted checkout still resolves");
    ok(Array.isArray(res.files), "resolveMigrationSource returns a validated file list");
    ok(res.files.every((f) => f !== escapePath),
      "the validated list never contains a path the resolver itself rejects as escapes-dir");
    if (linked) {
      ok(res.files.length === 1,
        `only the validated file is authorized (got ${res.files.length}: ${res.files.join(", ")})`);
    } else {
      console.log("  SKIP escape-link half of the validated-list case — cannot create a file symlink here");
    }
  }

  // The same invariant WITHOUT needing a symlink, so it actually runs on Windows:
  // a candidate that EXISTS at the permitted path but fails validation (here, on
  // content) must not appear in the authorized set. A caller that re-derived
  // candidates from `dirs` would authorize it; one that uses the validated list
  // cannot. This is the platform-independent guard on the loose direction, since the
  // escape-link half above skips without elevation.
  {
    const primary = fixture({ migrationFile: SQL });
    const second = fixture({ migrationFile: null });
    mkdirSync(path.join(second, "supabase", "migrations"), { recursive: true });
    const decoy = path.join(second, "supabase", "migrations", `${MIG}.sql`);
    writeFileSync(decoy, "SELECT 'not the reviewed migration';\n", "utf8");
    const bothRoots = () => `worktree ${primary}\n\nworktree ${second}\n`;
    const res = resolveMigrationSource({
      name: MIG, query: SQL, projectDir: primary, cwd: second, gitWorktreeList: bothRoots,
    });
    ok(res.ok === true, "the validated file still resolves when a decoy shares its name elsewhere");
    ok(res.files.length === 1 && res.files[0] !== decoy,
      `a same-named file that fails content validation is NOT authorized (got ${res.files.join(", ") || "none"})`);
  }

  // …and both permitted copies ARE authorized when both genuinely validate. This is
  // the too-strict direction Codex found: the primary's copy must not shadow the
  // session worktree's own identical file.
  {
    const primary = fixture({ migrationFile: SQL });
    const second = fixture({ migrationFile: SQL });
    const bothRoots = () => `worktree ${primary}\n\nworktree ${second}\n`;
    const res = resolveMigrationSource({
      name: MIG, query: SQL, projectDir: primary, cwd: second, gitWorktreeList: bothRoots,
    });
    ok(res.files.length === 2,
      `both validated copies are authorized, so neither checkout shadows the other (got ${res.files.length})`);
  }

  // …and the mirror that keeps the fix honest: a checkout reached THROUGH a
  // junction must still pass. Anchoring at the root is what absorbs that, and
  // without this case a rule that simply refused every resolved path would satisfy
  // the deny above while breaking the layout this machine actually uses.
  {
    const real = fixture({ migrationFile: SQL });
    const viaJunction = path.join(tempDir("crx-jctparent-"), "checkout");
    let linked = false;
    try { symlinkSync(real, viaJunction, "junction"); linked = true; } catch { linked = false; }
    if (linked) {
      allows(
        evaluateMigrationApply({ landingGate: landingOk,
          name: MIG, query: SQL, projectId: "rhyzpcqhnizqbxphqdkr",
          projectDir: viaJunction, cwd: viaJunction, gitWorktreeList: noWorktrees,
          gitTrackedMigrations: onlyThisMigration,
          originFetchAge: () => 0,
        }),
        "a checkout reached through a junction still satisfies provenance");
    } else {
      console.log("  SKIP junctioned-checkout case — this platform cannot create a junction");
    }
  }

  // A DESCENDANT of the permitted directory is not "directly inside" it. Codex
  // (minor, review of a8efe218) found the containment check admitted a symlink whose
  // target sat in a SUBDIRECTORY while the comment claimed direct containment. Not a
  // bypass — the target stayed in the allowlisted tree and content binding held — but
  // the check now matches its own sentence. Uses a junction, so it runs on Windows.
  {
    const root = fixture({ migrationFile: null });
    mkdirSync(path.join(root, "supabase", "migrations", "nested"), { recursive: true });
    const nestedDir = path.join(root, "supabase", "migrations", "nested");
    writeFileSync(path.join(nestedDir, `${MIG}.sql`), SQL, "utf8");
    const linkPath = path.join(root, "supabase", "migrations", `${MIG}.sql`);
    let linked = false;
    try { symlinkSync(nestedDir, path.join(root, "supabase", "migrations", "lnk"), "junction"); linked = true; } catch { linked = false; }
    if (linked) {
      // Reach the nested file through the junction, so the resolved target is a
      // descendant of the permitted directory rather than a direct child.
      try { symlinkSync(path.join(root, "supabase", "migrations", "lnk", `${MIG}.sql`), linkPath, "file"); } catch { linked = false; }
    }
    if (linked && existsSync(linkPath)) {
      denies(evaluate(root), "MIGRATION SOURCE GUARD",
        "a link resolving to a DESCENDANT of the permitted directory is not 'directly inside' it");
    } else {
      console.log("  SKIP descendant-target case — this platform/account cannot create the link");
    }
  }

  // A DIRECTORY at the permitted path is not a file. Fails closed rather than
  // throwing out of the read.
  {
    const root = fixture({ migrationFile: null });
    mkdirSync(path.join(root, "supabase", "migrations", `${MIG}.sql`), { recursive: true });
    denies(evaluate(root), "MIGRATION SOURCE GUARD",
      "a directory sitting at the permitted path does not satisfy provenance");
  }

  // The resolver is exported and used by BOTH doors; assert its verdicts directly
  // so a future refactor cannot quietly change what the script and the hook share.
  {
    const root = fixture();
    const found = resolveMigrationSource({ name: MIG, query: SQL, projectDir: root, cwd: root, gitWorktreeList: noWorktrees });
    ok(found.ok === true, "resolveMigrationSource finds the repository migration");
    ok(found.file === path.join(root, "supabase", "migrations", `${MIG}.sql`),
      "resolveMigrationSource returns the permitted path it matched");
    const missing = resolveMigrationSource({ name: MIG, query: "SELECT 1;", projectDir: root, cwd: root, gitWorktreeList: noWorktrees });
    ok(missing.ok === false && missing.code === "content-differs",
      "resolveMigrationSource reports content-differs when the name exists but the content does not match");
  }
}

// ── WRAPPABILITY: the precondition the atomicity promise depends on ─────────
// CodeRabbit (Major) and Codex (P2) both caught that the first revision only
// DOCUMENTED "no transaction control, nothing non-transactional" and never
// enforced it. These pin the enforcement, including the false positives that
// would make it useless: a PL/pgSQL body legitimately contains BEGIN/END, and a
// comment or string literal naming COMMIT is not transaction control.
{
  const wrappable = (sql, m) => { ok(checkWrappable(sql).wrappable === true, `${m} — expected wrappable, got: ${checkWrappable(sql).reason}`); };
  const notWrappable = (sql, fragment, m) => {
    const v = checkWrappable(sql);
    assert.equal(v.wrappable, false, `${m} — expected NOT wrappable`);
    assert.ok(String(v.reason).includes(fragment), `${m} — reason did not mention ${JSON.stringify(fragment)}; got: ${v.reason}`);
    pass++;
  };

  wrappable("CREATE TABLE public.t (id bigint);\nALTER TABLE public.t ENABLE ROW LEVEL SECURITY;\n",
    "an ordinary additive migration is wrappable");

  notWrappable("CREATE TABLE public.t (id bigint);\nCOMMIT;\n", "COMMIT", "a top-level COMMIT is refused");
  notWrappable("BEGIN;\nCREATE TABLE public.t (id bigint);\n", "BEGIN", "a top-level BEGIN is refused");
  notWrappable("START TRANSACTION;\nCREATE TABLE public.t (id bigint);\n", "START TRANSACTION", "START TRANSACTION is refused");
  notWrappable("CREATE TABLE public.t (id bigint);\nROLLBACK;\n", "ROLLBACK", "a top-level ROLLBACK is refused");
  notWrappable("SAVEPOINT s1;\nCREATE TABLE public.t (id bigint);\n", "SAVEPOINT", "a SAVEPOINT is refused");
  notWrappable("CREATE INDEX CONCURRENTLY idx_t ON public.t (id);\n", "CONCURRENTLY",
    "CREATE INDEX CONCURRENTLY is refused — Postgres cannot run it in a transaction block");
  notWrappable("DROP INDEX CONCURRENTLY idx_t;\n", "CONCURRENTLY", "DROP INDEX CONCURRENTLY is refused");
  notWrappable("VACUUM ANALYZE public.t;\n", "VACUUM", "VACUUM is refused");
  notWrappable("ALTER SYSTEM SET work_mem = '64MB';\n", "ALTER SYSTEM", "ALTER SYSTEM is refused");
  notWrappable("CLUSTER public.t USING idx_t;\n", "CLUSTER", "CLUSTER is refused");
  // ALTER TYPE … ADD VALUE has been transaction-safe since PostgreSQL 12 (live
  // server verified: 17.6). The blanket rejection was wrong and its advice was
  // impossible — the "split it out" file hit the same rule. (Codex P2, round 3.)
  wrappable("ALTER TYPE public.order_status ADD VALUE 'archived';\n",
    "an isolated enum addition is wrappable on PostgreSQL 12+");
  // DROP OWNED is destructive but perfectly transactional; destruction is the
  // destructive-content gate's job, not a transaction-block restriction.
  wrappable("DROP OWNED BY some_role;\n", "DROP OWNED is transactional, so wrappability does not reject it");
  notWrappable("   \n", "empty", "an empty migration is refused");
  // Each TXN_CONTROL rule gets a standalone case so it is exercised on its own
  // rather than only via a rule that happens to match first (CodeRabbit round 2).
  notWrappable("CREATE TABLE public.t (id bigint);\nEND;\n", "END", "a top-level END is refused");
  notWrappable("PREPARE TRANSACTION 'tx1';\n", "PREPARE TRANSACTION", "PREPARE TRANSACTION is refused");
  notWrappable("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;\nCREATE TABLE public.t (id bigint);\n",
    "SET TRANSACTION", "SET TRANSACTION is refused");
  notWrappable("COMMIT TRANSACTION;\n", "COMMIT", "COMMIT TRANSACTION is refused");
  notWrappable("COMMIT AND CHAIN;\n", "COMMIT", "COMMIT AND CHAIN is refused");
  notWrappable("COMMIT WORK AND NO CHAIN;\n", "COMMIT", "COMMIT WORK AND NO CHAIN is refused");
  notWrappable("ROLLBACK AND CHAIN;\n", "ROLLBACK", "ROLLBACK AND CHAIN is refused");
  notWrappable("ABORT TRANSACTION AND NO CHAIN;\n", "ROLLBACK", "ABORT transaction syntax is refused");
  notWrappable("END AND CHAIN;\n", "END", "END AND CHAIN is refused");
  notWrappable("END WORK AND NO CHAIN;\n", "END", "END WORK AND NO CHAIN is refused");
  notWrappable("ROLLBACK TO SAVEPOINT s1;\n", "ROLLBACK", "ROLLBACK TO SAVEPOINT is refused");
  notWrappable("BEGIN TRANSACTION;\nCREATE TABLE public.t (id bigint);\n", "BEGIN", "BEGIN TRANSACTION is refused");
  notWrappable("RELEASE SAVEPOINT s1;\n", "SAVEPOINT", "RELEASE SAVEPOINT is refused");
  // A migration with no statements is a no-op that would still write a ledger row.
  notWrappable("-- just a comment, no statements\n", "no SQL statements", "a comment-only migration is refused");
  notWrappable(";;;\n", "no SQL statements", "a semicolon-only migration is refused");
  notWrappable("/* block comment only */\n", "no SQL statements", "a block-comment-only migration is refused");

  // The false positives that would make this check unusable.
  wrappable(
    "CREATE OR REPLACE FUNCTION public.f() RETURNS void AS $$\nBEGIN\n  INSERT INTO public.t VALUES (1);\nEND\n$$ LANGUAGE plpgsql;\n",
    "a PL/pgSQL body's BEGIN/END is not transaction control");
  wrappable(
    "DO $do$\nBEGIN\n  PERFORM 1;\nEND\n$do$;\n",
    "a DO block's BEGIN/END is not transaction control");
  // REGRESSION (found by running the real 162KB migration, not by a unit test):
  // the first implementation reused live-testdata-lib's stripDollarQuoted, which
  // strips DO bodies but deliberately KEEPS CREATE FUNCTION bodies visible. A
  // body ending `END;` therefore read as top-level transaction control and the
  // real migration was refused. These pin the terminated-`END;` forms — the
  // earlier "$$ BEGIN … END $$" case passed only because no `;` followed END.
  wrappable(
    "CREATE OR REPLACE FUNCTION public.f() RETURNS void AS $function$\nBEGIN\n  PERFORM 1;\nEND;\n$function$ LANGUAGE plpgsql;\n",
    "a function body ending END; is not transaction control");
  wrappable(
    "CREATE OR REPLACE FUNCTION public.f() RETURNS void AS $function$\nBEGIN\n  BEGIN\n    PERFORM 1;\n  EXCEPTION WHEN others THEN\n    RAISE;\n  END;\nEND;\n$function$ LANGUAGE plpgsql;\n",
    "nested PL/pgSQL BEGIN/EXCEPTION/END; blocks are not transaction control");
  wrappable(
    "DO $preflight$\nBEGIN\n  IF true THEN\n    RAISE NOTICE 'ok';\n  END IF;\nEND;\n$preflight$;\nDO $postflight$\nBEGIN\n  PERFORM 1;\nEND;\n$postflight$;\n",
    "custom-tagged DO blocks with END; are not transaction control");
  wrappable(
    "CREATE FUNCTION public.g() RETURNS void AS $qty_check$\nBEGIN\n  -- COMMIT; ROLLBACK; inside a body comment\n  PERFORM 1;\nEND;\n$qty_check$ LANGUAGE plpgsql;\n",
    "transaction keywords inside a function body are not top-level");
  // Unterminated bodies cannot be classified, so they must refuse.
  notWrappable("CREATE FUNCTION public.f() RETURNS void AS $function$\nBEGIN\n  PERFORM 1;\n", "UNKNOWN",
    "an unterminated dollar-quoted body is refused, not assumed safe");
  notWrappable("SELECT 'unterminated;\n", "UNKNOWN", "an unterminated string literal is refused");
  wrappable(
    "-- this migration does not COMMIT on its own; the caller wraps it\nCREATE TABLE public.t (id bigint);\n",
    "a comment naming COMMIT is not transaction control");
  wrappable(
    "INSERT INTO public.audit (note) VALUES ('COMMIT was requested');\n",
    "a string literal naming COMMIT is not transaction control");
  wrappable(
    "INSERT INTO public.audit (note) VALUES (E'escaped\\' quote; COMMIT is text');\nSELECT 1;\n",
    "an escape-string literal cannot desynchronize transaction-control scanning");
  notWrappable(
    "INSERT INTO public.audit (note) VALUES (E'escaped\\' quote');\nCOMMIT AND CHAIN;\n",
    "COMMIT",
    "a real COMMIT after an escape-string literal is still refused");
  wrappable(
    "CREATE TABLE public.commit_log (id bigint, rollback_reason text);\n",
    "identifiers containing commit/rollback are not transaction control");

  // And the script must refuse a non-wrappable file end-to-end, before the gate.
  const wRoot = fixture();
  mkdirSync(path.join(wRoot, "supabase", "migrations"), { recursive: true });
  writeFileSync(path.join(wRoot, "supabase", "migrations", `${MIG}.sql`), "CREATE TABLE public.t (id bigint);\nCOMMIT;\n", "utf8");
  const res = spawnSync(process.execPath, [
    path.resolve(__scriptsDir, "apply-migration-file.mjs"),
    path.join(wRoot, "supabase", "migrations", `${MIG}.sql`),
    "--confirm",
  ], { encoding: "utf8", env: cleanEnv({ CLAUDE_PROJECT_DIR: wRoot, SUPABASE_ACCESS_TOKEN: "" }) });
  ok(res.status === 2, `a transaction-managing migration is refused by the script (got ${res.status})`);
  ok(res.stderr.includes("NOT WRAPPABLE"), "the script names the wrappability precondition in its refusal");
  ok(!res.stdout.includes("Transmitting"), "a non-wrappable migration is never transmitted");

  // The snapshot must survive a REFUSAL — invalidation belongs to an apply that
  // actually transmits, not to every invocation.
  ok(existsSync(path.join(wRoot, ".claude", "session-state", "applied-migrations.json")),
    "a refused run leaves the applied-migration snapshot intact");
}

// ── STALE SNAPSHOT CANNOT SURVIVE AN APPLY ──────────────────────────────────
// Codex exercised the hole (apply 200, ledger re-read 503): the script exited 0
// and the OLD snapshot survived, still "fresh" by the clock but missing the row
// just written — so the next apply could pass the ordering gate for a migration
// older than the one just applied. The snapshot is now deleted BEFORE the fetch,
// so no apply outcome, network failure, or crash can leave a stale one.
{
  const root = fixture();
  mkdirSync(path.join(root, "supabase", "migrations"), { recursive: true });
  writeFileSync(path.join(root, "supabase", "migrations", `${MIG}.sql`), SQL, "utf8");
  makeOriginMain(root);
  const snapshot = path.join(root, ".claude", "session-state", "applied-migrations.json");
  ok(existsSync(snapshot), "fixture starts with a snapshot present");

  // Since 2026-09-26 the LAST gate is the PR landing gate, which needs a real open
  // pull request on GitHub and has deliberately no test seam in this script — so a
  // subprocess can no longer reach transmission offline. The property is pinned
  // at the source instead: the snapshot is deleted before the first fetch().
  const applySource = readFileSync(path.resolve(__scriptsDir, "apply-migration-file.mjs"), "utf8");
  const invalidateAt = applySource.indexOf("rmSync(snapshotPath)");
  // The transmission, not the read-only ledger refresh the script runs before its gate.
  const firstFetchAt = applySource.indexOf("const res = await fetch(");
  ok(invalidateAt > 0 && firstFetchAt > 0 && invalidateAt < firstFetchAt,
    "the snapshot is invalidated before the first transmission in the script's own code");
  ok(applySource.indexOf("evaluateMigrationApply(") < invalidateAt,
    "and only after the gate verdict was taken");

  // Driven end to end with a token, the run now stops at the pre-gate ledger
  // refresh (the dead proxy below fails it): nothing transmits and the snapshot
  // survives a refusal.
  const res = spawnSync(process.execPath, [
    path.resolve(__scriptsDir, "apply-migration-file.mjs"),
    path.join(root, "supabase", "migrations", `${MIG}.sql`),
    "--confirm",
  ], {
    encoding: "utf8",
    env: cleanEnv({
      CLAUDE_PROJECT_DIR: root,
      SUPABASE_ACCESS_TOKEN: "not-a-real-token-transmission-must-fail",
      // Force the request through a dead local proxy so this test NEVER touches
      // the real management API. Node's fetch ignores proxy env vars unless
      // NODE_USE_ENV_PROXY is set (Node 24), so without this the run would have
      // gone out to api.supabase.com with a junk token — offline-by-accident is
      // not offline.
      NODE_USE_ENV_PROXY: "1",
      https_proxy: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://127.0.0.1:1",
      NO_PROXY: "",
      no_proxy: "",
    }),
  });
  ok(res.stderr.includes("LEDGER REFRESH FAILED"), "an unreadable live ledger refuses before the gate");
  ok(!res.stdout.includes("Transmitting"), "and never transmits");
  ok(existsSync(snapshot), "a refused run leaves the snapshot intact");
  ok(res.status === 2, `a refused run exits 2 (got ${res.status})`);
}

// ── name normalization: tolerate .sql and paths, never tolerate an alias ─────
// Substring matching used to absorb the ".sql vs no .sql" difference between what
// write-apply-proofs.mjs records and what an apply_migration call carries. Naive
// exact equality would have broken those legitimate applies, which is why the fix
// normalizes both sides instead of comparing raw strings.
ok(normalizeMigName("20260820120000_foo") === "20260820120000_foo", "bare name is unchanged");
ok(normalizeMigName("20260820120000_foo.sql") === "20260820120000_foo", "a .sql suffix is stripped");
ok(normalizeMigName("20260820120000_foo.SQL") === "20260820120000_foo", "the suffix strip is case-insensitive");
ok(normalizeMigName("supabase/migrations/20260820120000_foo.sql") === "20260820120000_foo", "a posix path is reduced to its stem");
ok(normalizeMigName("supabase" + String.fromCharCode(92) + "migrations" + String.fromCharCode(92) + "20260820120000_foo.sql")
  === "20260820120000_foo", "a windows path is reduced to its stem");
ok(normalizeMigName("  20260820120000_foo.sql  ") === "20260820120000_foo", "surrounding whitespace is ignored");
ok(normalizeMigName(null) === "", "null normalizes to empty, never throws");
ok(normalizeMigName(undefined) === "", "undefined normalizes to empty, never throws");
// The whole point: an alias differs in its STEM, so normalization cannot rescue it.
ok(normalizeMigName("99999999999999_alias_20260820120000_foo") !== normalizeMigName("20260820120000_foo"),
  "an aliased name never normalizes onto the migration it wraps");
ok(normalizeMigName("99999999999999_alias_20260210_fix_rls.sql") !== normalizeMigName("20260210_fix_rls"),
  "the legacy 8-digit alias shape never normalizes onto its target either");

// ── the widening is bounded and INTENTIONAL, and is pinned here ─────────────
// The first draft of this change claimed it could "only refuse, never permit".
// That was false: normalization ACCEPTS spelling variants that substring matching
// refused, because substring matching fails once the case differs. These cases are
// the widening. They are safe only because the proof must still be <30min old, carry
// clean findings, and match the transmitted SQL by queryHash — so a widened NAME
// match can never authorise different CONTENT. If anyone narrows normalizeMigName
// again, these go red and the changelog's claim must be revisited with them.
{
  const oldMatch = (mig, proof) => mig.includes(proof) || proof.includes(mig) || mig === proof;
  const widened = [
    ["20260820120000_foo.sql", "20260820120000_foo.SQL"],
    ["20260820120000_foo.sql", "supabase/migrations/20260820120000_foo"],
    ["20260820120000_foo.SQL", "20260820120000_foo.Sql"],
  ];
  for (const [mig, proof] of widened) {
    ok(!oldMatch(mig, proof), `substring matching REFUSED ${JSON.stringify(mig)} vs ${JSON.stringify(proof)}`);
    ok(normalizeMigName(mig) === normalizeMigName(proof),
      `normalization ACCEPTS it — a deliberate, bounded widening, not a fail-closed change`);
  }
}

// ── MIGRATION LANDING GATE (Sol HIGH, 2026-09-26) ────────────────────────────
// A non-destructive apply happens with no ask only "under the same conditions" as
// an agent merge. The rule book must refuse when the PR half refuses, and the
// gate must refuse each missing condition on its own.
denies(evaluate(fixture(), { landingGate: () => ({ ok: false, reason: "MIGRATION LANDING GATE: #900 is not merge-ready" }) }),
  "MIGRATION LANDING GATE", "a perfectly proved migration is still refused while its PR is not ready");
denies(evaluate(fixture(), { landingGate: () => { throw new Error("boom"); } }),
  "MIGRATION LANDING GATE", "a crashing landing check fails closed");
denies(evaluate(fixture(), { landingGate: () => ({ ok: "yes" }) }),
  "MIGRATION LANDING GATE", "only ok === true passes");
denies(evaluate(fixture({ codexProof: null }), { landingGate: () => ({ ok: false, reason: "MIGRATION LANDING GATE: x" }) }),
  "Sol high-effort gate", "the local proof checks still run first, so a PR-side refusal always means everything else passed");
{
  const HEAD_SHA = "a".repeat(40);
  const BASE_SHA = "b".repeat(40);
  const gateDir = tempDir("crx-landing-gate-");
  mkdirSync(path.join(gateDir, ".claude", "session-state"), { recursive: true });
  const goodProof = { codex_ran: true, verdict: "clean", model: "gpt-6.2-sol", reasoning_effort: "high",
    head_sha: HEAD_SHA, base_sha: BASE_SHA, timestamp: new Date().toISOString(), review_ref: "origin/main", release_rules: false };
  writeFileSync(path.join(gateDir, ".claude", "session-state", `codex-review-${HEAD_SHA}.json`), JSON.stringify(goodProof));
  const readyPr = {
    number: 900, url: "https://github.com/masonwells1/CRX_Manager_V1.0/pull/900",
    state: "OPEN", isCrossRepository: false, baseRefName: "main", baseRefOid: BASE_SHA, headRefName: "hotfix/test-fix", headRefOid: HEAD_SHA,
    mergeStateStatus: "CLEAN", reviewDecision: "APPROVED",
    // Opened 5 hours ago, so Taha's 4-hour hold is over unless a test says otherwise.
    author: { login: "masonwells1" }, createdAt: new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString(),
    // Taha's go-ahead for this head (#1838, his choice 13 Nov): fresh, from his account.
    comments: [{ author: { login: "TahaKhanAbdalli" }, body: `Ready to merge: ${HEAD_SHA.slice(0, 12)}`, createdAt: new Date().toISOString() }],
    reviews: [{ author: { login: "coderabbitai" }, state: "APPROVED", commit: { oid: HEAD_SHA }, submittedAt: new Date().toISOString() }],
    statusCheckRollup: [{ __typename: "CheckRun", workflowName: "CI", name: "build", status: "COMPLETED", conclusion: "SUCCESS",
      startedAt: new Date().toISOString(), completedAt: new Date().toISOString() },
    { __typename: "CheckRun", workflowName: "Release flow", name: "Release flow guard (main)", status: "COMPLETED", conclusion: "SUCCESS",
      startedAt: new Date().toISOString(), completedAt: new Date().toISOString() }],
  };
  const crThread = (resolved, outdated = false) => ({ isResolved: resolved, isOutdated: outdated,
    comments: { nodes: [{ author: { login: "coderabbitai" }, originalCommit: { oid: "c".repeat(40) } }] } });
  // The CodeRabbit requirement read. Since 2026-10-29 only the needs-coderabbit
  // label asks for a review, so the fixture is labelled (`labelled: false` shows
  // an unlabelled migration PR needs none); the default answer is a completed review.
  const crDone = [{ context: "CodeRabbit", state: "SUCCESS", description: "Review completed", creator: { login: "coderabbitai" } }];
  let labelled = true;
  const requirementAnswer = (statuses, head) => JSON.stringify({ data: { repository: { pullRequest: {
    headRefOid: head,
    labels: labelled ? { totalCount: 1, nodes: [{ name: "needs-coderabbit" }] } : { totalCount: 0, nodes: [] },
    files: { totalCount: 1, nodes: [{ path: `supabase/migrations/${MIG}.sql` }] },
    commits: { totalCount: 1, nodes: [{ commit: { oid: head, parents: { totalCount: 1 }, status: { contexts: statuses } } }] },
  } } } });
  const gate = ({ git = {}, pr = {}, prError = null, behindBy = "0", migName = MIG, queryHash = HASH, threads = [], threadsError = null, threadsMore = false, threadsHead = HEAD_SHA,
    crStatuses = crDone, crError = null, crHead = HEAD_SHA, sessionId = undefined, mates = [], matesError = null, matesMore = false,
    trees = { main: ['20260101000000_old.sql'], staging: ['20260101000000_old.sql'] }, treesError = null,
    workflowsHead = "a".repeat(40), workflowsMain = "a".repeat(40), stagingTip = "d".repeat(40), stagingBehind = "0", openStaging = [],
    posts = null, timeline = [], prLabels = [], pushes = [{ after: HEAD_SHA, timestamp: new Date(Date.now() - 20 * 60_000).toISOString() }] } = {}) => evaluateLandingGate({
    checkoutDir: gateDir, migName, queryHash, listWorktrees: () => "", sessionId,
    runGit: (args) => {
      const key = args.join(" ");
      if (key in git) { if (git[key] instanceof Error) throw git[key]; return git[key]; }
      if (key === "rev-parse HEAD") return `${HEAD_SHA}\n`;
      if (key === "rev-parse --abbrev-ref HEAD") return "claude/feature\n";
      if (key === "rev-parse HEAD:.github/workflows") return `${workflowsHead}\n`;
      if (key.startsWith("show HEAD:")) return SQL;
      if (key.startsWith("status --porcelain")) return "";
      // git's shared folder: this fixture is its own main checkout.
      if (key === "rev-parse --path-format=absolute --git-common-dir") return `${path.join(gateDir, ".git")}\n`;
      throw new Error(`unexpected git ${key}`);
    },
    runGh: (args) => {
      // The PR comment telling Taha an override let the apply through: `posts` records it, or (null) the post fails.
      // Taha's taha-unavailable label: the PR's issue timeline and current labels.
      if (args[0] === "api" && String(args[1]).includes(`/issues/${pr.number ?? 900}/timeline?`)) {
        if (timeline instanceof Error) throw timeline;
        return JSON.stringify(timeline);
      }
      if (args[0] === "api" && String(args[1]).includes(`/issues/${pr.number ?? 900}/labels?`)) return JSON.stringify(prLabels);
      if (args[0] === "api" && String(args[1]).includes("/activity?ref=refs%2Fheads%2F")) {
        if (pushes instanceof Error) throw pushes;
        return JSON.stringify(pushes);
      }
      if (args[0] === "api" && args[1] === "-X" && args[2] === "POST") {
        if (!posts) throw new Error("HTTP 502");
        posts.push(args);
        return "4242\n";
      }
      if (args[0] === "api" && args[1] === "graphql" && args.some((a) => /pullRequests\(baseRefName:\\?"staging/.test(String(a)))) {
        if (openStaging instanceof Error) throw openStaging;
        return JSON.stringify({ data: { repository: { pullRequests: { totalCount: openStaging.length, nodes: openStaging.map((paths) => ({ files: { totalCount: paths.length, nodes: paths.map((p) => ({ path: p })) } })) } } } });
      }
      // The REST file list the requirement read always makes (rename sources).
      if (args[0] === "api" && String(args[1]).includes("/files?per_page")) {
        assert.ok(String(args[1]).startsWith(`repos/{owner}/{repo}/pulls/${pr.number ?? 900}/files`));
        return `supabase/migrations/${MIG}.sql\t\n`;
      }
      if (args[0] === "api" && args[1] === "graphql" && args.some((a) => /status \{ contexts/.test(String(a)))) {
        if (crError) throw crError;
        assert.ok(args.includes("owner={owner}") && args.includes("name={repo}") && args.includes(`number=${pr.number ?? 900}`));
        return requirementAnswer(crStatuses, crHead);
      }
      // The teammate-comment read (teammate-comments-lib.mjs): \`mates\` are plain PR comments.
      if (args[0] === "api" && args[1] === "graphql" && args.some((a) => /reviews\(last:100\)/.test(String(a)))) {
        if (matesError) throw matesError;
        assert.ok(args.includes("owner={owner}") && args.includes("name={repo}") && args.includes(`number=${pr.number ?? 900}`));
        const page = (nodes) => ({ pageInfo: { hasPreviousPage: false }, nodes });
        return JSON.stringify({ data: { repository: { pullRequest: { author: { login: "masonwells1" },
          comments: { pageInfo: { hasPreviousPage: matesMore }, nodes: mates },
          reviews: page([]), reviewThreads: page([]) } } } });
      }
      if (args[0] === "api" && args[1] === "graphql") {
        if (threadsError) throw threadsError;
        assert.ok(args.includes("owner={owner}") && args.includes("name={repo}") && args.includes(`number=${pr.number ?? 900}`));
        return JSON.stringify({ data: { repository: { pullRequest: { headRefOid: threadsHead,
          reviewThreads: { pageInfo: { hasNextPage: threadsMore, endCursor: threadsMore ? null : null }, nodes: threads } } } } });
      }
      if (args[0] === "api" && args[1] === "repos/{owner}/{repo}/commits/staging") {
        if (stagingTip instanceof Error) throw stagingTip;
        return `${stagingTip}\n`;
      }
      if (args[0] === "api" && args[1] === `repos/{owner}/{repo}/compare/${"d".repeat(40)}...${HEAD_SHA}`) {
        if (stagingBehind instanceof Error) throw stagingBehind;
        return stagingBehind;
      }
      if (args[0] === "api" && args[1] === "repos/{owner}/{repo}/contents/.github?ref=main") {
        if (workflowsMain instanceof Error) throw workflowsMain;
        return `${workflowsMain}\n`;
      }
      // The hotfix stamp check lists the migrations on main and staging (#1838 HIGH 1).
      const dir = /^repos\/\{owner\}\/\{repo\}\/contents\/supabase\?ref=(main|staging)$/.exec(String(args[1]));
      if (args[0] === "api" && dir) {
        if (treesError) throw treesError;
        return `${dir[1] === "main" ? "1".repeat(40) : "2".repeat(40)}\n`;
      }
      const tree = /^repos\/\{owner\}\/\{repo\}\/git\/trees\/(1{40}|2{40})$/.exec(String(args[1]));
      if (args[0] === "api" && tree) return trees[tree[1][0] === "1" ? "main" : "staging"].join("\n") + "\n";
      if (args[0] === "api") {
        const base = pr.baseRefOid || BASE_SHA;
        assert.deepEqual(args, ["api", `repos/{owner}/{repo}/compare/${base}...${HEAD_SHA}`, "--jq", ".behind_by"]);
        if (behindBy instanceof Error) throw behindBy;
        return behindBy;
      }
      if (prError) throw prError;
      return JSON.stringify({ ...readyPr, ...pr });
    },
  });
  const refused = (verdict, fragment, message) => {
    assert.equal(verdict.ok, false, `${message} — expected a refusal`);
    assert.ok(String(verdict.reason).includes(fragment), `${message} — refusal did not mention ${JSON.stringify(fragment)}: ${verdict.reason}`);
    pass++;
  };
  ok(gate().ok === true, "a ready PR — committed file, head matches, green, fresh Sol proof — passes");
  refused(gate({ git: { "rev-parse --abbrev-ref HEAD": "main" } }), "not from the pull request's own branch", "applying from main is refused");
  refused(gate({ git: { "rev-parse --abbrev-ref HEAD": "HEAD" } }), "detached HEAD", "a detached checkout is refused");
  refused(gate({ git: { [`show HEAD:supabase/migrations/${MIG}.sql`]: new Error("missing") } }), "is not committed at HEAD", "an uncommitted migration is refused");
  // Sol HIGH, round 2: a committed same-named file is not enough — the SQL being
  // transmitted must be byte-identical to it.
  refused(gate({ git: { [`show HEAD:supabase/migrations/${MIG}.sql`]: `${SQL}-- different SQL\n` } }),
    "not byte-identical", "SQL that differs from the reviewed commit is refused");
  refused(gate({ queryHash: "0".repeat(64) }), "not byte-identical", "a transmitted hash that matches nothing is refused");
  refused(gate({ queryHash: null }), "no content hash", "a missing transmitted hash fails closed");
  // Sol HIGH, round 3: the whole gate runs inside a deadline and refuses — while
  // it can still speak — instead of being killed mid-check (a killed hook ALLOWS).
  {
    let t = 1_000_000;
    const slow = evaluateLandingGate({
      checkoutDir: gateDir, migName: MIG, queryHash: HASH, listWorktrees: () => "",
      deadlineMs: t + 15_000, clock: () => t,
      runGit: (args) => {
        const key = args.join(" ");
        if (key === "rev-parse HEAD") return HEAD_SHA;
        if (key === "rev-parse --abbrev-ref HEAD") return "claude/feature";
        if (key.startsWith("show HEAD:")) return SQL;
        if (key.startsWith("status --porcelain")) { t += 14_000; return ""; } // a slow git
        throw new Error(`unexpected git ${key}`);
      },
      runGh: () => { throw new Error("gh must never be called once the budget is spent"); },
    });
    refused(slow, "ran out of time", "a slow step exhausts the budget and the NEXT call is refused, not started");
    const none = evaluateLandingGate({ checkoutDir: gateDir, migName: MIG, queryHash: HASH, deadlineMs: Date.now() + 200 });
    refused(none, "ran out of time", "with the real runners, a deadline already too close refuses before any call");
  }
  ok(gate({ git: { [`show HEAD:supabase/migrations/${MIG}.sql`]: SQL.replace(/\n/g, "\r\n") } }).ok === true,
    "CRLF in the committed blob is normalized the same way the apply script normalizes the file");
  refused(gate({ git: { [`status --porcelain --untracked-files=all -- supabase/migrations/${MIG}.sql`]: " M supabase/migrations/x.sql" } }),
    "uncommitted changes", "an edited-after-commit migration is refused");
  refused(gate({ prError: new Error("no pull requests found") }), "could not find or read the open pull request", "no PR is refused");
  refused(gate({ pr: { state: "MERGED" } }), "is not open", "a closed or merged PR is refused");
  // TAHA'S 4-HOUR HOLD (Mason, 2026-11-06; enforced 2026-11-08). Every migration
  // PR is on the Sol list (supabase/), so a young PR waits for Taha or 4 hours.
  {
    const young = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const otherReview = readyPr.reviews;
    const go = readyPr.comments[0];
    refused(gate({ pr: { createdAt: young, comments: [] } }), "4-hour review hold", "a 30-minute-old PR with no word from Taha is refused");
    refused(gate({ pr: { createdAt: young, comments: [{ author: { login: "someoneelse" }, body: "lgtm" }] } }),
      "4-hour review hold", "another person's comment does not lift the hold");
    refused(gate({ pr: { createdAt: young, comments: [], reviews: [...otherReview, { author: { login: "TahaKhanAbdalli" }, state: "PENDING" }] } }),
      "4-hour review hold", "Taha's unposted (PENDING) review does not lift the hold");
    ok(gate({ pr: { createdAt: young, comments: [{ author: { login: "TahaKhanAbdalli" }, body: "Reviewed, fine." }, go] } }).ok === true,
      "a Taha comment lifts the hold on a young PR");
    ok(gate({ pr: { createdAt: young, reviews: [...otherReview, { author: { login: "TahaKhanAbdalli" }, state: "COMMENTED" }] } }).ok === true,
      "a posted Taha review lifts the hold on a young PR");
    ok(gate({ pr: { createdAt: young, author: { login: "TahaKhanAbdalli" } } }).ok === true,
      "Taha's own PR is not held for Taha");
    ok(gate({ pr: { createdAt: new Date(Date.now() - 4 * 60 * 60 * 1000 - 1000).toISOString() } }).ok === true,
      "a PR just over 4 hours old passes with no Taha comment");
    refused(gate({ pr: { createdAt: undefined } }), "cannot be checked", "an unreadable open time fails closed");
    refused(gate({ pr: { createdAt: young, comments: undefined } }), "cannot be checked", "an unreadable comment list fails closed");
  }
  // Sol HIGH, round 7: the PR's head must already contain its base.
  refused(gate({ behindBy: "2\n" }), "does not contain its base", "a PR head behind main is refused");
  refused(gate({ behindBy: new Error("HTTP 502") }), "does not contain its base", "an unanswerable compare fails closed");
  refused(gate({ behindBy: "" }), "does not contain its base", "an empty compare answer fails closed");
  ok(gate({ behindBy: "0\n" }).ok === true, "a head that contains its base passes");
  refused(gate({ pr: { baseRefName: "develop" } }), "does not target main", "a PR into another branch is refused");
  refused(gate({ pr: { baseRefName: "staging" } }), "staging database job applies it after the merge", "a PR into staging is never applied live before its merge");
  for (const head of ["claude/feature", "main", "hotfix/a/b", "release/next2", "release/other", ""]) {
    refused(gate({ pr: { headRefName: head } }), "is not the release PR (release/next) or a hotfix/<name> PR", `into main, only the release PR and a hotfix are applied live first (${head || "no head"})`);
  }
  // #1838 HIGH 1 (Mason's agents, 2026-11-12): a hotfix stamped above a migration waiting on staging would make live
  // refuse that one on release day.
  {
    const main = ["20270109100000_on_main.sql"];
    const staging = [...main, "20261231110000_m4b_old.sql", "20270110100000_waiting.sql"];
    ok(hotfixStampProblem({ stamp: "20270109110000", mainFiles: main, stagingFiles: staging }) === null, "a hotfix between main's newest and the waiting migration is fine");
    ok(/20270110100000/.test(hotfixStampProblem({ stamp: "20270110100000", mainFiles: main, stagingFiles: staging })), "a hotfix at the waiting stamp is refused");
    ok(/next-migration-stamp\.mjs --hotfix/.test(hotfixStampProblem({ stamp: "20270111000000", mainFiles: main, stagingFiles: staging })), "a hotfix above it is refused, with the fix");
    ok(hotfixStampProblem({ stamp: "20270111000000", mainFiles: main, stagingFiles: [...main, "20261231110000_m4b_old.sql"] }) === null,
      "a waiting migration below main's newest (already out of order, restamped on its own) doesn't count");
    ok(hotfixStampProblem({ stamp: "20270111000000", mainFiles: main, stagingFiles: main }) === null, "nothing waiting: anything goes");
  }
  const waitingTrees = { main: ["20260801000000_x.sql"], staging: ["20260801000000_x.sql", "20260810000000_waiting.sql"] };
  refused(gate({ trees: waitingTrees }), "a migration waiting on staging", "a hotfix stamped above a waiting staging migration is refused");
  ok(gate({ trees: { ...waitingTrees, staging: [...waitingTrees.staging.slice(0, 1), "20260901000000_later.sql"] } }).ok === true, "a hotfix below the waiting one passes");
  refused(gate({ treesError: new Error("HTTP 502") }), "could not list the migrations", "an unreadable listing fails closed");
  refused(gate({ openStaging: [["supabase/migrations/20260810000000_pending.sql"]] }), "a migration waiting on staging", "a migration in an open staging PR counts (Sol)");
  refused(gate({ openStaging: new Error("HTTP 502") }), "could not list the migrations", "unreadable open staging PRs fail closed");
  refused(gate({ trees: { main: [], staging: [] } }), "listed no migrations", "an empty listing fails closed");
  ok(gate({ trees: waitingTrees, pr: { headRefName: "release/next" } }).ok === true, "the release PR carries the waiting migrations itself: no stamp check");
  // #1838 HIGH 2: a PR that changes .github/workflows is judged by its own copy of the guard.
  refused(gate({ workflowsHead: "b".repeat(40) }), "changes .github/workflows", "a PR with its own workflows is refused");
  refused(gate({ workflowsHead: "b".repeat(40), pr: { headRefName: "release/next" } }), "changes .github/workflows", "a release with a workflow change is refused too");
  refused(gate({ workflowsMain: new Error("HTTP 502") }), "could not compare", "an unreadable main tree fails closed");
  refused(gate({ workflowsHead: "" }), "changes .github/workflows", "no workflows tree at HEAD is refused");
  // Sol (#1838): a guard result from before switch-on checked nothing.
  {
    const old = "2026-11-12T10:00:00Z";
    refused(gate({ pr: { statusCheckRollup: [readyPr.statusCheckRollup[0], { ...readyPr.statusCheckRollup[1], startedAt: old, completedAt: old }] } }),
      "from before the release flow was switched on", "a pre-switch-on guard result is refused");
    refused(gate({ pr: { statusCheckRollup: [readyPr.statusCheckRollup[0], { ...readyPr.statusCheckRollup[1], startedAt: old }] } }),
      "from before the release flow was switched on", "a run started before switch-on and finished after is refused (Luna)");
  }
  // Sol (#1838): a release guard result goes stale when staging moves after it ran.
  ok(gate({ pr: { headRefName: "release/next" } }).ok === true, "a release head that contains staging's tip passes");
  refused(gate({ pr: { headRefName: "release/next" }, stagingBehind: "3\n" }), "does not contain staging's tip", "a release head behind staging is refused");
  refused(gate({ pr: { headRefName: "release/next" }, stagingTip: new Error("HTTP 502") }), "does not contain staging's tip", "an unreadable staging tip fails closed");
  ok(gate({ stagingBehind: "3\n" }).ok === true, "a hotfix doesn't need staging's tip");
  refused(gate({ pr: { isCrossRepository: true } }), "comes from a fork", "a fork's branch is refused");
  refused(gate({ pr: { isCrossRepository: undefined } }), "comes from a fork", "an unknown origin is refused");
  // #1838, Taha's choice (13 Nov): an agent applies only within 30 minutes of Taha's "Ready to merge: <head>".
  {
    const t = (over = {}) => ({ author: { login: "TahaKhanAbdalli" }, body: `Ready to merge: ${HEAD_SHA.slice(0, 12)}`, createdAt: new Date().toISOString(), ...over });
    const now = Date.now();
    ok(readyToMergeProblem({ comments: [t()], head: HEAD_SHA, now }) === null, "Taha's fresh go-ahead for this head");
    ok(readyToMergeProblem({ comments: [t({ author: { login: "masonwells1" } })], head: HEAD_SHA, now }), "the shared account doesn't count");
    ok(readyToMergeProblem({ comments: [t({ createdAt: new Date(now - 31 * 60_000).toISOString() })], head: HEAD_SHA, now }), "older than 30 minutes doesn't count");
    ok(readyToMergeProblem({ comments: [t({ body: "Ready to merge: 123456789abc" })], head: HEAD_SHA, now }), "another head doesn't count");
    ok(readyToMergeProblem({ comments: [t({ body: `Ready to merge: ${HEAD_SHA.slice(0, 7)}` })], head: HEAD_SHA, now }), "seven characters are too few to name a head (Sol)");
    ok(readyToMergeProblem({ comments: [t({ body: "Ready to merge soon" })], head: HEAD_SHA, now }), "free text doesn't count");
    ok(readyToMergeProblem({ comments: undefined, head: HEAD_SHA, now }), "no comment list fails closed");
  }
  refused(gate({ pr: { comments: [] } }), "Taha hasn't given the go-ahead", "an apply without Taha's go-ahead is refused");
  refused(gate({ pr: { headRefName: "release/next", comments: [] } }), "Taha hasn't given the go-ahead", "the release too");
  // Mason's Decision A (2026-11-12): his agents apply a release's migrations from the release PR itself.
  ok(gate({ pr: { headRefName: "release/next" } }).ok === true, "the release PR's migration applies live before its merge");
  // Mason, 2026-11-25: release/next skips the 4-hour hold (its changes were each held on staging),
  // and his `taha override #<PR> <code> unavailable: <reason>` stands in for Taha's go-ahead and the hold; a plain override does not.
  {
    const young = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    refused(gate({ pr: { headRefName: "release/next", createdAt: young, comments: [] } }), "Taha hasn't given the go-ahead",
      "a young release is not refused for the 4-hour hold, only for the go-ahead");
    const asked = gate({ pr: { createdAt: young, comments: [] } });
    refused(asked, "4-hour review hold", "a young hotfix is still held");
    const code = /taha override #900 (\d{6})/.exec(String(asked.reason))?.[1];
    ok(Boolean(code), "the refusal hands Mason an override code for this PR");
    const stateDir = path.join(gateDir, ".claude", "session-state");
    const overrideFile = path.join(stateDir, "taha-lane-override-pr900.json");
    ok(/unavailable: <why Taha can't>/.test(String(asked.reason)), "and says it needs Taha to be unavailable");
    ok(recordTahaLaneOverride({ dirs: [stateDir], pullRequest: 900, code }).ok === true, "Mason's plain override records");
    try {
      refused(gate({ pr: { createdAt: young, comments: [] } }), "4-hour review hold", "a plain override does not lift the hold on a live apply");
      refused(gate({ pr: { headRefName: "release/next", comments: [] } }), "Taha hasn't given the go-ahead", "nor Taha's go-ahead on the release");
    } finally { rmSync(overrideFile, { force: true }); }
    const code2 = /taha override #900 (\d{6})/.exec(String(gate({ pr: { createdAt: young, comments: [] } }).reason))?.[1];
    ok(recordTahaLaneOverride({ dirs: [stateDir], pullRequest: 900, code: code2, tahaUnavailable: "out sick today" }).ok === true, "Mason's unavailable override records");
    try {
      // Taha's audit (2026-11-25): an override-allowed live apply tags him on the PR, or is refused.
      refused(gate({ pr: { createdAt: young, comments: [] } }), "comment telling Taha could not be posted", "no comment posted → the apply is refused");
      const posts = [];
      ok(gate({ pr: { createdAt: young, comments: [] }, posts }).ok === true, "Mason's override lifts the hold and the go-ahead on a hotfix");
      ok(posts.length === 1 && posts[0].includes("repos/{owner}/{repo}/issues/900/comments")
        && posts[0].some((a) => a.startsWith("body=@TahaKhanAbdalli") && a.includes(HEAD_SHA) && !a.includes("out sick today")), "and tags Taha on the PR, naming the head but not Mason's private reason (Sol)");
      ok(gate({ pr: { createdAt: young, comments: [] }, posts }).ok === true && posts.length === 1, "Taha is told once per migration, not on every retry");
      // The release gets its own first post (Sol): clear the hotfix's receipt.
      const saved = JSON.parse(readFileSync(overrideFile, "utf8"));
      writeFileSync(overrideFile, JSON.stringify({ ...saved, tahaToldApplyFor: [] }));
      ok(gate({ pr: { headRefName: "release/next", comments: [] }, posts }).ok === true, "and on the release");
      ok(posts.length === 2 && posts[1].some((a) => a.startsWith("body=@TahaKhanAbdalli")), "which tags Taha too");
      ok(gate({ pr: { comments: [] }, migName: "20260101000001_second", posts }).ok === true, "a second migration on the same head applies");
      ok(posts.length === 3 && posts[2].some((a) => a.includes("20260101000001_second")), "is told to Taha too, by name (Luna, round 2)");
      ok(JSON.parse(readFileSync(overrideFile, "utf8")).kind === "apply", "the override came from the apply refusal's code (Sol)");
      const quiet = [];
      ok(gate({ posts: quiet }).ok === true && quiet.length === 0, "when Taha's own go-ahead lets it through, no override comment");
      ok(gate({ pr: { comments: [] }, git: { "rev-parse HEAD": `${"e".repeat(40)}\n` } }).ok === false, "but never the other gates");
      refused(gate({ pr: { number: 901, comments: [] } }), "Taha hasn't given the go-ahead", "another PR is not covered");
      // Live applies: the override covers only the head it was issued for (Luna, PR 1 round 1).
      const pushed = "f".repeat(40);
      refused(gate({ pr: { comments: [], headRefOid: pushed }, git: { "rev-parse HEAD": `${pushed}\n` }, posts }), "Taha hasn't given the go-ahead", "a later push needs a new code");
    } finally { rmSync(overrideFile, { force: true }); }
    refused(gate({ pr: { comments: [] } }), "Taha hasn't given the go-ahead", "without the override the go-ahead is needed again");
  }
  // Taha, 2026-11-26: his own taha-unavailable label stands in for his go-ahead and the hold, 30 minutes, this head only.
  {
    const young = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const now = Date.now();
    const label = { name: "taha-unavailable" };
    const added = (over = {}) => ({ event: "labeled", label, actor: { login: "TahaKhanAbdalli", id: 50602678 }, created_at: new Date(now - 5 * 60_000).toISOString(), ...over });
    const commit = { event: "committed", sha: HEAD_SHA };
    const pushed = (minutesAgo, after = HEAD_SHA) => ({ after, timestamp: new Date(now - minutesAgo * 60_000).toISOString() });
    const t = (events, labels = [label], pushes = [pushed(20)]) => ({ events, labels, pushes, head: HEAD_SHA, now });
    ok(tahaUnavailableLabelled(t([commit, added()])) === true, "Taha's fresh label after the head counts");
    ok(tahaUnavailableLabelled(t([commit, added({ actor: { login: "MasonWells1", id: 1 } })])) === false, "Mason's shared account doesn't count");
    ok(tahaUnavailableLabelled(t([commit, added({ actor: { login: "TahaKhanAbdalli", id: 999 } })])) === false, "another account under Taha's old login doesn't count (Luna, PR 3)");
    ok(tahaUnavailableLabelled(t([commit, added({ actor: { login: "taha-renamed", id: 50602678 } })])) === true, "his account after a rename still counts");
    ok(tahaUnavailableLabelled(t([commit, added({ created_at: new Date(now - 31 * 60_000).toISOString() })])) === false, "older than 30 minutes doesn't count");
    ok(tahaUnavailableLabelled(t([added(), commit], [label], [pushed(2)])) === false, "a label added before the latest push doesn't count");
    ok(tahaUnavailableLabelled(t([commit, added()], [])) === false, "a label since removed doesn't count");
    // Luna, PR 3: head A, label, push B, force-push back to A.
    const other = { event: "committed", sha: "b".repeat(40) };
    ok(tahaUnavailableLabelled(t([commit, added(), other, { event: "head_ref_force_pushed" }], [label], [pushed(2), pushed(8, "b".repeat(40)), pushed(20)])) === false, "a force-push back to an older head needs the label again");
    ok(tahaUnavailableLabelled(t([commit, added(), other, commit], [label], [pushed(2), pushed(20)])) === false, "the head's latest arrival is what counts");
    ok(tahaUnavailableLabelled(t([commit, other, { event: "head_ref_force_pushed" }, added()], [label], [pushed(10), pushed(15, "b".repeat(40))])) === true, "a label after the force-push counts");
    ok(tahaUnavailableLabelled(t([commit, added(), added({ event: "unlabeled" })])) === false, "an unlabel after it voids it");
    ok(tahaUnavailableLabelled(t([commit, added({ label: { name: "hotfix-backport" } })])) === false, "another label doesn't count");
    ok(tahaUnavailableLabelled(t([added(), commit])) === true, "a future-dated commit listed after the label doesn't hide it: push time decides (Luna, PR 3 round 4)");
    ok(tahaUnavailableLabelled({ events: undefined, labels: [label], head: HEAD_SHA, now }) === false, "an unreadable timeline fails closed");
    // Taha's review of #2668, HIGH 1: the timeline orders commits by commit date; a commit made before his label but
    // pushed after it sits before the label there, so push time decides.
    ok(tahaUnavailableLabelled(t([commit, added()], [label], [pushed(2)])) === false, "a head pushed after his label doesn't count, whatever the timeline order");
    ok(tahaUnavailableLabelled(t([commit, added()], [label], [pushed(2), pushed(20)])) === false, "the head's latest push decides");
    ok(tahaUnavailableLabelled(t([commit, added()], [label], [pushed(2, "b".repeat(40)), pushed(20)])) === false, "a newer push of another head: the branch moved on, so it doesn't count (advisory Sol, PR 3)");
    ok(tahaUnavailableLabelled(t([commit, added()], [label], [])) === false, "no push of this head found doesn't count");
    ok(tahaUnavailableLabelled(t([commit, added()], [label], null)) === false, "unreadable push activity fails closed");

    const quiet = [];
    ok(gate({ pr: { createdAt: young, comments: [] }, timeline: [commit, added()], prLabels: [label], posts: quiet }).ok === true,
      "Taha's label lifts the 4-hour hold and the go-ahead on a hotfix");
    ok(quiet.length === 0, "and no override comment is posted (the signal came from him)");
    ok(gate({ pr: { headRefName: "release/next", comments: [] }, timeline: [commit, added()], prLabels: [label] }).ok === true, "and on the release");
    const asked = gate({ pr: { createdAt: young, comments: [] }, timeline: [commit, added({ actor: { login: "masonwells1" } })], prLabels: [label] });
    refused(asked, "4-hour review hold", "someone else's label does not");
    ok(/taha-unavailable/.test(String(asked.reason)) && /unavailable: <why Taha can't>/.test(String(asked.reason)), "the refusal names the label and keeps Mason's override as the backup");
    refused(gate({ pr: { createdAt: young, comments: [] }, timeline: new Error("HTTP 502"), prLabels: [label] }), "4-hour review hold", "an unreadable timeline fails closed");
    refused(gate({ pr: { createdAt: young, comments: [] }, timeline: [commit, added()], prLabels: [label], pushes: [{ after: HEAD_SHA, timestamp: new Date().toISOString() }] }), "4-hour review hold",
      "the gate reads push times: a head pushed after the label is refused (Taha, #2668 HIGH 1)");
    refused(gate({ pr: { createdAt: young, comments: [] }, timeline: [commit, added()], prLabels: [label], pushes: new Error("HTTP 502") }), "4-hour review hold", "unreadable push activity fails closed");
    const full = Array.from({ length: 100 }, () => ({ event: "commented" }));
    refused(gate({ pr: { createdAt: young, comments: [] }, timeline: [...full.slice(0, 98), commit, added()], prLabels: [label] }), "4-hour review hold",
      "a full first page (more may follow, never ending here) is never read as complete");
    ok(gate({ pr: { comments: [] }, git: { "rev-parse HEAD": `${"e".repeat(40)}\n` }, timeline: [commit, added()], prLabels: [label] }).ok === false, "but never the other gates");
  }
  // A proof made under the release-only rules proves only the release PR, never a hotfix (Sol r8, #2226).
  {
    const proofFile = path.join(gateDir, ".claude", "session-state", `codex-review-${HEAD_SHA}.json`);
    writeFileSync(proofFile, JSON.stringify({ ...goodProof, review_ref: "origin/main", release_rules: true }));
    try {
      refused(gate(), "no fresh gpt-6.2-sol/high proof", "a release-rules proof does not prove a hotfix");
      writeFileSync(proofFile, JSON.stringify({ ...goodProof, review_ref: "origin/main", release_rules: false }));
      ok(gate().ok === true, "a hotfix's own main review still proves it");
      // Nor a proof that records no review kind, or a staging review (Sol r1 HIGH 3 and LOW on the follow-up).
      const { review_ref: _ref, release_rules: _rules, ...unkinded } = goodProof;
      for (const [proof, why] of [[unkinded, "a proof with no review kind"], [{ ...goodProof, review_ref: "origin/staging" }, "a staging review"]]) {
        writeFileSync(proofFile, JSON.stringify(proof));
        refused(gate(), "no fresh gpt-6.2-sol/high proof", `${why} does not prove a hotfix`);
      }
      // Mason, 2026-12-17: the release head needs no Sol of its own; a hotfix still does, and every other release check stays.
      rmSync(proofFile, { force: true });
      ok(gate({ pr: { headRefName: "release/next" } }).ok === true, "the release PR applies with no Sol proof on its head");
      refused(gate(), "no fresh gpt-6.2-sol/high proof", "a hotfix with no Sol proof is refused");
      refused(gate({ pr: { headRefName: "release/next", comments: [] } }), "Taha hasn't given the go-ahead", "a release with no Sol proof still waits for Taha");
      refused(gate({ pr: { headRefName: "release/next" }, stagingBehind: "1\n" }), "does not contain staging's tip", "and must hold staging's tip");
      refused(gate({ pr: { headRefName: "release/next", statusCheckRollup: [] } }), "not merge-ready", "and needs its green checks");
    } finally {
      writeFileSync(proofFile, JSON.stringify(goodProof));
    }
  }
  // The name alone is not enough: main's release guard must have passed on this head.
  const build = readyPr.statusCheckRollup[0];
  const guardRun = readyPr.statusCheckRollup[1];
  for (const head of ["release/next", "hotfix/test-fix"]) {
    refused(gate({ pr: { headRefName: head, statusCheckRollup: [build] } }), "no green \"Release flow guard (main)\"", `${head}: a missing release guard is refused`);
    refused(gate({ pr: { headRefName: head, statusCheckRollup: [build, { ...guardRun, conclusion: "SKIPPED" }] } }), "no green \"Release flow guard (main)\"", `${head}: a skipped release guard is refused`);
    refused(gate({ pr: { headRefName: head, statusCheckRollup: [build, { ...guardRun, status: "IN_PROGRESS", conclusion: "" }] } }), "not merge-ready", `${head}: a running release guard is refused`);
    refused(gate({ pr: { headRefName: head, statusCheckRollup: [build, { ...guardRun, name: "Release flow guard (staging)" }] } }), "no green \"Release flow guard (main)\"", `${head}: the staging guard does not count`);
    refused(gate({ pr: { headRefName: head, statusCheckRollup: [build, { ...guardRun, workflowName: "Other" }] } }), "no green \"Release flow guard (main)\"", `${head}: a job of that name in another workflow does not count`);
  }
  const earlier = new Date(Date.now() - 60000).toISOString();
  ok(gate({ pr: { headRefName: "release/next", statusCheckRollup: [build, { ...guardRun, conclusion: "FAILURE", startedAt: earlier, completedAt: earlier }, guardRun] } }).ok === true,
    "a release guard that failed, then passed on a re-run, counts as green");
  refused(gate({ pr: { headRefOid: "c".repeat(40) } }), "is not this checkout's HEAD", "a checkout behind or ahead of the PR head is refused");
  refused(gate({ pr: { reviewDecision: "CHANGES_REQUESTED" } }), "CHANGES_REQUESTED", "an open objection is refused");
  // CodeRabbit is advisory since 2026-10-19 (Mason): its approval is not a landing condition.
  ok(gate({ pr: { reviews: [], reviewDecision: null } }).ok === true, "a ready PR with no CodeRabbit approval passes");
  // Leaving CodeRabbit (Mason, 2026-10-29): an unlabelled migration PR needs no review.
  labelled = false;
  ok(gate({ crStatuses: [] }).ok === true, "an unlabelled migration PR applies with no CodeRabbit review");
  labelled = true;
  // A labelled PR needs a completed CodeRabbit review of its head before its
  // migration applies, read fail-closed.
  refused(gate({ crStatuses: [] }), "needs a completed CodeRabbit review",
    "a migration PR CodeRabbit never reviewed is refused");
  refused(gate({ crStatuses: [{ ...crDone[0], description: "Review rate limited" }] }), "needs a completed CodeRabbit review",
    "a rate-limited CodeRabbit status is not a review");
  refused(gate({ crStatuses: [{ ...crDone[0], creator: { login: "masonwells1" } }] }), "needs a completed CodeRabbit review",
    "a completed status posted by anyone but CodeRabbit does not count");
  // Mason's "skip coderabbit" (2026-10-22) waives the missing review for the
  // session he said it in, and nothing else.
  {
    const stateDirs = [path.join(gateDir, ".claude", "session-state")];
    const skipSession = "skip-session-0001";
    ok(recordCodeRabbitSkip({ dirs: stateDirs, sessionId: skipSession, pullRequest: 901, said: "skip coderabbit #901" }) !== null,
      "a waiver for ANOTHER PR is recorded");
    refused(gate({ crStatuses: [], sessionId: skipSession }), "needs a completed CodeRabbit review",
      "a waiver naming another PR does not let this PR's migration apply (Mason, 2026-10-22: per PR)");
    ok(recordCodeRabbitSkip({ dirs: stateDirs, sessionId: skipSession, pullRequest: 900, said: "skip coderabbit #900" }) !== null,
      "the waiver for this PR is recorded");
    const skipped = gate({ crStatuses: [], sessionId: skipSession });
    ok(skipped.ok === true && skipped.coderabbitSkippedBy?.pullRequest === 900,
      `a migration PR with no CodeRabbit review applies when Mason said skip coderabbit #900 in this session (${skipped.reason || ""})`);
    refused(gate({ crStatuses: [], sessionId: "other-session-0002" }), "needs a completed CodeRabbit review",
      "the waiver does not carry to another session");
    refused(gate({ crStatuses: [] }), "needs a completed CodeRabbit review", "an apply with no session id gets no waiver");
    refused(gate({ crStatuses: [], sessionId: skipSession, threads: [crThread(false)] }), "unresolved CodeRabbit comment thread",
      "the waiver does not excuse an unanswered CodeRabbit thread");
    refused(gate({ crError: new Error("HTTP 502"), sessionId: skipSession }), "fail closed",
      "the waiver does not excuse an unreadable requirement answer");
    ok(gate({ sessionId: skipSession }).coderabbitSkippedBy === undefined, "a reviewed PR is not marked as skipped");
    // Codex App P2 on #1035: the same number in another repository gets no waiver.
    refused(gate({ crStatuses: [], sessionId: skipSession, pr: { url: "https://github.com/other/repo/pull/900" } }),
      "needs a completed CodeRabbit review", "a waiver for #900 here does not cover other/repo#900");
    refused(gate({ crStatuses: [], sessionId: skipSession, pr: { url: undefined } }),
      "needs a completed CodeRabbit review", "a PR whose repository cannot be read gets no waiver");
    cancelCodeRabbitSkip({ dirs: stateDirs, sessionId: skipSession });
    refused(gate({ crStatuses: [], sessionId: skipSession }), "needs a completed CodeRabbit review", "a cancelled waiver no longer counts");
    // Codex App P2 and the final Sol review on #1035: waivers live in the MAIN
    // checkout's state folder (found through git's shared folder), so an apply
    // from a subfolder or another worktree finds the same one.
    const mainDir = tempDir("crx-skip-main-");
    const COMMON = "rev-parse --path-format=absolute --git-common-dir";
    try {
      mkdirSync(path.join(mainDir, ".claude"), { recursive: true });
      recordCodeRabbitSkip({ dirs: [path.join(mainDir, ".claude", "session-state")], sessionId: skipSession, pullRequest: 900, said: "skip coderabbit #900" });
      ok(gate({ crStatuses: [], sessionId: skipSession, git: { [COMMON]: `${path.join(mainDir, ".git")}\n` } }).ok === true,
        "a waiver in the main checkout's state folder is found from a worktree");
      refused(gate({ crStatuses: [], sessionId: skipSession, git: { [COMMON]: new Error("not a repo") } }),
        "needs a completed CodeRabbit review", "a failed shared-folder lookup finds no waiver");
      refused(gate({ crStatuses: [], sessionId: skipSession, git: { [COMMON]: `${path.join(mainDir, "bare.git")}\n` } }),
        "needs a completed CodeRabbit review", "a shared folder that is not <checkout>/.git finds no waiver");
    } finally {
      rmSync(mainDir, { recursive: true, force: true });
    }
  }
  refused(gate({ crError: new Error("HTTP 502") }), "fail closed", "an unreadable requirement answer refuses the apply");
  refused(gate({ crHead: "d".repeat(40) }), "could not be read for this exact head",
    "a requirement answer for a different head refuses the apply");
  // …but its unanswered threads block an apply exactly as they block the merge (Luna round 2, HIGH),
  // and an apply fails CLOSED when the threads cannot be read.
  refused(gate({ threads: [crThread(false)] }), "unresolved CodeRabbit comment thread", "an unresolved CodeRabbit thread on an older commit is refused");
  ok(gate({ threads: [crThread(true)] }).ok === true, "a resolved CodeRabbit thread does not block");
  ok(gate({ threads: [crThread(false, true)] }).ok === true, "an outdated CodeRabbit thread does not block");
  refused(gate({ threadsError: new Error("HTTP 502") }), "fail closed", "an unreadable thread list refuses the apply");
  refused(gate({ threadsMore: true }), "could not be read completely", "a partly read thread list refuses the apply");
  // Luna round 8: same fail-closed counter as the merge gates, bound to the checked head.
  refused(gate({ threads: [{ isResolved: false, comments: { totalCount: 1, nodes: [{ author: null }] } }] }),
    "could not be read completely", "a thread whose author cannot be read refuses the apply");
  refused(gate({ threadsHead: "d".repeat(40) }), "head moved while it was being checked",
    "a thread answer for a different head refuses the apply");
  // Mason, 2026-11-08: Taha's plain PR comment blocks the live apply until answered, as it blocks the merge.
  const TAHA_URL = "https://github.com/x/y/pull/900#issuecomment-5";
  const tahaSays = { author: { __typename: "User", login: "TahaKhanAbdalli" }, url: TAHA_URL, body: "this breaks rush pricing" };
  refused(gate({ mates: [tahaSays] }), TAHA_URL, "an unanswered Taha comment refuses the apply");
  ok(gate({ mates: [tahaSays, { author: { __typename: "User", login: "masonwells1" }, url: "u2", body: `${TAHA_URL} fixed in abc` }] }).ok === true,
    "a Taha comment answered with its link does not block");
  ok(gate({ mates: [{ author: { __typename: "Bot", login: "vercel" }, url: "u3", body: "deployed" }] }).ok === true, "a bot comment does not block");
  refused(gate({ matesError: new Error("HTTP 502") }), "cannot be ruled out", "an unreadable comment list refuses the apply");
  refused(gate({ matesMore: true }), "more comments than the gate reads", "a partly read comment list refuses the apply");
  refused(gate({ pr: { mergeStateStatus: "BLOCKED" } }), "not merge-ready", "a PR that is not CLEAN is refused");
  refused(gate({ pr: { statusCheckRollup: [{ ...readyPr.statusCheckRollup[0], conclusion: "FAILURE" }] } }), "not merge-ready",
    "a failed check is refused");
  refused(gate({ pr: { baseRefOid: "d".repeat(40) } }), "no fresh gpt-6.2-sol/high proof", "a proof bound to another base is refused");
  refused(gate({ migName: "" }), "migration name is missing", "no migration name fails closed");
  writeFileSync(path.join(gateDir, ".claude", "session-state", `codex-review-${HEAD_SHA}.json`),
    JSON.stringify({ ...goodProof, model: "gpt-6-luna" }));
  refused(gate(), "no fresh gpt-6.2-sol/high proof", "a non-Sol proof is refused");
  writeFileSync(path.join(gateDir, ".claude", "session-state", `codex-review-${HEAD_SHA}.json`),
    JSON.stringify({ ...goodProof, timestamp: new Date(Date.now() - 2 * 60 * 60_000).toISOString() }));
  ok(gate().ok === true, "a two-hour-old exact-head Sol proof still passes the apply gate (Mason, 2026-10-29)");
  writeFileSync(path.join(gateDir, ".claude", "session-state", `codex-review-${HEAD_SHA}.json`),
    JSON.stringify({ ...goodProof, timestamp: new Date(Date.now() - 25 * 60 * 60_000).toISOString() }));
  refused(gate(), "no fresh gpt-6.2-sol/high proof", "a proof older than 24 hours is refused");
}

// ── OWNER APPROVAL (Mason, 2026-09-29): his Windows Hello signature lets a parked
// migration continue to the SAME checks as every other one — through the apply
// script's door only, never the MCP tool's, and never past a missing proof or a
// PR that is not ready. A software key stands in for the Windows Hello key; the
// signature format is proven on the real key by scripts/owner-approval-setup.mjs.
{
  const OWNER_HEAD = "e".repeat(40);
  const mason = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const spki = (kp) => kp.publicKey.export({ type: "spki", format: "der" });
  const masonKeys = () => ({ pinned: spki(mason), live: spki(mason) });
  const readyLanding = () => ({ ok: true, pullRequest: 843, head: OWNER_HEAD });
  const parkedSql = {
    "deletes-data": "DROP TABLE public.customers;\n",
    "overwrites-data": "UPDATE public.invoices SET total_amount_cents = 0;\n",
    "changes-access": "GRANT SELECT ON public.customers TO anon;\n",
  };
  // His reply as Claude Code writes it, just after the reply hook marked where it lands.
  const replyDir = tempDir("crx-apply-reply-");
  let replies = 0;
  const markFor = (content) => {
    // Claude Code names a transcript by its session id; the apply checks the receipt against it.
    const tdir = path.join(replyDir, `t${replies++}`);
    mkdirSync(tdir, { recursive: true });
    const f = path.join(tdir, "sess-mason-chat-0001.jsonl");
    const said = (id, text) => JSON.stringify({ type: "assistant", message: { id, role: "assistant", content: [{ type: "text", text }] } });
    writeFileSync(f, `${said("m1", "Approve this ONE change ...")}\n`);
    const mark = replyMark(f, "approve 482913");
    appendFileSync(f, `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n${said("m2", "Applying.")}\n`);
    return mark;
  };
  const WORDS_ALONE = markFor("approve 482913");
  const approvalFor = (sql, over = {}, approval = {}) => {
    const issued = Date.now() - 60 * 60_000;
    const payload = buildApprovalPayload({
      project: "rhyzpcqhnizqbxphqdkr",
      migration: MIG,
      queryHash: createHash("sha256").update(sql).digest("hex"),
      pullRequest: 843,
      prHead: OWNER_HEAD,
      categories: parkedCategories(sql),
      issuedAt: new Date(issued).toISOString(),
      expiresAt: new Date(issued + OWNER_REQUEST_MAX_AGE_MS).toISOString(),
      nonce: `nonce-${Math.random().toString(16).slice(2)}`,
      code: "482913",
      sessionId: "sess-mason-chat-0001",
      ...over,
    });
    return {
      payload, approvedAt: new Date(Date.now() - 60_000).toISOString(), via: OWNER_APPROVAL_VIA, reply: "approve 482913", replyMark: WORDS_ALONE, ...approval,
    };
  };
  const ownerFixture = (sql, { approval, proofs = true, used = null } = {}) => {
    const h = createHash("sha256").update(sql).digest("hex");
    const root = fixture({
      migrationFile: sql,
      proof: proofs ? { migration: MIG, timestamp: iso(0), reviewers: ["rls-security-reviewer", "migration-drift-reviewer"], findings: "clean", queryHash: h } : null,
      codexProof: proofs ? { ...goodCodex, queryHash: h } : null,
    });
    const stateDir = path.join(root, ".claude", "session-state");
    if (approval) writeFileSync(path.join(stateDir, `owner-approval-${SAFE}.json`), JSON.stringify(approval), "utf8");
    if (used) writeFileSync(path.join(stateDir, `owner-approval-used-${used}.json`), "{}", "utf8");
    return root;
  };
  const scriptDoor = (root, sql, over = {}) => evaluate(root, {
    query: sql, ownerApprovalDoor: true, ownerSessionId: "sess-mason-chat-0001", ownerTrustCheck: () => {}, landingGate: readyLanding, ...over,
  });

  // Mason, 2026-11-11 ("All but deletions"): overwriting rows or changing access
  // lands on the normal proofs through either door, with no approval at all.
  for (const category of ["overwrites-data", "changes-access"]) {
    const sql = parkedSql[category];
    allows(evaluate(ownerFixture(sql), { query: sql, landingGate: readyLanding }),
      `${category}: lands on the normal proofs through the MCP door with no approval`);
    allows(scriptDoor(ownerFixture(sql), sql, { ownerTrustCheck: () => { throw new Error("must not be run"); } }),
      `${category}: the apply script's door never asks for an approval`);
    denies(evaluate(ownerFixture(sql, { proofs: false }), { query: sql, landingGate: readyLanding }),
      "without subagent review proof", `${category}: still needs the reviewer proof`);
  }
  // A crashed rewrite/access check is unknown, not safe: it still needs Mason.
  ok(ownerApprovalNeeded([{ category: "changes-access", reason: "access-check error (boom) — failing closed" }]).length === 1,
    "a crashed access check still waits for Mason");
  ok(ownerApprovalNeeded([{ category: "overwrites-data", reason: "data-rewrite check error (boom) — failing closed" }]).length === 1,
    "a crashed rewrite check still waits for Mason");
  ok(ownerApprovalNeeded(parkedCategories(parkedSql["overwrites-data"] + parkedSql["changes-access"], { history: [] })).length === 0,
    "a plain rewrite plus a grant needs no approval");
  // Codex P1, PR #1799: a row change fires the table's triggers.
  const delTrigger = "CREATE FUNCTION public.t_del() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN DELETE FROM public.customers; RETURN NEW; END $$;\n" +
    "CREATE TRIGGER t_del AFTER UPDATE ON public.invoices FOR EACH ROW EXECUTE FUNCTION public.t_del();\n";
  const touchTrigger = "CREATE FUNCTION public.t_touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;\n" +
    "CREATE TRIGGER t_touch BEFORE UPDATE ON public.invoices FOR EACH ROW EXECUTE FUNCTION public.t_touch();\n";
  const upd = "UPDATE public.invoices SET notes = NULL;\n";
  ok(ownerApprovalNeeded(parkedCategories(delTrigger + upd, { history: [] })).length >= 1,
    "an UPDATE that fires a deleting trigger defined in the same migration waits for Mason");
  ok(ownerApprovalNeeded(parkedCategories(upd, { history: [{ name: "a.sql", text: delTrigger }] })).length >= 1,
    "an UPDATE that fires a deleting trigger from an earlier migration waits for Mason");
  ok(ownerApprovalNeeded(parkedCategories("CREATE FUNCTION public.w() RETURNS void LANGUAGE plpgsql AS $$ BEGIN UPDATE public.invoices SET notes = NULL; END $$;\nSELECT public.w();\n",
    { history: [{ name: "a.sql", text: delTrigger }] })).length >= 1,
    "an UPDATE inside a called function that fires a deleting trigger waits for Mason");
  ok(ownerApprovalNeeded(parkedCategories(upd, { history: [{ name: "a.sql", text: touchTrigger }] })).length === 0,
    "an UPDATE that fires only a harmless trigger still needs no approval");
  ok(ownerApprovalNeeded(parkedCategories(upd, { history: [{ name: "a.sql", text: delTrigger.replace("AFTER UPDATE", "AFTER DELETE") }] })).length === 0,
    "a DELETE-only trigger is not fired by an UPDATE");
  ok(ownerApprovalNeeded(parkedCategories(upd, { history: [{ name: "a.sql", text: delTrigger.replace("AFTER UPDATE", "AFTER DELETE OR UPDATE OF notes") }] })).length >= 1,
    "an 'UPDATE OF column' trigger still counts");
  const insTrigger = delTrigger.replace("AFTER UPDATE ON public.invoices", "AFTER INSERT ON public.audit_log");
  const ins = "INSERT INTO public.audit_log (message) VALUES ('repaired');\n";
  ok(ownerApprovalNeeded(parkedCategories(upd + ins, { history: [{ name: "a.sql", text: insTrigger }] })).length >= 1,
    "an UPDATE then a plain INSERT that fires a deleting trigger waits for Mason");
  ok(ownerApprovalNeeded(parkedCategories(`CREATE FUNCTION public.w() RETURNS void LANGUAGE plpgsql AS $$ BEGIN ${ins} END $$;\nSELECT public.w();\n` + upd,
    { history: [{ name: "a.sql", text: insTrigger }] })).length >= 1,
    "a plain INSERT inside a called function that fires a deleting trigger waits for Mason");
  ok(ownerApprovalNeeded(parkedCategories(upd + ins, { history: [{ name: "a.sql", text: touchTrigger }] })).length === 0,
    "an UPDATE plus a plain INSERT with no deleting trigger still needs no approval");
  ok(ownerApprovalNeeded(parkedCategories(upd)).length >= 1,
    "an UPDATE with no migration history to read triggers from waits for Mason");
  // Security review + Luna, 2026-11-11: a delete the rewrite/access checks find
  // (inside a called function, dynamic SQL, unreadable SQL) is still Mason's.
  for (const [label, sql] of [
    ["a called function that DELETEs", "CREATE FUNCTION public.z() RETURNS void LANGUAGE plpgsql AS $$ BEGIN DELETE FROM public.customers; END $$;\nSELECT public.z();\n"],
    ["a called function that TRUNCATEs", "CREATE FUNCTION public.z() RETURNS void LANGUAGE plpgsql AS $$ BEGIN TRUNCATE public.customers; END $$;\nSELECT public.z();\n"],
    ["dynamic SQL in a DO block", "DO $$ BEGIN EXECUTE 'DELE' || 'TE FROM public.customers'; END $$;\n"],
    // Codex P1, PR #1799: an earlier plain rewrite or grant must not hide a later delete.
    ["an UPDATE then a called function that DELETEs", "UPDATE public.invoices SET notes = NULL;\nCREATE FUNCTION public.z() RETURNS void LANGUAGE plpgsql AS $$ BEGIN DELETE FROM public.customers; END $$;\nSELECT public.z();\n"],
    ["a called function that UPDATEs and DELETEs", "CREATE FUNCTION public.z() RETURNS void LANGUAGE plpgsql AS $$ BEGIN UPDATE public.invoices SET notes = NULL; DELETE FROM public.customers; END $$;\nSELECT public.z();\n"],
    ["a called UPDATE function, then a called DELETE function", "CREATE FUNCTION public.y() RETURNS void LANGUAGE plpgsql AS $$ BEGIN UPDATE public.invoices SET notes = NULL; END $$;\nCREATE FUNCTION public.z() RETURNS void LANGUAGE plpgsql AS $$ BEGIN DELETE FROM public.customers; END $$;\nSELECT public.y();\nSELECT public.z();\n"],
    ["a called function that MERGEs (can delete matched rows)", "CREATE FUNCTION public.z() RETURNS void LANGUAGE plpgsql AS $$ BEGIN UPDATE public.invoices SET notes = NULL; MERGE INTO public.customers c USING public.x s ON c.id = s.id WHEN MATCHED THEN DELETE; END $$;\nSELECT public.z();\n"],
    ["a called function that UPDATEs and drops a table", "CREATE FUNCTION public.z() RETURNS void LANGUAGE plpgsql AS $$ BEGIN UPDATE public.invoices SET notes = NULL; DROP TABLE public.customers; END $$;\nSELECT public.z();\n"],
    ["a called function that UPDATEs and drops a column", "CREATE FUNCTION public.z() RETURNS void LANGUAGE plpgsql AS $$ BEGIN UPDATE public.invoices SET notes = NULL; ALTER TABLE public.customers DROP COLUMN email; END $$;\nSELECT public.z();\n"],
    ["a called function that drops a column without the COLUMN word", "CREATE FUNCTION public.z() RETURNS void LANGUAGE plpgsql AS $$ BEGIN UPDATE public.invoices SET notes = NULL; ALTER TABLE public.customers DROP email; END $$;\nSELECT public.z();\n"],
    ["a called function that UPDATEs and drops a type with CASCADE", "CREATE FUNCTION public.z() RETURNS void LANGUAGE plpgsql AS $$ BEGIN UPDATE public.invoices SET notes = NULL; DROP TYPE public.customer_kind CASCADE; END $$;\nSELECT public.z();\n"],
    ["a called function that UPDATEs and drops a domain with CASCADE", "CREATE FUNCTION public.z() RETURNS void LANGUAGE plpgsql AS $$ BEGIN UPDATE public.invoices SET notes = NULL; DROP DOMAIN public.money_cents CASCADE; END $$;\nSELECT public.z();\n"],
    ["a GRANT then dynamic SQL", "GRANT SELECT ON public.customers TO anon;\nDO $$ BEGIN EXECUTE 'DELE' || 'TE FROM public.customers'; END $$;\n"],
    // Codex P2: a deleting function past the call-depth limit (ten links deep).
    ["a delete ten calls deep behind an UPDATE", Array.from({ length: 10 }, (_, i) =>
      `CREATE FUNCTION public.c${i}() RETURNS void LANGUAGE plpgsql AS $$ BEGIN ${i === 0 ? "UPDATE public.invoices SET notes = NULL; " : ""}${i < 9 ? `PERFORM public.c${i + 1}();` : "DELETE FROM public.customers;"} END $$;\n`).join("") + "SELECT public.c0();\n"],
  ]) {
    ok(ownerApprovalNeeded(parkedCategories(sql)).length >= 1, `${label} still waits for Mason`);
    denies(evaluate(ownerFixture(sql), { query: sql, landingGate: readyLanding }), "THE ONE WAY THROUGH",
      `${label}: the gate refuses it without an approval`);
  }
  ok(ownerApprovalNeeded([{ category: "overwrites-data", reason: "it runs public.f() while applying, and without the migration history this check cannot tell whether that changes existing rows" }]).length === 1,
    "a call the check cannot see into still waits for Mason");
  ok(ownerApprovalNeeded([{ category: "changes-access", reason: "the SQL could not be read for access changes" }]).length === 1,
    "unreadable SQL still waits for Mason");
  // Deleting data stays Mason's; a file that deletes AND changes access does too.
  for (const [category, sql] of Object.entries({ "deletes-data": parkedSql["deletes-data"], "deletes-and-grants": `${parkedSql["deletes-data"]}${parkedSql["changes-access"]}` })) {
    const approval = approvalFor(sql);
    const v = scriptDoor(ownerFixture(sql, { approval }), sql);
    allows(v, `${category}: Mason's valid chat-reply approval lets it through the apply script's door`);
    ok(v.ownerApproval && v.ownerApproval.payload === approval.payload, `${category}: the allow carries the approval to be used up`);
    ok(Date.parse(v.ownerApproval.expiresAt) === Date.parse(approval.approvedAt) + OWNER_APPROVAL_MAX_AGE_MS,
      `${category}: the allow carries the 30-minute expiry counted from Mason's reply`);
    denies(evaluate(ownerFixture(sql, { approval }), { query: sql, landingGate: readyLanding }),
      "THE ONE WAY THROUGH", `${category}: the MCP door (no ownerApprovalDoor) refuses even with a valid approval`);
  }

  const ACCESS = parkedSql["deletes-data"];
  denies(scriptDoor(ownerFixture(ACCESS), ACCESS), "No approval from Mason was found",
    "the apply script's door without an approval refuses");
  denies(scriptDoor(ownerFixture(ACCESS, { approval: approvalFor(ACCESS), proofs: false }), ACCESS),
    "without subagent review proof", "an approval never skips the reviewer proof");
  denies(scriptDoor(ownerFixture(ACCESS, { approval: approvalFor(ACCESS) }), ACCESS,
    { landingGate: () => ({ ok: false, reason: "MIGRATION LANDING GATE: #900 is not merge-ready" }) }),
  "is not merge-ready", "an approval never skips the pull-request landing gate");
  denies(scriptDoor(ownerFixture(ACCESS, { approval: approvalFor(ACCESS, {}, { via: undefined }) }), ACCESS),
    "malformed", "an approval file not written by the reply hook's shape is refused");
  denies(scriptDoor(ownerFixture(ACCESS, { approval: approvalFor(ACCESS, {}, {
    replyMark: markFor([{ type: "text", text: "approve 482913" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }]),
  }) }), ACCESS), "picture or file", "an approval whose reply came with a picture is refused at the apply (Codex P1, PR #900)");
  denies(scriptDoor(ownerFixture(ACCESS, { approval: approvalFor(ACCESS, {}, { replyMark: undefined }) }), ACCESS),
    "does not say where his reply is", "an approval that does not say where his reply is is refused");
  { // One clock reading: separate Date.now() calls a millisecond apart made the request over 24h long (flaky on Windows CI).
    const t = Date.now();
    denies(scriptDoor(ownerFixture(ACCESS, { approval: approvalFor(ACCESS, {
      issuedAt: new Date(t - OWNER_APPROVAL_MAX_AGE_MS - 2 * 60_000).toISOString(),
      expiresAt: new Date(t - 2 * 60_000).toISOString(),
    }, { approvedAt: new Date(t - OWNER_APPROVAL_MAX_AGE_MS - 60_000).toISOString() }) }), ACCESS),
      "24 hours after Mason replied", "an approval more than 24 hours after his reply is refused");
  }
  // Mason, 2026-11-23: his yes carries to whichever session lands it (the merge captain).
  allows(scriptDoor(ownerFixture(ACCESS, { approval: approvalFor(ACCESS) }), ACCESS, { ownerSessionId: "sess-other-chat-0002" }),
    "an approval given in another conversation is accepted by the session applying it");
  {
    // ...and from another checkout: the request was built, and answered, in the worker's worktree.
    const root = ownerFixture(ACCESS);
    const sibling = tempDir("crx-captain-sibling-");
    const sibState = path.join(sibling, ".claude", "session-state");
    mkdirSync(sibState, { recursive: true });
    const approval = approvalFor(ACCESS);
    writeFileSync(path.join(sibState, `owner-approval-${SAFE}.json`), JSON.stringify(approval), "utf8");
    const list = () => `worktree ${root}\nHEAD ${"a".repeat(40)}\n\nworktree ${sibling}\nHEAD ${"b".repeat(40)}\n`;
    allows(scriptDoor(root, ACCESS, { gitWorktreeList: list, ownerSessionId: "sess-captain-0003" }),
      "an approval saved in another checkout of the repository is found by the captain's apply");
    writeFileSync(path.join(sibState, `owner-approval-used-${JSON.parse(approval.payload).nonce}.json`), "{}", "utf8");
    denies(scriptDoor(root, ACCESS, { gitWorktreeList: list }), "already used", "and its use there is seen too, so it still works once");
    rmSync(sibling, { recursive: true, force: true });
  }
  // Mason, 2026-11-20: his yes survives the PR head moving; the exact SQL is what it binds.
  allows(scriptDoor(ownerFixture(ACCESS, { approval: approvalFor(ACCESS, { prHead: "f".repeat(40) }) }), ACCESS),
    "an approval given at an earlier head still applies the same SQL");
  denies(scriptDoor(ownerFixture(ACCESS, { approval: approvalFor(ACCESS, { categories: [{ category: "deletes-data", reason: "adds a comment" }] }) }), ACCESS),
    "in the words the safety check uses", "an approval that softened what Mason was told is refused");
  denies(scriptDoor(ownerFixture(ACCESS, { approval: approvalFor(ACCESS) }), ACCESS,
    { landingGate: () => ({ ok: true }) }), "head is unknown", "a landing verdict without a head fails closed");
  {
    const approval = approvalFor(ACCESS);
    const nonce = JSON.parse(approval.payload).nonce;
    denies(scriptDoor(ownerFixture(ACCESS, { approval, used: nonce }), ACCESS), "already used", "a used approval is refused");
  }
  {
    // An approval of one parked file cannot carry a different parked file.
    const approval = approvalFor(ACCESS);
    const DROP = "DROP TABLE public.vendors;\n";
    denies(scriptDoor(ownerFixture(DROP, { approval }), DROP), "file changed",
      "an approval of different SQL under the same name is refused");
  }
  // The approval files must be the reviewed bytes at the landing gate's head
  // (Sol HIGH, PR #857).
  {
    let seenHead = null;
    const v = scriptDoor(ownerFixture(ACCESS, { approval: approvalFor(ACCESS) }), ACCESS, {
      ownerTrustCheck: ({ head }) => { seenHead = head; throw new Error("these approval files differ from the reviewed commit eeeeeeeeeeee: .claude/hooks/owner-approval-prompt.mjs"); },
    });
    denies(v, "differ from the reviewed commit", "a locally edited approval file refuses even a valid approval");
    ok(seenHead === OWNER_HEAD, "the approval files are compared against the head the landing gate confirmed");
  }
  // A routine migration needs no approval and is unaffected by the door.
  allows(evaluate(fixture(), { ownerApprovalDoor: true, ownerTrustCheck: () => { throw new Error("must not be run"); } }),
    "a routine migration through the apply script's door never runs the owner-approval check");
}

// ── SUPERSEDED BATCH (ship.md › Release-day applies) ───────────────────────
// O (MIG) failed its own live review; M sits between; F fixes O. The run O..F is
// reviewed as one sequence and applied in one transaction. Each case breaks one thing.
{
  const { supersededBatchHash, supersededBatchProofFile, SUPERSEDED_BATCH_FORMAT } = await import("./migration-apply-lib.mjs");
  const sha = (s) => createHash("sha256").update(s).digest("hex");
  const M = "20260816130000_middle_change";
  const F = "20260816140000_fix_widgets";
  const M_SQL = "CREATE TABLE public.gadgets (id bigint primary key);\nALTER TABLE public.gadgets ENABLE ROW LEVEL SECURITY;\n";
  const F_SQL = "CREATE TABLE public.gizmos (id bigint primary key);\nALTER TABLE public.gizmos ENABLE ROW LEVEL SECURITY;\n";
  const queue = () => [MIG, M, F].map((n) => `supabase/migrations/${n}.sql\n`).join("");
  const manifest = [[MIG, SQL], [M, M_SQL], [F, F_SQL]].map(([name, s]) => ({ name, sha256: sha(s) }));
  const goodBatchProof = (over = {}) => {
    const p = {
      format: SUPERSEDED_BATCH_FORMAT,
      manifest,
      originals: [MIG],
      reviewers: ["rls-security-reviewer", "migration-drift-reviewer"],
      findings: "clean",
      sol: { verdict: "clean", model: "gpt-6.2-sol", reasoning_effort: "high" },
      timestamp: iso(0),
      ...over,
    };
    return { manifestHash: supersededBatchHash({ manifest: p.manifest, originals: p.originals }), ...p };
  };
  const ordinary = (dir, name, s) => {
    const safe = name.replace(/[^A-Za-z0-9_.-]/g, "_");
    writeFileSync(path.join(dir, `migration-review-${safe}.json`), JSON.stringify({ migration: name, timestamp: iso(0), reviewers: ["rls-security-reviewer", "migration-drift-reviewer"], findings: "clean", queryHash: sha(s) }));
    writeFileSync(path.join(dir, `codex-review-mig-${safe}.json`), JSON.stringify({ ...goodCodex, queryHash: sha(s) }));
  };
  const batchFixture = ({ proof = goodBatchProof(), proofFile = supersededBatchProofFile(MIG, F) } = {}) => {
    // The original has NO ordinary proof: its own review failed.
    const root = fixture({ proof: null, codexProof: null });
    const state = path.join(root, ".claude", "session-state");
    writeFileSync(path.join(root, "supabase", "migrations", `${M}.sql`), M_SQL);
    writeFileSync(path.join(root, "supabase", "migrations", `${F}.sql`), F_SQL);
    ordinary(state, M, M_SQL);
    ordinary(state, F, F_SQL);
    if (proof) writeFileSync(path.join(state, proofFile), JSON.stringify(proof));
    return root;
  };
  const members = (fSql = F_SQL) => [{ name: MIG, query: SQL }, { name: M, query: M_SQL }, { name: F, query: fSql }];
  const inBatch = (root, index, over = {}) => {
    const all = over.members || members();
    return evaluate(root, { gitTrackedMigrations: queue, name: all[index].name, query: all[index].query, batch: { members: all, index }, ...over.args });
  };

  allows(inBatch(batchFixture(), 0), "the failed original passes inside the batch its superseded-run review covers");
  allows(inBatch(batchFixture(), 1), "a middle member passes: the original before it counts as applied in the same transaction");
  allows(inBatch(batchFixture(), 2), "the fix-forward passes on its own ordinary proof");
  const v = inBatch(batchFixture(), 0);
  ok("landingHead" in v && "landingPullRequest" in v, "a batch verdict reports the pull request and head it passed on");
  ok(!("landingHead" in evaluate(fixture())), "a one-file verdict is unchanged");

  // The batch proof is invisible to every other door.
  denies(evaluate(batchFixture(), { gitTrackedMigrations: queue }), "without subagent review proof",
    "the original alone (one-file door / MCP hook) never reads a superseded-batch proof");
  denies(evaluate(batchFixture(), { gitTrackedMigrations: queue, name: M, query: M_SQL }), "MIGRATION PENDING-SET GUARD",
    "the middle member alone is still refused while the original waits");

  // Binding to the exact run.
  denies(inBatch(batchFixture(), 0, { members: members(`${F_SQL}-- edited\n`) }), "does not contain the reviewed run",
    "a fix-forward whose bytes differ from the reviewed ones refuses the original");
  {
    const short = [{ name: MIG, query: SQL }, { name: F, query: F_SQL }];
    denies(inBatch(batchFixture(), 0, { members: short }), "does not contain the reviewed run",
      "a batch that leaves out a reviewed middle member refuses");
  }
  denies(inBatch(batchFixture({ proof: { ...goodBatchProof(), originals: [MIG, M] } }), 0), "manifestHash does not match",
    "an edited proof (originals widened after review) refuses");
  denies(inBatch(batchFixture({ proof: goodBatchProof({ timestamp: iso(-25 * 3600 * 1000) }) }), 0), "older than 24 hours",
    "a stale batch proof refuses");
  denies(inBatch(batchFixture({ proof: goodBatchProof({ sol: { verdict: "clean", model: "gpt-5", reasoning_effort: "high" } }) }), 0), "is not a clean",
    "a batch proof from the wrong model refuses");
  denies(inBatch(batchFixture({ proof: goodBatchProof({ findings: "blockers" }) }), 0), "not a clean review by both reviewers",
    "a batch proof that is not clean refuses");
  denies(inBatch(batchFixture({ proof: goodBatchProof({ originals: [MIG, F] }) }), 0), "originals are not members before its last",
    "the fix-forward can never be listed as an original");
  denies(inBatch(batchFixture({ proofFile: "superseded-batch-proof-other--name.json" }), 0), "without subagent review proof",
    "a batch proof under a file name that does not match its run is ignored");
  // A middle member never borrows the batch proof: it needs its own ordinary proof.
  {
    const root = batchFixture({ proof: goodBatchProof() });
    rmSync(path.join(root, ".claude", "session-state", `migration-review-${M}.json`));
    denies(inBatch(root, 1), "without subagent review proof", "a non-original member with no ordinary proof refuses");
  }

  // Malformed batch context.
  denies(inBatch(batchFixture(), 0, { args: { batch: { members: members(), index: 1 } } }), "MIGRATION BATCH GUARD",
    "a batch whose index does not point at this migration refuses");
  denies(inBatch(batchFixture(), 0, { args: { batch: { members: [members()[1], members()[0], members()[2]], index: 1 } } }), "MIGRATION BATCH GUARD",
    "a batch out of stamp order refuses");
  denies(inBatch(batchFixture(), 0, { args: { batch: { members: [members()[0]], index: 0 } } }), "MIGRATION BATCH GUARD",
    "a one-member batch refuses");

  // The one transaction (rehearsed against Postgres 17 on 2026-12-14: commits all,
  // refuses a retry or a moved ledger, rolls back a failing member).
  {
    const { batchTransactionSql } = await import("./migration-apply-lib.mjs");
    const tx = batchTransactionSql({ members: members().map((m) => ({ name: m.name, sql: m.query })), createdBy: "c", nowMs: Date.UTC(2026, 11, 15, 1, 2, 3) });
    ok(tx.startsWith("BEGIN;\nLOCK TABLE supabase_migrations.schema_migrations IN SHARE ROW EXCLUSIVE MODE;\nDO "), "the batch locks the ledger and checks it before any member runs");
    ok(tx.endsWith("COMMIT;"), "the batch is one transaction");
    ok(tx.indexOf(SQL) < tx.indexOf(M_SQL) && tx.indexOf(M_SQL) < tx.indexOf(F_SQL), "members run oldest first");
    ok(["20261215010203", "20261215010204", "20261215010205"].every((v) => tx.includes(v)), "each ledger row gets its own version");
    ok(tx.includes(`>= $crx_batch_`) && tx.includes("20260816120000$"), "the in-transaction check compares against the first member's stamp");
    const tag = /\$(crx_batch_[0-9a-f]{12})\$/.exec(tx)[1];
    let collided = false;
    try { batchTransactionSql({ members: [{ name: MIG, sql: SQL }, { name: M, sql: M_SQL }, { name: F, sql: F_SQL }], createdBy: `$${tag}$`, nowMs: 0 }); } catch (e) { collided = /collides/.test(e.message); }
    ok(collided, "a payload containing the dollar-quote tag is refused");
  }

  // Sol HIGH (PR #3976): the whole gate runs again after the live ledger reads and
  // before the batch SQL is built, so an expired Taha window or a moved head stops it.
  {
    const src = readFileSync(path.resolve(__scriptsDir, "apply-migration-file.mjs"), "utf8");
    const batchFn = src.slice(src.indexOf("async function applyBatch("), src.indexOf("// ── THE GATE"));
    const liveAt = batchFn.indexOf("await checkLiveMigrationOrdering(");
    const finalAt = batchFn.indexOf("const finalLanding = gateAll()");
    ok(liveAt > 0 && finalAt > liveAt, "the final gate re-check follows the live ordering reads");
    ok(finalAt < batchFn.indexOf("batchTransactionSql(") && finalAt < batchFn.indexOf("await fetch("), "and precedes building and sending the batch");
    ok(/if \(finalLanding !== landing\)\s*\{\s*die\(2,/.test(batchFn), "a moved release head refuses");
  }

  // The script door: argument rules, and every member through the real gate
  // (which the fixture's missing pull request stops at the landing gate) with
  // nothing transmitted.
  {
    const root = batchFixture();
    makeOriginMain(root);
    const file = (n) => path.join(root, "supabase", "migrations", `${n}.sql`);
    const run = (args) => spawnSync(process.execPath, [path.resolve(__scriptsDir, "apply-migration-file.mjs"), ...args],
      { encoding: "utf8", env: cleanEnv({ CLAUDE_PROJECT_DIR: root, SUPABASE_ACCESS_TOKEN: "" }) });
    const two = run([file(MIG), file(F)]);
    ok(two.status === 1 && two.stderr.includes("only with --batch"), `two files without --batch are refused (${two.status}: ${two.stderr.slice(0, 120)})`);
    const one = run(["--batch", file(MIG), "--confirm"]);
    ok(one.status === 1 && one.stderr.includes("two or more"), "a one-file --batch is refused");
    const omitsLater = run(["--batch", file(MIG), file(M), "--confirm"]);
    ok(omitsLater.status === 2 && omitsLater.stderr.includes("newer than the batch's last member") && omitsLater.stderr.includes(F),
      `a batch that leaves out a later pending migration is refused (${omitsLater.status}: ${omitsLater.stderr.slice(0, 160)})`);
    ok(!omitsLater.stdout.includes("Transmitting"), "and nothing is transmitted");
    {
      // A later file the ledger holds under another stamp (renumbered, same slug) is applied, not pending.
      const renumbered = batchFixture();
      makeOriginMain(renumbered);
      writeFileSync(path.join(renumbered, ".claude", "session-state", "applied-migrations.json"), JSON.stringify({ captured_at: iso(0), applied: [
        { version: "20260101000000", name: "20260101000000_baseline" },
        { version: "20260817000000", name: "20260815000000_fix_widgets" },
      ] }));
      const r = spawnSync(process.execPath, [path.resolve(__scriptsDir, "apply-migration-file.mjs"), "--batch",
        path.join(renumbered, "supabase", "migrations", `${MIG}.sql`), path.join(renumbered, "supabase", "migrations", `${M}.sql`)],
      { encoding: "utf8", env: cleanEnv({ CLAUDE_PROJECT_DIR: renumbered, SUPABASE_ACCESS_TOKEN: "" }) });
      ok(!r.stderr.includes("newer than the batch's last member"), `a renumbered later migration (same slug in the ledger) does not count as pending (${r.stderr.slice(0, 160)})`);
    }
    {
      // An OLDER applied twin sharing the later file's slug spends its own ledger row,
      // so it cannot hide the later pending file (one-to-one attribution; Codex P2, PR #3976).
      const twin = batchFixture();
      makeOriginMain(twin);
      writeFileSync(path.join(twin, "supabase", "migrations", "20260801000000_fix_widgets.sql"), "select 1;\n");
      writeFileSync(path.join(twin, ".claude", "session-state", "applied-migrations.json"), JSON.stringify({ captured_at: iso(0), applied: [
        { version: "20260101000000", name: "20260101000000_baseline" },
        { version: "20260801000000", name: "20260801000000_fix_widgets" },
      ] }));
      const r = spawnSync(process.execPath, [path.resolve(__scriptsDir, "apply-migration-file.mjs"), "--batch",
        path.join(twin, "supabase", "migrations", `${MIG}.sql`), path.join(twin, "supabase", "migrations", `${M}.sql`)],
      { encoding: "utf8", env: cleanEnv({ CLAUDE_PROJECT_DIR: twin, SUPABASE_ACCESS_TOKEN: "" }) });
      ok(r.status === 2 && r.stderr.includes("newer than the batch's last member") && r.stderr.includes(F),
        `an applied older twin does not hide a later pending file with the same slug (${r.status}: ${r.stderr.slice(0, 200)})`);
    }
    const backwards = run(["--batch", file(F), file(MIG), "--confirm"]);
    ok(backwards.status === 1 && backwards.stderr.includes("strictly ascending"), "a --batch out of stamp order is refused");
    for (const args of [["--batch", file(MIG), file(M), file(F)], ["--batch", file(MIG), file(M), file(F), "--confirm"]]) {
      const r = run(args);
      ok(r.status === 2 && r.stderr.includes("batch member 1 of 3") && r.stderr.includes("MIGRATION LANDING GATE"),
        `${args.at(-1) === "--confirm" ? "--confirm" : "a dry run"}: member 1 passes every local check and stops at the real landing gate (${r.status}: ${r.stderr.slice(0, 200)})`);
      ok(!r.stdout.includes("Transmitting"), "and nothing is transmitted");
    }
  }
}

console.log(`migration-apply-lib: ${pass} assertions passed`);
