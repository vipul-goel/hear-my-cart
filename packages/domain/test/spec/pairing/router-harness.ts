/*
 * The server's routing across the lane, the request book and pairing, for the pairing
 * specification. Each module is driven through its public reducer, and the effects of every step
 * are performed in list order before anything else happens, as `effects.ts` states:
 * - an announcement to a call goes to that call; an announcement to a basket goes to the call
 *   linked to that basket generation when it is performed, and is dropped when no call is linked
 *   there or that call has hung up;
 * - a link effect makes or removes a call's link when it is performed;
 * - request and pairing timers run on the fake scheduler and come back as deadline actions;
 * - a register command that a request book asks for is kept, and runs on the register only when a
 *   test says so.
 *
 * End and Reset are routed in the stated order: the lane step and its effects; then, for End from
 * SCANNING or Reset, the `terminate` of that generation's request book and its effects; then
 * pairing's `basketClosed` naming the generation End closed, or `laneReset` naming the generation
 * Reset started, and its effects. A hang-up gives the request book of the generation the call was
 * linked to its `terminate` (`callEnded`) before pairing's `callEnded`; a test can also deliver the
 * two one at a time, in the other order, or only one of them. Issue code carries `checkCodeIssue`
 * of the request book of the lane's current generation, taken when the Issue code is reduced and
 * never reused, unless a test passes another check. Every generation's request book and last
 * basket are kept, so that an approved request can still be settled after its lane closed or was
 * reset.
 */
