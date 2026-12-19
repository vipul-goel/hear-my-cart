import type { BasketMode, Event, LaneLabel } from '@hear-my-cart/contracts';
import { applyCommand } from '@hear-my-cart/domain/commands';
import type { BasketScope } from '@hear-my-cart/domain/effects';
import { createIdSource } from '@hear-my-cart/domain/kernel';
import { FIRST_GENERATION, reduceLane } from '@hear-my-cart/domain/lane';
import { describe, expect, it } from 'vitest';

import { createEventBus } from '../bus/index.js';
import { laneLabel, serviceDeps, testCatalog } from '../bus/test-support.js';
import type { EventBus, LaneMessage } from '../ports.js';
import { createStoreCore, type LaneEntry } from './index.js';

/*
 * The mode a store is built with. A store built without one, or as staffed, opens staffed baskets
 * on their lanes. A store built for the solo demo opens baskets of no lane, from a source that is
 * always live, and the label its lane was opened with is in none of its snapshots or events.
 */

/** A label that no other text of a test holds, so that a search for it finds nothing else. */
const LABEL = laneLabel('Lane Zebra');
/** Far longer than any deadline of the store. */
const ONE_DAY_MS = 24 * 60 * 60 * 1_000;

function bench(mode?: BasketMode) {
  const services = serviceDeps();
  const { deps, scheduler } = services;
  const inner = createEventBus(deps);
  /** Every event the store published, its `basketStarted` included, as the bus numbered it. */
  const events: Event[] = [];
  const bus: EventBus = {
    ...inner,
    publish(draft) {
      const event = inner.publish(draft);
      events.push(event);
      return event;
    },
  };
  const store = createStoreCore({
    ...deps,
    bus,
    ids: createIdSource(deps.random),
    ...(mode === undefined ? {} : { mode }),
  });
  let turnedLive = 0;
  store.connect({
    deadline: () => undefined,
    sourceLive: () => {
      turnedLive += 1;
    },
  });
  const catalog = testCatalog();

  const lane = (): LaneEntry => {
    const entry = store.laneOf(LABEL);
    if (entry === null) throw new Error('expected an open lane');
    return entry;
  };

  /** The sample, written the way the register port writes it. */
  const loadSample = (): void => {
    const entry = store.current(lane());
    const result = applyCommand(
      entry.basket,
      {
        type: 'LoadSample',
        commandId: store.ctx().ids.commandId(),
        ...entry.scope,
        requestId: null,
      },
      catalog,
      store.ctx(),
    );
    if (!result.ok) throw new Error(`expected the sample to load, not ${result.error}`);
    store.commitBasket(entry, result.value.basket, result.value.effects);
  };

  const reset = (): BasketScope => {
    const entry = lane();
    const step = reduceLane(
      store.laneState(entry),
      { type: 'reset', generation: store.current(entry).scope.generation },
      store.ctx(),
    );
    if (step.outcome !== 'applied') throw new Error('expected Reset to apply');
    store.commitLane(entry, step.state, step.effects);
    return store.current(entry).scope;
  };

  const health = () => {
    const snapshot = store.port.current(LABEL);
    return { snapshot: snapshot?.sourceHealth, basket: snapshot?.basket.sourceHealth };
  };

  return {
    ...services,
    scheduler,
    bus,
    store,
    events,
    lane,
    loadSample,
    reset,
    health,
    heartbeat: () => {
      store.heartbeat(lane());
    },
    turnedLive: () => turnedLive,
    healthEvents: () =>
      events.flatMap((event) =>
        event.kind === 'sourceHealthChanged' ? [event.payload.sourceHealth] : [],
      ),
    started: () =>
      events.flatMap((event) =>
        event.kind === 'basketStarted'
          ? [{ generation: event.generation, payload: event.payload }]
          : [],
      ),
  };
}

const LIVE = { snapshot: 'live', basket: 'live' };
const STALE = { snapshot: 'stale', basket: 'stale' };

const STAFFED: readonly (readonly [string, BasketMode | undefined])[] = [
  ['with no mode', undefined],
  ['as staffed', 'staffed'],
];

describe('[F01] a store of staffed baskets', () => {
  it.each(STAFFED)(
    '[F01] a store built %s opens a staffed basket with the label of its lane, and Reset keeps both',
    (_, mode) => {
      const { store, started, reset } = bench(mode);
      const scope = store.port.openLane(LABEL);

      expect(store.port.current(LABEL)).toEqual({
        sequence: 0,
        sourceHealth: 'live',
        basket: {
          id: scope.basketId,
          generation: FIRST_GENERATION,
          mode: 'staffed',
          lane: LABEL,
          revision: 0,
          state: 'SCANNING',
          lines: [],
          totalPaise: 0,
          sourceHealth: 'live',
        },
      });
      reset();
      expect(store.port.current(LABEL)?.basket).toMatchObject({
        generation: FIRST_GENERATION + 1,
        mode: 'staffed',
        lane: LABEL,
      });
      expect(started()).toEqual([
        { generation: FIRST_GENERATION, payload: { mode: 'staffed', lane: LABEL } },
        { generation: FIRST_GENERATION + 1, payload: { mode: 'staffed', lane: LABEL } },
      ]);
    },
  );

  it.each(STAFFED)(
    '[F07] the source of a store built %s turns stale once its heartbeats stop, and live again with the next one',
    (_, mode) => {
      const { store, scheduler, deps, health, heartbeat, healthEvents, turnedLive } = bench(mode);
      const { staleAfterMs } = deps.config.timing;
      store.port.openLane(LABEL);

      heartbeat();
      scheduler.advanceBy(staleAfterMs - 1);
      expect(health()).toEqual(LIVE);
      scheduler.advanceBy(1);
      expect(health()).toEqual(STALE);
      expect(healthEvents()).toEqual(['stale']);

      heartbeat();
      expect(health()).toEqual(LIVE);
      expect(healthEvents()).toEqual(['stale', 'live']);
      expect(turnedLive()).toBe(1);
    },
  );
});

