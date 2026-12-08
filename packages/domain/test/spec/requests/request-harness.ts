/*
 * Helpers for the request lifecycle specification. The harness drives the requests reducer
 * through its public actions, runs the timers it asks for on the fake scheduler, feeds each
 * firing back as a deadline action at the scheduler's time, and checks every request, card and
 * event against the contracts schemas.
 */
import {
  BasketIdSchema,
  DraftSchema,
  EventIdSchema,
  EventSchema,
  LineSchema,
  RequestCardSchema,
  RequestSchema,
  isOpenRequestStatus,
  isTerminalRequestStatus,
  type BasketState,
  type Line,
  type Request,
  type RequestId,
  type RequestObservedLine,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import { expect } from 'vitest';

import basketFixture from '../../../../../fixtures/basket.json' with { type: 'json' };
import {
  timerKey,
  type Announcement,
  type BasketScope,
  type CardEffect,
  type Effect,
  type Step,
} from '../../../src/effects.js';
import {
  createIdSource,
  createSeededRandom,
  type IdSource,
  type RandomSource,
  type TimerHandle,
} from '../../../src/kernel/index.js';
import type {
  CardFacts,
  Proposal,
  RequestAction,
  RequestBook,
  RequestEntry,
  RequestRefusal,
  TerminateReason,
} from '../../../src/requests/api.js';
import { createRequestBook, reduceRequests } from '../../../src/requests/index.js';
import { createFakeScheduler, type FakeScheduler } from '../../../src/testing/index.js';

/** When every harness starts: a fixed epoch time. */
export const START_MS = 1_800_000_000_000;

export const COFFEE = 'COF-I';
export const RICE = 'RIC';
export const BREAD = 'BRD';
export const TEA = 'TEA';

export type RequestStep = Step<RequestBook, RequestRefusal>;

export interface LoggedStep {
  readonly action: RequestAction;
  readonly now: number;
  readonly before: RequestBook;
  readonly step: RequestStep;
}

/** The value, or a failed test naming what was missing. */
export function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`Expected ${what}, found none`);
  return value;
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

export function effectsOf(step: RequestStep): readonly Effect[] {
  return step.outcome === 'ignored' ? [] : step.effects;
}

/** The refusal reason of a rejected step, or its outcome when it was not rejected. */
export function reasonOf(step: RequestStep): string {
  return step.outcome === 'rejected' ? step.reason : step.outcome;
}

/** Fails unless the step was applied, naming the refusal when there was one. */
export function expectApplied(step: RequestStep, what: string): void {
  if (step.outcome !== 'applied') {
    throw new Error(`${what} was ${reasonOf(step)}, but it must be applied`);
  }
}

/** The action did not take effect: not applied, the state as it was, and no effect. */
export function expectNoChange(step: RequestStep, before: RequestBook, what: string): void {
  expect(step.outcome, `${what}: outcome`).not.toBe('applied');
  expect(step.state, `${what}: state`).toEqual(before);
  expect(effectsOf(step), `${what}: effects`).toEqual([]);
}

type FixtureItem = (typeof basketFixture.catalog)[number];

function fixtureItem(sku: string): FixtureItem {
  return must(
    basketFixture.catalog.find((item) => item.sku === sku),
    `the fixture item ${sku}`,
  );
}

/** A register line of a demo item at version 1, as the basket shows it. */
export function lineOf(ids: IdSource, sku: string, quantity: number, discountPaise = 0): Line {
  const item = fixtureItem(sku);
  return LineSchema.parse({
    lineId: ids.lineId(),
    sku: item.sku,
    variant: item.variant,
    version: 1,
    size: item.size,
    quantity,
    unitPricePaise: item.unitPricePaise,
    discountPaise,
    extendedNetPaise: quantity * item.unitPricePaise - discountPaise,
  });
}

/** The same line after an edit on the register: the next version with the new quantity. */
export function edited(line: Line, quantity: number): Line {
  const discountPaise = quantity === 0 ? 0 : line.discountPaise;
  return LineSchema.parse({
    ...line,
    version: line.version + 1,
    quantity,
    discountPaise,
    extendedNetPaise: quantity * line.unitPricePaise - discountPaise,
  });
}

/** The bound line as a fresh snapshot at this basket revision shows it. */
export function observedOf(line: Line, revision: number): RequestObservedLine {
  return {
    revision,
    lineVersion: line.version,
    quantity: line.quantity,
    discountPaise: line.discountPaise,
  };
}

/** The card facts of a demo item; an offer only where the caller found the line eligible. */
export function factsOf(sku: string, offerDiscountPaise: number | null = null): CardFacts {
  return { itemName: fixtureItem(sku).name, offerDiscountPaise };
}

