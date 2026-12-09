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
  SCOPE_A2,
  SCOPE_B,
  START_MS,
  announcementsTo,
  basketScope,
  clearCheck,
  comparable,
  createManualClock,
  expectOk,
  expectUnchanged,
  pairingChanged,
  plainScreen,
  voidScreen,
} from './test-support.js';

/** Long enough for every pairing deadline of a step to have passed. */
const PAST_EVERY_DEADLINE_MS = CODE_VALIDITY_MS + 30_000;

describe('[T01] End (basketClosed)', () => {
  it('[T01] End on a linked lane ends the link without words; no code is issued on the closed generation until Reset', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    rig.link(LANE_A, CALL_1);
    const mark = rig.bus.mark();

    expect(rig.pairing.basketClosed(LANE_A, SCOPE_A)).toEqual(ok(null));
    expect(rig.bus.since(mark).map(comparable)).toEqual([
      { method: 'link', callHandle: CALL_1, link: null },
      { method: 'publish', draft: pairingChanged(SCOPE_A, 'idle') },
      { method: 'pairingScreen', lane: LANE_A, generation: 1, screen: plainScreen('idle') },
    ]);
    expect(announcementsTo(rig.bus.since(mark), CALL_1)).toEqual([]);
    expect(rig.pairing.linkOf(CALL_1)).toBeNull();
    expect(rig.pairing.callPairing(CALL_1)).toMatchObject({ state: 'unpaired', lane: null });

    // A second End of the same generation is ignored; a code is refused until Reset.
    expectUnchanged(rig, () => rig.pairing.basketClosed(LANE_A, SCOPE_A), ok(null));
    expectUnchanged(
      rig,
      () => rig.pairing.issueCode(LANE_A, 1, clearCheck(SCOPE_A)),
      err('basketClosed'),
    );
    rig.reset(LANE_A, SCOPE_A2);
    rig.issue(LANE_A);
    expect(rig.pairing.laneView(LANE_A)?.generation).toBe(2);
  });

  it('[T01] End withdraws an open code: its timer stops, and a call that had confirmed hears that pairing did not complete', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    rig.issue(LANE_A);
    rig.reserve(LANE_A, CALL_1);
    rig.confirm(CALL_1, LANE_A);
    const mark = rig.bus.mark();

    expect(rig.pairing.basketClosed(LANE_A, SCOPE_A)).toEqual(ok(null));
    expect(rig.bus.since(mark).map(comparable)).toEqual([
      { method: 'publish', draft: pairingChanged(SCOPE_A, 'idle') },
      { method: 'pairingScreen', lane: LANE_A, generation: 1, screen: plainScreen('idle') },
      {
        method: 'announce',
        to: { kind: 'call', callHandle: CALL_1 },
        announcement: { kind: 'pairingNotCompleted' },
      },
    ]);
    expect(rig.pairing.laneView(LANE_A)).toEqual({
      generation: 1,
      state: plainScreen('idle'),
      offer: null,
    });
    // Only the caller limit's timer is left, and no deadline of the lane fires.
    expect(rig.scheduler.pendingCount()).toBe(1);
    const later = rig.bus.mark();
    rig.scheduler.advanceBy(PAST_EVERY_DEADLINE_MS);
    expect(rig.bus.since(later)).toEqual([]);
  });

  it('[T01] End naming a generation that is not the lane’s current one is refused and changes nothing', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    rig.link(LANE_A, CALL_1);
    expectUnchanged(
      rig,
      () => rig.pairing.basketClosed(LANE_A, basketScope('basket-other', 1)),
      err('staleGeneration'),
    );
    expectUnchanged(rig, () => rig.pairing.basketClosed(LANE_A, SCOPE_A2), err('staleGeneration'));
    expect(rig.pairing.linkOf(CALL_1)).toEqual({ lane: LANE_A, ...SCOPE_A });
  });
});

