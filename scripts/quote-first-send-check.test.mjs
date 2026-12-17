import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const sql = readFileSync(new URL('../supabase/migrations/20270427160400_quote_first_send_check.sql', import.meta.url), 'utf8');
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
test('B7 re-emit (Sol HIGH): postflight and rollback pin the new body; the rollback restores the staging body', () => {
  const reverse = readFileSync(new URL('./smoke/quote-first-send-check-reverse.sql', import.meta.url), 'utf8');
  const md5 = (text) => createHash('md5').update(text.split('$guard$')[1].replace(/\r/g, '')).digest('hex');
  assert.equal(md5(reverse), 'bab68894c218d0b1548d65ab024b8022');
  assert.ok(sql.includes(`= '${md5(sql)}'`) && reverse.includes(`= '${md5(sql)}'`));
  assert.match(sql.split('$guard$')[1], /WHERE COALESCE\(\(public\._rollover_firm_qty_20270417\(NEW\.id\)->>c\.key\)::numeric, 0\) > COALESCE\(r\.value::numeric, 0\)/);
});
test('rollover copy re-emit (Sol HIGH): postflight and rollback pin the new body; the rollback restores the old one', () => {
  const reverse = readFileSync(new URL('./smoke/quote-first-send-check-reverse.sql', import.meta.url), 'utf8');
  const md5 = (text) => createHash('md5').update(text.split('$rollover$')[1].replace(/\r/g, '')).digest('hex');
  assert.equal(md5(reverse), '574248557abac82cdb88594f7030b21f');
  assert.ok(sql.includes(`= '${md5(sql)}'`) && reverse.includes(`= '${md5(sql)}'`));
  assert.match(sql.split('$rollover$')[1], /v_new_acres := ROUND\(CASE WHEN v_per_acre > 0 THEN v_new_tun \/ v_per_acre\s+ELSE v_item\.acres \* v_new_tun \/ v_item_tun END,\s+CASE WHEN v_per_acre > 5000 THEN 12 ELSE 6 END\);/);
  assert.doesNotMatch(sql.split('$rollover$')[1], /units_direct' ELSE/, 'a rate line stays a rate line');
});
