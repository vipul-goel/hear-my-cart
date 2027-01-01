/*
 * Helpers for the reconciliation specification.
 *
 * `ServerModel` stands in for the server around one staffed basket generation. The register is the
 * in-memory register of the command specification, reached through the fault-injecting register,
 * and every write, the cashier's own and the approved command alike, runs through the real serial
 * executor and command ledger. The request book is driven through the requests reducer, and the
 * timers it starts run on the fake scheduler, so nothing waits on a real timer.
 *
 * Reconciliation is called where the server calls it: inside the executor's onRecorded hook after
 * every write of the generation, with the basket that write left and the ledger record of the open
 * request's command (null before approval or before a result), when the open request turns
 * UNCERTAIN, with the current basket and record, and when the lane's register source turns live
 * again. A settlement goes to the requests reducer as a settle action, which must accept it; a
 * pending verdict changes nothing. The model sends each command ID to the executor once and never
 * again.
 *
 * The lane's register source is driven through the source health reducer as the server drives it:
 * the register sends a heartbeat every 5 seconds, so the source stays live unless a test stops the
 * heartbeats, and then it turns stale 15 seconds after the last one. Every reconcile call is given
 * the source's health at that moment, as the server gives it.
 *
 * Every request, card and event is checked against the contracts schemas as it is produced, every
 * snapshot reconciled is a valid basket, and every verdict keeps the rules that hold in any
 * scenario: a documented pending reason, a valid failure reason, an observed line that is the
 * bound line as the snapshot shows it, with the snapshot's revision, and no settlement while the
 * given source health or the snapshot's own says stale.
 */
import {
  BasketIdSchema,
  BasketSchema,
  FailedReasonSchema,
  RequestObservedLineSchema,
  VerifiedOriginSchema,
  type Basket,
  type BasketId,
  type CommandId,
  type Line,
  type LineId,
  type LineRequest,
  type RequestId,
  type RequestObservedLine,
  type RequestStatus,
  type SourceHealth,
} from '@hear-my-cart/contracts';
import { expect } from 'vitest';

import type { RegisterCommand } from '../../../src/commands/api.js';
import {
  timerKey,
  type Announcement,
  type AnnouncementTarget,
  type BasketScope,
  type DomainContext,
  type Effect,
  type Step,
} from '../../../src/effects.js';
import type { SourceHealthAction, SourceHealthState } from '../../../src/events/api.js';
import { createSourceHealth, reduceSourceHealth } from '../../../src/events/index.js';
import type {
  CommandExecutor,
  CommandLedger,
  LedgerRecord,
  RegisterPort,
  SerialQueue,
} from '../../../src/executor/api.js';
import { createExecutor, createLedger, createSerialQueue } from '../../../src/executor/index.js';
import {
  createIdSource,
  createSeededRandom,
  type IdSource,
  type RandomSource,
  type TimerHandle,
} from '../../../src/kernel/index.js';
import type { LaneRefusal, LaneState } from '../../../src/lane/api.js';
import { reduceLane } from '../../../src/lane/index.js';
import type {
  Observed,
  PendingReason,
  ReconcileInput,
  Verdict,
} from '../../../src/reconcile/api.js';
import { reconcile } from '../../../src/reconcile/index.js';
import type {
  LineRequestEntry,
  Proposal,
  RequestAction,
  RequestBook,
  RequestEntry,
  RequestRefusal,
} from '../../../src/requests/api.js';
import {
  PRE_APPROVAL_EXPIRY_MS,
  createRequestBook,
  findRequest,
  isLineRequestEntry,
  reduceRequests,
} from '../../../src/requests/index.js';
import {
  createFaultyRegister,
  type FakeScheduler,
  type Fault,
  type FaultyRegister,
} from '../../../src/testing/index.js';
import { fixture, priceOf } from '../basket/register-harness.js';
import {
  BREAD,
  COFFEE,
  RICE,
  RegisterBench,
  TEA,
  commandsIn,
  deepCopy,
  effectsOf,
  must,
  publishedIn,
  settle as settleTurns,
  track,
  type InMemoryRegister,
  type Tracked,
} from '../commands/command-harness.js';
import { HEARTBEAT_EVERY_MS, STALE_AFTER_MS } from '../events/event-harness.js';
import {
  expectApplied,
  expectValidBook,
  expectValidEffects,
  factsOf,
  observedOf,
  type UnapprovedStatus,
} from '../requests/request-harness.js';

