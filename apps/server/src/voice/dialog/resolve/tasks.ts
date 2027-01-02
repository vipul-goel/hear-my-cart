import { cuesOf, type Amount } from './amounts.js';
import type { ItemId } from './items.js';
import type { Reference } from './refs.js';
import { saysAmount, type WordsAboutItem } from './relative.js';
import { AWAY, DETERMINERS, holds, isFiller, pastLeadIns, set } from './sentence-words.js';
import { AWAY_ROOTS, AWAY_VERBS, TILL_THINGS, partsOf, type Part } from './sentence.js';
import {
  NUMBER_WORDS,
  affirms,
  bestItems,
  isQuestionOnly,
  negatesEveryAction,
  stem,
  tellsOfChange,
  type ItemWords,
  type Said,
} from './words.js';

/*
 * The tasks a sentence holds, and the item a proposed request is about. A task is a run of parts
 * about the same item: "the bread isn't mine, take it off" is one, "remove the bread and make the
 * coffee one" two. Whether a task asks for something is read from its parts; which item a request
 * is about, from the items they name and, for "it" and the like, from what the call remembers. All
 * of it can only refuse a proposal or have the caller asked.
 */

/** Parts of a sentence that are about the same item. */
export interface Task {
  readonly parts: readonly Part[];
  /** The items its words fit: those on the bill when one of them is, otherwise those off it. */
  readonly items: readonly ItemId[];
  /**
   * True when its words fit its items by their counting unit alone: "a bag" is no bag of rice. Such
   * words can go with a proposal about one of those items, and name no item by themselves.
   */
  readonly byUnit: boolean;
  /** True when it asks for something to be done, and does not take it back. */
  readonly asks: boolean;
  /** Those of its parts that it takes from the task beside it: "remove the bread and the tea". */
  readonly lent: readonly Part[];
}

/** The caller's words as the checks of a request read them. */
export interface Sentence {
  readonly parts: readonly Part[];
  readonly tasks: readonly Task[];
  /** The parts by which the tasks ask: requests, and words without a verb that wish an amount. */
  readonly asking: ReadonlySet<Part>;
  readonly nouns: ReadonlySet<string>;
}

/** What the words are read with. */
export interface Shelf {
  /** Every item a caller may name, those on the bill first. */
  readonly items: readonly ItemWords[];
  readonly isOnBill: (id: ItemId) => boolean;
}

/** A task while its parts are gathered. */
interface Gathering {
  parts: Part[];
  naming: Set<string>;
  items: readonly ItemId[];
}

function fitting(shelf: Shelf, naming: ReadonlySet<string>): readonly ItemId[] {
  const best = bestItems(shelf.items, naming);
  const on = best.filter(shelf.isOnBill);
  return on.length > 0 ? on : best;
}

/** True when a part tells that something is as it should be: "the bread is right". */
const saysWell = ({ kind, words }: Part): boolean =>
  kind === 'told' &&
  words.some((word) =>
    /^(?:right|fine|okay|correct|good|great|lovely|nice|perfect|fresh|mine|ours)$/u.test(word),
  ) &&
  !words.includes('not') &&
  !words.includes('too');

/** True when one of these words is a word of the name of an item: a counting unit alone is none. */
const holdsName = (items: readonly ItemWords[], naming: ReadonlySet<string>): boolean =>
  items.some((item) => [...naming].some((word) => item.names.has(word)));

/** True when the words name this item by a word of its name, and not by its counting unit alone. */
export function namesByName(shelf: Shelf, naming: ReadonlySet<string>, id: ItemId): boolean {
  return holdsName(
    shelf.items.filter((item) => item.id === id),
    naming,
  );
}

/**
 * True when a part goes on about one of these items by its counting unit alone: "filter coffee, two
 * packets". The unit of an item on the bill does not take the words away from the item that is spoken
 * of, also when that one is not on the bill.
 */
const countsByUnit = (part: Part, shelf: Shelf, items: readonly ItemId[]): boolean =>
  part.naming.size > 0 &&
  !holdsName(shelf.items, part.naming) &&
  part.items.some((id) => items.includes(id));

