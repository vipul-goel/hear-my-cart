import type { CallHandle, LaneLabel, PairingOfferId } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { Effect } from '../effects.js';
import { createSeededRandom, type RandomSource } from '../kernel/index.js';
import {
  PairingRig,
  callHandle,
  clearCheck,
  effectsOf,
  expectApplied,
  expectRejected,
  laneLabel,
  type RecordedStep,
} from './test-support.js';

const LANE_A = laneLabel('Lane A');
const LANE_B = laneLabel('Lane B');
const LANES = [LANE_A, LANE_B] as const;
const CALL_1 = callHandle('call-one');
const CALL_2 = callHandle('call-two');

function linkEffects(effects: readonly Effect[]): Effect[] {
  return effects.filter((effect) => effect.type === 'link');
}

function linkedTold(call: CallHandle): Effect {
  return {
    type: 'announce',
    to: { kind: 'call', callHandle: call },
    announcement: { kind: 'pairingLinked' },
  };
}

/** True when an effect names the lane or the call anywhere in it. */
function mentions(effect: Effect, name: string): boolean {
  return JSON.stringify(effect).includes(`"${name}"`);
}

describe('two lanes and two calls', () => {
  it('[T01] each call reaches only the lane whose code it entered', () => {
    const rig = new PairingRig();
    const laneA = rig.open(LANE_A);
    const laneB = rig.open(LANE_B);
    const a = rig.issue(LANE_A);
    const b = rig.issue(LANE_B);
    expectApplied(rig.enter(CALL_1, a.code));
    expectApplied(rig.enter(CALL_2, b.code));
    expect(rig.call(CALL_1)).toMatchObject({ state: 'reserved', lane: LANE_A });
    expect(rig.call(CALL_2)).toMatchObject({ state: 'reserved', lane: LANE_B });
    expectApplied(rig.confirm(CALL_1));
    expect(rig.lane(LANE_B)).toMatchObject({ status: 'reserved', call: CALL_2 });
    expectApplied(rig.confirm(CALL_2));
    for (const type of ['cashierAccept', 'cashierReject'] as const) {
      expectRejected(
        rig.dispatch({ type, lane: LANE_A, generation: 1, offerId: b.offerId }),
        'staleOffer',
      );
      expectRejected(
        rig.dispatch({ type, lane: LANE_B, generation: 1, offerId: a.offerId }),
        'staleOffer',
      );
    }
    const mark = rig.steps.length;
    expectApplied(rig.accept(LANE_A));
    expectApplied(rig.accept(LANE_B));
    const effects = rig.effectsFrom(mark);
    expect(linkEffects(effects)).toEqual([
      {
        type: 'link',
        callHandle: CALL_1,
        link: { lane: LANE_A, basketId: laneA.basketId, generation: 1 },
      },
      {
        type: 'link',
        callHandle: CALL_2,
        link: { lane: LANE_B, basketId: laneB.basketId, generation: 1 },
      },
    ]);
    expect(effects.filter((effect) => effect.type === 'announce')).toEqual([
      linkedTold(CALL_1),
      linkedTold(CALL_2),
    ]);
  });

  it('[T01] a reservation held by one call cannot be reserved, confirmed or linked by another', () => {
    const rig = new PairingRig();
    rig.open(LANE_A);
    rig.open(LANE_B);
    rig.issue(LANE_B);
    const held = rig.reserve(LANE_A, CALL_1);
    expectRejected(rig.enter(CALL_2, held.code), 'codeNotAccepted');
    for (const step of [rig.confirm(CALL_2), rig.shopperReject(CALL_2)]) {
      expectRejected(step, 'notReserved');
      expect(step.effects).toEqual([]);
    }
    expect(rig.lane(LANE_A)).toMatchObject({ status: 'reserved', call: CALL_1 });
    expectApplied(rig.confirm(CALL_1));
    expectRejected(rig.enter(CALL_2, held.code), 'codeNotAccepted');
    const mark = rig.steps.length;
    expectApplied(rig.accept(LANE_A));
    expect(linkEffects(rig.effectsFrom(mark))).toEqual([
      {
        type: 'link',
        callHandle: CALL_1,
        link: { lane: LANE_A, basketId: rig.lane(LANE_A).basketId, generation: 1 },
      },
    ]);
    expectRejected(rig.enter(CALL_2, held.code), 'codeNotAccepted');
    expect(rig.call(CALL_2)).toEqual({
      callHandle: CALL_2,
      state: 'unpaired',
      lane: null,
      failedAttempts: 3,
    });
    expect(rig.lane(LANE_B)).toMatchObject({ status: 'issued', call: null });
  });

  it('[T01] a call holding one lane cannot reach the other lane', () => {
    const rig = new PairingRig();
    rig.open(LANE_A);
    rig.open(LANE_B);
    rig.reserve(LANE_A, CALL_1);
    const b = rig.issue(LANE_B);
    expectRejected(rig.enter(CALL_1, b.code), 'callBusy');
    expect(rig.lane(LANE_B)).toMatchObject({ status: 'issued', call: null });
    expectApplied(rig.confirm(CALL_1));
    expect(rig.lane(LANE_B).status).toBe('issued');
    expectRejected(rig.accept(LANE_B), 'notConfirmed');
    expect(rig.call(CALL_1)).toMatchObject({ state: 'confirmed', lane: LANE_A });
    expectApplied(rig.enter(CALL_2, b.code));
    expectApplied(rig.confirm(CALL_2));
    expectApplied(rig.accept(LANE_B));
    expect(rig.call(CALL_1)).toMatchObject({ state: 'confirmed', lane: LANE_A });
    expect(rig.call(CALL_2)).toMatchObject({ state: 'linked', lane: LANE_B });
  });

  it('[T01] resetting one paired lane changes nothing for the other lane and its call', () => {
    const rig = new PairingRig();
    rig.open(LANE_A);
    rig.open(LANE_B);
    rig.link(LANE_A, CALL_1);
    const b = rig.link(LANE_B, CALL_2);
    const laneB = rig.lane(LANE_B);
    const callTwo = rig.book.calls.get(CALL_2);
    const mark = rig.steps.length;
    expectApplied(rig.reset(LANE_A));
    const effects = rig.effectsFrom(mark);
    expect(
      effects.filter((effect) => mentions(effect, LANE_B) || mentions(effect, CALL_2)),
    ).toEqual([]);
    expect(rig.lane(LANE_B)).toBe(laneB);
    expect(rig.book.calls.get(CALL_2)).toBe(callTwo);
    expect(rig.call(CALL_1).state).toBe('unpaired');
    expectRejected(rig.enter(CALL_1, b.code), 'codeNotAccepted');
    expect(rig.lane(LANE_B)).toBe(laneB);
  });

  it('[T01] End on one paired lane changes nothing for the other lane and its call', () => {
    const rig = new PairingRig();
    rig.open(LANE_A);
    rig.open(LANE_B);
    rig.link(LANE_A, CALL_1);
    const b = rig.link(LANE_B, CALL_2);
    const laneB = rig.lane(LANE_B);
    const callTwo = rig.book.calls.get(CALL_2);
    const mark = rig.steps.length;
    expectApplied(rig.closeBasket(LANE_A));
    const effects = rig.effectsFrom(mark);
    expect(
      effects.filter((effect) => mentions(effect, LANE_B) || mentions(effect, CALL_2)),
    ).toEqual([]);
    expect(rig.lane(LANE_B)).toBe(laneB);
    expect(rig.book.calls.get(CALL_2)).toBe(callTwo);
    expect(rig.call(CALL_1).state).toBe('unpaired');
    expectRejected(rig.enter(CALL_1, b.code), 'codeNotAccepted');
    expect(rig.lane(LANE_B)).toBe(laneB);
  });
});