describe('[T01] Reset (laneReset)', () => {
  it('[T01] Reset on a linked lane ends the link without words, voids the old generation on its own log and opens the new one for codes', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    rig.link(LANE_A, CALL_1);
    const mark = rig.bus.mark();

    expect(rig.pairing.laneReset(LANE_A, SCOPE_A2)).toEqual(ok(null));
    const calls = rig.bus.since(mark);
    expect(calls.map(comparable)).toEqual([
      { method: 'link', callHandle: CALL_1, link: null },
      { method: 'publish', draft: pairingChanged(SCOPE_A, 'void', 'laneReset') },
      { method: 'pairingScreen', lane: LANE_A, generation: 1, screen: voidScreen('laneReset') },
      { method: 'publish', draft: pairingChanged(SCOPE_A2, 'idle') },
      { method: 'pairingScreen', lane: LANE_A, generation: 2, screen: plainScreen('idle') },
    ]);
    // The old generation's log goes on from where it was; the new one starts its own.
    const earlier = rig.bus.calls
      .slice(0, mark)
      .filter((call) => call.method === 'publish' && call.event.generation === 1).length;
    const sequences = calls.flatMap((call) =>
      call.method === 'publish' ? [[call.event.generation, call.event.sequence]] : [],
    );
    expect(sequences).toEqual([
      [1, earlier + 1],
      [2, 1],
    ]);
    expect(rig.pairing.laneView(LANE_A)).toEqual({
      generation: 2,
      state: plainScreen('idle'),
      offer: null,
    });
    expect(rig.pairing.linkOf(CALL_1)).toBeNull();

    // A repeat of the same Reset is ignored; a code is issued on the new generation only.
    expectUnchanged(rig, () => rig.pairing.laneReset(LANE_A, SCOPE_A2), ok(null));
    expectUnchanged(
      rig,
      () => rig.pairing.issueCode(LANE_A, 1, clearCheck(SCOPE_A)),
      err('staleGeneration'),
    );
    expect(rig.pairing.issueCode(LANE_A, 2, clearCheck(SCOPE_A2))).toEqual(ok(null));
    expectUnchanged(rig, () => rig.pairing.laneReset(LANE_A, SCOPE_A), err('staleGeneration'));
  });

  it('[T01] after Reset, the old generation’s reservation, offer and code are refused (EC-PAIR-24)', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    const code = rig.issue(LANE_A);
    rig.reserve(LANE_A, CALL_1);
    const offerId = rig.confirm(CALL_1, LANE_A);
    const mark = rig.bus.mark();

    rig.reset(LANE_A, SCOPE_A2);
    // The confirmed call is freed and told only that pairing did not complete.
    expect(announcementsTo(rig.bus.since(mark), CALL_1)).toEqual([{ kind: 'pairingNotCompleted' }]);
    expect(rig.pairing.callPairing(CALL_1)).toMatchObject({ state: 'unpaired', lane: null });
    expectUnchanged(
      rig,
      () => rig.pairing.cashierAccept(LANE_A, 1, offerId),
      err('staleGeneration'),
    );
    expectUnchanged(rig, () => rig.pairing.cashierAccept(LANE_A, 2, offerId), err('staleOffer'));
    expectUnchanged(rig, () => rig.pairing.shopperConfirm(CALL_1), err('notReserved'));
    expect(rig.pairing.enterCode(CALL_2, code, null)).toEqual(err('codeNotAccepted'));
    expect(rig.pairing.linkOf(CALL_1)).toBeNull();
    expect(rig.pairing.linkOf(CALL_2)).toBeNull();
    // The old code's timer stopped.
    const later = rig.bus.mark();
    rig.scheduler.advanceBy(PAST_EVERY_DEADLINE_MS);
    expect(rig.bus.since(later)).toEqual([]);
  });
});

