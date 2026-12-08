import { BasketSchema, type Basket } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';
import type { Effect } from '../effects.js';
import {
  FIRST_GENERATION,
  loadSampleOffered,
  reduceLane,
  startLane,
  type LaneAction,
  type LaneState,
} from './index.js';
import {
  COFFEE,
  LANE,
  LaneRig,
  SOLO,
  STAFFED,
  TEA,
  announcementsOf,
  announcing,
  basketStarted,
  closeBlocked,
  effectsOf,
  eventsOf,
  laneContext,
  publishing,
  requestId,
  seededIds,
  stateChange,
  wordsOf,
} from './test-support.js';

/** A lane with the sample loaded, at revision 1. */
function sampleLane(): LaneRig {
  const rig = new LaneRig();
  rig.loadSample();
  return rig;
}

/** A lane with the sample loaded and marked ready. */
function readyLane(): LaneRig {
  const rig = sampleLane();
  rig.ready();
  return rig;
}

/** A lane whose basket End closed: by a completed checkout from READY, or by a cancellation. */
function closedLane(by: 'checkout' | 'cancellation'): LaneRig {
  const rig = by === 'checkout' ? readyLane() : sampleLane();
  rig.end();
  return rig;
}

const CLOSINGS = ['checkout', 'cancellation'] as const;

describe('startLane', () => {
  it('[F01] a staffed lane starts at the first generation with an empty SCANNING basket on its lane', () => {
    const rig = new LaneRig(STAFFED, { seed: 5 });
    expect(FIRST_GENERATION).toBe(1);
    expect(rig.state).toEqual({
      basket: {
        id: seededIds(5).basketId(),
        generation: FIRST_GENERATION,
        mode: 'staffed',
        lane: LANE,
        revision: 0,
        state: 'SCANNING',
        lines: [],
        totalPaise: 0,
        sourceHealth: 'live',
      },
      blockAnnouncedFor: null,
    });
    expect(BasketSchema.safeParse(rig.basket).success).toBe(true);
  });

  it('[F01] starting publishes only its basketStarted event at revision 0 and announces nothing', () => {
    const rig = new LaneRig(STAFFED);
    expect(rig.started.effects).toEqual([
      publishing({
        basketId: rig.basket.id,
        generation: FIRST_GENERATION,
        revision: 0,
        kind: 'basketStarted',
        payload: { mode: 'staffed', lane: LANE },
      }),
    ]);
    expect(rig.log(rig.basket).map((event) => [event.kind, event.sequence])).toEqual([
      ['basketStarted', 0],
    ]);
  });

  it('[F01] a solo basket starts the same way, with no lane label', () => {
    const rig = new LaneRig(SOLO);
    expect(rig.basket).toMatchObject({
      generation: FIRST_GENERATION,
      mode: 'solo',
      lane: null,
      revision: 0,
      state: 'SCANNING',
      lines: [],
      totalPaise: 0,
    });
    expect(rig.started.effects).toEqual([
      publishing({
        basketId: rig.basket.id,
        generation: FIRST_GENERATION,
        revision: 0,
        kind: 'basketStarted',
        payload: { mode: 'solo', lane: null },
      }),
    ]);
    expect(rig.started.effects).toEqual([publishing(basketStarted(rig.basket))]);
  });

  it('[F01] each start takes a new basket ID from the identifier source', () => {
    const ids = seededIds(9);
    const predicted = seededIds(9);
    const first = startLane(STAFFED, laneContext(ids));
    const second = startLane(SOLO, laneContext(ids));
    expect(first.state.basket.id).toBe(predicted.basketId());
    expect(second.state.basket.id).toBe(predicted.basketId());
    expect(second.state.basket.id).not.toBe(first.state.basket.id);
  });

  it('[F01] a start whose lane label does not match its mode is a programming mistake and throws', () => {
    const ctx = laneContext(seededIds(3));
    expect(() => startLane({ mode: 'solo', lane: LANE }, ctx)).toThrow();
    expect(() => startLane({ mode: 'staffed', lane: null }, ctx)).toThrow();
  });

  it('[F01] the lane reads no clock, draws no random number and mints nothing but basket IDs', () => {
    // This context throws on the clock, on the random source and on any identifier but a basket ID.
    const ctx = laneContext(seededIds(4));
    let state: LaneState = startLane(STAFFED, ctx).state;
    const request = requestId('coffee');
    const actions: ((generation: number) => LaneAction)[] = [
      (generation) => ({ type: 'ready', generation, openRequest: request }),
      (generation) => ({ type: 'ready', generation, openRequest: request }),
      (generation) => ({ type: 'ready', generation, openRequest: null }),
      (generation) => ({ type: 'ready', generation, openRequest: null }),
      (generation) => ({ type: 'end', generation, openRequest: request }),
      (generation) => ({ type: 'end', generation, openRequest: null }),
      (generation) => ({ type: 'end', generation, openRequest: null }),
      (generation) => ({ type: 'reset', generation }),
      (generation) => ({ type: 'end', generation, openRequest: request }),
      (generation) => ({ type: 'reset', generation: generation - 1 }),
      (generation) => ({ type: 'reset', generation }),
    ];
    const outcomes: string[] = [];
    for (const make of actions) {
      const step = reduceLane(state, make(state.basket.generation), ctx);
      outcomes.push(step.outcome === 'rejected' ? step.reason : step.outcome);
      state = step.state;
    }
    expect(outcomes).toEqual([
      'requestOpen',
      'requestOpen',
      'applied',
      'ignored',
      'requestOpen',
      'applied',
      'basketClosed',
      'applied',
      'applied',
      'staleGeneration',
      'applied',
    ]);
    expect(state.basket.generation).toBe(3);
  });
});

