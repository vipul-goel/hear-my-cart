import type { SpeechStart } from '../types.js';

/*
 * Whether the caller certainly began an utterance after a moment of the call.
 *
 * The platform sends the words of an utterance once it is over, and gives no time at which it began.
 * What there is besides is the first sign that the caller was speaking, which mostly comes well
 * before the words, but at times only together with them. So this is judged from times alone, and
 * every doubt is answered no: the words may have begun before the moment, and must not be used as if
 * they had been said after it.
 *
 * One rule, with everything it judges by handed to it: it reads no clock and keeps nothing. The
 * moment is the caller's of the function to name. `startOfSpeech` says besides why it is not certain:
 * the speech began too early, or its beginning is not known.
 */

/**
 * The shortest window after the moment, in milliseconds. The platform reports speech a little after
 * it began, so what comes inside the window may be of speech from before the moment. A longer window
 * can be handed in, and a shorter one is not used. By how much the platform is late is not known, so
 * this value is provisional.
 */
export const WINDOW_AT_LEAST_MS = 300;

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

/** The first sign that the caller was speaking, of all that came for one utterance. */
export interface FirstSign {
  /** When it came in. */
  readonly at: number;
  /**
   * Whether it was the platform's report that the caller began to speak. No other sign shows a
   * start: a partial prompt, an interruption, and a report that says anything else can each come
   * well after the caller began.
   */
  readonly reportsStart: boolean;
}

/** An utterance that is over, and the moment asked about. Every time is in milliseconds, of one clock. */
export interface UtteranceAndMoment {
  /** The moment that the utterance must have begun after. */
  readonly moment: number;
  /** The window after the moment that is asked for. The longer of it and `WINDOW_AT_LEAST_MS` is used. */
  readonly guardMs: number;
  /**
   * When the last final prompt before this one came in, used or dropped, or null when none has. One
   * that came in before the moment decides nothing.
   */
  readonly earlierFinalAt: number | null;
  /** The first sign of the utterance, or null when none came before its words. */
  readonly firstSign: FirstSign | null;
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
 * When did this utterance begin, held against this moment? The window is `guardMs` or
 * `WINDOW_AT_LEAST_MS`, whichever is longer. The first of these that applies decides:
 * 1. Another final prompt came in since the moment, at least the window after it: `after`. This one
 *    began once the words of that one were over, and the platform is taken to hand words over within
 *    the window. After a final prompt that came in sooner, this one can still be from before the
 *    moment, and the other parts decide.
 * 2. The first sign of the utterance came before the moment, with it, or inside the window, whatever
 *    sign it was: `early`, however late the words come.
 * 3. The first sign was the platform's report that the caller began to speak, and it came at least
 *    `KNOWN_START_LEAD_MS` before the words: `after`.
 * 4. The start is not known, since there was no sign, or the first one came together with the words
 *    or was of another kind: `after` only if the words came so long after the moment that even slow
 *    speech of so many words, handed over late, fits in between. Otherwise `unknown`. A report of a
 *    start that follows another sign does not make the start known.
 */
export function startOfSpeech(utterance: UtteranceAndMoment): SpeechStart {
  const { moment, guardMs, earlierFinalAt, firstSign, wordsAt, words } = utterance;
  const windowEndsAt = moment + Math.max(guardMs, WINDOW_AT_LEAST_MS);
  if (earlierFinalAt !== null && earlierFinalAt >= windowEndsAt) return 'after';
  if (firstSign !== null) {
    if (!(firstSign.at >= windowEndsAt)) return 'early';
    if (firstSign.reportsStart && wordsAt - firstSign.at >= KNOWN_START_LEAD_MS) return 'after';
  }
  const spokenWithinMs =
    UNKNOWN_START_BASE_MS + UNKNOWN_START_PER_WORD_MS * countSpokenWords(words);
  return wordsAt - moment >= spokenWithinMs ? 'after' : 'unknown';
}

/** Did this utterance certainly begin after this moment? Every doubt is answered no. */
export function certainlyBeganAfter(utterance: UtteranceAndMoment): boolean {
  return startOfSpeech(utterance) === 'after';
}
