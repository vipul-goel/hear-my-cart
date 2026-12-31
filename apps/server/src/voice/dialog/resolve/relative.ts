import { MAX_QUANTITY, MIN_QUANTITY, type Intent, type Quantity } from '@hear-my-cart/contracts';
import type { Proposal } from '@hear-my-cart/domain/requests';

import { NOT_COUNTED, cuesOf, saysWhichWent, type Amount, type Cues, type Way } from './amounts.js';
import { pastLeadIns } from './sentence-words.js';
import type { Part } from './sentence.js';
import {
  countsIn,
  hasIndefiniteAmount,
  hasQuantityChangeCue,
  isQuestionOnly,
  speaksOfPrice,
  type Said,
} from './words.js';

/*
 * Relative changes, and what the caller's words allow a proposed change to be. The application
 * computes the absolute target from the line's current quantity and checks that it is from 0 to 99,
 * so the proposal read back and sent is always absolute. The words never make a target: a proposed
 * one must follow from a number the caller said and from the quantity on the bill. When it does not,
 * the call asks "How many should remain?". A target, an item or a kind is never altered to fit.
 */

/** A removal: the quantity that should remain is zero. */
export const REMOVAL: Proposal = Object.freeze({ kind: 'remove' });

/**
 * The quantity that should remain after a relative change of `delta` to a line holding `current`,
 * or null when it would fall outside 0 to 99 or is not a whole number.
 */
export function absoluteTarget(current: Quantity, delta: number): Quantity | null {
  const target = current + delta;
  return Number.isSafeInteger(target) && target >= MIN_QUANTITY && target <= MAX_QUANTITY
    ? target
    : null;
}

/** The proposal for a quantity that should remain: zero is a removal. */
export function proposalForTarget(target: Quantity): Proposal {
  return target === MIN_QUANTITY
    ? REMOVAL
    : Object.freeze({ kind: 'setQuantity', quantity: target });
}

/** What the caller's words allow a proposed change to be. */
export type DraftWordsCheck =
  /** Nothing in the words speaks against the change. */
  | 'ok'
  /** The words do not settle the quantity: no number, more than one, or not the proposed one. */
  | 'howManyRemain'
  /** The words speak of a price or money: a quantity is never set from them. */
  | 'price'
  /** The words ask for something of another kind than the proposal: the reply is unusable. */
  | 'unusable'
  /** The words ask for nothing to be done. */
  | 'notARequest';

/** The parts of the caller's words that are about the item of a proposal, in the order said. */
export interface WordsAboutItem {
  readonly parts: readonly Part[];
  /** The nouns of the items a caller may name, and of their units. */
  readonly nouns: ReadonlySet<string>;
  /** True when they answer "How many should remain?": "it should be sixty" is a count there. */
  readonly counting?: boolean;
}

/** A part with what it speaks of. */
interface Read {
  readonly part: Part;
  readonly cues: Cues;
}

/** From this number on, a number beside talk of a price may be a price in rupees. */
const MAY_BE_A_PRICE = 10;

const aboutPrice = ({ cues }: Read): boolean => cues.price || cues.discount;
const forReview = (read: Read): boolean => read.cues.checks || aboutPrice(read);
/** The numbers of a part that are said of the line, and that the words do not leave out. */
const numbersOf = ({ cues }: Read): readonly Amount[] =>
  cues.amounts.filter((amount) => !amount.negated && !amount.article);
const leftOutOf = ({ cues }: Read): readonly Amount[] =>
  cues.amounts.filter((amount) => amount.negated && !amount.article);

/** True when a number, meant in one of the ways given, leads from the quantity to the target. */
function leadsTo(value: number, ways: readonly Way[], current: Quantity, target: number): boolean {
  return ways.some((way) => {
    if (way === 'keep') return value === target;
    return way === 'less' ? current - value === target : current + value === target;
  });
}