/** Gathers the parts into tasks by the items they name. */
function gather(parts: readonly Part[], shelf: Shelf): readonly Gathering[] {
  const tasks: Gathering[] = [];
  const open = (part: Part, items: readonly ItemId[]): void => {
    tasks.push({ parts: [part], naming: new Set(part.naming), items });
  };
  for (const part of parts) {
    const task = tasks.at(-1);
    const items = fitting(shelf, part.naming);
    // "Keep the bread and the rice, remove the rest": the rest is what was not named.
    const kept = task !== undefined && task.parts.every(({ kind }) => kind === 'negation');
    const ofRest = part.words.some((word) => /^(?:rest|others|remaining|else)$/u.test(word));
    if (task === undefined) open(part, items);
    else if (items.length === 0 && kept && ofRest) open(part, items);
    else if (items.length === 0) task.parts.push(part);
    else if (task.items.length === 0) {
      // "Take it off and check the bread price": "it" is not the bread named afterwards. Nor in "take
      // it off, the bread is right", and "take it off, the bread is stale" says why.
      const already = task.parts.some((earlier) => earlier.kind === 'request');
      const own = part.kind === 'request' && !part.corrects && !part.goesOn;
      if (already && (own || part.kind === 'question' || saysWell(part))) open(part, items);
      else {
        task.parts.push(part);
        for (const word of part.naming) task.naming.add(word);
        task.items = items;
      }
    } else if (
      // "I took the tea for coffee, can the tea be returned", "tea yes bread no take the bread off":
      // both are spoken of, and something is asked of one.
      part.kind === 'request' &&
      items.length === 1 &&
      task.items.length > 1 &&
      task.items.some((id) => items.includes(id)) &&
      task.parts.every(({ kind }) => kind !== 'request' && kind !== 'negation')
    ) {
      open(part, items);
    } else if (
      task.items.some((id) => items.includes(id)) ||
      countsByUnit(part, shelf, task.items)
    ) {
      task.parts.push(part);
      for (const word of part.naming) task.naming.add(word);
      task.items = fitting(shelf, task.naming);
    } else if (part.corrects) {
      // "Remove the bread, no, the rice": the item said last is meant.
      task.parts.push(part);
      task.naming = new Set(part.naming);
      task.items = items;
    } else open(part, items);
  }
  return tasks;
}

/** Words that a part made only of them says to take something back: "don't", "leave it", "no". */
const TAKING_BACK = set(
  ...['do', 'not', 'no', 'nope', 'leave', 'keep', 'cancel', 'forget', 'never', 'mind', 'stop'],
  ...['scratch', 'undo', 'wait', 'it', 'that', 'this', 'them', 'there', 'is', 'as', 'on', 'be'],
  ...[
    'actually',
    'sorry',
    'please',
    'oh',
    'okay',
    'about',
    'ignore',
    'skip',
    'let',
    'hold',
    'just',
  ],
  ...['well', 'um', 'uh', 'hang', 'now', 'bother', 'drop', 'i', 'said', 'what', 'all', 'thanks'],
);
const TAKES_BACK = set(
  ...['not', 'no', 'nope', 'leave', 'keep', 'cancel', 'forget', 'never', 'stop', 'scratch', 'undo'],
  ...['wait', 'ignore', 'skip', 'hold', 'hang', 'drop'],
);

/** True when a part, said after a request for an item, takes the request back. */
function takesBack(
  part: Part,
  items: readonly ItemId[],
  last: boolean,
  nouns: Set<string>,
): boolean {
  if (part.kind === 'request' || part.kind === 'bare' || part.kind === 'told') return false;
  // "Take the bread off, but I want to keep it", "no, do not take it off". "Do not put it back"
  // takes nothing back.
  const { words } = part;
  const denied = words.includes('not') || words.includes('never');
  const goes = words.some((word) => AWAY_ROOTS.test(word) || /^(?:off|out|away)$/u.test(word));
  const stays = words.some((word) => /^(?:keep|stay|remain|retain)$/u.test(word));
  const ofIt = part.items.length === 0 && words.some((word) => POINTING.has(word));
  // "Remove the bread, no, leave everything as it is", and not "don't change anything else".
  const ofOthers = words.some((word) => /^(?:else|others?|rest|remaining)$/u.test(word));
  const corrects = part.corrects && part.items.length === 0 && !ofOthers;
  const same =
    part.items.some((id) => items.includes(id)) || corrects || (ofIt && (denied ? goes : stays));
  if (part.kind === 'negation' && same) {
    // "Take one off, don't remove them all" bounds the request.
    const { amounts, notWhole } = cuesOf(part, nouns);
    return amounts.length === 0 && !notWhole;
  }
  const small = part.words.every((word) => TAKING_BACK.has(word));
  if (!small || !part.words.some((word) => TAKES_BACK.has(word))) return false;
  // "Remove the bread, no, the rice": a word before a correction takes nothing back by itself.
  return last || part.kind === 'negation' || part.words.includes('mind');
}

