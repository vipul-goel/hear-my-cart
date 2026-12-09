/*
 * Reset of a lane, written from the pairing and session rules of the specification: codes,
 * reservations, offers and links belong to one basket generation. After Reset none of them works,
 * and an old call cannot reach the next shopper's basket. One Reset is one announcement: the
 * lane's, to the call linked to the old generation, which then loses its link without a word.
 */
import type { LanePairingStatus, PairingOfferId } from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import type { PairingAction } from '../../../src/pairing/api.js';
import {
  BASKET_A,
  CALL_ONE,
  CALL_TWO,
  LANE_A,
  LANE_B,
  PairingHarness,
  announcementsIn,
  effectsOf,
  expectApplied,
  expectNoChange,
  linksIn,
} from './pairing-harness.js';
import { CheckoutRouter, expectStepApplied } from './router-harness.js';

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
      { type: 'issueCode', lane: LANE_A, generation: 1, requests: h.clearCheck(LANE_A) } as const,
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
    // Pairing's Reset step ends the link without a word: the lane's Reset step is the one
    // announcement of the reset to that call.
    expect(announcementsIn(effectsOf(reset))).toEqual([]);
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

describe('[T01] [T14] Reset across the lane, the request book and pairing', () => {
  test.each(['SCANNING', 'READY'] as const)(
    '[T01] [T14] Reset from %s with a linked call: the call hears laneEnded (laneReset) exactly once, from the lane, and then its link ends without a word',
    (from) => {
      const r = new CheckoutRouter();
      r.openLane(LANE_A);
      r.loadSample(LANE_A);
      r.link(LANE_A, CALL_ONE);
      if (from === 'READY') expectStepApplied(r.ready(LANE_A), 'Ready');
      const old = r.scope(LANE_A);
      const mark = r.mark();

      expectStepApplied(r.reset(LANE_A), 'Reset');

      expect(r.steps(mark)).toEqual([
        ['lane', 'reset'],
        ['requests', 'terminate'],
        ['pairing', 'laneReset'],
      ]);
      expect(r.callEntries(CALL_ONE, mark)).toEqual([
        {
          kind: 'heard',
          callHandle: CALL_ONE,
          announcement: { kind: 'laneEnded', reason: 'laneReset' },
          to: { kind: 'basket', ...old },
          by: 'lane',
          action: 'reset',
        },
        { kind: 'link', callHandle: CALL_ONE, link: null, by: 'pairing', action: 'laneReset' },
      ]);
      // One reset, one announcement: nothing else was said by any module, to any call.
      expect(r.said(mark)).toHaveLength(1);
      expect(r.callPairing(CALL_ONE)).toMatchObject({ state: 'unpaired', lane: null });

      // The next shopper's call hears the new generation; the old call hears nothing more.
      r.loadSample(LANE_A);
      r.link(LANE_A, CALL_TWO);
      const later = r.mark();
      expectStepApplied(r.ready(LANE_A), 'Ready on the new generation');
      expect(r.heard(later).map((entry) => [entry.callHandle, entry.announcement])).toEqual([
        [CALL_TWO, { kind: 'basketReady' }],
      ]);
      expect(r.callEntries(CALL_ONE, mark)).toHaveLength(2);
    },
  );

  test.each<LanePairingStatus>(['idle', 'issued', 'reserved', 'confirmed'])(
    '[T01] [T14] Reset with no linked call (pairing %s): no call hears laneEnded',
    (status) => {
      const r = new CheckoutRouter();
      r.openLane(LANE_A);
      r.openLane(LANE_B);
      r.loadSample(LANE_A);
      // A call linked to another lane, which must hear nothing of lane A.
      r.link(LANE_B, CALL_TWO);
      if (status !== 'idle') {
        const code = r.code(LANE_A);
        if (status !== 'issued') {
          expectStepApplied(r.pair({ type: 'enterCode', callHandle: CALL_ONE, code }), 'The entry');
        }
        if (status === 'confirmed') {
          expectStepApplied(r.pair({ type: 'shopperConfirm', callHandle: CALL_ONE }), 'Confirm');
        }
      }
      expect(r.lanePairing(LANE_A).status).toBe(status);
      const old = r.scope(LANE_A);
      const mark = r.mark();

      expectStepApplied(r.reset(LANE_A), 'Reset');

      // The lane's one announcement went to the old generation, where no call was linked.
      expect(r.said(mark).filter((entry) => entry.announcement.kind === 'laneEnded')).toEqual([
        {
          kind: 'dropped',
          announcement: { kind: 'laneEnded', reason: 'laneReset' },
          to: { kind: 'basket', ...old },
          by: 'lane',
          action: 'reset',
        },
      ]);
      // Only a caller who had confirmed hears anything: that pairing did not complete.
      expect(r.heard(mark).map((entry) => [entry.callHandle, entry.announcement])).toEqual(
        status === 'confirmed' ? [[CALL_ONE, { kind: 'pairingNotCompleted' }]] : [],
      );
      expect(r.linkOf(CALL_ONE)).toBeNull();
      expect(r.linkOf(CALL_TWO)).toEqual({ lane: LANE_B, ...r.scope(LANE_B) });
    },
  );
});
