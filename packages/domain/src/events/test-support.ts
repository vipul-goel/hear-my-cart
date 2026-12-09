/*
 * Builders shared by this module's tests: a session that drives the real basket module through a
 * real event log and records what the register held after every event, and a driver that runs the
 * source health reducer under the fake scheduler the way the server does. Only test files import
 * this file.
 */
import {
  BasketIdSchema,
  LaneLabelSchema,
  RequestIdSchema,
  RequestSchema,
  type Basket,
  type BasketMode,
  type BlockedCloseAction,
  type Event,
  type Generation,
  type LaneLabel,
  type LanePairingStatus,
  type LineId,
  type Request,
  type Sequence,
  type Sku,
  type SourceHealth,
} from '@hear-my-cart/contracts';
import basketFixture from '../../../../fixtures/basket.json' with { type: 'json' };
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
} from '../basket/index.js';
import { createCatalog, type Catalog } from '../catalog/index.js';
import {
  timerKey,
  type BasketScope,
  type DomainContext,
  type Effect,
  type EventDraft,
  type Step,
} from '../effects.js';
import {
  createIdSource,
  createSeededRandom,
  type IdSource,
  type RandomSource,
  type Result,
  type TimerHandle,
} from '../kernel/index.js';
import { createFakeScheduler, type FakeScheduler } from '../testing/index.js';
import {
  DEFAULT_STALE_AFTER_MS,
  appendEvents,
  createEventLog,
  createSourceHealth,
  projectEvent,
  reduceSourceHealth,
  type EventLogState,
  type Projection,
  type ProjectionOutcome,
  type Snapshot,
  type SourceHealthAction,
  type SourceHealthConfig,
  type SourceHealthState,
} from './index.js';

/** A fixed start time, in epoch milliseconds. */
export const START_MS = 1_765_000_000_000;

export const LANE = LaneLabelSchema.parse('Lane 7');
export const OTHER_LANE = LaneLabelSchema.parse('Lane 9');

export const COFFEE: Sku = 'COF-I';
export const RICE: Sku = 'RIC';
export const BREAD: Sku = 'BRD';
export const TEA: Sku = 'TEA';
export const FILTER_COFFEE: Sku = 'COF-F';
export const SKUS: readonly Sku[] = [COFFEE, RICE, BREAD, TEA, FILTER_COFFEE];

/** The demo catalog, built from the fixture by the catalog module. */
export function demoCatalog(): Catalog {
  const catalog = createCatalog(basketFixture);
  if (!catalog.ok) throw new Error(`the demo catalog was refused: ${catalog.error}`);
  return catalog.value;
}

/** The value of a result the test expects to succeed. */
export function valueOf<T, E>(result: Result<T, E>): T {
  if (!result.ok) throw new Error(`expected success, got ${String(result.error)}`);
  return result.value;
}

/** The events of an operation the test expects to be accepted. */
export function done(events: readonly Event[] | null): readonly Event[] {
  if (events === null) throw new Error('the basket operation was refused');
  return events;
}

/** The only element of a list that must hold exactly one. */
export function only<T>(items: readonly T[]): T {
  const [item] = items;
  if (items.length !== 1 || item === undefined) {
    throw new Error(`expected exactly one item, got ${String(items.length)}`);
  }
  return item;
}

/** The event of this kind, which the test expects to be there. */
export function eventOf<K extends Event['kind']>(
  events: readonly Event[],
  kind: K,
): Extract<Event, { readonly kind: K }> {
  const found = events.find((event): event is Extract<Event, { readonly kind: K }> => {
    return event.kind === kind;
  });
  if (found === undefined) throw new Error(`no ${kind} event`);
  return found;
}

export const REQUEST_ID = RequestIdSchema.parse('req-test');

export interface SessionOptions {
  readonly seed?: number;
  readonly mode?: BasketMode;
  readonly start?: number;
}

/**
 * A basket session as the server runs it: the basket module makes each change, the event log of
 * the generation numbers its events, and the session records the register's basket right after
 * every event, so a test can ask what was committed at any generation and sequence.
 */
export class Session {
  readonly catalog: Catalog;
  readonly ids: IdSource;
  readonly random: RandomSource;
  readonly mode: BasketMode;
  readonly lane: LaneLabel | null;
  /** Every numbered event, of every generation, in the order the logs numbered them. */
  readonly events: Event[] = [];
  /** The register's basket now, with the source health the session last published. */
  basket: Basket;
  log: EventLogState;
  now: number;
  readonly #truth = new Map<string, Basket>();

