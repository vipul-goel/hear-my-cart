/**
 * Test support for the lane tests; production code never imports this file.
 *
 * `LaneRig` drives one lane through `startLane` and `reduceLane` and stands in for the server
 * around it: it applies basket edits made with the basket module to the lane's basket, keeps one
 * event log per basket generation that numbers every published event as the event log does (a
 * generation's `basketStarted` at sequence 0, each later event at the next sequence), and records
 * every step. The lane gets basket IDs and nothing else: reading the clock, drawing a random
 * number or minting any other identifier throws.
 *
 * After every step the rig checks the rules that hold for all steps and throws when one is broken,
 * so every test also checks them:
 * - the state, the step and every effect are frozen all the way down, and the basket passes the
 *   basket schema;
 * - the lane only publishes events and announces, and nothing it says contains "paid" or
 *   "payment";
 * - every event passes the contracts event schema once numbered, on the log of the generation the
 *   action named or of the one Reset started, in that order; a log starts with `basketStarted`,
 *   each basket change takes the next revision of its log, nothing follows a close, and the
 *   basket's revision is the last one on its log;
 * - every announcement goes to the call of the generation the action named;
 * - the outcome is the one the rules give, with the effects they give: only Ready on a READY basket
 *   with no request open is ignored; a refusal for another generation or for a CLOSED basket
 *   changes nothing; a blocked Ready or End keeps the basket, publishes `closeBlocked` every time
 *   and announces it only for a request not announced before; an applied Ready or End changes only
 *   the basket state and revision; Reset starts the next generation with a new basket ID on the
 *   same mode and lane, empty, SCANNING and at revision 0; every applied step clears
 *   `blockAnnouncedFor`.
 */
import {
  BasketSchema,
  EventSchema,
  LaneLabelSchema,
  RequestIdSchema,
  type Basket,
  type BasketState,
  type Event,
  type LaneLabel,
  type RequestId,
  type Sku,
} from '@hear-my-cart/contracts';
import basketFixture from '../../../../fixtures/basket.json' with { type: 'json' };
import { loadSample, scanItem, type BasketChange, type BasketRefusal } from '../basket/index.js';
import { createCatalog, type Catalog } from '../catalog/index.js';
import type {
  AnnounceEffect,
  Announcement,
  DomainContext,
  Effect,
  EventDraft,
  PublishEffect,
  Step,
} from '../effects.js';
import {
  createIdSource,
  createSeededRandom,
  type IdSource,
  type RandomSource,
  type Result,
} from '../kernel/index.js';
import {
  FIRST_GENERATION,
  reduceLane,
  startLane,
  type LaneAction,
  type LaneRefusal,
  type LaneStart,
  type LaneStarted,
  type LaneState,
} from './index.js';

export type LaneStep = Step<LaneState, LaneRefusal>;

export const LANE: LaneLabel = LaneLabelSchema.parse('Lane 4');
export const STAFFED: LaneStart = { mode: 'staffed', lane: LANE };
export const SOLO: LaneStart = { mode: 'solo', lane: null };

export const COFFEE: Sku = 'COF-I';
export const TEA: Sku = 'TEA';
/** Every item of the demo catalog. */
export const SKUS: readonly Sku[] = ['COF-I', 'RIC', 'BRD', 'TEA', 'COF-F'];

function catalogOf(input: unknown): Catalog {
  const result = createCatalog(input);
  if (!result.ok) throw new Error(`The demo fixture was refused: ${result.error}.`);
  return result.value;
}

/** The demo catalog, built from the fixture. */
export const CATALOG: Catalog = catalogOf(basketFixture);

/** A request ID for a test, such as `req-coffee`. */
export function requestId(name: string): RequestId {
  return RequestIdSchema.parse(`req-${name}`);
}

export function seededIds(seed: number): IdSource {
  return createIdSource(createSeededRandom(seed));
}

function forbidden(what: string): () => never {
  return () => {
    throw new Error(`The lane ${what}.`);
  };
}

