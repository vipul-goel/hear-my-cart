import { MAX_QUANTITY } from '@hear-my-cart/contracts';

import { AWAY } from './sentence-words.js';
import { AWAY_ROOTS, AWAY_VERBS, CHECK_VERBS, NOTHING_LEFT, type Part } from './sentence.js';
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
  /** It speaks of one of several units: "the second coffee", "scanned twice". */
  readonly repeated: boolean;
  /** It leaves out the whole of a line: "not both", "not all of it". */
  readonly notWhole: boolean;
}

const set = (...words: readonly string[]): ReadonlySet<string> => new Set(words);

/** Other words that ask for an item to go, the Hindi ones among them: "hata do", "wapas kar do". */
const AWAY_WORDS = set(
  ...['drop', 'drops', 'lose', 'losing', 'bin', 'rid', 'without', 'gone', 'skip', 'strike'],
  ...['wapas', 'hata', 'hatao', 'hatado', 'hatana', 'hataiye', 'hatwa', 'hatwao'],
  ...['nikal', 'nikaal', 'nikalo', 'nikaalo', 'nikalna', 'nikaliye', 'nikalwa', 'mita'],
);
const LESS_ROOTS = /^(?:reduc|decreas|lower|trim|halv)/u;
const LESS_WORDS = set(
  ...['less', 'fewer', 'minus', 'down', 'cut', 'cutting', 'extra', 'spare', 'kam', 'ghata'],
  ...['ghatao'],
);
const ADD_ROOTS =
  /^(?:add|increas|rais|includ|scan|rescan|buy|purchas|pack(?:$|ing|ed)|weigh|bump|badha|daal)/u;
const ADD_WORDS = set('more', 'another', 'plus', 'additional', 'up', 'ring', 'ringing', 'dalo');
const SET_ROOTS =
  /^(?:chang|appl[yi]|fix|correct|adjust|updat|edit|amend|alter|modif|sort|replac|swap|lag[aw])/u;
const SET_WORDS = set(
  ...['make', 'making', 'made', 'set', 'setting', 'switch', 'put', 'do', 'right', 'bana', 'banao'],
);
const KEEP_WORDS = set(
  ...[
    'wants',
    'asking',
    'want',
    'need',
    'like',
    'love',
    'prefer',
    'have',
    'having',
    'take',
    'taking',
    'get',
    'keep',
  ],
  ...['keeping', 'leave', 'leaving', 'left', 'give', 'let', 'buying', 'be', 'stay', 'remain'],
  ...['enough', 'plenty', 'should', 'must', 'needs', 'require', 'only', 'just', 'go', 'charge'],
  ...[
    'sufficient',
    'suffice',
    'use',
    'fine',
    'supposed',
    'meant',
    'wanted',
    'bill',
    'billed',
    'charged',
    'retain',
  ],
  ...['chahiye', 'rakh', 'rakho', 'de', 'dedo', 'fancy', 'wish', 'asked'],
);
const OFTEN = set(
  ...['twice', 'double', 'doubled', 'duplicate', 'duplicated', 'thrice', 'again', 'count'],
  ...['quantity', 'number', 'many', 'times', 'extra'],
);
const REPEATED = set('twice', 'double', 'doubled', 'duplicate', 'duplicated', 'thrice');
const ORDINALS = set('second', 'third', 'fourth', 'other');
const WHOLE = set('both', 'all', 'every', 'everything', 'whole', 'entire', 'entirely');
/** Words of money and offers that the word lists of a review do not hold. */
const MORE_PRICE = set(
  ...['money', 'overcharging', 'refund', 'pricey', 'rate', 'rates'],
  ...['daam', 'keemat', 'kimat', 'bhav'],
);
const MORE_DISCOUNT = set(
  ...['deal', 'deals', 'percent', 'coupon', 'voucher', 'savings', 'scheme', 'schemes'],
  ...['concession', 'rebate', 'reduction', 'sale'],
);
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
/** Words with a number that says how many there will be: "three in all", "altogether three". */
const IN_ALL = /\b(?:in all|in total|altogether|all together|total)\b/u;