/**
 * True when a part with no verb asks for something by itself: it says how many, or that something
 * goes, and either wishes it ("just one, please") or says it as a change ("one less").
 */
function wishesAmount(part: Part, nouns: ReadonlySet<string>, contrasts: boolean): boolean {
  if (part.kind !== 'bare') return false;
  const cues = cuesOf(part, nouns);
  const wished = part.wished || contrasts || cues.less || cues.adds;
  // "Less coffee, please" and "fewer coffees" wish an amount as well, and do not say which.
  const fewer = part.words[0] === 'fewer' || part.words[0] === 'less';
  const open = ((cues.less || cues.adds) && part.wished) || fewer;
  return cues.away || open || (saysAmount({ cues }) && wished);
}

/**
 * True when a part with no verb gives the number of an item: "two coffees", "one or two coffees".
 * "The two coffees" and "both coffees" say which ones are meant, and not how many are wanted.
 */
function countsItem(part: Part, nouns: ReadonlySet<string>): boolean {
  if (part.kind !== 'bare' || part.words.includes('both')) return false;
  const { amounts, none } = cuesOf(part, nouns);
  return none || amounts.some((one) => !one.article && !one.describes && !one.negated);
}

/** True when a part wants an item and says nothing else of it: "I need it for tomorrow". */
function onlyKeeps(part: Part, nouns: ReadonlySet<string>): boolean {
  const cues = cuesOf(part, nouns);
  const other = [cues.away, cues.none, cues.adds, cues.less, cues.sets, cues.checks, cues.price];
  const counted = cues.amounts.some((amount) => !amount.article);
  return cues.keeps && !part.unwanted && !counted && !cues.discount && !other.some(Boolean);
}

/** The words of an utterance, read as tasks. */
export function readSentence(said: Said, shelf: Shelf): Sentence {
  const parts = partsOf(said.tokens, shelf.items);
  const nouns = new Set(said.nouns);
  const gathered = gather(parts, shelf);
  // Words without a verb of their own ask for nothing in a sentence that, read as a whole, only
  // asks to be told something, tells of a change or wants none.
  const bareAsks = !isQuestionOnly(said) && !negatesEveryAction(said) && !tellsOfChange(said);
  // "Coffee, one, not three": a number left out makes the other one a wish.
  const contrasts = parts.some(
    (part) => part.words[0] === 'not' && cuesOf(part, nouns).amounts.some((one) => one.negated),
  );
  // "Two coffees.": with nothing beside it but small words, the number is how many are wanted. Beside
  // a question or a report it may as well be what is there: "Two coffees. Is that right?". And a yes
  // answers something, such as a request that was read back: "Yes, one coffee." asks for nothing new.
  const onlyNames =
    !affirms(said) && parts.every((part) => part.kind === 'bare' || part.kind === 'aside');
  const asksBy = (part: Part, task: Gathering): boolean => {
    // "Don't touch the bread, I need it": the wish says why it is to stay.
    const kept = task.parts.some(({ kind }) => kind === 'negation') && onlyKeeps(part, nouns);
    if (part.kind === 'request') return !kept;
    // Polite words with an amount ask for it beside anything: "is the tea fresh, two teas please".
    const polite = part.words.includes('please') || part.words.includes('kindly');
    if (!bareAsks && !polite) return false;
    return (
      wishesAmount(part, nouns, contrasts) ||
      (onlyNames && task.items.length > 0 && countsItem(part, nouns))
    );
  };
  const asking = gathered.map((task) => {
    const at = task.parts.findLastIndex((part) => asksBy(part, task));
    if (at < 0) return false;
    const after = task.parts.slice(at + 1);
    return !after.some((part) => takesBack(part, task.items, part === parts.at(-1), nouns));
  });
  const lent = lentAmong(gathered, asking, nouns);
  const tasks: Task[] = gathered.map((task, index) => {
    const taken = lent[index] ?? [];
    return {
      parts: [...taken, ...task.parts],
      items: task.items,
      byUnit:
        task.items.length > 0 && !task.items.some((id) => namesByName(shelf, task.naming, id)),
      asks: asking[index] === true || taken.length > 0,
      lent: taken,
    };
  });
  const askingParts = gathered.flatMap((task) => task.parts.filter((part) => asksBy(part, task)));
  return { parts, tasks, asking: new Set(askingParts), nouns };
}

