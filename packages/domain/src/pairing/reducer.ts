/**
 * The pairing reducer. The rules it keeps are listed in `api.ts`; these notes say how it keeps them.
 *
 * - A lane record holds a value only while it is live: `code` and `offerId` while the code is open
 *   (issued, reserved or confirmed), `codeExpiresAt` while the validity timer runs (issued or
 *   reserved), `offerExpiresAt` while the acceptance timer runs (confirmed), `call` while a call
 *   holds the lane (reserved, confirmed or linked) and `voidReason` only while void. So a consumed or
 *   void code matches no entry, and the offer ID and timers of an earlier code name nothing.
 *   `basketClosed` is set only on an idle record, and only `laneReset` and `laneClosed` replace
 *   such a record.
 * - The book holds only the current generation of each lane. A reset replaces the record, so every
 *   code, offer ID and timer of the old generation names nothing in the new one.
 * - Every new lane record whose status changes publishes `pairingChanged` on that record's basket
 *   generation, followed by its `state` screen. Within a step, effects come in this order for each
 *   change: timers, link, event, screens, announcements. End on an idle lane only marks the record
 *   closed; its status stays idle, so nothing is published.
 * - `laneOpened` and `laneReset` name a generation the lane module has already started, so their
 *   `pairingChanged` for it comes after its `basketStarted`. A reset or close first publishes the
 *   old generation's void on the old generation's log, which must still accept it. `basketClosed`
 *   publishes on a generation the lane module has just closed, after its close event.
 * - The `state` screen shows the code and its `codeExpiresAt` only while the status is `issued`, as
 *   the register's pairing state requires; the lane record keeps `codeExpiresAt` while reserved too.
 *   The code is in no other effect, in no refusal and in no call record.
 * - An action on a lane, or on the lane a call holds, first voids a code whose limit has passed
 *   (`expired` or `notAccepted`) as the deadline would, then is decided against the void lane; the
 *   delivered deadline then names nothing and is ignored. A code entry never does this: an entry
 *   that reserves nothing changes nothing but the caller's attempts, so every failure looks alike.
 * - A refused step returns the book unchanged and no effects, except a failed code entry, which
 *   records the attempt, and an action that voided a code as above, which carries that void.
 * - Issue code reads the request book's check field by field and takes nothing on trust: a check
 *   that is missing, malformed or for another basket generation is `staleGeneration`. Only with no
 *   call linked does it look at `settlingRequest`: any value but null, absent included, is
 *   `requestSettling`, so the refusal does not depend on whether the request book heard a hang-up.
 *   Every refusal comes before a code past its limit is voided, so a refused Issue code changes
 *   nothing.
 * - A void, or End's withdrawal of a code, after the shopper confirmed tells the call
 *   `pairingNotCompleted`, unless the void comes from that call hanging up: a call that hung up is
 *   forgotten and told nothing.
 * - Pairing announces the end of a link only when the lane's session ends (`laneClosed`). The
 *   lane's own End and Reset steps tell the linked call, so `basketClosed` and `laneReset` remove
 *   the link and say nothing.
 */
import type {
  BasketId,
  CallHandle,
  EpochMs,
  Generation,
  LaneLabel,
  PairingCode,
  PairingOfferId,
  PairingVoidReason,
} from '@hear-my-cart/contracts';
import type {
  Announcement,
  DomainContext,
  Effect,
  PairingDeadline,
  PairingScreenEffect,
  PairingTimer,
  PublishEffect,
  Step,
} from '../effects.js';
import {
  MAX_PAIRING_ATTEMPTS,
  PAIRING_CODE_VALIDITY_MS,
  type CallPairing,
  type LanePairing,
  type PairingAction,
  type PairingBook,
  type PairingConfig,
  type PairingRefusal,
} from './api.js';
import { drawFreeCode, hasCodeForm } from './codes.js';

