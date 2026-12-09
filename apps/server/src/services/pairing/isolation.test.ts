import type { LaneLabel, PairingCode } from '@hear-my-cart/contracts';
import { err } from '@hear-my-cart/domain/kernel';
import { describe, expect, it } from 'vitest';

import {
  CALLER_NUMBER,
  CALL_1,
  CALL_2,
  CODE_VALIDITY_MS,
  LANE_A,
  LANE_B,
  OTHER_CALLER_NUMBER,
  PairingRig,
  SCOPE_A,
  SCOPE_A2,
  SCOPE_B,
  START_MS,
  announcementsTo,
  expectOk,
  expectUnchanged,
  issuedScreen,
  stringsIn,
  type BusCall,
} from './test-support.js';

type Side = 'A' | 'B';

/**
 * Two lanes, each with its own call: lane A with call one, lane B with call two. Every value that
 * belongs to one side is noted: its lane label, basket IDs and call handle, and each code and offer
 * its register is shown.
 */
class TwoLanes {
  readonly rig = new PairingRig();
  readonly values: Record<Side, Set<string>> = {
    A: new Set([LANE_A, SCOPE_A.basketId, SCOPE_A2.basketId, CALL_1]),
    B: new Set([LANE_B, SCOPE_B.basketId, CALL_2]),
  };

  constructor() {
    this.rig.open(LANE_A, SCOPE_A);
    this.rig.open(LANE_B, SCOPE_B);
  }

  /** Notes what the lane's register shows now: its code and its offer. */
  note(lane: LaneLabel): void {
    const view = this.rig.pairing.laneView(lane);
    const side = this.values[lane === LANE_A ? 'A' : 'B'];
    if (view?.state.code) side.add(view.state.code);
    if (view?.offer) side.add(view.offer.offerId);
  }

  issue(lane: LaneLabel): PairingCode {
    const code = this.rig.issue(lane);
    this.note(lane);
    return code;
  }

  /** Whose a delivery is: the lane whose register or log it reaches, or the call it is for. */
  sideOf(call: BusCall): Side {
    switch (call.method) {
      case 'pairingScreen':
        return call.lane === LANE_A ? 'A' : 'B';
      case 'publish':
        return this.rig.laneOfBasket(call.event.basketId) === LANE_A ? 'A' : 'B';
      case 'link':
        return call.callHandle === CALL_1 ? 'A' : 'B';
      case 'announce':
        if (call.to.kind !== 'call') throw new Error('Pairing announces only to calls.');
        return call.to.callHandle === CALL_1 ? 'A' : 'B';
      default:
        throw new Error(`Pairing made an unexpected bus call: ${call.method}.`);
    }
  }

  /** Every string inside `value` that names a value of `side`. */
  namesOf(side: Side, value: unknown): string[] {
    const owned = [...this.values[side]];
    return stringsIn(value).filter((text) => owned.some((item) => text.includes(item)));
  }

  /** Every string of a delivery for one side that names a value of the other side. */
  leaks(calls: readonly BusCall[] = this.rig.bus.calls): string[] {
    return calls.flatMap((call) => this.namesOf(this.sideOf(call) === 'A' ? 'B' : 'A', call));
  }
}

