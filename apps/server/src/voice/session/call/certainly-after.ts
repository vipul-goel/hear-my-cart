import type { SpeechStart } from '../types.js';

/*
 * Whether the caller certainly began an utterance after a moment of the call.
 *
 * The platform sends the words of an utterance once it is over, and gives no time at which it began.
 * What there is besides is the first sign that the caller was speaking, which can come well before the
 * words, but for a short answer mostly comes only together with them. So this is judged from times
 * alone, and every doubt is answered no: the words may have begun before the moment, and must not be
 * used as if they had been said after it.
 *
 * There are two rules, for two uses of the words:
 * - `startOfSpeech` is for the first words after the call flow has said that speech starts afresh. That
 *   the words themselves come late after the moment is never enough there, however late it is: a report
 *   that the caller began to speak must have come as well, or the words of another utterance.
 * - `startOfYes` is for a clear yes to a question. There the words must have come so late after the
 *   moment that those of a yes begun before it would have arrived by then. No report of a start is
 *   asked for, since for a short answer the platform mostly gives none in time, and nothing that was
 *   reported makes up for words that came sooner.
 *
 * "Certainly" holds as far as the platform keeps to the times that the rules rely on. The platform
 * promises none of them. They are named at the constants below, with what they rest on.
 *
 * Both have everything they judge by handed to them: they read no clock and keep nothing. The moment
 * is the caller's of the function to name. Each says besides why it is not certain: the speech began
 * too early, or its beginning is not known.
 */

/**
 * The shortest window after the moment, in milliseconds. The platform reports speech a little after
 * it began, so what comes inside the window may be of speech from before the moment. A longer window
 * can be handed to `startOfSpeech`, and a shorter one is not used. By how much the platform is late has
 * not been measured, so this value is provisional.
 */
export const WINDOW_AT_LEAST_MS = 300;

/**
 * The first sign of an utterance shows when the caller began only if it came at least this long
 * before the words, in milliseconds. One that came later came together with the words, and says
 * nothing about when they began. Only `startOfSpeech` asks for it.
 *
 * Provisional. Live calls have shown the first sign either 0.3 seconds or more before the words, or 0
 * to 3 milliseconds before them.
 */
export const KNOWN_START_LEAD_MS = 50;

/**
 * How long the platform takes to hand words over, in milliseconds, as far as these rules take it. It
 * is used for three things, and each relies on something of its own:
 *
 * - With `SPEECH_PER_WORD_MS` it is the longest time from the beginning of an utterance to its words.
 *   Both rules rely on that, and a yes counts by it alone (below).
 * - An utterance whose words came this long after the moment, or later, ended after the moment, so
 *   the next one began after it. This relies on words coming within this time of the end of their
 *   utterance, and on final prompts coming in the order in which the utterances were spoken. Only
 *   `startOfSpeech` goes by it: a yes always needs its own time.
 * - The caller can begin an utterance before the words of the one before it are handed over. That
 *   final prompt then ends the older utterance together with the first sign of the new one, and what
 *   comes next is a second report of the same start, or a late report of the older one: each looks
 *   like a start of its own. A report that came this long after the final prompt, or later, is taken
 *   as the first one of an utterance that began after it. This relies on a start being reported
 *   within this time. It is a second safeguard, beside the time from the beginning to the words. When
 *   no sign of a yes came before its words, those words must have come this long after the other final
 *   prompt.
 *
 * The one assumption on which a yes counts: from the beginning of an utterance to its words the
 * platform needs no longer than this time and `SPEECH_PER_WORD_MS` for each of its words. The words of
 * a yes begun before the moment have then arrived sooner than `startOfYes` asks for. If the platform is
 * once slower than that, a yes that was begun before the moment can count. The moment is taken as
 * given here. Where it comes from the platform's report that the question was played, it is only as
 * good as that report, which is taken to come no sooner than the sound is over.
 *
 * Provisional, and assumed: the platform promises no limit for any of these times. Measured were ten
 * answers on live calls, each with a key pressed just before it, from the key to the words, so with the
 * speaker's own pause in it. The short ones took at most 2.26 seconds, a "yes" alone at most 2.02, and
 * the long ones at most 2.91, for four words. This is half a second more than the longest "yes" alone.
 * How late the platform reports a start has not been measured by itself.
 */
export const WORDS_HANDED_OVER_MS = 2_520;

