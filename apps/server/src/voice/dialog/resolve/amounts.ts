import { AWAY, AWAY_ROOTS, AWAY_VERBS, CHECK_VERBS, NOTHING_LEFT, type Part } from './sentence.js';
import {
  DISCOUNT_SUBJECT,
  MONEY_LEADS,
  MONEY_WORDS,
  PRICE_REVIEW_WORDS,
  SIZE_UNITS,
  hasIndefiniteAmount,
  isPronounOne,
  numberAt,
  readWords,
  stem,
  timeAt,
  type Token,
} from './words.js';

/*
 * What one part of a sentence says of an amount: the numbers in it, and for each whether the words
 * let it be the quantity to keep, the number to take away or the number to add. Beside the numbers
 * it reads what the part wants done: that an item goes, that something is added, that a price is
 * looked at. Every reading here only narrows what a proposal may be.
 */

/** What a number may be: the quantity to keep, the number that goes, or the number that is added. */
export type Way = 'keep' | 'less' | 'more';

/** A number said of a line. */
export interface Amount {
  readonly value: number;
  /** What the words let it be. None for a number that only tells what is there: "from two". */
  readonly ways: readonly Way[];
  /** The words leave this number out: "not two". */
  readonly negated: boolean;
  /** It is only the "a" of "a coffee". It counts when no other number is said. */
  readonly article: boolean;
  /** It says how many there are, and not how many are wanted: "one of the two", "from two". */
  readonly describes: boolean;
  /**
   * It stands in words with no verb, and none of them says which way it is meant: "one, please".
   * Beside a request it is meant the way the request goes: "two coffees, take them off".
   */
  readonly plain: boolean;
}

/** What a part speaks of, beside its numbers. */
export interface Cues {
  readonly amounts: readonly Amount[];
  /** An item, or some of it, is to go: "remove", "take off", "without". */
  readonly away: boolean;
  /** Nothing is to remain: "none", "zero". */
  readonly none: boolean;
  /** Something is to be added, bought or scanned. */
  readonly adds: boolean;
  /** There is to be less, or something is one too many, with or without a number. */
  readonly less: boolean;
  /** Something is to be put right, changed or set, and the words do not say how. */
  readonly sets: boolean;
  /** Something is wanted, kept or taken along. */
  readonly keeps: boolean;
  /** Something is to be looked at. */
  readonly checks: boolean;
  /** It speaks of a price or of money. */
  readonly price: boolean;
  /** An amount of money is said: "eighty rupees". */
  readonly money: boolean;
  /** It speaks of a discount or an offer. */
  readonly discount: boolean;
  /** It says an amount that is no number: "some", "a few". */
  readonly indefinite: boolean;
  /** It says how often or how many without a number: "twice", "double", "too many". */
  readonly often: boolean;
  /** It leaves out the whole of a line: "not both", "not all of it". */
  readonly notWhole: boolean;
}

const set = (...words: readonly string[]): ReadonlySet<string> => new Set(words);

/** Other words that ask for an item to go. */
const AWAY_WORDS = set('drop', 'drops', 'lose', 'losing', 'bin', 'rid', 'without', 'gone', 'skip');
const LESS_ROOTS = /^(?:reduc|decreas|lower|trim|halv)/u;
const LESS_WORDS = set('less', 'fewer', 'minus', 'down', 'cut', 'cutting', 'extra', 'spare');
const ADD_ROOTS =
  /^(?:add|increas|rais|includ|scan|rescan|buy|purchas|pack(?:$|ing|ed)|weigh|bump)/u;
