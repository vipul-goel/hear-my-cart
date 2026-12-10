import {
  MIN_QUANTITY,
  type Intent,
  type Quantity,
  type ReviewSubject,
} from '@hear-my-cart/contracts';

import { REDACTION_MARKER } from '../../../ai/index.js';
import type { ItemId } from './items.js';
import type { Pending } from './refs.js';
import {
  DISCOUNT_NOUNS,
  PRICE_NOUNS,
  affirms,
  bestItems,
  numberAt,
  ordinalChoice,
  readWords,
  stem,
  type ItemWords,
  type Said,
  type Token,
} from './words.js';

/*
 * The closed lists of words that can lead to a change. The model only proposes. A change is
 * drafted only when the caller's own words take one of the request forms below, or, as the answer
 * to the call's own question, one of the answer forms, and the proposal is exactly what that form
 * asks for: a change of a kind the form allows, for the item its words name (or the item the call
 * remembers, for a pronoun, an ordinal or an answer), with the count the form says. For a change
 * by an amount the form gives the amount and the application computes the target. Any other words
 * draft nothing, whatever the model proposes: the caller hears the recovery prompt.
 *
 * A form is matched against the whole utterance as the model received it, after the filler words
 * listed here and the closing mark; it never matches part of an utterance, text the redaction
 * removed matches no form, and words the length limit cut make no change. Nothing here is logged,
 * spoken or sent anywhere.
 */

/** Where a form gives the item a change is for. */
export type ItemSlot =
  /** Named in its words: "remove the bread", "take one coffee off". */
  | 'named'
  /** By a pronoun or an ordinal: "remove it", "the second one". The call's memory gives it. */
  | 'pronoun'
  /** Not at all: "one fewer", "take one off". The call's memory gives it. */
  | 'none';

/** What a request form asks for. */
export type Ask =
  /** The item to go: "remove the bread". With `both`, only a line of two: "remove both coffees". */
  | { readonly kind: 'removal'; readonly both: boolean }
  /**
   * A count taken away: "remove one coffee". One fewer for each, or the whole line when the count
   * is all of it.
   */
  | { readonly kind: 'takeAway'; readonly count: number }
  /** A change by an amount: "one fewer" is -1, "add one more" is 1. */
  | { readonly kind: 'by'; readonly delta: number }
  /** The quantity that should remain: "make it one". Zero is a removal. */
  | { readonly kind: 'to'; readonly quantity: number }
  /** A review: "check the bread price", "can they check the rice discount?". */
  | { readonly kind: 'review'; readonly subject: ReviewSubject }
  /**
   * An amount that is not a count ("take some of the coffee off"): no change by itself; only a
   * count said as the answer to "How many should remain?" completes it.
   */
  | { readonly kind: 'howMany' };

/** A request form the words take. */
export interface RequestReading {
  /** The form, as `REQUEST_FORMS` or `WHOLE_FORMS` names it: "remove ITEM", "COUNT fewer". */
  readonly form: string;
  /** The words around it that still ask for it, as `WRAPPERS` names them; 'none' for a whole form. */
  readonly wrapper: string;
  /** Passed on to the cashier: "ask them to make it one". */
  readonly relayed: boolean;
  readonly ask: Ask;
  readonly item: ItemSlot;
}

/** An answer form the words take. */
export type AnswerReading =
  /** A count, as the answer to "How many should remain?": "One.", "None.", "Just two." */
  | { readonly form: 'count'; readonly count: number }
  /** An item named, as the answer to "Which ... do you mean?": "The instant one." */
  | { readonly form: 'item' }
  /** An item chosen by its place among those offered: "The second one." */
  | { readonly form: 'ordinal' }
  /** Yes, as the answer to "Do you mean ...?": "Yes.", "Yes, that one.", "That's right." */
  | { readonly form: 'yes' };

/* ------------------------------------------------------------------------------------------ *
 * Filler words
 * ------------------------------------------------------------------------------------------ */

/** Words said before a request that leave it a request: "okay, remove the bread". */
const REQUEST_LEADS: ReadonlySet<string> = new Set([
  'um',
  'umm',
  'uh',
  'uhh',
  'er',
  'erm',
  'hmm',
  'oh',
  'ok',
  'okay',
  'alright',
  'well',
  'so',
  'sorry',
  'also',
  'and',
  'actually',
  'now',
  'then',
  'please',
  'just',
  'yes',
  'yeah',
]);

/** Words said before an answer: "um, the instant one". */
const ANSWER_LEADS: ReadonlySet<string> = new Set([
  'um',
  'umm',
  'uh',
  'uhh',
  'er',
  'erm',
  'hmm',
  'oh',
  'ok',
  'okay',
  'well',
  'so',
  'sorry',
]);

/** Words said after a request or an answer: "remove the bread, please", "one more if possible". */
const TRAILS: readonly (readonly string[])[] = [
  ['please'],
  ['thanks'],
  ['thank', 'you'],
  ['if', 'possible'],
];

