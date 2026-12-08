/*
 * Reset and generations, written from the lane states, the cashier action rules and the hang-up,
 * disconnect and restart rules: Reset is a cancellation that starts a new generation on the same
 * lane with a new basket ID at revision 0; nothing from the old generation carries over, and every
 * command or lane action naming it is refused; Load sample is available only at revision 0 of a
 * generation.
 */
import { BasketIdSchema, type BasketState } from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import type { CommandScope, RegisterCommand } from '../../../src/commands/api.js';
import { classifyRejection } from '../../../src/commands/index.js';
import type { LaneAction } from '../../../src/lane/api.js';
import { FIRST_GENERATION, loadSampleOffered } from '../../../src/lane/index.js';
import {
  COFFEE,
  LANE,
  LaneHarness,
  TEA,
  announcementsIn,
  announcesIn,
  deepCopy,
  effectsOf,
  expectApplied,
  publishedIn,
  stateChangesIn,
} from './lane-harness.js';

describe('[T14] a lane starts clean', () => {
  test('[T14] a staffed lane starts at the first generation with an empty scanning basket and its basketStarted event', () => {
    const h = new LaneHarness();

    BasketIdSchema.parse(h.basket.id);
    expect(h.basket).toMatchObject({
      generation: FIRST_GENERATION,
      mode: 'staffed',
      lane: LANE,
      revision: 0,
      state: 'SCANNING',
      lines: [],
      totalPaise: 0,
    });
    expect(h.state.blockAnnouncedFor).toBeNull();
    expect(publishedIn(h.startEffects)).toEqual([
      expect.objectContaining({
        kind: 'basketStarted',
        basketId: h.basket.id,
        generation: FIRST_GENERATION,
        revision: 0,
        payload: { mode: 'staffed', lane: LANE },
      }),
    ]);
  });

  test('[T14] a solo basket starts at the first generation with no lane', () => {
    const h = new LaneHarness({ mode: 'solo', lane: null });

    expect(h.basket).toMatchObject({
      generation: FIRST_GENERATION,
      mode: 'solo',
      lane: null,
      revision: 0,
      state: 'SCANNING',
      lines: [],
      totalPaise: 0,
    });
    expect(publishedIn(h.startEffects)).toEqual([
      expect.objectContaining({ kind: 'basketStarted', payload: { mode: 'solo', lane: null } }),
    ]);
  });
});

describe('[T11] [T14] Reset', () => {
  test.each<BasketState>(['SCANNING', 'READY'])(
    '[T11] Reset from %s is a cancellation: the old generation closes with reason laneReset and its call hears that the lane ended, never a completed checkout',
    (from) => {
      const h = new LaneHarness();
      h.loadSample();
      if (from === 'READY') expectApplied(h.ready(), 'Ready');
      else h.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
      const old = h.basket;
      const oldCall = h.target();

      const reset = h.reset();

      expectApplied(reset, 'Reset');
      const changes = stateChangesIn(effectsOf(reset));
      expect(changes).toContainEqual({ basketId: old.id, from, to: 'CLOSED', reason: 'laneReset' });
      expect(changes.filter((change) => change.reason === 'checkoutCompleted')).toEqual([]);
      expect(
        announcementsIn(effectsOf(reset)).map((announcement) => announcement.kind),
      ).not.toContain('checkoutCompleted');
      expect(announcesIn(effectsOf(reset))).toEqual([
        {
          type: 'announce',
          to: oldCall,
          announcement: { kind: 'laneEnded', reason: 'laneReset' },
        },
      ]);
      expect(publishedIn(effectsOf(reset)).map((event) => [event.kind, event.basketId])).toEqual([
        ['basketStateChanged', old.id],
        ['basketStarted', h.basket.id],
      ]);
    },
  );

  test('[T14] Reset starts a new generation on the same lane: a new basket ID at revision 0, with nothing carried over', () => {
    const h = new LaneHarness();
    h.loadSample();
    h.scan(TEA);
    const { requestId } = h.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
    h.ready();
    expect(h.state.blockAnnouncedFor).toBe(requestId);
    const old = h.basket;

    expectApplied(h.reset(), 'Reset');

    expect(h.basket.id).not.toBe(old.id);
    expect(h.basket).toMatchObject({
      generation: old.generation + 1,
      mode: old.mode,
      lane: old.lane,
      revision: 0,
      state: 'SCANNING',
      lines: [],
      totalPaise: 0,
    });
    expect(h.state.blockAnnouncedFor).toBeNull();
    expect(loadSampleOffered(h.basket)).toBe(true);
  });

  test('[T14] Reset of a CLOSED basket starts the next generation without closing or announcing the old one again', () => {
    const h = new LaneHarness();
    h.loadSample();
    expectApplied(h.ready(), 'Ready');
    expectApplied(h.end(), 'End');
    const old = h.basket;

    const reset = h.reset();

    expectApplied(reset, 'Reset after End');
    expect(stateChangesIn(effectsOf(reset)).filter((change) => change.basketId === old.id)).toEqual(
      [],
    );
    expect(publishedIn(effectsOf(reset)).map((event) => [event.kind, event.basketId])).toEqual([
      ['basketStarted', h.basket.id],
    ]);
    expect(announcementsIn(effectsOf(reset))).toEqual([]);
    expect(h.basket.id).not.toBe(old.id);
    expect(h.basket).toMatchObject({
      generation: old.generation + 1,
      revision: 0,
      state: 'SCANNING',
    });
  });
});

