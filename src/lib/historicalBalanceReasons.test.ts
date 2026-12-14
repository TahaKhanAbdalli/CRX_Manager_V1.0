import { describe, expect, it } from 'vitest';
import { unavailableReasonText } from './historicalBalanceReasons';

describe('unavailableReasonText', () => {
  it('explains a prepayment total that is out of step in plain words', () => {
    expect(unavailableReasonText('PREPAY_BALANCE_DRIFT')).toMatch(/prepayment total is out of step.*Prepay Credits/);
  });
  it('falls back for an unknown code', () => {
    expect(unavailableReasonText('SOMETHING_ELSE')).toBe('later activity changed this balance');
  });
});
