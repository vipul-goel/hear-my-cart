import { phraseOf, phrases, readTranscript } from './heard.js';

/*
 * The sentences by which the caller says how much of the bill the call reads aloud, asks what they
 * were not told yet, and has it fall silent (docs/FEATURES.md, F03). Each is a whole sentence of a
 * closed list. None names an item, so "only the rice" and "stop reading the rice" are on none of them.
 * "Read the whole bill" and "what is the total" ask for an answer now, and set nothing. "Read every
 * item" can be either, and which one it is depends on what is read already (`readsItemsAlone`).
 */

/** What a phrase is looked up in. */
export type Phrases = Pick<ReadonlySet<string>, 'has'>;

/** What may stand before the words: who is asked, or that it is for now. */
const LEADS = [
  ...['', 'okay', 'now', 'from now on', 'can you', 'could you', 'will you', 'would you'],
  ...['you can', 'i want you to', "i'd like you to"],
].map((lead) => (lead === '' ? '' : `${lead} `));
/** What may stand after them. */
const ENDS = ['', 'now', 'again', 'from now on', 'thanks', 'thank you'].map((end) =>
  end === '' ? '' : ` ${end}`,
);

/** These sentences, each with at most one such beginning and one such end. */
function said(...acts: readonly string[]): Phrases {
  const known = new Set(acts);
  const between = (phrase: string, lead: string, end: string): string =>
    phrase.startsWith(lead) && phrase.endsWith(end)
      ? phrase.slice(lead.length, phrase.length - end.length)
      : '';
  return {
    has: (phrase) =>
      LEADS.some((lead) => ENDS.some((end) => known.has(between(phrase, lead, end)))),
  };
}

const EACH = ['every item', 'every single item', 'each item', 'the items'] as const;
/** These could mean the items on the bill now, so they set it only with "as they are scanned". */
const ALL = ['all items', 'all the items', 'all of the items', 'everything', 'them all'] as const;
const AS_SCANNED = [
  ...['as they are scanned', 'as it is scanned', "as it's scanned", 'as you scan them'],
  ...['when they are scanned', 'when it is scanned', 'as they come', 'as they go through'],
] as const;
const GOING_ON = [
  ...['start reading', 'keep reading', 'go on reading', 'continue reading'],
  ...['carry on reading', 'resume reading', 'go back to reading'],
] as const;

const READ = ['read', 'read me', 'read out'] as const;
/** These speak of no item still to come. */
const ITEMS_ALONE = ['every item', 'each item', ...phrases(READ, EACH)];

export const READ_ITEMS_PHRASES = said(
  ...ITEMS_ALONE,
  ...GOING_ON.filter((words) => words !== 'go back to reading'),
  ...phrases(GOING_ON, EACH),
  ...phrases([...READ, ...GOING_ON], [...EACH, ...ALL], AS_SCANNED),
);

const READ_ITEMS_ALONE_PHRASES = said(...ITEMS_ALONE);

/**
 * Whether the words, one of the sentences that have every item read, could as well ask for the items on
 * the bill now: "read every item", and not "from now on, read every item", "read every item as it is
 * scanned" or "keep reading". A caller who has every item read already can only mean the bill.
 */
export function readsItemsAlone(transcript: string): boolean {
  const heard = readTranscript(transcript);
  if (heard === null) return false;
  const phrase = phraseOf(heard.words);
  return !phrase.includes('from now on') && READ_ITEMS_ALONE_PHRASES.has(phrase);
}

const TOTAL = ['total', 'the total', 'totals', 'the totals'] as const;
const ONLY = ['only', 'just'] as const;

export const READ_TOTALS_PHRASES = said(
  ...phrases(ONLY, TOTAL),
  ...phrases(TOTAL, ['only']),
  ...phrases(ONLY, ['read', 'read me', 'read out'], TOTAL),
  ...phrases(['read', 'read me', 'read out'], ONLY, TOTAL),
  // "Just tell me the total" asks for it now. Of several totals it can only mean those to come.
  ...phrases(ONLY, ['tell me', 'give me', 'say'], ['totals', 'the totals']),
  ...phrases(['tell me', 'give me', 'say'], ONLY, ['totals', 'the totals']),
  ...phrases(['i only', 'i just'], ['want', 'need'], ['', 'to hear'], TOTAL),
);

/** All that is read, and not one thing of it. */
const ALL_READ = [
  ...['the items', 'items', 'all the items', 'them', 'it', 'anything'],
  ...['the bill', 'my bill', 'the whole bill'],
] as const;
const NO_MORE = ['', 'any more', 'anymore', 'aloud', 'out'] as const;

export const READ_NOTHING_PHRASES = said(
  ...phrases(
    ['stop reading', 'stop reading out', "don't read", 'do not read', 'no need to read'],
    ALL_READ,
    NO_MORE,
  ),
  // "Don't read every item" may leave the totals wanted, so only "stop" has these.
  ...phrases(['stop reading'], ['every item', 'each item', 'everything'], NO_MORE),
  ...['stop reading', 'stop reading aloud', 'stop reading to me', 'no more reading'],
  ...['read nothing', 'read me nothing', "don't read any more", "don't read anymore"],
  ...['be quiet', 'stay quiet', 'keep quiet', 'quiet', 'be silent', 'stay silent', 'silence'],
  ...['stop talking', 'stop speaking', "don't talk", "don't speak", 'hush', 'shut up'],
);

/** It asks what is left to tell, and is answered from what the caller was told. */
export const WHAT_IS_LEFT_PHRASES: Phrases = new Set(
  phrases(
    ['', 'okay', 'so', 'sorry'],
    [
      ...['what did i miss', 'what have i missed', 'tell me what i missed', 'what i missed'],
      ...phrases(['did i miss', 'have i missed'], ['anything', 'something', 'any items']),
      ...phrases(["what haven't"], ['i heard', 'you told me', 'you read']),
      ...phrases(['what have'], ['i not heard', 'you not told me', 'you not read']),
      ...phrases(['is there anything i'], ['missed', "haven't heard", 'have not heard']),
    ],
    ['', 'yet', 'so far', 'just now', 'now'],
  ),
);

/** "Stop" alone, said to what is being said. */
const STOP: ReadonlySet<string> = new Set(
  phrases(['', 'okay'], ['stop', 'stop it', 'stop that', 'stop there', 'stop now', 'enough'])
    .concat(phrases(['', 'okay'], ["that's enough", 'that is enough'], ['', 'now', 'thanks']))
    .flatMap((words) => [words, `${words} ${words}`]),
);

/**
 * Whether the caller said "stop" and nothing else: it ends the line that is being said, asks nothing
 * and sets nothing. It is no command (`callCommand`), since while a question waits it is a no to that
 * question (`yesNo`, `goOnReply`). A question is none. One that trails off is: whoever says it is
 * done listening.
 */
export function saysStop(transcript: string): boolean {
  const heard = readTranscript(transcript);
  return heard !== null && !heard.question && STOP.has(phraseOf(heard.words));
}
