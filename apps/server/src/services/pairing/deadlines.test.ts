import { err, ok } from '@hear-my-cart/domain/kernel';
import { describe, expect, it } from 'vitest';

import {
  CALL_1,
  CODE_VALIDITY_MS,
  LANE_A,
  PairingRig,
  SCOPE_A,
  START_MS,
  announcementsTo,
  comparable,
  createManualClock,
  expectUnchanged,
  issuedScreen,
  pairingChanged,
  plainScreen,
  voidScreen,
} from './test-support.js';

/** What the bus is told when the acceptance window closes on lane A with call one waiting. */
const NOT_ACCEPTED = [
  { method: 'publish', draft: pairingChanged(SCOPE_A, 'void', 'notAccepted') },
  { method: 'pairingScreen', lane: LANE_A, generation: 1, screen: voidScreen('notAccepted') },
  {
    method: 'announce',
    to: { kind: 'call', callHandle: CALL_1 },
    announcement: { kind: 'pairingNotCompleted' },
  },
];

/** Lane A with call one's confirmation waiting, confirmed `confirmAfterMs` after the code. */
function confirmedRig(
  options: ConstructorParameters<typeof PairingRig>[0] = {},
  confirmAfterMs = 0,
) {
  const rig = new PairingRig(options);
  rig.open(LANE_A, SCOPE_A);
  rig.issue(LANE_A);
  rig.reserve(LANE_A, CALL_1);
  rig.scheduler.advanceBy(confirmAfterMs);
  const offerId = rig.confirm(CALL_1, LANE_A);
  return { rig, offerId, confirmedAt: rig.scheduler.now() };
}

describe('[T01] the cashier’s acceptance window (EC-PAIR-15, EC-PAIR-36)', () => {
  it('[T01] is 30 seconds by default, and just before it ends the cashier can still accept', () => {
    const { rig, offerId, confirmedAt } = confirmedRig({}, 10_000);
    expect(rig.config.timing.pairAcceptMs).toBe(30_000);
    expect(rig.pairing.laneView(LANE_A)?.offer).toEqual({
      kind: 'offer',
      offerId,
      expiresAt: confirmedAt + 30_000,
    });

    const mark = rig.bus.mark();
    rig.scheduler.advanceBy(29_999);
    expect(rig.bus.since(mark)).toEqual([]);
    expect(rig.pairing.laneView(LANE_A)?.state).toEqual(plainScreen('confirmed'));
    expect(rig.pairing.cashierAccept(LANE_A, 1, offerId)).toEqual(ok(null));
    expect(rig.pairing.linkOf(CALL_1)).toEqual({ lane: LANE_A, ...SCOPE_A });

    // The window's timer stopped with the accept: nothing happens when it would have ended.
    const after = rig.bus.mark();
    rig.scheduler.advanceBy(1);
    expect(rig.bus.since(after)).toEqual([]);
    expect(rig.pairing.laneView(LANE_A)?.state).toEqual(plainScreen('linked'));
  });

  it('[T01] at 30 seconds the code is void (notAccepted), the call hears that pairing did not complete, and a later accept links nothing', () => {
    const { rig, offerId } = confirmedRig({}, 10_000);
    rig.scheduler.advanceBy(29_999);
    const mark = rig.bus.mark();
    rig.scheduler.advanceBy(1);

    expect(rig.bus.since(mark).map(comparable)).toEqual(NOT_ACCEPTED);
    expect(rig.pairing.laneView(LANE_A)).toEqual({
      generation: 1,
      state: voidScreen('notAccepted'),
      offer: null,
    });
    expect(rig.pairing.callPairing(CALL_1)).toEqual({
      callHandle: CALL_1,
      state: 'unpaired',
      lane: null,
      failedAttempts: 0,
    });
    expectUnchanged(rig, () => rig.pairing.cashierAccept(LANE_A, 1, offerId), err('staleOffer'));
    expect(rig.pairing.linkOf(CALL_1)).toBeNull();
    expect(announcementsTo(rig.bus.calls, CALL_1)).toEqual([{ kind: 'pairingNotCompleted' }]);
  });

  it('[T01] follows the configured window: just before 12 seconds the offer stands, at 12 seconds it is void', () => {
    const { rig, offerId, confirmedAt } = confirmedRig({ env: { PAIR_ACCEPT_MS: '12000' } });
    expect(rig.config.timing.pairAcceptMs).toBe(12_000);
    expect(rig.pairing.laneView(LANE_A)?.offer).toEqual({
      kind: 'offer',
      offerId,
      expiresAt: confirmedAt + 12_000,
    });

    rig.scheduler.advanceBy(11_999);
    expect(rig.pairing.laneView(LANE_A)?.state).toEqual(plainScreen('confirmed'));
    const mark = rig.bus.mark();
    rig.scheduler.advanceBy(1);
    expect(rig.bus.since(mark).map(comparable)).toEqual(NOT_ACCEPTED);
    expect(rig.pairing.cashierAccept(LANE_A, 1, offerId)).toEqual(err('staleOffer'));
  });

  it('[T01] an accept found at the window’s end before its deadline is delivered links nothing; the refused step’s void is kept and its timer stopped', () => {
    for (const [atMs, linked] of [
      [29_999, true],
      [30_000, false],
    ] as const) {
      // The service's clock runs ahead of its scheduler, which is never advanced here.
      const clock = createManualClock(START_MS);
      const rig = new PairingRig({ clock });
      rig.open(LANE_A, SCOPE_A);
      rig.issue(LANE_A);
      rig.reserve(LANE_A, CALL_1);
      const offerId = rig.confirm(CALL_1, LANE_A);
      // The acceptance window and the caller limit's timer.
      expect(rig.scheduler.pendingCount()).toBe(2);

      clock.set(START_MS + atMs);
      const mark = rig.bus.mark();
      const result = rig.pairing.cashierAccept(LANE_A, 1, offerId);
      if (linked) {
        expect(result).toEqual(ok(null));
        expect(rig.pairing.linkOf(CALL_1)).toEqual({ lane: LANE_A, ...SCOPE_A });
        continue;
      }
      expect(result).toEqual(err('staleOffer'));
      expect(rig.bus.since(mark).map(comparable)).toEqual(NOT_ACCEPTED);
      expect(rig.pairing.laneView(LANE_A)?.state).toEqual(voidScreen('notAccepted'));
      expect(rig.pairing.callPairing(CALL_1)).toMatchObject({ state: 'unpaired', lane: null });
      expect(rig.pairing.linkOf(CALL_1)).toBeNull();
      // The window's timer was cancelled: when the scheduler catches up, nothing more happens.
      expect(rig.scheduler.pendingCount()).toBe(1);
      const later = rig.bus.mark();
      rig.scheduler.advanceBy(30_000);
      expect(rig.bus.since(later)).toEqual([]);
    }
  });
});

