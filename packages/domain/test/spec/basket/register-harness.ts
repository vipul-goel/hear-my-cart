/*
 * Helpers for the register arithmetic specification. They drive the basket through its public
 * functions only and check every basket and event against the contracts schemas.
 */
import {
  BasketIdSchema,
  BasketSchema,
  EventIdSchema,
  EventSchema,
  LaneLabelSchema,
  type Basket,
  type Line,
} from '@hear-my-cart/contracts';
import { expect } from 'vitest';

import basketFixture from '../../../../../fixtures/basket.json' with { type: 'json' };
import type { BasketChange, BasketRefusal } from '../../../src/basket/api.js';
import {
  applyLineOffer,
  createBasket,
  loadSample,
  scanItem,
  setLineQuantity,
} from '../../../src/basket/index.js';
import type { Catalog } from '../../../src/catalog/api.js';
import { createCatalog } from '../../../src/catalog/index.js';
import {
  createIdSource,
  createSeededRandom,
  type IdSource,
  type Result,
} from '../../../src/kernel/index.js';

/** The demo data exactly as the repository ships it. */
export const fixture = basketFixture;
export type Fixture = typeof basketFixture;

export const COFFEE = 'COF-I';
export const RICE = 'RIC';
export const BREAD = 'BRD';
export const TEA = 'TEA';
export const FILTER_COFFEE = 'COF-F';

/** The value, or a failed test naming what was missing. */
export function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`Expected ${what}, found none`);
  return value;
}

/** The value of a result the test expects to be accepted. */
export function unwrap<T, E>(result: Result<T, E>, what: string): T {
  if (!result.ok) throw new Error(`${what} was refused with ${JSON.stringify(result.error)}`);
  return result.value;
}

/** The reason of a result the test expects to be refused. */
export function refusalOf<T, E>(result: Result<T, E>, what: string): E {
  if (result.ok) throw new Error(`${what} was accepted, but it must be refused`);
  return result.error;
}

/** A deep copy of plain data: objects, arrays, maps, sets and primitives. */
export function deepCopy<T>(value: T): T {
  return copyValue(value) as T;
}

function copyValue(value: unknown): unknown {
  if (Array.isArray(value)) return (value as unknown[]).map(copyValue);
  if (value instanceof Map) {
    return new Map(
      [...(value as Map<unknown, unknown>)].map(([key, item]) => [copyValue(key), copyValue(item)]),
    );
  }
  if (value instanceof Set) return new Set([...(value as Set<unknown>)].map(copyValue));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, copyValue(item)]),
    );
  }
  return value;
}

/** A copy of the fixture with one change made to it. */
export function fixtureWith(change: (copy: Fixture) => void): Fixture {
  const copy = deepCopy(basketFixture);
  change(copy);
  return copy;
}

/** The fixture's unit price for an item, in paise. */
export function priceOf(sku: string): number {
  return must(
    basketFixture.catalog.find((item) => item.sku === sku),
    `the fixture item ${sku}`,
  ).unitPricePaise;
}

/** The catalog built from the shipped fixture. */
export function demoCatalog(): Catalog {
  return unwrap(createCatalog(basketFixture), 'The shipped fixture');
}

const CHECK_EVENT_ID = EventIdSchema.parse('evt-spec-check');

/**
 * Checks a basket change: the basket passes `BasketSchema`; every event, once numbered, passes
 * `EventSchema`, names the basket and its generation, and takes the next revision; the basket's
 * revision is the revision of its last event.
 */
export function expectValidChange(previous: Basket | null, change: BasketChange): void {
  BasketSchema.parse(change.basket);
  expect(change.events.length, 'events describing the change').toBeGreaterThan(0);
  const first = previous === null ? 0 : previous.revision + 1;
  change.events.forEach((event, index) => {
    EventSchema.parse({ ...event, eventId: CHECK_EVENT_ID, sequence: first + index, emittedAt: 0 });
    expect(event.basketId).toBe(change.basket.id);
    expect(event.generation).toBe(change.basket.generation);
    expect(event.revision).toBe(first + index);
  });
  expect(change.basket.revision).toBe(first + change.events.length - 1);
}

/**
 * Checks the money rules on a basket of demo items: every amount is a safe, non-negative integer
 * number of paise, unit prices are the fixture's, a line's net is quantity times unit price less
 * its discount, and the total is the sum of the nets with nothing added.
 */
export function expectPaiseArithmetic(basket: Basket): void {
  let sum = 0;
  for (const line of basket.lines) {
    expect(line.unitPricePaise, `unit price of ${line.sku}`).toBe(priceOf(line.sku));
    for (const amount of [line.unitPricePaise, line.discountPaise, line.extendedNetPaise]) {
      expect(Number.isSafeInteger(amount), `${String(amount)} is a safe integer`).toBe(true);
      expect(amount).toBeGreaterThanOrEqual(0);
    }
    expect(line.extendedNetPaise).toBe(line.quantity * line.unitPricePaise - line.discountPaise);
    sum += line.extendedNetPaise;
  }
  expect(Number.isSafeInteger(basket.totalPaise)).toBe(true);
  expect(basket.totalPaise).toBe(sum);
}