describe('[T01] two lanes and two calls (EC-PAIR-21)', () => {
  it('[T01] nothing of lane A (code, screen, offer, link, announcement) reaches lane B, its register or its call, nor the other way round', () => {
    const lanes = new TwoLanes();
    const { rig } = lanes;
    const keyOne = rig.pairing.callerKey(CALLER_NUMBER);
    const keyTwo = rig.pairing.callerKey(OTHER_CALLER_NUMBER);

    const firstCodeA = lanes.issue(LANE_A);
    lanes.issue(LANE_B);
    rig.reserve(LANE_A, CALL_1, keyOne);
    rig.reserve(LANE_B, CALL_2, keyTwo);
    const offerA = rig.confirm(CALL_1, LANE_A);
    const offerB = rig.confirm(CALL_2, LANE_B);
    lanes.note(LANE_A);
    lanes.note(LANE_B);
    // Lane B's cashier rejects; lane A's accepts. Then lane B pairs again and is accepted.
    expectOk(rig.pairing.cashierReject(LANE_B, 1, offerB), 'cashierReject');
    expectOk(rig.pairing.cashierAccept(LANE_A, 1, offerA), 'cashierAccept');
    lanes.issue(LANE_B);
    rig.reserve(LANE_B, CALL_2, keyTwo);
    const secondOfferB = rig.confirm(CALL_2, LANE_B);
    lanes.note(LANE_B);
    expectOk(rig.pairing.cashierAccept(LANE_B, 1, secondOfferB), 'cashierAccept');
    expect(lanes.namesOf('A', rig.pairing.laneView(LANE_B))).toEqual([]);
    expect(lanes.namesOf('B', rig.pairing.laneView(LANE_A))).toEqual([]);

    // Lane A is reset and pairs again; lane B's basket is closed; then the calls and sessions end.
    rig.reset(LANE_A, SCOPE_A2);
    lanes.issue(LANE_A);
    rig.reserve(LANE_A, CALL_1, keyOne);
    const secondOfferA = rig.confirm(CALL_1, LANE_A);
    lanes.note(LANE_A);
    expect(lanes.namesOf('A', rig.pairing.laneView(LANE_B))).toEqual([]);
    expect(lanes.namesOf('B', rig.pairing.laneView(LANE_A))).toEqual([]);
    expectOk(rig.pairing.cashierAccept(LANE_A, 2, secondOfferA), 'cashierAccept');
    expectOk(rig.pairing.basketClosed(LANE_B, SCOPE_B), 'basketClosed');
    expectOk(rig.pairing.callEnded(CALL_1), 'callEnded');
    rig.scheduler.advanceBy(120_000);
    expectOk(rig.pairing.laneClosed(LANE_B), 'laneClosed');
    expectOk(rig.pairing.laneClosed(LANE_A), 'laneClosed');

    // Each side's two codes and two offers were noted, all different.
    expect(lanes.values.A.size).toBe(4 + 4);
    expect(lanes.values.B.size).toBe(3 + 4);
    expect(lanes.leaks()).toEqual([]);
    // Each call was only ever linked to its own lane, and heard only its own lane's news.
    for (const call of rig.bus.calls) {
      if (call.method !== 'link' || call.link === null) continue;
      expect(call.link.lane).toBe(call.callHandle === CALL_1 ? LANE_A : LANE_B);
    }
    expect(announcementsTo(rig.bus.calls, CALL_1)).toEqual([
      { kind: 'pairingLinked' },
      { kind: 'pairingLinked' },
    ]);
    expect(announcementsTo(rig.bus.calls, CALL_2)).toEqual([
      { kind: 'pairingNotCompleted' },
      { kind: 'pairingLinked' },
    ]);

    // The check itself finds a value of the other side when one is there.
    expect(
      lanes.leaks([{ method: 'link', callHandle: CALL_2, link: { lane: LANE_A, ...SCOPE_A } }]),
    ).toEqual([LANE_A, SCOPE_A.basketId]);
    const crossScreen = issuedScreen(firstCodeA, START_MS + CODE_VALIDITY_MS);
    expect(
      lanes.leaks([{ method: 'pairingScreen', lane: LANE_B, generation: 1, screen: crossScreen }]),
    ).toEqual([firstCodeA]);
  });

  it('[T01] a call holding lane A cannot reserve, confirm or link lane B', () => {
    const lanes = new TwoLanes();
    const { rig } = lanes;
    rig.link(LANE_A, CALL_1);
    const codeB = lanes.issue(LANE_B);

    expectUnchanged(rig, () => rig.pairing.enterCode(CALL_1, codeB, null), err('callBusy'));
    expectUnchanged(rig, () => rig.pairing.shopperConfirm(CALL_1), err('notReserved'));
    expectUnchanged(rig, () => rig.pairing.shopperReject(CALL_1), err('notReserved'));
    expect(rig.pairing.linkOf(CALL_1)).toEqual({ lane: LANE_A, ...SCOPE_A });
    expect(rig.code(LANE_B)).toBe(codeB);
  });

  it('[T01] End, Reset, a hang-up or the session’s end on lane A changes nothing for lane B and its call', () => {
    const endings: readonly ((rig: PairingRig) => void)[] = [
      (rig) => expectOk(rig.pairing.basketClosed(LANE_A, SCOPE_A), 'basketClosed'),
      (rig) => rig.reset(LANE_A, SCOPE_A2),
      (rig) => expectOk(rig.pairing.callEnded(CALL_1), 'callEnded'),
      (rig) => expectOk(rig.pairing.laneClosed(LANE_A), 'laneClosed'),
    ];
    for (const end of endings) {
      const lanes = new TwoLanes();
      const { rig } = lanes;
      rig.link(LANE_A, CALL_1);
      rig.link(LANE_B, CALL_2);
      const viewB = rig.pairing.laneView(LANE_B);
      const pairingB = rig.pairing.callPairing(CALL_2);
      const mark = rig.bus.mark();

      end(rig);
      const delivered = rig.bus.since(mark);
      expect(delivered.length).toBeGreaterThan(0);
      expect(delivered.filter((call) => lanes.sideOf(call) === 'B')).toEqual([]);
      expect(rig.pairing.laneView(LANE_B)).toEqual(viewB);
      expect(rig.pairing.callPairing(CALL_2)).toEqual(pairingB);
      expect(rig.pairing.linkOf(CALL_2)).toEqual({ lane: LANE_B, ...SCOPE_B });
    }
  });
});
