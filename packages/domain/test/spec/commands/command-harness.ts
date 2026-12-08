/*
 * Helpers for the command, ledger, queue and executor specification.
 *
 * One basket generation lives in an in-memory register that applies each write with
 * `applyCommand` and the demo catalog, answering `applied` with the new revision or `rejected`
 * with the refusal. The executor reaches it through the fault-injecting register, which counts
 * every write by command ID. Time comes from the fake scheduler only; nothing waits on a real
 * timer.
 */
import {
  BasketIdSchema,
  BasketSchema,
  type Basket,
  type BasketId,
  type CommandId,
  type Generation,
  type Line,
  type LineId,
  type Request,
  type RequestId,
} from '@hear-my-cart/contracts';
import { expect } from 'vitest';

import type { CloseReason } from '../../../src/basket/api.js';
import { closeBasket, createBasket, loadSample } from '../../../src/basket/index.js';
import type { Catalog } from '../../../src/catalog/api.js';
import type {
  ApplyRiceOfferCommand,
  CommandApplied,
  CommandRejection,
  CommandScope,
  LoadSampleCommand,
  RegisterCommand,
  ScanCommand,
  SetQuantityCommand,
} from '../../../src/commands/api.js';
import { applyCommand } from '../../../src/commands/index.js';
import type { DomainContext, Effect } from '../../../src/effects.js';
import type {
  CommandExecutor,
  CommandLedger,
  LedgerRecord,
  QueueScope,
  RegisterPort,
  SerialQueue,
} from '../../../src/executor/api.js';
import { createExecutor, createLedger, createSerialQueue } from '../../../src/executor/index.js';
import {
  createIdSource,
  createSeededRandom,
  type IdSource,
  type RandomSource,
  type Result,
} from '../../../src/kernel/index.js';
import type { Proposal, RequestAction, RequestBook } from '../../../src/requests/api.js';
import { createRequestBook, reduceRequests } from '../../../src/requests/index.js';
import {
  createFakeScheduler,
  createFaultyRegister,
  type FakeScheduler,
  type Fault,
  type FaultyRegister,
} from '../../../src/testing/index.js';
import { factsOf } from '../requests/request-harness.js';
import {
  BREAD,
  COFFEE,
  EventRecorder,
  LANE,
  RICE,
  START_MS,
  TEA,
  announcesIn,
  deepCopy,
  demoCatalog,
  effectsOf,
  must,
  publishedIn,
  unwrap,
} from '../events/event-harness.js';

export {
  BREAD,
  COFFEE,
  LANE,
  RICE,
  START_MS,
  TEA,
  announcesIn,
  deepCopy,
  effectsOf,
  must,
  publishedIn,
  unwrap,
};

export type CommandAttempt = Result<CommandApplied, CommandRejection>;

/** The basket every bench starts with. */
export const BENCH_BASKET: BasketId = BasketIdSchema.parse('basket-commands');

/**
 * The register as the executor sees it: one basket, each write applied with `applyCommand` and
 * the catalog. It keeps every write it received and every effect of an applied write.
 */
export class InMemoryRegister implements RegisterPort {
  /** Every write that reached this register, in order. */
  readonly writes: RegisterCommand[] = [];
  /** Every effect of an applied write, in order. */
  readonly effects: Effect[] = [];
  readonly #catalog: Catalog;
  readonly #context: () => DomainContext;
  readonly #recorder: EventRecorder;
  #basket: Basket;

  constructor(
    basket: Basket,
    catalog: Catalog,
    context: () => DomainContext,
    recorder: EventRecorder,
  ) {
    this.#basket = basket;
    this.#catalog = catalog;
    this.#context = context;
    this.#recorder = recorder;
  }

  get basket(): Basket {
    return this.#basket;
  }

  /** The register moves to another basket, as it does when the lane is reset or closed. */
  adopt(basket: Basket): void {
    this.#basket = basket;
  }

  writesFor(commandId: CommandId): number {
    return this.writes.filter((command) => command.commandId === commandId).length;
  }