/** Things a number before them counts that are no items: "one thing", "two times". */
export const NOT_COUNTED = set(
  ...['thing', 'things', 'question', 'questions', 'time', 'times', 'person', 'people', 'moment'],
  ...['minute', 'second', 'day', 'days', 'week', 'doubt', 'favour', 'favor', 'items', 'mistake'],
  ...['problem', 'kids', 'children', 'guests', 'month', 'months', 'weeks', 'hour', 'hours'],
  ...['year', 'years', 'member', 'members', 'floor', 'minutes', 'seconds', 'reason', 'reasons'],
  ...['son', 'sons', 'daughter', 'daughters', 'brothers', 'sisters', 'friends', 'shop', 'shops'],
);
/** Words of a place or a time other than this bill: "we have two at home", "last week I took two". */
const ELSEWHERE = set(
  ...['home', 'house', 'kitchen', 'fridge', 'cupboard', 'place', 'yesterday', 'last', 'usually'],
  ...['normally', 'always', 'outside'],
);
/** Words between a number and what is said of it: "one packet of the coffee less". */
const BETWEEN = set('of', 'the', 'them', 'those', 'these', 'my', 'it', 'too', 'that', 'item');
const ARTICLES = set('a', 'an');

type Words = readonly string[];
const at = (words: Words, index: number): string => words[index] ?? '';
const holds = (words: Words, all: ReadonlySet<string>): boolean =>
  words.some((word) => all.has(word));
const holdsRoot = (words: Words, root: RegExp, all: ReadonlySet<string>): boolean =>
  words.some((word) => root.test(word) || all.has(word));

/** Places that belong to the bill: what goes back there is wanted again. */
const BILL_SIDE = set(
  ...[
    'bill',
    'list',
    'cart',
    'basket',
    'bag',
    'trolley',
    'receipt',
    'order',
    'it',
    'there',
    'please',
    'again',
  ],
);
/** True when "back" at a place brings something to the bill: "back on", "back on my bill". */
function putsBack(words: Words, index: number): boolean {
  if (!set('on', 'in', 'to', 'into', 'onto').has(at(words, index + 1))) return false;
  const place = words.slice(index + 2).filter((word) => !ARTICLES.has(word) && !WHOSE.has(word));
  return place[0] === undefined || BILL_SIDE.has(place[0]);
}
const WHOSE = set('the', 'my', 'our', 'your', 'that', 'this');
/** Verbs by which something goes back where it came from. */
const GOES_BACK =
  /^(?:take|taking|taken|put|putting|giv|gave|send|sent|hand|go|goes|going|pop|keep|kept|bring|mov|shift|plac|return|leav)/u;
/** True for "add it back" and "I want the bread back": it is to be on the bill again. */
const wantsBack = (words: Words): boolean =>
  words.includes('add') ||
  (holds(words, set('want', 'need', 'like')) && !words.some((word) => GOES_BACK.test(word)));

/** True for "money off" and "getting something off": what is less is the price. */
function moneyOff(words: Words, index: number): boolean {
  const what = at(words, index - 1);
  if (what === 'money') return true;
  const taking = words
    .slice(0, index)
    .some((word) => /^(?:take|takes|taking|took|cut)$/u.test(word));
  return !taking && set('something', 'anything', 'percent', 'rupees', 'rupee').has(what);
}

/** Words before "back" that make it a part of the body. */
const OWN_BACK = /^(?:my|your|his|her|a|bad|sore|weak|poor|stiff|aching)$/u;

/** True when a word such as "off" or "back" at a place takes something away. */
function takesAway(words: Words, index: number): boolean {
  const word = at(words, index);
  if (!AWAY.has(word)) return false;
  // "Something off on the coffee" is less to pay, and not less coffee.
  if (word === 'off' && moneyOff(words, index)) return false;
  // "I have a bad back", "my back hurts".
  if (word === 'back' && OWN_BACK.test(at(words, index - 1))) return false;
  // "Put one back on" adds, "back on the shelf" takes away, and "out of" alone does neither.
  if (word === 'back') return !putsBack(words, index) && !wantsBack(words);
  if (word === 'out' && at(words, index + 1) === 'of') return holds(words, AWAY_VERBS);
  // "Leave it behind", and not "the man behind me".
  if (word === 'behind') return holds(words, STAYING) || words.includes('left');
  return word !== 'left';
}

