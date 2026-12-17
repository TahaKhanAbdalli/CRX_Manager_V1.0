// Applies new migrations to a target database the same way they reach live today: one transaction
// per file holding the file byte for byte plus its supabase_migrations.schema_migrations row
// (version = UTC apply time, name = file name without .sql, statements = [file text]), then a
// read-only check that sha256(statements[1]) equals the file. Replaces local-supabase/catchup-staging.sh.
// Tested in db-apply.test.mjs; called by .github/workflows/db-apply.yml.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const LIVE_REF = 'rhyzpcqhnizqbxphqdkr';
const METAHIVE_REF = 'dyxaxsjrqprvxzxkfooi';
const STAGING_REF = 'fsnjredpmakbmhwowjjt';
const LIQUID_DENSITY_ACTIVATION = /^\d{14}_enable_liquid_density_review$/;
const LIQUID_DENSITY_MARKER = `SET LOCAL crx.liquid_weight_staging_project = '${STAGING_REF}';`;
const STOCK_SPLIT = /^\d{14}_staging_fixture_stock_split$/;
const STOCK_SPLIT_MARKER = `SET LOCAL crx.product_setup_split_staging_project = '${STAGING_REF}';`;
const APPLY_TX_MARKER = "SELECT set_config('crx.apply_tx', txid_current()::text, true);";
const CHECK_STOCK_SPLIT = `DO $crx_stock_split$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM (VALUES ('public.preview_staging_fixture_stock_split(uuid)', 's'),
      ('public.split_staging_fixture_stock(uuid,uuid,uuid,numeric,text)', 'v')) AS expected(signature, volatility)
    LEFT JOIN pg_catalog.pg_proc p ON p.oid = pg_catalog.to_regprocedure(expected.signature)
    WHERE p.oid IS NULL OR p.prokind <> 'f' OR p.prorettype <> 'jsonb'::regtype
      OR p.proowner <> (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)
      OR p.provolatile::text <> expected.volatility OR p.prosecdef
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
      OR EXISTS (
        SELECT 1 FROM pg_catalog.pg_proc other
        WHERE other.pronamespace = p.pronamespace AND other.proname = p.proname AND other.oid <> p.oid
      )
      OR p.proacl IS NULL
      OR EXISTS (
        SELECT 1 FROM pg_catalog.aclexplode(p.proacl) a
        WHERE a.grantee <> p.proowner AND (a.grantee <> 'authenticated'::regrole OR a.is_grantable)
      )
      OR pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE') IS DISTINCT FROM true
      OR pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE')
      OR pg_catalog.has_function_privilege('service_role', p.oid, 'EXECUTE')
  ) THEN RAISE EXCEPTION 'STAGING_STOCK_SPLIT_INSTALL_INCOMPLETE'; END IF;
END $crx_stock_split$;`;
// <14-digit stamp>_<lower_snake>. Existing files only need this shape: three applied ones carry
// impossible times (20261022086000 = 08:60). New files must also have a real date and time (below).
const NAME = /^(\d{14})_[a-z0-9_]+$/;
const REAL_STAMP = /^20[2-9]\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?:[01]\d|2[0-3])[0-5]\d[0-5]\d$/;
// A real calendar day too: 20260231 (31 February) has the right shape but no such date.
export const realStamp = (s) => REAL_STAMP.test(s) && new Date(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8))).getUTCDate() === +s.slice(6, 8);

// Same rule as scripts/list-post-baseline-migrations.mjs, against the target's own ledger: files after
// the baseline high-water whose name the ledger lacks. One-shot data migrations are recorded, never
// run (supabase/baselines/one-shot-migrations.json). A missing ordinary file older than the newest
// applied one would run out of order: it stops the run, unless allowOutOfOrder (staging only, where
// staging-only migrations can sit ahead of main's) lets it apply after a loud warning.
export function planMigrations({ files, highWater, ledgerNames, oneShots, allowOutOfOrder = false }) {
  const newest = [...ledgerNames].map((n) => NAME.exec(n)?.[1]).filter(Boolean).sort().at(-1) ?? '';
  const steps = [];
  const outOfOrder = [];
  for (const file of [...files].sort()) {
    const stem = file.replace(/\.sql$/, '');
    if (stem.slice(0, 14) <= highWater || ledgerNames.has(stem)) continue;
    if (oneShots.has(stem)) steps.push({ stem, run: false });
    else if (stem.slice(0, 14) < newest) {
      outOfOrder.push(stem);
      if (allowOutOfOrder) steps.push({ stem, run: true });
    } else steps.push({ stem, run: true });
  }
  return { steps, outOfOrder };
}

// Two pinned files that staging records and never runs (release v0.5.0). The quoting work staging already had went
// live early as 20270427160300; 20270427160600 takes it back off on live, so the v0.5.0 originals run there unchanged.
// Staging ran those originals: the first file would refuse and the second would remove work staging needs. Only these
// exact bytes, only on staging, and only once the last original is in its ledger. A staging restored from live lacks
// that row; there the handover refuses to commit on its own, so that database needs the release's --batch apply first.
export const STAGING_ALREADY_HAS = {
  after: '20270429130000_release_apply_review_fixes_7',
  files: {
    '20270427160300_quoting_release': 'dae1e2444e16780289d8a7bf0bf12b7889253cb783ac91195d625db7059975d6',
    '20270427160600_v050_quoting_handover': 'fd5747b6de8a9ed03b810929f9dbc964ad83a90ca1b85039751a9ca7327ed654',
  },
};
const isPinnedForStaging = (stem, sha) => Object.hasOwn(STAGING_ALREADY_HAS.files, stem) && STAGING_ALREADY_HAS.files[stem] === sha;
export function stagingRecordOnly({ ref, ledgerNames, files }) {
  if (ref !== STAGING_REF || !ledgerNames.has(STAGING_ALREADY_HAS.after)) return [];
  const listed = Object.keys(STAGING_ALREADY_HAS.files).filter((stem) => files.has(stem) && !ledgerNames.has(stem));
  const edited = listed.filter((stem) => !isPinnedForStaging(stem, files.get(stem)));
  if (edited.length) throw new Error(`STOPPED before applying anything: ${edited.join(', ')} is not the file pinned in STAGING_ALREADY_HAS, so staging can neither run nor record it`);
  return listed;
}

// A dollar-quote tag that can't occur in the file, so the ledger stores the text unchanged.
export function dollarTag(text) {
  for (;;) {
    const tag = `$crx_${randomBytes(8).toString('hex')}$`;
    if (!text.includes(tag)) return tag;
  }
}

