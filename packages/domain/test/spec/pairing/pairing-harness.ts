/*
 * Helpers for the pairing specification. The harness drives the pairing reducer through its
 * public actions, runs the timers it asks for on the fake scheduler, feeds each firing back as a
 * deadline action at the scheduler's time, and checks events and register screens against the
 * contracts. Issue code carries the request book's check, as the server passes it: by default a
 * clear check for the lane's current basket ID and generation, which a test can replace.
 */
import {
  BasketIdSchema,
  CallHandleSchema,
  EventIdSchema,
  EventSchema,
  LaneLabelSchema,
  PairingCodeSchema,
  type BasketId,
  type CallHandle,
  type Generation,
  type LaneLabel,
  type PairingOfferId,
} from '@hear-my-cart/contracts';
import { expect } from 'vitest';

import {
  timerKey,
  type Announcement,
  type CallLink,
  type Effect,
  type PairingTimer,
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
  CallPairing,
  LanePairing,
  PairingAction,
  PairingBook,
  PairingConfig,
  PairingRefusal,
} from '../../../src/pairing/api.js';
import { callPairingOf, createPairingBook, reducePairing } from '../../../src/pairing/index.js';
import type { CodeIssueCheck } from '../../../src/requests/api.js';
import { createFakeScheduler, type FakeScheduler } from '../../../src/testing/index.js';

/** When every harness starts: a fixed epoch time. */
export const START_MS = 1_800_000_000_000;
/** The specification's default time for the cashier to accept a confirmed caller. */
export const DEFAULT_ACCEPTANCE_MS = 30_000;

export const LANE_A = LaneLabelSchema.parse('Lane A');
export const LANE_B = LaneLabelSchema.parse('Lane B');
export const BASKET_A = BasketIdSchema.parse('basket-lane-a');
export const BASKET_B = BasketIdSchema.parse('basket-lane-b');
export const CALL_ONE = CallHandleSchema.parse('call-one');
export const CALL_TWO = CallHandleSchema.parse('call-two');
export const CALL_THREE = CallHandleSchema.parse('call-three');

export type PairingStep = Step<PairingBook, PairingRefusal>;

