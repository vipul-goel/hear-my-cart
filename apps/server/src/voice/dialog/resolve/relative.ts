import { MAX_QUANTITY, MIN_QUANTITY, type Intent, type Quantity } from '@hear-my-cart/contracts';
import type { Proposal } from '@hear-my-cart/domain/requests';

import { cuesOf, type Amount, type Cues, type Way } from './amounts.js';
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
 * Splits the words for one proposal. "Make the coffee one and check its price" holds two requests
 * for one item: each is checked against its own part. Words that hold no part of the proposal's kind
 * are all read, so that they can speak against it.
 */
function splitFor(words: WordsAboutItem, review: boolean): Split {
  const read = withRequests(words.parts.map((part) => ({ part, cues: cuesOf(part, words.nouns) })));
  const asking = read.filter(isAsking);
  const ofKind = asking.filter((one) => forReview(one) === review);
  const requested = ofKind.some((one) => one.part.kind === 'request' || saysAmount(one));
  return {
    asking: requested ? ofKind : asking,
    around: read.filter((one) => !isAsking(one) && one.part.kind !== 'question'),
  };
}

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
  return (
    [...asked, ...around.flatMap(numbersOf)].every(
      (amount) => amount.value === current || leads(amount),
    ) && left.every((amount) => !leadsTo(amount.value, ways, current, target))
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
  part.words.some((word) => /^(?:less|fewer|more|extra|spare)$/u.test(word));

/** A removal of the whole line, proposed as such, as quantity zero or as a change down to it. */
function removalFits(split: Split, current: Quantity): DraftWordsCheck {
  const { asking, around } = split;
  // "Remove the discount on the rice" asks for no removal of the rice.
  if (asking.some(aboutPrice)) return asking.some(({ cues }) => cues.away) ? 'price' : 'unusable';
  if (onlyChecks(asking)) return 'unusable';
  const open = asking.some(
    (one) =>
      one.cues.indefinite || openAmount(one) || (one.cues.often && !one.cues.none && current > 1),
  );
  const partly =
    [...asking, ...around].some((one) => one.cues.notWhole) ||
    [...asking, ...around].flatMap(leftOutOf).length > 0;
  if (open || partly) return 'howManyRemain';
  if (!everyNumberFits(split, current, MIN_QUANTITY)) return 'howManyRemain';
  const numbers = asking.flatMap(numbersOf);
  const articles = asking.flatMap(({ cues }) => cues.amounts.filter(({ article }) => article));
  const goes = asking.some(({ part, cues }) => cues.away || cues.none || part.unwanted);
  // "Take a coffee off" with two on the bill takes one of them.
  if (goes && numbers.length === 0 && articles.length > 0 && current !== 1) return 'howManyRemain';
  if (goes) return 'ok';
  // A verb that no list holds may well ask for the item to go: the readback says what is proposed.
  const known = asking.every(
    ({ part, cues }) =>
      part.kind === 'bare' || cues.sets || cues.keeps || cues.adds || cues.less || cues.checks,
  );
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
    return cues.away || cues.adds || cues.less || cues.indefinite || numbersOf(one).length > 0;
  });
  if (ofQuantity) return 'unusable';
  const all = [...asking, ...around];
  const price = all.some(({ cues }) => cues.price);
  const discount = all.some(({ cues }) => cues.discount);
  if (price || discount) return (subject === 'price' ? price : discount) ? 'ok' : 'unusable';
  if (asking.some(({ cues }) => cues.checks)) return 'ok';
  if (all.some(({ cues }) => cues.often)) return 'unusable';
  // "Can that be fixed?" says neither what is wrong nor how: the readback says what is proposed.
  return asking.some(({ part, cues }) => part.kind === 'request' && (cues.sets || !cues.keeps))
    ? 'ok'
    : 'unusable';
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
