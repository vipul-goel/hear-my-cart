import type { Clock, Scheduler, TimerHandle } from '@hear-my-cart/domain/kernel';

import { estimatedSpeakingMs } from '../speaking-time.js';
import type { UtteranceId } from '../types.js';

/*
 * When the call has been silent for a while with a question waiting for a yes or a no: the call has
 * nothing left to say that is still playing, and the caller gives no sign of speaking. Then the
 * consent gate is told, and decides what is said (`CallConsentGate.silent`).
 *
 * It is kept beside the session and not in the call flow or the gate, because the session alone has
 * all that it takes: every line the socket took, whoever queued it, every sign of the caller, and
 * the tracker's word that a line has finished. A flow is not told of a line that is not known to have
 * finished, and must not be able to say the one line that leaves the question the last thing said. The
 * gate hears of no line but its own, and of no sound of the caller that comes without words.
 *
 * The silence starts when the later of two things is over: what the call said, and the caller's last
 * sign. A line is over when the tracker reports its finish or, where no report comes, when the time
 * is up that it is estimated to take, counted from the end of the line before it. The estimate errs
 * long, so without reports the caller hears a longer silence, never a shorter one. The caller's words
 * and keys cut off what is being said, so nothing said before them plays after them.
 *
 * The platform can play a line on in spite of a key. The silence that is counted from that key then
 * ends too early, perhaps while the line still plays, and the gate has nothing to say yet. It shows
 * when the tracker reports the end of a line that others were sent after: those play only from then
 * on. A count that runs is left as it is. Once none runs, the silence is counted anew from the
 * estimated end of those lines. Otherwise a question that was heard to its end only then would be
 * followed by nothing until its time is up.
 *
 * It is no silence while the caller waits for the call: from the moment the flow was handed words of
 * the caller until a line is said that is no aside, such as "One moment.", or until a newer input has
 * ended that turn. An answer that has not come after `ANSWER_AWAITED_MS` is not waited for any longer.
 *
 * Nothing is timed unless a question waits, and nothing is kept but times, the ids of the last lines
 * and what kind of sign the last one was: no word, and not which key.
 */

/**
 * How long nobody speaks, in milliseconds, before the call speaks again of its own accord about a
 * question that waits for a yes or a no.
 */
export const SILENCE_MS = 5_000;

/**
 * How long after words of the caller an answer to them is still expected, in milliseconds. By default
 * the language model is given up well before that, and the call then says so.
 */
export const ANSWER_AWAITED_MS = 15_000;

/**
 * How many of the lines sent last are kept while their end has not been reported. The ones before them
 * are let go: they are over, whatever is reported of them.
 */
const LINES_KEPT = 32;

/** A line whose end has not been reported, and how long it is estimated to take. */
interface UnfinishedLine {
  readonly id: UtteranceId;
  readonly takesMs: number;
}

/**
 * How the caller gave a sign:
 * - `sound`: by speaking, or making a sound, of which no words have come yet;
 * - `interruption`: in the same way, and it cut off what the call was saying;
 * - `words`: with a final transcript;
 * - `key`: with a key.
 */
export type CallerSign = 'sound' | 'interruption' | 'words' | 'key';

/** What is known of the caller when the call has been silent for a while. */
export interface CallerThen {
  /** When the caller last gave a sign, or null when there was none. */
  readonly callerAt: number | null;
  /** Whether that sign was a sound of which no words have come. */
  readonly wordless: boolean;
}

export interface SilenceDeps {
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  /** Whether a question waits for a yes or a no now. */
  readonly questionWaits: () => boolean;
  /**
   * When the caller's last words were handed to the flow, while no answer to them has been said and
   * they are still being worked on; otherwise null.
   */
  readonly answerAwaitedSince: () => number | null;
  /** Nobody has spoken for `SILENCE_MS`, and a question waits. */
  readonly silent: (caller: CallerThen) => void;
}

export interface Silence {
  /** The socket has taken this line now. */
  said(id: UtteranceId, words: string): void;
  /** The tracker reports now that this line has finished. */
  finished(id: UtteranceId): void;
  /** The caller gave a sign now. */
  caller(sign: CallerSign): void;
  /** Nothing is timed any more, until one of the above happens again with a question waiting. */
  stop(): void;
}

export function createSilence(deps: SilenceDeps): Silence {
  const { clock, scheduler } = deps;
  /** When what the call has said so far is over, as reported or estimated. */
  let spokenUntil = clock.now();
  /** The line sent last: only its finish says that nothing is playing any more. */
  let lastLine: UtteranceId | null = null;
  /** The lines sent last whose end has not been reported, nor that of a later one; oldest first. */
  let unfinished: readonly UnfinishedLine[] = [];
  /**
   * When the end of a line was reported that `unfinished` follows, until that is taken into
   * `spokenUntil` (`countAnew`); null when there is nothing to take in.
   */
  let playedOnAt: number | null = null;
  let callerAt: number | null = null;
  let wordless = false;
  let timer: TimerHandle | null = null;

  const stop = (): void => {
    timer?.cancel();
    timer = null;
  };

  const wakeAt = (at: number): void => {
    stop();
    timer = scheduler.schedule(Math.max(0, at - clock.now()), () => {
      timer = null;
      if (!deps.questionWaits()) return;
      const awaitedSince = deps.answerAwaitedSince();
      const awaitedUntil = awaitedSince === null ? 0 : awaitedSince + ANSWER_AWAITED_MS;
      // The caller waits for the call. Whatever is said for that starts the silence again.
      if (awaitedUntil > clock.now()) {
        wakeAt(awaitedUntil);
        return;
      }
      deps.silent({ callerAt, wordless });
      countAnew();
    });
  };

  /** The silence starts again, from the end of what was said or from the caller's last sign. */
  const restart = (): void => {
    if (deps.questionWaits()) wakeAt(Math.max(spokenUntil, callerAt ?? spokenUntil) + SILENCE_MS);
    else stop();
  };

  /**
   * The silence starts again when it was counted from too early an end: a line that others follow was
   * played on, and those are over later than was taken for so. It never brings that end forward.
   */
  const countAnew = (): void => {
    if (playedOnAt === null) return;
    const over = unfinished.reduce((at, { takesMs }) => at + takesMs, playedOnAt);
    playedOnAt = null;
    if (over <= spokenUntil) return;
    spokenUntil = over;
    restart();
  };

  return Object.freeze({
    said(id: UtteranceId, words: string): void {
      const takesMs = estimatedSpeakingMs(words);
      spokenUntil = Math.max(spokenUntil, clock.now()) + takesMs;
      lastLine = id;
      unfinished = [...unfinished, { id, takesMs }].slice(-LINES_KEPT);
      restart();
    },
    finished(id: UtteranceId): void {
      if (id === lastLine) {
        unfinished = [];
        playedOnAt = null;
        spokenUntil = clock.now();
        restart();
        return;
      }
      // Each end is taken once: one of a line that is not kept, or no longer, says nothing.
      const at = unfinished.findIndex((line) => line.id === id);
      if (at === -1) return;
      unfinished = unfinished.slice(at + 1);
      playedOnAt = clock.now();
      if (timer === null) countAnew();
    },
    caller(sign: CallerSign): void {
      callerAt = clock.now();
      wordless = sign === 'sound' || sign === 'interruption';
      if (sign !== 'sound') {
        spokenUntil = Math.min(spokenUntil, callerAt);
        playedOnAt = null;
      }
      restart();
    },
    stop,
  });
}
