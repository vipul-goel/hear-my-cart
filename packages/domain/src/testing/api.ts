/**
 * Test support. Nothing in this module may be imported by production code; it is reachable only
 * through the `@hear-my-cart/domain/testing` subpath, which only tests use.
 *
 * Rules the fault-injecting register keeps:
 * - It wraps a real `RegisterPort` and forwards each write unchanged unless a fault is set.
 * - `delay` waits on the injected scheduler, then forwards: no real timer, no wall clock.
 * - `reject` never forwards; it reports the given rejection.
 * - `appliedUnconfirmed` forwards, so the inner register applies the write, then reports
 *   `unknown`: a lost confirmation.
 * - The fault set by `setFault` applies to every later write until changed; `setFault` affects
 *   no write already in flight.
 * - It counts every write it receives by command ID, so a test can prove that one command ID
 *   reached the register once.
 */
import type { CommandId } from '@hear-my-cart/contracts';
import type { CommandRejection, RegisterCommand } from '../commands/api.js';
import type { RegisterPort } from '../executor/api.js';
import type { Scheduler } from '../kernel/index.js';

export type Fault =
  | { readonly kind: 'none' }
  | { readonly kind: 'delay'; readonly delayMs: number }
  | { readonly kind: 'reject'; readonly rejection: CommandRejection }
  | { readonly kind: 'appliedUnconfirmed' };

export interface FaultyRegister extends RegisterPort {
  /** Sets the fault for every later write. */
  setFault(fault: Fault): void;
  /** Every write received, in order, whatever the fault. */
  readonly received: readonly RegisterCommand[];
  /** How many writes with this command ID were received. */
  writesFor(commandId: CommandId): number;
}

export interface FaultyRegisterDeps {
  readonly inner: RegisterPort;
  readonly scheduler: Scheduler;
}

export type CreateFaultyRegister = (deps: FaultyRegisterDeps) => FaultyRegister;
