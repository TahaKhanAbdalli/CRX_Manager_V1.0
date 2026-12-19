#!/usr/bin/env node
// The ONLY sanctioned producer of migration-apply-guard proof files. Pass the
// migration NAMES (without .sql) as args. For EACH migration it executes EVERY
// required reviewer's charter (.claude/agents/<reviewer>.md) as its own real,
// read-only run of the trusted Codex CLI (same trusted-binary resolution +
// terminal machine-token verdict as scripts/write-codex-push-proof.mjs) and —
// ONLY when ALL charters return CLEAN with the file content unchanged — mints
// BOTH proofs the guard checks: migration-review-<name>.json (reviewer half,
// every listed reviewer = a run that genuinely happened) and
// codex-review-mig-<name>.json (separate Sol/high half). Written with Node (clean
// UTF-8, no BOM — a BOM blocks the guard hook's JSON parse).
//
// queryHash is computed from the on-disk migration file (CRLF→LF normalized) —
// hands-free applies REQUIRE it to match the transmitted SQL exactly (Codex P1
// 2026-07-13); if your apply call sends different bytes (e.g. trailing newline
// stripped), the guard prints the expected hash to paste in.
//
// There is deliberately NO way to stamp a proof without the Codex run:
//   --codex-verdict <v> was REMOVED 2026-07-16 (scaffolding design review):
//   a caller-supplied verdict let one command mint the Sol/high gate
//   without any separate Sol/high reviewer process running.
//   Unconditional reviewer-proof stamping was REMOVED the same day (Codex
//   round-3 review of PR #142): a "clean, both reviewers ran" JSON written on
//   the caller's say-so is assertion, not evidence. The subagent reviewers
//   still run per /migration-review (their findings drive the fix loop); the
//   machine verdict here is what makes the stamped proof evidence.
import { writeFileSync, mkdirSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  CODEX_REVIEW_EFFORT,
  CODEX_REVIEW_MODEL,
  CODEX_REVIEW_PERMISSION_PROFILE,
  codexExecutable,
  codexReviewDenyReadPaths,
  codexReviewerEnvironment,
  codexReviewPermissionConfig,
  codexReviewProofVerdict,
  cleanReportRefusal,
  runCodexWithSandboxFallback,
  safeReviewCaptureText,
} from './write-codex-push-proof.mjs';
import {
  REVIEW_TIMEOUT_MS,
  clearApplyProofs,
  createReviewerPacket,
  buildReviewerCodexArgs,
  buildReviewerCharterPrompt,
  carryRestampedApplyProofs,
  normalizeMigrationSql,
  parseSupersededBatchArgs,
  safeProofName,
  snapshotMigrationSql,
  supersededBatchMembers,
} from './write-apply-proofs-lib.mjs';
import {
  checkLiveMigrationOrdering,
  checkMigrationOrdering,
  ledgerRowsToNames,
} from '../.claude/hooks/migration-ordering-lib.mjs';
import {
  CRX_PRODUCTION_REF,
  SUPERSEDED_BATCH_FORMAT,
  supersededBatchHash,
  supersededBatchProofFile,
} from '../.claude/hooks/migration-apply-lib.mjs';
import { readCredentialToken } from './lib/supabase-credential.mjs';
import { withRestampHint } from './lib/migration-restamp-hint.mjs';
import { PRE_STAGING_FORMAT, preStagingProofFile } from './lib/pre-staging-review.mjs';

const rawArgs = process.argv.slice(2);

// `--restamp-from <old-name> <new-name>`: carry both proofs to a migration that
// only got a new timestamp, SQL byte-identical (Mason, 2026-11-04). No Codex run;
// Mason's owner approval is never carried.
if (rawArgs[0] === '--restamp-from') {
  if (rawArgs.length !== 3) {
    console.error('usage: node scripts/write-apply-proofs.mjs --restamp-from <old-name> <new-name>');
    process.exit(1);
  }
  const [, fromName, toName] = rawArgs;
  const result = carryRestampedApplyProofs({
    stateDir: path.join(process.cwd(), '.claude', 'session-state'),
    migrationsDir: path.join(process.cwd(), 'supabase', 'migrations'),
    fromName,
    toName,
    model: CODEX_REVIEW_MODEL,
    effort: CODEX_REVIEW_EFFORT,
  });
  if (result.problem) {
    console.error(`Restamp carry refused: ${result.problem}. NO proofs written for "${toName}" — run the full review: node scripts/write-apply-proofs.mjs ${toName}`);
    process.exit(1);
  }
  console.log(`wrote ${result.reviewerFile}\nwrote ${result.codexFile}\n(carried from ${fromName}; the original review's 24-hour clock still applies)`);
  process.exit(0);
}

