/*
 * Helpers for the specification of the two kinds of request that change no line of the bill: an
 * item of the store to be added, and a topic for the cashier, alone or about a line.
 *
 * `Checkout` stands in for the server around one staffed basket with the sample loaded. The
 * register is the in-memory register of the command specification behind the fault-injecting one,
 * every write runs through the real serial executor and ledger, requests go through the requests
 * reducer, and Ready, End and Reset through the lane reducer. Its timers run on the fake scheduler.
 *
 * It reconciles where the server does: inside the executor's onRecorded hook after every write of
 * the request's generation, and when the open request turns UNCERTAIN. A settlement goes to the
 * requests reducer, which must accept it. Every request, card and event is checked against the
 * contracts, and every verdict against the rules that hold in any scenario: a topic is never
 * settled, a stale source settles nothing, what was observed is the item as the snapshot shows it,
 * and only an active line with exactly the quantity asked for, in a snapshot later than the
 * request, verifies an addition.
 */
import {
  BasketSchema,
  isAddition,
  isTopic,
  type AddItemRequest,
  type Basket,
  type CommandId,
  type Line,
  type LineId,
  type LineTopic,
  type Request,
  type RequestCard,
  type RequestId,
  type RequestObservedItem,
  type RequestStatus,
  type RequestTopic,
  type SourceHealth,
} from '@hear-my-cart/contracts';
import { expect } from 'vitest';

import { closeBasket } from '../../../src/basket/index.js';
import type { RegisterCommand } from '../../../src/commands/api.js';
import {
  timerKey,
  type Announcement,
  type AnnouncementTarget,
  type BasketScope,
  type Effect,
} from '../../../src/effects.js';
import type {
  CommandExecutor,
  CommandLedger,
  LedgerRecord,
  RegisterPort,
  SerialQueue,
} from '../../../src/executor/api.js';
import { createExecutor, createLedger, createSerialQueue } from '../../../src/executor/index.js';
import type { TimerHandle } from '../../../src/kernel/index.js';
import type { LaneAction } from '../../../src/lane/api.js';
import { reduceLane } from '../../../src/lane/index.js';
import type { ReconcileInput, Verdict } from '../../../src/reconcile/api.js';
import { reconcile } from '../../../src/reconcile/index.js';
import type {
  ItemFacts,
  ItemNow,
  RequestAction,
  RequestBook,
  RequestEntry,
  TerminateReason,
} from '../../../src/requests/api.js';
import {
  cardFor,
  createRequestBook,
  findRequest,
  isAddItemEntry,
  isLineBoundDraftEntry,
  isAddItemDraftEntry,
  isLineBoundEntry,
  reduceRequests,
} from '../../../src/requests/index.js';
import {
  createFaultyRegister,
  type Fault,
  type FaultyRegister,
} from '../../../src/testing/index.js';
import { FILTER_COFFEE } from '../basket/register-harness.js';
import {
  BREAD,
  COFFEE,
  RICE,
  RegisterBench,
  TEA,
  announcesIn,
  commandsIn,
  deepCopy,
  effectsOf,
  gate,
  must,
  publishedIn,
  settle as settleTurns,
  track,
  unwrap,
  type InMemoryRegister,
  type Tracked,
} from '../commands/command-harness.js';
import {
  closeBlockedIn,
  expectApplied,
  stateChangesIn,
  type LaneStep,
  type RequestStep,
} from '../lane/lane-harness.js';
import {
  losingRequestWrites,
  nextGenerationCopy,
  otherBasketCopy,
  staleCopy,
} from '../reconcile/reconcile-harness.js';
import {
  announcedStatuses,
  announcementsIn,
  cardsIn,
  expectNoChange,
  expectValidBook,
  expectValidEffects,
  factsOf,
  publishedChanges,
  reasonOf,
  receiptNotices,
  type UnapprovedStatus,
} from '../requests/request-harness.js';

