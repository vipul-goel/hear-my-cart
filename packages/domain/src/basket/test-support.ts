/*
 * Shared helpers for the basket tests. Nothing outside the tests imports this file.
 */
import {
  BasketSchema,
  EventIdSchema,
  EventSchema,
  FixtureSchema,
  LaneLabelSchema,
  type Basket,
  type BasketMode,
  type CommandId,
  type Line,
  type LineId,
  type Sku,
} from '@hear-my-cart/contracts';
import { expect } from 'vitest';
import basketFixture from '../../../../fixtures/basket.json' with { type: 'json' };
import { createCatalog, type Catalog } from '../catalog/index.js';
import { createIdSource, createSeededRandom, type IdSource, type Result } from '../kernel/index.js';
import {
  activeLineFor,
  applyLineOffer,
  closeBasket,
  createBasket,
  findLine,
  loadSample,
  markReady,
  scanItem,
  setLineQuantity,
  type BasketChange,
  type BasketRefusal,
  type CloseReason,
} from './index.js';

/** The demo fixture, as the contracts schema reads it. */
export const FIXTURE = FixtureSchema.parse(basketFixture);

export const COFFEE: Sku = 'COF-I';
export const RICE: Sku = 'RIC';
export const BREAD: Sku = 'BRD';
export const TEA: Sku = 'TEA';
export const FILTER_COFFEE: Sku = 'COF-F';

export const LANE = LaneLabelSchema.parse('Lane 7');

const EVENT_ID = EventIdSchema.parse('evt-check');
const EMITTED_AT = 1_700_000_000_000;

export function catalogFrom(input: unknown): Catalog {
  const result = createCatalog(input);
  if (!result.ok) throw new Error(`the catalog was refused: ${result.error}`);
  return result.value;
}

export function seededIds(seed: number): IdSource {
  return createIdSource(createSeededRandom(seed));
}

/** The active line of an item, which the test expects to be there. */
export function line(basket: Basket, sku: Sku): Line {
  const found = activeLineFor(basket, sku);
  if (found === null) throw new Error(`no active ${sku} line`);
  return found;
}

/** The line with this ID, removed or not, which the test expects to be there. */
export function lineById(basket: Basket, lineId: LineId): Line {
  const found = findLine(basket, lineId);
  if (found === null) throw new Error(`no line ${lineId}`);
  return found;
}

/** Checks that every object reachable from `value`, functions included, is frozen. */
export function expectDeeplyFrozen(value: unknown, path: string, seen = new Set<unknown>()): void {
  if (value === null || seen.has(value)) return;
  if (typeof value === 'function') {
    expect(Object.isFrozen(value), `${path} is frozen`).toBe(true);
    return;
  }
  if (typeof value !== 'object') return;
  seen.add(value);
  expect(Object.isFrozen(value), `${path} is frozen`).toBe(true);
  for (const key of Reflect.ownKeys(value)) {
    expectDeeplyFrozen(
      (value as Record<PropertyKey, unknown>)[key],
      `${path}.${String(key)}`,
      seen,
    );
  }
}

/**
 * Checks one change against the contracts: the basket passes the basket schema and is deeply
 * frozen; every event names the basket and its generation, carries no request ID, takes the next
 * revision after `before` (revision 0 for a new basket) and passes the event schema once numbered;
 * the basket's revision is its last event's; the last event's lines and total are the basket's.
 */
export function expectValidChange(change: BasketChange, before: Basket | null): void {
  const { basket, events } = change;
  expect(BasketSchema.safeParse(basket).error).toBeUndefined();
  expectDeeplyFrozen(change, 'change');
  expect(events.length).toBeGreaterThan(0);

  const first = before === null ? 0 : before.revision + 1;
  events.forEach((event, index) => {
    expect(Object.hasOwn(event, 'requestId')).toBe(false);
    expect(event.basketId).toBe(basket.id);
    expect(event.generation).toBe(basket.generation);
    expect(event.revision).toBe(first + index);
    const numbered = {
      ...event,
      eventId: EVENT_ID,
      sequence: first + index,
      emittedAt: EMITTED_AT,
    };
    expect(EventSchema.safeParse(numbered).error).toBeUndefined();
  });
  expect(basket.revision).toBe(first + events.length - 1);

  const last = events.at(-1);
  if (last?.kind === 'sampleLoaded') {
    expect(last.payload.lines).toEqual(basket.lines);
    expect(last.payload.totalPaise).toBe(basket.totalPaise);
  }
  if (last?.kind === 'lineChanged') {
    expect(findLine(basket, last.payload.after.lineId)).toEqual(last.payload.after);
    expect(last.payload.totalPaise).toBe(basket.totalPaise);
  }

  if (before !== null) {
    expect([basket.id, basket.generation, basket.mode, basket.lane, basket.sourceHealth]).toEqual([
      before.id,
      before.generation,
      before.mode,
      before.lane,
      before.sourceHealth,
    ]);
  }
}

