#!/usr/bin/env node
// Apply a migration to live from its FILE BYTES, through the same gate the MCP
// `apply_migration` tool goes through.
//
// WHY THIS EXISTS (2026-08-24)
//   `mcp__supabase__apply_migration` takes `{project_id, name, query}` — a pasted
//   string, no file path. The apply gate binds the reviewer proof to
//   sha256(transmitted query), and scripts/write-apply-proofs.mjs pins that hash
//   to the on-disk file (CRLF→LF normalized). Those two facts are good: together
//   they guarantee the SQL that runs is the SQL that was reviewed.
//
//   But they made a large migration unappliable. 20260816120000_draw_down_split_
//   order_lines_by_price_tier.sql is 162,022 bytes / 2,891 lines; no single tool
//   call can re-emit that byte-exact, so the hash never matched and the change
//   could not reach live at all — blocked by its own size, not by any finding.
//
//   This script is a SECOND DOOR WITH THE SAME LOCK. It reads the file, asks
//   .claude/hooks/migration-apply-lib.mjs (the identical rule book the PreToolUse
//   hook consults) for a verdict, and transmits only on "allow". Because the file
//   is both what gets hashed and what gets sent, the content binding finally works
//   in our favour instead of against us.
//
// WHAT THIS IS NOT
//   It is NOT the raw management-API channel documented for read-only
//   BEGIN..ROLLBACK proof bundles. That channel POSTs SQL with no gate at all.
//   Every transmission here is downstream of evaluateMigrationApply(), and there
//   is deliberately no code path to fetch() that skips it.
//
// USAGE
//   Dry run (evaluates the gate, transmits nothing) — always do this first:
//     node scripts/apply-migration-file.mjs supabase/migrations/<file>.sql
//
//   Real apply (requires an explicit flag AND a Management API token):
//     node scripts/apply-migration-file.mjs <file>.sql --confirm
//   The token comes from SUPABASE_ACCESS_TOKEN when set, otherwise (on Windows, with the
//   variable absent, not merely empty) from Credential Manager target
//   `Supabase CLI:supabase`, read in memory and never printed.
//
//   Superseded run (ship.md › Release-day applies): several pending migrations,
//   oldest first, in ONE transaction, each through the full gate:
//     node scripts/apply-migration-file.mjs --batch <oldest>.sql <next>.sql ... [--confirm]
//
//   Flags:
//     --confirm            actually transmit. Without it this is a dry run.
//     --batch              apply every listed file in one transaction (2+ files).
//     (no --name flag: the ledger name is derived from the filename — see LEDGER NAME)
//     --created-by <who>   ledger created_by (default: the CRX ledger convention)
//
//   There is deliberately NO --project flag; the target is pinned to CRX
//   production. See TARGET below.
//
// AUTHORIZATION
//   Mason's autonomous-landing rule (2026-09-26): a NON-destructive migration whose
//   final exact-SHA Sol review and CodeRabbit review are clean applies with no
//   per-migration ask, in any session, once the rule book passes — both reviewer
//   proofs and a fresh content-bound gpt-6.2-sol/high proof, all under 30 minutes.
//   A migration that DELETES data, OVERWRITES existing rows or CHANGES WHO CAN
//   ACCESS WHAT stays Mason's. There is deliberately no override flag — a flag the
//   agent can pass itself cannot prove Mason approved that exact migration (Sol
//   HIGH, 2026-09-26). What counts is his own `I approve` chat reply to a request
//   for this exact file, pull request and head (scripts/owner-approve-migration.mjs;
//   Mason, 2026-09-29; by reply instead of Windows Hello since 2026-10-09).
//   This script is the only door that accepts it: the rule book checks it LAST,
//   after every other proof, and this script marks it used before transmitting,
//   so each approval installs one migration once.

import { readFileSync, readdirSync, existsSync, rmSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import {
  batchTransactionSql,
  evaluateMigrationApply,
  resolveMigrationSource,
  MIGRATION_SOURCE_SUBDIR,
  CRX_PRODUCTION_REF,
} from "../.claude/hooks/migration-apply-lib.mjs";
import { assertWrappable } from "../.claude/hooks/migration-wrappability-lib.mjs";
import { checkLiveMigrationOrdering, ledgerRowsToNames } from "../.claude/hooks/migration-ordering-lib.mjs";
import { checkPendingMigrations } from "../.claude/hooks/migration-pending-lib.mjs";
import { checkLivePrerequisite, prerequisiteFor, prerequisiteGuardSql } from "../.claude/hooks/migration-prerequisite-lib.mjs";
import { assertApprovalStillValid, ownerOnceGuardSql, recordUsedApproval } from "../.claude/hooks/owner-approval-lib.mjs";
import { CREDENTIAL_TARGET, readCredentialToken } from "./lib/supabase-credential.mjs";
import { withRestampHint } from "./lib/migration-restamp-hint.mjs";

// Every existing ledger row carries this; apply_migration fills it from the
// authenticated Supabase account, and the personal access token this script uses
// belongs to that same account. Recorded explicitly so a row written through this
// door is indistinguishable from one written through the MCP tool.
const DEFAULT_CREATED_BY = "mason@croprxsolutions.com";

function die(code, msg) {
  console.error(msg);
  process.exit(code);
}

// Rebuilds the applied-migration snapshot from the live ledger. Returns null on
// success, otherwise a one-line reason.
async function refreshSnapshotFromLive(token) {
  let res;
  try {
    res = await fetch(`https://api.supabase.com/v1/projects/${projectId}/database/query`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        query: "select version, name from supabase_migrations.schema_migrations order by version;",
      }),
    });
  } catch (err) {
    return `the ledger read failed (${err?.message || err})`;
  }
  if (!res.ok) return `the ledger read failed (HTTP ${res.status})`;
  const refresh = spawnSync(process.execPath, [path.join(projectDir, "scripts", "refresh-applied-migrations.mjs")], {
    input: await res.text(),
    encoding: "utf8",
    cwd: projectDir,
    env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
  });
  process.stdout.write(refresh.stdout || "");
  if (refresh.status !== 0) {
    console.error(refresh.stderr || "");
    return `scripts/refresh-applied-migrations.mjs exited ${refresh.status}`;
  }
  return null;
}