export {
  BREAD,
  COFFEE,
  FILTER_COFFEE,
  RICE,
  TEA,
  announcedStatuses,
  announcementsIn,
  announcesIn,
  cardsIn,
  closeBlockedIn,
  commandsIn,
  deepCopy,
  effectsOf,
  expectApplied,
  expectNoChange,
  gate,
  losingRequestWrites,
  must,
  nextGenerationCopy,
  otherBasketCopy,
  publishedChanges,
  publishedIn,
  reasonOf,
  receiptNotices,
  staleCopy,
  stateChangesIn,
};
export type { RequestStep, Tracked, UnapprovedStatus };

/*
 * What a shopper asks for
 */

/** The nine topics, as the specification lists them. */
export const NINE_TOPICS = [
  'itemQuestion',
  'itemReplacement',
  'itemNotInStore',
  'bag',
  'packingHelp',
  'payment',
  'receipt',
  'wait',
  'talk',
] as const satisfies readonly RequestTopic[];

/** The two topics that may name an item of the bill. */
export const TOPICS_WITH_AN_ITEM = [
  'itemQuestion',
  'itemReplacement',
] as const satisfies readonly LineTopic[];

export interface AdditionAsk {
  readonly name: string;
  readonly kind: 'addition';
  readonly sku: string;
  readonly quantity: number;
}

export interface TopicAsk {
  readonly name: string;
  readonly kind: 'topic';
  readonly topic: RequestTopic;
}

export interface LineTopicAsk {
  readonly name: string;
  readonly kind: 'lineTopic';
  readonly topic: LineTopic;
  readonly sku: string;
}

export type Ask = AdditionAsk | TopicAsk | LineTopicAsk;

/** Asks for an item of the store; filter coffee is the one that the sample does not hold. */
export function addition(quantity = 1, sku = FILTER_COFFEE): AdditionAsk {
  return { name: `an addition of ${String(quantity)} ${sku}`, kind: 'addition', sku, quantity };
}

export function topicAlone(topic: RequestTopic): TopicAsk {
  return { name: `the topic ${topic} alone`, kind: 'topic', topic };
}

export function topicAbout(topic: LineTopic, sku = TEA): LineTopicAsk {
  return { name: `the topic ${topic} about ${sku}`, kind: 'lineTopic', topic, sku };
}

/** Every topic alone, and the two that may have an item also with one. */
export const EVERY_TOPIC: readonly (TopicAsk | LineTopicAsk)[] = [
  ...NINE_TOPICS.map((topic) => topicAlone(topic)),
  ...TOPICS_WITH_AN_ITEM.map((topic) => topicAbout(topic)),
];

/** An addition and every topic. */
export const EVERY_ASK: readonly Ask[] = [addition(), ...EVERY_TOPIC];

export const UNAPPROVED: readonly UnapprovedStatus[] = ['QUEUED', 'DELIVERED', 'DISCUSS'];
export const APPROVED = ['APPROVED_PENDING', 'UNCERTAIN'] as const;

/** The statuses a request passes through to reach an unapproved open status. */
export const STATUSES_TO: Readonly<Record<UnapprovedStatus, readonly RequestStatus[]>> = {
  QUEUED: ['QUEUED'],
  DELIVERED: ['QUEUED', 'DELIVERED'],
  DISCUSS: ['QUEUED', 'DELIVERED', 'DISCUSS'],
};

/*
 * Reading a basket
 */

/** The active lines (quantity above zero) of an item in a basket. */
export function activeLines(basket: Basket, sku: string): Line[] {
  return basket.lines.filter((line) => line.sku === sku && line.quantity > 0);
}

/** An item as a snapshot shows it: its active line or null, with the snapshot's revision. */
export function itemIn(snapshot: Basket, sku: string): RequestObservedItem {
  const line = activeLines(snapshot, sku)[0];
  return {
    revision: snapshot.revision,
    activeLine:
      line === undefined
        ? null
        : {
            lineId: line.lineId,
            lineVersion: line.version,
            quantity: line.quantity,
            discountPaise: line.discountPaise,
          },
  };
}