/** A random source that throws when anything draws from it. */
export const NO_RANDOM: RandomSource = Object.freeze({
  nextUint32: forbidden('drew a random number'),
  nextInt: forbidden('drew a random number'),
});

/** An identifier source that gives basket IDs from `source` and throws for any other kind. */
export function onlyBasketIds(source: IdSource): IdSource {
  return Object.freeze({
    basketId: () => source.basketId(),
    lineId: forbidden('minted a line ID'),
    requestId: forbidden('minted a request ID'),
    draftId: forbidden('minted a draft ID'),
    commandId: forbidden('minted a command ID'),
    eventId: forbidden('minted an event ID'),
    pairingOfferId: forbidden('minted a pairing offer ID'),
  });
}

/** A context that gives basket IDs from `ids` and throws when the clock or randomness is read. */
export function laneContext(ids: IdSource): DomainContext {
  return {
    get now(): number {
      throw new Error('The lane read the clock.');
    },
    ids: onlyBasketIds(ids),
    random: NO_RANDOM,
  };
}

/*
 * Reading steps and building expected effects
 */

export function effectsOf(step: LaneStep): readonly Effect[] {
  return step.outcome === 'ignored' ? [] : step.effects;
}

export function announcementsOf(step: LaneStep): Announcement[] {
  return effectsOf(step).flatMap((effect) =>
    effect.type === 'announce' ? [effect.announcement] : [],
  );
}

export function eventsOf(step: LaneStep): EventDraft[] {
  return effectsOf(step).flatMap((effect) => (effect.type === 'publish' ? [effect.event] : []));
}

/** The effect that publishes `event`. */
export function publishing(event: EventDraft): PublishEffect {
  return { type: 'publish', event };
}

/** The effect that announces `announcement` to the call of the basket's generation. */
export function announcing(basket: Basket, announcement: Announcement): AnnounceEffect {
  return {
    type: 'announce',
    to: { kind: 'basket', basketId: basket.id, generation: basket.generation },
    announcement,
  };
}

/** The `basketStateChanged` event that moves `basket` to `to` at its next revision. */
export function stateChange(
  basket: Basket,
  to: BasketState,
  reason: 'ready' | 'checkoutCompleted' | 'laneCancelled' | 'laneReset',
): EventDraft {
  return {
    basketId: basket.id,
    generation: basket.generation,
    revision: basket.revision + 1,
    kind: 'basketStateChanged',
    payload: { from: basket.state, to, reason },
  };
}

/** The `basketStarted` event of a new basket. */
export function basketStarted(basket: Basket): EventDraft {
  return {
    basketId: basket.id,
    generation: basket.generation,
    revision: 0,
    kind: 'basketStarted',
    payload: { mode: basket.mode, lane: basket.lane },
  };
}

/** The `closeBlocked` event of a Ready or End refused because of `request`. */
export function closeBlocked(
  basket: Basket,
  request: RequestId,
  action: 'ready' | 'end',
): EventDraft {
  return {
    basketId: basket.id,
    generation: basket.generation,
    requestId: request,
    kind: 'closeBlocked',
    payload: { action },
  };
}

/**
 * The words an effect would put in front of a person: announcement kinds and reasons, event kinds,
 * state names and reasons. Identifiers, which are random letters, are left out.
 */
export function wordsOf(effect: Effect): string[] {
  if (effect.type === 'announce') {
    const { announcement } = effect;
    if (announcement.kind === 'closeBlocked') return [announcement.kind, announcement.action];
    if (announcement.kind === 'laneEnded') return [announcement.kind, announcement.reason];
    return [announcement.kind];
  }
  if (effect.type === 'publish') {
    const { event } = effect;
    if (event.kind === 'basketStateChanged') {
      return [event.kind, event.payload.from, event.payload.to, event.payload.reason];
    }
    if (event.kind === 'closeBlocked') return [event.kind, event.payload.action];
    if (event.kind === 'basketStarted') return [event.kind, event.payload.mode];
    return [event.kind];
  }
  return [effect.type];
}