export function announcementsIn(effects: readonly Effect[]): Announcement[] {
  return effects.flatMap((effect) => (effect.type === 'announce' ? [effect.announcement] : []));
}

/** The statuses announced for one request, in order. */
export function announcedStatuses(
  effects: readonly Effect[],
  requestId: RequestId,
): RequestStatus[] {
  return announcementsIn(effects).flatMap((announcement) =>
    announcement.kind === 'requestStatus' && announcement.request.requestId === requestId
      ? [announcement.request.status]
      : [],
  );
}

/** How many times the shopper was told the screen acknowledgement of a request is outstanding. */
export function receiptNotices(effects: readonly Effect[], requestId: RequestId): number {
  return announcementsIn(effects).filter(
    (announcement) =>
      announcement.kind === 'receiptOutstanding' && announcement.requestId === requestId,
  ).length;
}

export function cardsIn(effects: readonly Effect[]): CardEffect[] {
  return effects.flatMap((effect) => (effect.type === 'card' ? [effect] : []));
}

/** The latest card effect in a list of effects. */
export function lastCard(effects: readonly Effect[]): CardEffect {
  return must(cardsIn(effects).at(-1), 'a card effect');
}

/** The register commands among some effects. */
export function commandCount(effects: readonly Effect[]): number {
  return effects.filter((effect) => effect.type === 'command').length;
}

/** The status changes published as `requestChanged` events, as [previous, new] pairs. */
export function publishedChanges(
  effects: readonly Effect[],
): [RequestStatus | null, RequestStatus][] {
  return effects.flatMap((effect) =>
    effect.type === 'publish' && effect.event.kind === 'requestChanged'
      ? [
          [effect.event.payload.previousStatus, effect.event.payload.request.status] as [
            RequestStatus | null,
            RequestStatus,
          ],
        ]
      : [],
  );
}

const CHECK_EVENT_ID = EventIdSchema.parse('evt-spec-check');

/** Every request in the book passes `RequestSchema`; open and closed hold what their names say. */
export function expectValidBook(book: RequestBook, scope: BasketScope): void {
  expect(book.basketId).toBe(scope.basketId);
  expect(book.generation).toBe(scope.generation);
  if (book.draft !== null) DraftSchema.parse(book.draft.draft);
  if (book.open !== null) {
    RequestSchema.parse(book.open.request);
    expect(isOpenRequestStatus(book.open.request.status), 'the open request is open').toBe(true);
  }
  for (const entry of book.closed) {
    RequestSchema.parse(entry.request);
    expect(isTerminalRequestStatus(entry.request.status), 'a closed request is terminal').toBe(
      true,
    );
  }
}

/** Every card passes `RequestCardSchema`, every announced request `RequestSchema`, every event
 * `EventSchema` once numbered. */
export function expectValidEffects(effects: readonly Effect[], now: number): void {
  for (const effect of effects) {
    if (effect.type === 'card') RequestCardSchema.parse(effect.card);
    if (effect.type === 'publish') {
      EventSchema.parse({ ...effect.event, eventId: CHECK_EVENT_ID, sequence: 1, emittedAt: now });
    }
    if (effect.type === 'announce' && effect.announcement.kind === 'requestStatus') {
      RequestSchema.parse(effect.announcement.request);
    }
  }
}

/** The unapproved open states a test can bring a fresh request to. */
export type UnapprovedStatus = 'QUEUED' | 'DELIVERED' | 'DISCUSS';

/**
 * One basket generation's request book, driven through `reduceRequests`. Time comes from a fake
 * scheduler that starts at `START_MS`; the timers the reducer starts run on it.
 */
export class RequestHarness {
  readonly scheduler: FakeScheduler = createFakeScheduler(START_MS);
  readonly ids: IdSource;
  readonly random: RandomSource;
  readonly scope: BasketScope;
  readonly log: LoggedStep[] = [];
  #book: RequestBook;
  readonly #timers = new Map<string, TimerHandle>();

