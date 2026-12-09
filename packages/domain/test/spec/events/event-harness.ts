/*
 * Helpers for the event log, projection and source health specification.
 *
 * Every event a scenario produces is numbered with `appendEvents` in the log of its own basket
 * generation and checked against the contracts event schema. Event streams are built from the
 * basket functions, the requests reducer and the source health reducer, so they carry real lines,
 * totals, requests and source health changes, and they record, for each event, the basket the
 * register shows once that event is applied and the health of the lane's register source then.
 */
import {
  BasketIdSchema,
  EventSchema,
  LaneLabelSchema,
  type Basket,
  type BasketId,
  type BasketMode,
  type Event,
  type Generation,
  type LaneLabel,
  type Line,
  type Sequence,
  type SourceHealth,
} from '@hear-my-cart/contracts';
import { expect } from 'vitest';

import type { BasketChange, BasketRefusal } from '../../../src/basket/api.js';
import {
  applyLineOffer,
  closeBasket,
  createBasket,
  loadSample,
  markReady,
  scanItem,
  setLineQuantity,
} from '../../../src/basket/index.js';
import type { Catalog } from '../../../src/catalog/api.js';
import {
  timerKey,
  type Announcement,
  type AnnounceEffect,
  type BasketScope,
  type DomainContext,
  type Effect,
  type EventDraft,
  type SourceTimer,
  type StartTimerEffect,
  type Step,
} from '../../../src/effects.js';
import type {
  EventLogState,
  Snapshot,
  SourceHealthAction,
  SourceHealthConfig,
  SourceHealthState,
} from '../../../src/events/api.js';
import {
  appendEvents,
  createEventLog,
  createSourceHealth,
  reduceSourceHealth,
} from '../../../src/events/index.js';
import {
  createIdSource,
  createSeededRandom,
  type IdSource,
  type RandomSource,
  type Result,
  type TimerHandle,
} from '../../../src/kernel/index.js';
import type { RequestAction, RequestBook } from '../../../src/requests/api.js';
import { createRequestBook, reduceRequests } from '../../../src/requests/index.js';
import { createFakeScheduler, type FakeScheduler } from '../../../src/testing/index.js';
import {
  BREAD,
  COFFEE,
  RICE,
  TEA,
  deepCopy,
  demoCatalog,
  must,
  unwrap,
} from '../basket/register-harness.js';
import { factsOf } from '../requests/request-harness.js';

export { BREAD, COFFEE, RICE, TEA, deepCopy, demoCatalog, must, unwrap };

/** When every scenario starts: a fixed epoch time. */
export const START_MS = 1_800_000_000_000;

/** The lane every staffed scenario runs on. */
export const LANE: LaneLabel = LaneLabelSchema.parse('Lane A');

/** The register heartbeat and the staleness deadline it keeps restarting, as specified. */
export const HEARTBEAT_EVERY_MS = 5_000;
export const STALE_AFTER_MS = 15_000;

/*
 * Effects
 */

/** The effects of a step: none when it was ignored. */
export function effectsOf<S, R>(step: Step<S, R>): readonly Effect[] {
  return step.outcome === 'ignored' ? [] : step.effects;
}

/** The event drafts among some effects, in order. */
export function publishedIn(effects: readonly Effect[]): EventDraft[] {
  return effects.flatMap((effect) => (effect.type === 'publish' ? [effect.event] : []));
}

export function announcesIn(effects: readonly Effect[]): AnnounceEffect[] {
  return effects.flatMap((effect) => (effect.type === 'announce' ? [effect] : []));
}

export function announcementsIn(effects: readonly Effect[]): Announcement[] {
  return announcesIn(effects).map((effect) => effect.announcement);
}

/*
 * The event log
 */

/**
 * Numbers every published draft with `appendEvents`, in one log per basket generation, and checks
 * each numbered event against `EventSchema`. A refused draft fails the scenario that produced it.
 */
export class EventRecorder {
  /** Every numbered event, in the order it was recorded. */
  readonly events: Event[] = [];
  readonly #now: () => number;
  readonly #ids: IdSource;
  readonly #random: RandomSource;
  readonly #logs = new Map<string, EventLogState>();

  constructor(now: () => number, seed: number) {
    this.#now = now;
    this.#ids = createIdSource(createSeededRandom(seed));
    this.#random = createSeededRandom(seed + 1);
  }