/** True when a part opens with its item, past "the" and a number: "the tea should come off". */
function opensWithItem({ words, naming }: Part): boolean {
  const first = words.find(
    (word) => !DETERMINERS.has(word) && !isFiller(word) && !NUMBER_WORDS.has(word),
  );
  return first !== undefined && naming.has(stem(first));
}

/** Words that point at several items: "take them off", "remove both". */
const pointsAtSeveral = ({ items, words }: Part): boolean =>
  items.length === 0 && words.some((word) => /^(?:them|both|these|those|all)$/u.test(word));

/**
 * What each task takes from the one beside it, when it only names its item: the request of the task
 * before ("remove the bread and the tea"), or that of the task after, when that one names no item
 * of its own ("the bread and the tea, take them off") or stands with it before their verb ("bread
 * and tea off please"). "The bread. Remove the tea." asks nothing of the bread. Items that are told
 * of go with a request for several: "the bread is stale and the tea is old, take them off".
 */
function lentAmong(
  tasks: readonly Gathering[],
  asking: readonly boolean[],
  nouns: ReadonlySet<string>,
): readonly (readonly Part[])[] {
  const lent: (readonly Part[])[] = tasks.map(() => []);
  // "Tea off please" asks without a verb.
  const asks = (part: Part): boolean =>
    part.kind === 'request' || (part.kind === 'bare' && cuesOf(part, nouns).away);
  const requestsOf = (index: number): readonly Part[] =>
    asking[index] === true ? (tasks[index]?.parts ?? []).filter(asks) : (lent[index] ?? []);
  // Not with words that set it against another item: "the coffee but not the tea, take that off".
  const names = ({ parts }: Gathering): boolean =>
    parts.some(({ kind, items }) => kind === 'bare' && items.length > 0) &&
    parts.every(
      ({ kind, leftOut }) => (kind === 'bare' || kind === 'aside') && leftOut.length === 0,
    );
  const tellsOf = ({ parts }: Gathering): boolean =>
    parts.every((part) => part.kind === 'aside' || (part.kind === 'told' && opensWithItem(part))) &&
    !parts.some(saysWell);
  for (const [index, task] of tasks.entries()) {
    if (asking[index] !== true && names(task)) lent[index] = requestsOf(index - 1);
  }
  for (const [index, task] of [...tasks.entries()].reverse()) {
    if (asking[index] === true || (lent[index] ?? []).length > 0) continue;
    const after = requestsOf(index + 1);
    // "I'll pay for the bread and the coffee, take the tea off": the coffee goes with the bread.
    const before = tasks[index - 1]?.parts.at(-1);
    const free = before === undefined || before.kind === 'bare' || before.items.length === 0;
    if (names(task) && free) {
      lent[index] = after.filter(
        (part) => part.items.length === 0 || (part.joined && opensWithItem(part)),
      );
    } else if (tellsOf(task)) lent[index] = after.filter(pointsAtSeveral);
  }
  return lent;
}

/** The first item that the words name alone, `target` before any other; null when they name none. */
function namedItem(sentence: Sentence, target: ItemId): ItemId | null {
  const lists = [...sentence.tasks, ...sentence.parts.map((part) => ({ items: part.leftOut }))];
  const alone = lists.filter(({ items }) => items.length === 1);
  const about = alone.find(({ items }) => items.includes(target)) ?? alone[0];
  return about?.items[0] ?? null;
}