  constructor(seed = 11) {
    this.ids = createIdSource(createSeededRandom(seed));
    this.random = createSeededRandom(seed + 1);
    this.scope = { basketId: BasketIdSchema.parse('basket-requests'), generation: 2 };
    this.#book = createRequestBook(this.scope);
    expectValidBook(this.#book, this.scope);
  }

  get book(): RequestBook {
    return this.#book;
  }

  get now(): number {
    return this.scheduler.now();
  }

  /** Runs one action at the scheduler's time and keeps the resulting book. */
  dispatch(action: RequestAction): RequestStep {
    const before = this.#book;
    const copy = deepCopy(before);
    const now = this.scheduler.now();
    const step = reduceRequests(before, action, { now, ids: this.ids, random: this.random });
    expect(before, 'the reducer never changes the book it is given').toEqual(copy);
    this.log.push({ action, now, before, step });
    this.#book = step.state;
    expectValidBook(step.state, this.scope);
    const effects = effectsOf(step);
    expectValidEffects(effects, now);
    this.#runTimers(effects);
    return step;
  }

  advanceBy(ms: number): void {
    this.scheduler.advanceBy(ms);
  }

  advanceTo(at: number): void {
    this.scheduler.advanceTo(at);
  }

  /** A position in the log, to collect what happens from here on. */
  mark(): number {
    return this.log.length;
  }

  effectsSince(mark: number): Effect[] {
    return this.log.slice(mark).flatMap((entry) => [...effectsOf(entry.step)]);
  }

  allEffects(): Effect[] {
    return this.effectsSince(0);
  }

  /** Drafts and sends a request through the consent gate's submit; returns it QUEUED. */
  send(
    line: Line,
    proposal: Proposal,
    facts: CardFacts,
    basketState: BasketState = 'SCANNING',
  ): Request {
    expectApplied(
      this.dispatch({ type: 'draft', line, proposal, facts, basketState }),
      'The draft',
    );
    const { draftId } = must(this.#book.draft, 'the stored draft').draft;
    expectApplied(this.dispatch({ type: 'submit', draftId, line, basketState }), 'The submit');
    return this.openRequest();
  }

  openRequest(): Request {
    return must(this.#book.open, 'an open request').request;
  }

  /** The request with this ID, open or closed, as the book holds it. */
  entry(requestId: RequestId): RequestEntry {
    const open = this.#book.open;
    if (open !== null && open.request.requestId === requestId) return open;
    return must(
      this.#book.closed.find((entry) => entry.request.requestId === requestId),
      `the request ${requestId}`,
    );
  }

  request(requestId: RequestId): Request {
    return this.entry(requestId).request;
  }

  /** The request's version now: what the register and the shopper act against. */
  version(requestId: RequestId): number {
    return this.request(requestId).version;
  }

  receipt(requestId: RequestId): RequestStep {
    return this.dispatch({ type: 'receipt', requestId });
  }

  discuss(requestId: RequestId, expectedVersion = this.version(requestId)): RequestStep {
    return this.dispatch({ type: 'discuss', requestId, expectedVersion });
  }

  approve(
    requestId: RequestId,
    line: Line,
    expectedVersion = this.version(requestId),
  ): RequestStep {
    return this.dispatch({ type: 'approve', requestId, expectedVersion, line });
  }

  decline(requestId: RequestId, expectedVersion = this.version(requestId)): RequestStep {
    return this.dispatch({ type: 'decline', requestId, expectedVersion });
  }

  closeReview(requestId: RequestId, expectedVersion = this.version(requestId)): RequestStep {
    return this.dispatch({ type: 'closeReview', requestId, expectedVersion });
  }

  withdraw(requestId: RequestId, expectedVersion = this.version(requestId)): RequestStep {
    return this.dispatch({ type: 'withdraw', requestId, expectedVersion });
  }

  terminate(reason: TerminateReason): RequestStep {
    return this.dispatch({ type: 'terminate', reason });
  }

  /** Moves a QUEUED request to an unapproved open status: a receipt, then Check with shopper. */
  bringTo(requestId: RequestId, status: UnapprovedStatus): void {
    if (status === 'QUEUED') return;
    expectApplied(this.receipt(requestId), 'The receipt');
    if (status === 'DISCUSS') expectApplied(this.discuss(requestId), 'Check with shopper');
    expect(this.request(requestId).status).toBe(status);
  }

  #runTimers(effects: readonly Effect[]): void {
    for (const effect of effects) {
      if (effect.type === 'startTimer') {
        const { timer } = effect;
        if (timer.kind !== 'request' && timer.kind !== 'draft') {
          throw new Error(`A request step started a ${timer.kind} timer`);
        }
        const key = timerKey(timer);
        this.#timers.get(key)?.cancel();
        const handle = this.scheduler.schedule(effect.delayMs, () => {
          this.#timers.delete(key);
          this.dispatch({ type: 'deadline', timer });
        });
        this.#timers.set(key, handle);
      } else if (effect.type === 'cancelTimer') {
        const key = timerKey(effect.timer);
        this.#timers.get(key)?.cancel();
        this.#timers.delete(key);
      }
    }
  }
}
