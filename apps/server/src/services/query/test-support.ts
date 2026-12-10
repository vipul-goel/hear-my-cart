/*
 * Test helpers for the query facade: a register built from the domain's own basket and event-log
 * functions, and a call basket source over it whose deliveries and snapshots each test controls.
 * Nothing here is used by production code.
 */
import {
  LaneLabelSchema,
  type Basket,
  type BasketMode,
  type Event,
  type Generation,
  type Line,
  type LineId,
  type SourceHealth,
} from '@hear-my-cart/contracts';
import {
  activeLineFor,
  applyLineOffer,
  closeBasket,
  createBasket,
  loadSample,
  markReady,
  scanItem,
  setLineQuantity,
  type BasketChange,
  type BasketRefusal,
  type CloseReason,
} from '@hear-my-cart/domain/basket';
import { createCatalog, type Catalog } from '@hear-my-cart/domain/catalog';
import type { BasketScope, EventDraft } from '@hear-my-cart/domain/effects';
import {
  appendEvents,
  createEventLog,
  type EventLogState,
  type Snapshot,
} from '@hear-my-cart/domain/events';
import {
  createIdSource,
  createSeededRandom,
  type IdSource,
  type RandomSource,
  type Result,
} from '@hear-my-cart/domain/kernel';

import fixture from '../../../../../fixtures/basket.json' with { type: 'json' };
import type { CallBasketSource, Unsubscribe } from '../facade.js';

/** The SKUs of the demo catalog. */
export const SKU = {
  coffee: 'COF-I',
  rice: 'RIC',
  bread: 'BRD',
  tea: 'TEA',
  filterCoffee: 'COF-F',
} as const;

/** When the test register's clock starts. */
const START_MS = Date.UTC(2026, 0, 5, 9, 30);

/**
 * The demo catalog, with the completeness the fixture declares unless a test says otherwise.
 * `without` leaves one item out, with its sample line and offer.
 */
export function testCatalog(
  options: {
    readonly prices?: boolean;
    readonly discounts?: boolean;
    readonly without?: string;
  } = {},
): Catalog {
  const kept = (entry: { readonly sku: string }): boolean => entry.sku !== options.without;
  const built = createCatalog({
    ...fixture,
    completeness: {
      prices: options.prices ?? fixture.completeness.prices,
      discounts: options.discounts ?? fixture.completeness.discounts,
    },
    catalog: fixture.catalog.filter(kept),
    offers: fixture.offers.filter(kept),
    sampleLines: fixture.sampleLines.filter(kept),
  });
  if (!built.ok) throw new Error('expected the fixture to build a catalog');
  return built.value;
}

/** A call basket source whose deliveries and snapshots the test controls. */
export interface TestSource extends CallBasketSource {
  /** Links the call to a basket generation, or ends its link, and tells the scope listeners. */
  link(scope: BasketScope | null): void;
  /** From now on the register's events are stored but not delivered until `deliver` is called. */
  holdEvents(): void;
  /** From now on every event is delivered as the register stores it. */
  deliverAsStored(): void;
  /**
   * Delivers events to the listeners of a generation: by default the generation of each event.
   * Any event may be delivered, any number of times, in any order.
   */
  deliver(events: readonly Event[], to?: BasketScope): void;
  /** `register` gives the register's snapshot of a generation it holds; `none` gives null. */
  snapshotsFrom(mode: 'register' | 'none'): void;
  /** How many snapshots were asked for. */
  snapshotReads(): number;
  /** How many listeners are subscribed to the events of any generation. */
  eventListeners(): number;
  /** How many scope listeners are subscribed. */
  scopeListeners(): number;
}

/** A register lane, or a solo basket, with the events of every generation it started. */
export interface TestRegister {
  readonly catalog: Catalog;
  readonly source: TestSource;
  /** The current generation. */
  scope(): BasketScope;
  basket(): Basket;
  /** The active line of an item. Throws when the item has none. */
  line(sku: string): Line;
  /** The line with this ID, removed or not. Throws when the basket has none. */
  lineById(lineId: LineId): Line;
  /** Every event stored for a generation, in order: the current one by default. */
  history(scope?: BasketScope): readonly Event[];
  loadSample(): readonly Event[];
  scan(sku: string): readonly Event[];
  /** Sets the absolute quantity of an item's active line. */
  setQuantity(sku: string, quantity: number): readonly Event[];
  applyOffer(sku: string): readonly Event[];
  ready(): readonly Event[];
  close(reason: CloseReason): readonly Event[];
  /** The source turned live or stale. */
  health(health: SourceHealth): readonly Event[];
  /** A pairing change on the lane: an event that changes nothing in the basket. */
  pairing(): readonly Event[];
  /** Reset: the current generation closes and the next one starts empty under a new basket ID. */
  reset(): BasketScope;
}

interface GenerationRecord {
  basket: Basket;
  log: EventLogState;
  health: SourceHealth;
  readonly events: Event[];
}

function keyOf(scope: BasketScope): string {
  return `${scope.basketId}#${String(scope.generation)}`;
}

function accepted(change: Result<BasketChange, BasketRefusal>): BasketChange {
  if (!change.ok) throw new Error(`the test register refused the change (${change.error})`);
  return change.value;
}

