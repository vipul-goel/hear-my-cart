/**
 * Builders shared by this module's tests: requests brought to each status by the real requests
 * reducer, committed baskets around a bound line, ledger records, and a checkout that runs the real
 * requests reducer, serial queue, executor and ledger over the fault-injecting register and
 * reconciles where the server does. Only test files import this file.
 */
import {
  BasketIdSchema,
  BasketSchema,
  LaneLabelSchema,
  type Basket,
  type BasketId,
  type BasketState,
  type Generation,
  type Line,
  type LineId,
  type LineRequest,
  type Request,
  type RequestObservedLine,
  type RequestStatus,
  type Revision,
  type Sku,
  type SourceHealth,
} from '@hear-my-cart/contracts';
import { expect } from 'vitest';
import type { CommandRejection, RegisterCommand } from '../commands/index.js';
import {
  BREAD as BREAD_SKU,
  COFFEE as COFFEE_SKU,
  RICE as RICE_SKU,
  TEA as TEA_SKU,
  closed,
  line as activeLine,
  lineById,
  scene,
  seededContext,
  type Scene,
} from '../commands/test-support.js';
import type { BasketScope, DomainContext } from '../effects.js';
import {
  createExecutor,
  createLedger,
  createSerialQueue,
  type CommandExecutor,
  type CommandLedger,
  type LedgerRecord,
  type SerialQueue,
} from '../executor/index.js';
import { MemoryRegister, flush, probe, type Probe } from '../executor/test-support.js';
import { createIdSource, createSeededRandom } from '../kernel/index.js';
import {
  reduceRequests,
  type CardFacts,
  type LineRequestEntry,
  type Proposal,
  type RequestBook,
  type RequestEntry,
} from '../requests/index.js';
import {
  Driver,
  FACTS,
  START_MS,
  changesOf,
  commandsOf,
  driveTo,
  effectsOf,
  makeLine,
  type RequestStep,
  type StepRecord,
  type Subject,
} from '../requests/test-support.js';
import { createFaultyRegister, type Fault, type FaultyRegister } from '../testing/index.js';
import { reconcile, type Settlement, type Verdict } from './index.js';

export const OTHER_BASKET_ID: BasketId = BasketIdSchema.parse('basket-other');
const LANE = LaneLabelSchema.parse('Lane 7');

/** The revision of a test basket unless a test names another. */
export const REVISION = 9;

/*
 * Lines and subjects
 */

/** The line `base` names, at `version`, with this quantity and discount. */
export function lineAt(
  base: Line,
  version: number,
  quantity: number,
  discountPaise: number = quantity === 0 ? 0 : base.discountPaise,
): Line {
  return makeLine({
    lineId: base.lineId,
    sku: base.sku,
    size: base.size,
    unitPricePaise: base.unitPricePaise,
    quantity,
    version,
    discountPaise,
  });
}

/**
 * The same subject with its line at `version`; the lines that meet and conflict with it are one
 * version later.
 */
export function subjectAt(subject: Subject, version: number): Subject {
  const line = lineAt(subject.line, version, subject.line.quantity, subject.line.discountPaise);
  const later = (changed: Line): Line =>
    lineAt(line, version + 1, changed.quantity, changed.discountPaise);
  return {
    name: subject.name,
    line,
    proposal: subject.proposal,
    facts: subject.facts,
    meeting: subject.meeting === null ? null : later(subject.meeting),
    conflicting: later(subject.conflicting),
  };
}

/*
 * Requests
 */

/** A request of one of the four line kinds and the book it is in. */
export interface AtStatus {
  readonly book: RequestBook;
  readonly entry: LineRequestEntry;
}

/** A request for `subject` brought to `status` by the requests reducer's own actions. */
export function requestAt(subject: Subject, status: RequestStatus): AtStatus {
  const driver = new Driver();
  if (!driveTo(driver, subject, status)) {
    throw new Error(`a ${subject.name} request cannot reach ${status}`);
  }
  const entry = driver.latest();
  if (entry === null) throw new Error('the book holds no request');
  return { book: driver.book, entry };
}

const SETTLE_CONTEXT: DomainContext = (() => {
  const random = createSeededRandom(77);
  return { now: START_MS + 60_000, ids: createIdSource(random), random };
})();

/** The requests reducer's `settle` step for the open request of `book`. */
export function settleIn(book: RequestBook, settlement: Settlement): RequestStep {
  const open = book.open;
  if (open === null) throw new Error('no request is open');
  return reduceRequests(
    book,
    { type: 'settle', requestId: open.request.requestId, settlement },
    SETTLE_CONTEXT,
  );
}

