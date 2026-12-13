import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const migration = readFileSync('supabase/migrations/20270426130000_remainder_status_changes_through_rpcs_only.sql', 'utf8')
  .replaceAll('\r\n', '\n');

describe('delivery remainder update policy migration (#3636)', () => {
  // Text checks only; scripts/smoke/prove-remainder-update-access-real-schema.mjs runs the cases on the real schema.
  it('limits direct remainder inserts and updates to admins after pinning the reviewed policies', () => {
    const preflight = migration.indexOf('DO $preflight$');
    const alter = migration.indexOf('ALTER POLICY del_rem_update ON public.delivery_remainders');
    expect(preflight).toBeGreaterThan(-1);
    expect(preflight).toBeLessThan(alter);
    expect(migration).toContain("'2b8f43c7a00b7548793bc3ac1a8ea09d'");
    expect(migration).toMatch(/ALTER POLICY del_rem_update ON public\.delivery_remainders\s+USING \(is_admin\(\)\)\s+WITH CHECK \(is_admin\(\)\);/);
    expect(migration).toContain("'ee7c54839ccebc1970829f682374c2ba'");
    expect(migration).toContain("'8541f0991b28d512dc95b423500ca491'");
    expect(migration).toMatch(/ALTER POLICY del_rem_insert ON public\.delivery_remainders\s+WITH CHECK \(is_admin\(\)\);/);
    expect(alter).toBeLessThan(migration.indexOf('POSTFLIGHT_REMAINDER_WRITE_POLICY_CHANGED'));
    expect(migration).not.toMatch(/(DROP|CREATE) POLICY/);
  });
});