export interface LoggedStep {
  readonly action: PairingAction;
  readonly now: number;
  readonly before: PairingBook;
  readonly step: PairingStep;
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

export function effectsOf(step: PairingStep): readonly Effect[] {
  return step.outcome === 'ignored' ? [] : step.effects;
}

/** The refusal reason of a rejected step, or its outcome when it was not rejected. */
export function reasonOf(step: PairingStep): string {
  return step.outcome === 'rejected' ? step.reason : step.outcome;
}

/** Fails unless the step was applied, naming the refusal when there was one. */
export function expectApplied(step: PairingStep, what: string): void {
  if (step.outcome !== 'applied') {
    throw new Error(`${what} was ${reasonOf(step)}, but it must be applied`);
  }
}

/** The action did not take effect: not applied, the state as it was, and no effect. */
export function expectNoChange(step: PairingStep, before: PairingBook, what: string): void {
  expect(step.outcome, `${what}: outcome`).not.toBe('applied');
  expect(step.state, `${what}: state`).toEqual(before);
  expect(effectsOf(step), `${what}: effects`).toEqual([]);
}

export function announcementsIn(effects: readonly Effect[]): Announcement[] {
  return effects.flatMap((effect) => (effect.type === 'announce' ? [effect.announcement] : []));
}

/** The links made or removed among some effects. */
export function linksIn(
  effects: readonly Effect[],
): { readonly callHandle: CallHandle; readonly link: CallLink | null }[] {
  return effects.flatMap((effect) =>
    effect.type === 'link' ? [{ callHandle: effect.callHandle, link: effect.link }] : [],
  );
}

/** Six-digit codes that are none of the given ones. */
export function otherCodes(taken: readonly string[], count: number): string[] {
  const found: string[] = [];
  for (let value = 0; found.length < count && value < 1_000_000; value += 1) {
    const candidate = String(value).padStart(6, '0');
    if (!taken.includes(candidate)) found.push(candidate);
  }
  return found;
}

/** A six-digit code that is none of the given ones. */
export function otherCode(taken: readonly string[]): string {
  return must(otherCodes(taken, 1)[0], 'a free code');
}

function stringsIn(value: unknown, into: string[]): void {
  if (typeof value === 'string') into.push(value);
  else if (Array.isArray(value)) for (const item of value as unknown[]) stringsIn(item, into);
  else if (value instanceof Map) {
    for (const [key, item] of value as Map<unknown, unknown>) {
      stringsIn(key, into);
      stringsIn(item, into);
    }
  } else if (typeof value === 'object' && value !== null) {
    for (const item of Object.values(value as Record<string, unknown>)) stringsIn(item, into);
  }
}

/** Fails when any text inside `value` contains one of `secrets`. */
export function expectNoSecrets(value: unknown, secrets: readonly string[], what: string): void {
  const texts: string[] = [];
  stringsIn(value, texts);
  for (const secret of secrets) {
    const leaks = texts.filter((text) => text.includes(secret));
    expect(leaks, `${what} must not carry "${secret}"`).toEqual([]);
  }
}

const CHECK_EVENT_ID = EventIdSchema.parse('evt-spec-check');

/**
 * Events pass `EventSchema` once numbered. A register screen shows a six-digit code exactly while
 * the code is issued, and a void reason exactly while the code is void.
 */
export function expectValidEffects(effects: readonly Effect[], now: number): void {
  for (const effect of effects) {
    if (effect.type === 'publish') {
      EventSchema.parse({ ...effect.event, eventId: CHECK_EVENT_ID, sequence: 1, emittedAt: now });
    }
    if (effect.type === 'pairingScreen' && effect.screen.kind === 'state') {
      const { screen } = effect;
      if (screen.status === 'issued') PairingCodeSchema.parse(screen.code);
      else expect(screen.code, 'a code is shown only while it is issued').toBeNull();
      expect(screen.voidReason !== null, 'a void reason is shown exactly while void').toBe(
        screen.status === 'void',
      );
    }
  }
}

/**
 * A random source that records its draws and can then be made to repeat them, so that the next
 * code drawn is the same as an earlier one, whatever way the code is drawn.
 */
export interface ReplayRandom {
  readonly source: RandomSource;
  /** Stops recording; draws are fresh until `replay`. */
  stopRecording(): void;
  /** Repeats the recorded draws in order, then draws fresh values. */
  replay(): void;
  recorded(): number;
  replayed(): number;
}

export function replayRandom(seed: number): ReplayRandom {
  const base = createSeededRandom(seed);
  const tape: { readonly method: string; readonly bound: number; readonly value: number }[] = [];
  let mode: 'record' | 'fresh' | 'replay' = 'record';
  let cursor = 0;
  let replayed = 0;

  const draw = (method: string, bound: number, fresh: () => number): number => {
    if (mode === 'replay') {
      const next = tape[cursor];
      if (next !== undefined && next.method === method && next.bound === bound) {
        cursor += 1;
        replayed += 1;
        if (cursor === tape.length) mode = 'fresh';
        return next.value;
      }
      mode = 'fresh';
    }
    const value = fresh();
    if (mode === 'record') tape.push({ method, bound, value });
    return value;
  };

  return {
    source: {
      nextUint32: () => draw('nextUint32', 0, () => base.nextUint32()),
      nextInt: (maxExclusive) => draw('nextInt', maxExclusive, () => base.nextInt(maxExclusive)),
    },
    stopRecording: () => {
      mode = 'fresh';
    },
    replay: () => {
      mode = 'replay';
      cursor = 0;
    },
    recorded: () => tape.length,
    replayed: () => replayed,
  };
}

/**
 * Every lane's and call's pairing in one book, driven through `reducePairing`. Time comes from a
 * fake scheduler that starts at `START_MS`; the timers the reducer starts run on it.
 */
export class PairingHarness {
  readonly scheduler: FakeScheduler = createFakeScheduler(START_MS);
  readonly ids: IdSource;
  random: RandomSource;
  readonly config: PairingConfig;
  readonly log: LoggedStep[] = [];
  /** Every code issued or entered so far. */
  readonly codes = new Set<string>();
  /** The lane each issued code was issued on. */
  readonly issuedOn = new Map<string, LaneLabel>();
  /** Every lane label and basket ID used so far. */
  readonly places = new Set<string>();
  #book: PairingBook;
  readonly #timers = new Map<string, TimerHandle>();