export function createTestRegister(
  options: { readonly mode?: BasketMode; readonly catalog?: Catalog; readonly seed?: number } = {},
): TestRegister {
  const mode = options.mode ?? 'staffed';
  const catalog = options.catalog ?? testCatalog();
  const random: RandomSource = createSeededRandom(options.seed ?? 11);
  const ids: IdSource = createIdSource(random);
  const lane = mode === 'staffed' ? LaneLabelSchema.parse('Lane 4') : null;
  let now = START_MS;

  const generations = new Map<string, GenerationRecord>();
  let current: BasketScope = { basketId: ids.basketId(), generation: 0 };

  const eventListeners = new Set<{
    readonly key: string;
    readonly listener: (event: Event) => void;
  }>();
  const scopeListeners = new Set<(scope: BasketScope | null) => void>();
  let linked: BasketScope | null = null;
  let holding = false;
  let snapshotMode: 'register' | 'none' = 'register';
  let reads = 0;

  function record(scope: BasketScope): GenerationRecord {
    const found = generations.get(keyOf(scope));
    if (found === undefined) throw new Error('the test register holds no such generation');
    return found;
  }

  function deliver(events: readonly Event[], to?: BasketScope): void {
    for (const event of events) {
      const key = keyOf(to ?? { basketId: event.basketId, generation: event.generation });
      for (const subscription of [...eventListeners]) {
        if (subscription.key === key) subscription.listener(event);
      }
    }
  }

  function store(
    scope: BasketScope,
    drafts: readonly EventDraft[],
    basket: Basket | null,
  ): Event[] {
    const target = record(scope);
    now += 1000;
    const appended = appendEvents(target.log, drafts, { now, ids, random });
    if (!appended.ok) throw new Error(`the test event log refused a draft (${appended.error})`);
    target.log = appended.value.log;
    if (basket !== null) target.basket = basket;
    const events = [...appended.value.events];
    target.events.push(...events);
    if (!holding) deliver(events);
    return events;
  }

  function change(made: Result<BasketChange, BasketRefusal>): Event[] {
    const { basket, events } = accepted(made);
    return store(current, events, basket);
  }

  function startGeneration(scope: BasketScope): void {
    const started = createBasket({ id: scope.basketId, generation: scope.generation, mode, lane });
    generations.set(keyOf(scope), {
      basket: started.basket,
      log: createEventLog(scope),
      health: 'live',
      events: [],
    });
    store(scope, started.events, started.basket);
  }

  function activeLine(sku: string): Line {
    const line = activeLineFor(record(current).basket, sku);
    if (line === null) throw new Error(`the test basket has no active line for ${sku}`);
    return line;
  }

  const source: TestSource = {
    scope: () => linked,
    onScope(listener): Unsubscribe {
      scopeListeners.add(listener);
      return () => {
        scopeListeners.delete(listener);
      };
    },
    snapshot(scope): Snapshot | null {
      reads += 1;
      if (snapshotMode === 'none') return null;
      const found = generations.get(keyOf(scope));
      if (found === undefined) return null;
      return {
        basket: found.basket,
        sequence: found.log.nextSequence - 1,
        sourceHealth: found.health,
      };
    },
    events(scope, listener): Unsubscribe {
      const subscription = { key: keyOf(scope), listener };
      eventListeners.add(subscription);
      return () => {
        eventListeners.delete(subscription);
      };
    },
    link(scope) {
      linked = scope;
      for (const listener of [...scopeListeners]) listener(scope);
    },
    holdEvents() {
      holding = true;
    },
    deliverAsStored() {
      holding = false;
    },
    deliver,
    snapshotsFrom(next) {
      snapshotMode = next;
    },
    snapshotReads: () => reads,
    eventListeners: () => eventListeners.size,
    scopeListeners: () => scopeListeners.size,
  };

  startGeneration(current);

  return {
    catalog,
    source,
    scope: () => current,
    basket: () => record(current).basket,
    line: activeLine,
    lineById(lineId) {
      const line = record(current).basket.lines.find((candidate) => candidate.lineId === lineId);
      if (line === undefined) throw new Error('the test basket has no such line');
      return line;
    },
    history: (scope) => [...record(scope ?? current).events],
    loadSample: () => change(loadSample(record(current).basket, catalog, ids.commandId(), ids)),
    scan: (sku) => change(scanItem(record(current).basket, catalog, sku, ids.commandId(), ids)),
    setQuantity(sku, quantity) {
      const line = activeLine(sku);
      return change(
        setLineQuantity(
          record(current).basket,
          { lineId: line.lineId, expectedLineVersion: line.version, absoluteQuantity: quantity },
          ids.commandId(),
        ),
      );
    },
    applyOffer(sku) {
      const line = activeLine(sku);
      return change(
        applyLineOffer(
          record(current).basket,
          catalog,
          { lineId: line.lineId, expectedLineVersion: line.version },
          ids.commandId(),
        ),
      );
    },
    ready: () => change(markReady(record(current).basket)),
    close: (reason) => change(closeBasket(record(current).basket, reason)),
    health(health) {
      const target = record(current);
      target.health = health;
      return store(
        current,
        [
          {
            kind: 'sourceHealthChanged',
            basketId: current.basketId,
            generation: current.generation,
            payload: { sourceHealth: health },
          },
        ],
        null,
      );
    },
    pairing() {
      return store(
        current,
        [
          {
            kind: 'pairingChanged',
            basketId: current.basketId,
            generation: current.generation,
            payload: { status: 'linked', voidReason: null },
          },
        ],
        null,
      );
    },
    reset() {
      change(closeBasket(record(current).basket, 'laneReset'));
      const generation: Generation = current.generation + 1;
      current = { basketId: ids.basketId(), generation };
      startGeneration(current);
      return current;
    },
  };
}
