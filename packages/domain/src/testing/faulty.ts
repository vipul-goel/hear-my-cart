/**
 * The fault-injecting register: it wraps a real register port and makes a write slow, rejected, or
 * applied but unconfirmed, when a test asks. The rules are in `api.ts`. It is test support: the
 * `@hear-my-cart/domain/testing` subpath reaches it, and no production entry point does.
 *
 * Choices this implementation makes where the contract leaves room:
 * - The fault is read when a write arrives and kept for that write, so `setFault` changes only
 *   later writes: a delayed write already waiting still forwards when its delay ends.
 * - `setFault` checks the fault and keeps a frozen copy. A delay the scheduler would refuse is a
 *   RangeError; any other kind of fault, or a rejection that is not a command rejection, is a
 *   TypeError. Either way the previous fault stays in effect.
 * - Every write is counted when it arrives, before its fault applies, whatever happens to it next.
 *   `received` is a frozen copy of the writes so far, taken when it is read.
 * - A forwarded write is the command object as received, unchanged.
 * - `appliedUnconfirmed` reports `unknown` whether the inner write resolves or fails: either way
 *   the caller cannot know what the register did.
 */
import type { CommandId } from '@hear-my-cart/contracts';
import { COMMAND_REJECTIONS, type RegisterCommand } from '../commands/api.js';
import type { LedgerRecord } from '../executor/api.js';
import { assertValidDelayMs } from '../kernel/index.js';
import type { CreateFaultyRegister, Fault, FaultyRegister } from './api.js';

const NO_FAULT: Fault = Object.freeze({ kind: 'none' });
const UNCONFIRMED: Fault = Object.freeze({ kind: 'appliedUnconfirmed' });
const UNKNOWN: LedgerRecord = Object.freeze({ outcome: 'unknown' });
const REJECTIONS: ReadonlySet<string> = new Set(COMMAND_REJECTIONS);

/** A frozen copy of a valid fault. Throws for anything else. */
function checkedFault(fault: Fault): Fault {
  switch (fault.kind) {
    case 'none':
      return NO_FAULT;
    case 'delay': {
      const { delayMs } = fault;
      assertValidDelayMs(delayMs);
      const delay: Fault = { kind: 'delay', delayMs };
      return Object.freeze(delay);
    }
    case 'reject': {
      const { rejection } = fault;
      if (typeof rejection !== 'string' || !REJECTIONS.has(rejection)) {
        throw new TypeError('A rejected write needs one of the command rejections.');
      }
      const reject: Fault = { kind: 'reject', rejection };
      return Object.freeze(reject);
    }
    case 'appliedUnconfirmed':
      return UNCONFIRMED;
    default:
      throw new TypeError('A fault is none, delay, reject or appliedUnconfirmed.');
  }
}

export const createFaultyRegister: CreateFaultyRegister = ({ inner, scheduler }) => {
  let fault: Fault = NO_FAULT;
  const received: RegisterCommand[] = [];
  const counts = new Map<CommandId, number>();

  const wait = (delayMs: number): Promise<void> =>
    new Promise((resolve) => {
      scheduler.schedule(delayMs, () => resolve());
    });

  /** Carries out one write under the fault it arrived with. */
  const perform = async (command: RegisterCommand, current: Fault): Promise<LedgerRecord> => {
    switch (current.kind) {
      case 'none':
        return inner.write(command);
      case 'delay':
        await wait(current.delayMs);
        return inner.write(command);
      case 'reject':
        return { outcome: 'rejected', rejection: current.rejection };
      case 'appliedUnconfirmed':
        try {
          await inner.write(command);
        } catch {
          // The outcome is unknown either way.
        }
        return UNKNOWN;
    }
  };

  const register: FaultyRegister = {
    write: (command) => {
      received.push(Object.freeze({ ...command }));
      counts.set(command.commandId, (counts.get(command.commandId) ?? 0) + 1);
      return perform(command, fault);
    },
    setFault: (next) => {
      fault = checkedFault(next);
    },
    get received() {
      return Object.freeze([...received]);
    },
    writesFor: (commandId) => counts.get(commandId) ?? 0,
  };
  return Object.freeze(register);
};
