import type { Scheduler, TimerHandle } from '@hear-my-cart/domain/kernel';

/*
 * A sound of the caller that ended a question, and no words after it (docs/FEATURES.md, F04). The
 * caller's voice ends a question that is still being worked out, since what comes next may replace
 * it. When it was a cough, or words that nobody could make out, no transcript follows. The question
 * is gone by then, so without a word from the call both would wait for each other.
 *
 * So the caller is asked to say it again, once, when no words have come for `WORDS_AWAITED_MS`. That
 * time starts again at every further sign of the caller. It cannot be told apart whether a caller
 * who gives no sign is still speaking.
 */

/** How long words are still expected after a sound of the caller has ended a question. */
export const WORDS_AWAITED_MS = 5_000;

export interface WordlessSound {
  /** The caller's voice has just ended a question that was being worked out. */
  questionEnded(): void;
  /** The caller gave another sign of speaking, without words so far. */
  sign(): void;
  /** Words came, or a key, or the question no longer matters: nothing is awaited. */
  stop(): void;
  /** True while words are still expected after the sound. */
  waiting(): boolean;
}

/** `noWords` runs when nothing has come of the sound: at most once for each question ended. */
export function createWordlessSound(scheduler: Scheduler, noWords: () => void): WordlessSound {
  let timer: TimerHandle | null = null;

  const stop = (): void => {
    timer?.cancel();
    timer = null;
  };

  const wait = (): void => {
    stop();
    timer = scheduler.schedule(WORDS_AWAITED_MS, () => {
      timer = null;
      noWords();
    });
  };

  return Object.freeze({
    questionEnded: wait,
    sign(): void {
      if (timer !== null) wait();
    },
    stop,
    waiting: () => timer !== null,
  });
}