if (rawArgs.includes('--codex-verdict')) {
  console.error(
    '--codex-verdict was removed (2026-07-16): a CLI-supplied verdict let a session\n' +
    'mint the Sol/high gate without Codex actually running. Just pass the\n' +
    'migration name(s) — the wrapper now always runs the trusted Codex CLI itself\n' +
    'and only mints on a CLEAN machine verdict.'
  );
  process.exit(2);
}

// The Codex run is NOT optional (Codex round-3 review of the 2026-07-16 wave 1
// PR): a wrapper that stamps a "clean, both reviewers ran" proof purely on the
// caller's say-so is a self-certification path, however honest the caller. Every
// proof this wrapper mints — the reviewer half AND the Codex half — is therefore
// backed by a real, machine-verdict Codex review of the exact file content. The
// subagent reviewers still run per /migration-review (their findings drive the
// fix loop); this machine verdict is what makes the stamped JSON evidence rather
// than assertion. `--codex` is accepted as a no-op for backward compatibility.
// `--superseded-batch <first> <last> --original <name> [--original <name> ...]`
// (ship.md › Release-day applies): a migration already on staging that fails its
// live review cannot be edited, so a newer fix-forward repairs it. This reviews
// EVERY migration file stamped from <first> to <last>, as one ordered sequence run
// in one transaction, and writes ONE superseded-batch proof bound to that exact
// manifest. The apply gate reads it only on `apply-migration-file.mjs --batch`,
// only for the named originals, and only when the batch holds that whole run with
// those bytes. Every non-original member still needs its own ordinary run.
let batchRun = null;
if (rawArgs[0] === '--superseded-batch') {
  const parsed = parseSupersededBatchArgs(rawArgs.slice(1));
  if (parsed.problem) {
    console.error(`--superseded-batch refused: ${parsed.problem}. No proof written.\nusage: node scripts/write-apply-proofs.mjs --superseded-batch <first> <last> --original <name> [--original <name> ...]`);
    process.exit(1);
  }
  const migrationsDir = path.join(process.cwd(), 'supabase', 'migrations');
  const run = supersededBatchMembers({ migrationsDir, ...parsed });
  if (run.problem) {
    console.error(`--superseded-batch refused: ${run.problem}. No proof written.`);
    process.exit(1);
  }
  batchRun = { ...parsed, members: run.members };
}

// `--pre-staging <name> ...` (ship.md Step 5a): the same two reviewers on the same packet, run on a
// feature PR's migration BEFORE it merges into staging. REVIEW ONLY: it skips the live-ordering check
// (the stamp may still change at merge), never touches or clears a real apply proof, and writes only
// pre-staging-review-<name>.json, which the apply gate never reads.
const preStaging = rawArgs[0] === '--pre-staging';
const names = batchRun ? [batchRun.first] : rawArgs.filter((a) => a !== '--codex' && a !== '--pre-staging');
if (names.length === 0) {
  console.error('usage: node scripts/write-apply-proofs.mjs [--pre-staging] <migName> [<migName> ...]   (runs a trusted Codex review per migration)');
  process.exit(1);
}

const stateDir = path.join(process.cwd(), '.claude', 'session-state');
mkdirSync(stateDir, { recursive: true });

// Each required reviewer's CHARTER (its .claude/agents/*.md instruction file) is
// executed as its own read-only Codex run with a terminal machine token, so the
// reviewers the proof records are reviews that genuinely ran — not an assertion
// (Codex round-4 review of PR #142: a proof naming reviewers that never ran let
// a hands-free apply pass the two-reviewer requirement on say-so).
const REQUIRED_REVIEWERS = ['rls-security-reviewer', 'migration-drift-reviewer'];

function hashFile(file) {
  const sql = normalizeMigrationSql(readFileSync(file, 'utf8'));
  return createHash('sha256').update(sql).digest('hex');
}

let exitCode = 0;