  record(drafts: readonly EventDraft[]): Event[] {
    const numbered: Event[] = [];
    for (const draft of drafts) {
      const key = `${draft.basketId}|${String(draft.generation)}`;
      const log =
        this.#logs.get(key) ??
        createEventLog({ basketId: draft.basketId, generation: draft.generation });
      const result = appendEvents(log, [draft], {
        now: this.#now(),
        ids: this.#ids,
        random: this.#random,
      });
      if (!result.ok) {
        throw new Error(
          `appendEvents refused a ${draft.kind} draft with ${result.error}: ${JSON.stringify(draft)}`,
        );
      }
      this.#logs.set(key, result.value.log);
      for (const event of result.value.events) {
        EventSchema.parse(event);
        numbered.push(event);
      }
    }
    this.events.push(...numbered);
    return numbered;
  }

  recordEffects(effects: readonly Effect[]): Event[] {
    return this.record(publishedIn(effects));
  }

  /** The numbered events of one basket generation, in log order. */
  of(scope: BasketScope): Event[] {
    return this.events.filter(
      (event) => event.basketId === scope.basketId && event.generation === scope.generation,
    );
  }
}

/*
 * A real event stream
 */

export interface StreamPoint {
  readonly event: Event;
  /**
   * The basket the register shows once this event is applied, as the basket module holds it: its
   * own `sourceHealth` always says live.
   */
  readonly basket: Basket;
  /** The health of the lane's register source once this event is applied. */
  readonly sourceHealth: SourceHealth;
}

export class EventStream {
  readonly points: readonly StreamPoint[];

  constructor(points: readonly StreamPoint[]) {
    this.points = points;
  }

  point(generation: Generation, sequence: Sequence): StreamPoint {
    return must(
      this.points.find(
        (point) => point.event.generation === generation && point.event.sequence === sequence,
      ),
      `the event at generation ${String(generation)}, sequence ${String(sequence)}`,
    );
  }

  event(generation: Generation, sequence: Sequence): Event {
    return this.point(generation, sequence).event;
  }

  basket(generation: Generation, sequence: Sequence): Basket {
    return this.point(generation, sequence).basket;
  }

  /**
   * The register's basket as of an event, with that event's sequence and the health of the lane's
   * register source at that point: what the register sends when asked for a snapshot then.
   */
  snapshot(generation: Generation, sequence: Sequence): Snapshot {
    const { basket, sourceHealth } = this.point(generation, sequence);
    return { basket, sequence, sourceHealth };
  }

  /**
   * The basket a consumer projects as of an event: the register's basket, live only while the
   * lane's register source and the basket's own field both say live.
   */
  projected(generation: Generation, sequence: Sequence): Basket {
    const { basket, sourceHealth } = this.point(generation, sequence);
    const live = sourceHealth === 'live' && basket.sourceHealth === 'live';
    return { ...basket, sourceHealth: live ? 'live' : 'stale' };
  }

  lastSequence(generation: Generation): Sequence {
    return Math.max(
      ...this.points
        .filter((point) => point.event.generation === generation)
        .map((point) => point.event.sequence),
    );
  }

  events(): Event[] {
    return this.points.map((point) => point.event);
  }
}

export const FIRST_BASKET: BasketId = BasketIdSchema.parse('basket-stream-one');
export const SECOND_BASKET: BasketId = BasketIdSchema.parse('basket-stream-two');
export const STALE_SOURCE_BASKET: BasketId = BasketIdSchema.parse('basket-stream-stale');

/**
 * The basket after an event that is not the last of its change. A source health change leaves the
 * register's basket as it was: the basket module knows nothing of heartbeats.
 */
function stepped(previous: Basket, event: Event): Basket {
  switch (event.kind) {
    case 'basketStateChanged':
      return { ...previous, state: event.payload.to, revision: event.revision };
    case 'requestChanged':
    case 'closeBlocked':
    case 'pairingChanged':
    case 'sourceHealthChanged':
      return previous;
    default:
      throw new Error(`A ${event.kind} event needs the basket its change produced`);
  }
}

class StreamBuilder {
  readonly points: StreamPoint[] = [];
  readonly #scheduler: FakeScheduler = createFakeScheduler(START_MS);
  readonly #catalog: Catalog = demoCatalog();
  readonly #ids: IdSource;
  readonly #random: RandomSource;
  #log: EventLogState | null = null;
  #basket: Basket | null = null;
  #book: RequestBook | null = null;
  /** The lane's register source, driven through the source health reducer: live at the start. */
  #source: SourceHealthState = createSourceHealth({ lane: LANE, mode: 'staffed' });
  /** The source timer the last heartbeat started. */
  #sourceTimer: SourceTimer | null = null;