const ADD_WORDS = set('more', 'another', 'plus', 'additional', 'up', 'ring', 'ringing');
const SET_ROOTS = /^(?:chang|fix|correct|adjust|updat|edit|amend|alter|modif|sort|replac|swap)/u;
const SET_WORDS = set('make', 'making', 'made', 'set', 'setting', 'switch', 'put', 'do', 'right');
const KEEP_WORDS = set(
  ...['want', 'need', 'like', 'love', 'prefer', 'have', 'having', 'take', 'taking', 'get', 'keep'],
  ...['keeping', 'leave', 'leaving', 'left', 'give', 'let', 'buying', 'be', 'stay', 'remain'],
  ...['enough', 'plenty', 'should', 'must', 'needs', 'require', 'only', 'just', 'go', 'charge'],
  ...['use', 'fine', 'supposed', 'meant', 'wanted', 'bill', 'billed', 'charged', 'retain'],
);
const OFTEN = set(
  ...['twice', 'double', 'doubled', 'duplicate', 'duplicated', 'thrice', 'again', 'count'],
  ...['quantity', 'number', 'many', 'times', 'extra'],
);
const WHOLE = set('both', 'all', 'every', 'everything', 'whole', 'entire', 'entirely');
/** Words of money and offers that the word lists of a review do not hold. */
const MORE_PRICE = set('money', 'overcharging', 'refund', 'pricey');
const MORE_DISCOUNT = set('deal', 'deals', 'percent', 'coupon', 'voucher', 'savings');
/** "Charge me for one" is no word of a price: it says how many to charge for. */
const CHARGING = set('charge', 'charged', 'charging', 'charges');

/** Words of a wish, by which "one extra" asks for one more. */
const WISHES_MORE = set('want', 'need', 'like', 'get', 'give', 'have');

/** Words before a number that says how many there are: "the two coffees", "instead of two". */
const DESCRIBING = set('from', 'of', 'the', 'my', 'our', 'those', 'these', 'than');

/** Words of keeping: a number beside one of them is the quantity to keep. */
const STAYING = set('leave', 'keep', 'leaving', 'keeping', 'retain');
/** Words before a number that fix it as the quantity to keep: "to one", "at most two". */
const FIXING = set('to', 'at', 'most', 'maximum', 'max', 'but', 'except', 'than');

/** Things a number before them counts that are no items: "one thing", "two times". */
const NOT_COUNTED = set('thing', 'things', 'question', 'questions', 'time', 'times', 'person');
/** Words between a number and what is said of it: "one packet of the coffee less". */
const BETWEEN = set('of', 'the', 'them', 'those', 'these', 'my', 'it', 'too', 'that', 'item');
const ARTICLES = set('a', 'an');

type Words = readonly string[];
const at = (words: Words, index: number): string => words[index] ?? '';
const holds = (words: Words, all: ReadonlySet<string>): boolean =>
  words.some((word) => all.has(word));
const holdsRoot = (words: Words, root: RegExp, all: ReadonlySet<string>): boolean =>
  words.some((word) => root.test(word) || all.has(word));

/** True when a word such as "off" or "back" at a place takes something away. */
function takesAway(words: Words, index: number): boolean {
  const word = at(words, index);
  if (!AWAY.has(word)) return false;
  // "Put one back on" adds, and "out of" alone takes nothing away.
  if (word === 'back') return !set('on', 'in', 'to').has(at(words, index + 1));
  if (word === 'out' && at(words, index + 1) === 'of') return holds(words, AWAY_VERBS);
  return word !== 'left';
}

/** The words of a part that name no item: "packet" does not pack, and "dumplings" are not dumped. */
const wordsBesideItems = (part: Part, nouns: ReadonlySet<string>): Words =>
  part.words.filter((word) => !nouns.has(stem(word)) && !part.naming.has(stem(word)));

/** True when the part asks for an item, or some of it, to go. `free` are its words but the item's. */
function asksAway(words: Words, free: Words): boolean {
  if (holdsRoot(free, AWAY_ROOTS, AWAY_WORDS)) return true;
  if (words.some((_word, index) => takesAway(words, index))) return true;
  // "It needs to go", and not "let's go with one".
  return at(words, words.length - 1) === 'go' || (at(words, 0) === 'forget' && words.length > 1);
}

/** The first word past the item's own words after a number: "one coffee less", "two of them off". */
function pastItem(words: Words, from: number, nouns: ReadonlySet<string>, part: Part): string {
  let index = from;
  while (index < words.length) {
    const word = at(words, index);
    if (!BETWEEN.has(word) && !nouns.has(stem(word)) && !part.naming.has(stem(word))) return word;
    if (set('less', 'fewer', 'more', 'extra').has(word)) return word;
    index += 1;
  }
  return '';
}

