import {
  MAX_QUANTITY,
  MIN_ADD_QUANTITY,
  MIN_QUANTITY,
  type RequestTopic,
} from '@hear-my-cart/contracts';

import { cuesOf } from './amounts.js';
import type { ItemId } from './items.js';
import type { Reference } from './refs.js';
import { checkDraftWords, type WordsAboutItem } from './relative.js';
import { NOTHING_LEFT, type Part } from './sentence.js';
import { namesByName, pointsBack, saysNothing, type Sentence, type Shelf } from './tasks.js';
import { hasIndefiniteAmount, readWords, stem } from './words.js';

/*
 * What the caller's own words make of a proposal to ask the cashier for an item of the store, or for
 * help with a topic. A proposal is used only as far as the words bear it out: they can refuse it or
 * have a question asked, and they never make a request or put another item or number in its place.
 * No count is read back that they do not say, and no item that they neither name nor point at:
 * - an addition is read back with the proposed count only when that count follows from the words:
 *   a number that they say, or one when they say none (`countOfAddition`);
 * - words that ask to have one of a kind, of which one is on the bill and another only in the
 *   store's list, fit both (`kindToHave`): the caller is asked which;
 * - a topic is about the proposed item only when the words name it, or name no item and point at one
 *   that can be it (`itemOfTopic`); when they name another for it, nothing is read back
 *   (`namesOtherItem`);
 * - an addition is refused as not on the bill when all that the words ask of its item can be asked
 *   of a line alone (`asksOnlyOfALine`);
 * - words that only confirm or approve ask for nothing (`onlyConfirms`).
 * A counting unit alone names no item: "a bag" is no bag of rice, and may be a wish for a bag
 * (`unitWishes`).
 *
 * The words alone never add an item. Where they ask to have one item of the store that has no line
 * on the bill (`itemToHave`), and the reply does not add it, they only choose the line that asks the
 * caller to say it again. Words that deny an item or put it off are no addition whatever is proposed
 * (`holdsBack`), and words for more than one that give no number are never one unit (`saysSeveral`).
 */

const WANTING: ReadonlySet<string> = new Set(['want', 'need', 'like', 'require', 'wish']);
const HELPING_VERBS: ReadonlySet<string> = new Set([
  'do',
  'does',
  'did',
  'would',
  'will',
  'should',
]);
/** What can follow a first "no" without the part being about a thing that is not wanted. */
const NOT_A_THING: ReadonlySet<string> = new Set(['one', 'idea', 'i', 'we']);
/** Said anywhere in a part, these say that something need not be done: "there is no need to call". */
const NOT_NEEDED =
  /\b(?:no (?:need|point|use|reason)|need not|not (?:needed|necessary|required)|never mind)\b/u;

/**
 * True when the words of one part say that something is not wanted, or is not to be done: "I do not
 * need a bag", "no bag", "do not call anybody", "there is no need to call the cashier", "never mind".
 * Words that tell of a lack do not: "I do not have a bag" and "I cannot find my receipt" may well be
 * what the cashier is to be asked about. A "no" alone is an answer to something else, and is no part
 * of this.
 */
export function declines(words: readonly string[]): boolean {
  const lead = words[0] === 'please' ? words.slice(1) : words;
  const [first, second] = lead;
  if ((first === 'do' && second === 'not') || first === 'never') return true;
  if (first === 'no' && second !== undefined && !NOT_A_THING.has(second)) return true;
  if (NOT_NEEDED.test(words.join(' '))) return true;
  return words.some(
    (word, at) =>
      word === 'not' && HELPING_VERBS.has(words[at - 1] ?? '') && WANTING.has(words[at + 1] ?? ''),
  );
}

/** What the words do about a proposed addition. */
export type OwnWords =
  /** They ask for something to be done, and nothing in them speaks against the item. */
  | 'asks'
  /** They ask to be told something, tell something, or want something not done. */
  | 'notARequest'
  /** They say nothing of what is wanted. */
  | 'nothing';

/**
 * The caller's words about a proposed addition of `target`. Words that ask for nothing to be done are
 * no request, whatever was proposed: a question ("do you sell filter coffee"), a report ("I bought
 * filter coffee") and a negation ("don't add the filter coffee"). So are words that ask for something
 * else and only speak of the item ("the filter coffee is fine, remove the tea").
 */