  constructor(options: SessionOptions = {}) {
    this.random = createSeededRandom(options.seed ?? 1);
    this.ids = createIdSource(this.random);
    this.catalog = demoCatalog();
    this.mode = options.mode ?? 'staffed';
    this.lane = this.mode === 'solo' ? null : LANE;
    this.now = options.start ?? START_MS;
    const change = createBasket({
      id: this.ids.basketId(),
      generation: 1,
      mode: this.mode,
      lane: this.lane,
    });
    this.basket = change.basket;
    this.log = createEventLog({ basketId: change.basket.id, generation: 1 });
    this.#append(change.events, [change.basket]);
  }

  get scope(): BasketScope {
    return { basketId: this.basket.id, generation: this.basket.generation };
  }

  context(): DomainContext {
    return { now: this.now, ids: this.ids, random: this.random };
  }

  tick(ms = 1_000): void {
    this.now += ms;
  }

  /** What the register held right after the event at `sequence` of `generation`. */
  truthAt(generation: Generation, sequence: Sequence): Basket {
    const basket = this.#truth.get(truthKey(generation, sequence));
    if (basket === undefined) {
      throw new Error(`no event ${String(sequence)} in generation ${String(generation)}`);
    }
    return basket;
  }

  /**
   * A snapshot of what the register held right after that event. Its source health is the one
   * the session had published by then, as the server reads it from the lane's source-health state.
   */
  snapshotAt(generation: Generation, sequence: Sequence): Snapshot {
    const basket = this.truthAt(generation, sequence);
    return { basket, sequence, sourceHealth: basket.sourceHealth };
  }

  /** A snapshot of the register after its last event. */
  latest(): Snapshot {
    const last = this.events.at(-1);
    if (last === undefined) throw new Error('the session has no event');
    return this.snapshotAt(last.generation, last.sequence);
  }

  /** The events numbered after the session's first `count`. */
  eventsAfter(count: number): Event[] {
    return this.events.slice(count);
  }

  /** Commits a change of the basket module: its events, numbered, and the basket after each. */
  commit(change: BasketChange): Event[] {
    let previous = this.basket;
    const baskets = change.events.map((draft, index) => {
      if (index === change.events.length - 1) return change.basket;
      // Only an edit of a READY basket makes two events, and the first is READY to SCANNING.
      if (draft.kind !== 'basketStateChanged') {
        throw new Error(`unexpected ${draft.kind} before the last event of a change`);
      }
      previous = Object.freeze({ ...previous, state: draft.payload.to, revision: draft.revision });
      return previous;
    });
    this.basket = change.basket;
    return this.#append(change.events, baskets);
  }

  loadSample(): Event[] | null {
    return this.#run(loadSample(this.basket, this.catalog, this.ids.commandId(), this.ids));
  }

  scan(sku: Sku): Event[] | null {
    return this.#run(scanItem(this.basket, this.catalog, sku, this.ids.commandId(), this.ids));
  }

  /** Sets the quantity of the item's active line. */
  setQuantity(sku: Sku, quantity: number): Event[] | null {
    const line = activeLineFor(this.basket, sku);
    return line === null ? null : this.setLine(line.lineId, quantity);
  }

  setLine(lineId: LineId, quantity: number): Event[] | null {
    const line = findLine(this.basket, lineId);
    if (line === null) return null;
    const input = { lineId, expectedLineVersion: line.version, absoluteQuantity: quantity };
    return this.#run(setLineQuantity(this.basket, input, this.ids.commandId()));
  }

  /** Applies the catalog offer to the item's active line. */
  offer(sku: Sku): Event[] | null {
    const line = activeLineFor(this.basket, sku);
    if (line === null) return null;
    const input = { lineId: line.lineId, expectedLineVersion: line.version };
    return this.#run(applyLineOffer(this.basket, this.catalog, input, this.ids.commandId()));
  }

  ready(): Event[] | null {
    return this.#run(markReady(this.basket));
  }

  close(reason: CloseReason): Event[] | null {
    return this.#run(closeBasket(this.basket, reason));
  }