/**
 * True for "reduce", "one less" and "down to one", and not for "put me down for two" or "put down
 * two teas".
 */
const lessens = (words: Words): boolean =>
  words.some(
    (word, index) =>
      (LESS_ROOTS.test(word) || LESS_WORDS.has(word)) &&
      !(word === 'down' && /^(?:me|us|put|write|note)$/u.test(at(words, index - 1))),
  );

/**
 * True for "chuck in one more" and "drop the tea into my trolley": here the verb brings something,
 * and in "throw the bread in the bin" it does not.
 */
function bringsIn(words: Words, index: number): boolean {
  if (!/^(?:chuck|toss|throw|drop|pop|put|bung|stick)$/u.test(at(words, index))) return false;
  if (at(words, index + 1) === 'in') return true;
  const into = words.findIndex(
    (word, place) => place > index && /^(?:in|into|on|onto)$/u.test(word),
  );
  const place = words.slice(into + 1).find((word) => !WHOSE.has(word)) ?? '';
  return into > 0 && /^(?:trolley|cart|basket|bill|list|order|with)$/u.test(place);
}

/** Offers that are said in numbers: "buy one get one free", "three for two". They count nothing. */
const OFFER_IN_NUMBERS =
  /\b(?:buy|get|take) (?:\d+|one|two|three|four) (?:and )?(?:get|pay for) (?:\d+|one|two|three|four)\b|\b(?:\d+|one|two|three|four) for (?:\d+|one|two|three)\b/u;

/** The words of a part that name no item: "packet" does not pack, and "dumplings" are not dumped. */
const wordsBesideItems = (part: Part, nouns: ReadonlySet<string>): Words =>
  part.words.filter((word) => !nouns.has(stem(word)) && !part.naming.has(stem(word)));

/** Turns of phrase by which an item is to go, with no verb that says so. */
const GOES_IN_OTHER_WORDS = [
  // "Give the tea a miss".
  /\b(?:give|giving)\b.* a (?:miss|pass|skip)\b/u,
  // "Make it so the bread is not on the bill".
  /\bnot (?:be )?on (?:the|my|our|this) (?:bill|list|receipt)\b/u,
  // "The bread can go to someone else".
  /\bgo to (?:someone|somebody|another|the next|the other|the shelf)\b/u,
];

/** True when the part asks for an item, or some of it, to go. `free` are its words but the item's. */
function asksAway(words: Words, free: Words): boolean {
  const kept = free.filter((_word, index) => !bringsIn(free, index));
  if (holdsRoot(kept, AWAY_ROOTS, AWAY_WORDS)) return true;
  if (words.some((_word, index) => takesAway(words, index))) return true;
  // "Cut the rice from the bill".
  const from = words.indexOf('from');
  const ofBill = from > 0 && holds(words.slice(from), set('bill', 'list', 'there', 'here'));
  if (ofBill && holds(words.slice(0, from), set('cut', 'take', 'get', 'pull', 'strike')))
    return true;
  if (GOES_IN_OTHER_WORDS.some((phrase) => phrase.test(words.join(' ')))) return true;
  // "Let us forget the rice", and not "don't forget the rice" or "I forgot to say".
  const forgets = words.some(
    (word, index) =>
      word === 'forget' &&
      at(words, index - 1) !== 'not' &&
      !['', 'to'].includes(at(words, index + 1)),
  );
  // "It needs to go", and not "let's go with one".
  return forgets || at(words, words.length - 1) === 'go';
}

const TAKEN_BY_THEM =
  /\b(?:you|they|he|she|cashier|lady) (?:just |already )?(?:removed|took|returned|deleted|cancelled)\b/u;