  constructor(seed: number) {
    this.#ids = createIdSource(createSeededRandom(seed));
    this.#random = createSeededRandom(seed + 1);
  }

  get basket(): Basket {
    return must(this.#basket, 'the streamed basket');
  }

  get book(): RequestBook {
    return must(this.#book, 'the streamed request book');
  }

  get ids(): IdSource {
    return this.#ids;
  }

  start(id: BasketId, generation: Generation): void {
    this.#log = createEventLog({ basketId: id, generation });
    this.#book = createRequestBook({ basketId: id, generation });
    const started = createBasket({ id, generation, mode: 'staffed', lane: LANE });
    this.#publish(started.events, started.basket);
  }

  change(result: Result<BasketChange, BasketRefusal>, what: string): void {
    const changed = unwrap(result, what);
    this.#publish(changed.events, changed.basket);
  }

  /** Runs a request action; its events do not change the basket. Returns the step's effects. */
  request(action: RequestAction, what: string): readonly Effect[] {
    const step = reduceRequests(this.book, action, this.#ctx());
    if (step.outcome !== 'applied') {
      throw new Error(`${what} was ${step.outcome === 'rejected' ? step.reason : step.outcome}`);
    }
    this.#book = step.state;
    this.#publish(publishedIn(step.effects), null);
    return step.effects;
  }

  active(sku: string): Line {
    return must(
      this.basket.lines.find((line) => line.sku === sku && line.quantity > 0),
      `an active ${sku} line`,
    );
  }

  loadSample(): void {
    this.change(
      loadSample(this.basket, this.#catalog, this.#ids.commandId(), this.#ids),
      'Load sample',
    );
  }

  scan(sku: string): void {
    this.change(
      scanItem(this.basket, this.#catalog, sku, this.#ids.commandId(), this.#ids),
      `A scan of ${sku}`,
    );
  }

  setQuantity(sku: string, absoluteQuantity: number): void {
    const line = this.active(sku);
    this.change(
      setLineQuantity(
        this.basket,
        { lineId: line.lineId, expectedLineVersion: line.version, absoluteQuantity },
        this.#ids.commandId(),
      ),
      `Setting ${sku} to ${String(absoluteQuantity)}`,
    );
  }

  riceOffer(): void {
    const rice = this.active(RICE);
    this.change(
      applyLineOffer(
        this.basket,
        this.#catalog,
        { lineId: rice.lineId, expectedLineVersion: rice.version },
        this.#ids.commandId(),
      ),
      'The rice offer',
    );
  }

  ready(): void {
    this.change(markReady(this.basket), 'Ready');
  }

  reset(): void {
    this.change(closeBasket(this.basket, 'laneReset'), 'Reset');
  }

  /** A heartbeat from the register reaches the source; a stale source turns live and says so. */
  heartbeat(): void {
    this.#sourceAction({ type: 'heartbeat' });
  }

  /**
   * The register misses its heartbeats: time moves to fifteen seconds after the last one, and the
   * source timer that heartbeat started fires.
   */
  missHeartbeats(): void {
    const timer = must(this.#sourceTimer, 'the source timer a heartbeat started');
    const last = must(this.#source.lastHeartbeatAt, 'the last heartbeat');
    this.#scheduler.advanceBy(Math.max(0, last + STALE_AFTER_MS - this.#scheduler.now()));
    this.#sourceAction({ type: 'deadline', timer });
    expect(this.#source.health, 'the source after its missed heartbeats').toBe('stale');
  }

  #ctx(): DomainContext {
    return { now: this.#scheduler.now(), ids: this.#ids, random: this.#random };
  }

  /** Runs a source health action for the current generation and numbers what it publishes. */
  #sourceAction(action: SourceHealthAction): void {
    const step = reduceSourceHealth(
      this.#source,
      action,
      { basketId: this.basket.id, generation: this.basket.generation },
      { staleAfterMs: STALE_AFTER_MS },
      this.#ctx(),
    );
    this.#source = step.state;
    const effects = effectsOf(step);
    for (const effect of effects) {
      if (effect.type !== 'startTimer') continue;
      const { timer } = effect;
      if (timer.kind !== 'source') {
        throw new Error(`A source health step started a ${timer.kind} timer`);
      }
      this.#sourceTimer = timer;
    }
    const drafts = publishedIn(effects);
    if (drafts.length > 0) this.#publish(drafts, null);
  }

  /**
   * Numbers the drafts and records, for each event, the basket once it is applied and the health
   * of the lane's register source then.
   */
  #publish(drafts: readonly EventDraft[], after: Basket | null): void {
    const appended = unwrap(
      appendEvents(must(this.#log, 'the event log'), drafts, this.#ctx()),
      'Appending to the event log',
    );
    this.#log = appended.log;
    appended.events.forEach((event, index) => {
      EventSchema.parse(event);
      const last = index === appended.events.length - 1;
      const basket = last && after !== null ? after : stepped(this.basket, event);
      this.#basket = basket;
      this.points.push({ event, basket, sourceHealth: this.#source.health });
    });
    this.#scheduler.advanceBy(1_000);
  }
}

/**
 * A lane's real event stream over two generations, numbered with `appendEvents`.
 *
 * Generation 1: the sample, a tea scan, Ready, a bread scan that edits the ready basket, a coffee
 * request sent, delivered and approved, the approved write, the rice offer, coffee removed and
 * scanned again, and Reset. Generation 2: the sample, coffee set to three, a tea scan, Ready, and
 * the rice offer on the ready basket.
 */
export function buildStream(seed = 41): EventStream {
  const s = new StreamBuilder(seed);

  s.start(FIRST_BASKET, 1);
  s.loadSample();
  s.scan(TEA);
  s.ready();
  s.scan(BREAD);
  const coffee = s.active(COFFEE);
  s.request(
    {
      type: 'draft',
      line: coffee,
      proposal: { kind: 'setQuantity', quantity: 1 },
      facts: factsOf(COFFEE),
      basketState: s.basket.state,
    },
    'The draft',
  );
  const { draftId } = must(s.book.draft, 'the draft').draft;
  s.request({ type: 'submit', draftId, line: coffee, basketState: s.basket.state }, 'The submit');
  const queued = must(s.book.open, 'the open request').request;
  s.request({ type: 'receipt', requestId: queued.requestId }, 'The receipt');
  const delivered = must(s.book.open, 'the open request').request;
  const approval = s.request(
    {
      type: 'approve',
      requestId: delivered.requestId,
      expectedVersion: delivered.version,
      line: coffee,
    },
    'Change to 1',
  );
  const command = must(
    approval.flatMap((effect) => (effect.type === 'command' ? [effect.command] : []))[0],
    'the approved command',
  );
  if (command.type !== 'SetQuantity') {
    throw new Error(`The approval sent a ${command.type} command`);
  }
  s.change(
    setLineQuantity(
      s.basket,
      {
        lineId: command.lineId,
        expectedLineVersion: command.expectedLineVersion,
        absoluteQuantity: command.absoluteQuantity,
      },
      command.commandId,
    ),
    'The approved write',
  );
  s.riceOffer();
  s.setQuantity(COFFEE, 0);
  s.scan(COFFEE);
  s.reset();

  s.start(SECOND_BASKET, 2);
  s.loadSample();
  s.setQuantity(COFFEE, 3);
  s.scan(TEA);
  s.ready();
  s.riceOffer();

  return new EventStream(s.points);
}

/**
 * A lane's real event stream over one generation in which the register misses its heartbeats.
 *
 * The register's first heartbeat, the sample and a tea scan while the source is live; the source
 * stale fifteen seconds after that heartbeat; a bread scan and coffee set to three while it is
 * stale; a heartbeat that makes it live again; then the rice offer.
 */
export function buildStaleSourceStream(seed = 47): EventStream {
  const s = new StreamBuilder(seed);

  s.start(STALE_SOURCE_BASKET, 1);
  s.heartbeat();
  s.loadSample();
  s.scan(TEA);
  s.missHeartbeats();
  s.scan(BREAD);
  s.setQuantity(COFFEE, 3);
  s.heartbeat();
  s.riceOffer();

  return new EventStream(s.points);
}

/**
 * A seeded delivery of events as a network might deliver them: every event one to three times,
 * each copy moved up to `window` places from where it was published.
 */
export function deliveryPlan(events: readonly Event[], random: RandomSource, window = 6): Event[] {
  const slots: { readonly at: number; readonly order: number; readonly event: Event }[] = [];
  events.forEach((event, index) => {
    const copies = 1 + random.nextInt(3);
    for (let copy = 0; copy < copies; copy += 1) {
      slots.push({ at: index * 10 + random.nextInt(window * 10), order: slots.length, event });
    }
  });
  slots.sort((a, b) => a.at - b.at || a.order - b.order);
  return slots.map((slot) => slot.event);
}

/** A basket with its lines in line ID order: line order is not part of what is compared. */
export function normalized(basket: Basket | null): Basket | null {
  if (basket === null) return null;
  return {
    ...basket,
    lines: [...basket.lines].sort((a, b) => a.lineId.localeCompare(b.lineId)),
  };
}

/*
 * Source health
 */

export interface HealthChange {
  readonly at: number;
  readonly health: SourceHealth;
}

/**
 * One register source driven through `reduceSourceHealth`. The timers the reducer asks for run on
 * the fake scheduler, and each firing comes back as a deadline action at the scheduler's time.
 * Every published `sourceHealthChanged` is numbered in the log of the basket generation.
 */
export class HealthHarness {
  readonly scheduler: FakeScheduler = createFakeScheduler(START_MS);
  readonly scope: BasketScope = {
    basketId: BasketIdSchema.parse('basket-health'),
    generation: 1,
  };
  /** Every `sourceHealthChanged` published, with the time it was published. */
  readonly published: HealthChange[] = [];
  readonly timersStarted: StartTimerEffect[] = [];
  readonly recorder: EventRecorder;
  readonly #config: SourceHealthConfig;
  readonly #ids: IdSource = createIdSource(createSeededRandom(71));
  readonly #random: RandomSource = createSeededRandom(72);
  readonly #timers = new Map<string, TimerHandle>();
  #state: SourceHealthState;

  constructor(mode: BasketMode, config: SourceHealthConfig = { staleAfterMs: STALE_AFTER_MS }) {
    const lane = mode === 'solo' ? null : LANE;
    this.#config = config;
    this.recorder = new EventRecorder(() => this.scheduler.now(), 73);
    // The generation's log starts with its basketStarted event.
    this.recorder.record(
      createBasket({
        id: this.scope.basketId,
        generation: this.scope.generation,
        mode,
        lane,
      }).events,
    );
    this.#state = createSourceHealth({ lane, mode });
  }

  get state(): SourceHealthState {
    return this.#state;
  }

  get health(): SourceHealth {
    return this.#state.health;
  }

  get now(): number {
    return this.scheduler.now();
  }

  dispatch(action: SourceHealthAction): Step<SourceHealthState, never> {
    const before = this.#state;
    const copy = deepCopy(before);
    const now = this.scheduler.now();
    const step = reduceSourceHealth(before, action, this.scope, this.#config, {
      now,
      ids: this.#ids,
      random: this.#random,
    });
    expect(before, 'the source health reducer never changes the state it is given').toEqual(copy);
    this.#state = step.state;
    for (const effect of effectsOf(step)) this.#perform(effect, now);
    return step;
  }

  start(): void {
    this.dispatch({ type: 'start' });
  }

  heartbeat(): void {
    this.dispatch({ type: 'heartbeat' });
  }

  /** Moves time forward, firing every deadline due on the way. */
  advanceBy(ms: number): void {
    this.scheduler.advanceBy(ms);
  }

  /** The health values published from a position in `published` on. */
  publishedSince(mark: number): SourceHealth[] {
    return this.published.slice(mark).map((change) => change.health);
  }

  #perform(effect: Effect, now: number): void {
    switch (effect.type) {
      case 'startTimer': {
        const { timer } = effect;
        this.timersStarted.push(effect);
        if (timer.kind !== 'source') {
          throw new Error(`A source health step started a ${timer.kind} timer`);
        }
        const key = timerKey(timer);
        this.#timers.get(key)?.cancel();
        this.#timers.set(
          key,
          this.scheduler.schedule(effect.delayMs, () => {
            this.#timers.delete(key);
            this.dispatch({ type: 'deadline', timer });
          }),
        );
        return;
      }
      case 'cancelTimer': {
        const key = timerKey(effect.timer);
        this.#timers.get(key)?.cancel();
        this.#timers.delete(key);
        return;
      }
      case 'publish': {
        const event = must(this.recorder.record([effect.event])[0], 'the numbered event');
        if (event.kind !== 'sourceHealthChanged') {
          throw new Error(`A source health step published a ${event.kind} event`);
        }
        expect(event.basketId).toBe(this.scope.basketId);
        expect(event.generation).toBe(this.scope.generation);
        this.published.push({ at: now, health: event.payload.sourceHealth });
        return;
      }
      default:
        return;
    }
  }
}