/** What the words let the number at `start` be. */
function waysOf(
  part: Part,
  nouns: ReadonlySet<string>,
  start: number,
  end: number,
  away: boolean,
): readonly Way[] {
  const words = part.words;
  const free = wordsBesideItems(part, nouns);
  const before = at(words, start - 1);
  const twoBefore = at(words, start - 2);
  const next = pastItem(words, end, nouns, part);
  if (before === 'than') {
    // "No more than two" fixes two; "less than two" fixes nothing.
    const bounded =
      set('no', 'not').has(at(words, start - 3)) && set('more', 'over').has(twoBefore);
    return bounded ? ['keep'] : [];
  }
  if (set('over', 'under', 'least').has(before)) return [];
  if (before === 'from') return [];
  if (before === 'most' || before === 'maximum' || before === 'max') return ['keep'];
  if (before === 'but' || before === 'except') return ['keep'];
  if (next === 'less' || next === 'fewer') return ['less'];
  if (next === 'extra' && !away) {
    // "Add one extra" adds one. "One extra" alone may as well be one too many: it settles nothing.
    return holdsRoot(free, ADD_ROOTS, WISHES_MORE) ? ['more'] : [];
  }
  if (next === 'more' || next === 'extra' || next === 'additional') {
    return [away ? 'less' : 'more'];
  }
  if (set('less', 'fewer', 'minus').has(before)) return ['less'];
  if (before === 'plus' || before === 'another' || before === 'additional') {
    return [away ? 'less' : 'more'];
  }
  if (before === 'to' || before === 'at') return ['keep'];
  const stays = holds(words, STAYING);
  if (away && !(stays && !words.some((_word, index) => takesAway(words, index)))) return ['less'];
  if (holds(words, set('less', 'fewer'))) return ['less'];
  if (holdsRoot(free, LESS_ROOTS, set('down', 'cut', 'cutting', 'minus'))) return ['less'];
  if (words.includes('back')) return ['more'];
  if (holdsRoot(free, ADD_ROOTS, set('up', 'plus', 'more')) && !words.includes('should')) {
    return ['more'];
  }
  if (before === 'by') return ['less', 'more'];
  if (stays || part.kind !== 'request') return ['keep'];
  // "Take one" takes one away, "I'll take one" keeps one, and "just take one" may be either.
  if (words.includes('take') && !holds(words, set('i', 'we', 'me'))) {
    return holds(words, set('just', 'only')) ? ['keep', 'less'] : ['less'];
  }
  return holdsRoot(free, SET_ROOTS, set(...SET_WORDS, ...KEEP_WORDS))
    ? ['keep']
    : ['keep', 'less', 'more'];
}

/** What a number in words that only tell something may be: "I only have one", "one too many". */
function toldWays(
  part: Part,
  start: number,
  end: number,
  nouns: ReadonlySet<string>,
): readonly Way[] {
  const words = part.words;
  const next = pastItem(words, end, nouns, part);
  if (next === 'extra' || next === 'many' || next === 'more') return ['less'];
  if (at(words, start - 1) === 'extra') return ['less'];
  const caller = words[0] === 'i' || words[0] === 'we' || words.includes('i');
  const has = set('have', 'bought', 'got', 'took', 'picked', 'wanted', 'need', 'asked', 'want');
  return caller && holds(words, has) ? ['keep'] : [];
}

/** True when the number at a place is no number of units: a size, a time, money, or "the one". */
function isNoCount(part: Part, nouns: ReadonlySet<string>, start: number, end: number): boolean {
  const { tokens, words } = part;
  const next = at(words, end);
  if (SIZE_UNITS.has(next) || timeAt(tokens, end) || NOT_COUNTED.has(next)) return true;
  // "The 200 one": the number says which item is meant.
  if (next === 'one' && isPronounOne({ tokens, nouns }, end)) return true;
  return end === start + 1 && at(words, start) === 'one' && isPronounOne({ tokens, nouns }, start);
}

/** True when "not" stands right before a number, or with a small word between. */
function negatedAt(words: Words, start: number): boolean {
  const small = set('just', 'the', 'all', 'only', 'even', 'to');
  let index = start - 1;
  while (small.has(at(words, index))) index -= 1;
  return at(words, index) === 'not' && at(words, index - 1) !== 'why';
}