/** Whether an announcement is about this request. */
function isAbout(announcement: Announcement, requestId: RequestId): boolean {
  switch (announcement.kind) {
    case 'requestStatus':
      return announcement.request.requestId === requestId;
    case 'receiptOutstanding':
    case 'approvedWaiting':
    case 'closeBlocked':
      return announcement.requestId === requestId;
    default:
      return false;
  }
}

export interface VerdictRecord {
  readonly requestId: RequestId;
  readonly status: RequestStatus;
  readonly snapshot: Basket;
  readonly verdict: Verdict;
}

export interface Heard {
  readonly at: number;
  readonly announcement: Announcement;
}

export interface CheckoutOptions {
  /** The port behind the fault-injecting register; the in-memory register by default. */
  readonly port?: (register: InMemoryRegister) => RegisterPort;
  readonly seed?: number;
}

/** One staffed checkout with the sample on its bill: coffee 2, rice 1, bread 1, tea 1. */
export class Checkout {
  readonly bench: RegisterBench;
  readonly faulty: FaultyRegister;
  readonly queue: SerialQueue = createSerialQueue();
  readonly ledger: CommandLedger = createLedger();
  readonly executor: CommandExecutor;
  /** Every request step, in order, with the time it ran. */
  readonly log: {
    readonly at: number;
    readonly action: RequestAction;
    readonly step: RequestStep;
  }[] = [];
  /** Every reconcile call, in order. */
  readonly verdicts: VerdictRecord[] = [];
  /** Every register command the requests reducer emitted, in order. */
  readonly emitted: RegisterCommand[] = [];
  /** The source health given with every snapshot. */
  sourceHealth: SourceHealth = 'live';
  #book: RequestBook;
  /** The last basket of the book's generation, once a Reset replaced it on the register. */
  #kept: Basket | null = null;
  #blockAnnouncedFor: RequestId | null = null;
  #view: (basket: Basket) => Basket = (basket) => basket;
  #reconcileOnWrite = true;
  #holding = false;
  readonly #sent = new Set<CommandId>();
  readonly #timers = new Map<string, TimerHandle>();
  readonly #errors: unknown[] = [];

  constructor(options: CheckoutOptions = {}) {
    this.bench = new RegisterBench({ seed: options.seed ?? 83 });
    const inner = options.port?.(this.bench.register) ?? this.bench.register;
    this.faulty = createFaultyRegister({ inner, scheduler: this.bench.scheduler });
    this.executor = createExecutor({ port: this.faulty, queue: this.queue, ledger: this.ledger });
    this.#book = createRequestBook(this.bench.scope());
  }

  get book(): RequestBook {
    return this.#book;
  }

  /** The register's basket now. */
  get basket(): Basket {
    return this.bench.basket;
  }

  get now(): number {
    return this.bench.scheduler.now();
  }