/** Marks that close a sentence. Said anywhere but at the end, they leave two sentences. */
const CLOSING_MARKS: ReadonlySet<string> = new Set(['.', '!', '?']);
const COMMA: ReadonlySet<string> = new Set([',']);
/**
 * Marks that may follow a filler word said first, or the yes before an answer: a comma, or a full
 * stop, as speech recognition may write a pause ("Okay. Remove the bread.").
 */
const PAUSE_MARKS: ReadonlySet<string> = new Set([',', '.']);

function isMark(token: Token | undefined, marks: ReadonlySet<string>): boolean {
  return token?.kind === 'break' && marks.has(token.text);
}

function endsWith(tokens: readonly Token[], end: number, phrase: readonly string[]): boolean {
  const start = end - phrase.length;
  return (
    start >= 0 &&
    phrase.every((part, index) => {
      const token = tokens[start + index];
      return token?.kind === 'word' && token.text === part;
    })
  );
}

/**
 * The words a form must match: the utterance without the filler words said before it (each alone,
 * or followed by a comma or a full stop) and after it (each with or without a comma), and without
 * its closing marks. Null when the redaction removed any of it, when nothing is left, or, for an
 * answer (`questions` false), when it ends with a question mark: "One?" asks back, it does not
 * answer.
 */
function coreOf(
  said: Said,
  leads: ReadonlySet<string>,
  questions: boolean,
): readonly Token[] | null {
  if (said.text.includes(REDACTION_MARKER)) return null;
  const tokens = said.tokens;
  let start = 0;
  let end = tokens.length;
  for (let trimmed = true; trimmed;) {
    trimmed = false;
    while (end > start && isMark(tokens[end - 1], CLOSING_MARKS)) {
      if (!questions && tokens[end - 1]?.text === '?') return null;
      end -= 1;
      trimmed = true;
    }
    const trail = TRAILS.find(
      (phrase) => end - phrase.length >= start && endsWith(tokens, end, phrase),
    );
    if (trail !== undefined) {
      end -= trail.length;
      if (end > start && isMark(tokens[end - 1], COMMA)) end -= 1;
      trimmed = true;
    }
  }
  while (start < end) {
    const token = tokens[start];
    if (token?.kind !== 'word' || !leads.has(token.text)) break;
    start += 1;
    if (start < end && isMark(tokens[start], PAUSE_MARKS)) start += 1;
  }
  return start < end ? tokens.slice(start, end) : null;
}

/* ------------------------------------------------------------------------------------------ *
 * Matching
 * ------------------------------------------------------------------------------------------ */

/** What a form is matched against. */
interface Input {
  readonly tokens: readonly Token[];
  /** Every word that may name an item or its unit, as a singular. */
  readonly itemStems: ReadonlySet<string>;
}

/** What a form has found in the words so far. */
interface Slots {
  readonly item: ItemSlot;
  /** The count the form says, when it says one. */
  readonly count: number | null;
  /**
   * The verb asks for a change only of an item its words name: "drop it" may mean "never mind",
   * "drop the bread" may not.
   */
  readonly nameNeeded: boolean;
}

interface Match {
  readonly end: number;
  readonly slots: Slots;
}

/** One part of a form: every way it can match the words from `at`. */
type Step = (input: Input, at: number, slots: Slots) => readonly Match[];

const START: Slots = { item: 'none', count: null, nameNeeded: false };

const nothing: Step = (_input, at, slots) => [{ end: at, slots }];

/** One word, any of `options`. */
function word(...options: readonly string[]): Step {
  const set = new Set(options);
  return (input, at, slots) => {
    const token = input.tokens[at];
    return token?.kind === 'word' && set.has(token.text) ? [{ end: at + 1, slots }] : [];
  };
}

/** No word at all, where the next word is none of `options`. */
function notBefore(...options: readonly string[]): Step {
  const set = new Set(options);
  return (input, at, slots) => {
    const token = input.tokens[at];
    return token?.kind === 'word' && set.has(token.text) ? [] : [{ end: at, slots }];
  };
}

/** One mark, any of `marks`. */
function mark(marks: ReadonlySet<string>): Step {
  return (input, at, slots) => (isMark(input.tokens[at], marks) ? [{ end: at + 1, slots }] : []);
}

/** A comma. */
const comma = mark(COMMA);
/** A comma or a full stop: a pause. */
const pause = mark(PAUSE_MARKS);

function seq(...steps: readonly Step[]): Step {
  return (input, at, slots) =>
    steps.reduce<readonly Match[]>(
      (matches, step) => matches.flatMap((match) => step(input, match.end, match.slots)),
      [{ end: at, slots }],
    );
}

/** The words of `text`, in order: "the cashier". */
function phrase(text: string): Step {
  return seq(...text.split(' ').map((part) => word(part)));
}

function either(...steps: readonly Step[]): Step {
  return (input, at, slots) => steps.flatMap((step) => step(input, at, slots));
}

function maybe(step: Step): Step {
  return either(nothing, step);
}