describe('Ready', () => {
  it('[T11] with no request open, Ready moves SCANNING to READY, publishes the change and announces basketReady', () => {
    const rig = sampleLane();
    const before = rig.basket;
    const step = rig.ready();
    expect(step.outcome).toBe('applied');
    expect(rig.basket).toEqual({ ...before, revision: before.revision + 1, state: 'READY' });
    expect(effectsOf(step)).toEqual([
      publishing(stateChange(before, 'READY', 'ready')),
      announcing(before, { kind: 'basketReady' }),
    ]);
    expect(stateChange(before, 'READY', 'ready')).toMatchObject({
      payload: { from: 'SCANNING', to: 'READY', reason: 'ready' },
    });
  });

  it('[T11] Ready with a request open is refused with requestOpen: the basket stays SCANNING, the block is published and the shopper told', () => {
    const rig = sampleLane();
    const before = rig.state;
    const request = requestId('coffee');
    const step = rig.ready(request);
    expect(step).toMatchObject({ outcome: 'rejected', reason: 'requestOpen' });
    expect(rig.basket).toBe(before.basket);
    expect(rig.basket.state).toBe('SCANNING');
    expect(rig.state.blockAnnouncedFor).toBe(request);
    expect(effectsOf(step)).toEqual([
      publishing({
        basketId: before.basket.id,
        generation: before.basket.generation,
        requestId: request,
        kind: 'closeBlocked',
        payload: { action: 'ready' },
      }),
      announcing(before.basket, { kind: 'closeBlocked', requestId: request, action: 'ready' }),
    ]);
  });

  it('[T11] a blocked Ready is announced once for a request; each further attempt is published but not announced', () => {
    const rig = sampleLane();
    const request = requestId('coffee');
    expect(announcementsOf(rig.ready(request))).toHaveLength(1);
    const announced = rig.state;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const step = rig.ready(request);
      expect(step).toMatchObject({ outcome: 'rejected', reason: 'requestOpen' });
      expect(step.state).toBe(announced);
      expect(effectsOf(step)).toEqual([publishing(closeBlocked(rig.basket, request, 'ready'))]);
    }
    const blocks = rig.log(rig.basket).filter((event) => event.kind === 'closeBlocked');
    expect(blocks.map((event) => event.requestId)).toEqual([request, request, request, request]);
  });

  it('[T11] on a READY basket, Ready and End blocked by the same request are announced once in all', () => {
    // A request sent while READY: the open request is looked at before Ready on READY is ignored.
    const rig = readyLane();
    const ready = rig.basket;
    const request = requestId('rice');
    const steps = [rig.ready(request), rig.end(request), rig.ready(request), rig.end(request)];
    expect(steps.map((step) => (step.outcome === 'rejected' ? step.reason : step.outcome))).toEqual(
      ['requestOpen', 'requestOpen', 'requestOpen', 'requestOpen'],
    );
    expect(steps.map((step) => announcementsOf(step))).toEqual([
      [{ kind: 'closeBlocked', requestId: request, action: 'ready' }],
      [],
      [],
      [],
    ]);
    expect(steps.map((step) => eventsOf(step))).toEqual([
      [closeBlocked(ready, request, 'ready')],
      [closeBlocked(ready, request, 'end')],
      [closeBlocked(ready, request, 'ready')],
      [closeBlocked(ready, request, 'end')],
    ]);
    expect(rig.basket).toBe(ready);
  });

  it('[T11] once a request closes, a blocked Ready for the next open request is announced once in its turn', () => {
    const rig = sampleLane();
    const first = requestId('coffee');
    const second = requestId('rice');
    const told = [first, first, second, second, second].map(
      (request) => announcementsOf(rig.ready(request)).length,
    );
    expect(told).toEqual([1, 0, 1, 0, 0]);
    expect(rig.state.blockAnnouncedFor).toBe(second);
    expect(rig.basket.state).toBe('SCANNING');
  });

  it('[T11] Ready on a READY basket with no request open is ignored and changes nothing', () => {
    const rig = readyLane();
    const before = rig.state;
    const step = rig.ready();
    expect(step).toEqual({ outcome: 'ignored', state: before });
    expect(step.state).toBe(before);
  });

  it('[T11] Ready on a CLOSED basket is refused with basketClosed before the open request is looked at, and changes nothing', () => {
    for (const by of CLOSINGS) {
      const rig = closedLane(by);
      const before = rig.state;
      for (const request of [null, requestId('coffee')]) {
        const step = rig.ready(request);
        expect(step).toEqual({
          outcome: 'rejected',
          state: before,
          reason: 'basketClosed',
          effects: [],
        });
        expect(step.state).toBe(before);
      }
    }
  });

  it('[T11] Ready naming another generation is refused with staleGeneration before anything else, and changes nothing', () => {
    const lanes = [new LaneRig(), readyLane(), closedLane('checkout')];
    for (const rig of lanes) {
      const before = rig.state;
      for (const generation of [rig.generation - 1, rig.generation + 1]) {
        for (const request of [null, requestId('coffee')]) {
          const step = rig.ready(request, generation);
          expect(step).toEqual({
            outcome: 'rejected',
            state: before,
            reason: 'staleGeneration',
            effects: [],
          });
        }
      }
      expect(rig.state).toBe(before);
    }
  });
});

