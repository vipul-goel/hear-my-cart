/**
 * The pairing service: codes, reservations, dual confirmation and links between calls and lanes,
 * through the domain's pairing rules (packages/domain/src/pairing/api.ts; docs/TRD.md section 6.7;
 * F01 in docs/FEATURES.md).
 *
 * How it keeps the rules of `PairingService` (services/ports.ts):
 * - One pairing book holds every lane and every call, so open codes are unique across lanes. Every
 *   action goes through `reducePairing`, with the configured acceptance window, the time read once
 *   from the clock, and identifiers and codes drawn from the injected random source.
 * - A step's book is stored before its effects are performed, for an applied step and for a refused
 *   one alike: a refused step can return a changed book (a failed code entry counted against the
 *   call, or a code voided because its time limit had already passed). An ignored step changes
 *   nothing.
 * - Effects are performed synchronously, in list order. Events, screens, announcements and links go
 *   to the bus; deadlines go to the scheduler under their `timerKey`, where starting a running timer
 *   restarts it and cancelling a stopped one does nothing. A fired deadline is reduced once.
 * - Code entries are rate limited per caller key before the reducer runs (EC-PAIR-26 in
 *   docs/EDGE_CASES.md). Every entry the reducer would check counts, a correct one included; an
 *   entry over the limit is refused `rateLimited`, checks no code and uses none of the call's
 *   attempts. Callers whose number is withheld share one limit, as nothing tells them apart.
 * - `laneView`, `linkOf` and `callPairing` read the stored book, so a listener that reads them while
 *   a message is delivered sees the state that message describes.
 * - Nothing here logs a caller number, a caller key or a code.
 */
import type { CallHandle } from '@hear-my-cart/contracts';
import {
  timerKey,
  type CallLink,
  type DomainContext,
  type Effect,
  type PairingTimer,
} from '@hear-my-cart/domain/effects';
import { createIdSource, err, ok, type TimerHandle } from '@hear-my-cart/domain/kernel';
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
} from '@hear-my-cart/domain/pairing';

import type {
  CallerKey,
  CreatePairingService,
  LanePairingView,
  PairingService,
  PairingStepResult,
} from '../ports.js';
import { createAttemptLimiter } from './attempt-limit.js';
import { createCallerKeyer } from './caller-key.js';

/** The one rate-limit bucket that every caller whose number is withheld shares. */
const WITHHELD_CALLERS = Symbol('callers whose number is withheld');

/** The effects a pairing step can carry: the reducer emits no card and no register command. */
type PairingEffect =
  | Extract<Effect, { readonly type: 'publish' | 'pairingScreen' | 'announce' | 'link' }>
  | { readonly type: 'startTimer'; readonly timer: PairingTimer; readonly delayMs: number }
  | { readonly type: 'cancelTimer'; readonly timer: PairingTimer };

function isPairingEffect(effect: Effect): effect is PairingEffect {
  switch (effect.type) {
    case 'publish':
    case 'pairingScreen':
    case 'announce':
    case 'link':
      return true;
    case 'startTimer':
    case 'cancelTimer':
      return effect.timer.kind === 'pairing';
    case 'card':
    case 'command':
      return false;
  }
}

/**
 * A step's effects, checked before anything is stored or performed: any other effect is a
 * programming mistake and throws with nothing changed.
 */
function pairingEffectsOf(effects: readonly Effect[]): readonly PairingEffect[] {
  const checked: PairingEffect[] = [];
  for (const effect of effects) {
    if (!isPairingEffect(effect)) {
      throw new Error(`A pairing step cannot perform a ${effect.type} effect.`);
    }
    checked.push(effect);
  }
  return checked;
}

/**
 * True when the reducer would check a code entered on this call: the call is unpaired and has
 * attempts left. Any other entry is refused from the call's own record (`callBusy` or
 * `attemptsExhausted`), checks no code and uses no attempt, so it does not count against the
 * caller's limit either.
 */
function checksCode(call: CallPairing): boolean {
  return call.state === 'unpaired' && call.failedAttempts < MAX_PAIRING_ATTEMPTS;
}

/**
 * What the lane's register shows for its current generation, as its last screens showed it: the
 * code and its expiry only while issued, the void reason only while void, and the offer only
 * while the shopper's confirmation waits for the cashier.
 */
function viewOf(lane: LanePairing): LanePairingView {
  const issued = lane.status === 'issued';
  return {
    generation: lane.generation,
    state: {
      kind: 'state',
      status: lane.status,
      code: issued ? lane.code : null,
      codeExpiresAt: issued ? lane.codeExpiresAt : null,
      voidReason: lane.status === 'void' ? lane.voidReason : null,
    },
    offer:
      lane.status === 'confirmed' && lane.offerId !== null && lane.offerExpiresAt !== null
        ? { kind: 'offer', offerId: lane.offerId, expiresAt: lane.offerExpiresAt }
        : null,
  };
}