/** What a fixture checkpoint records about a basket. */
export interface Checkpoint {
  readonly instantCoffeeQuantity: number;
  readonly riceDiscountPaise: number;
  readonly totalPaise: number;
}

/** The checkpoint values of a basket, read from its active lines. */
export function checkpointOf(basket: Basket): Checkpoint {
  const active = (sku: string): Line | undefined =>
    basket.lines.find((line) => line.sku === sku && line.quantity > 0);
  return {
    instantCoffeeQuantity: active(COFFEE)?.quantity ?? 0,
    riceDiscountPaise: active(RICE)?.discountPaise ?? 0,
    totalPaise: basket.totalPaise,
  };
}

type Attempt = Result<BasketChange, BasketRefusal>;

/**
 * One staffed basket driven through the basket functions. The `try` methods return the result
 * and keep the current basket; the other methods expect acceptance, check the change and keep
 * the new basket.
 */
export class Register {
  readonly catalog: Catalog;
  readonly ids: IdSource;
  #basket: Basket;

  private constructor(catalog: Catalog, ids: IdSource, basket: Basket) {
    this.catalog = catalog;
    this.ids = ids;
    this.#basket = basket;
  }

  /** A new, empty basket at revision 0. */
  static empty(options: { readonly catalog?: Catalog; readonly seed?: number } = {}): Register {
    const catalog = options.catalog ?? demoCatalog();
    const ids = createIdSource(createSeededRandom(options.seed ?? 3));
    const started = createBasket({
      id: BasketIdSchema.parse('basket-arithmetic'),
      generation: 1,
      mode: 'staffed',
      lane: LaneLabelSchema.parse('Lane A'),
    });
    expectValidChange(null, started);
    return new Register(catalog, ids, started.basket);
  }

  /** A new basket with the sample loaded. */
  static sample(options: { readonly catalog?: Catalog; readonly seed?: number } = {}): Register {
    const register = Register.empty(options);
    register.loadSample();
    return register;
  }

  get basket(): Basket {
    return this.#basket;
  }

  /** The active line (quantity above zero) of an item. */
  line(sku: string): Line {
    return must(
      this.#basket.lines.find((line) => line.sku === sku && line.quantity > 0),
      `an active ${sku} line`,
    );
  }

  /** The line with this ID, removed or not. */
  lineById(line: Line): Line {
    return must(
      this.#basket.lines.find((candidate) => candidate.lineId === line.lineId),
      `the line ${line.lineId}`,
    );
  }

  tryLoadSample(): Attempt {
    return this.#attempt(() =>
      loadSample(this.#basket, this.catalog, this.ids.commandId(), this.ids),
    );
  }

  tryScan(sku: string): Attempt {
    return this.#attempt(() =>
      scanItem(this.#basket, this.catalog, sku, this.ids.commandId(), this.ids),
    );
  }

  trySetQuantity(line: Line, absoluteQuantity: number): Attempt {
    return this.#attempt(() =>
      setLineQuantity(
        this.#basket,
        { lineId: line.lineId, expectedLineVersion: line.version, absoluteQuantity },
        this.ids.commandId(),
      ),
    );
  }

  tryApplyOffer(line: Line): Attempt {
    return this.#attempt(() =>
      applyLineOffer(
        this.#basket,
        this.catalog,
        { lineId: line.lineId, expectedLineVersion: line.version },
        this.ids.commandId(),
      ),
    );
  }

  loadSample(): BasketChange {
    return this.#commit(this.tryLoadSample(), 'Load sample');
  }

  scan(sku: string): BasketChange {
    return this.#commit(this.tryScan(sku), `A scan of ${sku}`);
  }

  setQuantity(sku: string, quantity: number): BasketChange {
    return this.#commit(
      this.trySetQuantity(this.line(sku), quantity),
      `Setting ${sku} to ${String(quantity)}`,
    );
  }

  applyOffer(sku: string): BasketChange {
    return this.#commit(this.tryApplyOffer(this.line(sku)), `The offer on ${sku}`);
  }

  /**
   * Expects the attempt to be refused, checks that the basket is exactly as it was (lines,
   * revision and total), and returns the reason.
   */
  expectRefused(attempt: (register: Register) => Attempt, what: string): BasketRefusal {
    const before = deepCopy(this.#basket);
    const reason = refusalOf(attempt(this), what);
    expect(this.#basket).toEqual(before);
    expect(this.#basket.lines).toEqual(before.lines);
    expect(this.#basket.revision).toBe(before.revision);
    expect(this.#basket.totalPaise).toBe(before.totalPaise);
    return reason;
  }

  #attempt(run: () => Attempt): Attempt {
    const before = deepCopy(this.#basket);
    const result = run();
    expect(this.#basket, 'a basket function never changes the basket it is given').toEqual(before);
    return result;
  }

  #commit(result: Attempt, what: string): BasketChange {
    const change = unwrap(result, what);
    expectValidChange(this.#basket, change);
    this.#basket = change.basket;
    return change;
  }
}
