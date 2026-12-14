import { describe, expect, it } from 'vitest';
import { customerRepDefault, isEligibleRep, NO_REP, preparedByName, quoteRepErrorMessage, repOptions, type StaffMember } from './quoteSalesRep';

const rep: StaffMember = { id: 'r1', full_name: 'Rita Rep', role: 'sales_rep', is_active: true };
const admin: StaffMember = { id: 'a1', full_name: 'Ada Admin', role: 'admin', is_active: true };
const gone: StaffMember = { id: 'r2', full_name: 'Gus Gone', role: 'sales_rep', is_active: false };
const office: StaffMember = { id: 'o1', full_name: 'Olive Office', role: 'office', is_active: true };
const staff = [admin, gone, office, rep];

describe('quote sales rep', () => {
  it('only an active sales rep or admin is eligible', () => {
    expect([rep, admin, gone, office, undefined].map(isEligibleRep)).toEqual([true, true, false, false, false]);
  });

  it("defaults to the customer's rep only when eligible", () => {
    expect(customerRepDefault('r1', staff)).toBe('r1');
    expect(customerRepDefault('a1', staff)).toBe('a1');
    expect(customerRepDefault('r2', staff)).toBeNull();
    expect(customerRepDefault('o1', staff)).toBeNull();
    expect(customerRepDefault(null, staff)).toBeNull();
    expect(customerRepDefault('r1', [])).toBeNull();
  });

  it('offers an admin everyone eligible plus the current rep marked inactive', () => {
    expect(repOptions({ staff, currentIds: ['r1', 'r2'], isAdmin: true, self: { id: 'a1', name: 'Ada Admin' } })).toEqual([
      { value: NO_REP, label: 'No sales rep' },
      { value: 'a1', label: 'Ada Admin' },
      { value: 'r2', label: 'Gus Gone (inactive)' },
      { value: 'r1', label: 'Rita Rep' },
    ]);
  });

  it('offers a rep only nobody, themself and the current rep', () => {
    expect(repOptions({ staff, currentIds: [null], isAdmin: false, self: { id: 'r1', name: 'Rita Rep' } }).map((o) => o.value))
      .toEqual([NO_REP, 'r1']);
    expect(repOptions({ staff, currentIds: ['a1'], isAdmin: false, self: { id: 'r1', name: 'Rita Rep' } }).map((o) => o.value))
      .toEqual([NO_REP, 'r1', 'a1']);
    // A rep looking at a colleague who left sees the inactive mark too.
    expect(repOptions({ staff, currentIds: ['r2'], isAdmin: false, self: { id: 'r1', name: 'Rita Rep' } }).at(-1))
      .toEqual({ value: 'r2', label: 'Gus Gone (inactive)' });
  });

  it('prints the rep, else the creator, else nothing', () => {
    const self = { id: 'r1', name: 'Rita Rep' };
    expect(preparedByName('a1', 'r1', staff, self)).toBe('Ada Admin');
    expect(preparedByName(null, 'r2', staff, self)).toBe('Gus Gone');
    expect(preparedByName(null, 'r1', [], self)).toBe('Rita Rep');
    expect(preparedByName(null, null, staff, self)).toBeUndefined();
    // A named rep whose name cannot be read is not replaced by the creator.
    expect(preparedByName('zz', 'r1', staff, self)).toBeUndefined();
  });

  it('maps the three refusals to plain words', () => {
    for (const code of ['QUOTE_REP_NOT_ALLOWED', 'QUOTE_REP_NOT_ELIGIBLE', 'QUOTE_REP_INVALID']) {
      expect(quoteRepErrorMessage({ message: `${code}: detail` })).toMatch(/sales rep|own name/);
    }
    expect(quoteRepErrorMessage({ message: 'QUOTE_STALE_WRITE: x' })).toBeNull();
  });
});