// ORDERING PRE-CHECK (2026-11-06, PR #1586): the apply gate refuses a stamp older
// than one already live, so refuse it here before spending reviewer runs on it.
// Same rule and replay marker as the apply gate; that gate stays the authority.
// Token as in apply-migration-file.mjs: an explicit empty value means none.
let ledgerToken = process.env.SUPABASE_ACCESS_TOKEN;
if (ledgerToken === undefined && process.platform === 'win32') {
  try { ledgerToken = readCredentialToken(); } catch { ledgerToken = ''; }
}
async function orderingRefusal(name, sql) {
  if (ledgerToken) {
    const live = await checkLiveMigrationOrdering({
      fetchImpl: fetch, projectId: CRX_PRODUCTION_REF, token: ledgerToken, name, sql,
    });
    return live.ok ? null : live.reason;
  }
  // No token: judge this checkout's snapshot if it has one; otherwise only the apply gate checks.
  const snapPath = path.join(stateDir, 'applied-migrations.json');
  let appliedNames = [];
  try {
    const parsed = JSON.parse(readFileSync(snapPath, 'utf8'));
    appliedNames = ledgerRowsToNames(Array.isArray(parsed) ? parsed : parsed?.applied);
  } catch { /* missing or unreadable snapshot: no evidence either way */ }
  if (!appliedNames.length) {
    console.log(`Ordering not pre-checked for ${name}: no token and no applied-migration snapshot. The apply gate still checks it.`);
    return null;
  }
  const verdict = checkMigrationOrdering({ name, sql, appliedNames });
  return verdict.ok ? null : verdict.reason;
}

function runCodexCharter(codexBin, reviewerName, migRelPath, migrationSql, queryHash, safe, reviewRoot) {
  const charterFile = path.join(process.cwd(), '.claude', 'agents', `${reviewerName}.md`);
  if (!existsSync(charterFile)) {
    return { verdict: null, error: `reviewer charter ${charterFile} not found` };
  }
  const prompt = buildReviewerCharterPrompt(
    reviewerName,
    readFileSync(charterFile, 'utf8'),
    migRelPath,
    migrationSql,
    queryHash,
    batchRun,
  );
  console.log(`Running trusted Codex as "${reviewerName}" on ${batchRun ? `the superseded run ${batchRun.first} … ${batchRun.last} (${batchRun.members.length} files)` : migRelPath} (this can take a few minutes)...`);
  // `--disable hooks`: the repo's own Stop hook (stop-wrap.mjs) blocks whenever the
  // working tree has unacknowledged dirty files, which a READ-ONLY reviewer child can
  // never resolve. When it blocks, Codex is forced to keep talking past its verdict —
  // and codexReviewProofVerdict() rightly rejects a run with prose after the token, so
  // a genuinely CLEAN review mints nothing. Observed 2026-07-27: both charters returned
  // BLOCKERS: 0 / HIGH: 0 / MED: 0 and were discarded, twice, because a SIBLING session
  // kept editing this shared checkout mid-review (any ack goes stale within minutes).
  // Same root cause and same fix as the 2026-07-20 headless-`claude -p` incident, which
  // added `--settings '{"disableAllHooks":true}'` to scripts/run-claude-review.mjs.
  // This does NOT weaken the gate: the child is still confined to a sanitized,
  // read-only packet with network denied, and the
  // single-token / terminal-token / hash-binding / 30-min-expiry rules all still apply.
  const args = buildReviewerCodexArgs({
    model: CODEX_REVIEW_MODEL,
    effort: CODEX_REVIEW_EFFORT,
    cwd: reviewRoot,
    permissionProfile: CODEX_REVIEW_PERMISSION_PROFILE,
    permissionConfig: codexReviewPermissionConfig(codexReviewDenyReadPaths({ sourceRoot: process.cwd() })),
  });
  // Same one-retry sandbox-startup fallback as the push-proof wrapper (shared
  // helper): only a run whose sandbox never started is retried, once, on the
  // fixed npm-installed Codex; any other outcome is final.
  const { result, codexBin: ranBin, fallbackUsed } = runCodexWithSandboxFallback({
    primaryBin: codexBin,
    args,
    spawnOptions: {
      cwd: reviewRoot,
      // Same scrubbed environment as the push reviewer: model-issued commands must
      // not inherit API keys or tokens from the operator's shell.
      env: codexReviewerEnvironment(process.env, reviewRoot),
      encoding: 'utf8',
      // Codex CLI 0.145+ reads the complete prompt from stdin when the final
      // argument is `-`. This avoids Windows' argv size limit for large SQL while
      // preserving shell:false and a deterministic EOF.
      stdio: ['pipe', 'pipe', 'pipe'],
      input: `${prompt}\n`,
      shell: false,
      timeout: REVIEW_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    },
    usage: { role: reviewerName, target: `${migRelPath} sha256=${queryHash}` },
  });
  const capturePath = path.join(stateDir, `codex-review-mig-${safe}-${reviewerName}-capture.txt`);
  writeFileSync(capturePath, `binary=${ranBin}${fallbackUsed ? ` (sandbox-startup fallback; primary ${codexBin} failed to start)` : ''}\nexit=${result.status}\n\nSTDOUT\n${safeReviewCaptureText(result.stdout, 'STDOUT')}\n\nSTDERR\n${safeReviewCaptureText(result.stderr, 'STDERR')}\n`, 'utf8');
  console.log(`  → captured to ${capturePath}`);
  return {
    verdict: codexReviewProofVerdict({ status: result.status, stdout: result.stdout }),
    refusal: cleanReportRefusal({ status: result.status, stdout: result.stdout }),
    error: null,
  };
}

