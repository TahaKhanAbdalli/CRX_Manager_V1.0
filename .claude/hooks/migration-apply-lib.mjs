#!/usr/bin/env node
// Shared decision logic for live migration applies.
//
// WHY THIS FILE EXISTS (2026-08-24). Every gate that protects a live migration
// apply used to live inside migration-apply-guard.mjs, the PreToolUse hook that
// watches `mcp__supabase__apply_migration`. That tool transmits the migration as
// a *pasted string*, and the guard binds the reviewer proof to
// sha256(tool_input.query). A migration too large to re-emit byte-exact in one
// tool call therefore could not be applied at all — not because it was unsafe,
// but because the only door with a lock on it was too small to fit through
// (hit by 20260816120000_draw_down_split_order_lines_by_price_tier, 162,022
// bytes / 2,891 lines).
//
// The fix is a second door, NOT a second lock. This module holds the rules; the
// hook and scripts/apply-migration-file.mjs both ask it for a verdict. There is
// deliberately ONE implementation: a copy of these checks living beside the
// file-bytes path would drift, and the looser copy would become the way in.
//
// The rules themselves are unchanged from the hook's straight-line version —
// this is a mechanical transform where `out(decision, reason)` became
// `return block(reason)` / `return allow()`. Block message text is preserved
// verbatim; migration-apply-guard.test.mjs asserts on it.