/** `step`, then any number of `step` again, each after `between`. */
function oneOrMore(step: Step, between: Step): Step {
  const again = seq(between, step);
  return (input, at, slots) => {
    const all: Match[] = [];
    let frontier = step(input, at, slots);
    while (frontier.length > 0) {
      all.push(...frontier);
      frontier = frontier.flatMap((match) => again(input, match.end, match.slots));
    }
    return all;
  };
}

function setting(step: Step, update: (slots: Slots) => Slots): Step {
  return (input, at, slots) =>
    step(input, at, slots).map((match) => ({ end: match.end, slots: update(match.slots) }));
}

const byPronoun = (slots: Slots): Slots => ({ ...slots, item: 'pronoun' });
const needsName = (slots: Slots): Slots => ({ ...slots, nameNeeded: true });

/** Verbs said with -ing after "would you mind", and their plain form. */
const PLAIN_FORMS: ReadonlyMap<string, string> = new Map([
  ['removing', 'remove'],
  ['deleting', 'delete'],
  ['dropping', 'drop'],
  ['taking', 'take'],
  ['making', 'make'],
  ['setting', 'set'],
  ['changing', 'change'],
  ['reducing', 'reduce'],
  ['increasing', 'increase'],
  ['decreasing', 'decrease'],
  ['lowering', 'lower'],
  ['raising', 'raise'],
  ['adding', 'add'],
  ['checking', 'check'],
  ['reviewing', 'review'],
  ['asking', 'ask'],
  ['telling', 'tell'],
]);

/** `step` with its first verb said with -ing: "removing the bread" as "remove the bread". */
function saidWithIng(step: Step): Step {
  return (input, at, slots) => {
    const token = input.tokens[at];
    const plain = token?.kind === 'word' ? PLAIN_FORMS.get(token.text) : undefined;
    if (plain === undefined) return [];
    const tokens = input.tokens.with(at, { kind: 'word', text: plain });
    return step({ ...input, tokens }, at, slots);
  };
}

/** The ways `step` matches every word of the input. */
function wholeMatches(step: Step, input: Input): readonly Slots[] {
  return step(input, 0, START)
    .filter((match) => match.end === input.tokens.length)
    .map((match) => match.slots);
}

/* ------------------------------------------------------------------------------------------ *
 * Items and counts
 * ------------------------------------------------------------------------------------------ */

function isItemWord(input: Input, at: number): boolean {
  const token = input.tokens[at];
  return token?.kind === 'word' && input.itemStems.has(stem(token.text));
}

/** One or more words of an item's name or unit: "bread", "instant coffee", "packets". */
const nouns: Step = (input, at, slots) => {
  const matches: Match[] = [];
  for (let end = at; isItemWord(input, end); end += 1) {
    matches.push({ end: end + 1, slots: { ...slots, item: 'named' } });
  }
  return matches;
};

const DETERMINER = word('the', 'my', 'that', 'this', 'these', 'those');
const ORDINAL = word('first', 'second', 'third', 'fourth', 'fifth', 'last');

/** An item named: "the bread", "coffee", "the instant one", "the packet of tea". */
const NAMED = seq(
  maybe(DETERMINER),
  nouns,
  maybe(seq(word('of'), maybe(DETERMINER), nouns)),
  maybe(word('one', 'ones')),
);

/** An item the call remembers: "it", "them", "that one", "the second one". */
const PRONOUN = setting(
  either(
    word('it', 'them', 'that', 'this', 'these', 'those'),
    seq(word('that', 'this'), word('one')),
    seq(word('the'), ORDINAL, maybe(word('one'))),
  ),
  byPronoun,
);

/** The item of a form: named, or one the call remembers. */
const ITEM = either(NAMED, PRONOUN);

/** "Its", before a price or a discount: of an item the call remembers. */
const ITS = setting(word('its'), byPronoun);

/** A number from `least` up, in digits or words ("one", "2", "ninety-eight"), as the count. */
function number(least: number): Step {
  return (input, at, slots) => {
    const found = numberAt(input.tokens, at);
    return found !== undefined && found.value >= least
      ? [{ end: found.end, slots: { ...slots, count: found.value } }]
      : [];
  };
}

/** A number that is not the count: the "from" of "from two to one", an amount of money. */
const OTHER_NUMBER: Step = (input, at, slots) => {
  const found = numberAt(input.tokens, at);
  return found === undefined ? [] : [{ end: found.end, slots }];
};

/** "A" or "an" before the noun of an item: a count of one, as in "take a packet off". */
const ARTICLE_ONE: Step = (input, at, slots) => {
  const token = input.tokens[at];
  const article = token?.kind === 'word' && (token.text === 'a' || token.text === 'an');
  return article && isItemWord(input, at + 1)
    ? [{ end: at + 1, slots: { ...slots, count: 1 } }]
    : [];
};

/** A count of one or more: "one", "2", "a" before a noun. */
const COUNT = either(number(1), ARTICLE_ONE);

/** The quantity that should remain: a number from zero, or "none". */
const TARGET = either(
  number(MIN_QUANTITY),
  setting(word('none'), (slots) => ({ ...slots, count: MIN_QUANTITY })),
);