/** The change of an operation the test expects to be applied, checked by `expectValidChange`. */
export function applied(
  result: Result<BasketChange, BasketRefusal>,
  before: Basket | null,
): BasketChange {
  if (!result.ok) throw new Error(`the change was refused: ${result.error}`);
  expectValidChange(result.value, before);
  return result.value;
}

/**
 * Checks that an operation is refused with `reason` and leaves the basket exactly as it was:
 * lines, revision, total and state.
 */
export function expectRefusal(
  basket: Basket,
  attempt: (basket: Basket) => Result<BasketChange, BasketRefusal>,
  reason: BasketRefusal,
): void {
  const before: unknown = JSON.parse(JSON.stringify(basket));
  expect(attempt(basket)).toEqual({ ok: false, error: reason });
  expect(basket).toEqual(before);
}

/**
 * A catalog, an identifier source for line IDs, and operations that check every change. Line IDs
 * come only from `ids`, so a source with the same seed predicts them; basket and command IDs come
 * from a second source.
 */
export interface Scene {
  readonly catalog: Catalog;
  readonly ids: IdSource;
  readonly command: () => CommandId;
  /** A new basket at revision 0, staffed on `LANE` unless solo. */
  readonly empty: (mode?: BasketMode) => Basket;
  /** A new basket with the sample loaded. */
  readonly sample: () => Basket;
  readonly scan: (basket: Basket, sku: Sku) => BasketChange;
  /** Sets the quantity of the item's active line. */
  readonly setQuantity: (basket: Basket, sku: Sku, quantity: number) => BasketChange;
  /** Applies the offer to the item's active line. */
  readonly offer: (basket: Basket, sku: Sku) => BasketChange;
  readonly ready: (basket: Basket) => BasketChange;
  readonly close: (basket: Basket, reason: CloseReason) => BasketChange;
}

export function scene(options: { readonly seed?: number; readonly catalog?: Catalog } = {}): Scene {
  const seed = options.seed ?? 1;
  const catalog = options.catalog ?? catalogFrom(basketFixture);
  const ids = seededIds(seed);
  const other = seededIds(seed + 7919);
  const command = (): CommandId => other.commandId();

  const empty = (mode: BasketMode = 'staffed'): Basket => {
    const change = createBasket({
      id: other.basketId(),
      generation: 1,
      mode,
      lane: mode === 'solo' ? null : LANE,
    });
    expectValidChange(change, null);
    return change.basket;
  };

  return {
    catalog,
    ids,
    command,
    empty,
    sample: () => {
      const basket = empty();
      return applied(loadSample(basket, catalog, command(), ids), basket).basket;
    },
    scan: (basket, sku) => applied(scanItem(basket, catalog, sku, command(), ids), basket),
    setQuantity: (basket, sku, quantity) => {
      const target = line(basket, sku);
      const input = {
        lineId: target.lineId,
        expectedLineVersion: target.version,
        absoluteQuantity: quantity,
      };
      return applied(setLineQuantity(basket, input, command()), basket);
    },
    offer: (basket, sku) => {
      const target = line(basket, sku);
      const input = { lineId: target.lineId, expectedLineVersion: target.version };
      return applied(applyLineOffer(basket, catalog, input, command()), basket);
    },
    ready: (basket) => applied(markReady(basket), basket),
    close: (basket, reason) => applied(closeBasket(basket, reason), basket),
  };
}