/*
 * Seeded random sequences. Each run drives two lanes and two live calls through random actions,
 * right and wrong: codes of either lane, old and malformed codes, out-of-turn choices, cashier
 * actions naming either lane's offers and old generations, time passing, hang-ups, resets and
 * closes, and, when asked for, End closing a lane's generation. Besides the checks the rig makes
 * after every step, each step is checked for isolation.
 */

interface World {
  readonly rig: PairingRig;
  readonly calls: CallHandle[];
  readonly codes: string[];
  readonly offers: { readonly generation: number; readonly offerId: PairingOfferId }[];
  callsMade: number;
}

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';

/** A call handle with no digits, so no handle can look like a code. */
function newCall(world: World): CallHandle {
  let n = world.callsMade;
  world.callsMade += 1;
  let name = '';
  do {
    name = `${LETTERS.charAt(n % 26)}${name}`;
    n = Math.floor(n / 26);
  } while (n > 0);
  return callHandle(`call-${name}`);
}

function pick<T>(random: RandomSource, items: readonly T[]): T {
  const item = items[random.nextInt(items.length)];
  if (item === undefined) throw new Error('Nothing to pick from.');
  return item;
}

function remember(world: World): void {
  for (const lane of world.rig.book.lanes.values()) {
    if (lane.code !== null && !world.codes.includes(lane.code)) world.codes.push(lane.code);
    if (lane.offerId !== null && !world.offers.some((o) => o.offerId === lane.offerId)) {
      world.offers.push({ generation: lane.generation, offerId: lane.offerId });
    }
  }
}

