import type { BasketState, RequestId } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';
import { createSeededRandom, type RandomSource } from '../kernel/index.js';
import { LANE_REFUSALS, loadSampleOffered, type LaneAction } from './index.js';
import {
  LaneRig,
  SKUS,
  SOLO,
  STAFFED,
  announcementsOf,
  requestId,
  type LaneStep,
} from './test-support.js';

const WALKS = 150;
const STEPS = 60;

/**
 * Every kind of step a walk can take: the action, the basket state it met and what happened. A
 * refusal for another generation is the same whatever the state.
 */
const STEP_KINDS = [
  'ready SCANNING applied',
  'ready SCANNING requestOpen',
  'ready READY ignored',
  'ready READY requestOpen',
  'ready CLOSED basketClosed',
  'ready staleGeneration',
  'end SCANNING applied',
  'end READY applied',
  'end READY requestOpen',
  'end CLOSED basketClosed',
  'end staleGeneration',
  'reset SCANNING applied',
  'reset READY applied',
  'reset CLOSED applied',
  'reset staleGeneration',
];

function kindOf(action: LaneAction, met: BasketState, step: LaneStep): string {
  if (step.outcome === 'rejected' && step.reason === 'staleGeneration') {
    return `${action.type} staleGeneration`;
  }
  return `${action.type} ${met} ${step.outcome === 'rejected' ? step.reason : step.outcome}`;
}

function pick<T>(random: RandomSource, items: readonly T[]): T {
  const item = items[random.nextInt(items.length)];
  if (item === undefined) throw new Error('There was nothing to pick from.');
  return item;
}

/** The generation an action names: mostly the current one, sometimes the one before or after. */
function namedGeneration(random: RandomSource, current: number): number {
  const draw = random.nextInt(10);
  if (draw === 0) return current - 1;
  if (draw === 1) return current + 1;
  return current;
}

/** What a walk saw, gathered over every walk. */
interface Seen {
  readonly kinds: Set<string>;
  readonly refusals: Set<string>;
}

/**
 * One lane's life: requests open and close as the request book would allow (one at a time, never
 * on a CLOSED basket, and none carried into a new generation), the cashier edits, and Ready, End
 * and Reset arrive for the current generation or a neighbouring one. The rig checks every step;
 * this checks the rules that span steps.
 */
function walk(seed: number, seen: Seen): void {
  const random = createSeededRandom(seed);
  const rig = new LaneRig(random.nextInt(4) === 0 ? SOLO : STAFFED, { seed });
  let open: RequestId | null = null;
  let made = 0;
  // True until the current generation's basket changes in any way.
  let fresh = true;
  const blocked = new Map<RequestId, number>();
  const announced = new Map<RequestId, number>();

  for (let index = 0; index < STEPS; index += 1) {
    expect(loadSampleOffered(rig.basket)).toBe(fresh);
    const draw = random.nextInt(12);
    if (draw === 0) {
      if (open === null && rig.basket.state !== 'CLOSED') {
        made += 1;
        open = requestId(`walk${String(seed)}n${String(made)}`);
      }
      continue;
    }
    if (draw === 1) {
      open = null;
      continue;
    }
    if (draw === 2) {
      if (rig.basket.state !== 'CLOSED') {
        if (rig.basket.revision === 0 && random.nextInt(2) === 0) rig.loadSample();
        else rig.scan(pick(random, SKUS));
        fresh = false;
      }
      continue;
    }

    const generation = namedGeneration(random, rig.generation);
    const action: LaneAction =
      draw < 6
        ? { type: 'ready', generation, openRequest: open }
        : draw < 9
          ? { type: 'end', generation, openRequest: open }
          : { type: 'reset', generation };
    const met = rig.basket.state;
    const step = rig.dispatch(action);
    seen.kinds.add(kindOf(action, met, step));
    if (step.outcome === 'rejected') seen.refusals.add(step.reason);

    for (const announcement of announcementsOf(step)) {
      if (announcement.kind !== 'closeBlocked') continue;
      announced.set(announcement.requestId, (announced.get(announcement.requestId) ?? 0) + 1);
    }
    if (step.outcome === 'rejected' && step.reason === 'requestOpen' && open !== null) {
      blocked.set(open, (blocked.get(open) ?? 0) + 1);
    }
    if (step.outcome === 'applied') {
      fresh = action.type === 'reset';
      if (action.type === 'reset') open = null;
    }
  }

  // The shopper heard a block exactly once for each request that blocked Ready or End.
  expect([...announced.keys()].sort()).toEqual([...blocked.keys()].sort());
  for (const count of announced.values()) expect(count).toBe(1);

  // Generations run 1, 2, 3 and so on; each before the current one closed exactly once.
  const logs = rig.logs();
  expect(logs.map((log) => log.generation)).toEqual(logs.map((_, at) => at + 1));
  for (const log of logs) {
    const closes = log.events.filter(
      (event) => event.kind === 'basketStateChanged' && event.payload.to === 'CLOSED',
    ).length;
    const current = log.generation === rig.generation;
    expect(closes).toBe(current && rig.basket.state !== 'CLOSED' ? 0 : 1);
  }
}

describe('random walks', () => {
  it('[T11] [T14] in seeded random sequences of requests, edits, Ready, End and Reset, every rule holds at every step', () => {
    const seen: Seen = { kinds: new Set(), refusals: new Set() };
    for (let seed = 1; seed <= WALKS; seed += 1) walk(seed, seen);
    // The walks reached every kind of step, and no other.
    expect([...seen.kinds].sort()).toEqual([...STEP_KINDS].sort());
    expect([...seen.refusals].sort()).toEqual([...LANE_REFUSALS].sort());
  });
});
