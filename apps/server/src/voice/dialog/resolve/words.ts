import { REDACTION_MARKER } from '../../../ai/index.js';
import type { SpokenItem } from '../../../services/facade.js';
import { itemIdOf, type ItemId } from './items.js';

/*
 * The application's own reading of the caller's words: the items they name, the numbers they say,
 * and what an utterance as a whole does (it only asks, it tells of a change, it answers a question
 * of the call). What each part of a sentence asks for is read in sentence.ts and tasks.ts, with the
 * words and numbers of this file. Every check here can only turn a proposed action into a question
 * back or a refusal that says why, or pick among the items that the call itself has just offered in
 * a question; none of them creates an action. The words read are those of the utterance as the
 * model receives it, after the redaction, so that both read the same words. Nothing here is logged,
 * spoken or sent anywhere.
 */

/** One piece of the words: a word, a group of digits, or a punctuation mark that ends a clause. */
export type Token =
  | { readonly kind: 'word'; readonly text: string }
  | { readonly kind: 'digits'; readonly text: string }
  | { readonly kind: 'break'; readonly text: string };

/** The rupee sign: read as a word of its own, so that "₹80" is an amount of money, not a count. */
const RUPEE_SIGN = '₹';
const TOKEN = /\p{L}+(?:'\p{L}+)*|\p{Nd}+|[.!?;&,]|₹/gu;
const DIGITS = /^\p{Nd}+$/u;
const LETTER = /^\p{L}/u;
const APOSTROPHES = /[‘’ʼ`]/gu;

/**
 * Splits text into lower-case words, digit groups and clause marks, with the rupee sign as a word.
 * A redaction marker ends a clause, so nothing reads across what was removed.
 */
export function tokenize(text: string): Token[] {
  const plain = text
    .split(REDACTION_MARKER)
    .join(' , ')
    .normalize('NFKC')
    .toLowerCase()
    .replace(APOSTROPHES, "'");
  const tokens: Token[] = [];
  for (const match of plain.matchAll(TOKEN)) {
    const value = match[0];
    if (DIGITS.test(value)) tokens.push({ kind: 'digits', text: value });
    else if (LETTER.test(value) || value === RUPEE_SIGN) tokens.push({ kind: 'word', text: value });
    else tokens.push({ kind: 'break', text: value });
  }
  return tokens;
}

/** A plural said as the singular: "coffees" as "coffee", "boxes" as "box", "coffee's" as "coffee". */
export function stem(word: string): string {
  const base = word.endsWith("'s") ? word.slice(0, -2) : word;
  if (base.length > 4 && base.endsWith('ies')) return `${base.slice(0, -3)}y`;
  if (base.length > 4 && /(?:ches|shes|sses|xes|zes|oes)$/u.test(base)) return base.slice(0, -2);
  if (base.length > 3 && base.endsWith('s') && !/(?:ss|us|is)$/u.test(base)) {
    return base.slice(0, -1);
  }
  return base;
}

const UNIT_NUMBERS: ReadonlyMap<string, number> = new Map([
  ['zero', 0],
  ['one', 1],
  // Said for "one" in an English sentence too: "coffee ek kam kar do".
  ['ek', 1],
  ['two', 2],
  ['three', 3],
  ['four', 4],
  ['five', 5],
  ['six', 6],
  ['seven', 7],
  ['eight', 8],
  ['nine', 9],
]);
const TEEN_NUMBERS: ReadonlyMap<string, number> = new Map([
  ['ten', 10],
  ['eleven', 11],
  ['twelve', 12],
  ['thirteen', 13],
  ['fourteen', 14],
  ['fifteen', 15],
  ['sixteen', 16],
  ['seventeen', 17],
  ['eighteen', 18],
  ['nineteen', 19],
]);
const TENS_NUMBERS: ReadonlyMap<string, number> = new Map([
  ['twenty', 20],
  ['thirty', 30],
  ['forty', 40],
  ['fifty', 50],
  ['sixty', 60],
  ['seventy', 70],
  ['eighty', 80],
  ['ninety', 90],
]);
const HUNDRED = 'hundred';

/** Number words: never part of an item's name for this reading, so "make it two" names nothing. */
export const NUMBER_WORDS: ReadonlySet<string> = new Set([
  ...UNIT_NUMBERS.keys(),
  ...TEEN_NUMBERS.keys(),
  ...TENS_NUMBERS.keys(),
  HUNDRED,
]);

/** Words that never name an item: too short, too common, or a number. */
const SHORTEST_ITEM_WORD = 3;
const COMMON_WORDS: ReadonlySet<string> = new Set([
  'the',
  'and',
  'with',
  'for',
  'from',
  'per',
  'each',
  'any',
  'all',
  'this',
  'that',
]);

/** True when a word is long and telling enough to name an item. */
export function itemWord(word: string): boolean {
  return word.length >= SHORTEST_ITEM_WORD && !COMMON_WORDS.has(word) && !NUMBER_WORDS.has(word);
}

/**
 * Words after which an item is left out until the clause ends: "not the rice, the bread", "don't
 * remove the rice".
 */
const ITEM_NEGATIONS: ReadonlySet<string> = new Set([
  'not',
  "don't",
  'dont',
  'never',
  'except',
  'without',
  'nor',
  'neither',
  'excluding',
]);
/** Words that end such an exclusion: "not the rice but the bread". */
const NEGATION_ENDS: ReadonlySet<string> = new Set(['but', 'and', 'then', 'instead', 'rather']);

/** The item words of some tokens, as singulars, leaving out the excluded ones. */
function stemsOf(tokens: readonly Token[]): Set<string> {
  const stems = new Set<string>();
  let excluded = false;
  for (const token of tokens) {
    if (token.kind === 'break') {
      excluded = false;
    } else if (token.kind === 'word') {
      if (ITEM_NEGATIONS.has(token.text)) excluded = true;
      else if (NEGATION_ENDS.has(token.text)) excluded = false;
      else if (!excluded && itemWord(token.text)) stems.add(stem(token.text));
    }
  }
  return stems;
}

/** The caller's words, read once per utterance. */
export interface Said {
  /** The text read: the utterance as the model receives it. */
  readonly text: string;
  readonly tokens: readonly Token[];
  /** Every word, lower case. */
  readonly words: ReadonlySet<string>;
  /** The words that may name an item, as singulars, without those said after "not" or "except". */
  readonly stems: ReadonlySet<string>;
  /**
   * The nouns of the catalog's items and their units, as singulars ("coffee", "packet"). "One"
   * just before or after one of them is a count ("one coffee", "make the coffee one"); elsewhere
   * after "the" or "that" it stands for an item ("the instant one").
   */
  readonly nouns: ReadonlySet<string>;
}

const NO_NOUNS: ReadonlySet<string> = new Set();

export function readWords(text: string, nouns: ReadonlySet<string> = NO_NOUNS): Said {
  const tokens = tokenize(text);
  const words = new Set<string>();
  for (const token of tokens) if (token.kind === 'word') words.add(token.text);
  return { text, tokens, words, stems: stemsOf(tokens), nouns };
}

/** The words of the tokens, in order, without digits and marks. */
function wordsOf(tokens: readonly Token[]): string[] {
  return tokens.filter((token) => token.kind === 'word').map((token) => token.text);
}

function startsWith(words: readonly string[], phrase: readonly string[]): boolean {
  return phrase.every((word, index) => words[index] === word);
}

/** True when the phrase appears anywhere in the words, as whole words in order. */
function containsPhrase(words: readonly string[], phrase: readonly string[]): boolean {
  for (let start = 0; start + phrase.length <= words.length; start += 1) {
    if (startsWith(words.slice(start), phrase)) return true;
  }
  return false;
}

const hasAny = (said: Said, words: ReadonlySet<string>): boolean =>
  [...said.words].some((word) => words.has(word));

/* ------------------------------------------------------------------------------------------ *
 * Items the words name
 * ------------------------------------------------------------------------------------------ */

/** The words by which a caller may name one item: its name, and more weakly its counting unit. */
export interface ItemWords {
  readonly id: ItemId;
  /** The words of the item's name, as singulars. */
  readonly names: ReadonlySet<string>;
  /** The last word of its name, as a singular: the noun ("coffee" for "instant coffee"). */
  readonly heads: ReadonlySet<string>;
  /** The words of its counting unit, singular and plural, that are not name words. */
  readonly units: ReadonlySet<string>;
}

/** A name word counts twice as much as a unit word, so "a packet of tea" names tea. */
const NAME_WORD_SCORE = 2;
const UNIT_WORD_SCORE = 1;

function lastStem(text: string): string | undefined {
  const last = wordsOf(tokenize(text)).at(-1);
  return last === undefined ? undefined : stem(last);
}

export function itemWords(item: SpokenItem): ItemWords {
  const names = stemsOf(tokenize(`${item.name} ${item.spokenName}`));
  const heads = new Set<string>();
  for (const head of [lastStem(item.name), lastStem(item.spokenName)]) {
    if (head !== undefined) heads.add(head);
  }
  const units = new Set<string>();
  for (const unit of stemsOf(tokenize(`${item.unit} ${item.unitPlural}`))) {
    if (!names.has(unit)) units.add(unit);
  }
  return { id: itemIdOf(item), names, heads, units };
}

/** The nouns of every item and unit, for `readWords`. */
export function nounsOf(items: readonly ItemWords[]): ReadonlySet<string> {
  const nouns = new Set<string>();
  for (const item of items) {
    for (const head of item.heads) nouns.add(head);
    for (const unit of item.units) nouns.add(unit);
  }
  return nouns;
}

function scoreOf(item: ItemWords, stems: ReadonlySet<string>): number {
  let score = 0;
  for (const word of stems) {
    if (item.names.has(word)) score += NAME_WORD_SCORE;
    else if (item.units.has(word)) score += UNIT_WORD_SCORE;
  }
  return score;
}

/** The items the words name most strongly: every item with the best score above zero, in order. */
export function bestItems(items: readonly ItemWords[], stems: ReadonlySet<string>): ItemId[] {
  let best: ItemId[] = [];
  let bestScore = 0;
  for (const item of items) {
    const score = scoreOf(item, stems);
    if (score > bestScore) {
      best = [item.id];
      bestScore = score;
    } else if (score === bestScore && score > 0) {
      best.push(item.id);
    }
  }
  return best;
}

/** What the caller's words name, split by whether it is on the bill now. */
export interface Mentions {
  /**
   * Items on the bill the words could mean: the best-named items, when at least one of them is on
   * the bill. On a tie, an item on the bill wins over one that is not, so "coffee" with only
   * instant coffee on the bill means instant coffee.
   */
  readonly onBill: readonly ItemId[];
  /** Items not on the bill the words name, when every best-named item is off the bill. */
  readonly offBill: readonly ItemId[];
}

/**
 * The items the words name. `items` holds every item a caller may name, those on the bill first in
 * register order.
 */
export function mentionsIn(
  said: Said,
  items: readonly ItemWords[],
  isOnBill: (id: ItemId) => boolean,
): Mentions {
  const best = bestItems(items, said.stems);
  const on = best.filter(isOnBill);
  return on.length > 0 ? { onBill: on, offBill: [] } : { onBill: [], offBill: best };
}

/* ------------------------------------------------------------------------------------------ *
 * Questions
 * ------------------------------------------------------------------------------------------ */

/** The words that open a sentence that only asks. Modal words are read apart: see `MODALS`. */
const QUESTION_OPENERS: ReadonlySet<string> = new Set([
  'what',
  "what's",
  'whats',
  'why',
  'how',
  "how's",
  'hows',
  'which',
  'who',
  "who's",
  'whose',
  'whom',
  'when',
  'where',
  "where's",
  'is',
  "isn't",
  'isnt',
  'are',
  "aren't",
  'arent',
  'am',
  'was',
  "wasn't",
  'wasnt',
  'were',
  "weren't",
  'werent',
  'do',
  'does',
  "doesn't",
  'doesnt',
  'did',
  "didn't",
  'didnt',
  'has',
  "hasn't",
  'hasnt',
  'any',
  'anything',
  'should',
  "shouldn't",
  'shouldnt',
  'shall',
]);

/**
 * Openings that ask for a fact even though they do not start with a question word, or ask whether
 * something happened: "I need to know if the bread was removed", "I want to confirm the total".
 */
const QUESTION_PHRASES: readonly (readonly string[])[] = [
  ['tell', 'me'],
  ['can', 'you', 'tell', 'me'],
  ['could', 'you', 'tell', 'me'],
  ['would', 'you', 'tell', 'me'],
  ['i', 'want', 'to', 'know'],
  ['i', 'wanna', 'know'],
  ['i', 'need', 'to', 'know'],
  ['we', 'need', 'to', 'know'],
  ["i'd", 'like', 'to', 'know'],
  ['i', 'would', 'like', 'to', 'know'],
  ['i', 'want', 'to', 'confirm'],
  ['i', 'need', 'to', 'confirm'],
  ["i'd", 'like', 'to', 'confirm'],
  ['i', 'would', 'like', 'to', 'confirm'],
  ['i', 'wonder'],
  ['i', 'was', 'wondering'],
  ["i'm", 'wondering'],
  ['i', 'am', 'wondering'],
  ['let', 'me', 'know'],
];

/** Openings with a question word that ask for something to be done: "is it possible to ...". */
const REQUEST_PHRASES: readonly (readonly string[])[] = [
  ['is', 'it', 'possible'],
  ['is', 'there', 'a', 'way'],
  ['is', 'there', 'any', 'way'],
  ['do', 'you', 'mind'],
  ['any', 'chance'],
];

/** Words that open a request, said with or without a question mark: "please check ...". */
const REQUEST_OPENERS: ReadonlySet<string> = new Set(['please', 'kindly', 'ask', "let's", 'lets']);

/** Modal words: a sentence they open is a question unless it opens a request (`opensModalRequest`). */
const MODALS: ReadonlySet<string> = new Set(['can', 'could', 'would', 'will', "won't", 'wont']);
/** Who a request may be put to or made by: "could you", "can they", "can I", "can the cashier". */
const PERSON_SUBJECTS: readonly (readonly string[])[] = [
  ['you'],
  ['they'],
  ['we'],
  ['i'],
  ['someone'],
  ['somebody'],
  ['the', 'cashier'],
];
/** Verbs that pass a task on: "could you ask them to ...", "can you tell them to ...". */
const RELAY_VERBS: ReadonlySet<string> = new Set(['ask', 'tell']);
const RELAY_VERBS_ING: ReadonlySet<string> = new Set(['asking', 'telling']);

/** Phrases that open a request: "I want ...", "I'd like ...". */
const REQUEST_STARTS: readonly (readonly string[])[] = [
  ['i', 'want'],
  ['i', 'wanna'],
  ["i'd", 'like'],
  ['i', 'would', 'like'],
  ['i', 'need'],
  ['we', 'need'],
];

/** Words said before a sentence really starts. */
const LEADING_FILLERS: ReadonlySet<string> = new Set([
  'um',
  'umm',
  'uh',
  'uhh',
  'er',
  'erm',
  'hmm',
  'so',
  'ok',
  'okay',
  'well',
  'hey',
  'hi',
  'hello',
  'oh',
  'and',
  'but',
  'also',
  'sorry',
  'right',
  'alright',
  'now',
  'please',
  'yes',
  'yeah',
  'no',
]);

const SENTENCE_ENDS: ReadonlySet<string> = new Set(['.', '!', '?', ';']);

/** The words of one sentence, and whether it ended with a question mark. */
interface Sentence {
  readonly words: readonly string[];
  readonly questionMark: boolean;
}

/** The sentences of the words, in order. */
function sentences(tokens: readonly Token[]): Sentence[] {
  const all: { words: string[]; questionMark: boolean }[] = [{ words: [], questionMark: false }];
  for (const token of tokens) {
    const current = all.at(-1);
    if (current === undefined) continue;
    if (token.kind === 'break' && SENTENCE_ENDS.has(token.text)) {
      if (token.text === '?') current.questionMark = true;
      all.push({ words: [], questionMark: false });
    } else if (token.kind !== 'break') {
      current.words.push(token.text);
    }
  }
  return all.filter((sentence) => sentence.words.length > 0);
}

/** The words without the fillers said before they really start. */
function withoutFillers(words: readonly string[]): readonly string[] {
  let start = 0;
  while (start < words.length && LEADING_FILLERS.has(words[start] ?? '')) start += 1;
  return words.slice(start);
}

/** True when the words open with a question word, and not as a request ("is it possible to"). */
function opensWithQuestionWord(words: readonly string[]): boolean {
  const first = words[0];
  return (
    first !== undefined &&
    QUESTION_OPENERS.has(first) &&
    !REQUEST_PHRASES.some((phrase) => startsWith(words, phrase))
  );
}

/**
 * True when the words open as a request: "please ...", "I want ...", "is it possible to ...", or
 * a verb of a change in its plain form ("remove the bread?").
 */
function opensAsRequest(words: readonly string[]): boolean {
  const first = words[0];
  if (first === undefined) return false;
  return (
    REQUEST_OPENERS.has(first) ||
    CHANGE_BASE.has(first) ||
    REQUEST_PHRASES.some((phrase) => startsWith(words, phrase)) ||
    REQUEST_STARTS.some((phrase) => startsWith(words, phrase))
  );
}

/**
 * True when words that open with a modal open a request: the modal, a person ("you", "they",
 * "we", "I", "someone", "the cashier"), an optional "please", then a task verb in its plain form
 * ("could you remove the bread?", "can they check the bread price?", "can I remove the bread?")
 * or "mind" and a task verb ending in -ing ("would you mind removing the bread?"). Anything else
 * opens a question: "could they have removed the bread?", "would it be cheaper to remove it?".
 */
function opensModalRequest(words: readonly string[]): boolean {
  let index = 1;
  const subject = PERSON_SUBJECTS.find((phrase) => startsWith(words.slice(index), phrase));
  if (subject === undefined) return false;
  index += subject.length;
  if (words[index] === 'please') index += 1;
  const verb = words[index];
  if (verb === undefined) return false;
  if (CHANGE_BASE.has(verb) || OTHER_TASK_BASE.has(verb) || RELAY_VERBS.has(verb)) return true;
  const next = words[index + 1];
  return (
    verb === 'mind' && next !== undefined && (CHANGE_ING.has(next) || RELAY_VERBS_ING.has(next))
  );
}

/** True when the sentence only asks; undefined when it holds nothing but fillers. */
function asks(sentence: Sentence): boolean | undefined {
  const words = withoutFillers(sentence.words);
  const first = words[0];
  if (first === undefined) return undefined;
  if (opensWithQuestionWord(words)) return true;
  if (QUESTION_PHRASES.some((phrase) => startsWith(words, phrase))) return true;
  if (MODALS.has(first)) return !opensModalRequest(words);
  return sentence.questionMark && !opensAsRequest(words);
}

/**
 * True when every sentence only asks a question:
 * - it opens with a question word ("why two?", "how many coffees?", "any discounts?") or a phrase
 *   that asks for a fact ("tell me the total");
 * - it opens with a modal that does not open a request ("could they have removed the bread?",
 *   "would it be cheaper to remove the bread?"), with or without a question mark;
 * - or it ends with a question mark and does not open as a request ("two coffees?").
 * A request phrased as a question ("can they check the bread price?", "could you remove the
 * bread?", "is it possible to remove the bread?") does not only ask. In words that only ask, a
 * number or an item without a verb is no request (see `readSentence` in tasks.ts).
 */
export function isQuestionOnly(said: Said): boolean {
  const verdicts = sentences(said.tokens)
    .map(asks)
    .filter((verdict) => verdict !== undefined);
  return verdicts.length > 0 && verdicts.every(Boolean);
}

/* ------------------------------------------------------------------------------------------ *
 * Actions and tasks
 * ------------------------------------------------------------------------------------------ */

/** Verbs that ask for a change of a line, or a review of it, in their plain form. */
const CHANGE_BASE: ReadonlySet<string> = new Set([
  'remove',
  'delete',
  'drop',
  'take',
  'make',
  'change',
  'set',
  'add',
  'put',
  'reduce',
  'increase',
  'decrease',
  'lower',
  'raise',
  'check',
  'review',
  'minus',
]);
const CHANGE_ING: ReadonlySet<string> = new Set([
  'removing',
  'deleting',
  'dropping',
  'taking',
  'making',
  'changing',
  'setting',
  'adding',
  'putting',
  'reducing',
  'increasing',
  'decreasing',
  'lowering',
  'raising',
  'checking',
  'reviewing',
]);
/**
 * Their past forms. Said by themselves they tell of something done ("they removed the bread"),
 * so they ask for a task only after a wish or a "have"/"get" with an object ("I want the rice
 * removed", "have the bread taken off"); see `wished`.
 */
const CHANGE_PAST: ReadonlySet<string> = new Set([
  'removed',
  'deleted',
  'dropped',
  'taken',
  'took',
  'made',
  'changed',
  'added',
  'reduced',
  'increased',
  'decreased',
  'lowered',
  'raised',
  'checked',
  'reviewed',
]);
/** Every form of a change verb. */
const CHANGE_VERBS: ReadonlySet<string> = new Set([...CHANGE_BASE, ...CHANGE_ING, ...CHANGE_PAST]);

/** Other verbs of a task: a watch, an alert setting, a stop. They never ask for a change. */
const OTHER_TASK_BASE: ReadonlySet<string> = new Set([
  'cancel',
  'watch',
  'follow',
  'track',
  'stop',
  'turn',
  'switch',
]);
const OTHER_TASK_ING: ReadonlySet<string> = new Set([
  'cancelling',
  'canceling',
  'watching',
  'following',
  'tracking',
  'stopping',
  'turning',
  'switching',
]);
const OTHER_TASK_PAST: ReadonlySet<string> = new Set(['cancelled', 'canceled']);
const OTHER_TASK_VERBS: ReadonlySet<string> = new Set([
  ...OTHER_TASK_BASE,
  ...OTHER_TASK_ING,
  ...OTHER_TASK_PAST,
]);

/**
 * Forms of "be" that make a verb right after them tell of something going on, done or so, rather
 * than ask for it: "they are removing the bread", "the bread was removed", "it's set to one".
 * "Be" itself is read apart: "I want it to be removed" may still ask (see `wished`).
 */
const BE_FORMS: ReadonlySet<string> = new Set([
  'am',
  'is',
  'are',
  'was',
  'were',
  'been',
  'being',
  "i'm",
  'im',
  "you're",
  'youre',
  "we're",
  "they're",
  'theyre',
  "he's",
  "she's",
  "it's",
  'its',
  "that's",
  'thats',
  "there's",
  "who's",
]);
/** "Got" right before a past form tells of something done: "the bread got removed". */
const GOT_FORMS: ReadonlySet<string> = new Set(['got', 'gotten']);
/** Words that may stand between "be" and the -ing form: "they are now removing". */
const PROGRESSIVE_GAPS: ReadonlySet<string> = new Set([
  'now',
  'just',
  'still',
  'already',
  'also',
  'really',
  'currently',
]);

/**
 * Words before a past form that make it a wish: "I want the rice removed", "get it taken off".
 * "Like" is one only after "would" (see `WOULD_WORDS`): "I'd like it removed", but not "looks
 * like it was removed".
 */
const WISH_WORDS: ReadonlySet<string> = new Set([
  'want',
  'wants',
  'wanted',
  'wanna',
  'need',
  'needs',
  'get',
  'have',
]);
/** Words before "like" that make it a wish: "I'd like", "I would like". */
const WOULD_WORDS: ReadonlySet<string> = new Set([
  'would',
  "i'd",
  "we'd",
  "you'd",
  "they'd",
  "he'd",
  "she'd",
]);
/** Subjects of a clause of their own: "I wanted to say they removed it", "have you removed it?". */
const SUBJECT_WORDS: ReadonlySet<string> = new Set(['i', 'he', 'she', 'we', 'they', 'you']);
/** Words right before a past form that make it tell of something done: "have removed". */
const PERFECT_WORDS: ReadonlySet<string> = new Set([
  'have',
  'has',
  'had',
  "i've",
  "you've",
  "we've",
  "they've",
]);

/**
 * Who may tell of a change made with a verb whose plain and past forms are the same: "they put
 * one back", "the cashier set it to one". After a modal or "please" the same words ask ("can
 * they put one back?"), and so they do after a word such as "have" or "let" before someone named
 * ("have the cashier set it to one"), but not before a pronoun ("have they set it to one?").
 * "You" tells only after "have" or "has" ("have you set it to one?"): "you remove the bread" asks.
 */
const TELLING_SUBJECTS: ReadonlySet<string> = new Set([
  'i',
  'we',
  'they',
  'he',
  'she',
  'someone',
  'somebody',
  'cashier',
]);
/** Words before someone named that pass a task to them: "have the cashier set it to one". */
const CAUSING_WORDS: ReadonlySet<string> = new Set(['have', 'let', 'make', 'help', 'get']);

/**
 * Someone other than the caller, "it" or "there", opening a clause. Unless a wish or a modal
 * follows, the clause tells of what is so or was done: "they knocked one off", "it went up by
 * one", "the cashier said they'd remove it"; but "they should take one off".
 */
const OTHERS_AT_START: ReadonlySet<string> = new Set([
  'they',
  'he',
  'she',
  'it',
  'there',
  'someone',
  'somebody',
]);
/**
 * Words after someone at the start of a clause that wish or ask rather than tell. "Wanted" tells
 * of a wish that was: "they wanted it removed".
 */
const WISHING_AFTER_SUBJECT: ReadonlySet<string> = new Set([
  ...[...WISH_WORDS].filter((word) => word !== 'wanted'),
  ...MODALS,
  'should',
  'shall',
  'may',
  'might',
  'must',
  'please',
  'wish',
  'hope',
  'prefer',
  'prefers',
]);
/** Words that may stand between someone and their verb: "they just took one off". */
const SUBJECT_GAPS: ReadonlySet<string> = new Set([
  ...PROGRESSIVE_GAPS,
  'only',
  'actually',
  'even',
  'probably',
]);
/** Words said before a clause really starts that are not fillers: "actually, they took one off". */
const OPENING_ADVERBS: ReadonlySet<string> = new Set([
  'actually',
  'basically',
  'honestly',
  'look',
  'listen',
  'wait',
]);

/**
 * Words of knowing, checking, seeing or seeming. A task verb after one in its clause tells or asks
 * about a change rather than asking for one: "I want to confirm the bread was removed", "I think
 * they removed it", "it seems they took one off", "I want to see if it was changed".
 */
const KNOWING_WORDS: ReadonlySet<string> = new Set([
  'know',
  'knows',
  'knew',
  'known',
  'knowing',
  'confirm',
  'confirms',
  'confirmed',
  'confirming',
  'verify',
  'verifies',
  'verified',
  'verifying',
  'ensure',
  'ensures',
  'ensured',
  'think',
  'thinks',
  'thought',
  'thinking',
  'guess',
  'believe',
  'believes',
  'believed',
  'suppose',
  'supposed',
  'assume',
  'assumed',
  'wonder',
  'wonders',
  'wondered',
  'wondering',
  'seem',
  'seems',
  'seemed',
  'apparently',
  'see',
  'sees',
  'saw',
  'seen',
  'notice',
  'noticed',
  'hear',
  'heard',
  'doubt',
  'realise',
  'realised',
  'realize',
  'realized',
]);
/**
 * Words that open a clause of their own. A task verb after one is not asked for: "I need to know
 * if the bread was removed", "can you check whether it was taken off", "tell me when you remove
 * it". One said after the verb leaves it alone: "remove the bread if it is there".
 */
const CLAUSE_OPENERS: ReadonlySet<string> = new Set([
  'if',
  'whether',
  'when',
  'whenever',
  'unless',
  'until',
  'till',
  'because',
  'since',
  'although',
  'though',
  'while',
]);
/**
 * Words that ask for a task to stop or not to happen. A task verb after one is not asked for:
 * "stop removing the bread", "cancel removing it", "please stop taking the coffee off".
 */
const HALT_WORDS: ReadonlySet<string> = new Set([
  'stop',
  'stops',
  'stopped',
  'stopping',
  'cancel',
  'cancels',
  'cancelled',
  'canceled',
  'cancelling',
  'canceling',
  'quit',
  'quits',
  'quitting',
  'cease',
  'halt',
  'avoid',
  'prevent',
  'undo',
  'reverse',
  'skip',
  'forget',
  'forgot',
  'forgotten',
]);
/**
 * "Sure" and "certain" stop a task verb after them, except at the start of a clause: "make sure
 * the bread was removed", "I'm not sure they removed it", but "sure, remove it".
 */
const CERTAINTY_WORDS: ReadonlySet<string> = new Set(['sure', 'certain']);
/** "Make sure" and "make certain" ask for nothing to be changed. */
const MAKE_FORMS: ReadonlySet<string> = new Set(['make', 'makes', 'making', 'made']);

/**
 * Verbs that make a clause tell of something when no verb in it asks for a change, so that "one
 * more" or "one off" in it asks for nothing: "there's one more coffee", "they gave me one more",
 * "it has one extra".
 */
const STATEMENT_WORDS: ReadonlySet<string> = new Set([
  ...BE_FORMS,
  'be',
  ...PERFECT_WORDS,
  ...GOT_FORMS,
  'did',
  'does',
  'gave',
  'given',
  'scanned',
  'charged',
  'billed',
  'rang',
  'rung',
  'came',
  'went',
  'bought',
  'brought',
  'picked',
  'counted',
  'showed',
  'shown',
  'shows',
  'said',
  'says',
  'told',
]);

/** Words that, anywhere in a clause, ask for its task verbs not to be done. */
const NEGATIONS: ReadonlySet<string> = new Set([
  "don't",
  'dont',
  'not',
  'never',
  'no',
  'nothing',
  'without',
  "doesn't",
  'doesnt',
  "didn't",
  'didnt',
  "won't",
  'wont',
  "shouldn't",
  'shouldnt',
  "can't",
  'cant',
  'cannot',
  "mustn't",
  'mustnt',
  "haven't",
  'havent',
  "hasn't",
  'hasnt',
  "hadn't",
  'hadnt',
  "isn't",
  'isnt',
  "aren't",
  'arent',
  "wasn't",
  'wasnt',
  "weren't",
  'werent',
  "wouldn't",
  'wouldnt',
  "couldn't",
  'couldnt',
  "needn't",
  'neednt',
  "ain't",
  'aint',
]);
/** Words that end a clause for a negation: "remove the bread and not the tea". */
const CLAUSE_JOINS: ReadonlySet<string> = new Set(['and', 'but', 'or', 'then']);

interface TaskVerb {
  readonly verb: string;
  /** Its clause holds a negation: "don't remove ...", "I don't want the rice removed". */
  readonly negated: boolean;
}

/** One clause: its words in order, and whether a negation stands anywhere in it. */
interface Clause {
  readonly words: readonly string[];
  readonly negated: boolean;
}

/** The clauses of some tokens. A clause ends at a punctuation mark or at "and", "but", "or", "then". */
function clausesOf(tokens: readonly Token[]): Clause[] {
  const clauses: Clause[] = [];
  let words: string[] = [];
  let negated = false;
  const close = (): void => {
    if (words.length > 0) clauses.push({ words, negated });
    words = [];
    negated = false;
  };
  for (const token of tokens) {
    if (token.kind === 'break' || (token.kind === 'word' && CLAUSE_JOINS.has(token.text))) {
      close();
    } else {
      if (token.kind === 'word' && NEGATIONS.has(token.text)) negated = true;
      words.push(token.text);
    }
  }
  close();
  return clauses;
}

/** The place of the word before `index`, past words such as "now" or "already"; -1 when none. */
function placeBefore(words: readonly string[], index: number): number {
  let back = index - 1;
  while (back >= 0 && PROGRESSIVE_GAPS.has(words[back] ?? '')) back -= 1;
  return back;
}

/** The word before `index`, past words such as "now" or "already": "they have already removed". */
function wordBefore(words: readonly string[], index: number): string | undefined {
  return words[placeBefore(words, index)];
}

/** True when the word at `at` is a wish: "want", "need", "get", "have", or "like" after "would". */
function isWish(words: readonly string[], at: number): boolean {
  const word = words[at] ?? '';
  if (word === 'like') return WOULD_WORDS.has(wordBefore(words, at) ?? '');
  return WISH_WORDS.has(word);
}

/** Who a polite "if" may be put to: "if you could remove the bread". */
const POLITE_PERSONS: ReadonlySet<string> = new Set(['you', 'they', 'someone', 'somebody']);

/**
 * True when "if" or "when" at `at` opens a polite request rather than a clause of its own: "if
 * you could remove the bread", "if possible remove the bread", "when possible".
 */
function opensPoliteRequest(words: readonly string[], at: number): boolean {
  const word = words[at];
  if (word !== 'if' && word !== 'when') return false;
  const next = words[at + 1] ?? '';
  return next === 'possible' || (POLITE_PERSONS.has(next) && MODALS.has(words[at + 2] ?? ''));
}

/**
 * True when the word at `at` of a clause stops every task verb after it in the clause from being
 * asked for: a word of knowing or seeming, one that opens a clause of its own (but not a polite
 * "if you could"), one that asks for a task to stop, "did" ("they did take it off"), "sure" or
 * "certain" past the start of the clause, or "like" that is no wish.
 */
function isBarrier(words: readonly string[], at: number): boolean {
  const word = words[at] ?? '';
  if (CLAUSE_OPENERS.has(word)) return !opensPoliteRequest(words, at);
  if (KNOWING_WORDS.has(word) || HALT_WORDS.has(word) || word === 'did') return true;
  if (CERTAINTY_WORDS.has(word)) return withoutFillers(words.slice(0, at)).length > 0;
  return word === 'like' && !isWish(words, at);
}

/**
 * True when a clause opens with someone other than the caller, "it" or "there", and then a word
 * that tells rather than wishes or asks: "they knocked one off", "it went up by one", "the
 * cashier said they'd remove it", "they were going to remove it". "They should take one off", "it
 * needs to go" and "the cashier can remove it" do not tell.
 */
function toldAtStart(words: readonly string[]): boolean {
  let rest = withoutFillers(words);
  while (OPENING_ADVERBS.has(rest[0] ?? '')) rest = withoutFillers(rest.slice(1));
  let at: number;
  if (rest[0] === 'the' && rest[1] === 'cashier') at = 2;
  else if (OTHERS_AT_START.has(rest[0] ?? '')) at = 1;
  else return false;
  while (SUBJECT_GAPS.has(rest[at] ?? '')) at += 1;
  const verb = rest[at];
  return verb !== undefined && !WISHING_AFTER_SUBJECT.has(verb);
}

/** How many words of a clause come before the first word that stops a task verb after it. */
function askingLength(words: readonly string[]): number {
  const at = words.findIndex((_word, index) => isBarrier(words, index));
  return at < 0 ? words.length : at;
}

/**
 * True when a past form at `index` of the clause asks for a task: a wish ("want", "need", "I'd
 * like") or a "have" or "get" stands before it in the clause with no subject of its own between
 * ("I want the rice removed", "have it taken off", "I want it to be removed"), and the word
 * before it does not make it tell of something done or so: "they have removed it", "the bread
 * was removed", "it has been removed", "it got removed", "it should be removed". "I wanted to say
 * they removed it" tells of something done.
 */
function wished(words: readonly string[], index: number): boolean {
  const before = placeBefore(words, index);
  const last = words[before];
  if (last === undefined) return false;
  if (PERFECT_WORDS.has(last) || BE_FORMS.has(last) || GOT_FORMS.has(last)) return false;
  if (last === 'be' && wordBefore(words, before) !== 'to') return false;
  for (let back = index - 1; back >= 0; back -= 1) {
    if (isWish(words, back)) return true;
    if (SUBJECT_WORDS.has(words[back] ?? '')) return false;
  }
  return false;
}

/** Words right before an -ing form that ask for it: "would you mind removing", "try removing". */
const ING_ASKERS: ReadonlySet<string> = new Set([
  'mind',
  'need',
  'needs',
  'want',
  'wants',
  'try',
  'start',
  'begin',
  'suggest',
  'recommend',
  'consider',
  'prefer',
]);

/**
 * True when an -ing form at `index` of the clause asks for a task: it opens the clause, or comes
 * right after a word such as "mind" or "try" ("removing the bread, please", "would you mind
 * removing the bread?", "it needs removing"). Said anywhere else it tells of something going on,
 * done or to stop: "they are removing it", "thanks for removing it", "stop removing it".
 */
function ingAsks(words: readonly string[], index: number): boolean {
  if (ING_ASKERS.has(wordBefore(words, index) ?? '')) return true;
  return withoutFillers(words.slice(0, index)).every((word) => PROGRESSIVE_GAPS.has(word));
}

/** True when the word at `at` tells of a change made by someone: "they put one back". */
function toldBySubject(words: readonly string[], at: number): boolean {
  const word = words[at];
  if (word === 'you') return PERFECT_WORDS.has(words[at - 1] ?? '');
  if (word === undefined || !TELLING_SUBJECTS.has(word)) return false;
  let before = at - 1;
  let named = word === 'someone' || word === 'somebody';
  if (word === 'cashier') {
    if (words[before] !== 'the') return false;
    before -= 1;
    named = true;
  }
  const asker = words[before];
  if (asker === undefined) return true;
  if (MODALS.has(asker) || asker === 'please') return false;
  return !named || !CAUSING_WORDS.has(asker);
}

/**
 * True when a plain form at `index` of the clause asks for a task. It does not when it tells of
 * something done: after "did" or "does" ("they did remove it"); after "be", "have" or "got", where
 * a plain form such as "set" or "put" is a past form ("it was set to one"), unless wished; or
 * right after someone who tells of it ("they put one back", "the cashier set it to one").
 */
function plainAsks(words: readonly string[], index: number): boolean {
  const before = placeBefore(words, index);
  const last = words[before];
  if (last === undefined) return true;
  if (last === 'be' || BE_FORMS.has(last) || PERFECT_WORDS.has(last) || GOT_FORMS.has(last)) {
    return wished(words, index);
  }
  if (last === 'did' || last === 'does') return false;
  return !toldBySubject(words, before);
}

/**
 * True when the verb form at `index` of the clause asks for a task now. It never does after a
 * word that stops it (see `isBarrier`), in a clause that tells from its start (see
 * `toldAtStart`), nor as "make sure". Otherwise a past form asks only when wished (see
 * `wished`), an -ing form only as `ingAsks` says, and a plain form unless it tells of something
 * done (see `plainAsks`). "They removed the bread", "could they have removed it", "they are
 * removing it", "stop removing it" and "I want to confirm it was removed" ask for nothing.
 */
function asksForTask(words: readonly string[], index: number): boolean {
  const word = words[index] ?? '';
  if (MAKE_FORMS.has(word) && CERTAINTY_WORDS.has(words[index + 1] ?? '')) return false;
  // A word that stops the verbs after it is still read as a verb itself: "stop watching it".
  if (index > askingLength(words) || toldAtStart(words)) return false;
  if (CHANGE_PAST.has(word) || OTHER_TASK_PAST.has(word)) return wished(words, index);
  if (CHANGE_ING.has(word) || OTHER_TASK_ING.has(word)) return ingAsks(words, index);
  return plainAsks(words, index);
}

/**
 * The task verbs of one clause. With `everyForm`, every form counts, as it does when every one of
 * them must be negated; otherwise only a form that asks for a task (see `asksForTask`).
 */
function verbsOf(clause: Clause, everyForm: boolean): string[] {
  const verbs: string[] = [];
  for (const [index, word] of clause.words.entries()) {
    if (!CHANGE_VERBS.has(word) && !OTHER_TASK_VERBS.has(word)) continue;
    if (!everyForm && !asksForTask(clause.words, index)) continue;
    verbs.push(word);
  }
  return verbs;
}

/** The task verbs of some tokens, each with whether a negation anywhere in its clause reaches it. */
function taskVerbs(tokens: readonly Token[], everyForm = false): TaskVerb[] {
  return clausesOf(tokens).flatMap((clause) =>
    verbsOf(clause, everyForm).map((verb) => ({ verb, negated: clause.negated })),
  );
}

/**
 * True when the words hold task verbs, in any form, and a negation reaches every one: "don't
 * remove the rice", "they haven't removed it".
 */
export function negatesEveryAction(said: Said): boolean {
  const verbs = taskVerbs(said.tokens, true);
  return verbs.length > 0 && verbs.every((verb) => verb.negated);
}

/**
 * True when the words carry a task of their own, rather than only answer a question of the call: a
 * verb of a change that asks for it now and that no negation reaches ("remove", "make", "check",
 * "I want it removed"), or words that ask for a change by an amount ("one fewer"). "The instant
 * one", "any discounts", "they removed the bread", "they took one off", "the bread was removed", "I
 * want to confirm the bread was removed" or "stop removing the bread" carry none. No change depends
 * on it: it says which question a clarification without a request leads to.
 */
export function hasTaskWords(said: Said): boolean {
  const changeVerb = taskVerbs(said.tokens).some(
    (verb) => !verb.negated && CHANGE_VERBS.has(verb.verb),
  );
  return changeVerb || clausesOf(said.tokens).some((clause) => asksByAmount(said, clause.words));
}

/**
 * True when the words hold a verb of a change in a form that does not ask for it now: "they
 * removed the instant one", "it was set to one", "check whether it was removed".
 */
export function tellsOfChange(said: Said): boolean {
  return clausesOf(said.tokens).some((clause) =>
    clause.words.some((word, index) => CHANGE_VERBS.has(word) && !asksForTask(clause.words, index)),
  );
}

/* ------------------------------------------------------------------------------------------ *
 * Answers to the call's own question
 * ------------------------------------------------------------------------------------------ */

/** Words that decline the call's question or drop the task. */
const DECLINE_WORDS: ReadonlySet<string> = new Set([
  'no',
  'nope',
  'nah',
  'neither',
  'cancel',
  'stop',
  'nevermind',
]);
const DECLINE_PHRASES: readonly (readonly string[])[] = [
  ['never', 'mind'],
  ['forget', 'it'],
  ['forget', 'about', 'it'],
  ['forget', 'that'],
  ['leave', 'it'],
  ['skip', 'it'],
  ['not', 'now'],
  ['none', 'of', 'them'],
  ["don't", 'bother'],
];

/** True when the words decline or drop the task: "no", "never mind", "cancel", "forget it". */
export function declines(said: Said): boolean {
  const words = wordsOf(said.tokens);
  return (
    words.some((word) => DECLINE_WORDS.has(word)) ||
    DECLINE_PHRASES.some((phrase) => containsPhrase(words, phrase))
  );
}

const AFFIRMATIVE_WORDS: ReadonlySet<string> = new Set([
  'yes',
  'yeah',
  'yep',
  'yup',
  'yea',
  'ya',
  'yah',
  'correct',
  'right',
  'exactly',
  'sure',
  'absolutely',
  'indeed',
  'affirmative',
]);
const AFFIRMATIVE_PHRASES: readonly (readonly string[])[] = [
  ['that', 'one'],
  ['this', 'one'],
  ["that's", 'it'],
  ['that', 'is', 'it'],
  ["that's", 'right'],
  ['that', 'is', 'right'],
  ['it', 'is'],
  ['i', 'do'],
];

/**
 * True when the words say yes, and neither decline nor negate anything: "yes", "that's right",
 * "that one". "That's not right" and "not that one" say no.
 */
export function affirms(said: Said): boolean {
  if (declines(said) || hasAny(said, NEGATIONS)) return false;
  const words = wordsOf(said.tokens);
  return (
    words.some((word) => AFFIRMATIVE_WORDS.has(word)) ||
    AFFIRMATIVE_PHRASES.some((phrase) => containsPhrase(words, phrase))
  );
}

const ORDINALS: ReadonlyMap<string, number> = new Map([
  ['first', 0],
  ['second', 1],
  ['third', 2],
  ['fourth', 3],
  ['fifth', 4],
]);
const LAST = 'last';
/** Words after an ordinal that make it a choice: "the second one", "the first item". */
const CHOICE_WORDS: ReadonlySet<string> = new Set(['one', 'ones', 'item', 'option', 'choice']);

function wordAt(tokens: readonly Token[], index: number): string | undefined {
  const token = tokens[index];
  return token?.kind === 'word' ? token.text : undefined;
}

/**
 * The position among `count` offered items that the words choose by order, or undefined when they
 * choose none, more than one, or one beyond the offer. An ordinal chooses only in a choosing
 * phrase: after "the", or before "one", "item" or the noun of an item ("the second", "the second
 * one", "second one", "the last one"). "Hold on a second" and "at last" choose nothing.
 */
export function ordinalChoice(said: Said, count: number): number | undefined {
  const tokens = said.tokens;
  const chosen = new Set<number>();
  for (const [index, token] of tokens.entries()) {
    if (token.kind !== 'word') continue;
    const position = token.text === LAST ? count - 1 : ORDINALS.get(token.text);
    if (position === undefined) continue;
    const after = wordAt(tokens, index + 1);
    const choosing =
      wordAt(tokens, index - 1) === 'the' ||
      (after !== undefined && (CHOICE_WORDS.has(after) || said.nouns.has(stem(after))));
    if (choosing) chosen.add(position);
  }
  const [only] = chosen;
  return chosen.size === 1 && only !== undefined && only >= 0 && only < count ? only : undefined;
}

/* ------------------------------------------------------------------------------------------ *
 * Counts, amounts and other cues
 * ------------------------------------------------------------------------------------------ */

/** Words of a quantity to change or to set: the cue for "How many should remain?". */
const QUANTITY_CHANGE_WORDS: ReadonlySet<string> = new Set([
  'more',
  'less',
  'fewer',
  'extra',
  'another',
  'add',
  'reduce',
  'increase',
  'decrease',
  'lower',
  'raise',
  'minus',
  'change',
  'make',
  'set',
  'some',
  'few',
  'several',
  'couple',
  'bit',
  'little',
  'half',
  'most',
]);

/** Words of a change by an amount whatever else is said: "one more", "two fewer", "another". */
const COMPARATIVE_WORDS: ReadonlySet<string> = new Set([
  'more',
  'less',
  'fewer',
  'extra',
  'another',
  'plus',
  'minus',
]);
/** Verbs of a change by an amount ("add two", "reduce it by one"), unless a target is said. */
const RELATIVE_VERBS: ReadonlySet<string> = new Set([
  'add',
  'added',
  'adding',
  'increase',
  'increased',
  'increasing',
  'decrease',
  'decreased',
  'decreasing',
  'reduce',
  'reduced',
  'reducing',
  'raise',
  'raised',
  'lower',
  'lowered',
]);
/** Particles that speak of a change by an amount when a count is said with them: "take one off". */
const RELATIVE_PARTICLES: ReadonlySet<string> = new Set(['off', 'back', 'up', 'down', 'out']);

/** Amounts that are not a count: "some", "a few", "half", "most". */
const INDEFINITE_WORDS: ReadonlySet<string> = new Set([
  'some',
  'few',
  'several',
  'couple',
  'bit',
  'little',
  'lot',
  'lots',
  'bunch',
  'handful',
  'half',
  'most',
]);

/** Words that are a count of one by themselves: "another", "a single". */
const COUNT_WORDS: ReadonlyMap<string, number> = new Map([
  ['another', 1],
  ['single', 1],
]);
const DOZEN = 'dozen';
/** "A" or "an" is a count of one before the noun of an item or a unit: "take a packet off". */
const ARTICLES: ReadonlySet<string> = new Set(['a', 'an']);

/** Units of size: a number before one is a size ("200 g", "five kilo"), not a count. */
export const SIZE_UNITS: ReadonlySet<string> = new Set([
  'g',
  'gm',
  'gms',
  'gram',
  'grams',
  'kg',
  'kgs',
  'kilo',
  'kilos',
  'kilogram',
  'kilograms',
  'ml',
  'l',
  'litre',
  'litres',
  'liter',
  'liters',
]);

/** Words of money: a number said right before one is an amount of money ("eighty rupees"). */
export const MONEY_WORDS: ReadonlySet<string> = new Set([
  'rupee',
  'rupees',
  'rs',
  'inr',
  'paise',
  'paisa',
]);
/** Words of money said before an amount: "₹80", "rs 80". */
export const MONEY_LEADS: ReadonlySet<string> = new Set([RUPEE_SIGN, 'rs', 'inr']);
const MONEY_SIGN = /₹/u;

/** Words of the subject of a price review, and of a discount review. */
const PRICE_SUBJECT: ReadonlySet<string> = new Set([
  'price',
  'prices',
  'pricing',
  'priced',
  'cost',
  'costs',
  'costing',
]);
export const DISCOUNT_SUBJECT: ReadonlySet<string> = new Set([
  'discount',
  'discounts',
  'discounted',
  'offer',
  'offers',
  'promotion',
  'promotions',
  'promo',
  'promos',
]);

/** Words of what something costs, or of being charged for it: "too expensive", "overcharged". */
const CHARGE_WORDS: ReadonlySet<string> = new Set([
  'cheap',
  'cheaper',
  'cheapest',
  'expensive',
  'costly',
  'overpriced',
  'charge',
  'charges',
  'charged',
  'charging',
  'overcharge',
  'overcharged',
  'overcharging',
  'undercharged',
]);

/**
 * Every word about money or prices: the subjects of both reviews, words of money, and words of cost
 * or charge. A question back asks for no count when the words hold one (see `wantsCount`).
 */
const PRICE_WORDS: ReadonlySet<string> = new Set([
  ...PRICE_SUBJECT,
  ...DISCOUNT_SUBJECT,
  ...MONEY_WORDS,
  ...CHARGE_WORDS,
]);

/**
 * Words of the subject of a price review: a price, a cost or an amount of money ("make the bread
 * eighty rupees"), or what something costs. Those of a discount review are `DISCOUNT_SUBJECT`.
 */
export const PRICE_REVIEW_WORDS: ReadonlySet<string> = new Set([
  ...PRICE_SUBJECT,
  ...MONEY_WORDS,
  RUPEE_SIGN,
  ...CHARGE_WORDS,
]);

/** Words before "one" that make it stand for an item: "the instant one", "that one", "no one". */
const DETERMINERS: ReadonlySet<string> = new Set([
  'the',
  'that',
  'this',
  'these',
  'those',
  'which',
  'each',
  'every',
  'any',
  'either',
  'neither',
  'no',
  'same',
  'my',
  'your',
  'our',
  'their',
]);
/** Words before "one" that make it a count: "make it one", "change it to one", "only one". */
const COUNT_LEADS: ReadonlySet<string> = new Set([
  'it',
  'them',
  'to',
  'only',
  'just',
  'of',
  'at',
  'for',
  'by',
  'with',
  'me',
  'us',
  'and',
  'or',
  'but',
  'than',
  'about',
]);
/** Words after "one" that make it a count: "one more", "one fewer". */
const COUNT_FOLLOWERS: ReadonlySet<string> = new Set(['more', 'less', 'fewer', 'extra']);
/** How far before "one" a determiner may stand: "the 200 g one". */
const PRONOUN_REACH = 3;

/**
 * True when the "one" at `index` stands for an item rather than a count: after "the", "that" or
 * "which", with only describing words between ("the instant one", "the second one", "the 200 g
 * one", "that one"), and not before the noun of an item or "more" ("one coffee", "one more"). A
 * place in an order right before it says the same without "the": "second one", "last one".
 */
export function isPronounOne(said: Pick<Said, 'tokens' | 'nouns'>, index: number): boolean {
  const tokens = said.tokens;
  const next = wordAt(tokens, index + 1);
  if (next !== undefined && (COUNT_FOLLOWERS.has(next) || said.nouns.has(stem(next)))) {
    return false;
  }
  const before = wordAt(tokens, index - 1);
  if (before !== undefined && (ORDINALS.has(before) || before === LAST)) return true;
  // "Coffee, just the one, please" and "make that one" say how many, and "just the one on offer"
  // which.
  const lead = `${wordAt(tokens, index - 2) ?? ''} ${before ?? ''}`;
  const closes = next === undefined || next === 'please' || next === 'thanks' || next === 'then';
  if (/^(?:just the|only the|make that)$/u.test(lead) && closes) return false;
  for (let back = 1; back <= PRONOUN_REACH; back += 1) {
    const token = tokens[index - back];
    if (token === undefined || token.kind === 'break') return false;
    if (token.kind === 'digits') continue;
    const word = token.text;
    if (DETERMINERS.has(word)) return true;
    if (
      COUNT_LEADS.has(word) ||
      NUMBER_WORDS.has(word) ||
      CHANGE_VERBS.has(word) ||
      OTHER_TASK_VERBS.has(word) ||
      said.nouns.has(stem(word))
    ) {
      return false;
    }
  }
  return false;
}

type NumberPart = 'none' | 'unit' | 'teen' | 'ten' | 'hundred';

/** True when the word can go on a number after "and": "a hundred and fifty". */
function continuesNumber(word: string | undefined): boolean {
  return (
    word !== undefined &&
    (UNIT_NUMBERS.has(word) || TEEN_NUMBERS.has(word) || TENS_NUMBERS.has(word))
  );
}

/**
 * The number said from `start`: digits, or number words that make one number ("ninety eight",
 * "a hundred and fifty", "one hundred fifty"). Words that cannot make one number are separate
 * numbers: "four eight two" is three. Undefined when no number starts there.
 */
export function numberAt(tokens: readonly Token[], start: number): NumberSaid | undefined {
  // "A dozen", "half a dozen", "two dozen".
  const half = wordAt(tokens, start) === 'half';
  const article = ARTICLES.has(wordAt(tokens, half ? start + 1 : start) ?? '');
  const place = start + (half ? 1 : 0) + (article ? 1 : 0);
  if (wordAt(tokens, place) === DOZEN) return { value: half ? 6 : 12, end: place + 1 };
  // "A pair of breads".
  const pair = article && wordAt(tokens, place) === 'pair' && wordAt(tokens, place + 1) === 'of';
  if (pair && !half) return { value: 2, end: place + 1 };
  const said = plainNumberAt(tokens, start);
  if (said === undefined || wordAt(tokens, said.end) !== DOZEN) return said;
  return { value: said.value * 12, end: said.end + 1 };
}

interface NumberSaid {
  readonly value: number;
  readonly end: number;
}

/** The number said from `start`, without the dozens. */
function plainNumberAt(tokens: readonly Token[], start: number): NumberSaid | undefined {
  const first = tokens[start];
  if (first === undefined) return undefined;
  if (first.kind === 'digits') return { value: Number(first.text), end: start + 1 };
  if (first.kind !== 'word') return undefined;
  let value = 0;
  let last: NumberPart = 'none';
  let index = start;
  if (ARTICLES.has(first.text) && wordAt(tokens, start + 1) === HUNDRED) {
    value = 100;
    last = 'hundred';
    index = start + 2;
  }
  for (; index < tokens.length; index += 1) {
    const word = wordAt(tokens, index);
    if (word === undefined) break;
    const unit = UNIT_NUMBERS.get(word);
    const teen = TEEN_NUMBERS.get(word);
    const ten = TENS_NUMBERS.get(word);
    if (
      unit !== undefined &&
      (last === 'none' || ((last === 'ten' || last === 'hundred') && unit > 0))
    ) {
      value += unit;
      last = 'unit';
    } else if (teen !== undefined && (last === 'none' || last === 'hundred')) {
      value += teen;
      last = 'teen';
    } else if (ten !== undefined && (last === 'none' || last === 'hundred')) {
      value += ten;
      last = 'ten';
    } else if (word === HUNDRED && last === 'unit' && value > 0 && value < 10) {
      value *= 100;
      last = 'hundred';
    } else if (word === 'and' && last === 'hundred' && continuesNumber(wordAt(tokens, index + 1))) {
      continue;
    } else {
      break;
    }
  }
  return last === 'none' ? undefined : { value, end: index };
}

/**
 * Words after which a count is not one the caller asks for, until the clause ends or a word such
 * as "but" or "instead" ends the exclusion: "make it one, not two", "I didn't ask for two". "No"
 * is left out: in "two, no, three" it corrects the count, and three is still asked for.
 */
const COUNT_NEGATIONS: ReadonlySet<string> = new Set(
  [...ITEM_NEGATIONS, ...NEGATIONS].filter((word) => word !== 'no' && word !== 'nothing'),
);

/** Words of time: a number before one is no count ("one moment", "two minutes", "one sec"). */
const TIME_WORDS: ReadonlySet<string> = new Set([
  'moment',
  'moments',
  'sec',
  'secs',
  'second',
  'seconds',
  'minute',
  'minutes',
  'min',
  'mins',
  'hour',
  'hours',
]);

/** True when the words from `index` speak of time: "moment", or "more" and "second". */
export function timeAt(tokens: readonly Token[], index: number): boolean {
  const word = wordAt(tokens, index);
  if (word === undefined) return false;
  if (TIME_WORDS.has(word)) return true;
  return COUNT_FOLLOWERS.has(word) && TIME_WORDS.has(wordAt(tokens, index + 1) ?? '');
}

/** A count the words say, and the token it starts at. */
interface Count {
  readonly value: number;
  readonly start: number;
}

/**
 * The counts the words say, with where each starts. With `asked`, only those the caller asks for:
 * a count a negation reaches, and a time, are left out.
 */
function countsWithPlaces(said: Said, asked: boolean): Count[] {
  const tokens = said.tokens;
  const counts: Count[] = [];
  let negated = false;
  let index = 0;
  while (index < tokens.length) {
    if (tokens[index]?.kind === 'break') {
      negated = false;
      index += 1;
      continue;
    }
    const number = numberAt(tokens, index);
    if (number !== undefined) {
      const size = SIZE_UNITS.has(wordAt(tokens, number.end) ?? '');
      const notAsked = negated || timeAt(tokens, number.end);
      const pronoun =
        number.end === index + 1 && wordAt(tokens, index) === 'one' && isPronounOne(said, index);
      if (!size && !pronoun && !(asked && notAsked)) {
        counts.push({ value: number.value, start: index });
      }
      index = number.end;
      continue;
    }
    const word = wordAt(tokens, index);
    if (word !== undefined) {
      const count = COUNT_WORDS.get(word);
      const next = wordAt(tokens, index + 1);
      if (COUNT_NEGATIONS.has(word)) negated = true;
      else if (NEGATION_ENDS.has(word)) negated = false;
      else if (asked && negated) {
        // A count a negation reaches is not asked for.
      } else if (count !== undefined) {
        counts.push({ value: count, start: index });
      } else if (ARTICLES.has(word) && next !== undefined && said.nouns.has(stem(next))) {
        counts.push({ value: 1, start: index });
      }
    }
    index += 1;
  }
  return counts;
}

/**
 * The counts the caller asks for, in order: numbers in digits or words, compound ones included
 * ("ninety-eight", "a hundred and fifty"), "another", "a single", "a dozen", and "a" or "an"
 * before the noun of an item or unit ("take a packet off"). These are no count:
 * - a number before a unit of size ("200 g") or of time ("one moment", "two minutes");
 * - "one" that stands for an item ("the instant one", "that one");
 * - a count a negation reaches ("make it one, not two", "I didn't ask for two").
 */
export function countsIn(said: Said): number[] {
  return countsWithPlaces(said, true).map((count) => count.value);
}

/** True when the words say any number as a count, one a negation reaches or a time included. */
const hasCount = (said: Said): boolean => countsWithPlaces(said, false).length > 0;

/**
 * True when the words say the quantity that should remain as "to" and a count: "reduce it to
 * one", "take it down to one", "change it to two".
 */
function statesTarget(said: Said): boolean {
  return countsWithPlaces(said, false).some(
    (count) => wordAt(said.tokens, count.start - 1) === 'to',
  );
}

/** The words ask for a quantity to change or be set: "one fewer", "make it", "take some off". */
export function hasQuantityChangeCue(said: Said): boolean {
  return hasAny(said, QUANTITY_CHANGE_WORDS);
}

/** For each word of a clause, whether a negation before it reaches it: "I don't want one more". */
function reachedByNegation(words: readonly string[]): boolean[] {
  let negated = false;
  return words.map((word) => {
    if (NEGATIONS.has(word)) negated = true;
    else if (NEGATION_ENDS.has(word)) negated = false;
    return negated;
  });
}

/**
 * True when the word at `at` of a clause makes it tell of something (see `STATEMENT_WORDS`).
 * "Have" does so only after someone who tells ("I have one more", "you have one extra", but not
 * "can I have one more"), and "be" only when no "to" stands before it ("I want it to be one
 * less").
 */
function statesAt(words: readonly string[], at: number): boolean {
  const word = words[at] ?? '';
  if (word === 'have') {
    const before = placeBefore(words, at);
    const you = words[before] === 'you' && !MODALS.has(words[before - 1] ?? '');
    return you || toldBySubject(words, before);
  }
  if (word === 'be') return wordBefore(words, at) !== 'to';
  return STATEMENT_WORDS.has(word);
}

/**
 * True when one clause asks for a change by an amount now. Only its words before one that stops a
 * task verb count (see `isBarrier`), and none that a negation reaches. It does with a verb such as
 * "add" or "reduce" that asks for it now, or, when nothing in it tells of something done or so
 * (see `toldAtStart`, `statesAt`, `asksForTask`), with "more", "less", "fewer", "extra",
 * "another", "plus" or "minus", or with "off", "back", "up", "down" or "out" and a count. "One
 * fewer", "two more, please", "I want one more", "take one off" and "can you put one back?" ask;
 * "they added one more", "the cashier took one off", "seems like they took one off", "there's one
 * extra", "they knocked one off" and "I don't want one more" do not.
 */
function asksByAmount(said: Said, words: readonly string[]): boolean {
  const end = askingLength(words);
  const reached = reachedByNegation(words);
  const free = (index: number): boolean => index < end && reached[index] !== true;
  const tells =
    toldAtStart(words) ||
    words.some(
      (word, index) =>
        index <= end &&
        (statesAt(words, index) ||
          ((CHANGE_VERBS.has(word) || OTHER_TASK_VERBS.has(word)) && !asksForTask(words, index))),
    );
  const freeWord = (set: ReadonlySet<string>): boolean =>
    words.some((word, index) => set.has(word) && free(index));
  if (!tells && freeWord(COMPARATIVE_WORDS)) return true;
  if (statesTarget(said)) return false;
  const verb = words.some(
    (word, index) => RELATIVE_VERBS.has(word) && free(index) && asksForTask(words, index),
  );
  if (verb) return true;
  return !tells && freeWord(RELATIVE_PARTICLES) && hasCount(said);
}

/** What "some", "few" and "half" say of something other than goods: "some other time", "half price". */
const NOT_OF_GOODS: ReadonlySet<string> = new Set([
  ...['other', 'time', 'day', 'days', 'reason', 'mistake', 'error', 'problem', 'people', 'friends'],
  ...['guests', 'kind', 'sort', 'place', 'shop', 'price', 'rate', 'weeks', 'months', 'hours'],
  ...['likely', 'later', 'late', 'early', 'heavy', 'expensive', 'dear', 'costly', 'much'],
]);

/** The words give an amount that is not a count: "some", "a few", "a bit", not "half a dozen". */
export function hasIndefiniteAmount({ tokens }: Said): boolean {
  return tokens.some(({ kind, text }, index) => {
    if (kind !== 'word' || !INDEFINITE_WORDS.has(text)) return false;
    if (numberAt(tokens, index) !== undefined) return false;
    const before = wordAt(tokens, index - 1) ?? '';
    // "At most two", "the whole lot", "that little bag".
    if (text === 'most' && before === 'at') return false;
    if (text === 'lot' && (before === 'whole' || before === 'the')) return false;
    // "Every bit counts", "every little bit of it".
    if (before === 'every' || wordAt(tokens, index - 2) === 'every') return false;
    if (text === 'little' && !ARTICLES.has(before) && before !== 'very') return false;
    return !NOT_OF_GOODS.has(wordAt(tokens, index + 1) ?? '') && !timeAt(tokens, index + 1);
  });
}

/** The words, or the text they came from, speak of money or a price. */
export function speaksOfPrice(said: Said): boolean {
  return hasAny(said, PRICE_WORDS) || MONEY_SIGN.test(said.text);
}
