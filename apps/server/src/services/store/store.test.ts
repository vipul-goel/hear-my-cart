import { DraftIdSchema, type Event, type LaneLabel } from '@hear-my-cart/contracts';
import { applyCommand, type RegisterCommand } from '@hear-my-cart/domain/commands';
import type { BasketScope, DraftTimer, Effect, RequestTimer } from '@hear-my-cart/domain/effects';
import { createProjection, projectEvent, resync, type Snapshot } from '@hear-my-cart/domain/events';
import { createIdSource } from '@hear-my-cart/domain/kernel';
import { FIRST_GENERATION, reduceLane } from '@hear-my-cart/domain/lane';
import { describe, expect, it } from 'vitest';

import { createEventBus } from '../bus/index.js';
import {
  countingRandom,
  laneLabel,
  levelsOf,
  serviceDeps,
  testCatalog,
} from '../bus/test-support.js';
import type { LaneMessage } from '../ports.js';
import { createStoreCore, type LaneEntry } from './index.js';

const LANE_A = laneLabel('Lane A');
const LANE_B = laneLabel('Lane B');

function bench() {
  const services = serviceDeps();
  const { deps } = services;
  const bus = createEventBus(deps);
  const store = createStoreCore({ ...deps, bus, ids: createIdSource(deps.random) });
  const deadlines: (RequestTimer | DraftTimer)[] = [];
  const turnedLive: LaneLabel[] = [];
  store.connect({
    deadline: (timer) => deadlines.push(timer),
    sourceLive: (lane) => turnedLive.push(lane.label),
  });
  const catalog = testCatalog();

  const laneOf = (label: LaneLabel): LaneEntry => {
    const lane = store.laneOf(label);
    if (lane === null) throw new Error('expected an open lane');
    return lane;
  };

  const laneMessages = (label: LaneLabel): LaneMessage[] => {
    const seen: LaneMessage[] = [];
    bus.subscribeLane(label, (message) => seen.push(message));
    return seen;
  };

  /** A register write, applied the way the register port applies one. */
  const write = (label: LaneLabel, make: (scope: BasketScope) => RegisterCommand): void => {
    const entry = store.current(laneOf(label));
    const result = applyCommand(entry.basket, make(entry.scope), catalog, store.ctx());
    if (!result.ok) throw new Error(`expected the write to apply, not ${result.error}`);
    store.commitBasket(entry, result.value.basket, result.value.effects);
  };

  const loadSample = (label: LaneLabel): void => {
    write(label, (scope) => ({
      type: 'LoadSample',
      commandId: store.ctx().ids.commandId(),
      ...scope,
      requestId: null,
    }));
  };

  const scan = (label: LaneLabel, sku: string): void => {
    write(label, (scope) => ({
      type: 'Scan',
      commandId: store.ctx().ids.commandId(),
      ...scope,
      requestId: null,
      sku,
    }));
  };

  const ready = (label: LaneLabel): void => {
    const lane = laneOf(label);
    const step = reduceLane(
      store.laneState(lane),
      { type: 'ready', generation: store.current(lane).scope.generation, openRequest: null },
      store.ctx(),
    );
    if (step.outcome !== 'applied') throw new Error('expected Ready to apply');
    store.commitLane(lane, step.state, step.effects);
  };

  return {
    ...services,
    bus,
    store,
    deadlines,
    turnedLive,
    laneOf,
    laneMessages,
    loadSample,
    scan,
    ready,
  };
}

const eventsOf = (messages: readonly LaneMessage[]): Event[] =>
  messages.flatMap((message) => (message.kind === 'event' ? [message.event] : []));

