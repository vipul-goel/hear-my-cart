/*
 * The store's `laneClosed` hook: when the store calls it while a lane closes, what the hook finds
 * then, and what a hook that throws does to the close.
 */
import type { LaneLabel } from '@hear-my-cart/contracts';
import { createIdSource } from '@hear-my-cart/domain/kernel';
import { describe, expect, it } from 'vitest';

import { createEventBus } from '../bus/index.js';
import { laneLabel, serviceDeps } from '../bus/test-support.js';
import { createStoreCore, type LaneEntry } from './index.js';

const LANE_A = laneLabel('Lane A');
const LANE_B = laneLabel('Lane B');

function bench() {
  const services = serviceDeps();
  const { deps, capture } = services;
  const bus = createEventBus(deps);
  const store = createStoreCore({ ...deps, bus, ids: createIdSource(deps.random) });
  let onClosed: (lane: LaneEntry) => void = () => undefined;
  store.connect({
    deadline: () => undefined,
    sourceLive: () => undefined,
    laneClosed: (lane) => {
      onClosed(lane);
    },
  });

  function laneOf(label: LaneLabel): LaneEntry {
    const lane = store.laneOf(label);
    if (lane === null) throw new Error('expected an open lane');
    return lane;
  }

  /** Records, in order, the hook, each finish of held work and the bus's `laneClosed` of a lane. */
  function watchClose(label: LaneLabel, order: string[]): void {
    store.hold(laneOf(label), () => {
      order.push('held work');
    });
    bus.subscribeLane(label, (message) => {
      if (message.kind === 'laneClosed') order.push('bus');
    });
  }

  return {
    ...services,
    bus,
    store,
    laneOf,
    watchClose,
    whenClosed: (hook: (lane: LaneEntry) => void): void => {
      onClosed = hook;
    },
    problems: () => capture.records().filter((record) => Number(record['level']) >= 40),
  };
}

describe('[T01] the store tells the register core when a lane closes (EC-PAIR-31)', () => {
  it('[T01] closing a lane calls laneClosed once, with the closed lane, after the store has forgotten it and before its held work is finished and the bus delivers laneClosed', () => {
    const { store, laneOf, watchClose, whenClosed, problems } = bench();
    const scope = store.port.openLane(LANE_A);
    store.port.openLane(LANE_B);
    const lane = laneOf(LANE_A);
    const order: string[] = [];
    const found: unknown[] = [];
    whenClosed((closed) => {
      order.push('hook');
      found.push({
        sameEntry: closed === lane,
        open: closed.open,
        byLabel: store.laneOf(LANE_A),
        hasLane: store.port.hasLane(LANE_A),
        snapshot: store.port.snapshot(scope),
        otherLaneOpen: store.port.hasLane(LANE_B),
      });
    });
    watchClose(LANE_A, order);

    store.port.closeLane(LANE_A);
    // Again, and for a label no lane holds: nothing more is called.
    store.port.closeLane(LANE_A);
    store.port.closeLane(laneLabel('Lane C'));

    expect(order).toEqual(['hook', 'held work', 'bus']);
    expect(found).toEqual([
      {
        sameEntry: true,
        open: false,
        byLabel: null,
        hasLane: false,
        snapshot: null,
        otherLaneOpen: true,
      },
    ]);
    expect(problems()).toEqual([]);
  });

  it('[F08] a laneClosed hook that throws is logged with a fixed line, and the close goes on: the held work is finished and the bus delivers laneClosed', () => {
    const { store, watchClose, whenClosed, problems } = bench();
    store.port.openLane(LANE_A);
    store.port.openLane(LANE_B);
    const order: string[] = [];
    whenClosed(() => {
      order.push('hook');
      throw new Error('the hook broke');
    });
    watchClose(LANE_A, order);

    store.port.closeLane(LANE_A);

    expect(order).toEqual(['hook', 'held work', 'bus']);
    expect(store.port.hasLane(LANE_A)).toBe(false);
    expect(problems().map((record) => [record['level'], record['msg']])).toEqual([
      [50, 'Forgetting the rest of a closed lane failed.'],
    ]);
    // The store goes on: another lane still closes, and its hook is called.
    const closed: string[] = [];
    whenClosed((lane) => {
      closed.push(lane.label);
    });
    store.port.closeLane(LANE_B);
    expect(closed).toEqual([LANE_B]);
    expect(store.port.hasLane(LANE_B)).toBe(false);
  });
});