export function wordsOfAddition(sentence: Sentence, target: ItemId): OwnWords {
  const asking = sentence.tasks.filter((task) => task.asks);
  if (asking.length === 0) return saysNothing(sentence) ? 'nothing' : 'notARequest';
  // "I do not want filter coffee", "no filter coffee", "everything but the filter coffee": what these
  // ask for is that the item is not there, which is the opposite of what was proposed.
  const against = sentence.parts.some(
    (part) =>
      ((part.unwanted || declines(part.words)) && part.items.includes(target)) ||
      part.leftOut.includes(target),
  );
  if (against) return 'notARequest';
  const mine = sentence.tasks.filter((task) => task.items.includes(target));
  return mine.length > 0 && !mine.some((task) => task.asks) ? 'notARequest' : 'asks';
}

/**
 * True when all that the words ask of `items` is what can be asked of a line on the bill alone: that
 * it goes, or that it is checked ("remove the filter coffee", "check the price of the filter
 * coffee"). Every part that asks something of those items, and names no other, does so and adds
 * nothing. Such words speak against a proposed addition. `items` holds the proposed item for words
 * of their own, and the items of the call's question for an answer to it, whose first words may fit
 * them all ("remove coffee"). A part that names another item as well ("swap the tea for a filter
 * coffee") says nothing here, and neither do words that ask nothing of the items by themselves ("the
 * filter one"). Words for less of it are not among these: "an extra filter coffee, please" has one
 * of them, and may be one too many or one more.
 */
export function asksOnlyOfALine(sentence: Sentence, items: readonly ItemId[]): boolean {
  const own = sentence.parts.filter(
    (part) =>
      sentence.asking.has(part) &&
      part.items.length > 0 &&
      part.items.every((id) => items.includes(id)),
  );
  return (
    own.length > 0 &&
    own.every((part) => {
      const { away, checks, adds } = cuesOf(part, sentence.nouns);
      return (away || checks) && !adds;
    })
  );
}

const unique = (ids: readonly ItemId[]): readonly ItemId[] => [...new Set(ids)];

/**
 * The items that the words may mean by what they ask for, for a proposed addition of `target`: the
 * target alone when they name it alone or name no item, and otherwise every item they fit, with the
 * target. "Add a coffee" fits each coffee the store sells, and with a coffee on the bill it names
 * that one and not the one proposed: with more than one item here, the call asks which. `elsewhere`
 * holds the items of the other requests of the same sentence, which are not asked about.
 */
export function itemsOfAddition(
  sentence: Sentence,
  target: ItemId,
  elsewhere: readonly ItemId[] = [],
): readonly ItemId[] {
  const asking = sentence.tasks.filter((task) => task.asks);
  const mine = asking.filter((task) => task.items.includes(target));
  if (mine.length > 0) {
    const clear = mine.some((task) => task.items.length === 1);
    return clear ? [target] : unique(mine.flatMap((task) => task.items));
  }
  const named = asking.filter(
    (task) => task.items.length > 0 && !task.items.every((id) => elsewhere.includes(id)),
  );
  return unique([...named.flatMap((task) => task.items), target]);
}

/** True when one part wants a thing to be there: it takes nothing away, and checks or sets nothing. */
function wantsToHave(part: Part, nouns: ReadonlySet<string>): boolean {
  const cues = cuesOf(part, nouns);
  const other = cues.away || cues.none || cues.less || cues.checks || cues.price;
  return !part.unwanted && !other && !cues.discount && (cues.adds || !cues.sets);
}

/**
 * True when what the words ask of these items is to have them: nothing in the asking words takes
 * something away, lessens, checks or changes it, or speaks of a price or an offer. "Add a coffee",
 * "I want two bags of rice" and "a filter coffee please" do; "remove the coffee" and "check the
 * coffee" do not.
 */
export function asksToHave(sentence: Sentence, ids: readonly ItemId[]): boolean {
  const parts = sentence.tasks
    .filter((task) => task.asks && task.items.some((id) => ids.includes(id)))
    .flatMap((task) => task.parts)
    .filter((part) => sentence.asking.has(part));
  return parts.length > 0 && parts.every((part) => wantsToHave(part, sentence.nouns));
}

/** The tasks that ask for something of an item, without those of the other requests of a reply. */
const askingOfItems = (sentence: Sentence, elsewhere: readonly ItemId[]): Sentence['tasks'] =>
  sentence.tasks.filter(
    (task) =>
      task.asks && task.items.length > 0 && !task.items.every((id) => elsewhere.includes(id)),
  );