describe('End', () => {
  it('[T11] End from READY with no request open completes the simulated checkout: CLOSED with checkoutCompleted', () => {
    const rig = readyLane();
    const before = rig.basket;
    const step = rig.end();
    expect(step.outcome).toBe('applied');
    expect(rig.basket).toEqual({ ...before, revision: before.revision + 1, state: 'CLOSED' });
    expect(effectsOf(step)).toEqual([
      publishing({
        basketId: before.id,
        generation: before.generation,
        revision: before.revision + 1,
        kind: 'basketStateChanged',
        payload: { from: 'READY', to: 'CLOSED', reason: 'checkoutCompleted' },
      }),
      announcing(before, { kind: 'checkoutCompleted' }),
    ]);
    expect(rig.state.blockAnnouncedFor).toBeNull();
  });

  it('[T11] a request sent while READY leaves the basket READY, and End is refused with requestOpen until it closes', () => {
    const rig = readyLane();
    const ready = rig.basket;
    const request = requestId('coffee');

    const blocked = rig.end(request);
    expect(blocked).toMatchObject({ outcome: 'rejected', reason: 'requestOpen' });
    expect(rig.basket).toBe(ready);
    expect(effectsOf(blocked)).toEqual([
      publishing({
        basketId: ready.id,
        generation: ready.generation,
        requestId: request,
        kind: 'closeBlocked',
        payload: { action: 'end' },
      }),
      announcing(ready, { kind: 'closeBlocked', requestId: request, action: 'end' }),
    ]);

    const again = rig.end(request);
    expect(again).toMatchObject({ outcome: 'rejected', reason: 'requestOpen' });
    expect(announcementsOf(again)).toEqual([]);
    expect(rig.basket).toBe(ready);

    // The request has closed: End now completes the checkout.
    const done = rig.end();
    expect(done.outcome).toBe('applied');
    expect(rig.basket.state).toBe('CLOSED');
    expect(effectsOf(done)).toEqual([
      publishing(stateChange(ready, 'CLOSED', 'checkoutCompleted')),
      announcing(ready, { kind: 'checkoutCompleted' }),
    ]);
  });

  it('[T11] a blocked End is announced once for a request, and a later blocked Ready for it is not announced again', () => {
    const rig = readyLane();
    const request = requestId('bread');
    const told = [rig.end(request), rig.ready(request), rig.end(request)].map(
      (step) => announcementsOf(step).length,
    );
    expect(told).toEqual([1, 0, 0]);
    expect(rig.basket.state).toBe('READY');
  });

  it('[T11] End from SCANNING is a cancellation allowed with a request open: CLOSED with laneCancelled, announced as laneEnded, never as a checkout', () => {
    for (const request of [requestId('coffee'), null]) {
      const rig = sampleLane();
      // A Ready blocked by the request first: End still cancels.
      if (request !== null) rig.ready(request);
      const before = rig.basket;
      const step = rig.end(request);
      expect(step.outcome).toBe('applied');
      expect(rig.basket).toEqual({ ...before, revision: before.revision + 1, state: 'CLOSED' });
      expect(effectsOf(step)).toEqual([
        publishing({
          basketId: before.id,
          generation: before.generation,
          revision: before.revision + 1,
          kind: 'basketStateChanged',
          payload: { from: 'SCANNING', to: 'CLOSED', reason: 'laneCancelled' },
        }),
        announcing(before, { kind: 'laneEnded', reason: 'laneCancelled' }),
      ]);
      expect(effectsOf(step).flatMap(wordsOf)).not.toContain('checkoutCompleted');
      expect(rig.state.blockAnnouncedFor).toBeNull();
    }
  });

  it('[T11] End on a CLOSED basket is refused with basketClosed and changes nothing', () => {
    for (const by of CLOSINGS) {
      const rig = closedLane(by);
      const before = rig.state;
      for (const request of [null, requestId('coffee')]) {
        expect(rig.end(request)).toEqual({
          outcome: 'rejected',
          state: before,
          reason: 'basketClosed',
          effects: [],
        });
      }
      expect(rig.state).toBe(before);
    }
  });

  it('[T11] End naming another generation is refused with staleGeneration and changes nothing', () => {
    for (const rig of [sampleLane(), readyLane(), closedLane('cancellation')]) {
      const before = rig.state;
      for (const generation of [rig.generation - 1, rig.generation + 1]) {
        for (const request of [null, requestId('coffee')]) {
          expect(rig.end(request, generation)).toEqual({
            outcome: 'rejected',
            state: before,
            reason: 'staleGeneration',
            effects: [],
          });
        }
      }
      expect(rig.state).toBe(before);
    }
  });

  it('[T11] nothing the lane publishes or announces says paid or payment', () => {
    const effects: Effect[] = [];
    const record = (rig: LaneRig): void => {
      effects.push(...rig.started.effects);
      for (const { step } of rig.steps) effects.push(...effectsOf(step));
    };
    const request = requestId('coffee');
    const checkout = readyLane();
    checkout.end(request);
    checkout.ready(request);
    checkout.end();
    checkout.reset();
    record(checkout);
    const cancellation = sampleLane();
    cancellation.ready(request);
    cancellation.end(request);
    cancellation.reset();
    cancellation.reset();
    record(cancellation);

    const words = new Set(effects.flatMap(wordsOf));
    expect([...words].sort()).toEqual(
      [
        'basketReady',
        'basketStarted',
        'basketStateChanged',
        'checkoutCompleted',
        'closeBlocked',
        'laneCancelled',
        'laneEnded',
        'laneReset',
        'ready',
        'end',
        'staffed',
        'SCANNING',
        'READY',
        'CLOSED',
      ].sort(),
    );
    for (const word of words) expect(word).not.toMatch(/paid|payment/i);
  });
});