const PAYMENT_WORDS = /paid|payment/i;

/*
 * The rig
 */

/** One reducer call as the rig made it. */
export interface RecordedStep {
  readonly action: LaneAction;
  readonly before: LaneState;
  readonly step: LaneStep;
}

/** One generation's event log, as the rig numbered it. */
export interface GenerationLog {
  readonly basketId: string;
  readonly generation: number;
  readonly events: readonly Event[];
}

interface OpenLog {
  readonly basketId: string;
  readonly generation: number;
  readonly events: Event[];
}

export interface RigOptions {
  /** Seeds the identifier source the lane takes basket IDs from. 1 by default. */
  readonly seed?: number;
  /** Replaces that identifier source. */
  readonly ids?: IdSource;
}

const START_MS = 1_700_000_000_000;

const BASKET_CHANGE_KINDS: ReadonlySet<string> = new Set([
  'basketStarted',
  'sampleLoaded',
  'lineChanged',
  'basketStateChanged',
]);

function scopeKey(basketId: string, generation: number): string {
  return `${basketId}|${String(generation)}`;
}

function onBasket(event: EventDraft, basket: Basket): boolean {
  return event.basketId === basket.id && event.generation === basket.generation;
}

function isClose(event: EventDraft): boolean {
  return event.kind === 'basketStateChanged' && event.payload.to === 'CLOSED';
}

/** The revision of the last basket change on a log, or null when it has none. */
function lastRevision(log: readonly Event[]): number | null {
  for (let index = log.length - 1; index >= 0; index -= 1) {
    const revision = log[index]?.revision;
    if (revision !== undefined) return revision;
  }
  return null;
}

/** Structural equality of plain data, whatever the order of the keys. */
export function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(
    (key) => Object.hasOwn(b, key) && same(Reflect.get(a, key), Reflect.get(b, key)),
  );
}

function fail(context: string, message: string): never {
  throw new Error(`${context}: ${message}.`);
}

function checkDeeplyFrozen(
  value: unknown,
  path: string,
  context: string,
  seen = new Set<unknown>(),
): void {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (!Object.isFrozen(value)) fail(context, `${path} is not frozen`);
  for (const key of Reflect.ownKeys(value)) {
    const child: unknown = Reflect.get(value, key);
    checkDeeplyFrozen(child, `${path}.${String(key)}`, context, seen);
  }
}

function checkBasket(basket: Basket, context: string): void {
  const result = BasketSchema.safeParse(basket);
  if (!result.success) {
    fail(context, `the basket breaks the basket schema: ${result.error.message}`);
  }
}

function checkWords(effects: readonly Effect[], context: string): void {
  for (const effect of effects) {
    for (const word of wordsOf(effect)) {
      if (PAYMENT_WORDS.test(word)) fail(context, `the lane said "${word}"`);
    }
  }
}

/** What an applied Ready or End does to a basket in `from`, by the rules. */
interface CloseRule {
  readonly to: BasketState;
  readonly reason: 'ready' | 'checkoutCompleted' | 'laneCancelled';
  readonly announcement: Announcement;
}

function ruleFor(type: 'ready' | 'end', from: BasketState): CloseRule {
  if (type === 'ready')
    return { to: 'READY', reason: 'ready', announcement: { kind: 'basketReady' } };
  if (from === 'READY') {
    return {
      to: 'CLOSED',
      reason: 'checkoutCompleted',
      announcement: { kind: 'checkoutCompleted' },
    };
  }
  return {
    to: 'CLOSED',
    reason: 'laneCancelled',
    announcement: { kind: 'laneEnded', reason: 'laneCancelled' },
  };
}

export class LaneRig {
  state: LaneState;
  /** What `startLane` returned. */
  readonly started: LaneStarted;
  readonly steps: RecordedStep[] = [];
  readonly #ctx: DomainContext;
  readonly #lineIds: IdSource;
  readonly #commandIds: IdSource;
  readonly #eventIds: IdSource;
  readonly #logs = new Map<string, OpenLog>();
  #clock = START_MS;