/**
 * One random move. With `withEnd` the moves also include End closing a lane's generation; without
 * it the draws, and so the moves, are those of a run that has no End.
 */
function randomMove(world: World, random: RandomSource, withEnd = false): void {
  const { rig } = world;
  const lane: LaneLabel = pick(random, LANES);
  const other: LaneLabel = lane === LANE_A ? LANE_B : LANE_A;
  const slot = random.nextInt(world.calls.length);
  const call = world.calls[slot];
  if (call === undefined) throw new Error('No call in that slot.');
  const current = rig.book.lanes.get(lane);
  const generation = current?.generation ?? 1;
  const anyCode = (): string => (world.codes.length > 0 ? pick(random, world.codes) : '000000');
  switch (random.nextInt(withEnd ? 20 : 18)) {
    case 0:
    case 1:
      // A clear check of the lane's request book: only the action itself may be wrong.
      rig.dispatch({
        type: 'issueCode',
        lane,
        generation,
        requests: clearCheck(current ?? rig.lane(other)),
      });
      break;
    case 2:
    case 3:
      rig.enter(call, current?.code ?? anyCode());
      break;
    case 4:
      rig.enter(call, rig.book.lanes.get(other)?.code ?? anyCode());
      break;
    case 5:
      rig.enter(call, anyCode());
      break;
    case 6:
      rig.enter(
        call,
        pick(random, ['', '12345', '1234567', '12a456', 'x', String(random.nextInt(1_000_000))]),
      );
      break;
    case 7:
    case 8:
      rig.confirm(call);
      break;
    case 9:
      rig.shopperReject(call);
      break;
    case 10:
    case 11:
      if (current?.offerId) rig.accept(lane);
      else if (world.offers.length > 0) rig.accept(lane, pick(random, world.offers));
      break;
    case 12:
      if (world.offers.length > 0) {
        const offer = pick(random, world.offers);
        rig.dispatch({
          type: pick(random, ['cashierAccept', 'cashierReject'] as const),
          lane,
          generation: pick(random, [offer.generation, generation, generation + 1]),
          offerId: offer.offerId,
        });
      }
      break;
    case 13:
      if (current?.offerId) rig.cashierReject(lane);
      break;
    case 14:
      rig.advanceBy(pick(random, [0, 1, 999, 5_000, 29_999, 30_000, 45_000, 90_000]));
      break;
    case 15:
      rig.hangUp(call);
      world.calls[slot] = newCall(world);
      break;
    case 16:
      rig.reset(lane);
      break;
    case 18:
    case 19: {
      // Half of these Ends go to a lane with a linked call, if there is one, as most Ends would.
      const linked = [...rig.book.lanes.values()].find((entry) => entry.status === 'linked');
      const target = random.nextInt(2) === 0 && linked !== undefined ? linked : current;
      if (target !== undefined) {
        const named = target.generation;
        rig.dispatch({
          type: 'basketClosed',
          lane: target.lane,
          basketId: target.basketId,
          generation: pick(random, [named, named, named, named + 1]),
        });
      }
      break;
    }
    default:
      rig.close(lane);
      rig.open(lane);
      break;
  }
  remember(world);
}

/** A lane gains a holder only by that call entering its issued, unexpired code, and keeps it. */
function checkIsolation(record: RecordedStep): void {
  const { before, action, at, step } = record;
  const after = step.state;
  for (const [label, lane] of after.lanes) {
    const old = before.lanes.get(label);
    if (old?.generation !== lane.generation || old.basketId !== lane.basketId) {
      expect(lane.call, 'a new generation starts with no call').toBeNull();
      continue;
    }
    if (lane.call !== null && lane.call !== old.call) {
      expect(old.call, `lane ${label} passed from one call to another`).toBeNull();
      expect(action).toEqual({ type: 'enterCode', callHandle: lane.call, code: old.code });
      expect(old.status).toBe('issued');
      expect(at).toBeLessThan(old.codeExpiresAt ?? Number.NEGATIVE_INFINITY);
    }
    if (lane.status === 'confirmed' && old.status !== 'confirmed') {
      expect(action).toEqual({ type: 'shopperConfirm', callHandle: old.call });
    }
  }
  for (const [handle, call] of after.calls) {
    const old = before.calls.get(handle);
    if (old !== undefined && old.lane !== null && call.lane !== null) {
      expect(call.lane, `call ${handle} moved from one lane to another`).toBe(old.lane);
    }
  }
}