  /** Checks the guards and applies one command at once; keeps the new basket when it applies. */
  apply(command: RegisterCommand): CommandAttempt {
    const before = this.#basket;
    const copy = deepCopy(before);
    const result = applyCommand(before, command, this.#catalog, this.#context());
    expect(before, 'applyCommand never changes the basket it is given').toEqual(copy);
    if (result.ok) {
      BasketSchema.parse(result.value.basket);
      this.#basket = result.value.basket;
      this.effects.push(...result.value.effects);
      this.#recorder.recordEffects(result.value.effects);
    }
    return result;
  }

  write(command: RegisterCommand): Promise<LedgerRecord> {
    this.writes.push(command);
    const result = this.apply(command);
    const record: LedgerRecord = result.ok
      ? { outcome: 'applied', revision: result.value.basket.revision }
      : { outcome: 'rejected', rejection: result.error };
    return Promise.resolve(record);
  }
}

/** What a test may set on a command instead of the bench's defaults. */
export interface CommandOptions {
  readonly commandId?: CommandId;
  readonly requestId?: RequestId | null;
  readonly basketId?: BasketId;
  readonly generation?: Generation;
}

/**
 * A staffed basket in an in-memory register, by default with the sample loaded (coffee 2, rice 1,
 * bread 1, tea 1; total 114000 paise). The setup uses the basket functions; every later write
 * goes through `applyCommand`.
 */
export class RegisterBench {
  readonly scheduler: FakeScheduler = createFakeScheduler(START_MS);
  readonly catalog: Catalog = demoCatalog();
  readonly ids: IdSource;
  readonly random: RandomSource;
  readonly recorder: EventRecorder;
  readonly register: InMemoryRegister;

  constructor(options: { readonly sample?: boolean; readonly seed?: number } = {}) {
    const seed = options.seed ?? 31;
    this.ids = createIdSource(createSeededRandom(seed));
    this.random = createSeededRandom(seed + 1);
    this.recorder = new EventRecorder(() => this.scheduler.now(), seed + 2);
    const started = createBasket({ id: BENCH_BASKET, generation: 1, mode: 'staffed', lane: LANE });
    this.recorder.record(started.events);
    let basket = started.basket;
    if (options.sample ?? true) {
      const loaded = unwrap(
        loadSample(basket, this.catalog, this.ids.commandId(), this.ids),
        'Load sample',
      );
      this.recorder.record(loaded.events);
      basket = loaded.basket;
    }
    this.register = new InMemoryRegister(basket, this.catalog, () => this.ctx(), this.recorder);
  }

  ctx(): DomainContext {
    return { now: this.scheduler.now(), ids: this.ids, random: this.random };
  }

  get basket(): Basket {
    return this.register.basket;
  }

  /** The serial queue scope of the register's basket generation. */
  scope(): QueueScope {
    return { basketId: this.basket.id, generation: this.basket.generation };
  }

  /** The active line (quantity above zero) of an item. */
  line(sku: string): Line {
    return must(
      this.basket.lines.find((line) => line.sku === sku && line.quantity > 0),
      `an active ${sku} line`,
    );
  }

  /** The line with this ID, removed or not. */
  lineById(lineId: LineId): Line {
    return must(
      this.basket.lines.find((line) => line.lineId === lineId),
      `the line ${lineId}`,
    );
  }

  setQuantity(
    line: Line,
    absoluteQuantity: number,
    options: CommandOptions = {},
  ): SetQuantityCommand {
    return {
      type: 'SetQuantity',
      ...this.#envelope(options),
      lineId: line.lineId,
      expectedLineVersion: line.version,
      absoluteQuantity,
    };
  }

