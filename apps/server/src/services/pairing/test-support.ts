/**
 * Test support for the pairing service tests; production code never imports this file.
 *
 * `PairingRig` builds the service as the register services do, on a fake scheduler, a recording
 * bus, a counting random source and a captured logger, with the configuration's defaults unless a
 * test sets a value. The fake scheduler is also the service's clock unless a test gives another.
 *
 * The recording bus keeps every call in the order it was made and numbers published events per
 * basket generation. It parses every event with the event contract and every pairing screen with
 * the register protocol, so every test also checks that pairing sends only messages the register
 * accepts.
 */
import { isDeepStrictEqual } from 'node:util';

import {
  BasketIdSchema,
  CallHandleSchema,
  EventSchema,
  LaneLabelSchema,
  RequestIdSchema,
  ServerPairingOfferSchema,
  ServerPairingStateSchema,
  type BasketId,
  type CallHandle,
  type EpochMs,
  type Event,
  type Generation,
  type LaneLabel,
  type LanePairingStatus,
  type PairingCode,
  type PairingOfferId,
  type PairingVoidReason,
  type RequestCard,
  type RequestId,
} from '@hear-my-cart/contracts';
import type {
  Announcement,
  AnnouncementTarget,
  BasketScope,
  CallLink,
  Effect,
  EventDraft,
  PairingScreen,
} from '@hear-my-cart/domain/effects';
import { createSeededRandom, type Clock, type RandomSource } from '@hear-my-cart/domain/kernel';
import type { CodeIssueCheck } from '@hear-my-cart/domain/requests';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { expect } from 'vitest';

import { loadConfig, type AppConfig } from '../../config/index.js';
import { createLineCapture, createLogger, type LineCapture } from '../../logging/index.js';
import type { CallerKey, EventBus, PairingService, PairingStepResult } from '../ports.js';
import { createPairingService } from './index.js';

/** What a lane's register shows as its pairing state. */
export type StateScreen = Extract<PairingScreen, { readonly kind: 'state' }>;

/** How long an issued code can be used, as docs/TRD.md section 6.7 gives it. */
export const CODE_VALIDITY_MS = 90_000;

/** When every rig's clock and scheduler start, in epoch milliseconds. */
export const START_MS = 1_780_000_000_000;

/** The session secret of every rig unless a test gives another, built at run time. */
export const SESSION_SECRET = 's'.repeat(48);

/** Callers' numbers: reserved test numbers only. */
export const CALLER_NUMBER = '+15005550006';
export const OTHER_CALLER_NUMBER = '+1 415 555 0101';

export function laneLabel(text: string): LaneLabel {
  return LaneLabelSchema.parse(text);
}

export function callHandle(text: string): CallHandle {
  return CallHandleSchema.parse(text);
}

export function basketScope(basketId: string, generation: Generation): BasketScope {
  return { basketId: BasketIdSchema.parse(basketId), generation };
}

export const LANE_A = laneLabel('Lane 7Q');
export const LANE_B = laneLabel('Lane 3K');
/** Lane A's first generation, and the generation a Reset of it starts. */
export const SCOPE_A = basketScope('basket-alpha', 1);
export const SCOPE_A2 = basketScope('basket-alphanext', 2);
export const SCOPE_B = basketScope('basket-bravo', 1);
export const CALL_1 = callHandle('call-one');
export const CALL_2 = callHandle('call-two');
export const CALL_3 = callHandle('call-three');
export const CALL_4 = callHandle('call-four');
export const SETTLING_REQUEST: RequestId = RequestIdSchema.parse('req-settling');

/** A request book's check with nothing settling, as `checkCodeIssue` gives for `scope`. */
export function clearCheck(scope: BasketScope): CodeIssueCheck {
  return { basketId: scope.basketId, generation: scope.generation, settlingRequest: null };
}

/** A request book's check while `request` is APPROVED_PENDING or UNCERTAIN. */
export function heldCheck(scope: BasketScope, request: RequestId): CodeIssueCheck {
  return { basketId: scope.basketId, generation: scope.generation, settlingRequest: request };
}

/** A six-digit code that is none of `open`. */
export function wrongCode(...open: readonly string[]): PairingCode {
  for (let value = 0; ; value += 1) {
    const code = String(value).padStart(6, '0');
    if (!open.includes(code)) return code;
  }
}

