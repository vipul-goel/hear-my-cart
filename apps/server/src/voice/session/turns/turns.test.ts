import { describe, expect, it } from 'vitest';

import type { Turn } from '../types.js';
import { createTurnSerialiser } from './turns.js';

function abortName(turn: Turn): unknown {
  const reason: unknown = turn.signal.reason;
  return reason instanceof Error ? reason.name : undefined;
}

describe('[T12] turn serialiser', () => {
  it('[T12] starts with no live turn and counts turn ids up from one', () => {
    const turns = createTurnSerialiser();
    expect(turns.current()).toBeNull();
    const first = turns.begin();
    const second = turns.begin();
    expect(first.id).toBe(1);
    expect(second.id).toBe(2);
    expect(turns.current()).toBe(second);
  });

  it('[T12] a later turn invalidates the earlier one: it can no longer act', () => {
    const turns = createTurnSerialiser();
    const first = turns.begin();
    expect(first.isCurrent()).toBe(true);
    const second = turns.begin();

    let ran = 0;
    expect(first.act(() => (ran += 1))).toBe(false);
    expect(first.isCurrent()).toBe(false);
    expect(first.signal.aborted).toBe(true);
    expect(abortName(first)).toBe('AbortError');
    expect(second.act(() => (ran += 10))).toBe(true);
    expect(ran).toBe(10);
  });

  it('[T12] an interruption, a pause or a reset invalidates the live turn without starting one', () => {
    for (const reason of ['interruption', 'pause', 'reset'] as const) {
      const turns = createTurnSerialiser();
      const turn = turns.begin();
      turns.invalidate(reason);
      expect(turns.current()).toBeNull();
      expect(turn.isCurrent()).toBe(false);
      expect(turn.signal.aborted).toBe(true);
      expect(turn.act(() => undefined)).toBe(false);
      expect(String((turn.signal.reason as Error).message)).toContain(reason);
      // A new turn can start after these.
      expect(turns.begin().isCurrent()).toBe(true);
    }
  });

  it('[T12] invalidating with no live turn does nothing', () => {
    const turns = createTurnSerialiser();
    expect(() => turns.invalidate('interruption')).not.toThrow();
    expect(turns.current()).toBeNull();
  });

  it('[T12] after the call ended every new turn is born invalidated', () => {
    const turns = createTurnSerialiser();
    const live = turns.begin();
    turns.invalidate('callEnded');
    expect(live.signal.aborted).toBe(true);
    const late = turns.begin();
    expect(late.isCurrent()).toBe(false);
    expect(late.signal.aborted).toBe(true);
    expect(late.act(() => undefined)).toBe(false);
    expect(turns.current()).toBeNull();
  });

  it('[T12] runs an action through the runner it was given, only while current', () => {
    const order: string[] = [];
    const turns = createTurnSerialiser({
      run: (action) => {
        order.push('runner');
        action();
      },
    });
    const turn = turns.begin();
    expect(turn.act(() => order.push('action'))).toBe(true);
    turns.invalidate('pause');
    expect(turn.act(() => order.push('late'))).toBe(false);
    expect(order).toEqual(['runner', 'action']);
  });

  it('[T12] a turn invalidated inside its own action stops being current at once', () => {
    const turns = createTurnSerialiser();
    const turn = turns.begin();
    let currentInside: boolean | null = null;
    turn.act(() => {
      turns.invalidate('interruption');
      currentInside = turn.isCurrent();
    });
    expect(currentInside).toBe(false);
  });
});