import {
  PairingCodeSchema,
  type Basket,
  type CallHandle,
  type LaneLabel,
  type Line,
  type LineId,
  type LineRequest,
  type Request,
  type RequestId,
  type RequestObservedLine,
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
  type Announcement,
  type AnnouncementTarget,
  type BasketScope,
  type CallLink,
  type DomainContext,
  type DomainTimer,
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
import type { LaneAction, LaneRefusal, LaneState } from '../../../src/lane/api.js';
import { reduceLane, startLane } from '../../../src/lane/index.js';
import type {
  CallPairing,
  LanePairing,
  PairingAction,
  PairingBook,
  PairingConfig,
  PairingRefusal,
} from '../../../src/pairing/api.js';
import { callPairingOf, createPairingBook, reducePairing } from '../../../src/pairing/index.js';
import type { Settlement } from '../../../src/reconcile/api.js';
import type {
  CardFacts,
  CodeIssueCheck,
  RequestAction,
  RequestBook,
  RequestEntry,
  RequestRefusal,
} from '../../../src/requests/api.js';
import {
  checkCodeIssue,
  createRequestBook,
  findRequest,
  isLineRequestEntry,
  reduceRequests,
} from '../../../src/requests/index.js';
import { createFakeScheduler, type FakeScheduler } from '../../../src/testing/index.js';
import { COFFEE, demoCatalog, unwrap } from '../basket/register-harness.js';
import { DEFAULT_ACCEPTANCE_MS, START_MS, must } from './pairing-harness.js';

export { COFFEE };

export type LaneStep = Step<LaneState, LaneRefusal>;
export type RequestStep = Step<RequestBook, RequestRefusal>;
export type RoutedPairingStep = Step<PairingBook, PairingRefusal>;

/**
 * The shopper of these scenarios asks for a quantity of coffee, a request that is bound to a
 * line: the request of an entry is read as one of that kind.
 */
function lineRequestOf(entry: RequestEntry): LineRequest {
  if (!isLineRequestEntry(entry)) {
    throw new Error(`the request ${entry.request.requestId} is not bound to a line`);
  }
  return entry.request;
}

/** The module whose step produced an effect. */
export type Source = 'lane' | 'register' | 'requests' | 'pairing';

/** One thing the router did, in the order it did it. */
export type RouteEntry =
  /** A reducer step, by module and action type, and how it ended. */
  | {
      readonly kind: 'step';
      readonly by: Source;
      readonly action: string;
      readonly outcome: 'applied' | 'ignored' | 'rejected';
    }
  /** An announcement queued for the call that hears it. */
  | {
      readonly kind: 'heard';
      readonly callHandle: CallHandle;
      readonly announcement: Announcement;
      readonly to: AnnouncementTarget;
      readonly by: Source;
      readonly action: string;
    }
  /** An announcement no call hears: no call is linked to its basket, or its call hung up. */
  | {
      readonly kind: 'dropped';
      readonly announcement: Announcement;
      readonly to: AnnouncementTarget;
      readonly by: Source;
      readonly action: string;
    }
  /** A call's link made (`link` set) or removed (`link` null). */
  | {
      readonly kind: 'link';
      readonly callHandle: CallHandle;
      readonly link: CallLink | null;
      readonly by: Source;
      readonly action: string;
    };

export type Heard = Extract<RouteEntry, { readonly kind: 'heard' }>;
export type Said = Extract<RouteEntry, { readonly kind: 'heard' | 'dropped' }>;

/** What a coffee card shows besides the line: no offer applies to coffee. */
const COFFEE_FACTS: CardFacts = { itemName: 'Instant coffee', offerDiscountPaise: null };

/** Fails unless the step was applied, naming the refusal when there was one. */
export function expectStepApplied<S, R>(step: Step<S, R>, what: string): void {
  if (step.outcome !== 'applied') {
    const reason = step.outcome === 'rejected' ? String(step.reason) : step.outcome;
    throw new Error(`${what} was ${reason}, but it must be applied`);
  }
}

export function stepEffects<S, R>(step: Step<S, R>): readonly Effect[] {
  return step.outcome === 'ignored' ? [] : step.effects;
}

/** The request an announcement is about, or null when it names none. */
export function requestNamedIn(announcement: Announcement): RequestId | null {
  switch (announcement.kind) {
    case 'requestStatus':
      return announcement.request.requestId;
    case 'receiptOutstanding':
    case 'approvedWaiting':
    case 'closeBlocked':
      return announcement.requestId;
    default:
      return null;
  }
}

/** Issue code on the lane is refused with `reason`, and the refusal changes nothing. */
export function expectIssueRefused(
  r: CheckoutRouter,
  lane: LaneLabel,
  reason: PairingRefusal,
  requests?: CodeIssueCheck,
): void {
  const before = r.pairing;
  const step = r.issue(lane, requests);
  expect(step, `Issue code on ${lane}`).toMatchObject({ outcome: 'rejected', reason });
  expect(step.state, 'a refused Issue code changes no pairing').toEqual(before);
  expect(stepEffects(step), 'a refused Issue code has no effect').toEqual([]);
  expect(r.lanePairing(lane).code).toBeNull();
}

function scopeKey(scope: BasketScope): string {
  return `${scope.basketId}|${String(scope.generation)}`;
}

/**
 * Staffed lanes with their request books, and one pairing book for every lane and call, driven
 * the way the server drives them. Time comes from a fake scheduler that starts at `START_MS`.
 */
export class CheckoutRouter {
  readonly scheduler: FakeScheduler = createFakeScheduler(START_MS);
  readonly ids: IdSource;
  readonly random: RandomSource;
  readonly catalog: Catalog = demoCatalog();
  readonly config: PairingConfig = { acceptanceWindowMs: DEFAULT_ACCEPTANCE_MS };
  /** Everything the router did, in order. */
  readonly journal: RouteEntry[] = [];
  /** Every register command a request book asked for, in order. */
  readonly commands: RegisterCommand[] = [];
  readonly #lanes = new Map<LaneLabel, LaneState>();
  /** Every generation's request book, by basket ID and generation. */
  readonly #books = new Map<string, RequestBook>();
  /** Every generation's last basket, by basket ID and generation. */
  readonly #baskets = new Map<string, Basket>();
  readonly #links = new Map<CallHandle, CallLink>();
  readonly #hungUp = new Set<CallHandle>();
  readonly #timers = new Map<string, TimerHandle>();
  #pairing: PairingBook = createPairingBook();

  constructor(seed = 83) {
    this.ids = createIdSource(createSeededRandom(seed));
    this.random = createSeededRandom(seed + 1);
  }

  ctx(): DomainContext {
    return { now: this.scheduler.now(), ids: this.ids, random: this.random };
  }

  /*
   * What the router holds
   */

  get pairing(): PairingBook {
    return this.#pairing;
  }

  basket(lane: LaneLabel): Basket {
    return this.#laneState(lane).basket;
  }

  /** The lane's current basket generation. */
  scope(lane: LaneLabel): BasketScope {
    const { id, generation } = this.basket(lane);
    return { basketId: id, generation };
  }

  /** The request book of a basket generation. */
  bookOf(scope: BasketScope): RequestBook {
    return must(this.#books.get(scopeKey(scope)), `the request book of ${scopeKey(scope)}`);
  }

  /** The request book of the lane's current generation. */
  book(lane: LaneLabel): RequestBook {
    return this.bookOf(this.scope(lane));
  }

  /** A request of a basket generation, open or closed. */
  requestIn(scope: BasketScope, requestId: RequestId): Request {
    return must(findRequest(this.bookOf(scope), requestId), `the request ${requestId}`).request;
  }

  /** The bound line as the last basket of its generation shows it, as a settlement records it. */
  observed(scope: BasketScope, lineId: LineId): RequestObservedLine {
    const basket = must(this.#baskets.get(scopeKey(scope)), `the basket of ${scopeKey(scope)}`);
    const line = must(
      basket.lines.find((candidate) => candidate.lineId === lineId),
      `the line ${lineId}`,
    );
    return {
      revision: basket.revision,
      lineVersion: line.version,
      quantity: line.quantity,
      discountPaise: line.discountPaise,
    };
  }

  lanePairing(lane: LaneLabel): LanePairing {
    return must(this.#pairing.lanes.get(lane), `the pairing of ${lane}`);
  }

  callPairing(callHandle: CallHandle): CallPairing {
    return callPairingOf(this.#pairing, callHandle);
  }

  /** Where the call is linked now, from the link effects performed so far. */
  linkOf(callHandle: CallHandle): CallLink | null {
    return this.#links.get(callHandle) ?? null;
  }

  /** The active line (quantity above zero) of an item on the lane's basket. */
  line(lane: LaneLabel, sku: string): Line {
    return must(
      this.basket(lane).lines.find((line) => line.sku === sku && line.quantity > 0),
      `an active ${sku} line on ${lane}`,
    );
  }

  /*
   * The journal
   */

  /** A position in the journal, to collect what happens from here on. */
  mark(): number {
    return this.journal.length;
  }

  since(mark: number): RouteEntry[] {
    return this.journal.slice(mark);
  }

  /** Every announcement performed since `mark`, heard or dropped. */
  said(mark: number): Said[] {
    return this.since(mark).filter(
      (entry): entry is Said => entry.kind === 'heard' || entry.kind === 'dropped',
    );
  }

  /** What calls heard since `mark`. */
  heard(mark: number): Heard[] {
    return this.since(mark).filter((entry): entry is Heard => entry.kind === 'heard');
  }

  /** What one call heard since `mark`, and the links made or removed for it, in order. */
  callEntries(callHandle: CallHandle, mark: number): RouteEntry[] {
    return this.since(mark).filter(
      (entry) =>
        (entry.kind === 'heard' || entry.kind === 'link') && entry.callHandle === callHandle,
    );
  }

  /** The reducer steps since `mark`, as the module and the action type. */
  steps(mark: number): [Source, string][] {
    return this.since(mark).flatMap((entry) =>
      entry.kind === 'step' ? [[entry.by, entry.action] as [Source, string]] : [],
    );
  }

  /*
   * Lanes and the register
   */

  /** Starts a staffed lane at its first generation, with its request book and its pairing. */
  openLane(lane: LaneLabel): BasketScope {
    const started = startLane({ mode: 'staffed', lane }, this.ctx());
    this.#setLane(lane, started.state);
    this.#perform(started.effects, 'lane', 'start');
    const scope = this.scope(lane);
    this.#books.set(scopeKey(scope), createRequestBook(scope));
    expectStepApplied(this.pair({ type: 'laneOpened', lane, ...scope }), `Opening ${lane}`);
    return scope;
  }

  ready(lane: LaneLabel): LaneStep {
    return this.#laneStep(lane, {
      type: 'ready',
      generation: this.basket(lane).generation,
      openRequest: this.#openRequest(lane),
    });
  }

  /**
   * End, routed in the stated order: the lane step; for End from SCANNING the request book's
   * `terminate` (`laneCancelled`); then pairing's `basketClosed` naming the generation End closed.
   */
  end(lane: LaneLabel): LaneStep {
    const before = this.basket(lane);
    const closed = this.scope(lane);
    const step = this.#laneStep(lane, {
      type: 'end',
      generation: closed.generation,
      openRequest: this.#openRequest(lane),
    });
    if (step.outcome === 'applied') {
      if (before.state === 'SCANNING') {
        this.request(closed, { type: 'terminate', reason: 'laneCancelled' });
      }
      this.pair({ type: 'basketClosed', lane, ...closed });
    }
    return step;
  }

  /**
   * Reset, routed in the stated order: the lane step; the old generation's request book's
   * `terminate` (`laneReset`); then pairing's `laneReset` naming the generation Reset started.
   */
  reset(lane: LaneLabel): LaneStep {
    const old = this.scope(lane);
    const step = this.#laneStep(lane, { type: 'reset', generation: old.generation });
    if (step.outcome === 'applied') {
      const next = this.scope(lane);
      this.#books.set(scopeKey(next), createRequestBook(next));
      this.request(old, { type: 'terminate', reason: 'laneReset' });
      this.pair({ type: 'laneReset', lane, ...next });
    }
    return step;
  }

  /** Runs a register command on the lane's basket and performs its effects. */
  tryCommand(lane: LaneLabel, command: RegisterCommand): Result<CommandApplied, CommandRejection> {
    const result = applyCommand(this.basket(lane), command, this.catalog, this.ctx());
    if (result.ok) {
      this.#setLane(lane, { ...this.#laneState(lane), basket: result.value.basket });
      this.#perform(result.value.effects, 'register', command.type);
    }
    return result;
  }

  command(lane: LaneLabel, command: RegisterCommand, what: string): CommandApplied {
    return unwrap(this.tryCommand(lane, command), what);
  }

  /** The scope of a new cashier command on the lane's current generation. */
  cashierScope(lane: LaneLabel): CommandScope {
    return { commandId: this.ids.commandId(), ...this.scope(lane), requestId: null };
  }

  loadSample(lane: LaneLabel): void {
    this.command(
      lane,
      { type: 'LoadSample', ...this.cashierScope(lane) },
      `Load sample on ${lane}`,
    );
  }

  /** The cashier sets an item's quantity by hand. */
  setQuantity(lane: LaneLabel, sku: string, absoluteQuantity: number): void {
    const line = this.line(lane, sku);
    this.command(
      lane,
      {
        type: 'SetQuantity',
        ...this.cashierScope(lane),
        lineId: line.lineId,
        expectedLineVersion: line.version,
        absoluteQuantity,
      },
      `Setting ${sku} to ${String(absoluteQuantity)} on ${lane}`,
    );
  }

  /*
   * Requests
   */

  /** Runs a request action on the book of a basket generation and performs its effects. */
  request(scope: BasketScope, action: RequestAction): RequestStep {
    const step = reduceRequests(this.bookOf(scope), action, this.ctx());
    this.#books.set(scopeKey(scope), step.state);
    this.#record('requests', action.type, step);
    this.#perform(stepEffects(step), 'requests', action.type);
    return step;
  }

  /**
   * The shopper asks for coffee at an absolute quantity: a draft read back, then the consent
   * gate's submit after a fresh 1. Returns the request, QUEUED.
   */
  requestCoffee(lane: LaneLabel, quantity: number): LineRequest {
    const scope = this.scope(lane);
    const line = this.line(lane, COFFEE);
    expectStepApplied(
      this.request(scope, {
        type: 'draft',
        line,
        proposal: { kind: 'setQuantity', quantity },
        facts: COFFEE_FACTS,
        basketState: this.basket(lane).state,
      }),
      'The draft',
    );
    const { draftId } = must(this.bookOf(scope).draft, 'the draft').draft;
    expectStepApplied(
      this.request(scope, { type: 'submit', draftId, line, basketState: this.basket(lane).state }),
      'The submit',
    );
    return lineRequestOf(must(this.bookOf(scope).open, 'the open request'));
  }

  /** The register rendered the card of the lane's open request. */
  receipt(lane: LaneLabel): void {
    const scope = this.scope(lane);
    const { requestId } = must(this.bookOf(scope).open, 'an open request').request;
    expectStepApplied(this.request(scope, { type: 'receipt', requestId }), 'The receipt');
  }

  /** The cashier approves the lane's open request. Returns the one register command it asks for. */
  approve(lane: LaneLabel): RegisterCommand {
    const scope = this.scope(lane);
    const open = lineRequestOf(must(this.bookOf(scope).open, 'an open request'));
    const bound = must(
      this.basket(lane).lines.find((line) => line.lineId === open.lineId),
      'the bound line',
    );
    const asked = this.commands.length;
    expectStepApplied(
      this.request(scope, {
        type: 'approve',
        requestId: open.requestId,
        expectedVersion: open.version,
        line: bound,
      }),
      'The approval',
    );
    expect(this.commands.length, 'one register command for one approval').toBe(asked + 1);
    return must(this.commands[asked], 'the approved command');
  }

  /** A reconcile verdict for a request of a basket generation, which the book must accept. */
  settle(scope: BasketScope, requestId: RequestId, settlement: Settlement): void {
    expectStepApplied(
      this.request(scope, { type: 'settle', requestId, settlement }),
      `The ${settlement.verdict} settlement`,
    );
  }

  /*
   * Pairing
   */

  /** Runs a pairing action and performs its effects. */
  pair(action: PairingAction): RoutedPairingStep {
    const step = reducePairing(this.#pairing, action, this.config, this.ctx());
    this.#pairing = step.state;
    this.#record('pairing', action.type, step);
    this.#perform(stepEffects(step), 'pairing', action.type);
    return step;
  }

  /** What the server passes with Issue code: `checkCodeIssue` of the lane's current request book. */
  check(lane: LaneLabel): CodeIssueCheck {
    return checkCodeIssue(this.book(lane));
  }

  /** The cashier's Issue code on the lane's current generation, with the lane's own check. */
  issue(lane: LaneLabel, requests: CodeIssueCheck = this.check(lane)): RoutedPairingStep {
    return this.pair({
      type: 'issueCode',
      lane,
      generation: this.basket(lane).generation,
      requests,
    });
  }

  /** Issues a code that must be accepted, and returns it. */
  code(lane: LaneLabel): string {
    expectStepApplied(this.issue(lane), `Issuing a code on ${lane}`);
    return PairingCodeSchema.parse(this.lanePairing(lane).code);
  }

  /**
   * A call enters the code and holds the reservation, confirms the store and lane, and the
   * cashier accepts it: the call is linked to the lane's current generation and hears so.
   */
  join(lane: LaneLabel, callHandle: CallHandle, code: string): void {
    expectStepApplied(this.pair({ type: 'enterCode', callHandle, code }), 'The code entry');
    expect(this.callPairing(callHandle)).toMatchObject({ state: 'reserved', lane });
    expectStepApplied(this.pair({ type: 'shopperConfirm', callHandle }), 'The confirmation');
    const { generation, offerId } = this.lanePairing(lane);
    const accepted = this.mark();
    expectStepApplied(
      this.pair({
        type: 'cashierAccept',
        lane,
        generation,
        offerId: must(offerId, `an offer on ${lane}`),
      }),
      'The cashier acceptance',
    );
    expect(this.linkOf(callHandle), `the link of ${callHandle}`).toEqual({
      lane,
      ...this.scope(lane),
    });
    expect(
      this.heard(accepted).filter((entry) => entry.callHandle === callHandle),
      `what ${callHandle} hears when the cashier accepts`,
    ).toMatchObject([{ announcement: { kind: 'pairingLinked' } }]);
  }

  /** Pairs a call with the lane's current generation through a new code. */
  link(lane: LaneLabel, callHandle: CallHandle): void {
    this.join(lane, callHandle, this.code(lane));
  }

  /**
   * A hang-up, routed in the stated order: the call drops, the request book of the generation it
   * was linked to gets `terminate` (`callEnded`), then pairing gets `callEnded`. The call hears
   * nothing more.
   */
  hangUp(callHandle: CallHandle): void {
    const link = this.callDrops(callHandle);
    if (link !== null) this.bookHearsHangUp(link);
    this.pairingHearsHangUp(callHandle);
  }

  /**
   * The call's line drops, and from now on it hears nothing. Returns where it was linked, or null.
   * The request book and pairing hear of it only through `bookHearsHangUp` and
   * `pairingHearsHangUp`, so a test can deliver the two in either order, or one of them never.
   */
  callDrops(callHandle: CallHandle): CallLink | null {
    this.#hungUp.add(callHandle);
    return this.linkOf(callHandle);
  }

  /** The request book of the generation a dropped call was linked to hears that the call ended. */
  bookHearsHangUp(link: CallLink): RequestStep {
    return this.request(link, { type: 'terminate', reason: 'callEnded' });
  }

  /** Pairing hears that a call ended. */
  pairingHearsHangUp(callHandle: CallHandle): RoutedPairingStep {
    return this.pair({ type: 'callEnded', callHandle });
  }

  /*
   * Routing
   */

  #laneState(lane: LaneLabel): LaneState {
    return must(this.#lanes.get(lane), `the lane ${lane}`);
  }

  #setLane(lane: LaneLabel, state: LaneState): void {
    this.#lanes.set(lane, state);
    const { id, generation } = state.basket;
    this.#baskets.set(scopeKey({ basketId: id, generation }), state.basket);
  }

  #laneStep(lane: LaneLabel, action: LaneAction): LaneStep {
    const step = reduceLane(this.#laneState(lane), action, this.ctx());
    // A refused lane step's state is kept: a lane records a blocked Ready or End in it.
    this.#setLane(lane, step.state);
    this.#record('lane', action.type, step);
    this.#perform(stepEffects(step), 'lane', action.type);
    return step;
  }

  #openRequest(lane: LaneLabel): RequestId | null {
    return this.book(lane).open?.request.requestId ?? null;
  }

  #record<S, R>(by: Source, action: string, step: Step<S, R>): void {
    this.journal.push({ kind: 'step', by, action, outcome: step.outcome });
  }

  #perform(effects: readonly Effect[], by: Source, action: string): void {
    for (const effect of effects) {
      switch (effect.type) {
        case 'announce':
          this.#announce(effect.to, effect.announcement, by, action);
          break;
        case 'link':
          if (effect.link === null) this.#links.delete(effect.callHandle);
          else this.#links.set(effect.callHandle, effect.link);
          this.journal.push({
            kind: 'link',
            callHandle: effect.callHandle,
            link: effect.link,
            by,
            action,
          });
          break;
        case 'startTimer':
          this.#start(effect.timer, effect.delayMs);
          break;
        case 'cancelTimer':
          this.#cancel(effect.timer);
          break;
        case 'command':
          this.commands.push(effect.command);
          break;
        case 'publish':
        case 'card':
        case 'pairingScreen':
          break;
      }
    }
  }

  #announce(to: AnnouncementTarget, announcement: Announcement, by: Source, action: string): void {
    const callHandle = to.kind === 'call' ? to.callHandle : this.#linkedTo(to);
    if (callHandle === null || this.#hungUp.has(callHandle)) {
      this.journal.push({ kind: 'dropped', announcement, to, by, action });
    } else {
      this.journal.push({ kind: 'heard', callHandle, announcement, to, by, action });
    }
  }

  /** The call linked to a basket generation now. A basket has one active call at most. */
  #linkedTo(scope: BasketScope): CallHandle | null {
    const calls = [...this.#links]
      .filter(
        ([, link]) => link.basketId === scope.basketId && link.generation === scope.generation,
      )
      .map(([callHandle]) => callHandle);
    expect(calls.length, 'calls linked to one basket generation').toBeLessThanOrEqual(1);
    return calls[0] ?? null;
  }

  #start(timer: DomainTimer, delayMs: number): void {
    const fire = this.#deadlineOf(timer);
    const key = timerKey(timer);
    this.#timers.get(key)?.cancel();
    this.#timers.set(
      key,
      this.scheduler.schedule(delayMs, () => {
        this.#timers.delete(key);
        fire();
      }),
    );
  }

  /** What a timer's firing does: a deadline action for the module that started it. */
  #deadlineOf(timer: DomainTimer): () => void {
    switch (timer.kind) {
      case 'request':
      case 'draft': {
        const scoped = timer;
        return () => {
          this.request(scoped, { type: 'deadline', timer: scoped });
        };
      }
      case 'pairing': {
        const pairingTimer = timer;
        return () => {
          this.pair({ type: 'deadline', timer: pairingTimer });
        };
      }
      case 'source':
        throw new Error('No step here starts a source timer');
    }
  }

  #cancel(timer: DomainTimer): void {
    const key = timerKey(timer);
    this.#timers.get(key)?.cancel();
    this.#timers.delete(key);
  }
}
