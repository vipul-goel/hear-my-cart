import { err, ok } from '@hear-my-cart/domain/kernel';
import { describe, expect, it } from 'vitest';

import { KEYPAD_CHARACTER, joinSeparatedDigits } from '../../logging/index.js';
import {
  CALLER_NUMBER,
  CALL_1,
  CALL_2,
  CALL_3,
  CALL_4,
  LANE_A,
  LANE_B,
  OTHER_CALLER_NUMBER,
  PairingRig,
  SCOPE_A,
  SCOPE_B,
  START_MS,
  callHandle,
  expectOk,
  expectUnchanged,
  wrongCode,
} from './test-support.js';

/** No code is open in these tests unless one is issued, so this entry always fails its check. */
const MISS = '000000';

describe('[T01] the per-caller limit on code entries (EC-PAIR-26)', () => {
  it('[T01] by default five entries per caller in ten minutes; the sixth is refused across calls, checking no code and using no attempt', () => {
    const rig = new PairingRig();
    expect(rig.config.rateLimit.pairAttemptsPerWindow).toBe(5);
    expect(rig.config.rateLimit.windowMs).toBe(600_000);
    const caller = rig.pairing.callerKey(CALLER_NUMBER);
    rig.open(LANE_A, SCOPE_A);
    const code = rig.issue(LANE_A);
    const miss = wrongCode(code);
    for (let entry = 0; entry < 3; entry += 1) {
      expect(rig.pairing.enterCode(CALL_1, miss, caller)).toEqual(err('codeNotAccepted'));
    }
    for (let entry = 0; entry < 2; entry += 1) {
      expect(rig.pairing.enterCode(CALL_2, miss, caller)).toEqual(err('codeNotAccepted'));
    }

    // The sixth entry is the right code, on a call with an attempt left: refused unchecked.
    expectUnchanged(rig, () => rig.pairing.enterCode(CALL_2, code, caller), err('rateLimited'));
    expectUnchanged(rig, () => rig.pairing.enterCode(CALL_3, code, caller), err('rateLimited'));
    expect(rig.code(LANE_A)).toBe(code);
    expect(rig.pairing.callPairing(CALL_2).failedAttempts).toBe(2);
    expect(rig.pairing.callPairing(CALL_3).failedAttempts).toBe(0);
  });

  it('[T01] a correct entry counts toward the limit too', () => {
    const rig = new PairingRig();
    const caller = rig.pairing.callerKey(CALLER_NUMBER);
    rig.open(LANE_A, SCOPE_A);
    for (const handle of [CALL_1, CALL_2, CALL_3, CALL_4, callHandle('call-five')]) {
      rig.issue(LANE_A);
      rig.reserve(LANE_A, handle, caller);
      expectOk(rig.pairing.shopperReject(handle), 'shopperReject');
    }
    const code = rig.issue(LANE_A);
    expect(rig.pairing.enterCode(callHandle('call-six'), code, caller)).toEqual(err('rateLimited'));
    expect(rig.pairing.laneView(LANE_A)?.state.status).toBe('issued');
  });

  it('[T01] the limit is kept per caller: other callers are not held back', () => {
    const rig = new PairingRig();
    const caller = rig.pairing.callerKey(CALLER_NUMBER);
    const other = rig.pairing.callerKey(OTHER_CALLER_NUMBER);
    for (let entry = 0; entry < 5; entry += 1) {
      const handle = entry < 3 ? CALL_1 : CALL_2;
      expect(rig.pairing.enterCode(handle, MISS, caller)).toEqual(err('codeNotAccepted'));
    }
    expect(rig.pairing.enterCode(CALL_2, MISS, caller)).toEqual(err('rateLimited'));

    rig.open(LANE_A, SCOPE_A);
    rig.open(LANE_B, SCOPE_B);
    rig.issue(LANE_A);
    rig.issue(LANE_B);
    rig.reserve(LANE_A, CALL_3, other);
    rig.reserve(LANE_B, CALL_4, null);
    expect(rig.pairing.callPairing(CALL_3)).toMatchObject({ state: 'reserved', lane: LANE_A });
    expect(rig.pairing.callPairing(CALL_4)).toMatchObject({ state: 'reserved', lane: LANE_B });
  });

  it('[T01] the window slides: just before ten minutes from an entry it still counts, and at ten minutes it stops counting', () => {
    const rig = new PairingRig();
    const caller = rig.pairing.callerKey(CALLER_NUMBER);
    const enter = (handle: typeof CALL_1, atMs: number) => {
      rig.scheduler.advanceTo(START_MS + atMs);
      return rig.pairing.enterCode(handle, MISS, caller);
    };
    expect(enter(CALL_1, 0)).toEqual(err('codeNotAccepted'));
    expect(enter(CALL_1, 60_000)).toEqual(err('codeNotAccepted'));
    expect(enter(CALL_1, 120_000)).toEqual(err('codeNotAccepted'));
    expect(enter(CALL_2, 180_000)).toEqual(err('codeNotAccepted'));
    expect(enter(CALL_2, 240_000)).toEqual(err('codeNotAccepted'));

    expect(enter(CALL_2, 599_999)).toEqual(err('rateLimited'));
    expect(enter(CALL_2, 600_000)).toEqual(err('codeNotAccepted'));
    expect(rig.pairing.callPairing(CALL_2).failedAttempts).toBe(3);
    expect(enter(CALL_3, 600_000)).toEqual(err('rateLimited'));
    expect(enter(CALL_3, 659_999)).toEqual(err('rateLimited'));
    expect(enter(CALL_3, 660_000)).toEqual(err('codeNotAccepted'));
  });

  it('[T01] the limit and the window come from the configuration', () => {
    const rig = new PairingRig({ env: { PAIR_ATTEMPTS_PER_WINDOW: '2', RATE_WINDOW_MS: '60000' } });
    expect(rig.config.rateLimit).toMatchObject({ pairAttemptsPerWindow: 2, windowMs: 60_000 });
    const caller = rig.pairing.callerKey(CALLER_NUMBER);
    expect(rig.pairing.enterCode(CALL_1, MISS, caller)).toEqual(err('codeNotAccepted'));
    expect(rig.pairing.enterCode(CALL_1, MISS, caller)).toEqual(err('codeNotAccepted'));
    expect(rig.pairing.enterCode(CALL_2, MISS, caller)).toEqual(err('rateLimited'));
    rig.scheduler.advanceBy(59_999);
    expect(rig.pairing.enterCode(CALL_2, MISS, caller)).toEqual(err('rateLimited'));
    rig.scheduler.advanceBy(1);
    expect(rig.pairing.enterCode(CALL_2, MISS, caller)).toEqual(err('codeNotAccepted'));
  });

  it('[T01] entries refused from the call’s own record (attemptsExhausted, callBusy) check no code and do not count', () => {
    const rig = new PairingRig();
    const caller = rig.pairing.callerKey(CALLER_NUMBER);
    rig.open(LANE_A, SCOPE_A);
    const code = rig.issue(LANE_A);
    const miss = wrongCode(code);
    for (let entry = 0; entry < 3; entry += 1) {
      expect(rig.pairing.enterCode(CALL_1, miss, caller)).toEqual(err('codeNotAccepted'));
    }
    expect(rig.pairing.enterCode(CALL_1, code, caller)).toEqual(err('attemptsExhausted'));
    expect(rig.pairing.enterCode(CALL_1, code, caller)).toEqual(err('attemptsExhausted'));
    expect(rig.pairing.enterCode(CALL_2, code, caller)).toEqual(ok(null));
    expect(rig.pairing.enterCode(CALL_2, code, caller)).toEqual(err('callBusy'));
    expect(rig.pairing.enterCode(CALL_2, code, caller)).toEqual(err('callBusy'));
    // Four entries were counted; the fifth is allowed and the sixth is not.
    expect(rig.pairing.enterCode(CALL_3, miss, caller)).toEqual(err('codeNotAccepted'));
    expect(rig.pairing.enterCode(CALL_3, miss, caller)).toEqual(err('rateLimited'));
  });

  it('[T01] callers whose number is withheld share one limit', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    const code = rig.issue(LANE_A);
    const miss = wrongCode(code);
    for (let entry = 0; entry < 5; entry += 1) {
      const handle = entry < 3 ? CALL_1 : CALL_2;
      expect(rig.pairing.enterCode(handle, miss, null)).toEqual(err('codeNotAccepted'));
    }
    expectUnchanged(rig, () => rig.pairing.enterCode(CALL_3, code, null), err('rateLimited'));
    // A caller whose number is known is counted on its own.
    rig.reserve(LANE_A, CALL_4, rig.pairing.callerKey(CALLER_NUMBER));
    expect(rig.pairing.callPairing(CALL_4)).toMatchObject({ state: 'reserved', lane: LANE_A });
  });

  it('[T01] a caller’s key is held only until its window ends; then the caller has the whole limit again', () => {
    const rig = new PairingRig();
    const caller = rig.pairing.callerKey(CALLER_NUMBER);
    expect(rig.pairing.enterCode(CALL_1, MISS, caller)).toEqual(err('codeNotAccepted'));
    expect(rig.scheduler.pendingCount()).toBe(1);
    rig.scheduler.advanceBy(599_999);
    expect(rig.scheduler.pendingCount()).toBe(1);
    rig.scheduler.advanceBy(1);
    expect(rig.scheduler.pendingCount()).toBe(0);
    for (let entry = 0; entry < 5; entry += 1) {
      const handle = entry < 2 ? CALL_1 : CALL_2;
      expect(rig.pairing.enterCode(handle, MISS, caller)).toEqual(err('codeNotAccepted'));
    }
    expect(rig.pairing.enterCode(CALL_3, MISS, caller)).toEqual(err('rateLimited'));
  });

  it('[T01] no log line carries a caller number, a caller key or a code’s digits', () => {
    const rig = new PairingRig({ env: { PAIR_ATTEMPTS_PER_WINDOW: '2' } });
    const key = rig.pairing.callerKey(CALLER_NUMBER);
    const otherKey = rig.pairing.callerKey(OTHER_CALLER_NUMBER);
    rig.open(LANE_A, SCOPE_A);
    rig.open(LANE_B, SCOPE_B);
    const codes = [rig.issue(LANE_A), rig.issue(LANE_B)];
    const miss = wrongCode(...codes);
    expect(rig.pairing.enterCode(CALL_1, miss, key)).toEqual(err('codeNotAccepted'));
    expect(rig.pairing.enterCode(CALL_1, miss, key)).toEqual(err('codeNotAccepted'));
    expect(rig.pairing.enterCode(CALL_1, codes[0] ?? miss, key)).toEqual(err('rateLimited'));
    expect(rig.pairing.enterCode(CALL_2, codes[1] ?? miss, key)).toEqual(err('rateLimited'));
    // Another caller pairs with lane A; a withheld caller leaves lane B's code abandoned.
    rig.reserve(LANE_A, CALL_3, otherKey);
    expectOk(rig.pairing.cashierAccept(LANE_A, 1, rig.confirm(CALL_3, LANE_A)), 'cashierAccept');
    rig.reserve(LANE_B, CALL_4, null);
    expectOk(rig.pairing.callEnded(CALL_4), 'callEnded');
    codes.push(rig.issue(LANE_B));
    rig.scheduler.advanceBy(600_000);
    expectOk(rig.pairing.laneClosed(LANE_A), 'laneClosed');
    expectOk(rig.pairing.laneClosed(LANE_B), 'laneClosed');

    // The two refusals were logged, each with the call's handle, the outcome and the reason only.
    const lines = rig.capture
      .records()
      .map((record) =>
        Object.fromEntries(
          Object.entries(record).filter(([name]) => !['level', 'time'].includes(name)),
        ),
      );
    expect(lines).toEqual([
      {
        call: CALL_1,
        outcome: 'refused',
        reason: 'rateLimited',
        msg: 'pairing code entry refused',
      },
      {
        call: CALL_2,
        outcome: 'refused',
        reason: 'rateLimited',
        msg: 'pairing code entry refused',
      },
    ]);
    const text = rig.capture.textWithoutOwnedNumbers();
    for (const value of [CALLER_NUMBER, OTHER_CALLER_NUMBER, key, otherKey, ...codes]) {
      expect(text).not.toContain(value);
    }
    expect(/[0-9]{4,}/.test(joinSeparatedDigits(text))).toBe(false);
    // The strict check: no digit, star or hash at all outside the logger's own numeric fields.
    expect(rig.capture.textWithoutLoggerNumbers()).not.toMatch(KEYPAD_CHARACTER);
  });
});