/*
 * What the register is shown
 */

/** The `pairingChanged` event a lane's change publishes, before the bus numbers it. */
export function pairingChanged(
  scope: BasketScope,
  status: LanePairingStatus,
  voidReason: PairingVoidReason | null = null,
): EventDraft {
  return {
    kind: 'pairingChanged',
    basketId: scope.basketId,
    generation: scope.generation,
    payload: { status, voidReason },
  };
}

/** A state screen that shows only its status: every status but issued and void. */
export function plainScreen(status: Exclude<LanePairingStatus, 'issued' | 'void'>): StateScreen {
  return { kind: 'state', status, code: null, codeExpiresAt: null, voidReason: null };
}

export function issuedScreen(code: PairingCode, codeExpiresAt: EpochMs): StateScreen {
  return { kind: 'state', status: 'issued', code, codeExpiresAt, voidReason: null };
}

export function voidScreen(voidReason: PairingVoidReason): StateScreen {
  return { kind: 'state', status: 'void', code: null, codeExpiresAt: null, voidReason };
}

/*
 * Random sources and clocks
 */

export interface CountingRandom extends RandomSource {
  /** How many values have been drawn so far. */
  draws(): number;
}

export function countingRandom(inner: RandomSource): CountingRandom {
  let draws = 0;
  return {
    draws: () => draws,
    nextUint32: () => {
      draws += 1;
      return inner.nextUint32();
    },
    nextInt: (maxExclusive) => {
      draws += 1;
      return inner.nextInt(maxExclusive);
    },
  };
}

/** A random source that returns `values` in turn and then repeats the last one forever. */
export function scriptedRandom(values: readonly number[]): RandomSource {
  let index = 0;
  const next = (): number => {
    const value = values[Math.min(index, values.length - 1)] ?? 0;
    index += 1;
    return value;
  };
  return { nextUint32: next, nextInt: (maxExclusive) => next() % maxExclusive };
}

/** A clock that moves only when a test sets it, apart from any scheduler. */
export interface ManualClock extends Clock {
  set(ms: number): void;
}

export function createManualClock(startMs: number): ManualClock {
  let now = startMs;
  return {
    now: () => now,
    set(ms) {
      now = ms;
    },
  };
}

/*
 * The recording bus
 */

export type BusCall =
  | { readonly method: 'publish'; readonly draft: EventDraft; readonly event: Event }
  | {
      readonly method: 'card';
      readonly lane: LaneLabel;
      readonly delivery: 'new' | 'update';
      readonly card: RequestCard;
    }
  | {
      readonly method: 'pairingScreen';
      readonly lane: LaneLabel;
      readonly generation: Generation;
      readonly screen: PairingScreen;
    }
  | {
      readonly method: 'sessionWarning';
      readonly lane: LaneLabel;
      readonly expiresAt: EpochMs | null;
    }
  | {
      readonly method: 'announce';
      readonly to: AnnouncementTarget;
      readonly announcement: Announcement;
    }
  | { readonly method: 'link'; readonly callHandle: CallHandle; readonly link: CallLink | null }
  | { readonly method: 'closeLane'; readonly lane: LaneLabel }
  | { readonly method: 'subscribeLane'; readonly lane: LaneLabel }
  | { readonly method: 'subscribeBasket'; readonly scope: BasketScope }
  | { readonly method: 'subscribeCall'; readonly callHandle: CallHandle };

export interface RecordingBus extends EventBus {
  /** Every call, in the order it was made. */
  readonly calls: readonly BusCall[];
  /** How many calls there have been, for `since`. */
  mark(): number;
  /** The calls made after `mark`. */
  since(mark: number): readonly BusCall[];
  /** Runs `listener` as each call is delivered, after it is recorded; null stops watching. */
  watch(listener: ((call: BusCall) => void) | null): void;
}

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';

/** A whole number from 1 written in letters (a, b, ... z, aa, ab, ...), so it holds no digit. */
function lettersFor(sequence: number): string {
  let rest = sequence;
  let letters = '';
  while (rest > 0) {
    rest -= 1;
    letters = LETTERS.charAt(rest % 26) + letters;
    rest = Math.floor(rest / 26);
  }
  return letters;
}