function flagValue(argv, flag) {
  const i = argv.indexOf(flag);
  if (i === -1) return null;
  const v = argv[i + 1];
  if (!v || v.startsWith("--")) die(1, `apply-migration-file: ${flag} needs a value.`);
  return v;
}

const argv = process.argv.slice(2);

// ── REMOVED FLAGS ARE REJECTED FIRST, IN EVERY SPELLING ────────────────────
// `argv.includes("--name")` only matched a standalone token, so `--name=alias`
// slipped through; and the check used to run AFTER file resolution, so
// `--name alias` with no file reported a path error instead of the refusal
// (CodeRabbit, PR #470). Both flags are now matched as `^--flag(=|$)` and refused
// before anything else is resolved. Why each was removed is documented at TARGET
// and LEDGER NAME below.
const rejectedFlag = (flag, why) => {
  if (argv.some((a) => new RegExp(`^${flag}(?:=|$)`).test(a))) die(1, why);
};
rejectedFlag("--project",
  "apply-migration-file: --project is not supported. The target is pinned to CRX production " +
  `(${CRX_PRODUCTION_REF}).\n` +
  "The applied-migration snapshot, the reviewer/Codex proofs, and the autopilot authorization flag are all " +
  "checkout-wide and assume a single project; pointing this script elsewhere would let a foreign ledger " +
  "overwrite the snapshot production ordering is judged against. If another target is ever genuinely needed, " +
  "scope those three things to the project ref FIRST — do not re-add the flag on its own.");
rejectedFlag("--name",
  "apply-migration-file: --name is not supported. The ledger name is derived from the migration filename.\n" +
  "A caller-supplied name can carry a timestamp that disagrees with the file: the reviewer proof still matches " +
  "by substring while the ordering gate reads the supplied stamp, so stale SQL can be presented as the newest " +
  "migration. Rename the FILE if the ledger name must change.");

// --batch takes no value; every other flag but --confirm does.
const VALUELESS = new Set(["--confirm", "--batch"]);
const positional = argv.filter((a, i) => !a.startsWith("--") && !(argv[i - 1]?.startsWith("--") && !VALUELESS.has(argv[i - 1])));
const batchMode = argv.includes("--batch");
if (!positional[0]) {
  die(1,
    "apply-migration-file: no migration file given.\n" +
    "  node scripts/apply-migration-file.mjs supabase/migrations/<file>.sql [--confirm]\n" +
    "  node scripts/apply-migration-file.mjs --batch <oldest>.sql <next>.sql ... [--confirm]");
}
// BATCH (superseded pairs, ship.md › Release-day applies): several pending
// migrations, oldest first, in ONE transaction, so a migration whose live review
// passed only together with its fix-forward never sits on live without the fix.
if (batchMode ? positional.length < 2 : positional.length !== 1) {
  die(1, batchMode
    ? "apply-migration-file: --batch needs two or more migration files, oldest first."
    : "apply-migration-file: give exactly one migration file (several go in one transaction only with --batch).");
}

const confirm = argv.includes("--confirm");
rejectedFlag("--mason-approved-destructive",
  "apply-migration-file: --mason-approved-destructive does not exist. A flag the agent can pass itself cannot " +
  "prove Mason approved that exact migration. Ask Mason to approve it by chat reply instead:\n" +
  "  node scripts/owner-approve-migration.mjs supabase/migrations/<file>.sql");
const createdBy = flagValue(argv, "--created-by") || DEFAULT_CREATED_BY;

// ── TARGET: pinned, not a parameter ────────────────────────────────────────
// This started life with a `--project <ref>` flag. Codex (P1, PR #460 round 4)
// showed that flag was unsound, because three things around it are checkout-wide
// and assume a SINGLE project:
//   * `applied-migrations.json` is one file per checkout, not per project. Apply
//     to another ref and this script would overwrite the shared snapshot with THAT
//     project's ledger — so the next production apply would be judged against a
//     foreign high-water mark and could replay a migration production already
//     superseded.
//   * the reviewer proof and the Codex proof are minted against CRX content and
//     carry no project binding, so they would silently authorize a different target.
//   * the AUTOPILOT.on flag is authorization for THIS project.
// Parameterizing the ref quietly broke every one of those assumers. Restricting is
// the honest fix; binding snapshot + proofs + authorization per-ref would be a much
// larger change and nothing needs it — this repo has one production project.
// (The `--project` refusal itself fires earlier, with the other removed flags, so
// it cannot be reached by a spelling that slips past this point.)
const projectId = CRX_PRODUCTION_REF;

const projectDir = process.env.CLAUDE_PROJECT_DIR || process.cwd();