export {
  BREAD,
  COFFEE,
  RICE,
  STALE_AFTER_MS,
  TEA,
  commandsIn,
  deepCopy,
  effectsOf,
  expectApplied,
  must,
  priceOf,
  publishedIn,
};
export type { UnapprovedStatus };

export type RequestStep = Step<RequestBook, RequestRefusal>;
export type LaneStep = Step<LaneState, LaneRefusal>;

/** What the shopper asks most often in these scenarios: instant coffee from two packets to one. */
export const CHANGE_TO_ONE: Proposal = { kind: 'setQuantity', quantity: 1 };

/*
 * Snapshots
 */

/** A basket ID that no scenario uses for its own basket. */
export const OTHER_BASKET: BasketId = BasketIdSchema.parse('basket-elsewhere');

/** A copy of a basket as a stale source reports it: only the source health differs. */
export function staleCopy(basket: Basket): Basket {
  return BasketSchema.parse({ ...deepCopy(basket), sourceHealth: 'stale' });
}

/** A copy of a basket under another basket's ID: only the ID differs. */
export function otherBasketCopy(basket: Basket): Basket {
  return BasketSchema.parse({ ...deepCopy(basket), id: OTHER_BASKET });
}

/** A copy of a basket under the next generation: only the generation differs. */
export function nextGenerationCopy(basket: Basket): Basket {
  return BasketSchema.parse({ ...deepCopy(basket), generation: basket.generation + 1 });
}

/** The line with this ID as a snapshot shows it, with the snapshot's revision. */
export function observedIn(snapshot: Basket, lineId: LineId): RequestObservedLine {
  const line = must(
    snapshot.lines.find((candidate) => candidate.lineId === lineId),
    `the line ${lineId} in the snapshot`,
  );
  return observedOf(line, snapshot.revision);
}

/** The fixture's offer for an item, in paise, or null when the fixture has none. */
export function fixtureOfferPaise(sku: string): number | null {
  return fixture.offers.find((offer) => offer.sku === sku)?.discountPaise ?? null;
}

/**
 * A register port that loses every write made for a request before it reaches the register, and
 * answers that the outcome is unknown. The cashier's own writes reach the register.
 */
export function losingRequestWrites(register: InMemoryRegister): RegisterPort {
  return {
    write: (command) =>
      command.requestId === null
        ? register.write(command)
        : Promise.resolve<LedgerRecord>({ outcome: 'unknown' }),
  };
}

/*
 * Verdicts
 */

/** Every reason the reconciliation contract gives for a pending verdict. */
const PENDING_REASONS: Readonly<Record<PendingReason, true>> = {
  notOpen: true,
  otherBasket: true,
  sourceStale: true,
  nothingToSettle: true,
  lineMissing: true,
  unchanged: true,
  awaitingResult: true,
  snapshotBehind: true,
  unconfirmed: true,
};

/**
 * The scenarios here ask for the four kinds of request that are bound to a line: the request of
 * an entry is read as one of them, and anything else is a mistake of the scenario.
 */
function lineEntryOf(entry: RequestEntry): LineRequestEntry {
  if (!isLineRequestEntry(entry)) {
    throw new Error(`the request ${entry.request.requestId} is not bound to a line`);
  }
  return entry;
}

function lineRequestOf(entry: RequestEntry): LineRequest {
  return lineEntryOf(entry).request;
}

