/*
 * Reset of a lane, written from the pairing and session rules of the specification: codes,
 * reservations, offers and links belong to one basket generation. After Reset none of them works,
 * and an old call cannot reach the next shopper's basket.
 */
import type { PairingOfferId } from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import type { PairingAction } from '../../../src/pairing/api.js';
import {
  BASKET_A,
  CALL_ONE,
  CALL_TWO,
  LANE_A,
  PairingHarness,
  announcementsIn,
  effectsOf,
  expectApplied,
  expectNoChange,
  linksIn,
} from './pairing-harness.js';

/** Cashier actions on lane A naming an offer of the first generation. */
function oldOfferActions(offerId: PairingOfferId): PairingAction[] {
  return [
    { type: 'cashierAccept', lane: LANE_A, generation: 1, offerId },
    { type: 'cashierAccept', lane: LANE_A, generation: 2, offerId },
    { type: 'cashierReject', lane: LANE_A, generation: 1, offerId },
    { type: 'cashierReject', lane: LANE_A, generation: 2, offerId },
  ];
}

describe('[T01] Reset and old generations', () => {
  test("[T01] after Reset, the old generation's code, offer, cashier actions and deadlines change nothing", () => {
    const h = new PairingHarness();
    h.openLane(LANE_A, BASKET_A, 1);
    const oldCode = h.issue(LANE_A);
    expectApplied(h.enter(CALL_ONE, oldCode), 'The code entry');
    expectApplied(h.confirm(CALL_ONE), 'The shopper confirmation');
    const { offerId } = h.offer(LANE_A);
    const oldTimers = h.timersStarted();
    expect(oldTimers.length).toBeGreaterThan(0);

    const reset = h.reset(LANE_A, 2);

    expectApplied(reset, 'Reset');
    expect(h.lane(LANE_A)).toMatchObject({
      status: 'idle',
      generation: 2,
      code: null,
      call: null,
    });
    expect(linksIn(effectsOf(reset)).filter((entry) => entry.link !== null)).toEqual([]);
    expect(h.call(CALL_ONE)).toMatchObject({ state: 'unpaired', lane: null });
    // The shopper had confirmed, so the void tells the caller that pairing did not complete.
    expect(effectsOf(reset)).toContainEqual({
      type: 'announce',
      to: { kind: 'call', callHandle: CALL_ONE },
      announcement: { kind: 'pairingNotCompleted' },
    });

    for (const action of [
      ...oldOfferActions(offerId),
      { type: 'issueCode', lane: LANE_A, generation: 1 } as const,
    ]) {
      const before = h.book;
      expectNoChange(h.dispatch(action), before, `${action.type} from the old generation`);
    }

    h.expectEntryRefused(CALL_TWO, oldCode);
    expect(h.call(CALL_ONE).state).not.toBe('linked');

    // A deadline of the old generation never touches the new generation's code.
    const newCode = h.issue(LANE_A);
    for (const timer of oldTimers) {
      const before = h.book;
      expectNoChange(h.dispatch({ type: 'deadline', timer }), before, 'An old deadline');
    }
    expect(h.lane(LANE_A)).toMatchObject({ status: 'issued', code: newCode, generation: 2 });
  });

  test('[T01] Reset of a linked lane removes the link; the old call cannot reconnect to the new generation', () => {
    const h = new PairingHarness();
    h.openLane(LANE_A, BASKET_A, 1);
    const code = h.issue(LANE_A);
    expectApplied(h.enter(CALL_ONE, code), 'The code entry');
    expectApplied(h.confirm(CALL_ONE), 'The shopper confirmation');
    const { offerId } = h.offer(LANE_A);
    expectApplied(h.accept(LANE_A), 'The cashier acceptance');
    expect(h.call(CALL_ONE).state).toBe('linked');

    const reset = h.reset(LANE_A, 2);

    expectApplied(reset, 'Reset');
    expect(linksIn(effectsOf(reset))).toEqual([{ callHandle: CALL_ONE, link: null }]);
    expect(announcementsIn(effectsOf(reset))).toContainEqual({
      kind: 'laneEnded',
      reason: 'laneReset',
    });
    expect(h.call(CALL_ONE).state).not.toBe('linked');
    expect(h.lane(LANE_A)).toMatchObject({ status: 'idle', generation: 2, call: null });

    for (const action of oldOfferActions(offerId)) {
      const before = h.book;
      expectNoChange(h.dispatch(action), before, `${action.type} from the old generation`);
    }
    h.expectEntryRefused(CALL_ONE, code);

    // A new code on the new generation is open to a new pairing only.
    const next = h.issue(LANE_A);
    expect(h.lane(LANE_A)).toMatchObject({ status: 'issued', code: next, call: null });
    expect(h.call(CALL_ONE).state).not.toBe('linked');
  });
});