describe('[T14] references to the old generation after Reset', () => {
  test('[T14] commands naming the old basket or generation are refused with staleGeneration and change nothing', () => {
    const h = new LaneHarness();
    h.loadSample();
    const old = h.basket;
    const oldCoffee = h.line(COFFEE);
    expectApplied(h.reset(), 'Reset');
    const fresh = h.basket;

    const oldScope = (): CommandScope => ({
      ...h.commandScope(),
      basketId: old.id,
      generation: old.generation,
    });

    // At revision 0 a Load sample of the new generation would apply; one naming the old does not.
    expect(h.tryCommand({ type: 'LoadSample', ...oldScope() })).toEqual({
      ok: false,
      error: 'staleGeneration',
    });
    expect(h.basket).toEqual(fresh);

    h.loadSample();
    const loaded = deepCopy(h.basket);
    const coffee = h.line(COFFEE);
    const stale: RegisterCommand[] = [
      {
        type: 'SetQuantity',
        ...oldScope(),
        lineId: oldCoffee.lineId,
        expectedLineVersion: oldCoffee.version,
        absoluteQuantity: 1,
      },
      { type: 'Scan', ...oldScope(), sku: TEA },
      {
        type: 'SetQuantity',
        ...h.commandScope(),
        generation: old.generation,
        lineId: coffee.lineId,
        expectedLineVersion: coffee.version,
        absoluteQuantity: 1,
      },
      {
        type: 'SetQuantity',
        ...h.commandScope(),
        basketId: old.id,
        lineId: coffee.lineId,
        expectedLineVersion: coffee.version,
        absoluteQuantity: 1,
      },
    ];
    for (const command of stale) {
      expect(h.tryCommand(command), command.type).toEqual({ ok: false, error: 'staleGeneration' });
      expect(h.basket).toEqual(loaded);
    }
    expect(classifyRejection('staleGeneration')).toBe('basketClosed');
  });

  test('[T14] lane actions naming another generation are refused with staleGeneration and change nothing', () => {
    const h = new LaneHarness();
    h.loadSample();
    const oldGeneration = h.generation;
    expectApplied(h.reset(), 'Reset');
    const current = deepCopy(h.state);

    const actions: LaneAction[] = [
      { type: 'ready', generation: oldGeneration, openRequest: null },
      { type: 'end', generation: oldGeneration, openRequest: null },
      { type: 'reset', generation: oldGeneration },
      { type: 'ready', generation: h.generation + 1, openRequest: null },
    ];
    for (const action of actions) {
      const step = h.act(action);
      expect(step, `${action.type} for generation ${String(action.generation)}`).toMatchObject({
        outcome: 'rejected',
        reason: 'staleGeneration',
      });
      expect(effectsOf(step)).toEqual([]);
      expect(h.state).toEqual(current);
    }
  });
});

describe('[T14] Load sample', () => {
  test('[T14] Load sample is offered only at revision 0 of a generation, and a LoadSample command anywhere else is refused', () => {
    const h = new LaneHarness();
    expect(loadSampleOffered(h.basket)).toBe(true);

    h.loadSample();
    expect(h.basket.totalPaise).toBe(114_000);
    expect(loadSampleOffered(h.basket)).toBe(false);
    expect(h.tryCommand({ type: 'LoadSample', ...h.commandScope() })).toEqual({
      ok: false,
      error: 'notAtRevisionZero',
    });

    expectApplied(h.ready(), 'Ready');
    expect(loadSampleOffered(h.basket)).toBe(false);
    expect(h.tryCommand({ type: 'LoadSample', ...h.commandScope() })).toEqual({
      ok: false,
      error: 'notAtRevisionZero',
    });

    expectApplied(h.end(), 'End');
    expect(loadSampleOffered(h.basket)).toBe(false);
    expect(h.tryCommand({ type: 'LoadSample', ...h.commandScope() })).toEqual({
      ok: false,
      error: 'basketClosed',
    });

    expectApplied(h.reset(), 'Reset');
    expect(loadSampleOffered(h.basket)).toBe(true);
    h.loadSample();
    const sample = h.basket.lines.map((line) => [line.sku, line.quantity, line.version]);
    expect(sample).toHaveLength(4);
    expect(sample).toEqual(
      expect.arrayContaining([
        ['COF-I', 2, 1],
        ['RIC', 1, 1],
        ['BRD', 1, 1],
        ['TEA', 1, 1],
      ]),
    );
    expect(h.basket.totalPaise).toBe(114_000);
  });

  test('[T14] a basket scanned before Load sample is no longer offered it', () => {
    const h = new LaneHarness();
    h.scan(TEA);

    expect(loadSampleOffered(h.basket)).toBe(false);
    expect(h.tryCommand({ type: 'LoadSample', ...h.commandScope() })).toEqual({
      ok: false,
      error: 'notAtRevisionZero',
    });
  });
});
