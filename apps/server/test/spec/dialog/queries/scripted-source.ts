import { LaneLabelSchema, type Basket, type Event, type Sku } from '@hear-my-cart/contracts';
import {
  activeLineFor,
  applyLineOffer,
  closeBasket,
  createBasket,
  loadSample,
  scanItem,
  setLineQuantity,
  type BasketChange,
  type BasketRefusal,
} from '@hear-my-cart/domain/basket';
import type { Catalog } from '@hear-my-cart/domain/catalog';
import type { BasketScope } from '@hear-my-cart/domain/effects';
import { appendEvents, createEventLog, type EventLogState } from '@hear-my-cart/domain/events';
import { createIdSource, createSeededRandom, type Result } from '@hear-my-cart/domain/kernel';

import type { CallBasketSource } from '../../../../src/services/facade.js';

/*
 * One staffed lane's register, driven by the test, and the basket source of one call on that
 * lane. The basket module makes every change and an event log numbers its events, so the source
 * gives what the register would: a snapshot of a generation, its numbered events in order as they
 * happen, and the call's scope as its link goes live or ends.
 */

const LANE = LaneLabelSchema.parse('Lane 3');

/** The register's clock at the start; each change moves it on by a second. */
const START_MS = 1_000_000;

interface HeldGeneration {
  readonly basket: Basket;
  /** The last sequence of the generation's log. */
  readonly sequence: number;
}

function scopeKey(scope: BasketScope): string {
  return `${scope.basketId}|${String(scope.generation)}`;
}

export class ScriptedRegister {
  readonly #catalog: Catalog;
  readonly #random = createSeededRandom(11);
  readonly #ids = createIdSource(this.#random);
  #now = START_MS;
  #basket: Basket;
  #log: EventLogState;
  #linked: BasketScope | null = null;
  readonly #held = new Map<string, HeldGeneration>();
  readonly #eventListeners = new Map<string, Set<(event: Event) => void>>();
  readonly #scopeListeners = new Set<(scope: BasketScope | null) => void>();

  /** Every numbered event of every generation, in the order the register made them. */
  readonly events: Event[] = [];

  /** The basket source of one call on this lane. */
  readonly source: CallBasketSource;

  constructor(catalog: Catalog) {
    this.#catalog = catalog;
    const started = createBasket({
      id: this.#ids.basketId(),
      generation: 1,
      mode: 'staffed',
      lane: LANE,
    });
    this.#basket = started.basket;
    this.#log = createEventLog({ basketId: started.basket.id, generation: 1 });
    this.#commit(started);

    this.source = {
      scope: () => this.#linked,
      onScope: (listener) => {
        this.#scopeListeners.add(listener);
        return () => {
          this.#scopeListeners.delete(listener);
        };
      },
      snapshot: (scope) => {
        const held = this.#held.get(scopeKey(scope));
        if (held === undefined) return null;
        return { basket: held.basket, sequence: held.sequence, sourceHealth: 'live' };
      },
      events: (scope, listener) => {
        const key = scopeKey(scope);
        const listeners = this.#eventListeners.get(key) ?? new Set<(event: Event) => void>();
        listeners.add(listener);
        this.#eventListeners.set(key, listeners);
        return () => {
          listeners.delete(listener);
        };
      },
    };
  }

  /** The generation the lane holds now. */
  get scope(): BasketScope {
    return { basketId: this.#basket.id, generation: this.#basket.generation };
  }

  loadSample(): void {
    this.#run(loadSample(this.#basket, this.#catalog, this.#ids.commandId(), this.#ids));
  }

  scan(sku: Sku): void {
    this.#run(scanItem(this.#basket, this.#catalog, sku, this.#ids.commandId(), this.#ids));
  }

  setQuantity(sku: Sku, quantity: number): void {
    const line = activeLineFor(this.#basket, sku);
    if (line === null) throw new Error(`No ${sku} is on the bill.`);
    const input = {
      lineId: line.lineId,
      expectedLineVersion: line.version,
      absoluteQuantity: quantity,
    };
    this.#run(setLineQuantity(this.#basket, input, this.#ids.commandId()));
  }

  /** Applies the catalog offer of the item's line. */
  offer(sku: Sku): void {
    const line = activeLineFor(this.#basket, sku);
    if (line === null) throw new Error(`No ${sku} is on the bill.`);
    const input = { lineId: line.lineId, expectedLineVersion: line.version };
    this.#run(applyLineOffer(this.#basket, this.#catalog, input, this.#ids.commandId()));
  }

  /** Reset: closes the generation and starts the next one, empty. */
  reset(): void {
    if (this.#basket.state !== 'CLOSED') this.#run(closeBasket(this.#basket, 'laneReset'));
    const generation = this.#basket.generation + 1;
    const started = createBasket({
      id: this.#ids.basketId(),
      generation,
      mode: 'staffed',
      lane: LANE,
    });
    this.#basket = started.basket;
    this.#log = createEventLog({ basketId: started.basket.id, generation });
    this.#commit(started);
  }

  /** The call's link to the lane's current generation goes live. */
  link(): void {
    this.#setLinked(this.scope);
  }

  /** The call's link ends. */
  unlink(): void {
    this.#setLinked(null);
  }

  #setLinked(scope: BasketScope | null): void {
    this.#linked = scope;
    for (const listener of [...this.#scopeListeners]) listener(scope);
  }

  #run(result: Result<BasketChange, BasketRefusal>): void {
    if (!result.ok) throw new Error(`The register refused the change: ${result.error}.`);
    this.#commit(result.value);
  }

  #commit(change: BasketChange): void {
    this.#now += 1000;
    const appended = appendEvents(this.#log, change.events, {
      now: this.#now,
      ids: this.#ids,
      random: this.#random,
    });
    if (!appended.ok) throw new Error(`The event log refused the change: ${appended.error}.`);
    this.#log = appended.value.log;
    this.#basket = change.basket;
    const key = scopeKey(this.scope);
    const last = appended.value.events.at(-1);
    if (last !== undefined) this.#held.set(key, { basket: change.basket, sequence: last.sequence });
    for (const event of appended.value.events) {
      this.events.push(event);
      for (const listener of [...(this.#eventListeners.get(key) ?? [])]) listener(event);
    }
  }
}