function expectObservedBoundLine(input: ReconcileInput, observed: Observed): void {
  RequestObservedLineSchema.parse(observed);
  expect(observed, 'the observed line is the bound line as the snapshot shows it').toEqual(
    observedIn(input.snapshot, lineRequestOf(input.entry).lineId),
  );
}

/** The rules every verdict keeps, whatever the scenario. */
function checkVerdict(input: ReconcileInput, verdict: Verdict): void {
  if (input.sourceHealth !== 'live' || input.snapshot.sourceHealth !== 'live') {
    expect(verdict.verdict, 'a stale source settles nothing').toBe('pending');
  }
  switch (verdict.verdict) {
    case 'pending':
      expect(
        Object.hasOwn(PENDING_REASONS, verdict.reason),
        `a documented pending reason: ${verdict.reason}`,
      ).toBe(true);
      return;
    case 'failed':
      FailedReasonSchema.parse(verdict.reason);
      return;
    case 'verified':
      VerifiedOriginSchema.parse(verdict.origin);
      expectObservedBoundLine(input, verdict.observed);
      return;
    case 'stale':
      expectObservedBoundLine(input, verdict.observed);
      return;
  }
}

/**
 * Why the model reconciled: after a write, on turning UNCERTAIN, when the lane's register source
 * turned live again, or because the test asked.
 */
export type ReconcileCause = 'write' | 'uncertain' | 'sourceLive' | 'direct';

export interface VerdictRecord {
  readonly at: number;
  readonly cause: ReconcileCause;
  readonly requestId: RequestId;
  /** The request's status when it was reconciled. */
  readonly status: RequestStatus;
  readonly snapshot: Basket;
  readonly command: LedgerRecord | null;
  /** The health of the lane's register source given with the snapshot. */
  readonly sourceHealth: SourceHealth;
  readonly verdict: Verdict;
}

/*
 * Announcements
 */

export interface Heard {
  readonly at: number;
  readonly to: AnnouncementTarget;
  readonly announcement: Announcement;
}