/** "The bread that you removed": it says which one is meant, and asks for nothing to go. */
export const saysWhichWent = ({ kind, words }: Part): boolean =>
  kind === 'bare' && TAKEN_BY_THEM.test(words.join(' '));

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
  if (next === 'less' || next === 'fewer' || next === 'many') return ['less'];
  // "Two coffees is one too many", "two is too much": here the number says how many there are.
  if (/\btoo (?:many|much)\b/u.test(words.join(' '))) return [];
  if (next === 'extra' && !away) {
    // "Add one extra" adds one. "One extra" alone may as well be one too many: it settles nothing.
    return holdsRoot(free, ADD_ROOTS, WISHES_MORE) ? ['more'] : [];
  }
  if (next === 'more' || next === 'extra' || next === 'additional') {
    return [away ? 'less' : 'more'];
  }
  if (set('less', 'fewer', 'minus').has(before)) return ['less'];
  const adding = set('plus', 'another', 'additional', 'extra', 'second').has(before);
  if (adding) return [away ? 'less' : 'more'];
  if (before === 'to' || before === 'at') return ['keep'];
  const stays = holds(words, STAYING);
  if (away && !(stays && !words.some((_word, index) => takesAway(words, index)))) return ['less'];
  if (holds(words, set('less', 'fewer'))) return ['less'];
  if (lessens(free.filter((word) => word !== 'extra' && word !== 'spare'))) return ['less'];
  if (words.includes('back')) return ['more'];
  if (holdsRoot(free, ADD_ROOTS, set('up', 'plus', 'more')) && !words.includes('should')) {
    return ['more'];
  }
  if (before === 'by') return ['less', 'more'];
  // "One coffee is all I can drink": what is said of the number says that it is enough.
  const subject = /^(?:is|are|will|would)$/u.test(next);
  if (stays || subject || part.kind !== 'request') return ['keep'];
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
  const caller = words[0] === 'i' || words[0] === 'we' || words.includes('i');
  // "I picked one more" is one to add, and "they put one more" is one too many.
  const adds = caller && holds(words, set('picked', 'added', 'took', 'got', 'put', 'taken'));
  if (next === 'more' && adds) return ['more'];
  if (next === 'extra' || next === 'many' || next === 'more') return ['less'];
  // "Extra two", "one packet came extra".
  if (words.includes('extra')) return ['less'];
  // "I put one back on the shelf."
  if (caller && words.some((_word, index) => takesAway(words, index))) return ['less'];
  const has = set('have', 'bought', 'got', 'took', 'picked', 'wanted', 'need', 'asked', 'want');
  // "In my bag there are three."
  const carried = words.some(
    (word, index) => word === 'my' && CARRIED_IN.has(at(words, index + 1)),
  );
  return (caller && holds(words, has)) || carried ? ['keep'] : [];
}
const CARRIED_IN = set('bag', 'bags', 'basket', 'hand', 'hands', 'cart', 'trolley');

/**
 * True for a number in a phrase that counts nothing: "one by one", "one more time", "one of these
 * things", and "one of them is wrong" said of items. "Take one of them off" counts.
 */
function inSetPhrase({ kind, words }: Part, start: number, end: number): boolean {
  const next = at(words, end);
  if (next === 'by' && at(words, end + 1) === at(words, start)) return true;
  if (at(words, start - 1) === 'by' && at(words, start - 2) === at(words, start)) return true;
  if (next === 'after' && at(words, end + 1) === 'another') return true;
  if (next === 'at' && at(words, end + 1) === 'a') return true;
  if (next === 'more' && NOT_COUNTED.has(at(words, end + 1))) return true;
  if (next !== 'of' || at(words, start) !== 'one') return false;
  const things = words.slice(end + 1).some((word) => NOT_COUNTED.has(word));
  return things || (kind !== 'request' && kind !== 'bare');
}