  scan(sku: string, options: CommandOptions = {}): ScanCommand {
    return { type: 'Scan', ...this.#envelope(options), sku };
  }

  riceOffer(line: Line, options: CommandOptions = {}): ApplyRiceOfferCommand {
    return {
      type: 'ApplyRiceOffer',
      ...this.#envelope(options),
      lineId: line.lineId,
      expectedLineVersion: line.version,
    };
  }

  loadSample(options: CommandOptions = {}): LoadSampleCommand {
    return { type: 'LoadSample', ...this.#envelope(options) };
  }

  apply(command: RegisterCommand): CommandAttempt {
    return this.register.apply(command);
  }

  /** Applies a command the test expects to be accepted. */
  applied(command: RegisterCommand, what: string): CommandApplied {
    return unwrap(this.apply(command), what);
  }

  /** Expects the command to be refused with nothing changed, and returns the reason. */
  refused(command: RegisterCommand, what: string): CommandRejection {
    const basket = deepCopy(this.basket);
    const events = this.recorder.events.length;
    const effects = this.register.effects.length;
    const result = this.apply(command);
    if (result.ok) throw new Error(`${what} was applied, but it must be refused`);
    expect(this.basket, `${what}: the basket`).toEqual(basket);
    expect(this.recorder.events.length, `${what}: events published`).toBe(events);
    expect(this.register.effects.length, `${what}: effects`).toBe(effects);
    return result.error;
  }

  /** Closes the basket with the basket functions, as End or Reset does, and keeps it in the register. */
  close(reason: CloseReason = 'laneCancelled'): void {
    const closed = unwrap(closeBasket(this.basket, reason), 'Closing the basket');
    this.recorder.record(closed.events);
    this.register.adopt(closed.basket);
  }

  #envelope(options: CommandOptions): CommandScope {
    return {
      commandId: options.commandId ?? this.ids.commandId(),
      basketId: options.basketId ?? this.basket.id,
      generation: options.generation ?? this.basket.generation,
      requestId: options.requestId ?? null,
    };
  }
}

export interface ExecutorKit {
  readonly faulty: FaultyRegister;
  readonly queue: SerialQueue;
  readonly ledger: CommandLedger;
  readonly executor: CommandExecutor;
}

/** The real queue, ledger and executor over the bench's register, behind the faulty register. */
export function executorFor(bench: RegisterBench, fault: Fault = { kind: 'none' }): ExecutorKit {
  const faulty = createFaultyRegister({ inner: bench.register, scheduler: bench.scheduler });
  faulty.setFault(fault);
  const queue = createSerialQueue();
  const ledger = createLedger();
  return { faulty, queue, ledger, executor: createExecutor({ port: faulty, queue, ledger }) };
}

/** The register commands among some effects, in order. */
export function commandsIn(effects: readonly Effect[]): RegisterCommand[] {
  return effects.flatMap((effect) => (effect.type === 'command' ? [effect.command] : []));
}

export interface OpenedRequest {
  readonly book: RequestBook;
  readonly request: Request;
  /** The line the request is bound to, as the register showed it. */
  readonly line: Line;
}

/** Drafts, sends and delivers a request on the bench's basket through the requests reducer. */
export function openRequest(bench: RegisterBench, sku: string, proposal: Proposal): OpenedRequest {
  const line = bench.line(sku);
  let book = createRequestBook(bench.scope());
  const run = (action: RequestAction, what: string): void => {
    const step = reduceRequests(book, action, bench.ctx());
    if (step.outcome !== 'applied') {
      throw new Error(`${what} was ${step.outcome === 'rejected' ? step.reason : step.outcome}`);
    }
    book = step.state;
    bench.recorder.recordEffects(effectsOf(step));
  };
  run(
    { type: 'draft', line, proposal, facts: factsOf(sku), basketState: bench.basket.state },
    'The draft',
  );
  const { draftId } = must(book.draft, 'the draft').draft;
  run({ type: 'submit', draftId, line, basketState: bench.basket.state }, 'The submit');
  const { requestId } = must(book.open, 'the open request').request;
  run({ type: 'receipt', requestId }, 'The receipt');
  return { book, request: must(book.open, 'the open request').request, line };
}

/*
 * Asynchrony without time
 */

/** Lets pending promise callbacks run, without moving time. */
export async function settle(turns = 100): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await Promise.resolve();
  }
}

export interface Tracked<T> {
  readonly promise: Promise<T>;
  isSettled(): boolean;
}

/** Follows whether a promise has settled. */
export function track<T>(promise: Promise<T>): Tracked<T> {
  let settled = false;
  const mark = (): void => {
    settled = true;
  };
  void promise.then(mark, mark);
  return { promise, isSettled: () => settled };
}

export interface Gate {
  readonly opened: Promise<void>;
  open(): void;
}

/** A promise the test resolves when it chooses. */
export function gate(): Gate {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    opened,
    open: () => {
      open();
    },
  };
}