  /** Reset: closes the basket unless it is CLOSED, then starts the next generation. */
  reset(): Event[] {
    const closed = this.basket.state === 'CLOSED' ? [] : done(this.close('laneReset'));
    this.tick();
    const generation = this.basket.generation + 1;
    const change = createBasket({
      id: this.ids.basketId(),
      generation,
      mode: this.mode,
      lane: this.lane,
    });
    this.basket = change.basket;
    this.log = createEventLog({ basketId: change.basket.id, generation });
    return [...closed, ...this.#append(change.events, [change.basket])];
  }

  /** Publishes an event that is not a basket change, numbered on the current log. */
  publish(draft: EventDraft): Event {
    this.tick();
    if (draft.kind === 'sourceHealthChanged') {
      this.basket = Object.freeze({ ...this.basket, sourceHealth: draft.payload.sourceHealth });
    }
    return only(this.#append([draft], [this.basket]));
  }

  sourceHealth(sourceHealth: SourceHealth): Event {
    return this.publish({ ...this.scope, kind: 'sourceHealthChanged', payload: { sourceHealth } });
  }

  pairing(status: LanePairingStatus): Event {
    const voidReason = status === 'void' ? 'expired' : null;
    return this.publish({ ...this.scope, kind: 'pairingChanged', payload: { status, voidReason } });
  }

  closeBlocked(action: BlockedCloseAction): Event {
    return this.publish({
      ...this.scope,
      kind: 'closeBlocked',
      requestId: REQUEST_ID,
      payload: { action },
    });
  }

  /** Publishes a new request for the coffee line, QUEUED. */
  requestQueued(): Event {
    const coffee = activeLineFor(this.basket, COFFEE);
    if (coffee === null) throw new Error('no active coffee line');
    const request: Request = RequestSchema.parse({
      requestId: REQUEST_ID,
      version: 1,
      basketId: this.basket.id,
      generation: this.basket.generation,
      lineId: coffee.lineId,
      kind: 'remove',
      expected: {
        lineVersion: coffee.version,
        quantity: coffee.quantity,
        unitPricePaise: coffee.unitPricePaise,
        discountPaise: coffee.discountPaise,
      },
      proposedQuantity: 0,
      status: 'QUEUED',
      decision: null,
      commandId: null,
      origin: null,
      expiredReason: null,
      failedReason: null,
      observed: null,
      timestamps: { queuedAt: this.now, approvedAt: null, closedAt: null, updatedAt: this.now },
    });
    return this.publish({
      ...this.scope,
      kind: 'requestChanged',
      requestId: REQUEST_ID,
      payload: { previousStatus: null, request },
    });
  }

  #run(result: Result<BasketChange, BasketRefusal>): Event[] | null {
    if (!result.ok) return null;
    this.tick();
    return this.commit(result.value);
  }

  #append(drafts: readonly EventDraft[], baskets: readonly Basket[]): Event[] {
    const appended = valueOf(appendEvents(this.log, drafts, this.context()));
    this.log = appended.log;
    appended.events.forEach((event, index) => {
      const basket = baskets[index];
      if (basket === undefined) throw new Error('every event needs the basket after it');
      this.#truth.set(truthKey(event.generation, event.sequence), basket);
      this.events.push(event);
    });
    return [...appended.events];
  }
}

function truthKey(generation: Generation, sequence: Sequence): string {
  return `${String(generation)}|${String(sequence)}`;
}

/** Projects events in order, returning the projection after the last and every outcome. */
export function projectAll(
  projection: Projection,
  events: readonly Event[],
): { readonly projection: Projection; readonly outcomes: ProjectionOutcome[] } {
  let current = projection;
  const outcomes: ProjectionOutcome[] = [];
  for (const event of events) {
    const step = projectEvent(current, event);
    current = step.projection;
    outcomes.push(step.outcome);
  }
  return { projection: current, outcomes };
}

/*
 * Source health under the fake scheduler
 */

export type SourceStep = Step<SourceHealthState, never>;

export interface SourceRecord {
  readonly action: SourceHealthAction;
  readonly step: SourceStep;
  readonly at: number;
  /** True when the fake scheduler delivered this deadline; false for an action a test ran. */
  readonly scheduled: boolean;
}

export interface Publication {
  readonly at: number;
  readonly event: EventDraft;
}

export interface SourceDriverOptions {
  readonly mode?: BasketMode;
  readonly lane?: LaneLabel | null;
  readonly scope?: BasketScope;
  readonly config?: SourceHealthConfig;
  readonly start?: number;
  /** Called with every published draft, in order, at the time of its step. */
  readonly onPublish?: (event: EventDraft, at: number) => void;
}

export const SOURCE_SCOPE: BasketScope = Object.freeze({
  basketId: BasketIdSchema.parse('basket-test'),
  generation: 1,
});