// Inside the one transaction: remember it, run the file, prove it is still the same transaction (a
// file that committed on its own fails loudly), insert the ledger row, and prove the stored text
// hashes to the file's bytes before COMMIT, so a mismatch rolls everything back.
export function wrapperSql({ stem, text, run, sha, targetRef, tag = dollarTag(text) }) {
  if (!NAME.test(stem)) throw new Error(`bad migration name: ${stem}`);
  if (!/^[0-9a-f]{64}$/.test(sha ?? '')) throw new Error(`bad sha256 for ${stem}`);
  const activatesLiquidDensity = run && targetRef === STAGING_REF && LIQUID_DENSITY_ACTIVATION.test(stem);
  const installsStockSplit = run && targetRef === STAGING_REF && STOCK_SPLIT.test(stem);
  return [
    'BEGIN;',
    APPLY_TX_MARKER,
    ...(activatesLiquidDensity ? [LIQUID_DENSITY_MARKER] : []),
    ...(installsStockSplit ? [STOCK_SPLIT_MARKER] : []),
    // The file may end without a semicolon or inside a -- comment; close its last statement first.
    ...(run ? [text, ';'] : []),
    `DO $crx_check$ BEGIN IF current_setting('crx.apply_tx', true) IS DISTINCT FROM txid_current()::text THEN RAISE EXCEPTION 'MIGRATION_LEFT_ITS_TRANSACTION: ${stem}'; END IF; END $crx_check$;`,
    ...(activatesLiquidDensity ? ["DO $crx_check$ BEGIN IF public.liquid_density_review_open() IS DISTINCT FROM true THEN RAISE EXCEPTION 'LIQUID_DENSITY_STAGING_ACTIVATION_DID_NOT_OPEN'; END IF; END $crx_check$;"] : []),
    ...(installsStockSplit ? [CHECK_STOCK_SPLIT] : []),
    `INSERT INTO supabase_migrations.schema_migrations (version, name, statements) VALUES (to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISS'), '${stem}', ARRAY[${tag}${text}${tag}]);`,
    `DO $crx_check$ BEGIN IF (SELECT encode(sha256(convert_to(statements[1], 'UTF8')), 'hex') FROM supabase_migrations.schema_migrations WHERE name = '${stem}') IS DISTINCT FROM '${sha}' THEN RAISE EXCEPTION 'LEDGER_HASH_MISMATCH: ${stem}'; END IF; END $crx_check$;`,
    'COMMIT;',
    '',
  ].join('\n');
}

// Mason's point 6: a file that can't run inside a transaction (CREATE INDEX CONCURRENTLY) says so on
// its first line; it runs on its own, then its ledger row goes in, with the same hash check.
// ponytail: if such a file fails part-way, what already ran stays; the job stops and says so, and the
// repair is by hand. Keep these files to one statement.
export function isNoTransaction(text) {
  return /^--\s*crx:\s*no-transaction\s*$/i.test(text.split('\n')[0].trimEnd());
}

export function stagingLiquidDensityMigration(stems, read, oneShots = new Set()) {
  const matches = stems.filter((stem) => LIQUID_DENSITY_ACTIVATION.test(stem));
  if (matches.length > 1) throw new Error('STOPPED: more than one liquid density activation migration');
  const [stem] = matches;
  if (stem && (oneShots.has(stem) || isNoTransaction(read(stem)))) {
    throw new Error('STOPPED: liquid density activation must run in its ledger transaction');
  }
  return stem ? { stem, marker: LIQUID_DENSITY_MARKER } : null;
}

export function stagingStockSplitMigration(stems, read, oneShots = new Set()) {
  const matches = stems.filter((stem) => STOCK_SPLIT.test(stem));
  if (matches.length > 1) throw new Error('STOPPED: more than one staging stock split migration');
  const [stem] = matches;
  if (stem && (oneShots.has(stem) || isNoTransaction(read(stem)))) {
    throw new Error('STOPPED: staging stock split must run in its ledger transaction');
  }
  // Split stock binds the project marker to the current apply transaction.
  return stem ? { stem, replayContext: `${APPLY_TX_MARKER} ${STOCK_SPLIT_MARKER}` } : null;
}

// What the job refuses to run: a file that isn't plain UTF-8 (the ledger stores text, so the hash
// would not match the bytes), a byte-order mark, its own transaction control (it would commit before
// the ledger row), or a psql backslash command (the live apply path doesn't run those).
// The file with comments, string literals, quoted identifiers and dollar-quoted bodies blanked out,
// so only top-level SQL remains (a COMMIT inside a procedure body doesn't count).
export function sqlSkeleton(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const rest = text.slice(i);
    let m;
    if (rest.startsWith('--')) {
      const end = text.indexOf('\n', i);
      i = end === -1 ? text.length : end;
      out += ' ';
    } else if (rest.startsWith('/*')) {
      let depth = 0;
      let j = i;
      do {
        if (text.startsWith('/*', j)) { depth++; j += 2; } else if (text.startsWith('*/', j)) { depth--; j += 2; } else j++;
      } while (depth > 0 && j < text.length);
      i = j;
      out += ' ';
    } else if ((m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(rest))) {
      const end = text.indexOf(m[0], i + m[0].length);
      i = end === -1 ? text.length : end + m[0].length;
      out += ' ';
    } else if (rest[0] === "'" || rest[0] === '"') {
      const q = rest[0];
      const escapes = q === "'" && /[eE]$/.test(text.slice(0, i));
      let j = i + 1;
      for (; j < text.length; j++) {
        if (escapes && text[j] === '\\') { j++; continue; }
        if (text[j] === q) { if (text[j + 1] === q) { j++; continue; } break; }
      }
      i = j + 1;
      out += ' ';
    } else {
      out += text[i];
      i++;
    }
  }
  return out;
}

const TX_CONTROL = /^\s*(BEGIN|COMMIT|ROLLBACK|ABORT|END|START\s+TRANSACTION|SAVEPOINT|RELEASE|PREPARE\s+TRANSACTION)\b/i;

// forRun = false: the file is only stored (backfill, one-shot record), so only the encoding matters.
export function fileProblems(stem, buf, { forRun = true } = {}) {
  const problems = [];
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) problems.push(`${stem}: starts with a byte-order mark`);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return [...problems, `${stem}: is not valid UTF-8`]; }
  if (!forRun) return problems;
  const skeleton = sqlSkeleton(text);
  let atomic = 0; // SQL-standard function bodies: BEGIN ATOMIC ...; END
  for (const statement of skeleton.split(';')) {
    if (/\bBEGIN\s+ATOMIC\b/i.test(statement)) atomic++;
    if (atomic > 0 && /^\s*END\b/i.test(statement)) { atomic--; continue; }
    if (atomic === 0 && TX_CONTROL.test(statement)) problems.push(`${stem}: has its own transaction control (${statement.trim().split(/\s+/).slice(0, 3).join(' ')}); the job wraps each file in one transaction`);
  }
  // A no-transaction file runs outside a transaction: a second statement could fail after the first ran.
  // Only timeouts may be set before it (they change nothing in the database); nothing may follow it.
  if (isNoTransaction(text)) {
    const statements = skeleton.split(';').filter((s) => s.trim());
    const main = statements.findIndex((s) => !/^\s*SET\s+(?:SESSION\s+)?(?:lock_timeout|statement_timeout)\b/i.test(s));
    if (main < 0 || statements.length > main + 1) problems.push(`${stem}: a "-- crx: no-transaction" file must hold one statement (only SET lock_timeout / statement_timeout before it)`);
  }
  // psql runs a backslash command anywhere outside quotes (\! runs a shell command), so none at all.
  if (skeleton.includes('\\')) problems.push(`${stem}: has a psql backslash command outside quotes`);
  return problems;
}