/** Words that point at something said before, rather than naming it. */
const POINTING = set(
  ...['it', 'its', 'that', 'this', 'them', 'those', 'these', 'same', 'one', 'ones', 'both'],
);
/** Words that name no item, where a noun may stand. */
const NO_ITEM = set(
  ...['thing', 'things', 'item', 'items', 'something', 'anything', 'everything', 'bill', 'total'],
  ...['price', 'prices', 'cost', 'discount', 'discounts', 'offer', 'offers', 'quantity', 'number'],
  ...[
    'amount',
    'bag',
    'cart',
    'basket',
    'list',
    'way',
    'chance',
    'cashier',
    'lady',
    'man',
    'minute',
  ],
  ...[
    'moment',
    'second',
    'favour',
    'favor',
    'mistake',
    'error',
    'mind',
    'register',
    'extra',
    'other',
  ],
  ...['last', 'first', 'next', 'third', 'whole', 'rest', 'lot', 'few', 'couple', 'bit', 'half'],
  ...[
    'more',
    'less',
    'fewer',
    'please',
    'instead',
    'now',
    'quick',
    'okay',
    'right',
    'wrong',
    'too',
  ],
  ...['request', 'order', 'store', 'shop', 'checkout', 'phone', 'call', 'person', 'staff', 'guy'],
  ...['and', 'but', 'then', 'also', 'plus', 'off', 'out', 'back', 'away', 'down', 'from', 'with'],
  ...['for', 'because', 'actually', 'only', 'just', 'again', 'twice', 'not', 'all', 'any', 'none'],
  ...[
    'rupees',
    'rupee',
    'percent',
    'money',
    'check',
    'look',
    'review',
    'copy',
    'duplicate',
    'count',
  ],
  ...TILL_THINGS,
);
/** Words that a noun may follow. */
const BEFORE_NOUN = set(
  ...['the', 'a', 'an', 'my', 'our', 'your', 'some', 'any', 'no', 'of', 'another', 'more', 'less'],
  ...['fewer', 'is', 'are', 'does', 'much', 'many', 'want', 'need', 'about', 'without', 'have'],
  ...['remove', 'delete', 'drop', 'cancel', 'add', 'reduce', 'increase', 'change', 'check', 'keep'],
  ...['off', 'out', 'for', 'on', 'cost', 'costs', 'forget', 'skip', 'make', 'set', 'fix', 'lose'],
);

/**
 * True when the words name something that no item of the catalog fits: "the baguette". Read where
 * a noun may stand, so that a verb no list holds is not taken for one.
 */
export function namesUnknown(parts: readonly Part[]): boolean {
  return parts.some(({ words }) =>
    words.some((word, index) => {
      const before = words[index - 1];
      if (before === undefined || word.length < 3 || /\d/u.test(word)) return false;
      if (!BEFORE_NOUN.has(before) && !NUMBER_WORDS.has(before) && !/^\d+$/u.test(before)) {
        return false;
      }
      return (
        !NO_ITEM.has(word) &&
        !POINTING.has(word) &&
        !NUMBER_WORDS.has(word) &&
        !BEFORE_NOUN.has(word) &&
        !AWAY.has(word) &&
        !AWAY_VERBS.has(word) &&
        !/(?:ing|ed)$/u.test(word)
      );
    }),
  );
}

/** True when the words point at something said before: "it", "that one", "both". */
export const pointsBack = (parts: readonly Part[]): boolean =>
  parts.some((part) => part.words.some((word) => POINTING.has(word)));

/** What the words say of the item of a proposed request. */
export type AboutItem =
  /** They ask for something, and nothing in them speaks against the item. */
  | { readonly kind: 'agreed'; readonly words: WordsAboutItem }
  /** They fit another item as well, or point at none: the call asks which. */
  | { readonly kind: 'which'; readonly items: readonly ItemId[] }
  /** They name only items that are not on the bill. */
  | { readonly kind: 'notOnBill'; readonly ids: readonly ItemId[] }
  /** They ask, tell or deny something. The item is the one they name, if they name one. */
  | { readonly kind: 'notARequest'; readonly item: ItemId | null }
  /** They say nothing of what is wanted: "yes", "send it", "the coffee". */
  | { readonly kind: 'nothing' };

/**
 * True when the words ask to be told something, tell something, or want something not done. Words
 * that only put the talk aside ("no", "leave it", "cancel that") do none of these.
 */
export const statesSomething = (sentence: Sentence): boolean =>
  sentence.parts.some(
    (part) =>
      part.kind === 'question' ||
      part.kind === 'told' ||
      (part.kind === 'negation' && !part.words.every((word) => TAKING_BACK.has(word))),
  );

