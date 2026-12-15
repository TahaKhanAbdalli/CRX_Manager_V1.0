import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const sql = readFileSync(new URL('../supabase/migrations/20270430120000_quote_first_send_check.sql', import.meta.url), 'utf8');
const body = sql.split('$function$')[1].replace(/\r/g, '');
test('first send rejects an unknown nonblank rate unit using the line-write guard lookup', () => {
  assert.match(body, /WHEN COALESCE\(\(i->>'actual_rate'\)::numeric, 0\) > 0 AND NOT EXISTS\s*\(SELECT 1 FROM (?:public\.)?unit_conversions u WHERE lower\(u.unit\) = lower\(i->>'rate_unit'\)\)\s*THEN 'has an unknown rate unit; pick a unit from the list'/);
});
test('postflight and rollback pin the exact trigger body', () => {
  const md5 = createHash('md5').update(body).digest('hex');
  assert.ok(sql.includes(`= '${md5}'`));
  const reverse = readFileSync(new URL('./smoke/quote-first-send-check-reverse.sql', import.meta.url), 'utf8');
  assert.ok(reverse.includes(`= '${md5}'`));
});