// PR check: every new migration has a well-formed name, a stamp no other file shares, and a stamp
// newer than everything already on the base branch (the target applies all of those). onMain: files that
// are already on main, byte for byte (a back-merge into staging); those may be older, since main's own
// check passed them and staging applies them out of order on purpose.
export function stampProblems({ added, base, head, changed = [], onMain = [], mainFiles = [], intoStaging = false, sha = () => null }) {
  const stamp = (f) => f.slice(0, 14);
  const baseMax = base.filter((f) => NAME.test(f.replace(/\.sql$/, ''))).map(stamp).sort().at(-1) ?? '';
  // Into staging, also newer than main's newest: a hotfix can reach main (and live) before the back-merge, and a
  // staging migration stamped below it would be refused on release day (Luna, #1838 fixes).
  const mainMax = mainFiles.filter((f) => NAME.test(f.replace(/\.sql$/, ''))).map(stamp).sort().at(-1) ?? '';
  const problems = changed.map((f) => `${f}: an existing migration was edited, renamed or deleted; applied migrations never change (add a new one instead)`);
  for (const f of added) {
    if (!NAME.test(f.replace(/\.sql$/, '')) || !realStamp(stamp(f))) { problems.push(`${f}: name must be <14-digit stamp with a real date and time>_<lower_snake>.sql`); continue; }
    if (head.filter((h) => stamp(h) === stamp(f)).length > 1) problems.push(`${f}: shares its stamp with another migration`);
    // A pinned file staging only records keeps its place: on live it must run before the originals above it.
    const recorded = intoStaging && isPinnedForStaging(f.replace(/\.sql$/, ''), sha(f));
    // Into staging the merge captain restamps right before merging (ship.md 4b), so authors do not chase it.
    if (stamp(f) <= baseMax && !onMain.includes(f) && !recorded) problems.push(`${f}: stamp is not newer than ${baseMax}, the newest migration already on the base branch (${intoStaging ? 'leave this red; the merge captain re-stamps at merge (ship.md 4b)' : 'npm run next-migration-stamp'})`);
    else if (mainMax && stamp(f) <= mainMax && !onMain.includes(f)) problems.push(`${f}: stamp is not newer than ${mainMax}, the newest migration on main (a hotfix went live first; npm run next-migration-stamp)`);
  }
  return problems;
}

// Mason's restamp (ship.md, 2026-11-04): when a newer migration went live first, the file gets a new,
// newer stamp with byte-identical SQL and the same name after the stamp. On staging the old name has
// already run, so its ledger row is renamed instead of running the SQL a second time. A restamp is a
// file the ledger lacks whose sha256 matches exactly one row (after the baseline, holding SQL) that has
// no file left and the same name after the stamp, with an older stamp, AND whose old file git shows was
// deleted holding those same bytes in the change that added the new file (deleted(from, to) = sha256 of the
// old file as that change deleted it, or null), so the rename comes from one delete plus add in the repo,
// not from ledger likeness or an old, unrelated delete (Sol, #1837).
const slug = (n) => n.slice(15);
export function planRestamps({ stored, files, highWater, deleted }) {
  const fileless = [...stored].filter(([n, h]) => h && NAME.test(n) && n.slice(0, 14) > highWater && !files.has(n));
  const pairs = [];
  for (const [to, sha] of files) {
    if (stored.has(to) || !NAME.test(to)) continue;
    const rows = fileless.filter(([n, h]) => h === sha && slug(n) === slug(to) && n.slice(0, 14) < to.slice(0, 14) && deleted(n, to) === sha);
    if (rows.length === 1) pairs.push({ from: rows[0][0], to, sha });
  }
  // A row two files could claim, or a file two rows could match, is ambiguous: neither is renamed.
  return pairs.filter((p) => pairs.filter((q) => q.from === p.from).length === 1).sort((a, b) => a.to.localeCompare(b.to));
}

// Mason (2026-11-12): a restamp that is not clean blocks. A file the ledger lacks that was not planned
// would otherwise run its SQL a second time when it either looks like a restamp (a row after the baseline
// with no file left and the same name after the stamp, whatever the stamp order: a backward restamp blocks
// too) or holds the exact SQL of any row, whatever its name (a copy, or the same bytes under a new slug).
export function unmatchedRestamps({ stored, files, highWater, restamps }) {
  const planned = new Set(restamps.map((r) => r.to));
  const fileless = [...stored.keys()].filter((n) => NAME.test(n) && n.slice(0, 14) > highWater && !files.has(n));
  const ran = new Set([...stored.values()].filter(Boolean));
  return [...files].filter(([to, sha]) => NAME.test(to) && !stored.has(to) && !planned.has(to)
    && (fileless.some((n) => slug(n) === slug(to)) || ran.has(sha))).map(([to]) => to).sort();
}

// One transaction for all of them: rename only the row holding that exact SQL, then prove the new name holds
// it and the old one is gone before COMMIT. One failure renames none.
export function restampSql(restamps) {
  const hash = "encode(sha256(convert_to(statements[1], 'UTF8')), 'hex')";
  const lines = ['BEGIN;'];
  for (const { from, to, sha } of restamps) {
    for (const n of [from, to]) if (!NAME.test(n)) throw new Error(`bad migration name: ${n}`);
    if (!/^[0-9a-f]{64}$/.test(sha ?? '')) throw new Error(`bad sha256 for ${to}`);
    lines.push(
      `UPDATE supabase_migrations.schema_migrations SET name = '${to}' WHERE name = '${from}' AND ${hash} = '${sha}';`,
      `DO $crx_check$ BEGIN IF (SELECT count(*) FROM supabase_migrations.schema_migrations WHERE name = '${to}' AND ${hash} = '${sha}') <> 1 OR EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE name = '${from}') THEN RAISE EXCEPTION 'RESTAMP_RENAME_FAILED: ${from} -> ${to}'; END IF; END $crx_check$;`,
    );
  }
  return [...lines, 'COMMIT;', ''].join('\n');
}

