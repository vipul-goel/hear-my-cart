import type { Clock } from '@hear-my-cart/domain/kernel';

import { certainlyBeganAfter, type FirstSign } from './certainly-after.js';

/*
 * Whether a caller utterance may have begun before the call flow said that speech starts afresh
 * (`InputModes.speechStartsAfresh`), as it does when the call reaches its basket. Such an utterance
 * may have been meant for the part of the call before: the flow is handed it marked
 * (`SpeechTurn.begunBefore`), and decides what becomes of it.
 *
 * The platform gives no time at which an utterance began. So the signs that the caller is speaking
 * are kept here, and certainly-after.ts judges from them. A sign is a partial prompt, an
 * interruption by the caller's voice, or the platform's event about the caller's speech, whatever it
 * says. Each belongs to the utterance that the next final prompt ends. Only that event saying that
 * the caller began to speak can show when an utterance began, and only as its first sign. Speech
 * interpretation being paused changes none of it. A key is no sign.
 *
 * What is kept is three times and one fact, in memory alone and never logged: when the first sign
 * since the last final prompt came, and whether it was the report that the caller began to speak;
 * when the flow last said that speech starts afresh; and when the last final prompt since then came.
 * Never a word: those of a final prompt are looked at as it comes, for their number, and let go.
 *
 * The answer errs to one side. An utterance is marked unless it certainly began after that point,
 * so one that did begin after it can be marked too, and the caller is then asked for it once more.
 * That can happen more than once in a row, but rarely: after an utterance that ended inside the
 * window after that point, the next one can be marked too. Once one has ended at the end of the
 * window or later, none after it is, until the flow says again that speech starts afresh.
 */

/** The signs of one call's open utterance, and the point the flow marked. */
export interface OpenSpeech {
  /**
   * A sign that the caller is speaking came in now. `reportsStart`: it is the platform's report that
   * the caller began to speak, and no other sign.
   */
  sign(reportsStart: boolean): void;
  /** The flow says that speech starts afresh now. */
  startsAfresh(): void;
  /**
   * A final prompt with these words came in now, so the utterance is over, used or dropped. True
   * unless it certainly began after the flow last said that speech starts afresh; false on a call
   * whose flow has not said so. The next utterance starts with no sign.
   */
  ended(words: string): boolean;
}

export interface OpenSpeechParts {
  readonly clock: Clock;
  /**
   * How long after that point a first sign or an earlier final prompt must come to count as after it.
   * The rule has a shortest window of its own, and uses the longer of the two.
   */
  readonly guardMs: number;
}

export function createOpenSpeech({ clock, guardMs }: OpenSpeechParts): OpenSpeech {
  /** The first sign since the last final prompt. */
  let firstSign: FirstSign | null = null;
  /** When the flow last said that speech starts afresh. */
  let moment: number | null = null;
  /** When the last final prompt since then came in. */
  let earlierFinalAt: number | null = null;

  return Object.freeze({
    sign(reportsStart: boolean): void {
      firstSign ??= { at: clock.now(), reportsStart };
    },
    startsAfresh(): void {
      moment = clock.now();
      earlierFinalAt = null;
    },
    ended(words: string): boolean {
      const wordsAt = clock.now();
      const after =
        moment === null ||
        certainlyBeganAfter({ moment, guardMs, earlierFinalAt, firstSign, wordsAt, words });
      firstSign = null;
      earlierFinalAt = wordsAt;
      return !after;
    },
  });
}