for (const name of names) {
  const safe = safeProofName(name);
  const reviewOnlyFile = preStagingProofFile(stateDir, safe);
  const { reviewerFile, codexFile } = preStaging ? { reviewerFile: null, codexFile: null } : clearApplyProofs(stateDir, safe);
  if (preStaging) rmSync(reviewOnlyFile, { force: true });
  const batchProofFile = batchRun && path.join(stateDir, supersededBatchProofFile(batchRun.first, batchRun.last));
  if (batchProofFile) rmSync(batchProofFile, { force: true });
  // A failed re-review must never leave an older still-fresh proof usable.
  // Clear both proof halves before any fallible lookup, packet build, or child run.
  const migFile = path.join(process.cwd(), 'supabase', 'migrations', `${name}.sql`);
  if (!existsSync(migFile)) {
    console.error(`ERROR: ${migFile} not found — nothing can be reviewed, so NO proof is minted for "${name}".`);
    exitCode = 1;
    continue;
  }
  // One read supplies BOTH the attached review bytes and their hash. The final
  // disk hash below remains the TOCTOU check for edits during the review.
  const { migrationSql, queryHash } = snapshotMigrationSql(migFile);
  // A re-review that fails must not leave an older clean review of the same bytes (kept under a pre-restamp name) visible.
  if (preStaging) {
    for (const f of readdirSync(stateDir).filter((n) => /^pre-staging-review-.*\.json$/.test(n))) {
      try { if (JSON.parse(readFileSync(path.join(stateDir, f), 'utf8')).queryHash === queryHash) rmSync(path.join(stateDir, f), { force: true }); } catch { /* unreadable: ignored */ }
    }
  }

  const outOfOrder = preStaging ? null : await orderingRefusal(name, migrationSql);
  if (outOfOrder) {
    console.error(`${withRestampHint(outOfOrder)}\n\nNO reviewer ran and NO proofs were minted for "${name}".`);
    exitCode = 1;
    continue;
  }

  let codexBin;
  try {
    codexBin = codexExecutable();
  } catch (error) {
    console.error(String(error.message || error));
    console.error('No proof minted — PARK the migration for Mason rather than self-certifying.');
    exitCode = 2;
    continue;
  }
  const migRelPath = path.posix.join('supabase', 'migrations', `${name}.sql`);

  // Run EVERY required reviewer against a sanitized snapshot packet. The child
  // can read the migration corpus and drift evidence, but never the real
  // worktree (including untracked files or accidental local secrets).
  let allClean = true;
  let reviewRoot;
  try {
    reviewRoot = createReviewerPacket({
      sourceRoot: process.cwd(),
      migRelPath,
      migrationSql,
      queryHash,
      // Every member of a superseded run is reviewed from its one snapshot.
      extraSnapshots: batchRun ? batchRun.members.map((m) => ({ relPath: m.relPath, sql: m.sql })) : [],
    });
    for (const reviewerName of REQUIRED_REVIEWERS) {
      const { verdict, refusal, error } = runCodexCharter(
        codexBin,
        reviewerName,
        migRelPath,
        migrationSql,
        queryHash,
        safe,
        reviewRoot,
      );
      if (error) {
        console.error(`ERROR: ${error} — NO proofs minted for "${name}".`);
        allClean = false;
        break;
      }
      if (verdict !== 'clean') {
        console.error(`"${reviewerName}" did NOT return a valid CLEAN report for ${name} — NO proofs minted. Fix the findings in its capture, or PARK the migration for Mason. Never self-certify.${refusal}`);
        allClean = false;
        break;
      }
    }
  } catch (error) {
    console.error(`Could not build or run the sanitized migration-review packet: ${error.message}`);
    allClean = false;
  } finally {
    if (reviewRoot) rmSync(reviewRoot, { recursive: true, force: true });
  }
  if (!allClean) { exitCode = 1; continue; }

  const hashAfter = existsSync(migFile) ? hashFile(migFile) : null;
  if (hashAfter !== queryHash) {
    console.error(`${name}.sql changed while the reviews were running — the verdicts no longer describe this content. NO proofs minted; re-run on the final file.`);
    exitCode = 1;
    continue;
  }
  if (batchRun) {
    // The run on disk must still be exactly what was reviewed: same files, same bytes.
    const again = supersededBatchMembers({ migrationsDir: path.join(process.cwd(), 'supabase', 'migrations'), ...batchRun });
    const same = !again.problem && again.members.length === batchRun.members.length
      && again.members.every((m, k) => m.name === batchRun.members[k].name && m.sha256 === batchRun.members[k].sha256);
    if (!same || batchRun.members[0].sha256 !== queryHash) {
      console.error(`The run ${batchRun.first} … ${batchRun.last} changed on disk while the reviews were running. NO proof minted; re-run.`);
      exitCode = 1;
      continue;
    }
    const manifest = batchRun.members.map(({ name: n, sha256 }) => ({ name: n, sha256 }));
    writeFileSync(batchProofFile, JSON.stringify({
      format: SUPERSEDED_BATCH_FORMAT,
      manifest,
      originals: batchRun.originals,
      manifestHash: supersededBatchHash({ manifest, originals: batchRun.originals }),
      reviewers: REQUIRED_REVIEWERS,
      reviewerEvidence: 'each reviewer charter executed on the whole ordered run by the trusted Codex CLI with a terminal machine verdict; see codex-review-mig-*-capture.txt',
      findings: 'clean',
      sol: { verdict: 'clean', model: CODEX_REVIEW_MODEL, reasoning_effort: CODEX_REVIEW_EFFORT },
      timestamp: new Date().toISOString(),
    }, null, 2), { encoding: 'utf8' });
    console.log(`wrote ${batchProofFile}\nIt covers the originals ${batchRun.originals.join(', ')} ONLY inside one --batch apply holding this whole run. Every other member still needs its own: node scripts/write-apply-proofs.mjs <name>`);
    continue;
  }

  const ts = new Date().toISOString();
  if (preStaging) {
    writeFileSync(reviewOnlyFile, JSON.stringify({
      format: PRE_STAGING_FORMAT, migration: name, queryHash, verdict: 'clean',
      reviewers: REQUIRED_REVIEWERS, model: CODEX_REVIEW_MODEL, reasoning_effort: CODEX_REVIEW_EFFORT, timestamp: ts,
    }, null, 2), { encoding: 'utf8' });
    console.log(`wrote ${reviewOnlyFile}\nREVIEW ONLY: both reviewers returned CLEAN. This is not an apply proof; the live apply still needs its own run (ship.md Step 5).`);
    continue;
  }
  // Reviewer half — every name listed corresponds to a charter run that actually
  // executed above and returned CLEAN (captures alongside in session-state).
  writeFileSync(reviewerFile, JSON.stringify({
    migration: name,
    timestamp: ts,
    reviewers: REQUIRED_REVIEWERS,
    reviewerEvidence: 'each reviewer charter executed by the trusted Codex CLI with a terminal machine verdict; see codex-review-mig-*-capture.txt',
    findings: 'clean',
    queryHash,
  }, null, 2), { encoding: 'utf8' });
  console.log(`wrote ${reviewerFile}`);
  writeFileSync(
    codexFile,
    JSON.stringify({
      queryHash,
      verdict: 'clean',
      model: CODEX_REVIEW_MODEL,
      reasoning_effort: CODEX_REVIEW_EFFORT,
      timestamp: ts,
    }, null, 2),
    { encoding: 'utf8' },
  );
  console.log(`wrote ${codexFile} (all reviewer charters returned CLEAN machine verdicts from ${CODEX_REVIEW_MODEL}/${CODEX_REVIEW_EFFORT})`);
}

process.exit(exitCode);