  /** The generation the request book belongs to. */
  get scope(): BasketScope {
    return { basketId: this.#book.basketId, generation: this.#book.generation };
  }

  /** Where an announcement to this book's call goes. */
  get target(): AnnouncementTarget {
    return { kind: 'basket', ...this.scope };
  }

  /** The active line of an item, which the test expects to be there. */
  line(sku: string): Line {
    return this.bench.line(sku);
  }

  lineById(lineId: LineId): Line {
    return this.bench.lineById(lineId);
  }

  activeLines(sku: string): Line[] {
    return activeLines(this.basket, sku);
  }

  /** What the register shows now of an item of the store. */
  itemNow(sku: string): ItemNow {
    return { activeLine: this.activeLines(sku)[0] ?? null, revision: this.basket.revision };
  }

  /** What the catalog says of an item, or null when it does not list it. */
  itemFacts(sku: string): ItemFacts | null {
    const item = this.bench.catalog.item(sku);
    if (item === null) return null;
    return { itemName: item.name, size: item.size, unitPricePaise: item.unitPricePaise };
  }

  entry(requestId: RequestId): RequestEntry {
    return must(findRequest(this.#book, requestId), `the request ${requestId}`);
  }

  request(requestId: RequestId): Request {
    return this.entry(requestId).request;
  }

  addition(requestId: RequestId): AddItemRequest {
    const request = this.request(requestId);
    if (!isAddition(request)) throw new Error(`The request ${requestId} is no addition`);
    return request;
  }

  status(requestId: RequestId): RequestStatus {
    return this.request(requestId).status;
  }

  card(requestId: RequestId): RequestCard {
    return cardFor(this.entry(requestId));
  }

  /*
   * The request book
   */

  /** Runs one request action at the scheduler's time and performs its effects. */
  dispatch(action: RequestAction): RequestStep {
    const before = this.#book;
    const copy = deepCopy(before);
    const at = this.now;
    const step = reduceRequests(before, action, this.bench.ctx());
    expect(before, 'the requests reducer never changes the book it is given').toEqual(copy);
    this.log.push({ at, action, step });
    this.#book = step.state;
    expectValidBook(step.state, this.scope);
    const effects = effectsOf(step);
    expectValidEffects(effects, at);
    this.bench.recorder.recordEffects(effects);
    this.#perform(effects);
    const { open } = this.#book;
    if (open?.request.status === 'UNCERTAIN' && before.open?.request.status !== 'UNCERTAIN') {
      this.#reconcile(open);
    }
    return step;
  }

  draft(ask: Ask): RequestStep {
    const basketState = this.basket.state;
    switch (ask.kind) {
      case 'addition': {
        const { sku, quantity } = ask;
        return this.dispatch({
          type: 'draft',
          item: this.itemNow(sku),
          proposal: { kind: 'addItem', sku, variant: 'std', quantity },
          facts: this.itemFacts(sku),
          basketState,
        });
      }
      case 'topic':
        return this.dispatch({
          type: 'draft',
          proposal: { kind: 'topic', topic: ask.topic },
          basketState,
        });
      case 'lineTopic':
        return this.dispatch({
          type: 'draft',
          line: this.line(ask.sku),
          proposal: { kind: 'topic', topic: ask.topic },
          facts: factsOf(ask.sku),
          basketState,
        });
    }
  }

  /** The consent gate accepted the stored draft: it is sent with its target as it stands now. */
  submit(): RequestStep {
    const entry = must(this.#book.draft, 'the stored draft');
    const { draftId } = entry.draft;
    const basketState = this.basket.state;
    if (isAddItemDraftEntry(entry)) {
      const item = this.itemNow(entry.draft.sku);
      return this.dispatch({ type: 'submit', draftId, item, basketState });
    }
    if (isLineBoundDraftEntry(entry)) {
      const line = this.lineById(entry.draft.lineId);
      return this.dispatch({ type: 'submit', draftId, line, basketState });
    }
    return this.dispatch({ type: 'submit', draftId, basketState });
  }

  /** Drafts and sends a request; returns its ID. */
  send(ask: Ask): RequestId {
    expectApplied(this.draft(ask), `The draft of ${ask.name}`);
    expectApplied(this.submit(), `The submit of ${ask.name}`);
    return must(this.#book.open, 'the open request').request.requestId;
  }

  /** Sends a request and brings it to an unapproved open status. */
  open(ask: Ask, status: UnapprovedStatus = 'DELIVERED'): RequestId {
    const requestId = this.send(ask);
    if (status !== 'QUEUED') expectApplied(this.receipt(requestId), 'The receipt');
    if (status === 'DISCUSS') expectApplied(this.discuss(requestId), 'Check with shopper');
    expect(this.status(requestId)).toBe(status);
    return requestId;
  }

  receipt(requestId: RequestId): RequestStep {
    return this.dispatch({ type: 'receipt', requestId });
  }

  discuss(requestId: RequestId, expectedVersion = this.request(requestId).version): RequestStep {
    return this.dispatch({ type: 'discuss', requestId, expectedVersion });
  }

  decline(requestId: RequestId, expectedVersion = this.request(requestId).version): RequestStep {
    return this.dispatch({ type: 'decline', requestId, expectedVersion });
  }

  /** "Done" on a topic; "Reviewed, no change" on a review. */
  done(requestId: RequestId, expectedVersion = this.request(requestId).version): RequestStep {
    return this.dispatch({ type: 'closeReview', requestId, expectedVersion });
  }

  withdraw(requestId: RequestId, expectedVersion = this.request(requestId).version): RequestStep {
    return this.dispatch({ type: 'withdraw', requestId, expectedVersion });
  }

  /** The approval of a request with what the register shows of its target now. */
  approval(requestId: RequestId, expectedVersion: number): RequestAction {
    const entry = this.entry(requestId);
    if (isAddItemEntry(entry)) {
      const item = this.itemNow(entry.request.sku);
      return { type: 'approve', requestId, expectedVersion, item };
    }
    if (isLineBoundEntry(entry)) {
      const line = this.lineById(entry.request.lineId);
      return { type: 'approve', requestId, expectedVersion, line };
    }
    return { type: 'approve', requestId, expectedVersion };
  }

  approve(requestId: RequestId, expectedVersion = this.request(requestId).version): RequestStep {
    return this.dispatch(this.approval(requestId, expectedVersion));
  }

  /** Approves an addition and returns its one command, which has been sent. */
  approved(requestId: RequestId): RegisterCommand {
    const step = this.approve(requestId);
    expectApplied(step, 'The approval');
    const commands = commandsIn(effectsOf(step));
    expect(commands, 'an approval emits exactly one command').toHaveLength(1);
    return must(commands[0], 'the approved command');
  }

  /** Approves an addition and keeps its command for the test to send with `perform`. */
  approvedButHeld(requestId: RequestId): RegisterCommand {
    this.#holding = true;
    try {
      return this.approved(requestId);
    } finally {
      this.#holding = false;
    }
  }

  /** An approval whose command, if it makes one, is kept for the test to send with `perform`. */
  approveHeld(requestId: RequestId, expectedVersion: number): RequestStep {
    this.#holding = true;
    try {
      return this.approve(requestId, expectedVersion);
    } finally {
      this.#holding = false;
    }
  }

  /** An approval, made against this version, is refused: no effect, and the book as it was. */
  expectApprovalRefused(requestId: RequestId, expectedVersion?: number): RequestStep {
    const before = this.#book;
    const step = this.approve(requestId, expectedVersion);
    expect(step.outcome, 'the approval').toBe('rejected');
    expectNoChange(step, before, 'The approval');
    return step;
  }

  terminate(reason: TerminateReason): RequestStep {
    return this.dispatch({ type: 'terminate', reason });
  }

  /*
   * The register
   */

  /** Sends one write through the executor and reconciles once it is recorded. */
  perform(command: RegisterCommand): Tracked<LedgerRecord> {
    expect(this.#sent.has(command.commandId), 'the server sends a command once').toBe(false);
    this.#sent.add(command.commandId);
    const promise = this.executor.execute(command, () => {
      try {
        const { open } = this.#book;
        const { basketId, generation } = this.scope;
        const own = command.basketId === basketId && command.generation === generation;
        if (open !== null && own && this.#reconcileOnWrite) this.#reconcile(open);
      } catch (error: unknown) {
        this.#errors.push(error);
      }
    });
    void promise.catch((error: unknown) => {
      this.#errors.push(error);
    });
    return track(promise);
  }

  wasSent(command: RegisterCommand): boolean {
    return this.#sent.has(command.commandId);
  }

  /** The cashier scans an item by hand. */
  async scan(sku: string): Promise<void> {
    this.perform(this.bench.scan(sku));
    await this.settle();
  }

  /** The cashier sets the quantity of an item's active line by hand; zero removes it. */
  async setByHand(sku: string, quantity: number): Promise<void> {
    this.perform(this.bench.setQuantity(this.line(sku), quantity));
    await this.settle();
  }

  async offerByHand(): Promise<void> {
    this.perform(this.bench.riceOffer(this.line(RICE)));
    await this.settle();
  }

  /** Several writes of the cashier that reach the request as one snapshot, after the last. */
  async asOneSnapshot(writes: () => Promise<void>): Promise<void> {
    await this.unseen(writes);
    this.reconcileOpen();
  }

  /** Writes that no snapshot has told the request about yet. */
  async unseen(writes: () => Promise<void>): Promise<void> {
    this.#reconcileOnWrite = false;
    try {
      await writes();
    } finally {
      this.#reconcileOnWrite = true;
    }
  }

  setFault(fault: Fault): void {
    this.faulty.setFault(fault);
  }

  /** The writes for a request that reached the register, whatever became of them. */
  writesFor(requestId: RequestId): RegisterCommand[] {
    return this.faulty.received.filter((command) => command.requestId === requestId);
  }

  /** The writes of an addition that took effect, read from the numbered events of the register. */
  appliedAdditions(): CommandId[] {
    return this.bench.recorder.events.flatMap((event) =>
      event.kind === 'lineChanged' && event.payload.cause === 'addItem'
        ? [event.payload.commandId]
        : [],
    );
  }

  /*
   * Reconciliation
   */

  /** From now on the server's copy of the register is this view of it. */
  viewAs(view: (basket: Basket) => Basket): void {
    this.#view = view;
  }

  viewLive(): void {
    this.#view = (basket) => basket;
  }

  reconcileOpen(snapshot?: Basket): Verdict {
    return this.#reconcile(must(this.#book.open, 'an open request'), snapshot);
  }

  reconcileRequest(requestId: RequestId, snapshot?: Basket): Verdict {
    return this.#reconcile(this.entry(requestId), snapshot);
  }

  /*
   * The lane
   */

  ready(): LaneStep {
    return this.#lane({
      type: 'ready',
      generation: this.basket.generation,
      openRequest: this.#book.open?.request.requestId ?? null,
    });
  }

  /** End; from SCANNING it cancels the lane, and the request book hears so. */
  end(): LaneStep {
    const from = this.basket.state;
    const step = this.#lane({
      type: 'end',
      generation: this.basket.generation,
      openRequest: this.#book.open?.request.requestId ?? null,
    });
    if (step.outcome === 'applied' && from === 'SCANNING') this.terminate('laneCancelled');
    return step;
  }

  /**
   * Reset: the register moves to the next generation. The request book stays the one of the old
   * generation, hears of the reset, and is reconciled from the last basket of that generation.
   */
  reset(): LaneStep {
    this.#kept = unwrap(closeBasket(this.basket, 'laneReset'), 'Closing the basket').basket;
    const step = this.#lane({ type: 'reset', generation: this.basket.generation });
    expectApplied(step, 'Reset');
    this.terminate('laneReset');
    return step;
  }

  /*
   * Time
   */

  async settle(): Promise<void> {
    await settleTurns();
    this.#rethrow();
  }

  async advanceBy(ms: number): Promise<void> {
    await this.bench.scheduler.advanceByAsync(ms);
    this.#rethrow();
  }

  async advanceTo(at: number): Promise<void> {
    await this.advanceBy(at - this.now);
  }

  /*
   * What happened
   */

  /** A position in the log, to collect what happens from here on. */
  mark(): number {
    return this.log.length;
  }

  effectsSince(mark = 0): Effect[] {
    return this.log.slice(mark).flatMap(({ step }) => [...effectsOf(step)]);
  }

  /** What the call was told about a request since a position in the log, with when. */
  heard(requestId: RequestId, mark = 0): Heard[] {
    return this.log
      .slice(mark)
      .flatMap(({ at, step }) =>
        announcementsIn(effectsOf(step)).flatMap((announcement) =>
          isAbout(announcement, requestId) ? [{ at, announcement }] : [],
        ),
      );
  }

  /** When the call heard that the cashier approved and the register is awaited. */
  waitingNoticesAt(requestId: RequestId): number[] {
    return this.heard(requestId).flatMap(({ at, announcement }) =>
      announcement.kind === 'approvedWaiting' ? [at] : [],
    );
  }

  /** When the call heard that the request reached this status. */
  heardStatusAt(requestId: RequestId, status: RequestStatus): number[] {
    return this.heard(requestId).flatMap(({ at, announcement }) =>
      announcement.kind === 'requestStatus' && announcement.request.status === status ? [at] : [],
    );
  }

  /** The statuses a request moved through, from its numbered events. */
  statusesOf(requestId: RequestId): RequestStatus[] {
    return this.bench.recorder.events.flatMap((event) =>
      event.kind === 'requestChanged' && event.requestId === requestId
        ? [event.payload.request.status]
        : [],
    );
  }

  /**
   * The approved command reached the register once, and neither more reconcile calls, nor every
   * deadline, nor the same command executed again writes it a second time.
   */
  async expectWrittenOnce(requestId: RequestId, command: RegisterCommand): Promise<void> {
    const recorded = must(this.executor.recorded(command.commandId), 'the recorded result');
    for (let call = 0; call < 3; call += 1) this.reconcileRequest(requestId);
    await this.advanceBy(130_000);
    const basket = deepCopy(this.basket);
    expect(await this.executor.execute(command), 'the recorded result again').toEqual(recorded);
    expect(this.basket, 'the basket after the repeated command').toEqual(basket);
    expect(this.faulty.writesFor(command.commandId)).toBe(1);
    expect(this.writesFor(requestId)).toEqual([command]);
    expect(this.emitted.filter((each) => each.requestId === requestId)).toEqual([command]);
  }

  /*
   * Inside
   */

  #lane(action: LaneAction): LaneStep {
    const state = { basket: this.basket, blockAnnouncedFor: this.#blockAnnouncedFor };
    const step = reduceLane(state, action, this.bench.ctx());
    BasketSchema.parse(step.state.basket);
    this.#blockAnnouncedFor = step.state.blockAnnouncedFor;
    this.bench.recorder.recordEffects(effectsOf(step));
    this.bench.register.adopt(step.state.basket);
    return step;
  }

  #perform(effects: readonly Effect[]): void {
    for (const effect of effects) {
      if (effect.type === 'startTimer') {
        const { timer } = effect;
        if (timer.kind !== 'request' && timer.kind !== 'draft') {
          throw new Error(`A request step started a ${timer.kind} timer`);
        }
        const key = timerKey(timer);
        this.#timers.get(key)?.cancel();
        this.#timers.set(
          key,
          this.bench.scheduler.schedule(effect.delayMs, () => {
            this.#timers.delete(key);
            this.dispatch({ type: 'deadline', timer });
          }),
        );
      } else if (effect.type === 'cancelTimer') {
        const key = timerKey(effect.timer);
        this.#timers.get(key)?.cancel();
        this.#timers.delete(key);
      } else if (effect.type === 'command') {
        this.emitted.push(effect.command);
        if (!this.#holding) this.perform(effect.command);
      }
    }
  }

  /** The basket of the book's generation: the register's, or the one kept at Reset. */
  #ownBasket(): Basket {
    const { basketId, generation } = this.scope;
    const current = this.basket;
    if (current.id === basketId && current.generation === generation) return current;
    return must(this.#kept, 'the kept basket of the old generation');
  }

  #reconcile(entry: RequestEntry, given?: Basket): Verdict {
    const snapshot = BasketSchema.parse(given ?? this.#view(this.#ownBasket()));
    const { requestId, status, commandId } = entry.request;
    const input: ReconcileInput = {
      entry,
      snapshot,
      command: commandId === null ? null : this.executor.recorded(commandId),
      sourceHealth: this.sourceHealth,
    };
    const copy = deepCopy(input);
    const verdict = reconcile(input);
    expect(input, 'reconcile never changes its input').toEqual(copy);
    this.#check(input, verdict);
    this.verdicts.push({ requestId, status, snapshot, verdict });
    if (verdict.verdict !== 'pending' && this.#book.open?.request.requestId === requestId) {
      const step = this.dispatch({ type: 'settle', requestId, settlement: verdict });
      expect(step.outcome, `the ${verdict.verdict} verdict is accepted`).toBe('applied');
    }
    return verdict;
  }

  /** The rules every verdict keeps, whatever the scenario. */
  #check(input: ReconcileInput, verdict: Verdict): void {
    const { entry, snapshot } = input;
    if (isTopic(entry.request)) {
      expect(verdict.verdict, 'nothing on the bill settles a topic').toBe('pending');
    }
    if (input.sourceHealth !== 'live' || snapshot.sourceHealth !== 'live') {
      expect(verdict.verdict, 'a stale source settles nothing').toBe('pending');
    }
    if (!isAddItemEntry(entry) || verdict.verdict === 'pending' || verdict.verdict === 'failed') {
      return;
    }
    const { sku, quantity, sentAtRevision } = entry.request;
    expect(verdict.observed, 'the item as the snapshot shows it').toEqual(itemIn(snapshot, sku));
    expect(snapshot.revision, 'a snapshot later than the request').toBeGreaterThan(sentAtRevision);
    const shown = activeLines(snapshot, sku).map((line) => line.quantity);
    if (verdict.verdict === 'verified') expect(shown).toEqual([quantity]);
    else expect(shown).not.toEqual([quantity]);
  }

  #rethrow(): void {
    const first = this.#errors.shift();
    this.#errors.length = 0;
    if (first === undefined) return;
    throw first instanceof Error ? first : new Error('The checkout caught a value, not an error');
  }
}

