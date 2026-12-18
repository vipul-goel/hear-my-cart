import type { CallHandle } from '@hear-my-cart/contracts';
import type { Scheduler } from '@hear-my-cart/domain/kernel';

import type { VoiceFacades } from '../services/facade.js';
import type { CallerKey, RegisterServices, ServiceDeps } from '../services/ports.js';
import { wireCall, type CallWiring } from './call.js';

/*
 * The calls that have facades over the register's services, by handle, and the services' side of
 * the end of one (the steps the call lifecycle takes, in its order).
 *
 * - A call gets its facades once, when it connects (`wireCall`), with the pairing service's key of
 *   its caller's number, or none. A call whose facades cannot be built is not kept, and nothing
 *   stays subscribed for it.
 * - `busy` is true while a delivery to any call's facades is under way, or a step that changes
 *   something through the services for a call: one its facades take at once, or a discard put off
 *   to the scheduler's next turn, when that turn comes. An end that arrives then must not reach
 *   the services until it is over. A withdrawal's step is not counted: the request service takes
 *   it later, on the basket's serial queue, inside a step of the register's core, where
 *   `endRequests` throws; an end that arrives inside it is put off on that refusal instead.
 * - `endRequests` gives the request book of the generation the call is linked to its hang-up
 *   (`RequestService.callEnded`); `endPairing` gives pairing its hang-up (`PairingService.callEnded`).
 *   Neither writes to a basket. The request service throws while the register performs a step.
 * - `close` also puts off the discard of the call's own draft (`wireCall`), so a draft left in the
 *   book of the generation the call's link named goes with the call, by its ID only.
 * - Every step does nothing for a call that has no facades here.
 */

export interface WiredCallsDeps {
  readonly services: RegisterServices;
  readonly scheduler: Scheduler;
  readonly logger: ServiceDeps['logger'];
}

export interface WiredCalls {
  /**
   * Builds the facades of a call that has just connected, bound to it alone. `callerKey` is the
   * pairing service's key of the caller's number, or null when the call has none: the call's
   * session facade hands it to pairing with every code entry, and it goes when the call's
   * facades go. The number itself never reaches this part.
   * @throws Error when the call already has facades: a call gets them once. Also the error that
   *   stopped the facades being built; the call is then not kept, and nothing stays subscribed
   *   for it.
   */
  connect(call: CallHandle, callerKey: CallerKey | null): VoiceFacades;
  /**
   * True while a delivery to a call's facades, a step one of them takes at once, or a discard put
   * off to the scheduler's next turn is under way; not while a withdrawal's step runs on the
   * basket's queue.
   */
  busy(): boolean;
  /**
   * The call ended: nothing more reaches its listeners, and its facades take no new step. A
   * discard asked of its draft facade does nothing, since a muted call has no scope, and every
   * other step is refused. A discard put off before the mute, by its draft facade or by the
   * wiring, still reaches the request service, and so does the discard of the call's own draft
   * that `close` puts off.
   */
  mute(call: CallHandle): void;
  /**
   * The request book of the generation the call is linked to hears that the call hung up. Nothing
   * for a call with no link.
   * @throws Error while the register performs a step.
   */
  endRequests(call: CallHandle): void;
  /** Pairing hears that the call hung up: it ends the link or voids the code the call holds. */
  endPairing(call: CallHandle): void;
  /**
   * Closes the call's query facade, puts off the discard of the call's own draft in the request
   * book to the scheduler's next turn, ends every subscription made for the call, and forgets it.
   */
  close(call: CallHandle): void;
  /** The calls that have facades now. */
  handles(): readonly CallHandle[];
}

export function createWiredCalls(deps: WiredCallsDeps): WiredCalls {
  const { services, scheduler, logger } = deps;
  const calls = new Map<CallHandle, CallWiring>();
  let depth = 0;

  const within = <T>(work: () => T): T => {
    depth += 1;
    try {
      return work();
    } finally {
      depth -= 1;
    }
  };

  return Object.freeze({
    connect(call: CallHandle, callerKey: CallerKey | null): VoiceFacades {
      if (calls.has(call)) throw new Error('A call gets its facades once.');
      const wired = wireCall({ call, callerKey, services, scheduler, logger, within });
      calls.set(call, wired);
      return wired.facades;
    },

    busy: (): boolean => depth > 0,

    mute(call: CallHandle): void {
      calls.get(call)?.mute();
    },

    endRequests(call: CallHandle): void {
      const link = calls.get(call)?.link() ?? null;
      if (link === null) return;
      services.requests.callEnded({ basketId: link.basketId, generation: link.generation });
    },

    endPairing(call: CallHandle): void {
      if (!calls.has(call)) return;
      services.pairing.callEnded(call);
    },

    close(call: CallHandle): void {
      const wired = calls.get(call);
      if (wired === undefined) return;
      calls.delete(call);
      wired.close();
    },

    handles: (): readonly CallHandle[] => Object.freeze([...calls.keys()]),
  });
}