const YES_WORDS = set(
  ...[
    'yes',
    'yeah',
    'yep',
    'that',
    'this',
    'it',
    'is',
    'right',
    'correct',
    'exactly',
    'the',
    'one',
  ],
  ...['what', 'i', 'mean', 'meant', 'please', 'thanks', 'oh', 'okay', 'um', 'uh', 'so', 'sure'],
);
/** True when the words say yes and nothing else: "that's right", and not "they removed it, right". */
export const onlySaysYes = (said: Said, sentence: Sentence): boolean =>
  affirms(said) &&
  !said.tokens.some((token) => token.text === '?') &&
  sentence.parts.every(
    (part) => part.kind !== 'question' && part.words.every((word) => YES_WORDS.has(word)),
  );

/** True when the words say nothing of what is wanted, and take back nothing they asked for. */
export const saysNothing = (sentence: Sentence): boolean =>
  !statesSomething(sentence) && !sentence.parts.some(isTakenBack);

/** With no task left that asks: a request the same words take back, or an item they leave out. */
const isTakenBack = (part: Part): boolean => part.kind === 'request' || part.leftOut.length > 0;

/** Words of a review that speak of every item: "check the discounts" names none of them. */
const OF_EVERY_ITEM = set('discounts', 'offers', 'deals', 'prices', 'costs');
/** Words that speak of the whole bag: "remove everything", "take the whole lot off". */
const WHOLE_BAG =
  /\b(?:everything|(?:whole|entire|full|complete) (?:bag|bill|basket|cart|order|shopping|list|thing|lot)|all (?:of )?(?:the|my|our) (?:items?|things?|stuff|goods|groceries|shopping))\b/u;
/** "Cancel my bill", "clear the order": all that is on it, and not "take one off my bill". */
const WHOLE_BILL =
  /^(?:cancel|clear|delete|remove|void|scrap|empty|drop|bin|return) (?:(?:the|my|our|this) )?(?:bill|basket|cart|order|shopping|list)\b/u;

/** True when words speak of every item at once, and so of no single one. */
const speaksOfAll = ({ words }: Part): boolean => {
  const text = pastLeadIns(words).join(' ');
  return holds(words, OF_EVERY_ITEM) || WHOLE_BAG.test(text) || WHOLE_BILL.test(text);
};

const unique = (ids: readonly ItemId[]): readonly ItemId[] => [...new Set(ids)];

/** The items to ask about: those of `ids` on the bill, each once. */
const offered = (shelf: Shelf, ids: readonly ItemId[]): readonly ItemId[] =>
  unique(ids).filter(shelf.isOnBill);

const agreed = (sentence: Sentence, tasks: readonly Task[]): AboutItem => ({
  kind: 'agreed',
  words: { parts: tasks.flatMap((task) => task.parts), nouns: sentence.nouns },
});

/**
 * Whether the words ask for something, and whether that is about `target`, the item of a proposed
 * request:
 *
 *   1. words that ask for nothing to be done are no request, whatever was proposed;
 *   2. when a task that asks names the target alone, it is agreed; when its words fit several items
 *      on the bill, or name others, the call asks which; and items off the bill are said to be;
 *   3. when no task names an item, words that point back must mean the target (`remembered`), and
 *      words that name something no item fits leave the item of the proposal: the readback names it.
 *
 * `elsewhere` holds the items of the other requests of the same sentence, which are not asked about.
 */