  constructor(options: { readonly acceptanceWindowMs?: number; readonly seed?: number } = {}) {
    const seed = options.seed ?? 5;
    this.ids = createIdSource(createSeededRandom(seed));
    this.random = createSeededRandom(seed + 1);
    this.config = { acceptanceWindowMs: options.acceptanceWindowMs ?? DEFAULT_ACCEPTANCE_MS };
    this.#book = createPairingBook();
  }

  get book(): PairingBook {
    return this.#book;
  }

  get now(): number {
    return this.scheduler.now();
  }

  /** Runs one action, at the scheduler's time unless `at` names another, and keeps the result. */
  dispatch(action: PairingAction, at?: number): PairingStep {
    const before = this.#book;
    const copy = deepCopy(before);
    const now = at ?? this.scheduler.now();
    const step = reducePairing(before, action, this.config, {
      now,
      ids: this.ids,
      random: this.random,
    });
    expect(before, 'the reducer never changes the book it is given').toEqual(copy);
    this.log.push({ action, now, before, step });
    this.#book = step.state;
    const effects = effectsOf(step);
    expectValidEffects(effects, now);
    this.#runTimers(effects, now);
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

  lane(lane: LaneLabel): LanePairing {
    return must(this.#book.lanes.get(lane), `the pairing of ${lane}`);
  }

  call(callHandle: CallHandle): CallPairing {
    return callPairingOf(this.#book, callHandle);
  }

  openLane(lane: LaneLabel, basketId: BasketId, generation: Generation = 1): void {
    this.places.add(lane);
    this.places.add(basketId);
    expectApplied(
      this.dispatch({ type: 'laneOpened', lane, basketId, generation }),
      `Opening ${lane}`,
    );
    expect(this.lane(lane)).toMatchObject({ status: 'idle', basketId, generation, code: null });
  }

  /**
   * The request book's check for the lane's current basket ID and generation with nothing that
   * must settle first: what the server passes with Issue code when that book has no open request
   * that is APPROVED_PENDING or UNCERTAIN.
   */
  clearCheck(lane: LaneLabel): CodeIssueCheck {
    const { basketId, generation } = this.lane(lane);
    return { basketId, generation, settlingRequest: null };
  }

  /** The cashier's Issue code on the lane's current generation, carrying `requests`. */
  tryIssue(lane: LaneLabel, requests: CodeIssueCheck = this.clearCheck(lane)): PairingStep {
    return this.dispatch({
      type: 'issueCode',
      lane,
      generation: this.lane(lane).generation,
      requests,
    });
  }

  /**
   * Issues a code on the lane's current generation and returns it. The request book's check is a
   * clear one for the lane's current basket ID and generation unless `requests` names another.
   */
  issue(lane: LaneLabel, requests?: CodeIssueCheck): string {
    expectApplied(this.tryIssue(lane, requests), `Issuing a code on ${lane}`);
    const pairing = this.lane(lane);
    expect(pairing.status).toBe('issued');
    const code = PairingCodeSchema.parse(pairing.code);
    this.codes.add(code);
    this.issuedOn.set(code, lane);
    return code;
  }

  enter(callHandle: CallHandle, code: string, at?: number): PairingStep {
    this.codes.add(code);
    return this.dispatch({ type: 'enterCode', callHandle, code }, at);
  }

  confirm(callHandle: CallHandle): PairingStep {
    return this.dispatch({ type: 'shopperConfirm', callHandle });
  }

  reject(callHandle: CallHandle): PairingStep {
    return this.dispatch({ type: 'shopperReject', callHandle });
  }

  /** The offer the lane's register can act on now. */
  offer(lane: LaneLabel): {
    readonly lane: LaneLabel;
    readonly generation: Generation;
    readonly offerId: PairingOfferId;
  } {
    const pairing = this.lane(lane);
    return {
      lane,
      generation: pairing.generation,
      offerId: must(pairing.offerId, `an offer on ${lane}`),
    };
  }

  accept(lane: LaneLabel, at?: number): PairingStep {
    return this.dispatch({ type: 'cashierAccept', ...this.offer(lane) }, at);
  }

  cashierReject(lane: LaneLabel): PairingStep {
    return this.dispatch({ type: 'cashierReject', ...this.offer(lane) });
  }

  hangUp(callHandle: CallHandle): PairingStep {
    return this.dispatch({ type: 'callEnded', callHandle });
  }

  reset(lane: LaneLabel, generation: Generation): PairingStep {
    const { basketId } = this.lane(lane);
    return this.dispatch({ type: 'laneReset', lane, basketId, generation });
  }

  /** Pairs a call with a lane through a new code and both confirmations; returns the code. */
  link(lane: LaneLabel, callHandle: CallHandle): string {
    const code = this.issue(lane);
    expectApplied(this.enter(callHandle, code), 'The code entry');
    expectApplied(this.confirm(callHandle), 'The shopper confirmation');
    expectApplied(this.accept(lane), 'The cashier acceptance');
    expect(this.call(callHandle)).toMatchObject({ state: 'linked', lane });
    return code;
  }

  /** The pairing timers started so far. */
  timersStarted(): PairingTimer[] {
    return this.effectsSince(0).flatMap((effect) =>
      effect.type === 'startTimer' && effect.timer.kind === 'pairing' ? [effect.timer] : [],
    );
  }

  /** Fails when the effects link a call or name any lane, basket or code seen so far. */
  expectRevealsNothing(effects: readonly Effect[], what: string): void {
    expect(linksIn(effects), `${what}: links`).toEqual([]);
    expectNoSecrets(effects, [...this.places, ...this.codes], what);
  }

  /**
   * Enters a code that must fail: refused with `codeNotAccepted`, one more failed attempt for the
   * call, no reservation for it, every lane exactly as it was, and nothing in the effects that
   * links the call or names a lane, a basket or a code.
   */
  expectEntryRefused(callHandle: CallHandle, code: string): PairingStep {
    const before = this.#book;
    const attempts = callPairingOf(before, callHandle).failedAttempts;

    const step = this.enter(callHandle, code);

    expect(reasonOf(step)).toBe('codeNotAccepted');
    expect(callPairingOf(step.state, callHandle)).toMatchObject({
      state: 'unpaired',
      lane: null,
      failedAttempts: attempts + 1,
    });
    expect(step.state.lanes).toEqual(before.lanes);
    this.expectRevealsNothing(effectsOf(step), 'A refused code entry');
    return step;
  }

  #runTimers(effects: readonly Effect[], now: number): void {
    for (const effect of effects) {
      if (effect.type === 'startTimer') {
        const { timer } = effect;
        if (timer.kind !== 'pairing')
          throw new Error(`A pairing step started a ${timer.kind} timer`);
        const key = timerKey(timer);
        this.#timers.get(key)?.cancel();
        const delay = Math.max(0, now + effect.delayMs - this.scheduler.now());
        const handle = this.scheduler.schedule(delay, () => {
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
