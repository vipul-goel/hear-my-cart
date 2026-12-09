import type { CallHandle, LaneLabel, PairingOfferId } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { Effect, PairingTimer } from '../effects.js';
import { PAIRING_CODE_VALIDITY_MS, reducePairing } from './index.js';
import {
  DEFAULT_ACCEPTANCE_WINDOW_MS,
  PairingRig,
  callHandle,
  clearCheck,
  effectsOf,
  expectApplied,
  expectRejected,
  laneLabel,
} from './test-support.js';

const LANE_A = laneLabel('Lane A');
const CALL_1 = callHandle('call-one');

function timer(
  deadline: PairingTimer['deadline'],
  lane: LaneLabel,
  offerId: PairingOfferId,
): PairingTimer {
  return { kind: 'pairing', deadline, lane, offerId };
}

function voidEffects(basketId: string, reason: 'expired' | 'notAccepted'): unknown[] {
  return [
    {
      type: 'publish',
      event: {
        kind: 'pairingChanged',
        basketId,
        generation: 1,
        payload: { status: 'void', voidReason: reason },
      },
    },
    {
      type: 'pairingScreen',
      lane: LANE_A,
      generation: 1,
      screen: {
        kind: 'state',
        status: 'void',
        code: null,
        codeExpiresAt: null,
        voidReason: reason,
      },
    },
  ];
}

function notCompleted(call: CallHandle): Effect {
  return {
    type: 'announce',
    to: { kind: 'call', callHandle: call },
    announcement: { kind: 'pairingNotCompleted' },
  };
}

