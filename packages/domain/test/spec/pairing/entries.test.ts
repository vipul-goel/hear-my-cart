/*
 * Code entry on a call, written from the pairing rules of the specification: wrong, expired,
 * consumed, abandoned and reserved codes fail without revealing anything; a call has three
 * attempts; pressing 2 at the store and lane readback voids the code without using an attempt.
 */
import { describe, expect, test } from 'vitest';

import { MAX_PAIRING_ATTEMPTS } from '../../../src/pairing/index.js';
import {
  BASKET_A,
  BASKET_B,
  CALL_ONE,
  CALL_THREE,
  CALL_TWO,
  LANE_A,
  LANE_B,
  PairingHarness,
  START_MS,
  effectsOf,
  expectApplied,
  expectNoChange,
  linksIn,
  must,
  otherCode,
  otherCodes,
  reasonOf,
} from './pairing-harness.js';

/** A harness with lane A open and a code issued on it at `START_MS`. */
function issuedOnLaneA(): { readonly h: PairingHarness; readonly code: string } {
  const h = new PairingHarness();
  h.openLane(LANE_A, BASKET_A);
  return { h, code: h.issue(LANE_A) };
}

describe('[T01] codes that fail', () => {
  test('[T01] a wrong code reserves nothing, reveals nothing and uses one attempt', () => {
    const { h, code } = issuedOnLaneA();

    h.expectEntryRefused(CALL_ONE, otherCode([code]));

    expect(h.call(CALL_ONE).failedAttempts).toBe(1);
    expect(h.lane(LANE_A)).toMatchObject({ status: 'issued', code, call: null });
  });

  test('[T01] a code entered just before 90 seconds is still accepted', () => {
    const { h, code } = issuedOnLaneA();
    h.advanceTo(START_MS + 89_999);

    expectApplied(h.enter(CALL_ONE, code), 'The code entry at 89.999 seconds');

    expect(h.call(CALL_ONE)).toMatchObject({ state: 'reserved', lane: LANE_A, failedAttempts: 0 });
    expect(h.lane(LANE_A)).toMatchObject({ status: 'reserved', call: CALL_ONE });
  });

  test('[T01] a code entered at 90 seconds has expired: it is refused like a wrong code', () => {
    const { h, code } = issuedOnLaneA();
    h.advanceTo(START_MS + 90_000);
    expect(h.lane(LANE_A)).toMatchObject({ status: 'void', voidReason: 'expired', code: null });

    h.expectEntryRefused(CALL_ONE, code);

    expect(h.lane(LANE_A)).toMatchObject({ status: 'void', call: null });
  });

  test.each([90_000, 95_000])(
    '[T01] a code entered %i ms after issue is refused even before its deadline has been delivered',
    (elapsed) => {
      const { h, code } = issuedOnLaneA();

      const step = h.enter(CALL_ONE, code, START_MS + elapsed);

      expect(reasonOf(step)).toBe('codeNotAccepted');
      expect(h.call(CALL_ONE)).toMatchObject({ state: 'unpaired', lane: null, failedAttempts: 1 });
      expect(h.lane(LANE_A).call).toBeNull();
      expect(h.lane(LANE_A).status).not.toBe('reserved');
      expect(linksIn(effectsOf(step))).toEqual([]);
    },
  );

  test('[T01] a consumed code is refused and the pairing that used it is unaffected', () => {
    const h = new PairingHarness();
    h.openLane(LANE_A, BASKET_A);
    const code = h.link(LANE_A, CALL_ONE);
    const linked = h.lane(LANE_A);

    h.expectEntryRefused(CALL_TWO, code);

    expect(h.lane(LANE_A)).toEqual(linked);
    expect(h.call(CALL_ONE)).toMatchObject({ state: 'linked', lane: LANE_A });
  });

  test.each(['reserved', 'confirmed'] as const)(
    '[T01] a hang-up while %s abandons the pairing: the code is void and nothing is linked',
    (status) => {
      const { h, code } = issuedOnLaneA();
      expectApplied(h.enter(CALL_ONE, code), 'The code entry');
      if (status === 'confirmed') expectApplied(h.confirm(CALL_ONE), 'The shopper confirmation');
      const offer = h.offer(LANE_A);
      expect(h.lane(LANE_A).status).toBe(status);

      const step = h.hangUp(CALL_ONE);

      expectApplied(step, 'The hang-up');
      expect(h.lane(LANE_A)).toMatchObject({
        status: 'void',
        voidReason: 'abandoned',
        code: null,
        call: null,
      });
      expect(linksIn(effectsOf(step))).toEqual([]);
      h.expectEntryRefused(CALL_TWO, code);

      // The register can no longer accept the abandoned caller.
      const before = h.book;
      expectNoChange(
        h.dispatch({ type: 'cashierAccept', ...offer }),
        before,
        'An acceptance of an abandoned pairing',
      );
      expect(h.call(CALL_ONE).state).not.toBe('linked');
    },
  );

  test('[T01] a code reserved by one call cannot be used by another; the reservation is unaffected', () => {
    const { h, code } = issuedOnLaneA();
    expectApplied(h.enter(CALL_ONE, code), 'The first call entry');
    const reserved = h.lane(LANE_A);

    h.expectEntryRefused(CALL_TWO, code);

    expect(h.lane(LANE_A)).toEqual(reserved);
    expect(h.call(CALL_ONE)).toMatchObject({ state: 'reserved', lane: LANE_A });

    expectApplied(h.confirm(CALL_ONE), 'The shopper confirmation');
    const confirmed = h.lane(LANE_A);

    h.expectEntryRefused(CALL_THREE, code);

    expect(h.lane(LANE_A)).toEqual(confirmed);
    expect(h.call(CALL_ONE)).toMatchObject({ state: 'confirmed', lane: LANE_A });
  });
});

