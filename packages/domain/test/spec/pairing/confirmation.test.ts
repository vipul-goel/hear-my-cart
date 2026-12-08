/*
 * Dual confirmation, written from the pairing rules of the specification: the link goes live only
 * after the shopper confirms the store and lane and the cashier then accepts, within the
 * configured acceptance window. Nothing about the basket reaches the call before that.
 */
import { describe, expect, test } from 'vitest';

import {
  BASKET_A,
  BASKET_B,
  CALL_ONE,
  LANE_A,
  LANE_B,
  PairingHarness,
  START_MS,
  announcementsIn,
  expectApplied,
  expectNoChange,
  linksIn,
} from './pairing-harness.js';

/** A harness with lane A open, a code issued, entered by call one and confirmed at `confirmAt`. */
function confirmedOnLaneA(
  acceptanceWindowMs: number,
  confirmAt: number,
): { readonly h: PairingHarness; readonly code: string } {
  const h = new PairingHarness({ acceptanceWindowMs });
  h.openLane(LANE_A, BASKET_A);
  const code = h.issue(LANE_A);
  expectApplied(h.enter(CALL_ONE, code), 'The code entry');
  h.advanceTo(confirmAt);
  expectApplied(h.confirm(CALL_ONE), 'The shopper confirmation');
  return { h, code };
}

const LINK_TO_A = {
  type: 'link',
  callHandle: CALL_ONE,
  link: { lane: LANE_A, basketId: BASKET_A, generation: 1 },
};