/** What a count is of, said after it: "coffee", "packets of coffee", "of the coffees", "of them". */
const COUNTED = either(
  seq(nouns, maybe(seq(word('of'), maybe(DETERMINER), nouns))),
  seq(
    word('of'),
    either(seq(maybe(DETERMINER), nouns), setting(word('them', 'those', 'these'), byPronoun)),
  ),
);

/** An amount that is not a count: "some", "half", "most", "a few", "a bit". */
const SOME = either(
  word('some', 'half', 'most', 'several'),
  seq(word('a'), word('few', 'bit', 'little', 'couple')),
);

/** An amount of money: "eighty rupees", "₹80", "rs 80". */
const AMOUNT = either(
  seq(word('₹', 'rs', 'inr'), OTHER_NUMBER),
  seq(OTHER_NUMBER, word('rupee', 'rupees', 'rs', 'inr')),
);

/* ------------------------------------------------------------------------------------------ *
 * Request forms
 * ------------------------------------------------------------------------------------------ */

/** "Drop" removes only an item its words name: "drop it" may mean "never mind". */
const REMOVE = either(word('remove', 'delete'), setting(word('drop'), needsName));
const TAKE = word('take');
const AWAY = word('off', 'out');
const SET = word('make', 'set');
const CHANGE = word('change', 'reduce', 'increase', 'decrease', 'lower', 'raise');
const FEWER = word('fewer', 'less');
const MORE = word('more');
/**
 * Said after "add" and a count: "more", or "extra" ("add one extra coffee"). Without "add", "one
 * extra" may mean one too many on the bill.
 */
const ADDED = word('more', 'extra');
const CHECK = word('check', 'review');
const PRICE = word(...PRICE_NOUNS);
const DISCOUNT = word(...DISCOUNT_NOUNS);
const OF_ITEM = seq(maybe(word('of')), ITEM);

/** One form: its name, its words, and what it asks for once matched. */
interface Form {
  readonly name: string;
  readonly steps: Step;
  /** What the form asks for, from what it found; null when it found no count it needs. */
  readonly ask: (slots: Slots) => Ask | null;
}

const REMOVAL: Ask = Object.freeze({ kind: 'removal', both: false });
const BOTH: Ask = Object.freeze({ kind: 'removal', both: true });
const HOW_MANY: Ask = Object.freeze({ kind: 'howMany' });

const removal = (): Ask => REMOVAL;
const both = (): Ask => BOTH;
const howMany = (): Ask => HOW_MANY;
const takeAway = ({ count }: Slots): Ask | null =>
  count === null ? null : { kind: 'takeAway', count };
const fewer = ({ count }: Slots): Ask | null =>
  count === null ? null : { kind: 'by', delta: -count };
const more = ({ count }: Slots): Ask | null =>
  count === null ? null : { kind: 'by', delta: count };
const toCount = ({ count }: Slots): Ask | null =>
  count === null ? null : { kind: 'to', quantity: count };
const review = (subject: ReviewSubject) => (): Ask => ({ kind: 'review', subject });

/**
 * The request forms, said as a command. Each may also be said inside one of the `WRAPPERS`
 * ("could you ...", "ask them to ..."). ITEM is an item named or one the call remembers ("the
 * bread", "it", "the instant one"); COUNT is a count the caller says.
 */
