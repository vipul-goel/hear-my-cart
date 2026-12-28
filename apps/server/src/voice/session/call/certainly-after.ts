/*
 * Whether the caller certainly began an utterance after a moment of the call.
 *
 * The platform sends the words of an utterance once it is over, and gives no time at which it began.
 * What there is besides is the first sign that the caller was speaking, which mostly comes well
 * before the words, but at times only together with them. So this is judged from times alone, and
 * every doubt is answered no: the words may have begun before the moment, and must not be used as if
 * they had been said after it.
 *
 * One function, with everything it judges by handed to it: it reads no clock and keeps nothing. The
 * moment is the caller's of the function to name.
 */

/**
 * The first sign of an utterance shows when the caller began only if it came at least this long
 * before the words, in milliseconds. One that came later came together with the words, and says
 * nothing about when they began.
 *
 * Provisional, as the two limits below are: the three values rest on 11 utterances of three live
 * calls. In 8 of them the first sign came 0.5 to 1.8 seconds before the words, in 3 of them 0 to 3
 * milliseconds before.
 */
export const KNOWN_START_LEAD_MS = 50;

/**
 * When it is not known how an utterance began, its words count as begun after the moment only if
 * they came at least this long after it, in milliseconds, and `UNKNOWN_START_PER_WORD_MS` longer for
 * each word. Provisional, and resting on the same 11 utterances of three live calls.
 */
export const UNKNOWN_START_BASE_MS = 2_000;

/** What each word adds to `UNKNOWN_START_BASE_MS`, in milliseconds. Provisional in the same way. */
export const UNKNOWN_START_PER_WORD_MS = 600;

/** An utterance that is over, and the moment asked about. Every time is in milliseconds, of one clock. */
export interface UtteranceAndMoment {
  /** The moment that the utterance must have begun after. */
  readonly moment: number;
  /**
   * How long after the moment a first sign must come at the earliest: the platform reports speech a
   * little after it began, so a sign just after the moment may be of speech from before it.
   */
  readonly guardMs: number;
  /** Whether another final prompt came in after the moment and before this one, used or dropped. */
  readonly finalSince: boolean;
  /** When the first sign of the utterance came in, or null when none did before its words. */
  readonly firstSignAt: number | null;
  /** When the words came in, with the final prompt. */
  readonly wordsAt: number;
  /** The words as they were transcribed. Only their number is used. */
  readonly words: string;
}

/**
 * What counts as a word of its own: a digit; a mark between two digits, which may be spoken, as the
 * point of 2.5 is; a sign that is read out, such as a currency or a percent sign; a capital with
 * another right after it, since such letters may be spelt out; and any other run of letters.
 */
const SPOKEN_WORD =
  /\p{N}|(?<=\p{N})[^\s\p{L}\p{N}](?=\p{N})|[\p{S}&@#%*/]|\p{Lu}(?=\p{Lu})|\p{L}[\p{L}\p{M}'’]*/gu;

/**
 * How many words a transcript has when it is spoken, each digit counted as one ("482156" is six).
 * Where that is in doubt it counts more, never fewer.
 */
export function countSpokenWords(transcript: string): number {
  return transcript.match(SPOKEN_WORD)?.length ?? 0;
}

/**
 * Did this utterance certainly begin after this moment? The first of these that applies decides:
 * 1. Another final prompt came in after the moment already: yes, this one began after that.
 * 2. A sign of the utterance came before the moment, or with it: no.
 * 3. The first sign came at least `KNOWN_START_LEAD_MS` before the words, so it shows the start: yes
 *    if it came `guardMs` after the moment or later, otherwise no.
 * 4. The start is not known: yes only if the words came so long after the moment that even slow
 *    speech of so many words, handed over late, fits in between. Otherwise no.
 */
export function certainlyBeganAfter(utterance: UtteranceAndMoment): boolean {
  const { moment, guardMs, finalSince, firstSignAt, wordsAt, words } = utterance;
  if (finalSince) return true;
  if (firstSignAt !== null) {
    if (firstSignAt <= moment) return false;
    if (wordsAt - firstSignAt >= KNOWN_START_LEAD_MS) return firstSignAt >= moment + guardMs;
  }
  const spokenWithinMs =
    UNKNOWN_START_BASE_MS + UNKNOWN_START_PER_WORD_MS * countSpokenWords(words);
  return wordsAt - moment >= spokenWithinMs;
}
