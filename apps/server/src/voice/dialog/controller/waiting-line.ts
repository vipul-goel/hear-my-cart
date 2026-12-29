import type { Scheduler } from '@hear-my-cart/domain/kernel';

import type { FlowSession, Turn, UtteranceId } from '../../session/types.js';
import { oneMoment } from '../../templates/waiting.js';

/*
 * The line a caller hears when a question takes longer than usual: "One moment.". Both call flows
 * that ask the language service use it: the conversation (`conversation.ts`) and the keypad test
 * (`probe/flow.ts`).
 *
 * It is said once for a question, WAITING_LINE_AFTER_MS after the question was handed on, and only
 * while that turn is still current and unanswered. A key, an interruption, a pause, a newer final
 * prompt and the end of the call each abort the turn's signal, which stops the wait at once; the
 * answer or the failure stops it too. A line queued and not yet sent when the wait is stopped is
 * taken back. The session drops the line while the call is being ended or speech is paused.
 *
 * It is queued as an aside (`FlowSpeechQueue.sayAside`): it is never the last thing said, for 7 and a
 * spoken repeat, and never the reply that the reply latency measures.
 *
 * Never while a confirmation waits for its answer, a draft's or a withdrawal's. The consent gate
 * reads an interrupted readback again after a quiet window counted from the final prompt, as long as
 * this wait, and arms only once the playback tracker has reported that reading as finished. Lines
 * sent close together are played in one stretch, and the tracker gives one answer for the whole of
 * it. So this line beside a reading could delay the arming, or leave the reading unproven and have it
 * read once more. The caller of a pending confirmation has the reading itself to hear, so nothing is
 * said here. A gate that cannot be read counts as having one pending.
 */

/**
 * How long after a question was handed on the line is said, in milliseconds. Most answers come
 * sooner (docs/TRD.md, section 11), so they are heard alone; a caller who hears nothing for much
 * longer than this speaks again, and that ends the question.
 */
export const WAITING_LINE_AFTER_MS = 1_500;

/** Whether the consent gate surely holds no confirmation. False when it cannot be read. */
export function nothingPending(session: FlowSession): boolean {
  try {
    return session.gate.pending() === null;
  } catch {
    return false;
  }
}

/** Whether the consent gate surely holds a confirmation. False when it cannot be read. */
export function confirmationPending(session: FlowSession): boolean {
  try {
    return session.gate.pending() !== null;
  } catch {
    return false;
  }
}

/**
 * Starts the wait for one question, just handed on. Gives the function that stops it, to be called
 * as the question is answered or fails; calling it again does nothing. Nothing here throws: a call
 * whose waiting line cannot be said goes on without it.
 */
export function startWaitingLine(
  scheduler: Scheduler,
  session: FlowSession,
  turn: Turn,
): () => void {
  const { signal } = turn;
  let stopped = false;
  let said: UtteranceId | null = null;
  let cancelTimer: () => void = () => undefined;

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    signal.removeEventListener('abort', stop);
    try {
      cancelTimer();
      if (said !== null) session.speech.cancel(said);
    } catch {
      // A line that cannot be taken back is said: it is true either way.
    }
  };

  const say = (): void => {
    try {
      if (stopped || !turn.isCurrent() || session.ended || session.paused()) return;
      if (!nothingPending(session)) return;
      said = session.speech.sayAside?.(oneMoment) ?? null;
    } catch {
      // The question goes on without the line.
    }
  };

  if (signal.aborted) return stop;
  signal.addEventListener('abort', stop);
  try {
    const timer = scheduler.schedule(WAITING_LINE_AFTER_MS, say);
    cancelTimer = () => {
      timer.cancel();
    };
  } catch {
    // The question goes on without the line.
  }
  return stop;
}