/** The words about one item, split by what each part does. */
interface Split {
  /** The parts that ask for something of the proposal's kind: a review, or a quantity. */
  readonly asking: readonly Read[];
  /** The parts that tell, or that leave something out: they may only speak against a proposal. */
  readonly around: readonly Read[];
  /** The questions. They speak against nothing, and may say what a check is of. */
  readonly asked: readonly Read[];
}

const isAsking = ({ part }: Read): boolean => part.kind === 'request' || part.kind === 'bare';

/**
 * The way a number without a verb is meant beside a request; null when the request says none. It is
 * the way of the request's own number ("take one off, sorry, two"), or else that of its verb ("two
 * coffees, take them off"). "Take some off, just one" may leave one or take one: it settles nothing.
 */
function wayOf(request: Read, bare: Read): readonly Way[] | null {
  const own = numbersOf(request).at(-1);
  if (own !== undefined) return own.ways;
  const { away, adds, less } = request.cues;
  if (!away && !adds && !less) return null;
  const { words } = request.part;
  if (away && words.some((word) => /^(?:rest|others?|remaining)$/u.test(word))) return ['keep'];
  const bounded = bare.part.words.some((word) => word === 'just' || word === 'only');
  if (bounded || (less && !away)) return [];
  return away ? ['less'] : ['more'];
}

/** The parts, with each number that has no verb of its own read the way of the nearest request. */
const withRequests = (read: readonly Read[]): readonly Read[] =>
  read.map((one, at) => {
    if (!one.cues.amounts.some((amount) => amount.plain)) return one;
    const asks = ({ part }: Read): boolean => part.kind === 'request';
    const request = read.slice(0, at).findLast(asks) ?? read.slice(at + 1).find(asks);
    const ways = request === undefined ? null : wayOf(request, one);
    if (ways === null) return one;
    const amounts = one.cues.amounts.map((amount) =>
      amount.plain && !amount.article ? { ...amount, ways } : amount,
    );
    return { ...one, cues: { ...one.cues, amounts } };
  });

/**
 * The parts, without the numbers that a correction of two words replaces: in "make it three, no
 * sorry, four" four is meant. After one such word ("three, no, four") either may be.
 */
function withoutReplaced(read: readonly Read[]): readonly Read[] {
  const last = read.findLastIndex((one) => one.part.replaces && numbersOf(one).length > 0);
  return read.map((one, at) =>
    at < last && isAsking(one) ? { ...one, cues: { ...one.cues, amounts: [] } } : one,
  );
}

/**
 * Splits the words for one proposal. "Make the coffee one and check its price" holds two requests
 * for one item: each is checked against its own part. Words that hold no part of the proposal's kind
 * are all read, so that they can speak against it.
 */
function splitFor(words: WordsAboutItem, review: boolean): Split {
  const { nouns, counting } = words;
  const parts = words.parts.map((part) => ({ part, cues: cuesOf(part, nouns, counting) }));
  const read = withoutReplaced(withRequests(parts));
  const asking = read.filter(isAsking);
  const ofKind = asking.filter((one) => forReview(one) === review);
  // "Take the discount off, I don't need it": it is the discount, and not the item, that goes.
  const offerGoes = asking.some(({ cues }) => cues.discount && cues.away);
  const itsOwn = ofKind.some(({ part }) => part.naming.size > 0) || !offerGoes || review;
  const requested = itsOwn && ofKind.some((one) => one.part.kind === 'request' || saysAmount(one));
  return {
    asking: requested ? ofKind : asking,
    around: read.filter((one) => !isAsking(one) && one.part.kind !== 'question'),
    asked: read.filter((one) => one.part.kind === 'question'),
  };
}

/**
 * True when the part names no item of its own and points at something, or leaves out what it is:
 * "add it", "give me that", "ask them to add".
 */
const points = ({ naming, words }: Part): boolean => {
  const said = words.filter((word) => word !== 'please');
  const leavesOut = /^(?:add|include)$/u.test(said.at(-1) ?? '');
  return naming.size === 0 && (leavesOut || words.some((word) => word === 'it' || word === 'that'));
};

