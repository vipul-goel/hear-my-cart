import { describe, expect, it } from 'vitest';
import type { IdSource } from '../kernel/index.js';
import { FIRST_GENERATION, loadSampleOffered, type LaneAction } from './index.js';
import {
  COFFEE,
  LANE,
  LaneRig,
  SOLO,
  STAFFED,
  announcementsOf,
  announcing,
  basketStarted,
  effectsOf,
  publishing,
  requestId,
  seededIds,
  stateChange,
} from './test-support.js';

describe('Reset', () => {
  it('[T14] Reset starts the next generation on the same lane with a new basket ID, empty, SCANNING and at revision 0', () => {
    const rig = new LaneRig(STAFFED, { seed: 11 });
    const predicted = seededIds(11);
    expect(rig.basket.id).toBe(predicted.basketId());
    rig.loadSample();
    rig.scan(COFFEE);
    const old = rig.basket;

    const step = rig.reset();
    expect(step.outcome).toBe('applied');
    expect(rig.state).toEqual({
      basket: {
        id: predicted.basketId(),
        generation: old.generation + 1,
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
    expect(rig.basket.id).not.toBe(old.id);
  });

  it('[T14] Reset of an open basket closes the old generation with laneReset, tells its call the lane ended, then starts the new one', () => {
    for (const state of ['SCANNING', 'READY'] as const) {
      const rig = new LaneRig();
      rig.loadSample();
      if (state === 'READY') rig.ready();
      const old = rig.basket;
      const step = rig.reset();
      const now = rig.basket;
      expect(effectsOf(step)).toEqual([
        publishing({
          basketId: old.id,
          generation: old.generation,
          revision: old.revision + 1,
          kind: 'basketStateChanged',
          payload: { from: state, to: 'CLOSED', reason: 'laneReset' },
        }),
        announcing(old, { kind: 'laneEnded', reason: 'laneReset' }),
        publishing({
          basketId: now.id,
          generation: now.generation,
          revision: 0,
          kind: 'basketStarted',
          payload: { mode: 'staffed', lane: LANE },
        }),
      ]);
      // The old generation's log ends with its close; the new one's starts with basketStarted.
      expect(rig.log(old).at(-1)).toMatchObject({
        kind: 'basketStateChanged',
        payload: { from: state, to: 'CLOSED', reason: 'laneReset' },
      });
      const oldLog = [
        ['basketStarted', 0],
        ['sampleLoaded', 1],
        ...(state === 'READY' ? [['basketStateChanged', 2]] : []),
        ['basketStateChanged', state === 'READY' ? 3 : 2],
      ];
      expect(rig.log(old).map((event) => [event.kind, event.sequence])).toEqual(oldLog);
      expect(rig.log(now).map((event) => [event.kind, event.sequence])).toEqual([
        ['basketStarted', 0],
      ]);
    }
  });

  it('[T14] Reset is a cancellation: it is never reported as a completed checkout', () => {
    for (const state of ['SCANNING', 'READY'] as const) {
      const rig = new LaneRig();
      rig.loadSample();
      if (state === 'READY') rig.ready();
      const step = rig.reset();
      expect(announcementsOf(step)).toEqual([{ kind: 'laneEnded', reason: 'laneReset' }]);
      expect(JSON.stringify(effectsOf(step))).not.toContain('checkoutCompleted');
    }
  });

  it('[T14] after Reset every action naming the old generation is refused with staleGeneration and changes nothing', () => {
    const rig = new LaneRig();
    rig.loadSample();
    rig.ready();
    const old = rig.generation;
    rig.reset();
    const before = rig.state;
    const request = requestId('coffee');
    const actions: LaneAction[] = [
      { type: 'ready', generation: old, openRequest: null },
      { type: 'ready', generation: old, openRequest: request },
      { type: 'end', generation: old, openRequest: null },
      { type: 'end', generation: old, openRequest: request },
      { type: 'reset', generation: old },
    ];
    for (const action of actions) {
      expect(rig.dispatch(action)).toEqual({
        outcome: 'rejected',
        state: before,
        reason: 'staleGeneration',
        effects: [],
      });
    }
    expect(rig.state).toBe(before);
    expect(rig.log(rig.basket)).toHaveLength(1);
  });

  it('[T14] a second Reset sent for the same generation is refused, so a double press starts one new generation', () => {
    const rig = new LaneRig();
    const first = rig.generation;
    expect(rig.reset(first).outcome).toBe('applied');
    const after = rig.state;
    expect(rig.reset(first)).toEqual({
      outcome: 'rejected',
      state: after,
      reason: 'staleGeneration',
      effects: [],
    });
    expect(rig.generation).toBe(first + 1);
    expect(rig.logs()).toHaveLength(2);
  });

  it('[T14] Reset is allowed with a request open, and nothing of the old basket carries over: lines, total, state, revision or the announced block', () => {
    const rig = new LaneRig();
    rig.loadSample();
    rig.ready();
    const request = requestId('coffee');
    rig.end(request);
    const old = rig.state;
    expect(old.blockAnnouncedFor).toBe(request);
    expect(old.basket).toMatchObject({ state: 'READY', revision: 2, totalPaise: 114000 });
    expect(old.basket.lines).toHaveLength(4);

    expect(rig.reset().outcome).toBe('applied');
    expect(rig.state.blockAnnouncedFor).toBeNull();
    expect(rig.basket).toMatchObject({ state: 'SCANNING', revision: 0, lines: [], totalPaise: 0 });
    // Nothing in the new state names the old basket, its lines or the request.
    const text = JSON.stringify(rig.state);
    const oldNames = [old.basket.id, request, ...old.basket.lines.map((line) => line.lineId)];
    for (const name of oldNames) expect(text).not.toContain(name);
  });

  it('[T14] a block announced in the old generation is not remembered in the new one', () => {
    const rig = new LaneRig();
    const request = requestId('coffee');
    expect(announcementsOf(rig.ready(request))).toHaveLength(1);
    expect(announcementsOf(rig.ready(request))).toHaveLength(0);
    rig.reset();
    expect(announcementsOf(rig.ready(request))).toEqual([
      { kind: 'closeBlocked', requestId: request, action: 'ready' },
    ]);
  });

  it('[T14] Reset of a basket already CLOSED by End starts the next generation without a close event and tells the old call nothing', () => {
    for (const by of ['checkout', 'cancellation'] as const) {
      const rig = new LaneRig();
      rig.loadSample();
      if (by === 'checkout') rig.ready();
      rig.end();
      const old = rig.basket;
      expect(old.state).toBe('CLOSED');
      const oldLog = rig.log(old);

      const step = rig.reset();
      expect(step.outcome).toBe('applied');
      const now = rig.basket;
      expect(effectsOf(step)).toEqual([
        publishing({
          basketId: now.id,
          generation: old.generation + 1,
          revision: 0,
          kind: 'basketStarted',
          payload: { mode: 'staffed', lane: LANE },
        }),
      ]);
      expect(announcementsOf(step)).toEqual([]);
      expect(rig.log(old)).toEqual(oldLog);
      expect(now).toMatchObject({
        generation: old.generation + 1,
        revision: 0,
        state: 'SCANNING',
        lines: [],
        totalPaise: 0,
      });
      expect(now.id).not.toBe(old.id);
      expect(rig.state.blockAnnouncedFor).toBeNull();
    }
  });

  it('[T14] each Reset gives the next generation and a basket ID not used before on the lane', () => {
    const rig = new LaneRig();
    const ids = new Set([rig.basket.id]);
    for (let count = 1; count <= 6; count += 1) {
      // Every other generation is closed by End before its Reset.
      if (count % 2 === 0) rig.end();
      expect(rig.reset().outcome).toBe('applied');
      expect(rig.generation).toBe(FIRST_GENERATION + count);
      ids.add(rig.basket.id);
    }
    expect(ids.size).toBe(7);
    expect(rig.logs().map((log) => log.generation)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('[T14] Reset keeps a solo basket solo, with no lane label', () => {
    const rig = new LaneRig(SOLO);
    rig.loadSample();
    const old = rig.basket;
    const step = rig.reset();
    expect(rig.basket).toMatchObject({ mode: 'solo', lane: null, generation: 2, revision: 0 });
    expect(effectsOf(step)).toEqual([
      publishing(stateChange(old, 'CLOSED', 'laneReset')),
      announcing(old, { kind: 'laneEnded', reason: 'laneReset' }),
      publishing(basketStarted(rig.basket)),
    ]);
  });

  it('[T11] [T14] Load sample is offered again on the new generation after Reset', () => {
    const rig = new LaneRig();
    rig.loadSample();
    rig.ready();
    expect(loadSampleOffered(rig.basket)).toBe(false);
    rig.reset();
    expect(loadSampleOffered(rig.basket)).toBe(true);
    rig.loadSample();
    expect(rig.basket.totalPaise).toBe(114000);
    expect(loadSampleOffered(rig.basket)).toBe(false);
  });

  it('[T14] an identifier source that gives the reset basket its own ID again is a programming mistake and throws', () => {
    const repeated = seededIds(21).basketId();
    const ids: IdSource = { ...seededIds(22), basketId: () => repeated };
    const rig = new LaneRig(STAFFED, { ids });
    expect(rig.basket.id).toBe(repeated);
    const before = rig.state;
    expect(() => rig.reset()).toThrow(/basket ID/);
    expect(rig.state).toBe(before);
    expect(rig.generation).toBe(FIRST_GENERATION);
  });
});