// Everything from here to the wrappability check is per file; a batch runs it for
// each member before anything else.
function prepareMember(filePath) {
const absFile = path.resolve(process.cwd(), filePath);
if (!existsSync(absFile)) die(1, `apply-migration-file: no such file — ${absFile}`);

// CRLF→LF so the transmitted string is byte-identical to what
// scripts/write-apply-proofs.mjs hashed. This single line is what makes the
// content binding satisfiable for a file of any size.
const sql = readFileSync(absFile, "utf8").replace(/\r\n/g, "\n");
if (!sql.trim()) die(1, `apply-migration-file: ${absFile} is empty.`);

// ── LEDGER NAME: derived from the file, never supplied ─────────────────────
// This had a `--name <name>` flag. Codex (P1, PR #460 round 5) showed it defeats
// the ordering gate: pass `--name 99999999999999_alias_20260101000000_old_migration`
// and the reviewer proof for `20260101000000_old_migration` STILL matches (the gate
// matches proof-to-name by substring), while checkMigrationOrdering reads the FIRST
// 14-digit stamp — 99999999999999 — and concludes the stale SQL is newer than
// everything applied. That is precisely the out-of-order replay the gate exists to
// stop. The name is caller-controlled input that two separate checks trusted, so it
// is now derived from the file being applied and cannot disagree with it.
const migName = path.basename(absFile).replace(/\.sql$/i, "");

// Removing the flag was only HALF the fix, and half a fix is the same bug. The
// FILENAME is caller-controlled too: Codex (P1, PR #470) copied an old reviewed
// migration to `99999999999999_alias_<old-name>.sql` and reproduced the whole
// replay against a snapshot whose high-water was 20270101000000 — the reviewer
// proof still matched (names compare by SUBSTRING, and the alias CONTAINS the
// original name), the queryHash still matched (the SQL is unchanged), and the
// ordering check read the alias's FIRST stamp, 99999999999999, as newest. The
// real script exited 0.
//
// The mechanism, not the spelling, is the problem: a name that embeds another
// migration's name inherits its proof while presenting a different ordering
// timestamp. So the ledger name must be CANONICAL — exactly one 14-digit stamp,
// at the very start, and none anywhere else. An alias needs a second stamp to
// carry the original name, so this rejects the attack by construction while every
// real repository migration (`<stamp>_snake_case_words`) passes unchanged.
const CANONICAL_MIGRATION_NAME = /^\d{14}_[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const stampCount = (migName.match(/\d{14}/g) || []).length;
if (!CANONICAL_MIGRATION_NAME.test(migName) || stampCount !== 1) {
  die(1,
    `apply-migration-file: "${migName}" is not a canonical migration name.\n` +
    `Required: exactly one 14-digit timestamp, at the start, followed by an underscore and a ` +
    `descriptive suffix — e.g. 20260816120000_draw_down_split_order_lines_by_price_tier. ` +
    `Found ${stampCount} timestamp(s).\n\n` +
    `A name that embeds ANOTHER migration's name inherits that migration's reviewer proof (names are ` +
    `matched by substring) while presenting its own leading timestamp to the ordering gate — which is how ` +
    `stale SQL gets replayed as the newest migration. Apply the migration under its real filename.`);
}
// ── SOURCE PROVENANCE ──────────────────────────────────────────────────────
// The canonical-name rule above constrains what the file is CALLED. It says
// nothing about WHERE it lives, so this door would happily read a parked or
// REJECTED draft out of scripts/.staging-migrations/ — or anywhere else on disk —
// as long as its filename looked right.
//
// The gate below refuses that on its own (the rule lives in the shared rule book,
// so both doors inherit it and neither can drift laxer). This check is the same
// rule asked EARLY, through the SAME exported function, purely so the operator
// gets a refusal that names the file they passed instead of one that talks about
// a name lookup. It is not a second implementation.
{
  const source = resolveMigrationSource({
    name: migName,
    query: sql,
    projectDir,
    cwd: process.cwd(),
  });
  if (!source.ok) {
    die(2,
      `NOT A PERMITTED MIGRATION SOURCE: ${absFile}\n\n` +
      `A live apply may only transmit the content of a migration this repository holds at\n` +
      (source.searched.length
        ? source.searched.map((f) => `  ${f}\n`).join("")
        : `  <checkout>/${MIGRATION_SOURCE_SUBDIR}/${migName}.sql\n`) +
      `\nThis is an allowlist: one permitted directory, one filename inside it derived from the ` +
      `migration name.\nParked, superseded and REJECTED drafts under scripts/.staging-migrations/ are ` +
      `deliberately outside it — that is what parking a migration means — and so is anything in a temp or ` +
      `scratch directory.\n\n` +
      (source.code === "content-differs"
        ? `A file with this name exists in the permitted directory, but its content differs from the file ` +
          `you passed. Apply the repository file, not a copy.\n`
        : source.code === "escapes-dir"
        ? `The permitted path resolves outside the permitted directory (a link pointing elsewhere).\n`
        : `To ship this migration, move it into supabase/migrations/ as a tracked change and take it ` +
          `through review.\n`));
  }

  // THE FILE YOU PASSED MUST BE THE FILE THAT WAS APPROVED — not merely a file
  // with the same bytes. (CodeRabbit, PR #533.)
  //
  // resolveMigrationSource() answers "does the repository hold this content under
  // this name", which is content-bound and therefore cannot transmit anything the
  // repository has not approved: an out-of-tree copy whose content DIFFERS is
  // already refused. So this is hardening, not a demonstrated bypass — the bytes
  // that would run were identical either way.
  //
  // It is still worth closing. Accepting any path on disk means the operator's
  // intent ("apply THIS file") and the guarantee ("the repository's file with this
  // content") are two different statements that happen to coincide, and a rule
  // whose safety depends on a coincidence is the kind this file keeps having to
  // re-close. The allowlist story is "one permitted directory"; the argument
  // should have to be in it.
  // Compare against EVERY permitted location, not just the first match.
  //
  // Codex (low, fail-closed, exact-SHA review of 5eaa78e8) found that comparing to
  // `source.file` alone blocks a legitimate apply: when the primary checkout and the
  // session's worktree both hold the migration, the resolver returns the PRIMARY
  // one, and passing the worktree's own file — the normal thing to do — was then
  // refused for "not being the approved artifact". It could never authorize unsafe
  // SQL, but it would block real work in the layout this repo actually uses, where
  // dozens of worktrees run at once.
  //
  // The rule was always meant to be "the argument must BE one of the permitted
  // files", and every permitted location is equally approved: `ok: true` already
  // guarantees the content matched a permitted file, and each candidate lives in a
  // session-scoped checkout the proof lookup already trusts.
  // `approved` is EXACTLY the resolver's validated list — never a re-derived set of
  // candidate paths. The previous version rebuilt it from `source.dirs`, which
  // includes roots the resolver never validated; CodeRabbit showed a same-named
  // symlink to an external file in a second checkout would then resolve to the same
  // target and be accepted, even though the resolver itself rejects it as
  // `escapes-dir`. Deciding the authorized set anywhere other than where the
  // validation happens is what made this line wrong in both directions at once.
  const real = (p) => { try { return realpathSync(p); } catch { return p; } };
  const key = (p) => (process.platform === "win32" ? real(p).toLowerCase() : real(p));
  const realPassed = real(absFile);
  const approved = Array.isArray(source.files) && source.files.length
    ? source.files
    : [source.file];
  const samePath = approved.some((c) => key(c) === key(absFile));
  const realApproved = real(source.file);
  if (!samePath) {
    die(2,
      `NOT A PERMITTED MIGRATION SOURCE: ${absFile}\n\n` +
      `Its content matches a migration this repository holds, but it is not that file:\n` +
      `  you passed : ${realPassed}\n` +
      `  approved   : ${realApproved}\n\n` +
      `Apply the repository file itself. A copy with identical bytes is not the approved artifact, ` +
      `and accepting one would make "apply this file" and "apply the reviewed migration" two different ` +
      `statements that only happen to agree.\n`);
  }
}

const queryHash = createHash("sha256").update(sql).digest("hex");

console.log(`migration : ${migName}`);
console.log(`file      : ${absFile}`);
console.log(`bytes     : ${Buffer.byteLength(sql, "utf8")} (LF-normalized)`);
console.log(`queryHash : ${queryHash}`);
console.log(`project   : ${projectId}`);
console.log("");

// ── PRECONDITION FOR THIS DOOR ─────────────────────────────────────────────
// Checked BEFORE the gate so a dry run reports it immediately, and enforced in
// code rather than documented in a comment: this path wraps the migration and
// its ledger row in one transaction, and that promise is only real if the
// migration does not manage its own transactions and contains nothing that
// cannot run inside a transaction block.
try {
  assertWrappable(sql, migName);
} catch (err) {
  if (err?.notWrappable) die(2, err.message);
  die(2, `NOT WRAPPABLE: could not establish whether "${migName}" is safe to wrap (${err?.message || err}). Refusing.`);
}
console.log("Wrappability: no transaction control, nothing non-transactional — safe to wrap.");
console.log("");
return { absFile, sql, migName, queryHash };
}

const members = positional.map(prepareMember);
{
  const stamps = members.map((m) => m.migName.slice(0, 14));
  if (stamps.some((s, i) => i > 0 && s <= stamps[i - 1])) {
    die(1, `apply-migration-file: --batch members must be in strictly ascending stamp order, oldest first (got ${members.map((m) => m.migName).join(", ")}).`);
  }
}

// ── FRESH VIEW OF MAIN ─────────────────────────────────────────────────────
// The review proofs may now be up to 24 hours old (Mason, 2026-10-29), so the
// pending-set check must see GitHub's main as it is NOW. Fetch here, where there
// is time, rather than refusing a stale ref; the gate below still refuses if this
// fetch failed and the last one is over 30 minutes old. It only REFRESHES an
// existing origin/main: creating one in a CI checkout (a shallow clone with no
// such ref) changed what later tests in the same job saw (PR #1196).
{
  const gitOpts = { cwd: process.cwd(), encoding: "utf8", windowsHide: true };
  const hasOriginMain = spawnSync("git", ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"],
    { ...gitOpts, timeout: 10_000 }).status === 0;
  if (hasOriginMain) {
    const fetched = spawnSync("git", ["fetch", "--quiet", "origin", "main"], { ...gitOpts, timeout: 60_000 });
    console.log(fetched.status === 0
      ? "Fetched origin: the pending-set check sees current main."
      : `Could not fetch origin (${(fetched.stderr || fetched.error?.message || "unknown").trim()}); the gate judges the last fetch.`);
  } else {
    console.log("No origin/main here to refresh; the gate judges what is present.");
  }
}

// ── FRESH VIEW OF THE LEDGER ───────────────────────────────────────────────
// With a token, rebuild the snapshot from the live ledger first, so the gate's
// ordering, pending-set and already-applied checks judge what is live rather than
// a copy that may be weeks old (2026-11-02). Without one, the gate judges the
// snapshot on disk.
// Only the token's source is printed, never its value. Credential Manager is read
// only when the variable is absent: an explicit empty value (the tests) means none.
let token = process.env.SUPABASE_ACCESS_TOKEN;
if (token) {
  console.log("Token: from SUPABASE_ACCESS_TOKEN.");
} else if (token === undefined && process.platform === "win32") {
  try {
    token = readCredentialToken();
    console.log(`Token: from Windows Credential Manager (${CREDENTIAL_TARGET}).`);
  } catch (err) {
    console.log(`Token: none (${err.message}).`);
  }
}
if (token) {
  const failed = await refreshSnapshotFromLive(token);
  if (failed) die(2, `LEDGER REFRESH FAILED: ${failed}. Refusing rather than judging an old snapshot.`);
  console.log("Refreshed the applied-migration snapshot from the live ledger.");
} else {
  console.log("No token: the gate judges the snapshot on disk. Set SUPABASE_ACCESS_TOKEN, or run on Mason's PC, to refresh that from the live ledger first.");
}

// ── BATCH: every member through the full gate, then ONE transaction ─────────
if (batchMode) {
  await applyBatch();
  process.exit(0);
}

async function applyBatch() {
  const n = members.length;
  const batchMembers = members.map((m) => ({ name: m.migName, query: m.sql }));

  // The pending-set check stops an OLDER migration being left out; this stops a
  // NEWER one: the batch must end at the newest migration this checkout holds that
  // the ledger lacks, so a release cannot go live missing its later migrations.
  {
    // Reuse the pending-set check's ONE-TO-ONE attribution (a ledger row vouches for
    // one file, so an applied twin cannot hide a later file sharing its slug; Codex
    // P2, PR #3976): a probe newer than everything, with the last member's stamp as
    // the floor, so only files after the batch count. Anything short of a clean
    // verdict refuses.
    let appliedNames;
    try {
      const snap = JSON.parse(readFileSync(path.join(projectDir, ".claude", "session-state", "applied-migrations.json"), "utf8"));
      appliedNames = ledgerRowsToNames(Array.isArray(snap) ? snap : snap?.applied);
    } catch (err) {
      die(2, `BATCH REFUSED: could not read the applied-migration snapshot to check for later pending migrations (${err?.message || err}).`);
    }
    const last = members.at(-1).migName;
    // The members' own (provenance-checked) folder, not wherever the command ran from.
    const tail = checkPendingMigrations({
      name: "99999999999999_batch_tail_probe",
      sql: "",
      appliedNames,
      trackedFiles: readdirSync(path.dirname(members.at(-1).absFile)).filter((f) => /^\d{14}_.*\.sql$/i.test(f)),
      baselineHighWater: last.slice(0, 14),
    });
    if (tail.abstained) {
      die(2, `BATCH REFUSED: could not tell which migrations after ${last} are still pending (${tail.abstainReason}).`);
    }
    const later = tail.pending ?? [];
    if (later.length) {
      die(2, `BATCH REFUSED: this checkout holds pending migration(s) newer than the batch's last member ${last}:\n` +
        later.map((l) => `  ${l}\n`).join("") +
        `A release goes live as ONE batch holding every pending release migration (ship.md › Release-day applies). Add them, oldest first.`);
    }
  }
  // Runs once up front and again just before transmitting (Sol HIGH, PR #3976): the
  // live reads between them take time, and Taha's window or the release head can
  // change meanwhile. Returns the one `#PR@head` every member passed on.
  const gateAll = () => {
  const verdicts = [];
  for (const [i, m] of members.entries()) {
    const where = `batch member ${i + 1} of ${n} (${m.migName})`;
    // A live prerequisite is re-counted inside its own transaction lock by the
    // one-file door only; a batch cannot carry it.
    if (prerequisiteFor(m.migName, m.sql)) {
      die(2, `BATCH REFUSED at ${where}: it has a live prerequisite (#2193), which only the one-file apply checks. ` +
        `If it sits inside a superseded run the release is BLOCKED: stop and hand it to Mason and Taha.`);
    }
    let v;
    try {
      v = evaluateMigrationApply({
        name: m.migName,
        query: m.sql,
        projectId,
        projectDir,
        cwd: process.cwd(),
        requireExactProofName: true,
        ownerApprovalDoor: true,
        ownerSessionId: process.env.CLAUDE_CODE_SESSION_ID,
        liveOrderingRecheck: true,
        livePrerequisiteRecheck: true,
        batch: { members: batchMembers, index: i },
      });
    } catch (err) {
      die(2, `APPLY GATE ERROR at ${where}: the gate evaluation itself failed (${err?.message || err}). Refusing to transmit.`);
    }
    if (v?.decision !== "allow") die(2, `APPLY GATE REFUSED at ${where}\n\n${withRestampHint(v?.reason || "(no reason returned — treating as refusal)")}`);
    if (v.ownerApproval) die(2, `APPLY GATE: ${where} carried an owner approval, which a batch never uses. Refusing.`);
    if (v.coderabbitSkippedBy) console.log(`CODERABBIT SKIPPED for ${m.migName}: PR #${v.coderabbitSkippedBy.pullRequest} (Mason's waiver, valid until ${v.coderabbitSkippedBy.expiresAt}).`);
    verdicts.push(v);
  }
  // One release: every member must have passed on the same pull request and head.
  const landings = new Set(verdicts.map((v) => `#${v.landingPullRequest}@${v.landingHead}`));
  if (landings.size !== 1 || verdicts.some((v) => !v.landingPullRequest || !v.landingHead)) {
    die(2, `BATCH REFUSED: the members did not all pass on one pull request and head (${[...landings].join(", ")}). Stop and re-check the release head.`);
  }
  return [...landings][0];
  };
  const landing = gateAll();
  console.log(`APPLY GATE PASSED for all ${n} batch members on PR ${landing}.`);

  if (!confirm) {
    console.log("");
    console.log(`DRY RUN — nothing was transmitted. Re-run with --confirm to apply all ${n} in ONE transaction.`);
    return;
  }
  if (!token) die(1, "apply-migration-file: no token, so there is no way to reach the management API. Do not write it to a file.");

  // Every member must get a real ordering verdict from the live ledger (an
  // abstention is not a pass). The in-transaction check below is the authority.
  for (const m of members) {
    const live = await checkLiveMigrationOrdering({ fetchImpl: fetch, projectId, token, name: m.migName, sql: m.sql });
    if (!live.ok) die(2, withRestampHint(live.reason));
    if (!live.newestApplied) die(2, `LIVE ORDERING RE-CHECK reached no verdict for ${m.migName}. Refusing to transmit.`);
  }
  console.log(`Live ordering re-check passed for all ${n} members.`);

  // Final authorization, the last step before the SQL is built and sent.
  const finalLanding = gateAll();
  if (finalLanding !== landing) {
    die(2, `BATCH REFUSED: the release moved from ${landing} to ${finalLanding} during the live checks. Nothing was transmitted; re-run from the new head.`);
  }
  console.log(`Final apply gate re-check passed on PR ${finalLanding}.`);

  let wrapped;
  try {
    wrapped = batchTransactionSql({ members: members.map((m) => ({ name: m.migName, sql: m.sql })), createdBy, nowMs: Date.now() });
  } catch (err) {
    die(2, `apply-migration-file: ${err?.message || err}. Refusing to transmit.`);
  }

  const snapshotPath = path.join(projectDir, ".claude", "session-state", "applied-migrations.json");
  try {
    if (existsSync(snapshotPath)) rmSync(snapshotPath);
  } catch (err) {
    die(2, `apply-migration-file: could not invalidate the applied-migration snapshot (${err?.message || err}). Refusing to transmit.`);
  }
  console.log("");
  console.log(`Transmitting ${Buffer.byteLength(wrapped, "utf8")} bytes (${n} migrations + ledger rows, ONE transaction)…`);
  const unknown = (why) =>
    `BATCH OUTCOME UNKNOWN — ${why}.\nDo NOT assume nothing was applied. Read the live ledger ` +
    `(select version, name from supabase_migrations.schema_migrations order by version) and look for ` +
    `${members.map((m) => m.migName).join(", ")}: all present = applied, none present = rolled back. ` +
    `A retry is refused inside the transaction if any member landed.`;
  let res;
  try {
    res = await fetch(`https://api.supabase.com/v1/projects/${projectId}/database/query`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query: wrapped }),
    });
  } catch (err) {
    die(3, unknown(`the request failed before an answer came back (${err?.message || err})`));
  }
  const bodyText = await res.text().catch(() => "");
  if (!res.ok) die(3, `APPLY FAILED — HTTP ${res.status}\n${bodyText}\n\n${unknown("the server answered with an error")}`);
  console.log(`APPLY OK — HTTP ${res.status} (${n} migrations in one transaction)`);
  console.log(bodyText.slice(0, 2000));
  console.log("");
  console.log("Refreshing the applied-migration snapshot…");
  const failed = await refreshSnapshotFromLive(token);
  if (failed) die(4, `APPLY COMMITTED, SNAPSHOT NOT REBUILT — ${failed}. All ${n} migrations ARE applied; regenerate the snapshot before the next apply.`);
}

