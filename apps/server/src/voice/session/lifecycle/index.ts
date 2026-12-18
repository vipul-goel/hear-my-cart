import type { CallHandle } from '@hear-my-cart/contracts';
import type { Scheduler } from '@hear-my-cart/domain/kernel';

import type { AppLogger } from '../../../logging/index.js';
import type { CallEndSource, PendingCallStore } from '../../twilio/types.js';

/*
 * The end of a call that has facades: one teardown, run once, whatever ends the call.
 *
 * Every signal that ends a call reaches the store of calls, which reports each call to its
 * listeners once, with the first signal's source (`PendingCallStore.onEnded`): the relay socket
 * closing, a status callback (the Connect action's callback and the number's call status callback
 * both arrive as one), the expiry of a call that never connected, and the app closing. The
 * lifecycle listens there, so a call that ends in any of these ways, in any order and any number
 * of times, is torn down once. A call it was not told about, or one already torn down, is left
 * alone: only a call that never connected can expire, and such a call has no facades.
 *
 * The teardown takes the steps of `CallEndSteps`, in this order:
 * 1. `mute`, at once: nothing more reaches the call's dialog, and its facades take no new step. A
 *    discard asked of the draft facade does nothing, since a muted call has no scope, and every
 *    other step is refused. A discard put off before the mute, by the draft facade or by the
 *    composition root, still reaches the request service, and so does the discard of the call's
 *    own draft that step 4 puts off.
 * 2. `endRequests`: the request book of the generation the call is linked to hears the hang-up.
 * 3. `endPairing`: pairing ends the call's link, or voids its reservation.
 * 4. `close`: the call's facades and every subscription made for it are closed, and the discard
 *    of the call's own draft, by its ID, in the book of the generation its link named, is put off
 *    to the scheduler's next turn. The composition root also discards that draft when the call's
 *    link ends or names another generation while the call lives.
 *
 * Steps 2 and 3 must not run inside a delivery to a call or a step a call's facades take (the end
 * would change the state that delivery or step is reading), nor inside a step of the register's
 * core, where the request service refuses a hang-up by throwing. What keeps them out:
 * - An end heard while the steps say they are busy, because a delivery to a call or a step taken
 *   through the services for one is under way, is put off.
 * - So is an end whose step 2 throws because the register performs a step. A withdrawal's step is
 *   one of the core's: the request service takes it later, on the basket's serial queue, outside
 *   every delivery and every step the facades take at once, so only step 2's refusal tells of it.
 * - A call with no link reaches no request service in step 2, so nothing refuses its end there.
 *   For such a call the only guard is that the store of calls reports an end only from the relay
 *   socket (its close, or a failure as the call is connected to it or as a message on it is
 *   handled), the status webhook, the expiry of a pending call and the app closing, none of which
 *   runs inside a step of the register's core.
 * An end that is put off runs steps 2 to 4 together, in order, on a zero-delay timer, which runs
 * outside every delivery and every step. If step 2 throws again there, the call's link is kept
 * rather than ended out of order: the call is closed, the failure is logged, and the cashier's
 * Reset or End then ends the requests and the link in the domain's own order.
 */

/** The services' side of the end of a call, which the composition root provides. */
export interface CallEndSteps {
  /**
   * True while a delivery to a call is under way, or a step taken through the services for a call:
   * one its facades take at once, or a discard put off to the scheduler's next turn. Not while a
   * withdrawal's step runs: the request service takes that step later, inside a step of the
   * register's core, where `endRequests` throws.
   */
  busy(): boolean;
  /**
   * Nothing more reaches the call's listeners, and its facades take no new step. A discard asked
   * of the draft facade does nothing, since a muted call has no scope, and every other step is
   * refused. A discard put off before the mute still reaches the request service, and so does the
   * discard of the call's own draft that `close` puts off.
   */
  mute(call: CallHandle): void;
  /**
   * The request book of the generation the call is linked to hears that the call hung up.
   * @throws Error while the register performs a step.
   */
  endRequests(call: CallHandle): void;
  /** Pairing hears that the call hung up. */
  endPairing(call: CallHandle): void;
  /**
   * Closes the call's facades and every subscription made for it, and puts off the discard of the
   * call's own draft in the request book to the scheduler's next turn.
   */
  close(call: CallHandle): void;
}