// PR check: a deleted and an added migration with the same blob and name after the stamp, the new stamp
// newer, are one restamp (not an edit). blob(file) is the git blob id, or null when unreadable.
export function restampPairs({ deleted, added, blob }) {
  const pairs = [];
  for (const from of deleted) {
    const b = blob(from);
    if (!b || !NAME.test(from.replace(/\.sql$/, ''))) continue;
    const to = added.filter((a) => NAME.test(a.replace(/\.sql$/, '')) && slug(a) === slug(from) && a.slice(0, 14) > from.slice(0, 14) && blob(a) === b);
    if (to.length === 1) pairs.push({ from, to: to[0] });
  }
  // One new file two deleted files could claim is ambiguous (staging couldn't pick a row to rename): no restamp.
  const clean = pairs.filter((p) => pairs.filter((q) => q.to === p.to).length === 1);
  // Several restamps keep their order, or none counts (Mason, #1837 LOW 6).
  const byFrom = [...clean].sort((a, b) => a.from.localeCompare(b.from)).map((p) => p.to).join();
  const byTo = clean.map((p) => p.to).sort().join();
  return byFrom === byTo ? clean : [];
}

// PR check: which deleted or edited migrations count as changes (refused). A restamp is not one, but only
// into staging and only for a file that never reached main: on main, or for a file already live, the same
// bytes under a new name would run live's SQL a second time (Mason, #1837 HIGH). A restamped one-shot must
// stay a one-shot under its new name, or live would run SQL that is only ever recorded (Sol, #1837).
// Deleted files are read at the merge-base, added ones at HEAD; onMain(f): f exists on main.
export function migrationChanges({ toStaging, removedOrEdited, deleted, added, baseBlob, headBlob, onMain, oneShotsBase = {}, oneShotsHead = {} }) {
  const pairs = toStaging
    ? restampPairs({ deleted: deleted.filter((f) => !onMain(f)), added, blob: (f) => (deleted.includes(f) ? baseBlob(f) : headBlob(f)) })
    : [];
  // ...and a restamp can't make an ordinary migration record-only either, or live would never run it (attack run, #1837).
  const stem = (f) => f.replace(/\.sql$/, '');
  // What the file was comes from the base branch only: the PR can't vouch for itself (Sol, #1837).
  const wasShot = (f) => Object.hasOwn(oneShotsBase, stem(f));
  const problems = pairs.flatMap(({ from, to }) => {
    const isShot = Object.hasOwn(oneShotsHead, stem(to));
    if (wasShot(from) && !isShot) return [`${to}: restamps the one-shot ${stem(from)}; add ${stem(to)} to one-shot-migrations.json in this PR, or live would run it`];
    if (!wasShot(from) && isShot) return [`${to}: restamps the ordinary migration ${stem(from)} into a one-shot; a restamp keeps what the file is, or live would only record it`];
    return [];
  });
  // A new migration in the same PR sorts after the restamps: staging already ran the restamped SQL, but main
  // would run a lower-stamped newcomer first, before what it may depend on (Sol, #1837).
  const tops = pairs.map((p) => p.to.slice(0, 14)).sort().at(-1);
  const targets = new Set(pairs.map((p) => p.to));
  if (tops) problems.push(...added.filter((f) => !targets.has(f) && f.slice(0, 14) < tops).map((f) => `${f}: sorts below ${tops}, a migration this PR restamps; on main it would run first. Stamp it after the restamps`));
  const restamped = new Set(pairs.map((p) => p.from));
  return { changed: removedOrEdited.filter((f) => !restamped.has(f) && !neverAppliedFix(f, { toStaging, deleted, baseBlob, headBlob, onMain })), problems, pairs };
}

// One pinned correction of a migration that never applied anywhere (Taha, 2026-12-16, release v0.5.0): staging's
// apply of 20270429120000 refused in its own preflight (a role list built locally lacked supabase_realtime_admin),
// so no ledger row exists on staging and the file never reached main. Only this exact edit, from the merged blob to
// the corrected blob, into staging and never once the file is on main, is exempt; any other edit to it, or to any
// other migration, is still refused.
const NEVER_APPLIED_FIXES = {
  '20270429120000_release_apply_review_fixes_5.sql': { from: '819d33e09af156cef419cefd1a9ede40674dbcd6', to: '29aa6c40aa0d89469a2f61f1811e4ef3ff94923c' },
};
export function neverAppliedFix(f, { toStaging, deleted, baseBlob, headBlob, onMain }) {
  const pin = Object.hasOwn(NEVER_APPLIED_FIXES, f) ? NEVER_APPLIED_FIXES[f] : null;
  return Boolean(pin && toStaging && !deleted.includes(f) && !onMain(f) && baseBlob(f) === pin.from && headBlob(f) === pin.to);
}

// PR check: the one-shot list moves only on purpose. A stem may leave it only when this PR restamps that
// file into a new name the list now holds (migrationChanges already refuses a restamp that drops it; Sol,
// #1990). A stem may join it only as a new file in this PR.
export function oneShotListProblems({ base = {}, head = {}, added, pairs = [] }) {
  const stem = (f) => f.replace(/\.sql$/, '');
  const movedTo = new Map(pairs.map((p) => [stem(p.from), stem(p.to)]));
  const problems = [];
  for (const s of Object.keys(base)) {
    if (!Object.hasOwn(head, s) && !Object.hasOwn(head, movedTo.get(s) ?? '')) problems.push(`one-shot-migrations.json: ${s} was removed from the one-shot list; a record-only data migration would then run`);
  }
  const restampedInto = new Set(movedTo.values());
  for (const s of Object.keys(head)) {
    if (!Object.hasOwn(base, s) && (!added.includes(`${s}.sql`) || (restampedInto.has(s) && ![...movedTo].some(([from, to]) => to === s && Object.hasOwn(base, from))))) problems.push(`one-shot-migrations.json: ${s} was added as a one-shot but isn't a new file in this PR (an existing migration can't become record-only)`);
  }
  return problems;
}

