/**
 * Serial executor and command ledger: writes for one basket generation run one at a time, and
 * each command ID has exactly one recorded result.
 *
 * Rules the implementation keeps:
 * - Queue: tasks with the same scope (basket ID and generation) run one at a time in the order
 *   `run` was called; a task starts only after the previous one has settled. Different scopes do
 *   not wait for each other. A task that throws or rejects fails only its own `run` call; the
 *   queue goes on. Withdrawal and approval are both queue tasks, so whichever runs first wins.
 * - Never await `execute` or `run` from inside a task of the same scope: that would wait for
 *   itself. Run a reducer step in one task and the resulting command afterwards.
 * - Ledger: one record per command ID, written once, never overwritten: `applied` with the
 *   revision the write produced, `rejected` with its reason, or `unknown` when the port could not
 *   confirm the outcome.
 * - `execute` runs a command once: a command ID already in the ledger returns the recorded result
 *   without calling the port; a command ID already in flight returns the same pending result.
 *   The port receives at most one write per command ID, ever. Nothing is retried, and an
 *   `unknown` result is never replaced by a second write.
 * - A port that throws, rejects, or resolves with anything other than one of the three records
 *   cannot say whether the write took effect: the executor records `unknown` for the command ID,
 *   calls `onRecorded` with it, and `execute` resolves with it. The port is never called again
 *   for that ID.
 * - A port reports a definite rejection only with a `CommandRejection`; any other answer is
 *   recorded `unknown`. So a cashier adapter must map every definite rejection onto one.
 *   Otherwise the request stays UNCERTAIN where a mapped rejection would have ended it FAILED or
 *   STALE, and a line the cashier changed by hand to meet the request is VERIFIED with origin
 *   COMMAND instead of MANUAL.
 * - A repeat is matched by command ID alone: a command whose ID is recorded or in flight gets that
 *   result whatever its other fields say, and is never written.
 * - `onRecorded` must be synchronous. Its return value is ignored, so an awaited part of it would
 *   run after the queue task, alongside later tasks of the scope, and a rejection from it would go
 *   unhandled.
 * - The commands in flight belong to one executor: two executors sharing a ledger could each
 *   write the same command ID before either records it. The server creates one executor per
 *   ledger; several may share one register port, and each command ID goes to one executor only.
 * - The executor does not time writes out: a port must always settle. The 10-second deadline
 *   belongs to the request, not to the queue.
 * - A write holds its scope until the port settles, so a later task of that scope waits out a
 *   slow write. Only register writes and the steps that must be ordered with them (approval and
 *   withdrawal) are queue tasks. A request's deadline steps are not queued behind a pending write,
 *   so the 2-second notice and the 10-second UNCERTAIN arrive on time while a write is slow.
 * - No I/O of its own: the port does the writing. Promises are the only asynchrony.
 */
import type { BasketId, CommandId, Generation, Revision } from '@hear-my-cart/contracts';
import type { CommandRejection, RegisterCommand } from '../commands/api.js';

/** The result recorded for one command ID. */
export type LedgerRecord =
  | { readonly outcome: 'applied'; readonly revision: Revision }
  | { readonly outcome: 'rejected'; readonly rejection: CommandRejection }
  | { readonly outcome: 'unknown' };

/** The register as the executor sees it: one conditional write at a time. */
export interface RegisterPort {
  /**
   * Applies `command` to the register and reports what happened. Must always settle; reports
   * `unknown` when it cannot tell whether the write took effect.
   */
  write(command: RegisterCommand): Promise<LedgerRecord>;
}

/** The scope of a serial queue: one basket generation. */
export interface QueueScope {
  readonly basketId: BasketId;
  readonly generation: Generation;
}

export interface SerialQueue {
  /** Runs `task` after every earlier task of the same scope has settled, and returns its result. */
  run<T>(scope: QueueScope, task: () => T | Promise<T>): Promise<T>;
}

export interface CommandLedger {
  /** The record for a command ID, or null when none is recorded. */
  get(commandId: CommandId): LedgerRecord | null;
  /** Records the result once. When a record exists it is kept and returned unchanged. */
  record(commandId: CommandId, result: LedgerRecord): LedgerRecord;
}

export interface CommandExecutor {
  /**
   * Runs `command` once, as a task of its basket generation's queue, and records the result.
   * A repeated command ID returns the recorded or pending result and writes nothing.
   *
   * `onRecorded`, when given, is called once inside the same queue task, right after the result
   * is recorded and before any later task of the scope starts, so the caller can reconcile against
   * exactly the basket the write left. It is not called for a repeated command ID. If it throws,
   * the result stays recorded and the returned promise rejects.
   */
  execute(
    command: RegisterCommand,
    onRecorded?: (result: LedgerRecord) => void,
  ): Promise<LedgerRecord>;
  /** The recorded result of a command, or null while none is recorded. */
  recorded(commandId: CommandId): LedgerRecord | null;
}

export interface ExecutorDeps {
  readonly port: RegisterPort;
  readonly queue: SerialQueue;
  readonly ledger: CommandLedger;
}

export type CreateSerialQueue = () => SerialQueue;
export type CreateLedger = () => CommandLedger;
export type CreateExecutor = (deps: ExecutorDeps) => CommandExecutor;