/** Things of the caller's that stand for the bill: "my basket has two". */
const OWN_BILL = set(
  ...['bill', 'list', 'cart', 'basket', 'bag', 'bags', 'trolley', 'receipt', 'order', 'total'],
  ...['quantity', 'count', 'screen', 'items', 'hand', 'hands'],
);
/** "My bus is at five", "my number is four": told of something that is not on the bill. */
const tellsOfOwn = ({ naming, words }: Part, nouns: ReadonlySet<string>): boolean =>
  naming.size === 0 &&
  (at(words, 0) === 'my' || at(words, 0) === 'our') &&
  !OWN_BILL.has(at(words, 1)) &&
  !nouns.has(stem(at(words, 1)));

/** "We are five at home", "there are three of us": a number of people. */
function countsPeople(words: Words, start: number, end: number): boolean {
  if (at(words, end) === 'of' && at(words, end + 1) === 'us') return true;
  const small = set('only', 'just', 'all', 'about', 'now');
  let index = start - 1;
  while (small.has(at(words, index))) index -= 1;
  return at(words, index) === 'are' && at(words, index - 1) === 'we';
}

/** What goods come in, whatever their unit is called here: "for two packs". */
const PACKED_IN =
  /^(?:packs?|packets?|pieces?|cartons?|sachets?|bottles?|jars?|tins?|cans?|pouches|units?|items?|rolls?|bars?|tubs?|tubes?)$/u;
/** True for the name of an item, or of what it comes in. */
const namesGoods = (word: string, { naming }: Part, nouns: ReadonlySet<string>): boolean =>
  nouns.has(stem(word)) || naming.has(stem(word)) || PACKED_IN.test(word);

/** Words before a time of day: "I leave at two thirty". */
const BEFORE_TIMES = /^(?:at|by|till|until|before|after|since|past)$/u;
/**
 * Where an amount ends that is said without its hundred: "one sixty", "two ninety nine". It is no
 * two counts, and in "two fifty gram packets" and "at two thirty" it is no amount. 0 for none.
 */
function hundredsAt({ tokens, words }: Part, start: number): number {
  const first = numberAt(tokens, start);
  if (first === undefined || first.value < 1 || first.value > 9) return 0;
  const second = numberAt(tokens, first.end);
  if (second === undefined || second.value < 10 || second.value > 99) return 0;
  const other = SIZE_UNITS.has(at(words, second.end)) || BEFORE_TIMES.test(at(words, start - 1));
  return other ? 0 : second.end;
}

/** From this number on, what something should be is as likely its price in rupees as its number. */
export const MAY_BE_RUPEES = 20;
/** Words that end in what something is to be: "the tea should be", "it has to be about". */
const TO_BE = /\bbe(?: (?:at|about|around|only|just|exactly|nearly|almost|like|maybe))*$/u;
/** True for "the tea should be sixty", with no word of what the number counts. */
const mayBePrice = (
  part: Part,
  nouns: ReadonlySet<string>,
  value: number,
  start: number,
  end: number,
): boolean =>
  value >= MAY_BE_RUPEES &&
  TO_BE.test(part.words.slice(0, start).join(' ')) &&
  at(part.words, end) !== 'of' &&
  !namesGoods(at(part.words, end), part, nouns);

