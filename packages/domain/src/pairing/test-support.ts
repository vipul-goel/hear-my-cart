/**
 * Test support for the pairing tests; production code never imports this file.
 *
 * `PairingRig` drives a pairing book through the reducer. Times come from a fake scheduler; the
 * rig applies every `startTimer` and `cancelTimer` effect to it, keyed by `timerKey`, and feeds
 * each firing back as a `deadline` action at the scheduler's time. After every step it checks the
 * rules that hold for all steps, and throws when one is broken, so every test also checks them:
 * the book's own consistency, what a refusal may change, that each change is published with its
 * screen, that every screen is a pairing message the register accepts, that a code appears only on
 * its own lane's screen while issued, that no code is issued without the cashier asking, and that
 * only the cashier's accept links a call.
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
  type PairingCode,
  type PairingOfferId,
} from '@hear-my-cart/contracts';
import {
  timerKey,
  type Applied,
  type Effect,
  type PairingScreenEffect,
  type Rejected,
  type Step,
} from '../effects.js';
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

  /** Issues a code on the lane's current generation; the step must be applied. */
  issue(label: LaneLabel): IssuedCode {
    expectApplied(
      this.dispatch({ type: 'issueCode', lane: label, generation: this.lane(label).generation }),
    );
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

/** Every change of a lane record is published on its generation, followed by its state screen. */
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
    if (before.lanes.get(label) === lane) continue;
    const last = lastPublished(effects, lane);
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

/** A lane becomes issued only by the cashier's `issueCode` for that lane. */
function checkNoAutomaticIssue(record: RecordedStep): void {
  const { before, action, step } = record;
  for (const [label, lane] of step.state.lanes) {
    if (lane.status !== 'issued') continue;
    const old = before.lanes.get(label);
    if (old?.status === 'issued' && old.offerId === lane.offerId) continue;
    if (action.type !== 'issueCode' || action.lane !== label) {
      fail(record, `lane ${label} got a code that its cashier did not ask for`);
    }
  }
}

/** Only the cashier's accept of a confirmed, unexpired offer links a call, and calls are told. */
function checkLinksAndAnnouncements(record: RecordedStep, effects: readonly Effect[]): void {
  const { before, action, at, step } = record;
  const after = step.state;
  const linkedHere = new Set<CallHandle>();
  for (const effect of effects) {
    if (effect.type !== 'link') continue;
    const was = callPairingOf(before, effect.callHandle);
    if (effect.link === null) {
      if (was.state !== 'linked') fail(record, 'a link was removed from a call with no link');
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
    const { kind } = effect.announcement;
    const fits =
      (kind === 'pairingLinked' && linkedHere.has(handle)) ||
      (kind === 'pairingNotCompleted' && was === 'confirmed') ||
      (kind === 'laneEnded' && was === 'linked');
    if (!fits) fail(record, `call ${handle} was told ${kind} when it was ${was}`);
    told.set(handle, [...(told.get(handle) ?? []), kind]);
  }
  for (const [handle, call] of before.calls) {
    const now = after.calls.get(handle);
    if (now?.state !== 'unpaired') continue;
    if (call.state === 'confirmed' && !told.get(handle)?.includes('pairingNotCompleted')) {
      fail(record, `confirmed call ${handle} lost its pairing without being told`);
    }
    if (call.state === 'linked' && !told.get(handle)?.includes('laneEnded')) {
      fail(record, `linked call ${handle} lost its link without being told`);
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
  checkLinksAndAnnouncements(record, effects);
}
