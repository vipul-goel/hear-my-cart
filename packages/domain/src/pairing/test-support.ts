/**
 * Test support for the pairing tests; production code never imports this file.
 *
 * `PairingRig` drives a pairing book through the reducer. Times come from a fake scheduler; the
 * rig applies every `startTimer` and `cancelTimer` effect to it, keyed by `timerKey`, and feeds
 * each firing back as a `deadline` action at the scheduler's time. After every step it checks the
 * rules that hold for all steps, and throws when one is broken, so every test also checks them:
 * the book's own consistency, what a refusal may change, that each changed lane record publishes
 * its new status with its screen (End's closed flag alone publishes nothing), that every screen is
 * a pairing message the register accepts, that a code appears only on its own lane's screen while
 * issued, that no code is issued without the cashier asking, that only the cashier's accept links
 * a call, that only End's `basketClosed` marks a generation closed and a closed generation stays
 * idle, and that pairing tells a call its link ended only when the lane's session ends (End and
 * Reset are told by the lane's own step).
 *
 * `Wiring` joins lanes, their request books and one pairing book as the server does, and
 * `CallRouter` delivers what they say to the calls linked at that moment.
 */
import {
  CallHandleSchema,
  EventIdSchema,
  LaneLabelSchema,
  PairingChangedEventSchema,
  ServerPairingOfferSchema,
  ServerPairingStateSchema,
  type CallHandle,
  type LaneLabel,
  type LanePairingStatus,
  type PairingChangedPayload,
  type Basket,
  type PairingCode,
  type PairingOfferId,
  type RequestId,
} from '@hear-my-cart/contracts';
import {
  timerKey,
  type AnnounceEffect,
  type Announcement,
  type AnnouncementTarget,
  type Applied,
  type BasketScope,
  type CallLink,
  type Effect,
  type PairingScreenEffect,
  type Rejected,
  type Step,
} from '../effects.js';
import { LaneRig, effectsOf as laneEffectsOf, type LaneStep } from '../lane/test-support.js';
import type { CodeIssueCheck } from '../requests/api.js';
import { checkCodeIssue, type RequestEntry } from '../requests/index.js';
import {
  Driver,
  SUBJECTS,
  approvalOf,
  decisionOn,
  draftFor,
  receiptOf,
  submitDraft,
} from '../requests/test-support.js';
import {
  createIdSource,
  createSeededRandom,
  type IdSource,
  type RandomSource,
  type TimerHandle,
} from '../kernel/index.js';
import { FakeScheduler } from '../testing/fake-scheduler.js';
import {
  MAX_PAIRING_ATTEMPTS,
  callPairingOf,
  createPairingBook,
  reducePairing,
  type CallPairing,
  type LanePairing,
  type PairingAction,
  type PairingBook,
  type PairingConfig,
  type PairingRefusal,
} from './index.js';

export type PairingStep = Step<PairingBook, PairingRefusal>;

/** A request book's check with no approved request open, as `checkCodeIssue` gives for `scope`. */
export function clearCheck(scope: BasketScope): CodeIssueCheck {
  return { basketId: scope.basketId, generation: scope.generation, settlingRequest: null };
}

/** A request book's check while its open request, `request`, is APPROVED_PENDING or UNCERTAIN. */
export function heldCheck(scope: BasketScope, request: RequestId): CodeIssueCheck {
  return { basketId: scope.basketId, generation: scope.generation, settlingRequest: request };
}

/** The acceptance window the server uses unless configured otherwise. */
export const DEFAULT_ACCEPTANCE_WINDOW_MS = 30_000;

export function laneLabel(text: string): LaneLabel {
  return LaneLabelSchema.parse(text);
}