/** True when the number at a place is no number of units: a size, a time, money, or "the one". */
function isNoCount(part: Part, nouns: ReadonlySet<string>, start: number, end: number): boolean {
  const { tokens, words } = part;
  const next = at(words, end);
  if (SIZE_UNITS.has(next) || timeAt(tokens, end) || NOT_COUNTED.has(next)) return true;
  // "Put it to one side", "take it all off in one go".
  const before = at(words, start - 1);
  if (next === 'side' || (next === 'go' && before === 'in')) return true;
  // "Tea with two sugars", "for three dinners": the number counts something else.
  const ofItem = namesGoods(next, part, nouns);
  if (/^(?:with|for)$/u.test(before) && /[^su]s$/u.test(next) && !ofItem) return true;
  if (inSetPhrase(part, start, end) || countsPeople(words, start, end)) return true;
  if (OFFER_IN_NUMBERS.test(words.join(' '))) return true;
  if (part.kind === 'told' && (holds(words, ELSEWHERE) || tellsOfOwn(part, nouns))) return true;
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
  counting: boolean,
): { readonly amounts: readonly Amount[]; readonly money: boolean } {
  const { words } = part;
  const tokens: readonly Token[] = part.tokens;
  const amounts: Amount[] = [];
  let money = false;
  const denied = words.indexOf('not');
  const push = (value: number, start: number, end: number, article: boolean): void => {
    // "One coffee is not mine" says how many go, and "I do not want two" which number is not to be.
    const goes = part.unwanted && start < denied;
    const left = part.kind === 'negation' || (part.unwanted && !goes);
    const said =
      part.kind === 'told'
        ? toldWays(part, start, end, nouns)
        : waysOf(part, nouns, start, end, away || part.unwanted);
    const ways = !counting && mayBePrice(part, nouns, value, start, end) ? [] : said;
    amounts.push({
      value,
      ways: part.unwanted && !goes ? ['keep', ...ways] : ways,
      negated: left || negatedAt(words, start),
      article,
      describes: DESCRIBING.has(at(words, start - 1)),
      plain:
        part.kind === 'bare' &&
        ways.length === 1 &&
        ways[0] === 'keep' &&
        !part.concludes &&
        !IN_ALL.test(words.join(' ')) &&
        !holds(words, STAYING) &&
        !FIXING.has(at(words, start - 1)),
    });
  };
  let index = 0;
  while (index < tokens.length) {
    const word = at(words, index);
    const hundreds = hundredsAt(part, index);
    if (hundreds > 0) {
      money = true;
      index = hundreds;
      continue;
    }
    const number = numberAt(tokens, index);
    if (number !== undefined) {
      if (MONEY_WORDS.has(at(words, number.end)) || MONEY_LEADS.has(at(words, index - 1))) {
        money = true;
      } else if (!isNoCount(part, nouns, index, number.end)) {
        // "I have only two hundred on me": no line holds that many, so it tells of no item.
        const ofMoney = part.kind === 'told' && number.value > MAX_QUANTITY;
        if (!ofMoney) push(number.value, index, number.end, false);
      }
      index = number.end;
      continue;
    }
    const next = at(words, index + 1);
    // "Another tea", "an extra bread", "a second bread", and not "another day" or "a second".
    const ofItemNext = nouns.has(stem(next)) || part.naming.has(stem(next));
    const oneMore =
      word === 'another' ||
      (ARTICLES.has(at(words, index - 1)) &&
        (word === 'extra' || (word === 'second' && ofItemNext)));
    if (oneMore && !NOT_COUNTED.has(next) && numberAt(tokens, index + 1) === undefined) {
      push(1, index + 1, index + 1, false);
    } else if (word === 'both') {
      // "My sons, both do not eat it" and "both of us" count no item.
      const ofUs = next === 'of' && /^(?:us|you)$/u.test(at(words, index + 2));
      const counts = part.kind !== 'told' || ofItemNext || next === 'the' || next === 'of';
      if (counts && !ofUs) push(2, index, index + 1, false);
    } else if (word === 'single') push(1, index, index + 1, false);
    else if (ARTICLES.has(word) && ofItemNext) {
      push(1, index, index + 1, true);
    }
    index += 1;
  }
  // "One or two" says no number, and neither does "a dozen or so".
  const open = words.includes('or') && amounts.some((amount) => !amount.article);
  return { amounts: open ? amounts.map((amount) => ({ ...amount, ways: [] })) : amounts, money };
}

/**
 * What a part speaks of. `nouns` are the nouns of the items and their units, and `counting` is set
 * for the answer to "How many should remain?", where a number alone is a count.
 */