export const REQUEST_FORMS: readonly Form[] = [
  // The item to go.
  { name: 'remove ITEM', steps: seq(REMOVE, ITEM), ask: removal },
  { name: 'remove all of ITEM', steps: seq(REMOVE, word('all'), OF_ITEM), ask: removal },
  { name: 'remove both', steps: seq(REMOVE, word('both'), maybe(OF_ITEM)), ask: both },
  {
    name: 'take ITEM off',
    steps: either(seq(TAKE, ITEM, AWAY), seq(TAKE, AWAY, ITEM)),
    ask: removal,
  },
  {
    name: 'take all of ITEM off',
    steps: either(seq(TAKE, word('all'), OF_ITEM, AWAY), seq(TAKE, AWAY, word('all'), OF_ITEM)),
    ask: removal,
  },
  {
    name: 'take both off',
    steps: either(
      seq(TAKE, word('both'), maybe(OF_ITEM), AWAY),
      seq(TAKE, AWAY, word('both'), maybe(OF_ITEM)),
    ),
    ask: both,
  },
  // A count taken away.
  { name: 'remove COUNT', steps: seq(REMOVE, COUNT, maybe(COUNTED)), ask: takeAway },
  {
    name: 'take COUNT off',
    steps: either(seq(TAKE, COUNT, maybe(COUNTED), AWAY), seq(TAKE, AWAY, COUNT, maybe(COUNTED))),
    ask: fewer,
  },
  // The quantity that should remain.
  {
    name: 'make ITEM COUNT',
    steps: seq(SET, ITEM, maybe(word('to')), TARGET, maybe(nouns)),
    ask: toCount,
  },
  {
    name: 'change ITEM to COUNT',
    steps: seq(CHANGE, ITEM, word('to'), TARGET, maybe(nouns)),
    ask: toCount,
  },
  {
    name: 'change ITEM from COUNT to COUNT',
    steps: seq(
      either(CHANGE, word('set')),
      ITEM,
      word('from'),
      OTHER_NUMBER,
      word('to'),
      TARGET,
      maybe(nouns),
    ),
    ask: toCount,
  },
  // A change by an amount.
  { name: 'COUNT fewer', steps: seq(COUNT, FEWER, maybe(COUNTED)), ask: fewer },
  { name: 'COUNT more', steps: seq(COUNT, MORE, maybe(COUNTED)), ask: more },
  { name: 'add COUNT', steps: seq(word('add'), COUNT, maybe(ADDED), maybe(COUNTED)), ask: more },
  {
    name: 'add another',
    steps: seq(
      word('add'),
      setting(word('another'), (slots) => ({ ...slots, count: 1 })),
      maybe(either(word('one'), nouns)),
    ),
    ask: more,
  },
  {
    name: 'reduce ITEM by COUNT',
    steps: seq(word('reduce', 'decrease', 'lower'), ITEM, word('by'), COUNT),
    ask: fewer,
  },
  {
    name: 'increase ITEM by COUNT',
    steps: seq(word('increase', 'raise'), ITEM, word('by'), COUNT),
    ask: more,
  },
  // A review, always of an item the words refer to: named, or "its", "it", "that one". A price or a
  // discount with no item ("check the discounts") asks for none: it may be about the whole bill.
  {
    name: 'check ITEM price',
    steps: seq(CHECK, either(NAMED, ITS), PRICE),
    ask: review('price'),
  },
  {
    name: 'check the price of ITEM',
    steps: seq(CHECK, maybe(word('the')), PRICE, word('of', 'for'), ITEM),
    ask: review('price'),
  },
  {
    name: 'check ITEM discount',
    steps: seq(CHECK, either(NAMED, ITS), DISCOUNT),
    ask: review('discount'),
  },
  {
    name: 'check the discount on ITEM',
    steps: seq(CHECK, maybe(word('the')), DISCOUNT, word('on', 'for', 'of'), ITEM),
    ask: review('discount'),
  },
  {
    name: 'make ITEM AMOUNT',
    steps: seq(SET, ITEM, maybe(word('to')), AMOUNT),
    ask: review('price'),
  },
  // An amount that is not a count: only the answer to "How many should remain?" completes it.
  {
    name: 'take some of ITEM off',
    steps: either(seq(TAKE, SOME, maybe(OF_ITEM), AWAY), seq(TAKE, AWAY, SOME, maybe(OF_ITEM))),
    ask: howMany,
  },
  { name: 'remove some of ITEM', steps: seq(REMOVE, SOME, maybe(OF_ITEM)), ask: howMany },
  { name: 'change ITEM', steps: seq(CHANGE, ITEM), ask: howMany },
  {
    name: 'add more ITEM',
    steps: seq(word('add'), word('more', 'some'), maybe(COUNTED)),
    ask: howMany,
  },
];

/** "Them" or "the cashier": who a request is passed on to. */
const CASHIER = either(word('them'), phrase('the cashier'));

/** A wish: "I want", "I'd like", "we need". */
const WISH = either(
  phrase('i want'),
  phrase("i'd like"),
  phrase('i would like'),
  phrase('i need'),
  phrase('we want'),
  phrase("we'd like"),
  phrase('we would like'),
  phrase('we need'),
);

/** A modal and someone who can make a change: "can you", "could they", "will the cashier". */
const MODAL_ASKING = seq(
  word('can', 'could', 'will', 'would'),
  either(word('you', 'they', 'someone', 'somebody'), phrase('the cashier')),
);

/** Verbs whose past form is the same word: "you set it to one" may tell of a change made. */
const SAME_IN_THE_PAST = ['set', 'put', 'cut'] as const;

/** Passing a request on: "ask them to", "tell the cashier to". Said after any wrapper but "I want". */
const RELAY = seq(word('ask', 'tell'), CASHIER, word('to'));

/** Words said around a request form that still ask for it. */
interface Wrapper {
  readonly name: string;
  readonly before: Step;
  /** The verb after it is said with -ing: "would you mind removing the bread?". */
  readonly ing: boolean;
  /**
   * It may wrap a review: the words are a command, or name someone other than the caller who can
   * check a price or a discount for them. "Can I check the price?" or "I want to check the price"
   * asks to find out a fact.
   */
  readonly reviews: boolean;
  /** The only forms it may wrap; every form when absent. */
  readonly only?: readonly string[];
}

/**
 * The words that may be said around a request form: a request phrased as a question to someone who
 * can make the change, or as a wish. Every one names who is asked, or, for a change and never for
 * a review, says "I" or "we": so "could they have removed it?", "did they remove it?", "was it
 * removed?", "would it be cheaper to remove it?" and "can I check the price?" are no request.
 */