type PairingStep = Step<PairingBook, PairingRefusal>;
type ActionOf<T extends PairingAction['type']> = Extract<PairingAction, { readonly type: T }>;

/** What names one lane's pairing: the lane and its basket generation. */
interface LaneScope {
  readonly lane: LaneLabel;
  readonly basketId: BasketId;
  readonly generation: Generation;
}

/** The fields of a lane record that are empty when nothing is live on it. */
const NOTHING_LIVE = {
  code: null,
  codeExpiresAt: null,
  offerId: null,
  offerExpiresAt: null,
  call: null,
  voidReason: null,
} as const;

/*
 * Records
 */

function scopeOf(scope: LaneScope): LaneScope {
  return { lane: scope.lane, basketId: scope.basketId, generation: scope.generation };
}

function idleLane(scope: LaneScope): LanePairing {
  return { ...scopeOf(scope), ...NOTHING_LIVE, status: 'idle', basketClosed: false };
}

/** The record of a generation End closed: idle, nothing live, and no code until Reset. */
function closedLane(scope: LaneScope): LanePairing {
  return { ...scopeOf(scope), ...NOTHING_LIVE, status: 'idle', basketClosed: true };
}

function voidLane(scope: LaneScope, voidReason: PairingVoidReason): LanePairing {
  return { ...scopeOf(scope), ...NOTHING_LIVE, status: 'void', voidReason, basketClosed: false };
}

function unpairedCall(callHandle: CallHandle, failedAttempts: number): CallPairing {
  return { callHandle, state: 'unpaired', lane: null, failedAttempts };
}

function callPairing(book: PairingBook, callHandle: CallHandle): CallPairing {
  return book.calls.get(callHandle) ?? unpairedCall(callHandle, 0);
}

function isOpen(lane: LanePairing): boolean {
  return lane.status === 'issued' || lane.status === 'reserved' || lane.status === 'confirmed';
}

function timerFor(
  lane: LaneLabel,
  offerId: PairingOfferId,
  deadline: PairingDeadline,
): PairingTimer {
  return { kind: 'pairing', deadline, lane, offerId };
}

/** The timer running for a lane: code validity while issued or reserved, acceptance while confirmed. */
function runningTimer(lane: LanePairing): PairingTimer | null {
  if (lane.offerId === null) return null;
  switch (lane.status) {
    case 'issued':
    case 'reserved':
      return timerFor(lane.lane, lane.offerId, 'codeValidity');
    case 'confirmed':
      return timerFor(lane.lane, lane.offerId, 'acceptance');
    default:
      return null;
  }
}

/**
 * Why a lane's open code is void at `now`, whether or not its deadline has been delivered: a code
 * has expired once `now` reaches `codeExpiresAt`, and the acceptance window has closed once `now`
 * reaches `offerExpiresAt`. Null while the running limit has not been reached.
 */
function passedLimit(lane: LanePairing, now: EpochMs): 'expired' | 'notAccepted' | null {
  switch (lane.status) {
    case 'issued':
    case 'reserved':
      return lane.codeExpiresAt !== null && now >= lane.codeExpiresAt ? 'expired' : null;
    case 'confirmed':
      return lane.offerExpiresAt !== null && now >= lane.offerExpiresAt ? 'notAccepted' : null;
    default:
      return null;
  }
}

/** The issued, unexpired code equal to `code`, if any. Open codes are unique, so at most one. */
function issuedLaneWithCode(
  book: PairingBook,
  code: PairingCode,
  now: EpochMs,
): LanePairing | undefined {
  for (const lane of book.lanes.values()) {
    if (
      lane.status === 'issued' &&
      lane.code === code &&
      lane.codeExpiresAt !== null &&
      now < lane.codeExpiresAt
    ) {
      return lane;
    }
  }
  return undefined;
}

/** A reservation or confirmation that a call holds, with the lane it holds. */
interface Hold {
  readonly call: CallPairing;
  readonly lane: LanePairing;
  readonly offerId: PairingOfferId;
}

