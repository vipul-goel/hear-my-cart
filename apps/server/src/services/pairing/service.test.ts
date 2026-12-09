import { timerKey } from '@hear-my-cart/domain/effects';
import { createIdSource, createSeededRandom, err, ok } from '@hear-my-cart/domain/kernel';
import {
  createPairingBook,
  reducePairing,
  type PairingAction,
  type PairingBook,
} from '@hear-my-cart/domain/pairing';
import { describe, expect, it } from 'vitest';

import type { PairingStepResult } from '../ports.js';
import {
  CALLER_NUMBER,
  CALL_1,
  CALL_2,
  CALL_3,
  CALL_4,
  LANE_A,
  LANE_B,
  OTHER_CALLER_NUMBER,
  PairingRig,
  SCOPE_A,
  SCOPE_A2,
  SCOPE_B,
  START_MS,
  busCallsOf,
  clearCheck,
  comparable,
  createManualClock,
  expectOk,
  laneLabel,
  pairingChanged,
  plainScreen,
  watchDelivery,
  wrongCode,
} from './test-support.js';

describe('[F01] building the pairing service', () => {
  it('[F01] building draws no random value, starts no timer, writes no log line and calls nothing on the bus', () => {
    const rig = new PairingRig();
    expect(rig.random.draws()).toBe(0);
    expect(rig.scheduler.pendingCount()).toBe(0);
    expect(rig.capture.lines).toEqual([]);
    expect(rig.bus.calls).toEqual([]);
  });

  it('[F01] the service is frozen, and two services share nothing', () => {
    const first = new PairingRig();
    const second = new PairingRig();
    expect(Object.isFrozen(first.pairing)).toBe(true);
    first.open(LANE_A, SCOPE_A);
    first.issue(LANE_A);
    expect(second.pairing.laneView(LANE_A)).toBeNull();
    expect(second.bus.calls).toEqual([]);
    expect(second.scheduler.pendingCount()).toBe(0);
  });
});

describe('[T01] lanes and calls the service does not know', () => {
  it('[T01] an unknown lane has no view, and an unknown call is unpaired with no attempts and no link', () => {
    const rig = new PairingRig();
    expect(rig.pairing.laneView(LANE_A)).toBeNull();
    expect(rig.pairing.callPairing(CALL_1)).toEqual({
      callHandle: CALL_1,
      state: 'unpaired',
      lane: null,
      failedAttempts: 0,
    });
    expect(rig.pairing.linkOf(CALL_1)).toBeNull();
  });

  it('[T01] a new lane starts idle with no code, and only its own register is told', () => {
    const rig = new PairingRig();
    expect(rig.pairing.laneOpened(LANE_A, SCOPE_A)).toEqual(ok(null));
    expect(rig.bus.calls.map(comparable)).toEqual([
      { method: 'publish', draft: pairingChanged(SCOPE_A, 'idle') },
      { method: 'pairingScreen', lane: LANE_A, generation: 1, screen: plainScreen('idle') },
    ]);
    expect(rig.pairing.laneView(LANE_A)).toEqual({
      generation: 1,
      state: plainScreen('idle'),
      offer: null,
    });
    expect(rig.pairing.laneView(LANE_B)).toBeNull();
  });

  it('[T01] opening a lane again at its generation changes nothing; at another generation it is refused', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    const mark = rig.bus.mark();
    expect(rig.pairing.laneOpened(LANE_A, SCOPE_A)).toEqual(ok(null));
    expect(rig.pairing.laneOpened(LANE_A, SCOPE_A2)).toEqual(err('staleGeneration'));
    expect(rig.bus.since(mark)).toEqual([]);
    expect(rig.pairing.laneView(LANE_A)?.generation).toBe(1);
  });
});