describe('seeded random sequences', () => {
  it('[T01] over two lanes and two calls, no call ever takes, confirms or links a lane another call holds', () => {
    const seen = new Map<string, number>();
    const count = (key: string): void => void seen.set(key, (seen.get(key) ?? 0) + 1);
    for (let seed = 1; seed <= 300; seed += 1) {
      const rig = new PairingRig({ seed });
      const world: World = { rig, calls: [], codes: [], offers: [], callsMade: 0 };
      world.calls.push(newCall(world), newCall(world));
      for (const lane of LANES) rig.open(lane);
      const random = createSeededRandom((seed * 7_919) >>> 0);
      for (let move = 0; move < 60; move += 1) {
        const mark = rig.steps.length;
        randomMove(world, random);
        for (const record of rig.stepsFrom(mark)) {
          checkIsolation(record);
          const { step } = record;
          count(step.outcome === 'rejected' ? `refused ${step.reason}` : step.outcome);
          if (record.action.type === 'enterCode' && step.outcome === 'applied') count('reserved');
          for (const effect of effectsOf(step)) {
            if (effect.type === 'link') count(effect.link === null ? 'unlinked' : 'linked');
            if (effect.type === 'publish' && effect.event.kind === 'pairingChanged') {
              const { voidReason } = effect.event.payload;
              if (voidReason !== null) count(`void ${voidReason}`);
            }
            if (effect.type === 'announce') count(`told ${effect.announcement.kind}`);
          }
        }
      }
    }
    const expected = [
      'applied',
      'ignored',
      'reserved',
      'linked',
      'unlinked',
      'refused codeNotAccepted',
      'refused attemptsExhausted',
      'refused callBusy',
      'refused notReserved',
      'refused notConfirmed',
      'refused staleOffer',
      'refused staleGeneration',
      'refused codeOpen',
      'refused callLinked',
      'void expired',
      'void shopperRejected',
      'void cashierRejected',
      'void notAccepted',
      'void abandoned',
      'void laneReset',
      'told pairingLinked',
      'told pairingNotCompleted',
      'told laneEnded',
    ];
    for (const key of expected) expect(seen.get(key) ?? 0, key).toBeGreaterThan(5);
    expect(seen.has('void attemptsExhausted')).toBe(false);
  });

  it('[T01] with End closing generations too, no call takes, confirms or links a lane another call holds, and a closed generation takes no code', () => {
    const seen = new Map<string, number>();
    const count = (key: string): void => void seen.set(key, (seen.get(key) ?? 0) + 1);
    for (let seed = 1; seed <= 300; seed += 1) {
      const rig = new PairingRig({ seed });
      const world: World = { rig, calls: [], codes: [], offers: [], callsMade: 0 };
      world.calls.push(newCall(world), newCall(world));
      for (const lane of LANES) rig.open(lane);
      // Every other run starts with a call linked to the first lane, so End often meets a link.
      const first = world.calls[0];
      if (seed % 2 === 0 && first !== undefined) {
        rig.link(LANE_A, first);
        remember(world);
      }
      const random = createSeededRandom((seed * 7_919) >>> 0);
      for (let move = 0; move < 60; move += 1) {
        const mark = rig.steps.length;
        randomMove(world, random, true);
        for (const record of rig.stepsFrom(mark)) {
          checkIsolation(record);
          const { action, before, step } = record;
          count(step.outcome === 'rejected' ? `refused ${step.reason}` : step.outcome);
          const effects = effectsOf(step);
          if (action.type === 'basketClosed' && step.outcome === 'applied') {
            const held = before.lanes.get(action.lane)?.status;
            count(`End on ${held ?? 'no lane'}`);
            // Whatever the lane held, End leaves no code and no call on that generation.
            expect(step.state.lanes.get(action.lane)).toMatchObject({
              status: 'idle',
              code: null,
              call: null,
              basketClosed: true,
            });
          }
          for (const effect of effects) {
            if (effect.type === 'link') count(effect.link === null ? 'unlinked' : 'linked');
            if (effect.type === 'announce') count(`told ${effect.announcement.kind}`);
          }
        }
      }
    }
    const expected = [
      'applied',
      'ignored',
      'linked',
      'unlinked',
      'End on idle',
      'End on issued',
      'End on reserved',
      'End on confirmed',
      'End on linked',
      'End on void',
      'refused basketClosed',
      'refused staleGeneration',
      'refused codeNotAccepted',
      'refused callBusy',
      'told pairingLinked',
      'told pairingNotCompleted',
      'told laneEnded',
    ];
    for (const key of expected) expect(seen.get(key) ?? 0, key).toBeGreaterThan(5);
  });
});