export function aboutItem(
  sentence: Sentence,
  shelf: Shelf,
  target: ItemId,
  remembered: Reference,
  elsewhere: readonly ItemId[] = [],
): AboutItem {
  const asking = sentence.tasks.filter((task) => task.asks);
  if (asking.length === 0) {
    return saysNothing(sentence)
      ? { kind: 'nothing' }
      : { kind: 'notARequest', item: namedItem(sentence, target) };
  }
  const mine = sentence.tasks.filter((task) => task.items.includes(target));
  const mineAsking = mine.filter((task) => task.asks);
  if (mineAsking.length > 0) {
    const clear = mineAsking.some((task) => task.items.length === 1);
    const items = offered(
      shelf,
      mineAsking.flatMap((task) => task.items),
    );
    return clear || items.length <= 1 ? agreed(sentence, mine) : { kind: 'which', items };
  }
  const named = asking.filter(
    (task) => task.items.length > 0 && !task.items.every((id) => elsewhere.includes(id)),
  );
  if (named.length > 0) {
    const ids = named.flatMap((task) => task.items);
    const on = offered(shelf, ids);
    return on.length === 0
      ? { kind: 'notOnBill', ids: unique(ids) }
      : { kind: 'which', items: offered(shelf, [...on, target]) };
  }
  // "The rice is fine. One less coffee": the target is only spoken of, not asked about.
  if (mine.length > 0) return { kind: 'notARequest', item: target };
  const parts = asking.flatMap((task) => task.parts);
  if (parts.some((part) => part.leftOut.includes(target))) return { kind: 'which', items: [] };
  if (!pointsBack(parts) && parts.some(speaksOfAll)) return { kind: 'which', items: [] };
  const unknown = namesUnknown(parts);
  if (unknown && !parts.some((part) => part.words.some((word) => word === 'it'))) {
    return agreed(sentence, asking);
  }
  switch (remembered.kind) {
    case 'item':
      return remembered.id === target
        ? agreed(sentence, asking)
        : { kind: 'which', items: offered(shelf, [remembered.id, target]) };
    case 'ask':
      return { kind: 'which', items: remembered.items };
    case 'notOnBill':
      return { kind: 'notOnBill', ids: remembered.ids };
  }
}

/** The words of every task that is about an item the call's question has settled. */
export function wordsAbout(sentence: Sentence, target: ItemId): WordsAboutItem {
  const mine = sentence.tasks.filter((task) => task.items.includes(target));
  const tasks = mine.length > 0 ? mine : sentence.tasks.filter((task) => task.items.length === 0);
  // "Remove the coffee and make the tea two. The filter one.": the coffee has a request of its own,
  // so the answer after it takes nothing from the request for the tea.
  const own = tasks.some((task) => task.asks && task.lent.length === 0);
  const partsOfTask = ({ parts, lent }: Task): readonly Part[] =>
    own ? parts.filter((part) => !lent.includes(part)) : parts;
  return { parts: tasks.flatMap(partsOfTask), nouns: sentence.nouns };
}

/** What another task of the sentence asks for, or null when its words do not say. */
export interface OtherRequest {
  readonly what: 'quantity' | 'remove' | 'price' | 'discount' | null;
  /** The items its words fit. */
  readonly items: readonly ItemId[];
  /** Where its task stands among the tasks of the words. */
  readonly place: number;
  /**
   * True when its words fit the items by their counting unit alone (`Task.byUnit`). It names none of
   * them, so it is told of without an item: "add a packet" is no request about the coffee.
   */
  readonly byUnit: boolean;
}

/** What the asking parts of a task ask for, each kind once, in the order said. */
function asksFor(task: Task, { asking, nouns }: Sentence): readonly OtherRequest['what'][] {
  const kinds: OtherRequest['what'][] = [];
  const saysNumber = (part: Part): boolean =>
    cuesOf(part, nouns).amounts.some((amount) => !amount.article && !amount.negated);
  // "Remove both coffees and the bread": the number is the coffees', and not the bread's.
  const ownNumber = task.parts.some((part) => !task.lent.includes(part) && saysNumber(part));
  for (const part of task.parts) {
    if (!asking.has(part)) continue;
    const cues = cuesOf(part, nouns);
    const add = (what: OtherRequest['what']): void => {
      if (!kinds.includes(what)) kinds.push(what);
    };
    if (cues.price) add('price');
    if (cues.discount) add('discount');
    if (cues.price || cues.discount) continue;
    const number = task.lent.includes(part) ? ownNumber : saysNumber(part);
    // "Take some of the tea off" leaves some of it.
    const partly = number || cues.indefinite;
    if (part.unwanted || cues.none || (cues.away && !partly)) add('remove');
    else if (partly || cues.less || cues.adds) add('quantity');
    else if (cues.checks || cues.sets || !cues.keeps) add(null);
  }
  return kinds;
}

/** The side of a request that its own part of the sentence speaks of. */
const sideOf = (what: OtherRequest['what']): 'review' | 'quantity' =>
  what === 'price' || what === 'discount' ? 'review' : 'quantity';

/**
 * The requests the words hold beside the one that was proposed for `target`, in the order said. With
 * no target they are all the requests that name an item. A second kind of request for the target
 * counts too: "make the coffee one and check its price". It does so only beside words that ask for
 * what was taken up: when "check the price of the bread" is replied to with a removal, the check is
 * the one request there is, and no other one. Words that fit an item by its counting unit alone name
 * none: "remove the bread and add a bag" holds another request, and none about the rice
 * (`OtherRequest.byUnit`).
 */
