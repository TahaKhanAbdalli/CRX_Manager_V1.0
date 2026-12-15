// Review-only record for `write-apply-proofs.mjs --pre-staging` (ship.md Step 5a): the release's two
// live-apply reviewers run on a feature PR's migration BEFORE it merges into staging. The file is named
// `pre-staging-review-*`, outside the `migration-review-*` / `codex-review-mig-*` scan the apply gate
// reads, so nothing here can authorize a live apply. It binds the migration's SQL hash, not its name,
// so a restamp (same bytes, new stamp) keeps it valid.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const PRE_STAGING_FORMAT = 'crx-pre-staging-review/v1';
export const PRE_STAGING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export function preStagingProofFile(stateDir, safeName) {
  return path.join(stateDir, `pre-staging-review-${safeName}.json`);
}

export function sqlHash(sql) {
  return createHash('sha256').update(String(sql).replace(/\r\n/g, '\n')).digest('hex');
}

/** True when `proof` is a clean, fresh review of exactly these SQL bytes. */
export function preStagingProofCovers(proof, queryHash, nowMs = Date.now()) {
  const age = nowMs - Date.parse(proof?.timestamp);
  return proof?.format === PRE_STAGING_FORMAT && proof.verdict === 'clean' && proof.queryHash === queryHash
    && Number.isFinite(age) && age >= 0 && age <= PRE_STAGING_MAX_AGE_MS;
}

/** Added migrations of a PR ({filename, sql}) that no proof in `dirs` covers. */
export function unreviewedMigrations(files, dirs, nowMs = Date.now()) {
  const proofs = [];
  for (const dir of dirs) {
    let names = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const f of names.filter((n) => /^pre-staging-review-[A-Za-z0-9_.-]+\.json$/.test(n))) {
      try { proofs.push(JSON.parse(readFileSync(path.join(dir, f), 'utf8'))); } catch { /* unreadable: counts as none */ }
    }
  }
  return (files || [])
    .filter((e) => /^supabase\/migrations\/[^/]+\.sql$/i.test(e.filename))
    // Unreadable SQL (null) cannot be matched to a proof, so it counts as unreviewed.
    .filter((e) => typeof e.sql !== 'string' || !proofs.some((p) => preStagingProofCovers(p, sqlHash(e.sql), nowMs)))
    .map((e) => e.filename);
}

/** The pr-readiness line. Null when the PR changes no readable migration. */
export function preStagingLine(files, dirs, nowMs = Date.now()) {
  const migrations = (files || []).filter((e) => /^supabase\/migrations\/[^/]+\.sql$/i.test(e.filename));
  if (!migrations.length) return null;
  const missing = unreviewedMigrations(files, dirs, nowMs);
  if (!missing.length) return `  pre-staging apply review: CLEAN for ${migrations.length} migration(s)`;
  return `  pre-staging apply review: MISSING - NOT READY: ${missing.join(', ')} (run: node scripts/write-apply-proofs.mjs --pre-staging <name>; ship.md Step 5a; one made on another computer is not seen here)`;
}