describe('[F07] basket store', () => {
  it('[F01] a lane opens at its first generation, empty and scanning, with its basketStarted at sequence 0', () => {
    const { store, laneMessages } = bench();
    const messages = laneMessages(LANE_A);
    const scope = store.port.openLane(LANE_A);

    expect(scope.generation).toBe(FIRST_GENERATION);
    expect(store.port.hasLane(LANE_A)).toBe(true);
    const snapshot = store.port.current(LANE_A);
    expect(snapshot).toEqual({
      sequence: 0,
      sourceHealth: 'live',
      basket: {
        id: scope.basketId,
        generation: FIRST_GENERATION,
        mode: 'staffed',
        lane: LANE_A,
        revision: 0,
        state: 'SCANNING',
        lines: [],
        totalPaise: 0,
        sourceHealth: 'live',
      },
    });
    expect(store.port.snapshot(scope)).toEqual(snapshot);
    expect(eventsOf(messages)).toEqual([
      expect.objectContaining({ kind: 'basketStarted', sequence: 0, basketId: scope.basketId }),
    ]);
  });

  it('[F01] opening a label that is already open throws and changes nothing', () => {
    const { store, laneMessages } = bench();
    const scope = store.port.openLane(LANE_A);
    const messages = laneMessages(LANE_A);
    expect(() => store.port.openLane(LANE_A)).toThrow();
    expect(messages).toEqual([]);
    expect(store.port.current(LANE_A)?.basket.id).toBe(scope.basketId);
  });

  it("[T01] nothing one lane holds is reachable through another lane's label or scope", () => {
    const { store, laneMessages, loadSample } = bench();
    const toB = laneMessages(LANE_B);
    const a = store.port.openLane(LANE_A);
    const b = store.port.openLane(LANE_B);
    loadSample(LANE_A);

    expect(a.basketId).not.toBe(b.basketId);
    expect(store.port.current(LANE_A)?.basket.totalPaise).toBe(114_000);
    expect(store.port.current(LANE_B)?.basket).toMatchObject({ lines: [], totalPaise: 0 });
    expect(store.port.snapshot({ basketId: a.basketId, generation: 2 })).toBeNull();
    expect(store.port.snapshot({ basketId: b.basketId, generation: 2 })).toBeNull();
    expect(store.port.snapshot(b)?.basket.lane).toBe(LANE_B);
    expect(store.generation({ basketId: a.basketId, generation: 1 })?.lane.label).toBe(LANE_A);
    expect(eventsOf(toB).every((event) => event.basketId === b.basketId)).toBe(true);

    store.port.closeLane(LANE_A);
    expect(store.port.snapshot(a)).toBeNull();
    expect(store.basket(a.basketId)).toBeNull();
    expect(store.port.snapshot(b)?.basket.lane).toBe(LANE_B);
    expect(toB.some((message) => message.kind === 'laneClosed')).toBe(false);
  });

  it('[F07] a snapshot read during any delivery agrees with the events delivered so far', () => {
    const { bus, store, loadSample, ready, scan } = bench();
    const scope = store.port.openLane(LANE_A);
    loadSample(LANE_A);
    ready(LANE_A);
    const seen: { readonly event: Event; readonly snapshot: Snapshot }[] = [];
    bus.subscribeLane(LANE_A, (message) => {
      if (message.kind !== 'event') return;
      const snapshot = store.port.current(LANE_A);
      if (snapshot === null) throw new Error('expected the lane');
      seen.push({ event: message.event, snapshot });
    });

    // An edit of a ready basket: two events from one step, published one after the other.
    scan(LANE_A, 'TEA');
    // An event another service publishes on the generation's log.
    bus.publish({
      kind: 'pairingChanged',
      basketId: scope.basketId,
      generation: scope.generation,
      payload: { status: 'issued', voidReason: null },
    });

    expect(seen.map(({ event }) => event.kind)).toEqual([
      'basketStateChanged',
      'lineChanged',
      'pairingChanged',
    ]);
    const final = store.port.current(LANE_A);
    expect(final?.sequence).toBe(seen[2]?.event.sequence);
    for (const [index, { event, snapshot }] of seen.entries()) {
      expect(snapshot.sequence).toBeGreaterThanOrEqual(event.sequence);
      // A consumer that resynchronises from this snapshot and then hears every event from this
      // one on stays fresh and ends with the store's basket.
      let projection = resync(createProjection(), snapshot);
      for (const later of seen.slice(index))
        projection = projectEvent(projection, later.event).projection;
      expect(projection.fresh).toBe(true);
      expect(projection.basket).toEqual(final?.basket);
    }
  });

  it('[T13] a lane opens live and stays live while no heartbeat has started its source', () => {
    const { scheduler, store } = bench();
    store.port.openLane(LANE_A);
    expect(scheduler.pendingCount()).toBe(0);
    scheduler.advanceBy(10 * 60_000);
    expect(store.port.current(LANE_A)?.sourceHealth).toBe('live');
  });

  it('[T13] a source turns stale staleAfterMs after its last heartbeat, and the next heartbeat turns it live', () => {
    const { deps, scheduler, store, laneOf, laneMessages, turnedLive } = bench();
    const { staleAfterMs } = deps.config.timing;
    const scope = store.port.openLane(LANE_A);
    const messages = laneMessages(LANE_A);
    store.heartbeat(laneOf(LANE_A));

    scheduler.advanceBy(staleAfterMs - 1);
    expect(store.port.current(LANE_A)?.sourceHealth).toBe('live');
    scheduler.advanceBy(1);
    const stale = store.port.current(LANE_A);
    expect(stale?.sourceHealth).toBe('stale');
    expect(stale?.basket.sourceHealth).toBe('stale');
    expect(store.port.snapshot(scope)?.sourceHealth).toBe('stale');
    expect(turnedLive).toEqual([]);

    store.heartbeat(laneOf(LANE_A));
    expect(store.port.current(LANE_A)).toMatchObject({
      sourceHealth: 'live',
      basket: { sourceHealth: 'live' },
    });
    expect(turnedLive).toEqual([LANE_A]);
    expect(
      eventsOf(messages).map((event) =>
        event.kind === 'sourceHealthChanged' ? event.payload.sourceHealth : event.kind,
      ),
    ).toEqual(['stale', 'live']);
  });

  it('[T13] heartbeats every five seconds keep the source live', () => {
    const { deps, scheduler, store, laneOf } = bench();
    store.port.openLane(LANE_A);
    for (let beat = 0; beat < 20; beat += 1) {
      store.heartbeat(laneOf(LANE_A));
      scheduler.advanceBy(deps.config.timing.heartbeatMs);
      expect(store.port.current(LANE_A)?.sourceHealth).toBe('live');
    }
  });

  it('[T07] a deadline fires once: a restart moves it and a cancel stops it', () => {
    const { scheduler, store, laneOf, deadlines } = bench();
    const scope = store.port.openLane(LANE_A);
    const entry = store.current(laneOf(LANE_A));
    const timer: DraftTimer = {
      kind: 'draft',
      draftId: DraftIdSchema.parse('draft-one'),
      ...scope,
    };
    const start: Effect = { type: 'startTimer', timer, delayMs: 1_000 };

    store.commitBook(entry, entry.book, [start]);
    scheduler.advanceBy(500);
    store.commitBook(entry, entry.book, [start]);
    scheduler.advanceBy(999);
    expect(deadlines).toEqual([]);
    scheduler.advanceBy(1);
    expect(deadlines).toEqual([timer]);
    scheduler.advanceBy(60_000);
    expect(deadlines).toEqual([timer]);

    store.commitBook(entry, entry.book, [start]);
    store.commitBook(entry, entry.book, [{ type: 'cancelTimer', timer }]);
    store.commitBook(entry, entry.book, [{ type: 'cancelTimer', timer }]);
    scheduler.advanceBy(60_000);
    expect(deadlines).toEqual([timer]);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('[F08] closing a lane forgets it, cancels its timers, ends its held work and closes it on the bus once', () => {
    const { scheduler, store, laneOf, laneMessages, deadlines } = bench();
    const scope = store.port.openLane(LANE_A);
    const lane = laneOf(LANE_A);
    const entry = store.current(lane);
    const messages = laneMessages(LANE_A);
    store.heartbeat(lane);
    const timer: DraftTimer = {
      kind: 'draft',
      draftId: DraftIdSchema.parse('draft-one'),
      ...scope,
    };
    store.commitBook(entry, entry.book, [{ type: 'startTimer', timer, delayMs: 1_000 }]);
    const finished: string[] = [];
    store.hold(lane, () => finished.push('held'));
    const release = store.hold(lane, () => finished.push('released'));
    release();
    expect(scheduler.pendingCount()).toBe(2);

    store.port.closeLane(LANE_A);
    store.port.closeLane(LANE_A);

    expect(scheduler.pendingCount()).toBe(0);
    expect(finished).toEqual(['held']);
    expect(store.port.hasLane(LANE_A)).toBe(false);
    expect(store.port.current(LANE_A)).toBeNull();
    expect(store.port.snapshot(scope)).toBeNull();
    expect(store.laneOf(LANE_A)).toBeNull();
    expect(lane.open).toBe(false);
    expect(messages).toEqual([{ kind: 'laneClosed' }]);
    scheduler.advanceBy(60_000);
    expect(deadlines).toEqual([]);

    // Work that arrives after the close ends at once.
    store.hold(lane, () => finished.push('late'));
    expect(finished).toEqual(['held', 'late']);

    // The label can open again, as a new lane with nothing of the old one.
    const again = store.port.openLane(LANE_A);
    expect(again.basketId).not.toBe(scope.basketId);
    expect(store.port.current(LANE_A)?.sequence).toBe(0);
  });

  it('[F10] building the store draws no random value and writes no log line', () => {
    const random = countingRandom(5);
    const services = serviceDeps({ random });
    const bus = createEventBus(services.deps);
    createStoreCore({ ...services.deps, bus, ids: createIdSource(random) });
    expect(random.draws()).toBe(0);
    expect(levelsOf(services.capture)).toEqual([]);
  });
});