// ── THE GATE ───────────────────────────────────────────────────────────────
// Identical rule book to the PreToolUse hook. A throw here is a refusal, never
// a pass: the gate being in an unknown state is exactly when not to transmit.
const { sql, migName, queryHash } = members[0];
let verdict;
try {
  verdict = evaluateMigrationApply({
    name: migName,
    query: sql,
    projectId,
    projectDir,
    cwd: process.cwd(),
    // The proof must name THIS migration exactly. Substring matching is what let an
    // aliased filename inherit another migration's proof; see the note in the lib.
    requireExactProofName: true,
    // This door may carry Mason's chat-reply approval for a parked migration.
    // It proves nothing alone: the rule book still needs his valid approval, made
    // in THIS Claude Code session (his reply counts only where he was asked).
    ownerApprovalDoor: true,
    ownerSessionId: process.env.CLAUDE_CODE_SESSION_ID,
    // --confirm re-reads the live ledger before transmitting (below), so the
    // snapshot's age is not refused here.
    liveOrderingRecheck: true,
    livePrerequisiteRecheck: true,
  });
} catch (err) {
  die(2,
    `APPLY GATE ERROR: the gate evaluation itself failed (${err?.message || err}).\n` +
    `Refusing to transmit. Fix .claude/hooks/migration-apply-lib.mjs — do NOT route around ` +
    `this by POSTing the file through another channel.`);
}

