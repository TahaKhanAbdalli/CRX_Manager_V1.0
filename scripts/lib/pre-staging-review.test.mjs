import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  PRE_STAGING_FORMAT,
  preStagingLine,
  preStagingProofCovers,
  preStagingProofFile,
  sqlHash,
} from './pre-staging-review.mjs';

const now = Date.parse('2026-12-15T12:00:00Z');
const sql = 'select 1;\r\n';
const proof = (over = {}) => ({ format: PRE_STAGING_FORMAT, verdict: 'clean', queryHash: sqlHash(sql), timestamp: '2026-12-14T12:00:00Z', ...over });
const file = { filename: 'supabase/migrations/20270429001200_x.sql', sql };

assert.equal(sqlHash('a\r\nb'), sqlHash('a\nb'), 'CRLF and LF hash the same');
assert.ok(preStagingProofCovers(proof(), sqlHash(sql), now));
assert.ok(!preStagingProofCovers(proof({ queryHash: 'other' }), sqlHash(sql), now), 'other bytes');
assert.ok(!preStagingProofCovers(proof({ verdict: 'blockers' }), sqlHash(sql), now), 'not clean');
assert.ok(!preStagingProofCovers(proof({ format: 'crx-apply/v1' }), sqlHash(sql), now), 'wrong format');
assert.ok(!preStagingProofCovers(proof({ timestamp: '2026-12-01T00:00:00Z' }), sqlHash(sql), now), 'older than 7 days');
assert.ok(!preStagingProofCovers(proof({ timestamp: 'garbage' }), sqlHash(sql), now), 'bad time');

const dir = mkdtempSync(path.join(tmpdir(), 'pre-staging-test-'));
try {
  assert.match(preStagingLine([file], [dir], now), /MISSING - NOT READY: supabase\/migrations\/20270429001200_x\.sql/);
  writeFileSync(preStagingProofFile(dir, 'x'), JSON.stringify(proof()));
  assert.match(preStagingLine([file], [dir], now), /CLEAN for 1 migration/);
  // A restamp keeps the bytes, so the same proof still covers it.
  assert.match(preStagingLine([{ ...file, filename: 'supabase/migrations/20270430000000_x.sql' }], [dir], now), /CLEAN/);
  // Edited SQL is not covered.
  assert.match(preStagingLine([{ ...file, sql: 'select 2;' }], [dir], now), /MISSING/);
} finally { rmSync(dir, { recursive: true, force: true }); }

assert.equal(preStagingLine([{ filename: 'src/a.ts' }], [], now), null, 'no migration, no line');
assert.match(preStagingLine([{ filename: 'supabase/migrations/1_x.sql', sql: null }], [], now), /MISSING/, 'unreadable SQL counts as unreviewed');
console.log('pre-staging-review tests passed');