describe('[T01] the 90-second code validity (EC-PAIR-08)', () => {
  it('[T01] an issued code still works just before 90 seconds', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    const code = rig.issue(LANE_A);
    rig.scheduler.advanceBy(CODE_VALIDITY_MS - 1);
    expect(rig.pairing.laneView(LANE_A)?.state).toEqual(
      issuedScreen(code, START_MS + CODE_VALIDITY_MS),
    );
    expect(rig.pairing.enterCode(CALL_1, code, null)).toEqual(ok(null));
    expect(rig.pairing.callPairing(CALL_1)).toMatchObject({ state: 'reserved', lane: LANE_A });
  });

  it('[T01] at 90 seconds an issued code is void (expired) and no longer accepted', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    const code = rig.issue(LANE_A);
    rig.scheduler.advanceBy(CODE_VALIDITY_MS - 1);
    const mark = rig.bus.mark();
    rig.scheduler.advanceBy(1);
    expect(rig.bus.since(mark).map(comparable)).toEqual([
      { method: 'publish', draft: pairingChanged(SCOPE_A, 'void', 'expired') },
      { method: 'pairingScreen', lane: LANE_A, generation: 1, screen: voidScreen('expired') },
    ]);
    expect(rig.pairing.enterCode(CALL_1, code, null)).toEqual(err('codeNotAccepted'));
    expect(rig.scheduler.pendingCount()).toBe(1);
  });

  it('[T01] a reserved code lapses 90 seconds after it was issued; the call is freed and told nothing', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    rig.issue(LANE_A);
    rig.scheduler.advanceBy(40_000);
    rig.reserve(LANE_A, CALL_1);
    rig.scheduler.advanceBy(CODE_VALIDITY_MS - 40_000 - 1);
    expect(rig.pairing.laneView(LANE_A)?.state).toEqual(plainScreen('reserved'));

    const mark = rig.bus.mark();
    rig.scheduler.advanceBy(1);
    expect(rig.bus.since(mark).map(comparable)).toEqual([
      { method: 'publish', draft: pairingChanged(SCOPE_A, 'void', 'expired') },
      { method: 'pairingScreen', lane: LANE_A, generation: 1, screen: voidScreen('expired') },
    ]);
    expect(rig.pairing.callPairing(CALL_1)).toEqual({
      callHandle: CALL_1,
      state: 'unpaired',
      lane: null,
      failedAttempts: 0,
    });
    expect(announcementsTo(rig.bus.calls, CALL_1)).toEqual([]);
    expect(rig.pairing.shopperConfirm(CALL_1)).toEqual(err('notReserved'));
  });

  it('[T01] the shopper’s 1 stops the code’s 90 seconds; from then only the acceptance window runs', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    rig.issue(LANE_A);
    rig.reserve(LANE_A, CALL_1);
    rig.scheduler.advanceBy(80_000);
    rig.confirm(CALL_1, LANE_A);

    const mark = rig.bus.mark();
    rig.scheduler.advanceTo(START_MS + 80_000 + 30_000 - 1);
    expect(rig.bus.since(mark)).toEqual([]);
    expect(rig.pairing.laneView(LANE_A)?.state).toEqual(plainScreen('confirmed'));
    rig.scheduler.advanceBy(1);
    expect(rig.bus.since(mark).map(comparable)).toEqual(NOT_ACCEPTED);
  });

  it('[T01] a code entered at 90 seconds is refused even before its deadline is delivered; the entry voids nothing', () => {
    for (const [atMs, accepted] of [
      [CODE_VALIDITY_MS - 1, true],
      [CODE_VALIDITY_MS, false],
    ] as const) {
      // The service's clock runs ahead of its scheduler, which delivers no deadline until told.
      const clock = createManualClock(START_MS);
      const rig = new PairingRig({ clock });
      rig.open(LANE_A, SCOPE_A);
      const code = rig.issue(LANE_A);
      clock.set(START_MS + atMs);
      const mark = rig.bus.mark();
      const result = rig.pairing.enterCode(CALL_1, code, null);
      if (accepted) {
        expect(result).toEqual(ok(null));
        expect(rig.pairing.callPairing(CALL_1)).toMatchObject({ state: 'reserved', lane: LANE_A });
        continue;
      }
      expect(result).toEqual(err('codeNotAccepted'));
      expect(rig.bus.since(mark)).toEqual([]);
      expect(rig.pairing.laneView(LANE_A)?.state.status).toBe('issued');
      // The deadline, once delivered, voids it.
      rig.scheduler.advanceBy(CODE_VALIDITY_MS);
      expect(rig.pairing.laneView(LANE_A)?.state).toEqual(voidScreen('expired'));
    }
  });
});