if (verdict?.decision !== "allow") {
  die(2, `APPLY GATE REFUSED\n\n${withRestampHint(verdict?.reason || "(no reason returned — treating as refusal)")}`);
}

console.log("APPLY GATE PASSED — ordering, autopilot state, destructive-content, reviewer proof and Codex gate all satisfied.");
const ownerApproval = verdict.ownerApproval || null;
if (ownerApproval) {
  console.log(`OWNER APPROVAL: an approval recorded from Mason's reply covers this exact file and pull request (valid until ${ownerApproval.expiresAt}; one use).`);
}
// Mason's per-PR "skip coderabbit" waiver stood in for the review: say so,
// never "clean" (Codex App P2 on #1035).
const coderabbitSkip = verdict.coderabbitSkippedBy || null;
if (coderabbitSkip) {
  console.log(`CODERABBIT SKIPPED: PR #${coderabbitSkip.pullRequest} has no CodeRabbit review; Mason waived it in this session at ${coderabbitSkip.recordedAt} ("${coderabbitSkip.said}"; valid until ${coderabbitSkip.expiresAt}).`);
}

if (!confirm) {
  console.log("");
  console.log("DRY RUN — nothing was transmitted. Re-run with --confirm to apply for real.");
  if (prerequisiteFor(migName, sql)) console.log("Live prerequisite (#2193) not checked in a dry run: --confirm reads the live count first and refuses below the threshold.");
  const reviews = coderabbitSkip
    ? "whose PR's final Sol review is clean and whose CodeRabbit review Mason skipped"
    : "whose PR's final Sol and CodeRabbit reviews are clean";
  console.log(ownerApproval
    ? "Gate passed with the recorded chat-reply approval. --confirm uses it up; it expires 24 hours after the reply."
    : `Gate passed. Under Mason's 2026-09-26 landing rule this non-destructive migration, ${reviews}, may now be applied with --confirm.`);
  process.exit(0);
}