/**
 * The one item that the words ask to have and name by a word of its name, when it has no line on the
 * bill: "add a filter coffee", "I want two more filter coffees", and without a verb "a filter coffee,
 * please". Null when they ask for something else, name several items or one on the bill, or fit an
 * item by its counting unit alone ("add a bag"). Whether the store sells the item is for the caller
 * of this to look up. `elsewhere` holds the items that are not meant: those of the other requests of
 * the same reply, or every other item. This only chooses a line to say, and makes no request.
 */
export function itemToHave(
  sentence: Sentence,
  shelf: Shelf,
  elsewhere: readonly ItemId[] = [],
): ItemId | null {
  const { nouns } = sentence;
  // Polite words without a verb wish for the item that they name.
  const wishes = ({ kind, wished, items }: Part): boolean =>
    kind === 'bare' && wished && items.length > 0;
  const wishing = sentence.tasks.filter(
    (task) =>
      !task.asks &&
      task.parts.some(wishes) &&
      task.parts.filter(wishes).every((part) => wantsToHave(part, nouns)) &&
      !task.items.every((id) => elsewhere.includes(id)),
  );
  const asking = askingOfItems(sentence, elsewhere);
  const ids = unique([...asking, ...wishing].flatMap((task) => task.items));
  const [only] = ids;
  if (only === undefined || ids.length > 1 || shelf.isOnBill(only)) return null;
  if ([...asking, ...wishing].some((task) => task.byUnit)) return null;
  return asking.length === 0 || asksToHave(sentence, ids) ? only : null;
}

/** Words that ask for more of what is there: "one more coffee", "another packet". */
const MORE_OF_IT: ReadonlySet<string> = new Set([
  'more',
  'another',
  'extra',
  'additional',
  'again',
]);

/**
 * The items that words which ask to have one of a kind may mean, when one of that kind is on the bill
 * and the store sells another beside it: "add a coffee", with instant coffee on the bill and filter
 * coffee in the store's list, fits both, and the caller is asked which. Only for words that name the
 * kind with "a" and say nothing else of how many. Words that ask for more of what is on the bill are
 * about that line, as before: "one more coffee", "another packet of the coffee", "add a coffee to
 * that", and so are words that set its number ("add a coffee, three in all"). None when the words are
 * not such, or fit the items by their counting unit alone.
 */
export function kindToHave(
  sentence: Sentence,
  shelf: Shelf,
  elsewhere: readonly ItemId[] = [],
): readonly ItemId[] {
  const asking = askingOfItems(sentence, elsewhere);
  const [task] = asking;
  if (task === undefined || asking.length > 1 || task.byUnit) return [];
  const fits = unique(
    task.parts.flatMap((part) => part.items.filter((id) => namesByName(shelf, part.naming, id))),
  );
  const onBill = fits.filter((id) => shelf.isOnBill(id));
  if (onBill.length === 0 || onBill.length === fits.length) return [];
  const amounts = task.parts.flatMap((part) => cuesOf(part, sentence.nouns).amounts);
  const oneOfAKind = amounts.length > 0 && amounts.every(({ article }) => article);
  const moreOfIt = task.parts.some((part) => part.words.some((word) => MORE_OF_IT.has(word)));
  if (!oneOfAKind || moreOfIt || pointsBack(task.parts)) return [];
  return asksToHave(sentence, fits) ? fits : [];
}

/** What the words make of the count of a proposed addition. */
export type CountOfAddition =
  /** The count follows from the words: a number they say, or one when they say none. */
  | 'ok'
  /** The only numbers they say are above what an addition can hold. */
  | 'outOfRange'
  /** They speak of a price or of money: nothing is added at a price of the caller's. */
  | 'price'
  /** The words about the item ask for nothing. */
  | 'notARequest'
  /** The count does not follow from the words: the reply cannot be used. */
  | 'unusable';

/** The numbers said of the item that are wanted, without the "a" of "a coffee". */
const numbersSaid = ({ parts, nouns }: WordsAboutItem): readonly number[] =>
  parts
    .flatMap((part) => cuesOf(part, nouns).amounts)
    .filter(({ article, negated }) => !article && !negated)
    .map(({ value }) => value);

/**
 * Words for more than one that say no number: "a couple of", "a few", "several", "lots of", "a bunch
 * of", "a handful of".
 */