/** True when words without a verb say how many, or that something goes: "just one", "bread off". */
export function saysAmount({ cues }: { readonly cues: Cues }): boolean {
  return cues.away || cues.none || cues.amounts.some((amount) => !amount.article);
}

/** True when nothing but a check is asked for. */
const onlyChecks = (asking: readonly Read[]): boolean =>
  asking.every(({ part, cues }) => part.kind === 'bare' || (cues.checks && !cues.away)) &&
  asking.some(({ cues }) => cues.checks);

/** The numbers a target may follow from: those asked for, else those told, else "a coffee". */
function candidates({ asking, around }: Split): readonly Amount[] {
  const asked = asking.flatMap(numbersOf);
  if (asked.length > 0) return asked;
  const told = around.flatMap(numbersOf).filter((amount) => amount.ways.length > 0);
  if (told.length > 0) return told;
  return asking.flatMap(({ cues }) => cues.amounts.filter(({ article }) => article));
}

/**
 * True when every number said fits: it leads to the target, or it is the quantity on the bill now.
 * The number asked for last must lead there itself, since it may correct the ones before it: after
 * "one, no, two", two is what is asked for, also when two is on the bill. A number the words leave
 * out ("not two") must not lead to the target.
 */
function everyNumberFits(split: Split, current: Quantity, target: number): boolean {
  const { asking, around } = split;
  const asked = asking.flatMap(numbersOf);
  const leads = ({ value, ways }: Amount): boolean => leadsTo(value, ways, current, target);
  const last = asked.findLast((amount) => !amount.describes) ?? asked.at(-1);
  if (last !== undefined && !leads(last)) return false;
  const ways = asked.flatMap((amount) => amount.ways);
  const left = [...asking, ...around].flatMap(leftOutOf);
  // "There is one in my basket, make it one": a number told that is the target speaks for it.
  const told = around.flatMap(numbersOf);
  return (
    asked.every((amount) => amount.value === current || leads(amount)) &&
    told.every((amount) => [current, target].includes(amount.value) || leads(amount)) &&
    left.every((amount) => !leadsTo(amount.value, ways, current, target))
  );
}

/** A quantity other than none, given as the quantity that should remain. */
function quantityFits(split: Split, current: Quantity, target: number): DraftWordsCheck {
  const { asking, around } = split;
  if (asking.some(aboutPrice)) return 'price';
  if (onlyChecks(asking)) return 'unusable';
  if (asking.some(({ cues }) => cues.indefinite)) return 'howManyRemain';
  const numbers = candidates(split);
  if (!numbers.some(({ value, ways }) => leadsTo(value, ways, current, target))) {
    return 'howManyRemain';
  }
  // "The bread is fifty rupees, make it forty": the number may be a price.
  const talkOfPrice = around.some(({ cues }) => cues.price);
  const money = around.some(({ cues }) => cues.money);
  if (money || (talkOfPrice && numbers.some(({ value }) => value >= MAY_BE_A_PRICE))) {
    return 'howManyRemain';
  }
  return everyNumberFits(split, current, target) ? 'ok' : 'howManyRemain';
}

/** True when a part asks for more or less without saying how many: "fewer", "the extra one". */
const openAmount = ({ part, cues }: Read): boolean =>
  !cues.amounts.some((amount) => !amount.article) &&
  part.words.some(
    (word, at) =>
      /^(?:less|fewer|more|extra|spare)$/u.test(word) && !NOT_COUNTED.has(part.words[at + 1] ?? ''),
  );

/** "I gave the bread back", which says how "please correct the bill" is meant. */
const tellsOfGiving = ({ part: { words }, cues }: Read): boolean =>
  cues.away &&
  words.slice(0, 3).some((word) => word === 'i' || word === 'we') &&
  !words.some((word) => word === 'not' || word === 'never');

/** True for a verb that asks for an item to be had, and never to go: "order the tea". */
const asksToHave = ({ part: { words } }: Read): boolean =>
  /^(?:order|try|bring)$/u.test(pastLeadIns(words)[0] ?? '');

