/**
 * Builders shared by the tests of the commands, the executor and the fault-injecting register: the
 * demo catalog, a seeded step context, baskets made by the basket module, commands bound to one
 * basket generation, and checks against the contracts schemas. Only test files import this file.
 */
import {
  BasketIdSchema,
  BasketSchema,
  EventIdSchema,
  EventSchema,
  LaneLabelSchema,
  RequestIdSchema,
  type Basket,
  type BasketId,
  type BasketMode,
  type Generation,
  type Line,
  type LineId,
  type RequestId,
  type Sku,
} from '@hear-my-cart/contracts';
import { expect } from 'vitest';
import basketFixture from '../../../../fixtures/basket.json' with { type: 'json' };
import {
  activeLineFor,
  closeBasket,
  createBasket,
  findLine,
  markReady,
  type CloseReason,
} from '../basket/index.js';
import { STANDARD_VARIANT, createCatalog, type Catalog } from '../catalog/index.js';
import type { AnnounceEffect, DomainContext, Effect, EventDraft } from '../effects.js';
import { createIdSource, createSeededRandom, type Result } from '../kernel/index.js';
import {
  applyCommand,
  type AddItemCommand,
  type ApplyRiceOfferCommand,
  type CommandApplied,
  type CommandRejection,
  type LoadSampleCommand,
  type RegisterCommand,
  type ScanCommand,
  type SetQuantityCommand,
} from './index.js';

/** A fixed step time, in epoch milliseconds. */
export const START_MS = 1_765_000_000_000;

export const COFFEE: Sku = 'COF-I';
export const RICE: Sku = 'RIC';
export const BREAD: Sku = 'BRD';
export const TEA: Sku = 'TEA';
export const FILTER_COFFEE: Sku = 'COF-F';

export const RICE_OFFER_PAISE = 4_000;
export const LANE = LaneLabelSchema.parse('Lane 7');
export const BASKET_ID: BasketId = BasketIdSchema.parse('basket-commands');
export const OTHER_BASKET_ID: BasketId = BasketIdSchema.parse('basket-other');
export const REQUEST_ID: RequestId = RequestIdSchema.parse('req-coffee');

const EVENT_ID = EventIdSchema.parse('evt-check');

export function catalogFrom(fixture: unknown): Catalog {
  const result = createCatalog(fixture);
  if (!result.ok) throw new Error(`the catalog was refused: ${result.error}`);
  return result.value;
}

/** The demo catalog of `fixtures/basket.json`. */
export const CATALOG: Catalog = catalogFrom(basketFixture);

/** The demo fixture with no sample lines. */
export const EMPTY_SAMPLE_CATALOG: Catalog = catalogFrom({ ...basketFixture, sampleLines: [] });

/** A step context whose identifiers come from a seeded source. */
export function seededContext(seed = 1, now = START_MS): DomainContext {
  const random = createSeededRandom(seed);
  return { now, ids: createIdSource(random), random };
}

/*
 * Lines and baskets
 */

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

/** The basket marked ready by the basket module. */
export function ready(basket: Basket): Basket {
  const result = markReady(basket);
  if (!result.ok) throw new Error(`Ready was refused: ${result.error}`);
  return result.value.basket;
}

/** The basket closed by the basket module. */
export function closed(basket: Basket, reason: CloseReason = 'laneReset'): Basket {
  const result = closeBasket(basket, reason);
  if (!result.ok) throw new Error(`the close was refused: ${result.error}`);
  return result.value.basket;
}

/** A stable text form of a basket, to show that a refusal left it exactly as it was. */
export function snapshotOf(basket: Basket): string {
  return JSON.stringify(basket);
}

/*
 * Commands
 */

/**
 * What a command is bound to besides its operation. By default: the scene's basket generation, a
 * cashier's direct action (no request) and, for a line edit, the line's current version.
 */
export interface Binding {
  readonly basketId?: BasketId;
  readonly generation?: Generation;
  readonly requestId?: RequestId | null;
  readonly version?: number;
}

export interface Scene {
  readonly ctx: DomainContext;
  readonly catalog: Catalog;
  readonly basketId: BasketId;
  readonly generation: Generation;
  /** A new empty basket of the scene's generation, at revision 0. */
  empty(): Basket;
  /** A new basket with the sample loaded by a LoadSample command. */
  sample(): Basket;
  loadSample(binding?: Binding): LoadSampleCommand;
  scan(sku: Sku, binding?: Binding): ScanCommand;
  setQuantity(target: Line, absoluteQuantity: number, binding?: Binding): SetQuantityCommand;
  applyOffer(target: Line, binding?: Binding): ApplyRiceOfferCommand;
  /** An approved addition of the item; it is always bound to a request, by default `REQUEST_ID`. */
  addItem(sku: Sku, absoluteQuantity: number, binding?: Binding): AddItemCommand;
  /** Applies a command that must apply, checks the result with `expectValidApplied`, returns it. */
  apply(basket: Basket, command: RegisterCommand): CommandApplied;
  /** The rejection of a command that must be refused. */
  refuse(basket: Basket, command: RegisterCommand): CommandRejection;
}

export interface SceneOptions {
  readonly seed?: number;
  readonly basketId?: BasketId;
  readonly generation?: Generation;
  readonly mode?: BasketMode;
  readonly catalog?: Catalog;
}