const SEVERAL: ReadonlySet<string> = new Set([
  'couple',
  'few',
  'several',
  'lots',
  'bunch',
  'handful',
]);
/** Words that say how often, and so more than one without a number: "twice", "double". */
export const SO_OFTEN: ReadonlySet<string> = new Set(['twice', 'thrice', 'double', 'doubled']);

/**
 * True when the words about an item speak of more than one of it and give no number: "a couple of",
 * "a few", "several", "lots of", "a bunch of", "a handful of", "twice", "double". No count follows
 * from such words, and one unit least of all. "Some" is not among them: "add some filter coffee"
 * stays one unit. "A few minutes" and the like count no goods (`hasIndefiniteAmount`), and a word of
 * an item's own name is that name.
 */
export function saysSeveral({ parts, nouns }: WordsAboutItem): boolean {
  return parts.some(({ words }) =>
    words.some((word, at) => {
      if (nouns.has(stem(word))) return false;
      if (SO_OFTEN.has(word)) return true;
      return SEVERAL.has(word) && hasIndefiniteAmount(readWords(`${word} ${words[at + 1] ?? ''}`));
    }),
  );
}

/** Words that mean every item they go with: "both coffees", "all the coffee". */
const EACH_OF_THEM: ReadonlySet<string> = new Set(['both', 'all', 'each', 'every']);

/** "The two of them" says as much as "both of them". */
const THE_TWO = /\b(?:the|these|those) (?:two|2)\b/u;

/**
 * True when words that fit several items mean more than one of them: by such a word, or by "the two"
 * or the plural of a word that names them, unless they count one: "the coffees" and "the two of
 * them", and not "one of the coffees" or "one of the two".
 */
export function meansMoreThanOne(part: Part, nouns: ReadonlySet<string>): boolean {
  if (part.words.some((word) => EACH_OF_THEM.has(word))) return true;
  const plural = part.words.some(
    (word) => !word.endsWith("'s") && stem(word) !== word && part.naming.has(stem(word)),
  );
  const { amounts } = cuesOf(part, nouns);
  // The two must be a number of items, and no size: "the two kilo rice".
  const theTwo =
    THE_TWO.test(part.words.join(' ')) &&
    amounts.some(({ describes, value }) => describes && value === 2);
  return (plural || theTwo) && !amounts.some(({ article, value }) => !article && value === 1);
}

/** True when one of these words says that none is wanted: "none", "zero". */
export const namesNone = (words: readonly string[]): boolean =>
  words.some((word) => NOTHING_LEFT.test(word));

/**
 * True when the words that ask for the item say that none of it is wanted. A word of an item's own
 * name says nothing of the kind.
 */
const saysNone = ({ parts, nouns }: WordsAboutItem): boolean =>
  parts.some(
    ({ kind, words }) =>
      (kind === 'request' || kind === 'bare') &&
      namesNone(words.filter((word) => !nouns.has(stem(word)))),
  );

/** The check of the words reads no reference: it is about the number alone. */
const ANY_ITEM = 'item';

/**
 * Checks the count of a proposed addition against the caller's words about its item, by the rule for
 * a quantity of a line that holds none now (`checkDraftWords`): the count must be a number the caller
 * said, and every other number said must fit it. When the words say no number, only one unit can be
 * proposed: "add filter coffee", "add a filter coffee", "add some filter coffee". No count at all
 * follows from words for more than one that give no number ("a couple of", "a few", "several",
 * "twice"), nor from words that want none of the item ("filter coffee, none"). A count that does not
 * follow is never altered to fit: the reply is not used.
 */
export function countOfAddition(words: WordsAboutItem, quantity: number): CountOfAddition {
  if (saysSeveral(words) || saysNone(words)) return 'unusable';
  const said = numbersSaid(words);
  if (said.length > 0 && said.every((value) => value > MAX_QUANTITY)) return 'outOfRange';
  const check = checkDraftWords(
    { kind: 'quantityDraft', ref: ANY_ITEM, absoluteQuantity: quantity },
    words,
    MIN_QUANTITY,
  );
  if (check !== 'howManyRemain') return check;
  return said.length === 0 && quantity === MIN_ADD_QUANTITY ? 'ok' : 'unusable';
}

/** True for a number that an addition can have: a whole number from one to ninety-nine. */
export const isAddQuantity = (quantity: number): boolean =>
  Number.isInteger(quantity) && quantity >= MIN_ADD_QUANTITY && quantity <= MAX_QUANTITY;

/* ------------------------------------------------------------------------------------------ *
 * An answer to the call's question which item is to be added, that denies it or puts it off
 * ------------------------------------------------------------------------------------------ */