// A one-shot is recorded, never run, because a restore brings its rows already corrected. For KI-137 a staging
// copy restored from live data from before it would keep the old labels, and 20270121110000 would then refuse
// (Sol, #1990). Before recording it, db-apply runs this check (read only) and stops loudly while any row KI-137
// relabels exists with a label other than its corrected one, or a Powder Keg family still has the old rate
// unit (Taha, 2026-11-19: a loud stop, no automatic run). Reviewed code, not data: a test keeps each key a
// listed one-shot, so a restamp has to move it. Uses only schema older than every pending migration.
const ids = (...a) => a.map((x) => `'${x}'`).join(', ');
export const ONE_SHOT_STOPS = {
  '20270121100000_ki137_powder_keg_each_piksi_mg_labels': [
    `EXISTS (SELECT 1 FROM public.products WHERE id IN (${ids('0b2e713b-4962-4c49-ae3a-6074ddac1464', '17ccc5ba-7e98-49bf-9510-4d57c0eda962')}) AND inventory_unit IS DISTINCT FROM 'Ea')`,
    `EXISTS (SELECT 1 FROM public.product_parents WHERE id IN (${ids('8a1f87bf-9732-4046-b464-8bb5e0ee97b9', '7a565acf-19e8-416e-9373-817ca065ae8a')}) AND rate_unit = 'Lb')`,
    `EXISTS (SELECT 1 FROM public.inventory WHERE (id IN (${ids('a1396a1c-7cbf-48f7-b98d-83e36ad7de25', 'd847d5c1-0676-4e7e-addf-3e1640e216db')}) AND unit_size IS DISTINCT FROM 'Ea') OR (id = '40224943-7238-4504-ae72-1dbc0ad0bdf6' AND unit_size IS DISTINCT FROM 'MG') OR (id = '687b3d54-1f4e-4ae1-9a5f-afa0542e94c2' AND unit_size IS DISTINCT FROM 'Dry oz'))`,
    `EXISTS (SELECT 1 FROM public.order_items WHERE (id IN (${ids('41ce7cfe-ad47-4fe3-9ace-9b694338ec34', 'b24ffb13-7925-4c03-8ffd-bdcbb00ad0ca')}) AND unit_size IS DISTINCT FROM 'Ea') OR (id IN (${ids('69766da1-a9bf-4fc6-90c0-f9ced47556bc', 'c12acb4c-45ec-424e-bb13-9566ea3c73f9', 'c8fd3a29-e44b-4ba5-9318-b574845d69a4')}) AND unit_size IS DISTINCT FROM 'MG'))`,
    `EXISTS (SELECT 1 FROM public.delivery_items WHERE id = 'd33b3ba5-8c72-49e5-81a1-6a60a5507c93' AND unit_size IS DISTINCT FROM 'MG')`,
    `EXISTS (SELECT 1 FROM public.purchase_order_items WHERE (id = '59a5c466-7e4a-46d8-a65c-55cd8397d52c' AND unit_size IS DISTINCT FROM 'MG') OR (id = '46142f54-0e4d-4259-b749-f24e4101b062' AND unit_size IS DISTINCT FROM 'Dry oz'))`,
  ].join(' OR '),
};

// holds(sql) runs a check on the target, read only; anything but false (an error, null) counts as "still needs it".
export function oneShotStops({ steps, stops = ONE_SHOT_STOPS, holds, ref }) {
  return steps
    .filter(({ stem, run }) => !run && Object.hasOwn(stops, stem) && holds(stops[stem]) !== false)
    .map(({ stem }) => `${stem} is a one-shot (recorded here, never run), but this database (${ref}) still holds rows it corrects, so recording it would leave them wrong and a later migration may refuse. Never apply it to live this way (live runs it through the release). If this database is a restore of live data from before ${stem}, apply that file to THIS database by hand first, in one transaction, with its connection in PGHOST/PGUSER/PGDATABASE and the password in ~/.pgpass (never on the command line): psql -v ON_ERROR_STOP=1 -1 -f supabase/migrations/${stem}.sql, then run this again (it is then only recorded). If its preflight refuses, or those rows were changed on purpose after it, ask Mason. Nothing was written.`);
}

// Drift between the ledger and the repo, for rows after the baseline: a row with no migration file
// (applied some other way, e.g. the SQL Editor or an unmerged branch), a row whose file changed
// after it ran (stored text's sha256 differs), and a file never applied. stored/files map name ->
// sha256 ('' when the row holds no text yet).
export function ledgerDrift({ stored, files, highWater, oneShots }) {
  const after = (n) => NAME.test(n) && n.slice(0, 14) > highWater;
  const noFile = [...stored.keys()].filter((n) => after(n) && !files.has(n)).sort();
  const changed = [...stored].filter(([n, h]) => h && after(n) && files.has(n) && files.get(n) !== h).map(([n]) => n).sort();
  const notApplied = [...files.keys()].filter((n) => after(n) && !stored.has(n) && !oneShots.has(n)).sort();
  return { noFile, changed, notApplied };
}

// The project a Supabase connection string points at: the pooler user postgres.<ref> on a Supabase
// pooler host, or user postgres on the direct host db.<ref>.supabase.co. Anything else is unknown,
// except a local host with a plain user, which counts as "local" (tests only).
export function urlRef(dbUrl) {
  let u;
  try { u = new URL(dbUrl); } catch { return null; }
  const username = decodeURIComponent(u.username);
  // <role>.<project ref>: postgres for the apply job, crx_drift_ro for the read-only drift and schema checks.
  const poolerUser = /^[a-z_][a-z0-9_]*\.([a-z]{20})$/.exec(username)?.[1];
  if (poolerUser) return /^aws-\d+-[a-z0-9-]+\.pooler\.supabase\.com$/.test(u.hostname) ? poolerUser : null;
  const directHost = /^db\.([a-z]{20})\.supabase\.co$/.exec(u.hostname)?.[1];
  if (directHost) return username === 'postgres' ? directHost : null;
  return ['127.0.0.1', 'localhost'].includes(u.hostname) ? 'local' : null;
}

// This job never applies to live (the live half is a separate, approval-gated job) or to MetaHive,
// and only to exactly the expected project.
export function refuseTarget(dbUrl, expectedRef) {
  if (!dbUrl) return 'the database URL is not set';
  if (!expectedRef) return 'TARGET_REF is not set';
  const ref = urlRef(dbUrl);
  if (ref === LIVE_REF || expectedRef === LIVE_REF) return 'that is the live database';
  if (ref === METAHIVE_REF) return 'that is the MetaHive project (another client)';
  if (ref !== expectedRef) return `the database URL is for ${ref ?? 'an unrecognised host'}, not ${expectedRef}`;
  return null;
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// The connection goes to psql through libpq environment variables, never the command line, and a
// failure carries only psql's own output, so the password reaches neither the process list nor a log.
function pgEnv(dbUrl) {
  const u = new URL(dbUrl);
  return {
    ...process.env,
    PGHOST: u.hostname,
    PGPORT: u.port || '5432',
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: decodeURIComponent(u.pathname.slice(1)) || 'postgres',
    PGSSLMODE: u.searchParams.get('sslmode') ?? (['127.0.0.1', 'localhost'].includes(u.hostname) ? 'disable' : 'require'),
    PGCLIENTENCODING: 'UTF8', // the files are UTF-8; never let an inherited setting re-encode them
  };
}
function psql(dbUrl, args, input) {
  try {
    return execFileSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', ...args], {
      encoding: 'utf8', input, env: pgEnv(dbUrl), maxBuffer: 1 << 28, stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (e) {
    const err = new Error(`psql failed: ${String(e.stderr ?? '').replaceAll(dbUrl, '<db>').trim() || `exit ${e.status}`}`);
    err.stderr = String(e.stderr ?? '').replaceAll(dbUrl, '<db>');
    throw err;
  }
}
const query = (dbUrl, sql) => psql(dbUrl, ['-At', '-c', sql]).split('\n').filter(Boolean);

// Runs one wrapper; retries while the database reports a busy draw-down cutover (as catchup-staging.sh).
// A file run outside a transaction is never retried: part of it may already have taken effect.
function runFile(dbUrl, file, { retry = true } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      psql(dbUrl, ['-f', file]);
      return;
    } catch (e) {
      const msg = `${e.stderr ?? ''}${e.stdout ?? ''}`;
      if (retry && attempt < 5 && msg.includes('NOT_QUIET')) { execFileSync('sleep', ['2']); continue; }
      throw new Error(msg.split('\n').filter((l) => /ERROR|CONTEXT|DETAIL|HINT/.test(l)).join('\n') || e.message);
    }
  }
}