/**
 * What each word adds to the time from the beginning of an utterance to its words, in milliseconds,
 * as far as these rules take it. As speech alone it is 100 words a minute, which is slow.
 *
 * It is asked for whatever was reported, since a reported start need not be the start of the words that
 * follow it. The platform can report nothing for an utterance begun before the moment, and then a
 * second sound of the caller before the words of the first one come; or it can report the start of that
 * utterance late. So neither rule takes words for new by a report unless they also came so late that
 * those of an utterance begun before the moment would have arrived by then.
 *
 * That relies on one thing: from the beginning of an utterance to its words the platform takes no
 * longer than `WORDS_HANDED_OVER_MS` and this for each word that it transcribed, counted as
 * `countSpokenWords` counts them. Slow speech, a pause inside the sentence, and sounds that the
 * transcriber leaves out are all part of that time. It can fail: a "yes, uh" that is written "Yes."
 * has the time of one word, however long the "uh" was. Words that take longer than this can be taken
 * as begun after a moment that they were begun before: a yes when no sign of it came too early, and
 * the first words after speech starts afresh when their start is reported late.
 *
 * Provisional, and assumed. For a "yes" alone 3.12 seconds are allowed here and live calls have shown
 * up to 2.02; for four words, 4.92 and up to 2.91. The platform gives no upper limit for this time.
 */
export const SPEECH_PER_WORD_MS = 600;

/** The first sign that the caller was speaking, of all that came for one utterance. */
export interface FirstSign {
  /** When it came in. */
  readonly at: number;
  /**
   * Whether it was the platform's report that the caller began to speak. No other sign shows a
   * start: any other unfinished prompt, an interruption, and an event that says anything else can
   * each come well after the caller began. Only `startOfSpeech` asks for it.
   */
  readonly reportsStart: boolean;
}

/** An utterance that is over. Every time is in milliseconds, of one clock. */
export interface EndedUtterance {
  /**
   * When the last final prompt with a word in it came in before this one, used or dropped, or null
   * when none has. One without a word is not the end of an utterance, and proves nothing.
   */
  readonly earlierFinalAt: number | null;
  /** The first sign of the utterance, or null when none came before its words. */
  readonly firstSign: FirstSign | null;
  /** When the words came in, with the final prompt. */
  readonly wordsAt: number;
  /** The words as they were transcribed. Only their number is used. */
  readonly words: string;
}

/** An utterance that is over, and what `startOfSpeech` holds it against. */
export interface UtteranceAndMoment extends EndedUtterance {
  /** The moment that the utterance must have begun after. */
  readonly moment: number;
  /** The window after the moment that is asked for. The longer of it and `WINDOW_AT_LEAST_MS` is used. */
  readonly guardMs: number;
}

/**
 * What is counted: a digit; a mark between two digits, which may be spoken, as the point of 2.5 is; a
 * sign that is read out, such as a currency or a percent sign; a capital with another right after it,
 * since such letters may be spelt out; and any other run of letters.
 */