describe('[T01] attempts', () => {
  test('[T01] after three failed attempts every later entry on the call is attemptsExhausted and changes nothing', () => {
    expect(MAX_PAIRING_ATTEMPTS).toBe(3);
    const { h, code } = issuedOnLaneA();
    const wrong = otherCodes([code], 3);

    wrong.forEach((entry, index) => {
      h.expectEntryRefused(CALL_ONE, entry);
      expect(h.call(CALL_ONE).failedAttempts).toBe(index + 1);
    });

    for (const entry of [code, must(wrong[0], 'a wrong code')]) {
      const before = h.book;
      const step = h.enter(CALL_ONE, entry);
      expect(reasonOf(step)).toBe('attemptsExhausted');
      expectNoChange(step, before, 'An entry after three failures');
    }

    // The call's failures never voided the lane's code: another call can still use it.
    expect(h.lane(LANE_A)).toMatchObject({ status: 'issued', code, call: null });
    expectApplied(h.enter(CALL_TWO, code), 'Another call entering the code');
    expect(h.call(CALL_TWO)).toMatchObject({ state: 'reserved', lane: LANE_A });
  });

  test('[T01] an entry that is not six digits is refused like a wrong code and uses an attempt', () => {
    const { h, code } = issuedOnLaneA();

    ['12345', '1234567', '12a456'].forEach((entry, index) => {
      h.expectEntryRefused(CALL_ONE, entry);
      expect(h.call(CALL_ONE).failedAttempts).toBe(index + 1);
    });

    expect(reasonOf(h.enter(CALL_ONE, code))).toBe('attemptsExhausted');
  });

  test('[T01] an entry from a call that already holds a reservation checks no code and uses no attempt', () => {
    const h = new PairingHarness();
    h.openLane(LANE_A, BASKET_A);
    h.openLane(LANE_B, BASKET_B);
    const codeA = h.issue(LANE_A);
    const codeB = h.issue(LANE_B);
    expectApplied(h.enter(CALL_ONE, codeA), 'The code entry');

    const before = h.book;
    const step = h.enter(CALL_ONE, codeB);

    expect(reasonOf(step)).toBe('callBusy');
    expectNoChange(step, before, 'An entry from a call holding a reservation');
    expect(h.lane(LANE_B)).toMatchObject({ status: 'issued', code: codeB, call: null });
    expect(h.call(CALL_ONE)).toMatchObject({ state: 'reserved', lane: LANE_A, failedAttempts: 0 });
  });

  test('[T01] pressing 2 at the store and lane readback voids the code without using an attempt', () => {
    const { h, code } = issuedOnLaneA();
    expectApplied(h.enter(CALL_ONE, code), 'The code entry');

    const step = h.reject(CALL_ONE);

    expectApplied(step, 'The shopper pressing 2');
    expect(h.lane(LANE_A)).toMatchObject({
      status: 'void',
      voidReason: 'shopperRejected',
      code: null,
      call: null,
    });
    expect(h.call(CALL_ONE)).toMatchObject({ state: 'unpaired', lane: null, failedAttempts: 0 });
    expect(linksIn(effectsOf(step))).toEqual([]);
    h.expectEntryRefused(CALL_TWO, code);
  });
});
