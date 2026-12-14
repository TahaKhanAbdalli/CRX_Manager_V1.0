import { beforeEach, describe, expect, it } from 'vitest';
import { findFinishedOrder, markDraftFinished, plainId } from './newOrderIntent';

describe('plainId (finished-sale marker)', () => {
  beforeEach(() => window.localStorage.clear());

  it('keeps a database id exactly', () => {
    const id = '3f2b9c1e-8a47-4d0b-b6e5-0123456789ab';
    expect(plainId(id)).toBe(id);
    expect(plainId(id.toUpperCase())).toBe(id.toUpperCase());
    markDraftFinished('draft-1', id);
    expect(findFinishedOrder('draft-1')).toBe(id);
  });

  it('drops anything that is not an id character', () => {
    expect(plainId('order_5 <x>"')).toBe('order_5x');
  });
});