export function otherRequests(
  sentence: Sentence,
  target: ItemId | null,
  taken: OtherRequest['what'],
): readonly OtherRequest[] {
  const asking = sentence.tasks.filter((task) => task.asks);
  const named = sentence.tasks.some((task) => target !== null && task.items.includes(target));
  const isOwn = ({ items }: Task): boolean =>
    target !== null && (named ? items.includes(target) : items.length === 0);
  const holdsTaken = asking
    .filter(isOwn)
    .flatMap((task) => asksFor(task, sentence))
    .some((what) => what === null || isSameTask(what, taken));
  return asking.flatMap((task) => {
    const kinds = asksFor(task, sentence);
    const known = kinds.filter((what) => what !== null);
    const place = sentence.tasks.indexOf(task);
    if (!isOwn(task)) {
      if (task.items.length === 0) return [];
      const { items, byUnit } = task;
      return (known.length > 0 ? known : kinds).map((what) => ({ what, items, place, byUnit }));
    }
    // Words that do not say what is wanted of the target speak of the request that was taken up.
    if (target === null || !holdsTaken) return [];
    return known
      .filter((what) => !isSameTask(what, taken))
      .map((what) => ({ what, items: [target], place, byUnit: false }));
  });
}

/** A quantity and a removal of one item are one task: "take the coffees off, just leave one". */
export const isSameTask = (what: OtherRequest['what'], taken: OtherRequest['what']): boolean =>
  what === taken || (sideOf(what) === 'quantity' && sideOf(taken) === 'quantity');

/**
 * Where in the words a request stands: the place of the part that asks for it of its item, or -1
 * when the words do not show it. An item that takes the request of the one beside it ("remove the
 * bread and the tea") stands where it is named.
 */
export function placeOf(
  sentence: Sentence,
  target: ItemId | null,
  what: OtherRequest['what'],
): number {
  if (target === null) return -1;
  const asking = sentence.tasks.filter((task) => task.asks);
  const about = asking.filter(({ items }) => items.includes(target));
  // "Take it off": the item was spoken of before.
  const tasks = about.length > 0 ? about : asking.filter(({ items }) => items.length === 0);
  const places = tasks.map((task) => {
    const own = task.parts.filter((part) => !task.lent.includes(part));
    const asks = own.filter((part) => sentence.asking.has(part));
    const said = asks.find((part) =>
      asksFor({ ...task, parts: [part], lent: [] }, sentence).some(
        (one) => one === null || what === null || isSameTask(one, what),
      ),
    );
    return sentence.parts.findIndex((part) => part === (said ?? asks[0] ?? own[0]));
  });
  return places.length === 0 ? -1 : Math.min(...places);
}

/** True when a task of the words asks for a change or a check, whatever the reply says of them. */
export const asksForChange = (sentence: Sentence): boolean =>
  sentence.tasks.some((task) => task.asks && asksFor(task, sentence).length > 0);

/** The numbers said in the parts, without the "a" of "a coffee". */
const numbersIn = (parts: readonly Part[], nouns: ReadonlySet<string>): readonly Amount[] =>
  parts.flatMap((part) => cuesOf(part, nouns).amounts).filter(({ article }) => !article);

/** True when the words say exactly one number that is wanted, and leave none out. */
export function saysOneNumber({ parts, nouns }: WordsAboutItem): boolean {
  const numbers = numbersIn(parts, nouns);
  return numbers.length === 1 && numbers.every((one) => !one.negated && one.ways.length > 0);
}

/**
 * True when an answer to "How many should remain?" says no number that could be the one: only a
 * small word or a moment asked for ("one moment"), or a number it leaves out ("don't leave two").
 */
export function saysNoNumber({ parts, nouns }: Sentence): boolean {
  if (parts.every((part) => part.kind === 'aside')) return true;
  const numbers = numbersIn(parts, nouns);
  return numbers.length > 0 && numbers.every(({ negated }) => negated);
}

/** True when words without a verb say a number, or "none": an answer to "How many ...?". */
export const saysHowMany = (sentence: Sentence): boolean =>
  sentence.parts.some(
    (part) => part.kind === 'bare' && saysAmount({ cues: cuesOf(part, sentence.nouns) }),
  );