export function callHandle(text: string): CallHandle {
  return CallHandleSchema.parse(text);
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

/**
 * The message the server sends the lane's register for a pairing screen effect: `PairingState` for
 * a state screen, `PairingOffer` for an offer screen.
 */
export function registerMessageOf(effect: PairingScreenEffect): Readonly<Record<string, unknown>> {
  const { generation, screen } = effect;
  if (screen.kind === 'offer') {
    return {
      type: 'PairingOffer',
      generation,
      offerId: screen.offerId,
      expiresAt: screen.expiresAt,
    };
  }
  return {
    type: 'PairingState',
    generation,
    status: screen.status,
    code: screen.code,
    codeExpiresAt: screen.codeExpiresAt,
    voidReason: screen.voidReason,
  };
}

/** Why the register's schema refuses a screen effect's message, or null when it accepts it. */
function registerRefusalOf(effect: PairingScreenEffect): string | null {
  const message = registerMessageOf(effect);
  const result =
    effect.screen.kind === 'offer'
      ? ServerPairingOfferSchema.safeParse(message)
      : ServerPairingStateSchema.safeParse(message);
  return result.success ? null : result.error.issues.map((issue) => issue.message).join('; ');
}

export function effectsOf(step: PairingStep): readonly Effect[] {
  return step.outcome === 'ignored' ? [] : step.effects;
}

export function expectApplied(step: PairingStep): asserts step is Applied<PairingBook> {
  if (step.outcome !== 'applied') {
    const why = step.outcome === 'rejected' ? `rejected (${step.reason})` : 'ignored';
    throw new Error(`Expected the step to be applied; it was ${why}.`);
  }
}

export function expectRejected(
  step: PairingStep,
  reason: PairingRefusal,
): asserts step is Rejected<PairingBook, PairingRefusal> {
  if (step.outcome !== 'rejected' || step.reason !== reason) {
    const was = step.outcome === 'rejected' ? `rejected (${step.reason})` : step.outcome;
    throw new Error(`Expected the step to be rejected (${reason}); it was ${was}.`);
  }
}

/** One reducer call as the rig made it. */
export interface RecordedStep {
  readonly at: number;
  readonly action: PairingAction;
  readonly before: PairingBook;
  readonly step: PairingStep;
}

/** A code as issued, with what names it. */
export interface IssuedCode {
  readonly code: PairingCode;
  readonly offerId: PairingOfferId;
  readonly generation: number;
}

export interface RigOptions {
  /** Seeds the code source and, through a different seed, the identifier source. 1 by default. */
  readonly seed?: number;
  /** Replaces the seeded code source. */
  readonly random?: RandomSource;
  /** The scheduler's start time. 0 by default. */
  readonly startMs?: number;
  readonly acceptanceWindowMs?: number;
}

export class PairingRig {
  book: PairingBook = createPairingBook();
  readonly scheduler: FakeScheduler;
  readonly config: PairingConfig;
  readonly ids: IdSource;
  readonly random: RandomSource;
  readonly steps: RecordedStep[] = [];
  /** Every code that has been open in the book. */
  readonly codesSeen = new Set<PairingCode>();
  readonly #timers = new Map<string, TimerHandle>();

  constructor(options: RigOptions = {}) {
    const seed = options.seed ?? 1;
    this.scheduler = new FakeScheduler(options.startMs ?? 0);
    this.config = {
      acceptanceWindowMs: options.acceptanceWindowMs ?? DEFAULT_ACCEPTANCE_WINDOW_MS,
    };
    this.random = options.random ?? createSeededRandom(seed);
    this.ids = createIdSource(createSeededRandom((seed + 0x9e3779b9) >>> 0));
  }

  now(): number {
    return this.scheduler.now();
  }

  /**
   * Reduces one action at `at`, the scheduler's time unless given, checks the step and applies its
   * timer effects. A time later than the scheduler's stands for a deadline not yet delivered.
   */
  dispatch(action: PairingAction, at: number = this.scheduler.now()): PairingStep {
    const before = this.book;
    const step = reducePairing(before, action, this.config, {
      now: at,
      ids: this.ids,
      random: this.random,
    });
    const record: RecordedStep = { at, action, before, step };
    this.steps.push(record);
    this.book = step.state;
    noteCodes(this.codesSeen, before);
    noteCodes(this.codesSeen, step.state);
    checkStep(record, this.codesSeen);
    this.#applyTimers(effectsOf(step));
    return step;
  }

  advanceBy(ms: number): void {
    this.scheduler.advanceBy(ms);
  }

  advanceTo(ms: number): void {
    this.scheduler.advanceTo(ms);
  }

  /** The keys of the timers started and neither fired nor cancelled, sorted. */
  runningTimers(): string[] {
    return [...this.#timers.keys()].sort();
  }

  /** The steps recorded from `index` on. */
  stepsFrom(index: number): RecordedStep[] {
    return this.steps.slice(index);
  }

  /** The effects of the steps recorded from `index` on, in order. */
  effectsFrom(index: number): Effect[] {
    return this.stepsFrom(index).flatMap((record) => [...effectsOf(record.step)]);
  }

  lane(label: LaneLabel): LanePairing {
    const lane = this.book.lanes.get(label);
    if (lane === undefined) throw new Error(`The book has no lane ${label}.`);
    return lane;
  }

  call(handle: CallHandle): CallPairing {
    return callPairingOf(this.book, handle);
  }

  /** Opens a lane at generation 1 with a new basket ID. */
  open(label: LaneLabel): LanePairing {
    expectApplied(
      this.dispatch({
        type: 'laneOpened',
        lane: label,
        basketId: this.ids.basketId(),
        generation: 1,
      }),
    );
    return this.lane(label);
  }

  /** Resets a lane to its next generation with a new basket ID. */
  reset(label: LaneLabel): PairingStep {
    return this.dispatch({
      type: 'laneReset',
      lane: label,
      basketId: this.ids.basketId(),
      generation: this.lane(label).generation + 1,
    });
  }

  close(label: LaneLabel): PairingStep {
    return this.dispatch({ type: 'laneClosed', lane: label });
  }

  /** End closed the lane's current basket generation: `basketClosed` naming it. */
  closeBasket(label: LaneLabel, at?: number): PairingStep {
    const { basketId, generation } = this.lane(label);
    return this.dispatch({ type: 'basketClosed', lane: label, basketId, generation }, at);
  }

  /**
   * Issues a code on the lane's current generation; the step must be applied. The request book's
   * check is a clear one for the lane's current basket generation unless another is given.
   */
  issue(label: LaneLabel, requests: CodeIssueCheck = clearCheck(this.lane(label))): IssuedCode {
    const { generation } = this.lane(label);
    expectApplied(this.dispatch({ type: 'issueCode', lane: label, generation, requests }));
    const lane = this.lane(label);
    if (lane.code === null || lane.offerId === null) throw new Error('No code was issued.');
    return { code: lane.code, offerId: lane.offerId, generation: lane.generation };
  }

  enter(handle: CallHandle, code: string, at?: number): PairingStep {
    return this.dispatch({ type: 'enterCode', callHandle: handle, code }, at);
  }

  confirm(handle: CallHandle, at?: number): PairingStep {
    return this.dispatch({ type: 'shopperConfirm', callHandle: handle }, at);
  }

  shopperReject(handle: CallHandle, at?: number): PairingStep {
    return this.dispatch({ type: 'shopperReject', callHandle: handle }, at);
  }

  /** The cashier accepts the lane's current offer, or the offer given. */
  accept(label: LaneLabel, offer?: Partial<IssuedCode>, at?: number): PairingStep {
    return this.dispatch({ type: 'cashierAccept', ...this.#offer(label, offer) }, at);
  }

  /** The cashier rejects the lane's current offer, or the offer given. */
  cashierReject(label: LaneLabel, offer?: Partial<IssuedCode>, at?: number): PairingStep {
    return this.dispatch({ type: 'cashierReject', ...this.#offer(label, offer) }, at);
  }

  hangUp(handle: CallHandle, at?: number): PairingStep {
    return this.dispatch({ type: 'callEnded', callHandle: handle }, at);
  }

  /** Issues a code on a lane already open and reserves it for the call. */
  reserve(label: LaneLabel, handle: CallHandle): IssuedCode {
    const issued = this.issue(label);
    expectApplied(this.enter(handle, issued.code));
    return issued;
  }

  /** Issues, reserves and confirms: the lane waits for the cashier. */
  pending(label: LaneLabel, handle: CallHandle): IssuedCode {
    const issued = this.reserve(label, handle);
    expectApplied(this.confirm(handle));
    return issued;
  }

  /** Issues, reserves, confirms and accepts: the call is linked to the lane. */
  link(label: LaneLabel, handle: CallHandle): IssuedCode {
    const issued = this.pending(label, handle);
    expectApplied(this.accept(label));
    return issued;
  }

  #offer(
    label: LaneLabel,
    offer: Partial<IssuedCode> = {},
  ): { lane: LaneLabel; generation: number; offerId: PairingOfferId } {
    const lane = this.book.lanes.get(label);
    const offerId = offer.offerId ?? lane?.offerId ?? null;
    const generation = offer.generation ?? lane?.generation;
    if (offerId === null || generation === undefined) {
      throw new Error(`Lane ${label} has no offer to name; give one.`);
    }
    return { lane: label, generation, offerId };
  }

  #applyTimers(effects: readonly Effect[]): void {
    for (const effect of effects) {
      if (effect.type === 'startTimer') {
        const { timer } = effect;
        if (timer.kind !== 'pairing') throw new Error(`Pairing started a ${timer.kind} timer.`);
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

/*
 * The checks made after every step.
 */

function noteCodes(codes: Set<PairingCode>, book: PairingBook): void {
  for (const lane of book.lanes.values()) {
    if (lane.code !== null) codes.add(lane.code);
  }
}

function fail(record: RecordedStep, message: string): never {
  throw new Error(`${record.action.type} at ${String(record.at)}: ${message}`);
}

type LiveField = 'code' | 'codeExpiresAt' | 'offerId' | 'offerExpiresAt' | 'call' | 'voidReason';

/** Which fields of a lane record hold a value in each status. */
const LIVE_FIELDS: Record<LanePairingStatus, readonly LiveField[]> = {
  idle: [],
  issued: ['code', 'codeExpiresAt', 'offerId'],
  reserved: ['code', 'codeExpiresAt', 'offerId', 'call'],
  confirmed: ['code', 'offerId', 'offerExpiresAt', 'call'],
  linked: ['call'],
  void: ['voidReason'],
};

const ALL_LIVE_FIELDS: readonly LiveField[] = [
  'code',
  'codeExpiresAt',
  'offerId',
  'offerExpiresAt',
  'call',
  'voidReason',
];

function checkBook(record: RecordedStep, book: PairingBook): void {
  const open = new Set<string>();
  for (const [label, lane] of book.lanes) {
    if (lane.lane !== label) fail(record, `lane ${label} is stored under another label`);
    for (const field of ALL_LIVE_FIELDS) {
      const expected = LIVE_FIELDS[lane.status].includes(field);
      if ((lane[field] !== null) !== expected) {
        fail(record, `lane ${label} is ${lane.status} but its ${field} is ${String(lane[field])}`);
      }
    }
    if (typeof lane.basketClosed !== 'boolean') fail(record, `lane ${label} has no closed flag`);
    if (lane.basketClosed && lane.status !== 'idle') {
      fail(record, `lane ${label} is marked closed but is ${lane.status}`);
    }
    if (lane.code !== null) {
      if (!/^[0-9]{6}$/.test(lane.code)) fail(record, `lane ${label} has a code not of six digits`);
      if (open.has(lane.code)) fail(record, 'two open codes are equal');
      open.add(lane.code);
    }
    if (lane.call !== null) {
      const call = book.calls.get(lane.call);
      if (call?.state !== lane.status || call.lane !== label) {
        fail(record, `lane ${label} and the call holding it disagree`);
      }
    }
  }
  for (const [handle, call] of book.calls) {
    if (call.callHandle !== handle) fail(record, `call ${handle} is stored under another handle`);
    if (
      !Number.isInteger(call.failedAttempts) ||
      call.failedAttempts < 0 ||
      call.failedAttempts > MAX_PAIRING_ATTEMPTS
    ) {
      fail(record, `call ${handle} has ${String(call.failedAttempts)} failed attempts`);
    }
    if (call.state === 'unpaired') {
      if (call.lane !== null) fail(record, `unpaired call ${handle} names a lane`);
      continue;
    }
    const lane = call.lane === null ? undefined : book.lanes.get(call.lane);
    if (lane?.call !== handle || lane.status !== call.state) {
      fail(record, `call ${handle} and the lane it holds disagree`);
    }
  }
}

function sameEntries<K, V>(a: ReadonlyMap<K, V>, b: ReadonlyMap<K, V>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
}

/** A refusal changes nothing, except a failed entry (one more attempt) and a void it carries. */
function checkRefusal(record: RecordedStep, effects: readonly Effect[]): void {
  const { before, action, step } = record;
  if (step.outcome !== 'rejected') return;
  const after = step.state;
  if (step.reason === 'codeNotAccepted') {
    if (action.type !== 'enterCode') fail(record, 'codeNotAccepted answered something else');
    if (effects.length > 0) fail(record, 'a failed entry has effects');
    if (!sameEntries(before.lanes, after.lanes)) fail(record, 'a failed entry changed a lane');
    for (const [handle, call] of before.calls) {
      if (handle !== action.callHandle && after.calls.get(handle) !== call) {
        fail(record, 'a failed entry changed another call');
      }
    }
    const was = callPairingOf(before, action.callHandle);
    const now = after.calls.get(action.callHandle);
    if (
      now?.state !== 'unpaired' ||
      now.lane !== null ||
      now.failedAttempts !== was.failedAttempts + 1 ||
      after.calls.size !== before.calls.size + (before.calls.has(action.callHandle) ? 0 : 1)
    ) {
      fail(record, 'a failed entry did not record exactly one attempt');
    }
    return;
  }
  if (effects.length === 0) {
    if (after !== before) fail(record, `a refusal (${step.reason}) changed the book`);
    return;
  }
  const voidedPastLimit = effects.some(
    (effect) =>
      effect.type === 'publish' &&
      effect.event.kind === 'pairingChanged' &&
      (effect.event.payload.voidReason === 'expired' ||
        effect.event.payload.voidReason === 'notAccepted'),
  );
  if ((step.reason !== 'notReserved' && step.reason !== 'staleOffer') || !voidedPastLimit) {
    fail(record, `a refusal (${step.reason}) carried effects other than a void past a limit`);
  }
}

const CHECK_EVENT_ID = EventIdSchema.parse('evt-pairingcheck');

/** The payload of the last `pairingChanged` published on a basket generation in `effects`. */
function lastPublished(
  effects: readonly Effect[],
  scope: { readonly basketId: string; readonly generation: number },
): PairingChangedPayload | undefined {
  let last: PairingChangedPayload | undefined;
  for (const effect of effects) {
    if (
      effect.type === 'publish' &&
      effect.event.kind === 'pairingChanged' &&
      effect.event.basketId === scope.basketId &&
      effect.event.generation === scope.generation
    ) {
      last = effect.event.payload;
    }
  }
  return last;
}

/** True when `after` is `before` with End's closed flag newly set and no other field changed. */
function onlyClosedFlagSet(before: LanePairing, after: LanePairing): boolean {
  if (before.basketClosed || !after.basketClosed) return false;
  const fields = new Set([...Object.keys(before), ...Object.keys(after)]);
  fields.delete('basketClosed');
  return [...fields].every((field) => {
    const was: unknown = Reflect.get(before, field);
    const is: unknown = Reflect.get(after, field);
    return Object.is(was, is);
  });
}

/**
 * A changed lane record publishes its new status on its generation, and every publish is followed
 * by its state screen. The one exception is a record whose only change is End's closed flag, newly
 * set: its status did not change, so it publishes nothing.
 */
function checkPublishing(record: RecordedStep, effects: readonly Effect[]): void {
  const { before, step } = record;
  const after = step.state;
  const scopes = new Map<string, LaneLabel>();
  for (const book of [before, after]) {
    for (const lane of book.lanes.values()) {
      scopes.set(`${lane.basketId}|${String(lane.generation)}`, lane.lane);
    }
  }
  effects.forEach((effect, index) => {
    if (effect.type !== 'publish') return;
    const { event } = effect;
    if (event.kind !== 'pairingChanged') fail(record, `pairing published ${event.kind}`);
    const numbered = {
      ...event,
      eventId: CHECK_EVENT_ID,
      sequence: index + 1,
      emittedAt: record.at,
    };
    if (!PairingChangedEventSchema.safeParse(numbered).success) {
      fail(record, 'a published event does not pass the event schema');
    }
    const label = scopes.get(`${event.basketId}|${String(event.generation)}`);
    if (label === undefined) fail(record, 'an event was published on a generation of no lane');
    const next = effects[index + 1];
    if (
      next?.type !== 'pairingScreen' ||
      next.lane !== label ||
      next.generation !== event.generation ||
      next.screen.kind !== 'state' ||
      next.screen.status !== event.payload.status ||
      next.screen.voidReason !== event.payload.voidReason
    ) {
      fail(record, 'a published change is not followed by its state screen');
    }
  });
  for (const [label, lane] of after.lanes) {
    const old = before.lanes.get(label);
    if (old === lane) continue;
    const last = lastPublished(effects, lane);
    if (old !== undefined && onlyClosedFlagSet(old, lane)) {
      if (last !== undefined) fail(record, `lane ${label} published a change it did not make`);
      continue;
    }
    if (last?.status !== lane.status || last.voidReason !== lane.voidReason) {
      fail(record, `lane ${label} changed without publishing its change`);
    }
  }
  for (const [label, old] of before.lanes) {
    const now = after.lanes.get(label);
    if (now?.generation === old.generation && now.basketId === old.basketId) continue;
    if (old.status === 'idle' || old.status === 'void') continue;
    if (lastPublished(effects, old)?.status !== 'void') {
      fail(record, `generation ${String(old.generation)} of lane ${label} ended without a void`);
    }
  }
}

/** A screen shows a code exactly while issued, and only its own lane's code. */
function checkScreens(record: RecordedStep, effects: readonly Effect[]): void {
  const after = record.step.state;
  for (const effect of effects) {
    if (effect.type !== 'pairingScreen') continue;
    const { screen } = effect;
    const lane = after.lanes.get(effect.lane);
    if (screen.kind === 'state') {
      if ((screen.code !== null) !== (screen.status === 'issued')) {
        fail(record, `a ${screen.status} screen shows a code`);
      }
      if ((screen.voidReason !== null) !== (screen.status === 'void')) {
        fail(record, `a ${screen.status} screen has the wrong void reason`);
      }
      if (
        screen.code !== null &&
        (lane?.generation !== effect.generation || lane.code !== screen.code)
      ) {
        fail(record, 'a screen shows a code that is not its own lane’s');
      }
    } else if (
      lane?.status !== 'confirmed' ||
      lane.generation !== effect.generation ||
      lane.offerId !== screen.offerId ||
      lane.offerExpiresAt !== screen.expiresAt
    ) {
      fail(record, 'an offer screen does not match its confirmed lane');
    }
  }
}

/** Every pairing screen becomes a `PairingState` or `PairingOffer` the register's schema accepts. */
function checkRegisterMessages(record: RecordedStep, effects: readonly Effect[]): void {
  for (const effect of effects) {
    if (effect.type !== 'pairingScreen') continue;
    const refusal = registerRefusalOf(effect);
    if (refusal !== null) {
      fail(
        record,
        `a ${effect.screen.kind} screen is not a message the register accepts: ${refusal}`,
      );
    }
  }
}

/** No code is in any effect other than a pairing screen, in a refusal, or in a call's record. */
function checkCodeConfined(
  record: RecordedStep,
  effects: readonly Effect[],
  codesSeen: ReadonlySet<PairingCode>,
): void {
  const { step } = record;
  const text = JSON.stringify({
    effects: effects.filter((effect) => effect.type !== 'pairingScreen'),
    refusal: step.outcome === 'rejected' ? step.reason : null,
    calls: [...step.state.calls.values()],
  });
  for (const code of codesSeen) {
    if (text.includes(code)) fail(record, 'a code appears outside its own lane’s screen');
  }
}

/**
 * A lane becomes issued only by the cashier's `issueCode` for that lane, and only with a clear
 * check from the request book of the lane's current basket generation.
 */
function checkNoAutomaticIssue(record: RecordedStep): void {
  const { before, action, step } = record;
  for (const [label, lane] of step.state.lanes) {
    if (lane.status !== 'issued') continue;
    const old = before.lanes.get(label);
    if (old?.status === 'issued' && old.offerId === lane.offerId) continue;
    if (action.type !== 'issueCode' || action.lane !== label) {
      fail(record, `lane ${label} got a code that its cashier did not ask for`);
    }
    const check: unknown = action.requests;
    if (typeof check !== 'object' || check === null) {
      fail(record, `lane ${label} got a code without its request book's check`);
    }
    const basketId: unknown = Reflect.get(check, 'basketId');
    const generation: unknown = Reflect.get(check, 'generation');
    const settling: unknown = Reflect.get(check, 'settlingRequest');
    if (basketId !== lane.basketId || generation !== lane.generation) {
      fail(record, `lane ${label} got a code on a check for another basket generation`);
    }
    if (settling !== null) {
      fail(record, `lane ${label} got a code while its request book holds a settling request`);
    }
  }
}

/** Only End's `basketClosed` marks a generation closed, and a closed generation never changes. */
function checkClosedGenerations(record: RecordedStep): void {
  const { before, action, step } = record;
  for (const [label, lane] of step.state.lanes) {
    const old = before.lanes.get(label);
    if (old?.generation !== lane.generation || old.basketId !== lane.basketId) {
      if (lane.basketClosed) fail(record, `a new generation of lane ${label} starts closed`);
      continue;
    }
    if (old.basketClosed && lane !== old) {
      fail(record, `lane ${label} changed after End closed its generation`);
    }
    if (
      !old.basketClosed &&
      lane.basketClosed &&
      (action.type !== 'basketClosed' || action.lane !== label)
    ) {
      fail(record, `lane ${label} was marked closed by ${action.type}`);
    }
  }
}

/** The actions that may end a call's link. */
const LINK_ENDERS: ReadonlySet<PairingAction['type']> = new Set([
  'callEnded',
  'laneReset',
  'basketClosed',
  'laneClosed',
]);

/**
 * Only the cashier's accept of a confirmed, unexpired offer links a call, and calls are told. A
 * call whose link ends is told by pairing only when the lane's session ends (`laneClosed`); End and
 * Reset are told by the lane's own step, so `basketClosed` and `laneReset` tell the call nothing.
 */
function checkLinksAndAnnouncements(record: RecordedStep, effects: readonly Effect[]): void {
  const { before, action, at, step } = record;
  const after = step.state;
  const linkedHere = new Set<CallHandle>();
  for (const effect of effects) {
    if (effect.type !== 'link') continue;
    const was = callPairingOf(before, effect.callHandle);
    if (effect.link === null) {
      if (was.state !== 'linked') fail(record, 'a link was removed from a call with no link');
      if (!LINK_ENDERS.has(action.type)) fail(record, `${action.type} removed a link`);
      const now = after.calls.get(effect.callHandle);
      if (now !== undefined && now.state !== 'unpaired')
        fail(record, 'an unlinked call kept a hold');
      continue;
    }
    const lane = before.lanes.get(effect.link.lane);
    const byAccept =
      action.type === 'cashierAccept' &&
      action.lane === effect.link.lane &&
      lane?.status === 'confirmed' &&
      lane.call === effect.callHandle &&
      lane.offerId === action.offerId &&
      lane.generation === action.generation &&
      lane.basketId === effect.link.basketId &&
      lane.generation === effect.link.generation &&
      lane.offerExpiresAt !== null &&
      at < lane.offerExpiresAt &&
      was.state === 'confirmed';
    if (!byAccept) fail(record, 'a call was linked other than by its accepted, confirmed offer');
    linkedHere.add(effect.callHandle);
  }
  for (const [handle, call] of after.calls) {
    if (call.state === 'linked' && callPairingOf(before, handle).state !== 'linked') {
      if (!linkedHere.has(handle)) fail(record, `call ${handle} became linked with no link effect`);
    }
    const old = before.calls.get(handle);
    if (old !== undefined && call.failedAttempts < old.failedAttempts) {
      fail(record, `call ${handle} got attempts back`);
    }
  }
  const told = new Map<CallHandle, string[]>();
  for (const effect of effects) {
    if (effect.type !== 'announce') continue;
    if (effect.to.kind !== 'call') fail(record, 'pairing announced to a basket');
    const handle = effect.to.callHandle;
    const was = callPairingOf(before, handle).state;
    const { announcement } = effect;
    const { kind } = announcement;
    const fits =
      (kind === 'pairingLinked' && linkedHere.has(handle)) ||
      (kind === 'pairingNotCompleted' && was === 'confirmed') ||
      (announcement.kind === 'laneEnded' &&
        announcement.reason === 'sessionEnded' &&
        action.type === 'laneClosed' &&
        was === 'linked');
    if (!fits) {
      fail(record, `call ${handle} was told ${kind} on ${action.type} when it was ${was}`);
    }
    told.set(handle, [...(told.get(handle) ?? []), kind]);
  }
  for (const [handle, call] of before.calls) {
    const now = after.calls.get(handle);
    if (now?.state !== 'unpaired') continue;
    if (call.state === 'confirmed' && !told.get(handle)?.includes('pairingNotCompleted')) {
      fail(record, `confirmed call ${handle} lost its pairing without being told`);
    }
    if (
      call.state === 'linked' &&
      action.type === 'laneClosed' &&
      !told.get(handle)?.includes('laneEnded')
    ) {
      fail(record, `linked call ${handle} lost its link to an ended session without being told`);
    }
  }
}

function checkStep(record: RecordedStep, codesSeen: ReadonlySet<PairingCode>): void {
  const { before, step } = record;
  checkBook(record, step.state);
  if (step.outcome === 'ignored') {
    if (step.state !== before) fail(record, 'an ignored step changed the book');
    return;
  }
  const { effects } = step;
  checkRefusal(record, effects);
  checkPublishing(record, effects);
  checkScreens(record, effects);
  checkRegisterMessages(record, effects);
  checkCodeConfined(record, effects, codesSeen);
  checkNoAutomaticIssue(record);
  checkClosedGenerations(record);
  checkLinksAndAnnouncements(record, effects);
}

/*
 * The lane, its request books and pairing joined as the server joins them, in the order
 * `effects.ts` gives, for tests that follow what reaches which call across End, Reset and a
 * hang-up. Request lines are the request module's test lines: only the routing is under test.
 */

/** The effects the server performs for a step: none for an ignored one. */
export function performed(step: Step<unknown, unknown>): readonly Effect[] {
  return step.outcome === 'ignored' ? [] : step.effects;
}

/** Delivers links and announcements as the server does, in the order it is given them. */
export class CallRouter {
  readonly #links = new Map<CallHandle, CallLink>();
  readonly #heard = new Map<CallHandle, Announcement[]>();
  /** Every announcement performed, heard or not, in order. */
  readonly announced: AnnounceEffect[] = [];
  /** The announcements to a basket that no call was linked to when they were performed. */
  readonly dropped: Announcement[] = [];

  perform(effects: readonly Effect[]): void {
    for (const effect of effects) {
      if (effect.type === 'link') {
        if (effect.link === null) this.#links.delete(effect.callHandle);
        else this.#links.set(effect.callHandle, effect.link);
      } else if (effect.type === 'announce') {
        this.announced.push(effect);
        const call = this.#callFor(effect.to);
        if (call === null) this.dropped.push(effect.announcement);
        else this.#heard.set(call, [...this.heard(call), effect.announcement]);
      }
    }
  }

  /** What a call has heard, oldest first. */
  heard(call: CallHandle): readonly Announcement[] {
    return this.#heard.get(call) ?? [];
  }

  linkOf(call: CallHandle): CallLink | null {
    return this.#links.get(call) ?? null;
  }

  #callFor(target: AnnouncementTarget): CallHandle | null {
    if (target.kind === 'call') return target.callHandle;
    const linked = [...this.#links].filter(
      ([, link]) => link.basketId === target.basketId && link.generation === target.generation,
    );
    if (linked.length > 1) throw new Error('Two calls are linked to one basket generation.');
    return linked[0]?.[0] ?? null;
  }
}

/** The statuses `Wiring.openRequest` can bring a request to. */
export type OpenStatus = 'QUEUED' | 'DELIVERED' | 'DISCUSS' | 'APPROVED_PENDING';

/** The shopper's request in these tests: one coffee instead of two. */
export const SHOPPER_REQUEST = SUBJECTS.setQuantity;

/** Stands in for the server around lanes, their request books and one pairing book. */
export class Wiring {
  readonly pairing = new PairingRig();
  readonly router = new CallRouter();
  readonly #lanes = new Map<LaneLabel, LaneRig>();
  readonly #books = new Map<LaneLabel, Driver>();
  #booksMade = 0;

  /** Starts a lane, gives its first generation a request book and opens it for pairing. */
  openLane(label: LaneLabel, seed: number): LaneRig {
    const rig = new LaneRig({ mode: 'staffed', lane: label }, { seed });
    this.#lanes.set(label, rig);
    this.router.perform(rig.started.effects);
    this.#newBook(label, rig.basket);
    expectApplied(
      this.pair((pairing) =>
        pairing.dispatch({
          type: 'laneOpened',
          lane: label,
          basketId: rig.basket.id,
          generation: rig.generation,
        }),
      ),
    );
    return rig;
  }

  lane(label: LaneLabel): LaneRig {
    const rig = this.#lanes.get(label);
    if (rig === undefined) throw new Error(`No lane ${label} was opened.`);
    return rig;
  }

  /** The request book of the lane's current basket generation. */
  requests(label: LaneLabel): Driver {
    const book = this.#books.get(label);
    if (book === undefined) throw new Error(`No lane ${label} was opened.`);
    return book;
  }

  /** Runs pairing actions and performs the effects of every step they took, in order. */
  pair<T>(run: (pairing: PairingRig) => T): T {
    const mark = this.pairing.steps.length;
    const result = run(this.pairing);
    this.router.perform(this.pairing.effectsFrom(mark));
    return result;
  }

  /** Issue code with the check of the lane's current request book; the step must be applied. */
  issue(label: LaneLabel): IssuedCode {
    const requests = checkCodeIssue(this.requests(label).book);
    return this.pair((pairing) => pairing.issue(label, requests));
  }

  /** Issue code naming `generation`, with the check of the lane's current request book. */
  issueOn(label: LaneLabel, generation: number): PairingStep {
    const requests = checkCodeIssue(this.requests(label).book);
    return this.pair((pairing) =>
      pairing.dispatch({ type: 'issueCode', lane: label, generation, requests }),
    );
  }

  /** A new code, its entry, the shopper's 1 and the cashier's accept. */
  link(label: LaneLabel, call: CallHandle): IssuedCode {
    const issued = this.issue(label);
    this.pair((pairing) => {
      expectApplied(pairing.enter(call, issued.code));
      expectApplied(pairing.confirm(call));
      expectApplied(pairing.accept(label));
    });
    if (this.router.linkOf(call)?.lane !== label) {
      throw new Error(`Call ${call} is not linked to lane ${label}.`);
    }
    return issued;
  }

  /** Drafts and submits the shopper's request, then brings it to `status` by cashier actions. */
  openRequest(label: LaneLabel, status: OpenStatus): RequestEntry {
    const book = this.requests(label);
    book.apply(draftFor(SHOPPER_REQUEST));
    book.apply(submitDraft(book));
    if (status === 'DELIVERED') book.apply(receiptOf(book));
    if (status === 'DISCUSS') book.apply(decisionOn(book, 'discuss'));
    if (status === 'APPROVED_PENDING') book.apply(approvalOf(book));
    return book.open;
  }

  /** The cashier's Ready, with the open request of the lane's current request book. */
  ready(label: LaneLabel): LaneStep {
    const step = this.lane(label).ready(this.#openRequest(label));
    this.router.perform(laneEffectsOf(step));
    return step;
  }

  /**
   * End: the lane step's effects; then, for End from SCANNING, the request book's `terminate`
   * (`laneCancelled`); then pairing's `basketClosed` naming the generation End closed.
   */
  end(label: LaneLabel): LaneStep {
    const rig = this.lane(label);
    const closing = rig.basket;
    const step = rig.end(this.#openRequest(label));
    this.router.perform(laneEffectsOf(step));
    if (step.outcome === 'applied') {
      if (closing.state === 'SCANNING') {
        this.requests(label).run({ type: 'terminate', reason: 'laneCancelled' });
      }
      expectApplied(
        this.pair((pairing) =>
          pairing.dispatch({
            type: 'basketClosed',
            lane: label,
            basketId: closing.id,
            generation: closing.generation,
          }),
        ),
      );
    }
    return step;
  }

  /**
   * Reset: the lane step's effects; then the old generation's request book's `terminate`
   * (`laneReset`); then pairing's `laneReset` naming the generation Reset started, which gets a
   * request book of its own.
   */
  reset(label: LaneLabel): LaneStep {
    const rig = this.lane(label);
    const step = rig.reset();
    this.router.perform(laneEffectsOf(step));
    if (step.outcome === 'applied') {
      this.requests(label).run({ type: 'terminate', reason: 'laneReset' });
      expectApplied(
        this.pair((pairing) =>
          pairing.dispatch({
            type: 'laneReset',
            lane: label,
            basketId: rig.basket.id,
            generation: rig.generation,
          }),
        ),
      );
      this.#newBook(label, rig.basket);
    }
    return step;
  }

  /**
   * A hang-up: the request book of the generation the call is linked to gets its `terminate`
   * (`callEnded`) first, then pairing its `callEnded`.
   */
  hangUp(call: CallHandle): PairingStep {
    const link = this.router.linkOf(call);
    if (link !== null) {
      const book = this.requests(link.lane);
      if (book.scope.basketId !== link.basketId || book.scope.generation !== link.generation) {
        throw new Error(`Call ${call} is linked to a generation its lane has left.`);
      }
      book.run({ type: 'terminate', reason: 'callEnded' });
    }
    return this.pair((pairing) => pairing.hangUp(call));
  }

  #openRequest(label: LaneLabel): RequestId | null {
    return this.requests(label).book.open?.request.requestId ?? null;
  }

  #newBook(label: LaneLabel, basket: Basket): void {
    this.#booksMade += 1;
    this.#books.set(
      label,
      new Driver({
        seed: this.#booksMade,
        scope: { basketId: basket.id, generation: basket.generation },
        onStep: (record) => this.router.perform(performed(record.step)),
      }),
    );
  }
}
