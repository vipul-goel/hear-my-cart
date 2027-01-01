/*
 * How long it takes to say a line, estimated from its words alone. The platform does not say when a
 * line has been heard unless its playback events show it, so the call goes by these times where nothing
 * better is known. There are two, for two kinds of question. Neither is a measurement of the call's
 * voice.
 * - `estimatedSpeakingMs` errs long. Every silence that the call measures after a line of its own starts
 *   from it. It also says whether the words at the beginning of a line that was cut off count as heard.
 * - `fastestSpeakingMs` errs short. It says whether what comes after those words can have been reached at
 *   all, so that the caller's words can be an answer to it.
 */

/**
 * Milliseconds allowed for each word when the time a line takes to say is estimated: about 133
 * words a minute, pauses at commas and full stops included. The call's voice is expected to speak
 * faster than that, so the estimate errs long. That was not measured.
 */
export const ESTIMATED_MS_PER_WORD = 450;

/** Milliseconds added to the estimate of every line: the time for it to reach the platform and start. */
export const ESTIMATED_START_MS = 1_000;

/**
 * Milliseconds that each word takes at the least: four words a second, where quick speech has about
 * three. It rests on that alone. It tells how soon a part of a line can have been reached at the
 * earliest, and never that it was heard. The same pace is the fastest that the tests of a demo's closing
 * quiet allow for.
 */
export const FASTEST_MS_PER_WORD = 250;

/** A word: a run of characters between spaces with at least one letter or digit in it. */
const WORD = /[\p{L}\p{N}]/u;

const wordsIn = (text: string): number =>
  text.split(/\s+/u).filter((part) => WORD.test(part)).length;

/**
 * The estimated time it takes to say a line, in milliseconds, from its text alone:
 * `ESTIMATED_MS_PER_WORD` for every word, plus `ESTIMATED_START_MS`. A text with no word takes no
 * time. A pure function: the same text always gives the same estimate.
 */
export function estimatedSpeakingMs(text: string): number {
  if (typeof text !== 'string') return 0;
  const words = wordsIn(text);
  return words === 0 ? 0 : ESTIMATED_START_MS + words * ESTIMATED_MS_PER_WORD;
}

/**
 * The least time it takes to say these words once they have begun, in milliseconds:
 * `FASTEST_MS_PER_WORD` for every word. What follows them in a line cannot have been reached before.
 */
export function fastestSpeakingMs(text: string): number {
  return wordsIn(text) * FASTEST_MS_PER_WORD;
}