export const DEFAULT_CONFIG: SourceHealthConfig = Object.freeze({
  staleAfterMs: DEFAULT_STALE_AFTER_MS,
});

/** The register's heartbeat interval. */
export const HEARTBEAT_MS = 5_000;

/**
 * Runs the source health reducer the way the server does: each step's timer effects go to a fake
 * scheduler by timer key (a start replaces the running timer of that key), each timer that fires
 * comes back as a `deadline` action with `ctx.now` at the scheduler's time, and each publish is
 * recorded and handed to `onPublish`.
 */
export class SourceDriver {
  readonly scheduler: FakeScheduler;
  readonly scope: BasketScope;
  readonly config: SourceHealthConfig;
  readonly records: SourceRecord[] = [];
  readonly firings: { readonly key: string; readonly at: number }[] = [];
  readonly published: Publication[] = [];
  state: SourceHealthState;
  readonly #random: RandomSource;
  readonly #ids: IdSource;
  readonly #timers = new Map<string, TimerHandle>();
  readonly #onPublish: ((event: EventDraft, at: number) => void) | null;

  constructor(options: SourceDriverOptions = {}) {
    const mode = options.mode ?? 'staffed';
    const lane = options.lane === undefined ? (mode === 'solo' ? null : LANE) : options.lane;
    this.scheduler = createFakeScheduler(options.start ?? START_MS);
    this.scope = options.scope ?? SOURCE_SCOPE;
    this.config = options.config ?? DEFAULT_CONFIG;
    this.state = createSourceHealth({ lane, mode });
    this.#random = createSeededRandom(5);
    this.#ids = createIdSource(this.#random);
    this.#onPublish = options.onPublish ?? null;
  }

  get now(): number {
    return this.scheduler.now();
  }

  /** A step context at another time, for a step a test runs on the reducer directly. */
  contextAt(now: number): DomainContext {
    return { now, ids: this.#ids, random: this.#random };
  }

  run(action: SourceHealthAction): SourceStep {
    return this.#run(action, false);
  }

  start(): SourceStep {
    return this.run({ type: 'start' });
  }

  heartbeat(): SourceStep {
    return this.run({ type: 'heartbeat' });
  }

  advance(ms: number): void {
    this.scheduler.advanceBy(ms);
  }

  /** Sends a heartbeat every `intervalMs` for `durationMs`, the first one `intervalMs` from now. */
  heartbeatsFor(durationMs: number, intervalMs = HEARTBEAT_MS): void {
    for (let elapsed = intervalMs; elapsed <= durationMs; elapsed += intervalMs) {
      this.advance(intervalMs);
      this.heartbeat();
    }
  }

  /** Keys of the timers started and neither fired nor cancelled. */
  runningTimers(): string[] {
    return [...this.#timers.keys()].sort();
  }

  /** The health each publish announced, with its time relative to the start. */
  changes(start = START_MS): string[] {
    return this.published.map(({ at, event }) =>
      event.kind === 'sourceHealthChanged'
        ? `${String(at - start)} ${event.payload.sourceHealth}`
        : `${String(at - start)} ${event.kind}`,
    );
  }

  #run(action: SourceHealthAction, scheduled: boolean): SourceStep {
    const at = this.now;
    const step = reduceSourceHealth(
      this.state,
      action,
      this.scope,
      this.config,
      this.contextAt(at),
    );
    this.state = step.state;
    this.records.push({ action, step, at, scheduled });
    if (step.outcome === 'applied') this.#perform(step.effects, at);
    return step;
  }

  #perform(effects: readonly Effect[], at: number): void {
    for (const effect of effects) {
      switch (effect.type) {
        case 'startTimer': {
          const { timer } = effect;
          if (timer.kind !== 'source')
            throw new Error(`a source step started a ${timer.kind} timer`);
          const key = timerKey(timer);
          this.#timers.get(key)?.cancel();
          this.#timers.set(
            key,
            this.scheduler.schedule(effect.delayMs, () => {
              this.#timers.delete(key);
              this.firings.push({ key, at: this.now });
              this.#run({ type: 'deadline', timer }, true);
            }),
          );
          break;
        }
        case 'cancelTimer': {
          const key = timerKey(effect.timer);
          this.#timers.get(key)?.cancel();
          this.#timers.delete(key);
          break;
        }
        case 'publish':
          this.published.push({ at, event: effect.event });
          this.#onPublish?.(effect.event, at);
          break;
        default:
          throw new Error(`a source step produced a ${effect.type} effect`);
      }
    }
  }
}
