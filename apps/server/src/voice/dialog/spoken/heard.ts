/*
 * The one reader of transcripts for the matchers. It splits a transcript into lower-case words and
 * knows a closed set of characters: any other one leaves the transcript unread, so that nothing
 * the reader does not understand is ever dropped in silence. The plain space alone separates words:
 * a tab, a line break and every other space character is one the reader does not know.
 */

/** A longer transcript is not a short answer: it is not searched. */
const LONGEST_TRANSCRIPT = 199;

const APOSTROPHES = /[‘’ʼ`´]/gu;
const READABLE = /^[A-Za-z0-9 '.,!?;:…–—-]*$/u;
const WORD = /[a-z0-9']+/gu;
/** Marks after the last word that say more was to come: a comma, a dash, an ellipsis. */
const UNFINISHED = /[,;:…–—-]|\.\s*\./u;

/** Short forms that may be written without their apostrophe. */
const WITH_APOSTROPHE: ReadonlyMap<string, string> = new Map([
  ['dont', "don't"],
  ['im', "i'm"],
  ['its', "it's"],
  ['ive', "i've"],
  ['lets', "let's"],
  ['thats', "that's"],
  ['whats', "what's"],
]);

/** Sounds of thinking. */
const SOUNDS: ReadonlySet<string> = new Set(['um', 'umm', 'uhm', 'uh', 'uhh']);
/** They say nothing by themselves, but the last three may also open a correction. */
const HESITATIONS: ReadonlySet<string> = new Set([...SOUNDS, 'er', 'erm', 'well']);
export const PLEASE = 'please';

export const isSound = (word: string): boolean => SOUNDS.has(word);
export const isHesitation = (word: string): boolean => HESITATIONS.has(word);
export const isFiller = (word: string): boolean => word === PLEASE || isHesitation(word);

/** A transcript, read. */
export interface Heard {
  /** The transcript in lower case, with straight apostrophes and its marks. */
  readonly text: string;
  /** Every word and numeral in order, fillers included. */
  readonly words: readonly string[];
  /** What stands before each word: spaces and marks. */
  readonly gaps: readonly string[];
  /** It holds a question mark. */
  readonly question: boolean;
  /** It ends as if more was to come. */
  readonly unfinished: boolean;
}

/** Reads a transcript; null when it is no string, too long, or holds a character not known here. */
export function readTranscript(transcript: unknown): Heard | null {
  if (typeof transcript !== 'string' || transcript.length > LONGEST_TRANSCRIPT) return null;
  const plain = transcript.replace(APOSTROPHES, "'");
  if (!READABLE.test(plain)) return null;
  const text = plain.toLowerCase();
  const words: string[] = [];
  const gaps: string[] = [];
  let end = 0;
  for (const match of text.matchAll(WORD)) {
    const word = match[0];
    gaps.push(text.slice(end, match.index));
    words.push(WITH_APOSTROPHE.get(word) ?? word);
    end = match.index + word.length;
  }
  return {
    text,
    words,
    gaps,
    question: text.includes('?'),
    unfinished: UNFINISHED.test(text.slice(end)),
  };
}

/** The words without the fillers, as one phrase: what the closed lists are compared with. */
export function phraseOf(words: readonly string[]): string {
  return words.filter((word) => !isFiller(word)).join(' ');
}

/** Every phrase made of one part from each list, in order. An empty part leaves its place out. */
export function phrases(...lists: readonly (readonly string[])[]): string[] {
  return lists.reduce<string[]>(
    (starts, parts) =>
      starts.flatMap((start) => parts.map((part) => [start, part].filter(Boolean).join(' '))),
    [''],
  );
}

/** Words of a yes. "Okay", "sure" and "right" are none: people say them to show they listen. */
export const YES_WORDS: readonly string[] = ['yes', 'yeah', 'yep', 'yup'];
/** Words of a no. */
export const NO_WORDS: readonly string[] = ['no', 'nope', 'nah'];