function holdOf(book: PairingBook, callHandle: CallHandle): Hold | null {
  const call = book.calls.get(callHandle);
  if (call === undefined || call.lane === null) return null;
  if (call.state !== 'reserved' && call.state !== 'confirmed') return null;
  const lane = book.lanes.get(call.lane);
  if (lane === undefined || lane.call !== callHandle || lane.status !== call.state) return null;
  if (lane.offerId === null) return null;
  return { call, lane, offerId: lane.offerId };
}

function acceptanceWindowMs(config: PairingConfig): number {
  const windowMs = config.acceptanceWindowMs;
  if (!Number.isSafeInteger(windowMs) || windowMs <= 0) {
    throw new RangeError(
      `The acceptance window must be a whole number of milliseconds above zero; got ${String(windowMs)}.`,
    );
  }
  return windowMs;
}

/*
 * Effects
 */

function publishOf(lane: LanePairing): PublishEffect {
  return {
    type: 'publish',
    event: {
      kind: 'pairingChanged',
      basketId: lane.basketId,
      generation: lane.generation,
      payload: { status: lane.status, voidReason: lane.voidReason },
    },
  };
}

function stateScreenOf(lane: LanePairing): PairingScreenEffect {
  return {
    type: 'pairingScreen',
    lane: lane.lane,
    generation: lane.generation,
    screen: {
      kind: 'state',
      status: lane.status,
      code: lane.status === 'issued' ? lane.code : null,
      codeExpiresAt: lane.status === 'issued' ? lane.codeExpiresAt : null,
      voidReason: lane.voidReason,
    },
  };
}

function offerScreenOf(
  lane: LanePairing,
  offerId: PairingOfferId,
  expiresAt: EpochMs,
): PairingScreenEffect {
  return {
    type: 'pairingScreen',
    lane: lane.lane,
    generation: lane.generation,
    screen: { kind: 'offer', offerId, expiresAt },
  };
}

/*
 * Steps
 */

function ignored(book: PairingBook): PairingStep {
  return { outcome: 'ignored', state: book };
}

function refused(book: PairingBook, reason: PairingRefusal): PairingStep {
  return { outcome: 'rejected', state: book, reason, effects: [] };
}

/** A book being changed by one step: copies of its maps and the effects so far. */
class Draft {
  readonly #lanes: Map<LaneLabel, LanePairing>;
  readonly #calls: Map<CallHandle, CallPairing>;
  readonly #effects: Effect[] = [];

  constructor(book: PairingBook) {
    this.#lanes = new Map(book.lanes);
    this.#calls = new Map(book.calls);
  }

  /** Stores a new record for a lane and publishes it: its event, then its state screen. */
  setLane(lane: LanePairing): void {
    this.#lanes.set(lane.lane, lane);
    this.#effects.push(publishOf(lane), stateScreenOf(lane));
  }

  /**
   * Stores a new record for a lane without publishing it: for a record whose status and void
   * reason are those of the record it replaces, so nothing the event or the screen shows changes.
   */
  setLaneUnpublished(lane: LanePairing): void {
    const replaced = this.#lanes.get(lane.lane);
    if (replaced?.status !== lane.status || replaced.voidReason !== lane.voidReason) {
      throw new Error('A lane record whose status or void reason changes must be published.');
    }
    this.#lanes.set(lane.lane, lane);
  }

  forgetLane(lane: LaneLabel): void {
    this.#lanes.delete(lane);
  }

  setCall(call: CallPairing): void {
    this.#calls.set(call.callHandle, call);
  }

  /** Returns a call to unpaired, keeping its failed attempts. */
  unpair(callHandle: CallHandle): void {
    const failedAttempts = this.#calls.get(callHandle)?.failedAttempts ?? 0;
    this.#calls.set(callHandle, unpairedCall(callHandle, failedAttempts));
  }