export const WRAPPERS: readonly Wrapper[] = [
  { name: 'plain', before: nothing, ing: false, reviews: true },
  {
    name: 'can you',
    before: seq(MODAL_ASKING, maybe(word('please'))),
    ing: false,
    reviews: true,
  },
  {
    name: 'can I',
    before: seq(word('can', 'could'), word('i', 'we'), maybe(word('please'))),
    ing: false,
    reviews: false,
  },
  {
    name: 'would you mind',
    before: seq(word('would', 'do'), word('you'), word('mind')),
    ing: true,
    reviews: true,
  },
  {
    name: 'if you could',
    before: seq(
      word('if'),
      either(word('you', 'they'), phrase('the cashier')),
      word('could', 'can', 'would'),
    ),
    ing: false,
    reviews: true,
  },
  {
    name: 'you',
    before: seq(word('you'), notBefore(...SAME_IN_THE_PAST)),
    ing: false,
    reviews: true,
  },
  { name: 'have them', before: seq(word('have', 'let'), CASHIER), ing: false, reviews: true },
  {
    name: 'get them to',
    before: seq(word('get'), CASHIER, word('to')),
    ing: false,
    reviews: true,
  },
  {
    name: 'I want them to',
    before: seq(WISH, either(word('you'), CASHIER), word('to')),
    ing: false,
    reviews: true,
  },
  { name: 'I want to', before: seq(WISH, word('to')), ing: false, reviews: false },
  {
    name: 'I want',
    before: WISH,
    ing: false,
    reviews: false,
    only: ['COUNT fewer', 'COUNT more'],
  },
];

/** Gone from the bill: "removed", "taken off". "Dropped" only of an item named. */
const GONE = either(
  word('removed', 'deleted'),
  setting(word('dropped'), needsName),
  seq(word('taken'), AWAY),
);

/** Reviewed: "reviewed", "checked". */
const REVIEWED = word('reviewed', 'checked');

/** Asking for a review by its name: "ask for the", "ask them for a", "ask the cashier for the". */
const ASK_FOR = seq(word('ask'), maybe(CASHIER), word('for'), word('a', 'the'));
const REVIEW = word('review');
/** Who a review is of, said after it: "of the rice", "for the tea", "on the rice". */
const REVIEW_OF = seq(word('of', 'for', 'on'), NAMED);

/**
 * Requests said whole, in no wrapper: a wish or a need for the item to go, a wish for the price or
 * the discount of an item named to be reviewed ("I want the rice discount reviewed"), or asking
 * for that review by its name ("ask for the rice discount review").
 */
export const WHOLE_FORMS: readonly Form[] = [
  { name: 'I want ITEM removed', steps: seq(WISH, ITEM, GONE), ask: removal },
  { name: 'have ITEM removed', steps: seq(word('have', 'get'), ITEM, GONE), ask: removal },
  {
    name: 'ITEM needs removing',
    steps: seq(
      ITEM,
      word('needs', 'need'),
      either(word('removing', 'deleting'), seq(word('taking'), AWAY), seq(phrase('to be'), GONE)),
    ),
    ask: removal,
  },
  {
    name: 'I want ITEM price reviewed',
    steps: seq(WISH, NAMED, PRICE, REVIEWED),
    ask: review('price'),
  },
  {
    name: 'I want ITEM discount reviewed',
    steps: seq(WISH, NAMED, DISCOUNT, REVIEWED),
    ask: review('discount'),
  },
  {
    name: 'ask for the ITEM price review',
    steps: either(seq(ASK_FOR, NAMED, PRICE, REVIEW), seq(ASK_FOR, PRICE, REVIEW, REVIEW_OF)),
    ask: review('price'),
  },
  {
    name: 'ask for the ITEM discount review',
    steps: either(seq(ASK_FOR, NAMED, DISCOUNT, REVIEW), seq(ASK_FOR, DISCOUNT, REVIEW, REVIEW_OF)),
    ask: review('discount'),
  },
];

/** Every word that may name an item or its unit in the catalog, as singulars. */
function itemStemsOf(items: readonly ItemWords[]): ReadonlySet<string> {
  const stems = new Set<string>();
  for (const item of items) {
    for (const name of item.names) stems.add(name);
    for (const unit of item.units) stems.add(unit);
  }
  return stems;
}

function sameAsk(first: Ask, second: Ask): boolean {
  return JSON.stringify(first) === JSON.stringify(second);
}

/**
 * What a whole form is wrapped in: nothing. It may ask for a review, as "I want the rice discount
 * reviewed" asks someone else to review it.
 */
const WHOLE: Wrapper = { name: 'none', before: nothing, ing: false, reviews: true };

/**
 * The request form the words take, with what it asks for and where its item is; null when they
 * take none, or when they can be read as two forms that ask for different things. A reading counts
 * only when its verb has the item it needs ("drop the bread", never "drop it") and when its wrapper
 * may ask for what the form asks: no one is asked to review by "can I" or "I want to".
 */
