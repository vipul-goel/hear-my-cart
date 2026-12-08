/**
 * The serial executor: each command ID reaches the register at most once, ever, as a task of its
 * basket generation's queue, and its one result is recorded in the ledger. The rules are in
 * `api.ts`.
 *
 * Choices this implementation makes where the contract leaves room:
 * - `execute` takes a frozen shallow copy of the command it is given, and the command ID, the queue
 *   scope and the write all come from that copy. The port receives exactly the command that was
 *   accepted, even if the caller changes its own object while the task waits its turn.
 * - A repeat is matched by command ID alone: a command whose ID is recorded, or accepted and not
 *   yet recorded, gets that result whatever its other fields say, and is never written.
 * - From the moment a command ID is accepted until its result is recorded, the executor holds the
 *   promise of that result, so a repeat in that window waits for the same record. Once the result
 *   is recorded the ledger alone answers, and the executor lets go of the promise.
 * - Just before the write, inside the queue task, the ledger is read again: a record made meanwhile
 *   by anyone sharing the ledger is returned as a repeat, without a write and without `onRecorded`.
 * - A port that throws, rejects, or resolves with anything but a well-formed record cannot say
 *   whether the write took effect. The result is `unknown`: it is recorded like any other, passed
 *   to `onRecorded`, and `execute` resolves with it. The port's error is not kept.
 * - A repeat waiting on an accepted command resolves with the record even when the first caller's
 *   `onRecorded` throws; only the first caller's promise rejects.
 * - If the ledger itself throws, which only a broken ledger does, `execute` and every repeat
 *   waiting on it reject with that error, and the command ID stays held so it is never written
 *   again.
 */
import type { CommandId } from '@hear-my-cart/contracts';
import type { RegisterCommand } from '../commands/api.js';
import type { CommandExecutor, CreateExecutor, LedgerRecord, RegisterPort } from './api.js';
import { UNKNOWN_RECORD, readLedgerRecord } from './ledger.js';

/** The one write of a command. Anything but a well-formed record is an unknown outcome. */
async function writeOnce(port: RegisterPort, command: RegisterCommand): Promise<LedgerRecord> {
  try {
    return readLedgerRecord(await port.write(command)) ?? UNKNOWN_RECORD;
  } catch {
    return UNKNOWN_RECORD;
  }
}

export const createExecutor: CreateExecutor = ({ port, queue, ledger }) => {
  /** The result of each command ID accepted and not yet recorded. */
  const accepted = new Map<CommandId, Promise<LedgerRecord>>();

  const execute: CommandExecutor['execute'] = (given, onRecorded) => {
    // The command as accepted: the caller's object is read once, here, and the key, the scope and
    // the write all use this copy.
    const command: RegisterCommand = Object.freeze({ ...given });
    const { commandId } = command;
    const recorded = ledger.get(commandId);
    if (recorded !== null) return Promise.resolve(recorded);
    const waiting = accepted.get(commandId);
    if (waiting !== undefined) return waiting;

    const result = Promise.withResolvers<LedgerRecord>();
    // Repeats observe a failure through their own handlers; none may ever come.
    result.promise.catch(() => undefined);
    accepted.set(commandId, result.promise);

    const scope = { basketId: command.basketId, generation: command.generation };
    return queue.run(scope, async () => {
      let record: LedgerRecord;
      let repeat: boolean;
      try {
        const earlier = ledger.get(commandId);
        repeat = earlier !== null;
        record = earlier ?? ledger.record(commandId, await writeOnce(port, command));
      } catch (error) {
        result.reject(error);
        throw error;
      }
      accepted.delete(commandId);
      result.resolve(record);
      if (!repeat) onRecorded?.(record);
      return record;
    });
  };

  const executor: CommandExecutor = {
    execute,
    recorded: (commandId) => ledger.get(commandId),
  };
  return Object.freeze(executor);
};