describe('the 90-second code limit', () => {
  it('[T01] the limit is 90 seconds from issue', () => {
    expect(PAIRING_CODE_VALIDITY_MS).toBe(90_000);
    const rig = new PairingRig({ startMs: 10_000 });
    rig.open(LANE_A);
    rig.issue(LANE_A);
    expect(rig.lane(LANE_A).codeExpiresAt).toBe(100_000);
    expect(rig.scheduler.nextDeadline()).toBe(100_000);
  });

  it('[T01] a code entered just before 90 seconds reserves the lane', () => {
    const rig = new PairingRig({ startMs: 10_000 });
    rig.open(LANE_A);
    const issued = rig.issue(LANE_A);
    rig.advanceTo(99_999);
    expect(rig.lane(LANE_A).status).toBe('issued');
    expectApplied(rig.enter(CALL_1, issued.code));
    expect(rig.lane(LANE_A)).toMatchObject({ status: 'reserved', call: CALL_1 });
  });

  it('[T01] at 90 seconds the validity deadline voids the code and the code is no longer accepted', () => {
    const rig = new PairingRig({ startMs: 10_000 });
    const opened = rig.open(LANE_A);
    const issued = rig.issue(LANE_A);
    const mark = rig.steps.length;
    rig.advanceTo(99_999);
    expect(rig.steps.length).toBe(mark);
    rig.advanceTo(100_000);
    const fired = rig.stepsFrom(mark);
    expect(fired.map((record) => [record.action, record.at])).toEqual([
      [{ type: 'deadline', timer: timer('codeValidity', LANE_A, issued.offerId) }, 100_000],
    ]);
    const [deadlineStep] = fired;
    expect(deadlineStep && effectsOf(deadlineStep.step)).toEqual(
      voidEffects(opened.basketId, 'expired'),
    );
    expectRejected(rig.enter(CALL_1, issued.code), 'codeNotAccepted');
    rig.advanceBy(600_000);
    expect(rig.steps.filter((record) => record.action.type === 'deadline')).toHaveLength(1);
  });

  it('[T01] a code entered at 90 seconds is not accepted even before the deadline is delivered', () => {
    const rig = new PairingRig({ startMs: 10_000 });
    rig.open(LANE_A);
    const issued = rig.issue(LANE_A);
    rig.advanceTo(99_999);
    const before = rig.book;
    const step = rig.enter(CALL_1, issued.code, 100_000);
    expectRejected(step, 'codeNotAccepted');
    expect(step.effects).toEqual([]);
    expect(step.state.lanes.get(LANE_A)).toBe(before.lanes.get(LANE_A));
    rig.advanceTo(100_000);
    expect(rig.lane(LANE_A)).toMatchObject({ status: 'void', voidReason: 'expired' });
  });

  it('[T01] the shopper’s 1 just before 90 seconds confirms, and the acceptance window then runs on', () => {
    const rig = new PairingRig();
    rig.open(LANE_A);
    const issued = rig.reserve(LANE_A, CALL_1);
    rig.advanceTo(89_999);
    expectApplied(rig.confirm(CALL_1));
    const mark = rig.steps.length;
    rig.advanceTo(90_000);
    expect(rig.steps.length).toBe(mark);
    expect(rig.lane(LANE_A)).toMatchObject({ status: 'confirmed', offerExpiresAt: 119_999 });
    rig.advanceTo(119_999);
    expect(rig.stepsFrom(mark).map((record) => record.action)).toEqual([
      { type: 'deadline', timer: timer('acceptance', LANE_A, issued.offerId) },
    ]);
    expect(rig.lane(LANE_A)).toMatchObject({ status: 'void', voidReason: 'notAccepted' });
  });

  it('[T01] at 90 seconds the reservation has lapsed with its code, before or after the deadline is delivered', () => {
    const late = new PairingRig();
    const opened = late.open(LANE_A);
    const issued = late.reserve(LANE_A, CALL_1);
    late.advanceTo(89_999);
    const step = late.confirm(CALL_1, 90_000);
    expectRejected(step, 'notReserved');
    expect(step.effects).toEqual([
      { type: 'cancelTimer', timer: timer('codeValidity', LANE_A, issued.offerId) },
      ...voidEffects(opened.basketId, 'expired'),
    ]);
    expect(late.call(CALL_1).state).toBe('unpaired');
    const mark = late.steps.length;
    late.advanceTo(90_000);
    expect(late.steps.length).toBe(mark);

    const delivered = new PairingRig();
    delivered.open(LANE_A);
    delivered.reserve(LANE_A, CALL_1);
    delivered.advanceTo(90_000);
    expect(delivered.lane(LANE_A)).toMatchObject({ status: 'void', voidReason: 'expired' });
    const before = delivered.book;
    const after = delivered.confirm(CALL_1);
    expectRejected(after, 'notReserved');
    expect(after.state).toBe(before);
    expect(after.effects).toEqual([]);
  });

  it('[T01] Issue code at 90 seconds, before the deadline is delivered, voids the old code as its deadline would and issues a new one', () => {
    const rig = new PairingRig({ startMs: 10_000 });
    const opened = rig.open(LANE_A);
    const old = rig.issue(LANE_A);
    rig.advanceTo(99_999);
    const step = rig.dispatch(
      { type: 'issueCode', lane: LANE_A, generation: 1, requests: clearCheck(opened) },
      100_000,
    );
    expectApplied(step);
    const lane = rig.lane(LANE_A);
    const { code, offerId } = lane;
    if (code === null || offerId === null) throw new Error('No new code was issued.');
    expect(offerId).not.toBe(old.offerId);
    expect(lane).toMatchObject({ status: 'issued', codeExpiresAt: 190_000, basketClosed: false });
    expect(step.effects).toEqual([
      { type: 'cancelTimer', timer: timer('codeValidity', LANE_A, old.offerId) },
      ...voidEffects(opened.basketId, 'expired'),
      { type: 'startTimer', timer: timer('codeValidity', LANE_A, offerId), delayMs: 90_000 },
      {
        type: 'publish',
        event: {
          kind: 'pairingChanged',
          basketId: opened.basketId,
          generation: 1,
          payload: { status: 'issued', voidReason: null },
        },
      },
      {
        type: 'pairingScreen',
        lane: LANE_A,
        generation: 1,
        screen: { kind: 'state', status: 'issued', code, codeExpiresAt: 190_000, voidReason: null },
      },
    ]);
    // The old code's deadline was cancelled with it, so nothing fires when its time comes.
    const mark = rig.steps.length;
    rig.advanceTo(100_000);
    expect(rig.steps.length).toBe(mark);
    expect(rig.lane(LANE_A)).toBe(lane);
  });
});