if (!token) {
  die(1,
    "apply-migration-file: no token (SUPABASE_ACCESS_TOKEN is unset and Credential Manager gave\n" +
    "none), so there is no way to reach the management API. Do not write it to a file.");
}

// ── LIVE PREREQUISITE (#2193) ──────────────────────────────────────────────
// The modes-of-action load must follow the live EPA batch fill: count how many of
// its list rows match an active ingredient now, and refuse below the threshold.
// Fails closed. Every other migration has no prerequisite and passes untouched.
// Runs before the ordering re-check so that one stays the last read (Sol MED).
{
  const pre = await checkLivePrerequisite({ fetchImpl: fetch, projectId, token, name: migName, sql });
  if (!pre.ok) die(2, pre.reason);
  if (!pre.skipped) console.log(`Live prerequisite passed: ${pre.matched} of ${pre.listed} list rows match an active ingredient.`);
}

// ── LIVE ORDERING RE-CHECK ─────────────────────────────────────────────────
// The gate above judged ordering against the local snapshot, which may be hours
// old. On 2026-11-02 a peer session applied 20261102200000 after this checkout's
// snapshot was taken, and 20261102180000 then passed the gate and applied out of
// order. So re-read the live ledger now and run the same rule (same replay
// marker) against it. Fails closed: no live list, no apply.
// shortcut: a few seconds remain between this read and the transmission; move the
// check into the transaction if two applies ever land that close together.
{
  const live = await checkLiveMigrationOrdering({ fetchImpl: fetch, projectId, token, name: migName, sql });
  if (!live.ok) die(2, withRestampHint(live.reason));
  console.log(`Live ordering re-check passed (${live.count} applied rows; newest stamp ${live.newestApplied || "n/a"}).`);
}