/** The words by which an answer denies what was asked about, or puts it off. */
const HOLDING_BACK: ReadonlySet<string> = new Set(['not', 'never', 'maybe', 'perhaps', 'later']);

/**
 * Forms of "not" as a transcript may give them, without the apostrophe or as one word. This list is
 * closed; a form with the apostrophe needs none ("don't", "can't").
 */
const NOT_IN_ONE_WORD: ReadonlySet<string> = new Set([
  ...['dont', 'cant', 'wont', 'isnt', 'doesnt', 'didnt'],
  ...['wouldnt', 'shouldnt', 'couldnt', 'cannot'],
]);

/**
 * True when one of these words says that something is not wanted, or not now: "not", every short
 * form of it ("don't", "isn't", and "dont", "cannot" as a transcript may write them), "never",
 * "maybe", "perhaps", "later". With one of them in it, the answer to the call's question which item
 * is to be added is no addition, whatever the reply proposes, and the item it names is not told of as
 * still to be asked for.
 */
export const holdsBack = (words: readonly string[]): boolean =>
  words.some((word) => HOLDING_BACK.has(word) || word.endsWith("n't") || NOT_IN_ONE_WORD.has(word));

/**
 * True when the caller's words refuse a proposed topic for the cashier: they want something left as
 * it is or not done ("I don't want a bag", "don't call anybody"), and ask for nothing. A topic may be
 * read from a question or from a plain sentence ("can I pay by card", "my receipt is wrong"), so
 * those do not refuse it: the readback says what would be asked, and only a yes sends it.
 */
export function refusesTopic(sentence: Sentence): boolean {
  const { parts } = sentence;
  // A part that asks for something to be done or to be told, other than for a thing to be gone or
  // for something not to be done.
  const wants = parts.some(
    ({ kind, unwanted, words }) =>
      (kind === 'request' && !unwanted && !declines(words)) || kind === 'question',
  );
  if (wants) return false;
  return parts.some(
    ({ kind, unwanted, words }) => kind === 'negation' || unwanted || declines(words),
  );
}

/** The words that say yes to something, or approve it. */
const CONFIRMING: ReadonlySet<string> = new Set([
  ...['yes', 'yeah', 'yep', 'yup', 'ok', 'okay', 'sure', 'send', 'submit', 'approve', 'approved'],
  ...['confirm', 'confirmed', 'accept', 'accepted', 'agree', 'agreed', 'ahead', 'proceed'],
]);
/** The small words that may stand around them: "I confirm, go ahead", "approve my request". */
const AROUND_CONFIRMING: ReadonlySet<string> = new Set([
  ...['please', 'thanks', 'thank', 'you', 'i', 'we', 'it', 'that', 'this', 'them', 'my', 'our'],
  ...['the', 'request', 'go', 'do', 'so', 'now', 'right', 'then', 'and', 'just', 'well', 'all'],
]);

/**
 * True when the words only confirm or approve something: "yes please", "send it", "approve my
 * request", "I confirm, go ahead". Such words answer a question of the call. By themselves they ask
 * the cashier for nothing, whatever topic was proposed for them.
 */
export function onlyConfirms(sentence: Sentence): boolean {
  const words = sentence.parts.flatMap((part) => part.words);
  return (
    words.some((word) => CONFIRMING.has(word)) &&
    words.every((word) => CONFIRMING.has(word) || AROUND_CONFIRMING.has(word))
  );
}

/** Words that point at a thing at hand or said before without naming it: "this is torn". */
const POINTING_AT_IT: ReadonlySet<string> = new Set([
  'it',
  'its',
  'this',
  'that',
  'these',
  'those',
  'them',
]);

/** The items that the words name by a word of their name. */
export const itemsNamed = (sentence: Sentence, shelf: Shelf): readonly ItemId[] =>
  unique(
    sentence.parts.flatMap((part) =>
      part.items.filter((id) => namesByName(shelf, part.naming, id)),
    ),
  );

/**
 * True when the words name an item for a topic and the item of the proposal is not among those they
 * name: "is the tea strong, ask him", proposed as a question about the rice. Neither item is read
 * back then. A proposal without an item speaks against none, and neither do the items of the other
 * requests of the same reply (`elsewhere`), which the words name for those.
 */