/*
 * How a request can end
 */

export interface Ending {
  readonly status: RequestStatus;
  readonly how: string;
  readonly run: (checkout: Checkout, requestId: RequestId) => Promise<void>;
}

const SHARED_ENDINGS: readonly Ending[] = [
  {
    status: 'WITHDRAWN',
    how: 'withdrawn by the shopper',
    run: async (c, id) => {
      expectApplied(c.withdraw(id), 'The withdrawal');
      await c.settle();
    },
  },
  {
    status: 'DECLINED',
    how: 'declined by the cashier',
    run: async (c, id) => {
      expectApplied(c.decline(id), 'Decline');
      await c.settle();
    },
  },
  { status: 'EXPIRED', how: 'left alone for 120 seconds', run: (c) => c.advanceBy(120_000) },
  {
    status: 'EXPIRED',
    how: 'ended by the hang-up',
    run: async (c) => {
      expectApplied(c.terminate('callEnded'), 'The hang-up');
      await c.settle();
    },
  },
];

export const TOPIC_ENDINGS: readonly Ending[] = [
  ...SHARED_ENDINGS,
  {
    status: 'REVIEWED_NO_CHANGE',
    how: 'marked as done',
    run: async (c, id) => {
      expectApplied(c.done(id), 'Done');
      await c.settle();
    },
  },
];