  constructor(start: LaneStart = STAFFED, options: RigOptions = {}) {
    const seed = options.seed ?? 1;
    this.#ctx = laneContext(options.ids ?? seededIds(seed));
    this.#lineIds = seededIds(seed + 101);
    this.#commandIds = seededIds(seed + 202);
    this.#eventIds = seededIds(seed + 303);
    this.started = startLane(start, this.#ctx);
    this.state = this.started.state;
    this.#checkStart(start);
  }

  get basket(): Basket {
    return this.state.basket;
  }

  get generation(): number {
    return this.state.basket.generation;
  }

  /** Reduces one action, checks the step and logs its events. */
  dispatch(action: LaneAction): LaneStep {
    const before = this.state;
    const step = reduceLane(before, action, this.#ctx);
    const record: RecordedStep = { action, before, step };
    this.steps.push(record);
    this.#checkStep(record);
    this.state = step.state;
    return step;
  }

  /** The cashier's Ready, with the generation's open request if any. */
  ready(openRequest: RequestId | null = null, generation: number = this.generation): LaneStep {
    return this.dispatch({ type: 'ready', generation, openRequest });
  }

  /** The cashier's End, with the generation's open request if any. */
  end(openRequest: RequestId | null = null, generation: number = this.generation): LaneStep {
    return this.dispatch({ type: 'end', generation, openRequest });
  }

  /** The cashier's Reset. */
  reset(generation: number = this.generation): LaneStep {
    return this.dispatch({ type: 'reset', generation });
  }

  /** Loads the sample into the lane's basket, as the server does for the cashier's Load sample. */
  loadSample(): BasketChange {
    return this.#edit(
      loadSample(this.basket, CATALOG, this.#commandIds.commandId(), this.#lineIds),
      'Load sample',
    );
  }

  /** Scans one of an item onto the lane's basket, as the server does for the cashier's scan. */
  scan(sku: Sku = TEA): BasketChange {
    return this.#edit(
      scanItem(this.basket, CATALOG, sku, this.#commandIds.commandId(), this.#lineIds),
      `a scan of ${sku}`,
    );
  }

  /** The numbered events of one generation's log, oldest first. */
  log(basket: Pick<Basket, 'id' | 'generation'>): readonly Event[] {
    return this.#logs.get(scopeKey(basket.id, basket.generation))?.events ?? [];
  }

  /** Every generation's log, in the order the generations started. */
  logs(): readonly GenerationLog[] {
    return [...this.#logs.values()];
  }

  /*
   * Edits and the event log
   */

  #edit(result: Result<BasketChange, BasketRefusal>, context: string): BasketChange {
    if (!result.ok) fail(context, `the basket refused the edit (${result.error})`);
    const change = result.value;
    for (const event of change.events) {
      if (!onBasket(event, this.basket)) fail(context, 'an edit published on another generation');
      this.#append(event, context);
    }
    this.state = Object.freeze({
      basket: change.basket,
      blockAnnouncedFor: this.state.blockAnnouncedFor,
    });
    this.#checkRevision(change.basket, context);
    return change;
  }

  /**
   * Numbers an event on its generation's log after checking it as the log would: the first event,
   * always `basketStarted`, at sequence 0 and each later one at the next sequence.
   */
  #append(event: EventDraft, context: string): void {
    const key = scopeKey(event.basketId, event.generation);
    const log = this.#logs.get(key) ?? {
      basketId: event.basketId,
      generation: event.generation,
      events: [],
    };
    const { events } = log;
    if (events.some(isClose)) {
      fail(context, `a ${event.kind} event followed the close of its generation`);
    }
    if ((event.kind === 'basketStarted') !== (events.length === 0)) {
      fail(context, 'a generation log does not start with basketStarted, and only with it');
    }
    if (BASKET_CHANGE_KINDS.has(event.kind)) {
      if (Object.hasOwn(event, 'requestId')) fail(context, `a ${event.kind} event names a request`);
      const previous = lastRevision(events);
      const expected = previous === null ? 0 : previous + 1;
      if (event.revision !== expected) {
        fail(context, `a ${event.kind} event took revision ${String(event.revision)}`);
      }
    } else if (Object.hasOwn(event, 'revision')) {
      fail(context, `a ${event.kind} event carries a basket revision`);
    }
    this.#clock += 1;
    const numbered = {
      ...event,
      eventId: this.#eventIds.eventId(),
      sequence: events.length,
      emittedAt: this.#clock,
    };
    const parsed = EventSchema.safeParse(numbered);
    if (!parsed.success) {
      fail(context, `a ${event.kind} event breaks the event schema: ${parsed.error.message}`);
    }
    events.push(parsed.data);
    this.#logs.set(key, log);
  }

