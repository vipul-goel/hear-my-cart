import type { Clock } from '@hear-my-cart/domain/kernel';

import type { IntentProvider } from './types.js';

/*
 * Keeps the provider ready for the next question. The provider compiles the reply format before it
 * answers the first request that uses it, and keeps the result for up to 24 hours after its last
 * use. Without a preparation the first caller of the day waits for that work, and may wait longer
 * than a question is allowed to take.
 *
 * `check` is called as the server starts and as each call connects. It sends one preparing request
 * (`IntentProvider.prepare`) when the provider has not answered for PREPARE_AGAIN_AFTER_MS, and
 * nothing otherwise. Nobody waits for that request, and its failure changes nothing: a question is
 * asked as ever, and the first call that connects PREPARE_PAUSE_AFTER_FAILURE_MS later or after that
 * tries again.
 */

/**
 * How long after the last answer the provider is prepared again: one hour. The provider keeps the
 * compiled reply format for up to 24 hours after its last use. That is the longest it promises, not
 * the shortest, so the limit here stays far below it. An hour still means at most one small extra
 * request an hour while they succeed, and none while calls are being answered.
 */
export const PREPARE_AGAIN_AFTER_MS = 60 * 60 * 1000;

/**
 * How long after a preparation failed no other is sent: one minute. A provider that refuses at once,
 * as with a wrong key or during an outage, would otherwise get one more request with every call that
 * connects, for nothing. A minute is short enough that a brief fault costs the preparation of the
 * calls of that minute only.
 */
export const PREPARE_PAUSE_AFTER_FAILURE_MS = 60 * 1000;

export interface ReadyProvider {
  /** The provider to ask questions of. An answer it gives counts as a use. */
  readonly intents: IntentProvider;
  /** Prepares the provider if its last use is too long ago. Returns at once and never throws. */
  check(): void;
  /** Ends a preparation in flight. From then on `check` sends nothing. */
  stop(): void;
}

/** Keeps `provider` ready. A provider with nothing to prepare is given back as it is. */
export function keepReady(provider: IntentProvider, clock: Clock): ReadyProvider {
  const prepare = provider.prepare?.bind(provider);
  if (prepare === undefined) {
    return { intents: provider, check: () => undefined, stop: () => undefined };
  }

  const stopping = new AbortController();
  /** When the provider last answered, a preparation or a question; null when that is not known. */
  let lastUsedAt: number | null = null;
  /** When the last preparation failed; null when none has, or when that is not known. */
  let failedAt: number | null = null;
  let preparing = false;

  /** The time, or null when the clock fails: a question never fails for it. */
  const now = (): number | null => {
    try {
      return clock.now();
    } catch {
      return null;
    }
  };

  const within = (since: number | null, ms: number): boolean => {
    const at = now();
    return since !== null && at !== null && at - since < ms;
  };

  const run = async (): Promise<void> => {
    preparing = true;
    let ready = false;
    try {
      ready = (await prepare(stopping.signal)) === 'ok';
    } catch {
      // `prepare` never rejects; if it did, the provider is just not known to be ready.
    }
    if (ready) lastUsedAt = now();
    else failedAt = now();
    preparing = false;
  };

  return {
    intents: {
      provider: provider.provider,
      async propose(context, signal) {
        const proposal = await provider.propose(context, signal);
        // Only an answer shows that the compiled format is there; a failure may never have used it.
        if (proposal.ok) lastUsedAt = now();
        return proposal;
      },
    },
    check() {
      if (preparing || stopping.signal.aborted) return;
      if (within(lastUsedAt, PREPARE_AGAIN_AFTER_MS)) return;
      if (within(failedAt, PREPARE_PAUSE_AFTER_FAILURE_MS)) return;
      void run();
    },
    stop() {
      stopping.abort();
    },
  };
}