/** "Put it back", with no word of where it goes. */
const PUT_BACK = /\b(?:put|bring|get|give) (?:it|them|that) back(?: please| now| again)?$/u;

/** A removal of the whole line, proposed as such, as quantity zero or as a change down to it. */
function removalFits(split: Split, current: Quantity): DraftWordsCheck {
  const { asking, around } = split;
  // "Remove the discount on the rice" asks for no removal of the rice.
  if (asking.some(aboutPrice)) return asking.some(({ cues }) => cues.away) ? 'price' : 'unusable';
  if (onlyChecks(asking)) return 'unusable';
  // "Double the tea" takes nothing away, and "take off the one scanned twice" may leave one.
  const often = ({ part, cues }: Read): boolean =>
    cues.often && !cues.none && (current > 1 || !(cues.away || part.unwanted));
  // "I don't need the second coffee", "it was scanned twice, take it off": one of them may be meant.
  const said = [...asking, ...around];
  const oneOfThem =
    current > 1 &&
    said.some(({ cues }) => cues.repeated) &&
    !said.some(({ cues }) => cues.none) &&
    asking.flatMap(numbersOf).length === 0;
  const open =
    oneOfThem || asking.some((one) => one.cues.indefinite || openAmount(one) || often(one));
  const partly =
    [...asking, ...around].some((one) => one.cues.notWhole) ||
    [...asking, ...around].flatMap(leftOutOf).length > 0;
  // "You took the bread off, put it back": after a taking that was told, "back" is on the bill.
  const told =
    around.some(({ cues }) => cues.away) || asking.some(({ part }) => saysWhichWent(part));
  const restores = asking.some(({ part }) => PUT_BACK.test(part.words.join(' ')));
  // "Remove the bread and then add it again" leaves it on the bill.
  const again = asking.some(
    ({ part, cues }) =>
      cues.adds && !cues.away && part.words.some((word) => word === 'again' || word === 'back'),
  );
  if (open || partly || again || (told && restores)) return 'howManyRemain';
  if (!everyNumberFits(split, current, MIN_QUANTITY)) return 'howManyRemain';
  const numbers = asking.flatMap(numbersOf);
  const articles = asking.flatMap(({ cues }) => cues.amounts.filter(({ article }) => article));
  const goes = asking.some(({ part, cues }) => cues.away || cues.none || part.unwanted);
  // "Take a coffee off" with two on the bill takes one of them.
  if (goes && numbers.length === 0 && articles.length > 0 && current !== 1) return 'howManyRemain';
  if (goes || (around.some(tellsOfGiving) && asking.some(({ cues }) => cues.sets))) return 'ok';
  // A verb that no list holds may well ask for the item to go: the readback says what is proposed.
  const known = asking.every((one) => {
    const { sets, keeps, adds, less, checks } = one.cues;
    return one.part.kind === 'bare' || sets || keeps || adds || less || checks || asksToHave(one);
  });
  return known ? 'howManyRemain' : 'ok';
}

/** True when the words say how many and nothing else: "two coffees", "none of the coffee". */
export function sayOnlyHowMany({ parts, nouns }: WordsAboutItem): boolean {
  const asking = parts.map((part) => ({ part, cues: cuesOf(part, nouns) })).filter(isAsking);
  const only = asking.every(({ part, cues }) => {
    const says = part.wished || cues.away || cues.less || cues.adds || cues.checks;
    return part.kind === 'bare' && !says && !cues.price && !cues.discount;
  });
  return only && asking.some((one) => one.cues.none || numbersOf(one).length > 0);
}