function amountsOf(
  part: Part,
  nouns: ReadonlySet<string>,
  away: boolean,
): { readonly amounts: readonly Amount[]; readonly money: boolean } {
  const { words } = part;
  const tokens: readonly Token[] = part.tokens;
  const amounts: Amount[] = [];
  let money = false;
  const left = part.kind === 'negation' || part.unwanted;
  const push = (value: number, start: number, end: number, article: boolean): void => {
    const ways =
      part.kind === 'told'
        ? toldWays(part, start, end, nouns)
        : waysOf(part, nouns, start, end, away || part.unwanted);
    amounts.push({
      value,
      ways: part.unwanted ? ['keep', ...ways] : ways,
      negated: left || negatedAt(words, start),
      article,
      describes: DESCRIBING.has(at(words, start - 1)),
      plain:
        part.kind === 'bare' &&
        ways.length === 1 &&
        ways[0] === 'keep' &&
        !holds(words, STAYING) &&
        !FIXING.has(at(words, start - 1)),
    });
  };
  let index = 0;
  while (index < tokens.length) {
    const word = at(words, index);
    const number = numberAt(tokens, index);
    if (number !== undefined) {
      if (MONEY_WORDS.has(at(words, number.end)) || MONEY_LEADS.has(at(words, index - 1))) {
        money = true;
      } else if (!isNoCount(part, nouns, index, number.end)) {
        push(number.value, index, number.end, false);
      }
      index = number.end;
      continue;
    }
    const next = at(words, index + 1);
    if (word === 'another' && numberAt(tokens, index + 1) === undefined) {
      push(1, index + 1, index + 1, false);
    } else if (word === 'both') push(2, index, index + 1, false);
    else if (word === 'single') push(1, index, index + 1, false);
    else if (word === 'dozen') push(12, index, index + 1, false);
    else if (ARTICLES.has(word) && (nouns.has(stem(next)) || part.naming.has(stem(next)))) {
      push(1, index, index + 1, true);
    }
    index += 1;
  }
  // "One or two" says no number, and neither does "a dozen or so".
  const open = words.includes('or') && amounts.some((amount) => !amount.article);
  return { amounts: open ? amounts.map((amount) => ({ ...amount, ways: [] })) : amounts, money };
}

/** What a part speaks of. `nouns` are the nouns of the items and their units. */
export function cuesOf(part: Part, nouns: ReadonlySet<string>): Cues {
  const { words } = part;
  const free = wordsBesideItems(part, nouns);
  const away = asksAway(words, free);
  const { amounts, money } = amountsOf(part, nouns, away);
  const charging =
    holds(words, CHARGING) &&
    !words.some((word, index) => CHARGING.has(word) && forItem(words, index));
  const priced = words.some(
    (word) => (PRICE_REVIEW_WORDS.has(word) && !CHARGING.has(word)) || MORE_PRICE.has(word),
  );
  return {
    amounts,
    away,
    none: words.some((word) => NOTHING_LEFT.test(word)),
    adds: holdsRoot(free, ADD_ROOTS, ADD_WORDS),
    less: holdsRoot(free, LESS_ROOTS, LESS_WORDS),
    sets: holdsRoot(free, SET_ROOTS, SET_WORDS),
    keeps: holds(words, KEEP_WORDS),
    checks: holds(words, CHECK_VERBS) || looksAt(words),
    price: priced || charging || money,
    money,
    discount: holds(words, DISCOUNT_SUBJECT) || holds(words, MORE_DISCOUNT),
    indefinite: hasIndefiniteAmount(readWords(words.join(' '))),
    often: holds(words, OFTEN),
    notWhole: words.some(
      (word, index) =>
        WHOLE.has(word) && (at(words, index - 1) === 'not' || part.kind === 'negation'),
    ),
  };
}

/** True when a word of charging goes on with what is charged for: "charge me for one". */
function forItem(words: Words, index: number): boolean {
  const rest = words.slice(index + 1, index + 4);
  return rest.includes('for');
}

/** True for "look at" and "look into", in any form. */
function looksAt(words: Words): boolean {
  return words.some(
    (word, index) =>
      /^look(?:ing|ed)?$/u.test(word) && set('at', 'into', 'over').has(at(words, index + 1)),
  );
}