export function namesOtherItem(
  sentence: Sentence,
  shelf: Shelf,
  proposed: ItemId | null,
  elsewhere: readonly ItemId[] = [],
): boolean {
  const named = itemsNamed(sentence, shelf);
  if (proposed === null || named.includes(proposed)) return false;
  return named.some((id) => !elsewhere.includes(id));
}

/**
 * The item that a proposed topic is about: the item of the proposal, as far as the caller's words
 * bear it out, and never another one:
 * - when the words name it by a word of its name, also when another request of the same reply is
 *   about that item too ("remove the bread and ask the cashier about the bread");
 * - when they name no item at all and point at one ("ask him about it", "this is torn"), by what
 *   the call has for that (`remembered`): when the call remembers that one item, and also when
 *   nothing was said before that the words could mean, where the readback names it;
 * - in every other case no item: a proposal without one, words that name none and point at none,
 *   words that name any other item, where "it" may be that one ("remove the bread and ask the
 *   cashier about it"), and a proposal about another item than the one the call remembers.
 */
export function itemOfTopic(
  sentence: Sentence,
  shelf: Shelf,
  proposed: ItemId | null,
  remembered: Reference,
): ItemId | null {
  if (proposed === null) return null;
  const named = itemsNamed(sentence, shelf);
  if (named.includes(proposed)) return proposed;
  if (named.length > 0) return null;
  switch (remembered.kind) {
    case 'item':
      return remembered.id === proposed && pointsBack(sentence.parts) ? proposed : null;
    case 'ask': {
      const words = sentence.parts.flatMap((part) => part.words);
      const pointsAtIt = words.some((word) => POINTING_AT_IT.has(word));
      return remembered.items.length === 0 && pointsAtIt ? proposed : null;
    }
    case 'notOnBill':
      return null;
  }
}

/** The counting units that are also a thing the cashier can be asked for: "a bag". */
const TOPIC_OF_UNIT: ReadonlyMap<string, RequestTopic> = new Map([['bag', 'bag']]);
/** Words with which a thing is wished for without a verb of its own: "and a bag", "I need bags". */
const WISHING: ReadonlySet<string> = new Set(['a', 'an', 'some', 'another', ...WANTING]);

/** A thing for the cashier that the words wish for by a word that is also a counting unit. */
export interface UnitWish {
  /** What it is, of the closed list of topics. */
  readonly topic: RequestTopic;
  /** The items that have this unit: a proposal about one of them may be what the words mean. */
  readonly items: readonly ItemId[];
  /** Where it stands among the tasks of the words. */
  readonly place: number;
}

/**
 * The wishes for a thing that the words name by a counting unit alone and that the cashier can be
 * asked for: the bag of "remove the tea and I need a bag", which is no bag of rice. Words that want it
 * gone, ask about it or tell of it wish for nothing.
 */
export function unitWishes(sentence: Sentence): readonly UnitWish[] {
  return sentence.tasks.flatMap((task, place) => {
    if (!task.byUnit) return [];
    const wished = task.parts.filter(
      ({ kind, words }) =>
        (kind === 'request' || kind === 'bare' || kind === 'aside') &&
        !declines(words) &&
        words.some((word) => WISHING.has(word)),
    );
    const topic = wished
      .filter((part) => wantsToHave(part, sentence.nouns))
      .flatMap((part) => [...part.naming])
      .map((word) => TOPIC_OF_UNIT.get(word))
      .find((one) => one !== undefined);
    return topic === undefined ? [] : [{ topic, items: task.items, place }];
  });
}

/**
 * The topics that words about a counted thing can be the words of: "another packet" for one that is
 * torn, "a packet of biscuits" that the store does not list, "a box" to pack with.
 */
const TOPICS_OF_THINGS: ReadonlySet<RequestTopic> = new Set([
  'itemQuestion',
  'itemReplacement',
  'itemNotInStore',
  'packingHelp',
]);

/**
 * The places, among the tasks of the words, of those that fit an item by its counting unit alone and
 * may be the words of this topic: any such words for a topic about a thing, and "two bags" for a bag.
 * Beside a request for the receipt, "two packets" are surely a request of their own.
 */
export function placesOfTopic(sentence: Sentence, topic: RequestTopic): readonly number[] {
  return sentence.tasks.flatMap((task, place) => {
    if (!task.byUnit) return [];
    const itsUnit = task.parts.some((part) =>
      [...part.naming].some((word) => TOPIC_OF_UNIT.get(word) === topic),
    );
    return TOPICS_OF_THINGS.has(topic) || itsUnit ? [place] : [];
  });
}