describe('edits after Ready', () => {
  it('[T11] an edit after Ready returns the basket to SCANNING, so End before a new Ready is a cancellation', () => {
    const rig = readyLane();
    const edit = rig.scan(TEA);
    expect(edit.events.map((event) => event.kind)).toEqual(['basketStateChanged', 'lineChanged']);
    expect(rig.basket.state).toBe('SCANNING');
    const before = rig.basket;
    const step = rig.end();
    expect(effectsOf(step)).toEqual([
      publishing(stateChange(before, 'CLOSED', 'laneCancelled')),
      announcing(before, { kind: 'laneEnded', reason: 'laneCancelled' }),
    ]);
  });

  it('[T11] after an edit, Ready marks the basket ready again with the updated total, which supersedes the earlier review total', () => {
    const rig = readyLane();
    const reviewed = rig.basket.totalPaise;
    rig.scan(TEA);
    const step = rig.ready();
    expect(step.outcome).toBe('applied');
    expect(announcementsOf(step)).toEqual([{ kind: 'basketReady' }]);
    expect(rig.basket.state).toBe('READY');
    expect(reviewed).toBe(114000);
    expect(rig.basket.totalPaise).toBe(130000);
    // Each Ready names the revision it was made at, so the later review is the current one.
    const readies = rig
      .log(rig.basket)
      .filter((event) => event.kind === 'basketStateChanged' && event.payload.reason === 'ready');
    expect(readies.map((event) => event.revision)).toEqual([2, 5]);
    expect(announcementsOf(rig.end())).toEqual([{ kind: 'checkoutCompleted' }]);
  });
});