  forgetCall(callHandle: CallHandle): void {
    this.#calls.delete(callHandle);
  }

  push(...effects: Effect[]): void {
    this.#effects.push(...effects);
  }

  announce(callHandle: CallHandle, announcement: Announcement): void {
    this.#effects.push({ type: 'announce', to: { kind: 'call', callHandle }, announcement });
  }

  /** The codes open on any lane: issued, reserved or confirmed. */
  openCodes(): Set<PairingCode> {
    const codes = new Set<PairingCode>();
    for (const lane of this.#lanes.values()) {
      if (lane.code !== null) codes.add(lane.code);
    }
    return codes;
  }

  applied(): PairingStep {
    return { outcome: 'applied', state: this.#book(), effects: this.#effects };
  }

  rejected(reason: PairingRefusal): PairingStep {
    return { outcome: 'rejected', state: this.#book(), reason, effects: this.#effects };
  }

  #book(): PairingBook {
    return { lanes: this.#lanes, calls: this.#calls };
  }
}

interface VoidOptions {
  /** The deadline was delivered, so its timer has fired and needs no cancel. */
  readonly timerFired?: boolean;
  /** The call holding the code hung up: it is forgotten and told nothing. */
  readonly callerGone?: boolean;
}

/**
 * Ends a lane's open code by storing `next` for the lane: stops the code's timer and frees the
 * call holding it, if any. A call that had confirmed is told the pairing did not complete.
 */
function releaseCode(
  draft: Draft,
  lane: LanePairing,
  next: LanePairing,
  options: VoidOptions = {},
): LanePairing {
  const timer = runningTimer(lane);
  if (timer !== null && options.timerFired !== true) draft.push({ type: 'cancelTimer', timer });
  draft.setLane(next);
  const holder = lane.call;
  if (holder !== null) {
    if (options.callerGone === true) {
      draft.forgetCall(holder);
    } else {
      draft.unpair(holder);
      if (lane.status === 'confirmed') draft.announce(holder, { kind: 'pairingNotCompleted' });
    }
  }
  return next;
}

/** Voids a lane's open code: stops its timer and frees the call holding it, if any. */
function voidCode(
  draft: Draft,
  lane: LanePairing,
  reason: PairingVoidReason,
  options: VoidOptions = {},
): LanePairing {
  return releaseCode(draft, lane, voidLane(lane, reason), options);
}

/** Voids a lane's open code whose limit has passed, as its deadline would. Returns the lane now. */
function settlePassedLimit(draft: Draft, lane: LanePairing, now: EpochMs): LanePairing {
  const reason = passedLimit(lane, now);
  return reason === null ? lane : voidCode(draft, lane, reason);
}

/**
 * Voids everything bound to a lane's generation: an open code, or a linked call's link. A linked
 * call is told `laneEnded` only when `told` names a reason: the end of the lane's session, which
 * no lane step announces. On Reset the lane's own step tells the call, so `told` is null.
 */
function endGeneration(draft: Draft, lane: LanePairing, told: 'sessionEnded' | null): void {
  if (isOpen(lane)) {
    voidCode(draft, lane, 'laneReset');
    return;
  }
  const holder = lane.call;
  if (lane.status !== 'linked' || holder === null) return;
  draft.push({ type: 'link', callHandle: holder, link: null });
  draft.setLane(voidLane(lane, 'laneReset'));
  draft.unpair(holder);
  if (told !== null) draft.announce(holder, { kind: 'laneEnded', reason: told });
}

/*
 * Actions
 */

function openLane(book: PairingBook, action: ActionOf<'laneOpened'>): PairingStep {
  const current = book.lanes.get(action.lane);
  if (current !== undefined) {
    const repeat = current.basketId === action.basketId && current.generation === action.generation;
    return repeat ? ignored(book) : refused(book, 'staleGeneration');
  }
  const draft = new Draft(book);
  draft.setLane(idleLane(action));
  return draft.applied();
}

function resetLane(
  book: PairingBook,
  action: ActionOf<'laneReset'>,
  ctx: DomainContext,
): PairingStep {
  const current = book.lanes.get(action.lane);
  if (current === undefined) return refused(book, 'unknownLane');
  if (current.basketId === action.basketId && current.generation === action.generation) {
    return ignored(book);
  }
  if (action.generation <= current.generation) return refused(book, 'staleGeneration');
  const draft = new Draft(book);
  // The lane's Reset step tells the old generation's call: pairing ends the link in silence.
  endGeneration(draft, settlePassedLimit(draft, current, ctx.now), null);
  draft.setLane(idleLane(action));
  return draft.applied();
}

function basketClosed(
  book: PairingBook,
  action: ActionOf<'basketClosed'>,
  ctx: DomainContext,
): PairingStep {
  const current = book.lanes.get(action.lane);
  if (current === undefined) return refused(book, 'unknownLane');
  if (current.basketId !== action.basketId || current.generation !== action.generation) {
    return refused(book, 'staleGeneration');
  }
  if (current.basketClosed) return ignored(book);
  const draft = new Draft(book);
  const lane = settlePassedLimit(draft, current, ctx.now);
  const closed = closedLane(lane);
  const holder = lane.call;
  if (isOpen(lane)) {
    // Withdrawn rather than voided: nothing can use the code, and no new one is issued until Reset.
    releaseCode(draft, lane, closed);
  } else if (lane.status === 'linked' && holder !== null) {
    // The lane's End step has already told the call how the basket ended: nothing more is said.
    draft.push({ type: 'link', callHandle: holder, link: null });
    draft.setLane(closed);
    draft.unpair(holder);
  } else if (lane.status === 'idle') {
    draft.setLaneUnpublished(closed);
  } else {
    draft.setLane(closed);
  }
  return draft.applied();
}

function closeLane(
  book: PairingBook,
  action: ActionOf<'laneClosed'>,
  ctx: DomainContext,
): PairingStep {
  const current = book.lanes.get(action.lane);
  if (current === undefined) return refused(book, 'unknownLane');
  const draft = new Draft(book);
  endGeneration(draft, settlePassedLimit(draft, current, ctx.now), 'sessionEnded');
  draft.forgetLane(action.lane);
  return draft.applied();
}

/**
 * The request book's check as Issue code carried it, when it names the lane's current basket ID
 * and generation; null when it is missing, malformed or names another basket generation. Read
 * field by field, so that a check the server built wrongly is refused rather than trusted.
 */
function requestCheckFor(
  lane: LanePairing,
  check: unknown,
): { readonly settlingRequest: unknown } | null {
  if (typeof check !== 'object' || check === null) return null;
  if (!('basketId' in check) || !('generation' in check)) return null;
  if (check.basketId !== lane.basketId || check.generation !== lane.generation) return null;
  return { settlingRequest: 'settlingRequest' in check ? check.settlingRequest : undefined };
}

function issueCode(
  book: PairingBook,
  action: ActionOf<'issueCode'>,
  ctx: DomainContext,
): PairingStep {
  const current = book.lanes.get(action.lane);
  if (current === undefined) return refused(book, 'unknownLane');
  if (current.generation !== action.generation) return refused(book, 'staleGeneration');
  if (current.basketClosed) return refused(book, 'basketClosed');
  const requests = requestCheckFor(current, action.requests);
  if (requests === null) return refused(book, 'staleGeneration');
  if (current.status === 'linked') return refused(book, 'callLinked');
  if (requests.settlingRequest !== null) return refused(book, 'requestSettling');
  if (isOpen(current) && passedLimit(current, ctx.now) === null) return refused(book, 'codeOpen');
  const draft = new Draft(book);
  const lane = settlePassedLimit(draft, current, ctx.now);
  const code = drawFreeCode(ctx.random, draft.openCodes());
  const offerId = ctx.ids.pairingOfferId();
  const issued: LanePairing = {
    ...scopeOf(lane),
    ...NOTHING_LIVE,
    status: 'issued',
    code,
    codeExpiresAt: ctx.now + PAIRING_CODE_VALIDITY_MS,
    offerId,
    basketClosed: false,
  };
  draft.push({
    type: 'startTimer',
    timer: timerFor(issued.lane, offerId, 'codeValidity'),
    delayMs: PAIRING_CODE_VALIDITY_MS,
  });
  draft.setLane(issued);
  return draft.applied();
}

function enterCode(
  book: PairingBook,
  action: ActionOf<'enterCode'>,
  ctx: DomainContext,
): PairingStep {
  const call = callPairing(book, action.callHandle);
  if (call.state !== 'unpaired') return refused(book, 'callBusy');
  if (call.failedAttempts >= MAX_PAIRING_ATTEMPTS) return refused(book, 'attemptsExhausted');
  const lane = hasCodeForm(action.code)
    ? issuedLaneWithCode(book, action.code, ctx.now)
    : undefined;
  const draft = new Draft(book);
  if (lane === undefined) {
    draft.setCall(unpairedCall(call.callHandle, call.failedAttempts + 1));
    return draft.rejected('codeNotAccepted');
  }
  draft.setCall({
    callHandle: call.callHandle,
    state: 'reserved',
    lane: lane.lane,
    failedAttempts: call.failedAttempts,
  });
  draft.setLane({ ...lane, status: 'reserved', call: call.callHandle });
  return draft.applied();
}

function shopperConfirm(
  book: PairingBook,
  action: ActionOf<'shopperConfirm'>,
  config: PairingConfig,
  ctx: DomainContext,
): PairingStep {
  const hold = holdOf(book, action.callHandle);
  if (hold === null) return refused(book, 'notReserved');
  if (passedLimit(hold.lane, ctx.now) !== null) {
    const draft = new Draft(book);
    settlePassedLimit(draft, hold.lane, ctx.now);
    return draft.rejected('notReserved');
  }
  if (hold.lane.status === 'confirmed') return ignored(book);
  const windowMs = acceptanceWindowMs(config);
  const offerExpiresAt = ctx.now + windowMs;
  const draft = new Draft(book);
  draft.push(
    { type: 'cancelTimer', timer: timerFor(hold.lane.lane, hold.offerId, 'codeValidity') },
    {
      type: 'startTimer',
      timer: timerFor(hold.lane.lane, hold.offerId, 'acceptance'),
      delayMs: windowMs,
    },
  );
  draft.setCall({ ...hold.call, state: 'confirmed' });
  const confirmed: LanePairing = {
    ...hold.lane,
    status: 'confirmed',
    codeExpiresAt: null,
    offerExpiresAt,
  };
  draft.setLane(confirmed);
  draft.push(offerScreenOf(confirmed, hold.offerId, offerExpiresAt));
  return draft.applied();
}

function shopperReject(
  book: PairingBook,
  action: ActionOf<'shopperReject'>,
  ctx: DomainContext,
): PairingStep {
  const hold = holdOf(book, action.callHandle);
  if (hold === null) return refused(book, 'notReserved');
  const draft = new Draft(book);
  if (passedLimit(hold.lane, ctx.now) !== null) {
    settlePassedLimit(draft, hold.lane, ctx.now);
    return draft.rejected('notReserved');
  }
  voidCode(draft, hold.lane, 'shopperRejected');
  return draft.applied();
}

function cashierDecision(
  book: PairingBook,
  action: ActionOf<'cashierAccept' | 'cashierReject'>,
  ctx: DomainContext,
): PairingStep {
  const lane = book.lanes.get(action.lane);
  if (lane === undefined) return refused(book, 'unknownLane');
  if (lane.generation !== action.generation) return refused(book, 'staleGeneration');
  if (lane.offerId !== action.offerId) return refused(book, 'staleOffer');
  if (passedLimit(lane, ctx.now) !== null) {
    const draft = new Draft(book);
    settlePassedLimit(draft, lane, ctx.now);
    return draft.rejected('staleOffer');
  }
  const holder = lane.call;
  if (lane.status !== 'confirmed' || holder === null) return refused(book, 'notConfirmed');
  const draft = new Draft(book);
  if (action.type === 'cashierReject') {
    voidCode(draft, lane, 'cashierRejected');
    return draft.applied();
  }
  draft.push(
    { type: 'cancelTimer', timer: timerFor(lane.lane, action.offerId, 'acceptance') },
    {
      type: 'link',
      callHandle: holder,
      link: { lane: lane.lane, basketId: lane.basketId, generation: lane.generation },
    },
  );
  draft.setCall({
    callHandle: holder,
    state: 'linked',
    lane: lane.lane,
    failedAttempts: callPairing(book, holder).failedAttempts,
  });
  draft.setLane({
    ...scopeOf(lane),
    ...NOTHING_LIVE,
    status: 'linked',
    call: holder,
    basketClosed: false,
  });
  draft.announce(holder, { kind: 'pairingLinked' });
  return draft.applied();
}

function deadline(book: PairingBook, action: ActionOf<'deadline'>): PairingStep {
  const { timer } = action;
  const lane = book.lanes.get(timer.lane);
  if (lane === undefined || lane.offerId !== timer.offerId) return ignored(book);
  const running = runningTimer(lane);
  if (running === null || running.deadline !== timer.deadline) return ignored(book);
  const draft = new Draft(book);
  const reason = timer.deadline === 'codeValidity' ? 'expired' : 'notAccepted';
  voidCode(draft, lane, reason, { timerFired: true });
  return draft.applied();
}

function callEnded(
  book: PairingBook,
  action: ActionOf<'callEnded'>,
  ctx: DomainContext,
): PairingStep {
  const call = book.calls.get(action.callHandle);
  if (call === undefined) return ignored(book);
  const draft = new Draft(book);
  const lane = call.lane === null ? undefined : book.lanes.get(call.lane);
  if (lane !== undefined && lane.call === call.callHandle) {
    if (lane.status === 'linked') {
      draft.push({ type: 'link', callHandle: call.callHandle, link: null });
      draft.setLane(idleLane(lane));
    } else if (isOpen(lane)) {
      voidCode(draft, lane, passedLimit(lane, ctx.now) ?? 'abandoned', { callerGone: true });
    }
  }
  draft.forgetCall(call.callHandle);
  return draft.applied();
}

/*
 * Entry points
 */

export function createBook(): PairingBook {
  return { lanes: new Map(), calls: new Map() };
}

export function reduce(
  book: PairingBook,
  action: PairingAction,
  config: PairingConfig,
  ctx: DomainContext,
): PairingStep {
  switch (action.type) {
    case 'laneOpened':
      return openLane(book, action);
    case 'laneReset':
      return resetLane(book, action, ctx);
    case 'basketClosed':
      return basketClosed(book, action, ctx);
    case 'laneClosed':
      return closeLane(book, action, ctx);
    case 'issueCode':
      return issueCode(book, action, ctx);
    case 'enterCode':
      return enterCode(book, action, ctx);
    case 'shopperConfirm':
      return shopperConfirm(book, action, config, ctx);
    case 'shopperReject':
      return shopperReject(book, action, ctx);
    case 'cashierAccept':
    case 'cashierReject':
      return cashierDecision(book, action, ctx);
    case 'deadline':
      return deadline(book, action);
    case 'callEnded':
      return callEnded(book, action, ctx);
  }
}

export function callPairingOfBook(book: PairingBook, callHandle: CallHandle): CallPairing {
  return callPairing(book, callHandle);
}