// Applies run only as postgres (objects get the owner and default grants every migration expects).
export function applyUserProblem(dbUrl) {
  let user;
  try { user = decodeURIComponent(new URL(dbUrl).username); } catch { return 'the database URL is not a URL'; }
  return /^postgres(\.[a-z]{20})?$/.test(user) ? null : `migrations apply only as postgres, not ${user.split('.')[0]}`;
}

// Renaming ledger rows is for staging alone (live never renames; Sol, #1837).
export const renameTargetProblem = (renameRestamps, expectedRef) => (renameRestamps && expectedRef !== STAGING_REF ? 'RENAME_RESTAMPS is for the staging database only' : null);

function apply({ dbUrl, expectedRef, repo, backfill, allowOutOfOrder, renameRestamps = false }) {
  const refused = refuseTarget(dbUrl, expectedRef) ?? applyUserProblem(dbUrl) ?? renameTargetProblem(renameRestamps, expectedRef);
  if (refused) throw new Error(`REFUSED: ${refused}`);
  const migDir = path.join(repo, 'supabase', 'migrations');
  const manifest = JSON.parse(readFileSync(path.join(repo, 'supabase/baselines/manifest.json'), 'utf8'));
  const highWater = manifest.migrations_high_water;
  if (!/^\d{14}$/.test(highWater ?? '')) throw new Error('STOPPED: supabase/baselines/manifest.json has no valid migrations_high_water');
  const oneShotFile = JSON.parse(readFileSync(path.join(repo, 'supabase/baselines/one-shot-migrations.json'), 'utf8'));
  const registry = oneShotFile.one_shot;
  if (!registry || typeof registry !== 'object') throw new Error('STOPPED: supabase/baselines/one-shot-migrations.json has no one_shot list');
  const oneShots = new Set(Object.keys(registry));
  const allSql = readdirSync(migDir).filter((n) => n.endsWith('.sql'));
  const badNames = allSql.filter((n) => n > highWater && !NAME.test(n.slice(0, -4)));
  if (badNames.length) throw new Error(`STOPPED before applying anything: badly named migration file(s): ${badNames.join(', ')} (<14-digit stamp>_<lower_snake>.sql)`);
  const files = allSql.filter((n) => NAME.test(n.slice(0, -4)));
  const fileBytes = (stem) => readFileSync(path.join(migDir, `${stem}.sql`));
  if (expectedRef === STAGING_REF) {
    const stems = files.map((file) => file.slice(0, -4));
    const read = (stem) => fileBytes(stem).toString('utf8');
    stagingLiquidDensityMigration(stems, read, oneShots);
    stagingStockSplitMigration(stems, read, oneShots);
  }
  const postBaseline = (n) => NAME.test(n) && n.slice(0, 14) > highWater && files.includes(`${n}.sql`);
  const work = mkdtempSync(path.join(tmpdir(), 'db-apply-'));

  // Every check runs before anything is written.
  const stored = new Map(query(dbUrl, "SELECT name || '|' || coalesce(encode(sha256(convert_to(statements[1], 'UTF8')), 'hex'), '') FROM supabase_migrations.schema_migrations")
    .map((l) => [l.slice(0, l.lastIndexOf('|')), l.slice(l.lastIndexOf('|') + 1)]));
  // Staging only: a restamped file's old name already ran here, so its row is renamed, not run again.
  const postFiles = new Map(files.map((n) => n.slice(0, -4)).filter((n) => n.slice(0, 14) > highWater).map((n) => [n, sha256(fileBytes(n))]));
  // sha256 of a migration file as this branch held it just before it left (needs full history), or null.
  // Staging's own first-parent line: the PR's merge commit, diffed against staging, so an edit on the PR
  // branch before the delete, or a restamp made inside a merge, still reads what staging ran (attack run, #1837).
  // The same change must add the new file (it is in that commit and not in its first parent).
  const deleted = (from, to) => {
    const [p, q] = [from, to].map((n) => `supabase/migrations/${n}.sql`);
    const git = (...a) => execFileSync('git', a, { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] });
    const has = (ref) => { try { git('cat-file', '-e', ref); return true; } catch { return false; } };
    try {
      const c = git('log', '-1', '--first-parent', '-m', '--format=%H', '--diff-filter=D', 'HEAD', '--', p).toString().trim().split('\n')[0];
      if (!c || !has(`${c}:${q}`) || has(`${c}^:${q}`)) return null;
      return sha256(git('show', `${c}^:${p}`));
    } catch { return null; }
  };
  const restamps = renameRestamps ? planRestamps({ stored, files: postFiles, highWater, deleted }) : [];
  // Always checked: without RENAME_RESTAMPS nothing is renamed, so anything restamp-like blocks (Luna, #1837).
  const unmatched = unmatchedRestamps({ stored, files: postFiles, highWater, restamps });
  if (unmatched.length) throw new Error(`STOPPED before applying anything: ${unmatched.join(', ')} look(s) like a restamp or copy of a migration this database already ran, but no clean restamp matches (the SQL differs from what ran here, the old row holds no SQL, git shows no delete of the old file with these bytes, the new stamp is older, or more than one file or row could match), so it would run a second time. Restamp with the exact same bytes, one file per migration, in one commit. A row holding no SQL: put the old file back for one staging run (BACKFILL fills the row), then restamp again.`);
  const ledgerNames = new Set([...stored.keys(), ...restamps.map((r) => r.to)]);
  // Applied files must still be what was applied. postBaseline needs the file, so a restamped row's old
  // name (its file is gone) is skipped here and renamed below.
  const edited = [...stored].filter(([n, h]) => h && postBaseline(n) && sha256(fileBytes(n)) !== h).map(([n]) => n);
  if (edited.length) throw new Error(`STOPPED: these applied migrations no longer match the ledger (edited after they ran): ${edited.join(', ')}`);
  for (const stem of stagingRecordOnly({ ref: expectedRef, ledgerNames, files: postFiles })) oneShots.add(stem);
  const { steps, outOfOrder } = planMigrations({ files, highWater, ledgerNames, oneShots, allowOutOfOrder });
  if (outOfOrder.length && !allowOutOfOrder) {
    throw new Error(`STOPPED: these files are older than the newest migration already applied, so they would run out of order: ${outOfOrder.join(', ')}. Restamp them (npm run next-migration-stamp).`);
  }
  for (const stem of outOfOrder) console.log(`::warning::${stem} is older than the newest migration on this database; applying it now, after the newer ones (staging only).`);
  // Staging rows written by catchup-staging.sh carry no statements; give rows after the baseline the
  // file text once (baseline rows came from the restored dump, not these files). Never on live.
  const bare = backfill ? [...stored].filter(([n, h]) => !h && postBaseline(n)).map(([n]) => n) : [];
  const problems = [
    ...steps.flatMap(({ stem, run }) => fileProblems(stem, fileBytes(stem), { forRun: run })),
    ...bare.flatMap((stem) => fileProblems(stem, fileBytes(stem), { forRun: false })),
  ];
  if (problems.length) throw new Error(`STOPPED before applying anything: ${problems.join('; ')}`);
  const stops = oneShotStops({ steps, ref: expectedRef, holds: (sql) => query(dbUrl, `BEGIN READ ONLY; SELECT CASE WHEN (${sql}) IS NOT FALSE THEN 1 ELSE 0 END; ROLLBACK;`)[0] !== '0' });
  if (stops.length) throw new Error(`STOPPED before applying anything: ${stops.join('; ')}`);

  if (restamps.length) {
    const f = path.join(work, 'restamps.sql');
    writeFileSync(f, restampSql(restamps));
    runFile(dbUrl, f);
    for (const r of restamps) console.log(`restamped ${r.from} -> ${r.to}  (same SQL, sha256 ${r.sha.slice(0, 12)}; ledger row renamed, not run again)`);
  }

  for (const stem of bare) {
    const text = fileBytes(stem).toString('utf8');
    const tag = dollarTag(text);
    const f = path.join(work, `backfill-${stem}.sql`);
    writeFileSync(f, `UPDATE supabase_migrations.schema_migrations SET statements = ARRAY[${tag}${text}${tag}] WHERE name = '${stem}' AND statements[1] IS NULL;\n`);
    runFile(dbUrl, f);
    const back = query(dbUrl, `SELECT encode(sha256(convert_to(statements[1], 'UTF8')), 'hex') FROM supabase_migrations.schema_migrations WHERE name = '${stem}'`);
    if (back[0] !== sha256(fileBytes(stem))) throw new Error(`HASH MISMATCH after backfilling ${stem}`);
  }
  if (bare.length) console.log(`backfilled statements on ${bare.length} older ledger rows (hash-checked)`);

  for (const { stem, run } of steps) {
    const buf = fileBytes(stem);
    const text = buf.toString('utf8');
    const sha = sha256(buf);
    const wrapper = path.join(work, `${stem}.sql`);
    if (run && isNoTransaction(text)) {
      try {
        runFile(dbUrl, path.join(migDir, `${stem}.sql`), { retry: false });
      } catch (e) {
        throw new Error(`${stem} ran outside a transaction and failed: whatever ran before the error stays; repair by hand before the next run. ${e.message}`);
      }
      writeFileSync(wrapper, wrapperSql({ stem, text, run: false, sha }));
      try {
        runFile(dbUrl, wrapper);
      } catch (e) {
        throw new Error(`${stem} ran (outside a transaction) but its ledger row failed: record it by hand before the next run, or it runs again. ${e.message}`);
      }
    } else {
      writeFileSync(wrapper, wrapperSql({ stem, text, run, sha, targetRef: expectedRef }));
      runFile(dbUrl, wrapper);
    }
    const after = query(dbUrl, `SELECT encode(sha256(convert_to(statements[1], 'UTF8')), 'hex') FROM supabase_migrations.schema_migrations WHERE name = '${stem}'`);
    if (after.length !== 1 || after[0] !== sha) throw new Error(`HASH MISMATCH for ${stem}: ledger ${after.join(',') || 'missing'}, file ${sha}`);
    console.log(`${run ? 'applied' : 'recorded (not run)'} ${stem}  sha256 ${sha.slice(0, 12)} ok`);
    execFileSync('sleep', ['1']); // versions are the apply second; keep them unique
  }
  if (steps.length) psql(dbUrl, ['-c', "NOTIFY pgrst, 'reload schema';"]);
  console.log(`DB_APPLY_DONE ${expectedRef}: ${steps.length} migration(s)${restamps.length ? `, ${restamps.length} restamp(s)` : ''}`);
}