/**
 * The message the register socket sends for a pairing screen, parsed with the register protocol:
 * `PairingState` for a state screen, `PairingOffer` for an offer. Throws for a screen the register
 * would refuse.
 */
export function registerMessageOf(generation: Generation, screen: PairingScreen): unknown {
  if (screen.kind === 'offer') {
    return ServerPairingOfferSchema.parse({
      type: 'PairingOffer',
      generation,
      offerId: screen.offerId,
      expiresAt: screen.expiresAt,
    });
  }
  return ServerPairingStateSchema.parse({
    type: 'PairingState',
    generation,
    status: screen.status,
    code: screen.code,
    codeExpiresAt: screen.codeExpiresAt,
    voidReason: screen.voidReason,
  });
}

export function createRecordingBus(clock: Clock): RecordingBus {
  const calls: BusCall[] = [];
  const sequences = new Map<string, number>();
  let published = 0;
  let listener: ((call: BusCall) => void) | null = null;
  const record = (call: BusCall): void => {
    calls.push(call);
    listener?.(call);
  };
  return {
    calls,
    mark: () => calls.length,
    since: (mark) => calls.slice(mark),
    watch(next) {
      listener = next;
    },
    publish(draft) {
      // Each generation's log is numbered on its own. Sequence 0 is the store's basketStarted,
      // which pairing never publishes, so pairing's events here start at 1.
      const scope = `${draft.basketId}|${String(draft.generation)}`;
      const sequence = (sequences.get(scope) ?? 0) + 1;
      sequences.set(scope, sequence);
      published += 1;
      const event = EventSchema.parse({
        ...draft,
        eventId: `evt-${lettersFor(published)}`,
        sequence,
        emittedAt: clock.now(),
      });
      record({ method: 'publish', draft, event });
      return event;
    },
    card(lane, delivery, card) {
      record({ method: 'card', lane, delivery, card });
    },
    pairingScreen(lane, generation, screen) {
      registerMessageOf(generation, screen);
      record({ method: 'pairingScreen', lane, generation, screen });
    },
    sessionWarning(lane, expiresAt) {
      record({ method: 'sessionWarning', lane, expiresAt });
    },
    announce(to, announcement) {
      record({ method: 'announce', to, announcement });
    },
    link(handle, link) {
      record({ method: 'link', callHandle: handle, link });
    },
    closeLane(lane) {
      record({ method: 'closeLane', lane });
    },
    subscribeLane(lane) {
      record({ method: 'subscribeLane', lane });
      return () => undefined;
    },
    subscribeBasket(scope) {
      record({ method: 'subscribeBasket', scope });
      return () => undefined;
    },
    subscribeCall(handle) {
      record({ method: 'subscribeCall', callHandle: handle });
      return () => undefined;
    },
  };
}

/*
 * Reading what was delivered
 */

/** A bus call as `busCallsOf` writes it: a published event by its draft, before numbering. */
export function comparable(call: BusCall): unknown {
  return call.method === 'publish' ? { method: 'publish', draft: call.draft } : call;
}

/** The bus calls a step's effects should make, in list order; timers go to the scheduler. */
export function busCallsOf(effects: readonly Effect[]): unknown[] {
  return effects.flatMap((effect): unknown[] => {
    switch (effect.type) {
      case 'publish':
        return [{ method: 'publish', draft: effect.event }];
      case 'pairingScreen':
        return [
          {
            method: 'pairingScreen',
            lane: effect.lane,
            generation: effect.generation,
            screen: effect.screen,
          },
        ];
      case 'announce':
        return [{ method: 'announce', to: effect.to, announcement: effect.announcement }];
      case 'link':
        return [{ method: 'link', callHandle: effect.callHandle, link: effect.link }];
      default:
        return [];
    }
  });
}

/** Every string inside a value, at any depth. Numbers are left out: they are times and counters. */
export function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  if (value instanceof Map) return [...value.entries()].flatMap(stringsIn);
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(stringsIn);
  return [];
}

/** The state screens delivered for a lane, oldest first. */
export function stateScreensOf(
  calls: readonly BusCall[],
  lane: LaneLabel,
): Extract<PairingScreen, { readonly kind: 'state' }>[] {
  return calls.flatMap((call) =>
    call.method === 'pairingScreen' && call.lane === lane && call.screen.kind === 'state'
      ? [call.screen]
      : [],
  );
}