describe('Load sample offer', () => {
  it('[T11] Load sample is offered on the fresh basket a lane or a solo call starts with', () => {
    expect(loadSampleOffered(new LaneRig(STAFFED).basket)).toBe(true);
    expect(loadSampleOffered(new LaneRig(SOLO).basket)).toBe(true);
  });

  it('[T11] Load sample is not offered once the basket has changed in any way', () => {
    const changed: Basket[] = [];
    changed.push(sampleLane().basket);
    const scanned = new LaneRig();
    scanned.scan(COFFEE);
    changed.push(scanned.basket);
    const ready = new LaneRig();
    ready.ready();
    changed.push(ready.basket);
    const cancelled = new LaneRig();
    cancelled.end();
    changed.push(cancelled.basket);
    changed.push(closedLane('checkout').basket);
    for (const basket of changed) expect(loadSampleOffered(basket)).toBe(false);
  });

  it('[T11] Load sample is offered exactly for a SCANNING basket at revision 0', () => {
    const fresh = new LaneRig().basket;
    const craft = (changes: Partial<Basket>): Basket =>
      BasketSchema.parse({ ...fresh, ...changes });
    expect(loadSampleOffered(craft({}))).toBe(true);
    expect(loadSampleOffered(craft({ state: 'READY' }))).toBe(false);
    expect(loadSampleOffered(craft({ state: 'CLOSED' }))).toBe(false);
    expect(loadSampleOffered(craft({ revision: 1 }))).toBe(false);
    expect(loadSampleOffered(craft({ revision: 3, state: 'READY' }))).toBe(false);
  });
});