// Read-only: compares the target's ledger with the repo's files and fails on any drift.
// report = true: list drift as warnings and pass (used until the first report has been reviewed).
function drift({ dbUrl, expectedRef, repo, report }) {
  const refused = refuseTarget(dbUrl, expectedRef);
  if (refused) throw new Error(`REFUSED: ${refused}`);
  const migDir = path.join(repo, 'supabase', 'migrations');
  const highWater = JSON.parse(readFileSync(path.join(repo, 'supabase/baselines/manifest.json'), 'utf8')).migrations_high_water;
  const oneShots = new Set(Object.keys(JSON.parse(readFileSync(path.join(repo, 'supabase/baselines/one-shot-migrations.json'), 'utf8')).one_shot ?? {}));
  const files = new Map(readdirSync(migDir).filter((n) => n.endsWith('.sql') && NAME.test(n.slice(0, -4)))
    .map((n) => [n.slice(0, -4), sha256(readFileSync(path.join(migDir, n)))]));
  const stored = new Map(query(dbUrl, "SELECT name || '|' || coalesce(encode(sha256(convert_to(statements[1], 'UTF8')), 'hex'), '') FROM supabase_migrations.schema_migrations")
    .map((l) => [l.slice(0, l.lastIndexOf('|')), l.slice(l.lastIndexOf('|') + 1)]));
  const { noFile, changed, notApplied } = ledgerDrift({ stored, files, highWater, oneShots });
  const level = report ? 'warning' : 'error';
  for (const n of noFile) console.log(`::${level}::${n} is in the ledger but has no migration file (applied outside the repo, e.g. the SQL Editor, or renamed after it ran)`);
  for (const n of changed) console.log(`::${level}::${n} was edited after it ran (ledger text and file differ)`);
  for (const n of notApplied) console.log(`::warning::${n} has a file but isn't applied on ${expectedRef} yet`);
  console.log(`DB_DRIFT ${expectedRef}: ${noFile.length} without a file, ${changed.length} changed, ${notApplied.length} not applied`);
  return !report && (noFile.length || changed.length) ? 1 : 0;
}

// Lines only on one side of two schema fingerprints (.github/scripts/schema-fingerprint.sql).
export function schemaDiff(target, rebuilt) {
  const [t, r] = [new Set(target), new Set(rebuilt)];
  return { onlyTarget: target.filter((l) => !r.has(l)), onlyRebuilt: rebuilt.filter((l) => !t.has(l)) };
}

