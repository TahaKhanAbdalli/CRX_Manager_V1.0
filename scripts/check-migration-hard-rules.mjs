#!/usr/bin/env node
// Deterministic CI check for two CRX Hard Rules (AGENTS.md) that until now were
// enforced only by an AI reviewer (CodeRabbit) and by local Claude hooks that
// fire only when Claude is the writer:
//
//   1. "Add database changes only as new files under supabase/migrations/;
//      never edit an applied migration."
//   2. "New tables must enable Row Level Security (RLS) and include policies
//      in the same migration."
//
// WHAT COUNTS AS APPLIED
//   CI has no database access, so "applied" is approximated as: the migration
//   already exists at the comparison base (the merge-base of the PR base and
//   head) AND its 14-digit version is not newer than the applied-migration
//   high-water mark recorded in the BASE tree's .claude/schema-registry.json.
//   A migration newer than that high-water mark is in the pending band — it
//   has landed on main but nothing newer has been applied — and may still be
//   revised. The registry is read from the BASE tree on purpose: a PR cannot
//   widen the band by editing the registry in the same change. If the registry
//   cannot be read or parsed, every base migration is treated as applied
//   (fail closed).
//
//   The boundary must be read in FILENAME space, because that is what this
//   check compares. `_meta.migrations_high_water` is the max ledger APPLY-TIME
//   `version`, which Supabase assigns at apply and which bears no relation to
//   the authored filename stamp: on 2026-09-05 the applied
//   20260904180000_invoice_season_follows_invoice_date carried version
//   20260904152221, so a high-water of 20260904152221 left that very file — and
//   20260904160000_invoice_date_fallbacks_chicago — reading as "newer than
//   applied", still revisable, still editable (Codex P1, PR #601). Using the
//   apply-time number here silently under-protects every migration authored
//   after the newest apply's server timestamp.
//
//   So the boundary is the MAX AUTHORED STAMP among applied ledger names — the
//   14-digit prefix of each `applied_migration_names` entry — and the
//   apply-time high-water is only the fallback for a registry whose names carry
//   no stamps at all. This is the same rule .claude/hooks/migration-ordering-lib.mjs
//   and session-staleness.mjs already apply, for the same reason.
//
//   MEMBERSHIP in applied_migration_names is still NOT used: measured on
//   2026-09-03 it matched only 252 of 900 files on disk by name, so asking
//   "is this file in the list" proves nothing either way. Taking a MAXIMUM over
//   the stamps needs no per-file match and is unaffected by that mismatch.
//
// RESTAMPS OF A MIGRATION THAT NEVER REACHED MAIN (2026-11-16, #1868)
//   On staging a migration can sit below the high-water above without being live: it waits on staging
//   while main (and live) moves past its stamp. Mason's restamp (ship.md, 2026-11-04) then moves it to a
//   newer stamp with byte-identical SQL. That deletion is not an edit of an applied migration when the old
//   file never appears in origin/main's history (main is what live runs; the staging job renames its ledger
//   row, #1837). A shallow clone, or a git error while checking main, counts as "on main".
//   Only an exact pair counts: one deleted and one added file, the same git blob, the same name after the
//   stamp, a newer stamp, and several pairs in the same order. Without a readable origin/main nothing is
//   exempt (fail closed). Each exemption is printed.
//
// WHAT COUNTS AS A NEW TABLE
//   Every CREATE TABLE in an ADDED migration file or a revised pending
//   migration that still exists at HEAD, except TEMP/TEMPORARY tables. Pending
//   deletions have no HEAD source to inspect and remain a loud warning. Comments
//   are stripped before matching. The table must appear in an `ALTER TABLE
//   <name> ... ENABLE ROW LEVEL SECURITY` and in at least one `CREATE POLICY ...
//   ON <name>` in the SAME file. Names are compared lowercase, unquoted,
//   schema-qualified (unqualified names mean `public`). The one documented
//   exemption is the marker the retired local rls-on-new-tables hook
//   honored: a `-- rls-check: exempt` comment in the file (used once in 900
//   migrations, for a SECURITY DEFINER only counter table). An exempt file is
//   reported loudly, never silently.
//
// USAGE
//   node scripts/check-migration-hard-rules.mjs --base <sha|ref> --head <sha|ref> [--repo-root <dir>]
//       (ref names such as HEAD or origin/main are resolved with git rev-parse)
//   node scripts/check-migration-hard-rules.mjs --audit-all [--repo-root <dir>]
//       (scans every migration on disk for the RLS rule; informational)
//
// EXIT CODES
//   0 = clean (or base is the all-zero SHA of a brand-new branch push),
//   1 = violation, 2 = the check itself could not run (including any --base or
//   --head that does not resolve to a commit; never a silent pass)

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIGRATIONS_DIR = 'supabase/migrations';
export const REGISTRY_PATH = '.claude/schema-registry.json';
const ZERO_SHA = '0000000000000000000000000000000000000000';