describe('[F01] a store of solo baskets', () => {
  it('[F01] a store built for solo opens a solo basket of no lane, from a live source, in its snapshot and in its basketStarted', () => {
    const { store, started } = bench('solo');
    const scope = store.port.openLane(LABEL);

    const snapshot = store.port.current(LABEL);
    expect(snapshot).toEqual({
      sequence: 0,
      sourceHealth: 'live',
      basket: {
        id: scope.basketId,
        generation: FIRST_GENERATION,
        mode: 'solo',
        lane: null,
        revision: 0,
        state: 'SCANNING',
        lines: [],
        totalPaise: 0,
        sourceHealth: 'live',
      },
    });
    expect(store.port.snapshot(scope)).toEqual(snapshot);
    expect(started()).toEqual([
      { generation: FIRST_GENERATION, payload: { mode: 'solo', lane: null } },
    ]);
  });

  it('[F01] every basket that Reset starts in a solo store is solo too, of no lane and from a live source, and so is each one it replaced', () => {
    const { store, started, loadSample, reset } = bench('solo');
    const scopes = [store.port.openLane(LABEL)];
    loadSample();
    scopes.push(reset());
    loadSample();
    scopes.push(reset());

    expect(scopes.map((scope) => scope.generation)).toEqual([1, 2, 3]);
    for (const scope of scopes) {
      expect(store.port.snapshot(scope)).toMatchObject({
        sourceHealth: 'live',
        basket: { mode: 'solo', lane: null, sourceHealth: 'live', generation: scope.generation },
      });
    }
    expect(started()).toEqual(
      [1, 2, 3].map((generation) => ({ generation, payload: { mode: 'solo', lane: null } })),
    );
  });

  it('[F07] the source of a solo basket stays live however long nothing is heard, also once a heartbeat came and after a Reset', () => {
    const { store, scheduler, health, heartbeat, healthEvents, turnedLive, reset } = bench('solo');
    store.port.openLane(LABEL);
    scheduler.advanceBy(ONE_DAY_MS);
    expect(health()).toEqual(LIVE);

    heartbeat();
    // Nothing waits for a second heartbeat.
    expect(scheduler.pendingCount()).toBe(0);
    scheduler.advanceBy(ONE_DAY_MS);
    expect(health()).toEqual(LIVE);

    reset();
    heartbeat();
    scheduler.advanceBy(ONE_DAY_MS);
    expect(health()).toEqual(LIVE);
    expect(healthEvents()).toEqual([]);
    expect(turnedLive()).toBe(0);
  });

  it('[F01] a label opens one solo basket at a time, and can be opened again once it is closed', () => {
    const { store } = bench('solo');
    const first = store.port.openLane(LABEL);
    expect(() => store.port.openLane(LABEL)).toThrow();
    expect(store.port.current(LABEL)?.basket.id).toBe(first.basketId);

    store.port.closeLane(LABEL);
    expect(store.port.current(LABEL)).toBeNull();
    expect(store.port.snapshot(first)).toBeNull();
    const second = store.port.openLane(LABEL);
    expect(second.basketId).not.toBe(first.basketId);
    expect(store.port.current(LABEL)?.basket).toMatchObject({ mode: 'solo', lane: null });
  });
});

describe('[F01] the label a solo lane was opened with', () => {
  /** Everything a store of this mode shows, publishes, delivers and logs over a few steps. */
  function run(mode: BasketMode) {
    const { store, bus, capture, events, loadSample, reset, lane, heartbeat } = bench(mode);
    const messages: LaneMessage[] = [];
    bus.subscribeLane(LABEL, (message) => messages.push(message));
    const first = store.port.openLane(LABEL);
    // A listener that fails has the bus write a log line.
    bus.subscribeBasket(first, () => {
      throw new Error('a listener fails');
    });
    const snapshots: unknown[] = [store.port.current(LABEL)];
    loadSample();
    snapshots.push(store.port.current(LABEL), store.observed(store.current(lane())));
    heartbeat();
    const second = reset();
    snapshots.push(store.port.snapshot(first), store.port.snapshot(second));
    store.port.closeLane(LABEL);
    return { snapshots, events, messages, lines: capture.lines };
  }
  const holdsLabel = (value: unknown, label: LaneLabel = LABEL): boolean =>
    JSON.stringify(value).includes(label);

  it('[F01] it is in no snapshot, event, message or log line of a solo store', () => {
    const { snapshots, events, messages, lines } = run('solo');
    expect(snapshots).not.toContain(null);
    expect(events.map((event) => event.kind)).toEqual([
      'basketStarted',
      'sampleLoaded',
      'basketStateChanged',
      'basketStarted',
    ]);
    expect(messages).toEqual([{ kind: 'laneClosed' }]);
    expect(lines.length).toBeGreaterThan(0);

    expect(holdsLabel(snapshots)).toBe(false);
    expect(holdsLabel(events)).toBe(false);
    expect(holdsLabel(messages)).toBe(false);
    expect(holdsLabel(lines)).toBe(false);
  });

  it('[F01] the same search finds it in the snapshots and events of a staffed store', () => {
    const { snapshots, events } = run('staffed');
    expect(holdsLabel(snapshots)).toBe(true);
    expect(holdsLabel(events)).toBe(true);
  });
});