/** The endings of an addition of one packet of filter coffee. */
export const ADDITION_ENDINGS: readonly Ending[] = [
  ...SHARED_ENDINGS,
  {
    status: 'VERIFIED',
    how: 'scanned by the cashier',
    run: (c) => c.scan(FILTER_COFFEE),
  },
  {
    status: 'VERIFIED',
    how: 'approved and written',
    run: async (c, id) => {
      c.approved(id);
      await c.settle();
    },
  },
  {
    status: 'STALE',
    how: 'on the bill with another quantity',
    run: (c) =>
      c.asOneSnapshot(async () => {
        await c.scan(FILTER_COFFEE);
        await c.scan(FILTER_COFFEE);
      }),
  },
  {
    status: 'FAILED',
    how: 'approved and rejected by the register',
    run: async (c, id) => {
      c.setFault({ kind: 'reject', rejection: 'amountUnsafe' });
      c.approved(id);
      await c.settle();
    },
  },
];

/** Every way to end every kind of request here. */
export const EVERY_ENDING: readonly {
  readonly name: string;
  readonly ask: Ask;
  readonly ending: Ending;
}[] = EVERY_ASK.flatMap((ask) =>
  (ask.kind === 'addition' ? ADDITION_ENDINGS : TOPIC_ENDINGS).map((ending) => ({
    name: `${ask.name}, ${ending.how}`,
    ask,
    ending,
  })),
);
