/**
 * The command records of the open lanes: an open lane gets a command ledger and a serial executor
 * of its own at its first register command, over the register core's one serial queue and one
 * register port. A lane's records live exactly as long as the lane.
 *
 * Rules it keeps:
 * - An open lane gets its ledger and its executor at its first need and keeps the same two until it
 *   closes. So every rule of the domain's executor holds for each lane: the register port gets at
 *   most one write per command ID; a repeated or in-flight command ID gets the recorded or pending
 *   result and writes nothing; a record is written once and never replaced, `unknown` included.
 * - Each executor has a ledger of its own, and the cashier adapter hands each command only to the
 *   executor of the lane it acts on, so no two executors share a ledger or a command in flight.
 * - Every generation of a lane uses the lane's one ledger, so a request of an earlier generation,
 *   after End or Reset, reads its command's record for as long as the lane is open.
 * - Lanes are held by their entry object, never by label: a later lane that draws the same label
 *   is another entry and never reaches an earlier lane's records. What is held for a lane sits in
 *   a WeakMap keyed by its entry, so that if a close ever failed before the store's `laneClosed`
 *   hook ran, the lane's ledger and executor would still go with its entry rather than being held
 *   for good.
 * - When a lane closes, the store calls its `laneClosed` hook, which the register core wires to
 *   `forget`. What is held for the lane is dropped, and its ledger keeps nothing from then on, for
 *   the executor that holds it as well: it answers null for every command ID, and a write still in
 *   flight records its result into nothing. That record is checked and frozen as the domain's
 *   ledger does it, goes back to the executor and its caller, and is kept nowhere.
 * - Nothing new is held for a lane that is not open, and no record of it is ever answered: any
 *   call that names it drops what is still held for it. A command handed to it gets an executor of
 *   its own whose ledger keeps nothing; the register port refuses that write, because the store no
 *   longer holds the lane's baskets.
 * - This module runs no command: the cashier adapter alone hands commands to the executors.
 */
import type { CommandId } from '@hear-my-cart/contracts';
import {
  createExecutor,
  createLedger,
  type CommandExecutor,
  type CommandLedger,
  type LedgerRecord,
  type RegisterPort,
  type SerialQueue,
} from '@hear-my-cart/domain/executor';

import type { LaneEntry } from '../store/index.js';

export interface LaneCommandsDeps {
  /** The register core's one register port. */
  readonly port: RegisterPort;
  /** The register core's one serial queue, which every task of a basket generation joins. */
  readonly queue: SerialQueue;
}

export interface LaneCommands {
  /**
   * The executor of an open lane, created at its first need. A lane that is not open gets an
   * executor of its own whose ledger keeps nothing, and nothing is held for it.
   */
  executorOf(lane: LaneEntry): CommandExecutor;
  /** The lane's record of a command, or null; always null once the lane is not open. */
  recorded(lane: LaneEntry, commandId: CommandId): LedgerRecord | null;
  /**
   * The lane has closed: drops its ledger and its executor, and the ledger keeps nothing from now
   * on. Idempotent.
   *
   * @throws Error for a lane that is still open: its records still guard its writes.
   */
  forget(lane: LaneEntry): void;
}

/** A lane's ledger: the domain's ledger until the lane is forgotten, and nothing after that. */
interface LaneLedger {
  readonly ledger: CommandLedger;
  /** Drops every record; from now on the ledger keeps nothing. */
  forget(): void;
}

/** What is held for one open lane. */
interface Held {
  readonly ledger: LaneLedger;
  readonly executor: CommandExecutor;
}

function createLaneLedger(): LaneLedger {
  let records: CommandLedger | null = createLedger();
  const ledger: CommandLedger = {
    get: (commandId) => (records === null ? null : records.get(commandId)),
    // Once forgotten, a result is recorded by a domain ledger made for this one call, which checks
    // and freezes it as every ledger does and is dropped as soon as it returns the record.
    record: (commandId, result) => (records ?? createLedger()).record(commandId, result),
  };
  return Object.freeze({
    ledger: Object.freeze(ledger),
    forget: (): void => {
      records = null;
    },
  });
}

export function createLaneCommands(deps: LaneCommandsDeps): LaneCommands {
  const { port, queue } = deps;
  /** The ledger and executor of each open lane that has needed one, keyed weakly by its entry. */
  const lanes = new WeakMap<LaneEntry, Held>();

  function create(): Held {
    const ledger = createLaneLedger();
    const executor = createExecutor({ port, queue, ledger: ledger.ledger });
    return Object.freeze({ ledger, executor });
  }

  /** Drops what is held for a lane and empties its ledger. */
  function drop(lane: LaneEntry): void {
    const held = lanes.get(lane);
    if (held === undefined) return;
    lanes.delete(lane);
    held.ledger.forget();
  }

  const commands: LaneCommands = {
    executorOf(lane: LaneEntry): CommandExecutor {
      if (lane.open) {
        const held = lanes.get(lane);
        if (held !== undefined) return held.executor;
        const created = create();
        lanes.set(lane, created);
        return created.executor;
      }
      drop(lane);
      const unheld = create();
      unheld.ledger.forget();
      return unheld.executor;
    },

    recorded(lane: LaneEntry, commandId: CommandId): LedgerRecord | null {
      if (!lane.open) {
        drop(lane);
        return null;
      }
      return lanes.get(lane)?.ledger.ledger.get(commandId) ?? null;
    },

    forget(lane: LaneEntry): void {
      if (lane.open) {
        throw new Error("A lane's command records are forgotten only once the lane has closed.");
      }
      drop(lane);
    },
  };
  return Object.freeze(commands);
}