export function cuesOf(part: Part, nouns: ReadonlySet<string>, counting = false): Cues {
  const { words } = part;
  const free = wordsBesideItems(part, nouns);
  const away = asksAway(words, free) && !saysWhichWent(part);
  const { amounts, money } = amountsOf(part, nouns, away, counting);
  const charging =
    holds(words, CHARGING) &&
    !words.some((word, index) => CHARGING.has(word) && forItem(words, index));
  // "Money off" is an offer, and no price.
  const priced = words.some(
    (word, index) =>
      (PRICE_REVIEW_WORDS.has(word) && !CHARGING.has(word)) ||
      (MORE_PRICE.has(word) && !(word === 'money' && at(words, index + 1) === 'off')),
  );
  return {
    amounts,
    away,
    none: words.some((word) => NOTHING_LEFT.test(word)),
    // "One more thing" and "another day" add nothing. "Put the bread" adds it, and "put it right"
    // does not.
    adds:
      holdsRoot(
        free.filter(
          (word, index) =>
            !(word === 'more' || word === 'another') || !NOT_COUNTED.has(at(free, index + 1)),
        ),
        ADD_ROOTS,
        ADD_WORDS,
      ) ||
      words.some((_word, index) => bringsIn(words, index)) ||
      (words.includes('put') && !away && !holds(words, set('right', 'straight', 'correct'))),
    less: lessens(free),
    // "Rice hata do": the last word goes with a verb of another language. "I could do with a tea"
    // wishes for one, and "right now" says when.
    sets: holdsRoot(
      free.filter((word, index) => {
        const next = at(free, index + 1);
        if (word === 'right') return next !== 'now' && next !== 'away';
        return word !== 'do' || !['', 'please', 'with'].includes(next);
      }),
      SET_ROOTS,
      SET_WORDS,
    ),
    keeps: holds(words, KEEP_WORDS) || /\bdo with\b/u.test(words.join(' ')),
    checks: holds(words, CHECK_VERBS) || looksAt(words),
    price: priced || charging || money,
    money,
    discount:
      holds(words, DISCOUNT_SUBJECT) ||
      holds(words, MORE_DISCOUNT) ||
      OFFER_IN_NUMBERS.test(words.join(' ')) ||
      /\bhalf (?:the )?(?:price|rate|off)\b/u.test(words.join(' ')) ||
      words.some((word, index) => word === 'off' && moneyOff(words, index)),
    indefinite: hasIndefiniteAmount(readWords(words.join(' '))),
    often: holds(words, OFTEN),
    repeated: words.some((word, index) => {
      if (REPEATED.has(word)) return true;
      const next = at(words, index + 1);
      // "The second one" is one of two items as well, and names it.
      return ORDINALS.has(word) && (nouns.has(stem(next)) || part.naming.has(stem(next)));
    }),
    // "Don't take them all", and not "leave everything as it is".
    notWhole: words.some(
      (word, index) =>
        WHOLE.has(word) &&
        (at(words, index - 1) === 'not' ||
          (part.kind === 'negation' && holds(words, set('not', 'never')))),
    ),
  };
}

/**
 * True when a word of charging goes on with what is charged for: "charge me for one". "What they are
 * charging for the tea" is its price.
 */
function forItem(words: Words, index: number): boolean {
  if (words.slice(0, index).some((word) => word === 'what' || word === 'much')) return false;
  return words.slice(index + 1, index + 4).includes('for');
}

/**
 * True for "look at" and "look into", in any form, for "get them to look", for "see it", and for
 * "ask them" with nothing after it.
 */
function looksAt(words: Words): boolean {
  if (words.some((word) => /^dekh(?:o|iye|na)?$/u.test(word))) return true;
  if (/\bask (?:them|her|him|someone|somebody|the \w+)$/u.test(words.join(' '))) return true;
  return words.some((word, index) => {
    if (word === 'see' || word === 'confirm') {
      return /^(?:it|this|them)$/u.test(at(words, index + 1));
    }
    if (!/^look(?:ing|ed)?$/u.test(word)) return false;
    const next = at(words, index + 1);
    const goesOn = set(
      'at',
      'into',
      'over',
      'again',
      'up',
      'once',
      'through',
      'properly',
      'please',
    );
    return goesOn.has(next) || (next === '' && at(words, index - 1) === 'to');
  });
}
