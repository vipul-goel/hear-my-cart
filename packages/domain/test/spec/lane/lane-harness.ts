/*
 * Helpers for the lane specification. One lane is driven through `startLane` and `reduceLane`.
 * Register edits go through `applyCommand` with the demo catalog and the shopper's requests through
 * the requests reducer, so the lane acts on the baskets and request IDs those modules produce. The
 * request timers run on the fake scheduler. Every event is numbered with `appendEvents` in the log
 * of its basket generation and checked against the contracts schema.
 */
import {
  BasketSchema,
  type Basket,
  type Generation,
  type Line,
  type Request,
  type RequestId,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import { expect } from 'vitest';

import type { Catalog } from '../../../src/catalog/api.js';
import type {
  CommandApplied,
  CommandRejection,
  CommandScope,
  RegisterCommand,
} from '../../../src/commands/api.js';
import { applyCommand } from '../../../src/commands/index.js';
import {
  timerKey,
  type AnnouncementTarget,
  type BasketScope,
  type DomainContext,
  type Effect,
  type Step,
} from '../../../src/effects.js';
import {
  createIdSource,
  createSeededRandom,
  type IdSource,
  type RandomSource,
  type Result,
  type TimerHandle,
} from '../../../src/kernel/index.js';
import type { LaneAction, LaneRefusal, LaneStart, LaneState } from '../../../src/lane/api.js';
import { reduceLane, startLane } from '../../../src/lane/index.js';
import type {
  Proposal,
  RequestAction,
  RequestBook,
  RequestRefusal,
} from '../../../src/requests/api.js';
import { createRequestBook, findRequest, reduceRequests } from '../../../src/requests/index.js';
import { createFakeScheduler, type FakeScheduler } from '../../../src/testing/index.js';
import { factsOf } from '../requests/request-harness.js';
import {
  BREAD,
  COFFEE,
  EventRecorder,
  LANE,
  RICE,
  START_MS,
  TEA,
  announcementsIn,
  announcesIn,
  deepCopy,
  demoCatalog,
  effectsOf,
  must,
  publishedIn,
  unwrap,
} from '../events/event-harness.js';

export {
  BREAD,
  COFFEE,
  LANE,
  RICE,
  START_MS,
  TEA,
  announcementsIn,
  announcesIn,
  deepCopy,
  effectsOf,
  must,
  publishedIn,
  unwrap,
};

export type LaneStep = Step<LaneState, LaneRefusal>;
export type RequestStep = Step<RequestBook, RequestRefusal>;
export type CommandAttempt = Result<CommandApplied, CommandRejection>;

/** Fails unless the step was applied, naming the refusal when there was one. */
export function expectApplied<S, R>(step: Step<S, R>, what: string): void {
  if (step.outcome !== 'applied') {
    const reason = step.outcome === 'rejected' ? String(step.reason) : step.outcome;
    throw new Error(`${what} was ${reason}, but it must be applied`);
  }
}

/** The `closeBlocked` events among some effects, as the request and the refused control. */
export function closeBlockedIn(
  effects: readonly Effect[],
): { readonly requestId: RequestId; readonly action: string }[] {
  return publishedIn(effects).flatMap((event) =>
    event.kind === 'closeBlocked'
      ? [{ requestId: event.requestId, action: event.payload.action }]
      : [],
  );
}

/** The basket state changes published among some effects. */
export function stateChangesIn(effects: readonly Effect[]): {
  readonly basketId: string;
  readonly from: string;
  readonly to: string;
  readonly reason: string;
}[] {
  return publishedIn(effects).flatMap((event) =>
    event.kind === 'basketStateChanged' ? [{ basketId: event.basketId, ...event.payload }] : [],
  );
}

/**
 * One lane, staffed unless told otherwise. `ready`, `end` and `reset` name the current generation
 * and pass the open request of the current generation's book, as the server does; `act` sends any
 * lane action as given. A refused lane step's state is kept, because a lane records a blocked
 * Ready or End in the state it returns.
 */
export class LaneHarness {
  readonly scheduler: FakeScheduler = createFakeScheduler(START_MS);
  readonly catalog: Catalog = demoCatalog();
  readonly ids: IdSource;
  readonly random: RandomSource;
  readonly recorder: EventRecorder;
  /** Every effect of the lane, the register and the request book, in order. */
  readonly effects: Effect[] = [];
  /** The effects `startLane` returned. */
  readonly startEffects: readonly Effect[];
  #state: LaneState;
  #book: RequestBook;
  readonly #timers = new Map<string, TimerHandle>();

  constructor(start: LaneStart = { mode: 'staffed', lane: LANE }, seed = 61) {
    this.ids = createIdSource(createSeededRandom(seed));
    this.random = createSeededRandom(seed + 1);
    this.recorder = new EventRecorder(() => this.scheduler.now(), seed + 2);
    const started = startLane(start, this.ctx());
    BasketSchema.parse(started.state.basket);
    this.#state = started.state;
    this.#book = createRequestBook(this.scope());
    this.startEffects = started.effects;
    this.#absorb(started.effects);
  }

  ctx(): DomainContext {
    return { now: this.scheduler.now(), ids: this.ids, random: this.random };
  }

  get state(): LaneState {
    return this.#state;
  }

  get basket(): Basket {
    return this.#state.basket;
  }

  get book(): RequestBook {
    return this.#book;
  }

  get generation(): Generation {
    return this.basket.generation;
  }

  scope(): BasketScope {
    return { basketId: this.basket.id, generation: this.basket.generation };
  }

  /** Where an announcement to this basket generation's call goes. */
  target(): AnnouncementTarget {
    return { kind: 'basket', basketId: this.basket.id, generation: this.basket.generation };
  }

  /** The active line (quantity above zero) of an item. */
  line(sku: string): Line {
    return must(
      this.basket.lines.find((line) => line.sku === sku && line.quantity > 0),
      `an active ${sku} line`,
    );
  }

  /** A position in `effects`, to collect what happens from here on. */
  mark(): number {
    return this.effects.length;
  }

  effectsSince(mark: number): Effect[] {
    return this.effects.slice(mark);
  }

  /*
   * Lane actions
   */

  act(action: LaneAction): LaneStep {
    const before = this.#state;
    const copy = deepCopy(before);
    const step = reduceLane(before, action, this.ctx());
    expect(before, 'the lane reducer never changes the state it is given').toEqual(copy);
    BasketSchema.parse(step.state.basket);
    this.#state = step.state;
    if (step.state.basket.generation !== before.basket.generation) {
      for (const handle of this.#timers.values()) handle.cancel();
      this.#timers.clear();
      this.#book = createRequestBook(this.scope());
    }
    this.#absorb(effectsOf(step));
    return step;
  }

  /** The open request of the current generation, as the server passes it to Ready and End. */
  openRequest(): RequestId | null {
    return this.#book.open?.request.requestId ?? null;
  }

  ready(generation: Generation = this.generation): LaneStep {
    return this.act({ type: 'ready', generation, openRequest: this.openRequest() });
  }

  end(generation: Generation = this.generation): LaneStep {
    return this.act({ type: 'end', generation, openRequest: this.openRequest() });
  }

  reset(generation: Generation = this.generation): LaneStep {
    return this.act({ type: 'reset', generation });
  }

  /*
   * Register edits
   */

  /** The scope of a new cashier command on the current generation. */
  commandScope(): CommandScope {
    return {
      commandId: this.ids.commandId(),
      basketId: this.basket.id,
      generation: this.basket.generation,
      requestId: null,
    };
  }

  tryCommand(command: RegisterCommand): CommandAttempt {
    const before = this.#state.basket;
    const copy = deepCopy(before);
    const result = applyCommand(before, command, this.catalog, this.ctx());
    expect(before, 'applyCommand never changes the basket it is given').toEqual(copy);
    if (result.ok) {
      BasketSchema.parse(result.value.basket);
      this.#state = { ...this.#state, basket: result.value.basket };
      this.#absorb(result.value.effects);
    }
    return result;
  }

  command(command: RegisterCommand, what: string): CommandApplied {
    return unwrap(this.tryCommand(command), what);
  }

  loadSample(): CommandApplied {
    return this.command({ type: 'LoadSample', ...this.commandScope() }, 'Load sample');
  }

  scan(sku: string): CommandApplied {
    return this.command({ type: 'Scan', ...this.commandScope(), sku }, `A scan of ${sku}`);
  }

  setQuantity(sku: string, absoluteQuantity: number): CommandApplied {
    const line = this.line(sku);
    return this.command(
      {
        type: 'SetQuantity',
        ...this.commandScope(),
        lineId: line.lineId,
        expectedLineVersion: line.version,
        absoluteQuantity,
      },
      `Setting ${sku} to ${String(absoluteQuantity)}`,
    );
  }

  riceOffer(): CommandApplied {
    const rice = this.line(RICE);
    return this.command(
      {
        type: 'ApplyRiceOffer',
        ...this.commandScope(),
        lineId: rice.lineId,
        expectedLineVersion: rice.version,
      },
      'The rice offer',
    );
  }

  /*
   * The shopper's requests
   */

  request(action: RequestAction): RequestStep {
    const step = reduceRequests(this.#book, action, this.ctx());
    this.#book = step.state;
    const effects = effectsOf(step);
    this.#absorb(effects);
    this.#runTimers(effects);
    return step;
  }

  /** Drafts a request for an item's active line and sends it through the consent gate's submit. */
  send(sku: string, proposal: Proposal): Request {
    const line = this.line(sku);
    expectApplied(
      this.request({
        type: 'draft',
        line,
        proposal,
        facts: factsOf(sku),
        basketState: this.basket.state,
      }),
      'The draft',
    );
    const { draftId } = must(this.#book.draft, 'the draft').draft;
    expectApplied(
      this.request({ type: 'submit', draftId, line, basketState: this.basket.state }),
      'The submit',
    );
    return must(this.#book.open, 'the open request').request;
  }

  /** A request of the current generation, open or closed. */
  requestNow(requestId: RequestId): Request {
    return must(findRequest(this.#book, requestId), `the request ${requestId}`).request;
  }

  status(requestId: RequestId): RequestStatus {
    return this.requestNow(requestId).status;
  }

  #absorb(effects: readonly Effect[]): void {
    this.effects.push(...effects);
    this.recorder.recordEffects(effects);
  }

  #runTimers(effects: readonly Effect[]): void {
    for (const effect of effects) {
      if (effect.type === 'startTimer') {
        const { timer } = effect;
        if (timer.kind !== 'request' && timer.kind !== 'draft') continue;
        const key = timerKey(timer);
        this.#timers.get(key)?.cancel();
        this.#timers.set(
          key,
          this.scheduler.schedule(effect.delayMs, () => {
            this.#timers.delete(key);
            this.request({ type: 'deadline', timer });
          }),
        );
      } else if (effect.type === 'cancelTimer') {
        const key = timerKey(effect.timer);
        this.#timers.get(key)?.cancel();
        this.#timers.delete(key);
      }
    }
  }
}

/** Every announcement a lane's life produced, as text, for checking what is never said. */
export function spokenOccasions(effects: readonly Effect[]): string[] {
  return announcementsIn(effects).map((announcement) => JSON.stringify(announcement));
}