const SPOKEN_PART =
  /\p{N}|(?<=\p{N})[^\s\p{L}\p{N}](?=\p{N})|[\p{S}&@#%*/]|\p{Lu}(?=\p{Lu})|\p{L}[\p{L}\p{M}'’]*/gu;
const DIGIT = /\p{N}/gu;

/**
 * How many words a transcript has when it is spoken, as far as its text shows that. A digit counts as
 * two words and every other part as one, since a number said in a usual way takes at most two words
 * for each of its digits, the "and" in it counted: "121" is "one hundred and twenty one". So "482156"
 * is twelve.
 *
 * It is no upper limit for every text. A run of letters is one word here, unless its letters are
 * capitals. Letters that are spelt out and written small ("upi") or mixed ("PhD"), and short forms
 * ("etc."), are spoken in more words than they count for. So are a power ("5²"), a long number said
 * with an "and" after each of its parts, and an address for mail or the web, whose dots are read out
 * and not counted. The time from the beginning of such an utterance to its words can then be longer
 * than the rules take it to be.
 */
export function countSpokenWords(transcript: string): number {
  const parts = transcript.match(SPOKEN_PART)?.length ?? 0;
  const digits = transcript.match(DIGIT)?.length ?? 0;
  return parts + digits;
}

/**
 * When did this utterance begin, held against this moment? This is the rule for the first words after
 * the call flow has said that speech starts afresh, and not the one for a yes. The window is `guardMs`
 * or `WINDOW_AT_LEAST_MS`, whichever is longer. The first of these that applies decides:
 * 1. Another final prompt came in at least `WORDS_HANDED_OVER_MS` after the moment, or the window
 *    after it if that is longer: `after`. That utterance ended after the moment, and this one began
 *    once that one was over. After a final prompt that came in sooner, both can still be from before
 *    the moment, and the other parts decide.
 * 2. The first sign of the utterance came before the moment, with it, or inside the window, whatever
 *    sign it was: `early`, however late the words come.
 * 3. The first sign was the platform's report that the caller began to speak, and all of this holds:
 *    `after`.
 *    - It came at least `KNOWN_START_LEAD_MS` before the words.
 *    - There was no other final prompt before it, or that one came at least `WORDS_HANDED_OVER_MS`
 *      earlier, before the moment or after it.
 *    - The words came at least `WORDS_HANDED_OVER_MS`, and `SPEECH_PER_WORD_MS` for each of them as
 *      `countSpokenWords` counts them, after the moment.
 * 4. Anything else: `unknown`, however late the words come. There was no sign, or the first one came
 *    together with the words, soon after another final prompt, or was of another kind, or the words
 *    came too soon. A report of a start that follows another sign does not make the start known.
 */
export function startOfSpeech(utterance: UtteranceAndMoment): SpeechStart {
  const { moment, guardMs, earlierFinalAt, firstSign, wordsAt, words } = utterance;
  const windowMs = Math.max(guardMs, WINDOW_AT_LEAST_MS);
  const endedAfterFrom = moment + Math.max(windowMs, WORDS_HANDED_OVER_MS);
  if (earlierFinalAt !== null && earlierFinalAt >= endedAfterFrom) return 'after';
  if (firstSign === null) return 'unknown';
  if (!(firstSign.at >= moment + windowMs)) return 'early';
  const olderWordsWithinMs = WORDS_HANDED_OVER_MS + SPEECH_PER_WORD_MS * countSpokenWords(words);
  const startIsKnown =
    firstSign.reportsStart &&
    wordsAt - firstSign.at >= KNOWN_START_LEAD_MS &&
    (earlierFinalAt === null || firstSign.at - earlierFinalAt >= WORDS_HANDED_OVER_MS) &&
    wordsAt - moment >= olderWordsWithinMs;
  return startIsKnown ? 'after' : 'unknown';
}

/** Did this utterance certainly begin after this moment, by that rule? Every doubt is answered no. */
export function certainlyBeganAfter(utterance: UtteranceAndMoment): boolean {
  return startOfSpeech(utterance) === 'after';
}

/**
 * When did this yes begin, held against this moment? The moment is taken as it is: whatever has to
 * have passed before it, such as a guard window, is in it already. The first of these that applies
 * decides:
 * 1. The first sign of the utterance came before the moment, with it, or less than
 *    `WINDOW_AT_LEAST_MS` after it, whatever sign it was: `early`, however late the words come.
 * 2. The words came sooner after the moment than `WORDS_HANDED_OVER_MS`, and `SPEECH_PER_WORD_MS` for
 *    each of them as `countSpokenWords` counts them: `unknown`. They can be those of a yes that was
 *    begun before the moment, whatever was reported since.
 * 3. Another final prompt came in less than `WORDS_HANDED_OVER_MS` before the first sign, or before
 *    the words when no sign came: `unknown`. An earlier sign of this utterance can have gone with it.
 * 4. Anything else: `after`. No reported start is asked for: a first sign that came together with the
 *    words, one of another kind, or none at all is no reason against it.
 *
 * Nothing makes up for words that came too soon: no report of a start, however late after the moment
 * it came, and no other final prompt either, which `startOfSpeech` takes as proof.
 */
export function startOfYes(utterance: EndedUtterance, moment: number): SpeechStart {
  const { earlierFinalAt, firstSign, wordsAt, words } = utterance;
  if (firstSign !== null && !(firstSign.at >= moment + WINDOW_AT_LEAST_MS)) return 'early';
  const olderWordsWithinMs = WORDS_HANDED_OVER_MS + SPEECH_PER_WORD_MS * countSpokenWords(words);
  const wordsAreNew =
    wordsAt - moment >= olderWordsWithinMs &&
    (earlierFinalAt === null ||
      (firstSign?.at ?? wordsAt) - earlierFinalAt >= WORDS_HANDED_OVER_MS);
  return wordsAreNew ? 'after' : 'unknown';
}