// The target's public schema must equal one rebuilt from the repo (baseline + migrations): catches
// SQL Editor changes that left no ledger row. Read-only on the target; the rebuilt DB must be local.
function schema({ dbUrl, expectedRef, rebuiltUrl, report }) {
  const refused = refuseTarget(dbUrl, expectedRef);
  if (refused) throw new Error(`REFUSED: ${refused}`);
  if (urlRef(rebuiltUrl ?? '') !== 'local') throw new Error('REBUILT_DB_URL must be the local rebuilt database');
  const sql = readFileSync(new URL('./schema-fingerprint.sql', import.meta.url), 'utf8');
  const [target, rebuilt] = [query(dbUrl, sql), query(rebuiltUrl, sql)];
  if (!rebuilt.length || !target.length) throw new Error('a schema fingerprint came back empty');
  const { onlyTarget, onlyRebuilt } = schemaDiff(target, rebuilt);
  const level = report ? 'warning' : 'error';
  const show = (lines, where) => {
    for (const l of lines.slice(0, 100)) console.log(`::${level}::${where}: ${l.slice(0, 400)}`);
    if (lines.length > 100) console.log(`::${level}::...and ${lines.length - 100} more ${where}`);
  };
  show(onlyTarget, `on ${expectedRef}, not in the migration files`);
  show(onlyRebuilt, `in the migration files, not on ${expectedRef}`);
  console.log(`DB_SCHEMA ${expectedRef}: ${target.length} objects, ${onlyTarget.length} only on ${expectedRef}, ${onlyRebuilt.length} only in the files`);
  return !report && (onlyTarget.length || onlyRebuilt.length) ? 1 : 0;
}

const commands = {
  // env: DB_URL, TARGET_REF, REBUILT_DB_URL (from rebuild-schema.sh); SCHEMA_MODE=report warns only. Read-only.
  schema() {
    return schema({ dbUrl: process.env.DB_URL, expectedRef: process.env.TARGET_REF ?? '', rebuiltUrl: process.env.REBUILT_DB_URL, report: process.env.SCHEMA_MODE === 'report' });
  },
  // env: DB_URL, TARGET_REF. Read-only.
  drift() {
    return drift({ dbUrl: process.env.DB_URL, expectedRef: process.env.TARGET_REF ?? '', repo: process.cwd(), report: process.env.DRIFT_MODE === 'report' });
  },
  // env: DB_URL, TARGET_REF; optional BACKFILL=1, ALLOW_OUT_OF_ORDER=1 and RENAME_RESTAMPS=1 (staging only)
  apply() {
    const expectedRef = process.env.TARGET_REF ?? '';
    apply({ dbUrl: process.env.DB_URL, expectedRef, repo: process.cwd(), backfill: process.env.BACKFILL === '1', allowOutOfOrder: process.env.ALLOW_OUT_OF_ORDER === '1', renameRestamps: process.env.RENAME_RESTAMPS === '1' });
    return 0;
  },
  // usage: db-apply.mjs stamp-check <base ref>
  'stamp-check'([baseRef]) {
    const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).split('\n').filter(Boolean);
    const names = (lines) => lines.map((l) => path.basename(l)).filter((n) => n.endsWith('.sql'));
    const diff = (filter) => names(git('diff', '--no-renames', '--name-only', `--diff-filter=${filter}`, `${baseRef}...HEAD`, '--', 'supabase/migrations'));
    const added = diff('A');
    // A back-merge into staging brings main's files as-is: same content as on main = already checked there.
    const blob = (ref, f) => { try { return execFileSync('git', ['rev-parse', `${ref}:supabase/migrations/${f}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; } };
    const mainRef = baseRef.endsWith('/staging') ? baseRef.replace(/\/staging$/, '/main') : null;
    const onMain = mainRef ? added.filter((f) => { const m = blob(mainRef, f); return m !== null && m === blob('HEAD', f); }) : [];
    const show = (ref, file) => { try { return JSON.parse(execFileSync('git', ['show', `${ref}:${file}`], { encoding: 'utf8' })); } catch { return null; } };
    const [oBase, oHead] = [show(baseRef, 'supabase/baselines/one-shot-migrations.json'), show('HEAD', 'supabase/baselines/one-shot-migrations.json')];
    // Mason's restamp: the same bytes under a newer stamp is not an edit (stampProblems still wants the new stamp newest).
    const mergeBase = git('merge-base', baseRef, 'HEAD')[0];
    const moved = migrationChanges({
      toStaging: mainRef !== null,
      removedOrEdited: diff('MDT'),
      deleted: diff('D'),
      added,
      baseBlob: (f) => blob(mergeBase, f),
      headBlob: (f) => blob('HEAD', f),
      onMain: (f) => blob(mainRef, f) !== null,
      oneShotsBase: oBase?.one_shot ?? {},
      oneShotsHead: oHead?.one_shot ?? {},
    });
    const problems = stampProblems({
      added,
      onMain,
      changed: moved.changed,
      base: names(git('ls-tree', '--name-only', `${baseRef}:supabase/migrations`)),
      head: names(git('ls-tree', '--name-only', 'HEAD:supabase/migrations')),
      mainFiles: mainRef ? names(git('ls-tree', '--name-only', `${mainRef}:supabase/migrations`)) : [],
      intoStaging: Boolean(mainRef),
      sha: (f) => sha256(readFileSync(path.join('supabase/migrations', f))),
    });
    problems.push(...moved.problems);
    // The baseline high-water and the one-shot list decide what runs: they move only on purpose.
    const [mBase, mHead] = [show(baseRef, 'supabase/baselines/manifest.json'), show('HEAD', 'supabase/baselines/manifest.json')];
    if (!/^\d{14}$/.test(mHead?.migrations_high_water ?? '')) problems.push('supabase/baselines/manifest.json: missing or invalid migrations_high_water');
    if (mBase && mHead && mBase.migrations_high_water !== mHead.migrations_high_water) problems.push(`supabase/baselines/manifest.json: migrations_high_water changed (${mBase.migrations_high_water} -> ${mHead.migrations_high_water}); that skips every file below it, so it needs a new baseline, not a PR`);
    const oneShots = oHead?.one_shot && typeof oHead.one_shot === 'object' && !Array.isArray(oHead.one_shot) ? oHead.one_shot : null;
    if (!oneShots) problems.push('supabase/baselines/one-shot-migrations.json: missing or invalid one_shot list');
    // A one-shot is only recorded, never run, so only its encoding is checked (as apply does).
    problems.push(...added.flatMap((f) => {
      const stem = f.replace(/\.sql$/, '');
      return fileProblems(stem, readFileSync(path.join('supabase/migrations', f)), { forRun: !Object.hasOwn(oneShots ?? {}, stem) });
    }));
    problems.push(...oneShotListProblems({ base: oBase?.one_shot ?? {}, head: oneShots ?? {}, added, pairs: moved.pairs }));
    for (const p of problems) console.log(`::error::${p}`);
    return problems.length ? 1 : 0;
  },
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [name, ...args] = process.argv.slice(2);
  try {
    process.exit(commands[name] ? await commands[name](args) : (console.error(`unknown command ${name}`), 2));
  } catch (e) {
    console.log(`::error::${e.message.split('\n')[0]}`);
    console.error(e.message);
    process.exit(1);
  }
}