// ── LEDGER PARITY ──────────────────────────────────────────────────────────
// apply_migration records the migration in supabase_migrations.schema_migrations
// as it applies it. If this door skipped that, the ordering preflight would go
// blind for every FUTURE apply — the guard would compare against a ledger missing
// the very migration that just ran. Verified against live rows (2026-08-24):
// `statements` holds the whole migration as ONE element, `version` is a 14-digit
// UTC stamp assigned at apply time, `idempotency_key` is NULL.
const now = new Date();
const version =
  now.getUTCFullYear().toString() +
  String(now.getUTCMonth() + 1).padStart(2, "0") +
  String(now.getUTCDate()).padStart(2, "0") +
  String(now.getUTCHours()).padStart(2, "0") +
  String(now.getUTCMinutes()).padStart(2, "0") +
  String(now.getUTCSeconds()).padStart(2, "0");

// Dollar-quote the payload so no escaping of the migration body is needed. The
// tag is derived from the content hash and asserted absent — a tag collision
// would end the literal early and change what runs, so it fails closed.
const tag = `crx_apply_${queryHash.slice(0, 12)}`;
const dq = `$${tag}$`;
if (sql.includes(dq) || migName.includes(dq) || createdBy.includes(dq)) {
  die(2, `apply-migration-file: dollar-quote tag ${dq} collides with the payload. Refusing to transmit.`);
}

// ONE INSTALL PER OWNER APPROVAL, ENFORCED BY THE DATABASE (Luna HIGH, round 2).
// The local "used" marker and the snapshot are files an agent could delete, so a
// migration Mason approved is guarded inside its own transaction as well: take a
// transaction lock on its name, then refuse if the ledger already holds it. Two
// racing applies serialize on the lock; the second sees the first's committed row
// and rolls back with nothing applied.
let ownerOnceGuard = "";
if (ownerApproval) {
  try { ownerOnceGuard = ownerOnceGuardSql({ tag, migName, sql }); }
  catch (err) { die(2, `apply-migration-file: ${err?.message || err}. Refusing to transmit.`); }
}

