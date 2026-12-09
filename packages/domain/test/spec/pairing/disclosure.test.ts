/*
 * Where a pairing code may appear, written from the privacy rules of the specification: a code is
 * shown only on the issuing cashier's register. No event, announcement, link or refusal carries
 * its digits, nor the digits a caller typed.
 */
import { describe, expect, test } from 'vitest';

import {
  BASKET_A,
  BASKET_B,
  CALL_ONE,
  CALL_THREE,
  CALL_TWO,
  LANE_A,
  LANE_B,
  PairingHarness,
  effectsOf,
  expectApplied,
  expectNoSecrets,
  otherCode,
} from './pairing-harness.js';

describe('[T01] pairing code privacy', () => {
  test('[T01] a code appears only on the register of the lane that issued it: never in an event, announcement, link or refusal', () => {
    const h = new PairingHarness();
    h.openLane(LANE_A, BASKET_A);
    h.openLane(LANE_B, BASKET_B);
    const codeA = h.issue(LANE_A);
    const codeB = h.issue(LANE_B);
    const wrong = otherCode([codeA, codeB]);

    // A wrong entry, a full pairing, a readback rejection, an expiry and a cashier rejection.
    h.expectEntryRefused(CALL_TWO, wrong);
    expectApplied(h.enter(CALL_ONE, codeA), 'The entry on lane A');
    expectApplied(h.confirm(CALL_ONE), 'The confirmation on lane A');
    expectApplied(h.accept(LANE_A), 'The acceptance on lane A');
    expectApplied(h.enter(CALL_TWO, codeB), 'The entry on lane B');
    expectApplied(h.reject(CALL_TWO), 'The readback rejection on lane B');
    const expiring = h.issue(LANE_B);
    h.advanceBy(90_000);
    const rejected = h.issue(LANE_B);
    expectApplied(h.enter(CALL_THREE, rejected), 'The second entry on lane B');
    expectApplied(h.confirm(CALL_THREE), 'The second confirmation on lane B');
    expectApplied(h.cashierReject(LANE_B), 'The cashier rejection on lane B');
    h.dispatch({ type: 'issueCode', lane: LANE_A, generation: 1, requests: h.clearCheck(LANE_A) });
    expectApplied(h.hangUp(CALL_ONE), 'The end of the call on lane A');
    const last = h.issue(LANE_A);
    expectApplied(h.reset(LANE_A, 2), 'Reset of lane A');

    const issued = [codeA, codeB, expiring, rejected, last];
    const secrets = [...issued, wrong];
    const shownOn = new Map<string, Set<string>>();
    for (const entry of h.log) {
      for (const effect of effectsOf(entry.step)) {
        if (effect.type === 'pairingScreen') {
          const shown = effect.screen.kind === 'state' ? effect.screen.code : null;
          if (shown !== null) {
            const lanes = shownOn.get(shown) ?? new Set<string>();
            lanes.add(effect.lane);
            shownOn.set(shown, lanes);
          }
          expectNoSecrets(
            effect.screen.kind === 'offer'
              ? effect
              : { ...effect, screen: { ...effect.screen, code: null } },
            secrets,
            'a register screen outside its code field',
          );
        } else {
          expectNoSecrets(effect, secrets, `a ${effect.type} effect`);
        }
      }
      if (entry.step.outcome === 'rejected') {
        expectNoSecrets(entry.step.reason, secrets, 'a refusal');
      }
    }

    // Every issued code was shown, and only on the register of the lane that issued it.
    for (const code of issued) {
      expect(shownOn.get(code), `the screens showing ${code}`).toEqual(
        new Set([h.issuedOn.get(code)]),
      );
    }
    expect(shownOn.has(wrong)).toBe(false);
  });
});