describe('the acceptance window', () => {
  it('[T01] the window is 30 seconds by default and comes from the configuration', () => {
    expect(DEFAULT_ACCEPTANCE_WINDOW_MS).toBe(30_000);
    for (const windowMs of [DEFAULT_ACCEPTANCE_WINDOW_MS, 45_000]) {
      const rig = new PairingRig({ acceptanceWindowMs: windowMs });
      rig.open(LANE_A);
      const issued = rig.reserve(LANE_A, CALL_1);
      rig.advanceTo(10_000);
      const step = rig.confirm(CALL_1);
      expectApplied(step);
      expect(step.effects).toContainEqual({
        type: 'startTimer',
        timer: timer('acceptance', LANE_A, issued.offerId),
        delayMs: windowMs,
      });
      expect(step.effects).toContainEqual({
        type: 'pairingScreen',
        lane: LANE_A,
        generation: 1,
        screen: { kind: 'offer', offerId: issued.offerId, expiresAt: 10_000 + windowMs },
      });
      expect(rig.lane(LANE_A).offerExpiresAt).toBe(10_000 + windowMs);
    }
  });

  for (const windowMs of [DEFAULT_ACCEPTANCE_WINDOW_MS, 45_000]) {
    const seconds = String(windowMs / 1000);

    /** A lane with a confirmed caller since 10 seconds in, and the window's end. */
    const confirmedAt10s = (): { rig: PairingRig; end: number; offerId: PairingOfferId } => {
      const rig = new PairingRig({ acceptanceWindowMs: windowMs });
      rig.open(LANE_A);
      const { offerId } = rig.reserve(LANE_A, CALL_1);
      rig.advanceTo(10_000);
      expectApplied(rig.confirm(CALL_1));
      return { rig, end: 10_000 + windowMs, offerId };
    };

    it(`[T01] with a ${seconds}-second window the cashier can accept just before it ends`, () => {
      const { rig, end } = confirmedAt10s();
      rig.advanceTo(end - 1);
      expect(rig.lane(LANE_A).status).toBe('confirmed');
      expectApplied(rig.accept(LANE_A));
      expect(rig.lane(LANE_A)).toMatchObject({ status: 'linked', call: CALL_1 });
      expect(rig.call(CALL_1).state).toBe('linked');
    });

    it(`[T01] with a ${seconds}-second window, at its end the code is void (notAccepted) and an accept links nothing`, () => {
      const { rig, end, offerId } = confirmedAt10s();
      const opened = rig.lane(LANE_A);
      const mark = rig.steps.length;
      rig.advanceTo(end - 1);
      expect(rig.steps.length).toBe(mark);
      rig.advanceTo(end);
      const fired = rig.stepsFrom(mark);
      expect(fired.map((record) => [record.action, record.at])).toEqual([
        [{ type: 'deadline', timer: timer('acceptance', LANE_A, offerId) }, end],
      ]);
      const [deadlineStep] = fired;
      expect(deadlineStep && effectsOf(deadlineStep.step)).toEqual([
        ...voidEffects(opened.basketId, 'notAccepted'),
        notCompleted(CALL_1),
      ]);
      const before = rig.book;
      const late = rig.accept(LANE_A, { offerId, generation: 1 });
      expectRejected(late, 'staleOffer');
      expect(late.state).toBe(before);
      expect(late.effects).toEqual([]);
      expect(rig.call(CALL_1).state).toBe('unpaired');
    });

    it(`[T01] with a ${seconds}-second window, an accept or reject at its end before the deadline is delivered links nothing and voids the code`, () => {
      for (const type of ['cashierAccept', 'cashierReject'] as const) {
        const { rig, end, offerId } = confirmedAt10s();
        const opened = rig.lane(LANE_A);
        rig.advanceTo(end - 1);
        const step = rig.dispatch({ type, lane: LANE_A, generation: 1, offerId }, end);
        expectRejected(step, 'staleOffer');
        expect(step.effects).toEqual([
          { type: 'cancelTimer', timer: timer('acceptance', LANE_A, offerId) },
          ...voidEffects(opened.basketId, 'notAccepted'),
          notCompleted(CALL_1),
        ]);
        expect(rig.call(CALL_1).state).toBe('unpaired');
        const mark = rig.steps.length;
        rig.advanceTo(end);
        expect(rig.steps.length).toBe(mark);
      }
    });
  }

  it('[F01] a window that is not a whole number of milliseconds above zero is refused before anything changes', () => {
    const rig = new PairingRig();
    rig.open(LANE_A);
    rig.reserve(LANE_A, CALL_1);
    const ctx = { now: rig.now(), ids: rig.ids, random: rig.random };
    for (const acceptanceWindowMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        reducePairing(
          rig.book,
          { type: 'shopperConfirm', callHandle: CALL_1 },
          { acceptanceWindowMs },
          ctx,
        ),
      ).toThrow(RangeError);
    }
    expect(rig.lane(LANE_A).status).toBe('reserved');
  });
});