// ---------------------------------------------------------------------------
// SQL analysis (pure)
// ---------------------------------------------------------------------------

export function stripSqlComments(sql) {
  return String(sql)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ');
}

export function normalizeRelationName(raw) {
  const parts = String(raw)
    .split('.')
    .map((part) => part.replace(/"/g, '').trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return '';
  if (parts.length === 1) return `public.${parts[0]}`;
  return parts.slice(-2).join('.');
}

// The local hook's marker test with a word boundary added: the hook's
// `/rls-check:\s*exempt/` also matches "exemption requested", which the DENY
// canary in the test file caught. The marker lives in a comment, so it is
// checked on the raw text before comments are stripped.
export const RLS_EXEMPT_MARKER_RE = /--\s*rls-check:\s*exempt\b/i;

const IDENT = String.raw`[A-Za-z0-9_".]+`;
const CREATE_TABLE_RE = new RegExp(
  String.raw`\bcreate\s+(?:(?:global|local)\s+)?(?:(temp|temporary|unlogged)\s+)?table\s+(?:if\s+not\s+exists\s+)?(${IDENT})`,
  'gi',
);
const ENABLE_RLS_RE = new RegExp(
  String.raw`\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(${IDENT})([^;]*?)\benable\s+row\s+level\s+security\b`,
  'gi',
);
const CREATE_POLICY_RE = new RegExp(
  String.raw`\bcreate\s+policy\s+(?:"[^"]*"|\S+)\s+on\s+(?:only\s+)?(${IDENT})`,
  'gi',
);

/**
 * Returns { tables: [...], violations: [...], exempt: boolean } for one
 * migration's SQL text. A violation is a table created without RLS enabled or
 * without any policy in the same file. When the file carries the documented
 * `-- rls-check: exempt` marker, violations are still computed but returned
 * under `exemptViolations` so the caller can report them without failing.
 */
export function analyzeMigrationSql(sql) {
  const exempt = RLS_EXEMPT_MARKER_RE.test(String(sql));
  const text = stripSqlComments(sql);
  const created = new Map();
  for (const match of text.matchAll(CREATE_TABLE_RE)) {
    const modifier = (match[1] || '').toLowerCase();
    if (modifier === 'temp' || modifier === 'temporary') continue;
    const name = normalizeRelationName(match[2]);
    if (name) created.set(name, match[2]);
  }
  const rlsEnabled = new Set();
  for (const match of text.matchAll(ENABLE_RLS_RE)) {
    rlsEnabled.add(normalizeRelationName(match[1]));
  }
  const policyOn = new Set();
  for (const match of text.matchAll(CREATE_POLICY_RE)) {
    policyOn.add(normalizeRelationName(match[1]));
  }
  const violations = [];
  for (const [name, spelled] of created) {
    const missing = [];
    if (!rlsEnabled.has(name)) missing.push('ALTER TABLE ... ENABLE ROW LEVEL SECURITY');
    if (!policyOn.has(name)) missing.push('CREATE POLICY ... ON <table>');
    if (missing.length > 0) violations.push({ table: name, spelled, missing });
  }
  if (exempt) {
    return { tables: [...created.keys()], violations: [], exemptViolations: violations, exempt: true };
  }
  return { tables: [...created.keys()], violations, exemptViolations: [], exempt: false };
}

// WARNING only (never a failure, R11 2026-12-06): statement_timestamp() compared with transaction_timestamp()
// is the "am I inside one transaction" test that passes when SQL is piped statement by statement but fails
// on the real single-transaction apply (the #3150 bug). Both calls inside ONE SQL or PL/pgSQL statement, in
// either order, is the heuristic (#3235; it was a 300-character window). A quote-aware token pass drops
// comments and blanks literal values (single, E'...', dollar-quoted, quoted identifiers) so their text and
// semicolons never count, except the exact quoted names "statement_timestamp" and "transaction_timestamp";
// a quoted body right after AS or DO [LANGUAGE x] is executable, so it is unwrapped (E'...' \n \r \t \f become
// whitespace) and run through the same pass, and its own semicolons split its PL/pgSQL statements.
// shortcut: a token pass, not a parser; dynamic SQL inside EXECUTE '...' is treated as data, and AS/DO is the
// only signal for an executable body; hex, octal and Unicode escapes (E'\x..', U&'\XXXX', U&"...") are not
// decoded, only plain whitespace (no comments) between newline-continued strings joins them, and a compound
// PL/pgSQL statement (IF ... END IF) is split at its inner semicolons. Upgrade if a missed or false warning
// ever matters.
// PostgreSQL identifier characters after the first: letters, digits, _, $ and every non-ASCII character.
const IDENT_CHAR = String.raw`[\w$\u0080-￿]`;
const IDENT_CHAR_RE = new RegExp(IDENT_CHAR);
const NOT_AFTER_IDENT = `(?<!${IDENT_CHAR})`;
const STATEMENT_TS_RE = new RegExp(String.raw`${NOT_AFTER_IDENT}statement_timestamp\s*\(\s*\)`, 'i');
const TRANSACTION_TS_RE = new RegExp(String.raw`${NOT_AFTER_IDENT}transaction_timestamp\s*\(\s*\)`, 'i');
const EXECUTABLE_BODY_HEAD_RE = new RegExp(
  String.raw`${NOT_AFTER_IDENT}(?:AS|DO(?:\s+LANGUAGE\s+(?:${IDENT_CHAR}+|''|""))?)\s*(?:E|U&)?$`,
  'i',
);
const DOLLAR_TAG_RE = /\$(?:[A-Za-z_\u0080-￿][\w\u0080-￿]*)?\$/y;
// Two single-quoted strings separated only by whitespace holding a newline are one string in PostgreSQL.
const STRING_CONTINUATION_RE = /[ \t\f\r]*\n\s*'/y;
// Quoted identifiers are case-sensitive, so only these exact spellings name the two functions.
const EXECUTABLE_QUOTED_NAMES = new Set(['statement_timestamp', 'transaction_timestamp']);
const E_STRING_WHITESPACE = { n: '\n', r: '\r', t: '\t', f: '\f' };
function sqlCodeOnly(sql) {
  let out = '';
  let i = 0;
  const literal = (body) => (EXECUTABLE_BODY_HEAD_RE.test(out) ? ` ${sqlCodeOnly(body)} ` : "''");
  // A $ that follows an identifier character is part of that identifier, not a dollar quote.
  const dollarTagAt = (start) => {
    if (IDENT_CHAR_RE.test(sql[start - 1] ?? '')) {
      return null;
    }
    DOLLAR_TAG_RE.lastIndex = start;
    const match = DOLLAR_TAG_RE.exec(sql);
    return match ? match[0] : null;
  };
  while (i < sql.length) {
    const c = sql[i];
    if (sql.startsWith('--', i)) {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? sql.length : end;
      out += ' ';
    } else if (sql.startsWith('/*', i)) {
      let depth = 0; // PostgreSQL block comments nest
      do {
        if (sql.startsWith('/*', i)) {
          depth += 1;
          i += 2;
        } else if (sql.startsWith('*/', i)) {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      } while (depth > 0 && i < sql.length);
      out += ' ';
    } else if (c === '"' || c === "'") {
      const escapes = c === "'" && /[Ee]/.test(sql[i - 1] ?? '') && !IDENT_CHAR_RE.test(sql[i - 2] ?? '');
      let body = '';
      i += 1;
      while (i < sql.length) {
        if (escapes && sql[i] === '\\') {
          const next = sql[i + 1] ?? '';
          body += E_STRING_WHITESPACE[next] ?? next;
          i += 2;
        } else if (sql[i] === c && sql[i + 1] === c) {
          body += c;
          i += 2;
        } else if (sql[i] === c) {
          STRING_CONTINUATION_RE.lastIndex = i + 1;
          if (c !== "'" || !STRING_CONTINUATION_RE.test(sql)) {
            break;
          }
          i = STRING_CONTINUATION_RE.lastIndex;
        } else {
          body += sql[i];
          i += 1;
        }
      }
      i += 1;
      out += c === '"' ? (EXECUTABLE_QUOTED_NAMES.has(body) ? body : '""') : literal(body);
    } else if (c === '$' && dollarTagAt(i) !== null) {
      const tag = dollarTagAt(i);
      const end = sql.indexOf(tag, i + tag.length);
      const body = sql.slice(i + tag.length, end < 0 ? sql.length : end);
      i = end < 0 ? sql.length : end + tag.length;
      out += literal(body);
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}
export function comparesStatementWithTransactionTimestamp(sql) {
  return sqlCodeOnly(sql).split(';').some((stmt) => STATEMENT_TS_RE.test(stmt) && TRANSACTION_TS_RE.test(stmt));
}

// ---------------------------------------------------------------------------
// Change classification (pure)
// ---------------------------------------------------------------------------

export function migrationVersion(relPath) {
  const base = path.posix.basename(String(relPath).replace(/\\/g, '/'));
  const match = base.match(/^(\d{14})_/);
  return match ? match[1] : null;
}

export function isMigrationSqlPath(relPath) {
  const normalized = String(relPath).replace(/\\/g, '/');
  return normalized.startsWith(`${MIGRATIONS_DIR}/`) && /\.sql$/i.test(normalized);
}

/**
 * entries: [{ status: 'A'|'M'|'D'|'T', path }] from `git diff --name-status --no-renames`.
 * highWater: 14-digit string or null (null = registry unreadable → fail closed).
 * Returns { protectedChanges, pendingChanges, added, ignored }.
 */
export function classifyMigrationChanges(entries, highWater) {
  const protectedChanges = [];
  const pendingChanges = [];
  const added = [];
  const ignored = [];
  const bandOpen = typeof highWater === 'string' && /^\d{14}$/.test(highWater);
  for (const entry of entries) {
    if (!isMigrationSqlPath(entry.path)) {
      ignored.push(entry);
      continue;
    }
    if (entry.status === 'A') {
      added.push(entry.path);
      continue;
    }
    const version = migrationVersion(entry.path);
    if (bandOpen && version && version > highWater) {
      pendingChanges.push({ ...entry, version, highWater });
    } else {
      protectedChanges.push({ ...entry, version, highWater: bandOpen ? highWater : null });
    }
  }
  return { protectedChanges, pendingChanges, added, ignored };
}

/**
 * The applied boundary IN FILENAME SPACE.
 *
 * Prefers the max 14-digit authored stamp across `_meta.applied_migration_names`,
 * because this check compares migration FILENAMES. `_meta.migrations_high_water`
 * is the ledger's apply-time `version` and is only the fallback — see WHAT COUNTS
 * AS APPLIED above for the case where trusting it under-protects applied files.
 */
export function readHighWater(registryJsonText) {
  try {
    const parsed = JSON.parse(registryJsonText);
    const names = parsed?._meta?.applied_migration_names;
    if (Array.isArray(names)) {
      const authored = names
        .map((name) => /^(\d{14})_/.exec(String(name))?.[1])
        .filter(Boolean)
        .sort();
      const newest = authored.at(-1);
      if (newest) return newest;
    }
    const value = parsed?._meta?.migrations_high_water;
    return typeof value === 'string' && /^\d{14}$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

export function parseNameStatus(raw) {
  // -z output: STATUS\0PATH\0STATUS\0PATH\0...
  const fields = String(raw).split('\0').filter((field) => field.length > 0);
  const entries = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    entries.push({ status: fields[index][0], path: fields[index + 1] });
  }
  return entries;
}

/**
 * Deleted migrations that are byte-identical restamps of a file not on main.
 * deleted/added: migration paths; blob(ref, path): git blob id or null; everOnMain(path): true when the
 * file appears anywhere in main's history, or when that can't be read. Returns [{ from, to }].
 */
export function stagingOnlyRestamps({ deleted, added, blob, base, head, everOnMain }) {
  const name = (p) => path.posix.basename(p);
  const slug = (p) => name(p).slice(15);
  const stamp = (p) => migrationVersion(p);
  const pairs = [];
  for (const from of deleted) {
    if (!stamp(from) || everOnMain(from)) continue;
    const b = blob(base, from);
    if (!b) continue;
    const to = added.filter((a) => stamp(a) && slug(a) === slug(from) && stamp(a) > stamp(from) && blob(head, a) === b);
    if (to.length === 1) pairs.push({ from, to: to[0] });
  }
  const clean = pairs.filter((p) => pairs.filter((q) => q.to === p.to).length === 1);
  const byFrom = [...clean].sort((a, b) => a.from.localeCompare(b.from)).map((p) => name(p.to)).join();
  const byTo = clean.map((p) => name(p.to)).sort().join();
  return byFrom === byTo ? clean : [];
}

// ---------------------------------------------------------------------------
// Git plumbing
// ---------------------------------------------------------------------------

function git(repoRoot, args, options = {}) {
  return execFileSync('git', ['-C', repoRoot, ...args], {
    encoding: options.buffer ? 'buffer' : 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

// Accepts a SHA or any ref name (HEAD, origin/main, a branch); null if it is not a commit.
function resolveCommit(repoRoot, ref) {
  if (typeof ref !== 'string' || ref === '' || ref.startsWith('-')) return null;
  try {
    return git(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim();
  } catch {
    return null;
  }
}

function showFile(repoRoot, sha, relPath) {
  try {
    return git(repoRoot, ['show', `${sha}:${relPath}`]);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Runners
// ---------------------------------------------------------------------------

export function runDiffCheck({ repoRoot, base, head: headRef, log = console.log }) {
  const head = resolveCommit(repoRoot, headRef);
  if (!head) throw new Error(`head is not a reachable commit: ${headRef}`);
  // The all-zero SHA is GitHub's "no previous commit" on a brand-new branch push:
  // the one deliberate skip. Any other base that does not resolve is an error.
  if (typeof base === 'string' && base.toLowerCase() === ZERO_SHA) {
    log(`MIGRATION HARD RULES: no comparison base available (base=${base}); nothing to compare.`);
    log('  This happens on a brand-new branch push. The pull request run performs the real check.');
    return { ok: true, skipped: true };
  }
  const baseRef = base;
  base = resolveCommit(repoRoot, baseRef);
  if (!base) throw new Error(`base is not a reachable commit: ${baseRef}`);

  const mergeBase = git(repoRoot, ['merge-base', base, head]).trim();
  const registryText = showFile(repoRoot, mergeBase, REGISTRY_PATH);
  const highWater = registryText === null ? null : readHighWater(registryText);
  const rawStatus = git(repoRoot, [
    'diff', '--name-status', '--no-renames', '-z', mergeBase, head, '--', MIGRATIONS_DIR,
  ]);
  const entries = parseNameStatus(rawStatus);
  const classified = classifyMigrationChanges(entries, highWater);
  const { pendingChanges, added } = classified;
  const blob = (ref, relPath) => { try { return git(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}:${relPath}`]).trim() || null; } catch { return null; } };
  const restamps = stagingOnlyRestamps({
    deleted: classified.protectedChanges.filter((c) => c.status === 'D').map((c) => c.path),
    added, blob, base: mergeBase, head, everOnMain: (relPath) => {
      // Fail closed: a shallow clone (history may be missing), no origin/main, or any git error counts as "on main".
      try { if (git(repoRoot, ['rev-parse', '--is-shallow-repository']).trim() !== 'false') return true; } catch { return true; }
      const main = resolveCommit(repoRoot, 'origin/main');
      if (!main) return true;
      // --full-history: no merge simplification can hide a commit that held the file.
      try { return git(repoRoot, ['log', '-1', '--full-history', '--format=%H', main, '--', relPath]).trim() !== ''; } catch { return true; }
    },
  });
  const restamped = new Set(restamps.map((r) => r.from));
  const protectedChanges = classified.protectedChanges.filter((c) => !(c.status === 'D' && restamped.has(c.path)));

  log(`MIGRATION HARD RULES: comparing ${mergeBase.slice(0, 12)} (merge-base) -> ${head.slice(0, 12)}`);
  log(`  applied high-water mark (from base registry): ${highWater ?? 'UNREADABLE — treating every base migration as applied'}`);
  log(`  migrations added: ${added.length}, revised in pending band: ${pendingChanges.length}, applied-and-changed: ${protectedChanges.length}`);

  for (const r of restamps) {
    log(`  ↻ restamp of a migration not on main (byte-identical, newer stamp; not an applied-migration delete): ${r.from} -> ${r.to}`);
  }
  let ok = true;
  for (const change of protectedChanges) {
    ok = false;
    const verb = change.status === 'D' ? 'DELETES' : 'MODIFIES';
    log(`  ✗ ${verb} an applied migration: ${change.path}`);
    log(`      Migrations that already ran on the live database are never edited, renamed, or removed.`);
    log(`      Ship the correction as a NEW file under ${MIGRATIONS_DIR}/ instead.`);
  }
  for (const change of pendingChanges) {
    log(`  ⚠ revises a pending migration (version ${change.version} is newer than applied high-water ${change.highWater}): ${change.path}`);
  }
  const rlsAnalysisPaths = [
    ...added,
    ...pendingChanges.filter((change) => change.status !== 'D').map((change) => change.path),
  ];
  for (const relPath of rlsAnalysisPaths) {
    const sql = showFile(repoRoot, head, relPath);
    if (sql === null) {
      ok = false;
      log(`  ✗ could not read migration at head: ${relPath}`);
      continue;
    }
    if (comparesStatementWithTransactionTimestamp(sql)) {
      log(`  ⚠ ${relPath}: compares statement_timestamp() with transaction_timestamp(); that passes when SQL is piped statement by statement but fails on the real single-transaction apply (#3150).`);
      log('      Use the ON COMMIT DROP temp-table marker holding pg_current_xact_id() instead (pattern: 20270417180000, adopted in #3150).');
    }
    const { tables, violations, exemptViolations, exempt } = analyzeMigrationSql(sql);
    if (exempt && exemptViolations.length > 0) {
      for (const violation of exemptViolations) {
        log(`  ⚠ ${relPath}: new table ${violation.spelled} is missing ${violation.missing.join(' and ')} but the file carries "-- rls-check: exempt" — reviewers must confirm the written reason`);
      }
      continue;
    }
    if (violations.length === 0) {
      if (tables.length > 0) log(`  ✓ ${relPath}: ${tables.length} new table(s) carry RLS + policy`);
      continue;
    }
    ok = false;
    for (const violation of violations) {
      log(`  ✗ ${relPath}: new table ${violation.spelled} is missing ${violation.missing.join(' and ')}`);
    }
    log('      AGENTS.md: new tables must enable Row Level Security and include policies in the SAME migration.');
  }
  log(ok ? 'MIGRATION HARD RULES: PASS' : 'MIGRATION HARD RULES: FAIL');
  return { ok, skipped: false, protectedChanges, pendingChanges, added };
}

export function runAuditAll({ repoRoot, log = console.log }) {
  const dir = path.join(repoRoot, MIGRATIONS_DIR);
  const files = readdirSync(dir).filter((name) => /\.sql$/i.test(name)).sort();
  let failing = 0;
  let tablesSeen = 0;
  let exemptFiles = 0;
  for (const name of files) {
    const { tables, violations, exempt } = analyzeMigrationSql(readFileSync(path.join(dir, name), 'utf8'));
    tablesSeen += tables.length;
    if (exempt) exemptFiles += 1;
    if (violations.length === 0) continue;
    failing += 1;
    for (const violation of violations) {
      log(`  ${name}: ${violation.spelled} missing ${violation.missing.join(' and ')}`);
    }
  }
  log(`MIGRATION HARD RULES AUDIT: ${files.length} files, ${tablesSeen} CREATE TABLE statements, ${failing} file(s) would fail the RLS rule, ${exemptFiles} carry the rls-check: exempt marker`);
  return { files: files.length, tablesSeen, failing, exemptFiles };
}

function parseArgs(argv) {
  const options = { repoRoot: process.cwd(), auditAll: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`missing value for ${arg}`);
      return argv[index];
    };
    if (arg === '--base') options.base = next();
    else if (arg === '--head') options.head = next();
    else if (arg === '--repo-root') options.repoRoot = path.resolve(next());
    else if (arg === '--audit-all') options.auditAll = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.auditAll) {
    runAuditAll({ repoRoot: options.repoRoot });
    return;
  }
  if (!options.base || !options.head) {
    throw new Error('usage: --base <sha|ref> --head <sha|ref> [--repo-root <dir>] | --audit-all');
  }
  const result = runDiffCheck({ repoRoot: options.repoRoot, base: options.base, head: options.head });
  process.exitCode = result.ok ? 0 : 1;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`MIGRATION HARD RULES: check could not run: ${error.message}`);
    process.exitCode = 2;
  }
}
