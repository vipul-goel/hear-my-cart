import { NO_WORDS, YES_WORDS, isHesitation, phraseOf, phrases, readTranscript } from './heard.js';
import type { ReadGoOnReply } from './types.js';

/*
 * The answer to "Shall I go on?", which the call asks after a part of a list. It only asks for more
 * of that list or for no more of it, so it is no answer to anything else: a yes to a request that
 * waits is read from a list of its own (`yes-no.ts`), and none of these words is read for that.
 */

const POLITE = ['', 'thanks', 'thank you'] as const;

const GO_ON: ReadonlySet<string> = new Set([
  ...phrases(YES_WORDS, POLITE),
  ...phrases(['', ...YES_WORDS], ['go ahead', 'go on', 'continue', 'more', 'next']),
]);

const ENOUGH: ReadonlySet<string> = new Set([
  ...phrases(NO_WORDS, POLITE),
  ...phrases(['', ...NO_WORDS], ['stop', "that's enough", 'that is enough']),
  'no more',
]);

/** True when the phrase is on the list, said once or exactly twice: "yes, yes". */
function isOn(list: ReadonlySet<string>, phrase: string): boolean {
  if (list.has(phrase)) return true;
  const half = phrase.slice(0, (phrase.length - 1) / 2);
  return phrase === `${half} ${half}` && list.has(half);
}

/**
 * `more` for a clear yes, `enough` for a clear no, and null for everything else: a sentence that says
 * anything more, a question, a yes that trails off and a transcript that cannot be read.
 */
export const goOnReply: ReadGoOnReply = (transcript) => {
  const heard = readTranscript(transcript);
  if (heard === null || heard.question) return null;
  const phrase = phraseOf(heard.words);
  if (isOn(ENOUGH, phrase)) return 'enough';
  const trailsOff = heard.unfinished || isHesitation(heard.words.at(-1) ?? '');
  return !trailsOff && isOn(GO_ON, phrase) ? 'more' : null;
};