describe('[T01] dual confirmation', () => {
  test('[T01] nothing is linked or disclosed until the cashier accepts after the shopper confirms', () => {
    const h = new PairingHarness();
    h.openLane(LANE_A, BASKET_A);
    h.openLane(LANE_B, BASKET_B);
    const laneB = h.lane(LANE_B);
    const code = h.issue(LANE_A);
    const start = h.mark();

    expectApplied(h.enter(CALL_ONE, code), 'The code entry');
    expect(h.call(CALL_ONE)).toMatchObject({ state: 'reserved', lane: LANE_A, failedAttempts: 0 });
    expect(h.lane(LANE_A)).toMatchObject({ status: 'reserved', call: CALL_ONE });

    // The register cannot accept a caller who has not confirmed the store and lane.
    const early = h.offer(LANE_A);
    const before = h.book;
    expectNoChange(
      h.dispatch({ type: 'cashierAccept', ...early }),
      before,
      'An acceptance before the shopper confirmed',
    );

    const confirmMark = h.mark();
    expectApplied(h.confirm(CALL_ONE), 'The shopper confirmation');
    expect(h.call(CALL_ONE)).toMatchObject({ state: 'confirmed', lane: LANE_A });
    expect(h.lane(LANE_A)).toMatchObject({
      status: 'confirmed',
      call: CALL_ONE,
      offerExpiresAt: START_MS + 30_000,
    });
    expect(h.effectsSince(confirmMark)).toContainEqual({
      type: 'pairingScreen',
      lane: LANE_A,
      generation: 1,
      screen: { kind: 'offer', offerId: early.offerId, expiresAt: START_MS + 30_000 },
    });

    const pending = h.effectsSince(start);
    expect(linksIn(pending)).toEqual([]);
    expect(announcementsIn(pending).map((announcement) => announcement.kind)).not.toContain(
      'pairingLinked',
    );
    expect(pending.filter((effect) => effect.type === 'card' || effect.type === 'command')).toEqual(
      [],
    );
    expect(h.call(CALL_ONE).state).not.toBe('linked');

    const acceptMark = h.mark();
    expectApplied(h.accept(LANE_A), 'The cashier acceptance');

    const accepted = h.effectsSince(acceptMark);
    expect(accepted).toContainEqual(LINK_TO_A);
    expect(announcementsIn(accepted).map((announcement) => announcement.kind)).toContain(
      'pairingLinked',
    );
    expect(h.call(CALL_ONE)).toMatchObject({ state: 'linked', lane: LANE_A });
    expect(h.lane(LANE_A)).toMatchObject({ status: 'linked', call: CALL_ONE, code: null });

    // The other lane was never touched, and no screen update went to it.
    expect(h.lane(LANE_B)).toEqual(laneB);
    for (const effect of h.effectsSince(start)) {
      if (effect.type === 'pairingScreen') expect(effect.lane).toBe(LANE_A);
    }
  });

  test.each([30_000, 12_000])(
    '[T01] with an acceptance window of %i ms, an acceptance just before its end links the call',
    (windowMs) => {
      const confirmAt = START_MS + 10_000;
      const { h } = confirmedOnLaneA(windowMs, confirmAt);
      expect(h.lane(LANE_A).offerExpiresAt).toBe(confirmAt + windowMs);

      h.advanceTo(confirmAt + windowMs - 1);
      expect(h.lane(LANE_A).status).toBe('confirmed');
      const mark = h.mark();
      expectApplied(h.accept(LANE_A), 'An acceptance just inside the window');

      expect(linksIn(h.effectsSince(mark))).toEqual([
        { callHandle: CALL_ONE, link: LINK_TO_A.link },
      ]);
      expect(h.call(CALL_ONE).state).toBe('linked');
    },
  );

  test.each([30_000, 12_000])(
    '[T01] at the end of an acceptance window of %i ms the code is void and the caller hears pairing did not complete',
    (windowMs) => {
      const confirmAt = START_MS + 10_000;
      const { h } = confirmedOnLaneA(windowMs, confirmAt);
      const offer = h.offer(LANE_A);
      const mark = h.mark();

      h.advanceTo(confirmAt + windowMs);

      expect(h.lane(LANE_A)).toMatchObject({
        status: 'void',
        voidReason: 'notAccepted',
        code: null,
      });
      expect(h.effectsSince(mark)).toContainEqual({
        type: 'announce',
        to: { kind: 'call', callHandle: CALL_ONE },
        announcement: { kind: 'pairingNotCompleted' },
      });
      expect(h.call(CALL_ONE).state).not.toBe('linked');

      const lateMark = h.mark();
      h.dispatch({ type: 'cashierAccept', ...offer });
      expect(linksIn(h.effectsSince(lateMark))).toEqual([]);
      expect(announcementsIn(h.effectsSince(lateMark)).map((a) => a.kind)).not.toContain(
        'pairingLinked',
      );
      expect(h.call(CALL_ONE).state).not.toBe('linked');
    },
  );

  test.each([30_000, 12_000])(
    '[T01] an acceptance at the end of a %i ms window links nothing even before its deadline has been delivered',
    (windowMs) => {
      const confirmAt = START_MS + 10_000;
      const { h } = confirmedOnLaneA(windowMs, confirmAt);
      const mark = h.mark();

      h.accept(LANE_A, confirmAt + windowMs);

      expect(linksIn(h.effectsSince(mark))).toEqual([]);
      expect(announcementsIn(h.effectsSince(mark)).map((a) => a.kind)).not.toContain(
        'pairingLinked',
      );
      expect(h.call(CALL_ONE).state).not.toBe('linked');
    },
  );

  test('[T01] a cashier rejection voids the code, links nothing and tells the caller pairing did not complete', () => {
    const { h } = confirmedOnLaneA(30_000, START_MS + 10_000);
    const mark = h.mark();

    expectApplied(h.cashierReject(LANE_A), 'The cashier rejection');

    expect(h.lane(LANE_A)).toMatchObject({
      status: 'void',
      voidReason: 'cashierRejected',
      code: null,
      call: null,
    });
    const effects = h.effectsSince(mark);
    expect(effects).toContainEqual({
      type: 'announce',
      to: { kind: 'call', callHandle: CALL_ONE },
      announcement: { kind: 'pairingNotCompleted' },
    });
    expect(linksIn(effects)).toEqual([]);
    // The code matched, so the call used no attempt.
    expect(h.call(CALL_ONE)).toMatchObject({ state: 'unpaired', lane: null, failedAttempts: 0 });
  });

  test('[T01] once the shopper has confirmed, the code validity of 90 seconds does not cut the acceptance window short', () => {
    const confirmAt = START_MS + 80_000;
    const { h } = confirmedOnLaneA(30_000, confirmAt);

    h.advanceTo(START_MS + 109_999);

    expect(h.lane(LANE_A).status).toBe('confirmed');
    expectApplied(h.accept(LANE_A), 'An acceptance 29.999 seconds after confirmation');
    expect(h.call(CALL_ONE)).toMatchObject({ state: 'linked', lane: LANE_A });
  });
});