/*
 * Baskets and records
 */

export interface SnapshotOptions {
  readonly basketId?: BasketId;
  readonly generation?: Generation;
  readonly revision?: Revision;
  /** The basket's own source health, live unless a test names another. */
  readonly sourceHealth?: SourceHealth;
  readonly state?: BasketState;
  /**
   * The source health given to reconcile with the snapshot, as the lane's source-health state has
   * it; live unless a test names another. `basketWith` does not read it.
   */
  readonly sourceState?: SourceHealth;
}

/**
 * A committed basket of the request's basket generation holding `lines`, with its total worked
 * out and the record checked against the basket schema.
 */
export function basketWith(
  entry: RequestEntry,
  lines: readonly Line[],
  options: SnapshotOptions = {},
): Basket {
  return BasketSchema.parse({
    id: options.basketId ?? entry.request.basketId,
    generation: options.generation ?? entry.request.generation,
    mode: 'staffed',
    lane: LANE,
    revision: options.revision ?? REVISION,
    state: options.state ?? 'SCANNING',
    lines,
    totalPaise: lines.reduce((sum, line) => sum + line.extendedNetPaise, 0),
    sourceHealth: options.sourceHealth ?? 'live',
  });
}

/** What a verdict reports for `line` in `snapshot`. */
export function observedIn(snapshot: Basket, line: Line): RequestObservedLine {
  return {
    revision: snapshot.revision,
    lineVersion: line.version,
    quantity: line.quantity,
    discountPaise: line.discountPaise,
  };
}

export function appliedAt(revision: number): LedgerRecord {
  return { outcome: 'applied', revision };
}

export function rejectedFor(rejection: CommandRejection): LedgerRecord {
  return { outcome: 'rejected', rejection };
}

export const UNKNOWN: LedgerRecord = { outcome: 'unknown' };

/*
 * Copies
 */