describe('[T01] the end of the lane’s session (laneClosed)', () => {
  it('[T01] tells a linked call laneEnded (sessionEnded), ends its link and forgets the lane', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    rig.link(LANE_A, CALL_1);
    const mark = rig.bus.mark();

    expect(rig.pairing.laneClosed(LANE_A)).toEqual(ok(null));
    expect(rig.bus.since(mark).map(comparable)).toEqual([
      { method: 'link', callHandle: CALL_1, link: null },
      { method: 'publish', draft: pairingChanged(SCOPE_A, 'void', 'laneReset') },
      { method: 'pairingScreen', lane: LANE_A, generation: 1, screen: voidScreen('laneReset') },
      {
        method: 'announce',
        to: { kind: 'call', callHandle: CALL_1 },
        announcement: { kind: 'laneEnded', reason: 'sessionEnded' },
      },
    ]);
    expect(rig.pairing.laneView(LANE_A)).toBeNull();
    expect(rig.pairing.linkOf(CALL_1)).toBeNull();
    expect(rig.pairing.callPairing(CALL_1)).toMatchObject({ state: 'unpaired', lane: null });
    expectUnchanged(rig, () => rig.pairing.laneClosed(LANE_A), err('unknownLane'));
    expectUnchanged(
      rig,
      () => rig.pairing.issueCode(LANE_A, 1, clearCheck(SCOPE_A)),
      err('unknownLane'),
    );
  });

  it('[T01] cancels every timer of the lane, whatever its code was doing', () => {
    const states: readonly (readonly [string, (rig: PairingRig) => void])[] = [
      ['issued', (rig) => rig.issue(LANE_A)],
      [
        'reserved',
        (rig) => {
          rig.issue(LANE_A);
          rig.reserve(LANE_A, CALL_1);
        },
      ],
      [
        'confirmed',
        (rig) => {
          rig.issue(LANE_A);
          rig.reserve(LANE_A, CALL_1);
          rig.confirm(CALL_1, LANE_A);
        },
      ],
    ];
    for (const [state, prepare] of states) {
      const rig = new PairingRig();
      rig.open(LANE_A, SCOPE_A);
      prepare(rig);
      expect(rig.pairing.laneView(LANE_A)?.state.status).toBe(state);
      // The lane's one deadline, and the caller limit's timer once a code was entered.
      const limitTimers = state === 'issued' ? 0 : 1;
      expect(rig.scheduler.pendingCount()).toBe(1 + limitTimers);

      expectOk(rig.pairing.laneClosed(LANE_A), 'laneClosed');
      expect(rig.scheduler.pendingCount()).toBe(limitTimers);
      const later = rig.bus.mark();
      rig.scheduler.advanceBy(PAST_EVERY_DEADLINE_MS);
      expect(rig.bus.since(later)).toEqual([]);
      expect(rig.pairing.callPairing(CALL_1)).toMatchObject({ state: 'unpaired', lane: null });
    }
  });

  it('[T01] leaves every other lane and its call as they were', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    rig.open(LANE_B, SCOPE_B);
    rig.link(LANE_A, CALL_1);
    rig.link(LANE_B, CALL_2);
    const viewB = rig.pairing.laneView(LANE_B);
    const mark = rig.bus.mark();

    expectOk(rig.pairing.laneClosed(LANE_A), 'laneClosed');
    const touched = rig.bus.since(mark);
    expect(touched.some((call) => call.method === 'pairingScreen' && call.lane === LANE_B)).toBe(
      false,
    );
    expect(announcementsTo(touched, CALL_2)).toEqual([]);
    expect(rig.pairing.laneView(LANE_B)).toEqual(viewB);
    expect(rig.pairing.linkOf(CALL_2)).toEqual({ lane: LANE_B, ...SCOPE_B });
  });
});