/** The announcements delivered to one call, oldest first. */
export function announcementsTo(calls: readonly BusCall[], handle: CallHandle): Announcement[] {
  return calls.flatMap((call) =>
    call.method === 'announce' && call.to.kind === 'call' && call.to.callHandle === handle
      ? [call.announcement]
      : [],
  );
}

/*
 * The rig
 */

export function expectOk(result: PairingStepResult, what: string): void {
  if (!result.ok)
    throw new Error(`Expected ${what} to be applied; it was refused: ${result.error}.`);
}

export interface RigOptions {
  /** The source behind the service's counting random source. A seeded source by default. */
  readonly random?: RandomSource;
  /** Configuration as environment text, for example `{ PAIR_ACCEPT_MS: '12000' }`. */
  readonly env?: Readonly<Record<string, string>>;
  readonly sessionSecret?: string;
  /** The service's clock. The fake scheduler by default. */
  readonly clock?: Clock;
}

export class PairingRig {
  readonly config: AppConfig;
  readonly scheduler: FakeScheduler;
  readonly clock: Clock;
  readonly bus: RecordingBus;
  readonly capture: LineCapture;
  readonly random: CountingRandom;
  readonly pairing: PairingService;
  readonly #scopes = new Map<LaneLabel, BasketScope>();
  readonly #lanesByBasket = new Map<BasketId, LaneLabel>();

  constructor(options: RigOptions = {}) {
    const secret = options.sessionSecret ?? SESSION_SECRET;
    const loaded = loadConfig(options.env ?? {}, { generateSessionSecret: () => secret });
    if (!loaded.ok) throw new Error('Expected a valid configuration.');
    this.config = loaded.config;
    this.scheduler = createFakeScheduler(START_MS);
    this.clock = options.clock ?? this.scheduler;
    this.bus = createRecordingBus(this.clock);
    this.capture = createLineCapture();
    this.random = countingRandom(options.random ?? createSeededRandom(1));
    this.pairing = createPairingService({
      config: this.config,
      logger: createLogger({ destination: this.capture.destination }),
      clock: this.clock,
      scheduler: this.scheduler,
      random: this.random,
      bus: this.bus,
    });
  }

  /**
   * Opens a lane at its first generation, as the register does after the store opens it. The rig
   * learns the generation first, so a watcher can name the lane of its first event.
   */
  open(lane: LaneLabel, scope: BasketScope): void {
    this.#remember(lane, scope);
    expectOk(this.pairing.laneOpened(lane, scope), 'laneOpened');
  }

  /** Reset: the lane moves to the generation `scope` names. The old generation stays known. */
  reset(lane: LaneLabel, scope: BasketScope): void {
    this.#remember(lane, scope);
    expectOk(this.pairing.laneReset(lane, scope), 'laneReset');
  }

  /** The generation the rig last opened or reset the lane at. */
  scope(lane: LaneLabel): BasketScope {
    const scope = this.#scopes.get(lane);
    if (scope === undefined) throw new Error(`The rig has not opened ${lane}.`);
    return scope;
  }

  /** The lane whose generation a basket ID names. */
  laneOfBasket(basketId: BasketId): LaneLabel | undefined {
    return this.#lanesByBasket.get(basketId);
  }

  /** Issues a code on the lane's current generation and returns it as the register shows it. */
  issue(lane: LaneLabel): PairingCode {
    const scope = this.scope(lane);
    expectOk(this.pairing.issueCode(lane, scope.generation, clearCheck(scope)), 'issueCode');
    return this.code(lane);
  }

  /** The code the lane's register shows now. */
  code(lane: LaneLabel): PairingCode {
    const code = this.pairing.laneView(lane)?.state.code ?? null;
    if (code === null) throw new Error(`${lane} shows no code.`);
    return code;
  }

  /** The call enters the lane's issued code and reserves it. */
  reserve(lane: LaneLabel, handle: CallHandle, caller: CallerKey | null = null): void {
    expectOk(this.pairing.enterCode(handle, this.code(lane), caller), 'enterCode');
  }

  /** The shopper presses 1; returns the offer the lane's cashier is shown. */
  confirm(handle: CallHandle, lane: LaneLabel): PairingOfferId {
    expectOk(this.pairing.shopperConfirm(handle), 'shopperConfirm');
    const offer = this.pairing.laneView(lane)?.offer ?? null;
    if (offer === null) throw new Error(`${lane} shows no offer.`);
    return offer.offerId;
  }