  /** The basket's revision is the revision of the last basket change on its log. */
  #checkRevision(basket: Basket, context: string): void {
    if (lastRevision(this.log(basket)) !== basket.revision) {
      fail(context, 'the basket revision is not the last revision on its log');
    }
  }

  /*
   * The checks made after every step
   */

  #checkStart(start: LaneStart): void {
    const context = 'startLane';
    const { state, effects } = this.started;
    checkDeeplyFrozen(this.started, 'started', context);
    checkBasket(state.basket, context);
    checkWords(effects, context);
    const { basket } = state;
    const fresh =
      basket.generation === FIRST_GENERATION &&
      basket.mode === start.mode &&
      basket.lane === start.lane &&
      basket.revision === 0 &&
      basket.state === 'SCANNING' &&
      basket.lines.length === 0 &&
      basket.totalPaise === 0 &&
      basket.sourceHealth === 'live' &&
      state.blockAnnouncedFor === null;
    if (!fresh) fail(context, 'the lane did not start an empty basket at the first generation');
    if (!same(effects, [publishing(basketStarted(basket))])) {
      fail(context, 'the start did not publish exactly its basketStarted event');
    }
    for (const effect of effects) {
      if (effect.type === 'publish') this.#append(effect.event, context);
    }
    this.#checkRevision(basket, context);
  }

  #checkStep(record: RecordedStep): void {
    const { action, before, step } = record;
    const context = `${action.type} naming generation ${String(action.generation)}`;
    const effects = effectsOf(step);
    checkDeeplyFrozen(step, 'step', context);
    checkBasket(step.state.basket, context);
    checkWords(effects, context);
    for (const effect of effects) {
      if (effect.type !== 'publish' && effect.type !== 'announce') {
        fail(context, `the lane emitted a ${effect.type} effect`);
      }
      if (
        effect.type === 'announce' &&
        !same(effect.to, announcing(before.basket, effect.announcement).to)
      ) {
        fail(context, 'an announcement went to a generation the action did not name');
      }
    }
    this.#checkOutcome(record, context, effects);
    let onNew = false;
    for (const effect of effects) {
      if (effect.type !== 'publish') continue;
      const { event } = effect;
      if (onBasket(event, before.basket)) {
        if (onNew) fail(context, 'an event on the old generation came after the new one started');
      } else if (step.state.basket !== before.basket && onBasket(event, step.state.basket)) {
        onNew = true;
      } else {
        fail(context, 'an event was published on a generation the step did not name');
      }
      this.#append(event, context);
    }
    this.#checkRevision(step.state.basket, context);
  }

  /** The outcome is the one the rules give for the action and the state, with its effects. */
  #checkOutcome(record: RecordedStep, context: string, effects: readonly Effect[]): void {
    const { action, before, step } = record;
    const old = before.basket;
    const after = step.state;
    const current = action.generation === old.generation;
    const open = action.type === 'reset' ? null : action.openRequest;
    const blocks = open !== null && (action.type === 'ready' || old.state === 'READY');

    if (step.outcome === 'ignored') {
      if (!(current && action.type === 'ready' && open === null && old.state === 'READY')) {
        fail(context, 'only Ready on a READY basket with no request open is ignored');
      }
      if (after !== before) fail(context, 'an ignored step changed the state');
      return;
    }

    if (step.outcome === 'rejected') {
      const unchanged = after === before && effects.length === 0;
      if (step.reason === 'staleGeneration') {
        if (current) fail(context, 'the current generation was refused as stale');
        if (!unchanged) fail(context, 'a refusal for another generation changed something');
        return;
      }
      if (!current) fail(context, `another generation was refused with ${step.reason}`);
      if (step.reason === 'basketClosed') {
        if (action.type === 'reset' || old.state !== 'CLOSED') {
          fail(context, 'basketClosed was given for Reset or for a basket that is not CLOSED');
        }
        if (!unchanged) fail(context, 'a refusal for a CLOSED basket changed something');
        return;
      }
      if (action.type === 'reset' || open === null || old.state === 'CLOSED' || !blocks) {
        fail(context, 'requestOpen was given where no open request blocks the action');
      }
      this.#checkBlocked(context, action.type, open, before, after, effects);
      return;
    }

    // Applied.
    if (!current) fail(context, 'an action for another generation was applied');
    if (after.blockAnnouncedFor !== null) fail(context, 'an applied step kept blockAnnouncedFor');
    const now = after.basket;
    if (action.type === 'reset') {
      const fresh =
        now.generation === old.generation + 1 &&
        now.id !== old.id &&
        now.mode === old.mode &&
        now.lane === old.lane &&
        now.revision === 0 &&
        now.state === 'SCANNING' &&
        now.lines.length === 0 &&
        now.totalPaise === 0 &&
        now.sourceHealth === 'live';
      if (!fresh) fail(context, 'Reset did not start an empty next generation with a new ID');
      const expected =
        old.state === 'CLOSED'
          ? [publishing(basketStarted(now))]
          : [
              publishing(stateChange(old, 'CLOSED', 'laneReset')),
              announcing(old, { kind: 'laneEnded', reason: 'laneReset' }),
              publishing(basketStarted(now)),
            ];
      if (!same(effects, expected)) fail(context, 'Reset did not give the effects the rules give');
      return;
    }
    if (old.state === 'CLOSED' || blocks) fail(context, 'an action the rules refuse was applied');
    if (action.type === 'ready' && old.state !== 'SCANNING') {
      fail(context, 'Ready was applied to a basket that is not SCANNING');
    }
    const rule = ruleFor(action.type, old.state);
    const kept =
      now.id === old.id &&
      now.generation === old.generation &&
      now.mode === old.mode &&
      now.lane === old.lane &&
      now.sourceHealth === old.sourceHealth &&
      now.totalPaise === old.totalPaise &&
      same(now.lines, old.lines);
    if (!kept) fail(context, `${action.type} changed more than the basket state`);
    if (now.state !== rule.to || now.revision !== old.revision + 1) {
      fail(context, `${action.type} did not move the basket to ${rule.to} at the next revision`);
    }
    const expected = [
      publishing(stateChange(old, rule.to, rule.reason)),
      announcing(old, rule.announcement),
    ];
    if (!same(effects, expected)) {
      fail(context, `${action.type} did not give the effects the rules give`);
    }
  }

  #checkBlocked(
    context: string,
    type: 'ready' | 'end',
    request: RequestId,
    before: LaneState,
    after: LaneState,
    effects: readonly Effect[],
  ): void {
    const { basket } = before;
    if (after.basket !== basket) fail(context, 'a blocked step changed the basket');
    if (after.blockAnnouncedFor !== request) {
      fail(context, 'a blocked step did not record its request');
    }
    const published = publishing(closeBlocked(basket, request, type));
    if (before.blockAnnouncedFor === request) {
      if (after !== before) fail(context, 'a repeated blocked step changed the state');
      if (!same(effects, [published])) {
        fail(context, 'a repeated blocked step did more than publish closeBlocked');
      }
      return;
    }
    const told = announcing(basket, { kind: 'closeBlocked', requestId: request, action: type });
    if (!same(effects, [published, told])) {
      fail(context, 'the first blocked step for a request was not published and announced');
    }
  }
}
