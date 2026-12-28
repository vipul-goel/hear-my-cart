import type { Clock } from '@hear-my-cart/domain/kernel';

import { certainlyBeganAfter } from './certainly-after.js';

/*
 * Whether a caller utterance may have begun before the call flow said that speech starts afresh
 * (`InputModes.speechStartsAfresh`), as it does when the call reaches its basket. Such an utterance
 * may have been meant for the part of the call before: the flow is handed it marked
 * (`SpeechTurn.begunBefore`), and decides what becomes of it.
 *
 * The platform gives no time at which an utterance began. So the signs that the caller is speaking
 * are kept here, and certainly-after.ts judges from them. A sign is a partial prompt, an
 * interruption by the caller's voice, or the platform's event about the caller's speech, whatever it
 * says. Each belongs to the utterance that the next final prompt ends. Speech interpretation being
 * paused changes none of it. A key is no sign.
 *
 * What is kept is two times and one fact, in memory alone and never logged: when the first sign
 * since the last final prompt came, when the flow last said that speech starts afresh, and whether a
 * final prompt has come since. Never a word: those of a final prompt are looked at as it comes, for
 * their number, and let go.
 *
 * The answer errs to one side. An utterance is marked unless it certainly began after that point,
 * so one that did begin after it can be marked too, and the caller is then asked for it once more.
 * That happens at most once for each time the flow says that speech starts afresh, since whatever
 * follows the first final prompt after it began later.
 */

/** The signs of one call's open utterance, and the point the flow marked. */
export interface OpenSpeech {
  /** A sign that the caller is speaking came in now. */
  sign(): void;
  /** The flow says that speech starts afresh now. */
  startsAfresh(): void;
  /**
   * A final prompt with these words came in now, so the utterance is over, used or dropped. True
   * unless it certainly began after the flow last said that speech starts afresh; false on a call
   * whose flow has not said so. The next utterance starts from nothing.
   */
  ended(words: string): boolean;
}

export interface OpenSpeechParts {
  readonly clock: Clock;
  /** How long after that point a first sign must come to be of speech that began after it. */
  readonly guardMs: number;
}

export function createOpenSpeech({ clock, guardMs }: OpenSpeechParts): OpenSpeech {
  /** When the first sign since the last final prompt came in. */
  let firstSignAt: number | null = null;
  /** When the flow last said that speech starts afresh. */
  let moment: number | null = null;
  /** Whether a final prompt has come in since then. */
  let finalSince = false;

  return Object.freeze({
    sign(): void {
      firstSignAt ??= clock.now();
    },
    startsAfresh(): void {
      moment = clock.now();
      finalSince = false;
    },
    ended(words: string): boolean {
      const after =
        moment === null ||
        certainlyBeganAfter({
          moment,
          guardMs,
          finalSince,
          firstSignAt,
          wordsAt: clock.now(),
          words,
        });
      firstSignAt = null;
      finalSince = true;
      return !after;
    },
  });
}
