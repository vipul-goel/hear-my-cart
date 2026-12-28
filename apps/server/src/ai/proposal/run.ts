import type { IntentFailure, IntentKind, IntentProposal } from '@hear-my-cart/contracts';
import type { Clock, Scheduler } from '@hear-my-cart/domain/kernel';

import type { AppLogger } from '../../logging/index.js';

/*
 * The frame around everything asked of a provider, fake or live: a time limit on the injected
 * scheduler, the caller's abort signal, the guarantee that there is always one result and never
 * an exception, and the one log line. A question runs in it (`runProposal`), and so does the
 * request that prepares the provider before the first question (`runPreparation`).
 */

export interface ProposalRunDeps {
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  readonly logger: AppLogger;
  /** How long an attempt may take before it is the `timeout` failure. */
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

/** The message of the one log line per preparation. */
export const PREPARATION_LOG_MESSAGE = 'model preparation';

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

/** Writes the one line of a preparation: how long it took and its outcome class, nothing else. */
export function logPreparation(
  logger: AppLogger,
  durationMs: number | undefined,
  outcome: ProposalOutcome,
): void {
  logger.info(
    durationMs === undefined ? { outcome } : { durationMs, outcome },
    PREPARATION_LOG_MESSAGE,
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

/** What a frame gives when an attempt fails, and the line it writes at the end. */
interface FrameResults<Result> {
  readonly failed: (kind: IntentFailure) => Result;
  readonly log: (durationMs: number | undefined, result: Result) => void;
}

/**
 * Runs one attempt under the time limit and the caller's signal. Never rejects.
 *
 * - An already aborted `signal` gives `unavailable` and the attempt is never started.
 * - `signal` aborted while the attempt runs gives `unavailable` at once and aborts the attempt.
 * - No result within `timeoutMs` on the scheduler gives `timeout` at once and aborts the attempt.
 * - Whichever comes first wins; the timer is cancelled when the run settles.
 * - A clock that throws only costs the latency in the log line; a timer that cannot be
 *   cancelled or a log destination that throws never stops the result.
 */
function runFrame<Result>(
  deps: ProposalRunDeps,
  signal: AbortSignal,
  attempt: (signal: AbortSignal) => Promise<Result>,
  results: FrameResults<Result>,
): Promise<Result> {
  const started = readClock(deps.clock);
  return new Promise<Result>((resolve) => {
    let settled = false;
    let cancelTimer = (): void => undefined;
    const controller = new AbortController();

    const finish = (result: Result, stopAttempt: boolean): void => {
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
        results.log(elapsedSince(deps.clock, started), result);
      } catch {
        // A broken log destination never turns a result into an exception.
      }
      resolve(result);
    };

    function onAbort(): void {
      finish(results.failed('unavailable'), true);
    }

    if (signal.aborted) {
      finish(results.failed('unavailable'), false);
      return;
    }

    try {
      const timer = deps.scheduler.schedule(deps.timeoutMs, () => {
        finish(results.failed('timeout'), true);
      });
      cancelTimer = () => {
        timer.cancel();
      };
    } catch {
      // The timeout could not be armed, so the request is not sent.
      finish(results.failed('unavailable'), false);
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });

    let pending: Promise<Result>;
    try {
      pending = attempt(controller.signal);
    } catch {
      finish(results.failed('unavailable'), true);
      return;
    }
    pending.then(
      (result) => {
        finish(result, false);
      },
      () => {
        finish(results.failed('unavailable'), true);
      },
    );
  });
}

/** Runs one attempt at a proposal in the frame (`runFrame`). Never rejects. */
export function runProposal(
  deps: ProposalRunDeps,
  signal: AbortSignal,
  attempt: ProposalAttempt,
): Promise<IntentProposal> {
  return runFrame<IntentProposal>(deps, signal, attempt, {
    failed: failure,
    log: (durationMs, proposal) => {
      logProposal(deps.logger, durationMs, proposal);
    },
  });
}

/** Runs one preparation of the provider in the same frame, with its own line. Never rejects. */
export function runPreparation(
  deps: ProposalRunDeps,
  signal: AbortSignal,
  attempt: (signal: AbortSignal) => Promise<ProposalOutcome>,
): Promise<ProposalOutcome> {
  return runFrame<ProposalOutcome>(deps, signal, attempt, {
    failed: (kind) => kind,
    log: (durationMs, outcome) => {
      logPreparation(deps.logger, durationMs, outcome);
    },
  });
}