/** Commands and baskets for one basket generation; identifiers come from one seeded source. */
export function scene(options: SceneOptions = {}): Scene {
  const ctx = seededContext(options.seed ?? 1);
  const catalog = options.catalog ?? CATALOG;
  const basketId = options.basketId ?? BASKET_ID;
  const generation = options.generation ?? 1;
  const mode = options.mode ?? 'staffed';

  const scope = (binding: Binding) => ({
    commandId: ctx.ids.commandId(),
    basketId: binding.basketId ?? basketId,
    generation: binding.generation ?? generation,
    requestId: binding.requestId ?? null,
  });

  const self: Scene = {
    ctx,
    catalog,
    basketId,
    generation,
    empty: () =>
      createBasket({ id: basketId, generation, mode, lane: mode === 'solo' ? null : LANE }).basket,
    sample: () => self.apply(self.empty(), self.loadSample()).basket,
    loadSample: (binding = {}) => ({ type: 'LoadSample', ...scope(binding) }),
    scan: (sku, binding = {}) => ({ type: 'Scan', ...scope(binding), sku }),
    setQuantity: (target, absoluteQuantity, binding = {}) => ({
      type: 'SetQuantity',
      ...scope(binding),
      lineId: target.lineId,
      expectedLineVersion: binding.version ?? target.version,
      absoluteQuantity,
    }),
    applyOffer: (target, binding = {}) => ({
      type: 'ApplyRiceOffer',
      ...scope(binding),
      lineId: target.lineId,
      expectedLineVersion: binding.version ?? target.version,
    }),
    addItem: (sku, absoluteQuantity, binding = {}) => ({
      type: 'AddItem',
      ...scope(binding),
      requestId: binding.requestId ?? REQUEST_ID,
      sku,
      variant: STANDARD_VARIANT,
      absoluteQuantity,
    }),
    apply: (basket, command) => applied(basket, applyCommand(basket, command, catalog, ctx)),
    refuse: (basket, command) => {
      const result = applyCommand(basket, command, catalog, ctx);
      if (result.ok) throw new Error(`${command.type} was applied`);
      return result.error;
    },
  };
  return self;
}

/*
 * Checks
 */

/** The `reviewWithdrawn` announcement for a basket generation. */
export function reviewWithdrawnFor(basket: Basket): AnnounceEffect {
  return {
    type: 'announce',
    to: { kind: 'basket', basketId: basket.id, generation: basket.generation },
    announcement: { kind: 'reviewWithdrawn' },
  };
}

/** The event drafts a list of effects publishes, in order. */
export function publishedEvents(effects: readonly Effect[]): EventDraft[] {
  return effects.flatMap((effect) => (effect.type === 'publish' ? [effect.event] : []));
}

/**
 * Checks an event draft against the contracts event schema once it is given an event ID, a
 * sequence and a time, as the basket's event log would number it.
 */
export function expectPublishable(event: EventDraft, sequence: number): void {
  const numbered = { ...event, eventId: EVENT_ID, sequence, emittedAt: START_MS };
  expect(EventSchema.safeParse(numbered).error).toBeUndefined();
}

/**
 * What the contracts event schema refuses in the events a list of effects publishes, numbered
 * from `firstSequence`; empty when every event passes. Never throws.
 */
export function eventProblems(effects: readonly Effect[], firstSequence: number): string[] {
  return publishedEvents(effects).flatMap((event, index) => {
    const numbered = {
      ...event,
      eventId: EVENT_ID,
      sequence: firstSequence + index,
      emittedAt: START_MS,
    };
    const parsed = EventSchema.safeParse(numbered);
    return parsed.success ? [] : [`${event.kind}: ${parsed.error.message}`];
  });
}

/**
 * Checks an applied command against the rules: the basket passes the basket schema; the effects
 * are one `publish` per event, each naming the basket generation at the next revision and passing
 * the event schema, then a `reviewWithdrawn` announcement exactly when a READY basket went back to
 * SCANNING; the basket's revision is its last event's; the result and its effects are frozen.
 */
export function expectValidApplied(before: Basket, result: CommandApplied): void {
  const { basket, effects } = result;
  expect(BasketSchema.safeParse(basket).error).toBeUndefined();
  const events = publishedEvents(effects);
  expect(events.length).toBeGreaterThan(0);
  events.forEach((event, index) => {
    const revision = before.revision + 1 + index;
    expect(event.basketId).toBe(before.id);
    expect(event.generation).toBe(before.generation);
    expect(event.revision).toBe(revision);
    expect(Object.hasOwn(event, 'requestId')).toBe(false);
    expectPublishable(event, revision);
  });
  expect(effects.slice(0, events.length).every((effect) => effect.type === 'publish')).toBe(true);
  expect(basket.revision).toBe(before.revision + events.length);
  const withdrawn = before.state === 'READY' && basket.state === 'SCANNING';
  expect(effects.slice(events.length)).toEqual(withdrawn ? [reviewWithdrawnFor(before)] : []);
  expect(Object.isFrozen(result)).toBe(true);
  expect(Object.isFrozen(effects)).toBe(true);
  for (const effect of effects) expect(Object.isFrozen(effect)).toBe(true);
}

/** The result of a command that must apply, checked by `expectValidApplied`. */
export function applied(
  before: Basket,
  result: Result<CommandApplied, CommandRejection>,
): CommandApplied {
  if (!result.ok) throw new Error(`the command was refused: ${result.error}`);
  expectValidApplied(before, result.value);
  return result.value;
}