import { readFileSync, existsSync, readdirSync, mkdirSync, statSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { flagActive } from "./autopilot-lib.mjs";
import { readMigrationHistory } from "./migration-access-lib.mjs";
import {
  approvalFileName,
  assertOwnerTrustFilesReviewed,
  findOwnerApprovals,
  parkedCategories,
  readUsedNonces,
  verifyOwnerApproval,
} from "./owner-approval-lib.mjs";
import { proofSearchDirs, sessionProofDirs, sessionCheckoutRoots, resolveSessionWorktree } from "./codex-push-lib.mjs";
import { checkMigrationOrdering } from "./migration-ordering-lib.mjs";
import { checkPendingMigrations } from "./migration-pending-lib.mjs";
import { evaluateLandingGate } from "./migration-landing-gate-lib.mjs";
import { mcpPrerequisiteRefusal } from "./migration-prerequisite-lib.mjs";

export const REQUIRED_CODEX_MODEL = "gpt-6.2-sol";
export const REQUIRED_CODEX_EFFORT = "high";
// Reviewer and Sol proofs for a NON-destructive apply last 24 hours (Mason,
// 2026-10-29: "Yes, as Sol says" — routine migration reviews last 24 hours, with
// fresh checks right before applying; was 30 minutes). Each proof stays bound to
// the exact SQL, and every live check (ledger, pending set, ordering, the PR's
// head, checks and reviews) is still read at apply time. Mason's own approval of
// a destructive, rewriting or access-changing migration keeps its 30 minutes
// (OWNER_APPROVAL_MAX_AGE_MS in owner-approval-lib.mjs).
export const PROOF_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const CRX_PRODUCTION_REF = "rhyzpcqhnizqbxphqdkr";
// How current origin/main must be for the pending-set scan to trust it: 30
// minutes, the "fresh check right before applying". scripts/apply-migration-file.mjs
// fetches just before the gate, so this costs nothing on the normal path.
export const MAIN_REF_MAX_AGE_MS = 30 * 60 * 1000;
// Every git call this module makes shares one small budget. The Codex harness
// allows this hook 5 seconds and Claude's allows 15; a hook killed mid-call emits
// nothing, and a PreToolUse hook that emits nothing does NOT deny. Long git
// timeouts are therefore a fail-open on a live migration apply, not a courtesy.
// (CodeRabbit, PR #502.)
export const GIT_CALL_TIMEOUT_MS = 1_500;

/**
 * Milliseconds since this checkout last fetched from origin, or null when that
 * cannot be established. Read from the filesystem rather than by shelling out:
 * FETCH_HEAD is rewritten by every fetch, and the guard's git budget is already
 * spent on the two listings that actually answer the question.
 */
export function originFetchAgeMs(projectDir, now = Date.now(), readMtime = null) {
  const stat = readMtime || ((p) => statSync(p).mtimeMs);
  // A linked worktree's .git is a FILE containing `gitdir: <path>`; FETCH_HEAD
  // lives in the common dir, which is that path's ../.. for a worktree.
  const dotGit = path.join(projectDir, ".git");
  const candidates = [];
  try {
    if (statSync(dotGit).isDirectory()) {
      candidates.push(path.join(dotGit, "FETCH_HEAD"));
    } else {
      const pointer = readFileSync(dotGit, "utf8").trim();
      const m = pointer.match(/^gitdir:\s*(.+)$/m);
      if (m) {
        const gitdir = path.resolve(projectDir, m[1].trim());
        candidates.push(path.join(gitdir, "FETCH_HEAD"));
        // .../<common>/worktrees/<name> → <common>
        candidates.push(path.join(gitdir, "..", "..", "FETCH_HEAD"));
      }
    }
  } catch { return null; }

  for (const candidate of candidates) {
    try { return Math.max(0, now - stat(candidate)); } catch { /* try the next */ }
  }
  return null;
}

const allow = () => ({ decision: "allow" });
const block = (reason) => ({ decision: "block", reason });

/**
 * Decide whether a live migration apply may proceed.
 *
 * Pure with respect to the database: it reads proof/snapshot files and the
 * autopilot flag, and never contacts Supabase. Callers transmit only on
 * `decision === "allow"`.
 *
 * @param {object} args
 * @param {string} args.name        migration name (the ledger `name`)
 * @param {string} args.query       the EXACT SQL that will be transmitted
 * @param {string} [args.projectId] Supabase project ref the apply targets
 * @param {string} args.projectDir  CLAUDE_PROJECT_DIR (primary checkout)
 * @param {string} [args.cwd]       the session's working directory
 * @param {number} [args.now]       clock injection point for tests
 * @param {Function} [args.gitWorktreeList] injection point for `git worktree list`
 * @returns {{decision: "allow"|"block", reason?: string}}
 */
// Compare migration identities, not raw strings. A proof records the name passed to
// write-apply-proofs.mjs (no .sql); an apply_migration call may carry the bare name,
// a basename with .sql, or a repo-relative path. Substring matching used to absorb
// that variation — and absorbed the alias attack with it. Normalizing both sides
// keeps the tolerance without the hole: an alias differs in its STEM, which survives
// normalization, so `99999999999999_alias_<old>` still cannot equal `<old>`.
// ── SUPERSEDED BATCHES (ship.md › Release-day applies) ──────────────────────
// A migration already on staging that fails its live-apply review cannot be
// edited, so its fix-forward is a newer migration. The whole run from that
// migration through its fix is reviewed as ONE sequence and applied in ONE
// transaction. Its proof lives in its own file name and format so that no older
// copy of this gate, which scans only `migration-review-*` / `codex-review-mig-*`,
// can mistake it for standalone approval.
export const SUPERSEDED_BATCH_FORMAT = "crx-superseded-batch/v1";
const BATCH_MEMBER_RE = /^(\d{14})_[A-Za-z0-9][A-Za-z0-9_.-]*$/;
export const supersededBatchProofFile = (first, last) =>
  `superseded-batch-proof-${String(first).replace(/[^A-Za-z0-9_.-]/g, "_")}--${String(last).replace(/[^A-Za-z0-9_.-]/g, "_")}.json`;

/** [{ name, query }] → [{ name, sha256 }] when every name is canonical and stamps strictly ascend; else null. */
export function batchManifest(members) {
  if (!Array.isArray(members)) return null;
  const out = [];
  for (const m of members) {
    const name = normalizeMigName(m?.name);
    const stamp = (BATCH_MEMBER_RE.exec(name) || [])[1];
    if (!stamp || typeof m?.query !== "string" || !m.query.trim()) return null;
    if (out.length && stamp <= out.at(-1).name.slice(0, 14)) return null;
    out.push({ name, sha256: createHash("sha256").update(m.query).digest("hex") });
  }
  return out;
}

/** sha256 over the ordered manifest and the sorted originals: what a batch review attests to. */
export function supersededBatchHash({ manifest, originals }) {
  return createHash("sha256")
    .update(JSON.stringify({ format: SUPERSEDED_BATCH_FORMAT, manifest: manifest.map(({ name, sha256 }) => [name, sha256]), originals: [...originals].sort() }))
    .digest("hex");
}

/**
 * Whether `proof` (a parsed superseded-batch proof) authorizes original `name`
 * inside the batch `members` ([{ name, sha256 }]). Returns null when it does, else
 * the reason it does not.
 */
export function supersededBatchProblem({ proof, name, members, now, maxAgeMs }) {
  if (!proof || proof.format !== SUPERSEDED_BATCH_FORMAT) return "not a superseded-batch proof";
  const manifest = Array.isArray(proof.manifest) ? proof.manifest : [];
  const originals = Array.isArray(proof.originals) ? proof.originals.map(String) : [];
  if (manifest.length < 2 || !originals.length) return "the proof has no manifest or no originals";
  if (!manifest.every((m) => m && BATCH_MEMBER_RE.test(String(m.name)) && /^[0-9a-f]{64}$/.test(String(m.sha256)))) return "the proof's manifest is malformed";
  if (proof.manifestHash !== supersededBatchHash({ manifest, originals })) return "the proof's manifestHash does not match its manifest";
  if (!originals.includes(name)) return `the proof does not list ${name} as a superseded original`;
  if (!originals.every((o) => manifest.slice(0, -1).some((m) => m.name === o)) || originals.includes(manifest.at(-1).name)) return "the proof's originals are not members before its last (fix-forward) member";
  const age = now - Date.parse(proof.timestamp);
  if (!(age >= 0 && age <= maxAgeMs)) return "the proof is older than 24 hours or future-dated";
  const reviewers = Array.isArray(proof.reviewers) ? proof.reviewers : [];
  if (proof.findings !== "clean" || !["rls-security-reviewer", "migration-drift-reviewer"].every((r) => reviewers.includes(r))) return "the proof is not a clean review by both reviewers";
  if (proof.sol?.verdict !== "clean" || proof.sol?.model !== REQUIRED_CODEX_MODEL || proof.sol?.reasoning_effort !== REQUIRED_CODEX_EFFORT) {
    return `the proof's review is not a clean ${REQUIRED_CODEX_MODEL}/${REQUIRED_CODEX_EFFORT} run`;
  }
  const start = members.findIndex((m) => m.name === manifest[0].name);
  const run = start < 0 ? [] : members.slice(start, start + manifest.length);
  if (run.length !== manifest.length || run.some((m, k) => m.name !== manifest[k].name || m.sha256 !== manifest[k].sha256)) {
    return `the batch does not contain the reviewed run ${manifest[0].name} … ${manifest.at(-1).name} contiguously with the reviewed bytes`;
  }
  return null;
}

/**
 * The ONE transaction a batch apply sends: a lock every ledger insert conflicts
 * with, an in-transaction refusal if any member is already recorded (a retry after
 * an unknown outcome) or the ledger reached the first member's stamp since the
 * checks, then each member's SQL followed by its own ledger row (versions one second
 * apart, above every existing one). Stamps are read the way ledgerRowsToNames reads them: the
 * name's 14 digits, else the version. Throws on a dollar-quote collision.
 */
export function batchTransactionSql({ members, createdBy, nowMs }) {
  const tag = `crx_batch_${createHash("sha256").update(members.map((m) => `${m.name}\n${m.sql}`).join("\0")).digest("hex").slice(0, 12)}`;
  const dq = `$${tag}$`;
  const guardTag = `$${tag}_guard$`;
  for (const t of [dq, guardTag]) {
    if (String(createdBy).includes(t) || members.some((m) => m.sql.includes(t) || m.name.includes(t))) {
      throw new Error(`dollar-quote tag ${t} collides with the payload`);
    }
  }
  const lit = (s) => `${dq}${s}${dq}`;
  const firstStamp = members[0].name.slice(0, 14);
  const versionAt = (ms) => new Date(ms).toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `BEGIN;\n` +
    `LOCK TABLE supabase_migrations.schema_migrations IN SHARE ROW EXCLUSIVE MODE;\n` +
    `DO ${guardTag} BEGIN\n` +
    // n = the name as normalizeMigrationName() reduces it (path, .sql and a doubled
    // "<version>_" prefix removed); its stamp as migrationTimestamp() reads it.
    `  IF EXISTS (SELECT 1 FROM (SELECT version, regexp_replace(regexp_replace(regexp_replace(coalesce(name, ''),\n` +
    `               '^.*[/\\\\]', ''), '\\.sql$', '', 'i'), '^[0-9]{14}_([0-9]{14}_)', '\\1') AS n\n` +
    `             FROM supabase_migrations.schema_migrations) l\n` +
    `             WHERE l.n = ANY (ARRAY[${members.map((m) => lit(m.name)).join(", ")}]::text[])\n` +
    `                OR COALESCE(substring(l.n from '^([0-9]{14})'), substring(l.n from '([0-9]{14})'), l.version) >= ${lit(firstStamp)}) THEN\n` +
    `    RAISE EXCEPTION 'BATCH_LEDGER_CHANGED: a batch member is already applied, or the ledger reached %; nothing was applied', ${lit(firstStamp)};\n` +
    `  END IF;\n` +
    `END ${guardTag};\n` +
    // Each version is the apply time plus i seconds, bumped past the highest
    // version already in the (locked) ledger, so no row can collide with one.
    members.map((m, i) =>
      `${m.sql}\n;\n` +
      `INSERT INTO supabase_migrations.schema_migrations (version, name, statements, created_by)\n` +
      `SELECT GREATEST(${lit(versionAt(nowMs + i * 1000))}::numeric,\n` +
      `         COALESCE((SELECT max(version::numeric) FROM supabase_migrations.schema_migrations WHERE version ~ '^[0-9]{14}$'), 0) + 1)::text,\n` +
      `       ${lit(m.name)}, ARRAY[${lit(m.sql)}], ${lit(createdBy)};\n`).join("") +
    `COMMIT;`;
}

export function normalizeMigName(v) {
  // The backslash separator is built rather than written as an escape, so this line
  // survives any future codegen or heredoc that would otherwise eat one of them.
  const BACKSLASH = String.fromCharCode(92);
  return String(v ?? "")
    .trim()
    .split(BACKSLASH)
    .join("/")
    .split("/")
    .pop()
    .replace(/\.sql$/i, "")
    .trim();
}

// ── SOURCE PROVENANCE ───────────────────────────────────────────────────────
// Every check above this point reasons about caller-supplied values: `name`,
// `query`, and proof files keyed off them. None of them ever asked the question
// underneath all of it — IS THIS SQL A MIGRATION THIS REPOSITORY ACTUALLY HOLDS?
// A caller could paste the body of a parked, superseded or REJECTED draft under
// a canonical-looking name, mint matching proofs against that same text, and every
// binding would agree with itself. The bindings were sound; they were binding to
// nothing anchored on disk. (CodeRabbit Major, PR #525 — ruled out of scope there,
// real and pre-existing.)
//
// THIS IS AN ALLOWLIST, DELIBERATELY. The obvious shape — reject
// scripts/.staging-migrations/, reject a `.REJECTED` suffix — is a blocklist, and
// this repo has paid for blocklists repeatedly: the PR #401 guard region reopened
// on a new PL/pgSQL assignment form every round until it was pinned as a closed
// region (DECISION_LOG 2026-08-25), and three successive hand-written parsers in
// bash-safety-lib each left a real destructive bypass before an allowlist held
// (KNOWN_ISSUES, 2026-08-31: eight holes across five rounds). A suffix rule closes
// `.REJECTED` and leaves `.rejected`, `.REJECTED.sql`, a copy in the scratchpad,
// a temp directory, and text that was never a file at all.
//
// So the rule states the permitted case instead: the transmitted SQL must be the
// exact content of `<checkout>/supabase/migrations/<name>.sql`. One directory, and
// one filename inside it derived from the ledger name the apply itself declares.
// Everything else fails by construction, including sources nobody has enumerated.
//
// The name→file→content chain is what makes it worth having. It binds the ordering
// gate's input (`name`) to the bytes being transmitted (`query`) through an artifact
// that is tracked, reviewable, and diffable — so "which migration is this?" and
// "what will actually run?" can no longer disagree.
//
// SCOPE, matching the proof lookup exactly: this session's own checkout and the
// primary one, never a sibling worktree. Same reasoning as the proof directories
// above — a file sitting in a DIFFERENT concurrent session's worktree is not this
// session's reviewed work, and Mason runs dozens of worktrees at once.
export const MIGRATION_SOURCE_SUBDIR = path.join("supabase", "migrations");

// CRLF→LF on BOTH sides. write-apply-proofs.mjs hashes the file LF-normalized and
// scripts/apply-migration-file.mjs transmits it LF-normalized, but a worktree
// checked out before the .gitattributes eol=lf pin still holds CRLF on disk
// (KNOWN_ISSUES: stale-worktree CRLF). Comparing raw bytes would refuse a
// legitimate apply for a line-ending difference. This cannot loosen anything: the
// reviewer proof's queryHash is still computed over the RAW transmitted query, so
// a CRLF-transmitted body passes provenance and then fails content binding.
const lfNormalize = (s) => String(s ?? "").replace(/\r\n/g, "\n");

// The stem must be a plain filename. normalizeMigName() already reduces to a
// basename, so `../` cannot survive it — this is the second lock on the same door,
// and it also refuses `.`/`..`, an empty stem, and a leading dot.
const PLAIN_FILENAME_STEM = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

const pathKey = (p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
// A `withinDir` containment helper lived here until the direct-child rule replaced
// it. It is deliberately NOT kept "in case it is useful": an unused containment
// predicate in a security file is an invitation for a later edit to reach for the
// looser of two rules, and its looseness is precisely what this PR spent a round
// removing (Codex, exact-SHA review of b7ac7a8f). Parent-equality is inline at the
// one place that needs it.

/**
 * Locate the repository migration file whose content is exactly `query`.
 *
 * Read-only. Never contacts the database and never writes.
 *
 * @returns {{ok: true, file: string, dirs: string[]}
 *          |{ok: false, code: "bad-name"|"not-found"|"content-differs"|"escapes-dir",
 *            stem: string, dirs: string[], searched: string[]}}
 */
export function resolveMigrationSource({
  name,
  query,
  projectDir,
  cwd,
  gitWorktreeList,
} = {}) {
  const stem = normalizeMigName(name);
  // GIT_CALL_TIMEOUT_MS, not a longer one of this function's own. Every git call
  // in this module shares one budget because the Codex harness allows the hook 5
  // seconds and Claude's 15: a hook killed mid-call emits nothing, and a PreToolUse
  // hook that emits nothing does NOT deny — so a generous timeout here is a
  // fail-open on a live migration apply, not a courtesy (PR #502).
  //
  // This default is the fallback only. evaluateMigrationApply() injects its MEMOISED
  // listing, so the hot path makes one git call for provenance, proof dirs and the
  // pending queue combined rather than three that can disagree with each other.
  const listWorktrees = gitWorktreeList || (() => execFileSync(
    "git",
    ["worktree", "list", "--porcelain"],
    { cwd: projectDir, encoding: "utf8", timeout: GIT_CALL_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] },
  ));
  const roots = sessionCheckoutRoots(projectDir, cwd || process.cwd(), listWorktrees);
  const dirs = roots.map((root) => path.resolve(root, MIGRATION_SOURCE_SUBDIR));

  if (!stem || stem === "." || stem === ".." || !PLAIN_FILENAME_STEM.test(stem)) {
    return { ok: false, code: "bad-name", stem, dirs, searched: [] };
  }

  const want = lfNormalize(query);
  const searched = [];
  const validated = [];
  let sawName = false;
  let escaped = false;
  for (const root of roots) {
    const dir = path.resolve(root, MIGRATION_SOURCE_SUBDIR);
    const file = path.join(dir, `${stem}.sql`);
    searched.push(file);
    let st;
    try { st = statSync(file); } catch { continue; }
    if (!st.isFile()) continue;
    sawName = true;
    // ANCHOR THE BOUNDARY AT THE CHECKOUT ROOT, NOT AT THE DIRECTORY.
    //
    // The first version resolved the directory AND the file and asked whether the
    // file sat inside the directory. Codex found the hole (High, exact-SHA review
    // of 6be98280): make `supabase/migrations` ITSELF a symlink or junction to an
    // outside directory and both sides resolve outside *together*, so containment
    // holds and the check passes. The comment that used to sit here defended
    // resolving both sides as junction-tolerance — and that tolerance was the hole.
    // It is the DECISION_LOG 2026-08-26 lesson exactly: a closed allowlist is only
    // as good as its boundaries, and the first question is not what the region
    // contains but where the trusted chain actually begins.
    //
    // It begins at the CHECKOUT ROOT. Resolve that (which is what genuinely absorbs
    // a junctioned worktree — the layout on this machine), then require the real
    // migration directory to be exactly <real-root>/supabase/migrations. A
    // redirected migrations directory now fails, while a junctioned checkout still
    // passes, because the junction is resolved on the root where it actually is.
    let realRoot;
    let realDir;
    let realFile;
    try {
      realRoot = realpathSync(root);
      realDir = realpathSync(dir);
      realFile = realpathSync(file);
    } catch { continue; }
    const expectedDir = path.resolve(realRoot, MIGRATION_SOURCE_SUBDIR);
    if (pathKey(realDir) !== pathKey(expectedDir)) { escaped = true; continue; }
    // The file must sit DIRECTLY inside that directory — this refuses a per-file
    // symlink pointing out, which the directory check above does not cover.
    //
    // Parent-equality, not containment. Codex (minor, exact-SHA review of a8efe218)
    // observed that `withinDir` also admitted a symlink whose target was a
    // DESCENDANT of the permitted directory, while this comment claimed "directly
    // inside". That was not a bypass — the target stayed inside the allowlisted tree
    // and the content binding still held — but a check that is looser than the
    // sentence describing it is how the next reader inherits a wrong mental model,
    // and this file has already been reopened twice on exactly that pattern.
    // Every candidate is built as path.join(dir, `${stem}.sql`), so a real migration
    // is always a direct child and nothing legitimate is lost by saying so in code.
    if (pathKey(path.dirname(realFile)) !== pathKey(realDir)) { escaped = true; continue; }
    let content;
    try { content = readFileSync(realFile, "utf8"); } catch { continue; }
    // COLLECT every validated file; do NOT stop at the first.
    //
    // Returning on the first match made the caller's identity check unsound in BOTH
    // directions, and the two reviewers found one direction each on the same line:
    //   * Codex (P2): too STRICT — with the migration present in the primary checkout
    //     and in the session's worktree, `file` named the primary, so applying the
    //     worktree's own file was refused. Reproduced at exit code 2.
    //   * CodeRabbit (minor): too LOOSE — the caller compensated by comparing against
    //     every `dirs` candidate, including roots this loop never validated. A
    //     same-named symlink to an external file in a second checkout then resolved to
    //     the same target and was accepted, though this very loop would have rejected
    //     it as `escapes-dir`.
    // Both are the same defect: the authorized SET was being decided somewhere other
    // than where the validation happens. Returning the validated list settles
    // strictness and looseness in one place, under one rule.
    if (lfNormalize(content) === want) validated.push(file);
  }
  if (validated.length) return { ok: true, file: validated[0], files: validated, dirs };
  return {
    ok: false,
    code: escaped ? "escapes-dir" : sawName ? "content-differs" : "not-found",
    stem,
    dirs,
    files: [],
    searched,
  };
}

// Mason, 2026-11-11 ("All but deletions"): a migration that overwrites rows or
// changes access no longer waits for his code; it lands on the same reviewer,
// Sol and landing proofs as any other. Deleting data still needs his reply,
// including a delete the rewrite/access checks find inside a called function or
// dynamic SQL (they file it under their own category), and so does anything
// they could not read or crashed on (unknown is not safe).
const OWNER_REASON_RE = /deletes rows|empties a table|dynamic SQL|cannot (?:be )?read|could not be read|cannot tell|failing closed/i;
export const ownerApprovalNeeded = (parked) =>
  parked.filter((c) => c.category === "deletes-data" || OWNER_REASON_RE.test(String(c.reason)));

export function evaluateMigrationApply({
  name,
  query,
  projectId,
  projectDir,
  cwd,
  now = Date.now(),
  gitWorktreeList,
  // Injection points for the pending-set preflight. `gitTrackedMigrations` stands
  // for the whole GIT-VISIBLE queue (origin/main plus this branch); when supplied,
  // the per-ref listings are skipped. `originFetchAge` returns ms since the last
  // fetch, or null when unknowable. Both real callers leave them unset.
  gitTrackedMigrations,
  originFetchAge,
  // Defaults to TRUE so a caller that forgets it inherits the safe behaviour.
  // It was introduced (PR #470) opt-in for scripts/apply-migration-file.mjs only,
  // which left the MCP apply_migration path — the door used for ROUTINE migrations —
  // still matching by substring. Flipping the default closes that; both known callers
  // are the PreToolUse hook and apply-migration-file.mjs, and both want exact.
  requireExactProofName = true,
  // (No approval FLAG exists, deliberately: an agent-run command cannot assert
  // Mason approved an exact migration — Sol HIGH, 2026-09-26. What counts is his
  // own `I approve` (or `approve <code>`) reply, recorded by the owner-approval-prompt hook —
  // owner-approval-lib.mjs; Windows Hello until Mason 2026-10-09.)
  // `ownerApprovalDoor` only says which door is asking: scripts/apply-migration-file.mjs
  // sets it, so a parked migration may go on to look for that approval; the MCP
  // hook leaves it unset and a parked migration is refused there as before. It
  // proves nothing by itself — without a valid approval the refusal stands.
  ownerApprovalDoor = false,
  // The Claude Code session running the apply (CLAUDE_CODE_SESSION_ID): Mason's
  // reply counts only in the conversation that asked him, so an approval from any
  // other session is refused. Unset → a parked migration is refused (fail closed).
  ownerSessionId,
  // Test injection point: throws unless the approval files on disk are the
  // reviewed commit's bytes. Real callers leave it unset and get
  // assertOwnerTrustFilesReviewed (Sol HIGH, PR #857).
  ownerTrustCheck,
  // The pull-request half of the autonomous-landing rule — see
  // migration-landing-gate-lib.mjs. Injection point for tests only; both real
  // callers leave it unset and get the real gate. `landingDeadlineMs` is the
  // wall-clock deadline for its git/gh calls: the PreToolUse hook passes one inside
  // its 15-second budget; the apply script has no hook timeout and leaves it unset.
  landingDeadlineMs,
  landingGate,
  // Set only by scripts/apply-migration-file.mjs, which re-reads the LIVE ledger
  // (checkLiveMigrationOrdering) right before it transmits. There the snapshot's
  // age proves nothing, so an old or undated snapshot is not refused. The MCP hook
  // leaves it unset and keeps the 24h freshness rule: it has no live re-check.
  liveOrderingRecheck = false,
  // Set only by scripts/apply-migration-file.mjs, which reads the live count with
  // checkLivePrerequisite and refuses before it transmits (#2193). Any other caller,
  // the MCP hook included, has no live read, so a migration with a live
  // prerequisite is refused here, whatever approval it carries.
  livePrerequisiteRecheck = false,
  // Set only by `scripts/apply-migration-file.mjs --batch`, which sends several
  // migrations in ONE transaction: { members: [{ name, query }] oldest first, index }
  // where members[index] is this migration. Earlier members count as applied for the
  // ordering and pending-set checks only. A superseded-batch proof
  // (write-apply-proofs.mjs --superseded-batch) is read only here, and only when its
  // whole reviewed manifest is a contiguous run of `members`. Every other door
  // leaves it unset and never reads those proofs.
  batch = null,
} = {}) {
  const stateDir = path.join(projectDir, ".claude", "session-state");
  const targetProject = String(projectId || "").trim();
  if (targetProject !== CRX_PRODUCTION_REF) {
    return block(
      `MIGRATION APPLY GUARD: project_id must exactly equal the CRX production project ` +
      `(${CRX_PRODUCTION_REF}); received ${targetProject || "(missing)"}. Refusing the apply.`);
  }

  const migName = (name || "").toString().trim();
  const migQuery = (query || "").toString();
  if (!migQuery.trim()) {
    return block("MIGRATION APPLY GUARD: transmitted SQL is missing or empty. Refusing an unbound migration apply.");
  }
  // A migration with a live prerequisite (#2193) goes through the script door,
  // which reads the live count right before it transmits; this door cannot.
  const prerequisite = livePrerequisiteRecheck ? null : mcpPrerequisiteRefusal(migName, migQuery);
  if (prerequisite) return block(prerequisite);
  const currentHash = createHash("sha256").update(migQuery).digest("hex");
  const safeName = migName.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80) || "unknown";

  // BATCH CONTEXT (see the `batch` parameter): strictly ascending stamps, this
  // migration at `index` with the bytes being transmitted.
  let batchMembers = null;
  let batchPredecessors = [];
  if (batch !== null && batch !== undefined) {
    batchMembers = batchManifest(batch.members);
    const i = batch.index;
    if (!batchMembers || batchMembers.length < 2 || !Number.isInteger(i) || i < 0 || i >= batchMembers.length
      || batchMembers[i].name !== normalizeMigName(migName) || batchMembers[i].sha256 !== currentHash) {
      return block(
        `MIGRATION BATCH GUARD: the batch around "${safeName}" is malformed (two or more members, each a stamped ` +
        `name with its SQL, strictly ascending, and this migration at its own position with these bytes). Refusing.`);
    }
    batchPredecessors = batchMembers.slice(0, i).map((m) => m.name);
  }

  // Make sure the directory exists so future writes work.
  try { mkdirSync(stateDir, { recursive: true }); } catch { /* ignore */ }

  // The session-state directories this apply may draw evidence from: THIS
  // session's own checkout, plus the primary one. Nothing else.
  //
  // Why (2026-07-29): the harness pins CLAUDE_PROJECT_DIR to the PRIMARY checkout
  // even when the session's cwd is a linked worktree, while
  // scripts/write-apply-proofs.mjs writes its output under `process.cwd()` — the
  // worktree that actually holds the migration file. A migration built in a
  // worktree therefore minted perfectly valid proofs somewhere this guard never
  // looked, and the apply was denied no matter how many clean reviews ran. Same
  // root cause pr-merge-guard hit in PR #252/#255.
  //
  // The merge guard's answer — scan every sibling checkout — is NOT safe here, and
  // Codex blocked the first version of this fix for taking it. Its proof is bound
  // to the exact head and base SHAs GitHub reports, so a sibling's proof can only
  // authorize the identical merge. Migration evidence stays session-local even
  // though exact names and exact SQL hashes are now mandatory in every mode.
  // Scanning all worktrees would let a proof minted by a DIFFERENT concurrent
  // session authorize a live apply this session never
  // reviewed — against the settled "proof from THIS session" rule
  // (docs/manual/DECISION_LOG.md, 2026-07-13) and squarely in Mason's way of
  // working, where dozens of worktrees run at once.
  //
  // So the lookup follows the session's actual working directory, honoured only
  // after `git worktree list` confirms it is a checkout of this repository. An
  // unrecognised cwd falls back to the primary directory alone — the old
  // behaviour, which fails closed.
  //
  // The AUTOPILOT.on flag below is deliberately narrower still: it stays pinned to
  // the primary checkout. It is authorization state for this project, not evidence
  // about a migration; reading it from any other checkout would let a flag Mason
  // never armed here change the rule-set.
  const hookCwd = cwd || process.cwd();
  const rawListWorktrees = gitWorktreeList || (() => execFileSync(
    "git",
    ["worktree", "list", "--porcelain"],
    { cwd: projectDir, encoding: "utf8", timeout: GIT_CALL_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] },
  ));
  // ONE listing, shared by both consumers, and its failure is REMEMBERED
  // (Codex P1, PR #502). `git worktree list` was previously invoked twice —
  // once for the proof-dir lookup below, once for the pending-queue root. The
  // first call succeeding while the second transiently failed made
  // resolveSessionWorktree() return null, which silently fell back to the
  // PRIMARY checkout: the guard then accepted the reviewer proof from the
  // active worktree while scanning a different tree for the queue, so an older
  // migration present only in the session worktree was invisible and the apply
  // was allowed to strand it. Codex reproduced that exact
  // first-call-success/second-call-failure sequence and got `allow`.
  //
  // Memoising collapses the race — there is now only one call to disagree with
  // itself — and `worktreeListError` records a failure so the queue scan can
  // REFUSE rather than guess. resolveSessionWorktree() swallows its own errors
  // and returns null, so the caller cannot tell "lookup failed" from "no
  // worktree matched"; this flag is what restores that distinction without
  // touching the blob-pinned shared library.
  let worktreeListError = null;
  let worktreeListing;
  let worktreeListed = false;
  const listWorktrees = () => {
    if (worktreeListed) {
      if (worktreeListError) throw worktreeListError;
      return worktreeListing;
    }
    worktreeListed = true;
    try {
      worktreeListing = rawListWorktrees();
      return worktreeListing;
    } catch (err) {
      worktreeListError = err;
      throw err;
    }
  };
  const proofDirs = sessionProofDirs(projectDir, hookCwd, listWorktrees);

  // SOURCE PROVENANCE PREFLIGHT. Runs before ordering, autopilot, destructive
  // classification and the proof scan, because it answers the question those all
  // presuppose: this SQL is a migration this repository holds, under the name the
  // apply is declaring. See the block comment above resolveMigrationSource().
  //
  // A throw is a refusal, never a pass — the same rule the ordering and Codex
  // gates already follow. An unknown provenance state is exactly when not to
  // transmit.
  let migrationSourceFile = null; // the validated file; its directory holds the history the access check reads
  {
    let source;
    try {
      source = resolveMigrationSource({
        name: migName,
        query: migQuery,
        projectDir,
        cwd: hookCwd,
        gitWorktreeList: listWorktrees,
      });
    } catch (err) {
      return block(
        `MIGRATION SOURCE GUARD failed to evaluate the provenance of "${safeName}": ` +
        `${err?.message || err}. Refusing the apply rather than transmitting SQL of unknown origin.`);
    }
    if (!source?.ok) {
      const permitted = (source?.dirs || []).map((d) => `  ${path.join(d, `${source?.stem || migName}.sql`)}\n`).join("");
      const why =
        source?.code === "bad-name"
          ? `the migration name "${migName}" does not reduce to a plain migration filename, so it cannot ` +
            `identify a file in the permitted directory`
          : source?.code === "content-differs"
          ? `a file with that name EXISTS in the permitted directory, but its content is not the SQL being ` +
            `transmitted. The apply is presenting one migration's name with another migration's body`
          : source?.code === "escapes-dir"
          ? `the file at that path resolves OUTSIDE the permitted directory (a link pointing elsewhere), so ` +
            `its content is not governed by the repository's migration review`
          : `no such file exists in the permitted directory`;
      return block(
        `MIGRATION SOURCE GUARD: refusing to apply "${migName || "(unnamed)"}" — ${why}.\n\n` +
        `A live apply may only transmit the exact content of a migration file that this repository ` +
        `actually holds. The permitted source is the ONE directory below (this session's checkout and ` +
        `the primary one, never a sibling worktree):\n` +
        (permitted || `  ${path.join(MIGRATION_SOURCE_SUBDIR, `${migName}.sql`)}\n`) +
        `\nThis is an allowlist, not a list of banned locations. Parked, superseded and REJECTED drafts ` +
        `under scripts/.staging-migrations/ are deliberately outside it and can never be applied from ` +
        `there — that is what parking a migration means. Scratch copies, temp directories and pasted SQL ` +
        `that was never a file fail for the same reason.\n\n` +
        `If this migration is genuinely meant to ship, MOVE THE FILE into supabase/migrations/ as a ` +
        `tracked, reviewable change and take it through review — do not route around this by pasting the ` +
        `body under a canonical-looking name. If it is parked or rejected, it is not meant to ship: check ` +
        `docs/manual/DECISION_LOG.md, docs/manual/KNOWN_ISSUES.md and their decision-log.d/ and ` +
        `known-issues.d/ folders before doing anything else.`);
    }
    migrationSourceFile = source.file;
  }

  // ORDERING PREFLIGHT (2026-08-08). Refuse a migration that is OLDER than one
  // already applied — the mechanism that silently reverted the
  // batch_apply_prepayments actor guard on 2026-07-15 with nothing detecting it.
  //
  // The comparison set is the APPLIED ledger, never the files on disk: a file on
  // disk is not proof it ran, and comparing against disk would block a correct
  // ascending batch of new migrations. The snapshot is written by
  // scripts/refresh-applied-migrations.mjs from
  // supabase_migrations.schema_migrations.
  //
  // MISSING EVIDENCE IS A BLOCK, NOT A PASS. The snapshot is gitignored, so a
  // clean checkout has none — if that abstained, the guard would be absent
  // exactly when it is most needed, recreating the incident it exists to stop
  // (Codex P1, PR #348). A missing, unreadable, or stale snapshot therefore
  // refuses the apply and tells the operator how to produce one (stale only on the
  // MCP door; see liveOrderingRecheck). Only the
  // library's internal "this name has no timestamp" case abstains.
  // Hoisted: the owner-approval check at the end refuses a migration the ledger
  // already holds (an approval covers one install).
  let appliedNames = [];
  // Earlier members of the same one-transaction batch run before this one, so the
  // ordering and pending-set checks count them as applied. Nothing else does: the
  // owner-approval check below still reads the real ledger.
  const queueApplied = () => appliedNames.concat(batchPredecessors);
  {
    const snapPath = path.join(stateDir, "applied-migrations.json");
    // The recapture target must be the project THIS apply is aimed at. Reading it
    // from the environment printed a literal `<your project ref>` in every normal
    // hook run — neither manifest exports SUPABASE_PROJECT_REF — and a stray env
    // value could have pointed the operator at a different project's ledger, which
    // the snapshot format cannot detect. The apply call itself is authoritative.
    // (Codex P2, PR #354.)
    const targetRef =
      (projectId || "").toString().trim() ||
      (process.env.SUPABASE_PROJECT_REF || "").toString().trim() ||
      CRX_PRODUCTION_REF;
    const howTo =
      `Refresh it first (read-only):\n` +
      `  1. Via Supabase MCP execute_sql on ${targetRef}:\n` +
      `       select version, name from supabase_migrations.schema_migrations order by version;\n` +
      `  2. Pipe that JSON into: node scripts/refresh-applied-migrations.mjs\n` +
      `The snapshot is gitignored and per-checkout, so a fresh clone or a newer apply elsewhere ` +
      `means it must be regenerated. Do NOT hand-write it.`;

    let snapshotAgeMs = null;
    try {
      if (!existsSync(snapPath)) {
        return block(
          `MIGRATION ORDERING GUARD: no applied-migration snapshot at ${snapPath}, so there is no ` +
          `evidence of what the database has already run and an out-of-order replay could not be ` +
          `detected. Refusing the apply.\n\n${howTo}`);
      }
      const parsed = JSON.parse(readFileSync(snapPath, "utf8"));
      const rows = Array.isArray(parsed) ? parsed : parsed?.applied;
      if (!Array.isArray(rows) || rows.length === 0) {
        return block(
          `MIGRATION ORDERING GUARD: the applied-migration snapshot at ${snapPath} contains no rows. ` +
          `An empty snapshot is indistinguishable from "nothing has ever been applied" and would ` +
          `silently disable this check. Refusing the apply.\n\n${howTo}`);
      }
      // Same mapping rule as scripts/refresh-applied-migrations.mjs. Preferring
      // `name` alone drops the timestamp for the many ledger rows whose name has
      // none (e.g. version 20260727174805 / name deactivation_revokes_auth_access),
      // and a row that cannot be timestamped cannot constrain ordering.
      appliedNames = rows
        .map((r) => {
          if (typeof r === "string") return r;
          const rowName = (r?.name ?? "").toString().trim();
          const version = (r?.version ?? "").toString().trim();
          if (rowName && /\d{14}/.test(rowName)) return rowName;
          if (version && rowName) return `${version}_${rowName}`;
          return version || rowName || "";
        })
        .filter(Boolean);

      // A snapshot can be present, fresh and non-empty yet contain not one
      // parseable timestamp — in which case the ordering check has nothing to
      // compare against and abstains, and the apply would sail through a gate
      // that looks satisfied. Refuse instead: this is the silent gap the whole
      // mechanism exists to close (CodeRabbit, PR #348).
      if (!appliedNames.some((n) => /\d{14}/.test(n))) {
        return block(
          `MIGRATION ORDERING GUARD: the applied-migration snapshot at ${snapPath} has ` +
          `${appliedNames.length} row(s) but not one carries a 14-digit migration timestamp, so no ` +
          `ordering comparison is possible. A snapshot that cannot answer the question must not be ` +
          `treated as answering it. Refusing the apply.\n\n${howTo}`);
      }

      const capturedAt = Date.parse(parsed?.captured_at ?? "");
      if (liveOrderingRecheck) {
        // Freshness is the live re-check's job on this door; see the parameter.
      } else if (Number.isFinite(capturedAt)) {
        snapshotAgeMs = now - capturedAt;
        if (snapshotAgeMs > SNAPSHOT_MAX_AGE_MS) {
          return block(
            `MIGRATION ORDERING GUARD: the applied-migration snapshot is ` +
            `${Math.floor(snapshotAgeMs / 3600000)}h old (captured ${parsed.captured_at}). Migrations ` +
            `applied since then are invisible to this check, so it could pass a replay that is ` +
            `actually behind the live high-water mark. Refusing the apply.\n\n${howTo}`);
        }
      } else {
        return block(
          `MIGRATION ORDERING GUARD: the applied-migration snapshot has no usable captured_at ` +
          `timestamp, so its freshness cannot be established. Refusing the apply.\n\n${howTo}`);
      }
    } catch (err) {
      return block(
        `MIGRATION ORDERING GUARD: could not read the applied-migration snapshot at ${snapPath} ` +
        `(${err?.message || err}). Refusing the apply rather than proceeding without ordering ` +
        `evidence.\n\n${howTo}`);
    }

    try {
      const ordering = checkMigrationOrdering({ name: migName, sql: migQuery, appliedNames: queueApplied() });
      if (!ordering.ok) return block(ordering.reason);
      // Belt-and-braces: an abstention is "no verdict", and `ok: true` there means
      // "unknown", not "fine".
      //
      // This used to fire only when `migName` carried a 14-digit timestamp, which
      // was exactly backwards: `apply_migration`'s name is CALLER-CONTROLLED, and
      // an untimestamped name is the one abstention cause the snapshot checks
      // above cannot catch (they constrain the ledger, not the candidate). So
      // stripping the timestamp off an out-of-order migration bought an
      // unconditional pass through this guard — the same replay class that
      // removed the prepayment actor guard. Verified by probe: identical SQL,
      // "20260101000000_old_mig" denied, "old_mig" allowed. (Codex High, PR #354.)
      //
      // Every repository migration is timestamped, so refusing an untimestamped
      // candidate costs nothing real and closes the hole. Deny on ANY abstention.
      if (ordering.abstained) {
        const untimestamped = !/\d{14}/.test(migName || "");
        return block(
          `MIGRATION ORDERING GUARD: the ordering check reached no verdict for "${safeName}", so ` +
          `whether this is an out-of-order replay is UNKNOWN` +
          (untimestamped
            ? `, because the migration name carries no 14-digit timestamp to compare against the ` +
              `applied-migration snapshot. Every repository migration is timestamped, and this name ` +
              `is caller-supplied, so an untimestamped name must not skip the ordering comparison. ` +
              `Re-issue the migration under its real timestamped name.`
            : `.`) +
          ` An unknown verdict is not a pass. Refusing the apply.\n\n${howTo}`);
      }
    } catch (err) {
      // A crash in the ordering check must not silently wave a migration through.
      return block(
        `MIGRATION ORDERING GUARD failed to evaluate "${safeName}": ${err?.message || err}. ` +
        `Refusing the apply rather than skipping the check. Fix the guard, or state an explicit ` +
        `intentional replay in the migration SQL if that is genuinely what this is.`);
    }

    // PENDING-SET PREFLIGHT (2026-08-26). The ordering check above asks only
    // "is anything NEWER already applied?". It never asks "is anything OLDER
    // still WAITING?" — so an apply could legally advance the live high-water
    // past a tracked, unapplied migration, and the refusal surfaced weeks later
    // aimed at the innocent party. That is how
    // 20260825190000_quote_version_restore_trust_boundary was stranded by
    // 20260826150000_fix_save_job_comment_refusal_count. See
    // ./migration-pending-lib.mjs for the full account and the measured reasons
    // behind its two scoping rules.
    //
    // Same fail-closed contract as everything else in this block: an abstention
    // is "no verdict", and an unknown verdict is not a pass.
    // WHERE "TRACKED" COMES FROM (Codex P1, PR #502).
    //
    // origin/main ALONE is not the queue. The routine .claude/commands/ship.md
    // flow applies a migration at Step 5, while it is still uncommitted and
    // unmerged, and does not `git fetch origin` until Step 6. So an origin/main-only
    // listing misses two whole classes of waiting migration:
    //
    //   1. An older sibling authored in THIS checkout — the ship flow's own normal
    //      state. Applying the newer one returns allow and strands the sibling.
    //   2. Anything merged to main since the last fetch, which a stale
    //      remote-tracking ref simply cannot see.
    //
    // The queue is therefore the UNION of origin/main, the active branch's commit,
    // and the working tree — a file waiting in any of them is waiting. And because
    // (2) is invisible by construction, main's freshness is CHECKED rather than
    // hoped for: an unfetched ref refuses, with the command to fix it.
    try {
      // WHICH CHECKOUT HOLDS THE QUEUE (Codex P1 round 3, PR #502).
      //
      // The harness pins CLAUDE_PROJECT_DIR to the PRIMARY checkout even when the
      // session runs in a linked worktree — the same trap that once made this file
      // look for reviewer proofs in the wrong place. Reading HEAD and the working
      // tree from `projectDir` therefore reads the PRIMARY branch, so a migration
      // authored in the active worktree stayed invisible and the union added in the
      // previous round fixed nothing for worktree sessions. Mason runs dozens of
      // them, so this is the normal case, not the edge.
      //
      // Resolution reuses codex-push-lib's validated lookup rather than a second
      // copy. That lookup returns null for two DIFFERENT reasons — the listing
      // failed, or it succeeded and no worktree contained the cwd — and only the
      // second makes projectDir the right answer. Falling back on both was a
      // fail-OPEN, not the "fails closed" an earlier revision of this comment
      // claimed: see the memoised listWorktrees above. So the listing failure is
      // checked explicitly and refuses; a clean listing with no match still
      // legitimately means the primary checkout.
      const resolvedQueueRoot = resolveSessionWorktree(projectDir, hookCwd, listWorktrees);
      if (worktreeListError) {
        return block(
          `MIGRATION PENDING-SET GUARD: could not determine which checkout holds the migration ` +
          `queue — \`git worktree list\` failed (${worktreeListError?.message || worktreeListError}). ` +
          `The session may be running in a linked worktree whose migrations this guard cannot see, ` +
          `so whether an OLDER migration is still waiting is UNKNOWN. Refusing rather than scanning ` +
          `the primary checkout and stepping over a queue that lives somewhere else.\n\n` +
          `Retry once \`git worktree list --porcelain\` succeeds in ${projectDir}.`);
      }
      const queueRoot = resolvedQueueRoot || projectDir;
      const gitOut = (args) => execFileSync("git", args, {
        cwd: queueRoot,
        encoding: "utf8",
        // Well inside the tightest harness budget (Codex hooks allow 5s, Claude
        // 15s). A hook killed mid-flight emits NOTHING, and a PreToolUse hook that
        // emits nothing does not deny — so an over-long git call is a fail-OPEN on
        // a live apply. (CodeRabbit, PR #502.)
        timeout: GIT_CALL_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const sqlLines = (out) => String(out ?? "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => /\.sql$/i.test(l));

      const listTracked = gitTrackedMigrations
        || (() => gitOut(["ls-tree", "-r", "--name-only", "origin/main", "--", "supabase/migrations"]));

      let trackedFiles;
      try {
        trackedFiles = sqlLines(listTracked());
      } catch (err) {
        return block(
          `MIGRATION PENDING-SET GUARD: could not list the migrations tracked on origin/main ` +
          `(${err?.message || err}), so whether an OLDER migration is still waiting to be applied ` +
          `is UNKNOWN. Refusing the apply rather than stepping over a queue this guard cannot see.\n\n` +
          `Run \`git fetch origin\` in ${queueRoot} so origin/main resolves, then retry.`);
      }

      // The active branch's committed migrations. Skipped when the caller injected
      // the listing — an injected `gitTrackedMigrations` IS the git-visible queue,
      // and tests supply it whole rather than per-ref.
      if (!gitTrackedMigrations) {
        try {
          trackedFiles = trackedFiles.concat(
            sqlLines(gitOut(["ls-tree", "-r", "--name-only", "HEAD", "--", "supabase/migrations"])));
        } catch (err) {
          return block(
            `MIGRATION PENDING-SET GUARD: could not list the migrations committed on this branch ` +
            `(${err?.message || err}). The active checkout is part of the queue — the ship flow ` +
            `applies a migration before it is merged — so without it an older sibling on this branch ` +
            `would be invisible and could be stranded. An unknown verdict is not a pass.`);
        }
      }
      try {
        const migDir = path.join(queueRoot, "supabase", "migrations");
        if (existsSync(migDir)) {
          for (const entry of readdirSync(migDir)) {
            if (/\.sql$/i.test(entry)) trackedFiles.push(`supabase/migrations/${entry}`);
          }
        }
      } catch { /* additive only; git sources above already carry the committed queue */ }
      trackedFiles = [...new Set(trackedFiles)];

      // FRESHNESS OF main. A remote-tracking ref is only as current as the last
      // fetch, and the ship flow fetches AFTER applying. An unfetched ref cannot
      // see a migration merged minutes ago, and that invisibility is exactly the
      // 2026-08-26 shape. So this is checked, not assumed.
      let mainSha = "unknown";
      try {
        mainSha = gitOut(["rev-parse", "--short", "origin/main"]).trim() || "unknown";
      } catch { /* reported as unknown; the listing above already refused if broken */ }

      const fetchAgeMs = originFetchAge
        ? originFetchAge(queueRoot, now)
        : originFetchAgeMs(queueRoot, now);
      if (fetchAgeMs === null) {
        return block(
          `MIGRATION PENDING-SET GUARD: cannot establish when this checkout last fetched from ` +
          `origin, so whether origin/main is current is UNKNOWN. A stale ref cannot see a migration ` +
          `merged since the last fetch, which is precisely how a waiting migration gets stranded. ` +
          `An unknown verdict is not a pass.\n\n` +
          `Run \`git fetch origin\` in ${queueRoot}, then retry.`);
      }
      if (fetchAgeMs > MAIN_REF_MAX_AGE_MS) {
        return block(
          `MIGRATION PENDING-SET GUARD: this checkout last fetched from origin ` +
          `${Math.floor(fetchAgeMs / 60000)} minutes ago, so origin/main (@ ${mainSha}) may be behind. ` +
          `A migration merged since then is invisible to this check, and applying over it strands ` +
          `it permanently — the 2026-08-26 defect exactly. Refusing rather than judging the queue ` +
          `from a stale ref.\n\n` +
          `Run \`git fetch origin\` in ${queueRoot}, then retry.`);
      }

      let baselineHighWater = null;
      try {
        const manifest = JSON.parse(
          readFileSync(path.join(queueRoot, "supabase", "baselines", "manifest.json"), "utf8"));
        baselineHighWater = manifest?.migrations_high_water ?? null;
      } catch (err) {
        return block(
          `MIGRATION PENDING-SET GUARD: could not read the schema-baseline manifest at ` +
          `${path.join("supabase", "baselines", "manifest.json")} (${err?.message || err}). Its ` +
          `\`migrations_high_water\` is the floor for the pending scan — without it the scan would ` +
          `have to judge pre-baseline history it cannot reconstruct, so it has no verdict. An ` +
          `unknown verdict is not a pass. Refusing the apply.`);
      }

      const pendingCheck = checkPendingMigrations({
        name: migName,
        sql: migQuery,
        appliedNames: queueApplied(),
        trackedFiles,
        baselineHighWater,
      });

      if (!pendingCheck.ok) {
        return block(`${pendingCheck.reason}\n\n(Pending set computed against origin/main @ ${mainSha}. ` +
          `If that ref is stale, \`git fetch origin\` and retry.)`);
      }
      if (pendingCheck.abstained) {
        return block(
          `MIGRATION PENDING-SET GUARD: the pending-set check reached no verdict for "${safeName}", ` +
          `so whether an OLDER tracked migration is still waiting is UNKNOWN — because ` +
          `${pendingCheck.abstainReason}. An unknown verdict is not a pass. Refusing the apply.\n\n` +
          `(Checked against origin/main @ ${mainSha}.)`);
      }
    } catch (err) {
      // A crash in the pending check must not silently wave a migration through.
      return block(
        `MIGRATION PENDING-SET GUARD failed to evaluate "${safeName}": ${err?.message || err}. ` +
        `Refusing the apply rather than skipping the check. Fix ` +
        `${path.join(".claude", "hooks", "migration-pending-lib.mjs")} — do not route around this ` +
        `by applying through another channel.`);
    }
  }

  // HARD carve-out (Mason's settled 2026-07-13 policy): in a hands-free run, a
  // DESTRUCTIVE migration — apply-time DELETE/TRUNCATE/DROP of data — NEVER
  // applies autonomously, review proof or not. Deleted data has no PITR on the
  // free Supabase plan. Checked BEFORE the proof gate so a clean review cannot
  // override it.
  //
  // Autopilot flag state drives which rule-set applies (Codex P1s, 2026-07-13
  // rounds 2-3):
  //   absent → interactive rules (Mason present; his in-chat OK is the gate).
  //   active → hands-free rules below (destructive refused; Codex gate + exact
  //            queryHash binding required).
  //   stale (file exists but EXPIRED or malformed) → the authorization has
  //            LAPSED with nobody watching: block ALL applies, benign or not,
  //            until Mason re-arms (a fresh explicit authorization) or disarms
  //            (--off deletes the flag, restoring interactive rules in person).
  const apFlagPath = path.join(stateDir, "AUTOPILOT.on");
  let flagState = "absent";
  try {
    if (existsSync(apFlagPath)) {
      try { flagState = flagActive(readFileSync(apFlagPath, "utf8"), now).active ? "active" : "stale"; }
      catch { flagState = "stale"; }
    }
  } catch { flagState = "stale"; } // can't even inspect the flag → fail closed

  if (flagState === "stale") {
    return block(
      `MIGRATION APPLY GUARD: an autopilot flag exists but is EXPIRED or malformed — the hands-free ` +
      `authorization for this run has LAPSED, and no one is confirmed present. ALL migration applies ` +
      `are parked (benign ones too). PARK the migration (scripts/.staging-migrations/ + a ` +
      `docs/manual/known-issues.d/ note) and wait for Mason: he can re-arm ` +
      `(node .claude/hooks/autopilot-arm.mjs --hours N) or disarm in person (--off). ` +
      `Do NOT delete or rewrite the flag yourself to get past this.`);
  }

  const handsFree = flagState === "active";

  // AUTONOMOUS LANDING (Mason, 2026-09-26). The rule-set that used to apply only
  // to an armed hands-free run now applies in EVERY session: a NON-destructive
  // migration with a fresh, content-bound reviewer proof (both reviewers) and a
  // fresh content-bound gpt-6.2-sol/high Codex proof applies with no per-migration
  // ask. That is what Mason confirmed; the proof checks below are unchanged, they
  // simply stopped being optional outside autopilot. A DESTRUCTIVE migration is
  // still Mason's: refused for agents in every session unless Mason approved THIS
  // exact migration by replying `I approve` in the chat (owner-approval-lib.mjs;
  // Mason 2026-09-29, by reply instead of Windows Hello since 2026-10-09). An
  // approval flag, label, comment or review an agent could produce is not
  // approval. The same holds for the two other parked kinds below.
  //
  // With an approval the migration is not waved through: it goes on to the SAME
  // reviewer proofs, Sol proof and landing gate as every other migration, and the
  // approval itself is checked last, against the landing gate's PR and head.
  let ownerApprovalCandidates = null;
  let ownerApprovalDirs = [];
  let parked = [];
  if (migQuery) {
    // The migration files that sort before this one: the history the rewrite and
    // access checks read (Sol rounds 10-11). If they cannot be read, both run
    // without it and anything that depends on it waits for Mason.
    let history;
    try { history = migrationSourceFile ? readMigrationHistory(path.dirname(migrationSourceFile), path.basename(migrationSourceFile)) : undefined; }
    catch { history = undefined; }
    // Fail CLOSED inside parkedCategories: a classifier error counts as a hit.
    parked = parkedCategories(migQuery, { history });
    const OWNER_ROUTE =
      `\n\nTHE ONE WAY THROUGH (Mason, 2026-09-29; by chat reply since 2026-10-09): once every other proof for ` +
      `this exact file is fresh, run \`node scripts/owner-approve-migration.mjs supabase/migrations/${migName || "<file>"}.sql\` ` +
      `from the PR's checkout, show Mason the plain-English summary it prints, word for word and alone, as the last ` +
      `message of your turn (explain the change BEFORE running the script: text in the same reply joins the summary and his ` +
      `plain reply is refused), and ask him to reply \`yes\` (he can do it from his ` +
      `phone, hours ahead; \`approve <code>\` also works), then ` +
      `apply within 24 hours of his reply through ` +
      `\`node scripts/apply-migration-file.mjs\` (the MCP apply tool never accepts it). Do NOT write, copy or ` +
      `edit an approval or request file yourself, and never send the reply on his behalf; only his own message counts.`;
    const refusals = {
      // Deleted data has no point-in-time recovery on this Supabase plan
      // (settled 2026-07-13, kept by the autonomous-landing rule 2026-09-26).
      "deletes-data": (c) =>
        `MIGRATION APPLY GUARD: migration "${migName || "(unnamed)"}" contains a destructive statement ` +
        `(${c.reason}). Destructive migrations are Mason's decision and never apply on an agent's say-so — ` +
        `Mason's autonomous-landing rule (2026-09-26), which keeps the settled 2026-07-13 refusal — because ` +
        `deleted data has no point-in-time recovery on this Supabase plan, and no agent-run command can ` +
        `prove that Mason approved this exact migration (Sol HIGH, 2026-09-26). PARK it ` +
        `(scripts/.staging-migrations/ + a docs/manual/known-issues.d/ entry with the plain-English risk) ` +
        `and hand it to Mason. Do NOT disarm autopilot, rename, split or rewrite the SQL to route around ` +
        `this (an EXPIRED flag also refuses, deliberately).`,
      // Sol HIGH, round 11; Mason's in-chat choice 2026-09-27: "Data rewrites wait".
      "overwrites-data": (c) =>
        `MIGRATION APPLY GUARD: migration "${migName || "(unnamed)"}" changes existing data — ${c.reason}. ` +
        `Under Mason's autonomous-landing rule (2026-09-27, "Data rewrites wait") a migration that overwrites ` +
        `existing rows (UPDATE, INSERT ... ON CONFLICT DO UPDATE, MERGE, a column type conversion, or a function ` +
        `run while applying that does any of these) is his, like one that deletes them. PARK it with a ` +
        `plain-English explanation of which rows change and how, and hand it to Mason. Do NOT split or rewrite ` +
        `the SQL to route around this.`,
      // Sol HIGH, round 9; Mason's in-chat choice 2026-09-26: "Routine auto,
      // widening waits". The routine lock-down lines on objects this migration
      // creates apply by themselves; a REPLACED object's earlier access is
      // rebuilt from the history (Sol HIGH #2, round 10).
      "changes-access": (c) =>
        `MIGRATION APPLY GUARD: migration "${migName || "(unnamed)"}" changes who can access what — ` +
        `${c.reason}. Under Mason's autonomous-landing rule (2026-09-26) only the routine lock-down lines ` +
        `on objects the same migration creates apply without him; anything that widens access or changes ` +
        `access that already exists (a GRANT to anon/PUBLIC, a GRANT or REVOKE on an existing object, ` +
        `ALTER/DROP POLICY, disabling row-level security, roles, owners, the auth/storage/vault schemas, ` +
        `a SECURITY DEFINER body that reaches them, dynamic SQL) is his. PARK it with a plain-English explanation of what access changes, and hand it ` +
        `to Mason. Do NOT split or rewrite the SQL to route around this.`,
    };
    const needsOwner = ownerApprovalNeeded(parked);
    if (needsOwner.length) {
      const refusal = refusals[needsOwner[0].category](needsOwner[0]) + OWNER_ROUTE;
      if (!ownerApprovalDoor) return block(refusal);
      // shortcut: one approval installs one file, so a batch never carries one; build approval-per-member into the batch if a parked file ever needs pairing.
      if (batch) {
        return block(`MIGRATION BATCH GUARD: "${migName}" needs Mason's own approval, which a batch apply cannot carry. ` +
          `If it sits inside a superseded run, the release is BLOCKED: stop and hand it to Mason and Taha (ship.md › ` +
          `Release-day applies). Never split the run to get past this.\n\n${refusal}`);
      }
      // Mason's approval may sit in any checkout (2026-11-23: a merge captain carries his yes); it is
      // bound to the exact file, PR and findings, so a sibling's copy can only authorize this apply.
      ownerApprovalDirs = [...new Set([...proofDirs, ...proofSearchDirs(projectDir, listWorktrees)])];
      ownerApprovalCandidates = findOwnerApprovals(ownerApprovalDirs, safeName);
      if (!ownerApprovalCandidates.length) {
        return block(`${refusal}\n\nNo approval from Mason was found for it (${approvalFileName(safeName)}).`);
      }
    }
  }

  // Look at all proof files in stateDir and find a recent one for this migration.
  const MAX_AGE_MS = PROOF_MAX_AGE_MS;

  let validProof = null;
  let contentMismatchedProof = null;
  const freshCleanProofNames = [];
  for (const dir of proofDirs) {
    if (validProof) break;
    try {
      const files = readdirSync(dir).filter(f => f.startsWith("migration-review-") && f.endsWith(".json"));
      for (const f of files) {
        const full = path.join(dir, f);
        let data;
        try { data = JSON.parse(readFileSync(full, "utf8")); } catch { continue; }
        let ageMs;
        try { ageMs = now - new Date(data.timestamp).getTime(); } catch { continue; }
        // Age must be a real value inside [0, PROOF_MAX_AGE_MS] — a FUTURE-dated timestamp
        // (clock skew, typo, or a fabricated far-future stamp) must not stay
        // "fresh" forever (Codex P2 2026-07-13 round 5). NaN fails this too.
        if (!(ageMs >= 0 && ageMs <= MAX_AGE_MS)) continue;
        // Match if proof migration name appears in the apply_migration `name` field
        // or if the apply_migration name matches.
        // SUBSTRING MATCHING IS THE REPLAY MECHANISM (Codex P1, PR #470 round 7).
        // A name that CONTAINS another migration's name inherits its reviewer proof:
        // copy reviewed bytes to `99999999999999_alias_<old-name>.sql` and the proof
        // for `<old-name>` still matches, the queryHash still matches (same SQL), and
        // the ordering check reads the alias's leading stamp as newest. Codex
        // reproduced `APPLY GATE PASSED` on a real dry run. Two earlier fixes — removing
        // `--name`, then requiring one 14-digit stamp — each closed a SHAPE of the alias
        // and left the mechanism intact; a legacy 8-digit name like
        // `20260210_fix_rls_critical_issues` defeated the stamp-count rule outright.
        //
        // `requireExactProofName` binds a proof to exactly one migration, and it now
        // DEFAULTS TO TRUE — so both doors are closed: scripts/apply-migration-file.mjs
        // (which set it explicitly from PR #470) and the PreToolUse hook covering MCP
        // `apply_migration`, which passes no flag and therefore inherits the safe value.
        // The MCP path is the door used for ROUTINE migrations, so leaving it lenient
        // meant the earlier fix hardened the rare door and left the common one open.
        //
        // Comparison is on NORMALIZED names (basename, `.sql` stripped), not raw strings.
        // Substring matching had been absorbing a real difference — write-apply-proofs.mjs
        // records a bare name while an apply call may carry `<name>.sql` or a repo path —
        // so naive equality would have refused legitimate applies. Normalizing keeps that
        // tolerance and still refuses every alias, because an alias differs in its STEM,
        // which survives normalization.
        const proofName = (data.migration || "").toString();
        const nameMatches = requireExactProofName
          ? normalizeMigName(proofName) === normalizeMigName(migName)
          : (migName.includes(proofName) || proofName.includes(migName) || migName === proofName);
        // Remember a fresh, clean proof that failed ONLY on identity, so the refusal
        // can say "the proof names a DIFFERENT migration" instead of "no proof found".
        // Without this the operator sees a missing-proof message while a proof sits
        // right there, and the natural next move is to re-mint — which will not help.
        if (proofName && !nameMatches) {
          const fnd = (data.findings || "").toString();
          if (fnd === "clean" || fnd === "blockers-fixed") freshCleanProofNames.push(proofName);
        }
        if (proofName && nameMatches) {
          const findings = (data.findings || "").toString();
          if (findings === "clean" || findings === "blockers-fixed") {
            // Exact content binding is mandatory in every mode. A missing hash
            // or any mismatch means the proof does not attest to the SQL being
            // transmitted and cannot authorize this apply.
            if (!data.queryHash || data.queryHash !== currentHash) {
              if (!contentMismatchedProof) contentMismatchedProof = { file: f, dir, data };
              continue;
            }
            validProof = { file: f, dir, data };
            break;
          }
        }
      }
    } catch { /* directory unreadable — try the next one, then fall through to block */ }
  }

  // SUPERSEDED BATCH: an original with no ordinary proof may be authorized by a
  // batch review of the whole run it belongs to, read only on the batch door.
  let batchSol = null;
  const batchReasons = [];
  if (!validProof && !contentMismatchedProof && batchMembers) {
    const own = normalizeMigName(migName);
    for (const dir of proofDirs) {
      let files = [];
      try { files = readdirSync(dir).filter((f) => f.startsWith("superseded-batch-proof-") && f.endsWith(".json")); } catch { continue; }
      for (const f of files) {
        let proof;
        try { proof = JSON.parse(readFileSync(path.join(dir, f), "utf8")); } catch { continue; }
        if (!Array.isArray(proof?.originals) || !proof.originals.includes(own)) continue;
        if (f !== supersededBatchProofFile(proof.manifest?.[0]?.name, proof.manifest?.at?.(-1)?.name)) continue;
        const problem = supersededBatchProblem({ proof, name: own, members: batchMembers, now, maxAgeMs: MAX_AGE_MS });
        if (problem) { batchReasons.push(`${f}: ${problem}`); continue; }
        validProof = { file: f, dir, data: { migration: own, queryHash: currentHash, reviewers: proof.reviewers, findings: "clean" } };
        batchSol = { queryHash: currentHash, verdict: "clean", model: proof.sol.model, reasoning_effort: proof.sol.reasoning_effort, timestamp: proof.timestamp };
        break;
      }
      if (validProof) break;
    }
    if (!validProof && batchReasons.length) {
      return block(
        `MIGRATION SUPERSEDED-BATCH GUARD: "${migName}" has no ordinary apply proof, and no superseded-batch proof ` +
        `covers it in this batch:\n${batchReasons.map((r) => `  - ${r}\n`).join("")}` +
        `Re-run the batch review on the exact run being applied (node scripts/write-apply-proofs.mjs --superseded-batch ` +
        `<first> <last> --original <name> ...) and apply that whole run in one --batch call.`);
    }
  }

  if (!validProof && contentMismatchedProof) {
    const proofHash = String(contentMismatchedProof.data.queryHash || "");
    return block(
      `MIGRATION APPLY GUARD: the reviewer proof for "${migName || "(unnamed)"}" ` +
      `is not content-bound — every apply requires "queryHash" in the proof to be present and ` +
      `exactly match the SHA-256 of the transmitted SQL (expected: ${currentHash || "(no query text)"}; ` +
      `received: ${proofHash || "(missing)"}). Re-confirm the reviewers against the CURRENT SQL, ` +
      `update the proof's queryHash, and retry.`);
  }

  if (validProof) {
    // Every apply carries these requirements — hands-free only until 2026-09-26,
    // when Mason's autonomous-landing rule made them the rule in EVERY session
    // (Codex P1s 2026-07-13 rounds 2-3 designed them for "Mason absent", which is
    // now the normal case):
    //   1. Exact content binding is already mandatory for every apply above;
    //      it is repeated here as defense in depth.
    //   2. The reviewer proof names BOTH required reviewers.
    //   3. A fresh, content-bound Codex gpt-6.2-sol/high proof (a separate reviewer
    //      gate actually ran — Mason's "ran, not queued" rule). Honest-mistake
    //      net: a determined agent could forge it — the residual documented in
    //      docs/manual/KNOWN_ISSUES.md §4b proof self-attestation.
    const proofHash = String(validProof.data.queryHash || "");
    if (!proofHash || !currentHash || proofHash !== currentHash) {
      return block(
        `MIGRATION APPLY GUARD: the reviewer proof for "${migName || "(unnamed)"}" ` +
        `is not content-bound — every apply requires "queryHash" in the proof to be present and ` +
        `exactly match the SHA-256 of the transmitted SQL (expected: ${currentHash || "(no query text)"}). ` +
        `Re-confirm the reviewers against the CURRENT SQL, update the proof's queryHash, and retry.`);
    }
    // The proof must name BOTH required reviewers (Codex P1 2026-07-13 round
    // 5: a minimal hand-written proof with no reviewers array reached allow).
    // Still self-attestable — the residual documented in KNOWN_ISSUES §4b —
    // but it forces the /migration-review flow, which only writes the array
    // after the reviewer subagents actually returned clean.
    const reviewers = Array.isArray(validProof.data.reviewers) ? validProof.data.reviewers.map(String) : [];
    const missing = ["rls-security-reviewer", "migration-drift-reviewer"].filter(r => !reviewers.includes(r));
    if (missing.length) {
      return block(
        `MIGRATION APPLY GUARD: the reviewer proof for "${migName || "(unnamed)"}" ` +
        `does not record the required reviewers (missing: ${missing.join(", ")}). Every apply ` +
        `requires BOTH rls-security-reviewer and migration-drift-reviewer to have actually run clean ` +
        `this session (dispatch them via /migration-review, then write the proof with its "reviewers" ` +
        `array). Never add names for reviewers that did not run.`);
    }
    // The Codex gate is its own content-bound proof file — NOT a field in the
    // reviewer proof, NOT the mtime of a tee'd log (Codex P1 2026-07-13 round
    // 4: a stray codex-review-latest.txt from an unrelated or FAILED run
    // satisfied an mtime check). Required shape at
    // .claude/session-state/codex-review-mig-<safeName>.json:
    //   { "queryHash": <sha256 of the EXACT transmitted SQL>,
    //     "verdict": "clean" | "ship" | "ship-with-followups",
    //     "model": "gpt-6.2-sol",
    //     "reasoning_effort": "high",
    //     "timestamp": <ISO-8601, under 24 hours old> }
    // Write it ONLY after an ACTUAL /codex-review run on this migration this
    // session — a fabricated file violates Mason's codex-gate rule and is the
    // documented self-attestation residual (KNOWN_ISSUES §4b).
    // Searched across the same session-scoped directories as the reviewer proof
    // above, for the same reason. A candidate only WINS by satisfying
    // every criterion the single-directory version demanded — clean verdict,
    // exact queryHash, age inside [0, PROOF_MAX_AGE_MS]; the first parseable file is kept
    // only so the block message below can say which criterion failed.
    // A superseded-batch proof carries its own Sol half (same run); nothing else may stand in for it.
    let codexProof = batchSol;
    for (const dir of batchSol ? [] : proofDirs) {
      let candidate = null;
      try { candidate = JSON.parse(readFileSync(path.join(dir, `codex-review-mig-${safeName}.json`), "utf8")); } catch { continue; }
      if (!candidate) continue;
      if (!codexProof) codexProof = candidate;
      const okVerdict = ["clean", "ship", "ship-with-followups"].includes(String(candidate.verdict || "").toLowerCase());
      const okHash = !!currentHash && String(candidate.queryHash || "") === currentHash;
      const okIdentity = candidate.model === REQUIRED_CODEX_MODEL
        && candidate.reasoning_effort === REQUIRED_CODEX_EFFORT;
      let okFresh = false;
      try {
        const candidateAge = now - new Date(candidate.timestamp).getTime();
        okFresh = candidateAge >= 0 && candidateAge <= MAX_AGE_MS;
      } catch { okFresh = false; }
      if (okVerdict && okHash && okIdentity && okFresh) { codexProof = candidate; break; }
    }
    const cvOk = codexProof && ["clean", "ship", "ship-with-followups"].includes(String(codexProof.verdict || "").toLowerCase());
    const cvHashOk = codexProof && currentHash && String(codexProof.queryHash || "") === currentHash;
    const cvIdentityOk = codexProof
      && codexProof.model === REQUIRED_CODEX_MODEL
      && codexProof.reasoning_effort === REQUIRED_CODEX_EFFORT;
    // Freshness = age inside [0, PROOF_MAX_AGE_MS]; a FUTURE-dated timestamp must not
    // count as fresh (Codex P2 round 5 — clock skew / typo / fabrication).
    let cvFresh = false;
    try {
      const cvAge = now - new Date(codexProof.timestamp).getTime();
      cvFresh = !!codexProof && cvAge >= 0 && cvAge <= MAX_AGE_MS;
    } catch { cvFresh = false; }
    if (!cvOk || !cvHashOk || !cvIdentityOk || !cvFresh) {
      return block(
        `MIGRATION APPLY GUARD: the Sol high-effort gate is not satisfied for ` +
        `"${migName || "(unnamed)"}" (${!codexProof ? "no Codex proof file" : !cvOk ? "verdict is not clean/ship" : !cvHashOk ? "queryHash does not match the transmitted SQL" : !cvIdentityOk ? `proof must record model=${REQUIRED_CODEX_MODEL} and reasoning_effort=${REQUIRED_CODEX_EFFORT}` : "proof timestamp is not within the last 24 hours"}). ` +
        `Every apply requires a fresh, content-bound Codex verdict (Mason's autonomous-landing rule, ` +
        `2026-09-26). Run: node scripts/write-apply-proofs.mjs ${migName || "<migName>"} — it runs the ` +
        `trusted Codex CLI itself and mints the content-bound proof ONLY on a CLEAN machine verdict. ` +
        `Do NOT hand-write the proof JSON (review-proof-guard blocks any command naming it, by design). ` +
        `A BLOCKERS verdict or a failed Codex run does NOT qualify — fix the findings or PARK the ` +
        `migration for Mason. Never self-certify.`);
    }
    // LAST: the pull request carrying this migration must itself be ready to merge
    // (checks green, no CHANGES_REQUESTED, exact-SHA Sol proof) —
    // "under the same conditions" as an agent merge (Sol HIGH, 2026-09-26). Run
    // after every local check so a refusal here always means "everything else
    // passed", and fail closed on anything unexpected.
    let landing;
    try {
      landing = (landingGate || evaluateLandingGate)({
        checkoutDir: hookCwd, migName, queryHash: currentHash, now, listWorktrees, deadlineMs: landingDeadlineMs,
        sessionId: ownerSessionId,
      });
    } catch (error) {
      landing = { ok: false, reason: `MIGRATION LANDING GATE: the check itself failed (${error?.message || error}); fail closed.` };
    }
    if (!landing || landing.ok !== true) {
      return block(landing?.reason || "MIGRATION LANDING GATE: the pull-request landing check did not pass (fail closed).");
    }
    // Carried on the allow verdict so the apply says CodeRabbit was SKIPPED on
    // Mason's waiver, never that its review is clean (Codex App P2 on #1035).
    const skipped = {
      ...(landing.coderabbitSkippedBy ? { coderabbitSkippedBy: landing.coderabbitSkippedBy } : {}),
      // A batch requires every member to have passed on the same pull request and head.
      ...(batchMembers ? { landingPullRequest: landing.pullRequest ?? null, landingHead: landing.head ?? null } : {}),
    };
    // LAST OF ALL, for a parked migration: Mason's `I approve` reply, bound
    // to this exact SQL and to the PR and head the landing gate just confirmed.
    if (ownerApprovalCandidates) {
      // The reply hook and the code that checks the approval are read from this
      // checkout: they must be the bytes reviewed at the head the landing gate
      // just confirmed, or a local edit could stand in for Mason's reply.
      try { (ownerTrustCheck || assertOwnerTrustFilesReviewed)({ head: landing.head }); }
      catch (error) {
        return block(`OWNER APPROVAL GUARD: ${error?.message || error}. Refusing "${migName}" (fail closed).`);
      }
      const expect = {
        project: CRX_PRODUCTION_REF,
        migration: migName,
        queryHash: currentHash,
        pullRequest: landing.pullRequest,
        prHead: landing.head,
        categories: parked,
        sessionId: ownerSessionId,
      };
      let usedNonces;
      try { usedNonces = readUsedNonces(ownerApprovalDirs); }
      catch (error) {
        return block(`OWNER APPROVAL GUARD: could not read which approvals were already used (${error?.message || error}). Refusing "${migName}" (fail closed).`);
      }
      const reasons = [];
      for (const candidate of ownerApprovalCandidates) {
        let verdict;
        try {
          verdict = verifyOwnerApproval({ approval: candidate.approval, expect, appliedNames, usedNonces, now });
        } catch (error) {
          verdict = { ok: false, reason: `the check itself failed (${error?.message || error})` };
        }
        if (verdict.ok) {
          return {
            decision: "allow",
            ...skipped,
            ownerApproval: {
              file: candidate.file,
              dir: candidate.dir,
              payload: candidate.approval.payload,
              expiresAt: verdict.expiresAt,
            },
          };
        }
        reasons.push(`${candidate.file}: ${verdict.reason}`);
      }
      return block(
        `OWNER APPROVAL GUARD: "${migName}" needs Mason's approval of this exact file, pull request and ` +
        `head (his \`I approve\` reply), and none found is valid:\n${reasons.map((r) => `  - ${r}\n`).join("")}` +
        `Ask Mason again: run \`node scripts/owner-approve-migration.mjs supabase/migrations/${migName}.sql\` for a fresh request. ` +
        `Do NOT edit or copy an approval file; only his own reply counts.`);
    }
    return { ...allow(), ...skipped };
  }

  // No valid proof — block with explicit instructions.
  return block(
    `MIGRATION APPLY GUARD: Cannot apply migration "${migName || "(unnamed)"}" without subagent review proof.\n\n` +
    (freshCleanProofNames.length
      ? `Fresh, clean proof(s) ARE present, but none of them names this migration:\n` +
        freshCleanProofNames.slice(0, 6).map((n) => `  proof names: "${n}"\n`).join("") +
        (freshCleanProofNames.length > 6 ? `  … and ${freshCleanProofNames.length - 6} more\n` : "") +
        `  you applied: "${migName}"\n` +
        `A proof binds to exactly ONE migration, so a proof for another one cannot authorise\n` +
        `this apply — which is normal and expected while applying a BATCH. If one of the names\n` +
        `above should be identical to yours, the file being applied is not the file that was\n` +
        `reviewed: check the filename. Re-minting will NOT help until the names agree.\n\n`
      : "") +
    `REQUIRED STEPS before retrying this call:\n` +
    `  1. Dispatch in PARALLEL (single message with two Agent tool calls):\n` +
    `       Agent: rls-security-reviewer    (scope: this migration)\n` +
    `       Agent: migration-drift-reviewer (scope: this migration)\n` +
    `  2. If either returns BLOCKER findings, FIX them and re-dispatch until clean.\n` +
    `  3. Once both return clean (or "blockers-fixed"), stamp the proof with the wrapper\n` +
    `     (it computes the content hash itself — do not hand-write the JSON):\n` +
    `       node scripts/write-apply-proofs.mjs ${migName || "<migName>"}\n` +
    `     (The wrapper ALWAYS runs a real Codex review of the file and mints nothing\n` +
    `      without a CLEAN machine verdict — a BLOCKERS or failed run means fix or park.)\n` +
    `  4. AUTHORIZATION — Mason's autonomous-landing rule (2026-09-26): a NON-destructive\n` +
    `     migration whose final Sol and CodeRabbit reviews are clean applies with no per-\n` +
    `     migration ask once every proof here passes. DESTRUCTIVE migrations stay Mason's.\n` +
    `  5. Retry the apply_migration call.\n\n` +
    `The proof file expires after 24 hours; live state is re-checked at apply time.\n` +
    `The "queryHash" above is the SHA-256 of the exact SQL being applied; it binds this proof to\n` +
    `this content. If the migration is edited after review, the hash changes and this guard blocks\n` +
    `again — re-confirm the reviewers, then update queryHash to the new value printed here.\n` +
    `This guard exists because of the B7/B8/B9 incidents (2026-05-26) where migrations were\n` +
    `applied without the parallel-session reviewers catching anon-EXECUTE-able SECDEF DML.`
  );
}