  /** Issues a code and links the call to the lane through both confirmations. */
  link(lane: LaneLabel, handle: CallHandle, caller: CallerKey | null = null): void {
    this.issue(lane);
    this.reserve(lane, handle, caller);
    const offerId = this.confirm(handle, lane);
    expectOk(
      this.pairing.cashierAccept(lane, this.scope(lane).generation, offerId),
      'cashierAccept',
    );
  }

  #remember(lane: LaneLabel, scope: BasketScope): void {
    this.#scopes.set(lane, scope);
    this.#lanesByBasket.set(scope.basketId, lane);
  }
}

/** Everything a test can read of the service: both lanes, the four calls and their links. */
function observe(rig: PairingRig): unknown {
  const calls = [CALL_1, CALL_2, CALL_3, CALL_4];
  return {
    lanes: [LANE_A, LANE_B].map((lane) => rig.pairing.laneView(lane)),
    calls: calls.map((handle) => rig.pairing.callPairing(handle)),
    links: calls.map((handle) => rig.pairing.linkOf(handle)),
  };
}

/**
 * Runs a step that must be refused with `expected` and change nothing: no bus call, no timer
 * started or stopped, no random value drawn, and the same views, call records and links.
 */
export function expectUnchanged(
  rig: PairingRig,
  act: () => PairingStepResult,
  expected: PairingStepResult,
): void {
  const before = observe(rig);
  const mark = rig.bus.mark();
  const draws = rig.random.draws();
  const pending = rig.scheduler.pendingCount();
  expect(act()).toEqual(expected);
  expect(rig.bus.since(mark)).toEqual([]);
  expect(rig.random.draws()).toBe(draws);
  expect(rig.scheduler.pendingCount()).toBe(pending);
  expect(observe(rig)).toEqual(before);
}

/**
 * Checks, as each message is delivered, that the service already shows the state the message
 * describes: a listener reading the service then sees the stored book. Returns the problems found,
 * filled in as messages arrive.
 */
export function watchDelivery(rig: PairingRig): readonly string[] {
  const problems: string[] = [];
  const { pairing } = rig;
  const show = (value: unknown): string => JSON.stringify(value);
  rig.bus.watch((call) => {
    switch (call.method) {
      case 'pairingScreen': {
        const view = pairing.laneView(call.lane);
        // A closed lane's last screen, or an old generation's at Reset: no current view shows it.
        if (view === null || view.generation !== call.generation) return;
        const shown = call.screen.kind === 'state' ? view.state : view.offer;
        if (!isDeepStrictEqual(shown, call.screen)) {
          problems.push(
            `screen ${show(call.screen)} delivered while the view showed ${show(shown)}`,
          );
        }
        return;
      }
      case 'publish': {
        if (call.event.kind !== 'pairingChanged') return;
        const lane = rig.laneOfBasket(call.event.basketId);
        const view = lane === undefined ? null : pairing.laneView(lane);
        if (view === null || view.generation !== call.event.generation) return;
        const { status, voidReason } = call.event.payload;
        if (view.state.status !== status || view.state.voidReason !== voidReason) {
          problems.push(
            `event ${show(call.event.payload)} delivered while the view showed ${show(view.state)}`,
          );
        }
        return;
      }
      case 'link': {
        const link = pairing.linkOf(call.callHandle);
        if (!isDeepStrictEqual(link, call.link)) {
          problems.push(`link ${show(call.link)} delivered while linkOf gave ${show(link)}`);
        }
        return;
      }
      case 'announce': {
        if (call.to.kind !== 'call') return;
        const handle = call.to.callHandle;
        const kind = call.announcement.kind;
        const linked = pairing.linkOf(handle) !== null;
        if (kind === 'pairingLinked' && !linked)
          problems.push(`${kind} delivered to an unlinked call`);
        if (kind === 'laneEnded' && linked)
          problems.push(`${kind} delivered to a call still linked`);
        if (kind === 'pairingNotCompleted' && pairing.callPairing(handle).state !== 'unpaired') {
          problems.push(`${kind} delivered to a call that still holds a lane`);
        }
        return;
      }
      default:
        return;
    }
  });
  return problems;
}