export function readRequest(said: Said, items: readonly ItemWords[]): RequestReading | null {
  const tokens = coreOf(said, REQUEST_LEADS, true);
  if (tokens === null) return null;
  const input: Input = { tokens, itemStems: itemStemsOf(items) };
  const readings: RequestReading[] = [];
  const read = (form: Form, wrapper: Wrapper, relayed: boolean, steps: Step): void => {
    for (const slots of wholeMatches(steps, input)) {
      if (slots.nameNeeded && slots.item !== 'named') continue;
      const ask = form.ask(slots);
      if (ask === null || (ask.kind === 'review' && !wrapper.reviews)) continue;
      readings.push({ form: form.name, wrapper: wrapper.name, relayed, ask, item: slots.item });
    }
  };
  for (const form of WHOLE_FORMS) read(form, WHOLE, false, form.steps);
  for (const wrapper of WRAPPERS) {
    const after = (steps: Step): Step =>
      seq(wrapper.before, wrapper.ing ? saidWithIng(steps) : steps);
    for (const form of REQUEST_FORMS) {
      if (wrapper.only !== undefined && !wrapper.only.includes(form.name)) continue;
      read(form, wrapper, false, after(form.steps));
      if (wrapper.only === undefined) read(form, wrapper, true, after(seq(RELAY, form.steps)));
    }
  }
  const [first] = readings;
  if (first === undefined) return null;
  const agreed = readings.every(
    (reading) => reading.item === first.item && sameAsk(reading.ask, first.ask),
  );
  return agreed ? first : null;
}

/* ------------------------------------------------------------------------------------------ *
 * Answer forms
 * ------------------------------------------------------------------------------------------ */

/**
 * A count, as the answer to "How many should remain?", with the words that may lead it: "One.",
 * "Two packets.", "None.", "Just one.", "Keep one.", "Leave two coffees."
 */
const COUNT_ANSWER = seq(
  maybe(word('keep', 'leave')),
  maybe(word('just', 'only')),
  either(
    seq(number(MIN_QUANTITY), maybe(COUNTED)),
    setting(word('none'), (slots) => ({ ...slots, count: MIN_QUANTITY })),
  ),
);

/** One part of a yes: "yes", "that one", "that's right". */
const YES = either(
  word('yes', 'yeah', 'yep', 'yup', 'correct', 'right', 'exactly', 'sure', 'please'),
  phrase('that one'),
  phrase('this one'),
  phrase("that's it"),
  phrase("that's right"),
  phrase("that's the one"),
  phrase('it is'),
  phrase('i do'),
);

/** Yes, as the answer to "Do you mean ...?": "Yes.", "Yes, that one.", "That's right." */
const YES_ANSWER = oneOrMore(YES, maybe(comma));

/**
 * An item named, as the answer to "Which ... do you mean?": "The instant one.", "Yes, the rice.",
 * "Yes. The instant one."
 */
const ITEM_ANSWER = seq(maybe(seq(YES, maybe(pause))), NAMED);

/**
 * An item chosen by its place among those offered: "The second one.", "The first.", "Second one."
 * "Second." alone, or "hold on a second", chooses nothing.
 */
const ORDINAL_ANSWER = either(
  seq(word('the'), ORDINAL, maybe(word('one', 'item'))),
  seq(ORDINAL, word('one', 'item')),
);

/**
 * The answer form the words take; null when they take none. An answer never ends with a question
 * mark: "One?" or "The instant one?" asks back.
 */
export function readAnswer(said: Said, items: readonly ItemWords[]): AnswerReading | null {
  const tokens = coreOf(said, ANSWER_LEADS, false);
  if (tokens === null) return null;
  const input: Input = { tokens, itemStems: itemStemsOf(items) };
  const counts = new Set(wholeMatches(COUNT_ANSWER, input).map((slots) => slots.count));
  const [count] = counts;
  if (counts.size === 1 && count !== undefined && count !== null) return { form: 'count', count };
  if (wholeMatches(ORDINAL_ANSWER, input).length > 0) return { form: 'ordinal' };
  if (wholeMatches(ITEM_ANSWER, input).length > 0) return { form: 'item' };
  if (wholeMatches(YES_ANSWER, input).length > 0) return { form: 'yes' };
  return null;
}

/* ------------------------------------------------------------------------------------------ *
 * The check
 * ------------------------------------------------------------------------------------------ */

/** What the caller's words are checked with. */
export interface Hearing {
  /** The utterance as the model received it. */
  readonly said: Said;
  /**
   * False when the length limit cut the utterance the model received: words that were not all
   * read ("remove the bread, no, wait, keep it" cut after "bread") make no change.
   */
  readonly whole: boolean;
  /** Every item the caller may name, those on the bill and those only in the catalog. */
  readonly items: readonly ItemWords[];
  readonly isOnBill: (id: ItemId) => boolean;
  /** The call's question this utterance may answer, if one is open. */
  readonly pending: Pending | null;
}

/** A change the model proposed, once every other check has passed. */
export interface ProposedChange {
  readonly intent: Intent;
  /** The item of the line it changes. */
  readonly target: ItemId;
  /** The quantity the line has now. */
  readonly current: Quantity;
}

/** "Both" of one line is a count of two. */
const BOTH_COUNT = 2;

function isRemoval(intent: Intent): boolean {
  return (
    intent.kind === 'removeDraft' ||
    (intent.kind === 'quantityDraft' && intent.absoluteQuantity === MIN_QUANTITY)
  );
}