/** A review of a price or a discount. It carries no number, and asks for no change of a quantity. */
function reviewFits(split: Split, subject: 'price' | 'discount'): DraftWordsCheck {
  const { asking, around } = split;
  const ofQuantity = asking.some((one) => {
    const { part, cues } = one;
    if (part.unwanted || cues.none) return true;
    if (aboutPrice(one)) return false;
    // "The rice has an offer, add it": what is to be added is the offer told of right before.
    const spoken = [...around, ...split.asked].some((other) => other.cues.discount);
    const offer = cues.adds && points(part) && spoken;
    const adds = cues.adds && !offer;
    return cues.away || adds || cues.less || cues.indefinite || numbersOf(one).length > 0;
  });
  if (ofQuantity) return 'unusable';
  // "The coffee price, have it looked at": only when nothing else says what is to be looked at does
  // a question say it.
  const told = [...asking, ...around];
  const all = told.some(aboutPrice) ? told : [...told, ...split.asked];
  const price = all.some(({ cues }) => cues.price);
  const discount = all.some(({ cues }) => cues.discount);
  if (price || discount) return (subject === 'price' ? price : discount) ? 'ok' : 'unusable';
  if (asking.some(({ cues }) => cues.checks)) return 'ok';
  if (all.some(({ cues }) => cues.often)) return 'unusable';
  // "I bought one only, please correct": the number told says what is to be put right.
  if (around.flatMap(numbersOf).some(({ ways }) => ways.length > 0)) return 'unusable';
  if (around.some(tellsOfGiving)) return 'unusable';
  // "Can that be fixed?" says neither what is wrong nor how: the readback says what is proposed.
  const open = asking.some(
    (one) => one.part.kind === 'request' && (one.cues.sets || !(one.cues.keeps || asksToHave(one))),
  );
  return open ? 'ok' : 'unusable';
}

/**
 * Checks a proposed change against the caller's words and the line's quantity now. The proposal
 * decides, and the words can only speak against it:
 * - a quantity must follow from a number said: the number itself, or the quantity on the bill less
 *   or more that number, the way the words say it where they say one. "Another" says one. Every
 *   other number said must be the quantity on the bill now. Otherwise, and when no number was said,
 *   the call asks how many should remain;
 * - a removal must fit every number said in the same way, and the words must not ask for the item
 *   to be changed, kept or added to;
 * - neither comes from words that ask for a price, a discount or a check;
 * - a review comes only from words that ask for no change of a quantity, and that do not speak of
 *   the other subject alone.
 * The readback states the absolute target before anything is sent.
 */
export function checkDraftWords(
  intent: Intent,
  words: WordsAboutItem,
  current: Quantity,
): DraftWordsCheck {
  const split = splitFor(words, intent.kind === 'reviewDraft');
  if (split.asking.length === 0) return 'notARequest';
  switch (intent.kind) {
    case 'quantityDraft':
      return intent.absoluteQuantity === MIN_QUANTITY
        ? removalFits(split, current)
        : quantityFits(split, current, intent.absoluteQuantity);
    case 'relativeQuantityDraft': {
      const target = current + intent.delta;
      return target === MIN_QUANTITY
        ? removalFits(split, current)
        : quantityFits(split, current, target);
    }
    case 'removeDraft':
      return removalFits(split, current);
    case 'reviewDraft':
      return reviewFits(split, intent.subject);
    default:
      return 'ok';
  }
}

/**
 * True when what the words ask for, of the proposal's kind, hangs on a condition: "remove it if it
 * is stale". Nothing checks it; the change is proposed all the same and says that it hung on one.
 */
export const hangsOnCondition = (intent: Intent, words: WordsAboutItem): boolean =>
  splitFor(words, intent.kind === 'reviewDraft').asking.some(({ part }) => part.conditional);

/**
 * True when a question back should ask for the count rather than the item: the words ask for a
 * quantity to change or be set ("take some of the coffee off", "change the bread") without a
 * count, and are neither a question nor about a price.
 */
export function wantsCount(said: Said): boolean {
  return (
    hasQuantityChangeCue(said) &&
    (hasIndefiniteAmount(said) || countsIn(said).length === 0) &&
    !isQuestionOnly(said) &&
    !speaksOfPrice(said)
  );
}
