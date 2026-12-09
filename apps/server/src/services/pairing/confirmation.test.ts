import { PairingOfferIdSchema } from '@hear-my-cart/contracts';
import { err, ok } from '@hear-my-cart/domain/kernel';
import { describe, expect, it } from 'vitest';

import {
  CALL_1,
  CALL_2,
  CODE_VALIDITY_MS,
  LANE_A,
  LANE_B,
  PairingRig,
  SCOPE_A,
  SCOPE_B,
  START_MS,
  announcementsTo,
  comparable,
  expectUnchanged,
  laneLabel,
  pairingChanged,
  plainScreen,
  scriptedRandom,
  voidScreen,
} from './test-support.js';

describe('[T01] dual confirmation', () => {
  it('[T01] nothing links before both the shopper’s 1 and the cashier’s accept, and the link comes before the words (EC-PAIR-13, EC-PAIR-18)', () => {
    // A scripted source makes the offer ID known before the shopper confirms: the code takes the
    // first value, and the offer ID's sixteen letters are each drawn as 0, the letter a.
    const rig = new PairingRig({ random: scriptedRandom([123_456, 0]) });
    rig.open(LANE_A, SCOPE_A);
    expect(rig.issue(LANE_A)).toBe('123456');
    const offerId = PairingOfferIdSchema.parse('offer-aaaaaaaaaaaaaaaa');
    rig.reserve(LANE_A, CALL_1);

    // The cashier cannot accept before the shopper confirms.
    expectUnchanged(rig, () => rig.pairing.cashierAccept(LANE_A, 1, offerId), err('notConfirmed'));

    // The shopper confirms: the cashier is shown the offer; the call is told nothing yet.
    rig.scheduler.advanceBy(4_000);
    const confirmMark = rig.bus.mark();
    expect(rig.pairing.shopperConfirm(CALL_1)).toEqual(ok(null));
    const offer = { kind: 'offer', offerId, expiresAt: START_MS + 4_000 + 30_000 } as const;
    expect(rig.bus.since(confirmMark).map(comparable)).toEqual([
      { method: 'publish', draft: pairingChanged(SCOPE_A, 'confirmed') },
      { method: 'pairingScreen', lane: LANE_A, generation: 1, screen: plainScreen('confirmed') },
      { method: 'pairingScreen', lane: LANE_A, generation: 1, screen: offer },
    ]);
    expect(rig.pairing.laneView(LANE_A)).toEqual({
      generation: 1,
      state: plainScreen('confirmed'),
      offer,
    });
    expect(rig.pairing.callPairing(CALL_1)).toMatchObject({ state: 'confirmed', lane: LANE_A });
    expect(rig.pairing.linkOf(CALL_1)).toBeNull();
    expect(announcementsTo(rig.bus.calls, CALL_1)).toEqual([]);
    // Only the acceptance window runs now (and the caller limit's timer).
    expect(rig.scheduler.pendingCount()).toBe(2);
    expect(rig.scheduler.nextDeadline()).toBe(START_MS + 4_000 + 30_000);

    // The cashier accepts: the link, the lane's new state, then the words to the call.
    const acceptMark = rig.bus.mark();
    expect(rig.pairing.cashierAccept(LANE_A, 1, offerId)).toEqual(ok(null));
    const link = { lane: LANE_A, ...SCOPE_A };
    expect(rig.bus.since(acceptMark).map(comparable)).toEqual([
      { method: 'link', callHandle: CALL_1, link },
      { method: 'publish', draft: pairingChanged(SCOPE_A, 'linked') },
      { method: 'pairingScreen', lane: LANE_A, generation: 1, screen: plainScreen('linked') },
      {
        method: 'announce',
        to: { kind: 'call', callHandle: CALL_1 },
        announcement: { kind: 'pairingLinked' },
      },
    ]);
    expect(rig.pairing.linkOf(CALL_1)).toEqual(link);
    expect(rig.pairing.callPairing(CALL_1)).toEqual({
      callHandle: CALL_1,
      state: 'linked',
      lane: LANE_A,
      failedAttempts: 0,
    });
    expect(rig.pairing.laneView(LANE_A)).toEqual({
      generation: 1,
      state: plainScreen('linked'),
      offer: null,
    });
    // The acceptance window stopped; only the caller limit's timer is left.
    expect(rig.scheduler.pendingCount()).toBe(1);
  });

  it('[T01] the shopper’s 2 at the readback voids the code; it is no failed attempt, and the code never works again (EC-PAIR-12)', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    const code = rig.issue(LANE_A);
    rig.reserve(LANE_A, CALL_1);
    const mark = rig.bus.mark();

    expect(rig.pairing.shopperReject(CALL_1)).toEqual(ok(null));
    expect(rig.bus.since(mark).map(comparable)).toEqual([
      { method: 'publish', draft: pairingChanged(SCOPE_A, 'void', 'shopperRejected') },
      {
        method: 'pairingScreen',
        lane: LANE_A,
        generation: 1,
        screen: voidScreen('shopperRejected'),
      },
    ]);
    expect(rig.pairing.callPairing(CALL_1)).toEqual({
      callHandle: CALL_1,
      state: 'unpaired',
      lane: null,
      failedAttempts: 0,
    });
    expect(rig.pairing.linkOf(CALL_1)).toBeNull();
    expect(rig.pairing.enterCode(CALL_2, code, null)).toEqual(err('codeNotAccepted'));
    // The code's timer stopped with it: nothing happens at 90 seconds.
    const later = rig.bus.mark();
    rig.scheduler.advanceBy(CODE_VALIDITY_MS);
    expect(rig.bus.since(later)).toEqual([]);
  });

  it('[T01] the cashier’s reject voids the code, and the call hears only that pairing did not complete (EC-PAIR-14)', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    rig.issue(LANE_A);
    rig.reserve(LANE_A, CALL_1);
    const offerId = rig.confirm(CALL_1, LANE_A);
    const mark = rig.bus.mark();

    expect(rig.pairing.cashierReject(LANE_A, 1, offerId)).toEqual(ok(null));
    expect(rig.bus.since(mark).map(comparable)).toEqual([
      { method: 'publish', draft: pairingChanged(SCOPE_A, 'void', 'cashierRejected') },
      {
        method: 'pairingScreen',
        lane: LANE_A,
        generation: 1,
        screen: voidScreen('cashierRejected'),
      },
      {
        method: 'announce',
        to: { kind: 'call', callHandle: CALL_1 },
        announcement: { kind: 'pairingNotCompleted' },
      },
    ]);
    expect(rig.pairing.laneView(LANE_A)).toEqual({
      generation: 1,
      state: voidScreen('cashierRejected'),
      offer: null,
    });
    expect(rig.pairing.callPairing(CALL_1)).toMatchObject({ state: 'unpaired', lane: null });
    expectUnchanged(rig, () => rig.pairing.cashierAccept(LANE_A, 1, offerId), err('staleOffer'));
    expect(rig.pairing.linkOf(CALL_1)).toBeNull();
  });

  it('[T01] an accept or reject naming another offer, generation or lane is refused and changes nothing', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    rig.open(LANE_B, SCOPE_B);
    rig.issue(LANE_A);
    rig.reserve(LANE_A, CALL_1);
    const offerId = rig.confirm(CALL_1, LANE_A);
    const otherOffer = PairingOfferIdSchema.parse('offer-somebodyelsesoffer');

    expectUnchanged(rig, () => rig.pairing.cashierAccept(LANE_A, 1, otherOffer), err('staleOffer'));
    expectUnchanged(rig, () => rig.pairing.cashierReject(LANE_A, 1, otherOffer), err('staleOffer'));
    expectUnchanged(
      rig,
      () => rig.pairing.cashierAccept(LANE_A, 2, offerId),
      err('staleGeneration'),
    );
    expectUnchanged(rig, () => rig.pairing.cashierAccept(LANE_B, 1, offerId), err('staleOffer'));
    expectUnchanged(rig, () => rig.pairing.cashierReject(LANE_B, 1, offerId), err('staleOffer'));
    expectUnchanged(
      rig,
      () => rig.pairing.cashierAccept(laneLabel('Lane 0Z'), 1, offerId),
      err('unknownLane'),
    );

    // The real offer still links the call that confirmed it, to its own lane.
    expect(rig.pairing.cashierAccept(LANE_A, 1, offerId)).toEqual(ok(null));
    expect(rig.pairing.linkOf(CALL_1)).toEqual({ lane: LANE_A, ...SCOPE_A });
    expect(rig.pairing.laneView(LANE_B)?.state).toEqual(plainScreen('idle'));
  });

  it('[T01] the shopper’s 1 or 2 from a call that holds nothing is refused and changes nothing', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    rig.issue(LANE_A);
    expectUnchanged(rig, () => rig.pairing.shopperConfirm(CALL_1), err('notReserved'));
    expectUnchanged(rig, () => rig.pairing.shopperReject(CALL_1), err('notReserved'));
  });
});