// LIVE PREREQUISITE, ENFORCED INSIDE THE TRANSACTION (#2193, Sol HIGH). The read
// above is an early, friendly refusal; this re-count runs under the ingredient
// lock, so an ingredient retired after that read still stops the load here.
// Plain BEGIN is READ COMMITTED: the re-count sees every commit made before the
// SHARE lock was granted, and the lock blocks any later retirement (#2230).
let prerequisiteGuard = "";
try { prerequisiteGuard = prerequisiteGuardSql({ tag, name: migName, sql }); }
catch (err) { die(2, `apply-migration-file: ${err?.message || err}. Refusing to transmit.`); }

// One transaction: the migration and its ledger row commit together or not at all.
const wrapped =
  `BEGIN;\n${ownerOnceGuard}${prerequisiteGuard}${sql}\n;\n` +
  `INSERT INTO supabase_migrations.schema_migrations (version, name, statements, created_by)\n` +
  `VALUES (${dq}${version}${dq}, ${dq}${migName}${dq}, ARRAY[${dq}${sql}${dq}], ${dq}${createdBy}${dq});\n` +
  `COMMIT;`;

// ── INVALIDATE THE SNAPSHOT BEFORE TRANSMITTING ────────────────────────────
// The ordering preflight judges the NEXT apply against applied-migrations.json,
// and it accepts that file while it is under 24h old. Once this transmission is
// in flight the snapshot is provably out of date — it cannot contain the row this
// apply is about to write — yet it stays "fresh" by the clock. Codex exercised
// exactly that hole (apply 200, ledger re-read 503): the script exited 0, the old
// snapshot survived, and the next apply could then pass the ordering gate for a
// migration OLDER than the one just applied — the replay class the guard exists
// to stop.
//
// So it is deleted BEFORE the fetch, not repaired afterwards. An apply is the real
// invalidator, not elapsed time — the same reasoning as the PostToolUse
// applied-snapshot-invalidate hook, which removes it after EVERY apply, successful
// or not. Ordering here matters: delete-then-apply cannot leave a stale snapshot no
// matter how the apply, the network, or this process ends. The cost when an apply
// fails is regenerating a cache file, and the guard tells the operator how.
const snapshotPath = path.join(projectDir, ".claude", "session-state", "applied-migrations.json");
try {
  if (existsSync(snapshotPath)) {
    rmSync(snapshotPath);
    console.log("Invalidated the applied-migration snapshot (an apply is about to run).");
  }
} catch (err) {
  die(2,
    `apply-migration-file: could not invalidate the applied-migration snapshot at ${snapshotPath} ` +
    `(${err?.message || err}). Refusing to transmit — leaving a stale snapshot in place would let the ` +
    `NEXT apply replay a migration older than this one.`);
}

// ── USE UP MASON'S APPROVAL BEFORE TRANSMITTING ────────────────────────────
// Recorded first, so no failure after this point can leave it reusable. If the
// apply then fails, Mason approves again; that is the safe direction.
if (ownerApproval) {
  // The database enforces one install per approval (ownerOnceGuard above); this
  // local claim stops a second run earlier and leaves a record. No network call
  // sits between the gate and the transmission, so the gate's view of the pull
  // request is as current as it is for every other apply.
  try {
    // Exclusive claim: a second apply racing on the same approval fails here.
    recordUsedApproval(ownerApproval.dir, ownerApproval.payload);
    console.log("Marked Mason's approval as used.");
  } catch (err) {
    die(2,
      `apply-migration-file: could not claim Mason's approval (${err?.message || err}). Refusing to ` +
      `transmit — it is already used (perhaps by a concurrent apply), or it cannot be used up and could ` +
      `install this migration twice.`);
  }
  // Last moment before transmission: still inside his 30-minute window?
  try { assertApprovalStillValid(ownerApproval.expiresAt); }
  catch (err) { die(2, `apply-migration-file: ${err?.message || err}. Refusing to transmit; ask Mason again.`); }
}

console.log("");
console.log(`Transmitting ${Buffer.byteLength(wrapped, "utf8")} bytes (migration + ledger row, one transaction)…`);

const res = await fetch(`https://api.supabase.com/v1/projects/${projectId}/database/query`, {
  method: "POST",
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  body: JSON.stringify({ query: wrapped }),
});

const bodyText = await res.text();
if (!res.ok) {
  die(3,
    `APPLY FAILED — HTTP ${res.status}\n${bodyText}\n\n` +
    `The statements ran inside a single transaction, so a failure here means nothing was ` +
    `committed. Verify with a read-only ledger query before retrying.`);
}

console.log(`APPLY OK — HTTP ${res.status}`);
console.log(bodyText.slice(0, 2000));

// ── SNAPSHOT REFRESH ───────────────────────────────────────────────────────
// The ordering guard refuses a snapshot that predates this apply (and, on the MCP
// door, one older than 24h). Forgetting this step is a known recurring failure, so
// the door that applies is the door that refreshes.
console.log("");
console.log("Refreshing the applied-migration snapshot…");
{
  const failed = await refreshSnapshotFromLive(token);
  if (failed) {
    // Non-zero, not a warning-and-exit-0: the apply COMMITTED and the snapshot is
    // already gone, so the next apply will correctly block on missing evidence —
    // but the operator must know this run did not finish cleanly.
    die(4,
      `APPLY COMMITTED, SNAPSHOT NOT REBUILT — ${failed}.\n` +
      `The migration IS applied. The applied-migration snapshot was invalidated before transmission and ` +
      `has not been rebuilt, so the next apply will refuse until you regenerate it:\n` +
      `  select version, name from supabase_migrations.schema_migrations order by version;\n` +
      `  node scripts/refresh-applied-migrations.mjs < rows.json`);
  }
}
