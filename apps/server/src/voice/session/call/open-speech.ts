import type { Clock } from '@hear-my-cart/domain/kernel';

import type { SpeechStart } from '../types.js';
import {
  certainlyBeganAfter,
  countSpokenWords,
  startOfSpeech,
  type FirstSign,
} from './certainly-after.js';

/*
 * When the caller began each utterance, as far as the call can know it, for the two moments of a
 * call that ask for it:
 *
 * - the point at which the call flow said that speech starts afresh
 *   (`InputModes.speechStartsAfresh`), as it does when the call reaches its basket. An utterance that
 *   may have begun before it may have been meant for the part of the call before: the flow is handed
 *   it marked (`SpeechTurn.begunBefore`), and decides what becomes of it;
 * - the moment at which a confirmation armed. A spoken yes that may have begun before it does not
 *   count (`SpokenReply.began`). The consent gate names that moment, when it is offered the yes.
 *
 * The platform gives no time at which an utterance began. So the signs that the caller is speaking
 * are kept here, once for the whole call, and certainly-after.ts judges both moments from them. A
 * sign is a prompt that is not final, an interruption by the caller's voice, or the platform's event
 * about the caller's speech, whatever it says. A final prompt is no sign, and neither is a key. Two
 * signs report that the caller began to speak: that event with the value `on`, and an unfinished
 * prompt with the turn state `start`. Only such a report can show when an utterance began, and only
 * as its first sign, whichever of the two it is. Speech interpretation being paused changes none of
 * it.
 *
 * Each sign is kept for the utterance that the next final prompt with a word in it ends, and that
 * prompt lets them all go. It can come late, when the caller has begun the next utterance already, and
 * then it takes the first sign of that one with it. So a report of a start that comes soon after such
 * a prompt shows nothing. And the first sign kept can be of a second sound, when the platform reported
 * nothing of the utterance whose words come next. So a report of a start shows nothing either when the
 * words came so soon after the moment that they can be from before it. The times for both are in
 * certainly-after.ts, with what they rely on.
 *
 * A final prompt without a single word is not the end of an utterance: the words of one that is open
 * can still be on their way. It proves nothing of the words after it, and it lets no sign go. So a
 * sound that brought no words leaves its sign to the next words. When that sign came too early, they
 * do not count as new.
 *
 * What is kept is three times and one fact, in memory alone and never logged: when the first sign
 * since the last final prompt with words came, and whether it was a report that the caller began to
 * speak; when the flow last said that speech starts afresh; and when the last final prompt with words
 * came. Never a word: those of a final prompt are looked at for their number, while that prompt is
 * being handled, and let go with what `ended` gave for it.
 *
 * The answer errs to one side, as long as the platform keeps to the times that certainly-after.ts
 * relies on. Speech counts as begun before the moment unless it certainly began after it, so words
 * that did begin after it can be taken for earlier ones, and the caller is then asked for them once
 * more. At the point the flow names that can happen more than once in a row, for utterances whose
 * start is not known, and for those that come soon after that point or soon after one another. Once
 * the words of one have come so long after that point that they were certainly spoken after it, none
 * after it is marked, until the flow says again that speech starts afresh.
 */

/** An utterance that is over: what the signs of it say of when it began. */
export interface EndedSpeech {
  /**
   * True unless it certainly began after the flow last said that speech starts afresh; false on a
   * call whose flow has not said so.
   */
  readonly begunBefore: boolean;
  /**
   * When it began, against this moment, a time of the call's clock. The moment is taken as it is:
   * whatever has to have passed before it, such as a guard window, is in it already, so that only
   * the rule's own shortest window follows it.
   */
  readonly began: (moment: number) => SpeechStart;
}

/** The signs of one call's open utterance, and the point the flow marked. */
export interface OpenSpeech {
  /**
   * A sign that the caller is speaking came in now. `reportsStart`: it is one of the platform's
   * reports that the caller began to speak, and no other sign.
   */
  sign(reportsStart: boolean): void;
  /** The flow says that speech starts afresh now. */
  startsAfresh(): void;
  /**
   * A final prompt with these words came in now, so the utterance is over, used or dropped. The next
   * one starts with no sign. A final prompt without a word is judged in the same way, and changes
   * nothing for the words after it.
   */
  ended(words: string): EndedSpeech;
}

export interface OpenSpeechParts {
  readonly clock: Clock;
  /**
   * How long after the point the flow named a first sign must come to count as after it. The rule has
   * a shortest window of its own, and a longer time for an earlier final prompt, and for each of the
   * two it uses this one instead when this is longer.
   */
  readonly guardMs: number;
}

export function createOpenSpeech({ clock, guardMs }: OpenSpeechParts): OpenSpeech {
  /** The first sign since the last final prompt with a word in it. */
  let firstSign: FirstSign | null = null;
  /** When the flow last said that speech starts afresh. */
  let afreshAt: number | null = null;
  /** When the last final prompt with a word in it came in. */
  let lastFinalAt: number | null = null;

  return Object.freeze({
    sign(reportsStart: boolean): void {
      firstSign ??= { at: clock.now(), reportsStart };
    },
    startsAfresh(): void {
      afreshAt = clock.now();
    },
    ended(words: string): EndedSpeech {
      const utterance = { earlierFinalAt: lastFinalAt, firstSign, wordsAt: clock.now(), words };
      if (countSpokenWords(words) > 0) {
        firstSign = null;
        lastFinalAt = utterance.wordsAt;
      }
      const begunBefore =
        afreshAt !== null && !certainlyBeganAfter({ ...utterance, moment: afreshAt, guardMs });
      return Object.freeze({
        begunBefore,
        began: (moment: number): SpeechStart => startOfSpeech({ ...utterance, moment, guardMs: 0 }),
      });
    },
  });
}