/** A deep copy of a value made of plain data. */
export function copyOf<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Freezes `value` and everything reachable from it, and returns it. */
export function deepFrozen<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const key of Reflect.ownKeys(value)) {
      deepFrozen((value as Record<PropertyKey, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

/*
 * The checkout
 */

/** What the shopper asks about, as the voice side drafts it. */
export interface Ask {
  readonly sku: Sku;
  readonly proposal: Proposal;
  readonly facts: CardFacts;
}

export const COFFEE_TO_ONE: Ask = {
  sku: COFFEE_SKU,
  proposal: { kind: 'setQuantity', quantity: 1 },
  facts: FACTS.coffee,
};
export const REMOVE_BREAD: Ask = {
  sku: BREAD_SKU,
  proposal: { kind: 'remove' },
  facts: FACTS.bread,
};
export const RICE_OFFER_REVIEW: Ask = {
  sku: RICE_SKU,
  proposal: { kind: 'discountReview' },
  facts: FACTS.rice,
};
export const TEA_PRICE_REVIEW: Ask = {
  sku: TEA_SKU,
  proposal: { kind: 'priceReview' },
  facts: FACTS.tea,
};

/**
 * A register held in memory that loses the writes `lose` picks: a lost write never reaches the
 * register, so it never applies, and the port call fails as a dropped connection does.
 */
export class LossyRegister extends MemoryRegister {
  lose: (command: RegisterCommand) => boolean = () => false;
  /** Every write lost, in order. */
  readonly lost: RegisterCommand[] = [];

  override write(command: RegisterCommand): Promise<LedgerRecord> {
    if (!this.lose(command)) return super.write(command);
    this.lost.push(command);
    return Promise.reject(
      new Error('the connection dropped before the write reached the register'),
    );
  }
}

/** One reconcile call the checkout made. */
export interface ReconcileCall {
  /** What prompted it: a recorded write, the request turning UNCERTAIN, or a test. */
  readonly trigger: string;
  /** The request's status when it was called. */
  readonly status: RequestStatus;
  readonly verdict: Verdict;
  /**
   * Writes sent towards the register when the call began, and once every effect of its settle step
   * was performed: a command the settle step emitted is sent at once, so it would raise the second.
   */
  readonly writesBefore: number;
  readonly writesAfter: number;
}

/** A lane reset: the generation's last basket, closed, and the next generation's basket. */
export interface LaneReset {
  readonly last: Basket;
  readonly next: Basket;
}

const NO_FAULT: Fault = { kind: 'none' };

/**
 * One basket generation run the way the server runs it: the requests reducer under the fake
 * scheduler; one serial queue for register writes and the steps ordered with them; the executor and
 * its ledger; the fault-injecting register over an in-memory register, on the same fake clock.
 * Reconcile is called inside `onRecorded` after every write of the generation (the cashier's own,
 * with no request, and the request's command), when the request turns UNCERTAIN, when the lane
 * is reset and when the register source turns live again, against the committed basket of the
 * request's generation (the one the register holds, or the one kept when a reset moved the
 * register on) and the source health. Every settlement goes to `settle`, and every effect of a
 * settle step is performed, as the server performs the effects of every step.
 */
export class Checkout {
  readonly s: Scene;
  readonly register: LossyRegister;
  readonly faulty: FaultyRegister;
  readonly queue: SerialQueue;
  readonly ledger: CommandLedger;
  readonly executor: CommandExecutor;
  readonly driver: Driver;
  readonly scope: BasketScope;
  /** Every reconcile call, in order. */
  readonly calls: ReconcileCall[] = [];
  /** Every `settle` step run with a settlement, in order. */
  readonly settles: RequestStep[] = [];
  /** Every write sent through the executor, in order. */
  readonly sent: RegisterCommand[] = [];
  /** The last basket of each generation the register has left, as the server keeps it. */
  readonly kept = new Map<Generation, Basket>();
  /**
   * The health of the lane's register source, as its source-health state has it. Reconcile is
   * given it with every snapshot; the register's baskets themselves always say live.
   */
  sourceHealth: SourceHealth = 'live';
  readonly #seed: number;

  constructor(seed = 1) {
    this.#seed = seed;
    this.s = scene({ seed });
    this.register = new LossyRegister(this.s.sample(), this.s.catalog, seededContext(seed + 1));
    this.scope = { basketId: this.s.basketId, generation: this.s.generation };
    this.driver = new Driver({
      seed: seed + 100,
      scope: this.scope,
      onStep: (record) => this.#stepped(record),
    });
    this.faulty = createFaultyRegister({ inner: this.register, scheduler: this.driver.scheduler });
    this.queue = createSerialQueue();
    this.ledger = createLedger();
    this.executor = createExecutor({ port: this.faulty, queue: this.queue, ledger: this.ledger });
  }

  get now(): number {
    return this.driver.now;
  }

  /** The newest request, open or closed; these checkouts ask for the four line kinds only. */
  get latest(): LineRequest {
    return this.driver.request.request;
  }

  /** The active line of an item on the register. */
  active(sku: Sku): Line {
    return activeLine(this.register.basket, sku);
  }

  /** The line with this ID on the register, removed or not. */
  line(lineId: LineId): Line {
    return lineById(this.register.basket, lineId);
  }

  /** Drafts and submits the shopper's request against the register as it is now: QUEUED. */
  submit(ask: Ask): LineRequestEntry {
    const target = this.active(ask.sku);
    const basketState = this.register.basket.state;
    this.driver.apply({
      type: 'draft',
      line: target,
      proposal: ask.proposal,
      facts: ask.facts,
      basketState,
    });
    this.driver.apply({
      type: 'submit',
      draftId: this.driver.draft.draft.draftId,
      line: target,
      basketState,
    });
    return this.driver.open;
  }

  /**
   * Sends one register write through the executor; its result is reconciled in `onRecorded`. The
   * trigger names whose write it was: the cashier's own (no request) or the request's command.
   */
  send(command: RegisterCommand): Promise<LedgerRecord> {
    this.sent.push(command);
    const whose = command.requestId === null ? 'cashier' : 'request';
    return this.executor.execute(command, () => {
      this.reconcileOpen(`${whose} ${command.type} recorded`);
    });
  }

  /** Sends a write under `fault`, waits until the register port has it, then clears the fault. */
  async sendWith(fault: Fault, command: RegisterCommand): Promise<Probe<LedgerRecord>> {
    this.faulty.setFault(fault);
    const result = probe(this.send(command));
    await flush();
    this.faulty.setFault(NO_FAULT);
    if (this.faulty.writesFor(command.commandId) !== 1) {
      throw new Error('the write has not reached the register port');
    }
    return result;
  }

  /**
   * The cashier's approval of the open request, made against request version `expectedVersion`
   * (its current version by default), as a task of the serial queue. The bound line is read from the
   * register when the task runs, as the server does. The command it emits is not sent.
   */
  queueApproval(expectedVersion?: number): Promise<RequestStep> {
    const { requestId, lineId, version } = this.driver.open.request;
    return this.queue.run(this.scope, () =>
      this.driver.run({
        type: 'approve',
        requestId,
        expectedVersion: expectedVersion ?? version,
        line: this.line(lineId),
      }),
    );
  }

  /** Approves the open request at its current version; returns the one command it emits, unsent. */
  async approve(): Promise<RegisterCommand> {
    const step = await this.queueApproval();
    const [command, ...others] = commandsOf(effectsOf(step));
    if (step.outcome !== 'applied' || command === undefined || others.length > 0) {
      throw new Error('the approval did not emit exactly one command');
    }
    return command;
  }

  /**
   * The cashier presses Reset. The generation's basket closes and is kept; the register moves on to
   * the next generation of the same basket, holding the sample. The close is a committed change of
   * the request's generation, so the open request is reconciled. Requests are left as they are: an
   * approved one stays open until a verdict settles it. Commands made with `s` after this belong to
   * the earlier generation.
   */
  resetLane(): LaneReset {
    const last = closed(this.register.basket, 'laneReset');
    this.kept.set(last.generation, last);
    const next = scene({
      seed: this.#seed + 200,
      basketId: last.id,
      generation: last.generation + 1,
    }).sample();
    this.register.basket = next;
    this.reconcileOpen('lane reset');
    return { last, next };
  }

  /**
   * The register source turns stale or live. When it turns live again the open request is
   * reconciled, as the server does: nothing else would look at it again after `sourceStale`.
   * Returns that verdict, or null when nothing was reconciled.
   */
  setSourceHealth(health: SourceHealth): Verdict | null {
    const before = this.sourceHealth;
    this.sourceHealth = health;
    return health === 'live' && before !== 'live' ? this.reconcileOpen('source live') : null;
  }

  /**
   * The committed basket of the request's generation: the one the register holds while it is in
   * that generation, otherwise the one kept when the register left it.
   */
  snapshotFor(request: Request): Basket {
    const current = this.register.basket;
    if (current.id === request.basketId && current.generation === request.generation) {
      return current;
    }
    return this.kept.get(request.generation) ?? current;
  }

  /**
   * Reconciles the open request against the committed basket of its generation, the ledger record
   * of its command and the source health, applies a settlement with `settle` and performs every
   * effect of that step: a command it emitted is sent at once. Returns the verdict, or null when no
   * request is open.
   */
  reconcileOpen(trigger: string): Verdict | null {
    const entry = this.driver.book.open;
    if (entry === null) return null;
    const { request } = entry;
    const writesBefore = this.sent.length;
    const command = request.commandId === null ? null : this.executor.recorded(request.commandId);
    const verdict = reconcile({
      entry,
      snapshot: this.snapshotFor(request),
      command,
      sourceHealth: this.sourceHealth,
    });
    if (verdict.verdict !== 'pending') {
      const step = this.driver.run({
        type: 'settle',
        requestId: request.requestId,
        settlement: verdict,
      });
      this.settles.push(step);
      for (const emitted of commandsOf(effectsOf(step))) void this.send(emitted);
    }
    this.calls.push({
      trigger,
      status: request.status,
      verdict,
      writesBefore,
      writesAfter: this.sent.length,
    });
    return verdict;
  }

  /** Moves fake time forward, letting promise callbacks run before and after each timer. */
  advance(ms: number): Promise<void> {
    return this.driver.scheduler.advanceByAsync(ms);
  }

  /** Every status change of the requests so far, in order, as `from > to`. */
  changes(): string[] {
    return this.driver.records.flatMap((record) =>
      changesOf(effectsOf(record.step)).map(
        (change) => `${change.previousStatus ?? 'none'} > ${change.status}`,
      ),
    );
  }

  /**
   * The write rules: the register port received exactly the writes sent, in order, one per command
   * ID; every settlement was applied by `settle` and emitted no command; and no reconcile call sent
   * a write, counting any command a settle step emitted, which `reconcileOpen` sends.
   */
  expectOneWritePerCommand(): void {
    const received = this.faulty.received.map((command) => command.commandId);
    expect(received).toEqual(this.sent.map((command) => command.commandId));
    expect(new Set(received).size).toBe(received.length);
    for (const commandId of received) expect(this.faulty.writesFor(commandId)).toBe(1);
    for (const step of this.settles) {
      expect(step.outcome).toBe('applied');
      expect(commandsOf(effectsOf(step))).toEqual([]);
    }
    for (const call of this.calls) expect(call.writesAfter).toBe(call.writesBefore);
  }

  #stepped(record: StepRecord): void {
    const before = record.before.open?.request.status;
    const after = record.step.state.open?.request.status;
    if (before === 'APPROVED_PENDING' && after === 'UNCERTAIN') this.reconcileOpen('uncertain');
  }
}
