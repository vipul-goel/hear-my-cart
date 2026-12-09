/*
 * Pairing codes, written from the privacy and safety rules of the specification: six digits,
 * unique among open codes even when the random source repeats itself, valid 90 seconds, never
 * reissued automatically after a void, and never issued while the lane is linked to a call.
 */
import {
  BasketIdSchema,
  LaneLabelSchema,
  type LaneLabel,
  type PairingVoidReason,
} from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import { PAIRING_CODE_DIGITS, PAIRING_CODE_VALIDITY_MS } from '../../../src/pairing/index.js';
import {
  BASKET_A,
  BASKET_B,
  CALL_ONE,
  DEFAULT_ACCEPTANCE_MS,
  LANE_A,
  LANE_B,
  PairingHarness,
  START_MS,
  expectApplied,
  expectNoChange,
  reasonOf,
  replayRandom,
} from './pairing-harness.js';

describe('[T01] pairing codes', () => {
  test('[T01] a code is six digits, valid for 90 seconds, and shown on its own lane register', () => {
    expect(PAIRING_CODE_DIGITS).toBe(6);
    expect(PAIRING_CODE_VALIDITY_MS).toBe(90_000);
    const h = new PairingHarness();
    h.openLane(LANE_A, BASKET_A);
    const mark = h.mark();

    const code = h.issue(LANE_A);

    expect(code).toMatch(/^\d{6}$/);
    expect(h.lane(LANE_A)).toMatchObject({
      status: 'issued',
      code,
      codeExpiresAt: START_MS + 90_000,
      call: null,
    });
    expect(h.effectsSince(mark)).toContainEqual({
      type: 'pairingScreen',
      lane: LANE_A,
      generation: 1,
      screen: {
        kind: 'state',
        status: 'issued',
        code,
        codeExpiresAt: START_MS + 90_000,
        voidReason: null,
      },
    });
  });

  test('[T01] open codes on many lanes are all different', () => {
    const h = new PairingHarness();
    const lanes: LaneLabel[] = [];
    for (let index = 0; index < 25; index += 1) {
      const letter = String.fromCharCode(65 + index);
      const lane = LaneLabelSchema.parse(`Lane ${letter}`);
      h.openLane(lane, BasketIdSchema.parse(`basket-lane-${letter.toLowerCase()}`));
      lanes.push(lane);
    }

    const codes = lanes.map((lane) => h.issue(lane));

    expect(new Set(codes).size).toBe(lanes.length);
    for (const code of codes) expect(code).toMatch(/^\d{6}$/);
  });

  test.each(['issued', 'reserved', 'confirmed'] as const)(
    '[T01] with the random source forced to repeat itself, a new code still differs from an open %s code',
    (status) => {
      const h = new PairingHarness();
      h.openLane(LANE_A, BASKET_A);
      h.openLane(LANE_B, BASKET_B);
      const random = replayRandom(41);
      h.random = random.source;

      const codeA = h.issue(LANE_A);
      random.stopRecording();
      if (status !== 'issued') expectApplied(h.enter(CALL_ONE, codeA), 'The code entry');
      if (status === 'confirmed') expectApplied(h.confirm(CALL_ONE), 'The shopper confirmation');
      expect(h.lane(LANE_A).status).toBe(status);

      random.replay();
      const codeB = h.issue(LANE_B);

      // The draws for lane B began by repeating exactly the draws that made lane A's code.
      expect(random.recorded()).toBeGreaterThan(0);
      expect(random.replayed()).toBe(random.recorded());
      expect(codeB).not.toBe(codeA);
      expect(h.lane(LANE_A)).toMatchObject({ status, code: codeA });
    },
  );

  test('[T01] a second code is not issued while one is open on the lane', () => {
    const h = new PairingHarness();
    h.openLane(LANE_A, BASKET_A);
    const code = h.issue(LANE_A);

    const before = h.book;
    const step = h.dispatch({
      type: 'issueCode',
      lane: LANE_A,
      generation: 1,
      requests: h.clearCheck(LANE_A),
    });

    expect(reasonOf(step)).toBe('codeOpen');
    expectNoChange(step, before, 'A second code');
    expect(h.lane(LANE_A).code).toBe(code);
  });

  test('[T01] no code can be issued while the lane is linked to a call', () => {
    const h = new PairingHarness();
    h.openLane(LANE_A, BASKET_A);
    h.link(LANE_A, CALL_ONE);
    expect(h.lane(LANE_A)).toMatchObject({ status: 'linked', code: null, call: CALL_ONE });

    const before = h.book;
    const step = h.dispatch({
      type: 'issueCode',
      lane: LANE_A,
      generation: 1,
      requests: h.clearCheck(LANE_A),
    });

    expect(reasonOf(step)).toBe('callLinked');
    expectNoChange(step, before, 'A code on a linked lane');

    // Once the call ends the lane is idle and the cashier can issue a code again.
    expectApplied(h.hangUp(CALL_ONE), 'The end of the call');
    expect(h.lane(LANE_A)).toMatchObject({ status: 'idle', call: null });
    h.issue(LANE_A);
  });
});

describe('[T01] no automatic reissue', () => {
  const voids: readonly {
    readonly reason: PairingVoidReason;
    readonly make: (h: PairingHarness, code: string) => void;
  }[] = [
    {
      reason: 'expired',
      make: (h) => {
        h.advanceBy(90_000);
      },
    },
    {
      reason: 'shopperRejected',
      make: (h, code) => {
        expectApplied(h.enter(CALL_ONE, code), 'The code entry');
        expectApplied(h.reject(CALL_ONE), 'The shopper pressing 2');
      },
    },
    {
      reason: 'cashierRejected',
      make: (h, code) => {
        expectApplied(h.enter(CALL_ONE, code), 'The code entry');
        expectApplied(h.confirm(CALL_ONE), 'The shopper confirmation');
        expectApplied(h.cashierReject(LANE_A), 'The cashier rejection');
      },
    },
    {
      reason: 'notAccepted',
      make: (h, code) => {
        expectApplied(h.enter(CALL_ONE, code), 'The code entry');
        expectApplied(h.confirm(CALL_ONE), 'The shopper confirmation');
        h.advanceBy(DEFAULT_ACCEPTANCE_MS);
      },
    },
    {
      reason: 'abandoned',
      make: (h, code) => {
        expectApplied(h.enter(CALL_ONE, code), 'The code entry');
        expectApplied(h.hangUp(CALL_ONE), 'The hang-up');
      },
    },
  ];

  test.each(voids)(
    '[T01] after a void ($reason) no new code appears by itself; the cashier can issue one',
    ({ reason, make }) => {
      const h = new PairingHarness();
      h.openLane(LANE_A, BASKET_A);
      const code = h.issue(LANE_A);

      const mark = h.mark();
      make(h, code);

      expect(h.lane(LANE_A)).toMatchObject({ status: 'void', voidReason: reason, code: null });
      h.advanceBy(10 * 60_000);
      expect(h.lane(LANE_A)).toMatchObject({ status: 'void', voidReason: reason, code: null });
      const issuedAgain = h
        .effectsSince(mark)
        .filter(
          (effect) =>
            effect.type === 'pairingScreen' &&
            effect.screen.kind === 'state' &&
            effect.screen.status === 'issued',
        );
      expect(issuedAgain).toEqual([]);

      const next = h.issue(LANE_A);
      expect(h.lane(LANE_A)).toMatchObject({ status: 'issued', code: next });
    },
  );
});