describe('[T01] performing steps', () => {
  it('[T01] every step performs exactly the domain step’s effects, in list order, refused steps included, and returns its result', () => {
    // The service's clock moves apart from its scheduler, so no deadline is delivered here: limits
    // pass only as later actions find them passed.
    const clock = createManualClock(START_MS);
    const rig = new PairingRig({ clock, random: createSeededRandom(21) });
    const { pairing } = rig;
    const shadowRandom = createSeededRandom(21);
    const shadowIds = createIdSource(shadowRandom);
    const config = { acceptanceWindowMs: rig.config.timing.pairAcceptMs };
    let shadow: PairingBook = createPairingBook();
    const running = new Set<string>();
    // Every code entry below is from a withheld number: one shared limit, one timer.
    let limitTimers = 0;
    const outcomes = new Set<string>();

    const step = (action: PairingAction, act: () => PairingStepResult): void => {
      const expected = reducePairing(shadow, action, config, {
        now: clock.now(),
        ids: shadowIds,
        random: shadowRandom,
      });
      const mark = rig.bus.mark();
      const result = act();
      if (action.type === 'enterCode') limitTimers = 1;
      outcomes.add(
        expected.outcome === 'rejected' && expected.effects.length > 0
          ? 'rejected with effects'
          : expected.outcome,
      );
      if (expected.outcome === 'ignored') {
        expect(result).toEqual(ok(null));
        expect(rig.bus.since(mark)).toEqual([]);
      } else {
        shadow = expected.state;
        for (const effect of expected.effects) {
          if (effect.type === 'startTimer') running.add(timerKey(effect.timer));
          if (effect.type === 'cancelTimer') running.delete(timerKey(effect.timer));
        }
        expect(result).toEqual(expected.outcome === 'applied' ? ok(null) : err(expected.reason));
        expect(rig.bus.since(mark).map(comparable)).toEqual(busCallsOf(expected.effects));
      }
      expect(rig.scheduler.pendingCount()).toBe(running.size + limitTimers);
    };
    const offerOn = (lane: typeof LANE_A) => {
      const offer = pairing.laneView(lane)?.offer ?? null;
      if (offer === null) throw new Error('Expected an offer.');
      return offer.offerId;
    };

    step({ type: 'laneOpened', lane: LANE_A, ...SCOPE_A }, () =>
      pairing.laneOpened(LANE_A, SCOPE_A),
    );
    step({ type: 'laneOpened', lane: LANE_B, ...SCOPE_B }, () =>
      pairing.laneOpened(LANE_B, SCOPE_B),
    );
    step({ type: 'issueCode', lane: LANE_A, generation: 1, requests: clearCheck(SCOPE_A) }, () =>
      pairing.issueCode(LANE_A, 1, clearCheck(SCOPE_A)),
    );
    const firstCode = rig.code(LANE_A);
    const miss = wrongCode(firstCode);
    step({ type: 'enterCode', callHandle: CALL_1, code: miss }, () =>
      pairing.enterCode(CALL_1, miss, null),
    );
    step({ type: 'enterCode', callHandle: CALL_1, code: firstCode }, () =>
      pairing.enterCode(CALL_1, firstCode, null),
    );
    clock.set(START_MS + 20_000);
    step({ type: 'shopperConfirm', callHandle: CALL_1 }, () => pairing.shopperConfirm(CALL_1));
    const lateOffer = offerOn(LANE_A);
    clock.set(START_MS + 50_000);
    step({ type: 'cashierAccept', lane: LANE_A, generation: 1, offerId: lateOffer }, () =>
      pairing.cashierAccept(LANE_A, 1, lateOffer),
    );
    step({ type: 'issueCode', lane: LANE_A, generation: 1, requests: clearCheck(SCOPE_A) }, () =>
      pairing.issueCode(LANE_A, 1, clearCheck(SCOPE_A)),
    );
    const secondCode = rig.code(LANE_A);
    step({ type: 'enterCode', callHandle: CALL_2, code: secondCode }, () =>
      pairing.enterCode(CALL_2, secondCode, null),
    );
    step({ type: 'shopperConfirm', callHandle: CALL_2 }, () => pairing.shopperConfirm(CALL_2));
    const offer = offerOn(LANE_A);
    step({ type: 'cashierAccept', lane: LANE_A, generation: 1, offerId: offer }, () =>
      pairing.cashierAccept(LANE_A, 1, offer),
    );
    step({ type: 'issueCode', lane: LANE_A, generation: 1, requests: clearCheck(SCOPE_A) }, () =>
      pairing.issueCode(LANE_A, 1, clearCheck(SCOPE_A)),
    );
    step({ type: 'issueCode', lane: LANE_B, generation: 1, requests: clearCheck(SCOPE_B) }, () =>
      pairing.issueCode(LANE_B, 1, clearCheck(SCOPE_B)),
    );
    const codeB = rig.code(LANE_B);
    step({ type: 'enterCode', callHandle: CALL_3, code: codeB }, () =>
      pairing.enterCode(CALL_3, codeB, null),
    );
    step({ type: 'enterCode', callHandle: CALL_4, code: codeB }, () =>
      pairing.enterCode(CALL_4, codeB, null),
    );
    step({ type: 'callEnded', callHandle: CALL_3 }, () => pairing.callEnded(CALL_3));
    step({ type: 'callEnded', callHandle: CALL_3 }, () => pairing.callEnded(CALL_3));
    step({ type: 'basketClosed', lane: LANE_A, ...SCOPE_A }, () =>
      pairing.basketClosed(LANE_A, SCOPE_A),
    );
    step({ type: 'basketClosed', lane: LANE_A, ...SCOPE_A }, () =>
      pairing.basketClosed(LANE_A, SCOPE_A),
    );
    step({ type: 'laneReset', lane: LANE_A, ...SCOPE_A2 }, () =>
      pairing.laneReset(LANE_A, SCOPE_A2),
    );
    step({ type: 'issueCode', lane: LANE_B, generation: 1, requests: clearCheck(SCOPE_B) }, () =>
      pairing.issueCode(LANE_B, 1, clearCheck(SCOPE_B)),
    );
    step({ type: 'laneClosed', lane: LANE_B }, () => pairing.laneClosed(LANE_B));
    step({ type: 'laneClosed', lane: LANE_B }, () => pairing.laneClosed(LANE_B));
    step({ type: 'callEnded', callHandle: CALL_2 }, () => pairing.callEnded(CALL_2));

    expect([...outcomes].sort()).toEqual([
      'applied',
      'ignored',
      'rejected',
      'rejected with effects',
    ]);
  });

  it('[T01] each step’s state is stored before its effects are performed: a listener reading the service as a message arrives sees what the message describes', () => {
    const rig = new PairingRig();
    const problems = watchDelivery(rig);
    const keyOne = rig.pairing.callerKey(CALLER_NUMBER);
    const keyTwo = rig.pairing.callerKey(OTHER_CALLER_NUMBER);
    rig.open(LANE_A, SCOPE_A);
    rig.open(LANE_B, SCOPE_B);

    rig.issue(LANE_A);
    rig.reserve(LANE_A, CALL_1, keyOne);
    expectOk(rig.pairing.shopperReject(CALL_1), 'shopperReject');
    rig.issue(LANE_A);
    rig.reserve(LANE_A, CALL_1, keyOne);
    expectOk(rig.pairing.cashierReject(LANE_A, 1, rig.confirm(CALL_1, LANE_A)), 'cashierReject');
    rig.issue(LANE_A);
    rig.reserve(LANE_A, CALL_1, keyOne);
    rig.confirm(CALL_1, LANE_A);
    rig.scheduler.advanceBy(30_000);
    rig.link(LANE_A, CALL_2, keyTwo);
    rig.link(LANE_B, CALL_3, keyTwo);
    expectOk(rig.pairing.basketClosed(LANE_A, SCOPE_A), 'basketClosed');
    rig.reset(LANE_A, SCOPE_A2);
    rig.link(LANE_A, CALL_1, keyOne);
    expectOk(rig.pairing.callEnded(CALL_1), 'callEnded');
    rig.issue(LANE_A);
    rig.scheduler.advanceBy(90_000);
    expectOk(rig.pairing.laneClosed(LANE_B), 'laneClosed');

    expect(problems).toEqual([]);
    const methods = new Set(rig.bus.calls.map((call) => call.method));
    // Every kind of delivery was watched, and pairing used no other part of the bus.
    expect([...methods].sort()).toEqual(['announce', 'link', 'pairingScreen', 'publish']);
    const kinds = new Set(
      rig.bus.calls.flatMap((call) => (call.method === 'announce' ? [call.announcement.kind] : [])),
    );
    expect([...kinds].sort()).toEqual(['laneEnded', 'pairingLinked', 'pairingNotCompleted']);
  });

  it('[T01] an action for a lane that is not open is refused and changes nothing', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    const unknown = laneLabel('Lane 0Z');
    const mark = rig.bus.mark();
    expect(rig.pairing.issueCode(unknown, 1, clearCheck(SCOPE_A))).toEqual(err('unknownLane'));
    expect(rig.pairing.basketClosed(unknown, SCOPE_A)).toEqual(err('unknownLane'));
    expect(rig.pairing.laneReset(unknown, SCOPE_A2)).toEqual(err('unknownLane'));
    expect(rig.pairing.laneClosed(unknown)).toEqual(err('unknownLane'));
    expect(rig.bus.since(mark)).toEqual([]);
    expect(rig.random.draws()).toBe(0);
  });
});