describe('[T01] a hang-up (callEnded)', () => {
  it('[T01] a hang-up after the code matched voids it as abandoned and tells no one; no code is issued until the cashier asks (EC-PAIR-19)', () => {
    for (const confirmed of [false, true]) {
      const rig = new PairingRig();
      rig.open(LANE_A, SCOPE_A);
      const code = rig.issue(LANE_A);
      rig.reserve(LANE_A, CALL_1);
      if (confirmed) rig.confirm(CALL_1, LANE_A);
      const mark = rig.bus.mark();

      expect(rig.pairing.callEnded(CALL_1)).toEqual(ok(null));
      expect(rig.bus.since(mark).map(comparable)).toEqual([
        { method: 'publish', draft: pairingChanged(SCOPE_A, 'void', 'abandoned') },
        { method: 'pairingScreen', lane: LANE_A, generation: 1, screen: voidScreen('abandoned') },
      ]);
      // The call is forgotten: it reads as a call never seen.
      expect(rig.pairing.callPairing(CALL_1)).toEqual({
        callHandle: CALL_1,
        state: 'unpaired',
        lane: null,
        failedAttempts: 0,
      });
      expect(rig.pairing.enterCode(CALL_2, code, null)).toEqual(err('codeNotAccepted'));

      const later = rig.bus.mark();
      const draws = rig.random.draws();
      rig.scheduler.advanceBy(PAST_EVERY_DEADLINE_MS);
      expect(rig.bus.since(later)).toEqual([]);
      expect(rig.random.draws()).toBe(draws);
      expect(rig.pairing.laneView(LANE_A)?.state).toEqual(voidScreen('abandoned'));
      rig.issue(LANE_A);
    }
  });

  it('[T01] a hang-up of a linked call ends its link without words and frees the lane for a new code', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    rig.link(LANE_A, CALL_1);
    const mark = rig.bus.mark();

    expect(rig.pairing.callEnded(CALL_1)).toEqual(ok(null));
    expect(rig.bus.since(mark).map(comparable)).toEqual([
      { method: 'link', callHandle: CALL_1, link: null },
      { method: 'publish', draft: pairingChanged(SCOPE_A, 'idle') },
      { method: 'pairingScreen', lane: LANE_A, generation: 1, screen: plainScreen('idle') },
    ]);
    expect(rig.pairing.linkOf(CALL_1)).toBeNull();
    rig.issue(LANE_A);
    // A second hang-up of the same call is ignored.
    expectUnchanged(rig, () => rig.pairing.callEnded(CALL_1), ok(null));
  });
});

describe('[T01] refused steps keep the state they return', () => {
  it('[T01] a failed code entry is counted against the call, though the entry is refused', () => {
    const rig = new PairingRig();
    expect(rig.pairing.enterCode(CALL_1, '000000', null)).toEqual(err('codeNotAccepted'));
    expect(rig.pairing.enterCode(CALL_1, '000000', null)).toEqual(err('codeNotAccepted'));
    expect(rig.pairing.callPairing(CALL_1).failedAttempts).toBe(2);
  });

  it('[T01] a shopper’s 1 found past the code’s 90 seconds is refused, and the void it finds is stored and delivered', () => {
    // The service's clock runs ahead of its scheduler, so the deadline has not been delivered.
    const clock = createManualClock(START_MS);
    const rig = new PairingRig({ clock });
    rig.open(LANE_A, SCOPE_A);
    rig.issue(LANE_A);
    rig.reserve(LANE_A, CALL_1);
    expect(rig.scheduler.pendingCount()).toBe(2);

    clock.set(START_MS + CODE_VALIDITY_MS);
    const mark = rig.bus.mark();
    expect(rig.pairing.shopperConfirm(CALL_1)).toEqual(err('notReserved'));
    expect(rig.bus.since(mark).map(comparable)).toEqual([
      { method: 'publish', draft: pairingChanged(SCOPE_A, 'void', 'expired') },
      { method: 'pairingScreen', lane: LANE_A, generation: 1, screen: voidScreen('expired') },
    ]);
    expect(rig.pairing.laneView(LANE_A)?.state).toEqual(voidScreen('expired'));
    expect(rig.pairing.callPairing(CALL_1)).toMatchObject({ state: 'unpaired', lane: null });
    // The code's timer was cancelled with the void: the late deadline does nothing.
    expect(rig.scheduler.pendingCount()).toBe(1);
    const later = rig.bus.mark();
    rig.scheduler.advanceBy(CODE_VALIDITY_MS);
    expect(rig.bus.since(later)).toEqual([]);
  });
});
