/*
 * How long it takes to say a line, estimated from its words alone. The platform does not say when a
 * line has been heard unless its playback events show it, so every silence that the call measures
 * after a line of its own starts from this estimate where nothing better is known.
 */

/**
 * Milliseconds allowed for each word when the time a line takes to say is estimated: about 133
 * words a minute, pauses at commas and full stops included. The call's voice is expected to speak
 * faster than that, so the estimate errs long.
 */
export const ESTIMATED_MS_PER_WORD = 450;

/** Milliseconds added to the estimate of every line: the time for it to reach the platform and start. */
export const ESTIMATED_START_MS = 1_000;

/** A word: a run of characters between spaces with at least one letter or digit in it. */
const WORD = /[\p{L}\p{N}]/u;

/**
 * The estimated time it takes to say a line, in milliseconds, from its text alone:
 * `ESTIMATED_MS_PER_WORD` for every word, plus `ESTIMATED_START_MS`. A text with no word takes no
 * time. A pure function: the same text always gives the same estimate.
 */
export function estimatedSpeakingMs(text: string): number {
  if (typeof text !== 'string') return 0;
  const words = text.split(/\s+/u).filter((part) => WORD.test(part)).length;
  return words === 0 ? 0 : ESTIMATED_START_MS + words * ESTIMATED_MS_PER_WORD;
}