/** The basket generation a call is linked to in the book, or null. */
function linkIn(book: PairingBook, callHandle: CallHandle): CallLink | null {
  const call = book.calls.get(callHandle);
  if (call?.state !== 'linked' || call.lane === null) return null;
  const lane = book.lanes.get(call.lane);
  if (lane?.status !== 'linked' || lane.call !== callHandle) return null;
  return { lane: lane.lane, basketId: lane.basketId, generation: lane.generation };
}

/** A running pairing deadline: the timer it names and the scheduler's handle. */
interface RunningTimer {
  readonly timer: PairingTimer;
  readonly handle: TimerHandle;
}

/**
 * Builds the pairing service. Building draws nothing from the random source, starts no timer and
 * writes no log line; all state lives in the returned object.
 */
export const createPairingService: CreatePairingService = (deps) => {
  const { config, logger, clock, scheduler, random, bus } = deps;
  const pairingConfig: PairingConfig = { acceptanceWindowMs: config.timing.pairAcceptMs };
  const ids = createIdSource(random);
  const keyOf = createCallerKeyer(config.sessionSecret);
  const entries = createAttemptLimiter<CallerKey | typeof WITHHELD_CALLERS>({
    clock,
    scheduler,
    limit: config.rateLimit.pairAttemptsPerWindow,
    windowMs: config.rateLimit.windowMs,
  });
  let book: PairingBook = createPairingBook();
  /** The running deadlines, by `timerKey`. */
  const timers = new Map<string, RunningTimer>();

  /** Reduces one action, stores its book, performs its effects and returns its result. */
  function run(action: PairingAction): PairingStepResult {
    const context: DomainContext = { now: clock.now(), ids, random };
    const step = reducePairing(book, action, pairingConfig, context);
    if (step.outcome === 'ignored') return ok(null);
    const effects = pairingEffectsOf(step.effects);
    book = step.state;
    for (const effect of effects) perform(effect);
    return step.outcome === 'applied' ? ok(null) : err(step.reason);
  }

  function perform(effect: PairingEffect): void {
    switch (effect.type) {
      case 'publish':
        bus.publish(effect.event);
        return;
      case 'pairingScreen':
        bus.pairingScreen(effect.lane, effect.generation, effect.screen);
        return;
      case 'announce':
        bus.announce(effect.to, effect.announcement);
        return;
      case 'link':
        bus.link(effect.callHandle, effect.link);
        return;
      case 'startTimer':
        startTimer(effect.timer, effect.delayMs);
        return;
      case 'cancelTimer':
        cancelTimer(timerKey(effect.timer));
        return;
    }
  }

  function startTimer(timer: PairingTimer, delayMs: number): void {
    const key = timerKey(timer);
    cancelTimer(key);
    const handle = scheduler.schedule(delayMs, () => {
      // Only the timer last started under this key reaches the reducer, and only once.
      if (timers.get(key)?.handle !== handle) return;
      timers.delete(key);
      run({ type: 'deadline', timer });
    });
    timers.set(key, { timer, handle });
  }

  function cancelTimer(key: string): void {
    timers.get(key)?.handle.cancel();
    timers.delete(key);
  }

  const pairing: PairingService = {
    laneOpened: (lane, scope) =>
      run({
        type: 'laneOpened',
        lane,
        basketId: scope.basketId,
        generation: scope.generation,
      }),
    basketClosed: (lane, scope) =>
      run({
        type: 'basketClosed',
        lane,
        basketId: scope.basketId,
        generation: scope.generation,
      }),
    laneReset: (lane, scope) =>
      run({ type: 'laneReset', lane, basketId: scope.basketId, generation: scope.generation }),
    laneClosed: (lane) => run({ type: 'laneClosed', lane }),
    issueCode: (lane, generation, requests) =>
      run({ type: 'issueCode', lane, generation, requests }),
    cashierAccept: (lane, generation, offerId) =>
      run({ type: 'cashierAccept', lane, generation, offerId }),
    cashierReject: (lane, generation, offerId) =>
      run({ type: 'cashierReject', lane, generation, offerId }),
    laneView: (lane) => {
      const record = book.lanes.get(lane);
      return record === undefined ? null : viewOf(record);
    },
    callerKey: (callerNumber) => keyOf(callerNumber),
    enterCode: (callHandle, code, caller) => {
      if (
        checksCode(callPairingOf(book, callHandle)) &&
        !entries.take(caller ?? WITHHELD_CALLERS)
      ) {
        logger.warn(
          { call: callHandle, outcome: 'refused', reason: 'rateLimited' },
          'pairing code entry refused',
        );
        return err('rateLimited');
      }
      return run({ type: 'enterCode', callHandle, code });
    },
    shopperConfirm: (callHandle) => run({ type: 'shopperConfirm', callHandle }),
    shopperReject: (callHandle) => run({ type: 'shopperReject', callHandle }),
    callEnded: (callHandle) => run({ type: 'callEnded', callHandle }),
    callPairing: (callHandle) => callPairingOf(book, callHandle),
    linkOf: (callHandle) => linkIn(book, callHandle),
  };
  return Object.freeze(pairing);
};
