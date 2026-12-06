import type { IntentFailure, IntentKind, IntentProposal } from '@hear-my-cart/contracts';
import type { Clock, Scheduler } from '@hear-my-cart/domain/kernel';

import type { AppLogger } from '../../logging/index.js';

/*
 * The frame around every proposal, fake or live: the model timeout on the injected scheduler,
 * the caller's abort signal, the guarantee that the result is always one proposal and never an
 * exception, and the one log line.
 */

export interface ProposalRunDeps {
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  readonly logger: AppLogger;
  /** How long a proposal may take before it is the `timeout` failure. */
  readonly timeoutMs: number;
}

/**
 * One attempt at a proposal. `signal` is aborted when the attempt is no longer wanted (timeout or
 * the caller's abort); the attempt should stop its work then. Its result is ignored once the run
 * has settled. A rejection counts as `unavailable`.
 */
export type ProposalAttempt = (signal: AbortSignal) => Promise<IntentProposal>;

/** The outcome class written to the log: `ok` or the failure. */
export type ProposalOutcome = 'ok' | IntentFailure;

/** The message of the one log line per proposal. */
export const PROPOSAL_LOG_MESSAGE = 'intent proposal';

const failure = (kind: IntentFailure): IntentProposal =>
  Object.freeze({ ok: false, failure: kind });

/**
 * Writes the one line of a proposal: latency, outcome class and intent kind, nothing else.
 * `durationMs` is the logger's allowlisted duration field, so a latency of a second or more is
 * kept. It is left out when the clock could not measure it.
 */
export function logProposal(
  logger: AppLogger,
  durationMs: number | undefined,
  proposal: IntentProposal,
): void {
  const outcome: ProposalOutcome = proposal.ok ? 'ok' : proposal.failure;
  const intentKind: IntentKind | null = proposal.ok ? proposal.intent.kind : null;
  logger.info(
    durationMs === undefined ? { outcome, intentKind } : { durationMs, outcome, intentKind },
    PROPOSAL_LOG_MESSAGE,
  );
}

/** The clock's reading, or undefined when it throws or gives something other than a number. */
function readClock(clock: Clock): number | undefined {
  try {
    const now = clock.now();
    return Number.isFinite(now) ? now : undefined;
  } catch {
    return undefined;
  }
}

/** Milliseconds since `started`, or undefined when either reading is missing. */
function elapsedSince(clock: Clock, started: number | undefined): number | undefined {
  const now = readClock(clock);
  if (started === undefined || now === undefined) return undefined;
  return Math.max(0, now - started);
}

/**
 * Runs one attempt under the model timeout and the caller's signal. Never rejects.
 *
 * - An already aborted `signal` gives `unavailable` and the attempt is never started.
 * - `signal` aborted while the attempt runs gives `unavailable` at once and aborts the attempt.
 * - No result within `timeoutMs` on the scheduler gives `timeout` at once and aborts the attempt.
 * - Whichever comes first wins; the timer is cancelled when the run settles.
 * - A clock that throws only costs the latency in the log line; a timer that cannot be
 *   cancelled or a log destination that throws never stops the result.
 */
export function runProposal(
  deps: ProposalRunDeps,
  signal: AbortSignal,
  attempt: ProposalAttempt,
): Promise<IntentProposal> {
  const started = readClock(deps.clock);
  return new Promise<IntentProposal>((resolve) => {
    let settled = false;
    let cancelTimer = (): void => undefined;
    const controller = new AbortController();

    const finish = (proposal: IntentProposal, stopAttempt: boolean): void => {
      if (settled) return;
      settled = true;
      try {
        cancelTimer();
      } catch {
        // The timer fires into a settled run, which ignores it.
      }
      signal.removeEventListener('abort', onAbort);
      if (stopAttempt) controller.abort();
      try {
        logProposal(deps.logger, elapsedSince(deps.clock, started), proposal);
      } catch {
        // A broken log destination never turns a proposal into an exception.
      }
      resolve(proposal);
    };

    function onAbort(): void {
      finish(failure('unavailable'), true);
    }

    if (signal.aborted) {
      finish(failure('unavailable'), false);
      return;
    }

    try {
      const timer = deps.scheduler.schedule(deps.timeoutMs, () => {
        finish(failure('timeout'), true);
      });
      cancelTimer = () => {
        timer.cancel();
      };
    } catch {
      // The timeout could not be armed, so the request is not sent.
      finish(failure('unavailable'), false);
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });

    let pending: Promise<IntentProposal>;
    try {
      pending = attempt(controller.signal);
    } catch {
      finish(failure('unavailable'), true);
      return;
    }
    pending.then(
      (proposal) => {
        finish(proposal, false);
      },
      () => {
        finish(failure('unavailable'), true);
      },
    );
  });
}