function concerns(announcement: Announcement, requestId: RequestId): boolean {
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

/*
 * The model
 */

export interface LoggedStep {
  readonly at: number;
  readonly action: RequestAction;
  readonly step: RequestStep;
}

export interface Approval {
  readonly step: RequestStep;
  /** The commands the approval emitted: already sent, or held when the test asked. */
  readonly commands: readonly RegisterCommand[];
}

export interface ModelOptions {
  /** The fault the register starts with; none by default. */
  readonly fault?: Fault;
  /** The port behind the fault-injecting register; the in-memory register by default. */
  readonly port?: (register: InMemoryRegister) => RegisterPort;
  readonly seed?: number;
}

export interface OpenOptions {
  /** The unapproved open status to bring the request to; DELIVERED by default. */
  readonly status?: UnapprovedStatus;
  /** The offer a discount review could apply, as the caller found it in the catalog. */
  readonly offer?: number | null;
}

/**
 * One staffed basket with the sample loaded (coffee 2, rice 1, bread 1, tea 1; total 114000 paise),
 * its register, its executor, its request book and its lane's register source, wired as the server
 * wires them.
 */
export class ServerModel {
  readonly bench: RegisterBench;
  readonly faulty: FaultyRegister;
  readonly queue: SerialQueue;
  readonly ledger: CommandLedger;
  readonly executor: CommandExecutor;
  /** Every request step, in order, with the time it ran. */
  readonly log: LoggedStep[] = [];
  /** Every reconcile call the model made, in order. */
  readonly verdicts: VerdictRecord[] = [];
  /** Every register command the requests reducer emitted, in order. */
  readonly requestCommands: RegisterCommand[] = [];
  #book: RequestBook;
  #view: (basket: Basket) => Basket = (basket) => basket;
  #reconcileOnWrite = true;
  #holding = false;
  readonly #sent = new Set<CommandId>();
  readonly #writes: Tracked<LedgerRecord>[] = [];
  readonly #timers = new Map<string, TimerHandle>();
  readonly #errors: unknown[] = [];
  /** The lane's register source, as the source health reducer keeps it. */
  #source: SourceHealthState;
  /** The register's next heartbeat, or null while it sends none. */
  #heartbeat: TimerHandle | null = null;
  readonly #sourceIds: IdSource;
  readonly #sourceRandom: RandomSource;

  constructor(options: ModelOptions = {}) {
    const seed = options.seed ?? 43;
    this.bench = new RegisterBench({ seed });
    BasketSchema.parse(this.bench.basket);
    expect(this.bench.basket.totalPaise, 'the sample basket').toBe(114_000);
    const inner = options.port?.(this.bench.register) ?? this.bench.register;
    this.faulty = createFaultyRegister({ inner, scheduler: this.bench.scheduler });
    this.faulty.setFault(options.fault ?? { kind: 'none' });
    this.queue = createSerialQueue();
    this.ledger = createLedger();
    this.executor = createExecutor({ port: this.faulty, queue: this.queue, ledger: this.ledger });
    this.#book = createRequestBook(this.scope());
    expectValidBook(this.#book, this.scope());
    // The register connects: its source starts live and heartbeats every five seconds from now on.
    this.#sourceIds = createIdSource(createSeededRandom(seed + 100));
    this.#sourceRandom = createSeededRandom(seed + 101);
    this.#source = createSourceHealth({ lane: this.basket.lane, mode: this.basket.mode });
    this.#sourceAction({ type: 'start' });
    this.#scheduleHeartbeat();
  }

  get book(): RequestBook {
    return this.#book;
  }

  /** The register's basket now. */
  get basket(): Basket {
    return this.bench.basket;
  }

  get scheduler(): FakeScheduler {
    return this.bench.scheduler;
  }

  now(): number {
    return this.bench.scheduler.now();
  }

  ctx(): DomainContext {
    return this.bench.ctx();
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
    return this.bench.line(sku);
  }

  /** The line with this ID, removed or not. */
  lineById(lineId: LineId): Line {
    return this.bench.lineById(lineId);
  }

  /** A request of this book, open or closed, with its bound line and card facts. */
  entry(requestId: RequestId): LineRequestEntry {
    return lineEntryOf(must(findRequest(this.#book, requestId), `the request ${requestId}`));
  }

  request(requestId: RequestId): LineRequest {
    return lineRequestOf(this.entry(requestId));
  }

  status(requestId: RequestId): RequestStatus {
    return this.request(requestId).status;
  }

  /*
   * The request book
   */

  /** Runs one request action at the scheduler's time and performs its effects. */
  dispatch(action: RequestAction): RequestStep {
    const before = this.#book;
    const copy = deepCopy(before);
    const at = this.now();
    const step = reduceRequests(before, action, this.ctx());
    expect(before, 'the requests reducer never changes the book it is given').toEqual(copy);
    this.log.push({ at, action, step });
    this.#book = step.state;
    expectValidBook(step.state, this.scope());
    const effects = effectsOf(step);
    expectValidEffects(effects, at);
    this.bench.recorder.recordEffects(effects);
    this.#perform(effects);
    this.#reconcileIfTurnedUncertain(before);
    return step;
  }

  /** Drafts a request for an item's active line and sends it through the consent gate's submit. */
  send(sku: string, proposal: Proposal, offer: number | null = null): LineRequest {
    const line = this.line(sku);
    expectApplied(
      this.dispatch({
        type: 'draft',
        line,
        proposal,
        facts: factsOf(sku, offer),
        basketState: this.basket.state,
      }),
      'The draft',
    );
    const { draftId } = must(this.#book.draft, 'the draft').draft;
    expectApplied(
      this.dispatch({ type: 'submit', draftId, line, basketState: this.basket.state }),
      'The submit',
    );
    return lineRequestOf(must(this.#book.open, 'the open request'));
  }

  /** Sends a request and brings it to an unapproved open status, DELIVERED by default. */
  open(sku: string, proposal: Proposal, options: OpenOptions = {}): LineRequest {
    const status = options.status ?? 'DELIVERED';
    const { requestId } = this.send(sku, proposal, options.offer ?? null);
    if (status !== 'QUEUED') {
      expectApplied(this.dispatch({ type: 'receipt', requestId }), 'The receipt');
    }
    if (status === 'DISCUSS') {
      expectApplied(
        this.dispatch({
          type: 'discuss',
          requestId,
          expectedVersion: this.request(requestId).version,
        }),
        'Check with shopper',
      );
    }
    expect(this.status(requestId)).toBe(status);
    return this.request(requestId);
  }

  /**
   * The cashier approves the request, against its current version unless another is given, with
   * the bound line as the register shows it now. The command it emits is sent at once, or held
   * for the test to send with `perform` when `hold` is set.
   */
  approve(
    requestId: RequestId,
    options: { readonly hold?: boolean; readonly expectedVersion?: number } = {},
  ): Approval {
    const request = this.request(requestId);
    this.#holding = options.hold === true;
    let step: RequestStep;
    try {
      step = this.dispatch({
        type: 'approve',
        requestId,
        expectedVersion: options.expectedVersion ?? request.version,
        line: this.lineById(request.lineId),
      });
    } finally {
      this.#holding = false;
    }
    const commands = commandsIn(effectsOf(step));
    if (step.outcome === 'applied') {
      const approved = this.request(requestId);
      expect(commands, 'an approval emits exactly one command').toHaveLength(1);
      expect(commands[0], 'the approved command carries out the request').toMatchObject({
        commandId: approved.commandId,
        requestId,
      });
    }
    return { step, commands };
  }

  /**
   * The cashier's approval, made against an earlier request version, is not applied: no command,
   * no effect, and the book as it was.
   */
  expectApprovalRefused(requestId: RequestId, expectedVersion: number): void {
    const book = deepCopy(this.#book);
    const { step, commands } = this.approve(requestId, { expectedVersion });
    expect(step.outcome, 'the approval is not applied').not.toBe('applied');
    expect(effectsOf(step), 'the refused approval has no effect').toEqual([]);
    expect(commands, 'the refused approval sends no command').toEqual([]);
    expect(this.#book).toEqual(book);
  }

  decline(requestId: RequestId): RequestStep {
    return this.dispatch({
      type: 'decline',
      requestId,
      expectedVersion: this.request(requestId).version,
    });
  }

  closeReview(requestId: RequestId): RequestStep {
    return this.dispatch({
      type: 'closeReview',
      requestId,
      expectedVersion: this.request(requestId).version,
    });
  }

  /*
   * The register
   */

  /** Sends one write through the executor, as the server does, and reconciles once it is recorded. */
  perform(command: RegisterCommand): Tracked<LedgerRecord> {
    expect(this.#sent.has(command.commandId), 'the model sends a command ID once').toBe(false);
    this.#sent.add(command.commandId);
    const promise = this.executor.execute(command, (result) => {
      this.#onRecorded(command, result);
    });
    void promise.catch((error: unknown) => {
      this.#errors.push(error);
    });
    const write = track(promise);
    this.#writes.push(write);
    return write;
  }

  /** The cashier's own register action: a write for no request, through the executor. */
  async cashier(command: RegisterCommand): Promise<LedgerRecord> {
    expect(command.requestId, 'a cashier action carries out no request').toBeNull();
    const write = this.perform(command);
    await this.settle();
    expect(write.isSettled(), 'the cashier write has settled').toBe(true);
    const record = await write.promise;
    return record;
  }

  /** The cashier sets the absolute quantity of an item's active line by hand. */
  cashierSet(sku: string, quantity: number): Promise<LedgerRecord> {
    return this.cashier(this.bench.setQuantity(this.line(sku), quantity));
  }

  cashierScan(sku: string): Promise<LedgerRecord> {
    return this.cashier(this.bench.scan(sku));
  }

  /** The cashier applies the rice offer to the active rice line by hand. */
  cashierRiceOffer(): Promise<LedgerRecord> {
    return this.cashier(this.bench.riceOffer(this.line(RICE)));
  }

  /*
   * Reconciliation
   */

  /** From now on the server's copy of the register is `view` of the register's basket. */
  viewAs(view: (basket: Basket) => Basket): void {
    this.#view = view;
  }

  /** From now on the server's copy is the register's basket itself: fresh and live. */
  viewLive(): void {
    this.#view = (basket) => basket;
  }

  /** Runs the writes with no reconciliation after them, as when one snapshot follows several. */
  async withoutReconcile(writes: () => Promise<void>): Promise<void> {
    this.#reconcileOnWrite = false;
    try {
      await writes();
    } finally {
      this.#reconcileOnWrite = true;
    }
  }

  /** Reconciles the open request now, with the server's copy of the register or the given basket. */
  reconcileOpen(snapshot?: Basket): Verdict {
    return this.#reconcile(must(this.#book.open, 'an open request'), 'direct', snapshot);
  }

  /** Reconciles a request of this book, open or closed, as a later call would. */
  reconcileRequest(requestId: RequestId, snapshot?: Basket): Verdict {
    return this.#reconcile(this.entry(requestId), 'direct', snapshot);
  }

  verdictsFor(requestId: RequestId): VerdictRecord[] {
    return this.verdicts.filter((record) => record.requestId === requestId);
  }

  /*
   * The lane's register source
   */

  /** The health of the lane's register source now: what every reconcile call is given. */
  get sourceHealth(): SourceHealth {
    return this.#source.health;
  }

  /**
   * The register stops sending heartbeats, as when the cashier's console disconnects. The source
   * turns stale fifteen seconds after the last heartbeat it received.
   */
  stopHeartbeats(): void {
    this.#heartbeat?.cancel();
    this.#heartbeat = null;
  }

  /**
   * The register's heartbeats resume, the first at once. A stale source turns live again, and the
   * model then reconciles the open request, as the server does.
   */
  resumeHeartbeats(): void {
    expect(this.#heartbeat, 'the heartbeats were stopped').toBeNull();
    this.#sourceAction({ type: 'heartbeat' });
    this.#scheduleHeartbeat();
  }

  /** The source health changes published in the basket generation's log, in order. */
  sourceHealthChanges(): SourceHealth[] {
    return this.bench.recorder.events.flatMap((event) =>
      event.kind === 'sourceHealthChanged' ? [event.payload.sourceHealth] : [],
    );
  }

  /*
   * The lane
   */

  /** Ready pressed on the register's basket, with the open request passed as the server passes it. */
  ready(): LaneStep {
    const state: LaneState = { basket: this.basket, blockAnnouncedFor: null };
    const copy = deepCopy(state);
    const step = reduceLane(
      state,
      {
        type: 'ready',
        generation: this.basket.generation,
        openRequest: this.#book.open?.request.requestId ?? null,
      },
      this.ctx(),
    );
    expect(state, 'the lane reducer never changes the state it is given').toEqual(copy);
    BasketSchema.parse(step.state.basket);
    this.bench.recorder.recordEffects(effectsOf(step));
    if (step.outcome === 'applied') this.bench.register.adopt(step.state.basket);
    return step;
  }

  /*
   * Time
   */

  /** Lets pending promise callbacks run without moving time, and fails on anything caught. */
  async settle(): Promise<void> {
    await settleTurns();
    this.#rethrow();
  }

  /** Moves time forward on the fake scheduler, firing every deadline and delayed write due. */
  async advanceBy(ms: number): Promise<void> {
    await this.bench.scheduler.advanceByAsync(ms);
    this.#rethrow();
  }

  /** Lets every write settle and fails on anything the model caught along the way. */
  async finish(): Promise<void> {
    await this.settle();
    for (const write of this.#writes) {
      expect(write.isSettled(), 'every write has settled').toBe(true);
    }
  }

  /*
   * What happened
   */

  /** The statuses a request moved through, from its numbered requestChanged events. */
  statusesOf(requestId: RequestId): RequestStatus[] {
    return this.bench.recorder.events.flatMap((event) =>
      event.kind === 'requestChanged' && event.requestId === requestId
        ? [event.payload.request.status]
        : [],
    );
  }

  /** What the call was told about a request, with when and to whom. */
  heard(requestId: RequestId): Heard[] {
    return this.log.flatMap(({ at, step }) =>
      effectsOf(step).flatMap((effect) =>
        effect.type === 'announce' && concerns(effect.announcement, requestId)
          ? [{ at, to: effect.to, announcement: effect.announcement }]
          : [],
      ),
    );
  }

  /** The statuses announced for a request, in order. */
  announcedStatuses(requestId: RequestId): RequestStatus[] {
    return this.heard(requestId).flatMap(({ announcement }) =>
      announcement.kind === 'requestStatus' ? [announcement.request.status] : [],
    );
  }

  /** The announcements of a request reaching this status. */
  heardStatus(requestId: RequestId, status: RequestStatus): Heard[] {
    return this.heard(requestId).filter(
      ({ announcement }) =>
        announcement.kind === 'requestStatus' && announcement.request.status === status,
    );
  }

  /** When the call heard "Approved. I'm waiting for the register." for a request. */
  waitingNoticesAt(requestId: RequestId): number[] {
    return this.heard(requestId).flatMap(({ at, announcement }) =>
      announcement.kind === 'approvedWaiting' ? [at] : [],
    );
  }

  /** The writes for a request that reached the fault-injecting register. */
  writesFor(requestId: RequestId): RegisterCommand[] {
    return this.faulty.received.filter((command) => command.requestId === requestId);
  }

  /**
   * The approved command reached the fault-injecting register exactly once, and nothing sends it
   * again: more reconcile calls, every deadline passing, and the same command executed again.
   */
  async expectNoRetry(requestId: RequestId): Promise<void> {
    const commandId = must(this.request(requestId).commandId, 'the approved command ID');
    const command = must(
      this.requestCommands.find((candidate) => candidate.commandId === commandId),
      'the approved command',
    );
    expect(this.faulty.writesFor(commandId), 'writes of the approved command').toBe(1);
    const recorded = must(this.executor.recorded(commandId), 'the recorded result');

    for (let call = 0; call < 3; call += 1) this.reconcileRequest(requestId);
    await this.advanceBy(PRE_APPROVAL_EXPIRY_MS);
    let callbacks = 0;
    const again = await this.executor.execute(command, () => {
      callbacks += 1;
    });

    expect(again, 'a repeated command ID returns the recorded result').toEqual(recorded);
    expect(callbacks, 'no second onRecorded for a repeated command ID').toBe(0);
    expect(this.faulty.writesFor(commandId), 'writes of the approved command').toBe(1);
    expect(this.writesFor(requestId), 'writes for the request').toEqual([command]);
    await this.finish();
  }

  /*
   * Inside the model
   */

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
        this.requestCommands.push(effect.command);
        if (!this.#holding) this.perform(effect.command);
      }
    }
  }

  #onRecorded(command: RegisterCommand, result: LedgerRecord): void {
    try {
      expect(this.executor.recorded(command.commandId), 'recorded before onRecorded').toEqual(
        result,
      );
      const open = this.#book.open;
      if (open === null || !this.#reconcileOnWrite) return;
      this.#reconcile(open, 'write');
    } catch (error: unknown) {
      this.#errors.push(error);
    }
  }

  /** Runs one source health action at the scheduler's time and performs its effects. */
  #sourceAction(action: SourceHealthAction): void {
    const before = this.#source;
    const copy = deepCopy(before);
    const now = this.now();
    const step = reduceSourceHealth(
      before,
      action,
      this.scope(),
      { staleAfterMs: STALE_AFTER_MS },
      { now, ids: this.#sourceIds, random: this.#sourceRandom },
    );
    expect(before, 'the source health reducer never changes the state it is given').toEqual(copy);
    this.#source = step.state;
    const effects = effectsOf(step);
    expectValidEffects(effects, now);
    this.bench.recorder.recordEffects(effects);
    for (const effect of effects) {
      if (effect.type === 'startTimer') {
        const { timer } = effect;
        if (timer.kind !== 'source') {
          throw new Error(`A source health step started a ${timer.kind} timer`);
        }
        const key = timerKey(timer);
        this.#timers.get(key)?.cancel();
        this.#timers.set(
          key,
          this.bench.scheduler.schedule(effect.delayMs, () => {
            this.#timers.delete(key);
            this.#sourceAction({ type: 'deadline', timer });
          }),
        );
      } else if (effect.type === 'cancelTimer') {
        const key = timerKey(effect.timer);
        this.#timers.get(key)?.cancel();
        this.#timers.delete(key);
      }
    }
    const open = this.#book.open;
    if (before.health !== 'live' && step.state.health === 'live' && open !== null) {
      this.#reconcile(open, 'sourceLive');
    }
  }

  /** The register's next heartbeat, five seconds from now. */
  #scheduleHeartbeat(): void {
    this.#heartbeat = this.bench.scheduler.schedule(HEARTBEAT_EVERY_MS, () => {
      this.#heartbeat = null;
      this.#sourceAction({ type: 'heartbeat' });
      this.#scheduleHeartbeat();
    });
  }

  #reconcileIfTurnedUncertain(before: RequestBook): void {
    const open = this.#book.open;
    if (open === null || open.request.status !== 'UNCERTAIN') return;
    const was = before.open;
    if (
      was !== null &&
      was.request.requestId === open.request.requestId &&
      was.request.status === 'UNCERTAIN'
    ) {
      return;
    }
    this.#reconcile(open, 'uncertain');
  }

  #recordOf(entry: RequestEntry): LedgerRecord | null {
    const { commandId } = entry.request;
    return commandId === null ? null : this.executor.recorded(commandId);
  }

  #reconcile(entry: RequestEntry, cause: ReconcileCause, given?: Basket): Verdict {
    const snapshot = BasketSchema.parse(given ?? this.#view(this.basket));
    const input: ReconcileInput = {
      entry,
      snapshot,
      command: this.#recordOf(entry),
      sourceHealth: this.#source.health,
    };
    const copy = deepCopy(input);
    const verdict = reconcile(input);
    expect(input, 'reconcile never changes its input').toEqual(copy);
    expect(reconcile(input), 'the same input gives the same verdict').toEqual(verdict);
    checkVerdict(input, verdict);
    const { requestId, status } = entry.request;
    this.verdicts.push({
      at: this.now(),
      cause,
      requestId,
      status,
      snapshot,
      command: input.command,
      sourceHealth: input.sourceHealth,
      verdict,
    });
    if (verdict.verdict !== 'pending' && this.#book.open?.request.requestId === requestId) {
      const step = this.dispatch({ type: 'settle', requestId, settlement: verdict });
      expect(
        step.outcome,
        `the requests reducer accepts the ${verdict.verdict} verdict reconcile returned`,
      ).toBe('applied');
    }
    return verdict;
  }

  #rethrow(): void {
    const first = this.#errors.shift();
    this.#errors.length = 0;
    if (first === undefined) return;
    throw first instanceof Error
      ? first
      : new Error('The model caught a value that is not an error');
  }
}