export interface CallLifecycleDeps {
  readonly steps: CallEndSteps;
  /** Puts a teardown off, with a zero delay. */
  readonly scheduler: Scheduler;
  readonly logger: AppLogger;
}

/** How a teardown went, as its log line names it. */
export type TeardownOutcome = 'ended' | 'endedLater' | 'linkKept';

export interface CallLifecycle {
  /**
   * Listens to the store for the end of every call. True when it listens; false, after logging
   * why, when the store refused the listener. A second call does nothing and gives the first
   * answer. Never throws.
   */
  attach(calls: PendingCallStore): boolean;
  /**
   * A call that has just got its facades: its end will tear them down.
   * @throws Error when the call is already known: a call is tracked once.
   */
  track(call: CallHandle): void;
  /** Tears the call down, the first time it is called for a tracked call. Never throws. */
  end(call: CallHandle, source: CallEndSource): void;
  /** The calls tracked and not yet torn down, ending ones included. */
  tracked(): readonly CallHandle[];
}

type CallState = 'live' | 'ending';

export function createCallLifecycle(deps: CallLifecycleDeps): CallLifecycle {
  const { steps, scheduler, logger } = deps;
  const calls = new Map<CallHandle, CallState>();
  let attached: boolean | null = null;

  /** Logs a failed step; a failing log line changes nothing. */
  const report = (call: CallHandle, step: string, error: unknown): void => {
    try {
      logger.error({ call, step, err: error }, 'a step of a call teardown failed');
    } catch {
      // Nothing more can be done.
    }
  };

  const tornDown = (call: CallHandle, source: CallEndSource, outcome: TeardownOutcome): void => {
    calls.delete(call);
    try {
      logger.info({ call, event: 'callTornDown', source, outcome }, 'call torn down');
    } catch {
      // Nothing more can be done.
    }
  };

  /** Runs one step that has nothing after it waiting on its result. */
  const attempt = (call: CallHandle, step: string, work: () => void): void => {
    try {
      work();
    } catch (error: unknown) {
      report(call, step, error);
    }
  };

  /** Steps 2 to 4. False when step 2 threw the first time, so that nothing ran. */
  const finish = (call: CallHandle, source: CallEndSource, later: boolean): boolean => {
    try {
      steps.endRequests(call);
    } catch (error: unknown) {
      if (!later) return false;
      report(call, 'endRequests', error);
      attempt(call, 'close', () => {
        steps.close(call);
      });
      tornDown(call, source, 'linkKept');
      return true;
    }
    attempt(call, 'endPairing', () => {
      steps.endPairing(call);
    });
    attempt(call, 'close', () => {
      steps.close(call);
    });
    tornDown(call, source, later ? 'endedLater' : 'ended');
    return true;
  };

  /** Puts steps 2 to 4 off together; a timer runs outside every delivery and step. */
  const putOff = (call: CallHandle, source: CallEndSource): void => {
    try {
      scheduler.schedule(0, () => {
        finish(call, source, true);
      });
    } catch (error: unknown) {
      // Only a scheduler that refuses a zero delay gets here: the call stays muted.
      report(call, 'putOff', error);
    }
  };

  const end = (call: CallHandle, source: CallEndSource): void => {
    if (calls.get(call) !== 'live') return;
    calls.set(call, 'ending');
    attempt(call, 'mute', () => {
      steps.mute(call);
    });
    let busy: boolean;
    try {
      busy = steps.busy();
    } catch (error: unknown) {
      report(call, 'busy', error);
      busy = true;
    }
    if (busy || !finish(call, source, false)) putOff(call, source);
  };

  return Object.freeze({
    attach(store: PendingCallStore): boolean {
      if (attached !== null) return attached;
      try {
        store.onEnded((ended) => {
          end(ended.handle, ended.source);
        });
        attached = true;
      } catch (error: unknown) {
        attached = false;
        try {
          logger.error({ err: error }, 'the end of calls cannot be heard');
        } catch {
          // Nothing more can be done.
        }
      }
      return attached;
    },

    track(call: CallHandle): void {
      if (calls.has(call)) throw new Error('A call is tracked once.');
      calls.set(call, 'live');
    },

    end,

    tracked: (): readonly CallHandle[] => Object.freeze([...calls.keys()]),
  });
}