/** True when the proposal is a change the form's words ask for, with the count they say. */
function askFits(ask: Ask, { intent, current }: ProposedChange): boolean {
  switch (ask.kind) {
    case 'removal':
      return isRemoval(intent) && (!ask.both || current === BOTH_COUNT);
    case 'takeAway':
      return (
        (intent.kind === 'relativeQuantityDraft' && intent.delta === -ask.count) ||
        (isRemoval(intent) && ask.count === current)
      );
    case 'by':
      return intent.kind === 'relativeQuantityDraft' && intent.delta === ask.delta;
    case 'to':
      return ask.quantity === MIN_QUANTITY
        ? isRemoval(intent)
        : intent.kind === 'quantityDraft' && intent.absoluteQuantity === ask.quantity;
    case 'review':
      return intent.kind === 'reviewDraft' && intent.subject === ask.subject;
    case 'howMany':
      return false;
  }
}

/** True when the words name no item at all. */
function namesNothing(hearing: Hearing, said: Said): boolean {
  return bestItems(hearing.items, said.stems).length === 0;
}

/** True when the words name exactly the target: on a tie, an item on the bill wins. */
function namesOnly(hearing: Hearing, said: Said, target: ItemId): boolean {
  const best = bestItems(hearing.items, said.stems);
  const onBill = best.filter(hearing.isOnBill);
  const named = onBill.length > 0 ? onBill : best;
  return named.length === 1 && named[0] === target;
}

/** True when a request form's item is the target: named by its words, or given by the memory. */
function itemFits(hearing: Hearing, item: ItemSlot, target: ItemId): boolean {
  return item === 'named'
    ? namesOnly(hearing, hearing.said, target)
    : namesNothing(hearing, hearing.said);
}

/** True when the answer to "Which ... do you mean?" chooses the target among the items offered. */
function choosesTarget(
  hearing: Hearing,
  answer: AnswerReading,
  pending: Pending,
  target: ItemId,
): boolean {
  const offered = pending.items;
  if (offered.length > 0 && !offered.includes(target)) return false;
  const said = hearing.said;
  switch (answer.form) {
    case 'item':
      return namesOnly(hearing, said, target);
    case 'ordinal': {
      const at = offered.length > 1 ? ordinalChoice(said, offered.length) : undefined;
      return at !== undefined && offered[at] === target && namesNothing(hearing, said);
    }
    case 'yes':
      return offered.length === 1 && affirms(said) && namesNothing(hearing, said);
    case 'count':
      return false;
  }
}

/**
 * True when the caller's words ask for exactly the proposed change, by one of the closed forms:
 * - a request form whose item is the target (named by its words, or, for a pronoun, an ordinal or
 *   no item, given by the memory, the words naming none) and that allows the proposal with its
 *   count (see `askFits`); while "How many should remain?" is open, not a count taken away or
 *   added;
 * - or, while the call's question is open, an answer form that fits that question, to a task whose
 *   own words, kept whole, take a request form (a task kept as asking never does: see
 *   `Pending.asking`):
 *   - after "How many should remain?", a count, which is the quantity that should remain (zero
 *     is a removal), for a task that changes a quantity;
 *   - after "Which ... do you mean?", the item named, chosen by its place, or a yes to "Do you
 *     mean ...?", for the change the task's form asks for with the task's count.
 * Any other words ask for no change, whatever the proposal, and so do words the length limit cut.
 */
export function wordsAskFor(hearing: Hearing, proposed: ProposedChange): boolean {
  if (!hearing.whole) return false;
  const pending = hearing.pending;
  const request = readRequest(hearing.said, hearing.items);
  if (request !== null) {
    // While "How many should remain?" is open, a count taken away or added is no answer: the
    // count could be the one to keep ("remove one", "one fewer").
    const byCount = request.ask.kind === 'takeAway' || request.ask.kind === 'by';
    if (byCount && pending?.kind === 'howManyRemain') return false;
    return itemFits(hearing, request.item, proposed.target) && askFits(request.ask, proposed);
  }
  if (pending === null || pending.asking) return false;
  const answer = readAnswer(hearing.said, hearing.items);
  if (answer === null) return false;
  const taskWords = readWords(pending.taskText, hearing.said.nouns);
  const task = readRequest(taskWords, hearing.items);
  if (task === null) return false;
  switch (pending.kind) {
    case 'howManyRemain':
      return (
        answer.form === 'count' &&
        task.ask.kind !== 'review' &&
        pending.items.includes(proposed.target) &&
        (namesNothing(hearing, hearing.said) ||
          namesOnly(hearing, hearing.said, proposed.target)) &&
        askFits({ kind: 'to', quantity: answer.count }, proposed)
      );
    case 'whichItem': {
      const taskItem =
        task.item !== 'named' ||
        bestItems(hearing.items, taskWords.stems).includes(proposed.target);
      return (
        taskItem &&
        choosesTarget(hearing, answer, pending, proposed.target) &&
        askFits(task.ask, proposed)
      );
    }
  }
}
