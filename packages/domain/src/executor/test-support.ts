/**
 * Builders shared by the tests of the queue, the executor and the fault-injecting register: a way
 * to let pending promise callbacks run, a probe that tells whether a promise has settled, registers
 * that apply writes in memory or hold each write until the test settles it, and a request brought
 * to QUEUED by the real requests reducer. Only test files import this file.
 */
import type { Basket, CommandId, Line, RequestId } from '@hear-my-cart/contracts';
import type { Catalog } from '../catalog/index.js';
import { applyCommand, type RegisterCommand } from '../commands/index.js';
import { expect } from 'vitest';
import { CATALOG, COFFEE, eventProblems, line, seededContext } from '../commands/test-support.js';
import type { DomainContext, Effect, Step } from '../effects.js';
import {
  createRequestBook,
  reduceRequests,
  type CardFacts,
  type RequestBook,
  type RequestRefusal,
} from '../requests/index.js';
import type { LedgerRecord, RegisterPort } from './index.js';

export type RequestStep = Step<RequestBook, RequestRefusal>;

/** Lets pending promise callbacks run: `turns` awaits of a resolved promise. No timer is used. */
export async function flush(turns = 100): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
}

export interface Probe<T> {
  readonly status: 'pending' | 'fulfilled' | 'rejected';
  readonly value: T | undefined;
  readonly error: unknown;
}

/** Watches a promise, so a test can tell whether it has settled yet and how. */
export function probe<T>(promise: Promise<T>): Probe<T> {
  const state: { status: Probe<T>['status']; value: T | undefined; error: unknown } = {
    status: 'pending',
    value: undefined,
    error: undefined,
  };
  promise.then(
    (value) => {
      state.status = 'fulfilled';
      state.value = value;
    },
    (error: unknown) => {
      state.status = 'rejected';
      state.error = error;
    },
  );
  return state;
}

/*
 * Registers
 */

/**
 * A register held in memory: each write is applied at once to its basket with `applyCommand`, as
 * a register applies a conditional write, and reported as applied with the new revision or
 * rejected with the reason. Each event an applied change publishes is checked against the contracts
 * event schema with a soft assertion: a failure marks the test failed without throwing into the
 * code under test, which would otherwise read the throw as an unknown outcome.
 */
export class MemoryRegister implements RegisterPort {
  basket: Basket;
  /** Every write received, in order. */
  readonly writes: RegisterCommand[] = [];
  /** Every effect of every applied write, in order. */
  readonly effects: Effect[] = [];
  readonly #catalog: Catalog;
  readonly #ctx: DomainContext;

  constructor(basket: Basket, catalog: Catalog = CATALOG, ctx: DomainContext = seededContext(3)) {
    this.basket = basket;
    this.#catalog = catalog;
    this.#ctx = ctx;
  }

  write(command: RegisterCommand): Promise<LedgerRecord> {
    this.writes.push(command);
    return Promise.resolve(this.applyNow(command));
  }

  /** Applies a command at once, outside any port, as the cashier's own action on the register. */
  applyNow(command: RegisterCommand): LedgerRecord {
    const result = applyCommand(this.basket, command, this.#catalog, this.#ctx);
    if (!result.ok) return { outcome: 'rejected', rejection: result.error };
    expect.soft(eventProblems(result.value.effects, this.basket.revision + 1)).toEqual([]);
    this.basket = result.value.basket;
    this.effects.push(...result.value.effects);
    return { outcome: 'applied', revision: this.basket.revision };
  }

  writesFor(commandId: CommandId): number {
    return this.writes.filter((command) => command.commandId === commandId).length;
  }
}

interface HeldWrite {
  readonly command: RegisterCommand;
  readonly outcome: PromiseWithResolvers<LedgerRecord>;
  settled: boolean;
}

/** A register port that holds every write until the test settles it, and counts overlap. */
export class HeldPort implements RegisterPort {
  /** Every write received, in order. */
  readonly writes: RegisterCommand[] = [];
  /** The most writes that were ever unsettled at the same time. */
  maxInFlight = 0;
  readonly #held: HeldWrite[] = [];

  write(command: RegisterCommand): Promise<LedgerRecord> {
    this.writes.push(command);
    const held: HeldWrite = {
      command,
      outcome: Promise.withResolvers<LedgerRecord>(),
      settled: false,
    };
    this.#held.push(held);
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    return held.outcome.promise;
  }

  /** Writes received and not yet settled. */
  get inFlight(): number {
    return this.#held.filter((held) => !held.settled).length;
  }

  /** Resolves the oldest unsettled write of this command with `record`. */
  settle(commandId: CommandId, record: LedgerRecord): void {
    this.#take(commandId).outcome.resolve(record);
  }

  /** Rejects the oldest unsettled write of this command with `error`. */
  fail(commandId: CommandId, error: Error): void {
    this.#take(commandId).outcome.reject(error);
  }

  writesFor(commandId: CommandId): number {
    return this.writes.filter((command) => command.commandId === commandId).length;
  }

  #take(commandId: CommandId): HeldWrite {
    const held = this.#held.find(
      (entry) => !entry.settled && entry.command.commandId === commandId,
    );
    if (held === undefined) throw new Error(`no unsettled write of ${commandId}`);
    held.settled = true;
    return held;
  }
}

/*
 * Requests
 */

export const COFFEE_FACTS: CardFacts = { itemName: 'Instant coffee', offerDiscountPaise: null };

export interface QueuedRequest {
  readonly book: RequestBook;
  readonly requestId: RequestId;
  /** The coffee line the request is bound to. */
  readonly line: Line;
}

/** A book with a QUEUED request to set the coffee line to one, made by the real reducer. */
export function queuedCoffeeRequest(basket: Basket, ctx: DomainContext): QueuedRequest {
  const coffee = line(basket, COFFEE);
  const empty = createRequestBook({ basketId: basket.id, generation: basket.generation });
  const drafted = reduceRequests(
    empty,
    {
      type: 'draft',
      line: coffee,
      proposal: { kind: 'setQuantity', quantity: 1 },
      facts: COFFEE_FACTS,
      basketState: basket.state,
    },
    ctx,
  );
  const draft = drafted.state.draft;
  if (drafted.outcome !== 'applied' || draft === null) throw new Error('the draft was refused');
  const submitted = reduceRequests(
    drafted.state,
    { type: 'submit', draftId: draft.draft.draftId, line: coffee, basketState: basket.state },
    ctx,
  );
  const open = submitted.state.open;
  if (submitted.outcome !== 'applied' || open === null) throw new Error('the submit was refused');
  return { book: submitted.state, requestId: open.request.requestId, line: coffee };
}

/** The register commands a step's effects send, in order. */
export function commandsOf(step: RequestStep): RegisterCommand[] {
  if (step.outcome !== 'applied') return [];
  return step.effects.flatMap((effect) => (effect.type === 'command' ? [effect.command] : []));
}
